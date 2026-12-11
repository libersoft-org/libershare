import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initFsHandlers, LIST_PROGRESS_MIN_ENTRIES, type FsListProgress } from '../../../src/api/fs.ts';

const root = await mkdtemp(join(tmpdir(), 'lish-fs-big-'));
const big = join(root, 'big');
const small = join(root, 'small');
const count = LIST_PROGRESS_MIN_ENTRIES + 500;
await mkdir(big);
await mkdir(small);
await mkdir(join(big, 'folder'));
await Promise.all(Array.from({ length: count }, (_, index) => writeFile(join(big, `file-${String(index).padStart(5, '0')}.txt`), 'x'.repeat(index % 7))));
await writeFile(join(small, 'one.txt'), 'one');

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

/** Handlers whose progress events are recorded per client. */
function handlers(): { list: ReturnType<typeof initFsHandlers>['list']; events: Array<{ client: unknown; event: string; data: FsListProgress }> } {
	const events: Array<{ client: unknown; event: string; data: FsListProgress }> = [];
	const fs = initFsHandlers(
		async () => false,
		async () => ['/'],
		(client, event, data) => void events.push({ client, event, data })
	);
	return { list: fs.list, events };
}

describe('fs.list of a big folder', () => {
	it('lists every entry with its size, folders first, in name order, as one by one did', async () => {
		const { list } = handlers();
		const result = await list({ path: big });
		expect(result.entries).toHaveLength(count + 1);
		expect(result.entries[0]).toMatchObject({ name: 'folder', type: 'directory' });
		const files = result.entries.slice(1);
		expect(files.map(entry => entry.name)).toEqual([...files.map(entry => entry.name)].sort((a, b) => a.localeCompare(b)));
		expect(files.every((entry, index) => entry.size === Number(entry.name.slice(5, 10)) % 7 && typeof entry.modified === 'string' && index >= 0)).toBe(true);
	});

	it('reports progress to the client that asked, under its request ID, ending with every entry done', async () => {
		const { list, events } = handlers();
		const client = { id: 'asking client' };
		await list({ path: big, requestID: 'request-1' }, client);
		expect(events.length).toBeGreaterThan(0);
		expect(events.every(e => e.client === client && e.event === 'fs.list:progress' && e.data.requestID === 'request-1' && e.data.total === count + 1)).toBe(true);
		const done = events.map(e => e.data.done);
		expect(done).toEqual([...done].sort((a, b) => a - b));
		expect(done[done.length - 1]).toBe(count + 1);
	});

	it('reports nothing for a small folder, without a request ID, or for an ID that is not a plain name', async () => {
		const { list, events } = handlers();
		await list({ path: small, requestID: 'request-2' }, {});
		await list({ path: big }, {});
		await list({ path: big, requestID: 'not a plain name <script>' }, {});
		await list({ path: big, requestID: 'x'.repeat(65) }, {});
		expect(events).toEqual([]);
	});
});
