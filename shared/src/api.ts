import { type NetworkStatus, type NetworkNodeInfo, type NetworkInfo, type PeerListEntry, type PeerLishEntry, type IPeerLishDetail, type ILISHFileInspectionResult, type LishSearchResult, type Dataset, type FsInfo, type FsListResult, type IPathExistsResult, type IWriteResult, type ILISHListResult, type ISettingsImportResult, type SuccessResponse, type SetLISHNetworkEnabledResponse, type CreateLISHResponse, type ImportLISHResponse, type DownloadResponse, type FactoryResetResponse, type LISHNetworkConfig, type LISHNetworkDefinition, type LISHNetworkDraft, type IStoredLISH, type ILISHDetail, type ILISH, type LISHSortField, type SortOrder, type CompressionAlgorithm, type BootstrapStatus, type ICatalogItem, type ICatalogItemPage, type ICatalogRole, type ICatalogCategory, type ICatalogSyncStatus, type ICatalogItemMetadata, type IImageRef, type CatalogGrantableRole, type CatalogRole, type ICatalogReports, type ICatalogReportOutboxItem } from './index.ts';
import { CodedError, ErrorCodes } from './errors.ts';
import { toNetworkMutationResponse, type NetworkMutationResponse } from './network-mutation.ts';

type EventCallback = (data: any) => void;

/**
 * RPC surface used by browser, native and CLI clients.
 */
export interface IRpcClient {
	call<T = any>(method: string, params?: Record<string, any>, timeoutMs?: number): Promise<T>;
	on(event: string, callback: EventCallback): (() => void) | void;
	off(event: string, callback: EventCallback): void;
}

export type IWsClient = IRpcClient;

/**
 * High-level API client independent of the underlying transport.
 * Can be used in both browser and CLI environments.
 */
export class API {
	private client: IWsClient;
	readonly datasets: DatasetsAPI;
	readonly fs: FsAPI;
	readonly settings: SettingsAPI;
	readonly identity: IdentityAPI;
	readonly lishnets: LISHnetsAPI;
	readonly lishs: LISHsAPI;
	readonly transfer: TransferAPI;
	readonly search: SearchAPI;
	readonly upload: UploadAPI;
	readonly catalog: CatalogAPI;

	constructor(client: IWsClient) {
		this.client = client;
		this.datasets = new DatasetsAPI(client);
		this.fs = new FsAPI(client);
		this.settings = new SettingsAPI(client);
		this.identity = new IdentityAPI(client);
		this.lishnets = new LISHnetsAPI(client);
		this.lishs = new LISHsAPI(client);
		this.transfer = new TransferAPI(client);
		this.search = new SearchAPI(client);
		this.upload = new UploadAPI(client);
		this.catalog = new CatalogAPI(client);
	}

	// Raw call access. `timeoutMs` is forwarded to the client, which arms a timer only
	// when one is asked for — without it a request the server accepts and never answers
	// leaves the caller waiting for as long as the socket stays open.
	call<T = any>(method: string, params?: Record<string, any>, timeoutMs?: number): Promise<T> {
		return this.client.call<T>(method, params, timeoutMs);
	}

	on(event: string, callback: EventCallback): (() => void) | void {
		return this.client.on(event, callback);
	}

	off(event: string, callback: EventCallback): void {
		this.client.off(event, callback);
	}

	subscribe(...events: string[]): Promise<boolean> {
		return this.client.call<boolean>('events.subscribe', { events });
	}

	unsubscribe(...events: string[]): Promise<boolean> {
		return this.client.call<boolean>('events.unsubscribe', { events });
	}
}

/**
 * How long an abort may wait for the server to finish clearing the upload. Long
 * enough to cover a chunk write and an unlink on a slow disk, short enough that
 * a modal blocked on it does not become permanent.
 */
const UPLOAD_ABORT_TIMEOUT_MS = 60_000;

/**
 * Import file uploads. The transfer itself lives in the frontend's
 * `uploadImportFile`, which drives `upload.begin` / `chunk` / `end` directly;
 * what belongs here is the one call a caller makes on its own — discarding a
 * finished upload it decided not to import after all.
 */
class UploadAPI {
	private client: IWsClient;
	constructor(client: IWsClient) {
		this.client = client;
	}

