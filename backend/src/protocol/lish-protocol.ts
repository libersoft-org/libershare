import { decode as lpDecode } from 'it-length-prefixed';
import { encode as lpEncode } from 'it-length-prefixed';
import { ManifestAdmission, type ExpectedPublisher } from '../lish/manifest-admission.ts';
import { type Stream } from '@libp2p/interface';
import { type LISHid, type ChunkID, type ErrorCode, ErrorCodes, CodedError, validateLISHStructure, minMessageSizeFor, formatUntrustedValue } from '@shared';
import { DEFAULT_MAX_MESSAGE_SIZE, DEFAULT_MAX_CHUNK_SIZE, networkSetting } from '../settings.ts';
import { type DataServer } from '../lish/data-server.ts';
import { Uint8ArrayList } from 'uint8arraylist';
import { uploadLimiter } from './speed-limiter.ts';
import { ProgressThrottle } from './progress-throttle.ts';
import { isBusy } from '../api/busy.ts';
import { trace } from '../logger.ts';
import { registerUploadPeer, unregisterUploadPeer, recordUploadBytes, type ConnectionType } from './peer-tracker.ts';
import { encode as codecEncode, decode as codecDecode } from './codec.ts';
import { FrameEndedError, FrameReader } from './frame-reader.ts';
import { MAX_ACK_RESPONSE_SIZE, MAX_INBOUND_MESSAGE_SIZE, MAX_LIST_RESPONSE_SIZE, MAX_SEARCH_QUERY_LENGTH } from './constants.ts';
import { readRemoteError, type LISHOperation } from './lish-response.ts';
import { LISHListPages, receiveLISHList, type LISHListEntry, type LISHListRequest } from './lish-list-pages.ts';
export type { LISHListEntry } from './lish-list-pages.ts';
export const LISH_PROTOCOL = '/lish/0.0.1';

/**
 * Hard upper bound on a single P2P msgpack message size, in bytes. Read from
 * settings (`network.maxMessageSize`) at each use, so a settings change applies
 * to the next stream without a restart. A non-positive stored value would
 * reject every message, so the default stands in for it.
 */
export function getMaxMessageSize(): number {
	const size = networkSetting('maxMessageSize');
	const configured = typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : DEFAULT_MAX_MESSAGE_SIZE;
	// A message limit at or below the chunk limit would reject every chunk on arrival,
	// so the chunk limit wins and the message limit is lifted over it. Applied on the
	// read now that both are read live — there is no longer a write path to clamp.
	return Math.max(configured, minMessageSizeFor(getMaxChunkSize()));
}

/**
 * Maximum chunk size accepted in a manifest received from a peer, in bytes.
 * Mirrors the `network.maxChunkSize` bound enforced on locally created/imported LISHs so a
 * malicious or malformed manifest can't push an oversized chunk size into the app. Read live
 * on every manifest so settings changes take effect without a peer restart.
 */
export function getMaxChunkSize(): number {
	const size = networkSetting('maxChunkSize');
	return typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : DEFAULT_MAX_CHUNK_SIZE;
}

export type LISHRequest = LISHGetChunkRequest | LISHGetLishRequest | LISHGetLishsRequest | LISHAnnounceHaveRequest | LISHSearchResultRequest;
export interface LISHGetChunkRequest {
	type?: 'getChunk';
	lishID: LISHid;
	chunkID: ChunkID;
}
export interface LISHGetLishRequest {
	type: 'getLish';
	lishID: LISHid;
}
export interface LISHGetLishsRequest {
	type: 'getLishs';
	/**
	 * Optional case-insensitive substring filter applied server-side to each
	 * LISH's id and (if present) name. When omitted the responder returns its
	 * full advertised list — backward-compatible with peers that predate this
	 * field. Used by the unicast fallback in `api/search.ts` so a search can
	 * succeed even when the gossipsub subscriber set has not yet propagated
	 * to a freshly-discovered peer (e.g. one just dialed via mDNS).
	 */
	query?: string;
	page?: true;
	cursor?: string;
}
/**
 * Unicast "I have this LISH" announcement — response to a pubsub `want`.
 * Sent over a fresh LISH protocol stream from seeder → requester; small (no chunk data, no manifest).
 * `multiaddrs` carries the seeder's dial addresses so the requester can open a chunk-transfer connection.
 */
export interface LISHAnnounceHaveRequest {
	type: 'announceHave';
	lishID: LISHid;
	chunks: HaveChunks;
	multiaddrs: string[];
}
/**
 * Unicast "Here are my matching LISHs" response — sent in reply to a pubsub `searchLishs` query.
 * Each LISH entry contains only public-safe metadata (id, optional name, optional totalSize).
 * Empty `lishs` is allowed (peer matched nothing — sender can use it to count "no result" responses).
 */
/** Public-safe LISH listing entry (id plus optional name/totalSize) exchanged with peers. */

export interface LISHSearchResultRequest {
	type: 'searchResult';
	searchID: string;
	lishs: LISHListEntry[];
}
// Discriminated responses: always exactly one of { data | manifest | lishs } OR { error }.
export type LISHGetChunkResponse =
	| { data: Uint8Array } // raw binary chunk data (msgpack native bin type, no base64)
	| { error: ErrorCode };
export type LISHGetLishResponse = { manifest: import('@shared').IStoredLISH } | { error: ErrorCode };
export type LISHGetLishsResponse = { type: 'getLishs-result'; lishs: LISHListEntry[]; page?: true; offset?: number; nextCursor?: string } | { type: 'getLishs-result'; error: ErrorCode };
export type LISHAnnounceHaveResponse = { ok: true } | { error: ErrorCode };
export type LISHSearchResultResponse = { ok: true } | { error: ErrorCode };
export type HaveChunks = 'all' | ChunkID[];

/**
 * Incoming HAVE announcement payload handed to the Downloader registered for the given lishID.
 * `peerID` is the remote end of the stream (verified by libp2p), NOT a field from the wire —
 * this removes the spoofing vector the old pubsub HaveMessage had.
 */
export interface HaveAnnouncement {
	lishID: string;
	peerID: string;
	multiaddrs: string[];
	chunks: HaveChunks;
}
type HaveAnnouncementHandler = (ann: HaveAnnouncement) => void;
const haveAnnouncementHandlers = new Map<string, HaveAnnouncementHandler>();

/**
 * Register the single handler for a LISH and return an ownership-aware disposer.
 * A stale downloader may only remove its own registration, never a newer owner's.
 */
export function registerHaveAnnouncementHandler(lishID: string, handler: HaveAnnouncementHandler): () => boolean {
	haveAnnouncementHandlers.set(lishID, handler);
	return () => unregisterHaveAnnouncementHandler(lishID, handler);
}

export function unregisterHaveAnnouncementHandler(lishID: string, owner?: HaveAnnouncementHandler): boolean {
	if (owner && haveAnnouncementHandlers.get(lishID) !== owner) return false;
	return haveAnnouncementHandlers.delete(lishID);
}

