import { afterEach, expect, test, spyOn } from 'bun:test';
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm, stat, symlink, link, utimes } from 'node:fs/promises';
import { existsSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodedError, ErrorCodes, type ILISH } from '@shared';
import { deleteDatasetData, moveDatasetData } from '../../../src/lish/dataset-transfer.ts';
import { SafeDataset, type DatasetRoot } from '../../../src/lish/safe-dataset-files.ts';
import type { DatasetEntryInfo } from '../../../src/lish/safe-dataset-types.ts';

const scratch: string[] = [];
afterEach(async () => {
	for (const path of scratch.splice(0)) await rm(path, { recursive: true, force: true });
});
const hash = (value: string): string => new Bun.CryptoHasher('sha256').update(value).digest('hex');
async function fixture() {
	const base = await mkdtemp(join(tmpdir(), 'dataset-copy-'));
	scratch.push(base);
	const source = join(base, 'source');
	await mkdir(source);
	await writeFile(join(source, 'data.bin'), 'abcdefgh');
	const manifest: ILISH = { id: 'copy-test', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', files: [{ path: 'data.bin', size: 8, checksums: [hash('abcd'), hash('efgh')] }], directories: [{ path: 'empty' }] };
	await mkdir(join(source, 'empty'));
	const root: DatasetRoot = { kind: 'derived', base, component: 'source' };
	const target: DatasetRoot = { kind: 'derived', base, component: 'target' };
	return { base, source, manifest, root, target };
}

test('copies verified bytes and empty directories, commits, and preserves unrelated source files', async () => {
	const f = await fixture();
	await writeFile(join(f.source, 'unrelated'), 'keep');
	let committed = false;
	await moveDatasetData(
		f.manifest,
		f.root,
		f.target,
		() => {
			committed = true;
		},
		() => {}
	);
	expect(committed).toBe(true);
	expect(await readFile(join(f.base, 'target/data.bin'), 'utf8')).toBe('abcdefgh');
	expect((await stat(join(f.base, 'target/empty'))).isDirectory()).toBe(true);
	expect(await readFile(join(f.source, 'unrelated'), 'utf8')).toBe('keep');
	expect(await Bun.file(join(f.source, 'data.bin')).exists()).toBe(false);
});

test('never replaces an existing destination directory', async () => {
	const f = await fixture();
	await mkdir(join(f.base, 'target'));
	await writeFile(join(f.base, 'target/keep'), 'untouched');
	let committed = false;
	await expect(
		moveDatasetData(
			f.manifest,
			f.root,
			f.target,
			() => {
				committed = true;
			},
			() => {}
		)
	).rejects.toMatchObject({ code: 'EEXIST' });
	expect(committed).toBe(false);
	expect(await readFile(join(f.base, 'target/keep'), 'utf8')).toBe('untouched');
	expect(await readFile(join(f.source, 'data.bin'), 'utf8')).toBe('abcdefgh');
});

test.each(['abcd\0\0\0\0', 'abc', 'abcdefghi'])('moves unfinished bytes unchanged when relocating a download: %j', async contents => {
	const f = await fixture();
	await writeFile(join(f.source, 'data.bin'), contents);
	let committed = false;
	await moveDatasetData(
		f.manifest,
		f.root,
		f.target,
		() => {
			committed = true;
		},
		() => {},
		'source'
	);
	expect(committed).toBe(true);
	expect(await readFile(join(f.base, 'target/data.bin'), 'utf8')).toBe(contents);
	expect(await Bun.file(join(f.source, 'data.bin')).exists()).toBe(false);
});

test('checksum mismatch preserves the source and removes only the incomplete copy', async () => {
	const f = await fixture();
	await writeFile(join(f.source, 'data.bin'), 'badbytes');
	let committed = false;
	await expect(
		moveDatasetData(
			f.manifest,
			f.root,
			f.target,
			() => {
				committed = true;
			},
			() => {}
		)
	).rejects.toMatchObject({ code: 'LISH_INVALID_MANIFEST' });
	expect(committed).toBe(false);
	expect(await readFile(join(f.source, 'data.bin'), 'utf8')).toBe('badbytes');
	await expect(stat(join(f.base, 'target'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a replaced copy target is neither written nor deleted by cleanup', async () => {
	const f = await fixture();
	let committed = false;
	let replaced = false;
	await expect(
		moveDatasetData(
			f.manifest,
			f.root,
			f.target,
			() => {
				committed = true;
			},
			event => {
				if (event.type !== (process.platform === 'win32' ? 'file-list' : 'chunk') || replaced) return;
				replaced = true;
				renameSync(join(f.base, 'target/data.bin'), join(f.base, 'reserved-file'));
				writeFileSync(join(f.base, 'target/data.bin'), 'replacement');
			}
		)
	).rejects.toMatchObject({ code: 'LISH_UNSAFE_PATH' });
	expect(committed).toBe(false);
	expect(await readFile(join(f.base, 'target/data.bin'), 'utf8')).toBe('replacement');
	expect(await readFile(join(f.source, 'data.bin'), 'utf8')).toBe('abcdefgh');
});

test('a child directory link is rejected before copying or deleting any files', async () => {
	const f = await fixture();
	const outside = join(f.base, 'outside');
	await mkdir(outside);
	await writeFile(join(outside, 'sentinel'), 'safe');
	await symlink(outside, join(f.source, 'redirect'), process.platform === 'win32' ? 'junction' : 'dir');
	f.manifest.files!.push({ path: 'redirect/sentinel', size: 4, checksums: [hash('safe')] });
	await expect(
		moveDatasetData(
			f.manifest,
			f.root,
			f.target,
			() => {},
			() => {}
		)
	).rejects.toMatchObject({ code: 'LISH_UNSAFE_PATH' });
	await expect(deleteDatasetData(f.manifest, f.root)).rejects.toMatchObject({ code: 'LISH_UNSAFE_PATH' });
	expect(await readFile(join(outside, 'sentinel'), 'utf8')).toBe('safe');
	expect(await readFile(join(f.source, 'data.bin'), 'utf8')).toBe('abcdefgh');
});

test('deleting a hardlink leaves its outside file intact', async () => {
	const f = await fixture();
	await writeFile(join(f.base, 'outside'), 'safe');
	await link(join(f.base, 'outside'), join(f.source, 'hard'));
	f.manifest.files!.push({ path: 'hard', size: 4, checksums: [hash('safe')] });
	await deleteDatasetData(f.manifest, f.root);
	expect(await Bun.file(join(f.source, 'data.bin')).exists()).toBe(false);
	expect(await readFile(join(f.base, 'outside'), 'utf8')).toBe('safe');
});

test.each(['source', 'copy'])('a move of deleted data stops within a file while it reads the %s', async side => {
	const f = await fixture();
	let wanted = true;
	let reads = 0;
	const openFile = SafeDataset.prototype.openFile;
	const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, path, mode) {
		const file = await openFile.call(this, path, mode);
		if ((mode === 'read') === (side === 'source')) {
			const read = file.read.bind(file);
			file.read = (buffer, position) => {
				reads++;
				wanted = false;
				return read(buffer, position);
			};
		}
		return file;
	});
	// Where the files could be linked, copy them for the check of the copy.
	const linking = side === 'copy' ? spyOn(SafeDataset.prototype, 'linkFileTo').mockRejectedValue(new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED)) : undefined;
	try {
		await expect(
			moveDatasetData(
				f.manifest,
				f.root,
				f.target,
				() => {},
				() => {},
				'manifest',
				undefined,
				undefined,
				() => wanted
			)
		).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
	} finally {
		opening.mockRestore();
		linking?.mockRestore();
	}
	expect(reads).toBe(1);
	expect(await readFile(join(f.source, 'data.bin'), 'utf8')).toBe('abcdefgh');
	await expect(stat(join(f.base, 'target'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a failed database commit retains both verified copies', async () => {
	const f = await fixture();
	await expect(
		moveDatasetData(
			f.manifest,
			f.root,
			f.target,
			() => {
				throw new Error('Database write failed');
			},
			() => {}
		)
	).rejects.toThrow('Database write failed');
	expect(await readFile(join(f.source, 'data.bin'), 'utf8')).toBe('abcdefgh');
	expect(await readFile(join(f.base, 'target/data.bin'), 'utf8')).toBe('abcdefgh');
});

test('a close failure after commit is a warning and still closes the other dataset', async () => {
	const f = await fixture();
	let committed = false;
	let postCommitCloses = 0;
	let target: SafeDataset | undefined;
	const participants = new Set<SafeDataset>();
	const prepare = SafeDataset.prototype.prepare;
	const preparing = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, manifest, options) {
		participants.add(this);
		if (options?.reserve) target = this;
		await prepare.call(this, manifest, options);
	});
	const close = SafeDataset.prototype.close;
	const closing = spyOn(SafeDataset.prototype, 'close').mockImplementation(async function (this: SafeDataset) {
		await close.call(this);
		if (committed && participants.has(this)) postCommitCloses++;
		if (committed && this === target) throw Object.assign(new Error('close failed'), { code: 'EIO' });
	});
	try {
		const result = await moveDatasetData(
			f.manifest,
			f.root,
			f.target,
			() => {
				committed = true;
			},
			() => {}
		);
		expect(result.cleanupWarnings).toContainEqual({ stage: 'target-close', code: 'EIO' });
		expect(postCommitCloses).toBe(2);
		expect(await readFile(join(f.base, 'target/data.bin'), 'utf8')).toBe('abcdefgh');
	} finally {
		closing.mockRestore();
		preparing.mockRestore();
	}
});

test('a precommit native error remains the result when closing also fails', async () => {
	const f = await fixture();
	await mkdir(join(f.base, 'target'));
	const close = SafeDataset.prototype.close;
	let closed = 0;
	const closing = spyOn(SafeDataset.prototype, 'close').mockImplementation(async function (this: SafeDataset) {
		await close.call(this);
		if (++closed > 1) throw Object.assign(new Error('close failed'), { code: 'EIO' });
	});
	try {
		await expect(
			moveDatasetData(
				f.manifest,
				f.root,
				f.target,
				() => {},
				() => {}
			)
		).rejects.toMatchObject({ code: 'EEXIST' });
		expect(await readFile(join(f.source, 'data.bin'), 'utf8')).toBe('abcdefgh');
	} finally {
		closing.mockRestore();
	}
});

/** Have moves copy as between two disks, where every file is made before the first one is copied. `seen` may change what a look at a file gives. */
function withoutLinks(seen: (path: string, info: DatasetEntryInfo) => DatasetEntryInfo = (_path, info) => info): { mockRestore: () => void } {
	const statFile = SafeDataset.prototype.statFile;
	return spyOn(SafeDataset.prototype, 'statFile').mockImplementation(async function (this: SafeDataset, path) {
		const info = await statFile.call(this, path);
		if (!info) return info;
		const { device, ...rest } = info;
		return seen(path, rest);
	});
}

for (const [how, content] of [
	['', 'EDITED by another program'],
	[' with as many bytes', 'EDITEDgh'],
	[' and gave its old times', 'EDITEDgh'],
] as const)
	for (const isRead of [true, false])
		test(`keeps a file of the copy that another program wrote${how} ${isRead ? 'while it was read back' : 'right after it was copied'}`, async () => {
			const f = await fixture();
			const copy = join(f.base, 'target', 'data.bin');
			const write = (): void => {
				const { atime, mtime } = statSync(copy);
				writeFileSync(copy, content, { flag: 'r+' });
				if (how === ' and gave its old times') utimesSync(copy, atime, mtime);
			};
			const looks = withoutLinks();
			const openFile = SafeDataset.prototype.openFile;
			const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, path, mode) {
				const file = await openFile.call(this, path, mode);
				if (!isRead || mode === 'read') return file;
				const read = file.read.bind(file);
				file.read = (...args) => {
					file.read = read;
					write();
					return read(...args);
				};
				return file;
			});
			try {
				await expect(
					moveDatasetData(
						f.manifest,
						f.root,
						f.target,
						() => {},
						event => {
							if (event.type !== 'file') return;
							write();
							throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST);
						}
					)
				).rejects.toBeInstanceOf(CodedError);
			} finally {
				opening.mockRestore();
				looks.mockRestore();
			}
			expect(await readFile(copy, 'utf8')).toBe(content);
			expect(await readFile(join(f.source, 'data.bin'), 'utf8')).toBe('abcdefgh');
		});

