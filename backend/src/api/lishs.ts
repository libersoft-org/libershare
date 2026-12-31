import { type DataServer } from '../lish/data-server.ts';
import { type ILISH, type IStoredLISH, type ILISHFileInspection, type ILISHFileInspectionResult, type LISHid, type ILISHDetail, type ILISHListResult, type SuccessResponse, type CreateLISHResponse, type ImportLISHResponse, type LISHSortField, type SortOrder, type CompressionAlgorithm, DEFAULT_ALGO, compressionExtension, validateLISHStructure, checkManifestVersion, isSignedLISH, isVerifiedLISH, formatSizeOverLimit, CodedError, ErrorCodes, productName, type LISHChecks } from '@shared';
import { datasetRootName, datasetRootPath, conservativeDatasetRoot } from '../lish/dataset-root.ts';
import { createLISH, exportLISHToFile, importLISHFromFile, parseLISHFromJSON, readLISHFile, runVerification, summarizeManifest, validateImportedLISH, type VerifyFileProgress } from '../lish/lish.ts';
import { DEFAULT_CHUNK_SIZE, isMetadataOnly } from '@shared';
import { Utils } from '../utils.ts';
import { type Settings, DEFAULT_MAX_CHUNK_SIZE } from '../settings.ts';
import { setBusy, clearBusy, getBusyReason } from './busy.ts';
import { getEnabledUploads, removeUploadState, enableUpload, disableUpload } from '../protocol/lish-protocol.ts';
import { getDownloadEnabledLishs, destroyActiveDownloader, removeDownloadState, restartDownloadIfEnabled, markDownloadEnabled, stopRecoveryForLISH, forceDisableDownload } from './transfer.ts';
import { readdir, stat, access } from 'fs/promises';
import { join, dirname, resolve } from 'path';
import { openDataset, createDataset, validateDatasetNamespace, type DatasetRoot } from '../lish/safe-dataset-files.ts';
import { describePublisher } from '../db/lishs.ts';
import { deleteDatasetData, directoriesOf as foldersOf, moveDatasetData, type DatasetMoveProgress, type DatasetMoveResult } from '../lish/dataset-transfer.ts';
import { basename as nameOf } from 'path';
import { lstat } from 'node:fs/promises';
import { readDatasetRange } from '../lish/dataset-chunk-io.ts';
import { ManifestAdmission, type ExpectedPublisher } from '../lish/manifest-admission.ts';
import { lishOwnershipUsers, withLISHOwnership } from '../lish/lish-ownership.ts';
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
/** The files of an item whose data are being moved or deleted. */
interface TakenFiles {
	readonly id: LISHid;
	/** Whether they still go: a move that lost its item or its data before its commit takes nothing. */
	readonly isGoing: () => boolean;
	/** The item and where its data were when it began: it may be stored with others, or its directory be gone, once somebody asks. */
	readonly lish: IStoredLISH;
	readonly place: Promise<DiskPlace>;
}

/** What an import that replaces a stored item goes on in, held in place until the item is stored. */
interface KeptRoot extends Disposable {
	/** Undefined when the data are to be downloaded into a new directory. */
	readonly root: DatasetRoot | undefined;
}

/** The data an ID stands for, and where they are. */
interface PlacedItem {
	readonly path: string | undefined;
	readonly content: string;
	/** How often a request had added the item by then. */
	readonly added: number;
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
	/** Every manifest of the request, when it has more than one. */
	batch?: readonly ILISH[];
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
	/** Whether the final move of the stored item was asked for and has yet to begin, so that the end of its download was told of. */
	isFinalMoveWaiting: (lishID: string) => boolean;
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

/** A move of a dataset that is running. */
interface DatasetMove {
	/** Asked for by the user, or the last step of a download. */
	kind: 'requested' | 'final';
	/** The stored item it began with. */
	version: object | undefined;
	/** Settles once the move no longer touches the disk. */
	ended: Promise<void>;
	/** Settles once the move holds nothing open where the data of the item are, which may be long before it ends. */
	released: Promise<void>;
	/** It failed and is removing the copy it made, or the source of one that is used. */
	takingBack?: boolean;
	/** The data are being deleted, so the move has nothing left to do and ends before its commit. */
	unwanted?: boolean;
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

	/** How often each LISH was added by a request since the start. */
	const additions = new Map<string, number>();

	async function del(p: { lishID: string; deleteLISH: boolean; deleteData: boolean }): Promise<boolean> {
		return runRequest(p, async () => {
			// Reads the whole manifest, so only when something may store the item again before the delete has its turn.
			const asked = batches.size > 0 || lishOwnershipUsers(p.lishID) > 0 ? placedItem(p.lishID) : undefined;
			const deletion = { lishID: p.lishID, takesData: p.deleteData, waits: batches.size > 0 };
			askedDeletions.add(deletion);
			try {
				if (deletion.waits) {
					if (!asked) return false;
					await untilBatchesStored();
					deletion.waits = false;
				}
				return await deleteAdmitted(p, asked);
			} finally {
				askedDeletions.delete(deletion);
			}
		});
	}

	/** `asked` is the item the delete was asked for: until the ID is owned, an import may store it again elsewhere. */
	async function deleteAdmitted(p: { lishID: string; deleteLISH: boolean; deleteData: boolean }, asked: PlacedItem | undefined): Promise<boolean> {
		return withLISHOwnership(p.lishID, () => {
			if (asked) refuseOtherItem(p.lishID, asked);
			return deleteOwned(p);
		});
	}

	/** What a request that has to wait is about, or nothing when no such item is stored. */
	function placedItem(lishID: string): PlacedItem | undefined {
		const lish = dataServer.get(lishID);
		return lish ? { path: directoryHere(lish) ?? lish.directory, content: contentOf(lish), added: additions.get(lishID) ?? 0 } : undefined;
	}

