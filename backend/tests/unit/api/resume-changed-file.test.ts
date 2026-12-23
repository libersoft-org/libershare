import { afterEach, beforeEach, expect, it } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { getDownloadEnabledLishs, initDownloadState, initTransferHandlers } from '../../../src/api/transfer.ts';
import { initUploadState } from '../../../src/protocol/lish-protocol.ts';

const CHUNK = 1024;
const ID = 'half-downloaded';
const content = Buffer.concat([1, 2, 3, 4].map(byte => Buffer.alloc(CHUNK, byte)));
let dir: string;
let film: string;
let db: Database;
let data: DataServer;
let transfer: ReturnType<typeof initTransferHandlers>;
let stop: () => Promise<unknown>;

/** The first half of the only file is here, and the download is paused with its downloader kept. */
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'lish-resume-changed-'));
	film = join(dir, 'film.bin');
	db = openDatabase(dir);
	data = new DataServer(db);
	const settings = await Settings.create(dir);
	const lishs = initLISHsHandlers(
		data,
		() => {},
		() => {},
		settings
	);
	const network = { pauseLISHProtocolHandlersAndDrain: async () => {}, resumeLISHProtocolHandlers() {}, onPeerDisconnect: () => () => {}, broadcast: async () => {}, getTopicPeers: () => [], isRunning: () => true };
	const networks = { getNetwork: () => network, getRunningNetwork: () => network, getEnabled: () => [{ networkID: 'network-a' }], isJoined: () => true };
	initDownloadState(new Set(), (lishID, enabled) => data.setDownloadEnabled(lishID as never, enabled));
	initUploadState(new Set(), () => {});
	transfer = initTransferHandlers(
		networks as never,
		data,
		dir,
		() => {},
		() => {},
		settings,
		lishs.startVerification
	);
	stop = lishs.stopVerifyAll;
	const checksums = [0, 1, 2, 3].map(index => new Bun.CryptoHasher('sha256').update(content.subarray(index * CHUNK, (index + 1) * CHUNK)).digest('hex'));
	const half = content.subarray(0, 2 * CHUNK);
	await writeFile(film, Buffer.concat([half, Buffer.alloc(2 * CHUNK)]));
	data.add({ id: ID, created: '2026-01-01T00:00:00Z', chunkSize: CHUNK, checksumAlgo: 'sha256', directory: dir, files: [{ path: 'film.bin', size: content.length, checksums }] });
	for (const checksum of checksums.slice(0, 2)) data.markChunkDownloaded(ID as never, checksum as never);
	expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
	await until(() => transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
	transfer.disableDownload({ lishID: ID });
	expect(missing()).toBe(2);
});

afterEach(async () => {
	await stop();
	await transfer.clearAll();
	initDownloadState(new Set(), () => {});
	db.close();
	await rm(dir, { recursive: true, force: true });
});

const missing = (): number => data.getMissingChunks(ID as never).length;

async function until(done: () => boolean | Promise<boolean>): Promise<void> {
	for (const deadline = Date.now() + 5000; !(await done()) && Date.now() < deadline;) await Bun.sleep(10);
	expect(await done()).toBe(true);
}

it('downloads the chunks a changed file of the same size no longer has', async () => {
	await writeFile(film, Buffer.concat([Buffer.alloc(CHUNK, 9), content.subarray(CHUNK, 2 * CHUNK), Buffer.alloc(2 * CHUNK)]));
	expect(await transfer.enableDownload({ lishID: ID, verify: true })).toEqual({ success: true });
	expect(getDownloadEnabledLishs().has(ID)).toBe(true);
	await until(() => missing() === 3 && transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
});

it('downloads a file whole when something was added to its end', async () => {
	await appendFile(film, 'more');
	expect(await transfer.enableDownload({ lishID: ID, verify: true })).toEqual({ success: true });
	await until(async () => missing() === 4 && (await stat(film)).size === content.length);
	expect(await readFile(film)).toEqual(Buffer.alloc(content.length));
});

it('stays off when it is paused before the verification ends', async () => {
	const enabling = transfer.enableDownload({ lishID: ID, verify: true });
	transfer.disableDownload({ lishID: ID });
	expect(await enabling).toEqual({ success: false });
	expect(getDownloadEnabledLishs().has(ID)).toBe(false);
	expect(transfer.getActiveTransfers().some(({ type }) => type === 'downloading' || type === 'allocating')).toBe(false);
});
