import { readdir } from 'node:fs/promises';
import { CodedError, ErrorCodes, validateLISHStructure, type ILISH } from '@shared';
import { createDataset, openDataset, type DatasetRoot, type SafeDataset } from './safe-dataset-files.ts';
import { datasetRootPath, conservativeDatasetRoot } from './dataset-root.ts';
import type { DatasetFileHandle, DatasetContentGuard, DatasetEntryInfo } from './safe-dataset-types.ts';
import { checkDatasetCopySpace } from './dataset-space.ts';

export interface DatasetMoveResult {
	cleanupWarnings: { stage: 'source-cleanup' | 'target-close' | 'source-close'; code: string; retainedDirectory?: string; retainedPath?: string }[];
}

function cleanupCode(error: unknown): string {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code) ? code : 'IO_ERROR';
}

function cleanupWarning(stage: DatasetMoveResult['cleanupWarnings'][number]['stage'], error: unknown): DatasetMoveResult['cleanupWarnings'][number] {
	const detail = error instanceof CodedError ? error.detail : undefined;
	const retainedDirectory = detail?.match(/^Removal stopped; data preserved in (\.lish-remove-[a-f0-9-]{36})\/entry$/u)?.[1];
	const retainedPath = (error as { retainedPath?: unknown } | null)?.retainedPath;
	return { stage, code: cleanupCode(error), ...(retainedDirectory ? { retainedDirectory, ...(typeof retainedPath === 'string' ? { retainedPath } : {}) } : {}) };
}

export interface DatasetMoveProgress {
	type: 'file-list' | 'chunk' | 'file';
	totalFiles: number;
	completedFiles: number;
	totalBytes: number;
	completedBytes: number;
	path?: string;
	fileBytes?: number;
	fileSize?: number;
	files?: { path: string; size: number }[];
}

/** The directories a dataset consists of, those only its files name included, the deepest first. */
export function directoriesOf(manifest: ILISH): string[] {
	const paths = new Set<string>((manifest.directories ?? []).map(entry => entry.path));
	for (const entry of [...(manifest.files ?? []), ...(manifest.directories ?? [])]) {
		const parts = entry.path.split('/');
		for (let i = 1; i < parts.length; i++) paths.add(parts.slice(0, i).join('/'));
	}
	return [...paths].sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a));
}

/** Bytes a copy of the dataset to another filesystem writes: the declared sizes of all its files. */
export function datasetCopyBytes(manifest: ILISH): bigint {
	return (manifest.files ?? []).reduce((bytes, file) => bytes + BigInt(file.size), 0n);
}

async function snapshot(dataset: SafeDataset, manifest: ILISH): Promise<Map<string, string>> {
	const identities = new Map<string, string>();
	for (const file of manifest.files ?? []) {
		const info = await dataset.statFile(file.path);
		if (info) identities.set(file.path, info.identity);
	}
	for (const path of [...directoriesOf(manifest), '']) {
		const info = await dataset.statDirectory(path);
		if (info) identities.set(path, info.identity);
	}
	return identities;
}

/** `mayGo` is asked right before each file is removed. */
async function removeContents(dataset: SafeDataset, manifest: ILISH, identities: Map<string, string>, removeRoot: boolean, guards?: ReadonlyMap<string, DatasetContentGuard>, mayGo?: (file: NonNullable<ILISH['files']>[number]) => Promise<boolean>): Promise<boolean> {
	let retained = false;
	for (const file of manifest.files ?? []) {
		const identity = identities.get(file.path);
		if (identity && (!mayGo || (await mayGo(file)))) await dataset.removeFile(file.path, identity, guards?.get(file.path));
	}
	for (const path of [...directoriesOf(manifest), ...(removeRoot ? [''] : [])]) {
		const identity = identities.get(path);
		if (!identity) continue;
		try {
			await dataset.removeDirectory(path, identity);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
			retained = true;
		}
	}
	return retained;
}

