import type { IStoredLISH } from '@shared';
import type { DataServer } from './data-server.ts';
import { openDataset, type SafeDataset } from './safe-dataset-files.ts';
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
 * Whether every file with data is on disk. Completion in the DB does not authorize following links on disk.
 * An empty file has no data to lose: {@link storedDatasetFoldersPresent} asks about it.
 */
export function storedDatasetFilesPresent(dataServer: DataServer, lish: IStoredLISH): Promise<boolean> {
	return checkStoredDataset(dataServer, lish, async dataset => {
		for (const file of lish.files ?? []) {
			const info = await dataset.statFile(file.path);
			if (info ? info.size !== file.size : file.size > 0) return false;
		}
		return true;
	});
}

/**
 * Whether every folder and empty file the manifest declares is on disk. Asked apart from the files
 * with data: these are simply created again, while a missing file means its content has to be checked anew.
 */
export function storedDatasetFoldersPresent(dataServer: DataServer, lish: IStoredLISH): Promise<boolean> {
	return checkStoredDataset(dataServer, lish, async dataset => {
		for (const directory of lish.directories ?? []) if (!(await dataset.statDirectory(directory.path))) return false;
		for (const file of lish.files ?? []) if (file.size === 0 && !(await dataset.statFile(file.path))) return false;
		return true;
	});
}
