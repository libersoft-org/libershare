import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ErrorCodes, type IStoredLISH } from '@shared';
import { initCatalogHandlers } from '../../../src/api/catalog.ts';
import { catalogGenesisHash, type IVerifiedCatalogEvent } from '../../../src/catalog/catalog-event.ts';
import { CATALOG_STORE_LIMITS, type CatalogStoreLimits } from '../../../src/catalog/catalog-limits.ts';
import { answerCatalogRequest } from '../../../src/catalog/catalog-protocol.ts';
import { CatalogService } from '../../../src/catalog/catalog-service.ts';
import { CatalogStore } from '../../../src/catalog/catalog-store.ts';
import { type CatalogPeerClient } from '../../../src/catalog/catalog-sync.ts';
import { catalogLogStats, getCatalogLock, initCatalogTables, listCatalogRoles, type CatalogKey } from '../../../src/db/catalog.ts';
import { CatalogStreamClient } from '../../../src/catalog/catalog-stream.ts';
import { identity, NETWORK_A, putBody, signedEvent, type TestIdentity } from './helpers.ts';
import { memoryStreamPair } from './memory-stream.ts';

const founder = await identity(110);
const spammer = await identity(111);
const KEY: CatalogKey = { networkID: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A) };
const services: CatalogService[] = [];
const lish = (id: string): IStoredLISH => ({ id, name: id, created: '2026-11-02T10:00:00.000Z', chunkSize: 4, checksumAlgo: 'sha256', files: [{ path: 'a.bin', size: 4, checksums: ['aa'] }], directories: [], links: [] }) as IStoredLISH;

afterEach(async () => {
	for (const service of services.splice(0)) await service.stop();
});

function database(): Database {
	const db = new Database(':memory:');
	initCatalogTables(db);
	return db;
}

/** A peer answering from its own database. */
function peerFrom(peer: string, db: Database): CatalogPeerClient & { close(): Promise<void> } {
	const deps = { db, hasCatalog: () => true };
	return {
		peer,
		heads: async key => answerCatalogRequest(deps, { type: 'heads', catalog: key.networkID, genesis: key.genesis }) as never,
		log: async (key, afterSeq, afterHash) => answerCatalogRequest(deps, { type: 'log', catalog: key.networkID, genesis: key.genesis, afterSeq, ...(afterHash ? { afterHash } : {}) }) as never,
		events: async (key, want) => answerCatalogRequest(deps, { type: 'events', catalog: key.networkID, genesis: key.genesis, want }) as never,
		async close() {},
	};
}

/**
 * A spammer granted Publisher floods the library with `items` puts; the founder's revocation of
 * that grant comes last, so a node with a small cap fills up before it arrives.
 */
async function spammedSource(items: number): Promise<{ db: Database; grant: IVerifiedCatalogEvent; revoke: IVerifiedCatalogEvent }> {
	const db = database();
	const grant = await signedEvent(founder, { kind: 'grant', body: { subject: spammer.peerID, role: 'publisher' } });
	const events = [grant];
	for (let i = 0; i < items; i++) events.push(await signedEvent(spammer, { kind: 'put', via: grant.hash, parents: [events[events.length - 1]!.hash], body: putBody(`spam-${i}`) }));
	const revoke = await signedEvent(founder, { kind: 'revoke', parents: [events[events.length - 1]!.hash], body: { target: grant.hash } });
	events.push(revoke);
	await new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 }).admit(KEY, events, { sourcePeer: 'seed', allowPending: false });
	return { db, grant, revoke };
}

interface Node {
	readonly service: CatalogService;
	readonly api: ReturnType<typeof initCatalogHandlers>;
	limits: CatalogStoreLimits;
	freeDisk: number;
	peers: string[];
}

function node(db: Database, self: TestIdentity | null, source: Database | null, peerReady: Promise<void> = Promise.resolve()): Node {
	const state = { limits: CATALOG_STORE_LIMITS, freeDisk: 1e12, peers: source ? ['source'] : [] } as Node;
	const service = new CatalogService({
		db,
		getNetwork: () => ({
			signAsNode: (self ?? founder).signer.signAsNode,
			unsealAsNode: (self ?? founder).unsealAsNode,
			getRecentTopicMembers: () => [],
			getNodeInfo: () => ({ peerID: self?.peerID ?? 'self' }),
			broadcast: async () => {},
			getTopicPeers: () => state.peers,
			dialProtocolByPeerId: async () => Promise.reject(new Error('not used')),
		}),
		networks: { trustedOwnerOf: id => (id === NETWORK_A ? founder.peerID : undefined), joinedNetworkIDs: () => [NETWORK_A], addMembershipListener: () => () => {} },
		freeDiskBytes: async () => state.freeDisk,
		limits: () => state.limits,
		emit: () => {},
		openClient: async peer => {
			await peerReady;
			return peerFrom(peer, source!);
		},
	});
	services.push(service);
	const api = initCatalogHandlers({ db, service, getLISH: id => lish(id), localPeerID: () => self?.peerID, assertLishIDFree: () => {}, topicPeers: () => state.peers, findHolder: async () => null, fetchManifest: async () => lish('x'), importForDownload: async () => ({ lishID: 'x' }) });
	return Object.assign(state, { service, api });
}

