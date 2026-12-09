import { Mutex } from 'async-mutex';
import { type ChunkID, type IStoredLISH, type LISHid, CodedError, ErrorCodes, expectedChunkLength } from '@shared';
import { DataServer, type MissingChunk } from '../lish/data-server.ts';
import { LISHClient, type HaveChunks } from './lish-protocol.ts';
import { downloadLimiter } from './speed-limiter.ts';
import { ByteBudget, chunkInflightBudget } from './inflight-budget.ts';
import { BLOCKED_CHUNK_SECOND_ASK_MS, CHUNK_WINDOW_MAX_REQUESTS, EDGE_BYTES } from './constants.ts';
import { DEFAULT_CHUNK_WINDOW_BYTES, networkSetting } from '../settings.ts';
import { recordDownloadBytes, touchPeer } from './peer-tracker.ts';
import { trace } from '../logger.ts';
import { PeerManager } from './peer-manager.ts';
import { PauseController } from './pause-controller.ts';
import { ProgressReporter, type FileProgressEntry } from './progress-reporter.ts';
import { FileAllocator, type AllocationProgress } from './file-allocator.ts';
import type { DatasetRoot } from '../lish/safe-dataset-files.ts';
import { DatasetWriteScope } from '../lish/dataset-write-scope.ts';
import { checksumBytes } from '../lish/checksum.ts';
import type { ChunkDemand } from './chunk-demand.ts';
/**
 * Bytes the in-flight budget holds for a chunk: its exact length from the manifest, or a whole
 * chunk size for one the manifest does not place. Shared by the request and by the check made
 * before any request, so the two cannot disagree about what fits.
 */
function reservedLength(lish: IStoredLISH, chunk: MissingChunk): number {
	const length = expectedChunkLength(lish, chunk.fileIndex, chunk.chunkIndex);
	return length >= 0 ? length : lish.chunkSize;
}

/**
 * The order a download fetches missing chunks in: first the start and the end of every file
 * ({@link EDGE_BYTES} of each), then the rest from the start. Whoever downloads a video, and
 * whoever downloads from them before they have it all, can then play it from the first chunks on.
 */
export function edgesFirst(lish: Pick<IStoredLISH, 'chunkSize' | 'files'>, missing: readonly MissingChunk[]): MissingChunk[] {
	const edge = Math.max(1, Math.ceil(EDGE_BYTES / lish.chunkSize));
	const isEdge = (chunk: MissingChunk): boolean => {
		const count = lish.files?.[chunk.fileIndex]?.checksums.length ?? 0;
		return chunk.chunkIndex < edge || chunk.chunkIndex >= count - edge;
	};
	return [...missing.filter(isEdge), ...missing.filter(chunk => !isEdge(chunk))];
}

/**
 * Chunk requests to pipeline to one peer: as many chunks as fit in `network.chunkWindowBytes`,
 * at least one and at most {@link CHUNK_WINDOW_MAX_REQUESTS}.
 */
export function pipelineDepth(chunkSize: number): number {
	const configured = networkSetting('chunkWindowBytes');
	const windowBytes = typeof configured === 'number' && Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_CHUNK_WINDOW_BYTES;
	return Math.max(1, Math.min(CHUNK_WINDOW_MAX_REQUESTS, Math.floor(windowBytes / Math.max(1, chunkSize))));
}

/**
 * How fast one peer delivers, measured over a second or more at a time while it has requests
 * outstanding. A single arrival says little: the first chunks of a stream come at once, whatever
 * the speed that follows, and one such arrival taken at its word would pass for a very fast peer.
 */
export class PeerSpeed {
	private since = 0;
	private bytes = 0;
	/** The current window is the first after requests started again; it holds the burst and is not used. */
	private warming = true;
	/** The last measure; 0 until there is one. */
	bytesPerSecond = 0;

	/** A request goes to a peer that had none outstanding: the measure starts over from here. */
	start(now: number): void {
		this.restart(now);
		this.warming = true;
	}

	/** A chunk of `bytes` arrived. */
	arrived(bytes: number, now: number): void {
		this.bytes += bytes;
		const elapsed = now - this.since;
		if (elapsed < 1000) return;
		if (!this.warming) this.bytesPerSecond = (this.bytes * 1000) / elapsed;
		this.warming = false;
		this.restart(now);
	}

	private restart(now: number): void {
		this.since = now;
		this.bytes = 0;
	}
}

/**
 * Chunk requests to keep with one peer while something is played from the download: about two
 * seconds of the peer's speed, two requests until it is known, never more than `configured`.
 * A chunk asked for after a seek arrives behind everything already requested on the stream.
 */
export function playingDepth(configured: number, bytesPerSecond: number, chunkSize: number): number {
	return Math.max(1, Math.min(configured, bytesPerSecond > 0 ? Math.floor((2 * bytesPerSecond) / chunkSize) : 2));
}

export interface RetryInfo {
	errorCode: string;
	errorDetail?: string;
	retryCount: number;
	maxRetries: number;
	resolved?: boolean;
}
/**
 * All external dependencies the ChunkDownloader needs. The Downloader
 * (orchestrator) is the sole construction site and keeps itself as the single
 * source of truth for `disabled`/`destroyed`/`lish`/etc. \u2014 we read them via
 * callbacks so refactoring these two files doesn't split the truth.
 */
export interface ChunkDownloaderDeps {
	readonly lishID: LISHid;
	readonly downloadDir: string;
	readonly datasetRoot?: DatasetRoot | string;
	/** Aborted on Downloader.destroy() — forwarded to long-running FileAllocator ops. */
	readonly abortSignal: AbortSignal;
	readonly dataServer: DataServer;
	readonly peerManager: PeerManager;
	readonly pauseController: PauseController;
	readonly progressReporter: ProgressReporter;
	readonly fileAllocator: FileAllocator;
	/** Budget of in-flight chunk bytes; the process-wide one unless a test supplies its own. */
	readonly inflightBudget?: ByteBudget;
	/** Lazy accessor: the Downloader may replace `this.lish` when a manifest arrives mid-flight. */
	getLish(): IStoredLISH;
	isDestroyed(): boolean;
	isDisabled(): boolean;
	/** Transition Downloader to error state (fatal: corrupt limit, reloc limit, write retry limit, unknown write error). */
	onSetError(code: string, detail?: string): void;
	/** FE retry/resolved notification (ENOENT recovery, disk-full, write-retry). */
	onRetry?: (info: RetryInfo) => void;
	/** Shared with doWork Phase 2: wraps FileAllocator progress into onProgress shape. */
	emitAllocProgress(p: AllocationProgress, totalChunks: number): void;
	/**
	 * The connection to a peer was lost mid-transfer (stream reset, read timeout). The peer
	 * left the PeerManager without quarantine; the Downloader decides whether to reconnect.
	 */
	onPeerConnectionLost?(peerID: string): void;
	/** A chunk from this peer passed verification and was stored. */
	onChunkVerified?(peerID: string): void;
	/** The peer announced (HAVE) that it holds this LISH. */
	announcedHave?(peerID: string): boolean;
	/** Chunks readers of this LISH wait for; they are fetched before the queue. Absent: nothing is being played. */
	readonly demand?: ChunkDemand;
}

/**
 * Core chunk-transfer engine. Owns the per-lish retry state (file re-alloc
 * attempts, write retry count, debug not-available set), the in-flight
 * peer-loop orchestration, and the two recovery paths (ENOENT / disk-full).
 *
 * Lifetime = one ChunkDownloader per Downloader (per LISH). `run()` may be
 * called multiple times by doWork; retry counters persist so the limits
 * (MAX_FILE_REALLOC=3, MAX_WRITE_RETRIES=5) span a whole user session, not
 * just one peerLoop batch. `resetRetryState()` is called from Downloader.enable()
 * when the user consciously resumes a failed download.
 */
export class ChunkDownloader {
	private readonly deps: ChunkDownloaderDeps;
	private fileReallocAttempts = new Map<number, number>();
	private fileReallocInProgress = new Set<number>();
	private writeRetryCount = 0;
	private notAvailableLoggedPeers = new Set<string>(); // debug: track first not_available per peer
	private peerHaveUpdates = new Map<string, { version: number; chunks: HaveChunks }>();
	/** Set while a run is under way: takes up work that appeared since the run began. */
	private refreshRun: (() => void) | undefined;

