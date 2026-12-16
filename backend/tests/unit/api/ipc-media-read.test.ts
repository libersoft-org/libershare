import { describe, expect, it } from 'bun:test';
import { PassThrough, Writable } from 'node:stream';
import { CodedError, ErrorCodes } from '@shared';
import { IPC_FRAGMENT_SIZE, IPC_KIND, IPC_MAX_PAYLOAD_SIZE, IpcFrameDecoder, encodeIpcFrame, type IpcFrame } from '@shared/ipc-frame.ts';
import type { APIClient } from '../../../src/api/client.ts';
import { StdioTransport } from '../../../src/api/stdio-transport.ts';

type Read = (sessionID: string, offset: number, length: number, signal: AbortSignal) => Promise<Uint8Array>;

function harness(mediaRead: Read) {
	const input = new PassThrough();
	const output = new PassThrough();
	const decoder = new IpcFrameDecoder();
	const frames: IpcFrame[] = [];
	const disconnected: boolean[] = [];
	output.on('data', (chunk: Buffer) => frames.push(...decoder.push(chunk)));
	const transport = new StdioTransport({ open: () => {}, close: () => {}, message: async () => {}, disconnect: failed => disconnected.push(failed), mediaRead }, input, output);
	transport.start();
	transport.ready();
	const read = (id: number, request: unknown): void => void input.write(encodeIpcFrame(IPC_KIND.MediaRead, id, Buffer.from(JSON.stringify(request))));
	const answers = (): Array<{ id: number; failed: boolean; body: string }> => frames.filter(frame => frame.kind === IPC_KIND.MediaData).map(frame => ({ id: frame.session, failed: frame.payload[0] === 1, body: Buffer.from(frame.payload.subarray(1)).toString() }));
	return { input, frames, disconnected, transport, read, answers };
}