export async function deleteDatasetData(manifest: ILISH, root: DatasetRoot): Promise<void> {
	let dataset: SafeDataset;
	try {
		dataset = await openDataset(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
		throw error;
	}
	try {
		await dataset.prepare(manifest, { reserve: false, writable: false });
		const identities = await snapshot(dataset, manifest);
		await dataset.assertPathBinding();
		await removeContents(dataset, manifest, identities, root.kind === 'derived');
	} finally {
		await dataset.close();
	}
}

/** A file that was copied: how it was once all of it was written, and the checksums of its chunks. */
interface WrittenFile {
	info: DatasetEntryInfo;
	readonly checksums: readonly string[];
	/** When {@link info} was read, by `performance.now()`. */
	at: number;
	/** How many chunks from the first one may have changed after they were last read without a change of {@link info}. */
	unsure: number;
}

/** Whether a change made to a file now shows in its times: a disk gives the changes of a few milliseconds, FAT those of two seconds, the same time. Windows knows no time of a change there at all. */
function showsChanges({ info, at }: WrittenFile): boolean {
	return performance.now() - at > (/^0$|00000$/.test(info.changed ?? '') ? 2500 : 50);
}

function hasSameTimes(one: DatasetEntryInfo, other: DatasetEntryInfo): boolean {
	return one.modified === other.modified && one.changed === other.changed;
}

/** Whether a file made for a copy is still as the move left it, or gone. A write that fails for lack of space sets the time of an empty one, too. */
function isUnchanged(left: DatasetEntryInfo, now: DatasetEntryInfo | null): boolean {
	return !now || (now.size === left.size && (now.size === 0 || now.modified === left.modified));
}

/** Copy a file and read the copy back. `writing` is told how many bytes the target has and how many once the write under way succeeds, and `copied` is given the copy before it is read, as another program can write into it from then on. */
async function copyFile(source: DatasetFileHandle, target: DatasetFileHandle, file: NonNullable<ILISH['files']>[number], manifest: ILISH, verification: 'manifest' | 'source', progress: (bytes: number) => void, assertWanted: () => void, writing: (bytes: number, soon: number) => void, copied: (copy: WrittenFile) => void): Promise<DatasetContentGuard> {
	const info = await source.stat();
	if (info.modified === undefined || info.changed === undefined) throw new CodedError(ErrorCodes.FS_FILE_CHANGED);
	const contentHash = new Bun.CryptoHasher('sha256');
	if (verification === 'manifest' && info.size !== file.size) throw new CodedError(ErrorCodes.IO_NOT_FOUND, 'Source file size changed');
	const buffer = new Uint8Array(Math.min(256 * 1024, manifest.chunkSize));
	const copiedChecksums: string[] = [];
	let position = 0;
	while (position < info.size) {
		const checksum = file.checksums[copiedChecksums.length];
		const end = Math.min(position + manifest.chunkSize, info.size);
		const hasher = new Bun.CryptoHasher(manifest.checksumAlgo as any);
		while (position < end) {
			const requested = buffer.subarray(0, Math.min(buffer.length, end - position));
			const received = await source.read(requested, position);
			if (received === 0) throw new CodedError(ErrorCodes.IO_NOT_FOUND, 'Source file ended during copy');
			const bytes = requested.subarray(0, received);
			hasher.update(bytes);
			contentHash.update(bytes);
			let done = 0;
			writing(position, position + received);
			while (done < received) {
				const count = await target.write(bytes.subarray(done), position + done);
				if (count === 0) throw new CodedError(ErrorCodes.DISK_FULL, 'Copy made no write progress');
				done += count;
				writing(position + done, position + received);
			}
			position += received;
			progress(position);
		}
		const copiedChecksum = hasher.digest('hex');
		if (verification === 'manifest' && copiedChecksum !== checksum) throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, 'Copied file checksum does not match the manifest');
		// The string of the manifest where they are equal, so that a large dataset is not held twice.
		copiedChecksums.push(copiedChecksum === checksum ? checksum : copiedChecksum);
	}
	await target.truncate(info.size);
	// Maybe written to by another program already, so all of it is looked at before it is removed, unless it is read back to the end.
	const copy: WrittenFile = { info: await target.stat(), checksums: copiedChecksums, at: performance.now(), unsure: copiedChecksums.length };
	copied(copy);
	// Read back the new file before committing its location.
	let offset = 0;
	let unsure = 0;
	for (const checksum of copiedChecksums) {
		if (!showsChanges(copy)) unsure++;
		const end = Math.min(offset + manifest.chunkSize, info.size);
		const hasher = new Bun.CryptoHasher(manifest.checksumAlgo as any);
		while (offset < end) {
			assertWanted();
			const received = await target.read(buffer.subarray(0, Math.min(buffer.length, end - offset)), offset);
			if (received === 0) throw new CodedError(ErrorCodes.IO_NOT_FOUND, 'Copied file ended during verification');
			hasher.update(buffer.subarray(0, received));
			offset += received;
		}
		if (hasher.digest('hex') !== checksum) throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, 'Copied file verification failed');
	}
	copy.unsure = unsure;
	const current = await source.stat();
	if (current.size !== info.size || current.modified !== info.modified || current.changed !== info.changed) throw new CodedError(ErrorCodes.FS_FILE_CHANGED);
	return { size: info.size, modified: info.modified, changed: info.changed, checksum: contentHash.digest('hex') };
}

