import type { ILISHListResult, ILISHSummary } from '@shared';
import { TOOL_NAME, type Command, type Connection, type Group } from '../command.ts';
import { clean, fields, json, percent, size, table } from '../output.ts';
import { ADD_OPTIONS, LISH_NOTE, PATH_NOTE, addLISH, findLISH, isComplete, mustSucceed, setsOf, type ListSets } from './lish.ts';

/** One line of `transfer.getActiveTransfers`: what the backend is doing with a LISH right now. */
export interface ActiveTransfer {
	lishID: string;
	type: 'downloading' | 'allocating' | 'uploading' | 'upload-disabled' | 'upload-enabled' | 'download-enabled';
	peers: number;
	bytesPerSecond: number;
}

/** The events the backend reports the move of finished data to its place with: done, failed, and going on or over. */
const MOVE_EVENTS = ['lishs:finalize', 'lishs:finalize:error', 'lishs:move:status'];

/** The event that says a LISH was deleted, and with it whatever its download was doing. */
const REMOVE_EVENT = 'lishs:remove';

/** The events the backend reports a download with, to its end and to its place. */
const DOWNLOAD_EVENTS = [...['progress', 'complete', 'error', 'disabled', 'enabled', 'retrying', 'resumed'].map(name => `transfer.download:${name}`), ...MOVE_EVENTS, REMOVE_EVENT];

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
	/** The next report, or the reason the connection was lost. */
	next(): Promise<{ event: string; data: Record<string, unknown> } | Error>;
	/** Whether a report about the LISH waits to be read; with events given, one of those. */
	has(lishID: string, events?: readonly string[]): boolean;
}

/**
 * Subscribe to the download events. Done before the state is asked for, so that nothing the
 * backend reports in between is lost.
 *
 * From here on Ctrl+C ends the run with {@link INTERRUPTED}, whatever the tool waits for: a
 * report, or the backend still adding the LISH.
 */
async function listen({ api, client }: Connection): Promise<Reports> {
	const queue: ({ event: string; data: Record<string, unknown> } | Error)[] = [];
	let wake: (() => void) | undefined;
	const push = (item: (typeof queue)[number]): void => {
		queue.push(item);
		wake?.();
	};
	for (const event of DOWNLOAD_EVENTS) api.on(event, (data: unknown) => push({ event, data: (data ?? {}) as Record<string, unknown> }));
	process.once('SIGINT', () => process.exit(INTERRUPTED));
	client.onLost(push);
	await api.subscribe(...DOWNLOAD_EVENTS);
	return {
		next: async () => {
			while (queue.length === 0) await new Promise<void>(resolve => (wake = resolve));
			return queue.shift()!;
		},
		has: (lishID, events) => queue.some(item => !(item instanceof Error) && item.data['lishID'] === lishID && (events === undefined || events.includes(item.event))),
	};
}

/** How a LISH is called in the lines about its download: by name when it has one, with the start of its ID. */
function labelOf(lish: Pick<ILISHSummary, 'id' | 'name'>): string {
	return clean(lish.name ? `${lish.name} (${lish.id.slice(0, 8)})` : lish.id.slice(0, 8));
}

/** Say that a LISH has all its data, the way a report of the backend about it is said. */
function tellComplete(lish: Pick<ILISHSummary, 'id' | 'name'>, asJSON: boolean): void {
	console.log(asJSON ? json({ event: 'transfer.download:complete', data: { lishID: lish.id } }) : `${labelOf(lish)}: complete`);
}

/**
 * Say the error a complete LISH keeps, such as a move to its place that failed, the way the backend reports a download error.
 *
 * @returns whether there was one; the data is then not known to be in its place.
 */
function tellKeptError(lish: Pick<ILISHSummary, 'id' | 'name' | 'errorCode' | 'errorDetail'>, asJSON: boolean, { client }: Connection): boolean {
	if (!lish.errorCode) return false;
	const data = { lishID: lish.id, error: lish.errorCode, ...(lish.errorDetail ? { errorDetail: lish.errorDetail } : {}) };
	console.log(client.redact(asJSON ? json({ event: 'transfer.download:error', data }) : `${labelOf(lish)}: ${clean(`error ${failureOf(data)}`)}`));
	return true;
}

/** What the help says about leaving a watch. */
const CTRL_C_NOTE = 'Ctrl+C ends the report, not the download: that goes on in the backend.';

