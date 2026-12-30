import { writable, derived, get } from 'svelte/store';
import { eachProgress, type ILISHDetail, type ILISHSummary, type LISHChecks } from '@shared';
import { api } from './api.ts';
import { formatSize } from './utils.ts';
import { navigateBack } from './navigation.ts';
import { addNotification } from './notifications.ts';
import { tt, translateErrorCode } from './language.ts';
export type DownloadStatus = 'downloading' | 'uploading' | 'downloading-uploading' | 'idling' | 'verifying' | 'pending-verification' | 'moving' | 'allocating' | 'error' | 'retrying';
export type EnabledMode = 'disabled' | 'download' | 'upload' | 'both';
// Download Data Types
export type DownloadFileType = 'file' | 'directory';
export interface DownloadFileData {
	id: number;
	name: string;
	type: DownloadFileType;
	progress: number;
	size: string;
	rawSize: number;
	totalChunks: number;
	verifiedChunks: number;
	downloadedSize?: string;
	// Per-file ALLOCATION progress — shown instead of `progress` only while the LISH
	// status is 'allocating'. Kept separate so allocation display never destroys the
	// real download progress of files that receive no further progress events.
	allocProgress?: number;
}
export interface PeerDetail {
	peerID: string;
	connectionType: 'DIRECT' | 'RELAY' | 'DCUtR';
	downloadSpeed: number;
	uploadSpeed: number;
	totalDownloaded: number;
	totalUploaded: number;
	currentFile?: string;
	connectedAt: number;
	lastActivity: number;
	stale: boolean;
	havePercent?: number;
}
export interface DownloadData {
	id: string;
	name: string;
	description?: string | undefined;
	/** Peer ID whose manifest signature the backend verified; absent for an unsigned item. */
	publisher?: string | undefined;
	/** What checking the manifest signature found; absent until the backend has sent the item itself. */
	checks?: LISHChecks | undefined;
	directory?: string | undefined;
	progress: number;
	size: string;
	rawTotalSize: number;
	downloadedSize?: string;
	status: DownloadStatus;
	/** A verification that runs or waits for its turn, also while `status` shows something else. */
	verification?: 'verifying' | 'pending-verification' | undefined;
	downloadEnabled: boolean;
	uploadEnabled: boolean;
	downloadPeers: number;
	uploadPeers: number;
	downloadSpeed: string;
	rawDownloadSpeed: number;
	uploadSpeed: string;
	rawUploadSpeed: number;
	files: DownloadFileData[];
	/** How many files and directories the LISH lists, known also while `files` are not. */
	entryCount: number;
	verifiedChunks: number;
	totalChunks: number;
	chunkSize: number;
	totalUploadedBytes: number;
	totalDownloadedBytes: number;
	errorCode?: string | undefined;
	errorMessage?: string | undefined;
	recoveryRetryCount?: number | undefined;
	recoveryNextAt?: number | undefined;
	retryErrorCode?: string | undefined;
	retryCount?: number | undefined;
	retryMaxRetries?: number | undefined;
}

export function computeEnabledMode(downloadEnabled: boolean, uploadEnabled: boolean): EnabledMode {
	if (downloadEnabled && uploadEnabled) return 'both';
	if (downloadEnabled) return 'download';
	if (uploadEnabled) return 'upload';
	return 'disabled';
}

/** Overall progress in percent. A LISH that lists entries but has no chunk (folders, empty files) has nothing left to fetch. */
function overallProgress(doneChunks: number, totalChunks: number, entries: number): number {
	if (totalChunks > 0) return Math.round((doneChunks / totalChunks) * 10000) / 100;
	return entries > 0 ? 100 : 0;
}

/** Progress of one file in percent. An empty file has nothing to fetch. */
function fileProgress(doneChunks: number, totalChunks: number): number {
	return overallProgress(doneChunks, totalChunks, 1);
}

//Convert a backend ILISHDetail to frontend DownloadData.
function detailToDownload(detail: Omit<ILISHDetail, 'checksumAlgo' | 'checks'> & { checks?: LISHChecks | undefined }): DownloadData {
	let nextID = 0;
	const files: DownloadFileData[] = detail.files.map(f => {
		const totalChunks = f.totalChunks > 0 ? f.totalChunks : Math.ceil(f.size / detail.chunkSize);
		const verifiedChunks = f.verifiedChunks ?? 0;
		const progress = fileProgress(verifiedChunks, totalChunks);
		const downloadedSize = totalChunks > 0 && verifiedChunks > 0 ? formatSize(Math.round((f.size * verifiedChunks) / totalChunks)) : '0 B';
		return {
			id: nextID++,
			name: f.path,
			type: 'file' as DownloadFileType,
			progress,
			size: formatSize(f.size),
			rawSize: f.size,
			totalChunks,
			verifiedChunks,
			downloadedSize,
		};
	});
	for (const d of detail.directories) files.push({ id: nextID++, name: d.path, type: 'directory', progress: 100, size: '-', rawSize: 0, totalChunks: 0, verifiedChunks: 0 });
	files.sort((a, b) => a.name.localeCompare(b.name));
	const progress = overallProgress(detail.verifiedChunks, detail.totalChunks, files.length);
	const downloadedSize = detail.totalSize > 0 && detail.verifiedChunks > 0 ? formatSize(Math.round((detail.totalSize * detail.verifiedChunks) / detail.totalChunks)) : '0 B';
	return {
		id: detail.id,
		name: detail.name ?? '-',
		description: detail.description,
		publisher: detail.publisher,
		checks: detail.checks,
		directory: detail.directory,
		progress,
		size: formatSize(detail.totalSize),
		rawTotalSize: detail.totalSize,
		downloadedSize,
		status: 'idling',
		downloadEnabled: false,
		uploadEnabled: false,
		downloadPeers: 0,
		uploadPeers: 0,
		downloadSpeed: '0 B/s',
		rawDownloadSpeed: 0,
		uploadSpeed: '0 B/s',
		rawUploadSpeed: 0,
		files,
		entryCount: files.length,
		verifiedChunks: detail.verifiedChunks,
		totalChunks: detail.totalChunks,
		chunkSize: detail.chunkSize,
		totalUploadedBytes: detail.totalUploadedBytes ?? 0,
		totalDownloadedBytes: detail.totalDownloadedBytes ?? 0,
	};
}

/** The row of a LISH from the list alone. What only the detail carries is `known` just from the events of this connection. */
function summaryToDownload(summary: ILISHSummary, known: DownloadData | undefined): DownloadData {
	const entryCount = summary.fileCount + summary.directoryCount;
	return {
		...detailToDownload({ ...summary, chunkSize: known?.chunkSize ?? 0, directory: directories.get(summary.id) ?? known?.directory, checks: known?.checks, files: [], directories: [] }),
		progress: overallProgress(summary.verifiedChunks, summary.totalChunks, entryCount),
		files: known?.files ?? [],
		entryCount,
	};
}

