import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { withLISHOwnership } from '../../../src/lish/lish-ownership.ts';
import { Settings } from '../../../src/settings.ts';
import { SafeDataset } from '../../../src/lish/safe-dataset-files.ts';
import { signManifestAs } from '../../../src/lish/manifest-signature.ts';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { initDownloadState, initTransferHandlers } from '../../../src/api/transfer.ts';
import { clearBusy, isBusy } from '../../../src/api/busy.ts';
import { Downloader } from '../../../src/protocol/downloader.ts';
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

	/** Start the backend over the database: nothing but what is stored there is known. */
	const start = (): void => {
		dataServer = new DataServer(db);
		handlers = initLISHsHandlers(
			dataServer,
			() => {},
			event => void events.push(event),
			settings
		);
		initDownloadState(dataServer.getDownloadEnabledLishs(), (id, enabled) => dataServer.setDownloadEnabled(id as never, enabled));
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
			handlers.keptData
		);
	};

	beforeAll(async () => {
		dataDir = await mkdtemp(join(tmpdir(), 'lish-overwrite-dl-data-'));
		db = openDatabase(dataDir);
		settings = await Settings.create(dataDir);
		start();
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
		for (const dir of [base, temp]) {
			// The last look at the files on the disk runs on after the item is no longer busy.
			for (let attempt = 0; existsSync(dir); attempt++) {
				await rm(dir, { recursive: true, force: true }).catch(async error => {
					if (attempt === 50) throw error;
					await Bun.sleep(20);
				});
			}
		}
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

	/** Add an item, change its file without changing the size and import it again to download, up to the start of the check. */
	const changedByUser = async (id: string) => {
		await handlers.importManifest(manifest(id), base, share);
		await until(() => !isBusy(id));
		const mine = Buffer.alloc(1024, 1);
		await writeFile(join(base, id, 'a.bin'), mine);
		await handlers.importManifest(manifest(id), base, { ...download, overwrite: true });
		return mine;
	};

	for (const goesOn of ['by itself', 'at the request of the user'] as const) {
		it(`writes nothing into the destination after a restart during the check, when the download goes on ${goesOn}`, async () => {
			const mine = await changedByUser('crashed');
			// What a shutdown does; the check stays owed.
			await handlers.stopVerifyAll();
			start();
			expect(handlers.isUnproven('crashed')).toBe(true);
			if (goesOn === 'by itself') handlers.resumePendingVerifications();
			else expect(await transfer.enableDownload({ lishID: 'crashed' })).toEqual({ success: true });
			await until(() => dataServer.get('crashed' as never)?.directory === join(temp, 'crashed'));
			expect(dataServer.get('crashed' as never)?.finalDirectory).toBe(join(base, 'crashed'));
			expect(dataServer.getDownloadEnabledLishs().has('crashed')).toBe(true);
			expect(await readFile(join(base, 'crashed', 'a.bin'))).toEqual(mine);
		});
	}

	it('goes on aside with the download on after a network restart during the check', async () => {
		const mine = await changedByUser('reconfigured');
		await handlers.pauseForNetworkRestart();
		await transfer.clearAll({ preserveRecovery: true });
		await transfer.restoreAll(dataServer.getDownloadEnabledLishs());
		transfer.resumeAll();
		handlers.resumeMutations();
		await until(() => dataServer.get('reconfigured' as never)?.directory === join(temp, 'reconfigured'));
		await until(() => !isBusy('reconfigured'));
		expect(dataServer.getDownloadEnabledLishs().has('reconfigured')).toBe(true);
		expect(await readFile(join(base, 'reconfigured', 'a.bin'))).toEqual(mine);
	});

	it('goes on aside after a network restart that began as the check ended', async () => {
		await changedByUser('just-checked');
		await handlers.stopVerifyAll();
		// The end of a check whose outcome could not be acted on any more.
		dataServer.setVerifyPending('just-checked' as never, false);
		clearBusy('just-checked');
		await handlers.pauseForNetworkRestart();
		handlers.resumeMutations();
		await until(() => dataServer.get('just-checked' as never)?.directory === join(temp, 'just-checked'));
	});

	it('goes on aside after a restart that came as the check ended', async () => {
		await changedByUser('cut-off');
		await handlers.stopVerifyAll();
		dataServer.setVerifyPending('cut-off' as never, false);
		clearBusy('cut-off');
		start();
		handlers.resumePendingVerifications();
		await until(() => dataServer.get('cut-off' as never)?.directory === join(temp, 'cut-off'));
	});

	it('stays paused, with the data where they are, when the pause comes while the directory aside is made', async () => {
		const mine = await changedByUser('paused-aside');
		const get = settings.get.bind(settings);
		let asked = false;
		const read = spyOn(settings, 'get').mockImplementation(((key: string) => {
			// Asked for as the first step of making the directory.
			if (key === 'storage.tempPath' && !asked) {
				asked = true;
				expect(transfer.disableDownload({ lishID: 'paused-aside' })).toEqual({ success: true });
			}
			return get(key as never);
		}) as never);
		try {
			await until(() => asked);
			// Whatever makes the directory and removes it again holds the item for as long.
			await withLISHOwnership('paused-aside', () => {});
		} finally {
			read.mockRestore();
		}
		expect(dataServer.getDownloadEnabledLishs().has('paused-aside')).toBe(false);
		expect(dataServer.get('paused-aside' as never)?.directory).toBe(join(base, 'paused-aside'));
		expect(readdirSync(temp)).toEqual([]);
		expect(await transfer.enableDownload({ lishID: 'paused-aside' })).toEqual({ success: true });
		await until(() => dataServer.get('paused-aside' as never)?.directory === join(temp, 'paused-aside'));
		expect(await readFile(join(base, 'paused-aside', 'a.bin'))).toEqual(mine);
	});

	it('keeps the data protected after a deletion that deletes nothing and after adding them again without a download', async () => {
		const mine = await changedByUser('held');
		transfer.disableDownload({ lishID: 'held' });
		expect(await handlers.delete({ lishID: 'held', deleteLISH: false, deleteData: false })).toBe(true);
		expect(handlers.isUnproven('held')).toBe(true);
		await handlers.importManifest(manifest('held'), base, { ...share, overwrite: true });
		await until(() => !isBusy('held'));
		expect(handlers.isUnproven('held')).toBe(true);
		expect(await transfer.enableDownload({ lishID: 'held' })).toEqual({ success: true });
		await until(() => dataServer.get('held' as never)?.directory === join(temp, 'held'));
		expect(await readFile(join(base, 'held', 'a.bin'))).toEqual(mine);
	});

	it('downloads into the destination once the user deleted the data there', async () => {
		await changedByUser('emptied');
		transfer.disableDownload({ lishID: 'emptied' });
		await handlers.delete({ lishID: 'emptied', deleteLISH: false, deleteData: true });
		expect(handlers.isUnproven('emptied')).toBe(false);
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

	for (const what of ['files', 'folders', 'files and folders'] as const) {
		it(`takes a manifest that lists its ${what} in another order for the same content`, async () => {
			const other = Buffer.alloc(1024, 8);
			const lish: ILISH = { ...manifest('order'), files: [...manifest('order').files!, { path: 'b.bin', size: 1024, checksums: [sha256(other)] }], directories: [{ path: 'one' }, { path: 'two' }] };
			await handlers.importManifest(lish, base, share);
			await writeFile(join(base, 'order', 'a.bin'), PAYLOAD);
			await writeFile(join(base, 'order', 'b.bin'), other);
			for (const { path } of lish.directories!) await mkdir(join(base, 'order', path), { recursive: true });
			const again: ILISH = { ...lish, files: what === 'folders' ? lish.files! : [...lish.files!].reverse(), directories: what === 'files' ? lish.directories! : [...lish.directories!].reverse() };
			expect((await handlers.importManifest(again, base, { ...download, overwrite: true })).directory).toBe(join(base, 'order'));
			await until(() => dataServer.getDownloadEnabledLishs().has('order') && dataServer.getMissingChunks('order' as never).length === 0);
			expect(dataServer.get('order' as never)?.finalDirectory).toBeUndefined();
			expect(readdirSync(temp)).toEqual([]);
		});
	}

	it('downloads aside a manifest that lists the chunks of a file in another order', async () => {
		const both = Buffer.concat([PAYLOAD, Buffer.alloc(1024, 8)]);
		const lish: ILISH = { ...manifest('chunk-order'), files: [{ path: 'a.bin', size: 2048, checksums: [sha256(both.subarray(0, 1024)), sha256(both.subarray(1024))] }] };
		await handlers.importManifest(lish, base, share);
		await writeFile(join(base, 'chunk-order', 'a.bin'), both);
		const again: ILISH = { ...lish, files: [{ ...lish.files![0]!, checksums: [...lish.files![0]!.checksums].reverse() }] };
		expect((await handlers.importManifest(again, base, { ...download, overwrite: true })).directory).toBe(join(temp, 'chunk-order'));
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
		await handlers.importManifest(manifest('linked'), base, { ...download, overwrite: true });
		await until(() => dataServer.get('linked' as never)?.directory === join(temp, 'linked'));
		expect(await readFile(join(base, 'second-name.bin'))).toEqual(Buffer.alloc(1024));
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

	it('creates the empty file that a finished download waited without, and moves the data to their place', async () => {
		const lish = manifest('no-empty');
		lish.files!.push({ path: 'empty.txt', size: 0, checksums: [] });
		await mkdir(join(temp, 'no-empty'));
		await writeFile(join(temp, 'no-empty', 'a.bin'), PAYLOAD);
		waiting(lish);
		await handlers.importManifest(lish, base, { ...download, overwrite: true });
		await until(() => dataServer.get('no-empty' as never)?.finalDirectory === undefined);
		expect(readdirSync(join(base, 'no-empty')).sort()).toEqual(['a.bin', 'empty.txt']);
	});

	it('creates only what is missing when the destination lacks an empty file and a folder', async () => {
		const lish: ILISH = { ...manifest('hollow'), directories: [{ path: 'folder' }] };
		lish.files!.push({ path: 'empty.txt', size: 0, checksums: [] });
		await handlers.importManifest(lish, base, share);
		await until(() => !isBusy('hollow'));
		await writeFile(join(base, 'hollow', 'a.bin'), PAYLOAD);
		const again = await handlers.importManifest(lish, base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(base, 'hollow'));
		await until(() => existsSync(join(base, 'hollow', 'empty.txt')) && existsSync(join(base, 'hollow', 'folder')));
		expect(dataServer.getMissingChunks('hollow' as never)).toEqual([]);
		expect(await readFile(join(base, 'hollow', 'a.bin'))).toEqual(PAYLOAD);
		expect(readdirSync(temp)).toEqual([]);
	});

	for (const [how, again] of [
		['adding it again', (id: string) => handlers.importManifest(manifest(id), base, { ...download, overwrite: true })],
		['a verification the user asked for', (id: string) => handlers.verify({ lishID: id })],
	] as const) {
		it(`holds a file the user changed when an earlier verification settles after ${how}`, async () => {
			const id = 'overtaken';
			await handlers.importManifest(manifest(id), base, share);
			await until(() => !isBusy(id));
			await writeFile(join(base, id, 'a.bin'), PAYLOAD);
			await handlers.importManifest(manifest(id), base, { ...download, overwrite: true });
			let release!: () => void;
			const held = new Promise<void>(resolve => (release = resolve));
			const statFile = SafeDataset.prototype.statFile;
			let looks = 0;
			// The first look at the files after the verification waits, as on a slow disk.
			const look = spyOn(SafeDataset.prototype, 'statFile').mockImplementation(async function (this: SafeDataset, path: string) {
				const info = await statFile.call(this, path);
				if (looks++ === 0) await held;
				return info;
			});
			try {
				await until(() => looks === 1);
				transfer.disableDownload({ lishID: id });
				const mine = Buffer.alloc(1024, 1);
				await writeFile(join(base, id, 'a.bin'), mine);
				await again(id);
				transfer.disableDownload({ lishID: id });
				await until(() => !isBusy(id));
				release();
				await Bun.sleep(50);
				expect(handlers.isUnproven(id)).toBe(true);
				expect(await transfer.enableDownload({ lishID: id })).toEqual({ success: true });
				await until(() => dataServer.get(id as never)?.directory === join(temp, id));
				expect(await readFile(join(base, id, 'a.bin'))).toEqual(mine);
			} finally {
				release();
				look.mockRestore();
			}
		});
	}

	/** Import whole data again to download, pause during the check and let the check end. */
	const pausedDuringCheck = async (lish: ILISH): Promise<string> => {
		const file = join(base, lish.id, 'a.bin');
		await handlers.importManifest(lish, base, share);
		await until(() => !isBusy(lish.id));
		await writeFile(file, PAYLOAD);
		await handlers.importManifest(lish, base, { ...download, overwrite: true });
		expect(transfer.disableDownload({ lishID: lish.id })).toEqual({ success: true });
		await until(() => !isBusy(lish.id));
		await Bun.sleep(50);
		expect(dataServer.getMissingChunks(lish.id as never)).toEqual([]);
		return file;
	};

	for (const [how, mine] of [
		['another size', Buffer.alloc(2048, 1)],
		['the same size', Buffer.alloc(1024, 1)],
	] as const) {
		it(`leaves a file the user changed to ${how} during a pause that began while it was checked`, async () => {
			const id = 'changed-paused';
			const file = await pausedDuringCheck(manifest(id));
			await writeFile(file, mine);
			expect(await transfer.enableDownload({ lishID: id })).toEqual({ success: true });
			await until(() => dataServer.get(id as never)?.directory === join(temp, id));
			expect(await readFile(file)).toEqual(mine);
		});
	}

	it('leaves a file the user made during such a pause in the place of a missing empty one', async () => {
		const lish = manifest('filled');
		lish.files!.push({ path: 'empty.txt', size: 0, checksums: [] });
		await pausedDuringCheck(lish);
		const file = join(base, 'filled', 'empty.txt');
		await writeFile(file, 'mine');
		expect(await transfer.enableDownload({ lishID: 'filled' })).toEqual({ success: true });
		await until(() => dataServer.get('filled' as never)?.directory === join(temp, 'filled'));
		expect(await readFile(file, 'utf8')).toBe('mine');
	});

	it('goes on in place after such a pause when nothing was changed', async () => {
		await pausedDuringCheck(manifest('untouched'));
		expect(handlers.isUnproven('untouched')).toBe(true);
		expect(await transfer.enableDownload({ lishID: 'untouched' })).toEqual({ success: true });
		await until(() => !handlers.isUnproven('untouched'));
		expect(dataServer.get('untouched' as never)?.directory).toBe(join(base, 'untouched'));
		expect(readdirSync(temp)).toEqual([]);
	});

	const three = (id: string): ILISH => ({ ...manifest(id), files: ['a.bin', 'b.bin', 'c.bin'].map(path => ({ path, size: 1024, checksums: [sha256(PAYLOAD)] })) });

	for (const [how, mine] of [
		['another size', Buffer.alloc(2048, 1)],
		['the same size', Buffer.alloc(1024, 1)],
	] as const) {
		it(`leaves a file the user changed to ${how} while the files after it were still checked`, async () => {
			const lish = three('changed-behind');
			const file = join(base, lish.id, 'a.bin');
			await handlers.importManifest(lish, base, share);
			await until(() => !isBusy(lish.id));
			for (const { path } of lish.files!) await writeFile(join(base, lish.id, path), PAYLOAD);
			const openFile = SafeDataset.prototype.openFile;
			let opened = 0;
			const open = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
				if (args[0] === 'c.bin' && opened++ === 0) await writeFile(file, mine);
				return openFile.apply(this, args);
			});
			try {
				await handlers.importManifest(lish, base, { ...download, overwrite: true });
				await until(() => dataServer.get(lish.id as never)?.directory === join(temp, lish.id));
			} finally {
				open.mockRestore();
			}
			expect(opened).toBeGreaterThan(0);
			expect(await readFile(file)).toEqual(mine);
		});
	}

	for (const [what, changed] of [
		['a file changed', 'a.bin'],
		['an empty file filled', 'empty.txt'],
	] as const) {
		it(`leaves ${what} between the last look of the verification and the start of the download`, async () => {
			const lish = three('changed-late');
			lish.files!.push({ path: 'empty.txt', size: 0, checksums: [] });
			const dir = join(base, lish.id);
			await handlers.importManifest(lish, base, share);
			await until(() => !isBusy(lish.id));
			for (const { path } of lish.files!) await writeFile(join(dir, path), path === 'empty.txt' ? '' : PAYLOAD);
			const { isVerified } = handlers.keptData;
			let asked = 0;
			// Asked by the start of the download, once the verification has decided.
			const start = spyOn(handlers.keptData, 'isVerified').mockImplementation(id => {
				const verified = isVerified(id);
				if (verified && asked++ === 0) writeFileSync(join(dir, changed), 'user edit');
				return verified;
			});
			try {
				await handlers.importManifest(lish, base, { ...download, overwrite: true });
				await until(() => dataServer.get(lish.id as never)?.directory === join(temp, lish.id));
			} finally {
				start.mockRestore();
			}
			expect(asked).toBe(1);
			expect(await readFile(join(dir, changed), 'utf8')).toBe('user edit');
		});
	}

	/** Import whole data again to download and let the backend find them whole. */
	const keptWhole = async (lish: ILISH): Promise<string> => {
		const dir = join(base, lish.id);
		await handlers.importManifest(lish, base, share);
		await until(() => !isBusy(lish.id));
		for (const { path, size } of lish.files!) await writeFile(join(dir, path), size === 0 ? '' : PAYLOAD);
		await handlers.importManifest(lish, base, { ...download, overwrite: true });
		await until(() => dataServer.isKept(lish.id as never));
		// The start that found them so is over.
		await until(() => events[events.length - 1] === 'transfer.download:enabled');
		await Bun.sleep(0);
		return dir;
	};
	/** Run `act` in the last look at the files that the start of the download takes, after it saw the first of them. */
	const duringLastLook = async (lish: ILISH, act: () => Promise<unknown>): Promise<void> => {
		const { isVerified } = handlers.keptData;
		const statFile = SafeDataset.prototype.statFile;
		let started = false;
		let done = false;
		const start = spyOn(handlers.keptData, 'isVerified').mockImplementation(id => (started = isVerified(id)));
		const look = spyOn(SafeDataset.prototype, 'statFile').mockImplementation(async function (this: SafeDataset, path: string) {
			const info = await statFile.call(this, path);
			if (started && !done) {
				done = true;
				await act();
			}
			return info;
		});
		try {
			await handlers.importManifest(lish, base, share);
			await until(() => !isBusy(lish.id));
			for (const { path } of lish.files!) await writeFile(join(base, lish.id, path), PAYLOAD);
			await handlers.importManifest(lish, base, { ...download, overwrite: true });
			await until(() => done);
		} finally {
			look.mockRestore();
			start.mockRestore();
		}
	};

	it('leaves a file changed in the last look at the data when the user asks for another verification', async () => {
		const lish = three('verified-late');
		const file = join(base, lish.id, 'a.bin');
		await duringLastLook(lish, async () => {
			await writeFile(file, 'user edit');
			await handlers.verify({ lishID: lish.id });
		});
		await until(() => dataServer.get(lish.id as never)?.directory === join(temp, lish.id));
		expect(await readFile(file, 'utf8')).toBe('user edit');
	});

	it('keeps the data held when the download is paused in the last look at them', async () => {
		const lish = three('paused-late');
		const file = join(base, lish.id, 'a.bin');
		await duringLastLook(lish, async () => expect(transfer.disableDownload({ lishID: lish.id })).toEqual({ success: true }));
		await until(() => handlers.list().pendingVerification.length === 0);
		expect(handlers.isUnproven(lish.id)).toBe(true);
		expect(dataServer.getDownloadEnabledLishs().has(lish.id as never)).toBe(false);
		await writeFile(file, 'user edit');
		expect(await transfer.enableDownload({ lishID: lish.id })).toEqual({ success: true });
		await until(() => dataServer.get(lish.id as never)?.directory === join(temp, lish.id));
		expect(await readFile(file, 'utf8')).toBe('user edit');
	});

	for (const [how, act] of [
		['a pause and a resume', async (id: string) => (transfer.disableDownload({ lishID: id }), transfer.enableDownload({ lishID: id }))],
		['a verification', (id: string) => handlers.verify({ lishID: id })],
		['a verification that was stopped, and a resume', async (id: string) => (await handlers.verify({ lishID: id }), await handlers.stopVerify({ lishID: id }), await until(() => !isBusy(id)), transfer.enableDownload({ lishID: id }))],
		['a restart and a resume', async (id: string) => (start(), await transfer.enableDownload({ lishID: id }))],
		['a network reset', async () => (start(), await transfer.restoreAll(new Set(dataServer.getDownloadEnabledLishs())))],
	] as const) {
		it(`leaves a file the user changed long after the data were found whole, at ${how}`, async () => {
			const lish = three('changed-later');
			const dir = await keptWhole(lish);
			await writeFile(join(dir, 'b.bin'), 'user edit');
			await act(lish.id);
			await until(() => dataServer.get(lish.id as never)?.directory === join(temp, lish.id));
			expect(await readFile(join(dir, 'b.bin'), 'utf8')).toBe('user edit');
			expect(await readFile(join(dir, 'a.bin'))).toEqual(PAYLOAD);
		});
	}

	/** What a change of the network settings does to the downloads. */
	const resetNetwork = async (): Promise<void> => {
		const enabled = new Set<string>(dataServer.getDownloadEnabledLishs());
		const snapshot = await transfer.clearAll();
		await transfer.restoreAll(enabled, snapshot);
		transfer.resumeAll();
	};

	it('leaves a file the user changed between two network resets, the first of which had an empty file created again', async () => {
		const lish = three('reset-twice');
		lish.files!.push({ path: 'empty.txt', size: 0, checksums: [] });
		const dir = await keptWhole(lish);
		await rm(join(dir, 'empty.txt'));
		await resetNetwork();
		await until(() => existsSync(join(dir, 'empty.txt')) && dataServer.isKept(lish.id as never));
		await until(() => handlers.list().pendingVerification.length === 0 && !isBusy(lish.id));
		await writeFile(join(dir, 'b.bin'), 'user edit');
		await resetNetwork();
		await until(() => dataServer.get(lish.id as never)?.directory === join(temp, lish.id));
		expect(await readFile(join(dir, 'b.bin'), 'utf8')).toBe('user edit');
		expect(await readFile(join(dir, 'a.bin'))).toEqual(PAYLOAD);
	});

	for (const [how, act] of [
		['a resume', (id: string) => transfer.enableDownload({ lishID: id })],
		['a restart and a resume', async (id: string) => (start(), await transfer.enableDownload({ lishID: id }))],
		['a network reset', resetNetwork],
	] as const) {
		it(`notices a file of kept data changed without changing its size, at ${how}`, async () => {
			const lish = three('same-size');
			const dir = await keptWhole(lish);
			const mine = Buffer.alloc(1024, 1);
			await writeFile(join(dir, 'b.bin'), mine);
			await act(lish.id);
			await until(() => dataServer.get(lish.id as never)?.directory === join(temp, lish.id));
			expect(await readFile(join(dir, 'b.bin'))).toEqual(mine);
		});
	}

	it('keeps the download on when the LISH is added again in the last look at the data', async () => {
		const lish = three('added-twice');
		const mine = Buffer.alloc(1024, 1);
		await duringLastLook(lish, async () => {
			await writeFile(join(base, lish.id, 'c.bin'), mine);
			await handlers.importManifest(lish, base, { ...download, overwrite: true });
		});
		await until(() => dataServer.get(lish.id as never)?.directory === join(temp, lish.id));
		await until(() => !isBusy(lish.id));
		await Bun.sleep(100);
		expect(dataServer.getDownloadEnabledLishs().has(lish.id as never)).toBe(true);
		expect(await readFile(join(base, lish.id, 'c.bin'))).toEqual(mine);
	});

	it('refuses a download from a manifest file into kept data', async () => {
		const lish = await signManifestAs(await generateKeyPair('Ed25519'), three('from-file'));
		const downloads = join(dataDir, 'downloads');
		const { directory: dir } = await handlers.importManifest(lish, downloads, share);
		await until(() => !isBusy(lish.id));
		for (const { path } of lish.files!) await writeFile(join(dir, path), PAYLOAD);
		await handlers.importManifest(lish, downloads, { ...download, overwrite: true });
		await until(() => dataServer.isKept(lish.id as never) && events[events.length - 1] === 'transfer.download:enabled');
		await writeFile(join(dir, 'b.bin'), 'user edit');
		const file = join(base, 'from-file.lish');
		await writeFile(file, JSON.stringify(lish));
		await expect(transfer.download({ networkID: 'network-a', lishPath: file }, null)).rejects.toMatchObject({ code: 'DOWNLOAD_ERROR' });
		expect(await readFile(join(dir, 'b.bin'), 'utf8')).toBe('user edit');
	});

	it('protects the data left in the destination when the LISH is added there again without a download', async () => {
		const lish = three('came-back');
		const dir = await keptWhole(lish);
		await writeFile(join(dir, 'b.bin'), 'user edit');
		await transfer.enableDownload({ lishID: lish.id });
		await until(() => dataServer.get(lish.id as never)?.directory === join(temp, lish.id) && !isBusy(lish.id));
		await handlers.importManifest(lish, base, { ...share, overwrite: true });
		await until(() => !isBusy(lish.id));
		expect(dataServer.isUnproven(lish.id as never)).toBe(true);
		await transfer.enableDownload({ lishID: lish.id });
		await until(() => dataServer.get(lish.id as never)?.directory !== dir);
		expect(await readFile(join(dir, 'b.bin'), 'utf8')).toBe('user edit');
	});

	for (const how of ['added there again', 'pointed there again'] as const) {
		for (const size of [5000, 1024, 128]) {
			it(`leaves a verified file the user changed to ${size} bytes before the LISH was ${how} without a download`, async () => {
				const lish = three('same-place');
				const dir = join(base, lish.id);
				await handlers.importManifest(lish, base, share);
				await until(() => !isBusy(lish.id));
				for (const { path } of lish.files!) await writeFile(join(dir, path), PAYLOAD);
				await handlers.verify({ lishID: lish.id });
				await until(() => !isBusy(lish.id));
				expect(dataServer.getMissingChunks(lish.id as never)).toEqual([]);
				const mine = Buffer.alloc(size, 9);
				await writeFile(join(dir, 'b.bin'), mine);
				if (how === 'added there again') await handlers.importManifest(lish, base, { ...share, overwrite: true });
				else await handlers.move({ lishID: lish.id, newDirectory: base, moveData: false });
				await until(() => !isBusy(lish.id));
				await transfer.enableDownload({ lishID: lish.id });
				await until(() => dataServer.get(lish.id as never)?.directory === join(temp, lish.id) && !isBusy(lish.id));
				expect(await readFile(join(dir, 'b.bin'))).toEqual(mine);
			});
		}
	}

	for (const how of ['added again', 'created from its files'] as const) {
		for (const size of [5000, 1024, 128]) {
			it(`leaves a file the user changed to ${size} bytes after its LISH was removed and ${how} without a download`, async () => {
				const lish = three('removed');
				const dir = join(base, lish.id);
				await handlers.importManifest(lish, base, share);
				await until(() => !isBusy(lish.id));
				for (const { path } of lish.files!) await writeFile(join(dir, path), PAYLOAD);
				await handlers.verify({ lishID: lish.id });
				await until(() => !isBusy(lish.id));
				const mine = Buffer.alloc(size, 9);
				const change = (): Promise<void> => writeFile(join(dir, 'b.bin'), mine);
				await handlers.delete({ lishID: lish.id, deleteLISH: true, deleteData: false });
				let id = lish.id;
				if (how === 'added again') {
					await change();
					await handlers.importManifest(lish, base, share);
					await until(() => !isBusy(id));
				} else {
					id = (await handlers.create({ dataPath: dir, chunkSize: 1024, addToSharing: true }, null)).lishID;
					await until(() => !isBusy(id));
					await change();
				}
				await transfer.enableDownload({ lishID: id });
				await until(() => dataServer.get(id as never)?.directory !== dir && !isBusy(id));
				expect(await readFile(join(dir, 'b.bin'))).toEqual(mine);
			});
		}
	}

	for (const how of ['added', 'added again', 'pointed there'] as const) {
		it(`leaves what the user wrote to an empty file after its LISH was ${how} without a download`, async () => {
			const lish: ILISH = { ...manifest('was-empty'), files: [{ path: 'empty.txt', size: 0, checksums: [] }] };
			const dir = join(base, lish.id);
			await mkdir(dir);
			await writeFile(join(dir, 'empty.txt'), '');
			await handlers.importManifest(lish, how === 'pointed there' ? join(base, 'other') : base, share);
			await until(() => !isBusy(lish.id));
			if (how === 'added again') await handlers.importManifest(lish, base, { ...share, overwrite: true });
			if (how === 'pointed there') await handlers.move({ lishID: lish.id, newDirectory: base, moveData: false });
			await until(() => !isBusy(lish.id));
			const mine = Buffer.alloc(5000, 9);
			await writeFile(join(dir, 'empty.txt'), mine);
			await transfer.enableDownload({ lishID: lish.id });
			await until(() => dataServer.get(lish.id as never)?.directory === join(temp, lish.id) && !isBusy(lish.id));
			expect(await readFile(join(dir, 'empty.txt'))).toEqual(mine);
		});
	}

	it('lets the look at the disk end when the downloads go on after a start', async () => {
		const lish = three('slow-start');
		lish.files!.push({ path: 'empty.txt', size: 0, checksums: [] });
		const dir = join(base, lish.id);
		await mkdir(dir);
		for (const { path, size } of lish.files!) if (size > 0) await writeFile(join(dir, path), PAYLOAD);
		await handlers.importManifest(lish, base, share);
		await until(() => !isBusy(lish.id));
		dataServer.setDownloadEnabled(lish.id as never, true);
		dataServer.setVerifyPending(lish.id as never, true);
		const prepare = SafeDataset.prototype.prepare;
		// Longer than the start waits before the downloads go on.
		const slow = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
			if (args[1]?.reserve === 'missing') await Bun.sleep(3300);
			return prepare.apply(this, args);
		});
		try {
			start();
			events.length = 0;
			handlers.resumePendingVerifications();
			await until(() => dataServer.isKept(lish.id as never));
			expect(events.filter(event => event === 'transfer.download:enabled')).toHaveLength(1);
		} finally {
			slow.mockRestore();
		}
		expect(existsSync(join(dir, 'empty.txt'))).toBe(true);
	}, 20_000);

	it('keeps the whole data of a removed LISH in place when it is added again without a download', async () => {
		const lish = three('removed-whole');
		const dir = join(base, lish.id);
		await mkdir(dir);
		for (const { path } of lish.files!) await writeFile(join(dir, path), PAYLOAD);
		await handlers.importManifest(lish, base, share);
		await until(() => !isBusy(lish.id));
		await transfer.enableDownload({ lishID: lish.id });
		await until(() => dataServer.isKept(lish.id as never));
		expect(dataServer.get(lish.id as never)?.directory).toBe(dir);
		expect(readdirSync(temp)).toEqual([]);
	});

	it('downloads straight into the directory of a LISH added for the first time without any data', async () => {
		const lish = three('first-time');
		await handlers.importManifest(lish, base, share);
		await until(() => !isBusy(lish.id));
		expect(dataServer.isUnproven(lish.id as never)).toBe(false);
	});

	it('downloads in place after a LISH with no data yet was added there again', async () => {
		const lish = three('still-empty');
		const dir = join(base, lish.id);
		await handlers.importManifest(lish, base, share);
		await until(() => !isBusy(lish.id));
		await handlers.importManifest(lish, base, { ...share, overwrite: true });
		await until(() => !isBusy(lish.id));
		expect(dataServer.isUnproven(lish.id as never)).toBe(false);
		await transfer.enableDownload({ lishID: lish.id });
		expect(dataServer.get(lish.id as never)?.directory).toBe(dir);
	});

	it('protects the data when their directory is named in another case', async () => {
		const other = base.replace('lish-overwrite-dl-base-', 'LISH-overwrite-dl-base-');
		if (!existsSync(other)) return;
		const lish = three('other-case');
		const dir = await keptWhole(lish);
		await handlers.importManifest(lish, other, { ...share, overwrite: true });
		await until(() => !isBusy(lish.id));
		expect(dataServer.isUnproven(lish.id as never)).toBe(true);
		const again = await handlers.importManifest(lish, base, { ...download, overwrite: true });
		await until(() => dataServer.isKept(lish.id as never));
		expect(dataServer.get(lish.id as never)?.finalDirectory).toBeUndefined();
		expect(existsSync(join(again.directory, 'a.bin'))).toBe(true);
		expect(await readFile(join(dir, 'a.bin'))).toEqual(PAYLOAD);
		expect(readdirSync(temp)).toEqual([]);
	});

	it('waits for kept data whose disk is away instead of downloading them anew', async () => {
		const lish = three('unplugged');
		const dir = await keptWhole(lish);
		await rename(dir, `${dir}-away`);
		start();
		await transfer.enableDownload({ lishID: lish.id });
		await until(() => dataServer.listSummaries().find(item => item.id === lish.id)?.errorCode === 'IO_NOT_FOUND');
		expect(dataServer.get(lish.id as never)?.directory).toBe(dir);
		expect(dataServer.isUnproven(lish.id as never)).toBe(true);
		expect(readdirSync(temp)).toEqual([]);
		await rename(`${dir}-away`, dir);
		await transfer.enableDownload({ lishID: lish.id });
		await until(() => dataServer.isKept(lish.id as never));
		expect(dataServer.get(lish.id as never)?.finalDirectory).toBeUndefined();
	});

	it('downloads straight into an empty directory that kept data are pointed to', async () => {
		const lish = three('pointed');
		const dir = await keptWhole(lish);
		const other = join(base, 'other');
		await mkdir(other);
		await handlers.move({ lishID: lish.id, newDirectory: other, moveData: false });
		await until(() => !isBusy(lish.id));
		await Bun.sleep(100);
		expect(dataServer.get(lish.id as never)?.directory).toBe(join(other, lish.id));
		expect(dataServer.get(lish.id as never)?.finalDirectory).toBeUndefined();
		expect(await readFile(join(dir, 'a.bin'))).toEqual(PAYLOAD);
		await handlers.verify({ lishID: lish.id });
		await until(() => !isBusy(lish.id));
		expect(dataServer.isUnproven(lish.id as never)).toBe(false);
	});

	it('keeps whole data in place when one of their files has a second name', async () => {
		const lish = three('two-names');
		const dir = await keptWhole(lish);
		await link(join(dir, 'b.bin'), join(base, 'second-name.bin'));
		await handlers.verify({ lishID: lish.id });
		await until(() => !isBusy(lish.id) && dataServer.isKept(lish.id as never));
		expect(dataServer.get(lish.id as never)?.directory).toBe(dir);
		expect(readdirSync(temp)).toEqual([]);
	});

	it('keeps data with a second name in place when their LISH is added again to be downloaded', async () => {
		const lish = three('two-names-again');
		const dir = await keptWhole(lish);
		await link(join(dir, 'b.bin'), join(base, 'another-name.bin'));
		await handlers.importManifest(lish, base, { ...download, overwrite: true });
		await until(() => !isBusy(lish.id) && dataServer.isKept(lish.id as never));
		const { directory, finalDirectory } = dataServer.get(lish.id as never)!;
		expect([directory, finalDirectory]).toEqual([dir, undefined]);
		expect(dataServer.listSummaries().find(item => item.id === lish.id)?.errorCode).toBeUndefined();
		expect(readdirSync(temp)).toEqual([]);
	});

	it('leaves the data where they are, with an error, when a file cannot be read for a while', async () => {
		const lish = three('locked');
		const dir = await keptWhole(lish);
		const openFile = SafeDataset.prototype.openFile;
		const open = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
			if (args[0] === 'b.bin') throw Object.assign(new Error('locked'), { code: 'EACCES' });
			return openFile.apply(this, args);
		});
		try {
			await handlers.verify({ lishID: lish.id });
			await until(() => dataServer.listSummaries().find(item => item.id === lish.id)?.errorCode === 'DIRECTORY_ACCESS_DENIED');
		} finally {
			open.mockRestore();
		}
		expect(dataServer.get(lish.id as never)?.directory).toBe(dir);
		expect(readdirSync(temp)).toEqual([]);
		await transfer.enableDownload({ lishID: lish.id });
		await until(() => dataServer.isKept(lish.id as never) && !isBusy(lish.id));
		expect(dataServer.get(lish.id as never)?.directory).toBe(dir);
	});

	it('leaves a finished download where the user moved it', async () => {
		const lish = manifest('taken-over');
		await mkdir(join(temp, lish.id));
		await writeFile(join(temp, lish.id, 'a.bin'), PAYLOAD);
		await mkdir(join(base, lish.id));
		await writeFile(join(base, lish.id, 'theirs.txt'), 'in the way');
		waiting(lish);
		await handlers.verify({ lishID: lish.id });
		await until(() => !isBusy(lish.id));
		await transfer.enableDownload({ lishID: lish.id });
		await until(() => !isBusy(lish.id));
		await rm(join(base, lish.id), { recursive: true });
		const other = join(base, 'other');
		await mkdir(other);
		await handlers.move({ lishID: lish.id, newDirectory: other, moveData: true });
		await until(() => !isBusy(lish.id));
		await Bun.sleep(100);
		await until(() => !isBusy(lish.id));
		expect(dataServer.get(lish.id as never)?.directory).toBe(join(other, lish.id));
		expect(dataServer.get(lish.id as never)?.finalDirectory).toBeUndefined();
	});

	it('finds the data whole when a verification is asked for while the LISH is being added again', async () => {
		const lish = three('verified-meanwhile');
		const dir = await keptWhole(lish);
		const { addDataset } = dataServer;
		const add = spyOn(dataServer, 'addDataset').mockImplementation(function (this: DataServer, ...args: Parameters<DataServer['addDataset']>) {
			void handlers.verify({ lishID: lish.id });
			return addDataset.apply(dataServer, args);
		});
		try {
			await handlers.importManifest(lish, base, { ...download, overwrite: true });
		} finally {
			add.mockRestore();
		}
		await until(() => dataServer.isKept(lish.id as never) && !isBusy(lish.id));
		expect(dataServer.get(lish.id as never)?.directory).toBe(dir);
		expect(readdirSync(temp)).toEqual([]);
	});

	it('goes by the later check when repaired data are added again as the earlier check ends', async () => {
		const lish = three('repaired');
		const dir = join(base, lish.id);
		await handlers.importManifest(lish, base, share);
		await until(() => !isBusy(lish.id));
		for (const { path } of lish.files!) await writeFile(join(dir, path), path === 'b.bin' ? Buffer.alloc(1024, 1) : PAYLOAD);
		const { setVerifyPending } = dataServer;
		let again: Promise<unknown> | undefined;
		const pending = spyOn(dataServer, 'setVerifyPending').mockImplementation((id, on) => {
			setVerifyPending.call(dataServer, id, on);
			if (on || again) return;
			writeFileSync(join(dir, 'b.bin'), PAYLOAD);
			again = handlers.importManifest(lish, base, { ...download, overwrite: true });
		});
		try {
			await handlers.importManifest(lish, base, { ...download, overwrite: true });
			await until(() => again !== undefined);
			await again;
		} finally {
			pending.mockRestore();
		}
		await until(() => dataServer.isKept(lish.id as never) && !isBusy(lish.id));
		expect(dataServer.get(lish.id as never)?.directory).toBe(dir);
		expect(readdirSync(temp)).toEqual([]);
	});

	for (const [what, change, kept] of [
		['numbers its files anew each time', (info: object, n: number) => ({ ...info, identity: `1:${n}` }), true],
		['tells another time of its files each time', (info: object, n: number) => ({ ...info, modified: String(n) }), false],
	] as const) {
		it(`does not verify over and over on a disk that ${what}`, async () => {
			const lish = three('restless');
			const statFile = SafeDataset.prototype.statFile;
			let asked = 0;
			const look = spyOn(SafeDataset.prototype, 'statFile').mockImplementation(async function (this: SafeDataset, path: string) {
				const info = await statFile.call(this, path);
				return info && (change(info, ++asked) as typeof info);
			});
			const failed = (): boolean => dataServer.listSummaries().find(item => item.id === lish.id)?.errorCode === 'DOWNLOAD_ERROR';
			try {
				await handlers.importManifest(lish, base, share);
				await until(() => !isBusy(lish.id));
				for (const { path } of lish.files!) await writeFile(join(base, lish.id, path), PAYLOAD);
				await handlers.importManifest(lish, base, { ...download, overwrite: true });
				await until(() => (kept ? dataServer.isKept(lish.id as never) : failed()));
			} finally {
				look.mockRestore();
			}
			expect(dataServer.get(lish.id as never)?.directory).toBe(join(base, lish.id));
			expect(readdirSync(temp)).toEqual([]);
		});
	}

	it('goes on when the download is paused and resumed in the last look at the data', async () => {
		const lish = three('toggled');
		let resumed: Promise<unknown> | undefined;
		await duringLastLook(lish, async () => {
			transfer.disableDownload({ lishID: lish.id });
			resumed = transfer.enableDownload({ lishID: lish.id });
		});
		expect(await resumed).toEqual({ success: true });
		await until(() => dataServer.isKept(lish.id as never));
		expect(dataServer.getDownloadEnabledLishs().has(lish.id as never)).toBe(true);
		expect(events.lastIndexOf('transfer.download:enabled')).toBeGreaterThan(events.lastIndexOf('transfer.download:disabled'));
	});

	it('says that the download is on, and the sharing too, when kept data were changed', async () => {
		const lish = three('told');
		const dir = join(base, lish.id);
		await handlers.importManifest(lish, base, share);
		await until(() => !isBusy(lish.id));
		for (const { path } of lish.files!) await writeFile(join(dir, path), PAYLOAD);
		await handlers.importManifest(lish, base, { ...download, enableSharing: true, overwrite: true });
		await until(() => dataServer.isKept(lish.id as never) && events[events.length - 1] === 'transfer.download:enabled');
		await Bun.sleep(0);
		transfer.disableDownload({ lishID: lish.id });
		await writeFile(join(dir, 'b.bin'), 'user edit');
		events.length = 0;
		await transfer.enableDownload({ lishID: lish.id });
		expect(events).toContain('transfer.download:enabled');
		await until(() => events.includes('lishs:add'));
		await until(() => dataServer.get(lish.id as never)?.directory === join(temp, lish.id));
		const after = events.slice(events.indexOf('lishs:add'));
		expect(after).toContain('transfer.download:enabled');
		expect(after).toContain('transfer.upload:enabled');
	});

	it('verifies nothing again when kept data are paused and resumed untouched', async () => {
		const lish = three('at-rest');
		await keptWhole(lish);
		events.length = 0;
		transfer.disableDownload({ lishID: lish.id });
		expect(await transfer.enableDownload({ lishID: lish.id })).toEqual({ success: true });
		expect(events).toEqual(['transfer.download:disabled', 'transfer.download:enabled']);
		expect(dataServer.isKept(lish.id as never)).toBe(true);
		expect(readdirSync(temp)).toEqual([]);
	});

	it('creates an empty file again that kept data lost', async () => {
		const lish = three('hollow-later');
		lish.files!.push({ path: 'empty.txt', size: 0, checksums: [] });
		const dir = await keptWhole(lish);
		await rm(join(dir, 'empty.txt'));
		expect(await transfer.enableDownload({ lishID: lish.id })).toEqual({ success: true });
		await until(() => existsSync(join(dir, 'empty.txt')) && dataServer.isKept(lish.id as never));
		expect(dataServer.get(lish.id as never)?.directory).toBe(dir);
		expect(readdirSync(temp)).toEqual([]);
	});

	it('checks a file again that was only written anew with the same content, and goes on in place', async () => {
		const lish = three('rewritten');
		const file = join(base, lish.id, 'a.bin');
		await handlers.importManifest(lish, base, share);
		await until(() => !isBusy(lish.id));
		for (const { path } of lish.files!) await writeFile(join(base, lish.id, path), PAYLOAD);
		const openFile = SafeDataset.prototype.openFile;
		let opened = 0;
		const open = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
			if (args[0] === 'c.bin' && opened++ === 0) await writeFile(file, PAYLOAD);
			return openFile.apply(this, args);
		});
		try {
			await handlers.importManifest(lish, base, { ...download, overwrite: true });
			await until(() => !handlers.isUnproven(lish.id));
		} finally {
			open.mockRestore();
		}
		expect(opened).toBe(2);
		expect(dataServer.get(lish.id as never)?.directory).toBe(join(base, lish.id));
		expect(handlers.list().pendingVerification).toEqual([]);
		expect(readdirSync(temp)).toEqual([]);
	});

	it('lists the item as unverified until the empty file it lacks is there, and ends with an error when it cannot be created', async () => {
		const lish = manifest('refused');
		lish.files!.push({ path: 'empty.txt', size: 0, checksums: [] });
		await handlers.importManifest(lish, base, share);
		await until(() => !isBusy('refused'));
		await writeFile(join(base, 'refused', 'a.bin'), PAYLOAD);
		const held = Promise.withResolvers<void>();
		let asked = false;
		const prepare = SafeDataset.prototype.prepare;
		const reserve = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
			if (!args[1]?.reserve) return prepare.apply(this, args);
			asked = true;
			await held.promise;
			throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
		});
		events.length = 0;
		try {
			await handlers.importManifest(lish, base, { ...download, overwrite: true });
			await until(() => asked);
			expect(handlers.list().pendingVerification).toEqual(['refused']);
			expect(events).not.toContain('transfer.download:enabled');
			held.resolve();
			await until(() => events.includes('transfer.download:error'));
		} finally {
			held.resolve();
			reserve.mockRestore();
		}
		expect(events).not.toContain('transfer.download:enabled');
		expect(handlers.list().pendingVerification).toEqual([]);
		expect(dataServer.listSummaries().find(item => item.id === 'refused')?.errorCode).toBe('DIRECTORY_ACCESS_DENIED');
		// Allowed again, the user turns the download on.
		expect(await transfer.enableDownload({ lishID: 'refused' })).toEqual({ success: true });
		await until(() => existsSync(join(base, 'refused', 'empty.txt')) && !handlers.isUnproven('refused'));
		expect(dataServer.listSummaries().find(item => item.id === 'refused')?.errorCode).toBeUndefined();
		expect(readdirSync(temp)).toEqual([]);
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

	for (const [how, point] of [
		['added there again', (lish: ILISH, to: string) => handlers.importManifest(lish, to, { ...share, overwrite: true })],
		['pointed there', (lish: ILISH, to: string) => handlers.move({ lishID: lish.id, newDirectory: to, moveData: false })],
	] as const) {
		for (const found of ['whole', 'never checked']) {
			it(`leaves a file the user changed while the LISH was elsewhere, once it is ${how} (${found} before)`, async () => {
				const lish = three('there-and-back');
				const dir = join(base, lish.id);
				if (found === 'whole') await keptWhole(lish);
				else {
					await handlers.importManifest(lish, base, share);
					await until(() => !isBusy(lish.id));
					for (const { path } of lish.files!) await writeFile(join(dir, path), PAYLOAD);
				}
				transfer.disableDownload({ lishID: lish.id });
				const other = join(base, 'other');
				await mkdir(other);
				await point(lish, other);
				await until(() => !isBusy(lish.id));
				expect(dataServer.isUnproven(lish.id as never) || dataServer.isKept(lish.id as never)).toBe(false);
				await writeFile(join(dir, 'b.bin'), 'user edit');
				await point(lish, base);
				await until(() => !isBusy(lish.id));
				expect(dataServer.get(lish.id as never)?.directory).toBe(dir);
				await transfer.enableDownload({ lishID: lish.id });
				await until(() => dataServer.get(lish.id as never)?.directory === join(temp, lish.id) && !isBusy(lish.id));
				expect(await readFile(join(dir, 'b.bin'), 'utf8')).toBe('user edit');
				expect(await readFile(join(dir, 'a.bin'))).toEqual(PAYLOAD);
			});
		}
	}

	it('leaves whole data where the user points a download that was to be moved elsewhere', async () => {
		const lish = three('found-there');
		await handlers.importManifest(lish, base, download);
		await until(() => !isBusy(lish.id));
		transfer.disableDownload({ lishID: lish.id });
		const other = join(base, 'other');
		await mkdir(join(other, lish.id), { recursive: true });
		for (const { path } of lish.files!) await writeFile(join(other, lish.id, path), PAYLOAD);
		await handlers.move({ lishID: lish.id, newDirectory: other, moveData: false });
		await until(() => !isBusy(lish.id));
		await transfer.enableDownload({ lishID: lish.id });
		await until(() => dataServer.isKept(lish.id as never) && !isBusy(lish.id));
		await Bun.sleep(100);
		expect(dataServer.get(lish.id as never)?.directory).toBe(join(other, lish.id));
		expect(await readFile(join(other, lish.id, 'a.bin'))).toEqual(PAYLOAD);
		expect(existsSync(join(base, lish.id))).toBe(false);
	});

	/** Run `act` at the first look at the disk that comes after `ready`. */
	const atNextLook = (ready: () => boolean, act: () => Promise<unknown>): { mockRestore: () => void } => {
		const prepare = SafeDataset.prototype.prepare;
		let done = false;
		return spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
			if (!done && ready()) {
				done = true;
				await act();
			}
			return prepare.apply(this, args);
		});
	};

	for (const [what, breaks] of [
		['comes to its end', false],
		['fails', true],
	] as const) {
		it(`keeps the download on that is asked for by adding the LISH again while an earlier start ${what}`, async () => {
			const lish = three('asked-again');
			const dir = join(base, lish.id);
			await handlers.importManifest(lish, base, share);
			for (const { path } of lish.files!) await writeFile(join(dir, path), PAYLOAD);
			await handlers.verify({ lishID: lish.id });
			await until(() => !isBusy(lish.id));
			const look = atNextLook(
				() => true,
				async () => {
					look.mockRestore();
					if (breaks) await rm(join(dir, 'c.bin'));
					await handlers.importManifest(lish, base, { ...download, overwrite: true });
					if (breaks) throw Object.assign(new Error('unplugged'), { code: 'EIO' });
				}
			);
			try {
				await transfer.enableDownload({ lishID: lish.id });
			} finally {
				look.mockRestore();
			}
			await until(() => !isBusy(lish.id) && handlers.list().pendingVerification.length === 0);
			await Bun.sleep(50);
			expect(dataServer.getDownloadEnabledLishs().has(lish.id as never)).toBe(true);
			expect(dataServer.listSummaries().find(item => item.id === lish.id)?.errorCode).toBeUndefined();
		});
	}

	for (const before of ['an unfinished download', 'whole data', 'whole data not moved to their place yet'] as const) {
		it(`downloads a LISH added again while a resume of ${before} was under way`, async () => {
			const lish = three('resumed-and-added');
			const downloads = (): boolean => transfer.getActiveTransfers().some(({ lishID, type }) => lishID === lish.id && (type === 'downloading' || type === 'allocating'));
			/** Add the LISH again and let its verification end, with the resume still under way. */
			const addAgain = async (to: string): Promise<void> => {
				await handlers.importManifest(lish, to, { ...download, overwrite: true });
				await until(() => !isBusy(lish.id) && handlers.list().pendingVerification.length === 0);
				await Bun.sleep(50);
			};
			let resuming: { mockRestore: () => void };
			if (before === 'whole data not moved to their place yet') {
				await mkdir(join(temp, lish.id));
				for (const { path } of lish.files!) await writeFile(join(temp, lish.id, path), PAYLOAD);
				waiting(lish);
				await handlers.verify({ lishID: lish.id });
				await until(() => !isBusy(lish.id));
				resuming = atNextLook(
					() => true,
					() => addAgain(join(base, 'elsewhere'))
				);
			} else if (before === 'whole data') {
				await handlers.importManifest(lish, base, share);
				for (const { path } of lish.files!) await writeFile(join(base, lish.id, path), PAYLOAD);
				await handlers.verify({ lishID: lish.id });
				await until(() => !isBusy(lish.id));
				resuming = atNextLook(
					() => true,
					() => addAgain(join(base, 'elsewhere'))
				);
			} else {
				await handlers.importManifest(lish, base, download);
				await until(downloads);
				const enable = Downloader.prototype.enable;
				resuming = spyOn(Downloader.prototype, 'enable').mockImplementationOnce(async function (this: Downloader) {
					await enable.call(this);
					await addAgain(base);
				});
			}
			try {
				await transfer.enableDownload({ lishID: lish.id });
			} finally {
				resuming.mockRestore();
			}
			expect(dataServer.getMissingChunks(lish.id as never).length).toBeGreaterThan(0);
			expect(dataServer.getDownloadEnabledLishs().has(lish.id as never)).toBe(true);
			// Not until(): seconds later the resume of downloads after a start of the backend would hide a stuck one.
			for (let waited = 0; !downloads() && waited < 100; waited++) await Bun.sleep(10);
			expect(downloads()).toBe(true);
		});
	}

	it('says that the data are whole only after the last look at them', async () => {
		const lish = three('said-early');
		let looks = 0;
		const look = atNextLook(
			() => dataServer.isKept(lish.id as never) && ++looks > 0,
			async () => {}
		);
		try {
			await keptWhole(lish);
		} finally {
			look.mockRestore();
		}
		expect(looks).toBe(0);
	});

	it('does not take data that cannot be read for a while for other ones', async () => {
		const lish = three('unreadable');
		const dir = await keptWhole(lish);
		const openFile = SafeDataset.prototype.openFile;
		const open = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
			const file = await openFile.apply(this, args);
			if (args[0] === 'b.bin') file.read = () => Promise.reject(Object.assign(new Error('bad read'), { code: 'EIO' }));
			return file;
		});
		try {
			await handlers.verify({ lishID: lish.id });
			await until(() => dataServer.listSummaries().find(item => item.id === lish.id)?.errorCode === 'DOWNLOAD_ERROR');
		} finally {
			open.mockRestore();
		}
		expect(dataServer.get(lish.id as never)?.directory).toBe(dir);
		expect(readdirSync(temp)).toEqual([]);
		await transfer.enableDownload({ lishID: lish.id });
		await until(() => dataServer.isKept(lish.id as never) && !isBusy(lish.id));
		expect(readdirSync(temp)).toEqual([]);
	});

	it('refuses to add a LISH again over data that cannot be read, and leaves it as it was', async () => {
		const lish = three('refused-again');
		const dir = await keptWhole(lish);
		const statFile = SafeDataset.prototype.statFile;
		const look = spyOn(SafeDataset.prototype, 'statFile').mockImplementation(async function (this: SafeDataset, path: string) {
			if (path === 'b.bin') throw Object.assign(new Error('locked'), { code: 'EACCES' });
			return statFile.call(this, path);
		});
		try {
			await expect(handlers.importManifest(lish, base, { ...download, overwrite: true })).rejects.toMatchObject({ code: 'DIRECTORY_ACCESS_DENIED' });
		} finally {
			look.mockRestore();
		}
		expect(dataServer.get(lish.id as never)?.directory).toBe(dir);
		expect(dataServer.isKept(lish.id as never)).toBe(true);
		expect(readdirSync(temp)).toEqual([]);
	});

	for (const [what, change] of [
		['may not be written to', (file: string) => chmod(file, 0o444)],
		['has a second name', (file: string) => link(file, join(base, 'beside.bin'))],
	] as const) {
		for (const kept of [true, false]) {
			it(`creates a missing empty file and folder beside a file that ${what} (${kept ? 'kept data' : 'downloaded data'})`, async () => {
				const lish = three('beside');
				lish.files!.push({ path: 'empty.txt', size: 0, checksums: [] });
				lish.directories = [{ path: 'folder' }];
				const dir = join(base, lish.id);
				await handlers.importManifest(lish, base, share);
				await until(() => !isBusy(lish.id));
				for (const { path } of lish.files!) if (path !== 'empty.txt') await writeFile(join(dir, path), PAYLOAD);
				const file = join(dir, 'b.bin');
				await change(file);
				try {
					if (kept) await handlers.importManifest(lish, base, { ...download, overwrite: true });
					else {
						await handlers.verify({ lishID: lish.id });
						await until(() => !isBusy(lish.id));
						events.length = 0;
						expect(await transfer.enableDownload({ lishID: lish.id })).toEqual({ success: true });
						// Something was missing, so this is the end of a download.
						expect(events).toContain('transfer.download:complete');
					}
					await until(() => existsSync(join(dir, 'empty.txt')) && existsSync(join(dir, 'folder')) && dataServer.isKept(lish.id as never) === kept);
					await until(() => !isBusy(lish.id) && handlers.list().pendingVerification.length === 0);
					expect(dataServer.listSummaries().find(item => item.id === lish.id)?.errorCode).toBeUndefined();
					expect(await readFile(file)).toEqual(PAYLOAD);
					expect(readdirSync(temp)).toEqual([]);
				} finally {
					await chmod(file, 0o644);
				}
			});
		}
	}

	it('downloads into the temporary directory when the destination is another one', async () => {
		await handlers.importManifest(manifest('elsewhere'), base, share);
		const other = join(base, 'other');
		const again = await handlers.importManifest(manifest('elsewhere'), other, { ...download, overwrite: true });
		expect(again.directory).toBe(join(temp, 'elsewhere'));
		expect(dataServer.get('elsewhere' as never)?.finalDirectory).toBe(join(other, 'elsewhere'));
	});
});
