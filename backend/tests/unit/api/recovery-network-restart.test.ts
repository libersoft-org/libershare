import { afterEach, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ErrorRecovery } from '../../../src/api/error-recovery.ts';
import { getNetworkSuspendedLishs, initTransferHandlers, initDownloadState, markDownloadEnabled, setNetworkSuspendedRef } from '../../../src/api/transfer.ts';
import { initUploadState, getEnabledUploads } from '../../../src/protocol/lish-protocol.ts';
import { initLISHsTables, addLISH, setDownloadEnabled, setUploadEnabled, getDownloadEnabledLishs, getUploadEnabledLishs } from '../../../src/db/lishs.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';
import { NetworkRestartManager } from '../../../src/api/network-restart.ts';
import { effectiveNetworkConfig } from '../../../src/protocol/network-settings.ts';
import { Downloader } from '../../../src/protocol/downloader.ts';
import { ErrorCodes } from '@shared';
import { setBusy, clearBusy } from '../../../src/api/busy.ts';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
	// The list of LISHs would go on asking the closed database.
	setNetworkSuspendedRef(new Map());
});

async function fixture() {
	const dir = await mkdtemp(join(tmpdir(), 'lish-recovery-restart-'));
	const db = new Database(':memory:');
	initLISHsTables(db);
	const data = new DataServer(db);
	const settings = await Settings.create(dir);
	const id = 'recoverable-dataset';
	const parent = join(dir, 'missing-parent');
	addLISH(db, { id, name: 'Recovery', description: '', created: '2026-01-01T00:00:00Z', chunkSize: 65536, checksumAlgo: 'sha256', directory: join(parent, 'download'), files: [{ path: 'payload.bin', size: 1, checksums: [`sha256:${'a'.repeat(64)}`] }] } as never);
	initDownloadState(new Set(), (key, enabled) => setDownloadEnabled(db, key, enabled));
	initUploadState(new Set(), (key, enabled) => setUploadEnabled(db, key, enabled));
	const network = { pauseLISHProtocolHandlersAndDrain: async () => {}, resumeLISHProtocolHandlers() {}, onPeerDisconnect: () => () => {}, broadcast: async () => {}, getTopicPeers: () => [], isRunning: () => true };
	let running = true,
		failStart = false;
	const joined = new Set(['network-a']);
	const isJoined = (networkID: string): boolean => running && joined.has(networkID);
	const networks = { getNetwork: () => network, getRunningNetwork: () => network, getEnabled: () => ['network-a', 'network-b'].map(networkID => ({ networkID })), isJoined, isJoinAnnounced: isJoined, onNetworkLeft: (_networkID: string): void => {} };
	let recovery!: ErrorRecovery;
	const start = ErrorRecovery.prototype.start;
	const capture = spyOn(ErrorRecovery.prototype, 'start').mockImplementation(function (this: ErrorRecovery, ...args: Parameters<typeof start>) {
		recovery = this;
		return start.apply(this, args);
	});
	const handlers = initTransferHandlers(
		networks as never,
		data,
		dir,
		() => {},
		() => {},
		settings
	);
	cleanup.push(async () => {
		await handlers.clearAll();
		capture.mockRestore();
		initUploadState(new Set(), () => {});
		initDownloadState(new Set(), () => {});
		db.close();
		await rm(dir, { recursive: true, force: true });
	});
	await handlers.enableDownload({ lishID: id });
	expect(getDownloadEnabledLishs(db).has(id)).toBe(false);
	expect(recovery.getState(id)?.downloadWasEnabled).toBe(true);
	let applied = effectiveNetworkConfig(settings.list().network);
	const manager = new NetworkRestartManager({
		prepareMaintenance: async () => ({ drain: async () => {}, release() {} }),
		cancelRunOperations() {},
		pauseLISHMutations: async () => {},
		resumeLISHMutations() {},
		pauseTransfers: handlers.pauseAll,
		clearTransfers: () => handlers.clearAll({ preserveRecovery: true }),
		restoreTransfers: handlers.restoreAll,
		resumeTransfers: handlers.resumeAll,
		downloadIntent: () => getDownloadEnabledLishs(db),
		applyLimits() {},
		isRunning: () => running,
		appliedNetworkConfig: () => (running ? applied : null),
		stopAllNetworks: async () => {
			running = false;
		},
		startEnabledNetworks: async () => {
			if (failStart) throw new Error('port unavailable');
			running = true;
			applied = effectiveNetworkConfig(settings.list().network);
		},
	});
	settings.setChangeApplier(change => manager.apply(change));
	return {
		db,
		id,
		parent,
		handlers,
		recovery,
		settings,
		failStart: (value: boolean) => {
			failStart = value;
		},
		join: (networkID: string) => joined.add(networkID),
		leave: (networkID: string) => {
			joined.delete(networkID);
			networks.onNetworkLeft(networkID);
		},
	};
}

