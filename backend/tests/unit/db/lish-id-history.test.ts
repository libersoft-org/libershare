import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ErrorCodes, type IStoredLISH } from '@shared';
import { clearLishData } from '../../../src/db/database.ts';
import { addLISH, backfillLishIDHistory, deleteLISH, getLISH, initLISHsTables, knownManifestHash, lishExists, storedManifestHash } from '../../../src/db/lishs.ts';
import { catalogManifestHash } from '../../../src/catalog/catalog-event.ts';
import { createTestDB, createTestLISH, TEST_LISH_ID } from '../helpers/fixtures.ts';

const databases: Database[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
});

function fixture() {
	const db = createTestDB();
	databases.push(db);
	return db;
}

const conflict = expect.objectContaining({ code: ErrorCodes.LISH_ID_CONFLICT });
const storedConflict = expect.objectContaining({ code: ErrorCodes.LISH_ID_STORED_CONFLICT });
const renamed = (): IStoredLISH => createTestLISH({ id: TEST_LISH_ID, name: 'Another manifest' });
const NETWORK_X = 'network-x';
const NETWORK_Y = 'network-y';

describe('LISH ID is bound to one manifest', () => {
	it('accepts the same manifest again and refuses another one while stored, leaving the stored row unchanged', () => {
		const db = fixture();
		const original = createTestLISH(TEST_LISH_ID);
		addLISH(db, original);
		const before = getLISH(db, TEST_LISH_ID)!;

		addLISH(db, { ...original, directory: '/elsewhere' });
		expect(getLISH(db, TEST_LISH_ID)?.directory).toBe('/elsewhere');

		expect(() => addLISH(db, renamed())).toThrow(storedConflict);
		expect(() => addLISH(db, { ...original, files: [] })).toThrow(storedConflict);
		expect(getLISH(db, TEST_LISH_ID)).toEqual({ ...before, directory: '/elsewhere' });
	});

	it('keeps the binding after the LISH was deleted', () => {
		const db = fixture();
		const original = createTestLISH(TEST_LISH_ID);
		addLISH(db, original);
		deleteLISH(db, TEST_LISH_ID);
		expect(lishExists(db, TEST_LISH_ID)).toBe(false);

		expect(() => addLISH(db, renamed())).toThrow(conflict);
		expect(lishExists(db, TEST_LISH_ID)).toBe(false);

		addLISH(db, original);
		expect(getLISH(db, TEST_LISH_ID)?.name).toBe(original.name);
	});

	it('clearLishData forgets the binding', () => {
		const db = fixture();
		addLISH(db, createTestLISH(TEST_LISH_ID));
		expect(knownManifestHash(db, TEST_LISH_ID)).not.toBeNull();
		clearLishData(db);
		expect(knownManifestHash(db, TEST_LISH_ID)).toBeNull();

		addLISH(db, renamed());
		expect(getLISH(db, TEST_LISH_ID)?.name).toBe('Another manifest');
	});

	it('backfills the binding of a LISH stored before the binding existed', () => {
		const db = fixture();
		addLISH(db, createTestLISH(TEST_LISH_ID));
		db.run('UPDATE lishs SET manifest_hash = NULL');
		db.run('DELETE FROM lish_id_history');
		expect(backfillLishIDHistory(db)).toBe(1);
		expect(backfillLishIDHistory(db)).toBe(0);
		expect(storedManifestHash(db, TEST_LISH_ID)).toBe(catalogManifestHash(createTestLISH(TEST_LISH_ID)));
		deleteLISH(db, TEST_LISH_ID);
		expect(() => addLISH(db, renamed())).toThrow(conflict);
	});

	it('does not stop the start on an old manifest that cannot be hashed', () => {
		const db = fixture();
		addLISH(db, createTestLISH(TEST_LISH_ID));
		// A numeric-looking timestamp comes back from its column as a fraction, which no manifest hash takes.
		db.run('UPDATE lishs SET manifest_hash = NULL, created = 1.5');
		db.run('DELETE FROM lish_id_history');
		expect(() => backfillLishIDHistory(db)).not.toThrow();
		expect(knownManifestHash(db, TEST_LISH_ID)).toBeNull();
	});
});

describe('a placeholder waiting for its manifest', () => {
	const placeholder = (): IStoredLISH => ({ id: TEST_LISH_ID, name: 'Known by ID only', created: '2026-01-01T00:00:00.000Z', chunkSize: 1024, checksumAlgo: 'sha256' });
	const foldersOnly = (): IStoredLISH => ({ ...placeholder(), name: 'Folders only', files: [], directories: [{ path: 'Saves' }] });

	it('binds nothing, so the real manifest replaces it, and that one binds the ID', () => {
		const db = fixture();
		addLISH(db, placeholder());
		expect(knownManifestHash(db, TEST_LISH_ID)).toBeNull();
		expect(storedManifestHash(db, TEST_LISH_ID)).toBeNull();
		// The same placeholder again changes nothing.
		addLISH(db, placeholder());

		addLISH(db, foldersOnly());
		expect(getLISH(db, TEST_LISH_ID)?.directories?.map(d => d.path)).toEqual(['Saves']);
		expect(knownManifestHash(db, TEST_LISH_ID)).toBe(catalogManifestHash(foldersOnly()));
		expect(() => addLISH(db, renamed())).toThrow(storedConflict);
	});

	it('never replaces content stored under its ID', () => {
		const db = fixture();
		addLISH(db, createTestLISH(TEST_LISH_ID));
		const before = getLISH(db, TEST_LISH_ID)!;
		expect(() => addLISH(db, placeholder())).toThrow(storedConflict);
		expect(getLISH(db, TEST_LISH_ID)).toEqual(before);
	});

	it('takes only the manifest the ID was bound to before a delete', () => {
		const db = fixture();
		addLISH(db, createTestLISH(TEST_LISH_ID));
		deleteLISH(db, TEST_LISH_ID);
		addLISH(db, placeholder());
		expect(() => addLISH(db, renamed())).toThrow(conflict);
		addLISH(db, createTestLISH(TEST_LISH_ID));
		expect(storedManifestHash(db, TEST_LISH_ID)).toBe(catalogManifestHash(createTestLISH(TEST_LISH_ID)));
	});

	it('is skipped by the backfill at start', () => {
		const db = fixture();
		addLISH(db, placeholder());
		db.run('UPDATE lishs SET manifest_hash = NULL');
		backfillLishIDHistory(db);
		expect(knownManifestHash(db, TEST_LISH_ID)).toBeNull();
		addLISH(db, foldersOnly());
		expect(getLISH(db, TEST_LISH_ID)?.name).toBe('Folders only');
	});
});

