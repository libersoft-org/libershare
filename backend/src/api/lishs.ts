import { type DataServer } from '../lish/data-server.ts';
import { type ILISH, type IStoredLISH, type ILISHFileInspection, type ILISHFileInspectionResult, type LISHid, type ILISHDetail, type ILISHListResult, type SuccessResponse, type CreateLISHResponse, type ImportLISHResponse, type LISHSortField, type SortOrder, type CompressionAlgorithm, DEFAULT_ALGO, compressionExtension, validateLISHStructure, checkManifestVersion, isSignedLISH, isVerifiedLISH, formatSizeOverLimit, CodedError, ErrorCodes, productName, type LISHChecks } from '@shared';
import { isSameDirectory, datasetRootName, datasetRootPath, conservativeDatasetRoot } from '../lish/dataset-root.ts';
import { createLISH, exportLISHToFile, importLISHFromFile, parseLISHFromJSON, readLISHFile, runVerification, summarizeManifest, validateImportedLISH, type VerifyFileProgress } from '../lish/lish.ts';
import { DEFAULT_CHUNK_SIZE, isMetadataOnly } from '@shared';
import { Utils } from '../utils.ts';
import { type Settings, DEFAULT_MAX_CHUNK_SIZE } from '../settings.ts';
import { setBusy, clearBusy, getBusyReason } from './busy.ts';
import { getEnabledUploads, removeUploadState, enableUpload, disableUpload } from '../protocol/lish-protocol.ts';
import { getDownloadEnabledLishs, destroyActiveDownloader, removeDownloadState, restartDownloadIfEnabled, requestDownload, stopRecoveryForLISH, forceDisableDownload, suspendUntilDirectoryReturns, type KeptData } from './transfer.ts';
import { readdir, stat, access, rmdir } from 'fs/promises';
import { join, dirname, resolve } from 'path';
import { openDataset, createDataset, validateDatasetNamespace, type DatasetRoot } from '../lish/safe-dataset-files.ts';
import type { DatasetEntryInfo } from '../lish/safe-dataset-types.ts';
import { describePublisher } from '../db/lishs.ts';
import { deleteDatasetData, moveDatasetData, type DatasetMoveProgress, type DatasetMoveResult } from '../lish/dataset-transfer.ts';
import { ManifestAdmission, type ExpectedPublisher } from '../lish/manifest-admission.ts';
import { withLISHOwnership } from '../lish/lish-ownership.ts';
import { datasetStamp, holdsDatasetFiles, storedDatasetStamp, storedDatasetFilesPresent, storedDatasetStructurePresent } from '../lish/stored-dataset.ts';
import { coalesceProgress, withProgress } from './progress-events.ts';
const assert = Utils.assertParams;
type EmitFn = (client: any, event: string, data: any) => void;
type BroadcastFn = (event: string, data: any) => void;
interface CreateLISHParams {
	name?: string;
	description?: string;
	dataPath: string;
	lishFile?: string;
	addToSharing?: boolean;
	addToDownloading?: boolean;
	chunkSize?: number;
	algorithm?: string;
	threads?: number;
	minifyJSON?: boolean;
	compress?: boolean;
	compressionAlgorithm?: CompressionAlgorithm;
	/** Sign the new manifest as its publisher with the node identity. */
	sign?: boolean;
}
/** How a manifest already in hand is imported. */
export interface ImportManifestOptions {
	overwrite?: boolean | undefined;
	enableSharing?: boolean | undefined;
	enableDownloading?: boolean | undefined;
	/** Publisher the manifest must name; a different one is refused. */
	expectedPublisher?: ExpectedPublisher;
	/** The user already agreed to add the manifest even when it is not verified. */
	acceptUnverified?: boolean | undefined;
}
interface ImportParams extends ImportManifestOptions {
	downloadPath: string;
}

/**
 * The options of an import request without the request itself: a manifest that waits for the
 * user's answer keeps them, and must not keep the file content or JSON text it came in.
 */
function importOptions(p: ImportParams): ImportManifestOptions {
	return { overwrite: p.overwrite, enableSharing: p.enableSharing, enableDownloading: p.enableDownloading, acceptUnverified: p.acceptUnverified };
}
interface ImportFromFileParams extends ImportParams {
	filePath: string;
}
interface ImportFromJSONParams extends ImportParams {
	json: string;
}
interface ImportFromURLParams extends ImportParams {
	url: string;
}
interface ExportToFileParams {
	lishID: string;
	filePath: string;
	minifyJSON?: boolean;
	compress?: boolean;
	compressionAlgorithm?: CompressionAlgorithm;
}
interface ExportAllToFileParams {
	filePath: string;
	minifyJSON?: boolean;
	compress?: boolean;
	compressionAlgorithm?: CompressionAlgorithm;
}
interface MoveParams {
	lishID: string;
	newDirectory: string;
	moveData: boolean;
	createSubdirectory?: boolean;
}
interface LISHsHandlers {
	list: (p?: { sortBy?: LISHSortField; sortOrder?: SortOrder }) => ILISHListResult;
	get: (p: { lishID: string }) => ILISHDetail | null;
	exportToFile: (p: ExportToFileParams) => Promise<SuccessResponse>;
	exportAllToFile: (p: ExportAllToFileParams) => Promise<SuccessResponse>;
	backup: () => IStoredLISH[];
	create: (p: CreateLISHParams, client: any) => Promise<CreateLISHResponse>;
	delete: (p: { lishID: string; deleteLISH: boolean; deleteData: boolean }) => Promise<boolean>;
	importFromFile: (p: ImportFromFileParams) => Promise<ImportLISHResponse>;
	importFromJSON: (p: ImportFromJSONParams) => Promise<ImportLISHResponse>;
	importFromURL: (p: ImportFromURLParams) => Promise<ImportLISHResponse>;
	parseFromFile: (p: { filePath: string }) => Promise<ILISH[]>;
	parseFromJSON: (p: { json: string }) => Promise<ILISH[]>;
	parseFromURL: (p: { url: string }) => Promise<ILISH[]>;
	inspectFile: (p: { filePath: string }) => Promise<ILISHFileInspectionResult>;
	inspectFileChecksums: (p: { filePath: string; version: string; index: number; path: string }) => Promise<string[]>;
	verify: (p: { lishID: string }) => Promise<SuccessResponse>;
	verifyAll: () => Promise<SuccessResponse>;
	stopVerify: (p: { lishID: string }) => Promise<SuccessResponse>;
	stopVerifyAll: () => Promise<SuccessResponse>;
	/** The user's stop of every verification: also forgets them, so a restart does not resume them. */
	cancelVerifyAll: () => Promise<SuccessResponse>;
	stopCreate: (p?: unknown, client?: unknown) => Promise<SuccessResponse>;
	/** As {@link LISHsHandlers.stopCreate}, but for every creation at once — maintenance only. */
	stopAllCreates: () => Promise<SuccessResponse>;
	move: (p: MoveParams) => Promise<SuccessResponse>;
	startVerification: (lishID: string) => void;
	/** Whether a download must not write where the data of a LISH lie, as they may be the user's own. */
	isUnproven: (lishID: string) => boolean;
	/** The same data as the start of a download sees them. */
	keptData: KeptData;
	/** Re-queue the verifications a stop or crash interrupted; called once at startup. */
	resumePendingVerifications: () => void;
	finalizeDownload: (lishID: string) => Promise<SuccessResponse>; // Move from temp to final directory after download completes
	/** Continue finalization for a transfer lifecycle admitted before mutation shutdown. */
	finalizeDownloadAdmitted: (lishID: string) => Promise<SuccessResponse>;
	importManifest: (lish: ILISH, downloadPath: string, opts?: ImportManifestOptions) => Promise<ImportLISHResponse>; // Shared import entrypoint
	/** As {@link LISHsHandlers.importManifest}, for a caller that already holds mutation admission. */
	importManifestAdmitted: (lish: ILISH, downloadPath: string, opts?: ImportManifestOptions) => Promise<ImportLISHResponse>;
	answerUnverified: (p: { token: string; accept: boolean }) => Promise<ImportLISHResponse | null>;
	pauseMutations: () => Promise<void>;
	/** Pause verification without discarding the user's queue during a network restart. */
	pauseForNetworkRestart: () => Promise<void>;
	resumeMutations: () => void;
	runMutation: <T>(operation: () => Promise<T>) => Promise<T>;
}

/** Synchronous admission gate plus drain barrier for LISH state mutations. */
export class LISHMutationGate {
	private closed = false;
	private active = 0;
	private readonly drainWaiters = new Set<() => void>();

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
		if (this.active !== 0) throw new Error('Cannot open LISH mutation admission before active operations drain');
		this.closed = false;
	}

	get isClosed(): boolean {
		return this.closed;
	}
}

