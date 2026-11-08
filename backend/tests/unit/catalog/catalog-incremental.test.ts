import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { CATALOG_VIA_GENESIS, type CatalogEventKind, type CatalogGrantableRole, type ICatalogEvent } from '@shared';
import { catalogEventHash, catalogGenesisHash } from '../../../src/catalog/catalog-event.ts';
import { replayCatalog } from '../../../src/catalog/catalog-replay.ts';
import { CATALOG_POLICY, type CatalogPolicy } from '../../../src/catalog/catalog-rules.ts';
import { catalogTrialValid, CatalogLogDag, rebuildCatalogState, updateCatalogState, type CatalogUpdate } from '../../../src/catalog/catalog-state.ts';
import { appendCatalogEvent, initCatalogTables, listCatalogCategories, listCatalogEntries, listCatalogRoles, setCatalogDerivedMark, type CatalogKey } from '../../../src/db/catalog.ts';
import { encode } from '../../../src/protocol/codec.ts';
import { identity, NETWORK_A, type TestIdentity } from './helpers.ts';
import { mulberry32 } from './replay-builder.ts';

const KEY: CatalogKey = { networkID: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A) };
const founder = await identity(70);
const others = await Promise.all([71, 72, 73, 74, 75, 76].map(seed => identity(seed)));
const everyone = [founder, ...others];
const ITEMS = ['i0', 'i1', 'i2', 'i3', 'i4', 'i5'];
const CATEGORIES = ['c0', 'c1', 'c2'];

interface Generated {
	readonly hash: string;
	readonly event: ICatalogEvent;
}

/**
 * A random log as a node would store it: parents always stored first, `via` (and a revocation's
 * target) always among them, everything else random: concurrent branches, edits from stale views,
 * deletes, re-adds with another manifest, grants and revocations by roles that may or may not hold,
 * custom categories created, renamed and deleted concurrently, and puts filed under them.
 */
function randomLog(seed: number, length: number): Generated[] {
	const random = mulberry32(seed);
	const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
	const log: Generated[] = [];
	const grants: Array<{ hash: string; subject: string }> = [];
	let clock = 0;
	for (let i = 0; i < length; i++) {
		const author = random() < 0.3 ? founder : pick(others);
		const own = grants.filter(grant => grant.subject === author.peerID);
		const via = author === founder && (own.length === 0 || random() < 0.7) ? CATALOG_VIA_GENESIS : own.length > 0 ? pick(own).hash : undefined;
		const roll = random();
		let kind: CatalogEventKind;
		let body: unknown;
		const required: string[] = via && via !== CATALOG_VIA_GENESIS ? [via] : [];
		if (via === undefined || roll < 0.18) {
			// Somebody without a usable grant gets one, or another role is handed out.
			const granter = grants.length > 0 && random() < 0.3 ? pick(grants) : undefined;
			const role: CatalogGrantableRole = pick(['administrator', 'moderator', 'publisher', 'publisher']);
			const subject: TestIdentity = via === undefined ? author : pick(others);
			kind = 'grant';
			body = { subject: subject.peerID, role };
			if (granter) {
				const by = everyone.find(identity => identity.peerID === granter.subject)!;
				const event = make(by, kind, body, granter.hash, [granter.hash, ...randomParents()]);
				grants.push({ hash: event.hash, subject: subject.peerID });
				continue;
			}
			const event = make(founder, kind, body, CATALOG_VIA_GENESIS, randomParents());
			grants.push({ hash: event.hash, subject: subject.peerID });
			continue;
		}
		if (roll < 0.25 && grants.length > 0) {
			// A revocation by whoever holds something, or a renounce of one's own grant.
			const target = random() < 0.3 && via !== CATALOG_VIA_GENESIS ? via : pick(grants).hash;
			kind = 'revoke';
			body = { target };
			required.push(target);
		} else if (roll < 0.28) {
			kind = 'category';
			body = random() < 0.3 ? { id: pick(CATEGORIES), deleted: true } : { id: pick(CATEGORIES), name: `cat-${clock}` };
		} else if (roll < 0.45) {
			kind = 'delete';
			body = { lishID: pick(ITEMS) };
		} else {
			kind = 'put';
			const lishID = pick(ITEMS);
			const put: Record<string, unknown> = { lishID, manifest: { hash: 'sha256:' + (random() < 0.85 ? '1' : '2').repeat(64) }, name: `${lishID}-${clock}`, totalSize: 1 + Math.floor(random() * 9), fileCount: 1 };
			if (random() < 0.4) put['description'] = `text ${clock}`;
			if (random() < 0.4) put['tags'] = [pick(['a', 'b', 'c']), 'tag'];
			if (random() < 0.5) put['category'] = pick(CATEGORIES);
			if (random() < 0.3) put['images'] = [{ hash: 'sha256:' + pick(['3', '4']).repeat(64), mime: 'image/png', size: 10, width: 1, height: 1 }];
			body = put;
		}
		make(author, kind, body, via, [...required, ...randomParents()]);
	}
	return log;

	function randomParents(): string[] {
		if (log.length === 0) return [];
		const count = 1 + Math.floor(random() * 3);
		// Mostly recent events, sometimes an old one: long chains with stale side branches.
		return Array.from({ length: count }, () => log[random() < 0.75 ? Math.max(0, log.length - 1 - Math.floor(random() * 4)) : Math.floor(random() * log.length)]!.hash);
	}

	function make(author: TestIdentity, kind: CatalogEventKind, body: unknown, via: string, parents: string[]): Generated {
		const event = { v: 1, catalog: NETWORK_A, genesis: KEY.genesis, author: author.peerID, kind, via, parents: [...new Set(parents)].sort(), body, created: `2026-11-08T10:00:00.${String(clock++).padStart(3, '0')}Z` } as ICatalogEvent;
		const generated = { hash: catalogEventHash(event), event };
		log.push(generated);
		return generated;
	}
}

