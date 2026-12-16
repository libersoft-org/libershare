import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { ChunkDemand } from '../../../src/protocol/chunk-demand.ts';
import { BLOCKED_CHUNK_SECOND_ASK_MS } from '../../../src/protocol/constants.ts';
import { MediaSessions, type MediaLimits, type MediaSource } from '../../../src/media/media-sessions.ts';
import { clearBusy, closeDataset, datasetInUse, setBusy } from '../../../src/api/busy.ts';
import { CodedError, ErrorCodes, type ChunkID, type LISHid, type MediaMode } from '@shared';

const hash = (text: string): ChunkID => new Bun.CryptoHasher('sha256').update(text).digest('hex') as ChunkID;
const ID = 'media-session-lish' as LISHid;
const CHUNKS = ['aaaa', 'bbbb', 'cc'];
const text = (data: Uint8Array): string => new TextDecoder().decode(data);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	clearBusy(ID);
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** One file of three chunks (4 + 4 + 2 bytes), the first stored; a download that never fetches anything on its own. */
async function setup(limits: Partial<MediaLimits> = {}, complete = false) {
	const base = await mkdtemp(join(tmpdir(), 'lish-media-session-'));
	const db = openDatabase(base);
	const data = new DataServer(db);
	const dir = join(base, 'data');
	await mkdir(dir);
	await writeFile(join(dir, 'film.mkv'), complete ? CHUNKS.join('') : 'aaaa\0\0\0\0\0\0');
	const lish = { id: ID, name: 'film', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256' as const, directory: dir, files: [{ path: 'film.mkv', size: 10, checksums: CHUNKS.map(hash) }] };
	data.addDataset(lish, { kind: 'explicit', path: dir });
	for (const chunk of complete ? CHUNKS : CHUNKS.slice(0, 1)) data.markChunkDownloaded(ID, hash(chunk));
	const demand = new ChunkDemand();
	const calls = { acquired: [] as MediaMode[], released: 0, prepared: [] as number[], peerSearches: 0, stuckSearches: 0, destroyed: false, paused: false, peers: 1 };
	const source: MediaSource = {
		acquire: async (_lishID, mode) => {
			calls.acquired.push(mode);
			if (complete) return { mode: 'save' };
			return { mode, download: { demand, prepareFile: async index => void calls.prepared.push(index), findPeersNow: (stuck?: boolean) => void (stuck ? calls.stuckSearches++ : calls.peerSearches++), isDestroyed: () => calls.destroyed, isDisabled: () => calls.paused, getPeerCount: () => calls.peers } };
		},
		release: async () => void calls.released++,
		keep: async () => {},
		removeData: async () => {},
	};
	const events: Array<{ event: string; data: unknown }> = [];
	const sessions = new MediaSessions({ dataServer: data, source, emit: (event, payload) => events.push({ event, data: payload }), limits: { edgeBytes: 1, ...limits } });
	/** What a peer does: put the chunk on disk, then record it. */
	const store = async (index: number): Promise<void> => {
		await data.writeChunk({ kind: 'explicit', path: dir }, data.get(ID)!, 0, index, new TextEncoder().encode(CHUNKS[index]!));
		data.markChunkDownloaded(ID, hash(CHUNKS[index]!));
	};
	cleanups.push(async () => {
		await sessions.shutdown();
		db.close();
		await rm(base, { recursive: true, force: true });
	});
	return { data, sessions, demand, calls, events, store };
}

const code = (promise: Promise<unknown>): Promise<unknown> =>
	promise.then(
		() => 'resolved',
		error => (error as { code?: string }).code ?? String(error)
	);

describe('MediaSessions reads', () => {
	it('returns stored bytes, never past the end of a chunk or of the file', async () => {
		const t = await setup({ maxReadBytes: 3 });
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'save' });
		expect(s).toMatchObject({ lishID: ID, fileIndex: 0, mode: 'save', path: 'film.mkv', size: 10, leaseMs: 10_000 });
		expect(t.calls.prepared).toEqual([0]);
		expect(text(await t.sessions.read(s.sessionID, 0, 100))).toBe('aaa');
		expect(text(await t.sessions.read(s.sessionID, 3, 100))).toBe('a');
		expect((await t.sessions.read(s.sessionID, 10, 5)).length).toBe(0);
		expect(await code(t.sessions.read(s.sessionID, -1, 5))).toBe(ErrorCodes.INVALID_INPUT_TYPE);
		expect(await code(t.sessions.read('no-such-session', 0, 5))).toBe(ErrorCodes.MEDIA_SESSION_NOT_FOUND);
		expect(t.sessions.status(s.sessionID)).toEqual({ sessionID: s.sessionID, state: 'ready', bytesRead: 4, stored: [[0, 4]], canFetch: true });
	});

	// The player's time line shows what is stored, and refuses a seek past it only when nothing can be fetched.
	it('reports the stored byte ranges and whether the rest can be fetched', async () => {
		const t = await setup();
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'save' });
		expect(t.sessions.status(s.sessionID)).toMatchObject({ stored: [[0, 4]], canFetch: true });
		await t.store(2);
		expect(t.sessions.status(s.sessionID)).toMatchObject({
			stored: [
				[0, 4],
				[8, 10],
			],
		});
		await t.store(1);
		expect(t.sessions.status(s.sessionID)).toMatchObject({ stored: [[0, 10]] });
		t.calls.peers = 0;
		expect(t.sessions.status(s.sessionID).canFetch).toBe(false);
		t.calls.peers = 1;
		t.calls.paused = true;
		expect(t.sessions.status(s.sessionID).canFetch).toBe(false);
	});

	// A player's first request comes a moment after the open, and many files keep their index at the
	// end: the download is told about both edges at once, before it fills its window with other chunks.
	it('asks the download for the start and the end of the file as soon as it opens', async () => {
		const t = await setup();
		expect(t.demand.active).toBe(false);
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'save' });
		// The first chunk is stored already; the last one is what is missing of the two.
		expect(t.demand.active).toBe(true);
		expect(t.demand.blocking()).toEqual([]);
		expect(t.demand.ahead()).toEqual([hash('cc')]);
		expect(t.calls.peerSearches).toBe(1);
		await t.store(2);
		// The next read finds both edges stored and takes them out of the demand.
		expect(text(await t.sessions.read(s.sessionID, 0, 2))).toBe('aa');
		expect(t.demand.ahead()).toEqual([hash('bbbb')]);
		await t.sessions.close(s.sessionID);
		expect(t.demand.active).toBe(false);
		// The edges are measured in bytes: five of them at each end are two chunks of four.
		const wide = await setup({ edgeBytes: 5 });
		await wide.sessions.open({ lishID: ID, fileIndex: 0, mode: 'save' });
		expect(wide.demand.ahead()).toEqual([hash('bbbb'), hash('cc')]);
	});

	it('waits for a missing chunk, tells the download which one, and returns it once it is stored', async () => {
		const t = await setup();
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		let done = false;
		const reading = t.sessions.read(s.sessionID, 5, 2).then(data => {
			done = true;
			return data;
		});
		await Bun.sleep(20);
		expect(done).toBe(false);
		expect(t.demand.blocking()).toEqual([hash('bbbb')]);
		// Asked for twice: as what follows the read, and as the end of the file since the open.
		expect(new Set(t.demand.ahead())).toEqual(new Set([hash('cc')]));
		expect(t.calls.peerSearches).toBeGreaterThan(0);
		expect(t.sessions.status(s.sessionID).state).toBe('waiting');
		await t.store(1);
		expect(text(await reading)).toBe('bb');
		// The read is served; what stays asked for is the read-ahead after its position.
		expect(t.demand.blocking()).toEqual([]);
		expect(new Set(t.demand.ahead())).toEqual(new Set([hash('cc')]));
		await t.store(2);
		expect(text(await t.sessions.read(s.sessionID, 8, 10))).toBe('cc');
		expect(t.demand.ahead()).toEqual([]);
		// With nothing left to ask for, the download still knows that something plays: that is what
		// keeps its requests in flight few, so that the next seek does not wait behind them.
		expect(t.demand.active).toBe(true);
		await t.sessions.close(s.sessionID);
		expect(t.demand.active).toBe(false);
	});

	// Leaving the last lishnet destroys a download started only for playing. Nothing brings that
	// object back, so a read waiting on it used to wait for good, reported as stalled.
	it('ends the session when the download it waits on is gone', async () => {
		const t = await setup({ stallMs: 30 });
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		const reading = code(t.sessions.read(s.sessionID, 4, 4));
		await Bun.sleep(10);
		t.calls.destroyed = true;
		expect(await reading).toBe(ErrorCodes.MEDIA_DOWNLOAD_STOPPED);
		expect(t.sessions.has(s.sessionID)).toBe(false);
		expect(t.events).toContainEqual({ event: 'media:ended', data: { sessionID: s.sessionID, reason: ErrorCodes.MEDIA_DOWNLOAD_STOPPED } });
		expect(t.demand.blocking()).toEqual([]);
	});

	it('a read cancelled by its caller ends alone and leaves no demand behind', async () => {
		const t = await setup();
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		const abort = new AbortController();
		const reading = code(t.sessions.read(s.sessionID, 4, 4, abort.signal));
		await Bun.sleep(10);
		abort.abort();
		expect(await reading).not.toBe('resolved');
		expect(t.demand.blocking()).toEqual([]);
		expect(text(await t.sessions.read(s.sessionID, 0, 4))).toBe('aaaa');
	});

	for (const result of ['bytes', 'io_error'] as const) {
		it(`ignores late ${result} from a disk read cancelled by a seek`, async () => {
			const t = await setup();
			await t.store(2);
			const create = t.data.createChunkReader.bind(t.data);
			const started = Promise.withResolvers<void>();
			const pending = Promise.withResolvers<Uint8Array | 'io_error'>();
			t.data.createChunkReader = () => {
				const reader = create();
				const get = reader.getChunk.bind(reader);
				reader.getChunk = (id, chunk, range) => {
					if (chunk !== hash('aaaa')) return get(id, chunk, range);
					started.resolve();
					return pending.promise;
				};
				return reader;
			};
			const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
			const abort = new AbortController();
			const slow = t.sessions.read(s.sessionID, 0, 4, abort.signal).catch(error => error);
			await started.promise;
			abort.abort();
			expect(text(await t.sessions.read(s.sessionID, 8, 2))).toBe('cc');
			const ahead = t.demand.ahead();
			pending.resolve(result === 'bytes' ? new TextEncoder().encode('aaaa') : result);
			expect(await slow).toBe(abort.signal.reason);
			expect(t.sessions.status(s.sessionID).bytesRead).toBe(2);
			expect(t.demand.ahead()).toEqual(ahead);
		});
	}

	it('reports a read that makes no progress as stalled, and as running again when data comes', async () => {
		const t = await setup({ stallMs: 30 });
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		const reading = t.sessions.read(s.sessionID, 4, 4);
		await Bun.sleep(120);
		expect(t.events).toEqual([{ event: 'media:stalled', data: { sessionID: s.sessionID, stalled: true } }]);
		expect(t.sessions.status(s.sessionID).state).toBe('stalled');
		await t.store(1);
		await reading;
		expect(t.events[1]).toEqual({ event: 'media:stalled', data: { sessionID: s.sessionID, stalled: false } });
	});

	// The peers it has do not deliver (one went silent): after the second-ask delay the read also
	// asks the download to look for more, where before it asked only a download with no peers.
	it('asks for more peers once a read has waited past the second-ask delay', async () => {
		const t = await setup({ stallMs: 30 });
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		const reading = t.sessions.read(s.sessionID, 4, 4);
		await Bun.sleep(BLOCKED_CHUNK_SECOND_ASK_MS - 500);
		expect(t.calls.stuckSearches).toBe(0);
		expect(t.calls.peerSearches).toBeGreaterThan(0);
		await Bun.sleep(1000);
		expect(t.calls.stuckSearches).toBeGreaterThan(0);
		await t.store(1);
		await reading;
	});

	// A player reads several ranges at once. One of them coming through while another still waits
	// is not the end of the stall: reporting it as such made the notice flicker (629 events in 93 s).
	it('stays stalled while any read still waits', async () => {
		const t = await setup({ stallMs: 30 });
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		const first = t.sessions.read(s.sessionID, 4, 4);
		const second = t.sessions.read(s.sessionID, 8, 2);
		await Bun.sleep(120);
		await t.store(1);
		await first;
		await Bun.sleep(1200);
		expect(t.events).toEqual([{ event: 'media:stalled', data: { sessionID: s.sessionID, stalled: true } }]);
		await t.store(2);
		await second;
		expect(t.events[1]).toEqual({ event: 'media:stalled', data: { sessionID: s.sessionID, stalled: false } });
	});

	// The user paused the download while playing: the player waits for them, not for a peer, and says so.
	it('says a stall comes from a paused download, also when the pause comes while it waits', async () => {
		const t = await setup({ stallMs: 30 });
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'save' });
		const reading = t.sessions.read(s.sessionID, 4, 4);
		await Bun.sleep(120);
		t.calls.paused = true;
		await Bun.sleep(1200);
		expect(t.events).toEqual([
			{ event: 'media:stalled', data: { sessionID: s.sessionID, stalled: true } },
			{ event: 'media:stalled', data: { sessionID: s.sessionID, stalled: true, paused: true } },
		]);
		t.calls.paused = false;
		await t.store(1);
		await reading;
		// Resumed, a tick may still say it waits (no longer for the user) before the data lands.
		expect(t.events[t.events.length - 1]).toEqual({ event: 'media:stalled', data: { sessionID: s.sessionID, stalled: false } });
	});

	it('a complete LISH is read without a download, and a hole in it ends the session', async () => {
		const t = await setup({}, true);
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		expect(s.mode).toBe('save');
		expect(text(await t.sessions.read(s.sessionID, 4, 4))).toBe('bbbb');
		t.data.resetFileChunks(ID, 0);
		expect(await code(t.sessions.read(s.sessionID, 0, 4))).toBe(ErrorCodes.MEDIA_SOURCE_CHANGED);
	});
});

