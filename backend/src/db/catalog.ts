import { type Database } from 'bun:sqlite';
import { CATALOG_IMAGE_LIMITS } from '../catalog/catalog-limits.ts';
import { CATALOG_CONTENT_TYPES } from '../catalog/catalog-content-type.ts';
import { createHash } from 'node:crypto';
import { CATALOG_DOMAIN } from '@shared';
import { CATALOG_REPORT_TABLES, initCatalogReportTables } from './catalog-reports.ts';

/**
 * Storage of network catalogs in the main database. Every table is keyed by the catalog
 * `(network_id, genesis)` and tied to its network only by that text: no foreign key to
 * `lishnets`, because reordering networks rewrites their rows and a cascade would wipe the
 * catalog each time. Deletion is always explicit ({@link deleteCatalogsOfNetwork}).
 */

/** Identity of one catalog: the network and the genesis hash derived from it. */
export interface CatalogKey {
	readonly networkID: string;
	readonly genesis: string;
}

/** One stored event row. `seq` is this node's storage order within the catalog. */
export interface StoredCatalogEvent {
	readonly hash: string;
	readonly seq: number;
	readonly chain: string;
	readonly author: string;
	readonly kind: string;
	readonly via: string;
	readonly blob: Uint8Array;
}

/** An event waiting for parents this node does not have yet. */
export interface PendingCatalogEvent {
	readonly hash: string;
	readonly blob: Uint8Array;
	readonly missing: string[];
	readonly sourcePeer: string;
	readonly receivedAt: number;
}

/** Sync position in one peer's log: everything up to `lastSeq` there is stored here. */
export interface CatalogCursor {
	readonly lastSeq: number;
	readonly lastHash: string;
	/** Earliest time (ms) a `log` from this peer may be asked again after repeated mismatches. */
	readonly backoffUntil: number;
	readonly mismatches: number;
	readonly mismatchWindowStart: number;
}

/** Outcome of the last comparisons with peers, which gates local writes. */
export interface CatalogSyncState {
	/** Whether the whole log of at least one peer has been pulled at least once. */
	readonly fullyLoaded: boolean;
	/** Time (ms) of the last successful comparison, 0 when none. */
	readonly lastComparedAt: number;
	/** How many peers the last comparison round reached. */
	readonly comparedPeers: number;
}

/** Create the catalog tables. Called once from {@link openDatabase}. */
export function initCatalogTables(db: Database): void {
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_events (
			hash         TEXT PRIMARY KEY,
			network_id   TEXT NOT NULL,
			genesis      TEXT NOT NULL,
			seq          INTEGER NOT NULL,
			chain        TEXT NOT NULL,
			author       TEXT NOT NULL,
			kind         TEXT NOT NULL,
			via          TEXT NOT NULL,
			blob         BLOB NOT NULL,
			received_at  INTEGER NOT NULL,
			UNIQUE (network_id, genesis, seq)
		)
	`);
	// An incremental update reads every grant and revocation; that must not scan the whole log.
	db.run('CREATE INDEX IF NOT EXISTS idx_catalog_events_kind ON catalog_events(network_id, genesis, kind, seq)');
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_edges (
			child   TEXT NOT NULL,
			parent  TEXT NOT NULL,
			PRIMARY KEY (child, parent)
		) WITHOUT ROWID
	`);
	db.run('CREATE INDEX IF NOT EXISTS idx_catalog_edges_parent ON catalog_edges(parent)');
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_heads (
			network_id  TEXT NOT NULL,
			genesis     TEXT NOT NULL,
			hash        TEXT NOT NULL,
			PRIMARY KEY (network_id, genesis, hash)
		) WITHOUT ROWID
	`);
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_pending (
			hash         TEXT PRIMARY KEY,
			network_id   TEXT NOT NULL,
			genesis      TEXT NOT NULL,
			blob         BLOB NOT NULL,
			missing      TEXT NOT NULL,
			source_peer  TEXT NOT NULL,
			received_at  INTEGER NOT NULL
		)
	`);
	db.run('CREATE INDEX IF NOT EXISTS idx_catalog_pending_catalog ON catalog_pending(network_id, genesis, source_peer, received_at)');
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_pending_wants (
			parent   TEXT NOT NULL,
			pending  TEXT NOT NULL,
			PRIMARY KEY (parent, pending)
		) WITHOUT ROWID
	`);
	// Looking up what one parked event still waits for must not scan every parked event's wants.
	db.run('CREATE INDEX IF NOT EXISTS idx_catalog_pending_wants_pending ON catalog_pending_wants(pending, parent)');
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_rejected (
			hash        TEXT PRIMARY KEY,
			network_id  TEXT NOT NULL,
			genesis     TEXT NOT NULL,
			reason      TEXT NOT NULL
		)
	`);
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_peer_cursors (
			network_id             TEXT NOT NULL,
			genesis                TEXT NOT NULL,
			peer                   TEXT NOT NULL,
			last_seq               INTEGER NOT NULL,
			last_hash              TEXT NOT NULL,
			backoff_until          INTEGER NOT NULL DEFAULT 0,
			mismatches             INTEGER NOT NULL DEFAULT 0,
			mismatch_window_start  INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (network_id, genesis, peer)
		) WITHOUT ROWID
	`);
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_sync_state (
			network_id        TEXT NOT NULL,
			genesis           TEXT NOT NULL,
			fully_loaded      BOOL NOT NULL DEFAULT FALSE,
			last_compared_at  INTEGER NOT NULL DEFAULT 0,
			compared_peers    INTEGER NOT NULL DEFAULT 0,
			locked            TEXT,
			PRIMARY KEY (network_id, genesis)
		) WITHOUT ROWID
	`);
	// Databases created before the lock existed get the column; NULL means not locked.
	if (
		!db
			.query<{ name: string }, []>('PRAGMA table_info(catalog_sync_state)')
			.all()
			.some(column => column.name === 'locked')
	)
		db.run('ALTER TABLE catalog_sync_state ADD COLUMN locked TEXT');
	// Original images by hash, kept while a live item refers to them or an upload is reserved. The
	// bytes are stored in transfer-sized chunks, so serving one chunk never reads the whole file.
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_image_files (
			network_id      TEXT NOT NULL,
			genesis         TEXT NOT NULL,
			hash            TEXT NOT NULL,
			mime            TEXT NOT NULL,
			size            INTEGER NOT NULL,
			reserved_until  INTEGER,
			PRIMARY KEY (network_id, genesis, hash)
		) WITHOUT ROWID
	`);
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_image_chunks (
			network_id  TEXT NOT NULL,
			genesis     TEXT NOT NULL,
			hash        TEXT NOT NULL,
			idx         INTEGER NOT NULL,
			data        BLOB NOT NULL,
			PRIMARY KEY (network_id, genesis, hash, idx)
		)
	`);
	db.run('CREATE TABLE IF NOT EXISTS catalog_meta (name TEXT PRIMARY KEY, version INTEGER NOT NULL)');
	initDerivedTables(db);
	initCatalogReportTables(db);
}

