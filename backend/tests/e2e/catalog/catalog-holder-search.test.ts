import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { ICatalogItemPage, ICatalogRole, ICatalogSyncStatus, LISHNetworkConfig } from '@shared';
import { getNodeDataDir, getNodeListenAddresses, getNodeLog, getNodeURL, nodeTransferProbe, startNodes, stopNodes } from '../helpers/node-manager.ts';
import { TestClient } from '../helpers/ws-test-client.ts';

/**
 * node0 founds the network and shares nothing, node1 holds a library item, node2 downloads it.
 * Both bootstrap on node0. The downloader cannot connect to the holder at all until the download
 * starts, and even then never dials it itself: only a connection the holder opens is accepted.
 * The holder knows the downloader's address, as from an earlier meeting.
 */
const FOUNDER = 0;
const HOLDER = 1;
const DOWNLOADER = 2;
const TIMEOUT = 60_000;
let nodes: TestClient[] = [];
let peerIDs: string[] = [];
let networkID = '';

async function waitFor<T>(what: string, read: () => Promise<T>, ok: (v: T) => boolean, timeout = TIMEOUT): Promise<T> {
	const deadline = Date.now() + timeout;
	for (;;) {
		const value = await read();
		if (ok(value)) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value)}`);
		await Bun.sleep(300);
	}
}

const isDialable = (a: string): boolean => a.startsWith('/ip4/') && !a.startsWith('/ip4/127.') && !a.startsWith('/ip4/0.0.0.0/') && !a.includes('/p2p-circuit') && /\/tcp\/[1-9]\d*(\/|$)/.test(a);

async function dialableAddress(i: number): Promise<string> {
	const list = await waitFor(
		`node${i} address`,
		async () => getNodeListenAddresses(i),
		addresses => addresses.some(isDialable)
	);
	return `${list.find(isDialable)!.split('/p2p/')[0]}/p2p/${peerIDs[i]}`;
}

const connectedPeers = async (i: number): Promise<string[]> => ((await nodes[i]!.call('lishnets.getPeers', { networkID })) as Array<{ peerID: string }>).map(peer => peer.peerID);

beforeAll(async () => {
	await startNodes(3);
	nodes = [0, 1, 2].map(i => new TestClient(getNodeURL(i)));
	for (const node of nodes) {
		await node.waitConnected();
		await node.subscribeAll();
	}
	peerIDs = await Promise.all(nodes.map(async node => (await node.call('lishnets.getNodeInfo')).peerID as string));
	await nodeTransferProbe(DOWNLOADER, 'block-peer', undefined, peerIDs[HOLDER]);
	const definition = await nodes[FOUNDER]!.call<LISHNetworkConfig>('lishnets.create', { network: { name: 'holder search e2e', description: '', bootstrapPeers: [] }, enabled: true });
	networkID = definition.networkID;
	const bootstrap = await dialableAddress(FOUNDER);
	for (const i of [HOLDER, DOWNLOADER]) {
		await nodes[i]!.call('lishnets.add', { network: { ...definition, enabled: true, localBootstrapPeers: [bootstrap] } });
		await waitFor(
			`node${i} membership`,
			() => nodes[i]!.call('lishnets.getStatus', { networkID }),
			(s: any) => s.connected >= 1
		);
	}
	await nodeTransferProbe(HOLDER, 'remember-address', undefined, await dialableAddress(DOWNLOADER));
}, 240_000);

afterAll(async () => {
	for (const node of nodes) node.destroy();
	await stopNodes();
}, 60_000);

describe('library download through the network search', () => {
	it('downloads an item from a holder the downloader has no connection to', async () => {
		await waitFor(
			'founder catalog writable',
			async () => {
				await nodes[FOUNDER]!.call('catalog.compare', { networkID });
				return nodes[FOUNDER]!.call<ICatalogSyncStatus>('catalog.status', { networkID });
			},
			status => status.writable
		);
		await nodes[FOUNDER]!.call('catalog.grant', { networkID, subject: peerIDs[HOLDER], role: 'publisher' });
		await waitFor(
			'holder publisher role',
			() => nodes[HOLDER]!.call<ICatalogRole[]>('catalog.roles', { networkID }),
			list => list.some(r => r.subject === peerIDs[HOLDER] && r.role === 'publisher')
		);
		await waitFor(
			'holder catalog writable',
			async () => {
				await nodes[HOLDER]!.call('catalog.compare', { networkID });
				return nodes[HOLDER]!.call<ICatalogSyncStatus>('catalog.status', { networkID });
			},
			status => status.writable
		);
		const dir = join(getNodeDataDir(HOLDER), 'sources', 'remote-item');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'remote-item.bin'), randomBytes(4096));
		const { lishID } = await nodes[HOLDER]!.call('lishs.createSigned', { dataPath: dir, name: 'remote-item', addToSharing: true, chunkSize: 1024, sign: true }, 120_000);
		await nodes[HOLDER]!.call('catalog.add', { networkID, lishID });
		await waitFor(
			'downloader sees the item',
			() => nodes[DOWNLOADER]!.call<ICatalogItemPage>('catalog.list', { networkID }),
			page => page.items.some(item => item.lishID === lishID)
		);

		// The precondition the test is about: the downloader reaches only the founder, who has no copy.
		expect(await connectedPeers(DOWNLOADER)).not.toContain(peerIDs[HOLDER]!);
		expect(await connectedPeers(DOWNLOADER)).toContain(peerIDs[FOUNDER]!);

		// From here the holder may dial the downloader; the downloader still cannot dial the holder.
		await nodeTransferProbe(DOWNLOADER, 'block-outbound', undefined, peerIDs[HOLDER]);
		const started = await nodes[DOWNLOADER]!.call('catalog.download', { networkID, lishID }, 120_000);
		expect(started).toEqual({ lishID, peerID: peerIDs[HOLDER] });
		expect(getNodeLog(DOWNLOADER)).toContain(`[Catalog] ${lishID.slice(0, 8)}: no connected peer offers it, searching the network`);
		const done = await waitFor(
			'download complete',
			() => nodes[DOWNLOADER]!.call('lishs.get', { lishID }),
			(detail: any) => detail && detail.totalChunks > 0 && detail.verifiedChunks === detail.totalChunks,
			120_000
		);
		expect(done.name).toBe('remote-item');
	}, 240_000);
});
