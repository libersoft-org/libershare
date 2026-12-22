import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { initDownloadState, initTransferHandlers } from '../../../src/api/transfer.ts';
import { isBusy } from '../../../src/api/busy.ts';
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
	let transfer: ReturnType<typeof initTransferHandlers>;
	let joined = true;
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
		initDownloadState(new Set(), (id, enabled) => dataServer.setDownloadEnabled(id as never, enabled));
		const network = { pauseLISHProtocolHandlersAndDrain: async () => {}, resumeLISHProtocolHandlers() {}, onPeerDisconnect: () => () => {}, broadcast: async () => {}, getTopicPeers: () => [], isRunning: () => true };
		const networks = { getNetwork: () => network, getRunningNetwork: () => network, getEnabled: () => (joined ? [{ networkID: 'network-a' }] : []), isJoined: () => joined };
		transfer = initTransferHandlers(
			networks as never,
			dataServer,
			dataDir,
			() => {},
			event => void events.push(event),
			settings,
			handlers.startVerification,
			handlers.finalizeDownloadAdmitted,
			handlers.isUnproven
		);
	});

	beforeEach(async () => {
		base = await mkdtemp(join(tmpdir(), 'lish-overwrite-dl-base-'));
		temp = await mkdtemp(join(tmpdir(), 'lish-overwrite-dl-temp-'));
		await settings.set('storage.tempPath', temp);
	});

	afterEach(async () => {
		// A move or a verification still holds the files open, which Windows does not let go of a directory with.
		await until(() => !dataServer.list().some(({ id }) => isBusy(id)));
		// The download flag is process-wide state the transfer tests of this suite read.
		for (const { id } of dataServer.list()) await handlers.delete({ lishID: id, deleteLISH: true, deleteData: false });
		for (const dir of [base, temp]) await rm(dir, { recursive: true, force: true });
	});

	afterAll(async () => {
		await handlers.stopVerifyAll();
		initDownloadState(new Set(), () => {});
		db.close();
		await rm(dataDir, { recursive: true, force: true });
	});

	const PAYLOAD = Buffer.alloc(1024, 7);
	const sha256 = (data: Buffer): string => new Bun.CryptoHasher('sha256').update(data).digest('hex');
	const until = async (done: () => boolean): Promise<void> => {
		for (let waited = 0; !done() && waited < 500; waited++) await Bun.sleep(10);
		expect(done()).toBe(true);
	};
	/** Store an item whose finished download still waits in the temporary directory. */
	const waiting = (lish: ILISH): void => void dataServer.add({ ...lish, directory: join(temp, lish.id), finalDirectory: join(base, lish.id) });
	const manifest = (id: string): ILISH => ({ id, name: id, created: '2026-01-01T00:00:00.000Z', chunkSize: 1024, checksumAlgo: 'sha256', files: [{ path: 'a.bin', size: 1024, checksums: [sha256(PAYLOAD)] }] });
	const share = { enableSharing: false, enableDownloading: false, acceptUnverified: true };
	const download = { enableSharing: false, enableDownloading: true, acceptUnverified: true };

	it('keeps data that already lie in the destination where they are', async () => {
		await handlers.importManifest(manifest('in-place'), base, share);
		await writeFile(join(base, 'in-place', 'a.bin'), PAYLOAD);
		const again = await handlers.importManifest(manifest('in-place'), base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(base, 'in-place'));
		await until(() => dataServer.getDownloadEnabledLishs().has('in-place'));
		expect(dataServer.get('in-place' as never)?.directory).toBe(join(base, 'in-place'));
		expect(dataServer.get('in-place' as never)?.finalDirectory).toBeUndefined();
		expect(readdirSync(temp)).toEqual([]);
	});

	it('does not write over a file in the destination that was changed without changing its size', async () => {
		await handlers.importManifest(manifest('changed'), base, share);
		const mine = Buffer.alloc(1024, 1);
		await writeFile(join(base, 'changed', 'a.bin'), mine);
		await handlers.importManifest(manifest('changed'), base, { ...download, overwrite: true });
		// Until the content is known, a restart of the backend must not go on downloading here.
		expect(dataServer.getDownloadEnabledLishs().has('changed')).toBe(false);
		await until(() => dataServer.get('changed' as never)?.directory === join(temp, 'changed'));
		await until(() => dataServer.getDownloadEnabledLishs().has('changed'));
		expect(dataServer.get('changed' as never)?.finalDirectory).toBe(join(base, 'changed'));
		expect(await readFile(join(base, 'changed', 'a.bin'))).toEqual(mine);
	});

	it('writes nothing into the destination when the download is turned on before its content is known', async () => {
		await handlers.importManifest(manifest('impatient'), base, share);
		const mine = Buffer.alloc(1024, 1);
		await writeFile(join(base, 'impatient', 'a.bin'), mine);
		await handlers.importManifest(manifest('impatient'), base, { ...download, overwrite: true });
		// The data are held whether or not a verification runs over them at the moment.
		expect(handlers.isUnproven('impatient')).toBe(true);
		expect(await transfer.enableDownload({ lishID: 'impatient' })).toEqual({ success: false });
		await until(() => dataServer.get('impatient' as never)?.directory === join(temp, 'impatient'));
		expect(handlers.isUnproven('impatient')).toBe(false);
		expect(await readFile(join(base, 'impatient', 'a.bin'))).toEqual(mine);
	});

	it('downloads aside when the check of the data in the destination is stopped', async () => {
		await handlers.importManifest(manifest('stopped'), base, share);
		await writeFile(join(base, 'stopped', 'a.bin'), PAYLOAD);
		await handlers.importManifest(manifest('stopped'), base, { ...download, overwrite: true });
		await handlers.stopVerify({ lishID: 'stopped' });
		await until(() => dataServer.get('stopped' as never)?.directory === join(temp, 'stopped'));
		expect(await readFile(join(base, 'stopped', 'a.bin'))).toEqual(PAYLOAD);
	});

	it('keeps folders without files that already lie in the destination', async () => {
		const folders: ILISH = { ...manifest('folders'), files: [], directories: [{ path: 'empty' }] };
		await handlers.importManifest(folders, base, share);
		await mkdir(join(base, 'folders', 'empty'), { recursive: true });
		await handlers.importManifest(folders, base, { ...download, overwrite: true });
		await until(() => dataServer.getDownloadEnabledLishs().has('folders'));
		expect(dataServer.get('folders' as never)?.directory).toBe(join(base, 'folders'));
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
		const whole = manifest('whole');
		await mkdir(join(temp, 'whole'));
		await writeFile(join(temp, 'whole', 'a.bin'), PAYLOAD);
		waiting(whole);
		dataServer.setError('whole' as never, 'LISH_ALREADY_EXISTS', 'an earlier move');
		events.length = 0;
		await handlers.importManifest(whole, base, { ...download, overwrite: true });
		await until(() => events.includes('lishs:finalize'));
		expect(events.filter(event => event === 'transfer.download:complete' || event === 'lishs:finalize')).toEqual(['transfer.download:complete', 'lishs:finalize']);
		expect(await readFile(join(base, 'whole', 'a.bin'))).toEqual(PAYLOAD);
		expect(dataServer.listSummaries().find(item => item.id === 'whole')?.errorCode).toBeUndefined();
		expect(existsSync(join(temp, 'whole'))).toBe(false);
		expect(dataServer.get('whole' as never)?.finalDirectory).toBeUndefined();
	});

	it('does not report whole a download that waited without its empty file', async () => {
		const lish = manifest('no-empty');
		lish.files!.push({ path: 'empty.txt', size: 0, checksums: [] });
		await mkdir(join(temp, 'no-empty'));
		await writeFile(join(temp, 'no-empty', 'a.bin'), PAYLOAD);
		waiting(lish);
		await handlers.importManifest(lish, base, { ...download, overwrite: true });
		events.length = 0;
		await until(() => !dataServer.isVerifyPending('no-empty'));
		await Bun.sleep(100);
		expect(events.filter(event => event === 'transfer.download:complete' || event.startsWith('lishs:finalize'))).toEqual([]);
	});

	it('moves whole data after a network restart interrupted their check', async () => {
		await mkdir(join(temp, 'restarted'));
		await writeFile(join(temp, 'restarted', 'a.bin'), PAYLOAD);
		waiting(manifest('restarted'));
		await handlers.importManifest(manifest('restarted'), base, { ...download, overwrite: true });
		await handlers.pauseForNetworkRestart();
		handlers.resumeMutations();
		await until(() => existsSync(join(base, 'restarted', 'a.bin')) && dataServer.get('restarted' as never)?.finalDirectory === undefined);
	});

	it('moves whole data once the download is turned on again after it was off during their check', async () => {
		await mkdir(join(temp, 'paused'));
		await writeFile(join(temp, 'paused', 'a.bin'), PAYLOAD);
		waiting(manifest('paused'));
		await handlers.importManifest(manifest('paused'), base, { ...download, overwrite: true });
		transfer.disableDownload({ lishID: 'paused' });
		await until(() => !dataServer.isVerifyPending('paused' as never));
		await Bun.sleep(50);
		expect(existsSync(join(temp, 'paused', 'a.bin'))).toBe(true);
		expect(await transfer.enableDownload({ lishID: 'paused' })).toEqual({ success: true });
		await until(() => existsSync(join(base, 'paused', 'a.bin')) && dataServer.get('paused' as never)?.finalDirectory === undefined);
	});

	it('downloads into the temporary directory when the destination is another one', async () => {
		await handlers.importManifest(manifest('elsewhere'), base, share);
		const other = join(base, 'other');
		const again = await handlers.importManifest(manifest('elsewhere'), other, { ...download, overwrite: true });
		expect(again.directory).toBe(join(temp, 'elsewhere'));
		expect(dataServer.get('elsewhere' as never)?.finalDirectory).toBe(join(other, 'elsewhere'));
	});
});