	private static readonly MAX_CORRUPT_CHUNKS = 3; // max corrupted chunks before banning peer
	private static readonly MAX_FILE_REALLOC = 3;
	private static readonly MAX_WRITE_RETRIES = 5;
	private static readonly MAX_RETAINED_WRITE_BYTES = 128 * 1024 * 1024;
	private static readonly WRITE_RETRY_DELAY = 60_000;
	private static readonly FILE_REALLOC_DELAY = 10_000;

	constructor(deps: ChunkDownloaderDeps) {
		this.deps = deps;
	}

	/** Clear retry counters. Called from Downloader.enable() on user resume. */
	resetRetryState(): void {
		this.fileReallocAttempts.clear();
		this.writeRetryCount = 0;
	}

	/**
	 * Record a fresh HAVE snapshot for an already-connected peer. Active peer
	 * loops use it to invalidate definitive misses for chunks the peer now
	 * advertises, without forgetting misses for chunks still absent.
	 */
	notifyPeerHave(peerID: string, chunks: HaveChunks): void {
		const version = (this.peerHaveUpdates.get(peerID)?.version ?? 0) + 1;
		this.peerHaveUpdates.set(peerID, { version, chunks: chunks === 'all' ? 'all' : [...chunks] });
	}

	/**
	 * A file was prepared after the running download had listed its work: add that file's chunks
	 * and write targets to the run, without ending it and losing its peers. No-op between runs,
	 * the next one lists everything anew.
	 */
	refreshWork(): void {
		this.refreshRun?.();
	}

	/**
	 * The refusal the largest chunk still missing would get from the in-flight budget, if it can
	 * never fit. The same answer its request gets later, available before the download's files are
	 * prepared. Chunks already stored are not asked for again and do not count.
	 */
	oversizedChunk(): CodedError | undefined {
		const lish = this.deps.getLish();
		const budget = this.deps.inflightBudget ?? chunkInflightBudget;
		// No chunk is longer than the chunk size. When that fits, which is the usual case, the
		// store is not read: the list of missing chunks costs a query per file.
		if (!budget.tooLarge(lish.chunkSize)) return undefined;
		let largest = 0;
		for (const chunk of this.deps.dataServer.getMissingChunks(this.deps.lishID, true)) largest = Math.max(largest, reservedLength(lish, chunk));
		return budget.tooLarge(largest);
	}

	/**
	 * Drain the missing-chunks queue from the currently connected peers. Returns
	 * when either all chunks are downloaded, all peers are exhausted/removed,
	 * or Downloader is disabled/destroyed. Does NOT schedule retry \u2014 the
	 * orchestrator (doWork) decides what to do on partial completion.
	 */
	async run(): Promise<void> {
		const writes = new DatasetWriteScope();
		try {
			await this.runWithWrites(writes);
		} finally {
			await writes.close();
		}
	}

	private async runWithWrites(writes: DatasetWriteScope): Promise<void> {
		const { lishID, downloadDir, dataServer, peerManager, pauseController, progressReporter, fileAllocator } = this.deps;
		// Snapshot lish once per run — manifest is only mutated by the orchestrator in doWork Phase 1 BEFORE run() is called.
		const lish = this.deps.getLish();
		const missingChunks = dataServer.getMissingChunks(lishID, true);
		const allChunks = dataServer.getAllChunkCount(lishID);
		const totalChunks = allChunks > 0 ? allChunks : missingChunks.length;
		// Progress counts the whole LISH: the slots of files left out on purpose are not downloaded.
		let downloadedCount = totalChunks - dataServer.getMissingChunks(lishID).length;
		console.log(`[DL] downloadChunks: ${missingChunks.length} missing, ${totalChunks} total, ${peerManager.size()} peers`);
		this.notAvailableLoggedPeers.clear();

		if (peerManager.size() === 0) return;

		// Shared queue \u2014 peers pull chunks concurrently
		const queue = edgesFirst(lish, missingChunks);
		let queueIdx = 0;
		const demand = this.deps.demand;
		// The slot each wanted chunk goes to, so that one a reader waits for is found without a scan.
		const wantedByID = new Map<ChunkID, MissingChunk>();
		for (const wanted of missingChunks) if (!wantedByID.has(wanted.chunkID)) wantedByID.set(wanted.chunkID, wanted);
		// Requests on the wire. A chunk a reader waits for that is not among them is still to be asked for.
		const sent = new Set<ChunkID>();
		// Who was asked for each chunk on the wire, and when; see BLOCKED_CHUNK_SECOND_ASK_MS.
		const sentAt = new Map<ChunkID, { peerID: string; at: number }>();
		// Blocked chunks a second peer is asked for as well; one extra request each.
		const askedTwice = new Set<ChunkID>();
		// Bytes taken for readers and bytes taken from the queue in this run; see aheadAllowed.
		let urgentBytes = 0;
		let queueBytes = 0;
		// Aborts when a reader starts waiting for a chunk no peer has been asked for yet. Workers that
		// hold an ordinary chunk and still wait for the budget or a limiter slot then give their place
		// up, the way they do when the budget is lowered. A new controller after every such moment.
		let giveWay = new AbortController();
		// Chunks checked out by a peer loop (pulled, not yet resolved or requeued).
		// A peer that finds nothing servable must NOT exit or drop while this is
		// non-zero \u2014 an in-flight failure requeues the chunk, possibly one that
		// only the scanning peer can serve.
		let inFlight = 0;
		// The chunks behind `inFlight`, each with the claim of the request fetching it. A rebuilt or
		// requeued queue can list a chunk that a peer is still fetching; it is skipped so it is not
		// fetched twice. If that fetch fails, its peer requeues the chunk itself.
		const inFlightChunks = new Map<ChunkID, object>();
		const releaseClaim = (chunk: MissingChunk, claim: object): void => {
			if (inFlightChunks.get(chunk.chunkID) === claim) inFlightChunks.delete(chunk.chunkID);
		};
		// Changes only when an in-flight request puts potentially useful work back
		// into the queue. Idle peers watch this instead of repeatedly rotating the
		// same per-peer notFound entries while nothing has settled.
		let requeueVersion = 0;
		let retainedWriteBytes = 0;
		let retainedWriteDrainPending = false;
		let retainedWriteDrainResolvers: Array<() => void> = [];
		const lock = new Mutex();
		const writeRecoveryMutex = new Mutex();
		// Releasing the claim together with the push matters: a sibling scanning the queue in between
		// would skip the still-claimed entry, consume it, and leave the chunk in no queue at all.
		const requeueChunk = async (chunk: MissingChunk, claim: object): Promise<void> => {
			await lock.runExclusive(() => {
				releaseClaim(chunk, claim);
				queue.push(chunk);
				requeueVersion++;
			});
		};
		// Back to the head of the queue: a chunk handed back to make way for a reader keeps its turn.
		const returnChunk = async (chunk: MissingChunk, claim: object): Promise<void> => {
			await lock.runExclusive(() => {
				releaseClaim(chunk, claim);
				queue.splice(queueIdx, 0, chunk);
				requeueVersion++;
			});
		};
		// Read-ahead is served before the queue only while the queue has had its share: a third of
		// what was fetched for readers, give or take one chunk. A chunk a read is blocked on is
		// always served first; with nothing else to do, or when only playing, so is read-ahead.
		const aheadAllowed = (): boolean => !!demand && (demand.streamOnly || queueIdx >= queue.length || (queueBytes + lish.chunkSize) * 3 >= urgentBytes);
		const onDemand = (): void => {
			// Idle workers look again.
			requeueVersion++;
			if (!demand?.blocking().some(id => !sent.has(id) && wantedByID.has(id) && !dataServer.isChunkDownloaded(lishID, id))) return;
			const previous = giveWay;
			giveWay = new AbortController();
			previous.abort();
		};
		const notifyRetry = (info: RetryInfo): void => {
			try {
				this.deps.onRetry?.(info);
			} catch (err) {
				console.error('[DL] Retry callback failed:', err);
			}
		};
		const waitForRetainedWritesToDrain = async (): Promise<void> => {
			while (retainedWriteDrainPending && !this.deps.isDestroyed() && !this.deps.isDisabled()) {
				if (retainedWriteBytes === 0 && inFlight === 0) {
					retainedWriteDrainPending = false;
					return;
				}
				await new Promise<void>(resolve => {
					retainedWriteDrainResolvers.push(resolve);
				});
			}
		};
		const notifyRetainedWriteDrain = (): void => {
			if (retainedWriteDrainResolvers.length === 0) return;
			const pending = retainedWriteDrainResolvers;
			retainedWriteDrainResolvers = [];
			for (const resolve of pending) resolve();
		};
		const reserveRetainedWriteBytes = (bytes: number): (() => void) | null => {
			// A configured chunk may legitimately exceed the base budget. It is already in memory
			// when the write fails, so allow one such buffer when no other retained write exists.
			// Once any buffer is retained, the normal aggregate cap applies; an oversized buffer
			// therefore excludes every concurrent reservation until it is released.
			if (retainedWriteBytes > 0 && bytes > ChunkDownloader.MAX_RETAINED_WRITE_BYTES - retainedWriteBytes) {
				retainedWriteDrainPending = true;
				return null;
			}
			retainedWriteBytes += bytes;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				retainedWriteBytes -= bytes;
				if (retainedWriteBytes === 0) notifyRetainedWriteDrain();
			};
		};
		// Track all peerLoop promises so we can await dynamically spawned ones. Keyed per run, not
		// per peer: a stopped peer can be added back while its old run is still winding down, and
		// the new run must not overwrite — or be cleared together with — the old one.
		const peerLoopPromises = new Map<string, Promise<void>>();
		let peerLoopRuns = 0;
		// A chunk the in-flight budget can no longer hold. Nothing more is requested from then on,
		// replies already on their way are still written, and the download fails once they are:
		// failing at once would close the streams and throw those replies away.
		let budgetRefusal: CodedError | undefined;
		const refused = new AbortController();