describe('MediaSessions life', () => {
	it('refuses to open on a busy LISH, a file that is not there, or past the limit', async () => {
		const t = await setup({ maxSessions: 1 });
		expect(await code(t.sessions.open({ lishID: ID, fileIndex: 7, mode: 'save' }))).toBe(ErrorCodes.INVALID_FILE_INDEX);
		expect(await code(t.sessions.open({ lishID: 'unknown', fileIndex: 0, mode: 'save' }))).toBe(ErrorCodes.LISH_NOT_FOUND);
		setBusy(ID, 'verifying');
		expect(await code(t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'save' }))).toBe(ErrorCodes.DATASET_BUSY);
		clearBusy(ID);
		await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'save' });
		expect(await code(t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'save' }))).toBe(ErrorCodes.MEDIA_TOO_MANY_SESSIONS);
	});

	it('ends, with its waiting read, when the data under it is taken for a move or delete', async () => {
		const t = await setup();
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		const reading = code(t.sessions.read(s.sessionID, 4, 4));
		await Bun.sleep(10);
		// What a delete or move does first; it resolves only when the session has let go of the files.
		const reopen = await closeDataset(ID);
		expect(await reading).toBe(ErrorCodes.MEDIA_SOURCE_CHANGED);
		expect(t.events).toEqual([{ event: 'media:ended', data: { sessionID: s.sessionID, reason: ErrorCodes.MEDIA_SOURCE_CHANGED } }]);
		expect(datasetInUse(ID)).toBe(false);
		expect(t.sessions.has(s.sessionID)).toBe(false);
		expect(t.demand.active).toBe(false);
		reopen();
		await Bun.sleep(10);
		expect(t.calls.released).toBe(1);
	});

	it('ends a session nobody reads from when its lease runs out, and keeps one with a read waiting', async () => {
		const t = await setup({ leaseMs: 60, stallMs: 10_000 });
		const idle = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		const busy = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		const reading = t.sessions.read(busy.sessionID, 4, 4);
		await Bun.sleep(250);
		expect(t.sessions.has(idle.sessionID)).toBe(false);
		expect(t.sessions.has(busy.sessionID)).toBe(true);
		expect(t.events).toContainEqual({ event: 'media:ended', data: { sessionID: idle.sessionID, reason: ErrorCodes.MEDIA_LEASE_EXPIRED } });
		// The download stays: another session of the LISH is still open.
		expect(t.calls.released).toBe(0);
		await t.store(1);
		await reading;
		t.sessions.keepalive(busy.sessionID);
		expect(await code(Promise.resolve().then(() => t.sessions.keepalive(idle.sessionID)))).toBe(ErrorCodes.MEDIA_SESSION_NOT_FOUND);
	});

	it('closed by the player, it ends its reads without an event and releases the download', async () => {
		const t = await setup();
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		const reading = code(t.sessions.read(s.sessionID, 4, 4));
		await Bun.sleep(10);
		t.sessions.close(s.sessionID);
		t.sessions.close(s.sessionID);
		expect(await reading).toBe(ErrorCodes.MEDIA_SESSION_NOT_FOUND);
		await Bun.sleep(20);
		expect(t.events).toEqual([]);
		expect(t.calls.released).toBe(1);
		expect(datasetInUse(ID)).toBe(false);
	});
});

