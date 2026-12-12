import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { catalogGenesisHash, encodeCatalogEventBlob, type IVerifiedCatalogEvent } from '../../../src/catalog/catalog-event.ts';
import { answerCatalogRequest, CATALOG_PROTOCOL_LIMITS, type CatalogLogResponse } from '../../../src/catalog/catalog-protocol.ts';
import { CATALOG_SERVICE_TIMING, CatalogService, encodeBase64url } from '../../../src/catalog/catalog-service.ts';
import { CatalogStore } from '../../../src/catalog/catalog-store.ts';
import { type CatalogPeerClient } from '../../../src/catalog/catalog-sync.ts';
import { catalogLogStats, getCatalogSyncState, initCatalogTables, listCatalogRoles, type CatalogKey } from '../../../src/db/catalog.ts';
import { identity, NETWORK_A, putBody, signedEvent } from './helpers.ts';

const founder = await identity(90);
const attacker = await identity(91);
const KEY: CatalogKey = { networkID: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A) };
const services: CatalogService[] = [];

afterEach(async () => {
	for (const service of services.splice(0)) await service.stop();
});

function database(): Database {
	const db = new Database(':memory:');
	initCatalogTables(db);
	return db;
}

/** A peer answering from its own database; `override` can replace any answer. */
function peerFrom(peer: string, db: Database, override: Partial<CatalogPeerClient> = {}): CatalogPeerClient & { close(): Promise<void>; calls: string[] } {
	const deps = { db, hasCatalog: () => true };
	const calls: string[] = [];
	return {
		peer,
		calls,
		async heads(key) {
			calls.push('heads');
			return answerCatalogRequest(deps, { type: 'heads', catalog: key.networkID, genesis: key.genesis }) as never;
		},
		async log(key, afterSeq, afterHash) {
			calls.push('log');
			return answerCatalogRequest(deps, { type: 'log', catalog: key.networkID, genesis: key.genesis, afterSeq, ...(afterHash ? { afterHash } : {}) }) as never;
		},
		async events(key, want) {
			calls.push('events');
			return answerCatalogRequest(deps, { type: 'events', catalog: key.networkID, genesis: key.genesis, want }) as never;
		},
		async close() {},
		...override,
	};
}

function service(db: Database, topicPeers: string[], clients: Record<string, ReturnType<typeof peerFrom>>, random?: () => number): CatalogService {
	const instance = new CatalogService({
		db,
		getNetwork: () => ({ signAsNode: founder.signer.signAsNode, unsealAsNode: founder.unsealAsNode, getRecentTopicMembers: () => [], getNodeInfo: () => ({ peerID: 'self' }), broadcast: async () => {}, getTopicPeers: () => topicPeers, dialProtocolByPeerId: async () => Promise.reject(new Error('not used')) }),
		networks: { trustedOwnerOf: () => founder.peerID, joinedNetworkIDs: () => [NETWORK_A], addMembershipListener: () => () => {} },
		freeDiskBytes: async () => 1e12,
		emit: () => {},
		openClient: async peer => clients[peer]!,
		...(random ? { random } : {}),
	});
	services.push(instance);
	return instance;
}

