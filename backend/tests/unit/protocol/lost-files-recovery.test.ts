import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { truncateSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ErrorCodes, type CodedError } from '@shared';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { SafeDataset } from '../../../src/lish/safe-dataset-files.ts';
import { ChunkDownloader, type ChunkDownloaderDeps } from '../../../src/protocol/chunk-downloader.ts';
import { Downloader } from '../../../src/protocol/downloader.ts';
import { FileAllocator } from '../../../src/protocol/file-allocator.ts';
import { ByteBudget } from '../../../src/protocol/inflight-budget.ts';
import { PauseController } from '../../../src/protocol/pause-controller.ts';
import { PeerManager } from '../../../src/protocol/peer-manager.ts';
import { ProgressReporter } from '../../../src/protocol/progress-reporter.ts';
import { MockNetwork } from '../helpers/mock-network.ts';

const CHUNK = 1024;
const ID = 'lost-files' as never;
const timing = ChunkDownloader as unknown as { FILE_REALLOC_DELAY: number };
const originalDelay = timing.FILE_REALLOC_DELAY;
const parts = [1, 2, 3].map(byte => Buffer.alloc(CHUNK, byte));
const checksums = parts.map(part => new Bun.CryptoHasher('sha256').update(part).digest('hex'));
let base: string;
let dir: string;
let db: Database;
let data: DataServer;

/** Three files of one chunk each; the first two are downloaded, and only the first one is on the disk. */
beforeEach(async () => {
	timing.FILE_REALLOC_DELAY = 1;
	base = await mkdtemp(join(tmpdir(), 'lish-lost-files-'));
	dir = join(base, 'data');
	await mkdir(dir);
	db = openDatabase(base);
	data = new DataServer(db);
	data.add({ id: ID, created: '2026-01-01T00:00:00Z', chunkSize: CHUNK, checksumAlgo: 'sha256', directory: dir, files: checksums.map((checksum, index) => ({ path: `${index}.bin`, size: CHUNK, checksums: [checksum] })) });
	for (const checksum of checksums.slice(0, 2)) data.markChunkDownloaded(ID, checksum as never);
	await writeFile(join(dir, '0.bin'), parts[0]!);
});

afterEach(async () => {
	timing.FILE_REALLOC_DELAY = originalDelay;
	db.close();
	await rm(base, { recursive: true, force: true });
});

const missingFiles = (): number[] => data.getMissingChunks(ID).map(({ fileIndex }) => fileIndex);

/** One run of the chunk downloader with a peer that has everything; gives the errors it ended with. */
async function run(): Promise<string[]> {
	const errors: string[] = [];
	const stopped = (): boolean => errors.length > 0;
	const never = (): boolean => false;
	const peerManager = new PeerManager();
	const content = new Map(checksums.map((checksum, index) => [checksum, new Uint8Array(parts[index]!)]));
	peerManager.tryAdd('peer', { requestChunk: async (_lish: string, chunk: string) => content.get(chunk), close: async () => {}, abort: () => {} } as never, 'DIRECT');
	const deps = { lishID: ID, downloadDir: dir, abortSignal: new AbortController().signal, dataServer: data, peerManager, pauseController: new PauseController(stopped, never), progressReporter: new ProgressReporter(), fileAllocator: new FileAllocator(dir), inflightBudget: new ByteBudget(() => 1024 * 1024), getLish: () => data.get(ID)!, isDestroyed: never, isDisabled: stopped, onSetError: code => void errors.push(code), emitAllocProgress: () => {} } satisfies ChunkDownloaderDeps;
	await new ChunkDownloader(deps).run();
	return errors;
}

it('downloads a lost file again although the recovery could not verify the files before it', async () => {
	const openFile = SafeDataset.prototype.openFile;
	const unreadable = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof openFile>) {
		const file = await openFile.apply(this, args);
		if (args[0] === '0.bin' && args[1] === 'read') file.read = () => Promise.reject(Object.assign(new Error('input/output error'), { code: 'EIO' }));
		return file;
	} as never);
	try {
		expect(await run()).toHaveLength(1);
	} finally {
		unreadable.mockRestore();
	}
	expect(missingFiles()).toEqual([1, 2]);
	expect(await run()).toEqual([]);
	expect(missingFiles()).toEqual([]);
	for (const [index, part] of parts.entries()) expect(await readFile(join(dir, `${index}.bin`))).toEqual(part);
});