for (const [how, replaced, after, kind] of [
	['a copied file', 'data.bin', 'later.bin', 'copy'],
	['a file not copied yet', 'later.bin', 'data.bin', 'copy'],
	['a linked file', 'data.bin', 'later.bin', 'link'],
] as const)
	for (const isWanted of [true, false])
		test.skipIf(kind === 'link' && process.platform === 'win32')(`takes back all but ${how} that another program replaced when ${isWanted ? 'the move then fails' : 'the data are deleted'}`, async () => {
			const f = await fixture();
			f.manifest.files!.push({ ...f.manifest.files![0]!, path: 'later.bin' });
			await writeFile(join(f.source, 'later.bin'), 'abcdefgh');
			const looks = kind === 'copy' ? withoutLinks() : undefined;
			let wanted = true;
			try {
				await expect(
					moveDatasetData(
						f.manifest,
						f.root,
						f.target,
						() => {},
						event => {
							if (event.type !== 'file' || event.path !== after) return;
							// As an editor saves: a new file that is then given the name of the old one.
							writeFileSync(join(f.base, 'saved'), 'saved by another program');
							renameSync(join(f.base, 'saved'), join(f.base, 'target', replaced));
							wanted = isWanted;
							throw new Error('the next file cannot be read');
						},
						undefined,
						undefined,
						undefined,
						() => wanted
					)
				).rejects.toBeInstanceOf(Error);
			} finally {
				looks?.mockRestore();
			}
			expect(await readdir(join(f.base, 'target'))).toEqual([replaced]);
			expect(await readFile(join(f.base, 'target', replaced), 'utf8')).toBe('saved by another program');
			for (const { path } of f.manifest.files!) expect(await readFile(join(f.source, path), 'utf8')).toBe('abcdefgh');
		});

