import { lstat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { join } from 'node:path';
import type { DiskFault, ILISHDetail, ILISHListResult, ILISHSummary } from '@shared';
import type { LISHEntries } from '../db/lishs.ts';
import type { DataServer } from './data-server.ts';

/** How many files are looked at together: enough for a list of thousands, and no flood for a slow disk. */
const LOOKUPS = 32;

/**
 * What the disk has other than the LISH lists. The content of the files is not read, only their size:
 * a verification does the rest. 'changed' wins over 'missing', because a download writes over what is there.
 */
export async function findDiskFault({ directory, files, directories }: LISHEntries): Promise<DiskFault | undefined> {
	const wanted = [...directories.map(({ path }) => ({ path, isAsListed: (info: Stats) => info.isDirectory() })), ...files.map(({ path, size }) => ({ path, isAsListed: (info: Stats) => info.isFile() && info.size === size }))];
	let isMissing = false;
	for (let start = 0; start < wanted.length; start += LOOKUPS) {
		const faults = await Promise.all(wanted.slice(start, start + LOOKUPS).map(({ path, isAsListed }) => faultOf(join(directory, path), isAsListed)));
		if (faults.includes('changed')) return 'changed';
		isMissing ||= faults.includes('missing');
	}
	return isMissing ? 'missing' : undefined;
}

/** The LISH with `diskFault` set when the disk has something else than it lists. Where chunks are missing nothing more is asked: the data are not whole anyway. */
export async function withDiskChecked<T extends ILISHSummary | ILISHDetail>(dataServer: DataServer, lish: T): Promise<T> {
	const diskFault = lish.verifiedChunks >= lish.totalChunks ? await dataServer.findDiskFault(lish.id) : undefined;
	return diskFault ? { ...lish, diskFault } : lish;
}

/** The list with every item as {@link withDiskChecked} gives it. */
export async function listWithDiskChecked(dataServer: DataServer, list: ILISHListResult): Promise<ILISHListResult> {
	const items: ILISHSummary[] = [];
	for (const item of list.items) items.push(await withDiskChecked(dataServer, item));
	return { ...list, items };
}

/** What is wrong with one path. Nothing is said of one that cannot be looked at. */
async function faultOf(path: string, isAsListed: (info: Stats) => boolean): Promise<DiskFault | undefined> {
	try {
		return isAsListed(await lstat(path)) ? undefined : 'changed';
	} catch (error: any) {
		if (error.code === 'ENOENT') return 'missing';
		// A file has the name of a folder on the way.
		return error.code === 'ENOTDIR' ? 'changed' : undefined;
	}
}
