import { beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { catalogGenesisHash } from '../../../src/catalog/catalog-event.ts';
import { CATALOG_STORE_LIMITS, type CatalogStoreLimits } from '../../../src/catalog/catalog-limits.ts';
import { CatalogStore } from '../../../src/catalog/catalog-store.ts';
import { catalogChainAt, catalogChainStart, catalogHeads, catalogLogStats, catalogPendingTotals, clearCatalogData, deleteCatalogsOfNetwork, initCatalogTables, nextCatalogChain, type CatalogKey } from '../../../src/db/catalog.ts';
import { identity, NETWORK_A, NETWORK_B, putBody, signedEvent } from './helpers.ts';

const founder = await identity(20);
const publisher = await identity(21);
const stranger = await identity(22);
const KEY_A: CatalogKey = { networkID: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A) };
const KEY_B: CatalogKey = { networkID: NETWORK_B, genesis: catalogGenesisHash(NETWORK_B) };
const STRICT = { sourcePeer: 'peer-x', allowPending: false };
const LENIENT = { sourcePeer: 'peer-x', allowPending: true };

let db: Database;
let owners: Map<string, string>;
let freeDisk: number;
let limits: CatalogStoreLimits;
let store: CatalogStore;

beforeEach(() => {
	db = new Database(':memory:');
	initCatalogTables(db);
	owners = new Map([
		[NETWORK_A, founder.peerID],
		[NETWORK_B, founder.peerID],
	]);
	freeDisk = 10 * 1024 ** 3;
	limits = CATALOG_STORE_LIMITS;
	store = new CatalogStore({ db, networkOwner: id => owners.get(id), freeDiskBytes: async () => freeDisk, limits: () => limits });
});

async function chainOfThree() {
	const grant = await signedEvent(founder, { kind: 'grant', body: { subject: publisher.peerID, role: 'publisher' } });
	const put = await signedEvent(publisher, { kind: 'put', via: grant.hash, parents: [grant.hash], body: putBody('item-1') });
	const edit = await signedEvent(publisher, { kind: 'put', via: grant.hash, parents: [put.hash], body: putBody('item-1', 'renamed') });
	return { grant, put, edit };
}

