import { CodedError, ErrorCodes } from './errors.ts';
import { formatUntrustedValue } from './untrusted-value.ts';
import { MAX_MANIFEST_DESCRIPTION_BYTES, MAX_MANIFEST_ID_BYTES, MAX_MANIFEST_NAME_BYTES, checkChecksum, checkEntryPath, checkEntryTree, checkTextField } from './manifest-limits.ts';
import { formatBytes } from './utils.ts';
import { LISH_FORMAT_VERSION, isSignedLISH, validateSignedLISHShape } from './lish-signature.ts';
export type LISHid = string;
export type ChunkID = string;
export const SUPPORTED_ALGOS = ['sha256', 'sha384', 'sha512', 'sha512-256', 'sha3-256', 'sha3-384', 'sha3-512', 'blake2b256', 'blake2b512', 'blake2s256'] as const;
export type HashAlgorithm = (typeof SUPPORTED_ALGOS)[number];
export const DEFAULT_ALGO: HashAlgorithm = 'sha256';
export const DEFAULT_CHUNK_SIZE: number = 1024 * 1024;

/**
 * A chunk travels as one message together with its envelope (type tag, LISH id, chunk id,
 * msgpack framing), so the message-size limit must stay this far above the chunk-size limit.
 */
export const MESSAGE_SIZE_HEADROOM: number = 1024 * 1024;

/** Smallest message limit that can still carry a chunk of the given size. */
export function minMessageSizeFor(maxChunkSize: number): number {
	return maxChunkSize + MESSAGE_SIZE_HEADROOM;
}

/**
 * Render an "actual > limit" size pair for an error detail. formatBytes rounds, so a value
 * one byte over the limit would print as "1 MB > 1 MB"; when both sides collapse to the same
 * text, fall back to raw bytes so the message still tells the user something.
 */
export function formatSizeOverLimit(actual: number, limit: number): string {
	const a = formatBytes(actual);
	const l = formatBytes(limit);
	return a === l ? `${actual} B > ${limit} B` : `${a} > ${l}`;
}

/** Throw `LISH_INVALID_MANIFEST` for a format version this code does not read; an absent version is the original format. */
export function checkManifestVersion(lish: Pick<ILISH, 'version'>): void {
	// A newer format may change what its fields mean, so it is refused rather than read as this one.
	if (lish.version !== undefined && (!Number.isSafeInteger(lish.version) || lish.version < 1 || lish.version > LISH_FORMAT_VERSION)) throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, `unsupported manifest version ${formatUntrustedValue(lish.version)}`);
}

/**
 * Validate chunkSize bounds and manifest consistency.
 * Throws CodedError on the first violation.
 *
 * Rules:
 *  - chunkSize must be a positive number not exceeding maxChunkSize
 *  - for every file: checksums.length must equal ceil(size / chunkSize)
 *    (zero-size files have zero checksums)
 */
