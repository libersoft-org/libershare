import type { ErrorCode } from './errors.ts';

/**
 * What a media session does with the rest of the download.
 * `save`: the file being played goes first, everything else ordered keeps downloading behind it.
 * `stream`: only what the player asks for is fetched, plus a short read-ahead; nothing without demand.
 */
export type MediaMode = 'save' | 'stream';
export const MEDIA_MODES: readonly MediaMode[] = ['save', 'stream'];

/** Parameters of `media.open`. A session plays one file of one LISH. */
export interface MediaOpenRequest {
	lishID: string;
	/** Index of the file in the manifest. */
	fileIndex: number;
	mode: MediaMode;
}

/** A session as `media.open` returns it. */
export interface MediaSessionInfo {
	sessionID: string;
	lishID: string;
	fileIndex: number;
	/** The mode in effect: a download already running stays `save` whatever was asked for. */
	mode: MediaMode;
	/** Path of the file inside the LISH, for the title and for guessing the container. */
	path: string;
	/** Size of the file in bytes. */
	size: number;
	/** The data was fetched for playing only and is removed some time after the last session ends, unless kept. */
	temporary: boolean;
	/** The backend ends a session it has not heard from for this long. */
	leaseMs: number;
}

/** Where a session's reads stand. `stalled`: a read has made no progress for a while, and keeps waiting. */
export type MediaSessionState = 'ready' | 'waiting' | 'stalled';

/** Answer of `media.status`. */
export interface MediaSessionStatus {
	sessionID: string;
	state: MediaSessionState;
	/** Bytes handed to readers since the session opened. */
	bytesRead: number;
}

/** Event `media:stalled`: a session started or stopped waiting for a source. */
export interface MediaStalledEvent {
	sessionID: string;
	stalled: boolean;
	/** Set while stalled because the user paused the download that feeds the session; playing goes on once it is resumed. */
	paused?: true;
}

/** Event `media:ended`: the backend ended a session on its own. */
export interface MediaEndedEvent {
	sessionID: string;
	/** Why: the data changed under the session, its lease ran out, or the dataset is being removed. */
	reason: ErrorCode;
}
