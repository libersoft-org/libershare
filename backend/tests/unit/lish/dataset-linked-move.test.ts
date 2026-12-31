import { expect, spyOn, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { moveDatasetData } from '../../../src/lish/dataset-transfer.ts';
import { SafeDataset } from '../../../src/lish/safe-dataset-files.ts';
import { CodedError, ErrorCodes, type ILISH } from '@shared';

test.skipIf(process.platform === 'win32')(
	'an existing writer keeps writing to the destination after the source name is removed',
	async () => {
		const base = await mkdtemp(join(tmpdir(), 'lish-late-writer-'));
		const source = join(base, 'source');
		await mkdir(source);
		const path = join(source, 'data.bin');
		await writeFile(path, 'abcd');
		const identity = (await stat(path, { bigint: true })).ino;
		const code = "import {openSync,writeSync,fsyncSync,closeSync} from 'node:fs'; const fd=openSync(process.argv[1],'r+'); console.log('READY'); for await(const bytes of Bun.stdin.stream()){writeSync(fd,Buffer.from('-LATE'),0,5,4);fsyncSync(fd);closeSync(fd);break;}";
		const writer = Bun.spawn([process.execPath, '--eval', code, path], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
		const reader = writer.stdout.getReader();
		let ready = '';
		while (!ready.includes('\n')) {
			const data = await reader.read();
			if (data.done) throw new Error('Writer exited before opening source');
			ready += new TextDecoder().decode(data.value);
		}
		reader.releaseLock();
		let committed = false,
			wrote = false;
		const remove = SafeDataset.prototype.removeFile;
		const spy = spyOn(SafeDataset.prototype, 'removeFile').mockImplementation(async function (this: SafeDataset, p, id, guard) {
			await remove.call(this, p, id, guard);
			if (committed && p === 'data.bin' && !wrote) {
				wrote = true;
				writer.stdin.write('GO\n');
				writer.stdin.end();
				expect(await writer.exited).toBe(0);
			}
		});
		const manifest: ILISH = { id: 'late-writer', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', files: [{ path: 'data.bin', size: 4, checksums: [new Bun.CryptoHasher('sha256').update('abcd').digest('hex')] }] };
		try {
			const result = await moveDatasetData(
				manifest,
				{ kind: 'derived', base, component: 'source' },
				{ kind: 'derived', base, component: 'target' },
				() => {
					committed = true;
				},
				() => {}
			);
			expect(wrote).toBe(true);
			expect(result.cleanupWarnings).toEqual([]);
			expect(await readFile(join(base, 'target/data.bin'), 'utf8')).toBe('abcd-LATE');
			expect((await stat(join(base, 'target/data.bin'), { bigint: true })).ino).toBe(identity);
			await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
		} finally {
			spy.mockRestore();
			if (writer.exitCode === null) writer.kill();
			await writer.exited;
			await rm(base, { recursive: true, force: true });
		}
	},
	10000
);

for (const collision of [false, true])
	test.skipIf(process.platform === 'win32')(`copy fallback when hardlinks are unavailable, collision=${collision}`, async () => {
		const base = await mkdtemp(join(tmpdir(), 'lish-link-fallback-'));
		const source = join(base, 'source');
		await mkdir(source);
		await writeFile(join(source, 'data.bin'), 'abcd');
		const original = (await stat(join(source, 'data.bin'), { bigint: true })).ino;
		const manifest: ILISH = { id: 'fallback', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', files: [{ path: 'data.bin', size: 4, checksums: [new Bun.CryptoHasher('sha256').update('abcd').digest('hex')] }] };
		const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockImplementation(async () => {
			if (collision) await writeFile(join(base, 'target/data.bin'), 'foreign');
			throw new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED);
		});
		let committed = false;
		try {
			const moving = moveDatasetData(
				manifest,
				{ kind: 'derived', base, component: 'source' },
				{ kind: 'derived', base, component: 'target' },
				() => {
					committed = true;
				},
				() => {}
			);
			if (collision) {
				await expect(moving).rejects.toMatchObject({ code: 'EEXIST' });
				expect(committed).toBe(false);
				expect(await readFile(join(base, 'target/data.bin'), 'utf8')).toBe('foreign');
				expect(await readFile(join(source, 'data.bin'), 'utf8')).toBe('abcd');
			} else {
				expect((await moving).cleanupWarnings).toEqual([]);
				expect(committed).toBe(true);
				expect(await readFile(join(base, 'target/data.bin'), 'utf8')).toBe('abcd');
				expect((await stat(join(base, 'target/data.bin'), { bigint: true })).ino).not.toBe(original);
				await expect(stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
			}
		} finally {
			linking.mockRestore();
			await rm(base, { recursive: true, force: true });
		}
	});

for (const fails of [false, true])
	test.skipIf(process.platform === 'win32')(`a copy made as another item uses the file ${fails ? 'in the destination of a move that fails' : 'in the source'} keeps its permissions`, async () => {
		const base = await mkdtemp(join(tmpdir(), 'lish-linked-rights-'));
		const [source, target] = [join(base, 'source'), join(base, 'target')];
		await mkdir(source);
		const paths = ['own.sh', 'shared.sh'];
		for (const path of paths) {
			await writeFile(join(source, path), 'abcd');
			await chmod(join(source, path), 0o754);
		}
		const original = (await stat(join(source, 'shared.sh'))).ino;
		const checksums = [new Bun.CryptoHasher('sha256').update('abcd').digest('hex')];
		const manifest: ILISH = { id: 'rights', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', files: paths.map(path => ({ path, size: 4, checksums })) };
		const usedIn = fails ? target : source;
		const isUsedIn = (directory: string) => (entry: string) => directory === usedIn && (entry === 'shared.sh' || entry === '');
		let checks = 0;
		try {
			const moving = moveDatasetData(
				manifest,
				{ kind: 'derived', base, component: 'source' },
				{ kind: 'derived', base, component: 'target' },
				() => {},
				() => {},
				'manifest',
				() => {
					// Asked at the beginning, and again once everything is in the destination.
					if (fails && ++checks === 2) throw new Error('replaced');
				},
				async directory => ({ isUsed: isUsedIn(directory), unread: async () => {}, end: () => {} }),
				undefined,
				undefined,
				undefined,
				async directory => isUsedIn(directory)
			);
			if (fails) await expect(moving).rejects.toThrow('replaced');
			else await moving;
			const [here, there] = await Promise.all([source, target].map(directory => stat(join(directory, 'shared.sh'))));
			// The other item keeps the file it had, and the moved one gets the copy.
			expect([here!.ino === original, there!.ino === original]).toEqual([!fails, fails]);
			expect([here!.mode & 0o777, there!.mode & 0o777]).toEqual([0o754, 0o754]);
			expect((await stat(join(fails ? source : target, 'own.sh'))).mode & 0o777).toBe(0o754);
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	});

for (const stopped of [false, true])
	test.skipIf(process.platform === 'win32')(`the copy made for another item reports its progress${stopped ? ' and ends when the data are deleted' : ''}`, async () => {
		const base = await mkdtemp(join(tmpdir(), 'lish-linked-shared-'));
		const path = join(base, 'source', 'data.bin');
		await mkdir(join(base, 'source'));
		await writeFile(path, 'abcdefgh');
		const checksums = ['abcd', 'efgh'].map(part => new Bun.CryptoHasher('sha256').update(part).digest('hex'));
		const manifest: ILISH = { id: 'shared', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', files: [{ path: 'data.bin', size: 8, checksums }] };
		let committed = false;
		const copied: (number | undefined)[] = [];
		try {
			const moving = moveDatasetData(
				manifest,
				{ kind: 'derived', base, component: 'source' },
				{ kind: 'derived', base, component: 'target' },
				() => {
					committed = true;
				},
				event => {
					if (event.type === 'chunk') copied.push(event.fileBytes);
				},
				'manifest',
				undefined,
				async directory => ({ isUsed: entry => directory === join(base, 'source') && (entry === 'data.bin' || entry === ''), unread: async () => {}, end: () => {} }),
				() => !stopped || copied.length === 0
			);
			if (stopped) await expect(moving).rejects.toMatchObject({ code: ErrorCodes.INTERNAL_ERROR });
			else await moving;
			expect(copied).toEqual(stopped ? [4] : [4, 8]);
			expect(committed).toBe(!stopped);
			expect(await readFile(path, 'utf8')).toBe('abcdefgh');
			expect((await stat(path)).nlink).toBe(1);
			if (stopped) await expect(stat(join(base, 'target'))).rejects.toMatchObject({ code: 'ENOENT' });
			else expect(await readFile(join(base, 'target/data.bin'), 'utf8')).toBe('abcdefgh');
		} finally {
			await rm(base, { recursive: true, force: true });
		}
	});
