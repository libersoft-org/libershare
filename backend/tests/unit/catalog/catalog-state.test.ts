import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { catalogGenesisHash } from '../../../src/catalog/catalog-event.ts';
import { rebuildCatalogState } from '../../../src/catalog/catalog-state.ts';
import { CatalogStore } from '../../../src/catalog/catalog-store.ts';
import { getCatalogEntry, initCatalogTables, listCatalogEntries, listCatalogRoles, type CatalogKey } from '../../../src/db/catalog.ts';
import { identity, NETWORK_A, putBody, signedEvent } from './helpers.ts';

const founder = await identity(50);
const publisher = await identity(51);
const KEY: CatalogKey = { networkID: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A) };

describe('derived catalog state', () => {
	it('mirrors the replay, reports what changed and is stable when nothing changed', async () => {
		const db = new Database(':memory:');
		initCatalogTables(db);
		const store = new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
		const grant = await signedEvent(founder, { kind: 'grant', body: { subject: publisher.peerID, role: 'publisher' } });
		const put = await signedEvent(publisher, { kind: 'put', via: grant.hash, parents: [grant.hash], body: { ...putBody('item'), tags: ['a', 'b'], description: 'text' } });
		await store.admit(KEY, [grant], { sourcePeer: 'local', allowPending: false });
		expect(rebuildCatalogState(db, KEY, founder.peerID)).toEqual({ entries: false, roles: true });
		await store.admit(KEY, [put], { sourcePeer: 'local', allowPending: false });
		expect(rebuildCatalogState(db, KEY, founder.peerID)).toEqual({ entries: true, roles: false });
		expect(rebuildCatalogState(db, KEY, founder.peerID)).toEqual({ entries: false, roles: false });
		expect(listCatalogEntries(db, KEY)).toEqual([{ lishID: 'item', manifestHash: 'sha256:' + '1'.repeat(64), deleted: false, event: put.hash, name: 'item', description: 'text', tags: ['a', 'b'], totalSize: 1, fileCount: 1, editor: publisher.peerID, owner: publisher.peerID, addedAs: 'publisher', protected: false }]);
		expect(listCatalogRoles(db, KEY).map(r => r.role)).toEqual(expect.arrayContaining(['founder', 'publisher']));
		const del = await signedEvent(publisher, { kind: 'delete', via: grant.hash, parents: [put.hash], body: { lishID: 'item' } });
		await store.admit(KEY, [del], { sourcePeer: 'local', allowPending: false });
		rebuildCatalogState(db, KEY, founder.peerID);
		expect(listCatalogEntries(db, KEY)).toEqual([]);
		expect(getCatalogEntry(db, KEY, 'item')).toEqual({ lishID: 'item', manifestHash: 'sha256:' + '1'.repeat(64), deleted: true });
	});
});
