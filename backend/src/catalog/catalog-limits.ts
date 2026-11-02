import { type PendingLimits } from '../db/catalog.ts';

/**
 * Technical limits of a node's catalog storage. They protect the node and never decide validity.
 * Values are proposals until measured on a weak reference machine; changing
 * them, or moving them into settings, only touches this file and the accessor in
 * {@link CatalogStoreDeps}.
 */
export interface CatalogStoreLimits {
	readonly pending: PendingLimits;
	/** Below this many free bytes on the data disk, no catalog event is stored. */
	readonly minFreeDisk: number;
	/** Safety cap of stored events per catalog (against bugs and floods, not a product limit). */
	readonly maxEvents: number;
	/** Safety cap of stored event bytes per catalog. */
	readonly maxBytes: number;
}

/** Supplies the limits in force now, so a changed setting applies to the next write. */
export type CatalogLimitsProvider = () => CatalogStoreLimits;

/** Default limits; proposals until measured. */
export const CATALOG_STORE_LIMITS: CatalogStoreLimits = {
	pending: { maxEvents: 2000, maxBytes: 32 * 1024 * 1024, maxEventsPerSource: 500, maxBytesPerSource: 8 * 1024 * 1024 },
	minFreeDisk: 1024 * 1024 * 1024,
	// shortcut: placeholder caps, replace with values measured on million-item catalogs.
	maxEvents: 20_000_000,
	maxBytes: 16 * 1024 * 1024 * 1024,
};