/**
 * Incoming search response payload (LISHs that the remote peer has and that match the search query).
 * `peerID` is the verified stream remote (NOT from the wire), preventing spoofing.
 */
export interface SearchResultAnnouncement {
	searchID: string;
	peerID: string;
	lishs: LISHListEntry[];
}
type SearchResultHandler = (ann: SearchResultAnnouncement) => void;
const searchResultHandlers = new Map<string, SearchResultHandler>();

/** Register a handler for incoming unicast search results for a given searchID. Only one handler per searchID. */
export function registerSearchResultHandler(searchID: string, handler: SearchResultHandler): void {
	searchResultHandlers.set(searchID, handler);
}

export function unregisterSearchResultHandler(searchID: string): void {
	searchResultHandlers.delete(searchID);
}

/** The handler a `searchResult` message would be delivered to, or undefined if the search is over. */
export function getSearchResultHandler(searchID: string): SearchResultHandler | undefined {
	return searchResultHandlers.get(searchID);
}

// Client-side stream wrapper that can send multiple requests
export class LISHClient {
	private stream: Stream;
	private readonly closeAbort = new AbortController();
	// One reply at a time, each read into a single buffer; see FrameReader for why not a list of pieces.
	private readonly frames: FrameReader;
	// Per-call progress hooks, set only for the duration of a request that opts into progress
	// (currently requestManifest). The reader is shared across requests, so scoping the hooks
	// per call keeps requestList/requestChunk unaffected — a null sink is a no-op.
	private byteSink: ((n: number) => void) | null = null;
	private lengthSink: ((total: number) => void) | null = null;
	// Settles once every reply requested so far has been read; see exchange.
	private readTail: Promise<void> = Promise.resolve();
	// TODO: is haveChunks still used? review whether this belongs here
	public haveChunks!: HaveChunks;
	constructor(stream: Stream) {
		this.stream = stream;
		// The counting passthrough feeds the per-call byteSink; readResponse feeds the lengthSink.
		this.frames = new FrameReader(this.countingSource(stream));
	}

	/**
	 * Passthrough over the raw stream that reports each chunk's byte length to the active byteSink.
	 * Whatever the stream itself throws means it closed under the read — a remote reset, an aborted
	 * connection, a socket error — so it surfaces as PEER_UNREACHABLE, like a stream that ended; an
	 * oversized or malformed reply is thrown by the reader above this and keeps its own error.
	 */
	private async *countingSource(src: AsyncIterable<Uint8Array | Uint8ArrayList>): AsyncGenerator<Uint8Array | Uint8ArrayList> {
		try {
			for await (const chunk of src) {
				this.byteSink?.((chunk as Uint8ArrayList).byteLength ?? (chunk as Uint8Array).length);
				yield chunk;
			}
		} catch (error) {
			if (error instanceof CodedError) throw error;
			const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
			throw new CodedError(ErrorCodes.PEER_UNREACHABLE, `stream closed under the read (${detail})`);
		}
	}