/** Add the detail to a row that the events may have changed since the list: what they say about the activity stays. */
function withDetail(row: DownloadData, detail: ILISHDetail): DownloadData {
	const { status, downloadEnabled, uploadEnabled, downloadPeers, uploadPeers, downloadSpeed, rawDownloadSpeed, uploadSpeed, rawUploadSpeed } = row;
	const merged = { ...row, ...detailToDownload(detail), status, downloadEnabled, uploadEnabled, downloadPeers, uploadPeers, downloadSpeed, rawDownloadSpeed, uploadSpeed, rawUploadSpeed };
	// During these two it is the progress of the move or of the allocation.
	if (status === 'moving' || status === 'allocating') merged.progress = row.progress;
	const allocation = allocations.get(row.id);
	if (status === 'allocating' && allocation) return withAllocation(merged, allocation);
	if (status !== 'moving') return merged;
	return withMove(merged, moves.get(row.id) ?? NOTHING_MOVED);
}

/** What an event says about a running move. */
interface MoveProgress {
	type: string;
	completedFiles: number;
	totalBytes: number;
	completedBytes: number;
	path?: string;
	fileBytes?: number;
	fileSize?: number;
}
const NOTHING_MOVED: MoveProgress = { type: 'file-list', completedFiles: 0, totalBytes: 0, completedBytes: 0 };

/**
 * Show the progress of a move in a row. The files move one after another in the order of the manifest,
 * which their ids follow, so one event tells about all of them, also those that moved before the connection.
 */
function withMove(row: DownloadData, move: MoveProgress): DownloadData {
	const percent = (done: number, total: number): number => (total > 0 ? Math.round((done / total) * 10000) / 100 : 0);
	const current = percent(move.fileBytes ?? 0, move.fileSize ?? 0);
	const files = row.files.map(f => (f.type === 'file' ? { ...f, progress: f.id < move.completedFiles ? 100 : f.name === move.path ? current : 0 } : f));
	return { ...row, progress: percent(move.completedBytes, move.totalBytes), files };
}

/** Show again how much of a row is downloaded, once its move is over. */
function withoutMove(row: DownloadData): DownloadData {
	const files = row.files.map(f => (f.type === 'file' ? { ...f, progress: fileProgress(f.verifiedChunks, f.totalChunks) } : f));
	return { ...row, progress: overallProgress(row.verifiedChunks, row.totalChunks, row.entryCount), files };
}

/** What an event says about a running allocation: the percentage of all of it and of the current file. */
interface AllocationProgress {
	fileDownloadedChunks?: number;
	allocatingFile?: string;
	allocatingFileProgress?: number;
}

/**
 * Show the progress of an allocation in a row; the files go in the order of the manifest, like in a move.
 * It has a field of its own and never overwrites the real download `progress`, or files that receive no
 * further progress events keep allocation placeholders (e.g. "0 B — 100%").
 */
function withAllocation(row: DownloadData, allocation: AllocationProgress): DownloadData {
	const current = row.files.find(f => f.name === allocation.allocatingFile);
	const files = current ? row.files.map(f => (f.type === 'file' ? { ...f, allocProgress: f.id < current.id ? 100 : f.id === current.id ? (allocation.allocatingFileProgress ?? 0) : 0 } : f)) : row.files;
	return { ...row, status: 'allocating', progress: allocation.fileDownloadedChunks ?? 0, files };
}

// Stores
// Statuses that should not be overridden by transfer events
function isStatusLocked(status: DownloadStatus): boolean {
	return status === 'verifying' || status === 'pending-verification' || status === 'moving' || status === 'allocating' || status === 'error' || status === 'retrying';
}

// Helper: compute combined status from download/upload activity flags and the verification behind them
function computeStatus(isDown: boolean, isUp: boolean, verification: DownloadData['verification']): DownloadStatus {
	if (isDown && isUp) return 'downloading-uploading';
	if (isDown) return 'downloading';
	if (isUp) return 'uploading';
	return verification ?? 'idling';
}

let handlersRegistered = false;
let currentDetailLISHID: string | null = null;
export const downloads = writable<DownloadData[]>([]);
export const downloadsLoading = writable<boolean>(true);
/** The running transfers of the current connection are in `downloads`. Until then the list can look idle. */
export const transfersLoaded = writable<boolean>(false);
let connection = 0;

/**
 * Call on every change of the connection: what is known about the transfers belongs to the previous one.
 * So does all that comes with the details, since the data may change or move while the connection is down.
 */
export function forgetTransfers(): void {
	connection++;
	moves.clear();
	allocations.clear();
	directories.clear();
	// The timers go together with what they would end, or it would never end.
	for (const timers of [downloadStaleTimeouts, uploadTimeouts, peerStaleTimeouts]) {
		for (const timer of timers.values()) clearTimeout(timer);
		timers.clear();
	}
	activeDownloads.clear();
	activeUploadLishs.clear();
	disabledDownloads.clear();
	peerDetails.set(new Map());
	peerSnapshotReceived.set(new Map());
	transfersLoaded.set(false);
	downloads.update(list => list.map(d => ({ ...d, directory: undefined, checks: undefined, chunkSize: 0, files: [] })));
}
export const peerDetails = writable<Map<string, PeerDetail[]>>(new Map());
export const peerSnapshotReceived = writable<Map<string, boolean>>(new Map());
export const transferStats = derived(downloads, $dl => {
	let dlPeers = 0,
		ulPeers = 0,
		dlSpeed = 0,
		ulSpeed = 0;
	for (const d of $dl) {
		dlPeers += d.downloadPeers;
		ulPeers += d.uploadPeers;
		dlSpeed += d.rawDownloadSpeed;
		ulSpeed += d.rawUploadSpeed;
	}
	return { downloadPeers: dlPeers, uploadPeers: ulPeers, downloadSpeed: dlSpeed, uploadSpeed: ulSpeed };
});
// Track which LISHs are actively downloading (by lishID → last progress timestamp)
const activeDownloads = new Map<string, number>();
// Track which LISHs are uploading (set by upload:progress, cleared by timeout)
const activeUploadLishs = new Set<string>();
// Timers that end a transfer, or drop its peers, when no event comes for a while
const downloadStaleTimeouts = new Map<string, ReturnType<typeof setTimeout>>();
const uploadTimeouts = new Map<string, ReturnType<typeof setTimeout>>();
const peerStaleTimeouts = new Map<string, ReturnType<typeof setTimeout>>();
// Track explicitly disabled downloads (prevents progress events from overriding disabled state)
const disabledDownloads = new Set<string>();

function stopTimer(timers: Map<string, ReturnType<typeof setTimeout>>, lishID: string): void {
	clearTimeout(timers.get(lishID));
	timers.delete(lishID);
}