	/**
	 * Throw away an upload without importing it. Safe to call for an id the
	 * server no longer knows: an upload already gone is the outcome asked for.
	 *
	 * The server waits for whatever operation the abort interrupted and then for
	 * the file to actually leave the disk before it answers, so this call is a
	 * barrier and not a request — a caller may start its next transfer the moment
	 * it resolves. It can therefore take as long as that operation does, which is
	 * exactly why it goes out with a timeout: without one a reply lost on a socket
	 * that stays open leaves the caller waiting for good.
	 */
	abort(uploadID: string, timeoutMs: number = UPLOAD_ABORT_TIMEOUT_MS): Promise<void> {
		return this.client.call<void>('upload.abort', { uploadID }, timeoutMs);
	}
}

class DatasetsAPI {
	private client: IWsClient;
	constructor(client: IWsClient) {
		this.client = client;
	}

	list(): Promise<Dataset[]> {
		return this.client.call<Dataset[]>('datasets.getDatasets');
	}

	get(id: string): Promise<Dataset> {
		return this.client.call<Dataset>('datasets.getDataset', { id });
	}
}

class FsAPI {
	private client: IWsClient;
	constructor(client: IWsClient) {
		this.client = client;
	}

	info(): Promise<FsInfo> {
		return this.client.call<FsInfo>('fs.info');
	}

	list(path?: string): Promise<FsListResult> {
		return this.client.call<FsListResult>('fs.list', { path });
	}

	async readText(path: string): Promise<string> {
		const result = await this.client.call<{ content: string }>('fs.readText', { path });
		return result.content;
	}

	/**
	 * Read a file through the backend, which decompresses it when the extension
	 * (or `algorithm`) says so. With `prettyJSON` the backend also re-indents the
	 * JSON, so the caller never parses or re-serialises it.
	 */
	async readCompressed(path: string, algorithm?: CompressionAlgorithm, prettyJSON?: boolean): Promise<string> {
		const result = await this.client.call<{ content: string }>('fs.readCompressed', { path, algorithm, prettyJSON });
		return result.content;
	}

	delete(path: string): Promise<{ success: boolean }> {
		return this.client.call<{ success: boolean }>('fs.delete', { path });
	}

	mkdir(path: string): Promise<{ success: boolean }> {
		return this.client.call<{ success: boolean }>('fs.mkdir', { path });
	}

	open(path: string): Promise<{ success: boolean }> {
		return this.client.call<{ success: boolean }>('fs.open', { path });
	}

	rename(path: string, newName: string): Promise<{ success: boolean }> {
		return this.client.call<{ success: boolean }>('fs.rename', { path, newName });
	}

	exists(path: string): Promise<IPathExistsResult> {
		return this.client.call<IPathExistsResult>('fs.exists', { path });
	}

	writeText(path: string, content: string): Promise<IWriteResult> {
		return this.client.call<IWriteResult>('fs.writeText', { path, content });
	}

	writeCompressed(path: string, content: string, algorithm: CompressionAlgorithm = 'gzip'): Promise<IWriteResult> {
		return this.client.call<IWriteResult>('fs.writeCompressed', { path, content, algorithm });
	}
}

class SettingsAPI {
	private client: IWsClient;
	constructor(client: IWsClient) {
		this.client = client;
	}

	get<T = any>(path?: string): Promise<T> {
		return this.client.call<T>('settings.get', { path });
	}

	set(path: string, value: any): Promise<boolean> {
		return this.client.call<boolean>('settings.set', { path, value });
	}

	list<T = any>(): Promise<T> {
		return this.client.call<T>('settings.list');
	}

	getDefaults<T = any>(): Promise<T> {
		return this.client.call<T>('settings.getDefaults');
	}

	reset<T = any>(): Promise<T> {
		return this.client.call<T>('settings.reset');
	}

	/**
	 * Factory reset with per-category selection (each defaults to ON except
	 * `peers`). Wipes the selected categories: settings → defaults, identity →
	 * new peer ID + cleared peerstore, downloads → all LISH records (on-disk
	 * files kept), networks → all lishnets, peers → discovered peerstore records
	 * only (identity key preserved). The UI should reload afterwards.
	 */
	factoryReset(options?: { settings?: boolean; identity?: boolean; downloads?: boolean; networks?: boolean; peers?: boolean }): Promise<FactoryResetResponse> {
		return this.client.call<FactoryResetResponse>('settings.factoryReset', options ?? {});
	}

