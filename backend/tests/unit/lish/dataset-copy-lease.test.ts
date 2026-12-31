import { expect, test } from 'bun:test';
import { existsSync, statSync } from 'node:fs';
import { link, mkdtemp, mkdir, readFile, rm, stat, writeFile, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { moveDatasetData } from '../../../src/lish/dataset-transfer.ts';
import type { ILISH } from '@shared';
import { openDataset } from '../../../src/lish/safe-dataset-files.ts';

const crossFilesystem = process.platform === 'linux' && existsSync('/dev/shm') && statSync(tmpdir()).dev !== statSync('/dev/shm').dev;

test.skipIf(process.platform === 'win32')('a file with a second name is moved as a copy, also while a program has it open for writing through that name', async () => {
	const base = await mkdtemp(join(tmpdir(), 'lish-second-name-'));
	const source = join(base, 'source');
	await mkdir(source);
	await writeFile(join(source, 'data.bin'), 'abcd');
	const second = join(base, 'second.bin');
	await link(join(source, 'data.bin'), second);
	const manifest: ILISH = { id: 'second-name', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', files: [{ path: 'data.bin', size: 4, checksums: [new Bun.CryptoHasher('sha256').update('abcd').digest('hex')] }] };
	const move = () =>
		moveDatasetData(
			manifest,
			{ kind: 'derived', base, component: 'source' },
			{ kind: 'derived', base, component: 'target' },
			() => {},
			() => {}
		);
	try {
		const writer = await open(second, 'r+');
		try {
			expect((await move()).cleanupWarnings).toEqual([]);
			await writer.write(Buffer.from('LATE'), 0, 4, 4);
		} finally {
			await writer.close();
		}
		await expect(stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
		for (const [path, content] of [
			[second, 'abcdLATE'],
			[join(base, 'target', 'data.bin'), 'abcd'],
		] as const) {
			expect(await readFile(path, 'utf8')).toBe(content);
			expect((await stat(path)).nlink).toBe(1);
		}
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

for (const writerOpen of ['never', 'for a moment', 'all the time'] as const)
	test.skipIf(!crossFilesystem)(`cross-filesystem move with a writer open ${writerOpen}`, async () => {
		const base = await mkdtemp(join(tmpdir(), 'lish-copy-lease-'));
		let targetBase: string | undefined;
		const source = join(base, 'source');
		await mkdir(source);
		await writeFile(join(source, 'data.bin'), 'abcd');
		let writer: Awaited<ReturnType<typeof open>> | undefined;
		try {
			targetBase = await mkdtemp('/dev/shm/lish-copy-lease-');
			expect((await stat(base)).dev).not.toBe((await stat(targetBase)).dev);
			const manifest: ILISH = { id: 'cross-filesystem', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', files: [{ path: 'data.bin', size: 4, checksums: [new Bun.CryptoHasher('sha256').update('abcd').digest('hex')] }] };
			if (writerOpen !== 'never') writer = await open(join(source, 'data.bin'), 'r+');
			let committed = false;
			const moved = moveDatasetData(
				manifest,
				{ kind: 'derived', base, component: 'source' },
				{ kind: 'derived', base: targetBase, component: 'target' },
				() => {
					committed = true;
				},
				() => {}
			);
			if (writerOpen === 'for a moment') setTimeout(() => void writer!.close(), 100);
			if (writerOpen === 'all the time') {
				await expect(moved).rejects.toMatchObject({ code: 'FS_BUSY' });
				expect(committed).toBe(false);
				await writer!.write(Buffer.from('NEW'), 0, 3, 4);
				expect(await readFile(join(source, 'data.bin'), 'utf8')).toBe('abcdNEW');
				await expect(stat(join(targetBase, 'target'))).rejects.toMatchObject({ code: 'ENOENT' });
			} else {
				expect((await moved).cleanupWarnings).toEqual([]);
				expect(committed).toBe(true);
				expect(await readFile(join(targetBase, 'target/data.bin'), 'utf8')).toBe('abcd');
				await expect(stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
			}
		} finally {
			await writer?.close();
			await rm(base, { recursive: true, force: true });
			if (targetBase) await rm(targetBase, { recursive: true, force: true });
		}
	});

test.skipIf(process.platform !== 'darwin')('macOS copy preflight checks identity without promising an exclusive lease', async () => {
	const root = await mkdtemp(join(tmpdir(), 'lish-mac-lease-'));
	await writeFile(join(root, 'data.bin'), 'keep');
	const dataset = await openDataset(root);
	try {
		const info = await dataset.statFile('data.bin');
		await dataset.checkFileForCopyMove('data.bin', info!.identity);
		await expect(dataset.checkFileForCopyMove('data.bin', 'different-identity')).rejects.toMatchObject({ code: 'LISH_UNSAFE_PATH' });
		expect(await readFile(join(root, 'data.bin'), 'utf8')).toBe('keep');
	} finally {
		await dataset.close();
		await rm(root, { recursive: true, force: true });
	}
});
