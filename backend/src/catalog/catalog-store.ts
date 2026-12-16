import { type Database } from 'bun:sqlite';
import { CATALOG_VIA_GENESIS, type CatalogRole, type ICatalogEvent } from '@shared';
import { decode } from '../protocol/codec.ts';
import { addCatalogPending, anyCatalogRejected, appendCatalogEvent, catalogEventSeq, catalogLogStats, catalogMaxSeq, catalogParents, catalogReadyPendingEvents, catalogPendingWaitingFor, getCatalogEvent, getCatalogLock, markCatalogRejected, removeCatalogPending, setCatalogLock, type CatalogKey, type CatalogLock, type PendingLimits } from '../db/catalog.ts';
import { validateCatalogEventShape, type IVerifiedCatalogEvent } from './catalog-event.ts';
import { CATALOG_STORE_LIMITS, type CatalogStoreLimits } from './catalog-limits.ts';
import { catalogRoleMay, mayGrant, mayRevoke } from './catalog-rules.ts';

/** Most events remembered as descendants of one grant (see `CatalogStore.descendants`). */
const MAX_KNOWN_DESCENDANTS = 64;
/** Most grants with remembered descendants; beyond it the memory starts over. */
const MAX_REMEMBERED_GRANTS = 4096;

/** What one batch may still store under the caps, and whether a parked event had to be left parked for lack of it. */
interface Room {
	events: number;
	bytes: number;
	parkedLeft: boolean;
}

/** What happened to one event offered to the store. */
export type CatalogAdmission =
	/** Stored now. */
	| 'stored'
	/** Already stored: a no-op. */
	| 'duplicate'
	/** Parked until its missing parents arrive. */
	| 'pending'
	/** Not parked: the pending area of its source is full. It can be fetched again later. */
	| 'dropped'
	/** Some parents are missing and parking was not allowed (strict `log` pages). */
	| 'missing'
	/** Can never be valid: `via` or `target` not among its ancestors, or a refused ancestor. */
	| 'rejected'
	/** Not stored: the disk is below its free-space floor or the catalog reached its cap. */
	| 'full'
	/** Not stored: the network was deleted meanwhile. */
	| 'no-network';

/** Dependencies of {@link CatalogStore}. */
export interface CatalogStoreDeps {
	readonly db: Database;
	/** Owner of a stored network, or undefined once the network no longer exists. Read inside each write transaction. */
	networkOwner(networkID: string): string | undefined;
	/** Free bytes on the disk holding the database. */
	freeDiskBytes(): Promise<number>;
	/** Current technical limits; a lazy accessor so changed settings apply to the next write. */
	limits?(): CatalogStoreLimits;
	/** Called after a batch newly locked a catalog. */
	onLock?(key: CatalogKey, lock: CatalogLock): void;
	now?(): number;
}

/** Result of one batch. */
export interface CatalogAdmitResult {
	readonly outcomes: ReadonlyMap<string, CatalogAdmission>;
	/** Hashes stored by this batch, including pending events it released, in storage order. */
	readonly stored: readonly string[];
	/** Why nothing more could be stored, when the batch hit a capacity limit. */
	readonly full?: 'disk' | 'cap';
}

/** Options of one batch. */
export interface CatalogAdmitOptions {
	/** Peer the events came from; pending limits are kept per source. */
	readonly sourcePeer: string;
	/** Whether an event with missing parents may be parked. `log` pages must not need it. */
	readonly allowPending: boolean;
	/** Cancels work from an earlier membership, even if the same network is joined again. */
	readonly signal?: AbortSignal;
	/** Check a local writer's rights after the last await, before changing the log. */
	readonly beforeStore?: () => void;
	/** Runs inside the batch's transaction after every event, e.g. to move a sync cursor with them. */
	readonly inTransaction?: (outcomes: ReadonlyMap<string, CatalogAdmission>) => void;
}

/**
 * Admission of verified events into one catalog's log. It never judges rights: an event that is
 * invalid today may become valid when a later event invalidates the revocation that excluded it.
 * It only refuses what can never be valid, from the event's ancestors alone, so every honest node
 * refuses the same events.
 */
export class CatalogStore {
	private readonly deps: CatalogStoreDeps;

	constructor(deps: CatalogStoreDeps) {
		this.deps = deps;
	}