		const corruptCount = new Map<string, number>(); // per-peer corruption counter
		// Diagnostic only (skip trace log). The former `globalNotAvailable > queue.length`
		// exhaustion guard was unreachable: every failure that increments the counter also
		// requeues the chunk, so queue.length always grows in lockstep or faster.
		let globalNotAvailable = 0; // consecutive not_available across all peers \u2014 reset on any success
		// Seed per-file counters from DB verification state. Reporter owns the fileDownloadedChunks map,
		// lastFilePath/lastFileChunks pointers, sliding speed window and the 1s ticker.
		progressReporter.resetSession();
		progressReporter.loadFileProgress(this.buildFileProgressEntries());

		// Duplicate-checksum slot map. A chunk's content can legitimately appear at multiple
		// (fileIndex, chunkIndex) offsets (shared content across files, or repeated blocks within one).
		// markChunkDownloaded flips `have` for ALL slots sharing a checksum, but writeChunk writes only
		// the requested offset — so a downloaded chunk MUST be written to every shared offset, otherwise
		// the others stay zero-filled from allocation while reported complete (silent corruption).
		// Build checksum → all-slots once; keep only checksums that occur in more than one slot.
		const dupTargets = new Map<string, Array<{ fileIndex: number; chunkIndex: number }>>();
		const listDupTargets = (): void => {
			dupTargets.clear();
			for (const slot of dataServer.getAllChunkSlots(lishID, true)) {
				const arr = dupTargets.get(slot.checksum);
				if (arr) arr.push({ fileIndex: slot.fileIndex, chunkIndex: slot.chunkIndex });
				else dupTargets.set(slot.checksum, [{ fileIndex: slot.fileIndex, chunkIndex: slot.chunkIndex }]);
			}
			for (const [cs, arr] of dupTargets) if (arr.length < 2) dupTargets.delete(cs);
		};
		listDupTargets();
		if (dupTargets.size > 0) console.log(`[DL] ${lishID.slice(0, 8)}: ${dupTargets.size} duplicate-checksum group(s); chunks written to all shared offsets`);
		this.refreshRun = (): void => {
			for (const wanted of edgesFirst(lish, dataServer.getMissingChunks(lishID, true))) {
				if (wantedByID.has(wanted.chunkID)) continue;
				wantedByID.set(wanted.chunkID, wanted);
				queue.push(wanted);
			}
			listDupTargets();
			onDemand();
		};

		// Write a verified chunk to its own offset, plus every other offset sharing its checksum.
		const writeChunkToAllSlots = async (c: MissingChunk, payload: Uint8Array): Promise<void> => {
			const targets = dupTargets.get(c.chunkID);
			if (!targets) {
				await dataServer.writeChunk(this.deps.datasetRoot ?? downloadDir, lish, c.fileIndex, c.chunkIndex, payload, writes);
				return;
			}
			for (const t of targets) {
				if (this.deps.isDestroyed() || this.deps.isDisabled()) return;
				await dataServer.writeChunk(this.deps.datasetRoot ?? downloadDir, lish, t.fileIndex, t.chunkIndex, payload, writes);
			}
		};

		const writeRetainedChunkToAllSlots = async (c: MissingChunk, payload: Uint8Array): Promise<boolean> => {
			const release = await writeRecoveryMutex.acquire();
			try {
				if (this.deps.isDestroyed() || this.deps.isDisabled()) return false;
				await writeChunkToAllSlots(c, payload);
				return true;
			} finally {
				release();
			}
		};

