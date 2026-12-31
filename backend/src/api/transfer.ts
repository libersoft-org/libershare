import { destroyAllDownloaders, TransferTeardownError } from './transfer-teardown.ts';
export { destroyAllDownloaders, TransferTeardownError } from './transfer-teardown.ts';
import { type Networks } from '../lishnet/lishnets.ts';
import { type DataServer } from '../lish/data-server.ts';
import { type DownloadResponse, type IStoredLISH, type LISHid, CodedError, ErrorCodes, isMetadataOnly } from '@shared';
import { Downloader } from '../protocol/downloader.ts';
import { conservativeDatasetRoot } from '../lish/dataset-root.ts';
import { assertStoredDatasetOpens, storedDatasetFilesPresent, storedDatasetFoldersPresent } from '../lish/stored-dataset.ts';
import { getActiveUploads, disableUpload, enableUpload, getEnabledUploads, setUploadRecoveryHooks, clearAllUploads } from '../protocol/lish-protocol.ts';
import { join, dirname } from 'path';
import { access, constants } from 'fs/promises';
import { isBusy, getBusyReason } from './busy.ts';
import { restoreTransferBatch } from './transfer-restore.ts';
import { ErrorRecovery } from './error-recovery.ts';
import type { Settings } from '../settings.ts';
import { Utils } from '../utils.ts';
import { forgetResizedFiles } from '../lish/disk-check.ts';
import { setPeerEmit, startPeerEmitter, subscribePeers, unsubscribePeers, getDebugSnapshot } from '../protocol/peer-tracker.ts';
import { type ProgressInfo } from '../protocol/progress-reporter.ts';
import { withLISHOwnership } from '../lish/lish-ownership.ts';
const assert = Utils.assertParams;
type EmitFn = (client: any, event: string, data: any) => void;
type BroadcastFn = (event: string, data: any) => void;

export function buildDownloadProgressEvent(dataServer: Pick<DataServer, 'getTransferStats'>, lishID: string, info: ProgressInfo): { lishID: string; totalDownloadedBytes: number } & ProgressInfo {
	return { lishID, ...info, totalDownloadedBytes: dataServer.getTransferStats(lishID).downloadedBytes };
}

export function buildDownloadCompleteEvent(dataServer: Pick<DataServer, 'getTransferStats'>, downloadDir: string, lishID: string): { downloadDir: string; lishID: string; totalDownloadedBytes: number } {
	return { downloadDir, lishID, totalDownloadedBytes: dataServer.getTransferStats(lishID).downloadedBytes };
}

interface ActiveTransfer {
	lishID: string;
	/** `starting`: a download was asked for and the backend still looks at what is on the disk. */
	type: 'downloading' | 'allocating' | 'starting' | 'uploading' | 'upload-disabled' | 'upload-enabled' | 'download-enabled';
	peers: number;
	bytesPerSecond: number;
}

interface TransferHandlers {
	download: (p: { networkID: string; lishPath: string; acceptUnverified?: boolean }, client: any) => Promise<DownloadResponse>;
	disableDownload: (p: { lishID: string }) => { success: boolean };
	/** `verify`: check the data on the disk first, so that chunks of files changed since are downloaded again. */
	/** With `unlessPaused` nothing is started when the user has turned the download off last, and the answer says `paused`. */
	enableDownload: (p: { lishID: string; verify?: boolean; unlessPaused?: boolean }, client?: any) => Promise<{ success: boolean; waitsForNetwork?: true; paused?: true }>;
	disableUpload: (p: { lishID: string }) => { success: boolean };
	enableUpload: (p: { lishID: string }) => { success: boolean };
	getActiveTransfers: () => ActiveTransfer[];
	subscribePeers: (p: { lishID: string }, client: any) => boolean;
	unsubscribePeers: (p: { lishID: string }, client: any) => boolean;
	debugPeers: (p: { lishID?: string }) => ReturnType<typeof getDebugSnapshot>;
	findPeers: (p: { lishID: string }) => { success: boolean };
	/** Close transfer admission and wait for handlers already past the gate. */
	pauseAll: () => Promise<void>;
	/** Tear down all in-memory transfer state (factory reset). Not a WS endpoint. */
	clearAll: (options?: { preserveRecovery?: boolean }) => Promise<TransferRestoreSnapshot>;
	/** Clear upload runtime after inbound protocol handlers and the node are stopped. */
	clearUploads: () => void;
	/** Restore persisted downloads while public transfer admission remains closed. */
	restoreAll: (lishIDs: Set<string>, snapshot?: TransferRestoreSnapshot, isKnown?: (networkID: string) => boolean) => Promise<void>;
	/** Re-open transfer admission after factory-reset orchestration finishes. */
	resumeAll: () => void;
}

/**
 * Synchronous admission plus an asynchronous drain barrier. A factory reset closes the
 * gate before its first await, so a handler that already passed the gate is counted and
 * every later handler is rejected until the reset explicitly re-opens admission.
 */
export class TransferAdmissionGate {
	private closed = false;
	private active = 0;
	private drainWaiters = new Set<() => void>();

	tryEnter(): (() => void) | null {
		if (this.closed) return null;
		this.active++;
		let left = false;
		return () => {
			if (left) return;
			left = true;
			this.active--;
			if (this.active !== 0) return;
			for (const resolve of this.drainWaiters) resolve();
			this.drainWaiters.clear();
		};
	}

	async closeAndDrain(): Promise<void> {
		this.closed = true;
		if (this.active === 0) return;
		await new Promise<void>(resolve => this.drainWaiters.add(resolve));
	}

	open(): void {
		if (this.active !== 0) throw new Error('Cannot open transfer admission before active operations drain');
		this.closed = false;
	}

	get isClosed(): boolean {
		return this.closed;
	}
}

type PersistDownloadFn = (lishID: string, enabled: boolean) => void;
let downloadEnabledLishs = new Set<string>();
let persistDownloadEnabled: PersistDownloadFn | null = null;

export function initDownloadState(enabled: Set<string>, persistFn: PersistDownloadFn): void {
	downloadEnabledLishs = enabled;
	persistDownloadEnabled = persistFn;
}

export function getDownloadEnabledLishs(): Set<string> {
	return downloadEnabledLishs;
}
export function isDownloadEnabled(lishID: string): boolean {
	return downloadEnabledLishs.has(lishID);
}
export function markDownloadEnabled(lishID: string): void {
	downloadEnabledLishs.add(lishID);
	persistDownloadEnabled?.(lishID, true);
}
let _activeDownloaders: Map<string, any> | null = null;
// Same indirection for the suspended-by-leave map: it lives in the handler closure,
// but LISH deletion happens outside it and must be able to forget the LISH.
let _networkSuspended: Map<string, Set<string>> | null = null;
/** Whether the user still has a download on that does not run: one that ended with an error is off, and its claim only keeps its lishnets. */
let _isStoredOn: (lishID: string) => boolean = () => true;
let _waitsForNetwork = (_lishID: string, _bound: ReadonlySet<string>): boolean => true;
/** The downloads that are started again by themselves once the backend or its node has started. */
let _toResume = (): string[] => [];
/**
 * Same indirection for the last-manual-intent record. Deleting a LISH happens outside the
 * handler closure, and an enable already waiting on an in-flight attempt re-reads this to
 * decide whether to try again — an intent left behind would start a fresh download for a
 * LISH whose files are being removed right now.
 */
let _lastManualIntent: Map<string, boolean> | null = null;
/**
 * Per-LISH request counter. Anything that cancels outstanding work for a LISH bumps it, and
 * a start captures it before it is scheduled — so a start whose reason to exist was revoked
 * while it sat in the queue recognises the revocation instead of only looking for an
 * explicit "off". Removing the intent alone is not enough: absence is not refusal, and the
 * start would read it as "nobody objects" and re-enable the download it was told to forget.
 */
let _requestEpoch: Map<string, number> | null = null;
/** Same indirection for the pauses of the user: an item that is deleted or replaced takes them along. Each keeps the lishnets of a download that has no downloader to know them. */
let _pausedByUser: Map<string, ReadonlySet<string> | undefined> | null = null;
/** Same indirection for the lishnets the downloads belong to. */
let _keptNetworks: Map<string, ReadonlySet<string>> | null = null;
export function setKeptNetworksRef(ref: Map<string, ReadonlySet<string>>): void {
	_keptNetworks = ref;
}
export function setActiveDownloadersRef(ref: Map<string, any>): void {
	_activeDownloaders = ref;
}
export function setNetworkSuspendedRef(ref: Map<string, Set<string>>, waits: typeof _waitsForNetwork = () => true, toResume: typeof _toResume = () => [], isOn: typeof _isStoredOn = () => true): void {
	_networkSuspended = ref;
	_isStoredOn = isOn;
	_waitsForNetwork = waits;
	_toResume = toResume;
}
/**
 * The downloads that go on by themselves once a lishnet they belong to is joined. One that is on
 * may still be kept for that, such as whole data that waited for a verification: it waits for nothing.
 * Neither does one that an error, such as one of the disk, has turned off, nor one whose lishnet is joined
 * again but whose start failed, unless a verification it is owed kept it from starting: the next one that
 * comes to its end starts it.
 * Right after the start of the backend, one that was on before waits as well, although it is still on; so does one
 * that a restart of the node has ended, until the node runs again, which after a failed start may take a while.
 */
export function getNetworkSuspendedLishs(): string[] {
	const suspended = [...(_networkSuspended ?? [])].filter(([lishID, bound]) => !downloadEnabledLishs.has(lishID) && _waitsForNetwork(lishID, bound) && _isStoredOn(lishID)).map(([lishID]) => lishID);
	return [...new Set([...suspended, ..._toResume()])];
}
export function setLastManualIntentRef(ref: Map<string, boolean>): void {
	_lastManualIntent = ref;
}
export function setRequestEpochRef(ref: Map<string, number>): void {
	_requestEpoch = ref;
}
export function setPausedByUserRef(ref: Map<string, ReadonlySet<string> | undefined>): void {
	_pausedByUser = ref;
}
/** Void every start for this LISH that has already been scheduled but has not run yet. */
function revokeScheduledStarts(lishID: string): void {
	_requestEpoch?.set(lishID, (_requestEpoch.get(lishID) ?? 0) + 1);
}
/** Turn the download of a LISH off that another one replaced: nothing of the old one counts for the new. */
export function disableReplacedDownload(lishID: string): Promise<void> {
	_networkSuspended?.delete(lishID);
	_pausedByUser?.delete(lishID);
	_keptNetworks?.delete(lishID);
	return forceDisableDownload(lishID);
}

/** Turn a download off after an error. A later start still finds its lishnets and a pause by the user. */
export async function forceDisableDownload(lishID: string): Promise<void> {
	downloadEnabledLishs.delete(lishID);
	const claimed = _networkSuspended?.get(lishID);
	if (claimed?.size) _keptNetworks?.set(lishID, claimed);
	_networkSuspended?.delete(lishID);
	// The download is off now; an enable still waiting on an in-flight attempt must read
	// that and not restart it.
	_lastManualIntent?.set(lishID, false);
	revokeScheduledStarts(lishID);
	persistDownloadEnabled?.(lishID, false);
	await destroyActiveDownloader(lishID);
}

/** Destroy and remove active downloader WITHOUT changing DB flags. */
export async function destroyActiveDownloader(lishID: string): Promise<void> {
	// A start may put a new one in its place while it ends, which must not go on with nobody knowing of it.
	for (let dl; (dl = _activeDownloaders?.get(lishID));) {
		await dl.destroy();
		if (_activeDownloaders!.get(lishID) === dl) _activeDownloaders!.delete(lishID);
	}
}

