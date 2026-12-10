import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ErrorCodes, type IStoredLISH } from '@shared';
import { initCatalogHandlers } from '../../../src/api/catalog.ts';
import { suggestContentType } from '../../../src/catalog/catalog-content-type.ts';
import { catalogGenesisHash } from '../../../src/catalog/catalog-event.ts';
import { CatalogService } from '../../../src/catalog/catalog-service.ts';
import { initCatalogTables, setCatalogSyncState } from '../../../src/db/catalog.ts';
import { identity, NETWORK_A, type TestIdentity } from './helpers.ts';

const founder = await identity(90);
const publisher = await identity(91);
const KEY = { networkID: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A) };
const services: CatalogService[] = [];
const lish = (id: string): IStoredLISH => ({ id, name: id, created: '2026-11-02T10:00:00.000Z', chunkSize: 4, checksumAlgo: 'sha256', files: [{ path: 'film.mkv', size: 4, checksums: ['aa'] }], directories: [] }) as IStoredLISH;

afterEach(() => {
	for (const service of services.splice(0)) service.stop();
});

function handlersFor(self: TestIdentity, db: Database) {
	const service = new CatalogService({
		db,
		getNetwork: () => ({
			signAsNode: self.signer.signAsNode,
			unsealAsNode: self.unsealAsNode,
			getRecentTopicMembers: () => [],
			getNodeInfo: () => ({ peerID: self.peerID }),
			broadcast: async () => {},
			getTopicPeers: () => [],
			dialProtocolByPeerId: async () => {
				throw new Error('no peers in this test');
			},
		}),
		networks: { trustedOwnerOf: id => (id === NETWORK_A ? founder.peerID : undefined), joinedNetworkIDs: () => [NETWORK_A], addMembershipListener: () => () => {} },
		freeDiskBytes: async () => 1e12,
		emit: () => {},
	});
	service.start();
	services.push(service);
	return initCatalogHandlers({ db, service, getLISH: id => lish(id), localPeerID: () => self.peerID, assertLishIDFree: () => {}, topicPeers: () => [], findHolder: async () => null, fetchManifest: async () => lish('x'), importForDownload: async () => ({ lishID: 'x' }) });
}

describe('the suggested category', () => {
	const files = (...paths: string[]) => ({ files: paths.map(path => ({ path, size: 1000, checksums: ['aa'] })) });

	it('knows a DVD folder, a Blu-ray stream and bare audio tracks', () => {
		expect(suggestContentType(files('VIDEO_TS/VTS_01_1.VOB', 'VIDEO_TS/VIDEO_TS.IFO'))).toBe('video');
		expect(suggestContentType(files('BDMV/STREAM/00000.m2ts'))).toBe('video');
		expect(suggestContentType(files('concert.dts', 'concert.ac3'))).toBe('audio');
		expect(suggestContentType(files('notes.xyz'))).toBe('other');
	});
});

describe('adding an item over the API', () => {
	it('refuses an unsigned LISH under the ID of a signed one before signing', async () => {
		const db = new Database(':memory:');
		initCatalogTables(db);
		const api = handlersFor(founder, db);
		await expect(api.add({ networkID: NETWORK_A, lishID: '123add53-1166-8c2c-b024-1428dd1104aa' })).rejects.toMatchObject({ code: ErrorCodes.CATALOG_SIGNATURE_REMOVED });
		expect(api.list({ networkID: NETWORK_A }).total).toBe(0);
	});
});

