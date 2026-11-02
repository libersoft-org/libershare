import { afterEach, describe, expect, it } from 'bun:test';
import { ErrorCodes, type IStoredLISH } from '@shared';
import { clearLishData } from '../../../src/db/database.ts';
import { addLISH, backfillLishIDHistory, deleteLISH, getLISH, knownManifestHash, lishExists } from '../../../src/db/lishs.ts';
import { createTestDB, createTestLISH, TEST_LISH_ID } from '../helpers/fixtures.ts';

const databases: ReturnType<typeof createTestDB>[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
});

function fixture() {
	const db = createTestDB();
	databases.push(db);
	return db;
}

const conflict = expect.objectContaining({ code: ErrorCodes.LISH_ID_CONFLICT });
const renamed = (): IStoredLISH => createTestLISH({ id: TEST_LISH_ID, name: 'Another manifest' });

describe('LISH ID is bound to one manifest', () => {
	it('accepts the same manifest again and refuses another one, leaving the stored row unchanged', () => {
		const db = fixture();
		const original = createTestLISH(TEST_LISH_ID);
		addLISH(db, original);
		const before = getLISH(db, TEST_LISH_ID)!;

		addLISH(db, { ...original, directory: '/elsewhere' });
		expect(getLISH(db, TEST_LISH_ID)?.directory).toBe('/elsewhere');

		expect(() => addLISH(db, renamed())).toThrow(conflict);
		expect(() => addLISH(db, { ...original, files: [] })).toThrow(conflict);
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
		db.run('DELETE FROM lish_id_history');
		expect(backfillLishIDHistory(db)).toBe(1);
		expect(backfillLishIDHistory(db)).toBe(0);
		deleteLISH(db, TEST_LISH_ID);
		expect(() => addLISH(db, renamed())).toThrow(conflict);
	});
});