it('forgets nothing when the files cannot be allocated at all', async () => {
	const forgotten: number[][] = [];
	const nowhere = new FileAllocator(join(dir, '0.bin', 'data'));
	await expect(nowhere.allocateFiles(data.get(ID)!, [1, 2], undefined, undefined, indexes => void forgotten.push(indexes))).rejects.toThrow();
	expect(forgotten).toEqual([]);
	await new FileAllocator(dir).allocateFiles(data.get(ID)!, [0, 1, 2], undefined, undefined, indexes => void forgotten.push(indexes));
	expect(forgotten).toEqual([[1, 2]]);
});

async function downloaderIn(state: string): Promise<any> {
	const dl: any = new Downloader(dir, new MockNetwork() as never, data, 'net-test');
	await dl.initFromManifest(data.get(ID)!);
	dl.state = state;
	return dl;
}

it('downloads a file again that is lost before a download goes on', async () => {
	data.markChunkDownloaded(ID, checksums[2] as never);
	await writeFile(join(dir, '2.bin'), parts[2]!);
	const dl = await downloaderIn('preparing');
	try {
		await dl.doWork();
		expect(missingFiles()).toEqual([1]);
		expect(dl.state).toBe('downloading');
	} finally {
		await dl.destroy();
	}
}, 10000);

it('asks the peers it has for a file that turns out lost once all chunks are here', async () => {
	await writeFile(join(dir, '2.bin'), Buffer.alloc(CHUNK));
	const dl = await downloaderIn('downloading');
	const requestChunk = async (_lish: string, chunk: string): Promise<Uint8Array> => new Uint8Array(parts[checksums.indexOf(chunk)]!);
	dl.peerManager.tryAdd('peer', { requestChunk, close: async () => {}, abort: () => {} }, 'DIRECT');
	try {
		await dl.doWork();
		expect(dl.state).toBe('downloaded');
	} finally {
		await dl.destroy();
	}
	expect(missingFiles()).toEqual([]);
	for (const [index, part] of parts.entries()) expect(await readFile(join(dir, `${index}.bin`))).toEqual(part);
});

it('ends with the next announcement of a peer when the files could not be looked at once all chunks were here', async () => {
	await writeFile(join(dir, '1.bin'), parts[1]!);
	await writeFile(join(dir, '2.bin'), Buffer.alloc(CHUNK));
	const dl = await downloaderIn('downloading');
	const requestChunk = async (_lish: string, chunk: string): Promise<Uint8Array> => new Uint8Array(parts[checksums.indexOf(chunk)]!);
	dl.connectToPeer = async (peerID: string) => void dl.peerManager.tryAdd(peerID, { requestChunk, close: async () => {}, abort: () => {} }, 'DIRECT');
	await dl.connectToPeer('peer');
	const look = spyOn(dl.fileAllocator, 'findMissingFiles').mockRejectedValueOnce(Object.assign(new Error('input/output error'), { code: 'EIO' }));
	try {
		await expect(dl.doWork()).rejects.toThrow('input/output error');
		await dl.onHaveAnnouncementInternal({ lishID: ID, peerID: 'peer', multiaddrs: [], chunks: 'all' });
		for (const limit = Date.now() + 3000; dl.state !== 'downloaded' && Date.now() < limit;) await Bun.sleep(5);
		expect(dl.state).toBe('downloaded');
	} finally {
		look.mockRestore();
		await dl.destroy();
	}
	expect(missingFiles()).toEqual([]);
}, 10000);