		// Retry a verified chunk's write from the retained in-memory buffer without re-downloading.
		// Any peer that hits a disk-full write error routes here regardless of who holds the pause:
		//   - pause free  → we become the owner: hold all writers and re-attempt our buffer every
		//                    WRITE_RETRY_DELAY, up to the shared MAX_WRITE_RETRIES limit.
		//   - pause held  → wait for the owner to lift it, then retry OUR buffer; loop back to either
		//                    land the write, become the owner (pause now free), or wait again.
		// Only the owner increments writeRetryCount, so concurrent peers can't burn the shared limit
		// against each other. Returns 'written' (fall through to mark), 'requeue' (file vanished →
		// hand back to the normal path / ENOENT recovery), or 'abort' (fatal: limit hit, unexpected
		// error or destroy/disable — onSetError already called where relevant). A memory-budget
		// rejection returns 'requeue' so another peer can fetch the chunk after retained writes drain.
		const retainedWrite = async (c: MissingChunk, payload: Uint8Array, firstCode: string): Promise<'written' | 'requeue' | 'abort'> => {
			const releaseRetainedBytes = reserveRetainedWriteBytes(payload.byteLength);
			if (!releaseRetainedBytes) {
				console.warn(`[DL] ${lishID.slice(0, 8)}: retained-write memory limit reached; re-queuing ${payload.byteLength}B chunk`);
				return 'requeue';
			}
			let code = firstCode;
			// Classify a failed retry write. Recoverable storage errors → 'retry' (track the current code so
			// notifications/onSetError report the live cause even if it switches, e.g. EACCES→ENOSPC).
			// File vanished (ENOENT) → 'requeue' into the existing recovery. Anything else → fail real.
			const classify = (retryErr: any): 'retry' | 'requeue' | 'abort' => {
				if (retryErr instanceof CodedError && retryErr.code === ErrorCodes.LISH_UNSAFE_PATH) {
					this.deps.onSetError(retryErr.code, retryErr.detail);
					return 'abort';
				}
				const rc = retryErr?.code;
				if (rc === 'ENOSPC' || rc === 'EACCES' || rc === 'EPERM' || rc === 'EROFS') {
					code = rc === 'ENOSPC' ? ErrorCodes.DISK_FULL : ErrorCodes.DIRECTORY_ACCESS_DENIED;
					return 'retry';
				}
				if (rc === 'ENOENT') return 'requeue';
				this.deps.onSetError(ErrorCodes.DOWNLOAD_ERROR, retryErr?.message ?? String(retryErr));
				return 'abort';
			};

			try {
				while (true) {
					if (this.deps.isDestroyed() || this.deps.isDisabled()) return 'abort';

					if (pauseController.writePaused) {
						// Another peer owns the pause — wait it out, then retry our retained buffer once.
						await pauseController.waitIfWritePaused();
						if (this.deps.isDestroyed() || this.deps.isDisabled()) return 'abort';
						// A new holder can claim the pause between the drain and our wake-up (the
						// resolvers only queue microtasks). Writing anyway would push bytes into files
						// that ENOENT recovery is re-allocating and verifying — go back to waiting.
						if (pauseController.writePaused) continue;
						try {
							if (!(await writeRetainedChunkToAllSlots(c, payload))) return 'abort';
							return 'written';
						} catch (retryErr: any) {
							const action = classify(retryErr);
							if (action === 'retry') continue; // loop: become owner if free, else wait again
							return action;
						}
					}

					// Pause is free — own the retry cycle. try/finally guarantees resumeWrites even if
					// destroy/disable fires during the sleep, so _writePaused can't leak.
					pauseController.pauseWrites();
					try {
						while (true) {
							this.writeRetryCount++;
							if (this.writeRetryCount > ChunkDownloader.MAX_WRITE_RETRIES) {
								console.error(`[DL] Write retry limit (${ChunkDownloader.MAX_WRITE_RETRIES}) exceeded for ${lishID.slice(0, 8)}`);
								this.deps.onSetError(code, downloadDir);
								return 'abort';
							}
							console.warn(`[DL] ${lishID.slice(0, 8)}: write failed (${code}), pausing ${ChunkDownloader.WRITE_RETRY_DELAY / 1000}s (attempt ${this.writeRetryCount}/${ChunkDownloader.MAX_WRITE_RETRIES})`);
							notifyRetry({ errorCode: code, errorDetail: downloadDir, retryCount: this.writeRetryCount, maxRetries: ChunkDownloader.MAX_WRITE_RETRIES });
							await new Promise<void>(resolve => {
								const timer = setTimeout(resolve, ChunkDownloader.WRITE_RETRY_DELAY);
								const check = setInterval(() => {
									if (this.deps.isDestroyed() || this.deps.isDisabled()) {
										clearTimeout(timer);
										clearInterval(check);
										resolve();
									}
								}, 1000);
								setTimeout(() => clearInterval(check), ChunkDownloader.WRITE_RETRY_DELAY + 100);
							});
							if (this.deps.isDestroyed() || this.deps.isDisabled()) return 'abort';
							try {
								if (!(await writeRetainedChunkToAllSlots(c, payload))) return 'abort';
								console.log(`[DL] Write retry succeeded for ${lishID.slice(0, 8)}`);
								this.writeRetryCount = 0;
								notifyRetry({ errorCode: code, errorDetail: downloadDir, retryCount: 0, maxRetries: ChunkDownloader.MAX_WRITE_RETRIES, resolved: true });
								return 'written';
							} catch (retryErr: any) {
								const action = classify(retryErr);
								if (action === 'retry') {
									console.warn(`[DL] ${lishID.slice(0, 8)}: write retry still failed (attempt ${this.writeRetryCount}/${ChunkDownloader.MAX_WRITE_RETRIES}): ${retryErr?.code}`);
									continue;
								}
								if (action === 'requeue') {
									this.writeRetryCount = 0;
									notifyRetry({ errorCode: code, errorDetail: downloadDir, retryCount: 0, maxRetries: ChunkDownloader.MAX_WRITE_RETRIES, resolved: true });
								}
								return action;
							}
						}
					} finally {
						pauseController.resumeWrites();
					}
				}
			} finally {
				releaseRetainedBytes();
			}
		};

		const spawnPeerLoop = (peerID: string, client: LISHClient): void => {
			// Safety dedup: onPeerAdded callback fires once per tryAdd, but protects against
			// double-spawn if a peer somehow re-adds while its previous loop is still teardown-ing.
			if (peerManager.isActive(peerID)) return;
			console.log(`[DL] Peer ${peerID.slice(0, 12)} joined (total: ${peerManager.size()})`);
			// peerLoop should not throw \u2014 catch is a safety net for unexpected bugs (state race, type errors, etc.).
			// A silently crashed peer loop would leave the peer in peerManager but not actually downloading,
			// causing the download to stall. So log loudly AND remove the peer.
			const p = peerLoop(peerID, client).catch((err: any) => {
				console.error(`[DL] peerLoop CRASHED for ${peerID.slice(0, 12)}:`, err);
				peerManager.remove(peerID, 'disconnect');
			});
			peerLoopPromises.set(`${peerID}#${++peerLoopRuns}`, p);
		};

