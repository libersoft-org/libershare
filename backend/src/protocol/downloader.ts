import { access, constants } from 'fs/promises';
import { dirname } from 'path';
import { type IStoredLISH, type LISHid, CodedError, ErrorCodes, isMetadataOnly, signedManifestBytes } from '@shared';
import { describePublisher } from '../db/lishs.ts';
import type { ExpectedPublisher } from '../lish/manifest-admission.ts';
import { readLocalDownload, bindSignedDataset } from './local-download.ts';
import { withLISHOwnership } from '../lish/lish-ownership.ts';
import { type Network } from './network.ts';
import { downloadLimiter } from './speed-limiter.ts';
import { lishTopic } from './constants.ts';
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';
import { Circuit } from '@multiformats/multiaddr-matcher';
import { type HaveAnnouncement, type HaveChunks, LISH_PROTOCOL, LISHClient, registerHaveAnnouncementHandler } from './lish-protocol.ts';
import { Mutex } from 'async-mutex';
import { withLISHClient } from './lish-client-session.ts';
import { DataServer, type MissingChunk } from '../lish/data-server.ts';
import { trace } from '../logger.ts';
import type { ConnectionType } from './peer-tracker.ts';
import { PeerManager } from './peer-manager.ts';
import { FileAllocator, type AllocationProgress } from './file-allocator.ts';
import { conservativeDatasetRoot, datasetRootPath } from '../lish/dataset-root.ts';
import type { DatasetRoot } from '../lish/safe-dataset-files.ts';
import { PauseController } from './pause-controller.ts';
import { ProgressReporter, type ProgressCallback } from './progress-reporter.ts';
import { ChunkDownloader, type RetryInfo } from './chunk-downloader.ts';
type NodeID = string;
// WANT is the only message still carried on pubsub (small, broadcast by design).
// HAVE is unicast via the LISH protocol — see LISHAnnounceHaveRequest.
export interface WantMessage {
	type: 'want';
	lishID: LISHid;
}

/** Error info exposed by a Downloader in the 'error' state: a code and optional human-readable detail. */
export interface IDownloadError {
	code: string;
	detail?: string;
}
type State = 'added' | 'initializing' | 'initialized' | 'preparing' | 'awaiting-manifest' | 'downloading' | 'downloaded' | 'error';

/**
 * Allowed state transitions for the Downloader state machine.
 *
 * Rules:
 *  - Every state can transition to 'error' at any time (via setError) — this is handled by `force: true`
 *    in transitionTo(), not by listing 'error' in every row.
 *  - Retry from 'error' can shortcut back into 'downloading' directly (files/dir already allocated).
 *  - 'preparing' appears as a target from 'downloading' for mid-download file reallocation recovery.
 *  - Attempting an invalid transition logs a warning and is a no-op (safe degradation).
 */
const ALLOWED_TRANSITIONS: Record<State, readonly State[]> = {
	added: ['initializing'],
	initializing: ['initialized'],
	initialized: ['awaiting-manifest', 'preparing'],
	'awaiting-manifest': ['preparing'],
	preparing: ['downloading', 'downloaded', 'awaiting-manifest'],
	downloading: ['downloaded', 'preparing'],
	downloaded: ['preparing'],
	error: ['downloading', 'preparing', 'awaiting-manifest', 'initialized'],
};

/**
 * A manifest refusal worth showing the user once no peer is left to ask: an over-limit chunk
 * size, or a manifest from another publisher than the stored one (e.g. a signed manifest for an
 * unsigned metadata-only import). Without it the download would wait for a manifest silently.
 */
function reportableRefusal(error: unknown): CodedError | null {
	if (!(error instanceof CodedError)) return null;
	if (error.code === ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE) return error;
	if (error.code === ErrorCodes.PEER_INVALID_REQUEST && error.cause instanceof CodedError && error.cause.code === ErrorCodes.LISH_PUBLISHER_MISMATCH) return error.cause;
	return null;
}

export class Downloader {
	private lish!: IStoredLISH;
	private readonly dataServer: DataServer;
	private network: Network;
	private downloadDir: string;
	private datasetRoot: DatasetRoot;
	private networkIDs: string[];
	// Immutable snapshot of the networks this download was created with. removeNetwork
	// mutates networkIDs when a lishnet is left; addNetwork consults this to re-attach
	// only networks the download was originally bound to when they are re-joined.
	private readonly originalNetworkIDs: string[];
	private lishID!: LISHid;
	private state: State = 'added';
	private workMutex = new Mutex();
	private missingChunks: MissingChunk[] = [];
	private readonly peerManager = new PeerManager(() => this.offerFreePlaces());
	// File allocation (zero-fill + directory layout). Stateless — only config is downloadDir;
	// it's assigned in the constructor once downloadDir is known.
	private fileAllocator: FileAllocator;
	// Aborted in destroy(); passed to fileAllocator to stop in-progress zero-filling.
	private readonly abortController = new AbortController();
	private lastServingPeerCount = 0;
	/**
	 * Self-rescheduling timer for periodic peer discovery (callForPeers + probeTopicPeers).
	 * Delay is adaptive based on current peer count — see getPeerDiscoveryDelay().
	 * Replaces the old fixed 15s setInterval with a setTimeout chain so each cycle
	 * can recompute the delay based on the current state.
	 */
	private peerDiscoveryTimer: ReturnType<typeof setTimeout> | undefined;
	private retryTimer: ReturnType<typeof setTimeout> | undefined;
	// Disposer for the network `peer:disconnect` subscription; called in destroy().
	private peerDisconnectDisposer: (() => void) | undefined;
	private haveAnnouncementDisposer: (() => boolean) | undefined;
	private needsManifest = false;
	/** Publisher of the local `.lish` this download started from (`null` = unsigned). */
	private localPublisher: string | null = null;
	private disabled = false;
	private destroyed = false;
	/** In-flight probes and HAVE attempts can still supply a manifest or another peer. */
	private manifestDiscoveryInFlight = 0;
	/** Last manifest refusal the user can act on, the discovery round under way or last begun when it came, and the peers that refused. */
	private manifestRefusal: { error: CodedError; round: number; peers: Set<NodeID> } | null = null;
	/** Discovery rounds begun, and the last one that asked every peer it could find. */
	private discoveryRoundsBegun = 0;
	private lastFullDiscoveryRound = 0;
	private lastFullDiscoveryRoundAt = 0;
	/** Calls reportManifestRefusal() again once the HAVE answers to the last round have had their time. */
	private refusalGraceTimer: ReturnType<typeof setTimeout> | undefined;
	// A seeder that is no gossip neighbour answers a WANT with a HAVE and has to dial in first; dials are cut off at 10 s.
	private static readonly HAVE_GRACE_MS = 10_000;
	private lastExhaustedTime = 0;
	private downloadActive = false; // true while downloadChunks is running inside workMutex
	/** Async work that must settle before this downloader no longer owns runtime state. */
	private readonly activeLifecyclePromises = new Set<Promise<unknown>>();
	// Pause/resume coordination — owns enableResolvers, writePauseResolvers, writePaused, progressPaused.
	// Reads `disabled`/`destroyed` via callbacks so those flags remain single-source on this class.
	private readonly pauseController = new PauseController(
		() => this.disabled,
		() => this.destroyed
	);
	private downloadResolve: (() => void) | undefined;
	private downloadReject: ((err: Error) => void) | undefined;
	// All progress accounting (speed window, per-file counters, 1s ticker, pass-through emit).
	private readonly progressReporter = new ProgressReporter();
	private onManifestImported?: (lishID: string) => void;
	private errorCode: string | undefined;
	private errorDetail: string | undefined;
	private onRetry?: (info: RetryInfo) => void;
	// Core chunk-transfer engine. Constructed lazily in init()/initFromManifest() once `lishID` is known.
	// Owns fileReallocAttempts/writeRetryCount/notAvailableLoggedPeers and the peerLoop orchestration.
	private chunkDownloader: ChunkDownloader | undefined;
	/** Addresses and availability each seeder last announced, used to reconnect after a lost connection. */
	private readonly seederHave = new Map<NodeID, { multiaddrs: string[]; chunks: HaveChunks }>();
	/** Recent reconnect attempts per peer, to give up on one whose connection keeps dying. */
	private readonly reconnectAttempts = new Map<NodeID, number[]>();
	private readonly reconnectTimers = new Map<ReturnType<typeof setTimeout>, NodeID>();
	/** Seeders whose connection died a moment ago. Each keeps its place until it is dialed again, or one that waits would get it. */
	private readonly returning = new Set<NodeID>();
	/** Peers a pause cut off, connected or about to be, that no resume has brought back yet. */
	private readonly pausedPeers = new Set<NodeID>();
	/** Set by a resume until the run its pause interrupted has ended. That run closes every peer as it ends, so nobody is given a place before. */
	private resuming = false;
	/** Peers that found every place of this download taken, with the time each was last heard of. The next one to come free is offered to them. */
	private readonly turnedAway = new Map<NodeID, number>();
	/** A peer not heard of for longer may be gone. A WANT, which has them all announce themselves again, goes out only every few minutes. */
	private static readonly HEARD_OF_MS = 120_000;
	/**
	 * Peers that may be gone, with their failed dials in a row: 0 for one not heard of since before a pause.
	 * A dial to one that is gone holds its place for a while, so the others are offered a free place first.
	 */
	private readonly doubtful = new Map<NodeID, number>();
	/** Downloads that take peers, for {@link offerPlacesOfAll}. */
	private static readonly takingPeers = new Set<Downloader>();
	/** Peers being dialed or probed, for a free place, after a HAVE or by a discovery round. Each holds its place until the dial ends or has taken too long, also when a pause comes meanwhile. One that `asks` is reached and is sending its manifest. */
	private readonly offered = new Map<NodeID, { holds: boolean; asks: boolean; readonly timer: ReturnType<typeof setTimeout>; readonly attempt: AbortController }>();
	/** A dial tries the addresses of a peer one after another, for up to 6 s each. The later ones, such as a relay, may be the only ones that work, so the dial goes on, but after this time another peer is dialed as well. */
	private static readonly PLACE_HOLD_MS = 10_000;
	/** Peers found by a discovery round were passed over, because dials under way held every place. Another round looks at them once a place is free. */
	private probeOwed = false;
	private probesRunning = 0;
	/** Counts pauses, so work begun before one can tell it was interrupted even after a resume. */
	private pauses = 0;
	/** The last run threw. Read by a resume that waits for the run to end: a failed download is not started again. */
	private runFailed = false;
	private static readonly RECONNECT_MAX_ATTEMPTS = 3;
	private static readonly RECONNECT_WINDOW_MS = 120_000;
	// Fix D: exponential backoff for no-peers retry
	private noPeersRetryCount = 0;
	private static readonly BASE_NO_PEERS_RETRY_MS = 10_000;
	private static readonly MAX_NO_PEERS_RETRY_MS = 300_000;

