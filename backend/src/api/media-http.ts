import { CodedError, ErrorCodes } from '@shared';
import type { MediaSessions } from '../media/media-sessions.ts';

/** HTTP path of a media session's bytes: `/media/<sessionID>`. */
export const MEDIA_PATH = '/media/';

/** The byte range a request asks for, both ends inclusive; `null` when it cannot be satisfied. */
function requestedRange(header: string | null, size: number): { start: number; end: number; partial: boolean } | null {
	if (header === null) return size > 0 ? { start: 0, end: size - 1, partial: false } : null;
	// One range only: `bytes=start-`, `bytes=start-end`, or the last N bytes as `bytes=-N`.
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match || (match[1] === '' && match[2] === '')) return null;
	if (match[1] === '') {
		const suffix = Number(match[2]);
		if (!Number.isSafeInteger(suffix) || suffix <= 0 || size === 0) return null;
		return { start: Math.max(0, size - suffix), end: size - 1, partial: true };
	}
	const start = Number(match[1]);
	const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
	if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return null;
	return { start, end, partial: true };
}

/**
 * Answer `GET /media/<sessionID>` with bytes of the session's file, for a `<video>` element or
 * any player that reads over HTTP. `Range` is honoured, so the player can seek. The body is read
 * from the session part by part: a part that is not downloaded yet makes the response wait, and
 * when the session ends the response is cut off rather than padded — the player then sees an
 * error, never wrong data. Closing the connection cancels the read that was waiting.
 */
export function mediaResponse(req: Request, sessionID: string, sessions: MediaSessions): Response {
	if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
	if (!sessions.has(sessionID)) return new Response('No such media session', { status: 404 });
	const { size } = sessions.describe(sessionID);
	// RFC 9110 14.2: an unknown range unit is ignored, and so is a request for several ranges (a server may).
	const asked = req.headers.get('range');
	const rangeHeader = asked !== null && /^\s*bytes=/.test(asked) && !asked.includes(',') ? asked : null;
	const range = requestedRange(rangeHeader, size);
	const common = { 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Content-Type': 'application/octet-stream' };
	if (!range) {
		// An empty file is a valid answer to a request for all of it; any other miss is a bad range.
		if (size === 0 && rangeHeader === null) return new Response(null, { status: 200, headers: { ...common, 'Content-Length': '0' } });
		return new Response(null, { status: 416, headers: { ...common, 'Content-Range': `bytes */${size}` } });
	}
	const headers = { ...common, 'Content-Length': String(range.end - range.start + 1), ...(range.partial ? { 'Content-Range': `bytes ${range.start}-${range.end}/${size}` } : {}) };
	const status = range.partial ? 206 : 200;
	if (req.method === 'HEAD') {
		sessions.keepalive(sessionID);
		return new Response(null, { status, headers });
	}
	let position = range.start;
	// The open response keeps the session alive, also while the player has stopped reading.
	const release = sessions.hold(sessionID);
	req.signal.addEventListener('abort', release, { once: true });
	const body = new ReadableStream<Uint8Array>({
		async pull(controller): Promise<void> {
			try {
				const data = await sessions.read(sessionID, position, range.end - position + 1, req.signal);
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
			release();
		},
	});
	return new Response(body, { status, headers });
}
