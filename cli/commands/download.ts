import type { ILISHListResult, ILISHSummary } from '@shared';
import { TOOL_NAME, type Command, type Connection, type Group } from '../command.ts';
import { clean, fields, percent, size, table } from '../output.ts';
import { ADD_OPTIONS, LISH_NOTE, PATH_NOTE, addLISH, findLISH, isComplete, mustSucceed, setsOf, type ListSets } from './lish.ts';

/** One line of `transfer.getActiveTransfers`: what the backend is doing with a LISH right now. */
export interface ActiveTransfer {
	lishID: string;
	type: 'downloading' | 'allocating' | 'uploading' | 'upload-disabled' | 'upload-enabled' | 'download-enabled';
	peers: number;
	bytesPerSecond: number;
}

/** The events the backend reports a download with. */
const DOWNLOAD_EVENTS = ['progress', 'complete', 'error', 'disabled', 'enabled', 'retrying', 'resumed'].map(name => `transfer.download:${name}`);

/** A LISH is told of at most once in this long while it only makes progress. */
const PROGRESS_LINE_INTERVAL_MS = 1_000;

/** Exit code of a run ended with Ctrl+C. */
const INTERRUPTED = 130;

/** A speed as people read it. */
export function speed(bytesPerSecond: number): string {
	return `${size(bytesPerSecond)}/s`;
}

/** What the backend reports about downloads, kept from the moment of subscribing until read. */
interface Reports {
	/** The next report, the reason the connection was lost, or `null` after Ctrl+C. */
	next(): Promise<{ event: string; data: Record<string, unknown> } | Error | null>;
	/** Whether a report about the LISH waits to be read. */
	has(lishID: string): boolean;
	stop(): void;
}

/**
 * Subscribe to the download events. Done before the state is asked for, so that nothing the
 * backend reports in between is lost.
 */
async function listen({ api, client }: Connection): Promise<Reports> {
	const queue: ({ event: string; data: Record<string, unknown> } | Error | null)[] = [];
	let wake: (() => void) | undefined;
	const push = (item: (typeof queue)[number]): void => {
		queue.push(item);
		wake?.();
	};
	const handlers = DOWNLOAD_EVENTS.map(event => [event, (data: unknown) => push({ event, data: (data ?? {}) as Record<string, unknown> })] as const);
	for (const [event, handler] of handlers) api.on(event, handler);
	const interrupted = (): void => push(null);
	process.once('SIGINT', interrupted);
	client.onLost(push);
	await api.subscribe(...DOWNLOAD_EVENTS);
	return {
		next: async () => {
			while (queue.length === 0) await new Promise<void>(resolve => (wake = resolve));
			return queue.shift()!;
		},
		has: lishID => queue.some(item => item !== null && !(item instanceof Error) && item.data['lishID'] === lishID),
		stop: () => {
			for (const [event, handler] of handlers) api.off(event, handler);
			process.off('SIGINT', interrupted);
		},
	};
}

/** How a LISH is called in the lines about its download: by name when it has one, with the start of its ID. */
function labelOf(lish: Pick<ILISHSummary, 'id' | 'name'>): string {
	return clean(lish.name ? `${lish.name} (${lish.id.slice(0, 8)})` : lish.id.slice(0, 8));
}

/** What the help says about leaving a watch. */
const CTRL_C_NOTE = 'Ctrl+C ends the report, not the download: that goes on in the backend.';

/** One line about a report, or nothing for a report that needs no line. */
function lineOf(event: string, data: Record<string, unknown>): string | undefined {
	switch (event.slice(event.indexOf(':') + 1)) {
		case 'progress': {
			// While the files are being made on the disk, the backend reports that under this name.
			if (data['filePath'] === '__allocating__') return `allocating disk space, ${Number(data['fileDownloadedChunks'] ?? 0)}%`;
			const peers = Number(data['peers'] ?? 0);
			return `${percent(Number(data['downloadedChunks'] ?? 0), Number(data['totalChunks'] ?? 0))}, ${speed(Number(data['bytesPerSecond'] ?? 0))}, ${peers} ${peers === 1 ? 'peer' : 'peers'}`;
		}
		case 'complete':
			return 'complete';
		case 'error':
			return `error ${[data['error'], data['errorDetail']].filter(part => typeof part === 'string' && part !== '').join(': ')}`;
		case 'disabled':
			return 'paused';
		case 'retrying':
			return `retrying after ${String(data['errorCode'])} (${String(data['retryCount'])} of ${String(data['maxRetries'])})`;
		case 'resumed':
			return 'downloading again';
		default:
			return undefined;
	}
}

