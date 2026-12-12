import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { startNodes, stopNodes, getNodeURL, getNodeDataDir, getNodeListenAddresses } from './helpers/node-manager.ts';
import { TestClient } from './helpers/ws-test-client.ts';
import { unverifiedLISHFromError } from '@shared';
import type { ILISHDetail, ILISHListResult, MediaSessionInfo, SuccessResponse } from '@shared';

/**
 * Playing over HTTP ranges between two isolated backend processes: node0 shares a LISH of two
 * files, node1 knows only its manifest. A media session on node1 must hand out exactly the bytes
 * node0 holds while it fetches them, fetch nothing it was not asked for, and turn into an
 * ordinary download when the user keeps the data.
 */

const EVENT_TIMEOUT = 60_000;
const CHUNK_SIZE = 64 * 1024;
const FILM_SIZE = 24 * CHUNK_SIZE + 1234;
const EXTRA_SIZE = 3 * CHUNK_SIZE;
const NETWORK_ID = crypto.randomUUID();

let nodes: TestClient[] = [];
let lishID = '';
let seederPeerID = '';
let film: Buffer;
let extra: Buffer;
let filmIndex = -1;

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** Every file under `dir` with this name. */
function findFiles(dir: string, name: string): string[] {
	const found: string[] = [];
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) found.push(...findFiles(path, name));
		else if (entry === name) found.push(path);
	}
	return found;
}