export function validateLISHStructure(lish: ILISH, maxChunkSize: number): void {
	// `lish` may come straight off the wire from an untrusted peer — reject malformed shapes with
	// a coded error rather than letting a raw property access throw a native TypeError.
	if (!lish || typeof lish !== 'object') throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, 'manifest is not an object');
	checkManifestVersion(lish);
	checkTextField('id', lish.id, MAX_MANIFEST_ID_BYTES, true);
	checkTextField('name', lish.name, MAX_MANIFEST_NAME_BYTES, false);
	checkTextField('description', lish.description, MAX_MANIFEST_DESCRIPTION_BYTES, false);
	if (typeof lish.chunkSize !== 'number' || !Number.isInteger(lish.chunkSize) || lish.chunkSize <= 0) throw new CodedError(ErrorCodes.LISH_INVALID_CHUNK_SIZE, formatUntrustedValue(lish.chunkSize));
	if (lish.chunkSize > maxChunkSize) throw new CodedError(ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE, formatSizeOverLimit(lish.chunkSize, maxChunkSize));
	// An unsupported checksumAlgo would later crash `new Bun.CryptoHasher(algo)` during
	// download/verify — reject the peer manifest here instead, matching validateImportedLISH.
	if (typeof lish.checksumAlgo !== 'string' || !(SUPPORTED_ALGOS as readonly string[]).includes(lish.checksumAlgo)) throw new CodedError(ErrorCodes.LISH_UNSUPPORTED_CHECKSUM, formatUntrustedValue(lish.checksumAlgo));
	// Optional arrays get the same presence check as `files`: a truthy non-array
	// (e.g. `directories: {}`) would crash downstream for..of iteration in
	// dataServer.add with a raw TypeError instead of a coded rejection.
	if (lish.directories !== undefined && !Array.isArray(lish.directories)) throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, 'directories is not an array');
	for (const dir of lish.directories ?? []) {
		if (!dir || typeof dir !== 'object') throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, 'directory entry is not an object');
		checkEntryPath('directory', dir.path);
	}
	// Presence check, not truthiness: `files: null` (or any other falsy non-array) is a
	// malformed manifest, only a genuinely absent field means metadata-only.
	if (lish.files !== undefined) {
		if (!Array.isArray(lish.files)) throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, 'files is not an array');
		let totalSize = 0;
		for (const file of lish.files) {
			if (!file || typeof file !== 'object') throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, 'file entry is not an object');
			// path must be a string — a non-string (e.g. {}) would blow up the SQLite bind
			// in dataServer.add with a raw error instead of a coded peer rejection.
			checkEntryPath('file', file.path);
			// Explicit size validation — the checksum-count equation alone lets adversarial
			// sizes through (e.g. size -5 with 0 checksums: ceil(-5/cs) is -0 and 0 !== -0 is
			// false) and a float size makes every chunk "wrong length", banning honest peers.
			if (typeof file.size !== 'number' || !Number.isInteger(file.size) || file.size < 0) throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, `${formatUntrustedValue(file.path)}: invalid size ${formatUntrustedValue(file.size)}`);
			const expected = file.size === 0 ? 0 : Math.ceil(file.size / lish.chunkSize);
			if (!Array.isArray(file.checksums) || file.checksums.length !== expected) {
				const got = Array.isArray(file.checksums) ? file.checksums.length : 'invalid';
				throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, `${formatUntrustedValue(file.path)}: expected ${expected} checksums for size ${file.size} / chunkSize ${lish.chunkSize}, got ${got}`);
			}
			// Each checksum must be a string too — the download path compares it to a hex
			// digest and the DB binds it; a non-string entry would corrupt both.
			for (const cs of file.checksums) checkChecksum(file.path, cs);
			// Checked before adding, so the sum never passes the safe range on its way there.
			if (file.size > Number.MAX_SAFE_INTEGER - totalSize) throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, 'total size is not a safe integer');
			totalSize += file.size;
		}
		// A checksum names exact content, so every slot sharing it must expect the same byte
		// length — otherwise one verified payload cannot satisfy all its slots and the
		// duplicate-slot write path would write a full chunk past a shorter file tail. Only a
		// file's short last chunk can differ from chunkSize, so tracking those keeps this
		// O(#files) in memory.
		const shortLast = new Map<string, number>();
		for (const file of lish.files) {
			const rem = file.size % lish.chunkSize;
			if (file.size > 0 && rem !== 0) {
				const cs = file.checksums[file.checksums.length - 1]!;
				const prev = shortLast.get(cs);
				if (prev !== undefined && prev !== rem) throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, `${formatUntrustedValue(file.path)}: duplicate checksum with conflicting chunk lengths (${prev} vs ${rem})`);
				shortLast.set(cs, rem);
			}
		}
		if (shortLast.size > 0) {
			for (const file of lish.files) {
				const rem = file.size % lish.chunkSize;
				const shortLastIdx = file.size > 0 && rem !== 0 ? file.checksums.length - 1 : -1;
				for (let i = 0; i < file.checksums.length; i++) {
					if (i === shortLastIdx) continue; // consistency of short last chunks verified above
					const shortLen = shortLast.get(file.checksums[i]!);
					if (shortLen !== undefined) throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, `${formatUntrustedValue(file.path)}: duplicate checksum with conflicting chunk lengths (${shortLen} vs ${lish.chunkSize})`);
				}
			}
		}
	}
	checkEntryTree(lish.directories ?? [], lish.files ?? []);
	// Unsigned manifests keep today's lenient metadata rules; a signature additionally needs a
	// closed, round-trip-stable shape or it would stop verifying after storage.
	if (isSignedLISH(lish)) validateSignedLISHShape(lish);
}