/**
 * Version of the derived tables, rebuilt from the log by every replay. Bumping it drops and
 * recreates the derived tables only; the replay gives the same result from the same events.
 */
const DERIVED_SCHEMA_VERSION = 4;

/** Tables holding state derived from the log; dropped together on a schema change. */
const DERIVED_TABLES: readonly string[] = ['catalog_entries', 'catalog_entries_fts', 'catalog_roles', 'catalog_entry_images', 'catalog_categories', 'catalog_item_events', 'catalog_derived_state'];

function initDerivedTables(db: Database): void {
	const stored = db.query<{ version: number }, []>("SELECT version FROM catalog_meta WHERE name = 'derived'").get()?.version;
	if (stored !== undefined && stored !== DERIVED_SCHEMA_VERSION) {
		for (const table of DERIVED_TABLES) db.run(`DROP TABLE IF EXISTS ${table}`);
	}
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_entries (
			network_id          TEXT NOT NULL,
			genesis             TEXT NOT NULL,
			lish_id             TEXT NOT NULL,
			manifest_hash       TEXT NOT NULL,
			deleted             BOOL NOT NULL,
			event               TEXT,
			name                TEXT,
			description         TEXT,
			tags                TEXT,
			content_type        TEXT,
			category            TEXT,
			total_size          INTEGER,
			file_count          INTEGER,
			images              TEXT,
			manifest_publisher  TEXT,
			editor              TEXT,
			owner               TEXT,
			added_as            TEXT,
			protected           BOOL,
			text_rowid          INTEGER,
			PRIMARY KEY (network_id, genesis, lish_id)
		) WITHOUT ROWID
	`);
	db.run('CREATE VIRTUAL TABLE IF NOT EXISTS catalog_entries_fts USING fts5(network_id UNINDEXED, genesis UNINDEXED, lish_id UNINDEXED, name, description, tags)');
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_roles (
			network_id  TEXT NOT NULL,
			genesis     TEXT NOT NULL,
			subject     TEXT NOT NULL,
			role        TEXT NOT NULL,
			grant_hash  TEXT NOT NULL,
			PRIMARY KEY (network_id, genesis, grant_hash)
		) WITHOUT ROWID
	`);
	// Which live item refers to which image, so serving or keeping an image never scans the items.
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_entry_images (
			network_id  TEXT NOT NULL,
			genesis     TEXT NOT NULL,
			hash        TEXT NOT NULL,
			lish_id     TEXT NOT NULL,
			mime        TEXT NOT NULL,
			size        INTEGER NOT NULL,
			PRIMARY KEY (network_id, genesis, hash, lish_id)
		) WITHOUT ROWID
	`);
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_categories (
			network_id  TEXT NOT NULL,
			genesis     TEXT NOT NULL,
			id          TEXT NOT NULL,
			name        TEXT NOT NULL,
			PRIMARY KEY (network_id, genesis, id)
		) WITHOUT ROWID
	`);
	db.run('CREATE INDEX IF NOT EXISTS idx_catalog_entry_images_item ON catalog_entry_images(network_id, genesis, lish_id)');
	// Which stored events belong to which item, so an update replays only the items a batch touched.
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_item_events (
			network_id  TEXT NOT NULL,
			genesis     TEXT NOT NULL,
			lish_id     TEXT NOT NULL,
			seq         INTEGER NOT NULL,
			PRIMARY KEY (network_id, genesis, lish_id, seq)
		) WITHOUT ROWID
	`);
	// How far the derived tables follow the log: everything up to `applied_seq`, whose chain value
	// pins exactly which prefix that was.
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_derived_state (
			network_id     TEXT NOT NULL,
			genesis        TEXT NOT NULL,
			applied_seq    INTEGER NOT NULL,
			applied_chain  TEXT NOT NULL,
			PRIMARY KEY (network_id, genesis)
		) WITHOUT ROWID
	`);
	db.run("INSERT INTO catalog_meta (name, version) VALUES ('derived', ?) ON CONFLICT (name) DO UPDATE SET version = excluded.version", [DERIVED_SCHEMA_VERSION]);
}

/** Catalog tables holding a network's log, everything derived from it and its images. */
const CATALOG_LOG_TABLES: readonly string[] = ['catalog_events', 'catalog_heads', 'catalog_pending', 'catalog_rejected', 'catalog_peer_cursors', 'catalog_sync_state', ...DERIVED_TABLES, 'catalog_image_files', 'catalog_image_chunks'];

/** Every catalog table that belongs to a network's library (expectations of running downloads do not). */
export const CATALOG_NETWORK_TABLES: readonly string[] = [...CATALOG_LOG_TABLES, ...CATALOG_REPORT_TABLES];

/** `C₀` of a catalog's log chain. */
export function catalogChainStart(key: CatalogKey): string {
	return createHash('sha256').update(`${CATALOG_DOMAIN.log}${key.networkID}\n${key.genesis}`).digest('hex');
}

/** `Cᵢ = SHA-256(Cᵢ₋₁ ‖ seq as 8 bytes big-endian ‖ 32 bytes of the event hash)`. */
export function nextCatalogChain(previous: string, seq: number, eventHash: string): string {
	const seqBytes = Buffer.alloc(8);
	seqBytes.writeBigUInt64BE(BigInt(seq));
	return createHash('sha256')
		.update(Buffer.from(previous, 'hex'))
		.update(seqBytes)
		.update(Buffer.from(eventHash.slice('sha256:'.length), 'hex'))
		.digest('hex');
}

/** The stored event with `hash`, from any catalog. */
export function getCatalogEvent(db: Database, hash: string): (StoredCatalogEvent & CatalogKey) | null {
	const row = db.query<{ hash: string; network_id: string; genesis: string; seq: number; chain: string; author: string; kind: string; via: string; blob: Uint8Array }, [string]>('SELECT hash, network_id, genesis, seq, chain, author, kind, via, blob FROM catalog_events WHERE hash = ?').get(hash);
	if (!row) return null;
	return { hash: row.hash, networkID: row.network_id, genesis: row.genesis, seq: row.seq, chain: row.chain, author: row.author, kind: row.kind, via: row.via, blob: row.blob };
}

/** Storage position of a stored event of `key`, or null. */
export function catalogEventSeq(db: Database, key: CatalogKey, hash: string): number | null {
	return db.query<{ seq: number }, [string, string, string]>('SELECT seq FROM catalog_events WHERE hash = ? AND network_id = ? AND genesis = ?').get(hash, key.networkID, key.genesis)?.seq ?? null;
}

/** Parents of a stored event. */
export function catalogParents(db: Database, hash: string): string[] {
	return db
		.query<{ parent: string }, [string]>('SELECT parent FROM catalog_edges WHERE child = ?')
		.all(hash)
		.map(r => r.parent);
}

