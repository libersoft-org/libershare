/**
 * Shared busy state for LISHs that are moving or verifying.
 * While busy, upload and download MUST be blocked.
 *
 * It also keeps the work that reads a dataset for longer than one call (a media session): such
 * work registers here, is told to stop when the LISH turns busy or its files are closed for a
 * delete or move, and those wait until it has stopped. Lock order, wherever more than one is
 * taken: LISH ownership (lish-ownership.ts) first, then this state, then the files.
 */

export type BusyReason = 'moving' | 'verifying' | 'deleting';

const busyLishs = new Map<string, BusyReason>();
/** Registered long reads per LISH, each with the controller that tells it to stop. */
const datasetUses = new Map<string, Set<AbortController>>();
/** Datasets whose files are closed for a delete or move, with the number of operations holding them closed. */
const closedDatasets = new Map<string, number>();
const idleWaiters = new Map<string, Array<() => void>>();

export function setBusy(lishID: string, reason: BusyReason): void {
	busyLishs.set(lishID, reason);
	interruptDatasetUses(lishID);
}

export function clearBusy(lishID: string): void {
	busyLishs.delete(lishID);
}

export function isBusy(lishID: string): boolean {
	return busyLishs.has(lishID);
}

export function getBusyReason(lishID: string): BusyReason | undefined {
	return busyLishs.get(lishID);
}

export function getBusyLishs(): Map<string, BusyReason> {
	return busyLishs;
}

/** A registered long read of a dataset; see {@link useDataset}. */
export interface DatasetUse {
	/** Aborts when the LISH turns busy or its files are being closed: stop reading, then release. */
	readonly signal: AbortSignal;
	/** The use has stopped touching the dataset. Safe to call more than once. */
	release(): void;
}

/**
 * Register work that reads a dataset beyond one call. Refused (`undefined`) while the LISH is
 * busy or its files are closed, so nothing new starts on data that is being moved, verified or
 * deleted.
 */
export function useDataset(lishID: string): DatasetUse | undefined {
	if (busyLishs.has(lishID) || closedDatasets.has(lishID)) return undefined;
	const controller = new AbortController();
	let uses = datasetUses.get(lishID);
	if (!uses) datasetUses.set(lishID, (uses = new Set()));
	uses.add(controller);
	return {
		signal: controller.signal,
		release: () => {
			const current = datasetUses.get(lishID);
			if (!current?.delete(controller) || current.size > 0) return;
			datasetUses.delete(lishID);
			for (const wake of idleWaiters.get(lishID) ?? []) wake();
			idleWaiters.delete(lishID);
		},
	};
}

/** Whether a registered use of the dataset has not been released yet. */
export function datasetInUse(lishID: string): boolean {
	return datasetUses.has(lishID);
}

/** Resolves once no registered use of the dataset is left. */
export function whenDatasetIdle(lishID: string): Promise<void> {
	if (!datasetUses.has(lishID)) return Promise.resolve();
	return new Promise(resolve => {
		const waiters = idleWaiters.get(lishID);
		if (waiters) waiters.push(resolve);
		else idleWaiters.set(lishID, [resolve]);
	});
}

function interruptDatasetUses(lishID: string): void {
	for (const controller of datasetUses.get(lishID) ?? []) controller.abort();
}

/**
 * Close a dataset for a delete or move of its files, in the order maintenance uses everywhere:
 * refuse new uses, tell the running ones to stop, wait until they have. Returns the function
 * that opens the dataset again; every close must be matched by it.
 */
export async function closeDataset(lishID: string): Promise<() => void> {
	closedDatasets.set(lishID, (closedDatasets.get(lishID) ?? 0) + 1);
	interruptDatasetUses(lishID);
	await whenDatasetIdle(lishID);
	let reopened = false;
	return () => {
		if (reopened) return;
		reopened = true;
		const count = (closedDatasets.get(lishID) ?? 1) - 1;
		if (count > 0) closedDatasets.set(lishID, count);
		else closedDatasets.delete(lishID);
	};
}
