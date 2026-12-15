import { get, writable } from 'svelte/store';
import type { MediaEndedEvent, MediaMode, MediaSessionInfo, MediaStalledEvent } from '@shared';
import { api } from './api.ts';
import { addNotification } from './notifications.ts';
import { tt, translateError, translateErrorCode } from './language.ts';
import { connected, getMediaURL, nativeBackend } from './ws-client.ts';
import { formatDuration } from './utils.ts';
import { playerSettings } from './settings.ts';

/** What the player shows: the open session and the address its bytes are read from. */
export interface PlayerState {
	session: MediaSessionInfo;
	/** Where the `<video>` element reads from; empty when the app's own player plays. */
	url: string;
	/** The desktop app plays with its own player, which draws under the page. */
	native: boolean;
	/** Shown in the player's bar; the file's path when the caller gives nothing better. */
	title: string;
}

/** The open player, `null` while nothing is played. One player at a time. */
export const player = writable<PlayerState | null>(null);
/** The player's read waits for a source; shown as a notice, playing goes on by itself. */
export const playerStalled = writable(false);
/** The stall comes from a download the user paused; it waits for them, not for a peer. */
export const playerPaused = writable(false);
/** What of the played file this node holds (byte ranges `[start, end)`), and whether the rest can be fetched now; `null` until known. */
export const playerStored = writable<{ ranges: Array<[number, number]>; canFetch: boolean } | null>(null);

// Containers and codecs differ by browser; this is the list of what is worth trying, not a promise.
const PLAYABLE = new Set(['mp4', 'm4v', 'webm', 'mkv', 'mov', 'ogv', 'mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg', 'opus']);
// The app's own player also takes what no browser plays.
const NATIVE_PLAYABLE = new Set([...PLAYABLE, 'avi', 'divx', 'mpg', 'mpeg', 'm2v', 'vob', 'ts', 'm2ts', 'mts', 'wmv', 'asf', 'flv', '3gp', 'ogm', 'rm', 'rmvb', 'mka', 'ac3', 'dts', 'wma', 'mp2', 'aiff', 'ape', 'wv']);

/** One track of the played file, as the app's player lists it. */
export interface NativeTrack {
	id: number;
	type: 'video' | 'audio' | 'sub';
	selected?: boolean;
	title?: string;
	lang?: string;
}

// Matroska writes the bibliographic code of a language; `Intl` knows it by the other one.
const BIBLIOGRAPHIC: Record<string, string> = { alb: 'sq', arm: 'hy', baq: 'eu', bur: 'my', chi: 'zh', cze: 'cs', dut: 'nl', fre: 'fr', geo: 'ka', ger: 'de', gre: 'el', ice: 'is', mac: 'mk', mao: 'mi', may: 'ms', per: 'fa', rum: 'ro', slo: 'sk', tib: 'bo', wel: 'cy' };

/**
 * What a track is called in a list: its title and the name of its language in the language of
 * the interface, `null` when the file says neither. A code nobody knows is shown as it is.
 */
export function trackName(track: NativeTrack, locale: string): string | null {
	let language: string | undefined;
	if (track.lang && track.lang !== 'und') {
		language = track.lang;
		try {
			const name = new Intl.DisplayNames([locale], { type: 'language' }).of(BIBLIOGRAPHIC[language] ?? language);
			if (name) language = name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
		} catch {
			// Not a language code at all: the file's own text stays.
		}
	}
	if (track.title && language) return `${track.title} (${language})`;
	return track.title ?? language ?? null;
}

/** What the app's player reports about the file it plays. */
export interface NativePlayerState {
	position: number | null;
	duration: number | null;
	paused: boolean;
	/** Playing waits for data. */
	buffering: boolean;
	/** The end of the file was reached; the last picture stays. */
	ended: boolean;
	/** How the picture is decoded by the graphics card, `no` when it is not. */
	hwdec: string | null;
	volume: number | null;
	muted: boolean;
	tracks: NativeTrack[] | null;
}