/** Read a file and compare it with the manifest, a copy with what was written as far as that is not sure. */
async function verifyFile(handle: DatasetFileHandle, file: NonNullable<ILISH['files']>[number], manifest: ILISH, progress: (bytes: number) => void, copy?: WrittenFile): Promise<DatasetEntryInfo> {
	const before = await handle.stat();
	const size = copy?.info.size ?? file.size;
	if (before.size !== size) throw new CodedError(ErrorCodes.IO_NOT_FOUND, 'Source file size changed');
	if (copy && (before.identity !== copy.info.identity || !hasSameTimes(before, copy.info))) throw new CodedError(ErrorCodes.FS_FILE_CHANGED);
	const buffer = new Uint8Array(Math.min(256 * 1024, manifest.chunkSize));
	let position = 0;
	for (const checksum of copy?.checksums.slice(0, copy.unsure) ?? file.checksums) {
		const end = Math.min(position + manifest.chunkSize, size);
		const hasher = new Bun.CryptoHasher(manifest.checksumAlgo as any);
		while (position < end) {
			const count = await handle.read(buffer.subarray(0, Math.min(buffer.length, end - position)), position);
			if (!count) throw new CodedError(ErrorCodes.FS_FILE_CHANGED);
			hasher.update(buffer.subarray(0, count));
			position += count;
			progress(position);
		}
		if (hasher.digest('hex') !== checksum) throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST);
	}
	const after = await handle.stat();
	if (after.size !== before.size || !hasSameTimes(after, before)) throw new CodedError(ErrorCodes.FS_FILE_CHANGED);
	return after;
}

/** Whether a copied file still has what was written to it. The number of a removed file goes to the next one on some disks, so an equal identity is not enough. */
async function isAsWritten(dataset: SafeDataset, file: NonNullable<ILISH['files']>[number], manifest: ILISH, copy: WrittenFile): Promise<boolean> {
	const current = await dataset.statFile(file.path);
	if (!current || current.identity !== copy.info.identity || current.size !== copy.info.size) return false;
	// New rights or another name change the times of a file too, so its content decides.
	if (!hasSameTimes(current, copy.info)) Object.assign(copy, { info: current, unsure: copy.checksums.length });
	if (copy.unsure === 0) return true;
	const handle = await dataset.openFile(file.path, 'read');
	try {
		await verifyFile(handle, file, manifest, () => {}, copy);
		return true;
	} catch (error) {
		if (error instanceof CodedError) return false;
		throw error;
	} finally {
		await handle.close();
	}
}

async function checkCopySources(source: SafeDataset, contents: ILISH, identities: ReadonlyMap<string, string>): Promise<void> {
	for (const file of contents.files ?? []) {
		const identity = identities.get(file.path);
		if (identity) await source.checkFileForCopyMove(file.path, identity);
	}
}