/**
 * Follow downloads until each of them ends: one LISH, or everything that downloads.
 *
 * @param only the ID of the one LISH to follow.
 * @returns 0 when everything followed is complete, 1 when a download stopped short, 130 after Ctrl+C.
 */
async function follow(reports: Reports, list: ILISHListResult, only: string | undefined, json: boolean): Promise<number> {
	const labels = new Map(list.items.map(lish => [lish.id, labelOf(lish)]));
	// The detail of an error is a path or a message the backend took from elsewhere.
	const say = (lishID: string, text: string): void => console.log(`${labels.get(lishID) ?? clean(lishID.slice(0, 8))}: ${clean(text)}`);
	const enabled = new Set(list.downloadEnabled);
	const following = new Set(only !== undefined ? [only] : list.items.filter(lish => !isComplete(lish) && enabled.has(lish.id)).map(lish => lish.id));
	if (only === undefined && following.size === 0) {
		if (!json) console.log('Nothing is downloading.');
		return 0;
	}
	const lastProgress = new Map<string, number>();
	// Those that ended while followed, and whether complete. The backend reports progress at
	// intervals, so one more report can come after the end; it must not bring the download back
	// and hold the run.
	const ended = new Map<string, boolean>();
	while (following.size > 0) {
		const report = await reports.next();
		if (report === null) return INTERRUPTED;
		if (report instanceof Error) throw report;
		const lishID = report.data['lishID'];
		if (typeof lishID !== 'string') continue;
		const kind = report.event.slice(report.event.indexOf(':') + 1);
		if (!following.has(lishID)) {
			// A download that started while everything is followed belongs to everything.
			if (only !== undefined || !(kind === 'enabled' || (kind === 'progress' && !ended.has(lishID)))) continue;
			following.add(lishID);
		}
		const ends = kind === 'complete' || kind === 'error' || kind === 'disabled';
		if (ends) {
			following.delete(lishID);
			ended.set(lishID, kind === 'complete');
		}
		if (json) {
			console.log(JSON.stringify(report));
			continue;
		}
		if (kind === 'progress') {
			const now = Date.now();
			if (now - (lastProgress.get(lishID) ?? -Infinity) < PROGRESS_LINE_INTERVAL_MS) continue;
			lastProgress.set(lishID, now);
		}
		const line = lineOf(report.event, report.data);
		if (line !== undefined) say(lishID, line);
	}
	// A download that was paused, resumed and then finished did not stop short.
	return [...ended.values()].every(complete => complete) ? 0 : 1;
}

const start: Command = {
	name: 'start',
	summary: 'Add a LISH from a LISH file or an address and start downloading it',
	args: ['<lish-file-or-url>'],
	options: [...ADD_OPTIONS, { name: '--watch', summary: 'Stay and report the download until it ends' }],
	notes: ['The data is downloaded to the temporary directory of the backend and moved to its place when complete.', PATH_NOTE, `With --watch: ${CTRL_C_NOTE}`],
	run: async invocation => {
		const watch = invocation.has('--watch');
		const connection = await invocation.connect();
		const reports = watch ? await listen(connection) : undefined;
		try {
			const added = await addLISH(invocation, true, 'download start');
			// With --watch the lines of the download follow, so JSON goes out as lines too.
			if (watch && invocation.json) console.log(JSON.stringify({ event: 'started', data: added }));
			else
				invocation.show(added, added =>
					fields([
						['Download started', added.lishID],
						['Downloading to', added.directory],
						['Then moved into', added.downloadPath],
						['Sharing', added.sharing ? 'on' : 'off'],
					])
				);
			if (!reports) return 0;
			const list = await connection.api.lishs.list();
			const lish = list.items.find(item => item.id === added.lishID);
			// What is already here needs no download: the backend found the data in place.
			if (lish && isComplete(lish) && !reports.has(lish.id)) {
				if (!invocation.json) console.log(`${labelOf(lish)}: complete`);
				return 0;
			}
			return await follow(reports, list, added.lishID, invocation.json);
		} finally {
			reports?.stop();
		}
	},
};

