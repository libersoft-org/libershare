import { readdir } from 'node:fs/promises';
import { CodedError, ErrorCodes, validateLISHStructure, type ILISH } from '@shared';
import { createDataset, keepVolumeReady, openDataset, type DatasetRoot, type SafeDataset } from './safe-dataset-files.ts';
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

async function snapshot(dataset: SafeDataset, manifest: ILISH, withFiles = true): Promise<Map<string, string>> {
	const identities = new Map<string, string>();
	for (const file of withFiles ? (manifest.files ?? []) : []) {
		const info = await dataset.statFile(file.path);
		if (info) identities.set(file.path, info.identity);
	}
	for (const path of [...directoriesOf(manifest), '']) {
		const info = await dataset.statDirectory(path);
		if (info) identities.set(path, info.identity);
	}
	return identities;
}

/** Whether an entry of a dataset, `''` for its root, is one that has to stay for another item. */
export type DatasetUse = (path: string) => boolean;

/** A file an item left to a running move when its own files were removed: how it was then, and what the item lists for it. */
export interface LeftFile {
	readonly info: DatasetEntryInfo;
	readonly file: NonNullable<ILISH['files']>[number];
	readonly manifest: ILISH;
}

/** A removal of files from a directory: what it has to leave there. Nobody new comes to use the others until `end` is called. */
export interface DatasetRemoval {
	readonly isUsed: DatasetUse;
	/** The files another item had there as well and left when its own were removed. */
	readonly left?: ReadonlyMap<string, LeftFile> | undefined;
	/** Settles once the item the files are removed of is not being verified. */
	readonly unread: () => Promise<void>;
	readonly end: () => void;
}

/** How a move removes its old files: each once `assertRemovable` lets it go, and one that has to stay is told to `stays` and holds up no other. */
interface OldFiles {
	readonly assertRemovable: (file: NonNullable<ILISH['files']>[number]) => Promise<void>;
	readonly stays: (error: unknown) => void;
}

/** Remove the files and folders of a dataset but those used by others. Tells whether a folder stays because something else is in it. */
async function removeContents(dataset: SafeDataset, manifest: ILISH, identities: Map<string, string>, removeRoot: boolean, guards?: ReadonlyMap<string, DatasetContentGuard>, isUsed: DatasetUse = () => false, old?: OldFiles): Promise<boolean> {
	let retained = false;
	let told = false;
	for (const file of manifest.files ?? []) {
		if (isUsed(file.path)) continue;
		const identity = identities.get(file.path);
		if (!identity) continue;
		try {
			await dataset.removeFile(file.path, identity, guards?.get(file.path), old && (() => old.assertRemovable(file)));
		} catch (error) {
			if (!old) throw error;
			old.stays(error);
			told = true;
		}
	}
	for (const path of [...directoriesOf(manifest), ...(removeRoot ? [''] : [])]) {
		const identity = identities.get(path);
		if (!identity || isUsed(path)) continue;
		try {
			await dataset.removeDirectory(path, identity);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
			retained = true;
		}
	}
	return retained && !told;
}

