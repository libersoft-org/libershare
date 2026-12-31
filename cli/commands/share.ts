import type { Command, Group } from '../command.ts';
import { percent, size, table } from '../output.ts';
import { speed, type ActiveTransfer } from './download.ts';
import { LISH_NOTE, busyWith, findLISH, mustSucceed, setsOf } from './lish.ts';

/** `share pause` and `share resume`: the same but for the method and the words. */
function toggle(name: 'pause' | 'resume', method: string, done: string, summary: string): Command {
	return {
		name,
		summary,
		args: ['<lish>'],
		notes: [LISH_NOTE],
		run: async invocation => {
			const { api } = await invocation.connect();
			const { lish } = await findLISH(api, invocation.args[0]!);
			const response = await api.call<{ success: boolean }>(method, { lishID: lish.id });
			const busy = response?.success === true ? undefined : busyWith(lish.id, setsOf(await api.lishs.list()));
			if (busy) throw new Error(busy);
			mustSucceed(response, `${name} the sharing of ${lish.id}`);
			invocation.show({ ...response, lishID: lish.id }, () => `Sharing ${done}: ${lish.id}`);
		},
	};
}

const list: Command = {
	name: 'list',
	summary: 'List the LISHs that are shared, with the speed and the peers of those being sent',
	run: async invocation => {
		const { api } = await invocation.connect();
		const [lishs, transfers] = await Promise.all([api.lishs.list(), api.call<ActiveTransfer[]>('transfer.getActiveTransfers')]);
		const sending = new Map(transfers.filter(transfer => transfer.type === 'uploading').map(transfer => [transfer.lishID, transfer]));
		const shared = new Set(lishs.uploadEnabled);
		const rows = lishs.items
			.filter(lish => shared.has(lish.id))
			.map(lish => {
				const transfer = sending.get(lish.id);
				return { ...lish, bytesPerSecond: transfer?.bytesPerSecond ?? null, peers: transfer?.peers ?? null };
			});
		invocation.show(rows, rows => {
			if (rows.length === 0) return 'Nothing is shared.';
			return table(
				['ID', 'NAME', 'SIZE', 'DONE', 'UPLOADED', 'SPEED', 'PEERS'],
				rows.map(row => [row.id, row.name ?? '', size(row.totalSize), percent(row.verifiedChunks, row.totalChunks), size(row.totalUploadedBytes), row.bytesPerSecond === null ? '-' : speed(row.bytesPerSecond), row.peers === null ? '-' : String(row.peers)])
			);
		});
	},
};

/** `share`: offering the data of LISHs to other peers. */
export const share: Group = {
	name: 'share',
	summary: 'Sharing: pause and resume it, list what is shared',
	commands: [toggle('pause', 'transfer.disableUpload', 'paused', 'Stop offering a LISH to other peers'), toggle('resume', 'transfer.enableUpload', 'resumed', 'Offer a LISH to other peers again'), list],
};
