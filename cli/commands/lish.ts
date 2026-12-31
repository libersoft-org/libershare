import { isVerifiedLISH, unverifiedLISHFromError, type API, type ILISHDetail, type ILISHListResult, type DiskFault, type ILISHSummary, type ImportLISHResponse, type LISHSortField } from '@shared';
import { failureText } from '../api-client.ts';
import { Advised, Refusal, TOOL_NAME, type Command, type Group, type Invocation, type OptionSpec } from '../command.ts';
import { unverifiedReason } from '../describe.ts';
import { MAKELISH_VALUED, runMakelish } from '../makelish.ts';
import { matchID } from '../match.ts';
import type { ActiveTransfer } from './download.ts';
import { fields, percent, size, table } from '../output.ts';

/** What `--sort` takes, and the field of the backend each stands for. A map: "constructor" is a name every plain object answers to. */
const SORT_FIELDS: ReadonlyMap<string, LISHSortField> = new Map([
	['created', 'created'],
	['name', 'name'],
	['size', 'totalSize'],
	['files', 'fileCount'],
]);

/** What the help of a command says about a path it passes on. */
export const PATH_NOTE = 'The backend reads a path on its own machine; a relative one starts in its working directory.';

/** What the help of a command says about naming a LISH. */
export const LISH_NOTE = 'A LISH is named by its ID, or by the start of the ID when no other LISH begins the same way.';

/** What the help of an export says about compressing the file. */
export const COMPRESS_SUMMARY = 'Compress the file with gzip; its name gets the ending .gz (a name that ends with .gz, .br or .zst gets a compressed file anyway)';

/** The file an export writes and whether it is compressed. The backend knows a compressed file by its ending only, so the two always agree. */
export function outputFile(invocation: Invocation, helpOf: string): { file: string; compress: boolean } {
	const file = invocation.args[1]!;
	// With the ending added, it would be a hidden file in that directory, the same one for every export.
	if (/(^([A-Za-z]:)?|[\\/])\.{0,2}$|^~$/.test(file)) throw new Refusal(`"${file}" names no file to write; give the path with the name of the file`, helpOf);
	const named = /\.gz$/i.test(file);
	const compress = named || invocation.has('--compress');
	return { file: compress && !named ? `${file}.gz` : file, compress };
}

/**
 * Refuse a folder of the backend that was typed as the file to write. With the ending added, the
 * export would write a file of that name beside the folder; without it, the backend refuses by itself.
 */
export async function mustNameNoFolder(api: API, invocation: Invocation, file: string): Promise<void> {
	const typed = invocation.args[1]!;
	if (file !== typed && (await api.fs.exists(typed)).type === 'directory') throw new Error(`"${typed}" is a folder; give the path with the name of the file`);
}

/**
 * Whether every chunk of the LISH is here and verified, and its files and folders are on the disk as it lists them.
 * Without chunks it is complete when it lists a file or a folder; one that lists nothing is a placeholder
 * whose manifest has not come yet. One that waits for a network, which `sets` tell, still has something to be
 * made on the disk: whole data need no network.
 */
export function isComplete(lish: Pick<ILISHSummary, 'id' | 'verifiedChunks' | 'totalChunks' | 'fileCount' | 'directoryCount' | 'diskFault'>, sets?: ListSets): boolean {
	if (lish.diskFault) return false;
	if (lish.totalChunks === 0) return lish.fileCount + lish.directoryCount > 0 && !sets?.waitingForNetwork.has(lish.id);
	return lish.verifiedChunks >= lish.totalChunks;
}

/** Why a LISH with a fault on the disk is not whole, and what to do about it. A resume is not advised where it would write over something. */
export function diskAdvice(lishID: string, fault: DiskFault): string {
	if (fault === 'changed') return `a file on the disk has another size than the LISH lists, or something else has the name of a file or a folder; move away what you want to keep: "${TOOL_NAME} download resume ${lishID} --overwrite" may write over it, and while the download is on, so may a restart of the backend or a verification`;
	if (fault === 'unreadable') return `a file or a folder cannot be looked at on the disk, so nothing tells whether the data are whole; see that the backend may read it: "${TOOL_NAME} download resume ${lishID} --overwrite" goes on all the same, and may write over changed files`;
	return `a file or a folder is missing on the disk; put it back, or get it again with "${TOOL_NAME} download resume ${lishID}"`;
}

