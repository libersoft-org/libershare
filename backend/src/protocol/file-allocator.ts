import { resolve } from 'node:path';
import { CodedError, ErrorCodes, type IStoredLISH } from '@shared';
import { trace } from '../logger.ts';
import { openDataset, datasetPath, validateDatasetNamespace, type DatasetRoot, type SafeDataset } from '../lish/safe-dataset-files.ts';
import { checkDatasetSpace } from '../lish/dataset-space.ts';
import { datasetCopyBytes } from '../lish/dataset-transfer.ts';
import { filesBeingAllocated, filesToBeFilled } from '../lish/files-being-allocated.ts';

/**
 * Progress event emitted while zero-filling files.
 *
 * The caller is responsible for mapping this into their own progress shape
 * (e.g. the Downloader wraps it into onProgress with 'filePath: "__allocating__"').
 */
export interface AllocationProgress {
	/** Currently allocating file (relative path from the manifest). */
	filePath: string;
	/** Bytes written to this file so far. */
	fileBytesWritten: number;
	/** Total size of this file. */
	fileSize: number;
	/** Bytes written across all files in this allocation batch. */
	totalBytesWritten: number;
	/** Sum of file sizes for all files being allocated in this batch. */
	totalBytes: number;
}

/** Counts of newly created vs. already-present (skipped) files from an allocation pass. */
export interface IAllocationResult {
	created: number;
	skipped: number;
}

const ZERO_BUFFER = new Uint8Array(1024 * 1024); // 1MB reusable zero-fill buffer
const PROGRESS_EMIT_INTERVAL = 50 * 1024 * 1024; // emit progress every 50MB

/**
 * Stateless file allocator for LISH downloads.
 *
 * "Stateless" here means the allocator owns only an immutable `downloadDir` —
 * there is no per-download mutable state. Every operation takes the manifest
 * as an argument and is independently cancellable via AbortSignal.
 *
 * Filesystem operations are relative to held directory handles. The complete
 * manifest is checked before any allocation, including recovery of one file.
 *
 * Cancellation: on aborted signal, operations return/resolve silently (no
 * exception) — matches the Downloader's prior "silent early return on destroy"
 * behavior. Callers MUST re-check `signal.aborted` after awaiting.
 */
export class FileAllocator {
	private readonly downloadDir: string;
	private readonly root: DatasetRoot | string;
	private readonly hasData: () => boolean;

	/**
	 * @param hasData whether some data are stored as present. Their folder is not made when it is gone, as it
	 * may be on a disk that is not connected just now: an allocation then fails with IO_NOT_FOUND.
	 */
	constructor(root: DatasetRoot | string, hasData: () => boolean = () => false) {
		this.root = root;
		this.hasData = hasData;
		this.downloadDir = datasetPath(root);
	}

	/**
	 * Return indexes of files that are missing on disk or have the wrong size.
	 * Pure read-only — modifies nothing. Empty array means all files are OK.
	 */
	async findMissingFiles(lish: IStoredLISH): Promise<number[]> {
		if (!lish.files || lish.files.length === 0) return [];
		validateDatasetNamespace(lish);
		let dataset: SafeDataset;
		try {
			dataset = await openDataset(this.root);
		} catch (error: any) {
			if (error?.code === 'ENOENT') return lish.files.map((_, index) => index);
			throw error;
		}
		try {
			await dataset.prepare(lish);
			await this.ensureSpaceFor(dataset, lish, []);
			const missing: number[] = [];
			for (let i = 0; i < lish.files.length; i++) {
				const file = lish.files[i]!;
				const info = await dataset.statFile(file.path);
				if (!info || info.size !== file.size) {
					trace(`[FA] missing: ${file.path} exists=${info !== null} size=${info?.size} expected=${file.size}`);
					missing.push(i);
				}
			}
			return missing;
		} finally {
			await dataset.close();
		}
	}

	/** Whether a folder the manifest declares is missing on disk. Read-only, like findMissingFiles. */
	async hasMissingDirectories(lish: IStoredLISH): Promise<boolean> {
		if (!lish.directories?.length) return false;
		validateDatasetNamespace(lish);
		let dataset: SafeDataset;
		try {
			dataset = await openDataset(this.root);
		} catch (error: any) {
			if (error?.code === 'ENOENT') return true;
			throw error;
		}
		try {
			await dataset.prepare(lish);
			for (const directory of lish.directories) if (!(await dataset.statDirectory(directory.path))) return true;
			return false;
		} finally {
			await dataset.close();
		}
	}

