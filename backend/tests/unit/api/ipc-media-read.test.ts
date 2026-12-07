import { describe, expect, it } from 'bun:test';
import { PassThrough, Writable } from 'node:stream';
import { CodedError, ErrorCodes } from '@shared';
import { IPC_KIND, IpcFrameDecoder, encodeIpcFrame, type IpcFrame } from '@shared/ipc-frame.ts';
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
