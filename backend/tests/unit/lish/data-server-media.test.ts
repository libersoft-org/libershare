import { afterAll, expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, access, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Downloader } from '../../../src/protocol/downloader.ts';
import { MockNetwork } from '../helpers/mock-network.ts';
import { type ChunkID, type LISHid } from '@shared';

const hash = (text: string): ChunkID => new Bun.CryptoHasher('sha256').update(text).digest('hex') as ChunkID;
const exists = (path: string): Promise<boolean> =>
	access(path).then(
		() => true,
		() => false
	);
const ID = 'media-data-lish' as LISHid;
const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => {
	for (const cleanup of cleanups) await cleanup();
});

/** Two files of two 4-byte chunks each; the content `shar` is in both. The first file is on disk and stored. */
async function dataset() {
	const base = await mkdtemp(join(tmpdir(), 'lish-media-data-'));
	const db = openDatabase(base);
	const data = new DataServer(db);
	const dir = join(base, 'data');
	await mkdir(dir);
	await writeFile(join(dir, 'one.bin'), 'abcdshar');
	const lish = {
		id: ID,
		name: 'media',
		created: '2026-01-01',
		chunkSize: 4,
		checksumAlgo: 'sha256' as const,
		directory: dir,
		files: [
			{ path: 'one.bin', size: 8, checksums: [hash('abcd'), hash('shar')] },
			{ path: 'two.bin', size: 8, checksums: [hash('shar'), hash('wxyz')] },
		],
	};
	data.addDataset(lish, { kind: 'explicit', path: dir });
	data.setFilesPrepared(ID, false, 1);
	data.markChunkDownloaded(ID, hash('abcd'));
	data.markChunkDownloaded(ID, hash('shar'));
	cleanups.push(async () => {
		db.close();
		await rm(base, { recursive: true, force: true });
	});
	return { data, dir, lish };
}

test('reads only the asked part of a chunk, cut to what the chunk holds', async () => {
	const t = await dataset();
	const reader = t.data.createChunkReader();
	try {
		const text = async (range?: { from: number; length: number }): Promise<string> => new TextDecoder().decode((await reader.getChunk(ID, hash('shar'), range)) as Uint8Array);
		expect(await text()).toBe('shar');
		expect(await text({ from: 1, length: 2 })).toBe('ha');
		expect(await text({ from: 3, length: 100 })).toBe('r');
		expect(await text({ from: 9, length: 1 })).toBe('');
	} finally {
		await reader.close();
	}
});

test('tells listeners about a chunk only once it is recorded as stored', async () => {
	const t = await dataset();
	const seen: boolean[] = [];
	const remove = t.data.onChunkStored((lishID, chunkID) => seen.push(lishID === ID && t.data.isChunkDownloaded(lishID, chunkID)));
	t.data.markChunkDownloaded(ID, hash('abcd'));
	remove();
	t.data.markChunkDownloaded(ID, hash('abcd'));
	expect(seen).toEqual([true]);
});

test('a file prepared later gets the content other files hold by a local copy', async () => {
	const t = await dataset();
	// Nothing of the second file exists; the shared content was written to the first one only.
	expect(await exists(join(t.dir, 'two.bin'))).toBe(false);
	expect(t.data.getMissingChunks(ID, true)).toEqual([]);
	const downloader = new Downloader({ kind: 'explicit', path: t.dir }, new MockNetwork() as never, t.data, 'net-001');
	await downloader.initFromManifest(t.data.get(ID)!);
	try {
		await downloader.prepareFile(1);
		expect(t.data.getUnpreparedFiles(ID)).toEqual([]);
		expect((await readFile(join(t.dir, 'two.bin'))).subarray(0, 4).toString()).toBe('shar');
		// Only the chunk nobody has yet is left to fetch.
		expect(t.data.getMissingChunks(ID, true)).toEqual([{ fileIndex: 1, chunkIndex: 1, chunkID: hash('wxyz') }]);
		// Asked again, it changes nothing.
		await downloader.prepareFile(1);
		expect(t.data.getMissingChunks(ID, true)).toHaveLength(1);
	} finally {
		await downloader.destroy();
	}
});

test('a failed file allocation can be retried without losing shared content', async () => {
	const t = await dataset();
	const path = join(t.dir, 'two.bin');
	const downloader = new Downloader({ kind: 'explicit', path: t.dir }, new MockNetwork() as never, t.data, 'net-001');
	await downloader.initFromManifest(t.data.get(ID)!);
	try {
		await mkdir(path);
		await expect(downloader.prepareFile(1)).rejects.toThrow();
		expect(t.data.getUnpreparedFiles(ID)).toEqual([1]);
		await rmdir(path);
		await downloader.prepareFile(1);
		expect((await readFile(path)).subarray(0, 4).toString()).toBe('shar');
	} finally {
		await downloader.destroy();
	}
});

test('a restarted full download fills shared slots of files a stream left out', async () => {
	const t = await dataset();
	t.data.setFilesPrepared(ID, true);
	const downloader = new Downloader({ kind: 'explicit', path: t.dir }, new MockNetwork() as never, t.data, 'net-001');
	await downloader.initFromManifest(t.data.get(ID)!);
	const running = downloader.download().catch(() => {});
	try {
		for (let i = 0; i < 200 && downloader.isAllocating(); i++) await Bun.sleep(10);
		expect((await readFile(join(t.dir, 'two.bin'))).subarray(0, 4).toString()).toBe('shar');
		expect(t.data.getMissingChunks(ID)).toEqual([{ fileIndex: 1, chunkIndex: 1, chunkID: hash('wxyz') }]);
	} finally {
		await downloader.destroy();
		await running;
	}
});
