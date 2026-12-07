import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { initTransferHandlers, initDownloadState, getDownloadEnabledLishs, forceDisableDownload } from '../../../src/api/transfer.ts';
import { initUploadState } from '../../../src/protocol/lish-protocol.ts';
import { clearBusy, setBusy } from '../../../src/api/busy.ts';
import { type Networks } from '../../../src/lishnet/lishnets.ts';
import { type Settings } from '../../../src/settings.ts';
import { ErrorCodes, type ChunkID, type LISHid } from '@shared';

const hash = (text: string): ChunkID => new Bun.CryptoHasher('sha256').update(text).digest('hex') as ChunkID;
const ID = 'media-source-lish' as LISHid;
/** Recovery off, so a download that fails schedules no retry timer inside a test. */
const settings = { get: (): boolean => false } as unknown as Settings;
const exists = (path: string): Promise<boolean> =>
	access(path).then(
		() => true,
		() => false
	);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	clearBusy(ID);
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** The real transfer handlers over a real LISH store; only the lishnets underneath are stubbed. Nothing is downloaded: no peer ever answers. */
async function setup(options: { joined?: boolean; complete?: boolean } = {}) {
	const base = await mkdtemp(join(tmpdir(), 'lish-media-source-'));
	const db = openDatabase(base);
	const data = new DataServer(db);
	const dir = join(base, 'data');
	const lish = {
		id: ID,
		name: 'series',
		created: '2026-01-01',
		chunkSize: 4,
		checksumAlgo: 'sha256' as const,
		directory: dir,
		files: [
			{ path: 'one.mkv', size: 4, checksums: [hash('aaaa')] },
			{ path: 'two.mkv', size: 4, checksums: [hash('bbbb')] },
		],
	};
	data.addDataset(lish, { kind: 'explicit', path: dir });
	if (options.complete) for (const chunk of ['aaaa', 'bbbb']) data.markChunkDownloaded(ID, hash(chunk));
	const networks = {
		getRunningNetwork: (): unknown => ({ onPeerDisconnect: (): (() => void) => () => {}, broadcast: async (): Promise<void> => {}, getTopicPeers: (): string[] => [], isRunning: (): boolean => true }),
		getNetwork: (): unknown => ({ pauseLISHProtocolHandlersAndDrain: async (): Promise<void> => {}, resumeLISHProtocolHandlers: (): void => {} }),
		getEnabled: (): unknown[] => [{ networkID: 'net-a' }],
		isJoined: (): boolean => options.joined !== false,
		set onNetworkLeft(_cb: unknown) {},
		set onNetworkJoined(_cb: unknown) {},
	} as unknown as Networks;
	initUploadState(new Set(), () => {});
	initDownloadState(new Set(), (lishID, enabled) => data.setDownloadEnabled(lishID as LISHid, enabled));
	const handlers = initTransferHandlers(networks, data, base, () => {}, undefined, settings);
	cleanups.push(async () => {
		await handlers.clearAll();
		// The process-wide transfer state wrote into this database: detach it before the database
		// closes, or the next test file that imports a LISH writes into a closed handle.
		initDownloadState(new Set(), () => {});
		initUploadState(new Set(), () => {});
		db.close();
		await rm(base, { recursive: true, force: true });
	});
	return { data, dir, handlers, source: handlers.mediaSource };
}

const code = (promise: Promise<unknown>): Promise<unknown> =>
	promise.then(
		() => 'resolved',
		error => (error as { code?: string }).code ?? String(error)
	);