for (const failedFirst of [false, true])
	test(`disk error retry survives network restart with failedFirst=${failedFirst}`, async () => {
		const f = await fixture();
		const port = f.settings.list().network.incomingPort + 1;
		if (failedFirst) {
			f.failStart(true);
			await expect(f.settings.set('network.incomingPort', port)).rejects.toThrow('port unavailable');
			expect(f.recovery.getState(f.id)?.timer).toBeNull();
			expect(f.recovery.getState(f.id)?.downloadWasEnabled).toBe(true);
		}
		await mkdir(f.parent);
		const state = f.recovery.getState(f.id)!;
		state.scheduledAt = Date.now() - state.nextRetryDelay;
		f.failStart(false);
		await f.settings.set('network.incomingPort', port);
		const deadline = Date.now() + 2000;
		while (!getDownloadEnabledLishs(f.db).has(f.id) && Date.now() < deadline) await Bun.sleep(10);
		expect(getDownloadEnabledLishs(f.db).has(f.id)).toBe(true);
	});

test('manual disable cancels the retry before a network restart', async () => {
	const f = await fixture();
	expect(f.handlers.disableDownload({ lishID: f.id }).success).toBe(true);
	await f.settings.set('network.incomingPort', f.settings.list().network.incomingPort + 1);
	expect(f.recovery.getState(f.id)).toBeUndefined();
	expect(getDownloadEnabledLishs(f.db).has(f.id)).toBe(false);
});

test('a download that a restart of the node has ended waits for a network until the node runs again', async () => {
	const f = await fixture();
	await mkdir(join(f.parent, 'download'), { recursive: true });
	expect(await f.handlers.enableDownload({ lishID: f.id })).toEqual({ success: true });
	expect(getNetworkSuspendedLishs()).toEqual([]);
	const port = f.settings.list().network.incomingPort + 1;
	f.failStart(true);
	await expect(f.settings.set('network.incomingPort', port)).rejects.toThrow('port unavailable');
	expect(getNetworkSuspendedLishs()).toEqual([f.id]);
	f.failStart(false);
	await f.settings.set('network.incomingPort', port);
	expect(getNetworkSuspendedLishs()).toEqual([]);
	expect(getDownloadEnabledLishs(f.db).has(f.id)).toBe(true);
});

test('a download turned on while the node could not start again waits for a network', async () => {
	const f = await fixture();
	// Past the moment the downloads that were on before the start of the backend are resumed.
	await Bun.sleep(3100);
	const port = f.settings.list().network.incomingPort + 1;
	f.failStart(true);
	await expect(f.settings.set('network.incomingPort', port)).rejects.toThrow('port unavailable');
	await mkdir(join(f.parent, 'download'), { recursive: true });
	markDownloadEnabled(f.id);
	expect(await f.handlers.enableDownload({ lishID: f.id })).toEqual({ success: false });
	expect(getNetworkSuspendedLishs()).toEqual([f.id]);
	f.failStart(false);
	await f.settings.set('network.incomingPort', port);
	expect(getNetworkSuspendedLishs()).toEqual([]);
	expect(f.handlers.getActiveTransfers()).toMatchObject([{ lishID: f.id }]);
}, 10_000);

