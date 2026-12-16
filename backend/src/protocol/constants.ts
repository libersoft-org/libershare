/**
 * Protocol-level constants shared across protocol modules.
 */

/**
 * Pubsub topic namespace for lishnet network IDs.
 * All lishnet pubsub topics use this prefix; used by PX ingress filter and peer-count checks.
 */
export const LISH_TOPIC_PREFIX = 'lish/';

/**
 * Default gossipsub acceptPXThreshold. Matches the default in settings.ts and is used as
 * fail-closed fallback whenever a user-supplied threshold is missing, non-finite, or <= 1.
 */
export const DEFAULT_ACCEPT_PX_THRESHOLD = 5;

/**
 * Longest `searchID` we accept on the pubsub search path.
 *
 * The ID is echoed into the response and kept in the dedup map for the whole dedup
 * window, so its length is attacker-controlled memory held on our side. Our own IDs are
 * `randomUUID()` (36 chars); the slack covers a peer using some other unique-ID scheme.
 * Without a bound a single peer can park hundreds of kilobytes per query — deduplication
 * cannot stop it, since a fresh ID per request is what makes the entries unique.
 */
export const MAX_SEARCH_ID_LENGTH = 64;

/**
 * Longest search query we accept, on EVERY path that takes one.
 *
 * A query is lowercased once and then substring-matched against the id and the name of
 * every advertised LISH, so its length is multiplied by the size of the catalog. The
 * bound lived only on the pubsub path, which left the unicast `getLishs` request free to
 * carry a string up to the whole protocol frame limit for the same work. The UI never
 * sends anything remotely this long.
 */
export const MAX_SEARCH_QUERY_LENGTH = 256;

/**
 * Returns the pubsub topic name for a given lishnet/network ID.
 */
export function lishTopic(networkID: string): string {
	return `${LISH_TOPIC_PREFIX}${networkID}`;
}

/**
 * Normalise a user-supplied list of trusted PX peer IDs into a deduplicated Set.
 * Non-string entries and empty strings are discarded, surrounding whitespace is trimmed.
 * Centralised so the libp2p config builder and the ingress filter cannot drift apart.
 */
export function normalizeTrustedPeerIds(raw: unknown): Set<string> {
	if (!Array.isArray(raw)) return new Set();
	return new Set(
		raw
			.filter((p): p is string => typeof p === 'string')
			.map(p => p.trim())
			.filter(Boolean)
	);
}

/** Result of parsing a user-supplied acceptPXThreshold: the effective value, whether the raw input was unsafe, and the raw input echoed back. */
export interface IAcceptPXThreshold {
	value: number;
	unsafe: boolean;
	raw: unknown;
}

/**
 * Parse a user-supplied acceptPXThreshold. Returns the effective threshold and whether the
 * raw value was unsafe (non-finite, non-number, or <= 1). The effective threshold is always
 * a safe positive number; callers may warn on `unsafe === true`.
 */
export function parseAcceptPXThreshold(raw: unknown): IAcceptPXThreshold {
	const isValid = typeof raw === 'number' && Number.isFinite(raw);
	const candidate = isValid ? (raw as number) : DEFAULT_ACCEPT_PX_THRESHOLD;
	const unsafe = !isValid || candidate <= 1;
	return { value: unsafe ? DEFAULT_ACCEPT_PX_THRESHOLD : candidate, unsafe, raw };
}

/**
 * Longest frame a peer may send us unasked — requests and the unicast `announceHave` /
 * `searchResult` notifications all arrive through one decoder, and the kind of a message is
 * known only after it is read, so one cap covers them. Sized for a HAVE snapshot of about
 * 500 000 chunk checksums; a larger announcement is refused by its sender instead of cut.
 */
export const MAX_INBOUND_MESSAGE_SIZE: number = 32 * 1024 * 1024;

/** Longest reply to a `getLishs` list request. */
export const MAX_LIST_RESPONSE_SIZE: number = 4 * 1024 * 1024;

/** Longest acknowledgement of a notification (or error reply to one). */
export const MAX_ACK_RESPONSE_SIZE: number = 4 * 1024;

/**
 * Upper bound on chunk requests pipelined to one peer, whatever `network.chunkWindowBytes` allows:
 * small chunks would otherwise mean hundreds of requests queued on one stream.
 * ponytail: fixed window and cap; an adaptive window driven by measured RTT and rate is the
 * upgrade path if a fixed one proves too small on slow or long links.
 */
export const CHUNK_WINDOW_MAX_REQUESTS = 32;

/**
 * A chunk a read is blocked on, asked of one peer this long ago and still not here, is asked of a
 * second peer too; the first answer wins. A peer that went silent (packets dropped, no reset) would
 * otherwise hold the player until the request timeout, though another holder is idle.
 */
export const BLOCKED_CHUNK_SECOND_ASK_MS = 3000;

/**
 * Bytes at the start and at the end of each file that a download fetches before the rest. A player
 * reads both before the first picture (the index of an MP4 written in one pass, the cues and tags
 * of a Matroska file), so a peer still downloading can already serve the opening of a file.
 */
export const EDGE_BYTES: number = 2 * 1024 * 1024;
