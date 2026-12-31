import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { unverifiedLISHFromError, type ILISH } from '@shared';

/** LISH files with several manifests, and those the backend compresses itself. */
describe('LISH files', () => {
	let dir: string;
	let db: ReturnType<typeof openDatabase>;
	let dataServer: DataServer;
	let handlers: ReturnType<typeof initLISHsHandlers>;

	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), 'lish-import-several-'));
		db = openDatabase(dir);
		dataServer = new DataServer(db);
		handlers = initLISHsHandlers(
			dataServer,
			() => {},
			() => {},
			await Settings.create(dir)
		);
	});

	afterAll(async () => {
		await handlers.stopVerifyAll();
		db.close();
		await rm(dir, { recursive: true, force: true });
	});

	const manifest = (id: string): ILISH => ({ id, name: id, created: '2026-01-01T00:00:00.000Z', chunkSize: 1024, checksumAlgo: 'sha256', files: [{ path: 'a.bin', size: 1024, checksums: ['c0'] }] });
	const add = (lishs: ILISH[]) => handlers.importFromJSON({ json: JSON.stringify(lishs), downloadPath: join(dir, 'data'), enableSharing: false, enableDownloading: false, acceptUnverified: true });
	const stored = (): string[] =>
		dataServer
			.list()
			.map(({ id }) => id as string)
			.sort();

	it('adds none of the manifests when one of them is stored already or comes twice', async () => {
		await add([manifest('two')]);
		await expect(add([manifest('one'), manifest('two'), manifest('three')])).rejects.toMatchObject({ code: 'LISH_ALREADY_EXISTS', detail: 'two' });
		await expect(add([manifest('one'), manifest('one')])).rejects.toMatchObject({ code: 'LISH_ALREADY_EXISTS', detail: 'one' });
		expect(stored()).toEqual(['two']);
	});

	it('adds all of the manifests or none when others are added at the same time', async () => {
		const before = stored();
		const batch = ['race-a', 'race-b', 'race-c'];
		const [several, single] = await Promise.allSettled([add(batch.map(manifest)), add([manifest('race-c')])]);
		expect([several.status, single.status].sort()).toEqual(['fulfilled', 'rejected']);
		expect(stored().filter(id => !before.includes(id))).toEqual(several.status === 'fulfilled' ? batch : ['race-c']);
		if (several.status === 'rejected') expect(several.reason).toMatchObject({ code: 'LISH_ALREADY_EXISTS', detail: 'race-c' });
		for (const id of stored()) if (!before.includes(id)) await handlers.delete({ lishID: id, deleteLISH: true, deleteData: false });
	});

	it('ends two imports of the same manifests in opposite orders', async () => {
		const before = stored();
		const outcomes = await Promise.allSettled([add([manifest('turn-a'), manifest('turn-b')]), add([manifest('turn-b'), manifest('turn-a')])]);
		expect(outcomes.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
		expect(stored().filter(id => !before.includes(id))).toEqual(['turn-a', 'turn-b']);
		for (const id of ['turn-a', 'turn-b']) await handlers.delete({ lishID: id, deleteLISH: true, deleteData: false });
	});

	it('names the manifests added before the one that failed', async () => {
		const addDataset = dataServer.addDataset.bind(dataServer);
		const store = spyOn(dataServer, 'addDataset').mockImplementation((lish, ...rest) => {
			if (lish.id === 'fifth') throw new Error('disk refused the write');
			addDataset(lish, ...rest);
		});
		try {
			await expect(add([manifest('fourth'), manifest('fifth')])).rejects.toMatchObject({ code: 'INTERNAL_ERROR', detail: 'disk refused the write; added before it: fourth' });
		} finally {
			store.mockRestore();
		}
		expect(stored()).toEqual(['fourth', 'two']);
	});

	for (const ending of ['gz', 'br', 'zst']) {
		it(`compresses a LISH file whose name ends with .${ending} without being told to`, async () => {
			const data = join(dir, 'data.bin');
			await writeFile(data, 'content');
			const { lishFile, lishID } = await handlers.create({ dataPath: data, lishFile: join(dir, `plain.lish.${ending}`) }, null);
			expect(lishFile).toBe(join(dir, `plain.lish.${ending}`));
			expect((await handlers.parseFromFile({ filePath: lishFile! })).map(({ id }) => id)).toEqual([lishID]);
		});
	}

	it('makes no file for a compressed one asked for as a folder that is not there', async () => {
		const data = join(dir, 'data.bin');
		await writeFile(data, 'content');
		await expect(handlers.create({ dataPath: data, lishFile: `${join(dir, 'missing')}/`, compress: true, compressionAlgorithm: 'gzip' }, null)).rejects.toThrow();
		expect(existsSync(join(dir, 'missing', '.gz'))).toBe(false);
	});

	it('names a LISH added after the user confirmed it', async () => {
		const refused = await handlers.importFromJSON({ json: JSON.stringify(manifest('asked')), downloadPath: join(dir, 'data'), enableSharing: false, enableDownloading: false }).catch(error => error);
		const token = unverifiedLISHFromError(refused)!.token!;
		expect(await handlers.answerUnverified({ token, accept: true })).toMatchObject({ lishID: 'asked', lishIDs: ['asked'] });
	});

	it('gives a compressed LISH file the ending an import knows it by', async () => {
		const data = join(dir, 'film.bin');
		await writeFile(data, 'film');
		const { lishFile } = await handlers.create({ dataPath: data, lishFile: join(dir, 'packed.lish'), compress: true, compressionAlgorithm: 'gzip' }, null);
		expect(lishFile).toBe(join(dir, 'packed.lish.gz'));
		for (const [name, compressionAlgorithm] of [
			['named.lish.GZ', 'gzip'],
			['named.lish.gzip', 'gzip'],
			['named.lish.zstd', 'zstd'],
			// The ending decides, as in every other export.
			['other.lish.gz', 'brotli'],
		] as const) {
			const named = await handlers.create({ dataPath: data, lishFile: join(dir, name), compress: true, compressionAlgorithm }, null);
			expect(named.lishFile).toBe(join(dir, name));
			expect((await handlers.parseFromFile({ filePath: named.lishFile! })).map(({ id }) => id)).toEqual([named.lishID]);
		}
		const added = await handlers.importFromFile({ filePath: lishFile!, downloadPath: join(dir, 'data'), enableSharing: false, enableDownloading: false, acceptUnverified: true });
		expect(added?.lishID).toBeString();
	});
});