/**
 * Exact byte length of a single chunk as fixed by the manifest.
 * The last chunk of a file may be shorter than `chunkSize`. Returns -1 when the length
 * cannot be determined (no file metadata, invalid chunkSize/size, or out-of-range indices).
 */
export function expectedChunkLength(lish: ILISH, fileIndex: number, chunkIndex: number): number {
	if (!lish.files || fileIndex < 0 || fileIndex >= lish.files.length) return -1;
	if (typeof lish.chunkSize !== 'number' || !Number.isFinite(lish.chunkSize) || lish.chunkSize <= 0) return -1;
	const size = lish.files[fileIndex]!.size;
	if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) return -1;
	const numChunks = size === 0 ? 0 : Math.ceil(size / lish.chunkSize);
	if (chunkIndex < 0 || chunkIndex >= numChunks) return -1;
	return Math.min(lish.chunkSize, size - chunkIndex * lish.chunkSize);
}

/**
 * True for a LISH that lists nothing: no files and no directories. That is a placeholder
 * still waiting for its real manifest; one holding only directories is complete as it stands.
 */
export function isMetadataOnly(lish: ILISH): boolean {
	return !lish.files?.length && !lish.directories?.length;
}

export interface ILISH {
	/** Manifest format version ({@link LISH_FORMAT_VERSION}); required when signed, absent in manifests made before it existed. */
	version?: number;
	id: string;
	name?: string | undefined;
	description?: string | undefined;
	created: string;
	chunkSize: number;
	checksumAlgo: HashAlgorithm;
	directories?: IDirectoryEntry[];
	files?: IFileEntry[];
	/** Peer ID of the node that signed the manifest; present only together with `signature`. */
	publisher?: string;
	/** Random value (128 bits, base64url) a signed manifest's `id` is derived from together with `publisher`. */
	nonce?: string;
	/** Ed25519 signature (base64url) over {@link signedManifestBytes}. */
	signature?: string;
}
/**
 * What checking a manifest's signature found. An unsigned manifest has only `signed: false`;
 * the other two are judged on their own, so a manifest can fail one or both.
 */
export interface LISHChecks {
	/** The manifest carries a publisher and a signature. */
	signed: boolean;
	/** The signature is the publisher's, over this exact manifest. */
	signatureValid?: boolean | undefined;
	/** The ID is the one the publisher and the nonce derive. */
	idMatchesPublisher?: boolean | undefined;
}

/** A LISH counts as verified only when every check passed. */
export function isVerifiedLISH(checks: LISHChecks | undefined): boolean {
	return checks !== undefined && checks.signed && checks.signatureValid === true && checks.idMatchesPublisher === true;
}

/** Codes a backend answers with when a LISH someone is adding is not verified and the user has not agreed yet. */
export const UNVERIFIED_LISH_CODES = ['LISH_UNSIGNED', 'LISH_INVALID_SIGNATURE', 'LISH_ID_MISMATCH'] as const;
export type UnverifiedLISHCode = (typeof UNVERIFIED_LISH_CODES)[number];

/** What such an answer carries in its `detail`, as JSON. */
export interface UnverifiedLISH {
	checks: LISHChecks;
	/** Handle of the manifest the backend keeps until the user answers; absent when it keeps none. */
	token?: string | undefined;
	/** Publisher the manifest names; not verified. */
	publisher?: string | undefined;
}

