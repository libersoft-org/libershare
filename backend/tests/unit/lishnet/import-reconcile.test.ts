import { describe, it, expect, beforeEach } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Mutex } from 'async-mutex';
import { initLISHnetsTables, addLISHnet, getLISHnet } from '../../../src/db/lishnets.ts';
import { ErrorCodes } from '@shared';
import { Networks } from '../../../src/lishnet/lishnets.ts';
import { testNetwork, testNetworkID } from '../helpers/test-network.ts';

/**
 * Importing a network writes the database. It must also reach the running node:
 * importing an already-joined network used to leave the live bootstrap list, statuses
 * and autodial addresses on the previous configuration, and importing an active
 * network as disabled left it joined until the next restart.
 */

const NET = testNetworkID('net-a');
const NET_KEEP = testNetworkID('net-keep');
const NET_ADD = testNetworkID('net-add');
const PEER_A = '12D3KooWPvH1oQjQZS8TtucG4NsW2PsnW87jwMAiRLKgrNGS17fo';
const PEER_B = '12D3KooWPvH1oQjQZS8TtucG4NsW2PsnW87jwMAiRLKgrNGS17fp';
const ADDR_A = `/ip4/203.0.113.9/tcp/9090/p2p/${PEER_A}`;
const ADDR_B = `/ip4/203.0.113.10/tcp/9090/p2p/${PEER_B}`;

/** The `.lishnet` file shape of a signed fixture network. */
const file = (fields: Partial<Parameters<typeof testNetwork>[0]> = {}) => Networks.definitionOf(testNetwork({ networkID: NET, name: 'A', ...fields }));

function makeMockNet() {
	return {
		subscribed: [] as string[],
		unsubscribed: [] as string[],
		dialledLists: [] as Array<{ networkID: string; peers: string[]; origin: string }>,
		prunedStatus: [] as Array<{ networkID: string; keep: string[] }>,
		prunedAddresses: [] as string[][],
		prunedBootstrap: [] as string[],
		getTopicPeers: (): string[] => [],
		getRecentTopicMembers: (): string[] => [],
		isBootstrapOrRelayPeer: (): boolean => false,
		isRelayPeer: (): boolean => false,
		isClaimedByJoinedNetwork: (): boolean => false,
		async disconnectPeer(): Promise<void> {},
		pruneConfiguredBootstrapPeer(pid: string): void {
			this.prunedBootstrap.push(pid);
		},
		resetBootstrapStatus(): void {},
		pruneBootstrapAddresses(addresses: string[]): void {
			this.prunedAddresses.push(addresses);
		},
		pruneBootstrapStatus(networkID: string, keep: string[]): void {
			this.prunedStatus.push({ networkID, keep });
		},
		clearRedialSuppressionForNetwork(): void {},
		getRunEpoch(): number {
			return 1;
		},
		isRunning(): boolean {
			return true;
		},
		subscribeTopic(id: string): boolean {
			this.subscribed.push(id);
			return true;
		},
		unsubscribeTopic(id: string): void {
			this.unsubscribed.push(id);
		},
		async addBootstrapPeers(peers: string[], networkID: string, origin: string): Promise<'completed' | 'incomplete'> {
			this.dialledLists.push({ networkID, peers, origin });
			return 'completed';
		},
	};
}

function bare(db: Database, mock: ReturnType<typeof makeMockNet>, joined: string[]) {
	const networks = new Networks(db, '.', {} as never, {} as never);
	(networks as any).db = db;
	(networks as any).network = mock;
	(networks as any).joinedNetworks = new Set(joined);
	(networks as any).networkOperations = new Map();
	(networks as any).catalogMutex = new Mutex();
	(networks as any).activeReconciles = new Set();
	(networks as any).announcedJoined = new Map(joined.map(id => [id, true]));
	// The bootstrap list each already-joined network installed, as a startup join would.
	(networks as any).appliedBootstrap = new Map(joined.map(id => [id, { addresses: getLISHnet(db, id)?.bootstrapPeers ?? [], complete: true }]));
	return networks;
}

