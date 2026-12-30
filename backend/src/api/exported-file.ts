import { readlink, realpath, stat } from 'fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'path';
import { CodedError, ErrorCodes, type CompressionAlgorithm } from '@shared';
import { withLISHOwnership } from '../lish/lish-ownership.ts';
import { Utils } from '../utils.ts';

/**
 * Where a write to `path` ends, the same before the file and its folders are made as after.
 * `hops` bounds the links followed that lead nowhere, all of them together, so that a loop of them ends.
 */
async function writePlace(path: string, hops = { left: 40 }): Promise<string> {
	const parent = dirname(path);
	if (parent === path) return realpath(path).catch(() => path);
	// Name by name: Bun before 1.4.5 drops a `..` together with a link before it when it is asked for the whole path.
	const folder = await writePlace(parent, hops);
	const place = join(folder, basename(path));
	const target = hops.left > 0 ? await readlink(place).catch(() => undefined) : undefined;
	if (target === undefined) return realpath(place).catch(() => place);
	// Not joined: that would drop a `..` together with the link before it, and the system follows the link first.
	hops.left--;
	return writePlace(isAbsolute(target) ? target : `${folder}/${target}`, hops);
}

/**
 * The path Windows writes to: it drops the dots and spaces at the end of the file name and a single dot at the end
 * of a folder name. `node:fs` takes such names as they are, so it would not find the file that `Bun.write` made.
 */
function windowsPath(typed: string): string {
	return resolve(typed)
		.replace(/(?<=[^\\. ])[. ]+$/, '')
		.replace(/(?<=[^\\.])\.(?=\\)/g, '');
}

/** Where a write to the path the user typed ends. Windows drops a `..` with the name before it, other systems follow a link there first. */
export function writePlaceOf(typed: string): Promise<string> {
	return writePlace(process.platform === 'win32' ? windowsPath(typed) : typed);
}

/** The folders that a write of the file has to make, because they are not there: each one before the one it is in. */
export async function missingFolders(path: string): Promise<string[]> {
	const isMissing = (folder: string): Promise<boolean> =>
		stat(folder).then(
			() => false,
			error => error.code === 'ENOENT'
		);
	const missing: string[] = [];
	for (let folder = dirname(path); folder !== dirname(folder) && (await isMissing(folder)); folder = dirname(folder)) {
		// A `..` after a folder that is still to be made may lead back to one that is there.
		const place = process.platform === 'win32' ? folder : await writePlace(folder);
		if (await isMissing(place)) missing.push(place);
	}
	return missing;
}

/** The whole path of what the user typed, with the links in it, except those before a `..`: it goes back from the folder they lead to, as in {@link writePlaceOf}. */
export async function wholePathOf(typed: string): Promise<string> {
	const back = process.platform === 'win32' ? undefined : /^(?:.*\/)?\.\.(?=\/|$)/s.exec(typed)?.[0];
	return back === undefined ? resolve(typed) : resolve(await writePlace(back), `.${typed.slice(back.length)}`);
}

/**
 * Run `action` as the only one that writes the exported file `path`. A creation holds it until it is
 * over, so that it can give back what it wrote over. A stop of the creation by `signal` ends the wait.
 */
export async function withExportedFile(path: string, action: () => Promise<void>, signal?: AbortSignal): Promise<void> {
	const place = await writePlaceOf(path);
	let begun = false;
	const run = (): Promise<void> => {
		begun = true;
		return action();
	};
	try {
		// An absolute path is never a LISH ID. A disk may take names that differ only in case or Unicode form for one.
		// Capitals come last: the small sigma has two forms, and which one a name gets depends on the letters around it.
		await withLISHOwnership(place.normalize('NFC').toLowerCase().toUpperCase(), run, signal);
	} catch (error) {
		if (!begun && signal?.aborted) throw new CodedError(ErrorCodes.LISH_CREATE_CANCELLED);
		throw error;
	}
}

/** Write `data` to the file an export was asked for, see {@link withExportedFile}. */
export async function exportToJSONFile(data: unknown, p: { filePath: string; minifyJSON?: boolean; compress?: boolean; compressionAlgorithm?: CompressionAlgorithm }): Promise<void> {
	const filePath = Utils.expandHome(p.filePath);
	await withExportedFile(filePath, () => Utils.writeJSONToFile(data, filePath, p.minifyJSON, p.compress, p.compressionAlgorithm));
}