describe('the history of each network library is its own', () => {
	const poisoned = (): IStoredLISH => createTestLISH({ id: TEST_LISH_ID, name: 'Fake offered by another network' });
	const genuine = (): IStoredLISH => createTestLISH(TEST_LISH_ID);

	it('lets the genuine item of network Y in once the fake one taken in network X is deleted, and says while it is stored', () => {
		const db = fixture();
		addLISH(db, poisoned(), { scope: NETWORK_X });
		expect(() => addLISH(db, genuine(), { scope: NETWORK_Y })).toThrow(storedConflict);

		deleteLISH(db, TEST_LISH_ID);
		addLISH(db, genuine(), { scope: NETWORK_Y });
		expect(getLISH(db, TEST_LISH_ID)?.name).toBe(genuine().name);
		expect(knownManifestHash(db, TEST_LISH_ID, NETWORK_Y)).toBe(catalogManifestHash(genuine()));
		expect(knownManifestHash(db, TEST_LISH_ID, NETWORK_X)).toBe(catalogManifestHash(poisoned()));
	});

	it('still refuses other content in the same network after the delete', () => {
		const db = fixture();
		addLISH(db, poisoned(), { scope: NETWORK_X });
		deleteLISH(db, TEST_LISH_ID);
		expect(() => addLISH(db, genuine(), { scope: NETWORK_X })).toThrow(conflict);
		expect(lishExists(db, TEST_LISH_ID)).toBe(false);
	});

	it('neither a plain import nor a library refuses what only the other one remembers', () => {
		const db = fixture();
		addLISH(db, poisoned());
		deleteLISH(db, TEST_LISH_ID);
		addLISH(db, genuine(), { scope: NETWORK_Y });
		deleteLISH(db, TEST_LISH_ID);
		// The node's own history still binds the ID for plain imports.
		expect(() => addLISH(db, genuine())).toThrow(conflict);
		addLISH(db, poisoned());
		expect(getLISH(db, TEST_LISH_ID)?.name).toBe(poisoned().name);
	});
});

describe('migration of the node-wide history', () => {
	it('moves old rows into the node scope and keeps the stored content as the stored hash', () => {
		const db = new Database(':memory:');
		databases.push(db);
		db.run('PRAGMA foreign_keys = ON');
		// The schema of the previous release: one node-wide row per ID, no hash on the LISH row.
		db.run('CREATE TABLE lish_id_history (lish_id TEXT PRIMARY KEY, manifest_hash TEXT NOT NULL, first_seen INTEGER NOT NULL)');
		db.run('CREATE TABLE lishs (id INTEGER PRIMARY KEY AUTOINCREMENT, lish_id TEXT NOT NULL UNIQUE, name TEXT, description TEXT, created TIMESTAMP, added TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, chunk_size INTEGER NOT NULL, checksum_algo TEXT NOT NULL, directory TEXT, upload_enabled BOOL NOT NULL DEFAULT FALSE, download_enabled BOOL NOT NULL DEFAULT FALSE)');
		const stored = createTestLISH(TEST_LISH_ID);
		db.run("INSERT INTO lishs (lish_id, name, chunk_size, checksum_algo) VALUES (?, ?, ?, 'sha256')", [TEST_LISH_ID, stored.name ?? null, stored.chunkSize]);
		db.run('INSERT INTO lish_id_history VALUES (?, ?, 1)', [TEST_LISH_ID, 'sha256:stored']);
		db.run("INSERT INTO lish_id_history VALUES ('deleted-id', 'sha256:old', 2)");

		initLISHsTables(db);
		initLISHsTables(db);

		expect(db.query('SELECT scope, lish_id, manifest_hash, first_seen FROM lish_id_history ORDER BY lish_id').all()).toEqual([
			{ scope: '', lish_id: 'deleted-id', manifest_hash: 'sha256:old', first_seen: 2 },
			{ scope: '', lish_id: TEST_LISH_ID, manifest_hash: 'sha256:stored', first_seen: 1 },
		]);
		expect(storedManifestHash(db, TEST_LISH_ID)).toBe('sha256:stored');
		expect(db.query("SELECT name FROM sqlite_master WHERE name = 'lish_id_history_node'").all()).toEqual([]);
		// The old node-wide row now binds plain imports only; a library download is not refused by it.
		expect(() => addLISH(db, createTestLISH('deleted-id' as never))).toThrow(conflict);
		addLISH(db, createTestLISH('deleted-id' as never), { scope: NETWORK_Y });
		expect(lishExists(db, 'deleted-id' as never)).toBe(true);
	});
});
