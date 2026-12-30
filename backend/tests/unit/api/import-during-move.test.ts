import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, statSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { setActiveDownloadersRef, setEnableDownloadFn } from '../../../src/api/transfer.ts';
import { SafeDataset, type DatasetRoot } from '../../../src/lish/safe-dataset-files.ts';
import { datasetRootPath } from '../../../src/lish/dataset-root.ts';
import { comparable } from '../../../src/lish/dataset-usage.ts';
import { lishOwnershipUsers } from '../../../src/lish/lish-ownership.ts';
import { clearBusy, getBusyReason, isBusy, setBusy } from '../../../src/api/busy.ts';
import { Utils } from '../../../src/utils.ts';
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
		events.length = 0;
	});

	afterEach(async () => {
		// A verification holds the files open, which Windows does not let go of a directory with.
		for (let waited = 0; dataServer.list().some(({ id }) => isBusy(id)) && waited < 300; waited++) await Bun.sleep(10);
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
		const { prepare, statFile, close, removeFile, removeDirectory } = SafeDataset.prototype;
		const check = (dataset: SafeDataset): void => {
			if ([...open].some(other => other !== dataset && placeOf(other) === placeOf(dataset))) throw Object.assign(new Error('The file is open'), { code: 'EACCES' });
		};
		const spies = [
			spyOn(SafeDataset.prototype, 'prepare').mockImplementation(function (this: SafeDataset, ...args) {
				open.add(this);
				return prepare.apply(this, args);
			}),
			spyOn(SafeDataset.prototype, 'statFile').mockImplementation(function (this: SafeDataset, path) {
				open.add(this);
				return statFile.call(this, path);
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

	/** Keep the next look at a file in the directory waiting, once the item is stored there. */
	function holdLookAt(directory: string): { reached: Promise<void>; release: () => void } {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const statFile = SafeDataset.prototype.statFile;
		let holds = true;
		// Not a spy, as above.
		SafeDataset.prototype.statFile = async function (this: SafeDataset, path) {
			const info = await statFile.call(this, path);
			if (holds && placeOf(this) === directory && dataServer.getDirectory('moving' as never) === directory) {
				holds = false;
				reached.resolve();
				await gate.promise;
			}
			return info;
		};
		return {
			reached: reached.promise,
			release: () => {
				gate.resolve();
				SafeDataset.prototype.statFile = statFile;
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
				// As between two disks: the names of one file are removed one after the other.
				const link = spyOn(SafeDataset.prototype, 'linkFileTo').mockRejectedValue(new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED));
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
					link.mockRestore();
				}
				expect(existsSync(join(base, 'moving'))).toBe(false);
				expect(existsSync(join(temp, 'moving'))).toBe(false);
			});

			it(`${deleteLISH ? 'an item' : 'the data of an item'} deleted while a ${kind} move looks at the new copy leave nothing anywhere`, async () => {
				const allowRemoval = refuseRemovalWhileOpen();
				const link = spyOn(SafeDataset.prototype, 'linkFileTo').mockRejectedValue(new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED));
				const look = holdLookAt(join(base, 'moving'));
				const { moving, release } = await heldBeforeCommit(requested);
				release();
				try {
					await look.reached;
					const deleting = handlers.delete({ lishID: 'moving', deleteLISH, deleteData: true }).catch(error => error.code);
					await Bun.sleep(50);
					look.release();
					expect(await deleting).toBe(true);
				} finally {
					look.release();
					await moving.catch(() => {});
					allowRemoval();
					link.mockRestore();
				}
				expect(existsSync(join(base, 'moving'))).toBe(false);
				expect(existsSync(join(temp, 'moving'))).toBe(false);
			});
		}
	}

	for (const requested of [false, true]) {
		for (const first of ['moving', 'second'] as const) {
			it(`the last of two items deleted while a ${requested ? 'requested' : 'final'} move removes the old copy takes the files away, the ${first === 'moving' ? 'moved' : 'other'} one first`, async () => {
				// As between two disks: the names of one file are removed one after the other.
				const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockRejectedValue(new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED));
				const removal = holdRemovalFrom(join(temp, 'moving'));
				const { moving, release } = await heldBeforeCommit(requested);
				const place = join(base, 'moving');
				release();
				try {
					await removal.reached;
					await handlers.importManifest({ ...manifest, id: 'second' }, base, share);
					expect(await handlers.delete({ lishID: first, deleteLISH: true, deleteData: true })).toBe(true);
					expect(await readFile(join(place, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
					expect(await handlers.delete({ lishID: first === 'moving' ? 'second' : 'moving', deleteLISH: true, deleteData: true })).toBe(true);
					expect(existsSync(place)).toBe(false);
				} finally {
					removal.release();
					await moving.catch(() => {});
					linking.mockRestore();
				}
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
		const moved = moving.catch(error => error.code);
		const deleting = handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: true });
		const several = JSON.stringify([manifest, { ...manifest, id: 'other', name: 'other' }]);
		const importing = handlers.importFromJSON({ json: several, downloadPath: join(base, 'new'), overwrite: true, enableSharing: false, enableDownloading: true, acceptUnverified: true });
		while (lishOwnershipUsers('moving') < 2) await Bun.sleep(1);
		release();
		expect(await deleting).toBe(true);
		await importing;
		expect(await moved).toBe('INTERNAL_ERROR');
		expect(dataServer.get('moving' as never)?.finalDirectory).toBe(join(base, 'new', 'moving'));
		expect(existsSync(join(base, 'moving'))).toBe(false);
	});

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

	it('moves data downloaded again after a deletion that waited for their move', async () => {
		const { moving, release } = await heldBeforeCommit();
		try {
			const deleting = handlers.delete({ lishID: 'moving', deleteLISH: false, deleteData: true });
			await Bun.sleep(50);
			release();
			expect(await deleting).toBe(true);
			expect(await moving).toEqual({ success: false });
			await mkdir(join(temp, 'moving'), { recursive: true });
			await writeFile(join(temp, 'moving', 'payload.bin'), PAYLOAD);
			expect(await handlers.finalizeDownloadAdmitted('moving')).toEqual({ success: true });
			expect(dataServer.get('moving' as never)?.directory).toBe(join(base, 'moving'));
			expect(await readFile(join(base, 'moving', 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		} finally {
			release();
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
			expect(await readFile(join(temp, 'moving', 'payload.bin'), 'utf8')).toBe(PAYLOAD);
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
			expect(await readFile(join(finalDir, place === 'a folder' ? 'sub/own.bin' : 'payload.bin'), 'utf8')).toBe(PAYLOAD);
			// The files of the copy that the item does not have are gone.
			expect(existsSync(join(finalDir, 'payload.bin'))).toBe(place !== 'a folder');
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
		it(`leaves the folder ${folder} of the copy to an item added meanwhile that lists nothing but ${listed}, where the disk takes that for the same folder`, async () => {
			const { moving, release } = await heldBeforeCommit(false, folder);
			const oneFolder = existsSync(join(base, listed.split('/')[0]!));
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
			expect(existsSync(join(base, folder))).toBe(oneFolder);
		});

	it('leaves the copy to an item added while the directories of the others are looked up', async () => {
		dataServer.add({ ...manifest, id: 'bystander' as never, directory: join(temp, 'bystander') });
		const { moving, release } = await heldBeforeCommit();
		const finalDir = join(base, 'moving');
		const getDatasetDirectories = dataServer.getDatasetDirectories.bind(dataServer);
		let added = false;
		const listing = spyOn(dataServer, 'getDatasetDirectories').mockImplementation(() => {
			const listed = getDatasetDirectories();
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

	/** Run `act` once, inside the first look a move takes at the directories of the stored items. */
	function duringLook(act: () => Promise<unknown>): { mockRestore: () => void } {
		const look = dataServer.getDatasetDirectories.bind(dataServer);
		return spyOn(dataServer, 'getDatasetDirectories').mockImplementationOnce(() => {
			const seen = look();
			// The items as they were; the new one comes before the move acts on them.
			void act();
			return seen;
		});
	}

	const whole = async (id: string, directory: string): Promise<void> => {
		for (let waited = 0; (isBusy(id) || dataServer.isVerifyPending(id as never)) && waited < 300; waited++) await Bun.sleep(10);
		expect(dataServer.get(id as never)?.directory).toBe(directory);
		expect(dataServer.getMissingChunks(id as never)).toEqual([]);
		expect(await readFile(join(directory, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
	};

	it('leaves the copy to an item added again while the old move looks at who uses it', async () => {
		const { moving, release } = await heldBeforeCommit();
		let adding: Promise<unknown> | undefined;
		const other = await mkdir(join(temp, 'beside'), { recursive: true });
		dataServer.add({ ...manifest, id: 'beside', name: 'beside', directory: other! });
		const look = duringLook(() => (adding = handlers.importManifest(manifest, base, share)));
		try {
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
			release();
			expect(await moving).toEqual({ success: false });
			await adding;
		} finally {
			release();
			look.mockRestore();
			await moving.catch(() => {});
		}
		await whole('moving', join(base, 'moving'));
	});

	for (const kind of ['final', 'requested'] as const) {
		const start = (): Promise<{ success: boolean }> => (kind === 'final' ? handlers.finalizeDownloadAdmitted('moving') : handlers.move({ lishID: 'moving', newDirectory: join(base, 'asked'), moveData: true }));
		const store = async (): Promise<void> => {
			await mkdir(join(temp, 'moving'));
			await writeFile(join(temp, 'moving', 'payload.bin'), PAYLOAD);
			dataServer.add({ ...manifest, directory: join(temp, 'moving'), finalDirectory: join(base, 'moving'), chunks: manifest.files![0]!.checksums });
		};

		it(`leaves the old directory of a ${kind} move to an item added there before it is removed`, async () => {
			await store();
			let adding: Promise<unknown> | undefined;
			const look = duringLook(async () => {
				adding = handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false }).then(() => handlers.importManifest(manifest, temp, share));
			});
			try {
				// The item that was to move is gone, and the copy made for it goes too.
				if (kind === 'final') expect(await start()).toEqual({ success: false });
				else await expect(start()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
				await adding;
			} finally {
				look.mockRestore();
			}
			await whole('moving', join(temp, 'moving'));
			expect(existsSync(kind === 'final' ? join(base, 'moving') : join(base, 'asked', 'moving'))).toBe(false);
		});

		for (const other of ['deleted', 'moved'] as const) {
			it(`leaves no old copy after a ${kind} move of an item whose files another one has that is ${other} meanwhile`, async () => {
				await store();
				dataServer.add({ ...manifest, id: 'other', name: 'other', directory: join(temp, 'moving'), chunks: manifest.files![0]!.checksums });
				let leaving: Promise<unknown> | undefined;
				const originalBinding = SafeDataset.prototype.assertPathBinding;
				const binding = spyOn(SafeDataset.prototype, 'assertPathBinding').mockImplementation(async function (this: SafeDataset) {
					const selection = (this as unknown as { selection?: DatasetRoot }).selection;
					// Asked for the copy right before the commit, when who else uses the old files is known.
					if (!leaving && selection && datasetRootPath(selection).startsWith(base) && existsSync(join(datasetRootPath(selection), 'payload.bin'))) {
						leaving = other === 'deleted' ? handlers.delete({ lishID: 'other', deleteLISH: true, deleteData: true }) : handlers.move({ lishID: 'other', newDirectory: join(base, 'elsewhere'), moveData: true });
						await Promise.race([leaving, Bun.sleep(300)]);
					}
					return originalBinding.call(this);
				});
				try {
					expect(await start()).toEqual({ success: true });
					expect(leaving).toBeDefined();
					await leaving;
				} finally {
					binding.mockRestore();
				}
				expect(existsSync(join(temp, 'moving', 'payload.bin'))).toBe(false);
				if (other === 'moved') expect(await readFile(join(base, 'elsewhere', 'other', 'payload.bin'), 'utf8')).toBe(PAYLOAD);
			});
		}

		for (const [where, second] of [
			['in the same directory', 'payload.bin'],
			['under a second name', 'linked.bin'],
		] as const) {
			it(`moves two items with one file ${where} at once, the first by a ${kind} move`, async () => {
				await store();
				if (second === 'linked.bin') await link(join(temp, 'moving', 'payload.bin'), join(temp, 'moving', second));
				dataServer.add({ ...manifest, id: 'other', name: 'other', files: [{ ...manifest.files![0]!, path: second }], directory: join(temp, 'moving'), finalDirectory: join(base, 'other'), chunks: manifest.files![0]!.checksums });
				const originalStat = SafeDataset.prototype.statFile;
				// Slow enough for the two to be in the middle of each other's work.
				const slow = spyOn(SafeDataset.prototype, 'statFile').mockImplementation(async function (this: SafeDataset, path) {
					const info = await originalStat.call(this, path);
					await Bun.sleep(5);
					return info;
				});
				try {
					expect(await Promise.all([start(), handlers.finalizeDownloadAdmitted('other')])).toEqual([{ success: true }, { success: true }]);
				} finally {
					slow.mockRestore();
				}
				expect(await readFile(join(kind === 'final' ? join(base, 'moving') : join(base, 'asked', 'moving'), 'payload.bin'), 'utf8')).toBe(PAYLOAD);
				expect(await readFile(join(base, 'other', second), 'utf8')).toBe(PAYLOAD);
				expect(existsSync(join(temp, 'moving'))).toBe(false);
				expect(dataServer.listSummaries().filter(({ errorCode }) => errorCode)).toEqual([]);
			});
		}

		it(`deletes an item with its data while another one with the same file under a second name goes through a ${kind} move`, async () => {
			await store();
			await mkdir(join(temp, 'other'));
			await link(join(temp, 'moving', 'payload.bin'), join(temp, 'other', 'linked.bin'));
			dataServer.add({ ...manifest, id: 'other', name: 'other', files: [{ ...manifest.files![0]!, path: 'linked.bin' }], directory: join(temp, 'other'), chunks: manifest.files![0]!.checksums });
			const originalStat = SafeDataset.prototype.statFile;
			const slow = spyOn(SafeDataset.prototype, 'statFile').mockImplementation(async function (this: SafeDataset, path) {
				const info = await originalStat.call(this, path);
				await Bun.sleep(5);
				return info;
			});
			try {
				const moving = start();
				await Bun.sleep(15);
				expect(await Promise.all([moving, handlers.delete({ lishID: 'other', deleteLISH: true, deleteData: true })])).toEqual([{ success: true }, true]);
			} finally {
				slow.mockRestore();
			}
			expect(await readFile(join(kind === 'final' ? join(base, 'moving') : join(base, 'asked', 'moving'), 'payload.bin'), 'utf8')).toBe(PAYLOAD);
			expect(existsSync(join(temp, 'other'))).toBe(false);
		});

		for (const deleteLISH of [true, false]) {
			for (const when of ['at its start', 'while it copies', 'when it is about to end'] as const) {
				it(`leaves no data anywhere when ${deleteLISH ? 'an item' : 'the data of an item'} are deleted during its own ${kind} move, ${when}`, async () => {
					await store();
					let deleting: Promise<boolean> | undefined;
					const begin = (): void => void (deleting ??= handlers.delete({ lishID: 'moving', deleteLISH, deleteData: true }));
					const originalStat = SafeDataset.prototype.statFile;
					const originalBinding = SafeDataset.prototype.assertPathBinding;
					const target = kind === 'final' ? join(base, 'moving') : join(base, 'asked', 'moving');
					const slow = spyOn(SafeDataset.prototype, 'statFile').mockImplementation(async function (this: SafeDataset, path) {
						if (when === 'while it copies' && existsSync(join(target, 'payload.bin'))) begin();
						const info = await originalStat.call(this, path);
						await Bun.sleep(5);
						return info;
					});
					const binding = spyOn(SafeDataset.prototype, 'assertPathBinding').mockImplementation(async function (this: SafeDataset) {
						// Asked of the copy right before the commit, and of the source right after it.
						if (when === 'when it is about to end' && existsSync(join(target, 'payload.bin')) && dataServer.getDirectory('moving' as never) === target) begin();
						return originalBinding.call(this);
					});
					try {
						const moving = start().catch(() => {});
						if (when === 'at its start') {
							await Bun.sleep(8);
							begin();
						}
						await moving;
						expect(deleting).toBeDefined();
						expect(await deleting).toBe(true);
					} finally {
						slow.mockRestore();
						binding.mockRestore();
					}
					expect(existsSync(join(temp, 'moving', 'payload.bin'))).toBe(false);
					expect(existsSync(join(target, 'payload.bin'))).toBe(false);
					expect(dataServer.get('moving' as never) === null).toBe(deleteLISH);
					expect(dataServer.listSummaries().filter(({ errorCode }) => errorCode)).toEqual([]);
				});
			}
		}

		it(`removes the old files of a ${kind} move beside those of another item in the same directory`, async () => {
			await store();
			await writeFile(join(temp, 'moving', 'other.bin'), PAYLOAD);
			dataServer.add({ ...manifest, id: 'beside', name: 'beside', files: [{ ...manifest.files![0]!, path: 'other.bin' }], directory: join(temp, 'moving') });
			expect(await start()).toEqual({ success: true });
			expect(existsSync(join(temp, 'moving', 'payload.bin'))).toBe(false);
			expect(await readFile(join(temp, 'moving', 'other.bin'), 'utf8')).toBe(PAYLOAD);
		});

		it(`leaves the old files of a ${kind} move that another item has too, also from a directory above`, async () => {
			await store();
			dataServer.add({ ...manifest, id: 'above', name: 'above', files: [{ ...manifest.files![0]!, path: 'moving/payload.bin' }], directory: temp });
			expect(await start()).toEqual({ success: true });
			expect(await readFile(join(temp, 'moving', 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		});

		for (const how of ['within one disk', 'between two disks'] as const) {
			it(`removes only the files of a ${kind} move that no other item has ${how}`, async () => {
				const linking =
					how === 'within one disk'
						? undefined
						: spyOn(SafeDataset.prototype, 'linkFileTo').mockImplementation(async () => {
								throw new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED);
							});
				const file = manifest.files![0]!;
				const dir = join(temp, 'moving');
				const paths = ['all/a', 'all/b', 'all/c', 'own/d'];
				const target = kind === 'final' ? join(base, 'moving') : join(base, 'asked', 'moving');
				for (const path of paths) {
					await mkdir(join(dir, path, '..'), { recursive: true });
					await writeFile(join(dir, path), PAYLOAD);
				}
				dataServer.add({ ...manifest, files: paths.map(path => ({ ...file, path })), directories: [{ path: 'all' }, { path: 'own' }], directory: dir, finalDirectory: join(base, 'moving'), chunks: file.checksums });
				dataServer.add({ ...manifest, id: 'second', name: 'second', files: [{ ...file, path: 'all/c' }], directories: [{ path: 'all' }], directory: dir });
				try {
					expect(await start()).toEqual({ success: true });
				} finally {
					linking?.mockRestore();
				}
				expect(paths.filter(path => existsSync(join(dir, path)))).toEqual(['all/c']);
				expect(existsSync(join(dir, 'own'))).toBe(false);
				for (const path of paths) expect(await readFile(join(target, path), 'utf8')).toBe(PAYLOAD);
				// A file with two names could be neither written to nor moved again.
				expect((await stat(join(dir, 'all/c'))).nlink).toBe(1);
				expect(events.filter(event => event.startsWith('lishs:move:cleanup'))).toEqual([]);
				expect(await handlers.move({ lishID: 'second', newDirectory: join(base, 'second'), moveData: true })).toEqual({ success: true });
				expect(existsSync(dir)).toBe(false);
			});
		}

		it(`tells the files of a ${kind} move from those of an item whose directory differs in case only`, async () => {
			await store();
			const other = join(temp, 'MOVING');
			const sameDirectory = existsSync(other);
			if (!sameDirectory) await mkdir(other);
			await writeFile(join(other, 'payload.bin'), PAYLOAD);
			dataServer.add({ ...manifest, id: 'case', name: 'case', directory: other });
			expect(await start()).toEqual({ success: true });
			expect(existsSync(join(temp, 'moving'))).toBe(sameDirectory);
			expect(await readFile(join(other, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		});

		for (const when of ['before', 'while'] as const) {
			it(`creates no item from files that a ${kind} move removes, when asked ${when} it removes them`, async () => {
				await store();
				await writeFile(join(temp, 'moving', 'left.bin'), PAYLOAD);
				dataServer.add({ ...manifest, id: 'beside', name: 'beside', directory: join(temp, 'beside') });
				const removing = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				const create = (): Promise<{ lishID: string }> => handlers.create({ dataPath: join(temp, 'moving'), addToSharing: true }, null);
				let creating: Promise<{ lishID: string }> | undefined;
				const look = when === 'before' ? duringLook(async () => void (creating = create())) : undefined;
				const removeFile = SafeDataset.prototype.removeFile;
				const removal = spyOn(SafeDataset.prototype, 'removeFile').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<SafeDataset['removeFile']>) {
					removing.resolve();
					await gate.promise;
					return removeFile.apply(this, args);
				});
				const moving = start();
				try {
					if (when === 'while') {
						await removing.promise;
						creating = create();
						await Bun.sleep(100);
					}
					gate.resolve();
					expect(await moving).toEqual({ success: true });
					const { lishID } = await creating!;
					const created = dataServer.get(lishID as never)!;
					expect(created.files!.map(({ path }) => path).sort()).toEqual(when === 'before' ? ['left.bin', 'payload.bin'] : ['left.bin']);
					for (const { path } of created.files!) expect(await readFile(join(created.directory!, path), 'utf8')).toBe(PAYLOAD);
				} finally {
					gate.resolve();
					look?.mockRestore();
					removal.mockRestore();
					await moving.catch(() => {});
					await creating?.catch(() => {});
				}
			});
		}
	}

	it('does not keep a deletion in the old directory waiting while the files are copied', async () => {
		const source = join(temp, 'moving');
		await mkdir(source);
		for (const path of ['payload.bin', 'other.bin']) await writeFile(join(source, path), PAYLOAD);
		dataServer.add({ ...manifest, directory: source, chunks: manifest.files![0]!.checksums });
		dataServer.add({ ...manifest, id: 'beside', name: 'beside', files: [{ ...manifest.files![0]!, path: 'other.bin' }], directory: source });
		// The disk turns out to have no links only once the first one is tried.
		const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockRejectedValue(new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED));
		const copying = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const openFile = SafeDataset.prototype.openFile;
		const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
			if (args[1] !== 'read') {
				copying.resolve();
				await gate.promise;
			}
			return openFile.apply(this, args);
		});
		const moving = handlers.move({ lishID: 'moving', newDirectory: base, moveData: true });
		let deleting: Promise<unknown> | undefined;
		try {
			await copying.promise;
			deleting = handlers.delete({ lishID: 'beside', deleteLISH: true, deleteData: true });
			expect(await Promise.race([deleting, Bun.sleep(3000)])).toBe(true);
			gate.resolve();
			expect(await moving).toEqual({ success: true });
		} finally {
			gate.resolve();
			await Promise.allSettled([moving, deleting]);
			opening.mockRestore();
			linking.mockRestore();
		}
		expect(existsSync(source)).toBe(false);
	});

	for (const kind of ['final', 'requested'] as const) {
		for (const how of ['within one disk', 'between two disks'] as const) {
			const paths = ['a.bin', 'b.bin', 'c.bin'];
			const several: ILISH = { ...manifest, files: paths.map(path => ({ ...manifest.files![0]!, path })) };
			const target = (): string => (kind === 'final' ? base : join(base, 'asked'));
			const start = (): Promise<unknown> => (kind === 'final' ? handlers.finalizeDownloadAdmitted('moving') : handlers.move({ lishID: 'moving', newDirectory: target(), moveData: true }));
			/** Store an item of three files and have links refused when the move is to copy. */
			const store = async (): Promise<{ mockRestore: () => void } | undefined> => {
				await mkdir(join(temp, 'moving'));
				for (const path of paths) await writeFile(join(temp, 'moving', path), PAYLOAD);
				dataServer.add({ ...several, directory: join(temp, 'moving'), finalDirectory: join(base, 'moving'), chunks: several.files![0]!.checksums });
				if (how === 'within one disk') return undefined;
				return spyOn(SafeDataset.prototype, 'linkFileTo').mockImplementation(async () => {
					throw new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED);
				});
			};

			it(`gives an item added again during a ${kind} move ${how} the whole copy, which can be moved on`, async () => {
				const refusing = await store();
				const held = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				const wait = async (path: string): Promise<void> => {
					if (path !== 'b.bin') return;
					held.resolve();
					await gate.promise;
				};
				const linkFileTo = SafeDataset.prototype.linkFileTo;
				const linking = refusing
					? undefined
					: spyOn(SafeDataset.prototype, 'linkFileTo').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['linkFileTo']>) {
							await wait(args[0]);
							return linkFileTo.apply(this, args);
						});
				const openFile = SafeDataset.prototype.openFile;
				const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
					if (args[1] !== 'read') await wait(args[0]);
					return openFile.apply(this, args);
				});
				const moving = start().catch(error => error);
				const place = join(target(), 'moving');
				try {
					await held.promise;
					await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
					await handlers.importManifest(several, target(), share);
					for (let waited = 0; dataServer.isVerifyPending('moving' as never) && waited < 300; waited++) await Bun.sleep(10);
					expect(dataServer.getMissingChunks('moving' as never).length).toBeGreaterThan(0);
					gate.resolve();
					await moving;
				} finally {
					gate.resolve();
					opening.mockRestore();
					linking?.mockRestore();
					refusing?.mockRestore();
					await moving;
				}
				for (let waited = 0; dataServer.getMissingChunks('moving' as never).length > 0 && waited < 300; waited++) await Bun.sleep(10);
				expect(dataServer.getMissingChunks('moving' as never)).toEqual([]);
				for (const path of paths) {
					expect(await readFile(join(place, path), 'utf8')).toBe(PAYLOAD);
					expect(await readFile(join(temp, 'moving', path), 'utf8')).toBe(PAYLOAD);
					expect((await stat(join(place, path))).nlink).toBe(1);
				}
				for (let waited = 0; isBusy('moving') && waited < 300; waited++) await Bun.sleep(10);
				expect(await handlers.move({ lishID: 'moving', newDirectory: join(base, 'further'), moveData: true })).toEqual({ success: true });
				expect(existsSync(place)).toBe(false);
			});

			for (const ends of ['is over', 'fails'] as const)
				it(`leaves alone the files an item added during a ${kind} move ${how} is being verified from, until the move ${ends}`, async () => {
					const refusing = await store();
					const [source, place] = [join(temp, 'moving'), join(target(), 'moving')];
					// Two of the files stay for this one, so the move copies them.
					if (ends === 'is over') dataServer.add({ ...several, id: 'staying', name: 'staying', files: several.files!.slice(0, 2), directory: source });
					const [writing, verifying, ending] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
					const [write, verify, end] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
					let added = false;
					const { openFile, assertPathBinding, prepare, close } = SafeDataset.prototype;
					const spies = [
						spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
							if (ends === 'is over' && !added && placeOf(this) === place && args[0] === 'a.bin' && args[1] !== 'read') {
								writing.resolve();
								await write.promise;
							}
							return openFile.apply(this, args);
						}),
						// Asked of the copy right before the commit.
						spyOn(SafeDataset.prototype, 'assertPathBinding').mockImplementation(async function (this: SafeDataset) {
							if (ends === 'fails' && !added && placeOf(this) === place) {
								writing.resolve();
								await write.promise;
							}
							return assertPathBinding.call(this);
						}),
						// The verification remembers here which files it is to read.
						spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
							await prepare.apply(this, args);
							if (!('id' in args[0]) || args[0].id !== 'second' || !dataServer.get('second' as never)) return;
							verifying.resolve();
							await verify.promise;
						}),
						// The last thing of a move, whether it succeeded or not.
						spyOn(SafeDataset.prototype, 'close').mockImplementation(async function (this: SafeDataset) {
							if (added && placeOf(this) === source) {
								ending.resolve();
								await end.promise;
							}
							return close.call(this);
						}),
					];
					const moving = start().catch(error => error);
					try {
						await writing.promise;
						await handlers.importManifest({ ...several, id: 'second' }, target(), share);
						await verifying.promise;
						if (ends === 'fails') await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
						added = true;
						write.resolve();
						await ending.promise;
						verify.resolve();
						for (let waited = 0; dataServer.isVerifyPending('second' as never) && waited < 300; waited++) await Bun.sleep(10);
						end.resolve();
						if (ends === 'is over') expect(await moving).toEqual({ success: true });
						else expect(await moving).not.toEqual({ success: true });
					} finally {
						for (const gate of [write, verify, end]) gate.resolve();
						await moving;
						for (const spy of spies) spy.mockRestore();
						refusing?.mockRestore();
					}
					for (let waited = 0; isBusy('second') && waited < 300; waited++) await Bun.sleep(10);
					expect(dataServer.listSummaries().filter(({ errorCode }) => errorCode)).toEqual([]);
					expect(handlers.list().uploadEnabled).toContain('second');
					expect(dataServer.getMissingChunks('second' as never)).toEqual([]);
					for (const directory of [source, place])
						for (const path of directory === source && ends === 'is over' ? paths.slice(0, 2) : paths) {
							expect(await readFile(join(directory, path), 'utf8')).toBe(PAYLOAD);
							expect((await stat(join(directory, path))).nlink).toBe(1);
						}
				});

			it(`keeps the file a ${kind} move ${how} has written when an item added with it is deleted with its data`, async () => {
				const refusing = await store();
				const place = join(target(), 'moving');
				const held = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				const openFile = SafeDataset.prototype.openFile;
				const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
					if (args[0] === 'b.bin' && existsSync(join(place, 'a.bin'))) {
						held.resolve();
						await gate.promise;
					}
					return openFile.apply(this, args);
				});
				// A linked file is opened only to be verified, which a requested move leaves out.
				const linkFileTo = SafeDataset.prototype.linkFileTo;
				const linking = refusing
					? undefined
					: spyOn(SafeDataset.prototype, 'linkFileTo').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['linkFileTo']>) {
							if (args[0] === 'b.bin') {
								held.resolve();
								await gate.promise;
							}
							return linkFileTo.apply(this, args);
						});
				const moving = start().catch(error => error);
				let deleting: Promise<unknown> | undefined;
				try {
					await held.promise;
					await handlers.importManifest({ ...manifest, id: 'part', name: 'moving', files: [several.files![0]!] }, target(), share);
					deleting = handlers.delete({ lishID: 'part', deleteLISH: true, deleteData: true });
					// The deletion of a linked file waits for the move.
					await Promise.race([deleting, Bun.sleep(300)]);
					gate.resolve();
					expect(await moving).toEqual({ success: true });
					expect(await deleting).toBe(true);
				} finally {
					gate.resolve();
					await Promise.allSettled([moving, deleting]);
					opening.mockRestore();
					linking?.mockRestore();
					refusing?.mockRestore();
				}
				for (const path of paths) expect(await readFile(join(place, path), 'utf8')).toBe(PAYLOAD);
				expect(existsSync(join(temp, 'moving'))).toBe(false);
			});

			it(`has a ${kind} move ${how} write only once a deletion in its destination is over`, async () => {
				const refusing = await store();
				const place = join(target(), 'moving');
				dataServer.addDataset({ ...manifest, id: 'above', files: [{ ...manifest.files![0]!, path: 'moving/a.bin' }], directory: target() }, { kind: 'explicit', path: target() });
				await mkdir(target(), { recursive: true });
				const held = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				const prepare = SafeDataset.prototype.prepare;
				let calls = 0;
				const preparing = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
					// The first one finds out what the files are, the second one begins to remove them.
					if (++calls === 2) {
						held.resolve();
						await gate.promise;
					}
					return prepare.apply(this, args);
				});
				const deleting = handlers.delete({ lishID: 'above', deleteLISH: true, deleteData: true });
				let moving: Promise<unknown> | undefined;
				try {
					await held.promise;
					moving = start().catch(error => error);
					await Promise.race([moving, Bun.sleep(300)]);
					expect(existsSync(place)).toBe(false);
					gate.resolve();
					expect(await deleting).toBe(true);
					expect(await moving).toEqual({ success: true });
				} finally {
					gate.resolve();
					await Promise.allSettled([moving, deleting]);
					preparing.mockRestore();
					refusing?.mockRestore();
				}
				for (const path of paths) expect(await readFile(join(place, path), 'utf8')).toBe(PAYLOAD);
			});

			it(`has a ${kind} move ${how} wait for a deletion in its destination that has yet to ask who uses the files`, async () => {
				const refusing = await store();
				const place = join(target(), 'moving');
				await mkdir(place, { recursive: true });
				await writeFile(join(place, 'payload.bin'), PAYLOAD);
				dataServer.add({ ...manifest, id: 'before', directory: place, chunks: manifest.files![0]!.checksums });
				const gate = Promise.withResolvers<void>();
				const written = Promise.withResolvers<void>();
				const writing = spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async () => {
					written.resolve();
					await gate.promise;
				});
				const creating = handlers.create({ dataPath: place, lishFile: join(base, 'new.lish') }, null);
				await written.promise;
				const claimed = Promise.withResolvers<void>();
				const getDatasetRoot = dataServer.getDatasetRoot.bind(dataServer);
				let asked = 0;
				const looking = spyOn(dataServer, 'getDatasetRoot').mockImplementation((...args: Parameters<DataServer['getDatasetRoot']>) => {
					// The first time to find the files, the second time once the place is claimed.
					if (args[0] === 'before' && ++asked === 2) claimed.resolve();
					return getDatasetRoot(...args);
				});
				const deleting = handlers.delete({ lishID: 'before', deleteLISH: true, deleteData: true });
				let moving: Promise<unknown> | undefined;
				try {
					await claimed.promise;
					moving = start().catch(error => error);
					await Promise.race([moving, Bun.sleep(300)]);
					gate.resolve();
					expect(await moving).toEqual({ success: true });
					expect(await deleting).toBe(true);
				} finally {
					gate.resolve();
					await Promise.allSettled([creating, deleting, moving]);
					for (const spy of [writing, looking]) spy.mockRestore();
					refusing?.mockRestore();
				}
				expect((await readdir(place)).sort()).toEqual(paths);
			});

			it(`leaves no file in the destination of a ${kind} move ${how} that is refused while the item there is deleted`, async () => {
				const refusing = await store();
				const place = join(target(), 'moving');
				await mkdir(place, { recursive: true });
				await writeFile(join(place, 'a.bin'), PAYLOAD);
				dataServer.add({ ...manifest, id: 'before', files: [several.files![0]!], directory: place, chunks: manifest.files![0]!.checksums });
				const held = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				const close = SafeDataset.prototype.close;
				const closing = spyOn(SafeDataset.prototype, 'close').mockImplementation(async function (this: SafeDataset) {
					// The directory above is opened right before the destination is made.
					if (placeOf(this) === target()) {
						held.resolve();
						await gate.promise;
					}
					return close.call(this);
				});
				const moving = start().catch(error => error);
				let deleting: Promise<unknown> | undefined;
				try {
					await held.promise;
					deleting = handlers.delete({ lishID: 'before', deleteLISH: true, deleteData: true });
					await Promise.race([deleting, Bun.sleep(300)]);
					gate.resolve();
					if (kind === 'final') expect(await moving).toEqual({ success: false });
					else expect(await moving).toMatchObject({ code: 'FS_ALREADY_EXISTS' });
					expect(await deleting).toBe(true);
				} finally {
					gate.resolve();
					await Promise.allSettled([moving, deleting]);
					closing.mockRestore();
					refusing?.mockRestore();
				}
				expect(existsSync(place)).toBe(false);
				for (const path of paths) expect(await readFile(join(temp, 'moving', path), 'utf8')).toBe(PAYLOAD);
			});

			it(`can repeat a ${kind} move ${how} that had no space for the copy of a file another item has`, async () => {
				const refusing = await store();
				dataServer.add({ ...several, id: 'other', name: 'other', files: [several.files![1]!], directory: join(temp, 'moving') });
				const openFile = SafeDataset.prototype.openFile;
				let full = true;
				const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
					if (full && args[0] === 'b.bin' && args[1] !== 'read') throw new CodedError(ErrorCodes.DISK_FULL);
					return openFile.apply(this, args);
				});
				const place = join(target(), 'moving');
				try {
					const failed = await start().catch(error => error);
					expect(failed).not.toEqual({ success: true });
					expect(existsSync(place)).toBe(false);
					for (const path of paths) expect((await stat(join(temp, 'moving', path))).nlink).toBe(1);
					full = false;
					expect(await start()).toEqual({ success: true });
				} finally {
					opening.mockRestore();
					refusing?.mockRestore();
				}
				for (const path of paths) expect(await readFile(join(place, path), 'utf8')).toBe(PAYLOAD);
				expect(paths.filter(path => existsSync(join(temp, 'moving', path)))).toEqual(['b.bin']);
			});
		}
	}

	for (const sharing of [false, true])
		it(`an import over an item that is being moved, into the directory it leaves${sharing ? ' and shares' : ''}, ends the move and keeps the files`, async () => {
			const paths = ['a.bin', 'b.bin', 'c.bin'];
			const several: ILISH = { ...manifest, files: paths.map(path => ({ ...manifest.files![0]!, path })) };
			const source = join(temp, 'moving');
			await mkdir(source);
			for (const path of paths) await writeFile(join(source, path), PAYLOAD);
			dataServer.add({ ...several, directory: source, chunks: manifest.files![0]!.checksums });
			if (sharing) dataServer.add({ ...several, id: 'other', name: 'other', files: [several.files![2]!], directory: source, chunks: manifest.files![0]!.checksums });
			const [held, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const { linkFileTo, openFile } = SafeDataset.prototype;
			const wait = async (path: string): Promise<void> => {
				if (path !== 'b.bin') return;
				held.resolve();
				await gate.promise;
			};
			const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['linkFileTo']>) {
				await wait(args[0]);
				return linkFileTo.apply(this, args);
			});
			const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
				if (args[1] !== 'read') await wait(args[0]);
				return openFile.apply(this, args);
			});
			const moving = handlers.move({ lishID: 'moving', newDirectory: join(base, 'asked'), moveData: true }).catch(error => error);
			let importing: Promise<unknown> | undefined;
			try {
				await held.promise;
				importing = handlers.importManifest(several, temp, { enableSharing: false, enableDownloading: false, acceptUnverified: true, overwrite: true });
				await Promise.race([importing, Bun.sleep(300)]);
				gate.resolve();
				expect(await moving).toMatchObject({ detail: 'Dataset changed while its move was in progress' });
				await importing;
			} finally {
				gate.resolve();
				await Promise.allSettled([moving, importing]);
				opening.mockRestore();
				linking.mockRestore();
			}
			for (let waited = 0; (isBusy('moving') || dataServer.isVerifyPending('moving' as never)) && waited < 300; waited++) await Bun.sleep(10);
			expect(dataServer.get('moving' as never)?.directory).toBe(source);
			expect(dataServer.getMissingChunks('moving' as never)).toEqual([]);
			expect(existsSync(join(base, 'asked', 'moving'))).toBe(false);
			for (const path of paths) expect((await stat(join(source, path))).nlink).toBe(1);
		});

	it.skipIf(process.platform === 'win32')('a move that finds a linked file of another item in its place says that it exists', async () => {
		const source = join(temp, 'moving');
		const place = join(base, 'asked');
		await mkdir(source);
		for (const path of ['a.bin', 'b.bin']) await writeFile(join(source, path), PAYLOAD);
		const [first, second] = ['a.bin', 'b.bin'].map(path => ({ ...manifest.files![0]!, path }));
		dataServer.add({ ...manifest, files: [first!, second!], directory: source, chunks: manifest.files![0]!.checksums });
		dataServer.add({ ...manifest, id: 'other', name: 'other', files: [first!], directory: source });
		const linkFileTo = SafeDataset.prototype.linkFileTo;
		const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<SafeDataset['linkFileTo']>) {
			await linkFileTo.apply(this, args);
			await writeFile(join(temp, 'elsewhere'), 'of another item');
			await link(join(temp, 'elsewhere'), join(place, 'a.bin'));
		});
		try {
			await expect(handlers.move({ lishID: 'moving', newDirectory: place, moveData: true, createSubdirectory: false })).rejects.toMatchObject({ code: 'FS_ALREADY_EXISTS' });
		} finally {
			linking.mockRestore();
		}
		expect(dataServer.get('moving' as never)?.directory).toBe(source);
		expect(await readdir(place)).toEqual(['a.bin']);
		expect(await readFile(join(place, 'a.bin'), 'utf8')).toBe('of another item');
	});

	it.skipIf(process.platform === 'win32')('a move that finds a linked file of another item in the place of its second copy says that it exists', async () => {
		const source = join(temp, 'moving');
		const place = join(base, 'asked');
		await mkdir(source);
		for (const path of ['a.bin', 'b.bin']) await writeFile(join(source, path), PAYLOAD);
		const files = ['a.bin', 'b.bin'].map(path => ({ ...manifest.files![0]!, path }));
		dataServer.add({ ...manifest, files, directory: source, chunks: manifest.files![0]!.checksums });
		dataServer.add({ ...manifest, id: 'other', name: 'other', files, directory: source });
		const openFile = SafeDataset.prototype.openFile;
		const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
			const file = await openFile.apply(this, args);
			if (args[1] === 'create') {
				await writeFile(join(temp, 'elsewhere'), 'of another item');
				await link(join(temp, 'elsewhere'), join(place, 'b.bin'));
			}
			return file;
		});
		try {
			await expect(handlers.move({ lishID: 'moving', newDirectory: place, moveData: true, createSubdirectory: false })).rejects.toMatchObject({ code: 'FS_ALREADY_EXISTS' });
		} finally {
			opening.mockRestore();
		}
		expect(dataServer.get('moving' as never)?.directory).toBe(source);
		expect(await readdir(place)).toEqual(['b.bin']);
		expect(await readFile(join(place, 'b.bin'), 'utf8')).toBe('of another item');
	});

	it('a move that fails leaves the file another one put in the same directory before it', async () => {
		const [place, source, elsewhere] = [join(base, 'asked'), join(temp, 'moving'), join(temp, 'other')];
		for (const directory of [place, source, elsewhere]) await mkdir(directory);
		for (const path of ['a.bin', 'b.bin']) await writeFile(join(source, path), PAYLOAD);
		await writeFile(join(elsewhere, 'a.bin'), PAYLOAD);
		const [first, second] = ['a.bin', 'b.bin'].map(path => ({ ...manifest.files![0]!, path }));
		dataServer.add({ ...manifest, files: [first!, second!], directory: source, chunks: first!.checksums });
		dataServer.add({ ...manifest, id: 'other', name: 'other', files: [first!], directory: elsewhere, chunks: first!.checksums });
		const move = (lishID: string): Promise<unknown> => handlers.move({ lishID, newDirectory: place, moveData: true, createSubdirectory: false }).catch(error => error);
		const [looked, checked] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let other: Promise<unknown> | undefined;
		const prepare = SafeDataset.prototype.prepare;
		// Both see the directory empty. The other one ends right after this one has found none of its files there.
		const preparing = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
			const id = args[1]?.exclusive && 'id' in args[0] ? args[0].id : undefined;
			if (id === 'other') {
				looked.resolve();
				await checked.promise;
			}
			if (id === 'moving') await Promise.race([looked.promise, Bun.sleep(1000)]);
			await prepare.apply(this, args);
			if (id !== 'moving') return;
			checked.resolve();
			await Promise.race([other, Bun.sleep(1000)]);
		});
		try {
			const moving = move('moving');
			other = move('other');
			const ends = await Promise.all([moving, other]);
			expect(ends.filter(end => (end as { success?: boolean }).success)).toHaveLength(1);
		} finally {
			checked.resolve();
			preparing.mockRestore();
		}
		for (const { id, files } of dataServer.list()) {
			const directory = dataServer.getDirectory(id)!;
			for (const { path } of files!) expect(await readFile(join(directory, path), 'utf8')).toBe(PAYLOAD);
		}
	});

	it.skipIf(process.platform === 'win32')('a move that fails leaves none of its files to another one that is to make the same', async () => {
		const place = join(base, 'asked');
		const files = ['a.bin', 'b.bin'].map(path => ({ ...manifest.files![0]!, path }));
		for (const id of ['moving', 'other']) {
			await mkdir(join(temp, id));
			for (const { path } of files) await writeFile(join(temp, id, path), PAYLOAD);
			dataServer.add({ ...manifest, id, name: id, files, directory: join(temp, id), chunks: files[0]!.checksums });
		}
		const [met, failed] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const sources: SafeDataset[] = [];
		const linkFileTo = SafeDataset.prototype.linkFileTo;
		// Both see the directory empty. The first one puts one file there and fails, and only then the other one goes on.
		const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['linkFileTo']>) {
			if (!sources.includes(this)) sources.push(this);
			if (this !== sources[0]) {
				met.resolve();
				await failed.promise;
			} else if (args[0] === 'b.bin') throw new Error('input/output error');
			else await Promise.race([met.promise, Bun.sleep(1000)]);
			return linkFileTo.apply(this, args);
		});
		const moves = ['moving', 'other'].map(lishID => handlers.move({ lishID, newDirectory: place, moveData: true, createSubdirectory: false }).catch(error => error));
		try {
			expect(await Promise.race(moves)).toMatchObject({ message: 'input/output error' });
			failed.resolve();
			expect(await Promise.all(moves)).toContainEqual({ success: true });
		} finally {
			failed.resolve();
			await Promise.all(moves);
			linking.mockRestore();
		}
	});

	for (const [what, content, stays] of [
		['another program wrote', 'text of the user', true],
		['another program wrote with the size that is listed', 'x'.repeat(2 * PAYLOAD.length), true],
		['another program has written a part of', PAYLOAD, true],
		['has the beginning of a download', PAYLOAD + '\0'.repeat(PAYLOAD.length), false],
		['a download has begun to fill with zeros', '\0'.repeat(PAYLOAD.length + 1), false],
		['a download has only made', '', false],
		['has a finished download', PAYLOAD.repeat(2), false],
		['has a finished download by the path where its disk is mounted again', PAYLOAD.repeat(2), false],
	] as const)
		it(`a move that fails ${stays ? 'leaves' : 'removes'} a file that ${what} before an item left it to the move`, async () => {
			const mounted = what.endsWith('mounted again') ? await mountAgain(base, join(temp, 'mounted')) : undefined;
			const [source, elsewhere, place] = [join(temp, 'moving'), join(temp, 'other'), join(base, 'asked')];
			for (const directory of [source, elsewhere]) await mkdir(directory);
			const { size, checksums } = manifest.files![0]!;
			const files = ['a.bin', 'b.bin'].map(path => ({ path, size: 2 * size, checksums: [...checksums, ...checksums] }));
			for (const { path } of files) {
				await writeFile(join(source, path), PAYLOAD.repeat(2));
				// A file with a second name is copied.
				await link(join(source, path), join(temp, `second-${path}`));
			}
			dataServer.add({ ...manifest, chunkSize: size, files, directory: source, chunks: checksums });
			dataServer.add({ ...manifest, id: 'other', name: 'other', chunkSize: size, files, directory: elsewhere });
			const openFile = SafeDataset.prototype.openFile;
			const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
				if (args[0] !== 'a.bin' || args[1] !== 'write') return openFile.apply(this, args);
				await handlers.move({ lishID: 'other', newDirectory: mounted ? join(temp, 'mounted', 'asked') : place, createSubdirectory: false, moveData: false });
				for (let waited = 0; isBusy('other') && waited < 300; waited++) await Bun.sleep(10);
				await writeFile(join(place, 'b.bin'), content);
				expect(await handlers.delete({ lishID: 'other', deleteLISH: true, deleteData: true })).toBe(true);
				throw new Error('input/output error');
			});
			try {
				await expect(handlers.move({ lishID: 'moving', newDirectory: place, moveData: true, createSubdirectory: false })).rejects.toThrow('input/output error');
			} finally {
				opening.mockRestore();
				mounted?.mockRestore();
			}
			expect(await readdir(place).catch(() => [])).toEqual(stays ? ['b.bin'] : []);
			if (stays) expect(await readFile(join(place, 'b.bin'), 'utf8')).toBe(content);
		});

	for (const [what, then, content] of [
		['the user puts in the place of one that an item has left to it', 'replaced', 'text of the user'],
		['the user writes over one that an item has left to it', 'written', 'text of the user'],
		['an item that is taken off the list with its data kept has downloaded', 'downloaded', PAYLOAD],
	] as const)
		it(`a move that fails before it has copied anything leaves only the file ${what}`, async () => {
			const [source, elsewhere, place] = [join(temp, 'moving'), join(temp, 'other'), join(base, 'asked')];
			for (const directory of [source, elsewhere]) await mkdir(directory);
			const files = ['a.bin', 'b.bin', 'c.bin'].map(path => ({ ...manifest.files![0]!, path }));
			for (const { path } of files) {
				await writeFile(join(source, path), PAYLOAD);
				// A file with a second name is copied.
				await link(join(source, path), join(temp, `second-${path}`));
			}
			dataServer.add({ ...manifest, files, directory: source, chunks: files[0]!.checksums });
			dataServer.add({ ...manifest, id: 'other', name: 'other', files, directory: elsewhere });
			const openFile = SafeDataset.prototype.openFile;
			const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
				if (args[0] !== 'a.bin' || args[1] !== 'write') return openFile.apply(this, args);
				await handlers.move({ lishID: 'other', newDirectory: place, createSubdirectory: false, moveData: false });
				for (let waited = 0; isBusy('other') && waited < 300; waited++) await Bun.sleep(10);
				expect(await handlers.delete({ lishID: 'other', deleteLISH: then !== 'downloaded', deleteData: true })).toBe(true);
				await writeFile(join(then === 'replaced' ? temp : place, 'b.bin'), content);
				if (then === 'replaced') await rename(join(temp, 'b.bin'), join(place, 'b.bin'));
				if (then === 'downloaded') expect(await handlers.delete({ lishID: 'other', deleteLISH: true, deleteData: false })).toBe(true);
				throw new Error('input/output error');
			});
			try {
				await expect(handlers.move({ lishID: 'moving', newDirectory: place, moveData: true, createSubdirectory: false })).rejects.toThrow('input/output error');
			} finally {
				opening.mockRestore();
			}
			expect(await readdir(place)).toEqual(['b.bin']);
			expect(await readFile(join(place, 'b.bin'), 'utf8')).toBe(content);
		});

	for (const then of ['its own move fails', 'an old move of its ID ends', 'it is deleted'] as const)
		it(`an item imported to the destination of a running move is settled when ${then}`, async () => {
			const file = manifest.files![0]!;
			const source = join(temp, 'moving');
			await mkdir(source);
			for (const path of ['a.bin', 'b.bin']) await writeFile(join(source, path), PAYLOAD);
			dataServer.add({ ...manifest, files: ['a.bin', 'b.bin'].map(path => ({ ...file, path })), directory: source, chunks: file.checksums });
			const part = { ...manifest, id: 'part', files: [{ ...file, path: 'b.bin' }] };
			const importing = (): Promise<unknown> => handlers.importManifest(part, base, { enableSharing: false, enableDownloading: false, acceptUnverified: true });
			const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockRejectedValue(new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED));
			const [held, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const [oldHeld, oldGate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const openFile = SafeDataset.prototype.openFile;
			const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
				if (args[1] !== 'read' && args[0] === 'a.bin') {
					held.resolve();
					await gate.promise;
				}
				if (args[1] !== 'read' && placeOf(this) === join(base, 'old', 'moving')) {
					oldHeld.resolve();
					await oldGate.promise;
				}
				return openFile.apply(this, args);
			});
			const running: Promise<unknown>[] = [];
			let holding: { mockRestore: () => void } | undefined;
			try {
				if (then === 'an old move of its ID ends') {
					const old = join(temp, 'old');
					await mkdir(old);
					await writeFile(join(old, 'b.bin'), PAYLOAD);
					dataServer.add({ ...part, directory: old, chunks: file.checksums });
					running.push(handlers.move({ lishID: 'part', newDirectory: join(base, 'old'), moveData: true }).catch(() => {}));
					await oldHeld.promise;
					await handlers.delete({ lishID: 'part', deleteLISH: true, deleteData: false });
				}
				const moving = handlers.move({ lishID: 'moving', newDirectory: base, moveData: true });
				running.push(moving);
				await held.promise;
				await importing();
				for (let waited = 0; dataServer.isVerifyPending('part' as never) && waited < 300; waited++) await Bun.sleep(10);
				expect(dataServer.getMissingChunks('part' as never)).toHaveLength(1);
				let own: Promise<unknown> | undefined;
				// The own move goes on only after the one it waited for has looked at what arrived.
				const hold = dataServer.holdChunkFiles.bind(dataServer);
				holding = spyOn(dataServer, 'holdChunkFiles').mockImplementation(async lishID => {
					if (lishID === ('part' as never) && then === 'its own move fails') await moving.then(() => Bun.sleep(50));
					return hold(lishID);
				});
				if (then !== 'an old move of its ID ends') {
					await mkdir(join(base, 'taken', 'moving'), { recursive: true });
					running.push((own = handlers.move({ lishID: 'part', newDirectory: join(base, 'taken'), moveData: true }).catch(error => error.code)));
					await Bun.sleep(50);
				}
				if (then === 'it is deleted') {
					const removing = handlers.delete({ lishID: 'part', deleteLISH: true, deleteData: true });
					running.push(removing);
					expect(await Promise.race([removing, Bun.sleep(3000)])).toBe(true);
				}
				gate.resolve();
				expect(await moving).toEqual({ success: true });
				if (then === 'its own move fails') expect(await own).toBe('FS_ALREADY_EXISTS');
				oldGate.resolve();
				await Promise.all(running);
			} finally {
				gate.resolve();
				oldGate.resolve();
				await Promise.allSettled(running);
				holding?.mockRestore();
				opening.mockRestore();
				linking.mockRestore();
			}
			if (then === 'it is deleted') return;
			for (let waited = 0; dataServer.getMissingChunks('part' as never).length > 0 && waited < 300; waited++) await Bun.sleep(10);
			expect(dataServer.getMissingChunks('part' as never)).toEqual([]);
		});

	it('does not verify an item that is being deleted when a move that wrote to its files fails', async () => {
		const file = manifest.files![0]!;
		const source = join(temp, 'moving');
		await mkdir(source);
		for (const path of ['a.bin', 'b.bin']) await writeFile(join(source, path), PAYLOAD);
		dataServer.add({ ...manifest, files: ['a.bin', 'b.bin'].map(path => ({ ...file, path })), directory: source, chunks: file.checksums });
		const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockRejectedValue(new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED));
		const [held, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const openFile = SafeDataset.prototype.openFile;
		const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
			if (args[1] !== 'read' && args[0] === 'b.bin') {
				held.resolve();
				await gate.promise;
				throw Object.assign(new Error('disk is full'), { code: 'ENOSPC' });
			}
			return openFile.apply(this, args);
		});
		const verifying = spyOn(dataServer, 'setVerifyPending');
		const running: Promise<unknown>[] = [];
		let removal: { mockRestore: () => void } | undefined;
		try {
			const moving = handlers.move({ lishID: 'moving', newDirectory: base, moveData: true }).catch(error => error);
			running.push(moving);
			await held.promise;
			await handlers.importManifest({ ...manifest, id: 'part', files: [{ ...file, path: 'a.bin' }] }, base, { enableSharing: false, enableDownloading: false, acceptUnverified: true });
			for (let waited = 0; (isBusy('part') || dataServer.isVerifyPending('part' as never)) && waited < 300; waited++) await Bun.sleep(10);
			verifying.mockClear();
			const removeFile = SafeDataset.prototype.removeFile;
			let deleting: Promise<unknown> | undefined;
			// The move looks at its copy once it knows which files are used, and leaves this one to the item that is deleted right after.
			opening.mockImplementation(function (this: SafeDataset, ...args) {
				if (!deleting) running.push((deleting = handlers.delete({ lishID: 'part', deleteLISH: true, deleteData: true })));
				return openFile.apply(this, args);
			});
			let isSlow = false;
			removal = spyOn(SafeDataset.prototype, 'removeFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['removeFile']>) {
				if (!isBusy('moving')) {
					isSlow = true;
					await Bun.sleep(100);
				}
				return removeFile.apply(this, args);
			});
			gate.resolve();
			expect(await moving).toMatchObject({ code: 'ENOSPC' });
			expect(await deleting).toBe(true);
			expect(isSlow).toBe(true);
			expect(verifying.mock.calls.filter(([id, pending]) => (id as string) === 'part' && pending)).toEqual([]);
		} finally {
			gate.resolve();
			await Promise.allSettled(running);
			removal?.mockRestore();
			verifying.mockRestore();
			opening.mockRestore();
			linking.mockRestore();
		}
		expect(existsSync(join(base, 'moving'))).toBe(false);
	});

	it('moves an item on from the destination of a running move only once its files are written there', async () => {
		const file = manifest.files![0]!;
		const source = join(temp, 'moving');
		await mkdir(source);
		for (const path of ['a.bin', 'b.bin']) await writeFile(join(source, path), PAYLOAD);
		dataServer.add({ ...manifest, files: ['a.bin', 'b.bin'].map(path => ({ ...file, path })), directory: source, chunks: file.checksums });
		const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockRejectedValue(new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED));
		const [held, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const openFile = SafeDataset.prototype.openFile;
		const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
			if (args[0] === 'a.bin' && args[1] !== 'read') {
				held.resolve();
				await gate.promise;
			}
			return openFile.apply(this, args);
		});
		const moving = handlers.move({ lishID: 'moving', newDirectory: base, moveData: true });
		let onward: Promise<unknown> | undefined;
		try {
			await held.promise;
			await handlers.importManifest({ ...manifest, id: 'part', files: [{ ...file, path: 'b.bin' }] }, base, { enableSharing: false, enableDownloading: false, acceptUnverified: true });
			for (let waited = 0; isBusy('part') && waited < 300; waited++) await Bun.sleep(10);
			onward = handlers.move({ lishID: 'part', newDirectory: join(base, 'onward'), moveData: true });
			await Promise.race([onward, Bun.sleep(300)]);
			gate.resolve();
			expect(await Promise.all([moving, onward])).toEqual([{ success: true }, { success: true }]);
		} finally {
			gate.resolve();
			await Promise.allSettled([moving, onward]);
			opening.mockRestore();
			linking.mockRestore();
		}
		for (let waited = 0; (isBusy('part') || dataServer.isVerifyPending('part' as never)) && waited < 300; waited++) await Bun.sleep(10);
		expect(dataServer.getMissingChunks('part' as never)).toEqual([]);
		expect(await readFile(join(base, 'onward', 'moving', 'b.bin'), 'utf8')).toBe(PAYLOAD);
		for (const path of ['a.bin', 'b.bin']) expect(await readFile(join(base, 'moving', path), 'utf8')).toBe(PAYLOAD);
	});

	it.skipIf(process.platform === 'win32')('can move on an item whose files kept a second name because there was no space to copy them', async () => {
		await mkdir(join(temp, 'moving'));
		await writeFile(join(temp, 'moving', 'payload.bin'), PAYLOAD);
		dataServer.add({ ...manifest, directory: join(temp, 'moving'), chunks: manifest.files![0]!.checksums });
		const asked = join(base, 'asked');
		const linkFileTo = SafeDataset.prototype.linkFileTo;
		let importing: Promise<unknown> | undefined;
		const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<SafeDataset['linkFileTo']>) {
			await linkFileTo.apply(this, args);
			// Added to the destination over the item being moved, which is not removed first.
			importing = handlers.importManifest(manifest, asked, { enableSharing: false, enableDownloading: false, acceptUnverified: true, overwrite: true });
			await importing;
		});
		const openFile = SafeDataset.prototype.openFile;
		const full = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
			if (args[1] === 'create') throw new CodedError(ErrorCodes.DISK_FULL);
			return openFile.apply(this, args);
		});
		try {
			await handlers.move({ lishID: 'moving', newDirectory: asked, moveData: true }).catch(() => {});
			await importing;
		} finally {
			full.mockRestore();
			linking.mockRestore();
		}
		const place = join(asked, 'moving');
		expect(dataServer.get('moving' as never)?.directory).toBe(place);
		expect((await stat(join(place, 'payload.bin'))).nlink).toBe(2);
		for (let waited = 0; isBusy('moving') && waited < 300; waited++) await Bun.sleep(10);
		expect(await handlers.move({ lishID: 'moving', newDirectory: join(base, 'further'), moveData: true })).toEqual({ success: true });
		expect(existsSync(place)).toBe(false);
		for (const path of [join(base, 'further', 'moving', 'payload.bin'), join(temp, 'moving', 'payload.bin')]) {
			expect(await readFile(path, 'utf8')).toBe(PAYLOAD);
			expect((await stat(path)).nlink).toBe(1);
		}
	});

	describe.skipIf(process.platform === 'win32')('a failed move whose linked files an item in the destination uses', () => {
		const parts = [0, 4, 8, 12].map(at => PAYLOAD.slice(at, at + 4));
		const small: ILISH = { ...manifest, chunkSize: 4, files: [{ ...manifest.files![0]!, checksums: parts.map(part => new Bun.CryptoHasher('sha256').update(part).digest('hex')) }] };
		let source: string;
		let place: string;

		beforeEach(async () => {
			[source, place] = [join(temp, 'moving'), join(base, 'moving')];
			await mkdir(source);
			await writeFile(join(source, 'payload.bin'), PAYLOAD);
			dataServer.add({ ...small, directory: source, chunks: small.files![0]!.checksums });
		});

		/** Move the item, and before its commit run `before` and fail. Every write but the first one of a new file in the source waits for `write`. */
		async function failedMove(before: () => Promise<unknown>, write: () => Promise<unknown>): Promise<unknown> {
			const { assertPathBinding, openFile } = SafeDataset.prototype;
			let failed = false;
			const binding = spyOn(SafeDataset.prototype, 'assertPathBinding').mockImplementation(async function (this: SafeDataset) {
				if (!failed && placeOf(this) === place) {
					failed = true;
					await before();
					throw new CodedError(ErrorCodes.IO_NOT_FOUND);
				}
				return assertPathBinding.call(this);
			});
			const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, path, mode) {
				const file = await openFile.call(this, path, mode);
				if (mode === 'create' && placeOf(this) === source) {
					const original = file.write.bind(file);
					file.write = async (buffer, position) => {
						if (position > 0) await write();
						return original(buffer, position);
					};
				}
				return file;
			});
			try {
				return await handlers.move({ lishID: 'moving', newDirectory: base, moveData: true }).catch(error => error.code);
			} finally {
				binding.mockRestore();
				opening.mockRestore();
			}
		}
		const settled = async (): Promise<void> => {
			for (let waited = 0; dataServer.list().some(({ id }) => isBusy(id) || dataServer.isVerifyPending(id as never)) && waited < 300; waited++) await Bun.sleep(10);
		};

		for (const how of ['created from', 'imported to'] as const)
			for (const when of ['before the move fails', 'while it copies'] as const)
				it(`lets an item ${how} the source, asked ${when}, find the whole files there`, async () => {
					const add = (): Promise<{ lishID?: string }> => (how === 'created from' ? handlers.create({ dataPath: source, addToSharing: true, chunkSize: 4 }, null) : handlers.importManifest({ ...small, id: 'late' }, temp, share).then(() => ({ lishID: 'late' })));
					let adding: Promise<{ lishID?: string }> | undefined;
					let seen: string | undefined;
					expect(
						await failedMove(
							async () => {
								await handlers.importManifest({ ...small, id: 'arrived' }, base, share);
								if (when === 'before the move fails') adding = add();
								await Bun.sleep(50);
								await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
							},
							async () => {
								if (seen !== undefined) return;
								seen = await readFile(join(source, 'payload.bin'), 'utf8').catch(error => error.code);
								adding ??= add();
								// Time for it to look at the files, if it is let to them.
								await Promise.race([adding, Bun.sleep(300)]);
							}
						)
					).toBe('IO_NOT_FOUND');
					const { lishID } = await adding!;
					await settled();
					expect(seen).toBe(PAYLOAD);
					expect(dataServer.get(lishID as never)!.files!.map(({ path, size }) => ({ path, size }))).toEqual([{ path: 'payload.bin', size: PAYLOAD.length }]);
					for (const id of [lishID, 'arrived']) expect(dataServer.getMissingChunks(id as never)).toEqual([]);
					expect(dataServer.listSummaries().filter(({ errorCode }) => errorCode)).toEqual([]);
					for (const directory of [source, place]) {
						expect(await readdir(directory)).toEqual(['payload.bin']);
						expect(await readFile(join(directory, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
						expect((await stat(join(directory, 'payload.bin'))).nlink).toBe(1);
					}
				});

		it('does not disturb a verification of the item that was to move', async () => {
			const [prepared, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const prepare = SafeDataset.prototype.prepare;
			// The verification remembers here which files it is to read.
			const preparing = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
				await prepare.apply(this, args);
				if (placeOf(this) !== source || !args[1] || 'reserve' in args[1]) return;
				prepared.resolve();
				await gate.promise;
			});
			try {
				const failed = failedMove(
					async () => {
						await handlers.importManifest({ ...small, id: 'arrived' }, base, share);
						for (let waited = 0; dataServer.isVerifyPending('arrived' as never) && waited < 300; waited++) await Bun.sleep(10);
						await handlers.verify({ lishID: 'moving' });
						await prepared.promise;
					},
					async () => {}
				);
				await prepared.promise;
				await Promise.race([failed, Bun.sleep(300)]);
				gate.resolve();
				expect(await failed).toBe('IO_NOT_FOUND');
			} finally {
				gate.resolve();
				preparing.mockRestore();
			}
			await settled();
			expect(dataServer.listSummaries().filter(({ errorCode }) => errorCode)).toEqual([]);
			expect(dataServer.getMissingChunks('moving' as never)).toEqual([]);
			for (const directory of [source, place]) expect((await stat(join(directory, 'payload.bin'))).nlink).toBe(1);
		});

		for (const when of ['before the move fails', 'while it copies'] as const)
			it(`copies nothing more once the data are deleted ${when}`, async () => {
				let deleting: Promise<boolean> | undefined;
				let writes = 0;
				const remove = (): void => void (deleting ??= handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: true }));
				await failedMove(
					async () => {
						await handlers.importManifest({ ...small, id: 'arrived' }, base, share);
						if (when === 'before the move fails') remove();
					},
					async () => {
						writes++;
						remove();
					}
				);
				expect(await deleting).toBe(true);
				await settled();
				expect(writes).toBe(when === 'before the move fails' ? 0 : 1);
				expect(existsSync(source)).toBe(false);
				expect(await readdir(place)).toEqual(['payload.bin']);
				expect(await readFile(join(place, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
				expect((await stat(join(place, 'payload.bin'))).nlink).toBe(1);
				expect(dataServer.getMissingChunks('arrived' as never)).toEqual([]);
			});

		it('leaves the source as it was when there is no space for a whole copy', async () => {
			await failedMove(
				() => handlers.importManifest({ ...small, id: 'arrived' }, base, share),
				async () => {
					throw new CodedError(ErrorCodes.DISK_FULL);
				}
			);
			await settled();
			for (const directory of [source, place]) {
				expect(await readdir(directory)).toEqual(['payload.bin']);
				expect(await readFile(join(directory, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
			}
		});

		it('keeps no copy for a creation from the destination, which waits for the move and finds nothing', async () => {
			let creating: Promise<unknown> | undefined;
			const failed = failedMove(
				async () => void (creating = handlers.create({ dataPath: place, addToSharing: true }, null).catch(error => error.code)),
				async () => {}
			);
			expect(await failed).toBe('IO_NOT_FOUND');
			expect(await creating).toBe('ENOENT');
			expect(existsSync(place)).toBe(false);
			expect(await readdir(source)).toEqual(['payload.bin']);
			expect(await readFile(join(source, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		});
	});

	it('lets an item waiting for the old files in when the move fails before its commit', async () => {
		await mkdir(join(temp, 'moving'));
		await writeFile(join(temp, 'moving', 'payload.bin'), PAYLOAD);
		dataServer.add({ ...manifest, directory: join(temp, 'moving'), finalDirectory: join(base, 'moving'), chunks: manifest.files![0]!.checksums });
		let creating: Promise<{ lishID: string }> | undefined;
		const binding = SafeDataset.prototype.assertPathBinding;
		const failing = spyOn(SafeDataset.prototype, 'assertPathBinding').mockImplementationOnce(async function (this: SafeDataset) {
			await binding.call(this);
			creating = handlers.create({ dataPath: join(temp, 'moving'), addToSharing: true }, null);
			await Bun.sleep(100);
			throw new CodedError(ErrorCodes.LISH_UNSAFE_PATH);
		});
		try {
			expect(await handlers.finalizeDownloadAdmitted('moving')).toEqual({ success: false });
			const { lishID } = await creating!;
			expect(dataServer.get(lishID as never)?.directory).toBe(join(temp, 'moving'));
		} finally {
			failing.mockRestore();
			await creating?.catch(() => {});
		}
		expect(await readFile(join(temp, 'moving', 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		expect(dataServer.get('moving' as never)?.directory).toBe(join(temp, 'moving'));
	});

	it('leaves the copy to an item that was pointed to it', async () => {
		// A copy that is a second name of the old file is refused as a place for an item.
		const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockImplementation(async () => {
			throw new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED);
		});
		const { moving, release } = await heldBeforeCommit();
		const finalDir = join(base, 'moving');
		dataServer.add({ ...manifest, id: 'pointed', name: 'pointed', directory: join(temp, 'elsewhere') });
		try {
			await handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: false });
			const pointing = handlers.move({ lishID: 'pointed', newDirectory: finalDir, createSubdirectory: false, moveData: false });
			release();
			expect(await moving).toEqual({ success: false });
			await pointing;
		} finally {
			release();
			linking.mockRestore();
			await moving.catch(() => {});
		}
		expect(dataServer.get('pointed' as never)?.directory).toBe(finalDir);
		expect(await readFile(join(finalDir, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
	});

	it('ends two moves at once, each into the directory the user chose for the other', async () => {
		const [one, two] = [join(base, 'one'), join(base, 'two')];
		for (const [id, directory] of Object.entries({ one, two })) {
			await mkdir(directory);
			await writeFile(join(directory, 'payload.bin'), PAYLOAD);
			dataServer.addDataset({ ...manifest, id, name: `from ${id}`, directory, chunks: manifest.files![0]!.checksums }, { kind: 'explicit', path: directory });
		}
		const move = (lishID: string, newDirectory: string): Promise<unknown> => handlers.move({ lishID, newDirectory, moveData: true });
		expect(await Promise.all([move('one', two), move('two', one)])).toEqual([{ success: true }, { success: true }]);
		expect(await readdir(one)).toEqual(['from two']);
		expect(await readdir(two)).toEqual(['from one']);
	});

	for (const what of ['deleted', 'moved', 'verified', 'sent to a peer'] as const) {
		it(`an item can be ${what} while a move removes the old copy of a file they share under two names`, async () => {
			const chunk = new Uint8Array(1024 * 1024);
			const checksum = new Bun.CryptoHasher('sha256').update(chunk).digest('hex');
			const count = 64;
			const large: ILISH = { ...manifest, chunkSize: chunk.length, files: [{ path: 'payload.bin', size: count * chunk.length, checksums: Array(count).fill(checksum) }] };
			const [own, other] = [join(temp, 'moving'), join(temp, 'other')];
			for (const directory of [own, other]) await mkdir(directory);
			await writeFile(join(own, 'payload.bin'), new Uint8Array(count * chunk.length));
			await link(join(own, 'payload.bin'), join(other, 'linked.bin'));
			dataServer.add({ ...large, directory: own, chunks: [checksum] });
			dataServer.add({ ...large, id: 'other', name: 'other', files: [{ ...large.files![0]!, path: 'linked.bin' }], directory: other, chunks: [checksum] });
			const use = async (): Promise<unknown> => {
				if (what === 'deleted') return handlers.delete({ lishID: 'other', deleteLISH: true, deleteData: true });
				if (what === 'moved') return handlers.move({ lishID: 'other', newDirectory: join(base, 'asked'), moveData: true });
				if (what === 'sent to a peer') return dataServer.getChunk('other' as never, checksum as never);
				await handlers.verify({ lishID: 'other' });
				for (let waited = 0; isBusy('other') && waited < 300; waited++) await Bun.sleep(10);
				return dataServer.isVerifyPending('other' as never);
			};
			let used: Promise<unknown> | undefined;
			const removeFile = SafeDataset.prototype.removeFile;
			const removal = spyOn(SafeDataset.prototype, 'removeFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['removeFile']>) {
				if (process.platform === 'win32' && placeOf(this) === own && !used) {
					// One worker looks at the files of a disk one after another, so the only time for others is before the last question.
					const [path, identity, guard, confirm] = args;
					return removeFile.call(this, path, identity, guard, async () => {
						used = use().catch(error => error);
						// A peer gets a file that is being removed only once that is over.
						await Promise.race([used, Bun.sleep(2000)]);
						await confirm?.();
					});
				}
				let removed = false;
				const removing = removeFile.apply(this, args).finally(() => (removed = true));
				if (placeOf(this) === own && !used) {
					// The name is put aside before the content is looked at.
					while (!removed && existsSync(join(own, 'payload.bin'))) await new Promise(setImmediate);
					used = use().catch(error => error);
				}
				return removing;
			});
			try {
				expect(await handlers.move({ lishID: 'moving', newDirectory: base, moveData: true })).toEqual({ success: true });
				const outcome = await used;
				if (what === 'sent to a peer') expect(outcome).toEqual(chunk);
				else expect(outcome).toEqual({ deleted: true, moved: { success: true }, verified: false }[what]);
			} finally {
				removal.mockRestore();
				await used;
			}
			expect(existsSync(own)).toBe(false);
			expect(existsSync(join(other, 'linked.bin'))).toBe(what === 'verified' || what === 'sent to a peer');
		});
	}

	for (const where of ['under a second name', 'in the same directory, to a disk that has no links', 'in the same directory, to another disk'] as const) {
		const skipped = process.platform === 'win32' || (where.endsWith('another disk') && (process.platform !== 'linux' || !existsSync('/dev/shm') || statSync('/dev/shm').dev === statSync(tmpdir()).dev));
		it.skipIf(skipped)(`moves an item whose file another item ${where}, has just sent to a peer`, async () => {
			const [own, chunks] = [join(temp, 'moving'), manifest.files![0]!.checksums];
			const other = where === 'under a second name' ? join(temp, 'other') : own;
			for (const directory of new Set([own, other])) await mkdir(directory);
			// The one only the item itself has is what a disk with no links is found out with.
			for (const path of ['payload.bin', 'own.bin']) await writeFile(join(own, path), PAYLOAD);
			if (other !== own) await link(join(own, 'payload.bin'), join(other, 'payload.bin'));
			dataServer.add({ ...manifest, files: ['payload.bin', 'own.bin'].map(path => ({ ...manifest.files![0]!, path })), directory: own, chunks });
			dataServer.add({ ...manifest, id: 'other', name: 'other', directory: other, chunks });
			const far = where.endsWith('another disk') ? await mkdtemp('/dev/shm/lish-import-move-') : base;
			const refusing = where.endsWith('no links') ? spyOn(SafeDataset.prototype, 'linkFileTo').mockRejectedValue(new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED)) : undefined;
			// Keeps the file open for the next chunk.
			const reader = dataServer.createChunkReader(60_000);
			try {
				await reader.getChunk('other' as never, chunks[0] as never);
				expect(await handlers.move({ lishID: 'moving', newDirectory: far, moveData: true })).toEqual({ success: true });
				for (const path of ['payload.bin', 'own.bin']) expect(await readFile(join(far, 'moving', path), 'utf8')).toBe(PAYLOAD);
				expect(existsSync(join(own, 'own.bin'))).toBe(false);
				expect(await readFile(join(other, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
				expect(existsSync(join(own, 'payload.bin'))).toBe(other === own);
				expect(events.filter(event => event.startsWith('lishs:move:cleanup'))).toEqual([]);
			} finally {
				await reader.close();
				refusing?.mockRestore();
				for (let waited = 0; isBusy('moving') && waited < 300; waited++) await Bun.sleep(10);
				if (far !== base) await rm(far, { recursive: true, force: true });
			}
		});
	}

	it('leaves a file of a deleted item that another one lists with another form of a letter, where the disk takes the two for one', async () => {
		const place = join(base, 'shared');
		const [entry, name, same] = [manifest.files![0]!, 'ΟΔΟΣ/f.bin', 'οδοσ/f.bin'];
		await mkdir(join(place, 'ΟΔΟΣ'), { recursive: true });
		await writeFile(join(place, name), PAYLOAD);
		const isOne = existsSync(join(place, same));
		for (const [id, path] of [
			['leaving', name],
			['staying', same],
		] as const)
			dataServer.add({ ...manifest, id, files: [{ ...entry, path }], directory: place, chunks: entry.checksums });
		await handlers.delete({ lishID: 'leaving', deleteLISH: true, deleteData: true });
		expect(existsSync(join(place, name))).toBe(isOne);
		// Not every disk tells the difference.
		expect(comparable(name)).toBe(comparable(same));
	});

	for (const deleteLISH of [true, false]) {
		it(`${deleteLISH ? 'an item deleted with its data' : 'the data of an item, deleted alone,'} leaves the files another item has`, async () => {
			const place = join(base, 'shared');
			const entry = manifest.files![0]!;
			const own = { ...entry, path: 'own/only.bin' };
			await mkdir(join(place, 'own'), { recursive: true });
			for (const { path } of [entry, own]) await writeFile(join(place, path), PAYLOAD);
			dataServer.add({ ...manifest, id: 'leaving', files: [entry, own], directory: place, chunks: entry.checksums });
			dataServer.add({ ...manifest, id: 'staying', directory: place, chunks: entry.checksums });
			await handlers.delete({ lishID: 'leaving', deleteLISH, deleteData: true });
			expect(await readFile(join(place, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
			expect(existsSync(join(place, 'own'))).toBe(false);
			expect(dataServer.get('leaving' as never) === null).toBe(deleteLISH);
			const isTold = (): boolean => events.some(event => event.startsWith('lishs:delete:kept'));
			expect(isTold()).toBe(true);
			events.length = 0;
			await handlers.delete({ lishID: 'staying', deleteLISH, deleteData: true });
			expect(existsSync(join(place, 'payload.bin'))).toBe(!deleteLISH);
			expect(isTold()).toBe(!deleteLISH);
		});
	}

	for (const where of ['over the network', 'where its disk is mounted again'] as const) {
		const isMissing = where === 'over the network' && !existsSync(overNetwork(tmpdir()));
		/** Have `base` under another path too, until `end` is called. */
		const secondBase = async (): Promise<{ path: string; end: () => void }> => {
			if (where === 'over the network') return { path: overNetwork(base), end: () => {} };
			const mounted = await mountAgain(base, join(temp, 'mounted'));
			return { path: join(temp, 'mounted'), end: () => mounted.mockRestore() };
		};

		for (const what of ['deletion', 'move'] as const)
			it.skipIf(isMissing)(`the ${what} of an item leaves the files another one has under their path ${where}`, async () => {
				const place = join(base, 'shared');
				await mkdir(place);
				for (const name of ['payload.bin', 'own.bin']) await writeFile(join(place, name), PAYLOAD);
				const chunks = manifest.files![0]!.checksums;
				const { path, end } = await secondBase();
				try {
					dataServer.add({ ...manifest, id: 'leaving', files: ['payload.bin', 'own.bin'].map(name => ({ ...manifest.files![0]!, path: name })), directory: place, chunks });
					dataServer.add({ ...manifest, id: 'staying', directory: join(path, 'shared'), chunks });
					await (what === 'deletion' ? handlers.delete({ lishID: 'leaving', deleteLISH: true, deleteData: true }) : handlers.move({ lishID: 'leaving', newDirectory: join(base, 'asked'), moveData: true }));
				} finally {
					end();
				}
				expect(await readFile(join(place, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
				expect(existsSync(join(place, 'own.bin'))).toBe(false);
			});

		it.skipIf(isMissing)(`a deletion waits for the creation of a LISH from the path of its files ${where}`, async () => {
			const place = join(base, 'shared');
			await mkdir(place);
			await writeFile(join(place, 'payload.bin'), PAYLOAD);
			dataServer.add({ ...manifest, id: 'small', directory: place });
			const [reached, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const writing = spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async () => {
				reached.resolve();
				await gate.promise;
			});
			const { path, end } = await secondBase();
			const creating = handlers.create({ dataPath: join(path, 'shared'), lishFile: join(base, 'new.lish') }, null);
			let deleting: Promise<unknown> | undefined;
			try {
				await reached.promise;
				deleting = handlers.delete({ lishID: 'small', deleteLISH: true, deleteData: true });
				await Promise.race([deleting, Bun.sleep(300)]);
				expect(existsSync(join(place, 'payload.bin'))).toBe(true);
			} finally {
				gate.resolve();
				await creating;
				await deleting;
				writing.mockRestore();
				end();
			}
			expect(existsSync(join(place, 'payload.bin'))).toBe(false);
		});
	}

	for (const what of ['deletion', 'move'] as const)
		it(`the ${what} of an item does not wait for the disk of another one that does not answer`, async () => {
			const [place, away] = [join(base, 'local'), join(temp, 'away')];
			for (const directory of [place, away]) await mkdir(directory);
			await writeFile(join(place, 'payload.bin'), PAYLOAD);
			const chunks = manifest.files![0]!.checksums;
			dataServer.add({ ...manifest, id: 'here', directory: place, chunks });
			for (const id of ['far-a', 'far-b']) dataServer.add({ ...manifest, id, directory: join(away, id), chunks });
			const disk = silence(away);
			try {
				const run = what === 'deletion' ? handlers.delete({ lishID: 'here', deleteLISH: true, deleteData: true }) : handlers.move({ lishID: 'here', newDirectory: join(base, 'asked'), moveData: true });
				expect(await Promise.race([run, Bun.sleep(4_000)])).toEqual(what === 'deletion' ? true : { success: true });
				expect(existsSync(join(place, 'payload.bin'))).toBe(false);
				expect(disk.asked()).toBe(1);
			} finally {
				disk.answer();
				for (const id of ['far-a', 'far-b']) dataServer.delete(id as never);
			}
		});

	for (const what of ['deletion', 'move'] as const)
		it(`the ${what} of an item does not wait for the disk to which another one moves and that does not answer any more`, async () => {
			const place = join(temp, 'local');
			await mkdir(place);
			await writeFile(join(place, 'payload.bin'), PAYLOAD);
			dataServer.add({ ...manifest, id: 'here', directory: place, chunks: manifest.files![0]!.checksums });
			const { moving, release } = await heldBeforeCommit(true);
			const disk = silence(join(base, 'moving'));
			try {
				const run = what === 'deletion' ? handlers.delete({ lishID: 'here', deleteLISH: true, deleteData: true }) : handlers.move({ lishID: 'here', newDirectory: join(temp, 'asked'), moveData: true });
				expect(await Promise.race([run, Bun.sleep(4_000)])).toEqual(what === 'deletion' ? true : { success: true });
				expect(existsSync(join(place, 'payload.bin'))).toBe(false);
			} finally {
				disk.answer();
				release();
				await moving;
			}
			expect(await readFile(join(base, 'moving', 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		});

	it('leaves the files another item stored under a relative path when the backend runs in another folder', async () => {
		const place = join(base, 'data', 'shared');
		await mkdir(place, { recursive: true });
		await writeFile(join(place, 'payload.bin'), PAYLOAD);
		const chunks = manifest.files![0]!.checksums;
		dataServer.addDataset({ ...manifest, id: 'leaving', directory: place, chunks }, { kind: 'explicit', path: place });
		dataServer.addDataset({ ...manifest, id: 'staying', directory: join('data', 'shared'), chunks }, { kind: 'explicit', path: place });
		await handlers.delete({ lishID: 'leaving', deleteLISH: true, deleteData: true });
		expect(await readFile(join(place, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		await handlers.delete({ lishID: 'staying', deleteLISH: true, deleteData: true });
		expect(existsSync(join(place, 'payload.bin'))).toBe(false);
	});

	for (const what of ['deleted', 'moved'] as const)
		it(`an item elsewhere can be ${what} while the move of another one comes to its commit`, async () => {
			const place = join(base, 'elsewhere');
			await mkdir(place);
			await writeFile(join(place, 'payload.bin'), PAYLOAD);
			dataServer.addDataset({ ...manifest, id: 'far', name: 'far', directory: place, chunks: manifest.files![0]!.checksums }, { kind: 'derived', base, component: 'elsewhere' });
			const { moving, release } = await heldBeforeCommit();
			const reached = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const { realpath } = fsPromises;
			const looking = spyOn(fsPromises, 'realpath').mockImplementation((async (path: string) => {
				if (path === join(base, 'moving')) {
					reached.resolve();
					await gate.promise;
				}
				return realpath(path);
			}) as typeof realpath);
			const removing = (what === 'deleted' ? handlers.delete({ lishID: 'far', deleteLISH: true, deleteData: true }) : handlers.move({ lishID: 'far', newDirectory: join(base, 'asked'), moveData: true })).catch(error => error);
			try {
				await reached.promise;
				release();
				expect(await moving).toEqual({ success: true });
				gate.resolve();
				expect(await removing).toEqual(what === 'deleted' ? true : { success: true });
			} finally {
				release();
				gate.resolve();
				await Promise.allSettled([moving, removing]);
				looking.mockRestore();
			}
			expect(existsSync(place)).toBe(false);
		});

	it('removes the files of two items that are deleted at once', async () => {
		const place = join(base, 'shared');
		await mkdir(place);
		await writeFile(join(place, 'payload.bin'), PAYLOAD);
		for (const id of ['one', 'two']) dataServer.add({ ...manifest, id, directory: place, chunks: manifest.files![0]!.checksums });
		await Promise.all(['one', 'two'].map(lishID => handlers.delete({ lishID, deleteLISH: true, deleteData: true })));
		expect(existsSync(join(place, 'payload.bin'))).toBe(false);
	});

	it('makes a deletion wait for another one of the same files, and for nothing elsewhere', async () => {
		const [shared, elsewhere] = [join(base, 'shared'), join(base, 'elsewhere')];
		for (const [id, directory] of [
			['one', shared],
			['two', shared],
			['far', elsewhere],
		] as const) {
			await mkdir(directory, { recursive: true });
			await writeFile(join(directory, 'payload.bin'), PAYLOAD);
			dataServer.add({ ...manifest, id, directory, chunks: manifest.files![0]!.checksums });
		}
		const removing = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const removeFile = SafeDataset.prototype.removeFile;
		const removal = spyOn(SafeDataset.prototype, 'removeFile').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<SafeDataset['removeFile']>) {
			removing.resolve();
			await gate.promise;
			return removeFile.apply(this, args);
		});
		const ended: string[] = [];
		const remove = (lishID: string): Promise<unknown> => handlers.delete({ lishID, deleteLISH: true, deleteData: true }).then(() => ended.push(lishID));
		// The files of the first one stay with the second, so what is held is the removal of the second.
		await remove('one');
		const second = remove('two');
		await removing.promise;
		dataServer.add({ ...manifest, id: 'again', directory: shared, chunks: manifest.files![0]!.checksums });
		const third = remove('again');
		try {
			await Promise.race([remove('far'), Bun.sleep(3_000)]);
			expect(ended).toEqual(['one', 'far']);
		} finally {
			gate.resolve();
			await Promise.all([second, third]);
			removal.mockRestore();
		}
		expect(ended.slice(2)).toEqual(['two', 'again']);
		expect(existsSync(shared)).toBe(false);
	});

	for (const [what, file, kind, waits] of [
		['another file of a directory the user chose', 'big.bin', 'explicit', false],
		['a file of the item', 'payload.bin', 'explicit', true],
		['another file of a directory that goes with the item', 'big.bin', 'derived', true],
		['the whole directory the user chose', '', 'explicit', true],
		['a directory in it with a file of the item', 'sub', 'explicit', true],
		['a directory in it with no file of the item', 'other', 'explicit', false],
	] as const) {
		it(`${waits ? 'makes a deletion wait' : 'has no deletion wait'} for the creation of a LISH from ${what}`, async () => {
			const place = join(base, 'shared');
			await mkdir(place);
			for (const name of ['sub', 'other']) await mkdir(join(place, name));
			for (const name of ['payload.bin', 'big.bin', 'sub/payload.bin', 'other/big.bin']) await writeFile(join(place, name), PAYLOAD);
			dataServer.addDataset({ ...manifest, id: 'small', files: ['payload.bin', 'sub/payload.bin'].map(path => ({ ...manifest.files![0]!, path })), directory: place }, kind === 'explicit' ? { kind, path: place } : { kind, base, component: 'shared' });
			const reached = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const writing = spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async () => {
				reached.resolve();
				await gate.promise;
			});
			let ended = false;
			const creating = handlers.create({ dataPath: join(place, file), lishFile: join(base, 'new.lish') }, null);
			let deleting: Promise<unknown> | undefined;
			try {
				await reached.promise;
				deleting = handlers.delete({ lishID: 'small', deleteLISH: true, deleteData: true }).then(() => (ended = true));
				await Bun.sleep(300);
				expect(ended).toBe(!waits);
				expect(existsSync(join(place, 'payload.bin'))).toBe(waits);
				// No download may be turned on until then.
				expect(getBusyReason('small')).toBe(waits ? 'deleting' : undefined);
			} finally {
				gate.resolve();
				await creating;
				await deleting;
				writing.mockRestore();
			}
			expect(await readFile(join(place, 'big.bin'), 'utf8')).toBe(PAYLOAD);
			expect(existsSync(join(place, 'payload.bin'))).toBe(false);
			expect(isBusy('small')).toBe(false);
		});
	}

	for (const deleteLISH of [true, false]) {
		for (const [then, stop] of [['succeeds'], ['fails'], ['succeeds', 'stopVerify'], ['succeeds', 'stopVerifyAll']] as const) {
			it(`verifies ${deleteLISH ? 'a LISH' : 'data'} only after a waiting deletion that ${then}${stop ? `, also after ${stop}` : ''}`, async () => {
				const place = join(base, 'shared');
				await mkdir(place);
				await writeFile(join(place, 'payload.bin'), PAYLOAD);
				dataServer.addDataset({ ...manifest, id: 'small', directory: place }, { kind: 'explicit', path: place });
				const reached = Promise.withResolvers<void>();
				const gate = Promise.withResolvers<void>();
				const writing = spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async () => {
					reached.resolve();
					await gate.promise;
				});
				const removal = spyOn(SafeDataset.prototype, 'assertPathBinding');
				const waiting = (): unknown[] => [getBusyReason('small'), handlers.list().verifying, handlers.list().pendingVerification];
				const creating = handlers.create({ dataPath: place, lishFile: join(base, 'new.lish') }, null);
				let deleting: Promise<string> | undefined;
				try {
					await reached.promise;
					deleting = handlers.delete({ lishID: 'small', deleteLISH, deleteData: true }).then(
						() => 'succeeds',
						() => 'fails'
					);
					while (!isBusy('small')) await Bun.sleep(1);
					await handlers.verify({ lishID: 'small' });
					await handlers.verifyAll();
					await Bun.sleep(100);
					expect(waiting()).toEqual(['deleting', null, ['small']]);
					if (stop) {
						await handlers[stop]({ lishID: 'small' });
						expect(waiting()).toEqual(['deleting', null, []]);
					}
					if (then === 'fails') removal.mockRejectedValueOnce(new Error('the disk does not answer'));
				} finally {
					gate.resolve();
					await creating;
					expect(await deleting).toBe(then);
					writing.mockRestore();
					removal.mockRestore();
				}
				for (let waited = 0; isBusy('small') && waited < 300; waited++) await Bun.sleep(10);
				expect(waiting()).toEqual([undefined, null, []]);
				expect(existsSync(join(place, 'payload.bin'))).toBe(then === 'fails');
				expect(dataServer.getDirectory('small' as never)).toBe(deleteLISH && then === 'succeeds' ? undefined : place);
				if (deleteLISH && then === 'succeeds') return;
				expect(dataServer.getMissingChunks('small' as never)).toHaveLength(then === 'fails' ? 0 : 1);
				expect(dataServer.isVerifyPending('small' as never)).toBe(false);
			});
		}
	}

	for (const moveData of [false, true]) {
		for (const deleteLISH of [false, true]) {
			it(`deletes the data it was asked to when ${deleteLISH ? 'their LISH' : 'an item'} is ${moveData ? 'moved' : 'given another copy of them'} while the deletion waits`, async () => {
				const [original, backup] = [join(base, 'original'), join(base, 'backup')];
				for (const directory of [original, backup]) {
					await mkdir(directory);
					await writeFile(join(directory, 'payload.bin'), PAYLOAD);
				}
				dataServer.addDataset({ ...manifest, directory: original, chunks: manifest.files![0]!.checksums }, { kind: 'explicit', path: original });
				const [reached, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
				const writing = spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async () => {
					reached.resolve();
					await gate.promise;
				});
				const creating = handlers.create({ dataPath: original, lishFile: join(base, 'new.lish') }, null);
				let deleting: Promise<unknown> | undefined;
				try {
					await reached.promise;
					deleting = handlers.delete({ lishID: 'moving', deleteLISH, deleteData: true });
					await Bun.sleep(100);
					const moving = handlers.move({ lishID: 'moving', newDirectory: moveData ? join(base, 'asked') : backup, moveData, createSubdirectory: false }).catch(error => error.detail);
					expect(await moving).toBe('A deletion of the data is already running');
				} finally {
					gate.resolve();
					await creating;
					await deleting;
					writing.mockRestore();
				}
				expect(await readFile(join(backup, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
				expect(existsSync(join(original, 'payload.bin'))).toBe(false);
				expect(existsSync(join(base, 'asked'))).toBe(false);
			});
		}
	}

	it('has a deletion not wait for a creation that only the move of the item waits for', async () => {
		const place = join(base, 'read');
		await mkdir(place);
		await writeFile(join(place, 'big.bin'), PAYLOAD);
		await mkdir(join(temp, 'moving'));
		await writeFile(join(temp, 'moving', 'payload.bin'), PAYLOAD);
		dataServer.addDataset({ ...manifest, directory: join(temp, 'moving'), chunks: manifest.files![0]!.checksums }, { kind: 'derived', base: temp, component: 'moving' });
		const [reached, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const writing = spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async () => {
			reached.resolve();
			await gate.promise;
		});
		let ended = false;
		const creating = handlers.create({ dataPath: place, lishFile: join(base, 'new.lish') }, null);
		let deleting: Promise<unknown> | undefined;
		try {
			await reached.promise;
			const moving = handlers.move({ lishID: 'moving', newDirectory: place, moveData: true }).catch(error => error.code);
			await Bun.sleep(100);
			deleting = handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: true }).then(() => (ended = true));
			await Promise.race([deleting, Bun.sleep(3_000)]);
			expect(ended).toBe(true);
			expect(await moving).toBe('INTERNAL_ERROR');
			expect(await readdir(place)).toEqual(['big.bin']);
			expect(existsSync(join(temp, 'moving'))).toBe(false);
		} finally {
			gate.resolve();
			await creating;
			await deleting;
			writing.mockRestore();
		}
		// Nobody holds the place the move did not get.
		dataServer.add({ ...manifest, id: 'later', directory: place, files: [{ ...manifest.files![0]!, path: 'big.bin' }] });
		expect(await handlers.delete({ lishID: 'later', deleteLISH: true, deleteData: true })).toBe(true);
	});

	describe('a creation and a move that writes where it reads', () => {
		let source: string;
		let target: string;
		let half: ReturnType<typeof Promise.withResolvers<void>>;
		let gate: ReturnType<typeof Promise.withResolvers<void>>;
		let restore: () => void;
		/** Called when a file of the move is written, before it is read back. */
		let beforeReading: (() => Promise<void>) | undefined;

		/** Store an item in `source`, whose move is to copy its file and waits for `gate` when half of it is written. */
		beforeEach(async () => {
			[source, target] = [join(base, 'moving'), join(base, 'asked', 'moving')];
			[half, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			await mkdir(source);
			await writeFile(join(source, 'payload.bin'), PAYLOAD);
			dataServer.addDataset({ ...manifest, directory: source, chunks: manifest.files![0]!.checksums }, { kind: 'derived', base, component: 'moving' });
			const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockRejectedValue(new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED));
			const { openFile } = SafeDataset.prototype;
			const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, path, mode) {
				const file = await openFile.call(this, path, mode);
				if (mode === 'read' || placeOf(this) !== target) return file;
				const write = file.write.bind(file);
				file.write = async (buffer, position) => {
					if (position > 0) return write(buffer, position);
					const count = await write(buffer.slice(0, 5), position);
					half.resolve();
					await gate.promise;
					return count;
				};
				const truncate = file.truncate.bind(file);
				file.truncate = async size => {
					await truncate(size);
					await beforeReading?.();
				};
				return file;
			});
			restore = () => {
				beforeReading = undefined;
				gate.resolve();
				opening.mockRestore();
				linking.mockRestore();
			};
		});
		afterEach(() => restore());

		const move = (): Promise<unknown> => handlers.move({ lishID: 'moving', newDirectory: join(base, 'asked'), moveData: true }).catch(error => error);
		const create = (dataPath: string): Promise<{ lishID: string }> => handlers.create({ dataPath, addToSharing: true, chunkSize: 1024, threads: 1 }, null);

		// The move waits in turn for whoever reads its old directory, which the one above both does.
		for (const [what, from] of [
			['the destination', () => target],
			['a file of it', () => join(target, 'payload.bin')],
			['a directory above it and the old one', () => base],
		] as const)
			it(`lists the whole file when it is asked for ${what} during the move`, async () => {
				const moving = move();
				await half.promise;
				const creating = create(from());
				await Promise.race([creating, Bun.sleep(300)]);
				gate.resolve();
				expect(await moving).toEqual({ success: true });
				const { files } = dataServer.get((await creating).lishID as never)!;
				expect(files!.map(({ size, checksums }) => ({ size, checksums }))).toEqual([{ size: PAYLOAD.length, checksums: manifest.files![0]!.checksums }]);
			});

		it.skipIf(process.platform === 'win32')('lists the whole file when the path to it goes back from where a link leads', async () => {
			await mkdir(join(base, 'asked', 'inside'), { recursive: true });
			await symlink(join(base, 'asked', 'inside'), join(base, 'link'));
			const moving = move();
			await half.promise;
			const lishFile = join(base, 'new.lish');
			const creating = handlers.create({ dataPath: `${base}/link/../moving/payload.bin`, lishFile, chunkSize: 1024 }, null);
			await Promise.race([creating, Bun.sleep(300)]);
			gate.resolve();
			expect(await moving).toEqual({ success: true });
			await creating;
			expect(JSON.parse(await readFile(lishFile, 'utf8')).files).toMatchObject([{ size: PAYLOAD.length, checksums: manifest.files![0]!.checksums }]);
		});

		// A file with a second name has all files made empty before the first one is copied.
		it('leaves no half of a file and no file not begun to an item imported meanwhile when the move ends in the middle', async () => {
			const parts = [PAYLOAD.slice(0, 8), PAYLOAD.slice(8)].map(part => new Bun.CryptoHasher('sha256').update(part).digest('hex'));
			const file = { ...manifest.files![0]!, checksums: parts };
			const several = { ...manifest, chunkSize: 8, files: [file, { ...file, path: 'second.bin' }, { path: 'none.bin', size: 0, checksums: [] }] };
			await writeFile(join(source, 'second.bin'), PAYLOAD);
			await writeFile(join(source, 'none.bin'), '');
			await link(join(source, 'payload.bin'), join(temp, 'another-name'));
			dataServer.delete('moving' as never);
			dataServer.addDataset({ ...several, directory: source, chunks: parts }, { kind: 'derived', base, component: 'moving' });
			const moving = move();
			await half.promise;
			await handlers.importManifest({ ...several, id: 'other' }, join(base, 'asked'), share);
			const deleting = handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: true });
			await Bun.sleep(50);
			gate.resolve();
			expect(await moving).toBeInstanceOf(Error);
			expect(await deleting).toBe(true);
			expect(await readdir(target)).toEqual(['none.bin']);
			for (let waited = 0; isBusy('other') && waited < 300; waited++) await Bun.sleep(10);
			expect(dataServer.getMissingChunks('other' as never)).not.toEqual([]);
		});

		it('leaves a file to an item that found it whole when the move ends while it reads the file back', async () => {
			const [reading, read] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			beforeReading = async () => {
				reading.resolve();
				await read.promise;
			};
			const moving = move();
			let deleting: Promise<unknown> | undefined;
			try {
				gate.resolve();
				await reading.promise;
				await handlers.importManifest({ ...manifest, id: 'other' }, join(base, 'asked'), share);
				for (let waited = 0; isBusy('other') && waited < 300; waited++) await Bun.sleep(10);
				expect(dataServer.getMissingChunks('other' as never)).toEqual([]);
				deleting = handlers.delete({ lishID: 'moving', deleteLISH: true, deleteData: true });
				await Bun.sleep(50);
				read.resolve();
				expect(await moving).toBeInstanceOf(Error);
				expect(await deleting).toBe(true);
			} finally {
				read.resolve();
				await Promise.allSettled([moving, deleting]);
			}
			expect(await readFile(join(target, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
		});

		it('ends at once when it is stopped while it waits, and the move goes on', async () => {
			const moving = move();
			await half.promise;
			const creating = create(base).then(
				() => 'created',
				error => error.code
			);
			await Bun.sleep(50);
			await handlers.stopCreate();
			expect(await Promise.race([creating, Bun.sleep(3_000)])).toBe('LISH_CREATE_CANCELLED');
			gate.resolve();
			expect(await moving).toEqual({ success: true });
			expect(await readdir(base)).toEqual(['asked']);
		});

		it('begun first is over before the move makes its destination', async () => {
			await writeFile(join(base, 'left.bin'), PAYLOAD);
			const [reached, written] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const writing = spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async () => {
				reached.resolve();
				await written.promise;
			});
			const creating = handlers.create({ dataPath: base, lishFile: join(temp, 'new.lish') }, null);
			let moving: Promise<unknown> | undefined;
			try {
				await reached.promise;
				moving = move();
				await Promise.race([half.promise, Bun.sleep(300)]);
				expect(existsSync(join(base, 'asked'))).toBe(false);
				written.resolve();
				gate.resolve();
				await creating;
				expect(await moving).toEqual({ success: true });
			} finally {
				written.resolve();
				gate.resolve();
				await Promise.allSettled([creating, moving]);
				writing.mockRestore();
			}
		});
	});

	it('moves the files out of a directory the user chose once a LISH was created from the whole of it', async () => {
		const place = join(base, 'shared');
		await mkdir(place);
		await writeFile(join(place, 'payload.bin'), PAYLOAD);
		dataServer.addDataset({ ...manifest, id: 'small', directory: place, chunks: manifest.files![0]!.checksums }, { kind: 'explicit', path: place });
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const writing = spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async () => {
			reached.resolve();
			await gate.promise;
		});
		const creating = handlers.create({ dataPath: place, addToSharing: true, lishFile: join(base, 'new.lish') }, null);
		let moving: Promise<unknown> | undefined;
		try {
			await reached.promise;
			moving = handlers.move({ lishID: 'small', newDirectory: join(base, 'asked'), moveData: true });
			await Promise.race([moving, Bun.sleep(300)]);
			gate.resolve();
			await creating;
			expect(await moving).toEqual({ success: true });
		} finally {
			gate.resolve();
			await Promise.allSettled([creating, moving]);
			writing.mockRestore();
		}
		expect(await readFile(join(place, 'payload.bin'), 'utf8')).toBe(PAYLOAD);
	});

	it('reads no manifest of the items stored elsewhere', async () => {
		for (let i = 0; i < 20; i++) dataServer.add({ ...manifest, id: `far-${i}`, name: `far-${i}`, directory: join(base, `far-${i}`) });
		await mkdir(join(temp, 'moving'));
		await writeFile(join(temp, 'moving', 'payload.bin'), PAYLOAD);
		dataServer.add({ ...manifest, directory: join(temp, 'moving'), finalDirectory: join(base, 'moving'), chunks: manifest.files![0]!.checksums });
		const read = spyOn(dataServer, 'get');
		const readAll = spyOn(dataServer, 'getDatasets');
		try {
			expect(await handlers.finalizeDownloadAdmitted('moving')).toEqual({ success: true });
			expect(read).toHaveBeenCalledTimes(1);
			expect(readAll).not.toHaveBeenCalled();
		} finally {
			read.mockRestore();
			readAll.mockRestore();
		}
		expect(existsSync(join(temp, 'moving'))).toBe(false);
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

	it('lets the item whose directory the destination is in be deleted while the old copy is removed', async () => {
		dataServer.add({ ...manifest, id: 'around', directory: base });
		await writeFile(join(base, 'payload.bin'), PAYLOAD);
		// A move that links its files holds them to its end.
		const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockRejectedValue(new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED));
		const { release: commit, moving } = await heldBeforeCommit();
		const { reached, release } = holdRemovalFrom(join(temp, 'moving'));
		try {
			commit();
			await reached;
			for (const lishID of ['moving', 'around']) expect(await handlers.delete({ lishID, deleteLISH: true, deleteData: true })).toBe(true);
			expect(existsSync(base)).toBe(false);
		} finally {
			commit();
			release();
			await moving.catch(() => {});
			linking.mockRestore();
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
			// Not in the temporary directory, where the deletion would wait for the request.
			const directory = join(base, 'downloaded');
			await mkdir(directory);
			await writeFile(join(directory, 'payload.bin'), PAYLOAD);
			dataServer.add({ ...manifest, directory, finalDirectory: join(base, 'moving'), chunks: manifest.files![0]!.checksums });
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
