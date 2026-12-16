import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ErrorCodes } from '@shared';
import { catalogGenesisHash, type IVerifiedCatalogEvent } from '../../../src/catalog/catalog-event.ts';
import { CatalogService, encodeBase64url } from '../../../src/catalog/catalog-service.ts';
import { CatalogStore } from '../../../src/catalog/catalog-store.ts';
import { catalogLogStats, initCatalogTables, listCatalogEntries, listCatalogRoles, setCatalogSyncState, type CatalogKey } from '../../../src/db/catalog.ts';
import { identity, NETWORK_A, putBody, signedEvent, type TestIdentity } from './helpers.ts';

const founder = await identity(70);
const writer = await identity(71);
const KEY: CatalogKey = { networkID: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A) };
const services: CatalogService[] = [];

function serviceFor(self: TestIdentity, db: Database, freeDiskBytes = async () => 1e12): { service: CatalogService; published: unknown[] } {
	const published: unknown[] = [];
	const service = new CatalogService({
		db,
		getNetwork: () => ({
			signAsNode: self.signer.signAsNode,
			unsealAsNode: self.unsealAsNode,
			getRecentTopicMembers: () => [],
			getNodeInfo: () => ({ peerID: self.peerID }),
			broadcast: async (_topic, data) => void published.push(data),
			getTopicPeers: () => [],
			dialProtocolByPeerId: async () => {
				throw new Error('no peers in this test');
			},
		}),
		networks: { trustedOwnerOf: id => (id === NETWORK_A ? founder.peerID : undefined), joinedNetworkIDs: () => [NETWORK_A], addMembershipListener: () => () => {} },
		freeDiskBytes,
		emit: () => {},
	});
	service.start();
	services.push(service);
	return { service, published };
}

afterEach(() => {
	for (const service of services.splice(0)) service.stop();
});

function database(): Database {
	const db = new Database(':memory:');
	initCatalogTables(db);
	return db;
}

describe('catalog service writes', () => {
	it('refuses a non-founder write before the whole log of a peer was loaded and compared recently', async () => {
		const db = database();
		await new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 }).admit(KEY, [await signedEvent(founder, { kind: 'grant', body: { subject: writer.peerID, role: 'publisher' } })], { sourcePeer: 'test', allowPending: false });
		const { service } = serviceFor(writer, db);
		await expect(service.write(NETWORK_A, 'put', putBody('x') as never)).rejects.toMatchObject({ code: ErrorCodes.CATALOG_NOT_LOADED });
		setCatalogSyncState(db, KEY, { fullyLoaded: true, lastComparedAt: Date.now() - 6 * 60_000, comparedPeers: 1 });
		await expect(service.write(NETWORK_A, 'put', putBody('x') as never)).rejects.toMatchObject({ code: ErrorCodes.CATALOG_NOT_LOADED });
		setCatalogSyncState(db, KEY, { fullyLoaded: true, lastComparedAt: Date.now(), comparedPeers: 1 });
		await service.write(NETWORK_A, 'put', putBody('x') as never);
		expect(listCatalogEntries(db, KEY).map(e => e.lishID)).toEqual(['x']);
	});

	it('refuses a local event if the grant was revoked while checking disk space', async () => {
		const db = database();
		const store = new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
		const grant = await signedEvent(founder, { kind: 'grant', body: { subject: writer.peerID, role: 'publisher' } });
		const revoke = await signedEvent(founder, { kind: 'revoke', parents: [grant.hash], body: { target: grant.hash } });
		const peer = { sourcePeer: 'peer', allowPending: false };
		await store.admit(KEY, [grant], peer);
		const { service, published } = serviceFor(writer, db, async () => {
			await store.admit(KEY, [revoke], peer);
			return 1e12;
		});
		setCatalogSyncState(db, KEY, { fullyLoaded: true, lastComparedAt: Date.now(), comparedPeers: 1 });
		await expect(service.write(NETWORK_A, 'put', putBody('x') as never)).rejects.toMatchObject({ code: ErrorCodes.CATALOG_NOT_ALLOWED });
		expect(published).toHaveLength(0);
		expect(catalogLogStats(db, KEY).events).toBe(2);
	});

	it('lets the founder write in a network with no other node', async () => {
		const db = database();
		const { service } = serviceFor(founder, db);
		expect(service.writable(NETWORK_A)).toBe(true);
		// Known before the first event: the UI offers management to the roles it is told about.
		expect(listCatalogRoles(db, KEY)).toEqual([{ subject: founder.peerID, role: 'founder', grant: 'genesis' }]);
		await service.write(NETWORK_A, 'grant', { subject: writer.peerID, role: 'publisher' } as never);
		await service.write(NETWORK_A, 'put', putBody('x') as never);
		expect(listCatalogEntries(db, KEY).map(e => e.lishID)).toEqual(['x']);
	});

	it('refuses before signing what the replay would refuse', async () => {
		const db = database();
		const { service, published } = serviceFor(writer, db);
		setCatalogSyncState(db, KEY, { fullyLoaded: true, lastComparedAt: Date.now(), comparedPeers: 1 });
		await expect(service.write(NETWORK_A, 'put', putBody('x') as never)).rejects.toMatchObject({ code: ErrorCodes.CATALOG_NOT_ALLOWED });
		expect(published).toEqual([]);
	});

	it('always lists the signing grant among the parents, even with more than 16 heads', async () => {
		const db = database();
		const store = new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
		// 17 concurrent founder events; the grant to the writer has the largest hash of them.
		const roots: IVerifiedCatalogEvent[] = [];
		for (let i = 0; i < 16; i++) roots.push(await signedEvent(founder, { kind: 'put', body: putBody(`root-${i}`, `root-${i}`, String((i % 9) + 1)) }));
		let grant: IVerifiedCatalogEvent;
		for (let attempt = 0; ; attempt++) {
			grant = await signedEvent(founder, { kind: 'grant', body: { subject: writer.peerID, role: 'publisher' }, created: `2026-11-02T10:00:00.${attempt}Z` });
			if (roots.every(root => root.hash < grant.hash)) break;
		}
		await store.admit(KEY, [...roots, grant], { sourcePeer: 'test', allowPending: false });
		const { service } = serviceFor(writer, db);
		setCatalogSyncState(db, KEY, { fullyLoaded: true, lastComparedAt: Date.now(), comparedPeers: 1 });
		const event = await service.write(NETWORK_A, 'put', putBody('mine') as never);
		expect(event.event.parents).toHaveLength(16);
		expect(event.event.parents).toContain(grant.hash);
		expect(listCatalogEntries(db, KEY).some(e => e.lishID === 'mine')).toBe(true);
	});

	it('builds an edit on the version it edits, even with more than 16 heads', async () => {
		const db = database();
		const store = new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
		const grant = await signedEvent(founder, { kind: 'grant', body: { subject: writer.peerID, role: 'publisher' } });
		// 17 concurrent heads; the publisher's item has the largest hash, so the smallest 16 leave it out.
		const roots: IVerifiedCatalogEvent[] = [];
		for (let i = 0; i < 16; i++) roots.push(await signedEvent(founder, { kind: 'put', parents: [grant.hash], body: putBody(`root-${i}`) }));
		let item: IVerifiedCatalogEvent;
		for (let attempt = 0; ; attempt++) {
			item = await signedEvent(writer, { kind: 'put', via: grant.hash, parents: [grant.hash], body: putBody('item'), created: `2026-11-02T10:00:00.${attempt}Z` });
			if (roots.every(root => root.hash < item.hash)) break;
		}
		await store.admit(KEY, [grant, ...roots, item], { sourcePeer: 'test', allowPending: false });
		const { service } = serviceFor(founder, db);
		const edit = await service.write(NETWORK_A, 'put', putBody('item', 'renamed') as never);
		expect(edit.event.parents).toContain(item.hash);
		// Without the item's version among its ancestors the edit would be a new add, owned by the founder.
		expect(listCatalogEntries(db, KEY).find(e => e.lishID === 'item')).toMatchObject({ name: 'renamed', owner: writer.peerID });
	});
});