	/**
	 * Initial allocation: create all `lish.directories` entries, then zero-fill
	 * every file in `lish.files` that is missing or has a wrong size.
	 *
	 * Files that already exist with correct size are skipped (counted).
	 *
	 * @param beforeFill see {@link allocateFiles}
	 * @returns counts of newly created and skipped files
	 */
	async allocateStructure(lish: IStoredLISH, onProgress?: (p: AllocationProgress) => void, signal?: AbortSignal, beforeFill?: (fileIndexes: number[]) => void): Promise<IAllocationResult> {
		const startTime = Date.now();

		const allIndexes: number[] = [];
		for (let i = 0; i < (lish.files?.length ?? 0); i++) allIndexes.push(i);
		const result = await this.allocateFilesInternal(lish, allIndexes, onProgress, signal, beforeFill);
		console.log(`[FA] Allocated structure: ${lish.files?.length ?? 0} files in ${this.downloadDir} (created=${result.created}, skipped=${result.skipped}, ${Date.now() - startTime}ms)`);
		return result;
	}

	/**
	 * Allocate a specific subset of files (mid-download recovery when some files
	 * are detected missing). Validate and reserve the complete manifest first,
	 * so aliases outside this subset cannot redirect an allocation.
	 *
	 * @param beforeFill gets the files about to be filled with zeros, once nothing but the writing can fail:
	 * their chunks must not count as downloaded from then on, however the allocation ends.
	 */
	async allocateFiles(lish: IStoredLISH, fileIndexes: readonly number[], onProgress?: (p: AllocationProgress) => void, signal?: AbortSignal, beforeFill?: (fileIndexes: number[]) => void): Promise<void> {
		if (fileIndexes.length === 0) return;
		await this.allocateFilesInternal(lish, fileIndexes, onProgress, signal, beforeFill);
	}

	/**
	 * Re-allocate a single file (after mid-download deletion). Emits no progress
	 * — used for fast sequential re-allocation in doWork Phase 3. Logs one
	 * INFO-level "re-allocated" line on completion.
	 *
	 * @param beforeFill see {@link allocateFiles}
	 */
	async allocateFile(lish: IStoredLISH, fileIndex: number, signal?: AbortSignal, beforeFill?: (fileIndexes: number[]) => void): Promise<void> {
		const file = lish.files?.[fileIndex];
		if (!file) return;
		if (signal?.aborted) return;
		const result = await this.allocateFilesInternal(lish, [fileIndex], undefined, signal, beforeFill);
		if (result.created > 0) console.log(`[FA] Re-allocated file: ${file.path} (${file.size} bytes)`);
	}

	// ======== internals ========

	/**
	 * Refuse with DISK_FULL before writing anything when the declared sizes of the files still to
	 * allocate do not fit in the space free under the download directory — zero-filling first
	 * would run the disk full and leave a half-allocated dataset. A replaced file counts in full:
	 * its logical size does not tell us how many blocks a sparse file occupies. Completion must also fit.
	 */
	private async ensureSpaceFor(dataset: SafeDataset, lish: IStoredLISH, fileIndexes: readonly number[]): Promise<void> {
		let needed = 0n;
		for (const fi of fileIndexes) {
			const file = lish.files?.[fi];
			if (!file) continue;
			const existing = await dataset.statFile(file.path);
			const current = existing?.size ?? 0;
			if (current !== file.size) needed += BigInt(file.size);
		}
		// The move to the final directory copies every file, except within one filesystem, where it links them.
		const completion = lish.finalDirectory ? { path: lish.finalDirectory, bytes: datasetCopyBytes(lish), ...(process.platform !== 'win32' ? { sameFilesystemBytes: 0n } : {}) } : undefined;
		await checkDatasetSpace(this.downloadDir, needed, completion);
	}