	/**
	 * Read the reply to the request just sent. `limit` bounds its length prefix, so an oversized
	 * reply is refused before its body is read. A read that fails — timeout, oversized frame,
	 * broken stream — aborts the stream: whatever of that reply is still unread or on its way
	 * could otherwise be taken for the answer to the next request on this client. `roomMade` is the
	 * bytes the caller has set memory aside for; see {@link FrameReader.next}.
	 */
	private async readResponse(limit: number, timeoutMs: number, label: string, endDetail?: string, roomMade = 0): Promise<Uint8Array> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new CodedError(ErrorCodes.PEER_UNREACHABLE, `${label} timeout >${timeoutMs}ms`)), timeoutMs);
		});
		const reply = this.frames.next(length => {
			if (length > limit) throw new CodedError(ErrorCodes.PEER_INVALID_REQUEST, `${label}: reply of ${length} bytes exceeds ${limit}`);
			this.lengthSink?.(length);
		}, roomMade);
		let frame: Uint8Array | undefined;
		try {
			frame = await Promise.race([reply, timeout]);
		} catch (error) {
			this.stream.abort(error instanceof Error ? error : new Error(String(error)));
			// The stream ended inside a reply, as a relay circuit cut at its data limit does: the same
			// lost transport as a stream ending between replies.
			if (error instanceof FrameEndedError) throw new CodedError(ErrorCodes.PEER_UNREACHABLE, `${label}: stream ended inside the reply`);
			throw error;
		} finally {
			clearTimeout(timer);
		}
		if (!frame) throw new CodedError(ErrorCodes.PEER_UNREACHABLE, endDetail);
		return frame;
	}

	/**
	 * Send one request and run `read` for its reply once every earlier reply on this client has
	 * been read. Replies carry no request ID, so the send and the place in the read queue are
	 * taken in one synchronous step, and everything a read configures — frame limit, label,
	 * progress hooks, timeout — starts only when it is this reply's turn. Without the queue a
	 * pipelined request would time out while earlier replies are still arriving and would
	 * check their frames against its own limit.
	 */
	private async exchange<T>(payload: Uint8Array, label: string, read: () => Promise<T>): Promise<T> {
		if (!sendLengthPrefixed(this.stream, payload)) throw new CodedError(ErrorCodes.PEER_UNREACHABLE, `${label}: stream ${this.stream.status}`);
		const previous = this.readTail;
		let done!: () => void;
		this.readTail = new Promise(resolve => (done = resolve));
		try {
			await previous;
			return await read();
		} finally {
			done();
		}
	}

	// Safely parse a peer response. Maps malformed wire bytes / incompatible-protocol responses
	// onto PEER_INVALID_REQUEST so callers can rely purely on CodedError; a well-formed remote
	// error is thrown as its own code with `remoteDetail`.
	private parseResponse<T>(raw: Uint8Array, operation: LISHOperation, detail: string, remoteDetail?: string): T {
		let parsed: unknown;
		try {
			parsed = codecDecode(raw);
		} catch {
			throw new CodedError(ErrorCodes.PEER_INVALID_REQUEST, `${detail}: malformed response`);
		}
		const remote = readRemoteError(parsed, operation, detail);
		if (remote) throw new CodedError(remote, remoteDetail);
		return parsed as T;
	}

	// Request full LISH manifest from peer. When `onProgress` is given it reports manifest
	// transfer bytes: `total` comes from the length prefix (onLength), `received` counts bytes
	// flowing off the stream. Emits are throttled to ~100ms and stay below 100% during the
	// stream — the final (total, total) is emitted on SUCCESS only, so neither a failed
	// transfer nor a counted-through error response can flash a full bar. A throwing
	// callback never breaks the transfer or poisons the shared decoder.
	/**
	 * Fetch a manifest and admit it only if it names `expectedPublisher` (a Peer ID, `null` for an
	 * expected unsigned manifest, `undefined` when the caller knows nothing) and, when signed, passes
	 * every signature check. Any such failure is this peer's fault, so callers move to the next one.
	 *
	 * `attended` is for a caller with a user to ask: a signed manifest that fails a check is then
	 * returned as it came, and the caller puts it through {@link ManifestAdmission} itself.
	 */
	async requestManifest(lishID: LISHid, onProgress?: (received: number, total: number) => void, expectedPublisher?: ExpectedPublisher, attended = false): Promise<import('@shared').IStoredLISH> {
		const request: LISHGetLishRequest = { type: 'getLish', lishID };
		const safeLishID = formatUntrustedValue(lishID);
		const safeEmit = (r: number, t: number): void => {
			if (!onProgress) return;
			try {
				onProgress(r, t);
			} catch {
				// Progress is best-effort UI reporting — a callback bug must not abort the transfer.
			}
		};
		// The hooks are installed and cleared inside the queued read, so they see only this reply
		// and never outlive it into the next request's turn.
		return this.exchange(codecEncode(request), `getLish ${safeLishID}`, async () => {
			let total = 0;
			let received = 0;
			let lastEmit = 0;
			this.lengthSink = len => {
				total = len;
			};
			this.byteSink = n => {
				if (!onProgress) return;
				received += n;
				const now = Date.now();
				// `received < total` keeps streaming emits below 100% — a peer error message is
				// byte-counted too and would otherwise flash a full bar right before failing.
				if (total > 0 && received < total && now - lastEmit >= 100) {
					lastEmit = now;
					safeEmit(received, total);
				}
			};
			try {
				const responseData = await this.readResponse(getMaxMessageSize(), 30000, `getLish ${safeLishID}`, safeLishID);
				const response = this.parseResponse<LISHGetLishResponse>(responseData, 'getLish', `getLish ${safeLishID}`, safeLishID);
				if (!('manifest' in response)) throw new CodedError(ErrorCodes.PEER_INVALID_REQUEST, `getLish ${safeLishID}: missing manifest`);
				// The manifest must be for the LISH we asked for. Callers key their local state on the
				// requested id but persist the manifest under the id it carries, so a foreign id lands
				// in another LISH's DB row — an upsert that repoints its directory, drops its move
				// target and replaces its file/chunk state. Honest peers always answer with the
				// requested LISH, so rejecting a mismatch costs nothing and this peer's answer is
				// unusable either way: treat it as a peer fault so fallback moves to the next one.
				// Summarize peer-controlled input without coercing a large binary value or
				// allowing control characters to forge additional log lines.
				if (response.manifest?.id !== lishID) throw new CodedError(ErrorCodes.PEER_INVALID_REQUEST, `getLish ${safeLishID}: manifest id mismatch (${formatUntrustedValue(response.manifest?.id)})`);
				// Any peer can relay a signed manifest, so a changed body, a stripped signature or
				// another publisher's signature under this ID is a fault of the peer that sent it.
				const checkPublisher = async (checkSignature: boolean): Promise<void> => {
					try {
						if (checkSignature) await ManifestAdmission.requireUnattended(response.manifest, expectedPublisher);
						else ManifestAdmission.assertExpected(response.manifest, expectedPublisher);
					} catch (error) {
						// The over-limit path gets here before the rest of the shape is checked, so the signed bytes may not even build.
						const e = error instanceof CodedError ? error : new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, error instanceof Error ? error.message : String(error));
						// Logged here: callers only see the peer-fault code and move on to the next peer.
						console.warn(`[PROTO] getLish ${safeLishID}: manifest refused, ${e.code} ${e.detail ?? ''}`.trim());
						// The cause keeps the real reason for callers that show it to the user.
						throw new CodedError(ErrorCodes.PEER_INVALID_REQUEST, `getLish ${safeLishID}: ${e.code} ${e.detail ?? ''}`.trim(), { cause: e });
					}
				};
				// A manifest from the network is untrusted input — validate chunk-size bounds and
				// manifest consistency before it can reach any caller (DB persist / import / probe).
				try {
					validateLISHStructure(response.manifest, getMaxChunkSize());
				} catch (e) {
					// A structurally malformed manifest is this peer's fault — surface it as a peer
					// protocol error so fallback loops move on to the next peer.
					if (e instanceof CodedError && e.code !== ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE) throw new CodedError(ErrorCodes.PEER_INVALID_REQUEST, `getLish ${safeLishID}: ${e.message}`, { cause: e });
					// An over-limit chunk size is reported as a property of the LISH only when the
					// manifest is not caught forging its publisher; a changed signed body is the peer's fault.
					if (e instanceof CodedError) await checkPublisher(true);
					throw e;
				}
				await checkPublisher(!attended);
				// Emitted only after validation passes — a rejected manifest must not flash a full bar.
				if (total > 0) safeEmit(total, total);
				// Sanitize the peer-supplied manifest: a malicious or outdated peer could embed
				// responder-local fields (`finalDirectory` → post-download move to an attacker-chosen
				// path; `chunks` → chunks flagged have=1 and never fetched). We own the local paths and
				// chunk state, so strip them at the trust boundary before the value reaches the DB.
				return toManifest(response.manifest);
			} finally {
				this.lengthSink = null;
				this.byteSink = null;
			}
		});
	}

	// Request list of shared LISHs from peer. `query` is an optional
	// case-insensitive substring filter the peer applies server-side; omit it
	// to retrieve the full list.
	async requestList(query?: string, signal?: AbortSignal): Promise<LISHListEntry[]> {
		const exchange = (request: LISHListRequest, timeoutMs: number): Promise<Uint8Array> => this.exchange(codecEncode(request), 'getLishs', () => this.readResponse(Math.min(MAX_LIST_RESPONSE_SIZE, getMaxMessageSize()), timeoutMs, 'getLishs'));
		try {
			return await receiveLISHList(query, exchange, getMaxMessageSize(), signal ? AbortSignal.any([signal, this.closeAbort.signal]) : this.closeAbort.signal);
		} catch (error) {
			this.abort(error instanceof Error ? error : new Error('getLishs failed'));
			throw error;
		}
	}

	// Request a single chunk (can be called multiple times on same stream)
	// TODO(out of scope): thread an AbortSignal through requestChunk so a
	// download disabled mid-flight (e.g. by leaving its last lishnet) can cancel
	// an in-progress chunk read immediately instead of waiting for the stream
	// read to complete or time out. Requires plumbing the downloader's
	// abortController.signal down through ChunkDownloader → LISHClient.
	// `maxChunkBytes` is the chunk size the caller expects; a reply longer than that chunk (plus
	// message headroom) is refused from its length prefix instead of being buffered first.
	async requestChunk(lishID: LISHid, chunkID: ChunkID, maxChunkBytes?: number): Promise<Uint8Array> {
		// Bail early if stream is already closed/aborted — treat as transient (peer unreachable),
		// not as a reason to permanently ban the peer.
		if (this.stream.status !== 'open') throw new CodedError(ErrorCodes.PEER_UNREACHABLE, `${lishID}: stream ${this.stream.status}`);
		const request: LISHGetChunkRequest = {
			type: 'getChunk',
			lishID,
			chunkID,
		};
		// Read the response (with timeout — prevents hanging on dead/aborted streams)
		return this.exchange(codecEncode(request), `getChunk ${lishID}`, async () => {
			// A caller that names the chunk's size has reserved that much in the in-flight budget, not
			// the headroom the reply limit adds on top.
			const responseData = await this.readResponse(Math.min(getMaxMessageSize(), minMessageSizeFor(maxChunkBytes ?? getMaxChunkSize())), 30000, `getChunk ${lishID}/${chunkID}`, lishID, maxChunkBytes ?? 0);
			const response = this.parseResponse<LISHGetChunkResponse>(responseData, 'getChunk', `getChunk ${lishID}/${chunkID}`, `${lishID}/${chunkID}`);
			if (!('data' in response) || !(response.data instanceof Uint8Array)) throw new CodedError(ErrorCodes.PEER_INVALID_REQUEST, `getChunk ${lishID}/${chunkID}: missing data`);
			return response.data;
		});
	}

	// Close the stream when done
	async close(): Promise<void> {
		try {
			await this.stream.close({ signal: this.closeAbort.signal });
		} catch (error) {
			// Ignore errors on close
		}
	}

	/**
	 * Tear the stream down immediately instead of half-closing it. `close()` ends
	 * only our write side; the stream stays readable until the remote closes its
	 * own, so a chunk already in flight keeps arriving. When the reason we are
	 * closing is that the peer must stop serving us right now — leaving a lishnet,
	 * disabling a download — waiting on the remote is exactly wrong.
	 */
	abort(reason?: Error): void {
		this.closeAbort.abort(reason ?? new Error('client aborted'));
		try {
			this.stream.abort(reason ?? new Error('client aborted'));
		} catch {
			// Stream may already be closed/reset — nothing left to tear down.
		}
	}

	/**
	 * Send a unicast HAVE announcement (replaces the old pubsub broadcast).
	 * Fire-and-forget in spirit, but waits briefly for the ACK so the caller knows the write landed.
	 */
	async announceHave(lishID: LISHid, chunks: HaveChunks, multiaddrs: string[]): Promise<void> {
		const request: LISHAnnounceHaveRequest = { type: 'announceHave', lishID, chunks, multiaddrs };
		await this.exchange(encodeNotification(request, `announceHave ${lishID}`), `announceHave ${lishID}`, async () => {
			const responseData = await this.readResponse(MAX_ACK_RESPONSE_SIZE, 15000, `announceHave ${lishID}`, lishID);
			this.parseResponse<LISHAnnounceHaveResponse>(responseData, 'announceHave', `announceHave ${lishID}`, lishID);
		});
	}

	/**
	 * Send a unicast search response (matching LISHs) in reply to a pubsub `searchLishs` query.
	 * Empty `lishs` is allowed — the requester can use it as a "no result" signal from this peer.
	 */
	async sendSearchResult(searchID: string, lishs: Array<{ id: string; name?: string; totalSize?: number }>): Promise<void> {
		const request: LISHSearchResultRequest = { type: 'searchResult', searchID, lishs };
		await this.exchange(encodeNotification(request, `searchResult ${searchID}`), `searchResult ${searchID}`, async () => {
			const responseData = await this.readResponse(MAX_ACK_RESPONSE_SIZE, 15000, `searchResult ${searchID}`, searchID);
			this.parseResponse<LISHSearchResultResponse>(responseData, 'searchResult', `searchResult ${searchID}`, searchID);
		});
	}
}

