import { type DiskFault, type ILISHListResult, type ILISHSummary } from '@shared';
import { TOOL_NAME, type Command, type Connection, type Group } from '../command.ts';
import { clean, fields, json, percent, print, printLine, size, table } from '../output.ts';
import { busyWith, isRunningDownload, isUnproven, stoppedAtUnsafe, runningDownloads, CHECK_DISK, LISH_NOTE, PATH_NOTE, addLISH, addOptions, diskAdvice, findLISH, isComplete, isUnplaced, mustSucceed, resumeAdvice, setsOf, type Added, type ListSets } from './lish.ts';

/** One line of `transfer.getActiveTransfers`: what the backend is doing with a LISH right now. */
export interface ActiveTransfer {
	lishID: string;
	type: 'downloading' | 'allocating' | 'starting' | 'uploading' | 'upload-disabled' | 'upload-enabled' | 'download-enabled';
	peers: number;
	bytesPerSecond: number;
}

/** The events the backend reports the move of finished data to its place with: done, failed, and going on or over. */
const MOVE_EVENTS = ['lishs:finalize', 'lishs:finalize:error', 'lishs:move:status'];

/** The event that says a LISH was deleted, and with it whatever its download was doing. */
const REMOVE_EVENT = 'lishs:remove';

/** The event that says a LISH was added, also in the place of another one with its ID. */
const ADD_EVENT = 'lishs:add';

/** The events the backend reports a download with, to its end and to its place. */
const DOWNLOAD_EVENTS = [...['progress', 'complete', 'error', 'disabled', 'enabled', 'retrying', 'resumed'].map(name => `transfer.download:${name}`), ...MOVE_EVENTS, REMOVE_EVENT];

/** The reports that take back what a run is about to say of a download as complete. That of a move is read as part of the move. */
const FAILURE_EVENTS = ['transfer.download:error', REMOVE_EVENT];

/** The reports that a download failed. That a check of the data did not come to its end is told in the same way also of a LISH that is no download. */
const ERROR_EVENTS = ['transfer.download:error', 'lishs:finalize:error'];

/** A LISH is told of at most once in this long while it only makes progress. */
const PROGRESS_LINE_INTERVAL_MS = 1_000;

/** How often the backend is asked whether a verification is over. */
const VERIFIED_POLL_MS = 250;

/** How many times a resume asks whether the move it began is over before it leaves that to the user. */
const MOVE_POLLS = 8;

/**
 * How often the state of what is followed is asked for. The backend says nothing when it does not
 * start a download, so its reports alone would leave the run waiting without an end.
 */
const STATE_CHECK_MS = 3_000;

/** Exit code of a run ended with Ctrl+C. */
const INTERRUPTED = 130;

/** A speed as people read it. */
export function speed(bytesPerSecond: number): string {
	return `${size(bytesPerSecond)}/s`;
}

/** What the backend reports about downloads, kept from the moment of subscribing until read. */
interface Reports {
	/** The next report, or the reason the connection was lost; nothing when none came for that long. */
	next(waitMs: number): Promise<{ event: string; data: Record<string, unknown> } | Error | undefined>;
	/** Whether a report about the LISH waits to be read; with events given, one of those. */
	has(lishID: string, events?: readonly string[]): boolean;
	/** The LISHs that the waiting reports are about. */
	about(): unknown[];
}

/**
 * Subscribe to the download events. Done before the state is asked for, so that nothing the
 * backend reports in between is lost.
 *
 * From here on Ctrl+C ends the run with {@link INTERRUPTED}, whatever the tool waits for: a
 * report, or the backend still adding the LISH.
 *
 * @param adds whether the run adds LISHs itself: what was reported of one before that is about the one it replaces, and is forgotten.
 */
async function listen({ api, client }: Connection, adds = false): Promise<Reports> {
	const queue: ({ event: string; data: Record<string, unknown> } | Error)[] = [];
	const about = (item: (typeof queue)[number]): unknown => (item instanceof Error ? undefined : item.data['lishID']);
	let wake: (() => void) | undefined;
	const push = (item: (typeof queue)[number]): void => {
		queue.push(item);
		wake?.();
	};
	for (const event of DOWNLOAD_EVENTS) api.on(event, (data: unknown) => push({ event, data: (data ?? {}) as Record<string, unknown> }));
	if (adds)
		api.on(ADD_EVENT, ({ id }: { id: string }) => {
			queue.splice(0, queue.length, ...queue.filter(item => about(item) !== id));
		});
	process.once('SIGINT', () => process.exit(INTERRUPTED));
	client.onLost(push);
	await api.subscribe(...DOWNLOAD_EVENTS, ...(adds ? [ADD_EVENT] : []));
	return {
		next: async waitMs => {
			if (queue.length === 0) {
				await new Promise<void>(resolve => {
					const timer = setTimeout(resolve, waitMs);
					wake = () => {
						clearTimeout(timer);
						resolve();
					};
				});
			}
			return queue.shift();
		},
		has: (lishID, events) => queue.some(item => !(item instanceof Error) && item.data['lishID'] === lishID && (events === undefined || events.includes(item.event))),
		about: () => queue.map(about),
	};
}

/** How a LISH is called in the lines about its download: by name when it has one, with the start of its ID. */
function labelOf(lish: Pick<ILISHSummary, 'id' | 'name'>): string {
	return clean(lish.name ? `${lish.name} (${lish.id.slice(0, 8)})` : lish.id.slice(0, 8));
}

/** Say that a LISH has all its data, the way a report of the backend about it is said. */
function tellComplete(lish: Pick<ILISHSummary, 'id' | 'name'>, asJSON: boolean, { redact }: Connection): void {
	printLine(asJSON ? json({ event: 'transfer.download:complete', data: { lishID: lish.id } }, undefined, redact) : redact(`${labelOf(lish)}: complete`));
}