	exportToFile(filePath: string, minifyJSON: boolean = false, compress: boolean = false, compressionAlgorithm: CompressionAlgorithm = 'gzip'): Promise<IWriteResult> {
		return this.client.call<IWriteResult>('settings.exportToFile', { filePath, minifyJSON, compress, compressionAlgorithm });
	}

	parseFromFile<T = Record<string, unknown>>(filePath: string): Promise<T> {
		return this.client.call<T>('settings.parseFromFile', { filePath });
	}

	/** Parse a finished upload. The server reads and deletes it; no path is ever exposed. */
	parseFromUpload<T = Record<string, unknown>>(uploadID: string): Promise<T> {
		return this.client.call<T>('settings.parseFromUpload', { uploadID });
	}

	parseFromJSON<T = Record<string, unknown>>(json: string): Promise<T> {
		return this.client.call<T>('settings.parseFromJSON', { json });
	}

	parseFromURL<T = Record<string, unknown>>(url: string): Promise<T> {
		return this.client.call<T>('settings.parseFromURL', { url });
	}

	applyImported(data: Record<string, unknown>): Promise<ISettingsImportResult> {
		return this.client.call<ISettingsImportResult>('settings.applyImported', { data });
	}
}

export interface IdentityBackup {
	peerID: string;
	privateKey: string;
}

class IdentityAPI {
	private client: IWsClient;
	constructor(client: IWsClient) {
		this.client = client;
	}

	get(): Promise<IdentityBackup> {
		return this.client.call<IdentityBackup>('identity.get');
	}

	exportToFile(filePath: string, minifyJSON?: boolean, compress?: boolean, compressionAlgorithm?: CompressionAlgorithm): Promise<SuccessResponse> {
		return this.client.call<SuccessResponse>('identity.exportToFile', { filePath, minifyJSON, compress, compressionAlgorithm });
	}

	parseFromFile(filePath: string): Promise<IdentityBackup> {
		return this.client.call<IdentityBackup>('identity.parseFromFile', { filePath });
	}

	/** Parse a finished upload. The server reads and deletes it; no path is ever exposed. */
	parseFromUpload(uploadID: string): Promise<IdentityBackup> {
		return this.client.call<IdentityBackup>('identity.parseFromUpload', { uploadID });
	}

	parseFromJSON(json: string): Promise<IdentityBackup> {
		return this.client.call<IdentityBackup>('identity.parseFromJSON', { json });
	}

	parseFromURL(url: string): Promise<IdentityBackup> {
		return this.client.call<IdentityBackup>('identity.parseFromURL', { url });
	}

	applyImported(privateKey: string): Promise<SuccessResponse> {
		return this.client.call<SuccessResponse>('identity.applyImported', { privateKey });
	}

	regenerate(): Promise<SuccessResponse> {
		return this.client.call<SuccessResponse>('identity.regenerate');
	}
}

class LISHnetsAPI {
	private client: IWsClient;
	constructor(client: IWsClient) {
		this.client = client;
	}

	list(): Promise<LISHNetworkConfig[]> {
		return this.client.call<LISHNetworkConfig[]>('lishnets.list');
	}

	get(networkID: string): Promise<LISHNetworkConfig | undefined> {
		return this.client.call<LISHNetworkConfig | undefined>('lishnets.get', { networkID });
	}

	exists(networkID: string): Promise<boolean> {
		return this.client.call<boolean>('lishnets.exists', { networkID });
	}

	add(network: LISHNetworkConfig): Promise<boolean> {
		return this.client.call<boolean>('lishnets.add', { network });
	}

	/** Found a new network owned by this node; the backend makes its ID, salt and signature. */
	create(network: LISHNetworkDraft, enabled: boolean = false): Promise<LISHNetworkConfig> {
		return this.client.call<LISHNetworkConfig>('lishnets.create', { network, enabled });
	}

	/** {@link create} reporting whether the running node applied it. */
	async createDetailed(network: LISHNetworkDraft, enabled: boolean = false): Promise<NetworkMutationResponse<LISHNetworkConfig>> {
		return toNetworkMutationResponse<LISHNetworkConfig>(await this.client.call<unknown>('lishnets.create', { network, enabled, detailed: true }));
	}