type NativeMessage = ({ type: 'state' } & NativePlayerState & { sessionID: string }) | { type: 'failed'; sessionID: string; reason: 'noSound' | 'file' | 'unavailable' } | { type: 'silent'; sessionID: string };

interface NativeHost {
	__TAURI__?: { core: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> } };
	__LIBERSHARE_PLAYER__?: (message: NativeMessage) => void;
}

const host = typeof window === 'undefined' ? undefined : (window as unknown as NativeHost);

function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
	const core = host?.__TAURI__?.core;
	return core ? core.invoke<T>(command, args) : Promise.reject(new Error('The app player is not available'));
}

/** State of the app's player, `null` until it reports for the open session. */
export const nativeState = writable<NativePlayerState | null>(null);

// The element keeps moving between progress reports, including while the page is closing.
type BrowserClock = Pick<HTMLMediaElement, 'currentTime' | 'duration'>;
let browserClock: BrowserClock | undefined;

export function attachBrowserClock(sessionID: string, clock: BrowserClock): void {
	const open = get(player);
	if (open && !open.native && open.session.sessionID === sessionID) browserClock = clock;
}

// A close can land before the app reports the tracks selected in its controls.
const trackChoices = new Map<'aid' | 'sid', { id: number; accepted: boolean }>();

/**
 * Whether playing can be offered for a file. A browser plays through a `<video>` element that
 * reads from the backend over HTTP; the desktop app, whose backend has no HTTP, plays with its
 * own player. An installation that lost the player's library still offers playing and says
 * why it cannot when asked to.
 */
export function canPlay(path: string): boolean {
	const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
	return (nativeBackend ? NATIVE_PLAYABLE : PLAYABLE).has(extension);
}

/** Move the app's player to a position in seconds. */
export function seekPlayer(seconds: number): void {
	void invoke('player_seek', { seconds }).catch(() => {});
}

/** Change one setting of the app's player. */
export function setPlayer(name: 'pause' | 'volume' | 'mute' | 'aid' | 'sid' | 'sub-pos', value: string): void {
	const result = invoke('player_set', { name, value });
	if ((name !== 'aid' && name !== 'sid') || !get(player)?.native) {
		void result.catch(() => {});
		return;
	}
	const choice = { id: value === 'no' ? 0 : Number(value), accepted: false };
	trackChoices.set(name, choice);
	void result.then(
		() => {
			choice.accepted = true;
		},
		() => {
			if (trackChoices.get(name) === choice) trackChoices.delete(name);
		}
	);
}

/** A sound output the app's player can play to: `name` is what the setting keeps, `description` what is shown. */
export interface AudioDevice {
	name: string;
	description: string;
}

/** The sound outputs of this machine, empty until the app was asked for them. */
export const audioDevices = writable<AudioDevice[]>([]);

/** Ask the app which sound outputs it has. A browser plays to its own and has none to choose from. */
export function loadAudioDevices(): void {
	if (nativeBackend)
		void invoke<AudioDevice[]>('player_audio_devices').then(
			devices => audioDevices.set(devices),
			() => {}
		);
}

/** Have the app forget which ways of decoding by the graphics card failed, so that all are tried again. */
export function forgetDecodingFailures(): void {
	void invoke('player_forget_failures').then(
		() => addNotification(tt('settings.player.forgotten'), 'success'),
		() => {}
	);
}

/** How often the place where playing stands is written down for the next time. */
const PROGRESS_INTERVAL_MS = 5000;
/** How often the player asks what of the file is stored, for the time line. */
const STORED_INTERVAL_MS = 2000;

/**
 * Write down where the open session stands and which tracks are chosen, so the file goes on from
 * there the next time. The app's player reports both itself; a browser's element gives `position`
 * and `duration` and has no tracks to choose, so what was remembered for them stays.
 */