export function setCurrentDetailLISHID(lishID: string | null): void {
	currentDetailLISHID = lishID;
}

/**
 * The reason a failure notification ends with. The notification already says that the download
 * failed, so the generic failure adds only its detail; its own translation would say it twice.
 */
function failureReason(code: string, detail?: string): string {
	return code === 'DOWNLOAD_ERROR' ? detail || code : translateErrorCode(code, detail);
}

/** Backend events that keep `downloads` and `peerDetails` up to date. */
const EVENTS = ['lishs:add', 'lishs:remove', 'lishs:verify', 'lishs:move', 'lishs:move:cleanup', 'lishs:move:status', 'lishs:move:progress', 'transfer.download:progress', 'transfer.download:disabled', 'transfer.download:enabled', 'transfer.download:complete', 'transfer.download:error', 'transfer.upload:progress', 'transfer.upload:disabled', 'transfer.upload:enabled', 'transfer.upload:stopped', 'transfer.upload:error', 'transfer.recovery:scheduled', 'transfer.recovery:attempting', 'transfer.recovery:recovered', 'transfer.download:retrying', 'transfer.download:resumed', 'transfer.peers'] as const;
/** How long the list waits for the confirmation of the events. */
const SUBSCRIBE_TIMEOUT_MS = 5000;
/** How long one request for a detail waits for its answer. */
const DETAIL_TIMEOUT_MS = 60_000;
/** How long the page waits for the details. Those that come later are added to the rows it already shows. */
const DETAILS_WAIT_MS = 10_000;
/** How many details are requested at a time. The desktop app queues 32 requests, and other pages need some of them. */
const DETAILS_AT_ONCE = 16;

/** LISHs whose detail is on its way and will be newer than any event before it. */
let awaitedDetails = new Set<string>();
/** The last event of each running move, for a row that waits for the list or for its files. */
const moves = new Map<string, MoveProgress>();
/** The same for each running allocation. */
const allocations = new Map<string, AllocationProgress>();
/** The last directory the events of this connection told of each LISH, for a row that waits for the list. */
const directories = new Map<string, string>();

/** Load the details into the rows of the list. One that fails is asked for once more. */
async function loadDetails(lishIDs: string[]): Promise<void> {
	const loadedFor = connection;
	const awaited = (awaitedDetails = new Set(lishIDs));
	let missing = lishIDs;
	for (let attempt = 0; attempt < 2 && missing.length > 0 && loadedFor === connection; attempt++) {
		const failed: string[] = [];
		const queue = missing.values();
		const worker = async (): Promise<void> => {
			for (const id of queue) {
				if (loadedFor !== connection) return;
				try {
					const detail = await api.call<ILISHDetail | null>('lishs.get', { lishID: id }, DETAIL_TIMEOUT_MS);
					if (loadedFor !== connection) return;
					awaited.delete(id);
					downloads.update(list => (detail ? list.map(d => (d.id === id ? withDetail(d, detail) : d)) : list.filter(d => d.id !== id)));
				} catch {
					failed.push(id);
				}
			}
		};
		await Promise.all(Array.from({ length: DETAILS_AT_ONCE }, worker));
		missing = failed;
	}
	awaited.clear();
	if (loadedFor === connection && missing.length > 0) console.error('Failed to load LISH details:', missing);
}

/**
 * Initialize download state: subscribe to events, load all details from backend.
 * Called from onConnected — may be called multiple times on reconnect.
 * Event handlers are registered once, subscriptions are sent on every connect.
 */
