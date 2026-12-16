import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { unverifiedLISHFromError, type ICatalogItemPage, type ICatalogRole, type ICatalogSyncStatus, type LISHNetworkConfig } from '@shared';
import { getNodeDataDir, getNodeListenAddresses, getNodeURL, startNodes, stopNodes } from '../helpers/node-manager.ts';
import { TestClient } from '../helpers/ws-test-client.ts';

const TIMEOUT = 60_000;
let nodes: TestClient[] = [];
let peerIDs: string[] = [];
let networkID = '';
let definition: LISHNetworkConfig;

async function waitFor<T>(what: string, read: () => Promise<T>, ok: (v: T) => boolean, timeout = TIMEOUT): Promise<T> {
	const deadline = Date.now() + timeout;
	for (;;) {
		const value = await read();
		if (ok(value)) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value)}`);
		await Bun.sleep(300);
	}
}

/** A fresh LISH on node `i` with one random file. */
async function createLISH(i: number, name: string): Promise<string> {
	const dir = join(getNodeDataDir(i), 'sources', name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${name}.bin`), randomBytes(4096));
	const { lishID } = await nodes[i]!.call('lishs.create', { dataPath: dir, name, addToSharing: true, chunkSize: 1024 }, 120_000);
	return lishID as string;
}

async function writable(i: number): Promise<void> {
	await waitFor(
		`node${i} catalog writable`,
		async () => {
			await nodes[i]!.call('catalog.compare', { networkID });
			return nodes[i]!.call<ICatalogSyncStatus>('catalog.status', { networkID });
		},
		status => status.writable
	);
}

const items = (i: number): Promise<ICatalogItemPage> => nodes[i]!.call<ICatalogItemPage>('catalog.list', { networkID });
const roles = (i: number): Promise<ICatalogRole[]> => nodes[i]!.call<ICatalogRole[]>('catalog.roles', { networkID });
const summary = async (i: number) => ({ roles: (await roles(i)).map(r => `${r.subject}:${r.role}`).sort(), items: (await items(i)).items.map(item => `${item.lishID}:${item.name}:${item.owner}`).sort() });

beforeAll(async () => {
	await startNodes(3);
	nodes = [0, 1, 2].map(i => new TestClient(getNodeURL(i)));
	for (const node of nodes) {
		await node.waitConnected();
		await node.subscribeAll();
	}
	peerIDs = await Promise.all(nodes.map(async node => (await node.call('lishnets.getNodeInfo')).peerID as string));
	// node0 founds the network; the others join its definition with node0 as their own bootstrap.
	definition = await nodes[0]!.call<LISHNetworkConfig>('lishnets.create', { network: { name: 'catalog e2e', description: '', bootstrapPeers: [] }, enabled: true });
	networkID = definition.networkID;
	const isDialable = (a: string): boolean => a.startsWith('/ip4/') && !a.startsWith('/ip4/127.') && !a.startsWith('/ip4/0.0.0.0/') && !a.includes('/p2p-circuit') && /\/tcp\/[1-9]\d*(\/|$)/.test(a);
	const address = await waitFor(
		'node0 address',
		async () => getNodeListenAddresses(0),
		list => list.some(isDialable)
	);
	const bootstrap = `${address.find(isDialable)!.split('/p2p/')[0]}/p2p/${peerIDs[0]}`;
	for (const i of [1, 2]) {
		await nodes[i]!.call('lishnets.add', { network: { ...definition, enabled: true, bootstrapPeers: [bootstrap] } });
		await waitFor(
			`node${i} membership`,
			() => nodes[i]!.call('lishnets.getStatus', { networkID }),
			(s: any) => s.connected >= 1
		);
	}
}, 240_000);

afterAll(async () => {
	for (const node of nodes) node.destroy();
	await stopNodes();
}, 60_000);

