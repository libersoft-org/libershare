import { afterEach, beforeEach, expect, it } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findDiskFault } from '../../../src/lish/disk-check.ts';

const lish = {
	files: [
		{ path: 'docs/empty.txt', size: 0 },
		{ path: 'data/a.bin', size: 4 },
	],
	directories: [{ path: 'docs' }, { path: 'data' }, { path: 'spare' }, { path: 'spare/deep' }],
};
let directory: string;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'lish-disk-check-'));
	await mkdir(join(directory, 'docs'));
	await mkdir(join(directory, 'data'));
	await writeFile(join(directory, 'data', 'a.bin'), 'four');
	await mkdir(join(directory, 'spare', 'deep'), { recursive: true });
	await writeFile(join(directory, 'docs', 'empty.txt'), '');
});

afterEach(() => rm(directory, { recursive: true, force: true }));

it('finds no fault when every file and folder is there', async () => {
	expect(await findDiskFault({ ...lish, directory })).toBeUndefined();
});

for (const path of ['spare/deep', 'docs/empty.txt', 'docs', 'data/a.bin', 'data', '.']) {
	it(`finds ${path} missing`, async () => {
		await rm(join(directory, path), { recursive: true });
		expect(await findDiskFault({ ...lish, directory })).toBe('missing');
	});
}

for (const [what, path, content] of [
	['an empty file with content', 'docs/empty.txt', 'written later'],
	['a file that grew', 'data/a.bin', 'more than four'],
	['a file that is empty now', 'data/a.bin', ''],
] as const) {
	it(`finds ${what} changed`, async () => {
		await writeFile(join(directory, path), content);
		expect(await findDiskFault({ ...lish, directory })).toBe('changed');
	});
}

it('finds a file in the place of a folder changed, also when only a file in it is listed', async () => {
	await rm(join(directory, 'data'), { recursive: true });
	await writeFile(join(directory, 'data'), '');
	expect(await findDiskFault({ ...lish, directory })).toBe('changed');
	// Windows says of a path through a file only that it is not there.
	expect(await findDiskFault({ files: [{ path: 'data/a.bin', size: 4 }], directories: [], directory })).toBe(process.platform === 'win32' ? 'missing' : 'changed');
});

it('tells of what was changed also when more is missing', async () => {
	await rm(join(directory, 'spare'), { recursive: true });
	await writeFile(join(directory, 'data', 'a.bin'), 'longer');
	const gone = Array.from({ length: 100 }, (_, index) => ({ path: `gone-${index}`, size: 1 }));
	expect(await findDiskFault({ files: [...gone, ...lish.files], directories: lish.directories, directory })).toBe('changed');
});
