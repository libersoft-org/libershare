/** The path of a directory over the share Windows has of each of its disks for administrators. Empty elsewhere. */
export function overNetwork(directory: string): string {
	return process.platform === 'win32' ? `\\\\localhost\\${directory[0]}$${directory.slice(2)}` : '';
}
