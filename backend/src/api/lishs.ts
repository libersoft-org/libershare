import { type DataServer } from '../lish/data-server.ts';
import { type ILISH, type IStoredLISH, type ILISHFileInspection, type ILISHFileInspectionResult, type LISHid, type ILISHDetail, type ILISHListResult, type SuccessResponse, type CreateLISHResponse, type ImportLISHResponse, type LISHSortField, type SortOrder, type CompressionAlgorithm, DEFAULT_ALGO, compressionExtension, validateLISHStructure, checkManifestVersion, isSignedLISH, isVerifiedLISH, formatSizeOverLimit, CodedError, ErrorCodes, productName, type LISHChecks } from '@shared';
import { datasetRootName, datasetRootPath, conservativeDatasetRoot } from '../lish/dataset-root.ts';
import { createLISH, exportLISHToFile, importLISHFromFile, parseLISHFromJSON, readLISHFile, runVerification, summarizeManifest, validateImportedLISH, type VerifyFileProgress } from '../lish/lish.ts';
import { DEFAULT_CHUNK_SIZE, isMetadataOnly } from '@shared';
import { Utils } from '../utils.ts';
import { type Settings, DEFAULT_MAX_CHUNK_SIZE } from '../settings.ts';
import { setBusy, clearBusy, getBusyReason } from './busy.ts';
import { directoriesOf, holdDatasetFiles, type DatasetRemoval, type DatasetUse, type LeftFile } from '../lish/dataset-transfer.ts';
import { DatasetUsage, comparable, mayOverlap } from '../lish/dataset-usage.ts';
import { getEnabledUploads, removeUploadState, enableUpload, disableUpload } from '../protocol/lish-protocol.ts';
import { getDownloadEnabledLishs, destroyActiveDownloader, removeDownloadState, restartDownloadIfEnabled, markDownloadEnabled, stopRecoveryForLISH, forceDisableDownload } from './transfer.ts';
import { readdir, stat, access } from 'fs/promises';
import { join, dirname, resolve } from 'path';
import { openDataset, createDataset, validateDatasetNamespace, type DatasetRoot } from '../lish/safe-dataset-files.ts';
import { describePublisher } from '../db/lishs.ts';
import { deleteDatasetData, moveDatasetData, type DatasetMoveProgress, type DatasetMoveResult } from '../lish/dataset-transfer.ts';
import { ManifestAdmission, type ExpectedPublisher } from '../lish/manifest-admission.ts';
import { withLISHOwnership } from '../lish/lish-ownership.ts';
import { coalesceProgress, withProgress } from './progress-events.ts';
import { pathFrom, placeInTime, placeOf, type DiskPlace } from '../lish/disk-place.ts';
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

/** Work on the disk that gives an item a place or reads one. A removal that overlaps it waits for its end. */
interface Arrival {
	readonly places: readonly string[];
	readonly ended: Promise<unknown>;
}

