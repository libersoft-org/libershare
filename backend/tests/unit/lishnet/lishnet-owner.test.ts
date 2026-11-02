import { beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Mutex } from 'async-mutex';
import { ErrorCodes, toLISHNetworkFile, type LISHNetworkConfig } from '@shared';
import { getLISHnet, initLISHnetsTables } from '../../../src/db/lishnets.ts';
import { deriveNetworkID } from '../../../src/lishnet/lishnet-definition.ts';
import { Networks } from '../../../src/lishnet/lishnets.ts';
import { TEST_OWNER_PEER_ID, testNetwork, testOwnerSignAsNode } from '../helpers/test-network.ts';
import { identity } from '../catalog/helpers.ts';

const stranger = await identity(40);
const PEER = '/ip4/192.0.2.7/tcp/9090/p2p/12D3KooWPvH1oQjQZS8TtucG4NsW2PsnW87jwMAiRLKgrNGS17fo';
const LOCAL = '/ip4/198.51.100.7/tcp/9090/p2p/12D3KooWPvH1oQjQZS8TtucG4NsW2PsnW87jwMAiRLKgrNGS17fo';
const code = (value: string) => expect.objectContaining({ code: value });

let db: Database;
let networks: Networks;
let nodePeerID: string;

/** Networks over an in-memory database and a node stub that signs as `nodePeerID`. */
function make(): Networks {
	const instance = new Networks(db, '.', {} as never, {} as never);
	const node = {
		isRunning: () => true,
		getNodeInfo: () => ({ peerID: nodePeerID, addresses: [] }),
		signAsNode: async (bytesFor: (author: string) => Uint8Array) => (nodePeerID === TEST_OWNER_PEER_ID ? testOwnerSignAsNode(bytesFor) : stranger.signer.signAsNode(bytesFor)),
		clearRedialSuppressionForNetwork: () => {},
	};
	Object.assign(instance as any, { network: node, networkOperations: new Map<string, Mutex>(), catalogMutex: new Mutex(), activeReconciles: new Set(), announcedJoined: new Map(), appliedBootstrap: new Map(), joinedNetworks: new Set() });
	return instance;
}

beforeEach(() => {
	db = new Database(':memory:');
	initLISHnetsTables(db);
	nodePeerID = TEST_OWNER_PEER_ID;
	networks = make();
});