function openDatabase(): Database {
	const db = new Database(':memory:');
	initCatalogTables(db);
	return db;
}

/** Store events without signatures; the replay never reads them. */
function store(db: Database, events: readonly Generated[]): void {
	db.transaction(() => {
		for (const { hash, event } of events) appendCatalogEvent(db, KEY, { hash, author: event.author, kind: event.kind, via: event.via, parents: event.parents, blob: encode({ event, sig: '' }) }, 0);
	})();
}

/** Every derived row a user or a peer can see. */
function derived(db: Database): unknown {
	return {
		entries: listCatalogEntries(db, KEY, true),
		roles: listCatalogRoles(db, KEY),
		categories: listCatalogCategories(db, KEY),
		text: db.query('SELECT lish_id, name, description, tags FROM catalog_entries_fts WHERE network_id = ? ORDER BY lish_id').all(KEY.networkID),
		images: db.query('SELECT hash, lish_id, mime, size FROM catalog_entry_images WHERE network_id = ? ORDER BY hash, lish_id').all(KEY.networkID),
	};
}

const POLICIES: Array<[string, CatalogPolicy]> = [
	['default policy', CATALOG_POLICY],
	['restore and strongest policy', { ...CATALOG_POLICY, readdAfterDelete: 'restore', concurrentFirstPuts: 'strongest', moderatorMayAdd: false }],
];

