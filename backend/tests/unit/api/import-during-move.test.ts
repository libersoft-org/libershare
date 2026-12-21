import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { setActiveDownloadersRef } from '../../../src/api/transfer.ts';
import { SafeDataset, type DatasetRoot } from '../../../src/lish/safe-dataset-files.ts';
import { datasetRootPath } from '../../../src/lish/dataset-root.ts';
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
			expect(outcome).toBe('LISH_ALREADY_EXISTS: A dataset move is already running: moving');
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

	it('is accepted once the moved LISH was deleted, and the old move takes its copy back', async () => {
		const tempDir = join(temp, 'moving');
		const finalDir = join(base, 'moving');
		await mkdir(tempDir);
		await writeFile(join(tempDir, 'payload.bin'), PAYLOAD);
		dataServer.add({ ...manifest, directory: tempDir, finalDirectory: finalDir, chunks: manifest.files![0]!.checksums });
		let held!: () => void;
		let release!: () => void;
		const copied = new Promise<void>(resolve => (held = resolve));
		const gate = new Promise<void>(resolve => (release = resolve));
		const originalBinding = SafeDataset.prototype.assertPathBinding;
		const binding = spyOn(SafeDataset.prototype, 'assertPathBinding').mockImplementation(async function (this: SafeDataset) {
			const selection = (this as unknown as { selection?: DatasetRoot }).selection;
			if (selection && datasetRootPath(selection) === finalDir && existsSync(join(finalDir, 'payload.bin'))) {
				held();
				await gate;
			}
			return originalBinding.call(this);
		});
		const moving = handlers.finalizeDownloadAdmitted('moving');
		try {
			await copied;
			expect(await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false })).toBe(true);
			const again = await handlers.importManifest(manifest, join(base, 'other'), { enableSharing: false, enableDownloading: true, acceptUnverified: true });
			release();
			expect(await moving).toEqual({ success: false });
			expect(dataServer.get('moving' as never)?.directory).toBe(again.directory);
		} finally {
			release();
			await moving.catch(() => {});
			binding.mockRestore();
		}
		expect(existsSync(finalDir)).toBe(false);
		expect(await readFile(join(tempDir, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
	});

	it('started first, keeps its item free of the old move even when both name the same directories', async () => {
		const tempDir = join(temp, 'moving');
		const finalDir = join(base, 'moving');
		// The directory of the old item is gone, so the import makes one with the same name.
		dataServer.add({ ...manifest, directory: tempDir, finalDirectory: finalDir, chunks: manifest.files![0]!.checksums });
		let importHeld!: () => void;
		let releaseImport!: () => void;
		const importWaits = new Promise<void>(resolve => (importHeld = resolve));
		const importGate = new Promise<void>(resolve => (releaseImport = resolve));
		const destroy = async (): Promise<void> => {
			importHeld();
			await importGate;
		};
		setActiveDownloadersRef(new Map([['moving', { destroy }]]));
		try {
			const importing = handlers.importManifest(manifest, base, { enableSharing: false, enableDownloading: true, acceptUnverified: true, overwrite: true });
			await importWaits;
			const moving = handlers.finalizeDownloadAdmitted('moving');
			releaseImport();
			await importing;
			expect(await moving).toEqual({ success: false });
		} finally {
			releaseImport();
			setActiveDownloadersRef(new Map());
		}
		expect(dataServer.get('moving' as never)?.directory).toBe(tempDir);
		expect(dataServer.listSummaries().find(item => item.id === 'moving')?.errorCode).toBeUndefined();
	});

	it('started first, keeps its item when the download it replaces ends during the import', async () => {
		const tempDir = join(temp, 'moving');
		const finalDir = join(base, 'moving');
		await mkdir(tempDir);
		await writeFile(join(tempDir, 'payload.bin'), PAYLOAD);
		dataServer.add({ ...manifest, directory: tempDir, finalDirectory: finalDir, chunks: manifest.files![0]!.checksums });

		let importHeld!: () => void;
		let releaseImport!: () => void;
		const importWaits = new Promise<void>(resolve => {
			importHeld = resolve;
		});
		const importGate = new Promise<void>(resolve => {
			releaseImport = resolve;
		});
		// The import stops the old download before it stores its item, which is where it is kept waiting.
		setActiveDownloadersRef(
			new Map([
				[
					'moving',
					{
						destroy: async () => {
							importHeld();
							await importGate;
						},
					},
				],
			])
		);
		let moveRan = false;
		let moveHeld!: () => void;
		let releaseMove!: () => void;
		const moveWaits = new Promise<void>(resolve => {
			moveHeld = resolve;
		});
		const moveGate = new Promise<void>(resolve => {
			releaseMove = resolve;
		});
		// A move that ran would be kept here: its source is read and its data copied, its item not yet written.
		const originalBinding = SafeDataset.prototype.assertPathBinding;
		const binding = spyOn(SafeDataset.prototype, 'assertPathBinding').mockImplementation(async function (this: SafeDataset) {
			const selection = (this as unknown as { selection?: DatasetRoot }).selection;
			if (selection && datasetRootPath(selection) === finalDir) {
				moveRan = true;
				moveHeld();
				await moveGate;
			}
			return originalBinding.call(this);
		});
		const other = join(base, 'other');
		let imported!: string;
		try {
			const importing = handlers.importManifest(manifest, other, { enableSharing: false, enableDownloading: true, acceptUnverified: true, overwrite: true });
			await importWaits;
			const moving = handlers.finalizeDownloadAdmitted('moving');
			// Only a move that does not wait for the import gets this far; one that waits is never held.
			await Promise.race([moveWaits, Bun.sleep(500)]);
			releaseImport();
			imported = (await importing).directory;
			releaseMove();
			expect(await moving).toEqual({ success: false });
		} finally {
			releaseImport();
			releaseMove();
			binding.mockRestore();
			setActiveDownloadersRef(new Map());
		}

		const stored = dataServer.get('moving' as never);
		expect(stored?.directory).toBe(imported);
		expect(stored?.finalDirectory).toBe(join(other, 'moving'));
		// A move that had not waited would have copied the data before it was turned away.
		expect(moveRan).toBe(false);
		expect(existsSync(finalDir)).toBe(false);
		expect(dataServer.listSummaries().find(item => item.id === 'moving')?.errorCode).toBeUndefined();
		expect(await readFile(join(tempDir, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
	});
});
