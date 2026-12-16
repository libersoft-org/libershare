import { MAX_API_MESSAGE_SIZE } from './product.ts';

export const IPC_VERSION: number = 2;
export const IPC_HEADER_SIZE: number = 5;
export const IPC_MAX_PAYLOAD_SIZE: number = MAX_API_MESSAGE_SIZE;
/**
 * The most payload one piece on the pipe carries. A longer frame goes in several pieces, and pieces
 * of other frames may come between them: a piece under way is all that a waiting frame waits for.
 */
export const IPC_FRAGMENT_SIZE: number = 256 * 1024;
/** Set in the kind byte of a piece that is not the last one of its frame. */
const MORE = 0x80;
/** Frames that may be under way at once in one direction; a sender needs two. */
const MAX_UNFINISHED_FRAMES = 4;
/**
 * `HostRequest` goes from the backend to the desktop app and `HostReply` back, under the same
 * request id in the session field: work only the app process may do, such as macOS Wi-Fi, whose
 * network names the system reveals only to the application holding Location Services access.
 *
 * `MediaRead` goes from the app to the backend when its player needs bytes of a media session; the
 * session field is the read's id and the payload is JSON `{ sessionID, offset, length }`. `MediaData`
 * answers under the same id: one status byte, 0 followed by the bytes (none at the end of the file)
 * or 1 followed by an error code as text. `MediaCancel` (no payload) gives up a read that still waits.
 */
export const IPC_KIND: Readonly<{ Ready: 1; Open: 2; Opened: 3; Text: 4; Binary: 5; Close: 6; HostRequest: 7; HostReply: 8; MediaRead: 9; MediaData: 10; MediaCancel: 11 }> = {
	Ready: 1,
	Open: 2,
	Opened: 3,
	Text: 4,
	Binary: 5,
	Close: 6,
	HostRequest: 7,
	HostReply: 8,
	MediaRead: 9,
	MediaData: 10,
	MediaCancel: 11,
};
export type IpcKind = (typeof IPC_KIND)[keyof typeof IPC_KIND];

export interface IpcFrame {
	kind: IpcKind;
	session: number;
	payload: Uint8Array;
}

function isKind(kind: number): kind is IpcKind {
	return Number.isInteger(kind) && kind >= IPC_KIND.Ready && kind <= IPC_KIND.MediaCancel;
}

function validateBodySize(size: number): void {
	if (size < IPC_HEADER_SIZE || size > IPC_HEADER_SIZE + IPC_MAX_PAYLOAD_SIZE) throw new RangeError('Invalid IPC frame length');
}

function validateEnvelope(kind: IpcKind, session: number, payload: Uint8Array): void {
	if (!isKind(kind)) throw new Error('Unknown IPC frame kind');
	if (!Number.isInteger(session) || session < 0 || session > 0xffffffff) throw new RangeError('Invalid IPC session');
	validateBodySize(IPC_HEADER_SIZE + payload.byteLength);
}

function writeBody(body: Uint8Array, kind: IpcKind, session: number, payload: Uint8Array): void {
	body[0] = kind;
	new DataView(body.buffer, body.byteOffset, body.byteLength).setUint32(1, session);
	body.set(payload, IPC_HEADER_SIZE);
}

/** The raw Tauri invoke body omits the pipe's four-byte length prefix. */
export function encodeIpcBody(kind: IpcKind, session: number, payload: Uint8Array = new Uint8Array()): Uint8Array {
	validateEnvelope(kind, session, payload);
	const body = new Uint8Array(IPC_HEADER_SIZE + payload.byteLength);
	writeBody(body, kind, session, payload);
	return body;
}

/**
 * One piece of a frame as it goes over the pipe: the payload from `offset`, at most IPC_FRAGMENT_SIZE
 * of it. The next piece starts IPC_FRAGMENT_SIZE further; a frame that fits goes in this one piece.
 */