/** Remove from the source the files of `linked` that are still in the target, and the directories when no file stays there. */
async function removeOldNames(manifest: ILISH, sourceRoot: DatasetRoot, targetRoot: DatasetRoot, linked: ReadonlySet<string>, identities: ReadonlyMap<string, string>): Promise<void> {
	const removed = new Map(identities);
	const source = await openDataset(sourceRoot);
	try {
		const target = await openDataset(targetRoot);
		try {
			for (const { path } of manifest.files ?? []) if (!linked.has(path) || (await target.statFile(path))?.identity !== identities.get(path)) removed.delete(path);
		} finally {
			await target.close();
		}
		const staysAny = (manifest.files ?? []).some(({ path }) => !removed.has(path));
		// An empty directory belongs to the data that stay.
		if (staysAny) for (const path of [...directoriesOf(manifest), '']) removed.delete(path);
		await removeContents(source, manifest, removed, sourceRoot.kind === 'derived');
	} finally {
		await source.close();
	}
}

/**
 * New files are created exclusively, including inside an explicitly selected empty destination.
 * `assertCurrent` runs right before `commit`; what it throws ends the move with the copy taken back,
 * while a `commit` that fails leaves both copies, since its outcome is not known. A copy that
 * `isUsed` finds in use by then stays as well; when it is made of links and nobody uses the source, the files
 * that are `keptBy` the new user of the copy go from there, as a file with two names cannot be written to.
 * Once `isWanted` says no, the data are being deleted: the move ends at the next block it reads or before
 * the commit, whichever comes first, and the whole copy goes.
 * `released` is called once the move holds nothing open where the data are then: the source when it failed,
 * the copy when it was committed. Windows removes no file or directory that is open.
 */
