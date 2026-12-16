import { type Database } from 'bun:sqlite';
import { catalogChainStart, catalogEventSeq, getCatalogCursor, nextCatalogChain, setCatalogCursor, type CatalogCursor, type CatalogKey } from '../db/catalog.ts';
import { CATALOG_PROTOCOL_LIMITS } from './catalog-protocol.ts';
import { verifyCatalogEventBlob, type IVerifiedCatalogEvent } from './catalog-event.ts';
import { type CatalogBlobResponse, type CatalogEventsResponse, type CatalogHeadsResponse, type CatalogLogResponse } from './catalog-protocol.ts';
import { type CatalogStore } from './catalog-store.ts';

/** One peer's side of the catalog protocol, as the syncing node sees it. */
export interface CatalogPeerClient {
	readonly peer: string;
	heads(key: CatalogKey, signal: AbortSignal): Promise<CatalogHeadsResponse>;
	log(key: CatalogKey, afterSeq: number, afterHash: string | undefined, signal: AbortSignal): Promise<CatalogLogResponse>;
	events(key: CatalogKey, want: readonly string[], signal: AbortSignal): Promise<CatalogEventsResponse>;
	/** One chunk of an image; only clients that fetch images provide it. */
	blob?(key: CatalogKey, hash: string, offset: number, signal: AbortSignal): Promise<CatalogBlobResponse>;
}

/** Budget of one sync session with one peer. Running out never counts as complete. */
export interface CatalogSessionBudget {
	readonly maxPages: number;
	readonly maxBytes: number;
	readonly deadlineMs: number;
}

/** Default session budget. */
export const CATALOG_SESSION_BUDGET: CatalogSessionBudget = { maxPages: 64, maxBytes: 16 * 1024 * 1024, deadlineMs: 60_000 };

/** After this many mismatches from one peer within an hour, its log is not read for an hour. */
const MISMATCH_LIMIT = 2;
const MISMATCH_WINDOW_MS = 60 * 60 * 1000;

/** How a session with one peer ended. */
export type CatalogSessionEnd =
	/** The whole log of the peer, up to the `maxSeq` its `heads` reported, is stored here. */
	| 'complete'
	/** Budget spent; the next session continues from the stored cursor. */
	| 'budget'
	/** The disk or the safety cap stops further storage. */
	| 'full'
	/** The peer misbehaved (order, missing parents, refused events); its session ends. */
	| 'blocked'
	/** The peer's log is skipped for a while after repeated cursor mismatches. */
	| 'backoff'
	/** The network was deleted or the session aborted. */
	| 'stopped';

/** Result of one session. */
export interface CatalogSessionResult {
	readonly end: CatalogSessionEnd;
	/** Events stored by this session (new ones only). */
	readonly stored: number;
	/** The peer's `heads` answer (unverified hints included), when it was obtained. */
	readonly heads?: CatalogHeadsResponse;
	/** Cursor position reached in the peer's log. */
	readonly lastSeq: number;
}

/** Dependencies of a sync session. */
export interface CatalogSyncDeps {
	readonly db: Database;
	readonly store: CatalogStore;
	now?(): number;
	/** Called after each stored page, for progress reporting. */
	onProgress?(fetched: number, target: number): void;
}

/**
 * Pull one peer's log into the local store, page by page from the cursor kept for that peer.
 * Every record of a page must have all its parents stored already (an honest log lists parents
 * first), the cursor moves only over stored or known events and in the same transaction as them,
 * and a cursor the peer no longer recognises (restored backup, lost commits) starts it over.
 */
