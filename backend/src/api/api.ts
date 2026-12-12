import type { APIClient } from './client.ts';
import { StdioTransport } from './stdio-transport.ts';
import { Mutex } from 'async-mutex';
import { type DataServer } from '../lish/data-server.ts';
import { type Networks } from '../lishnet/lishnets.ts';
import type { PeerCountEntry } from '../protocol/network.ts';
import { type Settings } from '../settings.ts';
import { CodedError, type ErrorCode, ErrorCodes, productName, MAX_API_MESSAGE_SIZE, MAX_UPLOAD_CHUNK_SIZE, formatBytes, type NetworkStateInfo, type SystemTimeStatus } from '@shared';
import { unsubscribeAllPeers } from '../protocol/peer-tracker.ts';
import { initSettingsHandlers } from './settings.ts';
import { initLISHnetsHandlers } from './lishnets.ts';
import { initCatalogHandlers } from './catalog.ts';
import { withLISHClient } from '../protocol/lish-client-session.ts';
import { CatalogService } from '../catalog/catalog-service.ts';
import { catalogLimits } from '../catalog/catalog-limits.ts';
import { getDatabase } from '../db/database.ts';
import { statfs } from 'node:fs/promises';
import { initIdentityHandlers } from './identity.ts';
import { initDatasetsHandlers } from './datasets.ts';
import { initFsHandlers } from './fs.ts';
import { assertUsableToken, requestHasToken } from './access-policy.ts';
import { drainForShutdown, type ShutdownDeps } from './shutdown.ts';
import { initUploadHandlers } from './upload.ts';
import { initLISHsHandlers } from './lishs.ts';
import { initTransferHandlers } from './transfer.ts';
import { initEventsHandlers } from './events.ts';
import { initSystemHandlers, restrictNetworkCapabilities } from './system.ts';
import { createTimeApiHandlers, timeStatusForClient } from './system-time.ts';
import { initRelayHandlers } from './relay.ts';
import { findLISHHolder, initSearchManager } from './search.ts';
import { buildFactoryResetHandler } from './factory-reset-orchestrator.ts';
import { NetworkRestartManager } from './network-restart.ts';
import { applyNetworkLimits } from '../protocol/network-limits.ts';
import { getLocalAddresses } from '../container.ts';
import { setHostApp } from '../native/host-app.ts';
interface ClientData {
	subscribedEvents: Set<string>;
	isLocalClient: boolean;
}
type ClientSocket = APIClient;
interface Request {
	id: string;
	method: string;
	params?: Record<string, any>;
}
export interface APIServerOptions {
	host: string;
	port: number;
	secure: boolean;
	keyFile: string | undefined;
	certFile: string | undefined;
	apiToken?: string | undefined;
	ipc?: boolean;
	onIpcDisconnect?: (failed: boolean) => void;
}

/**
 * Liveness probe handler used by the docker-compose healthcheck and external
 * orchestrators. Returns a 200 plain-text response when the URL pathname is
 * exactly `/health`, or `null` to let the caller fall through to other
 * routing (WebSocket upgrade, 400 fallback). Pure so it stays unit-testable
 * without spinning up the full APIServer dependency graph.
 */
export function handleHealthProbe(req: globalThis.Request): Response | null {
	const url = new URL(req.url);
	if (url.pathname === '/health') return new Response('ok\n', { status: 200, headers: { 'content-type': 'text/plain' } });
	return null;
}

/** The bit of a client a broadcast needs: what it listens to, and how to reach it. */
export interface BroadcastTarget {
	data: { subscribedEvents: Set<string> };
	send: (msg: string) => unknown;
}

/**
 * Deliver `msg` to every client subscribed to `event` and return how many received it.
 *
 * Each send is isolated. A socket that has already gone away throws on `send`, and
 * without the guard that exception would abort the loop — so every client after the
 * dead one silently misses the event, and the throw escapes into whichever caller
 * happened to trigger the broadcast, turning an unrelated completed operation into an
 * error. Pure so it stays unit-testable without the full APIServer dependency graph.
 */
export function fanOutEvent<T extends BroadcastTarget>(clients: Iterable<T>, event: string, msg: string | ((client: T) => string), except?: T): number {
	let sent = 0;
	for (const client of clients) {
		if (client === except) continue;
		if (!client.data.subscribedEvents.has(event) && !client.data.subscribedEvents.has('*')) continue;
		try {
			client.send(typeof msg === 'function' ? msg(client) : msg);
			sent++;
		} catch (err) {
			console.warn(`[API] Dropping ${event} for one client:`, (err as Error).message);
		}
	}
	return sent;
}

/**
 * The method name to put in a log line: only a name the dispatch table actually has, so a
 * client cannot make the server print arbitrary text through this field.
 */
export function methodForLog(handlers: Record<string, unknown>, method: unknown): string {
	return typeof method === 'string' && Object.prototype.hasOwnProperty.call(handlers, method) ? method : 'unknown';
}

/** Reply to a request that reached a closing API. */
const SHUTTING_DOWN = 'Backend is shutting down';

/**
 * The error to put in a log line: a known error code, never the message. Messages can carry
 * request content — a JSON parse error quotes the input, a failed identity import its key.
 */
export function errorCodeForLog(err: unknown): string {
	return err instanceof CodedError && (Object.values(ErrorCodes) as string[]).includes(err.code) ? err.code : ErrorCodes.INTERNAL_ERROR;
}

/** Host network administration requires authenticated API mode on the same machine. */
export function canAdministerHostNetwork(apiTokenConfigured: boolean, isLocalClient: boolean): boolean {
	return apiTokenConfigured && isLocalClient;
}