export function setMaxUploadSpeed(kbPerSec: number): void {
	uploadLimiter.setLimit(kbPerSec);
}

/**
 * Global per-LISH upload peer cap from settings. 0 = unlimited. Enforced on the
 * first chunk request for a given LISH on a stream — if already at cap, the
 * request is rejected with PEER_BUSY (transient; client retries later via its
 * own peer-discovery cycle).
 */
function maxUploadPeersPerLISH(): number {
	return Math.max(0, Math.floor(networkSetting('maxUploadPeersPerLISH')));
}

type BroadcastFn = (event: string, data: any) => void;
/** Milliseconds on a clock that does not go backwards. */
type Clock = () => number;
const monotonicClock: Clock = () => performance.now();
let broadcastFn: BroadcastFn | null = null;
let uploadClock: Clock = monotonicClock;

/** How far back the upload speed looks. */
const UPLOAD_SPEED_WINDOW_MS = 10_000;

/** Upload of one LISH while peers take chunks of it. */
export interface ActiveUpload {
	chunks: number;
	startTime: number;
	bytes: number;
	peers: number;
	/** Chunks sent in the last {@link UPLOAD_SPEED_WINDOW_MS}, oldest first, timed by the upload clock. */
	speedSamples: { time: number; bytes: number }[];
	/** Sum of `bytes` over `speedSamples`, kept as samples come and go. */
	windowBytes: number;
}

// Per-LISH upload tracking
const activeUploads = new Map<string, ActiveUpload>();
// Per-LISH active stream count
const activeStreamCount = new Map<string, number>();

/** Payload of `transfer.upload:progress`. */
interface UploadProgress {
	lishID: string;
	uploadedChunks: number;
	bytesPerSecond: number;
	peers: number;
}

// The UI takes events over the same ordered pipe as the replies to its requests, and a fast
// upload sends hundreds of chunks a second: one event per chunk would fill that pipe.
const uploadProgress = new ProgressThrottle<UploadProgress>(
	progress => broadcastFn?.('transfer.upload:progress', progress),
	() => uploadClock()
);

/**
 * Sets where upload events go. `clock` paces the progress events and times the speed samples.
 * It must not go backwards, hence `performance.now()` by default; tests pass their own.
 */
export function setUploadBroadcast(fn: BroadcastFn, clock: Clock = monotonicClock): void {
	broadcastFn = fn;
	uploadClock = clock;
}
export function getActiveUploads(): Map<string, ActiveUpload> {
	return activeUploads;
}

/**
 * Upload speed in bytes per second over the samples of the last 10 s; drops the older samples
 * from `info`. 0 until the samples span half a second. Costs only the samples it drops: the
 * byte sum of the window is kept as samples come and go.
 */
export function uploadBytesPerSecond(info: ActiveUpload, now: number = uploadClock()): number {
	const cutoff = now - UPLOAD_SPEED_WINDOW_MS;
	let expired = 0;
	while (expired < info.speedSamples.length && info.speedSamples[expired]!.time <= cutoff) info.windowBytes -= info.speedSamples[expired++]!.bytes;
	if (expired > 0) info.speedSamples.splice(0, expired);
	const oldestTime = info.speedSamples.length > 1 ? info.speedSamples[0]!.time : now;
	const elapsed = (now - oldestTime) / 1000;
	return elapsed >= 0.5 ? Math.round(info.windowBytes / elapsed) : 0;
}