describe('catalog store admission', () => {
	it('stores events in causal order, keeps heads and a verifiable log chain', async () => {
		const { grant, put, edit } = await chainOfThree();
		const result = await store.admit(KEY_A, [grant, put, edit], STRICT);
		expect(result.stored).toEqual([grant.hash, put.hash, edit.hash]);
		expect(catalogHeads(db, KEY_A)).toEqual([edit.hash]);
		let chain = catalogChainStart(KEY_A);
		for (const [i, event] of [grant, put, edit].entries()) chain = nextCatalogChain(chain, i + 1, event.hash);
		expect(catalogChainAt(db, KEY_A, 3)).toBe(chain);
	});

	it('treats a repeated event as a no-op and accepts an older event of the same author late', async () => {
		const { grant, put, edit } = await chainOfThree();
		const sibling = await signedEvent(publisher, { kind: 'put', via: grant.hash, parents: [grant.hash], body: putBody('item-2'), created: '2020-01-01T00:00:00.000Z' });
		await store.admit(KEY_A, [grant, put, edit], STRICT);
		const again = await store.admit(KEY_A, [put, sibling], STRICT);
		expect(again.outcomes.get(put.hash)).toBe('duplicate');
		expect(again.outcomes.get(sibling.hash)).toBe('stored');
		expect(catalogLogStats(db, KEY_A).events).toBe(4);
	});

	it('parks an event with missing parents and stores it once they arrive, in any order', async () => {
		const { grant, put, edit } = await chainOfThree();
		const first = await store.admit(KEY_A, [edit, put], LENIENT);
		expect([...first.outcomes.values()]).toEqual(['pending', 'pending']);
		const second = await store.admit(KEY_A, [grant], LENIENT);
		expect(second.stored).toEqual([grant.hash, put.hash, edit.hash]);
		expect(catalogPendingTotals(db, KEY_A).events).toBe(0);
	});

	it('does not park on strict pages', async () => {
		const { put } = await chainOfThree();
		expect((await store.admit(KEY_A, [put], STRICT)).outcomes.get(put.hash)).toBe('missing');
		expect(catalogPendingTotals(db, KEY_A).events).toBe(0);
	});

	it('refuses for good what can never be valid, and every descendant of it', async () => {
		const { grant } = await chainOfThree();
		const genesisByStranger = await signedEvent(stranger, { kind: 'grant', body: { subject: stranger.peerID, role: 'administrator' } });
		const foreignVia = await signedEvent(stranger, { kind: 'put', via: grant.hash, parents: [grant.hash], body: putBody('x') });
		const notAncestor = await signedEvent(publisher, { kind: 'put', via: grant.hash, parents: [], body: putBody('y') });
		const child = await signedEvent(stranger, { kind: 'put', via: 'genesis', parents: [genesisByStranger.hash], body: putBody('z') });
		await store.admit(KEY_A, [grant], STRICT);
		const result = await store.admit(KEY_A, [genesisByStranger, foreignVia, notAncestor, child], STRICT);
		expect([...result.outcomes.values()]).toEqual(['rejected', 'rejected', 'rejected', 'rejected']);
		expect(catalogLogStats(db, KEY_A).events).toBe(1);
	});

	it('requires a revocation target among the ancestors', async () => {
		const { grant } = await chainOfThree();
		const unrelated = await signedEvent(founder, { kind: 'grant', body: { subject: stranger.peerID, role: 'publisher' } });
		const revoke = await signedEvent(founder, { kind: 'revoke', parents: [unrelated.hash], body: { target: grant.hash } });
		await store.admit(KEY_A, [grant, unrelated], STRICT);
		expect((await store.admit(KEY_A, [revoke], STRICT)).outcomes.get(revoke.hash)).toBe('rejected');
	});

	it('keeps a flood from one source from evicting what other sources parked', async () => {
		limits = { ...CATALOG_STORE_LIMITS, pending: { maxEvents: 10, maxBytes: 1 << 30, maxEventsPerSource: 3, maxBytesPerSource: 1 << 30 } };
		const missing = 'sha256:' + 'f'.repeat(64);
		const honest = await signedEvent(founder, { kind: 'put', parents: [missing], body: putBody('honest') });
		await store.admit(KEY_A, [honest], { sourcePeer: 'honest', allowPending: true });
		for (let i = 0; i < 6; i++) await store.admit(KEY_A, [await signedEvent(stranger, { kind: 'put', parents: [missing], body: putBody(`spam-${i}`) })], { sourcePeer: 'spammer', allowPending: true });
		expect(catalogPendingTotals(db, KEY_A, 'honest').events).toBe(1);
		expect(catalogPendingTotals(db, KEY_A, 'spammer').events).toBe(3);
	});

	it('stops at the safety cap and below the free-space floor without storing anything more', async () => {
		const { grant, put, edit } = await chainOfThree();
		limits = { ...CATALOG_STORE_LIMITS, maxEvents: 2 };
		const capped = await store.admit(KEY_A, [grant, put, edit], STRICT);
		expect(capped.full).toBe('cap');
		expect(capped.outcomes.get(edit.hash)).toBe('full');
		limits = CATALOG_STORE_LIMITS;
		freeDisk = CATALOG_STORE_LIMITS.minFreeDisk - 1;
		expect((await store.admit(KEY_A, [edit], STRICT)).full).toBe('disk');
		freeDisk = CATALOG_STORE_LIMITS.minFreeDisk;
		expect((await store.admit(KEY_A, [edit], STRICT)).stored).toEqual([edit.hash]);
	});

	it('writes nothing for a network deleted meanwhile', async () => {
		const { grant } = await chainOfThree();
		owners.delete(NETWORK_A);
		expect((await store.admit(KEY_A, [grant], STRICT)).outcomes.get(grant.hash)).toBe('no-network');
		expect(catalogLogStats(db, KEY_A).events).toBe(0);
	});
});

describe('catalog cleanup', () => {
	it('deletes one network library completely and leaves other networks alone', async () => {
		const { grant, put } = await chainOfThree();
		const grantB = await signedEvent(founder, { kind: 'grant', catalog: NETWORK_B, body: { subject: publisher.peerID, role: 'publisher' } });
		const orphan = await signedEvent(founder, { kind: 'put', parents: ['sha256:' + 'e'.repeat(64)], body: putBody('orphan') });
		await store.admit(KEY_A, [grant, put, orphan], LENIENT);
		await store.admit(KEY_B, [grantB], STRICT);
		deleteCatalogsOfNetwork(db, NETWORK_A);
		for (const table of ['catalog_events', 'catalog_heads', 'catalog_pending', 'catalog_rejected', 'catalog_peer_cursors', 'catalog_sync_state']) {
			expect(db.query<{ c: number }, [string]>(`SELECT COUNT(*) AS c FROM ${table} WHERE network_id = ?`).get(NETWORK_A)!.c).toBe(0);
		}
		expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM catalog_pending_wants').get()!.c).toBe(0);
		expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM catalog_edges').get()!.c).toBe(0);
		expect(catalogLogStats(db, KEY_B).events).toBe(1);
		clearCatalogData(db);
		expect(catalogLogStats(db, KEY_B).events).toBe(0);
	});
});