/**
 * Say the error a complete LISH keeps, such as a move to its place that failed, the way the backend reports a download error.
 *
 * @returns whether there was one; the data is then not known to be in its place.
 */
function tellKeptError(lish: Pick<ILISHSummary, 'id' | 'name' | 'errorCode' | 'errorDetail'>, asJSON: boolean, { redact }: Connection): boolean {
	if (!lish.errorCode) return false;
	const data = { lishID: lish.id, error: lish.errorCode, ...(lish.errorDetail ? { errorDetail: lish.errorDetail } : {}) };
	printLine(asJSON ? json({ event: 'transfer.download:error', data }, undefined, redact) : redact(`${labelOf(lish)}: ${clean(`error ${failureOf(data)}${errorAdvice(lish.id, lish.errorCode)}`)}`));
	return true;
}

/**
 * Where the data of a LISH is: where it was downloaded to and still has to be moved from, or whole in its place.
 * `partial` when the place does not hold all of it, as after the LISH was added again elsewhere; `gone` when the
 * LISH was deleted since it was listed. The files are looked at unless a list just told what the disk has.
 */
async function whereIs({ api }: Pick<Connection, 'api'>, lishID: string, onDisk = true): Promise<'temp' | 'place' | 'partial' | 'gone'> {
	const detail = await api.lishs.get(lishID, onDisk);
	if (!detail) return 'gone';
	if (detail.finalDirectory) return 'temp';
	return isComplete(detail) ? 'place' : 'partial';
}

/** Whether the backend checks the data of a LISH, or is going to. */
function isChecked(lishID: string, sets: ListSets): boolean {
	return sets.verifying === lishID || sets.pendingVerification.has(lishID);
}

/** What the backend has, and which downloads run. */
interface ILISHState {
	readonly running: ReadonlySet<string>;
	readonly items: readonly ILISHSummary[];
	readonly sets: ListSets;
}

/**
 * What the backend has and does, with the disk looked at for those of the given LISHs it does nothing with. Of a
 * download that runs the disk has nothing to tell, and looking would only hold up the reports about it.
 */
async function stateOf(connection: Pick<Connection, 'api'>, lishIDs: readonly string[]): Promise<ILISHState> {
	const state = await stateNow(connection, []);
	const idle = state.items.filter(lish => lishIDs.includes(lish.id) && !goesOn(lish, state)).map(lish => lish.id);
	return idle.length > 0 ? await stateNow(connection, idle) : state;
}

/** What the backend has and does, asked in the order that shows a download which ends meanwhile as running, or with the error it ended with. The disk is looked at for the LISHs in `onDisk` alone: the files of a whole library take long to look at. */
async function stateNow(connection: Pick<Connection, 'api'>, onDisk: readonly string[]): Promise<ILISHState> {
	return stateFrom(await runningDownloads(connection.api), await connection.api.lishs.list(undefined, undefined, onDisk));
}

function stateFrom(running: ReadonlySet<string>, list: ILISHListResult): ILISHState {
	return { running, items: list.items, sets: setsOf(list) };
}

/** Whether the backend still works on the download of a LISH. One started in the console runs without being on. That of complete data has not ended while they are moved to their place or checked, or while a missing empty file is made, and one that is on not before they are moved, nor while the check of the data is owed. A check goes on when the last network is left, and may find that none is needed. */
function goesOn(lish: ILISHSummary, state: ILISHState): boolean {
	return isComplete(lish, state.sets) ? isWorkedOn(lish.id, state) || ((isUnplaced(lish, state.sets) || isUnproven(lish)) && state.sets.downloadEnabled.has(lish.id)) : state.sets.downloadEnabled.has(lish.id) || state.running.has(lish.id) || (state.sets.waitingForNetwork.has(lish.id) && isChecked(lish.id, state.sets));
}

/** Whether the download of a LISH is on, also when it cannot run now. */
function isTurnedOn(lishID: string, { running, sets }: ILISHState): boolean {
	return running.has(lishID) || sets.downloadEnabled.has(lishID) || sets.waitingForNetwork.has(lishID);
}

/** Whether the backend moves, checks or writes the data of a LISH for its download, unlike for one that only waits. A check goes on without a network too. */
function isWorkedOn(lishID: string, { running, sets }: ILISHState): boolean {
	return sets.moving.has(lishID) || running.has(lishID) || ((sets.downloadEnabled.has(lishID) || sets.waitingForNetwork.has(lishID)) && isChecked(lishID, sets));
}

/** Whether the backend has nothing left to do with a LISH: whole, checked, and its data where it stays. The state is one the disk was looked at for. A report that waits to be read may say otherwise. */
async function isSettled(connection: Connection, reports: Reports, lishID: string, { running, items, sets }: ILISHState): Promise<boolean> {
	if (!items.some(lish => lish.id === lishID && isComplete(lish, sets)) || sets.moving.has(lishID) || isChecked(lishID, sets) || running.has(lishID)) return false;
	return (await whereIs(connection, lishID, false)) === 'place' && !reports.has(lishID);
}

/** Why no download can run for want of a network, or nothing once the node is in one. A network that is enabled is not joined before the node runs. */
async function withoutNetwork(api: Connection['api']): Promise<string | undefined> {
	const networks = await api.lishnets.infoAll();
	if (networks.some(network => network.joined)) return undefined;
	return networks.some(network => network.enabled) ? `the node has not joined the one that is enabled; see "${TOOL_NAME} network list"` : `no network is joined; join one with "${TOOL_NAME} network enable" or "${TOOL_NAME} network import"`;
}

/** What a download waits for that goes on only in networks of which none is joined, whatever others are. */
const OWN_NETWORK = `the network it was started in is not joined; see "${TOOL_NAME} network list"`;