		const peerLoop = async (peerID: string, client: LISHClient): Promise<void> => {
			peerManager.markActive(peerID);
			// Set once this run has taken the peer out of the PeerManager; see stopPeer.
			let stopped = false;
			// Why the peer was stopped: after a drop, data already received is still verified and kept;
			// after a ban nothing more from this peer is used.
			let stopReason: 'drop' | 'ban' | 'disconnect' | undefined;
			const peerAbort = new AbortController();
			/**
			 * Take the peer out of this download, once. The stream is aborted rather than half-closed:
			 * removeAwait only half-closes it and forgets the client, so replies still in flight would
			 * keep arriving until their timeout, out of reach of any later teardown.
			 * Returns whether this call was the one that stopped it.
			 */
			const stopPeer = async (reason: 'drop' | 'ban' | 'disconnect'): Promise<boolean> => {
				if (stopped) return false;
				stopped = true;
				stopReason = reason;
				peerAbort.abort(new Error(`peer ${reason}`));
				client.abort(new Error(`peer ${reason}`));
				await peerManager.removeAwait(peerID, reason);
				return true;
			};
			let skippedChunks = 0;
			let consecutiveNotAvailable = 0;
			// Whether the peer has served any request on this stream, read when a reply fails; see downloadChunk.
			let answered = false;
			// Chunks this peer answered PEER_CHUNK_NOT_FOUND for — never re-request them from
			// the same peer within this session (they stay in the shared queue for other peers).
			// Without this, a partial seeder missing ≥10 consecutive chunks ahead of one it HAS
			// gets dropped before the queue cursor ever reaches the servable chunk (starvation).
			const notFound = new Set<string>();
			let observedHaveVersion = this.peerHaveUpdates.get(peerID)?.version ?? 0;
			const applyHaveUpdate = (): void => {
				const update = this.peerHaveUpdates.get(peerID);
				if (!update || update.version === observedHaveVersion) return;
				if (update.chunks === 'all') notFound.clear();
				else for (const chunkID of update.chunks) notFound.delete(chunkID);
				observedHaveVersion = update.version;
			};
			// Requests pipelined to this peer: enough to keep chunkWindowBytes in flight, at least one.
			// Read at every decision, so a settings change applies to running downloads.
			const speed = new PeerSpeed();
			let outstanding = 0;
			const depth = (): number => {
				const configured = pipelineDepth(lish.chunkSize);
				return demand?.active ? playingDepth(configured, speed.bytesPerSecond, lish.chunkSize) : configured;
			};
			// Ends every wait of this run: the download stopping (disable, error, destroy, a refused chunk) or this peer being stopped.
			const waitSignal = AbortSignal.any([this.deps.abortSignal, pauseController.stopSignal(), peerAbort.signal, refused.signal]);
			// Nothing more is to be asked of this peer in this run. One test for the workers and for
			// whoever starts them: a worker that leaves at once must never be started again, or
			// topping up the pipeline would spin without ever yielding.
			const ending = (): boolean => stopped || refused.signal.aborted || this.deps.isDestroyed() || this.deps.isDisabled();
			// Workers of this run that have not decided to leave; see the idle exit below.
			let activeWorkers = 0;
			/** One request at a time; up to `depth` of these share the peer state above and pipeline on its stream. */
			const worker = async (): Promise<void> => {
				while (true) {
					if (ending()) break;
					// The window was made smaller: this worker's slot is gone.
					if (activeWorkers > depth()) break;
					await pauseController.waitIfDisabled();
					await pauseController.waitIfWritePaused();
					// A foreign recovery pause may end while verified chunks are still queued for
					// retained writes. Drain those buffers before starting fresh network transfers;
					// otherwise a memory-pressure requeue can be downloaded repeatedly while a
					// slow retained write still occupies the budget.
					await waitForRetainedWritesToDrain();
					if (ending()) break;
					let chunk: MissingChunk | undefined;
					// The chunk was taken for a reader: it goes first in the budget and in the limiter.
					let urgent = false;
					// A read waits on it right now: only such a chunk takes the front lane of the budget and
					// the limiter. Read-ahead stays behind it, or a seek waits for the old position's chunks.
					let blocked = false;
					let secondAsk = false;
					const claim = {};
					let onlyNotFoundLeft = false;
					let observedRequeueVersion = 0;
					await lock.runExclusive(() => {
						applyHaveUpdate();
						if (demand) {
							const blocking = demand.blocking();
							for (const id of aheadAllowed() ? [...blocking, ...demand.ahead()] : blocking) {
								if (notFound.has(id)) continue;
								let again = false;
								if (inFlightChunks.has(id)) {
									// A read waits on it and the peer asked has not answered for a while: ask this one too.
									const asked = sentAt.get(id);
									if (!asked || asked.peerID === peerID || askedTwice.has(id) || !blocking.includes(id) || Date.now() - asked.at < BLOCKED_CHUNK_SECOND_ASK_MS) continue;
									again = true;
								}
								const wanted = wantedByID.get(id);
								if (!wanted || dataServer.isChunkDownloaded(lishID, id)) continue;
								chunk = wanted;
								urgent = true;
								blocked = blocking.includes(id);
								secondAsk = again;
								if (again) askedTwice.add(id);
								break;
							}
						}
						// Compact the consumed prefix — every requeue/rotation appends, so without
						// this the array grows by O(requeues) and the dead slots are never reclaimed.
						if (queueIdx > 1024) {
							queue.splice(0, queueIdx);
							queueIdx = 0;
						}
						const unservable: MissingChunk[] = [];
						// A download that only serves readers takes nothing from the queue.
						while (!chunk && !demand?.streamOnly && queueIdx < queue.length) {
							const candidate = queue[queueIdx++]!;
							// Skip chunks already downloaded (dedup re-queued entries)
							if (dataServer.isChunkDownloaded(lishID, candidate.chunkID)) continue;
							if (inFlightChunks.has(candidate.chunkID)) continue;
							if (notFound.has(candidate.chunkID)) {
								unservable.push(candidate);
								continue;
							}
							chunk = candidate;
							break;
						}
						// Chunks this peer can't serve go back to the queue for other peers.
						// Loop push — a spread would blow the argument limit on huge manifests.
						for (const u of unservable) queue.push(u);
						if (!chunk && unservable.length > 0) onlyNotFoundLeft = true;
						if (chunk) {
							inFlight++;
							inFlightChunks.set(chunk.chunkID, claim);
							if (urgent) urgentBytes += reservedLength(lish, chunk);
							else queueBytes += reservedLength(lish, chunk);
						}
						observedRequeueVersion = requeueVersion;
					});
					// Work is back: refill the pipeline that idle workers left.
					if (chunk) topUpWorkers();
					if (!chunk) {
						// One idle worker per peer is enough to wait for work and to decide whether the peer
						// is still useful. Every extra one would rescan the whole queue on each requeue.
						if (activeWorkers > 1) {
							activeWorkers--;
							return;
						}
						// Only playing: no demand is no work, not the end. The peer is kept for the next
						// read; the short timeout also catches a chunk that another worker handed back.
						if (demand?.streamOnly) {
							await demand.wait(AbortSignal.any([waitSignal, AbortSignal.timeout(250)]));
							continue;
						}
						if (inFlight > 0) {
							// Chunks are checked out by other peer loops. Poll only the cheap
							// counters until one is requeued or all in-flight work settles; do not
							// re-scan and rotate an unchanged large queue every 150ms.
							while (inFlight > 0 && requeueVersion === observedRequeueVersion && (this.peerHaveUpdates.get(peerID)?.version ?? 0) === observedHaveVersion && !stopped && !this.deps.isDisabled() && !this.deps.isDestroyed()) {
								await new Promise(r => setTimeout(r, 150));
							}
							continue;
						}
						// A HAVE may have arrived after the queue scan but before this decision.
						// Re-scan once so newly advertised chunks are not hidden by stale misses.
						if ((this.peerHaveUpdates.get(peerID)?.version ?? 0) !== observedHaveVersion) continue;
						if (onlyNotFoundLeft) {
							// Every remaining chunk is one this peer doesn't have — nothing useful.
							// Same soft drop as before; peer can come back via HAVE broadcast or retry session.
							console.log(`[DL] Peer ${peerID.slice(0, 12)} dropped: has none of the remaining chunks (${notFound.size} not-found)`);
							await stopPeer('drop');
						}
						break;
					}

					// The manifest fixes each chunk's exact byte length; a file's last chunk may be shorter than chunkSize.
					const expectedLen = expectedChunkLength(lish, chunk.fileIndex, chunk.chunkIndex);
					const chunkBytes = reservedLength(lish, chunk);
					const budget = this.deps.inflightBudget ?? chunkInflightBudget;
					let releaseBudget: (() => void) | undefined;
					// A worker holding an ordinary chunk gives its place up when a reader starts waiting
					// for another one; a worker holding a reader's chunk keeps it.
					const giveWaySignal = blocked ? undefined : giveWay.signal;
					try {
						// Reserve the chunk's own length before asking for it. The reservation is held until the
						// data is written or dropped, also while a failed write is retried from memory.
						try {
							releaseBudget = await budget.reserve(chunkBytes, giveWaySignal ? AbortSignal.any([waitSignal, giveWaySignal]) : waitSignal, blocked);
						} catch (err) {
							// Either the wait ended (this peer or the download stopped), or the chunk is larger
							// than the whole budget and no peer can ever be asked for it.
							if (err instanceof CodedError && err.code === ErrorCodes.DOWNLOAD_CHUNK_EXCEEDS_BUDGET) {
								budgetRefusal ??= err;
								refused.abort();
							} else if (giveWaySignal?.aborted && !waitSignal.aborted) {
								// Nothing was reserved: hand the chunk back and choose again, the reader's first.
								await returnChunk(chunk, claim);
								continue;
							}
							await requeueChunk(chunk, claim);
							break;
						}
						if (ending()) {
							await requeueChunk(chunk, claim);
							break;
						}
						// Throttle BEFORE downloading \u2014 ensures bandwidth is reserved before network transfer
						touchPeer(lishID, peerID, 'download');
						// A slow limit can hold a request back for hours. If the budget is lowered meanwhile, the
						// wait ends at once: its reservation would otherwise keep every other download out.
						const lowered = budget.loweredSignal;
						// Lowered already, between the grant and this signal: the signal will not say so.
						if (!budget.withinCapacity) {
							await requeueChunk(chunk, claim);
							continue;
						}
						const limiterSignals = [waitSignal, ...(downloadLimiter.getLimit() > 0 ? [lowered] : []), ...(giveWaySignal ? [giveWaySignal] : [])];
						const limiterReservation = await downloadLimiter.throttle(lish.chunkSize, limiterSignals.length > 1 ? AbortSignal.any(limiterSignals) : waitSignal, blocked);
						if (this.deps.abortSignal.aborted || this.deps.isDestroyed()) break;
						if (waitSignal.aborted) {
							downloadLimiter.refund(limiterReservation);
							await requeueChunk(chunk, claim);
							break;
						}
						// A reader started waiting meanwhile and nothing was sent yet: the slot and the
						// reservation go back, and the next choice takes the reader's chunk.
						if (giveWaySignal?.aborted) {
							downloadLimiter.refund(limiterReservation);
							await returnChunk(chunk, claim);
							continue;
						}
						// Nothing was sent yet, so the request has to fit the budget as it is now: hand the chunk
						// back and take a fresh place in the queue, which also asks the limiter again.
						if (lowered.aborted || !budget.withinCapacity) {
							downloadLimiter.refund(limiterReservation);
							await requeueChunk(chunk, claim);
							continue;
						}
						sent.add(chunk.chunkID);
						if (!secondAsk) {
							sentAt.set(chunk.chunkID, { peerID, at: Date.now() });
							// Idle workers sleep until work changes; this wakes them when a second ask may be due.
							if (blocked) setTimeout(() => requeueVersion++, BLOCKED_CHUNK_SECOND_ASK_MS).unref?.();
						}
						outstanding++;
						if (outstanding === 1) speed.start(Date.now());
						let result: Awaited<ReturnType<typeof this.downloadChunk>>;
						try {
							result = await this.downloadChunk(client, chunk.chunkID, peerID, () => !answered, chunkBytes);
						} finally {
							outstanding--;
						}
						if (typeof result !== 'string') speed.arrived(result.data.length, Date.now());
						if (this.deps.abortSignal.aborted || this.deps.isDestroyed()) break;
						if (result !== 'peer-lost' && result !== 'drop-peer') answered = true;
						// A sibling stopped the peer while this request was in flight: a non-data answer, or
						// anything from a banned peer, is discarded and the chunk goes to another peer. Data
						// from a dropped peer is still verified below and kept — it is already here.
						if (stopped && (typeof result === 'string' || stopReason === 'ban')) {
							if (typeof result === 'string') downloadLimiter.refund(limiterReservation);
							await requeueChunk(chunk, claim);
							break;
						}
						// Non-data results transferred no payload \u2014 return the reservation so failed
						// probes (an unbounded number for a partial seeder) don't accumulate phantom
						// debt on the shared limiter and starve real transfers.
						if (typeof result === 'string') downloadLimiter.refund(limiterReservation);
						if (result === 'peer-lost') {
							// The connection died, not the peer's willingness to serve: no quarantine, the
							// Downloader reconnects. Every pipelined request fails at once; one reports it.
							await requeueChunk(chunk, claim);
							if (await stopPeer('disconnect')) {
								console.log(`[DL] Peer ${peerID.slice(0, 12)} connection lost, reconnecting`);
								this.deps.onPeerConnectionLost?.(peerID);
							}
							break;
						}
						if (result === 'drop-peer') {
							// Peer unusable for this session (no LISH / unreachable / invalid / unknown error).
							// Soft quarantine in droppedPeers \u2014 peer can come back via pubsub 'have' or ~5min cyclic reset.
							console.log(`[DL] Peer ${peerID.slice(0, 12)} dropped to droppedPeers`);
							await stopPeer('drop');
							await requeueChunk(chunk, claim);
							break;
						}
						if (result === 'chunk-not-found') {
							// Definitive per-chunk answer — remember it and never re-ask this peer.
							// Does NOT count toward the consecutive-skip drop: a partial seeder is
							// still useful for the chunks it does have (pull skips not-found ones).
							// It also BREAKS the transient streak — the peer just proved it's alive
							// and answering, so interleaved busy/not-found must not add up to a
							// spurious "10 consecutive" drop.
							notFound.add(chunk.chunkID);
							skippedChunks++;
							globalNotAvailable++;
							consecutiveNotAvailable = 0;
							await requeueChunk(chunk, claim);
							if (this.deps.isDisabled() || this.deps.isDestroyed()) break;
							continue;
						}
						if (result === 'skip-chunk') {
							skippedChunks++;
							globalNotAvailable++;
							consecutiveNotAvailable++;
							if (skippedChunks % 500 === 0) trace(`[DL] Peer ${peerID.slice(0, 12)} skipped ${skippedChunks} chunks (skip-chunk, consecutive: ${consecutiveNotAvailable}, global: ${globalNotAvailable}/${queue.length})`);
							await requeueChunk(chunk, claim);
							if (this.deps.isDisabled() || this.deps.isDestroyed()) break;
							// Per-peer: disconnect if peer keeps failing transiently (10 consecutive busy/IO skips)
							if (consecutiveNotAvailable >= 10) {
								console.log(`[DL] Peer ${peerID.slice(0, 12)} dropped: ${consecutiveNotAvailable} consecutive skip-chunk`);
								await stopPeer('drop');
								break;
							}
							continue;
						}
						// Reject bad chunk data before writing. Checking the length before the O(n) hash
						// rejects malformed data early, without hashing a payload of the wrong size.
						const data = result.data;
						let rejectReason: string | null = expectedLen >= 0 && data.length !== expectedLen ? `wrong length: expected ${expectedLen}B, got ${data.length}B` : null;
						if (!rejectReason) {
							const actualHash = await checksumBytes(data, lish.checksumAlgo);
							if (actualHash !== chunk.chunkID) rejectReason = `bad hash: expected ${chunk.chunkID.slice(0, 12)}, got ${actualHash.slice(0, 12)}`;
						}
						if (rejectReason) {
							// Never ask this peer for the chunk again: a sibling worker would otherwise pick the
							// requeued chunk straight back from the same peer before the ban lands.
							notFound.add(chunk.chunkID);
							const count = (corruptCount.get(peerID) ?? 0) + 1;
							corruptCount.set(peerID, count);
							console.log(`[DL] Rejected chunk from ${peerID.slice(0, 12)} (${rejectReason}) (${count}/${ChunkDownloader.MAX_CORRUPT_CHUNKS})`);
							await requeueChunk(chunk, claim);
							if (count >= ChunkDownloader.MAX_CORRUPT_CHUNKS) {
								console.log(`[DL] Peer ${peerID.slice(0, 12)} banned: ${count} bad chunks`);
								await stopPeer('ban');
								break;
							}
							continue;
						}
						// Integrity OK \u2014 write chunk
						skippedChunks = 0;
						consecutiveNotAvailable = 0;
						globalNotAvailable = 0;
						// The reply may have arrived while another peer's recovery holds the write pause: it is
						// re-allocating and verifying the files, so nothing may be written until it is done.
						await pauseController.waitIfWritePaused();
						if (this.deps.abortSignal.aborted || this.deps.isDestroyed() || this.deps.isDisabled()) break;
						if (stopReason === 'ban') {
							await requeueChunk(chunk, claim);
							break;
						}
						// Recovery verified the files from disk and may have found this chunk intact.
						if (dataServer.isChunkDownloaded(lishID, chunk.chunkID)) continue;

						try {
							await writeChunkToAllSlots(chunk, data);
							if (this.deps.abortSignal.aborted || this.deps.isDestroyed()) break;
						} catch (err: any) {
							if (this.deps.abortSignal.aborted || this.deps.isDestroyed()) break;
							if (err instanceof CodedError && err.code === ErrorCodes.LISH_UNSAFE_PATH) {
								this.deps.onSetError(err.code, err.detail);
								break;
							}
							if (err.code === 'ENOENT') {
								// File deleted \u2014 pause ALL peers, verify ALL files, re-allocate missing, reset chunks, resume
								if (this.fileReallocInProgress.size > 0) {
									// Another peer is already handling recovery \u2014 wait and re-queue
									await pauseController.waitIfWritePaused();
									await requeueChunk(chunk, claim);
									continue;
								}
								const globalAttempts = (this.fileReallocAttempts.get(-1) ?? 0) + 1;
								this.fileReallocAttempts.set(-1, globalAttempts);
								if (globalAttempts > ChunkDownloader.MAX_FILE_REALLOC) {
									console.error(`[DL] Global file recovery limit (${ChunkDownloader.MAX_FILE_REALLOC}) exceeded`);
									this.deps.onSetError(ErrorCodes.IO_NOT_FOUND, downloadDir);
									break;
								}
								// Mark recovery in progress, pause all peer writes AND progress emissions.
								// The pause is a holder COUNT, so a leaked hold never self-heals — it wedges
								// every peer loop for the rest of this Downloader's life. Everything the
								// finally undoes therefore has to be taken inside the try, including the
								// onRetry callback: it is set by an outside caller and may throw.
								this.fileReallocInProgress.add(-1);
								let aborted = false;
								let releaseWriteRecovery: (() => void) | undefined;
								try {
									pauseController.pauseWrites();
									pauseController.pauseProgress();
									progressReporter.resetLastFile();
									releaseWriteRecovery = await writeRecoveryMutex.acquire();
									if (this.deps.isDestroyed() || this.deps.isDisabled()) {
										aborted = true;
										break;
									}
									console.warn(`[DL] File deleted detected, pausing all transfers for 10s before recovery (attempt ${globalAttempts}/${ChunkDownloader.MAX_FILE_REALLOC})`);
									notifyRetry({ errorCode: ErrorCodes.IO_NOT_FOUND, errorDetail: downloadDir, retryCount: globalAttempts, maxRetries: ChunkDownloader.MAX_FILE_REALLOC });
									// FE shows retrying badge during the 10s pause — no progress override
									// 10s delay — let the user finish deleting files before we scan
									await new Promise<void>(resolve => {
										const timer = setTimeout(resolve, ChunkDownloader.FILE_REALLOC_DELAY);
										const check = setInterval(() => {
											if (this.deps.isDestroyed() || this.deps.isDisabled()) {
												clearTimeout(timer);
												clearInterval(check);
												resolve();
											}
										}, 1000);
										setTimeout(() => clearInterval(check), ChunkDownloader.FILE_REALLOC_DELAY + 100);
									});
									if (this.deps.isDestroyed() || this.deps.isDisabled()) {
										aborted = true;
										break;
									}
									console.log(`[DL] Recovery: verifying all files`);

									// Step 2: Find and re-allocate missing files with progress
									const missingFiles = await fileAllocator.findMissingFiles(lish);
									if (missingFiles.length > 0) {
										const totalMissingBytes = missingFiles.reduce((sum, fi) => sum + (lish.files?.[fi]?.size ?? 0), 0);
										console.log(`[DL] ${missingFiles.length} files missing (${Math.round(totalMissingBytes / 1024 / 1024)}MB), allocating`);
										progressReporter.emit({ downloadedChunks: 0, totalChunks, peers: 0, bytesPerSecond: 0, filePath: '__allocating__', fileDownloadedChunks: 0 });
										await fileAllocator.allocateFiles(lish, missingFiles, (p: AllocationProgress) => this.deps.emitAllocProgress(p, totalChunks), this.deps.abortSignal);
									}

									// Step 3: Full verification of ALL files \u2014 checksum every chunk
									if (lish.files && !this.deps.isDestroyed()) {
										console.log(`[DL] Verifying ALL file checksums...`);
										progressReporter.emit({ downloadedChunks: 0, totalChunks, peers: 0, bytesPerSecond: 0, filePath: '__verifying__' });
										const { runVerification } = await import('../lish/lish.ts');
										if (this.deps.abortSignal.aborted || this.deps.isDestroyed()) {
											aborted = true;
											break;
										}
										let lastVerified = 0;
										let lastVerifyEmit = 0;
										await runVerification(
											dataServer,
											lishID,
											progress => {
												lastVerified = progress.verifiedChunks ?? 0;
												const now = Date.now();
												if (now - lastVerifyEmit >= 1000) {
													lastVerifyEmit = now;
													progressReporter.emit({ downloadedChunks: lastVerified, totalChunks, peers: 0, bytesPerSecond: 0, filePath: '__verifying__' });
												}
											},
											this.deps.abortSignal
										);
										if (this.deps.abortSignal.aborted || this.deps.isDestroyed()) {
											aborted = true;
											break;
										}
										progressReporter.emit({ downloadedChunks: lastVerified, totalChunks, peers: 0, bytesPerSecond: 0, filePath: '__verifying__' });
										console.log(`[DL] Verification done: ${lastVerified}/${totalChunks} chunks valid`);
									}

									// Step 4: Rebuild queue from verified state
									const allMissing = dataServer.getMissingChunks(lishID, true);
									const allTotal = dataServer.getAllChunkCount(lishID) || totalChunks;
									downloadedCount = allTotal - allMissing.length;
									// Re-initialize per-file counters from verified DB state
									progressReporter.loadFileProgress(this.buildFileProgressEntries());
									// This chunk is among the missing ones and its write is abandoned: release it in the
									// rebuild, as a requeue does, or a sibling scanning the rebuilt queue would skip and drop it.
									const abandoned = chunk;
									await lock.runExclusive(() => {
										releaseClaim(abandoned, claim);
										queue.length = queueIdx;
										for (const mc of edgesFirst(lish, allMissing)) queue.push(mc);
										requeueVersion++;
									});
									progressReporter.emit({ downloadedChunks: downloadedCount, totalChunks: allTotal, peers: peerManager.size(), bytesPerSecond: 0 });
									console.log(`[DL] Recovery complete: ${downloadedCount}/${allTotal} verified, ${allMissing.length} to download`);
								} catch (allocErr: any) {
									console.error(`[DL] File recovery failed: ${allocErr.message}`);
									if (allocErr instanceof CodedError && (allocErr.code === ErrorCodes.DISK_FULL || allocErr.code === ErrorCodes.DISK_SPACE_UNAVAILABLE || allocErr.code === ErrorCodes.LISH_UNSAFE_PATH)) this.deps.onSetError(allocErr.code, allocErr.detail);
									else this.deps.onSetError(ErrorCodes.IO_NOT_FOUND, downloadDir);
									aborted = true;
									break;
								} finally {
									releaseWriteRecovery?.();
									this.fileReallocInProgress.delete(-1);
									pauseController.resumeProgress();
									pauseController.resumeWrites();
								}
								if (aborted) break;
								notifyRetry({ errorCode: ErrorCodes.IO_NOT_FOUND, errorDetail: downloadDir, retryCount: globalAttempts, maxRetries: ChunkDownloader.MAX_FILE_REALLOC, resolved: true });
								continue;
							} else if (err.code === 'ENOSPC' || err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'EROFS') {
								// Disk full or permission denied. `data` is already length+hash verified, so we
								// hold it in memory (closure-scoped, no global cache) and retry the SAME bytes \u2014
								// whether we own the write pause or are waiting on another peer's \u2014 instead of
								// dropping it and re-downloading the chunk from the network.
								const firstCode = err.code === 'ENOSPC' ? ErrorCodes.DISK_FULL : ErrorCodes.DIRECTORY_ACCESS_DENIED;
								const action = await retainedWrite(chunk, data, firstCode);
								if (action === 'abort') break;
								if (action === 'requeue') {
									await requeueChunk(chunk, claim);
									continue;
								}
								// 'written' \u2192 fall through to markChunkDownloaded (chunk written from retained memory)
							} else {
								this.deps.onSetError(ErrorCodes.DOWNLOAD_ERROR, err.message);
								break;
							}
						}
						if (this.deps.abortSignal.aborted || this.deps.isDestroyed() || this.deps.isDisabled()) break;
						dataServer.markChunkDownloaded(lishID, chunk.chunkID);
						dataServer.incrementDownloadedBytes(lishID, data.length);
						recordDownloadBytes(lishID, peerID, data.length, lish.files?.[chunk.fileIndex]?.path);
						this.deps.onChunkVerified?.(peerID);
						downloadedCount++;
						// A write that started before another peer acquired the recovery pause may
						// finish while that peer is still retrying. It does not prove the active
						// retained write recovered and must not reset its shared retry budget.
						if (!pauseController.writePaused && this.writeRetryCount > 0) this.writeRetryCount = 0;
						const fIdx = chunk.fileIndex;
						progressReporter.recordChunk(data.length, fIdx, lish.files?.[fIdx]?.path);
						if (downloadedCount % 50 === 0 || downloadedCount === totalChunks) {
							const bytesPerSecond = progressReporter.bytesPerSecond();
							console.log(`[DL] ${downloadedCount}/${totalChunks} verified, ${peerManager.size()} peers, ${Math.round(bytesPerSecond / 1024)}KB/s`);
						}
					} finally {
						// The chunk's fate is settled (downloaded, requeued, or fatal) — release
						// the in-flight claim so idle peers can make their exit/drop decision.
						inFlight--;
						sent.delete(chunk.chunkID);
						if (sentAt.get(chunk.chunkID)?.peerID === peerID) sentAt.delete(chunk.chunkID);
						if (secondAsk) askedTwice.delete(chunk.chunkID);
						releaseClaim(chunk, claim);
						releaseBudget?.();
						if (retainedWriteDrainPending) notifyRetainedWriteDrain();
					}
				}
				activeWorkers--;
			};
			const running = new Set<Promise<void>>();
			let crashed: { error: unknown } | undefined;
			const spawnWorker = (): void => {
				activeWorkers++;
				// A crashed worker aborts the stream so its siblings end at once instead of at their timeout.
				const run = worker().catch((error: unknown) => {
					activeWorkers--;
					crashed ??= { error };
					client.abort(error instanceof Error ? error : new Error(String(error)));
				});
				running.add(run);
				void run.finally(() => running.delete(run));
			};
			const topUpWorkers = (): void => {
				while (activeWorkers < depth() && !ending() && !crashed) spawnWorker();
			};
			topUpWorkers();
			while (running.size > 0) await Promise.all([...running]);
			if (crashed) throw crashed.error;
			// A stopped run no longer owns the peer's entry: removeAwait already cleared it, and a
			// new run of the same peer may have marked it active since.
			if (!stopped) peerManager.markInactive(peerID);
		};

