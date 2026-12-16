import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm, rename, symlink } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { markSlotPresent } from '../../../src/db/lishs-chunks.ts';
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

/** A file and one open session on it. An optional second file holds a single shared chunk. */
async function setup(stored = CHUNKS.length, limits: Partial<MediaLimits> = {}, chunks = CHUNKS, sharedChunk?: string) {
	const base = await mkdtemp(join(tmpdir(), 'lish-media-http-'));
	const db = openDatabase(base);
	const data = new DataServer(db);
	const dir = join(base, 'data');
	await mkdir(dir);
	const size = chunks.join('').length;
	await writeFile(join(dir, 'film.mkv'), chunks.slice(0, stored).join('').padEnd(size, '\0'));
	const files = [{ path: 'film.mkv', size, checksums: chunks.map(hash) }];
	if (sharedChunk) {
		await writeFile(join(dir, 'other.mkv'), sharedChunk);
		files.push({ path: 'other.mkv', size: sharedChunk.length, checksums: [hash(sharedChunk)] });
	}
	data.addDataset({ id: ID, name: 'film', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', directory: dir, files }, { kind: 'explicit', path: dir });
	for (const chunk of chunks.slice(0, stored)) data.markChunkDownloaded(ID, hash(chunk));
	if (sharedChunk) markSlotPresent(db, ID, 1, 0);
	const demand = new ChunkDemand();
	const source: MediaSource = { acquire: async (_id, mode) => ({ mode, download: { demand, prepareFile: async () => {}, findPeersNow: () => {}, isDestroyed: () => false, isDisabled: () => false, getPeerCount: () => 1 } }), release: async () => {}, keep: async () => {}, removeData: async () => {} };
	const sessions = new MediaSessions({ dataServer: data, source, emit: () => {}, limits });
	const session = await sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
	const store = async (index: number): Promise<void> => {
		await data.writeChunk({ kind: 'explicit', path: dir }, data.get(ID)!, 0, index, new TextEncoder().encode(chunks[index]!));
		data.markChunkDownloaded(ID, hash(chunks[index]!));
	};
	cleanups.push(async () => {
		await sessions.shutdown();
		db.close();
		await rm(base, { recursive: true, force: true });
	});
	const get = (range?: string, init: RequestInit = {}, limit?: number): Promise<Response> => mediaResponse(new Request(`http://node/media/${session.sessionID}`, { ...init, headers: range ? { Range: range } : {} }), session.sessionID, sessions, limit);
	return { sessions, session, demand, store, get };
}

describe('media bytes over HTTP', () => {
	it('serves the whole file and any single range of it', async () => {
		const t = await setup();
		const whole = await t.get();
		expect(whole.status).toBe(200);
		expect(whole.headers.get('accept-ranges')).toBe('bytes');
		expect(whole.headers.get('content-length')).toBe('10');
		expect(await whole.text()).toBe('aaaabbbbcc');
		for (const [range, body, contentRange] of [
			['bytes=2-6', 'aabbb', 'bytes 2-6/10'],
			['Bytes=2-6', 'aabbb', 'bytes 2-6/10'],
			['bytes=4-6', 'bbb', 'bytes 4-6/10'],
			['bytes=8-', 'cc', 'bytes 8-9/10'],
			['bytes=3-', 'abbbbcc', 'bytes 3-9/10'],
			['bytes=-3', 'bcc', 'bytes 7-9/10'],
			['bytes=4-100', 'bbbbcc', 'bytes 4-9/10'],
			['bytes=0-0', 'a', 'bytes 0-0/10'],
			['bytes=9-9', 'c', 'bytes 9-9/10'],
			['bytes=-1', 'c', 'bytes 9-9/10'],
			['bytes=9-', 'c', 'bytes 9-9/10'],
		] as const) {
			const response = await t.get(range);
			expect(response.status).toBe(206);
			expect(response.headers.get('content-range')).toBe(contentRange);
			expect(response.headers.get('connection')).toBe(range.endsWith('-') ? 'close' : null);
			expect(response.headers.get('content-length')).toBe(String(body.length));
			expect(await response.text()).toBe(body);
		}
	});

	it('reads a shared chunk from its stored copy instead of sending a hole in the requested file', async () => {
		const t = await setup(0, {}, ['aaaa', 'bbbb'], 'aaaa');
		await t.store(1);
		expect(await (await t.get('bytes=1-7')).text()).toBe('aaabbbb');
		expect(await (await t.get('bytes=1-')).text()).toBe('aaabbbb');
		expect(await t.sessions.storedPath(t.session.sessionID, 1)).toBeNull();
		if (process.platform !== 'win32') expect(await t.sessions.storedPath(t.session.sessionID, 4)).toEndWith('film.mkv');
	});

	it('serves an empty file without requesting a chunk and rejects every byte range on it', async () => {
		const t = await setup(0, {}, []);
		for (const method of ['GET', 'HEAD']) {
			const whole = await t.get(undefined, { method });
			expect(whole.status).toBe(200);
			expect(whole.headers.get('content-length')).toBe('0');
			expect(await whole.text()).toBe('');
			for (const range of ['bytes=0-', 'bytes=0-0', 'bytes=-1']) {
				const response = await t.get(range, { method });
				expect(response.status).toBe(416);
				expect(response.headers.get('content-range')).toBe('bytes */0');
			}
		}
		expect(t.demand.blocking()).toEqual([]);
		expect(t.sessions.status(t.session.sessionID).stored).toEqual([]);
	});

	// Safari asks for ranges with an end, up to the whole file, and wants each answer's length: a range
	// with an end is read before it is sent, at most `limit` of it, and the player asks on for the rest.
	it('answers a range with an end with its exact length, at most the limit of it', async () => {
		const t = await setup();
		const first = await t.get('bytes=0-9', {}, 4);
		expect(first.headers.get('content-range')).toBe('bytes 0-3/10');
		expect(first.headers.get('content-length')).toBe('4');
		expect(await first.text()).toBe('aaaa');
		let received = '';
		for (let asks = 0; asks < 10 && received.length < 10; asks++) {
			const response = await t.get(`bytes=${received.length}-9`, {}, 3);
			expect(response.headers.get('content-range')).toMatch(new RegExp(`^bytes ${received.length}-\\d+/10$`));
			received += await response.text();
		}
		expect(received).toBe('aaaabbbbcc');
	});

	it('answers a range it cannot satisfy with 416 and the size, and other mistakes plainly', async () => {
		const t = await setup();
		for (const range of ['bytes=10-', 'bytes=20-30', 'bytes=5-2', 'bytes=a-b', 'bytes=-']) {
			const response = await t.get(range);
			expect(response.status).toBe(416);
			expect(response.headers.get('content-range')).toBe('bytes */10');
		}
		// RFC 9110 14.2: a range unit the server does not know MUST be ignored, and a server MAY
		// ignore a request for several ranges; either way the whole file is the answer.
		for (const range of ['bytes=0-1,4-5', 'chunks=0-1']) {
			const response = await t.get(range);
			expect(response.status).toBe(200);
			expect(response.headers.get('content-range')).toBeNull();
			expect(await response.text()).toBe('aaaabbbbcc');
		}
		expect((await mediaResponse(new Request('http://node/media/none'), 'none', t.sessions)).status).toBe(404);
		expect((await t.get(undefined, { method: 'POST' })).status).toBe(405);
		const head = await t.get('bytes=2-6', { method: 'HEAD' });
		expect(head.status).toBe(206);
		expect(head.headers.get('content-length')).toBe('5');
		expect(await head.text()).toBe('');
	});

	it('answers a range of a part not downloaded yet once it is there', async () => {
		const t = await setup(1);
		expect(await (await t.get('bytes=2-3')).text()).toBe('aa');
		let answer: Response | undefined;
		const pending = t.get('bytes=2-7').then(response => void (answer = response));
		await Bun.sleep(20);
		expect(answer).toBeUndefined();
		expect(t.demand.blocking()).toEqual([hash('bbbb')]);
		await t.store(1);
		await pending;
		expect(answer!.headers.get('content-range')).toBe('bytes 2-7/10');
		expect(await answer!.text()).toBe('aabbbb');
	});

	it('answers a waiting range with 404 when its session ends meanwhile, and keeps it alive until then', async () => {
		const t = await setup(1, { leaseMs: 150 });
		const pending = t.get('bytes=4-7');
		await Bun.sleep(500);
		// The wait for the chunk counted as a sign of life.
		expect(t.sessions.has(t.session.sessionID)).toBe(true);
		t.sessions.close(t.session.sessionID);
		expect((await pending).status).toBe(404);
	});

	it('streams the whole file, and a range without an end, part by part while it downloads', async () => {
		const t = await setup(1);
		expect(new TextDecoder().decode((await (await t.get('bytes=2-')).body!.getReader().read()).value)).toBe('aa');
		const reader = (await t.get()).body!.getReader();
		expect(new TextDecoder().decode((await reader.read()).value)).toBe('aaaa');
		let next: string | undefined;
		const pending = reader.read().then(part => void (next = new TextDecoder().decode(part.value)));
		await Bun.sleep(20);
		expect(next).toBeUndefined();
		await t.store(1);
		await pending;
		expect(next).toBe('bbbb');
		await t.store(2);
		expect(new TextDecoder().decode((await reader.read()).value)).toBe('cc');
		expect((await reader.read()).done).toBe(true);
	});

	it('answers with 404 when the session closes during the stored-file check', async () => {
		const t = await setup();
		t.sessions.storedPath = async () => {
			t.sessions.close(t.session.sessionID);
			return null;
		};
		expect((await t.get('bytes=4-')).status).toBe(404);
	});

	it('cancelling an open response stops its blocked read and clears the stall', async () => {
		const t = await setup(1, { stallMs: 20 });
		const reader = (await t.get('bytes=4-')).body!.getReader();
		const pending = reader.read();
		await Bun.sleep(100);
		expect(t.sessions.status(t.session.sessionID).state).toBe('stalled');
		await reader.cancel();
		await pending;
		await Bun.sleep(0);
		expect(t.demand.blocking()).toEqual([]);
		expect(t.sessions.status(t.session.sessionID).state).toBe('ready');
	});

	it('cancelling one of two overlapping stalled ranges leaves the other waiting', async () => {
		const t = await setup(1, { stallMs: 20 });
		const reader = (await t.get('bytes=4-')).body!.getReader();
		const pending = reader.read();
		const other = t.get('bytes=5-6');
		await Bun.sleep(100);
		expect(t.demand.blocking()).toEqual([hash('bbbb'), hash('bbbb')]);
		await reader.cancel();
		await pending;
		await Bun.sleep(0);
		expect(t.sessions.status(t.session.sessionID).state).toBe('stalled');
		expect(t.demand.blocking()).toEqual([hash('bbbb')]);
		await t.store(1);
		expect(await (await other).text()).toBe('bb');
		expect(t.sessions.status(t.session.sessionID).state).toBe('ready');
		expect(t.demand.blocking()).toEqual([]);
	});

	it('cuts the body off when the session ends, instead of padding it', async () => {
		const t = await setup(1);
		const reader = (await t.get()).body!.getReader();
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
		const answer = t.get('bytes=4-7', { signal: abort.signal });
		await Bun.sleep(10);
		expect(t.demand.blocking()).toEqual([hash('bbbb')]);
		abort.abort();
		expect((await answer).status).toBe(500);
		expect(t.demand.blocking()).toEqual([]);
		// The session itself lives on for the player's next request.
		expect(t.sessions.has(t.session.sessionID)).toBe(true);
	});

	// WebKitGTK seeks only in an answer with a length, and a body read part by part has none. The
	// rest of a file that is all stored goes out as the file, which Bun sends with its length.
	it.skipIf(process.platform === 'win32')('sends the stored rest of a file as the file, and only that', async () => {
		const t = await setup(2);
		expect(await t.sessions.storedPath(t.session.sessionID, 0)).toBeNull();
		await t.store(2);
		const path = await t.sessions.storedPath(t.session.sessionID, 3);
		expect(path).toEndWith('film.mkv');
		const response = await t.get('bytes=3-');
		expect(response.headers.get('content-range')).toBe('bytes 3-9/10');
		expect(response.headers.get('content-length')).toBe('7');
		expect(await response.text()).toBe('abbbbcc');
		// A link put in place of the file is not followed: the dataset's own walk would refuse it.
		await rename(path!, `${path}.real`);
		await symlink(`${path}.real`, path!);
		expect(await t.sessions.storedPath(t.session.sessionID, 0)).toBeNull();
	});

	// What goes over the wire, through Bun.serve itself: it drops a Content-Length set on a body read
	// part by part and sends that chunked, so only an answer read whole or sent as a file has a length.
	it.skipIf(process.platform === 'win32')('puts the length on the wire for a stored rest and a range with an end', async () => {
		const t = await setup(1);
		const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: req => mediaResponse(req, t.session.sessionID, t.sessions) });
		cleanups.push(async () => void server.stop(true));
		const wire = (range: string): Promise<string[]> =>
			new Promise(resolve => {
				let head = '';
				const socket = connect(server.port!, '127.0.0.1', () => socket.write(`GET /media/x HTTP/1.1\r\nHost: x\r\nRange: ${range}\r\n\r\n`));
				socket.on('data', chunk => {
					head += chunk.toString('latin1');
					if (!head.includes('\r\n\r\n')) return;
					socket.destroy();
					resolve(head.split('\r\n\r\n')[0]!.toLowerCase().split('\r\n'));
				});
			});
		expect(await wire('bytes=0-3')).toContain('content-length: 4');
		// The rest is not all stored: read part by part, without a length.
		expect(await wire('bytes=2-')).toContain('transfer-encoding: chunked');
		await t.store(1);
		await t.store(2);
		const stored = await wire('bytes=2-');
		expect(stored).toContain('content-length: 8');
		expect(stored).toContain('content-range: bytes 2-9/10');
		expect(stored.some(line => line.startsWith('transfer-encoding'))).toBe(false);
	});

	it.skipIf(process.platform === 'win32')('keeps a session alive while its file is being sent, but not for ever', async () => {
		const t = await setup(CHUNKS.length, { leaseMs: 150, sendingLeaseMs: 700 });
		const abort = new AbortController();
		await t.get('bytes=2-', { signal: abort.signal });
		await Bun.sleep(450);
		expect(t.sessions.has(t.session.sessionID)).toBe(true);
		// Dropped by the player: the short lease runs again.
		abort.abort();
		await Bun.sleep(450);
		expect(t.sessions.has(t.session.sessionID)).toBe(false);
		// Sent whole to a player that went away without a word: it ends after the longer lease.
		const u = await setup(CHUNKS.length, { leaseMs: 150, sendingLeaseMs: 700 });
		await u.get('bytes=2-');
		await Bun.sleep(450);
		u.sessions.keepalive(u.session.sessionID);
		await Bun.sleep(450);
		expect(u.sessions.has(u.session.sessionID)).toBe(true);
		await Bun.sleep(900);
		expect(u.sessions.has(u.session.sessionID)).toBe(false);
	});

	// A player with a full buffer stops reading and keeps the connection open, and one that reads
	// over HTTP alone (mpv, VLC) sends no keepalive. The open response is its sign of life.
	it('keeps a session alive while a response to it is open, even when nobody reads from it', async () => {
		const t = await setup(CHUNKS.length, { leaseMs: 200 });
		// Read part by part, as when the file is not all stored or cannot be sent as a file.
		t.sessions.storedPath = async () => null;
		const reader = (await t.get()).body!.getReader();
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
		expect(await (await t.get('bytes=0-3')).text()).toBe('aaaa');
		await Bun.sleep(700);
		expect(t.sessions.has(t.session.sessionID)).toBe(false);
	});
});
