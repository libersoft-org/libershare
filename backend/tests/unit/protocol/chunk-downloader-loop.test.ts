import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Settings, useNetworkSettings, type SettingsData } from '../../../src/settings.ts';
import { ChunkDownloader, type ChunkDownloaderDeps } from '../../../src/protocol/chunk-downloader.ts';
import { PeerManager } from '../../../src/protocol/peer-manager.ts';
import { PauseController } from '../../../src/protocol/pause-controller.ts';
import { ByteBudget } from '../../../src/protocol/inflight-budget.ts';
import { downloadLimiter } from '../../../src/protocol/speed-limiter.ts';
import { ProgressReporter } from '../../../src/protocol/progress-reporter.ts';
import { CodedError, ErrorCodes, type ErrorCode, type ChunkID, type LISHid, type IStoredLISH } from '@shared';
import type { MissingChunk } from '../../../src/lish/data-server.ts';
import { LISHClient } from '../../../src/protocol/lish-protocol.ts';
import { AbstractStream, type SendResult } from '@libp2p/utils';
import type { Uint8ArrayList } from 'uint8arraylist';

/**
 * Behavioral tests for the peerLoop inside ChunkDownloader.run() — the queue
 * sharing, partial-seeder handling and peer drop decisions that unit tests on
 * downloadChunk() alone can't reach. Uses the real PeerManager / PauseController /
 * ProgressReporter and a fake DataServer + LISHClient.
 */

const CHUNK_SIZE = 1024;
const LISH_ID = 'lish-peerloop-test' as LISHid;

function sha256hex(data: Uint8Array): string {
	const h = new Bun.CryptoHasher('sha256');
	h.update(data);
	return h.digest('hex');
}

function makeChunks(count: number): { missing: MissingChunk[]; data: Map<ChunkID, Uint8Array> } {
	const missing: MissingChunk[] = [];
	const data = new Map<ChunkID, Uint8Array>();
	for (let i = 0; i < count; i++) {
		const payload = new Uint8Array(CHUNK_SIZE).fill((i + 1) & 0xff);
		new DataView(payload.buffer).setUint32(0, i + 1, true);
		const id = sha256hex(payload) as ChunkID;
		missing.push({ fileIndex: 0, chunkIndex: i, chunkID: id });
		data.set(id, payload);
	}
	return { missing, data };
}

class FakeDataServer {
	downloadedChunks = new Set<ChunkID>();
	isChunkDownloadedCalls = 0;
	writeChunkHook: (() => Promise<void>) | undefined;
	private missing: MissingChunk[];
	constructor(missing: MissingChunk[]) {
		this.missing = missing;
	}
	getMissingChunks(_l: LISHid): MissingChunk[] {
		return this.missing.filter(c => !this.downloadedChunks.has(c.chunkID));
	}
	getAllChunkCount(_l: LISHid): number {
		return this.missing.length;
	}
	getAllChunkSlots(_l: LISHid): Array<{ checksum: string; fileIndex: number; chunkIndex: number }> {
		return [];
	}
	isChunkDownloaded(_l: LISHid, c: ChunkID): boolean {
		this.isChunkDownloadedCalls++;
		return this.downloadedChunks.has(c);
	}
	markChunkDownloaded(_l: LISHid, c: ChunkID): void {
		this.downloadedChunks.add(c);
	}
	/** Every payload that reached the disk boundary, so a test can assert what was written. */
	written: Array<{ chunkIndex: number; data: Uint8Array }> = [];
	async writeChunk(_dir: string, _lish: IStoredLISH, _fi: number, ci: number, data: Uint8Array): Promise<void> {
		this.written.push({ chunkIndex: ci, data: data.slice() });
		await this.writeChunkHook?.();
	}
	incrementDownloadedBytes(_l: LISHid, _n: number): void {}
	getFileVerificationProgress(_l: LISHid): Array<{ filePath: string; verifiedChunks: number }> {
		return [];
	}
}

/** Scripted responses: payload → success, 'nf' → PEER_CHUNK_NOT_FOUND, 'busy' → PEER_BUSY, 'gone' → PEER_UNREACHABLE, 'refuse' → PEER_LISH_NOT_SHARED. */
type Reply = Uint8Array | 'nf' | 'busy' | 'gone' | 'refuse';

class ScriptedClient {
	requests: ChunkID[] = [];
	private replies: Map<ChunkID, Reply>;
	private delayMs: number;
	private delaySuccessOnly: boolean;
	constructor(replies: Map<ChunkID, Reply>, delayMs = 0, delaySuccessOnly = false) {
		this.replies = replies;
		this.delayMs = delayMs;
		this.delaySuccessOnly = delaySuccessOnly;
	}
	setReply(chunkID: ChunkID, reply: Reply): void {
		this.replies.set(chunkID, reply);
	}
	/** Requests on the wire right now, and the most there ever were at once. */
	active = 0;
	maxActive = 0;
	/** Shared with other clients to count requests in flight across peers and downloads. */
	sharedActive: { now: number; max: number } | undefined;
	/** The reply size limit each chunk was requested with. */
	maxBytes = new Map<ChunkID, number | undefined>();
	async requestChunk(_l: LISHid, c: ChunkID, maxChunkBytes?: number): Promise<Uint8Array> {
		this.requests.push(c);
		this.maxBytes.set(c, maxChunkBytes);
		this.maxActive = Math.max(this.maxActive, ++this.active);
		if (this.sharedActive) this.sharedActive.max = Math.max(this.sharedActive.max, ++this.sharedActive.now);
		try {
			return await this.reply(c);
		} finally {
			this.active--;
			if (this.sharedActive) this.sharedActive.now--;
		}
	}
	/** Per-chunk delay that overrides `delayMs`. */
	delayByChunk = new Map<ChunkID, number>();
	private async reply(c: ChunkID): Promise<Uint8Array> {
		const reply = this.replies.get(c) ?? 'nf';
		const delay = this.delayByChunk.get(c) ?? (!this.delaySuccessOnly || reply instanceof Uint8Array ? this.delayMs : 0);
		if (delay > 0) await new Promise(r => setTimeout(r, delay));
		if (reply === 'nf') throw new CodedError(ErrorCodes.PEER_CHUNK_NOT_FOUND, 'not found');
		if (reply === 'busy') throw new CodedError(ErrorCodes.PEER_BUSY, 'busy');
		if (reply === 'gone') throw new CodedError(ErrorCodes.PEER_UNREACHABLE, 'gone');
		if (reply === 'refuse') throw new CodedError(ErrorCodes.PEER_LISH_NOT_SHARED, 'not shared');
		return reply;
	}
	abortCalls = 0;
	/** Holds close() open until it settles; `onClose` runs when close() is entered. */
	closeGate: Promise<void> | undefined;
	onClose: (() => void) | undefined;
	async close(): Promise<void> {
		this.onClose?.();
		await this.closeGate;
	}
	abort(): void {
		this.abortCalls++;
	}
}

/** Holds the first request for a gated chunk until the test opens the gate, then fails it once. */
class GatedClient extends ScriptedClient {
	private gates = new Map<ChunkID, { opened: Promise<void>; open: () => void; used: boolean; failure: ErrorCode }>();
	gate(c: ChunkID, failure: ErrorCode): void {
		let open!: () => void;
		const opened = new Promise<void>(r => (open = r));
		this.gates.set(c, { opened, open, used: false, failure });
	}
	open(c: ChunkID): void {
		this.gates.get(c)!.open();
	}
	override async requestChunk(l: LISHid, c: ChunkID): Promise<Uint8Array> {
		const g = this.gates.get(c);
		if (!g || g.used) return super.requestChunk(l, c);
		g.used = true;
		this.requests.push(c);
		await g.opened;
		throw new CodedError(g.failure, 'gated');
	}
}