/** What to do about files that are not as listed. A download that is on may write over them although nobody resumes it. */
function faultAdvice(lishID: string, fault: DiskFault, state: ILISHState): string {
	const advice = diskAdvice(lishID, fault);
	if (fault === 'missing' || !isTurnedOn(lishID, state)) return advice;
	const risk = state.running.has(lishID) ? 'runs and may write over it at any time' : `is on and may write over it once ${state.sets.waitingForNetwork.has(lishID) ? 'its network is joined' : 'it goes on'}`;
	return `${advice}. The download ${risk}; "${TOOL_NAME} download pause ${lishID}" stops that`;
}

/** What is wrong with a LISH on the disk, for the user to act on. What a download that waits for a network lacks comes once the network is joined. */
function faultOf({ id, diskFault }: ILISHSummary, { sets }: ILISHState): DiskFault | undefined {
	return diskFault === 'missing' && sets.waitingForNetwork.has(id) ? undefined : diskFault;
}

/** Why the backend does not download a LISH that is not complete. */
async function whyIdle({ api }: Connection, lish: ILISHSummary, state: ILISHState): Promise<string> {
	if (lish.errorCode) return `error ${failureOf({ error: lish.errorCode, errorDetail: lish.errorDetail })}${errorAdvice(lish.id, lish.errorCode)}`;
	const fault = faultOf(lish, state);
	if (fault) return `incomplete: ${faultAdvice(lish.id, fault, state)}`;
	const strands = (await withoutNetwork(api)) ?? (state.sets.waitingForNetwork.has(lish.id) ? OWN_NETWORK : undefined);
	return strands ? `not downloading: ${strands}` : `not downloading; ${resumeAdvice(lish)}`;
}

/** What the help says about leaving a watch. */
const CTRL_C_NOTE = 'Ctrl+C ends the report, not the download: that goes on in the backend.';

/** The code of a failure the backend reports, with its detail when there is one. */
function failureOf(data: Record<string, unknown>): string {
	return [data['error'], data['errorDetail']].filter(part => typeof part === 'string' && part !== '').join(': ');
}

/** What to do about an error a download ended with: something is in the place of its whole data, or the check of them did not come to its end. */
function errorAdvice(lishID: string, errorCode: unknown): string {
	if (errorCode === 'LISH_ALREADY_EXISTS') return `; move away what is in its place, then run "${TOOL_NAME} download resume ${lishID}"`;
	return errorCode === 'LISH_VERIFY_STOPPED' || errorCode === 'LISH_VERIFY_FAILED' ? `; "${TOOL_NAME} lish verify ${lishID}" has the data checked again` : '';
}

/** How the line of a download that no peer sends data for ends. */
const WAITS_FOR_PEERS = 'waiting for peers';

/** One line about a report, or nothing for a report that needs no line. */
function lineOf(event: string, data: Record<string, unknown>): string | undefined {
	switch (event.slice(event.indexOf(':') + 1)) {
		case 'progress': {
			// While the files are being made on the disk, the backend reports that under this name.
			if (data['filePath'] === '__allocating__') return `allocating disk space, ${Number(data['fileDownloadedChunks'] ?? 0)}%`;
			// So it is told of a check after a file was gone; its numbers are those of the file being read.
			if (data['filePath'] === '__verifying__') return 'verifying the data on the disk';
			const peers = Number(data['peers'] ?? 0);
			const downloaded = Number(data['downloadedChunks'] ?? 0);
			const total = Number(data['totalChunks'] ?? 0);
			// Before the manifest came there is nothing to count.
			if (total === 0) return peers === 0 ? WAITS_FOR_PEERS : 'waiting for the list of its files';
			if (peers === 0 && downloaded < total) return `${percent(downloaded, total)}, ${WAITS_FOR_PEERS}`;
			return `${percent(downloaded, total)}, ${speed(Number(data['bytesPerSecond'] ?? 0))}, ${peers} ${peers === 1 ? 'peer' : 'peers'}`;
		}
		case 'complete':
			return 'complete';
		case 'error':
			return `error ${failureOf(data)}${errorAdvice(String(data['lishID']), data['error'])}`;
		case 'disabled':
			return data['waitsForNetwork'] === true ? 'waiting for a network' : 'paused';
		case 'retrying':
			return `retrying after ${String(data['errorCode'])} (${String(data['retryCount'])} of ${String(data['maxRetries'])})`;
		case 'resumed':
			return 'downloading again';
		case 'finalize':
			return `moved to ${String(data['directory'])}`;
		case 'finalize:error':
			return `not moved to its place: ${failureOf(data)}${errorAdvice(String(data['lishID']), data['error'])}`;
		case 'remove':
			return 'deleted';
		default:
			return undefined;
	}
}

/**
 * Follow downloads until each of them ends: those given, or everything that downloads.
 *
 * A download has ended once its data is where it stays: the backend downloads to its temporary
 * directory and moves the data to its place after it reports the download complete.
 *
 * @param only the IDs of the LISHs to follow.
 * @returns 0 when everything followed is complete and in its place, 1 when a download stopped short or its data was not moved.
 */
