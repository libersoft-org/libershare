import { peerIdFromString } from '@libp2p/peer-id';
import { CATALOG_VIA_GENESIS, type CatalogGrantableRole, type CatalogRole, type ICatalogEvent, type ICatalogPutBody } from '@shared';
import { CATALOG_POLICY, CATALOG_ROLE_RANK, catalogRoleMay, mayGrant, mayRevoke, type CatalogAction, type CatalogPolicy } from './catalog-rules.ts';

/** One stored event as the replay sees it; `seq` is the local storage order (parents first). */
export interface ReplayInput {
	readonly hash: string;
	readonly seq: number;
	readonly event: ICatalogEvent;
}

/** A role somebody holds after the whole log, and the grant it comes from. */
export interface ReplayRole {
	readonly subject: string;
	readonly role: CatalogRole;
	/** Hash of the grant, or `genesis` for the founder. */
	readonly grant: string;
}

/** State of one item after the whole log. */
export interface ReplayItem {
	readonly lishID: string;
	/** Manifest hash bound to this ID for good, also after a deletion. */
	readonly manifestHash: string;
	readonly deleted: boolean;
	/** Present while the item is not deleted. */
	readonly live?: {
		/** The winning `put`, whose body is the item's whole public state. */
		readonly event: string;
		readonly body: ICatalogPutBody;
		/** Who last changed it (author of the winning `put`). */
		readonly editor: string;
		/** Who added the item: it belongs to them, whoever edits it later. */
		readonly owner: string;
		/** Role the adding `put` acted under; founder and administrator additions are protected. */
		readonly addedAs: CatalogRole;
		readonly protected: boolean;
	};
}

/** Everything derived from one catalog's log. */
export interface ReplayResult {
	readonly roles: readonly ReplayRole[];
	readonly items: ReadonlyMap<string, ReplayItem>;
	/** Live custom categories: ID to name. */
	readonly categories: ReadonlyMap<string, string>;
	/** Hashes of every valid event, for diagnostics and tests. */
	readonly valid: ReadonlySet<string>;
}

/**
 * Parent links of a whole log by storage position (position `i` holds the event with `seq` i + 1),
 * in compressed rows: the parents of `i` are `links[offsets[i]]` up to `links[offsets[i + 1] - 1]`.
 * With it, a replay may be given only some of the events and still walk the history between them.
 */
export interface ReplayDag {
	readonly size: number;
	readonly offsets: ArrayLike<number>;
	readonly links: ArrayLike<number>;
}

interface Node {
	readonly hash: string;
	readonly seq: number;
	readonly event: ICatalogEvent;
	/** Position in the DAG the walks use. */
	readonly index: number;
}

/** All events of one item, with their position in the item's own bitsets. */
interface ItemTrack {
	readonly events: readonly Node[];
	readonly position: ReadonlyMap<string, number>;
	/** Lowest DAG position of the item's events: no walk for its predecessors goes below it. */
	readonly minIndex: number;
	readonly words: number;
	/** Positions of the item's deletes. */
	readonly deletes: Uint32Array;
}

/**
 * The valid events of one item in a downward-closed part of the log (everything below one event,
 * or the whole log), with what a view needs kept small: the first puts, and per manifest hash the
 * puts of that hash no other put of that hash descends from.
 */
interface ItemSummary {
	readonly bits: Uint32Array;
	readonly firsts: readonly Node[];
	readonly maxByHash: ReadonlyMap<string, readonly Node[]>;
}

interface ItemView {
	readonly state: 'none' | 'deleted' | 'live' | 'conflict';
	readonly bound?: string;
	readonly winner?: Node;
	readonly summary: ItemSummary;
}

interface Incarnation {
	readonly owner: string;
	readonly addedAs: CatalogRole;
}

/** Renounces of one grant that are taken into account (see `liveRegionOf`). */
const MAX_COUNTED_RENOUNCES = 16;