export async function moveDatasetData(manifest: ILISH, sourceRoot: DatasetRoot, targetRoot: DatasetRoot, commit: () => void, report: (event: DatasetMoveProgress) => void, verification: 'manifest' | 'source' = 'manifest', assertCurrent?: () => void, isUsed?: (directory: string) => Promise<boolean>, isWanted?: () => boolean, released?: () => void, keptBy?: (directory: string) => Promise<ReadonlySet<string>>): Promise<DatasetMoveResult> {
	validateLISHStructure(manifest, Number.MAX_SAFE_INTEGER);
	const assertWanted = (): void => {
		if (isWanted?.() !== false) return;
		turnedAway = true;
		throw new CodedError(ErrorCodes.INTERNAL_ERROR, 'Dataset was deleted while its move was in progress');
	};
	const progress = (event: DatasetMoveProgress): void => {
		assertWanted();
		report(event);
	};
	const files = manifest.files ?? [];
	const source = await openDataset(sourceRoot);
	let target: SafeDataset | undefined;
	let targetCreated = false;
	let commitStarted = false;
	/** Ended by the caller; nothing failed. */
	let turnedAway = false;
	let linkedMove = false;
	const linkedPaths = new Set<string>();
	let committed = false;
	let failure: unknown;
	let failed = false;
	const result: DatasetMoveResult = { cleanupWarnings: [] };
	let targetIdentities = new Map<string, string>();
	let sourceIdentities = new Map<string, string>();
	/** The files copied to the end. */
	const copies = new Map<string, WrittenFile>();
	/** How the move left the others: one that is not like that any more is somebody else's. */
	const written = new Map<string, DatasetEntryInfo>();
	const rememberWritten = async (dataset: SafeDataset, path: string, isOwn: (size: number) => boolean = () => true): Promise<void> => {
		const info = await dataset.statFile(path).catch(() => undefined);
		if (info && isOwn(info.size)) written.set(path, info);
	};
	try {
		await source.prepare(manifest, { reserve: false, writable: false });
		sourceIdentities = await snapshot(source, manifest);
		const sizes = new Map<string, number>();
		const sourceGuards = new Map<string, DatasetContentGuard>();
		const sourceDevices = new Set<string>();
		let uniqueSources = true;
		const sourceInfos = new Map<string, DatasetEntryInfo>();
		for (const file of files) {
			const info = await source.statFile(file.path);
			if (!info) throw new CodedError(ErrorCodes.IO_NOT_FOUND, 'Source file is missing');
			sizes.set(file.path, info.size);
			if (info.device) sourceDevices.add(info.device);
			else uniqueSources = false;
			sourceInfos.set(file.path, info);
		}
		const ownedCounts = new Map<string, number>();
		for (const file of files) {
			const id = sourceIdentities.get(file.path);
			if (id) ownedCounts.set(id, (ownedCounts.get(id) ?? 0) + 1);
		}
		const directIDs = new Set<string>();
		for (const file of files) {
			const info = sourceInfos.get(file.path)!;
			if (directIDs.has(info.identity) || info.links !== ownedCounts.get(info.identity)) uniqueSources = false;
			directIDs.add(info.identity);
		}
		const destination = targetRoot.kind === 'derived' ? targetRoot : conservativeDatasetRoot(datasetRootPath(targetRoot));
		if (destination.kind !== 'derived') throw new CodedError(ErrorCodes.LISH_UNSAFE_PATH, 'Copy destination needs a parent directory');
		const base = await openDataset({ kind: 'explicit', path: destination.base }, true);
		await base.close();
		if (targetRoot.kind === 'explicit') {
			try {
				target = await openDataset(targetRoot);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			}
			if (target) {
				if ((await readdir(datasetRootPath(targetRoot))).length) throw Object.assign(new Error('Selected directory is not empty'), { code: 'EEXIST' });
				await target.assertPathBinding();
			}
		}
		if (!target) {
			target = await createDataset(destination);
			targetCreated = true;
		}
		const rootInfo = await target.statDirectory();
		if (rootInfo?.identity === sourceIdentities.get('')) throw Object.assign(new Error('Destination is the source directory'), { code: 'EEXIST' });
		if (rootInfo) targetIdentities.set('', rootInfo.identity);
		linkedMove = process.platform !== 'win32' && uniqueSources && rootInfo?.device !== undefined && sourceDevices.size === 1 && sourceDevices.has(rootInfo.device);
		if (!linkedMove && process.platform !== 'win32') await checkCopySources(source, manifest, sourceIdentities);
		// A move within one filesystem links the files instead of copying them, so it needs no space.
		const copyBytes = (): bigint => files.reduce((bytes, file) => bytes + BigInt(sizes.get(file.path)!), 0n);
		await checkDatasetCopySpace(datasetRootPath(destination), linkedMove ? 0n : copyBytes());
		if (linkedMove && verification === 'manifest') {
			for (const file of files) {
				const handle = await source.openFile(file.path, 'read');
				try {
					await verifyFile(handle, file, manifest, assertWanted);
				} finally {
					await handle.close();
				}
			}
		}
		const createTargetsIndividually = linkedMove;
		await target.prepare(manifest, { reserve: linkedMove ? 'directories' : true, writable: true, exclusive: true });
		targetIdentities = await snapshot(target, manifest);
		// Also those that are only reserved yet: another program can write into one long before its turn comes.
		for (const { path } of files) await rememberWritten(target, path);
		const totalFiles = files.length;
		const totalBytes = files.reduce((sum, file) => sum + sizes.get(file.path)!, 0);
		let completedFiles = 0;
		let completedBytes = 0;
		progress({ type: 'file-list', totalFiles, completedFiles, totalBytes, completedBytes, files: files.map(({ path }) => ({ path, size: sizes.get(path)! })) });
		let linkPhase = false;
		const linkedVersions = new Map<string, DatasetEntryInfo>();
		for (const file of files) {
			if (linkedMove) {
				if (!linkPhase) {
					await target.prepare(manifest, { reserve: false, writable: false });
					linkPhase = true;
				}
				try {
					await source.linkFileTo(file.path, target, sourceIdentities.get(file.path)!);
				} catch (error) {
					if (!(error instanceof CodedError) || error.code !== ErrorCodes.FS_MOVE_UNSUPPORTED || linkedPaths.size !== 0) throw error;
					await checkCopySources(source, manifest, sourceIdentities);
					await checkDatasetCopySpace(datasetRootPath(destination), copyBytes());
					await target.prepare(manifest, { reserve: false, writable: true });
					linkedMove = false;
				}
				if (linkedMove) {
					linkedPaths.add(file.path);
					targetIdentities.set(file.path, sourceIdentities.get(file.path)!);
					await rememberWritten(target, file.path);
					if (verification === 'manifest') {
						const fileHandle = await target.openFile(file.path, 'read');
						try {
							linkedVersions.set(file.path, await verifyFile(fileHandle, file, manifest, bytes => progress({ type: 'chunk', path: file.path, totalFiles, completedFiles, totalBytes, completedBytes: completedBytes + bytes, fileBytes: bytes, fileSize: sizes.get(file.path)! })));
						} catch (error) {
							if ((await target.statFile(file.path))?.identity !== sourceIdentities.get(file.path)) throw new CodedError(ErrorCodes.LISH_UNSAFE_PATH, 'Linked destination was replaced');
							throw error;
						} finally {
							await fileHandle.close();
						}
					}
					completedBytes += sizes.get(file.path)!;
					completedFiles++;
					progress({ type: 'file', path: file.path, totalFiles, completedFiles, totalBytes, completedBytes });
					continue;
				}
			}
			const input = await source.openFile(file.path, 'read');
			try {
				const output = await target.openFile(file.path, createTargetsIndividually ? 'create' : 'write');
				const opened = await output.stat();
				targetIdentities.set(file.path, opened.identity);
				if (createTargetsIndividually) written.set(file.path, opened);
				let [bytes, soon] = [0, 0];
				try {
					// Written over whatever is in it: another item added in the copy may have begun to download it.
					const guard = await copyFile(
						input,
						output,
						file,
						manifest,
						verification,
						fileBytes => progress({ type: 'chunk', path: file.path, totalFiles, completedFiles, totalBytes, completedBytes: completedBytes + fileBytes, fileBytes, fileSize: sizes.get(file.path)! }),
						assertWanted,
						(...sizes) => ([bytes, soon] = sizes),
						copy => copies.set(file.path, copy)
					);
					sourceGuards.set(file.path, guard);
					completedBytes += guard.size;
				} finally {
					await output.close();
					// Asked anew: Windows may set the time of the last write only now. What is in a file the move has not written to is somebody
					// else's, and so is what gave one a size that neither the move nor the download of another item gives it.
					if (bytes > 0 && !copies.has(file.path)) await rememberWritten(target, file.path, size => size === file.size || (size >= bytes && size <= soon));
				}
			} finally {
				await input.close();
			}
			completedFiles++;
			progress({ type: 'file', path: file.path, totalFiles, completedFiles, totalBytes, completedBytes });
		}
		await target.prepare(manifest, { reserve: false, writable: !linkedMove });
		if (!linkedMove) {
			const guardsByIdentity = new Map<string, DatasetContentGuard>();
			for (const [path, guard] of sourceGuards) {
				const identity = sourceIdentities.get(path)!;
				const prior = guardsByIdentity.get(identity);
				if (prior && (prior.checksum !== guard.checksum || prior.modified !== guard.modified || prior.changed !== guard.changed)) throw new CodedError(ErrorCodes.FS_FILE_CHANGED);
				guardsByIdentity.set(identity, guard);
			}
			for (const file of files) {
				const identity = sourceIdentities.get(file.path);
				if (!identity) continue;
				const guard = guardsByIdentity.get(identity);
				if (!guard) throw new CodedError(ErrorCodes.FS_FILE_CHANGED);
				sourceGuards.set(file.path, guard);
			}
		}
		for (const [path, guard] of linkedMove ? [] : sourceGuards) {
			const info = await source.statFile(path);
			if (!info || info.size !== guard.size || info.modified !== guard.modified || info.changed !== guard.changed) throw new CodedError(ErrorCodes.FS_FILE_CHANGED);
		}
		for (const [path, version] of linkedVersions) {
			const current = await target.statFile(path);
			if (!current || current.size !== version.size || current.modified !== version.modified || current.changed !== version.changed) throw new CodedError(ErrorCodes.FS_FILE_CHANGED);
		}
		await target.assertPathBinding();
		try {
			assertCurrent?.();
		} catch (error) {
			turnedAway = true;
			throw error;
		}
		commitStarted = true;
		commit();
		committed = true;
		try {
			await source.assertPathBinding();
			if (linkedMove) {
				for (const path of linkedPaths) if ((await target.statFile(path))?.identity !== sourceIdentities.get(path)) throw new CodedError(ErrorCodes.LISH_UNSAFE_PATH, 'Linked destination was replaced');
			}
			// The old copy is read once more before it goes; a deletion of the moved data can start before that.
			await target.close().catch(error => result.cleanupWarnings.push(cleanupWarning('target-close', error)));
			target = undefined;
			released?.();
			if (await removeContents(source, manifest, sourceIdentities, sourceRoot.kind === 'derived', linkedMove ? undefined : sourceGuards)) result.cleanupWarnings.push({ stage: 'source-cleanup', code: 'ENOTEMPTY' });
		} catch (error) {
			result.cleanupWarnings.push(cleanupWarning('source-cleanup', error));
		}
	} catch (error) {
		const copied = target !== undefined && !commitStarted;
		if (!commitStarted) {
			// Before the question below: it waits for imports, and one of them may wait for the deletion that waits for this.
			await source.close().catch(() => {});
			// An item added again may have its data in the copy, and Windows deletes nothing that is open.
			await target?.close().catch(() => {});
			target = undefined;
			released?.();
		}
		if (copied && (await isUsed?.(datasetRootPath(targetRoot)))) {
			if (linkedPaths.size > 0 && !(await isUsed?.(datasetRootPath(sourceRoot)))) {
				try {
					// What the new user of the copy does not list may be written over there, and stays here for whoever kept it.
					const kept = await keptBy?.(datasetRootPath(targetRoot));
					await removeOldNames(manifest, sourceRoot, targetRoot, new Set([...linkedPaths].filter(path => kept?.has(path))), sourceIdentities);
				} catch (cleanupError) {
					console.warn('The old names of the files could not be removed:', cleanupError);
				}
			}
		} else if (copied) {
			try {
				target = await openDataset(targetCreated && targetRoot.kind === 'explicit' ? conservativeDatasetRoot(targetRoot.path) : targetRoot);
				await target.prepare({ files: [] }, { reserve: false, writable: false });
				const rollbackIdentities = new Map(targetIdentities);
				// Failed link moves retain both names rather than risk removing the last surviving one.
				// One that was turned away can take back the name of each file that still has the one in the source.
				const wanted = isWanted?.() !== false;
				if (wanted) {
					const names = turnedAway && linkedPaths.size > 0 ? await openDataset(sourceRoot).catch(() => undefined) : undefined;
					try {
						for (const path of linkedPaths) {
							const identity = (await names?.statFile(path))?.identity;
							if (!identity || identity !== sourceIdentities.get(path) || (await target.statFile(path))?.identity !== identity) rollbackIdentities.delete(path);
						}
					} finally {
						await names?.close();
					}
				}
				const copyRoot = target;
				await removeContents(copyRoot, manifest, rollbackIdentities, targetCreated, undefined, async file => {
					// Of two names one can go whatever is in the file.
					if (wanted && linkedPaths.has(file.path)) return true;
					const copy = copies.get(file.path);
					if (copy) return isAsWritten(copyRoot, file, manifest, copy).catch(() => false);
					const before = written.get(file.path);
					return !before || isUnchanged(before, await copyRoot.statFile(file.path));
				});
			} catch (cleanupError) {
				// Whoever deleted the item that was given the copy has removed it already.
				if (target || (cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('The incomplete copy could not be removed safely:', cleanupError);
			}
		}
		failure = error;
		failed = true;
	} finally {
		for (const [dataset, stage] of [
			[target, 'target-close'],
			[source, 'source-close'],
		] as const) {
			if (!dataset) continue;
			try {
				await dataset.close();
			} catch (error) {
				if (committed) result.cleanupWarnings.push(cleanupWarning(stage, error));
				else if (!failed) {
					failure = error;
					failed = true;
				}
			}
		}
	}
	if (failed) throw failure;
	return result;
}