test.skipIf(process.platform === 'win32')('keeps what another program writes to the source while a failed move waits to give it a file of its own', async () => {
	const f = await fixture();
	const file = join(f.source, 'data.bin');
	await utimes(file, new Date(0), new Date(0));
	const [target, waited] = [join(f.base, 'target'), { times: 0 }];
	await expect(
		moveDatasetData(
			f.manifest,
			f.root,
			f.target,
			() => {},
			() => {},
			'source',
			() => {
				if (existsSync(target)) throw new Error('replaced meanwhile');
			},
			async directory => ({
				isUsed: path => directory === target && path === 'data.bin',
				unread: async () => {
					if (waited.times++ === 0) writeFileSync(file, 'EDITEDgh', { flag: 'r+' });
				},
				end: () => {},
			}),
			undefined,
			undefined,
			undefined,
			async directory => path => directory === target && path === 'data.bin'
		)
	).rejects.toThrow('replaced meanwhile');
	expect(waited.times).toBe(2);
	expect(await readFile(file, 'utf8')).toBe('EDITEDgh');
	expect((await stat(file)).nlink).toBe(1);
	expect((await readdir(f.source)).sort()).toEqual(['data.bin', 'empty']);
});

test('keeps a file of the copy whose change is found only when it is read back', async () => {
	const f = await fixture();
	const copy = join(f.base, 'target', 'data.bin');
	let left: { modified?: string; changed?: string } | undefined;
	const looks = withoutLinks((_path, info) => ({ ...info, ...left }));
	const openFile = SafeDataset.prototype.openFile;
	const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, path, mode) {
		const file = await openFile.call(this, path, mode);
		const stat = file.stat.bind(file);
		// As on a disk whose times are too coarse to tell.
		file.stat = async () => ({ ...(await stat()), ...left });
		if (mode === 'read') return file;
		const read = file.read.bind(file);
		file.read = async (...args) => {
			file.read = read;
			const { modified, changed } = await stat();
			left = { modified: modified!, changed: changed! };
			writeFileSync(copy, 'abcdEDIT', { flag: 'r+' });
			await Bun.sleep(60);
			return read(...args);
		};
		return file;
	});
	try {
		await expect(
			moveDatasetData(
				f.manifest,
				f.root,
				f.target,
				() => {},
				() => {}
			)
		).rejects.toThrow('Copied file verification failed');
	} finally {
		opening.mockRestore();
		looks.mockRestore();
	}
	expect(await readFile(copy, 'utf8')).toBe('abcdEDIT');
});