/** The code of a failure the backend reports, with its detail when there is one. */
function failureOf(data: Record<string, unknown>): string {
	return [data['error'], data['errorDetail']].filter(part => typeof part === 'string' && part !== '').join(': ');
}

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
			return `error ${failureOf(data)}`;
		case 'disabled':
			return 'paused';
		case 'retrying':
			return `retrying after ${String(data['errorCode'])} (${String(data['retryCount'])} of ${String(data['maxRetries'])})`;
		case 'resumed':
			return 'downloading again';
		case 'finalize':
			return `moved to ${String(data['directory'])}`;
		case 'finalize:error':
			return `not moved to its place: ${failureOf(data)}`;
		case 'remove':
			return 'deleted';
		default:
			return undefined;
	}
}

/**
 * Follow downloads until each of them ends: one LISH, or everything that downloads.
 *
 * A download has ended once its data is where it stays: the backend downloads to its temporary
 * directory and moves the data to its place after it reports the download complete.
 *
 * @param only the ID of the one LISH to follow.
 * @returns 0 when everything followed is complete and in its place, 1 when a download stopped short or its data was not moved.
 */
async function follow({ api, client }: Connection, reports: Reports, list: ILISHListResult, only: string | undefined, asJSON: boolean): Promise<number> {
	const labels = new Map(list.items.map(lish => [lish.id, labelOf(lish)]));
	// The last line told of each LISH, and when its progress was last told. The backend reports
	// progress several times a second, and the same state over and over while a download waits for peers.
	const told = new Map<string, { line: string; progressAt: number }>();
	const tell = (lishID: string, kind: string, line: string | undefined): void => {
		const last = told.get(lishID);
		if (line === undefined || (kind === 'progress' && last && (line === last.line || Date.now() - last.progressAt < PROGRESS_LINE_INTERVAL_MS))) return;
		told.set(lishID, { line, progressAt: kind === 'progress' ? Date.now() : -Infinity });
		// The detail of an error is a path or a message the backend took from elsewhere, an address with the token included.
		console.log(client.redact(`${labels.get(lishID) ?? clean(lishID.slice(0, 8))}: ${clean(line)}`));
	};
	const enabled = new Set(list.downloadEnabled);
	const moving = new Set(list.moving);
	// Complete data the backend is still moving to its place has not ended its download either.
	const following = new Set(only !== undefined ? [only] : list.items.filter(lish => (!isComplete(lish) && enabled.has(lish.id)) || (isComplete(lish) && moving.has(lish.id))).map(lish => lish.id));
	if (only === undefined && following.size === 0) {
		if (!asJSON) console.log('Nothing is downloading.');
		return 0;
	}
	// Those that ended while followed, and whether complete. The backend reports progress at
	// intervals, so one more report can come after the end; it must not bring the download back
	// and hold the run.
	const ended = new Map<string, boolean>();
	// Those whose download is complete and whose data the backend is moving to its place.
	const placing = new Set(list.items.filter(lish => following.has(lish.id) && isComplete(lish) && list.moving.includes(lish.id)).map(lish => lish.id));
	while (following.size > 0) {
		const report = await reports.next();
		if (report instanceof Error) throw report;
		const lishID = report.data['lishID'];
		if (typeof lishID !== 'string') continue;
		const kind = report.event.slice(report.event.indexOf(':') + 1);
		if (!following.has(lishID)) {
			// A download that started while everything is followed belongs to everything.
			if (only !== undefined || !(kind === 'enabled' || (kind === 'progress' && !ended.has(lishID)))) continue;
			following.add(lishID);
		}
		// Of a download that is complete only its move is news, and a move is news of nothing else. A deletion ends either.
		if (report.event !== REMOVE_EVENT && placing.has(lishID) !== MOVE_EVENTS.includes(report.event)) continue;
		if (asJSON) console.log(client.redact(json(report)));
		else tell(lishID, kind, lineOf(report.event, report.data));
		let complete: boolean | undefined;
		if (kind === 'complete' || kind === 'enabled') {
			const now = await api.lishs.list();
			// Enabled with every chunk here: the backend checked data it already had and downloads
			// nothing, so it never reports this download as complete.
			const whole = kind === 'enabled' ? now.items.find(lish => lish.id === lishID && isComplete(lish)) : undefined;
			if (whole) tellComplete(whole, asJSON);
			if (kind === 'complete' || whole) {
				// The backend starts the move before it reads another request. So once it has answered,
				// a move either shows in its list or has reported its end, which then waits to be read.
				if (now.moving.includes(lishID) || reports.has(lishID, MOVE_EVENTS)) placing.add(lishID);
				else complete = true;
			}
		} else if (kind === 'error' || kind === 'disabled' || kind === 'finalize:error' || kind === 'remove') complete = false;
		// A move that is over without a report of its own was not the move of a download: the data was complete before it.
		else if (kind === 'finalize' || (kind === 'move:status' && report.data['moving'] === false)) complete = true;
		if (complete !== undefined) {
			following.delete(lishID);
			placing.delete(lishID);
			ended.set(lishID, complete);
		}
	}
	// A download that was paused, resumed and then finished did not stop short.
	return [...ended.values()].every(complete => complete) ? 0 : 1;
}