/** Size of a catalog's log here: highest `seq`, event count and stored bytes. */
export function catalogLogStats(db: Database, key: CatalogKey): { maxSeq: number; events: number; bytes: number } {
	const row = db.query<{ maxSeq: number | null; events: number; bytes: number | null }, [string, string]>('SELECT MAX(seq) AS maxSeq, COUNT(*) AS events, SUM(LENGTH(blob)) AS bytes FROM catalog_events WHERE network_id = ? AND genesis = ?').get(key.networkID, key.genesis);
	return { maxSeq: row?.maxSeq ?? 0, events: row?.events ?? 0, bytes: row?.bytes ?? 0 };
}

/**
 * Highest `seq` of a catalog, from the unique index. Positions run from 1 without gaps (only whole
 * catalogs are ever deleted), so this is also the number of stored events.
 */
export function catalogMaxSeq(db: Database, key: CatalogKey): number {
	return db.query<{ seq: number }, [string, string]>('SELECT seq FROM catalog_events WHERE network_id = ? AND genesis = ? ORDER BY seq DESC LIMIT 1').get(key.networkID, key.genesis)?.seq ?? 0;
}

/** Ready pending events of a catalog: every parent they wait for is stored now. */
export function catalogReadyPendingEvents(db: Database, key: CatalogKey): PendingCatalogEvent[] {
	return db
		.query<{ hash: string; blob: Uint8Array; missing: string; source_peer: string; received_at: number }, [string, string]>('SELECT p.hash, p.blob, p.missing, p.source_peer, p.received_at FROM catalog_pending p WHERE p.network_id = ? AND p.genesis = ? AND NOT EXISTS (SELECT 1 FROM catalog_pending_wants w WHERE w.pending = p.hash AND NOT EXISTS (SELECT 1 FROM catalog_events e WHERE e.hash = w.parent AND e.network_id = p.network_id AND e.genesis = p.genesis)) ORDER BY p.received_at, p.hash')
		.all(key.networkID, key.genesis)
		.map(r => ({ hash: r.hash, blob: r.blob, missing: JSON.parse(r.missing) as string[], sourcePeer: r.source_peer, receivedAt: r.received_at }));
}

/** The chain value stored with `seq`, or null when this node has no event there. */
export function catalogChainAt(db: Database, key: CatalogKey, seq: number): string | null {
	if (seq === 0) return catalogChainStart(key);
	return db.query<{ chain: string }, [string, string, number]>('SELECT chain FROM catalog_events WHERE network_id = ? AND genesis = ? AND seq = ?').get(key.networkID, key.genesis, seq)?.chain ?? null;
}

/**
 * Append a verified event whose parents are all stored. Must run inside the caller's transaction:
 * the next `seq`, the chain, the edges and the heads change together or not at all.
 */
