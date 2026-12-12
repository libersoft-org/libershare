import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { useDataset } from '../../../src/api/busy.ts';
import { type ChunkID } from '@shared';

const hash = (text: string): ChunkID => new Bun.CryptoHasher('sha256').update(text).digest('hex') as ChunkID;
const exists = (path: string): Promise<boolean> =>
	access(path).then(
		() => true,
		() => false
	);

/** A LISH whose folder holds `files` (name → contents); nothing of its own data is in it. */
async function stored(files: Record<string, string>) {
	const base = await mkdtemp(join(tmpdir(), 'lish-delete-empty-'));
	const db = openDatabase(base);
	const data = new DataServer(db);
	const folder = join(base, 'item');
	await mkdir(folder);
	for (const [name, contents] of Object.entries(files)) await writeFile(join(folder, name), contents);
	data.addDataset({ id: 'item', name: 'item', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', directory: folder, files: [{ path: 'film.avi', size: 4, checksums: [hash('abcd')] }] }, { kind: 'explicit', path: folder });
	const handlers = initLISHsHandlers(
		data,
		() => {},
		() => {},
		await Settings.create(base)
	);
	return {
		folder,
		handlers,
		data,
		async close() {
			await handlers.stopVerifyAll();
			db.close();
			await rm(base, { recursive: true, force: true });
		},
	};
}

// An item stored only to be played, with nothing to play in it, is taken out again: nothing was
// downloaded into its folder, which then goes too.
test('takes the empty folder of a deleted LISH with it when asked to', async () => {
	const t = await stored({});
	try {
		expect(await t.handlers.delete({ lishID: 'item', deleteLISH: true, deleteData: false, deleteEmptyFolder: true })).toBe(true);
		expect(t.data.get('item')).toBeNull();
		expect(await exists(t.folder)).toBe(false);
	} finally {
		await t.close();
	}
});

// The folder may be one the user had before, with files of the same names as the item's: nothing in
// it is touched, and the folder stays.
test('leaves a folder that holds anything, and a folder nobody asked to remove', async () => {
	const t = await stored({ 'film.avi': 'mine', 'notes.txt': 'mine too' });
	try {
		expect(await t.handlers.delete({ lishID: 'item', deleteLISH: true, deleteData: false, deleteEmptyFolder: true })).toBe(true);
		expect(await exists(join(t.folder, 'film.avi'))).toBe(true);
		expect(await exists(join(t.folder, 'notes.txt'))).toBe(true);
	} finally {
		await t.close();
	}
	const u = await stored({});
	try {
		expect(await u.handlers.delete({ lishID: 'item', deleteLISH: true, deleteData: false })).toBe(true);
		expect(await exists(u.folder)).toBe(true);
	} finally {
		await u.close();
	}
});

const cancelChoice = { lishID: 'item', deleteLISH: true, deleteData: false, deleteEmptyFolder: true };

test('cancelling a file choice leaves another player running, but explicit removal closes it', async () => {
	const t = await stored({});
	const reader = useDataset('item')!;
	reader.signal.addEventListener('abort', reader.release);
	try {
		expect(await t.handlers.delete(cancelChoice)).toBe(false);
		expect(reader.signal.aborted).toBe(false);
		expect(t.data.get('item')).not.toBeNull();
		expect(await t.handlers.delete({ lishID: 'item', deleteLISH: true, deleteData: false })).toBe(true);
		expect(reader.signal.aborted).toBe(true);
		expect(await exists(t.folder)).toBe(true);
	} finally {
		reader.release();
		await t.close();
	}
});

const otherActions: Record<string, (data: DataServer) => void> = {
	download: data => data.setDownloadEnabled('item', true),
	share: data => data.setUploadEnabled('item', true),
	keep: data => data.changeMediaState('item', null, 'kept'),
	stream: data => data.changeMediaState('item', null, 'temporary'),
	finish: data => data.markChunkDownloaded('item', hash('abcd')),
};
for (const [action, claim] of Object.entries(otherActions)) {
	test(`cancelling a file choice after another client chose to ${action} preserves the item`, async () => {
		const t = await stored({});
		try {
			claim(t.data);
			expect(await t.handlers.delete(cancelChoice)).toBe(false);
			expect(t.data.get('item')).not.toBeNull();
			expect(await exists(t.folder)).toBe(true);
		} finally {
			await t.close();
		}
	});
}