test('a download turned on while no lishnet was joined goes on once a restarted node is in one', async () => {
	const f = await fixture();
	const id = 'without-lishnet';
	const directory = join(f.parent, id);
	await mkdir(directory, { recursive: true });
	addLISH(f.db, { id, name: 'Late', created: '2026-01-01T00:00:00Z', chunkSize: 65536, checksumAlgo: 'sha256', directory, files: [{ path: 'payload.bin', size: 1, checksums: [`sha256:${'b'.repeat(64)}`] }] } as never);
	f.leave('network-a');
	expect(await f.handlers.enableDownload({ lishID: id })).toMatchObject({ success: false });
	expect(getNetworkSuspendedLishs()).toEqual([id]);
	// The restart joins the lishnet while no download can be resumed yet, and says so only then.
	f.join('network-a');
	await f.settings.set('network.incomingPort', f.settings.list().network.incomingPort + 1);
	expect(getNetworkSuspendedLishs()).toEqual([]);
	expect(f.handlers.getActiveTransfers()).toMatchObject([{ lishID: id }]);
	// The file is allocated by now, so that Windows lets go of its folder.
	const deadline = Date.now() + 2000;
	while (f.handlers.getActiveTransfers()[0]?.type !== 'downloading' && Date.now() < deadline) await Bun.sleep(10);
});

test('a download that the restarted node could not go on with for its missing folder waits for no network', async () => {
	const f = await fixture();
	await mkdir(join(f.parent, 'download'), { recursive: true });
	expect(await f.handlers.enableDownload({ lishID: f.id })).toEqual({ success: true });
	// The download makes its folder again until the file is allocated.
	const allocated = async (): Promise<boolean> => (await Bun.file(join(f.parent, 'download', 'payload.bin')).exists()) && f.handlers.getActiveTransfers()[0]?.type === 'downloading';
	const deadline = Date.now() + 2000;
	while (!(await allocated()) && Date.now() < deadline) await Bun.sleep(10);
	await rm(f.parent, { recursive: true });
	await f.settings.set('network.incomingPort', f.settings.list().network.incomingPort + 1);
	expect(f.recovery.getState(f.id)?.downloadWasEnabled).toBe(true);
	expect(getNetworkSuspendedLishs()).toEqual([]);
});

test('a download of a left lishnet waits for it also until a restarted node, which is in another one, has its downloads back', async () => {
	const f = await fixture();
	await mkdir(join(f.parent, 'download'), { recursive: true });
	expect(await f.handlers.enableDownload({ lishID: f.id })).toEqual({ success: true });
	f.leave('network-a');
	f.join('network-b');
	expect(getNetworkSuspendedLishs()).toEqual([f.id]);
	const snapshot = await f.handlers.clearAll({ preserveRecovery: true });
	expect(getNetworkSuspendedLishs()).toEqual([f.id]);
	// A restore that failed is tried again by the next restart.
	await f.handlers.clearAll({ preserveRecovery: true });
	expect(getNetworkSuspendedLishs()).toEqual([f.id]);
	await f.handlers.restoreAll(getDownloadEnabledLishs(f.db), snapshot);
	f.handlers.resumeAll();
	expect(getNetworkSuspendedLishs()).toEqual([f.id]);
});

async function pendingUpload(f: Awaited<ReturnType<typeof fixture>>): Promise<void> {
	await mkdir(join(f.parent, 'download'), { recursive: true });
	f.recovery.stop(f.id);
	setDownloadEnabled(f.db, f.id, true);
	initDownloadState(new Set([f.id]), (id, enabled) => setDownloadEnabled(f.db, id, enabled));
	f.recovery.start(f.id, ErrorCodes.DISK_FULL, { downloadEnabled: true, uploadEnabled: true });
	expect(getEnabledUploads().has(f.id)).toBe(false);
}

