import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, writeFile, open } from 'node:fs/promises';
import { appendFileSync, existsSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { moveDatasetData } from '../../../src/lish/dataset-transfer.ts';
import { datasetRootPath } from '../../../src/lish/dataset-root.ts';
import { SafeDataset, type DatasetRoot } from '../../../src/lish/safe-dataset-files.ts';
import { CodedError, ErrorCodes, type ILISH } from '@shared';

test.each(['append', 'same-size'])('preserves bytes changed after commit, before cleanup: %s', async change => {
	const base = await mkdtemp(join(tmpdir(), 'lish-source-change-'));
	const source = join(base, 'source');
	await mkdir(source);
	const path = join(source, 'data.bin');
	await writeFile(path, 'abcd');
	const manifest: ILISH = { id: 'source-change', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', files: [{ path: 'data.bin', size: 4, checksums: [new Bun.CryptoHasher('sha256').update('abcd').digest('hex')] }] };
	try {
		const result = await moveDatasetData(
			manifest,
			{ kind: 'derived', base, component: 'source' },
			{ kind: 'derived', base, component: 'target' },
			() => {
				if (change === 'append') appendFileSync(path, '-NEW-DATA');
				else writeFileSync(path, 'WXYZ');
			},
			() => {}
		);
		if (process.platform === 'win32') {
			expect(await readFile(path, 'utf8')).toBe(change === 'append' ? 'abcd-NEW-DATA' : 'WXYZ');
			expect(await readFile(join(base, 'target/data.bin'), 'utf8')).toBe('abcd');
			expect(result.cleanupWarnings.length).toBeGreaterThan(0);
		} else {
			expect(await readFile(join(base, 'target/data.bin'), 'utf8')).toBe(change === 'append' ? 'abcd-NEW-DATA' : 'WXYZ');
			await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
			expect(result.cleanupWarnings).toEqual([]);
		}
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

test.each(['chunk', 'file'])('rejects an append at the %s progress boundary before committing', async boundary => {
	const base = await mkdtemp(join(tmpdir(), 'lish-source-append-'));
	const source = join(base, 'source');
	await mkdir(source);
	const path = join(source, 'data.bin');
	await writeFile(path, 'abcdefgh');
	const manifest: ILISH = { id: 'source-append', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', files: [{ path: 'data.bin', size: 8, checksums: ['abcd', 'efgh'].map(v => new Bun.CryptoHasher('sha256').update(v).digest('hex')) }] };
	let committed = false,
		changed = false;
	try {
		await expect(
			moveDatasetData(
				manifest,
				{ kind: 'derived', base, component: 'source' },
				{ kind: 'derived', base, component: 'target' },
				() => {
					committed = true;
				},
				event => {
					if (event.type === boundary && !changed) {
						changed = true;
						appendFileSync(path, '-NEW');
					}
				}
			)
		).rejects.toMatchObject({ code: 'FS_FILE_CHANGED' });
		expect(committed).toBe(false);
		expect(await readFile(path, 'utf8')).toBe('abcdefgh-NEW');
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

test.skipIf(process.platform !== 'win32')('keeps the source when another Windows writer still holds it open', async () => {
	const base = await mkdtemp(join(tmpdir(), 'lish-open-writer-'));
	const source = join(base, 'source');
	await mkdir(source);
	const path = join(source, 'data.bin');
	await writeFile(path, 'abcd');
	const writer = await open(path, 'r+');
	const manifest: ILISH = { id: 'open-writer', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', files: [{ path: 'data.bin', size: 4, checksums: [new Bun.CryptoHasher('sha256').update('abcd').digest('hex')] }] };
	try {
		const result = await moveDatasetData(
			manifest,
			{ kind: 'derived', base, component: 'source' },
			{ kind: 'derived', base, component: 'target' },
			() => {},
			() => {}
		);
		expect(result.cleanupWarnings.some(warning => warning.stage === 'source-cleanup')).toBe(true);
		await writer.write(Buffer.from('NEW'), 0, 3, 4);
		expect(await readFile(path, 'utf8')).toBe('abcdNEW');
		expect(await readFile(join(base, 'target/data.bin'), 'utf8')).toBe('abcd');
	} finally {
		await writer.close();
		await rm(base, { recursive: true, force: true });
	}
});

/** A dataset of two files in `source`, to be moved to `target` next to it, as a copy unless `linked`. */
async function twoFiles(linked = false) {
	const base = await mkdtemp(join(tmpdir(), 'lish-target-change-'));
	const [source, target] = [join(base, 'source'), join(base, 'target')];
	await mkdir(source);
	const names = ['a.bin', 'b.bin'];
	for (const name of names) await writeFile(join(source, name), 'abcd');
	const manifest: ILISH = { id: 'target-change', created: '2026-01-01', chunkSize: 2, checksumAlgo: 'sha256', files: names.map(path => ({ path, size: 4, checksums: ['ab', 'cd'].map(part => new Bun.CryptoHasher('sha256').update(part).digest('hex')) })) };
	const refusing = linked
		? undefined
		: spyOn(SafeDataset.prototype, 'linkFileTo').mockImplementation(async () => {
				throw new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED);
			});
	return {
		source,
		target,
		names,
		move: (hooks: { onFile?: (path: string) => void; commit?: () => void; isWanted?: () => boolean }) =>
			moveDatasetData(
				manifest,
				{ kind: 'derived', base, component: 'source' },
				{ kind: 'derived', base, component: 'target' },
				() => hooks.commit?.(),
				event => {
					if (event.type === 'file') hooks.onFile?.(event.path!);
				},
				'source',
				undefined,
				undefined,
				hooks.isWanted
			),
		[Symbol.asyncDispose]: async () => {
			refusing?.mockRestore();
			await rm(base, { recursive: true, force: true });
		},
	};
}

/** What somebody else may do to a file, and what it has then. */
const CHANGES: Record<string, { change: (path: string) => void; left: string | undefined }> = {
	removed: { change: path => rmSync(path), left: undefined },
	truncated: { change: path => truncateSync(path, 1), left: 'a' },
	'written over': { change: path => writeFileSync(path, 'WXYZ'), left: 'WXYZ' },
	replaced: {
		change: path => {
			// Some disks give the new file the number of the removed one.
			rmSync(path);
			writeFileSync(path, 'WXYZ');
		},
		left: 'WXYZ',
	},
};

const contentOf = (path: string): string | undefined => (existsSync(path) ? readFileSync(path, 'utf8') : undefined);

for (const [what, { change, left }] of Object.entries(CHANGES))
	test(`keeps the source when a file is ${what} in the destination after it was copied there`, async () => {
		await using dataset = await twoFiles();
		let committed = false;
		const moving = dataset.move({
			onFile: path => {
				if (path === 'a.bin') change(join(dataset.target, path));
			},
			commit: () => {
				committed = true;
			},
		});
		await expect(moving).rejects.toMatchObject({ code: expect.stringMatching(/^(FS_FILE_CHANGED|LISH_UNSAFE_PATH)$/) });
		expect(committed).toBe(false);
		for (const name of dataset.names) expect(contentOf(join(dataset.source, name))).toBe('abcd');
		// What somebody else put there is not taken back with the copy.
		expect(contentOf(join(dataset.target, 'a.bin'))).toBe(left);
		expect(existsSync(dataset.target)).toBe(left !== undefined);
		expect(existsSync(join(dataset.target, 'b.bin'))).toBe(false);
	});

for (const when of ['after it was copied there', 'while it is read back, which takes longer than a step of the times'] as const)
	test(`keeps the source when a file is written over in the destination ${when}, on a disk that keeps no time of a change`, async () => {
		await using dataset = await twoFiles();
		const slow = when !== 'after it was copied there';
		let changed = false;
		// FAT on Windows: the time of a change is always 0, that of a write goes in steps of two seconds.
		const onFAT = <T extends object | null | undefined>(info: T): T => (info ? { ...info, modified: '1', changed: '0' } : info);
		const isTarget = (set: SafeDataset): boolean => datasetRootPath((set as unknown as { selection: DatasetRoot }).selection) === dataset.target;
		const { statFile, openFile } = SafeDataset.prototype;
		const looking = spyOn(SafeDataset.prototype, 'statFile').mockImplementation(async function (this: SafeDataset, path) {
			const info = await statFile.call(this, path);
			return isTarget(this) ? onFAT(info) : info;
		});
		const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args) {
			const handle = await openFile.apply(this, args);
			if (!isTarget(this)) return handle;
			return {
				stat: async () => onFAT(await handle.stat()),
				read: async (buffer, position) => {
					if (slow && position > 0 && !changed) {
						changed = true;
						writeFileSync(join(dataset.target, 'a.bin'), 'WXcd');
						await Bun.sleep(2600);
					}
					// Longer than another disk needs to give a change its own time.
					await Bun.sleep(40);
					return handle.read(buffer, position);
				},
				write: (buffer, position) => handle.write(buffer, position),
				truncate: size => handle.truncate(size),
				close: () => handle.close(),
			} as Awaited<ReturnType<typeof openFile>>;
		});
		let committed = false;
		try {
			await expect(dataset.move({ onFile: path => void (!slow && path === 'a.bin' && writeFileSync(join(dataset.target, path), 'WXYZ')), commit: () => void (committed = true) })).rejects.toMatchObject({ code: 'FS_FILE_CHANGED' });
		} finally {
			looking.mockRestore();
			opening.mockRestore();
		}
		expect(committed).toBe(false);
		for (const name of dataset.names) expect(contentOf(join(dataset.source, name))).toBe('abcd');
	});

test('keeps the source when a file is removed from the destination after it was linked there', async () => {
	await using dataset = await twoFiles(process.platform !== 'win32');
	await expect(
		dataset.move({
			onFile: path => {
				if (path === 'a.bin') rmSync(join(dataset.target, path));
			},
		})
	).rejects.toMatchObject({ code: 'FS_FILE_CHANGED' });
	for (const name of dataset.names) expect(contentOf(join(dataset.source, name))).toBe('abcd');
	expect(existsSync(dataset.target)).toBe(false);
});

for (const linked of process.platform === 'win32' ? [false] : [false, true])
	for (const [what, { change, left }] of Object.entries(CHANGES)) {
		// A linked file has its content under both names, so only the loss of the new name counts.
		if (linked && !['removed', 'replaced'].includes(what)) continue;
		test(`keeps the old copy of a file that is ${what} in the destination right before that would go, linked=${linked}`, async () => {
			await using dataset = await twoFiles(linked);
			const remove = SafeDataset.prototype.removeFile;
			const removing = spyOn(SafeDataset.prototype, 'removeFile').mockImplementation(async function (this: SafeDataset, path, identity, guard, confirm) {
				await remove.call(this, path, identity, guard, async () => {
					if (path === 'b.bin') change(join(dataset.target, path));
					await confirm?.();
				});
			});
			try {
				expect((await dataset.move({})).cleanupWarnings).toEqual([{ stage: 'source-cleanup', code: 'FS_FILE_CHANGED' }]);
			} finally {
				removing.mockRestore();
			}
			expect(contentOf(join(dataset.source, 'a.bin'))).toBeUndefined();
			expect(contentOf(join(dataset.source, 'b.bin'))).toBe('abcd');
			expect(contentOf(join(dataset.target, 'a.bin'))).toBe('abcd');
			expect(contentOf(join(dataset.target, 'b.bin'))).toBe(left);
		});
	}

for (const linked of process.platform === 'win32' ? [false] : [false, true])
	test(`an old file that has to stay holds up no other, linked=${linked}`, async () => {
		await using dataset = await twoFiles(linked);
		const result = await dataset.move({ commit: () => rmSync(join(dataset.target, 'a.bin')) });
		expect(result.cleanupWarnings).toEqual([{ stage: 'source-cleanup', code: 'FS_FILE_CHANGED' }]);
		expect(contentOf(join(dataset.source, 'a.bin'))).toBe('abcd');
		expect(existsSync(join(dataset.source, 'b.bin'))).toBe(false);
		expect(contentOf(join(dataset.target, 'b.bin'))).toBe('abcd');
	});

test.skipIf(process.platform !== 'win32')('an old file another Windows writer holds open holds up no other', async () => {
	await using dataset = await twoFiles();
	const writer = await open(join(dataset.source, 'a.bin'), 'r+');
	try {
		expect((await dataset.move({})).cleanupWarnings).toHaveLength(1);
		expect(contentOf(join(dataset.source, 'a.bin'))).toBe('abcd');
		expect(existsSync(join(dataset.source, 'b.bin'))).toBe(false);
	} finally {
		await writer.close();
	}
});

for (const [what, content, change] of [
	['only gets other times', 'abcd', (path: string) => utimesSync(path, 1, 1)],
	// The download of another item in the destination does that.
	['is completed as the manifest lists it', 'abXX', (path: string) => writeFileSync(path, 'abcd')],
] as const)
	test(`moves the data although a copied file ${what} meanwhile`, async () => {
		await using dataset = await twoFiles();
		writeFileSync(join(dataset.source, 'a.bin'), content);
		const result = await dataset.move({
			onFile: path => {
				if (path === 'a.bin') change(join(dataset.target, path));
			},
		});
		expect(result.cleanupWarnings).toEqual([]);
		expect(existsSync(dataset.source)).toBe(false);
		for (const name of dataset.names) expect(contentOf(join(dataset.target, name))).toBe('abcd');
	});

test('removes the old copy of data that are being deleted, also when the new one is gone already', async () => {
	await using dataset = await twoFiles();
	let wanted = true;
	const result = await dataset.move({
		commit: () => {
			wanted = false;
			for (const name of dataset.names) rmSync(join(dataset.target, name));
		},
		isWanted: () => wanted,
	});
	expect(result.cleanupWarnings).toEqual([]);
	expect(existsSync(dataset.source)).toBe(false);
});