/** What is wrong with a LISH on the disk. The folders and empty files of one without chunks that waits for a network have not been made yet. */
export function faultOf({ id, totalChunks, diskFault }: Pick<ILISHSummary, 'id' | 'totalChunks' | 'diskFault'>, sets: ListSets): DiskFault | undefined {
	return diskFault === 'missing' && totalChunks === 0 && sets.waitingForNetwork.has(id) ? undefined : diskFault;
}

/** Whether all data of a LISH are here, but still where they were downloaded to: their move waits or has failed. */
export function isUnplaced(lish: ILISHSummary, sets: ListSets): boolean {
	return isComplete(lish, sets) && lish.finalDirectory !== undefined;
}

/** Whether the last check of the data did not come to its end, so that what is stored about them may be wrong. */
export function isUnproven({ errorCode }: Pick<ILISHSummary, 'errorCode'>): boolean {
	return errorCode === 'LISH_VERIFY_FAILED' || errorCode === 'LISH_VERIFY_STOPPED' || stoppedAtUnsafe({ errorCode });
}

/** Whether the backend stopped at something that was no file or no folder in the place of one. What it had yet to check then is unknown. Unlike after the other errors of a check, it has turned the download off and owes no other check. */
export function stoppedAtUnsafe({ errorCode }: Pick<ILISHSummary, 'errorCode'>): boolean {
	return errorCode === 'LISH_UNSAFE_PATH';
}

/** What the list of the backend says about its LISHs in separate lists of IDs, ready to be asked about each LISH. */
export interface ListSets {
	readonly verifying: string | null;
	readonly pendingVerification: ReadonlySet<string>;
	readonly moving: ReadonlySet<string>;
	readonly uploadEnabled: ReadonlySet<string>;
	readonly downloadEnabled: ReadonlySet<string>;
	readonly waitingForNetwork: ReadonlySet<string>;
}

/** The lists of IDs of a list as sets: a node can keep thousands of LISHs, and each is looked up in every one. */
export function setsOf(list: ILISHListResult): ListSets {
	return { verifying: list.verifying, pendingVerification: new Set(list.pendingVerification), moving: new Set(list.moving), uploadEnabled: new Set(list.uploadEnabled), downloadEnabled: new Set(list.downloadEnabled), waitingForNetwork: new Set(list.waitingForNetwork) };
}

/** Whether a transfer is a download that runs or is about to. */
export function isRunningDownload({ type }: Pick<ActiveTransfer, 'type'>): boolean {
	return type === 'downloading' || type === 'allocating' || type === 'starting';
}

/** The LISHs a download runs for. It also runs for one with all its data here, while the backend looks whether its files are still there and creates a folder or an empty file that is missing. */
export async function runningDownloads(api: API): Promise<Set<string>> {
	const transfers = await api.call<ActiveTransfer[]>('transfer.getActiveTransfers');
	return new Set(transfers.filter(isRunningDownload).map(transfer => transfer.lishID));
}

/** Why the backend starts nothing for a LISH at the moment, or nothing when it is free. */
export function busyWith(lishID: string, sets: ListSets): string | undefined {
	if (sets.moving.has(lishID)) return `${lishID} is being moved; repeat the command once that is over`;
	if (sets.verifying === lishID || sets.pendingVerification.has(lishID)) return `${lishID} is being verified; repeat the command once "${TOOL_NAME} lish list" no longer says so`;
	return undefined;
}

