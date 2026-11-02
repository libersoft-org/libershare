import type { Stream } from '@libp2p/interface';
import { decode as lpDecode, encode as lpEncode } from 'it-length-prefixed';
import { Uint8ArrayList } from 'uint8arraylist';
import { decode, encode } from '../protocol/codec.ts';
import { nextProtocolMessage, waitForWriteBuffer } from '../protocol/lish-protocol.ts';
import { CATALOG_PROTOCOL_LIMITS, type CatalogRequest, type CatalogResponse } from './catalog-protocol.ts';

/** Longest wait for one answer on the catalog protocol. */
export const CATALOG_PAGE_TIMEOUT_MS = 15_000;

const FRAME = { maxDataLength: CATALOG_PROTOCOL_LIMITS.maxFrameBytes };

/**
 * Requester side of one catalog stream: one request at a time, each answer bounded in size before
 * it is decoded and in time by {@link CATALOG_PAGE_TIMEOUT_MS} as well as the caller's signal.
 */
export class CatalogStreamClient {
	private readonly stream: Stream;
	private readonly frames: AsyncIterator<Uint8Array | Uint8ArrayList>;

	constructor(stream: Stream) {
		this.stream = stream;
		this.frames = lpDecode(stream, FRAME)[Symbol.asyncIterator]();
	}

	/** Send `request` and return the decoded answer. */
	async request(request: CatalogRequest, signal: AbortSignal): Promise<CatalogResponse> {
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(CATALOG_PAGE_TIMEOUT_MS)]);
		if (this.stream.status !== 'open') throw new Error('catalog stream is closed');
		this.stream.send(lpEncode.single(encode(request), FRAME));
		const next = await nextProtocolMessage(this.frames, deadline);
		if (next.done) throw signal.aborted ? (signal.reason ?? new Error('aborted')) : new Error(deadline.aborted ? 'catalog answer timed out' : 'catalog stream closed');
		const bytes = next.value instanceof Uint8ArrayList ? next.value.subarray() : next.value;
		return decode<CatalogResponse>(bytes);
	}

	/** Close the stream politely; a failure only means it was gone already. */
	async close(): Promise<void> {
		try {
			await this.stream.close();
		} catch {
			try {
				this.stream.abort(new Error('catalog stream close failed'));
			} catch {}
		}
	}
}

/**
 * Responder side of one catalog stream: answer requests in order until the peer closes, the
 * stream breaks, `signal` aborts or `maxRequests` were served. Malformed frames end the stream.
 */
export async function serveCatalogStream(stream: Stream, answer: (request: unknown) => CatalogResponse, signal: AbortSignal, maxRequests: number = 512): Promise<void> {
	const frames = lpDecode(stream, FRAME)[Symbol.asyncIterator]();
	try {
		for (let served = 0; served < maxRequests && !signal.aborted; served++) {
			const next = await nextProtocolMessage(frames, signal);
			if (next.done || stream.status !== 'open') return;
			let request: unknown;
			try {
				request = decode(next.value instanceof Uint8ArrayList ? next.value.subarray() : next.value);
			} catch {
				return;
			}
			const reply = encode(answer(request));
			await waitForWriteBuffer(stream, signal);
			if (signal.aborted || stream.status !== 'open') return;
			stream.send(lpEncode.single(reply, FRAME));
		}
	} finally {
		try {
			await stream.close();
		} catch {
			try {
				stream.abort(new Error('catalog stream ended'));
			} catch {}
		}
	}
}
