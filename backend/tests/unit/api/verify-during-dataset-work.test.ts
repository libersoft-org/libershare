import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isBusy } from '../../../src/api/busy.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { getDownloadEnabledLishs, markDownloadEnabled, setEnableDownloadFn } from '../../../src/api/transfer.ts';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { SafeDataset } from '../../../src/lish/safe-dataset-files.ts';
import { Settings } from '../../../src/settings.ts';

const CONTENT = 'content';
const checksum = new Bun.CryptoHasher('sha256').update(CONTENT).digest('hex');
const files = ['a', 'b'].map(path => ({ path, size: CONTENT.length, checksums: [checksum] }));
let base: string;
let place: string;
let db: Database;
let data: DataServer;
let handlers: ReturnType<typeof initLISHsHandlers>;

beforeEach(async () => {
	base = await mkdtemp(join(tmpdir(), 'lish-verify-during-'));
	place = join(base, 'x');
	await mkdir(place);
	for (const { path } of files) await writeFile(join(place, path), CONTENT);
	db = openDatabase(base);
	data = new DataServer(db);
	const settings = await Settings.create(base);
	await settings.set('storage.tempPath', join(base, 'temp'));
	setEnableDownloadFn(async () => ({ success: false }));
	handlers = initLISHsHandlers(
		data,
		() => {},
		() => {},
		settings
	);
	add('x');
});

afterEach(async () => {
	await handlers.stopVerifyAll();
	db.close();
	await rm(base, { recursive: true, force: true });
});

const add = (id: string): void => data.addDataset({ id, created: '2026-01-01T00:00:00Z', chunkSize: 1024, checksumAlgo: 'sha256', files, directory: place, chunks: [checksum] } as never, { kind: 'explicit', path: place });

for (const work of ['a deletion of its data that stay for another LISH', 'its move', 'its final move'] as const)
	it(`finds a LISH whole after ${work} when a verification was asked for meanwhile`, async () => {
		if (work.startsWith('a deletion')) add('y');
		if (work === 'its final move') {
			data.delete('x' as never);
			data.add({ id: 'x', created: '2026-01-01T00:00:00Z', chunkSize: 1024, checksumAlgo: 'sha256', files, directory: place, finalDirectory: join(base, 'to'), chunks: [checksum] } as never);
		}
		const { openFile, assertPathBinding } = SafeDataset.prototype;
		const [workHeld, workGate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const [reading, readGate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let verifying = false;
		const holding = spyOn(SafeDataset.prototype, 'assertPathBinding').mockImplementationOnce(async function (this: SafeDataset) {
			workHeld.resolve();
			await workGate.promise;
			return assertPathBinding.call(this);
		});
		const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof openFile>) {
			if (verifying && args[0] === 'b') {
				verifying = false;
				reading.resolve();
				await readGate.promise;
			}
			return openFile.apply(this, args);
		} as never);
		try {
			const working = work === 'its final move' ? handlers.finalizeDownload('x') : work === 'its move' ? handlers.move({ lishID: 'x', newDirectory: join(base, 'to'), moveData: true }) : handlers.delete({ lishID: 'x', deleteLISH: false, deleteData: true });
			await workHeld.promise;
			verifying = true;
			await handlers.verify({ lishID: 'x' });
			// One asked for during a deletion waits for its end.
			if (work.startsWith('a deletion')) expect(handlers.list().pendingVerification).toEqual(['x']);
			else await reading.promise;
			workGate.resolve();
			// The run it stops ends only once its file is open.
			await Promise.race([working, Bun.sleep(200)]);
			readGate.resolve();
			await working;
			for (let waited = 0; (isBusy('x') || data.isVerifyPending('x' as never)) && waited < 300; waited++) await Bun.sleep(10);
		} finally {
			workGate.resolve();
			readGate.resolve();
			opening.mockRestore();
			holding.mockRestore();
		}
		expect((await readdir(data.getDirectory('x' as never)!)).sort()).toEqual(['a', 'b']);
		expect(data.getMissingChunks('x' as never)).toEqual([]);
		expect(data.isVerifyPending('x' as never)).toBe(false);
	});

