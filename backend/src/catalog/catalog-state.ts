import { type Database } from 'bun:sqlite';
import { type ICatalogEvent } from '@shared';
import { decode } from '../protocol/codec.ts';
import { addCatalogItemEvents, catalogChainAt, catalogEventSeq, catalogEventsAfter, catalogEventsInOrder, catalogItemEvents, catalogMaxSeq, catalogParentSeqsAfter, catalogControlEvents, getCatalogDerivedMark, replaceCatalogRoles, setCatalogDerivedMark, writeCatalogDerived, writeCatalogDerivedItems, type CatalogEntryRow, type CatalogKey } from '../db/catalog.ts';
import { replayCatalog, type ReplayDag, type ReplayInput, type ReplayItem, type ReplayResult, type ReplayRole } from './catalog-replay.ts';
import { CATALOG_POLICY, type CatalogPolicy } from './catalog-rules.ts';

/** Which parts of the derived state a replay changed. */
export interface CatalogChange {
	readonly entries: boolean;
	readonly roles: boolean;
}

/** Why an update recomputed the whole catalog instead of only what the new events touch. */
export type CatalogFullReason =
	/** The caller asked for it: a manual request, or a log that was just downloaded. */
	| 'requested'
	/** The derived tables follow no known prefix of the log: never written, written by another schema version, or the log changed under them. */
	| 'unapplied'
	/** A new revocation, which can void events that were applied before it arrived. */
	| 'revocation'
	/** A category created, renamed or deleted: every item filed under it may change (rare, founder and administrators only). */
	| 'category';

/** Outcome of {@link updateCatalogState}. */
export interface CatalogUpdate extends CatalogChange {
	readonly mode: 'none' | 'incremental' | 'full';
	readonly reason?: CatalogFullReason;
}

/**
 * Parent positions of every stored event of one catalog (the {@link ReplayDag} of its log), kept in
 * memory between updates at a few bytes per event and extended with each new batch, so an update
 * never reads the whole log to walk it.
 */
export class CatalogLogDag implements ReplayDag {
	size = 0;
	offsets: Int32Array = new Int32Array(1024);
	links: Int32Array = new Int32Array(1024);
	/** Chain value at `size`: the cached rows are reused only while they are exactly that prefix. */
	private chain = '';

	/** Bring the DAG up to the whole stored log; a cached prefix the log no longer has is read again. */
	sync(db: Database, key: CatalogKey): void {
		if (this.size > 0 && catalogChainAt(db, key, this.size) !== this.chain) this.size = 0;
		const maxSeq = catalogMaxSeq(db, key);
		if (maxSeq === this.size) return;
		const edges = catalogParentSeqsAfter(db, key, this.size);
		this.reserve(maxSeq + 2, this.offsets[this.size]! + edges.length + 1);
		let count = this.offsets[this.size]!;
		let k = 0;
		for (let seq = this.size + 1; seq <= maxSeq; seq++) {
			for (; k < edges.length && edges[k]!.child === seq; k++) this.links[count++] = edges[k]!.parent - 1;
			this.offsets[seq] = count;
		}
		this.size = maxSeq;
		this.chain = catalogChainAt(db, key, maxSeq)!;
	}

	/** The DAG with one more event on top, whose parents are at `parentSeqs`; valid until the next change. */
	withNext(parentSeqs: readonly number[]): ReplayDag {
		this.reserve(this.size + 2, this.offsets[this.size]! + parentSeqs.length);
		let count = this.offsets[this.size]!;
		for (const seq of parentSeqs) this.links[count++] = seq - 1;
		this.offsets[this.size + 1] = count;
		return { size: this.size + 1, offsets: this.offsets, links: this.links };
	}

	private reserve(offsets: number, links: number): void {
		if (this.offsets.length < offsets) this.offsets = grow(this.offsets, offsets);
		if (this.links.length < links) this.links = grow(this.links, links);
	}
}

function grow(array: Int32Array, needed: number): Int32Array {
	const larger = new Int32Array(Math.max(needed, array.length * 2));
	larger.set(array);
	return larger;
}

/** Replay every stored event of a catalog. */
export function replayStoredCatalog(db: Database, key: CatalogKey, owner: string, policy: CatalogPolicy = CATALOG_POLICY): ReplayResult {
	return replayCatalog(decodeRows(catalogEventsInOrder(db, key)), owner, policy);
}