async function waitFor<T>(what: string, read: () => Promise<T>, ok: (v: T) => boolean, timeout = 30_000): Promise<T> {
	const deadline = Date.now() + timeout;
	for (;;) {
		const value = await read();
		if (ok(value)) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value)}`);
		await Bun.sleep(300);
	}
}

async function waitForVerification(node: TestClient, id: string): Promise<void> {
	await waitFor(
		'import verification',
		() => node.call<ILISHListResult>('lishs.list'),
		list => list.verifying !== id && !list.pendingVerification.includes(id)
	);
}

/** The HTTP address of a session's bytes on node1, with the API token the node requires. */
function mediaURL(sessionID: string): string {
	const api = new URL(getNodeURL(1).replace(/^ws/, 'http'));
	return `${api.origin}/media/${sessionID}?token=${api.searchParams.get('token')}`;
}

async function range(sessionID: string, header?: string): Promise<{ status: number; body: Buffer }> {
	const response = await fetch(mediaURL(sessionID), header ? { headers: { Range: header } } : {});
	return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
}

const detail = (node: TestClient): Promise<ILISHDetail> => node.call<ILISHDetail>('lishs.get', { lishID });

beforeAll(async () => {
	await startNodes(2);
	nodes = [0, 1].map(i => new TestClient(getNodeURL(i)));
	for (const node of nodes) {
		await node.waitConnected();
		await node.subscribeAll();
	}
	const source = join(getNodeDataDir(0), 'source');
	mkdirSync(source, { recursive: true });
	film = randomBytes(FILM_SIZE);
	extra = randomBytes(EXTRA_SIZE);
	writeFileSync(join(source, 'film.bin'), film);
	writeFileSync(join(source, 'extra.bin'), extra);
	({ lishID } = await nodes[0]!.call('lishs.create', { dataPath: source, name: 'e2e media', addToSharing: true, chunkSize: CHUNK_SIZE }, 120_000));
	await waitForVerification(nodes[0]!, lishID);

	const network = (bootstrapPeers: string[]) => ({ network: { networkID: NETWORK_ID, name: 'e2e', description: '', bootstrapPeers, created: new Date().toISOString(), enabled: true } });
	await nodes[0]!.call('lishnets.add', network([]));
	const isDialable = (a: string): boolean => a.startsWith('/ip4/') && !a.startsWith('/ip4/127.') && !a.startsWith('/ip4/0.0.0.0/') && !a.includes('/p2p-circuit') && /\/tcp\/[1-9]\d*(\/|$)/.test(a);
	const info = await nodes[0]!.call('lishnets.getNodeInfo');
	seederPeerID = info.peerID;
	const addresses = await waitFor(
		'node0 addresses',
		async () => getNodeListenAddresses(0),
		list => list.some(isDialable)
	);
	const address = addresses.find(isDialable)!;
	await nodes[1]!.call('lishnets.add', network([address.includes('/p2p/') ? address : `${address}/p2p/${seederPeerID}`]));
	await waitFor(
		'network membership',
		() => nodes[1]!.call('lishnets.getStatus', { networkID: NETWORK_ID }),
		(s: any) => s.connected >= 1,
		EVENT_TIMEOUT
	);
	// Only the manifest travels now; the user agrees to an unsigned one. Nothing is downloaded, and
	// nothing is shared: data fetched only for playing is then the node's to remove.
	expect((await nodes[1]!.call('settings.set', { path: 'network.autoStartSharing', value: false })).error).toBeUndefined();
	const asked = await nodes[1]!.call('lishnets.addPeerLish', { lishID, peerID: seederPeerID, networkID: NETWORK_ID }, 60_000).then(
		() => null,
		error => error
	);
	if (asked !== null) {
		const question = unverifiedLISHFromError(asked);
		if (question?.code !== 'LISH_UNSIGNED' || !question.token) throw asked;
		await nodes[1]!.call('lishs.answerUnverified', { token: question.token, accept: true }, 60_000);
	}
	await waitForVerification(nodes[1]!, lishID);
	filmIndex = (await detail(nodes[1]!)).files.findIndex(file => file.path === 'film.bin');
}, 240_000);

afterAll(async () => {
	for (const node of nodes) node.destroy();
	await stopNodes();
}, 60_000);

describe('playing a file that is not downloaded', () => {
	let session: MediaSessionInfo;

	it(
		'closing one stalled player leaves another waiting for the same byte until the source returns',
		async () => {
			const [source, client] = [nodes[0]!, nodes[1]!];
			await client.subscribe(['media:stalled']);
			await source.call('transfer.disableUpload', { lishID });
			const open = () => client.call<MediaSessionInfo>('media.open', { lishID, fileIndex: filmIndex, mode: 'stream' });
			const first = await open();
			const second = await open();
			const byte = (sessionID: string) => range(sessionID, 'bytes=-1');
			const stalled = (sessionID: string) => client.waitForEvent('media:stalled', event => event.sessionID === sessionID && event.stalled);
			const cancelled = byte(first.sessionID);
			const waiting = byte(second.sessionID);
			try {
				await Promise.all([stalled(first.sessionID), stalled(second.sessionID)]);
				await client.call('media.close', { sessionID: first.sessionID });
				expect((await cancelled).status).toBe(404);
				expect(await client.call('media.status', { sessionID: second.sessionID })).toMatchObject({ state: 'stalled' });
			} finally {
				await source.call('transfer.enableUpload', { lishID });
			}
			const response = await waiting;
			expect(response.status).toBe(206);
			expect(response.body.equals(film.subarray(-1))).toBe(true);
			await client.waitForEvent('media:stalled', event => event.sessionID === second.sessionID && !event.stalled);
			await client.call('media.close', { sessionID: second.sessionID });
		},
		EVENT_TIMEOUT * 2
	);

	it(
		'serves the end of the file first, then all of it, byte for byte',
		async () => {
			expect(filmIndex).toBeGreaterThanOrEqual(0);
			session = await nodes[1]!.call<MediaSessionInfo>('media.open', { lishID, fileIndex: filmIndex, mode: 'stream' });
			expect(session).toMatchObject({ lishID, fileIndex: filmIndex, mode: 'stream', path: 'film.bin', size: FILM_SIZE, temporary: true });
			// What a player does with an index at the end of the file: the tail before anything else.
			const tail = await range(session.sessionID, `bytes=${FILM_SIZE - 100_000}-`);
			expect(tail.status).toBe(206);
			expect(sha256(tail.body)).toBe(sha256(film.subarray(FILM_SIZE - 100_000)));
			// Only the tail and what follows a read were fetched so far, not the file.
			const early = await detail(nodes[1]!);
			expect(early.verifiedChunks).toBeGreaterThan(0);
			expect(early.verifiedChunks).toBeLessThan(10);
			const middle = await range(session.sessionID, `bytes=${5 * CHUNK_SIZE + 17}-${9 * CHUNK_SIZE + 3}`);
			expect(sha256(middle.body)).toBe(sha256(film.subarray(5 * CHUNK_SIZE + 17, 9 * CHUNK_SIZE + 4)));
			const whole = await range(session.sessionID);
			expect(whole.status).toBe(200);
			expect(sha256(whole.body)).toBe(sha256(film));
		},
		EVENT_TIMEOUT * 2
	);

	it('fetched the played file only, and without the token there is nothing to read', async () => {
		const state = await detail(nodes[1]!);
		const byPath = Object.fromEntries(state.files.map(file => [file.path, file.verifiedChunks]));
		expect(byPath['film.bin']).toBe(Math.ceil(FILM_SIZE / CHUNK_SIZE));
		expect(byPath['extra.bin']).toBe(0);
		expect(findFiles(getNodeDataDir(1), 'extra.bin')).toEqual([]);
		expect(nodes[1]!.getEventHistory('transfer.download:complete').filter(e => e.data.lishID === lishID)).toEqual([]);
		const noToken = await fetch(mediaURL(session.sessionID).replace(/\?token=.*/, ''));
		expect(noToken.status).toBe(401);
		await noToken.arrayBuffer();
		expect((await range('no-such-session')).status).toBe(404);
	});

	it(
		'kept by the user, the rest of the LISH is downloaded and the session keeps reading',
		async () => {
			const complete = nodes[1]!.waitForEvent('transfer.download:complete', (event: any) => event.lishID === lishID, EVENT_TIMEOUT);
			expect(await nodes[1]!.call<SuccessResponse>('media.setKeep', { lishID })).toEqual({ success: true });
			await complete;
			const state = await detail(nodes[1]!);
			expect(state.verifiedChunks).toBe(state.totalChunks);
			const [extraPath] = findFiles(getNodeDataDir(1), 'extra.bin');
			expect(extraPath).toBeDefined();
			expect(sha256(readFileSync(extraPath!))).toBe(sha256(extra));
			const head = await range(session.sessionID, 'bytes=0-9');
			expect(head.body.equals(film.subarray(0, 10))).toBe(true);
			expect(await nodes[1]!.call<SuccessResponse>('media.close', { sessionID: session.sessionID })).toEqual({ success: true });
			expect((await range(session.sessionID, 'bytes=0-9')).status).toBe(404);
		},
		EVENT_TIMEOUT * 2
	);
});
