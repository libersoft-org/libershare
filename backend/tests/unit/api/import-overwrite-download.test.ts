import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import type { ILISH } from '@shared';

/**
 * An overwrite that downloads goes on in the dataset the item already has. A second copy in the
 * temporary directory could never be moved over the first: the move refuses a destination that
 * exists.
 */
describe('overwrite import that downloads', () => {
	let dataDir: string;
	let base: string;
	let temp: string;
	let db: ReturnType<typeof openDatabase>;
	let dataServer: DataServer;
	let settings: Settings;
	let handlers: ReturnType<typeof initLISHsHandlers>;

	beforeAll(async () => {
		dataDir = await mkdtemp(join(tmpdir(), 'lish-overwrite-dl-data-'));
		db = openDatabase(dataDir);
		dataServer = new DataServer(db);
		settings = await Settings.create(dataDir);
		handlers = initLISHsHandlers(
			dataServer,
			() => {},
			() => {},
			settings
		);
	});

	beforeEach(async () => {
		base = await mkdtemp(join(tmpdir(), 'lish-overwrite-dl-base-'));
		temp = await mkdtemp(join(tmpdir(), 'lish-overwrite-dl-temp-'));
		await settings.set('storage.tempPath', temp);
	});

	afterEach(async () => {
		// The download flag is process-wide state the transfer tests of this suite read.
		for (const { id } of dataServer.list()) await handlers.delete({ lishID: id, deleteLISH: true, deleteData: false });
		for (const dir of [base, temp]) await rm(dir, { recursive: true, force: true });
	});

	afterAll(async () => {
		await handlers.stopVerifyAll();
		db.close();
		await rm(dataDir, { recursive: true, force: true });
	});

	const manifest = (id: string): ILISH => ({ id, name: id, created: '2026-01-01T00:00:00.000Z', chunkSize: 1024, checksumAlgo: 'sha256', files: [{ path: 'a.bin', size: 1024, checksums: ['c0'] }] });
	const share = { enableSharing: false, enableDownloading: false, acceptUnverified: true };
	const download = { enableSharing: false, enableDownloading: true, acceptUnverified: true };

	it('keeps data that already lie in the destination where they are', async () => {
		await handlers.importManifest(manifest('in-place'), base, share);
		const again = await handlers.importManifest(manifest('in-place'), base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(base, 'in-place'));
		expect(dataServer.get('in-place' as never)?.finalDirectory).toBeUndefined();
		expect(readdirSync(temp)).toEqual([]);
	});

	it('goes on in the temporary directory of an unfinished download', async () => {
		const first = await handlers.importManifest(manifest('unfinished'), base, download);
		const again = await handlers.importManifest(manifest('unfinished'), base, { ...download, overwrite: true });
		expect(again.directory).toBe(first.directory);
		expect(dataServer.get('unfinished' as never)?.finalDirectory).toBe(join(base, 'unfinished'));
		expect(readdirSync(temp)).toEqual(['unfinished']);
	});

	it('downloads into the temporary directory again once the stored directory is gone', async () => {
		await handlers.importManifest(manifest('gone'), base, share);
		await rm(join(base, 'gone'), { recursive: true });
		const again = await handlers.importManifest(manifest('gone'), base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(temp, 'gone'));
		expect(dataServer.get('gone' as never)?.finalDirectory).toBe(join(base, 'gone'));
	});

	it('downloads into the temporary directory when the destination is another one', async () => {
		await handlers.importManifest(manifest('elsewhere'), base, share);
		const other = join(base, 'other');
		const again = await handlers.importManifest(manifest('elsewhere'), other, { ...download, overwrite: true });
		expect(again.directory).toBe(join(temp, 'elsewhere'));
		expect(dataServer.get('elsewhere' as never)?.finalDirectory).toBe(join(other, 'elsewhere'));
	});
});