/**
 * Rebuild the derived tables of a catalog from its whole log, in one transaction with the caller's
 * write. The state only ever comes from the replay: no API call or sync step edits it directly.
 */
export function rebuildCatalogState(db: Database, key: CatalogKey, owner: string, policy: CatalogPolicy = CATALOG_POLICY): CatalogChange {
	const inputs = decodeRows(catalogEventsInOrder(db, key));
	const result = replayCatalog(inputs, owner, policy);
	const change = writeCatalogDerived(
		db,
		key,
		[...result.items.values()].map(item => entryOf(item, result.categories)),
		result.roles,
		[...result.categories].map(([id, name]) => ({ id, name }))
	);
	addCatalogItemEvents(db, key, itemRows(inputs), true);
	const last = inputs[inputs.length - 1]?.seq ?? 0;
	setCatalogDerivedMark(db, key, last, catalogChainAt(db, key, last)!);
	return change;
}

/**
 * Bring the derived tables up to the stored log, in one transaction with the caller's write.
 *
 * Incremental unless one of these holds, when the whole log is replayed instead ({@link CatalogFullReason}):
 * the caller asks (`full`); the derived tables do not follow a known prefix of the log; or the new
 * events contain a revocation or a category event.
 *
 * Why the rest is exact: new events sit above every applied one (a stored event's parents are
 * stored before it), so none is an ancestor of an applied event. Whether an applied event is valid
 * depends on its ancestors and on revocations of grants only, so without a new revocation no applied
 * event changes validity and no item the new events do not touch changes state. Each touched item
 * is then replayed whole, from all its events, together with every grant, revocation and category
 * event (roles, the validity of `via` and the live categories an item falls back from depend on
 * nothing else), over the DAG of the whole log: the same decisions as a full replay, however
 * concurrent the new events are with the applied ones. Categories themselves do not change without
 * a category event, so their table is left as it is.
 */
export function updateCatalogState(db: Database, key: CatalogKey, owner: string, options: { full?: boolean; dag?: CatalogLogDag } = {}, policy: CatalogPolicy = CATALOG_POLICY): CatalogUpdate {
	const full = (reason: CatalogFullReason): CatalogUpdate => ({ ...rebuildCatalogState(db, key, owner, policy), mode: 'full', reason });
	if (options.full) return full('requested');
	const applied = appliedSeq(db, key);
	if (applied === null) return full('unapplied');
	const fresh = catalogEventsAfter(db, key, applied);
	if (fresh.length === 0) return { entries: false, roles: false, mode: 'none' };
	if (fresh.some(row => row.kind === 'revoke')) return full('revocation');
	if (fresh.some(row => row.kind === 'category')) return full('category');
	const freshItems = itemRows(decodeRows(fresh));
	const touched = [...new Set(freshItems.map(row => row.lishID))];
	const dag = options.dag ?? new CatalogLogDag();
	dag.sync(db, key);
	const result = replayCatalog(decisiveInputs(db, key, touched, applied), owner, policy, dag);
	const entries = writeCatalogDerivedItems(
		db,
		key,
		touched,
		touched.flatMap(lishID => {
			const item = result.items.get(lishID);
			return item ? [entryOf(item, result.categories)] : [];
		})
	);
	const roles = replaceCatalogRoles(db, key, result.roles);
	addCatalogItemEvents(db, key, freshItems);
	const last = fresh[fresh.length - 1]!.seq;
	setCatalogDerivedMark(db, key, last, catalogChainAt(db, key, last)!);
	return { entries, roles, mode: 'incremental' };
}

/** Roles after the stored log, replayed from its grants, revocations and categories alone (nothing else decides roles). */
export function catalogRolesNow(db: Database, key: CatalogKey, owner: string, dag: CatalogLogDag, policy: CatalogPolicy = CATALOG_POLICY): readonly ReplayRole[] {
	dag.sync(db, key);
	return replayCatalog(decisiveInputs(db, key, [], 0), owner, policy, dag).roles;
}

/**
 * Whether an unsigned event placed on top of the stored log would be valid. Replays only what can
 * decide it (see {@link updateCatalogState}): every grant, revocation and category event and the events of its item.
 */
