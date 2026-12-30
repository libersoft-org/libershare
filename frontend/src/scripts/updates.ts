import { derived, get, writable } from 'svelte/store';
import { productGithub, productVersion } from '@shared';
import { isNewerVersion, isReleaseVersion, productRelease, type UpdateStatus } from '@shared/updates.ts';
import { checkForUpdates, updateTargets, watchUpdates } from '@shared/watch-updates.ts';
import { api } from './api.ts';
import { apiURL, connected, nativeBackend } from './ws-client.ts';
import { acceptUpdateCheck, updateCheck } from './settings.ts';
import { addNotification } from './notifications.ts';
import { translations, tt } from './language.ts';
import { openExternalURL } from './utils.ts';

/** Update state owned by the desktop app. A higher revision replaces a lower one. */
export interface DesktopUpdate {
	mode: 'off' | 'notify' | 'install';
	state: UpdateStatus['state'] | 'downloading' | 'verifying' | 'stopping' | 'installing';
	latestVersion: string | null;
	checkedAt: number | null;
	offerId: string | null;
	notes: string | null;
	received: number;
	total: number | null;
	revision: number;
	recovery: 'pending' | 'failed' | 'success' | null;
	expectedVersion: string | null;
	error: 'network' | 'invalid' | 'storage' | 'backend' | 'install' | null;
	/** The error comes from an installation and not from a check. */
	installFailed: boolean;
	reason: string | null;
	quitting: boolean;
	/** The user has to start the app after refusing the installation. */
	manualStart: boolean;
	misplaced: boolean;
}

interface Bridge {
	core: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> };
	event: { listen(name: string, receive: (event: { payload: DesktopUpdate }) => void): Promise<() => void> };
}

function bridge(): Bridge {
	return (window as unknown as { __TAURI__: Bridge }).__TAURI__;
}

/** State of the desktop app, null in a browser. */
export const desktopUpdate = writable<DesktopUpdate | null>(null);
/** State of the connected server, null in the desktop app and while disconnected. */
export const webUpdate = writable<UpdateStatus | null>(null);
/** Whether this build can check for updates at all. */
export const updateAvailable = derived([desktopUpdate, webUpdate], ([desktop, web]) => (desktop ? desktop.mode !== 'off' : web?.available === true));
/** A manual check is running. */
export const checking = writable(false);
/** The last request to the server or the app failed. */
export const checkingError = writable(false);
/** The connected server runs the same version as this app, so a failed update can be left behind. */
export const matchedBackend = writable(false);
/** Version whose offer the user put off in this session. */
export const dismissedVersion = writable<string | null>(null);
/** An installation was confirmed and has not ended yet. */
export const installing = writable(false);
const installError = writable(false);
/** Which update dialog to show, null for none. */
export const updateDialog = derived([desktopUpdate, connected, dismissedVersion, installError], ([update, online, later, failed]) => {
	if (!update) return null;
	if (update.recovery === 'failed') return 'recovery';
	if (['downloading', 'verifying', 'stopping', 'installing'].includes(update.state)) return 'progress';
	if (failed) return 'error';
	if (online && update.mode === 'install' && update.state === 'ok' && update.offerId && update.latestVersion && update.latestVersion !== later && isNewerVersion(update.latestVersion, productVersion)) return 'offer';
	return null;
});
const announced = new Set<string>();
let connection = 0;

function announce(component: 'server' | 'client' | 'success', version: string): boolean {
	const url = new URL(apiURL);
	const key = [url.origin, url.pathname, component, version].join('|');
	if (announced.has(key)) return false;
	announced.add(key);
	addNotification(tt('updates.' + component, { version }), component === 'success' ? 'success' : 'info');
	return true;
}

function applyWeb(status: UpdateStatus): void {
	const previous = get(webUpdate);
	if (previous && status.revision <= previous.revision) return;
	webUpdate.set(status);
	checkingError.set(false);
	acceptUpdateCheck(status.enabled);
}

function applyDesktop(status: DesktopUpdate): void {
	const previous = get(desktopUpdate);
	if (previous && status.revision <= previous.revision) return;
	if (status.state === 'error' && (get(installing) || get(updateDialog) === 'progress')) installError.set(true);
	desktopUpdate.set(status);
	checkingError.set(false);
}