/** What a LISH is doing, in a few words. A download can run without being on: one started in the console is not kept for the next start. */
export function stateOf(lish: ILISHSummary, sets: ListSets, running: ReadonlySet<string>): string {
	const parts: string[] = [];
	if (lish.errorCode) parts.push(`error ${lish.errorCode}`);
	if (sets.verifying === lish.id) parts.push('verifying');
	else if (sets.pendingVerification.has(lish.id)) parts.push('waiting to verify');
	if (sets.moving.has(lish.id)) parts.push('moving');
	else if (isUnplaced(lish, sets)) parts.push('waiting to move');
	if (faultOf(lish, sets) && !running.has(lish.id)) parts.push('incomplete');
	else if (!isComplete(lish, sets)) {
		if (sets.downloadEnabled.has(lish.id) || running.has(lish.id)) parts.push('downloading');
		// Until they are verified, nobody knows whether the data of a LISH just added are whole.
		else if (sets.verifying !== lish.id && !sets.pendingVerification.has(lish.id)) parts.push('paused');
	}
	if (sets.uploadEnabled.has(lish.id)) parts.push('sharing');
	else if (isComplete(lish, sets)) parts.push('not shared');
	return parts.join(', ');
}

/** How a LISH that is not whole is downloaded further. What lies in its place, not in the temporary directory, may be files the user has changed. */
export function resumeAdvice(lish: Pick<ILISHSummary, 'id' | 'diskFault' | 'finalDirectory' | 'totalChunks'>): string {
	if (lish.diskFault) return diskAdvice(lish.id, lish.diskFault);
	return `resume it with "${TOOL_NAME} download resume ${lish.id}"${!lish.finalDirectory && lish.totalChunks > 0 ? ', which may write over files that were changed in its directory' : ''}`;
}

/**
 * The LISH a typed name stands for: the one with that ID, or the only one whose ID starts with it.
 * The list comes back with it, because the state of a LISH is told there and not in its detail.
 *
 * @param whole what the command does that cannot be undone; given, the start of an ID is refused.
 * @param checkDisk also look up the files and folders of that LISH on the disk.
 */
export async function findLISH(api: API, typed: string, { whole, checkDisk }: { whole?: string; checkDisk?: boolean } = {}): Promise<{ lish: ILISHSummary; list: ILISHListResult }> {
	const list = await api.lishs.list(undefined, undefined, checkDisk && typed !== '' ? [typed] : undefined);
	return { lish: matchID(list.items, item => item.id, typed, ['LISH', 'LISHs'], whole), list };
}

/** The answer `{ success }` of the backend, turned into a failure when it says no. */
export function mustSucceed(response: { success?: boolean } | null | undefined, what: string): void {
	if (response?.success !== true) throw new Error(`The backend did not ${what}`);
}

/** Files that are gone or changed since the last verification show only when the disk is looked at. */
export const CHECK_DISK: OptionSpec = { name: '--check-disk', summary: 'Look whether the files are on the disk as listed; takes long with many files' };

const list: Command = {
	name: 'list',
	summary: 'List the LISHs the backend keeps',
	options: [{ name: '--sort', value: '<field>', summary: 'Order by created, name, size or files' }, { name: '--desc', summary: 'Reverse the order: latest or largest first' }, CHECK_DISK],
	run: async invocation => {
		const sort = invocation.value('--sort');
		const field = sort === undefined ? undefined : SORT_FIELDS.get(sort);
		if (sort !== undefined && !field) throw new Refusal(`Invalid --sort ${sort}; give one of ${[...SORT_FIELDS.keys()].join(', ')}`, 'lish list');
		const { api } = await invocation.connect();
		const running = await runningDownloads(api);
		const result = await api.lishs.list(field, invocation.has('--desc') ? 'desc' : field ? 'asc' : undefined, invocation.has('--check-disk') || undefined);
		invocation.show(result, result => {
			if (result.items.length === 0) return 'No LISHs.';
			const sets = setsOf(result);
			return table(
				['ID', 'NAME', 'SIZE', 'FILES', 'DONE', 'STATE'],
				result.items.map(lish => [lish.id, lish.name ?? '', size(lish.totalSize), String(lish.fileCount), percent(lish.verifiedChunks, lish.totalChunks), stateOf(lish, sets, running)])
			);
		});
	},
};