/** Read {@link UnverifiedLISH} from an error of one of {@link UNVERIFIED_LISH_CODES}; `null` for any other error. */
export function unverifiedLISHFromError(error: unknown): (UnverifiedLISH & { code: UnverifiedLISHCode }) | null {
	const { code, detail } = (error ?? {}) as { code?: unknown; detail?: unknown };
	if (typeof code !== 'string' || !(UNVERIFIED_LISH_CODES as readonly string[]).includes(code) || typeof detail !== 'string') return null;
	try {
		const parsed = JSON.parse(detail) as UnverifiedLISH;
		if (!parsed || typeof parsed !== 'object' || typeof parsed.checks?.signed !== 'boolean') return null;
		return { ...parsed, code: code as UnverifiedLISHCode };
	} catch {
		// The same codes also come with a plain text detail, from a manifest no user was asked about.
		return null;
	}
}

// Extended interface for LISHs stored locally in the app (lishs.json)
export interface IStoredLISH extends ILISH {
	directory?: string;
	// Target directory where the LISH should be moved after download completes.
	// Only set while downloading into temp; cleared once moved to final.
	finalDirectory?: string;
	chunks?: string[];
}
export interface IDirectoryEntry {
	path: string;
	permissions?: string;
	modified?: string;
	created?: string;
}
export interface IFileEntry {
	path: string;
	size: number;
	permissions?: string;
	modified?: string;
	created?: string;
	checksums: string[];
}
// Summary for the download list table (lightweight, no files/chunks)
export type LISHSortField = 'created' | 'name' | 'totalSize' | 'fileCount';
export type SortOrder = 'asc' | 'desc';
/** What is wrong with the data of a LISH on the disk: something is gone, something else is there, such as a file with another size, which a download would write over, or a link in the place of a folder, which the backend does not follow, or something cannot be looked at. */
export type DiskFault = 'missing' | 'changed' | 'unreadable';

export interface ILISHSummary {
	id: string;
	name?: string | undefined;
	description?: string | undefined;
	created: string;
	totalSize: number;
	fileCount: number;
	directoryCount: number;
	verifiedChunks: number;
	totalChunks: number;
	totalUploadedBytes: number;
	totalDownloadedBytes: number;
	errorCode?: string | undefined;
	errorDetail?: string | undefined;
	/** Verified publisher of a signed manifest. */
	publisher?: string | undefined;
	/** Where the data are moved to once they are all here. Absent when they are in their place. */
	finalDirectory?: string | undefined;
	/** Set when the disk does not have the files and folders as listed; while chunks are missing, not for 'missing'. Told only when `checkDisk` was asked for. */
	diskFault?: DiskFault | undefined;
}
// Detail for the download detail view (files without checksums, no chunks)
export interface ILISHDetailFile {
	path: string;
	size: number;
	permissions?: string | undefined;
	modified?: string | undefined;
	created?: string | undefined;
	verifiedChunks: number;
	totalChunks: number;
}
export interface ILISHDetail {
	id: string;
	name?: string | undefined;
	description?: string | undefined;
	created: string;
	chunkSize: number;
	checksumAlgo: HashAlgorithm;
	totalSize: number;
	fileCount: number;
	directoryCount: number;
	directory?: string | undefined;
	/** Where the data are moved once downloaded; not set when they are in their place. */
	finalDirectory?: string | undefined;
	files: ILISHDetailFile[];
	directories: IDirectoryEntry[];
	verifiedChunks: number;
	totalChunks: number;
	totalUploadedBytes: number;
	totalDownloadedBytes: number;
	/** Verified publisher of a signed manifest. */
	publisher?: string | undefined;
	/** What checking the manifest's signature found. */
	checks: LISHChecks;
	/** Set when the disk does not have the files and folders as listed; while chunks are missing, not for 'missing'. Told only when `checkDisk` was asked for. */
	diskFault?: DiskFault | undefined;
}

// Result of `lishs.list`: the summaries plus the transient per-LISH activity sets.
export interface ILISHListResult {
	items: ILISHSummary[];
	verifying: string | null;
	pendingVerification: string[];
	moving: string[];
	uploadEnabled: string[];
	downloadEnabled: string[];
	/** Downloads that are not in `downloadEnabled` because they wait for a lishnet to be joined, or to go on once their data are moved or verified, not because they are paused. */
	waitingForNetwork: string[];
}
