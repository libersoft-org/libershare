import type { IStoredLISH } from '@shared';
import type { DataServer } from './data-server.ts';
import { openDataset, type SafeDataset } from './safe-dataset-files.ts';
import type { DatasetEntryInfo } from './safe-dataset-types.ts';
import { conservativeDatasetRoot } from './dataset-root.ts';

/** Open the stored dataset and ask `present` about it; a dataset that is not there holds nothing. */
async function checkStoredDataset(dataServer: DataServer, lish: IStoredLISH, present: (dataset: SafeDataset) => Promise<boolean>): Promise<boolean> {
	if (!lish.directory) return false;
	let dataset;
	try {
		dataset = await openDataset(dataServer.getDatasetRoot(lish.id) ?? conservativeDatasetRoot(lish.directory));
		await dataset.prepare(lish, { reserve: false, writable: true });
		return await present(dataset);
	} catch (error: any) {
		if (error.code === 'ENOENT') return false;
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
	return checkStoredDataset(dataServer, lish, async dataset => {
		for (const file of lish.files ?? []) {
			const info = await dataset.statFile(file.path);
			if ((info?.size ?? 0) !== file.size) return false;
		}
		return true;
	});
}

/** Whether a file with content is no longer the one `seen` describes: replaced, or written to since. */
export function storedDatasetFilesChanged(dataServer: DataServer, lish: IStoredLISH, seen: ReadonlyMap<string, DatasetEntryInfo>): Promise<boolean> {
	return checkStoredDataset(dataServer, lish, async dataset => {
		for (const file of lish.files ?? []) {
			if (file.size === 0) continue;
			const before = seen.get(file.path);
			const now = await dataset.statFile(file.path);
			if (!before || !now || now.identity !== before.identity || now.size !== before.size || now.modified !== before.modified || now.changed !== before.changed) return true;
		}
		return false;
	});
}

/**
 * Whether every folder and every empty file the manifest declares is on disk. Asked apart from the
 * content: these are simply created again, while a file without its content has to be checked anew.
 */
export function storedDatasetStructurePresent(dataServer: DataServer, lish: IStoredLISH): Promise<boolean> {
	return checkStoredDataset(dataServer, lish, async dataset => {
		for (const directory of lish.directories ?? []) if (!(await dataset.statDirectory(directory.path))) return false;
		for (const file of lish.files ?? []) if (file.size === 0 && !(await dataset.statFile(file.path))) return false;
		return true;
	});
}