test.each(['EDITefgh', 'abcdEDIT'])('keeps %j, written by another program right after the last byte, when the move ends before that is read back', async content => {
	const f = await fixture();
	const copy = join(f.base, 'target', 'data.bin');
	const looks = withoutLinks();
	let isWanted = true;
	try {
		await expect(
			moveDatasetData(
				f.manifest,
				f.root,
				f.target,
				() => {},
				event => {
					if (event.type !== 'chunk' || event.fileBytes !== 8) return;
					writeFileSync(copy, content, { flag: 'r+' });
					isWanted = false;
				},
				'manifest',
				undefined,
				undefined,
				() => isWanted
			)
		).rejects.toThrow('Dataset was deleted while its move was in progress');
	} finally {
		looks.mockRestore();
	}
	expect(await readFile(copy, 'utf8')).toBe(content);
	expect(await readFile(join(f.source, 'data.bin'), 'utf8')).toBe('abcdefgh');
});

test('keeps a file of the copy that another program wrote when the copying of that file fails before its first write', async () => {
	const f = await fixture();
	f.manifest.files!.push({ ...f.manifest.files![0]!, path: 'later.bin' });
	await writeFile(join(f.source, 'later.bin'), 'abcdefgh');
	const looks = withoutLinks();
	try {
		await expect(
			moveDatasetData(
				f.manifest,
				f.root,
				f.target,
				() => {},
				event => {
					if (event.type !== 'file') return;
					writeFileSync(join(f.base, 'target', 'later.bin'), 'written by another program');
					writeFileSync(join(f.source, 'later.bin'), 'shorter');
				}
			)
		).rejects.toThrow('Source file size changed');
	} finally {
		looks.mockRestore();
	}
	expect(await readdir(join(f.base, 'target'))).toEqual(['later.bin']);
	expect(await readFile(join(f.base, 'target', 'later.bin'), 'utf8')).toBe('written by another program');
});