/** Who published a LISH and whether that was checked. The backend names a publisher only once it is verified. */
function publisherOf(lish: ILISHDetail): string {
	if (!lish.checks?.signed) return 'none, the LISH is not signed';
	if (isVerifiedLISH(lish.checks)) return `${lish.publisher ?? 'unknown'} (verified)`;
	return lish.checks.signatureValid === true ? 'not verified: the ID does not belong to the one who signed' : 'not verified: the signature does not hold';
}

function describe(lish: ILISHDetail, error: string | undefined, state: string, withFiles: boolean): string[] {
	const lines = fields([
		['ID', lish.id],
		['Name', lish.name],
		['Description', lish.description],
		['Created', lish.created],
		['Publisher', publisherOf(lish)],
		['Size', `${size(lish.totalSize)} in ${lish.fileCount} ${lish.fileCount === 1 ? 'file' : 'files'}`],
		['Chunks', `${lish.verifiedChunks} of ${lish.totalChunks} verified (${percent(lish.verifiedChunks, lish.totalChunks)}), ${size(lish.chunkSize)} each, ${lish.checksumAlgo}`],
		['State', state],
		['Error', error],
		['Directory', lish.directory],
		['Downloaded', size(lish.totalDownloadedBytes)],
		['Uploaded', size(lish.totalUploadedBytes)],
	]);
	if (!withFiles) return lines;
	return [
		...lines,
		'',
		...table(
			['FILE', 'SIZE', 'DONE'],
			lish.files.map(file => [file.path, size(file.size), percent(file.verifiedChunks, file.totalChunks)])
		),
	];
}

const show: Command = {
	name: 'show',
	summary: 'Show one LISH: what it holds and how much of it is here',
	args: ['<lish>'],
	options: [{ name: '--files', summary: 'List the files too, each with how much of it is here' }],
	notes: [LISH_NOTE],
	run: async invocation => {
		const { api, client } = await invocation.connect();
		const running = await runningDownloads(api);
		const found = await findLISH(api, invocation.args[0]!);
		const detail = await api.lishs.get(found.lish.id, true);
		if (!detail) throw new Error(`No LISH with the ID ${found.lish.id}`);
		const { errorCode, errorDetail } = found.lish;
		const error = errorCode && client.redact([errorCode, errorDetail].filter(Boolean).join(': '));
		invocation.show(detail, detail => describe(detail, error, stateOf({ ...found.lish, diskFault: detail.diskFault }, setsOf(found.list), running), invocation.has('--files')));
	},
};

/**
 * The options of the commands that add a LISH from a LISH file.
 *
 * @param to what the directory of `--to` is to the command.
 */
export function addOptions(to: string): OptionSpec[] {
	return [
		{ name: '--to', value: '<directory>', summary: `${to} (default: the download directory in the settings)` },
		{ name: '--share', summary: 'Share the LISH, whatever the settings say' },
		{ name: '--no-share', summary: 'Do not share the LISH, whatever the settings say' },
		{ name: '--overwrite', summary: 'Replace a LISH with the same ID that the backend already keeps' },
		{ name: '--accept-unverified', summary: 'Add the LISH even if it is not signed or its signature does not hold' },
	];
}

/** What adding a LISH came to. */
export interface Added extends ImportLISHResponse {
	/** The ID of every LISH added: a file can hold several. */
	lishIDs: string[];
	/** The directory the LISH was added under: the one given, or the download directory of the backend. */
	downloadPath: string;
	sharing: boolean;
}

/**
 * Have the backend add what a LISH file or an address holds. A LISH that is not verified is
 * added only when the command line says so; otherwise the backend is told to let it go.
 *
 * @param helpOf the command, for a refusal of its command line.
 */