	update(network: LISHNetworkConfig): Promise<boolean> {
		return this.client.call<boolean>('lishnets.update', { network });
	}

	delete(networkID: string): Promise<boolean> {
		return this.client.call<boolean>('lishnets.delete', { networkID });
	}

	addIfNotExists(network: LISHNetworkDefinition): Promise<boolean> {
		return this.client.call<boolean>('lishnets.addIfNotExists', { network });
	}

	import(networks: LISHNetworkDefinition[]): Promise<number> {
		return this.client.call<number>('lishnets.import', { networks });
	}

	replace(networks: LISHNetworkConfig[]): Promise<boolean> {
		return this.client.call<boolean>('lishnets.replace', { networks });
	}

	exportToFile(networkID: string, filePath: string, minifyJSON?: boolean, compress?: boolean, compressionAlgorithm?: CompressionAlgorithm): Promise<SuccessResponse> {
		return this.client.call<SuccessResponse>('lishnets.exportToFile', { networkID, filePath, minifyJSON: minifyJSON, compress, compressionAlgorithm });
	}

	exportAllToFile(filePath: string, minifyJSON?: boolean, compress?: boolean, compressionAlgorithm?: CompressionAlgorithm): Promise<SuccessResponse> {
		return this.client.call<SuccessResponse>('lishnets.exportAllToFile', { filePath, minifyJSON: minifyJSON, compress, compressionAlgorithm });
	}

	// Runtime methods

	importFromFile(path: string, enabled = false): Promise<LISHNetworkConfig[]> {
		return this.client.call<LISHNetworkConfig[]>('lishnets.importFromFile', { path, enabled });
	}

	parseFromFile(path: string): Promise<LISHNetworkDefinition[]> {
		return this.client.call<LISHNetworkDefinition[]>('lishnets.parseFromFile', { path });
	}

	/** Parse a finished upload. The server reads and deletes it; no path is ever exposed. */
	parseFromUpload(uploadID: string): Promise<LISHNetworkDefinition[]> {
		return this.client.call<LISHNetworkDefinition[]>('lishnets.parseFromUpload', { uploadID });
	}

	parseFromJSON(json: string): Promise<LISHNetworkDefinition[]> {
		return this.client.call<LISHNetworkDefinition[]>('lishnets.parseFromJSON', { json });
	}

	parseFromURL(url: string): Promise<LISHNetworkDefinition[]> {
		return this.client.call<LISHNetworkDefinition[]>('lishnets.parseFromURL', { url });
	}

	setEnabled(networkID: string, enabled: boolean): Promise<SetLISHNetworkEnabledResponse> {
		return this.client.call<SetLISHNetworkEnabledResponse>('lishnets.setEnabled', { networkID, enabled });
	}

	connect(networkID: string, multiaddr: string): Promise<SuccessResponse> {
		return this.client.call<SuccessResponse>('lishnets.connect', { networkID, multiaddr });
	}

	findPeer(networkID: string, peerID: string): Promise<any> {
		return this.client.call<any>('lishnets.findPeer', { networkID, peerID });
	}

	getAddresses(networkID: string): Promise<string[]> {
		return this.client.call<string[]>('lishnets.getAddresses', { networkID });
	}

	getPeers(networkID?: string): Promise<PeerListEntry[]> {
		return this.client.call<PeerListEntry[]>('lishnets.getPeers', { networkID });
	}

	getPeerLishs(peerID: string, networkID: string): Promise<{ lishs: PeerLishEntry[] | null }> {
		return this.client.call<{ lishs: PeerLishEntry[] | null }>('lishnets.getPeerLishs', { peerID, networkID });
	}

	/** `expectedPublisher`: Peer ID of the row the user picked, `null` for an unsigned row, omitted when unknown. */
	getPeerLish(lishID: string, peerID: string, networkID: string, expectedPublisher?: string | null): Promise<IPeerLishDetail | null> {
		return this.client.call<IPeerLishDetail | null>('lishnets.getPeerLish', { lishID, peerID, networkID, ...(expectedPublisher !== undefined ? { expectedPublisher } : {}) });
	}

