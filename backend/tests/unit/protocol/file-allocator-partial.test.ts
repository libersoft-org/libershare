import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, existsSync, statSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodedError, ErrorCodes, type IStoredLISH } from '@shared';
import { FileAllocator } from '../../../src/protocol/file-allocator.ts';

const lish = (files: { path: string; size: number }[]): IStoredLISH => ({ id: 'x', created: '2026-01-01T00:00:00Z', chunkSize: 4, checksumAlgo: 'sha256', files: files.map(f => ({ ...f, checksums: [] })) }) as IStoredLISH;

describe('FileAllocator with files left out on purpose', () => {
	const dirs: string[] = [];
	const fresh = (): string => {
		const dir = mkdtempSync(join(tmpdir(), 'lish-alloc-partial-'));
		dirs.push(dir);
		return dir;
	};
	afterAll(() => Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))));
	const manifest = lish([
		{ path: 'season/one.mkv', size: 8 },
		{ path: 'season/two.mkv', size: 16 },
		{ path: 'season/three.mkv', size: 4 },
	]);

	it('creates only the files meant to be on disk and reports none of the others missing', async () => {
		const dir = fresh();
		const allocator = new FileAllocator(dir, { leftOut: () => [0, 2] });
		// Before anything exists the file to play is the only one missing.
		expect(await allocator.findMissingFiles(manifest)).toEqual([1]);
		expect(await allocator.allocateStructure(manifest)).toEqual({ created: 1, skipped: 0 });
		expect(existsSync(join(dir, 'season/two.mkv'))).toBe(true);
		expect(existsSync(join(dir, 'season/one.mkv'))).toBe(false);
		expect(existsSync(join(dir, 'season/three.mkv'))).toBe(false);
		expect(await allocator.findMissingFiles(manifest)).toEqual([]);
	});

	it('reads the set on every call, so a file prepared later is allocated then', async () => {
		const dir = fresh();
		let leftOut = [0, 2];
		const allocator = new FileAllocator(dir, { leftOut: () => leftOut });
		await allocator.allocateStructure(manifest);
		leftOut = [2];
		expect(await allocator.findMissingFiles(manifest)).toEqual([0]);
		await allocator.allocateFile(manifest, 0);
		expect(statSync(join(dir, 'season/one.mkv')).size).toBe(8);
		expect(existsSync(join(dir, 'season/three.mkv'))).toBe(false);
	});

	it('still refuses an unsafe path in a file it would not create', async () => {
		const dir = fresh();
		const unsafe = lish([
			{ path: 'ok.mkv', size: 4 },
			{ path: '../outside.mkv', size: 4 },
		]);
		const allocator = new FileAllocator(dir, { leftOut: () => [1] });
		let error: unknown;
		try {
			await allocator.allocateStructure(unsafe);
		} catch (e) {
			error = e;
		}
		expect(error).toBeInstanceOf(CodedError);
		expect((error as CodedError).code).toBe(ErrorCodes.LISH_UNSAFE_PATH);
		expect(existsSync(join(dir, 'ok.mkv'))).toBe(false);
	});
});

describe('FileAllocator sparse allocation', () => {
	const dir = mkdtempSync(join(tmpdir(), 'lish-alloc-sparse-'));
	afterAll(() => rm(dir, { recursive: true, force: true }));

	it('gives a new file its size without writing it, and tells the filesystem first', async () => {
		const marked: string[] = [];
		let sizeWhenMarked = -1;
		const allocator = new FileAllocator(dir, {
			sparse: () => true,
			markSparse: (directory, path) => {
				marked.push(path);
				sizeWhenMarked = statSync(join(directory, path)).size;
			},
		});
		const progress: number[] = [];
		const manifest = lish([{ path: 'film.mkv', size: 3 * 1024 * 1024 }]);
		expect(await allocator.allocateStructure(manifest, p => progress.push(p.totalBytesWritten))).toEqual({ created: 1, skipped: 0 });
		expect(statSync(join(dir, 'film.mkv')).size).toBe(3 * 1024 * 1024);
		// Marked while still empty: a file extended first would already own its blocks.
		expect(marked).toEqual(['film.mkv']);
		expect(sizeWhenMarked).toBe(0);
		// No zero-fill ran, so no progress was reported for it.
		expect(progress).toEqual([]);
		expect(readFileSync(join(dir, 'film.mkv')).every(byte => byte === 0)).toBe(true);
		expect(await allocator.findMissingFiles(manifest)).toEqual([]);
	});
});