export async function syncCatalogFromPeer(deps: CatalogSyncDeps, key: CatalogKey, client: CatalogPeerClient, signal: AbortSignal, budget: CatalogSessionBudget = CATALOG_SESSION_BUDGET): Promise<CatalogSessionResult> {
	const now = (): number => deps.now?.() ?? Date.now();
	const deadline = now() + budget.deadlineMs;
	let cursor: CatalogCursor = getCatalogCursor(deps.db, key, client.peer) ?? { lastSeq: 0, lastHash: catalogChainStart(key), backoffUntil: 0, mismatches: 0, mismatchWindowStart: 0 };
	if (cursor.backoffUntil > now()) return { end: 'backoff', stored: 0, lastSeq: cursor.lastSeq };
	const heads = await client.heads(key, signal);
	let stored = 0;
	let pages = 0;
	let bytes = 0;
	for (;;) {
		if (signal.aborted) return { end: 'stopped', stored, heads, lastSeq: cursor.lastSeq };
		if (pages >= budget.maxPages || bytes >= budget.maxBytes || now() > deadline) return { end: 'budget', stored, heads, lastSeq: cursor.lastSeq };
		const page = await client.log(key, cursor.lastSeq, cursor.lastSeq > 0 ? cursor.lastHash : undefined, signal);
		if (signal.aborted) return { end: 'stopped', stored, heads, lastSeq: cursor.lastSeq };
		pages++;
		if ('mismatch' in page) {
			const inWindow = now() - cursor.mismatchWindowStart < MISMATCH_WINDOW_MS;
			const mismatches = inWindow ? cursor.mismatches + 1 : 1;
			cursor = { lastSeq: 0, lastHash: catalogChainStart(key), backoffUntil: mismatches >= MISMATCH_LIMIT ? now() + MISMATCH_WINDOW_MS : 0, mismatches, mismatchWindowStart: inWindow ? cursor.mismatchWindowStart : now() };
			// Not for a network deleted meanwhile: its cursors (and their backoff) are gone with it.
			const reset = cursor;
			if (!deps.db.transaction(() => (deps.store.hasNetwork(key) ? (setCatalogCursor(deps.db, key, client.peer, reset), true) : false))()) return { end: 'stopped', stored, heads, lastSeq: 0 };
			if (cursor.backoffUntil > now()) return { end: 'backoff', stored, heads, lastSeq: 0 };
			continue;
		}
		// A page larger than any honest one is refused before a single signature is checked.
		if (!Array.isArray(page.events) || page.events.length > CATALOG_PROTOCOL_LIMITS.maxLogEvents) return { end: 'blocked', stored, heads, lastSeq: cursor.lastSeq };
		// Strictly increasing positions after the cursor, then signatures, before anything is stored.
		const verified: Array<{ seq: number; event: IVerifiedCatalogEvent }> = [];
		let previous = cursor.lastSeq;
		for (const record of page.events) {
			if (!Array.isArray(record) || !(record[1] instanceof Uint8Array)) return { end: 'blocked', stored, heads, lastSeq: cursor.lastSeq };
			const [seq, blob] = record as [number, Uint8Array];
			if (!Number.isSafeInteger(seq) || seq <= previous) return { end: 'blocked', stored, heads, lastSeq: cursor.lastSeq };
			previous = seq;
			bytes += blob.byteLength;
			try {
				verified.push({ seq, event: await verifyCatalogEventBlob(blob, { catalog: key.networkID, genesis: key.genesis }) });
			} catch {
				return { end: 'blocked', stored, heads, lastSeq: cursor.lastSeq };
			}
		}
		let next = cursor;
		const result = await deps.store.admit(
			key,
			verified.map(v => v.event),
			{
				sourcePeer: client.peer,
				signal,
				allowPending: false,
				inTransaction: outcomes => {
					// Advance over the longest prefix that is stored here now; the rest is fetched again.
					let chain = cursor.lastHash;
					let lastSeq = cursor.lastSeq;
					for (const { seq, event } of verified) {
						const outcome = outcomes.get(event.hash);
						if ((outcome !== 'stored' && outcome !== 'duplicate') || catalogEventSeq(deps.db, key, event.hash) === null) break;
						chain = nextCatalogChain(chain, seq, event.hash);
						lastSeq = seq;
					}
					next = { ...cursor, lastSeq, lastHash: chain };
					if (lastSeq !== cursor.lastSeq) setCatalogCursor(deps.db, key, client.peer, next);
				},
			}
		);
		stored += result.stored.length;
		if (signal.aborted) return { end: 'stopped', stored, heads, lastSeq: next.lastSeq };
		const advancedAll = next.lastSeq === previous || verified.length === 0;
		cursor = next;
		deps.onProgress?.(cursor.lastSeq, heads.maxSeq);
		if (result.full) return { end: 'full', stored, heads, lastSeq: cursor.lastSeq };
		if ([...result.outcomes.values()].some(outcome => outcome === 'no-network')) return { end: 'stopped', stored, heads, lastSeq: cursor.lastSeq };
		if (!advancedAll) return { end: 'blocked', stored, heads, lastSeq: cursor.lastSeq };
		if (page.complete || verified.length === 0) return { end: cursor.lastSeq >= heads.maxSeq ? 'complete' : 'budget', stored, heads, lastSeq: cursor.lastSeq };
	}
}