	addPeerLish(lishID: string, peerID: string, networkID: string, expectedPublisher?: string | null): Promise<{ lishID: string }> {
		return this.client.call<{ lishID: string }>('lishnets.addPeerLish', { lishID, peerID, networkID, ...(expectedPublisher !== undefined ? { expectedPublisher } : {}) });
	}

	getNodeInfo(): Promise<NetworkNodeInfo> {
		return this.client.call<NetworkNodeInfo>('lishnets.getNodeInfo');
	}

	getStatus(networkID: string): Promise<NetworkStatus> {
		return this.client.call<NetworkStatus>('lishnets.getStatus', { networkID });
	}

	infoAll(): Promise<NetworkInfo[]> {
		return this.client.call<NetworkInfo[]>('lishnets.infoAll');
	}

	getBootstrapStatus(networkID: string): Promise<BootstrapStatus | null> {
		return this.client.call<BootstrapStatus | null>('lishnets.getBootstrapStatus', { networkID });
	}

	getAllBootstrapStatuses(): Promise<BootstrapStatus[]> {
		return this.client.call<BootstrapStatus[]>('lishnets.getAllBootstrapStatuses');
	}

	updateBootstrapPeers(networkID: string, bootstrapPeers: string[]): Promise<LISHNetworkConfig> {
		return this.client.call<LISHNetworkConfig>('lishnets.updateBootstrapPeers', { networkID, bootstrapPeers });
	}
	// Detailed variants: what the request stored and whether the running node applied it. An
	// older server answers with the plain value, which comes back marked `legacy` — never as
	// applied. See NetworkMutationOutcome.

	async addDetailed(network: LISHNetworkConfig): Promise<NetworkMutationResponse<boolean>> {
		return toNetworkMutationResponse<boolean>(await this.client.call<unknown>('lishnets.add', { network, detailed: true }));
	}

	async updateDetailed(network: LISHNetworkConfig): Promise<NetworkMutationResponse<boolean>> {
		return toNetworkMutationResponse<boolean>(await this.client.call<unknown>('lishnets.update', { network, detailed: true }));
	}

	async deleteDetailed(networkID: string): Promise<NetworkMutationResponse<boolean>> {
		return toNetworkMutationResponse<boolean>(await this.client.call<unknown>('lishnets.delete', { networkID, detailed: true }));
	}

	async addIfNotExistsDetailed(network: LISHNetworkDefinition): Promise<NetworkMutationResponse<boolean>> {
		return toNetworkMutationResponse<boolean>(await this.client.call<unknown>('lishnets.addIfNotExists', { network, detailed: true }));
	}

	async importFromFileDetailed(path: string, enabled = false): Promise<NetworkMutationResponse<LISHNetworkConfig[]>> {
		return toNetworkMutationResponse<LISHNetworkConfig[]>(await this.client.call<unknown>('lishnets.importFromFile', { path, enabled, detailed: true }));
	}

	async replaceDetailed(networks: LISHNetworkConfig[]): Promise<NetworkMutationResponse<boolean>> {
		return toNetworkMutationResponse<boolean>(await this.client.call<unknown>('lishnets.replace', { networks, detailed: true }));
	}

	async updateBootstrapPeersDetailed(networkID: string, bootstrapPeers: string[]): Promise<NetworkMutationResponse<LISHNetworkConfig>> {
		return toNetworkMutationResponse<LISHNetworkConfig>(await this.client.call<unknown>('lishnets.updateBootstrapPeers', { networkID, bootstrapPeers, detailed: true }));
	}
}

class LISHsAPI {
	private client: IWsClient;
	constructor(client: IWsClient) {
		this.client = client;
	}

	list(sortBy?: LISHSortField, sortOrder?: SortOrder): Promise<ILISHListResult> {
		return this.client.call<ILISHListResult>('lishs.list', { sortBy, sortOrder });
	}

	get(lishID: string): Promise<ILISHDetail | null> {
		return this.client.call<ILISHDetail | null>('lishs.get', { lishID });
	}

	exportToFile(lishID: string, filePath: string, minifyJSON?: boolean, compress?: boolean, compressionAlgorithm?: CompressionAlgorithm): Promise<SuccessResponse> {
		return this.client.call<SuccessResponse>('lishs.exportToFile', { lishID, filePath, minifyJSON, compress, compressionAlgorithm });
	}

