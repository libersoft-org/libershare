import { describe, expect, test } from 'bun:test';
import { IPC_FRAGMENT_SIZE, IPC_HEADER_SIZE, IPC_KIND, IPC_MAX_PAYLOAD_SIZE, IpcFrameDecoder, decodeIpcBody, encodeIpcBody, encodeIpcFrame } from '../../../../shared/src/ipc-frame.ts';

describe('private IPC framing', () => {
	test('matches the fixed big-endian wire format, including a payload subarray', () => {
		const data = new Uint8Array([99, 10, 20, 88]);
		const body = encodeIpcBody(IPC_KIND.Binary, 0x01020304, data.subarray(1, 3));
		expect([...body]).toEqual([5, 1, 2, 3, 4, 10, 20]);
		expect([...encodeIpcFrame(IPC_KIND.Binary, 0x01020304, data.subarray(1, 3))]).toEqual([0, 0, 0, 7, 5, 1, 2, 3, 4, 10, 20]);
		const padded = new Uint8Array([255, ...body, 255]);
		expect(decodeIpcBody(padded.subarray(1, -1))).toEqual({ kind: IPC_KIND.Binary, session: 0x01020304, payload: new Uint8Array([10, 20]) });
	});

	test('accepts fragmented prefixes and multiple coalesced frames without merging sessions', () => {
		const bytes = new Uint8Array([0, 0, 0, 5, 2, 0, 0, 0, 7, 0, 0, 0, 7, 4, 0, 0, 0, 8, 123, 125]);
		for (let split = 0; split <= bytes.byteLength; split++) {
			const decoder = new IpcFrameDecoder();
			const frames = [...decoder.push(bytes.subarray(0, split)), ...decoder.push(bytes.subarray(split))];
			expect(frames).toEqual([
				{ kind: IPC_KIND.Open, session: 7, payload: new Uint8Array() },
				{ kind: IPC_KIND.Text, session: 8, payload: new Uint8Array([123, 125]) },
			]);
			decoder.finish();
		}
	});

	test.each([0, IPC_HEADER_SIZE - 1, IPC_HEADER_SIZE + IPC_MAX_PAYLOAD_SIZE + 1, 0xffffffff])('rejects invalid announced length %s before receiving its body', size => {
		const prefix = new Uint8Array(4);
		new DataView(prefix.buffer).setUint32(0, size);
		expect(() => new IpcFrameDecoder().push(prefix)).toThrow('Invalid IPC frame length');
	});

	test('rejects an unknown kind instead of dispatching it as an RPC request', () => {
		expect(() => new IpcFrameDecoder().push(new Uint8Array([0, 0, 0, 5, 255, 0, 0, 0, 1]))).toThrow('Unknown IPC frame kind');
	});

	test('distinguishes clean EOF from truncated prefixes and bodies', () => {
		new IpcFrameDecoder().finish();
		const full = new Uint8Array([0, 0, 0, 5, 2, 0, 0, 0, 1]);
		for (let length = 1; length < full.byteLength; length++) {
			const decoder = new IpcFrameDecoder();
			decoder.push(full.subarray(0, length));
			expect(() => decoder.finish()).toThrow('Truncated IPC frame');
		}
	});

	test('gives out a frame sent in pieces whole, also when pieces of another frame come between them', () => {
		const long = Uint8Array.from({ length: 2 * IPC_FRAGMENT_SIZE + 3 }, (_, index) => index % 251);
		const pieces = [0, 1, 2].map(index => encodeIpcFrame(IPC_KIND.Text, 4, long, index * IPC_FRAGMENT_SIZE));
		expect(pieces.map(piece => [piece.length, piece[4]])).toEqual([
			[9 + IPC_FRAGMENT_SIZE, IPC_KIND.Text | 0x80],
			[9 + IPC_FRAGMENT_SIZE, IPC_KIND.Text | 0x80],
			[9 + 3, IPC_KIND.Text],
		]);
		const decoder = new IpcFrameDecoder();
		const other = encodeIpcFrame(IPC_KIND.MediaData, 4, new Uint8Array([0, 7]));
		expect(decoder.push(pieces[0]!)).toEqual([]);
		expect(() => decoder.finish()).toThrow('Truncated IPC frame');
		expect(decoder.push(other)).toEqual([{ kind: IPC_KIND.MediaData, session: 4, payload: new Uint8Array([0, 7]) }]);
		expect(decoder.push(pieces[1]!)).toEqual([]);
		expect(decoder.push(pieces[2]!)).toEqual([{ kind: IPC_KIND.Text, session: 4, payload: long }]);
		decoder.finish();
	});

	test('refuses a piece longer than a piece may be, and more unfinished frames than a sender has', () => {
		const prefix = new Uint8Array(4);
		new DataView(prefix.buffer).setUint32(0, IPC_HEADER_SIZE + IPC_FRAGMENT_SIZE + 1);
		expect(() => new IpcFrameDecoder().push(prefix)).toThrow('Invalid IPC frame length');
		const decoder = new IpcFrameDecoder();
		const long = new Uint8Array(IPC_FRAGMENT_SIZE + 1);
		for (let session = 1; session <= 4; session++) decoder.push(encodeIpcFrame(IPC_KIND.Text, session, long));
		expect(() => decoder.push(encodeIpcFrame(IPC_KIND.Text, 5, long))).toThrow('Too many unfinished IPC frames');
	});

	test.each([-1, 0.5, 0x100000000, Number.NaN])('refuses a session that would change during integer encoding: %s', session => {
		expect(() => encodeIpcBody(IPC_KIND.Text, session)).toThrow('Invalid IPC session');
	});
});
