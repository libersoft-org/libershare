/**
 * Two play requests in quick succession (a double click, two confirms) both open a media session.
 * Only the newer one is shown, so the older one has to be closed — before this test a keepalive
 * timer kept it alive until the page was reloaded, holding one of the backend's few session slots.
 *
 * `api.media` is replaced on the shared object for the test and put back after it; no module mock,
 * so other test files see the real client. Another file may have mocked the whole api module
 * already (mock.module has no per-file scope), so nothing here relies on `api.media` existing.
 */
import { afterEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import type { MediaSessionInfo } from '@shared';
import { api } from '../../src/scripts/api.ts';
import { attachBrowserClock, closePlayer, keepPlayedData, nativeState, player, playerPaused, playerStalled, playFile, saveProgress } from '../../src/scripts/player.ts';
import { connected } from '../../src/scripts/ws-client.ts';
import { notifications } from '../../src/scripts/notifications.ts';

const shared = api as unknown as { media?: unknown; on?: unknown };
const original = { media: shared.media, on: shared.on };

afterEach(() => {
	shared.media = original.media;
	shared.on = original.on;
});

const session = (sessionID: string): MediaSessionInfo => ({ sessionID, lishID: 'lish-a', fileIndex: 0, mode: 'stream', path: 'film.mkv', size: 10, temporary: true, leaseMs: 3000, resume: null });

// First in the file: the player subscribes to its events once, on the first play request.
test('a stall from a paused download is told apart, and cleared with the stall', async () => {
	const handlers = new Map<string, (event: unknown) => void>();
	shared.on = (event: string, handler: (event: unknown) => void) => void handlers.set(event, handler);
	shared.media = { open: async () => session('playing'), close: async () => {}, keepalive: async () => {} };
	await playFile('lish-a', 0, 'save');
	const stalled = handlers.get('media:stalled')!;
	stalled({ sessionID: 'playing', stalled: true });
	expect([get(playerStalled), get(playerPaused)]).toEqual([true, false]);
	stalled({ sessionID: 'playing', stalled: true, paused: true });
	expect([get(playerStalled), get(playerPaused)]).toEqual([true, true]);
	stalled({ sessionID: 'other', stalled: false });
	expect(get(playerPaused)).toBe(true);
	stalled({ sessionID: 'playing', stalled: false });
	expect([get(playerStalled), get(playerPaused)]).toEqual([false, false]);
	await closePlayer();
});

// The page shows "backend disconnected" instead of the player, and shows the player again once the
// backend is back: by then its session is gone (a restart), the element got 404 for it and said
// the browser cannot play the file. Losing the backend closes the player at once.
test('losing the backend closes the player', async () => {
	shared.media = { open: async () => session('playing'), close: async () => {}, keepalive: async () => {} };
	connected.set(true);
	await playFile('lish-a', 0, 'stream');
	expect(get(player)?.session.sessionID).toBe('playing');
	const before = get(notifications).length;
	connected.set(false);
	expect(get(player)).toBeNull();
	connected.set(true);
	expect(get(player)).toBeNull();
	// Told once the page is back, not while the disconnected screen hides it.
	expect(get(notifications).length).toBe(before + 1);
	expect(get(notifications)[get(notifications).length - 1]?.text).toContain('interrupted');
});

test('a play request that was overtaken closes its own session and keeps nothing alive', async () => {
	const opens: Array<(info: MediaSessionInfo) => void> = [];
	const closed: string[] = [];
	const keptAlive: string[] = [];
	shared.media = {
		open: () => new Promise<MediaSessionInfo>(resolve => opens.push(resolve)),
		close: async (sessionID: string) => void closed.push(sessionID),
		keepalive: async (sessionID: string) => void keptAlive.push(sessionID),
	};

	const first = playFile('lish-a', 0, 'stream');
	for (let waited = 0; opens.length < 1 && waited < 1000; waited++) await Bun.sleep(1);
	expect(opens).toHaveLength(1);
	const second = playFile('lish-a', 0, 'stream');
	for (let waited = 0; opens.length < 2 && waited < 1000; waited++) await Bun.sleep(1);
	expect(opens).toHaveLength(2);
	opens[1]!(session('newer'));
	await second;
	opens[0]!(session('older'));
	await first;

	expect(get(player)?.session.sessionID).toBe('newer');
	expect(closed).toEqual(['older']);

	await closePlayer();
	keptAlive.length = 0;
	// One keepalive period (leaseMs / 3, at least a second): a leaked timer would have fired.
	await Bun.sleep(1100);
	expect(keptAlive).toEqual([]);
});

test('switching again during close never starts the superseded download', async () => {
	const requests: string[] = [];
	const closing = Promise.withResolvers<void>();
	shared.media = {
		open: async (id: string) => {
			requests.push(id);
			return { ...session(id), lishID: id };
		},
		close: async (id: string) => {
			if (id === 'first') await closing.promise;
		},
	};
	try {
		await playFile('first', 0, 'stream');
		const superseded = playFile('second', 0, 'save');
		await playFile('third', 0, 'stream');
		closing.resolve();
		await superseded;
		expect(requests).toEqual(['first', 'third']);
		expect(get(player)?.session.sessionID).toBe('third');
	} finally {
		closing.resolve();
		await closePlayer();
	}
});

test('a late keep reply cannot reopen a closed player or replace another session', async () => {
	let finish!: () => void;
	shared.media = {
		open: async (id: string) => ({ ...session(id), lishID: id }),
		close: async () => {},
		setKeep: () => new Promise<void>(resolve => (finish = resolve)),
	};
	try {
		await playFile('first', 0, 'stream');
		const keeping = keepPlayedData();
		await playFile('second', 0, 'stream');
		finish();
		await keeping;
		expect(get(player)?.session.sessionID).toBe('second');
		expect(get(player)?.session.temporary).toBe(true);

		const closing = keepPlayedData();
		await closePlayer();
		finish();
		await closing;
		expect(get(player)).toBeNull();
	} finally {
		await closePlayer();
	}
});

test('closing saves a short backward seek from the current browser element only', async () => {
	const reports: unknown[] = [];
	shared.media = {
		open: async (id: string) => session(id),
		close: async () => {},
		keepalive: async () => {},
		progress: async (request: unknown) => void reports.push(request),
	};
	await playFile('first', 0, 'stream');
	const video = { currentTime: 60, duration: 600 };
	attachBrowserClock('first', video);
	await saveProgress();
	video.currentTime = 56;
	await closePlayer();
	await playFile('second', 0, 'stream');
	attachBrowserClock('first', video);
	await closePlayer();
	expect(reports).toEqual([
		{ sessionID: 'first', position: 60, duration: 600, audio: null, subtitles: null },
		{ sessionID: 'first', position: 56, duration: 600, audio: null, subtitles: null },
	]);
});

test('progress carries the position and the chosen tracks of the open session', async () => {
	const reports: unknown[] = [];
	shared.media = {
		open: async () => ({ ...session('playing'), resume: { position: 30, audio: 2, subtitles: 0 } }),
		close: async () => {},
		keepalive: async () => {},
		progress: async (request: unknown) => void reports.push(request),
	};
	await playFile('lish-a', 0, 'save');
	// Going on from where the file was left is said, not silent.
	expect(get(notifications)[get(notifications).length - 1]?.text).toContain('resumed');
	// A browser's element has its own clock and no tracks to choose: the remembered ones stay.
	attachBrowserClock('playing', { currentTime: 42, duration: 600 });
	await saveProgress();
	// The app's player reports the position and the tracks it plays; no subtitle chosen means off.
	nativeState.set({
		position: 77.5,
		duration: 600,
		paused: false,
		buffering: false,
		ended: false,
		hwdec: null,
		volume: 100,
		muted: false,
		tracks: [
			{ id: 1, type: 'video', selected: true },
			{ id: 1, type: 'audio' },
			{ id: 3, type: 'audio', selected: true },
			{ id: 1, type: 'sub' },
		],
	});
	await closePlayer();
	expect(reports).toEqual([
		{ sessionID: 'playing', position: 42, duration: 600, audio: 2, subtitles: 0 },
		{ sessionID: 'playing', position: 77.5, duration: 600, audio: 3, subtitles: 0 },
	]);
	// Nothing is open any more: nothing to write down.
	await saveProgress();
	expect(reports).toHaveLength(2);
});
