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
	['verify_pending', 'BOOL NOT NULL DEFAULT FALSE'],
	['publisher', 'TEXT DEFAULT NULL'],
	['signature', 'TEXT DEFAULT NULL'],
	['version', 'INTEGER DEFAULT NULL'],
	['nonce', 'TEXT DEFAULT NULL'],
	['signature_checks', 'INTEGER DEFAULT NULL'],
	// Set only for data fetched to be played without saving; NULL is user data, which nothing removes on its own.
	['media_state', 'TEXT DEFAULT NULL'],
];

/** Columns added to `lishs_files` after the first release. Fixed SQL. */
const LISHS_FILES_ADDED_COLUMNS: ReadonlyArray<readonly [string, string]> = [
	// FALSE for a file left out on purpose while another file of the LISH is played: it is not on disk and is not missing.
	['prepared', 'BOOL NOT NULL DEFAULT TRUE'],
];

/** Adds the columns of `columns` that `table` lacks, decided from the actual schema. */
function addMissingColumns(db: Database, table: string, columns: ReadonlyArray<readonly [string, string]>): void {
	const present = new Set(
		db
			.query<{ name: string }, []>(`PRAGMA table_info(${table})`)
			.all()
			.map(c => c.name)
	);
	for (const [column, definition] of columns) {
		if (present.has(column)) continue;
		try {
			db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
		} catch (error) {
			throw new Error(`Cannot add column ${table}.${column}: ${(error as Error).message}`, { cause: error });
		}
	}
}

/**
 * Creates the LISH-related tables (lishs, lishs_files, lishs_chunks,
 * lishs_directories), applies idempotent column migrations to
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
	addMissingColumns(db, 'lishs', LISHS_ADDED_COLUMNS);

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

	addMissingColumns(db, 'lishs_files', LISHS_FILES_ADDED_COLUMNS);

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

	// Where playing of a file stopped and the tracks chosen for it. Private to this node, never part of
	// what is shared. Keyed by path, so it outlives the file rows, which are rewritten with the manifest.
	db.run(`
		CREATE TABLE IF NOT EXISTS lishs_play_progress (
			id_lishs        INTEGER NOT NULL REFERENCES lishs(id) ON DELETE CASCADE,
			path            TEXT NOT NULL,
			position        REAL,
			audio           INTEGER,
			subtitles       INTEGER,
			PRIMARY KEY (id_lishs, path)
		)
	`);

	db.run('CREATE INDEX IF NOT EXISTS idx_lishs_files_id_lishs ON lishs_files(id_lishs)');
	db.run('CREATE INDEX IF NOT EXISTS idx_lishs_chunks_id_lishs_files ON lishs_chunks(id_lishs_files)');
	db.run('CREATE INDEX IF NOT EXISTS idx_lishs_chunks_checksum ON lishs_chunks(checksum)');
	db.run('CREATE INDEX IF NOT EXISTS idx_lishs_directories_id_lishs ON lishs_directories(id_lishs)');

	db.run(`CREATE TABLE IF NOT EXISTS lishs_roots (
		lish_id TEXT NOT NULL REFERENCES lishs(lish_id) ON DELETE CASCADE,
		is_final INTEGER NOT NULL CHECK (is_final IN (0, 1)),
		root TEXT NOT NULL,
		PRIMARY KEY (lish_id, is_final)
	)`);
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
