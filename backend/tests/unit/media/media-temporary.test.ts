import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { ChunkDemand } from '../../../src/protocol/chunk-demand.ts';
import { MediaSessions, type MediaLimits, type MediaSource } from '../../../src/media/media-sessions.ts';
import { clearBusy, setBusy } from '../../../src/api/busy.ts';
import { ErrorCodes, type ChunkID, type LISHid } from '@shared';

const hash = (text: string): ChunkID => new Bun.CryptoHasher('sha256').update(text).digest('hex') as ChunkID;
const ID = 'media-temporary-lish' as LISHid;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	clearBusy(ID);
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A stored LISH of two files with nothing downloaded; `onDisk` puts the first file there as the user's own. */
async function setup(limits: Partial<MediaLimits> = {}, onDisk = false) {
	const base = await mkdtemp(join(tmpdir(), 'lish-media-temporary-'));
	const db = openDatabase(base);
	const data = new DataServer(db);
	const dir = join(base, 'data');
	if (onDisk) {
		await mkdir(dir);
		await writeFile(join(dir, 'one.mkv'), 'aaaa');
	}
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
	const calls = { prepared: [] as number[], kept: 0, removed: 0, released: 0 };
	const source: MediaSource = {
		acquire: async (_lishID, mode) => ({ mode, download: { demand: new ChunkDemand(), prepareFile: async index => void calls.prepared.push(index), findPeersNow: () => {}, isDestroyed: () => false, isDisabled: () => false, getPeerCount: () => 1 } }),
		release: async () => void calls.released++,
		keep: async () => void calls.kept++,
		removeData: async () => void calls.removed++,
	};
	const sessions = new MediaSessions({ dataServer: data, source, emit: () => {}, limits });
	cleanups.push(async () => {
		await sessions.shutdown();
		db.close();
		await rm(base, { recursive: true, force: true });
	});
	return { data, sessions, calls, source };
}

const code = (promise: Promise<unknown>): Promise<unknown> =>
	promise.then(
		() => 'resolved',
		error => (error as { code?: string }).code ?? String(error)
	);

