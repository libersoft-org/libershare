import { beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Mutex } from 'async-mutex';
import { ErrorCodes, toLISHNetworkFile, type LISHNetworkConfig } from '@shared';
import { getLISHnet, initLISHnetsTables } from '../../../src/db/lishnets.ts';
import { deriveNetworkID, LISHNET_LIMITS } from '../../../src/lishnet/lishnet-definition.ts';
import { Networks } from '../../../src/lishnet/lishnets.ts';
import { TEST_OWNER_PEER_ID, testNetwork } from '../helpers/test-network.ts';
import { identity } from '../catalog/helpers.ts';

const stranger = await identity(40);
const PEER = '/ip4/192.0.2.7/tcp/9090/p2p/12D3KooWPvH1oQjQZS8TtucG4NsW2PsnW87jwMAiRLKgrNGS17fo';
const OTHER = '/ip4/198.51.100.7/tcp/9090/p2p/12D3KooWPvH1oQjQZS8TtucG4NsW2PsnW87jwMAiRLKgrNGS17fo';
const code = (value: string) => expect.objectContaining({ code: value });

let db: Database;
let networks: Networks;
let nodePeerID: string;
let running: boolean;

/** Networks over an in-memory database and a node stub whose identity is `nodePeerID`. */
function make(): Networks {
	const instance = new Networks(db, '.', {} as never, {} as never);
	const node = {
		isRunning: () => running,
		getNodeInfo: () => (running ? { peerID: nodePeerID, addresses: [] } : null),
		clearRedialSuppressionForNetwork: () => {},
	};
	Object.assign(instance as any, { network: node, networkOperations: new Map<string, Mutex>(), catalogMutex: new Mutex(), activeReconciles: new Set(), announcedJoined: new Map(), appliedBootstrap: new Map(), joinedNetworks: new Set() });
	return instance;
}

beforeEach(() => {
	db = new Database(':memory:');
	initLISHnetsTables(db);
	nodePeerID = TEST_OWNER_PEER_ID;
	running = true;
	networks = make();
});