/** Apply the host-only authorization gate before invoking a network mutation. */
export function hostNetworkAdminHandler<P, R>(apiTokenConfigured: boolean, handler: (params: P) => R): (params: P, client: Pick<ClientSocket, 'data'>) => R {
	return (params, client) => {
		if (!canAdministerHostNetwork(apiTokenConfigured, client.data.isLocalClient)) throw new CodedError(ErrorCodes.NETCONFIG_UNSUPPORTED, 'host network administration requires an authenticated client on this machine');
		return handler(params);
	};
}

export function networkStateForClient(state: NetworkStateInfo, apiTokenConfigured: boolean, isLocalClient: boolean): NetworkStateInfo {
	return restrictNetworkCapabilities(state, canAdministerHostNetwork(apiTokenConfigured, isLocalClient));
}

/** Match Bun's peer address against loopback and every address owned by this host. */
export function isLocalClientAddress(clientIP: string, localAddresses: ReadonlySet<string>): boolean {
	return localAddresses.has(clientIP);
}

/** Byte length of the header-length prefix on a binary request frame. */
const BINARY_HEADER_PREFIX = 4;

/**
 * Direct imports — those that did not arrive as an upload — that may be waiting
 * for the parser at once. An upload import is deliberately not counted here: its
 * file is already on our disk and already charged against the upload ceilings,
 * so refusing it at this queue would be a second and harsher limit on work that
 * has been admitted.
 *
 * This bounds the queue, not peak memory. A request's payload is parsed out of
 * the frame before any handler runs, so it exists before this check can refuse
 * it — what the bound stops is that cost being multiplied by an unlimited number
 * of waiters.
 */
const MAX_QUEUED_IMPORTS = 8;

/**
 * True for a dispatch table entry that parses an import and therefore has to
 * queue behind every other one.
 *
 * Decided from the method name rather than by wrapping entries one at a time as
 * the table is written. That list was opt-in and four handlers were left off
 * it — the legacy `importFrom*` set, which parses exactly like its `parseFrom*`
 * neighbours — so they ran beside a serialised parse and undid the point of the
 * lock. A name cannot be forgotten in the same way.
 *
 * `lishs.inspectFile` and `lishs.inspectFileChecksums` parse a .lish file just
 * as an import does, only to show it, so they queue on the same lock.
 *
 * `parseFromUpload` is the one exclusion: it reaches the same lock further down,
 * inside `withFile`, where it also keeps the upload's disk accounting open while
 * it waits. Taking a non-reentrant mutex twice would deadlock the first upload
 * import.
 */
export function isSerialisedImport(method: string): boolean {
	return /\.(parseFrom|importFrom|inspectFile)/.test(method) && !method.endsWith('.parseFromUpload');
}

/**
 * Put every import entry in a dispatch table behind the shared parser lock, in
 * place. Applied to the whole table once it is built rather than written around
 * individual entries as they are added, which is what makes it impossible to
 * add an import RPC and forget the lock.
 *
 * Exported so the wiring can be exercised on its own: the real table is built in
 * the {@link APIServer} constructor, which wants a database, a network stack and
 * a data server before it will hand one over.
 */
export function serialiseImportHandlers(handlers: Record<string, (p: any, client: ClientSocket) => any>, lock: Mutex, isConnected: (client: ClientSocket) => boolean = () => true, maxQueued: number = MAX_QUEUED_IMPORTS): void {
	let queued = 0;
	for (const method of Object.keys(handlers)) {
		if (!isSerialisedImport(method)) continue;
		const handler = handlers[method]!;
		handlers[method] = async (p: any, client: ClientSocket): Promise<any> => {
			// Refused rather than queued once the queue is full. `runExclusive` waits
			// without limit, and each waiter holds its whole request alive for as long
			// as it waits — so an unbounded queue is an unbounded number of import
			// payloads in memory, which is the thing the lock exists to keep down.
			if (queued >= maxQueued) throw new CodedError(ErrorCodes.IMPORT_BUSY, String(maxQueued));
			queued++;
			try {
				// The handler goes straight to its domain implementation, never back
				// through this table, so nothing re-enters the lock it is holding.
				return await lock.runExclusive(async () => {
					// The wait has no time bound, so the caller may well be gone by the
					// time the lock comes free — and parsing an import nobody is left to
					// answer is the expensive half of the operation spent on nothing.
					if (!isConnected(client)) throw new CodedError(ErrorCodes.CLIENT_DISCONNECTED, method);
					return await handler(p, client);
				});
			} finally {
				queued--;
			}
		};
	}
}

/**
 * Largest JSON header accepted on a binary frame. The header is a short
 * `{ id, method, params }` envelope — 64 KiB is orders of magnitude more than
 * one needs, and the cap stops a frame from forcing a huge `TextDecoder` pass
 * and `JSON.parse` before anything about it has been validated.
 */
export const MAX_BINARY_HEADER_SIZE: number = 64 * 1024;

/**
 * A binary frame rejected after its header was understood, so the reply can
 * still carry the request id. Without the id the caller's promise is never
 * settled by anything but a socket close, since responses are correlated by id
 * alone.
 */
export class BinaryFrameError extends CodedError {
	readonly requestID: string | null;

	constructor(code: ErrorCode, detail: string, requestID: string | null) {
		super(code, detail);
		this.requestID = requestID;
	}
}

/**
 * Decode a binary request frame, laid out as
 * `[uint32 BE header length][header JSON][payload]`. The header is the same
 * `{ id, method, params }` object a text request carries, so the frame is
 * dispatched and answered by exactly the same code path; the trailing bytes
 * arrive at the handler as `params.data`. Sending a payload this way costs its
 * own size, where base64 in JSON would cost a third more plus an encode and a
 * decode pass over the whole file.
 *
 * The payload is copied out of the frame rather than referenced into it: the
 * message handler is async, so the socket callback returns to Bun before a
 * handler has finished with the bytes, and nothing promises the received buffer
 * stays untouched that long.
 */