for (const failedFirst of [false, true])
	test(`restoring a download retains the pending upload retry, failedFirst=${failedFirst}`, async () => {
		const f = await fixture();
		await pendingUpload(f);
		const port = f.settings.list().network.incomingPort + 1;
		if (failedFirst) {
			f.failStart(true);
			await expect(f.settings.set('network.incomingPort', port)).rejects.toThrow('port unavailable');
			expect(f.recovery.getState(f.id)?.uploadWasEnabled).toBe(true);
			f.failStart(false);
		}
		await f.settings.set('network.incomingPort', port);
		expect(getDownloadEnabledLishs(f.db).has(f.id)).toBe(true);
		expect(f.recovery.getState(f.id)?.uploadWasEnabled).toBe(true);
		expect(getEnabledUploads().has(f.id)).toBe(false);
		await f.recovery.pauseAllAndDrain();
		const state = f.recovery.getState(f.id)!;
		state.scheduledAt = Date.now() - state.nextRetryDelay;
		f.recovery.resumeAll();
		const deadline = Date.now() + 2000;
		while (!getEnabledUploads().has(f.id) && Date.now() < deadline) await Bun.sleep(10);
		expect(getEnabledUploads().has(f.id)).toBe(true);
		expect(getUploadEnabledLishs(f.db).has(f.id)).toBe(true);
	});

test('manually disabling upload cancels its retained retry across another restart', async () => {
	const f = await fixture();
	await pendingUpload(f);
	const port = f.settings.list().network.incomingPort + 1;
	await f.settings.set('network.incomingPort', port);
	expect(f.recovery.getState(f.id)?.uploadWasEnabled).toBe(true);
	expect(f.handlers.disableUpload({ lishID: f.id }).success).toBe(true);
	await f.settings.set('network.incomingPort', port + 1);
	expect(f.recovery.getState(f.id)).toBeUndefined();
	expect(getEnabledUploads().has(f.id)).toBe(false);
	expect(getUploadEnabledLishs(f.db).has(f.id)).toBe(false);
});

test('enabling upload does not cancel the pending download retry', async () => {
	const f = await fixture();
	await mkdir(join(f.parent, 'download'), { recursive: true });
	expect(f.handlers.enableUpload({ lishID: f.id }).success).toBe(true);
	expect(f.recovery.getState(f.id)?.downloadWasEnabled).toBe(true);
	await f.recovery.pauseAllAndDrain();
	const state = f.recovery.getState(f.id)!;
	state.scheduledAt = Date.now() - state.nextRetryDelay;
	f.recovery.resumeAll();
	const deadline = Date.now() + 2000;
	while (!getDownloadEnabledLishs(f.db).has(f.id) && Date.now() < deadline) await Bun.sleep(10);
	expect(getDownloadEnabledLishs(f.db).has(f.id)).toBe(true);
	expect(getEnabledUploads().has(f.id)).toBe(true);
});

test('a failed download retry retains the original upload intent in its replacement retry', async () => {
	const attempted = Promise.withResolvers<void>();
	const recovery = new ErrorRecovery({
		attemptRecover: async () => {
			recovery.start('nested-retry', ErrorCodes.IO_NOT_FOUND, { downloadEnabled: true, uploadEnabled: false });
			attempted.resolve();
			return false;
		},
		broadcast() {},
		getLISH: id => ({ id, directory: tmpdir() }),
		checkAccess: async () => {},
	});
	try {
		recovery.start('nested-retry', ErrorCodes.DISK_FULL, { downloadEnabled: true, uploadEnabled: true });
		await recovery.pauseAllAndDrain();
		const original = recovery.getState('nested-retry')!;
		original.scheduledAt = Date.now() - original.nextRetryDelay;
		recovery.resumeAll();
		await attempted.promise;
		await recovery.pauseAllAndDrain();
		expect(recovery.getState('nested-retry')).toMatchObject({ downloadWasEnabled: true, uploadWasEnabled: true, errorCode: ErrorCodes.IO_NOT_FOUND, retryCount: 1 });
	} finally {
		await recovery.stopAllAndDrain();
	}
});

