import { CodedError, ErrorCodes, MEDIA_MODES, type ChunkID, type ErrorCode, type IStoredLISH, type LISHid, type MediaEndedEvent, type MediaMode, type MediaOpenRequest, type MediaProgressRequest, type MediaSessionInfo, type MediaSessionStatus, type MediaStalledEvent } from '@shared';
import { isBusy, useDataset, type DatasetUse } from '../api/busy.ts';
import type { ChunkReader, DataServer } from '../lish/data-server.ts';
import { withLISHOwnership } from '../lish/lish-ownership.ts';
import type { SafeDataset } from '../lish/safe-dataset-files.ts';
import type { ChunkDemand } from '../protocol/chunk-demand.ts';
import { BLOCKED_CHUNK_SECOND_ASK_MS, EDGE_BYTES } from '../protocol/constants.ts';

/** The download that feeds the sessions of one LISH, as far as they need it. */
export interface MediaDownload {
	/** Where reads say what they wait for. */
	readonly demand: ChunkDemand;
	/** Bring a file that a partial download left out onto disk. */
	prepareFile(fileIndex: number): Promise<void>;
	/** Look for peers now if none is connected; `stuck`: the read waits on its peers too long, look for more. */
	findPeersNow(stuck?: boolean): void;
	/** A destroyed download fetches nothing any more; nothing brings the same one back. */
	isDestroyed(): boolean;
	/** Paused by the user: it fetches nothing until it is resumed, and playing does not resume it. */
	isDisabled(): boolean;
	/** Peers it is connected to and can ask for chunks. */
	getPeerCount(): number;
}

/** What the transfer manager does for media sessions; it stays the only owner of downloads. */
export interface MediaSource {
	/**
	 * Start or reuse the download that feeds a session. Saving keeps a running stream as a full
	 * download. No download is returned for a LISH that is complete.
	 * Throws `MEDIA_DOWNLOAD_PAUSED` when the user paused it and `DATASET_BUSY` when it may not start.
	 */
	acquire(lishID: LISHid, mode: MediaMode): Promise<{ download?: MediaDownload; mode: MediaMode }>;
	/** The last session of a LISH ended: stop a download that ran only for it. */
	release(lishID: LISHid): Promise<void>;
	/** The user keeps data that was only being played: from now on it is an ordinary download of the whole LISH. */
	keep(lishID: LISHid): Promise<void>;
	/** Remove the files of a LISH and forget the chunks it held; the LISH itself stays. Not called while a session of it is open. */
	removeData(lishID: LISHid): Promise<void>;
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
	/**
	 * Data fetched only for playing is removed this long after its last session ended. Not at
	 * once: a session that ended because its data moved, or because the player's window was
	 * hidden for a while, is opened again on the same data.
	 */
	readonly cleanupGraceMs: number;
	/**
	 * The lease of a session while the HTTP server sends a file of it by itself (see holdSending()):
	 * its end is not told, so the session lives this long after the last sign of life, not for ever.
	 */
	readonly sendingLeaseMs: number;
	/**
	 * How much of the start and of the end of a file a session asks for when it opens; see
	 * wantEdges(). Always at least the first and the last chunk.
	 */
	readonly edgeBytes: number;
}

export const MEDIA_LIMITS: MediaLimits = { leaseMs: 10_000, stallMs: 5000, maxSessions: 4, maxReadBytes: 1024 * 1024, readAhead: 2, cleanupGraceMs: 120_000, sendingLeaseMs: 300_000, edgeBytes: EDGE_BYTES };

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
	/** What the session asks of its download from the moment it opens; see wantEdges(). */
	readonly edgeKey: object;
	endReason: ErrorCode | undefined;
	lastSeen: number;
	activeReads: number;
	/** Responses a transport is sending from this session right now; see hold(). */
	held: number;
	/** Files the HTTP server may still be sending from this session; see holdSending(). */
	sending: number;
	/** Reads that wait for a chunk right now. */
	waitingReads: number;
	bytesRead: number;
	stalled: boolean;
	/** The last stall reported came from a paused download. */
	paused: boolean;
	settled: boolean;
	/** Resolves the promise that stands for this session's end in `settling`; set when it ends. */
	finished?: () => void;
}