/**
 * Gives back one upload slot of a LISH. With the last slot the upload is over, wherever
 * the slot was given back, so its progress entry goes and the UI is told.
 */
function releaseUploadSlot(lishID: string): void {
	const count = (activeStreamCount.get(lishID) ?? 1) - 1;
	if (count > 0) {
		activeStreamCount.set(lishID, count);
		const info = activeUploads.get(lishID);
		if (info) info.peers = count;
		return;
	}
	activeStreamCount.delete(lishID);
	// The progress held back goes out before the stop: after it, the UI would show the upload running again.
	uploadProgress.flush(lishID);
	// Only an upload that reported progress has anything to stop: a peer that asks for chunks we
	// do not have must not be able to make the backend broadcast.
	if (activeUploads.delete(lishID)) broadcastFn?.('transfer.upload:stopped', { lishID });
}

/** Reset all module-level upload state. For use in tests only. */
export function resetUploadState(): void {
	activeUploads.clear();
	activeStreamCount.clear();
	uploadProgress.clear();
	uploadEnabled.clear();
	uploadLimiter.setLimit(0);
	uploadLimiter.reset();
	broadcastFn = null;
	uploadClock = monotonicClock;
}

// Per-LISH upload enabled/paused — persisted to DB, default=paused
const uploadEnabled = new Set<string>();
let persistUploadState: ((lishID: string, enabled: boolean) => void) | null = null;
// Recovery hooks — set by transfer.ts to trigger download recovery on upload I/O errors
let startRecoveryFn: ((lishID: string, errorCode: string, prev: { downloadEnabled: boolean; uploadEnabled: boolean }) => void) | null = null;
let isDownloadEnabled: ((lishID: string) => boolean) | null = null;
let triggerVerifyFn: ((lishID: string) => void) | null = null;
export function setUploadRecoveryHooks(recoveryFn: typeof startRecoveryFn, downloadEnabledFn: typeof isDownloadEnabled, verifyFn?: typeof triggerVerifyFn): void {
	startRecoveryFn = recoveryFn;
	isDownloadEnabled = downloadEnabledFn;
	triggerVerifyFn = verifyFn ?? null;
}

export function initUploadState(enabledLishs: Set<string>, persistFn: (lishID: string, enabled: boolean) => void): void {
	uploadEnabled.clear();
	for (const id of enabledLishs) uploadEnabled.add(id);
	persistUploadState = persistFn;
	console.log(`[Upload] ${uploadEnabled.size} LISHs enabled`);
}
export function disableUpload(lishID: string): void {
	uploadEnabled.delete(lishID);
	persistUploadState?.(lishID, false);
	broadcastFn?.('transfer.upload:disabled', { lishID });
}
export function enableUpload(lishID: string): void {
	uploadEnabled.add(lishID);
	persistUploadState?.(lishID, true);
	broadcastFn?.('transfer.upload:enabled', { lishID });
}
export function isUploadDisabled(lishID: string): boolean {
	return !uploadEnabled.has(lishID);
}
export function isUploadEnabled(lishID: string): boolean {
	return uploadEnabled.has(lishID);
}
export function isUploadAdvertisable(lishID: string): boolean {
	return uploadEnabled.has(lishID) && !isBusy(lishID);
}
export function getEnabledUploads(): Set<string> {
	return uploadEnabled;
}
/** Remove in-memory upload state without DB persist (for LISH deletion). */
export function removeUploadState(lishID: string): void {
	uploadEnabled.delete(lishID);
	broadcastFn?.('transfer.upload:disabled', { lishID });
}

/**
 * Clear all in-memory upload state (factory reset). Keeps the broadcast and
 * limiter wiring intact so the module stays usable after the reset.
 */
export function clearAllUploads(): void {
	uploadEnabled.clear();
	activeUploads.clear();
	activeStreamCount.clear();
	uploadProgress.clear();
	uploadLimiter.reset();
}

const IO_ERROR_THRESHOLD = 3; // consecutive I/O errors before auto-disabling upload

/**
 * Serve-gate predicate for the unicast LISH protocol. Returns true when a served
 * response (LISH list / manifest / chunk) must be withheld because we do not share
 * a joined lishnet with the remote peer. Fail CLOSED: when the gate is active
 * (`sharesNetworkWith` provided) but the stream could not be mapped to a peer id
 * (`remotePeerID` absent), block exactly like a not-shared peer — a bare or
 * unauthenticated transport connection must never be served. Mirrors handleWant,
 * which drops a WANT that has no verified sender peerID.
 */
export function serveGateBlocks(sharesNetworkWith: ((peerID: string) => boolean) | undefined, remotePeerID: string | undefined): boolean {
	if (!sharesNetworkWith) return false;
	return !remotePeerID || !sharesNetworkWith(remotePeerID);
}

/**
 * Strip node-local state from a LISH so only the LISH data format structure remains.
 * Local filesystem paths (`directory`, `finalDirectory`) and per-chunk possession
 * (`chunks`) are node-owned and must never cross the wire — in EITHER direction:
 * outbound (serving getLish) they must not leak; inbound (consuming a peer's manifest)
 * they must not be trusted, or a hostile peer could redirect the post-download move or
 * pre-flag chunks as already downloaded.
 */
export function toManifest(lish: import('@shared').IStoredLISH): import('@shared').IStoredLISH {
	const { directory, finalDirectory, chunks, ...exportData } = lish;
	return exportData as import('@shared').IStoredLISH;
}

