import { peerIdFromString } from '@libp2p/peer-id';
import { CATALOG_VIA_GENESIS, type CatalogGrantableRole, type CatalogRole, type ICatalogEvent, type ICatalogPutBody } from '@shared';
import { CATALOG_POLICY, CATALOG_ROLE_RANK, catalogRoleMay, mayGrant, mayRevoke, type CatalogPolicy } from './catalog-rules.ts';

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
	/** Hashes of every valid event, for diagnostics and tests. */
	readonly valid: ReadonlySet<string>;
}

interface Node {
	readonly hash: string;
	readonly seq: number;
	readonly event: ICatalogEvent;
	readonly index: number;
}

interface ItemView {
	readonly state: 'none' | 'deleted' | 'live';
	readonly bound?: string;
	readonly winner?: Node;
	/** Valid deletes the view's state rests on (for restores). */
	readonly deletes: readonly Node[];
}

interface Incarnation {
	readonly owner: string;
	readonly addedAs: CatalogRole;
}

/**
 * Derive roles and items from the whole log of one catalog. Pure and deterministic: the result
 * depends only on the set of events, never on delivery order, time or `seq` (which only orders the
 * walk). Rights are judged at each event's causal position (its ancestors), revocations win over
 * concurrent use of the revoked grant, nothing cascades, and concurrent edits of an item are
 * resolved by role, then Peer ID, then event hash.
 */
