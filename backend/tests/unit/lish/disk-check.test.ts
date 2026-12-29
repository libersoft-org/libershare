import { afterEach, beforeEach, expect, it } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { filesBeingAllocated } from '../../../src/lish/files-being-allocated.ts';
import { findDiskFault, forgetResizedFiles, withDiskChecked } from '../../../src/lish/disk-check.ts';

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
	['a file that was cut short', 'data/a.bin', 'cut'],
] as const) {
	it(`finds ${what} changed`, async () => {
		await writeFile(join(directory, path), content);
		expect(await findDiskFault({ ...lish, directory })).toBe('changed');
	});
}

it('looks where the data are, also when their directory was typed as relative and the backend runs elsewhere now', async () => {
	const db = openDatabase(await mkdtemp(join(directory, 'db-')));
	try {
		const data = new DataServer(db);
		data.addDataset({ id: 'typed' as never, created: '2026-01-01T00:00:00Z', chunkSize: 4, checksumAlgo: 'sha256', directory: 'typed-as-relative', files: [{ path: 'data/a.bin', size: 4, checksums: ['a'] }] }, { kind: 'explicit', path: directory });
		expect(await data.findDiskFault('typed' as never)).toBeUndefined();
		await rm(join(directory, 'data', 'a.bin'));
		expect(await data.findDiskFault('typed' as never)).toBe('missing');
		// Moved while it looks: what is missing at the old place says nothing.
		const looking = data.findDiskFault('typed' as never);
		data.setDatasetRoot('typed' as never, { kind: 'explicit', path: join(directory, 'spare') });
		expect(await looking).toBeUndefined();
	} finally {
		db.close();
	}
});

it('tells of missing files only when no chunk is missing', async () => {
	const data = { findDiskFault: async () => 'missing' } as unknown as DataServer;
	const summary = (verifiedChunks: number) => ({ id: 'item', verifiedChunks, totalChunks: 2 }) as never;
	expect(await withDiskChecked(data, summary(2))).toHaveProperty('diskFault', 'missing');
	expect(await withDiskChecked(data, summary(1))).not.toHaveProperty('diskFault');
});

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

it('takes an empty file for missing when it is listed with content', async () => {
	await writeFile(join(directory, 'data', 'a.bin'), '');
	expect(await findDiskFault({ ...lish, directory })).toBe('missing');
});

it('takes a shorter file of zeros for missing only while a download fills it', async () => {
	const file = join(directory, 'data', 'a.bin');
	await writeFile(file, '\0\0');
	expect(await findDiskFault({ ...lish, directory })).toBe('changed');
	filesBeingAllocated.add(file);
	try {
		expect(await findDiskFault({ ...lish, directory })).toBe('missing');
	} finally {
		filesBeingAllocated.delete(file);
	}
});

it.skipIf(process.platform === 'win32')('does not take what cannot be looked at for whole or only missing', async () => {
	const files = [{ path: 'x'.repeat(300), size: 1 }];
	expect(await findDiskFault({ files, directories: [], directory })).toBe('unreadable');
	expect(await findDiskFault({ files: [...files, { path: 'gone', size: 1 }], directories: [], directory })).toBe('unreadable');
	expect(await findDiskFault({ files: [...files, { path: 'data/a.bin', size: 1 }], directories: [], directory })).toBe('changed');
});

it('forgets the chunks of 10 000 lost files in one go', async () => {
	const db = openDatabase(directory);
	try {
		const data = new DataServer(db);
		const files = Array.from({ length: 10_000 }, (_, index) => ({ path: `lost/${index}`, size: 1, checksums: [`sum-${index}`] }));
		data.add({ id: 'many', created: '2026-01-01T00:00:00Z', chunkSize: 1024, checksumAlgo: 'sha256', directory, files: [{ path: 'data/a.bin', size: 4, checksums: ['kept'] }, ...files] });
		db.run('UPDATE lishs_chunks SET have = TRUE');
		const reset = data.resetChunksOfFiles.bind(data);
		let took = Infinity;
		data.resetChunksOfFiles = (...args): void => {
			const started = performance.now();
			reset(...args);
			took = performance.now() - started;
		};
		await forgetResizedFiles(
			data,
			data.get('many' as never)!,
			async () => true,
			() => false
		);
		// Below 100 ms; with the list of files read again for each of them it is seconds.
		expect(took).toBeLessThan(2000);
		expect(data.getMissingChunks('many' as never).length).toBe(files.length);
		expect(data.isChunkDownloaded('many' as never, 'kept' as never)).toBe(true);
	} finally {
		db.close();
	}
}, 60_000);
