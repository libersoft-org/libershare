import { afterEach, beforeEach, expect, it } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { ChunkDownloader, type ChunkDownloaderDeps } from '../../../src/protocol/chunk-downloader.ts';
import { FileAllocator } from '../../../src/protocol/file-allocator.ts';
import { ByteBudget } from '../../../src/protocol/inflight-budget.ts';
import { PauseController } from '../../../src/protocol/pause-controller.ts';
import { PeerManager } from '../../../src/protocol/peer-manager.ts';
import { ProgressReporter } from '../../../src/protocol/progress-reporter.ts';

const CHUNK = 1024;
const ID = 'shared-chunks' as never;
const [A, B, C] = [1, 2, 3].map(byte => Buffer.alloc(CHUNK, byte)) as [Buffer, Buffer, Buffer];
const sha256 = (bytes: Buffer): string => new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
let dir: string;
let db: Database;
let data: DataServer;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'lish-shared-chunks-'));
	db = openDatabase(dir);
	data = new DataServer(db);
});

afterEach(async () => {
	db.close();
	await rm(dir, { recursive: true, force: true });
});

/** Two whole files, of which the second is then lost and allocated again; gives what a download of it asked the peer for. */
async function loseSecond(first: Buffer[], second: Buffer[]): Promise<string[]> {
	const files = [first, second].map((parts, index) => ({ path: `${index}.bin`, size: parts.length * CHUNK, checksums: parts.map(sha256) }));
	data.add({ id: ID, created: '2026-01-01T00:00:00Z', chunkSize: CHUNK, checksumAlgo: 'sha256', directory: dir, files });
	await writeFile(join(dir, '0.bin'), Buffer.concat(first));
	await utimes(join(dir, '0.bin'), 1000, 1000);
	for (const checksum of files.flatMap(file => file.checksums)) data.markChunkDownloaded(ID, checksum as never);
	data.resetChunksOfFiles(ID, [1]);
	const lish = data.get(ID)!;
	const allocator = new FileAllocator(dir);
	await allocator.allocateFiles(lish, [1]);
	const content = new Map([...first, ...second].map(part => [sha256(part), new Uint8Array(part)]));
	const asked: string[] = [];
	const peerManager = new PeerManager();
	const never = (): boolean => false;
	const progressReporter = new ProgressReporter();
	let progress: number[] = [];
	progressReporter.setCallback(({ downloadedChunks, totalChunks }) => (progress = [downloadedChunks, totalChunks]));
	const deps = { lishID: ID, downloadDir: dir, abortSignal: new AbortController().signal, dataServer: data, peerManager, pauseController: new PauseController(never, never), progressReporter, fileAllocator: allocator, inflightBudget: new ByteBudget(() => 1024 * 1024), getLish: () => lish, isDestroyed: never, isDisabled: never, onSetError: () => {}, emitAllocProgress: () => {} } satisfies ChunkDownloaderDeps;
	const peer = { requestChunk: async (_lish: string, chunk: string) => (asked.push(chunk), content.get(chunk)), close: async () => {}, abort: () => {} };
	peerManager.tryAdd('peer', peer as never, 'DIRECT');
	await new ChunkDownloader(deps).run();
	expect(data.getMissingChunks(ID)).toEqual([]);
	expect(progress).toEqual([first.length + second.length, first.length + second.length]);
	// Read from inside: the counts of the files go out once a second only, which this download does not last.
	expect((progressReporter as unknown as { fileChunks: Map<number, number> }).fileChunks.get(1)).toBe(second.length);
	expect(await readFile(join(dir, '1.bin'))).toEqual(Buffer.concat(second));
	return asked;
}

for (const [name, first, second] of [
	['a copy of a whole file', [A], [A]],
	['a file with one chunk of a whole file', [A, B], [C, B]],
	['a file that has a chunk of a whole file twice', [A, B], [B, C, B]],
] as const) {
	it(`downloads ${name} again and leaves the whole file alone`, async () => {
		const asked = await loseSecond([...first], [...second]);
		expect(asked.sort()).toEqual([...new Set(second.map(sha256))].sort());
		expect((await stat(join(dir, '0.bin'))).mtimeMs).toBe(1_000_000);
	});
}

it('takes a chunk for downloaded only when every file that has it is whole', () => {
	const checksums = [sha256(A)];
	data.add({ id: ID, created: '2026-01-01T00:00:00Z', chunkSize: CHUNK, checksumAlgo: 'sha256', directory: dir, files: [0, 1].map(index => ({ path: `${index}.bin`, size: CHUNK, checksums })) });
	expect(data.isChunkDownloaded(ID, checksums[0] as never)).toBe(false);
	data.markChunkDownloaded(ID, checksums[0] as never);
	expect(data.isChunkDownloaded(ID, checksums[0] as never)).toBe(true);
	data.resetChunksOfFiles(ID, [1]);
	expect(data.isChunkDownloaded(ID, checksums[0] as never)).toBe(false);
	expect(data.isChunkDownloaded(ID, 'unlisted' as never)).toBe(false);
});