	private async allocateFilesInternal(lish: IStoredLISH, fileIndexes: readonly number[], onProgress: ((p: AllocationProgress) => void) | undefined, signal: AbortSignal | undefined, beforeFill: ((fileIndexes: number[]) => void) | undefined): Promise<IAllocationResult> {
		let created = 0;
		let skipped = 0;
		if (signal?.aborted) return { created, skipped };
		validateDatasetNamespace(lish);
		const dataset = await openDataset(this.root).catch(error => {
			if (error?.code !== 'ENOENT') throw error;
			if (this.hasData()) throw new CodedError(ErrorCodes.IO_NOT_FOUND, this.downloadDir);
			return openDataset(this.root, true);
		});
		const toFill = new Map<number, string>();
		/** Nothing in these files counts as downloaded any more, also when a verification still finds their old data. */
		const giveUp = (files: Iterable<[number, string]>): void => {
			const indexes: number[] = [];
			for (const [fi, path] of files) {
				indexes.push(fi);
				filesToBeFilled.add(path);
			}
			if (indexes.length > 0) beforeFill?.(indexes);
		};
		try {
			await dataset.prepare(lish, signal ? { signal } : {});
			// Aggregate totals across the requested subset — allows per-batch progress
			// percentage irrespective of how many files the caller picked.
			let totalBytes = 0;
			for (const fi of fileIndexes) totalBytes += lish.files?.[fi]?.size ?? 0;
			await this.ensureSpaceFor(dataset, lish, fileIndexes);
			const present = new Set<string>();
			for (const fi of fileIndexes) {
				const file = lish.files?.[fi];
				if (!file) continue;
				const info = await dataset.statFile(file.path);
				if (info) present.add(file.path);
				if (info?.size !== file.size) toFill.set(fi, resolve(this.downloadDir, file.path));
			}
			await dataset.prepare(lish, signal ? { reserve: true, signal } : { reserve: true });
			if (signal?.aborted) return { created, skipped };
			giveUp(toFill);
			let totalBytesWritten = 0;
			let nextProgressAt = PROGRESS_EMIT_INTERVAL;
			for (const fi of fileIndexes) {
				if (signal?.aborted) return { created, skipped };
				const file = lish.files?.[fi];
				if (!file) continue;
				const fd = await dataset.openFile(file.path, 'write');
				const path = resolve(this.downloadDir, file.path);
				let unfinished = false;
				try {
					if (signal?.aborted) return { created, skipped };
					if (present.has(file.path) && (await fd.stat()).size === file.size) {
						totalBytesWritten += file.size;
						skipped++;
						continue;
					}
					if (signal?.aborted) return { created, skipped };
					// It was whole when the others were looked at, and has lost its data while they were filled.
					if (!toFill.has(fi)) giveUp([[fi, path]]);
					await fd.truncate(0);
					let remaining = file.size;
					let fileBytesWritten = 0;
					filesBeingAllocated.add(path);
					unfinished = true;
					while (remaining > 0) {
						if (signal?.aborted) return { created, skipped };
						const writeSize = Math.min(remaining, ZERO_BUFFER.length);
						const bytesWritten = await fd.write(ZERO_BUFFER.subarray(0, writeSize), fileBytesWritten);
						if (bytesWritten <= 0) throw Object.assign(new Error('File allocation made no progress'), { code: 'EIO' });
						remaining -= bytesWritten;
						fileBytesWritten += bytesWritten;
						totalBytesWritten += bytesWritten;
						if (totalBytesWritten >= nextProgressAt || remaining === 0) {
							nextProgressAt = totalBytesWritten + PROGRESS_EMIT_INTERVAL;
							if (onProgress) {
								onProgress({
									filePath: file.path,
									fileBytesWritten,
									fileSize: file.size,
									totalBytesWritten,
									totalBytes,
								});
								// Yield to the event loop so concurrent peerLoops (or UI) can run
								await new Promise(r => setTimeout(r, 0));
							}
						}
					}
					unfinished = false;
				} finally {
					// A shorter file with content is taken for one the user has changed.
					if (unfinished) await fd.truncate(0).catch(error => console.warn(`[FA] ${file.path} stays shorter than listed:`, error));
					filesBeingAllocated.delete(path);
					await fd.close();
					filesToBeFilled.delete(path);
				}
				created++;
				trace(`[FA] created file: ${file.path} (${file.size}B)`);
			}
			return { created, skipped };
		} catch (error) {
			if (signal?.aborted) return { created, skipped };
			throw error;
		} finally {
			for (const path of toFill.values()) filesToBeFilled.delete(path);
			await dataset.close();
		}
	}
}