const locked = { code: ErrorCodes.CATALOG_LOCKED };

/** Wait for a whole comparison round that started after this call; a call during a round only queues one more. */
async function freshRound(n: Node): Promise<void> {
	await n.service.compare(NETWORK_A);
	await n.service.compare(NETWORK_A);
}

describe('library locked at the local history cap', () => {
	it('locks when a spammer fills the node before the revocation arrives, and shows nothing of it', async () => {
		const source = await spammedSource(8);
		const db = database();
		const n = node(db, null, source.db);
		n.limits = { ...CATALOG_STORE_LIMITS, maxEvents: 5 };
		n.service.start();
		await freshRound(n);

		expect(catalogLogStats(db, KEY).events).toBe(5);
		expect(getCatalogLock(db, KEY)).toBe('cap');
		// Without the revocation, the stored log still says the spammer is a Publisher: exactly the state the lock hides.
		expect(listCatalogRoles(db, KEY).some(role => role.subject === spammer.peerID)).toBe(true);
		const status = n.api.status({ networkID: NETWORK_A });
		expect(status).toMatchObject({ locked: true, lockReason: 'cap', writable: false, phase: 'full' });
		const id = { networkID: NETWORK_A };
		expect(() => n.api.list(id)).toThrow(expect.objectContaining(locked));
		expect(() => n.api.get({ ...id, lishID: 'spam-0' })).toThrow(expect.objectContaining(locked));
		expect(() => n.api.roles(id)).toThrow(expect.objectContaining(locked));
		expect(() => n.api.categories(id)).toThrow(expect.objectContaining(locked));
		expect(() => n.api.reports(id)).toThrow(expect.objectContaining(locked));
		await expect(n.api.download({ ...id, lishID: 'spam-0' })).rejects.toMatchObject(locked);
		await expect(n.api.image({ ...id, hash: 'sha256:' + '0'.repeat(64) })).rejects.toMatchObject(locked);
		await expect(n.api.report({ ...id, lishID: 'spam-0', reason: 'spam' })).rejects.toMatchObject(locked);
		await expect(n.api.add({ ...id, lishID: 'mine' })).rejects.toMatchObject(locked);

		// The lock is stored with the catalog: a restarted node keeps it.
		await n.service.stop();
		const restarted = node(db, null, source.db);
		restarted.limits = n.limits;
		restarted.service.start();
		await freshRound(restarted);
		expect(restarted.api.status(id)).toMatchObject({ locked: true, lockReason: 'cap' });
		expect(catalogLogStats(db, KEY).events).toBe(5);
	});

	it('unlocks only once the cap is raised above the stored log, then syncs on and applies the revocation', async () => {
		const source = await spammedSource(8);
		const db = database();
		const n = node(db, null, source.db);
		n.limits = { ...CATALOG_STORE_LIMITS, maxEvents: 5 };
		n.service.start();
		await freshRound(n);
		expect(() => n.api.unlock({ networkID: NETWORK_A })).toThrow(expect.objectContaining(locked));

		// With no peer to load the missing history from, the raised cap alone shows nothing: the
		// stored copy still ends before the revocation.
		n.limits = { ...CATALOG_STORE_LIMITS, maxEvents: 100 };
		n.peers = [];
		n.api.unlock({ networkID: NETWORK_A });
		await freshRound(n);
		expect(n.api.status({ networkID: NETWORK_A })).toMatchObject({ locked: true, lockReason: 'cap' });
		expect(() => n.api.list({ networkID: NETWORK_A })).toThrow(expect.objectContaining(locked));

		n.peers = ['source'];
		await freshRound(n);
		expect(catalogLogStats(db, KEY).events).toBe(10);
		expect(getCatalogLock(db, KEY)).toBeNull();
		expect(n.api.roles({ networkID: NETWORK_A }).some(role => role.subject === spammer.peerID)).toBe(false);
		expect(() => n.api.list({ networkID: NETWORK_A })).not.toThrow();
	});

	it('reset deletes the local library, unlocks it and downloads it again', async () => {
		const source = await spammedSource(8);
		const db = database();
		const n = node(db, null, source.db);
		n.limits = { ...CATALOG_STORE_LIMITS, maxEvents: 5 };
		n.service.start();
		await freshRound(n);
		expect(getCatalogLock(db, KEY)).toBe('cap');

		// No peer during the reset, so what is left is exactly what the reset kept.
		n.peers = [];
		const status = await n.api.reset({ networkID: NETWORK_A });
		expect(status).toMatchObject({ locked: false, entries: 0, rolesFinal: false });
		expect(catalogLogStats(db, KEY).events).toBe(0);
		expect(getCatalogLock(db, KEY)).toBeNull();

		n.peers = ['source'];
		n.limits = { ...CATALOG_STORE_LIMITS, maxEvents: 100 };
		await freshRound(n);
		expect(catalogLogStats(db, KEY).events).toBe(10);
		expect(n.api.status({ networkID: NETWORK_A })).toMatchObject({ locked: false, rolesFinal: true });
	});

	it('answers members of the network only, and nobody while it is locked', async () => {
		const source = await spammedSource(8);
		const db = database();
		const n = node(db, null, source.db);
		n.service.start();
		await freshRound(n);
		const ask = async (answering: Node, peer: string): Promise<unknown> => {
			const [near, far] = memoryStreamPair();
			void answering.service.serve(far, peer, new AbortController().signal);
			const client = new CatalogStreamClient(near);
			const answer = await client.request({ type: 'heads', catalog: KEY.networkID, genesis: KEY.genesis }, new AbortController().signal);
			await client.close();
			return answer;
		};
		expect(await ask(n, 'source')).toMatchObject({ maxSeq: 10 });
		expect(await ask(n, 'stranger')).toEqual({ error: 'unknown-catalog' });
		// Locked: its log ends before the revocation, so no peer may take it for a whole one.
		const capped = node(database(), null, source.db);
		capped.limits = { ...CATALOG_STORE_LIMITS, maxEvents: 5 };
		capped.service.start();
		await freshRound(capped);
		expect(await ask(capped, 'source')).toEqual({ error: 'unknown-catalog' });
	});

	it('does not follow the library again while a reset waits for a running round', async () => {
		const source = await spammedSource(3);
		const db = database();
		let release = (): void => {};
		const n = node(db, null, source.db, new Promise<void>(resolve => (release = resolve)));
		// The first round starts here and hangs on the peer.
		n.service.start();
		const reset = n.api.reset({ networkID: NETWORK_A });
		// The periodic membership check fires while the reset waits for that round.
		n.service.reconcileMemberships();
		const followedMeanwhile = n.service.keyOf(NETWORK_A);
		release();
		await reset;
		expect(followedMeanwhile).toBeNull();
		expect(n.service.keyOf(NETWORK_A)).not.toBeNull();
		await freshRound(n);
		expect(catalogLogStats(db, KEY).events).toBe(5);
	});

	it('locks below the free-disk floor and lifts by itself once there is room again', async () => {
		const source = await spammedSource(2);
		const db = database();
		const n = node(db, null, source.db);
		n.freeDisk = CATALOG_STORE_LIMITS.minFreeDisk - 1;
		n.service.start();
		await freshRound(n);
		expect(n.api.status({ networkID: NETWORK_A })).toMatchObject({ locked: true, lockReason: 'disk' });
		expect(() => n.api.list({ networkID: NETWORK_A })).toThrow(expect.objectContaining(locked));

		n.freeDisk = 1e12;
		await freshRound(n);
		expect(getCatalogLock(db, KEY)).toBeNull();
		expect(catalogLogStats(db, KEY).events).toBe(4);
	});

	it('locks on a local write that hits the cap', async () => {
		const db = database();
		const n = node(db, founder, null);
		n.limits = { ...CATALOG_STORE_LIMITS, maxEvents: 1 };
		n.service.start();
		await n.service.write(NETWORK_A, 'put', putBody('first') as never);
		await expect(n.service.write(NETWORK_A, 'put', putBody('second') as never)).rejects.toMatchObject(locked);
		expect(n.service.status(NETWORK_A)).toMatchObject({ locked: true, lockReason: 'cap', writable: false });
	});

	it('never turns a cap lock into a disk lock, which would lift without the user', async () => {
		const db = database();
		let freeDisk = 1e12;
		const store = new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => freeDisk, limits: () => ({ ...CATALOG_STORE_LIMITS, maxEvents: 1 }) });
		const first = await signedEvent(founder, { kind: 'put', body: putBody('a') });
		const second = await signedEvent(founder, { kind: 'put', body: putBody('b') });
		expect((await store.admit(KEY, [first, second], { sourcePeer: 'p', allowPending: false })).full).toBe('cap');
		freeDisk = 0;
		expect((await store.admit(KEY, [second], { sourcePeer: 'p', allowPending: false })).full).toBe('disk');
		expect(getCatalogLock(db, KEY)).toBe('cap');
	});
});