describe('Networks.importFromLISHnet — the runtime follows the import', () => {
	let db: Database;
	let mock: ReturnType<typeof makeMockNet>;

	beforeEach(() => {
		db = new Database(':memory:');
		initLISHnetsTables(db);
		mock = makeMockNet();
	});

	it('switches a joined network over to the imported bootstrap list', async () => {
		addLISHnet(db, testNetwork({ networkID: NET, name: 'A', bootstrapPeers: [ADDR_A], enabled: true }));
		const networks = bare(db, mock, [NET]);

		await networks.importFromLISHnet(file({ bootstrapPeers: [ADDR_B], seq: 2 }), true);

		expect(getLISHnet(db, NET)!.bootstrapPeers).toEqual([ADDR_B]);
		expect(mock.prunedStatus).toEqual([{ networkID: NET, keep: [ADDR_B] }]);
		expect(mock.dialledLists).toEqual([{ networkID: NET, peers: [ADDR_B], origin: 'configured' }]);
	});

	it('leaves an active network imported as disabled', async () => {
		addLISHnet(db, testNetwork({ networkID: NET, name: 'A', bootstrapPeers: [ADDR_A], enabled: true }));
		const networks = bare(db, mock, [NET]);

		await networks.importFromLISHnet(file({ bootstrapPeers: [ADDR_A] }), false);

		expect(getLISHnet(db, NET)!.enabled).toBe(false);
		expect(mock.unsubscribed).toEqual([NET]);
		expect((networks as any).joinedNetworks.has(NET)).toBe(false);
	});

	it('joins a brand-new network imported as enabled', async () => {
		const networks = bare(db, mock, []);

		await networks.importFromLISHnet(file({ bootstrapPeers: [ADDR_A] }), true);

		expect(mock.subscribed).toEqual([NET]);
		expect(mock.dialledLists).toEqual([{ networkID: NET, peers: [ADDR_A], origin: 'configured' }]);
	});

	it('touches nothing at runtime for a disabled network imported as disabled', async () => {
		addLISHnet(db, testNetwork({ networkID: NET, name: 'A', bootstrapPeers: [ADDR_A] }));
		const networks = bare(db, mock, []);

		await networks.importFromLISHnet(file({ bootstrapPeers: [ADDR_A] }), false);

		expect(mock.subscribed).toEqual([]);
		expect(mock.unsubscribed).toEqual([]);
		expect(mock.dialledLists).toEqual([]);
	});
});

describe('Networks.replace — a wholesale rewrite reaches the runtime', () => {
	it('leaves a joined network the rewrite dropped', async () => {
		const db = new Database(':memory:');
		initLISHnetsTables(db);
		addLISHnet(db, testNetwork({ networkID: NET, name: 'A', bootstrapPeers: [ADDR_A], enabled: true }));
		const mock = makeMockNet();
		const networks = bare(db, mock, [NET]);

		await networks.replace([]);

		expect(mock.unsubscribed).toEqual([NET]);
		expect((networks as any).joinedNetworks.has(NET)).toBe(false);
	});

	it('keeps a re-listed network joined', async () => {
		const db = new Database(':memory:');
		initLISHnetsTables(db);
		addLISHnet(db, testNetwork({ networkID: NET, name: 'A', bootstrapPeers: [ADDR_A], enabled: true }));
		const mock = makeMockNet();
		const networks = bare(db, mock, [NET]);

		await networks.replace([testNetwork({ networkID: NET, name: 'A', bootstrapPeers: [ADDR_A], enabled: true })]);

		expect(mock.unsubscribed).toEqual([]);
		expect((networks as any).joinedNetworks.has(NET)).toBe(true);
	});
});

/**
 * Normalisation belongs to the write, not to the caller. A signed definition has to arrive in
 * its normalized form (the signature covers exactly that form), so a padded or duplicated
 * signed list is refused by every path; the unsigned local peers are cleaned on write.
 */