export async function handleLISHProtocol(stream: Stream, dataServer: DataServer, remotePeerID?: string, connectionType?: ConnectionType, sharesNetworkWith?: (peerID: string) => boolean, canListShares?: (peerID: string) => boolean, abortSignal?: AbortSignal): Promise<void> {
	const servedLishIDs = new Set<string>();
	const listPages = new LISHListPages();
	// Keeps the files this stream reads open between its chunk requests; closed with the stream.
	const reader = typeof dataServer.createChunkReader === 'function' ? dataServer.createChunkReader() : null;
	const ioErrorCounts = new Map<string, number>(); // per-LISH consecutive I/O error counter
	const remotePeer = remotePeerID?.slice(0, 12) ?? 'unknown';
	const fullRemotePeer = remotePeerID ?? 'unknown';
	const connType: ConnectionType = connectionType ?? 'DIRECT';
	trace(`[PROTO] stream open from ${remotePeer}, id=${stream.id}`);
	let requestCount = 0;
	// Backpressure: every reply — data, error or refusal — goes out only once the previous one has
	// left the write queue, so a peer that pipelines requests, or never reads its replies, holds at
	// most one queued reply and one prepared one here. A chunk is read from disk before this wait,
	// so the disk read overlaps the previous chunk's transmission. False: the stream is gone.
	const reply = async (data: Uint8Array): Promise<boolean> => {
		await waitForWriteBuffer(stream, abortSignal);
		if (abortSignal?.aborted) return false;
		return sendLengthPrefixed(stream, data);
	};
	try {
		if (abortSignal?.aborted) return;
		// Wrap the stream with length-prefixed decoder for multiple messages
		// Requests are small; unicast HAVE / search notifications are the large inbound frames.
		const decoder = lpDecode(stream, { maxDataLength: Math.min(getMaxMessageSize(), MAX_INBOUND_MESSAGE_SIZE) });
		const iterator = decoder[Symbol.asyncIterator]();
		// Handle multiple requests on the same stream. A stream abort does not guarantee that
		// every source iterator wakes up, so the reset signal must also interrupt next().
		while (!abortSignal?.aborted) {
			const next = await nextProtocolMessage(iterator, abortSignal);
			if (next.done) break;
			const msg = next.value;
			if (abortSignal?.aborted) break;
			// Peer may disconnect between decoder.next() and our response send. Bail out if
			// stream transitioned to closed/closing — any sendLengthPrefixed would throw sync
			// StreamStateError → rejected Promise from this async handler → unhandledRejection.
			if (stream.status !== 'open') {
				trace(`[PROTO] stream ${stream.status} from ${remotePeer}, stopping handler loop`);
				break;
			}
			requestCount++;
			const data = msg instanceof Uint8ArrayList ? msg.subarray() : msg;
			trace(`[PROTO] #${requestCount} from ${remotePeer}: ${data.byteLength}B`);
			// Safely parse the request — peer might send binary garbage, malformed payload, a different protocol, etc.
			// In that case reply with PEER_INVALID_REQUEST and continue with the next message on the stream.
			let request: LISHRequest;
			try {
				const parsed: unknown = codecDecode(data);
				if (parsed === null || typeof parsed !== 'object') throw new Error('request is not an object');
				request = parsed as LISHRequest;
			} catch (parseErr: any) {
				// console.debug(`[PROTO] malformed request from ${remotePeer}: ${parseErr.message ?? parseErr}`);
				const response: LISHGetChunkResponse = { error: ErrorCodes.PEER_INVALID_REQUEST };
				await reply(codecEncode(response));
				continue;
			}
			if (request.type === 'getLishs') {
				// Serve the shared-LISH LISTING under the softer list-gate (canListShares).
				// Soft means it accepts wider EVIDENCE of lishnet membership than the strict
				// data gate — a peer that subscribed shortly before still counts while the
				// live snapshot is missing it across a reconnect, which is what keeps the
				// unicast search fallback working — not that membership stops being
				// required. Still fail-closed on an unknown peer id and still refuses peers
				// we left. Falls back to the strict gate when no list-gate was supplied.
				if (serveGateBlocks(canListShares ?? sharesNetworkWith, remotePeerID)) {
					trace(`[PROTO] getLishs from ${remotePeer} refused: no shared joined lishnet`);
					// Say WHY, rather than answering with an empty list. The two are not the
					// same event: an empty list is a final answer, while this refusal is very
					// often a race — our subscriber view has not caught up with a member that
					// just joined. Returning the same bytes for both left the caller unable to
					// tell "nothing matched" from "not yet", so it had to guess from the order
					// of unrelated events. It leaks nothing the caller does not already know:
					// it just asked us and it knows whether it shares a lishnet with us.
					listPages.clear();
					const gated: LISHGetLishsResponse = { type: 'getLishs-result', error: ErrorCodes.PEER_LISTING_NOT_AUTHORIZED };
					await reply(codecEncode(gated));
					continue;
				}
				// Same bound as the pubsub search path: both lowercase the query and then
				// substring-match it against the id and name of every advertised LISH, so
				// a query the pubsub path refuses must not buy that work over unicast.
				if (typeof request.query === 'string' && request.query.length > MAX_SEARCH_QUERY_LENGTH) {
					trace(`[PROTO] getLishs from ${remotePeer} refused: query too long (${request.query.length})`);
					listPages.clear();
					const rejected: LISHGetLishsResponse = { type: 'getLishs-result', lishs: [] };
					await reply(codecEncode(rejected));
					continue;
				}
				try {
					await reply(listPages.respond(request, () => dataServer.list(), isUploadAdvertisable, Math.min(MAX_LIST_RESPONSE_SIZE, getMaxMessageSize())));
				} catch (error) {
					listPages.clear();
					if (!(error instanceof CodedError)) throw error;
					const response: LISHGetLishsResponse = { type: 'getLishs-result', error: error.code === ErrorCodes.PEER_LIST_TOO_LARGE ? error.code : ErrorCodes.PEER_INVALID_REQUEST };
					await reply(codecEncode(response));
				}
			} else if (request.type === 'getLish') {
				// Only return manifest for LISHs with upload enabled — and only to
				// peers we share a joined lishnet with (same gate as getLishs).
				if (serveGateBlocks(sharesNetworkWith, remotePeerID) || !isUploadAdvertisable(request.lishID)) {
					const response: LISHGetLishResponse = { error: ErrorCodes.PEER_LISH_NOT_SHARED };
					await reply(codecEncode(response));
				} else {
					const lish = dataServer.get(request.lishID as LISHid);
					if (!lish || !lish.directory) {
						// We advertise it as shared (upload_enabled) but have no meta/directory — inconsistent local state.
						// Return NOT_SHARED (same code as the deliberate-reject case) to avoid leaking whether we have the LISH.
						const response: LISHGetLishResponse = { error: ErrorCodes.PEER_LISH_NOT_SHARED };
						await reply(codecEncode(response));
					} else {
						const encoded = codecEncode({ manifest: toManifest(lish) } satisfies LISHGetLishResponse);
						const limit = getMaxMessageSize();
						if (encoded.byteLength > limit) {
							// Sending it would throw in the frame encoder and reset the stream, which the asking
							// peer can only read as "unreachable". Say why instead, and tell this node's operator.
							console.warn(`[PROTO] manifest ${request.lishID.slice(0, 8)} is ${encoded.byteLength} B, over network.maxMessageSize ${limit} B; refused to ${remotePeer}`);
							const response: LISHGetLishResponse = { error: ErrorCodes.PEER_MANIFEST_TOO_LARGE };
							await reply(codecEncode(response));
						} else {
							await reply(encoded);
						}
					}
				}
			} else if (request.type === 'getChunk' || request.type === undefined) {
				// Chunk request (type may be omitted for legacy compatibility)
				const chunkReq = request as LISHGetChunkRequest;
				// Stop serving chunks to peers we no longer share a joined
				// lishnet with. Without this a downloader re-dials our stored
				// address after we left its network and the transfer silently
				// continues over the fresh transport connection.
				if (serveGateBlocks(sharesNetworkWith, remotePeerID)) {
					trace(`[PROTO] getChunk from ${remotePeer} refused: no shared joined lishnet`);
					const gatedResponse: LISHGetChunkResponse = { error: ErrorCodes.PEER_LISH_NOT_SHARED };
					await reply(codecEncode(gatedResponse));
					continue;
				}
				if (!uploadEnabled.has(chunkReq.lishID)) {
					const blockedResponse: LISHGetChunkResponse = { error: ErrorCodes.PEER_LISH_NOT_SHARED };
					await reply(codecEncode(blockedResponse));
					continue;
				}
				if (isBusy(chunkReq.lishID)) {
					// Transient — client should retry later.
					const blockedResponse: LISHGetChunkResponse = { error: ErrorCodes.PEER_BUSY };
					await reply(codecEncode(blockedResponse));
					continue;
				}
				// Per-LISH upload peer cap — check BEFORE the disk read so a cap-reached stream
				// doesn't fan out into expensive I/O. Transient PEER_BUSY so the remote retries later.
				const uploadPeerCap = maxUploadPeersPerLISH();
				// The slot is taken here, in the same turn as the check. Taking it after the disk read
				// let every stream that asked while one read was pending pass the same count.
				const slotTakenNow = !servedLishIDs.has(chunkReq.lishID);
				if (slotTakenNow) {
					if (uploadPeerCap > 0 && (activeStreamCount.get(chunkReq.lishID) ?? 0) >= uploadPeerCap) {
						const busyResponse: LISHGetChunkResponse = { error: ErrorCodes.PEER_BUSY };
						await reply(codecEncode(busyResponse));
						continue;
					}
					servedLishIDs.add(chunkReq.lishID);
					activeStreamCount.set(chunkReq.lishID, (activeStreamCount.get(chunkReq.lishID) ?? 0) + 1);
				}
				const chunkResult = await (reader ? reader.getChunk(chunkReq.lishID, chunkReq.chunkID) : dataServer.getChunk(chunkReq.lishID, chunkReq.chunkID));
				// A factory-reset barrier may have closed and aborted this stream while
				// the filesystem read was pending. Nothing from the old runtime may be
				// sent or registered after that boundary.
				if (abortSignal?.aborted) break;
				// A first request that produced no chunk gives its slot back: a stream that only
				// asks for what we do not have must not count as an upload.
				if (slotTakenNow && typeof chunkResult === 'string') {
					servedLishIDs.delete(chunkReq.lishID);
					releaseUploadSlot(chunkReq.lishID);
				}
				if (chunkResult === 'lish_not_found') {
					// Same privacy rationale as getLish: don't leak whether we have it.
					const response: LISHGetChunkResponse = { error: ErrorCodes.PEER_LISH_NOT_SHARED };
					await reply(codecEncode(response));
					continue;
				}
				if (chunkResult === 'chunk_not_found') {
					// Partial seeder — peer simply doesn't have this chunk. Client should go elsewhere.
					const response: LISHGetChunkResponse = { error: ErrorCodes.PEER_CHUNK_NOT_FOUND };
					await reply(codecEncode(response));
					continue;
				}
				if (chunkResult === 'file_missing') {
					// A backing file vanished and its chunks were just reset — we honestly no longer
					// have the chunk, so answer chunk_not_found. Kick verify/recovery immediately:
					// subsequent requests return chunk_not_found, so the consecutive-io_error
					// auto-disable path below would never reach its threshold for this case.
					const response: LISHGetChunkResponse = { error: ErrorCodes.PEER_CHUNK_NOT_FOUND };
					await reply(codecEncode(response));
					const wasDownloadEnabled = isDownloadEnabled?.(chunkReq.lishID) ?? false;
					if (wasDownloadEnabled && startRecoveryFn) startRecoveryFn(chunkReq.lishID, ErrorCodes.IO_NOT_FOUND, { downloadEnabled: true, uploadEnabled: uploadEnabled.has(chunkReq.lishID) });
					if (triggerVerifyFn) triggerVerifyFn(chunkReq.lishID);
					continue;
				}
				if (chunkResult === 'io_error') {
					// Track consecutive I/O errors per LISH
					const count = (ioErrorCounts.get(chunkReq.lishID) ?? 0) + 1;
					ioErrorCounts.set(chunkReq.lishID, count);
					const errResponse: LISHGetChunkResponse = { error: ErrorCodes.PEER_IO_ERROR };
					await reply(codecEncode(errResponse));
					if (count >= IO_ERROR_THRESHOLD && uploadEnabled.has(chunkReq.lishID)) {
						console.error(`[Upload] ${chunkReq.lishID.slice(0, 8)}: ${count} consecutive I/O errors — auto-disabling upload`);
						const wasDownloadEnabled = isDownloadEnabled?.(chunkReq.lishID) ?? false;
						disableUpload(chunkReq.lishID);
						dataServer.setError(chunkReq.lishID as LISHid, ErrorCodes.IO_NOT_FOUND, `Upload I/O error`);
						broadcastFn?.('transfer.upload:error', { lishID: chunkReq.lishID, error: ErrorCodes.IO_NOT_FOUND, errorDetail: 'Upload source directory not accessible' });
						// Trigger recovery — includes download re-enable if was enabled, or just verify if not
						if (startRecoveryFn) startRecoveryFn(chunkReq.lishID, ErrorCodes.IO_NOT_FOUND, { downloadEnabled: wasDownloadEnabled, uploadEnabled: true });
						// Always trigger verification to update DB state (even without download)
						if (triggerVerifyFn) triggerVerifyFn(chunkReq.lishID);
					}
					continue;
				}
				const chunkData = chunkResult;
				// Register the upload peer with the first chunk this stream is served for the LISH.
				if (slotTakenNow && remotePeerID) registerUploadPeer(chunkReq.lishID, fullRemotePeer, connType);
				// Send raw binary chunk — msgpack native bin type, no base64.
				const response: LISHGetChunkResponse = { data: chunkData };
				if (!(await reply(codecEncode(response)))) break;
				ioErrorCounts.delete(chunkReq.lishID); // reset on success
				const chunkLoc = dataServer.findChunkFile(chunkReq.lishID as LISHid, chunkReq.chunkID as import('@shared').ChunkID);
				if (remotePeerID) recordUploadBytes(chunkReq.lishID, fullRemotePeer, chunkData.length, chunkLoc);
				dataServer.incrementUploadedBytes(chunkReq.lishID as import('@shared').LISHid, chunkData.length);
				await uploadLimiter.throttle(chunkData.length, abortSignal);
				if (abortSignal?.aborted) break;
				// Upload progress tracking (sliding window speed, events paced per LISH)
				if (broadcastFn) {
					let info = activeUploads.get(chunkReq.lishID);
					if (!info) {
						info = { chunks: 0, startTime: Date.now(), bytes: 0, peers: 0, speedSamples: [], windowBytes: 0 };
						activeUploads.set(chunkReq.lishID, info);
					}
					info.chunks++;
					info.bytes += chunkData.length;
					info.peers = activeStreamCount.get(chunkReq.lishID) ?? 1;
					const now = uploadClock();
					info.speedSamples.push({ time: now, bytes: chunkData.length });
					info.windowBytes += chunkData.length;
					const bytesPerSecond = uploadBytesPerSecond(info, now);
					uploadProgress.push(chunkReq.lishID, { lishID: chunkReq.lishID, uploadedChunks: info.chunks, bytesPerSecond, peers: info.peers });
				}
			} else if (request.type === 'announceHave') {
				// Unicast HAVE announcement from a seeder in response to our pubsub WANT.
				// Dispatch to the registered Downloader (if any) — peerID is the verified stream remote,
				// NOT a field from the wire, so it can't be spoofed.
				const handler = haveAnnouncementHandlers.get(request.lishID);
				if (handler && remotePeerID) {
					try {
						handler({
							lishID: request.lishID,
							peerID: remotePeerID,
							multiaddrs: Array.isArray(request.multiaddrs) ? request.multiaddrs : [],
							chunks: request.chunks,
						});
					} catch (err: any) {
						console.warn(`[PROTO] announceHave handler error for ${request.lishID.slice(0, 8)}: ${err?.message ?? err}`);
					}
				}
				const response: LISHAnnounceHaveResponse = { ok: true };
				await reply(codecEncode(response));
			} else if (request.type === 'searchResult') {
				// Unicast search response from a peer in reply to our pubsub `searchLishs` query.
				// peerID is the verified stream remote (anti-spoofing).
				const handler = searchResultHandlers.get(request.searchID);
				if (handler && remotePeerID) {
					try {
						handler({
							searchID: request.searchID,
							peerID: remotePeerID,
							lishs: Array.isArray(request.lishs) ? request.lishs : [],
						});
					} catch (err: any) {
						console.warn(`[PROTO] searchResult handler error for ${request.searchID.slice(0, 8)}: ${err?.message ?? err}`);
					}
				}
				const response: LISHSearchResultResponse = { ok: true };
				await reply(codecEncode(response));
			} else {
				// Unknown request type — reject with PEER_INVALID_REQUEST
				const response: LISHGetChunkResponse = { error: ErrorCodes.PEER_INVALID_REQUEST };
				await reply(codecEncode(response));
			}
		}
		// Stream closed by remote, close our end
		if (!abortSignal?.aborted) await stream.close(abortSignal ? { signal: abortSignal } : undefined);
	} catch (error: any) {
		console.debug(`[PROTO] stream error from ${remotePeer} after ${requestCount} reqs: ${error.message?.slice(0, 120) ?? error}`);
		stream.abort(error instanceof Error ? error : new Error(String(error)));
	} finally {
		await reader?.close().catch(() => {});
		trace(`[PROTO] stream closed for ${remotePeer}, served ${requestCount} reqs, lishIDs: ${[...servedLishIDs].map(id => id.slice(0, 8)).join(',')}`);
		// Unregister upload peer + decrement stream count per LISH
		for (const lishID of servedLishIDs) {
			unregisterUploadPeer(lishID, fullRemotePeer);
			releaseUploadSlot(lishID);
		}
	}
}