	exportAllToFile(filePath: string, minifyJSON?: boolean, compress?: boolean, compressionAlgorithm?: CompressionAlgorithm): Promise<SuccessResponse> {
		return this.client.call<SuccessResponse>('lishs.exportAllToFile', { filePath, minifyJSON, compress, compressionAlgorithm });
	}

	backup(): Promise<IStoredLISH[]> {
		return this.client.call<IStoredLISH[]>('lishs.backup');
	}

	async create(dataPath: string, lishFile?: string, addToSharing?: boolean, addToDownloading?: boolean, name?: string, description?: string, algorithm?: string, chunkSize?: number, threads?: number, minifyJSON?: boolean, compress?: boolean, compressionAlgorithm?: CompressionAlgorithm, sign?: boolean): Promise<CreateLISHResponse> {
		const params = {
			name,
			description,
			dataPath,
			lishFile,
			addToSharing,
			addToDownloading,
			chunkSize,
			algorithm,
			threads,
			minifyJSON,
			compress,
			compressionAlgorithm,
			sign,
		};
		if (sign !== true) return this.client.call<CreateLISHResponse>('lishs.create', params);

		// An older server must reject the method before it can create an unsigned LISH.
		let result: CreateLISHResponse;
		try {
			result = await this.client.call<CreateLISHResponse>('lishs.createSigned', params);
		} catch (error) {
			const code = (error as { code?: unknown } | null)?.code ?? (error instanceof Error ? error.message : undefined);
			if (code === ErrorCodes.UNKNOWN_METHOD) throw new CodedError(ErrorCodes.LISH_SIGNING_UNSUPPORTED_SERVER, 'Update the backend to create signed LISHs');
			throw error;
		}
		if (typeof result?.publisher !== 'string' || !result.publisher.trim()) throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, 'The backend did not confirm the publisher');
		return result;
	}

	delete(lishID: string, deleteLISH: boolean, deleteData: boolean): Promise<boolean> {
		return this.client.call<boolean>('lishs.delete', { lishID, deleteLISH: deleteLISH, deleteData });
	}

	importFromFile(filePath: string, downloadPath: string, overwrite?: boolean, enableSharing?: boolean, enableDownloading?: boolean, acceptUnverified?: boolean): Promise<ImportLISHResponse> {
		return this.client.call<ImportLISHResponse>('lishs.importFromFile', { filePath, downloadPath, overwrite, enableSharing, enableDownloading, acceptUnverified });
	}

	importFromJSON(json: string, downloadPath: string, overwrite?: boolean, enableSharing?: boolean, enableDownloading?: boolean, acceptUnverified?: boolean): Promise<ImportLISHResponse> {
		return this.client.call<ImportLISHResponse>('lishs.importFromJSON', { json, downloadPath, overwrite, enableSharing, enableDownloading, acceptUnverified });
	}

	/**
	 * Answer the question an import or an add from a peer left open with one of the unverified
	 * codes: `accept` adds the manifest the backend holds under `token`, a refusal lets it go.
	 */
	answerUnverified(token: string, accept: boolean): Promise<ImportLISHResponse | null> {
		return this.client.call<ImportLISHResponse | null>('lishs.answerUnverified', { token, accept });
	}

	importFromURL(url: string, downloadPath: string, overwrite?: boolean, enableSharing?: boolean, enableDownloading?: boolean, acceptUnverified?: boolean): Promise<ImportLISHResponse> {
		return this.client.call<ImportLISHResponse>('lishs.importFromURL', { url, downloadPath, overwrite, enableSharing, enableDownloading, acceptUnverified });
	}

	parseFromFile(filePath: string): Promise<ILISH[]> {
		return this.client.call<ILISH[]>('lishs.parseFromFile', { filePath });
	}

	/** What a .lish / .lishs file holds, each manifest checked as an import would; imports nothing. */
	inspectFile(filePath: string): Promise<ILISHFileInspectionResult> {
		return this.client.call<ILISHFileInspectionResult>('lishs.inspectFile', { filePath });
	}

	/**
	 * Chunk checksums of the file `path` in the `index`-th manifest of a .lish / .lishs file, as long as
	 * the file still has the `version` {@link inspectFile} gave; otherwise fails with `LISH_FILE_CHANGED`.
	 */
	inspectFileChecksums(filePath: string, version: string, index: number, path: string): Promise<string[]> {
		return this.client.call<string[]>('lishs.inspectFileChecksums', { filePath, version, index, path });
	}

	/** Parse a finished upload. The server reads and deletes it; no path is ever exposed. */
	parseFromUpload(uploadID: string): Promise<ILISH[]> {
		return this.client.call<ILISH[]>('lishs.parseFromUpload', { uploadID });
	}

	parseFromJSON(json: string): Promise<ILISH[]> {
		return this.client.call<ILISH[]>('lishs.parseFromJSON', { json });
	}

	parseFromURL(url: string): Promise<ILISH[]> {
		return this.client.call<ILISH[]>('lishs.parseFromURL', { url });
	}

	verify(lishID: string): Promise<SuccessResponse> {
		return this.client.call<SuccessResponse>('lishs.verify', { lishID });
	}

	verifyAll(): Promise<SuccessResponse> {
		return this.client.call<SuccessResponse>('lishs.verifyAll');
	}

	stopVerify(lishID: string): Promise<SuccessResponse> {
		return this.client.call<SuccessResponse>('lishs.stopVerify', { lishID });
	}

	stopVerifyAll(): Promise<SuccessResponse> {
		return this.client.call<SuccessResponse>('lishs.stopVerifyAll');
	}

	stopCreate(): Promise<SuccessResponse> {
		return this.client.call<SuccessResponse>('lishs.stopCreate');
	}

	move(lishID: string, newDirectory: string, moveData: boolean, createSubdirectory?: boolean): Promise<SuccessResponse> {
		return this.client.call<SuccessResponse>('lishs.move', { lishID, newDirectory, moveData, createSubdirectory });
	}
}