describe('the download behind a media session', () => {
	it('started only for playing, it serves readers only and is not the user’s download', async () => {
		const t = await setup();
		const acquired = await t.source.acquire(ID, 'stream');
		expect(acquired.mode).toBe('stream');
		expect(acquired.download!.demand.streamOnly).toBe(true);
		// Nothing says the user wants it: a restart would not bring it back.
		expect(getDownloadEnabledLishs().has(ID)).toBe(false);
		expect(t.data.getDownloadEnabledLishs().has(ID)).toBe(false);
		// A second session of the LISH shares it.
		expect((await t.source.acquire(ID, 'stream')).download).toBe(acquired.download);
		// With the last session gone it stops; the next one starts another.
		await t.source.release(ID);
		const again = await t.source.acquire(ID, 'stream');
		expect(again.download).not.toBe(acquired.download);
	});

	it('asked to save, it is the user’s download, and it stays that for later sessions', async () => {
		const t = await setup();
		const acquired = await t.source.acquire(ID, 'save');
		expect(acquired.mode).toBe('save');
		expect(acquired.download!.demand.streamOnly).toBe(false);
		expect(t.data.getDownloadEnabledLishs().has(ID)).toBe(true);
		// "Play without saving" on a running download does not narrow it.
		const second = await t.source.acquire(ID, 'stream');
		expect(second.download).toBe(acquired.download);
		expect(second.mode).toBe('save');
		// Releasing a session leaves the user's download running.
		await t.source.release(ID);
		expect((await t.source.acquire(ID, 'save')).download).toBe(acquired.download);
	});

	it('is not started against the user’s pause, on a busy LISH, or with no lishnet joined', async () => {
		const paused = await setup();
		await paused.source.acquire(ID, 'save');
		paused.handlers.disableDownload({ lishID: ID });
		expect(await code(paused.source.acquire(ID, 'stream'))).toBe(ErrorCodes.MEDIA_DOWNLOAD_PAUSED);

		const busy = await setup();
		setBusy(ID, 'verifying');
		expect(await code(busy.source.acquire(ID, 'stream'))).toBe(ErrorCodes.DATASET_BUSY);
		clearBusy(ID);

		const alone = await setup({ joined: false });
		expect(await code(alone.source.acquire(ID, 'stream'))).toBe(ErrorCodes.NETWORK_NOT_JOINED);
	});

	it('is not needed for a complete LISH', async () => {
		const t = await setup({ complete: true });
		expect(await t.source.acquire(ID, 'stream')).toEqual({ mode: 'save' });
	});

	it('kept, it turns into the download of the whole LISH: every file prepared, the request stored', async () => {
		const t = await setup();
		t.data.changeMediaState(ID, null, 'temporary');
		t.data.setFilesPrepared(ID, false);
		const acquired = await t.source.acquire(ID, 'stream');
		await acquired.download!.prepareFile(1);
		expect(await exists(join(t.dir, 'two.mkv'))).toBe(true);
		expect(await exists(join(t.dir, 'one.mkv'))).toBe(false);
		t.data.changeMediaState(ID, 'temporary', 'kept');
		await t.source.keep(ID);
		expect(acquired.download!.demand.streamOnly).toBe(false);
		expect(t.data.getUnpreparedFiles(ID)).toEqual([]);
		expect(await exists(join(t.dir, 'one.mkv'))).toBe(true);
		expect(t.data.getDownloadEnabledLishs().has(ID)).toBe(true);
		// The same download goes on; it was not stopped and started again.
		expect((await t.source.acquire(ID, 'stream')).download).toBe(acquired.download);
	});
});

describe('a download the user stopped or asked for', () => {
	it('is told from a fresh import, which also records an off: the import can be played, the stopped download cannot', async () => {
		const fresh = await setup();
		await forceDisableDownload(ID);
		expect((await fresh.source.acquire(ID, 'stream')).mode).toBe('stream');

		const stopped = await setup();
		// The user's own partial download: one file on disk and stored, every file wanted.
		await mkdir(stopped.dir);
		await writeFile(join(stopped.dir, 'one.mkv'), 'aaaa');
		stopped.data.markChunkDownloaded(ID, hash('aaaa'));
		expect(await code(stopped.source.acquire(ID, 'stream'))).toBe(ErrorCodes.MEDIA_DOWNLOAD_PAUSED);
		// Asking to save is the user resuming it.
		expect((await stopped.source.acquire(ID, 'save')).mode).toBe('save');
	});

	it('asked for while it only serves a player, it goes on as the download of the whole LISH', async () => {
		const t = await setup();
		t.data.setFilesPrepared(ID, false);
		const acquired = await t.source.acquire(ID, 'stream');
		await acquired.download!.prepareFile(1);
		expect(await t.handlers.enableDownload({ lishID: ID })).toEqual({ success: true });
		expect(acquired.download!.demand.streamOnly).toBe(false);
		expect(t.data.getUnpreparedFiles(ID)).toEqual([]);
		expect(await exists(join(t.dir, 'one.mkv'))).toBe(true);
		// The last session leaving does not stop what the user asked for.
		await t.source.release(ID);
		expect((await t.source.acquire(ID, 'stream')).download).toBe(acquired.download);
	});

	it('asked for with nothing running, it wants the files a player had left out', async () => {
		const t = await setup({ joined: false });
		t.data.setFilesPrepared(ID, false);
		await t.handlers.enableDownload({ lishID: ID });
		expect(t.data.getUnpreparedFiles(ID)).toEqual([]);
	});
});
