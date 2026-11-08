import { CATALOG_VIA_GENESIS, type CatalogEventKind, type CatalogGrantableRole, type ICatalogEvent } from '@shared';
import { catalogEventHash, catalogGenesisHash } from '../../../src/catalog/catalog-event.ts';
import { replayCatalog, type ReplayInput, type ReplayResult } from '../../../src/catalog/catalog-replay.ts';
import { type CatalogPolicy } from '../../../src/catalog/catalog-rules.ts';
import { NETWORK_A, type TestIdentity } from './helpers.ts';

/**
 * Builds an event DAG for replay tests without signatures (replay never looks at them). Each
 * method returns the new event's hash; `after` names its parents, `via` the grant it acts through.
 */
export class DagBuilder {
	readonly events: ICatalogEvent[] = [];
	private counter = 0;

	readonly owner: TestIdentity;

	constructor(owner: TestIdentity) {
		this.owner = owner;
	}

	add(author: TestIdentity, kind: CatalogEventKind, body: unknown, options: { via?: string; after?: string[] } = {}): string {
		const event = {
			v: 1,
			catalog: NETWORK_A,
			genesis: catalogGenesisHash(NETWORK_A),
			author: author.peerID,
			kind,
			via: options.via ?? CATALOG_VIA_GENESIS,
			parents: [...new Set(options.after ?? [])].sort(),
			body,
			// Unique per event so two otherwise identical events get different hashes.
			created: `2026-11-02T10:00:${String(this.counter++ % 60).padStart(2, '0')}.${String(this.counter).padStart(3, '0')}Z`,
		} as ICatalogEvent;
		this.events.push(event);
		return catalogEventHash(event);
	}

	grant(by: TestIdentity, subject: TestIdentity, role: CatalogGrantableRole, options: { via?: string; after?: string[] } = {}): string {
		return this.add(by, 'grant', { subject: subject.peerID, role }, options);
	}

	revoke(by: TestIdentity, target: string, options: { via?: string; after?: string[] } = {}): string {
		return this.add(by, 'revoke', { target }, { after: [target, ...(options.after ?? [])], ...(options.via ? { via: options.via } : {}) });
	}

	put(by: TestIdentity, lishID: string, options: { via?: string; after?: string[]; name?: string; manifest?: string; category?: string } = {}): string {
		return this.add(by, 'put', { lishID, manifest: { hash: 'sha256:' + (options.manifest ?? '1').repeat(64) }, name: options.name ?? lishID, totalSize: 1, fileCount: 1, ...(options.category ? { category: options.category } : {}) }, options);
	}

	/** Create or rename custom category `id` (with `name`), or delete it (`name` null). */
	category(by: TestIdentity, id: string, name: string | null, options: { via?: string; after?: string[] } = {}): string {
		return this.add(by, 'category', name === null ? { id, deleted: true } : { id, name }, options);
	}

	delete(by: TestIdentity, lishID: string, options: { via?: string; after?: string[] } = {}): string {
		return this.add(by, 'delete', { lishID }, options);
	}

	/** Replay in creation order (always topological). */
	replay(policy?: CatalogPolicy): ReplayResult {
		return replayCatalog(this.inputs(this.events), this.owner.peerID, policy);
	}

	/** Replay in a random topological order chosen by `seed`. */
	replayShuffled(seed: number, policy?: CatalogPolicy): ReplayResult {
		const random = mulberry32(seed);
		const byHash = new Map(this.events.map(event => [catalogEventHash(event), event]));
		const placed = new Set<string>();
		const order: ICatalogEvent[] = [];
		const remaining = [...byHash.keys()];
		while (remaining.length > 0) {
			const ready = remaining.filter(hash => byHash.get(hash)!.parents.every(parent => placed.has(parent) || !byHash.has(parent)));
			const pick = ready[Math.floor(random() * ready.length)]!;
			remaining.splice(remaining.indexOf(pick), 1);
			placed.add(pick);
			order.push(byHash.get(pick)!);
		}
		return replayCatalog(this.inputs(order), this.owner.peerID, policy);
	}

	private inputs(order: readonly ICatalogEvent[]): ReplayInput[] {
		return order.map((event, i) => ({ hash: catalogEventHash(event), seq: i + 1, event }));
	}
}

/** Comparable summary of a replay: roles and live items, without diagnostics. */
export function summary(result: ReplayResult): { roles: string[]; items: Record<string, string> } {
	const roles = result.roles.map(role => `${role.subject.slice(-6)}:${role.role}`).sort();
	const items: Record<string, string> = {};
	for (const [id, item] of [...result.items].sort(([a], [b]) => (a < b ? -1 : 1))) items[id] = item.deleted ? 'deleted' : `${item.live!.body.name}@${item.live!.owner.slice(-6)}`;
	return { roles, items };
}

/** Small seeded PRNG, so randomized tests replay the same cases. */
export function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
