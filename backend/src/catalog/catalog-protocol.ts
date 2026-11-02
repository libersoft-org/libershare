import { type Database } from 'bun:sqlite';
import { catalogChainAt, catalogHeads, catalogLogPage, catalogMaxSeq, countCatalogEntries, getCatalogEvent, type CatalogKey } from '../db/catalog.ts';
import { CATALOG_HASH_PATTERN } from './catalog-event.ts';

export { CATALOG_PROTOCOL } from '../protocol/constants.ts';

/** Limits of the catalog stream protocol; a responder never sends more, a requester never accepts more. */
export const CATALOG_PROTOCOL_LIMITS = {
	/** Largest frame on the catalog protocol. */
	maxFrameBytes: 1048576,
	maxHeads: 256,
	maxLogEvents: 256,
	maxLogBytes: 524288,
	maxWant: 64,
} as const;

/** Request of the catalog protocol. */
export type CatalogRequest = { readonly type: 'heads'; readonly catalog: string; readonly genesis: string } | { readonly type: 'log'; readonly catalog: string; readonly genesis: string; readonly afterSeq: number; readonly afterHash?: string } | { readonly type: 'events'; readonly catalog: string; readonly genesis: string; readonly want: readonly string[] };

/** Answer to `heads`. `events` and `entries` are unverified hints for the UI only. */
export interface CatalogHeadsResponse {
	readonly heads: string[];
	readonly more: boolean;
	readonly maxSeq: number;
	readonly events: number;
	readonly entries: number;
}

/** Answer to `log`: a page of the responder's log in its storage order, or a cursor mismatch. */
export type CatalogLogResponse = { readonly events: Array<[number, Uint8Array]>; readonly complete: boolean } | { readonly mismatch: true };

/** Answer to `events`. */
export interface CatalogEventsResponse {
	readonly events: Uint8Array[];
}

/** Error answer (unknown catalog, malformed request, busy). */
export interface CatalogErrorResponse {
	readonly error: 'unknown-catalog' | 'invalid-request' | 'busy';
}

/** Any answer of the catalog protocol. */
export type CatalogResponse = CatalogHeadsResponse | CatalogLogResponse | CatalogEventsResponse | CatalogErrorResponse;

function isKeyOf(request: Record<string, unknown>): boolean {
	return typeof request['catalog'] === 'string' && /^[0-9a-f]{64}$/.test(request['catalog']) && typeof request['genesis'] === 'string' && CATALOG_HASH_PATTERN.test(request['genesis']);
}

/** Check a decoded request against the closed protocol shape; null when it is not one. */
export function parseCatalogRequest(value: unknown): CatalogRequest | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const request = value as Record<string, unknown>;
	if (!isKeyOf(request)) return null;
	if (request['type'] === 'heads') return { type: 'heads', catalog: request['catalog'] as string, genesis: request['genesis'] as string };
	if (request['type'] === 'log') {
		const afterSeq = request['afterSeq'];
		const afterHash = request['afterHash'];
		if (typeof afterSeq !== 'number' || !Number.isSafeInteger(afterSeq) || afterSeq < 0) return null;
		if (afterHash !== undefined && (typeof afterHash !== 'string' || !/^[0-9a-f]{64}$/.test(afterHash))) return null;
		// A cursor past the start must prove which prefix it covers.
		if (afterSeq > 0 && afterHash === undefined) return null;
		return { type: 'log', catalog: request['catalog'] as string, genesis: request['genesis'] as string, afterSeq, ...(afterHash !== undefined ? { afterHash } : {}) };
	}
	if (request['type'] === 'events') {
		const want = request['want'];
		if (!Array.isArray(want) || want.length === 0 || want.length > CATALOG_PROTOCOL_LIMITS.maxWant || !want.every(hash => typeof hash === 'string' && CATALOG_HASH_PATTERN.test(hash))) return null;
		return { type: 'events', catalog: request['catalog'] as string, genesis: request['genesis'] as string, want };
	}
	return null;
}

/** Dependencies of the answering side. */
export interface CatalogResponderDeps {
	readonly db: Database;
	/** Whether this node holds the catalog (a joined network with that genesis). */
	hasCatalog(key: CatalogKey): boolean;
	/** Number of live items, preferably cached; a remote request must not cost a table scan. */
	entryCount?(key: CatalogKey): number;
}

/**
 * Answer one catalog request from the local log. Synchronous: every answer is a bounded read of
 * the database, and the caller owns streams, rate limits and admission.
 */
export function answerCatalogRequest(deps: CatalogResponderDeps, request: CatalogRequest): CatalogResponse {
	const key: CatalogKey = { networkID: request.catalog, genesis: request.genesis };
	if (!deps.hasCatalog(key)) return { error: 'unknown-catalog' };
	const { db } = deps;
	if (request.type === 'heads') {
		const heads = catalogHeads(db, key);
		const maxSeq = catalogMaxSeq(db, key);
		return { heads: heads.slice(0, CATALOG_PROTOCOL_LIMITS.maxHeads), more: heads.length > CATALOG_PROTOCOL_LIMITS.maxHeads, maxSeq, events: maxSeq, entries: deps.entryCount?.(key) ?? countCatalogEntries(db, key) };
	}
	if (request.type === 'log') {
		// The requester proves which prefix of our log it holds; anything else starts it over.
		const chain = catalogChainAt(db, key, request.afterSeq);
		if (chain === null || (request.afterSeq > 0 && chain !== request.afterHash)) return { mismatch: true };
		const page = catalogLogPage(db, key, request.afterSeq, CATALOG_PROTOCOL_LIMITS.maxLogEvents, CATALOG_PROTOCOL_LIMITS.maxLogBytes);
		const last = page[page.length - 1]?.seq ?? request.afterSeq;
		return { events: page.map((row): [number, Uint8Array] => [row.seq, row.blob]), complete: last >= catalogMaxSeq(db, key) };
	}
	// The same byte budget as a `log` page, so the answer always fits one frame.
	const events: Uint8Array[] = [];
	let bytes = 0;
	for (const hash of request.want) {
		const row = getCatalogEvent(db, hash);
		if (!row || row.networkID !== key.networkID || row.genesis !== key.genesis) continue;
		if (events.length > 0 && bytes + row.blob.byteLength > CATALOG_PROTOCOL_LIMITS.maxLogBytes) break;
		bytes += row.blob.byteLength;
		events.push(row.blob);
	}
	return { events };
}
