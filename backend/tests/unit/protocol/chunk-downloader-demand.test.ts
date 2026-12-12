import { describe, it, expect, afterEach } from 'bun:test';
import { ChunkDownloader, type ChunkDownloaderDeps } from '../../../src/protocol/chunk-downloader.ts';
import { ChunkDemand } from '../../../src/protocol/chunk-demand.ts';
import { BLOCKED_CHUNK_SECOND_ASK_MS } from '../../../src/protocol/constants.ts';
import { PeerManager } from '../../../src/protocol/peer-manager.ts';
import { PauseController } from '../../../src/protocol/pause-controller.ts';
import { ByteBudget } from '../../../src/protocol/inflight-budget.ts';
import { downloadLimiter } from '../../../src/protocol/speed-limiter.ts';
import { ProgressReporter } from '../../../src/protocol/progress-reporter.ts';
import type { ChunkID, LISHid, IStoredLISH } from '@shared';
import type { MissingChunk } from '../../../src/lish/data-server.ts';

const CHUNK_SIZE = 1024;
const LISH_ID = 'lish-demand-test' as LISHid;

function makeChunks(count: number): { missing: MissingChunk[]; data: Map<ChunkID, Uint8Array> } {
	const missing: MissingChunk[] = [];
	const data = new Map<ChunkID, Uint8Array>();
	for (let i = 0; i < count; i++) {
		const payload = new Uint8Array(CHUNK_SIZE).fill((i + 1) & 0xff);
		new DataView(payload.buffer).setUint32(0, i + 1, true);
		const id = new Bun.CryptoHasher('sha256').update(payload).digest('hex') as ChunkID;
		missing.push({ fileIndex: 0, chunkIndex: i, chunkID: id });
		data.set(id, payload);
	}
	return { missing, data };
}

class FakeDataServer {
	downloaded = new Set<ChunkID>();
	missing: MissingChunk[];
	constructor(missing: MissingChunk[]) {
		this.missing = missing;
	}
	getMissingChunks(_l: LISHid): MissingChunk[] {
		return this.missing.filter(c => !this.downloaded.has(c.chunkID));
	}
	getAllChunkCount(_l: LISHid): number {
		return this.missing.length;
	}
	getAllChunkSlots(_l: LISHid): Array<{ fileIndex: number; chunkIndex: number; checksum: ChunkID }> {
		return this.missing.map(({ fileIndex, chunkIndex, chunkID }) => ({ fileIndex, chunkIndex, checksum: chunkID }));
	}
	isChunkDownloaded(_l: LISHid, c: ChunkID): boolean {
		return this.downloaded.has(c);
	}
	markChunkDownloaded(_l: LISHid, c: ChunkID): void {
		this.downloaded.add(c);
	}
	async writeChunk(_root: unknown, _manifest: unknown, _fileIndex: number): Promise<void> {}
	incrementDownloadedBytes(): void {}
	getFileVerificationProgress(): never[] {
		return [];
	}
}

/** Serves every chunk it knows after a fixed delay and records the order of the requests. */
class RecordingClient {
	requests: ChunkID[] = [];
	private readonly data: Map<ChunkID, Uint8Array>;
	private readonly delayMs: number;
	constructor(data: Map<ChunkID, Uint8Array>, delayMs = 2) {
		this.data = data;
		this.delayMs = delayMs;
	}
	async requestChunk(_l: LISHid, c: ChunkID): Promise<Uint8Array> {
		this.requests.push(c);
		await Bun.sleep(this.delayMs);
		return this.data.get(c)!;
	}
	async close(): Promise<void> {}
	abort(): void {}
}

/** Takes requests and answers none of them until it is let go: a peer that went silent without closing. */
class SilentClient {
	requests: ChunkID[] = [];
	private readonly data: Map<ChunkID, Uint8Array>;
	private readonly released = Promise.withResolvers<void>();
	constructor(data: Map<ChunkID, Uint8Array>) {
		this.data = data;
	}
	async requestChunk(_l: LISHid, c: ChunkID): Promise<Uint8Array> {
		this.requests.push(c);
		await this.released.promise;
		return this.data.get(c)!;
	}
	release(): void {
		this.released.resolve();
	}
	async close(): Promise<void> {}
	abort(): void {}
}