describe('network definition', () => {
	it('accepts a copy with another name, but not one that names another owner under the same ID', async () => {
		const copy = { v: 1, networkID, owner: definition.owner, salt: definition.salt, name: 'edited', bootstrapPeers: [], created: definition.created };
		expect((await nodes[2]!.call('lishnets.parseFromJSON', { json: JSON.stringify(copy) }))[0]).toMatchObject({ networkID, name: 'edited' });
		const otherOwner = (await nodes[2]!.call('lishnets.getNodeInfo')).peerID as string;
		await expect(nodes[2]!.call('lishnets.parseFromJSON', { json: JSON.stringify({ ...copy, owner: otherOwner }) })).rejects.toThrow(/NETWORK_ID_MISMATCH/);
	});
});

describe('catalog replication between three nodes', () => {
	it('replicates grants, items and revocations to every node, which all end in the same state', async () => {
		await writable(0);
		await nodes[0]!.call('catalog.grant', { networkID, subject: peerIDs[1], role: 'publisher' });
		const ownItem = await createLISH(0, 'founder-item');
		await nodes[0]!.call('catalog.add', { networkID, lishID: ownItem, metadata: { tags: ['e2e'] } });

		// node1 learns its role (gossip or the next comparison) and publishes.
		await waitFor(
			'node1 publisher role',
			() => roles(1),
			list => list.some(r => r.subject === peerIDs[1] && r.role === 'publisher')
		);
		await writable(1);
		const published = await createLISH(1, 'publisher-item');
		await nodes[1]!.call('catalog.add', { networkID, lishID: published });
		for (const i of [0, 2])
			await waitFor(
				`node${i} sees the published item`,
				() => items(i),
				page => page.items.some(item => item.lishID === published && item.owner === peerIDs[1])
			);

		// A publisher may not touch someone else's item.
		await expect(nodes[1]!.call('catalog.update', { networkID, lishID: ownItem, metadata: { name: 'hijacked' } })).rejects.toThrow(/CATALOG_NOT_ALLOWED/);

		// Revocation reaches node1; its next write is refused before anything is signed.
		await nodes[0]!.call('catalog.revoke', { networkID, subject: peerIDs[1], role: 'publisher' });
		await waitFor(
			'node1 loses the role',
			() => roles(1),
			list => !list.some(r => r.subject === peerIDs[1] && r.role === 'publisher')
		);
		const late = await createLISH(1, 'late-item');
		await writable(1);
		await expect(nodes[1]!.call('catalog.add', { networkID, lishID: late })).rejects.toThrow(/CATALOG_NOT_ALLOWED/);

		// What was published before the revocation stays; the founder moderates it away.
		await nodes[0]!.call('catalog.delete', { networkID, lishID: published });
		const expected = await summary(0);
		expect(expected.items).toEqual([`${ownItem}:founder-item:${peerIDs[0]}`]);
		for (const i of [1, 2])
			await waitFor(
				`node${i} converges`,
				() => summary(i),
				state => JSON.stringify(state) === JSON.stringify(expected)
			);
		// A manual recompute from the whole log lands exactly where the incremental updates did.
		await nodes[2]!.call('catalog.rebuild', { networkID });
		expect(await summary(2)).toEqual(expected);
	}, 240_000);

	it('finds items by full-text search and refuses a second add of a live item', async () => {
		const found = await nodes[2]!.call<ICatalogItemPage>('catalog.list', { networkID, query: 'founder' });
		expect(found.items.map(item => item.name)).toEqual(['founder-item']);
		const ownItem = found.items[0]!.lishID;
		await expect(nodes[0]!.call('catalog.add', { networkID, lishID: ownItem })).rejects.toThrow(/CATALOG_ITEM_EXISTS/);
	}, 60_000);

	it('downloads a library item from the node that shares it, with the pinned manifest', async () => {
		const found = await nodes[2]!.call<ICatalogItemPage>('catalog.list', { networkID, query: 'founder' });
		const item = found.items[0]!;
		// The item is unsigned, so the node asks first; it holds the manifest it fetched and adds exactly that one on a yes.
		const asked = unverifiedLISHFromError(
			await nodes[2]!.call('catalog.download', { networkID, lishID: item.lishID }, 120_000).then(
				() => null,
				error => error
			)
		);
		expect(asked).toMatchObject({ code: 'LISH_UNSIGNED', checks: { signed: false } });
		const started = await nodes[2]!.call('lishs.answerUnverified', { token: asked!.token, accept: true }, 120_000);
		expect(started.lishID).toBe(item.lishID);
		const done = await waitFor(
			'download complete',
			() => nodes[2]!.call('lishs.get', { lishID: item.lishID }),
			(detail: any) => detail && detail.totalChunks > 0 && detail.verifiedChunks === detail.totalChunks,
			120_000
		);
		expect(done.name).toBe('founder-item');
		expect(await nodes[2]!.call<unknown>('catalog.download', { networkID, lishID: item.lishID })).toEqual({ lishID: item.lishID, alreadyHave: true });
	}, 180_000);

	it('serves an item image unchanged to other nodes, which verify and keep it', async () => {
		// Larger than one chunk and not decodable, only marked as WebP by its first bytes: the bytes travel as they are.
		const original = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), randomBytes(700 * 1024)]);
		const data = original.toString('base64');
		await expect(nodes[0]!.call('catalog.addImage', { networkID, data: randomBytes(4096).toString('base64'), mime: 'image/png', width: 1, height: 1 })).rejects.toThrow(/CATALOG_IMAGE_UNSUPPORTED/);
		const found = await nodes[0]!.call<ICatalogItemPage>('catalog.list', { networkID, query: 'founder' });
		const item = found.items[0]!;
		await expect(nodes[0]!.call('catalog.update', { networkID, lishID: item.lishID, metadata: { images: [{ hash: 'sha256:' + '0'.repeat(64), mime: 'image/png', size: 1, width: 1, height: 1 }] } })).rejects.toThrow(/CATALOG_IMAGE_NOT_FOUND/);
		const ref = await nodes[0]!.call('catalog.addImage', { networkID, data, mime: 'image/x-test', width: 640, height: 360 });
		await nodes[0]!.call('catalog.update', { networkID, lishID: item.lishID, metadata: { images: [ref] } });
		for (const i of [1, 2]) {
			await waitFor(
				`node${i} sees the image`,
				() => items(i),
				page => page.items.some(entry => entry.images?.[0]?.hash === ref.hash)
			);
			const image = await nodes[i]!.call('catalog.image', { networkID, hash: ref.hash }, 60_000);
			expect(image).toEqual({ hash: ref.hash, mime: 'image/webp', size: original.byteLength, data });
		}
		// node1 kept its verified copy and now serves it to its own peers as well.
		expect(await nodes[1]!.call('catalog.image', { networkID, hash: ref.hash })).toMatchObject({ size: original.byteLength });
	}, 120_000);

	it('replicates custom categories, and an item falls back to its automatic category when its category is deleted', async () => {
		const found = await nodes[0]!.call<ICatalogItemPage>('catalog.list', { networkID, query: 'founder' });
		const item = found.items[0]!;
		const category = await nodes[0]!.call<{ id: string; name: string }>('catalog.createCategory', { networkID, name: 'Films' });
		await nodes[0]!.call('catalog.update', { networkID, lishID: item.lishID, metadata: { category: category.id } });
		await nodes[0]!.call('catalog.renameCategory', { networkID, id: category.id, name: 'Movies' });
		for (const i of [1, 2]) {
			await waitFor(
				`node${i} sees the renamed category`,
				() => nodes[i]!.call<Array<{ id: string; name: string }>>('catalog.categories', { networkID }),
				list => JSON.stringify(list) === JSON.stringify([{ id: category.id, name: 'Movies' }])
			);
			await waitFor(
				`node${i} sees the item filed under it`,
				() => nodes[i]!.call<{ category?: string }>('catalog.get', { networkID, lishID: item.lishID }),
				entry => entry.category === category.id
			);
		}
		await nodes[0]!.call('catalog.deleteCategory', { networkID, id: category.id });
		for (const i of [1, 2])
			await waitFor(
				`node${i} drops the category and falls back`,
				() => nodes[i]!.call<{ category?: string; contentType?: string }>('catalog.get', { networkID, lishID: item.lishID }),
				entry => entry.category === undefined && entry.contentType === item.contentType
			);
		expect(await nodes[2]!.call<unknown[]>('catalog.categories', { networkID })).toEqual([]);
	}, 120_000);
});