async function follow(connection: Connection, reports: Reports, state: ILISHState, only: readonly string[] | undefined, asJSON: boolean): Promise<number> {
	const { redact } = connection;
	const labels = new Map(state.items.map(lish => [lish.id, labelOf(lish)]));
	// The last line told of each LISH, and when its progress was last told. The backend reports
	// progress several times a second, and the same state over and over while a download waits for peers.
	const told = new Map<string, { line: string; progressAt: number }>();
	// No other progress follows while a download waits for peers, so that line is never held back.
	const tell = (lishID: string, kind: string, line: string | undefined): void => {
		const last = told.get(lishID);
		if (line === undefined || (kind === 'progress' && last && (line === last.line || (performance.now() - last.progressAt < PROGRESS_LINE_INTERVAL_MS && !line.endsWith(WAITS_FOR_PEERS))))) return;
		told.set(lishID, { line, progressAt: kind === 'progress' ? performance.now() : -Infinity });
		// The detail of an error is a path or a message the backend took from elsewhere, an address with the token included.
		printLine(redact(`${labels.get(lishID) ?? clean(lishID.slice(0, 8))}: ${clean(line)}`));
	};
	const following = new Set<string>();
	/** Those whose progress was reported since they were turned on. */
	const heard = new Set<string>();
	/** Those whose download is complete and whose data the backend is moving to its place. */
	const placing = new Set<string>();
	// Those that ended while followed, and whether complete. The backend reports progress at
	// intervals, so one more report can come after the end; it must not bring the download back
	// and hold the run.
	const ended = new Map<string, boolean>();
	const take = (lishID: string, now: ILISHState, lish: ILISHSummary | undefined): void => {
		following.add(lishID);
		if (!lish) return;
		labels.set(lishID, labelOf(lish));
		if (isComplete(lish) && now.sets.moving.has(lishID)) placing.add(lishID);
	};
	/** Take in everything the backend works on. One that ended complete can be worked on again, as when it is checked once more; one that stopped short is told of already. */
	const takeAll = (now: ILISHState): void => {
		const listed = new Set(now.items.map(lish => lish.id));
		// It ran when the tool asked for the downloads, and was gone when it asked for the list.
		for (const lishID of now.running) if (!listed.has(lishID) && !ended.has(lishID)) stop(lishID, 'deleted');
		for (const lish of now.items) if (ended.has(lish.id) ? ended.get(lish.id) && isWorkedOn(lish.id, now) : goesOn(lish, now)) take(lish.id, now, lish);
	};
	const end = (lishID: string, complete: boolean): void => {
		following.delete(lishID);
		placing.delete(lishID);
		ended.set(lishID, complete);
	};
	/** End a download that stopped short without a report of the backend. */
	const stop = (lishID: string, reason: string): void => {
		if (asJSON) printLine(json({ event: 'stopped', data: { lishID, reason } }, undefined, redact));
		else tell(lishID, 'stopped', reason);
		end(lishID, false);
	};
	/** Whether a report waits to be read that can still change the outcome. */
	const newsWait = (): boolean => reports.about().some(lishID => typeof lishID === 'string' && ended.get(lishID) !== false);
	if (only) {
		const byID = new Map(state.items.map(lish => [lish.id, lish]));
		for (const lishID of only) take(lishID, state, byID.get(lishID));
	} else takeAll(state);
	/** Those the last check found idle. Twice in a row means that no report about them is going to come. */
	let idle = new Set<string>();
	const checkState = async (): Promise<void> => {
		// Only of those idle for the second time does it matter what the disk has.
		const { running, items, sets } = await stateNow(connection, [...idle]);
		const byID = new Map(items.map(lish => [lish.id, lish]));
		const idleBefore = idle;
		idle = new Set();
		for (const lishID of [...following]) {
			// A report that waits to be read says it better.
			if (reports.has(lishID) || running.has(lishID) || sets.moving.has(lishID) || isChecked(lishID, sets)) continue;
			if (!idleBefore.has(lishID)) {
				idle.add(lishID);
				continue;
			}
			const lish = byID.get(lishID);
			const where = lish && isComplete(lish, sets) ? await whereIs(connection, lishID, false) : undefined;
			// One that came while the tool asked.
			if (reports.has(lishID)) continue;
			if (lish && where === 'place') {
				if (tellKeptError(lish, asJSON, connection)) end(lishID, false);
				else {
					tellComplete(lish, asJSON, connection);
					end(lishID, true);
				}
				continue;
			}
			if (lish && where === 'temp' && tellKeptError(lish, asJSON, connection)) {
				end(lishID, false);
				continue;
			}
			stop(lishID, !lish || where === 'gone' ? 'deleted' : where === 'temp' ? 'complete, but still in the temporary directory' : await whyIdle(connection, lish, { running, items, sets }));
		}
	};
	/** Say that a download waits for peers when nothing was reported of it: the backend said so before this run and does not repeat it. */
	const tellWaiting = async (): Promise<void> => {
		const silent = [...following].filter(lishID => !heard.has(lishID));
		if (silent.length === 0) return;
		const transfers = await connection.api.call<ActiveTransfer[]>('transfer.getActiveTransfers');
		const waiting = silent.filter(lishID => transfers.some(transfer => transfer.lishID === lishID && transfer.type === 'downloading' && transfer.peers === 0));
		if (waiting.length === 0) return;
		const { items } = await connection.api.lishs.list();
		for (const lish of items) {
			if (!waiting.includes(lish.id) || isComplete(lish) || reports.has(lish.id)) continue;
			heard.add(lish.id);
			const report = { event: 'transfer.download:progress', data: { lishID: lish.id, downloadedChunks: lish.verifiedChunks, totalChunks: lish.totalChunks, peers: 0, bytesPerSecond: 0 } };
			if (asJSON) printLine(json(report, undefined, redact));
			else tell(lish.id, 'progress', lineOf(report.event, report.data));
		}
	};
	let checkedAt = performance.now();
	for (;;) {
		if (following.size === 0) {
			if (only) break;
			// Something may have begun without a word, such as the check of data that are here already. A
			// download that begins shows in the state or has a report on the way before the answer about it.
			if (!newsWait()) takeAll(await stateNow(connection, []));
			if (following.size === 0 && !newsWait()) break;
		}
		if (performance.now() - checkedAt >= STATE_CHECK_MS) {
			await checkState();
			await tellWaiting();
			checkedAt = performance.now();
			continue;
		}
		const report = await reports.next(STATE_CHECK_MS);
		if (report === undefined) {
			// The timer may end a moment before the clock says so.
			checkedAt = -Infinity;
			continue;
		}
		if (report instanceof Error) throw report;
		const lishID = report.data['lishID'];
		if (typeof lishID !== 'string') continue;
		const kind = report.event.slice(report.event.indexOf(':') + 1);
		if (!following.has(lishID)) {
			// A download that started while everything is followed belongs to everything.
			if (only !== undefined) continue;
			if (ERROR_EVENTS.includes(report.event)) {
				// So does one that failed before the run knew of it. Said once.
				if (ended.get(lishID) === false) continue;
				// The state may be another one by now, so the backend says when the check was that of a LISH that is no download.
				if (report.data['downloadWasOff'] === true) continue;
				if (asJSON) printLine(json(report, undefined, redact));
				else tell(lishID, kind, lineOf(report.event, report.data));
				end(lishID, false);
				continue;
			}
			if (!(kind === 'enabled' || (kind === 'progress' && !ended.has(lishID)))) continue;
			// Both are also said of a download that is paused, and of data that has long been here.
			const now = await stateOf(connection, [lishID]);
			const lish = now.items.find(item => item.id === lishID);
			if (!lish || !goesOn(lish, now)) continue;
			take(lishID, now, lish);
		}
		// Of a download that is complete only its move is news, and a move is news of nothing else. A deletion ends either.
		if (report.event !== REMOVE_EVENT && placing.has(lishID) !== MOVE_EVENTS.includes(report.event)) continue;
		// The files being made or checked on the disk are reported under names of that form, and say nothing of the download after it.
		if (kind === 'progress' && !String(report.data['filePath'] ?? '').startsWith('__')) heard.add(lishID);
		else if (kind === 'enabled' || kind === 'resumed') heard.delete(lishID);
		if (asJSON) printLine(json(report, undefined, redact));
		else tell(lishID, kind, lineOf(report.event, report.data));
		let complete: boolean | undefined;
		if (kind === 'complete' || kind === 'enabled') {
			const { running, items, sets } = await stateNow(connection, []);
			const lish = items.find(item => item.id === lishID);
			if (!lish) {
				// Complete, and deleted right after. Its report may still be on the way, or have come before the run subscribed.
				if (reports.has(lishID, [REMOVE_EVENT])) continue;
				stop(lishID, 'deleted');
				continue;
			}
			// Enabled with every chunk here: the backend checked data it already had and downloads
			// nothing, so it never reports this download as complete.
			const whole = kind === 'enabled' && isComplete(lish, sets) ? lish : undefined;
			// Not over yet, or over with an error: the report of its end follows, or the check of the state tells.
			if (whole && (running.has(lishID) || isChecked(lishID, sets) || whole.errorCode)) continue;
			// Whole but in the temporary directory, it is about to be moved, or stays there: the check of the state tells. So it does of one deleted since.
			const settled = whole && !sets.moving.has(lishID) && !reports.has(lishID, MOVE_EVENTS) ? await whereIs(connection, lishID) : undefined;
			if (settled && settled !== 'place') continue;
			if (whole && reports.has(lishID, [...FAILURE_EVENTS, 'transfer.download:disabled'])) continue;
			if (whole) tellComplete(whole, asJSON, connection);
			// The data arrived, but a check of them that was stopped or failed says nothing of them.
			else if (kind === 'complete' && isUnproven(lish) && tellKeptError(lish, asJSON, connection)) {
				end(lishID, false);
				continue;
			}
			if (kind === 'complete' || whole) {
				// The backend starts the move before it reads another request. So once it has answered,
				// a move either shows in its list or has reported its end, which then waits to be read.
				if (sets.moving.has(lishID) || reports.has(lishID, MOVE_EVENTS)) placing.add(lishID);
				else {
					// A move that has to wait shows in neither, only the data are not in their place yet.
					const where = settled ?? (await whereIs(connection, lishID));
					if (where === 'temp' || reports.has(lishID, MOVE_EVENTS)) placing.add(lishID);
					// A check that goes on may still find something wrong. The check of the state tells.
					else if (where === 'place' && !isChecked(lishID, sets)) complete = true;
				}
			}
		} else if (kind === 'disabled' && report.data['waitsForNetwork'] === true) {
			// The check of its data goes on without a network, and may find them whole. The check of the state tells.
			const { items, sets } = await stateNow(connection, []);
			if (isChecked(lishID, sets) || items.some(lish => lish.id === lishID && isComplete(lish, sets))) continue;
			complete = false;
		} else if (kind === 'error' || kind === 'disabled' || kind === 'finalize:error' || kind === 'remove') complete = false;
		// A move that is over without a report of its own was not the move of a download: the data was complete before it.
		else if (kind === 'finalize') complete = true;
		else if (kind === 'move:status' && report.data['moving'] === false) {
			if ((await whereIs(connection, lishID)) === 'place') complete = true;
			// Another import replaced the LISH before the move: what it downloads is followed instead, and the check of the state tells when that is nothing.
			else placing.delete(lishID);
		}
		// Being moved does not make the data right whose check was stopped or failed, before the move or during it.
		if (complete === true && placing.has(lishID)) {
			const { items, sets } = await stateNow(connection, []);
			const lish = items.find(item => item.id === lishID);
			// A check that goes on past the move may still find something lost, and one that is over may have. The check of the state tells.
			if (isChecked(lishID, sets) || (lish && !isComplete(lish))) {
				placing.delete(lishID);
				continue;
			}
			if (lish && isUnproven(lish) && tellKeptError(lish, asJSON, connection)) complete = false;
		}
		// A failure that came while the tool asked is read next, and has the last word.
		if (complete === true && reports.has(lishID, FAILURE_EVENTS)) {
			placing.delete(lishID);
			continue;
		}
		// Data that were complete before the run and only moved at a request: nothing else has told of them.
		if (complete === true && kind === 'move:status' && !only && !told.has(lishID) && !asJSON) tell(lishID, 'complete', lineOf('transfer.download:complete', {}));
		if (complete !== undefined) end(lishID, complete);
	}
	if (ended.size === 0 && !asJSON) print('Nothing is downloading.');
	// A download that was paused, resumed and then finished did not stop short.
	return [...ended.values()].every(complete => complete) ? 0 : 1;
}