export async function addLISH(invocation: Invocation, download: boolean, helpOf: string): Promise<Added> {
	if (invocation.has('--share') && invocation.has('--no-share')) throw new Refusal('Give --share or --no-share, not both', helpOf);
	// The backend would take its working directory.
	if (invocation.value('--to') === '') throw new Refusal('--to needs a directory, not an empty text', helpOf);
	const source = invocation.args[0]!;
	const { api } = await invocation.connect();
	let directory = invocation.value('--to');
	let sharing = invocation.has('--share') ? true : invocation.has('--no-share') ? false : undefined;
	if (directory === undefined || sharing === undefined) {
		const settings = await api.settings.list<{ storage?: { downloadPath?: unknown }; network?: { autoStartSharing?: unknown } }>();
		if (directory === undefined) {
			const fromSettings = settings?.storage?.downloadPath;
			if (typeof fromSettings !== 'string' || !fromSettings) throw new Error('The backend has no download directory set; give --to <directory>');
			directory = fromSettings;
		}
		sharing ??= settings?.network?.autoStartSharing === true;
	}
	const rest = [directory, invocation.has('--overwrite'), sharing, download, invocation.has('--accept-unverified')] as const;
	try {
		const added = /^https?:\/\//i.test(source) ? await api.lishs.importFromURL(source, ...rest) : await api.lishs.importFromFile(source, ...rest);
		if (!added) throw new Error(`Nothing was added: ${source} holds no LISH`);
		return { ...added, lishIDs: added.lishIDs ?? [added.lishID], downloadPath: directory, sharing };
	} catch (error) {
		const { code, detail } = (error ?? {}) as { code?: unknown; detail?: unknown };
		// With anything else than an ID the backend says that it moves or deletes the LISH just now.
		if (code === 'LISH_ALREADY_EXISTS' && !invocation.has('--overwrite') && typeof detail === 'string' && !/\s/.test(detail)) {
			throw new Advised(failureText(error), download ? `To go on with its download, run "${TOOL_NAME} download resume" with this ID; to add it anew, repeat the command with --overwrite.` : 'To replace it with what the file holds, repeat the command with --overwrite.');
		}
		const unverified = unverifiedLISHFromError(error);
		if (!unverified) throw error;
		// The backend keeps the LISH until it hears an answer. This run gives none later, so it says no now.
		if (unverified.token) await api.lishs.answerUnverified(unverified.token, false).catch(() => {});
		throw new Advised(`Not added: ${unverifiedReason(unverified)}`, 'To add it anyway, repeat the command with --accept-unverified.');
	}
}

const importLISH: Command = {
	name: 'import',
	summary: 'Add a LISH from a LISH file or an address, without downloading it',
	args: ['<lish-file-or-url>'],
	options: addOptions('Where the directory of the LISH is, or is to be created'),
	notes: ['For data that is already on the disk: the backend checks what is there and can share it.', 'To download the data, use "download start".', PATH_NOTE],
	run: async invocation => {
		const added = await addLISH(invocation, false, 'lish import');
		invocation.show(added, added =>
			fields([
				['Added', added.lishIDs],
				['Directory', added.lishIDs.length > 1 ? added.downloadPath : added.directory],
				['Sharing', added.sharing ? 'on' : 'off'],
			])
		);
	},
};

const exportLISH: Command = {
	name: 'export',
	summary: 'Have the backend write the LISH file of a LISH',
	args: ['<lish>', '<file>'],
	options: [
		{ name: '--minify', summary: 'Write the JSON without line breaks and indentation' },
		{ name: '--compress', summary: COMPRESS_SUMMARY },
	],
	notes: [LISH_NOTE, PATH_NOTE],
	run: async invocation => {
		const { file, compress } = outputFile(invocation, 'lish export');
		const { api } = await invocation.connect();
		const { lish } = await findLISH(api, invocation.args[0]!);
		await mustNameNoFolder(api, invocation, file);
		const response = await api.lishs.exportToFile(lish.id, file, invocation.has('--minify'), compress);
		mustSucceed(response, `write the LISH file of ${lish.id}`);
		invocation.show({ ...response, lishID: lish.id, filePath: file }, () => `Written: ${file}`);
	},
};

