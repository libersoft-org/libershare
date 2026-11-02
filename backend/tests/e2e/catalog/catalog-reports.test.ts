import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { ICatalogReports, ICatalogRole, ICatalogSyncStatus, LISHNetworkConfig } from '@shared';
import { getNodeDataDir, getNodeListenAddresses, getNodeURL, restartNode, startNodes, stopNode, stopNodes } from '../helpers/node-manager.ts';
import { TestClient } from '../helpers/ws-test-client.ts';

const TIMEOUT = 90_000;
const FOUNDER = 0;
const MODERATOR = 1;
const REPORTER = 2;
const BYSTANDER = 3;
let nodes: TestClient[] = [];
let peerIDs: string[] = [];
let networkID = '';
let itemID = '';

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

/** Dialable address of node `i`, with its Peer ID. */
async function addressOf(i: number): Promise<string> {
	const list = await waitFor(
		`node${i} address`,
		async () => getNodeListenAddresses(i),
		addresses => addresses.some(isDialable)
	);
	return `${list.find(isDialable)!.split('/p2p/')[0]}/p2p/${peerIDs[i]}`;
}

async function connect(i: number): Promise<void> {
	nodes[i] = new TestClient(getNodeURL(i));
	await nodes[i]!.waitConnected();
	await nodes[i]!.subscribeAll();
}

const reports = (i: number): Promise<ICatalogReports> => nodes[i]!.call<ICatalogReports>('catalog.reports', { networkID });
const roles = (i: number): Promise<ICatalogRole[]> => nodes[i]!.call<ICatalogRole[]>('catalog.roles', { networkID });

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

beforeAll(async () => {
	await startNodes(4);
	nodes = [];
	for (let i = 0; i < 4; i++) await connect(i);
	peerIDs = await Promise.all(nodes.map(async node => (await node.call('lishnets.getNodeInfo')).peerID as string));
	const definition = await nodes[FOUNDER]!.call<LISHNetworkConfig>('lishnets.create', { network: { name: 'catalog reports e2e', description: '', bootstrapPeers: [] }, enabled: true });
	networkID = definition.networkID;
	const addresses = await Promise.all([0, 1, 2, 3].map(addressOf));
	// Every node dials every other one, so each sees all of them as members of the topic.
	for (const i of [MODERATOR, REPORTER, BYSTANDER]) {
		await nodes[i]!.call('lishnets.add', { network: { ...definition, enabled: true, localBootstrapPeers: addresses.filter((_, j) => j !== i) } });
		await waitFor(
			`node${i} membership`,
			() => nodes[i]!.call('lishnets.getStatus', { networkID }),
			(s: any) => s.connected >= 1
		);
	}

	await writable(FOUNDER);
	await nodes[FOUNDER]!.call('catalog.grant', { networkID, subject: peerIDs[MODERATOR], role: 'moderator' });
	await nodes[FOUNDER]!.call('catalog.grant', { networkID, subject: peerIDs[REPORTER], role: 'publisher' });
	await nodes[FOUNDER]!.call('catalog.grant', { networkID, subject: peerIDs[BYSTANDER], role: 'publisher' });
	const dir = join(getNodeDataDir(FOUNDER), 'sources', 'reported');
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'reported.bin'), randomBytes(2048));
	itemID = (await nodes[FOUNDER]!.call('lishs.create', { dataPath: dir, name: 'reported', addToSharing: true, chunkSize: 1024 }, 120_000)).lishID as string;
	await nodes[FOUNDER]!.call('catalog.add', { networkID, lishID: itemID });
	for (const i of [MODERATOR, REPORTER, BYSTANDER]) {
		await waitFor(
			`node${i} sees the roles and the item`,
			async () => ({ roles: await roles(i), item: await nodes[i]!.call('catalog.get', { networkID, lishID: itemID }) }),
			state => state.item !== null && [MODERATOR, REPORTER, BYSTANDER].every(j => state.roles.some(r => r.subject === peerIDs[j]))
		);
	}
	await writable(REPORTER);
}, 300_000);

afterAll(async () => {
	for (const node of nodes) node.destroy();
	await stopNodes();
}, 60_000);

describe('catalog reports between four nodes', () => {
	it('delivers a report to the founder and the moderator, and to nobody else', async () => {
		const sent = await nodes[REPORTER]!.call<{ id: string; deliveries: Array<{ recipient: string }> }>('catalog.report', { networkID, lishID: itemID, reason: 'The archive contains malware.' });
		expect(sent.deliveries.map(d => d.recipient).sort()).toEqual([peerIDs[FOUNDER]!, peerIDs[MODERATOR]!].sort());
		for (const i of [FOUNDER, MODERATOR]) {
			const inbox = (
				await waitFor(
					`node${i} inbox`,
					() => reports(i),
					r => r.inbox.length > 0
				)
			).inbox;
			expect(inbox).toHaveLength(1);
			expect(inbox[0]).toMatchObject({ id: sent.id, reporter: peerIDs[REPORTER], lishID: itemID, itemName: 'reported', reason: 'The archive contains malware.' });
		}
		const outbox = await waitFor(
			'reporter delivery state',
			() => reports(REPORTER),
			r => r.outbox[0]?.deliveries.every(d => d.state === 'delivered') === true
		);
		expect(outbox.outbox[0]!.deliveries).toHaveLength(2);
		expect((await reports(BYSTANDER)).inbox).toHaveLength(0);
		expect((await reports(REPORTER)).inbox).toHaveLength(0);
	}, 120_000);

	it('delivers to a recipient that was down once it is back', async () => {
		await stopNode(MODERATOR);
		const sent = await nodes[REPORTER]!.call<{ id: string }>('catalog.report', { networkID, lishID: itemID, reason: 'Wrong content under this name.' });
		const failed = await waitFor(
			'failed first attempt',
			() => reports(REPORTER),
			r => (r.outbox.find(o => o.id === sent.id)?.deliveries.find(d => d.recipient === peerIDs[MODERATOR])?.attempts ?? 0) >= 1
		);
		const pending = failed.outbox.find(o => o.id === sent.id)!.deliveries;
		expect(pending.find(d => d.recipient === peerIDs[MODERATOR])).toMatchObject({ state: 'pending' });
		expect(pending.find(d => d.recipient === peerIDs[FOUNDER])!.state).toBe('delivered');

		nodes[MODERATOR]!.destroy();
		await restartNode(MODERATOR);
		await connect(MODERATOR);
		const delivered = await waitFor(
			'delivery after the recipient is back',
			() => reports(REPORTER),
			r => r.outbox.find(o => o.id === sent.id)?.deliveries.every(d => d.state === 'delivered') === true,
			150_000
		);
		expect(delivered.outbox.find(o => o.id === sent.id)!.deliveries.find(d => d.recipient === peerIDs[MODERATOR])!.attempts).toBeGreaterThan(1);
		const inbox = (await reports(MODERATOR)).inbox;
		expect(inbox.map(r => r.id)).toContain(sent.id);
		expect(inbox.find(r => r.id === sent.id)!.reason).toBe('Wrong content under this name.');
	}, 280_000);
});
