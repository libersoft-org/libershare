// Error codes sent from backend to frontend.
// Frontend translates these to localized messages via the language system.

const errorCodes = [
	// RPC / Server
	'PARSE_ERROR',
	'METHOD_REQUIRED',
	'UNKNOWN_METHOD',
	'REQUEST_TIMEOUT',

	// LISH
	'LISH_NOT_FOUND',
	'NO_LISHS',
	'DIRECTORY_EMPTY',
	'LISH_ALREADY_EXISTS',
	'INVALID_INPUT_TYPE',
	'LISH_INVALID_FORMAT',
	'LISH_MISSING_ID',
	'LISH_MISSING_CREATED',
	'LISH_INVALID_CHUNK_SIZE',
	'LISH_CHUNK_SIZE_TOO_LARGE',
	'LISH_INVALID_MANIFEST',
	'LISH_UNSAFE_PATH',
	// The .lish file shown in a preview was rewritten before a part of it was read on request.
	'LISH_FILE_CHANGED',
	'LISH_UNSUPPORTED_CHECKSUM',
	'LISH_UNEXPECTED_ARRAY',
	'LISH_CREATE_CANCELLED',
	'LISH_INVALID_SIGNATURE',
	'LISH_PUBLISHER_MISMATCH',
	// This LISH ID was already used here with another manifest (on this node outside any library,
	// or in this network's library); an ID never carries other content there, not even after a delete.
	'LISH_ID_CONFLICT',
	// A LISH with this ID is stored on this node with other content; one ID holds one LISH.
	'LISH_ID_STORED_CONFLICT',
	'LISH_ID_MISMATCH',
	'LISH_UNSIGNED',
	'LISH_CONFIRMATION_EXPIRED',
	'LISH_SIGNING_UNSUPPORTED_KEY',
	'LISH_SIGNING_UNSUPPORTED_SERVER',
	'PATH_ACCESS_DENIED',
	'INVALID_FILE_INDEX',
	// Longer than every responder will accept, so it is refused where the user can be told
	// why rather than coming back as an empty result from each peer in turn.
	'SEARCH_QUERY_TOO_LONG',

	// Network
	'NETWORK_NOT_FOUND',
	'NO_NETWORKS',
	'NETWORK_NOT_JOINED',
	'NETWORK_NOT_RUNNING',
	'NETWORK_INVALID',
	'NO_VALID_NETWORKS',
	'NETWORK_NOT_STARTED',
	'NETWORK_PORT_IN_USE',
	// The network ID does not follow from the definition's owner and salt.
	'NETWORK_ID_MISMATCH',
	// The definition is not signed by its owner, or not over these exact contents.
	'NETWORK_SIGNATURE_INVALID',
	// Only the owner can sign a new version of a network definition.
	'NETWORK_NOT_OWNER',
	// The owner signed two different definitions with the same version number.
	'NETWORK_DEFINITION_CONFLICT',
	// The definition is older than the one this node already has.
	'NETWORK_DEFINITION_OLDER',

	// Host network configuration (Settings -> Network). Distinct from the LISH
	// network codes above: these are about the operating system's own interfaces.
	'NETCONFIG_INVALID',
	'NETCONFIG_UNSUPPORTED',
	'NETCONFIG_FAILED',
	'NETCONFIG_STALE',
	'NETCONFIG_BUSY',
	'SYSTEM_TIME_BUSY',

	// Peers — codes prefixed PEER_ are remote-peer-scoped; the frontend peer
	// fallback (peerFallback.ts) treats them as retryable on the next peer.
	'PEER_UNREACHABLE',
	'PEER_LISH_NOT_SHARED',
	'PEER_CHUNK_NOT_FOUND',
	'PEER_BUSY',
	'PEER_IO_ERROR',
	'PEER_INVALID_REQUEST',
	// The peer requires a shared lishnet membership it cannot see yet. Distinct from an
	// empty listing on purpose: "I have nothing for you" is final, this one is a state
	// both sides are still converging on, so the caller may ask again.
	'PEER_LISTING_NOT_AUTHORIZED',
	'PEER_LIST_TOO_LARGE',
	'PEER_MANIFEST_TOO_LARGE',

	// Catalog (shared network library)
	'CATALOG_INVALID_EVENT',
	'CATALOG_INVALID_SIGNATURE',
	// The network has no catalog on this node: unknown, untrusted or not joined.
	'CATALOG_NOT_FOUND',
	// Writes wait until the whole log of at least one peer is loaded and was compared recently.
	'CATALOG_NOT_LOADED',
	// None of this node's live roles allows the change (or the change would be invalid in the replay).
	'CATALOG_NOT_ALLOWED',
	// An item with this LISH ID is already in the library.
	'CATALOG_ITEM_EXISTS',
	// This LISH ID was used for another manifest; an ID never carries other content.
	'CATALOG_ID_USED',
	// The LISH is unsigned under an ID only signing makes: its signature was taken off, and a library takes no such copy.
	'CATALOG_SIGNATURE_REMOVED',
	'CATALOG_ITEM_NOT_FOUND',
	// The disk is below the catalog's free-space floor or the catalog reached its safety cap.
	'CATALOG_FULL',
	// The catalog hit a local limit and may miss revocations: its content is not served until it is unlocked or reset.
	'CATALOG_LOCKED',
	// An uploaded image is empty, too large or carries an invalid MIME type or dimensions.
	'CATALOG_IMAGE_INVALID',
	// No live item of the library refers to this image, or no peer delivered it intact.
	'CATALOG_IMAGE_NOT_FOUND',
	// An uploaded image is not PNG, JPEG, GIF, WebP or BMP by its bytes, the formats every WebView shows.
	'CATALOG_IMAGE_UNSUPPORTED',
	// The library has no live custom category with this ID.
	'CATALOG_CATEGORY_NOT_FOUND',
	// Nobody but this node holds a role that receives reports, so there is no one to send to.
	'CATALOG_NO_REPORT_RECIPIENT',
	// This node already sent as many undelivered reports as it may keep.
	'CATALOG_REPORT_QUEUE_FULL',

	// Downloader
	'DOWNLOADER_NOT_INITIALIZED',
	'DOWNLOAD_CANCELLED',
	'IO_NOT_FOUND',
	'DIRECTORY_ACCESS_DENIED',
	'DISK_FULL',
	'DISK_SPACE_UNAVAILABLE',

	// Filesystem (FileBrowser)
	'FS_NOT_FOUND',
	'FS_ACCESS_DENIED',
	'FS_NOT_PERMITTED',
	'FS_ALREADY_EXISTS',
	'FS_NOT_EMPTY',
	'FS_IS_DIRECTORY',
	'FS_NOT_DIRECTORY',
	'FS_BUSY',
	'FS_FILE_CHANGED',
	'FS_MOVE_UNSUPPORTED',
	'FS_NO_SPACE',
	'FS_READ_ONLY',
	'FS_NAME_TOO_LONG',
	'FS_TOO_MANY_OPEN',
	'FS_INVALID',
	'FS_CROSS_DEVICE',
	'FS_NOT_SUPPORTED',
	'FS_IO',
	'FS_TOO_MANY_LINKS',
	'FS_FILE_TOO_LARGE',
	'FS_TIMEOUT',
	'FS_ERROR',

	// Utils
	'INVALID_JSON',
	'INVALID_SETTINGS_BACKUP',
	'SETTINGS_SAVED_NOT_APPLIED',
	// The per-peer chunk window is larger than the in-flight budget shared by every download.
	'SETTINGS_CHUNK_WINDOW_EXCEEDS_BUDGET',
	'INVALID_IDENTITY_BACKUP',
	'MISSING_PARAMETER',
	'UNSUPPORTED_COMPRESSION',
	'UNSUPPORTED_DECOMPRESSION',
	'AMBIGUOUS_DEFLATE',
	'DECOMPRESSED_TOO_LARGE',
	'MESSAGE_TOO_LARGE',
	'HTTP_ERROR',
	'RESPONSE_TOO_LARGE',
	'INVALID_SIZE_FORMAT',

	// Upload
	'UPLOAD_TOO_LARGE',
	'UPLOAD_NOT_FOUND',
	'TOO_MANY_UPLOADS',
	'UPLOAD_INVALID_CHUNK',
	'UPLOAD_CHUNK_TOO_LARGE',
	'UPLOAD_BUSY',
	'UPLOAD_QUOTA_EXCEEDED',
	'UPLOAD_CLEANUP_PENDING',
	'IMPORT_BUSY',
	'CLIENT_DISCONNECTED',

	// Download events
	'DOWNLOAD_ERROR',
	// A chunk is larger than the whole in-flight budget, so it can never be requested.
	'DOWNLOAD_CHUNK_EXCEEDS_BUDGET',

	// Internal (catch-all for uncoded errors)
	'INTERNAL_ERROR',
] as const;

export type ErrorCode = (typeof errorCodes)[number];
export const ErrorCodes: { [K in ErrorCode]: K } = Object.fromEntries(errorCodes.map(c => [c, c])) as { [K in ErrorCode]: K };

/**
 * Error subclass carrying a machine-readable code and an optional detail string.
 * Backend throws these; the RPC layer serialises { error, detail? } on the wire.
 */
export class CodedError extends Error {
	readonly code: ErrorCode;
	readonly detail?: string | undefined;
	/** The error this one stands for, when it is reported under a different code. */
	declare readonly cause?: unknown;

	constructor(code: ErrorCode, detail?: string, options?: { cause?: unknown }) {
		super(detail ? `${code}: ${detail}` : code);
		if (options && 'cause' in options) Object.defineProperty(this, 'cause', { value: options.cause, enumerable: false, configurable: true, writable: true });
		this.code = code;
		this.detail = detail;
	}
}