/** Whether the data of the LISH just added stay where they are downloaded, with no move to come. */
async function staysThere({ api }: Connection, added: Added, state: Promise<ILISHState> | undefined): Promise<boolean> {
	if (added.lishIDs.length > 1) return false;
	const { finalDirectory } = (await (state ?? api.lishs.list())).items.find(lish => lish.id === added.lishID) ?? {};
	// One that is not there may also mean that the data were moved by now.
	return (finalDirectory ?? (await api.lishs.get(added.lishID))?.directory) === added.directory;
}

const start: Command = {
	name: 'start',
	summary: 'Add a LISH from a LISH file or an address and start downloading it',
	args: ['<lish-file-or-url>'],
	options: [...addOptions('Where the directory of the LISH is to be created'), { name: '--watch', summary: 'Stay and report the download until it ends' }],
	notes: ['The data is downloaded to the temporary directory of the backend and moved to its place when complete.', PATH_NOTE, `With --watch the run ends once the data is in its place. ${CTRL_C_NOTE}`],
	run: async invocation => {
		const watch = invocation.has('--watch');
		const connection = await invocation.connect();
		const reports = watch ? await listen(connection, true) : undefined;
		const added = await addLISH(invocation, true, 'download start');
		// With --watch the lines of the download follow, so JSON goes out as lines too.
		if (watch && invocation.json) printLine(json({ event: 'started', data: added }, undefined, connection.redact));
		const asked = reports && stateOf(connection, added.lishIDs);
		if (!watch || !invocation.json) {
			// The LISH is added whatever comes of the question.
			const stays = !invocation.json && (await staysThere(connection, added, asked).catch(() => false));
			invocation.show(added, added =>
				fields([
					['Download started', added.lishIDs],
					['Downloading to', added.lishIDs.length > 1 ? undefined : added.directory],
					['Then moved into', stays ? undefined : added.downloadPath],
					['Sharing', added.sharing ? 'on' : 'off'],
				])
			);
		}
		if (!reports || !asked) {
			const strands = await withoutNetwork(connection.api);
			if (strands) console.error(`The download waits for a network: ${strands}.`);
			return 0;
		}
		const state = await asked;
		const lish = added.lishIDs.length > 1 ? undefined : state.items.find(item => item.id === added.lishID);
		// Whole by now, as one of empty files or folders alone: no report of it is going to come.
		if (lish && (await isSettled(connection, reports, lish.id, state))) {
			if (tellKeptError(lish, invocation.json, connection)) return 1;
			tellComplete(lish, invocation.json, connection);
			return 0;
		}
		return await follow(connection, reports, state, added.lishIDs, invocation.json);
	},
};

