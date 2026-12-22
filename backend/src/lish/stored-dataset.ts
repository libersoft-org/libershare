import type { ILISH, IStoredLISH } from '@shared';
import type { DataServer } from './data-server.ts';
import { openDataset, type DatasetRoot, type SafeDataset } from './safe-dataset-files.ts';
import type { DatasetEntryInfo } from './safe-dataset-types.ts';
import { conservativeDatasetRoot } from './dataset-root.ts';

/** Open the stored dataset and ask about it; for a dataset that is not there the answer is `nothing`. */
async function askStoredDataset<T>(dataServer: DataServer, lish: IStoredLISH, nothing: T, ask: (dataset: SafeDataset) => Promise<T>): Promise<T> {
	if (!lish.directory) return nothing;
	let dataset;
	try {
		dataset = await openDataset(dataServer.getDatasetRoot(lish.id) ?? conservativeDatasetRoot(lish.directory));
		await dataset.prepare(lish, { reserve: false, writable: false });
		return await ask(dataset);
	} catch (error: any) {
		if (error.code === 'ENOENT') return nothing;
		throw error;
	} finally {
		await dataset?.close();
	}
}

/**
 * Whether the content of every file is on disk. A missing empty file has none, so it is told by
 * {@link storedDatasetStructurePresent}. Completion in the DB does not authorize following links on disk.
 */
export function storedDatasetFilesPresent(dataServer: DataServer, lish: IStoredLISH): Promise<boolean> {
	return askStoredDataset(dataServer, lish, false, async dataset => {
		for (const file of lish.files ?? []) {
			const info = await dataset.statFile(file.path);
			if ((info?.size ?? 0) !== file.size) return false;
		}
		return true;
	});
}

/** Whether a directory holds a file that a download of the LISH would write over. One that cannot be read may. */
export async function holdsDatasetFiles(root: DatasetRoot, lish: Pick<ILISH, 'files'>): Promise<boolean> {
	try {
		const dataset = await openDataset(root);
		try {
			for (const file of lish.files ?? []) {
				const info = await dataset.statFile(file.path);
				if (info && (info.size > 0 || file.size > 0)) return true;
			}
			return false;
		} finally {
			await dataset.close();
		}
	} catch (error: any) {
		return error.code !== 'ENOENT';
	}
}

/**
 * A short text that is another one once a file with content was replaced or written to, even with
 * the same size. `seen` describes the files by path; undefined when one of them is missing there.
 * The identity of a file is left out: some disks number their files anew each time they are looked up.
 */
export function datasetStamp(lish: IStoredLISH, seen: ReadonlyMap<string, DatasetEntryInfo>): string | undefined {
	const hasher = new Bun.CryptoHasher('sha256');
	for (const file of lish.files ?? []) {
		if (file.size === 0) continue;
		const info = seen.get(file.path);
		if (!info) return undefined;
		hasher.update(JSON.stringify([file.path, info.size, info.modified, info.changed]));
	}
	return hasher.digest('hex');
}

/** The {@link datasetStamp} of the files on disk now. */
export function storedDatasetStamp(dataServer: DataServer, lish: IStoredLISH): Promise<string | undefined> {
	return askStoredDataset<string | undefined>(dataServer, lish, undefined, async dataset => {
		const seen = new Map<string, DatasetEntryInfo>();
		for (const file of lish.files ?? []) {
			const info = file.size > 0 ? await dataset.statFile(file.path) : null;
			if (info) seen.set(file.path, info);
		}
		return datasetStamp(lish, seen);
	});
}

/**
 * Whether every folder and every empty file the manifest declares is on disk. Asked apart from the
 * content: these are simply created again, while a file without its content has to be checked anew.
 */
export function storedDatasetStructurePresent(dataServer: DataServer, lish: IStoredLISH): Promise<boolean> {
	return askStoredDataset(dataServer, lish, false, async dataset => {
		for (const directory of lish.directories ?? []) if (!(await dataset.statDirectory(directory.path))) return false;
		for (const file of lish.files ?? []) if (file.size === 0 && !(await dataset.statFile(file.path))) return false;
		return true;
	});
}
