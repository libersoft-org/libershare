import { expect, it } from 'bun:test';
import type { CompressionAlgorithm, IPathExistsResult } from '@shared';
import { isLISHFileTaken } from '../../src/scripts/lishFile.ts';

const files: Record<string, IPathExistsResult['type']> = { '/x/backup.gz': 'file', '/x/plain': 'file', '/x/Named.GZ': 'file', '/x/folder': 'directory', '/x/folder.gz': 'file' };
const exists = async (path: string): Promise<IPathExistsResult> => ({ exists: path in files, ...(files[path] && { type: files[path] }) }) as IPathExistsResult;

const cases: [string, CompressionAlgorithm | null, boolean][] = [
	['/x/backup', 'gzip', true],
	['/x/backup', 'brotli', false],
	['/x/backup', null, false],
	['/x/plain', null, true],
	['/x/plain', 'gzip', false],
	['/x/Named.GZ', 'gzip', true],
	['/x/folder', 'gzip', false],
];
for (const [path, compression, taken] of cases) {
	it(`${taken ? 'asks' : 'does not ask'} before writing ${path} with ${compression ?? 'no'} compression`, async () => {
		expect(await isLISHFileTaken(path, compression, exists)).toBe(taken);
	});
}