/**
 * Wait until the backend has verified the data of a LISH and started what it does with them.
 *
 * @returns whether there was anything to wait for.
 */
async function verified({ api, redact }: Connection, lishID: string): Promise<boolean> {
	for (let told = false; ; await Bun.sleep(VERIFIED_POLL_MS)) {
		const checked = isChecked(lishID, setsOf(await api.lishs.list()));
		// Asked second: the start follows the end of the verification at once.
		if (!checked && !(await api.call<ActiveTransfer[]>('transfer.getActiveTransfers')).some(transfer => transfer.lishID === lishID && transfer.type === 'starting')) return told;
		if (!told) console.error(redact(`Verifying the data first: ${clean(lishID)}`));
		told = true;
	}
}

/**
 * Wait for the end of a move of the data of a LISH, though not for long.
 *
 * @param before the list from before the request that the move may have refused.
 */
async function moveOf({ api }: Connection, lishID: string, before: ILISHListResult): Promise<'none' | 'over' | 'goes on'> {
	for (let asked = 0, seen = setsOf(before).moving.has(lishID); ; asked++, seen = true) {
		if (!setsOf(await api.lishs.list()).moving.has(lishID)) return seen ? 'over' : 'none';
		if (asked === MOVE_POLLS) return 'goes on';
		await Bun.sleep(VERIFIED_POLL_MS);
	}
}