/**
 * Derive roles and items from the whole log of one catalog. Pure and deterministic: the result
 * depends only on the set of events, never on delivery order, time or `seq` (which only orders the
 * walk). Rights are judged at each event's causal position (its ancestors), revocations win over
 * concurrent use of the revoked grant, nothing cascades, and concurrent edits of an item are
 * resolved by role, then Peer ID, then event hash.
 *
 * Without `dag` the inputs are the whole log. With `dag` (the stored log, `seq` = position + 1) the
 * inputs may be a part of it, and the result is exact for every input whose decision depends only
 * on other inputs: each walk still covers the whole history, only the judged events are fewer.
 */
export function replayCatalog(inputs: readonly ReplayInput[], owner: string, policy: CatalogPolicy = CATALOG_POLICY, dag?: ReplayDag): ReplayResult {
	const sorted = [...inputs].sort((a, b) => a.seq - b.seq);
	const nodes = sorted.map((input, index): Node => ({ ...input, index: dag ? input.seq - 1 : index }));
	const byHash = new Map(nodes.map(node => [node.hash, node]));
	const graph = dag ?? dagOf(nodes, byHash);
	const at: Array<Node | undefined> = dag ? new Array(graph.size) : nodes;
	if (dag) {
		for (const node of nodes) {
			if (!Number.isSafeInteger(node.index) || node.index < 0 || node.index >= graph.size) throw new Error(`replay input ${node.hash} lies outside the log`);
			at[node.index] = node;
		}
	}
	const { offsets, links } = graph;
	const pushParents = (stack: number[], position: number): void => {
		for (let k = offsets[position]!; k < offsets[position + 1]!; k++) stack.push(links[k]!);
	};
	const revokesOf = new Map<string, Node[]>();
	const itemEvents = new Map<string, Node[]>();
	const categoryEvents = new Map<string, Node[]>();
	for (const node of nodes) {
		const { event } = node;
		if (event.kind === 'revoke') push(revokesOf, (event as ICatalogEvent<'revoke'>).body.target, node);
		else if (event.kind === 'put' || event.kind === 'delete') push(itemEvents, (event as ICatalogEvent<'put' | 'delete'>).body.lishID, node);
		else if (event.kind === 'category') push(categoryEvents, (event as ICatalogEvent<'category'>).body.id, node);
	}
	const may = (role: CatalogRole, action: CatalogAction): boolean => catalogRoleMay(role, action, policy);

	const ancestorsOf = (node: Node): Uint8Array => {
		const bits = new Uint8Array(graph.size);
		const stack: number[] = [];
		pushParents(stack, node.index);
		while (stack.length > 0) {
			const parent = stack.pop()!;
			if (bits[parent]) continue;
			bits[parent] = 1;
			pushParents(stack, parent);
		}
		return bits;
	};

	const grantOf = (hash: string): ICatalogEvent<'grant'> | undefined => {
		const node = byHash.get(hash);
		return node?.event.kind === 'grant' ? (node.event as ICatalogEvent<'grant'>) : undefined;
	};
	const roleOfVia = (event: ICatalogEvent): CatalogRole | undefined => (event.via === CATALOG_VIA_GENESIS ? 'founder' : grantOf(event.via)?.body.role);

	const validity = new Map<string, boolean>();
	const valid = (node: Node): boolean => {
		let answer = validity.get(node.hash);
		if (answer === undefined) {
			// Strictly ranked revocations cannot form a cycle; the guard only keeps a bug from looping.
			validity.set(node.hash, false);
			answer = judge(node);
			validity.set(node.hash, answer);
		}
		return answer;
	};

	/**
	 * Where a grant still works: the events below every valid revocation of it (an intersection,
	 * one bitset per revoked grant however many revocations it has). Null when nothing revokes it.
	 */
	const liveRegions = new Map<string, Uint8Array | null>();
	const liveRegionOf = (via: string): Uint8Array | null => {
		if (liveRegions.has(via)) return liveRegions.get(via)!;
		let region: Uint8Array | null = null;
		const counted = (revokesOf.get(via) ?? []).filter(revoke => valid(revoke));
		// Each counted revocation costs a walk over its whole history. Giving up a role only takes
		// rights from the one giving it up, so of a flood of renounces only the first few by hash
		// count: ignoring the rest can only keep that same holder's own events valid.
		const renounces = counted.filter(isRenounce).sort((a, b) => (a.hash < b.hash ? -1 : 1));
		const effective = renounces.length > MAX_COUNTED_RENOUNCES ? [...counted.filter(revoke => !isRenounce(revoke)), ...renounces.slice(0, MAX_COUNTED_RENOUNCES)] : counted;
		for (const revoke of effective) {
			const below = ancestorsOf(revoke);
			if (!region) region = below;
			else for (let i = 0; i < region.length; i++) region[i]! &= below[i]!;
		}
		liveRegions.set(via, region);
		return region;
	};

	/** The grant `via` still works for `node`: valid, and every valid revocation of it descends from `node`. */
	const viaLive = (node: Node): boolean => {
		const { event } = node;
		if (event.via === CATALOG_VIA_GENESIS) {
			if (event.author !== owner) return false;
		} else {
			const grant = byHash.get(event.via);
			if (!grant || grant.event.kind !== 'grant' || (grant.event as ICatalogEvent<'grant'>).body.subject !== event.author || !valid(grant)) return false;
		}
		const region = liveRegionOf(event.via);
		return region === null || region[node.index] === 1;
	};

	const isRenounce = (node: Node): boolean => {
		const { event } = node;
		if (event.kind !== 'revoke') return false;
		const target = (event as ICatalogEvent<'revoke'>).body.target;
		if (target !== event.via) return false;
		return target === CATALOG_VIA_GENESIS ? event.author === owner : grantOf(target)?.body.subject === event.author;
	};

	const judge = (node: Node): boolean => {
		const { event } = node;
		// Giving up one's own role only ever removes rights, so it stands on its own.
		if (isRenounce(node)) return true;
		const role = roleOfVia(event);
		if (!role) return false;
		// Rights of the role first: only then can a revocation's own validity depend on revocations
		// of strictly higher roles, which is what makes the recursion end.
		if (event.kind === 'grant') return mayGrant(role, (event as ICatalogEvent<'grant'>).body.role) && viaLive(node);
		if (event.kind === 'revoke') {
			const target = grantOf((event as ICatalogEvent<'revoke'>).body.target);
			return target !== undefined && mayRevoke(role, target.body.role) && viaLive(node);
		}
		// Categories have no owner: whoever may manage them may change any of them.
		if (event.kind === 'category') return may(role, 'category:manage') && viaLive(node);
		return viaLive(node) && itemRight(node, role);
	};

	// -- items --

	/** Order of concurrent puts: role of `via`, then Peer ID bytes, then event hash (all descending). */
	const peerBytes = new Map<string, Uint8Array>();
	const bytesOf = (peerID: string): Uint8Array => {
		let bytes = peerBytes.get(peerID);
		if (!bytes) {
			bytes = peerIdFromString(peerID).toMultihash().bytes;
			peerBytes.set(peerID, bytes);
		}
		return bytes;
	};
	const beats = (a: Node, b: Node): boolean => {
		const rank = CATALOG_ROLE_RANK[roleOfVia(a.event)!] - CATALOG_ROLE_RANK[roleOfVia(b.event)!];
		if (rank !== 0) return rank > 0;
		if (a.event.author !== b.event.author) return compareBytes(bytesOf(a.event.author), bytesOf(b.event.author)) > 0;
		return a.hash > b.hash;
	};
	const strongest = (candidates: readonly Node[]): Node => candidates.reduce((best, next) => (beats(next, best) ? next : best));
	const hashOf = (put: Node): string => (put.event as ICatalogEvent<'put'>).body.manifest.hash;

	const tracks = new Map<string, ItemTrack>();
	for (const [lishID, events] of itemEvents) {
		const words = Math.ceil(events.length / 32);
		const deletes = new Uint32Array(words);
		events.forEach((node, i) => {
			if (node.event.kind === 'delete') deletes[i >> 5]! |= 1 << (i & 31);
		});
		tracks.set(lishID, { events, position: new Map(events.map((node, i) => [node.hash, i])), minIndex: events[0]!.index, words, deletes });
	}
	const trackOf = (node: Node): ItemTrack => tracks.get((node.event as ICatalogEvent<'put' | 'delete'>).body.lishID)!;
	const has = (bits: Uint32Array, i: number): boolean => ((bits[i >> 5]! >>> (i & 31)) & 1) === 1;

	/** Events of the same item reachable from `node` without passing another event of that item. */
	const nearestItemPredecessors = (track: Pick<ItemTrack, 'position' | 'minIndex'>, node: Node): Node[] => {
		const found: Node[] = [];
		const seen = new Set<number>();
		const stack: number[] = [];
		pushParents(stack, node.index);
		while (stack.length > 0) {
			const position = stack.pop()!;
			// Parents always sit at lower positions, so nothing below the item's first event can lead to it.
			if (position < track.minIndex || seen.has(position)) continue;
			seen.add(position);
			const other = at[position];
			if (other !== undefined && track.position.has(other.hash)) found.push(other);
			else pushParents(stack, position);
		}
		return found;
	};

	/** Union of summaries (each downward closed): first puts unite as they are, maximal puts are filtered per hash. */
	const merge = (track: ItemTrack, parts: readonly ItemSummary[]): ItemSummary => {
		// Summaries are never changed in place, so a chain of events shares one instead of copying it.
		if (parts.length === 1) return parts[0]!;
		const bits = new Uint32Array(track.words);
		const firsts = new Map<string, Node>();
		const candidates = new Map<string, Map<string, Node>>();
		for (const part of parts) {
			for (let w = 0; w < track.words; w++) bits[w]! |= part.bits[w]!;
			for (const put of part.firsts) firsts.set(put.hash, put);
			for (const [hash, puts] of part.maxByHash) {
				let same = candidates.get(hash);
				if (!same) candidates.set(hash, (same = new Map()));
				for (const put of puts) same.set(put.hash, put);
			}
		}
		const maxByHash = new Map<string, Node[]>();
		for (const [hash, same] of candidates) {
			const puts = [...same.values()];
			maxByHash.set(
				hash,
				puts.filter(put => !puts.some(other => other !== put && has(closureOf(other).bits, track.position.get(put.hash)!)))
			);
		}
		return { bits, firsts: [...firsts.values()], maxByHash };
	};

	const befores = new Map<string, ItemSummary>();
	const beforeOf = (node: Node): ItemSummary => {
		let summary = befores.get(node.hash);
		if (!summary) {
			const track = trackOf(node);
			summary = merge(track, nearestItemPredecessors(track, node).map(closureOf));
			befores.set(node.hash, summary);
		}
		return summary;
	};
	/** Valid events of the item at or below `node`. */
	const closures = new Map<string, ItemSummary>();
	const closureOf = (node: Node): ItemSummary => {
		let summary = closures.get(node.hash);
		if (!summary) {
			const before = beforeOf(node);
			if (!valid(node)) summary = before;
			else {
				const track = trackOf(node);
				const bits = before.bits.slice();
				const i = track.position.get(node.hash)!;
				bits[i >> 5]! |= 1 << (i & 31);
				// A valid put descends from every put below it: the only maximal one of its hash.
				summary = node.event.kind === 'put' ? { bits, firsts: before.firsts.length > 0 ? before.firsts : [node], maxByHash: new Map([...before.maxByHash, [hashOf(node), [node]]]) } : { bits, firsts: before.firsts, maxByHash: before.maxByHash };
			}
			closures.set(node.hash, summary);
		}
		return summary;
	};

	/**
	 * State of an item seen from a summary. The ID is bound to the manifest of the strongest first
	 * put; only puts of that manifest can win. A put survives the valid deletes of the part that it
	 * descends from or whose author had no right over its add (`survives`); otherwise a concurrent
	 * put and delete end deleted.
	 * Under the `hide` policy, concurrent first puts of different manifests are a conflict while any
	 * put of the item survives; only a protected role's adds outrank the others, so a publisher cannot
	 * hide a founder's item, and a moderator cannot swap a publisher's content.
	 */
	const rankOf = (put: Node): number => CATALOG_ROLE_RANK[roleOfVia(put.event)!];
	/** First puts that contest the ID: the highest role's when it is protected, otherwise all of them. */
	const contendersOf = (summary: ItemSummary): readonly Node[] => {
		const top = Math.max(...summary.firsts.map(rankOf));
		const leaders = summary.firsts.filter(put => rankOf(put) === top);
		return policy.protectedAdderRoles.has(roleOfVia(leaders[0]!.event)!) ? leaders : summary.firsts;
	};
	const contested = (summary: ItemSummary): boolean => policy.concurrentFirstPuts === 'hide' && new Set(contendersOf(summary).map(hashOf)).size > 1;
	/** Whether first puts of different manifests ever met; a later add of any role must not undo that. */
	const everContested = (summary: ItemSummary): boolean => policy.concurrentFirstPuts === 'hide' && new Set(summary.firsts.map(hashOf)).size > 1;

	/** Whether the author of the delete `del` may remove an add of `add`: its own, or one its role may remove. */
	const mayRemove = (del: Node, add: Incarnation): boolean => {
		const role = roleOfVia(del.event)!;
		return add.owner === del.event.author ? may(role, 'item:deleteOwn') : mayChangeForeign(role, policy.protectedAdderRoles.has(add.addedAs));
	};
	/**
	 * A put survives the valid deletes of a part when it descends from each of them, or when the
	 * delete's author had no right over the put's add. Without the second half, adding an item again
	 * with forged parents and deleting that add would remove everyone else's add of it, protected ones
	 * included.
	 */
	const survives = (track: ItemTrack, summary: ItemSummary, put: Node): boolean => {
		const below = closureOf(put).bits;
		const add = incarnationOf(put);
		for (let w = 0; w < track.words; w++) {
			let others = summary.bits[w]! & track.deletes[w]! & ~below[w]!;
			while (others !== 0) {
				const bit = others & -others;
				others ^= bit;
				if (mayRemove(track.events[w * 32 + 31 - Math.clz32(bit)]!, add)) return false;
			}
		}
		return true;
	};

	const viewOf = (track: ItemTrack, summary: ItemSummary): ItemView => {
		if (summary.firsts.length === 0) return { state: 'none', summary };
		const bound = hashOf(strongest(summary.firsts));
		const surviving = (puts: readonly Node[]): Node[] => puts.filter(put => survives(track, summary, put));
		if (contested(summary)) {
			const any = [...summary.maxByHash.values()].some(puts => surviving(puts).length > 0);
			return { state: any ? 'conflict' : 'deleted', bound, summary };
		}
		const survivors = surviving(summary.maxByHash.get(bound) ?? []);
		if (survivors.length === 0) return { state: 'deleted', bound, summary };
		return { state: 'live', bound, winner: strongest(survivors), summary };
	};

	/** Valid deletes of the item within a summary (only the restore policy needs them). */
	const deletesIn = (track: ItemTrack, summary: ItemSummary): Node[] => track.events.filter((node, i) => node.event.kind === 'delete' && has(summary.bits, i));

	const incarnations = new Map<string, Incarnation>();
	const incarnationOf = (put: Node): Incarnation => incarnations.get(put.hash)!;
	const mayChangeForeign = (role: CatalogRole, isProtected: boolean): boolean => may(role, 'item:editForeign') || (!isProtected && may(role, 'item:editForeignUnprotected'));

	const itemRight = (node: Node, role: CatalogRole): boolean => {
		const { event } = node;
		const track = trackOf(node);
		const view = viewOf(track, beforeOf(node));
		if (view.state === 'conflict') {
			// Nothing is edited in a conflict; it ends only with a delete by someone allowed to remove
			// every conflicting add (each author their own, or a role over all of them).
			if (event.kind !== 'delete') return false;
			const adds = contendersOf(view.summary).map(incarnationOf);
			if (adds.every(add => add.owner === event.author)) return may(role, 'item:deleteOwn');
			return adds.every(add => add.owner === event.author || mayChangeForeign(role, policy.protectedAdderRoles.has(add.addedAs)));
		}
		if (event.kind === 'delete') {
			if (view.state !== 'live') return false;
			const incarnation = incarnationOf(view.winner!);
			if (incarnation.owner === event.author) return may(role, 'item:deleteOwn');
			return mayChangeForeign(role, policy.protectedAdderRoles.has(incarnation.addedAs));
		}
		// An ID once used never carries other content, not even after a deletion.
		if (view.bound !== undefined && hashOf(node) !== view.bound) return false;
		// shortcut: an ID that ended in a conflict stays unused for good; letting content back needs a rule for who may bring it, in a new rules version.
		if (view.state === 'deleted' && everContested(view.summary)) return false;
		if (view.state === 'none' || (view.state === 'deleted' && policy.readdAfterDelete === 'readd')) {
			if (!may(role, 'item:add')) return false;
			incarnations.set(node.hash, { owner: event.author, addedAs: role });
			return true;
		}
		if (view.state === 'deleted') {
			// Restore under the earlier rule: the original item comes back with its original owner.
			const deletes = deletesIn(track, view.summary);
			const original = originalIncarnation(track, deletes);
			const isProtected = policy.protectedAdderRoles.has(original.addedAs);
			// Undoing one's own deletion is an edit of one's own; undoing someone else's needs the
			// right to change their items, and a moderator only undoes moderators and publishers.
			const undoesOthers = deletes.some(del => del.event.author !== event.author);
			const deletedByLowerRoles = deletes.every(del => CATALOG_ROLE_RANK[roleOfVia(del.event)!] <= CATALOG_ROLE_RANK.moderator);
			const allowed = !undoesOthers ? may(role, 'item:editOwn') : may(role, 'item:editForeign') || (!isProtected && deletedByLowerRoles && may(role, 'item:editForeignUnprotected'));
			if (!allowed) return false;
			incarnations.set(node.hash, original);
			return true;
		}
		const incarnation = incarnationOf(view.winner!);
		const allowed = incarnation.owner === event.author ? may(role, 'item:editOwn') : mayChangeForeign(role, policy.protectedAdderRoles.has(incarnation.addedAs));
		if (allowed) incarnations.set(node.hash, incarnation);
		return allowed;
	};

	/** Incarnation of the strongest put the given deletes removed. */
	const originalIncarnation = (track: ItemTrack, deletes: readonly Node[]): Incarnation => {
		const deletedPuts = deletes.flatMap(del => {
			const view = viewOf(track, beforeOf(del));
			return view.winner ? [view.winner] : [];
		});
		return incarnationOf(strongest(deletedPuts));
	};

	// Walk in storage order so every ancestor is judged before its descendants. An item event's
	// summary is built here too, on the ready summaries of the events below it: left for later, a
	// long chain of refused events (a revoked holder's) is one recursion as deep as the chain.
	const validSet = new Set<string>();
	for (const node of nodes) {
		if (valid(node)) validSet.add(node.hash);
		if (node.event.kind === 'put' || node.event.kind === 'delete') closureOf(node);
	}

	const roles: ReplayRole[] = [];
	const founderRenounced = (revokesOf.get(CATALOG_VIA_GENESIS) ?? []).some(node => validSet.has(node.hash));
	if (!founderRenounced) roles.push({ subject: owner, role: 'founder', grant: CATALOG_VIA_GENESIS });
	for (const node of nodes) {
		if (node.event.kind !== 'grant' || !validSet.has(node.hash)) continue;
		if ((revokesOf.get(node.hash) ?? []).some(revoke => validSet.has(revoke.hash))) continue;
		const body = (node.event as ICatalogEvent<'grant'>).body;
		roles.push({ subject: body.subject, role: body.role as CatalogGrantableRole, grant: node.hash });
	}

	// Custom categories follow the item rules without owners: a rename survives when every valid
	// delete of the category is its ancestor, and concurrent surviving renames go to `strongest`.
	// shortcut: quadratic in the events of one category, fine while only founder and administrators write them; reuse the item summaries if that changes.
	const categories = new Map<string, string>();
	for (const [id, events] of categoryEvents) {
		const track = { position: new Map(events.map((node, i) => [node.hash, i])), minIndex: events[0]!.index };
		const below = new Map<string, Set<string>>();
		for (const node of events) {
			const set = new Set<string>();
			for (const predecessor of nearestItemPredecessors(track, node)) {
				set.add(predecessor.hash);
				for (const hash of below.get(predecessor.hash)!) set.add(hash);
			}
			below.set(node.hash, set);
		}
		const validEvents = events.filter(node => validSet.has(node.hash));
		const isDelete = (node: Node): boolean => (node.event as ICatalogEvent<'category'>).body.deleted === true;
		const deletes = validEvents.filter(isDelete);
		const survivors = validEvents.filter(node => !isDelete(node) && deletes.every(del => below.get(node.hash)!.has(del.hash)));
		const latest = survivors.filter(node => !survivors.some(other => below.get(other.hash)!.has(node.hash)));
		if (latest.length > 0) categories.set(id, (strongest(latest).event as ICatalogEvent<'category'>).body.name!);
	}

	const items = new Map<string, ReplayItem>();
	for (const [lishID, track] of tracks) {
		// The whole item is the union of the closures of its topmost events; merging every event's
		// closure instead costs a comparison per pair of versions of the item.
		const below = new Set<string>();
		for (const node of track.events) for (const predecessor of nearestItemPredecessors(track, node)) below.add(predecessor.hash);
		const view = viewOf(track, merge(track, track.events.filter(node => !below.has(node.hash)).map(closureOf)));
		if (view.state === 'none') continue;
		// An item in conflict is kept out of the library like a deleted one.
		if (view.state === 'deleted' || view.state === 'conflict') {
			items.set(lishID, { lishID, manifestHash: view.bound!, deleted: true });
			continue;
		}
		const winner = view.winner!;
		const incarnation = incarnationOf(winner);
		items.set(lishID, {
			lishID,
			manifestHash: view.bound!,
			deleted: false,
			live: { event: winner.hash, body: (winner.event as ICatalogEvent<'put'>).body, editor: winner.event.author, owner: incarnation.owner, addedAs: incarnation.addedAs, protected: policy.protectedAdderRoles.has(incarnation.addedAs) },
		});
	}
	return { roles, items, categories, valid: validSet };
}

/** DAG of a whole log given as inputs; parents that are not among them are left out. */
function dagOf(nodes: readonly Node[], byHash: ReadonlyMap<string, Node>): ReplayDag {
	const offsets = new Int32Array(nodes.length + 1);
	const links: number[] = [];
	for (const node of nodes) {
		for (const parent of node.event.parents) {
			const found = byHash.get(parent);
			if (found) links.push(found.index);
		}
		offsets[node.index + 1] = links.length;
	}
	return { size: nodes.length, offsets, links };
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
	const list = map.get(key);
	if (list) list.push(value);
	else map.set(key, [value]);
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
	const length = Math.min(a.length, b.length);
	for (let i = 0; i < length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
	return a.length - b.length;
}
