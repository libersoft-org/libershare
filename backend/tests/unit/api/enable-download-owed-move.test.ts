import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initTransferHandlers, initDownloadState } from '../../../src/api/transfer.ts';
import { initUploadState } from '../../../src/protocol/lish-protocol.ts';
import { initLISHsTables, addLISH, setDownloadEnabled, setUploadEnabled } from '../../../src/db/lishs.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

/** A whole LISH of one empty file on disk, with the transfer handlers and the moves to the final directory they ask for. */
async function fixture(finalDirectory?: string, finalize: () => Promise<void> = async () => {}) {
	const dir = await mkdtemp(join(tmpdir(), 'lish-owed-move-'));
	const db = new Database(':memory:');
	initLISHsTables(db);
	const data = new DataServer(db);
	const id = 'whole-dataset';
	const directory = join(dir, 'data');
	await mkdir(directory);
	await writeFile(join(directory, 'empty.txt'), '');
	addLISH(db, { id, name: 'Whole', created: '2026-01-01T00:00:00Z', chunkSize: 65536, checksumAlgo: 'sha256', directory, files: [{ path: 'empty.txt', size: 0, checksums: [] }], ...(finalDirectory ? { finalDirectory } : {}) } as never);
	initDownloadState(new Set(), (key, enabled) => setDownloadEnabled(db, key, enabled));
	initUploadState(new Set(), (key, enabled) => setUploadEnabled(db, key, enabled));
	const network = { pauseLISHProtocolHandlersAndDrain: async () => {}, resumeLISHProtocolHandlers() {}, onPeerDisconnect: () => () => {}, broadcast: async () => {}, getTopicPeers: () => [], isRunning: () => true };
	const networks = { getNetwork: () => network, getRunningNetwork: () => network, getEnabled: () => [{ networkID: 'network-a' }], isJoined: () => true };
	const moves: string[] = [];
	const handlers = initTransferHandlers(
		networks as never,
		data,
		dir,
		() => {},
		() => {},
		await Settings.create(dir),
		undefined,
		async lishID => {
			moves.push(lishID);
			await finalize();
			return { success: true };
		}
	);
	cleanup.push(async () => {
		await handlers.clearAll();
		initUploadState(new Set(), () => {});
		initDownloadState(new Set(), () => {});
		db.close();
		await rm(dir, { recursive: true, force: true });
	});
	return { id, handlers, moves };
}

test('enabling the download of whole data that still wait in the temporary directory moves them to their place', async () => {
	const f = await fixture(join(tmpdir(), 'lish-owed-move-final'));
	expect(await f.handlers.enableDownload({ lishID: f.id })).toEqual({ success: true });
	expect(f.moves).toEqual([f.id]);
});

test('clearing the transfers waits for the move that enabling the download started', async () => {
	let release!: () => void;
	const moveGate = new Promise<void>(resolve => {
		release = resolve;
	});
	let moved = false;
	const f = await fixture(join(tmpdir(), 'lish-owed-move-final'), async () => {
		await moveGate;
		moved = true;
	});
	expect(await f.handlers.enableDownload({ lishID: f.id })).toEqual({ success: true });
	let cleared = false;
	const clearing = f.handlers.clearAll().then(() => {
		cleared = true;
	});
	await Bun.sleep(50);
	expect(cleared).toBe(false);
	release();
	await clearing;
	expect(moved).toBe(true);
});

test('enabling the download of whole data that are in their place moves nothing', async () => {
	const f = await fixture();
	expect(await f.handlers.enableDownload({ lishID: f.id })).toEqual({ success: true });
	expect(f.moves).toEqual([]);
});