describe('incremental catalog update', () => {
	for (const [name, policy] of POLICIES) {
		it(`equals a full replay after every random batch (${name})`, () => {
			const modes = { none: 0, incremental: 0, full: 0 };
			for (let seed = 1; seed <= 40; seed++) {
				const random = mulberry32(seed * 7919);
				const log = randomLog(seed, 60 + Math.floor(random() * 60));
				const incremental = openDatabase();
				const dag = new CatalogLogDag();
				for (let next = 0; next < log.length;) {
					const batch = log.slice(next, next + 1 + Math.floor(random() * 4));
					next += batch.length;
					store(incremental, batch);
					// Sometimes two batches are applied by one update, as after a crash between them.
					if (random() < 0.15 && next < log.length) continue;
					const update: CatalogUpdate = incremental.transaction(() => updateCatalogState(incremental, KEY, founder.peerID, { dag }, policy))();
					modes[update.mode]++;
					const full = openDatabase();
					store(full, log.slice(0, next));
					rebuildCatalogState(full, KEY, founder.peerID, policy);
					expect({ seed, next, state: derived(incremental) }).toEqual({ seed, next, state: derived(full) });
				}
			}
			// The property means something only if most updates really were incremental.
			expect(modes.incremental).toBeGreaterThan(modes.full * 2);
			// 40 seeds with a full replay after every batch take ~5 s under a loaded full-suite run.
		}, 60_000);
	}

	it('judges a trial event exactly like a full replay', () => {
		for (let seed = 100; seed < 130; seed++) {
			const log = randomLog(seed, 90);
			const db = openDatabase();
			store(db, log.slice(0, 80));
			// With the item index up to date, and without it (read straight from the log).
			if (seed % 2 === 0) rebuildCatalogState(db, KEY, founder.peerID);
			const dag = new CatalogLogDag();
			const stored = log.slice(0, 80).map((entry, i) => ({ hash: entry.hash, seq: i + 1, event: entry.event }));
			// Each of the next events as a candidate on top of the first 80.
			for (const candidate of log.slice(80)) {
				const parents = candidate.event.parents.filter(parent => stored.some(entry => entry.hash === parent));
				const trial = { ...candidate.event, parents } as ICatalogEvent;
				const hash = catalogEventHash(trial);
				const expected = replayCatalog([...stored, { hash, seq: stored.length + 1, event: trial }], founder.peerID).valid.has(hash);
				expect({ seed, hash, valid: catalogTrialValid(db, KEY, founder.peerID, dag, { hash, event: trial }) }).toEqual({ seed, hash, valid: expected });
			}
		}
	});

	it('replays whole when asked, on a revocation and when the derived tables do not follow the log', () => {
		const db = openDatabase();
		const log = randomLog(5, 40);
		const firstRevoke = log.findIndex(entry => entry.event.kind === 'revoke');
		expect(firstRevoke).toBeGreaterThan(1);
		const update = (full = false): CatalogUpdate => updateCatalogState(db, KEY, founder.peerID, { full });
		store(db, log.slice(0, 1));
		expect(update()).toMatchObject({ mode: 'full', reason: 'unapplied' });
		expect(update()).toMatchObject({ mode: 'none' });
		store(db, log.slice(1, firstRevoke));
		expect(update()).toMatchObject({ mode: 'incremental' });
		store(db, log.slice(firstRevoke, firstRevoke + 1));
		expect(update()).toMatchObject({ mode: 'full', reason: 'revocation' });
		expect(update(true)).toMatchObject({ mode: 'full', reason: 'requested', entries: false, roles: false });
		// A mark that names another prefix than the stored one (a replaced log) is not trusted.
		setCatalogDerivedMark(db, KEY, 1, 'not the chain');
		expect(update()).toMatchObject({ mode: 'full', reason: 'unapplied' });
	});

	it('rereads its cached DAG when the log under it was replaced', () => {
		const db = openDatabase();
		const dag = new CatalogLogDag();
		const log = randomLog(9, 30);
		store(db, log.slice(0, 20));
		dag.sync(db, KEY);
		db.run('DELETE FROM catalog_events');
		db.run('DELETE FROM catalog_edges');
		const other = randomLog(10, 25);
		store(db, other);
		dag.sync(db, KEY);
		const fresh = new CatalogLogDag();
		fresh.sync(db, KEY);
		expect(dag.size).toBe(25);
		expect([...dag.offsets.subarray(0, 26)]).toEqual([...fresh.offsets.subarray(0, 26)]);
		expect([...dag.links.subarray(0, dag.offsets[25]!)]).toEqual([...fresh.links.subarray(0, fresh.offsets[25]!)]);
	});
});
