import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { AbstractStream, type SendResult } from '@libp2p/utils';
import { encode as lpEncode } from 'it-length-prefixed';
import { encode as codecEncode } from '../../../src/protocol/codec.ts';
import { enableUpload, getActiveUploads, handleLISHProtocol, resetUploadState, setMaxUploadSpeed, setUploadBroadcast } from '../../../src/protocol/lish-protocol.ts';
import { DEFAULT_MAX_CHUNK_SIZE, DEFAULT_MAX_MESSAGE_SIZE, useNetworkSettings, type SettingsData } from '../../../src/settings.ts';
import type { DataServer } from '../../../src/lish/data-server.ts';

/**
 * The responder takes the next request only after the previous reply has left its write queue,
 * so a peer that pipelines requests — or never reads — cannot make it hold every reply at once.
 * Runs on the real AbstractStream write queue: a mock of `send()` would hide how the library
 * signals that the queue emptied.
 */

useNetworkSettings(() => ({ maxUploadPeersPerLISH: 0, maxMessageSize: DEFAULT_MAX_MESSAGE_SIZE, maxChunkSize: DEFAULT_MAX_CHUNK_SIZE }) as unknown as SettingsData['network']);
// This reader stays set for the whole process; take it away so that later test files start from the defaults.
afterAll(() => useNetworkSettings(null));

/** A stream whose outgoing window the test opens; nothing leaves while the window is shut. */
class WindowedStream extends AbstractStream {
	private window = 0;
	constructor() {
		super({ id: 'windowed', log: Object.assign(() => {}, { error() {}, trace() {} }) as never });
	}
	/** Let `bytes` more out, the way a muxer window update does. */
	open(bytes: number): void {
		this.window += bytes;
		this.safeDispatchEvent('drain');
	}
	/** Deliver request frames as if they arrived from the peer. */
	receive(...requests: unknown[]): void {
		for (const request of requests) this.receiveRaw(codecEncode(request));
	}
	/** Deliver a frame with any payload, readable as a request or not. */
	receiveRaw(payload: Uint8Array): void {
		this.onData(lpEncode.single(payload).subarray());
	}
	sendData(data: { byteLength: number }): SendResult {
		const sentBytes = Math.min(this.window, data.byteLength);
		this.window -= sentBytes;
		return { sentBytes, canSendMore: this.window > 0 };
	}
	sendReset(): void {}
	sendPause(): void {}
	sendResume(): void {}
	async sendCloseWrite(): Promise<void> {}
	async sendCloseRead(): Promise<void> {}
}

const LISH = 'lish-backpressure';
const CHUNK = new Uint8Array(256 * 1024).fill(9);

function dataServer(answer: () => Uint8Array | string = () => CHUNK): { server: DataServer; chunks: () => number; lists: () => number } {
	let chunks = 0;
	let lists = 0;
	let uploadedBytes = 0;
	const server = {
		getChunk: async () => {
			chunks++;
			return answer();
		},
		list: () => {
			lists++;
			return [];
		},
		findChunkFile: () => undefined,
		incrementUploadedBytes: (_lishID: string, bytes: number) => (uploadedBytes += bytes),
		getTransferStats: () => ({ uploadedBytes, downloadedBytes: 0 }),
	} as unknown as DataServer;
	return { server, chunks: () => chunks, lists: () => lists };
}

async function until(condition: () => boolean): Promise<void> {
	for (let i = 0; i < 200 && !condition(); i++) await Bun.sleep(5);
}

beforeEach(() => enableUpload(LISH));
afterEach(() => resetUploadState());