export function catalogTrialValid(db: Database, key: CatalogKey, owner: string, dag: CatalogLogDag, trial: { readonly hash: string; readonly event: ICatalogEvent }, policy: CatalogPolicy = CATALOG_POLICY): boolean {
	dag.sync(db, key);
	const parentSeqs: number[] = [];
	for (const parent of trial.event.parents) {
		const seq = catalogEventSeq(db, key, parent);
		if (seq === null) return false;
		parentSeqs.push(seq);
	}
	const lishID = lishIDOf(trial.event);
	const inputs = [...decisiveInputs(db, key, lishID === undefined ? [] : [lishID], appliedSeq(db, key) ?? 0), { hash: trial.hash, seq: dag.size + 1, event: trial.event }];
	return replayCatalog(inputs, owner, policy, dag.withNext(parentSeqs)).valid.has(trial.hash);
}

/**
 * Up to which `seq` the derived tables (the item index among them) follow the log, or null when
 * they follow no known prefix. The chain value pins the whole prefix, so a log replaced under the
 * same positions is caught too.
 */
function appliedSeq(db: Database, key: CatalogKey): number | null {
	const mark = getCatalogDerivedMark(db, key);
	return mark && catalogChainAt(db, key, mark.appliedSeq) === mark.appliedChain ? mark.appliedSeq : null;
}

/**
 * Every stored event that can decide the items `lishIDs` and the roles: grants, revocations,
 * category events and the items' own events. The item index covers the log up to `applied`; later events are read directly.
 */
function decisiveInputs(db: Database, key: CatalogKey, lishIDs: readonly string[], applied: number): ReplayInput[] {
	const control = decodeRows(catalogControlEvents(db, key));
	if (lishIDs.length === 0) return control;
	const wanted = new Set(lishIDs);
	const indexed = lishIDs.flatMap(lishID => catalogItemEvents(db, key, lishID).filter(row => row.seq <= applied));
	const later = decodeRows(catalogEventsAfter(db, key, applied).filter(row => row.kind === 'put' || row.kind === 'delete')).filter(input => wanted.has(lishIDOf(input.event)!));
	return [...control, ...decodeRows(indexed), ...later];
}

function decodeRows(rows: ReadonlyArray<{ hash: string; seq: number; blob: Uint8Array }>): ReplayInput[] {
	return rows.map(row => ({ hash: row.hash, seq: row.seq, event: decode<{ event: ICatalogEvent }>(row.blob).event }));
}

function lishIDOf(event: ICatalogEvent): string | undefined {
	return event.kind === 'put' || event.kind === 'delete' ? (event as ICatalogEvent<'put' | 'delete'>).body.lishID : undefined;
}

function itemRows(inputs: readonly ReplayInput[]): Array<{ lishID: string; seq: number }> {
	return inputs.flatMap(input => {
		const lishID = lishIDOf(input.event);
		return lishID === undefined ? [] : [{ lishID, seq: input.seq }];
	});
}

function entryOf(item: ReplayItem, categories: ReadonlyMap<string, string>): CatalogEntryRow {
	if (!item.live) return { lishID: item.lishID, manifestHash: item.manifestHash, deleted: true };
	const { body } = item.live;
	const entry: Record<string, unknown> = {
		lishID: item.lishID,
		manifestHash: item.manifestHash,
		deleted: false,
		event: item.live.event,
		name: body.name,
		totalSize: body.totalSize,
		fileCount: body.fileCount,
		editor: item.live.editor,
		owner: item.live.owner,
		addedAs: item.live.addedAs,
		protected: item.live.protected,
	};
	if (body.description !== undefined) entry['description'] = body.description;
	if (body.tags !== undefined) entry['tags'] = body.tags;
	if (body.contentType !== undefined) entry['contentType'] = body.contentType;
	if (body.images !== undefined) entry['images'] = body.images;
	// A deleted category leaves the item under its automatic category; the put stays as signed.
	if (body.category !== undefined && categories.has(body.category)) entry['category'] = body.category;
	if (body.manifest.publisher !== undefined) entry['manifestPublisher'] = body.manifest.publisher;
	return entry as unknown as CatalogEntryRow;
}