const PROTOCOL_READ_ABORTED = Symbol('protocol-read-aborted');

async function nextProtocolMessage<T>(iterator: AsyncIterator<T>, abortSignal?: AbortSignal): Promise<IteratorResult<T>> {
	if (!abortSignal) return await iterator.next();
	if (abortSignal.aborted) return { done: true, value: undefined as T };

	const pending = Promise.resolve(iterator.next());
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<typeof PROTOCOL_READ_ABORTED>(resolve => {
		onAbort = () => resolve(PROTOCOL_READ_ABORTED);
		abortSignal.addEventListener('abort', onAbort, { once: true });
	});
	const result = await Promise.race([pending, aborted]);
	if (onAbort) abortSignal.removeEventListener('abort', onAbort);
	if (result !== PROTOCOL_READ_ABORTED) return result;

	void pending.catch(() => {});
	try {
		void Promise.resolve(iterator.return?.()).catch(() => {});
	} catch {}
	return { done: true, value: undefined as T };
}

/**
 * Encode a unicast notification, refusing one past the receiver's inbound cap: the receiver
 * would drop the stream after reading its length, so a clear error beats a silent loss.
 */
function encodeNotification(request: LISHAnnounceHaveRequest | LISHSearchResultRequest, label: string): Uint8Array {
	const data = codecEncode(request);
	if (data.byteLength > MAX_INBOUND_MESSAGE_SIZE) throw new CodedError(ErrorCodes.MESSAGE_TOO_LARGE, `${label}: ${data.byteLength} bytes exceeds ${MAX_INBOUND_MESSAGE_SIZE}`);
	return data;
}

