/**
 * Replay cost of the catalog (plan 4.8). Not part of the test suites; run by hand on the machine to
 * measure, from source (`bun tests/perf/catalog-replay.bench.ts`) or compiled for another one.
 * Target of the plan: 50 000 events with 100 revocations replayed in under 1 s, and an ordinary
 * batch (one gossip event) applied in under 200 ms.
 */
import { Database } from 'bun:sqlite';
import { catalogGenesisHash, type IVerifiedCatalogEvent } from '../../src/catalog/catalog-event.ts';
import { CatalogLogDag, updateCatalogState } from '../../src/catalog/catalog-state.ts';
import { CatalogStore } from '../../src/catalog/catalog-store.ts';
import { initCatalogTables } from '../../src/db/catalog.ts';
import { identity, NETWORK_A, putBody, signedEvent, type TestIdentity } from '../unit/catalog/helpers.ts';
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

// What a node does with stored events: the whole recompute (after a fresh download or on request),
// then single gossip events after it, each followed by the incremental update of the derived tables.
async function storedCatalog(events: number): Promise<void> {
	const db = new Database(':memory:');
	initCatalogTables(db);
	const key = { networkID: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A) };
	const store = new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
	let pending: IVerifiedCatalogEvent[] = [];
	const flush = async (): Promise<void> => {
		await store.admit(key, pending, { sourcePeer: 'bench', allowPending: false });
		pending = [];
	};
	// 100 publishers on their own branches, 10 of them revoked halfway through.
	const grants: IVerifiedCatalogEvent[] = [];
	for (const publisher of publishers) grants.push(await signedEvent(founder, { kind: 'grant', body: { subject: publisher.peerID, role: 'publisher' } }));
	pending.push(...grants);
	const tips = grants.map(grant => grant.hash);
	const firstPut: string[] = [];
	for (let i = 0; i < events - grants.length - 10; i++) {
		const p = i % publishers.length;
		if (i === Math.floor(events / 2)) for (let r = 0; r < 10; r++) pending.push(await signedEvent(founder, { kind: 'revoke', body: { target: grants[r]!.hash }, parents: [grants[r]!.hash] }));
		const put = await signedEvent(publishers[p]!, { kind: 'put', via: grants[p]!.hash, parents: [tips[p]!], body: putBody(`p${p}-${i}`) });
		tips[p] = put.hash;
		firstPut[p] ??= `p${p}-${i}`;
		pending.push(put);
		if (pending.length >= 1000) await flush();
	}
	await flush();
	let start = performance.now();
	db.transaction(() => updateCatalogState(db, key, founder.peerID, { full: true }))();
	console.log(`db full recompute: ${events} stored events, ${(performance.now() - start).toFixed(0)} ms`);
	const dag = new CatalogLogDag();
	const single = async (name: string, author: TestIdentity, fields: Parameters<typeof signedEvent>[1]): Promise<void> => {
		const event = await signedEvent(author, fields);
		start = performance.now();
		await store.admit(key, [event], { sourcePeer: 'bench', allowPending: false });
		const stored = performance.now();
		const update = db.transaction(() => updateCatalogState(db, key, founder.peerID, { dag }))();
		const end = performance.now();
		console.log(`  ${name}: store ${(stored - start).toFixed(1)} ms, ${update.mode} update ${(end - stored).toFixed(1)} ms`);
	};
	const p = publishers.length - 1;
	const via = grants[p]!.hash;
	await single('new item, cold DAG cache (first update after a restart)', publishers[p]!, { kind: 'put', via, parents: [tips[p]!], body: putBody('new-1') });
	await single('new item', publishers[p]!, { kind: 'put', via, parents: [tips[p]!], body: putBody('new-2') });
	await single('edit of the oldest own item', publishers[p]!, { kind: 'put', via, parents: [tips[p]!], body: putBody(firstPut[p]!, 'edited') });
	await single('grant', founder, { kind: 'grant', body: { subject: publishers[0]!.peerID, role: 'moderator' }, parents: [tips[p]!] });
	await single('item of a revoked publisher', publishers[0]!, { kind: 'put', via: grants[0]!.hash, parents: [tips[0]!], body: putBody('late') });
}

for (const events of [EVENTS, 2 * EVENTS]) await storedCatalog(events);
console.log(`bun ${Bun.version}, ${process.platform}/${process.arch}`);
