import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { setActiveDownloadersRef, setEnableDownloadFn } from '../../../src/api/transfer.ts';
import { SafeDataset, type DatasetRoot } from '../../../src/lish/safe-dataset-files.ts';
import { datasetRootPath } from '../../../src/lish/dataset-root.ts';
import { lishOwnershipUsers } from '../../../src/lish/lish-ownership.ts';
import { clearBusy, getBusyReason, isBusy, setBusy } from '../../../src/api/busy.ts';
import { CodedError, ErrorCodes, type ILISH } from '@shared';
import { mountAgain, overNetwork } from '../helpers/second-path.ts';
import { silence } from '../helpers/silent-disk.ts';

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
	const events: string[] = [];
	const statuses: boolean[] = [];

	beforeAll(async () => {
		// Another test file of the process may have left its handlers here, which would start the imported download.
		setEnableDownloadFn(async () => ({ success: false }));
		dataDir = await mkdtemp(join(tmpdir(), 'lish-import-move-data-'));
		db = openDatabase(dataDir);
		dataServer = new DataServer(db);
		settings = await Settings.create(dataDir);
		handlers = initLISHsHandlers(
			dataServer,
			() => {},
			(event, data) => {
				events.push(`${event} ${data?.directory ?? ''}`);
				if (event === 'lishs:move:status') statuses.push(data.moving);
			},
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

	/** Store the finished item, start its final or a requested move and keep the move waiting once the data are copied, right before its commit. */
	async function heldBeforeCommit(requested = false, folder = 'moving'): Promise<{ moving: Promise<{ success: boolean }>; release: () => void }> {
		const tempDir = join(temp, 'moving');
		const finalDir = join(base, folder);
		await mkdir(tempDir);
		await writeFile(join(tempDir, 'payload.bin'), PAYLOAD);
		dataServer.add({ ...manifest, directory: tempDir, finalDirectory: finalDir, chunks: manifest.files![0]!.checksums });
		const copied = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let holds = true;
		const originalBinding = SafeDataset.prototype.assertPathBinding;
		const binding = spyOn(SafeDataset.prototype, 'assertPathBinding').mockImplementation(async function (this: SafeDataset) {
			const selection = (this as unknown as { selection?: DatasetRoot }).selection;
			if (holds && selection && datasetRootPath(selection) === finalDir && existsSync(join(finalDir, 'payload.bin'))) {
				holds = false;
				copied.resolve();
				await gate.promise;
			}
			return originalBinding.call(this);
		});
		const moving = requested ? handlers.move({ lishID: 'moving', newDirectory: base, moveData: true }) : handlers.finalizeDownloadAdmitted('moving');
		await copied.promise;
		return {
			moving,
			release: () => {
				gate.resolve();
				binding.mockRestore();
			},
		};
	}

	const placeOf = (dataset: SafeDataset): string => datasetRootPath((dataset as unknown as { selection: DatasetRoot }).selection);

	/** Everywhere as on Windows: nothing is removed from a dataset that something else holds open. */
	function refuseRemovalWhileOpen(): () => void {
		const open = new Set<SafeDataset>();
		const { prepare, close, removeFile, removeDirectory } = SafeDataset.prototype;
		const check = (dataset: SafeDataset): void => {
			if ([...open].some(other => other !== dataset && placeOf(other) === placeOf(dataset))) throw Object.assign(new Error('The file is open'), { code: 'EACCES' });
		};
		const spies = [
			spyOn(SafeDataset.prototype, 'prepare').mockImplementation(function (this: SafeDataset, ...args) {
				open.add(this);
				return prepare.apply(this, args);
			}),
			spyOn(SafeDataset.prototype, 'close').mockImplementation(async function (this: SafeDataset) {
				await close.call(this);
				open.delete(this);
			}),
			spyOn(SafeDataset.prototype, 'removeFile').mockImplementation(async function (this: SafeDataset, ...args) {
				check(this);
				return removeFile.apply(this, args);
			}),
			spyOn(SafeDataset.prototype, 'removeDirectory').mockImplementation(async function (this: SafeDataset, ...args) {
				check(this);
				return removeDirectory.apply(this, args);
			}),
		];
		return () => {
			for (const spy of spies) spy.mockRestore();
		};
	}

	/** Keep the next removal of a file from the directory waiting. */
	function holdRemovalFrom(directory: string): { reached: Promise<void>; release: () => void } {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const removeFile = SafeDataset.prototype.removeFile;
		// Not a spy: a second one of the same method would take the place of the one above.
		SafeDataset.prototype.removeFile = async function (this: SafeDataset, ...args) {
			if (placeOf(this) === directory) {
				reached.resolve();
				await gate.promise;
			}
			return removeFile.apply(this, args);
		};
		return {
			reached: reached.promise,
			release: () => {
				gate.resolve();
				SafeDataset.prototype.removeFile = removeFile;
			},
		};
	}

	const share = { enableSharing: true, enableDownloading: false, acceptUnverified: true };

	for (const requested of [false, true]) {
		const kind = requested ? 'requested' : 'final';

		it(`a ${kind} move says that it ended also when everything is verified meanwhile`, async () => {
			statuses.length = 0;
			const { moving, release } = await heldBeforeCommit(requested);
			const verifying = handlers.verifyAll();
			release();
			expect(await moving).toEqual({ success: true });
			await verifying;
			expect(statuses).toEqual([true, false]);
		});

		for (const deleteLISH of [true, false]) {
			it(`${deleteLISH ? 'an item' : 'the data of an item'} deleted during a ${kind} move leave nothing in the destination`, async () => {
				const allowRemoval = refuseRemovalWhileOpen();
				const { moving, release } = await heldBeforeCommit(requested);
				try {
					const deleting = handlers.delete({ lishID: 'moving', deleteLISH, deleteData: true }).catch(error => error.code);
					await Bun.sleep(50);
					release();
					await moving.catch(() => {});
					expect(await deleting).toBe(true);
				} finally {
					release();
					await moving.catch(() => {});
					allowRemoval();
				}
				expect(existsSync(join(base, 'moving'))).toBe(false);
				expect(existsSync(join(temp, 'moving'))).toBe(false);
				expect(dataServer.listSummaries().filter(({ errorCode }) => errorCode)).toEqual([]);
			});

			it(`${deleteLISH ? 'an item' : 'the data of an item'} deleted while a ${kind} move removes the old copy need not wait for that`, async () => {
				const allowRemoval = refuseRemovalWhileOpen();
				const removal = holdRemovalFrom(join(temp, 'moving'));
				const { moving, release } = await heldBeforeCommit(requested);
				release();
				await removal.reached;
				try {
					expect(await handlers.delete({ lishID: 'moving', deleteLISH, deleteData: true }).catch(error => error.code)).toBe(true);
				} finally {
					removal.release();
					await moving.catch(() => {});
					allowRemoval();
				}
				expect(existsSync(join(base, 'moving'))).toBe(false);
				expect(existsSync(join(temp, 'moving'))).toBe(false);
			});
		}
	}

	it('replaces an item whose data were deleted while another import keeps the move from ending', async () => {
		const { moving, release } = await heldBeforeCommit();
		const stopping = Promise.withResolvers<void>();
		let importing: Promise<unknown> | undefined;
		try {
			dataServer.add({ ...manifest, id: 'other', name: 'other', directory: join(temp, 'other') });
			setActiveDownloadersRef(new Map([['other', { destroy: () => stopping.promise }]]) as never);
			importing = handlers.importManifest({ ...manifest, id: 'other', name: 'other' }, base, { ...share, overwrite: true });
			const deleting = handlers.delete({ lishID: 'moving', deleteLISH: false, deleteData: true });
			release();
			expect(await deleting).toBe(true);
			expect((await handlers.list({})).moving).toEqual([]);
			const again = handlers.importManifest(manifest, base, { ...share, overwrite: true }).catch(error => error.code);
			expect(await Promise.race([again, Bun.sleep(3_000)])).toMatchObject({ lishID: 'moving' });
		} finally {
			release();
			stopping.resolve();
			await Promise.allSettled([moving, importing]);
			setActiveDownloadersRef(new Map());
		}
		expect(dataServer.get('moving')?.directory).toBe(join(base, 'moving'));
	});

	it('data of an item added again in the copy are deleted while another import keeps the old move from ending', async () => {
		const allowRemoval = refuseRemovalWhileOpen();
		const { moving, release } = await heldBeforeCommit();
		const stopping = Promise.withResolvers<void>();
		let importing: Promise<unknown> | undefined;
		try {
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
			await handlers.importManifest(manifest, base, share);
			dataServer.add({ ...manifest, id: 'other', name: 'other', directory: join(temp, 'other') });
			setActiveDownloadersRef(new Map([['other', { destroy: () => stopping.promise }]]) as never);
			importing = handlers.importManifest({ ...manifest, id: 'other', name: 'other' }, base, { ...share, overwrite: true });
			const deleting = handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: true }).catch(error => error.code);
			await Bun.sleep(20);
			release();
			expect(await Promise.race([deleting, Bun.sleep(3_000)])).toBe(true);
		} finally {
			release();
			stopping.resolve();
			await Promise.allSettled([moving, importing]);
			setActiveDownloadersRef(new Map());
			allowRemoval();
		}
		expect(existsSync(join(base, 'moving'))).toBe(false);
	});

	it('an import of several that waits for the deletion does not keep the move and the deletion waiting', async () => {
		const { moving, release } = await heldBeforeCommit(true);
		const deleting = handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: true });
		const several = JSON.stringify([manifest, { ...manifest, id: 'other', name: 'other' }]);
		const importing = handlers.importFromJSON({ json: several, downloadPath: join(base, 'new'), overwrite: true, enableSharing: false, enableDownloading: true, acceptUnverified: true });
		while (lishOwnershipUsers('moving') < 2) await Bun.sleep(1);
		release();
		expect(await deleting).toBe(true);
		await importing;
		expect(await moving.catch(error => error.code)).toBe('INTERNAL_ERROR');
		expect(dataServer.get('moving' as never)?.finalDirectory).toBe(join(base, 'new', 'moving'));
		expect(existsSync(join(base, 'moving'))).toBe(false);
	});

	for (const deleteLISH of [true, false]) {
		for (const several of [true, false]) {
			it(`an import of ${several ? 'several' : 'one'} waits for a deletion of ${deleteLISH ? 'the item' : 'its data'} that ends the final move`, async () => {
				const { moving, release } = await heldBeforeCommit();
				const deleting = handlers.delete({ lishID: 'moving', deleteLISH, deleteData: true });
				await Bun.sleep(50);
				const lishs = several ? [manifest, { ...manifest, id: 'other', name: 'other' }] : manifest;
				const importing = handlers.importFromJSON({ json: JSON.stringify(lishs), downloadPath: join(base, 'new'), overwrite: true, enableSharing: false, enableDownloading: true, acceptUnverified: true }).then(
					() => 'imported',
					(error: Error) => error.message
				);
				await Bun.sleep(50);
				release();
				expect(await importing).toBe('imported');
				await deleting;
				expect(await moving).toEqual({ success: false });
				expect(dataServer.get('moving' as never)?.finalDirectory).toBe(join(base, 'new', 'moving'));
			});
		}
	}

	for (const deleteLISH of [true, false]) {
		for (const endsFirst of [true, false]) {
			it(`a deletion of ${deleteLISH ? 'an item' : 'its data'} that fails ${endsFirst ? 'after it turned the final move away' : 'before the final move comes to it'} ${endsFirst ? 'leaves an error with the item' : 'lets the move finish'}`, async () => {
				const { moving, release } = await heldBeforeCommit();
				const failing = Promise.withResolvers<void>();
				const hold = spyOn(dataServer, 'holdChunkFiles').mockImplementationOnce(async () => {
					await failing.promise;
					throw new Error('the disk is gone');
				});
				events.length = 0;
				try {
					const deleting = handlers.delete({ lishID: 'moving', deleteLISH, deleteData: true }).catch(error => error.message);
					await Bun.sleep(50);
					if (endsFirst) {
						release();
						expect(await moving).toEqual({ success: false });
					}
					failing.resolve();
					expect(await deleting).toBe('the disk is gone');
					release();
					expect(await moving).toEqual({ success: !endsFirst });
				} finally {
					failing.resolve();
					release();
					hold.mockRestore();
				}
				const { errorCode } = dataServer.listSummaries().find(({ id }) => id === 'moving')!;
				expect(!!errorCode).toBe(endsFirst);
				expect(events.some(event => event.startsWith('lishs:finalize:error'))).toBe(endsFirst);
				expect(await readFile(join(endsFirst ? temp : base, 'moving', 'payload.bin'), 'utf8')).toBe(PAYLOAD);
				expect(existsSync(join(endsFirst ? base : temp, 'moving'))).toBe(false);
			});
		}
	}

	it('moves data downloaded again once the move of the deleted ones is over', async () => {
		const { moving, release } = await heldBeforeCommit();
		const removal = holdRemovalFrom(join(base, 'moving'));
		try {
			const deleting = handlers.delete({ lishID: 'moving', deleteLISH: false, deleteData: true });
			while (getBusyReason('moving') !== 'deleting') await Bun.sleep(1);
			release();
			await removal.reached;
			expect(await deleting).toBe(true);
			await mkdir(join(temp, 'moving'), { recursive: true });
			await writeFile(join(temp, 'moving', 'payload.bin'), PAYLOAD);
			const second = handlers.finalizeDownloadAdmitted('moving');
			await Bun.sleep(50);
			removal.release();
			expect(await moving).toEqual({ success: false });
			expect(await second).toEqual({ success: true });
			expect(dataServer.get('moving' as never)?.directory).toBe(join(base, 'moving'));
			expect(await readFile(join(base, 'moving', 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		} finally {
			release();
			removal.release();
			await moving.catch(() => {});
		}
	});

	for (const when of ['before', 'after'] as const)
		it(`moves data downloaded again when their deletion fails ${when === 'before' ? 'after' : 'before'} the new move is asked for, during the move of those deleted first`, async () => {
			const { moving, release } = await heldBeforeCommit();
			const removal = holdRemovalFrom(join(base, 'moving'));
			let failing: { mockRestore: () => void } | undefined;
			try {
				const deleting = handlers.delete({ lishID: 'moving', deleteLISH: false, deleteData: true });
				while (getBusyReason('moving') !== 'deleting') await Bun.sleep(1);
				release();
				await removal.reached;
				expect(await deleting).toBe(true);
				await mkdir(join(temp, 'moving'), { recursive: true });
				await writeFile(join(temp, 'moving', 'payload.bin'), PAYLOAD);
				for (let waited = 0; isBusy('moving') && waited < 300; waited++) await Bun.sleep(10);
				let again = when === 'before' ? handlers.finalizeDownloadAdmitted('moving') : undefined;
				failing = spyOn(dataServer, 'holdChunkFiles').mockImplementationOnce(async () => {
					throw new Error('the disk is gone');
				});
				await expect(handlers.delete({ lishID: 'moving', deleteLISH: false, deleteData: true })).rejects.toThrow('the disk is gone');
				again ??= handlers.finalizeDownloadAdmitted('moving');
				await Bun.sleep(20);
				removal.release();
				expect(await moving).toEqual({ success: false });
				expect(await again).toEqual({ success: true });
				expect(dataServer.listSummaries().find(({ id }) => id === 'moving')!.errorCode).toBeUndefined();
				expect(dataServer.get('moving' as never)!.directory).toBe(join(base, 'moving'));
			} finally {
				release();
				removal.release();
				failing?.mockRestore();
				await moving.catch(() => {});
			}
		});

	it('stores no item created from the copy of the old move while that is being removed', async () => {
		const { moving, release } = await heldBeforeCommit();
		const removal = holdRemovalFrom(join(base, 'moving'));
		let creating: Promise<unknown> | undefined;
		try {
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
			release();
			await removal.reached;
			creating = handlers.create({ dataPath: join(base, 'moving'), addToSharing: true, chunkSize: 1024 }, null).then(
				() => 'created',
				error => error.code
			);
			await Promise.race([creating, Bun.sleep(300)]);
			removal.release();
			expect(await creating).not.toBe('created');
			expect(dataServer.list()).toEqual([]);
		} finally {
			release();
			removal.release();
			await Promise.allSettled([moving, creating]);
		}
		expect(existsSync(join(temp, 'moving', 'payload.bin'))).toBe(true);
	});

	it('leaves an item that a download stored without an import after the deletion alone', async () => {
		const { moving, release } = await heldBeforeCommit();
		const directory = join(temp, 'moving');
		try {
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
			dataServer.add({ ...manifest, directory, finalDirectory: join(base, 'other') });
			release();
			expect(await moving).toEqual({ success: false });
			expect(dataServer.get('moving' as never)?.directory).toBe(directory);
			expect(dataServer.listSummaries().filter(({ errorCode }) => errorCode)).toEqual([]);
		} finally {
			release();
			await moving.catch(() => {});
		}
	});

	it('replaces an item added again after a deletion while the move of the deleted one still ends', async () => {
		const { moving, release } = await heldBeforeCommit();
		try {
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
			const again = { enableSharing: false, enableDownloading: true, acceptUnverified: true };
			await handlers.importManifest(manifest, join(base, 'other'), again);
			const { directory } = await handlers.importManifest(manifest, join(base, 'third'), { ...again, overwrite: true });
			expect(dataServer.get('moving' as never)?.directory).toBe(directory);
		} finally {
			release();
			await moving.catch(() => {});
		}
	});

	for (const when of ['before', 'while'] as const) {
		it(`leaves the copy to an item added again without a download ${when} the old move is turned away`, async () => {
			const { moving, release } = await heldBeforeCommit();
			const finalDir = join(base, 'moving');
			const adding = Promise.withResolvers<void>();
			const added = Promise.withResolvers<void>();
			let prepared: { mockRestore: () => void } | undefined;
			try {
				await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
				if (when === 'while') {
					// Its directory is chosen, its item not yet stored.
					const prepare = SafeDataset.prototype.prepare;
					prepared = spyOn(SafeDataset.prototype, 'prepare').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
						adding.resolve();
						await added.promise;
						return prepare.apply(this, args);
					});
				}
				const importing = handlers.importManifest(manifest, base, share);
				if (when === 'while') {
					await adding.promise;
					release();
					await Bun.sleep(100);
					added.resolve();
				}
				await importing;
				for (let waited = 0; (isBusy('moving') || dataServer.isVerifyPending('moving' as never)) && waited < 300; waited++) await Bun.sleep(10);
				release();
				expect(await moving).toEqual({ success: false });
			} finally {
				added.resolve();
				release();
				prepared?.mockRestore();
				await moving.catch(() => {});
			}
			expect(dataServer.get('moving' as never)?.directory).toBe(finalDir);
			expect(dataServer.getMissingChunks('moving' as never)).toEqual([]);
			expect(await readFile(join(finalDir, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
			// A copy made of links takes over the files, one that was written leaves them where they were.
			expect(existsSync(join(temp, 'moving', 'payload.bin'))).toBe(process.platform === 'win32');
			await handlers.move({ lishID: 'moving', newDirectory: join(base, 'elsewhere'), moveData: true });
			expect(await readFile(join(dataServer.get('moving' as never)!.directory!, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		});
	}

	it('leaves the old files as well when another item has its data there', async () => {
		const { moving, release } = await heldBeforeCommit();
		const from = join(temp, 'moving');
		try {
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
			await handlers.importManifest(manifest, base, share);
			dataServer.add({ ...manifest, id: 'other', directory: from });
			release();
			expect(await moving).toEqual({ success: false });
		} finally {
			release();
			await moving.catch(() => {});
		}
		for (const directory of [from, join(base, 'moving')]) expect(await readFile(join(directory, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
	});

	for (const requested of [false, true]) {
		for (const size of [PAYLOAD.length, PAYLOAD.length + 1]) {
			it(`leaves the data that the user kept when an item with ${size === PAYLOAD.length ? 'other content' : 'a file of another size'} is added to the copy a ${requested ? 'requested' : 'final'} move made`, async () => {
				const { moving, release } = await heldBeforeCommit(requested);
				try {
					await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
					await handlers.importManifest({ ...manifest, id: 'other', files: [{ path: 'payload.bin', size, checksums: ['0'.repeat(64)] }] }, base, share);
				} finally {
					release();
					await moving.catch(() => {});
				}
				expect(await readFile(join(temp, 'moving', 'payload.bin'), 'utf8')).toBe(PAYLOAD);
			});
		}
	}

	it('says that the files are missing once an item is pointed at a copy that is being taken back', async () => {
		// As on a disk without links.
		const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockRejectedValue(new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED));
		const { moving, release } = await heldBeforeCommit();
		const removal = holdRemovalFrom(join(base, 'moving'));
		const settled = async (): Promise<void> => {
			for (let waited = 0; (isBusy('other') || dataServer.isVerifyPending('other' as never)) && waited < 300; waited++) await Bun.sleep(10);
		};
		try {
			dataServer.add({ ...manifest, id: 'other', directory: join(temp, 'other') });
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
			release();
			await removal.reached;
			const pointing = handlers.move({ lishID: 'other', newDirectory: base, moveData: false });
			await Promise.race([pointing.then(settled), Bun.sleep(300)]);
			removal.release();
			await pointing;
			await moving;
			await settled();
		} finally {
			release();
			removal.release();
			linking.mockRestore();
			await moving.catch(() => {});
		}
		expect(dataServer.get('other' as never)?.directory).toBe(join(base, 'moving'));
		expect(existsSync(join(base, 'moving', 'payload.bin'))).toBe(false);
		expect(dataServer.getMissingChunks('other' as never)).toHaveLength(1);
	});

	it('leaves a file that the user edits in the copy after its data were deleted', async () => {
		const { moving, release } = await heldBeforeCommit();
		const file = join(base, 'moving', 'payload.bin');
		const adding = Promise.withResolvers<void>();
		const added = Promise.withResolvers<void>();
		const prepare = SafeDataset.prototype.prepare;
		const prepared = spyOn(SafeDataset.prototype, 'prepare').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
			adding.resolve();
			await added.promise;
			return prepare.apply(this, args);
		});
		try {
			const importing = handlers.importManifest({ ...manifest, id: 'other' }, base, share).catch(error => error.message);
			await adding.promise;
			const deleting = handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: true });
			release();
			await Promise.race([deleting, Bun.sleep(300)]);
			await writeFile(file, 'edited by a user');
			added.reject(new Error('not added after all'));
			expect(await importing).toBe('not added after all');
			expect(await deleting).toBe(true);
		} finally {
			added.resolve();
			release();
			prepared.mockRestore();
			await moving.catch(() => {});
		}
		expect(await readFile(file, 'utf8')).toBe('edited by a user');
	});

	for (const how of ['edits', 'replaces'] as const) {
		it(`leaves a file that the user ${how} in the copy while the move waits to remove it`, async () => {
			// As on a disk without links.
			const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockRejectedValue(new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED));
			const { moving, release } = await heldBeforeCommit();
			const file = join(base, 'moving', 'payload.bin');
			const adding = Promise.withResolvers<void>();
			const added = Promise.withResolvers<void>();
			const prepare = SafeDataset.prototype.prepare;
			let prepared: { mockRestore: () => void } | undefined;
			try {
				await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
				prepared = spyOn(SafeDataset.prototype, 'prepare').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
					adding.resolve();
					await added.promise;
					return prepare.apply(this, args);
				});
				const importing = handlers.importManifest({ ...manifest, id: 'other' }, base, share).catch(error => error.message);
				await adding.promise;
				release();
				await Bun.sleep(100);
				if (how === 'replaces') await rm(file);
				await writeFile(file, 'edited by a user');
				added.reject(new Error('not added after all'));
				expect(await importing).toBe('not added after all');
				expect(await moving).toEqual({ success: false });
			} finally {
				added.resolve();
				release();
				prepared?.mockRestore();
				linking.mockRestore();
				await moving.catch(() => {});
			}
			expect(await readFile(file, 'utf8')).toBe('edited by a user');
			expect(await readFile(join(temp, 'moving', 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		});
	}

	for (const place of ['a folder', 'the folder above'] as const) {
		it(`leaves the copy to an item added with its data in ${place} of it`, async () => {
			const { moving, release } = await heldBeforeCommit();
			const finalDir = join(base, 'moving');
			try {
				await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
				if (place === 'a folder') {
					await mkdir(join(finalDir, 'sub'));
					await writeFile(join(finalDir, 'sub', 'own.bin'), PAYLOAD);
					dataServer.add({ ...manifest, id: 'other' as never, files: [{ ...manifest.files![0]!, path: 'own.bin' }], directory: join(finalDir, 'sub') });
				} else dataServer.add({ ...manifest, id: 'other' as never, files: [{ ...manifest.files![0]!, path: 'moving/payload.bin' }], directory: base });
				release();
				expect(await moving).toEqual({ success: false });
			} finally {
				release();
				await moving.catch(() => {});
				dataServer.delete('other' as never);
			}
			expect(await readFile(join(finalDir, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		});
	}

	for (const where of ['over the network', 'where its disk is mounted again'] as const)
		it.skipIf(where === 'over the network' && !existsSync(overNetwork(tmpdir())))(`leaves the copy to an item added in it under its path ${where}`, async () => {
			const { moving, release } = await heldBeforeCommit();
			const finalDir = join(base, 'moving');
			const mounted = where === 'over the network' ? undefined : await mountAgain(base, join(temp, 'mounted'));
			try {
				await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
				dataServer.add({ ...manifest, id: 'other' as never, directory: mounted ? join(temp, 'mounted', 'moving') : overNetwork(finalDir) });
				release();
				expect(await moving).toEqual({ success: false });
			} finally {
				release();
				await moving.catch(() => {});
				mounted?.mockRestore();
				dataServer.delete('other' as never);
			}
			expect(await readFile(join(finalDir, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		});

	it('takes the copy back when another item is stored under a path of another system', async () => {
		const { moving, release } = await heldBeforeCommit();
		const elsewhere = join(temp, 'elsewhere');
		dataServer.add({ ...manifest, id: 'other' as never, directory: elsewhere });
		const root = JSON.stringify({ kind: 'explicit', path: process.platform === 'win32' ? 'films' : 'C:\\films' });
		db.run('INSERT OR REPLACE INTO lishs_roots (lish_id, is_final, root) VALUES (?, 0, ?)', ['other', root]);
		try {
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
			release();
			expect(await moving).toEqual({ success: false });
			expect(existsSync(join(base, 'moving'))).toBe(false);
		} finally {
			release();
			await moving.catch(() => {});
			dataServer.delete('other' as never);
		}
	});

	it('gives another item added in the copy its files when one more is stored under a path of another system', async () => {
		const { moving, release } = await heldBeforeCommit();
		const finalDir = join(base, 'moving');
		dataServer.add({ ...manifest, id: 'elsewhere' as never, directory: join(temp, 'elsewhere') });
		db.run('INSERT OR REPLACE INTO lishs_roots (lish_id, is_final, root) VALUES (?, 0, ?)', ['elsewhere', JSON.stringify({ kind: 'explicit', path: 'films' })]);
		try {
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
			dataServer.add({ ...manifest, id: 'other' as never, directory: finalDir });
			release();
			expect(await moving).toEqual({ success: false });
			expect(await readFile(join(finalDir, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
			// The name it had before the move is of no use to anybody. On Windows a move copies.
			expect(existsSync(join(temp, 'moving', 'payload.bin'))).toBe(process.platform === 'win32');
		} finally {
			release();
			await moving.catch(() => {});
			dataServer.delete('other' as never);
			dataServer.delete('elsewhere' as never);
		}
	});

	it('takes the copy back without waiting for the disk of another item that does not answer', async () => {
		const { moving, release } = await heldBeforeCommit();
		const away = join(temp, 'away');
		await mkdir(away);
		dataServer.add({ ...manifest, id: 'other' as never, directory: join(away, 'films') });
		const disk = silence(away);
		try {
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
			release();
			expect(await Promise.race([moving, Bun.sleep(4_000)])).toEqual({ success: false });
			expect(existsSync(join(base, 'moving'))).toBe(false);
		} finally {
			release();
			disk.answer();
			await moving.catch(() => {});
			dataServer.delete('other' as never);
		}
	});

	for (const [folder, listed] of [
		['moving', 'moving'],
		['moving', 'MOVING/empty'],
		['ΟΔΟΣ', 'οδοσ/empty'],
	] as const)
		it(`leaves the folder ${folder} of the copy to an item added meanwhile that lists nothing but ${listed}`, async () => {
			const { moving, release } = await heldBeforeCommit(false, folder);
			try {
				await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
				dataServer.add({ ...manifest, id: 'other' as never, files: [], directories: [{ path: listed }], directory: base });
				release();
				expect(await moving).toEqual({ success: false });
			} finally {
				release();
				await moving.catch(() => {});
				dataServer.delete('other' as never);
			}
			expect(existsSync(join(base, folder))).toBe(true);
		});

	it('leaves the copy to an item added while the directories of the others are looked up', async () => {
		dataServer.add({ ...manifest, id: 'bystander' as never, directory: join(temp, 'bystander') });
		const { moving, release } = await heldBeforeCommit();
		const finalDir = join(base, 'moving');
		const getDatasets = dataServer.getDatasets.bind(dataServer);
		let added = false;
		const listing = spyOn(dataServer, 'getDatasets').mockImplementation(() => {
			const listed = getDatasets();
			// Stored right after the list was read, while the paths in it are being resolved.
			if (!added) queueMicrotask(() => dataServer.add({ ...manifest, id: 'again' as never, directory: finalDir }));
			added = true;
			return listed;
		});
		try {
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
			release();
			expect(await moving).toEqual({ success: false });
		} finally {
			release();
			await moving.catch(() => {});
			listing.mockRestore();
			dataServer.delete('bystander' as never);
			dataServer.delete('again' as never);
		}
		expect(added).toBe(true);
		expect(await readFile(join(finalDir, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
	});

	it('finds the destination free after a requested move of the deleted LISH took its copy back', async () => {
		const { moving, release } = await heldBeforeCommit(true);
		try {
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
		} finally {
			release();
		}
		expect(await moving.catch(error => error.code)).toBe('INTERNAL_ERROR');
		expect(existsSync(join(base, 'moving'))).toBe(false);
		dataServer.add({ ...manifest, directory: join(temp, 'moving'), chunks: manifest.files![0]!.checksums });
		expect(await handlers.move({ lishID: 'moving', newDirectory: base, moveData: true })).toEqual({ success: true });
		expect(await readFile(join(base, 'moving', 'payload.bin'), 'utf8')).toBe(PAYLOAD);
	});

	it('waits for the copy of the old move to be gone before it takes the same directory', async () => {
		const { moving, release } = await heldBeforeCommit();
		const removing = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const removeFile = SafeDataset.prototype.removeFile;
		const removal = spyOn(SafeDataset.prototype, 'removeFile').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<SafeDataset['removeFile']>) {
			removing.resolve();
			await gate.promise;
			return removeFile.apply(this, args);
		});
		try {
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
			release();
			await removing.promise;
			let imported = false;
			const importing = handlers.importManifest(manifest, base, share).then(() => (imported = true));
			await Bun.sleep(100);
			expect(imported).toBe(false);
			gate.resolve();
			await importing;
			expect(await moving).toEqual({ success: false });
		} finally {
			gate.resolve();
			release();
			removal.mockRestore();
			await moving.catch(() => {});
		}
		expect(existsSync(join(base, 'moving'))).toBe(true);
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
			expect(handlers.list().moving).toEqual(['moving']);
			events.length = 0;
			releaseImport();
			await importing;
			expect(await moving).toEqual({ success: false });
			expect(handlers.list().moving).toEqual([]);
			expect(events.filter(event => event.startsWith('lishs:move:status'))).toHaveLength(1);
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

	/** Store the finished item, start a move of it and keep the move waiting after its commit, while it removes the old copy. */
	async function heldAfterCommit(start: () => Promise<{ success: boolean }>): Promise<{ moving: Promise<{ success: boolean }>; release: () => void }> {
		const tempDir = join(temp, 'moving');
		await mkdir(tempDir);
		await writeFile(join(tempDir, 'payload.bin'), PAYLOAD);
		dataServer.add({ ...manifest, directory: tempDir, finalDirectory: join(base, 'moving'), chunks: manifest.files![0]!.checksums });
		const held = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let committed = false;
		const originalRelocate = dataServer.relocateDataset.bind(dataServer);
		const relocate = spyOn(dataServer, 'relocateDataset').mockImplementationOnce((...args) => {
			originalRelocate(...args);
			committed = true;
		});
		const originalClose = SafeDataset.prototype.close;
		const close = spyOn(SafeDataset.prototype, 'close').mockImplementation(async function (this: SafeDataset) {
			if (committed) {
				committed = false;
				held.resolve();
				await gate.promise;
			}
			return originalClose.call(this);
		});
		const moving = start();
		await held.promise;
		return {
			moving,
			release: () => {
				gate.resolve();
				relocate.mockRestore();
				close.mockRestore();
			},
		};
	}

	const again = { enableSharing: false, enableDownloading: true, acceptUnverified: true };

	for (const kind of ['final', 'requested'] as const) {
		it(`leaves an item added again at the end of a ${kind} move of the deleted one alone`, async () => {
			const { moving, release } = await heldAfterCommit(() => (kind === 'final' ? handlers.finalizeDownloadAdmitted('moving') : handlers.move({ lishID: 'moving', newDirectory: join(base, 'asked'), moveData: true })));
			try {
				await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
				const { directory } = await handlers.importManifest(manifest, join(base, 'other'), again);
				for (let waited = 0; dataServer.isVerifyPending('moving' as never) && waited < 300; waited++) await Bun.sleep(10);
				setBusy('moving', 'verifying');
				events.length = 0;
				expect(handlers.list().moving).toEqual([]);
				release();
				await moving;
				expect(events.filter(event => event.startsWith('lishs:move') || event.startsWith('lishs:finalize'))).toEqual([]);
				expect(getBusyReason('moving')).toBe('verifying');
				expect(dataServer.get('moving' as never)?.directory).toBe(directory);
			} finally {
				release();
				clearBusy('moving');
				await moving.catch(() => {});
			}
		});
	}

	it('reads the manifest once, however many reports of its progress go out', async () => {
		const files = Array.from({ length: 60 }, (_, index) => ({ path: `${index}.bin`, size: PAYLOAD.length, checksums: manifest.files![0]!.checksums }));
		await mkdir(join(temp, 'moving'));
		for (const { path } of files) await writeFile(join(temp, 'moving', path), PAYLOAD);
		dataServer.add({ ...manifest, files, directory: join(temp, 'moving'), finalDirectory: join(base, 'moving'), chunks: manifest.files![0]!.checksums });
		events.length = 0;
		const read = spyOn(dataServer, 'get');
		try {
			expect(await handlers.finalizeDownloadAdmitted('moving')).toEqual({ success: true });
			expect(events.filter(event => event.startsWith('lishs:move:progress')).length).toBeGreaterThan(0);
			expect(read).toHaveBeenCalledTimes(1);
		} finally {
			read.mockRestore();
		}
	});

	it('moves an item added again once the move of the deleted one is over', async () => {
		const { moving, release } = await heldAfterCommit(() => handlers.finalizeDownloadAdmitted('moving'));
		try {
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
			const { directory } = await handlers.importManifest(manifest, join(base, 'other'), again);
			await writeFile(join(directory, 'payload.bin'), PAYLOAD);
			const second = handlers.finalizeDownloadAdmitted('moving');
			await Bun.sleep(50);
			release();
			await moving;
			expect(await second).toEqual({ success: true });
			expect(dataServer.get('moving' as never)?.directory).toBe(join(base, 'other', 'moving'));
			expect(await readFile(join(base, 'other', 'moving', 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		} finally {
			release();
			await moving.catch(() => {});
		}
	});

	for (const outcome of ['succeeds', 'fails', 'fails after the old move ended'] as const) {
		const fails = outcome !== 'succeeds';
		it(`${fails ? 'moves' : 'does not move'} an item added again whose data deletion ${outcome} while its final move waits for the old one`, async () => {
			// Past its commit and with the data closed, so that the deletion need not wait for it.
			const { release: commit, moving } = await heldBeforeCommit();
			const { reached, release } = holdRemovalFrom(join(temp, 'moving'));
			commit();
			await reached;
			const failing = Promise.withResolvers<void>();
			let hold: { mockRestore: () => void } | undefined;
			try {
				await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
				const { directory } = await handlers.importManifest(manifest, join(base, 'other'), again);
				await writeFile(join(directory, 'payload.bin'), PAYLOAD);
				const second = handlers.finalizeDownloadAdmitted('moving');
				expect(handlers.list().moving).toEqual(['moving']);
				events.length = statuses.length = 0;
				if (fails) {
					hold = spyOn(dataServer, 'holdChunkFiles').mockImplementationOnce(async () => {
						await failing.promise;
						throw new Error('the disk is gone');
					});
				}
				const deleting = handlers.delete({ lishID: 'moving', deleteLISH: false, deleteData: true }).catch(error => error.message);
				if (outcome === 'fails after the old move ended') {
					while (getBusyReason('moving') !== 'deleting') await Bun.sleep(1);
					release();
					await moving;
					// The old move is over, yet whether there is anything to move is not known before the deletion ends.
					expect(await Promise.race([second, Bun.sleep(50)])).toBeUndefined();
					expect(events.filter(event => event.startsWith('lishs:finalize'))).toEqual([]);
				}
				failing.resolve();
				expect(await deleting).toBe(fails ? 'the disk is gone' : true);
				release();
				await moving;
				expect(await second).toEqual({ success: fails });
				expect(statuses).toEqual(fails ? [true, false] : [false]);
				expect(events.filter(event => event.startsWith('lishs:finalize:error'))).toEqual([]);
				expect(dataServer.listSummaries().filter(({ errorCode }) => errorCode)).toEqual([]);
				expect(handlers.list().moving).toEqual([]);
				expect(existsSync(join(base, 'other', 'moving', 'payload.bin'))).toBe(fails);
			} finally {
				failing.resolve();
				release();
				hold?.mockRestore();
				await moving.catch(() => {});
			}
		});
	}

	it('says that an item without a final directory does not move once the wait for the old move is over', async () => {
		const { moving, release } = await heldAfterCommit(() => handlers.finalizeDownloadAdmitted('moving'));
		try {
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
			await handlers.importManifest(manifest, join(base, 'other'), share);
			const second = handlers.finalizeDownloadAdmitted('moving');
			expect(handlers.list().moving).toEqual(['moving']);
			statuses.length = 0;
			release();
			await moving;
			expect(await second).toEqual({ success: true });
			expect(statuses).toEqual([false]);
			expect(handlers.list().moving).toEqual([]);
		} finally {
			release();
			await moving.catch(() => {});
		}
	});

	describe('as one of several in a request', () => {
		it('does not move when its data are deleted while its final move waits for a request that then fails', async () => {
			await mkdir(join(temp, 'moving'));
			await writeFile(join(temp, 'moving', 'payload.bin'), PAYLOAD);
			dataServer.add({ ...manifest, directory: join(temp, 'moving'), finalDirectory: join(base, 'moving'), chunks: manifest.files![0]!.checksums });
			dataServer.add({ ...first, directory: join(temp, 'first'), finalDirectory: join(base, 'first') });
			const held = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const destroy = async (): Promise<void> => {
				held.resolve();
				await gate.promise;
				throw new Error('the request fails');
			};
			setActiveDownloadersRef(new Map([['first', { destroy }]]));
			try {
				const importing = batch().catch(error => error.message);
				await held.promise;
				const moving = handlers.finalizeDownloadAdmitted('moving');
				events.length = 0;
				// Whether the deletion waits for the request or not.
				const deleting = handlers.delete({ lishID: 'moving', deleteLISH: false, deleteData: true });
				await Promise.race([deleting, Bun.sleep(100)]);
				gate.resolve();
				expect(await importing).toBe('the request fails');
				expect(await deleting).toBe(true);
				expect(await moving).toEqual({ success: false });
				expect(events.filter(event => event.startsWith('lishs:finalize'))).toEqual([]);
				expect(dataServer.listSummaries().filter(({ errorCode }) => errorCode)).toEqual([]);
			} finally {
				gate.resolve();
				setActiveDownloadersRef(new Map());
			}
		});

		const first: ILISH = { ...manifest, id: 'first', name: 'first' };
		const batch = (options: object = again): Promise<unknown> => handlers.importFromJSON({ json: JSON.stringify([first, manifest]), downloadPath: join(base, 'other'), overwrite: true, ...options });

		it('is refused before any other of them is stored', async () => {
			const { moving, release } = await heldAfterCommit(() => handlers.finalizeDownloadAdmitted('moving'));
			try {
				expect(
					await batch().then(
						() => 'imported',
						error => error.detail
					)
				).toBe('A dataset move is already running: moving');
				expect(dataServer.get('first' as never)).toBeNull();
				// The manifests are not signed; nobody is asked about them for nothing.
				expect(
					await batch({ ...again, acceptUnverified: false }).then(
						() => 'imported',
						error => error.detail
					)
				).toBe('A dataset move is already running: moving');
			} finally {
				release();
				await moving.catch(() => {});
			}
		});

		it('is not listed as moving once it replaced the item whose move waits for the request to end', async () => {
			dataServer.add({ ...manifest, directory: join(temp, 'moving'), finalDirectory: join(base, 'moving'), chunks: manifest.files![0]!.checksums });
			dataServer.add({ ...first, directory: join(temp, 'first'), finalDirectory: join(base, 'first') });
			const held = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			let moving: Promise<{ success: boolean }> | undefined;
			let before: string[] = [];
			// The old download ends just before its item is replaced; the request then goes on with the other one.
			const endDownload = async (): Promise<void> => {
				moving ??= handlers.finalizeDownloadAdmitted('moving');
				before = handlers.list().moving;
			};
			const hold = async (): Promise<void> => {
				held.resolve();
				await gate.promise;
			};
			setActiveDownloadersRef(
				new Map([
					['moving', { destroy: endDownload }],
					['first', { destroy: hold }],
				])
			);
			try {
				const importing = handlers.importFromJSON({ json: JSON.stringify([manifest, first]), downloadPath: join(base, 'other'), overwrite: true, ...again });
				await held.promise;
				expect(before).toEqual(['moving']);
				expect(handlers.list().moving).toEqual([]);
				gate.resolve();
				await importing;
				expect(await moving!).toEqual({ success: false });
			} finally {
				gate.resolve();
				setActiveDownloadersRef(new Map());
			}
		});

		it('is stored although its download ends while an earlier one is being stored', async () => {
			await mkdir(join(temp, 'moving'));
			await writeFile(join(temp, 'moving', 'payload.bin'), PAYLOAD);
			dataServer.add({ ...manifest, directory: join(temp, 'moving'), finalDirectory: join(base, 'moving'), chunks: manifest.files![0]!.checksums });
			dataServer.add({ ...first, directory: join(temp, 'first'), finalDirectory: join(base, 'first') });
			const held = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const destroy = async (): Promise<void> => {
				held.resolve();
				await gate.promise;
			};
			setActiveDownloadersRef(new Map([['first', { destroy }]]));
			try {
				const importing = batch();
				await held.promise;
				const moving = handlers.finalizeDownloadAdmitted('moving');
				await Bun.sleep(50);
				gate.resolve();
				await importing;
				expect(await moving).toEqual({ success: false });
			} finally {
				gate.resolve();
				setActiveDownloadersRef(new Map());
			}
			for (const id of ['first', 'moving']) expect(dataServer.get(id as never)?.finalDirectory).toBe(join(base, 'other', id));
			expect(await readFile(join(temp, 'moving', 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		});
	});
});