describe('catalog service among several nodes', () => {
	it('lets the roles undo a takeover by a forged add of the same content: revoke, delete, add again', async () => {
		const moderator = await identity(72);
		const [victim, forger] = [writer, await identity(73)].sort((a, b) => (a.peerID < b.peerID ? -1 : 1)) as [TestIdentity, TestIdentity];
		const mesh = [founder, moderator, victim].map(self => {
			const db = database();
			return { db, ...serviceFor(self, db) };
		});
		const [first, second, third] = mesh as [(typeof mesh)[0], (typeof mesh)[0], (typeof mesh)[0]];
		for (const node of [second, third]) setCatalogSyncState(node.db, KEY, { fullyLoaded: true, lastComparedAt: Date.now(), comparedPeers: 1 });
		let total = 0;
		// Every node hears what the others published, and what the forger sends, as gossip.
		const spread = async (forged: IVerifiedCatalogEvent[] = []): Promise<void> => {
			for (const from of mesh) {
				for (const message of from.published.splice(0)) {
					total++;
					for (const to of mesh) if (to !== from) to.service.onGossip(NETWORK_A, message as Record<string, unknown>, 'peer');
				}
			}
			for (const event of forged) {
				total++;
				for (const to of mesh) to.service.onGossip(NETWORK_A, { type: 'catalog_event', catalog: NETWORK_A, genesis: KEY.genesis, blob: encodeBase64url(event.blob) }, 'forger');
			}
			for (let waited = 0; mesh.some(node => catalogLogStats(node.db, KEY).events !== total); waited += 5) {
				if (waited > 2000) throw new Error('the nodes did not end with the same log');
				await Bun.sleep(5);
			}
		};
		const item = (node: (typeof mesh)[0]) => listCatalogEntries(node.db, KEY).find(e => e.lishID === 'item');

		await first.service.write(NETWORK_A, 'grant', { subject: moderator.peerID, role: 'moderator' } as never);
		await first.service.write(NETWORK_A, 'grant', { subject: victim.peerID, role: 'publisher' } as never);
		const grant = await first.service.write(NETWORK_A, 'grant', { subject: forger.peerID, role: 'publisher' } as never);
		await spread();
		await third.service.write(NETWORK_A, 'put', putBody('item', 'original') as never);
		await spread();
		// Forged parents: the add claims it never saw the item it copies. Among equal roles the higher Peer ID wins.
		await spread([await signedEvent(forger, { kind: 'put', via: grant.hash, parents: [grant.hash], body: putBody('item', 'taken') })]);
		for (const node of mesh) expect(item(node)).toMatchObject({ name: 'taken', owner: forger.peerID });

		await first.service.write(NETWORK_A, 'revoke', { target: grant.hash } as never);
		await spread();
		await second.service.write(NETWORK_A, 'delete', { lishID: 'item' } as never);
		await spread();
		for (const node of mesh) expect(item(node)).toBeUndefined();
		await third.service.write(NETWORK_A, 'put', putBody('item', 'original') as never);
		await spread();
		// The revoked forger tries the same again: stored, never valid.
		await spread([await signedEvent(forger, { kind: 'put', via: grant.hash, parents: [grant.hash], body: putBody('item', 'taken again'), created: '2026-11-02T11:00:00.000Z' })]);
		for (const node of mesh) expect(item(node)).toMatchObject({ name: 'original', owner: victim.peerID });
	});
});