/** `download pause` and `download resume`: the same but for the method and the words. */
function toggle(name: 'pause' | 'resume', method: string, done: string, summary: string): Command {
	return {
		name,
		summary,
		args: ['<lish>'],
		notes: [LISH_NOTE],
		run: async invocation => {
			const { api } = await invocation.connect();
			const { lish } = await findLISH(api, invocation.args[0]!);
			if (isComplete(lish)) throw new Error(`${lish.id} is complete; there is no download to ${name}`);
			const response = await api.call<{ success: boolean }>(method, { lishID: lish.id });
			mustSucceed(response, `${name} the download of ${lish.id}`);
			invocation.show({ ...response, lishID: lish.id }, () => `Download ${done}: ${lish.id}`);
		},
	};
}

/** What a LISH that is not complete is doing about it. */
function downloadState(lish: ILISHSummary, sets: ListSets, transfer: ActiveTransfer | undefined): string {
	const activity = transfer?.type === 'allocating' || transfer?.type === 'downloading' ? transfer.type : sets.downloadEnabled.has(lish.id) ? 'waiting' : 'paused';
	return lish.errorCode ? `error ${lish.errorCode}, ${activity}` : activity;
}

const listDownloads: Command = {
	name: 'list',
	summary: 'List the LISHs that are not complete, with the speed and the peers of those that download',
	notes: ['"waiting" is a download that is on but not running: the LISH is being verified, or no peer has it yet.'],
	run: async invocation => {
		const { api } = await invocation.connect();
		const [list, transfers] = await Promise.all([api.lishs.list(), api.call<ActiveTransfer[]>('transfer.getActiveTransfers')]);
		const running = new Map(transfers.filter(transfer => transfer.type === 'allocating' || transfer.type === 'downloading').map(transfer => [transfer.lishID, transfer]));
		const sets = setsOf(list);
		const rows = list.items
			.filter(lish => !isComplete(lish))
			.map(lish => {
				const transfer = running.get(lish.id);
				return { ...lish, state: downloadState(lish, sets, transfer), bytesPerSecond: transfer?.bytesPerSecond ?? null, peers: transfer?.peers ?? null };
			});
		invocation.show(rows, rows => {
			if (rows.length === 0) return 'No unfinished downloads.';
			return table(
				['ID', 'NAME', 'DONE', 'SIZE', 'STATE', 'SPEED', 'PEERS'],
				rows.map(row => [row.id, row.name ?? '', percent(row.verifiedChunks, row.totalChunks), size(row.totalSize), row.state, row.bytesPerSecond === null ? '-' : speed(row.bytesPerSecond), row.peers === null ? '-' : String(row.peers)])
			);
		});
	},
};

const watch: Command = {
	name: 'watch',
	summary: 'Report downloads until they end: one LISH, or everything that downloads',
	args: ['[lish]'],
	notes: ['Ends with 0 when everything followed is complete, with 1 when a download stopped on an error or was paused.', CTRL_C_NOTE, 'With --json every report of the backend is printed as one line of JSON.', LISH_NOTE],
	run: async invocation => {
		const connection = await invocation.connect();
		const reports = await listen(connection);
		try {
			const typed = invocation.args[0];
			if (typed === undefined) return await follow(reports, await connection.api.lishs.list(), undefined, invocation.json);
			const { lish, list } = await findLISH(connection.api, typed);
			if (isComplete(lish)) {
				console.log(invocation.json ? JSON.stringify({ event: 'transfer.download:complete', data: { lishID: lish.id } }) : `${labelOf(lish)}: complete`);
				return 0;
			}
			if (!list.downloadEnabled.includes(lish.id) && !reports.has(lish.id)) throw new Error(`${lish.id} is paused; resume it with "${TOOL_NAME} download resume ${lish.id}"`);
			return await follow(reports, list, lish.id, invocation.json);
		} finally {
			reports.stop();
		}
	},
};

/** `download`: getting the data of LISHs from the network. */
export const download: Group = {
	name: 'download',
	summary: 'Downloads: start, pause, resume, list and watch them',
	commands: [start, toggle('pause', 'transfer.disableDownload', 'paused', 'Pause the download of a LISH'), toggle('resume', 'transfer.enableDownload', 'resumed', 'Resume the download of a LISH'), listDownloads, watch],
};