/** Remove the files and folders of a dataset but those used by others. Tells whether a file stays for that. */
export async function deleteDatasetData(manifest: ILISH, root: DatasetRoot, isUsed: DatasetUse = () => false): Promise<boolean> {
	let dataset: SafeDataset;
	try {
		dataset = await openDataset(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
		throw error;
	}
	try {
		await dataset.prepare(manifest, { reserve: false, writable: false });
		const identities = await snapshot(dataset, manifest);
		await dataset.assertPathBinding();
		await removeContents(dataset, manifest, identities, root.kind === 'derived', undefined, isUsed);
		return (manifest.files ?? []).some(file => identities.has(file.path) && isUsed(file.path));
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
async function copyFile(source: DatasetFileHandle, target: DatasetFileHandle, file: NonNullable<ILISH['files']>[number], manifest: ILISH, verification: 'manifest' | 'source', progress: (bytes: number) => void, assertWanted: () => void, writing?: (bytes: number, soon: number) => void, copied?: (copy: WrittenFile) => void): Promise<DatasetContentGuard> {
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
			writing?.(position, position + received);
			while (done < received) {
				const count = await target.write(bytes.subarray(done), position + done);
				if (count === 0) throw new CodedError(ErrorCodes.DISK_FULL, 'Copy made no write progress');
				done += count;
				writing?.(position + done, position + received);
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
	copied?.(copy);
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

/** Read a file and compare it with the manifest. A copy is read as far as it is not sure, and may have in each chunk what was written there instead. */
async function verifyFile(handle: DatasetFileHandle, file: NonNullable<ILISH['files']>[number], manifest: ILISH, progress: (bytes: number) => void, copy?: WrittenFile): Promise<DatasetEntryInfo> {
	const before = await handle.stat();
	const size = copy?.info.size ?? file.size;
	if (before.size !== size) throw new CodedError(ErrorCodes.IO_NOT_FOUND, 'Source file size changed');
	if (copy && (before.identity !== copy.info.identity || !hasSameTimes(before, copy.info))) throw new CodedError(ErrorCodes.FS_FILE_CHANGED);
	const buffer = new Uint8Array(Math.min(256 * 1024, manifest.chunkSize));
	let position = 0;
	let unsure = 0;
	for (const [index, checksum] of (copy?.checksums.slice(0, copy.unsure) ?? file.checksums).entries()) {
		if (copy && !showsChanges(copy)) unsure++;
		const end = Math.min(position + manifest.chunkSize, size);
		const hasher = new Bun.CryptoHasher(manifest.checksumAlgo as any);
		while (position < end) {
			const count = await handle.read(buffer.subarray(0, Math.min(buffer.length, end - position)), position);
			if (!count) throw new CodedError(ErrorCodes.FS_FILE_CHANGED);
			hasher.update(buffer.subarray(0, count));
			position += count;
			progress(position);
		}
		const found = hasher.digest('hex');
		if (found !== checksum && found !== file.checksums[index]) throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST);
	}
	const after = await handle.stat();
	if (after.size !== before.size || !hasSameTimes(after, before)) throw new CodedError(ErrorCodes.FS_FILE_CHANGED);
	if (copy) copy.unsure = unsure;
	return after;
}

/** Whether a file has all the data the manifest lists for it. */
async function isWhole(dataset: SafeDataset, file: NonNullable<ILISH['files']>[number], manifest: ILISH): Promise<boolean> {
	const handle = await dataset.openFile(file.path, 'read').catch(() => undefined);
	if (!handle) return false;
	try {
		await verifyFile(handle, file, manifest, () => {});
		return true;
	} catch {
		return false;
	} finally {
		await handle.close();
	}
}

/**
 * Whether a copied file still has what was written to it, or what the manifest lists: the download of another item may
 * have completed it. The number of a removed file goes to the next one on some disks, so an equal identity is not enough.
 */
async function isAsWritten(dataset: SafeDataset, file: NonNullable<ILISH['files']>[number], manifest: ILISH, copy: WrittenFile, assertWanted: () => void): Promise<boolean> {
	const current = await dataset.statFile(file.path);
	if (!current || current.identity !== copy.info.identity || current.size !== copy.info.size) return false;
	// New rights or another name change the times of a file too, so its content decides.
	if (!hasSameTimes(current, copy.info)) Object.assign(copy, { info: current, at: performance.now(), unsure: copy.checksums.length });
	if (copy.unsure === 0) return true;
	const handle = await dataset.openFile(file.path, 'read');
	try {
		await verifyFile(handle, file, manifest, assertWanted, copy);
		return true;
	} catch (error) {
		if (error instanceof CodedError && error.code !== ErrorCodes.INTERNAL_ERROR) return false;
		throw error;
	} finally {
		await handle.close();
	}
}

/**
 * Whether a file is as an item left it, and has only what a download puts there: the listed data, or zeros in a chunk
 * that has not come. One that is shorter than listed has only zeros: a download fills the whole file before any data come.
 */
async function isAsLeft(dataset: SafeDataset, path: string, { info, file, manifest }: LeftFile): Promise<boolean> {
	if (info.size > file.size || !isUnchanged(info, await dataset.statFile(path))) return false;
	const { chunkSize, checksumAlgo } = manifest;
	const zeros = (size: number): string => new Bun.CryptoHasher(checksumAlgo as any).update(new Uint8Array(size)).digest('hex');
	const [empty, last] = [zeros(Math.min(chunkSize, info.size)), zeros(info.size % chunkSize || Math.min(chunkSize, info.size))];
	const count = Math.ceil(info.size / chunkSize);
	const checksums = Array.from({ length: count }, (_, index) => (index === count - 1 ? last : empty));
	const listed = info.size === file.size ? file.checksums : [];
	return isAsWritten(dataset, { ...file, path, checksums: listed }, manifest, { info, checksums, at: performance.now(), unsure: count }, () => {});
}

async function checkCopySources(source: SafeDataset, files: NonNullable<ILISH['files']>, identities: ReadonlyMap<string, string>): Promise<void> {
	// Another program may have a file open for a moment.
	let retries = 20;
	for (const file of files) {
		const identity = identities.get(file.path);
		if (!identity) continue;
		for (;;) {
			try {
				await source.checkFileForCopyMove(file.path, identity);
				break;
			} catch (error) {
				if (!(error instanceof CodedError) || error.code !== ErrorCodes.FS_BUSY || retries-- === 0) throw error;
				await Bun.sleep(25);
			}
		}
	}
}

/** The files running moves and deletions take, by their identity, each with the end of that. */
const movedFiles = new Map<string, Promise<void>>();

/**
 * Wait until no other move or deletion takes any of the files, whatever names it has for them, and keep others from
 * taking them until what is returned is called. A second name that is made or removed changes the
 * status of the file, which a move would read as a change of its content.
 */
async function takeFiles(identify: () => Promise<Iterable<string>>): Promise<() => void> {
	for (;;) {
		const taken = new Set(await identify());
		const other = [...taken].find(identity => movedFiles.has(identity));
		if (other !== undefined) {
			await movedFiles.get(other);
			continue;
		}
		const { promise, resolve } = Promise.withResolvers<void>();
		for (const identity of taken) movedFiles.set(identity, promise);
		return () => {
			for (const identity of taken) movedFiles.delete(identity);
			resolve();
		};
	}
}

/** Keep moves and other deletions from the files of a dataset, once none has them, until what is returned is called. */
export async function holdDatasetFiles(manifest: ILISH, root: DatasetRoot): Promise<() => void> {
	return takeFiles(async () => {
		// Closed again before the wait, as Windows does not remove a folder that is open.
		let dataset: SafeDataset;
		try {
			dataset = await openDataset(root);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
			throw error;
		}
		try {
			await dataset.prepare(manifest, { reserve: false, writable: false });
			const identities = await snapshot(dataset, manifest);
			return (manifest.files ?? []).flatMap(file => identities.get(file.path) ?? []);
		} finally {
			await dataset.close();
		}
	});
}

/**
 * New files are created exclusively, including inside an explicitly selected empty destination.
 * `assertCurrent` runs right before `commit`; what it throws ends the move with the copy taken back,
 * while a `commit` that fails leaves both copies, since its outcome is not known. `findUsed` is asked
 * about the directory whose files are to be removed: the source before its files are linked or after
 * they were copied, or the copy, with `isCopy`, when the move fails. What other items use there stays. Once `isWanted`
 * says no, the move ends at the next block it reads or before the commit, whichever comes first, with the
 * copy taken back. `beforeWrite` runs before anything is made in the destination, what it returns once the
 * directory there belongs to the move, before the first file, and `released` once a committed move holds
 * nothing open there, and then with the end of each time it looks there again: Windows removes no file or
 * directory that is open. `look` tells what other items use in a
 * directory right now and waits for none of them.
 */
export async function moveDatasetData(manifest: ILISH, sourceRoot: DatasetRoot, targetRoot: DatasetRoot, commit: () => void, report: (event: DatasetMoveProgress) => void, verification: 'manifest' | 'source' = 'manifest', assertCurrent?: () => void, findUsed?: (directory: string, isCopy?: boolean) => Promise<DatasetRemoval>, isWanted?: () => boolean, beforeWrite?: () => Promise<() => void>, released?: (looked?: Promise<unknown>) => void, look?: (directory: string) => Promise<DatasetUse>): Promise<DatasetMoveResult> {
	validateLISHStructure(manifest, Number.MAX_SAFE_INTEGER);
	const assertWanted = (): void => {
		if (isWanted?.() === false) throw new CodedError(ErrorCodes.INTERNAL_ERROR, 'Dataset was deleted while its move was in progress');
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
	let linkedMove = false;
	const linkedPaths = new Set<string>();
	/** The files that are whole in the destination, from the last byte written: another item may take its data from one before it is read back. */
	const finished = new Set<string>();
	let committed = false;
	let failure: unknown;
	let failed = false;
	const result: DatasetMoveResult = { cleanupWarnings: [] };
	let targetIdentities = new Map<string, string>();
	let sourceIdentities = new Map<string, string>();
	const linkedVersions = new Map<string, DatasetEntryInfo>();
	const sourceInfos = new Map<string, DatasetEntryInfo>();
	/** The files copied to the end. */
	const copies = new Map<string, WrittenFile>();
	/** How the move left the others that it made: another program can write into one long before its turn comes. */
	const reserved = new Map<string, DatasetEntryInfo>();
	/** Told before the destination is let go: from then on it is opened for each look at it. */
	let releaseVolume = (): void => {};
	let releaseFiles = (): void => {};
	let removal: DatasetRemoval | undefined;
	/** Whether a linked file still has its name in the source, so that the new one can go without the content going too. A look at a name that was given to another file fails. */
	const hasBothNames = async (target: SafeDataset, path: string): Promise<boolean> => {
		try {
			const identity = (await source.statFile(path))?.identity;
			return identity !== undefined && identity === sourceIdentities.get(path) && (await target.statFile(path))?.identity === identity;
		} catch {
			return false;
		}
	};
	/**
	 * Give the source files of its own again where another item uses the linked ones in the destination: a file with
	 * two names cannot be written to, and every later move would copy it whole. The item may be reading its files,
	 * so those in the destination are left as they are. The source is still closed to everybody new, and nobody is
	 * waited for that may wait for it. Each copy is made under a name of its own, so that no file is ever missing.
	 */
	const separate = async (target: SafeDataset, { unread }: DatasetRemoval): Promise<void> => {
		// Looked at again after the copying, as somebody may have come to the destination meanwhile.
		for (;;) {
			const isUsed = await look?.(datasetRootPath(targetRoot));
			const shared: typeof files = [];
			for (const file of files) if (linkedPaths.has(file.path) && isUsed?.(file.path) && (await hasBothNames(target, file.path))) shared.push(file);
			if (shared.length === 0) return;
			let bytes = 0n;
			for (const file of shared) bytes += BigInt((await source.statFile(file.path))!.size);
			await checkDatasetCopySpace(datasetRootPath(sourceRoot), bytes);
			for (const file of shared) {
				const copy = [...file.path.split('/').slice(0, -1), `.lish-copy-${crypto.randomUUID()}`].join('/');
				let created: string | undefined;
				let isAsCopied: boolean;
				try {
					await source.prepare({ files: [{ path: copy }] }, { reserve: false, writable: true });
					const input = await source.openFile(file.path, 'read');
					try {
						const output = await source.openFile(copy, 'create');
						let guard: DatasetContentGuard;
						try {
							created = (await output.stat()).identity;
							await input.copyPermissionsTo?.(output);
							guard = await copyFile(input, output, file, manifest, verification, assertWanted, assertWanted);
						} finally {
							await output.close();
						}
						// A verification takes a file that is replaced under its hands for an unsafe one.
						await unread();
						const current = await input.stat();
						isAsCopied = current.size === guard.size && current.modified === guard.modified && current.changed === guard.changed;
					} finally {
						await input.close();
					}
					if (!isAsCopied) {
						// Another program has written to the file during the wait: it is copied again.
						await source.removeFile(copy, created);
						continue;
					}
					await source.replaceFile(file.path, copy, sourceIdentities.get(file.path)!);
					linkedPaths.delete(file.path);
				} catch (error) {
					if (created) await source.removeFile(copy, created);
					throw error;
				} finally {
					await source.prepare({ files: [] }, { reserve: false, writable: false });
				}
			}
		}
	};
	/** Keep the old copy of a file unless the destination has it at this moment. Nothing stays open there, so that the moved data can be deleted. */
	const assertMoved = async (file: (typeof files)[number]): Promise<void> => {
		// Data that are being deleted go from both places.
		if (isWanted?.() === false) return;
		const isThere = async (): Promise<boolean> => {
			const moved = await openDataset(targetRoot);
			try {
				const copy = copies.get(file.path);
				return copy ? await isAsWritten(moved, file, manifest, copy, assertWanted) : (await moved.statFile(file.path))?.identity === sourceIdentities.get(file.path);
			} finally {
				await moved.close();
			}
		};
		const looking = isThere();
		released?.(looking.catch(() => {}));
		let there = false;
		try {
			there = await looking;
		} catch (error) {
			if (isWanted?.() !== false) throw error;
		}
		if (!there && isWanted?.() !== false) throw new CodedError(ErrorCodes.FS_FILE_CHANGED, 'The moved file was changed or removed');
	};
	try {
		await source.prepare(manifest, { reserve: false, writable: false });
		releaseFiles = await takeFiles(async () => {
			sourceIdentities = await snapshot(source, manifest);
			return files.flatMap(file => sourceIdentities.get(file.path) ?? []);
		});
		// The item may have been deleted or replaced during the wait.
		assertCurrent?.();
		const sizes = new Map<string, number>();
		const sourceGuards = new Map<string, DatasetContentGuard>();
		const sourceDevices = new Set<string>();
		let uniqueSources = true;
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
		const destinationTaken = await beforeWrite?.();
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
		destinationTaken?.();
		linkedMove = process.platform !== 'win32' && uniqueSources && rootInfo?.device !== undefined && sourceDevices.size === 1 && sourceDevices.has(rootInfo.device);
		// Content that stays under another name, or for another item, is not lost with a write that comes late, and
		// whoever keeps it open, such as an upload, need not let go of it.
		const leaving = (isUsed?: DatasetUse): typeof files => files.filter(({ path }) => !isUsed?.(path) && sourceInfos.get(path)!.links <= ownedCounts.get(sourceIdentities.get(path)!)!);
		if (!linkedMove && process.platform !== 'win32') await checkCopySources(source, leaving(await look?.(datasetRootPath(sourceRoot))), sourceIdentities);
		// A move within one filesystem links the files instead of copying them, so it needs no space.
		const copyBytes = (copied = files): bigint => copied.reduce((bytes, file) => bytes + BigInt(sizes.get(file.path)!), 0n);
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
		// Files that stay for another item are copied from the start: a linked one could not be replaced by a
		// copy later, as an item added in the destination may be reading it by then.
		if (linkedMove) removal = await findUsed?.(datasetRootPath(sourceRoot));
		const shared = new Set(files.filter(file => removal?.isUsed(file.path)));
		await checkDatasetCopySpace(datasetRootPath(destination), copyBytes([...shared]));
		const createTargetsIndividually = linkedMove;
		await target.prepare(manifest, { reserve: linkedMove ? 'directories' : true, writable: true, exclusive: true });
		// Files to be linked are not there yet, and one that is belongs to another move.
		targetIdentities = await snapshot(target, manifest, !linkedMove);
		if (!linkedMove)
			for (const { path } of files) {
				const info = await target.statFile(path);
				if (info) reserved.set(path, info);
			}
		for (const [path, size] of sizes) if (size === 0) finished.add(path);
		const totalFiles = files.length;
		const totalBytes = files.reduce((sum, file) => sum + sizes.get(file.path)!, 0);
		let completedFiles = 0;
		let completedBytes = 0;
		progress({ type: 'file-list', totalFiles, completedFiles, totalBytes, completedBytes, files: files.map(({ path }) => ({ path, size: sizes.get(path)! })) });
		let linkPhase = false;
		// The files to link come first, as the first of them shows whether the disk has links at all.
		for (const file of [...files.filter(file => !shared.has(file)), ...shared]) {
			if (linkedMove && shared.has(file)) {
				try {
					await target.prepare({ files: [file] }, { reserve: false, writable: true });
				} catch (error) {
					// Another move may have linked its own file there, which is no unsafe path of this item.
					await target.prepare({ files: [] }, { reserve: false, writable: false });
					if (await target.statFile(file.path)) throw Object.assign(new Error('Destination file exists'), { code: 'EEXIST' });
					throw error;
				}
			} else if (linkedMove) {
				if (!linkPhase) {
					await target.prepare(manifest, { reserve: false, writable: false });
					linkPhase = true;
				}
				try {
					await source.linkFileTo(file.path, target, sourceIdentities.get(file.path)!);
				} catch (error) {
					if (!(error instanceof CodedError) || error.code !== ErrorCodes.FS_MOVE_UNSUPPORTED || linkedPaths.size !== 0) throw error;
					await checkCopySources(source, leaving(removal?.isUsed), sourceIdentities);
					await checkDatasetCopySpace(datasetRootPath(destination), copyBytes());
					await target.prepare(manifest, { reserve: false, writable: true });
					linkedMove = false;
					// Copying takes long, and nobody has to wait for that; who uses the files is asked again after it.
					removal?.end();
					removal = undefined;
				}
				if (linkedMove) {
					linkedPaths.add(file.path);
					finished.add(file.path);
					targetIdentities.set(file.path, sourceIdentities.get(file.path)!);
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
				// It stands beside linked files, which keep theirs. Before the look at it, as this changes its times.
				if (linkedMove) await input.copyPermissionsTo?.(output);
				const opened = await output.stat();
				targetIdentities.set(file.path, opened.identity);
				if (createTargetsIndividually) reserved.set(file.path, opened);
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
						(...now) => {
							[bytes, soon] = now;
							if (bytes === sizes.get(file.path)) finished.add(file.path);
						},
						copy => copies.set(file.path, copy)
					);
					sourceGuards.set(file.path, guard);
					completedBytes += guard.size;
				} catch (error) {
					if (error instanceof CodedError && error.code === ErrorCodes.LISH_INVALID_MANIFEST) finished.delete(file.path);
					throw error;
				} finally {
					await output.close();
					// Asked anew: Windows may set the time of the last write only now. What is in a file the move has not written to is somebody
					// else's, and so is what gave one a size that neither the move nor the download of another item gives it.
					const info = bytes === 0 || copies.has(file.path) ? undefined : await target.statFile(file.path).catch(() => undefined);
					if (info && (info.size === file.size || (info.size >= bytes && info.size <= soon))) reserved.set(file.path, info);
				}
			} finally {
				await input.close();
			}
			completedFiles++;
			progress({ type: 'file', path: file.path, totalFiles, completedFiles, totalBytes, completedBytes });
		}
		removal ??= await findUsed?.(datasetRootPath(sourceRoot));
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
		// Somebody else may have removed or changed a file since it was written, and the source is the only copy then.
		for (const file of files) {
			const copy = copies.get(file.path);
			if (copy) {
				if (!(await isAsWritten(target, file, manifest, copy, assertWanted))) throw new CodedError(ErrorCodes.FS_FILE_CHANGED);
				continue;
			}
			const current = await target.statFile(file.path);
			if (!current || current.identity !== targetIdentities.get(file.path) || current.size !== sizes.get(file.path)) throw new CodedError(ErrorCodes.FS_FILE_CHANGED);
		}
		for (const [path, version] of linkedVersions) {
			const current = await target.statFile(path);
			if (!current || current.size !== version.size || current.modified !== version.modified || current.changed !== version.changed) throw new CodedError(ErrorCodes.FS_FILE_CHANGED);
		}
		await target.assertPathBinding();
		assertCurrent?.();
		commitStarted = true;
		commit();
		committed = true;
		try {
			await source.assertPathBinding();
			// The old copy is read once more before it goes; a deletion of the moved data can start before that.
			releaseVolume = await keepVolumeReady(destination.base);
			await target.close().catch(error => result.cleanupWarnings.push(cleanupWarning('target-close', error)));
			target = undefined;
			released?.();
			// Many files can stay for one reason, but where a file was put aside is told of each.
			const stays = (error: unknown): void => {
				const warning = cleanupWarning('source-cleanup', error);
				if (warning.retainedDirectory || !result.cleanupWarnings.some(({ stage, code }) => stage === warning.stage && code === warning.code)) result.cleanupWarnings.push(warning);
			};
			if (await removeContents(source, manifest, sourceIdentities, sourceRoot.kind === 'derived', linkedMove ? undefined : sourceGuards, removal?.isUsed, { assertRemovable: assertMoved, stays })) result.cleanupWarnings.push({ stage: 'source-cleanup', code: 'ENOTEMPTY' });
		} catch (error) {
			result.cleanupWarnings.push(cleanupWarning('source-cleanup', error));
		}
	} catch (error) {
		if (target && !commitStarted) {
			try {
				await target.prepare({ files: [] }, { reserve: false, writable: false });
				// Data that are being deleted need no files of their own.
				if (removal && linkedPaths.size && isWanted?.() !== false) await separate(target, removal).catch(error => console.warn('A file another item uses stays linked to its old copy:', error));
				const others = await findUsed?.(datasetRootPath(targetRoot), true);
				const isUsed = others?.isUsed;
				const rollbackIdentities = new Map(targetIdentities);
				// The only name a file is left with is never removed.
				for (const path of linkedPaths) if (!(await hasBothNames(target, path))) rollbackIdentities.delete(path);
				// Data that are being deleted lose the old name as well, so a file that was edited meanwhile keeps the new one.
				if (isWanted?.() === false)
					for (const path of linkedPaths) {
						const [current, before] = [await target.statFile(path).catch(() => null), sourceInfos.get(path)!];
						if (current && (current.size !== before.size || current.modified !== before.modified)) rollbackIdentities.delete(path);
					}
				/** Whether a file of the copy is as the move left it, or an item that has left it to the move, or is gone. A look at one that was replaced fails. */
				const isUntouched = async (target: SafeDataset, file: (typeof files)[number]): Promise<boolean> => {
					const copy = copies.get(file.path);
					if (copy && (await isAsWritten(target, file, manifest, copy, () => {}))) return true;
					const left = isUsed?.(file.path) ? undefined : others?.left?.get(file.path);
					if (left && (await isAsLeft(target, file.path, left))) return true;
					const before = reserved.get(file.path);
					return !copy && (!before || isUnchanged(before, await target.statFile(file.path)));
				};
				for (const file of files) {
					const identity = rollbackIdentities.get(file.path);
					rollbackIdentities.delete(file.path);
					if (!identity) continue;
					// Nor is what somebody else has put in the place of a copy.
					if (!(await isUntouched(target, file).catch(() => false))) continue;
					// A file whose copying did not end has nothing for anybody, unless the download of another item has completed it since.
					if (isUsed?.(file.path) && (finished.has(file.path) || (await isWhole(target, file, manifest)))) continue;
					await target.removeFile(file.path, identity);
				}
				await removeContents(target, manifest, rollbackIdentities, targetCreated, undefined, isUsed);
			} catch (cleanupError) {
				console.warn('The incomplete copy could not be removed safely:', cleanupError);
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
		releaseVolume();
		releaseFiles();
	}
	if (failed) throw failure;
	return result;
}
