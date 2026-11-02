import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ErrorCodes, type IStoredLISH } from '@shared';
import { initCatalogHandlers } from '../../../src/api/catalog.ts';
import { catalogGenesisHash, catalogManifestHash } from '../../../src/catalog/catalog-event.ts';
import { rebuildCatalogState } from '../../../src/catalog/catalog-state.ts';
import { CatalogStore } from '../../../src/catalog/catalog-store.ts';
import { initCatalogTables } from '../../../src/db/catalog.ts';
import { identity, NETWORK_A, signedEvent } from './helpers.ts';

const founder = await identity(80);
const KEY = { networkID: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A) };
const manifest = (name: string): IStoredLISH => ({ id: 'item', name, created: '2026-11-02T10:00:00.000Z', chunkSize: 4, checksumAlgo: 'sha256', files: [{ path: 'a.bin', size: 4, checksums: ['aa'] }], directories: [], links: [] }) as IStoredLISH;

async function setup(peers: Record<string, IStoredLISH | Error>, known: string | null = null) {
	const db = new Database(':memory:');
	initCatalogTables(db);
	const store = new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
	const pinned = manifest('pinned');
	const put = await signedEvent(founder, { kind: 'put', body: { lishID: 'item', manifest: { hash: catalogManifestHash(pinned) }, name: 'Item', totalSize: 4, fileCount: 1 } });
	await store.admit(KEY, [put], { sourcePeer: 'test', allowPending: false });
	rebuildCatalogState(db, KEY, founder.peerID);
	const imported: string[] = [];
	const handlers = initCatalogHandlers({
		db,
		service: { keyOf: () => KEY } as never,
		getLISH: () => null,
		localPeerID: () => 'self',
		knownManifestHash: () => known,
		topicPeers: () => Object.keys(peers),
		fetchManifest: async peer => {
			const answer = peers[peer]!;
			if (answer instanceof Error) throw answer;
			return answer;
		},
		importForDownload: async lish => {
			imported.push(lish.name!);
			return { lishID: lish.id };
		},
	});
	return { handlers, imported, pinned };
}

describe('download from the library', () => {
	it('skips peers offering another manifest under the ID and imports only the pinned one', async () => {
		const { handlers, imported } = await setup({ liar: manifest('other content'), broken: new Error('unreachable'), honest: manifest('pinned') });
		expect(await handlers.download({ networkID: NETWORK_A, lishID: 'item' })).toEqual({ lishID: 'item', peerID: 'honest' });
		expect(imported).toEqual(['pinned']);
	});

	it('imports nothing when no peer offers the pinned manifest', async () => {
		const { handlers, imported } = await setup({ liar: manifest('other content') });
		await expect(handlers.download({ networkID: NETWORK_A, lishID: 'item' })).rejects.toMatchObject({ code: ErrorCodes.LISH_ID_CONFLICT });
		expect(imported).toEqual([]);
	});

	it('refuses when this node already knows the ID with other content', async () => {
		const { handlers, imported } = await setup({ honest: manifest('pinned') }, catalogManifestHash(manifest('older local content')));
		await expect(handlers.download({ networkID: NETWORK_A, lishID: 'item' })).rejects.toMatchObject({ code: ErrorCodes.LISH_ID_CONFLICT });
		expect(imported).toEqual([]);
	});
});
