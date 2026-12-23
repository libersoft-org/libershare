import { lstatSync, type Stats } from 'node:fs';
import { join, posix } from 'node:path';
import type { ILISHDetail } from '@shared';

/**
 * Whether a LISH with every chunk here lacks a folder or an empty file on the disk. No chunk stands for
 * those, so the database cannot tell. Only what nothing else implies is looked at: a folder with something
 * in it is there when its content is.
 */
export function lacksStructure({ directory, files, directories, verifiedChunks, totalChunks }: Pick<ILISHDetail, 'directory' | 'files' | 'directories' | 'verifiedChunks' | 'totalChunks'>): boolean {
	if (!directory || verifiedChunks < totalChunks) return false;
	const parents = new Set<string>();
	for (const list of [files, directories]) for (const { path } of list) for (let parent = posix.dirname(path); parent !== '.' && !parents.has(parent); parent = posix.dirname(parent)) parents.add(parent);
	return files.some(file => file.size === 0 && !isThere(join(directory, file.path), info => info.isFile())) || directories.some(({ path }) => !parents.has(path) && !isThere(join(directory, path), info => info.isDirectory()));
}

/** Whether an entry of the wanted kind has that name. One that cannot be looked at is not said to be missing. */
function isThere(path: string, isWanted: (info: Stats) => boolean): boolean {
	try {
		return isWanted(lstatSync(path));
	} catch (error: any) {
		return error.code !== 'ENOENT' && error.code !== 'ENOTDIR';
	}
}
