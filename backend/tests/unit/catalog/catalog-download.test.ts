import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { CodedError, ErrorCodes, type IStoredLISH, type LISHid } from '@shared';
import { initCatalogHandlers } from '../../../src/api/catalog.ts';
import { catalogGenesisHash, catalogManifestHash } from '../../../src/catalog/catalog-event.ts';
import { rebuildCatalogState } from '../../../src/catalog/catalog-state.ts';
import { CatalogStore } from '../../../src/catalog/catalog-store.ts';
import { initCatalogTables } from '../../../src/db/catalog.ts';
import { addLISH, assertLishIDFree, deleteLISH, getLISH, initLISHsTables } from '../../../src/db/lishs.ts';
import { identity, NETWORK_A, NETWORK_B, signedEvent } from './helpers.ts';

const founder = await identity(80);
const keyOf = (networkID: string) => ({ networkID, genesis: catalogGenesisHash(networkID) });
const manifest = (name: string): IStoredLISH => ({ id: 'item', name, created: '2026-11-02T10:00:00.000Z', chunkSize: 4, checksumAlgo: 'sha256', files: [{ path: 'a.bin', size: 4, checksums: ['aa'] }], directories: [] }) as IStoredLISH;
const ITEM = 'item' as LISHid;

type Peers = Record<string, IStoredLISH | Error | (() => IStoredLISH | Error)>;

/**
 * Catalog handlers over a real LISH database. Each network's library holds `item` pinned to the
 * manifest named in `pins`; the peers of every network answer from `peers`. Peers listed in
 * `holders` are not topic peers: only the network search finds them, in that order.
 */
async function setup(pins: Record<string, string>, peers: Peers, holders: string[] = []) {
	const db = new Database(':memory:');
	initCatalogTables(db);
	initLISHsTables(db);
	const store = new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
	for (const [networkID, name] of Object.entries(pins)) {
		const put = await signedEvent(founder, { catalog: networkID, kind: 'put', body: { lishID: 'item', manifest: { hash: catalogManifestHash(manifest(name)) }, name: 'Item', totalSize: 4, fileCount: 1 } });
		await store.admit(keyOf(networkID), [put], { sourcePeer: 'test', allowPending: false });
		rebuildCatalogState(db, keyOf(networkID), founder.peerID);
	}
	const imported: Array<{ name: string; scope: string }> = [];
	const handlers = initCatalogHandlers({
		db,
		service: { keyOf, locked: () => null } as never,
		getLISH: lishID => getLISH(db, lishID),
		localPeerID: () => 'self',
		assertLishIDFree: (lishID, hash, scope) => assertLishIDFree(db, lishID, hash, scope),
		topicPeers: () => Object.keys(peers).filter(peer => !holders.includes(peer)),
		findHolder: async (_networkID, _lishID, tryHolder) => {
			for (const holder of holders) {
				const done = await tryHolder(holder);
				if (done !== null) return done;
			}
			return null;
		},
		fetchManifest: async peer => {
			const answer = typeof peers[peer] === 'function' ? (peers[peer] as () => IStoredLISH | Error)() : peers[peer]!;
			if (answer instanceof Error) throw answer;
			return answer;
		},
		importForDownload: async (lish, _publisher, scope) => {
			addLISH(db, { ...lish, directory: '/downloads/item' }, { scope, requireNew: true });
			imported.push({ name: lish.name!, scope });
			return { lishID: lish.id };
		},
	});
	return { db, handlers, imported, peers };
}

