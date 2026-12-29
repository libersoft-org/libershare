import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isBusy } from '../../../src/api/busy.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { setEnableDownloadFn } from '../../../src/api/transfer.ts';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { SafeDataset } from '../../../src/lish/safe-dataset-files.ts';
import { Settings } from '../../../src/settings.ts';

const CONTENT = 'content';
const checksum = new Bun.CryptoHasher('sha256').update(CONTENT).digest('hex');
const files = ['a', 'b'].map(path => ({ path, size: CONTENT.length, checksums: [checksum] }));
let base: string;
let place: string;
let db: Database;
let data: DataServer;
let handlers: ReturnType<typeof initLISHsHandlers>;

beforeEach(async () => {
	base = await mkdtemp(join(tmpdir(), 'lish-verify-during-'));
	place = join(base, 'x');
	await mkdir(place);
	for (const { path } of files) await writeFile(join(place, path), CONTENT);
	db = openDatabase(base);
	data = new DataServer(db);
	const settings = await Settings.create(base);
	await settings.set('storage.tempPath', join(base, 'temp'));
	setEnableDownloadFn(async () => ({ success: false }));
	handlers = initLISHsHandlers(
		data,
		() => {},
		() => {},
		settings
	);
	add('x');
});

afterEach(async () => {
	await handlers.stopVerifyAll();
	db.close();
	await rm(base, { recursive: true, force: true });
});

const add = (id: string): void => data.addDataset({ id, created: '2026-01-01T00:00:00Z', chunkSize: 1024, checksumAlgo: 'sha256', files, directory: place, chunks: [checksum] } as never, { kind: 'explicit', path: place });

for (const work of ['a deletion of its data that stay for another LISH', 'its move'] as const)
	it(`finds a LISH whole after ${work} when a verification was asked for meanwhile`, async () => {
		if (work !== 'its move') add('y');
		const { openFile, assertPathBinding } = SafeDataset.prototype;
		const [workHeld, workGate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const [reading, readGate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let verifying = false;
		const holding = spyOn(SafeDataset.prototype, 'assertPathBinding').mockImplementationOnce(async function (this: SafeDataset) {
			workHeld.resolve();
			await workGate.promise;
			return assertPathBinding.call(this);
		});
		const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof openFile>) {
			if (verifying && args[0] === 'b') {
				verifying = false;
				reading.resolve();
				await readGate.promise;
			}
			return openFile.apply(this, args);
		} as never);
		try {
			const working = work === 'its move' ? handlers.move({ lishID: 'x', newDirectory: join(base, 'to'), moveData: true }) : handlers.delete({ lishID: 'x', deleteLISH: false, deleteData: true });
			await workHeld.promise;
			verifying = true;
			await handlers.verify({ lishID: 'x' });
			await reading.promise;
			workGate.resolve();
			// The run it stops ends only once its file is open.
			await Promise.race([working, Bun.sleep(200)]);
			readGate.resolve();
			await working;
			for (let waited = 0; (isBusy('x') || data.isVerifyPending('x' as never)) && waited < 300; waited++) await Bun.sleep(10);
		} finally {
			workGate.resolve();
			readGate.resolve();
			opening.mockRestore();
			holding.mockRestore();
		}
		expect((await readdir(data.getDirectory('x' as never)!)).sort()).toEqual(['a', 'b']);
		expect(data.getMissingChunks('x' as never)).toEqual([]);
		expect(data.isVerifyPending('x' as never)).toBe(false);
	});
