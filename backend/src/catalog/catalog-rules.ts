import { type CatalogGrantableRole, type CatalogRole } from '@shared';

/**
 * Rights of catalog roles, version 1 of the replay rules. Each role has a fixed set of rights in
 * code: nothing is inherited and nothing cascades. Every node replays with exactly this table, so
 * changing it changes which events are valid: in production that is a new rules version (a new
 * catalog), never an edit of this one.
 */

/** Everything a role may or may not do in the catalog. */
export type CatalogAction =
	| 'grant:administrator'
	| 'grant:moderator'
	| 'grant:publisher'
	| 'revoke:administrator'
	| 'revoke:moderator'
	| 'revoke:publisher'
	| 'item:add'
	| 'item:editOwn'
	| 'item:deleteOwn'
	/** Edit or delete an item someone else added, protected items included. */
	| 'item:editForeign'
	/** Edit or delete an item someone else added, only when it is not protected. */
	| 'item:editForeignUnprotected'
	/** Receive and handle reports. */
	| 'reports:receive'
	/** Create, rename and delete custom categories. */
	| 'category:manage';

/** Strict order of roles: concurrent edits and "only a strictly higher role revokes" use it. */
export const CATALOG_ROLE_RANK: Readonly<Record<CatalogRole, number>> = { founder: 4, administrator: 3, moderator: 2, publisher: 1 };

/**
 * The permission matrix. An administrator never appoints administrators; a moderator appoints and
 * removes nobody; a role is revoked only by a strictly higher one, which is what makes the replay
 * of concurrent revocations terminate.
 */
export const CATALOG_PERMISSIONS: Readonly<Record<CatalogRole, ReadonlySet<CatalogAction>>> = {
	founder: new Set<CatalogAction>(['grant:administrator', 'grant:moderator', 'grant:publisher', 'revoke:administrator', 'revoke:moderator', 'revoke:publisher', 'item:add', 'item:editOwn', 'item:deleteOwn', 'item:editForeign', 'item:editForeignUnprotected', 'reports:receive', 'category:manage']),
	administrator: new Set<CatalogAction>(['grant:moderator', 'grant:publisher', 'revoke:moderator', 'revoke:publisher', 'item:add', 'item:editOwn', 'item:deleteOwn', 'item:editForeign', 'item:editForeignUnprotected', 'reports:receive', 'category:manage']),
	// Whether a moderator may also add items is a policy choice (`moderatorMayAdd`).
	moderator: new Set<CatalogAction>(['item:editOwn', 'item:deleteOwn', 'item:editForeignUnprotected', 'reports:receive']),
	publisher: new Set<CatalogAction>(['item:add', 'item:editOwn', 'item:deleteOwn']),
};

/**
 * How an item is treated after it was deleted, when someone puts the same ID and manifest again.
 * - `readd`: a new item owned by whoever puts it, needing only the right to add (owner's
 *   correction of 30 Oct 2026; safeguards against undoing moderation are still open);
 * - `restore`: the same item comes back with its original owner, and undoing someone else's
 *   deletion needs the right to edit their items (the earlier matrix row).
 */
export type CatalogReaddPolicy = 'readd' | 'restore';

/** Policy choices that are still open with the owner, in one place. */
/**
 * What concurrent first adds of one LISH ID with different manifests mean. `hide`: the item is in
 * conflict, neither shown nor downloadable nor editable, until a role allowed to remove it deletes
 * it. `strongest`: the strongest add wins (lets a publisher whose grant predates an item replace
 * its content with a back-dated add, see review of 2 Nov 2026).
 */
export type CatalogConflictPolicy = 'hide' | 'strongest';

export interface CatalogPolicy {
	readonly readdAfterDelete: CatalogReaddPolicy;
	readonly concurrentFirstPuts: CatalogConflictPolicy;
	/** Roles whose additions moderators may not touch. Decided by the role in the adding event's `via`. */
	readonly protectedAdderRoles: ReadonlySet<CatalogRole>;
	/** Whether a moderator may add items without also being granted the publisher role. */
	readonly moderatorMayAdd: boolean;
}

/** Current policy of rules version 1. */
export const CATALOG_POLICY: CatalogPolicy = {
	readdAfterDelete: 'readd',
	concurrentFirstPuts: 'hide',
	protectedAdderRoles: new Set<CatalogRole>(['founder', 'administrator']),
	moderatorMayAdd: true,
};

/** Whether `role` may do `action` under `policy`. */
export function catalogRoleMay(role: CatalogRole, action: CatalogAction, policy: CatalogPolicy = CATALOG_POLICY): boolean {
	if (role === 'moderator' && action === 'item:add') return policy.moderatorMayAdd;
	return CATALOG_PERMISSIONS[role].has(action);
}

/** Whether `role` may grant `granted`. */
export function mayGrant(role: CatalogRole, granted: CatalogGrantableRole): boolean {
	return catalogRoleMay(role, `grant:${granted}`);
}

/** Whether `role` may revoke a grant of `revoked`; only a strictly higher role ever can. */
export function mayRevoke(role: CatalogRole, revoked: CatalogGrantableRole): boolean {
	return CATALOG_ROLE_RANK[role] > CATALOG_ROLE_RANK[revoked] && catalogRoleMay(role, `revoke:${revoked}`);
}
