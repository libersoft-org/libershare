import { type Database } from 'bun:sqlite';
import { type LISHid } from '@shared';

/** Columns added after the first release, in the order they were introduced. Fixed SQL. */
const LISHS_ADDED_COLUMNS: ReadonlyArray<readonly [string, string]> = [
	['upload_enabled', 'BOOL NOT NULL DEFAULT FALSE'],
	['download_enabled', 'BOOL NOT NULL DEFAULT FALSE'],
	['total_uploaded_bytes', 'INTEGER NOT NULL DEFAULT 0'],
	['total_downloaded_bytes', 'INTEGER NOT NULL DEFAULT 0'],
	['error_code', 'TEXT DEFAULT NULL'],
	['error_detail', 'TEXT DEFAULT NULL'],
	['final_directory', 'TEXT DEFAULT NULL'],
	['publisher', 'TEXT DEFAULT NULL'],
	['signature', 'TEXT DEFAULT NULL'],
	['verify_pending', 'BOOL NOT NULL DEFAULT FALSE'],
	// Hash of the manifest stored under this ID, as it was received (see catalogManifestHash).
	['manifest_hash', 'TEXT DEFAULT NULL'],
];

/**
 * Creates the LISH-related tables (lishs, lishs_files, lishs_chunks,
 * lishs_directories, lishs_links), applies idempotent column migrations to
 * pre-existing databases, and ensures the supporting indexes exist. Every error propagates.
 */
export function initLISHsTables(db: Database): void {
	// One transaction: a failure leaves the schema exactly as it was, never half migrated.
	db.transaction(() => createLISHsSchema(db)).immediate();
}

function createLISHsSchema(db: Database): void {
	db.run(`
		CREATE TABLE IF NOT EXISTS lishs (
			id              INTEGER PRIMARY KEY AUTOINCREMENT,
			lish_id         TEXT NOT NULL UNIQUE,
			name            TEXT,
			description     TEXT,
			created         TIMESTAMP,
			added           TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
			chunk_size      INTEGER NOT NULL,
			checksum_algo   TEXT NOT NULL,
			directory       TEXT,
			upload_enabled  BOOL NOT NULL DEFAULT FALSE,
			download_enabled BOOL NOT NULL DEFAULT FALSE
		)
	`);

	// Migration: add the columns an older database lacks. Decided from the actual schema, not
	// by trying every ALTER and swallowing the error: a locked, read-only or corrupt database
	// fails the same way as "column already exists", and treating that as success started the
	// node on a schema it never checked.
	const present = new Set(
		db
			.query<{ name: string }, []>('PRAGMA table_info(lishs)')
			.all()
			.map(c => c.name)
	);
	for (const [column, definition] of LISHS_ADDED_COLUMNS) {
		if (present.has(column)) continue;
		try {
			db.run(`ALTER TABLE lishs ADD COLUMN ${column} ${definition}`);
		} catch (error) {
			throw new Error(`Cannot add column lishs.${column}: ${(error as Error).message}`, { cause: error });
		}
	}
	createLishIDHistory(db);

	db.run(`
		CREATE TABLE IF NOT EXISTS lishs_files (
			id              INTEGER PRIMARY KEY AUTOINCREMENT,
			id_lishs        INTEGER NOT NULL REFERENCES lishs(id) ON DELETE CASCADE,
			path            TEXT NOT NULL,
			size            INTEGER NOT NULL,
			permissions     TEXT,
			modified        TIMESTAMP,
			created         TIMESTAMP
		)
	`);

	db.run(`
		CREATE TABLE IF NOT EXISTS lishs_chunks (
			id              INTEGER PRIMARY KEY AUTOINCREMENT,
			id_lishs_files  INTEGER NOT NULL REFERENCES lishs_files(id) ON DELETE CASCADE,
			checksum        TEXT NOT NULL,
			have            BOOL NOT NULL DEFAULT FALSE
		)
	`);

	db.run(`
		CREATE TABLE IF NOT EXISTS lishs_directories (
			id              INTEGER PRIMARY KEY AUTOINCREMENT,
			id_lishs        INTEGER NOT NULL REFERENCES lishs(id) ON DELETE CASCADE,
			path            TEXT NOT NULL,
			permissions     TEXT,
			modified        TIMESTAMP,
			created         TIMESTAMP
		)
	`);

	db.run(`
		CREATE TABLE IF NOT EXISTS lishs_links (
			id              INTEGER PRIMARY KEY AUTOINCREMENT,
			id_lishs        INTEGER NOT NULL REFERENCES lishs(id) ON DELETE CASCADE,
			path            TEXT NOT NULL,
			target          TEXT NOT NULL,
			hardlink        BOOL NOT NULL DEFAULT FALSE,
			modified        TIMESTAMP,
			created         TIMESTAMP
		)
	`);

	db.run('CREATE INDEX IF NOT EXISTS idx_lishs_files_id_lishs ON lishs_files(id_lishs)');
	db.run('CREATE INDEX IF NOT EXISTS idx_lishs_chunks_id_lishs_files ON lishs_chunks(id_lishs_files)');
	db.run('CREATE INDEX IF NOT EXISTS idx_lishs_chunks_checksum ON lishs_chunks(checksum)');
	db.run('CREATE INDEX IF NOT EXISTS idx_lishs_directories_id_lishs ON lishs_directories(id_lishs)');
	db.run('CREATE INDEX IF NOT EXISTS idx_lishs_links_id_lishs ON lishs_links(id_lishs)');
	db.run(`CREATE TABLE IF NOT EXISTS lishs_link_bindings (
		lish_id TEXT NOT NULL REFERENCES lishs(lish_id) ON DELETE CASCADE,
		path TEXT NOT NULL,
		target TEXT NOT NULL,
		source TEXT NOT NULL,
		hardlink INTEGER NOT NULL CHECK (hardlink IN (0, 1)),
		materialized_identity TEXT,
		PRIMARY KEY (lish_id, path)
	)`);
	const bindingColumns = db.query<{ name: string }, []>('PRAGMA table_info(lishs_link_bindings)').all();
	if (!bindingColumns.some(column => column.name === 'materialized_identity')) db.run('ALTER TABLE lishs_link_bindings ADD COLUMN materialized_identity TEXT');

	db.run(`CREATE TABLE IF NOT EXISTS lishs_roots (
		lish_id TEXT NOT NULL REFERENCES lishs(lish_id) ON DELETE CASCADE,
		is_final INTEGER NOT NULL CHECK (is_final IN (0, 1)),
		root TEXT NOT NULL,
		PRIMARY KEY (lish_id, is_final)
	)`);
}