export async function initDownloads(): Promise<void> {
	// Register event handlers only once (they persist across reconnects)
	if (!handlersRegistered) {
		handlersRegistered = true;
		// lishs:add — new LISH created or imported (broadcast from backend)
		api.on('lishs:add', (detail: ILISHDetail) => {
			// It may be a LISH that is added again, to another directory than the earlier events told.
			if (detail.directory) directories.set(detail.id, detail.directory);
			else directories.delete(detail.id);
			// Adding stops the running download, and no event tells about that.
			allocations.delete(detail.id);
			downloads.update(list => {
				const idx = list.findIndex(d => d.id === detail.id);
				const entry = detailToDownload(detail);
				// If actively downloading (progress event within last 30s), preserve download state
				const lastProgress = activeDownloads.get(detail.id);
				const isActive = lastProgress && Date.now() - lastProgress < 30_000;
				if (idx >= 0) {
					const existing = list[idx]!;
					entry.verification = existing.verification;
					entry.status = existing.verification ?? 'idling';
					if (isActive || existing.status === 'downloading') {
						entry.status = 'downloading';
						entry.downloadPeers = existing.downloadPeers;
						entry.downloadSpeed = existing.downloadSpeed;
						entry.progress = existing.progress > entry.progress ? existing.progress : entry.progress;
						if (existing.downloadedSize !== undefined) entry.downloadedSize = existing.downloadedSize;
					}
					const updated = [...list];
					updated[idx] = entry;
					return updated;
				}
				// New entry — if active download, set status
				if (isActive) entry.status = 'downloading';
				addNotification(tt('downloads.lishAdded', { name: detail.name ?? detail.id }), 'info');
				return [entry, ...list];
			});
		});

		// lishs:remove — LISH deleted (broadcast from backend)
		api.on('lishs:remove', (data: { lishID: string }) => {
			if (currentDetailLISHID === data.lishID) navigateBack();
			downloads.update(list => list.filter(d => d.id !== data.lishID));
			activeDownloads.delete(data.lishID);
			activeUploadLishs.delete(data.lishID);
			disabledDownloads.delete(data.lishID);
			peerSnapshotReceived.update(map => {
				const m = new Map(map);
				m.delete(data.lishID);
				return m;
			});
		});

		// lishs:verify — verification progress (broadcast from backend)
		api.on(
			'lishs:verify',
			eachProgress((data: { lishID: string; filePath: string; verifiedChunks: number; done?: boolean; failed?: boolean; reset?: boolean; queued?: boolean; started?: boolean }) => {
				// console.log('[downloads] lishs:verify received:', data.filePath, 'verified:', data.verifiedChunks, 'done:', data.done);
				if (data.reset) return;
				if (data.queued || data.started) {
					const verification = data.queued ? 'pending-verification' : 'verifying';
					downloads.update(list =>
						list.map(d => {
							if (d.id !== data.lishID) return d;
							const busy = d.status === 'moving' || d.status === 'downloading' || d.status === 'downloading-uploading' || d.status === 'allocating';
							return { ...d, verification, status: busy ? d.status : verification };
						})
					);
					return;
				}
				if (data.done) {
					const lish = get(downloads).find(d => d.id === data.lishID);
					if (lish && !data.failed && lish.status !== 'moving' && lish.status !== 'downloading' && lish.status !== 'downloading-uploading' && lish.status !== 'allocating') addNotification(tt('downloads.verifyDone', { name: lish.name }), 'success');
					// Only this event ends a verification: what it already passed counts together with the files it
					// has not reached yet, so the progress can say 100 % long before.
					downloads.update(list =>
						list.map(d => {
							if (d.id !== data.lishID) return d;
							const status = d.status === 'verifying' || d.status === 'pending-verification' ? computeStatus(activeDownloads.has(d.id), activeUploadLishs.has(d.id), undefined) : d.status;
							return { ...d, status, verification: undefined };
						})
					);
					// Refresh from backend to restore correct per-file progress after verify.
					// Always apply fresh per-file state — a new downloader may have already started
					// (restartDownloadIfEnabled runs after verify done) and set status=downloading,
					// but only updates the currently-downloading file. Other files would otherwise
					// keep stale progress=100 from the prior transfer.download:complete event.
					api.lishs.get(data.lishID).then(detail => {
						if (!detail) return;
						// The activity stays: another one may have started since.
						downloads.update(list => list.map(d => (d.id === data.lishID ? withDetail(d, detail) : d)));
					});
					return;
				}
				downloads.update(list =>
					list.map(d => {
						if (d.id !== data.lishID || d.status === 'moving' || d.status === 'downloading' || d.status === 'downloading-uploading' || d.status === 'allocating') return d;
						// Without its files the row keeps what the list said until the detail comes.
						if (d.files.length === 0) return { ...d, status: 'verifying' as DownloadStatus };
						let overallVerified = 0;
						const files = d.files.map(f => {
							const fVerified = f.name === data.filePath ? data.verifiedChunks : f.verifiedChunks;
							overallVerified += fVerified;
							if (f.name !== data.filePath) return f;
							const fileProgress = f.totalChunks > 0 ? Math.round((fVerified / f.totalChunks) * 10000) / 100 : 0;
							const downloadedSize = f.totalChunks > 0 ? formatSize(Math.round((f.rawSize * fVerified) / f.totalChunks)) : '0 B';
							return { ...f, verifiedChunks: fVerified, progress: fileProgress, downloadedSize };
						});
						const progress = overallProgress(overallVerified, d.totalChunks, files.length);
						const downloadedSize = d.totalChunks > 0 ? formatSize(Math.round((d.rawTotalSize * overallVerified) / d.totalChunks)) : '0 B';
						return { ...d, verifiedChunks: overallVerified, status: 'verifying' as DownloadStatus, progress, files, downloadedSize };
					})
				);
			})
		);

		// Cleanup failure does not invalidate the committed destination.
		api.on('lishs:move:cleanup', (data: { lishID: string; warnings?: { retainedPath?: string }[] }) => {
			const lish = get(downloads).find(d => d.id === data.lishID);
			if (!lish) return;
			const paths = [...new Set((data.warnings ?? []).map(warning => warning.retainedPath).filter((path): path is string => typeof path === 'string' && path.length > 0))];
			const message = [tt('downloads.moveCleanupWarning', { name: lish.name }), ...paths.map(path => tt('downloads.moveRetainedPath', { path }))].join('\n');
			addNotification(message, 'warning');
		});

		api.on('lishs:move', (data: { lishID: string; directory: string }) => {
			directories.set(data.lishID, data.directory);
			const lish = get(downloads).find(d => d.id === data.lishID);
			if (lish) addNotification(tt('downloads.moveSuccess', { name: lish.name }), 'success');
			downloads.update(list =>
				list.map(d => {
					if (d.id !== data.lishID) return d;
					return { ...d, directory: data.directory };
				})
			);
		});

		// lishs:move:status — moving status change (broadcast from backend to all clients)
		api.on('lishs:move:status', (data: { lishID: string; moving: boolean }) => {
			moves.delete(data.lishID);
			downloads.update(list =>
				list.map(d => {
					if (d.id !== data.lishID) return d;
					// A move that failed changed nothing, so nothing else would replace its progress.
					return data.moving ? { ...d, status: 'moving' as DownloadStatus } : { ...withoutMove(d), status: computeStatus(activeDownloads.has(d.id), activeUploadLishs.has(d.id), d.verification) };
				})
			);
		});

		// lishs:move:progress — update move progress percentage (byte-weighted) + per-file progress
		api.on(
			'lishs:move:progress',
			eachProgress((data: MoveProgress & { lishID: string }) => {
				if (data.type !== 'file-list' && data.type !== 'file' && data.type !== 'chunk') return;
				moves.set(data.lishID, data);
				downloads.update(list => list.map(d => (d.id === data.lishID ? withMove(d, data) : d)));
			})
		);

		// transfer.download:progress — with stale timeout to reset peers/speed
		api.on('transfer.download:progress', (data: { lishID: string; downloadedChunks: number; totalChunks: number; peers: number; totalDownloadedBytes: number; bytesPerSecond?: number; filePath?: string; fileDownloadedChunks?: number; allocatingFile?: string; allocatingFileProgress?: number; resetFiles?: boolean }) => {
			// Allocating signal — always process (even if disabled — clears stale disabled state)
			if (data.filePath === '__allocating__') {
				disabledDownloads.delete(data.lishID);
				// Clear stale timeout — allocation can take minutes on Docker overlay2
				const prevTimer = downloadStaleTimeouts.get(data.lishID);
				if (prevTimer) {
					clearTimeout(prevTimer);
					downloadStaleTimeouts.delete(data.lishID);
				}
				allocations.set(data.lishID, data);
				downloads.update(list => list.map(d => (d.id !== data.lishID || (d.status !== 'allocating' && d.status !== 'retrying' && d.status !== 'error' && isStatusLocked(d.status)) ? d : withAllocation(d, data))));
				return;
			}
			allocations.delete(data.lishID);
			// Verifying signal (file deletion recovery — backend verifies all checksums)
			if (data.filePath === '__verifying__') {
				disabledDownloads.delete(data.lishID);
				const prevTimer = downloadStaleTimeouts.get(data.lishID);
				if (prevTimer) {
					clearTimeout(prevTimer);
					downloadStaleTimeouts.delete(data.lishID);
				}
				downloads.update(list =>
					list.map(d => {
						if (d.id !== data.lishID) return d;
						const progress = data.totalChunks > 0 ? Math.round((data.downloadedChunks / data.totalChunks) * 10000) / 100 : 0;
						return { ...d, status: 'verifying' as DownloadStatus, progress };
					})
				);
				return;
			}
			if (data.peers > 0) activeDownloads.set(data.lishID, Date.now());
			else activeDownloads.delete(data.lishID);
			const hasPeers = data.peers > 0;
			downloads.update(list =>
				list.map(d => {
					if (d.id !== data.lishID) return d;
					// Skip updates when status is locked — except allocating→downloading transition
					// (allocating ends when backend sends normal progress without __allocating__ filePath)
					if (isStatusLocked(d.status) && !(d.status === 'allocating' && data.filePath !== '__allocating__')) return d;
					const progress = overallProgress(data.downloadedChunks, data.totalChunks, d.entryCount);
					const downloadedSize = d.rawTotalSize > 0 && data.totalChunks > 0 ? formatSize(Math.round((d.rawTotalSize * data.downloadedChunks) / data.totalChunks)) : '?';
					const downloadSpeed = data.bytesPerSecond ? formatSize(data.bytesPerSecond) + '/s' : data.peers === 0 ? '0 B/s' : d.downloadSpeed;
					const status = computeStatus(hasPeers, activeUploadLishs.has(data.lishID), d.verification);
					let files = d.files;
					// Leaving allocation — drop the per-file allocation overlay so rows show real progress again.
					if (d.status === 'allocating')
						files = files.map(f => {
							if (f.allocProgress == null) return f;
							const { allocProgress: _alloc, ...rest } = f;
							return rest;
						});
					if (data.filePath && data.fileDownloadedChunks != null) {
						files = files.map(f => {
							if (f.name !== data.filePath) return f;
							const fVerified = data.fileDownloadedChunks!;
							const fileProgress = f.totalChunks > 0 ? Math.round((fVerified / f.totalChunks) * 10000) / 100 : 0;
							const fDownloadedSize = f.totalChunks > 0 ? formatSize(Math.round((f.rawSize * fVerified) / f.totalChunks)) : '0 B';
							return { ...f, verifiedChunks: fVerified, progress: fileProgress, downloadedSize: fDownloadedSize };
						});
					}
					const rawDownloadSpeed = data.bytesPerSecond ?? 0;
					return { ...d, status, progress, downloadedSize, downloadPeers: data.peers, downloadSpeed, rawDownloadSpeed, totalChunks: data.totalChunks, verifiedChunks: data.downloadedChunks, totalDownloadedBytes: data.totalDownloadedBytes, files };
				})
			);
			// Session boundary (peers gone — final emit of a download session): per-file events
			// only cover the file being downloaded at each reporter tick, so a file that completes
			// entirely between two ticks keeps a stale row. Resync rows from the DB snapshot now —
			// the session is idle, so no live per-file event can race this fetch.
			if (data.peers === 0) {
				const entry = get(downloads).find(d => d.id === data.lishID);
				const rowSum = entry?.files.reduce((s, f) => s + (f.type === 'file' ? f.verifiedChunks : 0), 0);
				if (entry && !awaitedDetails.has(entry.id) && !isStatusLocked(entry.status) && rowSum !== data.downloadedChunks) {
					api.lishs.get(data.lishID).then(detail => {
						if (!detail) return;
						const fresh = detailToDownload(detail);
						downloads.update(list => list.map(d => (d.id === data.lishID && !isStatusLocked(d.status) ? { ...d, files: fresh.files } : d)));
					});
				}
			}
			// Reset stale timer — if no progress in 10s, clear speed/peers
			const prev = downloadStaleTimeouts.get(data.lishID);
			if (prev) clearTimeout(prev);
			downloadStaleTimeouts.set(
				data.lishID,
				setTimeout(() => {
					downloadStaleTimeouts.delete(data.lishID);
					activeDownloads.delete(data.lishID);
					downloads.update(list =>
						list.map(d => {
							if (d.id !== data.lishID) return d;
							const status = isStatusLocked(d.status) ? d.status : computeStatus(false, activeUploadLishs.has(data.lishID), d.verification);
							return { ...d, downloadPeers: 0, downloadSpeed: '0 B/s', rawDownloadSpeed: 0, status };
						})
					);
					peerDetails.update(map => {
						const m = new Map(map);
						m.delete(data.lishID);
						return m;
					});
				}, 10000)
			);
		});

		// transfer.download:disabled
		api.on('transfer.download:disabled', (data: { lishID: string }) => {
			disabledDownloads.add(data.lishID);
			activeDownloads.delete(data.lishID);
			allocations.delete(data.lishID);
			downloads.update(list =>
				list.map(d => {
					if (d.id !== data.lishID) return d;
					const status = isStatusLocked(d.status) ? d.status : computeStatus(false, activeUploadLishs.has(data.lishID), d.verification);
					return { ...d, status, downloadEnabled: false, downloadSpeed: '0 B/s', rawDownloadSpeed: 0, downloadPeers: 0 };
				})
			);
		});

		// transfer.download:enabled — set flag and clear error state if present
		api.on('transfer.download:enabled', (data: { lishID: string }) => {
			disabledDownloads.delete(data.lishID);
			downloads.update(list =>
				list.map(d => {
					if (d.id !== data.lishID) return d;
					return { ...d, downloadEnabled: true, ...(d.status === 'error' ? { status: d.verification ?? ('idling' as DownloadStatus), errorCode: undefined, errorMessage: undefined } : {}), recoveryRetryCount: undefined, recoveryNextAt: undefined };
				})
			);
		});

		// transfer.download:complete
		api.on('transfer.download:complete', (data: { downloadDir: string; lishID: string; totalDownloadedBytes: number; name?: string }) => {
			directories.set(data.lishID, data.downloadDir);
			disabledDownloads.delete(data.lishID);
			activeDownloads.delete(data.lishID);
			const lish = get(downloads).find(d => d.id === data.lishID);
			if (lish) addNotification(tt('downloads.downloadComplete', { name: lish.name }), 'success');
			downloads.update(list =>
				list.map(d => {
					if (d.id !== data.lishID) return d;
					const status = isStatusLocked(d.status) ? d.status : computeStatus(false, activeUploadLishs.has(data.lishID), d.verification);
					const files = d.files.map(f => (f.type !== 'file' ? f : { ...f, verifiedChunks: f.totalChunks, progress: 100, downloadedSize: formatSize(f.rawSize) }));
					return { ...d, status, progress: 100, verifiedChunks: d.totalChunks, downloadedSize: d.size, directory: data.downloadDir, totalDownloadedBytes: data.totalDownloadedBytes, files };
				})
			);
			peerDetails.update(map => {
				const m = new Map(map);
				m.delete(data.lishID);
				return m;
			});
		});

		// transfer.download:error
		api.on('transfer.download:error', (data: { error: string; errorDetail?: string; lishID: string }) => {
			const lish = get(downloads).find(d => d.id === data.lishID);
			if (lish) addNotification(tt('downloads.downloadError', { name: lish.name, error: failureReason(data.error, data.errorDetail) }), 'error');
			disabledDownloads.add(data.lishID);
			activeDownloads.delete(data.lishID);
			allocations.delete(data.lishID);
			downloads.update(list =>
				list.map(d => {
					if (d.id !== data.lishID) return d;
					return { ...d, status: 'error' as DownloadStatus, downloadEnabled: false, downloadPeers: 0, downloadSpeed: '0 B/s', rawDownloadSpeed: 0, errorCode: data.error, errorMessage: data.errorDetail || data.error };
				})
			);
			peerDetails.update(map => {
				const m = new Map(map);
				m.delete(data.lishID);
				return m;
			});
		});

		// transfer.upload:progress — with stale timeout
		api.on('transfer.upload:progress', (data: { lishID: string; uploadedChunks: number; bytesPerSecond: number; peers: number; totalUploadedBytes: number }) => {
			// A chunk already on its way when the upload was switched off still reports its progress.
			const off = get(downloads).find(d => d.id === data.lishID)?.uploadEnabled === false;
			if (!off) activeUploadLishs.add(data.lishID);
			downloads.update(list =>
				list.map(d => {
					if (d.id !== data.lishID) return d;
					const { totalUploadedBytes } = data;
					if (off) return { ...d, totalUploadedBytes };
					const uploadSpeed = formatSize(data.bytesPerSecond) + '/s';
					const isDown = d.status === 'downloading' || d.status === 'downloading-uploading' || activeDownloads.has(data.lishID);
					const status = isStatusLocked(d.status) ? d.status : computeStatus(isDown, true, d.verification);
					return { ...d, status, uploadPeers: data.peers, uploadSpeed, rawUploadSpeed: data.bytesPerSecond, totalUploadedBytes };
				})
			);
			if (off) return;
			// Each event tells about a whole chunk, and a slow peer takes long to get one. Without an event
			// only the speed is out of date; the end comes with transfer.upload:stopped.
			stopTimer(uploadTimeouts, data.lishID);
			uploadTimeouts.set(
				data.lishID,
				setTimeout(() => {
					uploadTimeouts.delete(data.lishID);
					downloads.update(list => list.map(d => (d.id === data.lishID ? { ...d, uploadSpeed: '0 B/s', rawUploadSpeed: 0 } : d)));
				}, 15000)
			);
		});

		// transfer.upload:disabled
		api.on('transfer.upload:disabled', (data: { lishID: string }) => {
			activeUploadLishs.delete(data.lishID);
			downloads.update(list =>
				list.map(d => {
					if (d.id !== data.lishID) return d;
					const status = isStatusLocked(d.status) ? d.status : computeStatus(activeDownloads.has(data.lishID), false, d.verification);
					return { ...d, status, uploadEnabled: false, uploadSpeed: '0 B/s', rawUploadSpeed: 0, uploadPeers: 0 };
				})
			);
			peerDetails.update(map => {
				const m = new Map(map);
				m.delete(data.lishID);
				return m;
			});
		});

		// transfer.upload:enabled — set flag and clear error state if present
		api.on('transfer.upload:enabled', (data: { lishID: string }) => {
			downloads.update(list =>
				list.map(d => {
					if (d.id !== data.lishID) return d;
					return { ...d, uploadEnabled: true, ...(d.status === 'error' ? { status: d.verification ?? ('idling' as DownloadStatus), errorCode: undefined, errorMessage: undefined } : {}), recoveryRetryCount: undefined, recoveryNextAt: undefined };
				})
			);
		});

		// transfer.upload:error — I/O error during upload (e.g. source directory missing)
		api.on('transfer.upload:error', (data: { lishID: string; error: string; errorDetail?: string }) => {
			const lish = get(downloads).find(d => d.id === data.lishID);
			if (lish) addNotification(tt('downloads.downloadError', { name: lish.name, error: failureReason(data.error, data.errorDetail) }), 'error');
			activeUploadLishs.delete(data.lishID);
			downloads.update(list =>
				list.map(d => {
					if (d.id !== data.lishID) return d;
					return { ...d, status: 'error' as DownloadStatus, uploadEnabled: false, uploadPeers: 0, uploadSpeed: '0 B/s', rawUploadSpeed: 0, errorCode: data.error, errorMessage: data.errorDetail || data.error };
				})
			);
			peerDetails.update(map => {
				const m = new Map(map);
				m.delete(data.lishID);
				return m;
			});
		});

		// transfer.recovery:scheduled — recovery timer started/rescheduled
		api.on('transfer.recovery:scheduled', (data: { lishID: string; delayMs: number; retryCount: number }) => {
			downloads.update(list =>
				list.map(d => {
					if (d.id !== data.lishID) return d;
					return { ...d, recoveryRetryCount: data.retryCount, recoveryNextAt: Date.now() + data.delayMs };
				})
			);
		});

		// transfer.recovery:attempting — recovery attempt in progress
		api.on('transfer.recovery:attempting', (data: { lishID: string }) => {
			downloads.update(list =>
				list.map(d => {
					if (d.id !== data.lishID) return d;
					return { ...d, recoveryNextAt: 0 };
				})
			);
		});

		// transfer.recovery:recovered — recovery succeeded
		api.on('transfer.recovery:recovered', (data: { lishID: string }) => {
			const lish = get(downloads).find(d => d.id === data.lishID);
			if (lish) addNotification(tt('downloads.recoverySuccess', { name: lish.name }), 'success');
			downloads.update(list =>
				list.map(d => {
					if (d.id !== data.lishID) return d;
					return { ...d, recoveryRetryCount: undefined, recoveryNextAt: undefined };
				})
			);
		});

		// transfer.download:retrying — inline write retry in progress
		api.on('transfer.download:retrying', (data: { lishID: string; errorCode: string; errorDetail?: string; retryCount: number; maxRetries: number }) => {
			downloads.update(list =>
				list.map(d => {
					if (d.id !== data.lishID) return d;
					return { ...d, status: 'retrying' as DownloadStatus, retryErrorCode: data.errorCode, retryCount: data.retryCount, retryMaxRetries: data.maxRetries };
				})
			);
		});

		// transfer.download:resumed — inline retry succeeded, back to downloading
		api.on('transfer.download:resumed', (data: { lishID: string }) => {
			// Refresh per-file progress from backend (verify may have changed chunk states)
			api.lishs.get(data.lishID).then((detail: any) => {
				if (!detail) return;
				const fresh = detailToDownload(detail);
				downloads.update(list =>
					list.map(d => {
						if (d.id !== data.lishID) return d;
						return { ...d, ...fresh, status: d.downloadEnabled ? ('downloading' as DownloadStatus) : (d.verification ?? ('idling' as DownloadStatus)), retryErrorCode: undefined, retryCount: undefined, retryMaxRetries: undefined, downloadEnabled: d.downloadEnabled, uploadEnabled: d.uploadEnabled };
					})
				);
			});
		});

		// transfer.upload:stopped — peer disconnected, upload stream ended (NOT user action)
		// Debounce: downloader closes stream between batches and reopens ~10s later.
		// Only reset to idling if no upload:progress arrives within 20s.
		api.on('transfer.upload:stopped', (data: { lishID: string }) => {
			const prev = uploadTimeouts.get(data.lishID);
			if (prev) clearTimeout(prev);
			uploadTimeouts.set(
				data.lishID,
				setTimeout(() => {
					activeUploadLishs.delete(data.lishID);
					uploadTimeouts.delete(data.lishID);
					downloads.update(list =>
						list.map(d => {
							if (d.id !== data.lishID) return d;
							const status = isStatusLocked(d.status) ? d.status : computeStatus(activeDownloads.has(data.lishID), false, d.verification);
							return { ...d, uploadSpeed: '0 B/s', rawUploadSpeed: 0, uploadPeers: 0, status };
						})
					);
					peerDetails.update(map => {
						const m = new Map(map);
						m.delete(data.lishID);
						return m;
					});
				}, 20000)
			);
		});

		// transfer.peers — per-peer details (1s interval, on-demand via subscribePeers)
		api.on('transfer.peers', (data: { lishID: string; peers: PeerDetail[] }) => {
			peerSnapshotReceived.update(map => {
				const m = new Map(map);
				m.set(data.lishID, true);
				return m;
			});
			peerDetails.update(map => {
				const m = new Map(map);
				m.set(data.lishID, data.peers);
				return m;
			});
			const prev = peerStaleTimeouts.get(data.lishID);
			if (prev) clearTimeout(prev);
			peerStaleTimeouts.set(
				data.lishID,
				setTimeout(() => {
					peerStaleTimeouts.delete(data.lishID);
					peerDetails.update(map => {
						const m = new Map(map);
						m.delete(data.lishID);
						return m;
					});
				}, 30000)
			);
		});
	}
	const loadedFor = connection;
	// Subscribe on every connect (backend has fresh subscribedEvents after reconnect), and before the
	// list is read: a change made between the two would otherwise never arrive. Without a confirmation
	// the list still loads, only the transfers in it stay unconfirmed.
	const subscribed = await api.call<boolean>('events.subscribe', { events: [...EVENTS] }, SUBSCRIBE_TIMEOUT_MS).catch(() => false);
	// Reload data on every connect
	downloadsLoading.set(true);
	let listed = false;
	try {
		const { items: summaries, verifying, pendingVerification, moving, uploadEnabled, downloadEnabled } = await api.lishs.list(undefined, 'desc');
		const ulSet = new Set(uploadEnabled);
		const dlSet = new Set(downloadEnabled);
		const known = new Map(get(downloads).map(d => [d.id, d]));
		// Stored before anything else is awaited, so every event after the list finds the row it changes.
		downloads.set(
			summaries.map(summary => {
				let entry = summaryToDownload(summary, known.get(summary.id));
				entry.uploadEnabled = ulSet.has(summary.id);
				entry.downloadEnabled = dlSet.has(summary.id);
				entry.verification = summary.id === verifying ? 'verifying' : pendingVerification.includes(summary.id) ? 'pending-verification' : undefined;
				if (moving.includes(summary.id)) {
					entry = withMove(entry, moves.get(summary.id) ?? NOTHING_MOVED);
					entry.status = 'moving';
				} else if (entry.verification) entry.status = entry.verification;
				else if (allocations.has(summary.id)) entry = withAllocation(entry, allocations.get(summary.id)!);
				if (summary.errorCode) {
					// It stays stored while the LISH is moved or verified, and must not hide that.
					if (entry.status === 'idling') entry.status = 'error';
					entry.errorCode = summary.errorCode;
					entry.errorMessage = summary.errorDetail;
				}
				return entry;
			})
		);
		listed = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([loadDetails(summaries.map(summary => summary.id)), new Promise<void>(resolve => (timer = setTimeout(resolve, DETAILS_WAIT_MS)))]);
		clearTimeout(timer);
	} catch (err) {
		console.error('Failed to load LISH list:', err);
		downloads.set([]);
	} finally {
		downloadsLoading.set(false);
	}

	// Restore transfer states after F5/reconnect
	// Status = actual activity (peers > 0 only), enabled flags already set from lishs.list()
	try {
		const transfers = (await api.call('transfer.getActiveTransfers', {})) as { lishID: string; type: string; peers: number; bytesPerSecond: number }[];
		if (loadedFor !== connection) return;
		if (transfers?.length) {
			// So that an event about one direction does not end the other one in the row.
			for (const { lishID, type, peers } of transfers) {
				if (peers === 0) continue;
				// The answer is newer than any event before it, whose timer would end the transfer.
				if (type === 'downloading') {
					activeDownloads.set(lishID, Date.now());
					stopTimer(downloadStaleTimeouts, lishID);
				}
				if (type === 'uploading') {
					activeUploadLishs.add(lishID);
					stopTimer(uploadTimeouts, lishID);
				}
			}
			downloads.update(list =>
				list.map(d => {
					const mine = transfers.filter(t => t.lishID === d.id);
					const ul = mine.find(t => t.type === 'uploading');
					const dl = mine.find(t => t.type === 'downloading');
					// A download still zero-filling files reports 'allocating' (no peers yet) — surface it
					// directly so a reconnect during allocation shows "allocating", not idle.
					const isAllocating = mine.some(t => t.type === 'allocating');
					// Only show as active when peers are actually connected
					const isActiveDown = !!dl && dl.peers > 0;
					const isActiveUp = !!ul && ul.peers > 0;
					const status: DownloadStatus = isAllocating ? 'allocating' : computeStatus(isActiveDown, isActiveUp, d.verification);
					return {
						...d,
						...(status !== 'idling' && (!isStatusLocked(d.status) || (isAllocating && d.status === 'error')) ? { status } : {}),
						...(dl ? { downloadPeers: dl.peers, downloadSpeed: dl.bytesPerSecond ? formatSize(dl.bytesPerSecond) + '/s' : d.downloadSpeed, rawDownloadSpeed: dl.bytesPerSecond ?? 0 } : {}),
						...(ul ? { uploadPeers: ul.peers, uploadSpeed: formatSize(ul.bytesPerSecond) + '/s', rawUploadSpeed: ul.bytesPerSecond ?? 0 } : {}),
					};
				})
			);
		}
		transfersLoaded.set(listed && subscribed);
	} catch {
		/* transfer API may not exist on older backends */
	}
}

