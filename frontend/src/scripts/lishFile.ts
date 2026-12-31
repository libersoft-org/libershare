import { compressedFilePath, type CompressionAlgorithm, type IPathExistsResult } from '@shared';

/**
 * The existing file that creating a LISH with the file `path` would write over, or null: the backend may write to
 * another name than the typed one. In a directory it picks a free name.
 */
export async function existingLISHFile(path: string, compression: CompressionAlgorithm | null, exists: (path: string) => Promise<IPathExistsResult>): Promise<string | null> {
	const named = await exists(path);
	if (named.exists && named.type === 'directory') return null;
	const written = compression ? compressedFilePath(path, compression) : path;
	const result = written === path ? named : await exists(written);
	return result.exists && result.type === 'file' ? written : null;
}