		// 1s periodic progress emitter \u2014 reporter owns the sliding window + emit; getSnapshot supplies
		// the values that live on the Downloader local scope (downloadedCount, totalChunks, peer count).
		progressReporter.startTicker(() => ({
			downloadedChunks: downloadedCount,
			totalChunks,
			peers: peerManager.size(),
			paused: pauseController.progressPaused,
		}));

		const stopListening = demand?.onChange(onDemand);
		try {
			// Wire dynamic spawn: any peer added to peerManager (via tryAdd from pubsub / probe)
			// fires this callback and gets its own peerLoop. Replaces the old poll-based spawnNewPeerLoops.
			peerManager.setCallbacks({ onPeerAdded: spawnPeerLoop });

			const initialPeers = peerManager.snapshot();
			console.log(`[DL] Starting: ${totalChunks} chunks from ${initialPeers.length} peer(s)`);
			for (const [peerID, client] of initialPeers) spawnPeerLoop(peerID, client);
			// Wait until all peer loops (including dynamically spawned ones) settle
			while (peerLoopPromises.size > 0) {
				const current = [...peerLoopPromises.entries()];
				await Promise.all(current.map(([, p]) => p));
				for (const [id] of current) peerLoopPromises.delete(id);
			}
			// Unless the download has stopped meanwhile: a write that failed while its reply was let
			// through has set its own error, and that one says what went wrong first.
			if (budgetRefusal && !this.deps.isDestroyed() && !this.deps.isDisabled()) this.deps.onSetError(budgetRefusal.code, budgetRefusal.detail);
			console.debug(`[DL] downloadChunks done: ${downloadedCount}/${totalChunks}`);
			if (downloadedCount < totalChunks) {
				console.log(`[DL] Peers exhausted at ${downloadedCount}/${totalChunks}, will retry`);
			}
		} finally {
			stopListening?.();
			this.refreshRun = undefined;
			progressReporter.stopTicker();
			// Unwire spawn BEFORE closing \u2014 avoids spawning a loop for a peer we're about to tear down.
			peerManager.clearCallbacks();
			await peerManager.closeAllAwait('downloadChunks finally');
			// Reset frontend peers/speed immediately when all peer loops finish
			progressReporter.emit({ downloadedChunks: downloadedCount, totalChunks, peers: 0, bytesPerSecond: 0 });
		}
	}

	/**
	 * Request a single chunk from a peer over an existing client.
	 * Result semantics:
	 *   - { data }           \u2192 success, chunk received
	 *   - 'chunk-not-found'  \u2192 peer has the LISH but not THIS chunk (partial seeder).
	 *                          Caller requeues for other peers and stops asking this
	 *                          peer for the chunk within the session.
	 *   - 'skip-chunk'       \u2192 transient failure for THIS chunk (busy / IO). Caller
	 *                          requeues and counts consecutive skips (10\u00d7 \u2192 droppedPeers).
	 *   - 'peer-lost'        \u2192 the connection failed (or an `unproven` stream was refused before
	 *                          our lishnet membership reached the peer); the Downloader reconnects.
	 *   - 'drop-peer'        \u2192 peer not useful now (no LISH, unreachable, invalid, unknown).
	 *                          Caller requeues the chunk, moves peer to droppedPeers (soft
	 *                          quarantine with auto-recovery via pubsub 'have' or the
	 *                          ~5min cyclic reset). Never bans the peer permanently.
	 * Permanent bans (bannedPeers) are reserved for actively malicious behavior
	 * (corrupt chunks) and are handled by the caller above.
	 * `maxChunkBytes` is the length reserved for the chunk; a longer reply is refused unread.
	 */
	private async downloadChunk(client: LISHClient, chunkID: ChunkID, peerID?: string, unproven: () => boolean = () => false, maxChunkBytes: number = this.deps.getLish().chunkSize): Promise<{ data: Uint8Array } | 'skip-chunk' | 'chunk-not-found' | 'peer-lost' | 'drop-peer'> {
		if (this.deps.isDisabled() || this.deps.isDestroyed()) return 'drop-peer';
		try {
			const data = await client.requestChunk(this.deps.lishID, chunkID, maxChunkBytes);
			return { data };
		} catch (err) {
			const code = (err as { code?: string }).code;
			// Definitive per-chunk answer \u2014 the peer is an honest partial seeder.
			if (code === ErrorCodes.PEER_CHUNK_NOT_FOUND) {
				if (peerID && !this.notAvailableLoggedPeers.has(peerID)) {
					this.notAvailableLoggedPeers.add(peerID);
					console.debug(`[DL] first chunk-not-found from ${peerID.slice(0, 12)}`);
				}
				return 'chunk-not-found';
			}
			// Chunk-specific transient \u2014 peer has the LISH, but this particular chunk isn't servable right now.
			if (code === ErrorCodes.PEER_BUSY || code === ErrorCodes.PEER_IO_ERROR) {
				if (peerID && !this.notAvailableLoggedPeers.has(peerID)) {
					this.notAvailableLoggedPeers.add(peerID);
					console.debug(`[DL] first skip-chunk from ${peerID.slice(0, 12)}: ${code}`);
				}
				return 'skip-chunk';
			}
			const msg = err instanceof Error ? err.message : String(err);
			// Stream dead or reply timed out: the transport failed, the peer still has the data.
			if (code === ErrorCodes.PEER_UNREACHABLE) {
				console.debug(`[DL] connection lost to ${peerID?.slice(0, 12)}: ${msg.slice(0, 80)}`);
				return 'peer-lost';
			}
			// A seeder admits us once a pubsub stream on a direct connection has carried our subscription
			// to its lishnet. On a stream that has not been answered yet \u2014 a connection just dialed, or
			// dialed again after a relay circuit hit its limit \u2014 the request can beat that subscription.
			// Only a peer that announced it holds the LISH is retried: the same answer also means "I do not
			// have it", which is what a probed lishnet member says. Retried through the bounded reconnect;
			// a refusal that persists still ends in quarantine.
			if (code === ErrorCodes.PEER_LISH_NOT_SHARED && unproven() && peerID !== undefined && this.deps.announcedHave?.(peerID)) {
				console.debug(`[DL] ${peerID?.slice(0, 12)} refused before our membership reached it, retrying`);
				return 'peer-lost';
			}
			// Peer-level \u2014 LISH not shared, malformed response, or unknown error.
			// Drop into droppedPeers (soft quarantine; peer can come back via 'have' broadcast or 5min reset).
			console.debug(`[DL] drop peer ${peerID?.slice(0, 12)}: ${code ?? msg.slice(0, 80)}`);
			return 'drop-peer';
		}
	}

	/**
	 * Map DB file verification progress onto fileIndex-keyed entries for the
	 * ProgressReporter. Called at run start and again after surgical ENOENT
	 * recovery to re-seed the per-file counters from verified state.
	 */
	private buildFileProgressEntries(): FileProgressEntry[] {
		const { lishID, dataServer } = this.deps;
		const lish = this.deps.getLish();
		if (!lish.files) return [];
		const vp = dataServer.getFileVerificationProgress(lishID);
		const entries: FileProgressEntry[] = [];
		for (let i = 0; i < lish.files.length; i++) {
			const match = vp.find(f => f.filePath === lish.files![i]!.path);
			if (match) entries.push({ fileIndex: i, verifiedChunks: match.verifiedChunks });
		}
		return entries;
	}
}
