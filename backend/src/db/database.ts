import { Database } from 'bun:sqlite';
import { join } from 'path';
import { productName } from '@shared';
import { backfillLishIDHistory, initLISHsTables } from './lishs.ts';
import { initLISHnetsTables } from './lishnets.ts';
import { clearCatalogData } from './catalog.ts';
const DB_FILENAME = `${productName.toLowerCase()}.db`;
let db: Database;

export function openDatabase(dataDir: string): Database {
	const dbPath = join(dataDir, DB_FILENAME);
	const opened = new Database(dbPath);
	try {
		opened.run('PRAGMA journal_mode = WAL');
		// WAL with NORMAL syncs at checkpoints instead of on every commit. A download commits
		// per chunk (have flag, byte counters), and a seeder per served chunk, so FULL put an
		// fsync on every chunk on both sides. The setting covers the whole database: the file
		// stays consistent and an application crash loses nothing, but a power cut or OS crash
		// can roll back the last commits of any table — downloaded-chunk flags (those chunks
		// download again and are re-verified) and equally a share or network change made just
		// before it, which the user then has to repeat. Accepted for the per-chunk write cost.
		opened.run('PRAGMA synchronous = NORMAL');
		opened.run('PRAGMA foreign_keys = ON');
		console.log(`[DB] ${dbPath}`);
		initLISHsTables(opened);
		initLISHnetsTables(opened);
		backfillLishIDHistory(opened);
	} catch (error) {
		// Close the handle this call opened; publish the database only once it is usable.
		opened.close();
		throw error;
	}
	db = opened;
	return db;
}

export function getDatabase(): Database {
	return db;
}

/**
 * Remove every LISH row (and its `ON DELETE CASCADE` children: files, chunks,
 * directories, links). On-disk LISH data files are NOT touched. Used by the
 * factory reset "downloads" category.
 *
 * Runs in a transaction so the row delete and the AUTOINCREMENT counter reset
 * are atomic: `DELETE FROM` alone leaves `sqlite_sequence` untouched, so without
 * the second statement a post-reset DB would keep counting ids up from the old
 * max instead of starting fresh at 1 like a clean install.
 */
export function clearLishData(database: Database): void {
	const tx = database.transaction(() => {
		database.run('DELETE FROM lishs');
		// A reset of downloads forgets which IDs this node has seen, and pinned library downloads.
		database.run('DELETE FROM lish_id_history');
		database.run("DELETE FROM sqlite_sequence WHERE name IN ('lishs', 'lishs_files', 'lishs_chunks', 'lishs_directories', 'lishs_links')");
	});
	tx();
}

/**
 * Remove every lishnet row (and its cascade children: lishnets_peers). Used by
 * the factory reset "networks" category. Resets the AUTOINCREMENT counters in
 * the same transaction (see {@link clearLishData} for the rationale).
 */
export function clearLishnetData(database: Database): void {
	const tx = database.transaction(() => {
		database.run('DELETE FROM lishnets');
		// Libraries belong to their networks; they have no foreign key, so they go explicitly.
		clearCatalogData(database);
		database.run("DELETE FROM sqlite_sequence WHERE name IN ('lishnets', 'lishnets_peers')");
	});
	tx();
}