/** `download pause` and `download resume`: the same but for the method and the words. */
function toggle(name: 'pause' | 'resume', method: string, done: string, summary: string): Command {
	return {
		name,
		summary,
		args: ['<lish>'],
		...(name === 'resume' ? { options: [{ name: '--overwrite', summary: 'Resume even if a file on the disk is not as listed or cannot be looked at, which may write over it; the data are verified first' }] } : {}),
		notes: [LISH_NOTE],
		run: async invocation => {
			const connection = await invocation.connect();
			const { api, client } = connection;
			const before = name === 'pause' ? await runningDownloads(api) : new Set<string>();
			let { lish, list } = await findLISH(api, invocation.args[0]!, { checkDisk: name === 'resume' });
			// The download of whole data stays on: it begins anew when they are deleted.
			const hasNothingToPause = (): boolean => isComplete(lish) && !isUnproven(lish) && !isTurnedOn(lish.id, stateFrom(before, list));
			// The disk is looked at only when it decides: that takes long for many files, and a verification of them longer still.
			if (name === 'pause' && hasNothingToPause()) ({ lish, list } = await findLISH(api, lish.id, { checkDisk: true }));
			// Whole data whose check goes on may turn out to lack something, which the backend then downloads.
			if (name === 'pause' && hasNothingToPause()) throw new Error(`${lish.id} is complete; there is no download to pause`);
			const overwrite = name === 'resume' && invocation.has('--overwrite');
			if (name === 'resume' && lish.diskFault && lish.diskFault !== 'missing' && !overwrite) {
				throw new Error(`Nothing was resumed: ${faultAdvice(lish.id, lish.diskFault, stateFrom(await runningDownloads(api), list))}`);
			}
			// Whole data that still wait in the temporary directory are moved to their place by a resume.
			const inTemp = name === 'resume' && (await whereIs({ api }, lish.id)) === 'temp';
			const ask = (how: { verify?: true; unlessPaused?: true }): Promise<{ success: boolean; waitsForNetwork?: true; paused?: true }> => api.call(method, { lishID: lish.id, ...how });
			const verifies = overwrite || (name === 'resume' && stoppedAtUnsafe(lish));
			const how = verifies ? { verify: true as const } : {};
			let response = await ask(how);
			if (name === 'resume') {
				// A move refuses a download that is off and leaves it so, which is no pause given meanwhile: once it is over, the same is asked for again.
				const move = response?.success === true || response?.paused ? 'none' : await moveOf(connection, lish.id, list);
				if (move === 'over') response = await ask(how);
				if (response?.paused) throw new Error(`The download of ${lish.id} was paused before it went on`);
				const offline = await withoutNetwork(api);
				// Only the end of the verification tells whether anything has to be downloaded, which nothing does without a network.
				let strands = offline !== undefined || response?.waitsForNetwork === true;
				// One refused because of the verification of another resume is asked for again.
				const askAgain = async (): ReturnType<typeof ask> => {
					const again = await ask({ unlessPaused: true });
					if (again?.paused) throw new Error(`The download of ${lish.id} was paused while its data were verified`);
					return again;
				};
				// Without a network a refusal looks the same whether it came from that or from a verification that is over by now.
				if (strands && move !== 'goes on' && ((await verified(connection, lish.id)) || verifies || isUnproven(lish) || response?.success !== true)) {
					response = await askAgain();
					strands = offline !== undefined || response?.waitsForNetwork === true;
				}
				const running = (await runningDownloads(api)).has(lish.id);
				let now = await api.lishs.list(undefined, undefined, [lish.id]);
				const isWhole = (): boolean => now.items.some(item => item.id === lish.id && isComplete(item) && !item.diskFault);
				// Also data that only the verification found whole.
				const waits = inTemp && (isComplete(lish) || (isWhole() && !setsOf(list).moving.has(lish.id)));
				// A move is refused within moments when its place is taken, and only its end tells so.
				for (let asked = move === 'goes on' ? MOVE_POLLS : 0; waits && asked < MOVE_POLLS && setsOf(now).moving.has(lish.id); asked++) {
					await Bun.sleep(VERIFIED_POLL_MS);
					now = await api.lishs.list(undefined, undefined, [lish.id]);
				}
				if (!now.items.some(item => item.id === lish.id)) throw new Error(`${lish.id} was deleted before its download went on`);
				const sets = setsOf(now);
				if (waits && sets.moving.has(lish.id)) return invocation.show({ success: true, lishID: lish.id }, () => `The data are being moved to their place; "${TOOL_NAME} download watch ${lish.id}" shows how it ends`);
				const whole = isWhole();
				// The backend refuses while it verifies the data, or checks first what it kept, and downloads by itself afterwards when the download is on.
				if (isChecked(lish.id, sets) && sets.downloadEnabled.has(lish.id)) {
					return invocation.show({ success: true, lishID: lish.id }, () => `The download is on and goes on once the data are verified: ${lish.id}`);
				}
				const { errorCode, errorDetail } = now.items.find(item => item.id === lish.id) ?? {};
				const reason = errorCode ? `: ${client.redact(clean(`error ${failureOf({ error: errorCode, errorDetail })}${errorAdvice(lish.id, errorCode)}`))}` : '';
				if (response?.success !== true) {
					const busy = busyWith(lish.id, sets);
					if (busy) throw new Error(busy);
				}
				// It clears an old error when it starts, so one that is there comes from this start.
				if (reason && !running) throw new Error(`The backend did not resume the download of ${lish.id}${reason}`);
				// Until the data are verified, nobody knows whether they are whole. A pause may have come meanwhile, which whole data do not show.
				const unproven = isChecked(lish.id, sets);
				// A resume refused during a verification or a move that is over by now is asked for again too. Whole data need no network.
				const refused = response?.success !== true;
				if ((!strands || (waits && whole)) && !sets.moving.has(lish.id) && (refused || (!running && !sets.downloadEnabled.has(lish.id) && (verifies || unproven || isUnproven(lish) || isChecked(lish.id, setsOf(list)))))) {
					const again = await askAgain();
					// Of whole data that were taken over already, the second answer has nothing to add.
					if (!whole || unproven || refused) response = again;
				}
				if (waits && whole && !running && !sets.moving.has(lish.id) && !isChecked(lish.id, sets) && (await whereIs({ api }, lish.id)) === 'temp') throw new Error(`${lish.id} is complete, but still in the temporary directory: the backend did not move it${reason}`);
				if ((response?.success !== true || (verifies && !running && !whole)) && strands) throw new Error(`The download of ${lish.id} waits for a network: ${offline ?? OWN_NETWORK}`);
				// Only the backend sees whether the files of a complete LISH are still there; it downloads what is gone.
				if (!waits && !running && !unproven && response?.success === true && now.items.some(item => item.id === lish.id && isComplete(item) && !item.errorCode) && isComplete(lish)) return invocation.show({ ...response, lishID: lish.id }, () => `Nothing to download, the LISH is complete: ${lish.id}`);
			}
			mustSucceed(response, `${name} the download of ${lish.id}`);
			const goesOn = name === 'pause' && setsOf(list).moving.has(lish.id) ? '; the move of its data goes on' : '';
			invocation.show({ ...response, lishID: lish.id }, () => `Download ${done}: ${lish.id}${goesOn}`);
		},
	};
}