const deleteLISH: Command = {
	name: 'delete',
	summary: 'Have the backend forget a LISH; its data stays unless told otherwise',
	args: ['<lish-id>'],
	options: [
		{ name: '--data', summary: 'Delete the data of the LISH too' },
		{ name: '--only-data', summary: 'Delete the data and keep the LISH, to download it again' },
	],
	notes: ['The whole ID is needed: nothing brings a deleted LISH or its data back.', 'When the backend keeps files because another LISH uses them, the output says so.', 'With --only-data a download that is on begins anew, also one that was complete; pause it first to keep the space free.'],
	run: async invocation => {
		const onlyData = invocation.has('--only-data');
		const data = invocation.has('--data') || onlyData;
		if (invocation.has('--data') && onlyData) throw new Refusal('Give --data or --only-data, not both', 'lish delete');
		const { api } = await invocation.connect();
		const { lish, list } = await findLISH(api, invocation.args[0]!, { whole: 'delete a LISH' });
		const downloadsAgain = onlyData && (setsOf(list).downloadEnabled.has(lish.id) || setsOf(list).waitingForNetwork.has(lish.id));
		let keptFiles = false;
		if (data) {
			// Comes before the answer.
			api.on('lishs:delete:kept', ({ lishID }: { lishID: string }) => void (keptFiles ||= lishID === lish.id));
			await api.subscribe('lishs:delete:kept');
		}
		const deleted = await api.lishs.delete(lish.id, !onlyData, data);
		if (deleted !== true) throw new Error(`The backend deleted nothing for ${lish.id}`);
		const named = lish.name ? `${lish.id} (${lish.name})` : lish.id;
		const except = keptFiles ? ', except the files another LISH uses' : '';
		invocation.show({ lishID: lish.id, deletedLISH: !onlyData, deletedData: data, ...(keptFiles ? { keptFiles } : {}), ...(downloadsAgain ? { downloadsAgain } : {}) }, () => (onlyData ? `Deleted the data of ${lish.id}${except}; the LISH was kept.${downloadsAgain ? ' Its download is on, so the data are downloaded again; "download pause" stops that.' : ''}` : data ? `Deleted ${named} and its data${except}.` : `Deleted ${named}; its data was kept.`));
	},
};

const verify: Command = {
	name: 'verify',
	summary: 'Queue a check of the data against the checksums: of one LISH, or of all',
	args: ['[lish]'],
	options: [{ name: '--stop', summary: 'Stop the check instead of queueing it' }],
	notes: ['The check runs in the backend after the command ends; "lish list" shows whether it still runs.', 'While the download of a LISH is on, the backend then downloads again what differs and may write over it, so move away changed files you want to keep first.', 'A check that began and is stopped leaves the error LISH_VERIFY_STOPPED: nothing tells whether the data are right until the LISH is verified to the end.', LISH_NOTE],
	run: async invocation => {
		const typed = invocation.args[0];
		const stop = invocation.has('--stop');
		const { api } = await invocation.connect();
		if (typed === undefined) {
			const response = stop ? await api.lishs.stopVerifyAll() : await api.lishs.verifyAll();
			mustSucceed(response, stop ? 'stop the verification' : 'queue the verification');
			return invocation.show(response, () => `Verification of every LISH ${stop ? 'stopped' : 'queued'}.`);
		}
		const { lish } = await findLISH(api, typed);
		const response = stop ? await api.lishs.stopVerify(lish.id) : await api.lishs.verify(lish.id);
		mustSucceed(response, `${stop ? 'stop' : 'queue'} the verification of ${lish.id}`);
		invocation.show({ ...response, lishID: lish.id }, () => `Verification ${stop ? 'stopped' : 'queued'}: ${lish.id}`);
	},
};

/** `lish`: the LISHs the backend keeps. */
export const lish: Group = {
	name: 'lish',
	summary: 'LISHs the backend keeps, and the data they describe',
	commands: [list, show, { name: 'create', summary: 'Have the backend create a LISH from a file or a directory', connects: true, valued: MAKELISH_VALUED, start: runMakelish }, importLISH, exportLISH, deleteLISH, verify],
};