describe('data fetched only for playing', () => {
	it('is marked temporary with every file left out; the played one is then prepared by the download', async () => {
		const t = await setup();
		const s = await t.sessions.open({ lishID: ID, fileIndex: 1, mode: 'stream' });
		expect(s.temporary).toBe(true);
		expect(t.data.getMediaState(ID)).toBe('temporary');
		expect(t.data.getUnpreparedFiles(ID)).toEqual([0, 1]);
		expect(t.calls.prepared).toEqual([1]);
	});

	it('is never made of data the user already has, downloads, or asked to save', async () => {
		const onDisk = await setup({}, true);
		expect((await onDisk.sessions.open({ lishID: ID, fileIndex: 1, mode: 'stream' })).temporary).toBe(false);
		expect(onDisk.data.getMediaState(ID)).toBeNull();
		expect(onDisk.data.getUnpreparedFiles(ID)).toEqual([]);

		const saving = await setup();
		expect((await saving.sessions.open({ lishID: ID, fileIndex: 1, mode: 'save' })).temporary).toBe(false);
		expect(saving.data.getMediaState(ID)).toBeNull();

		const wanted = await setup();
		wanted.data.setDownloadEnabled(ID, true);
		expect((await wanted.sessions.open({ lishID: ID, fileIndex: 1, mode: 'stream' })).temporary).toBe(false);
		expect(wanted.data.getMediaState(ID)).toBeNull();
	});

	for (const action of ['relocate', 'reimport']) {
		it(`does not remove an existing copy after a stream and a ${action}`, async () => {
			const t = await setup();
			const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
			t.sessions.close(s.sessionID);
			const lish = t.data.get(ID)!;
			const path = join(lish.directory!, '..', 'own');
			await mkdir(path);
			await writeFile(join(path, 'one.mkv'), 'aaaa');
			const root = { kind: 'explicit' as const, path };
			if (action === 'relocate') t.data.relocateDataset(ID, root);
			else t.data.addDataset({ ...lish, directory: path }, root);
			await t.sessions.resume();
			expect(t.calls.removed).toBe(0);
			expect(t.data.get(ID)?.directory).toBe(path);
			expect(t.data.getMediaState(ID)).toBe('kept');
		});
	}

	it('cannot redirect a removal that has already started to another directory', async () => {
		const t = await setup();
		const lish = t.data.get(ID)!;
		const root = { kind: 'explicit' as const, path: join(lish.directory!, '..', 'other') };
		t.data.changeMediaState(ID, null, 'deleting');
		expect(() => t.data.relocateDataset(ID, root)).toThrow(ErrorCodes.MEDIA_DELETING);
		expect(() => t.data.addDataset({ ...lish, directory: root.path }, root)).toThrow(ErrorCodes.MEDIA_DELETING);
		expect(t.data.get(ID)?.directory).toBe(lish.directory);
	});

	it('keeps all files when the user enables downloading during the disk check', async () => {
		const t = await setup();
		const open = t.data.openDataset.bind(t.data);
		t.data.openDataset = id => {
			t.data.setDownloadEnabled(id, true);
			return open(id);
		};
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		expect(s.temporary).toBe(false);
		expect(t.data.getUnpreparedFiles(ID)).toEqual([]);
	});

	it('is removed some time after its last session, and the LISH is ordinary again', async () => {
		const t = await setup({ cleanupGraceMs: 40 });
		const s = await t.sessions.open({ lishID: ID, fileIndex: 1, mode: 'stream' });
		t.sessions.close(s.sessionID);
		await Bun.sleep(15);
		expect(t.calls.removed).toBe(0);
		await Bun.sleep(120);
		expect(t.calls.removed).toBe(1);
		expect(t.data.getMediaState(ID)).toBeNull();
		expect(t.data.getUnpreparedFiles(ID)).toEqual([]);
	});

	it('stays when a session opens again in time, and while the user wants the LISH', async () => {
		const t = await setup({ cleanupGraceMs: 40 });
		const first = await t.sessions.open({ lishID: ID, fileIndex: 1, mode: 'stream' });
		t.sessions.close(first.sessionID);
		await Bun.sleep(15);
		const second = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		expect(second.temporary).toBe(true);
		await Bun.sleep(120);
		expect(t.calls.removed).toBe(0);
		// Sharing switched on by hand, without keeping: nothing is removed as long as that stands.
		t.data.setUploadEnabled(ID, true);
		t.sessions.close(second.sessionID);
		await Bun.sleep(120);
		expect(t.calls.removed).toBe(0);
		expect(t.data.getMediaState(ID)).toBe('temporary');
	});

	it('kept by the user, it becomes their download and is never removed', async () => {
		const t = await setup({ cleanupGraceMs: 30 });
		const s = await t.sessions.open({ lishID: ID, fileIndex: 1, mode: 'stream' });
		await t.sessions.setKeep(ID);
		expect(t.data.getMediaState(ID)).toBe('kept');
		expect(t.calls.kept).toBe(1);
		await t.sessions.setKeep(ID);
		expect(t.calls.kept).toBe(2);
		t.sessions.close(s.sessionID);
		await Bun.sleep(100);
		expect(t.calls.removed).toBe(0);
	});

	it('does not release the stream while its next session is opening', async () => {
		const t = await setup();
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		const acquire = t.source.acquire;
		const started = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		t.source.acquire = async (id, mode) => {
			started.resolve();
			await resume.promise;
			return acquire(id, mode);
		};
		const next = t.sessions.open({ lishID: ID, fileIndex: 1, mode: 'stream' });
		await started.promise;
		t.sessions.close(s.sessionID);
		await Bun.sleep(10);
		resume.resolve();
		await next;
		expect(t.calls.released).toBe(0);
	});

	it('does not arm a new cleanup when shutdown closes the last player', async () => {
		const t = await setup({ cleanupGraceMs: 20 });
		await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		await t.sessions.shutdown();
		await Bun.sleep(100);
		expect(t.calls.released).toBe(1);
		expect(t.calls.removed).toBe(0);
	});

	it('closes an opening session before a reset finishes and accepts a fresh one afterwards', async () => {
		const t = await setup();
		const acquire = t.source.acquire;
		const started = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		t.source.acquire = async (id, mode) => {
			started.resolve();
			await resume.promise;
			return acquire(id, mode);
		};
		const first = code(t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' }));
		await started.promise;
		const reset = t.sessions.endAll();
		resume.resolve();
		await reset;
		expect(await first).toBe(ErrorCodes.DATASET_BUSY);
		expect(t.calls.released).toBe(1);
		expect(await code(t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' }))).toBe('resolved');
	});

	// Asked to keep after the removal had finished, setKeep used to answer success and leave
	// nothing: no data, no download. Keeping what holds nothing can only mean downloading it.
	it('kept after its removal, it is downloaded; data the user holds is left as it is', async () => {
		const t = await setup({ cleanupGraceMs: 20 });
		const s = await t.sessions.open({ lishID: ID, fileIndex: 1, mode: 'stream' });
		t.sessions.close(s.sessionID);
		for (let i = 0; i < 40 && t.calls.removed === 0; i++) await Bun.sleep(10);
		expect(t.data.getMediaState(ID)).toBeNull();
		await t.sessions.setKeep(ID);
		expect(t.calls.kept).toBe(1);

		const holding = await setup();
		holding.data.markChunkDownloaded(ID, hash('aaaa'));
		await holding.sessions.setKeep(ID);
		expect(holding.calls.kept).toBe(0);
	});

	it('does not report a successful keep while the dataset is busy', async () => {
		const t = await setup();
		t.data.changeMediaState(ID, null, 'temporary');
		setBusy(ID, 'verifying');
		expect(await code(t.sessions.setKeep(ID))).toBe(ErrorCodes.DATASET_BUSY);
		expect(t.data.getMediaState(ID)).toBe('temporary');
		expect(t.calls.kept).toBe(0);
	});

	it('cannot be kept, or opened, once its removal has started', async () => {
		const t = await setup();
		t.data.changeMediaState(ID, null, 'deleting');
		expect(await code(t.sessions.setKeep(ID))).toBe(ErrorCodes.MEDIA_DELETING);
		expect(await code(t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' }))).toBe(ErrorCodes.MEDIA_DELETING);
		expect(t.calls.kept).toBe(0);
	});

	it('after a restart, removals under way are finished and leftovers removed, except what the user wants', async () => {
		const deleting = await setup();
		deleting.data.changeMediaState(ID, null, 'deleting');
		await deleting.sessions.resume();
		expect(deleting.calls.removed).toBe(1);
		expect(deleting.data.getMediaState(ID)).toBeNull();

		const leftover = await setup();
		leftover.data.changeMediaState(ID, null, 'temporary');
		leftover.data.setFilesPrepared(ID, false);
		await leftover.sessions.resume();
		expect(leftover.calls.removed).toBe(1);
		expect(leftover.data.getUnpreparedFiles(ID)).toEqual([]);

		const wanted = await setup();
		wanted.data.changeMediaState(ID, null, 'temporary');
		wanted.data.setDownloadEnabled(ID, true);
		await wanted.sessions.resume();
		expect(wanted.calls.removed).toBe(0);
		expect(wanted.data.getMediaState(ID)).toBe('temporary');
	});
});

describe('data of a LISH the user shares', () => {
	it('is fetched for the played file only, and stays: it was their choice to offer it', async () => {
		const t = await setup({ cleanupGraceMs: 30 });
		t.data.setUploadEnabled(ID, true);
		const s = await t.sessions.open({ lishID: ID, fileIndex: 1, mode: 'stream' });
		expect(s.temporary).toBe(false);
		expect(t.data.getMediaState(ID)).toBeNull();
		expect(t.data.getUnpreparedFiles(ID)).toEqual([0, 1]);
		expect(t.calls.prepared).toEqual([1]);
		t.sessions.close(s.sessionID);
		await Bun.sleep(100);
		expect(t.calls.removed).toBe(0);
	});
});
