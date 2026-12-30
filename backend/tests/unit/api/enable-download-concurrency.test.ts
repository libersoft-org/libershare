import { describe, it, expect, beforeEach, jest } from 'bun:test';
import { join } from 'path';
import { tmpdir } from 'os';
import { initTransferHandlers, initDownloadState, getNetworkSuspendedLishs, restartDownloadIfEnabled } from '../../../src/api/transfer.ts';
import { clearBusy, setBusy } from '../../../src/api/busy.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { type Networks } from '../../../src/lishnet/lishnets.ts';
import { type DataServer } from '../../../src/lish/data-server.ts';
import { type Settings } from '../../../src/settings.ts';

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
		getDownloadEnabledLishs: () => new Set(),
		getDataPath: (): string => MISSING_DIR,
		setError: (): void => {},
		get: (): any => ({ directory: MISSING_DIR, files: [{ path: 'a.bin', size: 1 }] }),
		getMissingChunks: (): string[] => ['chunk-0'],
		getAllChunkCount: (): number => 4,
		resetVerification: (): void => {},
	} as unknown as DataServer;
}

function makeNetworks(): Networks {
	return {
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
});