	private get db(): Database {
		return this.deps.db;
	}

	private limits(): CatalogStoreLimits {
		return this.deps.limits?.() ?? CATALOG_STORE_LIMITS;
	}

	/**
	 * Store a batch of verified events. Free space is checked before the transaction; the network,
	 * the cap and every event inside one transaction, so a deleted network or a crash midway
	 * never leaves part of a batch or a write after the deletion.
	 */
	async admit(key: CatalogKey, events: readonly IVerifiedCatalogEvent[], options: CatalogAdmitOptions): Promise<CatalogAdmitResult> {
		const outcomes = new Map<string, CatalogAdmission>();
		const limits = this.limits();
		const free = await this.deps.freeDiskBytes();
		if (options.signal?.aborted) {
			for (const event of events) outcomes.set(event.hash, 'no-network');
			return { outcomes, stored: [] };
		}
		options.beforeStore?.();
		if (free < limits.minFreeDisk) {
			for (const event of events) outcomes.set(event.hash, 'full');
			if (this.hasNetwork(key)) this.lock(key, 'disk');
			return { outcomes, stored: [], full: 'disk' };
		}
		return this.db.transaction(() => {
			const stored: string[] = [];
			const owner = this.deps.networkOwner(key.networkID);
			if (owner === undefined) {
				for (const event of events) outcomes.set(event.hash, 'no-network');
				return { outcomes, stored };
			}
			const stats = this.sizeOf(key);
			const room: Room = { events: limits.maxEvents - stats.events, bytes: limits.maxBytes - stats.bytes, parkedLeft: false };
			let full: 'cap' | undefined;
			for (const event of events) {
				const outcome = this.admitOne(key, owner, event.event, event.hash, event.blob, options, room, stored);
				outcomes.set(event.hash, outcome);
				if (outcome === 'full') full = 'cap';
			}
			// A parked event (a revocation, for all the store knows) that no longer fits is as much
			// a reason to lock as an offered one.
			if (room.parkedLeft) full = 'cap';
			// Keep the running size in step with what this batch stored.
			for (const hash of stored) {
				const blob = events.find(event => event.hash === hash)?.blob ?? getCatalogEvent(this.db, hash)?.blob;
				stats.events++;
				stats.bytes += blob?.byteLength ?? 0;
			}
			options.inTransaction?.(outcomes);
			if (full) this.lock(key, full);
			return full ? { outcomes, stored, full } : { outcomes, stored };
		})();
	}

	private admitOne(key: CatalogKey, owner: string, event: ICatalogEvent, hash: string, blob: Uint8Array, options: CatalogAdmitOptions, room: Room, stored: string[]): CatalogAdmission {
		// Callers verify the target, but an event parked for one catalog must never land in another.
		if (event.catalog !== key.networkID || event.genesis !== key.genesis) return 'rejected';
		if (catalogEventSeq(this.db, key, hash) !== null) {
			removeCatalogPending(this.db, hash);
			return 'duplicate';
		}
		if (anyCatalogRejected(this.db, key, event.parents)) {
			this.reject(key, hash, 'refused ancestor');
			return 'rejected';
		}
		const missing = event.parents.filter(parent => catalogEventSeq(this.db, key, parent) === null);
		if (missing.length > 0) {
			if (!options.allowPending) return 'missing';
			return addCatalogPending(this.db, key, { hash, blob, missing, sourcePeer: options.sourcePeer }, this.now(), this.pendingLimits()) ? 'pending' : 'dropped';
		}
		const refusal = this.structuralRefusal(key, owner, event, hash);
		if (refusal) {
			this.reject(key, hash, refusal);
			return 'rejected';
		}
		if (room.events < 1 || room.bytes < blob.byteLength) return 'full';
		appendCatalogEvent(this.db, key, { hash, author: event.author, kind: event.kind, via: event.via, parents: event.parents, blob }, this.now());
		// It may have been parked earlier and arrived again with its parents stored.
		removeCatalogPending(this.db, hash);
		room.events--;
		room.bytes -= blob.byteLength;
		stored.push(hash);
		this.releasePending(key, owner, hash, room, stored);
		return 'stored';
	}

