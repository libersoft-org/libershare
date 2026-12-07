import { CodedError, ErrorCodes, MEDIA_MODES, type ChunkID, type ErrorCode, type LISHid, type MediaEndedEvent, type MediaMode, type MediaOpenRequest, type MediaSessionInfo, type MediaSessionStatus, type MediaStalledEvent } from '@shared';
import { useDataset, type DatasetUse } from '../api/busy.ts';
import type { ChunkReader, DataServer } from '../lish/data-server.ts';
import { withLISHOwnership } from '../lish/lish-ownership.ts';
import type { ChunkDemand } from '../protocol/chunk-demand.ts';

/** The download that feeds the sessions of one LISH, as far as they need it. */
export interface MediaDownload {
	/** Where reads say what they wait for. */
	readonly demand: ChunkDemand;
	/** Bring a file that a partial download left out onto disk. */
	prepareFile(fileIndex: number): Promise<void>;
	/** Look for peers now if none is connected. */
	findPeersNow(): void;
}

/** What the transfer manager does for media sessions; it stays the only owner of downloads. */
export interface MediaSource {
	/**
	 * Start or reuse the download that feeds a session and say in which mode it runs: a download
	 * already running keeps its own. No download is returned for a LISH that is complete.
	 * Throws `MEDIA_DOWNLOAD_PAUSED` when the user paused it and `DATASET_BUSY` when it may not start.
	 */
	acquire(lishID: LISHid, mode: MediaMode): Promise<{ download?: MediaDownload; mode: MediaMode }>;
	/** The last session of a LISH ended: stop a download that ran only for it. */
	release(lishID: LISHid): Promise<void>;
}

/** Limits of the media sessions; the defaults are {@link MEDIA_LIMITS}. */
export interface MediaLimits {
	/** A session nobody reads from and nobody keeps alive ends after this long. */
	readonly leaseMs: number;
	/** A read waiting this long without data is reported as stalled; it keeps waiting. */
	readonly stallMs: number;
	readonly maxSessions: number;
	/** Most bytes one read returns; a longer request is answered in parts. */
	readonly maxReadBytes: number;
	/** Chunks fetched ahead of the last read position. */
	readonly readAhead: number;
}

export const MEDIA_LIMITS: MediaLimits = { leaseMs: 10_000, stallMs: 5000, maxSessions: 4, maxReadBytes: 1024 * 1024, readAhead: 2 };

export interface MediaSessionsDeps {
	readonly dataServer: DataServer;
	readonly source: MediaSource;
	/** Sends an event to every client. */
	readonly emit: (event: string, data: MediaStalledEvent | MediaEndedEvent) => void;
	readonly limits?: Partial<MediaLimits>;
}

interface Session {
	readonly id: string;
	readonly lishID: LISHid;
	readonly fileIndex: number;
	readonly path: string;
	readonly size: number;
	readonly checksums: readonly string[];
	readonly chunkSize: number;
	readonly mode: MediaMode;
	readonly download: MediaDownload | undefined;
	/** The registration that makes a delete, move or verification of the dataset end this session first. */
	readonly use: DatasetUse;
	/** Keeps the played file open between reads. */
	readonly reader: ChunkReader;
	/** Aborts when the session ends; every wait of its reads listens. */
	readonly ended: AbortController;
	/** The session's standing read-ahead in the demand registry. */
	readonly aheadKey: object;
	endReason: ErrorCode | undefined;
	lastSeen: number;
	activeReads: number;
	/** Reads that wait for a chunk right now. */
	waitingReads: number;
	bytesRead: number;
	stalled: boolean;
	settled: boolean;
}

const EMPTY = new Uint8Array(0);

/**
 * Media sessions: verified bytes of one file of a LISH for a player, while the file may still be
 * downloading. A read returns only content whose chunk was verified and recorded; for a chunk
 * that is missing it says so to the download, which fetches it first, and waits. The session ends
 * on its own when its data is moved, verified anew or deleted, and when the player goes silent.
 *
 * v1 plays one file per session: subtitles kept beside the video and the next file of an item
 * are not opened by it.
 */