/** Reset verify state for a LISH in the downloads store (set all to 0, status to pending-verification). Skips if actively downloading. */
export function resetVerifyState(lishID: string): void {
	downloads.update(list =>
		list.map(d => {
			if (d.id !== lishID) return d;
			if (d.status === 'downloading' || d.status === 'downloading-uploading' || d.status === 'uploading' || d.status === 'allocating') return d;
			const files = d.files.map(f => (f.type !== 'file' ? f : { ...f, verifiedChunks: 0, progress: 0, downloadedSize: '0 B' }));
			return { ...d, verifiedChunks: 0, progress: 0, status: 'pending-verification' as DownloadStatus, files, downloadedSize: '0 B', errorCode: undefined, errorMessage: undefined };
		})
	);
}
/** Clear error state for a LISH (called when user acknowledges error or retries). */
export function clearError(lishID: string): void {
	downloads.update(list =>
		list.map(d => {
			if (d.id !== lishID || d.status !== 'error') return d;
			return { ...d, status: d.verification ?? ('idling' as DownloadStatus), errorCode: undefined, errorMessage: undefined };
		})
	);
}

/**
 * Add a catalog entry to the downloads store as an active "downloading" entry.
 * Called when catalog.startDownload returns status 'downloading'.
 */
export function addCatalogDownload(entry: { lishID: string; name: string; totalSize?: number; fileCount?: number }): void {
	activeDownloads.set(entry.lishID, Date.now());
	const existing = get(downloads);
	if (existing.some(d => d.id === entry.lishID)) return; // already tracked
	const dl: DownloadData = {
		id: entry.lishID,
		name: entry.name,
		progress: 0,
		size: entry.totalSize ? formatSize(entry.totalSize) : '?',
		rawTotalSize: entry.totalSize ?? 0,
		downloadedSize: '0 B',
		status: 'downloading',
		downloadEnabled: true,
		uploadEnabled: false,
		downloadPeers: 0,
		uploadPeers: 0,
		downloadSpeed: '-',
		rawDownloadSpeed: 0,
		uploadSpeed: '-',
		rawUploadSpeed: 0,
		files: [],
		entryCount: 0,
		verifiedChunks: 0,
		totalChunks: 0,
		chunkSize: 0,
		totalUploadedBytes: 0,
		totalDownloadedBytes: 0,
	};
	downloads.update(list => [dl, ...list]);
}

