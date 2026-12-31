import { afterEach, describe, it, expect, beforeEach, jest, spyOn } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { openDatabase } from '../../../src/db/database.ts';
import { initTransferHandlers, initDownloadState, getNetworkSuspendedLishs, restartDownloadIfEnabled, setNetworkSuspendedRef } from '../../../src/api/transfer.ts';
import { clearBusy, isBusy, setBusy } from '../../../src/api/busy.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { type Networks } from '../../../src/lishnet/lishnets.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { SafeDataset } from '../../../src/lish/safe-dataset-files.ts';
import { Downloader } from '../../../src/protocol/downloader.ts';
import { FileAllocator } from '../../../src/protocol/file-allocator.ts';
import { type Settings } from '../../../src/settings.ts';
import { CodedError, ErrorCodes } from '@shared';

/**
 * Two enable attempts for the same LISH must resolve to the SAME outcome.
 *
 * The second caller used to get a synthetic `{ success: true }` while the first
 * attempt was still running. onNetworkJoined reads success as "the download was
 * resumed" and drops the suspension claim, so the real attempt could then fail with
 * nothing left to resume it on the next join.
 */

const LISH_ID = 'lish-concurrent';
/** A directory that cannot exist, so the pre-flight access() check fails deterministically. */
const MISSING_DIR = join(tmpdir(), 'libershare-test-missing', 'nope-does-not-exist');

function makeDataServer(): DataServer {
	return {
		clearError: (): void => {},
		isVerifyPending: () => false,
		getDataPath: (): string => MISSING_DIR,
		setError: (): void => {},
		get: (): any => ({ directory: MISSING_DIR, files: [{ path: 'a.bin', size: 1 }] }),
		getMissingChunks: (): string[] => ['chunk-0'],
		getAllChunkCount: (): number => 4,
		resetVerification: (): void => {},
		getDownloadEnabledLishs: () => new Set([LISH_ID]),
	} as unknown as DataServer;
}

/** What `clearAll` asks for, which ends the downloads of a test: the next test has the same LISH, and Windows removes no folder with an open file. */
const getNetwork = (): any => ({ pauseLISHProtocolHandlersAndDrain: async () => {} });

function makeNetworks(): Networks {
	return {
		getNetwork,
		getRunningNetwork: (): any => ({}),
		getEnabled: (): any[] => [{ networkID: 'net-a' }],
		isJoined: (): boolean => true,
		set onNetworkLeft(_cb: unknown) {},
		set onNetworkJoined(_cb: unknown) {},
	} as unknown as Networks;
}

/** Recovery off, so a failing attempt schedules no retry timer inside the test. */
const settings = { get: (): boolean => false } as unknown as Settings;

