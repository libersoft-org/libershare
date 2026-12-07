import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { clearBusy, closeDataset, datasetInUse, getBusyReason, setBusy, useDataset, whenDatasetIdle } from '../../../src/api/busy.ts';
import { type ChunkID } from '@shared';

const hash = (text: string): ChunkID => new Bun.CryptoHasher('sha256').update(text).digest('hex') as ChunkID;
const exists = (path: string): Promise<boolean> =>
	access(path).then(
		() => true,
		() => false
	);
const ID = 'gate-lish';

afterEach(() => clearBusy(ID));

test('a busy LISH admits no new use and tells the running ones to stop', () => {
	const use = useDataset(ID)!;
	expect(use.signal.aborted).toBe(false);
	setBusy(ID, 'verifying');
	expect(use.signal.aborted).toBe(true);
	expect(useDataset(ID)).toBeUndefined();
	use.release();
	clearBusy(ID);
	const again = useDataset(ID);
	expect(again).toBeDefined();
	again!.release();
});

test('closing a dataset waits for every use and admits none until it is opened again', async () => {
	const first = useDataset(ID)!;
	const second = useDataset(ID)!;
	let closed = false;
	const closing = closeDataset(ID).then(reopen => {
		closed = true;
		return reopen;
	});
	await Bun.sleep(10);
	expect(first.signal.aborted && second.signal.aborted).toBe(true);
	expect(useDataset(ID)).toBeUndefined();
	first.release();
	await Bun.sleep(10);
	expect(closed).toBe(false);
	second.release();
	second.release();
	const reopen = await closing;
	expect(datasetInUse(ID)).toBe(false);
	expect(useDataset(ID)).toBeUndefined();
	reopen();
	const after = useDataset(ID)!;
	expect(after.signal.aborted).toBe(false);
	after.release();
	await whenDatasetIdle(ID);
});

async function storedDataset(withFinal = false) {
	const base = await mkdtemp(join(tmpdir(), 'lish-dataset-gate-'));
	const db = openDatabase(base);
	const data = new DataServer(db);
	const source = join(base, 'source');
	const final = join(base, 'final');
	await mkdir(source);
	await writeFile(join(source, 'data.bin'), 'abcd');
	const lish = { id: ID, name: 'source', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256' as const, directory: source, files: [{ path: 'data.bin', size: 4, checksums: [hash('abcd')] }], chunks: [hash('abcd')] };
	if (withFinal) data.addDataset({ ...lish, finalDirectory: final }, { kind: 'explicit', path: source }, { kind: 'explicit', path: final });
	else data.addDataset(lish, { kind: 'explicit', path: source });
	const handlers = initLISHsHandlers(
		data,
		() => {},
		() => {},
		await Settings.create(base)
	);
	return {
		source,
		final,
		handlers,
		async close() {
			await handlers.stopVerifyAll();
			db.close();
			await rm(base, { recursive: true, force: true });
		},
	};
}

test('deleting the data of a LISH waits until a long read of it has stopped', async () => {
	const t = await storedDataset();
	try {
		const use = useDataset(ID)!;
		let deleted = false;
		const deleting = t.handlers.delete({ lishID: ID, deleteLISH: true, deleteData: true }).then(result => {
			deleted = true;
			return result;
		});
		await Bun.sleep(50);
		// The reader was told to stop, and its file is still there while it has not.
		expect(use.signal.aborted).toBe(true);
		expect(deleted).toBe(false);
		expect(await exists(join(t.source, 'data.bin'))).toBe(true);
		use.release();
		expect(await deleting).toBe(true);
		expect(await exists(join(t.source, 'data.bin'))).toBe(false);
		// The dataset is open again once the delete is over.
		const after = useDataset(ID);
		expect(after).toBeDefined();
		after!.release();
	} finally {
		await t.close();
	}
});

test('the move of a finished download waits for the session that plays it', async () => {
	const t = await storedDataset(true);
	try {
		const use = useDataset(ID)!;
		expect(await t.handlers.finalizeDownloadAdmitted(ID)).toEqual({ success: true });
		// Nothing moved and the reader was not told to stop.
		expect(use.signal.aborted).toBe(false);
		expect(await exists(join(t.source, 'data.bin'))).toBe(true);
		use.release();
		// The deferred move reports nothing back; it is over when the LISH is no longer busy with it.
		for (let i = 0; i < 100 && (getBusyReason(ID) === 'moving' || !(await exists(join(t.final, 'data.bin')))); i++) await Bun.sleep(20);
		expect(await exists(join(t.final, 'data.bin'))).toBe(true);
		expect(await exists(join(t.source, 'data.bin'))).toBe(false);
	} finally {
		await t.close();
	}
});