/** A move of a dataset that is running. */
interface DatasetMove extends Arrival {
	/** Asked for by the user, with the data or only pointing the item to another directory, or the last step of a download. */
	kind: 'requested' | 'pointed' | 'final';
	/** The stored item it began with. */
	version: object | undefined;
	/** Where it moves the item. */
	readonly places: readonly string[];
	/** Settles once the move no longer touches the disk. */
	readonly ended: Promise<void>;
	/** Settles once the move holds nothing open where the data of the item are, which may be long before it ends. While it removes the old copy, it opens them again for a look, but not once they are `unwanted`. */
	released: Promise<unknown>;
	/** Items added or pointed anywhere since it began: those in its destination were verified before all files were there. */
	readonly arrived: Set<string>;
	/** The dataset whose files it puts in its destination, from the moment that is its own until its commit. From then on the stored item tells what it uses, for as long as it is stored. */
	writes?: ILISH;
	/** Those of its files that another item had as well when its own were removed there. They were left to the move, so nobody else takes them away. */
	readonly left: Map<string, LeftFile>;
	/** The data are being deleted, so the move has nothing left to do and ends before its commit. */
	unwanted?: boolean;
	/** Ends a wait of the move for another one, as a deletion of its data waits for it. */
	stopWaiting: () => void;
	/** The item is to be verified once the move is over: it lacked data while another move still wrote them. */
	owesCheck?: boolean;
	/** It ended because of such a deletion; says so when the deletion fails, as the data are still not in their place. */
	reportEnd?: () => void;
}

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
	const moveProgress = (lishID: string, isCurrent: () => boolean) =>
		coalesceProgress(
			(progress: DatasetMoveProgress | DatasetMoveProgress[]) => {
				if (isCurrent()) broadcast('lishs:move:progress', Array.isArray(progress) ? progress.map(one => ({ lishID, ...one })) : { lishID, ...progress });
			},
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
			pendingVerification: [...verificationQueue],
			moving: movingNow(),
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
		let reading: ReturnType<typeof startReading> | undefined;
		try {
			assert(p, ['dataPath']);
			if (typeof p.dataPath !== 'string') throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, 'dataPath must be a string');
			reading = startReading(Utils.expandHome(p.dataPath), ac.signal);
			return await createWithController(p, client, ac, reading.ready);
		} finally {
			reading?.end();
			activeCreations.delete(ac);
			if (currentCreation.get(owner) === ac) currentCreation.delete(owner);
		}
	}

	async function createWithController(p: CreateLISHParams, client: any, ac: AbortController, ready: () => Promise<void>): Promise<CreateLISHResponse> {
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
		await ready();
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
		// Before the first await, so the move cannot take the data to their new place any more.
		const ownMove = movingLISHs.get(p.lishID);
		// An earlier deletion may have turned the move away for good; what becomes of this one says nothing about that.
		const turnsAway = ownMove !== undefined && !ownMove.unwanted;
		if (!p.deleteData) return deleteStored(p, lish);
		const { promise: ended, resolve: end } = Promise.withResolvers<void>();
		dataDeletions.set(p.lishID, ended);
		if (ownMove) {
			ownMove.unwanted = true;
			ownMove.stopWaiting();
		}
		try {
			const deleted = await deleteStored(p, lish, ownMove);
			for (const waiting of waitingMoves) if (waiting.lishID === p.lishID) waiting.unwanted = true;
			return deleted;
		} catch (error) {
			if (turnsAway) {
				ownMove.unwanted = false;
				ownMove.reportEnd?.();
			}
			throw error;
		} finally {
			dataDeletions.delete(p.lishID);
			// A verification asked for meanwhile has waited in the queue.
			if (verificationQueue.includes(p.lishID)) setBusy(p.lishID, 'verifying');
			else if (getBusyReason(p.lishID) === 'deleting') clearBusy(p.lishID);
			end();
			processVerificationQueue();
		}
	}

	async function deleteStored(p: { lishID: string; deleteLISH: boolean; deleteData: boolean }, lish: IStoredLISH, ownMove?: DatasetMove): Promise<boolean> {
		const deleteData = (forget: () => void): Promise<void> =>
			withChunkFilesClosed(p.lishID, async () => {
				// Windows removes no file or directory that the move still has open.
				await ownMove?.released;
				await removeData(p.lishID, forget);
			});
		if (p.deleteLISH) {
			// Full deletion — stop transfers, stop verification, stop recovery, clean up, delete DB row
			stopRecoveryForLISH(p.lishID);
			removeUploadState(p.lishID);
			await removeDownloadState(p.lishID);
			await stopDatasetWork(p.lishID);
			// A download turned on meanwhile must not take the data for whole ones.
			if (p.deleteData) setBusy(p.lishID, 'deleting');
			else clearBusy(p.lishID);
			let deleted = false;
			const forget = (): void => {
				deleted = dataServer.delete(p.lishID);
				const queued = verificationQueue.indexOf(p.lishID);
				if (queued >= 0) verificationQueue.splice(queued, 1);
			};
			if (p.deleteData && lish.directory) await deleteData(forget);
			else forget();
			if (deleted) {
				// Not merely removed: an item a download stores has none, and would pass for this one.
				itemVersions.set(p.lishID, {});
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
				await deleteData(() => {});
			} catch (error) {
				clearBusy(p.lishID);
				throw error;
			}
			await stopDatasetWork(p.lishID);
			dataServer.resetVerification(p.lishID);
			// Begins with the end of the deletion, which hands the busy state over without a gap.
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
	async function addLISH(lish: IStoredLISH, opts: { root: DatasetRoot; finalRoot?: DatasetRoot; enableSharing?: boolean | undefined; enableDownloading?: boolean | undefined; requireNew?: boolean; checks?: LISHChecks }): Promise<void> {
		const maxChunkSize: number = settings.get('network.maxChunkSize') ?? DEFAULT_MAX_CHUNK_SIZE;
		validateLISHStructure(lish, maxChunkSize);
		const dataset = await openDataset(opts.root);
		try {
			await dataset.prepare(lish, { reserve: false, writable: !!opts.enableDownloading });
		} finally {
			await dataset.close();
		}
		dataServer.addDataset(lish, opts.root, opts.finalRoot, { requireNew: opts.requireNew ?? false, ...(opts.checks ? { checks: opts.checks } : {}) });
		itemVersions.set(lish.id, {});
		// One that began since the work on a replaced item was stopped reads the files of that one.
		if (currentVerification?.lishID === lish.id) {
			currentVerification.ac.abort();
			currentVerification = null;
		}
		tellMoves(lish.id);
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
		if (opts.enableDownloading) markDownloadEnabled(lish.id);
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
			refuseDuringFinalMove(lish.id);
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
		if (existing) refuseDuringFinalMove(lish.id);
		// Registered before the first await, so a move that ends a download meanwhile waits for it.
		if (existing) replacing.add(lish.id);
		const run = storeImported(lish, checks, downloadPath, existing, enableSharing, enableDownloading).finally(() => replacing.delete(lish.id));
		// The temporary directory as a whole, as the name in it is found only on the way.
		const arrival: Arrival = { places: [join(resolve(Utils.expandHome(downloadPath)), datasetRootName(lish)), ...(enableDownloading ? [tempDirectory()] : []), ...(existing?.directory ? [existing.directory] : [])], ended: run };
		storing.add(arrival);
		const stored = (): void => void storing.delete(arrival);
		run.then(stored, stored);
		return trackImport(lish.id, run);
	}

	/** Refuse to replace an item whose finished data are being moved to their place: they would end up with no item. */
	function refuseDuringFinalMove(lishID: string): void {
		const move = movingLISHs.get(lishID);
		// The move of an item deleted since has nothing to do with the one added in its place, and one that a deletion turned away takes nothing any more.
		if (move?.kind === 'final' && !move.unwanted && move.version === itemVersions.get(lishID)) throw new CodedError(ErrorCodes.LISH_ALREADY_EXISTS, `A dataset move is already running: ${lishID}`);
	}

	function tempDirectory(): string {
		return resolve(Utils.expandHome(settings.get('storage.tempPath') ?? `~/${productName}/temp/`));
	}

	async function storeImported(lish: ILISH, checks: LISHChecks, downloadPath: string, existing: IStoredLISH | null, enableSharing?: boolean, enableDownloading?: boolean): Promise<ImportLISHResponse> {
		assertStoredPublisher(lish, checks);
		const dirName = datasetRootName(lish);
		const finalRoot: DatasetRoot = { kind: 'derived', base: resolve(Utils.expandHome(downloadPath)), component: dirName };
		if (!enableDownloading) await untilRemoved(datasetRootPath(finalRoot));
		const destinationBase = await openDataset({ kind: 'explicit', path: finalRoot.base }, true);
		await destinationBase.close();
		let root = finalRoot;
		if (enableDownloading) {
			const base = resolve(Utils.expandHome(settings.get('storage.tempPath') ?? `~/${productName}/temp/`));
			const tempBase = await openDataset({ kind: 'explicit', path: base }, true);
			await tempBase.close();
			for (let suffix = 0; ; suffix++) {
				root = { kind: 'derived', base, component: suffix ? `${dirName} (${suffix})` : dirName };
				try {
					const created = await createDataset(root);
					await created.close();
					break;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
				}
			}
		} else {
			const created = await openDataset(root, true);
			await created.close();
		}
		const directory = datasetRootPath(root);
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
			...(enableDownloading ? { finalDirectory: datasetRootPath(finalRoot) } : {}),
			// A signed manifest is stored as it came, whatever its checks found: the failed checks are
			// kept beside it, and nothing in what the user accepted is changed.
			...(checks.signed ? { publisher: lish.publisher!, nonce: lish.nonce!, signature: lish.signature! } : {}),
		};
		if (existing) {
			await stopDatasetWork(lish.id);
		}
		await addLISH(storedLISH, { root, ...(enableDownloading ? { finalRoot } : {}), enableSharing, enableDownloading, requireNew: !existing, checks });
		return { lishID: lish.id, directory };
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
		const refuseMoving = (): void => {
			if (opts.overwrite) for (const { id } of lishs) if (dataServer.getDirectory(id) !== undefined) refuseDuringFinalMove(id);
		};
		const importBatch = (each: ImportManifestOptions): Promise<ImportLISHResponse> => {
			// Refused before the first is stored, and registered before the first await: a move that ends
			// the download of a later one would otherwise start meanwhile and cut the batch in half.
			refuseMoving();
			const run = importAll(each);
			for (const { id } of lishs) void trackImport(id, run);
			return run;
		};
		if (lishs.length <= 1) return importAll(opts);
		// With several in a request nothing is added before the user answers, and one question stands
		// for all of them. The manifests wait here as they were read: the file or the address could
		// hold something else by the time the answer comes.
		const maxChunkSize: number = settings.get('network.maxChunkSize') ?? DEFAULT_MAX_CHUNK_SIZE;
		for (const lish of lishs) validateLISHStructure(lish, maxChunkSize);
		// Here as well, so nobody is asked about a batch that cannot be added anyway.
		refuseMoving();
		return admission.admitAll(lishs, opts.acceptUnverified === true, () => importBatch({ ...opts, acceptUnverified: true }));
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

	// LISHs being moved: at a request, or as the last step of a download
	const movingLISHs = new Map<string, DatasetMove>();
	/** Items whose final move waits for an import, a deletion or another move to end; `unwanted` once their data are deleted. */
	const waitingMoves = new Set<{ readonly lishID: string; readonly version: object | undefined; unwanted?: boolean }>();
	/** Deletions of data in progress per LISH; a final move waits for them, as only a deletion that fails leaves it something to move. */
	const dataDeletions = new Map<string, Promise<void>>();
	/** One object per stored item, new with every import of its ID: tells an item from the one that replaced it, whatever paths they name. */
	const itemVersions = new Map<string, object>();
	// Imports in progress per LISH; the move that ends a download waits for them before it reads the item.
	const importsRunning = new Map<string, Set<Promise<unknown>>>();
	/** Items an import is about to replace. A requested move of one ends before its commit: its copy would be left without an item. */
	const replacing = new Set<string>();
	/** Imports that have begun to store their item. */
	const storing = new Set<Arrival>();
	/** Places files are being removed from, by a move or a deletion. */
	const removals = new Set<{ readonly place: DiskPlace; readonly over: Promise<void> }>();
	/**
	 * Places a deletion or a move has for itself: from the moment it asks who else uses the files there until they are
	 * removed, or while a move makes its destination. Who has one waits for no other, only for imports, creations and
	 * items being pointed, and none of those waits for a claim.
	 */
	const claims = new Set<{ readonly place: DiskPlace; readonly over: Promise<void> }>();
	/** Creations in progress, with the path they read. One that waits for a move to write its files is not among them. */
	const creating = new Set<Arrival>();
	/** Destinations of moves, from right before they are made until the commit or the end of the move. */
	const writings = new Set<{ readonly place: DiskPlace; readonly over: Promise<void> }>();

	function trackImport<T>(lishID: string, run: Promise<T>): Promise<T> {
		let runs = importsRunning.get(lishID);
		if (!runs) importsRunning.set(lishID, (runs = new Set()));
		const tracked = runs;
		tracked.add(run);
		const untrack = (): void => {
			tracked.delete(run);
			if (tracked.size === 0 && importsRunning.get(lishID) === tracked) importsRunning.delete(lishID);
		};
		run.then(untrack, untrack);
		return run;
	}
	/** The stored items that move or wait to. The move of an item deleted since may still be on its way out; the one added in its place does not move, nor does one whose data are deleted. */
	function movingNow(): string[] {
		const moves = [...[...movingLISHs].map(([lishID, { version, unwanted }]) => ({ lishID, version, unwanted })), ...waitingMoves];
		return [...new Set(moves.filter(({ lishID, version, unwanted }) => !unwanted && version === itemVersions.get(lishID) && dataServer.getDirectory(lishID) !== undefined).map(({ lishID }) => lishID))];
	}

	/** Wait for everything that is removing files in a directory an item is about to be given. */
	async function untilRemoved(directory: string): Promise<void> {
		const place = await placeOf(directory);
		for (let other; (other = overlapping(removals, place));) await other.over;
	}

	/** Wait for every move that is writing files in a directory. */
	async function untilWritten(directory: string): Promise<void> {
		const place = await placeOf(directory);
		for (let other; (other = overlapping(writings, place));) await other.over;
	}

	/** Register a creation that reads `path` until its `end` is called. `ready` settles once no files are being removed or written there. */
	function startReading(path: string, signal: AbortSignal): { ready: () => Promise<void>; end: () => void } {
		const stopped = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
		let end = (): void => {};
		const register = (): void => {
			const { promise: ended, resolve } = Promise.withResolvers<void>();
			const creation: Arrival = { places: [path], ended };
			creating.add(creation);
			end = () => {
				creating.delete(creation);
				resolve();
			};
		};
		register();
		return {
			ready: async () => {
				const place = await placeOf(path);
				for (;;) {
					if (signal.aborted) throw new CodedError(ErrorCodes.LISH_CREATE_CANCELLED);
					const writing = overlapping(writings, place);
					const other = writing ?? overlapping(removals, place);
					if (!other) return;
					// It has read nothing yet, and the move may wait for it, or for somebody who does.
					if (writing) end();
					await Promise.race([other.over, stopped]);
					if (writing) register();
				}
			},
			end: () => end(),
		};
	}

	/** Register that a move writes to `place` once no creation reads there, until the returned function is called. */
	async function startWritingTo(place: DiskPlace): Promise<() => void> {
		const looked = new Set<Arrival>();
		for (let creation; (creation = [...creating].find(one => !looked.has(one))); looked.add(creation)) if (mayOverlap(await placeInTime(creation.places[0]!), place)) await creation.ended;
		return take(writings, place);
	}

	/** Claim `place` once nobody else has a claim that overlaps it, until the returned function is called. */
	async function claim(place: DiskPlace): Promise<() => void> {
		for (let other; (other = overlapping(claims, place));) await other.over;
		// In the same step as the last look, as several may have waited for one claim to end.
		return take(claims, place);
	}

	/** One of `taken` that overlaps `place`. */
	function overlapping(taken: ReadonlySet<{ readonly place: DiskPlace; readonly over: Promise<void> }>, place: DiskPlace): { readonly over: Promise<void> } | undefined {
		return [...taken].find(one => mayOverlap(one.place, place));
	}

	/** Add `place` to `taken` until the returned function is called. */
	function take(taken: Set<{ readonly place: DiskPlace; readonly over: Promise<void> }>, place: DiskPlace): () => void {
		const { promise: over, resolve } = Promise.withResolvers<void>();
		const entry = { place, over };
		taken.add(entry);
		return () => {
			taken.delete(entry);
			resolve();
		};
	}

	/** Tell the running moves of an item that was given a directory. */
	function tellMoves(lishID: string): void {
		for (const move of movingLISHs.values()) move.arrived.add(lishID);
	}

	/** Verify the items that were given `destination` while a move was still writing there, unless they were found whole anyway. */
	async function verifyArrived({ arrived }: DatasetMove, destination: string): Promise<void> {
		if (arrived.size === 0) return;
		const place = await placeOf(destination);
		const directories = new Map(dataServer.getDatasetDirectories().map(item => [item.lishID as string, item]));
		for (const lishID of arrived) {
			const { directory } = directories.get(lishID) ?? {};
			if (!directory || !mayOverlap(await placeInTime(directory), place)) continue;
			await verifyIncomplete(lishID);
		}
	}

	/** Verify the other items that list a file of `lish`, whose move to `destination` failed: it has removed what it wrote there, maybe also a file one of them had found or completed. */
	async function verifySharing(lishID: string, version: object | undefined, lish: ILISH, destination: string): Promise<void> {
		const place = await placeOf(destination);
		const known = new Map<string, DiskPlace>();
		for (const item of dataServer.getDatasetDirectories()) {
			if (item.lishID === lishID && itemVersions.get(lishID) === version) continue;
			// Before the paths of the whole manifest are gone through.
			if (!mayOverlap(await placeInTime(item.directory, known), place)) continue;
			const usage = new DatasetUsage(place, lish);
			await addStored(usage, place, item, known);
			if (lish.files?.some(({ path }) => usage.isUsed(path))) await verifyIncomplete(item.lishID, true);
		}
	}

	/** Verify an item that was not found whole, or any with `always`; one that moves at the end of its own move. */
	async function verifyIncomplete(lishID: string, always = false): Promise<void> {
		// Windows removes no file that a verification has open.
		while (dataDeletions.has(lishID)) await dataDeletions.get(lishID);
		if (dataServer.getDirectory(lishID) === undefined) return;
		const move = movingLISHs.get(lishID);
		if (move && move.version === itemVersions.get(lishID)) move.owesCheck = true;
		// Waits in the queue while the network restarts, and is owed to the next start when the backend ends.
		else if (always || dataServer.isVerifyPending(lishID) || dataServer.getMissingChunks(lishID).length > 0) await verifyAdmitted({ lishID });
	}

	/**
	 * Tell which files of `lish` in `directory` have to stay when those of the item are removed, and
	 * register the removal until its `end` is called. An item added, created or pointed there
	 * meanwhile may have found its data in them, and those stay. One that is to be given the
	 * directory later waits from here on until the others are gone. Another removal that overlaps
	 * this one waits until the end too: two items with the same files, removed at once, would each
	 * leave them to the other. The files of a failed `isCopy` are none of another move's, which makes its own.
	 */
	async function startRemoval(lishID: string, version: object | undefined, lish: ILISH, directory: string, isCopy = false): Promise<DatasetRemoval> {
		const place = await placeOf(directory);
		const release = await claim(place);
		try {
			// A directory the user chose is never removed itself.
			const stored = dataServer.getDatasetRoot(lishID);
			const withRoot = stored?.kind !== 'explicit' || datasetRootPath(stored) !== directory;
			const { isUsed, over } = await registerRemoval(lishID, version, lish, place, withRoot, isCopy);
			return {
				isUsed,
				unread: async () => {
					for (let run; itemVersions.get(lishID) === version && (run = [...activeVerificationRuns].find(one => one.lishID === lishID));) await run.promise;
				},
				end: () => {
					over();
					release();
				},
			};
		} catch (error) {
			release();
			throw error;
		}
	}

	/** Everybody who is being given a place or reads one. */
	function arrivals(): Arrival[] {
		return [...storing, ...[...movingLISHs.values()].filter(({ kind }) => kind === 'pointed'), ...creating];
	}

	/** Whether removing the files of `usage` in `place` may get in the way of an arrival. */
	async function isInWay(arrival: Arrival, usage: DatasetUsage, place: DiskPlace, withRoot: boolean): Promise<boolean> {
		// A creation only reads, so what the item does not list in the same directory is not in its way.
		const isRead = creating.has(arrival);
		const places = await Promise.all(arrival.places.map(path => placeInTime(path)));
		return places.some(path => (isRead ? usage.mayDisturb(path, withRoot) : mayOverlap(path, place)));
	}

	/** Take what a stored item has in `place` into `usage`. `known` is that of {@link placeOf}. */
	async function addStored(usage: DatasetUsage, place: DiskPlace, item: { lishID: string; directory: string }, known: Map<string, DiskPlace>): Promise<void> {
		const root = await placeInTime(item.directory, known);
		const other = mayOverlap(root, place) ? dataServer.get(item.lishID) : null;
		if (other) await usage.add(root, other);
	}

	/**
	 * Tell which files of `lish` in `directory` other items use right now, without waiting for any: whoever is still on
	 * the way there counts as using all of them.
	 */
	async function lookAtUse(lishID: string, version: object | undefined, lish: ILISH, directory: string): Promise<DatasetUse> {
		const place = await placeOf(directory);
		const usage = new DatasetUsage(place, lish);
		for (const arrival of arrivals()) if (await isInWay(arrival, usage, place, true)) return () => true;
		const known = new Map<string, DiskPlace>();
		for (const item of dataServer.getDatasetDirectories()) if (item.lishID !== lishID || itemVersions.get(lishID) !== version) await addStored(usage, place, item, known);
		return usage.isUsed;
	}

	/** Note how the files are now that are left to a running move which puts `manifest` in `root`, when those of `lish` in `place` are removed. */
	async function leaveTo(move: DatasetMove, root: DiskPlace, manifest: ILISH, place: DiskPlace, lish: ILISH): Promise<void> {
		const usage = new DatasetUsage(root, manifest);
		await usage.add(place, lish);
		const files = manifest.files?.filter(({ path }) => usage.isUsed(path));
		if (!files?.length) return;
		const from = pathFrom(root, place);
		const listed = new Map(lish.files?.map(file => [comparable(join(from, file.path)), file]));
		const dataset = await openDataset({ kind: 'explicit', path: root.path });
		try {
			await dataset.prepare({ files }, { reserve: false, writable: false });
			for (const { path } of files) {
				const file = listed.get(comparable(join(root.path, path)));
				const info = await dataset.statFile(path);
				if (file && info) move.left.set(path, { info, file, manifest: lish });
			}
		} finally {
			await dataset.close();
		}
	}

	/** Ask everybody who may use the files, and register the removal in the same step in which nobody is left to ask. */
	async function registerRemoval(lishID: string, version: object | undefined, lish: ILISH, place: DiskPlace, withRoot: boolean, isCopy: boolean): Promise<{ isUsed: DatasetUse; over: () => void }> {
		const usage = new DatasetUsage(place, lish);
		// What was looked at. Every look takes time in which another one can come.
		const awaited = new Set<Arrival>();
		const passed = new Map<string, { directory: string; version: object | undefined }>();
		for (;;) {
			const arrival = arrivals().find(one => !awaited.has(one));
			if (arrival) {
				if (await isInWay(arrival, usage, place, withRoot)) await Promise.allSettled([arrival.ended]);
				awaited.add(arrival);
				continue;
			}
			// Not waited for, as it may itself wait for the place this removal has.
			const written = [...movingLISHs].find(([id, move]) => move.writes && !awaited.has(move) && (id !== lishID || move.version !== version))?.[1];
			if (written) {
				// Its commit, which may come during the wait, takes the manifest from the move.
				const manifest = written.writes!;
				const root = await placeInTime(written.places[0]!);
				await usage.add(root, isCopy ? { ...manifest, files: [], directories: directoriesOf(manifest).map(path => ({ path })) } : manifest);
				// A file that cannot be looked at stays when the move fails.
				if (!isCopy) await leaveTo(written, root, manifest, place, lish).catch(error => console.warn('Files left to a running move could not be looked at:', error));
				awaited.add(written);
				continue;
			}
			const items = dataServer
				.getDatasetDirectories()
				.map(item => ({ ...item, version: itemVersions.get(item.lishID) }))
				.filter(item => item.lishID !== lishID || item.version !== version);
			const unknown = items.filter(item => passed.get(item.lishID)?.directory !== item.directory || passed.get(item.lishID)?.version !== item.version);
			if (unknown.length === 0) return { isUsed: usage.isUsed, over: take(removals, place) };
			const known = new Map<string, DiskPlace>();
			for (const item of unknown) {
				await addStored(usage, place, item, known);
				passed.set(item.lishID, item);
			}
		}
	}

	/** Remove the files of an item but those another one uses, which `lishs:delete:kept` then tells of, and run `forget`. */
	async function removeData(lishID: string, forget: () => void): Promise<void> {
		for (let removed = false; !removed;) {
			const lish = dataServer.get(lishID);
			if (!lish?.directory) return forget();
			const root = storedRoot(lish);
			// Before the place is claimed, which a move does while it holds its files.
			const releaseFiles = await holdDatasetFiles(lish, root);
			try {
				const { isUsed, end } = await startRemoval(lishID, itemVersions.get(lishID), lish, datasetRootPath(root));
				try {
					// A move of the item that was past its last check has taken the data elsewhere meanwhile.
					if (dataServer.getDirectory(lishID) !== lish.directory) continue;
					if (await deleteDatasetData(lish, root, isUsed)) broadcast('lishs:delete:kept', { lishID });
					forget();
					removed = true;
				} finally {
					end();
				}
			} finally {
				releaseFiles();
			}
		}
	}

	/** Register a move of the item stored now to `destination`, until its `end` is called. */
	function startMove(lishID: string, kind: DatasetMove['kind'], destination: string): { waitFor: (other: Promise<void>) => Promise<void>; isCurrent: () => boolean; isWanted: () => boolean; startWriting: (lish: ILISH) => Promise<() => void>; committed: () => void; findUsed: (lish: ILISH, directory: string, isCopy?: boolean) => Promise<DatasetRemoval>; look: (lish: ILISH, directory: string) => Promise<DatasetUse>; endUnwanted: (report: () => void) => void; release: (looked?: Promise<unknown>) => void; end: () => void } {
		const version = itemVersions.get(lishID);
		const { promise, resolve: ended } = Promise.withResolvers<void>();
		const { promise: released, resolve: release } = Promise.withResolvers<void>();
		const { promise: stopped, resolve: stopWaiting } = Promise.withResolvers<void>();
		const move: DatasetMove = { kind, version, places: [destination], ended: promise, released, arrived: new Set(), left: new Map(), stopWaiting };
		let endClaim = (): void => {};
		let endWriting = (): void => {};
		movingLISHs.set(lishID, move);
		/** Wait for a place, but no longer than until the data are being deleted, as the deletion waits for the move. */
		const unlessUnwanted = async (taking: Promise<() => void>): Promise<() => void> => {
			await Promise.race([taking, stopped]);
			if (!move.unwanted) return taking;
			taking.then(giveBack => giveBack()).catch(() => {});
			throw new CodedError(ErrorCodes.INTERNAL_ERROR, 'Dataset was deleted while its move was in progress');
		};
		return {
			waitFor: other => Promise.race([other, stopped]),
			// Asked with every progress report, so without reading the manifest.
			isCurrent: () => itemVersions.get(lishID) === version && dataServer.getDirectory(lishID) !== undefined,
			isWanted: () => !move.unwanted,
			startWriting: async lish => {
				// Until the destination is made, a deletion there must neither begin nor spare files for a move that may be refused.
				const place = await placeOf(destination);
				endClaim = await unlessUnwanted(claim(place));
				endWriting = await unlessUnwanted(startWritingTo(place));
				return () => {
					move.writes = lish;
					endClaim();
				};
			},
			committed: () => {
				delete move.writes;
				endWriting();
			},
			findUsed: async (lish, directory, isCopy) => {
				// A move that failed goes on to its copy; what waited for its last claim may be what it now waits for.
				endClaim();
				const removal = await startRemoval(lishID, version, lish, directory, isCopy);
				endClaim = removal.end;
				return { ...removal, left: move.left };
			},
			look: (lish, directory) => lookAtUse(lishID, version, lish, directory),
			endUnwanted: report => void (move.reportEnd = report),
			release: looked => {
				release();
				if (looked) move.released = looked;
			},
			end: () => {
				movingLISHs.delete(lishID);
				endClaim();
				endWriting();
				release();
				ended();
				// The item that moved is verified by whoever moved it; another one with its ID came meanwhile.
				if (itemVersions.get(lishID) === version) move.arrived.delete(lishID);
				const failed = (error: unknown): void => console.error('[Verify] items added during a move:', error);
				// Its commit takes the manifest from it.
				(move.writes ? verifySharing(lishID, version, move.writes, destination) : verifyArrived(move, destination)).catch(failed);
				if (move.owesCheck && itemVersions.get(lishID) === version && dataServer.getDirectory(lishID) !== undefined) verifyIncomplete(lishID).catch(failed);
			},
		};
	}
	const moveRecoveryTokens = new Map<string, object>();

	function enqueueVerification(lishID: string): void {
		if (currentVerification?.lishID === lishID) return;
		if (verificationQueue.includes(lishID)) return;
		if (dataDeletions.has(lishID)) markTaken(lishID);
		else setBusy(lishID, 'verifying');
		dataServer.setVerifyPending(lishID, true);
		verificationQueue.push(lishID);
		broadcast('lishs:verify', { lishID, filePath: '', verifiedChunks: 0, queued: true });
		processVerificationQueue();
	}

	function processVerificationQueue(): void {
		if (mutationAdmission.isClosed || stoppingAllVerifications || currentVerification) return;
		// Windows removes no file that a verification has open.
		const next = verificationQueue.findIndex(queued => !dataDeletions.has(queued));
		if (next < 0) return;
		const lishID = verificationQueue.splice(next, 1)[0]!;
		const ac = new AbortController();
		const run: VerificationRun = { lishID, ac, promise: Promise.resolve() };
		currentVerification = run;
		setBusy(lishID, 'verifying');
		broadcast('lishs:verify', { lishID, filePath: '', verifiedChunks: 0, started: true });
		let unsafe = false;
		let failed = false;
		// What the sink holds leaves when the run ends, before the "done" an interrupted run is closed with below.
		run.promise = withProgress(verifyProgress(), progress => runVerification(dataServer, lishID, progress, ac.signal))
			.catch(async error => {
				if (currentVerification !== run || ac.signal.aborted) return;
				console.error(`[Verify] ${lishID.slice(0, 8)} failed:`, error);
				// An unsafe path is final; any other failure (permissions, disk) may be gone by the next start.
				if (!(error instanceof CodedError && error.code === ErrorCodes.LISH_UNSAFE_PATH)) {
					failed = true;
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
					if (!ac.signal.aborted && !failed && !verificationQueue.includes(lishID)) dataServer.setVerifyPending(lishID, false);
					if (!verificationQueue.includes(lishID)) {
						clearBusy(lishID);
						if (ac.signal.aborted) broadcast('lishs:verify', { lishID, filePath: '', verifiedChunks: 0, done: true });
					}
					currentVerification = null;
				}
				// Resume download if enabled — no-op if download not enabled or LISH deleted.
				if (isOwner && !unsafe && !failed && !ac.signal.aborted && !mutationAdmission.isClosed) restartDownloadIfEnabled(lishID);
				if (!mutationAdmission.isClosed) processVerificationQueue();
			});
		activeVerificationRuns.add(run);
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
		for (const lishID of dataServer.getVerifyPendingLishs()) {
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
		markTaken(p.lishID);
		// Remove from queue if pending
		const qIDx = verificationQueue.indexOf(p.lishID);
		if (qIDx >= 0) {
			verificationQueue.splice(qIDx, 1);
			broadcast('lishs:verify', { lishID: p.lishID, filePath: '', verifiedChunks: 0, done: true });
		}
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
		for (const lishID of dataDeletions.keys()) markTaken(lishID);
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
		return stopVerifyAll();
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

	/** An item whose data are being deleted is busy with that when it is not with anything else. */
	function markTaken(lishID: string): void {
		if (dataDeletions.has(lishID) && !getBusyReason(lishID)) setBusy(lishID, 'deleting');
	}

	async function stopDatasetWork(lishID: string): Promise<void> {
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
		// The deletion follows its item to where a move takes the data, so it would delete those the item is given now.
		if (dataDeletions.has(p.lishID)) throw new CodedError(ErrorCodes.LISH_ALREADY_EXISTS, 'A deletion of the data is already running');
		const base = resolve(Utils.expandHome(p.newDirectory));
		const root: DatasetRoot = p.createSubdirectory === false ? { kind: 'explicit', path: base } : { kind: 'derived', base, component: datasetRootName(lish) };
		const newDir = datasetRootPath(root);
		const recoveryToken = {};
		let wasDownloading = false;
		let wasUploading = false;
		let wasVerifying = false;
		let stopped = false;
		let committed = false;
		let recover = false;
		let verifyMovedData = false;
		moveRecoveryTokens.set(p.lishID, recoveryToken);
		const currentMove = startMove(p.lishID, p.moveData && lish.directory ? 'requested' : 'pointed', newDir);
		const assertOwner = (): void => {
			if (replacing.has(p.lishID) || moveRecoveryTokens.get(p.lishID) !== recoveryToken || dataServer.get(p.lishID)?.directory !== lish.directory) throw new CodedError(ErrorCodes.INTERNAL_ERROR, 'Dataset changed while its move was in progress');
		};
		try {
			if (!p.moveData || !lish.directory) await untilRemoved(newDir);
			// The files another move still writes there have their size only at its end.
			else await currentMove.waitFor(untilWritten(lish.directory));
			// Another item with this ID may have come meanwhile, and its work is not to be stopped.
			assertOwner();
			// Only now: the wait may be long, and the user may start any of these during it.
			wasDownloading = getDownloadEnabledLishs().has(p.lishID);
			wasUploading = getEnabledUploads().has(p.lishID);
			wasVerifying = currentVerification?.lishID === p.lishID || verificationQueue.includes(p.lishID);
			await stopDatasetWork(p.lishID);
			stopped = true;
			assertOwner();
			setBusy(p.lishID, 'moving');
			broadcast('lishs:move:status', { lishID: p.lishID, moving: true });
			const commit = (): void => {
				assertOwner();
				dataServer.relocateDataset(p.lishID, root);
				currentMove.committed();
				committed = true;
			};
			if (p.moveData && lish.directory) {
				const result = await withChunkFilesClosed(p.lishID, () =>
					withProgress(moveProgress(p.lishID, currentMove.isCurrent), progress =>
						moveDatasetData(
							lish,
							storedRoot(lish),
							root,
							commit,
							progress,
							'source',
							assertOwner,
							(directory, isCopy) => currentMove.findUsed(lish, directory, isCopy),
							currentMove.isWanted,
							() => currentMove.startWriting(lish),
							currentMove.release,
							directory => currentMove.look(lish, directory)
						)
					)
				);
				if (currentMove.isCurrent()) reportMoveCleanup(p.lishID, newDir, result);
			} else {
				const target = await openDataset(root, true);
				try {
					await target.prepare(lish, { reserve: false, writable: true });
				} finally {
					await target.close();
				}
				commit();
			}
			// Deleted while the old copy was removed, and maybe added again: what is there now did not move.
			if (currentMove.isCurrent()) broadcast('lishs:move', { lishID: p.lishID, directory: newDir });
			tellMoves(p.lishID);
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
			currentMove.end();
			if (getBusyReason(p.lishID) === 'moving') clearBusy(p.lishID);
			// Also when a verification asked for meanwhile has made the item busy with that.
			if (currentMove.isCurrent()) broadcast('lishs:move:status', { lishID: p.lishID, moving: false });
			if (recover && !mutationAdmission.isClosed && moveRecoveryTokens.get(p.lishID) === recoveryToken) enqueueVerification(p.lishID);
			verifyMovedData = committed && !mutationAdmission.isClosed && moveRecoveryTokens.get(p.lishID) === recoveryToken;
			if (moveRecoveryTokens.get(p.lishID) === recoveryToken) moveRecoveryTokens.delete(p.lishID);
		}
		// Afresh: one asked for during the move reads where the data were.
		if (verifyMovedData) await verifyAdmitted({ lishID: p.lishID });
		return { success: true };
	}

	async function finalizeDownload(lishID: string): Promise<SuccessResponse> {
		return runMutation(() => finalizeDownloadAdmitted(lishID));
	}

	async function finalizeDownloadAdmitted(lishID: string): Promise<SuccessResponse> {
		const directory = dataServer.getDirectory(lishID);
		const version = itemVersions.get(lishID);
		// An item that replaced the downloaded one brings a download of its own.
		const isDownloaded = (): boolean => itemVersions.get(lishID) === version && dataServer.getDirectory(lishID) === directory;
		const waiting: { lishID: string; version: object | undefined; unwanted?: boolean } = { lishID, version };
		for (;;) {
			const runs = importsRunning.get(lishID);
			const move = movingLISHs.get(lishID);
			// The move of an item, or of data, deleted since is still on its way out; it may hold the very same directories.
			const waitsFor = runs ? Promise.allSettled([...runs]) : move && (move.version !== version || move.unwanted) ? move.ended : dataDeletions.get(lishID);
			if (!waitsFor) break;
			waitingMoves.add(waiting);
			await waitsFor;
		}
		const lish = dataServer.get(lishID);
		const isWanted = isDownloaded() && !waiting.unwanted;
		// A list read meanwhile showed the item as moving; it does not move when it was replaced or deleted, or has nowhere to move to.
		if (waitingMoves.delete(waiting) && !(isWanted && lish?.finalDirectory) && !movingNow().includes(lishID)) broadcast('lishs:move:status', { lishID, moving: false });
		if (!lish) throw new CodedError(ErrorCodes.LISH_NOT_FOUND, lishID);
		if (!isWanted) return { success: false };
		if (!lish.finalDirectory || !lish.directory) return { success: true };
		if (movingLISHs.has(lishID)) return { success: false };
		const targetRoot = storedRoot(lish, true);
		const finalDir = datasetRootPath(targetRoot);
		const currentMove = startMove(lishID, 'final', finalDir);
		const recoveryToken = {};
		let verifyMovedData = false;
		setBusy(lishID, 'moving');
		broadcast('lishs:move:status', { lishID, moving: true });
		try {
			const result = await withChunkFilesClosed(lishID, () =>
				withProgress(moveProgress(lishID, currentMove.isCurrent), progress =>
					moveDatasetData(
						lish,
						storedRoot(lish),
						targetRoot,
						() => {
							dataServer.relocateDataset(lishID, targetRoot, true);
							currentMove.committed();
							// One asked for during the move reads where the data were.
							if (dataServer.isVerifyPending(lishID)) moveRecoveryTokens.set(lishID, recoveryToken);
						},
						progress,
						'manifest',
						() => {
							if (!isDownloaded() || !currentMove.isWanted()) throw new CodedError(ErrorCodes.INTERNAL_ERROR, 'Dataset changed while its move was in progress');
						},
						(place, isCopy) => currentMove.findUsed(lish, place, isCopy),
						currentMove.isWanted,
						() => currentMove.startWriting(lish),
						currentMove.release,
						place => currentMove.look(lish, place)
					)
				)
			);
			if (!currentMove.isCurrent()) return { success: false };
			reportMoveCleanup(lishID, finalDir, result);
			broadcast('lishs:move', { lishID, directory: finalDir });
			broadcast('lishs:finalize', { lishID, directory: finalDir });
		} catch (error) {
			const code = error instanceof CodedError ? error.code : (error as NodeJS.ErrnoException).code === 'EEXIST' ? ErrorCodes.LISH_ALREADY_EXISTS : ErrorCodes.IO_NOT_FOUND;
			const detail = error instanceof CodedError ? error.detail : (error as Error).message;
			const report = (): void => {
				if (!isDownloaded()) return;
				dataServer.setError(lishID, code, detail);
				broadcast('lishs:finalize:error', { lishID, error: code, errorDetail: detail });
			};
			if (isDownloaded() && currentMove.isWanted()) report();
			else if (isDownloaded()) currentMove.endUnwanted(report);
			else console.warn(`[Move] ${lishID.slice(0, 8)}: the item was replaced or deleted during its final move (${code}); its data stay in ${lish.directory}`);
			return { success: false };
		} finally {
			currentMove.end();
			// An item added meanwhile may be busy with work of its own.
			if (getBusyReason(lishID) === 'moving') clearBusy(lishID);
			if (currentMove.isCurrent()) broadcast('lishs:move:status', { lishID, moving: false });
			if (moveRecoveryTokens.get(lishID) === recoveryToken) {
				verifyMovedData = !mutationAdmission.isClosed;
				moveRecoveryTokens.delete(lishID);
			}
		}
		if (verifyMovedData) await verifyAdmitted({ lishID });
		return { success: true };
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
		processVerificationQueue();
	}

	return { list, get, exportToFile, exportAllToFile, backup, create, delete: del, importFromFile, importFromJSON, importFromURL, answerUnverified, parseFromFile, parseFromJSON, parseFromURL, inspectFile, inspectFileChecksums, verify, verifyAll, stopVerify, stopVerifyAll, cancelVerifyAll, stopCreate, stopAllCreates, move, startVerification, resumePendingVerifications, finalizeDownload, finalizeDownloadAdmitted, importManifest, importManifestAdmitted, pauseMutations, pauseForNetworkRestart, resumeMutations, runMutation };
}