describe('enableDownload — concurrent attempts', () => {
	beforeEach(() => {
		initDownloadState(new Set<string>(), () => {});
	});
	// The list of LISHs would go on asking the closed database of a test before.
	afterEach(() => setNetworkSuspendedRef(new Map()));

	it('gives the second caller the first attempt real result', async () => {
		const handlers = initTransferHandlers(makeNetworks(), makeDataServer(), tmpdir(), () => {}, undefined, settings);

		const [first, second] = await Promise.all([handlers.enableDownload({ lishID: LISH_ID }), handlers.enableDownload({ lishID: LISH_ID })]);

		// The download directory does not exist, so the attempt fails — and both
		// callers must see that, not a placeholder success.
		expect(first).toEqual({ success: false });
		expect(second).toEqual({ success: false });
	});

	it('lets a later attempt run once the in-flight one has settled', async () => {
		const handlers = initTransferHandlers(makeNetworks(), makeDataServer(), tmpdir(), () => {}, undefined, settings);

		await handlers.enableDownload({ lishID: LISH_ID });
		const again = await handlers.enableDownload({ lishID: LISH_ID });

		expect(again).toEqual({ success: false });
	});

	it('waits for its network only until that is joined, whether or not the start then succeeds', async () => {
		let joined = false;
		let announced = false;
		let onJoined = (_networkID: string): void => {};
		const networks = {
			getRunningNetwork: (): any => ({}),
			getEnabled: (): any[] => [{ networkID: 'net-a' }],
			isJoined: (): boolean => joined,
			isJoinAnnounced: (): boolean => announced,
			set onNetworkLeft(_cb: unknown) {},
			set onNetworkJoined(cb: typeof onJoined) {
				onJoined = cb;
			},
		} as unknown as Networks;
		const handlers = initTransferHandlers(networks, makeDataServer(), tmpdir(), () => {}, undefined, settings);
		await handlers.enableDownload({ lishID: LISH_ID });
		expect(getNetworkSuspendedLishs()).toEqual([LISH_ID]);
		joined = true;
		// Its peers are still being called.
		expect(getNetworkSuspendedLishs()).toEqual([LISH_ID]);
		announced = true;
		onJoined('net-a');
		expect(getNetworkSuspendedLishs()).toEqual([LISH_ID]);
		expect(await handlers.enableDownload({ lishID: LISH_ID })).toEqual({ success: false });
		expect(getNetworkSuspendedLishs()).toEqual([]);
	});

	it('goes on after a verification during which its network was joined', async () => {
		let joined = false;
		let onJoined = (_networkID: string): void => {};
		const networks = {
			getRunningNetwork: (): any => ({}),
			getEnabled: (): any[] => [{ networkID: 'net-a' }],
			isJoined: (): boolean => joined,
			isJoinAnnounced: (): boolean => joined,
			set onNetworkLeft(_cb: unknown) {},
			set onNetworkJoined(cb: typeof onJoined) {
				onJoined = cb;
			},
		} as unknown as Networks;
		const looked: string[] = [];
		const dataServer = Object.assign(makeDataServer(), {
			getDownloadEnabledLishs: (): Set<string> => new Set([LISH_ID]),
			getMissingChunks: (lishID: string): string[] => {
				looked.push(lishID);
				return ['chunk-0'];
			},
		});
		const handlers = initTransferHandlers(networks, dataServer, tmpdir(), () => {}, undefined, settings);
		await handlers.enableDownload({ lishID: LISH_ID });
		setBusy(LISH_ID, 'verifying');
		try {
			joined = true;
			onJoined('net-a');
			await Bun.sleep(0);
			expect(getNetworkSuspendedLishs()).toEqual([LISH_ID]);
		} finally {
			clearBusy(LISH_ID);
		}
		looked.length = 0;
		restartDownloadIfEnabled(LISH_ID);
		await Bun.sleep(0);
		expect(looked).toContain(LISH_ID);
	});

	it('waits for its network from the start of the backend, before the downloads that were on are started again', async () => {
		let announced = false;
		const networks = {
			getRunningNetwork: (): any => ({}),
			getEnabled: (): any[] => [{ networkID: 'net-a' }],
			isJoined: (): boolean => announced,
			isJoinAnnounced: (): boolean => announced,
			set onNetworkLeft(_cb: unknown) {},
			set onNetworkJoined(_cb: unknown) {},
		} as unknown as Networks;
		const COMPLETE = 'lish-complete';
		const CHECKED = 'lish-checked';
		const dataServer = Object.assign(makeDataServer(), { getMissingChunks: (lishID: string): string[] => (lishID === COMPLETE ? [] : ['chunk-0']), listSummaries: () => [] });
		initDownloadState(new Set([LISH_ID, COMPLETE, CHECKED]), () => {});
		setBusy(CHECKED, 'verifying');
		jest.useFakeTimers();
		try {
			initTransferHandlers(networks, dataServer, tmpdir(), () => {}, undefined, settings);
			const { list } = initLISHsHandlers(
				dataServer,
				() => {},
				() => {},
				settings
			);
			const shown = (): string[][] => [list().downloadEnabled, list().waitingForNetwork];
			expect(shown()).toEqual([[COMPLETE, CHECKED], [LISH_ID]]);
			announced = true;
			expect(shown()).toEqual([[LISH_ID, COMPLETE, CHECKED], []]);
			announced = false;
			jest.advanceTimersByTime(3000);
			jest.useRealTimers();
			await Bun.sleep(20);
			// The whole one is off now, as its data are not there.
			expect(shown()).toEqual([[CHECKED], [LISH_ID]]);
		} finally {
			jest.useRealTimers();
			clearBusy(CHECKED);
		}
	});

	for (const whole of [true, false]) {
		it(`waits for ${whole ? 'no' : 'its'} network after a verification that found its data ${whole ? 'whole' : 'damaged'}`, async () => {
			const dir = await mkdtemp(join(tmpdir(), 'waiting-verified-'));
			const db = openDatabase(dir);
			const dataServer = new DataServer(db);
			const lishs = initLISHsHandlers(
				dataServer,
				() => {},
				() => {},
				settings
			);
			const networks = Object.assign(makeNetworks(), { getEnabled: () => [], isJoined: () => false, isJoinAnnounced: () => false });
			const handlers = initTransferHandlers(networks, dataServer, dir, () => {}, undefined, settings);
			try {
				await writeFile(join(dir, 'a.bin'), whole ? 'safe' : 'evil');
				dataServer.add({ id: LISH_ID, created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', directory: dir, files: [{ path: 'a.bin', size: 4, checksums: [new Bun.CryptoHasher('sha256').update('safe').digest('hex')] }] });
				dataServer.setDatasetRoot(LISH_ID, { kind: 'explicit', path: dir });
				initDownloadState(new Set(), (lishID, on) => dataServer.setDownloadEnabled(lishID, on));
				const shown = (): string[][] => [lishs.list().downloadEnabled, lishs.list().waitingForNetwork];
				expect(await handlers.enableDownload({ lishID: LISH_ID })).toEqual({ success: false });
				expect(shown()).toEqual([[], [LISH_ID]]);

				await lishs.verify({ lishID: LISH_ID });
				const settled = (): boolean => !lishs.list().verifying && (!whole || shown()[1]!.length === 0);
				for (let i = 0; i < 200 && !settled(); i++) await Bun.sleep(10);
				await Bun.sleep(20);
				expect(dataServer.getMissingChunks(LISH_ID)).toHaveLength(whole ? 0 : 1);
				expect(shown()).toEqual(whole ? [[LISH_ID], []] : [[], [LISH_ID]]);
			} finally {
				await lishs.stopVerifyAll();
				await handlers.clearAll();
				initDownloadState(new Set(), () => {});
				db.close();
				await rm(dir, { recursive: true, force: true });
			}
		});
	}

	it('ends a download that lost its network once a verification finds its data whole', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'left-verified-'));
		const place = join(dir, 'temp');
		const db = openDatabase(dir);
		const dataServer = new DataServer(db);
		const lishs = initLISHsHandlers(
			dataServer,
			() => {},
			() => {},
			settings
		);
		let isJoined = true;
		let onLeft = (_networkID: string): void => {};
		const networks = {
			getNetwork,
			getRunningNetwork: () => ({ onPeerDisconnect: () => () => {}, broadcast: async () => {}, getTopicPeers: () => [], isRunning: () => true }),
			getEnabled: () => [{ networkID: 'net-a' }],
			isJoined: () => isJoined,
			isJoinAnnounced: () => isJoined,
			set onNetworkLeft(cb: typeof onLeft) {
				onLeft = cb;
			},
			set onNetworkJoined(_cb: unknown) {},
		} as unknown as Networks;
		const handlers = initTransferHandlers(networks, dataServer, dir, () => {}, undefined, settings, undefined, lishs.finalizeDownloadAdmitted);
		try {
			await Bun.write(join(place, 'a.bin'), 'evil');
			dataServer.add({ id: LISH_ID, created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', directory: place, finalDirectory: join(dir, 'final'), files: [{ path: 'a.bin', size: 4, checksums: [new Bun.CryptoHasher('sha256').update('safe').digest('hex')] }] });
			initDownloadState(new Set(), (lishID, on) => dataServer.setDownloadEnabled(lishID, on));
			expect(await handlers.enableDownload({ lishID: LISH_ID })).toEqual({ success: true });
			isJoined = false;
			onLeft('net-a');
			expect(lishs.list().waitingForNetwork).toEqual([LISH_ID]);

			await writeFile(join(place, 'a.bin'), 'safe');
			await lishs.verify({ lishID: LISH_ID });
			for (let i = 0; i < 300 && dataServer.get(LISH_ID)?.finalDirectory; i++) await Bun.sleep(10);
			expect(dataServer.get(LISH_ID)).toMatchObject({ directory: join(dir, 'final') });
			expect(lishs.list()).toMatchObject({ downloadEnabled: [LISH_ID], waitingForNetwork: [] });
		} finally {
			await lishs.stopVerifyAll();
			await handlers.clearAll();
			initDownloadState(new Set(), () => {});
			db.close();
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('waits for no network once the disk has ended the download that lost it, until it is turned on again', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'left-failed-'));
		const db = openDatabase(dir);
		const dataServer = new DataServer(db);
		const lishs = initLISHsHandlers(
			dataServer,
			() => {},
			() => {},
			settings
		);
		let isJoined = true;
		let onLeft = (_networkID: string): void => {};
		const networks = {
			getNetwork,
			getRunningNetwork: () => ({ onPeerDisconnect: () => () => {}, broadcast: async () => {}, getTopicPeers: () => [], isRunning: () => true }),
			getEnabled: () => (isJoined ? [{ networkID: 'net-a' }] : []),
			isJoined: () => isJoined,
			isJoinAnnounced: () => isJoined,
			set onNetworkLeft(cb: typeof onLeft) {
				onLeft = cb;
			},
			set onNetworkJoined(_cb: unknown) {},
		} as unknown as Networks;
		const handlers = initTransferHandlers(networks, dataServer, dir, () => {}, undefined, settings);
		const { promise, reject } = Promise.withResolvers<void>();
		const running = spyOn(Downloader.prototype, 'download').mockImplementation(() => promise);
		try {
			dataServer.add({ id: LISH_ID, created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', directory: dir, files: [{ path: 'a.bin', size: 4, checksums: [new Bun.CryptoHasher('sha256').update('safe').digest('hex')] }] });
			initDownloadState(new Set(), (lishID, on) => dataServer.setDownloadEnabled(lishID, on));
			expect(await handlers.enableDownload({ lishID: LISH_ID })).toEqual({ success: true });
			isJoined = false;
			onLeft('net-a');
			expect(lishs.list().waitingForNetwork).toEqual([LISH_ID]);

			reject(new CodedError(ErrorCodes.DIRECTORY_ACCESS_DENIED, dir));
			await Bun.sleep(20);
			expect(lishs.list()).toMatchObject({ downloadEnabled: [], waitingForNetwork: [], items: [{ errorCode: ErrorCodes.DIRECTORY_ACCESS_DENIED }] });

			expect(await handlers.enableDownload({ lishID: LISH_ID })).toEqual({ success: false, waitsForNetwork: true });
			expect(lishs.list().waitingForNetwork).toEqual([LISH_ID]);
		} finally {
			running.mockRestore();
			await handlers.clearAll();
			initDownloadState(new Set(), () => {});
			db.close();
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('counts as on also once its verification has failed', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'left-unverified-'));
		const db = openDatabase(dir);
		const dataServer = new DataServer(db);
		const lishs = initLISHsHandlers(
			dataServer,
			() => {},
			() => {},
			settings
		);
		const networks = { getNetwork, getEnabled: () => [], isJoined: () => false, isJoinAnnounced: () => false, set onNetworkLeft(_cb: unknown) {}, set onNetworkJoined(_cb: unknown) {} } as unknown as Networks;
		const handlers = initTransferHandlers(networks, dataServer, dir, () => {}, undefined, settings);
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async () => {
			await gate;
			throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
		});
		try {
			await writeFile(join(dir, 'a.bin'), 'safe');
			dataServer.add({ id: LISH_ID, created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', directory: dir, files: [{ path: 'a.bin', size: 4, checksums: [new Bun.CryptoHasher('sha256').update('safe').digest('hex')] }] });
			initDownloadState(new Set(), (lishID, on) => dataServer.setDownloadEnabled(lishID, on));
			expect(await handlers.enableDownload({ lishID: LISH_ID })).toEqual({ success: false });
			await lishs.verify({ lishID: LISH_ID });
			expect(lishs.list()).toMatchObject({ verifying: LISH_ID, waitingForNetwork: [LISH_ID] });
			release();
			for (let i = 0; i < 300 && isBusy(LISH_ID); i++) await Bun.sleep(10);
			expect(dataServer.isVerifyPending(LISH_ID)).toBe(true);
			expect(lishs.list()).toMatchObject({ verifying: null, waitingForNetwork: [LISH_ID], items: [{ errorCode: ErrorCodes.LISH_VERIFY_FAILED }] });
		} finally {
			release();
			opening.mockRestore();
			await lishs.stopVerifyAll();
			await handlers.clearAll();
			initDownloadState(new Set(), () => {});
			db.close();
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('counts as on also once the verification the start of the backend went on with has failed', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'start-unverified-'));
		const db = openDatabase(dir);
		const dataServer = new DataServer(db);
		const opening = spyOn(SafeDataset.prototype, 'openFile').mockRejectedValue(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
		const lishs = initLISHsHandlers(
			dataServer,
			() => {},
			() => {},
			settings
		);
		const networks = Object.assign(makeNetworks(), { getEnabled: () => [], isJoined: () => false, isJoinAnnounced: () => false });
		const handlers = initTransferHandlers(networks, dataServer, dir, () => {}, undefined, settings);
		try {
			await writeFile(join(dir, 'a.bin'), 'safe');
			dataServer.add({ id: LISH_ID, created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', directory: dir, files: [{ path: 'a.bin', size: 4, checksums: [new Bun.CryptoHasher('sha256').update('safe').digest('hex')] }] });
			initDownloadState(new Set([LISH_ID]), (lishID, on) => dataServer.setDownloadEnabled(lishID, on));
			expect(lishs.list().waitingForNetwork).toEqual([LISH_ID]);
			dataServer.setVerifyPending(LISH_ID, true);
			lishs.resumePendingVerifications();
			expect(lishs.list()).toMatchObject({ verifying: LISH_ID, waitingForNetwork: [] });
			for (let i = 0; i < 300 && isBusy(LISH_ID); i++) await Bun.sleep(10);
			expect(dataServer.isVerifyPending(LISH_ID)).toBe(true);
			expect(lishs.list()).toMatchObject({ verifying: null, waitingForNetwork: [LISH_ID], items: [{ errorCode: ErrorCodes.LISH_VERIFY_FAILED }] });
		} finally {
			opening.mockRestore();
			await lishs.stopVerifyAll();
			await handlers.clearAll();
			initDownloadState(new Set(), () => {});
			db.close();
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('waits for no network when the last one is left during the final look at its files', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'left-finishing-'));
		const db = openDatabase(dir);
		const dataServer = new DataServer(db);
		const lishs = initLISHsHandlers(
			dataServer,
			() => {},
			() => {},
			settings
		);
		let isJoined = true;
		let onLeft = (_networkID: string): void => {};
		const networks = {
			getNetwork,
			getRunningNetwork: () => ({ onPeerDisconnect: () => () => {}, broadcast: async () => {}, getTopicPeers: () => [], isRunning: () => true }),
			getEnabled: () => [{ networkID: 'net-a' }],
			isJoined: () => isJoined,
			isJoinAnnounced: () => isJoined,
			set onNetworkLeft(cb: typeof onLeft) {
				onLeft = cb;
			},
			set onNetworkJoined(_cb: unknown) {},
		} as unknown as Networks;
		const events: string[] = [];
		const handlers = initTransferHandlers(
			networks,
			dataServer,
			dir,
			() => {},
			event => events.push(event),
			settings
		);
		let looks = 0;
		const findMissingFiles = FileAllocator.prototype.findMissingFiles;
		const looking = spyOn(FileAllocator.prototype, 'findMissingFiles').mockImplementation(async function (this: FileAllocator, ...args) {
			const missing = await findMissingFiles.apply(this, args);
			// The first look finds the folder to make, the second one ends the download.
			if (++looks === 2) {
				isJoined = false;
				onLeft('net-a');
			}
			return missing;
		});
		try {
			await writeFile(join(dir, 'a.bin'), 'safe');
			dataServer.add({ id: LISH_ID, created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', directory: dir, directories: [{ path: 'sub' }], files: [{ path: 'a.bin', size: 4, checksums: [new Bun.CryptoHasher('sha256').update('safe').digest('hex')] }] });
			for (const { chunkID } of dataServer.getMissingChunks(LISH_ID)) dataServer.markChunkDownloaded(LISH_ID, chunkID);
			expect(await handlers.enableDownload({ lishID: LISH_ID })).toEqual({ success: true });
			for (let i = 0; i < 300 && !events.includes('transfer.download:complete'); i++) await Bun.sleep(10);
			expect(events.slice(-3)).toEqual(['transfer.download:disabled', 'transfer.download:enabled', 'transfer.download:complete']);
			expect(lishs.list()).toMatchObject({ downloadEnabled: [LISH_ID], waitingForNetwork: [] });
		} finally {
			looking.mockRestore();
			await lishs.stopVerifyAll();
			await handlers.clearAll();
			initDownloadState(new Set(), () => {});
			db.close();
			await rm(dir, { recursive: true, force: true });
		}
	});
});
