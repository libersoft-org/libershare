import { describe, it, expect, beforeEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { addLISH, getAllChunkSlots, getFillableSlots, getHaveChunks, getMissingChunks, isChunkDownloaded, isComplete, markChunkDownloaded, markSlotPresent, setFilePrepared } from '../../../src/db/lishs.ts';
import { createTestDB, createTestLISH } from '../helpers/fixtures.ts';
import type { ChunkID, LISHid } from '@shared';

const DUP = 'sha256:dddd' as ChunkID;
const ONLY_A = 'sha256:aaaa' as ChunkID;
const ONLY_B = 'sha256:bbbb' as ChunkID;
const ID = 'slots-lish' as LISHid;
const fileA = { path: 'a.mkv', size: 2 * 1048576, checksums: [ONLY_A, DUP] };
const fileB = { path: 'b.mkv', size: 2 * 1048576, checksums: [DUP, ONLY_B] };

// Both orders of the two files: nothing below may depend on which one the manifest lists first.
for (const [label, files, played, leftOut] of [
	['played file first', [fileA, fileB], 0, 1],
	['played file last', [fileB, fileA], 1, 0],
] as const) {
	describe(`chunk presence per slot, ${label}`, () => {
		let db: Database;
		beforeEach(() => {
			db = createTestDB();
			addLISH(db, createTestLISH({ id: ID, files: [...files] }));
			setFilePrepared(db, ID, leftOut, false);
		});

		it('marks a downloaded chunk only in the slots of prepared files', () => {
			markChunkDownloaded(db, ID, DUP);
			expect(isChunkDownloaded(db, ID, DUP)).toBe(true);
			// The whole LISH still lacks the slot of the file left out, and that file's own chunk.
			expect(getMissingChunks(db, ID).map(c => `${c.fileIndex}:${c.chunkID}`)).toEqual(expect.arrayContaining([`${leftOut}:${DUP}`, `${leftOut}:${ONLY_B}`]));
			expect(isComplete(db, ID)).toBe(false);
		});

		it('gives a download only the work and the write targets of prepared files', () => {
			expect(getMissingChunks(db, ID, true).every(c => c.fileIndex === played)).toBe(true);
			expect(getMissingChunks(db, ID, true)).toHaveLength(2);
			expect(getAllChunkSlots(db, ID, true).every(s => s.fileIndex === played)).toBe(true);
			expect(getAllChunkSlots(db, ID)).toHaveLength(4);
		});

		it('offers the content to peers as soon as one slot holds it', () => {
			markChunkDownloaded(db, ID, DUP);
			expect(getHaveChunks(db, ID)).toEqual(new Set([DUP]));
		});

		it('fills the slots of a file prepared later from content already stored', () => {
			markChunkDownloaded(db, ID, DUP);
			setFilePrepared(db, ID, leftOut, true);
			const fillable = getFillableSlots(db, ID, leftOut);
			expect(fillable).toEqual([{ fileIndex: leftOut, chunkIndex: 0, chunkID: DUP }]);
			// Until the copy is made the slot counts as missing, and the content is not fetched again.
			expect(getMissingChunks(db, ID, true).some(c => c.fileIndex === leftOut && c.chunkID === DUP)).toBe(true);
			expect(isChunkDownloaded(db, ID, DUP)).toBe(true);
			markSlotPresent(db, ID, leftOut, 0);
			expect(getFillableSlots(db, ID, leftOut)).toEqual([]);
			expect(getMissingChunks(db, ID, true).map(c => c.chunkID)).toEqual(expect.arrayContaining([ONLY_A, ONLY_B]));
			expect(getMissingChunks(db, ID, true)).toHaveLength(2);
		});
	});
}