test('an overdue recovery waits for verification without consuming its retry allowance', async () => {
	const f = await fixture();
	await mkdir(f.parent);
	setBusy(f.id, 'verifying');
	try {
		const original = f.recovery.getState(f.id)!;
		original.scheduledAt = Date.now() - original.nextRetryDelay;
		await f.settings.set('network.incomingPort', f.settings.list().network.incomingPort + 1);
		const attempted = Date.now() + 2000;
		while (f.recovery.getState(f.id) === original && Date.now() < attempted) await Bun.sleep(10);
		const deferred = f.recovery.getState(f.id);
		expect(deferred).not.toBe(original);
		expect(deferred?.downloadWasEnabled).toBe(true);
		expect(deferred?.retryCount).toBe(0);
		expect(getDownloadEnabledLishs(f.db).has(f.id)).toBe(false);
		clearBusy(f.id);
		await f.recovery.pauseAllAndDrain();
		deferred!.scheduledAt = Date.now() - deferred!.nextRetryDelay;
		f.recovery.resumeAll();
		const deadline = Date.now() + 2000;
		while (!getDownloadEnabledLishs(f.db).has(f.id) && Date.now() < deadline) await Bun.sleep(10);
		expect(getDownloadEnabledLishs(f.db).has(f.id)).toBe(true);
	} finally {
		clearBusy(f.id);
	}
});

test('an admitted recovery finishes restoring upload before transfer admission closes', async () => {
	const f = await fixture();
	await mkdir(join(f.parent, 'download'), { recursive: true });
	f.recovery.stop(f.id);
	f.recovery.start(f.id, ErrorCodes.DISK_FULL, { downloadEnabled: true, uploadEnabled: true });
	await f.recovery.pauseAllAndDrain();
	const state = f.recovery.getState(f.id)!;
	state.scheduledAt = Date.now() - state.nextRetryDelay;
	const entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const init = Downloader.prototype.initFromManifest;
	const held = spyOn(Downloader.prototype, 'initFromManifest').mockImplementation(async function (this: Downloader, ...args: Parameters<typeof init>) {
		entered.resolve();
		await release.promise;
		return init.apply(this, args);
	});
	let pausing: Promise<void> | undefined;
	try {
		f.recovery.resumeAll();
		await entered.promise;
		pausing = f.handlers.pauseAll();
		release.resolve();
		await pausing;
		expect(getDownloadEnabledLishs(f.db).has(f.id)).toBe(true);
		expect(getEnabledUploads().has(f.id)).toBe(true);
		await f.settings.set('network.incomingPort', f.settings.list().network.incomingPort + 1);
		expect(getDownloadEnabledLishs(f.db).has(f.id)).toBe(true);
		expect(getEnabledUploads().has(f.id)).toBe(true);
	} finally {
		release.resolve();
		await pausing;
		held.mockRestore();
	}
});

for (const cancelled of [false, true])
	test(`a deferred in-flight attempt survives only maintenance pause, cancelled=${cancelled}`, async () => {
		const entered = Promise.withResolvers<void>(),
			release = Promise.withResolvers<'deferred'>();
		const recovery = new ErrorRecovery({
			attemptRecover: async () => {
				entered.resolve();
				return release.promise;
			},
			broadcast() {},
			getLISH: id => ({ id, directory: tmpdir() }),
			checkAccess: async () => {},
		});
		try {
			recovery.start('held-retry', ErrorCodes.DISK_FULL, { downloadEnabled: true, uploadEnabled: true });
			await recovery.pauseAllAndDrain();
			const state = recovery.getState('held-retry')!;
			state.scheduledAt = Date.now() - state.nextRetryDelay;
			recovery.resumeAll();
			await entered.promise;
			const pausing = recovery.pauseAllAndDrain();
			if (cancelled) recovery.stop('held-retry');
			release.resolve('deferred');
			await pausing;
			if (cancelled) expect(recovery.getState('held-retry')).toBeUndefined();
			else expect(recovery.getState('held-retry')).toMatchObject({ downloadWasEnabled: true, uploadWasEnabled: true, retryCount: 0, timer: null });
			recovery.resumeAll();
			if (!cancelled) expect(recovery.getState('held-retry')?.timer).not.toBeNull();
		} finally {
			release.resolve('deferred');
			await recovery.stopAllAndDrain();
		}
	});