export function appendCatalogEvent(db: Database, key: CatalogKey, event: { hash: string; author: string; kind: string; via: string; parents: readonly string[]; blob: Uint8Array }, receivedAt: number): { seq: number; chain: string } {
	const last = db.query<{ seq: number; chain: string }, [string, string]>('SELECT seq, chain FROM catalog_events WHERE network_id = ? AND genesis = ? ORDER BY seq DESC LIMIT 1').get(key.networkID, key.genesis);
	const seq = (last?.seq ?? 0) + 1;
	const chain = nextCatalogChain(last?.chain ?? catalogChainStart(key), seq, event.hash);
	db.run('INSERT INTO catalog_events (hash, network_id, genesis, seq, chain, author, kind, via, blob, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [event.hash, key.networkID, key.genesis, seq, chain, event.author, event.kind, event.via, event.blob, receivedAt]);
	for (const parent of event.parents) {
		db.run('INSERT INTO catalog_edges (child, parent) VALUES (?, ?)', [event.hash, parent]);
		db.run('DELETE FROM catalog_heads WHERE network_id = ? AND genesis = ? AND hash = ?', [key.networkID, key.genesis, parent]);
	}
	db.run('INSERT OR IGNORE INTO catalog_heads (network_id, genesis, hash) VALUES (?, ?, ?)', [key.networkID, key.genesis, event.hash]);
	return { seq, chain };
}

/** Current heads of a catalog (stored events without stored children), sorted. */
export function catalogHeads(db: Database, key: CatalogKey): string[] {
	return db
		.query<{ hash: string }, [string, string]>('SELECT hash FROM catalog_heads WHERE network_id = ? AND genesis = ? ORDER BY hash')
		.all(key.networkID, key.genesis)
		.map(r => r.hash);
}

/** Stored events of a catalog after `afterSeq`, in storage order, within a count and byte budget. */
export function catalogLogPage(db: Database, key: CatalogKey, afterSeq: number, maxEvents: number, maxBytes: number): Array<{ seq: number; hash: string; blob: Uint8Array }> {
	const rows = db.query<{ seq: number; hash: string; blob: Uint8Array }, [string, string, number, number]>('SELECT seq, hash, blob FROM catalog_events WHERE network_id = ? AND genesis = ? AND seq > ? ORDER BY seq LIMIT ?').all(key.networkID, key.genesis, afterSeq, maxEvents);
	const page: Array<{ seq: number; hash: string; blob: Uint8Array }> = [];
	let bytes = 0;
	for (const row of rows) {
		if (page.length > 0 && bytes + row.blob.byteLength > maxBytes) break;
		bytes += row.blob.byteLength;
		page.push(row);
	}
	return page;
}

/** Every stored event of a catalog in storage order (for replay). */
export function catalogEventsInOrder(db: Database, key: CatalogKey): Array<{ hash: string; seq: number; blob: Uint8Array }> {
	return db.query<{ hash: string; seq: number; blob: Uint8Array }, [string, string]>('SELECT hash, seq, blob FROM catalog_events WHERE network_id = ? AND genesis = ? ORDER BY seq').all(key.networkID, key.genesis);
}

/** Stored events of a catalog after `afterSeq`, in storage order. */
export function catalogEventsAfter(db: Database, key: CatalogKey, afterSeq: number): Array<{ hash: string; seq: number; kind: string; blob: Uint8Array }> {
	return db.query<{ hash: string; seq: number; kind: string; blob: Uint8Array }, [string, string, number]>('SELECT hash, seq, kind, blob FROM catalog_events WHERE network_id = ? AND genesis = ? AND seq > ? ORDER BY seq').all(key.networkID, key.genesis, afterSeq);
}

/** Every grant, revocation and category event of a catalog: what any item's state may depend on besides its own events. */
export function catalogControlEvents(db: Database, key: CatalogKey): Array<{ hash: string; seq: number; blob: Uint8Array }> {
	return db.query<{ hash: string; seq: number; blob: Uint8Array }, [string, string]>("SELECT hash, seq, blob FROM catalog_events WHERE network_id = ? AND genesis = ? AND kind IN ('grant', 'revoke', 'category')").all(key.networkID, key.genesis);
}

/** Stored events of one item, as far as {@link addCatalogItemEvents} recorded them. */
export function catalogItemEvents(db: Database, key: CatalogKey, lishID: string): Array<{ hash: string; seq: number; blob: Uint8Array }> {
	return db.query<{ hash: string; seq: number; blob: Uint8Array }, [string, string, string]>('SELECT e.hash, e.seq, e.blob FROM catalog_item_events i JOIN catalog_events e ON e.network_id = i.network_id AND e.genesis = i.genesis AND e.seq = i.seq WHERE i.network_id = ? AND i.genesis = ? AND i.lish_id = ?').all(key.networkID, key.genesis, lishID);
}

/** Record which item stored events belong to; `replace` first forgets every earlier record of the catalog. */
export function addCatalogItemEvents(db: Database, key: CatalogKey, rows: ReadonlyArray<{ lishID: string; seq: number }>, replace: boolean = false): void {
	if (replace) db.run('DELETE FROM catalog_item_events WHERE network_id = ? AND genesis = ?', [key.networkID, key.genesis]);
	const insert = db.prepare('INSERT OR IGNORE INTO catalog_item_events (network_id, genesis, lish_id, seq) VALUES (?, ?, ?, ?)');
	for (const row of rows) insert.run(key.networkID, key.genesis, row.lishID, row.seq);
}

/** Parent links of the events after `afterSeq` as storage positions, ordered by child. */
export function catalogParentSeqsAfter(db: Database, key: CatalogKey, afterSeq: number): Array<{ child: number; parent: number }> {
	return db.query<{ child: number; parent: number }, [string, string, number]>('SELECT c.seq AS child, p.seq AS parent FROM catalog_events c JOIN catalog_edges ed ON ed.child = c.hash JOIN catalog_events p ON p.hash = ed.parent WHERE c.network_id = ? AND c.genesis = ? AND c.seq > ? ORDER BY c.seq').all(key.networkID, key.genesis, afterSeq);
}

/** How far the derived tables of a catalog follow its log, or null when nothing says so. */
export function getCatalogDerivedMark(db: Database, key: CatalogKey): { appliedSeq: number; appliedChain: string } | null {
	const row = db.query<{ applied_seq: number; applied_chain: string }, [string, string]>('SELECT applied_seq, applied_chain FROM catalog_derived_state WHERE network_id = ? AND genesis = ?').get(key.networkID, key.genesis);
	return row ? { appliedSeq: row.applied_seq, appliedChain: row.applied_chain } : null;
}

/** Record that the derived tables now follow the log up to `appliedSeq` (in the transaction that wrote them). */
export function setCatalogDerivedMark(db: Database, key: CatalogKey, appliedSeq: number, appliedChain: string): void {
	db.run('INSERT INTO catalog_derived_state (network_id, genesis, applied_seq, applied_chain) VALUES (?, ?, ?, ?) ON CONFLICT (network_id, genesis) DO UPDATE SET applied_seq = excluded.applied_seq, applied_chain = excluded.applied_chain', [key.networkID, key.genesis, appliedSeq, appliedChain]);
}

/** Most refusals kept per catalog. Forgetting one is safe: a descendant still lacks a stored parent. */
export const MAX_CATALOG_REJECTED = 10_000;

/** Record a permanently refused event, so its descendants are refused the same way; the oldest records go first. */
export function markCatalogRejected(db: Database, key: CatalogKey, hash: string, reason: string): void {
	db.run('INSERT OR IGNORE INTO catalog_rejected (hash, network_id, genesis, reason) VALUES (?, ?, ?, ?)', [hash, key.networkID, key.genesis, reason]);
	db.run('DELETE FROM catalog_rejected WHERE network_id = ? AND genesis = ? AND rowid IN (SELECT rowid FROM catalog_rejected WHERE network_id = ? AND genesis = ? ORDER BY rowid DESC LIMIT -1 OFFSET ?)', [key.networkID, key.genesis, key.networkID, key.genesis, MAX_CATALOG_REJECTED]);
}

/** Whether any of `hashes` was permanently refused in `key`. */
export function anyCatalogRejected(db: Database, key: CatalogKey, hashes: readonly string[]): boolean {
	const query = db.query<{ c: number }, [string, string, string]>('SELECT COUNT(*) AS c FROM catalog_rejected WHERE hash = ? AND network_id = ? AND genesis = ?');
	return hashes.some(hash => (query.get(hash, key.networkID, key.genesis)?.c ?? 0) > 0);
}

/** Pending events of a catalog from one source, oldest first. */
function pendingOfSource(db: Database, key: CatalogKey, source: string): Array<{ hash: string; size: number }> {
	return db.query<{ hash: string; size: number }, [string, string, string]>('SELECT hash, LENGTH(blob) AS size FROM catalog_pending WHERE network_id = ? AND genesis = ? AND source_peer = ? ORDER BY received_at, hash').all(key.networkID, key.genesis, source);
}

/** Totals of a catalog's pending events, overall or for one source. */
export function catalogPendingTotals(db: Database, key: CatalogKey, source?: string): { events: number; bytes: number } {
	const row = source === undefined ? db.query<{ events: number; bytes: number | null }, [string, string]>('SELECT COUNT(*) AS events, SUM(LENGTH(blob)) AS bytes FROM catalog_pending WHERE network_id = ? AND genesis = ?').get(key.networkID, key.genesis) : db.query<{ events: number; bytes: number | null }, [string, string, string]>('SELECT COUNT(*) AS events, SUM(LENGTH(blob)) AS bytes FROM catalog_pending WHERE network_id = ? AND genesis = ? AND source_peer = ?').get(key.networkID, key.genesis, source);
	return { events: row?.events ?? 0, bytes: row?.bytes ?? 0 };
}

/** Limits of the pending area, per catalog and per source peer. */
export interface PendingLimits {
	readonly maxEvents: number;
	readonly maxBytes: number;
	readonly maxEventsPerSource: number;
	readonly maxBytesPerSource: number;
}

/**
 * Park an event until its missing parents arrive. Over a limit, the oldest pending events of the
 * same source make room first; a source never pushes out another source's events, so a flood from
 * one peer cannot evict what honest peers sent. Returns false when the event could not be parked.
 */
export function addCatalogPending(db: Database, key: CatalogKey, event: { hash: string; blob: Uint8Array; missing: readonly string[]; sourcePeer: string }, receivedAt: number, limits: PendingLimits): boolean {
	if (db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM catalog_pending WHERE hash = ?').get(event.hash)!.c > 0) return true;
	const size = event.blob.byteLength;
	if (size > limits.maxBytesPerSource) return false;
	const own = pendingOfSource(db, key, event.sourcePeer);
	let ownEvents = own.length;
	let ownBytes = own.reduce((sum, row) => sum + row.size, 0);
	let total = catalogPendingTotals(db, key);
	let evict = 0;
	while (evict < own.length && (ownEvents + 1 > limits.maxEventsPerSource || ownBytes + size > limits.maxBytesPerSource || total.events + 1 > limits.maxEvents || total.bytes + size > limits.maxBytes)) {
		removeCatalogPending(db, own[evict]!.hash);
		ownEvents--;
		ownBytes -= own[evict]!.size;
		total = { events: total.events - 1, bytes: total.bytes - own[evict]!.size };
		evict++;
	}
	if (ownEvents + 1 > limits.maxEventsPerSource || ownBytes + size > limits.maxBytesPerSource || total.events + 1 > limits.maxEvents || total.bytes + size > limits.maxBytes) return false;
	db.run('INSERT INTO catalog_pending (hash, network_id, genesis, blob, missing, source_peer, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [event.hash, key.networkID, key.genesis, event.blob, JSON.stringify(event.missing), event.sourcePeer, receivedAt]);
	for (const parent of event.missing) db.run('INSERT OR IGNORE INTO catalog_pending_wants (parent, pending) VALUES (?, ?)', [parent, event.hash]);
	return true;
}

/** Drop one pending event and its wants. */
export function removeCatalogPending(db: Database, hash: string): void {
	db.run('DELETE FROM catalog_pending WHERE hash = ?', [hash]);
	db.run('DELETE FROM catalog_pending_wants WHERE pending = ?', [hash]);
}

/** Pending events of catalog `key` that were waiting for `parent`. */
export function catalogPendingWaitingFor(db: Database, key: CatalogKey, parent: string): PendingCatalogEvent[] {
	return db
		.query<{ hash: string; blob: Uint8Array; missing: string; source_peer: string; received_at: number }, [string, string, string]>('SELECT p.hash, p.blob, p.missing, p.source_peer, p.received_at FROM catalog_pending_wants w JOIN catalog_pending p ON p.hash = w.pending WHERE w.parent = ? AND p.network_id = ? AND p.genesis = ? ORDER BY p.received_at, p.hash')
		.all(parent, key.networkID, key.genesis)
		.map(r => ({ hash: r.hash, blob: r.blob, missing: JSON.parse(r.missing) as string[], sourcePeer: r.source_peer, receivedAt: r.received_at }));
}

/** Every pending event of a catalog, oldest first. */
export function catalogPendingEvents(db: Database, key: CatalogKey): PendingCatalogEvent[] {
	return db
		.query<{ hash: string; blob: Uint8Array; missing: string; source_peer: string; received_at: number }, [string, string]>('SELECT hash, blob, missing, source_peer, received_at FROM catalog_pending WHERE network_id = ? AND genesis = ? ORDER BY received_at, hash')
		.all(key.networkID, key.genesis)
		.map(r => ({ hash: r.hash, blob: r.blob, missing: JSON.parse(r.missing) as string[], sourcePeer: r.source_peer, receivedAt: r.received_at }));
}

/** Missing parents of every pending event of a catalog (what to ask peers for). */
export function catalogMissingParents(db: Database, key: CatalogKey, limit: number): string[] {
	return db
		.query<{ parent: string }, [string, string, number]>('SELECT DISTINCT w.parent FROM catalog_pending_wants w JOIN catalog_pending p ON p.hash = w.pending WHERE p.network_id = ? AND p.genesis = ? LIMIT ?')
		.all(key.networkID, key.genesis, limit)
		.map(r => r.parent);
}

/** Sync cursor in `peer`'s log, or null before the first page from it. */
export function getCatalogCursor(db: Database, key: CatalogKey, peer: string): CatalogCursor | null {
	const row = db.query<{ last_seq: number; last_hash: string; backoff_until: number; mismatches: number; mismatch_window_start: number }, [string, string, string]>('SELECT last_seq, last_hash, backoff_until, mismatches, mismatch_window_start FROM catalog_peer_cursors WHERE network_id = ? AND genesis = ? AND peer = ?').get(key.networkID, key.genesis, peer);
	if (!row) return null;
	return { lastSeq: row.last_seq, lastHash: row.last_hash, backoffUntil: row.backoff_until, mismatches: row.mismatches, mismatchWindowStart: row.mismatch_window_start };
}

/** Store the cursor in `peer`'s log; run in the same transaction as the page it covers. */
export function setCatalogCursor(db: Database, key: CatalogKey, peer: string, cursor: CatalogCursor): void {
	db.run('INSERT INTO catalog_peer_cursors (network_id, genesis, peer, last_seq, last_hash, backoff_until, mismatches, mismatch_window_start) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (network_id, genesis, peer) DO UPDATE SET last_seq = excluded.last_seq, last_hash = excluded.last_hash, backoff_until = excluded.backoff_until, mismatches = excluded.mismatches, mismatch_window_start = excluded.mismatch_window_start', [key.networkID, key.genesis, peer, cursor.lastSeq, cursor.lastHash, cursor.backoffUntil, cursor.mismatches, cursor.mismatchWindowStart]);
}

/** Sync state of a catalog; a catalog never compared is not loaded. */
export function getCatalogSyncState(db: Database, key: CatalogKey): CatalogSyncState {
	const row = db.query<{ fully_loaded: number; last_compared_at: number; compared_peers: number }, [string, string]>('SELECT fully_loaded, last_compared_at, compared_peers FROM catalog_sync_state WHERE network_id = ? AND genesis = ?').get(key.networkID, key.genesis);
	return { fullyLoaded: row?.fully_loaded === 1, lastComparedAt: row?.last_compared_at ?? 0, comparedPeers: row?.compared_peers ?? 0 };
}

/** Why a catalog is locked: it reached the local history cap or the free-disk floor. */
export type CatalogLock = 'cap' | 'disk';

/** The lock of a catalog, or null when it is not locked. */
export function getCatalogLock(db: Database, key: CatalogKey): CatalogLock | null {
	const row = db.query<{ locked: string | null }, [string, string]>('SELECT locked FROM catalog_sync_state WHERE network_id = ? AND genesis = ?').get(key.networkID, key.genesis);
	return row?.locked === 'cap' || row?.locked === 'disk' ? row.locked : null;
}

/** Lock a catalog, or unlock it with null. Leaves the rest of its sync state alone. */
export function setCatalogLock(db: Database, key: CatalogKey, lock: CatalogLock | null): void {
	db.run('INSERT INTO catalog_sync_state (network_id, genesis, locked) VALUES (?, ?, ?) ON CONFLICT (network_id, genesis) DO UPDATE SET locked = excluded.locked', [key.networkID, key.genesis, lock]);
}

/** Store the sync state of a catalog. */
export function setCatalogSyncState(db: Database, key: CatalogKey, state: CatalogSyncState): void {
	db.run('INSERT INTO catalog_sync_state (network_id, genesis, fully_loaded, last_compared_at, compared_peers) VALUES (?, ?, ?, ?, ?) ON CONFLICT (network_id, genesis) DO UPDATE SET fully_loaded = excluded.fully_loaded, last_compared_at = excluded.last_compared_at, compared_peers = excluded.compared_peers', [key.networkID, key.genesis, state.fullyLoaded ? 1 : 0, state.lastComparedAt, state.comparedPeers]);
}

/**
 * Delete every catalog of a network: events, edges, heads, pending, refusals, cursors, sync
 * state and reports. Run inside the transaction that deletes the network row, so a re-added network starts
 * from an empty library and nothing half-deleted is ever visible. `keepReports` keeps the reports
 * of a network that stays, whose library is only downloaded again.
 */
export function deleteCatalogsOfNetwork(db: Database, networkID: string, keepReports: boolean = false): void {
	db.run('DELETE FROM catalog_edges WHERE child IN (SELECT hash FROM catalog_events WHERE network_id = ?)', [networkID]);
	db.run('DELETE FROM catalog_pending_wants WHERE pending IN (SELECT hash FROM catalog_pending WHERE network_id = ?)', [networkID]);
	for (const table of keepReports ? CATALOG_LOG_TABLES : CATALOG_NETWORK_TABLES) db.run(`DELETE FROM ${table} WHERE network_id = ?`, [networkID]);
}

/** Delete every catalog of every network (factory reset of networks). */
export function clearCatalogData(db: Database): void {
	db.run('DELETE FROM catalog_edges');
	db.run('DELETE FROM catalog_pending_wants');
	for (const table of CATALOG_NETWORK_TABLES) db.run(`DELETE FROM ${table}`);
}

/** One derived item row. */
export interface CatalogEntryRow {
	readonly lishID: string;
	readonly manifestHash: string;
	readonly deleted: boolean;
	readonly event?: string;
	readonly name?: string;
	readonly description?: string;
	readonly tags?: string[];
	readonly contentType?: string;
	readonly category?: string;
	readonly totalSize?: number;
	readonly fileCount?: number;
	readonly images?: unknown[];
	readonly manifestPublisher?: string;
	readonly editor?: string;
	readonly owner?: string;
	readonly addedAs?: string;
	readonly protected?: boolean;
}

/** One derived role row. */
export interface CatalogRoleRow {
	readonly subject: string;
	readonly role: string;
	readonly grant: string;
}

/** One live custom category. */
export interface CatalogCategoryRow {
	readonly id: string;
	readonly name: string;
}

/**
 * Replace the derived state of a catalog. Returns which halves changed, so one notification can
 * say whether lists, detail views or role-dependent buttons need a reload; categories count as
 * entries, since lists show and filter by them.
 */
export function writeCatalogDerived(db: Database, key: CatalogKey, entries: readonly CatalogEntryRow[], roles: readonly CatalogRoleRow[], categories: readonly CatalogCategoryRow[]): { entries: boolean; roles: boolean } {
	const beforeEntries = JSON.stringify([listCatalogEntries(db, key, true), listCatalogCategories(db, key)]);
	db.run('DELETE FROM catalog_categories WHERE network_id = ? AND genesis = ?', [key.networkID, key.genesis]);
	const insertCategory = db.prepare('INSERT INTO catalog_categories (network_id, genesis, id, name) VALUES (?, ?, ?, ?)');
	for (const c of categories) insertCategory.run(key.networkID, key.genesis, c.id, c.name);
	db.run('DELETE FROM catalog_entries WHERE network_id = ? AND genesis = ?', [key.networkID, key.genesis]);
	db.run('DELETE FROM catalog_entries_fts WHERE network_id = ? AND genesis = ?', [key.networkID, key.genesis]);
	db.run('DELETE FROM catalog_entry_images WHERE network_id = ? AND genesis = ?', [key.networkID, key.genesis]);
	insertEntries(db, key, entries);
	return { entries: beforeEntries !== JSON.stringify([listCatalogEntries(db, key, true), listCatalogCategories(db, key)]), roles: replaceCatalogRoles(db, key, roles) };
}

/**
 * Replace the derived rows of the items `lishIDs` only, by primary key (and by rowid in the text
 * index, which cannot look anything else up without a scan). Returns whether any of them changed.
 */
export function writeCatalogDerivedItems(db: Database, key: CatalogKey, lishIDs: readonly string[], entries: readonly CatalogEntryRow[]): boolean {
	const before = JSON.stringify(lishIDs.map(lishID => getCatalogEntry(db, key, lishID)));
	const textRowid = db.query<{ text_rowid: number | null }, [string, string, string]>('SELECT text_rowid FROM catalog_entries WHERE network_id = ? AND genesis = ? AND lish_id = ?');
	for (const lishID of lishIDs) {
		const rowid = textRowid.get(key.networkID, key.genesis, lishID)?.text_rowid;
		if (rowid !== undefined && rowid !== null) db.run('DELETE FROM catalog_entries_fts WHERE rowid = ?', [rowid]);
		db.run('DELETE FROM catalog_entries WHERE network_id = ? AND genesis = ? AND lish_id = ?', [key.networkID, key.genesis, lishID]);
		db.run('DELETE FROM catalog_entry_images WHERE network_id = ? AND genesis = ? AND lish_id = ?', [key.networkID, key.genesis, lishID]);
	}
	insertEntries(db, key, entries);
	return before !== JSON.stringify(lishIDs.map(lishID => getCatalogEntry(db, key, lishID)));
}

/** Replace the derived roles of a catalog; returns whether they changed. */
export function replaceCatalogRoles(db: Database, key: CatalogKey, roles: readonly CatalogRoleRow[]): boolean {
	const before = JSON.stringify(listCatalogRoles(db, key));
	db.run('DELETE FROM catalog_roles WHERE network_id = ? AND genesis = ?', [key.networkID, key.genesis]);
	const insertRole = db.prepare('INSERT INTO catalog_roles (network_id, genesis, subject, role, grant_hash) VALUES (?, ?, ?, ?, ?)');
	for (const r of roles) insertRole.run(key.networkID, key.genesis, r.subject, r.role, r.grant);
	return before !== JSON.stringify(listCatalogRoles(db, key));
}

function insertEntries(db: Database, key: CatalogKey, entries: readonly CatalogEntryRow[]): void {
	const insertImage = db.prepare('INSERT OR IGNORE INTO catalog_entry_images (network_id, genesis, hash, lish_id, mime, size) VALUES (?, ?, ?, ?, ?, ?)');
	const insert = db.prepare('INSERT INTO catalog_entries (network_id, genesis, lish_id, manifest_hash, deleted, event, name, description, tags, content_type, category, total_size, file_count, images, manifest_publisher, editor, owner, added_as, protected, text_rowid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
	const insertText = db.prepare('INSERT INTO catalog_entries_fts (network_id, genesis, lish_id, name, description, tags) VALUES (?, ?, ?, ?, ?, ?)');
	for (const e of entries) {
		let textRowid: number | null = null;
		if (!e.deleted) {
			textRowid = Number(insertText.run(key.networkID, key.genesis, e.lishID, e.name ?? '', e.description ?? '', (e.tags ?? []).join(' ')).lastInsertRowid);
			for (const image of (e.images ?? []) as Array<{ hash: string; mime: string; size: number }>) insertImage.run(key.networkID, key.genesis, image.hash, e.lishID, image.mime, image.size);
		}
		insert.run(key.networkID, key.genesis, e.lishID, e.manifestHash, e.deleted ? 1 : 0, e.event ?? null, e.name ?? null, e.description ?? null, e.tags ? JSON.stringify(e.tags) : null, e.contentType ?? null, e.category ?? null, e.totalSize ?? null, e.fileCount ?? null, e.images ? JSON.stringify(e.images) : null, e.manifestPublisher ?? null, e.editor ?? null, e.owner ?? null, e.addedAs ?? null, e.protected === undefined ? null : e.protected ? 1 : 0, textRowid);
	}
}

interface EntryDBRow {
	lish_id: string;
	manifest_hash: string;
	deleted: number;
	event: string | null;
	name: string | null;
	description: string | null;
	tags: string | null;
	content_type: string | null;
	category: string | null;
	total_size: number | null;
	file_count: number | null;
	images: string | null;
	manifest_publisher: string | null;
	editor: string | null;
	owner: string | null;
	added_as: string | null;
	protected: number | null;
}

function toEntry(row: EntryDBRow): CatalogEntryRow {
	const entry: Record<string, unknown> = { lishID: row.lish_id, manifestHash: row.manifest_hash, deleted: row.deleted === 1 };
	const optional: Array<[string, unknown]> = [
		['event', row.event],
		['name', row.name],
		['description', row.description],
		['tags', row.tags === null ? null : JSON.parse(row.tags)],
		['contentType', row.content_type],
		['category', row.category],
		['totalSize', row.total_size],
		['fileCount', row.file_count],
		['images', row.images === null ? null : JSON.parse(row.images)],
		['manifestPublisher', row.manifest_publisher],
		['editor', row.editor],
		['owner', row.owner],
		['addedAs', row.added_as],
		['protected', row.protected === null ? null : row.protected === 1],
	];
	for (const [name, value] of optional) if (value !== null) entry[name] = value;
	return entry as unknown as CatalogEntryRow;
}

/** Derived items of a catalog sorted by ID; deleted ones only on request. */
export function listCatalogEntries(db: Database, key: CatalogKey, includeDeleted: boolean = false): CatalogEntryRow[] {
	return db
		.query<EntryDBRow, [string, string]>(`SELECT * FROM catalog_entries WHERE network_id = ? AND genesis = ?${includeDeleted ? '' : ' AND deleted = 0'} ORDER BY lish_id`)
		.all(key.networkID, key.genesis)
		.map(toEntry);
}

/** One derived item, deleted ones included (an ID stays bound to its manifest). */
export function getCatalogEntry(db: Database, key: CatalogKey, lishID: string): CatalogEntryRow | null {
	const row = db.query<EntryDBRow, [string, string, string]>('SELECT * FROM catalog_entries WHERE network_id = ? AND genesis = ? AND lish_id = ?').get(key.networkID, key.genesis, lishID);
	return row ? toEntry(row) : null;
}

/** Live roles of a catalog, sorted. */
export function listCatalogRoles(db: Database, key: CatalogKey): CatalogRoleRow[] {
	return db
		.query<{ subject: string; role: string; grant_hash: string }, [string, string]>('SELECT subject, role, grant_hash FROM catalog_roles WHERE network_id = ? AND genesis = ? ORDER BY subject, role, grant_hash')
		.all(key.networkID, key.genesis)
		.map(r => ({ subject: r.subject, role: r.role, grant: r.grant_hash }));
}

/** Live custom categories of a catalog, sorted by name. */
export function listCatalogCategories(db: Database, key: CatalogKey): CatalogCategoryRow[] {
	return db.query<CatalogCategoryRow, [string, string]>('SELECT id, name FROM catalog_categories WHERE network_id = ? AND genesis = ? ORDER BY name COLLATE NOCASE, id').all(key.networkID, key.genesis);
}

/** Number of live items of a catalog. */
export function countCatalogEntries(db: Database, key: CatalogKey): number {
	return db.query<{ c: number }, [string, string]>('SELECT COUNT(*) AS c FROM catalog_entries WHERE network_id = ? AND genesis = ? AND deleted = 0').get(key.networkID, key.genesis)?.c ?? 0;
}

/**
 * Live items of a catalog matching a full-text query (every word as a quoted FTS5 phrase, so no
 * query syntax leaks through), or all live items without one; sorted by name.
 */
export function searchCatalogEntries(db: Database, key: CatalogKey, query: string, offset: number, limit: number, category?: string): { entries: CatalogEntryRow[]; total: number } {
	const words = query.split(/\s+/).filter(Boolean);
	// The category an item is filed under: its custom one while that exists, else its automatic one,
	// `other` for a content type this version does not know.
	// Filtered here, before the page is cut: filtering a page afterwards hides everything past it.
	const known = CATALOG_CONTENT_TYPES.map(type => `'${type}'`).join(', ');
	const filed = category === undefined ? '' : ` AND COALESCE(e.category, CASE WHEN e.content_type IN (${known}) THEN e.content_type END, 'other') = ?`;
	const filedBy = category === undefined ? [] : [category];
	if (words.length === 0) {
		const where = `FROM catalog_entries e WHERE e.network_id = ? AND e.genesis = ? AND e.deleted = 0${filed}`;
		const total = db.query<{ c: number }, string[]>(`SELECT COUNT(*) AS c ${where}`).get(key.networkID, key.genesis, ...filedBy)?.c ?? 0;
		const rows = db.query<EntryDBRow, Array<string | number>>(`SELECT e.* ${where} ORDER BY e.name COLLATE NOCASE, e.lish_id LIMIT ? OFFSET ?`).all(key.networkID, key.genesis, ...filedBy, limit, offset);
		return { entries: rows.map(toEntry), total };
	}
	const match = words.map(word => `"${word.replace(/"/g, '""')}"`).join(' ');
	const filter = `FROM catalog_entries e JOIN catalog_entries_fts f ON f.network_id = e.network_id AND f.genesis = e.genesis AND f.lish_id = e.lish_id WHERE e.network_id = ? AND e.genesis = ? AND e.deleted = 0 AND catalog_entries_fts MATCH ?${filed}`;
	const total = db.query<{ c: number }, string[]>(`SELECT COUNT(*) AS c ${filter}`).get(key.networkID, key.genesis, match, ...filedBy)?.c ?? 0;
	const rows = db.query<EntryDBRow, Array<string | number>>(`SELECT e.* ${filter} ORDER BY e.name COLLATE NOCASE, e.lish_id LIMIT ? OFFSET ?`).all(key.networkID, key.genesis, match, ...filedBy, limit, offset);
	return { entries: rows.map(toEntry), total };
}

/** A stored original image. */
export interface CatalogImage {
	readonly hash: string;
	readonly mime: string;
	readonly size: number;
	readonly data: Uint8Array;
}

// Stored chunks are transfer chunks, so one `blob` request maps to exactly one row.
const CATALOG_IMAGE_CHUNK_BYTES = CATALOG_IMAGE_LIMITS.chunkBytes;

/**
 * Store original image bytes; an upload carries a reservation until `reservedUntil`, a fetched image
 * none. Bytes already stored under the hash are kept as they are; returns what is stored.
 */
export function putCatalogImage(db: Database, key: CatalogKey, image: CatalogImage, reservedUntil: number | null): { mime: string; size: number } {
	return db.transaction(() => {
		const stored = db.query<{ mime: string; size: number }, [string, string, string]>('SELECT mime, size FROM catalog_image_files WHERE network_id = ? AND genesis = ? AND hash = ?').get(key.networkID, key.genesis, image.hash);
		if (stored) {
			db.run('UPDATE catalog_image_files SET reserved_until = CASE WHEN ? IS NULL OR reserved_until IS NULL THEN NULL ELSE MAX(reserved_until, ?) END WHERE network_id = ? AND genesis = ? AND hash = ?', [reservedUntil, reservedUntil, key.networkID, key.genesis, image.hash]);
			return stored;
		}
		db.run('INSERT INTO catalog_image_files (network_id, genesis, hash, mime, size, reserved_until) VALUES (?, ?, ?, ?, ?, ?)', [key.networkID, key.genesis, image.hash, image.mime, image.size, reservedUntil]);
		const insert = db.prepare('INSERT INTO catalog_image_chunks (network_id, genesis, hash, idx, data) VALUES (?, ?, ?, ?, ?)');
		for (let idx = 0; idx * CATALOG_IMAGE_CHUNK_BYTES < image.data.byteLength; idx++) insert.run(key.networkID, key.genesis, image.hash, idx, image.data.subarray(idx * CATALOG_IMAGE_CHUNK_BYTES, (idx + 1) * CATALOG_IMAGE_CHUNK_BYTES));
		return { mime: image.mime, size: image.size };
	})();
}

/** The stored image with `hash` in a catalog, or null. */
export function getCatalogImage(db: Database, key: CatalogKey, hash: string): CatalogImage | null {
	const file = db.query<{ mime: string; size: number }, [string, string, string]>('SELECT mime, size FROM catalog_image_files WHERE network_id = ? AND genesis = ? AND hash = ?').get(key.networkID, key.genesis, hash);
	if (!file) return null;
	const data = new Uint8Array(file.size);
	let offset = 0;
	for (const chunk of db.query<{ data: Uint8Array }, [string, string, string]>('SELECT data FROM catalog_image_chunks WHERE network_id = ? AND genesis = ? AND hash = ? ORDER BY idx').all(key.networkID, key.genesis, hash)) {
		data.set(chunk.data, offset);
		offset += chunk.data.byteLength;
	}
	return { hash, mime: file.mime, size: file.size, data };
}

/**
 * MIME type and size a live item announces for `hash`, or null when none refers to it. With
 * `lishID` only that item counts, so another item naming the same hash wrongly cannot redirect it.
 */
export function catalogImageRef(db: Database, key: CatalogKey, hash: string, lishID?: string): { mime: string; size: number } | null {
	if (lishID !== undefined) return db.query<{ mime: string; size: number }, [string, string, string, string]>('SELECT mime, size FROM catalog_entry_images WHERE network_id = ? AND genesis = ? AND hash = ? AND lish_id = ?').get(key.networkID, key.genesis, hash, lishID) ?? null;
	return db.query<{ mime: string; size: number }, [string, string, string]>('SELECT mime, size FROM catalog_entry_images WHERE network_id = ? AND genesis = ? AND hash = ? ORDER BY lish_id LIMIT 1').get(key.networkID, key.genesis, hash) ?? null;
}

/** The stored chunk holding `offset` of an image a live item of the catalog refers to (the only ones served to peers). */
export function servedCatalogImageChunk(db: Database, key: CatalogKey, hash: string, offset: number): { size: number; data: Uint8Array } | null {
	const idx = Math.floor(offset / CATALOG_IMAGE_CHUNK_BYTES);
	const row = db.query<{ size: number; data: Uint8Array }, [string, string, string, number]>('SELECT f.size, c.data FROM catalog_image_files f JOIN catalog_image_chunks c ON c.network_id = f.network_id AND c.genesis = f.genesis AND c.hash = f.hash WHERE f.network_id = ? AND f.genesis = ? AND f.hash = ? AND c.idx = ? AND EXISTS (SELECT 1 FROM catalog_entry_images r WHERE r.network_id = f.network_id AND r.genesis = f.genesis AND r.hash = f.hash)').get(key.networkID, key.genesis, hash, idx);
	return row ? { size: row.size, data: row.data.subarray(offset - idx * CATALOG_IMAGE_CHUNK_BYTES) } : null;
}

/** Keep the reservation of uploaded images running until `until` (an item is about to name them). */
export function extendCatalogImageReservations(db: Database, key: CatalogKey, hashes: readonly string[], until: number): void {
	for (const hash of hashes) db.run('UPDATE catalog_image_files SET reserved_until = MAX(reserved_until, ?) WHERE network_id = ? AND genesis = ? AND hash = ? AND reserved_until IS NOT NULL', [until, key.networkID, key.genesis, hash]);
}

/** End the upload reservation of images a written item now refers to. */
export function releaseCatalogImageReservations(db: Database, key: CatalogKey, hashes: readonly string[]): void {
	for (const hash of hashes) db.run('UPDATE catalog_image_files SET reserved_until = NULL WHERE network_id = ? AND genesis = ? AND hash = ?', [key.networkID, key.genesis, hash]);
}

/** Delete images no live item refers to, unless their upload reservation still runs. Returns the count. */
export function pruneCatalogImages(db: Database, key: CatalogKey, now: number): number {
	return db.transaction(() => {
		const unused = db.query<{ hash: string }, [string, string, number]>('SELECT hash FROM catalog_image_files f WHERE network_id = ? AND genesis = ? AND (reserved_until IS NULL OR reserved_until < ?) AND NOT EXISTS (SELECT 1 FROM catalog_entry_images r WHERE r.network_id = f.network_id AND r.genesis = f.genesis AND r.hash = f.hash)').all(key.networkID, key.genesis, now);
		for (const { hash } of unused) {
			db.run('DELETE FROM catalog_image_chunks WHERE network_id = ? AND genesis = ? AND hash = ?', [key.networkID, key.genesis, hash]);
			db.run('DELETE FROM catalog_image_files WHERE network_id = ? AND genesis = ? AND hash = ?', [key.networkID, key.genesis, hash]);
		}
		return unused.length;
	})();
}