describe('LISH responder backpressure', () => {
	it('holds one queued and one prepared chunk while the previous reply has not left the queue', async () => {
		const stream = new WindowedStream();
		const { server, chunks } = dataServer();
		const handler = handleLISHProtocol(stream, server);
		stream.receive(...[1, 2, 3, 4].map(i => ({ type: 'getChunk', lishID: LISH, chunkID: `c${i}` })));
		await until(() => chunks() > 1);
		await Bun.sleep(50);
		// The first reply sits in the shut window; the second chunk is read from disk ahead of time.
		expect(chunks()).toBe(2);
		stream.open(64 * 1024 * 1024);
		await until(() => chunks() === 4);
		expect(chunks()).toBe(4);
		stream.abort(new Error('test done'));
		await handler;
	});

	it('holds back small replies the same way', async () => {
		const stream = new WindowedStream();
		const { server, lists } = dataServer();
		const handler = handleLISHProtocol(stream, server);
		stream.receive(...[1, 2, 3].map(() => ({ type: 'getLishs' })));
		await until(() => lists() > 1);
		await Bun.sleep(50);
		// One listing waits in the shut window, the next one is prepared.
		expect(lists()).toBe(2);
		stream.open(1024 * 1024);
		await until(() => lists() === 3);
		expect(lists()).toBe(3);
		stream.abort(new Error('test done'));
		await handler;
	});

	it('ends the handler when the stream closes while a reply is queued', async () => {
		const stream = new WindowedStream();
		const { server, chunks } = dataServer();
		const handler = handleLISHProtocol(stream, server);
		stream.receive({ type: 'getChunk', lishID: LISH, chunkID: 'c1' }, { type: 'getChunk', lishID: LISH, chunkID: 'c2' });
		await until(() => chunks() > 0);
		stream.abort(new Error('peer gone'));
		const finished = await Promise.race([handler.then(() => true), Bun.sleep(1000).then(() => false)]);
		expect(finished).toBe(true);
		expect(chunks()).toBeLessThanOrEqual(2);
	});
	// Error replies are small, but a peer that never reads could otherwise queue one per request.
	const errorCases: Array<[string, (stream: WindowedStream) => void, () => Uint8Array | string]> = [
		['a chunk the seeder does not have', stream => stream.receive(...Array.from({ length: 100 }, (_, i) => ({ type: 'getChunk', lishID: LISH, chunkID: `c${i}` }))), () => 'chunk_not_found'],
		['a LISH that is not shared', stream => stream.receive(...Array.from({ length: 100 }, (_, i) => ({ type: 'getChunk', lishID: 'lish-not-shared', chunkID: `c${i}` }))), () => CHUNK],
		['an unreadable request', stream => Array.from({ length: 100 }, () => stream.receiveRaw(new Uint8Array([0xc1]))), () => CHUNK],
	];
	for (const [name, send, answer] of errorCases) {
		it(`holds back error replies for ${name}`, async () => {
			const stream = new WindowedStream();
			const { server } = dataServer(answer);
			const handler = handleLISHProtocol(stream, server);
			send(stream);
			await until(() => stream.writeBufferLength > 0);
			await Bun.sleep(50);
			const queued = stream.writeBufferLength;
			// Only the first reply is queued; with every reply queued this would be about 100 times as much.
			await Bun.sleep(50);
			expect(stream.writeBufferLength).toBe(queued);
			expect(queued).toBeLessThan(100);
			stream.abort(new Error('test done'));
			await handler;
		});
	}
});

describe('LISH upload progress', () => {
	const progress = (events: Array<[string, any]>, lishID: string): number[] => events.filter(([event, data]) => event === 'transfer.upload:progress' && data.lishID === lishID).map(([, data]) => data.uploadedChunks);

	it('reports an upload whose first chunk waits for the speed limit', async () => {
		const other = 'lish-other';
		enableUpload(other);
		const events: Array<[string, any]> = [];
		setUploadBroadcast((event, data) => events.push([event, data]));
		// The chunk of the first stream uses up the limit for the next 256 seconds.
		setMaxUploadSpeed(1);
		const streams = [new WindowedStream(), new WindowedStream()] as const;
		const aborts = streams.map(() => new AbortController());
		const handlers = streams.map((stream, i) => handleLISHProtocol(stream, dataServer().server, undefined, undefined, undefined, undefined, aborts[i]!.signal));
		for (const stream of streams) stream.open(64 * 1024 * 1024);
		streams[0].receive({ type: 'getChunk', lishID: LISH, chunkID: 'c1' });
		await until(() => progress(events, LISH).length > 1);
		streams[1].receive({ type: 'getChunk', lishID: other, chunkID: 'c1' });
		await until(() => progress(events, other).length > 0);
		await Bun.sleep(50);
		expect(progress(events, other)).toEqual([0]);
		expect(events).toContainEqual(['transfer.upload:progress', { lishID: other, uploadedChunks: 0, bytesPerSecond: 0, peers: 1, totalUploadedBytes: 0 }]);
		expect(getActiveUploads().has(other)).toBe(true);
		for (const abort of aborts) abort.abort();
		for (const stream of streams) stream.abort(new Error('test done'));
		await Promise.all(handlers);
		// An upload that was reported also ends for the UI, even when its first chunk never got through.
		expect(events.filter(([, data]) => data.lishID === other).pop()).toEqual(['transfer.upload:stopped', { lishID: other }]);
	});
});

describe('LISH uploaded bytes', () => {
	it('reports what was really sent, also for a chunk shorter than the others', async () => {
		const sent = [100, 300, 7];
		const totals: number[] = [];
		setUploadBroadcast((event, data) => event === 'transfer.upload:progress' && totals.push(data.totalUploadedBytes));
		const chunks = sent.map(size => new Uint8Array(size));
		const { server } = dataServer(() => chunks.shift()!);
		const stream = new WindowedStream();
		const handler = handleLISHProtocol(stream, server);
		stream.open(64 * 1024 * 1024);
		for (const [i] of sent.entries()) {
			stream.receive({ type: 'getChunk', lishID: LISH, chunkID: `c${i}` });
			await until(() => totals.length === i + 2);
		}
		expect(totals).toEqual([0, 100, 400, 407]);
		stream.abort(new Error('test done'));
		await handler;
	});
});

