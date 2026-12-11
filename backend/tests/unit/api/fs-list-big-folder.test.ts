import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initFsHandlers, LIST_STAT_PARALLEL } from '../../../src/api/fs.ts';

const root = await mkdtemp(join(tmpdir(), 'lish-fs-big-'));
const big = join(root, 'big');
const small = join(root, 'small');
const count = LIST_STAT_PARALLEL * 40;
await mkdir(big);
await mkdir(small);
await mkdir(join(big, 'folder'));
await Promise.all(Array.from({ length: count }, (_, index) => writeFile(join(big, `file-${String(index).padStart(5, '0')}.txt`), 'x'.repeat(index % 7))));
await writeFile(join(small, 'one.txt'), 'one');

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

describe('fs.list of a big folder', () => {
	it('lists every entry with its size, folders first, in name order, as one by one did', async () => {
		const result = await initFsHandlers(async () => false, async () => ['/']).list({ path: big });
		expect(result.entries).toHaveLength(count + 1);
		expect(result.entries[0]).toMatchObject({ name: 'folder', type: 'directory' });
		const files = result.entries.slice(1);
		expect(files.map(entry => entry.name)).toEqual([...files.map(entry => entry.name)].sort((a, b) => a.localeCompare(b)));
		expect(files.every((entry, index) => entry.size === Number(entry.name.slice(5, 10)) % 7 && typeof entry.modified === 'string' && index >= 0)).toBe(true);
	});
});
