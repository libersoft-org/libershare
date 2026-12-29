import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';

/**
 * Creating a LISH and verifying it report once per chunk and a few times per file. A client
 * takes its events in order with its replies, so neither a file of thousands of chunks nor a
 * folder of hundreds of files may become that many messages. These run the real handlers over
 * real files and count what they hand to the clients.
 */
async function createAndVerify(files: Record<string, Buffer>, chunkSize: number): Promise<{ created: any[]; verified: any[] }> {
	const base = await mkdtemp(join(tmpdir(), 'lish-progress-'));
	const source = join(base, 'source');
	await mkdir(source);
	for (const [name, content] of Object.entries(files)) await writeFile(join(source, name), content);
	const db = openDatabase(base);
	const data = new DataServer(db);
	// One entry per message, as a client receives them.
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
		await handlers.create({ dataPath: source, chunkSize, addToSharing: true }, {});
		// Everything about the creation has been handed over by the time it replies.
		const messages = created.length;
		const deadline = Date.now() + 20_000;
		while (!verified.flat().some(event => event.done) && Date.now() < deadline) await Bun.sleep(10);
		expect(created).toHaveLength(messages);
		return { created, verified };
	} finally {
		await handlers.stopVerifyAll();
		db.close();
		await rm(base, { recursive: true, force: true });
	}
}

test('creating and verifying a many-chunk file sends a few progress messages, ending on the last value', async () => {
	const CHUNKS = 2048;
	const CHUNK_SIZE = 256;
	const { created, verified } = await createAndVerify({ 'big.bin': Buffer.alloc(CHUNKS * CHUNK_SIZE, 7) }, CHUNK_SIZE);

	expect(created.length).toBeLessThan(CHUNKS / 4);
	const createEvents = created.flat();
	const createChunks = createEvents.filter(event => event.type === 'chunk');
	expect(createChunks.length).toBeGreaterThan(0);
	expect(createChunks[createChunks.length - 1]).toMatchObject({ path: 'big.bin', current: CHUNKS, total: CHUNKS });
	// The events that are not progress values all arrive, and the file ends after its last value.
	expect(createEvents.filter(event => event.type === 'file-list')).toHaveLength(1);
	expect(createEvents[createEvents.length - 1]).toMatchObject({ type: 'file', path: 'big.bin' });

	expect(verified.length).toBeLessThan(CHUNKS / 4);
	const verifyEvents = verified.flat();
	const verifyChunks = verifyEvents.filter(event => event.filePath === 'big.bin');
	expect(verifyChunks.length).toBeGreaterThan(0);
	expect(verifyChunks[verifyChunks.length - 1].verifiedChunks).toBe(CHUNKS);
	expect(verifyEvents[verifyEvents.length - 1]).toMatchObject({ done: true });
	expect(verifyEvents[verifyEvents.length - 1].stopped).toBeUndefined();
}, 60_000);

test('a verification stopped while values are held back sends no progress after its "done"', async () => {
	const CHUNKS = 8192;
	const CHUNK_SIZE = 256;
	const base = await mkdtemp(join(tmpdir(), 'lish-progress-'));
	const source = join(base, 'source');
	await mkdir(source);
	await writeFile(join(source, 'big.bin'), Buffer.alloc(CHUNKS * CHUNK_SIZE, 7));
	const db = openDatabase(base);
	const data = new DataServer(db);
	const verified: any[] = [];
	let stopping: Promise<unknown> | undefined;
	const handlers = initLISHsHandlers(
		data,
		() => {},
		(event, payload) => {
			if (event !== 'lishs:verify') return;
			verified.push(payload);
			// Stop shortly after the first value went out, while the next ones are held back.
			const first = ([] as any[]).concat(payload).find(item => item.filePath === 'big.bin');
			if (first && !stopping) stopping = Bun.sleep(20).then(() => handlers.stopVerify({ lishID: first.lishID }));
		},
		await Settings.create(base)
	);
	try {
		await handlers.create({ dataPath: source, chunkSize: CHUNK_SIZE, addToSharing: true }, {});
		const deadline = Date.now() + 20_000;
		while (!verified.flat().some(event => event.done) && Date.now() < deadline) await Bun.sleep(10);
		await stopping;
		// Longer than the interval a held value waits for its timer.
		await Bun.sleep(300);
		const events = verified.flat();
		const done = events.findIndex(event => event.done);
		expect(done).toBeGreaterThan(0);
		expect(events[done].stopped).toBe(true);
		// The run was cut short, so values were still to come when it stopped.
		const values = events.filter(event => event.filePath === 'big.bin');
		expect(values[values.length - 1].verifiedChunks).toBeLessThan(CHUNKS);
		expect(events.slice(done + 1).filter(event => event.filePath)).toEqual([]);
	} finally {
		await handlers.stopVerifyAll();
		db.close();
		await rm(base, { recursive: true, force: true });
	}
}, 60_000);

test('creating and verifying a folder of small files sends far fewer messages than files, and still ends every file', async () => {
	const FILES = 300;
	const names = Array.from({ length: FILES }, (_, index) => `f${String(index).padStart(3, '0')}.bin`);
	const { created, verified } = await createAndVerify(Object.fromEntries(names.map((name, index) => [name, Buffer.alloc(64, index % 251)])), 1024);

	expect(created.length).toBeLessThan(FILES / 4);
	const createEvents = created.flat();
	expect(
		createEvents
			.filter(event => event.type === 'file')
			.map(event => event.path)
			.sort()
	).toEqual(names);
	// A message stays an event or a list of events: a client reads both the same way.
	expect(created.some(message => Array.isArray(message))).toBe(true);

	expect(verified.length).toBeLessThan(FILES / 4);
	const verifyEvents = verified.flat();
	const lastValue = new Map<string, number>();
	for (const event of verifyEvents) if (event.filePath) lastValue.set(event.filePath, event.verifiedChunks);
	expect([...lastValue.keys()].sort()).toEqual(names);
	expect([...lastValue.values()].every(chunks => chunks === 1)).toBe(true);
	expect(verifyEvents[verifyEvents.length - 1]).toMatchObject({ done: true });
	expect(verifyEvents[verifyEvents.length - 1].stopped).toBeUndefined();
}, 60_000);
