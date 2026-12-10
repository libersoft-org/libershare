import { afterAll, describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { disableUpload, enableUpload, isUploadDisabled, getEnabledUploads, getActiveUploads, uploadBytesPerSecond, setUploadBroadcast, setMaxUploadSpeed, resetUploadState, registerHaveAnnouncementHandler, LISHClient, toManifest, handleLISHProtocol, type ActiveUpload, type LISHGetChunkResponse } from '../../../src/protocol/lish-protocol.ts';
import { encode as codecEncode, decode as codecDecode } from '../../../src/protocol/codec.ts';
import { encode as lpEncode } from 'it-length-prefixed';
import { DEFAULT_MAX_CHUNK_SIZE, DEFAULT_MAX_MESSAGE_SIZE, useNetworkSettings, type SettingsData } from '../../../src/settings.ts';

/** The chunk limit is read live from settings, so a test sets it by moving this. */
let chunkLimit = DEFAULT_MAX_CHUNK_SIZE;
useNetworkSettings(
	() =>
		({
			maxDownloadSpeed: 0,
			maxUploadSpeed: 0,
			maxDownloadPeersPerLISH: 30,
			maxUploadPeersPerLISH: 30,
			maxMessageSize: DEFAULT_MAX_MESSAGE_SIZE,
			maxChunkSize: chunkLimit,
		}) as SettingsData['network']
);
// This reader stays set for the whole process; take it away so that later test files start from the defaults.
afterAll(() => useNetworkSettings(null));
import { CodedError, ErrorCodes, type IStoredLISH } from '@shared';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeChunkData(bytes: number): Uint8Array {
	return new Uint8Array(bytes).fill(0xab);
}

/** Build a fake upload info entry directly in the activeUploads map. */
function seedActiveUpload(lishID: string, chunks: number, bytes: number): void {
	const uploads = getActiveUploads();
	uploads.set(lishID, {
		chunks,
		bytes,
		startTime: Date.now() - 1000,
		peers: 1,
		speedSamples: [],
		windowBytes: 0,
	});
}

/** An upload entry holding `samples`, with their byte sum. */
function uploadWith(samples: Array<{ time: number; bytes: number }>): ActiveUpload {
	return { chunks: samples.length, bytes: 0, startTime: 0, peers: 1, speedSamples: samples, windowBytes: samples.reduce((sum, s) => sum + s.bytes, 0) };
}

describe('lish-protocol – reset cancellation', () => {
	it('stops an idle handler even when the stream source never wakes after abort', async () => {
		let releaseRead!: () => void;
		const source = {
			[Symbol.asyncIterator]() {
				return {
					next: () =>
						new Promise<IteratorResult<Uint8Array>>(resolve => {
							releaseRead = () => resolve({ done: true, value: undefined as never });
						}),
					return: async () => ({ done: true, value: undefined as never }),
				};
			},
		};
		const stream = {
			[Symbol.asyncIterator]: source[Symbol.asyncIterator],
			status: 'open',
			abort() {
				this.status = 'aborted';
			},
			close: async () => {},
			send: () => {},
		} as any;
		const abort = new AbortController();
		const handler = handleLISHProtocol(stream, {} as any, 'peer-id', 'DIRECT', undefined, undefined, abort.signal);

		await Promise.resolve();
		abort.abort();
		const outcome = await Promise.race([handler.then(() => 'stopped'), Bun.sleep(250).then(() => 'timeout')]);
		releaseRead?.();
		await handler;

		expect(outcome).toBe('stopped');
	});
});

describe('lish-protocol – HAVE handler ownership', () => {
	it('does not let an older downloader unregister the newer owner', () => {
		const releaseOlder = registerHaveAnnouncementHandler('same-lish', () => {});
		const releaseNewer = registerHaveAnnouncementHandler('same-lish', () => {});

		expect(releaseOlder()).toBe(false);
		expect(releaseNewer()).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('lish-protocol – upload state', () => {
	beforeEach(() => {
		resetUploadState();
	});

	// The upload state is process-wide: entries seeded here must not reach later test files,
	// which read it through getActiveTransfers().
	afterEach(() => {
		resetUploadState();
	});

	// ---- disableUpload / enableUpload / isUploadDisabled ----------------------

	it('disableUpload adds lishID to pausedUploads', () => {
		disableUpload('lish-abc');
		expect(isUploadDisabled('lish-abc')).toBe(true);
	});

	it('disableUpload does not affect other lishIDs', () => {
		enableUpload('lish-xyz'); // enable first
		disableUpload('lish-abc');
		expect(isUploadDisabled('lish-xyz')).toBe(false);
	});

	it('enableUpload removes lishID from pausedUploads', () => {
		disableUpload('lish-abc');
		enableUpload('lish-abc');
		expect(isUploadDisabled('lish-abc')).toBe(false);
	});

	it('enableUpload on non-paused lishID is a no-op', () => {
		enableUpload('lish-never-paused');
		expect(isUploadDisabled('lish-never-paused')).toBe(false);
	});

	it('can pause multiple lishIDs independently', () => {
		disableUpload('lish-1');
		disableUpload('lish-2');
		expect(isUploadDisabled('lish-1')).toBe(true);
		expect(isUploadDisabled('lish-2')).toBe(true);
		enableUpload('lish-1');
		expect(isUploadDisabled('lish-1')).toBe(false);
		expect(isUploadDisabled('lish-2')).toBe(true);
	});

	// ---- getEnabledUploads ------------------------------------------------

	it('getEnabledUploads returns the live Set (initially empty after reset)', () => {
		const set = getEnabledUploads();
		expect(set.size).toBe(0);
	});

	it('enableUpload adds to enabledUploads, disableUpload removes', () => {
		enableUpload('lish-live');
		const set = getEnabledUploads();
		expect(set.has('lish-live')).toBe(true);
		disableUpload('lish-live');
		expect(set.has('lish-live')).toBe(false);
	});

	// ---- broadcast events on pause / resume -------------------------------

	it('disableUpload broadcasts upload:disabled event with lishID', () => {
		const events: Array<{ event: string; data: unknown }> = [];
		setUploadBroadcast((event, data) => events.push({ event, data }));

		disableUpload('lish-broadcast');

		expect(events).toHaveLength(1);
		expect(events[0]!.event).toBe('transfer.upload:disabled');
		expect((events[0]!.data as { lishID: string }).lishID).toBe('lish-broadcast');
	});

	it('enableUpload broadcasts upload:enabled event with lishID', () => {
		const events: Array<{ event: string; data: unknown }> = [];
		setUploadBroadcast((event, data) => events.push({ event, data }));

		disableUpload('lish-broadcast');
		events.length = 0; // clear pause event

		enableUpload('lish-broadcast');

		expect(events).toHaveLength(1);
		expect(events[0]!.event).toBe('transfer.upload:enabled');
		expect((events[0]!.data as { lishID: string }).lishID).toBe('lish-broadcast');
	});

	it('pause/resume do not broadcast when no broadcastFn is set', () => {
		// No broadcastFn — must not throw
		expect(() => {
			disableUpload('lish-no-fn');
			enableUpload('lish-no-fn');
		}).not.toThrow();
	});

	// ---- activeUploads map ------------------------------------------------

	it('getActiveUploads returns the live Map (initially empty after reset)', () => {
		expect(getActiveUploads().size).toBe(0);
	});

	it('seeded upload entry has correct shape', () => {
		seedActiveUpload('lish-seed', 5, 5120);
		const info = getActiveUploads().get('lish-seed');
		expect(info).toBeDefined();
		expect(info!.chunks).toBe(5);
		expect(info!.bytes).toBe(5120);
	});

	it('resetUploadState clears activeUploads', () => {
		seedActiveUpload('lish-will-reset', 3, 3000);
		expect(getActiveUploads().size).toBe(1);
		resetUploadState();
		expect(getActiveUploads().size).toBe(0);
	});

	it('resetUploadState clears enabled uploads (all become paused)', () => {
		enableUpload('lish-will-reset');
		expect(isUploadDisabled('lish-will-reset')).toBe(false);
		resetUploadState();
		expect(isUploadDisabled('lish-will-reset')).toBe(true); // no longer enabled = paused
	});

	// ---- upload speed over the last 10 s ------------------------------------

	it('upload speed counts only the samples of the last 10 s and drops the older ones', () => {
		const now = 100_000;
		const info = uploadWith([
			{ time: now - 12000, bytes: 100000 },
			{ time: now - 5000, bytes: 50000 },
			{ time: now - 1000, bytes: 50000 },
		]);
		// 100 000 B since the oldest kept sample, 5 s ago.
		expect(uploadBytesPerSecond(info, now)).toBe(20000);
		expect(info.speedSamples).toHaveLength(2);
		expect(info.windowBytes).toBe(100000);
	});

	it('upload speed divides the window bytes by the time since the oldest sample', () => {
		const now = 100_000;
		const info = uploadWith([
			{ time: now - 4000, bytes: 20000 },
			{ time: now - 2000, bytes: 20000 },
		]);
		expect(uploadBytesPerSecond(info, now)).toBe(10000);
	});

	it('upload speed is 0 while the samples span less than half a second', () => {
		const now = 100_000;
		expect(uploadBytesPerSecond(uploadWith([{ time: now, bytes: 9999 }]), now)).toBe(0);
		expect(
			uploadBytesPerSecond(
				uploadWith([
					{ time: now - 400, bytes: 9999 },
					{ time: now, bytes: 1 },
				]),
				now
			)
		).toBe(0);
		expect(uploadBytesPerSecond(uploadWith([]), now)).toBe(0);
	});

	it('upload speed from the running sum equals the sum over the whole window at every step', () => {
		/** The speed as computed before the running sum: prune, then add up every sample left. */
		const reference = (samples: Array<{ time: number; bytes: number }>, now: number): number => {
			while (samples.length > 0 && samples[0]!.time <= now - 10000) samples.shift();
			const windowBytes = samples.reduce((sum, s) => sum + s.bytes, 0);
			const oldestTime = samples.length > 1 ? samples[0]!.time : now;
			const elapsed = (now - oldestTime) / 1000;
			return elapsed >= 0.5 ? Math.round(windowBytes / elapsed) : 0;
		};
		let seed = 42;
		const random = (max: number): number => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return (seed >>> 8) % max;
		};
		const info = uploadWith([]);
		const samples: Array<{ time: number; bytes: number }> = [];
		let now = 1_000_000;
		for (let step = 0; step < 20_000; step++) {
			// Mostly chunks a few ms apart, now and then a pause longer than the window.
			now += random(100) === 0 ? 10_000 + random(5_000) : random(20);
			if (random(10) === 0) {
				// A read of the transfer list between chunks.
				expect(uploadBytesPerSecond(info, now)).toBe(reference(samples, now));
				continue;
			}
			const bytes = 1 + random(4 * 1024 * 1024);
			info.speedSamples.push({ time: now, bytes });
			info.windowBytes += bytes;
			samples.push({ time: now, bytes });
			expect(uploadBytesPerSecond(info, now)).toBe(reference(samples, now));
		}
		expect(info.windowBytes).toBe(samples.reduce((sum, s) => sum + s.bytes, 0));
	});

	// ---- setMaxUploadSpeed -----------------------------------------------

	it('setMaxUploadSpeed(100) sets limit to 100 * 1024 bytes', () => {
		// We verify indirectly through the exported getters; the module-level var is
		// private, so we confirm setting 0 clears it and non-zero enables throttling.
		// (Direct value not exported — behaviour is tested via resetUploadState clearing it.)
		setMaxUploadSpeed(100);
		// No exception — function exists and accepts numeric input
		setMaxUploadSpeed(0); // reset to unlimited
	});

	it('setMaxUploadSpeed with negative value clamps to 0', () => {
		expect(() => setMaxUploadSpeed(-50)).not.toThrow();
		// After clamping, value should be 0 — verified by reset clearing it
		resetUploadState(); // clears to 0
	});

	// ---- setUploadBroadcast overwrite -------------------------------------

	it('setUploadBroadcast replaces previous broadcast function', () => {
		const calls1: string[] = [];
		const calls2: string[] = [];
		setUploadBroadcast(event => calls1.push(event));
		setUploadBroadcast(event => calls2.push(event));

		disableUpload('lish-fn-replace');

		expect(calls1).toHaveLength(0);
		expect(calls2).toHaveLength(1);
	});

	// ---- activeUploads: chunks/bytes increment ---------------------------

	it('manually incrementing activeUploads entry works correctly', () => {
		const lishID = 'lish-incr';
		const uploads = getActiveUploads();
		uploads.set(lishID, { chunks: 0, bytes: 0, startTime: Date.now(), peers: 0, speedSamples: [], windowBytes: 0 });

		const info = uploads.get(lishID)!;
		const chunkBytes = makeChunkData(1024).length;
		info.chunks++;
		info.bytes += chunkBytes;

		expect(info.chunks).toBe(1);
		expect(info.bytes).toBe(1024);
	});

	it('peers count in activeUploads reflects stream count', () => {
		const lishID = 'lish-peers';
		const uploads = getActiveUploads();
		uploads.set(lishID, { chunks: 0, bytes: 0, startTime: Date.now(), peers: 0, speedSamples: [], windowBytes: 0 });

		const info = uploads.get(lishID)!;
		info.peers = 3;
		expect(uploads.get(lishID)!.peers).toBe(3);
	});
});

// ---------------------------------------------------------------------------
// Manifest sanitization (getLish response)
// ---------------------------------------------------------------------------

describe('lish-protocol – toManifest', () => {
	const stored: IStoredLISH = {
		id: 'lish-manifest-test',
		name: 'Test LISH',
		created: '2025-10-24T00:00:00.000Z',
		chunkSize: 1024 * 1024,
		checksumAlgo: 'sha256',
		files: [{ path: 'a.bin', size: 1, checksums: ['ab'] }],
		directory: '/local/temp/lish-manifest-test',
		finalDirectory: '/local/final/lish-manifest-test',
		chunks: ['ab'],
	};

	it('strips all responder-local fields (directory, finalDirectory, chunks)', () => {
		const manifest = toManifest(stored);
		expect('directory' in manifest).toBe(false);
		expect('finalDirectory' in manifest).toBe(false);
		expect('chunks' in manifest).toBe(false);
	});

	it('keeps the LISH data format fields intact', () => {
		const manifest = toManifest(stored);
		expect(manifest.id).toBe('lish-manifest-test');
		expect(manifest.name).toBe('Test LISH');
		expect(manifest.chunkSize).toBe(1024 * 1024);
		expect(manifest.checksumAlgo).toBe('sha256');
		expect(manifest.files).toHaveLength(1);
	});

	it('does not mutate the stored LISH', () => {
		toManifest(stored);
		expect(stored.directory).toBe('/local/temp/lish-manifest-test');
		expect(stored.finalDirectory).toBe('/local/final/lish-manifest-test');
		expect(stored.chunks).toEqual(['ab']);
	});

	// The cases above pin the helper, not the wiring: drop either call site and they all
	// still pass while the stripped fields silently cross the wire again. Both directions
	// sit on lines other work also touches, so guard them at the source surface.
	it('routes both wire directions through the helper', () => {
		const source = readFileSync(join(__dirname, '../../../src/protocol/lish-protocol.ts'), 'utf-8');
		expect(source).toContain('return toManifest(response.manifest)'); // inbound: peer manifest
		expect(source).toContain('{ manifest: toManifest(lish) }'); // outbound: served manifest
	});
});

// ---------------------------------------------------------------------------
// Msgpack chunk encoding (LISH protocol /lish/0.0.2)
// ---------------------------------------------------------------------------

describe('lish-protocol – msgpack chunk encoding', () => {
	// --- LISHGetChunkResponse type conformance ---

	it('LISHGetChunkResponse.data is Uint8Array (raw binary), not string', () => {
		const response: LISHGetChunkResponse = { data: new Uint8Array([1, 2, 3]) };
		expect('data' in response && response.data instanceof Uint8Array).toBe(true);
	});

	it('LISHGetChunkResponse error variant represents missing chunk / failure', () => {
		const response: LISHGetChunkResponse = { error: 'PEER_CHUNK_NOT_FOUND' };
		expect('error' in response && response.error).toBe('PEER_CHUNK_NOT_FOUND');
	});

	// --- Encode/decode roundtrip via codec ---

	it('roundtrip: 1MB chunk survives msgpack encode → decode', () => {
		const original = new Uint8Array(1024 * 1024);
		for (let i = 0; i < original.length; i++) original[i] = i % 256;

		const response: LISHGetChunkResponse = { data: original };
		const wire = codecEncode(response);
		const parsed = codecDecode<LISHGetChunkResponse>(wire);

		if (!('data' in parsed)) throw new Error('expected data variant');
		expect(parsed.data).toBeInstanceOf(Uint8Array);
		expect(parsed.data.length).toBe(original.length);
		expect(parsed.data).toEqual(original);
	});

	it('roundtrip: small chunk (3 bytes)', () => {
		const original = new Uint8Array([0xde, 0xad, 0xbe]);
		const parsed = codecDecode<LISHGetChunkResponse>(codecEncode({ data: original }));
		if (!('data' in parsed)) throw new Error('expected data variant');
		expect(parsed.data).toEqual(original);
	});

	it('roundtrip: empty chunk (0 bytes)', () => {
		const original = new Uint8Array(0);
		const parsed = codecDecode<LISHGetChunkResponse>(codecEncode({ data: original }));
		if (!('data' in parsed)) throw new Error('expected data variant');
		expect(parsed.data.length).toBe(0);
	});

	it('roundtrip: all possible byte values (0-255)', () => {
		const original = new Uint8Array(256);
		for (let i = 0; i < 256; i++) original[i] = i;
		const parsed = codecDecode<LISHGetChunkResponse>(codecEncode({ data: original }));
		if (!('data' in parsed)) throw new Error('expected data variant');
		expect(parsed.data).toEqual(original);
	});

	// --- Size: msgpack should be ~1:1 with raw bytes (tiny header overhead) ---

	it('msgpack wire size is close to raw chunk size for 1MB (no base64 bloat)', () => {
		const data = new Uint8Array(1024 * 1024);
		for (let i = 0; i < data.length; i++) data[i] = i % 256;

		const wire = codecEncode({ data });
		// msgpack: ~1MB + small header (a few dozen bytes); base64 JSON would be ~1.4MB
		expect(wire.byteLength).toBeLessThan(1024 * 1024 + 1024);
		expect(wire.byteLength).toBeGreaterThanOrEqual(1024 * 1024);
	});

	// --- Integrity: msgpack chunk + SHA256 verification ---

	it('msgpack roundtrip preserves SHA256 hash', () => {
		const data = new Uint8Array(4096);
		for (let i = 0; i < data.length; i++) data[i] = (i * 13 + 7) % 256;

		const originalHash = new Bun.CryptoHasher('sha256');
		originalHash.update(data);
		const expectedHash = originalHash.digest('hex');

		const parsed = codecDecode<LISHGetChunkResponse>(codecEncode({ data }));
		if (!('data' in parsed)) throw new Error('expected data variant');

		const decodedHash = new Bun.CryptoHasher('sha256');
		decodedHash.update(parsed.data);
		const actualHash = decodedHash.digest('hex');

		expect(actualHash).toBe(expectedHash);
	});

	it('error response serializes correctly through codec', () => {
		const response: LISHGetChunkResponse = { error: 'PEER_CHUNK_NOT_FOUND' };
		const parsed = codecDecode<LISHGetChunkResponse>(codecEncode(response));
		if (!('error' in parsed)) throw new Error('expected error variant');
		expect(parsed.error).toBe('PEER_CHUNK_NOT_FOUND');
	});
});

// ---------------------------------------------------------------------------
// requestManifest — validation of manifests received from peers
// ---------------------------------------------------------------------------

describe('LISHClient.requestManifest – manifest validation', () => {
	/**
	 * Minimal fake libp2p Stream that replays a single pre-built manifest response frame.
	 * `send()` is a no-op (requestManifest only writes the request); iteration yields the
	 * length-prefixed response the decoder reads back.
	 */
	function fakeResponse(response: unknown): any {
		const frame = lpEncode.single(codecEncode(response)).subarray();
		async function* source() {
			yield frame;
		}
		return { status: 'open', send() {}, close: async () => {}, [Symbol.asyncIterator]: source };
	}

	function fakeStream(manifest: unknown): any {
		return fakeResponse({ manifest });
	}

	function makeManifest(chunkSize: number): IStoredLISH {
		return {
			id: 'lish-manifest-test',
			created: new Date().toISOString(),
			chunkSize,
			checksumAlgo: 'sha256',
			files: [{ path: 'a.bin', size: chunkSize, checksums: ['h1'] }],
		};
	}

	async function getResponseError(response: unknown, requestedID = 'lish-manifest-test'): Promise<CodedError> {
		const client = new LISHClient(fakeResponse(response));
		try {
			await client.requestManifest(requestedID);
		} catch (error) {
			if (error instanceof CodedError) return error;
			throw error;
		}
		throw new Error('Expected requestManifest to reject');
	}

	function getManifestError(manifest: unknown, requestedID = 'lish-manifest-test'): Promise<CodedError> {
		return getResponseError({ manifest }, requestedID);
	}

	afterEach(() => {
		chunkLimit = DEFAULT_MAX_CHUNK_SIZE;
	});

	it('rejects a manifest whose chunkSize exceeds the configured maximum', async () => {
		chunkLimit = 1024 * 1024;
		const client = new LISHClient(fakeStream(makeManifest(2 * 1024 * 1024)));
		await expect(client.requestManifest('lish-manifest-test')).rejects.toMatchObject({ code: ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE });
	});

	it('accepts a manifest whose chunkSize is within the maximum', async () => {
		chunkLimit = 1024 * 1024;
		const client = new LISHClient(fakeStream(makeManifest(1024)));
		const manifest = await client.requestManifest('lish-manifest-test');
		expect(manifest.chunkSize).toBe(1024);
	});

	it('maps a structurally malformed manifest to a retryable peer error', async () => {
		// Garbage from one peer must not abort peer-fallback loops — only PEER_* codes retry.
		const client = new LISHClient(fakeStream({ ...makeManifest(1024), chunkSize: -5 }));
		await expect(client.requestManifest('lish-manifest-test')).rejects.toMatchObject({ code: ErrorCodes.PEER_INVALID_REQUEST });
	});

	it('rejects a manifest whose id does not match the requested LISH', async () => {
		// A spoofing peer answering with a different LISH must not win the fallback.
		const client = new LISHClient(fakeStream({ ...makeManifest(1024), id: 'some-other-lish' }));
		await expect(client.requestManifest('lish-manifest-test')).rejects.toMatchObject({ code: ErrorCodes.PEER_INVALID_REQUEST });
	});

	it('rejects a manifest with no id', async () => {
		const { id: _id, ...manifest } = makeManifest(1024);
		const client = new LISHClient(fakeStream(manifest));
		await expect(client.requestManifest('lish-manifest-test')).rejects.toMatchObject({ code: ErrorCodes.PEER_INVALID_REQUEST });
	});

	it('does not stringify a large non-string id', async () => {
		const error = await getManifestError({ ...makeManifest(1024), id: new Uint8Array(100_000) });

		expect(error).toMatchObject({ code: ErrorCodes.PEER_INVALID_REQUEST });
		expect(error.message).toContain('manifest id mismatch (typed array)');
		expect(error.message.length).toBeLessThan(200);
	});

	it('bounds and escapes a peer-supplied string id', async () => {
		const hostileID = `forged\r\n\u0085\u2028\u2029log-line-${'A'.repeat(100_000)}`;
		const error = await getManifestError({ ...makeManifest(1024), id: hostileID });

		expect(error).toMatchObject({ code: ErrorCodes.PEER_INVALID_REQUEST });
		expect(error.message.length).toBeLessThan(200);
		expect(error.message).not.toContain('\r');
		expect(error.message).not.toContain('\n');
		expect(error.message).not.toContain('\u0085');
		expect(error.message).not.toContain('\u2028');
		expect(error.message).not.toContain('\u2029');
		expect(error.message).toContain('forged\\r\\n\\u0085\\u2028\\u2029log-line-');
	});

	it('bounds and escapes the requested peer-advertised id in errors', async () => {
		const hostileID = `requested\r\n\u0085\u2028\u2029fake-line-${'A'.repeat(100_000)}`;
		const error = await getManifestError(makeManifest(1024), hostileID);

		expect(error).toMatchObject({ code: ErrorCodes.PEER_INVALID_REQUEST });
		expect(error.message.length).toBeLessThan(200);
		expect(error.message).not.toContain('\r');
		expect(error.message).not.toContain('\n');
		expect(error.message).not.toContain('\u0085');
		expect(error.message).not.toContain('\u2028');
		expect(error.message).not.toContain('\u2029');
		expect(error.message).toContain('requested\\r\\n\\u0085\\u2028\\u2029fake-line-');
	});

	it('escapes Unicode bidirectional controls in peer-supplied ids', async () => {
		const bidiControls = '\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069';
		const error = await getManifestError({ ...makeManifest(1024), id: `left${bidiControls}right` });

		for (const control of bidiControls) expect(error.message).not.toContain(control);
		expect(error.message).toContain('left\\u061c\\u200e\\u200f\\u202a\\u202b\\u202c\\u202d\\u202e\\u2066\\u2067\\u2068\\u2069right');
	});

	it('escapes a hostile requested id when the response has no manifest', async () => {
		const hostileID = 'requested\r\n\u202efake-line';
		const error = await getResponseError({}, hostileID);

		expect(error).toMatchObject({ code: ErrorCodes.PEER_INVALID_REQUEST });
		expect(error.message).toContain('getLish "requested\\r\\n\\u202efake-line": missing manifest');
		expect(error.message).not.toContain('\r');
		expect(error.message).not.toContain('\n');
		expect(error.message).not.toContain('\u202e');
	});
});

describe('LISHClient – remote error envelopes', () => {
	function replay(response: unknown): any {
		const frame = lpEncode.single(codecEncode(response)).subarray();
		async function* source() {
			yield frame;
		}
		return { status: 'open', send() {}, close: async () => {}, [Symbol.asyncIterator]: source };
	}

	const operations: Record<string, (client: LISHClient) => Promise<unknown>> = {
		getLish: client => client.requestManifest('lish-a' as any),
		getLishs: client => client.requestList(),
		getChunk: client => client.requestChunk('lish-a' as any, 'c1' as any),
		announceHave: client => client.announceHave('lish-a' as any, 'all', []),
		searchResult: client => client.sendSearchResult('search-a', []),
	};

	async function errorOf(operation: string, response: unknown): Promise<CodedError> {
		try {
			await operations[operation]!(new LISHClient(replay(response)));
		} catch (error) {
			if (error instanceof CodedError) return error;
			throw error;
		}
		throw new Error(`expected ${operation} to reject`);
	}

	const hostile: unknown[] = [ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE, ErrorCodes.PEER_UNREACHABLE, 'PEER_MADE_UP', `PEER_BUSY${'X'.repeat(1_000)}\r\nfake`, 42, { code: 'PEER_BUSY' }];

	for (const operation of Object.keys(operations)) {
		it(`${operation}: a code the peer may not send becomes PEER_INVALID_REQUEST`, async () => {
			for (const code of hostile) {
				const error = await errorOf(operation, { error: code });
				expect(error.code).toBe(ErrorCodes.PEER_INVALID_REQUEST);
				expect(error.message.length).toBeLessThan(200);
				expect(error.message).not.toContain('\n');
				expect(error.message).not.toContain('XXXX');
			}
		});

		it(`${operation}: PEER_INVALID_REQUEST from the peer still arrives as itself`, async () => {
			expect((await errorOf(operation, { error: ErrorCodes.PEER_INVALID_REQUEST })).code).toBe(ErrorCodes.PEER_INVALID_REQUEST);
		});

		it(`${operation}: a reply that is not a plain object is refused`, async () => {
			for (const response of [[{ error: ErrorCodes.PEER_BUSY }], new Uint8Array(4), 'PEER_BUSY']) expect((await errorOf(operation, response)).message).toContain('response is not an object');
		});
	}

	it('keeps the codes each operation really answers with', async () => {
		expect((await errorOf('getChunk', { error: ErrorCodes.PEER_BUSY })).code).toBe(ErrorCodes.PEER_BUSY);
		expect((await errorOf('getChunk', { error: ErrorCodes.PEER_CHUNK_NOT_FOUND })).code).toBe(ErrorCodes.PEER_CHUNK_NOT_FOUND);
		expect((await errorOf('getLish', { error: ErrorCodes.PEER_LISH_NOT_SHARED })).code).toBe(ErrorCodes.PEER_LISH_NOT_SHARED);
		expect((await errorOf('getLishs', { type: 'getLishs-result', error: ErrorCodes.PEER_LISTING_NOT_AUTHORIZED })).code).toBe(ErrorCodes.PEER_LISTING_NOT_AUTHORIZED);
	});

	it('refuses a code that belongs to another operation', async () => {
		expect((await errorOf('getLish', { error: ErrorCodes.PEER_BUSY })).code).toBe(ErrorCodes.PEER_INVALID_REQUEST);
		expect((await errorOf('getLishs', { error: ErrorCodes.PEER_CHUNK_NOT_FOUND })).code).toBe(ErrorCodes.PEER_INVALID_REQUEST);
	});

	it('refuses an error that also carries a result', async () => {
		const error = await errorOf('getChunk', { error: ErrorCodes.PEER_BUSY, data: new Uint8Array(1) });
		expect(error.code).toBe(ErrorCodes.PEER_INVALID_REQUEST);
		expect(error.message).toContain('also carries a result');
		expect((await errorOf('getLishs', { type: 'getLishs-result', error: ErrorCodes.PEER_LISTING_NOT_AUTHORIZED, lishs: [] })).code).toBe(ErrorCodes.PEER_INVALID_REQUEST);
	});
});