for (const work of ['verification', 'download'] as const)
	it(`goes on with a ${work} started while a move that then fails was waiting for another one`, async () => {
		// Transfer handlers of an earlier test file resume every enabled download 3 s after they were made, also the one of this test.
		if (work === 'download') await Bun.sleep(3000);
		const [source, taken] = [join(base, 'source'), join(base, 'taken')];
		await mkdir(source);
		await mkdir(taken);
		await writeFile(join(taken, 'sentinel'), 'keep');
		for (const { path } of files) await writeFile(join(source, path), CONTENT);
		data.addDataset({ id: 'z', created: '2026-01-01T00:00:00Z', chunkSize: 1024, checksumAlgo: 'sha256', files, directory: source, chunks: [checksum] } as never, { kind: 'explicit', path: source });
		const { prepare, openFile } = SafeDataset.prototype;
		const [writing, writeGate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const [reading, readGate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const preparing = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof prepare>) {
			if (args[1]?.exclusive) {
				writing.resolve();
				await writeGate.promise;
			}
			return prepare.apply(this, args);
		});
		const started: string[] = [];
		setEnableDownloadFn(async ({ lishID }) => {
			started.push(lishID);
			return { success: true };
		});
		let opening: { mockRestore: () => void } | undefined;
		try {
			const writer = handlers.move({ lishID: 'z', newDirectory: place, moveData: true });
			await writing.promise;
			const waiting = handlers.move({ lishID: 'x', newDirectory: taken, createSubdirectory: false, moveData: true }).then(
				() => 'moved',
				error => error.code
			);
			await Bun.sleep(20);
			if (work === 'download') markDownloadEnabled('x');
			else {
				opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<typeof openFile>) {
					reading.resolve();
					await readGate.promise;
					return openFile.apply(this, args);
				} as never);
				await handlers.verify({ lishID: 'x' });
				await reading.promise;
			}
			writeGate.resolve();
			await writer;
			await Bun.sleep(20);
			readGate.resolve();
			expect(await waiting).toBe('FS_ALREADY_EXISTS');
			for (let waited = 0; (isBusy('x') || data.isVerifyPending('x' as never)) && waited < 300; waited++) await Bun.sleep(10);
			expect(data.isVerifyPending('x' as never)).toBe(false);
			if (work === 'download') expect(started).toContain('x');
		} finally {
			writeGate.resolve();
			readGate.resolve();
			opening?.mockRestore();
			preparing.mockRestore();
			getDownloadEnabledLishs().delete('x');
		}
	}, 20_000);

for (const [found, came, written] of [
	['whole', 'meanwhile', 'while it was copied'],
	['damaged', 'meanwhile', 'while it was copied'],
	['whole', 'before', 'while it was copied'],
	['damaged', 'before', 'while it was copied'],
	['damaged', 'meanwhile', 'before it was copied'],
] as const)
	it(`a move that fails leaves another LISH that came to its destination ${came} with a file it wrote ${written}, found ${found}`, async () => {
		const [source, elsewhere, target] = [join(base, 'source'), join(base, 'elsewhere'), join(base, 'target')];
		const own = ['a', 'b'].map(path => ({ path, content: `content of ${path}` })).map(({ path, content }) => ({ path, content, size: content.length, checksums: [new Bun.CryptoHasher('sha256').update(content).digest('hex')] }));
		await mkdir(source);
		await mkdir(elsewhere);
		for (const { path, content } of own) {
			await writeFile(join(source, path), content);
			// A file with a second name is copied, for which the destination gets all its files at the start.
			await link(join(source, path), join(base, `second-${path}`));
		}
		const manifest = { created: '2026-01-01T00:00:00Z', chunkSize: 1024, checksumAlgo: 'sha256', files: own.map(({ content: _content, ...file }) => file) };
		const [first, second] = own.map(({ checksums }) => checksums[0]!);
		data.addDataset({ ...manifest, id: 'moved', directory: source, chunks: [first, second] } as never, { kind: 'explicit', path: source });
		data.addDataset({ ...manifest, id: 'other', directory: elsewhere } as never, { kind: 'explicit', path: elsewhere });
		const point = (): Promise<unknown> => handlers.move({ lishID: 'other', newDirectory: target, createSubdirectory: false, moveData: false });
		const settled = async (): Promise<void> => {
			for (let waited = 0; (isBusy('other') || data.isVerifyPending('other' as never)) && waited < 300; waited++) await Bun.sleep(10);
		};
		const { openFile } = SafeDataset.prototype;
		let copied = 0;
		const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof openFile>) {
			// The other LISH comes, and its download gets the second file.
			const interfere = async (): Promise<never> => {
				if (came === 'meanwhile') await point();
				await settled();
				await writeFile(join(target, 'b'), found === 'whole' ? own[1]!.content : 'x'.repeat(own[1]!.size));
				data.markChunkDownloaded('other' as never, second as never);
				expect(data.getMissingChunks('other' as never).length).toBe(came === 'meanwhile' ? 0 : 1);
				throw new Error('input/output error');
			};
			const isCopied = args[0] === 'b' && args[1] === 'write' && copied++ === 0;
			if (isCopied && written === 'before it was copied') await interfere();
			const file = await openFile.apply(this, args);
			if (isCopied) {
				const write = file.write.bind(file);
				file.write = async (buffer, position) => (position === 0 ? write(buffer.subarray(0, 1), position) : interfere());
			}
			return file;
		} as never);
		if (came === 'before') {
			await mkdir(target);
			await point();
			await settled();
		}
		try {
			await expect(handlers.move({ lishID: 'moved', newDirectory: target, createSubdirectory: false, moveData: true })).rejects.toThrow('input/output error');
		} finally {
			opening.mockRestore();
		}
		await Bun.sleep(100);
		await settled();
		// What two have written at once is of no use to either.
		const isLeft = found === 'whole' || written === 'before it was copied';
		expect((await readdir(target)).sort()).toEqual(isLeft ? ['a', 'b'] : ['a']);
		if (found === 'whole') expect(await readFile(join(target, 'b'), 'utf8')).toBe(own[1]!.content);
		expect(data.getMissingChunks('other' as never).map(({ chunkID }) => chunkID as string)).toEqual(found === 'whole' ? [] : [second!]);
	}, 20_000);

