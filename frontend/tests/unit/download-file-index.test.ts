import { describe, expect, it } from 'bun:test';
import type { ILISHDetail } from '@shared';
import { detailToDownload } from '../../src/scripts/downloads.ts';

describe('file rows of a download', () => {
	it('keep the position each file has in the LISH, whatever order they are shown in', () => {
		// The LISH lists its files in the order they were found on the disk, not by name.
		const detail = {
			id: 'lish-1',
			name: 'Item',
			chunkSize: 1024,
			totalChunks: 4,
			verifiedChunks: 0,
			files: [
				{ path: 'z-last.mkv', size: 2048, totalChunks: 2, verifiedChunks: 0 },
				{ path: 'extras/b.mkv', size: 1024, totalChunks: 1, verifiedChunks: 0 },
				{ path: 'a-first.mkv', size: 1024, totalChunks: 1, verifiedChunks: 0 },
			],
			directories: [{ path: 'extras' }],
		} as unknown as ILISHDetail;
		const rows = detailToDownload(detail).files;
		expect(rows.map(row => row.name)).toEqual(['a-first.mkv', 'extras', 'extras/b.mkv', 'z-last.mkv']);
		// A row's place in the list is not what the backend plays by.
		expect(rows.map(row => row.fileIndex)).toEqual([2, undefined, 1, 0]);
	});
});