function setup(count: number, demand: ChunkDemand, known = count, makeClient: (data: Map<ChunkID, Uint8Array>) => RecordingClient | SilentClient = data => new RecordingClient(data)) {
	const { missing, data } = makeChunks(count);
	const ds = new FakeDataServer(missing.slice(0, known));
	const pm = new PeerManager();
	const controller = new AbortController();
	const lish = { id: LISH_ID, name: 'test', chunkSize: CHUNK_SIZE, checksumAlgo: 'sha256', files: [{ path: 'f.bin', size: count * CHUNK_SIZE, checksums: [] }] } as unknown as IStoredLISH;
	const deps = {
		lishID: LISH_ID,
		downloadDir: '/tmp/demand-test',
		abortSignal: controller.signal,
		dataServer: ds as never,
		peerManager: pm,
		pauseController: new PauseController(
			() => false,
			() => false
		),
		progressReporter: new ProgressReporter(),
		fileAllocator: {} as never,
		getLish: () => lish,
		isDestroyed: () => controller.signal.aborted,
		isDisabled: () => false,
		inflightBudget: new ByteBudget(() => 64 * 1024 * 1024),
		onSetError: () => {},
		emitAllocProgress: () => {},
		demand,
	} as unknown as ChunkDownloaderDeps;
	const client = makeClient(data);
	pm.tryAdd('peer-demand-0001', client as never, 'DIRECT');
	const index = (id: ChunkID): number => missing.findIndex(c => c.chunkID === id);
	return { missing, ds, client, controller, cd: new ChunkDownloader(deps), index, pm, data };
}

/** Polls until `done()` holds; fails the test instead of hanging when it never does. */
async function until(done: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 400; i++) {
		if (done()) return;
		await Bun.sleep(5);
	}
	throw new Error(`timed out waiting for ${what}`);
}

afterEach(() => downloadLimiter.setLimit(0));