for (const isDeleted of [true, false])
	it(`a move that ends because ${isDeleted ? 'its data are deleted' : 'it fails'} takes back a file that a LISH deleted since had begun to download there`, async () => {
		const [source, elsewhere, target] = [join(base, 'source'), join(base, 'elsewhere'), join(base, 'target')];
		await mkdir(source);
		await mkdir(elsewhere);
		for (const { path } of files) {
			await writeFile(join(source, path), CONTENT);
			// A file with a second name is copied, for which the destination gets all its files at the start.
			await link(join(source, path), join(base, `second-${path}`));
		}
		const manifest = { created: '2026-01-01T00:00:00Z', chunkSize: 1024, checksumAlgo: 'sha256', files };
		data.addDataset({ ...manifest, id: 'moved', directory: source, chunks: [checksum] } as never, { kind: 'explicit', path: source });
		data.addDataset({ ...manifest, id: 'other', directory: elsewhere } as never, { kind: 'explicit', path: elsewhere });
		const { openFile } = SafeDataset.prototype;
		let isFirst = true;
		let deleting: Promise<unknown> | undefined;
		const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof openFile>) {
			if (args[0] === 'a' && args[1] === 'write' && isFirst) {
				isFirst = false;
				await handlers.move({ lishID: 'other', newDirectory: target, createSubdirectory: false, moveData: false });
				for (let waited = 0; (isBusy('other') || data.isVerifyPending('other' as never)) && waited < 300; waited++) await Bun.sleep(10);
				// A download fills its files with zeros first.
				await writeFile(join(target, 'b'), Buffer.alloc(CONTENT.length));
				expect(await handlers.delete({ lishID: 'other', deleteLISH: true, deleteData: true })).toBe(true);
				expect(await readFile(join(target, 'b'))).toEqual(Buffer.alloc(CONTENT.length));
				if (!isDeleted) throw new Error('input/output error');
				deleting = handlers.delete({ lishID: 'moved', deleteLISH: true, deleteData: true });
			}
			return openFile.apply(this, args);
		} as never);
		try {
			await expect(handlers.move({ lishID: 'moved', newDirectory: target, createSubdirectory: false, moveData: true })).rejects.toBeInstanceOf(Error);
			await deleting;
		} finally {
			opening.mockRestore();
		}
		expect(await readdir(target).catch(() => [])).toEqual([]);
		expect((await readdir(source).catch(() => [])).sort()).toEqual(isDeleted ? [] : ['a', 'b']);
	}, 20_000);