describe('custom categories over the API', () => {
	it('lets the founder manage categories and file items under them, with fallback after a delete', async () => {
		const db = new Database(':memory:');
		initCatalogTables(db);
		const api = handlersFor(founder, db);
		const films = await api.createCategory({ networkID: NETWORK_A, name: '  Films ' });
		expect(films.name).toBe('Films');
		expect(films.id).toMatch(/^[0-9a-f]{32}$/);
		expect(api.categories({ networkID: NETWORK_A })).toEqual([films]);

		const item = await api.add({ networkID: NETWORK_A, lishID: 'film', metadata: { category: films.id } });
		expect(item.category).toBe(films.id);
		expect(item.contentType).toBe('video');
		await expect(api.add({ networkID: NETWORK_A, lishID: 'other', metadata: { category: 'f'.repeat(32) } })).rejects.toMatchObject({ code: ErrorCodes.CATALOG_CATEGORY_NOT_FOUND });

		expect(await api.renameCategory({ networkID: NETWORK_A, id: films.id, name: 'Movies' })).toEqual([{ id: films.id, name: 'Movies' }]);
		expect(await api.deleteCategory({ networkID: NETWORK_A, id: films.id })).toEqual([]);
		const fallback = api.get({ networkID: NETWORK_A, lishID: 'film' })!;
		expect(fallback.category).toBeUndefined();
		expect(fallback.contentType).toBe('video');
		await expect(api.renameCategory({ networkID: NETWORK_A, id: films.id, name: 'Back' })).rejects.toMatchObject({ code: ErrorCodes.CATALOG_CATEGORY_NOT_FOUND });

		const music = await api.createCategory({ networkID: NETWORK_A, name: 'Music' });
		expect((await api.update({ networkID: NETWORK_A, lishID: 'film', metadata: { category: music.id } })).category).toBe(music.id);
		expect((await api.update({ networkID: NETWORK_A, lishID: 'film', metadata: { name: 'Renamed' } })).category).toBe(music.id);
		expect((await api.update({ networkID: NETWORK_A, lishID: 'film', metadata: { category: '' } })).category).toBeUndefined();
		await expect(api.createCategory({ networkID: NETWORK_A, name: ' ' })).rejects.toMatchObject({ code: ErrorCodes.INVALID_INPUT_TYPE });
	});

	it('lists the items of one category from the whole library, not from the first page of it', async () => {
		const db = new Database(':memory:');
		initCatalogTables(db);
		const api = handlersFor(founder, db);
		const films = await api.createCategory({ networkID: NETWORK_A, name: 'Films' });
		// Three items sort before the filed ones; a page of two would hold none of the category.
		for (const id of ['a1', 'a2', 'a3']) await api.add({ networkID: NETWORK_A, lishID: id, metadata: { contentType: 'audio' } });
		for (const id of ['z1', 'z2', 'z3']) await api.add({ networkID: NETWORK_A, lishID: id, metadata: { category: films.id } });
		await api.add({ networkID: NETWORK_A, lishID: 'plain', metadata: { contentType: 'video' } });
		const page = api.list({ networkID: NETWORK_A, category: films.id, limit: 2 });
		expect(page.total).toBe(3);
		expect(page.items.map(item => item.lishID)).toEqual(['z1', 'z2']);
		expect(api.list({ networkID: NETWORK_A, category: films.id, limit: 2, offset: 2 }).items.map(item => item.lishID)).toEqual(['z3']);
		// An automatic category holds what has no live custom one; a search narrows within the category.
		expect(api.list({ networkID: NETWORK_A, category: 'video' }).items.map(item => item.lishID)).toEqual(['plain']);
		expect(api.list({ networkID: NETWORK_A, category: 'audio', query: 'a2' })).toMatchObject({ total: 1 });
		await api.deleteCategory({ networkID: NETWORK_A, id: films.id });
		expect(api.list({ networkID: NETWORK_A, category: 'video' }).total).toBe(4);
	});

	it('files an item whose content type this version does not know under "other"', async () => {
		const db = new Database(':memory:');
		initCatalogTables(db);
		const api = handlersFor(founder, db);
		await api.add({ networkID: NETWORK_A, lishID: 'odd', metadata: { contentType: 'hologram' } });
		await api.add({ networkID: NETWORK_A, lishID: 'plain', metadata: { contentType: 'other' } });
		expect(api.list({ networkID: NETWORK_A, category: 'other' }).items.map(item => item.lishID)).toEqual(['odd', 'plain']);
		expect(api.list({ networkID: NETWORK_A, category: 'hologram' }).total).toBe(0);
	});

	it('refuses category management to a publisher before signing', async () => {
		const db = new Database(':memory:');
		initCatalogTables(db);
		const founderAPI = handlersFor(founder, db);
		await founderAPI.grant({ networkID: NETWORK_A, subject: publisher.peerID, role: 'publisher' });
		const films = await founderAPI.createCategory({ networkID: NETWORK_A, name: 'Films' });
		const publisherAPI = handlersFor(publisher, db);
		setCatalogSyncState(db, KEY, { fullyLoaded: true, lastComparedAt: Date.now(), comparedPeers: 1 });
		await expect(publisherAPI.createCategory({ networkID: NETWORK_A, name: 'Mine' })).rejects.toMatchObject({ code: ErrorCodes.CATALOG_NOT_ALLOWED });
		await expect(publisherAPI.deleteCategory({ networkID: NETWORK_A, id: films.id })).rejects.toMatchObject({ code: ErrorCodes.CATALOG_NOT_ALLOWED });
		// Filing an own item under a category is an item edit, open to a publisher.
		expect((await publisherAPI.add({ networkID: NETWORK_A, lishID: 'own', metadata: { category: films.id } })).category).toBe(films.id);
	});
});