/**
 * A fresh downloader was torn down before it ever started, because the state it was
 * built from changed while the manifest was being read. Not a download error: nothing
 * failed and nothing is broken, so the caller reports "not started" rather than
 * stamping an error on the LISH the user would then have to clear by hand.
 */
export class DownloadStartAbandoned extends Error {
	readonly lishID: string;

	constructor(lishID: string, reason: string) {
		super(`Download ${lishID.slice(0, 8)} not started: ${reason}`);
		this.name = 'DownloadStartAbandoned';
		this.lishID = lishID;
	}
}

/** Atomically install one downloader per LISH and fully dispose a losing candidate. */
export async function claimActiveDownloader<T extends Pick<Downloader, 'destroy'>>(activeDownloaders: Map<string, T>, lishID: string, candidate: T): Promise<{ downloader: T; claimed: boolean }> {
	const current = activeDownloaders.get(lishID);
	if (current) {
		if (current === candidate) return { downloader: current, claimed: true };
		await candidate.destroy();
		return { downloader: current, claimed: false };
	}
	activeDownloaders.set(lishID, candidate);
	return { downloader: candidate, claimed: true };
}

/** Remove in-memory download state without DB persist (for LISH deletion). */
export async function removeDownloadState(lishID: string): Promise<void> {
	downloadEnabledLishs.delete(lishID);
	// A LISH deleted while its download was suspended by a leave must drop its resume
	// claim too. Left behind, the entry survives the LISH: every later lishnet join
	// retries a LISH that no longer exists, and re-importing the same id would resume
	// a download the user never asked for again.
	_networkSuspended?.delete(lishID);
	// The LISH is going away, so every older request for it is void — including one parked
	// on an in-flight attempt, which would otherwise wake up, read "the user wants this
	// on", and start a fresh download into a directory that is being deleted.
	_lastManualIntent?.delete(lishID);
	_pausedByUser?.delete(lishID);
	_keptNetworks?.delete(lishID);
	revokeScheduledStarts(lishID);
	await destroyActiveDownloader(lishID);
}

/**
 * Remember what {@link removeDownloadState} forgets, for a deletion or a replacement that may fail.
 *
 * @returns puts it back, unless the user has paused the download since: whether it was on, the lishnets it belongs to and an earlier pause.
 */
export function rememberDownloadState(lishID: string): () => void {
	const on = downloadEnabledLishs.has(lishID);
	const paused = _pausedByUser?.has(lishID) || (!on && resumedPauses.has(lishID));
	const waits = _networkSuspended?.has(lishID);
	const kept = _keptNetworks?.get(lishID);
	const networkIDs = _networkSuspended?.get(lishID) ?? _pausedByUser?.get(lishID) ?? kept ?? _activeDownloaders?.get(lishID)?.getOriginalNetworkIDs?.();
	const bound = networkIDs && new Set<string>(networkIDs);
	return () => {
		if (kept) _keptNetworks?.set(lishID, kept);
		if (paused || _pausedByUser?.has(lishID)) {
			_pausedByUser?.set(lishID, bound);
			return;
		}
		if (bound && (on || waits)) _networkSuspended?.set(lishID, bound);
		if (on) markDownloadEnabled(lishID);
	};
}

/** Paused downloads whose resume is under way. One that a deletion overtakes starts nothing, so they stay paused. */
const resumedPauses = new Set<string>();

/** LISHs that are being deleted with their data. */
const heldStarts = new Set<string>();

/** Refuse every start of a download until the returned function is called: a deletion that fails puts back what it was before. */
export function holdDownloadStarts(lishID: string): () => void {
	heldStarts.add(lishID);
	return () => void heldStarts.delete(lishID);
}

/** Return only configured lishnets that are also joined by this running node. */
export function getJoinedEnabledNetworkIDs(networks: Pick<Networks, 'getEnabled' | 'isJoined'>): string[] {
	return networks
		.getEnabled()
		.filter(network => networks.isJoined(network.networkID))
		.map(network => network.networkID);
}

export interface TransferRestoreState {
	readonly networkIDs: string[];
	readonly originalNetworkIDs: string[];
	readonly disabled: boolean;
	readonly suspended: boolean;
}

export type TransferRestoreSnapshot = Map<string, TransferRestoreState>;

export type DownloadRestorePlan = { kind: 'resume'; networkIDs: string[] } | { kind: 'suspend'; networkIDs: string[] };

/** Keep a restored download on its original lishnets instead of rebinding it. */
export function planDownloadRestore(state: TransferRestoreState, isJoined: (networkID: string) => boolean): DownloadRestorePlan {
	const originalNetworkIDs = [...new Set(state.originalNetworkIDs.length > 0 ? state.originalNetworkIDs : state.networkIDs)];
	const joinedNetworkIDs = originalNetworkIDs.filter(isJoined);
	if (joinedNetworkIDs.length > 0) return { kind: 'resume', networkIDs: joinedNetworkIDs };
	return { kind: 'suspend', networkIDs: originalNetworkIDs };
}

/** Stop error recovery for a LISH (call when LISH is deleted). Returns what schedules it again when the deletion fails. */
let _stopRecoveryFn: ((lishID: string) => () => void) | null = null;
export function setStopRecoveryFn(fn: (lishID: string) => () => void): void {
	_stopRecoveryFn = fn;
}
export function stopRecoveryForLISH(lishID: string): () => void {
	return _stopRecoveryFn?.(lishID) ?? (() => {});
}

/** Give up the recovery of a download whose verification failed or was stopped: only the user starts it again. */
let _giveUpDownloadRecoveryFn: ((lishID: string) => void) | null = null;
export function giveUpDownloadRecovery(lishID: string): void {
	_giveUpDownloadRecoveryFn?.(lishID);
}

/** Restart download for a LISH if it was enabled, also one that waits for a lishnet: that may have been joined meanwhile, or its data may be whole by now. Called after busy state clears. */
let _enableDownloadFn: ((p: { lishID: string }) => Promise<{ success: boolean }>) | null = null;
export function setEnableDownloadFn(fn: (p: { lishID: string }) => Promise<{ success: boolean }>): void {
	_enableDownloadFn = fn;
}
/** Whether a downloader of the LISH works now, neither paused nor failed. */
export function isDownloadRunning(lishID: string): boolean {
	const downloader = _activeDownloaders?.get(lishID);
	return !!downloader && downloader.isDisabled?.() !== true && !downloader.getError?.();
}

/** Pause a running download that stays on: its data are to be verified before it goes on. */
export function holdDownload(lishID: string): void {
	if (isDownloadRunning(lishID)) _activeDownloaders!.get(lishID).disable();
}

export function restartDownloadIfEnabled(lishID: string): void {
	if ((downloadEnabledLishs.has(lishID) || (_networkSuspended?.has(lishID) && _isStoredOn(lishID))) && _enableDownloadFn) {
		_enableDownloadFn({ lishID }).catch((err: any) => {
			console.error(`[Transfer] restartDownloadIfEnabled(${lishID.slice(0, 8)}) failed:`, err?.message ?? err);
		});
	}
}

/** Enable downloading for a LISH from outside the transfer module (e.g. after import). */
export function triggerEnableDownload(lishID: string): void {
	if (_enableDownloadFn) {
		_enableDownloadFn({ lishID }).catch((err: any) => {
			console.error(`[Transfer] triggerEnableDownload(${lishID.slice(0, 8)}) failed:`, err?.message ?? err);
		});
	}
}

/** What {@link LeftDownloaderDeps} the handler below needs from the transfer handlers. */
export interface LeftDownloaderDeps {
	readonly networks: Pick<Networks, 'isJoined'>;
	readonly downloadEnabledLishs: Set<string>;
	readonly networkSuspended: Map<string, Set<string>>;
	readonly activeDownloaders: Map<string, Downloader>;
	readonly recovery: Pick<ErrorRecovery, 'stop'>;
	readonly broadcast?: ((event: string, data: any) => void) | undefined;
}

/**
 * What leaving a lishnet does to ONE download — see the observer in
 * {@link initTransferHandlers} for why each is handled on its own.
 *
 * Lifted out of that closure so the isolation it exists for can be exercised directly:
 * the observer's whole point is that one download blowing up must not cost the ones
 * behind it their cleanup, and that is not something the surrounding handlers can be
 * asked to demonstrate.
 */
export function handleLeftDownloader(deps: LeftDownloaderDeps, networkID: string, lishID: string, dl: Downloader): Promise<void> | undefined {
	const ids = dl.getNetworkIDs?.() ?? [];
	if (!ids.includes(networkID)) return;
	if (ids.some(id => deps.networks.isJoined(id))) {
		// Another joined lishnet can still source this download — keep it
		// running but stop using the network we just left, otherwise the
		// downloader keeps broadcasting WANTs and probing peers on a topic
		// we are no longer part of.
		dl.removeNetwork?.(networkID);
		return;
	}
	// Drop the left lishnet here too. The download is about to be disabled, but
	// disabled is not discarded: rejoining a DIFFERENT lishnet of this download
	// resumes it, and anything left in the set would then be broadcast on
	// again — a topic we are no longer part of.
	dl.removeNetwork?.(networkID);
	// Drop the runtime enabled flag (no DB persist) so `lishs.list` reports the
	// download as stopped and restartDownloadIfEnabled cannot silently revive it
	// while no usable lishnet is joined. The DB flag stays untouched, so an app
	// restart with the lishnet re-joined resumes the download.
	// One that already waits for a lishnet is not on: its data were verified when one was joined, so it did not start.
	const wasEnabled = deps.downloadEnabledLishs.has(lishID) || deps.networkSuspended.has(lishID);
	deps.downloadEnabledLishs.delete(lishID);
	// Cancel any pending error-recovery timer for this LISH — otherwise
	// ErrorRecovery, holding the captured downloadWasEnabled=true, could
	// re-enable the download once the IO condition clears even though the
	// user just stopped it by leaving the network.
	deps.recovery.stop(lishID);
	let cleanup: Promise<void> | undefined;
	if (wasEnabled) {
		// Persisted download — retain the disabled downloader and remember it as
		// suspended-by-leave so onNetworkJoined can resume it after rejoin.
		console.log(`[Transfer] ${lishID.slice(0, 8)}: last joined lishnet left, disabling download`);
		dl.disable();
		// Bind resume to the download's ORIGINAL lishnets (not the current set,
		// which removeNetwork may have shrunk) so only a re-join of a lishnet this
		// download actually belongs to resumes it.
		deps.networkSuspended.set(lishID, new Set(dl.getOriginalNetworkIDs?.() ?? dl.getNetworkIDs?.() ?? []));
	} else {
		// Transient download (from the `download` handler, never enabled/persisted)
		// has no resume claim — destroy it and drop it from the map instead of
		// leaking a disabled downloader with a dangling download() promise and
		// registered network handlers (a fresh start of the same LISH would
		// otherwise overwrite the map entry without disposing this one).
		console.log(`[Transfer] ${lishID.slice(0, 8)}: last joined lishnet left, dropping transient download`);
		cleanup = dl.destroy().then(() => {
			if (deps.activeDownloaders.get(lishID) === dl) deps.activeDownloaders.delete(lishID);
		});
	}
	// dl.disable() alone emits nothing over WS — tell the FE the download
	// stopped, and whether it goes on by itself: a pause of all must not leave that one out.
	deps.broadcast?.('transfer.download:disabled', { lishID, ...(wasEnabled ? { waitsForNetwork: true } : {}) });
	return cleanup;
}

