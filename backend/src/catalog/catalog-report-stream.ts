import type { Stream } from '@libp2p/interface';
import { decode as lpDecode, encode as lpEncode } from 'it-length-prefixed';
import { Uint8ArrayList } from 'uint8arraylist';
import { decode, encode } from '../protocol/codec.ts';
import { nextProtocolMessage, waitForWriteBuffer } from '../protocol/lish-protocol.ts';
import { CATALOG_REPORT_LIMITS } from './catalog-limits.ts';

const FRAME = { maxDataLength: CATALOG_REPORT_LIMITS.maxFrameBytes };

async function closeStream(stream: Stream): Promise<void> {
	try {
		await stream.close();
	} catch {
		try {
			stream.abort(new Error('report stream ended'));
		} catch {}
	}
}

function bytesOf(value: Uint8Array | Uint8ArrayList): Uint8Array {
	return value instanceof Uint8ArrayList ? value.subarray() : value;
}

/**
 * Requester side of the report protocol: one frame out, one frame back. The answer is bounded in
 * size before it is decoded and in time by the caller's signal and `attemptTimeoutMs`. Closes the stream.
 */
export async function exchangeReportFrame(stream: Stream, payload: Uint8Array, signal: AbortSignal): Promise<unknown> {
	const frames = lpDecode(stream, FRAME)[Symbol.asyncIterator]();
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(CATALOG_REPORT_LIMITS.attemptTimeoutMs)]);
	try {
		if (stream.status !== 'open') throw new Error('report stream is closed');
		stream.send(lpEncode.single(payload, FRAME));
		const next = await nextProtocolMessage(frames, deadline);
		if (next.done) throw signal.aborted ? (signal.reason ?? new Error('aborted')) : new Error(deadline.aborted ? 'report answer timed out' : 'report stream closed');
		return decode(bytesOf(next.value));
	} finally {
		await closeStream(stream);
	}
}

/**
 * Responder side of the report protocol: read one bounded frame (within `firstFrameMs`), hand the decoded value to
 * `handle` and send its result. A malformed frame ends the stream without an answer.
 */
export async function serveReportFrame(stream: Stream, handle: (request: unknown) => Promise<unknown>, signal: AbortSignal): Promise<void> {
	const frames = lpDecode(stream, FRAME)[Symbol.asyncIterator]();
	try {
		const next = await nextProtocolMessage(frames, AbortSignal.any([signal, AbortSignal.timeout(CATALOG_REPORT_LIMITS.firstFrameMs)]));
		if (next.done || stream.status !== 'open') return;
		let request: unknown;
		try {
			request = decode(bytesOf(next.value));
		} catch {
			return;
		}
		const reply = encode(await handle(request));
		await waitForWriteBuffer(stream, signal);
		if (signal.aborted || stream.status !== 'open') return;
		stream.send(lpEncode.single(reply, FRAME));
	} finally {
		await closeStream(stream);
	}
}
