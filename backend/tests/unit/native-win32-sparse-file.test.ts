import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type IStoredLISH } from '@shared';
import { FileAllocator } from '../../src/protocol/file-allocator.ts';
import { isSparseFile, markSparseFile } from '../../src/native/win32/sparse-file.ts';

const windows = process.platform === 'win32';
const dir = mkdtempSync(join(tmpdir(), 'lish-sparse-'));
afterAll(() => rm(dir, { recursive: true, force: true }));

test.skipIf(!windows)('marks an empty file sparse and leaves a missing one alone', () => {
	writeFileSync(join(dir, 'plain.bin'), '');
	expect(isSparseFile(join(dir, 'plain.bin'))).toBe(false);
	expect(markSparseFile(dir, 'plain.bin')).toBe(true);
	expect(isSparseFile(join(dir, 'plain.bin'))).toBe(true);
	expect(markSparseFile(dir, 'absent.bin')).toBe(false);
});

test.skipIf(!windows)('a file allocated for playing is sparse on disk while the allocator still holds it open', async () => {
	const size = 64 * 1024 * 1024;
	const lish = { id: 'x', created: '2026-01-01T00:00:00Z', chunkSize: 1024 * 1024, checksumAlgo: 'sha256', files: [{ path: 'film.mkv', size, checksums: [] }] } as unknown as IStoredLISH;
	const allocator = new FileAllocator(dir, { sparse: () => true, markSparse: (directory, path) => void markSparseFile(directory, path) });
	const started = Date.now();
	expect(await allocator.allocateStructure(lish)).toEqual({ created: 1, skipped: 0 });
	expect(statSync(join(dir, 'film.mkv')).size).toBe(size);
	expect(isSparseFile(join(dir, 'film.mkv'))).toBe(true);
	// Nothing was written: far quicker than filling 64 MiB with zeros.
	expect(Date.now() - started).toBeLessThan(2000);
});