	/**
	 * Refuse a request once its ID was added again with other data, or data elsewhere, than when it was
	 * asked: the user meant the ones from then. A manifest that arrived and a move that ended leave the item the same.
	 */
	function refuseOtherItem(lishID: string, asked: PlacedItem): void {
		if ((additions.get(lishID) ?? 0) === asked.added) return;
		const now = placedItem(lishID);
		if (now && (now.path !== asked.path || now.content !== asked.content)) throw new CodedError(ErrorCodes.LISH_ALREADY_EXISTS, `Added again meanwhile, with other data or in another place: ${lishID}`);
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
		if (ownMove) ownMove.unwanted = true;
		try {
			const deleted = await deleteStored(p, lish, ownMove?.released);
			for (const move of [...waitingMoves, ...movesToFollow]) if (move.lishID === p.lishID) move.unwanted = true;
			return deleted;
		} catch (error) {
			if (turnsAway) {
				ownMove.unwanted = false;
				ownMove.reportEnd?.();
			}
			throw error;
		} finally {
			dataDeletions.delete(p.lishID);
			if (getBusyReason(p.lishID) === 'deleting') clearBusy(p.lishID);
			end();
		}
	}

	async function deleteStored(p: { lishID: string; deleteLISH: boolean; deleteData: boolean }, lish: IStoredLISH, released?: Promise<void>): Promise<boolean> {
		const deleteData = (): Promise<void> =>
			withChunkFilesClosed(lish, async () => {
				await released;
				await deleteDatasetData(lish, storedRoot(lish));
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
			if (p.deleteData && lish.directory) await deleteData();
			const deleted = dataServer.delete(p.lishID);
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
				await deleteData();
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

	/**
	 * Single entry point for adding any LISH (locally created, imported from .lish/JSON/URL,
	 * or received as a manifest from a peer) into the data-server. Validates structure, persists,
	 * broadcasts, applies sharing/downloading flags, and starts verification.
	 * Caller must have already resolved `lish.directory` (and optionally `lish.finalDirectory`).
	 */
	async function addLISH(lish: IStoredLISH, opts: { root: DatasetRoot; finalRoot?: DatasetRoot; enableSharing?: boolean | undefined; enableDownloading?: boolean | undefined; requireNew?: boolean; checks?: LISHChecks }): Promise<void> {
		const maxChunkSize: number = settings.get('network.maxChunkSize') ?? DEFAULT_MAX_CHUNK_SIZE;
		validateLISHStructure(lish, maxChunkSize);
		using _storing = await holdCopies(lish.id);
		const dataset = await openDataset(opts.root);
		try {
			await dataset.prepare(lish, { reserve: false, writable: !!opts.enableDownloading });
		} finally {
			await dataset.close();
		}
		dataServer.addDataset(lish, opts.root, opts.finalRoot, { requireNew: opts.requireNew ?? false, ...(opts.checks ? { checks: opts.checks } : {}) });
		itemVersions.set(lish.id, {});
		moveRecoveryTokens.delete(lish.id);
		stopRecoveryForLISH(lish.id);
		additions.set(lish.id, (additions.get(lish.id) ?? 0) + 1);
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
		if (!opts.batch) refuseBeforeDeletion(lish.id);
		// Refused before the first is stored: a move of a later one would otherwise cut the batch in half.
		if (overwrite && opts.enableDownloading) {
			if (opts.batch) await storeNext(opts.batch);
			else {
				continuing.add(lish);
				if (deletionWaits()) await refuseMovedData([lish]);
			}
		}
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
		for (let leaving; (leaving = copyBeingRemoved());) await leaving.ended;
		const existing = dataServer.get(lish.id);
		if (existing && !overwrite) throw new CodedError(ErrorCodes.LISH_ALREADY_EXISTS, lish.id);
		// At once, so that a move never ends because of an import that is then refused for that move.
		if (existing && enableDownloading && goesOnWith(existing, lish)) refuseDuringMove(existing);
		if (existing) refuseDuringFinalMove(lish.id);
		// Registered before the first await, so a move that ends a download meanwhile waits for it.
		return trackImport(lish.id, storeImported(lish, checks, downloadPath, existing, enableSharing, enableDownloading));
	}

	/**
	 * A move that is removing its copy, which may lie in the very directory an item is to have its data in.
	 * Whoever waits for it registers the item right after the last look, with no await between.
	 */
	function copyBeingRemoved(): { ended: Promise<void> } | undefined {
		return [...movingLISHs.values()].find(move => move.takingBack);
	}

	/** Have the moves that end wait until the item is stored, as they do for an import. */
	async function holdCopies(lishID: string): Promise<Disposable> {
		for (let leaving; (leaving = copyBeingRemoved());) await leaving.ended;
		const { promise, resolve } = Promise.withResolvers<void>();
		void trackImport(lishID, promise);
		return { [Symbol.dispose]: resolve };
	}

	/** Refuse to replace an item whose finished data are being moved to their place: they would end up with no item. */
	function refuseDuringFinalMove(lishID: string): void {
		const move = movingLISHs.get(lishID);
		// The move of an item deleted since has nothing to do with the one added in its place, and one that a deletion turned away takes nothing any more.
		const isMoved = move?.kind === 'final' && !move.unwanted && move.version === itemVersions.get(lishID);
		// Nor does one that waits for a verification once the data are being deleted.
		if (isMoved || (isMoveToFollow(lishID) && !dataDeletions.has(lishID))) throw new CodedError(ErrorCodes.LISH_ALREADY_EXISTS, `A dataset move is already running: ${lishID}`);
	}

	async function storeImported(lish: ILISH, checks: LISHChecks, downloadPath: string, existing: IStoredLISH | null, enableSharing?: boolean, enableDownloading?: boolean): Promise<ImportLISHResponse> {
		assertStoredPublisher(lish, checks);
		const dirName = datasetRootName(lish);
		const finalRoot: DatasetRoot = { kind: 'derived', base: resolve(Utils.expandHome(downloadPath)), component: dirName };
		const destinationBase = await openDataset({ kind: 'explicit', path: finalRoot.base }, true);
		await destinationBase.close();
		let root: DatasetRoot = finalRoot;
		using kept = enableDownloading && existing ? await keptRoot(existing, lish, finalRoot) : undefined;
		if (kept?.root) root = kept.root;
		else if (enableDownloading) {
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
		// The temporary directory may be the destination itself.
		const moves = enableDownloading && !(await isSamePlace(root, finalRoot));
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
		await addLISH(storedLISH, { root, ...(moves ? { finalRoot } : {}), enableSharing, enableDownloading, requireNew: !existing, checks });
		return { lishID: lish.id, directory };
	}

	/**
	 * The directory an overwrite goes on downloading into: that of the stored item, when the manifest
	 * lists the same content for the same destination. A second copy could never be moved over a
	 * destination that exists. Undefined means a new temporary directory, also for a destination that
	 * lacks only some of the files with data, and for either directory with a file of another size: the
	 * download would write such a file anew, over the part of it that is right. One in the temporary
	 * directory that an allocation left unfinished has no such part. The same with a file
	 * that another item lists with other content and that is not on the disk as the manifest lists it:
	 * the other item would lose its data. Moves and deletes that begin later wait until what is
	 * returned is disposed of: the item is to be stored with what was found here.
	 *
	 * @throws {CodedError} `LISH_ALREADY_EXISTS` while the data are being moved, wherever the manifest
	 * is to go: they are neither here nor there, and would all be downloaded again. The same while
	 * another item that has some of the files is moved or deleted.
	 */
	async function keptRoot(existing: IStoredLISH, lish: ILISH, finalRoot: DatasetRoot): Promise<KeptRoot | undefined> {
		if (!goesOnWith(existing, lish)) return undefined;
		const taken = new Set(takenNow());
		looks.add(taken);
		try {
			await refuseDuringMoves(existing, taken);
			const root = await usableRoot(existing, lish, finalRoot);
			const release = holdMoves();
			try {
				// A move may have started meanwhile, and a linked file has two names until it ends, like one that is not to be written to.
				await refuseDuringMoves(existing, taken);
			} catch (error) {
				release();
				throw error;
			}
			return { root, [Symbol.dispose]: release };
		} finally {
			looks.delete(taken);
		}
	}

	/** Whether a stored item has a directory on this system and its data are those a manifest lists. */
	function goesOnWith(existing: IStoredLISH, lish: ILISH): boolean {
		return directoryHere(existing) !== undefined && !isMetadataOnly(lish) && contentOf(existing) === contentOf(lish);
	}

	/** A path in the form that two names of one entry share on a disk that ignores case or Unicode form. */
	function foldedPath(path: string): string {
		// Capitals come last: the small sigma has two forms, and which one a name gets depends on the letters around it.
		return path.normalize('NFC').toLowerCase().toUpperCase();
	}

	/** Whether two paths with the same {@link foldedPath} name one entry, which depends on the disk. When in doubt they do. `known` keeps the answers. */
	async function isSameEntry(a: string, b: string, known: Map<string, boolean>): Promise<boolean> {
		// The letter of a drive has no case.
		if (a === b || dirname(a) === a) return true;
		const key = `${a}\0${b}`;
		let same = known.get(key);
		if (same === undefined) {
			same = (await isSameEntry(dirname(a), dirname(b), known)) && (nameOf(a) === nameOf(b) || !(await areTwoEntries(a, b)));
			known.set(key, same);
		}
		return same;
	}

	/** Whether the disk surely has two entries for two names in one directory that differ in case or Unicode form. */
	async function areTwoEntries(a: string, b: string): Promise<boolean> {
		const names = new Set(await readdir(dirname(a)).catch(() => []));
		const [hasA, hasB] = [names.has(nameOf(a)), names.has(nameOf(b))];
		if (hasA && hasB) return true;
		if (!hasA && !hasB) return false;
		const [there, other] = hasA ? [a, b] : [b, a];
		const isGone = await lstat(other).then(
			() => false,
			error => error.code === 'ENOENT'
		);
		// One that was moved away meanwhile is gone by either name.
		return isGone && (await readdir(dirname(there)).catch(() => [] as string[])).includes(nameOf(there));
	}

	/** The path of the data of an item. Its `directory` may be relative to where the backend ran when the item was added. */
	function pathOf({ id, directory }: IStoredLISH): string {
		const root = dataServer.getDatasetRoot(id);
		return root ? datasetRootPath(root) : directory!;
	}

	/** Refuse to replace an item while it is moved, or another one that has some of its files and is among `taken` or being moved or deleted now. `begins` is an import no deletion waits for yet. */
	async function refuseDuringMoves(existing: IStoredLISH, taken: Iterable<Omit<TakenFiles, 'isGoing'>>, begins = false): Promise<void> {
		refuseDuringMove(existing);
		// Those that take no files yet, as they first have the work on them stopped or wait for their turn.
		const deleting = new Set([...askedDeletions].filter(({ takesData, waits }) => takesData && (begins || !waits)).map(({ lishID }) => lishID));
		const starting = [...new Set([...[...movingLISHs.keys()].filter(id => isMoving(id) && !movingLISHs.get(id)!.unwanted), ...deleting])].flatMap(id => {
			const lish = dataServer.get(id);
			const directory = lish ? directoryHere(lish) : undefined;
			return directory === undefined ? [] : { id, lish: lish!, place: placeInTime(directory) };
		});
		const others = [...taken, ...starting].filter(({ id }) => id !== existing.id);
		if (others.length === 0) return;
		const place = await placeOf(pathOf(existing));
		const own = new Map<string, string[]>();
		for (const { path } of existing.files ?? []) {
			const file = join(place.path, path);
			const key = foldedPath(file);
			const same = own.get(key);
			if (same) same.push(file);
			else own.set(key, [file]);
		}
		const known = new Map<string, boolean>();
		for (const other of others) {
			const { id } = other;
			const from = pathFrom(place, await other.place);
			for (const { path } of other.lish.files ?? []) {
				const file = join(from, path);
				for (const mine of own.get(foldedPath(file)) ?? []) {
					if (await isSameEntry(mine, file, known)) throw new CodedError(ErrorCodes.LISH_ALREADY_EXISTS, deleting.has(id) ? `Another dataset with some of the files is being deleted: ${id}` : `A dataset move is already running: ${id}`);
				}
			}
		}
		refuseDuringMove(existing);
	}

	/** Whether some deletion waits for others: a single import does not, so that would delete what the import goes on in. */
	function deletionWaits(): boolean {
		return [...askedDeletions].some(({ takesData, waits }) => takesData && waits);
	}

	/** Refuse an import of an item whose deletion was asked for before and still waits for others: it would come after the import and remove what that stored. */
	function refuseBeforeDeletion(lishID: string): void {
		if ([...askedDeletions].some(deletion => deletion.waits && deletion.lishID === lishID)) throw new CodedError(ErrorCodes.LISH_ALREADY_EXISTS, `Waits to be deleted: ${lishID}`);
	}

	/** Whether a move of the stored item runs. That of an item deleted since has nothing to do with the one added in its place. */
	function isMoving(lishID: string): boolean {
		const move = movingLISHs.get(lishID);
		return move !== undefined && move.version === itemVersions.get(lishID);
	}

	/** Whether one of the final moves that wait is of the stored item. */
	function hasMoveOf(moves: typeof waitingMoves, lishID: string): boolean {
		return [...moves].some(move => move.lishID === lishID && !move.unwanted && move.version === itemVersions.get(lishID));
	}

	/** Whether a final move of the stored item is to begin. One of data that turned out not to be whole will not. */
	function isMoveToFollow(lishID: string): boolean {
		return hasMoveOf(movesToFollow, lishID) && dataServer.getMissingChunks(lishID as LISHid).length === 0;
	}

	function isFinalMoveWaiting(lishID: string): boolean {
		return hasMoveOf(waitingMoves, lishID) || hasMoveOf(movesToFollow, lishID);
	}

	/** Refuse to replace an item whose data are being moved, or were since it was read. */
	function refuseDuringMove({ id, directory }: IStoredLISH): void {
		const now = dataServer.get(id);
		// A move that a deletion turned away takes nothing any more: the import has its turn after the deletion.
		if (now && ((isMoving(id) && !movingLISHs.get(id)!.unwanted) || now.directory !== directory)) throw new CodedError(ErrorCodes.LISH_ALREADY_EXISTS, `A dataset move is already running: ${id}`);
	}

	/** Refuse manifests that would go on in data that a move is taking away. */
	async function refuseMovedData(lishs: readonly ILISH[]): Promise<void> {
		for (const lish of lishs) {
			const existing = dataServer.get(lish.id);
			if (existing && goesOnWith(existing, lish)) await refuseDuringMoves(existing, takenNow(), true);
		}
	}

	/** The directory of the stored item when it is the one the manifest is to go to and all it holds can be kept. */
	async function usableRoot(existing: IStoredLISH, lish: ILISH, finalRoot: DatasetRoot): Promise<DatasetRoot | undefined> {
		const root = storedRoot(existing);
		const inPlace = await isSamePlace(root, finalRoot);
		if (!inPlace && (!existing.finalDirectory || !(await isSamePlace(storedRoot(existing, true), finalRoot)))) return undefined;
		try {
			const dataset = await openDataset(root);
			try {
				await dataset.prepare(lish, { reserve: false, writable: true });
				let present = false;
				let missing = false;
				for (const file of lish.files ?? []) {
					const size = (await dataset.statFile(file.path))?.size;
					// One the download was still making room for holds nothing yet, and is made anew by it.
					if (size !== undefined && size !== file.size && (inPlace || size > file.size || !(await isBlank(dataset, file.path, size)))) return undefined;
					if (file.size === 0) continue;
					if (size !== file.size) missing = true;
					else present = true;
				}
				// With none of them there, as before the first allocation, the whole download goes there.
				if (inPlace && present && missing) return undefined;
				// What looks like room for a download may be the empty file of another item, or the place where the other one is to be downloaded to.
				if (await spoilsOthers(dataset, existing, lish)) return undefined;
				// Made here where it can be: the start of the download makes it too, but takes a network for that.
				await dataset.prepare({ files: (lish.files ?? []).filter(file => file.size === 0) }, { reserve: true, writable: true }).catch(() => {});
			} finally {
				await dataset.close();
			}
		} catch (error) {
			if (closing) throw error;
			return undefined;
		}
		return root;
	}

	/**
	 * Whether the download would write over what another item has, or will have once it is downloaded: one that
	 * lists other content for a file of `lish` in this place. A file that is on the disk as `lish` lists it is only read.
	 */
	async function spoilsOthers(dataset: Awaited<ReturnType<typeof openDataset>>, existing: IStoredLISH, lish: ILISH): Promise<boolean> {
		type ListedFile = NonNullable<ILISH['files']>[number];
		const contentIn = ({ chunkSize, checksumAlgo }: ILISH, { size, checksums }: ListedFile): string => (size === 0 ? '' : JSON.stringify([chunkSize, checksumAlgo, size, checksums]));
		const place = await placeOf(pathOf(existing));
		const own = new Map<string, { path: string; content: string; file: ListedFile; asListed?: true }[]>();
		for (const file of lish.files ?? []) {
			const path = join(place.path, file.path);
			const key = foldedPath(path);
			own.set(key, [...(own.get(key) ?? []), { path, content: contentIn(lish, file), file }]);
		}
		const known = new Map<string, boolean>();
		const folder = foldedPath(join(place.path, '/'));
		const above = batches.size > 0 ? placesAbove : new Map<string, DiskPlace>();
		for (const { lishID, directory } of dataServer.getDatasetDirectories()) {
			if (lishID === lish.id) continue;
			const found = places.get(directory) ?? (await findPlace(directory, above));
			const root = pathFrom(place, found.place);
			const otherFolder = root === found.place.path ? found.folder : foldedPath(join(root, '/'));
			// Before the whole manifest is read.
			if (!folder.startsWith(otherFolder) && !otherFolder.startsWith(folder)) continue;
			const other = dataServer.get(lishID);
			for (const file of other?.files ?? []) {
				const path = join(root, file.path);
				for (const mine of own.get(foldedPath(path)) ?? []) {
					if (mine.asListed || mine.content === contentIn(other!, file) || !(await isSameEntry(mine.path, path, known))) continue;
					if (!(await dataset.statFile(mine.file.path)) || !(await isAsListed(dataset, lish, mine.file))) return true;
					mine.asListed = true;
				}
			}
		}
		return false;
	}

	/** Whether the first `size` bytes of a file are zeros. */
	async function isBlank(dataset: Awaited<ReturnType<typeof openDataset>>, path: string, size: number): Promise<boolean> {
		const zeros = new Uint8Array(1024 * 1024);
		const file = await dataset.openFile(path, 'read');
		try {
			for (let offset = 0; offset < size; offset += zeros.length) {
				if (closing) throw new CodedError(ErrorCodes.INTERNAL_ERROR, 'LISH changes are paused during factory reset');
				const bytes = await readDatasetRange(file, offset, Math.min(zeros.length, size - offset));
				if (Buffer.compare(bytes, zeros.subarray(0, bytes.length)) !== 0) return false;
			}
			return true;
		} finally {
			await file.close();
		}
	}

	/** Whether a file is on the disk as the manifest lists it. */
	async function isAsListed(dataset: Awaited<ReturnType<typeof openDataset>>, { chunkSize, checksumAlgo }: ILISH, { path, size, checksums }: NonNullable<ILISH['files']>[number]): Promise<boolean> {
		const file = await dataset.openFile(path, 'read');
		try {
			for (const [index, checksum] of checksums.entries()) {
				// A big file takes long, and a factory reset waits for this import.
				if (closing) throw new CodedError(ErrorCodes.INTERNAL_ERROR, 'LISH changes are paused during factory reset');
				const bytes = await readDatasetRange(file, index * chunkSize, Math.min(chunkSize, size - index * chunkSize));
				if (new Bun.CryptoHasher(checksumAlgo as any).update(bytes).digest('hex') !== checksum) return false;
			}
			return true;
		} finally {
			await file.close();
		}
	}

	/** Whether two roots are one place on the disk, whatever case or links their paths are written with. A destination nothing was moved to yet is known by the directory it will be made in. */
	async function isSamePlace(a: DatasetRoot, b: DatasetRoot): Promise<boolean> {
		const [one, other] = [await placeOf(datasetRootPath(a)), await placeOf(datasetRootPath(b))];
		return pathFrom(one, other) === one.path;
	}

	/** What a manifest says is on the disk, in a form two manifests can be compared by, whatever order they list it in and whether or not they list the folders of their files. */
	function contentOf(lish: ILISH): string {
		const { chunkSize, checksumAlgo, files = [] } = lish;
		const listed = files.map(file => JSON.stringify([file.path, file.size, file.checksums])).sort();
		return JSON.stringify([chunkSize, checksumAlgo, listed, foldersOf(lish).sort()]);
	}

	/** Batches being stored that a move or a delete which begins meanwhile would cut in half. */
	const batches = new Map<readonly ILISH[], ReturnType<typeof Promise.withResolvers<void>>>();

	/** Where the data of the other items really are, kept while a batch is stored: every item of it asks about all of them. */
	const places = new Map<string, { place: DiskPlace; folder: string }>();
	/** The directories above them, for as long. */
	let placesAbove = new Map<string, DiskPlace>();

	async function findPlace(directory: string, above: Map<string, DiskPlace>): Promise<{ place: DiskPlace; folder: string }> {
		const place = await placeInTime(directory, above);
		const found = { place, folder: foldedPath(join(place.path, '/')) };
		// A directory that is not there may be made meanwhile.
		if (place.entry !== undefined && batches.size > 0) places.set(directory, found);
		return found;
	}

	function releaseBatch(lishs: readonly ILISH[]): void {
		const batch = batches.get(lishs);
		batches.delete(lishs);
		if (batches.size === 0) {
			places.clear();
			placesAbove = new Map();
		}
		batch?.resolve();
	}

	/** Have every move and delete that begins from now on wait for the returned release, as for a batch. */
	function holdMoves(): () => void {
		const held: ILISH[] = [];
		batches.set(held, Promise.withResolvers<void>());
		return () => releaseBatch(held);
	}

	/** Wait until no batch is being stored. What is stored under an ID may be another item then. */
	async function untilBatchesStored(): Promise<void> {
		while (batches.size > 0) await Promise.all([...batches.values()].map(({ promise }) => promise));
	}

	/** Moves and deletes asked for by the user that have not ended yet, each with the ID of its LISH. */
	const requests = new Map<Promise<unknown>, string>();

	/** Run a move or a delete asked for by the user, with a final move that waits for a batch letting it go first. */
	async function runRequest<T>(p: { lishID: string }, operation: () => Promise<T>): Promise<T> {
		return runMutation(async () => {
			assert(p, ['lishID']);
			const run = operation();
			requests.set(run, p.lishID);
			try {
				return await run;
			} finally {
				requests.delete(run);
			}
		});
	}

	/** Wait until no batch is being stored and every move, delete and verification of the item has ended, well or not. */
	async function untilRequestsEnded(lishID: string): Promise<void> {
		while (true) {
			await untilBatchesStored();
			const running = [...requests].filter(([, id]) => id === lishID).map(([run]) => run);
			if (running.length > 0) await Promise.allSettled(running);
			else if (isVerifying(lishID)) await Bun.sleep(50);
			else return;
		}
	}

	/**
	 * Whether the item is being verified or waits for its turn. Before a restart or the end of the backend the one
	 * that runs is stopped and none has its turn: that comes after it, and reads the data where they are then.
	 */
	function isVerifying(lishID: string): boolean {
		return [...activeVerificationRuns].some(run => run.lishID === lishID) || (!mutationAdmission.isClosed && verificationQueue.includes(lishID));
	}

	/** Go on to the next item of a batch. From its first one on, a move or a delete that begins waits for the last. */
	async function storeNext(lishs: readonly ILISH[]): Promise<void> {
		if (batches.has(lishs)) return;
		batches.set(lishs, Promise.withResolvers<void>());
		await refuseMovedData(lishs);
	}

	/** Let go what waits for a batch once its import is over. One that ends with a question is stored by the answer. */
	function endingBatch(lishs: readonly ILISH[], run: Promise<ImportLISHResponse>): Promise<ImportLISHResponse> {
		const end = (): void => releaseBatch(lishs);
		run.then(end, end);
		return run;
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
			for (const { id } of lishs) refuseBeforeDeletion(id);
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
		opts.batch = lishs;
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
		return endingBatch(lishs, importEach(lishs, p));
	}

	async function importFromJSON(p: ImportFromJSONParams): Promise<ImportLISHResponse> {
		return runMutation(() => importFromJSONAdmitted(p));
	}

	async function importFromJSONAdmitted(p: ImportFromJSONParams): Promise<ImportLISHResponse> {
		assert(p, ['json', 'downloadPath']);
		const lishs = parseLISHFromJSON(p.json);
		return endingBatch(lishs, importEach(lishs, p));
	}

	async function importFromURL(p: ImportFromURLParams): Promise<ImportLISHResponse> {
		return runMutation(() => importFromURLAdmitted(p));
	}

	async function importFromURLAdmitted(p: ImportFromURLParams): Promise<ImportLISHResponse> {
		assert(p, ['url', 'downloadPath']);
		const content = await Utils.fetchURL(p.url);
		const lishs = parseLISHFromJSON(content);
		return endingBatch(lishs, importEach(lishs, p));
	}

	/**
	 * The user's answer about a manifest an import or an add from a peer is holding: `accept` adds
	 * exactly that manifest, a refusal lets it go and returns `null`.
	 */
	async function answerUnverified(p: { token: string; accept: boolean }): Promise<ImportLISHResponse | null> {
		assert(p, ['token']);
		if (typeof p.token !== 'string') throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, 'token must be a string');
		return admission.answer(p.token, p.accept === true, (resume, held) =>
			runMutation(async () => {
				if (Array.isArray(held)) return endingBatch(held, resume());
				// Again, as the user may have taken a while to accept it.
				refuseBeforeDeletion((held as ILISH).id);
				if (continuing.has(held as ILISH) && deletionWaits()) await refuseMovedData([held as ILISH]);
				return resume();
			})
		);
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
	/** Final moves that begin once the batches, requests and verifications under way have ended; `unwanted` once their data are deleted. */
	const movesToFollow = new Set<{ readonly lishID: string; readonly version: object | undefined; unwanted?: boolean }>();
	/** Deletions of data in progress per LISH; a final move waits for them, as only a deletion that fails leaves it something to move. */
	const dataDeletions = new Map<string, Promise<void>>();
	/** Deletions from the request on; one that `takesData` is not only of the item. One that `waits` begins only once every batch is stored. */
	const askedDeletions = new Set<{ readonly lishID: string; readonly takesData: boolean; waits: boolean }>();
	/** Manifests of single imports that overwrite and download, looked at again when the user accepts one. */
	const continuing = new WeakSet<ILISH>();
	/** One object per stored item, new with every import of its ID: tells an item from the one that replaced it, whatever paths they name. */
	const itemVersions = new Map<string, object>();
	// Imports in progress per LISH; the move that ends a download waits for them before it reads the item.
	const importsRunning = new Map<string, Set<Promise<unknown>>>();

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

	/** Register a move of the item stored now; the function returned ends it. */
	function startMove(lishID: string, kind: DatasetMove['kind']): { isCurrent: () => boolean; isWanted: () => boolean; isUsed: (directory: string) => Promise<boolean>; keptBy: (lish: ILISH) => (directory: string) => Promise<ReadonlySet<string>>; endUnwanted: (report: () => void) => void; release: () => void; end: () => void } {
		const version = itemVersions.get(lishID);
		const { promise, resolve: ended } = Promise.withResolvers<void>();
		const { promise: released, resolve: release } = Promise.withResolvers<void>();
		const move: DatasetMove = { kind, version, ended: promise, released };
		movingLISHs.set(lishID, move);
		return {
			// Asked with every progress report, so without reading the manifest.
			isCurrent: () => itemVersions.get(lishID) === version && dataServer.getDirectory(lishID) !== undefined,
			isWanted: () => !move.unwanted,
			// Asked by a move that failed, of its copy. An item added meanwhile may have found its data there;
			// when none did, imports wait from here on until the copy is gone. The same goes for the source
			// of a copy that stays, when it is to be removed.
			isUsed: async directory => {
				// A disk may take names that differ only in case or Unicode form for one. When in doubt the copy stays.
				// Capitals come last: the small sigma has two forms, and which one a name gets depends on the letters around it.
				const comparable = (path: string): string => path.normalize('NFC').toLowerCase().toUpperCase();
				const place = await placeOf(directory);
				const copy = comparable(place.path);
				const inCopy = (path: string): boolean => comparable(path) === copy || comparable(path).startsWith(join(copy, '/'));
				const paths = new Map<string, string>();
				for (;;) {
					while (importsRunning.size > 0) await Promise.allSettled([...importsRunning.values()].flatMap(runs => [...runs]));
					// From here to the answer without an await, unless a directory is new: an item can be added during any.
					const others = dataServer.getDatasets().flatMap(({ files = [], directories = [], ...other }) => {
						const directory = directoryHere(other as IStoredLISH);
						return directory === undefined ? [] : { directory, entries: [...files, ...directories] };
					});
					const unknown = others.map(other => other.directory).filter(other => !paths.has(other));
					if (unknown.length === 0) {
						// The item may lie in a folder of the copy, or have the copy as one of its own folders.
						const used = others.some(({ directory, entries }) => inCopy(paths.get(directory)!) || entries.some(entry => inCopy(join(paths.get(directory)!, entry.path))));
						move.takingBack = !used;
						return used;
					}
					const known = new Map();
					for (const other of unknown) paths.set(other, pathFrom(place, await placeInTime(other, known)));
				}
			},
			// Asked after that, while imports wait: which files the items in the copy list with the content they have there.
			keptBy: lish => async directory => {
				const content = ({ chunkSize, checksumAlgo }: ILISH, { size, checksums }: NonNullable<ILISH['files']>[number]): string => JSON.stringify([chunkSize, checksumAlgo, size, checksums]);
				const copy = await placeOf(directory);
				const own = new Map((lish.files ?? []).map(file => [join(copy.path, file.path), { path: file.path, content: content(lish, file) }]));
				const kept = new Set<string>();
				const replaced = new Set<string>();
				const known = new Map();
				for (const other of dataServer.getDatasets()) {
					const directory = directoryHere(other);
					if (directory === undefined) continue;
					const root = pathFrom(copy, await placeInTime(directory, known));
					for (const file of other.files ?? []) {
						const mine = own.get(join(root, file.path));
						if (mine) (mine.content === content(other, file) ? kept : replaced).add(mine.path);
					}
				}
				for (const path of replaced) kept.delete(path);
				return kept;
			},
			endUnwanted: report => void (move.reportEnd = report),
			release,
			end: () => {
				movingLISHs.delete(lishID);
				release();
				ended();
			},
		};
	}
	const moveRecoveryTokens = new Map<string, object>();

	function enqueueVerification(lishID: string): void {
		if (currentVerification?.lishID === lishID) return;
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
				// One asked for during a deletion or a move ends before that. A move of what is not whole leaves the download to go on.
				if (isOwner && (dataDeletions.has(lishID) || isMoveToFollow(lishID) || (isMoving(lishID) && dataServer.getMissingChunks(lishID as LISHid).length === 0))) markTaken(lishID);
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
		for (const lishID of [...dataDeletions.keys(), ...movingLISHs.keys(), ...[...movesToFollow].map(move => move.lishID)]) markTaken(lishID);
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
		return runRequest(p, () => moveAdmitted(p));
	}

	function storedRoot(lish: IStoredLISH, final = false): DatasetRoot {
		const directory = final ? lish.finalDirectory : lish.directory;
		if (!directory) throw new CodedError(ErrorCodes.LISH_UNSAFE_PATH, 'The dataset has no local directory');
		return dataServer.getDatasetRoot(lish.id, final) ?? conservativeDatasetRoot(directory);
	}

	/** Where the data of an item are, undefined when its directory is none on this system, such as one stored on another: nothing opens them. */
	function directoryHere(lish: IStoredLISH): string | undefined {
		try {
			return datasetRootPath(storedRoot(lish));
		} catch (error) {
			if (error instanceof CodedError) return undefined;
			throw error;
		}
	}

	/** An item whose data are being deleted or moved is busy with that when it is not with anything else. */
	function markTaken(lishID: string): void {
		if (getBusyReason(lishID)) return;
		if (dataDeletions.has(lishID)) setBusy(lishID, 'deleting');
		else if (isMoving(lishID) ? !movingLISHs.get(lishID)!.unwanted : isMoveToFollow(lishID)) setBusy(lishID, 'moving');
	}

	async function stopDatasetWork(lishID: string): Promise<void> {
		const runs = [...activeVerificationRuns].filter(run => run.lishID === lishID);
		// A verification the user stopped no longer counts as busy, though it may be a while yet. Its end clears this.
		if (runs.length > 0) markTaken(lishID);
		for (const run of runs) run.ac.abort();
		const index = verificationQueue.indexOf(lishID);
		if (index >= 0) verificationQueue.splice(index, 1);
		await Promise.all(runs.map(run => run.promise));
		await destroyActiveDownloader(lishID);
	}

	/** Files a move or a delete is taking away, as they were when it began. */
	const takenFiles = new Set<TakenFiles>();
	function takenNow(): TakenFiles[] {
		return [...takenFiles].filter(({ isGoing }) => isGoing());
	}
	/** What each import that looks at the data of its item has to know of: also what began and ended during the look. */
	const looks = new Set<Set<TakenFiles>>();

	/** Run a local delete or move of a dataset's files with no chunk reader holding them open. `isGoing` is that of {@link TakenFiles}. */
	async function withChunkFilesClosed<T>(lish: IStoredLISH, operation: () => Promise<T>, isGoing: () => boolean = () => true): Promise<T> {
		// Throws for a path of another system, and nothing may be held then.
		const directory = pathOf(lish);
		const release = await dataServer.holdChunkFiles(lish.id);
		const place = placeInTime(directory);
		const taken = { id: lish.id, isGoing, lish, place };
		takenFiles.add(taken);
		for (const look of looks) look.add(taken);
		try {
			await place;
			return await operation();
		} finally {
			takenFiles.delete(taken);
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
		if (batches.size > 0) {
			const asked = placedItem(p.lishID)!;
			await untilBatchesStored();
			refuseOtherItem(p.lishID, asked);
			return moveAdmitted(p);
		}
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
		const currentMove = startMove(p.lishID, 'requested');
		const assertOwner = (): void => {
			if (moveRecoveryTokens.get(p.lishID) !== recoveryToken || dataServer.get(p.lishID)?.directory !== lish.directory) throw new CodedError(ErrorCodes.INTERNAL_ERROR, 'Dataset changed while its move was in progress');
		};
		try {
			await stopDatasetWork(p.lishID);
			stopped = true;
			assertOwner();
			setBusy(p.lishID, 'moving');
			broadcast('lishs:move:status', { lishID: p.lishID, moving: true });
			const commit = (): void => {
				assertOwner();
				// The user's directory is the last one: a final move of a download would take the data out of it again.
				dataServer.relocateDataset(p.lishID, root, true);
				committed = true;
			};
			if (p.moveData && lish.directory) {
				const result = await withChunkFilesClosed(
					lish,
					() => withProgress(moveProgress(p.lishID, currentMove.isCurrent), progress => moveDatasetData(lish, storedRoot(lish), root, commit, progress, 'source', assertOwner, currentMove.isUsed, currentMove.isWanted, currentMove.release, currentMove.keptBy(lish))),
					() => committed || (currentMove.isWanted() && currentMove.isCurrent())
				);
				if (currentMove.isCurrent()) reportMoveCleanup(p.lishID, newDir, result);
			} else {
				// A move that takes its copy back there would leave the item without the files it is verified with.
				using _pointing = await holdCopies(p.lishID);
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
		if (verifyMovedData) enqueueVerification(p.lishID);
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
		const waitsAgain = batches.size > 0 || isVerifying(lishID);
		// A list read meanwhile showed the item as moving; it does not when it was replaced or deleted, has nowhere to move to, or waits for a batch or its verification.
		if (waitingMoves.delete(waiting) && !(isWanted && lish?.finalDirectory && !waitsAgain) && !movingNow().includes(lishID)) broadcast('lishs:move:status', { lishID, moving: false });
		if (!lish) throw new CodedError(ErrorCodes.LISH_NOT_FOUND, lishID);
		if (!isWanted) return { success: false };
		if (!lish.finalDirectory || !lish.directory) return { success: true };
		if (movingLISHs.has(lishID)) return { success: false };
		// A verification would take the files that were moved from under it for missing.
		if (waitsAgain) {
			movesToFollow.add(waiting);
			await untilRequestsEnded(lishID);
			movesToFollow.delete(waiting);
			// Marked by the end of a verification, so that this move and not a new start of the download goes on.
			if (getBusyReason(lishID) === 'moving' && !isMoving(lishID)) clearBusy(lishID);
			// An item stored again meanwhile and not whole yet brings a download of its own, which ends with this move.
			// So does one whose data were deleted or could not be moved.
			const now = dataServer.get(lishID);
			if (!now || waiting.unwanted || !dataServer.isCompleteLISH(now)) return { success: false };
			return finalizeDownloadAdmitted(lishID);
		}
		const targetRoot = storedRoot(lish, true);
		const finalDir = datasetRootPath(targetRoot);
		const currentMove = startMove(lishID, 'final');
		setBusy(lishID, 'moving');
		broadcast('lishs:move:status', { lishID, moving: true });
		try {
			let committed = false;
			const moveFiles = (): Promise<DatasetMoveResult> =>
				withProgress(moveProgress(lishID, currentMove.isCurrent), progress =>
					moveDatasetData(
						lish,
						storedRoot(lish),
						targetRoot,
						() => {
							dataServer.relocateDataset(lishID, targetRoot, true);
							committed = true;
						},
						progress,
						'manifest',
						() => {
							if (!isDownloaded() || !currentMove.isWanted()) throw new CodedError(ErrorCodes.INTERNAL_ERROR, 'Dataset changed while its move was in progress');
						},
						currentMove.isUsed,
						currentMove.isWanted,
						currentMove.release,
						currentMove.keptBy(lish)
					)
				);
			const result = await withChunkFilesClosed(lish, moveFiles, () => committed || (currentMove.isWanted() && currentMove.isCurrent()));
			if (!currentMove.isCurrent()) return { success: false };
			reportMoveCleanup(lishID, finalDir, result);
			broadcast('lishs:move', { lishID, directory: finalDir });
			broadcast('lishs:finalize', { lishID, directory: finalDir });
			return { success: true };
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
			else console.warn(`[Move] ${lishID.slice(0, 8)}: the item was replaced or deleted during its final move (${code})`);
			return { success: false };
		} finally {
			currentMove.end();
			// An item added meanwhile may be busy with work of its own. A verification can wait for the end of a network restart.
			if (getBusyReason(lishID) === 'moving') verificationQueue.includes(lishID) ? setBusy(lishID, 'verifying') : clearBusy(lishID);
			if (currentMove.isCurrent()) broadcast('lishs:move:status', { lishID, moving: false });
		}
	}

	async function importManifest(lish: ILISH, downloadPath: string, opts?: ImportManifestOptions): Promise<ImportLISHResponse> {
		return runMutation(() => importManifestAdmitted(lish, downloadPath, opts));
	}

	async function importManifestAdmitted(lish: ILISH, downloadPath: string, opts?: ImportManifestOptions): Promise<ImportLISHResponse> {
		return importCommon(lish, downloadPath, opts);
	}

	/** Whether what the changes store is about to be wiped, or the backend is to end. A network restart lets them finish instead. */
	let closing = false;

	async function pauseMutations(): Promise<void> {
		closing = true;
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
		closing = false;
		mutationAdmission.open();
		processVerificationQueue();
	}

	return { list, get, exportToFile, exportAllToFile, backup, create, delete: del, importFromFile, importFromJSON, importFromURL, answerUnverified, parseFromFile, parseFromJSON, parseFromURL, inspectFile, inspectFileChecksums, verify, verifyAll, stopVerify, stopVerifyAll, cancelVerifyAll, stopCreate, stopAllCreates, move, startVerification, resumePendingVerifications, finalizeDownload, finalizeDownloadAdmitted, isFinalMoveWaiting, importManifest, importManifestAdmitted, pauseMutations, pauseForNetworkRestart, resumeMutations, runMutation };
}