// Table columns definition
export const DOWNLOAD_TABLE_COLUMNS = '1fr 5vw 11vw 9vw 8vw 7vw 7vw 5vw 11vw';
// Toolbar action IDs for download detail view
export type DownloadToolbarActionID = 'back' | 'copy-lish-id' | 'open-directory' | 'toggle-download' | 'toggle-upload' | 'find-peers' | 'verify' | 'stop-verify' | 'export' | 'move' | 'delete';
export interface DownloadToolbarAction {
	id: DownloadToolbarActionID;
	icon: string | ((downloadPaused: boolean, uploadPaused: boolean) => string);
	getLabel: (t: (key: string) => string, downloadPaused: boolean, uploadPaused: boolean) => string;
}
export const DOWNLOAD_TOOLBAR_ACTIONS: DownloadToolbarAction[] = [
	{ id: 'back', icon: '/img/back.svg', getLabel: (t): string => t('common.back') },
	{ id: 'copy-lish-id', icon: '/img/copy.svg', getLabel: (t): string => t('common.copyLishID') },
	{ id: 'open-directory', icon: '/img/directory.svg', getLabel: (t): string => t('common.openDirectory') },
	{ id: 'toggle-download', icon: (dp): string => (dp ? '/img/play.svg' : '/img/pause.svg'), getLabel: (t, dp): string => (dp ? t('downloads.enableDownload') : t('downloads.disableDownload')) },
	{ id: 'toggle-upload', icon: (_dp, up): string => (up ? '/img/play.svg' : '/img/pause.svg'), getLabel: (t, _dp, up): string => (up ? t('downloads.enableUpload') : t('downloads.disableUpload')) },
	{ id: 'find-peers', icon: '/img/search.svg', getLabel: (t): string => t('downloads.findPeers') },
	{ id: 'verify', icon: '/img/check.svg', getLabel: (t): string => t('downloads.verify') },
	{ id: 'stop-verify', icon: '/img/cross.svg', getLabel: (t): string => t('downloads.stopVerify') },
	{ id: 'export', icon: '/img/upload.svg', getLabel: (t): string => t('common.export') },
	{ id: 'move', icon: '/img/move.svg', getLabel: (t): string => t('downloads.moveData') },
	{ id: 'delete', icon: '/img/del.svg', getLabel: (t): string => t('common.delete') },
];