describe('a download that runs and is resumed', () => {
	const retry = Downloader as unknown as { BASE_NO_PEERS_RETRY_MS: number };
	const wait = retry.BASE_NO_PEERS_RETRY_MS;
	let dl: any;
	let ended: Promise<string>;

	/** The last chunk is missing and its only peer has nothing yet. */
	beforeEach(async () => {
		await writeFile(join(dir, '1.bin'), parts[1]!);
		await writeFile(join(dir, '2.bin'), Buffer.alloc(CHUNK));
		dl = await downloaderIn('initialized');
		dl.callForPeers = async () => {};
		ended = dl.download().then(
			() => 'downloaded',
			(error: CodedError) => error.code
		);
		for (const limit = Date.now() + 5000; !dl.downloadReject && Date.now() < limit;) await Bun.sleep(5);
		retry.BASE_NO_PEERS_RETRY_MS = 20;
	}, 10000);

	afterEach(async () => {
		retry.BASE_NO_PEERS_RETRY_MS = wait;
		await dl.destroy();
	});

	/** Pause and resume with a connected peer that has everything, while a look at the files fails `times` with `code`. */
	async function resume(code: string, times: number): Promise<void> {
		dl.disable();
		dl.recheckFiles();
		const requestChunk = async (_lish: string, chunk: string): Promise<Uint8Array> => new Uint8Array(parts[checksums.indexOf(chunk)]!);
		const { findMissingFiles } = dl.fileAllocator;
		dl.fileAllocator.findMissingFiles = async (...args: unknown[]) => {
			if (times-- > 0) throw Object.assign(new Error('look failed'), { code });
			return findMissingFiles.apply(dl.fileAllocator, args);
		};
		await dl.enable();
		dl.peerManager.tryAdd('peer', { requestChunk, close: async () => {}, abort: () => {} }, 'DIRECT');
	}

	it('goes on by itself when the look at its files failed twice', async () => {
		await resume('EIO', 2);
		expect(await Promise.race([ended, Bun.sleep(5000)])).toBe('downloaded');
		for (const [index, part] of parts.entries()) expect(await readFile(join(dir, `${index}.bin`))).toEqual(part);
	});

	for (const [code, told] of [
		['EACCES', ErrorCodes.DIRECTORY_ACCESS_DENIED],
		['EPERM', ErrorCodes.DIRECTORY_ACCESS_DENIED],
		['ENOENT', ErrorCodes.IO_NOT_FOUND],
	] as const)
		it(`ends with ${told} when the look at its files fails with ${code}`, async () => {
			await resume(code, Infinity);
			expect(await Promise.race([ended, Bun.sleep(5000)])).toBe(told);
			expect(dl.getError()).toEqual({ code: told, detail: dir });
		});

	it('reports nothing of a look that fails once the download is paused again', async () => {
		const gate = Promise.withResolvers<void>();
		dl.disable();
		dl.recheckFiles();
		const looking = spyOn(dl.fileAllocator, 'findMissingFiles').mockImplementationOnce(async () => {
			await gate.promise;
			throw Object.assign(new Error('look failed'), { code: 'EACCES' });
		});
		await dl.enable();
		for (const limit = Date.now() + 5000; looking.mock.calls.length === 0 && Date.now() < limit;) await Bun.sleep(5);
		dl.disable();
		gate.resolve();
		await dl.workMutex.waitForUnlock();
		await Bun.sleep(50);
		expect(dl.getError()).toBeNull();
	});
});

it('downloads a file again that is emptied while another one is filled', async () => {
	data.markChunkDownloaded(ID, checksums[2] as never);
	await rm(join(dir, '0.bin'));
	for (const index of [1, 2]) await writeFile(join(dir, `${index}.bin`), parts[index]!);
	const dl = await downloaderIn('preparing');
	const forget = data.resetChunksOfFiles.bind(data);
	const forgetting = spyOn(data, 'resetChunksOfFiles').mockImplementationOnce((...args: Parameters<typeof forget>) => {
		forget(...args);
		truncateSync(join(dir, '2.bin'), 0);
	});
	const requestChunk = async (_lish: string, chunk: string): Promise<Uint8Array> => new Uint8Array(parts[checksums.indexOf(chunk)]!);
	dl.peerManager.tryAdd('peer', { requestChunk, close: async () => {}, abort: () => {} }, 'DIRECT');
	try {
		await dl.doWork();
		expect(dl.state).toBe('downloaded');
		expect(forgetting.mock.calls.map(([, indexes]) => indexes)).toEqual([[0], [2]]);
	} finally {
		forgetting.mockRestore();
		await dl.destroy();
	}
	for (const [index, part] of parts.entries()) expect(await readFile(join(dir, `${index}.bin`))).toEqual(part);
});

for (const damage of ['deleted', 'made longer'] as const)
	it(`asks for each chunk once when a file is ${damage} and the download paused and resumed while it waits for peers`, async () => {
		await writeFile(join(dir, '1.bin'), parts[1]!);
		await writeFile(join(dir, '2.bin'), Buffer.alloc(CHUNK));
		const dl = await downloaderIn('downloading');
		const asked: string[] = [];
		const requestChunk = async (_lish: string, chunk: string): Promise<Uint8Array> => (asked.push(chunk), new Uint8Array(parts[checksums.indexOf(chunk)]!));
		try {
			const running = dl.doWork();
			await Bun.sleep(300);
			if (damage === 'deleted') await rm(join(dir, '1.bin'));
			else await appendFile(join(dir, '1.bin'), 'more');
			dl.disable();
			data.resetFileChunks(ID, 1);
			dl.recheckFiles();
			await dl.enable();
			dl.peerManager.tryAdd('peer', { requestChunk, close: async () => {}, abort: () => {} }, 'DIRECT');
			await running;
			for (const limit = Date.now() + 5000; dl.state !== 'downloaded' && Date.now() < limit;) await Bun.sleep(5);
			expect(dl.state).toBe('downloaded');
		} finally {
			await dl.destroy();
		}
		expect(asked.sort()).toEqual(checksums.slice(1).sort());
		for (const [index, part] of parts.entries()) expect(await readFile(join(dir, `${index}.bin`))).toEqual(part);
	}, 15000);

