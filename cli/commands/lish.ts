import type { ILISHDetail, ILISHListResult, ILISHSummary, LISHSortField } from '@shared';
import { Refusal, type Command, type Group } from '../command.ts';
import { runMakelish } from '../makelish.ts';
import { fields, percent, size, table } from '../output.ts';

const SORT_FIELDS: Readonly<Record<string, LISHSortField>> = { created: 'created', name: 'name', size: 'totalSize', files: 'fileCount' };

/** What a LISH is doing, in a few words: the list of the backend says it in five separate sets. */
export function stateOf(lish: ILISHSummary, list: ILISHListResult): string {
	const parts: string[] = [];
	if (lish.errorCode) parts.push(`error ${lish.errorCode}`);
	if (list.verifying === lish.id) parts.push('verifying');
	else if (list.pendingVerification.includes(lish.id)) parts.push('waiting to verify');
	if (list.moving.includes(lish.id)) parts.push('moving');
	const complete = lish.verifiedChunks >= lish.totalChunks;
	if (!complete) parts.push(list.downloadEnabled.includes(lish.id) ? 'downloading' : 'paused');
	if (list.uploadEnabled.includes(lish.id)) parts.push('sharing');
	else if (complete) parts.push('not shared');
	return parts.join(', ');
}

const list: Command = {
	name: 'list',
	summary: 'List the LISHs the backend keeps',
	options: [
		{ name: '--sort', value: '<field>', summary: 'Order by created, name, size or files' },
		{ name: '--desc', summary: 'Reverse the order: latest or largest first' },
	],
	run: async invocation => {
		const sort = invocation.value('--sort');
		const field = sort === undefined ? undefined : SORT_FIELDS[sort];
		if (sort !== undefined && !field) throw new Refusal(`Invalid --sort ${sort}; give one of ${Object.keys(SORT_FIELDS).join(', ')}`, 'lish list');
		const { api } = await invocation.connect();
		const result = await api.lishs.list(field, invocation.has('--desc') ? 'desc' : field ? 'asc' : undefined);
		invocation.show(result, result => {
			if (result.items.length === 0) return 'No LISHs.';
			return table(
				['ID', 'NAME', 'SIZE', 'FILES', 'DONE', 'STATE'],
				result.items.map(lish => [lish.id, lish.name ?? '', size(lish.totalSize), String(lish.fileCount), percent(lish.verifiedChunks, lish.totalChunks), stateOf(lish, result)])
			);
		});
	},
};

function describe(lish: ILISHDetail, withFiles: boolean): string[] {
	const lines = fields([
		['ID', lish.id],
		['Name', lish.name],
		['Description', lish.description],
		['Created', lish.created],
		['Publisher', lish.publisher],
		['Size', `${size(lish.totalSize)} in ${lish.fileCount} ${lish.fileCount === 1 ? 'file' : 'files'}`],
		['Chunks', `${lish.verifiedChunks} of ${lish.totalChunks} verified (${percent(lish.verifiedChunks, lish.totalChunks)}), ${size(lish.chunkSize)} each, ${lish.checksumAlgo}`],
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
	args: ['<lish-id>'],
	options: [{ name: '--files', summary: 'List the files too, each with how much of it is here' }],
	run: async invocation => {
		const id = invocation.args[0]!;
		const { api } = await invocation.connect();
		const lish = await api.lishs.get(id);
		if (!lish) throw new Error(`No LISH with the ID ${id}`);
		invocation.show(lish, lish => describe(lish, invocation.has('--files')));
	},
};

/** `lish`: the LISHs the backend keeps. */
export const lish: Group = {
	name: 'lish',
	summary: 'LISHs the backend keeps, and the data they describe',
	commands: [list, show, { name: 'create', summary: 'Have the backend create a LISH from a file or a directory', connects: true, start: runMakelish }],
};