describe('download from the library', () => {
	it('skips peers offering another manifest under the ID and imports only the pinned one', async () => {
		const { handlers, imported } = await setup({ [NETWORK_A]: 'pinned' }, { liar: manifest('other content'), broken: new Error('unreachable'), honest: manifest('pinned') });
		expect(await handlers.download({ networkID: NETWORK_A, lishID: 'item' })).toEqual({ lishID: 'item', peerID: 'honest' });
		expect(imported).toEqual([{ name: 'pinned', scope: NETWORK_A }]);
		expect(await handlers.download({ networkID: NETWORK_A, lishID: 'item' })).toEqual({ lishID: 'item', alreadyHave: true });
	});

	it('accepts a second concurrent download only once', async () => {
		const { handlers, imported } = await setup({ [NETWORK_A]: 'pinned' }, { holder: manifest('pinned') });
		const download = () => handlers.download({ networkID: NETWORK_A, lishID: ITEM });
		expect(await Promise.all([download(), download()])).toEqual([
			{ lishID: ITEM, peerID: 'holder' },
			{ lishID: ITEM, alreadyHave: true },
		]);
		expect(imported).toHaveLength(1);
	});

	it.each(['connected', 'found by search'])('recognizes a concurrent import when the holder goes offline after one reply (%s)', async source => {
		let requests = 0;
		const holder = () => (++requests === 1 ? manifest('pinned') : new Error('offline'));
		const { handlers, imported } = await setup({ [NETWORK_A]: 'pinned' }, { holder }, source === 'connected' ? [] : ['holder']);
		const download = () => handlers.download({ networkID: NETWORK_A, lishID: ITEM });
		const [first, second] = await Promise.all([download(), download()]);
		expect(first.peerID).toBe('holder');
		expect(second).toEqual({ lishID: ITEM, alreadyHave: true });
		expect(imported).toHaveLength(1);
	});

	it('does not pin a placeholder before its real manifest arrives', async () => {
		const { handlers, db } = await setup({}, {});
		addLISH(db, { ...manifest('placeholder'), files: [] });
		await expect(handlers.add({ networkID: NETWORK_A, lishID: ITEM })).rejects.toMatchObject({ code: ErrorCodes.LISH_INVALID_MANIFEST });
	});

	it('asks a connected holder again when it was busy at first and the search found nobody', async () => {
		// A holder that is still checking what it has just published refuses like a peer without the item.
		let asked = 0;
		const { handlers, imported } = await setup({ [NETWORK_A]: 'pinned' }, { busy: () => (asked++ === 0 ? new CodedError(ErrorCodes.PEER_LISH_NOT_SHARED, 'item') : manifest('pinned')) });
		expect(await handlers.download({ networkID: NETWORK_A, lishID: 'item' })).toEqual({ lishID: 'item', peerID: 'busy' });
		expect(asked).toBe(2);
		expect(imported).toEqual([{ name: 'pinned', scope: NETWORK_A }]);
	});

	it('skips a manifest that hashes like the pinned one but would be stored as other content', async () => {
		// A zero where a text belongs counts as "no description" in the hash and is stored as one.
		const flipped = { ...manifest('pinned'), description: 0 } as unknown as IStoredLISH;
		expect(catalogManifestHash(flipped)).toBe(catalogManifestHash(manifest('pinned')));
		const { db, handlers, imported } = await setup({ [NETWORK_A]: 'pinned' }, { liar: flipped, honest: manifest('pinned') });
		expect(await handlers.download({ networkID: NETWORK_A, lishID: 'item' })).toEqual({ lishID: 'item', peerID: 'honest' });
		expect(imported).toEqual([{ name: 'pinned', scope: NETWORK_A }]);
		expect(getLISH(db, ITEM)?.description).toBeUndefined();
	});

	it('imports nothing when the item is deleted while a peer answers', async () => {
		const peers: Peers = {};
		const { db, handlers, imported } = await setup({ [NETWORK_A]: 'pinned' }, peers);
		peers['slow'] = () => {
			db.run("UPDATE catalog_entries SET deleted = 1 WHERE lish_id = 'item'");
			return manifest('pinned');
		};
		await expect(handlers.download({ networkID: NETWORK_A, lishID: 'item' })).rejects.toMatchObject({ code: ErrorCodes.CATALOG_ITEM_NOT_FOUND });
		expect(imported).toEqual([]);
	});

	it('imports nothing when no peer offers the pinned manifest', async () => {
		const { handlers, imported } = await setup({ [NETWORK_A]: 'pinned' }, { liar: manifest('other content') });
		await expect(handlers.download({ networkID: NETWORK_A, lishID: 'item' })).rejects.toMatchObject({ code: ErrorCodes.LISH_ID_CONFLICT });
		expect(imported).toEqual([]);
	});

	it('finds a holder through the network search when no topic peer has the item', async () => {
		const notShared = Object.assign(new Error('not shared'), { code: ErrorCodes.PEER_LISH_NOT_SHARED });
		const { handlers, imported } = await setup({ [NETWORK_A]: 'pinned' }, { bootstrap: notShared, liar: manifest('other content'), remote: manifest('pinned') }, ['liar', 'remote']);
		expect(await handlers.download({ networkID: NETWORK_A, lishID: 'item' })).toEqual({ lishID: 'item', peerID: 'remote' });
		expect(imported).toEqual([{ name: 'pinned', scope: NETWORK_A }]);
	});

	it('asks a holder found by the search again while it does not yet see this node as a member', async () => {
		let asked = 0;
		const notShared = Object.assign(new Error('not shared'), { code: ErrorCodes.PEER_LISH_NOT_SHARED });
		const { handlers } = await setup({ [NETWORK_A]: 'pinned' }, { remote: () => (++asked < 2 ? notShared : manifest('pinned')) }, ['remote']);
		expect(await handlers.download({ networkID: NETWORK_A, lishID: 'item' })).toEqual({ lishID: 'item', peerID: 'remote' });
		expect(asked).toBe(2);
	});

	it('reports the last refusal when the network search finds no holder of the pinned manifest', async () => {
		const notShared = Object.assign(new Error('not shared'), { code: ErrorCodes.PEER_LISH_NOT_SHARED });
		const { handlers, imported } = await setup({ [NETWORK_A]: 'pinned' }, { bootstrap: notShared, liar: manifest('other content') }, ['liar']);
		await expect(handlers.download({ networkID: NETWORK_A, lishID: 'item' })).rejects.toMatchObject({ code: ErrorCodes.LISH_ID_CONFLICT });
		expect(imported).toEqual([]);
	});

	it('refuses other content this network took under the ID, also after it was deleted', async () => {
		const { db, handlers, imported } = await setup({ [NETWORK_A]: 'pinned' }, { honest: manifest('pinned') });
		addLISH(db, { ...manifest('older content'), directory: '/x' }, { scope: NETWORK_A });
		deleteLISH(db, ITEM);
		await expect(handlers.download({ networkID: NETWORK_A, lishID: 'item' })).rejects.toMatchObject({ code: ErrorCodes.LISH_ID_CONFLICT });
		expect(imported).toEqual([]);
	});

	it('is not refused by what a plain import once stored under the ID', async () => {
		const { db, handlers, imported } = await setup({ [NETWORK_A]: 'pinned' }, { honest: manifest('pinned') });
		addLISH(db, { ...manifest('older content'), directory: '/x' });
		deleteLISH(db, ITEM);
		expect(await handlers.download({ networkID: NETWORK_A, lishID: 'item' })).toEqual({ lishID: 'item', peerID: 'honest' });
		expect(imported).toEqual([{ name: 'pinned', scope: NETWORK_A }]);
	});

	it('another network poisoning the ID blocks the genuine item only while its fake copy is stored', async () => {
		const peers: Peers = { evil: manifest('fake') };
		const { db, handlers, imported } = await setup({ [NETWORK_A]: 'fake', [NETWORK_B]: 'genuine' }, peers);
		expect(await handlers.download({ networkID: NETWORK_A, lishID: 'item' })).toEqual({ lishID: 'item', peerID: 'evil' });

		delete peers['evil'];
		peers['honest'] = manifest('genuine');
		await expect(handlers.download({ networkID: NETWORK_B, lishID: 'item' })).rejects.toMatchObject({ code: ErrorCodes.LISH_ID_STORED_CONFLICT });

		deleteLISH(db, ITEM);
		expect(await handlers.download({ networkID: NETWORK_B, lishID: 'item' })).toEqual({ lishID: 'item', peerID: 'honest' });
		expect(imported).toEqual([
			{ name: 'fake', scope: NETWORK_A },
			{ name: 'genuine', scope: NETWORK_B },
		]);
		expect(getLISH(db, ITEM)?.name).toBe('genuine');
	});
});