it('makes the folder of a running download again when it has no data yet', async () => {
	data.resetVerification(ID);
	const dl = await downloaderIn('initialized');
	let asked = 0;
	const requestChunk = async (_lish: string, chunk: string): Promise<Uint8Array> => {
		if (asked++ === 0) await rm(dir, { recursive: true });
		return new Uint8Array(parts[checksums.indexOf(chunk)]!);
	};
	dl.peerManager.tryAdd('peer', { requestChunk, close: async () => {}, abort: () => {} }, 'DIRECT');
	try {
		await dl.download();
	} finally {
		await dl.destroy();
	}
	expect(missingFiles()).toEqual([]);
	for (const [index, part] of parts.entries()) expect(await readFile(join(dir, `${index}.bin`))).toEqual(part);
}, 10000);

for (const phase of ['before', 'after'] as const) {
	it(`keeps the progress and makes no folder when it is gone ${phase} the transfer of the last chunk`, async () => {
		if (phase === 'before') data.markChunkDownloaded(ID, checksums[2] as never);
		const dl = await downloaderIn('downloading');
		if (phase === 'before') await rm(dir, { recursive: true });
		else {
			dl.peerManager.size = () => 1;
			dl.chunkDownloader.run = async () => {
				data.markChunkDownloaded(ID, checksums[2] as never);
				await rm(dir, { recursive: true });
			};
		}
		try {
			await dl.doWork();
			expect(dl.getError()).toEqual({ code: 'IO_NOT_FOUND', detail: dir });
			expect(missingFiles()).toEqual([]);
			expect(await stat(dir).catch(() => null)).toBeNull();
		} finally {
			await dl.destroy();
		}
	});
}

for (const phase of ['before', 'after'] as const) {
	it(`does not take a lost file for downloaded when the download ends right after allocating it ${phase} the transfer`, async () => {
		data.markChunkDownloaded(ID, checksums[2] as never);
		await writeFile(join(dir, '2.bin'), parts[2]!);
		const dl = await downloaderIn('downloading');
		if (phase === 'after') {
			dl.missingChunks = [{ fileIndex: 2, chunkIndex: 0, chunkID: checksums[2] }];
			dl.peerManager.size = () => 1;
			dl.chunkDownloader.run = async () => {};
		}
		let ended: Promise<void> | undefined;
		const { allocateFile } = FileAllocator.prototype;
		const allocating = spyOn(FileAllocator.prototype, 'allocateFile').mockImplementation(async function (this: FileAllocator, ...args: Parameters<typeof allocateFile>) {
			await allocateFile.apply(this, args);
			ended = dl.destroy();
		});
		try {
			await dl.doWork();
			await ended;
			expect(ended).toBeDefined();
			expect(await readFile(join(dir, '1.bin'))).toEqual(Buffer.alloc(CHUNK));
			expect(missingFiles()).toEqual([1]);
		} finally {
			allocating.mockRestore();
			await dl.destroy();
		}
	});
}

for (const [what, moment] of [
	['a file that is lost while the peers are let go', 'close'],
	['a chunk that is found bad while the peers are let go', 'close'],
	['a chunk that is found bad during the last look at the files', 'look'],
] as const) {
	it(`does not end without ${what}`, async () => {
		await writeFile(join(dir, '1.bin'), parts[1]!);
		const dl = await downloaderIn('downloading');
		let harmed = false;
		const harm = async (): Promise<void> => {
			if (harmed) return;
			harmed = true;
			if (what.startsWith('a file')) await rm(join(dir, '1.bin'));
			else data.resetFileChunks(ID, 1);
		};
		dl.peerManager.tryAdd('peer', { requestChunk: async () => new Uint8Array(parts[2]!), close: async () => (moment === 'close' ? harm() : undefined), abort: () => {} }, 'DIRECT');
		const { findMissingFiles } = dl.fileAllocator;
		dl.fileAllocator.findMissingFiles = async (...args: unknown[]) => {
			const missing = await findMissingFiles.apply(dl.fileAllocator, args);
			if (moment === 'look' && dl.peerManager.size() === 0) await harm();
			return missing;
		};
		try {
			await dl.doWork();
			expect(harmed).toBe(true);
			expect(missingFiles()).toEqual([1]);
			// The retry, without the wait for it.
			dl.lastExhaustedTime = 0;
			await dl.doWork();
			expect(dl.state).toBe('downloading');
		} finally {
			await dl.destroy();
		}
	}, 10000);
}
