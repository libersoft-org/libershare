import { type LISHid, type MediaOpenRequest, type MediaProgressRequest, type MediaSessionInfo, type MediaSessionStatus, type SuccessResponse } from '@shared';
import type { DataServer } from '../lish/data-server.ts';
import { MediaSessions, type MediaLimits, type MediaSource } from '../media/media-sessions.ts';
import { Utils } from '../utils.ts';
const assert = Utils.assertParams;
type BroadcastFn = (event: string, data: any) => void;

export interface MediaHandlers {
	/** Open a session on one file of a stored LISH; the bytes are then read over the transport (HTTP ranges). */
	open: (p: MediaOpenRequest) => Promise<MediaSessionInfo>;
	/** The player is still there; a session not heard from for its lease ends. */
	keepalive: (p: { sessionID: string }) => SuccessResponse;
	status: (p: { sessionID: string }) => MediaSessionStatus;
	close: (p: { sessionID: string }) => SuccessResponse;
	/** Where the player of a session is and which tracks are chosen, remembered for the next time. */
	progress: (p: MediaProgressRequest) => SuccessResponse;
	/** Keep data that was fetched only for playing: it becomes an ordinary download. */
	setKeep: (p: { lishID: string }) => Promise<SuccessResponse>;
	/** The sessions themselves, for the byte transport and for shutdown. Not a WS endpoint. */
	sessions: MediaSessions;
}

/**
 * Handlers of `media.*`. Events `media:stalled` and `media:ended` go to every client: the page
 * that plays is not always the connection that opened the session.
 */
export function initMediaHandlers(dataServer: DataServer, source: MediaSource, broadcast: BroadcastFn, limits?: Partial<MediaLimits>): MediaHandlers {
	const sessions = new MediaSessions({ dataServer, source, emit: broadcast, ...(limits ? { limits } : {}) });

	async function open(p: MediaOpenRequest): Promise<MediaSessionInfo> {
		assert(p, ['lishID', 'fileIndex', 'mode']);
		return sessions.open({ lishID: p.lishID, fileIndex: p.fileIndex, mode: p.mode });
	}

	function keepalive(p: { sessionID: string }): SuccessResponse {
		assert(p, ['sessionID']);
		sessions.keepalive(p.sessionID);
		return { success: true };
	}

	function status(p: { sessionID: string }): MediaSessionStatus {
		assert(p, ['sessionID']);
		return sessions.status(p.sessionID);
	}

	function close(p: { sessionID: string }): SuccessResponse {
		assert(p, ['sessionID']);
		sessions.close(p.sessionID);
		return { success: true };
	}

	async function setKeep(p: { lishID: string }): Promise<SuccessResponse> {
		assert(p, ['lishID']);
		await sessions.setKeep(p.lishID as LISHid);
		return { success: true };
	}

	function progress(p: MediaProgressRequest): SuccessResponse {
		assert(p, ['sessionID', 'position', 'duration']);
		sessions.progress({ sessionID: p.sessionID, position: p.position, duration: p.duration, audio: p.audio ?? null, subtitles: p.subtitles ?? null });
		return { success: true };
	}

	return { open, keepalive, status, close, progress, setKeep, sessions };
}
