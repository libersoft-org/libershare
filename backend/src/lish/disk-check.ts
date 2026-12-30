import { lstat, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { DiskFault, ILISHDetail, ILISHListResult, ILISHSummary, IStoredLISH } from '@shared';
import type { LISHEntries } from '../db/lishs.ts';
import type { DataServer } from './data-server.ts';
import { filesBeingAllocated } from './files-being-allocated.ts';

/** How many files are looked at together: enough for a list of thousands, and no flood for a slow disk. */
const LOOKUPS = 32;

/**
 * What the disk has other than the LISH lists. The files are compared by their size: a verification does
 * the rest. 'changed' wins, because a download writes over what is there; 'unreadable' wins over 'missing',
 * because more may be wrong where nothing can be looked at. A link in the place of a folder is 'changed' too:
 * the backend does not follow it.
 *
 * @param isOwn whether the backend made `directory` itself; one the user has chosen may be a link.
 */
export async function findDiskFault({ directory, isOwn, files, directories }: LISHEntries & { directory: string; isOwn?: boolean }): Promise<DiskFault | undefined> {
	const wanted: { path: string; size?: number }[] = [...Array.from(foldersOf({ files, directories }), path => ({ path })), ...files];
	// Asked about itself: Windows says of a path under a file only that it does not exist.
	if (wanted.length > 0) wanted.unshift({ path: '' });
	const found = new Set<DiskFault | undefined>();
	for (let start = 0; start < wanted.length && !found.has('changed'); start += LOOKUPS) {
		for (const fault of await Promise.all(wanted.slice(start, start + LOOKUPS).map(({ path, size }) => faultOf(join(directory, path), size, path === '' && !isOwn)))) found.add(fault);
	}
	return (['changed', 'unreadable', 'missing'] as const).find(fault => found.has(fault));
}

/**
 * The LISH with `diskFault` set when the disk has something else than it lists. Of one that lacks chunks
 * 'missing' is not told: files that are not there yet are nothing unusual, but a resume writes over the others.
 */
export async function withDiskChecked<T extends ILISHSummary | ILISHDetail>(dataServer: DataServer, lish: T): Promise<T> {
	const diskFault = await dataServer.findDiskFault(lish.id);
	return diskFault && (diskFault !== 'missing' || lish.verifiedChunks >= lish.totalChunks) ? { ...lish, diskFault } : lish;
}

/**
 * The list with items as {@link withDiskChecked} gives them.
 *
 * @param starts look only at the LISHs whose ID starts with one of these: a slow disk of another one is then no matter.
 */
export async function listWithDiskChecked(dataServer: DataServer, list: ILISHListResult, starts?: readonly string[]): Promise<ILISHListResult> {
	const items: ILISHSummary[] = [];
	for (const item of list.items) items.push(!starts || starts.some(start => item.id.startsWith(start)) ? await withDiskChecked(dataServer, item) : item);
	return { ...list, items };
}

/**
 * Take the chunks of files that are gone or have another size for not downloaded: a download fills such
 * files with zeros first, whatever they hold.
 *
 * @param mayForget asked after the look: a disk that went away during it makes every file seem gone.
 * @param withdrawn whether the LISH may have been replaced while the disk was looked at: what was found then says nothing about the new one.
 */
export async function forgetResizedFiles(dataServer: DataServer, lish: IStoredLISH, mayForget: () => Promise<boolean>, withdrawn: () => boolean): Promise<void> {
	const { files = [] } = lish;
	const directory = dataServer.getDataPath(lish.id);
	if (!directory) return;
	const resized: number[] = [];
	for (let start = 0; start < files.length; start += LOOKUPS) {
		const kept = await Promise.all(
			files.slice(start, start + LOOKUPS).map(({ path, size }) =>
				lstat(join(directory, path)).then(
					info => info.size === size,
					error => error.code !== 'ENOENT' && error.code !== 'ENOTDIR'
				)
			)
		);
		for (const [offset, same] of kept.entries()) if (!same) resized.push(start + offset);
	}
	if (resized.length === 0 || !(await mayForget())) return;
	// Data that were moved meanwhile are looked at anew where they are now.
	if (!withdrawn() && dataServer.getDataPath(lish.id) === directory) dataServer.resetChunksOfFiles(lish.id, resized);
}

/** The folders a LISH lists, and those its files and folders are in without being listed. */
function foldersOf({ files, directories }: LISHEntries): Set<string> {
	const folders = new Set(directories.map(({ path }) => path));
	for (const { path } of [...directories, ...files]) {
		for (let parent = dirname(path); parent !== '.' && !folders.has(parent); parent = dirname(parent)) folders.add(parent);
	}
	return folders;
}

/** What is wrong with one path: a file of that size, or a folder when no size is given, which may be a link only when that is allowed. */
async function faultOf(path: string, size: number | undefined, mayBeLink: boolean): Promise<DiskFault | undefined> {
	try {
		// Asked before the size and after it: the writing may end or begin in between.
		const filling = filesBeingAllocated.has(resolve(path));
		const info = await (mayBeLink ? stat : lstat)(path);
		if (size === undefined) return info.isDirectory() ? undefined : 'changed';
		if (!info.isFile()) return 'changed';
		if (info.size === size) return undefined;
		return info.size === 0 || filling || filesBeingAllocated.has(resolve(path)) ? 'missing' : 'changed';
	} catch (error: any) {
		if (error.code === 'ENOENT') return 'missing';
		// A file has the name of a folder on the way.
		return error.code === 'ENOTDIR' ? 'changed' : 'unreadable';
	}
}