const EMPTY = new Uint8Array(0);
/** Playing goes on where it stopped only from this many seconds in, and only this far before the end. */
const RESUME_AFTER_S = 5;
const RESUME_BEFORE_END_S = 10;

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
	/** Opens past the limit check and not yet recorded; they count against the limit. */
	private readonly opening = new Set<Promise<MediaSessionInfo>>();
	private closed = false;
	private draining = 0;
	/** Ends of sessions still closing their files; shutdown waits for them. */
	private readonly settling = new Set<Promise<void>>();
	/** Removals of temporary data waiting for their time, by LISH. */
	private readonly cleanupTimers = new Map<LISHid, ReturnType<typeof setTimeout>>();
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
		if (this.closed || this.draining) throw new CodedError(ErrorCodes.DATASET_BUSY, lishID);
		if (this.sessions.size + this.opening.size >= this.limits.maxSessions) throw new CodedError(ErrorCodes.MEDIA_TOO_MANY_SESSIONS, String(this.limits.maxSessions));
		// Owning the LISH for the start: an import or delete of it is either over or waits.
		const opening = withLISHOwnership(lishID, async () => {
			if (this.closed || this.draining) throw new CodedError(ErrorCodes.DATASET_BUSY, lishID);
			const lish = this.deps.dataServer.get(lishID);
			if (!lish) throw new CodedError(ErrorCodes.LISH_NOT_FOUND, lishID);
			const file = lish.files?.[fileIndex];
			if (!file) throw new CodedError(ErrorCodes.INVALID_FILE_INDEX, String(fileIndex));
			if (this.deps.dataServer.getMediaState(lishID as LISHid) === 'deleting') throw new CodedError(ErrorCodes.MEDIA_DELETING, lishID);
			const use = useDataset(lishID);
			if (!use) throw new CodedError(ErrorCodes.DATASET_BUSY, lishID);
			try {
				this.cancelCleanup(lishID as LISHid);
				await this.markTemporary(lish, mode);
				const acquired = await this.deps.source.acquire(lishID as LISHid, mode).catch(error => {
					// A stopped download stays stopped, and a file of it that is already whole needs none.
					if (error instanceof CodedError && error.code === ErrorCodes.MEDIA_DOWNLOAD_PAUSED && file.checksums.every(id => this.deps.dataServer.isChunkDownloaded(lishID as LISHid, id as ChunkID))) return { mode: 'save' as const, download: undefined };
					throw error;
				});
				await acquired.download?.prepareFile(fileIndex);
				if (this.closed || this.draining || use.signal.aborted) throw new CodedError(ErrorCodes.DATASET_BUSY, lishID);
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
					edgeKey: {},
					endReason: undefined,
					lastSeen: Date.now(),
					activeReads: 0,
					held: 0,
					sending: 0,
					waitingReads: 0,
					bytesRead: 0,
					stalled: false,
					paused: false,
					settled: false,
				};
				this.sessions.set(session.id, session);
				use.signal.addEventListener('abort', () => this.end(session, ErrorCodes.MEDIA_SOURCE_CHANGED), { once: true });
				this.wantEdges(session);
				const temporary = this.deps.dataServer.getMediaState(lishID as LISHid) === 'temporary';
				const resume = this.deps.dataServer.getPlayProgress(lishID as LISHid, session.path);
				return { sessionID: session.id, lishID, fileIndex, mode: session.mode, path: session.path, size: session.size, temporary, leaseMs: this.limits.leaseMs, resume };
			} catch (error) {
				use.release();
				if (!this.hasSession(lishID as LISHid)) {
					await this.deps.source.release(lishID as LISHid).catch(() => {});
					this.scheduleCleanup(lishID as LISHid);
				}
				throw error;
			}
		});
		this.opening.add(opening);
		try {
			return await opening;
		} finally {
			this.opening.delete(opening);
		}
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
					signal?.throwIfAborted();
					if (data instanceof Uint8Array) {
						session.bytesRead += data.length;
						// Another read of the player may still wait; the stall ends with the last one.
						if (session.waitingReads === 0) this.setStalled(session, false);
						this.lookAhead(session, chunkIndex);
						return data;
					}
					// A file that vanished had its chunks reset and is fetched again; the read waits for that.
					// Data that cannot be read at all is not what the session was opened on any more.
					if (data === 'io_error' || data === 'lish_not_found') this.end(session, ErrorCodes.MEDIA_SOURCE_CHANGED);
				}
				// Nothing downloads this LISH, so a chunk that is not here will not come.
				if (!session.download) this.end(session, ErrorCodes.MEDIA_SOURCE_CHANGED);
				else if (session.download.isDestroyed()) this.end(session, ErrorCodes.MEDIA_DOWNLOAD_STOPPED);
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
			if (signal?.aborted && session.waitingReads === 0) this.setStalled(session, false);
			session.lastSeen = Date.now();
			if (session.endReason && session.activeReads === 0) this.settle(session);
		}
	}

	/**
	 * The HTTP server sends a file of the session by itself, and only a dropped connection is told,
	 * not the end of sending. Until the returned release, a player with a full buffer that stops
	 * reading keeps the session alive like with hold(), but only for `sendingLeaseMs` after the last
	 * sign of life: one that went away after it got the whole rest does not keep it for ever.
	 */
	holdSending(sessionID: string): () => void {
		const session = this.sessions.get(sessionID);
		if (!session) throw new CodedError(ErrorCodes.MEDIA_SESSION_NOT_FOUND, sessionID);
		session.sending++;
		session.lastSeen = Date.now();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			session.sending--;
			session.lastSeen = Date.now();
		};
	}

	/**
	 * The session's file on disk when every chunk from `offset` to its end is stored, for a transport
	 * that sends the rest as the file itself, with its length known up front (see DataServer.filePath).
	 * `null` while a part is missing or when the file cannot be handed over that way.
	 */
	async storedPath(sessionID: string, offset: number): Promise<string | null> {
		const session = this.sessions.get(sessionID);
		if (!session || session.endReason) return null;
		const { dataServer } = this.deps;
		// One query for a LISH that has every chunk; one per chunk of the rest only while it downloads.
		if (!dataServer.isComplete(session.lishID)) {
			for (let index = Math.floor(offset / session.chunkSize); index < session.checksums.length; index++) {
				if (!dataServer.isChunkDownloaded(session.lishID, session.checksums[index] as ChunkID)) return null;
			}
		}
		return dataServer.filePath(session.lishID, session.path, session.size);
	}

	/**
	 * A transport is sending a response from the session: until the returned release is called the
	 * lease does not run out. A player with a full buffer stops reading but keeps the connection
	 * open, and one that only speaks HTTP sends no keepalive. Releasing twice is fine.
	 */
	hold(sessionID: string): () => void {
		const session = this.sessions.get(sessionID);
		if (!session) throw new CodedError(ErrorCodes.MEDIA_SESSION_NOT_FOUND, sessionID);
		session.held++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			session.held--;
			session.lastSeen = Date.now();
		};
	}

	/** The player is still there. */
	keepalive(sessionID: string): void {
		const session = this.sessions.get(sessionID);
		if (!session) throw new CodedError(ErrorCodes.MEDIA_SESSION_NOT_FOUND, sessionID);
		session.lastSeen = Date.now();
	}

	/**
	 * The player says where it is and which tracks are chosen; kept for the next time the file is
	 * played. A position in the first seconds or the last ones means "from the beginning": nobody
	 * wants to be put back to the closing titles or to the second before the first picture.
	 */
	progress(request: MediaProgressRequest): void {
		const { sessionID, position, duration, audio, subtitles } = request;
		const session = this.sessions.get(sessionID);
		if (!session) throw new CodedError(ErrorCodes.MEDIA_SESSION_NOT_FOUND, sessionID);
		const track = (value: unknown): value is number | null => value === null || (Number.isSafeInteger(value) && (value as number) >= 0);
		if (!Number.isFinite(position) || position < 0 || !Number.isFinite(duration) || duration < 0 || !track(audio) || !track(subtitles)) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, 'media.progress');
		session.lastSeen = Date.now();
		const resumable = position >= RESUME_AFTER_S && position <= duration - RESUME_BEFORE_END_S;
		this.deps.dataServer.setPlayProgress(session.lishID, session.path, { position: resumable ? position : null, audio, subtitles });
	}

	status(sessionID: string): MediaSessionStatus {
		const session = this.sessions.get(sessionID);
		if (!session) throw new CodedError(ErrorCodes.MEDIA_SESSION_NOT_FOUND, sessionID);
		const download = session.download;
		const canFetch = !!download && !download.isDestroyed() && !download.isDisabled() && download.getPeerCount() > 0;
		return { sessionID, state: session.stalled ? 'stalled' : session.waitingReads > 0 ? 'waiting' : 'ready', bytesRead: session.bytesRead, stored: this.storedRanges(session), canFetch };
	}

	/** Byte ranges of the session's file stored on this node, adjacent chunks joined. */
	private storedRanges(session: Session): Array<[number, number]> {
		const have = this.deps.dataServer.getHaveChunks(session.lishID);
		if (have === 'all') return session.size > 0 ? [[0, session.size]] : [];
		const ranges: Array<[number, number]> = [];
		session.checksums.forEach((checksum, index) => {
			if (!have.has(checksum as ChunkID)) return;
			const start = index * session.chunkSize;
			const end = Math.min(session.size, start + session.chunkSize);
			const last = ranges[ranges.length - 1];
			if (last && last[1] === start) last[1] = end;
			else ranges.push([start, end]);
		});
		return ranges;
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

	/**
	 * Keep data that was fetched only for playing: it becomes the user's download of the whole
	 * LISH and nothing removes it on its own any more. Throws `MEDIA_DELETING` when its removal
	 * has already started. A LISH that holds nothing and is not wanted (its played data already
	 * removed) is downloaded; ordinary data is kept as it is.
	 */
	async setKeep(lishID: LISHid): Promise<void> {
		const { dataServer } = this.deps;
		await withLISHOwnership(lishID, async () => {
			if (!dataServer.get(lishID)) throw new CodedError(ErrorCodes.LISH_NOT_FOUND, lishID);
			const state = dataServer.getMediaState(lishID);
			if (state === 'deleting') throw new CodedError(ErrorCodes.MEDIA_DELETING, lishID);
			if (isBusy(lishID)) throw new CodedError(ErrorCodes.DATASET_BUSY, lishID);
			if (state === null) {
				if (!this.wanted(lishID) && dataServer.getMissingChunks(lishID).length === dataServer.getAllChunkCount(lishID)) await this.deps.source.keep(lishID);
				return;
			}
			// Whoever changes the state first has decided; a removal that got there is not undone.
			if (state !== 'kept' && !dataServer.changeMediaState(lishID, 'temporary', 'kept')) throw new CodedError(ErrorCodes.MEDIA_DELETING, lishID);
			this.cancelCleanup(lishID);
			// Keep ownership until the last player can release the download without stopping it.
			await this.deps.source.keep(lishID);
		});
	}

	/**
	 * After a start: finish removals that were under way and remove temporary data left from the
	 * last run. No session survives a restart, so nothing is waited for; what the user asked to
	 * keep, download or share in the meantime stays.
	 */
	async resume(): Promise<void> {
		for (const lishID of this.deps.dataServer.getLishsInMediaState('deleting')) await this.finishRemoval(lishID);
		for (const lishID of this.deps.dataServer.getLishsInMediaState('temporary')) await this.cleanup(lishID);
	}

	/**
	 * End every session and wait until their files are closed and their downloads released. For a
	 * reset that takes the transfers and the stored LISHs away; sessions can be opened again after.
	 */
	async endAll(reason: ErrorCode = ErrorCodes.MEDIA_SOURCE_CHANGED): Promise<void> {
		this.draining++;
		try {
			for (const session of [...this.sessions.values()]) this.end(session, reason, !this.closed);
			await Promise.allSettled([...this.opening]);
			while (this.settling.size > 0) await Promise.allSettled([...this.settling]);
		} finally {
			this.draining--;
		}
	}

	/** End every session for good, without events, and wait until their files are closed. */
	async shutdown(): Promise<void> {
		this.closed = true;
		clearInterval(this.leaseTimer);
		for (const timer of this.cleanupTimers.values()) clearTimeout(timer);
		this.cleanupTimers.clear();
		await this.endAll(ErrorCodes.MEDIA_SESSION_NOT_FOUND);
	}

	private hasSession(lishID: LISHid): boolean {
		for (const session of this.sessions.values()) if (session.lishID === lishID) return true;
		return false;
	}

	/**
	 * A LISH that is played without being saved and has nothing on disk yet gets only what is
	 * played: every file is left out here, and the one to play is brought onto disk afterwards by
	 * the download (prepareFile), which also gives it the content other files already hold. A
	 * LISH that holds a chunk, has a file on disk or is being downloaded on the user's request is
	 * theirs as a whole and stays so.
	 *
	 * Such data is also marked temporary, to be removed after its last session — unless the user
	 * shares the LISH: what they chose to offer to others is not taken away behind their back.
	 */
	private async markTemporary(lish: IStoredLISH, mode: MediaMode): Promise<void> {
		const { dataServer } = this.deps;
		const lishID = lish.id as LISHid;
		if (mode !== 'stream' || dataServer.getMediaState(lishID) !== null || dataServer.getUnpreparedFiles(lishID).length > 0) return;
		if (dataServer.getDownloadEnabledLishs().has(lishID) || dataServer.getMissingChunks(lishID).length < dataServer.getAllChunkCount(lishID) || (await this.hasFilesOnDisk(lish))) return;
		// A user can start downloading or select another directory while the disk is checked.
		if (dataServer.getDownloadEnabledLishs().has(lishID) || dataServer.get(lishID)?.directory !== lish.directory) return;
		dataServer.setFilesPrepared(lishID, false);
		if (!dataServer.getUploadEnabledLishs().has(lishID)) dataServer.changeMediaState(lishID, null, 'temporary');
	}

	/** Whether the user asked for this LISH to be downloaded or shared; the stored intent, running or not. */
	private wanted(lishID: LISHid): boolean {
		return this.deps.dataServer.getDownloadEnabledLishs().has(lishID) || this.deps.dataServer.getUploadEnabledLishs().has(lishID);
	}

	private async hasFilesOnDisk(lish: IStoredLISH): Promise<boolean> {
		if (!lish.directory) return false;
		let dataset: SafeDataset | undefined;
		try {
			dataset = await this.deps.dataServer.openDataset(lish.id as LISHid);
			await dataset.prepare(lish, { reserve: false, writable: false });
			for (const file of lish.files ?? []) if (await dataset.statFile(file.path)) return true;
			return false;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
			throw error;
		} finally {
			await dataset?.close();
		}
	}

	private cancelCleanup(lishID: LISHid): void {
		clearTimeout(this.cleanupTimers.get(lishID));
		this.cleanupTimers.delete(lishID);
	}

	/** Remove the temporary data of a LISH once the grace period after its last session is over. */
	private scheduleCleanup(lishID: LISHid): void {
		if (this.closed || this.deps.dataServer.getMediaState(lishID) !== 'temporary') return;
		this.cancelCleanup(lishID);
		const timer = setTimeout(() => {
			this.cleanupTimers.delete(lishID);
			this.cleanup(lishID).catch(error => console.error(`[Media] ${lishID.slice(0, 8)}: cleanup failed`, error));
		}, this.limits.cleanupGraceMs);
		timer.unref?.();
		this.cleanupTimers.set(lishID, timer);
	}

	/**
	 * Remove temporary data nobody uses. Everything that would keep it is checked again here,
	 * with the LISH owned: an open session, and what the user asked for since (download, sharing,
	 * keeping). The cleanup never ends a session or a transfer to make room for itself.
	 */
	private async cleanup(lishID: LISHid): Promise<void> {
		const { dataServer } = this.deps;
		const removing = await withLISHOwnership(lishID, () => !this.hasSession(lishID) && !this.wanted(lishID) && dataServer.changeMediaState(lishID, 'temporary', 'deleting'));
		if (removing) await this.finishRemoval(lishID);
	}

	/** Carry out a removal that was decided (state `deleting`); also what a restart finishes. */
	private async finishRemoval(lishID: LISHid): Promise<void> {
		const { dataServer } = this.deps;
		await this.deps.source.removeData(lishID);
		dataServer.setFilesPrepared(lishID, true);
		dataServer.changeMediaState(lishID, 'deleting', null);
		console.log(`[Media] ${lishID.slice(0, 8)}: temporary data removed`);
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
					// Woken so that the read finds the download gone and ends the session.
					if (download.isDestroyed()) return done();
					// The download's own retry backs off to minutes; a waiting reader asks every second.
					download.findPeersNow(Date.now() - started >= BLOCKED_CHUNK_SECOND_ASK_MS);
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

	/**
	 * Ask the download for the start and the end of the file (`edgeBytes` of each) as soon as the session opens. A
	 * player reads the start, and for many files the end right after it (the index of an MP4 written
	 * in one pass, the cues of a Matroska file); its first request comes a second or two after the
	 * open, and a download of the whole LISH has by then sent a full window of other requests that
	 * the wanted chunk would wait behind (measured: 13.6 s to the first picture instead of 4.1 s).
	 * The demand also makes the session known to the download before its first read.
	 */
	private wantEdges(session: Session): void {
		if (!session.download) return;
		const edges = this.missingEdges(session);
		if (edges.length === 0) return;
		session.download.demand.set(session.edgeKey, [], edges);
		session.download.findPeersNow();
	}

	/** The chunks at the start and at the end of the session's file (`edgeBytes` of each) that are not stored yet. */
	private missingEdges(session: Session): ChunkID[] {
		const count = Math.max(1, Math.ceil(this.limits.edgeBytes / session.chunkSize));
		const edges = new Set([...session.checksums.slice(0, count), ...session.checksums.slice(-count)] as ChunkID[]);
		return [...edges].filter(id => !this.deps.dataServer.isChunkDownloaded(session.lishID, id));
	}

	/** Keep the chunks after the last read position coming, so that playing on does not wait at every chunk. */
	private lookAhead(session: Session, chunkIndex: number): void {
		if (!session.download) return;
		// Set also when nothing ahead is missing: the session stays known to the download, which keeps
		// few requests in flight while something plays. A seek would otherwise wait behind a full window.
		session.download.demand.set(session.aheadKey, [], this.missingAfter(session, chunkIndex));
		// The edges asked for at the open are there: nothing stale stays in the demand.
		if (this.missingEdges(session).length === 0) session.download.demand.clear(session.edgeKey);
	}

	private setStalled(session: Session, stalled: boolean): void {
		// Said apart so the player can tell the user why it waits: a paused download waits for them.
		const paused = stalled && session.download?.isDisabled() === true;
		if ((session.stalled === stalled && session.paused === paused) || session.endReason) return;
		session.stalled = stalled;
		session.paused = paused;
		this.deps.emit('media:stalled', { sessionID: session.id, stalled, ...(paused ? { paused: true as const } : {}) });
	}

	private end(session: Session, reason: ErrorCode, notify = true): void {
		if (session.endReason) return;
		session.endReason = reason;
		this.sessions.delete(session.id);
		// Counted as settling from here on, not only once its last read has returned: whoever waits
		// for the sessions to be gone must also wait for a read that is still on its way out.
		const settling = new Promise<void>(resolve => (session.finished = resolve));
		this.settling.add(settling);
		void settling.finally(() => this.settling.delete(settling));
		session.ended.abort();
		if (notify) this.deps.emit('media:ended', { sessionID: session.id, reason });
		if (session.activeReads === 0) this.settle(session);
	}

	/** Give back everything an ended session held, once its last read has returned. */
	private settle(session: Session): void {
		if (session.settled) return;
		session.settled = true;
		session.download?.demand.clear(session.aheadKey);
		session.download?.demand.clear(session.edgeKey);
		void (async (): Promise<void> => {
			try {
				await session.reader.close();
			} finally {
				session.use.release();
				// An opening player may already be using this download without a session ID yet.
				await withLISHOwnership(session.lishID, async () => {
					if (this.hasSession(session.lishID)) return;
					await this.deps.source.release(session.lishID).catch(error => console.error(`[Media] ${session.lishID.slice(0, 8)}: release failed`, error));
					this.scheduleCleanup(session.lishID);
				});
				session.finished?.();
			}
		})();
	}

	private checkLeases(): void {
		const now = Date.now();
		// The machine slept: no message could have come, so the lease counts from the wake-up.
		const slept = now - this.lastTick > this.limits.leaseMs;
		this.lastTick = now;
		for (const session of [...this.sessions.values()]) {
			if (slept || session.activeReads > 0 || session.held > 0) session.lastSeen = now;
			else if (now - session.lastSeen > (session.sending > 0 ? Math.max(this.limits.leaseMs, this.limits.sendingLeaseMs) : this.limits.leaseMs)) this.end(session, ErrorCodes.MEDIA_LEASE_EXPIRED);
		}
	}
}