export function initTransferHandlers(networks: Networks, dataServer: DataServer, dataDir: string, emit: EmitFn, broadcast?: BroadcastFn, settings?: Settings, triggerVerification?: (lishID: string) => void, finalizeDownloadAdmitted?: (lishID: string) => Promise<{ success: boolean }>): TransferHandlers {
	const activeDownloaders = new Map<string, Downloader>();
	const transferAdmission = new TransferAdmissionGate();
	const pendingDownloaderCleanups = new Set<Promise<void>>();
	const pendingDownloadLifecycles = new Set<Promise<void>>();
	setActiveDownloadersRef(activeDownloaders);

	function trackDownloadLifecycle(lifecycle: Promise<void>): void {
		pendingDownloadLifecycles.add(lifecycle);
		lifecycle.then(
			() => pendingDownloadLifecycles.delete(lifecycle),
			() => pendingDownloadLifecycles.delete(lifecycle)
		);
	}

	// Preserve source bindings while waiting for a lishnet or for verification after
	// restart. Empty means no known binding; otherwise resume only on a bound network.
	// Explicit disable removes the claim so a later rejoin cannot override the user.
	const networkSuspended = new Map<string, Set<string>>();
	/** Whether a lishnet a download with this claim can come from is joined, and the download was told so. */
	const isAnyJoined = (bound: ReadonlySet<string> | undefined): boolean => [...(bound?.size ? bound : getJoinedEnabledNetworkIDs(networks))].some(id => networks.isJoinAnnounced(id));
	/** The downloads that were on before the restart have been started, or suspended for want of a lishnet. */
	let resumed = false;
	/** The downloads ended together with the node, with the lishnets each of them belongs to, until it runs again. */
	const endedWithNode = new Map<string, ReadonlySet<string>>();
	const isStoredOn = (lishID: string): boolean => dataServer.getDownloadEnabledLishs().has(lishID);
	const isToStart = (lishID: string): boolean => !activeDownloaders.has(lishID) && !isBusy(lishID) && !isStoredComplete(lishID);
	setNetworkSuspendedRef(
		networkSuspended,
		(lishID, bound) => !isAnyJoined(bound) || pendingDownloads.has(lishID) || isBusy(lishID) || dataServer.isVerifyPending(lishID),
		() => {
			const ended = [...endedWithNode].filter(([lishID, bound]) => !isAnyJoined(bound) && isStoredOn(lishID) && isToStart(lishID)).map(([lishID]) => lishID);
			// The rest of those that are on wait only as long as none is started: before that, and while the node does not run.
			return (resumed && !transferAdmission.isClosed) || isAnyJoined(undefined) ? ended : [...ended, ...[...downloadEnabledLishs].filter(isToStart)];
		},
		isStoredOn
	);

	// When a lishnet is left, stop any download bound EXCLUSIVELY to it: a
	// downloader keeps running as long as at least one of its networks is still
	// joined (multi-network downloads can still source chunks elsewhere). Only
	// when none of its networks remain joined is there no peer source left, so we
	// disable it (leaving DB/enabled flags untouched — a re-join can resume it).
	// Each downloader is handled in its own try/catch. This runs as a lishnet observer, and
	// the transition it is told about has ALREADY happened — the topic is unsubscribed and
	// the membership dropped — so a throw here cannot undo anything, and the observer is not
	// run a second time. One downloader that blew up used to take every downloader after it
	// with it: they kept broadcasting WANTs on a topic this node had left, with nothing left
	// to come back and stop them.
	networks.onNetworkLeft = (networkID: string) => {
		for (const [lishID, dl] of activeDownloaders) {
			try {
				handleLeftFor(networkID, lishID, dl);
			} catch (err: any) {
				console.error(`[Transfer] ${lishID.slice(0, 8)}: handling the leave of ${networkID.slice(0, 8)} failed:`, err?.message ?? err);
			}
		}
	};

	/** See {@link handleLeftDownloader}; this only supplies what that needs. */
	function handleLeftFor(networkID: string, lishID: string, dl: Downloader): void {
		const cleanup = handleLeftDownloader({ networks, downloadEnabledLishs, networkSuspended, activeDownloaders, recovery, broadcast }, networkID, lishID, dl);
		if (!cleanup) return;
		if (!pausedByUser.has(lishID)) keptNetworks.delete(lishID);
		pendingDownloaderCleanups.add(cleanup);
		void cleanup.catch(err => console.error(`[Transfer] ${lishID.slice(0, 8)}: destroy on leave failed:`, err?.message ?? err)).finally(() => pendingDownloaderCleanups.delete(cleanup));
	}

	// When a previously-left lishnet is re-joined in-process, resume downloads that
	// were suspended because it was their last joined network. Their DB enabled flag
	// was intentionally left on (see onNetworkLeft), so re-enabling here restores the
	// pre-leave state without waiting for an app restart. Only downloads still bound
	// to the re-joined network and still suspended are resumed.
	// Per download, in its own try/catch, for the same reason as the leave observer above:
	// the join has already happened and nothing re-runs this, so one downloader that throws
	// must not cost every download behind it its resume.
	networks.onNetworkJoined = (networkID: string) => {
		// Re-attach the rejoined network to still-running multi-network downloaders
		// that dropped it when it was left (no-op if never bound to it or already active).
		for (const [lishID, dl] of activeDownloaders) {
			try {
				dl.addNetwork?.(networkID);
			} catch (err: any) {
				console.error(`[Transfer] ${lishID.slice(0, 8)}: re-attaching ${networkID.slice(0, 8)} failed:`, err?.message ?? err);
			}
		}
		// Resume a suspended download only when a lishnet it is BOUND to re-joins (an
		// empty bound set = no known binding → resume on any join). Drop the suspension
		// ONLY once the resume actually succeeds — a transient failure (busy verifying,
		// still no joined lishnet) must be retried on the next join.
		for (const [lishID, bound] of [...networkSuspended]) {
			if (bound.size > 0 && !bound.has(networkID) && !areDeleted(bound)) continue;
			try {
				enableDownload({ lishID }, undefined, false)
					.then(r => {
						// Drop the claim this resume was started for, never whatever is in the map
						// by the time it answers. A leave landing while the resume ran files a NEW
						// claim under the same LISH, and deleting that one would throw away the
						// newer decision — the download then waits for a rejoin that has nothing
						// left to find.
						if (r.success && networkSuspended.get(lishID) === bound) {
							networkSuspended.delete(lishID);
							console.log(`[Transfer] ${lishID.slice(0, 8)}: lishnet re-joined, download resumed`);
						}
					})
					.catch(err => console.error(`[Transfer] resume-on-rejoin ${lishID.slice(0, 8)} failed:`, err?.message ?? err));
			} catch (err: any) {
				console.error(`[Transfer] resume-on-rejoin ${lishID.slice(0, 8)} failed:`, err?.message ?? err);
			}
		}
	};

	// Error recovery: auto-retry when IO conditions clear
	const recovery = new ErrorRecovery({
		attemptRecover: async (lishID, downloadWasEnabled, uploadWasEnabled, isCurrentAttempt): Promise<boolean | 'deferred'> => {
			if (!isCurrentAttempt()) return false;
			if (isBusy(lishID)) return 'deferred';
			let ok = true;
			// A verification that failed or that the user stopped holds the download back until they resume it, but not the sharing.
			const shareOnly = uploadWasEnabled && dataServer.isVerifyPending(lishID);
			if (downloadWasEnabled && !shareOnly) {
				const result = await enableDownload({ lishID }, undefined, false, isCurrentAttempt);
				// One that now waits for its lishnet goes on at the join; the sharing does not wait for that.
				if (!result.success && !(networkSuspended.has(lishID) && !isAnyJoined(networkSuspended.get(lishID)))) ok = false;
			}
			// A switch-off that landed while the download was restarting is the user's last word.
			if (!isCurrentAttempt()) return false;
			if (uploadWasEnabled && ok) ok = resumeUpload(lishID, isCurrentAttempt);
			return !ok && isBusy(lishID) ? 'deferred' : ok;
		},
		broadcast: (event, data): void => {
			broadcast?.(event, data);
		},
		getLISH: lishID => {
			if (!dataServer.get(lishID)) return null;
			const directory = dataServer.getDataPath(lishID);
			const missing = dataServer.getMissingChunks(lishID).length;
			return { id: lishID, hasData: dataServer.getAllChunkCount(lishID) > missing, missing, ...(directory ? { directory } : {}) };
		},
		checkAccess: async (path, downloadID): Promise<void> => {
			await access(path, constants.R_OK | constants.W_OK);
			// The download would fail at once on one it cannot look at, and be recovered again without end.
			const lish = downloadID !== undefined && dataServer.get(downloadID);
			if (lish) await assertStoredDatasetOpens(dataServer, lish);
		},
		// While one runs or waits for its turn, nothing is known yet.
		isDownloadHeld: lishID => dataServer.isVerifyPending(lishID) && !isBusy(lishID),
	});

	function startRecoveryIfEnabled(lishID: string, errorCode: string, prev: { downloadEnabled: boolean; uploadEnabled: boolean }): void {
		if (settings?.get('network.autoErrorRecovery') === false) return;
		recovery.start(lishID, errorCode, prev);
	}

	/**
	 * The lishnets each download was started in, to which it belongs until it ends or its LISH is removed or
	 * replaced: any later start is in these, whatever others are joined by then. Not a claim: the join of one starts nothing.
	 */
	const keptNetworks = new Map<string, ReadonlySet<string>>();
	setKeptNetworksRef(keptNetworks);

	function keepNetworks(lishID: string, networkIDs: string[] | undefined): void {
		if (networkIDs?.length) keptNetworks.set(lishID, new Set(networkIDs));
	}

	/** Whether a download was started in lishnets of which none exists any more. */
	function areDeleted(bound: Iterable<string> | undefined): boolean {
		const networkIDs = [...(bound ?? [])];
		return networkIDs.length > 0 && networkIDs.every(id => networks.exists?.(id) === false && !networks.isJoined(id));
	}

	/** Let a download whose lishnets were all deleted go on in any other. */
	function forgetDeletedNetworks(lishID: string): void {
		if (areDeleted(networkSuspended.get(lishID))) networkSuspended.set(lishID, new Set());
		if (areDeleted(pausedByUser.get(lishID))) pausedByUser.set(lishID, new Set());
		if (areDeleted(keptNetworks.get(lishID))) keptNetworks.delete(lishID);
	}

	/** How many starts of a download came past the check whether its LISH is busy. A resume during which none did was refused. */
	const startsBegun = new Map<string, number>();
	const startsOf = (lishID: string): number => startsBegun.get(lishID) ?? 0;

	/** A download that ended with an error waits for its recovery or the user, not for the join of a lishnet. */
	function dropClaim(lishID: string): void {
		keepNetworks(lishID, [...(networkSuspended.get(lishID) ?? [])]);
		networkSuspended.delete(lishID);
	}

	async function download(p: { networkID: string; lishPath: string; acceptUnverified?: boolean }, client: any): Promise<DownloadResponse> {
		const leave = transferAdmission.tryEnter();
		if (!leave) throw new CodedError(ErrorCodes.DOWNLOAD_ERROR, 'Transfers are paused during factory reset');
		try {
			return await downloadAdmitted(p, client);
		} finally {
			leave();
		}
	}

	async function downloadAdmitted(p: { networkID: string; lishPath: string; acceptUnverified?: boolean }, client: any): Promise<DownloadResponse> {
		assert(p, ['networkID', 'lishPath']);
		const network = networks.getRunningNetwork();
		const downloader = new Downloader(join(dataDir, 'downloads', Date.now().toString()), network, dataServer, p.networkID);
		let claim: Awaited<ReturnType<typeof claimActiveDownloader<Downloader>>>;
		try {
			await downloader.init(p.lishPath, p.acceptUnverified === true);
			claim = await withLISHOwnership(downloader.getLISHID(), async () => {
				await downloader.prepareLocalDownload();
				// The chunks on record would be taken for whole, whatever the verification did not get to. One that runs or is queued still will.
				if (dataServer.isVerifyPending(downloader.getLISHID()) && getBusyReason(downloader.getLISHID()) !== 'verifying') throw new CodedError(ErrorCodes.DOWNLOAD_ERROR, 'The data of the stored LISH have to be verified first, which a resume of its download does');
				return claimActiveDownloader(activeDownloaders, downloader.getLISHID(), downloader);
			});
		} catch (error) {
			await downloader.destroy();
			throw error;
		}
		const lishID = downloader.getLISHID();
		const downloadDir = claim.downloader.getDownloadDirectory();
		if (!claim.claimed) return { downloadDir };

		pausedByUser.delete(lishID);
		launchClaimedDownloader(downloader, client, dataServer.getPublisher(lishID) != null);
		return { downloadDir };
	}

	function disableDownload(p: { lishID: string }): { success: boolean } {
		assert(p, ['lishID']);
		if (transferAdmission.isClosed) return { success: false };
		// Kept apart from its downloader, which does not outlive the leave of its last lishnet.
		const bound = activeDownloaders.get(p.lishID)?.getOriginalNetworkIDs?.();
		pausedByUser.set(p.lishID, networkSuspended.get(p.lishID) ?? pausedByUser.get(p.lishID) ?? (bound?.length ? new Set(bound) : keptNetworks.get(p.lishID)));
		return turnOffDownload(p);
	}

	function turnOffDownload(p: { lishID: string }): { success: boolean } {
		lastManualIntent.set(p.lishID, false);
		revokeScheduledStarts(p.lishID);
		networkSuspended.delete(p.lishID);
		recovery.stop(p.lishID);
		downloadEnabledLishs.delete(p.lishID);
		persistDownloadEnabled?.(p.lishID, false);
		const dl = activeDownloaders.get(p.lishID);
		if (dl) dl.disable();
		const send = broadcast ?? (() => {});
		send('transfer.download:disabled', { lishID: p.lishID });
		return { success: true };
	}

	/**
	 * In-flight enable attempts, keyed by LISH. Holds the PROMISE, not just the id:
	 * callers that arrive while one is running must receive its real outcome. A
	 * synthetic `{ success: true }` is read by onNetworkJoined as a completed resume,
	 * so it drops the suspension claim — and if the attempt it did not wait for then
	 * fails, nothing is left to resume the download from.
	 */
	const pendingDownloads = new Map<string, Promise<{ success: boolean }>>();
	/**
	 * The last state the USER asked for, kept apart from whatever attempt is in flight.
	 *
	 * An enable arriving while an earlier attempt is still running only waits for it, so
	 * without this the sequence enable → disable → enable ends with the middle answer:
	 * the first attempt aborts on the disable, the second reads a switched-off download
	 * and agrees, and the user's last word is lost. Only the manual API path writes here —
	 * a resume-on-rejoin is the app's decision, not the user's, and must never look like
	 * one for a download that was deliberately switched off.
	 */
	const lastManualIntent = new Map<string, boolean>();
	setLastManualIntentRef(lastManualIntent);
	/** Downloads the user turned off since they last asked for them, which is what a start that comes to nothing then says. */
	const pausedByUser = new Map<string, ReadonlySet<string> | undefined>();
	setPausedByUserRef(pausedByUser);
	const requestEpoch = new Map<string, number>();
	setRequestEpochRef(requestEpoch);
	/**
	 * File a resume claim, but only while the request that is filing it still stands.
	 *
	 * Every one of these writes happens after an await, and a delete landing in that await
	 * has already cleared the claim it is about to recreate — leaving a deleted LISH in the
	 * resume set, where the next lishnet join finds it and, for a re-import that was never
	 * switched on, turns its download back on.
	 */
	function claimSuspension(lishID: string, networkIDs: Iterable<string>, scheduledAt: number): boolean {
		if ((requestEpoch.get(lishID) ?? 0) !== scheduledAt) return false;
		networkSuspended.set(lishID, new Set(networkIDs));
		return true;
	}

	/** `place` is where the data were when the downloader was made for them. */
	type PreparedStoredDownloader = { downloader: Downloader; place: string | undefined; scheduledAt: number; requireEnabled: boolean; destroy(): Promise<void> };

	function storedStartRefusal(lishID: string, prepared: PreparedStoredDownloader, disabled: boolean): string | undefined {
		// Withdrawal takes precedence over suspension, which would otherwise revive a deleted download.
		if ((requestEpoch.get(lishID) ?? 0) !== prepared.scheduledAt || (prepared.requireEnabled && !downloadEnabledLishs.has(lishID))) return 'download withdrawn while starting';
		if (isBusy(lishID)) {
			// Moved or verified by now: the verification either ends with starts the download again.
			downloadEnabledLishs.add(lishID);
			return 'data moved or verified while starting';
		}
		if (dataServer.getDataPath(lishID) !== prepared.place) return 'data moved while starting';
		if (disabled) return undefined;
		if (dataServer.isVerifyPending(lishID)) {
			downloadEnabledLishs.add(lishID);
			return 'verification failed or stopped while starting';
		}
		const networkIDs = prepared.downloader.getNetworkIDs();
		if (!networkIDs.some(id => networks.isJoined(id))) {
			const original = prepared.downloader.getOriginalNetworkIDs();
			downloadEnabledLishs.delete(lishID);
			claimSuspension(lishID, original.length > 0 ? original : networkIDs, prepared.scheduledAt);
			return 'lishnet left while starting';
		}
		for (const id of networkIDs) if (!networks.isJoined(id)) prepared.downloader.removeNetwork(id);
		return undefined;
	}

	async function abandonStoredDownload(lishID: string, prepared: PreparedStoredDownloader, reason: string): Promise<never> {
		await prepared.destroy();
		throw new DownloadStartAbandoned(lishID, reason);
	}

	async function startStoredDownloader(lishID: string, networkIDs: string[], originalNetworkIDs: string[], disabled: boolean, client?: any, requireEnabled = false, scheduledAt = requestEpoch.get(lishID) ?? 0): Promise<Downloader> {
		return launchPreparedDownloader(lishID, await prepareStoredDownloader(lishID, networkIDs, originalNetworkIDs, disabled, requireEnabled, scheduledAt), disabled, client);
	}

	/** Prepared candidates retain the request epoch across the handoff and batch preparation. */
	async function prepareStoredDownloader(lishID: string, networkIDs: string[], originalNetworkIDs: string[], disabled: boolean, requireEnabled = false, scheduledAt = requestEpoch.get(lishID) ?? 0): Promise<PreparedStoredDownloader> {
		const lish = dataServer.get(lishID);
		if (!lish) throw new Error(`Cannot restore download ${lishID}: LISH is missing`);
		const stored = dataServer.getDataPath(lishID);
		const downloadDir = stored ?? join(dataDir, 'downloads', Date.now().toString());
		if (stored) {
			const hasChunks = dataServer.getAllChunkCount(lishID) > dataServer.getMissingChunks(lishID).length;
			await access(hasChunks ? downloadDir : dirname(downloadDir), constants.R_OK | constants.W_OK);
		}

		const downloader = new Downloader(dataServer.getDatasetRoot(lishID) ?? conservativeDatasetRoot(downloadDir), networks.getRunningNetwork(), dataServer, networkIDs, originalNetworkIDs);
		await downloader.initFromManifest(lish);
		const prepared = { downloader, place: stored, requireEnabled, scheduledAt, destroy: () => downloader.destroy() };
		const refusal = storedStartRefusal(lishID, prepared, disabled);
		if (refusal) return abandonStoredDownload(lishID, prepared, refusal);
		return prepared;
	}

	/** No await between the final validity check and synchronous registration in claimActiveDownloader. */
	async function launchPreparedDownloader(lishID: string, prepared: PreparedStoredDownloader, disabled: boolean, client?: any): Promise<Downloader> {
		const downloader = prepared.downloader;
		const refusal = storedStartRefusal(lishID, prepared, disabled);
		if (refusal) return abandonStoredDownload(lishID, prepared, refusal);
		const claim = await claimActiveDownloader(activeDownloaders, lishID, downloader);
		if (!claim.claimed) return claim.downloader;
		launchClaimedDownloader(downloader, client, true, disabled);
		return downloader;
	}

	function launchClaimedDownloader(downloader: Downloader, client: any, finalize: boolean, disabled = false): void {
		const lishID = downloader.getLISHID();
		const downloadDir = downloader.getDownloadDirectory();
		const send = broadcast ?? ((event: string, data: any) => emit(client, event, data));
		downloader.setProgressCallback?.((info: ProgressInfo) => {
			send('transfer.download:progress', buildDownloadProgressEvent(dataServer, lishID, info));
		});
		downloader.setRetryCallback?.(info => {
			if (info.resolved) send('transfer.download:resumed', { lishID });
			else send('transfer.download:retrying', { lishID, ...info });
		});
		if (disabled) downloader.disable();
		keepNetworks(lishID, downloader.getOriginalNetworkIDs?.());
		const running = downloader.download();
		const lifecycle = running
			.then(async () => {
				if (activeDownloaders.get(lishID) === downloader) {
					activeDownloaders.delete(lishID);
					keptNetworks.delete(lishID);
					// The last lishnet was left during the final look at the files: the download is whole and waits for none.
					if (networkSuspended.delete(lishID)) {
						downloadEnabledLishs.add(lishID);
						send('transfer.download:enabled', { lishID });
					}
				}
				send('transfer.download:complete', buildDownloadCompleteEvent(dataServer, downloadDir, lishID));
				if (finalize && finalizeDownloadAdmitted) {
					try {
						await finalizeDownloadAdmitted(lishID);
					} catch (err) {
						console.error(`[Transfer] ${lishID.slice(0, 8)}: finalizeDownload failed`, err);
					}
				}
			})
			.catch(err => {
				if (activeDownloaders.get(lishID) === downloader) activeDownloaders.delete(lishID);
				if (err instanceof CodedError && err.code === ErrorCodes.DOWNLOAD_CANCELLED) return;
				const code = err instanceof CodedError ? err.code : ErrorCodes.DOWNLOAD_ERROR;
				const detail = Utils.failureDetail(err);
				dropClaim(lishID);
				dataServer.setError(lishID, code, detail);
				downloadEnabledLishs.delete(lishID);
				persistDownloadEnabled?.(lishID, false);
				send('transfer.download:error', { error: code, errorDetail: detail, lishID });
				startRecoveryIfEnabled(lishID, code, { downloadEnabled: true, uploadEnabled: getEnabledUploads().has(lishID) });
			});
		trackDownloadLifecycle(lifecycle);
	}

	/**
	 * `recoveryAttempt` is set only by the error recovery restarting this download: its success
	 * must not stop recovery, which would supersede the very attempt that is running.
	 */
	async function enableDownload(p: { lishID: string; verify?: boolean; unlessPaused?: boolean }, client?: any, manual = true, recoveryAttempt?: () => boolean, byUser = manual): Promise<{ success: boolean; waitsForNetwork?: true; paused?: true }> {
		if (p.unlessPaused === true && pausedByUser.has(p.lishID)) return { success: false, paused: true };
		if (heldStarts.has(p.lishID)) return { success: false };
		// A verification that failed before its end stays owed; only the user may have it run again.
		const owed = dataServer.isVerifyPending(p.lishID);
		if (owed && (!byUser || p.unlessPaused === true)) return { success: false };
		const leave = transferAdmission.tryEnter();
		if (!leave) return { success: false };
		if (byUser) recovery.renewAttempts(p.lishID);
		forgetDeletedNetworks(p.lishID);
		// Recorded BEFORE the gate below can park this call behind an in-flight attempt,
		// which is exactly the window where the request would otherwise leave no trace.
		let claim: Set<string> | undefined;
		let pause: { readonly bound: ReadonlySet<string> | undefined; readonly epoch: number; readonly begun: number } | undefined;
		if (manual) {
			lastManualIntent.set(p.lishID, true);
			const bound = pausedByUser.get(p.lishID);
			if (pausedByUser.has(p.lishID)) {
				pause = { bound, epoch: requestEpoch.get(p.lishID) ?? 0, begun: startsOf(p.lishID) };
				resumedPauses.add(p.lishID);
			}
			if (bound && !networkSuspended.has(p.lishID)) networkSuspended.set(p.lishID, (claim = new Set(bound)));
			pausedByUser.delete(p.lishID);
		}
		// Refused, as during a move: the download stays paused, and the join of its lishnet must not start it later.
		const takeBack = (): boolean => {
			if (!pause || pause.begun !== startsOf(p.lishID) || pause.epoch !== (requestEpoch.get(p.lishID) ?? 0) || networkSuspended.get(p.lishID) !== claim || _isStoredOn(p.lishID)) return false;
			networkSuspended.delete(p.lishID);
			pausedByUser.set(p.lishID, pause.bound);
			pause = undefined;
			return true;
		};
		// A pause that came meanwhile is the reason, whatever else would keep the download from running.
		const refused = (): { success: false; paused?: true } => ({ success: false, ...(pausedByUser.has(p.lishID) ? { paused: true } : {}) });
		try {
			// A verification leaves a folder that is gone alone, so what the user gives up with it is forgotten before.
			if (byUser && p.unlessPaused !== true && (p.verify === true || owed)) {
				const asked = requestEpoch.get(p.lishID) ?? 0;
				const withdrawn = (): boolean => (requestEpoch.get(p.lishID) ?? 0) !== asked || heldStarts.has(p.lishID);
				await forgetGoneFolder(p.lishID, withdrawn);
				if (withdrawn()) return refused();
			}
			// One that runs or waits for its turn is left to end; the download follows it.
			if ((p.verify === true || (owed && getBusyReason(p.lishID) !== 'verifying')) && triggerVerification) {
				// A start under way would answer for this request too, but it verifies nothing.
				const asked = requestEpoch.get(p.lishID) ?? 0;
				while (pendingDownloads.has(p.lishID)) await Bun.sleep(10);
				if ((requestEpoch.get(p.lishID) ?? 0) !== asked) return refused();
				const verified = enableOnceVerified(p.lishID, triggerVerification);
				if (verified && !verified.success) return (takeBack(), verified);
				if (verified) return waitsForNetwork(p.lishID) ? { ...verified, waitsForNetwork: true } : verified;
			}
			// Its end starts the download, which only has to be on by then.
			if (byUser && p.unlessPaused !== true && getBusyReason(p.lishID) === 'verifying') {
				turnOnUntilVerified(p.lishID);
				return { success: true, ...(waitsForNetwork(p.lishID) ? { waitsForNetwork: true } : {}) };
			}
			const started = await enableDownloadAdmitted({ lishID: p.lishID, byUser, unlessPaused: p.unlessPaused === true }, client, recoveryAttempt);
			if (!started.success && takeBack()) return { success: false };
			// Nothing runs, but the download goes on once a lishnet is joined: a pause of all must not leave it out.
			if ((manual || recoveryAttempt) && !started.success && networkSuspended.has(p.lishID) && !isAnyJoined(networkSuspended.get(p.lishID))) broadcast?.('transfer.download:disabled', { lishID: p.lishID, waitsForNetwork: true, ...(dataServer.isVerifyPending(p.lishID) ? {} : { errorCleared: true }) });
			// Another resume at the same time may have been refused and have put the pause back.
			if (downloadEnabledLishs.has(p.lishID)) pausedByUser.delete(p.lishID);
			if (started.success) return started;
			const refusal = refused();
			return !refusal.paused && networkSuspended.has(p.lishID) && waitsForNetwork(p.lishID) ? { ...refusal, waitsForNetwork: true } : refusal;
		} finally {
			takeBack();
			resumedPauses.delete(p.lishID);
			leave();
		}
	}

	/** Whether a download goes on only in lishnets of which none is joined now, whatever others are. */
	function waitsForNetwork(lishID: string): boolean {
		const bound = [...(networkSuspended.get(lishID) ?? activeDownloaders.get(lishID)?.getOriginalNetworkIDs?.() ?? (isStoredComplete(lishID) ? undefined : keptNetworks.get(lishID)) ?? [])];
		return bound.length > 0 && !bound.some(id => networks.isJoined(id));
	}

	/** Turn a download on and have its data verified; the end of the verification starts it, also one that runs until then. Undefined when there is nothing to verify. */
	function enableOnceVerified(lishID: string, verify: (lishID: string) => void): { success: boolean } | undefined {
		if (!dataServer.get(lishID)?.directory) return undefined;
		const busy = getBusyReason(lishID);
		if (busy && busy !== 'verifying') return { success: false };
		verify(lishID);
		// Not taken on while the LISHs are held for a restart of the network: nothing would start the download again.
		if (getBusyReason(lishID) !== 'verifying') return { success: false };
		activeDownloaders.get(lishID)?.disable();
		turnOnUntilVerified(lishID);
		return { success: true };
	}

	function turnOnUntilVerified(lishID: string): void {
		markDownloadEnabled(lishID);
		dataServer.clearError(lishID);
		// Said now: should the verification not come to its end, nothing else tells that the download is on.
		broadcast?.('transfer.download:enabled', { lishID });
	}

	async function enableDownloadAdmitted(p: { lishID: string; byUser: boolean; unlessPaused: boolean }, client?: any, recoveryAttempt?: () => boolean): Promise<{ success: boolean }> {
		assert(p, ['lishID']);
		const inFlight = pendingDownloads.get(p.lishID);
		if (inFlight) {
			const shared = await inFlight;
			// A shared FAILURE is only an answer about the state that attempt saw. The
			// commonest way to land here is a rejoin arriving while the previous attempt is
			// tearing itself down for the very lishnet that just came back: taking its
			// `false` would leave the download suspended with nothing scheduled to start it,
			// until the next join or a manual toggle. Re-ask once, and only when the state
			// now actually permits it, so a genuine failure is not retried in a loop.
			//
			// "Still wanted" is read from the suspension claim as much as from the runtime
			// flag: the suspending branch drops the flag on purpose and leaves the claim as
			// the record that the user wants this download as soon as a bound lishnet is back.
			if (shared.success) return settleManualIntent(p.lishID, shared);
			// Another that waited here has asked again by now, and its answer is about the state after that.
			const newer = pendingDownloads.get(p.lishID);
			if (newer) return settleManualIntent(p.lishID, await newer);
			const bound = networkSuspended.get(p.lishID);
			// A manual "off" is the last word and ends it here, whatever else still says on.
			if (lastManualIntent.get(p.lishID) === false) return shared;
			const wantedByUser = lastManualIntent.get(p.lishID) === true;
			if (!wantedByUser && !downloadEnabledLishs.has(p.lishID) && bound === undefined) return shared;
			// A manual "on" goes through even with nothing to download from. Asked directly,
			// that request stores the intent and files the resume claim, so a later rejoin
			// picks it up; ending here instead would leave the user's last word recorded
			// nowhere — neither as the stored flag nor as a claim — and the rejoin would find
			// nothing to resume. The attempt it falls through to does not loop: with no joined
			// lishnet it takes that same branch and returns.
			if (!wantedByUser && !isAnyJoined(bound)) return shared;
		}
		// Registered BEFORE the body can run. An async function still executes synchronously
		// up to its first await, and this one reaches the downloader's manifest read in that
		// stretch — so a second request arriving from inside it found no in-flight attempt
		// and started its own, which is precisely what the single-flight map exists to stop.
		// Deferring the body by one microtask makes the registration unmissable.
		// Captured before the start is scheduled. Whatever revokes outstanding work for this
		// LISH — a switch-off, a delete — bumps the counter, and the scheduled body then knows
		// it belongs to a request nobody is waiting for any more.
		const scheduledAt = requestEpoch.get(p.lishID) ?? 0;
		const attempt = Promise.resolve().then(async () => {
			const withdrawn = (): boolean => (requestEpoch.get(p.lishID) ?? 0) !== scheduledAt;
			if (withdrawn()) return { success: false };
			const begun = startsOf(p.lishID);
			const wasOn = downloadEnabledLishs.has(p.lishID) || _isStoredOn(p.lishID);
			const result = await startEnableDownload(p, client, scheduledAt, recoveryAttempt);
			if (!result.success && !wasOn && !withdrawn() && !isBusy(p.lishID) && dataServer.isVerifyPending(p.lishID)) {
				// Refused for a verification that failed or was stopped meanwhile, so the download is left as it was before.
				downloadEnabledLishs.delete(p.lishID);
				persistDownloadEnabled?.(p.lishID, false);
				startsBegun.set(p.lishID, begun);
				return result;
			}
			if (result.success || !p.byUser || withdrawn() || getBusyReason(p.lishID) !== 'verifying') return result;
			if (startsOf(p.lishID) === begun) {
				// Overtaken while it waited for an earlier start, so nothing has turned the download on.
				if (p.unlessPaused) return result;
				turnOnUntilVerified(p.lishID);
				return { success: true };
			}
			if (!downloadEnabledLishs.has(p.lishID)) return result;
			// The download is on, and the verification that overtook this start begins it.
			broadcast?.('transfer.download:enabled', { lishID: p.lishID });
			return { success: true };
		});
		pendingDownloads.set(p.lishID, attempt);
		try {
			const result = await attempt;
			// Whole data have no download left; one that begins when they are lost may come from any lishnet.
			if (result.success && !activeDownloaders.has(p.lishID) && !isBusy(p.lishID) && isStoredComplete(p.lishID)) keptNetworks.delete(p.lishID);
			return settleManualIntent(p.lishID, result);
		} finally {
			pendingDownloads.delete(p.lishID);
		}
	}

	/**
	 * Make a successful start agree with the user's last word.
	 *
	 * A start that reports success says only that it got the download running — it says
	 * nothing about what the user asked for while it was running. `dl.enable()` awaits, and
	 * a switch-off landing in that await writes its `false` first; the success then returns
	 * over it, leaving the download live while both the runtime flag and the stored one say
	 * off. The next startup reads the stored flag, so that download silently never comes back.
	 *
	 * Only a success is reconciled here: a failure is the re-ask branch's business, and that
	 * one already refuses to act against a manual switch-off.
	 */
	/**
	 * Is this LISH the "already downloaded" case — complete on record and still present?
	 *
	 * The same two questions the enable path asks before it reports success without starting
	 * a downloader. A LISH deleted or reset while that start ran answers no, so a late
	 * reconciliation cannot re-enable something there is nothing left to enable.
	 */
	function isStoredComplete(lishID: string): boolean {
		const lish = dataServer.get(lishID);
		if (!lish) return false;
		// Without a single chunk only a real manifest (folders, empty files) is complete; a placeholder still waits for one.
		return (dataServer.getAllChunkCount(lishID) > 0 || !isMetadataOnly(lish)) && dataServer.getMissingChunks(lishID).length === 0;
	}

	function settleManualIntent(lishID: string, result: { success: boolean }): { success: boolean } {
		if (!result.success) return result;
		const intent = lastManualIntent.get(lishID);
		// The switch-off is the later word. Apply it for real rather than reporting a success
		// the user has already taken back — disableDownload stops the downloader the start
		// just brought up and broadcasts the state the UI should be showing.
		if (intent === false) {
			turnOffDownload({ lishID });
			return { success: false };
		}
		if (!downloadEnabledLishs.has(lishID)) {
			// The start won, but an interleaved switch-off cleared the flags on its way past.
			// The download is running and the user wants it, so the flags have to say so.
			if (intent === true) {
				// ...only while there is a download to say it about. Asking what cleared the flag
				// is the wrong question — a leave clears it and leaves a claim, an immediate
				// error clears it and removes the downloader entirely — so ask instead whether a
				// download is actually running. Restoring the flag over an error would store
				// "downloading" for a transfer that no longer exists, and every later path that
				// reads the flag acts on that.
				const dl = activeDownloaders.get(lishID);
				// A finished download has no Downloader BY DESIGN — there is nothing left to run,
				// and the start returns success without creating one. Demanding one here threw
				// away the user's last enable for exactly the transfers that had already
				// completed: the flag stayed off and the next startup read it as "not wanted".
				// The completed LISH still has to be there and still has to hold every chunk;
				// a leave that filed a suspension claim is handled by the shared check below.
				const running = (dl !== undefined ? dl.isDisabled?.() !== true : isStoredComplete(lishID)) && !networkSuspended.has(lishID);
				if (!running) return { success: false };
				markDownloadEnabled(lishID);
				return result;
			}
			// Nothing claims this download any more — its LISH was deleted, or a reset cleared
			// it while the start was running. "Success" would report a download that is on, and
			// it is not: the teardown has already removed everything behind it.
			return { success: false };
		}
		return result;
	}

	/**
	 * Forget what the disk no longer has of a download. When its whole folder is gone, only the user's own
	 * resume has it downloaded again, and only where a new one can be made; for any other start the folder
	 * may be on a disk that is not connected just now, so the start is left to fail and to wait for it.
	 */
	async function forgetChangedFiles(lish: IStoredLISH, byUser: boolean, withdrawn: () => boolean): Promise<void> {
		const directory = dataServer.getDataPath(lish.id);
		if (!directory) return;
		const mayForget = async (): Promise<boolean> => !(await isGone(directory)) || (byUser && (await canBeMade(directory)));
		if (await mayForget()) await forgetResizedFiles(dataServer, lish, mayForget, withdrawn);
	}

	/** Forget all data of a download whose whole folder is gone, where a new one can be made. */
	async function forgetGoneFolder(lishID: string, withdrawn: () => boolean): Promise<void> {
		const busy = getBusyReason(lishID);
		if (busy && busy !== 'verifying') return;
		const lish = dataServer.get(lishID);
		const directory = dataServer.getDataPath(lishID);
		if (!lish || !directory) return;
		const mayForget = async (): Promise<boolean> => (await isGone(directory)) && (await canBeMade(directory));
		if (await mayForget()) await forgetResizedFiles(dataServer, lish, mayForget, withdrawn);
	}

	function isGone(directory: string): Promise<boolean> {
		return access(directory).then(
			() => false,
			error => error.code === 'ENOENT'
		);
	}

	function canBeMade(directory: string): Promise<boolean> {
		return access(dirname(directory), constants.R_OK | constants.W_OK).then(
			() => true,
			() => false
		);
	}

	/** Why a download cannot use its directory now. One that has no data yet makes the directory itself, and needs only its parent. */
	async function directoryFailure(lishID: string, directory: string): Promise<string | undefined> {
		const hasChunks = dataServer.getAllChunkCount(lishID) > dataServer.getMissingChunks(lishID).length;
		return access(hasChunks ? directory : dirname(directory), constants.R_OK | constants.W_OK).then(
			() => undefined,
			error => (error.code === 'EACCES' || error.code === 'EPERM' ? ErrorCodes.DIRECTORY_ACCESS_DENIED : ErrorCodes.IO_NOT_FOUND)
		);
	}

	function failOnDirectory(lishID: string, code: string, directory: string, client?: any): void {
		console.warn(`[Transfer] ${lishID.slice(0, 8)}: download dir inaccessible (${code}): ${directory}`);
		const send = broadcast ?? ((event: string, data: any) => emit(client, event, data));
		dropClaim(lishID);
		dataServer.setError(lishID, code, directory);
		downloadEnabledLishs.delete(lishID);
		send('transfer.download:error', { error: code, errorDetail: directory, lishID });
		startRecoveryIfEnabled(lishID, code, { downloadEnabled: true, uploadEnabled: getEnabledUploads().has(lishID) });
	}

	/** Whether work on the data keeps a download from starting, or a verification of them that failed or was stopped. */
	function isHeldBack(lishID: string): boolean {
		return isBusy(lishID) || dataServer.isVerifyPending(lishID);
	}

	/**
	 * The body of {@link enableDownload}: everything from the busy check to starting
	 * the downloader. Split out so the caller can own the in-flight bookkeeping.
	 */
	async function startEnableDownload(p: { lishID: string; byUser: boolean }, client?: any, scheduledAt = requestEpoch.get(p.lishID) ?? 0, recoveryAttempt?: () => boolean): Promise<{ success: boolean }> {
		// The body is deferred by a microtask (see the registration in enableDownloadAdmitted),
		// and a switch-off can land in that window — from the user, or as the manual half of a
		// resume that was scheduled before it. Re-read the last word here rather than trusting
		// the one that scheduled this run: the lines below re-add the runtime flag and persist
		// `true`, so an unchecked start writes the older request over the newer one.
		if (lastManualIntent.get(p.lishID) === false) return { success: false };
		if (isHeldBack(p.lishID)) return { success: false };
		startsBegun.set(p.lishID, (startsBegun.get(p.lishID) ?? 0) + 1);
		dataServer.clearError(p.lishID);
		downloadEnabledLishs.add(p.lishID);
		persistDownloadEnabled?.(p.lishID, true);
		const withdrawn = (): boolean => (requestEpoch.get(p.lishID) ?? 0) !== scheduledAt;
		let dl = activeDownloaders.get(p.lishID);
		// A new one takes the lishnets that are joined. Whole data are only moved to their place, which takes none.
		if (dl && areDeleted(dl.getOriginalNetworkIDs?.()) && !isStoredComplete(p.lishID)) {
			await dl.destroy();
			if (activeDownloaders.get(p.lishID) === dl) activeDownloaders.delete(p.lishID);
			dl = activeDownloaders.get(p.lishID);
		}
		const paused = dl?.isDisabled?.() === true && !dl.getError() ? dataServer.get(p.lishID) : null;
		if (paused) {
			await forgetChangedFiles(paused, p.byUser, withdrawn);
			if (withdrawn()) return { success: false };
			// The download goes on by itself once its data are moved or verified. A move has destroyed the downloader.
			if (isHeldBack(p.lishID)) return { success: false };
			dl = activeDownloaders.get(p.lishID);
		}
		if (dl) {
			// Whole data are only moved to their place, which takes no lishnet.
			const whole = paused !== null && isStoredComplete(p.lishID);
			// A download suspended by leaving its last lishnet is retained (disabled) for
			// resume on rejoin. Enabling it before a bound lishnet is re-joined would make
			// it broadcast WANTs / probe on a topic we already left — keep it suspended.
			const boundIDs = dl.getOriginalNetworkIDs?.() ?? dl.getNetworkIDs?.() ?? [];
			if (!whole && networkSuspended.has(p.lishID) && boundIDs.length > 0 && !boundIDs.some((id: string) => networks.isJoined(id))) {
				// Drop the runtime enabled flag we just set; the DB flag (persisted above)
				// stays true so a later rejoin of a bound lishnet resumes the download.
				downloadEnabledLishs.delete(p.lishID);
				return { success: false };
			}
			// If downloader is in error state, destroy it and create a fresh one
			if (dl.getError()) {
				console.debug(`[Transfer] ${p.lishID.slice(0, 8)}: destroying error-state downloader, will create fresh`);
				await dl.destroy();
				if (activeDownloaders.get(p.lishID) === dl) activeDownloaders.delete(p.lishID);
				// Fall through to create new downloader below
			} else {
				if (paused) dl.recheckFiles?.();
				await dl.enable();
				// A verification that failed or was stopped before the download ran had nothing to pause.
				if (!isBusy(p.lishID) && dataServer.isVerifyPending(p.lishID)) {
					dl.disable();
					return { success: false };
				}
				if (dl.getError()) {
					const err = dl.getError()!;
					const send = broadcast ?? ((event: string, data: any) => emit(client, event, data));
					dropClaim(p.lishID);
					dataServer.setError(p.lishID, err.code, err.detail);
					downloadEnabledLishs.delete(p.lishID);
					persistDownloadEnabled?.(p.lishID, false);
					if (activeDownloaders.get(p.lishID) === dl) activeDownloaders.delete(p.lishID);
					send('transfer.download:error', { error: err.code, errorDetail: err.detail, lishID: p.lishID });
					startRecoveryIfEnabled(p.lishID, err.code, { downloadEnabled: true, uploadEnabled: getEnabledUploads().has(p.lishID) });
					return { success: false };
				}
				// `dl.enable()` awaits its access check, and a leave landing in that await takes
				// this download's last lishnet away. The membership that entered this branch is
				// therefore only a snapshot: clearing the suspension claim on the strength of it
				// would drop the record that this download is waiting for a lishnet to return,
				// and report an enable for one that has nothing left to download from.
				const boundNow = dl.getOriginalNetworkIDs?.() ?? dl.getNetworkIDs?.() ?? [];
				if (!whole && boundNow.length > 0 && !boundNow.some((id: string) => networks.isJoined(id))) {
					console.log(`[Transfer] ${p.lishID.slice(0, 8)}: last lishnet left while enabling, staying suspended`);
					dl.disable();
					downloadEnabledLishs.delete(p.lishID);
					claimSuspension(p.lishID, boundNow, scheduledAt);
					return { success: false };
				}
				const send = broadcast ?? (() => {});
				networkSuspended.delete(p.lishID);
				if (!recoveryAttempt) recovery.completeDirection(p.lishID, 'download');
				send('transfer.download:enabled', { lishID: p.lishID });
				return { success: true };
			}
		}
		// No active downloader — start a new download if LISH exists in dataServer
		const lish = dataServer.get(p.lishID);
		if (!lish) {
			downloadEnabledLishs.delete(p.lishID);
			persistDownloadEnabled?.(p.lishID, false);
			return { success: false };
		}
		const place = dataServer.getDataPath(p.lishID);
		try {
			const missing = dataServer.getMissingChunks(p.lishID);
			// Without a single chunk only a real manifest (folders, empty files) is complete; a placeholder still waits for one.
			if (missing.length === 0 && (dataServer.getAllChunkCount(p.lishID) > 0 || !isMetadataOnly(lish))) {
				// DB says complete — but verify files and folders actually exist on disk
				if (lish.directory) {
					const diskOk = await storedDatasetFilesPresent(dataServer, lish);
					const foldersOk = diskOk && (await storedDatasetFoldersPresent(dataServer, lish));
					// The disk was asked about an item that may have been moved, or added again to another place, since. A final
					// move that waited for an import leaves on what the user turned on again meanwhile, and nothing else would say so.
					const stillOn = (): { success: boolean } => {
						const success = lastManualIntent.get(p.lishID) === true && downloadEnabledLishs.has(p.lishID);
						if (success) broadcast?.('transfer.download:enabled', { lishID: p.lishID });
						return { success };
					};
					const now = dataServer.get(p.lishID);
					if (now?.directory !== lish.directory) return now && now.directory === lish.finalDirectory ? stillOn() : { success: false };
					if (!diskOk) {
						// Files missing on disk: only their chunks are downloaded again, the other files keep theirs
						console.warn(`[Transfer] ${p.lishID.slice(0, 8)}: DB says complete but files missing on disk, downloading them again`);
						await forgetChangedFiles(lish, p.byUser, withdrawn);
						if (withdrawn()) return { success: false };
						// Fall through to start download — verify in ENOENT recovery will set accurate per-file state
					} else if (!foldersOk) {
						// Only a folder is gone: fall through, the download creates it again and the files keep their state.
						console.warn(`[Transfer] ${p.lishID.slice(0, 8)}: DB says complete but a folder is missing on disk, creating it again`);
					} else {
						if (!isStoredComplete(p.lishID)) return { success: false };
						// A pause that came during the look is the last word: neither say that the download is on nor move the data.
						if (lastManualIntent.get(p.lishID) === false) return { success: false };
						// The item may be on its way out with all its state, though its data are still being deleted. A download turned off and on again goes on.
						if ((requestEpoch.get(p.lishID) ?? 0) !== scheduledAt && lastManualIntent.get(p.lishID) !== true) return { success: false };
						// Deleted, moved or verified by now. The verification that a request for any of these ends with starts the download again.
						if (isBusy(p.lishID)) return getBusyReason(p.lishID) === 'moving' ? stillOn() : { success: false };
						if (isHeldBack(p.lishID)) return { success: false };
						const send = broadcast ?? (() => {});
						send('transfer.download:enabled', { lishID: p.lishID });
						networkSuspended.delete(p.lishID);
						// Whole, yet still in the temporary directory: no download will run to end with the move.
						if (lish.finalDirectory && finalizeDownloadAdmitted) {
							send('transfer.download:complete', buildDownloadCompleteEvent(dataServer, lish.directory, p.lishID));
							trackDownloadLifecycle(
								finalizeDownloadAdmitted(p.lishID).then(
									() => {},
									err => console.error(`[Transfer] ${p.lishID.slice(0, 8)}: finalizeDownload failed`, err)
								)
							);
						}
						return { success: true };
					}
				} else {
					const send = broadcast ?? (() => {});
					send('transfer.download:enabled', { lishID: p.lishID });
					networkSuspended.delete(p.lishID);
					return { success: true };
				}
			}
			if (missing.length > 0) {
				await forgetChangedFiles(lish, p.byUser, withdrawn);
				if (withdrawn()) return { success: false };
			}
			if (isHeldBack(p.lishID)) return { success: false };
			let joinedNetworks = getJoinedEnabledNetworkIDs(networks);
			let originalNetworkIDs = joinedNetworks;
			const suspendedNetworkIDs = networkSuspended.get(p.lishID) ?? keptNetworks.get(p.lishID);
			if (suspendedNetworkIDs && suspendedNetworkIDs.size > 0) {
				originalNetworkIDs = [...suspendedNetworkIDs];
				const restorePlan = planDownloadRestore(
					{
						networkIDs: [],
						originalNetworkIDs,
						disabled: true,
						suspended: true,
					},
					networkID => joinedNetworks.includes(networkID)
				);
				if (restorePlan.kind === 'suspend') {
					downloadEnabledLishs.delete(p.lishID);
					if (!networkSuspended.has(p.lishID)) claimSuspension(p.lishID, originalNetworkIDs, scheduledAt);
					return { success: false };
				}
				joinedNetworks = restorePlan.networkIDs;
			}
			if (joinedNetworks.length === 0) {
				// No lishnet is joined to source this download. Keep the DB enabled flag
				// ON — clearing it would permanently forget the user's intent so a later
				// rejoin could never resume. Drop only the in-memory active flag and mark
				// it suspended so onNetworkJoined resumes it once a lishnet is (re-)joined.
				downloadEnabledLishs.delete(p.lishID);
				// No active downloader and no joined lishnet → no known network binding
				// (the fresh downloader would bind to getEnabled(), empty here). Store the
				// empty bound set so onNetworkJoined resumes on any join, since the DB has
				// no per-download network to restrict to.
				claimSuspension(p.lishID, joinedNetworks, scheduledAt);
				return { success: false };
			}
			// Where the data are, not the directory as it was typed: a relative one names another place once the backend runs elsewhere.
			const stored = dataServer.getDataPath(p.lishID);
			const downloadDir = stored ?? join(dataDir, 'downloads', Date.now().toString());
			// Pre-validate download directory (check dir itself for resume, parent for fresh)
			if (stored) {
				const failure = await directoryFailure(p.lishID, downloadDir);
				// Moved or verified by now: the verification either ends with starts the download again.
				if (isHeldBack(p.lishID)) return { success: false };
				if (failure) {
					persistDownloadEnabled?.(p.lishID, false);
					failOnDirectory(p.lishID, failure, downloadDir, client);
					return { success: false };
				}
			}
			await startStoredDownloader(p.lishID, joinedNetworks, originalNetworkIDs, false, client, true, scheduledAt);
			// The start registers the downloader and then keeps awaiting, so a leave landing
			// after the registration reaches it through onNetworkLeft: the downloader is
			// disabled and a FRESH suspension claim is filed. Clearing that claim here — it was
			// written after this start began — would throw away the only record that says this
			// download is waiting for a lishnet, leaving the flag on, the downloader off, and
			// a later rejoin with nothing to resume from.
			const started = activeDownloaders.get(p.lishID);
			const boundAfterStart = started?.getOriginalNetworkIDs?.() ?? started?.getNetworkIDs?.() ?? joinedNetworks;
			if (started?.isDisabled?.() === true || (boundAfterStart.length > 0 && !boundAfterStart.some((id: string) => networks.isJoined(id)))) {
				console.log(`[Transfer] ${p.lishID.slice(0, 8)}: lishnet left while the start finished, staying suspended`);
				downloadEnabledLishs.delete(p.lishID);
				if (!networkSuspended.has(p.lishID)) claimSuspension(p.lishID, boundAfterStart, scheduledAt);
				return { success: false };
			}
			networkSuspended.delete(p.lishID);
			if (!recoveryAttempt) recovery.completeDirection(p.lishID, 'download');
			const send = broadcast ?? (() => {});
			send('transfer.download:enabled', { lishID: p.lishID });
			return { success: true };
		} catch (err: any) {
			// A folder that a move has just emptied is no fault: the verification after the move starts the download again.
			if (!withdrawn() && isHeldBack(p.lishID)) return { success: false };
			// That verification may be over by now, and then it left the start to this one.
			if (!withdrawn() && dataServer.getDataPath(p.lishID) !== place) return startEnableDownload(p, client, scheduledAt, recoveryAttempt);
			if (err instanceof DownloadStartAbandoned) {
				console.log(`[Transfer] ${err.message}`);
				return { success: false };
			}
			const code = err instanceof CodedError ? err.code : ErrorCodes.DOWNLOAD_ERROR;
			const detail = Utils.failureDetail(err);
			console.error(`[Transfer] ${p.lishID.slice(0, 8)}: enableDownload failed (${code}): ${detail}`);
			dropClaim(p.lishID);
			dataServer.setError(p.lishID, code, detail);
			downloadEnabledLishs.delete(p.lishID);
			persistDownloadEnabled?.(p.lishID, false);
			const send = broadcast ?? (() => {});
			send('transfer.download:error', { error: code, errorDetail: detail, lishID: p.lishID });
			startRecoveryIfEnabled(p.lishID, code, { downloadEnabled: true, uploadEnabled: getEnabledUploads().has(p.lishID) });
			return { success: false };
		}
	}

	// Register enableDownload for module-level restartDownloadIfEnabled
	setEnableDownloadFn(p => enableDownload(p, undefined, true, undefined, false));
	setStopRecoveryFn(lishID => recovery.suspend(lishID));
	_giveUpDownloadRecoveryFn = lishID => recovery.giveUpDownload(lishID);
	// Hook upload I/O errors into download recovery
	setUploadRecoveryHooks(
		(lishID, errorCode, prev) => startRecoveryIfEnabled(lishID, errorCode, prev),
		lishID => downloadEnabledLishs.has(lishID),
		// One the user stopped waits for the user. One that began while a peer waited for a lost file goes on: it finds the loss, or the read has noted it.
		triggerVerification &&
			(lishID => {
				if (dataServer.isVerifyStopped(lishID as LISHid)) return;
				if (getBusyReason(lishID) === 'verifying') dataServer.setVerifyUnsettled(lishID as LISHid);
				else triggerVerification(lishID);
			})
	);

	function getActiveTransfers(): ActiveTransfer[] {
		const transfers: ActiveTransfer[] = [];
		const enabled = getEnabledUploads();
		// Active downloads — report the allocation phase distinctly so the UI can show
		// "allocating" after a reconnect instead of falling back to idle (no peers yet).
		// A downloader disabled by leaving its last lishnet stays in the map (retained
		// for resume on rejoin) but is stopped — skip it so the LISH is not reported as
		// still downloading after transfer.download:disabled.
		for (const [lishID, dl] of activeDownloaders) {
			if (dl.isDisabled?.()) continue;
			const type = dl.isAllocating?.() ? 'allocating' : 'downloading';
			transfers.push({ lishID, type, peers: dl.getPeerCount?.() ?? 0, bytesPerSecond: 0 });
		}
		// Active uploads
		for (const [lishID, info] of getActiveUploads()) {
			if (!enabled.has(lishID)) {
				transfers.push({ lishID, type: 'upload-disabled', peers: 0, bytesPerSecond: 0 });
			} else {
				const now = Date.now();
				const cutoff = now - 10000;
				let pruneIdx = 0;
				while (pruneIdx < info.speedSamples.length && info.speedSamples[pruneIdx]!.time <= cutoff) pruneIdx++;
				if (pruneIdx > 0) info.speedSamples.splice(0, pruneIdx);
				const windowBytes = info.speedSamples.reduce((sum: number, s: any) => sum + s.bytes, 0);
				const oldestTime = info.speedSamples.length > 1 ? info.speedSamples[0]!.time : now;
				const elapsed = (now - oldestTime) / 1000;
				const bytesPerSecond = elapsed >= 0.5 ? Math.round(windowBytes / elapsed) : 0;
				transfers.push({ lishID, type: 'uploading', peers: info.peers, bytesPerSecond });
			}
		}
		// Enabled uploads not actively uploading
		const reported = new Set(transfers.map(t => t.lishID));
		for (const lishID of enabled) {
			if (!reported.has(lishID)) {
				transfers.push({ lishID, type: 'upload-enabled', peers: 0, bytesPerSecond: 0 });
			}
		}
		// Enabled downloads not actively downloading
		for (const lishID of downloadEnabledLishs) {
			if (!reported.has(lishID)) {
				transfers.push({ lishID, type: 'download-enabled', peers: 0, bytesPerSecond: 0 });
			}
		}
		for (const lishID of pendingDownloads.keys()) {
			const dl = activeDownloaders.get(lishID);
			if (!dl || dl.isDisabled?.() === true) transfers.push({ lishID, type: 'starting', peers: 0, bytesPerSecond: 0 });
		}
		return transfers;
	}

	function disableUploadHandler(p: { lishID: string }): { success: boolean } {
		assert(p, ['lishID']);
		if (transferAdmission.isClosed) return { success: false };
		recovery.stop(p.lishID);
		disableUpload(p.lishID);
		return { success: true };
	}

	function enableUploadHandler(p: { lishID: string }): { success: boolean } {
		assert(p, ['lishID']);
		return { success: resumeUpload(p.lishID) };
	}

	/**
	 * Turn sharing on. A manual call settles the upload side of recovery; the recovery's own call instead checks that
	 * its attempt is still current right before the write, with no await in between.
	 */
	function resumeUpload(lishID: string, recoveryAttempt?: () => boolean): boolean {
		if (transferAdmission.isClosed) return false;
		if (!dataServer.get(lishID)) return false;
		if (isBusy(lishID)) return false;
		if (recoveryAttempt) {
			if (!recoveryAttempt()) return false;
		} else recovery.completeDirection(lishID, 'upload');
		// Sharing says nothing of data whose verification is owed, so the reason it failed stays.
		if (!dataServer.isVerifyPending(lishID)) dataServer.clearError(lishID);
		enableUpload(lishID);
		return true;
	}

	// Intercept upload error broadcasts to start recovery
	const _origBroadcast = broadcast;
	if (_origBroadcast) {
		broadcast = (event: string, data: any) => {
			_origBroadcast(event, data);
			if (event === 'transfer.upload:error' && data?.lishID && data?.error) {
				startRecoveryIfEnabled(data.lishID, data.error, {
					downloadEnabled: downloadEnabledLishs.has(data.lishID),
					uploadEnabled: true,
				});
			}
		};
	}

	// Auto-resume downloads that were enabled before restart (skip errored)
	setTimeout(() => {
		resumed = true;
		for (const lishID of downloadEnabledLishs) {
			if (!activeDownloaders.has(lishID) && !isBusy(lishID)) {
				console.log(`[Auto-resume] Resuming download for ${lishID.slice(0, 8)}...`);
				enableDownload({ lishID }, undefined, false).catch(err => {
					console.error(`[Auto-resume] Failed for ${lishID.slice(0, 8)}:`, err.message);
				});
			}
		}
	}, 3000);

	// Wire peer-tracker emitter
	if (emit) {
		setPeerEmit(emit);
		startPeerEmitter();
	}

	function subscribePeersHandler(p: { lishID: string }, client: any): boolean {
		assert(p, ['lishID']);
		subscribePeers(client, p.lishID);
		return true;
	}

	function unsubscribePeersHandler(p: { lishID: string }, client: any): boolean {
		assert(p, ['lishID']);
		unsubscribePeers(client, p.lishID);
		return true;
	}

	function debugPeersHandler(p: { lishID?: string }): ReturnType<typeof getDebugSnapshot> {
		return getDebugSnapshot(p?.lishID);
	}

	/**
	 * Manually trigger an immediate peer-discovery cycle for the given LISH ("Find peers" UI button).
	 * Returns success=false when no active downloader exists for the LISH (e.g. download already finished
	 * or never started). Repeated clicks are intentionally cheap; remote peers rate-limit their HAVE
	 * responses so manual spam is harmless.
	 */
	function findPeersHandler(p: { lishID: string }): { success: boolean } {
		assert(p, ['lishID']);
		if (transferAdmission.isClosed) return { success: false };
		const dl = activeDownloaders.get(p.lishID);
		if (!dl) return { success: false };
		dl.triggerPeerDiscovery();
		return { success: true };
	}

	/**
	 * Close public transfer admission together with inbound LISH protocol admission,
	 * then wait for every operation already past either gate.
	 */
	async function pauseAllTransfers(): Promise<void> {
		const network = networks.getNetwork();
		// An admitted retry restores download and upload before this gate can close.
		await recovery.pauseAllAndDrain();
		await Promise.all([transferAdmission.closeAndDrain(), network.pauseLISHProtocolHandlersAndDrain()]);
		if (pendingDownloaderCleanups.size > 0) await Promise.allSettled([...pendingDownloaderCleanups]);
	}

	/**
	 * Tear down downloader and recovery runtime before the node is stopped. Upload
	 * state is cleared separately only after inbound handlers and libp2p are down.
	 */
	async function clearAllTransfers(options: { preserveRecovery?: boolean } = {}): Promise<TransferRestoreSnapshot> {
		await pauseAllTransfers();
		const downloaderState: TransferRestoreSnapshot = new Map();
		for (const [lishID, downloader] of activeDownloaders) {
			downloaderState.set(lishID, {
				networkIDs: [...(downloader.getNetworkIDs?.() ?? [])],
				originalNetworkIDs: [...(downloader.getOriginalNetworkIDs?.() ?? downloader.getNetworkIDs?.() ?? [])],
				disabled: downloader.isDisabled?.() ?? false,
				suspended: networkSuspended.has(lishID),
			});
		}
		for (const [lishID, networkIDs] of [...networkSuspended, ...keptNetworks]) {
			// Whole data need no lishnet, whichever their download was started in.
			if (downloaderState.has(lishID) || (!networkSuspended.has(lishID) && isStoredComplete(lishID))) continue;
			downloaderState.set(lishID, {
				networkIDs: [],
				originalNetworkIDs: [...networkIDs],
				disabled: true,
				suspended: networkSuspended.has(lishID),
			});
		}
		try {
			await destroyAllDownloaders(activeDownloaders, async lishID => {
				const state = downloaderState.get(lishID);
				if (!state) throw new Error(`Cannot restore download ${lishID}: reset snapshot is missing`);
				return startStoredDownloader(lishID, state.networkIDs, state.originalNetworkIDs, state.disabled || verificationOwed(lishID));
			});
			while (pendingDownloadLifecycles.size > 0) await Promise.allSettled([...pendingDownloadLifecycles]);
			for (const lishID of [...downloadEnabledLishs, ...networkSuspended.keys()]) {
				// After a restart that failed, only the first of these snapshots knows the lishnets.
				const state = downloaderState.get(lishID);
				if (state || !endedWithNode.has(lishID)) endedWithNode.set(lishID, new Set(state?.originalNetworkIDs));
			}
			downloadEnabledLishs.clear();
			networkSuspended.clear();
			Downloader.resetDownloadSpeedLimiter();
			if (!options.preserveRecovery) {
				keptNetworks.clear();
				await recovery.stopAllAndDrain();
			}
		} catch (error) {
			throw new TransferTeardownError([error], error instanceof Error ? error.message : 'Transfer teardown failed', (error as { runtimeRestored?: boolean })?.runtimeRestored === true, downloaderState);
		}
		return downloaderState;
	}

	function clearUploadRuntime(): void {
		clearAllUploads();
	}

	/** A verification running now, or one that failed and is still owed: the download waits for it either way. */
	function verificationOwed(lishID: string): boolean {
		return getBusyReason(lishID) === 'verifying' || dataServer.isVerifyPending(lishID);
	}

	/**
	 * Restore a batch without rewriting saved intent; retain bindings from its snapshot.
	 *
	 * @param isKnown whether a lishnet still exists. A download, also a paused one, whose lishnets are all gone may go on in any other.
	 */
	async function restoreAllTransfers(lishIDs: Set<string>, snapshot: TransferRestoreSnapshot = new Map(), isKnown: (networkID: string) => boolean = () => true): Promise<void> {
		for (const [lishID, bound] of pausedByUser) if (bound) pausedByUser.set(lishID, new Set([...bound].filter(isKnown)));
		// One that is off, as after an error, starts nothing now, but a later resume has to find its lishnets.
		for (const [lishID, { networkIDs, originalNetworkIDs }] of snapshot) if (!lishIDs.has(lishID) && dataServer.get(lishID) && !isStoredComplete(lishID)) keepNetworks(lishID, (originalNetworkIDs.length > 0 ? originalNetworkIDs : networkIDs).filter(isKnown));
		const isJoined = (networkID: string): boolean => networks.isJoined(networkID);
		await restoreTransferBatch<PreparedStoredDownloader>([...lishIDs], {
			activeCount: () => activeDownloaders.size,
			plan: async lishID => {
				const saved = snapshot.get(lishID);
				const state = saved && { ...saved, networkIDs: saved.networkIDs.filter(isKnown), originalNetworkIDs: saved.originalNetworkIDs.filter(isKnown) };
				if (verificationOwed(lishID)) return { kind: 'suspend', networkIDs: state ? (state.originalNetworkIDs.length > 0 ? state.originalNetworkIDs : state.networkIDs) : getJoinedEnabledNetworkIDs(networks) };
				// One turned on while no lishnet was joined belongs to none, so it goes on in any, like one without a saved state.
				if (state && state.originalNetworkIDs.length + state.networkIDs.length > 0) {
					const restore = planDownloadRestore(state, isJoined);
					if (restore.kind === 'suspend') return { kind: 'suspend', networkIDs: restore.networkIDs };
					return { kind: 'resume', networkIDs: restore.networkIDs, originalNetworkIDs: state.originalNetworkIDs.length > 0 ? state.originalNetworkIDs : state.networkIDs };
				}
				const lish = dataServer.get(lishID);
				if (!lish) throw new Error(`Cannot restore download ${lishID}: LISH is missing`);
				if (isStoredComplete(lishID)) {
					// Complete on record: only a copy that is really on disk needs nothing more.
					let onDisk = true;
					const stored = dataServer.getDataPath(lishID);
					if (lish.files && stored) {
						for (const file of lish.files) {
							const f = Bun.file(join(stored, file.path));
							if (!(await f.exists()) || f.size !== file.size) {
								onDisk = false;
								break;
							}
						}
					}
					// A missing folder alone leaves the files as they are: the resumed download only creates it again.
					if (onDisk && (!lish.directory || (await storedDatasetFoldersPresent(dataServer, lish).catch(() => false)))) return { kind: 'complete' };
				}
				const joined = getJoinedEnabledNetworkIDs(networks);
				if (joined.length === 0) return { kind: 'suspend', networkIDs: [] };
				return { kind: 'resume', networkIDs: joined, originalNetworkIDs: joined };
			},
			prepare: async (lishID, plan) => {
				const scheduledAt = requestEpoch.get(lishID) ?? 0;
				// One whose folder is away waits for it like any other download; the others go on.
				const directory = dataServer.getDataPath(lishID);
				const failure = directory && (await directoryFailure(lishID, directory));
				if (failure) {
					// Its recovery starts it in the lishnets it belongs to.
					keepNetworks(lishID, plan.originalNetworkIDs);
					failOnDirectory(lishID, failure, directory);
					return null;
				}
				try {
					const lish = dataServer.get(lishID);
					if (lish) await forgetChangedFiles(lish, false, () => (requestEpoch.get(lishID) ?? 0) !== scheduledAt);
					return await prepareStoredDownloader(lishID, plan.networkIDs, plan.originalNetworkIDs, false, false, scheduledAt);
				} catch (err) {
					// The start window abandoned it — the lishnet went away and it recorded its own
					// suspension. That is where it should be, not a failed restore.
					if (err instanceof DownloadStartAbandoned) return null;
					throw err;
				}
			},
			accept: async (lishID, prepared) => {
				try {
					const refusal = storedStartRefusal(lishID, prepared, false);
					if (refusal) await abandonStoredDownload(lishID, prepared, refusal);
					networkSuspended.delete(lishID);
					downloadEnabledLishs.add(lishID);
					recovery.completeDirection(lishID, 'download');
					await launchPreparedDownloader(lishID, prepared, false);
					broadcast?.('transfer.download:enabled', { lishID });
				} catch (error) {
					if (!(error instanceof DownloadStartAbandoned)) throw error;
				}
			},
			suspend: (lishID, networkIDs) => {
				if (verificationOwed(lishID)) downloadEnabledLishs.add(lishID);
				else downloadEnabledLishs.delete(lishID);
				networkSuspended.set(lishID, new Set(networkIDs));
				keepNetworks(lishID, networkIDs);
			},
			complete: lishID => {
				keptNetworks.delete(lishID);
				downloadEnabledLishs.add(lishID);
				broadcast?.('transfer.download:enabled', { lishID });
			},
		});
	}

	function resumeAllTransfers(): void {
		endedWithNode.clear();
		networks.getNetwork().resumeLISHProtocolHandlers();
		transferAdmission.open();
		recovery.resumeAll();
	}

	return { download, disableDownload, enableDownload, disableUpload: disableUploadHandler, enableUpload: enableUploadHandler, getActiveTransfers, subscribePeers: subscribePeersHandler, unsubscribePeers: unsubscribePeersHandler, debugPeers: debugPeersHandler, findPeers: findPeersHandler, pauseAll: pauseAllTransfers, clearAll: clearAllTransfers, clearUploads: clearUploadRuntime, restoreAll: restoreAllTransfers, resumeAll: resumeAllTransfers };
}