const start: Command = {
	name: 'start',
	summary: 'Add a LISH from a LISH file or an address and start downloading it',
	args: ['<lish-file-or-url>'],
	options: [...ADD_OPTIONS, { name: '--watch', summary: 'Stay and report the download until it ends' }],
	notes: ['The data is downloaded to the temporary directory of the backend and moved to its place when complete.', PATH_NOTE, `With --watch the run ends once the data is in its place. ${CTRL_C_NOTE}`],
	run: async invocation => {
		const watch = invocation.has('--watch');
		const connection = await invocation.connect();
		const reports = watch ? await listen(connection) : undefined;
		const added = await addLISH(invocation, true, 'download start');
		// With --watch the lines of the download follow, so JSON goes out as lines too.
		if (watch && invocation.json) console.log(json({ event: 'started', data: added }));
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
			if (tellKeptError(lish, invocation.json, connection)) return 1;
			tellComplete(lish, invocation.json);
			return 0;
		}
		return await follow(connection, reports, list, added.lishID, invocation.json);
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
	summary: 'List the LISHs that are not complete, and what each download is doing',
	// The backend answers with no speed and no peer count for a download; its progress reports carry them.
	notes: ['"waiting" is a download that is on but not running: the LISH is being verified, or no peer has it yet.', `The speed and the peers of a download are in "${TOOL_NAME} download watch".`],
	run: async invocation => {
		const { api } = await invocation.connect();
		const [list, transfers] = await Promise.all([api.lishs.list(), api.call<ActiveTransfer[]>('transfer.getActiveTransfers')]);
		const running = new Map(transfers.filter(transfer => transfer.type === 'allocating' || transfer.type === 'downloading').map(transfer => [transfer.lishID, transfer]));
		const sets = setsOf(list);
		const rows = list.items.filter(lish => !isComplete(lish)).map(lish => ({ ...lish, state: downloadState(lish, sets, running.get(lish.id)) }));
		invocation.show(rows, rows => {
			if (rows.length === 0) return 'No unfinished downloads.';
			return table(
				['ID', 'NAME', 'DONE', 'SIZE', 'STATE'],
				rows.map(row => [row.id, row.name ?? '', percent(row.verifiedChunks, row.totalChunks), size(row.totalSize), row.state])
			);
		});
	},
};

const watch: Command = {
	name: 'watch',
	summary: 'Report downloads until they end: one LISH, or everything that downloads',
	args: ['[lish]'],
	notes: ['Ends with 0 when everything followed is complete and its data is in its place; with 1 when a download stopped on an error, was paused, or its data could not be moved there.', CTRL_C_NOTE, 'With --json every report of the backend is printed as one line of JSON.', LISH_NOTE],
	run: async invocation => {
		const connection = await invocation.connect();
		const reports = await listen(connection);
		const typed = invocation.args[0];
		if (typed === undefined) return await follow(connection, reports, await connection.api.lishs.list(), undefined, invocation.json);
		const { lish, list } = await findLISH(connection.api, typed);
		if (isComplete(lish)) {
			const moved = !list.moving.includes(lish.id);
			if (moved && tellKeptError(lish, invocation.json, connection)) return 1;
			tellComplete(lish, invocation.json);
			if (moved) return 0;
		} else if (!list.downloadEnabled.includes(lish.id) && !reports.has(lish.id)) throw new Error(`${lish.id} is paused; resume it with "${TOOL_NAME} download resume ${lish.id}"`);
		return await follow(connection, reports, list, lish.id, invocation.json);
	},
};

/** `download`: getting the data of LISHs from the network. */
export const download: Group = {
	name: 'download',
	summary: 'Downloads: start, pause, resume, list and watch them',
	commands: [start, toggle('pause', 'transfer.disableDownload', 'paused', 'Pause the download of a LISH'), toggle('resume', 'transfer.enableDownload', 'resumed', 'Resume the download of a LISH'), listDownloads, watch],
};