export class MediaSessions {
	private readonly deps: MediaSessionsDeps;
	private readonly limits: MediaLimits;
	private readonly sessions = new Map<string, Session>();
	/** Ends of sessions still closing their files; shutdown waits for them. */
	private readonly settling = new Set<Promise<void>>();
	private readonly leaseTimer: ReturnType<typeof setInterval>;
	private lastTick = Date.now();

	constructor(deps: MediaSessionsDeps) {
		this.deps = deps;
		this.limits = { ...MEDIA_LIMITS, ...deps.limits };
		this.leaseTimer = setInterval(() => this.checkLeases(), Math.min(1000, this.limits.leaseMs / 2));
		this.leaseTimer.unref?.();
	}

	/** Open a session on one file of a stored LISH. */
	async open(request: MediaOpenRequest): Promise<MediaSessionInfo> {
		const { lishID, fileIndex, mode } = request;
		if (typeof lishID !== 'string' || !MEDIA_MODES.includes(mode)) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, 'media.open');
		if (!Number.isSafeInteger(fileIndex) || fileIndex < 0) throw new CodedError(ErrorCodes.INVALID_FILE_INDEX, String(fileIndex));
		// Owning the LISH for the start: an import or delete of it is either over or waits.
		return withLISHOwnership(lishID, async () => {
			if (this.sessions.size >= this.limits.maxSessions) throw new CodedError(ErrorCodes.MEDIA_TOO_MANY_SESSIONS, String(this.limits.maxSessions));
			const lish = this.deps.dataServer.get(lishID);
			if (!lish) throw new CodedError(ErrorCodes.LISH_NOT_FOUND, lishID);
			const file = lish.files?.[fileIndex];
			if (!file) throw new CodedError(ErrorCodes.INVALID_FILE_INDEX, String(fileIndex));
			const use = useDataset(lishID);
			if (!use) throw new CodedError(ErrorCodes.DATASET_BUSY, lishID);
			try {
				const acquired = await this.deps.source.acquire(lishID as LISHid, mode);
				await acquired.download?.prepareFile(fileIndex);
				if (use.signal.aborted) throw new CodedError(ErrorCodes.DATASET_BUSY, lishID);
				const session: Session = {
					id: crypto.randomUUID(),
					lishID: lishID as LISHid,
					fileIndex,
					path: file.path,
					size: file.size,
					checksums: file.checksums,
					chunkSize: lish.chunkSize,
					mode: acquired.mode,
					download: acquired.download,
					use,
					reader: this.deps.dataServer.createChunkReader(),
					ended: new AbortController(),
					aheadKey: {},
					endReason: undefined,
					lastSeen: Date.now(),
					activeReads: 0,
					waitingReads: 0,
					bytesRead: 0,
					stalled: false,
					settled: false,
				};
				this.sessions.set(session.id, session);
				use.signal.addEventListener('abort', () => this.end(session, ErrorCodes.MEDIA_SOURCE_CHANGED), { once: true });
				return { sessionID: session.id, lishID, fileIndex, mode: session.mode, path: session.path, size: session.size, temporary: false, leaseMs: this.limits.leaseMs };
			} catch (error) {
				use.release();
				if (!this.hasSession(lishID as LISHid)) await this.deps.source.release(lishID as LISHid).catch(() => {});
				throw error;
			}
		});
	}

	/**
	 * Read from a session's file. Returns at most `length` bytes from `offset`, never past the end
	 * of the chunk the offset is in and never more than `maxReadBytes`; an empty array at or after
	 * the end of the file. Waits for a chunk that is not stored yet; the wait ends with the data,
	 * with `signal`, or with the session (then the error says why it ended).
	 */
	async read(sessionID: string, offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
		const session = this.sessions.get(sessionID);
		if (!session) throw new CodedError(ErrorCodes.MEDIA_SESSION_NOT_FOUND, sessionID);
		if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length <= 0) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, 'media read range');
		if (offset >= session.size) return EMPTY;
		const { dataServer } = this.deps;
		const chunkIndex = Math.floor(offset / session.chunkSize);
		const chunkID = session.checksums[chunkIndex] as ChunkID;
		const from = offset - chunkIndex * session.chunkSize;
		const chunkLength = Math.min(session.chunkSize, session.size - chunkIndex * session.chunkSize);
		const want = Math.min(length, this.limits.maxReadBytes, chunkLength - from);
		const key = {};
		session.activeReads++;
		session.lastSeen = Date.now();
		try {
			for (;;) {
				if (session.endReason) throw new CodedError(session.endReason, sessionID);
				signal?.throwIfAborted();
				if (dataServer.isChunkDownloaded(session.lishID, chunkID)) {
					const data = await session.reader.getChunk(session.lishID, chunkID, { from, length: want });
					if (session.endReason) throw new CodedError(session.endReason, sessionID);
					if (data instanceof Uint8Array) {
						session.bytesRead += data.length;
						this.setStalled(session, false);
						this.lookAhead(session, chunkIndex);
						return data;
					}
					// A file that vanished had its chunks reset and is fetched again; the read waits for that.
					// Data that cannot be read at all is not what the session was opened on any more.
					if (data === 'io_error' || data === 'lish_not_found') this.end(session, ErrorCodes.MEDIA_SOURCE_CHANGED);
				}
				// Nothing downloads this LISH, so a chunk that is not here will not come.
				if (!session.download) this.end(session, ErrorCodes.MEDIA_SOURCE_CHANGED);
				if (session.endReason) throw new CodedError(session.endReason, sessionID);
				session.waitingReads++;
				try {
					await this.waitForChunk(session, key, chunkIndex, chunkID, signal);
				} finally {
					session.waitingReads--;
				}
			}
		} finally {
			session.download?.demand.clear(key);
			session.activeReads--;
			session.lastSeen = Date.now();
			if (session.endReason && session.activeReads === 0) this.settle(session);
		}
	}

	/** The player is still there. */
	keepalive(sessionID: string): void {
		const session = this.sessions.get(sessionID);
		if (!session) throw new CodedError(ErrorCodes.MEDIA_SESSION_NOT_FOUND, sessionID);
		session.lastSeen = Date.now();
	}

	status(sessionID: string): MediaSessionStatus {
		const session = this.sessions.get(sessionID);
		if (!session) throw new CodedError(ErrorCodes.MEDIA_SESSION_NOT_FOUND, sessionID);
		return { sessionID, state: session.stalled ? 'stalled' : session.waitingReads > 0 ? 'waiting' : 'ready', bytesRead: session.bytesRead };
	}

	/** Close a session on the player's request. Its reads end; no event is sent. Closing twice is fine. */
	close(sessionID: string): void {
		const session = this.sessions.get(sessionID);
		if (session) this.end(session, ErrorCodes.MEDIA_SESSION_NOT_FOUND, false);
	}

	/** Whether a session exists; the transport checks it before it answers a request with a body. */
	has(sessionID: string): boolean {
		return this.sessions.has(sessionID);
	}

	/** Size and path of a session's file, for the transport's headers. */
	describe(sessionID: string): { size: number; path: string } {
		const session = this.sessions.get(sessionID);
		if (!session) throw new CodedError(ErrorCodes.MEDIA_SESSION_NOT_FOUND, sessionID);
		return { size: session.size, path: session.path };
	}

	/** End every session and wait until their files are closed. */
	async shutdown(): Promise<void> {
		clearInterval(this.leaseTimer);
		for (const session of [...this.sessions.values()]) this.end(session, ErrorCodes.MEDIA_SESSION_NOT_FOUND, false);
		while (this.settling.size > 0) await Promise.allSettled([...this.settling]);
	}

	private hasSession(lishID: LISHid): boolean {
		for (const session of this.sessions.values()) if (session.lishID === lishID) return true;
		return false;
	}

	/** Wait until the chunk is recorded as stored, the read is cancelled or the session ends. */
	private waitForChunk(session: Session, key: object, chunkIndex: number, chunkID: ChunkID, signal: AbortSignal | undefined): Promise<void> {
		const { dataServer } = this.deps;
		const download = session.download!;
		return new Promise(resolve => {
			let tick: ReturnType<typeof setInterval> | undefined;
			const done = (): void => {
				removeStored();
				clearInterval(tick);
				session.ended.signal.removeEventListener('abort', done);
				signal?.removeEventListener('abort', done);
				resolve();
			};
			const removeStored = dataServer.onChunkStored((lishID, stored) => {
				if (lishID === session.lishID && stored === chunkID) done();
			});
			// Listening before this check: a chunk stored in between still ends the wait.
			if (dataServer.isChunkDownloaded(session.lishID, chunkID) || session.ended.signal.aborted || signal?.aborted) return done();
			session.ended.signal.addEventListener('abort', done, { once: true });
			signal?.addEventListener('abort', done, { once: true });
			download.demand.set(key, [chunkID], this.missingAfter(session, chunkIndex));
			download.findPeersNow();
			const started = Date.now();
			tick = setInterval(
				() => {
					// The download's own retry backs off to minutes; a waiting reader asks every second.
					download.findPeersNow();
					if (Date.now() - started >= this.limits.stallMs) this.setStalled(session, true);
				},
				Math.min(1000, this.limits.stallMs)
			);
		});
	}

	/** The next chunks after `chunkIndex` that are not stored yet, at most `readAhead` of them. */
	private missingAfter(session: Session, chunkIndex: number): ChunkID[] {
		const next = session.checksums.slice(chunkIndex + 1, chunkIndex + 1 + this.limits.readAhead) as ChunkID[];
		return next.filter(id => !this.deps.dataServer.isChunkDownloaded(session.lishID, id));
	}

	/** Keep the chunks after the last read position coming, so that playing on does not wait at every chunk. */
	private lookAhead(session: Session, chunkIndex: number): void {
		if (!session.download) return;
		const ahead = this.missingAfter(session, chunkIndex);
		if (ahead.length > 0) session.download.demand.set(session.aheadKey, [], ahead);
		else session.download.demand.clear(session.aheadKey);
	}

	private setStalled(session: Session, stalled: boolean): void {
		if (session.stalled === stalled || session.endReason) return;
		session.stalled = stalled;
		this.deps.emit('media:stalled', { sessionID: session.id, stalled });
	}

	private end(session: Session, reason: ErrorCode, notify = true): void {
		if (session.endReason) return;
		session.endReason = reason;
		this.sessions.delete(session.id);
		session.ended.abort();
		if (notify) this.deps.emit('media:ended', { sessionID: session.id, reason });
		if (session.activeReads === 0) this.settle(session);
	}

	/** Give back everything an ended session held, once its last read has returned. */
	private settle(session: Session): void {
		if (session.settled) return;
		session.settled = true;
		session.download?.demand.clear(session.aheadKey);
		const settling = (async (): Promise<void> => {
			try {
				await session.reader.close();
			} finally {
				session.use.release();
				if (!this.hasSession(session.lishID)) await this.deps.source.release(session.lishID).catch(error => console.error(`[Media] ${session.lishID.slice(0, 8)}: release failed`, error));
			}
		})();
		this.settling.add(settling);
		void settling.finally(() => this.settling.delete(settling));
	}

	private checkLeases(): void {
		const now = Date.now();
		// The machine slept: no message could have come, so the lease counts from the wake-up.
		const slept = now - this.lastTick > this.limits.leaseMs;
		this.lastTick = now;
		for (const session of [...this.sessions.values()]) {
			if (slept || session.activeReads > 0) session.lastSeen = now;
			else if (now - session.lastSeen > this.limits.leaseMs) this.end(session, ErrorCodes.MEDIA_LEASE_EXPIRED);
		}
	}
}