export function decodeBinaryRequest(frame: Uint8Array): Request {
	if (frame.byteLength < BINARY_HEADER_PREFIX) throw new CodedError(ErrorCodes.PARSE_ERROR);
	const headerLength = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0);
	// Both bounds are checked before any decoding or copying: the transport
	// allows a frame far bigger than any legitimate chunk, and an oversized one
	// must cost a length comparison rather than a full second copy of itself.
	if (headerLength > MAX_BINARY_HEADER_SIZE) throw new CodedError(ErrorCodes.PARSE_ERROR);
	const payloadStart = BINARY_HEADER_PREFIX + headerLength;
	if (payloadStart > frame.byteLength) throw new CodedError(ErrorCodes.PARSE_ERROR);
	// The header is bounded and cheap, so it is parsed first — that way an
	// oversized payload is still rejected with the id the caller is waiting on.
	const req = JSON.parse(new TextDecoder().decode(frame.subarray(BINARY_HEADER_PREFIX, payloadStart))) as Request;
	if (!req || typeof req !== 'object' || Array.isArray(req)) throw new CodedError(ErrorCodes.PARSE_ERROR);
	if (req.params !== undefined && (!req.params || typeof req.params !== 'object' || Array.isArray(req.params))) throw new BinaryFrameError(ErrorCodes.PARSE_ERROR, 'params must be an object', typeof req.id === 'string' ? req.id : null);
	// Checked before the copy below, which is the allocation worth avoiding.
	if (frame.byteLength - payloadStart > MAX_UPLOAD_CHUNK_SIZE) throw new BinaryFrameError(ErrorCodes.UPLOAD_CHUNK_TOO_LARGE, formatBytes(MAX_UPLOAD_CHUNK_SIZE), req.id ?? null);
	req.params = { ...req.params, data: new Uint8Array(frame.subarray(payloadStart)) };
	return req;
}

export class APIServer {
	private clients: Set<ClientSocket> = new Set();
	private server: ReturnType<typeof Bun.serve<ClientData>> | null = null;
	private stdio: StdioTransport | null = null;
	private readonly ipc: boolean;
	private readonly onIpcDisconnect: (failed: boolean) => void;
	private readonly settings: Settings;
	private readonly host: string;
	private readonly port: number;
	private readonly secure: boolean;
	private readonly keyFile?: string | undefined;
	private readonly certFile?: string | undefined;
	private readonly apiToken: string;
	private readonly dataDir: string;
	private readonly dataServer: DataServer;
	private readonly networks: Networks;
	private readonly _upload: ReturnType<typeof initUploadHandlers>;
	/** Replication and local writes of network catalogs; started by {@link startCatalog}. */
	readonly catalog: CatalogService;
	/**
	 * Serialises parsing an import, however the file arrived. Parsing is where the
	 * memory actually goes: the file is held as a buffer, decompressed into a
	 * second buffer, decoded into a string and then parsed into an object graph,
	 * and the last two are usually several times the file. Chunking bounds what
	 * arrives on the wire, not that.
	 *
	 * Taken by every import entry point, uploaded or not — the uploaded ones reach
	 * it inside `withFile`, the rest through {@link serialiseImportHandlers}.
	 *
	 * What it guarantees is one parse body at a time. That is not a ceiling on
	 * peak memory, and nothing here should be read as claiming one: this server
	 * runs `JSON.parse` over the whole request frame before any handler is
	 * reached, so a large `parseFromJSON` argument already exists in memory before
	 * the lock can delay anything, and the previous import's object graph is still
	 * being serialised into its reply when the next parse starts. A real ceiling
	 * would mean streaming the request body and holding the permit across the
	 * response write.
	 */
	private readonly importLock = new Mutex();
	/**
	 * Aborted once, when the backend shuts down. Cancels the outgoing peer reads the API started
	 * (peer listing, manifest preview, add-from-peer). Unlike the network's own per-run dial
	 * controller it is never replaced by a reset or an identity restart.
	 */
	private readonly peerReadAbort = new AbortController();
	/** Closed synchronously when the shutdown begins; no new request or upgrade gets past it. */
	private accepting = true;
	/** Every request accepted before the gate closed, until its handler (and reply) finished. */
	private readonly acceptedRequests = new Set<Promise<void>>();
	private stopping: Promise<void> | null = null;
	private shutdownDeps!: ShutdownDeps;