/**
 * Resolve once `stream` has handed every queued byte on to the muxer, or as soon as the stream
 * closes or `signal` aborts — the caller checks which one it was. Waits on 'idle', not on
 * `onDrain()`: in @libp2p/utils 7.4.1 the drain promise is created once and never reset, so after
 * the first drain every later wait returns at once; and 'drain' only means some window opened.
 */
function waitForWriteBuffer(stream: Stream, signal?: AbortSignal): Promise<void> {
	const queued = (): boolean => stream.writeBufferLength > 0 && stream.status === 'open' && !signal?.aborted;
	if (!queued()) return Promise.resolve();
	return new Promise<void>(resolve => {
		const done = (): void => {
			if (queued()) return;
			stream.removeEventListener('idle', done);
			stream.removeEventListener('close', done);
			signal?.removeEventListener('abort', done);
			resolve();
		};
		stream.addEventListener('idle', done);
		stream.addEventListener('close', done);
		signal?.addEventListener('abort', done);
	});
}

// Send a length-prefixed message. Caller MUST check stream.status === 'open' first
// because libp2p Stream.send() throws StreamStateError synchronously when writeStatus
// is closed/closing. When called from an async function, that sync throw becomes a
// rejected Promise → unhandledRejection flood. The check at call sites eliminates
// the race window instead of masking the symptom.
// Returns true if write was attempted, false if stream was not open (caller should
// break out of its processing loop in that case).
function sendLengthPrefixed(stream: Stream, data: Uint8Array): boolean {
	if (stream.status !== 'open') return false;
	// Match the encoder's frame limit to the decoder's `maxDataLength`. Without an explicit
	// limit, it-length-prefixed caps a single frame at its 4 MB default, so large manifests
	// and large chunks (both bounded by maxMessageSize on receive) would throw on send and
	// reset the stream, surfacing as PEER_UNREACHABLE.
	stream.send(lpEncode.single(data, { maxDataLength: getMaxMessageSize() }));
	return true;
}