describe('catalog service against hostile peers', () => {
	it('never lets a gossip forwarder pick the peer it compares with or open writes', async () => {
		const db = database();
		const empty = database();
		const attackerPeer = peerFrom('attacker', empty);
		const svc = service(db, [], { attacker: attackerPeer });
		svc.start();
		await svc.compare(NETWORK_A);
		// Parents that exist nowhere: the event parks, the forwarder is asked for them and has none.
		const orphan = await signedEvent(attacker, { kind: 'put', parents: ['sha256:' + 'c'.repeat(64)], body: putBody('x') });
		svc.onGossip(NETWORK_A, { type: 'catalog_event', catalog: NETWORK_A, genesis: KEY.genesis, blob: encodeBase64url(orphan.blob) }, 'attacker');
		await Bun.sleep(50);
		expect(attackerPeer.calls).toEqual(['events']);
		expect(getCatalogSyncState(db, KEY).fullyLoaded).toBe(false);
		expect(svc.writable(NETWORK_A)).toBe(false);
	});

	it('refuses an events answer with more or other events than were asked for, before checking signatures', async () => {
		const db = database();
		const source = database();
		const sourceStore = new CatalogStore({ db: source, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
		const parent = await signedEvent(founder, { kind: 'put', body: putBody('parent') });
		const unrelated = await signedEvent(founder, { kind: 'put', body: putBody('unrelated') });
		await sourceStore.admit(KEY, [parent, unrelated], { sourcePeer: 's', allowPending: false });
		const child = await signedEvent(founder, { kind: 'put', parents: [parent.hash], body: putBody('child') });
		const liar = peerFrom('liar', source, { events: async () => ({ events: [unrelated.blob, parent.blob] }) });
		const svc = service(db, [], { liar });
		svc.start();
		svc.onGossip(NETWORK_A, { type: 'catalog_event', catalog: NETWORK_A, genesis: KEY.genesis, blob: encodeBase64url(child.blob) }, 'liar');
		await Bun.sleep(50);
		expect(catalogLogStats(db, KEY).events).toBe(0);
	});

	it('compares as soon as a member subscribes when the first round found nobody to ask', async () => {
		const db = database();
		const source = database();
		const sourceStore = new CatalogStore({ db: source, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
		await sourceStore.admit(KEY, [await signedEvent(founder, { kind: 'put', body: putBody('early') })], { sourcePeer: 's', allowPending: false });
		const topicPeers: string[] = [];
		let subscribed: ((peer: string, topic: string) => void) | undefined;
		const member = peerFrom('member', source);
		const svc = new CatalogService({
			db,
			getNetwork: () => ({
				signAsNode: founder.signer.signAsNode,
				unsealAsNode: founder.unsealAsNode,
				getRecentTopicMembers: () => [],
				getNodeInfo: () => ({ peerID: 'self' }),
				broadcast: async () => {},
				getTopicPeers: () => topicPeers,
				dialProtocolByPeerId: async () => Promise.reject(new Error('not used')),
				onPeerSubscribe: handler => {
					subscribed = handler;
					return () => (subscribed = undefined);
				},
			}),
			networks: { trustedOwnerOf: () => founder.peerID, joinedNetworkIDs: () => [NETWORK_A], addMembershipListener: () => () => {} },
			freeDiskBytes: async () => 1e12,
			emit: () => {},
			openClient: async peer => (peer === 'member' ? member : Promise.reject(new Error(`no client for ${peer}`))),
		});
		services.push(svc);
		svc.start();
		await svc.compare(NETWORK_A);
		expect(member.calls).toEqual([]);
		topicPeers.push('member');
		// A subscription to another network's topic leaves this catalog waiting.
		subscribed!('member', 'lish/another-network');
		await Bun.sleep(50);
		expect(member.calls).toEqual([]);
		subscribed!('member', `lish/${NETWORK_A}`);
		// Loaded within two seconds, not on the membership check 30 s later.
		for (let waited = 0; waited < 100 && catalogLogStats(db, KEY).events === 0; waited++) await Bun.sleep(20);
		expect(catalogLogStats(db, KEY).events).toBe(1);
		await svc.stop();
		expect(subscribed).toBeUndefined();
	});

	it('stores the parents a forwarder returns when they are exactly what was asked for', async () => {
		const db = database();
		const source = database();
		const sourceStore = new CatalogStore({ db: source, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
		const parent = await signedEvent(founder, { kind: 'put', body: putBody('parent') });
		await sourceStore.admit(KEY, [parent], { sourcePeer: 's', allowPending: false });
		const child = await signedEvent(founder, { kind: 'put', parents: [parent.hash], body: putBody('child') });
		const svc = service(db, [], { honest: peerFrom('honest', source) });
		svc.start();
		svc.onGossip(NETWORK_A, { type: 'catalog_event', catalog: NETWORK_A, genesis: KEY.genesis, blob: encodeBase64url(child.blob) }, 'honest');
		await Bun.sleep(50);
		expect(catalogLogStats(db, KEY).events).toBe(2);
	});

	it('opens writes only after a round with random peers pulled a whole log', async () => {
		const db = database();
		const source = database();
		await new CatalogStore({ db: source, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 }).admit(KEY, [await signedEvent(founder, { kind: 'put', body: putBody('a') })], { sourcePeer: 's', allowPending: false });
		const svc = service(db, ['peer-1'], { 'peer-1': peerFrom('peer-1', source) });
		svc.start();
		await svc.compare(NETWORK_A);
		expect(svc.writable(NETWORK_A)).toBe(true);
		expect(catalogLogStats(db, KEY).events).toBe(1);
	});

	it('compares at the next membership check after gossip it had to drop unread', async () => {
		const db = database();
		const source = database();
		const sourceStore = new CatalogStore({ db: source, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
		const first = await signedEvent(founder, { kind: 'put', body: putBody('a') });
		await sourceStore.admit(KEY, [first], { sourcePeer: 's', allowPending: false });
		const svc = service(db, ['peer-1'], { 'peer-1': peerFrom('peer-1', source) });
		svc.start();
		await svc.compare(NETWORK_A);
		expect(svc.writable(NETWORK_A)).toBe(true);
		// A burst over the forwarder's budget; what is over it is dropped before it is decoded.
		for (let i = 0; i <= CATALOG_SERVICE_TIMING.gossipPerForwarderPerMinute; i++) svc.onGossip(NETWORK_A, { type: 'catalog_event', catalog: NETWORK_A, genesis: KEY.genesis, blob: '!' }, 'peer-1');
		await sourceStore.admit(KEY, [await signedEvent(founder, { kind: 'put', parents: [first.hash], body: putBody('b') })], { sourcePeer: 's', allowPending: false });
		// A writable node otherwise waits for the four-minute interval.
		svc.reconcileMemberships();
		await Bun.sleep(50);
		expect(catalogLogStats(db, KEY).events).toBe(2);
	});

	it.each([false, true])('continues a partial log promptly even with another, empty peer (%s)', async withEmpty => {
		const db = database();
		const source = database();
		const events: IVerifiedCatalogEvent[] = [];
		for (let i = 0; i < 150; i++) events.push(await signedEvent(founder, { kind: 'put', parents: events.length > 0 ? [events[events.length - 1]!.hash] : [], body: putBody(`item-${i}`) }));
		await new CatalogStore({ db: source, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 }).admit(KEY, events, { sourcePeer: 's', allowPending: false });
		const honest = peerFrom('peer-1', source);
		// One event per page: a session of 64 pages ends long before the log does.
		const slow = peerFrom('peer-1', source, {
			log: async (key, afterSeq, afterHash, signal) => {
				const page = await honest.log(key, afterSeq, afterHash, signal);
				return 'events' in page ? { events: page.events.slice(0, 1), complete: page.complete && page.events.length <= 1 } : page;
			},
		});
		const svc = service(db, withEmpty ? ['peer-1', 'empty'] : ['peer-1'], { 'peer-1': slow, empty: peerFrom('empty', database()) });
		svc.start();
		await svc.compare(NETWORK_A);
		// No further call: the rounds that follow are the service's own.
		for (let waited = 0; waited < 100 && catalogLogStats(db, KEY).events !== 150; waited++) await Bun.sleep(20);
		expect(catalogLogStats(db, KEY).events).toBe(150);
		expect(svc.writable(NETWORK_A)).toBe(true);
	});

	it('continues with the peer whose session ran out of budget instead of starting over with others', async () => {
		const db = database();
		const source = database();
		const events: IVerifiedCatalogEvent[] = [];
		for (let i = 0; i < 150; i++) events.push(await signedEvent(founder, { kind: 'put', parents: events.length > 0 ? [events[events.length - 1]!.hash] : [], body: putBody(`item-${i}`) }));
		await new CatalogStore({ db: source, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 }).admit(KEY, events, { sourcePeer: 's', allowPending: false });
		const names = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];
		// Every peer has the whole log and hands it out one event per page.
		const clients = Object.fromEntries(
			names.map(name => {
				const honest = peerFrom(name, source);
				return [
					name,
					peerFrom(name, source, {
						log: async (key, afterSeq, afterHash, signal) => {
							const page = await honest.log(key, afterSeq, afterHash, signal);
							return 'events' in page ? { events: page.events.slice(0, 1), complete: page.complete && page.events.length <= 1 } : page;
						},
					}),
				];
			})
		);
		// The first round draws the last three peers, every later draw the first ones: without going
		// back to the peer it was reading from, the second round only reads what it already has.
		let draws = 0;
		const svc = service(db, names, clients, () => (draws++ < 3 ? 0.99 : 0));
		svc.start();
		await svc.compare(NETWORK_A);
		await Bun.sleep(600);
		expect(catalogLogStats(db, KEY).events).toBe(150);
	});

	it('applies what a session stored before the connection broke', async () => {
		const db = database();
		const source = database();
		const grant = await signedEvent(founder, { kind: 'grant', body: { subject: attacker.peerID, role: 'publisher' } });
		const put = await signedEvent(attacker, { kind: 'put', via: grant.hash, parents: [grant.hash], body: putBody('a') });
		const revoke = await signedEvent(founder, { kind: 'revoke', parents: [put.hash], body: { target: grant.hash } });
		await new CatalogStore({ db: source, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 }).admit(KEY, [grant, put, revoke], { sourcePeer: 's', allowPending: false });
		const honest = peerFrom('peer-1', source);
		// The first page announces more; asking for it fails, after the page with the revocation was stored.
		const breaking = peerFrom('peer-1', source, {
			log: async (key, afterSeq, afterHash, signal) => {
				if (afterSeq > 0) throw new Error('connection lost');
				return { ...(await honest.log(key, afterSeq, afterHash, signal)), complete: false };
			},
		});
		const svc = service(db, ['peer-1'], { 'peer-1': breaking });
		svc.start();
		await svc.compare(NETWORK_A);
		expect(catalogLogStats(db, KEY).events).toBe(3);
		expect(listCatalogRoles(db, KEY).map(role => role.role)).toEqual(['founder']);
	});

	it('blocks a peer whose log page is larger than any honest page', async () => {
		const db = database();
		const blobs: IVerifiedCatalogEvent[] = [];
		for (let i = 0; i <= CATALOG_PROTOCOL_LIMITS.maxLogEvents; i++) blobs.push(await signedEvent(founder, { kind: 'put', body: putBody(`item-${i}`) }));
		const flood = peerFrom('flood', database(), {
			heads: async () => ({ heads: [], more: false, maxSeq: blobs.length, events: blobs.length, entries: 0 }),
			log: async (): Promise<CatalogLogResponse> => ({ events: blobs.map((event, i): [number, Uint8Array] => [i + 1, encodeCatalogEventBlob(event)]), complete: true }),
		});
		const svc = service(db, ['flood'], { flood });
		svc.start();
		await svc.compare(NETWORK_A);
		expect(catalogLogStats(db, KEY).events).toBe(0);
		expect(svc.writable(NETWORK_A)).toBe(false);
	});
});

describe('catalog responder', () => {
	it('keeps an events answer within one page budget', async () => {
		const db = database();
		const store = new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
		const big: IVerifiedCatalogEvent[] = [];
		for (let i = 0; i < 40; i++) big.push(await signedEvent(founder, { kind: 'put', body: { ...putBody(`big-${i}`), description: 'x'.repeat(15000) } }));
		await store.admit(KEY, big, { sourcePeer: 's', allowPending: false });
		const want = big.map(event => event.hash);
		const answer = answerCatalogRequest({ db, hasCatalog: () => true }, { type: 'events', catalog: KEY.networkID, genesis: KEY.genesis, want }) as { events: Uint8Array[] };
		expect(answer.events.reduce((sum, blob) => sum + blob.byteLength, 0)).toBeLessThanOrEqual(CATALOG_PROTOCOL_LIMITS.maxLogBytes);
		expect(answer.events.length).toBeGreaterThan(0);
		expect(answer.events.length).toBeLessThan(40);
	});
});