describe('media reads of the desktop app', () => {
	it('answers a read with the bytes of the asked range under the same id', async () => {
		const asked: Array<[string, number, number]> = [];
		const h = harness(async (sessionID, offset, length) => {
			asked.push([sessionID, offset, length]);
			return Buffer.from('bytes');
		});
		h.read(7, { sessionID: 's1', offset: 4096, length: 65536 });
		await Bun.sleep(5);
		expect(asked).toEqual([['s1', 4096, 65536]]);
		expect(h.answers()).toEqual([{ id: 7, failed: false, body: 'bytes' }]);
	});

	it('answers the end of the file with no bytes and a failed read with its error code', async () => {
		const h = harness(async sessionID => {
			if (sessionID === 'gone') throw new CodedError(ErrorCodes.MEDIA_SESSION_NOT_FOUND, sessionID);
			return new Uint8Array();
		});
		h.read(1, { sessionID: 'end', offset: 10, length: 10 });
		h.read(2, { sessionID: 'gone', offset: 0, length: 10 });
		await Bun.sleep(5);
		expect(h.answers()).toEqual([
			{ id: 1, failed: false, body: '' },
			{ id: 2, failed: true, body: 'MEDIA_SESSION_NOT_FOUND' },
		]);
	});

	it('ends a waiting read when the app cancels it, and still answers it', async () => {
		let aborted = false;
		const h = harness(
			(_sessionID, _offset, _length, signal) =>
				new Promise<Uint8Array>((_resolve, reject) =>
					signal.addEventListener('abort', () => {
						aborted = true;
						reject(new CodedError(ErrorCodes.MEDIA_SOURCE_CHANGED));
					})
				)
		);
		h.read(3, { sessionID: 's1', offset: 0, length: 10 });
		await Bun.sleep(5);
		expect(h.answers()).toEqual([]);
		h.input.write(encodeIpcFrame(IPC_KIND.MediaCancel, 3));
		// A cancel of a read that is already answered, or was never made, is not an error.
		h.input.write(encodeIpcFrame(IPC_KIND.MediaCancel, 99));
		await Bun.sleep(5);
		expect(aborted).toBe(true);
		expect(h.answers()).toEqual([{ id: 3, failed: true, body: 'MEDIA_SOURCE_CHANGED' }]);
		expect(h.disconnected).toEqual([]);
	});

	it('ends every waiting read when the app goes away', async () => {
		let aborted = 0;
		const h = harness((_sessionID, _offset, _length, signal) => new Promise<Uint8Array>((_resolve, reject) => signal.addEventListener('abort', () => (aborted++, reject(new Error('aborted'))))));
		h.read(1, { sessionID: 's1', offset: 0, length: 10 });
		h.read(2, { sessionID: 's1', offset: 10, length: 10 });
		await Bun.sleep(5);
		h.input.end();
		await Bun.sleep(5);
		expect(aborted).toBe(2);
	});

	it('refuses reads beyond the limit without touching the ones that wait', async () => {
		const h = harness(() => new Promise<Uint8Array>(() => {}));
		for (let id = 1; id <= 9; id++) h.read(id, { sessionID: 's1', offset: 0, length: 10 });
		await Bun.sleep(5);
		expect(h.answers()).toEqual([{ id: 9, failed: true, body: 'IPC_BACKPRESSURE' }]);
	});

	it('keeps the queued answer of a read whose id equals a window session that closes', async () => {
		const input = new PassThrough();
		const written: Buffer[] = [];
		let unblock: (() => void) | undefined;
		// The first write never finishes by itself, so everything after it waits in the transport's queue.
		const output = new Writable({
			write(chunk: Buffer, _encoding, done): void {
				written.push(chunk);
				if (unblock === undefined) unblock = done;
				else done();
			},
		});
		const transport = new StdioTransport({ open: () => {}, close: () => {}, message: async () => {}, disconnect: () => {}, mediaRead: async () => Buffer.from('kept') }, input, output);
		transport.start();
		transport.ready();
		input.write(encodeIpcFrame(IPC_KIND.Open, 5));
		input.write(encodeIpcFrame(IPC_KIND.MediaRead, 5, Buffer.from(JSON.stringify({ sessionID: 's1', offset: 0, length: 10 }))));
		await Bun.sleep(5);
		input.write(encodeIpcFrame(IPC_KIND.Close, 5));
		await Bun.sleep(5);
		unblock!();
		await Bun.sleep(5);
		const decoder = new IpcFrameDecoder();
		const answers = written.flatMap(chunk => decoder.push(chunk)).filter(frame => frame.kind === IPC_KIND.MediaData);
		expect(answers.map(frame => [frame.session, Buffer.from(frame.payload.subarray(1)).toString()])).toEqual([[5, 'kept']]);
	});

	/** A transport whose every write waits for the test, the way a slow app holds the pipe. */
	function slowHarness() {
		const input = new PassThrough();
		const written: Buffer[] = [];
		const waiting: Array<() => void> = [];
		const output = new Writable({
			write(chunk: Buffer, _encoding, done): void {
				written.push(chunk);
				waiting.push(done);
			},
		});
		let window: APIClient | undefined;
		const transport = new StdioTransport({ open: client => (window = client), close: () => {}, message: async () => {}, disconnect: () => {}, mediaRead: async () => Buffer.from('now') }, input, output);
		transport.start();
		transport.ready();
		const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
		/** Lets the writes that wait finish, one at a time, until nothing more is written. */
		const drain = async (): Promise<void> => {
			while (waiting.length) {
				waiting.shift()!();
				await tick();
			}
		};
		return { input, written, waiting, tick, drain, window: () => window! };
	}

	it('writes the answer of a read between the pieces of the longest frame a window can get', async () => {
		const h = slowHarness();
		h.input.write(encodeIpcFrame(IPC_KIND.Open, 1));
		await h.tick();
		await h.drain();
		expect(h.window().send('a'.repeat(IPC_MAX_PAYLOAD_SIZE))).toBe(true);
		await h.tick();
		// The first piece of the long frame is under way when the player asks.
		expect(h.waiting.length).toBe(1);
		const before = h.written.length;
		h.input.write(encodeIpcFrame(IPC_KIND.MediaRead, 9, Buffer.from(JSON.stringify({ sessionID: 's1', offset: 0, length: 3 }))));
		await h.tick();
		h.waiting.shift()!();
		await h.tick();
		const next = new IpcFrameDecoder().push(h.written[before]!);
		expect(next.map(frame => [frame.kind, frame.session, Buffer.from(frame.payload.subarray(1)).toString()])).toEqual([[IPC_KIND.MediaData, 9, 'now']]);
		await h.drain();
		expect(Math.max(...h.written.map(chunk => chunk.length))).toBe(9 + IPC_FRAGMENT_SIZE);
		const decoder = new IpcFrameDecoder();
		const frames = h.written.flatMap(chunk => decoder.push(chunk));
		decoder.finish();
		expect(frames.map(frame => frame.kind)).toEqual([IPC_KIND.Ready, IPC_KIND.Opened, IPC_KIND.MediaData, IPC_KIND.Text]);
		const long = frames[3]!.payload;
		expect(long.length).toBe(IPC_MAX_PAYLOAD_SIZE);
		expect(long.every(byte => byte === 97)).toBe(true);
	});

	it('finishes a frame that is partly written when its window closes', async () => {
		const h = slowHarness();
		h.input.write(encodeIpcFrame(IPC_KIND.Open, 1));
		await h.tick();
		await h.drain();
		h.window().send('b'.repeat(3 * IPC_FRAGMENT_SIZE));
		h.window().send('never sent');
		await h.tick();
		h.input.write(encodeIpcFrame(IPC_KIND.Close, 1));
		await h.tick();
		await h.drain();
		const decoder = new IpcFrameDecoder();
		const frames = h.written.flatMap(chunk => decoder.push(chunk));
		decoder.finish();
		expect(frames.map(frame => [frame.kind, frame.payload.length])).toEqual([
			[IPC_KIND.Ready, 1],
			[IPC_KIND.Opened, 0],
			[IPC_KIND.Text, 3 * IPC_FRAGMENT_SIZE],
			[IPC_KIND.Close, 0],
		]);
	});

	for (const [name, payload] of [
		['a read that is not JSON', Buffer.from('nope')],
		['a read without a session', Buffer.from(JSON.stringify({ offset: 0, length: 1 }))],
		['a read with a text offset', Buffer.from(JSON.stringify({ sessionID: 's', offset: '0', length: 1 }))],
	] as const) {
		it(`treats ${name} as a broken pipe`, async () => {
			let reads = 0;
			const h = harness(async () => (reads++, new Uint8Array()));
			h.input.write(encodeIpcFrame(IPC_KIND.MediaRead, 1, payload));
			await Bun.sleep(5);
			expect(reads).toBe(0);
			expect(h.disconnected).toEqual([true]);
		});
	}

	it('treats a second read under an id that still waits as a broken pipe', async () => {
		const h = harness(() => new Promise<Uint8Array>(() => {}));
		h.read(1, { sessionID: 's1', offset: 0, length: 10 });
		h.read(1, { sessionID: 's1', offset: 10, length: 10 });
		await Bun.sleep(5);
		expect(h.disconnected).toEqual([true]);
	});
});