export function encodeIpcFrame(kind: IpcKind, session: number, payload: Uint8Array = new Uint8Array(), offset: number = 0): Uint8Array {
	validateEnvelope(kind, session, payload);
	const part = payload.subarray(offset, offset + IPC_FRAGMENT_SIZE);
	const frame = new Uint8Array(4 + IPC_HEADER_SIZE + part.byteLength);
	new DataView(frame.buffer).setUint32(0, frame.byteLength - 4);
	writeBody(frame.subarray(4), kind, session, part);
	if (offset + part.byteLength < payload.byteLength) frame[4]! |= MORE;
	return frame;
}

export function decodeIpcBody(body: Uint8Array): IpcFrame {
	validateBodySize(body.byteLength);
	const kind = body[0]!;
	if (!isKind(kind)) throw new Error('Unknown IPC frame kind');
	return {
		kind,
		session: new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(1),
		payload: body.subarray(IPC_HEADER_SIZE),
	};
}

/**
 * Lengths are checked before allocation; partial reads never change frame boundaries. A frame sent
 * in pieces is given out whole once its last piece is in.
 */
export class IpcFrameDecoder {
	private readonly prefix = new Uint8Array(4);
	private prefixBytes = 0;
	private body: Uint8Array | null = null;
	private bodyBytes = 0;
	/** Payload pieces of the frames under way, by kind and session. */
	private readonly unfinished = new Map<string, { pieces: Uint8Array[]; bytes: number }>();

	/** The frame a piece completes, if it is the last one of its frame. */
	private join(body: Uint8Array): IpcFrame | undefined {
		const more = (body[0]! & MORE) !== 0;
		body[0]! &= ~MORE;
		const piece = decodeIpcBody(body);
		const key = `${piece.kind}:${piece.session}`;
		const frame = this.unfinished.get(key);
		if (!frame) {
			if (!more) return piece;
			if (this.unfinished.size >= MAX_UNFINISHED_FRAMES) throw new Error('Too many unfinished IPC frames');
			this.unfinished.set(key, { pieces: [piece.payload], bytes: piece.payload.byteLength });
			return undefined;
		}
		frame.pieces.push(piece.payload);
		frame.bytes += piece.payload.byteLength;
		if (frame.bytes > IPC_MAX_PAYLOAD_SIZE) throw new RangeError('Invalid IPC frame length');
		if (more) return undefined;
		this.unfinished.delete(key);
		const payload = new Uint8Array(frame.bytes);
		let offset = 0;
		for (const part of frame.pieces) {
			payload.set(part, offset);
			offset += part.byteLength;
		}
		return { kind: piece.kind, session: piece.session, payload };
	}

	push(chunk: Uint8Array): IpcFrame[] {
		const frames: IpcFrame[] = [];
		let offset = 0;
		while (offset < chunk.byteLength) {
			if (this.body === null) {
				const count = Math.min(4 - this.prefixBytes, chunk.byteLength - offset);
				this.prefix.set(chunk.subarray(offset, offset + count), this.prefixBytes);
				this.prefixBytes += count;
				offset += count;
				if (this.prefixBytes !== 4) continue;
				const size = new DataView(this.prefix.buffer).getUint32(0);
				if (size < IPC_HEADER_SIZE || size > IPC_HEADER_SIZE + IPC_FRAGMENT_SIZE) throw new RangeError('Invalid IPC frame length');
				this.body = new Uint8Array(size);
				this.bodyBytes = 0;
			}
			const count = Math.min(this.body.byteLength - this.bodyBytes, chunk.byteLength - offset);
			this.body.set(chunk.subarray(offset, offset + count), this.bodyBytes);
			this.bodyBytes += count;
			offset += count;
			if (this.bodyBytes === this.body.byteLength) {
				const frame = this.join(this.body);
				if (frame) frames.push(frame);
				this.body = null;
				this.bodyBytes = 0;
				this.prefixBytes = 0;
			}
		}
		return frames;
	}

	finish(): void {
		if (this.prefixBytes !== 0 || this.body !== null || this.unfinished.size > 0) throw new Error('Truncated IPC frame');
	}
}