	constructor(dataDir: string, dataServer: DataServer, networks: Networks, settings: Settings, options: APIServerOptions) {
		this.dataDir = dataDir;
		this.dataServer = dataServer;
		this.networks = networks;
		this.settings = settings;
		this.host = options.host;
		this.port = options.port;
		this.secure = options.secure;
		this.keyFile = options.keyFile;
		this.certFile = options.certFile;
		// Before anything else is built: an API without a usable token must not come up at all.
		this.ipc = options.ipc === true;
		this.onIpcDisconnect = options.onIpcDisconnect ?? (() => {});
		if (!this.ipc) assertUsableToken(options.apiToken);
		this.apiToken = this.ipc ? '' : options.apiToken!;
		const emitTo = (client: ClientSocket, event: string, data: any): void => this.emit(client, event, data);
		const broadcastFn = (event: string, data: any): void => this.broadcast(event, data);
		const broadcastExceptFn = (event: string, data: any, except?: unknown): void => this.broadcast(event, data, except as ClientSocket | undefined);
		const _events = initEventsHandlers(() => this.getCurrentPeerCounts(), emitTo);
		const _settings = initSettingsHandlers(this.settings);
		const _datasets = initDatasetsHandlers(this.dataServer);
		const _fs = initFsHandlers();
		this._upload = initUploadHandlers(dataDir, {}, this.importLock);
		const _lishs = initLISHsHandlers(
			this.dataServer,
			emitTo,
			broadcastFn,
			this.settings,
			lish => this.networks.getNetwork().signManifest(lish),
			() => this.networks.getNetwork().assertCanSign()
		);
		const _lishnets = initLISHnetsHandlers(this.networks, this.dataServer, broadcastFn, this.settings, _lishs.importManifestAdmitted, _lishs.runMutation, this.peerReadAbort.signal);
		this.catalog = new CatalogService({
			db: getDatabase(),
			getNetwork: () => this.networks.getNetwork(),
			networks: this.networks,
			freeDiskBytes: async () => {
				const space = await statfs(dataDir);
				return space.bavail * space.bsize;
			},
			emit: broadcastFn,
			limits: () => catalogLimits(this.settings.get('catalog')),
		});
		const _catalog = initCatalogHandlers({
			db: getDatabase(),
			service: this.catalog,
			getLISH: lishID => this.dataServer.get(lishID),
			localPeerID: () => this.networks.getNetwork().getNodeInfo()?.peerID,
			assertLishIDFree: (lishID, manifestHash, scope) => this.dataServer.assertLishIDFree(lishID, manifestHash, scope),
			topicPeers: networkID => this.networks.getTopicPeers(networkID),
			findHolder: (networkID, lishID, tryHolder) => findLISHHolder(this.networks.getRunningNetwork(), networkID, lishID, tryHolder),
			fetchManifest: (peerID, lishID, expectedPublisher) => withLISHClient(this.networks.getRunningNetwork(), peerID, this.peerReadAbort.signal, client => client.requestManifest(lishID, undefined, expectedPublisher)),
			importForDownload: (manifest, expectedPublisher, scope) =>
				_lishs.runMutation(() =>
					_lishs.importManifestAdmitted(manifest, this.settings.get('storage.downloadPath') ?? `~/${productName}/finished/`, {
						enableSharing: this.settings.get('network.autoStartSharing') ?? true,
						enableDownloading: true,
						expectedPublisher,
						catalog: { networkID: scope, get: _catalog.get },
					})
				),
		});
		const _identity = initIdentityHandlers(this.networks);
		const _transfer = initTransferHandlers(this.networks, this.dataServer, this.dataDir, emitTo, broadcastFn, this.settings, _lishs.startVerification, _lishs.finalizeDownloadAdmitted);
		// After the transfer handlers: a finished verification resumes the LISH's download through them.
		_lishs.resumePendingVerifications();
		const hasSubscribers = (event: string): boolean => {
			for (const client of this.clients) {
				if (client.data.subscribedEvents.has(event) || client.data.subscribedEvents.has('*')) return true;
			}
			return false;
		};
		const _system = initSystemHandlers(this.settings, broadcastFn, hasSubscribers, this.authenticatedTransport, this.dataDir);
		const networkAdmin = <P, R>(handler: (params: P) => R) => hostNetworkAdminHandler(this.authenticatedTransport, handler);
		_system.startPolling();
		const _relay = initRelayHandlers(this.networks, broadcastFn, hasSubscribers);
		_relay.startPolling();
		const _search = initSearchManager(this.networks, this.settings, broadcastFn);

		// One restart manager for every settings write: a change of a P2P setting goes live on the
		// running node, or through one controlled restart that keeps the transfers it tore down
		// until they are restored — also across a failed attempt.
		const networkRestart = new NetworkRestartManager({
			prepareMaintenance: () => this.networks.prepareMaintenance(),
			cancelRunOperations: () => this.networks.getNetwork().cancelRunOperations(),
			stopAllNetworks: () => this.networks.stopAllNetworks(),
			startEnabledNetworks: () => this.networks.startEnabledNetworks(),
			isRunning: () => this.networks.getNetwork().isRunning(),
			appliedNetworkConfig: () => this.networks.getNetwork().getAppliedNetworkConfig(),
			pauseTransfers: _transfer.pauseAll,
			pauseLISHMutations: _lishs.pauseForNetworkRestart,
			resumeLISHMutations: _lishs.resumeMutations,
			clearTransfers: () => _transfer.clearAll({ preserveRecovery: true }),
			restoreTransfers: _transfer.restoreAll,
			resumeTransfers: _transfer.resumeAll,
			downloadIntent: () => this.dataServer.getDownloadEnabledLishs(),
			applyLimits: network => applyNetworkLimits(network),
		});
		this.settings.setChangeApplier(change => networkRestart.apply(change));

		// Factory reset with per-category selection (each defaults to ON, so a
		// plain call wipes everything). Wipes happen at table level — never
		// per-row. On-disk LISH data files are deliberately left untouched, so
		// downloaded and seeded files survive. Connected clients are told to
		// reload since identity, networks and state change.
		const factoryReset = buildFactoryResetHandler({
			dataServer: this.dataServer,
			networks: this.networks,
			settings: this.settings,
			stopVerifyAll: _lishs.stopVerifyAll,
			stopCreate: _lishs.stopAllCreates,
			pauseAllLISHMutations: _lishs.pauseMutations,
			resumeAllLISHMutations: _lishs.resumeMutations,
			pauseAllTransfers: _transfer.pauseAll,
			clearAllTransfers: _transfer.clearAll,
			clearUploadRuntime: _transfer.clearUploads,
			restoreAllTransfers: _transfer.restoreAll,
			resumeAllTransfers: _transfer.resumeAll,
			restartManager: networkRestart,
			broadcastFn: broadcastExceptFn,
		});

		this.shutdownDeps = {
			stopBackgroundWork: () => {
				_search.stopAll();
				_system.stopPolling();
				_relay.stopPolling();
			},
			stopAllCreates: _lishs.stopAllCreates,
			drainAcceptedRequests: () => this.drainAcceptedRequests(),
			prepareMaintenance: () => this.networks.prepareMaintenance(),
			pauseAllTransfers: _transfer.pauseAll,
			pauseAllLISHMutations: _lishs.pauseMutations,
			stopVerifyAll: _lishs.stopVerifyAll,
			clearAllTransfers: _transfer.clearAll,
			cancelRunOperations: () => this.networks.getNetwork().cancelRunOperations(),
			stopAllNetworks: () => this.networks.stopAllNetworks(),
			clearUploadRuntime: _transfer.clearUploads,
			drainUploads: () => this._upload.stopAndDrain(),
			closeServer: async () => {
				await _system.close();
				await this.closeServer();
			},
		};

		this.handlers = {
			// Events
			'events.subscribe': _events.subscribe,
			'events.unsubscribe': _events.unsubscribe,
			// Settings
			'settings.get': _settings.get,
			'settings.set': _settings.set,
			'settings.list': _settings.list,
			'settings.getDefaults': _settings.getDefaults,
			'settings.reset': _settings.reset,
			'settings.factoryReset': factoryReset,
			'settings.exportToFile': _settings.exportToFile,
			'settings.parseFromFile': _settings.parseFromFile,
			'settings.parseFromUpload': (p, client) => this._upload.withFile(p, client, filePath => _settings.parseFromFile({ filePath })),
			'settings.parseFromJSON': _settings.parseFromJSON,
			'settings.parseFromURL': _settings.parseFromURL,
			'settings.applyImported': _settings.applyImported,
			// Identity
			'identity.get': _identity.get,
			'identity.exportToFile': _identity.exportToFile,
			'identity.parseFromFile': _identity.parseFromFile,
			'identity.parseFromUpload': (p, client) => this._upload.withFile(p, client, filePath => _identity.parseFromFile({ filePath })),
			'identity.parseFromJSON': _identity.parseFromJSON,
			'identity.parseFromURL': _identity.parseFromURL,
			'identity.applyImported': _identity.applyImported,
			'identity.regenerate': _identity.regenerate,
			// LISH Networks
			'lishnets.list': _lishnets.list,
			'lishnets.get': _lishnets.get,
			'lishnets.exists': _lishnets.exists,
			'lishnets.add': _lishnets.add,
			'lishnets.create': _lishnets.create,
			'catalog.status': _catalog.status,
			'catalog.list': _catalog.list,
			'catalog.get': _catalog.get,
			'catalog.roles': _catalog.roles,
			'catalog.categories': _catalog.categories,
			'catalog.createCategory': _catalog.createCategory,
			'catalog.renameCategory': _catalog.renameCategory,
			'catalog.deleteCategory': _catalog.deleteCategory,
			'catalog.add': _catalog.add,
			'catalog.update': _catalog.update,
			'catalog.delete': _catalog.delete,
			'catalog.grant': _catalog.grant,
			'catalog.revoke': _catalog.revoke,
			'catalog.renounce': _catalog.renounce,
			'catalog.report': _catalog.report,
			'catalog.reports': _catalog.reports,
			'catalog.compare': _catalog.compare,
			'catalog.rebuild': _catalog.rebuild,
			'catalog.unlock': _catalog.unlock,
			'catalog.reset': _catalog.reset,
			'catalog.download': _catalog.download,
			'catalog.addImage': _catalog.addImage,
			'catalog.image': _catalog.image,
			'lishnets.update': _lishnets.update,
			'lishnets.delete': _lishnets.delete,
			'lishnets.addIfNotExists': _lishnets.addIfNotExists,
			'lishnets.import': _lishnets.import,
			'lishnets.replace': _lishnets.replace,
			'lishnets.exportToFile': _lishnets.exportToFile,
			'lishnets.exportAllToFile': _lishnets.exportAllToFile,
			'lishnets.importFromFile': _lishnets.importFromFile,
			'lishnets.parseFromFile': _lishnets.parseFromFile,
			'lishnets.parseFromUpload': (p, client) => this._upload.withFile(p, client, path => _lishnets.parseFromFile({ path })),
			'lishnets.parseFromJSON': _lishnets.parseFromJSON,
			'lishnets.parseFromURL': _lishnets.parseFromURL,
			'lishnets.setEnabled': _lishnets.setEnabled,
			'lishnets.connect': _lishnets.connect,
			'lishnets.findPeer': _lishnets.findPeer,
			'lishnets.getAddresses': _lishnets.getAddresses,
			'lishnets.getPeers': _lishnets.getPeers,
			'lishnets.getPeerLishs': _lishnets.getPeerLishs,
			'lishnets.getPeerLish': _lishnets.getPeerLish,
			'lishnets.addPeerLish': _lishnets.addPeerLish,
			'lishnets.getNodeInfo': _lishnets.getNodeInfo,
			'lishnets.getStatus': _lishnets.getStatus,
			'lishnets.infoAll': _lishnets.infoAll,
			'lishnets.getBootstrapStatus': _lishnets.getBootstrapStatus,
			'lishnets.getAllBootstrapStatuses': _lishnets.getAllBootstrapStatuses,
			'lishnets.updateBootstrapPeers': _lishnets.updateBootstrapPeers,
			// Browse network — LISH search
			'search.startSearch': _search.startSearch,
			'search.cancelSearch': _search.cancelSearch,
			// LISHs
			'lishs.list': _lishs.list,
			'lishs.get': _lishs.get,
			'lishs.exportToFile': _lishs.exportToFile,
			'lishs.exportAllToFile': _lishs.exportAllToFile,
			'lishs.backup': _lishs.backup,
			'lishs.create': _lishs.create,
			'lishs.createSigned': (p, client) => {
				if (p.sign !== true) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, 'sign must be true');
				return _lishs.create(p, client);
			},
			'lishs.delete': _lishs.delete,
			'lishs.importFromFile': _lishs.importFromFile,
			'lishs.importFromJSON': _lishs.importFromJSON,
			'lishs.importFromURL': _lishs.importFromURL,
			'lishs.answerUnverified': _lishs.answerUnverified,
			'lishs.parseFromFile': _lishs.parseFromFile,
			'lishs.inspectFile': _lishs.inspectFile,
			'lishs.inspectFileChecksums': _lishs.inspectFileChecksums,
			'lishs.parseFromUpload': (p, client) => this._upload.withFile(p, client, filePath => _lishs.parseFromFile({ filePath })),
			'lishs.parseFromJSON': _lishs.parseFromJSON,
			'lishs.parseFromURL': _lishs.parseFromURL,
			'lishs.verify': _lishs.verify,
			'lishs.verifyAll': _lishs.verifyAll,
			'lishs.stopVerify': _lishs.stopVerify,
			'lishs.stopVerifyAll': _lishs.cancelVerifyAll,
			'lishs.stopCreate': _lishs.stopCreate,
			'lishs.move': _lishs.move,
			// Transfer
			'transfer.download': _transfer.download,
			'transfer.disableDownload': _transfer.disableDownload,
			'transfer.enableDownload': _transfer.enableDownload,
			'transfer.disableUpload': _transfer.disableUpload,
			'transfer.enableUpload': _transfer.enableUpload,
			'transfer.getActiveTransfers': _transfer.getActiveTransfers,
			'transfer.subscribePeers': _transfer.subscribePeers,
			'transfer.unsubscribePeers': _transfer.unsubscribePeers,
			'transfer.debugPeers': _transfer.debugPeers,
			'transfer.findPeers': _transfer.findPeers,
			// Datasets
			'datasets.getDatasets': _datasets.getDatasets,
			'datasets.getDataset': _datasets.getDataset,
			// Filesystem
			'fs.info': _fs.info,
			'fs.list': _fs.list,
			'fs.readText': _fs.readText,
			'fs.readCompressed': _fs.readCompressed,
			'fs.delete': _fs.delete,
			'fs.mkdir': _fs.mkdir,
			'fs.open': _fs.open,
			'fs.rename': _fs.rename,
			'fs.exists': _fs.exists,
			'fs.writeText': _fs.writeText,
			'fs.writeCompressed': _fs.writeCompressed,
			// Import file upload
			'upload.begin': this._upload.begin,
			'upload.chunk': this._upload.chunk,
			'upload.end': this._upload.end,
			'upload.abort': this._upload.abort,
			// System
			'system.ram': _system.ram,
			'system.storage': _system.storage,
			'system.cpu': _system.cpu,
			'system.setVolume': _system.setVolume,
			'system.getVolume': _system.getVolume,
			...createTimeApiHandlers(_system, this.authenticatedTransport),
			'system.network': async (_params, client) => networkStateForClient(await _system.network(), this.authenticatedTransport, client.data.isLocalClient),
			'system.networkApply': networkAdmin(_system.networkApply),
			'system.network.acknowledgeInterrupted': networkAdmin(_system.acknowledgeNetwork),
			'system.wifiScan': networkAdmin(_system.wifiScan),
			'system.wifiConnect': networkAdmin(_system.wifiConnect),
			'system.wifiDisconnect': networkAdmin(_system.wifiDisconnect),
			// Relay
			'relay.stats': _relay.stats,
		};
		serialiseImportHandlers(this.handlers, this.importLock, client => this.clients.has(client));
	}

	private get authenticatedTransport(): boolean {
		return this.ipc || !!this.apiToken;
	}

	private openClient(client: ClientSocket): void {
		if (!this.accepting) {
			client.close();
			return;
		}
		this.clients.add(client);
		console.log(`[API] Client connected (${this.clients.size} total)`);
	}

	private closeClient(client: ClientSocket): void {
		this.clients.delete(client);
		unsubscribeAllPeers(client);
		this._upload.closeClient(client);
		console.log(`[API] Client disconnected (${this.clients.size} total)`);
	}

	/** Start reading early enough to observe the parent exiting during network startup. */
	prepareIPC(): void {
		if (!this.ipc || this.stdio) return;
		this._upload.wipe();
		this.stdio = new StdioTransport({
			open: client => this.openClient(client),
			close: client => this.closeClient(client),
			message: (client, message) => this.handleMessage(client, message),
			disconnect: failed => this.onIpcDisconnect(failed),
		});
		const stdio = this.stdio;
		// Only the app process holds the Location Services grant that reveals macOS Wi-Fi names.
		if (process.platform === 'darwin') setHostApp(request => stdio.hostCall(request));
		this.stdio.start();
	}

	start(): void {
		this.networks.onPeerCountChange = counts => {
			for (const client of this.clients) this.emit(client, 'peers:count', counts);
		};
		this.networks.onBootstrapStatusChange = (networkID, status) => {
			this.broadcast('lishnets:bootstrapStatus', { networkID, status });
		};
		if (this.ipc) {
			this.prepareIPC();
			this.stdio!.ready();
			console.log('[API] Desktop IPC ready');
			return;
		}
		const self = this;
		// Uploads are client-supplied bytes on our disk, and a transfer interrupted
		// by a kill leaves one behind with nobody left to abort it.
		this._upload.wipe();
		const serverConfig: Parameters<typeof Bun.serve<ClientData>>[0] = {
			port: this.port,
			hostname: this.host,
			fetch(req, server): Response | undefined {
				const url = new URL(req.url);
				// Liveness probe used by docker-compose healthcheck and external
				// orchestrators. Placed before auth + per-request log so probes
				// don't need a token and don't pollute traces at probe cadence.
				const probe = handleHealthProbe(req);
				if (probe) return probe;
				console.log(`[API] Incoming request: ${req.method} ${url.pathname}`);
				if (req.method === 'OPTIONS' && url.pathname === '/status') return self.statusOptionsResponse();
				if (url.pathname === '/status') return self.statusResponse(url);
				if (!self.isAuthorized(url)) return self.unauthorizedResponse();
				if (!self.accepting) return new Response(SHUTTING_DOWN, { status: 503 });
				const clientIP = server.requestIP(req)?.address ?? '';
				const upgraded = server.upgrade(req, {
					data: { subscribedEvents: new Set<string>(), isLocalClient: isLocalClientAddress(clientIP, getLocalAddresses()) },
				});
				if (upgraded) return undefined;
				return new Response('Expected WebSocket', { status: 400 });
			},
			websocket: {
				// Bun's default is 16 MiB, and an oversized frame closes the socket
				// with nothing the caller can read as an error. Must live inside the
				// `websocket` object — at the top level of the config it type-checks
				// and is then ignored at runtime.
				maxPayloadLength: MAX_API_MESSAGE_SIZE,
				open(ws): void {
					self.openClient(ws);
				},
				close(ws): void {
					self.closeClient(ws);
				},
				async message(ws, message): Promise<void> {
					// A binary frame must not be run through toString(): it is a
					// request envelope around raw bytes, and decoding it as UTF-8
					// would replace every invalid sequence before it is ever read.
					await self.handleMessage(ws, message);
				},
			},
		};
		if (this.secure) {
			if (!this.keyFile || !this.certFile) throw new Error('--secure requires --privkey and --pubkey');
			serverConfig.tls = {
				key: Bun.file(this.keyFile),
				cert: Bun.file(this.certFile),
			};
		}
		this.server = Bun.serve<ClientData>(serverConfig);

		const actualPort = this.server.port;

		const protocol = this.secure ? 'wss' : 'ws';
		console.log('[API] Token authentication required');
		console.log(`[API] WebSocket server listening on ${protocol}://${this.host}:${actualPort}`);
	}

	/**
	 * Shut the API down and drain everything it started. The gate closes, outgoing peer reads
	 * and network waits are cancelled — also for a network run a reset accepted earlier still
	 * starts — all synchronously, before the first await. Resolves when nothing the API
	 * admitted can touch the database any more; rejects when something did not stop, in which
	 * case the caller must not close the database. Repeated calls share one result.
	 */
	/**
	 * Start following the catalogs of joined networks, once the networks are up. Inbound catalog
	 * streams and gossip reach the catalog only from here on.
	 */
	startCatalog(): void {
		this.networks.getNetwork().setCatalogHooks({
			onStream: (stream, remotePeer, signal) => this.catalog.serve(stream, remotePeer, signal),
			onReportStream: (stream, remotePeer, signal) => this.catalog.reports.serve(stream, remotePeer, signal),
			onGossip: (networkID, message, _publisher, forwarder) => this.catalog.onGossip(networkID, message, forwarder),
		});
		this.catalog.start();
	}

	stop(): Promise<void> {
		if (!this.stopping) {
			// Fixtures that build the server from its prototype have no catalog. Its rounds end
			// before the drain finishes, so none of them writes after the database is closed.
			const catalogStopped = this.catalog?.stop() ?? Promise.resolve();
			this.accepting = false;
			this.stdio?.beginShutdown();
			this.peerReadAbort.abort(new Error(SHUTTING_DOWN));
			this.networks.getNetwork().cancelRunOperations(true);
			this.stopping = Promise.all([catalogStopped, drainForShutdown(this.shutdownDeps)]).then(() => undefined);
		}
		return this.stopping;
	}

	/** Close client sockets and the listener; nothing is left to answer them. */
	private async closeServer(): Promise<void> {
		if (this.stdio) {
			await this.stdio.stop();
			this.stdio = null;
		}
		for (const client of this.clients) {
			try {
				client.close();
			} catch {}
		}
		if (this.server) {
			await this.server.stop(true);
			this.server = null;
		}
	}

	private isAuthorized(url: URL): boolean {
		return requestHasToken(url, this.apiToken);
	}

	private jsonResponse(data: unknown, status: number = 200): Response {
		return new Response(JSON.stringify(data), {
			status,
			headers: {
				'content-type': 'application/json; charset=utf-8',
				'access-control-allow-origin': '*',
				'cache-control': 'no-store',
			},
		});
	}

	private statusOptionsResponse(): Response {
		return new Response(null, {
			status: 204,
			headers: {
				'access-control-allow-origin': '*',
				'access-control-allow-methods': 'GET, OPTIONS',
				'access-control-allow-headers': 'content-type',
				'cache-control': 'no-store',
			},
		});
	}

	private unauthorizedResponse(): Response {
		return this.jsonResponse({ ok: false, authRequired: true, authenticated: false, error: 'UNAUTHORIZED' }, 401);
	}

	private statusResponse(url: URL): Response {
		const authRequired = !!this.apiToken;
		const authenticated = this.isAuthorized(url);
		return this.jsonResponse(
			{
				ok: authenticated,
				authRequired,
				authenticated,
				...(authenticated ? {} : { error: 'UNAUTHORIZED' }),
			},
			authenticated ? 200 : 401
		);
	}

	private async handleMessage(client: ClientSocket, message: string | Buffer): Promise<void> {
		let req: Request;
		try {
			req = typeof message === 'string' ? JSON.parse(message) : decodeBinaryRequest(message);
			if (!req || typeof req !== 'object' || Array.isArray(req)) throw new CodedError(ErrorCodes.PARSE_ERROR);
		} catch (err) {
			// A frame rejected on a real limit reports that limit rather than a
			// blanket parse failure, and carries the request id when the decoder got
			// far enough to read one — otherwise the caller waits for a reply that
			// can never be matched to it.
			const coded = err instanceof CodedError ? err : null;
			const id = err instanceof BinaryFrameError ? err.requestID : null;
			client.send(JSON.stringify({ id, error: coded?.code ?? ErrorCodes.PARSE_ERROR, ...(coded?.detail !== undefined && { errorDetail: coded.detail }) }));
			return;
		}

		if (!req.method) {
			client.send(JSON.stringify({ id: req.id, error: ErrorCodes.METHOD_REQUIRED }));
			return;
		}

		if (!this.accepting) {
			client.send(JSON.stringify({ id: req.id, error: ErrorCodes.INTERNAL_ERROR, errorDetail: SHUTTING_DOWN }));
			return;
		}
		// Registered before the handler's first await, so a shutdown that closes the gate right
		// after this frame still waits for it; removed only once the reply has been sent.
		const running = this.respond(client, req);
		this.acceptedRequests.add(running);
		try {
			await running;
		} finally {
			this.acceptedRequests.delete(running);
		}
	}

	private async respond(client: ClientSocket, req: Request): Promise<void> {
		try {
			const result = await this.execute(client, req.method, req.params || {});
			client.send(JSON.stringify({ id: req.id, result }));
		} catch (err: any) {
			// Request parameters and error text are never logged: either can carry a private key,
			// a password or file content.
			console.error(`[API] Error executing ${methodForLog(this.handlers, req.method)}: ${errorCodeForLog(err)}`);
			if (err instanceof CodedError) client.send(JSON.stringify({ id: req.id, error: err.code, ...(err.detail !== undefined && { errorDetail: err.detail }) }));
			else client.send(JSON.stringify({ id: req.id, error: ErrorCodes.INTERNAL_ERROR, errorDetail: err.message }));
		}
	}

	/** Resolve once every request accepted before the gate closed has finished. */
	private async drainAcceptedRequests(): Promise<void> {
		while (this.acceptedRequests.size > 0) await Promise.all(this.acceptedRequests);
	}

	// --- API dispatch table and core handlers ---
	private handlers!: Record<string, (params: any, client: ClientSocket) => any>;

	private async execute(client: ClientSocket, method: string, params: Record<string, any>): Promise<any> {
		console.log(`[API] Executing method: ${methodForLog(this.handlers, method)}`);
		const handler = this.handlers[method];
		if (!handler) throw new CodedError(ErrorCodes.UNKNOWN_METHOD, method);
		return handler.call(this, params, client);
	}

	private getCurrentPeerCounts(): PeerCountEntry[] {
		const enabled = this.networks.getEnabled();
		return enabled.map(net => {
			const health = this.networks.getMeshHealth(net.networkID);
			return {
				networkID: net.networkID,
				count: this.networks.getTopicPeers(net.networkID).length,
				meshSize: health.meshSize,
				stableSinceMs: health.stableSinceMs,
				medianScore: health.medianScore,
			};
		});
	}

	private emit(client: ClientSocket, event: string, data: any): void {
		if (client.data.subscribedEvents.has(event) || client.data.subscribedEvents.has('*')) client.send(JSON.stringify({ event, data }));
	}

	broadcastEvent(event: string, data: any): void {
		this.broadcast(event, data);
	}

	/**
	 * Send `event` to every subscribed client, optionally skipping one.
	 *
	 * `except` exists for events whose whole point is "somebody else did this": the client
	 * that asked gets the RPC answer and acts on that, and would only be talked over by the
	 * broadcast — a factory reset reloading the very tab that is about to show its result.
	 */
	private broadcast(event: string, data: any, except?: ClientSocket): void {
		const sharedMessage = event === 'system:network' || event === 'system:timeChanged' ? null : JSON.stringify({ event, data });
		const sent = fanOutEvent(
			this.clients,
			event,
			client => {
				if (sharedMessage !== null) return sharedMessage;
				const state = event === 'system:network' ? networkStateForClient(data as NetworkStateInfo, this.authenticatedTransport, client.data.isLocalClient) : timeStatusForClient(data as SystemTimeStatus, this.authenticatedTransport, client.data.isLocalClient);
				return JSON.stringify({ event, data: state });
			},
			except
		);
		if (event.startsWith('transfer.')) {
			const d = data as any;
			const extra = d.peers !== undefined ? ` peers=${d.peers}` : '';
			const speed = d.bytesPerSecond !== undefined ? ` speed=${Math.round(d.bytesPerSecond / 1024)}KB/s` : '';
			const chunks = d.downloadedChunks !== undefined ? ` ${d.downloadedChunks}/${d.totalChunks}` : '';
			console.log(`[TRANSFER] ${event}${chunks}${extra}${speed} → ${sent}/${this.clients.size} clients`);
		}
	}
}
