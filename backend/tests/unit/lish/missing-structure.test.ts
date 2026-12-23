import { afterEach, beforeEach, expect, it } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lacksStructure } from '../../../src/lish/missing-structure.ts';

const lish = {
	files: [
		{ path: 'docs/empty.txt', size: 0, verifiedChunks: 0, totalChunks: 0 },
		{ path: 'data/a.bin', size: 4, verifiedChunks: 1, totalChunks: 1 },
	],
	directories: [{ path: 'docs' }, { path: 'data' }, { path: 'spare' }, { path: 'spare/deep' }],
	verifiedChunks: 1,
	totalChunks: 1,
};
let directory: string;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'lish-missing-structure-'));
	await mkdir(join(directory, 'docs'));
	await mkdir(join(directory, 'spare', 'deep'), { recursive: true });
	await writeFile(join(directory, 'docs', 'empty.txt'), '');
});

afterEach(() => rm(directory, { recursive: true, force: true }));

it('finds nothing missing when the empty folder and the empty file are there', () => {
	expect(lacksStructure({ ...lish, directory })).toBe(false);
});

for (const path of ['spare/deep', 'docs/empty.txt', 'docs']) {
	it(`finds ${path} missing`, async () => {
		await rm(join(directory, path), { recursive: true });
		expect(lacksStructure({ ...lish, directory })).toBe(true);
	});
}

it('finds a folder missing when a file has its name', async () => {
	await rm(join(directory, 'spare'), { recursive: true });
	await writeFile(join(directory, 'spare'), '');
	expect(lacksStructure({ ...lish, directory })).toBe(true);
});

it('says nothing about a LISH that lacks chunks or has no directory', () => {
	expect(lacksStructure({ ...lish, directory: join(directory, 'gone'), verifiedChunks: 0 })).toBe(false);
	expect(lacksStructure({ ...lish, directory: undefined })).toBe(false);
});