/** Signs a manifest as its publisher; supplied by the running network, absent in tests without one. */
export type ManifestSigner = (lish: ILISH) => Promise<ILISH>;

/**
 * `checkSigner` throws what `signManifest` would throw right now, so a create that asks for a
 * signature is refused before it hashes the whole dataset.
 */
export function initLISHsHandlers(dataServer: DataServer, emit: EmitFn, broadcast: BroadcastFn, settings: Settings, signManifest?: ManifestSigner, checkSigner?: () => void): LISHsHandlers {
	// Progress events that come close together leave in one message, as an array: per-chunk values of
	// a file replace each other, a file started or done waits with them. A list or an end goes out as it comes.
	type CreateProgress = Parameters<NonNullable<Parameters<typeof createLISH>[6]>>[0];
	const createProgress = (client: any) =>
		coalesceProgress(
			(info: CreateProgress | CreateProgress[]) => emit(client, 'lishs.create:progress', info),
			info => (info.type === 'chunk' ? info.path : undefined),
			info => info.type === 'file-start' || info.type === 'file'
		);
	const verifyProgress = () =>
		coalesceProgress(
			(progress: VerifyFileProgress | VerifyFileProgress[]) => broadcast('lishs:verify', progress),
			progress => (progress.done || progress.reset || !progress.filePath ? undefined : progress.filePath)
		);
	const moveProgress = (lishID: string) =>
		coalesceProgress(
			(progress: DatasetMoveProgress | DatasetMoveProgress[]) => broadcast('lishs:move:progress', Array.isArray(progress) ? progress.map(one => ({ lishID, ...one })) : { lishID, ...progress }),
			progress => (progress.type === 'chunk' ? progress.path : undefined),
			progress => progress.type === 'file'
		);

	/**
	 * Every creation admitted and not yet finished.
	 *
	 * A single slot held the last one only: two creations admitted together left the earlier
	 * one running after a stop, and whoever was waiting for the mutation gate to drain — a
	 * factory reset — waited for its whole hashing pass. This set is what maintenance stops.
	 */
	const activeCreations = new Set<AbortController>();

	/**
	 * The one creation each client's cancel button refers to — its newest.
	 *
	 * The client is part of the bookkeeping because the cancel button belongs to the screen
	 * that pressed it: picking "the newest creation" across the whole set cancelled whatever
	 * another window had started last. Searching this client's remaining creations is no good
	 * either — the progress view sends a cancel on the button and another when it unmounts, so
	 * once the cancelled one is gone the second call would land on an older creation of the
	 * same client that nobody asked to stop. An entry is therefore dropped when its creation
	 * ends, and never replaced by an older one.
	 */
	const currentCreation = new Map<unknown, AbortController>();
	const mutationAdmission = new LISHMutationGate();
	const admission = new ManifestAdmission<ImportLISHResponse>();

	async function runMutation<T>(operation: () => Promise<T>): Promise<T> {
		const leave = mutationAdmission.tryEnter();
		if (!leave) throw new CodedError(ErrorCodes.INTERNAL_ERROR, 'LISH changes are paused during factory reset');
		try {
			return await operation();
		} finally {
			leave();
		}
	}

	function list(p?: { sortBy?: LISHSortField; sortOrder?: SortOrder }): ILISHListResult {
		return {
			items: dataServer.listSummaries(p?.sortBy, p?.sortOrder),
			verifying: currentVerification?.lishID ?? null,
			// One whose data are still being looked at on the disk has not ended for whoever waits for it.
			pendingVerification: [...new Set([...verificationQueue, ...settling.keys()])],
			moving: [...movingLISHs],
			uploadEnabled: [...getEnabledUploads()],
			downloadEnabled: [...getDownloadEnabledLishs()],
		};
	}

	function get(p: { lishID: string }): ILISHDetail | null {
		assert(p, ['lishID']);
		return dataServer.getDetail(p.lishID);
	}

	async function exportToFile(p: ExportToFileParams): Promise<SuccessResponse> {
		assert(p, ['lishID', 'filePath']);
		const lish = dataServer.get(p.lishID);
		if (!lish) throw new CodedError(ErrorCodes.LISH_NOT_FOUND, p.lishID);
		// `finalDirectory` goes out with the other node-local state: it is an absolute
		// path on this machine (it carries the OS user name) and means nothing anywhere else.
		const { directory, finalDirectory, chunks, ...exportData } = lish;
		await Utils.writeJSONToFile(exportData, p.filePath, p.minifyJSON, p.compress, p.compressionAlgorithm);
		console.log(`✓ LISH exported to: ${p.filePath}`);
		return { success: true };
	}

	async function exportAllToFile(p: ExportAllToFileParams): Promise<SuccessResponse> {
		assert(p, ['filePath']);
		const lishs = dataServer.list();
		if (lishs.length === 0) throw new CodedError(ErrorCodes.NO_LISHS);
		const exportData: ILISH[] = lishs.map(lish => {
			const { directory, finalDirectory, chunks, ...data } = lish;
			return data;
		});
		await Utils.writeJSONToFile(exportData, p.filePath, p.minifyJSON, p.compress, p.compressionAlgorithm);
		console.log(`✓ All LISHs exported to: ${p.filePath}`);
		return { success: true };
	}

	function backup(): IStoredLISH[] {
		return dataServer.list();
	}

	async function create(p: CreateLISHParams, client: any): Promise<CreateLISHResponse> {
		return runMutation(() => createAdmitted(p, client));
	}

	async function createAdmitted(p: CreateLISHParams, client: any): Promise<CreateLISHResponse> {
		// Registered before the first await, not next to the hashing call that consumes it.
		// The path checks below await, and a stop arriving in that window found nothing to
		// cancel — so the operation kept its mutation permit and whoever was waiting for the
		// gate to drain (a factory reset) waited for the whole pass anyway.
		const ac = new AbortController();
		const owner = client ?? null;
		activeCreations.add(ac);
		currentCreation.set(owner, ac);
		try {
			return await createWithController(p, client, ac);
		} finally {
			activeCreations.delete(ac);
			if (currentCreation.get(owner) === ac) currentCreation.delete(owner);
		}
	}

	async function createWithController(p: CreateLISHParams, client: any, ac: AbortController): Promise<CreateLISHResponse> {
		assert(p, ['dataPath']);
		if (p.sign !== undefined && typeof p.sign !== 'boolean') throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, 'sign must be a boolean');
		const addToSharing = p.addToSharing ?? false;
		const addToDownloading = p.addToDownloading ?? false;
		const algorithm = p.algorithm ?? DEFAULT_ALGO;
		const chunkSize = p.chunkSize ?? DEFAULT_CHUNK_SIZE;
		// Reject overly large chunkSize before the (potentially long) hashing pass.
		const maxChunkSize: number = settings.get('network.maxChunkSize') ?? DEFAULT_MAX_CHUNK_SIZE;
		// Match validateLISHStructure's contract (integer chunkSize) so a LISH this
		// version creates is always one it can also import — a fractional size would
		// pass creation/export but be rejected on import.
		if (typeof chunkSize !== 'number' || !Number.isInteger(chunkSize) || chunkSize <= 0) throw new CodedError(ErrorCodes.LISH_INVALID_CHUNK_SIZE, String(chunkSize));
		if (chunkSize > maxChunkSize) throw new CodedError(ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE, formatSizeOverLimit(chunkSize, maxChunkSize));
		const threads = p.threads ?? 0; // 0 = all CPU threads
		const minifyJSON = p.minifyJSON ?? false;
		const compress = p.compress ?? false;
		const compressionAlgorithm = p.compressionAlgorithm ?? 'gzip';
		// TODO: check that dataPath is not already in datasets.
		const dataPath = Utils.expandHome(p.dataPath);
		// Check that the path exists and is not an empty directory
		const dataPathStat = await stat(dataPath);
		// A stop arriving during that stat used to be noticed only further down, after this
		// function had read the directory anyway — a pointless pass over a large or slow one
		// that the factory reset, waiting for the mutation gate to drain, waited for.
		if (ac.signal.aborted) throw new CodedError(ErrorCodes.LISH_CREATE_CANCELLED);
		if (dataPathStat.isDirectory()) {
			const entries = await readdir(dataPath);
			if (entries.length === 0) throw new CodedError(ErrorCodes.DIRECTORY_EMPTY);
		}
		if (p.sign) {
			if (!signManifest) throw new CodedError(ErrorCodes.NETWORK_NOT_RUNNING);
			checkSigner?.();
		}
		console.log(`Creating LISH from: ${dataPath}, lishFile=${p.lishFile}, addToSharing=${addToSharing}, name=${p.name}, description=${p.description}`);
		// 1. Create the LISH structure
		let lish: IStoredLISH = await withProgress(createProgress(client), progress => createLISH(dataPath, p.name, chunkSize, algorithm as any, threads, p.description, progress, undefined, ac.signal));
		// Nothing was listed at all: a receiver would take it for a placeholder and wait for a manifest forever.
		if (isMetadataOnly(lish)) throw new CodedError(ErrorCodes.DIRECTORY_EMPTY);
		// Checked again by the signer: the network can stop while the dataset is hashed.
		if (p.sign && signManifest) {
			lish = await signManifest(lish);
			// Same check every receiver runs, so this node never publishes a signature it would refuse.
			validateLISHStructure(lish, maxChunkSize);
			await ManifestAdmission.requireUnattended(lish);
			if (ac.signal.aborted) throw new CodedError(ErrorCodes.LISH_CREATE_CANCELLED);
		}
		// 2. Export to .lish(.gz) file if requested
		let resultLISHFile: string | undefined;
		if (p.lishFile) {
			let lishFilePath = Utils.expandHome(p.lishFile);
			// If the path is a directory, use [lish-id].lish(.gz) as filename
			try {
				const fileStat = await stat(lishFilePath);
				if (fileStat.isDirectory()) {
					const ext = compress ? '.lish' + compressionExtension(compressionAlgorithm) : '.lish';
					let candidate = join(lishFilePath, lish.id + ext);
					// Handle unlikely collision: append numeric suffix
					let suffix = 1;
					while (true) {
						try {
							await access(candidate);
							candidate = join(lishFilePath, lish.id + '-' + suffix + ext);
							suffix++;
						} catch {
							break; // Path doesn't exist — use it
						}
					}
					lishFilePath = candidate;
				}
			} catch {
				// Path doesn't exist yet — treat as a file path
			}
			await exportLISHToFile(lish, lishFilePath, minifyJSON, compress, compressionAlgorithm);
			resultLISHFile = lishFilePath;
		}
		// 3. Save to data-server if requested (required for both sharing and downloading)
		if (addToSharing || addToDownloading) {
			lish.directory = dataPathStat.isFile() ? dirname(dataPath) : dataPath;
			const stored = lish;
			await withLISHOwnership(stored.id, () => addLISH(stored, { root: { kind: 'explicit', path: resolve(stored.directory!) }, enableSharing: addToSharing, enableDownloading: addToDownloading, requireNew: true }));
		}
		return { lishID: lish.id, lishFile: resultLISHFile, ...(lish.publisher ? { publisher: lish.publisher } : {}) };
	}

	async function del(p: { lishID: string; deleteLISH: boolean; deleteData: boolean }): Promise<boolean> {
		return runMutation(() => deleteAdmitted(p));
	}

	async function deleteAdmitted(p: { lishID: string; deleteLISH: boolean; deleteData: boolean }): Promise<boolean> {
		assert(p, ['lishID']);
		return withLISHOwnership(p.lishID, () => deleteOwned(p));
	}

	async function deleteOwned(p: { lishID: string; deleteLISH: boolean; deleteData: boolean }): Promise<boolean> {
		const lish = dataServer.get(p.lishID);
		if (!lish) return false;
		if (p.deleteLISH || p.deleteData) moveRecoveryTokens.delete(p.lishID);
		if (p.deleteLISH) {
			// Full deletion — stop transfers, stop verification, stop recovery, clean up, delete DB row
			stopRecoveryForLISH(p.lishID);
			removeUploadState(p.lishID);
			await removeDownloadState(p.lishID);
			await stopDatasetWork(p.lishID);
			clearBusy(p.lishID);
			if (p.deleteData && lish.directory) await withChunkFilesClosed(p.lishID, () => deleteDatasetData(lish, storedRoot(lish)));
			const deleted = dataServer.delete(p.lishID);
			if (deleted) {
				console.log(`✓ LISH deleted: ${p.lishID}`);
				broadcast('lishs:remove', { lishID: p.lishID });
			}
			return deleted;
		}
		// Delete only data — use busy to temporarily block, verify, then restore original state
		if (p.deleteData && lish.directory) {
			await stopDatasetWork(p.lishID);
			setBusy(p.lishID, 'deleting');
			try {
				await withChunkFilesClosed(p.lishID, () => deleteDatasetData(lish, storedRoot(lish)));
			} catch (error) {
				clearBusy(p.lishID);
				throw error;
			}
			dataServer.resetVerification(p.lishID);
			dataServer.setDataProtection(p.lishID, 'none');
			// Transition directly from 'deleting' to 'verifying' — no busy gap
			setBusy(p.lishID, 'verifying');
			enqueueVerification(p.lishID);
		}
		return true;
	}

	/**
	 * Single entry point for adding any LISH (locally created, imported from .lish/JSON/URL,
	 * or received as a manifest from a peer) into the data-server. Validates structure, persists,
	 * broadcasts, applies sharing/downloading flags, and starts verification.
	 * Caller must have already resolved `lish.directory` (and optionally `lish.finalDirectory`).
	 */
	async function addLISH(lish: IStoredLISH, opts: { root: DatasetRoot; finalRoot?: DatasetRoot; enableSharing?: boolean | undefined; enableDownloading?: boolean | undefined; requireNew?: boolean; checks?: LISHChecks; unproven?: boolean }): Promise<void> {
		// A LISH made here comes without checks, and its data are the very files of the user.
		const unproven = opts.unproven ?? opts.checks === undefined;
		const maxChunkSize: number = settings.get('network.maxChunkSize') ?? DEFAULT_MAX_CHUNK_SIZE;
		validateLISHStructure(lish, maxChunkSize);
		const dataset = await openDataset(opts.root);
		try {
			// Data of the user are only read until their check ends; what differs from them is then downloaded aside.
			await dataset.prepare(lish, { reserve: false, writable: !!opts.enableDownloading && !unproven });
		} finally {
			await dataset.close();
		}
		dataServer.addDataset(lish, opts.root, opts.finalRoot, { requireNew: opts.requireNew ?? false, unproven, ...(opts.checks ? { checks: opts.checks } : {}) });
		moveRecoveryTokens.delete(lish.id);
		stopRecoveryForLISH(lish.id);
		dataServer.setUploadEnabled(lish.id, false);
		dataServer.setDownloadEnabled(lish.id, false);
		removeUploadState(lish.id);
		await forceDisableDownload(lish.id);
		console.log(`✓ LISH added: ${lish.id}${lish.finalDirectory ? ` (temp: ${lish.directory} → final: ${lish.finalDirectory})` : ''}`);
		broadcast('lishs:add', dataServer.getDetail(lish.id));
		// Set enabled flags BEFORE verification — verify sets busy which blocks triggerEnableDownload.
		// After verify completes, restartDownloadIfEnabled picks up the enabled flag automatically.
		if (opts.enableSharing) enableUpload(lish.id);
		if (opts.enableDownloading) requestDownload(lish.id);
		// One started while the item was being replaced works with what was stored before.
		if (currentVerification?.lishID === lish.id) currentVerification.ac.abort();
		enqueueVerification(lish.id);
	}

	async function importCommon(lish: ILISH, downloadPath: string, opts: ImportManifestOptions = {}): Promise<ImportLISHResponse> {
		const overwrite = opts.overwrite ?? false;
		// Validate structure early to fail fast before any disk operations.
		const maxChunkSize: number = settings.get('network.maxChunkSize') ?? DEFAULT_MAX_CHUNK_SIZE;
		validateLISHStructure(lish, maxChunkSize);
		ManifestAdmission.assertExpected(lish, opts.expectedPublisher);
		// Refused here as well as further on, so nobody is asked about an item that cannot be added anyway.
		validateDatasetNamespace(lish);
		datasetRootName(lish);
		const refuseStored = (checks: LISHChecks): void => {
			if (dataServer.getNamedPublisher(lish.id) === undefined) return;
			if (!overwrite) throw new CodedError(ErrorCodes.LISH_ALREADY_EXISTS, lish.id);
			assertStoredPublisher(lish, checks);
		};
		// Owning the ID from there on: the stored state is re-read and a conflicting publisher refused
		// before any existing work is stopped or any directory prepared.
		return admission.admit(lish, opts.acceptUnverified === true, checks => withLISHOwnership(lish.id, () => importOwned(lish, checks, downloadPath, overwrite, opts.enableSharing, opts.enableDownloading)), refuseStored);
	}

	/**
	 * A stored item keeps for life the publisher its manifest names and whether that publisher was
	 * verified: refuse a manifest that differs in either from what the ID is stored with.
	 */
	function assertStoredPublisher(lish: ILISH, checks: LISHChecks): void {
		const named = dataServer.getNamedPublisher(lish.id);
		if (named === undefined) return;
		const verified = dataServer.getPublisher(lish.id) != null;
		const publisher = checks.signed ? lish.publisher! : null;
		if (named !== publisher || verified !== isVerifiedLISH(checks)) throw new CodedError(ErrorCodes.LISH_PUBLISHER_MISMATCH, `stored ${describePublisher(named, verified)}, received ${describePublisher(publisher, isVerifiedLISH(checks))}`);
	}

	async function importOwned(lish: ILISH, checks: LISHChecks, downloadPath: string, overwrite: boolean, enableSharing?: boolean, enableDownloading?: boolean): Promise<ImportLISHResponse> {
		const existing = dataServer.get(lish.id);
		if (existing && !overwrite) throw new CodedError(ErrorCodes.LISH_ALREADY_EXISTS, lish.id);
		assertStoredPublisher(lish, checks);
		const dirName = datasetRootName(lish);
		const finalRoot: DatasetRoot = { kind: 'derived', base: resolve(Utils.expandHome(downloadPath)), component: dirName };
		const destinationBase = await openDataset({ kind: 'explicit', path: finalRoot.base }, true);
		await destinationBase.close();
		let root: DatasetRoot = finalRoot;
		const kept = enableDownloading && existing ? await keptDataset(existing, lish, finalRoot) : undefined;
		if (kept) root = kept;
		else if (enableDownloading) root = await createTempRoot(dirName);
		else {
			const created = await openDataset(root, true);
			await created.close();
		}
		const directory = datasetRootPath(root);
		const moves = enableDownloading && !(await isSameDirectory(directory, datasetRootPath(finalRoot)));
		// Construct local state explicitly; imported root choices never grant authority.
		const storedLISH: IStoredLISH = {
			...(lish.version !== undefined ? { version: lish.version } : {}),
			id: lish.id,
			name: lish.name,
			description: lish.description,
			created: lish.created,
			chunkSize: lish.chunkSize,
			checksumAlgo: lish.checksumAlgo,
			files: lish.files ?? [],
			directories: lish.directories ?? [],
			directory,
			...(moves ? { finalDirectory: datasetRootPath(finalRoot) } : {}),
			// A signed manifest is stored as it came, whatever its checks found: the failed checks are
			// kept beside it, and nothing in what the user accepted is changed.
			...(checks.signed ? { publisher: lish.publisher!, nonce: lish.nonce!, signature: lish.signature! } : {}),
		};
		if (existing) {
			await stopDatasetWork(lish.id);
		}
		const unproven = !moves && (kept !== undefined || (await isOfUser(existing, lish, root)));
		await addLISH(storedLISH, { root, ...(moves ? { finalRoot } : {}), enableSharing, enableDownloading, requireNew: !existing, checks, unproven });
		return { lishID: lish.id, directory };
	}

	/**
	 * Whether a LISH added without a download finds data of the user in its directory: those protected
	 * so far, or any that lie there. Nothing is known about the latter, even when they were verified in
	 * this very directory, as the user may have changed them since; the LISH may have been removed meanwhile.
	 */
	async function isOfUser(existing: IStoredLISH | null, lish: ILISH, root: DatasetRoot): Promise<boolean> {
		const directory = datasetRootPath(root);
		if (existing?.directory && (dataServer.isUnproven(lish.id) || dataServer.isKept(lish.id)) && (await isSameDirectory(existing.directory, directory))) return true;
		return holdsDatasetFiles(root, lish);
	}

	/** Where downloads are kept until they are whole. */
	function tempBasePath(): string {
		return resolve(Utils.expandHome(settings.get('storage.tempPath') ?? `~/${productName}/temp/`));
	}

	/** Create a directory of its own for one download in the temporary directory. */
	async function createTempRoot(name: string): Promise<DatasetRoot> {
		const base = tempBasePath();
		const tempBase = await openDataset({ kind: 'explicit', path: base }, true);
		await tempBase.close();
		for (let suffix = 0; ; suffix++) {
			const root: DatasetRoot = { kind: 'derived', base, component: suffix ? `${name} (${suffix})` : name };
			try {
				const created = await createDataset(root);
				await created.close();
				return root;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
			}
		}
	}

	/**
	 * The dataset an overwrite goes on downloading into instead of a new temporary directory: the one
	 * the stored item already has for the same destination, when the manifest describes the very same
	 * content. A download writes over every file its manifest names, so a destination is kept only
	 * while every file named is there, except for empty ones, which are created again as folders are.
	 * Until its content is verified nothing is downloaded into it (see {@link isUnproven}). Any doubt
	 * means a new temporary directory. Only a destination that cannot be read now refuses the import:
	 * it may hold all of the data, and nothing could be moved there afterwards.
	 */
	async function keptDataset(existing: IStoredLISH, lish: ILISH, finalRoot: DatasetRoot): Promise<DatasetRoot | undefined> {
		if (!existing.directory || isMetadataOnly(lish) || contentOf(existing) !== contentOf(lish)) return undefined;
		const destination = datasetRootPath(finalRoot);
		const directory = resolve(existing.directory);
		const inPlace = await isSameDirectory(directory, destination);
		// A temporary directory the settings no longer name may be on the disk the user is leaving.
		if (!inPlace && (!existing.finalDirectory || !(await isSameDirectory(existing.finalDirectory, destination)) || dirname(directory) !== tempBasePath())) return undefined;
		const root = storedRoot(existing);
		try {
			const dataset = await openDataset(root);
			try {
				await dataset.prepare(lish, { reserve: false, writable: !inPlace });
				if (inPlace) for (const file of lish.files ?? []) if (((await dataset.statFile(file.path))?.size ?? 0) !== file.size) return undefined;
			} finally {
				await dataset.close();
			}
		} catch (error) {
			const { code: cause, message } = error as NodeJS.ErrnoException;
			// Gone, not a safe place, or a temporary one not to be written to: the import goes on without it.
			if (!inPlace || error instanceof CodedError || cause === 'ENOENT' || cause === 'ENOTDIR') return undefined;
			throw new CodedError(cause === 'EACCES' || cause === 'EPERM' ? ErrorCodes.DIRECTORY_ACCESS_DENIED : ErrorCodes.DOWNLOAD_ERROR, message);
		}
		return root;
	}

	/** What a manifest says is on the disk, in a form two manifests can be compared by. The order in which it lists files and folders says nothing about the disk; the order of the checksums of a file does. */
	function contentOf(lish: ILISH): string {
		const files = new Map((lish.files ?? []).map(file => [file.path, [file.size, file.checksums]]));
		const directories = (lish.directories ?? []).map(directory => directory.path);
		return JSON.stringify([lish.chunkSize, lish.checksumAlgo, [...files.keys()].sort().map(path => [path, files.get(path)]), directories.sort()]);
	}

	/** Import every manifest of one request, in order. */
	async function importEach(lishs: ILISH[], p: ImportParams): Promise<ImportLISHResponse> {
		const opts = importOptions(p);
		// Taken out of the request here: what waits for the answer must not keep `p`, which for an
		// import from JSON carries the whole text next to the manifests parsed from it.
		const { downloadPath } = p;
		const importAll = async (each: ImportManifestOptions): Promise<ImportLISHResponse> => {
			let lastResponse!: ImportLISHResponse;
			for (const lish of lishs) lastResponse = await importCommon(lish, downloadPath, each);
			return lastResponse;
		};
		if (lishs.length <= 1) return importAll(opts);
		// With several in a request nothing is added before the user answers, and one question stands
		// for all of them. The manifests wait here as they were read: the file or the address could
		// hold something else by the time the answer comes.
		const maxChunkSize: number = settings.get('network.maxChunkSize') ?? DEFAULT_MAX_CHUNK_SIZE;
		for (const lish of lishs) validateLISHStructure(lish, maxChunkSize);
		return admission.admitAll(lishs, opts.acceptUnverified === true, () => importAll({ ...opts, acceptUnverified: true }));
	}

	async function importFromFile(p: ImportFromFileParams): Promise<ImportLISHResponse> {
		return runMutation(() => importFromFileAdmitted(p));
	}

	async function importFromFileAdmitted(p: ImportFromFileParams): Promise<ImportLISHResponse> {
		assert(p, ['filePath', 'downloadPath']);
		const lishs = await importLISHFromFile(Utils.expandHome(p.filePath));
		return importEach(lishs, p);
	}

	async function importFromJSON(p: ImportFromJSONParams): Promise<ImportLISHResponse> {
		return runMutation(() => importFromJSONAdmitted(p));
	}

	async function importFromJSONAdmitted(p: ImportFromJSONParams): Promise<ImportLISHResponse> {
		assert(p, ['json', 'downloadPath']);
		const lishs = parseLISHFromJSON(p.json);
		return importEach(lishs, p);
	}

	async function importFromURL(p: ImportFromURLParams): Promise<ImportLISHResponse> {
		return runMutation(() => importFromURLAdmitted(p));
	}

	async function importFromURLAdmitted(p: ImportFromURLParams): Promise<ImportLISHResponse> {
		assert(p, ['url', 'downloadPath']);
		const content = await Utils.fetchURL(p.url);
		const lishs = parseLISHFromJSON(content);
		return importEach(lishs, p);
	}

	/**
	 * The user's answer about a manifest an import or an add from a peer is holding: `accept` adds
	 * exactly that manifest, a refusal lets it go and returns `null`.
	 */
	async function answerUnverified(p: { token: string; accept: boolean }): Promise<ImportLISHResponse | null> {
		assert(p, ['token']);
		if (typeof p.token !== 'string') throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, 'token must be a string');
		return admission.answer(p.token, p.accept === true, runMutation);
	}

	/**
	 * A preview hands the manifests to the screen that imports them, so it checks only what would
	 * make them unreadable: a signed manifest gets the full structural check, as on import; an
	 * unsigned one stays as loose as before, except for a format version the import would refuse.
	 * Whether a signature holds is decided when the item is added.
	 */
	function readablePreview(lishs: ILISH[]): ILISH[] {
		const maxChunkSize: number = settings.get('network.maxChunkSize') ?? DEFAULT_MAX_CHUNK_SIZE;
		for (const lish of lishs) {
			if (isSignedLISH(lish)) validateLISHStructure(lish, maxChunkSize);
			else checkManifestVersion(lish);
		}
		return lishs;
	}

	async function parseFromFile(p: { filePath: string }): Promise<ILISH[]> {
		assert(p, ['filePath']);
		return readablePreview(await importLISHFromFile(Utils.expandHome(p.filePath)));
	}

	/**
	 * Unlike {@link parseFromFile}, each manifest is checked as an import would check it and a refused one
	 * is reported per item instead of failing the whole file. Reads the file only; nothing is imported.
	 */
	async function inspectFile(p: { filePath: string }): Promise<ILISHFileInspectionResult> {
		assert(p, ['filePath']);
		const maxChunkSize: number = settings.get('network.maxChunkSize') ?? DEFAULT_MAX_CHUNK_SIZE;
		const { manifests, version } = await readLISHFile(Utils.expandHome(p.filePath));
		const items: ILISHFileInspection[] = [];
		for (const data of manifests) {
			try {
				const lish = validateImportedLISH(data);
				validateLISHStructure(lish, maxChunkSize);
				const checks = await ManifestAdmission.check(lish);
				// The import refuses these paths when it prepares the dataset; the check itself touches no disk.
				validateDatasetNamespace(lish);
				datasetRootName(lish);
				items.push({ detail: summarizeManifest(lish, checks) });
			} catch (error) {
				if (error instanceof CodedError) items.push({ error: error.code, errorDetail: error.detail });
				else throw error;
			}
		}
		return { version, items };
	}

	/**
	 * Chunk checksums of one file of the `index`-th manifest of a .lish / .lishs file, which
	 * {@link inspectFile} leaves out to keep its answer small. Reads the file only. `version` is the
	 * one {@link inspectFile} gave: a file rewritten since then is refused, so the checksums of another
	 * manifest never show under the summary already on screen.
	 */
	async function inspectFileChecksums(p: { filePath: string; version: string; index: number; path: string }): Promise<string[]> {
		assert(p, ['filePath', 'version', 'index', 'path']);
		for (const name of ['version', 'path'] as const) if (typeof p[name] !== 'string' || p[name] === '') throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, `${name} must be a non-empty string`);
		const maxChunkSize: number = settings.get('network.maxChunkSize') ?? DEFAULT_MAX_CHUNK_SIZE;
		// Read whole again on every call: only hashing the current content proves it is still the version on screen.
		// Each call holds the import lock for that read, so expanding many items of a large .lishs delays imports.
		const { manifests, version } = await readLISHFile(Utils.expandHome(p.filePath));
		if (version !== p.version) throw new CodedError(ErrorCodes.LISH_FILE_CHANGED, p.filePath);
		if (!Number.isSafeInteger(p.index) || p.index < 0 || p.index >= manifests.length) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, `index ${p.index} is not an item of the file`);
		const lish = validateImportedLISH(manifests[p.index]);
		validateLISHStructure(lish, maxChunkSize);
		const file = lish.files?.find(f => f.path === p.path);
		if (!file) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, `${p.path} is not a file of item ${p.index}`);
		return file.checksums;
	}

	async function parseFromJSON(p: { json: string }): Promise<ILISH[]> {
		assert(p, ['json']);
		return readablePreview(parseLISHFromJSON(p.json));
	}

	async function parseFromURL(p: { url: string }): Promise<ILISH[]> {
		assert(p, ['url']);
		const content = await Utils.fetchURL(p.url);
		return readablePreview(parseLISHFromJSON(content));
	}

	// Verification queue — only one verification runs at a time during normal use.
	// Superseded runs remain tracked until their Promise settles so reset can drain them.
	interface VerificationRun {
		lishID: string;
		ac: AbortController;
		promise: Promise<void>;
	}
	let currentVerification: VerificationRun | null = null;
	const activeVerificationRuns = new Set<VerificationRun>();
	const verificationQueue: string[] = [];
	let stoppingAllVerifications = false;

	// Track LISHs currently being moved
	const movingLISHs = new Set<string>();
	const moveRecoveryTokens = new Map<string, object>();

	/**
	 * Verified items whose files are looked for on the disk, until their download has started or turned
	 * out to be needless; with the `stamp` of the files once all of the content was found. Whatever
	 * asks for another verification takes the item out.
	 */
	const settling = new Map<string, { stamp?: string }>();
	/** How many times in a row the files of an item were other ones right after a verification than while it read them. */
	const rechecks = new Map<string, number>();
	const MAX_RECHECKS = 5;

	/** Verify an item once more because its files changed meanwhile, unless they never stop changing. */
	function recheck(lishID: string): void {
		const count = (rechecks.get(lishID) ?? 0) + 1;
		if (count < MAX_RECHECKS) {
			rechecks.set(lishID, count);
			return enqueueVerification(lishID);
		}
		rechecks.delete(lishID);
		settling.delete(lishID);
		void failDownload(lishID, new CodedError(ErrorCodes.DOWNLOAD_ERROR, 'The files keep changing while they are verified'));
	}
	const keptData: KeptData = {
		isUnproven,
		isVerified: lishID => settling.get(lishID)?.stamp !== undefined,
		isSettling: lishID => settling.has(lishID),
		isKept: lishID => dataServer.isKept(lishID),
		createStructure,
		areFoundWhole: (lishID, stamp) => stamp === (settling.get(lishID)?.stamp ?? dataServer.getKeptStamp(lishID)),
		hold: lishID => {
			dataServer.setDataProtection(lishID, 'unproven');
			if (settling.get(lishID)?.stamp !== undefined) recheck(lishID);
			else startVerification(lishID);
		},
		settle: lishID => {
			// Another verification asked for since, or a pause: what this one found no longer decides.
			const stamp = settling.get(lishID)?.stamp;
			if (stamp === undefined || !getDownloadEnabledLishs().has(lishID)) return false;
			settling.delete(lishID);
			rechecks.delete(lishID);
			dataServer.setDataProtection(lishID, { kept: stamp });
			// A list read meanwhile showed the item as waiting for its verification.
			broadcast('lishs:verify', { lishID, filePath: '', verifiedChunks: 0 });
			return true;
		},
	};

	function enqueueVerification(lishID: string): void {
		settling.delete(lishID);
		// One that was stopped decides nothing any more, however long it takes to end.
		if (currentVerification?.lishID === lishID && !currentVerification.ac.signal.aborted) return;
		if (verificationQueue.includes(lishID)) return;
		setBusy(lishID, 'verifying');
		dataServer.setVerifyPending(lishID, true);
		verificationQueue.push(lishID);
		broadcast('lishs:verify', { lishID, filePath: '', verifiedChunks: 0, queued: true });
		processVerificationQueue();
	}

	function processVerificationQueue(): void {
		if (mutationAdmission.isClosed || stoppingAllVerifications || currentVerification || verificationQueue.length === 0) return;
		const lishID = verificationQueue.shift()!;
		const ac = new AbortController();
		const run: VerificationRun = { lishID, ac, promise: Promise.resolve() };
		currentVerification = run;
		setBusy(lishID, 'verifying');
		broadcast('lishs:verify', { lishID, filePath: '', verifiedChunks: 0, started: true });
		let unsafe = false;
		let failure: { error: unknown } | undefined;
		const seen = new Map<string, DatasetEntryInfo>();
		// What the sink holds leaves when the run ends, before the "done" an interrupted run is closed with below.
		run.promise = withProgress(verifyProgress(), progress => runVerification(dataServer, lishID, progress, ac.signal, seen))
			.catch(async error => {
				if (currentVerification !== run || ac.signal.aborted) return;
				console.error(`[Verify] ${lishID.slice(0, 8)} failed:`, error);
				// An unsafe path is final; any other failure (permissions, disk) may be gone by the next start.
				if (!(error instanceof CodedError && error.code === ErrorCodes.LISH_UNSAFE_PATH)) {
					failure = { error };
				} else {
					unsafe = true;
					dataServer.setError(lishID, error.code, error.detail);
					stopRecoveryForLISH(lishID);
					disableUpload(lishID);
					dataServer.setUploadEnabled(lishID, false);
					dataServer.setDownloadEnabled(lishID, false);
					broadcast('transfer.download:error', { lishID, error: error.code, errorDetail: error.detail });
					await forceDisableDownload(lishID);
				}
			})
			.finally(() => {
				activeVerificationRuns.delete(run);
				const isOwner = currentVerification === run;
				if (isOwner) {
					// Only a run that reached its end settles the LISH; an aborted or failed one is
					// finished by the next start.
					if (!ac.signal.aborted && !failure && !verificationQueue.includes(lishID)) dataServer.setVerifyPending(lishID, false);
					if (!verificationQueue.includes(lishID)) {
						clearBusy(lishID);
						if (ac.signal.aborted) broadcast('lishs:verify', { lishID, filePath: '', verifiedChunks: 0, done: true });
					}
					currentVerification = null;
				}
				if (isOwner && !unsafe && !ac.signal.aborted && !mutationAdmission.isClosed) {
					// Nothing is known about data that could not be read to the end: they are left as they are.
					if (failure) void failProtected(lishID, failure.error);
					else void settleVerified(lishID, seen);
				}
				if (!mutationAdmission.isClosed) processVerificationQueue();
			});
		activeVerificationRuns.add(run);
	}

	/** Go on with the download of a LISH whose verification reached its end; `seen` are its files as that verification found them. */
	async function settleVerified(lishID: string, seen: ReadonlyMap<string, DatasetEntryInfo>): Promise<void> {
		// Kept data may have been changed since they were found whole: decided the same way as the first time.
		if (dataServer.isKept(lishID) && getDownloadEnabledLishs().has(lishID)) dataServer.setDataProtection(lishID, 'unproven');
		// Resume download if enabled — no-op if download not enabled or LISH deleted.
		if (!isUnproven(lishID)) return void restartDownloadIfEnabled(lishID);
		// The user can change the data for as long as the download is off. They stay held, and turning it on asks for another verification.
		if (!getDownloadEnabledLishs().has(lishID)) return;
		const verification: { stamp?: string } = {};
		settling.set(lishID, verification);
		// Reading the disk takes a while. What this verification found holds only while no later one was asked for, even one that has ended since.
		const isLast = (): boolean => settling.get(lishID) === verification;
		let whole = false;
		let stamp: string | undefined;
		let failure: { error: unknown } | undefined;
		try {
			whole = await isWhole(lishID);
			if (whole && isLast()) {
				await createStructure(lishID, isLast);
				whole = await isWhole(lishID);
				const lish = dataServer.get(lishID);
				// A file written to while the others were being read: only its content tells whether it is still the expected one.
				if (whole && lish) stamp = datasetStamp(lish, seen);
				if (whole && lish && (await storedDatasetStamp(dataServer, lish)) !== stamp) stamp = undefined;
			}
		} catch (error) {
			failure = { error };
		}
		if (!isLast()) return;
		// While changes are paused nothing is decided: resumeMutations() has the item verified again.
		const decides = !mutationAdmission.isClosed && !getBusyReason(lishID) && goesAside(lishID);
		if (decides && !failure && whole) {
			if (stamp === undefined) return recheck(lishID);
			// The start looks at the files once more: it either has nothing to write among them, or asks for another verification.
			verification.stamp = stamp;
			await restartDownloadIfEnabled(lishID);
			if (!isLast()) return;
		}
		settling.delete(lishID);
		// A list read meanwhile showed the item as waiting for its verification.
		broadcast('lishs:verify', { lishID, filePath: '', verifiedChunks: 0 });
		if (!decides) return;
		if (failure) return failProtected(lishID, failure.error);
		if (whole) return;
		// A disk that is away says nothing about the data on it.
		const directory = dataServer.get(lishID)?.directory;
		const gone = directory
			? await stat(directory).then(
					() => undefined,
					error => ({ error })
				)
			: undefined;
		if (gone) return failProtected(lishID, gone.error);
		downloadAside(lishID);
	}

	/** End the download of an item whose protected data could not be read. They stay protected; those whose directory is gone are waited for. */
	async function failProtected(lishID: string, error: unknown): Promise<void> {
		const directory = dataServer.get(lishID)?.directory;
		if (dataServer.isKept(lishID)) dataServer.setDataProtection(lishID, 'unproven');
		if (!goesAside(lishID) || isVerifying(lishID)) return;
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return failDownload(lishID, error);
		dataServer.setError(lishID, ErrorCodes.IO_NOT_FOUND, directory);
		broadcast('transfer.download:error', { lishID, error: ErrorCodes.IO_NOT_FOUND, errorDetail: directory });
		await suspendUntilDirectoryReturns(lishID);
	}

	/** Whether a verification of the item runs or waits to. */
	function isVerifying(lishID: string): boolean {
		return verificationQueue.includes(lishID) || (currentVerification?.lishID === lishID && !currentVerification.ac.signal.aborted);
	}

	/**
	 * Create the folders and the empty files that whole data lack, without touching what is there. Done
	 * before the data are said to be whole, so that no download has a reason to write among them.
	 */
	async function createStructure(lishID: string, isLast: () => boolean): Promise<void> {
		await runMutation(() =>
			withLISHOwnership(lishID, async () => {
				const lish = dataServer.get(lishID);
				if (!lish || !isLast() || (await storedDatasetStructurePresent(dataServer, lish))) return;
				const dataset = await openDataset(storedRoot(lish));
				try {
					await dataset.prepare(lish, { reserve: 'missing', writable: false });
				} finally {
					await dataset.close();
				}
			})
		);
	}

	/** Turn the download of a LISH off with the reason it cannot go on. */
	async function failDownload(lishID: string, error: unknown): Promise<void> {
		const { code: cause, message } = error as NodeJS.ErrnoException;
		const code = error instanceof CodedError ? error.code : cause === 'EACCES' || cause === 'EPERM' ? ErrorCodes.DIRECTORY_ACCESS_DENIED : ErrorCodes.DOWNLOAD_ERROR;
		const detail = error instanceof CodedError ? error.detail : message;
		dataServer.setError(lishID, code, detail);
		await forceDisableDownload(lishID);
		broadcast('transfer.download:error', { lishID, error: code, errorDetail: detail });
	}

	/** Whether the content of every file is on the disk. Folders and missing empty files have none. */
	async function isWhole(lishID: string): Promise<boolean> {
		const lish = dataServer.get(lishID);
		return lish !== null && dataServer.getMissingChunks(lishID).length === 0 && (await storedDatasetFilesPresent(dataServer, lish));
	}

	/**
	 * Whether a download must not write where the data of a LISH lie, as they may be the user's own.
	 * An overwrite that downloads finds them in the destination, and a verification decides about them:
	 * whole, they are kept and there is nothing to download; otherwise the download goes aside.
	 * Stored with the item, for a restart in between.
	 */
	function isUnproven(lishID: string): boolean {
		return dataServer.isUnproven(lishID);
	}

	/** Whether the item is to be taken off its data now. A move settles it with the verification that follows, and a pause leaves everything as it is. */
	function goesAside(lishID: string): boolean {
		return isUnproven(lishID) && getDownloadEnabledLishs().has(lishID) && !movingLISHs.has(lishID);
	}

	/** Leave data that are not proven to be the expected ones to the user, and download into a temporary directory. */
	function downloadAside(lishID: string): void {
		if (!goesAside(lishID)) return;
		runMutation(() =>
			withLISHOwnership(lishID, async () => {
				// Added or to be verified again since: that verification decides, not the one that led here.
				if (!goesAside(lishID) || isVerifying(lishID)) return;
				rechecks.delete(lishID);
				try {
					const root = await createTempRoot(datasetRootName(dataServer.get(lishID)!));
					if (isVerifying(lishID)) return void (await rmdir(datasetRootPath(root)).catch(() => {}));
					await stopDatasetWork(lishID);
					// The rest runs without a wait: a pause or a move made until now stands.
					if (!goesAside(lishID)) {
						if (getBusyReason(lishID) === 'verifying') enqueueVerification(lishID);
						return void (await rmdir(datasetRootPath(root)).catch(() => {}));
					}
					const { chunks: _chunks, ...lish } = dataServer.get(lishID)!;
					const place = storedRoot(lish);
					console.warn(`[Verify] ${lishID.slice(0, 8)}: the data in ${lish.directory} are not the expected ones, downloading aside`);
					dataServer.addDataset({ ...lish, directory: datasetRootPath(root), finalDirectory: datasetRootPath(place) }, root, place, { checks: dataServer.getDetail(lishID)!.checks });
					broadcast('lishs:add', dataServer.getDetail(lishID));
					// Whoever shows the item starts it anew with both off.
					broadcast('transfer.download:enabled', { lishID });
					if (getEnabledUploads().has(lishID)) broadcast('transfer.upload:enabled', { lishID });
					enqueueVerification(lishID);
				} catch (error) {
					await failDownload(lishID, error);
				}
			})
		).catch(error => console.error(`[Verify] ${lishID.slice(0, 8)}: downloading aside failed`, error));
	}

	function startVerification(lishID: string): void {
		const leave = mutationAdmission.tryEnter();
		if (!leave) return;
		try {
			enqueueVerification(lishID);
		} finally {
			leave();
		}
	}

	function resumePendingVerifications(): void {
		// One that ended may have been cut off before it settled where to download.
		for (const lishID of new Set([...dataServer.getVerifyPendingLishs(), ...dataServer.getUnprovenDownloads()])) {
			console.log(`[Verify] ${lishID.slice(0, 8)}: resuming verification interrupted before restart`);
			startVerification(lishID);
		}
	}

	async function verify(p: { lishID: string }): Promise<SuccessResponse> {
		return runMutation(() => verifyAdmitted(p));
	}

	async function verifyAdmitted(p: { lishID: string }): Promise<SuccessResponse> {
		assert(p, ['lishID']);
		// Cancel if currently running for this LISH
		if (currentVerification?.lishID === p.lishID) {
			currentVerification.ac.abort();
			currentVerification = null;
		}
		// Remove from queue if pending
		const qIDx = verificationQueue.indexOf(p.lishID);
		if (qIDx >= 0) verificationQueue.splice(qIDx, 1);
		broadcast('lishs:verify', { lishID: p.lishID, filePath: '', verifiedChunks: 0, started: true });
		enqueueVerification(p.lishID);
		return { success: true };
	}

	async function verifyAll(): Promise<SuccessResponse> {
		return runMutation(verifyAllAdmitted);
	}

	async function verifyAllAdmitted(): Promise<SuccessResponse> {
		const allLISHs = dataServer.listSummaries(undefined, 'desc');
		for (const lish of allLISHs) {
			// Skip if already verifying or already in queue
			if (currentVerification?.lishID === lish.id) continue;
			if (verificationQueue.includes(lish.id)) continue;
			broadcast('lishs:verify', { lishID: lish.id, filePath: '', verifiedChunks: 0, started: true });
			enqueueVerification(lish.id);
		}
		return { success: true };
	}

	async function stopVerify(p: { lishID: string }): Promise<SuccessResponse> {
		return runMutation(() => stopVerifyAdmitted(p));
	}

	async function stopVerifyAdmitted(p: { lishID: string }): Promise<SuccessResponse> {
		assert(p, ['lishID']);
		moveRecoveryTokens.delete(p.lishID);
		clearBusy(p.lishID);
		dataServer.setVerifyPending(p.lishID, false);
		// Stop if currently running
		if (currentVerification?.lishID === p.lishID) currentVerification.ac.abort();
		// Remove from queue if pending
		const qIDx = verificationQueue.indexOf(p.lishID);
		if (qIDx >= 0) {
			verificationQueue.splice(qIDx, 1);
			broadcast('lishs:verify', { lishID: p.lishID, filePath: '', verifiedChunks: 0, done: true });
		}
		downloadAside(p.lishID);
		return { success: true };
	}

	async function stopVerifyAll(): Promise<SuccessResponse> {
		moveRecoveryTokens.clear();
		stoppingAllVerifications = true;
		while (verificationQueue.length > 0) {
			const lishID = verificationQueue.shift()!;
			clearBusy(lishID);
			broadcast('lishs:verify', { lishID, filePath: '', verifiedChunks: 0, done: true });
		}
		for (const run of activeVerificationRuns) {
			clearBusy(run.lishID);
			run.ac.abort();
		}
		while (activeVerificationRuns.size > 0) await Promise.allSettled([...activeVerificationRuns].map(run => run.promise));
		currentVerification = null;
		stoppingAllVerifications = false;
		if (!mutationAdmission.isClosed) processVerificationQueue();
		return { success: true };
	}

	/**
	 * The user's "stop all": unlike the shutdown and factory-reset path through {@link stopVerifyAll},
	 * which leaves the stopped verifications pending for the next start, it forgets them.
	 */
	async function cancelVerifyAll(): Promise<SuccessResponse> {
		// Cleared before the wait for running verifications: one requested during that wait marks
		// itself afterwards and must keep its mark.
		dataServer.clearAllVerifyPending();
		const stopped = await stopVerifyAll();
		for (const lishID of dataServer.getUnprovenDownloads()) downloadAside(lishID);
		return stopped;
	}

	async function stopCreate(_p?: unknown, client?: unknown): Promise<SuccessResponse> {
		// The public cancel button: the creation this client is on, and nothing else. Another
		// window's work is not this button's to stop, and a repeated cancel — the progress view
		// sends one on the button and another when it unmounts — finds the entry already gone
		// rather than falling back to an older creation of the same client. `null` and
		// `undefined` are the same "no client": a call without one — the CLI, a local caller —
		// matches the creations started the same way.
		currentCreation.get(client ?? null)?.abort();
		return { success: true };
	}

	async function stopAllCreates(): Promise<SuccessResponse> {
		// The maintenance hook: a factory reset is about to wipe or restart everything, so it
		// cancels every creation rather than waiting out their hashing passes.
		for (const creation of activeCreations) creation.abort();
		return { success: true };
	}

	async function move(p: MoveParams): Promise<SuccessResponse> {
		return runMutation(() => moveAdmitted(p));
	}

	function storedRoot(lish: IStoredLISH, final = false): DatasetRoot {
		const directory = final ? lish.finalDirectory : lish.directory;
		if (!directory) throw new CodedError(ErrorCodes.LISH_UNSAFE_PATH, 'The dataset has no local directory');
		return dataServer.getDatasetRoot(lish.id, final) ?? conservativeDatasetRoot(directory);
	}

	async function stopDatasetWork(lishID: string): Promise<void> {
		settling.delete(lishID);
		const runs = [...activeVerificationRuns].filter(run => run.lishID === lishID);
		for (const run of runs) run.ac.abort();
		const index = verificationQueue.indexOf(lishID);
		if (index >= 0) verificationQueue.splice(index, 1);
		await Promise.all(runs.map(run => run.promise));
		await destroyActiveDownloader(lishID);
	}

	/** Run a local delete or move of a dataset's files with no chunk reader holding them open. */
	async function withChunkFilesClosed<T>(lishID: string, operation: () => Promise<T>): Promise<T> {
		const release = await dataServer.holdChunkFiles(lishID as LISHid);
		try {
			return await operation();
		} finally {
			release();
		}
	}

	function reportMoveCleanup(lishID: string, directory: string, result: DatasetMoveResult): void {
		if (result.cleanupWarnings.length === 0) return;
		console.warn('Dataset move completed with cleanup warnings:', result.cleanupWarnings);
		broadcast('lishs:move:cleanup', { lishID, directory, warnings: result.cleanupWarnings });
	}

	async function moveAdmitted(p: MoveParams): Promise<SuccessResponse> {
		assert(p, ['lishID', 'newDirectory']);
		const lish = dataServer.get(p.lishID);
		if (!lish) throw new CodedError(ErrorCodes.LISH_NOT_FOUND, p.lishID);
		if (movingLISHs.has(p.lishID)) throw new CodedError(ErrorCodes.LISH_ALREADY_EXISTS, 'A dataset move is already running');
		const base = resolve(Utils.expandHome(p.newDirectory));
		const root: DatasetRoot = p.createSubdirectory === false ? { kind: 'explicit', path: base } : { kind: 'derived', base, component: datasetRootName(lish) };
		const newDir = datasetRootPath(root);
		const recoveryToken = {};
		const wasDownloading = getDownloadEnabledLishs().has(p.lishID);
		const wasUploading = getEnabledUploads().has(p.lishID);
		const wasVerifying = currentVerification?.lishID === p.lishID || verificationQueue.includes(p.lishID);
		let stopped = false;
		let committed = false;
		let recover = false;
		let verifyMovedData = false;
		moveRecoveryTokens.set(p.lishID, recoveryToken);
		movingLISHs.add(p.lishID);
		const assertOwner = (): void => {
			if (moveRecoveryTokens.get(p.lishID) !== recoveryToken || dataServer.get(p.lishID)?.directory !== lish.directory) throw new CodedError(ErrorCodes.INTERNAL_ERROR, 'Dataset changed while its move was in progress');
		};
		try {
			await stopDatasetWork(p.lishID);
			stopped = true;
			assertOwner();
			setBusy(p.lishID, 'moving');
			broadcast('lishs:move:status', { lishID: p.lishID, moving: true });
			const commit = (found = false): void => {
				assertOwner();
				// Whole data, and those found there, are where the user wants them now, and no longer on the way to where their download would have put them.
				dataServer.relocateDataset(p.lishID, root, found || (p.moveData === true && !isMetadataOnly(lish) && dataServer.getMissingChunks(p.lishID).length === 0));
				committed = true;
			};
			if (p.moveData && lish.directory) {
				const result = await withChunkFilesClosed(p.lishID, () => withProgress(moveProgress(p.lishID), progress => moveDatasetData(lish, storedRoot(lish), root, commit, progress, 'source')));
				reportMoveCleanup(p.lishID, newDir, result);
			} else {
				const target = await openDataset(root, true);
				try {
					await target.prepare(lish, { reserve: false, writable: true });
				} finally {
					await target.close();
				}
				const elsewhere = !lish.directory || !(await isSameDirectory(lish.directory, newDir));
				const holdsFiles = await holdsDatasetFiles(root, lish);
				commit(elsewhere && holdsFiles);
				// The protected data stay where they were. Those found in the new directory may be the user's as well,
				// and so may those in the one it has, unless a download still has to move them from there.
				if (!holdsFiles) dataServer.setDataProtection(p.lishID, 'none');
				else if (elsewhere || !lish.finalDirectory) dataServer.setDataProtection(p.lishID, 'unproven');
			}
			broadcast('lishs:move', { lishID: p.lishID, directory: newDir });
		} catch (error) {
			if (!committed && stopped && moveRecoveryTokens.get(p.lishID) === recoveryToken && dataServer.get(p.lishID)?.directory === lish.directory) {
				if (error instanceof CodedError && error.code === ErrorCodes.LISH_UNSAFE_PATH) {
					stopRecoveryForLISH(p.lishID);
					disableUpload(p.lishID);
					dataServer.setUploadEnabled(p.lishID, false);
					dataServer.setDownloadEnabled(p.lishID, false);
					dataServer.setError(p.lishID, error.code, error.detail);
					await forceDisableDownload(p.lishID);
				} else recover = wasVerifying || (wasDownloading && getDownloadEnabledLishs().has(p.lishID)) || (wasUploading && getEnabledUploads().has(p.lishID));
			}
			if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new CodedError(ErrorCodes.FS_ALREADY_EXISTS, newDir);
			throw error;
		} finally {
			movingLISHs.delete(p.lishID);
			if (getBusyReason(p.lishID) === 'moving') {
				clearBusy(p.lishID);
				broadcast('lishs:move:status', { lishID: p.lishID, moving: false });
			}
			if (recover && !mutationAdmission.isClosed && moveRecoveryTokens.get(p.lishID) === recoveryToken) enqueueVerification(p.lishID);
			verifyMovedData = committed && !mutationAdmission.isClosed && moveRecoveryTokens.get(p.lishID) === recoveryToken;
			if (moveRecoveryTokens.get(p.lishID) === recoveryToken) moveRecoveryTokens.delete(p.lishID);
		}
		if (verifyMovedData) enqueueVerification(p.lishID);
		return { success: true };
	}

	async function finalizeDownload(lishID: string): Promise<SuccessResponse> {
		return runMutation(() => finalizeDownloadAdmitted(lishID));
	}

	async function finalizeDownloadAdmitted(lishID: string): Promise<SuccessResponse> {
		const lish = dataServer.get(lishID);
		if (!lish) throw new CodedError(ErrorCodes.LISH_NOT_FOUND, lishID);
		if (!lish.finalDirectory || !lish.directory) return { success: true };
		if (movingLISHs.has(lishID)) return { success: false };
		const targetRoot = storedRoot(lish, true);
		const finalDir = datasetRootPath(targetRoot);
		movingLISHs.add(lishID);
		setBusy(lishID, 'moving');
		broadcast('lishs:move:status', { lishID, moving: true });
		try {
			const result = await withChunkFilesClosed(lishID, () =>
				withProgress(moveProgress(lishID), progress =>
					moveDatasetData(
						lish,
						storedRoot(lish),
						targetRoot,
						() => {
							dataServer.relocateDataset(lishID, targetRoot, true);
						},
						progress,
						'manifest'
					)
				)
			);
			reportMoveCleanup(lishID, finalDir, result);
			broadcast('lishs:move', { lishID, directory: finalDir });
			broadcast('lishs:finalize', { lishID, directory: finalDir });
			return { success: true };
		} catch (error) {
			const code = error instanceof CodedError ? error.code : (error as NodeJS.ErrnoException).code === 'EEXIST' ? ErrorCodes.LISH_ALREADY_EXISTS : ErrorCodes.IO_NOT_FOUND;
			const detail = error instanceof CodedError ? error.detail : (error as Error).message;
			dataServer.setError(lishID, code, detail);
			broadcast('lishs:finalize:error', { lishID, error: code, errorDetail: detail });
			return { success: false };
		} finally {
			movingLISHs.delete(lishID);
			clearBusy(lishID);
			broadcast('lishs:move:status', { lishID, moving: false });
		}
	}

	async function importManifest(lish: ILISH, downloadPath: string, opts?: ImportManifestOptions): Promise<ImportLISHResponse> {
		return runMutation(() => importManifestAdmitted(lish, downloadPath, opts));
	}

	async function importManifestAdmitted(lish: ILISH, downloadPath: string, opts?: ImportManifestOptions): Promise<ImportLISHResponse> {
		return importCommon(lish, downloadPath, opts);
	}

	async function pauseMutations(): Promise<void> {
		await mutationAdmission.closeAndDrain();
		// A question left open is about a state that maintenance is about to change or wipe. Cleared
		// only now: an import already past the gate may still raise one while it drains.
		admission.clear();
	}

	async function pauseForNetworkRestart(): Promise<void> {
		const mutationsDrained = mutationAdmission.closeAndDrain();
		const current = currentVerification;
		// An explicit user cancellation must not be turned into a new verification request.
		if (current && !current.ac.signal.aborted) {
			if (!verificationQueue.includes(current.lishID)) verificationQueue.unshift(current.lishID);
			current.ac.abort();
			broadcast('lishs:verify', { lishID: current.lishID, filePath: '', verifiedChunks: 0, queued: true });
		}
		for (const run of activeVerificationRuns) run.ac.abort();
		await mutationsDrained;
		while (activeVerificationRuns.size > 0) await Promise.allSettled([...activeVerificationRuns].map(run => run.promise));
	}

	function resumeMutations(): void {
		mutationAdmission.open();
		// A verification that ended as the changes were being paused could not decide where to download.
		for (const lishID of dataServer.getUnprovenDownloads()) if (!movingLISHs.has(lishID)) enqueueVerification(lishID);
		processVerificationQueue();
	}

	return { list, get, exportToFile, exportAllToFile, backup, create, delete: del, importFromFile, importFromJSON, importFromURL, answerUnverified, parseFromFile, parseFromJSON, parseFromURL, inspectFile, inspectFileChecksums, verify, verifyAll, stopVerify, stopVerifyAll, cancelVerifyAll, stopCreate, stopAllCreates, move, startVerification, keptData, isUnproven, resumePendingVerifications, finalizeDownload, finalizeDownloadAdmitted, importManifest, importManifestAdmitted, pauseMutations, pauseForNetworkRestart, resumeMutations, runMutation };
}