class TransferAPI {
	private client: IWsClient;
	constructor(client: IWsClient) {
		this.client = client;
	}

	/** `acceptUnverified`: the user agreed to download from a manifest that is not verified. */
	download(networkID: string, lishPath: string, acceptUnverified?: boolean): Promise<DownloadResponse> {
		return this.client.call<DownloadResponse>('transfer.download', { networkID, lishPath, ...(acceptUnverified ? { acceptUnverified } : {}) });
	}
}

/**
 * Browse network → LISH search.
 * `startSearch` returns immediately with a `searchID`; results stream in via the
 * `search:lishs:update` WebSocket event and end with `search:lishs:complete`.
 * `LishSearchResult` aggregates one row per LISH with the list of peers offering it.
 */
class SearchAPI {
	private client: IWsClient;
	constructor(client: IWsClient) {
		this.client = client;
	}

	startSearch(query: string): Promise<{ searchID: string }> {
		return this.client.call<{ searchID: string }>('search.startSearch', { query });
	}

	cancelSearch(searchID: string): Promise<{ ok: true }> {
		return this.client.call<{ ok: true }>('search.cancelSearch', { searchID });
	}
}

export type { LishSearchResult };

class CatalogAPI {
	private readonly client: IWsClient;

	constructor(client: IWsClient) {
		this.client = client;
	}

	status(networkID: string): Promise<ICatalogSyncStatus> {
		return this.client.call<ICatalogSyncStatus>('catalog.status', { networkID });
	}

	list(networkID: string, options: { query?: string; offset?: number; limit?: number; category?: string } = {}): Promise<ICatalogItemPage> {
		return this.client.call<ICatalogItemPage>('catalog.list', { networkID, ...options });
	}

	get(networkID: string, lishID: string): Promise<ICatalogItem | null> {
		return this.client.call<ICatalogItem | null>('catalog.get', { networkID, lishID });
	}

	roles(networkID: string): Promise<ICatalogRole[]> {
		return this.client.call<ICatalogRole[]>('catalog.roles', { networkID });
	}

	/** Live custom categories of a library, sorted by name. */
	categories(networkID: string): Promise<ICatalogCategory[]> {
		return this.client.call<ICatalogCategory[]>('catalog.categories', { networkID });
	}

	/** Create a custom category (founder and administrators only). */
	createCategory(networkID: string, name: string): Promise<ICatalogCategory> {
		return this.client.call<ICatalogCategory>('catalog.createCategory', { networkID, name });
	}

