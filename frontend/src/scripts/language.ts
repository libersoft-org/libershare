import { writable, derived, get } from 'svelte/store';
import { api } from './api.ts';
// Imported as well as re-exported: `export … from` forwards the names without binding them
// here, and this module uses both below.
import { type Language, languages } from './languages.ts';
export { type Language, languages };
export const currentLanguage = writable<string>('en');
const langCache: Record<string, any> = {}; // Cache for loaded language files
export const translations = writable<any>({}); // Store for current translations

// Helper function to get nested value from object by path
function getNestedValue(obj: any, path: string): string | undefined {
	const result = path.split('.').reduce((current, key) => current?.[key], obj);
	return typeof result === 'string' ? result : undefined;
}

// Reactive translation function - use as $t('common.back') or $t('key', { name: 'foo' }) in components
// Returns the translation value or '{key}' fallback if missing
// When vars are provided, replaces {placeholder} tokens with values
export const t = derived(translations, $translations => {
	return (key: string, vars?: Record<string, string>): string => {
		const text = getNestedValue($translations, key) ?? `{${key}}`;
		return vars ? text.replace(/\{(\w+)\}/g, (match, k) => vars[k] ?? match) : text;
	};
});

/**
 * Build a language-change handler that guards against stale fetches.
 *
 * `currentLanguage.subscribe` fires for every value the store takes. When the
 * value changes faster than `loadLanguage()` can resolve (e.g. module-load
 * default → browser language → backend setting on startup), older fetches may
 * resolve last and stomp the translations selected by the latest value. The
 * `pendingLangID` guard captures the most recent target; if a fetch resolves
 * for a target that is no longer current, its result is discarded.
 */
export function createTranslationLoader(loader: (langID: string) => Promise<any>, applyTranslations: (data: any) => void): (langID: string) => Promise<void> {
	let pendingLangID: string | null = null;
	return async (langID: string) => {
		pendingLangID = langID;
		const data = await loader(langID);
		if (pendingLangID !== langID) return;
		applyTranslations(data);
	};
}

// Initialize and update translations when language changes. Skipped under
// non-browser runtimes (e.g. unit-test imports via `bun test`) so loaders
// don't fire against an unavailable network.
if (typeof window !== 'undefined') {
	currentLanguage.subscribe(createTranslationLoader(loadLanguage, data => translations.set(data)));
	initLanguage();
}

function initLanguage(): void {
	const browserLang = navigator.language?.split('-')[0];
	const initialLang = browserLang && languages.some(l => l.id === browserLang) ? browserLang : 'en';
	currentLanguage.set(initialLang);
}

// Load language file
async function loadLanguage(langID: string): Promise<any> {
	if (langCache[langID]) return langCache[langID];
	try {
		const response = await fetch(`/langs/${langID}.json`);
		const data = await response.json();
		langCache[langID] = data;
		return data;
	} catch (error) {
		console.error(`Failed to load language ${langID}:`, error);
		return {};
	}
}

export function setLanguage(languageID: string): void {
	currentLanguage.set(languageID);
	api.settings.set('language', languageID).catch((err: unknown) => console.error('[Language] Error saving:', err));
}

export function getLanguage(id: string): Language | undefined {
	return languages.find(lang => lang.id === id);
}

// Get flag URL for a language
export function getFlagURL(langID: string): string {
	const lang = getLanguage(langID);
	const flagCode = lang?.flag ?? langID;
	return `/flags/${flagCode}.svg`;
}

// Function for translations outside components - use as tt('common.back') or tt('key', { name: 'foo' })
export function tt(key: string, vars?: Record<string, string>): string {
	const current = get(translations);
	const text = getNestedValue(current, key) ?? `{${key}}`;
	return vars ? text.replace(/\{(\w+)\}/g, (match, k) => vars[k] ?? match) : text;
}

// Helper to append optional detail to a message: withDetail("Failed", error) → "Failed: error"
export function withDetail(message: string, detail?: string | null): string {
	return detail ? `${message}: ${detail}` : message;
}