describe('bootstrap lists are normalised by whoever writes them', () => {
	const PADDED = `  ${ADDR_A}  `;
	const UPPER = `/dns4/BOOTSTRAP.EXAMPLE.ORG./tcp/9090/p2p/${PEER_A}`;
	const LOWER = `/dns4/bootstrap.example.org/tcp/9090/p2p/${PEER_A}`;

	function db(): Database {
		const d = new Database(':memory:');
		initLISHnetsTables(d);
		return d;
	}

	/** A signed fixture whose list was then padded by hand, so it no longer matches its normalized form. */
	const paddedConfig = (bootstrapPeers: string[]) => ({ ...testNetwork({ networkID: NET, name: 'A' }), bootstrapPeers });
	const paddedFile = (bootstrapPeers: string[]) => ({ ...file(), bootstrapPeers });
	const invalid = { code: ErrorCodes.NETWORK_INVALID };

	it('add() refuses a padded signed list and trims the local peers', async () => {
		const d = db();
		const networks = bare(d, makeMockNet(), []);

		await expect(networks.add(paddedConfig([PADDED, '', '   ']))).rejects.toMatchObject(invalid);
		expect(getLISHnet(d, NET)).toBeUndefined();

		await networks.add(testNetwork({ networkID: NET, name: 'A', localBootstrapPeers: [PADDED, '', '   ', UPPER, LOWER] }));

		expect(getLISHnet(d, NET)!.localBootstrapPeers).toEqual([ADDR_A, UPPER]);
	});

	it('addIfNotExists() refuses two spellings of one address in the signed list', async () => {
		const d = db();
		const networks = bare(d, makeMockNet(), []);

		await expect(networks.addIfNotExists(paddedConfig([UPPER, LOWER]))).rejects.toMatchObject(invalid);
		expect(getLISHnet(d, NET)).toBeUndefined();

		await networks.addIfNotExists(testNetwork({ networkID: NET, name: 'A', bootstrapPeers: [UPPER, LOWER] }));

		expect(getLISHnet(d, NET)!.bootstrapPeers).toEqual([UPPER]);
	});

	it('importNetworks() refuses a padded signed list', async () => {
		const d = db();
		const networks = bare(d, makeMockNet(), []);

		await expect(networks.importNetworks([paddedConfig([PADDED])])).rejects.toMatchObject(invalid);
		expect(getLISHnet(d, NET)).toBeUndefined();

		await networks.importNetworks([testNetwork({ networkID: NET, name: 'A', bootstrapPeers: [PADDED] })]);

		expect(getLISHnet(d, NET)!.bootstrapPeers).toEqual([ADDR_A]);
	});

	it('importFromLISHnet() refuses a padded signed list', async () => {
		const d = db();
		const networks = bare(d, makeMockNet(), []);

		await expect(networks.importFromLISHnet(paddedFile([PADDED]), false)).rejects.toMatchObject(invalid);
		expect(getLISHnet(d, NET)).toBeUndefined();

		await networks.importFromLISHnet(file({ bootstrapPeers: [PADDED] }), false);

		expect(getLISHnet(d, NET)!.bootstrapPeers).toEqual([ADDR_A]);
	});

	it('replace() refuses a padded signed list and trims the local peers', async () => {
		const d = db();
		const networks = bare(d, makeMockNet(), []);

		await expect(networks.replace([paddedConfig([PADDED])])).rejects.toMatchObject(invalid);
		expect(getLISHnet(d, NET)).toBeUndefined();

		await networks.replace([testNetwork({ networkID: NET, name: 'A', localBootstrapPeers: [PADDED, '', '   '] })]);

		expect(getLISHnet(d, NET)!.localBootstrapPeers).toEqual([ADDR_A]);
	});

	/**
	 * Both of these used to write straight to the database with no lock at all, while
	 * `replaceLISHnets` deletes the whole catalog in a transaction and re-inserts the
	 * snapshot. An import or an add that slipped in between a queued replace's read and its
	 * rewrite reported success and then had its rows deleted again — and changed the ID set
	 * the replace had already decided its affected list from.
	 */
	it('an import racing a queued replace is ordered against it, not lost', async () => {
		const d = db();
		const mock = makeMockNet();
		const networks = bare(d, mock, []);
		const release = await (networks as any).catalogMutex.acquire();

		const replacing = networks.replace([testNetwork({ networkID: NET_KEEP, name: 'K' })]);
		const importing = networks.importNetworks([testNetwork({ networkID: NET, name: 'A', bootstrapPeers: [ADDR_A] })]);
		const adding = networks.addIfNotExists(testNetwork({ networkID: NET_ADD, name: 'B' }));
		release();
		const [, imported, added] = await Promise.all([replacing, importing, adding]);

		// Both queued behind the replace, so both survive it and both report truthfully.
		expect(imported).toBe(1);
		expect(added).toBe(true);
		expect(getLISHnet(d, NET)).toBeDefined();
		expect(getLISHnet(d, NET_ADD)).toBeDefined();
		expect(getLISHnet(d, NET_KEEP)).toBeDefined();
	});

	it('validateNetwork() refuses a list that is not in the shape it would be stored in', () => {
		const networks = bare(db(), makeMockNet(), []);

		expect(() => networks.validateNetwork(paddedFile([PADDED, '  ']))).toThrow(ErrorCodes.NETWORK_INVALID);
		expect(networks.validateNetwork(file({ bootstrapPeers: [PADDED, '  '] })).bootstrapPeers).toEqual([ADDR_A]);
	});
});
