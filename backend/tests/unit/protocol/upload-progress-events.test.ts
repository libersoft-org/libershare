import { afterAll, afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';
import { AbstractStream, type SendResult } from '@libp2p/utils';
import { encode as lpEncode } from 'it-length-prefixed';
import { encode as codecEncode } from '../../../src/protocol/codec.ts';
import { enableUpload, getActiveUploads, handleLISHProtocol, resetUploadState, setUploadBroadcast } from '../../../src/protocol/lish-protocol.ts';
import { DEFAULT_MAX_CHUNK_SIZE, DEFAULT_MAX_MESSAGE_SIZE, useNetworkSettings, type SettingsData } from '../../../src/settings.ts';
import type { DataServer } from '../../../src/lish/data-server.ts';

/**
 * Upload progress goes to the UI over the same ordered pipe as every reply to it, so the seeder
 * must not send one event per chunk. These tests serve chunks through the real handler and watch
 * what reaches the broadcast.
 */

useNetworkSettings(() => ({ maxUploadPeersPerLISH: 0, maxMessageSize: DEFAULT_MAX_MESSAGE_SIZE, maxChunkSize: DEFAULT_MAX_CHUNK_SIZE }) as unknown as SettingsData['network']);
afterAll(() => useNetworkSettings(null));

/** A stream that takes every reply at once, so the test controls only what is asked. */
class OpenStream extends AbstractStream {
	constructor() {
		super({ id: 'open', log: Object.assign(() => {}, { error() {}, trace() {} }) as never });
	}
	receive(...requests: unknown[]): void {
		for (const request of requests) this.onData(lpEncode.single(codecEncode(request)).subarray());
	}
	sendData(data: { byteLength: number }): SendResult {
		return { sentBytes: data.byteLength, canSendMore: true };
	}
	sendReset(): void {}
	sendPause(): void {}
	sendResume(): void {}
	async sendCloseWrite(): Promise<void> {}
	async sendCloseRead(): Promise<void> {}
}

const LISH = 'lish-upload-progress';
const CHUNK = new Uint8Array(1024).fill(7);

interface Progress {
	lishID: string;
	uploadedChunks: number;
	bytesPerSecond: number;
	peers: number;
}

function dataServer(): { server: DataServer; chunks: () => number } {
	let chunks = 0;
	const server = {
		getChunk: async () => {
			chunks++;
			return CHUNK;
		},
		findChunkFile: () => undefined,
		incrementUploadedBytes: () => {},
	} as unknown as DataServer;
	return { server, chunks: () => chunks };
}

let nextChunk = 0;
function requests(count: number): unknown[] {
	return Array.from({ length: count }, () => ({ type: 'getChunk', lishID: LISH, chunkID: `c${nextChunk++}` }));
}

/** Every event the upload code broadcasts, in order. */
function collect(clock?: () => number): Array<{ event: string; data: unknown }> {
	const events: Array<{ event: string; data: unknown }> = [];
	const broadcast = (event: string, data: unknown): void => {
		events.push({ event, data });
	};
	if (clock) setUploadBroadcast(broadcast, clock);
	else setUploadBroadcast(broadcast);
	return events;
}

function progress(events: Array<{ event: string; data: unknown }>): Progress[] {
	return events.filter(e => e.event === 'transfer.upload:progress').map(e => e.data as Progress);
}

function last<T>(items: T[]): T | undefined {
	return items[items.length - 1];
}

/** Chunks the upload code has counted for the test LISH. */
function counted(): number {
	return getActiveUploads().get(LISH)?.chunks ?? 0;
}

async function until(condition: () => boolean, timeoutMs = 2000): Promise<boolean> {
	const deadline = performance.now() + timeoutMs;
	while (!condition()) {
		if (performance.now() > deadline) return false;
		await Bun.sleep(2);
	}
	return true;
}

/** Longer than the 100 ms progress interval, so anything held back has gone out. */
const PAST_INTERVAL_MS = 160;

beforeEach(() => enableUpload(LISH));
afterEach(() => {
	setSystemTime();
	resetUploadState();
});

describe('upload progress events', () => {
	it('sends a few events for 1 000 chunks in one window, the last with the real count', async () => {
		const events = collect(() => 0);
		const { server, chunks } = dataServer();
		const stream = new OpenStream();
		const handler = handleLISHProtocol(stream, server);
		const started = performance.now();
		stream.receive(...requests(1000));
		expect(await until(() => counted() === 1000, 20_000)).toBe(true);
		const burstMs = performance.now() - started;
		await until(() => last(progress(events))?.uploadedChunks === 1000, PAST_INTERVAL_MS * 2);
		const sent = progress(events);
		console.log(`1000 chunks in ${burstMs.toFixed(0)} ms gave ${sent.length} progress events`);
		expect(chunks()).toBe(1000);
		// With the clock standing still the only sends besides the first are those at the end of
		// a 100 ms timer, so their number follows the time the burst took, not the chunk count.
		expect(sent.length).toBeLessThanOrEqual(2 + Math.ceil(burstMs / 100));
		expect(last(sent)?.uploadedChunks).toBe(1000);
		stream.abort(new Error('test done'));
		await handler;
	});

	it('sends the value held back after a burst on its own at the end of the window', async () => {
		const events = collect(() => 0);
		const { server } = dataServer();
		const stream = new OpenStream();
		const handler = handleLISHProtocol(stream, server);
		stream.receive(...requests(5));
		expect(await until(() => counted() === 5)).toBe(true);
		// No further chunk is asked for: only the timer can send what was held back.
		await Bun.sleep(PAST_INTERVAL_MS);
		const sent = progress(events);
		expect(sent.map(p => p.uploadedChunks)).toEqual([1, 5]);
		stream.abort(new Error('test done'));
		await handler;
	});

	it('sends nothing after transfer.upload:stopped and sends the held value before it', async () => {
		const events = collect(() => 0);
		const { server } = dataServer();
		const stream = new OpenStream();
		const handler = handleLISHProtocol(stream, server);
		stream.receive(...requests(20));
		expect(await until(() => counted() === 20)).toBe(true);
		stream.abort(new Error('peer left'));
		await handler;
		await Bun.sleep(PAST_INTERVAL_MS);
		const names = events.map(e => e.event);
		expect(names.filter(name => name === 'transfer.upload:stopped')).toHaveLength(1);
		expect(last(names)).toBe('transfer.upload:stopped');
		expect(last(progress(events))?.uploadedChunks).toBe(20);
	});

	it('drops the held value on resetUploadState', async () => {
		collect(() => 0);
		const { server } = dataServer();
		const stream = new OpenStream();
		const handler = handleLISHProtocol(stream, server);
		stream.receive(...requests(5));
		expect(await until(() => counted() === 5)).toBe(true);
		resetUploadState();
		// A timer left from before the reset would send into this new broadcast.
		const after = collect();
		await Bun.sleep(PAST_INTERVAL_MS);
		expect(progress(after)).toEqual([]);
		stream.abort(new Error('test done'));
		await handler;
	});

	it('keeps sending progress when the system clock is set back', async () => {
		const events = collect();
		const { server } = dataServer();
		const stream = new OpenStream();
		const handler = handleLISHProtocol(stream, server);
		stream.receive(...requests(1));
		expect(await until(() => progress(events).length === 1)).toBe(true);
		setSystemTime(new Date(Date.now() - 3_600_000));
		stream.receive(...requests(5));
		expect(await until(() => counted() === 6)).toBe(true);
		expect(await until(() => last(progress(events))?.uploadedChunks === 6, PAST_INTERVAL_MS * 2)).toBe(true);
		stream.abort(new Error('test done'));
		await handler;
	});

	it('keeps reporting the upload speed when the system clock is set back', async () => {
		const events = collect();
		const { server } = dataServer();
		const stream = new OpenStream();
		const handler = handleLISHProtocol(stream, server);
		stream.receive(...requests(1));
		expect(await until(() => counted() === 1)).toBe(true);
		// The speed needs samples that span half a second.
		await Bun.sleep(600);
		stream.receive(...requests(1));
		expect(await until(() => last(progress(events))?.uploadedChunks === 2)).toBe(true);
		expect(last(progress(events))!.bytesPerSecond).toBeGreaterThan(0);
		setSystemTime(new Date(Date.now() - 3_600_000));
		await Bun.sleep(PAST_INTERVAL_MS);
		stream.receive(...requests(1));
		expect(await until(() => last(progress(events))?.uploadedChunks === 3)).toBe(true);
		expect(last(progress(events))!.bytesPerSecond).toBeGreaterThan(0);
		stream.abort(new Error('test done'));
		await handler;
	});

	it('survives a broadcast that throws, from the timer too', async () => {
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		let failing = true;
		const events: Progress[] = [];
		setUploadBroadcast(
			(event, data) => {
				if (event !== 'transfer.upload:progress') return;
				if (failing) throw new Error('UI pipe closed');
				events.push(data as Progress);
			},
			() => 0
		);
		const { server, chunks } = dataServer();
		const stream = new OpenStream();
		const handler = handleLISHProtocol(stream, server);
		try {
			stream.receive(...requests(3));
			expect(await until(() => counted() === 3)).toBe(true);
			// The first event throws at once, the held one throws inside the timer.
			await Bun.sleep(PAST_INTERVAL_MS);
			expect(errors).toHaveBeenCalledTimes(2);
		} finally {
			errors.mockRestore();
		}
		failing = false;
		stream.receive(...requests(1));
		expect(await until(() => chunks() === 4)).toBe(true);
		expect(await until(() => last(events)?.uploadedChunks === 4, PAST_INTERVAL_MS * 2)).toBe(true);
		stream.abort(new Error('test done'));
		await handler;
	});
});