describe('MediaSessions progress', () => {
	it('hands the next session of a file the position and the tracks its player reported', async () => {
		const t = await setup({}, true);
		const first = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'save' });
		expect(first.resume).toBeNull();
		t.sessions.progress({ sessionID: first.sessionID, position: 754.5, duration: 5400, audio: 2, subtitles: 0 });
		t.sessions.close(first.sessionID);
		const second = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'save' });
		expect(second.resume).toEqual({ position: 754.5, audio: 2, subtitles: 0 });
	});

	it('starts from the beginning after the first seconds or the end, and still keeps the tracks', async () => {
		const t = await setup({}, true);
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'save' });
		for (const position of [0, 4.9, 5391, 5400]) {
			t.sessions.progress({ sessionID: s.sessionID, position: 300, duration: 5400, audio: null, subtitles: null });
			t.sessions.progress({ sessionID: s.sessionID, position, duration: 5400, audio: 3, subtitles: null });
			expect(t.data.getPlayProgress(ID, 'film.mkv')).toEqual({ position: null, audio: 3, subtitles: null });
		}
		t.sessions.progress({ sessionID: s.sessionID, position: 5390, duration: 5400, audio: null, subtitles: 1 });
		expect(t.data.getPlayProgress(ID, 'film.mkv')).toEqual({ position: 5390, audio: null, subtitles: 1 });
	});

	it('counts as a sign of life of the session and refuses what is not a position or a track', async () => {
		const t = await setup({ leaseMs: 80 }, true);
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'save' });
		for (let report = 0; report < 4; report++) {
			await Bun.sleep(40);
			t.sessions.progress({ sessionID: s.sessionID, position: 60, duration: 600, audio: null, subtitles: null });
		}
		expect(t.sessions.has(s.sessionID)).toBe(true);
		const bad = (request: object): unknown => {
			try {
				t.sessions.progress({ sessionID: s.sessionID, position: 60, duration: 600, audio: null, subtitles: null, ...request });
			} catch (error) {
				return (error as CodedError).code;
			}
			return 'accepted';
		};
		for (const request of [{ position: -1 }, { position: Number.NaN }, { duration: Number.POSITIVE_INFINITY }, { audio: 1.5 }, { audio: -1 }, { subtitles: 'no' }, { position: '60' }]) expect(bad(request)).toBe(ErrorCodes.INVALID_INPUT_TYPE);
		expect(bad({ sessionID: 'no-such-session' })).toBe(ErrorCodes.MEDIA_SESSION_NOT_FOUND);
		expect(t.data.getPlayProgress(ID, 'film.mkv')).toEqual({ position: 60, audio: null, subtitles: null });
	});
});