/** What the backend is doing about the download of a LISH, or about its data once they are all here or while it does not download them. */
function downloadState(lish: ILISHSummary, sets: ListSets, transfer: ActiveTransfer | undefined): string {
	const downloads = !isComplete(lish, sets) && (transfer !== undefined || sets.downloadEnabled.has(lish.id));
	const finishing = downloads ? undefined : sets.moving.has(lish.id) ? 'moving' : sets.verifying === lish.id ? 'verifying' : isChecked(lish.id, sets) ? 'waiting to verify' : undefined;
	const activity = finishing ?? (transfer ? transfer.type : isUnplaced(lish, sets) ? 'waiting to move' : lish.diskFault && !isChecked(lish.id, sets) ? 'incomplete' : sets.downloadEnabled.has(lish.id) ? 'waiting' : 'paused');
	return lish.errorCode ? `error ${lish.errorCode}, ${activity}` : activity;
}

const listDownloads: Command = {
	name: 'list',
	summary: 'List the downloads that have not ended, and what each is doing',
	options: [CHECK_DISK],
	// The backend answers with the speed 0 for every download; its progress reports carry the real one.
	notes: ['"downloading" is a download that runs, also while no peer has the data. "starting" is one whose data on the disk the backend looks at first. "waiting" is one that is on but does not run yet, as while the LISH is verified, or after a check of its data that did not come to its end, which shows an error. "paused" is one that is off, or waits for a network to be joined. "verifying", "waiting to verify" and "moving" tell what happens to the data of a LISH that is not downloading, also of one that was only added.', `"waiting to move" is one whose data are all here, but still in the temporary directory. When it also shows an error, the move failed; "${TOOL_NAME} download resume" tries it again.`, `"incomplete", told only with --check-disk, is one with a file or a folder on the disk that is not as listed or cannot be looked at, or one whose data were all here and now lack a file or a folder; "${TOOL_NAME} download watch" with its ID tells what it is and what to do.`, `The speed and the peers of a download are in "${TOOL_NAME} download watch".`],
	run: async invocation => {
		const { api } = await invocation.connect();
		const transfers = await api.call<ActiveTransfer[]>('transfer.getActiveTransfers');
		const list = await api.lishs.list(undefined, undefined, invocation.has('--check-disk') || undefined);
		const running = new Map(transfers.filter(isRunningDownload).map(transfer => [transfer.lishID, transfer]));
		const sets = setsOf(list);
		const state = { running: new Set(running.keys()), items: list.items, sets };
		const rows = list.items.filter(lish => !isComplete(lish, sets) || isUnplaced(lish, sets) || isUnproven(lish) || goesOn(lish, state)).map(lish => ({ ...lish, state: downloadState(lish, sets, running.get(lish.id)) }));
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
	notes: ['Ends with 0 when everything followed is complete and its data is in its place; with 1 when a download stopped on an error, was paused or deleted, its data could not be moved there, or the backend does not download it, as when no network is joined. While the data of the LISH are verified, it waits for the result, also when the download is off.', 'Without a LISH it follows every download that is on, also one whose data could not be moved, but not one that waits for a network. When there is none, it says so and ends with 0.', CTRL_C_NOTE, 'With --json every report of the backend is printed as one line of JSON; the reason of a download that stopped without a report has the event "stopped".', LISH_NOTE],
	run: async invocation => {
		const connection = await invocation.connect();
		const reports = await listen(connection);
		const typed = invocation.args[0];
		if (typed === undefined) return await follow(connection, reports, await stateNow(connection, []), undefined, invocation.json);
		const running = await runningDownloads(connection.api);
		let { lish, list } = await findLISH(connection.api, typed);
		// What the disk has matters only for a LISH the backend does nothing with.
		if (!goesOn(lish, stateFrom(running, list))) ({ lish, list } = await findLISH(connection.api, lish.id, { checkDisk: true }));
		const state = stateFrom(running, list);
		if (isComplete(lish, state.sets)) {
			const settled = await isSettled(connection, reports, lish.id, state);
			if (!list.moving.includes(lish.id) && tellKeptError(lish, invocation.json, connection)) return 1;
			if (settled || (list.moving.includes(lish.id) && !isUnproven(lish))) tellComplete(lish, invocation.json, connection);
			if (settled) return 0;
		} else if (isChecked(lish.id, state.sets) && !goesOn(lish, state)) {
			// Only the end of the check tells how much of the data is here: a LISH just added over whole data counts as empty until then.
			console.error(connection.redact(`Verifying the data: ${clean(lish.id)}`));
		} else if (!goesOn(lish, state) && !reports.has(lish.id)) {
			if (!lish.errorCode && (lish.diskFault || state.sets.waitingForNetwork.has(lish.id))) throw new Error(`${lish.id} is ${await whyIdle(connection, lish, state)}`);
			throw new Error(`${lish.id} ${lish.errorCode ? `stopped on the ${connection.redact(clean(`error ${failureOf({ error: lish.errorCode, errorDetail: lish.errorDetail })}`))}` : 'is paused'}; ${lish.diskFault ? faultAdvice(lish.id, lish.diskFault, state) : resumeAdvice(lish)}`);
		}
		return await follow(connection, reports, state, [lish.id], invocation.json);
	},
};

/** `download`: getting the data of LISHs from the network. */
export const download: Group = {
	name: 'download',
	summary: 'Downloads: start, pause, resume, list and watch them',
	commands: [start, toggle('pause', 'transfer.disableDownload', 'paused', 'Pause the download of a LISH'), toggle('resume', 'transfer.enableDownload', 'resumed', 'Resume the download of a LISH'), listDownloads, watch],
};