async function invoke(command: string, args?: Record<string, unknown>): Promise<void> {
	const result = await bridge().core.invoke<DesktopUpdate>(command, args);
	applyDesktop(result);
}

function startDesktop(): () => void {
	let closed = false;
	let unlisten: (() => void) | undefined;
	let unsubscribe: (() => void) | undefined;
	let confirmation = 0;

	// Listen before requesting the initial snapshot, even when the new backend cannot start.
	async function start(): Promise<void> {
		const stop = await bridge().event.listen('app-update-status', event => {
			if (!closed) applyDesktop(event.payload);
		});
		if (closed) return stop();
		unlisten = stop;
		await invoke('app_update_status');
		if (closed) return;
		unsubscribe = updateCheck.subscribe(enabled => {
			if (enabled !== null && get(connected)) void invoke('app_update_configure', { enabled }).catch(() => checkingError.set(true));
		});
	}
	void start().catch(() => checkingError.set(true));

	const recovery = derived([desktopUpdate, connected], ([status, online]) => (online ? status?.recovery : null));
	const unsubscribeRecovery = recovery.subscribe(state => {
		const current = ++confirmation;
		if (state === 'pending' || state === 'failed') void confirm(() => current === confirmation);
	});

	// A server busy with its first start can miss one request, so ask until it answers.
	async function confirm(wanted: () => boolean): Promise<void> {
		while (wanted()) {
			try {
				const { serverVersion } = await api.call<{ serverVersion: string }>('system.updateStatus', {}, 5000);
				if (!wanted()) return;
				if (!isReleaseVersion(serverVersion)) throw new Error('Invalid server version');
				matchedBackend.set(serverVersion === productVersion);
				// The app decides whether the answer still counts, also after its deadline.
				await invoke('app_update_confirm', { serverVersion });
				return;
			} catch {
				if (!wanted()) return;
				await new Promise(resolve => setTimeout(resolve, 2000));
			}
		}
	}
	return () => {
		closed = true;
		confirmation++;
		unlisten?.();
		unsubscribe?.();
		unsubscribeRecovery();
	};
}

/** Follow update states and announce new versions until the returned function is called. */
export function startUpdates(): () => void {
	let stop: ((online?: boolean) => void) | undefined;
	// A cached result may arrive before the first language file has loaded.
	const notices = derived([webUpdate, desktopUpdate, translations], ([web, desktop, language]) => (language.updates ? { web, desktop } : null));
	const stopNotices = notices.subscribe(status => {
		if (!status) return;
		const { web, desktop } = status;
		if (web?.enabled && web.latestVersion) {
			for (const target of updateTargets(web, productRelease ? productVersion : null)) announce(target, web.latestVersion);
		}
		if (desktop?.state === 'ok' && desktop.mode !== 'off' && !desktop.offerId && desktop.latestVersion && desktop.latestVersion !== get(dismissedVersion) && isNewerVersion(desktop.latestVersion, productVersion)) announce('client', desktop.latestVersion);
		// The app keeps the result, so without an answer every reload of the window would announce it again.
		if (desktop?.recovery === 'success' && announce('success', productVersion)) void invoke('app_update_continue').catch(() => {});
	});
	const disconnect = connected.subscribe(online => {
		connection++;
		stop?.(false);
		stop = undefined;
		webUpdate.set(null);
		matchedBackend.set(false);
		checking.set(false);
		checkingError.set(false);
		acceptUpdateCheck(null);
		if (!online) return;
		// The desktop app checks by itself and only follows the preference. A save can end long after its
		// request timed out, and this is how the switch and the app learn about it.
		stop = nativeBackend
			? watchUpdates(
					api,
					status => acceptUpdateCheck(status.enabled),
					() => {}
				)
			: watchUpdates(api, applyWeb, () => webUpdate.set(null));
	});
	const stopDesktop = nativeBackend ? startDesktop() : undefined;
	return () => {
		connection++;
		disconnect();
		stopNotices();
		stop?.(get(connected));
		stopDesktop?.();
	};
}

