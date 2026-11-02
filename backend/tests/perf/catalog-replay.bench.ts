/**
 * Replay cost of the catalog (plan 4.8). Not part of the test suites; run by hand on the machine to
 * measure, from source (`bun tests/perf/catalog-replay.bench.ts`) or compiled for another one.
 * Target of the plan: 50 000 events with 100 revocations replayed in under 1 s.
 */
import { Database } from 'bun:sqlite';
import { catalogGenesisHash, type IVerifiedCatalogEvent } from '../../src/catalog/catalog-event.ts';
import { rebuildCatalogState } from '../../src/catalog/catalog-state.ts';
import { CatalogStore } from '../../src/catalog/catalog-store.ts';
import { initCatalogTables } from '../../src/db/catalog.ts';
import { identity, NETWORK_A, putBody, signedEvent } from '../unit/catalog/helpers.ts';
import { replayCatalog, type ReplayInput } from '../../src/catalog/catalog-replay.ts';
import { DagBuilder } from '../unit/catalog/replay-builder.ts';

const EVENTS = Number(process.argv[2] ?? 50_000);
const founder = await identity(1);
const publishers = await Promise.all(Array.from({ length: 100 }, (_, i) => identity(100 + i)));

function measure(name: string, builder: DagBuilder): void {
	// Hashes are stored with the events, so preparing the inputs is not part of a replay.
	const inputs = (builder as unknown as { inputs(order: readonly unknown[]): ReplayInput[] }).inputs(builder.events);
	const before = process.memoryUsage().heapUsed;
	const start = performance.now();
	const result = replayCatalog(inputs, founder.peerID);
	const ms = performance.now() - start;
	const heapMB = (process.memoryUsage().heapUsed - before) / 1048576;
	console.log(`${name}: ${builder.events.length} events, replay ${ms.toFixed(0)} ms, heap +${heapMB.toFixed(0)} MB, items ${result.items.size}, valid ${result.valid.size}`);
}

// A chain: every event follows the previous one.
{
	const builder = new DagBuilder(founder);
	let last: string | undefined;
	for (let i = 0; i < EVENTS; i++) last = builder.put(founder, `item-${i}`, last ? { after: [last] } : {});
	measure('chain', builder);
}

// A wide DAG: 100 publishers write concurrently, each on its own branch from its grant.
{
	const builder = new DagBuilder(founder);
	const grants = publishers.map(p => builder.grant(founder, p, 'publisher'));
	const tips = [...grants];
	for (let i = 0; i < EVENTS - grants.length; i++) {
		const p = i % publishers.length;
		tips[p] = builder.put(publishers[p]!, `p${p}-${i}`, { via: grants[p]!, after: [tips[p]!] });
	}
	measure('wide', builder);
}

// The plan's case: 100 publishers are revoked after their writes, which stay valid.
{
	const builder = new DagBuilder(founder);
	const grants = publishers.map(p => builder.grant(founder, p, 'publisher'));
	const tips = [...grants];
	for (let i = 0; i < EVENTS - 2 * grants.length; i++) {
		const p = i % publishers.length;
		tips[p] = builder.put(publishers[p]!, `p${p}-${i}`, { via: grants[p]!, after: [tips[p]!] });
	}
	for (let p = 0; p < grants.length; p++) builder.revoke(founder, grants[p]!, { after: [tips[p]!] });
	measure('revocations', builder);
}
// One publisher edits one item over and over (review of 2 Nov 2026: was quadratic).
{
	const builder = new DagBuilder(founder);
	const grant = builder.grant(founder, publishers[0]!, 'publisher');
	let last = builder.put(publishers[0]!, 'item', { via: grant, after: [grant] });
	for (let i = 0; i < 16_000; i++) last = builder.put(publishers[0]!, 'item', { via: grant, after: [last], name: `edit-${i}` });
	measure('edits of one item', builder);
}

// A holder gives up its role thousands of times at once over a long history.
{
	const builder = new DagBuilder(founder);
	const grant = builder.grant(founder, publishers[0]!, 'publisher');
	let head = builder.put(publishers[0]!, 'x0', { via: grant, after: [grant] });
	for (let i = 1; i < 20_000; i++) head = builder.put(publishers[0]!, `x${i}`, { via: grant, after: [head] });
	for (let i = 0; i < 4000; i++) builder.revoke(publishers[0]!, grant, { via: grant, after: [head] });
	measure('renounce flood', builder);
}

// What a node does after each stored batch: replay from SQLite and rewrite the derived tables.
{
	const db = new Database(':memory:');
	initCatalogTables(db);
	const key = { networkID: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A) };
	const store = new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
	let parent: string | undefined;
	let batch: IVerifiedCatalogEvent[] = [];
	for (let i = 0; i < EVENTS; i++) {
		const event = await signedEvent(founder, { kind: 'put', body: putBody(`item-${i}`), ...(parent ? { parents: [parent] } : {}) });
		parent = event.hash;
		batch.push(event);
		if (batch.length === 1000 || i === EVENTS - 1) {
			await store.admit(key, batch, { sourcePeer: 'bench', allowPending: false });
			batch = [];
		}
	}
	const start = performance.now();
	db.transaction(() => rebuildCatalogState(db, key, founder.peerID))();
	console.log(`db rebuild: ${EVENTS} stored events, ${(performance.now() - start).toFixed(0)} ms`);
}
console.log(`bun ${Bun.version}, ${process.platform}/${process.arch}`);
