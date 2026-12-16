import { describe, it, expect } from 'bun:test';
import { edgesFirst } from '../../../src/protocol/chunk-downloader.ts';
import { EDGE_BYTES } from '../../../src/protocol/constants.ts';
import type { MissingChunk } from '../../../src/lish/data-server.ts';

const MiB = 1024 * 1024;

function lishOf(chunkSize: number, chunkCounts: number[]): { chunkSize: number; files: any[] } {
	return { chunkSize, files: chunkCounts.map(count => ({ checksums: Array.from({ length: count }, (_, i) => `c${i}`) })) };
}

function missingOf(chunkCounts: number[]): MissingChunk[] {
	return chunkCounts.flatMap((count, fileIndex) => Array.from({ length: count }, (_, chunkIndex) => ({ fileIndex, chunkIndex, chunkID: `f${fileIndex}c${chunkIndex}` as any })));
}

const order = (chunks: MissingChunk[]): string[] => chunks.map(chunk => `${chunk.fileIndex}:${chunk.chunkIndex}`);

describe('edgesFirst', () => {
	it('fetches the start and the end of a file first, then the rest from the start', () => {
		expect(EDGE_BYTES).toBe(2 * MiB);
		const ordered = edgesFirst(lishOf(MiB, [10]), missingOf([10]));
		expect(order(ordered)).toEqual(['0:0', '0:1', '0:8', '0:9', '0:2', '0:3', '0:4', '0:5', '0:6', '0:7']);
	});

	it('takes the edges of every file before the middle of any', () => {
		const ordered = edgesFirst(lishOf(MiB, [6, 5]), missingOf([6, 5]));
		expect(order(ordered)).toEqual(['0:0', '0:1', '0:4', '0:5', '1:0', '1:1', '1:3', '1:4', '0:2', '0:3', '1:2']);
	});

	it('keeps the order of a file no longer than its two edges, and of chunks already partly stored', () => {
		expect(order(edgesFirst(lishOf(MiB, [3]), missingOf([3])))).toEqual(['0:0', '0:1', '0:2']);
		const partly = missingOf([10]).filter(chunk => chunk.chunkIndex >= 5);
		expect(order(edgesFirst(lishOf(MiB, [10]), partly))).toEqual(['0:8', '0:9', '0:5', '0:6', '0:7']);
	});

	it('counts the edge in bytes: one chunk when chunks are larger than the edge', () => {
		const ordered = edgesFirst(lishOf(4 * MiB, [5]), missingOf([5]));
		expect(order(ordered)).toEqual(['0:0', '0:4', '0:1', '0:2', '0:3']);
	});
});