for (const [when, content, stays] of [
	['while it is copied', 'abcd and more of another program', true],
	['while it is copied', 'x', true],
	['before its turn comes', 'written by another program', true],
	// As the download of another item does.
	['before its turn comes', '\0\0\0\0efgh', false],
] as const)
	test(`${stays ? 'keeps' : 'removes'} a file of the copy that got ${JSON.stringify(content)} ${when} when its copying fails after a write`, async () => {
		const f = await fixture();
		f.manifest.files!.push({ ...f.manifest.files![0]!, path: 'later.bin' });
		await writeFile(join(f.source, 'later.bin'), 'abcdefgh');
		const later = join(f.base, 'target', 'later.bin');
		const looks = withoutLinks();
		try {
			await expect(
				moveDatasetData(
					f.manifest,
					f.root,
					f.target,
					() => {},
					event => {
						const isCopied = event.type === 'chunk' && event.path === 'later.bin';
						if (when === 'while it is copied' ? isCopied : event.type === 'file') writeFileSync(later, content);
						if (isCopied) throw new Error('the source cannot be read');
					}
				)
			).rejects.toThrow('the source cannot be read');
		} finally {
			looks.mockRestore();
		}
		expect(await readdir(join(f.base, 'target')).catch(() => [])).toEqual(stays ? ['later.bin'] : []);
		if (stays) expect(await readFile(later, 'utf8')).toBe(when === 'while it is copied' ? content : `abcd${content.slice(4)}`);
		expect(await readFile(join(f.source, 'later.bin'), 'utf8')).toBe('abcdefgh');
	});