/** Check on request of the user, which also brings back an offer that was put off. */
export async function checkNow(): Promise<void> {
	if (get(checking) || !get(updateAvailable)) return;
	const session = connection;
	checking.set(true);
	checkingError.set(false);
	try {
		if (nativeBackend) {
			await invoke('app_update_check');
			dismissedVersion.set(null);
		} else {
			const status = await checkForUpdates(api);
			if (session === connection) applyWeb(status);
		}
	} catch {
		if (session === connection) checkingError.set(true);
	} finally {
		if (session === connection) checking.set(false);
	}
}

/** Address of the release page the user asked for. The update dialog always shows it, because Windows
 * reports success even when no program opens the page. */
export const releaseAddress = writable<string | null>(null);

/** Open the page of the offered release in the system browser. */
export function openRelease(): void {
	const update = get(desktopUpdate);
	const version = nativeBackend ? ((update?.recovery === 'failed' ? update.expectedVersion : null) ?? update?.latestVersion) : get(webUpdate)?.latestVersion;
	const url = productGithub + '/releases/tag/v' + version;
	if (nativeBackend) {
		releaseAddress.set(get(updateDialog) ? url : null);
		void bridge()
			.core.invoke('app_update_open')
			.catch(() => {
				if (!get(updateDialog)) addNotification(tt('updates.openFailed') + ' ' + url, 'error');
			});
	} else if (isReleaseVersion(version)) openExternalURL(url);
}

// The state that ends the wait goes through applyDesktop, which reports an error while installing is set.
function offerReplaced(offerId: string): Promise<void> {
	return new Promise(resolve => {
		const stop = desktopUpdate.subscribe(status => {
			if (status?.offerId === offerId || status?.state === 'checking') return;
			resolve();
			queueMicrotask(() => stop());
		});
	});
}

/** Download and install the offer the user has just confirmed. */
export async function installUpdate(offerId: string): Promise<void> {
	const status = get(desktopUpdate);
	if (get(installing) || !offerId || status?.offerId !== offerId || status.mode !== 'install' || status.state !== 'ok') return;
	installing.set(true);
	try {
		await invoke('app_update_install', { offerId });
	} catch (error) {
		// A check has just started and will bring its own offer. If it fails, the installation has failed too.
		if (error === 'UPDATE_BUSY') return await offerReplaced(offerId);
		// An offer lasts one day. Get a fresh one for the user to confirm instead of reporting a failure.
		if (error === 'UPDATE_EXPIRED') await checkNow();
		if (error !== 'UPDATE_EXPIRED' || get(checkingError) || get(desktopUpdate)?.state === 'error') installError.set(true);
	} finally {
		installing.set(false);
	}
}

/** Stop the running download. The offer stays available on the About page. */
export async function cancelUpdate(offerId: string): Promise<void> {
	try {
		dismissedVersion.set(get(desktopUpdate)?.latestVersion ?? null);
		await invoke('app_update_cancel', { offerId });
	} catch {
		addNotification(tt('updates.cancelFailed'), 'error');
	}
}

/** Leave a failed update behind, so that the app checks for new versions again. */
async function continueWithout(version: string | null): Promise<void> {
	dismissedVersion.set(version);
	checkingError.set(false);
	try {
		await invoke('app_update_continue');
	} catch {
		checkingError.set(true);
	}
}

/** Close the current dialog in the way that is safe for its state. */
export function dismissUpdate(): void {
	const update = get(desktopUpdate);
	if (!update) return;
	switch (get(updateDialog)) {
		case 'offer':
			if (!get(installing)) dismissedVersion.set(update.latestVersion);
			break;
		case 'recovery':
			if (get(connected) && get(matchedBackend)) void continueWithout(update.expectedVersion);
			break;
		case 'error':
			dismissedVersion.set(update.latestVersion);
			installError.set(false);
			break;
		case 'progress':
			if (update.offerId && (update.state === 'downloading' || update.state === 'verifying')) void cancelUpdate(update.offerId);
	}
}

/** Restart or quit the app after an update that did not start properly. */
export async function recoverUpdate(action: 'retry' | 'quit'): Promise<void> {
	try {
		await bridge().core.invoke(action === 'retry' ? 'app_update_retry' : 'app_quit');
	} catch {
		checkingError.set(true);
	}
}
