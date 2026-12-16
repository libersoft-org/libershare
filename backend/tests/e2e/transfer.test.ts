import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { startNodes, stopNodes, getNodeURL, getNodeDataDir, getNodeListenAddresses, nodeTransferProbe } from './helpers/node-manager.ts';
import { TestClient } from './helpers/ws-test-client.ts';
import { unverifiedLISHFromError } from '@shared';
import type { CreateLISHResponse, DownloadResponse, ILISHDetail, ILISHListResult, SuccessResponse } from '@shared';

/**
 * Real transfers between three isolated backend processes over the public API: node0 creates
 * and shares a LISH, node1 and node2 learn its manifest over P2P and download it. Every
 * scenario ends by comparing the downloaded bytes with the original.
 */

const EVENT_TIMEOUT = 60_000;
const PAYLOAD_SIZE = 2 * 1024 * 1024;
const CHUNK_SIZE = 64 * 1024;
const SMALL_FILE_COUNT = 200;
const NETWORK_ID = crypto.randomUUID();

let nodes: TestClient[] = [];
let lishID = '';
let seederPeerID = '';
let payloadHash = '';

function sha256(data: Uint8Array): string {
	return createHash('sha256').update(data).digest('hex');
}

/** The first file named `name` under `dir`, searched depth-first. */
function findFile(dir: string, name: string): string | null {
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) {
			const found = findFile(path, name);
			if (found) return found;
		} else if (entry === name) return path;
	}
	return null;
}

function downloadedHash(nodeIndex: number, name = 'payload.bin'): string {
	const path = findFile(join(getNodeDataDir(nodeIndex), 'storage', 'finished'), name);
	if (!path) throw new Error(`${name} not found on node${nodeIndex}`);
	if (name === 'payload.bin') {
		for (let i = 0; i < SMALL_FILE_COUNT; i++) expect(readFileSync(join(dirname(path), `small-${i}.txt`), 'utf8')).toBe(`small payload ${i}`);
	}
	return sha256(readFileSync(path));
}

/** Whether one of the node's finished downloads holds `path` as a folder. */
function downloadedFolder(nodeIndex: number, ...path: string[]): boolean {
	const finished = join(getNodeDataDir(nodeIndex), 'storage', 'finished');
	return readdirSync(finished).some(root => statSync(join(finished, root, ...path), { throwIfNoEntry: false })?.isDirectory() === true);
}

async function downloadState(node: TestClient, id: string): Promise<ILISHDetail> {
	const detail = await node.call<ILISHDetail | null>('lishs.get', { lishID: id });
	if (!detail) throw new Error(`Missing LISH ${id}`);
	return detail;
}

/**
 * Add a LISH the seeder shares, as a user who agrees to an unsigned one would: the node asks
 * first, holds the manifest it fetched, and adds exactly that one on a yes.
 */
async function addPeerLish(node: TestClient, id: string, timeout?: number): Promise<void> {
	const asked = await node.call('lishnets.addPeerLish', { lishID: id, peerID: seederPeerID, networkID: NETWORK_ID }, timeout).then(
		() => null,
		error => error
	);
	if (asked === null) return;
	const question = unverifiedLISHFromError(asked);
	if (question?.code !== 'LISH_UNSIGNED' || !question.token) throw asked;
	await node.call('lishs.answerUnverified', { token: question.token, accept: true }, timeout);
}

async function waitForVerification(node: TestClient, id: string): Promise<void> {
	await waitFor(
		'import verification',
		() => node.call<ILISHListResult>('lishs.list'),
		list => list.verifying !== id && !list.pendingVerification.includes(id)
	);
}

