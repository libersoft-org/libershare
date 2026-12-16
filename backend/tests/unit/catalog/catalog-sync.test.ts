import { beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { catalogGenesisHash, type IVerifiedCatalogEvent } from '../../../src/catalog/catalog-event.ts';
import { answerCatalogRequest, type CatalogLogResponse } from '../../../src/catalog/catalog-protocol.ts';
import { CatalogStore } from '../../../src/catalog/catalog-store.ts';
import { syncCatalogFromPeer, type CatalogPeerClient } from '../../../src/catalog/catalog-sync.ts';
import { catalogLogStats, getCatalogCursor, initCatalogTables, type CatalogKey } from '../../../src/db/catalog.ts';
import { identity, NETWORK_A, putBody, signedEvent } from './helpers.ts';

const founder = await identity(60);
const KEY: CatalogKey = { networkID: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A) };
const LOCAL = { sourcePeer: 'local', allowPending: false };
const signal = new AbortController().signal;

function node(): { db: Database; store: CatalogStore } {
	const db = new Database(':memory:');
	initCatalogTables(db);
	return { db, store: new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 }) };
}

/** A client that answers from another node's database, optionally rewriting log pages. */
function clientOf(db: Database, peer = 'peer-a', rewrite?: (page: CatalogLogResponse) => CatalogLogResponse): CatalogPeerClient & { logCalls: number; transferred: number } {
	const deps = { db, hasCatalog: () => true };
	const client = {
		peer,
		logCalls: 0,
		transferred: 0,
		async heads(key: CatalogKey) {
			return answerCatalogRequest(deps, { type: 'heads', catalog: key.networkID, genesis: key.genesis }) as any;
		},
		async log(key: CatalogKey, afterSeq: number, afterHash: string | undefined) {
			client.logCalls++;
			const page = answerCatalogRequest(deps, { type: 'log', catalog: key.networkID, genesis: key.genesis, afterSeq, ...(afterHash ? { afterHash } : {}) }) as CatalogLogResponse;
			if ('events' in page) client.transferred += page.events.length;
			return rewrite ? rewrite(page) : page;
		},
		async events() {
			return { events: [] };
		},
	};
	return client;
}

/** A linear chain of `count` founder puts. */
async function chain(count: number, prefix = 'item'): Promise<IVerifiedCatalogEvent[]> {
	const events: IVerifiedCatalogEvent[] = [];
	for (let i = 0; i < count; i++) events.push(await signedEvent(founder, { kind: 'put', parents: events.length ? [events[events.length - 1]!.hash] : [], body: putBody(`${prefix}-${i}`) }));
	return events;
}

let a: ReturnType<typeof node>;
let b: ReturnType<typeof node>;
beforeEach(() => {
	a = node();
	b = node();
});

describe('catalog log sync', () => {
	it('pulls a long log over several sessions without repeating work', async () => {
		await a.store.admit(KEY, await chain(600), LOCAL);
		const client = clientOf(a.db);
		const budget = { maxPages: 1, maxBytes: 1 << 30, deadlineMs: 60_000 };
		let result;
		let sessions = 0;
		do {
			result = await syncCatalogFromPeer(b, KEY, client, signal, budget);
			sessions++;
		} while (result.end === 'budget');
		expect(result.end).toBe('complete');
		expect(sessions).toBeGreaterThan(1);
		expect(client.transferred).toBe(600);
		expect(catalogLogStats(b.db, KEY).events).toBe(600);
	});

	it('starts over when the peer no longer holds the prefix the cursor proves', async () => {
		const first = await chain(100);
		await a.store.admit(KEY, first, LOCAL);
		expect((await syncCatalogFromPeer(b, KEY, clientOf(a.db), signal)).end).toBe('complete');
		// The peer loses its last 40 commits and stores other events at those positions.
		a.db.run('DELETE FROM catalog_events WHERE network_id = ? AND seq > 60', [NETWORK_A]);
		const other = await chain(5, 'other');
		await a.store.admit(KEY, other, LOCAL);
		const again = await syncCatalogFromPeer(b, KEY, clientOf(a.db), signal);
		expect(again.end).toBe('complete');
		expect(catalogLogStats(b.db, KEY).events).toBe(105);
	});

	it('ignores a page from a previous connection if the network was left and rejoined before storage', async () => {
		await a.store.admit(KEY, await chain(3), LOCAL);
		const controller = new AbortController();
		const stale = new CatalogStore({
			db: b.db,
			networkOwner: () => founder.peerID,
			freeDiskBytes: async () => {
				controller.abort();
				return 1e12;
			},
		});
		expect((await syncCatalogFromPeer({ db: b.db, store: stale }, KEY, clientOf(a.db), controller.signal)).end).toBe('stopped');
		expect(getCatalogCursor(b.db, KEY, 'peer-a')).toBeNull();
		expect(catalogLogStats(b.db, KEY).events).toBe(0);
		expect((await syncCatalogFromPeer(b, KEY, clientOf(a.db), signal)).end).toBe('complete');
		expect(catalogLogStats(b.db, KEY).events).toBe(3);
	});

	it('ends the session on a child sent before its parent and keeps the cursor', async () => {
		await a.store.admit(KEY, await chain(10), LOCAL);
		const swapped = clientOf(a.db, 'peer-a', page => ('events' in page ? { ...page, events: [page.events[1]!, ...page.events.slice(2)].map(([, blob], i) => [i + 1, blob] as [number, Uint8Array]) } : page));
		expect((await syncCatalogFromPeer(b, KEY, swapped, signal)).end).toBe('blocked');
		expect(getCatalogCursor(b.db, KEY, 'peer-a')).toBeNull();
		expect(catalogLogStats(b.db, KEY).events).toBe(0);
	});

	it('backs off from a peer that keeps answering with mismatches', async () => {
		await a.store.admit(KEY, await chain(3), LOCAL);
		const liar = clientOf(a.db, 'liar', () => ({ mismatch: true }));
		expect((await syncCatalogFromPeer(b, KEY, liar, signal)).end).toBe('backoff');
		expect((await syncCatalogFromPeer(b, KEY, liar, signal)).end).toBe('backoff');
		expect(liar.logCalls).toBe(2);
	});
});