it('verifies an item that replaces another one while that is being verified', async () => {
	const again = join(base, 'again');
	await mkdir(join(again, 'x'), { recursive: true });
	for (const { path } of files) await writeFile(join(again, 'x', path), CONTENT);
	const { prepare, openFile } = SafeDataset.prototype;
	const [adding, addGate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const [reading, readGate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	const preparing = spyOn(SafeDataset.prototype, 'prepare').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<typeof prepare>) {
		adding.resolve();
		await addGate.promise;
		return prepare.apply(this, args);
	});
	let opening: { mockRestore: () => void } | undefined;
	try {
		const importing = handlers.importManifest({ id: 'x', name: 'x', created: '2026-01-01T00:00:00Z', chunkSize: 1024, checksumAlgo: 'sha256', files } as never, again, { enableSharing: false, enableDownloading: false, acceptUnverified: true, overwrite: true });
		await adding.promise;
		opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<typeof openFile>) {
			reading.resolve();
			await readGate.promise;
			return openFile.apply(this, args);
		} as never);
		await handlers.verify({ lishID: 'x' });
		await reading.promise;
		addGate.resolve();
		await importing;
		readGate.resolve();
		for (let waited = 0; (isBusy('x') || data.isVerifyPending('x' as never)) && waited < 300; waited++) await Bun.sleep(10);
		expect(data.getDirectory('x' as never)).toBe(join(again, 'x'));
		expect(data.isVerifyPending('x' as never)).toBe(false);
		expect(data.getMissingChunks('x' as never)).toEqual([]);
	} finally {
		addGate.resolve();
		readGate.resolve();
		opening?.mockRestore();
		preparing.mockRestore();
	}
});

for (const when of ['queued', 'running'] as const)
	it(`leaves the ${when} verification of an item added again while a move of the old one waited`, async () => {
		const [source, again] = [join(base, 'source'), join(base, 'again')];
		for (const directory of [source, join(again, 'x')]) {
			await mkdir(directory, { recursive: true });
			for (const { path } of files) await writeFile(join(directory, path), CONTENT);
		}
		data.addDataset({ id: 'z', created: '2026-01-01T00:00:00Z', chunkSize: 1024, checksumAlgo: 'sha256', files, directory: source, chunks: [checksum] } as never, { kind: 'explicit', path: source });
		const { prepare, openFile } = SafeDataset.prototype;
		const [writing, writeGate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const [reading, readGate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const preparing = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof prepare>) {
			if (args[1]?.exclusive) {
				writing.resolve();
				await writeGate.promise;
			}
			return prepare.apply(this, args);
		});
		let opening: { mockRestore: () => void } | undefined;
		try {
			const writer = handlers.move({ lishID: 'z', newDirectory: place, moveData: true });
			await writing.promise;
			const waiting = handlers.move({ lishID: 'x', newDirectory: join(base, 'to'), moveData: true }).then(
				() => 'moved',
				error => error.code
			);
			await Bun.sleep(20);
			opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<typeof openFile>) {
				reading.resolve();
				await readGate.promise;
				return openFile.apply(this, args);
			} as never);
			if (when === 'queued') {
				// The verification of another item is under way.
				const other = join(base, 'other');
				await mkdir(other);
				for (const { path } of files) await writeFile(join(other, path), CONTENT);
				data.addDataset({ id: 'other', created: '2026-01-01T00:00:00Z', chunkSize: 1024, checksumAlgo: 'sha256', files, directory: other, chunks: [checksum] } as never, { kind: 'explicit', path: other });
				await handlers.verify({ lishID: 'other' });
				await reading.promise;
			}
			await handlers.delete({ lishID: 'x', deleteLISH: true, deleteData: false });
			await handlers.importManifest({ id: 'x', name: 'x', created: '2026-01-01T00:00:00Z', chunkSize: 1024, checksumAlgo: 'sha256', files } as never, again, { enableSharing: false, enableDownloading: false, acceptUnverified: true });
			await reading.promise;
			writeGate.resolve();
			await writer;
			await Bun.sleep(50);
			readGate.resolve();
			expect(await waiting).toBe('INTERNAL_ERROR');
			for (let waited = 0; (isBusy('x') || data.isVerifyPending('x' as never)) && waited < 300; waited++) await Bun.sleep(10);
			expect(isBusy('x')).toBe(false);
			expect(data.isVerifyPending('x' as never)).toBe(false);
			expect(data.getMissingChunks('x' as never)).toEqual([]);
		} finally {
			writeGate.resolve();
			readGate.resolve();
			opening?.mockRestore();
			preparing.mockRestore();
		}
	});
