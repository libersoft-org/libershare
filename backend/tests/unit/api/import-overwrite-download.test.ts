import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { SafeDataset } from '../../../src/lish/safe-dataset-files.ts';
import { Settings } from '../../../src/settings.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { initDownloadState, initTransferHandlers, markDownloadEnabled, restartDownloadIfEnabled } from '../../../src/api/transfer.ts';
import { isBusy } from '../../../src/api/busy.ts';
import { Downloader } from '../../../src/protocol/downloader.ts';
import type { ILISH } from '@shared';
import { mountAgain, overNetwork } from '../helpers/second-path.ts';
import { silence } from '../helpers/silent-disk.ts';

/**
 * An overwrite that downloads goes on in the dataset the item already has when the manifest
 * describes the same content: a second copy could never be moved over a destination that exists.
 * Everything else is downloaded into a new temporary directory.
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
			handlers.isFinalMoveWaiting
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

	it('goes on in place when the destination holds every file', async () => {
		await mkdir(join(base, 'in-place'));
		await writeFile(join(base, 'in-place', 'a.bin'), PAYLOAD);
		await handlers.importManifest(manifest('in-place'), base, share);
		const again = await handlers.importManifest(manifest('in-place'), base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(base, 'in-place'));
		await until(() => !isBusy('in-place') && dataServer.getMissingChunks('in-place' as never).length === 0);
		expect(dataServer.get('in-place' as never)?.finalDirectory).toBeUndefined();
		expect(readdirSync(temp)).toEqual([]);
	});

	/** Store an item under a path of another system. */
	const addForeign = (id: string): void => {
		dataServer.add({ ...manifest(id), directory: join(base, id) });
		db.run('INSERT OR REPLACE INTO lishs_roots (lish_id, is_final, root) VALUES (?, 0, ?)', [id, JSON.stringify({ kind: 'explicit', path: process.platform === 'win32' ? 'data/films' : 'C:\\data\\films' })]);
	};

	it('goes on in place beside an item that is stored under a path of another system', async () => {
		await mkdir(join(base, 'beside'));
		await writeFile(join(base, 'beside', 'a.bin'), PAYLOAD);
		await handlers.importManifest(manifest('beside'), base, share);
		addForeign('foreign');
		const again = await handlers.importManifest(manifest('beside'), base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(base, 'beside'));
		await until(() => !isBusy('beside'));
	});

	for (const several of [false, true]) {
		it(`downloads an item that was stored under a path of another system into a new directory ${several ? 'in a batch' : 'alone'}`, async () => {
			const lish = manifest(`foreign-replaced-${several}`);
			addForeign(lish.id);
			await handlers.importFromJSON({ json: JSON.stringify(several ? [manifest('foreign-with'), lish] : lish), downloadPath: base, overwrite: true, ...download });
			expect(dataServer.get(lish.id as never)).toMatchObject({ directory: join(temp, lish.id), finalDirectory: join(base, lish.id) });
		});
	}

	for (const deleteData of [false, true]) {
		it(`goes on in place while a deletion of an item stored under a path of another system ${deleteData ? 'with' : 'without'} its data waits for a batch`, async () => {
			const lish = manifest(`beside-deletion-${deleteData}`);
			await mkdir(join(base, lish.id));
			await writeFile(join(base, lish.id, 'a.bin'), PAYLOAD);
			await handlers.importManifest(lish, base, share);
			await until(() => !isBusy(lish.id));
			addForeign('foreign-deleted');
			const held = holdPrepare('foreign-batch-2');
			const storing = handlers.importFromJSON({ json: JSON.stringify([manifest('foreign-batch-1'), manifest('foreign-batch-2')]), downloadPath: base, overwrite: true, ...download });
			let deleting: Promise<string> | undefined;
			try {
				await held['foreign-batch-2']!.reached;
				deleting = outcomeOf(handlers.delete({ lishID: 'foreign-deleted', deleteLISH: true, deleteData }));
				for (const lishs of [lish, [manifest('foreign-batch-3'), lish]]) expect(await outcomeOf(handlers.importFromJSON({ json: JSON.stringify(lishs), downloadPath: base, overwrite: true, ...download }))).toBe('imported');
			} finally {
				held['foreign-batch-2']!.go();
				await storing;
				held.restore();
			}
			// Nothing knows where the data are to be deleted.
			expect(await deleting).toBe(deleteData ? 'LISH_UNSAFE_PATH: Invalid stored dataset root' : 'imported');
			expect(dataServer.get('foreign-deleted' as never) === null).toBe(!deleteData);
			expect(dataServer.get(lish.id as never)?.directory).toBe(join(base, lish.id));
		});
	}

	it('holds no files of an item stored under a path of another system once their deletion has failed', async () => {
		addForeign('foreign-held');
		const holding = spyOn(dataServer, 'holdChunkFiles');
		const released: boolean[] = [];
		const hold = DataServer.prototype.holdChunkFiles;
		holding.mockImplementation(async lishID => {
			const release = await hold.call(dataServer, lishID);
			const index = released.push(false) - 1;
			return () => {
				released[index] = true;
				release();
			};
		});
		try {
			expect(await outcomeOf(handlers.delete({ lishID: 'foreign-held', deleteLISH: true, deleteData: true }))).toBe('LISH_UNSAFE_PATH: Invalid stored dataset root');
			expect(released).not.toContain(false);
		} finally {
			holding.mockRestore();
		}
	});

	it('goes on in place when the manifest lists the same files in another order', async () => {
		const lish = manifest('order');
		lish.files = ['a.bin', 'b.bin'].map(path => ({ ...lish.files![0]!, path }));
		lish.directories = [{ path: 'one' }, { path: 'two' }];
		for (const directory of ['one', 'two']) await mkdir(join(base, 'order', directory), { recursive: true });
		for (const path of ['a.bin', 'b.bin']) await writeFile(join(base, 'order', path), PAYLOAD);
		await handlers.importManifest(lish, base, share);
		const again = await handlers.importManifest({ ...lish, files: [...lish.files].reverse(), directories: [...lish.directories].reverse() }, base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(base, 'order'));
		await until(() => !isBusy('order'));
	});

	const OTHER = Buffer.alloc(1024, 8);
	for (const [what, other, there, kept] of [
		['the content that one of its files has on the disk', { checksums: [sha256(OTHER)] }, OTHER, false],
		['content that its file does not have on the disk', { checksums: [sha256(OTHER)] }, PAYLOAD, true],
		['its file in smaller chunks', { chunkSize: 512, checksums: [sha256(PAYLOAD.subarray(512)), sha256(PAYLOAD.subarray(512))] }, PAYLOAD, true],
		['a file of its own', { path: 'b.bin', checksums: [sha256(OTHER)] }, PAYLOAD, true],
		['the same content', {}, PAYLOAD, true],
	] as const) {
		it(`${kept ? 'goes on in place' : 'downloads into a new directory'} when another item in the destination lists ${what}`, async () => {
			const directory = join(base, 'shared');
			await mkdir(directory);
			const { chunkSize = 1024, ...listed }: { chunkSize?: number; path?: string; checksums?: readonly string[] } = other;
			const theirs = { ...manifest('theirs'), name: 'shared', chunkSize };
			theirs.files = [{ ...theirs.files![0]!, ...listed, checksums: [...(listed.checksums ?? theirs.files![0]!.checksums)] }];
			await writeFile(join(directory, 'a.bin'), there);
			dataServer.add({ ...theirs, directory, chunks: theirs.files[0]!.checksums });
			const mine = { ...manifest('mine'), name: 'shared' };
			await handlers.importManifest(mine, base, share);
			const again = await handlers.importManifest(mine, base, { ...download, overwrite: true });
			expect(again.directory).toBe(join(kept ? base : temp, 'shared'));
			await until(() => !isBusy('mine'));
			expect(dataServer.getMissingChunks('mine' as never)).toHaveLength(kept ? 0 : 1);
			expect(await readFile(join(directory, 'a.bin'))).toEqual(there);
		});
	}

	for (const how of ['in one request', 'one after the other without a network'] as const) {
		it(`downloads two items that list other content for one file into two directories, when neither has it yet and they come ${how}`, async () => {
			const directory = join(base, 'shared');
			await mkdir(directory);
			const file = manifest('one').files![0]!;
			const items = [
				{ ...manifest('one'), name: 'shared' },
				{ ...manifest('two'), name: 'shared', files: [{ ...file, checksums: [sha256(OTHER)] }] },
			];
			for (const item of items) await handlers.importManifest(item, base, share);
			await until(() => !isBusy('one') && !isBusy('two'));
			joined = how === 'in one request';
			try {
				if (joined) await handlers.importFromJSON({ json: JSON.stringify(items), downloadPath: base, ...download, overwrite: true });
				else for (const item of items) await handlers.importManifest(item, base, { ...download, overwrite: true });
				await until(() => !isBusy('one') && !isBusy('two'));
			} finally {
				joined = true;
			}
			const places = items.map(({ id }) => dataServer.get(id as never)!.directory!);
			expect(new Set(places).size).toBe(2);
		});
	}

	for (const where of ['over the network', 'where its disk is mounted again'] as const) {
		const isMissing = where === 'over the network' && !existsSync(overNetwork(tmpdir()));
		/** Have `directory`, a folder of `base`, under another path. */
		const secondPath = async (directory: string): Promise<{ path: string; end: () => void }> => {
			if (where === 'over the network') return { path: overNetwork(directory), end: () => {} };
			const mounted = await mountAgain(base, join(dataDir, 'mounted'));
			return {
				path: join(dataDir, 'mounted', basename(directory)),
				end: () => {
					mounted.mockRestore();
					rmSync(join(dataDir, 'mounted'));
				},
			};
		};

		it.skipIf(isMissing)(`downloads into a new directory when another item has its file under its path ${where}`, async () => {
			const directory = join(base, 'shared');
			await mkdir(directory);
			await writeFile(join(directory, 'a.bin'), OTHER);
			const theirs = { ...manifest('theirs'), name: 'shared' };
			theirs.files = [{ ...theirs.files![0]!, checksums: [sha256(OTHER)] }];
			const { path, end } = await secondPath(directory);
			try {
				dataServer.add({ ...theirs, directory: path, chunks: theirs.files[0]!.checksums });
				const mine = { ...manifest('mine'), name: 'shared' };
				dataServer.add({ ...mine, directory });
				const again = await handlers.importManifest(mine, base, { ...download, overwrite: true });
				expect(again.directory).toBe(join(temp, 'shared'));
				await until(() => !isBusy('mine'));
			} finally {
				end();
			}
		});

		it.skipIf(isMissing)(`is refused while an item with the same files under their path ${where} is moved`, async () => {
			const { a, b, source, target } = await sharing(`shared-second-${where.length}`);
			const { path, end } = await secondPath(source);
			dataServer.delete(a.id as never);
			dataServer.add({ ...a, directory: join(path, basename(dataServer.get(b.id as never)!.directory!)), chunks: a.files![0]!.checksums });
			const { reached, release } = holdMove();
			const moving = handlers.move({ lishID: a.id, newDirectory: target, moveData: true });
			try {
				await reached;
				expect(await outcomeOf(handlers.importManifest(b, source, { ...download, overwrite: true }))).toBe(refused(a.id));
				expect(readdirSync(temp)).toEqual([]);
			} finally {
				release();
				await moving.catch(() => {});
				end();
			}
		});
	}

	for (const work of ['stored', 'moved', 'deleted'] as const)
		it(`does not wait for the disk of another item ${work} there that does not answer`, async () => {
			const away = join(base, 'away');
			await mkdir(join(away, 'far'), { recursive: true });
			await writeFile(join(away, 'far', 'a.bin'), PAYLOAD);
			await mkdir(join(base, 'near'));
			await writeFile(join(base, 'near', 'a.bin'), PAYLOAD);
			dataServer.add({ ...manifest('far'), directory: join(away, 'far') });
			dataServer.add({ ...manifest('near'), directory: join(base, 'near') });
			const disk = silence(away);
			let working: Promise<unknown> | undefined;
			try {
				if (work === 'moved') working = handlers.move({ lishID: 'far', newDirectory: join(base, 'to'), moveData: true });
				if (work === 'deleted') working = handlers.delete({ lishID: 'far', deleteLISH: true, deleteData: true });
				const again = await Promise.race([handlers.importManifest(manifest('near'), base, { ...download, overwrite: true }), Bun.sleep(4_000)]);
				expect(again).toMatchObject({ directory: join(base, 'near') });
			} finally {
				disk.answer();
				await working?.catch(() => {});
			}
			await until(() => !isBusy('near'));
		});

	it('ends when a factory reset waits for it while it looks at a file of two items', async () => {
		const directory = join(base, 'shared');
		await mkdir(directory);
		await writeFile(join(directory, 'a.bin'), PAYLOAD);
		const theirs = { ...manifest('theirs'), name: 'shared' };
		dataServer.add({ ...theirs, files: [{ ...theirs.files![0]!, checksums: [sha256(OTHER)] }], directory });
		const mine = { ...manifest('mine'), name: 'shared' };
		await handlers.importManifest(mine, base, share);
		await until(() => !isBusy('mine'));
		const openFile = SafeDataset.prototype.openFile;
		let paused: Promise<void> | undefined;
		const looking = spyOn(SafeDataset.prototype, 'openFile').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
			paused = handlers.pauseMutations();
			return openFile.apply(this, args);
		});
		try {
			await expect(handlers.importManifest(mine, base, { ...download, overwrite: true })).rejects.toThrow('paused during factory reset');
			await paused;
		} finally {
			looking.mockRestore();
			handlers.resumeMutations();
		}
		expect(dataServer.get('mine' as never)?.directory).toBe(directory);
		expect(readdirSync(temp)).toEqual([]);
	});

	it('goes on in place when a network restart waits for it while it looks at a file of two items', async () => {
		const directory = join(base, 'shared');
		await mkdir(directory);
		await writeFile(join(directory, 'a.bin'), PAYLOAD);
		const theirs = { ...manifest('theirs'), name: 'shared' };
		dataServer.add({ ...theirs, files: [{ ...theirs.files![0]!, checksums: [sha256(OTHER)] }], directory });
		const mine = { ...manifest('mine'), name: 'shared' };
		await handlers.importManifest(mine, base, share);
		await until(() => !isBusy('mine'));
		const openFile = SafeDataset.prototype.openFile;
		let paused: Promise<void> | undefined;
		const looking = spyOn(SafeDataset.prototype, 'openFile').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
			paused = handlers.pauseForNetworkRestart();
			return openFile.apply(this, args);
		});
		try {
			const again = await handlers.importManifest(mine, base, { ...download, overwrite: true });
			expect(again.directory).toBe(directory);
			await paused;
		} finally {
			looking.mockRestore();
			handlers.resumeMutations();
		}
		await until(() => !isBusy('mine'));
		expect(readdirSync(temp)).toEqual([]);
	});

	it('leaves data stored under a relative path alone when the backend runs in another folder', async () => {
		const [first, second] = [join(base, 'first'), join(base, 'second')];
		for (const folder of [first, second]) await mkdir(folder);
		await mkdir(join(first, 'data', 'cwd'), { recursive: true });
		await writeFile(join(first, 'data', 'cwd', 'a.bin'), PAYLOAD);
		const cwd = process.cwd();
		try {
			process.chdir(first);
			const lish = manifest('cwd');
			dataServer.addDataset({ ...lish, directory: join('data', 'cwd') }, { kind: 'explicit', path: join(first, 'data', 'cwd') });
			process.chdir(second);
			const again = await handlers.importManifest(lish, 'data', { ...download, overwrite: true });
			expect(again.directory).toBe(join(temp, 'cwd'));
			await until(() => !isBusy('cwd'));
		} finally {
			process.chdir(cwd);
		}
		expect(await readFile(join(first, 'data', 'cwd', 'a.bin'))).toEqual(PAYLOAD);
		expect(existsSync(join(second, 'data', 'cwd'))).toBe(false);
	});

	for (const waits of [false, true]) {
		it(`knows the destination by another path to it${waits ? ' while the data still wait in the temporary directory' : ''}`, async () => {
			await mkdir(join(base, 'Folder'));
			// Windows takes another letter case for the same folder; elsewhere a link stands in for it.
			const other = join(base, process.platform === 'win32' ? 'folder' : 'link');
			if (process.platform !== 'win32') await symlink(join(base, 'Folder'), other);
			const place = join(waits ? temp : join(base, 'Folder'), 'again');
			await mkdir(place);
			await writeFile(join(place, 'a.bin'), PAYLOAD);
			dataServer.add({ ...manifest('again'), directory: place, ...(waits ? { finalDirectory: join(base, 'Folder', 'again') } : {}) });
			const again = await handlers.importManifest(manifest('again'), other, { ...download, overwrite: true });
			expect(again.directory).toBe(place);
			await until(() => !isBusy('again') && dataServer.getMissingChunks('again' as never).length === 0 && dataServer.get('again' as never)?.finalDirectory === undefined);
			expect(await readFile(join(base, 'Folder', 'again', 'a.bin'))).toEqual(PAYLOAD);
			expect(readdirSync(temp)).toEqual([]);
		});
	}

	for (const listed of [true, false]) {
		it(`goes on in place when only the ${listed ? 'stored' : 'new'} manifest lists the folder of a file`, async () => {
			const lish = manifest('nested');
			lish.files = [{ ...lish.files![0]!, path: 'sub/a.bin' }];
			const withFolder = { ...lish, directories: [{ path: 'sub' }] };
			await mkdir(join(base, 'nested', 'sub'), { recursive: true });
			await writeFile(join(base, 'nested', 'sub', 'a.bin'), PAYLOAD);
			await handlers.importManifest(listed ? withFolder : lish, base, share);
			const again = await handlers.importManifest(listed ? lish : withFolder, base, { ...download, overwrite: true });
			expect(again.directory).toBe(join(base, 'nested'));
			await until(() => !isBusy('nested'));
		});
	}

	for (const chunkSize of [undefined, 512]) {
		it(`goes on in place when only an empty file is gone from the destination${chunkSize ? ', which another item lists with smaller chunks' : ''}`, async () => {
			const lish = manifest('hollow');
			lish.files = [...lish.files!, { path: 'empty.txt', size: 0, checksums: [] }];
			const directory = join(base, 'hollow');
			await mkdir(directory);
			await writeFile(join(directory, 'a.bin'), PAYLOAD);
			await writeFile(join(directory, 'empty.txt'), '');
			await handlers.importManifest(lish, base, share);
			if (chunkSize) dataServer.add({ ...lish, id: 'other', chunkSize, files: [{ path: 'empty.txt', size: 0, checksums: [] }], directory });
			await rm(join(directory, 'empty.txt'));
			const again = await handlers.importManifest(lish, base, { ...download, overwrite: true });
			expect(again.directory).toBe(directory);
			expect(existsSync(join(directory, 'empty.txt'))).toBe(true);
			await until(() => !isBusy('hollow'));
			await Bun.sleep(100);
			expect(dataServer.getMissingChunks('hollow' as never)).toEqual([]);
		});
	}

	it('stays in place when a missing empty file cannot be created', async () => {
		const lish = manifest('closed');
		lish.files = [...lish.files!, { path: 'empty.txt', size: 0, checksums: [] }];
		await mkdir(join(base, 'closed'));
		await writeFile(join(base, 'closed', 'a.bin'), PAYLOAD);
		await handlers.importManifest(lish, base, share);
		const prepare = SafeDataset.prototype.prepare;
		const closed = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, manifest, options) {
			if (options?.reserve) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
			return prepare.call(this, manifest, options);
		});
		try {
			const again = await handlers.importManifest(lish, base, { ...download, overwrite: true });
			expect(again.directory).toBe(join(base, 'closed'));
			await until(() => !isBusy('closed'));
			await Bun.sleep(100);
			expect(dataServer.getMissingChunks('closed' as never)).toEqual([]);
		} finally {
			closed.mockRestore();
		}
	});

	it('downloads aside when a file of the unfinished download was shortened', async () => {
		const lish = manifest('cut');
		lish.files = [{ path: 'a.bin', size: 2048, checksums: [sha256(PAYLOAD), sha256(Buffer.alloc(1024, 8))] }];
		await mkdir(join(temp, 'cut'));
		await writeFile(join(temp, 'cut', 'a.bin'), PAYLOAD);
		waiting(lish);
		const again = await handlers.importManifest(lish, base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(temp, 'cut (1)'));
		await until(() => !isBusy('cut'));
		expect(dataServer.getMissingChunks('cut' as never)).toHaveLength(2);
		expect(await readFile(join(temp, 'cut', 'a.bin'))).toEqual(PAYLOAD);
	});

	it('goes on in the temporary directory of a download that was still making room for its files', async () => {
		const lish = manifest('room');
		lish.files = ['whole.bin', 'begun.bin', 'next.bin'].map(path => ({ path, size: 2048, checksums: [sha256(PAYLOAD), sha256(OTHER)] }));
		await mkdir(join(temp, 'room'));
		for (const [index, size] of [2048, 1024, 0].entries()) await writeFile(join(temp, 'room', lish.files[index]!.path), Buffer.alloc(size));
		waiting(lish);
		const again = await handlers.importManifest(lish, base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(temp, 'room'));
		await until(() => !isBusy('room'));
		expect(readdirSync(temp)).toEqual(['room']);
	});

	for (const size of [0, 512, 1024])
		it(`downloads aside when another item has a file of ${size} zeros where the unfinished download was still making room`, async () => {
			const lish = manifest('mine');
			lish.files = [{ path: 'a.bin', size: 2048, checksums: [sha256(PAYLOAD), sha256(OTHER)] }];
			const zeros = Buffer.alloc(size);
			const theirs = manifest('theirs');
			theirs.files = [{ path: 'a.bin', size, checksums: size === 0 ? [] : [sha256(zeros)] }];
			await mkdir(join(temp, 'mine'));
			await writeFile(join(temp, 'mine', 'a.bin'), zeros);
			waiting(lish);
			dataServer.add({ ...theirs, directory: join(temp, 'mine'), chunks: theirs.files[0]!.checksums });
			const again = await handlers.importManifest(lish, base, { ...download, overwrite: true });
			expect(again.directory).toBe(join(temp, 'mine (1)'));
			await until(() => !isBusy('mine'));
			expect(await readFile(join(temp, 'mine', 'a.bin'))).toEqual(zeros);
		});

	it('repairs a shared LISH that lost one file in place, downloading only the chunks of that file', async () => {
		const lish = manifest('shared');
		lish.files = Array.from({ length: 20 }, (_, i) => ({ path: `${i}.bin`, size: 1024, checksums: [sha256(Buffer.alloc(1024, i))] }));
		await mkdir(join(base, 'shared'));
		for (let i = 0; i < 20; i++) await writeFile(join(base, 'shared', `${i}.bin`), Buffer.alloc(1024, i));
		await handlers.importManifest(lish, base, { ...share, enableSharing: true });
		await until(() => !isBusy('shared') && dataServer.getMissingChunks('shared' as never).length === 0);
		await rm(join(base, 'shared', '7.bin'));
		await handlers.verify({ lishID: 'shared' });
		await until(() => !isBusy('shared'));
		expect(await transfer.enableDownload({ lishID: 'shared' })).toEqual({ success: true });
		expect(dataServer.get('shared' as never)?.directory).toBe(join(base, 'shared'));
		expect(dataServer.getMissingChunks('shared' as never).map(chunk => chunk.chunkID)).toEqual([sha256(Buffer.alloc(1024, 7))] as never);
		expect(readdirSync(temp)).toEqual([]);
	});

	it('goes on in the temporary directory of an unfinished download', async () => {
		const first = await handlers.importManifest(manifest('unfinished'), base, download);
		const again = await handlers.importManifest(manifest('unfinished'), base, { ...download, overwrite: true });
		expect(again.directory).toBe(first.directory);
		expect(dataServer.get('unfinished' as never)?.finalDirectory).toBe(join(base, 'unfinished'));
		expect(readdirSync(temp)).toEqual(['unfinished']);
	});

	it('downloads a gone folder right to its place when the temporary directory is the destination', async () => {
		await settings.set('storage.tempPath', base);
		const lish = manifest('same');
		await mkdir(join(base, 'same'));
		await writeFile(join(base, 'same', 'a.bin'), PAYLOAD);
		await handlers.importManifest(lish, base, share);
		await rm(join(base, 'same'), { recursive: true });
		const again = await handlers.importManifest(lish, base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(base, 'same'));
		expect(dataServer.get('same' as never)?.finalDirectory).toBeUndefined();
		expect(dataServer.getDatasetRoot('same' as never, true)).toBeNull();
	});

	it('downloads into the temporary directory again once the stored directory is gone', async () => {
		await handlers.importManifest(manifest('gone'), base, share);
		await rm(join(base, 'gone'), { recursive: true });
		const again = await handlers.importManifest(manifest('gone'), base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(temp, 'gone'));
		expect(dataServer.get('gone' as never)?.finalDirectory).toBe(join(base, 'gone'));
	});

	it('leaves a destination with a file of another size, or with only some of the files, untouched and downloads aside', async () => {
		const lish = manifest('edited');
		lish.files!.push({ ...lish.files![0]!, path: 'b.bin' });
		await handlers.importManifest(lish, base, share);
		await writeFile(join(base, 'edited', 'b.bin'), PAYLOAD);
		const missing = await handlers.importManifest(lish, base, { ...download, overwrite: true });
		expect(missing.directory).toBe(join(temp, 'edited'));
		await handlers.importManifest(lish, base, { ...share, overwrite: true });
		await writeFile(join(base, 'edited', 'a.bin'), 'edited by the user');
		const again = await handlers.importManifest(lish, base, { ...download, overwrite: true });
		expect(again.directory).toBe(join(temp, 'edited (1)'));
		expect(await readFile(join(base, 'edited', 'a.bin'), 'utf8')).toBe('edited by the user');
	});

	for (const waits of [false, true]) {
		it(`does not go on in the ${waits ? 'temporary directory' : 'destination'} when a file listed as empty holds something there`, async () => {
			const lish = manifest('filled');
			lish.files!.push({ path: 'empty.txt', size: 0, checksums: [] });
			const place = join(waits ? temp : base, 'filled');
			await mkdir(place);
			await writeFile(join(place, 'a.bin'), PAYLOAD);
			await writeFile(join(place, 'empty.txt'), 'written by the user');
			dataServer.add({ ...lish, directory: place, ...(waits ? { finalDirectory: join(base, 'filled') } : {}) });
			const again = await handlers.importManifest(lish, base, { ...download, overwrite: true });
			expect(again.directory).toBe(join(temp, waits ? 'filled (1)' : 'filled'));
			await until(() => !isBusy('filled'));
			expect(await readFile(join(place, 'empty.txt'), 'utf8')).toBe('written by the user');
		});
	}

	for (const first of ['only added', 'downloaded, with the destination as the temporary directory,'] as const) {
		it(`downloads right to its place a LISH first ${first} of which no file is there yet`, async () => {
			joined = false;
			try {
				if (first !== 'only added') await settings.set('storage.tempPath', base);
				await handlers.importManifest(manifest('empty'), base, first === 'only added' ? share : download);
				const again = await handlers.importManifest(manifest('empty'), base, { ...download, overwrite: true });
				expect(again.directory).toBe(join(base, 'empty'));
				expect(dataServer.get('empty' as never)?.finalDirectory).toBeUndefined();
				expect(readdirSync(base)).toEqual(['empty']);
			} finally {
				joined = true;
			}
		});
	}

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

	/** Stop the next move at its first file: with two names where a move links files, open where it copies them. */
	const holdMove = (): { reached: Promise<void>; release: () => void } => {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		// A file is linked, or copied where that is not possible.
		const spies = (['openFile', 'linkFileTo'] as const).map(method => {
			const original = SafeDataset.prototype[method] as (...args: unknown[]) => Promise<unknown>;
			return spyOn(SafeDataset.prototype, method as 'linkFileTo').mockImplementation(async function (this: SafeDataset, ...args: unknown[]) {
				const done = await original.apply(this, args);
				if (method === 'openFile' && args[1] === 'read') return done as void;
				restore();
				reached.resolve();
				await gate.promise;
				return done as void;
			});
		});
		const restore = (): void => {
			for (const spy of spies) spy.mockRestore();
		};
		const release = (): void => {
			restore();
			gate.resolve();
		};
		return { reached: reached.promise, release };
	};
	/** Stop the next start of a download at the end of its look at the data, which need a folder named `folder`. */
	const holdLook = (): { reached: Promise<void>; release: () => void } => {
		const [reached, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const statDirectory = SafeDataset.prototype.statDirectory;
		let looks = 0;
		const look = spyOn(SafeDataset.prototype, 'statDirectory').mockImplementation(async function (this: SafeDataset, path) {
			const found = await statDirectory.call(this, path);
			// The first two are of the checks of the names that come before the files and before the folders.
			if (path === 'folder' && ++looks === 3) {
				look.mockRestore();
				reached.resolve();
				await gate.promise;
			}
			return found;
		});
		const release = (): void => {
			look.mockRestore();
			gate.resolve();
		};
		return { reached: reached.promise, release };
	};
	/** Stop the next call of a method of the dataset before it does anything. */
	const holdCall = (method: 'openFile' | 'prepare' | 'statFile' | 'removeFile'): { reached: Promise<void>; release: () => void } => {
		const [reached, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const original = SafeDataset.prototype[method] as (...args: unknown[]) => Promise<unknown>;
		const spy = spyOn(SafeDataset.prototype, method as 'removeFile').mockImplementationOnce(async function (this: SafeDataset, ...args: unknown[]) {
			spy.mockRestore();
			reached.resolve();
			await gate.promise;
			return (await original.apply(this, args)) as void;
		});
		const release = (): void => {
			spy.mockRestore();
			gate.resolve();
		};
		return { reached: reached.promise, release };
	};
	const outcomeOf = (run: Promise<unknown>): Promise<string> =>
		run.then(
			() => 'imported',
			error => `${error.code}: ${error.detail}`
		);
	const refused = (id: string): string => `LISH_ALREADY_EXISTS: A dataset move is already running: ${id}`;

	for (const kind of ['requested', 'final'] as const) {
		for (const to of ['from', 'to', 'elsewhere'] as const) {
			it(`is refused during a ${kind} move of the same data when it names ${to === 'elsewhere' ? 'another directory' : `the directory they move ${to}`}`, async () => {
				const id = `${kind}-${to}`;
				const lish = manifest(id);
				const [source, target] = kind === 'final' ? [temp, base] : [join(base, 'a'), join(base, 'b')];
				await mkdir(join(source, id), { recursive: true });
				await writeFile(join(source, id, 'a.bin'), PAYLOAD);
				if (kind === 'final') dataServer.add({ ...lish, directory: join(temp, id), finalDirectory: join(base, id), chunks: lish.files![0]!.checksums });
				else await handlers.importManifest(lish, source, share);
				await until(() => !isBusy(id));
				const { reached, release } = holdMove();
				const moving = kind === 'final' ? handlers.finalizeDownloadAdmitted(id) : handlers.move({ lishID: id, newDirectory: target, moveData: true });
				await reached;
				const before = readdirSync(temp);
				try {
					expect(await outcomeOf(handlers.importManifest(lish, to === 'from' ? source : to === 'to' ? target : join(base, 'c'), { ...download, overwrite: true }))).toBe(refused(id));
					expect(readdirSync(temp)).toEqual(before);
				} finally {
					release();
					await moving.catch(() => {});
				}
				expect(await moving).toEqual({ success: true });
				expect(dataServer.get(id as never)?.directory).toBe(join(target, id));
				expect(await readFile(join(target, id, 'a.bin'))).toEqual(PAYLOAD);
			});
		}
	}

	for (const ends of [false, true]) {
		it(`does not replace data that a move takes away${ends ? ', and may end that,' : ''} while it looks at them`, async () => {
			const id = `meanwhile-${ends}`;
			const [source, target] = [join(base, 'a'), join(base, 'b')];
			await mkdir(join(source, id), { recursive: true });
			await writeFile(join(source, id, 'a.bin'), PAYLOAD);
			await handlers.importManifest(manifest(id), source, share);
			await until(() => !isBusy(id));
			const { reached, release } = holdMove();
			let moving!: Promise<boolean>;
			let began = false;
			void reached.then(() => (began = true));
			const original = SafeDataset.prototype.statFile;
			const look = spyOn(SafeDataset.prototype, 'statFile').mockImplementationOnce(async function (this: SafeDataset, path) {
				look.mockRestore();
				moving = handlers.move({ lishID: id, newDirectory: target, moveData: true }).then(
					() => true,
					() => false
				);
				// Where a move is turned away by an import that has begun, it does not get there.
				await Promise.race([reached, Bun.sleep(500)]);
				if (ends) {
					release();
					await Promise.race([moving, Bun.sleep(500)]);
				}
				return original.call(this, path);
			});
			let outcome: string;
			try {
				outcome = await outcomeOf(handlers.importManifest(manifest(id), source, { ...download, overwrite: true }));
			} finally {
				look.mockRestore();
				release();
				await moving;
			}
			expect(outcome).toBe(began ? refused(id) : 'imported');
			expect(await moving).toBe(began);
			expect(await readFile(join(began ? target : source, id, 'a.bin'))).toEqual(PAYLOAD);
			expect(readdirSync(temp)).toEqual([]);
		});
	}

	/** Two items in one directory that have a file in common; `b` has one of its own too. */
	const sharing = async (name: string, common = 'common.bin'): Promise<{ a: ILISH; b: ILISH; source: string; target: string }> => {
		const [source, target] = [join(base, 'a'), join(base, 'b')];
		const file = (path: string): NonNullable<ILISH['files']>[number] => ({ path, size: 1024, checksums: [sha256(PAYLOAD)] });
		const b = { ...manifest(`${name}-b`), name, files: [file(common), file('own.bin')] };
		const a = { ...manifest(`${name}-a`), name, files: [file(common)] };
		await handlers.importManifest(b, source, share);
		await until(() => !isBusy(b.id));
		const place = dataServer.get(b.id as never)!.directory!;
		for (const path of [common, 'own.bin']) await writeFile(join(place, path), PAYLOAD);
		dataServer.add({ ...a, directory: place, chunks: a.files[0]!.checksums });
		return { a, b, source, target };
	};

	for (const when of ['before', 'during', 'only during'] as const) {
		it(`is refused when another item with some of the same files is moved ${when} the look at them`, async () => {
			const { a, b, source, target } = await sharing(`shared-${when.replace(' ', '-')}`);
			const { reached, release } = holdMove();
			let moving: Promise<unknown> | undefined;
			const move = async (): Promise<void> => {
				moving = handlers.move({ lishID: a.id, newDirectory: target, moveData: true });
				await (when === 'before' ? reached : Promise.race([reached, Bun.sleep(500)]));
			};
			const original = SafeDataset.prototype.statFile;
			const look = spyOn(SafeDataset.prototype, 'statFile');
			if (when === 'before') {
				look.mockRestore();
				await move();
			} else
				look.mockImplementationOnce(async function (this: SafeDataset, path) {
					look.mockRestore();
					await move();
					if (when === 'only during') {
						release();
						await Promise.race([moving, Bun.sleep(500)]);
					}
					return original.call(this, path);
				});
			try {
				expect(await outcomeOf(handlers.importManifest(b, source, { ...download, overwrite: true }))).toBe(refused(a.id));
				expect(readdirSync(temp)).toEqual([]);
			} finally {
				look.mockRestore();
				release();
				await moving?.catch(() => {});
			}
		});
	}

	it('is refused while another item with some of the same files is deleted', async () => {
		const { a, b, source } = await sharing('shared-deleted');
		const removal = holdCall('removeFile');
		const deleting = handlers.delete({ lishID: a.id, deleteLISH: true, deleteData: true });
		try {
			// A deletion that leaves the files another item has is over without removing any, and is in nobody's way.
			const removes = await Promise.race([removal.reached.then(() => true), deleting.then(() => false)]);
			expect(await outcomeOf(handlers.importManifest(b, source, { ...download, overwrite: true }))).toBe(removes ? `LISH_ALREADY_EXISTS: Another dataset with some of the files is being deleted: ${a.id}` : 'imported');
		} finally {
			removal.release();
			await deleting;
		}
		expect(await outcomeOf(handlers.importManifest(b, source, { ...download, overwrite: true }))).toBe('imported');
	});

	for (const several of [true, false]) {
		it(`is refused ${several ? 'with all others ' : ''}while a deletion of another item with some of the same files waits for its verification to stop`, async () => {
			const { a, b, source } = await sharing(`shared-stopping-${several}`);
			const verification = holdCall('openFile');
			await handlers.verify({ lishID: a.id });
			await verification.reached;
			const deleting = handlers.delete({ lishID: a.id, deleteLISH: true, deleteData: true });
			const added = manifest('added-with-shared');
			try {
				await Bun.sleep(50);
				const lishs = several ? [added, b] : b;
				expect(await outcomeOf(handlers.importFromJSON({ json: JSON.stringify(lishs), downloadPath: source, overwrite: true, ...download }))).toBe(`LISH_ALREADY_EXISTS: Another dataset with some of the files is being deleted: ${a.id}`);
				expect(dataServer.get(added.id as never)).toBeNull();
			} finally {
				verification.release();
				await deleting;
			}
		});
	}

	for (const several of [true, false]) {
		it(`is refused ${several ? 'with all others ' : ''}while a deletion of another item with some of the same files waits for an import of that item`, async () => {
			const { a, b, source } = await sharing(`shared-queued-${several}`);
			const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
			const { promise: gate, resolve: release } = Promise.withResolvers<void>();
			const prepare = SafeDataset.prototype.prepare;
			const preparing = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof prepare>) {
				if ((args[0] as { id?: string }).id === a.id) {
					reach();
					await gate;
				}
				return prepare.apply(this, args);
			});
			const importing = handlers.importManifest(a, source, { ...share, overwrite: true });
			let deleting: Promise<unknown> | undefined;
			const added = manifest('added-with-queued');
			try {
				await reached;
				deleting = handlers.delete({ lishID: a.id, deleteLISH: true, deleteData: true });
				const lishs = several ? [added, b] : b;
				expect(await outcomeOf(handlers.importFromJSON({ json: JSON.stringify(lishs), downloadPath: source, overwrite: true, ...download }))).toBe(`LISH_ALREADY_EXISTS: Another dataset with some of the files is being deleted: ${a.id}`);
				expect(dataServer.get(added.id as never)).toBeNull();
			} finally {
				release();
				await importing;
				await deleting;
				preparing.mockRestore();
			}
			expect(await outcomeOf(handlers.importManifest(b, source, { ...download, overwrite: true }))).toBe('imported');
		});
	}

	it('is refused at once, so that the move it is refused for goes on to its end', async () => {
		const { b, target } = await sharing('refused-at-once');
		const { reached, release } = holdMove();
		const moving = handlers.move({ lishID: b.id, newDirectory: target, moveData: true });
		await reached;
		const close = SafeDataset.prototype.close;
		// The first directory an import closes is the one it was given.
		const closing = spyOn(SafeDataset.prototype, 'close').mockImplementationOnce(async function (this: SafeDataset) {
			release();
			await Bun.sleep(300);
			return close.call(this);
		});
		try {
			expect(await outcomeOf(handlers.importManifest(b, target, { ...download, overwrite: true }))).toBe(refused(b.id));
			expect(closing).not.toHaveBeenCalled();
		} finally {
			closing.mockRestore();
			release();
		}
		expect(await moving).toEqual({ success: true });
	});

	it('says nothing of whole data as complete when the download is turned on while the item is deleted with them', async () => {
		const lish = manifest('on-while-deleted');
		const place = join(temp, lish.id);
		await mkdir(place);
		await writeFile(join(place, 'a.bin'), PAYLOAD);
		dataServer.add({ ...lish, directory: place, finalDirectory: join(base, lish.id), chunks: lish.files!.flatMap(({ checksums }) => checksums) } as never);
		const removal = holdCall('removeFile');
		events.length = 0;
		const deleting = handlers.delete({ lishID: lish.id, deleteLISH: true, deleteData: true });
		try {
			await removal.reached;
			expect(await transfer.enableDownload({ lishID: lish.id })).toEqual({ success: false });
			expect(events).not.toContain('transfer.download:complete');
		} finally {
			removal.release();
			await deleting;
		}
		expect(isBusy(lish.id)).toBe(false);
	});

	for (const end of ['a deletion', 'a move'] as const) {
		for (const all of [false, true]) {
			it(`says nothing of whole data as complete when ${end} waits for a verification that the user then stops${all ? ' with all others' : ''}`, async () => {
				const lish = manifest(`stopped-behind-${end.length}-${all}`);
				const place = join(temp, lish.id);
				await mkdir(place);
				await writeFile(join(place, 'a.bin'), PAYLOAD);
				dataServer.add({ ...lish, directory: place, finalDirectory: join(base, lish.id), chunks: lish.files!.flatMap(({ checksums }) => checksums) } as never);
				const verification = holdCall('openFile');
				await handlers.verify({ lishID: lish.id });
				await verification.reached;
				const ending = outcomeOf(end === 'a move' ? handlers.move({ lishID: lish.id, newDirectory: join(base, 'x'), moveData: true }) : handlers.delete({ lishID: lish.id, deleteLISH: true, deleteData: true }));
				await Bun.sleep(50);
				const stopping = all ? handlers.stopVerifyAll() : handlers.stopVerify({ lishID: lish.id });
				events.length = 0;
				await transfer.enableDownload({ lishID: lish.id });
				expect(events).not.toContain('transfer.download:complete');
				verification.release();
				await stopping;
				await ending;
				await until(() => !isBusy(lish.id));
			});
		}
	}

	for (const end of ['a deletion of the data', 'a move'] as const) {
		it(`says nothing of whole data as complete once ${end} has begun behind a verification the user stopped`, async () => {
			const lish = manifest(`behind-stopped-${end.length}`);
			const place = join(temp, lish.id);
			await mkdir(place);
			await writeFile(join(place, 'a.bin'), PAYLOAD);
			dataServer.add({ ...lish, directory: place, finalDirectory: join(base, lish.id), chunks: lish.files!.flatMap(({ checksums }) => checksums) } as never);
			const verification = holdCall('openFile');
			await handlers.verify({ lishID: lish.id });
			await verification.reached;
			await handlers.stopVerify({ lishID: lish.id });
			const look = holdCall('statFile');
			const enabling = transfer.enableDownload({ lishID: lish.id });
			await look.reached;
			events.length = 0;
			const ending = outcomeOf(end === 'a move' ? handlers.move({ lishID: lish.id, newDirectory: join(base, 'x'), moveData: true }) : handlers.delete({ lishID: lish.id, deleteLISH: false, deleteData: true }));
			await Bun.sleep(50);
			look.release();
			await enabling;
			expect(events).not.toContain('transfer.download:complete');
			verification.release();
			await ending;
		});
	}

	/** Hold the preparation of the directory of one item. */
	const holdPrepare = (...ids: string[]): Record<string, { reached: Promise<void>; go: (error?: Error) => void }> & { restore: () => void } => {
		const held = ids.map(id => ({ id, reached: Promise.withResolvers<void>(), gate: Promise.withResolvers<void>() }));
		const prepare = SafeDataset.prototype.prepare;
		const spy = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof prepare>) {
			const one = held.find(({ id }) => id === (args[0] as { id?: string }).id);
			one?.reached.resolve();
			await one?.gate.promise;
			return prepare.apply(this, args);
		});
		const items = held.map(({ id, reached, gate }) => [id, { reached: reached.promise, go: (error?: Error) => (error ? gate.reject(error) : gate.resolve()) }]);
		return Object.assign(Object.fromEntries(items), { restore: () => spy.mockRestore() });
	};

	for (const answered of [false, true]) {
		it(`is refused ${answered ? 'when the user accepts it ' : ''}while a deletion of another item with some of the same files waits for a batch`, async () => {
			const { a, b, source } = await sharing(`shared-batch-waits-${answered}`);
			const batch = [manifest(`shared-batch-1-${answered}`), manifest(`shared-batch-2-${answered}`)];
			const again = { ...download, overwrite: true };
			const question = answered ? await handlers.importManifest(b, source, { ...again, acceptUnverified: false }).catch(error => error) : undefined;
			const last = batch[1]!.id;
			const held = holdPrepare(last);
			const storing = handlers.importFromJSON({ json: JSON.stringify(batch), downloadPath: base, overwrite: true, ...download });
			let deleting: Promise<unknown> | undefined;
			try {
				await held[last]!.reached;
				deleting = handlers.delete({ lishID: a.id, deleteLISH: true, deleteData: true });
				expect(await outcomeOf(question ? handlers.answerUnverified({ token: JSON.parse(question.detail).token, accept: true }) : handlers.importManifest(b, source, again))).toBe(`LISH_ALREADY_EXISTS: Another dataset with some of the files is being deleted: ${a.id}`);
			} finally {
				held[last]!.go();
				await storing;
				held.restore();
			}
			expect(await deleting).toBe(true);
		});
	}

	for (const how of ['alone', 'in a batch', 'when the user accepts it'] as const) {
		for (const deleteData of [true, false]) {
			it(`is refused ${how} while a deletion of the same item ${deleteData ? 'with' : 'without'} its data waits for a batch`, async () => {
				const item = manifest(`own-${how.replaceAll(' ', '-')}-${deleteData}`);
				const place = join(base, item.id);
				await mkdir(place);
				await writeFile(join(place, 'a.bin'), PAYLOAD);
				await handlers.importManifest(item, base, share);
				await until(() => !isBusy(item.id));
				const batch = [manifest(`${item.id}-1`), manifest(`${item.id}-2`)];
				const added = manifest(`${item.id}-3`);
				const again = { ...download, overwrite: true };
				const question = how === 'when the user accepts it' ? await handlers.importManifest(item, base, { ...again, acceptUnverified: false }).catch(error => error) : undefined;
				const last = batch[1]!.id;
				const held = holdPrepare(last);
				const storing = handlers.importFromJSON({ json: JSON.stringify(batch), downloadPath: base, overwrite: true, ...download });
				let deleting: Promise<unknown> | undefined;
				try {
					await held[last]!.reached;
					deleting = handlers.delete({ lishID: item.id, deleteLISH: true, deleteData });
					const importing = question ? handlers.answerUnverified({ token: JSON.parse(question.detail).token, accept: true }) : how === 'alone' ? handlers.importManifest(item, base, again) : handlers.importFromJSON({ json: JSON.stringify([added, item]), downloadPath: base, ...again });
					expect(await outcomeOf(importing)).toBe(`LISH_ALREADY_EXISTS: Waits to be deleted: ${item.id}`);
					expect(dataServer.get(added.id as never)).toBeNull();
				} finally {
					held[last]!.go();
					await storing;
					held.restore();
				}
				expect(await deleting).toBe(true);
				expect(dataServer.get(item.id as never)).toBeNull();
				expect(existsSync(join(place, 'a.bin'))).toBe(!deleteData);
				expect(await outcomeOf(handlers.importManifest(item, base, again))).toBe('imported');
			});
		}
	}

	it('stores a whole batch before a deletion of one of its items that was asked for meanwhile', async () => {
		const batch = [manifest('cut-1'), manifest('cut-2'), manifest('cut-3')];
		dataServer.add({ ...batch[2]!, directory: join(base, 'cut-3') });
		const held = holdPrepare('cut-2');
		const storing = handlers.importFromJSON({ json: JSON.stringify(batch), downloadPath: base, overwrite: true, ...download });
		let deleting: Promise<string> | undefined;
		try {
			await held['cut-2']!.reached;
			deleting = outcomeOf(handlers.delete({ lishID: 'cut-3', deleteLISH: true, deleteData: true }));
		} finally {
			held['cut-2']!.go();
			expect(await outcomeOf(storing)).toBe('imported');
			held.restore();
		}
		expect(dataServer.get('cut-2' as never)).not.toBeNull();
		await deleting;
	});

	for (const what of ['deleted with its data', 'losing its data', 'moved'] as const) {
		it(`says nothing of whole data as complete when an item being ${what} is verified meanwhile`, async () => {
			const lish = manifest(`verified-while-${what.replaceAll(' ', '-')}`);
			const place = join(temp, lish.id);
			await mkdir(place);
			await writeFile(join(place, 'a.bin'), PAYLOAD);
			dataServer.add({ ...lish, directory: place, finalDirectory: join(base, lish.id), chunks: lish.files!.flatMap(({ checksums }) => checksums) } as never);
			const held = holdCall(what === 'moved' ? 'prepare' : 'removeFile');
			const ending = outcomeOf(what === 'moved' ? handlers.move({ lishID: lish.id, newDirectory: join(base, 'x'), moveData: true }) : handlers.delete({ lishID: lish.id, deleteLISH: what === 'deleted with its data', deleteData: true }));
			try {
				await held.reached;
				events.length = 0;
				await handlers.verify({ lishID: lish.id });
				// Over, or put off until the work on the data is.
				await until(() => !dataServer.isVerifyPending(lish.id as never) || handlers.list().pendingVerification.includes(lish.id));
				await Bun.sleep(20);
				await transfer.enableDownload({ lishID: lish.id });
				expect(events).not.toContain('transfer.download:complete');
			} finally {
				held.release();
				await ending;
			}
			await until(() => !isBusy(lish.id));
		});
	}

	it('no longer shows a final move as running when it goes on waiting for a batch', async () => {
		const lish = manifest('waits-on');
		const place = join(temp, lish.id);
		await mkdir(place);
		await writeFile(join(place, 'a.bin'), PAYLOAD);
		dataServer.add({ ...lish, directory: place, finalDirectory: join(base, lish.id), chunks: lish.files!.flatMap(({ checksums }) => checksums) } as never);
		const batch = [manifest('waits-on-1'), manifest('waits-on-2')];
		const last = batch[1]!.id;
		const held = holdPrepare(lish.id, last);
		const failing = outcomeOf(handlers.importManifest(lish, join(base, 'other'), { ...share, overwrite: true }));
		await held[lish.id]!.reached;
		const moving = handlers.finalizeDownload(lish.id);
		const storing = handlers.importFromJSON({ json: JSON.stringify(batch), downloadPath: base, overwrite: true, ...download });
		try {
			await held[last]!.reached;
			events.length = 0;
			held[lish.id]!.go(new Error('no such disk'));
			await failing;
			await until(() => events.includes('lishs:move:status'));
			held.restore();
		} finally {
			held[last]!.go();
			await storing;
			held.restore();
		}
		await moving;
	});

	for (const again of [true, false]) {
		it(`is not refused by the unfinished move of another item ${again ? 'that was deleted and added again' : 'whose data were deleted'} since`, async () => {
			const { a, b, source, target } = await sharing(`shared-ended-${again}`);
			const place = dataServer.get(b.id as never)!.directory!;
			// The end of a move waits for every import.
			const slow = Promise.withResolvers<void>();
			const other = manifest('slow-import');
			const prepare = SafeDataset.prototype.prepare;
			const preparing = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof prepare>) {
				if ((args[0] as { id?: string }).id === other.id) await slow.promise;
				return prepare.apply(this, args);
			});
			const { reached, release } = holdMove();
			const moving = outcomeOf(handlers.move({ lishID: a.id, newDirectory: target, moveData: true }));
			let importing: Promise<unknown> | undefined;
			try {
				await reached;
				importing = handlers.importManifest(other, join(base, 'z'), share);
				await Bun.sleep(50);
				const deleting = handlers.delete({ lishID: a.id, deleteLISH: again, deleteData: true });
				await Bun.sleep(50);
				release();
				await deleting;
				await writeFile(join(place, 'common.bin'), PAYLOAD);
				if (again) await handlers.importManifest(a, source, share);
				await until(() => !isBusy(a.id));
				expect(await outcomeOf(handlers.importManifest(b, source, { ...download, overwrite: true }))).toBe('imported');
			} finally {
				release();
				slow.resolve();
				await importing;
				await moving;
				preparing.mockRestore();
			}
		});
	}

	for (const deleteData of [true, false]) {
		it(`is refused while a move that is done but for the old files removes them, also once its item is deleted ${deleteData ? 'with' : 'without'} its data`, async () => {
			const { a, b, source, target } = await sharing(`shared-leaving-${deleteData}`);
			const removal = holdCall('removeFile');
			const moving = outcomeOf(handlers.move({ lishID: a.id, newDirectory: target, moveData: true }));
			// A move that leaves the files another item has removes none, and is in nobody's way.
			const removes = await Promise.race([removal.reached.then(() => true), moving.then(() => false)]);
			const deleting = handlers.delete({ lishID: a.id, deleteLISH: true, deleteData });
			try {
				if (!deleteData) await deleting;
				else await Promise.race([deleting, Bun.sleep(300)]);
				expect(await outcomeOf(handlers.importManifest(b, source, { ...download, overwrite: true }))).toBe(removes ? refused(a.id) : 'imported');
			} finally {
				removal.release();
				await moving;
				await deleting;
			}
		});
	}

	for (const moved of ['itself', 'another with a file of it'] as const) {
		it(`has a move of ${moved} that begins right before the item is stored wait for that`, async () => {
			const { a, b, source, target } = await sharing(`late-${moved === 'itself'}`);
			const lish = moved === 'itself' ? b : a;
			const place = dataServer.get(b.id as never)!.directory!;
			let moving: Promise<unknown> | undefined;
			const prepare = SafeDataset.prototype.prepare;
			const last = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof prepare>) {
				await prepare.apply(this, args);
				// Only the item about to be stored has a directory of its own by then.
				if (moving || (args[0] as { id?: string }).id !== b.id || !('directory' in args[0])) return;
				moving = handlers.move({ lishID: lish.id, newDirectory: target, moveData: true });
				// Time enough for one that does not wait.
				await Promise.race([moving, Bun.sleep(300)]);
			});
			try {
				expect(await outcomeOf(handlers.importManifest(b, source, { ...download, overwrite: true }))).toBe('imported');
			} finally {
				last.mockRestore();
			}
			expect(await moving).toEqual({ success: true });
			const directory = dataServer.get(lish.id as never)!.directory!;
			expect(directory).toBe(join(target, basename(place)));
			for (const { path } of lish.files!) expect(await readFile(join(directory, path))).toEqual(PAYLOAD);
			if (moved !== 'itself') expect(dataServer.get(b.id as never)!.directory).toBe(place);
			await until(() => !isBusy(a.id) && !isBusy(b.id));
		});
	}

	it('is not refused while an item with none of its files is moved out of the same directory', async () => {
		const { a, b, source, target } = await sharing('apart');
		const place = dataServer.get(b.id as never)!.directory!;
		await writeFile(join(place, 'other.bin'), PAYLOAD);
		dataServer.delete(a.id as never);
		dataServer.add({ ...a, files: [{ ...a.files![0]!, path: 'other.bin' }], directory: place, chunks: a.files![0]!.checksums });
		const { reached, release } = holdMove();
		const moving = handlers.move({ lishID: a.id, newDirectory: target, moveData: true });
		await reached;
		try {
			expect((await handlers.importManifest(b, source, { ...download, overwrite: true })).directory).toBe(place);
		} finally {
			release();
			await moving.catch(() => {});
		}
	});

	for (const [differs, common, name] of [
		['folder', 'common.bin', 'common.bin'],
		['file', 'common.bin', 'COMMON.bin'],
		// The first one ends with another form of the letter when it is written small.
		['Greek file', 'ΟΔΟΣ', 'οδοσ'],
	] as const) {
		it(`asks the disk whether another item that is moved has the same files when the name of a ${differs} differs in case`, async () => {
			const { a, b, source, target } = await sharing(`case-${differs}`, common);
			const place = dataServer.get(b.id as never)!.directory!;
			const other = differs === 'folder' ? join(base, 'A', b.name!) : place;
			await mkdir(other, { recursive: true });
			await writeFile(join(other, name), PAYLOAD);
			const [directory, ...names] = differs === 'folder' ? [base, 'a', 'A'] : [place, common, name];
			const ignoresCase = readdirSync(directory!).filter(entry => names.includes(entry)).length === 1;
			dataServer.delete(a.id as never);
			dataServer.add({ ...a, files: [{ ...a.files![0]!, path: name }], directory: other, chunks: a.files![0]!.checksums });
			const { reached, release } = holdMove();
			const moving = handlers.move({ lishID: a.id, newDirectory: target, moveData: true });
			await reached;
			try {
				expect(await outcomeOf(handlers.importManifest(b, source, { ...download, overwrite: true }))).toBe(ignoresCase ? refused(a.id) : 'imported');
			} finally {
				release();
				await moving.catch(() => {});
			}
		});
	}

	for (const moved of ['itself', 'another with a file of it'] as const) {
		for (const last of [false, true]) {
			it(`stores nothing of a batch when ${moved} is moved and the item is ${last ? 'last' : 'first'}`, async () => {
				const { a, b, source, target } = await sharing(`batch-${moved.length}-${last}`);
				const added = manifest(`batch-new-${moved.length}-${last}`);
				const busy = moved === 'itself' ? b.id : a.id;
				const { reached, release } = holdMove();
				const moving = handlers.move({ lishID: busy, newDirectory: target, moveData: true });
				await reached;
				try {
					const json = JSON.stringify(last ? [added, b] : [b, added]);
					expect(await outcomeOf(handlers.importFromJSON({ json, downloadPath: source, overwrite: true, ...download }))).toBe(refused(busy));
					expect(dataServer.get(added.id as never)).toBeNull();
					expect(readdirSync(temp)).toEqual([]);
				} finally {
					release();
					await moving.catch(() => {});
				}
			});
		}
	}

	it('knows the files of another item that is moved also when they were stored under a relative path and the backend runs elsewhere', async () => {
		const { a, b, source, target } = await sharing('relative');
		const place = dataServer.get(b.id as never)!.directory!;
		db.run('UPDATE lishs SET directory = ? WHERE lish_id = ?', [join('a', 'relative'), b.id]);
		expect(dataServer.get(b.id as never)?.directory).toBe(join('a', 'relative'));
		const { reached, release } = holdMove();
		const moving = handlers.move({ lishID: a.id, newDirectory: target, moveData: true });
		await reached;
		try {
			expect(await outcomeOf(handlers.importManifest(b, source, { ...download, overwrite: true }))).toBe(refused(a.id));
			expect(dataServer.getDatasetRoot(b.id as never)).toMatchObject({ component: 'relative' });
			expect(readdirSync(temp)).toEqual([]);
			expect(existsSync(place)).toBe(true);
		} finally {
			release();
			await moving.catch(() => {});
		}
	});

	for (const [what, start, holds] of [
		['a move of the item', ({ b }, target) => handlers.move({ lishID: b.id, newDirectory: target, moveData: true }), ({ b }, target) => dataServer.get(b.id as never)?.directory === join(target, b.name!)],
		['a move of another with a file of it', ({ a }, target) => handlers.move({ lishID: a.id, newDirectory: target, moveData: true }), ({ a }, target) => dataServer.get(a.id as never)?.directory === join(target, a.name!)],
		['the final move of the item', ({ b }) => handlers.finalizeDownloadAdmitted(b.id), () => true],
		['a delete of another with a file of it', ({ a }) => handlers.delete({ lishID: a.id, deleteLISH: true, deleteData: true }), ({ a }) => dataServer.get(a.id as never) === null],
	] as [string, (items: { a: ILISH; b: ILISH }, target: string) => Promise<unknown>, (items: { a: ILISH; b: ILISH }, target: string) => boolean][]) {
		// Windows does not delete a file that the download of the item just stored has open.
		it.skipIf(process.platform === 'win32' && what.startsWith('a delete'))(`stores a whole batch before ${what} that begins meanwhile`, async () => {
			const items = await sharing(`late-${what.replaceAll(' ', '-')}`);
			const added = manifest(`new-${what.replaceAll(' ', '-')}`);
			let acting: Promise<unknown> | undefined;
			const original = dataServer.addDataset.bind(dataServer);
			const store = spyOn(dataServer, 'addDataset').mockImplementationOnce((...args) => {
				store.mockRestore();
				const stored = original(...args);
				acting = start(items, items.target);
				return stored;
			});
			try {
				const json = JSON.stringify([added, items.b]);
				expect(await outcomeOf(handlers.importFromJSON({ json, downloadPath: items.source, overwrite: true, ...download }))).toBe('imported');
				expect(dataServer.get(added.id as never)).not.toBeNull();
				expect(acting).toBeDefined();
			} finally {
				store.mockRestore();
				await acting?.catch(() => {});
			}
			await acting;
			expect(holds(items, items.target)).toBe(true);
			expect(existsSync(join(temp, items.b.name!))).toBe(false);
		});
	}

	it('moves finished data to their place after a batch that failed before it came to them', async () => {
		const lish = manifest('late-failed');
		await mkdir(join(temp, lish.id));
		await writeFile(join(temp, lish.id, 'a.bin'), PAYLOAD);
		dataServer.add({ ...lish, directory: join(temp, lish.id), finalDirectory: join(base, lish.id), chunks: lish.files![0]!.checksums });
		let moving: Promise<unknown> | undefined;
		const store = spyOn(dataServer, 'addDataset').mockImplementationOnce(() => {
			store.mockRestore();
			moving = handlers.finalizeDownloadAdmitted(lish.id);
			throw new Error('disk full');
		});
		try {
			await expect(handlers.importFromJSON({ json: JSON.stringify([manifest('late-failing'), lish]), downloadPath: base, overwrite: true, ...download })).rejects.toThrow('disk full');
		} finally {
			store.mockRestore();
		}
		expect(await moving).toEqual({ success: true });
		expect(await readFile(join(base, lish.id, 'a.bin'))).toEqual(PAYLOAD);
	});

	it('does not take data for lost that are moved to their place while a start of the download looks for them', async () => {
		const lish = manifest('late-looked');
		await mkdir(join(temp, lish.id));
		await writeFile(join(temp, lish.id, 'a.bin'), PAYLOAD);
		dataServer.add({ ...lish, directory: join(temp, lish.id), finalDirectory: join(base, lish.id), chunks: lish.files![0]!.checksums });
		const looking = Promise.withResolvers<void>();
		const moved = Promise.withResolvers<void>();
		const statFile = SafeDataset.prototype.statFile;
		const look = spyOn(SafeDataset.prototype, 'statFile').mockImplementationOnce(async function (this: SafeDataset, path) {
			looking.resolve();
			await moved.promise;
			return statFile.call(this, path);
		});
		try {
			const enabling = transfer.enableDownload({ lishID: lish.id });
			await looking.promise;
			expect(await handlers.finalizeDownloadAdmitted(lish.id)).toEqual({ success: true });
			moved.resolve();
			await enabling;
		} finally {
			moved.resolve();
			look.mockRestore();
		}
		expect(dataServer.get(lish.id as never)?.directory).toBe(join(base, lish.id));
		expect(dataServer.getMissingChunks(lish.id as never)).toEqual([]);
		expect(await readFile(join(base, lish.id, 'a.bin'))).toEqual(PAYLOAD);
	});

	it('moves finished data to their place after a batch of other items when a verification is owed', async () => {
		const lish = manifest('late-owed');
		await mkdir(join(temp, lish.id));
		await writeFile(join(temp, lish.id, 'a.bin'), PAYLOAD);
		dataServer.add({ ...lish, directory: join(temp, lish.id), finalDirectory: join(base, lish.id), chunks: lish.files![0]!.checksums });
		dataServer.setVerifyPending(lish.id as never, true);
		let moving: Promise<unknown> | undefined;
		const original = dataServer.addDataset.bind(dataServer);
		const store = spyOn(dataServer, 'addDataset').mockImplementationOnce((...args) => {
			store.mockRestore();
			moving = handlers.finalizeDownloadAdmitted(lish.id);
			return original(...args);
		});
		try {
			await handlers.importFromJSON({ json: JSON.stringify([manifest('late-owed-1'), manifest('late-owed-2')]), downloadPath: base, overwrite: true, ...download });
		} finally {
			store.mockRestore();
		}
		expect(await moving).toEqual({ success: true });
		expect(await readFile(join(base, lish.id, 'a.bin'))).toEqual(PAYLOAD);
		expect(existsSync(join(temp, lish.id))).toBe(false);
	});

	describe('a download that ends while its data are verified', () => {
		/** Let the download of a new item end behind its verification, which waits for its turn or holds until `go` is resolved. */
		async function endVerified(id: string, isQueued = false): Promise<{ from: number; go: () => void; isMoved: () => boolean }> {
			const lish = manifest(id);
			const other = manifest(`${id}-other`);
			await mkdir(join(temp, id));
			waiting(lish);
			if (isQueued) dataServer.add({ ...other, directory: join(base, other.id) });
			const [ended, running, begun, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const downloading = spyOn(Downloader.prototype, 'download').mockImplementationOnce(() => {
				running.resolve();
				return ended.promise;
			});
			const open = dataServer.openDataset.bind(dataServer);
			const opening = spyOn(dataServer, 'openDataset').mockImplementationOnce(async asked => {
				begun.resolve();
				await go.promise;
				return open(asked);
			});
			const from = events.length;
			try {
				await transfer.enableDownload({ lishID: id });
				await running.promise;
				if (isQueued) await handlers.verify({ lishID: other.id });
				await handlers.verify({ lishID: id });
				await begun.promise;
				await writeFile(join(temp, id, 'a.bin'), PAYLOAD);
				dataServer.markChunkDownloaded(id as never, lish.files![0]!.checksums[0] as never);
				ended.resolve();
				await until(() => events.slice(from).includes('transfer.download:complete'));
				await Bun.sleep(60);
			} finally {
				downloading.mockRestore();
				opening.mockRestore();
			}
			const isMoved = (): boolean => dataServer.get(id as never)?.directory === join(base, id);
			expect(isMoved()).toBe(false);
			return { from, go: go.resolve, isMoved };
		}

		for (const isQueued of [false, true])
			it(`is told of once and moved when the verification ${isQueued ? 'had its turn' : 'is over'}`, async () => {
				const id = `verified-once-${isQueued}`;
				const { from, go, isMoved } = await endVerified(id, isQueued);
				go();
				await until(() => isMoved() && !isBusy(id));
				await Bun.sleep(60);
				const seen = events.slice(from);
				expect(['transfer.download:complete', 'lishs:finalize'].map(event => seen.filter(name => name === event).length)).toEqual([1, 1]);
				expect(dataServer.getMissingChunks(id as never)).toEqual([]);
			});

		for (const [what, options] of [
			['adds the data as they are', share],
			['downloads', download],
		] as const)
			for (const elsewhere of [false, true])
				it(`is not replaced by an import that ${what} ${elsewhere ? 'elsewhere' : 'in the same place'} before it is moved`, async () => {
					const id = `verified-kept-${what === 'downloads'}-${elsewhere}`;
					const { go, isMoved } = await endVerified(id);
					const place = elsewhere ? join(base, 'elsewhere') : base;
					try {
						await expect(handlers.importManifest(manifest(id), place, { ...options, overwrite: true })).rejects.toThrow('A dataset move is already running');
					} finally {
						go();
					}
					await until(() => isMoved() && !isBusy(id));
					expect(await readFile(join(base, id, 'a.bin'))).toEqual(PAYLOAD);
					expect(readdirSync(temp)).toEqual([]);
				});

		it('is told of once and moved when all verifications are stopped before that one had its turn', async () => {
			const id = 'verified-not';
			const { from, go, isMoved } = await endVerified(id, true);
			go();
			await handlers.cancelVerifyAll();
			// Whoever starts the stopped items again must not tell of the end of this one a second time.
			restartDownloadIfEnabled(id);
			await until(() => isMoved() && !isBusy(id));
			await Bun.sleep(60);
			const seen = events.slice(from);
			expect(['transfer.download:complete', 'lishs:finalize'].map(event => seen.filter(name => name === event).length)).toEqual([1, 1]);
			expect(await readFile(join(base, id, 'a.bin'))).toEqual(PAYLOAD);
		});

		it('is downloaded again when its data are deleted meanwhile, also without a chunk to miss', async () => {
			const id = 'verified-deleted';
			const lish: ILISH = { ...manifest(id), files: [{ path: 'empty.bin', size: 0, checksums: [] }] };
			await mkdir(join(temp, id));
			await writeFile(join(temp, id, 'empty.bin'), '');
			waiting(lish);
			const [begun, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const open = dataServer.openDataset.bind(dataServer);
			const opening = spyOn(dataServer, 'openDataset').mockImplementationOnce(async asked => {
				begun.resolve();
				await go.promise;
				return open(asked);
			});
			const from = events.length;
			try {
				await handlers.verify({ lishID: id });
				await begun.promise;
				markDownloadEnabled(id);
				const moving = handlers.finalizeDownloadAdmitted(id);
				await Bun.sleep(60);
				const deleting = handlers.delete({ lishID: id, deleteLISH: false, deleteData: true });
				go.resolve();
				expect(await deleting).toBe(true);
				expect(await moving).toEqual({ success: false });
			} finally {
				go.resolve();
				opening.mockRestore();
			}
			await until(() => existsSync(join(base, id, 'empty.bin')) && !isBusy(id));
			expect(events.slice(from)).not.toContain('lishs:finalize:error');
			expect(dataServer.listSummaries().find(item => item.id === id)?.errorCode).toBeUndefined();
		});

		for (const paused of [false, true])
			for (const end of ['the backend ends', 'the network restarts'] as const)
				it(`is moved when ${end} before the verification does, with the download ${paused ? 'paused' : 'on'}`, async () => {
					const id = `verified-late-${paused}-${end.length}`;
					const { go, isMoved } = await endVerified(id);
					if (paused) transfer.disableDownload({ lishID: id });
					if (end === 'the backend ends') {
						await Promise.all([transfer.pauseAll(), handlers.pauseMutations()]);
						// Longer than the move looks at the verification apart.
						await Bun.sleep(120);
						const stopped = handlers.stopVerifyAll();
						go();
						await stopped;
						await transfer.clearAll();
						start();
						await transfer.restoreAll(dataServer.getDownloadEnabledLishs() as never);
						handlers.resumePendingVerifications();
					} else {
						const closed = Promise.all([transfer.pauseAll(), handlers.pauseForNetworkRestart()]);
						go();
						await closed;
						const snapshot = await transfer.clearAll({ preserveRecovery: true });
						await transfer.restoreAll(dataServer.getDownloadEnabledLishs() as never, snapshot);
						transfer.resumeAll();
						handlers.resumeMutations();
					}
					await until(() => isMoved() && !isBusy(id) && !dataServer.isVerifyPending(id as never));
					expect(dataServer.getMissingChunks(id as never)).toEqual([]);
					expect(await readFile(join(base, id, 'a.bin'))).toEqual(PAYLOAD);
					expect(existsSync(join(temp, id))).toBe(false);
				});
	});

	it('leaves the final move to the download of an item that a batch added again meanwhile', async () => {
		// Without a chunk the item counts as whole before it is verified.
		const lish: ILISH = { ...manifest('late-again'), files: [{ path: 'empty.bin', size: 0, checksums: [] }] };
		await mkdir(join(temp, lish.id));
		await writeFile(join(temp, lish.id, 'empty.bin'), '');
		waiting(lish);
		let moving: Promise<unknown> | undefined;
		const original = dataServer.addDataset.bind(dataServer);
		const store = spyOn(dataServer, 'addDataset').mockImplementationOnce((...args) => {
			store.mockRestore();
			moving = handlers.finalizeDownloadAdmitted(lish.id);
			return original(...args);
		});
		try {
			await handlers.importFromJSON({ json: JSON.stringify([manifest('late-again-1'), lish]), downloadPath: base, overwrite: true, ...download });
		} finally {
			store.mockRestore();
		}
		await moving;
		await until(() => !isBusy(lish.id) && dataServer.get(lish.id as never)?.directory === join(base, lish.id));
		expect(existsSync(join(base, lish.id, 'empty.bin'))).toBe(true);
	});

	for (const [end, batch] of [
		['ends', true],
		['is stopped', true],
		['fails', true],
		['ends', false],
		['is stopped', false],
		['fails', false],
	] as const) {
		it(`moves finished data to their place ${batch ? `after a batch when their verification ${end} only after it` : `only when their verification ${end}`}`, async () => {
			const lish = manifest(`late-verified-${batch}-${end.length}`);
			await mkdir(join(temp, lish.id));
			await writeFile(join(temp, lish.id, 'a.bin'), PAYLOAD);
			dataServer.add({ ...lish, directory: join(temp, lish.id), finalDirectory: join(base, lish.id), chunks: lish.files![0]!.checksums });
			const [begun, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const files = dataServer.getFilesForVerification.bind(dataServer);
			const open = dataServer.openDataset.bind(dataServer);
			// The verification holds here until the batch is over.
			const opening = spyOn(dataServer, 'openDataset').mockImplementation(async id => {
				if (id === lish.id) {
					begun.resolve();
					await go.promise;
					if (end === 'fails') throw new Error('disk failed');
				}
				return open(id);
			});
			let moving: Promise<unknown> | undefined;
			const original = dataServer.addDataset.bind(dataServer);
			const store = spyOn(dataServer, 'addDataset').mockImplementationOnce((...args) => {
				store.mockRestore();
				moving = handlers.finalizeDownloadAdmitted(lish.id);
				return original(...args);
			});
			try {
				await handlers.verify({ lishID: lish.id });
				await begun.promise;
				expect(files(lish.id as never)).toHaveLength(1);
				if (batch) await handlers.importFromJSON({ json: JSON.stringify([manifest(`${lish.id}-1`), manifest(`${lish.id}-2`)]), downloadPath: base, overwrite: true, ...download });
				else moving = handlers.finalizeDownloadAdmitted(lish.id);
				await Promise.race([moving, Bun.sleep(100)]);
				expect(dataServer.get(lish.id as never)?.directory).toBe(join(temp, lish.id));
				if (end === 'is stopped') await handlers.stopVerify({ lishID: lish.id });
				go.resolve();
				expect(await moving).toEqual({ success: true });
			} finally {
				go.resolve();
				store.mockRestore();
				opening.mockRestore();
			}
			if (end === 'ends') expect(dataServer.getMissingChunks(lish.id as never)).toEqual([]);
			expect(await readFile(join(base, lish.id, 'a.bin'))).toEqual(PAYLOAD);
			expect(existsSync(join(temp, lish.id))).toBe(false);
		});
	}

	for (const [what, act, outcome] of [
		['move', id => handlers.move({ lishID: id, newDirectory: join(base, 'chosen'), moveData: true }), 'imported'],
		['move that fails', id => handlers.move({ lishID: id, newDirectory: join(base, 'occupied'), moveData: true }), 'FS_ALREADY_EXISTS'],
		['delete', id => handlers.delete({ lishID: id, deleteLISH: true, deleteData: true }), 'imported'],
		['delete of the data only', id => handlers.delete({ lishID: id, deleteLISH: false, deleteData: true }), 'imported'],
	] as [string, (id: string) => Promise<unknown>, string][]) {
		it(`lets a ${what} go before the final move that waited for the same batch first`, async () => {
			const lish = manifest(`first-${what.replaceAll(' ', '-')}`);
			const { id } = lish;
			await mkdir(join(temp, id));
			await writeFile(join(temp, id, 'a.bin'), PAYLOAD);
			await mkdir(join(base, 'chosen'));
			await mkdir(join(base, 'occupied', id), { recursive: true });
			dataServer.add({ ...lish, directory: join(temp, id), finalDirectory: join(base, id), chunks: lish.files![0]!.checksums });
			const batch = [manifest(`${id}-1`), manifest(`${id}-2`)];
			const prepare = SafeDataset.prototype.prepare;
			let acting: Promise<string> | undefined;
			const slow = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof prepare>) {
				if ((args[0] as { id?: string }).id === batch[1]!.id && !acting) {
					// Resolves with the final move already waiting.
					expect(await transfer.enableDownload({ lishID: id })).toEqual({ success: true });
					expect(dataServer.get(id as never)?.directory).toBe(join(temp, id));
					acting = outcomeOf(act(id));
				}
				return prepare.apply(this, args);
			});
			const logged = spyOn(console, 'error');
			events.length = 0;
			try {
				await handlers.importFromJSON({ json: JSON.stringify(batch), downloadPath: base, overwrite: true, ...download });
				expect((await acting)!.split(':')[0]).toBe(outcome);
				if (what === 'move that fails') await until(() => dataServer.get(id as never)?.finalDirectory === undefined);
				await until(() => !isBusy(id));
				expect(logged.mock.calls.filter(([message]) => String(message).includes('finalizeDownload failed'))).toEqual([]);
			} finally {
				slow.mockRestore();
				logged.mockRestore();
			}
			expect(events).not.toContain('lishs:finalize:error');
			expect(dataServer.listSummaries().find(item => item.id === id)?.errorCode).toBeUndefined();
			const place = { move: join(base, 'chosen', id), 'move that fails': join(base, id), 'delete of the data only': join(temp, id) }[what];
			expect(dataServer.get(id as never)?.directory).toBe(place);
			const whole = what.startsWith('move');
			if (place) expect(dataServer.getMissingChunks(id as never)).toHaveLength(whole ? 0 : 1);
			if (whole) expect(await readFile(join(place!, 'a.bin'))).toEqual(PAYLOAD);
			else expect(existsSync(join(base, id))).toBe(false);
		});
	}

	it('lets a delete and a move go on after a batch that the user was asked about', async () => {
		const asked = [manifest('asked-a'), manifest('asked-b')];
		const other = manifest('asked-other');
		await handlers.importManifest(other, base, share);
		await until(() => !isBusy(other.id));
		const { acceptUnverified: _asked, ...ask } = download;
		const question = await handlers.importFromJSON({ json: JSON.stringify(asked), downloadPath: base, overwrite: true, ...ask }).catch(error => error);
		const { token } = JSON.parse(question.detail);
		await handlers.answerUnverified({ token, accept: true });
		for (const { id } of asked) expect(dataServer.get(id as never)).not.toBeNull();
		const target = join(base, 'elsewhere');
		await mkdir(target);
		const late = Bun.sleep(3000).then(() => 'still waiting');
		expect(await Promise.race([handlers.move({ lishID: other.id, newDirectory: target, moveData: false }), late])).toEqual({ success: true });
		expect(await Promise.race([handlers.delete({ lishID: other.id, deleteLISH: true, deleteData: false }), late])).toBe(true);
	});

	for (const [what, act] of [
		['delete', id => handlers.delete({ lishID: id, deleteLISH: true, deleteData: true })],
		['delete of the data only', id => handlers.delete({ lishID: id, deleteLISH: false, deleteData: true })],
		['move', id => handlers.move({ lishID: id, newDirectory: join(base, 'target'), moveData: true })],
	] as [string, (id: string) => Promise<unknown>][]) {
		for (const again of [true, false]) {
			it(`${again ? 'refuses' : 'carries out'} a ${what} that waited for a batch when its item was ${again ? '' : 'not '}added again from another place meanwhile`, async () => {
				const id = `waited-${what.replaceAll(' ', '-')}-${again}`;
				const item = manifest(id);
				const [old, fresh] = [join(base, 'old'), join(base, 'new')];
				for (const dir of [join(old, id), join(fresh, id)]) {
					await mkdir(dir, { recursive: true });
					await writeFile(join(dir, 'a.bin'), PAYLOAD);
				}
				await handlers.importManifest(item, old, share);
				await until(() => !isBusy(id));
				const batch = [manifest(`${id}-1`), manifest(`${id}-2`)];
				const prepare = SafeDataset.prototype.prepare;
				let acting: Promise<string> | undefined;
				const slow = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof prepare>) {
					if ((args[0] as { id?: string }).id === batch[1]!.id && !acting) {
						const adding = again ? handlers.importManifest(item, fresh, { ...share, overwrite: true }) : undefined;
						acting = outcomeOf(act(id));
						await adding;
					}
					return prepare.apply(this, args);
				});
				try {
					await handlers.importFromJSON({ json: JSON.stringify(batch), downloadPath: base, overwrite: true, ...download });
				} finally {
					slow.mockRestore();
				}
				expect(await acting).toBe(again ? `LISH_ALREADY_EXISTS: Added again meanwhile, with other data or in another place: ${id}` : 'imported');
				expect(existsSync(join(fresh, id, 'a.bin'))).toBe(true);
				expect(existsSync(join(old, id, 'a.bin'))).toBe(again);
				if (again) expect(dataServer.get(id as never)?.directory).toBe(join(fresh, id));
			});
		}
	}

	for (const [what, change] of [
		['its manifest arrived', (id, dir) => dataServer.add({ ...manifest(id), directory: dir })],
		['it was moved', (id, dir) => dataServer.relocateDataset(id as never, { kind: 'explicit', path: dir })],
	] as [string, (id: string, dir: string) => void][]) {
		it(`carries out a delete that waited for a batch when ${what} meanwhile`, async () => {
			const id = `waited-${what.replaceAll(' ', '-')}`;
			const [old, now] = [join(base, 'old', id), join(base, 'now', id)];
			for (const dir of [old, now]) {
				await mkdir(dir, { recursive: true });
				await writeFile(join(dir, 'a.bin'), PAYLOAD);
			}
			const arrives = what === 'its manifest arrived';
			dataServer.add({ ...(arrives ? { ...manifest(id), files: [] } : manifest(id)), directory: old });
			const batch = [manifest(`${id}-1`), manifest(`${id}-2`)];
			const prepare = SafeDataset.prototype.prepare;
			let deleting: Promise<string> | undefined;
			const slow = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof prepare>) {
				if ((args[0] as { id?: string }).id === batch[1]!.id && !deleting) {
					deleting = outcomeOf(handlers.delete({ lishID: id, deleteLISH: true, deleteData: true }));
					change(id, arrives ? old : now);
				}
				return prepare.apply(this, args);
			});
			try {
				await handlers.importFromJSON({ json: JSON.stringify(batch), downloadPath: base, overwrite: true, ...download });
			} finally {
				slow.mockRestore();
			}
			expect(await deleting).toBe('imported');
			expect(dataServer.get(id as never)).toBeNull();
			expect(existsSync(join(arrives ? old : now, 'a.bin'))).toBe(false);
		});
	}

	for (const deleteLISH of [true, false]) {
		for (const moves of [true, false]) {
			it(`${moves ? 'refuses' : 'carries out'} a delete ${deleteLISH ? '' : 'of the data only '}asked for while an import looks at the data, which it ${moves ? 'then downloads elsewhere' : 'goes on in'}`, async () => {
				const item = manifest(`look-${deleteLISH}-${moves}`);
				const place = join(base, item.id);
				await mkdir(place);
				await writeFile(join(place, 'a.bin'), moves ? PAYLOAD.subarray(1) : PAYLOAD);
				await handlers.importManifest(item, base, share);
				await until(() => !isBusy(item.id));
				let deleting: Promise<string> | undefined;
				const statFile = SafeDataset.prototype.statFile;
				const look = spyOn(SafeDataset.prototype, 'statFile').mockImplementation(async function (this: SafeDataset, path) {
					deleting ??= outcomeOf(handlers.delete({ lishID: item.id, deleteLISH, deleteData: true }));
					return statFile.call(this, path);
				});
				try {
					expect(await outcomeOf(handlers.importManifest(item, base, { ...download, overwrite: true }))).toBe('imported');
				} finally {
					look.mockRestore();
				}
				expect(await deleting).toBe(moves ? `LISH_ALREADY_EXISTS: Added again meanwhile, with other data or in another place: ${item.id}` : 'imported');
				await until(() => !isBusy(item.id));
				// What was deleted for a download that is on is there again at once, empty.
				if (moves) expect(await readFile(join(place, 'a.bin'))).toEqual(PAYLOAD.subarray(1));
				else if (deleteLISH) expect(existsSync(join(place, 'a.bin'))).toBe(false);
				else expect(dataServer.getMissingChunks(item.id as never).length).toBeGreaterThan(0);
				if (moves) expect(dataServer.get(item.id as never)?.directory).toBe(join(temp, item.id));
				else if (deleteLISH) expect(dataServer.get(item.id as never)).toBeNull();
			});
		}
	}

	it('reads the manifest of an item once to delete it', async () => {
		const item = manifest('read-once');
		await handlers.importManifest(item, base, share);
		await until(() => !isBusy(item.id));
		const read = spyOn(dataServer, 'get');
		try {
			expect(await handlers.delete({ lishID: item.id, deleteLISH: true, deleteData: false })).toBe(true);
			expect(read).toHaveBeenCalledTimes(1);
		} finally {
			read.mockRestore();
		}
	});

	for (const moment of ['has ended', 'still runs'] as const) {
		it(`reports a download as on that was turned off and on before its final move, which ${moment} when the disk has answered`, async () => {
			const item: ILISH = { ...manifest(`toggled-${moment.replaceAll(' ', '-')}`), directories: [{ path: 'folder' }] };
			const { id } = item;
			const [from, to] = [join(temp, id), join(base, id)];
			await mkdir(join(from, 'folder'), { recursive: true });
			await writeFile(join(from, 'a.bin'), PAYLOAD);
			dataServer.add({ ...item, directory: from, finalDirectory: to, chunks: item.files![0]!.checksums });
			const batch = [manifest(`${id}-1`), manifest(`${id}-2`)];
			const prepare = SafeDataset.prototype.prepare;
			let look: ReturnType<typeof holdLook> | undefined;
			let again: Promise<{ success: boolean }> | undefined;
			const slow = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof prepare>) {
				if ((args[0] as { id?: string }).id === batch[1]!.id && !look) {
					// The final move this one begins waits for the batch.
					expect(await transfer.enableDownload({ lishID: id })).toEqual({ success: true });
					transfer.disableDownload({ lishID: id });
					events.length = 0;
					look = holdLook();
					again = transfer.enableDownload({ lishID: id });
					await look.reached;
				}
				return prepare.apply(this, args);
			});
			const move = moment === 'still runs' ? holdMove() : undefined;
			try {
				await handlers.importFromJSON({ json: JSON.stringify(batch), downloadPath: base, overwrite: true, ...download });
				if (move) await move.reached;
				else await until(() => dataServer.get(id as never)?.directory === to && !isBusy(id));
				const before = events.length;
				look!.release();
				expect(await again).toEqual({ success: true });
				expect(events.slice(before)).toContain('transfer.download:enabled');
			} finally {
				look?.release();
				move?.release();
				slow.mockRestore();
			}
			await until(() => dataServer.get(id as never)?.directory === to && !isBusy(id));
			expect(await readFile(join(to, 'a.bin'))).toEqual(PAYLOAD);
			expect(events).not.toContain('lishs:finalize:error');
		});
	}

	for (const waitsFor of ['a batch of others', 'an import of the same item'] as const)
		it(`tells of the end of a download once when that is turned off and on while its final move waits for ${waitsFor}`, async () => {
			const lish = manifest(`told-once-${waitsFor.length}`);
			const { id } = lish;
			await mkdir(join(temp, id));
			await writeFile(join(temp, id, 'a.bin'), PAYLOAD);
			dataServer.add({ ...lish, directory: join(temp, id), finalDirectory: join(base, id), chunks: lish.files![0]!.checksums });
			const batch = [manifest(`${id}-1`), manifest(`${id}-2`)];
			const [reached, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const last = waitsFor === 'a batch of others' ? batch[1]!.id : id;
			const { prepare } = SafeDataset.prototype;
			let isHeld = false;
			const preparing = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof prepare>) {
				if (!isHeld && (args[0] as { id?: string }).id === last) {
					isHeld = true;
					reached.resolve();
					await gate.promise;
				}
				return prepare.apply(this, args);
			});
			const from = events.length;
			const again = { ...download, overwrite: true };
			const storing = outcomeOf(last === id ? handlers.importManifest(lish, join(base, 'elsewhere'), again) : handlers.importFromJSON({ json: JSON.stringify(batch), downloadPath: base, ...again }));
			try {
				await reached.promise;
				for (let i = 0; i < 2; i++) {
					expect(await transfer.enableDownload({ lishID: id })).toEqual({ success: true });
					transfer.disableDownload({ lishID: id });
				}
				const before = events.length;
				expect(await transfer.enableDownload({ lishID: id })).toEqual({ success: true });
				expect(events.slice(before)).toContain('transfer.download:enabled');
			} finally {
				// What is stored goes on once the import has failed.
				gate.reject(new Error('no space'));
				await storing;
				preparing.mockRestore();
			}
			await until(() => dataServer.get(id as never)?.directory === join(base, id) && !isBusy(id));
			await Bun.sleep(60);
			const seen = events.slice(from);
			expect(['transfer.download:complete', 'lishs:finalize', 'lishs:finalize:error'].map(event => seen.filter(name => name === event).length)).toEqual([1, 1, 0]);
			expect(await readFile(join(base, id, 'a.bin'))).toEqual(PAYLOAD);
		});

	it('does not report or move data that were added again to another place while the disk was asked about them', async () => {
		const item: ILISH = { ...manifest('replaced'), directories: [{ path: 'folder' }] };
		await mkdir(join(temp, item.id, 'folder'), { recursive: true });
		await writeFile(join(temp, item.id, 'a.bin'), PAYLOAD);
		dataServer.add({ ...item, directory: join(temp, item.id), finalDirectory: join(base, item.id), chunks: item.files![0]!.checksums });
		const look = holdLook();
		joined = false;
		try {
			const enabling = transfer.enableDownload({ lishID: item.id });
			await look.reached;
			const adding = handlers.importManifest(item, join(base, 'other'), { ...download, overwrite: true });
			await until(() => dataServer.get(item.id as never)?.finalDirectory === join(base, 'other', item.id));
			events.length = 0;
			look.release();
			expect(await enabling).toEqual({ success: false });
			await adding;
			await until(() => !isBusy(item.id));
		} finally {
			look.release();
			joined = true;
		}
		expect(events.filter(event => event === 'transfer.download:complete' || event.startsWith('lishs:finalize'))).toEqual([]);
		expect(dataServer.listSummaries().find(({ id }) => id === item.id)?.errorCode).toBeUndefined();
	});

	for (const [what, method, act] of [
		['deleted', 'removeFile', id => handlers.delete({ lishID: id, deleteLISH: false, deleteData: true })],
		['deleted with the item', 'removeFile', id => handlers.delete({ lishID: id, deleteLISH: true, deleteData: true })],
		['verified', 'openFile', id => handlers.verify({ lishID: id })],
	] as [string, 'openFile' | 'removeFile', (id: string) => Promise<unknown>][]) {
		it(`does not report or move data that began to be ${what} while the disk was asked about them`, async () => {
			const item: ILISH = { ...manifest(`busy-${what.replaceAll(' ', '-')}`), directories: [{ path: 'folder' }] };
			await mkdir(join(temp, item.id, 'folder'), { recursive: true });
			await writeFile(join(temp, item.id, 'a.bin'), PAYLOAD);
			dataServer.add({ ...item, directory: join(temp, item.id), finalDirectory: join(base, item.id), chunks: item.files![0]!.checksums });
			const [look, work] = [holdLook(), holdCall(method)];
			let acting: Promise<unknown> | undefined;
			try {
				const enabling = transfer.enableDownload({ lishID: item.id });
				await look.reached;
				events.length = 0;
				acting = act(item.id);
				await work.reached;
				look.release();
				await enabling;
				expect(events.filter(event => event === 'transfer.download:complete' || event.startsWith('lishs:finalize'))).toEqual([]);
				if (what === 'deleted with the item') expect(events).not.toContain('transfer.download:enabled');
			} finally {
				look.release();
				work.release();
				await acting;
			}
			if (what === 'deleted with the item') return expect(dataServer.get(item.id as never)).toBeNull();
			// The end of the verification turns the download on: whole data go to their place, deleted ones are downloaded.
			await until(() => events.includes('transfer.download:enabled') && !isBusy(item.id));
			expect(events).not.toContain('lishs:finalize:error');
			if (what === 'verified') {
				await until(() => dataServer.get(item.id as never)?.directory === join(base, item.id));
				expect(await readFile(join(base, item.id, 'a.bin'))).toEqual(PAYLOAD);
			} else expect(dataServer.get(item.id as never)?.directory).toBe(join(temp, item.id));
		});
	}

	for (const [what, isFree, toDestination] of [
		['another place while the destination is free', true, false],
		['another place while the destination is occupied', false, false],
		['the destination itself', true, true],
	] as [string, boolean, boolean][]) {
		it(`leaves data whose final move failed where the user moved them: ${what}`, async () => {
			const item = manifest(`own-move-${isFree}-${toDestination}`);
			await mkdir(join(temp, item.id));
			await writeFile(join(temp, item.id, 'a.bin'), PAYLOAD);
			await mkdir(join(base, item.id));
			dataServer.add({ ...item, directory: join(temp, item.id), finalDirectory: join(base, item.id), chunks: item.files![0]!.checksums });
			events.length = 0;
			await transfer.enableDownload({ lishID: item.id });
			await until(() => events.includes('lishs:finalize:error') && !isBusy(item.id));
			if (isFree) await rm(join(base, item.id), { recursive: true });
			const target = toDestination ? base : join(base, 'chosen');
			await mkdir(target, { recursive: true });
			events.length = 0;
			expect(await handlers.move({ lishID: item.id, newDirectory: target, moveData: true })).toEqual({ success: true });
			await until(() => events.includes('transfer.download:enabled') && !isBusy(item.id));
			expect(events.filter(event => event.startsWith('lishs:finalize'))).toEqual([]);
			expect(dataServer.get(item.id as never)?.directory).toBe(join(target, item.id));
			expect(await readFile(join(target, item.id, 'a.bin'))).toEqual(PAYLOAD);
			expect(dataServer.listSummaries().find(({ id }) => id === item.id)?.errorCode).toBeUndefined();
		});
	}

	for (const moveData of [true, false]) {
		it(`ends an unfinished download where the user ${moveData ? 'moved it' : 'pointed it to'}`, async () => {
			const item = manifest(`own-unfinished-${moveData}`);
			item.files = ['a.bin', 'b.bin'].map(path => ({ ...item.files![0]!, path }));
			await mkdir(join(temp, item.id));
			await writeFile(join(temp, item.id, 'a.bin'), PAYLOAD);
			// Allocated in full, not downloaded yet.
			await writeFile(join(temp, item.id, 'b.bin'), Buffer.alloc(PAYLOAD.length));
			waiting(item);
			const chosen = join(base, 'chosen');
			await mkdir(chosen);
			joined = false;
			try {
				expect(await handlers.move({ lishID: item.id, newDirectory: chosen, moveData })).toEqual({ success: true });
				await until(() => !isBusy(item.id));
				for (const { path } of item.files) await writeFile(join(chosen, item.id, path), PAYLOAD);
				await handlers.verify({ lishID: item.id });
				await until(() => !isBusy(item.id));
				expect(dataServer.getMissingChunks(item.id as never)).toEqual([]);
				events.length = 0;
				expect(await transfer.enableDownload({ lishID: item.id })).toEqual({ success: true });
				await until(() => !isBusy(item.id));
			} finally {
				joined = true;
			}
			expect(events.filter(event => event.startsWith('lishs:finalize'))).toEqual([]);
			expect(dataServer.get(item.id as never)?.directory).toBe(join(chosen, item.id));
			for (const { path } of item.files) expect(await readFile(join(chosen, item.id, path))).toEqual(PAYLOAD);
			expect(existsSync(join(base, item.id))).toBe(false);
		});
	}

	it('moves the first item of a batch to its place when its data are whole before the next one is stored', async () => {
		const [first, second] = [manifest('whole-first'), manifest('whole-second')];
		await mkdir(join(temp, first.id));
		await writeFile(join(temp, first.id, 'a.bin'), PAYLOAD);
		waiting(first);
		const prepare = SafeDataset.prototype.prepare;
		const slow = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof prepare>) {
			if ((args[0] as { id?: string }).id === second.id) {
				await until(() => dataServer.isComplete(first.id as never) && !dataServer.isVerifyPending(first.id as never));
				// The end of the verification starts the final move, which finds the batch still being stored.
				await Bun.sleep(100);
			}
			return prepare.apply(this, args);
		});
		try {
			await handlers.importFromJSON({ json: JSON.stringify([first, second]), downloadPath: base, overwrite: true, ...download });
		} finally {
			slow.mockRestore();
		}
		await until(() => dataServer.get(first.id as never)?.finalDirectory === undefined);
		expect(await readFile(join(base, first.id, 'a.bin'))).toEqual(PAYLOAD);
	});

	it('downloads into the temporary directory when the destination is another one', async () => {
		await handlers.importManifest(manifest('elsewhere'), base, share);
		const other = join(base, 'other');
		const again = await handlers.importManifest(manifest('elsewhere'), other, { ...download, overwrite: true });
		expect(again.directory).toBe(join(temp, 'elsewhere'));
		expect(dataServer.get('elsewhere' as never)?.finalDirectory).toBe(join(other, 'elsewhere'));
	});
});