export function replayCatalog(inputs: readonly ReplayInput[], owner: string, policy: CatalogPolicy = CATALOG_POLICY): ReplayResult {
	const nodes = [...inputs].sort((a, b) => a.seq - b.seq).map((input, index): Node => ({ ...input, index }));
	const byHash = new Map(nodes.map(node => [node.hash, node]));
	const revokesOf = new Map<string, Node[]>();
	const itemEvents = new Map<string, Node[]>();
	for (const node of nodes) {
		const { event } = node;
		if (event.kind === 'revoke') push(revokesOf, (event as ICatalogEvent<'revoke'>).body.target, node);
		else if (event.kind === 'put' || event.kind === 'delete') push(itemEvents, (event as ICatalogEvent<'put' | 'delete'>).body.lishID, node);
	}

	// Full ancestor sets of revocations, computed once: "is E an ancestor of r" is the question
	// every use of a revoked grant asks.
	const revokeAncestors = new Map<string, Uint8Array>();
	const ancestorsOfRevoke = (revoke: Node): Uint8Array => {
		let bits = revokeAncestors.get(revoke.hash);
		if (!bits) {
			bits = new Uint8Array(nodes.length);
			const stack = [...revoke.event.parents];
			while (stack.length > 0) {
				const parent = byHash.get(stack.pop()!);
				if (!parent || bits[parent.index]) continue;
				bits[parent.index] = 1;
				stack.push(...parent.event.parents);
			}
			revokeAncestors.set(revoke.hash, bits);
		}
		return bits;
	};
	// a ≺ b for item events: a walk down from b that never goes below a's storage position.
	const ancestry = new Map<string, boolean>();
	const isAncestor = (a: Node, b: Node): boolean => {
		if (a.seq >= b.seq) return false;
		const memo = `${a.hash}|${b.hash}`;
		let answer = ancestry.get(memo);
		if (answer === undefined) {
			answer = false;
			const seen = new Set<string>();
			const stack = [...b.event.parents];
			while (stack.length > 0) {
				const hash = stack.pop()!;
				if (hash === a.hash) {
					answer = true;
					break;
				}
				const node = byHash.get(hash);
				if (!node || node.seq <= a.seq || seen.has(hash)) continue;
				seen.add(hash);
				stack.push(...node.event.parents);
			}
			ancestry.set(memo, answer);
		}
		return answer;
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

	/** The grant `via` still works for `node`: valid, and every valid revocation of it descends from `node`. */
	const viaLive = (node: Node): boolean => {
		const { event } = node;
		if (event.via === CATALOG_VIA_GENESIS) {
			if (event.author !== owner) return false;
		} else {
			const grant = byHash.get(event.via);
			if (!grant || grant.event.kind !== 'grant' || (grant.event as ICatalogEvent<'grant'>).body.subject !== event.author || !valid(grant)) return false;
		}
		for (const revoke of revokesOf.get(event.via) ?? []) {
			if (revoke !== node && valid(revoke) && !ancestorsOfRevoke(revoke)[node.index]) return false;
		}
		return true;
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
		return viaLive(node) && itemRight(node, role);
	};

	// -- items --

	const incarnations = new Map<string, Incarnation>();
	const views = new Map<string, ItemView>();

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

	/** State of an item as seen from a set of its valid events (all ancestors of one point, or the whole log). */
	const viewOf = (events: readonly Node[]): ItemView => {
		const puts = events.filter(node => node.event.kind === 'put');
		const deletes = events.filter(node => node.event.kind === 'delete');
		if (puts.length === 0) return { state: 'none', deletes };
		const firsts = puts.filter(put => !puts.some(other => other !== put && isAncestor(other, put)));
		const bound = (strongest(firsts).event as ICatalogEvent<'put'>).body.manifest.hash;
		// A delete wins over every put it does not descend from: concurrent put and delete → deleted.
		const surviving = puts.filter(put => deletes.every(del => isAncestor(del, put)));
		if (surviving.length === 0) return { state: 'deleted', bound, deletes };
		const maximal = surviving.filter(put => !surviving.some(other => other !== put && isAncestor(put, other)));
		return { state: 'live', bound, winner: strongest(maximal), deletes };
	};
	const viewBefore = (node: Node): ItemView => {
		let view = views.get(node.hash);
		if (!view) {
			const lishID = (node.event as ICatalogEvent<'put' | 'delete'>).body.lishID;
			const earlier = (itemEvents.get(lishID) ?? []).filter(other => other.seq < node.seq && isAncestor(other, node) && valid(other));
			view = viewOf(earlier);
			views.set(node.hash, view);
		}
		return view;
	};
	const incarnationOf = (put: Node): Incarnation => incarnations.get(put.hash)!;

	const mayChangeForeign = (role: CatalogRole, isProtected: boolean): boolean => catalogRoleMay(role, 'item:editForeign') || (!isProtected && catalogRoleMay(role, 'item:editForeignUnprotected'));

	const itemRight = (node: Node, role: CatalogRole): boolean => {
		const { event } = node;
		const view = viewBefore(node);
		if (event.kind === 'delete') {
			if (view.state !== 'live') return false;
			const incarnation = incarnationOf(view.winner!);
			if (incarnation.owner === event.author) return catalogRoleMay(role, 'item:deleteOwn');
			return mayChangeForeign(role, policy.protectedAdderRoles.has(incarnation.addedAs));
		}
		const hash = (event as ICatalogEvent<'put'>).body.manifest.hash;
		// An ID once used never carries other content, not even after a deletion.
		if (view.bound !== undefined && hash !== view.bound) return false;
		if (view.state === 'none' || (view.state === 'deleted' && policy.readdAfterDelete === 'readd')) {
			if (!catalogRoleMay(role, 'item:add')) return false;
			incarnations.set(node.hash, { owner: event.author, addedAs: role });
			return true;
		}
		if (view.state === 'deleted') {
			// Restore under the earlier rule: the original item comes back with its original owner.
			const original = originalIncarnation(view);
			const isProtected = policy.protectedAdderRoles.has(original.addedAs);
			// Undoing one's own deletion is an edit of one's own; undoing someone else's needs the
			// right to change their items, and a moderator only undoes moderators and publishers.
			const undoesOthers = view.deletes.some(del => del.event.author !== event.author);
			const deletedByLowerRoles = view.deletes.every(del => CATALOG_ROLE_RANK[roleOfVia(del.event)!] <= CATALOG_ROLE_RANK.moderator);
			const allowed = !undoesOthers ? catalogRoleMay(role, 'item:editOwn') : catalogRoleMay(role, 'item:editForeign') || (!isProtected && deletedByLowerRoles && catalogRoleMay(role, 'item:editForeignUnprotected'));
			if (!allowed) return false;
			incarnations.set(node.hash, original);
			return true;
		}
		const incarnation = incarnationOf(view.winner!);
		const allowed = incarnation.owner === event.author ? catalogRoleMay(role, 'item:editOwn') : mayChangeForeign(role, policy.protectedAdderRoles.has(incarnation.addedAs));
		if (allowed) incarnations.set(node.hash, incarnation);
		return allowed;
	};

	/** Incarnation of the strongest deleted put a restore brings back. */
	const originalIncarnation = (view: ItemView): Incarnation => {
		const deletedPuts = view.deletes.flatMap(del => {
			const view = viewBefore(del);
			return view.winner ? [view.winner] : [];
		});
		return incarnationOf(strongest(deletedPuts));
	};

	// Walk in storage order so every ancestor is judged before its descendants.
	const validSet = new Set<string>();
	for (const node of nodes) if (valid(node)) validSet.add(node.hash);

	const roles: ReplayRole[] = [];
	const founderRenounced = (revokesOf.get(CATALOG_VIA_GENESIS) ?? []).some(node => validSet.has(node.hash));
	if (!founderRenounced) roles.push({ subject: owner, role: 'founder', grant: CATALOG_VIA_GENESIS });
	for (const node of nodes) {
		if (node.event.kind !== 'grant' || !validSet.has(node.hash)) continue;
		if ((revokesOf.get(node.hash) ?? []).some(revoke => validSet.has(revoke.hash))) continue;
		const body = (node.event as ICatalogEvent<'grant'>).body;
		roles.push({ subject: body.subject, role: body.role as CatalogGrantableRole, grant: node.hash });
	}

	const items = new Map<string, ReplayItem>();
	for (const [lishID, events] of itemEvents) {
		const view = viewOf(events.filter(node => validSet.has(node.hash)));
		if (view.state === 'none') continue;
		if (view.state === 'deleted') {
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
	return { roles, items, valid: validSet };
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
