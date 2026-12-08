import { describe, it, expect, beforeEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { addLISH, changeMediaState, deleteLISH, getLishsInMediaState, getMediaState, getPlayProgress, getUnpreparedFiles, setAllFilesPrepared, setFilePrepared, setPlayProgress } from '../../../src/db/lishs.ts';
import { initLISHsTables } from '../../../src/db/lishs-schema.ts';
import { createTestDB, createTestLISH } from '../helpers/fixtures.ts';
import type { ChunkID, LISHid } from '@shared';

const ID = 'media-state-lish' as LISHid;
const A = 'sha256:aaaa' as ChunkID;
const B = 'sha256:bbbb' as ChunkID;
const files = [
	{ path: 'one.mkv', size: 10, checksums: [A] },
	{ path: 'two.mkv', size: 10, checksums: [A, B] },
];

describe('media state of a LISH', () => {
	let db: Database;
	beforeEach(() => {
		db = createTestDB();
		addLISH(db, createTestLISH({ id: ID, files }));
	});

	it('is null for ordinary data and moves only from the state it is in', () => {
		expect(getMediaState(db, ID)).toBeNull();
		expect(changeMediaState(db, ID, null, 'temporary')).toBe(true);
		expect(getLishsInMediaState(db, 'temporary')).toEqual([ID]);
		// Removal and keeping race: the second one finds the state already changed.
		expect(changeMediaState(db, ID, 'temporary', 'deleting')).toBe(true);
		expect(changeMediaState(db, ID, 'temporary', 'kept')).toBe(false);
		expect(getMediaState(db, ID)).toBe('deleting');
		expect(changeMediaState(db, ID, 'deleting', null)).toBe(true);
		expect(getMediaState(db, ID)).toBeNull();
	});

	it('adds the columns to a database written before they existed', () => {
		const old = new Database(':memory:');
		initLISHsTables(old);
		old.run('ALTER TABLE lishs DROP COLUMN media_state');
		old.run('ALTER TABLE lishs_files DROP COLUMN prepared');
		addLISHWithoutPrepared(old);
		initLISHsTables(old);
		expect(getMediaState(old, ID)).toBeNull();
		expect(getUnpreparedFiles(old, ID)).toEqual([]);
	});
});

/** One LISH with one file, written with the column list of the older schema. */
function addLISHWithoutPrepared(db: Database): void {
	db.run("INSERT INTO lishs (lish_id, name, chunk_size, checksum_algo) VALUES (?, 'old', 1024, 'sha256')", [ID]);
	db.run("INSERT INTO lishs_files (id_lishs, path, size) VALUES (1, 'one.mkv', 10)");
}

describe('where playing of a file stopped', () => {
	let db: Database;
	beforeEach(() => {
		db = createTestDB();
		addLISH(db, createTestLISH({ id: ID, files }));
	});

	it('is remembered per file, replaced by the next report, and outlives the manifest being stored again', () => {
		expect(getPlayProgress(db, ID, 'one.mkv')).toBeNull();
		setPlayProgress(db, ID, 'one.mkv', { position: 12.5, audio: 2, subtitles: 0 });
		setPlayProgress(db, ID, 'two.mkv', { position: null, audio: null, subtitles: 3 });
		setPlayProgress(db, ID, 'one.mkv', { position: 80, audio: 2, subtitles: null });
		expect(getPlayProgress(db, ID, 'one.mkv')).toEqual({ position: 80, audio: 2, subtitles: null });
		expect(getPlayProgress(db, ID, 'two.mkv')).toEqual({ position: null, audio: null, subtitles: 3 });
		addLISH(db, createTestLISH({ id: ID, files }));
		expect(getPlayProgress(db, ID, 'one.mkv')).toEqual({ position: 80, audio: 2, subtitles: null });
	});

	it('goes with its LISH, and nothing is remembered for a LISH that is not stored', () => {
		setPlayProgress(db, ID, 'one.mkv', { position: 5, audio: null, subtitles: null });
		setPlayProgress(db, 'not-stored' as LISHid, 'one.mkv', { position: 5, audio: null, subtitles: null });
		expect(getPlayProgress(db, 'not-stored' as LISHid, 'one.mkv')).toBeNull();
		deleteLISH(db, ID);
		expect(db.query<{ rows: number }, []>('SELECT COUNT(*) AS rows FROM lishs_play_progress').get()).toEqual({ rows: 0 });
	});
});

describe('files left out of a partial download', () => {
	let db: Database;
	beforeEach(() => {
		db = createTestDB();
		addLISH(db, createTestLISH({ id: ID, files }));
	});

	it('are named by their manifest index', () => {
		expect(getUnpreparedFiles(db, ID)).toEqual([]);
		setAllFilesPrepared(db, ID, false);
		setFilePrepared(db, ID, 1, true);
		expect(getUnpreparedFiles(db, ID)).toEqual([0]);
		setAllFilesPrepared(db, ID, true);
		expect(getUnpreparedFiles(db, ID)).toEqual([]);
	});

	it('stay left out, and hold no chunk, when the manifest is stored again', () => {
		setFilePrepared(db, ID, 0, false);
		// The stored manifest names the content it holds; A sits in the second file only.
		addLISH(db, { ...createTestLISH({ id: ID, files }), chunks: [A] });
		expect(getUnpreparedFiles(db, ID)).toEqual([0]);
		const have = db.query<{ path: string; have: number }, []>('SELECT f.path AS path, c.have AS have FROM lishs_chunks c JOIN lishs_files f ON f.id = c.id_lishs_files ORDER BY c.id').all();
		expect(have).toEqual([
			{ path: 'one.mkv', have: 0 },
			{ path: 'two.mkv', have: 1 },
			{ path: 'two.mkv', have: 0 },
		]);
	});
});
