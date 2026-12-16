import { CodedError, ErrorCodes } from '@shared';
import type { MediaSessions } from '../media/media-sessions.ts';

/** HTTP path of a media session's bytes: `/media/<sessionID>`. */
export const MEDIA_PATH = '/media/';

/** The most bytes one answer to a range with an end carries; the player asks again for the rest. */
export const MAX_BOUNDED_ANSWER: number = 8 * 1024 * 1024;

/**
 * The byte range a request asks for, both ends inclusive; `null` when it cannot be satisfied.
 * `open`: the request named no end (`bytes=start-`), so it asks for the rest of the file.
 */
function requestedRange(header: string | null, size: number): { start: number; end: number; partial: boolean; open: boolean } | null {
	if (header === null) return size > 0 ? { start: 0, end: size - 1, partial: false, open: true } : null;
	// One range only: `bytes=start-`, `bytes=start-end`, or the last N bytes as `bytes=-N`.
	const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
	if (!match || (match[1] === '' && match[2] === '')) return null;
	if (match[1] === '') {
		const suffix = Number(match[2]);
		if (!Number.isSafeInteger(suffix) || suffix <= 0 || size === 0) return null;
		return { start: Math.max(0, size - suffix), end: size - 1, partial: true, open: false };
	}
	const start = Number(match[1]);
	const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return null;
	return { start, end, partial: true, open: match[2] === '' };
}

/**
 * Answer `GET /media/<sessionID>` with bytes of the session's file, for a `<video>` element or
 * any player that reads over HTTP.
 *
 * A range with an end (`bytes=a-b`, `bytes=-n`) is read before the answer is sent and goes out with
 * its exact length: WebKit with AVFoundation (Safari) asks this way and wants the length, and a body
 * read part by part goes out without one (Bun sends it chunked). Past `limit` bytes the answer is the
 * first `limit` of them, and the player asks again for the rest.
 *
 * A range without an end and a request for the whole file get the whole rest: Chrome, Firefox and
 * WebKitGTK ask this way, and WebKitGTK neither asks again when the answer ends before the file does
 * nor seeks in an answer without a length. When the rest is all stored it goes out as the file, with
 * its length; otherwise part by part as the parts are read, without one. When the session ends
 * meanwhile the body is cut off rather than padded, so the player sees an error and never wrong data.
 *
 * A part that is not downloaded yet makes the answer wait; closing the connection cancels that read.
 */
export async function mediaResponse(req: Request, sessionID: string, sessions: MediaSessions, limit: number = MAX_BOUNDED_ANSWER): Promise<Response> {
	if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
	if (!sessions.has(sessionID)) return new Response('No such media session', { status: 404 });
	const { size } = sessions.describe(sessionID);
	// RFC 9110 14.2: an unknown range unit is ignored, and so is a request for several ranges (a server may).
	const asked = req.headers.get('range');
	const rangeHeader = asked !== null && /^\s*bytes=/i.test(asked) && !asked.includes(',') ? asked : null;
	const range = requestedRange(rangeHeader, size);
	const common = { 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream' };
	if (!range) {
		// An empty file is a valid answer to a request for all of it; any other miss is a bad range.
		if (size === 0 && rangeHeader === null) return new Response(null, { status: 200, headers: { ...common, 'Content-Length': '0' } });
		return new Response(null, { status: 416, headers: { ...common, 'Content-Range': `bytes */${size}` } });
	}
	if (!range.open) range.end = Math.min(range.end, range.start + limit - 1);
	const headers = {
		...common,
		// On seek, FFmpeg on Windows can try to reuse a connection with an unread response.
		// Give the next seek a fresh connection, but allow reuse for bounded reads.
		...(range.open && req.method === 'GET' ? { Connection: 'close' } : {}),
		'Content-Length': String(range.end - range.start + 1),
		...(range.partial ? { 'Content-Range': `bytes ${range.start}-${range.end}/${size}` } : {}),
	};
	const status = range.partial ? 206 : 200;
	if (req.method === 'HEAD') {
		sessions.keepalive(sessionID);
		return new Response(null, { status, headers });
	}
	if (!range.open) {
		// The wait for a chunk that is still being downloaded keeps the session alive.
		const release = sessions.hold(sessionID);
		try {
			const body = new Uint8Array(range.end - range.start + 1);
			for (let filled = 0; filled < body.length;) {
				const data = await sessions.read(sessionID, range.start + filled, body.length - filled, req.signal);
				// Nothing although the range lies inside the file: the file is shorter than the session said.
				if (data.length === 0) throw new CodedError(ErrorCodes.MEDIA_SOURCE_CHANGED, sessionID);
				body.set(data, filled);
				filled += data.length;
			}
			return new Response(body, { status, headers });
		} catch (error) {
			// The session ended (or never was what it said): there is nothing to send. Anything else is ours.
			const code = error instanceof CodedError ? error.code : ErrorCodes.INTERNAL_ERROR;
			return new Response(code, { status: sessions.has(sessionID) ? 500 : 404 });
		} finally {
			release();
		}
	}
	// The rest of a file that is all stored goes out as the file itself: Bun then sends it with its
	// length, which WebKitGTK needs before it seeks in a file (an MP4 with its index at the end does
	// not start without). A body read part by part cannot carry one.
	const stored = await sessions.storedPath(sessionID, range.start);
	if (!sessions.has(sessionID)) return new Response('No such media session', { status: 404 });
	if (req.signal.aborted) return new Response(null, { status: 499 });
	if (stored) {
		const release = sessions.holdSending(sessionID);
		req.signal.addEventListener('abort', release, { once: true });
		return new Response(Bun.file(stored).slice(range.start, range.end + 1), { status, headers });
	}
	let position = range.start;
	// The open response keeps the session alive, also while the player has stopped reading.
	const release = sessions.hold(sessionID);
	// A consumer can cancel the response body without aborting the original request.
	const cancelled = new AbortController();
	const signal = AbortSignal.any([req.signal, cancelled.signal]);
	signal.addEventListener('abort', release, { once: true });
	const body = new ReadableStream<Uint8Array>({
		async pull(controller): Promise<void> {
			try {
				const data = await sessions.read(sessionID, position, range.end - position + 1, signal);
				// Nothing more although the range is not finished: the file is shorter than the session said.
				if (data.length === 0) throw new CodedError(ErrorCodes.MEDIA_SOURCE_CHANGED, sessionID);
				controller.enqueue(data);
				position += data.length;
				if (position > range.end) {
					controller.close();
					release();
				}
			} catch (error) {
				controller.error(error);
				release();
			}
		},
		cancel(): void {
			cancelled.abort();
		},
	});
	return new Response(body, { status, headers });
}