export function saveProgress(): Promise<void> {
	const open = get(player);
	const native = get(nativeState);
	const at = native?.position ?? browserClock?.currentTime;
	const length = native?.duration ?? browserClock?.duration;
	if (!open || at == null || !length || !Number.isFinite(at) || !Number.isFinite(length)) return Promise.resolve();
	const selected = (type: NativeTrack['type']): number | undefined => native?.tracks?.find(track => track.type === type && track.selected)?.id;
	const audio = trackChoices.get('aid')?.id ?? (native?.tracks ? selected('audio') : open.session.resume?.audio) ?? null;
	const subtitles = trackChoices.get('sid')?.id ?? (native?.tracks ? (selected('sub') ?? 0) : open.session.resume?.subtitles) ?? null;
	return api.media.progress({ sessionID: open.session.sessionID, position: at, duration: length, audio, subtitles }).then(
		() => {},
		() => {}
	);
}

let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
let progressTimer: ReturnType<typeof setInterval> | undefined;
let storedTimer: ReturnType<typeof setInterval> | undefined;
let listening = false;
/** Counts play requests; only the latest one may show its session. */
let latestRequest = 0;

function listen(): void {
	if (listening) return;
	listening = true;
	if (typeof window !== 'undefined')
		window.addEventListener('pagehide', () => {
			++latestRequest;
			const open = get(player);
			if (!open) return;
			// A reload can close the socket before a reply arrives. Send both requests in order now.
			void saveProgress();
			forget();
			void api.media.close(open.session.sessionID).catch(() => {});
		});
	if (host && nativeBackend)
		host.__LIBERSHARE_PLAYER__ = message => {
			const open = get(player);
			if (!open?.native || open.session.sessionID !== message.sessionID) return;
			if (message.type === 'state') {
				// Reports can arrive while a change is still on its way to the player.
				if (message.tracks) {
					for (const [name, choice] of trackChoices) if (choice.accepted) trackChoices.delete(name);
				}
				nativeState.set(message);
				return;
			}
			// A film with no sound output goes on without sound; the user is told why it is silent.
			if (message.type === 'silent') {
				addNotification(tt('player.noSound'), 'warning');
				return;
			}
			const reason = message.reason === 'unavailable' ? tt('player.unavailable') : message.reason === 'noSound' ? tt('player.noSound') : tt('player.failed', { name: open.title });
			addNotification(reason, 'error');
			void closePlayer();
		};
	api.on('media:stalled', (event: MediaStalledEvent) => {
		if (get(player)?.session.sessionID !== event.sessionID) return;
		playerStalled.set(event.stalled);
		playerPaused.set(event.paused === true);
	});
	api.on('media:ended', (event: MediaEndedEvent) => {
		if (get(player)?.session.sessionID !== event.sessionID) return;
		forget();
		addNotification(tt('player.ended', { reason: translateErrorCode(event.reason) }), 'warning');
	});
	// The backend went away: a restart takes the session with it, and the page shown again after
	// the reconnect would ask for a session that is gone. Closed at once, it says why once the
	// page is back: the "backend disconnected" screen hides notices, and they expire meanwhile.
	let interrupted: string | undefined;
	connected.subscribe(isConnected => {
		if (isConnected) {
			// The backend sends an event only to a client that asked for it, and every connection starts without.
			api.subscribe('media:stalled', 'media:ended').catch(() => {});
			if (interrupted !== undefined) addNotification(tt('player.interrupted', { name: interrupted }), 'warning');
			interrupted = undefined;
			return;
		}
		++latestRequest;
		const open = get(player);
		if (!open) return;
		interrupted = open.title;
		forget();
	});
}

function forget(): void {
	browserClock = undefined;
	trackChoices.clear();
	clearInterval(keepaliveTimer);
	keepaliveTimer = undefined;
	clearInterval(progressTimer);
	progressTimer = undefined;
	clearInterval(storedTimer);
	storedTimer = undefined;
	playerStored.set(null);
	if (get(player)?.native) void invoke('player_close').catch(() => {});
	nativeState.set(null);
	playerStalled.set(false);
	playerPaused.set(false);
	player.set(null);
}