	/** Store pending events whose last missing parent was just stored, transitively. */
	private releasePending(key: CatalogKey, owner: string, parent: string, room: Room, stored: string[]): void {
		const queue = [parent];
		while (queue.length > 0) {
			const next = queue.shift()!;
			for (const pending of catalogPendingWaitingFor(this.db, key, next)) {
				if (pending.missing.some(hash => catalogEventSeq(this.db, key, hash) === null)) continue;
				if (room.events < 1 || room.bytes < pending.blob.byteLength) {
					room.parkedLeft = true;
					return;
				}
				removeCatalogPending(this.db, pending.hash);
				// Verified when it was parked; decoding again only rebuilds the object.
				const { event } = decode<{ event: unknown }>(pending.blob);
				validateCatalogEventShape(event);
				const outcome = this.admitOne(key, owner, event, pending.hash, pending.blob, { sourcePeer: pending.sourcePeer, allowPending: false }, room, stored);
				if (outcome === 'stored') queue.push(pending.hash);
			}
		}
	}

	/**
	 * Lock a catalog that could not store everything offered: it may now miss a revocation, so it
	 * must not be shown. A cap lock waits for the user and is never downgraded to a disk lock.
	 * Purely local state; what is stored and how it replays stay the same.
	 */
	private lock(key: CatalogKey, lock: CatalogLock): void {
		const current = getCatalogLock(this.db, key);
		if (current === lock || (current === 'cap' && lock === 'disk')) return;
		setCatalogLock(this.db, key, lock);
		this.deps.onLock?.(key, lock);
	}

	/** Whether the stored log of a catalog is below both safety caps now in force. */
	belowCap(key: CatalogKey): boolean {
		const size = this.sizeOf(key);
		const limits = this.limits();
		return size.events < limits.maxEvents && size.bytes < limits.maxBytes;
	}

	/** Whether the catalog's network still exists (checked inside the caller's transaction). */
	hasNetwork(key: CatalogKey): boolean {
		return this.deps.networkOwner(key.networkID) !== undefined;
	}

	/**
	 * Stored events and bytes of a catalog, counted once and then kept up to date by every batch,
	 * so a gossip message never costs a scan of the whole log. Recounted when the log shrank
	 * (a deleted and re-added network).
	 */
	private readonly sizes = new Map<string, { events: number; bytes: number }>();
	private sizeOf(key: CatalogKey): { events: number; bytes: number } {
		const id = `${key.networkID}|${key.genesis}`;
		let size = this.sizes.get(id);
		if (!size || size.events !== catalogMaxSeq(this.db, key)) {
			const stats = catalogLogStats(this.db, key);
			size = { events: stats.events, bytes: stats.bytes };
			this.sizes.set(id, size);
		}
		return size;
	}

	/** Refuse an event for good, and every parked event waiting for it, which can never be stored either. */
	private reject(key: CatalogKey, hash: string, reason: string): void {
		const queue = [hash];
		markCatalogRejected(this.db, key, hash, reason);
		while (queue.length > 0) {
			for (const child of catalogPendingWaitingFor(this.db, key, queue.shift()!)) {
				removeCatalogPending(this.db, child.hash);
				markCatalogRejected(this.db, key, child.hash, 'refused ancestor');
				queue.push(child.hash);
			}
		}
	}

	/**
	 * Store parked events whose parents have all arrived meanwhile, e.g. after the cap was raised
	 * or space freed. Cheap when nothing waits; called at the start of every comparison round.
	 */
	async retryPending(key: CatalogKey, signal?: AbortSignal): Promise<CatalogAdmitResult> {
		const ready: IVerifiedCatalogEvent[] = [];
		for (const pending of catalogReadyPendingEvents(this.db, key)) {
			const { event, sig } = decode<{ event: unknown; sig: string }>(pending.blob);
			validateCatalogEventShape(event);
			ready.push({ hash: pending.hash, event, sig, blob: pending.blob });
		}
		if (ready.length === 0) return { outcomes: new Map(), stored: [] };
		return this.admit(key, ready, { sourcePeer: 'pending', allowPending: true, ...(signal ? { signal } : {}) });
	}

