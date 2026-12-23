import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import type { DiskFault, ILISHDetail, ILISHListResult, ILISHSummary } from '@shared';
import type { LISHEntries } from '../db/lishs.ts';
import type { DataServer } from './data-server.ts';

/** How many files are looked at together: enough for a list of thousands, and no flood for a slow disk. */
const LOOKUPS = 32;

/** How much of the start of a file tells whether anything was written to it. */
const START_BYTES = 4096;

/**
 * What the disk has other than the LISH lists. The files are compared by their size: a verification does
 * the rest. 'changed' wins, because a download writes over what is there; 'unreadable' wins over 'missing',
 * because more may be wrong where nothing can be looked at.
 */
export async function findDiskFault({ directory, files, directories }: LISHEntries): Promise<DiskFault | undefined> {
	const wanted: { path: string; size?: number }[] = [...directories.map(({ path }) => ({ path })), ...files];
	const found = new Set<DiskFault | undefined>();
	for (let start = 0; start < wanted.length && !found.has('changed'); start += LOOKUPS) {
		for (const fault of await Promise.all(wanted.slice(start, start + LOOKUPS).map(({ path, size }) => faultOf(join(directory, path), size)))) found.add(fault);
	}
	return (['changed', 'unreadable', 'missing'] as const).find(fault => found.has(fault));
}

/**
 * The LISH with `diskFault` set when the disk has something else than it lists. Of one that lacks chunks
 * only 'changed' is told: files that are not there yet are nothing unusual, but a resume writes over the others.
 */
export async function withDiskChecked<T extends ILISHSummary | ILISHDetail>(dataServer: DataServer, lish: T): Promise<T> {
	const diskFault = await dataServer.findDiskFault(lish.id);
	return diskFault && (diskFault === 'changed' || lish.verifiedChunks >= lish.totalChunks) ? { ...lish, diskFault } : lish;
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

/** What is wrong with one path: a file of that size, or a folder when no size is given. */
async function faultOf(path: string, size: number | undefined): Promise<DiskFault | undefined> {
	try {
		const info = await lstat(path);
		if (size === undefined) return info.isDirectory() ? undefined : 'changed';
		if (!info.isFile()) return 'changed';
		if (info.size === size) return undefined;
		// A download that was stopped while it took its space leaves a shorter file of zeros, which nobody wrote.
		return info.size < size && (await startsWithZeros(path)) ? 'missing' : 'changed';
	} catch (error: any) {
		if (error.code === 'ENOENT') return 'missing';
		// A file has the name of a folder on the way.
		return error.code === 'ENOTDIR' ? 'changed' : 'unreadable';
	}
}

/** Whether the start of a file holds nothing but zeros, as an empty one does. */
async function startsWithZeros(path: string): Promise<boolean> {
	const file = await open(path, 'r');
	try {
		const { bytesRead, buffer } = await file.read(Buffer.alloc(START_BYTES), 0, START_BYTES, 0);
		return buffer.subarray(0, bytesRead).every(byte => byte === 0);
	} finally {
		await file.close();
	}
}
