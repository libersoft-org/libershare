import type { IRpcClient } from './api.ts';
import { ErrorCodes } from './errors.ts';
import { isNewerVersion, isReleaseVersion, type UpdateStatus } from './updates.ts';

const EVENT = 'system:updateStatus';
const PARAMS = { events: [EVENT] };
const STATUS_TIMEOUT_MS = 5000;
/** How long a check may take. The server can spend up to 15 seconds fetching the manifest. */
export const CHECK_TIMEOUT_MS = 20000;

/** Check a status that came from another version of the program. Throws when it is malformed. */
export function readUpdateStatus(value: UpdateStatus): UpdateStatus {
	if (!value || !isReleaseVersion(value.serverVersion) || (value.latestVersion !== null && !isReleaseVersion(value.latestVersion)) || !Number.isSafeInteger(value.revision) || value.revision < 0 || !['disabled', 'unknown', 'checking', 'ok', 'error'].includes(value.state) || typeof value.available !== 'boolean' || typeof value.enabled !== 'boolean' || (value.checkedAt !== null && (typeof value.checkedAt !== 'string' || !Number.isFinite(Date.parse(value.checkedAt))))) throw new Error('Invalid update status');
	return value;
}

/** A separately deployed web or CLI client can be older or newer than its server. */
export function updateTargets(status: UpdateStatus, clientVersion: string | null): ('client' | 'server')[] {
	const targets: ('client' | 'server')[] = [];
	if (!status.available || status.state !== 'ok' || !status.latestVersion) return targets;
	if (clientVersion && isNewerVersion(status.latestVersion, clientVersion)) targets.push('client');
	if (isNewerVersion(status.latestVersion, status.serverVersion)) targets.push('server');
	return targets;
}

/** Ask the server to check now, regardless of its automatic checks. */
export async function checkForUpdates(api: Pick<IRpcClient, 'call'>, timeoutMs?: number): Promise<UpdateStatus> {
	return readUpdateStatus(await api.call<UpdateStatus>('system.updateCheck', {}, Math.min(timeoutMs ?? CHECK_TIMEOUT_MS, CHECK_TIMEOUT_MS)));
}

/** Owns one connection only. Never send an unsubscribe on a replacement connection. */
export function watchUpdates(api: IRpcClient, onStatus: (status: UpdateStatus) => void, unavailable: () => void, timeoutMs?: number): (connected?: boolean) => void {
	const limit = Math.min(timeoutMs ?? STATUS_TIMEOUT_MS, STATUS_TIMEOUT_MS);
	let active = true;
	let revision = -1;
	function stop(connected = true): void {
		if (!active) return;
		active = false;
		api.off(EVENT, receive);
		if (connected) void api.call('events.unsubscribe', PARAMS, limit).catch(() => {});
	}
	function receive(value: UpdateStatus): void {
		if (!active) return;
		let status: UpdateStatus;
		try {
			status = readUpdateStatus(value);
		} catch {
			unavailable();
			return;
		}
		if (status.revision <= revision) return;
		revision = status.revision;
		onStatus(status);
	}
	async function start(): Promise<void> {
		api.on(EVENT, receive);
		// An event carries the whole status, so once one arrives the first answer is not needed.
		while (active && revision < 0) {
			try {
				if ((await api.call('events.subscribe', PARAMS, limit)) !== true) throw new Error('Update subscription refused');
				if (active) receive(await api.call<UpdateStatus>('system.updateStatus', {}, limit));
				return;
			} catch (error) {
				// A server busy with its start answers late. Only a refusal means that it cannot tell.
				if ((error as { code?: string })?.code === ErrorCodes.REQUEST_TIMEOUT) continue;
				if (!active || revision >= 0) return;
				stop();
				unavailable();
			}
		}
	}
	void start();
	return stop;
}
