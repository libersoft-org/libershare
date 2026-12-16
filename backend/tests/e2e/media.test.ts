import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { startNodes, stopNodes, getNodeURL, getNodeDataDir, getNodeListenAddresses, nodeTransferProbe } from './helpers/node-manager.ts';
import { TestClient } from './helpers/ws-test-client.ts';
import { ErrorCodes, unverifiedLISHFromError } from '@shared';
import type { ILISHDetail, ILISHListResult, MediaSessionInfo, MediaSessionStatus, SuccessResponse } from '@shared';

/**
 * Playing over HTTP ranges between two isolated backend processes: node0 shares a LISH of two
 * files, node1 knows only its manifest. A media session on node1 must hand out exactly the bytes
 * node0 holds while it fetches them, fetch nothing it was not asked for, and turn into an
 * ordinary download when the user keeps the data.
 */

const EVENT_TIMEOUT = 60_000;
const CHUNK_SIZE = 64 * 1024;
// Keep the middle outside the two 2 MiB edges prefetched as soon as playback opens.
const FILM_SIZE = 96 * CHUNK_SIZE + 1234;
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
	await addManifest(lishID);
	filmIndex = (await detail(nodes[1]!)).files.findIndex(file => file.path === 'film.bin');
}, 240_000);

async function addManifest(lishID: string): Promise<void> {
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
}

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
			// How much of either edge has arrived depends on the network. The middle must still be missing.
			const start = 46 * CHUNK_SIZE + 17;
			const end = 50 * CHUNK_SIZE + 4;
			const { stored } = await nodes[1]!.call<MediaSessionStatus>('media.status', { sessionID: session.sessionID });
			expect(stored.some(([from, to]) => from <= FILM_SIZE - 100_000 && to === FILM_SIZE)).toBe(true);
			expect(stored.some(([from, to]) => from < end && to > start)).toBe(false);
			const middle = await range(session.sessionID, `bytes=${start}-${end - 1}`);
			expect(sha256(middle.body)).toBe(sha256(film.subarray(start, end)));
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

	it(
		'keeps a paused range waiting and serves the original bytes after repeated resume requests',
		async () => {
			const [source, client] = [nodes[0]!, nodes[1]!];
			const path = join(getNodeDataDir(0), 'pause.bin');
			const payload = randomBytes(FILM_SIZE);
			writeFileSync(path, payload);
			const { lishID } = await source.call('lishs.create', { dataPath: path, name: 'pause', addToSharing: true, chunkSize: CHUNK_SIZE });
			await waitForVerification(source, lishID);
			await addManifest(lishID);
			await client.subscribe(['media:stalled']);
			const open = (mode: 'stream' | 'save') => client.call<MediaSessionInfo>('media.open', { lishID, fileIndex: 0, mode });
			const { sessionID } = await open('stream');
			expect((await range(sessionID, 'bytes=-1')).body.equals(payload.subarray(-1))).toBe(true);
			const pause = () => client.call<SuccessResponse>('transfer.disableDownload', { lishID });
			expect(await pause()).toEqual({ success: true });
			await nodeTransferProbe(1, 'drain-downloads');
			const state = () => client.call<ILISHDetail>('lishs.get', { lishID });
			const paused = await state();
			expect(paused.verifiedChunks).toBeGreaterThan(0);
			expect(paused.verifiedChunks).toBeLessThan(paused.totalChunks);
			await expect(open('stream')).rejects.toMatchObject({ code: ErrorCodes.MEDIA_DOWNLOAD_PAUSED });
			const offset = 48 * CHUNK_SIZE - 13;
			const waiting = range(sessionID, `bytes=${offset}-${offset + 31}`);
			const stalled = (paused: boolean) => client.waitForEvent('media:stalled', event => event.sessionID === sessionID && event.stalled && !!event.paused === paused);
			await stalled(true);
			expect((await range(sessionID, 'bytes=-1')).body.equals(payload.subarray(-1))).toBe(true);
			expect(await client.call('media.status', { sessionID })).toMatchObject({ state: 'stalled', canFetch: false });
			expect((await state()).verifiedChunks).toBe(paused.verifiedChunks);
			// Save resumes the transfer. With the source offline the same read still waits, for a different reason.
			await source.call('transfer.disableUpload', { lishID });
			client.clearHistory();
			const saved = await open('save');
			expect(saved).toMatchObject({ mode: 'save', temporary: false });
			await stalled(false);
			await client.call('media.close', { sessionID: saved.sessionID });
			expect(await pause()).toEqual({ success: true });
			await stalled(true);
			await source.call('transfer.enableUpload', { lishID });
			await expect(open('stream')).rejects.toMatchObject({ code: ErrorCodes.MEDIA_DOWNLOAD_PAUSED });
			expect((await state()).verifiedChunks).toBe(paused.verifiedChunks);
			const resume = () => client.call<SuccessResponse>('transfer.enableDownload', { lishID });
			expect(await Promise.all([resume(), resume()])).toEqual([{ success: true }, { success: true }]);
			const response = await waiting;
			expect(response.status).toBe(206);
			expect(response.body.equals(payload.subarray(offset, offset + 32))).toBe(true);
			await client.waitForEvent('media:stalled', event => event.sessionID === sessionID && !event.stalled);
			expect(await client.call('media.status', { sessionID })).toMatchObject({ state: 'ready' });
			await client.call('media.close', { sessionID });
			await client.waitForEvent('transfer.download:complete', event => event.lishID === lishID, EVENT_TIMEOUT);
			expect(sha256(readFileSync(findFiles(getNodeDataDir(1), 'pause.bin')[0]!))).toBe(sha256(payload));
		},
		EVENT_TIMEOUT * 2
	);
});