describe('LISH upload slots', () => {
	const limits = (maxUploadPeersPerLISH: number): void => useNetworkSettings(() => ({ maxUploadPeersPerLISH, maxMessageSize: DEFAULT_MAX_MESSAGE_SIZE, maxChunkSize: DEFAULT_MAX_CHUNK_SIZE }) as unknown as SettingsData['network']);
	beforeEach(() => limits(1));
	afterEach(() => limits(0));

	it('gives the last slot to one of two streams that ask before either chunk is read', async () => {
		let reads = 0;
		let finishRead: () => void = () => {};
		const reading = new Promise<void>(resolve => (finishRead = resolve));
		const server = {
			getChunk: async () => {
				reads++;
				await reading;
				return CHUNK;
			},
			findChunkFile: () => undefined,
			incrementUploadedBytes: () => {},
			getTransferStats: () => ({ uploadedBytes: 0, downloadedBytes: 0 }),
		} as unknown as DataServer;
		const streams = [new WindowedStream(), new WindowedStream()];
		const handlers = streams.map(stream => handleLISHProtocol(stream, server));
		for (const stream of streams) {
			stream.open(64 * 1024 * 1024);
			stream.receive({ type: 'getChunk', lishID: LISH, chunkID: 'c1' });
		}
		await until(() => reads > 0);
		await Bun.sleep(50);
		// The second stream was told PEER_BUSY before any disk read was started for it.
		expect(reads).toBe(1);
		finishRead();
		for (const stream of streams) stream.abort(new Error('test done'));
		await Promise.all(handlers);
	});

	it('frees the slot of a stream whose first request found no chunk', async () => {
		const answers: Array<Uint8Array | string> = ['chunk_not_found', CHUNK];
		const { server, chunks } = dataServer(() => answers.shift() ?? CHUNK);
		const events: string[] = [];
		setUploadBroadcast(event => events.push(event));
		const first = new WindowedStream();
		const firstHandler = handleLISHProtocol(first, server);
		first.open(64 * 1024 * 1024);
		first.receive({ type: 'getChunk', lishID: LISH, chunkID: 'missing' });
		await until(() => chunks() === 1);
		await Bun.sleep(20);
		// Nothing was uploaded, so there is no upload to report as stopped.
		expect(events).toEqual([]);

		// The first stream is still open and holds nothing, so the only slot is free for another.
		const second = new WindowedStream();
		const secondHandler = handleLISHProtocol(second, server);
		second.open(64 * 1024 * 1024);
		second.receive({ type: 'getChunk', lishID: LISH, chunkID: 'c1' });
		await until(() => chunks() === 2);
		expect(chunks()).toBe(2);

		first.abort(new Error('test done'));
		second.abort(new Error('test done'));
		await Promise.all([firstHandler, secondHandler]);
	});

	it('ends the upload when the last slot comes back from a request that found no chunk', async () => {
		limits(2);
		const events: string[] = [];
		setUploadBroadcast(event => events.push(event));
		let reads = 0;
		let finishRead: () => void = () => {};
		const reading = new Promise<void>(resolve => (finishRead = resolve));
		const server = {
			getChunk: async () => {
				if (++reads === 1) return CHUNK;
				await reading;
				return 'chunk_not_found';
			},
			findChunkFile: () => undefined,
			incrementUploadedBytes: () => {},
			getTransferStats: () => ({ uploadedBytes: 0, downloadedBytes: 0 }),
		} as unknown as DataServer;
		const uploading = new WindowedStream();
		const uploadingHandler = handleLISHProtocol(uploading, server);
		uploading.open(64 * 1024 * 1024);
		uploading.receive({ type: 'getChunk', lishID: LISH, chunkID: 'c1' });
		await until(() => getActiveUploads().has(LISH));

		const asking = new WindowedStream();
		const askingHandler = handleLISHProtocol(asking, server);
		asking.open(64 * 1024 * 1024);
		asking.receive({ type: 'getChunk', lishID: LISH, chunkID: 'missing' });
		await until(() => reads === 2);
		// The uploading stream ends while the other one still holds a slot for its pending read.
		uploading.abort(new Error('peer left'));
		await uploadingHandler;
		expect(getActiveUploads().has(LISH)).toBe(true);

		finishRead();
		await until(() => !getActiveUploads().has(LISH));
		expect(getActiveUploads().has(LISH)).toBe(false);
		asking.abort(new Error('test done'));
		await askingHandler;
		expect(events.filter(event => event === 'transfer.upload:stopped')).toHaveLength(1);
	});
});
