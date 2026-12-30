import { spyOn } from 'bun:test';
import * as fsPromises from 'node:fs/promises';
import { sep } from 'node:path';

/** The path of a directory over the share Windows has of each of its disks for administrators. Empty elsewhere. */
export function overNetwork(directory: string): string {
	return process.platform === 'win32' ? `\\\\localhost\\${directory[0]}$${directory.slice(2)}` : '';
}

/** Have `directory` at `path` too, which is a real path of it as well, as where a disk is mounted twice. Lasts until `mockRestore`. */
export async function mountAgain(directory: string, path: string): Promise<{ mockRestore: () => void }> {
	await fsPromises.symlink(directory, path, 'junction');
	const { realpath } = fsPromises;
	return spyOn(fsPromises, 'realpath').mockImplementation((async (asked: string) => (asked === path || asked.startsWith(path + sep) ? fsPromises.access(asked).then(() => asked) : realpath(asked))) as typeof realpath);
}
