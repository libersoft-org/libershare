import { expect, it } from 'bun:test';
import type { CompressionAlgorithm, IPathExistsResult } from '@shared';
import { existingLISHFile } from '../../src/scripts/lishFile.ts';

const files: Record<string, IPathExistsResult['type']> = { '/x/backup.gz': 'file', '/x/plain': 'file', '/x/Named.GZ': 'file', '/x/folder': 'directory', '/x/folder.gz': 'file' };
const exists = async (path: string): Promise<IPathExistsResult> => ({ exists: path in files, ...(files[path] && { type: files[path] }) }) as IPathExistsResult;

const cases: [string, CompressionAlgorithm | null, string | null][] = [
	['/x/backup', 'gzip', '/x/backup.gz'],
	['/x/backup', 'brotli', null],
	['/x/backup', null, null],
	['/x/plain', null, '/x/plain'],
	['/x/plain', 'gzip', null],
	['/x/Named.GZ', 'gzip', '/x/Named.GZ'],
	['/x/Named.GZ', 'brotli', '/x/Named.GZ'],
	['/x/folder', 'gzip', null],
];
for (const [path, compression, existing] of cases) {
	it(`${existing ? `finds ${existing}` : 'finds nothing'} in the way of writing ${path} with ${compression ?? 'no'} compression`, async () => {
		expect(await existingLISHFile(path, compression, exists)).toBe(existing);
	});
}

it('does not take a file that cannot be asked about for one that is not there', async () => {
	const failing = async (path: string): Promise<IPathExistsResult> => {
		if (path === '/x/backup.gz') throw new Error('input/output error');
		return exists(path);
	};
	await expect(existingLISHFile('/x/backup', 'gzip', failing)).rejects.toThrow('input/output error');
});
