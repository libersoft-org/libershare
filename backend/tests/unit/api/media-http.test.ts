import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { ChunkDemand } from '../../../src/protocol/chunk-demand.ts';
import { MediaSessions, type MediaLimits, type MediaSource } from '../../../src/media/media-sessions.ts';
import { mediaResponse } from '../../../src/api/media-http.ts';
import { type ChunkID, type LISHid } from '@shared';

const hash = (text: string): ChunkID => new Bun.CryptoHasher('sha256').update(text).digest('hex') as ChunkID;
const ID = 'media-http-lish' as LISHid;
const CHUNKS = ['aaaa', 'bbbb', 'cc'];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A 10-byte file in three chunks and one open session on it; `stored` says how many chunks are there. */
async function setup(stored = CHUNKS.length, limits: Partial<MediaLimits> = {}) {
	const base = await mkdtemp(join(tmpdir(), 'lish-media-http-'));
	const db = openDatabase(base);
	const data = new DataServer(db);
	const dir = join(base, 'data');
	await mkdir(dir);
	await writeFile(join(dir, 'film.mkv'), CHUNKS.slice(0, stored).join('').padEnd(10, '\0'));
	data.addDataset({ id: ID, name: 'film', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', directory: dir, files: [{ path: 'film.mkv', size: 10, checksums: CHUNKS.map(hash) }] }, { kind: 'explicit', path: dir });
	for (const chunk of CHUNKS.slice(0, stored)) data.markChunkDownloaded(ID, hash(chunk));
	const demand = new ChunkDemand();
	const source: MediaSource = { acquire: async (_id, mode) => ({ mode, download: { demand, prepareFile: async () => {}, findPeersNow: () => {}, isDestroyed: () => false, isDisabled: () => false } }), release: async () => {}, keep: async () => {}, removeData: async () => {} };
	const sessions = new MediaSessions({ dataServer: data, source, emit: () => {}, limits });
	const session = await sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
	const store = async (index: number): Promise<void> => {
		await data.writeChunk({ kind: 'explicit', path: dir }, data.get(ID)!, 0, index, new TextEncoder().encode(CHUNKS[index]!));
		data.markChunkDownloaded(ID, hash(CHUNKS[index]!));
	};
	cleanups.push(async () => {
		await sessions.shutdown();
		db.close();
		await rm(base, { recursive: true, force: true });
	});
	const get = (range?: string, init: RequestInit = {}): Response => mediaResponse(new Request(`http://node/media/${session.sessionID}`, { ...init, headers: range ? { Range: range } : {} }), session.sessionID, sessions);
	return { sessions, session, demand, store, get };
}

describe('media bytes over HTTP', () => {
	it('serves the whole file and any single range of it', async () => {
		const t = await setup();
		const whole = t.get();
		expect(whole.status).toBe(200);
		expect(whole.headers.get('accept-ranges')).toBe('bytes');
		expect(whole.headers.get('content-length')).toBe('10');
		expect(await whole.text()).toBe('aaaabbbbcc');
		for (const [range, body, contentRange] of [
			['bytes=2-6', 'aabbb', 'bytes 2-6/10'],
			['bytes=8-', 'cc', 'bytes 8-9/10'],
			['bytes=-3', 'bcc', 'bytes 7-9/10'],
			['bytes=4-100', 'bbbbcc', 'bytes 4-9/10'],
			['bytes=0-0', 'a', 'bytes 0-0/10'],
		] as const) {
			const response = t.get(range);
			expect(response.status).toBe(206);
			expect(response.headers.get('content-range')).toBe(contentRange);
			expect(response.headers.get('content-length')).toBe(String(body.length));
			expect(await response.text()).toBe(body);
		}
	});

	it('answers a range it cannot satisfy with 416 and the size, and other mistakes plainly', async () => {
		const t = await setup();
		for (const range of ['bytes=10-', 'bytes=20-30', 'bytes=5-2', 'bytes=a-b', 'bytes=-']) {
			const response = t.get(range);
			expect(response.status).toBe(416);
			expect(response.headers.get('content-range')).toBe('bytes */10');
		}
		// RFC 9110 14.2: a range unit the server does not know MUST be ignored, and a server MAY
		// ignore a request for several ranges; either way the whole file is the answer.
		for (const range of ['bytes=0-1,4-5', 'chunks=0-1']) {
			const response = t.get(range);
			expect(response.status).toBe(200);
			expect(response.headers.get('content-range')).toBeNull();
			expect(await response.text()).toBe('aaaabbbbcc');
		}
		expect(mediaResponse(new Request('http://node/media/none'), 'none', t.sessions).status).toBe(404);
		expect(t.get(undefined, { method: 'POST' }).status).toBe(405);
		const head = t.get('bytes=2-6', { method: 'HEAD' });
		expect(head.status).toBe(206);
		expect(head.headers.get('content-length')).toBe('5');
		expect(await head.text()).toBe('');
	});

	it('sends what is stored and waits with the rest until it is downloaded', async () => {
		const t = await setup(1);
		const reader = t.get('bytes=2-9').body!.getReader();
		expect(new TextDecoder().decode((await reader.read()).value)).toBe('aa');
		let next: string | undefined;
		const pending = reader.read().then(part => void (next = new TextDecoder().decode(part.value)));
		await Bun.sleep(20);
		expect(next).toBeUndefined();
		expect(t.demand.blocking()).toEqual([hash('bbbb')]);
		await t.store(1);
		await pending;
		expect(next).toBe('bbbb');
		await t.store(2);
		expect(new TextDecoder().decode((await reader.read()).value)).toBe('cc');
		expect((await reader.read()).done).toBe(true);
	});

	it('cuts the body off when the session ends, instead of padding it', async () => {
		const t = await setup(1);
		const reader = t.get().body!.getReader();
		await reader.read();
		const failed = reader.read().then(
			() => 'resolved',
			() => 'errored'
		);
		await Bun.sleep(10);
		t.sessions.close(t.session.sessionID);
		expect(await failed).toBe('errored');
	});

	it('a player that closes the connection takes its waiting read with it', async () => {
		const t = await setup(1);
		const abort = new AbortController();
		const reader = t.get('bytes=4-', { signal: abort.signal }).body!.getReader();
		const failed = reader.read().then(
			() => 'resolved',
			() => 'errored'
		);
		await Bun.sleep(10);
		expect(t.demand.blocking()).toEqual([hash('bbbb')]);
		abort.abort();
		expect(await failed).toBe('errored');
		expect(t.demand.blocking()).toEqual([]);
		// The session itself lives on for the player's next request.
		expect(t.sessions.has(t.session.sessionID)).toBe(true);
	});

	// A player with a full buffer stops reading and keeps the connection open, and one that reads
	// over HTTP alone (mpv, VLC) sends no keepalive. The open response is its sign of life.
	it('keeps a session alive while a response to it is open, even when nobody reads from it', async () => {
		const t = await setup(CHUNKS.length, { leaseMs: 200 });
		const reader = t.get().body!.getReader();
		await reader.read();
		await Bun.sleep(700);
		expect(t.sessions.has(t.session.sessionID)).toBe(true);
		await reader.cancel();
		await Bun.sleep(700);
		// Dropped by the player: the lease runs again.
		expect(t.sessions.has(t.session.sessionID)).toBe(false);
	});

	it('lets the lease run again once a response has been sent in full', async () => {
		const t = await setup(CHUNKS.length, { leaseMs: 200 });
		expect(await t.get('bytes=0-3').text()).toBe('aaaa');
		await Bun.sleep(700);
		expect(t.sessions.has(t.session.sessionID)).toBe(false);
	});
});