/** Result of {@link handleDownloadToolbarAction}: whether it was handled internally plus which UI follow-up (if any) the caller must perform. */
export interface IDownloadToolbarActionResult {
	handled: boolean;
	needsBack?: boolean;
	needsDelete?: boolean;
	needsExport?: boolean;
	needsVerify?: boolean;
	needsMove?: boolean;
}

/**
 * Handle toolbar action for download detail
 * @returns true if action was handled internally, false if needs UI handling (e.g., onBack)
 */
export function handleDownloadToolbarAction(actionID: DownloadToolbarActionID): IDownloadToolbarActionResult {
	switch (actionID) {
		case 'back':
			return { handled: false, needsBack: true };
		case 'copy-lish-id':
			// Handled inside DownloadDetail (accesses lishID + clipboard).
			return { handled: true };
		case 'open-directory':
			// TODO: Implement open directory in file browser
			return { handled: true };
		case 'toggle-download':
			// TODO: Implement toggle pause/resume download
			return { handled: true };
		case 'toggle-upload':
			// TODO: Implement toggle pause/resume upload
			return { handled: true };
		case 'find-peers':
			// Action handled inside DownloadDetail (calls transfer.findPeers via API).
			return { handled: true };
		case 'verify':
			return { handled: false, needsVerify: true };
		case 'stop-verify':
			return { handled: true };
		case 'export':
			return { handled: false, needsExport: true };
		case 'move':
			return { handled: false, needsMove: true };
		case 'delete':
			return { handled: false, needsDelete: true };
		default:
			return { handled: false };
	}
}

/**
 * Delete a LISH and/or its data from the backend.
 * @param lishID - The LISH ID to delete
 * @param deleteLISH - Whether to delete the LISH entry from storage
 * @param deleteData - Whether to also delete the associated data directory
 * @returns true if deletion succeeded
 */
export async function deleteDownload(lishID: string, deleteLISH: boolean, deleteData: boolean): Promise<boolean> {
	try {
		const result = await api.lishs.delete(lishID, deleteLISH, deleteData);
		return result;
	} catch (err) {
		console.error('Failed to delete LISH:', err);
		return false;
	}
}

// Update the directory for a LISH in the downloads store.
export function updateDownloadDirectory(lishID: string, newDirectory: string): void {
	downloads.update(list => list.map(d => (d.id === lishID ? { ...d, directory: newDirectory } : d)));
}

// Set the moving status for a LISH in the downloads store.
export function setMovingStatus(lishID: string, moving: boolean): void {
	downloads.update(list => list.map(d => (d.id === lishID ? { ...d, status: moving ? ('moving' as DownloadStatus) : ('idling' as DownloadStatus) } : d)));
}