describe('network ownership', () => {
	it('founds a network owned by the running node, with an ID nobody chose', async () => {
		const created = await networks.create({ name: 'Lab', description: '', bootstrapPeers: [PEER] });
		expect(created.owner).toBe(TEST_OWNER_PEER_ID);
		expect(created.networkID).toBe(deriveNetworkID(created.owner, created.salt));
		const second = await networks.create({ name: 'Lab', description: '', bootstrapPeers: [PEER] });
		expect(second.networkID).not.toBe(created.networkID);
		expect(getLISHnet(db, created.networkID)?.sig).toBe(created.sig);
	});

	it('refuses an unsigned, re-signed or edited definition on every way in', async () => {
		const file = toLISHNetworkFile(testNetwork({ networkID: 'net', bootstrapPeers: [PEER] }));
		const edited = { ...file, name: 'Edited' };
		const { sig: _sig, ...unsigned } = file;
		const foreignOwner = { ...file, owner: stranger.peerID };
		const config = (raw: object): LISHNetworkConfig => ({ ...(raw as LISHNetworkConfig), enabled: false, localBootstrapPeers: [] });
		for (const [bad, expected] of [
			[edited, ErrorCodes.NETWORK_SIGNATURE_INVALID],
			[unsigned, ErrorCodes.NETWORK_INVALID],
			[foreignOwner, ErrorCodes.NETWORK_ID_MISMATCH],
		] as const) {
			expect(() => networks.parseFromJSON(JSON.stringify(bad))).toThrow(code(expected));
			await expect(networks.importFromLISHnet(bad)).rejects.toMatchObject(code(expected));
			await expect(networks.add(config(bad))).rejects.toMatchObject(code(expected));
			await expect(networks.addIfNotExists(config(bad))).rejects.toMatchObject(code(expected));
			await expect(networks.replace([config(bad)])).rejects.toMatchObject(code(expected));
			await expect(networks.importNetworks([config(bad)])).rejects.toMatchObject(code(expected));
		}
		expect(networks.list()).toEqual([]);
	});

	it('exports exactly the signed definition, never local bootstrap peers', async () => {
		const created = await networks.create({ name: 'Lab', description: '', bootstrapPeers: [PEER] });
		nodePeerID = stranger.peerID;
		networks = make();
		await networks.updateBootstrapPeers(created.networkID, [LOCAL]);
		const stored = networks.get(created.networkID)!;
		expect(stored.localBootstrapPeers).toEqual([LOCAL]);
		expect(stored.bootstrapPeers).toEqual([PEER]);
		const exported = toLISHNetworkFile(stored);
		expect(JSON.stringify(exported)).not.toContain('198.51.100.7');
		expect(networks.validateNetwork(JSON.parse(JSON.stringify(exported)))).toMatchObject({ sig: created.sig });
	});

	it('lets only the owner change the signed content, and keeps owner and salt whatever the client sends', async () => {
		const created = await networks.create({ name: 'Lab', description: '', bootstrapPeers: [PEER] });
		await networks.update({ ...created, name: 'Lab 2', owner: stranger.peerID, salt: 'AAAAAAAAAAAAAAAAAAAAAA' });
		const revised = networks.get(created.networkID)!;
		expect(revised).toMatchObject({ name: 'Lab 2', seq: 2, owner: created.owner, salt: created.salt });
		nodePeerID = stranger.peerID;
		networks = make();
		await expect(networks.update({ ...revised, name: 'Hijacked' })).rejects.toMatchObject(code(ErrorCodes.NETWORK_NOT_OWNER));
		await networks.update({ ...revised, enabled: false, localBootstrapPeers: [LOCAL] });
		expect(networks.get(created.networkID)).toMatchObject({ name: 'Lab 2', seq: 2, localBootstrapPeers: [LOCAL] });
	});

	it('treats an update carrying another signature as a version that must verify and be newer', async () => {
		const v1 = testNetwork({ networkID: 'update-sig', name: 'One' });
		await networks.add(v1);
		await expect(networks.update({ ...v1, name: 'Forged', seq: 2, sig: 'A'.repeat(86) })).rejects.toMatchObject(code(ErrorCodes.NETWORK_SIGNATURE_INVALID));
		const v2 = testNetwork({ networkID: 'update-sig', name: 'Two', seq: 2 });
		await networks.update({ ...v2, enabled: false });
		expect(networks.get(v1.networkID)).toMatchObject({ name: 'Two', seq: 2 });
		await expect(networks.update({ ...v1, enabled: false })).rejects.toMatchObject(code(ErrorCodes.NETWORK_DEFINITION_OLDER));
	});

	it('accepts only newer versions of a known network on import', async () => {
		const v1 = testNetwork({ networkID: 'versions', name: 'One' });
		const v2 = testNetwork({ networkID: 'versions', name: 'Two', seq: 2 });
		const fork = testNetwork({ networkID: 'versions', name: 'Fork', seq: 2 });
		await networks.importFromLISHnet(toLISHNetworkFile(v2));
		await expect(networks.importFromLISHnet(toLISHNetworkFile(v1))).rejects.toMatchObject(code(ErrorCodes.NETWORK_DEFINITION_OLDER));
		await expect(networks.importFromLISHnet(toLISHNetworkFile(fork))).rejects.toMatchObject(code(ErrorCodes.NETWORK_DEFINITION_CONFLICT));
		await networks.importFromLISHnet(toLISHNetworkFile(v2));
		expect(networks.get(v2.networkID)).toMatchObject({ name: 'Two', seq: 2 });
	});

	it('never joins a stored row whose definition does not verify', () => {
		const row = testNetwork({ networkID: 'tampered', enabled: true });
		db.run('INSERT INTO lishnets (lishnet_id, name, enabled, created, owner, salt, seq, sig) VALUES (?, ?, 1, ?, ?, ?, ?, ?)', [row.networkID, 'Tampered', row.created, row.owner, row.salt, row.seq, row.sig]);
		expect((Networks as any).isTrusted(networks.get(row.networkID))).toBe(false);
		expect((Networks as any).isTrusted(testNetwork({ networkID: 'fine' }))).toBe(true);
	});
});
