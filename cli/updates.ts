import type { Interface } from 'node:readline';
import { productGithub, productVersion } from '@shared';
import type { IRpcClient } from '@shared/api.ts';
import { productRelease, type UpdateStatus } from '@shared/updates.ts';
import { readUpdateStatus, updateTargets, watchUpdates } from '@shared/watch-updates.ts';

const current = productRelease ? productVersion : null;

function notices(status: UpdateStatus): string[] {
	return updateTargets(status, current).map(target => {
		const component = target === 'client' ? 'CLI' : 'server';
		const installed = target === 'client' ? current : status.serverVersion;
		return `New version for the ${component}: ${installed} → ${status.latestVersion}. ${productGithub}/releases/tag/v${status.latestVersion}`;
	});
}

/** Report new versions on stderr during an interactive session, each one once. Scripts and pipes get nothing. A half-typed command is finished first. */
export function startUpdateNotices(api: IRpcClient, rl: Interface): () => void {
	if (process.stdin.isTTY !== true || process.stdout.isTTY !== true || process.stderr.isTTY !== true) return () => {};
	const seen = new Set<string>();
	const stop = watchUpdates(
		api,
		status => {
			if (!status.enabled) return;
			for (const text of notices(status)) {
				if (seen.has(text)) continue;
				seen.add(text);
				// console.error would colour the notice as an error on a terminal.
				const write = (): boolean => process.stderr.write(text + '\n');
				if (rl.line) rl.prependOnceListener('line', write);
				else write();
			}
		},
		() => {}
	);
	return () => stop(false);
}

/** Print the installed versions and the result of a fresh check. The client decides how long to wait, so a limit set by the user applies here too. */
export async function printUpdateStatus(api: IRpcClient): Promise<void> {
	console.log('CLI version:', productVersion);
	try {
		const status = readUpdateStatus(await api.call<UpdateStatus>('system.updateCheck', {}));
		console.log('Server version:', status.serverVersion);
		if (!status.available || status.state !== 'ok' || !status.latestVersion) {
			console.log('Update information unavailable.');
			return;
		}
		console.log('Latest release:', status.latestVersion);
		for (const text of notices(status)) console.log(text);
	} catch {
		console.log('Update information unavailable.');
	}
}