	renameCategory(networkID: string, id: string, name: string): Promise<ICatalogCategory[]> {
		return this.client.call<ICatalogCategory[]>('catalog.renameCategory', { networkID, id, name });
	}

	/** Delete a custom category; its items show under their automatic category again. */
	deleteCategory(networkID: string, id: string): Promise<ICatalogCategory[]> {
		return this.client.call<ICatalogCategory[]>('catalog.deleteCategory', { networkID, id });
	}

	/** Add a local LISH to the library under its current manifest. */
	add(networkID: string, lishID: string, metadata: ICatalogItemMetadata = {}): Promise<ICatalogItem> {
		return this.client.call<ICatalogItem>('catalog.add', { networkID, lishID, metadata });
	}

	/** Change the card of a live item; its manifest stays pinned. */
	update(networkID: string, lishID: string, metadata: ICatalogItemMetadata): Promise<ICatalogItem> {
		return this.client.call<ICatalogItem>('catalog.update', { networkID, lishID, metadata });
	}

	delete(networkID: string, lishID: string): Promise<boolean> {
		return this.client.call<boolean>('catalog.delete', { networkID, lishID });
	}

	grant(networkID: string, subject: string, role: CatalogGrantableRole): Promise<ICatalogRole[]> {
		return this.client.call<ICatalogRole[]>('catalog.grant', { networkID, subject, role });
	}

	/** Revoke every live grant of `role` to `subject` this node knows; the result shows what remains. */
	revoke(networkID: string, subject: string, role: CatalogGrantableRole): Promise<ICatalogRole[]> {
		return this.client.call<ICatalogRole[]>('catalog.revoke', { networkID, subject, role });
	}

	/** Give up one of this node's own roles. */
	renounce(networkID: string, role: CatalogRole): Promise<ICatalogRole[]> {
		return this.client.call<ICatalogRole[]>('catalog.renounce', { networkID, role });
	}

	/** Download a library item: only its pinned manifest is accepted from peers. */
	download(networkID: string, lishID: string): Promise<{ lishID: string; peerID?: string; alreadyHave?: boolean }> {
		return this.client.call('catalog.download', { networkID, lishID });
	}

	/** Store an original image (base64) unchanged and reserve it for an item; returns its reference. */
	addImage(networkID: string, data: string, mime: string, width: number, height: number): Promise<IImageRef> {
		return this.client.call<IImageRef>('catalog.addImage', { networkID, data, mime, width, height });
	}

	/** The original of an item image (base64), fetched from peers of the network when needed. */
	image(networkID: string, hash: string, lishID?: string): Promise<{ hash: string; mime: string; size: number; data: string }> {
		return this.client.call('catalog.image', { networkID, hash, ...(lishID ? { lishID } : {}) });
	}

	/** Report a live item to every holder of a role that receives reports; delivery is retried until each one acknowledges. */
	report(networkID: string, lishID: string, reason: string): Promise<ICatalogReportOutboxItem> {
		return this.client.call<ICatalogReportOutboxItem>('catalog.report', { networkID, lishID, reason });
	}

	/** Reports received by this node and the delivery state of the ones it sent. */
	reports(networkID: string): Promise<ICatalogReports> {
		return this.client.call<ICatalogReports>('catalog.reports', { networkID });
	}

	/** Compare with peers now instead of at the next round. */
	compare(networkID: string): Promise<ICatalogSyncStatus> {
		return this.client.call<ICatalogSyncStatus>('catalog.compare', { networkID });
	}

	/** Recompute the library from its whole log (normally only what new events touch is recomputed). */
	rebuild(networkID: string): Promise<ICatalogSyncStatus> {
		return this.client.call<ICatalogSyncStatus>('catalog.rebuild', { networkID });
	}

	/** Unlock a library locked by the history cap after the cap was raised above its size. */
	unlock(networkID: string): Promise<ICatalogSyncStatus> {
		return this.client.call<ICatalogSyncStatus>('catalog.unlock', { networkID });
	}

	/** Delete the library on this node and download it again from peers. */
	reset(networkID: string): Promise<ICatalogSyncStatus> {
		return this.client.call<ICatalogSyncStatus>('catalog.reset', { networkID });
	}
}
