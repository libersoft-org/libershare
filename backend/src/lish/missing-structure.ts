import { lstat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { join, posix } from 'node:path';
import type { ILISHDetail, ILISHListResult, ILISHSummary } from '@shared';
import type { LISHStructure } from '../db/lishs.ts';
import type { DataServer } from './data-server.ts';

/**
 * Whether the directory of a LISH lacks one of its folders or empty files, or an empty file has content
 * there. No chunk stands for those, so the database cannot tell. Only what nothing else implies is looked
 * at: a folder with something in it is there when its content is.
 */
export async function lacksStructure({ directory, files, directories }: LISHStructure): Promise<boolean> {
	const parents = new Set<string>();
	for (const list of [files, directories]) for (const { path } of list) for (let parent = posix.dirname(path); parent !== '.' && !parents.has(parent); parent = posix.dirname(parent)) parents.add(parent);
	for (const { path, size } of files) if (size === 0 && !(await isThere(join(directory, path), info => info.isFile() && info.size === 0))) return true;
	for (const { path } of directories) if (!parents.has(path) && !(await isThere(join(directory, path), info => info.isDirectory()))) return true;
	return false;
}

/** The LISH with `lacksStructure` set when the disk lacks something of it. Where chunks are missing nothing more is asked: the data are not whole anyway. */
export async function withStructureChecked<T extends ILISHSummary | ILISHDetail>(dataServer: DataServer, lish: T): Promise<T> {
	return lish.verifiedChunks >= lish.totalChunks && (await dataServer.lacksStructure(lish.id)) ? { ...lish, lacksStructure: true } : lish;
}

/** The list with every item as {@link withStructureChecked} gives it. */
export async function listWithStructureChecked(dataServer: DataServer, list: ILISHListResult): Promise<ILISHListResult> {
	const items: ILISHSummary[] = [];
	for (const item of list.items) items.push(await withStructureChecked(dataServer, item));
	return { ...list, items };
}

/** Whether what has that name is as wanted. One that cannot be looked at is not said to be missing. */
async function isThere(path: string, isWanted: (info: Stats) => boolean): Promise<boolean> {
	try {
		return isWanted(await lstat(path));
	} catch (error: any) {
		return error.code !== 'ENOENT' && error.code !== 'ENOTDIR';
	}
}