	/**
	 * Why an event with all parents stored can never be valid, or null. Only syntax of the signed
	 * bytes and the event's ancestors count: `via` must be an ancestor grant to the author (or
	 * `genesis` signed by the network owner), and a revocation's target an ancestor grant.
	 */
	private structuralRefusal(key: CatalogKey, owner: string, event: ICatalogEvent, hash: string): string | null {
		let role: CatalogRole = 'founder';
		if (event.via === CATALOG_VIA_GENESIS) {
			if (event.author !== owner) return 'genesis used by someone other than the network owner';
		} else {
			const grant = this.storedGrant(key, event.via);
			if (!grant) return 'via is not a grant of this catalog';
			if (grant.body.subject !== event.author) return 'via is a grant to someone else';
			if (!this.isAncestor(key, event.via, event.parents, hash)) return 'via is not an ancestor';
			role = grant.body.role;
		}
		// The permission matrix is fixed per rules version: a role that may never issue this grant
		// or revocation makes it invalid wherever it sits, exactly as the replay judges it.
		if (event.kind === 'grant' && !mayGrant(role, (event as ICatalogEvent<'grant'>).body.role)) return `${role} may not grant ${(event as ICatalogEvent<'grant'>).body.role}`;
		if (event.kind === 'category' && !catalogRoleMay(role, 'category:manage')) return `${role} may not manage categories`;
		if (event.kind === 'revoke') {
			const target = (event as ICatalogEvent<'revoke'>).body.target;
			if (target === CATALOG_VIA_GENESIS) return event.via === CATALOG_VIA_GENESIS ? null : 'only the founder renounces genesis';
			const targetGrant = this.storedGrant(key, target);
			if (!targetGrant) return 'revoke target is not a grant of this catalog';
			if (!this.isAncestor(key, target, event.parents, hash)) return 'revoke target is not an ancestor';
			if (target !== event.via && !mayRevoke(role, targetGrant.body.role)) return `${role} may not revoke ${targetGrant.body.role}`;
		}
		return null;
	}

	/** The decoded grant stored as `hash` in `key`, or null when it is not a stored grant. */
	private storedGrant(key: CatalogKey, hash: string): ICatalogEvent<'grant'> | null {
		const row = getCatalogEvent(this.db, hash);
		if (!row || row.networkID !== key.networkID || row.genesis !== key.genesis || row.kind !== 'grant') return null;
		return decode<{ event: ICatalogEvent<'grant'> }>(row.blob).event;
	}

	/**
	 * The latest events found to descend from each grant, at most {@link MAX_KNOWN_DESCENDANTS} per
	 * grant. A holder's next event builds on its previous one, directly or a few events above it, so
	 * the walk for it ends there instead of going down the whole log to the grant. A hash pins the
	 * whole history below its event, so an entry never goes stale, not even after the log was deleted
	 * and downloaded again.
	 */
	private readonly descendants = new Map<string, Set<string>>();

	private rememberDescendant(ancestor: string, descendant: string): void {
		let known = this.descendants.get(ancestor);
		if (!known) {
			// One entry per grant that was ever used; a flood of grants must not keep them all.
			if (this.descendants.size >= MAX_REMEMBERED_GRANTS) this.descendants.clear();
			this.descendants.set(ancestor, (known = new Set()));
		}
		known.add(descendant);
		if (known.size > MAX_KNOWN_DESCENDANTS) known.delete(known.values().next().value!);
	}

	/**
	 * Whether `ancestor` is reachable from `parents`, the parents of the event `descendant`. Every
	 * stored parent has a smaller `seq` than its child, so any path down to `ancestor` stays at or
	 * above its `seq` and the walk prunes everything below it; it also ends at any event already
	 * known to descend from `ancestor`.
	 */
	private isAncestor(key: CatalogKey, ancestor: string, parents: readonly string[], descendant: string): boolean {
		const floor = catalogEventSeq(this.db, key, ancestor);
		if (floor === null) return false;
		const known = this.descendants.get(ancestor);
		const seen = new Set<string>();
		const stack = [...parents];
		while (stack.length > 0) {
			const hash = stack.pop()!;
			if (hash === ancestor || known?.has(hash)) {
				this.rememberDescendant(ancestor, descendant);
				return true;
			}
			if (seen.has(hash)) continue;
			seen.add(hash);
			const seq = catalogEventSeq(this.db, key, hash);
			if (seq === null || seq <= floor) continue;
			stack.push(...catalogParents(this.db, hash));
		}
		return false;
	}

	private pendingLimits(): PendingLimits {
		return this.limits().pending;
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}
}
