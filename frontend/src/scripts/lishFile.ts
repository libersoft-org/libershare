import { compressedFilePath, type CompressionAlgorithm, type IPathExistsResult } from '@shared';

/**
 * Whether creating a LISH with the file `path` would write over an existing one, looked for under the name the
 * backend writes to. In a directory the backend picks a free name.
 */
export async function isLISHFileTaken(path: string, compression: CompressionAlgorithm | null, exists: (path: string) => Promise<IPathExistsResult>): Promise<boolean> {
	const named = await exists(path);
	if (named.exists && named.type === 'directory') return false;
	const written = compression ? compressedFilePath(path, compression) : path;
	const result = written === path ? named : await exists(written);
	return result.exists && result.type === 'file';
}