function makeDownloader(ds: FakeDataServer, pm: PeerManager, chunkCount: number, lifecycle?: { controller?: AbortController; isDestroyed?: () => boolean; isDisabled?: () => boolean; pauseController?: PauseController; inflightBudget?: ByteBudget; fileSize?: number; onSetError?: (code: string, detail?: string) => void; onPeerConnectionLost?: (peerID: string) => void }): ChunkDownloader {
	const lish = { id: LISH_ID, name: 'test', chunkSize: CHUNK_SIZE, checksumAlgo: 'sha256', files: [{ path: 'f.bin', size: lifecycle?.fileSize ?? chunkCount * CHUNK_SIZE, checksums: [] }] } as unknown as IStoredLISH;
	const controller = lifecycle?.controller ?? new AbortController();
	const pc =
		lifecycle?.pauseController ??
		new PauseController(
			() => false,
			() => false
		);
	const deps = {
		lishID: LISH_ID,
		downloadDir: '/tmp/peerloop-test',
		abortSignal: controller.signal,
		dataServer: ds as never,
		peerManager: pm,
		pauseController: pc,
		progressReporter: new ProgressReporter(),
		fileAllocator: {} as never,
		getLish: () => lish,
		isDestroyed: lifecycle?.isDestroyed ?? (() => false),
		isDisabled: lifecycle?.isDisabled ?? (() => false),
		inflightBudget: lifecycle?.inflightBudget ?? new ByteBudget(() => 64 * 1024 * 1024),
		onSetError: lifecycle?.onSetError ?? (() => {}),
		onPeerConnectionLost: lifecycle?.onPeerConnectionLost,
		emitAllocProgress: () => {},
	} as unknown as ChunkDownloaderDeps;
	return new ChunkDownloader(deps);
}