	getLISHID(): string {
		return this.lishID;
	}

	getDownloadDirectory(): string {
		return this.downloadDir;
	}

	/**
	 * The lishnet network IDs this download is bound to (the networks across
	 * which it searches for and dials peers). Returned as a defensive copy so
	 * callers cannot mutate the downloader's internal list.
	 */
	getNetworkIDs(): string[] {
		return [...this.networkIDs];
	}

	/**
	 * The lishnets this download was originally created with, before any
	 * {@link removeNetwork} shrank the active set. Used to decide which lishnet
	 * re-joins may resume a suspended download. Defensive copy.
	 */
	getOriginalNetworkIDs(): string[] {
		return [...this.originalNetworkIDs];
	}

	/**
	 * Stop sourcing this download from a lishnet the node just left. Removes the
	 * network from the set so subsequent WANT broadcasts and topic-peer probes no
	 * longer reach the left lishnet; peers exclusive to it are hung up separately
	 * by the leave path. No-op if it was not one of this download's networks.
	 *
	 * The LAST network is removable too, leaving the set empty. It used to be kept
	 * on the grounds that the caller disables the download anyway — but a disabled
	 * download is not a discarded one: rejoining a DIFFERENT lishnet resumes it and
	 * {@link addNetwork} appends to whatever survived, so the stale entry came back
	 * with it and the download resumed broadcasting WANTs on a lishnet we had left.
	 * An empty set is harmless: every peer-facing loop iterates it.
	 */
	removeNetwork(networkID: string): void {
		if (!this.networkIDs.includes(networkID)) return;
		this.networkIDs = this.networkIDs.filter(id => id !== networkID);
	}

	/**
	 * Re-attach a lishnet dropped by {@link removeNetwork} when it was left, now that
	 * it is joined again — so WANT broadcasts and topic probes reach it once more on
	 * the next discovery cycle. No-op if the download was never bound to it (not in
	 * the original set) or it is already active.
	 */
	addNetwork(networkID: string): void {
		if (!this.originalNetworkIDs.includes(networkID)) return;
		if (this.networkIDs.includes(networkID)) return;
		this.networkIDs = [...this.networkIDs, networkID];
	}

	/**
	 * Central state mutation. Validates the requested transition against ALLOWED_TRANSITIONS
	 * and logs a warning (and bails) if the transition is not allowed.
	 *
	 * Pass `force: true` for emergency transitions to 'error' (setError) — these are permitted
	 * from any state and cannot fail.
	 *
	 * Returns true if the state was changed, false otherwise. Callers that rely on the old state
	 * (e.g. retry logic) MUST check the return value.
	 */
	private transitionTo(newState: State, reason: string, force: boolean = false): boolean {
		const from = this.state;
		if (from === newState) {
			// Idempotent self-transition — no-op, no log.
			return true;
		}
		if (!force) {
			const allowed = ALLOWED_TRANSITIONS[from];
			if (!allowed.includes(newState)) {
				console.warn(`[DL] ${this.lishID?.slice(0, 8) ?? '?'} invalid transition ${from} → ${newState} (${reason}), ignored`);
				return false;
			}
		}
		trace(`[DL] ${this.lishID?.slice(0, 8) ?? '?'} ${from} → ${newState} (${reason})`);
		this.state = newState;
		// A finished download is dropped from the transfer map without destroy(), so nothing else would cancel these.
		if (newState === 'downloaded') this.clearReconnectTimers();
		return true;
	}

	/** True once no seeder connection is wanted: the download finished, was stopped, failed or was destroyed. */
	private wantsNoPeers(): boolean {
		return this.destroyed || this.disabled || this.state === 'downloaded';
	}

	/**
	 * True when a decision taken after a dial was planned rules this seeder out: it was banned
	 * or dropped (a refusal, bad data), or the network layer forbids dialing it — we left the
	 * lishnet it belongs to and no joined one still claims it.
	 */
	private isPeerRuledOut(peerID: NodeID): boolean {
		return this.peerManager.isBanned(peerID) || this.peerManager.isDropped(peerID) || this.network.isDialSuppressed(peerID);
	}
	getError(): IDownloadError | null {
		if (this.state !== 'error') return null;
		const err: IDownloadError = { code: this.errorCode! };
		if (this.errorDetail !== undefined) err.detail = this.errorDetail;
		return err;
	}
	getPeerCount(): number {
		return this.lastServingPeerCount;
	}

	/** True while the downloader is creating the directory layout and zero-filling files (pre-download). */
	isAllocating(): boolean {
		return this.state === 'preparing';
	}

	setProgressCallback(cb: ProgressCallback): void {
		this.progressReporter.setCallback(cb);
	}

	setManifestImportedCallback(cb: (lishID: string) => void): void {
		this.onManifestImported = cb;
	}

	setRetryCallback(cb: (info: { errorCode: string; errorDetail?: string; retryCount: number; maxRetries: number; resolved?: boolean }) => void): void {
		this.onRetry = cb;
	}

	private setError(code: string, detail?: string): void {
		if (this.errorCode === ErrorCodes.LISH_UNSAFE_PATH) return;
		this.transitionTo('error', `setError(${code})`, true);
		this.disabled = true;
		this.manifestRefusal = null;
		this.errorCode = code;
		this.errorDetail = detail;
		this.clearRetryTimer();
		this.clearPeerDiscoveryTimer();
		this.clearReconnectTimers();
		this.disposeNetworkHandlers();
		// Fire-and-forget close — stream may already be reset/aborted, which is benign.
		// Log at trace so real bugs (e.g. TypeError) can still be spotted in debug logs.
		this.peerManager.closeAll('setError');
		this.lastServingPeerCount = 0;
		const total = this.dataServer.getAllChunkCount(this.lishID) || 0;
		const missing = this.dataServer.getMissingChunks(this.lishID).length;
		this.progressReporter.emit({ downloadedChunks: total - missing, totalChunks: total, peers: 0, bytesPerSecond: 0 });
		this.downloadReject?.(new CodedError(code as any, detail));
		this.downloadResolve = undefined;
		this.downloadReject = undefined;
		this.pauseController.notifyStateChange();
		console.error(`[DL] Error ${this.lishID.slice(0, 8)}: ${code}${detail ? ` — ${detail}` : ''}`);
	}

	private noteManifestRefusal(error: unknown, peerID: NodeID): void {
		const refusal = reportableRefusal(error);
		if (!refusal) return;
		// A peer refusing again says nothing new. Only one not heard before puts the report off by
		// another round, so a peer that answers every call cannot keep the download asking around.
		if (this.manifestRefusal?.peers.has(peerID)) return;
		this.manifestRefusal = { error: refusal, round: this.discoveryRoundsBegun, peers: new Set(this.manifestRefusal?.peers).add(peerID) };
	}

	/**
	 * Report the refusal only when no connected or pending peer can supply a manifest, and a
	 * discovery round begun after the refusal has asked around and found none either. The
	 * answers to that round get HAVE_GRACE_MS to arrive: a round ends with its probes of gossip
	 * neighbours, while any other seeder only starts to dial in once it has heard the WANT. One peer
	 * answering first, or the last honest one dropping out for a moment, must not end the download:
	 * any peer can claim an over-limit chunk size under this ID.
	 */
	private reportManifestRefusal(): void {
		if (this.destroyed || this.disabled || !this.needsManifest || !this.manifestRefusal) return;
		if (this.peerManager.size() > 0 || this.manifestDiscoveryInFlight > 0 || this.reconnectTimers.size > 0) return;
		if (this.lastFullDiscoveryRound > this.manifestRefusal.round) {
			const wait = this.lastFullDiscoveryRoundAt + Downloader.HAVE_GRACE_MS - Date.now();
			if (wait > 0) {
				this.refusalGraceTimer ??= setTimeout(() => {
					this.refusalGraceTimer = undefined;
					this.reportManifestRefusal();
				}, wait);
				return;
			}
			this.setError(this.manifestRefusal.error.code, this.manifestRefusal.error.detail);
			return;
		}
		// Not asked around since the refusal: do it now instead of waiting out the discovery timer.
		// A round that ends early leaves this for the timer, so the two cannot chase each other.
		if (this.state !== 'awaiting-manifest') return;
		this.clearPeerDiscoveryTimer();
		this.runPeerDiscoveryCycle().catch(e => trace(`[DL] discovery cycle error: ${e?.message ?? e}`));
	}

