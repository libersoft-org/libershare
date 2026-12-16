import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { initMediaHandlers } from '../../../src/api/media.ts';
import type { MediaSource } from '../../../src/media/media-sessions.ts';
import { ErrorCodes, type ChunkID, type LISHid } from '@shared';

const hash = (text: string): ChunkID => new Bun.CryptoHasher('sha256').update(text).digest('hex') as ChunkID;
const ID = 'media-handlers-lish' as LISHid;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A complete one-file LISH and the handlers over it; a complete LISH needs no download. */
async function completeDataset() {
	const base = await mkdtemp(join(tmpdir(), 'lish-media-handlers-'));
	const db = openDatabase(base);
	const data = new DataServer(db);
	const dir = join(base, 'data');
	await mkdir(dir);
	await writeFile(join(dir, 'film.mkv'), 'aaaabbbbcc');
	data.addDataset({ id: ID, name: 'film', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', directory: dir, files: [{ path: 'film.mkv', size: 10, checksums: ['aaaa', 'bbbb', 'cc'].map(hash) }] }, { kind: 'explicit', path: dir });
	for (const chunk of ['aaaa', 'bbbb', 'cc']) data.markChunkDownloaded(ID, hash(chunk));
	const kept: string[] = [];
	const source: MediaSource = { acquire: async () => ({ mode: 'save' }), release: async () => {}, keep: async lishID => void kept.push(lishID), removeData: async () => {} };
	const events: string[] = [];
	const handlers = initMediaHandlers(data, source, event => events.push(event));
	cleanups.push(async () => {
		await handlers.sessions.shutdown();
		db.close();
		await rm(base, { recursive: true, force: true });
	});
	return { data, handlers, kept, events };
}

const code = (run: () => unknown): Promise<unknown> =>
	Promise.resolve()
		.then(run)
		.then(
			() => 'resolved',
			error => (error as { code?: string }).code ?? String(error)
		);

test('media.* opens, reports, keeps alive and closes a session', async () => {
	const t = await completeDataset();
	const session = await t.handlers.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
	expect(session).toMatchObject({ lishID: ID, fileIndex: 0, path: 'film.mkv', size: 10, temporary: false });
	expect(t.handlers.keepalive({ sessionID: session.sessionID })).toEqual({ success: true });
	expect(t.handlers.status({ sessionID: session.sessionID })).toEqual({ sessionID: session.sessionID, state: 'ready', bytesRead: 0, stored: [[0, 10]], canFetch: false });
	expect(t.handlers.close({ sessionID: session.sessionID })).toEqual({ success: true });
	// Closing again is fine; anything else on a closed session says it is gone.
	expect(t.handlers.close({ sessionID: session.sessionID })).toEqual({ success: true });
	expect(await code(() => t.handlers.keepalive({ sessionID: session.sessionID }))).toBe(ErrorCodes.MEDIA_SESSION_NOT_FOUND);
	expect(await code(() => t.handlers.status({ sessionID: session.sessionID }))).toBe(ErrorCodes.MEDIA_SESSION_NOT_FOUND);
});

test('media.* refuses a call that leaves a parameter out', async () => {
	const t = await completeDataset();
	expect(await code(() => t.handlers.open({ lishID: ID, fileIndex: 0 } as never))).toBe(ErrorCodes.MISSING_PARAMETER);
	expect(await code(() => t.handlers.open({ lishID: ID, fileIndex: 0, mode: 'download' } as never))).toBe(ErrorCodes.INVALID_INPUT_TYPE);
	expect(await code(() => t.handlers.keepalive({} as never))).toBe(ErrorCodes.MISSING_PARAMETER);
	expect(await code(() => t.handlers.setKeep({} as never))).toBe(ErrorCodes.MISSING_PARAMETER);
});

test('media.setKeep leaves ordinary data alone and turns temporary data into a download', async () => {
	const t = await completeDataset();
	expect(await t.handlers.setKeep({ lishID: ID })).toEqual({ success: true });
	expect(t.kept).toEqual([]);
	t.data.changeMediaState(ID, null, 'temporary');
	expect(await t.handlers.setKeep({ lishID: ID })).toEqual({ success: true });
	expect(t.kept).toEqual([ID]);
	expect(t.data.getMediaState(ID)).toBe('kept');
	expect(await code(() => t.handlers.setKeep({ lishID: 'unknown' }))).toBe(ErrorCodes.LISH_NOT_FOUND);
});
