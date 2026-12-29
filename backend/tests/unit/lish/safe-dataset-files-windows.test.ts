import { describe, expect, test } from 'bun:test';
import { link, lstat, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, parse } from 'node:path';
import { tmpdir } from 'node:os';
import { SafeDataset } from '../../../src/lish/safe-dataset-files.ts';
import { openWindowsDatasetDirectory, windowsVolumeKey } from '../../../src/lish/safe-dataset-files-windows.ts';
import { rejection } from '../helpers/rejection.ts';

const windows = process.platform === 'win32' ? describe : describe.skip;

/** `net session` succeeds only in an elevated shell. */
function isElevated(): boolean {
	return process.platform === 'win32' && Bun.spawnSync(['net', 'session'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;
}

function freeDriveLetter(): string {
	for (const letter of 'ZYXWVUTSRQPONMLKJIHG') if (!existsSync(`${letter}:\\`)) return letter;
	throw new Error('No free drive letter');
}

windows('Windows anchored dataset files', () => {
	test.each(['file', 'directory'] as const)('does not delete a %s replaced after the facade metadata check', async kind => {
		const path = await mkdtemp(join(tmpdir(), 'lish-delete-handles-'));
		const native = await openWindowsDatasetDirectory(path);
		const dataset = new SafeDataset(native);
		try {
			if (kind === 'file') await writeFile(join(path, 'target'), 'original');
			else await mkdir(join(path, 'target'));
			const expected = kind === 'file' ? await dataset.statFile('target') : await dataset.statDirectory('target');
			expect(expected).not.toBeNull();
			const method = kind === 'file' ? 'removeFile' : 'removeDirectory';
			const remove = native[method].bind(native);
			let intercepted = false;
			native[method] = async (name, identity) => {
				intercepted = true;
				await rename(join(path, name), join(path, 'original'));
				if (kind === 'file') await writeFile(join(path, name), 'replacement');
				else await mkdir(join(path, name));
				await remove(name, identity);
			};
			expect(await rejection(dataset[method]('target', expected!.identity))).toMatchObject({ code: 'LISH_UNSAFE_PATH' });
			expect(intercepted).toBe(true);
			if (kind === 'file') {
				expect(await readFile(join(path, 'target'), 'utf8')).toBe('replacement');
				expect(await readFile(join(path, 'original'), 'utf8')).toBe('original');
			} else {
				expect((await lstat(join(path, 'target'))).isDirectory()).toBe(true);
				expect((await lstat(join(path, 'original'))).isDirectory()).toBe(true);
			}
		} finally {
			await dataset.close();
			await rm(path, { recursive: true, force: true });
		}
	});

	test('reads and writes exact offsets, preserves existing content, and creates exclusively', async () => {
		const path = await mkdtemp(join(tmpdir(), 'lish-handles-'));
		const root = await openWindowsDatasetDirectory(path);
		try {
			const directory = await root.createDirectory('files');
			const directoryIdentity = (await directory.stat()).identity;
			try {
				expect(await rejection(root.createDirectory('files'))).toMatchObject({ code: 'EEXIST' });
				const file = await directory.openFile('part', 'create');
				const fileIdentity = (await file.stat()).identity;
				try {
					expect(await file.write(Buffer.from('abcdef'), 0)).toBe(6);
					expect(await file.write(Buffer.from('XY'), 2)).toBe(2);
					const bytes = Buffer.alloc(3);
					expect(await file.read(bytes, 1)).toBe(3);
					expect(bytes.toString()).toBe('bXY');
					expect(await file.read(bytes, 0x100000001)).toBe(0);
					expect(await rejection(file.write(bytes, Number.MAX_SAFE_INTEGER + 1))).toMatchObject({ code: 'EINVAL' });
					expect((await file.stat()).size).toBe(6);
					expect(await rejection(directory.openFile('part', 'create'))).toMatchObject({ code: 'EEXIST' });
					await file.truncate(4);
				} finally {
					await file.close();
				}
				const reopened = await directory.openFile('part', 'write');
				await reopened.close();
				expect(await readFile(join(path, 'files', 'part'), 'utf8')).toBe('abXY');
				const reader = await directory.openFile('part', 'read');
				try {
					expect(await rejection(reader.write(Buffer.from('!'), 0))).toMatchObject({ code: 'EACCES' });
				} finally {
					await reader.close();
				}
				await directory.removeFile('part', fileIdentity);
				expect(await rejection(directory.openFile('part', 'read'))).toMatchObject({ code: 'ENOENT' });
			} finally {
				await directory.close();
			}
			await root.removeDirectory('files', directoryIdentity);
			expect(await rejection(root.openDirectory('files'))).toMatchObject({ code: 'ENOENT' });
		} finally {
			await root.close();
			await rm(path, { recursive: true, force: true });
		}
	});

	test('denies parent replacement and retains ancestors until the last child closes', async () => {
		const path = await mkdtemp(join(tmpdir(), 'lish-handles-'));
		const root = await openWindowsDatasetDirectory(path);
		const child = await root.createDirectory('parent');
		const file = await child.openFile('part', 'create');
		try {
			expect(await rejection(rename(join(path, 'parent'), join(path, 'moved')))).toBeDefined();
			await child.close();
			await root.close();
			expect(await rejection(rename(join(path, 'parent'), join(path, 'moved')))).toBeDefined();
			expect(await rejection(rename(path, `${path}-moved`))).toBeDefined();
			await file.write(Buffer.from('anchored'), 0);
		} finally {
			await file.close();
			await child.close();
			await root.close();
		}
		try {
			await rename(join(path, 'parent'), join(path, 'moved'));
			expect(await readFile(join(path, 'moved', 'part'), 'utf8')).toBe('anchored');
			expect(await rejection(file.stat())).toMatchObject({ code: 'EBADF' });
		} finally {
			await rm(path, { recursive: true, force: true });
		}
	});

	test('orders concurrent writes and closes without detaching caller buffers', async () => {
		const path = await mkdtemp(join(tmpdir(), 'lish-queued-io-'));
		const root = await openWindowsDatasetDirectory(path);
		const file = await root.openFile('data.bin', 'create');
		try {
			const first = Buffer.from('abcd');
			const second = Buffer.from('EFGH');
			const writes = [file.write(first, 0), file.write(second, 4)];
			await root.close();
			const closing = file.close();
			expect(file.close()).toBe(closing);
			expect(await Promise.all(writes)).toEqual([4, 4]);
			await closing;
			expect(first.toString()).toBe('abcd');
			expect(second.toString()).toBe('EFGH');
			expect(await readFile(join(path, 'data.bin'), 'utf8')).toBe('abcdEFGH');
			expect(await rejection(file.read(Buffer.alloc(4), 0))).toMatchObject({ code: 'EBADF' });
		} finally {
			await file.close();
			await root.close();
			await rm(path, { recursive: true, force: true });
		}
	});

	test('returns the same exact file identity and link count for hardlinks', async () => {
		const path = await mkdtemp(join(tmpdir(), 'lish-handles-'));
		await writeFile(join(path, 'one'), 'original');
		await link(join(path, 'one'), join(path, 'two'));
		const root = await openWindowsDatasetDirectory(path);
		try {
			const one = await root.openFile('one', 'read');
			const two = await root.openFile('two', 'read');
			try {
				const metadata = await one.stat();
				expect(metadata.identity).toMatch(/^[0-9a-f]{48}$/);
				expect(Buffer.from(metadata.identity, 'hex').readBigUInt64LE(8)).toBe((await stat(join(path, 'one'), { bigint: true })).ino);
				expect((await two.stat()).identity).toBe(metadata.identity);
				expect(metadata.links).toBe(2);
				expect((await two.stat()).links).toBe(2);
			} finally {
				await one.close();
				await two.close();
			}
		} finally {
			await root.close();
			await rm(path, { recursive: true, force: true });
		}
	});

	test.each(['junction', 'dir', 'file'] as const)('refuses %s children without touching their targets', async type => {
		const path = await mkdtemp(join(tmpdir(), 'lish-handles-'));
		const outside = await mkdtemp(join(tmpdir(), 'lish-outside-'));
		await writeFile(join(outside, 'valuable'), 'unchanged');
		const root = await openWindowsDatasetDirectory(path);
		try {
			await symlink(type === 'file' ? join(outside, 'valuable') : outside, join(path, 'redirect'), type);
			expect(await rejection(root.openDirectory('redirect'))).toMatchObject({ code: 'LISH_UNSAFE_PATH' });
			expect(await rejection(root.openFile('redirect', 'write'))).toMatchObject({ code: 'LISH_UNSAFE_PATH' });
			expect(await rejection(root.removeFile('redirect', 'unused'))).toMatchObject({ code: 'LISH_UNSAFE_PATH' });
			expect(await rejection(root.removeDirectory('redirect', 'unused'))).toMatchObject({ code: 'LISH_UNSAFE_PATH' });
			expect((await lstat(join(path, 'redirect'))).isSymbolicLink()).toBe(true);
			expect(await readFile(join(outside, 'valuable'), 'utf8')).toBe('unchanged');
		} finally {
			await root.close();
			await rm(path, { recursive: true, force: true });
			await rm(outside, { recursive: true, force: true });
		}
	});

	test('resolves an explicitly selected root junction once', async () => {
		const path = await mkdtemp(join(tmpdir(), 'lish-handles-'));
		const outside = await mkdtemp(join(tmpdir(), 'lish-selected-'));
		await symlink(outside, join(path, 'selected'), 'junction');
		try {
			const root = await openWindowsDatasetDirectory(join(path, 'selected'));
			try {
				const file = await root.openFile('part', 'create');
				await file.write(Buffer.from('selected root'), 0);
				await file.close();
			} finally {
				await root.close();
			}
			expect(await readFile(join(outside, 'part'), 'utf8')).toBe('selected root');
		} finally {
			await rm(path, { recursive: true, force: true });
			await rm(outside, { recursive: true, force: true });
		}
	});

	test('rejects traversal, streams and Windows device names in every child operation', async () => {
		const path = await mkdtemp(join(tmpdir(), 'lish-handles-'));
		const root = await openWindowsDatasetDirectory(path);
		try {
			for (const name of ['', '.', '..', '../outside', 'child\\outside', 'part:stream', 'NUL', 'COM1.log', 'part.', 'part ', 'x\0y']) {
				for (const operation of [() => root.openDirectory(name), () => root.createDirectory(name), () => root.openFile(name, 'read'), () => root.openFile(name, 'write'), () => root.openFile(name, 'create'), () => root.removeFile(name, 'unused'), () => root.removeDirectory(name, 'unused')]) {
					expect(await rejection(operation())).toMatchObject({ code: 'LISH_UNSAFE_PATH' });
				}
			}
		} finally {
			await root.close();
			await rm(path, { recursive: true, force: true });
		}
	});

	test('opens a drive root as its root directory, not as the volume device', async () => {
		const root = await openWindowsDatasetDirectory(parse(tmpdir()).root);
		try {
			expect((await root.stat()).kind).toBe('directory');
		} finally {
			await root.close();
		}
	});

	// exFAT rejects the extended information classes with error 87 and gives its root directory a
	// zero file id: the fallback path on a real volume. Creating one needs an elevated shell.
	test.skipIf(!isElevated())(
		'reads identities on exFAT through the fallback, accepting a zero id only for the root',
		async () => {
			const work = await mkdtemp(join(tmpdir(), 'lish-exfat-'));
			const letter = freeDriveLetter();
			const image = join(work, 'exfat.vhdx');
			const diskpart = async (lines: string[]): Promise<void> => {
				const script = join(work, 'diskpart.txt');
				await writeFile(script, lines.join('\r\n'));
				const child = Bun.spawn(['diskpart', '/s', script], { stdout: 'pipe', stderr: 'pipe' });
				const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
				if (code !== 0) throw new Error(output);
			};
			try {
				// The image exists from here on even when a later step fails, so cleanup always detaches it.
				await diskpart([`create vdisk file="${image}" maximum=64 type=expandable`, `select vdisk file="${image}"`, 'attach vdisk', 'create partition primary', 'format fs=exfat quick', `assign letter=${letter}`]);
				const volume = `${letter}:\\`;
				await mkdir(join(volume, 'sub'));
				await writeFile(join(volume, 'a.bin'), 'a');
				await writeFile(join(volume, 'sub', 'b.bin'), 'b');
				const root = await openWindowsDatasetDirectory(volume);
				try {
					expect((await root.stat()).kind).toBe('directory');
					const a = await root.openFile('a.bin', 'read');
					const sub = await root.openDirectory('sub');
					try {
						const b = await sub.openFile('b.bin', 'read');
						try {
							const ids = [(await a.stat()).identity, (await sub.stat()).identity, (await b.stat()).identity];
							for (const id of ids) expect(id.slice(16)).not.toMatch(/^0+$/);
							expect(new Set(ids).size).toBe(3);
						} finally {
							await b.close();
						}
					} finally {
						await sub.close();
						await a.close();
					}
				} finally {
					await root.close();
				}
			} finally {
				// Cleanup failures are reported but never replace the error that ended the test.
				if (existsSync(image)) await diskpart([`select vdisk file="${image}"`, 'detach vdisk']).catch(error => console.error(`exFAT test image not detached: ${error}`));
				await rm(work, { recursive: true, force: true }).catch(error => console.error(`exFAT test directory not removed: ${error}`));
			}
		},
		60_000
	);

	// A fresh process, so no worker another test left open on the same volume skews the count.
	test('ends the volume worker once every handle is closed and nobody keeps it, and after a failed open', async () => {
		const path = await mkdtemp(join(tmpdir(), 'lish-worker-life-'));
		const source = `
			import { join } from 'node:path';
			import { keepWindowsDatasetWorker, openWindowsDatasetDirectory, windowsDatasetWorkerCount } from './src/lish/safe-dataset-files-windows.ts';
			const path = ${JSON.stringify(path)};
			const counts = [];
			const root = await openWindowsDatasetDirectory(path);
			let file;
			try {
				file = await root.openFile('part', 'create');
				await root.close();
				counts.push(windowsDatasetWorkerCount());
				await file.close();
				counts.push(windowsDatasetWorkerCount());
				await openWindowsDatasetDirectory(join(path, 'missing')).then(() => counts.push('opened'), error => counts.push(error.code));
				counts.push(windowsDatasetWorkerCount());
				const release = await keepWindowsDatasetWorker(path);
				await (await openWindowsDatasetDirectory(path)).close();
				counts.push(windowsDatasetWorkerCount());
				release();
				counts.push(windowsDatasetWorkerCount());
			} finally {
				await file?.close();
				await root.close();
			}
			console.log(JSON.stringify(counts));
		`;
		const child = Bun.spawn([process.execPath, '--eval', source], { cwd: join(import.meta.dir, '../../..'), stdout: 'pipe', stderr: 'pipe' });
		const timer = setTimeout(() => child.kill(), 20_000);
		try {
			const [code, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
			if (code !== 0) throw new Error(error);
			expect(JSON.parse(output.trim())).toEqual([1, 0, 'ENOENT', 0, 1, 0]);
		} finally {
			clearTimeout(timer);
			if (child.exitCode === null) {
				child.kill();
				await child.exited;
			}
			await rm(path, { recursive: true, force: true });
		}
	}, 30_000);
});

describe('Windows dataset volume key', () => {
	test.each([
		['C:\\data\\file', 'c:'],
		['c:', 'c:'],
		['\\\\?\\C:\\data', 'c:'],
		['\\\\Server\\Share\\data', '\\\\server\\share'],
		['\\\\?\\UNC\\Server\\Share\\data', '\\\\server\\share'],
		['\\\\?\\UNC\\Other\\Share\\data', '\\\\other\\share'],
		['//server/share/data', '\\\\server\\share'],
		['\\\\?\\Volume{0f1e2d3c-0000-0000-0000-000000000000}\\data', 'volume{0f1e2d3c-0000-0000-0000-000000000000}'],
	])('%s is on %s', (path, volume) => {
		expect(windowsVolumeKey(path)).toBe(volume);
	});
});
