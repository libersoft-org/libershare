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

/**
 * Budgets of item images (plan 4.7). The original bytes are never changed; these only bound memory
 * and transfer. Proposals until measured; how long originals are kept is an open owner decision.
 */
export const CATALOG_IMAGE_LIMITS = {
	/** Largest original image accepted from the UI or a peer. */
	maxImageBytes: 16777216,
	/** Bytes of one `blob` answer on the catalog protocol. */
	chunkBytes: 524288,
	/** How long an uploaded image waits for the item that refers to it. */
	reservationMs: 86400000,
	/** Peers asked in turn for an image this node does not have. */
	fetchPeers: 3,
	/** Longest time one peer gets to deliver a whole image. */
	fetchTimeoutMs: 120000,
	/** After no peer delivered an image, it is not asked for again before this. */
	retryAfterMs: 60000,
} as const;