/**
 * Open the player on one file of a stored LISH; a player already open is closed first. A LISH
 * that was stored a moment ago is still being checked: with `waitBusyMs` the open is tried again
 * for that long instead of failing at once.
 */
export async function playFile(lishID: string, fileIndex: number, mode: MediaMode, title?: string, waitBusyMs: number = 0): Promise<void> {
	listen();
	const request = ++latestRequest;
	await closePlayer();
	if (request !== latestRequest) return;
	const deadline = Date.now() + waitBusyMs;
	try {
		let session: MediaSessionInfo;
		for (;;) {
			try {
				session = await api.media.open(lishID, fileIndex, mode);
				break;
			} catch (error) {
				if ((error as { code?: string }).code !== 'DATASET_BUSY' || Date.now() >= deadline || request !== latestRequest) throw error;
				await new Promise(resolve => setTimeout(resolve, 500));
				if (request !== latestRequest) return;
			}
		}
		// A newer request (a second click) took over while this one was opening.
		if (request !== latestRequest) {
			await api.media.close(session.sessionID).catch(() => {});
			return;
		}
		// Native startup may already report events, be interrupted or be replaced before it returns.
		player.set({ session, url: nativeBackend ? '' : getMediaURL(session.sessionID), title: title ?? session.path, native: nativeBackend });
		if (nativeBackend) {
			try {
				await invoke('player_open', { sessionId: session.sessionID, size: session.size, start: session.resume?.position ?? null, audio: session.resume?.audio ?? null, subtitles: session.resume?.subtitles ?? null, options: get(playerSettings) });
			} catch {
				if (get(player)?.session.sessionID !== session.sessionID) return;
				forget();
				await api.media.close(session.sessionID).catch(() => {});
				if (request === latestRequest) addNotification(tt('player.unavailable'), 'error');
				return;
			}
			if (get(player)?.session.sessionID !== session.sessionID) return;
		}
		// Well inside the lease, so one lost call does not end the session.
		keepaliveTimer = setInterval(() => void api.media.keepalive(session.sessionID).catch(() => {}), Math.max(1000, Math.floor(session.leaseMs / 3)));
		if (nativeBackend) progressTimer = setInterval(() => void saveProgress(), PROGRESS_INTERVAL_MS);
		if (nativeBackend) {
			const refreshStored = (): void =>
				void api.media.status(session.sessionID).then(
					status => {
						if (get(player)?.session.sessionID === session.sessionID) playerStored.set({ ranges: status.stored, canFetch: status.canFetch });
					},
					() => {}
				);
			refreshStored();
			storedTimer = setInterval(refreshStored, STORED_INTERVAL_MS);
		}
		if (session.resume?.position) addNotification(tt('player.resumed', { time: formatDuration(session.resume.position) }), 'info');
	} catch (error) {
		if (request === latestRequest) addNotification(translateError(error), 'error');
	}
}

/** Close the player and its session. */
export async function closePlayer(): Promise<void> {
	const open = get(player);
	if (!open) return;
	// Asked before the state is forgotten, and sent before the close on the same connection.
	const saved = saveProgress();
	forget();
	await saved;
	await api.media.close(open.session.sessionID).catch(() => {});
}

/** Keep the data of the played item: it becomes an ordinary download of the whole LISH. */
export async function keepPlayedData(): Promise<void> {
	const open = get(player);
	if (!open) return;
	try {
		await api.media.setKeep(open.session.lishID);
		const current = get(player);
		if (current?.session.lishID === open.session.lishID) player.set({ ...current, session: { ...current.session, temporary: false } });
		addNotification(tt('player.kept', { name: open.title }), 'success');
	} catch (error) {
		addNotification(translateError(error), 'error');
	}
}
