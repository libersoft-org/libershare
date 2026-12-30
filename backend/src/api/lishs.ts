import { type DataServer } from '../lish/data-server.ts';
import { type ILISH, type IStoredLISH, type ILISHFileInspection, type ILISHFileInspectionResult, type LISHid, type ILISHDetail, type ILISHListResult, type SuccessResponse, type CreateLISHResponse, type ImportLISHResponse, type LISHSortField, type SortOrder, type CompressionAlgorithm, DEFAULT_ALGO, compressedFilePath, compressionExtension, detectCompression, validateLISHStructure, checkManifestVersion, isSignedLISH, isVerifiedLISH, formatSizeOverLimit, CodedError, ErrorCodes, productName, type LISHChecks } from '@shared';
import { datasetRootName, datasetRootPath, conservativeDatasetRoot } from '../lish/dataset-root.ts';
import { createLISH, exportLISHToFile, importLISHFromFile, parseLISHFromJSON, readLISHFile, runVerification, summarizeManifest, validateImportedLISH, type VerifyFileProgress } from '../lish/lish.ts';
import { DEFAULT_CHUNK_SIZE, isMetadataOnly } from '@shared';
import { Utils } from '../utils.ts';
import { exportToJSONFile, wholePathOf, withExportedFile, writePlaceOf } from './exported-file.ts';
import { type Settings, DEFAULT_MAX_CHUNK_SIZE } from '../settings.ts';
import { setBusy, clearBusy, getBusyReason } from './busy.ts';
import { getEnabledUploads, removeUploadState, enableUpload, disableUpload } from '../protocol/lish-protocol.ts';
import { disableReplacedDownload, getDownloadEnabledLishs, getNetworkSuspendedLishs, holdDownloadStarts, destroyActiveDownloader, removeDownloadState, rememberDownloadState, restartDownloadIfEnabled, isDownloadRunning, holdDownload, markDownloadEnabled, stopRecoveryForLISH, giveUpDownloadRecovery, forceDisableDownload } from './transfer.ts';
import { readdir, readFile, rm, stat, access, writeFile } from 'fs/promises';
import { basename, join, dirname, resolve } from 'path';
import { openDataset, createDataset, validateDatasetNamespace, type DatasetRoot } from '../lish/safe-dataset-files.ts';
import { describePublisher } from '../db/lishs.ts';
import { deleteDatasetData, moveDatasetData, type DatasetMoveProgress, type DatasetMoveResult } from '../lish/dataset-transfer.ts';
import { ManifestAdmission, type ExpectedPublisher } from '../lish/manifest-admission.ts';
import { withLISHOwnership } from '../lish/lish-ownership.ts';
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
	/** Re-queue the verifications a stop or crash interrupted; called at startup, and once maintenance ends. */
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
		const waitingForNetwork = getNetworkSuspendedLishs();
		const waiting = new Set(waitingForNetwork);
		return {
			items: dataServer.listSummaries(p?.sortBy, p?.sortOrder),
			verifying: currentVerification?.lishID ?? null,
			pendingVerification: [...verificationQueue],
			moving: [...movingLISHs],
			uploadEnabled: [...getEnabledUploads()],
			downloadEnabled: [...getDownloadEnabledLishs()].filter(lishID => !waiting.has(lishID)),
			waitingForNetwork,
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
		await exportToJSONFile(exportData, p);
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
		await exportToJSONFile(exportData, p);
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

	/** What tells one written version of a file from the next; nothing for a file that is not there. */
	async function fileVersion(path: string): Promise<string | undefined> {
		const info = await stat(path, { bigint: true }).catch(() => undefined);
		return info?.isFile() ? `${info.ino} ${info.size} ${info.mtimeNs}` : undefined;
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
		const compressionAlgorithm = p.compressionAlgorithm ?? detectCompression(p.lishFile ?? '') ?? 'gzip';
		// Windows writes to a hidden part of the file named before the colon, and leaves that file empty.
		if (process.platform === 'win32' && basename(p.lishFile ?? '').includes(':')) throw new CodedError(ErrorCodes.FS_INVALID, p.lishFile);
		// TODO: check that dataPath is not already in datasets.
		const typedPath = Utils.expandHome(p.dataPath);
		// Check that the path exists and is not an empty directory
		const dataPathStat = await stat(typedPath);
		// A stop arriving during that stat used to be noticed only further down, after this
		// function had read the directory anyway — a pointless pass over a large or slow one
		// that the factory reset, waiting for the mutation gate to drain, waited for.
		if (ac.signal.aborted) throw new CodedError(ErrorCodes.LISH_CREATE_CANCELLED);
		// Whole, so that what is read here is also what is stored, wherever the backend starts next.
		const dataPath = await wholePathOf(typedPath);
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
		}
		const refuseStopped = (): void => {
			if (ac.signal.aborted) throw new CodedError(ErrorCodes.LISH_CREATE_CANCELLED);
		};
		refuseStopped();
		// 2. Export to .lish(.gz) file if requested
		let resultLISHFile: string | undefined;
		// 3. Save to data-server if requested (required for both sharing and downloading)
		let kept = false;
		const store = async (): Promise<void> => {
			if (!addToSharing && !addToDownloading) return;
			lish.directory = dataPathStat.isFile() ? dirname(dataPath) : dataPath;
			const stored = lish;
			await withLISHOwnership(stored.id, () => addLISH(stored, { root: { kind: 'explicit', path: stored.directory! }, enableSharing: addToSharing, enableDownloading: addToDownloading, requireNew: true, signal: ac.signal, onStored: () => (kept = true) }));
		};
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
			if (compress) lishFilePath = compressedFilePath(lishFilePath, compressionAlgorithm);
			// Held until the LISH is stored or given up: a second creation of the same file would take this one's for what was there before.
			const write = async (): Promise<void> => {
				// Everything but the write itself goes by this place: the typed path may lead elsewhere once its folders are made.
				const place = await writePlaceOf(lishFilePath);
				// Only of a file that is not there is there nothing to give back; what is behind any other failure is not to be written over.
				const info = await stat(place).catch(error => {
					if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
				});
				const old = await fileVersion(place);
				// One that cannot be read, or is too large for that, is written over all the same and stays as written.
				const before = info?.isFile() ? await readFile(place).catch(() => undefined) : undefined;
				let began = false;
				let written: string | undefined;
				try {
					await exportLISHToFile(lish, lishFilePath, minifyJSON, compress, compressionAlgorithm, () => {
						refuseStopped();
						began = true;
					});
					written = await fileVersion(place);
					refuseStopped();
					await store();
				} catch (error) {
					// Without its LISH the creation leaves no file, also when another client has added the LISH from it meanwhile. One written over gets back what it had; a device has nothing to take back.
					const now = await fileVersion(place);
					const ours = began && (!info || before) && !kept && (written === undefined ? now !== old : now === written);
					const takeBack = (): Promise<void> => (before ? writeFile(place, before) : rm(place, { force: true }));
					if (ours) await takeBack().catch(failure => failure.code === 'ENOENT' || console.error(`Could not take back ${lishFilePath}:`, failure));
					throw error;
				}
			};
			await withExportedFile(lishFilePath, write, ac.signal);
			resultLISHFile = lishFilePath;
		} else await store();
		return { lishID: lish.id, lishFile: resultLISHFile, ...(lish.publisher ? { publisher: lish.publisher } : {}) };
	}

	async function del(p: { lishID: string; deleteLISH: boolean; deleteData: boolean }): Promise<boolean> {
		return runMutation(() => deleteAdmitted(p));
	}

	async function deleteAdmitted(p: { lishID: string; deleteLISH: boolean; deleteData: boolean }): Promise<boolean> {
		assert(p, ['lishID']);
		return withLISHOwnership(p.lishID, () => deleteOwned(p));
	}

	async function deleteStopped(p: { lishID: string; deleteLISH: boolean; deleteData: boolean }): Promise<boolean> {
		const lish = dataServer.get(p.lishID);
		if (!lish) return false;
		if (p.deleteLISH || p.deleteData) moveRecoveryTokens.delete(p.lishID);
		if (p.deleteLISH) {
			// Full deletion — stop transfers, stop verification, clean up, delete DB row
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
			// Transition directly from 'deleting' to 'verifying' — no busy gap
			setBusy(p.lishID, 'verifying');
			enqueueVerification(p.lishID);
		}
		return true;
	}

	/** Delete a LISH or its data. One that stays because that failed is verified, as some of the data may be gone, and goes on with what was stopped for it. */
	async function deleteOwned(p: { lishID: string; deleteLISH: boolean; deleteData: boolean }): Promise<boolean> {
		const restoreDownload = rememberDownloadState(p.lishID);
		const resumeRecovery = p.deleteLISH ? stopRecoveryForLISH(p.lishID) : undefined;
		const allowStarts = holdDownloadStarts(p.lishID);
		try {
			return await deleteStopped(p);
		} catch (error) {
			allowStarts();
			if (p.deleteData && dataServer.get(p.lishID)) {
				restoreDownload();
				if (dataServer.getUploadEnabledLishs().has(p.lishID)) enableUpload(p.lishID);
				resumeRecovery?.();
				verifyAgain(p.lishID);
				// Not before: a doubt without a pending verification is how a stopped one is stored.
				dataServer.setVerifyUnsettled(p.lishID);
			}
			throw error;
		} finally {
			allowStarts();
		}
	}

	/** What puts back the download of an item that is being replaced, until the new one is added. */
	const replacedDownloads = new Map<string, () => void>();

	/**
	 * Single entry point for adding any LISH (locally created, imported from .lish/JSON/URL,
	 * or received as a manifest from a peer) into the data-server. Validates structure, persists,
	 * broadcasts, applies sharing/downloading flags, and starts verification.
	 * Caller must have already resolved `lish.directory` (and optionally `lish.finalDirectory`).
	 */
	async function addLISH(lish: IStoredLISH, opts: { root: DatasetRoot; finalRoot?: DatasetRoot; enableSharing?: boolean | undefined; enableDownloading?: boolean | undefined; requireNew?: boolean; checks?: LISHChecks; signal?: AbortSignal; onStored?: () => void }): Promise<void> {
		const restoreDownload = replacedDownloads.get(lish.id);
		replacedDownloads.delete(lish.id);
		const maxChunkSize: number = settings.get('network.maxChunkSize') ?? DEFAULT_MAX_CHUNK_SIZE;
		validateLISHStructure(lish, maxChunkSize);
		const dataset = await openDataset(opts.root);
		try {
			await dataset.prepare(lish, { reserve: false, writable: !!opts.enableDownloading });
		} catch (error) {
			// The item that was to be replaced stays, and goes on with what was stopped for the new one.
			if (opts.requireNew === false) {
				restoreDownload?.();
				verifyAgain(lish.id);
			}
			throw error;
		} finally {
			await dataset.close();
		}
		// The last moment a stop is still told as one: from here on the LISH is stored and shared.
		if (opts.signal?.aborted) throw new CodedError(ErrorCodes.LISH_CREATE_CANCELLED);
		dataServer.addDataset(lish, opts.root, opts.finalRoot, { requireNew: opts.requireNew ?? false, ...(opts.checks ? { checks: opts.checks } : {}) });
		moveRecoveryTokens.delete(lish.id);
		opts.onStored?.();
		stopRecoveryForLISH(lish.id);
		dataServer.setUploadEnabled(lish.id, false);
		dataServer.setDownloadEnabled(lish.id, false);
		removeUploadState(lish.id);
		await disableReplacedDownload(lish.id);
		console.log(`✓ LISH added: ${lish.id}${lish.finalDirectory ? ` (temp: ${lish.directory} → final: ${lish.finalDirectory})` : ''}`);
		broadcast('lishs:add', dataServer.getDetail(lish.id));
		// Set enabled flags BEFORE verification — verify sets busy which blocks triggerEnableDownload.
		// After verify completes, restartDownloadIfEnabled picks up the enabled flag automatically.
		if (opts.enableSharing) enableUpload(lish.id);
		if (opts.enableDownloading) {
			markDownloadEnabled(lish.id);
			broadcast('transfer.download:enabled', { lishID: lish.id });
			// The download waits for the verification, so one stopped before it began has to leave the reason why nothing goes on.
			dataServer.setVerifyUnsettled(lish.id);
		} else {
			// What an item of this ID that is gone or replaced now left behind says nothing of this one.
			dataServer.clearError(lish.id);
			dataServer.setVerifyPending(lish.id, false);
		}
		enqueueVerification(lish.id);
	}

	/** @param owned whether the caller owns the ID already, see {@link withLISHOwnership}. */
	async function importCommon(lish: ILISH, downloadPath: string, opts: ImportManifestOptions = {}, owned = false): Promise<ImportLISHResponse> {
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
		const store = (checks: LISHChecks): Promise<ImportLISHResponse> => importOwned(lish, checks, downloadPath, overwrite, opts.enableSharing, opts.enableDownloading);
		return admission.admit(lish, opts.acceptUnverified === true, checks => (owned ? store(checks) : withLISHOwnership(lish.id, () => store(checks))), refuseStored);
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
			replacedDownloads.set(lish.id, rememberDownloadState(lish.id));
			await stopDatasetWork(lish.id);
		}
		await addLISH(storedLISH, { root, ...(enableDownloading ? { finalRoot } : {}), enableSharing, enableDownloading, requireNew: !existing, checks });
		return { lishID: lish.id, directory };
	}

	/** Import every manifest of one request, in order. */
	function importEach(lishs: ILISH[], p: ImportParams): Promise<ImportLISHResponse> {
		// What waits for the answer must not keep `p`, which for an import from JSON carries the whole
		// text next to the manifests parsed from it. It gets a function without `p` in its scope: a
		// closure can keep a variable it does not name.
		return importAdmitted(lishs, p.downloadPath, importOptions(p));
	}

	async function importAdmitted(lishs: ILISH[], downloadPath: string, opts: ImportManifestOptions): Promise<ImportLISHResponse> {
		// Several are owned together: another import could otherwise store a later one after the check below.
		const importAll = (each: ImportManifestOptions): Promise<ImportLISHResponse> =>
			lishs.length > 1
				? withLISHOwnership(
						lishs.map(({ id }) => id),
						() => importInTurn(each)
					)
				: importInTurn(each);
		const importInTurn = async (each: ImportManifestOptions): Promise<ImportLISHResponse> => {
			// One of several that would be refused later is found now, before the others are added.
			if (lishs.length > 1 && !each.overwrite) {
				const taken = lishs.find((lish, index) => dataServer.getNamedPublisher(lish.id) !== undefined || lishs.findIndex(other => other.id === lish.id) !== index);
				if (taken) throw new CodedError(ErrorCodes.LISH_ALREADY_EXISTS, taken.id);
			}
			let lastResponse!: ImportLISHResponse;
			const lishIDs = new Set<string>();
			for (const lish of lishs) {
				try {
					lastResponse = await importCommon(lish, downloadPath, each, lishs.length > 1);
				} catch (error) {
					// The ones before it stay added, and nobody else says so.
					if (lishIDs.size === 0) throw error;
					const code = error instanceof CodedError ? error.code : ErrorCodes.INTERNAL_ERROR;
					const reason = error instanceof CodedError ? error.detail : (error as Error).message;
					throw new CodedError(code, `${reason ?? lish.id}; added before it: ${[...lishIDs].join(', ')}`);
				}
				lishIDs.add(lish.id);
			}
			return lastResponse && { ...lastResponse, lishIDs: [...lishIDs] };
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

	/** {@link answerUnverified} with the LISH it added named as the other imports name theirs. */
	async function answerUnverifiedWithIDs(p: { token: string; accept: boolean }): Promise<ImportLISHResponse | null> {
		const added = await answerUnverified(p);
		return added && { lishIDs: [added.lishID], ...added };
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

	function enqueueVerification(lishID: string): void {
		if (currentVerification?.lishID === lishID) return;
		if (verificationQueue.includes(lishID)) return;
		setBusy(lishID, 'verifying');
		dataServer.setVerifyPending(lishID, true);
		dataServer.clearError(lishID, ErrorCodes.LISH_VERIFY_FAILED);
		verificationQueue.push(lishID);
		broadcast('lishs:verify', { lishID, filePath: '', verifiedChunks: 0, queued: true });
		processVerificationQueue();
	}

	/** What the report of a check that did not end well says of a LISH whose download is off: whoever follows downloads has nothing to do with it. */
	function markOfNoDownload(lishID: string): { downloadWasOff?: true } {
		return getDownloadEnabledLishs().has(lishID) || isDownloadRunning(lishID) || getNetworkSuspendedLishs().includes(lishID) ? {} : { downloadWasOff: true };
	}

	/** Have a LISH verified after work on its data that failed. A verification the user stopped waits for the user. */
	function verifyAgain(lishID: string): void {
		if (!dataServer.isVerifyStopped(lishID)) enqueueVerification(lishID);
	}

	function processVerificationQueue(): void {
		if (mutationAdmission.isClosed || stoppingAllVerifications || currentVerification || verificationQueue.length === 0) return;
		const lishID = verificationQueue.shift()!;
		const ac = new AbortController();
		const run: VerificationRun = { lishID, ac, promise: Promise.resolve() };
		currentVerification = run;
		dataServer.setVerifyUnsettled(lishID);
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
					// What is stored about the chunks is from before, and says nothing of the data as they are now.
					const reason = error instanceof Error ? error.message : String(error);
					const detail = error?.path ? `${error.path}: ${reason}` : reason;
					const mark = markOfNoDownload(lishID);
					holdDownload(lishID);
					dataServer.setError(lishID, ErrorCodes.LISH_VERIFY_FAILED, detail);
					broadcast('transfer.download:error', { lishID, error: ErrorCodes.LISH_VERIFY_FAILED, errorDetail: detail, ...mark });
					giveUpDownloadRecovery(lishID);
				} else {
					unsafe = true;
					const mark = markOfNoDownload(lishID);
					const detail = Utils.failureDetail(error);
					dataServer.setError(lishID, error.code, detail);
					stopRecoveryForLISH(lishID);
					disableUpload(lishID);
					dataServer.setUploadEnabled(lishID, false);
					dataServer.setDownloadEnabled(lishID, false);
					broadcast('transfer.download:error', { lishID, error: error.code, errorDetail: detail, ...mark });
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
						if (ac.signal.aborted) broadcast('lishs:verify', { lishID, filePath: '', verifiedChunks: 0, done: true, stopped: true });
					}
					currentVerification = null;
				}
				// A move goes on, and its end starts the download or has the data verified again.
				if (isOwner && movingLISHs.has(lishID)) markTaken(lishID);
				// Resume download if enabled — no-op if download not enabled or LISH deleted.
				else if (isOwner && !unsafe && !failed && !ac.signal.aborted && !mutationAdmission.isClosed) restartDownloadIfEnabled(lishID);
				if (!mutationAdmission.isClosed) processVerificationQueue();
			});
		activeVerificationRuns.add(run);
	}

	function hasVerification(lishID: string): boolean {
		return currentVerification?.lishID === lishID || verificationQueue.includes(lishID);
	}

	/** Verify a LISH from the beginning, also when a verification runs: that one may be past what changed since. */
	function restartVerification(lishID: string): void {
		if (currentVerification?.lishID === lishID) {
			currentVerification.ac.abort();
			currentVerification = null;
		}
		const queued = verificationQueue.indexOf(lishID);
		if (queued >= 0) verificationQueue.splice(queued, 1);
		enqueueVerification(lishID);
	}

	/** A verification asked for during a move reads the data where they were, and would soon miss them: begin it again where they are now. */
	function followMovedData(lishID: string): void {
		if (!mutationAdmission.isClosed && dataServer.isVerifyPending(lishID) && !dataServer.isVerifyStopped(lishID)) restartVerification(lishID);
	}

	/** Verify a LISH before its download goes on. What is stored about its chunks is not to be relied on until that ends, also when it is stopped before it began. */
	function startVerification(lishID: string): void {
		const leave = mutationAdmission.tryEnter();
		if (!leave) return;
		try {
			dataServer.setVerifyUnsettled(lishID);
			restartVerification(lishID);
		} finally {
			leave();
		}
	}

	function resumePendingVerifications(): void {
		for (const lishID of dataServer.getVerifyPendingLishs()) {
			if (getBusyReason(lishID) === 'verifying') continue;
			console.log(`[Verify] ${lishID.slice(0, 8)}: resuming verification interrupted before restart`);
			enqueueVerification(lishID);
		}
	}

	async function verify(p: { lishID: string }): Promise<SuccessResponse> {
		return runMutation(() => verifyAdmitted(p));
	}

	async function verifyAdmitted(p: { lishID: string }): Promise<SuccessResponse> {
		assert(p, ['lishID']);
		broadcast('lishs:verify', { lishID: p.lishID, filePath: '', verifiedChunks: 0, started: true });
		restartVerification(p.lishID);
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

	/**
	 * Let go of a verification the user stops, so that the next start does not resume it. One that began, or
	 * that a download asked for, leaves an error: nobody knows whether the data are right. Any other leaves the
	 * LISH as it was. A download that runs meanwhile just goes on.
	 */
	function forgetVerification(lishID: string): void {
		// One that failed or was stopped before is over, and stays owed. A move about to begin has ended one that ran.
		if ((!getBusyReason(lishID) && !movingLISHs.has(lishID)) || !dataServer.isVerifyPending(lishID) || dataServer.isVerifyStopped(lishID)) return;
		if (isDownloadRunning(lishID) || !dataServer.isVerifyUnsettled(lishID)) return dataServer.setVerifyPending(lishID, false);
		dataServer.setVerifyStopped(lishID);
		broadcast('transfer.download:error', { lishID, error: ErrorCodes.LISH_VERIFY_STOPPED, ...markOfNoDownload(lishID) });
		giveUpDownloadRecovery(lishID);
	}

	async function stopVerify(p: { lishID: string }): Promise<SuccessResponse> {
		return runMutation(() => stopVerifyAdmitted(p));
	}

	async function stopVerifyAdmitted(p: { lishID: string }): Promise<SuccessResponse> {
		assert(p, ['lishID']);
		moveRecoveryTokens.delete(p.lishID);
		forgetVerification(p.lishID);
		clearBusy(p.lishID);
		// Stop if currently running
		if (currentVerification?.lishID === p.lishID) currentVerification.ac.abort();
		markTaken(p.lishID);
		// Remove from queue if pending
		const qIDx = verificationQueue.indexOf(p.lishID);
		if (qIDx >= 0) {
			verificationQueue.splice(qIDx, 1);
			broadcast('lishs:verify', { lishID: p.lishID, filePath: '', verifiedChunks: 0, done: true, stopped: true });
			// A download that only waited for its end goes on; one whose data are in doubt or being moved is refused there.
			restartDownloadIfEnabled(p.lishID);
		}
		return { success: true };
	}

	async function stopVerifyAll(): Promise<SuccessResponse> {
		moveRecoveryTokens.clear();
		stoppingAllVerifications = true;
		while (verificationQueue.length > 0) {
			const lishID = verificationQueue.shift()!;
			clearBusy(lishID);
			broadcast('lishs:verify', { lishID, filePath: '', verifiedChunks: 0, done: true, stopped: true });
		}
		for (const run of activeVerificationRuns) {
			clearBusy(run.lishID);
			run.ac.abort();
		}
		for (const lishID of movingLISHs) markTaken(lishID);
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
		for (const lishID of dataServer.getVerifyPendingLishs()) forgetVerification(lishID);
		const waiting = [...verificationQueue];
		const stopped = await stopVerifyAll();
		for (const lishID of waiting) restartDownloadIfEnabled(lishID);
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

	/** A LISH whose data are being moved is busy with that when it is not with anything else. */
	function markTaken(lishID: string): void {
		if (movingLISHs.has(lishID) && !getBusyReason(lishID)) setBusy(lishID, 'moving');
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
		const base = resolve(Utils.expandHome(p.newDirectory));
		const root: DatasetRoot = p.createSubdirectory === false ? { kind: 'explicit', path: base } : { kind: 'derived', base, component: datasetRootName(lish) };
		const newDir = datasetRootPath(root);
		const recoveryToken = {};
		const wasDownloading = getDownloadEnabledLishs().has(p.lishID);
		const wasUploading = getEnabledUploads().has(p.lishID);
		let wasVerifying = hasVerification(p.lishID);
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
			// What started just before the LISH was busy.
			wasVerifying ||= hasVerification(p.lishID);
			await stopDatasetWork(p.lishID);
			setBusy(p.lishID, 'moving');
			const commit = (): void => {
				assertOwner();
				dataServer.relocateDataset(p.lishID, root);
				committed = true;
				followMovedData(p.lishID);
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
				commit();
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
			if (getBusyReason(p.lishID) === 'moving') clearBusy(p.lishID);
			broadcast('lishs:move:status', { lishID: p.lishID, moving: false });
			if (recover && !mutationAdmission.isClosed && moveRecoveryTokens.get(p.lishID) === recoveryToken) verifyAgain(p.lishID);
			verifyMovedData = committed && !mutationAdmission.isClosed && moveRecoveryTokens.get(p.lishID) === recoveryToken;
			// A lishnet the download waits for may have been joined during the move, or the verification that was to start it stopped.
			if (!recover && !verifyMovedData && !mutationAdmission.isClosed) restartDownloadIfEnabled(p.lishID);
			if (moveRecoveryTokens.get(p.lishID) === recoveryToken) moveRecoveryTokens.delete(p.lishID);
		}
		// Afresh: one asked for during the move reads where the data were. One the user stopped waits for the user, unless the LISH was given other data.
		if (verifyMovedData && !(p.moveData && dataServer.isVerifyStopped(p.lishID))) await verifyAdmitted({ lishID: p.lishID });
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
							followMovedData(lishID);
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
			// A verification that began before a move that failed goes on, and the user may still stop it.
			if (getBusyReason(lishID) === 'moving') hasVerification(lishID) ? setBusy(lishID, 'verifying') : clearBusy(lishID);
			broadcast('lishs:move:status', { lishID, moving: false });
			// A verification that ended meanwhile and missed a chunk left the start of the download to this move.
			if (!mutationAdmission.isClosed && dataServer.getMissingChunks(lishID as LISHid).length > 0) restartDownloadIfEnabled(lishID);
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
		processVerificationQueue();
		// A factory reset that kept the LISHs has emptied the queue, and their downloads wait for it.
		resumePendingVerifications();
	}

	return { list, get, exportToFile, exportAllToFile, backup, create, delete: del, importFromFile, importFromJSON, importFromURL, answerUnverified: answerUnverifiedWithIDs, parseFromFile, parseFromJSON, parseFromURL, inspectFile, inspectFileChecksums, verify, verifyAll, stopVerify, stopVerifyAll, cancelVerifyAll, stopCreate, stopAllCreates, move, startVerification, resumePendingVerifications, finalizeDownload, finalizeDownloadAdmitted, importManifest, importManifestAdmitted, pauseMutations, pauseForNetworkRestart, resumeMutations, runMutation };
}