async function expectStoppedDownload(nodeIndex: number, id: string): Promise<ILISHDetail> {
	await nodeTransferProbe(nodeIndex, 'drain-downloads');
	const node = nodes[nodeIndex]!;
	const paused = await downloadState(node, id);
	expect(paused.verifiedChunks).toBeGreaterThan(0);
	expect(paused.verifiedChunks).toBeLessThan(paused.totalChunks);
	const deadline = Date.now() + 5000;
	do {
		await Bun.sleep(100);
		const current = await downloadState(node, id);
		expect(current.verifiedChunks).toBe(paused.verifiedChunks);
		expect(current.totalDownloadedBytes).toBe(paused.totalDownloadedBytes);
		expect(node.getEventHistory('transfer.download:complete').filter(e => e.data.lishID === id)).toEqual([]);
	} while (Date.now() < deadline);
	return paused;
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

beforeAll(async () => {
	await startNodes(3);
	nodes = [0, 1, 2].map(i => new TestClient(getNodeURL(i)));
	for (const node of nodes) {
		await node.waitConnected();
		await node.subscribeAll();
	}

	// node0: a random payload, shared as a LISH.
	const source = join(getNodeDataDir(0), 'source');
	mkdirSync(source, { recursive: true });
	const payload = randomBytes(PAYLOAD_SIZE);
	payloadHash = sha256(payload);
	writeFileSync(join(source, 'payload.bin'), payload);
	for (let i = 0; i < SMALL_FILE_COUNT; i++) writeFileSync(join(source, `small-${i}.txt`), `small payload ${i}`);
	({ lishID } = await nodes[0]!.call('lishs.create', { dataPath: source, name: 'e2e payload', addToSharing: true, chunkSize: CHUNK_SIZE }, 120_000));
	await waitForVerification(nodes[0]!, lishID);

	// One private network, bootstrapped from node0's bound address. Loopback would be simpler, but
	// the dial filter deliberately refuses 127.0.0.0/8 (a remote peer can never reach it).
	const network = (bootstrapPeers: string[]) => ({ network: { networkID: NETWORK_ID, name: 'e2e', description: '', bootstrapPeers, created: new Date().toISOString(), enabled: true } });
	await nodes[0]!.call('lishnets.add', network([]));
	const isDialable = (a: string): boolean => a.startsWith('/ip4/') && !a.startsWith('/ip4/127.') && !a.startsWith('/ip4/0.0.0.0/') && !a.includes('/p2p-circuit') && /\/tcp\/[1-9]\d*(\/|$)/.test(a);
	const info = await nodes[0]!.call('lishnets.getNodeInfo');
	seederPeerID = info.peerID;
	const dialable = async (i: number): Promise<string> => {
		const addresses = await waitFor(
			`node${i} addresses`,
			async () => getNodeListenAddresses(i),
			addresses => addresses.some(isDialable)
		);
		const nodeInfo = await nodes[i]!.call('lishnets.getNodeInfo');
		const address = addresses.find(isDialable)!;
		return address.includes('/p2p/') ? address : `${address}/p2p/${nodeInfo.peerID}`;
	};
	// node1 bootstraps from node0; node2 from both, as a network with two bootstrap peers
	// would — the second-seeder scenario needs node2 to reach node1 without node0's help.
	const bootstraps = [[await dialable(0)], [] as string[]];
	for (const [index, node] of [nodes[1]!, nodes[2]!].entries()) {
		if (index === 1) bootstraps[1] = [bootstraps[0]![0]!, await dialable(1)];
		await node.call('lishnets.add', network(bootstraps[index]!));
		await waitFor(
			'network membership',
			() => node.call('lishnets.getStatus', { networkID: NETWORK_ID }),
			(s: any) => s.connected >= 1,
			EVENT_TIMEOUT
		);
		// The manifest travels over P2P from the seeder; autoStartDownloading is off, so the
		// tests decide when each download starts.
		await addPeerLish(node, lishID, 60_000);
		await waitForVerification(node, lishID);
	}
}, 240_000);

afterAll(async () => {
	for (const node of nodes) node.destroy();
	await stopNodes();
}, 60_000);

describe('download from one seeder', () => {
	it(
		'downloads bytes from a signed local manifest without a prior import, then reuses the completed dataset',
		async () => {
			const seeder = nodes[0]!;
			const reader = nodes[1]!;
			const filename = 'signed-payload.bin';
			const source = join(getNodeDataDir(0), filename);
			const payload = randomBytes(2 * CHUNK_SIZE + 1);
			writeFileSync(source, payload);
			const lishPath = join(getNodeDataDir(1), 'signed.lish');
			const created = await seeder.call<CreateLISHResponse>('lishs.createSigned', { dataPath: source, lishFile: lishPath, addToSharing: true, chunkSize: CHUNK_SIZE, sign: true });
			expect(created.publisher).toBe(seederPeerID);
			const id = created.lishID;
			await waitForVerification(seeder, id);
			expect(await reader.call('lishs.get', { lishID: id })).toBeNull();
			const complete = reader.waitForEvent('transfer.download:complete', (event: any) => event.lishID === id, EVENT_TIMEOUT);
			const download = await reader.call<DownloadResponse>('transfer.download', { lishPath, networkID: NETWORK_ID });
			await complete;
			expect(readFileSync(join(download.downloadDir, filename))).toEqual(payload);
			expect(await downloadState(reader, id)).toMatchObject({ publisher: seederPeerID, verifiedChunks: 3, totalChunks: 3 });

			const completeAgain = reader.waitForEvent('transfer.download:complete', (event: any) => event.lishID === id, EVENT_TIMEOUT);
			expect(await reader.call<DownloadResponse>('transfer.download', { lishPath, networkID: NETWORK_ID })).toEqual(download);
			await completeAgain;
			expect(readFileSync(join(download.downloadDir, filename))).toEqual(payload);
		},
		EVENT_TIMEOUT * 2
	);

	it(
		'node1 downloads the whole LISH from node0 with progress, and the bytes match',
		async () => {
			// A fast local transfer may report its only non-zero progress with the peer already gone.
			const progress = nodes[1]!.waitForEvent('transfer.download:progress', (d: any) => d.lishID === lishID && d.downloadedChunks > 0, EVENT_TIMEOUT);
			const complete = nodes[1]!.waitForEvent('transfer.download:complete', (d: any) => d.lishID === lishID, EVENT_TIMEOUT * 2);
			expect(await nodes[1]!.call<SuccessResponse>('transfer.enableDownload', { lishID })).toEqual({ success: true });
			const first = await progress;
			expect(first.totalChunks).toBe(PAYLOAD_SIZE / CHUNK_SIZE + SMALL_FILE_COUNT);
			await complete;
			expect(downloadedHash(1)).toBe(payloadHash);
		},
		EVENT_TIMEOUT * 3
	);
});

describe('download from a second seeder, paused and resumed', () => {
	it(
		'with node0 not uploading, node2 gets every chunk from node1 across a pause',
		async () => {
			const seederReady = nodes[1]!.waitForEvent('transfer.download:complete', (d: any) => d.lishID === lishID, EVENT_TIMEOUT * 2);
			await nodes[1]!.call('transfer.enableDownload', { lishID });
			await seederReady;
			expect(downloadedHash(1)).toBe(payloadHash);
			// node0 stops serving: whatever node2 receives must come from node1.
			await nodes[0]!.call('transfer.disableUpload', { lishID });
			// Slow node1 down so the pause lands in the middle of the transfer.
			await nodes[1]!.call('settings.set', { path: 'network.maxUploadSpeed', value: 128 });

			nodes[2]!.clearHistory();
			await nodeTransferProbe(2, 'hold-second-write', lishID);
			expect(await nodes[2]!.call<SuccessResponse>('transfer.enableDownload', { lishID })).toEqual({ success: true });
			const started = await waitFor(
				'partial download',
				() => downloadState(nodes[2]!, lishID),
				state => state.verifiedChunks > 0,
				EVENT_TIMEOUT
			);
			expect(started.verifiedChunks).toBeLessThan(started.totalChunks);
			await nodeTransferProbe(2, 'wait-write-held', lishID);

			const disabled = nodes[2]!.waitForEvent('transfer.download:disabled', (d: any) => d.lishID === lishID, EVENT_TIMEOUT);
			await nodes[2]!.call('transfer.disableDownload', { lishID });
			await disabled;
			const pauseCheck = expectStoppedDownload(2, lishID);
			// Keep the second real write pending beyond the former one-second grace period.
			await Bun.sleep(1500);
			await nodeTransferProbe(2, 'release-write', lishID);
			const paused = await pauseCheck;

			// No completion was accepted during the pause; only the resumed transfer may finish.
			nodes[2]!.clearHistory();
			// The only seeder still rate-limits its HAVE replies for a minute after the first WANT.
			const complete = nodes[2]!.waitForEvent('transfer.download:complete', (d: any) => d.lishID === lishID, 20_000);
			await nodes[2]!.call('transfer.enableDownload', { lishID });
			await nodes[1]!.call('settings.set', { path: 'network.maxUploadSpeed', value: 0 });
			await complete;
			const finished = await downloadState(nodes[2]!, lishID);
			expect(finished.verifiedChunks).toBe(finished.totalChunks);
			expect(finished.verifiedChunks).toBeGreaterThan(paused.verifiedChunks);
			expect(downloadedHash(2)).toBe(payloadHash);
			await nodes[0]!.call('transfer.enableUpload', { lishID });
		},
		EVENT_TIMEOUT * 4
	);
});

describe('active transfers', () => {
	it(
		'changes a running upload to inactive and stops sending chunks',
		async () => {
			const source = join(getNodeDataDir(0), 'upload-source');
			mkdirSync(source);
			const payload = randomBytes(PAYLOAD_SIZE);
			writeFileSync(join(source, 'upload.bin'), payload);
			const { lishID: uploadID } = await nodes[0]!.call('lishs.create', { dataPath: source, name: 'upload pause', addToSharing: true, chunkSize: CHUNK_SIZE });
			await waitFor(
				'seeder verification',
				() => nodes[0]!.call<ILISHListResult>('lishs.list'),
				list => list.verifying !== uploadID && !list.pendingVerification.includes(uploadID) && list.uploadEnabled.includes(uploadID)
			);
			await nodes[0]!.call('settings.set', { path: 'network.maxUploadSpeed', value: 128 });
			await addPeerLish(nodes[2]!, uploadID);
			await waitForVerification(nodes[2]!, uploadID);
			nodes[2]!.clearHistory();
			expect(await nodes[2]!.call<SuccessResponse>('transfer.enableDownload', { lishID: uploadID })).toEqual({ success: true });
			const activeUploads = () => nodes[0]!.call<Array<{ lishID: string; type: string; peers: number }>>('transfer.getActiveTransfers');
			await waitFor('active upload', activeUploads, transfers => transfers.some(t => t.lishID === uploadID && t.type === 'uploading' && t.peers > 0));
			const started = await waitFor(
				'partial download',
				() => downloadState(nodes[2]!, uploadID),
				state => state.verifiedChunks > 0,
				EVENT_TIMEOUT
			);
			expect(started.verifiedChunks).toBeLessThan(started.totalChunks);

			await nodes[0]!.call('transfer.disableUpload', { lishID: uploadID });
			expect((await activeUploads()).filter(t => t.lishID === uploadID && t.type === 'uploading')).toEqual([]);
			const list = await nodes[0]!.call<ILISHListResult>('lishs.list');
			expect(list.uploadEnabled).not.toContain(uploadID);
			await expectStoppedDownload(2, uploadID);

			nodes[2]!.clearHistory();
			// A manual search must reach the returning source before its minute-long HAVE cooldown ends.
			const complete = nodes[2]!.waitForEvent('transfer.download:complete', (d: any) => d.lishID === uploadID, 20_000);
			await nodes[0]!.call('transfer.enableUpload', { lishID: uploadID });
			await nodes[0]!.call('settings.set', { path: 'network.maxUploadSpeed', value: 0 });
			await nodes[2]!.call('transfer.findPeers', { lishID: uploadID });
			await complete;
			expect(downloadedHash(2, 'upload.bin')).toBe(sha256(payload));
		},
		EVENT_TIMEOUT * 3
	);
});

describe('a LISH that holds only folders', () => {
	it(
		'is created, shared and downloaded as complete without a chunk, also from a placeholder that has to ask for the manifest',
		async () => {
			const source = join(getNodeDataDir(0), 'folders-source');
			mkdirSync(join(source, 'Saves'), { recursive: true });
			mkdirSync(join(source, 'Mods', 'Maps'), { recursive: true });
			const { lishID: foldersID } = await nodes[0]!.call('lishs.create', { dataPath: source, name: 'folders only', addToSharing: true, chunkSize: CHUNK_SIZE });
			await waitFor(
				'seeder verification',
				() => nodes[0]!.call<ILISHListResult>('lishs.list'),
				list => list.verifying !== foldersID && !list.pendingVerification.includes(foldersID) && list.uploadEnabled.includes(foldersID)
			);

			// node2 takes the manifest from the seeder's list first, as picking it in the UI does.
			await addPeerLish(nodes[2]!, foldersID);
			await waitForVerification(nodes[2]!, foldersID);
			nodes[2]!.clearHistory();
			const complete = nodes[2]!.waitForEvent('transfer.download:complete', (d: any) => d.lishID === foldersID, EVENT_TIMEOUT);
			expect(await nodes[2]!.call<SuccessResponse>('transfer.enableDownload', { lishID: foldersID })).toEqual({ success: true });
			await complete;
			expect(downloadedFolder(2, 'Saves')).toBe(true);
			expect(downloadedFolder(2, 'Mods', 'Maps')).toBe(true);
			const detail = await downloadState(nodes[2]!, foldersID);
			expect([detail.fileCount, detail.directoryCount, detail.totalChunks]).toEqual([0, 3, 0]);
			// Complete on record now: enabling again starts nothing and reports no second completion.
			nodes[2]!.clearHistory();
			expect(await nodes[2]!.call<SuccessResponse>('transfer.enableDownload', { lishID: foldersID })).toEqual({ success: true });
			await Bun.sleep(1000);
			expect(nodes[2]!.getEventHistory('transfer.download:complete').filter(e => e.data.lishID === foldersID)).toEqual([]);

			// node1 knows only the ID: it has to find a seeder and ask for the manifest, the case that used to ask forever.
			const placeholder = { id: foldersID, name: 'folders only', created: new Date().toISOString(), chunkSize: CHUNK_SIZE, checksumAlgo: 'sha256' };
			await nodes[1]!.call('lishs.importFromJSON', { json: JSON.stringify(placeholder), downloadPath: join(getNodeDataDir(1), 'storage', 'finished'), acceptUnverified: true });
			await waitForVerification(nodes[1]!, foldersID);
			nodes[1]!.clearHistory();
			const fetched = nodes[1]!.waitForEvent('transfer.download:complete', (d: any) => d.lishID === foldersID, EVENT_TIMEOUT);
			expect(await nodes[1]!.call<SuccessResponse>('transfer.enableDownload', { lishID: foldersID })).toEqual({ success: true });
			await fetched;
			expect(downloadedFolder(1, 'Saves')).toBe(true);
			expect(downloadedFolder(1, 'Mods', 'Maps')).toBe(true);
		},
		EVENT_TIMEOUT * 3
	);
});
