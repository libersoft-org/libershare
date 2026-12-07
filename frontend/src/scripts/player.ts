import { get, writable } from 'svelte/store';
import type { MediaEndedEvent, MediaMode, MediaSessionInfo, MediaStalledEvent } from '@shared';
import { api } from './api.ts';
import { addNotification } from './notifications.ts';
import { tt, translateError, translateErrorCode } from './language.ts';
import { connected, getMediaURL, nativeBackend } from './ws-client.ts';

/** What the player shows: the open session and the address its bytes are read from. */
export interface PlayerState {
	session: MediaSessionInfo;
	url: string;
	/** Shown in the player's bar; the file's path when the caller gives nothing better. */
	title: string;
}

/** The open player, `null` while nothing is played. One player at a time. */
export const player = writable<PlayerState | null>(null);
/** The player's read waits for a source; shown as a notice, playing goes on by itself. */
export const playerStalled = writable(false);
/** The stall comes from a download the user paused; it waits for them, not for a peer. */
export const playerPaused = writable(false);

// Containers and codecs differ by browser; this is the list of what is worth trying, not a promise.
const PLAYABLE = new Set(['mp4', 'm4v', 'webm', 'mkv', 'mov', 'ogv', 'mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg', 'opus']);

/**
 * Whether playing can be offered for a file. Without an HTTP backend (the desktop app talks to
 * its backend over a pipe) there is nowhere for the element to read from yet.
 */
export function canPlay(path: string): boolean {
	return !nativeBackend && PLAYABLE.has(path.slice(path.lastIndexOf('.') + 1).toLowerCase());
}

let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
let listening = false;
/** Counts play requests; only the latest one may show its session. */
let latestRequest = 0;

function listen(): void {
	if (listening) return;
	listening = true;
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
			if (interrupted !== undefined) addNotification(tt('player.interrupted', { name: interrupted }), 'warning');
			interrupted = undefined;
			return;
		}
		const open = get(player);
		if (!open) return;
		interrupted = open.title;
		forget();
	});
}

function forget(): void {
	clearInterval(keepaliveTimer);
	keepaliveTimer = undefined;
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
	const request = ++latestRequest;
	await closePlayer();
	listen();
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
			}
		}
		// A newer request (a second click) took over while this one was opening.
		if (request !== latestRequest) {
			await api.media.close(session.sessionID).catch(() => {});
			return;
		}
		// Well inside the lease, so one lost call does not end the session.
		keepaliveTimer = setInterval(() => void api.media.keepalive(session.sessionID).catch(() => {}), Math.max(1000, Math.floor(session.leaseMs / 3)));
		player.set({ session, url: getMediaURL(session.sessionID), title: title ?? session.path });
	} catch (error) {
		if (request === latestRequest) addNotification(translateError(error), 'error');
	}
}

/** Close the player and its session. */
export async function closePlayer(): Promise<void> {
	const open = get(player);
	if (!open) return;
	forget();
	await api.media.close(open.session.sessionID).catch(() => {});
}

/** Keep the data of the played item: it becomes an ordinary download of the whole LISH. */
export async function keepPlayedData(): Promise<void> {
	const open = get(player);
	if (!open) return;
	try {
		await api.media.setKeep(open.session.lishID);
		player.set({ ...open, session: { ...open.session, temporary: false } });
		addNotification(tt('player.kept', { name: open.title }), 'success');
	} catch (error) {
		addNotification(translateError(error), 'error');
	}
}