describe('ChunkDownloader peerLoop — partial seeder behavior', () => {
	it('downloads the available chunk even when 12 not-found chunks sit ahead of it', async () => {
		const { missing, data } = makeChunks(13);
		const availableID = missing[12]!.chunkID;
		const replies = new Map<ChunkID, Reply>([[availableID, data.get(availableID)!]]);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const cd = makeDownloader(ds, pm, 13);
		pm.tryAdd('peer-partial-000', new ScriptedClient(replies) as never, 'DIRECT');

		await cd.run();

		expect(ds.downloadedChunks.has(availableID)).toBe(true);
	}, 15000);

	it('terminates against an empty peer, probing each chunk at most once', async () => {
		const { missing } = makeChunks(13);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const client = new ScriptedClient(new Map());
		const cd = makeDownloader(ds, pm, 13);
		pm.tryAdd('peer-empty-00000', client as never, 'DIRECT');

		await cd.run();

		expect(ds.downloadedChunks.size).toBe(0);
		expect(new Set(client.requests).size).toBe(client.requests.length);
		expect(client.requests.length).toBeLessThanOrEqual(13);
	}, 15000);

	it('does not count a definitive not-found into the transient-skip streak', async () => {
		// 9 busy chunks, then a not-found, then another busy, then the servable one.
		// Without the streak reset the not-found keeps the streak at 9 and the next
		// busy hits 10 — the peer is dropped before the servable chunk is reached.
		const { missing, data } = makeChunks(12);
		const replies = new Map<ChunkID, Reply>();
		for (let i = 0; i < 9; i++) replies.set(missing[i]!.chunkID, 'busy');
		replies.set(missing[9]!.chunkID, 'nf');
		replies.set(missing[10]!.chunkID, 'busy');
		replies.set(missing[11]!.chunkID, data.get(missing[11]!.chunkID)!);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const cd = makeDownloader(ds, pm, 12);
		pm.tryAdd('peer-flaky-00000', new ScriptedClient(replies) as never, 'DIRECT');

		await cd.run();

		expect(ds.downloadedChunks.has(missing[11]!.chunkID)).toBe(true);
	}, 15000);

	it('a peer waits for in-flight chunks instead of exiting while another peer holds the last one', async () => {
		// Peer A (spawned first, slow) claims the only chunk and answers not-found after
		// 300ms. Peer B — the only peer that HAS the chunk — sees an empty queue while
		// A holds it. Without in-flight tracking B exits, the requeued chunk is orphaned
		// and the run ends incomplete; with it B re-scans and downloads the chunk.
		const { missing, data } = makeChunks(1);
		const onlyID = missing[0]!.chunkID;
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const slowEmpty = new ScriptedClient(new Map(), 300);
		const hasIt = new ScriptedClient(new Map<ChunkID, Reply>([[onlyID, data.get(onlyID)!]]));
		const cd = makeDownloader(ds, pm, 1);
		pm.tryAdd('peer-slow-empty0', slowEmpty as never, 'DIRECT');
		pm.tryAdd('peer-has-chunk00', hasIt as never, 'DIRECT');

		await cd.run();

		expect(ds.downloadedChunks.has(onlyID)).toBe(true);
	}, 15000);

	it('does not repeatedly rotate an unchanged not-found queue while another chunk is in flight', async () => {
		// The empty peer quickly learns that it cannot serve every chunk except the
		// one held by the slow peer. Once it reaches only known-not-found entries it
		// must wait for that request to settle without rescanning the whole queue on
		// every 150ms poll.
		const chunkCount = 1500;
		const { missing, data } = makeChunks(chunkCount);
		const slowChunkID = missing[1]!.chunkID;
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const empty = new ScriptedClient(new Map());
		const slowHasOne = new ScriptedClient(new Map<ChunkID, Reply>([[slowChunkID, data.get(slowChunkID)!]]), 3000, true);
		const cd = makeDownloader(ds, pm, chunkCount);
		pm.tryAdd('peer-empty-fast0', empty as never, 'DIRECT');
		pm.tryAdd('peer-slow-has01', slowHasOne as never, 'DIRECT');

		const runPromise = cd.run();
		const readyDeadline = Date.now() + 2000;
		while ((!slowHasOne.requests.includes(slowChunkID) || empty.requests.length < chunkCount - 1) && Date.now() < readyDeadline) {
			await new Promise(r => setTimeout(r, 10));
		}
		expect(slowHasOne.requests.includes(slowChunkID)).toBe(true);
		expect(empty.requests.length).toBeGreaterThanOrEqual(chunkCount - 1);

		const checksBeforeSteadyWait = ds.isChunkDownloadedCalls;
		await new Promise(r => setTimeout(r, 600));
		const checksDuringSteadyWait = ds.isChunkDownloadedCalls - checksBeforeSteadyWait;
		// Counter polling performs no queue scan. The old loop added roughly one
		// complete-manifest scan every 150ms during this stable interval.
		expect(checksDuringSteadyWait).toBeLessThan(100);

		await runPromise;

		expect(ds.downloadedChunks.has(slowChunkID)).toBe(true);
	}, 15000);

	it('rejects a wrong-length chunk before hashing and completes from a healthy peer', async () => {
		// The bad peer serves a truncated payload for the only chunk. The length check
		// (not the hash) must reject it, the chunk is requeued and the healthy peer
		// finishes the download.
		const { missing, data } = makeChunks(1);
		const onlyID = missing[0]!.chunkID;
		const truncated = data.get(onlyID)!.subarray(0, CHUNK_SIZE / 2);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const bad = new ScriptedClient(new Map<ChunkID, Reply>([[onlyID, truncated]]));
		const good = new ScriptedClient(new Map<ChunkID, Reply>([[onlyID, data.get(onlyID)!]]), 100);
		const cd = makeDownloader(ds, pm, 1);
		pm.tryAdd('peer-bad-length0', bad as never, 'DIRECT');
		pm.tryAdd('peer-good-00000', good as never, 'DIRECT');

		const logs: string[] = [];
		const origLog = console.log;
		console.log = (...args: unknown[]) => logs.push(args.join(' '));
		try {
			await cd.run();
		} finally {
			console.log = origLog;
		}

		expect(ds.downloadedChunks.has(onlyID)).toBe(true);
		expect(logs.some(l => l.includes('Rejected chunk') && l.includes('wrong length'))).toBe(true);
	}, 15000);

	it('rejects a chunk of the right length with one flipped bit — only the hash can catch it', async () => {
		// Same length as the original, so the length check passes: rejecting it proves the
		// hash comparison runs. The corrupt bytes must never reach the disk, and the healthy
		// peer must still supply the original.
		const { missing, data } = makeChunks(1);
		const onlyID = missing[0]!.chunkID;
		const original = data.get(onlyID)!;
		const flipped = original.slice();
		flipped[100]! ^= 0x01;
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const bad = new ScriptedClient(new Map<ChunkID, Reply>([[onlyID, flipped]]));
		const good = new ScriptedClient(new Map<ChunkID, Reply>([[onlyID, original]]), 100);
		const cd = makeDownloader(ds, pm, 1);
		pm.tryAdd('peer-bad-hash000', bad as never, 'DIRECT');
		pm.tryAdd('peer-good-00001', good as never, 'DIRECT');

		const logs: string[] = [];
		const origLog = console.log;
		console.log = (...args: unknown[]) => logs.push(args.join(' '));
		try {
			await cd.run();
		} finally {
			console.log = origLog;
		}

		expect(ds.downloadedChunks.has(onlyID)).toBe(true);
		expect(logs.some(l => l.includes('Rejected chunk') && l.includes('bad hash'))).toBe(true);
		expect(ds.written.length).toBe(1);
		expect(Buffer.from(ds.written[0]!.data).equals(Buffer.from(original))).toBe(true);
	}, 15000);

	it('bans a peer that keeps serving same-length corrupt chunks', async () => {
		const { missing, data } = makeChunks(4);
		const replies = new Map<ChunkID, Reply>();
		for (const c of missing) {
			const corrupt = data.get(c.chunkID)!.slice();
			corrupt[0]! ^= 0xff;
			replies.set(c.chunkID, corrupt);
		}
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const bad = new ScriptedClient(replies);
		const cd = makeDownloader(ds, pm, 4);
		pm.tryAdd('peer-corrupt000', bad as never, 'DIRECT');

		const logs: string[] = [];
		const origLog = console.log;
		console.log = (...args: unknown[]) => logs.push(args.join(' '));
		try {
			await cd.run();
		} finally {
			console.log = origLog;
		}

		expect(ds.downloadedChunks.size).toBe(0);
		expect(ds.written.length).toBe(0);
		expect(logs.some(l => l.includes('banned') && l.includes('bad chunks'))).toBe(true);
		// Pipelined requests can all be on the wire before the third bad reply arrives; none is repeated.
		expect(new Set(bad.requests).size).toBe(bad.requests.length);
	}, 15000);

	it('bans a peer that keeps serving wrong-length chunks', async () => {
		// Every reply from the bad peer is oversized. After MAX_CORRUPT_CHUNKS
		// rejections the peer must be banned instead of being asked forever.
		const { missing, data } = makeChunks(4);
		const replies = new Map<ChunkID, Reply>();
		for (const c of missing) {
			const oversized = new Uint8Array(CHUNK_SIZE + 1);
			oversized.set(data.get(c.chunkID)!);
			replies.set(c.chunkID, oversized);
		}
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const bad = new ScriptedClient(replies);
		const cd = makeDownloader(ds, pm, 4);
		pm.tryAdd('peer-oversize00', bad as never, 'DIRECT');

		const logs: string[] = [];
		const origLog = console.log;
		console.log = (...args: unknown[]) => logs.push(args.join(' '));
		try {
			await cd.run();
		} finally {
			console.log = origLog;
		}

		expect(ds.downloadedChunks.size).toBe(0);
		expect(logs.some(l => l.includes('banned') && l.includes('bad chunks'))).toBe(true);
		// Banned after 3 rejected chunks; pipelined requests already on the wire are not repeated.
		expect(new Set(bad.requests).size).toBe(bad.requests.length);
	}, 15000);

	it('retries a cached miss when a connected peer announces the chunk in a new HAVE', async () => {
		const { missing, data } = makeChunks(2);
		const newlyAvailableID = missing[0]!.chunkID;
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const dynamic = new ScriptedClient(new Map());
		const slowEmpty = new ScriptedClient(new Map(), 600);
		const cd = makeDownloader(ds, pm, 2);
		pm.tryAdd('peer-dynamic-00', dynamic as never, 'DIRECT');
		pm.tryAdd('peer-slow-empty1', slowEmpty as never, 'DIRECT');

		const runPromise = cd.run();
		const waitingDeadline = Date.now() + 2000;
		while ((!dynamic.requests.includes(newlyAvailableID) || slowEmpty.requests.length === 0) && Date.now() < waitingDeadline) await new Promise(r => setTimeout(r, 10));
		expect(dynamic.requests.includes(newlyAvailableID)).toBe(true);
		expect(slowEmpty.requests.length).toBeGreaterThan(0);

		dynamic.setReply(newlyAvailableID, data.get(newlyAvailableID)!);
		cd.notifyPeerHave('peer-dynamic-00', [newlyAvailableID]);

		await runPromise;
		expect(ds.downloadedChunks.has(newlyAvailableID)).toBe(true);
		expect(dynamic.requests.filter(id => id === newlyAvailableID).length).toBe(2);
	}, 15000);

	it('does not commit a chunk after its downloader is destroyed during the file write', async () => {
		const { missing, data } = makeChunks(1);
		const chunkID = missing[0]!.chunkID;
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const controller = new AbortController();
		let destroyed = false;
		let writeStarted!: () => void;
		let releaseWrite!: () => void;
		const writeEntered = new Promise<void>(resolve => {
			writeStarted = resolve;
		});
		const writeBlocked = new Promise<void>(resolve => {
			releaseWrite = resolve;
		});
		ds.writeChunkHook = async () => {
			writeStarted();
			await writeBlocked;
		};
		const cd = makeDownloader(ds, pm, 1, { controller, isDestroyed: () => destroyed });
		pm.tryAdd('peer-write-wait0', new ScriptedClient(new Map([[chunkID, data.get(chunkID)!]])) as never, 'DIRECT');

		const running = cd.run();
		await writeEntered;
		destroyed = true;
		controller.abort();
		let settled = false;
		void running.then(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(settled).toBe(false);

		releaseWrite();
		await running;

		expect(ds.downloadedChunks.has(chunkID)).toBe(false);
	}, 15000);
});

describe('ChunkDownloader peerLoop — stopping a peer', () => {
	it('aborts the stream of a banned peer instead of only half-closing it', async () => {
		const { missing, data } = makeChunks(4);
		const replies = new Map<ChunkID, Reply>();
		for (const c of missing) {
			const corrupt = data.get(c.chunkID)!.slice();
			corrupt[0]! ^= 0xff;
			replies.set(c.chunkID, corrupt);
		}
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const bad = new ScriptedClient(replies);
		const cd = makeDownloader(ds, pm, 4);
		pm.tryAdd('peer-banned-abort', bad as never, 'DIRECT');

		await cd.run();

		expect(pm.isBanned('peer-banned-abort')).toBe(true);
		expect(bad.abortCalls).toBe(1);
	}, 15000);

	it('leaves a new run of the same peer active when the stopped run winds down after it started', async () => {
		const { missing, data } = makeChunks(3);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const cd = makeDownloader(ds, pm, 3);
		const peerID = 'peer-rejoined-000';
		// The first connection has none of the chunks, so the run drops the peer — and stays inside
		// removeAwait while its close is held open.
		const first = new ScriptedClient(new Map());
		let releaseClose!: () => void;
		first.closeGate = new Promise(resolve => (releaseClose = resolve));
		const closing = new Promise<void>(resolve => (first.onClose = resolve));
		pm.tryAdd(peerID, first as never, 'DIRECT');
		const run = cd.run();
		await closing;

		// The peer comes back (a fresh HAVE) before the old run finished; the new connection is slow.
		const replies = new Map<ChunkID, Reply>(missing.map(c => [c.chunkID, data.get(c.chunkID)!]));
		const second = new ScriptedClient(replies, 300);
		expect(pm.tryAdd(peerID, second as never, 'DIRECT')).toBe(true);
		releaseClose();
		await Bun.sleep(50);

		expect(pm.isActive(peerID)).toBe(true);
		await run;
		expect(ds.downloadedChunks.size).toBe(3);
	}, 15000);
});

describe('ChunkDownloader peerLoop — a pause', () => {
	for (const resumed of [false, true])
		for (const failure of [ErrorCodes.PEER_UNREACHABLE, ErrorCodes.LISH_NOT_FOUND])
			it(`blames no peer for ${failure} after a pause closed the streams${resumed ? ', also when the download runs again by then' : ''}`, async () => {
				const { missing, data } = makeChunks(1);
				const ds = new FakeDataServer(missing);
				const pm = new PeerManager();
				const client = new GatedClient(new Map(data));
				// The stream closed under the request fails it as unreachable.
				client.gate(missing[0]!.chunkID, failure);
				pm.tryAdd('peer-paused-0000', client as never, 'DIRECT');
				let disabled = false;
				const pauseController = new PauseController(
					() => disabled,
					() => false
				);
				const lost: string[] = [];
				const logged: string[] = [];
				const log = spyOn(console, 'log').mockImplementation((...parts: unknown[]) => void logged.push(parts.join(' ')));
				try {
					const run = makeDownloader(ds, pm, 1, { isDisabled: () => disabled, pauseController, onPeerConnectionLost: peerID => void lost.push(peerID) }).run();
					while (client.requests.length === 0) await Bun.sleep(5);
					disabled = true;
					pauseController.notifyStateChange();
					pm.closeAll('disable');
					if (resumed) {
						disabled = false;
						pauseController.notifyStateChange();
					}
					client.open(missing[0]!.chunkID);
					await run;
				} finally {
					log.mockRestore();
				}
				expect(logged.filter(line => (resumed ? /connection lost/i : /connection lost|exhausted/i).test(line))).toEqual([]);
				expect(lost).toEqual([]);
				expect(pm.isDropped('peer-paused-0000')).toBe(false);
			}, 15000);

	for (const [during, others] of [
		['a chunk is being written', 0],
		['a chunk is being written and another peer has the last one in flight', 1],
	] as const)
		it(`does not rule a peer out by its answers from before a pause that is over while ${during}`, async () => {
			const { missing, data } = makeChunks(2);
			const [held, lacked] = missing as [MissingChunk, MissingChunk];
			const ds = new FakeDataServer(missing);
			const pm = new PeerManager();
			const client = new ScriptedClient(new Map<ChunkID, Reply>([[held.chunkID, data.get(held.chunkID)!]]));
			client.delayByChunk.set(held.chunkID, 50);
			const other = new GatedClient(new Map());
			pm.tryAdd('peer-paused-0000', client as never, 'DIRECT');
			let disabled = false;
			const pauseController = new PauseController(
				() => disabled,
				() => false
			);
			const writing = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			ds.writeChunkHook = async (): Promise<void> => {
				writing.resolve();
				await gate.promise;
			};
			const run = makeDownloader(ds, pm, 2, { isDisabled: () => disabled, pauseController }).run();
			await writing.promise;
			while (!client.requests.includes(lacked.chunkID)) await Bun.sleep(5);
			await Bun.sleep(20);
			if (others > 0) {
				other.gate(lacked.chunkID, ErrorCodes.PEER_UNREACHABLE);
				pm.tryAdd('peer-other-0000', other as never, 'DIRECT');
				while (other.requests.length === 0) await Bun.sleep(5);
			}
			disabled = true;
			pauseController.notifyStateChange();
			pm.closeAll('disable');
			disabled = false;
			pauseController.notifyStateChange();
			gate.resolve();
			await Bun.sleep(50);
			if (others > 0) other.open(lacked.chunkID);
			await run;
			expect(pm.isDropped('peer-paused-0000')).toBe(false);
			expect(ds.downloadedChunks.has(held.chunkID)).toBe(true);
		}, 15000);

	it('counts no busy answer that arrives after a pause is over', async () => {
		const { missing } = makeChunks(1);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const client = new ScriptedClient(new Map<ChunkID, Reply>([[missing[0]!.chunkID, 'busy']]), 10);
		pm.tryAdd('peer-paused-0000', client as never, 'DIRECT');
		let disabled = false;
		const pauseController = new PauseController(
			() => disabled,
			() => false
		);
		const run = makeDownloader(ds, pm, 1, { isDisabled: () => disabled, pauseController }).run();
		while (client.requests.length < 3) await Bun.sleep(1);
		disabled = true;
		pauseController.notifyStateChange();
		pm.closeAll('disable');
		disabled = false;
		pauseController.notifyStateChange();
		await run;
		expect(client.requests.length).toBeLessThan(10);
		expect(pm.isDropped('peer-paused-0000')).toBe(false);
	}, 15000);
});

describe('ChunkDownloader peerLoop — writes around recovery', () => {
	it('holds a reply that arrives during a recovery write pause until the pause lifts', async () => {
		const { missing, data } = makeChunks(1);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const pc = new PauseController(
			() => false,
			() => false
		);
		const cd = makeDownloader(ds, pm, 1, { pauseController: pc });
		const client = new ScriptedClient(new Map([[missing[0]!.chunkID, data.get(missing[0]!.chunkID)!]]), 100);
		pm.tryAdd('peer-recovery-hold', client as never, 'DIRECT');
		const run = cd.run();
		await Bun.sleep(30);
		// Another peer's recovery takes the pause while this request is on the wire.
		pc.pauseWrites();
		await Bun.sleep(150);
		expect(ds.written.length).toBe(0);
		pc.resumeWrites();
		await run;
		expect(ds.written.length).toBe(1);
	}, 15000);

	it('drops a reply for a chunk that recovery found intact while the reply waited', async () => {
		const { missing, data } = makeChunks(1);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const pc = new PauseController(
			() => false,
			() => false
		);
		const cd = makeDownloader(ds, pm, 1, { pauseController: pc });
		const client = new ScriptedClient(new Map([[missing[0]!.chunkID, data.get(missing[0]!.chunkID)!]]), 100);
		pm.tryAdd('peer-recovery-done', client as never, 'DIRECT');
		const run = cd.run();
		await Bun.sleep(30);
		pc.pauseWrites();
		await Bun.sleep(150);
		// Recovery verified the file from disk and marked the chunk downloaded.
		ds.downloadedChunks.add(missing[0]!.chunkID);
		pc.resumeWrites();
		await run;
		expect(ds.written.length).toBe(0);
	}, 15000);
});

describe('ChunkDownloader peerLoop — chunks in flight', () => {
	it('does not fetch a chunk twice when the queue lists it again while it is in flight', async () => {
		const { missing, data } = makeChunks(2);
		const [x, y] = [missing[0]!, missing[1]!];
		// The queue holds X twice, as after a requeue or a rebuilt queue.
		const ds = new FakeDataServer([x, x, y]);
		const pm = new PeerManager();
		const cd = makeDownloader(ds, pm, 2);
		const replies = new Map<ChunkID, Reply>([
			[x.chunkID, data.get(x.chunkID)!],
			[y.chunkID, data.get(y.chunkID)!],
		]);
		const slow = new ScriptedClient(replies, 300);
		const fast = new ScriptedClient(replies);
		pm.tryAdd('peer-slow-0000000', slow as never, 'DIRECT');
		pm.tryAdd('peer-fast-0000000', fast as never, 'DIRECT');

		await cd.run();

		expect([...slow.requests, ...fast.requests].filter(c => c === x.chunkID).length).toBe(1);
		expect(ds.downloadedChunks.size).toBe(2);
	}, 15000);

	it('does not lose a requeued chunk to a sibling that scans the queue before the claim is released', async () => {
		// Two failures settle a few microtasks apart; one of these offsets lands a sibling's queue scan
		// between a requeue and the release of that chunk's in-flight claim.
		const incomplete: number[] = [];
		for (let offset = 0; offset < 12; offset++) {
			const { missing, data } = makeChunks(2);
			const [x, z] = [missing[0]!, missing[1]!];
			const ds = new FakeDataServer(missing);
			const pm = new PeerManager();
			const cd = makeDownloader(ds, pm, 2);
			const empty = new GatedClient(new Map());
			empty.gate(x.chunkID, ErrorCodes.PEER_CHUNK_NOT_FOUND);
			const full = new GatedClient(new Map(missing.map(c => [c.chunkID, data.get(c.chunkID)! as Reply])));
			full.gate(z.chunkID, ErrorCodes.PEER_BUSY);
			pm.tryAdd('peer-empty-gated0', empty as never, 'DIRECT');
			pm.tryAdd('peer-full-gated00', full as never, 'DIRECT');
			const run = cd.run();
			await Bun.sleep(30);
			empty.open(x.chunkID);
			for (let i = 0; i < offset; i++) await Promise.resolve();
			full.open(z.chunkID);
			await run;
			if (ds.downloadedChunks.size !== 2) incomplete.push(offset);
		}
		expect(incomplete).toEqual([]);
	}, 30000);
});

describe('ChunkDownloader peerLoop — pipelining', () => {
	it('keeps several requests to one peer on the wire at once', async () => {
		const { missing, data } = makeChunks(40);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const cd = makeDownloader(ds, pm, 40);
		const client = new ScriptedClient(new Map(missing.map(c => [c.chunkID, data.get(c.chunkID)! as Reply])), 50);
		pm.tryAdd('peer-pipelined-00', client as never, 'DIRECT');

		await cd.run();

		expect(ds.downloadedChunks.size).toBe(40);
		// 1 KiB chunks against the 16 MiB default window: the per-peer cap of 32 requests applies.
		expect(client.maxActive).toBe(32);
		expect(new Set(client.requests).size).toBe(40);
	}, 15000);

	it('never has more chunk bytes in flight than the shared budget across downloads', async () => {
		const budget = new ByteBudget(() => 2 * CHUNK_SIZE);
		const shared = { now: 0, max: 0 };
		const runs: Promise<void>[] = [];
		const stores: FakeDataServer[] = [];
		for (const name of ['a', 'b']) {
			const { missing, data } = makeChunks(6);
			const ds = new FakeDataServer(missing);
			stores.push(ds);
			const pm = new PeerManager();
			const cd = makeDownloader(ds, pm, 6, { inflightBudget: budget });
			const client = new ScriptedClient(new Map(missing.map(c => [c.chunkID, data.get(c.chunkID)! as Reply])), 30);
			client.sharedActive = shared;
			pm.tryAdd(`peer-budget-${name}-000`, client as never, 'DIRECT');
			runs.push(cd.run());
		}

		await Promise.all(runs);

		expect(stores.map(ds => ds.downloadedChunks.size)).toEqual([6, 6]);
		expect(shared.max).toBe(2);
		expect(budget.reservedBytes).toBe(0);
	}, 15000);

	it('reserves the real length of a short last chunk and caps the reply at it', async () => {
		const TAIL = 100;
		const { missing, data } = makeChunks(2);
		const full = missing[0]!.chunkID;
		const tail = data.get(missing[1]!.chunkID)!.slice(0, TAIL);
		const tailID = sha256hex(tail) as ChunkID;
		missing[1] = { fileIndex: 0, chunkIndex: 1, chunkID: tailID };
		const budget = new ByteBudget(() => CHUNK_SIZE + TAIL);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const cd = makeDownloader(ds, pm, 2, { inflightBudget: budget, fileSize: CHUNK_SIZE + TAIL });
		const client = new ScriptedClient(
			new Map<ChunkID, Reply>([
				[full, data.get(full)!],
				[tailID, tail],
			]),
			30
		);
		pm.tryAdd('peer-short-tail-00', client as never, 'DIRECT');

		await cd.run();

		expect(ds.downloadedChunks.size).toBe(2);
		// Both are on the wire together only because the tail took 100 bytes of the budget, not a whole chunk.
		expect(client.maxActive).toBe(2);
		expect(client.maxBytes.get(full)).toBe(CHUNK_SIZE);
		expect(client.maxBytes.get(tailID)).toBe(TAIL);
		expect(budget.reservedBytes).toBe(0);
	}, 15000);

	it('stops with an error, without asking any peer, when a chunk is larger than the whole budget', async () => {
		const { missing, data } = makeChunks(3);
		const budget = new ByteBudget(() => CHUNK_SIZE - 1);
		const errors: Array<{ code: string; detail: string | undefined }> = [];
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		// As in the Downloader, an error disables the download.
		const cd = makeDownloader(ds, pm, 3, { inflightBudget: budget, isDisabled: () => errors.length > 0, onSetError: (code, detail) => errors.push({ code, detail }) });
		const client = new ScriptedClient(new Map(missing.map(c => [c.chunkID, data.get(c.chunkID)! as Reply])));
		pm.tryAdd('peer-chunk-too-big', client as never, 'DIRECT');

		await cd.run();

		expect(client.requests).toEqual([]);
		expect(errors[0]).toEqual({ code: ErrorCodes.DOWNLOAD_CHUNK_EXCEEDS_BUDGET, detail: '1 kB > 1023 B' });
		expect(ds.downloadedChunks.size).toBe(0);
		expect(budget.reservedBytes).toBe(0);
	}, 15000);

	it('writes the chunk already requested before failing on one the lowered budget cannot hold', async () => {
		const { missing, data } = makeChunks(2);
		let capacity = CHUNK_SIZE;
		const budget = new ByteBudget(() => capacity);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const writtenAtError: number[] = [];
		const cd = makeDownloader(ds, pm, 2, { inflightBudget: budget, isDisabled: () => writtenAtError.length > 0, onSetError: () => writtenAtError.push(ds.downloadedChunks.size) });
		// The first chunk is on the wire for 300 ms; the second waits for its bytes.
		const client = new ScriptedClient(new Map(missing.map(c => [c.chunkID, data.get(c.chunkID)! as Reply])), 300);
		pm.tryAdd('peer-lowered-flight', client as never, 'DIRECT');
		const run = cd.run();
		await Bun.sleep(50);
		expect(client.requests).toHaveLength(1);
		capacity = CHUNK_SIZE - 1;
		budget.refresh();

		await run;

		expect(writtenAtError).toEqual([1]);
		expect(client.requests).toHaveLength(1);
		expect(budget.reservedBytes).toBe(0);
	}, 15000);

	it('keeps the error of a failed write over the refusal that was waiting for that write', async () => {
		const { missing, data } = makeChunks(2);
		let capacity = CHUNK_SIZE;
		const budget = new ByteBudget(() => capacity);
		const ds = new FakeDataServer(missing);
		ds.writeChunkHook = async () => {
			throw new CodedError(ErrorCodes.LISH_UNSAFE_PATH, 'f.bin');
		};
		const pm = new PeerManager();
		const errors: string[] = [];
		const cd = makeDownloader(ds, pm, 2, { inflightBudget: budget, isDisabled: () => errors.length > 0, onSetError: code => errors.push(code) });
		// The first chunk is on the wire for 300 ms; the second waits for its bytes and is refused.
		const client = new ScriptedClient(new Map(missing.map(c => [c.chunkID, data.get(c.chunkID)! as Reply])), 300);
		pm.tryAdd('peer-write-fails00', client as never, 'DIRECT');
		const run = cd.run();
		await Bun.sleep(50);
		capacity = CHUNK_SIZE - 1;
		budget.refresh();

		await run;

		expect(errors).toEqual([ErrorCodes.LISH_UNSAFE_PATH]);
	}, 15000);

	it('hands a chunk back when its peer stops while the request waits for budget', async () => {
		const { missing, data } = makeChunks(2);
		const budget = new ByteBudget(() => CHUNK_SIZE);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const cd = makeDownloader(ds, pm, 2, { inflightBudget: budget });
		// The first peer takes both chunks: one goes out and loses the connection, the other still waits for budget.
		const lost = new ScriptedClient(new Map(missing.map(c => [c.chunkID, 'gone' as Reply])), 50);
		const steady = new ScriptedClient(new Map(missing.map(c => [c.chunkID, data.get(c.chunkID)! as Reply])));
		pm.tryAdd('peer-lost-waiting0', lost as never, 'DIRECT');
		const run = cd.run();
		await Bun.sleep(10);
		pm.tryAdd('peer-steady-later0', steady as never, 'DIRECT');

		await run;

		expect(lost.requests).toHaveLength(1);
		expect(ds.downloadedChunks.size).toBe(2);
		expect(budget.reservedBytes).toBe(0);
	}, 15000);

	it('does not send a request the limiter held back once the budget was lowered under it', async () => {
		const { missing, data } = makeChunks(2);
		let capacity = 2 * CHUNK_SIZE;
		const budget = new ByteBudget(() => capacity);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const cd = makeDownloader(ds, pm, 2, { inflightBudget: budget });
		// A reply takes 1.5 s, so the first chunk is still on its way when the limiter lets the second go.
		const client = new ScriptedClient(new Map(missing.map(c => [c.chunkID, data.get(c.chunkID)! as Reply])), 1500);
		pm.tryAdd('peer-budget-lower0', client as never, 'DIRECT');
		downloadLimiter.setLimit(1); // one 1 KiB chunk a second
		try {
			const run = cd.run();
			await Bun.sleep(300);
			expect(budget.reservedBytes).toBe(2 * CHUNK_SIZE);
			capacity = CHUNK_SIZE;
			budget.refresh();
			await run;
		} finally {
			downloadLimiter.setLimit(0);
		}
		expect(client.maxActive).toBe(1);
		expect(ds.downloadedChunks.size).toBe(2);
		expect(budget.reservedBytes).toBe(0);
	}, 15000);

	it('gives back at once the reservations of requests the limiter still holds when the budget is lowered', async () => {
		const { missing, data } = makeChunks(3);
		let capacity = 3 * CHUNK_SIZE;
		const budget = new ByteBudget(() => capacity);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const controller = new AbortController();
		const cd = makeDownloader(ds, pm, 3, { inflightBudget: budget, controller });
		// The first request goes out and stays on the wire; the limiter holds the other two for seconds.
		const client = new ScriptedClient(new Map(missing.map(c => [c.chunkID, data.get(c.chunkID)! as Reply])), 10_000);
		pm.tryAdd('peer-limiter-held0', client as never, 'DIRECT');
		downloadLimiter.setLimit(0.25); // one 1 KiB chunk every four seconds
		try {
			const run = cd.run();
			await Bun.sleep(200);
			expect(client.requests).toHaveLength(1);
			expect(budget.reservedBytes).toBe(3 * CHUNK_SIZE);
			capacity = CHUNK_SIZE;
			budget.refresh();
			await Bun.sleep(100);
			// Only the request on the wire keeps its bytes; the held ones wait in the budget's queue again.
			expect(budget.reservedBytes).toBe(CHUNK_SIZE);
			expect(client.requests).toHaveLength(1);
			controller.abort();
			await pm.closeAllAwait('test done', true);
			await Promise.race([run, Bun.sleep(1000)]);
		} finally {
			downloadLimiter.setLimit(0);
		}
	}, 15000);

	it('ends the run when a chunk is refused while sibling requests are still starting', async () => {
		const { missing, data } = makeChunks(1);
		let capacity = CHUNK_SIZE;
		// Lowers the budget as the reservation is handed over: the chunk goes back to the queue, is
		// picked again, which starts the sibling workers, and is then refused under them.
		class LoweredOnGrant extends ByteBudget {
			override reserve(bytes: number, signal?: AbortSignal): Promise<() => void> {
				return super.reserve(bytes, signal).then(release => {
					capacity = CHUNK_SIZE / 2;
					this.refresh();
					return release;
				});
			}
		}
		const errors: string[] = [];
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const cd = makeDownloader(ds, pm, 1, { inflightBudget: new LoweredOnGrant(() => capacity), isDisabled: () => errors.length > 0, onSetError: code => errors.push(code) });
		const client = new ScriptedClient(new Map(missing.map(c => [c.chunkID, data.get(c.chunkID)! as Reply])));
		pm.tryAdd('peer-refused-start', client as never, 'DIRECT');

		await cd.run();

		expect(errors).toEqual([ErrorCodes.DOWNLOAD_CHUNK_EXCEEDS_BUDGET]);
		expect(client.requests).toEqual([]);
	}, 15000);

	it('gives a reservation back when the budget was lowered between its grant and the limiter', async () => {
		const { missing, data } = makeChunks(1);
		let capacity = CHUNK_SIZE;
		// Lowers the budget as the reservation is handed over, before its holder runs on.
		class LoweredOnGrant extends ByteBudget {
			override reserve(bytes: number, signal?: AbortSignal): Promise<() => void> {
				return super.reserve(bytes, signal).then(release => {
					capacity = CHUNK_SIZE / 2;
					this.refresh();
					return release;
				});
			}
		}
		const budget = new LoweredOnGrant(() => capacity);
		const errors: string[] = [];
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const cd = makeDownloader(ds, pm, 1, { inflightBudget: budget, isDisabled: () => errors.length > 0, onSetError: code => errors.push(code) });
		const client = new ScriptedClient(new Map(missing.map(c => [c.chunkID, data.get(c.chunkID)! as Reply])));
		pm.tryAdd('peer-lowered-grant', client as never, 'DIRECT');
		downloadLimiter.setLimit(0.25); // one 1 KiB chunk every four seconds
		try {
			// The limiter's free slot is taken, so the request would wait there for seconds.
			await downloadLimiter.throttle(CHUNK_SIZE);
			const run = cd.run();
			await Bun.sleep(200);
			expect(budget.reservedBytes).toBe(0);
			expect(client.requests).toEqual([]);
			await run;
			expect(errors).toEqual([ErrorCodes.DOWNLOAD_CHUNK_EXCEEDS_BUDGET]);
		} finally {
			downloadLimiter.setLimit(0);
			downloadLimiter.reset();
		}
	}, 15000);

	it('names the chunk no budget can hold from the manifest alone, by its real length', async () => {
		const { missing } = makeChunks(3);
		const pm = new PeerManager();
		const refusal = makeDownloader(new FakeDataServer(missing), pm, 3, { inflightBudget: new ByteBudget(() => CHUNK_SIZE - 1) }).oversizedChunk();
		expect(refusal).toMatchObject({ code: ErrorCodes.DOWNLOAD_CHUNK_EXCEEDS_BUDGET, detail: '1 kB > 1023 B' });
		expect(makeDownloader(new FakeDataServer(missing), pm, 3, { inflightBudget: new ByteBudget(() => CHUNK_SIZE) }).oversizedChunk()).toBeUndefined();
		// A file shorter than the chunk size has one short chunk; that length is what must fit.
		expect(makeDownloader(new FakeDataServer([missing[0]!]), pm, 1, { inflightBudget: new ByteBudget(() => 100), fileSize: 100 }).oversizedChunk()).toBeUndefined();
	});

	it('reads the store for the size check only when the chunk size alone does not fit the budget', async () => {
		const { missing } = makeChunks(3);
		const ds = new FakeDataServer(missing);
		let reads = 0;
		const read = ds.getMissingChunks.bind(ds);
		ds.getMissingChunks = lishID => (reads++, read(lishID));
		let capacity = CHUNK_SIZE;
		const cd = makeDownloader(ds, new PeerManager(), 3, { inflightBudget: new ByteBudget(() => capacity) });
		expect(cd.oversizedChunk()).toBeUndefined();
		expect(reads).toBe(0);
		capacity = CHUNK_SIZE - 1;
		expect(cd.oversizedChunk()).toBeDefined();
		expect(reads).toBe(1);
	});

	it('sizes a chunk the manifest does not place as the request for it would: by the chunk size', async () => {
		const { missing } = makeChunks(2);
		// The manifest's file has one 100 B chunk; the second missing chunk lies outside it.
		const cd = makeDownloader(new FakeDataServer(missing), new PeerManager(), 2, { inflightBudget: new ByteBudget(() => 100), fileSize: 100 });
		expect(cd.oversizedChunk()).toMatchObject({ code: ErrorCodes.DOWNLOAD_CHUNK_EXCEEDS_BUDGET, detail: '1 kB > 100 B' });
	});

	it('does not hold a chunk already stored against the budget', async () => {
		const { missing } = makeChunks(2);
		const ds = new FakeDataServer(missing);
		// A full chunk and a 100 B tail, with room for the tail only.
		const cd = makeDownloader(ds, new PeerManager(), 2, { inflightBudget: new ByteBudget(() => 100), fileSize: CHUNK_SIZE + 100 });
		expect(cd.oversizedChunk()).toMatchObject({ code: ErrorCodes.DOWNLOAD_CHUNK_EXCEEDS_BUDGET });
		ds.downloadedChunks.add(missing[0]!.chunkID);
		expect(cd.oversizedChunk()).toBeUndefined();
	});

	it('ends a disabled download even while another download holds the whole budget', async () => {
		const budget = new ByteBudget(() => CHUNK_SIZE);
		// Download B takes the only slot and keeps it: its peer answers after 10 s.
		const slow = makeChunks(1);
		const holder = new AbortController();
		const dsB = new FakeDataServer(slow.missing);
		const pmB = new PeerManager();
		const cdB = makeDownloader(dsB, pmB, 1, { inflightBudget: budget, controller: holder });
		pmB.tryAdd('peer-holds-budget', new ScriptedClient(new Map([[slow.missing[0]!.chunkID, slow.data.get(slow.missing[0]!.chunkID)! as Reply]]), 10_000) as never, 'DIRECT');
		const runB = cdB.run();
		await Bun.sleep(20);
		expect(budget.reservedBytes).toBe(CHUNK_SIZE);

		// Download A waits for budget, then gets disabled.
		let disabled = false;
		const pcA = new PauseController(
			() => disabled,
			() => false
		);
		const fast = makeChunks(2);
		const dsA = new FakeDataServer(fast.missing);
		const pmA = new PeerManager();
		const cdA = makeDownloader(dsA, pmA, 2, { inflightBudget: budget, pauseController: pcA, isDisabled: () => disabled });
		pmA.tryAdd('peer-waits-budget', new ScriptedClient(new Map(fast.missing.map(c => [c.chunkID, fast.data.get(c.chunkID)! as Reply]))) as never, 'DIRECT');
		const runA = cdA.run();
		await Bun.sleep(20);
		disabled = true;
		pcA.notifyStateChange();
		const ended = await Promise.race([runA.then(() => true), Bun.sleep(1000).then(() => false)]);
		expect(ended).toBe(true);

		holder.abort();
		await pmB.closeAllAwait('test done', true);
		await Promise.race([runB, Bun.sleep(1000)]);
	}, 15000);

	it('refills the pipeline when work comes back after its workers went idle', async () => {
		const { missing, data } = makeChunks(40);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const cd = makeDownloader(ds, pm, 40);
		// The first peer takes most chunks and loses its connection on every one of them after 200 ms.
		const flaky = new ScriptedClient(new Map(missing.map(c => [c.chunkID, 'gone' as Reply])), 200);
		const steady = new ScriptedClient(new Map(missing.map(c => [c.chunkID, data.get(c.chunkID)! as Reply])), 50);
		pm.tryAdd('peer-flaky-fails0', flaky as never, 'DIRECT');
		pm.tryAdd('peer-steady-00000', steady as never, 'DIRECT');
		const run = cd.run();
		// By now the steady peer finished what it got and its workers went idle.
		await Bun.sleep(150);
		steady.maxActive = steady.active;

		await run;

		expect(ds.downloadedChunks.size).toBe(40);
		expect(steady.maxActive).toBeGreaterThan(1);
	}, 15000);

	describe('when the chunk window setting changes during a download', () => {
		let network: SettingsData['network'];
		const useWindow = async (bytes: number): Promise<void> => {
			if (!network) {
				const dir = mkdtempSync(join(tmpdir(), 'lish-window-live-'));
				network = { ...(await Settings.create(dir)).getDefaults().network };
				rmSync(dir, { recursive: true, force: true });
			}
			network.chunkWindowBytes = bytes;
			useNetworkSettings(() => network);
		};
		afterEach(async () => {
			const dir = mkdtempSync(join(tmpdir(), 'lish-window-live-'));
			const defaults = (await Settings.create(dir)).getDefaults().network;
			rmSync(dir, { recursive: true, force: true });
			useNetworkSettings(() => defaults);
		});

		it('sends fewer requests at once once the window shrinks', async () => {
			await useWindow(32 * CHUNK_SIZE);
			const { missing, data } = makeChunks(60);
			const ds = new FakeDataServer(missing);
			const pm = new PeerManager();
			const cd = makeDownloader(ds, pm, 60);
			const client = new ScriptedClient(new Map(missing.map(c => [c.chunkID, data.get(c.chunkID)! as Reply])), 40);
			pm.tryAdd('peer-window-shrink0', client as never, 'DIRECT');
			const run = cd.run();
			await Bun.sleep(20);
			expect(client.active).toBeGreaterThan(1);
			await useWindow(CHUNK_SIZE);
			// Requests already on the wire finish; no new one may join them.
			await Bun.sleep(80);
			client.maxActive = client.active;
			await run;
			expect(ds.downloadedChunks.size).toBe(60);
			expect(client.maxActive).toBe(1);
		}, 15000);

		it('sends more requests at once once the window grows', async () => {
			await useWindow(CHUNK_SIZE);
			const { missing, data } = makeChunks(60);
			const ds = new FakeDataServer(missing);
			const pm = new PeerManager();
			const cd = makeDownloader(ds, pm, 60);
			const client = new ScriptedClient(new Map(missing.map(c => [c.chunkID, data.get(c.chunkID)! as Reply])), 20);
			pm.tryAdd('peer-window-grow00', client as never, 'DIRECT');
			const run = cd.run();
			await Bun.sleep(70);
			expect(client.maxActive).toBe(1);
			await useWindow(4 * CHUNK_SIZE);
			await run;
			expect(ds.downloadedChunks.size).toBe(60);
			expect(client.maxActive).toBe(4);
		}, 15000);
	});

	it('drops valid replies that arrive after a sibling banned the peer', async () => {
		const { missing, data } = makeChunks(6);
		const replies = new Map<ChunkID, Reply>();
		const bad = new ScriptedClient(replies);
		missing.forEach((c, i) => {
			if (i < 3) {
				const corrupt = data.get(c.chunkID)!.slice();
				corrupt[0]! ^= 0xff;
				replies.set(c.chunkID, corrupt);
				return;
			}
			// Intact data, but on the wire until well after the third corrupt reply banned the peer.
			replies.set(c.chunkID, data.get(c.chunkID)!);
			bad.delayByChunk.set(c.chunkID, 200);
		});
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const cd = makeDownloader(ds, pm, 6);
		pm.tryAdd('peer-banned-late0', bad as never, 'DIRECT');

		await cd.run();

		expect(pm.isBanned('peer-banned-late0')).toBe(true);
		expect(ds.written.length).toBe(0);
	}, 15000);

	it('keeps verified data that arrives after the peer was dropped for transient failures', async () => {
		const { missing, data } = makeChunks(11);
		const replies = new Map<ChunkID, Reply>(missing.slice(0, 10).map(c => [c.chunkID, 'busy' as Reply]));
		const late = missing[10]!;
		replies.set(late.chunkID, data.get(late.chunkID)!);
		const client = new ScriptedClient(replies);
		// Ten busy answers drop the peer while the one chunk it does serve is still on the wire.
		client.delayByChunk.set(late.chunkID, 150);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const cd = makeDownloader(ds, pm, 11);
		pm.tryAdd('peer-dropped-late', client as never, 'DIRECT');

		await cd.run();

		expect(ds.downloadedChunks.has(late.chunkID)).toBe(true);
	}, 15000);
});

describe('ChunkDownloader peerLoop — a lost connection', () => {
	function lossDownloader(ds: FakeDataServer, pm: PeerManager, chunkCount: number, lost: string[]): ChunkDownloader {
		const cd = makeDownloader(ds, pm, chunkCount);
		(cd as any).deps.onPeerConnectionLost = (peerID: string): void => {
			lost.push(peerID);
		};
		return cd;
	}

	it('hands the peer back for a reconnect instead of quarantining it, reported once', async () => {
		// Every pipelined request fails at once when the connection dies; the peer still has the data.
		const { missing } = makeChunks(6);
		const client = new ScriptedClient(new Map(missing.map(c => [c.chunkID, 'gone' as Reply])));
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const lost: string[] = [];
		const cd = lossDownloader(ds, pm, 6, lost);
		pm.tryAdd('peer-conn-lost', client as never, 'RELAY');

		await cd.run();

		expect(lost).toEqual(['peer-conn-lost']);
		expect(pm.isDropped('peer-conn-lost')).toBe(false);
		expect(pm.has('peer-conn-lost')).toBe(false);
	}, 15000);

	// A real LISHClient over a stream that accepts the request and never answers, so the transport can fail mid-read.
	class SilentStream extends AbstractStream {
		/** Settles once the request is sent and its reply is being read. */
		reading = Promise.withResolvers<void>();
		private sent = false;
		private listening = false;
		constructor() {
			super({ id: 'silent', log: Object.assign(() => {}, { error() {}, trace() {} }) as never });
		}
		sendData(data: Uint8ArrayList): SendResult {
			this.sent = true;
			if (this.listening) this.reading.resolve();
			return { sentBytes: data.byteLength, canSendMore: true };
		}
		override addEventListener(...args: Parameters<AbstractStream['addEventListener']>): void {
			super.addEventListener(...args);
			// The stream's reader subscribes to 'message' when the read starts.
			if (args[0] !== 'message') return;
			this.listening = true;
			if (this.sent) this.reading.resolve();
		}
		sendReset(): void {}
		sendPause(): void {}
		sendResume(): void {}
		async sendCloseWrite(): Promise<void> {}
		async sendCloseRead(): Promise<void> {}
	}

	const failures: Array<[string, (stream: SilentStream) => void]> = [
		['the remote resets the stream', stream => stream.onRemoteReset()],
		['the connection is aborted', stream => stream.abort(new Error('connection silent for 45 s'))],
		['the socket fails', stream => stream.abort(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))],
		[
			'the stream ends inside the reply',
			stream => {
				// A length prefix of 100 bytes followed by only 3 of them, then the remote closes.
				stream.onData(new Uint8Array([100, 1, 2, 3]));
				stream.onRemoteCloseWrite();
			},
		],
	];
	for (const [what, fail] of failures) {
		it(`hands the peer back for a reconnect when ${what} while a request waits for its reply`, async () => {
			const { missing } = makeChunks(1);
			const stream = new SilentStream();
			const ds = new FakeDataServer(missing);
			const pm = new PeerManager();
			const lost: string[] = [];
			const cd = lossDownloader(ds, pm, 1, lost);
			pm.tryAdd('peer-reset-read', new LISHClient(stream) as never, 'RELAY');

			const running = cd.run();
			await stream.reading.promise;
			fail(stream);
			await running;

			expect(lost).toEqual(['peer-reset-read']);
			expect(pm.isDropped('peer-reset-read')).toBe(false);
		}, 15000);
	}

	it('retries a fresh stream refused before our membership reached the seeder, without quarantine', async () => {
		// Every pipelined request on the new stream is refused at once; the peer is reported once.
		const { missing } = makeChunks(4);
		const client = new ScriptedClient(new Map(missing.map(c => [c.chunkID, 'refuse' as Reply])));
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const lost: string[] = [];
		const cd = lossDownloader(ds, pm, 4, lost);
		(cd as any).deps.announcedHave = (peerID: string): boolean => peerID === 'peer-not-synced';
		pm.tryAdd('peer-not-synced', client as never, 'RELAY');

		await cd.run();

		expect(lost).toEqual(['peer-not-synced']);
		expect(pm.isDropped('peer-not-synced')).toBe(false);
	}, 15000);

	it('quarantines a probed peer that never announced the LISH on its first refusal', async () => {
		// The same answer means "I do not have it" from a lishnet member found by probing.
		const { missing } = makeChunks(4);
		const client = new ScriptedClient(new Map(missing.map(c => [c.chunkID, 'refuse' as Reply])));
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const lost: string[] = [];
		const cd = lossDownloader(ds, pm, 4, lost);
		(cd as any).deps.announcedHave = (): boolean => false;
		pm.tryAdd('peer-probed', client as never, 'DIRECT');

		await cd.run();

		expect(lost).toEqual([]);
		expect(pm.isDropped('peer-probed')).toBe(true);
	}, 15000);

	it('still quarantines a peer that refuses the LISH after it has served this stream', async () => {
		const { missing, data } = makeChunks(2);
		const [served, refused] = [missing[0]!.chunkID, missing[1]!.chunkID];
		const client = new ScriptedClient(
			new Map<ChunkID, Reply>([
				[served, data.get(served)!],
				[refused, 'refuse'],
			])
		);
		// The refusal arrives after the first answer, as when the peer left our lishnet mid-transfer.
		client.delayByChunk.set(refused, 200);
		const ds = new FakeDataServer(missing);
		const pm = new PeerManager();
		const lost: string[] = [];
		const cd = lossDownloader(ds, pm, 2, lost);
		// An announced seeder: only the answer it already gave on this stream may decide the quarantine.
		(cd as any).deps.announcedHave = (): boolean => true;
		pm.tryAdd('peer-not-shared', client as never, 'DIRECT');

		await cd.run();

		expect(ds.downloadedChunks.has(served)).toBe(true);
		expect(lost).toEqual([]);
		expect(pm.isDropped('peer-not-shared')).toBe(true);
	}, 15000);
});