describe('MediaSessions reset', () => {
	it('ends every session with a reason, releases their downloads and takes new sessions afterwards', async () => {
		const t = await setup();
		const s = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		const reading = code(t.sessions.read(s.sessionID, 4, 4));
		await Bun.sleep(10);
		await t.sessions.endAll();
		expect(await reading).toBe(ErrorCodes.MEDIA_SOURCE_CHANGED);
		expect(t.events).toEqual([{ event: 'media:ended', data: { sessionID: s.sessionID, reason: ErrorCodes.MEDIA_SOURCE_CHANGED } }]);
		expect(t.calls.released).toBe(1);
		expect(datasetInUse(ID)).toBe(false);
		const again = await t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
		expect(text(await t.sessions.read(again.sessionID, 0, 4))).toBe('aaaa');
	});
});

describe('MediaSessions on a stopped download', () => {
	it('plays a file that is already whole without a download, and refuses one that is not', async () => {
		const t = await setup({}, true);
		const paused: MediaSource = { acquire: async () => Promise.reject(new CodedError(ErrorCodes.MEDIA_DOWNLOAD_PAUSED, ID)), release: async () => {}, keep: async () => {}, removeData: async () => {} };
		const sessions = new MediaSessions({ dataServer: t.data, source: paused, emit: () => {} });
		try {
			const s = await sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' });
			expect(text(await sessions.read(s.sessionID, 4, 4))).toBe('bbbb');
			sessions.close(s.sessionID);
			t.data.resetFileChunks(ID, 0);
			expect(await code(sessions.open({ lishID: ID, fileIndex: 0, mode: 'stream' }))).toBe(ErrorCodes.MEDIA_DOWNLOAD_PAUSED);
		} finally {
			await sessions.shutdown();
		}
	});
});

describe('MediaSessions limit', () => {
	// Opens of different LISHs run side by side; each used to see the same free slot and all got in.
	it('counts opens still on their way, so parallel opens of different LISHs cannot pass the limit together', async () => {
		const t = await setup({ maxSessions: 1 });
		const other = 'media-session-other' as LISHid;
		const dir = await mkdtemp(join(tmpdir(), 'lish-media-other-'));
		cleanups.push(() => rm(dir, { recursive: true, force: true }));
		await writeFile(join(dir, 'song.flac'), 'aaaa');
		t.data.addDataset({ id: other, name: 'song', created: '2026-01-01', chunkSize: 4, checksumAlgo: 'sha256', directory: dir, files: [{ path: 'song.flac', size: 4, checksums: [hash('aaaa')] }] }, { kind: 'explicit', path: dir });
		t.data.markChunkDownloaded(other, hash('aaaa'));
		const results = await Promise.all([code(t.sessions.open({ lishID: ID, fileIndex: 0, mode: 'save' })), code(t.sessions.open({ lishID: other, fileIndex: 0, mode: 'save' }))]);
		expect(results.sort()).toEqual([ErrorCodes.MEDIA_TOO_MANY_SESSIONS, 'resolved']);
	});
});