/**
 * The LISH IDs each scope has seen and the manifest each carried: scope '' is this node outside any
 * library, a network ID is that network's library. Deleting the LISH keeps the rows, so an ID once
 * used never carries other content in that scope; only a reset of downloads clears them. Scopes are
 * independent: what one network's library downloaded never refuses a download in another one.
 */
function createLishIDHistory(db: Database): void {
	const columns = db
		.query<{ name: string }, []>('PRAGMA table_info(lish_id_history)')
		.all()
		.map(c => c.name);
	// Older databases kept one node-wide row per ID, whatever stored it. It becomes the node scope:
	// a plain import still meets everything it met before, a library download no longer does.
	const nodeWide = columns.length > 0 && !columns.includes('scope');
	if (nodeWide) db.run('ALTER TABLE lish_id_history RENAME TO lish_id_history_node');
	db.run(`
		CREATE TABLE IF NOT EXISTS lish_id_history (
			scope          TEXT NOT NULL,
			lish_id        TEXT NOT NULL,
			manifest_hash  TEXT NOT NULL,
			first_seen     INTEGER NOT NULL,
			PRIMARY KEY (scope, lish_id)
		)
	`);
	if (!nodeWide) return;
	db.run("INSERT INTO lish_id_history (scope, lish_id, manifest_hash, first_seen) SELECT '', lish_id, manifest_hash, first_seen FROM lish_id_history_node");
	// The node-wide row recorded the manifest a stored LISH was received with; it is that copy's content.
	db.run('UPDATE lishs SET manifest_hash = (SELECT manifest_hash FROM lish_id_history_node h WHERE h.lish_id = lishs.lish_id) WHERE manifest_hash IS NULL');
	db.run('DROP TABLE lish_id_history_node');
}

/**
 * Resolves the internal autoincrement row id for a LISH by its public LISHid.
 * Lives with the schema (which owns the `lishs` table + its primary key) so the
 * chunk/verification modules can import it without a back-edge to the `lishs.ts`
 * barrel. Returns null when no LISH with the given id exists.
 */
export function getInternalID(db: Database, lishID: LISHid): number | null {
	const row = db.query<{ id: number }, [string]>('SELECT id FROM lishs WHERE lish_id = ?').get(lishID);
	return row?.id ?? null;
}
