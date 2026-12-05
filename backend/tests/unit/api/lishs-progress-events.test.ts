import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';

/**
 * Creating a LISH and verifying it report once per chunk. A client takes its events in order
 * with its replies, so a file of thousands of chunks must not become thousands of messages.
 * This runs the real handlers over a real file and counts what they hand to the clients.
 */
test('creating and verifying a many-chunk file sends a few progress events, ending on the last value', async () => {
	const CHUNKS = 2048;
	const CHUNK_SIZE = 256;
	const base = await mkdtemp(join(tmpdir(), 'lish-progress-'));
	const source = join(base, 'source');
	await mkdir(source);
	await writeFile(join(source, 'big.bin'), Buffer.alloc(CHUNKS * CHUNK_SIZE, 7));
	const db = openDatabase(base);
	const data = new DataServer(db);
	const created: any[] = [];
	const verified: any[] = [];
	const handlers = initLISHsHandlers(
		data,
		(_client, event, payload) => {
			if (event === 'lishs.create:progress') created.push(payload);
		},
		(event, payload) => {
			if (event === 'lishs:verify') verified.push(payload);
		},
		await Settings.create(base)
	);
	try {
		await handlers.create({ dataPath: source, chunkSize: CHUNK_SIZE, addToSharing: true }, {});
		const createChunks = created.filter(event => event.type === 'chunk');
		expect(createChunks.length).toBeGreaterThan(0);
		expect(createChunks.length).toBeLessThan(CHUNKS / 4);
		expect(createChunks[createChunks.length - 1]).toMatchObject({ path: 'big.bin', current: CHUNKS, total: CHUNKS });
		// The events that are not progress values all arrive, and the file ends after its last value.
		expect(created.filter(event => event.type === 'file-list')).toHaveLength(1);
		expect(created[created.length - 1]).toMatchObject({ type: 'file', path: 'big.bin' });

		const deadline = Date.now() + 20_000;
		while (!verified.some(event => event.done) && Date.now() < deadline) await Bun.sleep(10);
		const verifyChunks = verified.filter(event => event.filePath === 'big.bin');
		expect(verifyChunks.length).toBeGreaterThan(0);
		expect(verifyChunks.length).toBeLessThan(CHUNKS / 4);
		expect(verifyChunks[verifyChunks.length - 1].verifiedChunks).toBe(CHUNKS);
		expect(verified[verified.length - 1]).toMatchObject({ done: true });
	} finally {
		await handlers.stopVerifyAll();
		db.close();
		await rm(base, { recursive: true, force: true });
	}
}, 60_000);