	private scheduleRetry(): void {
		if (this.retryTimer) clearTimeout(this.retryTimer);
		// Fix D: exponential backoff — 10s, 20s, 40s, 80s, ... capped at 5 min
		const delay = Math.min(Downloader.BASE_NO_PEERS_RETRY_MS * Math.pow(2, this.noPeersRetryCount), Downloader.MAX_NO_PEERS_RETRY_MS);
		this.noPeersRetryCount++;
		console.log(`[DL] ${this.lishID.slice(0, 8)}: retry scheduled in ${Math.round(delay / 1000)}s (attempt ${this.noPeersRetryCount})`);
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined;
			if (this.state === 'downloading' && !this.disabled)
				this.doWork().catch(e => {
					if (!(e instanceof CodedError && e.code === ErrorCodes.DOWNLOAD_CANCELLED)) console.error('[DL] doWork error:', e);
				});
		}, delay);
	}

	/** Fix D: reset exponential backoff counter on successful peer connection */
	private resetRetryBackoff(): void {
		if (this.noPeersRetryCount > 0) {
			console.log(`[DL] ${this.lishID.slice(0, 8)}: retry backoff reset (was ${this.noPeersRetryCount})`);
			this.noPeersRetryCount = 0;
		}
	}

	private clearRetryTimer(): void {
		if (this.retryTimer) {
			clearTimeout(this.retryTimer);
			this.retryTimer = undefined;
		}
	}

	disable(): void {
		// Added to what is still owed: a pause that follows a resume at once finds those peers not dialed yet.
		for (const [peerID] of this.peerManager.snapshot()) this.pausedPeers.add(peerID);
		for (const peerID of this.reconnectTimers.values()) this.pausedPeers.add(peerID);
		const unsure = [...this.offered.keys(), ...this.turnedAway.keys()];
		for (const peerID of [...unsure, ...this.seederHave.keys()]) if (!this.pausedPeers.has(peerID) && !this.doubtful.has(peerID)) this.doubtful.set(peerID, 0);
		for (const peerID of unsure) this.pausedPeers.add(peerID);
		this.turnedAway.clear();
		this.pauses++;
		this.disabled = true;
		this.clearRetryTimer();
		this.clearPeerDiscoveryTimer();
		this.clearReconnectTimers();
		this.peerManager.closeAll('disable');
		this.lastServingPeerCount = 0;
		this.pauseController.notifyStateChange();
		console.log(`[DL] Disabled ${this.lishID.slice(0, 8)}`);
	}

	async enable(): Promise<void> {
		// Validate download directory before resuming
		const hasChunks = this.dataServer.getAllChunkCount(this.lishID) > this.dataServer.getMissingChunks(this.lishID).length;
		const checkPath = hasChunks ? this.downloadDir : dirname(this.downloadDir);
		try {
			await access(checkPath, constants.R_OK | constants.W_OK);
		} catch (err: any) {
			const code = err.code === 'EACCES' || err.code === 'EPERM' ? ErrorCodes.DIRECTORY_ACCESS_DENIED : ErrorCodes.IO_NOT_FOUND;
			this.setError(code, this.downloadDir);
			return;
		}
		// Asked again while the download runs, there is no interrupted run to wait for.
		const interrupted = this.disabled || this.state === 'error';
		this.disabled = false;
		this.runFailed = false;
		if (this.state === 'error') this.transitionTo(this.missingChunks.length > 0 ? 'downloading' : 'preparing', 'enable() retry from error');
		this.errorCode = undefined;
		this.errorDetail = undefined;
		this.lastExhaustedTime = 0;
		this.chunkDownloader?.resetRetryState();
		this.peerManager.clearAllDropped();
		console.log(`[DL] Enabled ${this.lishID.slice(0, 8)}`);
		this.pauseController.notifyStateChange();
		this.scheduleNextPeerDiscovery();
		if (this.state === 'downloading' || this.state === 'awaiting-manifest' || this.state === 'preparing') {
			if (interrupted) this.resumeAfterRun();
			this.callForPeers().catch((err: any) => trace(`[DL] enable callForPeers failed (will retry): ${err?.message ?? err}`));
			this.doWork().catch(e => {
				if (!(e instanceof CodedError && e.code === ErrorCodes.DOWNLOAD_CANCELLED)) console.error('[DL] doWork error:', e);
			});
		}
	}

	isDisabled(): boolean {
		return this.disabled;
	}

	/**
	 * Dial the peers of the pause and start a run, once the run the pause interrupted is over.
	 * A seeder answers a WANT once a minute, so the call for peers alone would leave the download that
	 * long without the peers its pause closed; and the interrupted run closes every peer as it ends.
	 */
	private resumeAfterRun(): void {
		const pauses = this.pauses;
		this.resuming = true;
		void this.workMutex.waitForUnlock().then(() => {
			if (this.pauses === pauses) this.resuming = false;
			// After another pause its own resume does this.
			if (this.wantsNoPeers() || this.pauses !== pauses || this.runFailed) return;
			// Whoever announced the data is worth a dial too: one being dialed at the pause is in neither list.
			// Those of the pause come first; the ones there is no place for wait until one is free.
			const waiting = [...this.pausedPeers, ...this.seederHave.keys(), ...this.turnedAway.keys()];
			this.pausedPeers.clear();
			this.turnedAway.clear();
			for (const peerID of waiting) this.turnAway(peerID);
			this.endQuestions();
			this.offerFreePlaces();
			// The interrupted run ended without a retry, and every start made while it held the mutex was skipped.
			this.doWork().catch(e => {
				if (!(e instanceof CodedError && e.code === ErrorCodes.DOWNLOAD_CANCELLED)) console.error('[DL] doWork error:', e);
			});
		});
	}

	/**
	 * Idempotently release network-level subscriptions: the peer:disconnect handler
	 * and the unicast HAVE announcement handler. Called from every terminal path
	 * (downloaded / error / destroy); a second call is a no-op. Without this a
	 * completed/errored downloader dropped from the transfer map (never destroyed)
	 * would pin itself and its peer/handler closures for the process lifetime.
	 */
	private disposeNetworkHandlers(): void {
		this.peerDisconnectDisposer?.();
		this.peerDisconnectDisposer = undefined;
		this.haveAnnouncementDisposer?.();
		this.haveAnnouncementDisposer = undefined;
		Downloader.takingPeers.delete(this);
	}

	async destroy(): Promise<void> {
		// destroy() also ends a downloader whose init never ran, which has no LISH ID yet.
		const shortID = this.lishID?.slice(0, 8) ?? '(uninitialized)';
		console.debug(`[DL] destroy ${shortID}, state=${this.state}, peers=${this.peerManager.size()}`);
		this.disabled = true;
		this.destroyed = true;
		this.abortController.abort();
		this.clearRetryTimer();
		this.clearPeerDiscoveryTimer();
		this.clearReconnectTimers();
		this.disposeNetworkHandlers();
		this.downloadReject?.(new CodedError(ErrorCodes.DOWNLOAD_CANCELLED));
		this.downloadResolve = undefined;
		this.downloadReject = undefined;
		await this.peerManager.closeAllAwait('destroy', true);
		while (this.activeLifecyclePromises.size > 0) await Promise.allSettled([...this.activeLifecyclePromises]);
		// Notify frontend to reset peers/speed immediately — nothing to reset before init
		if (this.lishID) {
			const total = this.dataServer.getAllChunkCount(this.lishID) || 0;
			this.progressReporter.emit({ downloadedChunks: 0, totalChunks: total, peers: 0, bytesPerSecond: 0 });
		}
		this.pauseController.notifyStateChange();
		this.progressReporter.clearCallback();
		delete this.onManifestImported;
		console.log(`[DL] Destroyed ${shortID}`);
	}

	/** Installs the unicast HAVE handler once the downloader owns its active slot. */
	private registerAnnouncementHandler(): void {
		this.haveAnnouncementDisposer?.();
		this.haveAnnouncementDisposer = registerHaveAnnouncementHandler(this.lishID, ann => {
			this.onHaveAnnouncement(ann).catch(e => trace(`[DL] onHaveAnnouncement error: ${e?.message ?? e}`));
		});
	}

	/**
	 * Subscribe to network-wide peer disconnects so a vanished peer is removed
	 * from our per-LISH peer manager immediately, rather than lingering until the
	 * next probe/dial fails. Idempotent — a stale subscription is disposed first.
	 * The disposer is released in {@link destroy}.
	 */
	private registerPeerDisconnectHandler(): void {
		this.peerDisconnectDisposer?.();
		this.peerDisconnectDisposer = this.network.onPeerDisconnect(peerID => this.dropPeer(peerID));
		Downloader.takingPeers.add(this);
	}

	/**
	 * Remove a peer from this download's peer manager because the underlying
	 * libp2p connection dropped. Plain 'disconnect' disposition (not a punitive
	 * drop/ban) — the peer may reconnect and be re-discovered normally. No-op if
	 * the peer is not currently a member.
	 */
	dropPeer(peerID: string): void {
		if (this.destroyed) return;
		if (!this.peerManager.has(peerID)) return;
		trace(`[DL] ${this.lishID?.slice(0, 8) ?? '?'}: dropping disconnected peer ${peerID.slice(0, 12)}`);
		// Its loop finds out later, when its place would be gone.
		if (this.peerManager.isActive(peerID)) this.onPeerConnectionLost(peerID);
		this.peerManager.remove(peerID, 'disconnect');
	}

	constructor(datasetRoot: DatasetRoot | string, network: Network, dataServer: DataServer, networkIDs: string | string[], originalNetworkIDs?: string[]) {
		this.datasetRoot = typeof datasetRoot === 'string' ? conservativeDatasetRoot(datasetRoot) : datasetRoot;
		this.downloadDir = datasetRootPath(this.datasetRoot);
		this.network = network;
		this.dataServer = dataServer;
		const ids = Array.isArray(networkIDs) ? [...networkIDs] : [networkIDs];
		this.networkIDs = ids;
		this.originalNetworkIDs = originalNetworkIDs ? [...originalNetworkIDs] : [...ids];
		this.fileAllocator = new FileAllocator(this.datasetRoot);
	}

	/**
	 * Publisher every manifest for this download must carry: the one the stored item was verified
	 * as, what the manifest in hand names before anything is stored, or unknown without one. A
	 * stored item that is unsigned or failed a check gives `null`: its manifest came from the user,
	 * and none fetched with nobody to ask may take its place.
	 */
	private expectedPublisher(): ExpectedPublisher {
		if (!this.lish) return undefined;
		const stored = this.dataServer.getPublisher(this.lishID);
		return stored !== undefined ? stored : (this.lish.publisher ?? null);
	}

	/**
	 * Fetch the manifest a peer serves for this download. A stored item that failed a check was
	 * added by the user exactly as it came, and a peer holding it serves it that way too: such a
	 * peer is a source when it serves that very manifest, and is at fault for any other.
	 */
	private async requestPeerManifest(client: LISHClient): Promise<IStoredLISH> {
		const named = this.lish ? this.dataServer.getNamedPublisher(this.lishID) : undefined;
		if (named == null || this.dataServer.getPublisher(this.lishID) != null) return client.requestManifest(this.lishID, undefined, this.expectedPublisher());
		const manifest = await client.requestManifest(this.lishID, undefined, named, true);
		const stored = this.dataServer.get(this.lishID)!;
		if (manifest.signature !== stored.signature || !Buffer.from(signedManifestBytes(manifest)).equals(signedManifestBytes(stored))) throw new CodedError(ErrorCodes.PEER_INVALID_REQUEST, `getLish ${this.lishID}: not the manifest stored under this ID`);
		return manifest;
	}

	/**
	 * Persist a verified peer manifest as the owner of this LISH ID. The wait for ownership ends
	 * when this downloader is destroyed, so an import that owns the ID and is destroying us never
	 * waits on us in turn. The database refuses a publisher different from the stored one.
	 */
	private async storeManifest(manifest: IStoredLISH): Promise<boolean> {
		try {
			return await withLISHOwnership(
				this.lishID,
				() => {
					if (this.destroyed) return false;
					// The manifest is sanitized (no peer-supplied local paths). Keep our own
					// local state: the download directory, and any post-download move target
					// the LISH was created with — the incoming manifest never carries it.
					const lish: IStoredLISH = { ...manifest, directory: this.downloadDir, ...(this.lish?.finalDirectory ? { finalDirectory: this.lish.finalDirectory } : {}) };
					this.dataServer.add(lish);
					this.lish = lish;
					return true;
				},
				this.abortController.signal
			);
		} catch (error) {
			if (this.destroyed) return false;
			if (error instanceof CodedError && error.code === ErrorCodes.LISH_PUBLISHER_MISMATCH) {
				console.warn(`[DL] ${this.lishID.slice(0, 8)}: manifest refused, ${error.detail}`);
				return false;
			}
			throw error;
		}
	}

	/**
	 * A stored item keeps the publisher its manifest names and whether that publisher was verified,
	 * so a file that differs in either is refused. A signed file that failed a check proves nothing
	 * about its content, so it must also be the very manifest that is stored: the chunk records
	 * kept under this ID belong to that one.
	 */
	private assertStoredPublisher(): void {
		const named = this.dataServer.getNamedPublisher(this.lishID);
		if (named === undefined) return;
		const verified = this.dataServer.getPublisher(this.lishID) != null;
		const fileNamed = this.lish.publisher ?? null;
		const fileVerified = this.localPublisher !== null;
		if (named !== fileNamed || verified !== fileVerified) throw new CodedError(ErrorCodes.LISH_PUBLISHER_MISMATCH, `stored ${describePublisher(named, verified)}, file ${describePublisher(fileNamed, fileVerified)}`);
		if (fileNamed === null || fileVerified) return;
		const stored = this.dataServer.get(this.lishID)!;
		if (stored.signature !== this.lish.signature || !Buffer.from(signedManifestBytes(stored)).equals(signedManifestBytes(this.lish))) throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, 'The signed file does not match the stored manifest for this ID');
	}

	async init(lishPath: string, acceptUnverified = false): Promise<void> {
		this.transitionTo('initializing', 'init() start');
		({ lish: this.lish, publisher: this.localPublisher } = await readLocalDownload(lishPath, acceptUnverified));
		this.lishID = this.lish.id as LISHid;
		this.assertStoredPublisher();
	}

	/** Called with LISH ownership held, before claiming the active download. */
	async prepareLocalDownload(): Promise<void> {
		this.assertStoredPublisher();
		if (this.localPublisher !== null) {
			({ lish: this.lish, root: this.datasetRoot } = await bindSignedDataset(this.dataServer, this.lish, dirname(this.downloadDir)));
			this.downloadDir = datasetRootPath(this.datasetRoot);
			this.fileAllocator = new FileAllocator(this.datasetRoot);
		}
		this.peerManager.setLishID(this.lishID);
		this.chunkDownloader = this.createChunkDownloader();
		console.log(`[DL] Loading LISH: ${this.lish.name} (${this.lishID.slice(0, 8)}), ${this.dataServer.getMissingChunks(this.lishID).length} chunks to download`);
		this.missingChunks = this.dataServer.getMissingChunks(this.lishID);
		this.registerPeerDisconnectHandler();
		this.transitionTo('initialized', 'init() done');
	}

	async initFromManifest(lish: IStoredLISH): Promise<void> {
		this.transitionTo('initializing', 'initFromManifest() start');
		this.lish = lish;
		this.lishID = this.lish.id as LISHid;
		this.peerManager.setLishID(this.lishID);
		this.chunkDownloader = this.createChunkDownloader();
		// Check if we already have the full manifest in DB: chunks on record, or anything listed at
		// all — a LISH with folders only has no chunk and is still the whole manifest.
		const existingChunks = this.dataServer.getMissingChunks(this.lishID);
		if (existingChunks.length > 0 || !isMetadataOnly(lish) || this.dataServer.isCompleteLISH(lish)) {
			this.missingChunks = existingChunks;
			console.log(`[DL] Loading LISH: ${this.lish.name} (${this.lishID.slice(0, 8)}), ${this.missingChunks.length} chunks to download`);
		} else {
			this.needsManifest = true;
			console.log(`[DL] Loading LISH: ${this.lish.name} (${this.lishID.slice(0, 8)}), awaiting manifest from peer`);
		}
		this.registerPeerDisconnectHandler();
		this.transitionTo('initialized', 'initFromManifest() done');
	}

	/** Build ChunkDownloader deps. Called once lishID is set (in init/initFromManifest). */
	private createChunkDownloader(): ChunkDownloader {
		return new ChunkDownloader({
			lishID: this.lishID,
			downloadDir: this.downloadDir,
			datasetRoot: this.datasetRoot,
			abortSignal: this.abortController.signal,
			dataServer: this.dataServer,
			peerManager: this.peerManager,
			pauseController: this.pauseController,
			progressReporter: this.progressReporter,
			fileAllocator: this.fileAllocator,
			// lish is lazy — doWork Phase 1 may replace this.lish after manifest fetch.
			getLish: (): IStoredLISH => this.lish,
			isDestroyed: (): boolean => this.destroyed,
			isDisabled: (): boolean => this.disabled,
			onSetError: (code, detail): void => this.setError(code, detail),
			onRetry: (info): void => this.onRetry?.(info),
			emitAllocProgress: (p, total): void => this.emitAllocProgress(p, total),
			onPeerConnectionLost: (peerID): void => this.onPeerConnectionLost(peerID),
			onChunkVerified: (peerID): void => this.onPeerDelivered(peerID),
			announcedHave: (peerID): boolean => this.seederHave.has(peerID),
		});
	}

	// Main download loop — returns only when fully downloaded (or throws on error)
	async download(): Promise<void> {
		trace(`[DL] download() state=${this.state}, destroyed=${this.destroyed}, disabled=${this.disabled}`);
		if (this.destroyed) throw new CodedError(ErrorCodes.DOWNLOAD_CANCELLED);
		if (this.state !== 'initialized') throw new CodedError(ErrorCodes.DOWNLOADER_NOT_INITIALIZED);
		// Initialization discovers the LISH ID. Registration of the exclusive HAVE owner
		// starts only after the transfer layer atomically gives this downloader the LISH slot;
		// peer-disconnect subscriptions are independently owned per downloader.
		this.registerAnnouncementHandler();
		if (this.needsManifest) {
			this.transitionTo('awaiting-manifest', 'download() needs manifest');
			await this.callForPeers();
		} else {
			this.transitionTo('preparing', 'download() has manifest');
			trace(`[DL] calling doWork, state=${this.state}`);
			await this.doWork();
			trace(`[DL] doWork returned, state=${this.state}, peers=${this.peerManager.size()}`);
		}
		if (this.destroyed) throw new CodedError(ErrorCodes.DOWNLOAD_CANCELLED);
		// An error set before anyone waited has no one to reject: report it here, or the wait
		// below would never end.
		const early = this.getError();
		if (early) throw new CodedError(early.code as any, early.detail);
		// Wait until state reaches 'downloaded' — doWork may change state asynchronously
		if ((this.state as State) !== 'downloaded') {
			await new Promise<void>((resolve, reject) => {
				this.downloadResolve = resolve;
				this.downloadReject = reject;
			});
		}
		// Terminal success: release network subscriptions. The transfer layer drops a
		// completed downloader from its map without calling destroy(), so this is the
		// only place the handlers get torn down on the happy path.
		this.disposeNetworkHandlers();
	}

	async doWork(): Promise<void> {
		return this.trackLifecycle(
			this.doWorkInternal().catch(error => {
				if (!(error instanceof CodedError && (error.code === ErrorCodes.DISK_FULL || error.code === ErrorCodes.DISK_SPACE_UNAVAILABLE || error.code === ErrorCodes.LISH_UNSAFE_PATH))) throw error;
				if (!this.destroyed) this.setError(error.code, error.detail);
			})
		);
	}

	private trackLifecycle<T>(operation: Promise<T>): Promise<T> {
		this.activeLifecyclePromises.add(operation);
		operation.then(
			() => this.activeLifecyclePromises.delete(operation),
			() => this.activeLifecyclePromises.delete(operation)
		);
		return operation;
	}

	/** Hold the work mutex for one run of the download. */
	private runExclusively(run: () => Promise<void>): Promise<void> {
		return this.workMutex.runExclusive(() =>
			run().catch(error => {
				this.runFailed = true;
				throw error;
			})
		);
	}

	private async doWorkInternal(): Promise<void> {
		if (this.destroyed) return;
		if (this.disabled) return;
		// Throttle: don't re-enter within 10s of last exhausted cycle
		if (this.lastExhaustedTime > 0 && Date.now() - this.lastExhaustedTime < 10000) {
			trace(`[DL] doWork throttled (${Math.round((Date.now() - this.lastExhaustedTime) / 1000)}s since exhaust)`);
			return;
		}
		// Skip if downloadChunks is already running — new peers get picked up dynamically
		if (this.workMutex.isLocked()) {
			trace(`[DL] doWork skipped — workMutex locked`);
			return;
		}
		await this.runExclusively(async () => {
			// Re-check after acquiring the mutex — destroy() may have fired while we were queued.
			if (this.destroyed) return;
			const pausesAtStart = this.pauses;
			const pausedSinceStart = (): boolean => this.disabled || this.pauses !== pausesAtStart;
			// Phase 1: fetch manifest from a peer if needed
			if (this.state === 'awaiting-manifest') {
				if (this.peerManager.size() === 0) return;
				// LIVE iteration on purpose (Map iterators tolerate deletes and visit entries
				// added mid-loop): a peer joining via HAVE while we await another's manifest
				// gets its turn in THIS pass — its doWork() trigger no-ops on the locked mutex.
				for (const [peerID, client] of this.peerManager.entries()) {
					let manifest: import('@shared').IStoredLISH | null = null;
					try {
						manifest = await this.requestPeerManifest(client);
					} catch (error: any) {
						if (this.destroyed) return;
						this.noteManifestRefusal(error, peerID);
						if (error instanceof CodedError && error.code === ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE) {
							// Any peer can claim an over-limit chunk size under this ID, so one answer
							// must not end the download while another peer may serve the real manifest.
							// It fails only once no connected peer is left to ask (see after the loop).
							this.peerManager.remove(peerID, 'drop');
							continue;
						}
						// A structurally malformed manifest (mapped to PEER_INVALID_REQUEST) is this
						// peer's fault — keeping it would leave the download stuck asking the same
						// bad peer forever while discovery skips it as "connected". A peer whose message
						// limit is below the manifest size cannot send it until its operator raises the limit.
						if (error instanceof CodedError && (error.code === ErrorCodes.PEER_INVALID_REQUEST || error.code === ErrorCodes.PEER_MANIFEST_TOO_LARGE)) {
							this.peerManager.remove(peerID, 'drop');
							continue;
						}
						console.warn(`[DL] Manifest request failed: ${error.message?.slice(0, 120) ?? error}`);
					}
					if (this.destroyed) return;
					if (manifest && isMetadataOnly(manifest)) {
						// The peer holds a placeholder itself; asking it again on every pass never ends.
						this.peerManager.remove(peerID, 'drop');
						continue;
					}
					if (manifest) {
						// Refused only when destroyed or when an import stored another publisher meanwhile;
						// that import disables this download (forceDisableDownload → destroy), so the peer is not dropped.
						if (!(await this.storeManifest(manifest))) return;
						this.onManifestImported?.(this.lishID);
						this.missingChunks = this.dataServer.getMissingChunks(this.lishID);
						this.needsManifest = false;
						this.endQuestions();
						this.manifestRefusal = null;
						console.log(`[DL] Got manifest: ${manifest.files?.length ?? 0} files, ${this.missingChunks.length} chunks`);
						this.transitionTo('preparing', 'doWork() got manifest');
						break;
					}
				}
				if (this.needsManifest) {
					this.reportManifestRefusal();
					return;
				}
			}
			// Phase 2: create directory structure (skip if already has downloaded chunks — files already allocated)
			if (this.state === 'preparing') {
				// Validate download directory: if resuming (some chunks exist), check the dir itself;
				// for fresh downloads, check parent (dir will be created by mkdir)
				const hasDownloadedChunks = this.dataServer.getAllChunkCount(this.lishID) > this.dataServer.getMissingChunks(this.lishID).length;
				const checkPath = hasDownloadedChunks ? this.downloadDir : dirname(this.downloadDir);
				try {
					await access(checkPath, constants.R_OK | constants.W_OK);
				} catch (err: any) {
					if (this.destroyed) return;
					const code = err.code === 'EACCES' || err.code === 'EPERM' ? ErrorCodes.DIRECTORY_ACCESS_DENIED : ErrorCodes.IO_NOT_FOUND;
					this.setError(code, this.downloadDir);
					return;
				}
				if (this.destroyed) return;
				// Empty-manifest recovery: a LISH that lists nothing and has no chunk on record is a
				// placeholder, so we need a manifest re-fetch before we can do anything else. (Was the
				// side-effect inside the former needsFileAllocation() — kept here to preserve control flow.)
				if (isMetadataOnly(this.lish) && this.dataServer.getAllChunkCount(this.lishID) === 0) {
					console.warn(`[DL] ${this.lishID.slice(0, 8)}: nothing listed in the manifest, requesting manifest from peers`);
					this.needsManifest = true;
					this.transitionTo('awaiting-manifest', 'doWork phase 2: empty manifest, re-fetch');
				}
				const missingBeforeAlloc = await this.fileAllocator.findMissingFiles(this.lish);
				if (this.destroyed) return;
				if (this.localPublisher !== null && hasDownloadedChunks && missingBeforeAlloc.length > 0) {
					for (const index of missingBeforeAlloc) this.dataServer.resetFileChunks(this.lishID, index);
					this.missingChunks = this.dataServer.getMissingChunks(this.lishID);
				}
				// A chunk no in-flight budget can hold would be refused at its first request anyway.
				// Checked here so that its files do not take up the disk first, and after the reset
				// above, which can make a stored chunk missing again.
				const oversized = this.chunkDownloader?.oversizedChunk();
				if (oversized) {
					this.setError(oversized.code, oversized.detail);
					return;
				}
				const totalChunksForProgress = this.dataServer.getAllChunkCount(this.lishID) || this.missingChunks.length;
				const downloadedForProgress = totalChunksForProgress - this.missingChunks.length;
				console.debug(`[DL] preparing ${this.lishID.slice(0, 8)}: ${downloadedForProgress}/${totalChunksForProgress}, missing=${this.missingChunks.length}`);
				// Folders are created only by an allocation, so a missing one calls for it as a missing file does.
				const allocate = missingBeforeAlloc.length > 0 || (!this.needsManifest && (await this.fileAllocator.hasMissingDirectories(this.lish)));
				if (this.destroyed) return;
				if (allocate) {
					console.debug(`[DL] allocating files for ${this.lishID.slice(0, 8)}`);
					this.progressReporter.emit({ downloadedChunks: 0, totalChunks: totalChunksForProgress, peers: 0, bytesPerSecond: 0, filePath: '__allocating__' });
					await this.fileAllocator.allocateStructure(this.lish, (p: AllocationProgress) => this.emitAllocProgress(p, totalChunksForProgress), this.abortController.signal);
					if (this.destroyed) return;
				} else {
					trace(`[DL] skipping allocation for ${this.lishID.slice(0, 8)} (files exist)`);
				}
				trace(`[DL] phase 2 done: ${this.lishID.slice(0, 8)}`);
				this.progressReporter.emit({ downloadedChunks: downloadedForProgress, totalChunks: totalChunksForProgress, peers: 0, bytesPerSecond: 0 });
				this.transitionTo('downloading', 'doWork() phase 2 complete');
			}
			// Phase 3: download chunks
			if (this.state === 'downloading') {
				if (this.missingChunks.length === 0) {
					const missingFileIndexes = await this.fileAllocator.findMissingFiles(this.lish);
					if (this.destroyed) return;
					if (missingFileIndexes.length === 0) {
						console.log(`[DL] Complete: ${this.lishID.slice(0, 8)}`);
						this.transitionTo('downloaded', 'doWork() all chunks present');
						this.downloadResolve?.();
						return;
					}
					// Reset only the missing files' chunks (surgical, not full manifest re-fetch)
					console.warn(`[DL] ${this.lishID.slice(0, 8)}: ${missingFileIndexes.length} files missing on disk, resetting their chunks`);
					for (const fi of missingFileIndexes) {
						await this.fileAllocator.allocateFile(this.lish, fi, this.abortController.signal);
						if (this.destroyed) return;
						this.dataServer.resetFileChunks(this.lishID, fi);
					}
					this.missingChunks = this.dataServer.getMissingChunks(this.lishID);
					// Continue downloading the reset chunks
				}
				if (this.peerManager.size() === 0) {
					console.debug(`[DL] no peers, calling for peers (banned: ${this.peerManager.bannedSize()})`);
					await this.callForPeers();
					if (this.destroyed) return;
					// Wait briefly for have responses via GossipSub before giving up
					if (this.peerManager.size() === 0) await new Promise(r => setTimeout(r, 2000));
					// A pause is not a search that found nobody: the resume starts the next one.
					if (this.destroyed || pausedSinceStart()) return;
					if (this.peerManager.size() === 0) {
						console.debug(`[DL] no peers found, retry in 10s`);
						this.lastExhaustedTime = Date.now();
						this.scheduleRetry();
						return;
					}
				}
				// The peers of before the pause wait for this run to end before they are dialed.
				if (pausedSinceStart()) return;
				if (this.peerManager.size() !== 0) {
					this.resetRetryBackoff();
					this.downloadActive = true;
					try {
						await this.chunkDownloader!.run();
					} finally {
						this.downloadActive = false;
						// Reset for next doWork iteration. Dead-code `lastServingPeerCount` never goes non-zero
						// but stays reset here to preserve the original semantics (separate audit item).
						this.lastServingPeerCount = 0;
					}
					if (this.destroyed) return;
					const remaining = this.dataServer.getMissingChunks(this.lishID);
					if (remaining.length === 0) {
						const missingFiles = await this.fileAllocator.findMissingFiles(this.lish);
						if (this.destroyed) return;
						if (missingFiles.length === 0) {
							console.log(`[DL] Complete: ${this.lishID.slice(0, 8)}`);
							this.transitionTo('downloaded', 'doWork() complete after downloadChunks');
							this.downloadResolve?.();
							return;
						}
						console.warn(`[DL] ${this.lishID.slice(0, 8)}: ${missingFiles.length} files missing on disk after downloadChunks, resetting`);
						for (const fi of missingFiles) {
							await this.fileAllocator.allocateFile(this.lish, fi, this.abortController.signal);
							if (this.destroyed) return;
							this.dataServer.resetFileChunks(this.lishID, fi);
						}
						// Fall through to retry with reset chunks
					}
					// A pause closed the peers under the run; they did not run out, and the resume dials them again.
					if (pausedSinceStart()) return;
					// The run closed its peers all at once, which offers their places to nobody. A peer that connects before the lock is free would start no run.
					void this.workMutex.waitForUnlock().then(() => this.offerFreePlaces());
					// The run closed its peers as it ended, so these were connected since then and nobody has asked them yet.
					if (this.peerManager.size() > 0) {
						void this.workMutex
							.waitForUnlock()
							.then(() => this.doWork())
							.catch(e => {
								if (!(e instanceof CodedError && e.code === ErrorCodes.DOWNLOAD_CANCELLED)) console.error('[DL] doWork error:', e);
							});
						return;
					}
					console.log(`[DL] ${remaining.length} chunks missing, retrying in 10s`);
					this.lastExhaustedTime = Date.now();
					this.scheduleRetry();
					return;
				}
			}
		});
	}

	static setMaxDownloadSpeed(kbPerSec: number): void {
		downloadLimiter.setLimit(kbPerSec);
	}

	/** Drop timing debt left by a transfer runtime that has been fully drained. */
	static resetDownloadSpeedLimiter(): void {
		downloadLimiter.reset();
	}

	/** The limit of peers per LISH may have been raised: peers that wait for a place are dialed now. */
	static offerPlacesOfAll(): void {
		for (const downloader of Downloader.takingPeers) downloader.offerFreePlaces();
	}

	private callForPeers(): Promise<void> {
		return this.trackManifestDiscovery(() => this.callForPeersInternal());
	}

	private async callForPeersInternal(): Promise<void> {
		if (this.destroyed) return;
		console.debug(`[DL] callForPeers: ${this.lishID.slice(0, 8)} on ${this.networkIDs.length} networks, peers: ${this.peerManager.size()}`);
		// GossipSub broadcast — seeders respond with a unicast HAVE over the LISH protocol
		// (see network.handleWant → LISHClient.announceHave → Downloader.onHaveAnnouncement).
		const msg: WantMessage = { type: 'want', lishID: this.lishID };
		for (const nid of this.networkIDs) {
			if (this.destroyed) return;
			await this.network.broadcast(lishTopic(nid), msg).catch((err: any) => trace(`[DL] broadcast WANT on ${nid}: ${err?.message ?? err}`));
			if (this.destroyed) return;
		}
		// probeTopicPeers runs only via the adaptive peer-discovery timer (scheduleNextPeerDiscovery), not here
		// — avoids stale stream issues.
		trace(`[DL] callForPeers done: ${this.peerManager.size()} peers`);
		this.scheduleNextPeerDiscovery();
	}

	private trackManifestDiscovery(operation: () => Promise<void>): Promise<void> {
		this.manifestDiscoveryInFlight++;
		return this.trackLifecycle(
			operation().finally(() => {
				this.manifestDiscoveryInFlight--;
				this.reportManifestRefusal();
			})
		);
	}

	private probeTopicPeers(): Promise<void> {
		this.probeOwed = false;
		this.probesRunning++;
		return this.trackManifestDiscovery(() =>
			this.probeTopicPeersInternal().finally(() => {
				this.probesRunning--;
				this.offerFreePlaces();
			})
		);
	}

	private async probeTopicPeersInternal(): Promise<void> {
		if (this.destroyed) return;
		const topicPeers = new Set<string>();
		for (const nid of this.networkIDs) {
			for (const p of this.network.getTopicPeers(nid)) topicPeers.add(p);
		}
		console.debug(`[DL] probeTopicPeers: ${topicPeers.size} topic, ${this.peerManager.size()} connected, ${this.peerManager.bannedSize()} banned`);
		let foundNew = false;
		for (const peerID of topicPeers) {
			if (this.destroyed) return;
			if (!this.peerManager.hasCapacity()) {
				trace(`[DL] probe skip: per-LISH peer cap reached`);
				break;
			}
			if (this.peerManager.has(peerID)) {
				trace(`[DL] probe skip ${peerID.slice(0, 12)}: connected`);
				continue;
			}
			if (this.peerManager.isBanned(peerID)) {
				trace(`[DL] probe skip ${peerID.slice(0, 12)}: banned`);
				continue;
			}
			if (this.peerManager.isDropped(peerID)) {
				trace(`[DL] probe skip ${peerID.slice(0, 12)}: dropped`);
				continue;
			}
			// A dial under way holds its place here too; whoever has the data answers the WANT and is remembered.
			if (this.offered.has(peerID)) {
				trace(`[DL] probe skip ${peerID.slice(0, 12)}: dialed already`);
				continue;
			}
			if (!this.hasFreePlace(peerID)) {
				trace(`[DL] probe skip: the dials under way hold the free places`);
				this.probeOwed = true;
				break;
			}
			const place = this.holdPlace(peerID);
			const have = this.seederHave.get(peerID);
			try {
				trace(`[DL] probing ${peerID.slice(0, 12)}`);
				let manifest: import('@shared').IStoredLISH | null = null;
				try {
					manifest = await withLISHClient(this.network, peerID, place.signal, client => {
						place.asks = true;
						if (this.turnedAway.has(peerID)) this.endQuestion(peerID);
						return this.requestPeerManifest(client);
					});
				} catch (error: any) {
					// Any manifest error (unreachable, malformed, over-limit) → this peer is dropped below and
					// another serves it. Keep over-limit and publisher refusals pending while any
					// connected peer or discovery attempt remains (see reportManifestRefusal).
					// Mid-download the probe is just a "do you have this LISH?" test, so it never fails
					// the transfer there.
					if (this.needsManifest) this.noteManifestRefusal(error, peerID);
					console.debug(`[DL] probe ${peerID.slice(0, 12)}: manifest error ${error.code ?? error.message?.slice(0, 60) ?? error}`);
				}
				if (this.destroyed) return;

				// A peer holding only a placeholder has nothing to give; probing it again never ends.
				if (!manifest || isMetadataOnly(manifest)) {
					// One that announced the LISH since it was asked, or whose question was needless, has it, whatever came of that.
					if (!place.attempt.signal.aborted && this.seederHave.get(peerID) === have) {
						this.peerManager.remove(peerID, 'drop');
						// A pause during the question owes it a dial, and the resume forgets who was dropped.
						this.pausedPeers.delete(peerID);
					} else this.turnAway(peerID);
					continue;
				}

				place.asks = false;
				if (this.needsManifest) {
					// Protect manifest import with workMutex to prevent race with doWork()
					await this.workMutex.runExclusive(async () => {
						if (this.destroyed || !this.needsManifest) return; // double-check after acquiring lock
						if (!(await this.storeManifest(manifest))) return;
						this.onManifestImported?.(this.lishID);
						this.missingChunks = this.dataServer.getMissingChunks(this.lishID);
						this.needsManifest = false;
						this.endQuestions();
						this.manifestRefusal = null;
						this.transitionTo('preparing', 'probeTopicPeers() got manifest');
						console.log(`[DL] Got manifest from ${peerID.slice(0, 12)}: ${manifest.files?.length ?? 0} files, ${this.missingChunks.length} chunks`);
					});
				}
				if (this.destroyed) return;

				const { stream: dlStream, connectionType } = await this.network.dialProtocolByPeerId(peerID, LISH_PROTOCOL, place.signal);
				// Re-checked after the dial: the download may have been stopped or finished while it ran.
				if (this.wantsNoPeers()) {
					dlStream.abort(new Error('download no longer wants peers'));
					return;
				}
				// Atomic add — if onHaveAnnouncement concurrently added this peer during our dial,
				// tryAdd returns false and we close the duplicate stream. No check-then-act race.
				const dlClient = new LISHClient(dlStream);
				if (!this.addPeer(peerID, dlClient, connectionType)) {
					dlClient.abort(new Error('duplicate peer stream'));
					trace(`[DL] probe ${peerID.slice(0, 12)}: already connected, closing duplicate`);
					continue;
				}
				this.lastExhaustedTime = 0;
				foundNew = true;
				console.debug(`[DL] probe: ${peerID.slice(0, 12)} connected [${connectionType}] (total: ${this.peerManager.size()})`);
			} catch (err: any) {
				console.debug(`[DL] probe ${peerID.slice(0, 12)} unreachable: ${err.message?.slice(0, 80)}`);
			} finally {
				this.releasePlace(peerID);
			}
		}
		if (foundNew && !this.downloadActive && !this.destroyed) {
			this.doWork().catch(e => {
				if (!(e instanceof CodedError && e.code === ErrorCodes.DOWNLOAD_CANCELLED)) console.error('[DL] doWork error:', e);
			});
		}
	}

	/**
	 * Adaptive delay for the next peer-discovery cycle, chosen by current peer count.
	 * Fewer peers → more aggressive discovery; once we have plenty, back off significantly.
	 * Replaces the old fixed 15s cadence which was extremely noisy on busy networks.
	 */
	private getPeerDiscoveryDelay(): number {
		const count = this.peerManager.size();
		if (count === 0) return 120_000; // 2min — ramp-up / no peers found yet
		if (count < 6) return 300_000; // 5min — 1–5 peers, still hungry
		if (count < 20) return 600_000; // 10min — 6–19 peers, comfortable
		return 1_800_000; // 30min — 20+ peers, plenty
	}

	private clearPeerDiscoveryTimer(): void {
		if (this.peerDiscoveryTimer) {
			clearTimeout(this.peerDiscoveryTimer);
			this.peerDiscoveryTimer = undefined;
		}
		// The wait for HAVE answers belongs to a round: whoever stops or restarts discovery ends it, and the next round sets it again.
		if (this.refusalGraceTimer) {
			clearTimeout(this.refusalGraceTimer);
			this.refusalGraceTimer = undefined;
		}
	}

	private clearReconnectTimers(): void {
		for (const timer of this.reconnectTimers.keys()) clearTimeout(timer);
		this.reconnectTimers.clear();
		this.returning.clear();
	}

	/**
	 * A seeder's connection died mid-transfer (a relay hitting its data limit, a NAT mapping
	 * expiring, a reset). It still has the data, so dial it again straight away rather than
	 * waiting for its next HAVE, which its want cooldown holds back for a minute. A peer whose
	 * connection keeps dying without delivering anything is quarantined like any other dropped
	 * peer; one that delivers a verified chunk between losses starts its budget over (see
	 * {@link onPeerDelivered}).
	 */
	private onPeerConnectionLost(peerID: NodeID): void {
		if (this.destroyed || this.disabled) return;
		const now = Date.now();
		const recent = (this.reconnectAttempts.get(peerID) ?? []).filter(at => now - at < Downloader.RECONNECT_WINDOW_MS);
		// With many peers to dial, those of one that is gone are further apart than the window.
		const failedDials = this.doubtful.get(peerID) ?? 0;
		if (recent.length >= Downloader.RECONNECT_MAX_ATTEMPTS || failedDials > Downloader.RECONNECT_MAX_ATTEMPTS) {
			console.log(`[DL] Peer ${peerID.slice(0, 12)}: ${recent.length} connections lost in ${Downloader.RECONNECT_WINDOW_MS / 1000}s, ${failedDials} dials failed in a row, dropping`);
			this.peerManager.remove(peerID, 'drop');
			return;
		}
		recent.push(now);
		this.reconnectAttempts.set(peerID, recent);
		// Not after a dial that failed or a second connection in a row that brought nothing: a peer that waits may do better.
		if (failedDials === 0 && recent.length === 1) this.returning.add(peerID);
		const timer = setTimeout(() => {
			this.reconnectTimers.delete(timer);
			this.returning.delete(peerID);
			// It came back by itself; on the list it would take the next free place from one that waits.
			if (this.peerManager.has(peerID)) return;
			// Through the queue of free places: dialed on its own, it would come on top of the dials that hold them.
			// One whose connection worked a moment ago is the surest of all that wait.
			const others = this.doubtful.has(peerID) ? [] : [...this.turnedAway];
			for (const [other] of others) this.turnedAway.delete(other);
			this.turnAway(peerID);
			for (const [other, heardOf] of others) if (other !== peerID) this.turnedAway.set(other, heardOf);
			this.endQuestion(peerID);
			this.offerFreePlaces();
			// With nobody left to dial, a refusal that waited for this timer is due.
			this.reportManifestRefusal();
		}, 1000 * recent.length);
		this.reconnectTimers.set(timer, peerID);
	}

	/**
	 * A verified chunk proves the connection worked. A fast transfer over a relay loses its
	 * circuit at every data limit (1 GiB); counting those losses as failures quarantined a
	 * healthy seeder after its fourth gigabyte. Merely reconnecting proves nothing and does
	 * not reset the budget, so a peer that drops right after every dial is still caught.
	 */
	private onPeerDelivered(peerID: NodeID): void {
		this.reconnectAttempts.delete(peerID);
	}

	/** Give the peer a place in this download, with what it announced last, also during its dial. One refused only because all are taken is remembered for {@link offerFreePlaces}. */
	private addPeer(peerID: NodeID, client: LISHClient, connectionType: ConnectionType): boolean {
		this.doubtful.delete(peerID);
		if (this.resuming) {
			this.turnAway(peerID);
			return false;
		}
		const have = this.seederHave.get(peerID);
		if (this.peerManager.tryAdd(peerID, client, connectionType, have && this.havePercentOf(have.chunks))) {
			// It may have announced itself again during its dial. Left on the list, it would come before those that wait since when it is lost.
			this.turnedAway.delete(peerID);
			this.returning.delete(peerID);
			return true;
		}
		if (!this.peerManager.has(peerID)) this.turnAway(peerID);
		return false;
	}

	/** Have the peer, just heard of, wait for a free place. One that waits already keeps its turn. */
	private turnAway(peerID: NodeID): void {
		this.turnedAway.set(peerID, Date.now());
	}

	private havePercentOf(chunks: HaveChunks): number {
		return chunks === 'all' ? 100 : Math.round((chunks.length / (this.dataServer.getAllChunkCount(this.lishID) || 1)) * 100);
	}

	/** Whether one more peer can be dialed for this download now, `peerID` also for the place it has kept itself. */
	private hasFreePlace(peerID?: NodeID): boolean {
		const kept = peerID !== undefined && this.returning.has(peerID) ? 1 : 0;
		return !this.resuming && this.placesHeld() - kept < this.peerManager.freePlaces();
	}

	private placesHeld(): number {
		return [...this.offered.values()].filter(({ holds }) => holds).length + this.returning.size;
	}

	/** Hold a place for the peer while it is dialed, or also asked whether it has the LISH. The download or `attempt` ends that by the `signal`. */
	private holdPlace(peerID: NodeID): { asks: boolean; readonly attempt: AbortController; readonly signal: AbortSignal } {
		const attempt = new AbortController();
		const place = {
			holds: true,
			asks: false,
			attempt,
			signal: AbortSignal.any([this.abortController.signal, attempt.signal]),
			timer: setTimeout(() => {
				place.holds = false;
				this.offerFreePlaces();
			}, Downloader.PLACE_HOLD_MS),
		};
		this.offered.set(peerID, place);
		this.returning.delete(peerID);
		return place;
	}

	/** Spare a peer that has announced the LISH the question whether it has it: the whole manifest of a big one would hold up its first chunk. */
	private endQuestion(peerID: NodeID): void {
		const place = this.offered.get(peerID);
		if (place?.asks && !this.needsManifest && this.seederHave.has(peerID)) place.attempt.abort();
	}

	/** The same for all that wait, once the manifest is here or a resume has them dialed. */
	private endQuestions(): void {
		for (const peerID of this.turnedAway.keys()) this.endQuestion(peerID);
	}

	/**
	 * Keep what the peer has just announced. Its dial may be going on through addresses it has left, one
	 * after another. It ends when a new dial gets further: over the connection the peer has made, or at an
	 * address it had not announced before. A connection through a relay has limits, so no dial takes it.
	 */
	private noteHave({ peerID, multiaddrs, chunks }: HaveAnnouncement): void {
		const before = this.seederHave.get(peerID)?.multiaddrs;
		this.seederHave.set(peerID, { multiaddrs, chunks });
		this.endQuestion(peerID);
		const place = this.offered.get(peerID);
		if (place && !place.asks && (this.network.hasDirectConnection(peerID) || !multiaddrs.every(address => before?.includes(address)))) place.attempt.abort();
	}

	/** The dial of the peer is over: the place is taken by it or goes to the next one. */
	private releasePlace(peerID: NodeID): void {
		clearTimeout(this.offered.get(peerID)?.timer);
		this.offered.delete(peerID);
		this.offerFreePlaces();
	}

	/**
	 * Dial as many of the peers turned away as there are free places. A peer without any missing chunk
	 * can take the last place first; once it is dropped, the next HAVE of a full seeder is up to a
	 * minute away. A dial that brings nobody passes the place on to the next one.
	 */
	private offerFreePlaces(): void {
		if (this.wantsNoPeers()) return;
		const [sure, unsure]: [NodeID[], NodeID[]] = [[], []];
		for (const [peerID, heardOf] of this.turnedAway) (this.doubtful.has(peerID) || Date.now() - heardOf > Downloader.HEARD_OF_MS ? unsure : sure).push(peerID);
		for (const [turn, peerID] of [...sure, ...unsure].entries()) {
			if (!this.hasFreePlace()) return;
			// One place stays free for a peer that announces itself meanwhile, unless it is the only one.
			if (turn >= sure.length && this.placesHeld() > 0 && this.placesHeld() + 1 >= this.peerManager.freePlaces()) break;
			// It announced itself again while it is dialed, and stays on the list in case that dial fails.
			if (this.offered.has(peerID)) continue;
			this.turnedAway.delete(peerID);
			if (this.peerManager.has(peerID) || this.isPeerRuledOut(peerID)) continue;
			const { signal } = this.holdPlace(peerID);
			this.reconnectPeer(peerID, signal).catch(e => trace(`[DL] free place for ${peerID.slice(0, 12)} error: ${e?.message ?? e}`));
		}
		// One round at a time: the one that runs goes on to its next peer by itself.
		if (this.probeOwed && this.probesRunning === 0 && this.hasFreePlace()) this.probeTopicPeers().catch(e => trace(`[DL] owed probe error: ${e?.message ?? e}`));
	}

	/** Dial the peer for the place {@link offerFreePlaces} holds for it, then pass the place on. */
	private reconnectPeer(peerID: NodeID, signal: AbortSignal): Promise<void> {
		// A peer coming back can still supply the manifest, so a refusal waits for it as for any other
		// attempt, and so it does for the next one that waits for the place.
		return this.trackManifestDiscovery(() =>
			this.reconnectPeerInternal(peerID, signal).finally(() => {
				this.releasePlace(peerID);
			})
		);
	}

	private async reconnectPeerInternal(peerID: NodeID, signal: AbortSignal): Promise<void> {
		if (this.wantsNoPeers() || this.peerManager.has(peerID) || this.isPeerRuledOut(peerID)) return;
		const have = this.seederHave.get(peerID);
		const pauses = this.pauses;
		try {
			if (have) await this.connectToPeer(peerID, have.multiaddrs, signal);
			else {
				// Found by probing a gossip neighbour, so no HAVE was kept: dial by identity.
				const { stream, connectionType } = await this.network.dialProtocolByPeerId(peerID, LISH_PROTOCOL, signal);
				const client = new LISHClient(stream);
				// Re-checked after the dial: the download or the peer may have been ruled out while it ran.
				if (this.wantsNoPeers() || this.isPeerRuledOut(peerID) || !this.addPeer(peerID, client, connectionType)) {
					client.abort(new Error('reconnect not needed'));
					void this.network.hangUpIfLeft(peerID);
					return;
				}
			}
		} catch (err: any) {
			console.debug(`[DL] reconnect ${peerID.slice(0, 12)} failed: ${err?.message?.slice(0, 80) ?? err}`);
			// Says nothing about a peer that got here another way meanwhile, and after a pause the resume dials again.
			if (this.peerManager.has(peerID) || this.pauses !== pauses) return;
			// It announced the LISH during the dial and waits for a free place already.
			if (this.seederHave.get(peerID) !== have && this.turnedAway.has(peerID)) return;
			this.doubtful.set(peerID, (this.doubtful.get(peerID) ?? 0) + 1);
			this.onPeerConnectionLost(peerID);
			return;
		}
		if (this.wantsNoPeers() || !this.peerManager.has(peerID)) return;
		console.log(`[DL] Peer ${peerID.slice(0, 12)} reconnected (total: ${this.peerManager.size()})`);
		// Losing the last seeder ended the chunk run as "exhausted"; its 10 s retry wait must not hold back the peer that is back.
		this.lastExhaustedTime = 0;
		this.clearRetryTimer();
		if (!this.downloadActive)
			this.doWork().catch(e => {
				if (!(e instanceof CodedError && e.code === ErrorCodes.DOWNLOAD_CANCELLED)) console.error('[DL] doWork error:', e);
			});
	}

	/**
	 * Schedule the next peer-discovery cycle (callForPeers + probeTopicPeers).
	 * Self-rescheduling: each fired callback re-schedules itself with a freshly computed delay.
	 * Idempotent — if a timer is already pending it stays.
	 */
	private scheduleNextPeerDiscovery(): void {
		if (this.peerDiscoveryTimer) return;
		if (this.destroyed) return;
		if (this.disabled) return;
		if (this.state === 'downloaded' || this.state === 'error') return;
		const delay = this.getPeerDiscoveryDelay();
		trace(`[DL] next peer discovery in ${Math.round(delay / 1000)}s (peers=${this.peerManager.size()})`);
		this.peerDiscoveryTimer = setTimeout(() => {
			this.peerDiscoveryTimer = undefined;
			this.runPeerDiscoveryCycle().catch(e => trace(`[DL] discovery cycle error: ${e?.message ?? e}`));
		}, delay);
	}

	/**
	 * Manually trigger an immediate peer-discovery cycle (e.g. user clicked "Find peers" in UI).
	 * Cancels any pending scheduled cycle, runs immediately, then re-schedules normally.
	 * Cheap by design — if the user clicks repeatedly, each click sends another `want` broadcast;
	 * remote peers rate-limit their `have` responses so the spam is harmless.
	 */
	triggerPeerDiscovery(): void {
		if (this.destroyed) return;
		if (this.disabled) return;
		if (this.state === 'downloaded' || this.state === 'error') return;
		this.clearPeerDiscoveryTimer();
		console.debug(`[DL] manual peer discovery trigger for ${this.lishID.slice(0, 8)}`);
		this.runPeerDiscoveryCycle().catch(e => trace(`[DL] manual discovery cycle error: ${e?.message ?? e}`));
	}

	private runPeerDiscoveryCycle(): Promise<void> {
		return this.trackManifestDiscovery(() => this.runPeerDiscoveryCycleInternal());
	}

	private async runPeerDiscoveryCycleInternal(): Promise<void> {
		if (this.destroyed) return;
		if (this.state === 'downloaded') return;
		if (this.state !== 'downloading' && this.state !== 'awaiting-manifest') {
			// State not eligible right now — just re-schedule, will check again next time.
			this.scheduleNextPeerDiscovery();
			return;
		}
		const before = this.peerManager.size();
		const round = ++this.discoveryRoundsBegun;
		// NOTE: bannedPeers is NEVER cleared here — bans are persistent for the app session.
		this.peerManager.maybeResetDroppedAfter5Min();
		this.lastExhaustedTime = 0;
		// Broadcast want so all peers (including probe-only) respond with have + chunk availability.
		await this.callForPeers().catch((err: any) => trace(`[DL] cycle callForPeers failed (will retry): ${err?.message ?? err}`));
		if (this.wantsNoPeers()) return;
		await this.probeTopicPeers();
		this.lastFullDiscoveryRound = round;
		this.lastFullDiscoveryRoundAt = Date.now();
		if (!this.downloadActive && !this.destroyed && this.peerManager.size() > before)
			this.doWork().catch(e => {
				if (!(e instanceof CodedError && e.code === ErrorCodes.DOWNLOAD_CANCELLED)) console.error('[DL] doWork error:', e);
			});
		this.scheduleNextPeerDiscovery();
	}

	private onHaveAnnouncement(ann: HaveAnnouncement): Promise<void> {
		return this.trackManifestDiscovery(() => this.onHaveAnnouncementInternal(ann));
	}

	private async onHaveAnnouncementInternal(ann: HaveAnnouncement): Promise<void> {
		if (this.destroyed) return;
		if (ann.lishID !== this.lishID) return;
		this.doubtful.delete(ann.peerID);
		if (this.disabled) {
			// Kept for the resume; the seeder does not answer again for a minute.
			this.noteHave(ann);
			return;
		}
		const peerIDShort = ann.peerID.slice(0, 12);
		const chunks = ann.chunks === 'all' ? 'ALL' : `${(ann.chunks as any[])?.length ?? 0}`;
		const addrTypes = ann.multiaddrs.map(a => (Circuit.matches(multiaddr(a)) ? 'RELAY' : 'DIRECT'));
		// Peer sent have → it has data now, remove from dropped (but not if banned — bans are permanent)
		if (this.peerManager.isBanned(ann.peerID)) {
			trace(`[DL] HAVE from ${peerIDShort} ignored: banned`);
			return;
		}
		if (this.peerManager.clearDropped(ann.peerID)) console.debug(`[DL] ${peerIDShort} removed from droppedPeers (sent have)`);
		this.noteHave(ann);
		console.debug(`[DL] HAVE from ${peerIDShort}: ${chunks} chunks [${addrTypes.join(',')}], active=${this.downloadActive}`);
		if (this.peerManager.has(ann.peerID)) {
			// Update availability for already-connected peer
			this.peerManager.updateHavePercent(ann.peerID, this.havePercentOf(ann.chunks));
			this.chunkDownloader?.notifyPeerHave(ann.peerID, ann.chunks);
			return;
		}
		// The dials under way hold places too, and one of them may be to this very peer.
		if (this.offered.has(ann.peerID) || !this.hasFreePlace(ann.peerID)) {
			trace(`[DL] HAVE from ${peerIDShort} put off: dialed already, or per-LISH peer cap reached`);
			this.turnAway(ann.peerID);
			return;
		}
		const { signal } = this.holdPlace(ann.peerID);
		try {
			await this.connectToPeer(ann.peerID, ann.multiaddrs, signal);
		} catch (err: any) {
			console.debug(`[DL] connectToPeer failed: ${peerIDShort}: ${err.message?.slice(0, 80)}`);
			return;
		} finally {
			this.releasePlace(ann.peerID);
		}
		if (this.destroyed) return;
		this.lastExhaustedTime = 0;
		if (!this.downloadActive && !this.destroyed)
			this.doWork().catch(e => {
				if (!(e instanceof CodedError && e.code === ErrorCodes.DOWNLOAD_CANCELLED)) console.error('[DL] doWork error:', e);
			});
	}

	private async connectToPeer(peerID: NodeID, multiaddrStrings: string[], signal: AbortSignal): Promise<void> {
		const multiaddrs: Multiaddr[] = multiaddrStrings.map(ma => multiaddr(ma));
		trace(`[DL] dialing ${peerID.slice(0, 12)} via ${multiaddrs.length} addrs`);
		const { stream, connectionType } = await this.network.dialProtocol(multiaddrs, LISH_PROTOCOL, signal);
		// Re-checked after the dial: the download or the peer may have been ruled out while it ran.
		if (this.wantsNoPeers() || this.isPeerRuledOut(peerID)) {
			stream.abort(new Error('download no longer wants peers'));
			// The dial also opened a connection; one to a peer of a lishnet left meanwhile must go too.
			void this.network.hangUpIfLeft(peerID);
			return;
		}
		// Atomic add — if probeTopicPeers concurrently added the same peer during our dial,
		// tryAdd returns false; close the duplicate stream to avoid a leak.
		const client = new LISHClient(stream);
		if (!this.addPeer(peerID, client, connectionType)) {
			client.abort(new Error('duplicate peer stream'));
			trace(`[DL] connectToPeer ${peerID.slice(0, 12)}: already connected, closing duplicate`);
			return;
		}
		console.debug(`[DL] peer ${peerID.slice(0, 12)} connected [${connectionType}] (total: ${this.peerManager.size()})`);
	}

	/**
	 * Bridge from FileAllocator's AllocationProgress events to the Downloader's
	 * onProgress shape (filePath: '__allocating__', fileDownloadedChunks is the
	 * aggregate allocation percentage, allocatingFile / allocatingFileProgress
	 * describe the file currently being zero-filled).
	 */
	private emitAllocProgress(p: AllocationProgress, totalChunks: number): void {
		const pct = p.totalBytes > 0 ? Math.round((p.totalBytesWritten / p.totalBytes) * 100) : 0;
		const filePct = p.fileSize > 0 ? Math.round((p.fileBytesWritten / p.fileSize) * 100) : 100;
		this.progressReporter.emit({
			downloadedChunks: 0,
			totalChunks,
			peers: 0,
			bytesPerSecond: 0,
			filePath: '__allocating__',
			fileDownloadedChunks: pct,
			allocatingFile: p.filePath,
			allocatingFileProgress: filePct,
		});
	}
}