describe('ChunkDownloader with readers waiting', () => {
	it('fetches the chunk a read is blocked on before anything from the queue', async () => {
		const demand = new ChunkDemand();
		const t = setup(20, demand);
		demand.set({}, [t.missing[15]!.chunkID]);
		await t.cd.run();
		expect(t.index(t.client.requests[0]!)).toBe(15);
		expect(t.ds.downloaded.size).toBe(20);
	});

	it('gives the queue its share while read-ahead keeps asking', async () => {
		const demand = new ChunkDemand();
		const t = setup(20, demand);
		// Nothing blocked, ten chunks of read-ahead: the queue (chunks 0–9) must not wait for all of them.
		demand.set(
			{},
			[],
			t.missing.slice(10).map(c => c.chunkID)
		);
		await t.cd.run();
		const firstSix = t.client.requests.slice(0, 6).map(t.index);
		expect(firstSix.some(i => i < 10)).toBe(true);
		expect(firstSix.filter(i => i >= 10).length).toBeGreaterThanOrEqual(3);
		expect(t.ds.downloaded.size).toBe(20);
	});

	it('returns the peer window while a player waits for the next read', async () => {
		const demand = new ChunkDemand();
		demand.streamOnly = true;
		const t = setup(20, demand, 20, data => new SilentClient(data));
		const client = t.client as SilentClient;
		const peer = 'peer-demand-0001';
		const reader = {};
		const run = t.cd.run();
		try {
			await until(() => t.pm.isActive(peer) && PeerManager.activeDownloads(peer) === 0, 'idle player');
			demand.set(reader, [t.missing[5]!.chunkID]);
			await until(() => client.requests.length === 1, 'reader requests a chunk');
			expect(PeerManager.activeDownloads(peer)).toBe(1);
			client.release();
			await until(() => t.ds.downloaded.size === 1 && PeerManager.activeDownloads(peer) === 0, 'buffer filled');
			expect(t.pm.isActive(peer)).toBe(true);
		} finally {
			client.release();
			t.controller.abort();
			await run;
		}
	});

	it('only serves readers when told to, and waits for them instead of ending', async () => {
		const demand = new ChunkDemand();
		demand.streamOnly = true;
		const t = setup(20, demand);
		const reader = {};
		demand.set(reader, [t.missing[5]!.chunkID]);
		const run = t.cd.run();
		await until(() => t.ds.downloaded.has(t.missing[5]!.chunkID), 'the first demanded chunk');
		await Bun.sleep(30);
		expect(t.client.requests.map(t.index)).toEqual([5]);
		demand.set(reader, [t.missing[9]!.chunkID], [t.missing[10]!.chunkID]);
		await until(() => t.ds.downloaded.has(t.missing[10]!.chunkID), 'the second demanded chunk and its read-ahead');
		expect(t.client.requests.map(t.index)).toEqual([5, 9, 10]);
		t.controller.abort();
		await run;
		expect(t.ds.downloaded.size).toBe(3);
	});

	// Seeking under a speed limit: read-ahead taken for the old position stood in the limiter's front
	// lane, and the chunk the read now waits on queued behind all of it (first byte after ~16 s).
	it('lets a chunk a read is blocked on pass read-ahead waiting for a limiter slot', async () => {
		const demand = new ChunkDemand();
		demand.streamOnly = true;
		const t = setup(20, demand);
		downloadLimiter.reset();
		downloadLimiter.setLimit(10); // 10 KB/s: each 1 kB chunk owns the line for 100 ms
		demand.set(
			{},
			[],
			t.missing.slice(10, 18).map(c => c.chunkID)
		);
		const run = t.cd.run();
		await until(() => t.client.requests.length === 1, 'the first read-ahead request');
		await Bun.sleep(20);
		demand.set({}, [t.missing[3]!.chunkID]);
		await until(() => t.client.requests.length >= 2, 'the second request');
		expect(t.index(t.client.requests[1]!)).toBe(3);
		downloadLimiter.setLimit(0);
		t.controller.abort();
		await run;
	});

	// A holder that went silent (its packets dropped, the connection not reset) used to keep a
	// blocked read waiting for the whole request timeout, though another holder sat idle.
	it('asks a second peer for a chunk a read is blocked on when the first does not answer', async () => {
		const demand = new ChunkDemand();
		demand.streamOnly = true;
		const t = setup(20, demand, 20, data => new SilentClient(data));
		const silent = t.client as SilentClient;
		const blocked = t.missing[5]!.chunkID;
		demand.set({}, [blocked]);
		const run = t.cd.run();
		await until(() => silent.requests.includes(blocked), 'the first request');
		const asked = Date.now();
		const second = new RecordingClient(t.data);
		t.pm.tryAdd('peer-demand-0002', second as never, 'DIRECT');
		await Bun.sleep(BLOCKED_CHUNK_SECOND_ASK_MS / 2);
		// Not at once: a slow answer is not a silent peer.
		expect(second.requests).toEqual([]);
		for (let i = 0; i < 200 && !t.ds.downloaded.has(blocked); i++) await Bun.sleep(25);
		expect(t.ds.downloaded.has(blocked)).toBe(true);
		expect(second.requests).toEqual([blocked]);
		expect(Date.now() - asked).toBeGreaterThanOrEqual(BLOCKED_CHUNK_SECOND_ASK_MS - 100);
		silent.release();
		t.controller.abort();
		await run;
	}, 15_000);

	it('takes up the chunks of a file prepared after the run began', async () => {
		const demand = new ChunkDemand();
		demand.streamOnly = true;
		// The run knows the first ten chunks; the rest belong to a file that is not prepared yet.
		const t = setup(20, demand, 10);
		const run = t.cd.run();
		demand.set({}, [t.missing[14]!.chunkID]);
		await Bun.sleep(40);
		expect(t.client.requests).toEqual([]);
		t.ds.missing = t.missing;
		t.cd.refreshWork();
		await until(() => t.ds.downloaded.has(t.missing[14]!.chunkID), 'the chunk of the newly prepared file');
		t.controller.abort();
		await run;
	});

	it('writes a shared chunk to the file added while the first write was in progress', async () => {
		const t = setup(1, new ChunkDemand());
		const written = new Set<number>();
		t.ds.writeChunk = async (_root, _manifest, fileIndex) => {
			if (written.size === 0) {
				t.ds.missing.push({ ...t.missing[0]!, fileIndex: 1 });
				t.cd.refreshWork();
			}
			written.add(fileIndex);
		};
		await t.cd.run();
		expect(t.ds.downloaded.size).toBe(1);
		expect(written).toEqual(new Set([0, 1]));
		expect(t.client.requests).toHaveLength(1);
	});

	it('a worker waiting for a limiter slot with an ordinary chunk gives its place to a reader', async () => {
		const demand = new ChunkDemand();
		const t = setup(20, demand);
		// A registered reader with nothing to wait for yet: something is being played.
		const reader = {};
		demand.set(reader, []);
		downloadLimiter.reset();
		downloadLimiter.setLimit(10); // 10 KB/s: each 1 kB chunk owns the line for 100 ms
		const run = t.cd.run();
		// The first request went out at once; the second worker holds chunk 1 and waits for its slot.
		await until(() => t.client.requests.length === 1, 'the first request');
		await Bun.sleep(20);
		demand.set(reader, [t.missing[18]!.chunkID]);
		await until(() => t.client.requests.length >= 2, 'the second request');
		expect(t.index(t.client.requests[1]!)).toBe(18);
		downloadLimiter.setLimit(0);
		await run;
		// The chunk handed back was fetched after all.
		expect(t.ds.downloaded.size).toBe(20);
	});
});
