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
 * Limits with the history cap from the node's settings (`catalog.maxEvents`, `catalog.maxBytes`).
 * A value that is not a positive whole number (a hand-edited or imported file) keeps the default:
 * NaN would compare as room for everything.
 */
export function catalogLimits(cap: { readonly maxEvents?: unknown; readonly maxBytes?: unknown } | undefined): CatalogStoreLimits {
	const valid = (value: unknown, fallback: number): number => (Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : fallback);
	return { ...CATALOG_STORE_LIMITS, maxEvents: valid(cap?.maxEvents, CATALOG_STORE_LIMITS.maxEvents), maxBytes: valid(cap?.maxBytes, CATALOG_STORE_LIMITS.maxBytes) };
}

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
	/** Images fetched at the same time per network. */
	fetchesPerNetwork: 2,
	/** Longest time one peer gets to deliver a whole image. */
	fetchTimeoutMs: 120000,
	/** After no peer delivered an image, it is not asked for again before this. */
	retryAfterMs: 60000,
} as const;

/**
 * Everything the owner may still want to tune about reports, in one place. Delivery has no
 * mailbox: an unreachable recipient is retried with backoff until `ttlMs` passes.
 */
export const CATALOG_REPORT_LIMITS = {
	/** Longest reason, in UTF-8 bytes. */
	maxReasonBytes: 2048,
	/** Largest frame of the report protocol, checked before anything is decoded. */
	maxFrameBytes: 16384,
	/** Recipients one report is addressed to; the highest roles come first. */
	maxRecipients: 64,
	/** Reports this node keeps undelivered per network. */
	maxPendingPerNetwork: 100,
	/** Time after which an undelivered report is given up (14 days). */
	ttlMs: 1_209_600_000,
	/** How long a finished or expired sent report stays visible in the outbox (30 days). */
	outboxRetentionMs: 2_592_000_000,
	/** First wait before a retry (30 s); it doubles per attempt up to `retryMaxMs` (6 h). */
	retryBaseMs: 30_000,
	retryMaxMs: 21_600_000,
	/** Longest wait for one delivery attempt. */
	attemptTimeoutMs: 15_000,
	/** How often the retry loop looks for due deliveries. */
	tickMs: 10_000,
	/** Deliveries tried at the same time. */
	concurrency: 4,
	/** Reports accepted per sending peer and hour; counted before any signature check. */
	inboundPerSenderPerHour: 30,
	/** Reports kept in the inbox per network, and per reporter among them; the oldest go first. */
	inboxCap: 1000,
	inboxCapPerReporter: 100,
	/** How long a received report stays in the inbox (30 days). */
	inboxRetentionMs: 2_592_000_000,
	/** Longest wait for the first frame of an inbound report stream. */
	firstFrameMs: 5_000,
	/** Concurrent inbound report streams. */
	maxInboundStreams: 8,
	/** Longest an inbound report stream is served. */
	inboundStreamMs: 20_000,
} as const;
