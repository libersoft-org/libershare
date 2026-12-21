import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import type { ILISH } from '@shared';

/**
 * An overwrite that downloads goes on in the dataset the item already has when the manifest
 * describes the same content: a second copy could never be moved over a destination that exists.
 * Everything else is downloaded aside, so that no file of the user is written to.
 */
describe('overwrite import that downloads', () => {
	let dataDir: string;
	let base: string;
	let temp: string;
	let db: ReturnType<typeof openDatabase>;
	let dataServer: DataServer;
	let settings: Settings;
	let handlers: ReturnType<typeof initLISHsHandlers>;
	const events: string[] = [];

	beforeAll(async () => {
		dataDir = await mkdtemp(join(tmpdir(), 'lish-overwrite-dl-data-'));
		db = openDatabase(dataDir);
		dataServer = new DataServer(db);
		settings = await Settings.create(dataDir);
		handlers = initLISHsHandlers(
			dataServer,
			() => {},
			event => void events.push(event),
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
		await writeFile(join(base, 'in-place', 'a.bin'), Buffer.alloc(1024));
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

	it('leaves a destination with a file of another size, or without it, untouched and downloads aside', async () => {
		await handlers.importManifest(manifest('edited'), base, share);
		const missing = await handlers.importManifest(manifest('edited'), base, { ...download, overwrite: true });
		expect(missing.directory).toBe(join(temp, 'edited'));
		await handlers.importManifest(manifest('edited'), base, { ...share, overwrite: true });
		await writeFile(join(base, 'edited', 'a.bin'), 'edited by the user');
		const again = await handlers.importManifest(manifest('edited'), base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(temp, 'edited (1)'));
		expect(await readFile(join(base, 'edited', 'a.bin'), 'utf8')).toBe('edited by the user');
	});

	it('downloads aside a manifest that names a file the stored item does not have', async () => {
		await handlers.importManifest(manifest('grown'), base, share);
		await writeFile(join(base, 'grown', 'a.bin'), Buffer.alloc(1024));
		await writeFile(join(base, 'grown', 'notes.txt'), 'mine');
		const newer = manifest('grown');
		newer.files!.push({ path: 'notes.txt', size: 4, checksums: ['c1'] });
		const again = await handlers.importManifest(newer, base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(temp, 'grown'));
		expect(await readFile(join(base, 'grown', 'notes.txt'), 'utf8')).toBe('mine');
	});

	it('downloads aside when the data in the destination may not be written to', async () => {
		await handlers.importManifest(manifest('linked'), base, share);
		await writeFile(join(base, 'linked', 'a.bin'), Buffer.alloc(1024));
		await link(join(base, 'linked', 'a.bin'), join(base, 'second-name.bin'));
		const again = await handlers.importManifest(manifest('linked'), base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(temp, 'linked'));
	});

	it('starts again in the temporary directory the settings name now', async () => {
		await handlers.importManifest(manifest('moved-temp'), base, download);
		const newTemp = join(base, 'new-temp');
		await settings.set('storage.tempPath', newTemp);
		const again = await handlers.importManifest(manifest('moved-temp'), base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(newTemp, 'moved-temp'));
	});

	it('moves whole data that waited in the temporary directory to their place, as the end of a download', async () => {
		const payload = Buffer.alloc(1024, 7);
		const whole: ILISH = { ...manifest('whole'), files: [{ path: 'a.bin', size: 1024, checksums: [new Bun.CryptoHasher('sha256').update(payload).digest('hex')] }] };
		await mkdir(join(temp, 'whole'));
		await writeFile(join(temp, 'whole', 'a.bin'), payload);
		dataServer.add({ ...whole, directory: join(temp, 'whole'), finalDirectory: join(base, 'whole') });
		events.length = 0;
		await handlers.importManifest(whole, base, { ...download, overwrite: true });
		for (let waited = 0; !events.includes('lishs:finalize') && waited < 500; waited++) await Bun.sleep(10);
		expect(events.filter(event => event === 'transfer.download:complete' || event === 'lishs:finalize')).toEqual(['transfer.download:complete', 'lishs:finalize']);
		expect(await readFile(join(base, 'whole', 'a.bin'))).toEqual(payload);
		expect(existsSync(join(temp, 'whole'))).toBe(false);
		expect(dataServer.get('whole' as never)?.finalDirectory).toBeUndefined();
	});

	it('downloads into the temporary directory when the destination is another one', async () => {
		await handlers.importManifest(manifest('elsewhere'), base, share);
		const other = join(base, 'other');
		const again = await handlers.importManifest(manifest('elsewhere'), other, { ...download, overwrite: true });
		expect(again.directory).toBe(join(temp, 'elsewhere'));
		expect(dataServer.get('elsewhere' as never)?.finalDirectory).toBe(join(other, 'elsewhere'));
	});
});