test('leaves nothing of the copy when there is no space for the first write of a file', async () => {
	const f = await fixture();
	const looks = withoutLinks();
	const openFile = SafeDataset.prototype.openFile;
	const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, path, mode) {
		const file = await openFile.call(this, path, mode);
		if (mode !== 'read')
			file.write = async () => {
				// The system sets the time of the file though nothing was written.
				utimesSync(join(f.base, 'target', path), new Date(0), new Date(0));
				throw new Error('no space left on device');
			};
		return file;
	});
	try {
		await expect(
			moveDatasetData(
				f.manifest,
				f.root,
				f.target,
				() => {},
				() => {}
			)
		).rejects.toThrow('no space left on device');
	} finally {
		opening.mockRestore();
		looks.mockRestore();
	}
	expect(existsSync(join(f.base, 'target'))).toBe(false);
	expect(await readFile(join(f.source, 'data.bin'), 'utf8')).toBe('abcdefgh');
});

test('looks at each file of the copy right before it is removed', async () => {
	const f = await fixture();
	f.manifest.files!.push({ ...f.manifest.files![0]!, path: 'later.bin' });
	await writeFile(join(f.source, 'later.bin'), 'abcdefgh');
	const copy = join(f.base, 'target', 'data.bin');
	let copied = 0;
	let edited = false;
	const looks = withoutLinks((path, info) => {
		if (copied === 2 && path === 'later.bin' && existsSync(copy)) {
			writeFileSync(copy, 'EDITED by another program', { flag: 'r+' });
			edited = true;
		}
		return info;
	});
	try {
		await expect(
			moveDatasetData(
				f.manifest,
				f.root,
				f.target,
				() => {},
				event => {
					if (event.type === 'file' && ++copied === 2) throw new Error('the disk is gone');
				}
			)
		).rejects.toThrow('the disk is gone');
	} finally {
		looks.mockRestore();
	}
	expect(existsSync(copy)).toBe(edited);
});

test('copies over a file that another item began to download before its turn came', async () => {
	const f = await fixture();
	f.manifest.files!.push({ ...f.manifest.files![0]!, path: 'later.bin' });
	await writeFile(join(f.source, 'later.bin'), 'abcdefgh');
	const looks = withoutLinks();
	try {
		await moveDatasetData(
			f.manifest,
			f.root,
			f.target,
			() => {},
			event => {
				if (event.type === 'file' && event.path === 'data.bin') writeFileSync(join(f.base, 'target', 'later.bin'), 'abcd\0\0\0\0', { flag: 'r+' });
			}
		);
	} finally {
		looks.mockRestore();
	}
	for (const { path } of f.manifest.files!) expect(await readFile(join(f.base, 'target', path), 'utf8')).toBe('abcdefgh');
	expect(await readdir(f.base)).toEqual(['target']);
});

test('removes a copy that another program gave new times but no other content', async () => {
	const f = await fixture();
	const looks = withoutLinks();
	try {
		await expect(
			moveDatasetData(
				f.manifest,
				f.root,
				f.target,
				() => {},
				event => {
					if (event.type !== 'file') return;
					utimesSync(join(f.base, 'target', 'data.bin'), new Date(0), new Date(0));
					throw new Error('the next file cannot be read');
				}
			)
		).rejects.toThrow('the next file cannot be read');
	} finally {
		looks.mockRestore();
	}
	expect(await readdir(f.base)).toEqual(['source']);
});

for (const [when, written] of [
	['before the move came to it', 'later.bin'],
	['after it was copied', 'data.bin'],
] as const)
	test(`keeps a file of the copy that another program wrote ${when} when the move then fails`, async () => {
		const f = await fixture();
		f.manifest.files!.push({ ...f.manifest.files![0]!, path: 'later.bin' });
		await writeFile(join(f.source, 'later.bin'), 'abcdefgh');
		const looks = withoutLinks();
		try {
			await expect(
				moveDatasetData(
					f.manifest,
					f.root,
					f.target,
					() => {},
					event => {
						if (event.type !== 'file') return;
						writeFileSync(join(f.base, 'target', written), 'written by another program');
						throw new Error('the next file cannot be read');
					}
				)
			).rejects.toThrow('the next file cannot be read');
		} finally {
			looks.mockRestore();
		}
		expect(await readFile(join(f.base, 'target', written), 'utf8')).toBe('written by another program');
		expect(await readdir(join(f.base, 'target'))).toEqual([written]);
		for (const { path } of f.manifest.files!) expect(await readFile(join(f.source, path), 'utf8')).toBe('abcdefgh');
	});
