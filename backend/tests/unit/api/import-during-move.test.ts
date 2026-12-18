import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import type { ILISH } from '@shared';

/**
 * The move that ends a download runs outside the lock an import takes, and unlike a requested move
 * nothing revokes it: it writes its destination, or its error, into whatever item it finds when it
 * ends. An import that replaced the item meanwhile would receive either.
 */
describe('overwrite import of a download that is being moved to its place', () => {
	const PAYLOAD = 'complete payload';
	const manifest: ILISH = { id: 'moving', name: 'moving', created: '2026-01-01T00:00:00.000Z', chunkSize: 1024, checksumAlgo: 'sha256', files: [{ path: 'payload.bin', size: PAYLOAD.length, checksums: [new Bun.CryptoHasher('sha256').update(PAYLOAD).digest('hex')] }] };
	let dataDir: string;
	let base: string;
	let temp: string;
	let db: ReturnType<typeof openDatabase>;
	let dataServer: DataServer;
	let settings: Settings;
	let handlers: ReturnType<typeof initLISHsHandlers>;

	beforeAll(async () => {
		dataDir = await mkdtemp(join(tmpdir(), 'lish-import-move-data-'));
		db = openDatabase(dataDir);
		dataServer = new DataServer(db);
		settings = await Settings.create(dataDir);
		handlers = initLISHsHandlers(
			dataServer,
			() => {},
			() => {},
			settings
		);
	});

	beforeEach(async () => {
		base = await mkdtemp(join(tmpdir(), 'lish-import-move-base-'));
		temp = await mkdtemp(join(tmpdir(), 'lish-import-move-temp-'));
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

	it('is refused, and the move ends with the data and the item in the destination', async () => {
		const tempDir = join(temp, 'moving');
		const finalDir = join(base, 'moving');
		await mkdir(tempDir);
		await writeFile(join(tempDir, 'payload.bin'), PAYLOAD);
		dataServer.add({ ...manifest, directory: tempDir, finalDirectory: finalDir, chunks: manifest.files![0]!.checksums });

		let held!: () => void;
		let release!: () => void;
		const moveHeld = new Promise<void>(resolve => {
			held = resolve;
		});
		const gate = new Promise<void>(resolve => {
			release = resolve;
		});
		// The move takes this hold before it touches a file, which is where it is kept waiting.
		const hold = spyOn(dataServer, 'holdChunkFiles').mockImplementationOnce(async () => {
			held();
			await gate;
			return () => {};
		});
		const moving = handlers.finalizeDownloadAdmitted('moving');
		await moveHeld;
		try {
			const outcome = await handlers.importManifest(manifest, base, { enableSharing: false, enableDownloading: true, acceptUnverified: true, overwrite: true }).then(
				() => 'imported',
				error => `${error.code}: ${error.detail}`
			);
			expect(outcome).toBe('LISH_ALREADY_EXISTS: A dataset move is already running');
		} finally {
			release();
			await moving.catch(() => {});
			hold.mockRestore();
		}

		expect(await moving).toEqual({ success: true });
		expect(await readFile(join(finalDir, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		const stored = dataServer.get('moving' as never);
		expect(stored?.directory).toBe(finalDir);
		expect(stored?.finalDirectory).toBeUndefined();
	});
});