// Maps backend error codes to translation key paths in the language files.
const errorCodeKeys: Record<string, string> = {
	// LISH
	LISH_NOT_FOUND: 'lish.errorNotFound',
	NO_LISHS: 'lish.errorNoLISHs',
	DIRECTORY_EMPTY: 'lish.errorDirectoryEmpty',
	LISH_ALREADY_EXISTS: 'lish.errorAlreadyExists',
	INVALID_INPUT_TYPE: 'lish.errorInvalidInputType',
	LISH_INVALID_FORMAT: 'lish.errorInvalidFormat',
	LISH_MISSING_ID: 'lish.errorMissingID',
	LISH_MISSING_CREATED: 'lish.errorMissingCreated',
	LISH_INVALID_CHUNK_SIZE: 'lish.errorInvalidChunkSize',
	LISH_CHUNK_SIZE_TOO_LARGE: 'lish.errorChunkSizeTooLarge',
	LISH_INVALID_MANIFEST: 'lish.errorInvalidManifest',
	LISH_INVALID_SIGNATURE: 'lish.errorInvalidSignature',
	LISH_PUBLISHER_MISMATCH: 'lish.errorPublisherMismatch',
	LISH_ID_CONFLICT: 'lish.errorIDConflict',
	LISH_ID_STORED_CONFLICT: 'lish.errorIDStoredConflict',
	CATALOG_NOT_FOUND: 'library.error.notFound',
	CATALOG_NOT_LOADED: 'library.error.notLoaded',
	CATALOG_NOT_ALLOWED: 'library.error.notAllowed',
	CATALOG_ITEM_EXISTS: 'library.error.itemExists',
	CATALOG_ID_USED: 'library.error.idUsed',
	CATALOG_SIGNATURE_REMOVED: 'library.error.signatureRemoved',
	CATALOG_ITEM_NOT_FOUND: 'library.error.itemNotFound',
	CATALOG_FULL: 'library.error.full',
	CATALOG_LOCKED: 'library.error.locked',
	CATALOG_IMAGE_INVALID: 'library.error.imageInvalid',
	CATALOG_IMAGE_NOT_FOUND: 'library.error.imageNotFound',
	CATALOG_IMAGE_UNSUPPORTED: 'library.error.imageUnsupported',
	CATALOG_CATEGORY_NOT_FOUND: 'library.error.categoryNotFound',
	CATALOG_NO_REPORT_RECIPIENT: 'library.error.noReportRecipient',
	CATALOG_REPORT_QUEUE_FULL: 'library.error.reportQueueFull',
	LISH_ID_MISMATCH: 'lish.errorIDMismatch',
	LISH_UNSIGNED: 'lish.errorUnsigned',
	LISH_CONFIRMATION_EXPIRED: 'lish.errorConfirmationExpired',
	LISH_SIGNING_UNSUPPORTED_KEY: 'lish.errorSigningUnsupportedKey',
	LISH_SIGNING_UNSUPPORTED_SERVER: 'lish.errorSigningUnsupportedServer',
	LISH_UNSAFE_PATH: 'lish.errorUnsafePath',
	LISH_UNSUPPORTED_CHECKSUM: 'lish.errorUnsupportedChecksum',
	LISH_UNEXPECTED_ARRAY: 'lish.errorUnexpectedArray',
	PATH_ACCESS_DENIED: 'lish.errorPathAccessDenied',
	INVALID_FILE_INDEX: 'lish.errorInvalidFileIndex',
	IO_NOT_FOUND: 'lish.errorIONotFound',
	DISK_FULL: 'lish.errorDiskFull',
	DISK_SPACE_UNAVAILABLE: 'lish.errorDiskSpaceUnavailable',
	DIRECTORY_ACCESS_DENIED: 'lish.errorDirectoryAccessDenied',
	DOWNLOADER_NOT_INITIALIZED: 'lish.errorDownloaderNotInitialized',
	DOWNLOAD_ERROR: 'lish.errorDownload',
	DOWNLOAD_CHUNK_EXCEEDS_BUDGET: 'lish.errorChunkExceedsBudget',
	// Network → settings.lishNetwork
	NETWORK_NOT_FOUND: 'settings.lishNetwork.errorNotFound',
	NO_NETWORKS: 'settings.lishNetwork.errorNoNetworks',
	NETWORK_NOT_JOINED: 'settings.lishNetwork.errorNotJoined',
	NETWORK_NOT_RUNNING: 'settings.lishNetwork.errorNotRunning',
	NETWORK_INVALID: 'settings.lishNetwork.errorInvalid',
	NETWORK_ID_MISMATCH: 'settings.lishNetwork.errorIDMismatch',
	NETWORK_SIGNATURE_INVALID: 'settings.lishNetwork.errorSignatureInvalid',
	NETWORK_NOT_OWNER: 'settings.lishNetwork.errorNotOwner',
	NETWORK_DEFINITION_CONFLICT: 'settings.lishNetwork.errorDefinitionConflict',
	NETWORK_DEFINITION_OLDER: 'settings.lishNetwork.errorDefinitionOlder',
	NO_VALID_NETWORKS: 'settings.lishNetwork.errorNoValidNetworks',
	NETWORK_NOT_STARTED: 'settings.lishNetwork.errorNotStarted',
	NETWORK_PORT_IN_USE: 'settings.lishNetwork.errorPortInUse',
	// Host network configuration → settings.network
	NETCONFIG_INVALID: 'settings.network.errorInvalid',
	NETCONFIG_UNSUPPORTED: 'settings.network.errorUnsupported',
	NETCONFIG_FAILED: 'settings.network.errorFailed',
	NETCONFIG_STALE: 'settings.network.errorStale',
	NETCONFIG_BUSY: 'settings.systemMutation.busy',
	SYSTEM_TIME_BUSY: 'settings.systemMutation.busy',
	PEER_UNREACHABLE: 'network.errorUnreachable',
	PEER_LISH_NOT_SHARED: 'network.errorLishNotShared',
	PEER_CHUNK_NOT_FOUND: 'network.errorChunkNotFound',
	PEER_BUSY: 'network.errorBusy',
	PEER_IO_ERROR: 'network.errorIO',
	PEER_INVALID_REQUEST: 'network.errorInvalidRequest',
	SEARCH_QUERY_TOO_LONG: 'network.errorSearchQueryTooLong',
	PEER_LISTING_NOT_AUTHORIZED: 'network.errorListingNotAuthorized',
	PEER_LIST_TOO_LARGE: 'network.errorListTooLarge',
	PEER_MANIFEST_TOO_LARGE: 'network.errorManifestTooLarge',
	// Server → common
	PARSE_ERROR: 'common.errorParseError',
	METHOD_REQUIRED: 'common.errorMethodRequired',
	UNKNOWN_METHOD: 'common.errorUnknownMethod',
	INTERNAL_ERROR: 'common.errorInternal',
	// Common
	INVALID_JSON: 'common.errorInvalidJSON',
	INVALID_SETTINGS_BACKUP: 'settings.backup.errorInvalidFormat',
	SETTINGS_CHUNK_WINDOW_EXCEEDS_BUDGET: 'settings.download.errorChunkWindowExceedsBudget',
	INVALID_IDENTITY_BACKUP: 'settings.identity.errorInvalidFormat',
	MISSING_PARAMETER: 'common.errorMissingParameter',
	UNSUPPORTED_COMPRESSION: 'common.errorUnsupportedCompression',
	UNSUPPORTED_DECOMPRESSION: 'common.errorUnsupportedDecompression',
	AMBIGUOUS_DEFLATE: 'common.errorAmbiguousDeflate',
	DECOMPRESSED_TOO_LARGE: 'common.errorDecompressedTooLarge',
	MESSAGE_TOO_LARGE: 'common.errorMessageTooLarge',
	HTTP_ERROR: 'common.errorHTTP',
	RESPONSE_TOO_LARGE: 'common.errorResponseTooLarge',
	INVALID_SIZE_FORMAT: 'common.errorInvalidSizeFormat',
	UPLOAD_TOO_LARGE: 'common.errorUploadTooLarge',
	UPLOAD_NOT_FOUND: 'common.errorUploadNotFound',
	TOO_MANY_UPLOADS: 'common.errorTooManyUploads',
	UPLOAD_INVALID_CHUNK: 'common.errorUploadInvalidChunk',
	UPLOAD_CHUNK_TOO_LARGE: 'common.errorUploadChunkTooLarge',
	UPLOAD_BUSY: 'common.errorUploadBusy',
	UPLOAD_QUOTA_EXCEEDED: 'common.errorUploadQuotaExceeded',
	UPLOAD_CLEANUP_PENDING: 'common.errorUploadCleanupPending',
	IMPORT_BUSY: 'common.errorImportBusy',
	CLIENT_DISCONNECTED: 'common.errorClientDisconnected',
	REQUEST_TIMEOUT: 'common.errorRequestTimeout',
	// Filesystem (FileBrowser) → fileBrowser
	FS_NOT_FOUND: 'fileBrowser.errorNotFound',
	FS_ACCESS_DENIED: 'fileBrowser.errorAccessDenied',
	FS_NOT_PERMITTED: 'fileBrowser.errorNotPermitted',
	FS_ALREADY_EXISTS: 'fileBrowser.errorAlreadyExists',
	FS_NOT_EMPTY: 'fileBrowser.errorNotEmpty',
	FS_IS_DIRECTORY: 'fileBrowser.errorIsDirectory',
	FS_NOT_DIRECTORY: 'fileBrowser.errorNotDirectory',
	FS_BUSY: 'fileBrowser.errorBusy',
	FS_FILE_CHANGED: 'fileBrowser.errorFileChanged',
	FS_MOVE_UNSUPPORTED: 'fileBrowser.errorMoveUnsupported',
	FS_NO_SPACE: 'fileBrowser.errorNoSpace',
	FS_READ_ONLY: 'fileBrowser.errorReadOnly',
	FS_NAME_TOO_LONG: 'fileBrowser.errorNameTooLong',
	FS_TOO_MANY_OPEN: 'fileBrowser.errorTooManyOpen',
	FS_INVALID: 'fileBrowser.errorInvalid',
	FS_CROSS_DEVICE: 'fileBrowser.errorCrossDevice',
	FS_NOT_SUPPORTED: 'fileBrowser.errorNotSupported',
	FS_IO: 'fileBrowser.errorIO',
	FS_TOO_MANY_LINKS: 'fileBrowser.errorTooManyLinks',
	FS_FILE_TOO_LARGE: 'fileBrowser.errorFileTooLarge',
	FS_TIMEOUT: 'fileBrowser.errorTimeout',
	FS_ERROR: 'fileBrowser.errorGeneric',
};

/**
 * Translate a backend error to a localized message.
 * The error object carries `code` (error code string) and optionally `detail`.
 * Looks up the categorized translation key via errorCodeKeys and interpolates {detail}.
 * Falls back to the raw error message if no translation is found.
 */
export function translateError(err: unknown): string {
	if (!(err instanceof Error)) return String(err);
	const code: string | undefined = (err as any).code;
	const detail: string | undefined = (err as any).detail;
	if (!code) return err.message;
	return translateErrorCode(code, detail);
}

/**
 * Translate a backend error code with its optional detail, the form in which transfer events and
 * the download list carry an error. Falls back to `CODE: detail` when the code has no translation.
 */
export function translateErrorCode(code: string, detail?: string | null): string {
	const key = errorCodeKeys[code];
	const translated = key ? getNestedValue(get(translations), key) : undefined;
	if (!translated) return detail ? `${code}: ${detail}` : code;
	// A function, not the string itself: a path may contain `$&` or `$1`, which replace() would expand.
	return detail ? translated.replace(/\{detail\}/g, () => detail) : translated.replace(/:\s*\{detail\}/, '');
}