describe('network ownership', () => {
	it('founds a network owned by the running node, with an ID nobody chose', async () => {
		const created = await networks.create({ name: 'Lab', description: '', bootstrapPeers: [PEER] });
		expect(created.owner).toBe(TEST_OWNER_PEER_ID);
		expect(created.networkID).toBe(deriveNetworkID(created.owner, created.salt));
		const second = await networks.create({ name: 'Lab', description: '', bootstrapPeers: [PEER] });
		expect(second.networkID).not.toBe(created.networkID);
		expect(getLISHnet(db, created.networkID)).toMatchObject({ owner: created.owner, salt: created.salt, bootstrapPeers: [PEER] });
	});

	it('founds nothing while the node is not running: there is no identity to name', async () => {
		running = false;
		await expect(networks.create({ name: 'Lab', description: '', bootstrapPeers: [] })).rejects.toMatchObject(code(ErrorCodes.NETWORK_NOT_RUNNING));
		expect(networks.list()).toEqual([]);
	});

	it('refuses a definition whose ID does not follow from its owner, or with foreign fields, on every way in', async () => {
		const file = toLISHNetworkFile(testNetwork({ networkID: 'net', bootstrapPeers: [PEER] }));
		const foreignOwner = { ...file, owner: stranger.peerID };
		const withSignature = { ...file, sig: 'A'.repeat(86) };
		const config = (raw: object): LISHNetworkConfig => ({ ...(raw as LISHNetworkConfig), enabled: false });
		const mismatch = code(ErrorCodes.NETWORK_ID_MISMATCH);
		expect(() => networks.parseFromJSON(JSON.stringify(foreignOwner))).toThrow(mismatch);
		await expect(networks.importFromLISHnet(foreignOwner)).rejects.toMatchObject(mismatch);
		await expect(networks.add(config(foreignOwner))).rejects.toMatchObject(mismatch);
		await expect(networks.addIfNotExists(config(foreignOwner))).rejects.toMatchObject(mismatch);
		await expect(networks.replace([config(foreignOwner)])).rejects.toMatchObject(mismatch);
		await expect(networks.importNetworks([config(foreignOwner)])).rejects.toMatchObject(mismatch);
		// A field the format does not have can only arrive in a raw file: the API paths take a typed network.
		expect(() => networks.parseFromJSON(JSON.stringify(withSignature))).toThrow(code(ErrorCodes.NETWORK_INVALID));
		await expect(networks.importFromLISHnet(withSignature)).rejects.toMatchObject(code(ErrorCodes.NETWORK_INVALID));
		expect(networks.list()).toEqual([]);
	});

	it('lets a member who is not the owner edit name, description and bootstrap peers, and export them', async () => {
		const created = await networks.create({ name: 'Lab', description: '', bootstrapPeers: [PEER] });
		nodePeerID = stranger.peerID;
		networks = make();
		await networks.update({ ...created, name: 'Lab (mirror)', description: 'Kept by a member' });
		await networks.updateBootstrapPeers(created.networkID, [PEER, OTHER]);
		const stored = networks.get(created.networkID)!;
		expect(stored).toMatchObject({ name: 'Lab (mirror)', description: 'Kept by a member', bootstrapPeers: [PEER, OTHER], owner: TEST_OWNER_PEER_ID });
		const exported = JSON.parse(JSON.stringify(toLISHNetworkFile(stored)));
		expect(exported.bootstrapPeers).toEqual([PEER, OTHER]);
		expect(networks.validateNetwork(exported)).toMatchObject({ networkID: created.networkID, owner: TEST_OWNER_PEER_ID });
	});

	it('refuses edits that would make a verified network unusable on the next join', async () => {
		const created = await networks.create({ name: 'Lab', description: '', bootstrapPeers: [PEER] });
		const invalid = code(ErrorCodes.NETWORK_INVALID);
		await expect(networks.update({ ...created, name: 'é'.repeat(LISHNET_LIMITS.maxNameBytes / 2 + 1) })).rejects.toMatchObject(invalid);
		const tooMany = Array.from({ length: LISHNET_LIMITS.maxBootstrapPeers + 1 }, (_, i) => PEER.replace('9090', String(10000 + i)));
		await expect(networks.update({ ...created, bootstrapPeers: tooMany })).rejects.toMatchObject(invalid);
		await expect(networks.updateBootstrapPeers(created.networkID, tooMany)).rejects.toMatchObject(invalid);
		expect(networks.get(created.networkID)).toEqual(created);
		expect(networks.trustedOwnerOf(created.networkID)).toBe(created.owner);
	});

	it('keeps owner and salt whatever the client sends: they are part of the ID', async () => {
		const created = await networks.create({ name: 'Lab', description: '', bootstrapPeers: [PEER] });
		await networks.update({ ...created, name: 'Lab 2', owner: stranger.peerID, salt: 'AAAAAAAAAAAAAAAAAAAAAA' });
		expect(networks.get(created.networkID)).toMatchObject({ name: 'Lab 2', owner: created.owner, salt: created.salt });
	});

	it('overwrites a known network with an imported copy of it', async () => {
		const first = testNetwork({ networkID: 'versions', name: 'One', bootstrapPeers: [PEER] });
		await networks.importFromLISHnet(toLISHNetworkFile(first));
		await networks.importFromLISHnet({ ...toLISHNetworkFile(first), name: 'Two', bootstrapPeers: [OTHER] });
		expect(networks.get(first.networkID)).toMatchObject({ name: 'Two', bootstrapPeers: [OTHER], owner: first.owner, salt: first.salt });
		expect(networks.list()).toHaveLength(1);
	});

	it('never joins a stored row whose definition does not verify', () => {
		const row = testNetwork({ networkID: 'tampered', enabled: true });
		db.run('INSERT INTO lishnets (lishnet_id, name, enabled, created, owner, salt) VALUES (?, ?, 1, ?, ?, ?)', [row.networkID, 'Tampered', row.created, row.owner, 'BBBBBBBBBBBBBBBBBBBBBB']);
		expect((Networks as any).isTrusted(networks.get(row.networkID))).toBe(false);
		expect((Networks as any).isTrusted(testNetwork({ networkID: 'fine' }))).toBe(true);
	});
});

describe('database from a build that signed definitions', () => {
	it('keeps the network and dials its former local bootstrap peers with the others', () => {
		const old = new Database(':memory:');
		old.run(`CREATE TABLE lishnets (id INTEGER PRIMARY KEY AUTOINCREMENT, lishnet_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT, enabled BOOL NOT NULL DEFAULT FALSE, created TIMESTAMP,
			added TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, owner TEXT NOT NULL DEFAULT '', salt TEXT NOT NULL DEFAULT '', seq INTEGER NOT NULL DEFAULT 0, sig TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0)`);
		old.run('CREATE TABLE lishnets_peers (id INTEGER PRIMARY KEY AUTOINCREMENT, id_lishnets INTEGER NOT NULL REFERENCES lishnets(id) ON DELETE CASCADE, address TEXT NOT NULL, local BOOL NOT NULL DEFAULT FALSE)');
		const row = testNetwork({ networkID: 'signed-before' });
		old.run("INSERT INTO lishnets (lishnet_id, name, enabled, created, owner, salt, seq, sig, position) VALUES (?, 'Old', 0, ?, ?, ?, 3, 'x', 1)", [row.networkID, row.created, row.owner, row.salt]);
		old.run('INSERT INTO lishnets_peers (id_lishnets, address, local) VALUES (1, ?, 0), (1, ?, 1), (1, ?, 1)', [PEER, OTHER, PEER]);
		initLISHnetsTables(old);
		const stored = getLISHnet(old, row.networkID)!;
		expect(stored.bootstrapPeers).toEqual([PEER, OTHER]);
		expect((Networks as any).isTrusted(stored)).toBe(true);
	});
});
