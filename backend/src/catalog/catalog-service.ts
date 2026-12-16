import { type Database } from 'bun:sqlite';
import type { Stream } from '@libp2p/interface';
import { CATALOG_LIMITS, CATALOG_VIA_GENESIS, CodedError, encodeSignature, ErrorCodes, type CatalogEventKind, type CatalogEventBodies, type ICatalogEvent, type IImageRef } from '@shared';
import { decode } from '../protocol/codec.ts';
import { catalogEventSeq, catalogHeads, catalogImageRef, catalogMaxSeq, catalogParents, countCatalogEntries, deleteCatalogsOfNetwork, getCatalogEntry, getCatalogImage, getCatalogLock, getCatalogSyncState, pruneCatalogImages, putCatalogImage, setCatalogLock, setCatalogSyncState, type CatalogImage, type CatalogKey, type CatalogLock } from '../db/catalog.ts';
import { fetchCatalogImage, sniffImageMime, storeUploadedImage, type CatalogImageUpload } from './catalog-blobs.ts';
import { catalogEventHash, catalogGenesisHash, signCatalogEvent, verifyCatalogEventBlob, type CatalogEventSigner, type IVerifiedCatalogEvent } from './catalog-event.ts';
import { answerCatalogRequest, parseCatalogRequest, type CatalogResponse } from './catalog-protocol.ts';
import { CATALOG_ROLE_RANK } from './catalog-rules.ts';
import { catalogRolesNow, catalogTrialValid, CatalogLogDag, updateCatalogState } from './catalog-state.ts';
import { CatalogStore } from './catalog-store.ts';
import { CatalogStreamClient, serveCatalogStream } from './catalog-stream.ts';
import { syncCatalogFromPeer, type CatalogPeerClient, type CatalogSessionResult } from './catalog-sync.ts';
import { CATALOG_PROTOCOL, LISH_TOPIC_PREFIX, lishTopic } from '../protocol/constants.ts';
import { CATALOG_IMAGE_LIMITS, CATALOG_STORE_LIMITS, type CatalogLimitsProvider } from './catalog-limits.ts';
import { CatalogReportService } from './catalog-report-service.ts';
import { type ReportOpener } from './catalog-report.ts';

/** Timing and rate limits of the catalog service. */
export const CATALOG_SERVICE_TIMING = {
	/** How often each joined catalog is compared with peers. */
	compareIntervalMs: 240000,
	/** How often joined networks are re-read (covers restarts and the startup join). */
	membershipCheckMs: 30000,
	/** Peers asked per comparison round. */
	peersPerRound: 3,
	/** Writes need a successful comparison at most this old. */
	writeFreshnessMs: 300000,
	/** Catalog gossip messages accepted per forwarding peer and minute, before any signature check. */
	gossipPerForwarderPerMinute: 120,
	/** New verified events accepted per author and hour over gossip (others arrive over `log`). */
	gossipPerAuthorPerHour: 600,
	/** Largest catalog gossip envelope. */
	maxGossipBytes: 98304,
	/** Concurrent inbound catalog streams, overall and per peer. */
	maxInboundStreams: 8,
	maxInboundStreamsPerPeer: 2,
	/** New inbound catalog streams one peer may open per minute. */
	inboundStreamsPerPeerPerMinute: 6,
	/** Hard limit on how long one inbound stream is served (a whole sync session fits). */
	inboundStreamMs: 75000,
	/** Requests answered on one inbound stream: `heads`, a full session of pages and a few `events`. */
	inboundRequestsPerStream: 80,
	/** At most one progress notification per catalog and second. */
	progressIntervalMs: 1000,
} as const;

/** What the catalog service needs from the libp2p node. */
export interface CatalogServiceNetwork extends CatalogEventSigner, ReportOpener {
	dialProtocolByPeerId(peerID: string, protocol: string, signal?: AbortSignal): Promise<{ stream: Stream }>;
	getTopicPeers(networkID: string): string[];
	getRecentTopicMembers(networkID: string): string[];
	broadcast(topic: string, data: Record<string, any>): Promise<void>;
	getNodeInfo(): { peerID: string } | null;
	/** Called when a peer subscribes to the topic of a network this node is in; returns the remover. */
	onPeerSubscribe?(handler: (peerID: string, topic: string) => void): () => void;
}

/** What the catalog service needs from the network list. */
export interface CatalogServiceNetworks {
	trustedOwnerOf(networkID: string): string | undefined;
	joinedNetworkIDs(): string[];
	addMembershipListener(listener: { joined?(networkID: string): void; left?(networkID: string): void }): () => void;
}

/** Dependencies of {@link CatalogService}. */
export interface CatalogServiceDeps {
	readonly db: Database;
	getNetwork(): CatalogServiceNetwork;
	readonly networks: CatalogServiceNetworks;
	freeDiskBytes(): Promise<number>;
	/** Broadcast an event to API clients. */
	emit(event: 'catalog:changed' | 'catalog:sync' | 'catalog:reports', data: Record<string, unknown>): void;
	readonly limits?: CatalogLimitsProvider;
	now?(): number;
	random?(): number;
	/** Open a client for one peer; defaults to a `/lish/catalog/1.0.0` stream. Tests replace it. */
	openClient?(peer: string, signal: AbortSignal): Promise<CatalogPeerClient & { close(): Promise<void> }>;
}

/** Progress and freshness of one catalog, as the UI shows it. Peer counts are unverified hints. */
export interface CatalogSyncStatus {
	readonly networkID: string;
	readonly genesis: string;
	readonly phase: 'idle' | 'comparing' | 'fetching' | 'done' | 'failed' | 'full';
	readonly fetched: number;
	readonly target?: number;
	readonly peerEntries?: number;
	readonly entries: number;
	/** Whether rights are final: the whole log of at least one peer is loaded. */
	readonly rolesFinal: boolean;
	readonly comparedPeers: number;
	readonly lastComparedAt?: number;
	/** Whether this node may write now. */
	readonly writable: boolean;
	/** The catalog hit a local limit and may miss revocations: nothing of it is shown, downloaded or written. */
	readonly locked: boolean;
	/** Which limit locked it: the history cap (`cap`, the user decides) or the free-disk floor (`disk`, lifts by itself). */
	readonly lockReason?: CatalogLock;
}

interface Tracked {
	readonly key: CatalogKey;
	timer: ReturnType<typeof setInterval>;
	abort: AbortController;
	comparing: Promise<void> | null;
	phase: CatalogSyncStatus['phase'];
	fetched: number;
	target?: number;
	peerEntries?: number;
	lastEmit: number;
	/** A round is wanted soon: the last one found nobody to compare with (e.g. right after start), or events were missed since (gossip dropped by a rate limit, parents still missing). */
	waitingForPeers: boolean;
	/** Someone asked for a round while one was running: run another right after it. */
	rerun: boolean;
	/** A parent fetch after gossip is running; at most one per catalog. */
	fetching: boolean;
	/** The user raised the cap and asked to unlock: rounds run again and the first whole one lifts the lock. */
	unlockAsked: boolean;
	/** Peers whose last session ended on its budget while still storing: the next round continues with them. */
	readonly resume: Set<string>;
	readonly imageFetches: Map<string, Promise<CatalogImage>>;
	readonly imageFailures: Map<string, number>;
}

interface Window {
	start: number;
	count: number;
}

/**
 * Replication and local writes of every joined network's catalog. The only place state changes
 * is the replay after stored events; this class moves events around, signs local ones and keeps
 * the derived tables and the UI informed.
 */
export class CatalogService {
	private readonly deps: CatalogServiceDeps;
	private readonly store: CatalogStore;
	/** Reports about library items, delivered out of band. */
	readonly reports: CatalogReportService;
	private readonly tracked = new Map<string, Tracked>();
	/** Networks whose library is being deleted for a fresh download: not followed until that is done. */
	private readonly resetting = new Set<string>();
	/** DAG of each followed catalog's log, kept between updates (see {@link CatalogLogDag}). */
	private readonly dags = new Map<string, CatalogLogDag>();
	private readonly inbound = new Map<string, number>();
	private inboundTotal = 0;
	private readonly forwarderWindows = new Map<string, Window>();
	private readonly authorWindows = new Map<string, Window>();
	private readonly streamWindows = new Map<string, Window>();
	private membershipTimer: ReturnType<typeof setInterval> | null = null;
	private removeListener: (() => void) | null = null;
	private removeSubscribeListener: (() => void) | null = null;
	private stopped = true;

	constructor(deps: CatalogServiceDeps) {
		this.deps = deps;
		this.store = new CatalogStore({ db: deps.db, networkOwner: id => deps.networks.trustedOwnerOf(id), freeDiskBytes: () => deps.freeDiskBytes(), onLock: key => this.onLock(key), ...(deps.limits ? { limits: deps.limits } : {}), ...(deps.now ? { now: deps.now } : {}) });
		this.reports = new CatalogReportService({ db: deps.db, getNetwork: () => deps.getNetwork(), keyOf: id => (this.locked(id) ? null : this.keyOf(id)), networkIDs: () => [...this.tracked.keys()], writable: id => this.writable(id), rolesFinal: id => this.rolesFinal(id), emit: (event, data) => deps.emit(event, data), ...(deps.now ? { now: deps.now } : {}), ...(deps.random ? { random: deps.random } : {}) });
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	/** Key of a network's catalog. */
	static keyOf(networkID: string): CatalogKey {
		return { networkID, genesis: catalogGenesisHash(networkID) };
	}

	/** Start following joined networks. Idempotent. */
	start(): void {
		if (!this.stopped) return;
		this.stopped = false;
		this.removeListener = this.deps.networks.addMembershipListener({ joined: id => this.track(id), left: id => this.untrack(id) });
		this.removeSubscribeListener = this.deps.getNetwork().onPeerSubscribe?.((_peer, topic) => this.onTopicSubscribe(topic)) ?? null;
		this.membershipTimer = setInterval(() => this.reconcileMemberships(), CATALOG_SERVICE_TIMING.membershipCheckMs);
		this.reconcileMemberships();
		this.reports.start();
	}

	/**
	 * Stop every timer and session and resolve once running rounds have ended, so nothing touches
	 * the database after the caller closes it. Inbound streams end with the node's own abort signal.
	 */
	async stop(): Promise<void> {
		this.stopped = true;
		this.removeListener?.();
		this.removeListener = null;
		this.removeSubscribeListener?.();
		this.removeSubscribeListener = null;
		if (this.membershipTimer) clearInterval(this.membershipTimer);
		this.membershipTimer = null;
		const running = [...this.tracked.values()].flatMap(entry => (entry.comparing ? [entry.comparing] : []));
		for (const id of [...this.tracked.keys()]) this.untrack(id);
		await Promise.allSettled([...running, this.reports.stop()]);
	}

	/** Follow exactly the joined networks; covers the startup join and node restarts, which announce nothing. */
	reconcileMemberships(): void {
		if (this.stopped) return;
		const joined = new Set(this.deps.networks.joinedNetworkIDs());
		for (const id of joined) if (!this.tracked.has(id)) this.track(id);
		for (const id of this.tracked.keys()) if (!joined.has(id)) this.untrack(id);
		// A catalog that cannot be written yet, or whose last round had nobody to ask (a restarted
		// node that missed events while down), retries soon instead of after the full interval.
		for (const [id, entry] of this.tracked) if (entry.waitingForPeers || !this.writable(id)) void this.compare(id);
	}

	/**
	 * A peer subscribed to a network's topic. A catalog whose last round found nobody to ask compares
	 * now: right after joining, the members' subscriptions often arrive a moment after the first round,
	 * and the membership check would otherwise leave the library unloaded for up to its whole interval.
	 */
	private onTopicSubscribe(topic: string): void {
		if (this.stopped || !topic.startsWith(LISH_TOPIC_PREFIX)) return;
		const networkID = topic.slice(LISH_TOPIC_PREFIX.length);
		if (this.tracked.get(networkID)?.waitingForPeers) void this.compare(networkID);
	}

	private track(networkID: string): void {
		if (this.stopped || this.tracked.has(networkID) || this.resetting.has(networkID) || !this.deps.networks.trustedOwnerOf(networkID)) return;
		const entry: Tracked = { key: CatalogService.keyOf(networkID), timer: setInterval(() => void this.compare(networkID), CATALOG_SERVICE_TIMING.compareIntervalMs), abort: new AbortController(), comparing: null, phase: 'idle', fetched: 0, lastEmit: 0, waitingForPeers: true, rerun: false, fetching: false, unlockAsked: false, resume: new Set(), imageFetches: new Map(), imageFailures: new Map() };
		this.tracked.set(networkID, entry);
		// Derived tables behind the log (a crash between a batch and its update, a schema change) catch
		// up now, and the log's DAG is read here rather than on the first gossip event. An empty log
		// is replayed too: its one role, the founder, is what lets the founder's UI offer the first write.
		this.rebuild(entry.key);
		this.dagOf(networkID).sync(this.deps.db, entry.key);
		void this.compare(networkID);
	}

	private untrack(networkID: string): void {
		const entry = this.tracked.get(networkID);
		if (!entry) return;
		clearInterval(entry.timer);
		entry.abort.abort(new Error('catalog no longer followed'));
		this.tracked.delete(networkID);
		this.entryCounts.delete(networkID);
		this.dags.delete(networkID);
	}

	// -- comparison with peers --

	/**
	 * Compare the catalog with up to three random peers of its topic, pulling each one's log from
	 * the cursor kept for it. One round at a time per catalog: a call during a round waits for it and
	 * makes another round follow, so a slow or hostile peer in one round never stands in for the next.
	 * Never rejects; a failed round is logged.
	 */
	compare(networkID: string): Promise<void> {
		const entry = this.tracked.get(networkID);
		if (!entry) return Promise.resolve();
		if (entry.comparing) {
			entry.rerun = true;
			return entry.comparing;
		}
		entry.comparing = this.compareRound(entry)
			.catch(error => console.log(`[Catalog] comparison round failed: ${error instanceof Error ? error.message : String(error)}`))
			.finally(() => {
				entry.comparing = null;
				if (entry.rerun && !this.stopped && this.tracked.get(networkID) === entry) {
					entry.rerun = false;
					void this.compare(networkID);
				}
			});
		return entry.comparing;
	}

	private async compareRound(entry: Tracked): Promise<void> {
		const { key } = entry;
		const lock = getCatalogLock(this.deps.db, key);
		// A disk lock may lift once there is room again; a cap lock waits for the user (unlock or reset).
		// Either is lifted by this round, never before it: until a peer's whole log is loaded again,
		// the stored copy may still end before a revocation, so it stays hidden.
		const lifting = lock === 'disk' ? await this.roomFor(0) : lock === 'cap' && entry.unlockAsked && this.store.belowCap(key);
		if (entry.abort.signal.aborted) return;
		if (lock && !lifting) {
			this.setPhase(entry, 'full', true);
			return;
		}
		const pending = await this.store.retryPending(key, entry.abort.signal);
		if (entry.abort.signal.aborted) return;
		if (pending.stored.length > 0) this.rebuild(key);
		// A log downloaded while this node did not have it yet is replayed whole once stored.
		const downloading = !getCatalogSyncState(this.deps.db, key).fullyLoaded;
		const network = this.deps.getNetwork();
		const self = network.getNodeInfo()?.peerID;
		const peers = network.getTopicPeers(key.networkID).filter(peer => peer !== self);
		// A peer whose last session spent its budget goes first: the cursor kept for it is the furthest
		// along, while every other peer's log would be read again from its own cursor.
		const resumed = peers.filter(peer => entry.resume.has(peer));
		const candidates = [...resumed, ...this.pickPeers(peers.filter(peer => !entry.resume.has(peer)))].slice(0, CATALOG_SERVICE_TIMING.peersPerRound);
		entry.resume.clear();
		entry.waitingForPeers = candidates.length === 0;
		if (candidates.length === 0) {
			this.setPhase(entry, 'idle', true);
			return;
		}
		this.setPhase(entry, 'comparing', true);
		let complete = 0;
		let full = !!pending.full;
		let more = false;
		for (const peer of candidates) {
			if (entry.abort.signal.aborted) return;
			const storedBefore = catalogMaxSeq(this.deps.db, key);
			let result: CatalogSessionResult;
			try {
				result = await this.withPeer(peer, entry.abort.signal, client =>
					syncCatalogFromPeer(
						{
							db: this.deps.db,
							store: this.store,
							...(this.deps.now ? { now: this.deps.now } : {}),
							onProgress: (fetched, target) => {
								entry.fetched = fetched;
								entry.target = target;
								this.setPhase(entry, 'fetching');
							},
						},
						key,
						client,
						entry.abort.signal
					)
				);
			} catch (error) {
				console.log(`[Catalog] compare with ${peer.slice(0, 12)} failed: ${error instanceof Error ? error.message : String(error)}`);
				continue;
			} finally {
				// Also after a session that broke midway: the pages it stored (a revocation among them)
				// must not wait for the next new event to take effect.
				if (!entry.abort.signal.aborted && catalogMaxSeq(this.deps.db, key) !== storedBefore) this.rebuild(key, downloading);
			}
			if (entry.abort.signal.aborted) return;
			if (result.heads) entry.peerEntries = result.heads.entries;
			if (result.end === 'complete') complete++;
			if (result.end === 'full') full = true;
			if (result.end === 'budget' && result.stored > 0) {
				more = true;
				entry.resume.add(peer);
			}
		}
		if (entry.abort.signal.aborted) return;
		if (complete > 0) {
			const previous = getCatalogSyncState(this.deps.db, key);
			if (this.deps.networks.trustedOwnerOf(key.networkID)) setCatalogSyncState(this.deps.db, key, { fullyLoaded: true, lastComparedAt: this.now(), comparedPeers: Math.max(complete, previous.lastComparedAt > this.now() - CATALOG_SERVICE_TIMING.writeFreshnessMs ? previous.comparedPeers : 0) });
		}
		if (lifting && complete > 0 && !full && getCatalogLock(this.deps.db, key) === lock) {
			setCatalogLock(this.deps.db, key, null);
			entry.unlockAsked = false;
			this.deps.emit('catalog:changed', { networkID: key.networkID, genesis: key.genesis, entries: true, roles: true });
		}
		// A session that spent its budget while still storing has more to pull: the next round follows
		// at once instead of with the next membership check, and the round is not called failed.
		const unfinished = more && !full;
		if (unfinished) entry.rerun = true;
		this.setPhase(entry, full ? 'full' : unfinished ? 'fetching' : complete > 0 ? 'done' : 'failed', true);
	}

	private pickPeers(peers: string[]): string[] {
		const random = this.deps.random ?? Math.random;
		const pool = [...peers];
		const picked: string[] = [];
		while (picked.length < CATALOG_SERVICE_TIMING.peersPerRound && pool.length > 0) picked.push(pool.splice(Math.floor(random() * pool.length), 1)[0]!);
		return picked;
	}

	private async withPeer<T>(peer: string, signal: AbortSignal, body: (client: CatalogPeerClient) => Promise<T>): Promise<T> {
		if (this.deps.openClient) {
			const client = await this.deps.openClient(peer, signal);
			try {
				return await body(client);
			} finally {
				await client.close();
			}
		}
		const { stream } = await this.deps.getNetwork().dialProtocolByPeerId(peer, CATALOG_PROTOCOL, signal);
		const client = new CatalogStreamClient(stream);
		const ask = async <R>(request: Parameters<CatalogStreamClient['request']>[0], requestSignal: AbortSignal): Promise<R> => {
			const response = await client.request(request, requestSignal);
			if ('error' in response) throw new Error(`peer answered ${response.error}`);
			return response as R;
		};
		try {
			return await body({
				peer,
				heads: (key, s) => ask({ type: 'heads', catalog: key.networkID, genesis: key.genesis }, s),
				log: (key, afterSeq, afterHash, s) => ask({ type: 'log', catalog: key.networkID, genesis: key.genesis, afterSeq, ...(afterHash ? { afterHash } : {}) }, s),
				events: (key, want, s) => ask({ type: 'events', catalog: key.networkID, genesis: key.genesis, want }, s),
				blob: (key, hash, offset, s) => ask({ type: 'blob', catalog: key.networkID, genesis: key.genesis, hash, offset }, s),
			});
		} finally {
			await client.close();
		}
	}

	/** Answer an inbound catalog stream within the per-peer and overall stream budgets. */
	async serve(stream: Stream, remotePeer: string, signal: AbortSignal): Promise<void> {
		const own = this.inbound.get(remotePeer) ?? 0;
		// Slots are few, so a peer may not keep reopening them either.
		if (this.stopped || this.inboundTotal >= CATALOG_SERVICE_TIMING.maxInboundStreams || own >= CATALOG_SERVICE_TIMING.maxInboundStreamsPerPeer || !this.take(this.streamWindows, remotePeer, CATALOG_SERVICE_TIMING.inboundStreamsPerPeerPerMinute, 60_000)) {
			try {
				stream.abort(new Error('catalog busy'));
			} catch {}
			return;
		}
		this.inbound.set(remotePeer, own + 1);
		this.inboundTotal++;
		try {
			await serveCatalogStream(stream, raw => this.answer(raw, remotePeer), AbortSignal.any([signal, AbortSignal.timeout(CATALOG_SERVICE_TIMING.inboundStreamMs)]), CATALOG_SERVICE_TIMING.inboundRequestsPerStream);
		} finally {
			this.inboundTotal--;
			const left = (this.inbound.get(remotePeer) ?? 1) - 1;
			if (left > 0) this.inbound.set(remotePeer, left);
			else this.inbound.delete(remotePeer);
		}
	}

	private answer(raw: unknown, remotePeer: string): CatalogResponse {
		const request = parseCatalogRequest(raw);
		if (!request) return { error: 'invalid-request' };
		// A library is content of its network: only a member reads it, like everything else there.
		const network = this.deps.getNetwork();
		if (!network.getTopicPeers(request.catalog).includes(remotePeer) && !network.getRecentTopicMembers(request.catalog).includes(remotePeer)) return { error: 'unknown-catalog' };
		return answerCatalogRequest({ db: this.deps.db, hasCatalog: key => this.serves(key), entryCount: key => this.entryCount(key) }, request);
	}

	/**
	 * Whether this node answers for a catalog. A locked one is not served: its log may end before a
	 * revocation, and a peer that pulled it whole would take its own copy for complete.
	 */
	private serves(key: CatalogKey): boolean {
		return this.tracked.get(key.networkID)?.key.genesis === key.genesis && getCatalogLock(this.deps.db, key) === null;
	}

	/** Live items of a catalog, counted once and then kept by every rebuild. */
	private readonly entryCounts = new Map<string, number>();
	private entryCount(key: CatalogKey): number {
		let count = this.entryCounts.get(key.networkID);
		if (count === undefined) {
			count = countCatalogEntries(this.deps.db, key);
			this.entryCounts.set(key.networkID, count);
		}
		return count;
	}

	// -- gossip --

	/** Take one catalog gossip message; limits run before any signature is checked. */
	onGossip(networkID: string, message: Record<string, unknown>, forwarder: string | undefined): void {
		const entry = this.tracked.get(networkID);
		if (!entry || !forwarder) return;
		if (message['catalog'] !== networkID || message['genesis'] !== entry.key.genesis || typeof message['blob'] !== 'string' || message['blob'].length > CATALOG_SERVICE_TIMING.maxGossipBytes) return;
		if (!this.take(this.forwarderWindows, forwarder, CATALOG_SERVICE_TIMING.gossipPerForwarderPerMinute, 60_000)) {
			// Dropped unread, so there is something this node does not have: the next membership check
			// compares, instead of the log waiting for the full interval after a burst of writes.
			entry.waitingForPeers = true;
			return;
		}
		let blob: Uint8Array;
		try {
			blob = decodeBase64url(message['blob']);
		} catch {
			return;
		}
		void this.admitGossip(entry, blob, forwarder).catch(error => console.log(`[Catalog] gossip from ${forwarder.slice(0, 12)} refused: ${error instanceof Error ? error.message : String(error)}`));
	}

	private async admitGossip(entry: Tracked, blob: Uint8Array, forwarder: string): Promise<void> {
		const { key } = entry;
		const verified = await verifyCatalogEventBlob(blob, { catalog: key.networkID, genesis: key.genesis });
		if (entry.abort.signal.aborted) return;
		if (catalogEventSeq(this.deps.db, key, verified.hash) !== null) return;
		// Charged only for verified new events: a forged author cannot spend someone else's budget.
		if (!this.take(this.authorWindows, verified.event.author, CATALOG_SERVICE_TIMING.gossipPerAuthorPerHour, 3_600_000)) {
			entry.waitingForPeers = true;
			return;
		}
		const result = await this.store.admit(key, [verified], { sourcePeer: forwarder, allowPending: true, signal: entry.abort.signal });
		if (entry.abort.signal.aborted) return;
		if (result.outcomes.get(verified.hash) === 'pending') {
			// Ask the forwarder for the missing parents first; whatever is still missing comes over `log`.
			void this.fetchMissing(entry, verified.event.parents, forwarder);
		}
		if (result.stored.length > 0) this.rebuild(key);
	}

	/**
	 * Ask the forwarder of a parked event for its missing parents, one fetch per catalog at a time.
	 * Only answers that are exactly some of the requested events are verified. Whatever is still
	 * missing comes with the next normal round of random peers, never with a round chosen by the
	 * forwarder: a peer that triggers a fetch must not decide who the node compares with.
	 */
	private async fetchMissing(entry: Tracked, parents: readonly string[], peer: string): Promise<void> {
		const missing = parents.filter(hash => catalogEventSeq(this.deps.db, entry.key, hash) === null).slice(0, 64);
		if (missing.length === 0 || entry.fetching) return;
		entry.fetching = true;
		try {
			const answer = await this.withPeer(peer, entry.abort.signal, client => client.events(entry.key, missing, entry.abort.signal));
			const wanted = new Set(missing);
			if (!Array.isArray(answer.events) || answer.events.length > missing.length) throw new Error('oversized events answer');
			const verified: IVerifiedCatalogEvent[] = [];
			for (const blob of answer.events) {
				if (!(blob instanceof Uint8Array)) throw new Error('malformed events answer');
				// Hashing is cheap; only an event that was actually asked for earns a signature check.
				const { event } = decode<{ event: ICatalogEvent }>(blob);
				if (!wanted.delete(catalogEventHash(event))) throw new Error('unrequested event in answer');
				verified.push(await verifyCatalogEventBlob(blob, { catalog: entry.key.networkID, genesis: entry.key.genesis }));
			}
			const result = await this.store.admit(entry.key, verified, { sourcePeer: peer, allowPending: true, signal: entry.abort.signal });
			if (entry.abort.signal.aborted) return;
			if (result.stored.length > 0) this.rebuild(entry.key);
			if ([...result.outcomes.values()].includes('pending') || wanted.size > 0) entry.waitingForPeers = true;
		} catch {
			entry.waitingForPeers = true;
		} finally {
			entry.fetching = false;
		}
	}

	private take(windows: Map<string, Window>, id: string, limit: number, windowMs: number): boolean {
		const now = this.now();
		let window = windows.get(id);
		if (!window || now - window.start >= windowMs) {
			if (windows.size > 10_000) windows.clear();
			window = { start: now, count: 0 };
			windows.set(id, window);
		}
		if (window.count >= limit) return false;
		window.count++;
		return true;
	}

	// -- local writes --

	/**
	 * Whether this node may write to the catalog now: it is the founder, or it loaded the whole log
	 * and compared it recently.
	 */
	writable(networkID: string): boolean {
		const entry = this.tracked.get(networkID);
		if (!entry || this.locked(networkID)) return false;
		// Only the founder's own renounce takes its rights, so no revocation it has not seen yet can void its writes.
		const owner = this.deps.networks.trustedOwnerOf(networkID);
		if (!owner) return false;
		if (owner === this.deps.getNetwork().getNodeInfo()?.peerID) return true;
		const state = getCatalogSyncState(this.deps.db, entry.key);
		return state.fullyLoaded && this.now() - state.lastComparedAt <= CATALOG_SERVICE_TIMING.writeFreshnessMs;
	}

	/** Whether the roles of a followed catalog are final: the whole log of at least one peer is loaded. */
	private rolesFinal(networkID: string): boolean {
		const entry = this.tracked.get(networkID);
		return entry !== undefined && getCatalogSyncState(this.deps.db, entry.key).fullyLoaded;
	}

	/**
	 * Sign and store one local event. The signing grant is the strongest live one of this node for
	 * which a trial replay accepts the event, so the API refuses before signing what the catalog
	 * would refuse anyway.
	 */
	async write<K extends CatalogEventKind>(networkID: string, kind: K, body: CatalogEventBodies[K]): Promise<IVerifiedCatalogEvent> {
		const entry = this.tracked.get(networkID);
		const owner = this.deps.networks.trustedOwnerOf(networkID);
		if (!entry || !owner) throw new CodedError(ErrorCodes.CATALOG_NOT_FOUND, networkID);
		if (this.locked(networkID)) throw new CodedError(ErrorCodes.CATALOG_LOCKED, networkID);
		if (!this.writable(networkID)) throw new CodedError(ErrorCodes.CATALOG_NOT_LOADED, networkID);
		const self = this.deps.getNetwork().getNodeInfo()?.peerID;
		if (!self) throw new CodedError(ErrorCodes.NETWORK_NOT_RUNNING);
		const { key } = entry;
		const dag = this.dagOf(networkID);
		const vias = catalogRolesNow(this.deps.db, key, owner, dag)
			.filter(role => role.subject === self)
			.sort((a, b) => CATALOG_ROLE_RANK[b.role] - CATALOG_ROLE_RANK[a.role])
			.map(role => role.grant);
		if (kind === 'revoke') {
			// Revoking one's own grant is giving it up: sign it through that very grant.
			const target = (body as CatalogEventBodies['revoke']).target;
			if (vias.includes(target)) vias.splice(0, vias.length, target);
		}
		const created = new Date(this.now()).toISOString();
		// An edit or a delete builds on the version of the item it changes. Left out of the ancestors
		// (a log with more heads than an event may name), it would count as a new add of the item and
		// take it from its owner.
		const edited = kind === 'put' || kind === 'delete' ? getCatalogEntry(this.deps.db, key, (body as CatalogEventBodies['put' | 'delete']).lishID)?.event : undefined;
		const built = [...(kind === 'revoke' ? [(body as CatalogEventBodies['revoke']).target] : []), ...(edited ? [edited] : [])];
		for (const via of vias) {
			const parents = this.chooseParents(key, [via, ...built]);
			const draft = { v: 1, catalog: networkID, genesis: key.genesis, kind, via, parents, body, created } as Omit<ICatalogEvent, 'author'>;
			const trial = { ...draft, author: self } as ICatalogEvent;
			if (!catalogTrialValid(this.deps.db, key, owner, dag, { hash: catalogEventHash(trial), event: trial })) continue;
			const validatedAt = catalogMaxSeq(this.deps.db, key);
			const signed = await signCatalogEvent(this.deps.getNetwork(), draft);
			const result = await this.store.admit(key, [signed], {
				sourcePeer: 'local',
				allowPending: false,
				signal: entry.abort.signal,
				beforeStore: () => {
					if (this.locked(networkID)) throw new CodedError(ErrorCodes.CATALOG_LOCKED, networkID);
					if (!this.writable(networkID)) throw new CodedError(ErrorCodes.CATALOG_NOT_LOADED, networkID);
					if (signed.event.author !== self || (catalogMaxSeq(this.deps.db, key) !== validatedAt && !catalogTrialValid(this.deps.db, key, owner, dag, signed))) throw new CodedError(ErrorCodes.CATALOG_NOT_ALLOWED, kind);
				},
			});
			if (entry.abort.signal.aborted) throw new CodedError(ErrorCodes.CATALOG_NOT_FOUND, networkID);
			const admission = result.outcomes.get(signed.hash);
			if (admission === 'full') throw new CodedError(ErrorCodes.CATALOG_LOCKED, networkID);
			if (admission !== 'stored') throw new CodedError(ErrorCodes.CATALOG_NOT_ALLOWED, `local event ${admission}`);
			this.rebuild(key);
			await this.deps
				.getNetwork()
				.broadcast(lishTopic(networkID), { type: 'catalog_event', catalog: networkID, genesis: key.genesis, blob: encodeBase64url(signed.blob) })
				.catch(error => console.log(`[Catalog] gossip publish failed: ${error instanceof Error ? error.message : String(error)}`));
			return signed;
		}
		throw new CodedError(ErrorCodes.CATALOG_NOT_ALLOWED, kind);
	}

	/**
	 * Parents of a new event: the heads that reach every `required` event first (so `via` and a
	 * revocation's target are always ancestors), then the other heads by smallest hash, up to 16.
	 */
	private chooseParents(key: CatalogKey, required: readonly string[]): string[] {
		const heads = catalogHeads(this.deps.db, key);
		if (heads.length <= CATALOG_LIMITS.maxParents) return heads;
		const chosen = new Set<string>();
		for (const target of required) {
			if (target === CATALOG_VIA_GENESIS) continue;
			const head = heads.find(candidate => this.reaches(key, candidate, target));
			if (head) chosen.add(head);
		}
		for (const head of heads) {
			if (chosen.size >= CATALOG_LIMITS.maxParents) break;
			chosen.add(head);
		}
		return [...chosen].sort();
	}

	/** Whether `from` is `target` or descends from it. */
	private reaches(key: CatalogKey, from: string, target: string): boolean {
		const floor = catalogEventSeq(this.deps.db, key, target);
		if (floor === null) return false;
		const stack = [from];
		const seen = new Set<string>();
		while (stack.length > 0) {
			const hash = stack.pop()!;
			if (hash === target) return true;
			if (seen.has(hash)) continue;
			seen.add(hash);
			const seq = catalogEventSeq(this.deps.db, key, hash);
			if (seq !== null && seq > floor) stack.push(...catalogParents(this.deps.db, hash));
		}
		return false;
	}

	// -- state and notifications --

	private dagOf(networkID: string): CatalogLogDag {
		let dag = this.dags.get(networkID);
		if (!dag) {
			dag = new CatalogLogDag();
			this.dags.set(networkID, dag);
		}
		return dag;
	}

	/**
	 * Bring the derived tables up to the stored log: incrementally after an ordinary batch, whole when
	 * `full` (a freshly downloaded log, a manual request) or when {@link updateCatalogState} finds it must.
	 */
	private rebuild(key: CatalogKey, full = false): void {
		const owner = this.deps.networks.trustedOwnerOf(key.networkID);
		if (!owner) return;
		const start = performance.now();
		const change = this.deps.db.transaction(() => updateCatalogState(this.deps.db, key, owner, { full, dag: this.dagOf(key.networkID) }))();
		if (change.mode === 'full') console.log(`[Catalog] ${key.networkID.slice(0, 12)} recomputed whole (${change.reason}) in ${Math.round(performance.now() - start)} ms`);
		if (change.entries) {
			this.entryCounts.set(key.networkID, countCatalogEntries(this.deps.db, key));
			pruneCatalogImages(this.deps.db, key, this.now());
		}
		if (change.entries || change.roles) this.deps.emit('catalog:changed', { networkID: key.networkID, genesis: key.genesis, entries: change.entries, roles: change.roles });
	}

	/** Recompute a followed catalog's derived state from its whole log (the manual escape hatch). */
	recompute(networkID: string): void {
		const entry = this.tracked.get(networkID);
		if (!entry) throw new CodedError(ErrorCodes.CATALOG_NOT_FOUND, networkID);
		this.rebuild(entry.key, true);
	}

	// -- lock --

	/** Why a followed catalog is locked, or null when it is not locked or not followed. */
	locked(networkID: string): CatalogLock | null {
		const entry = this.tracked.get(networkID);
		return entry ? getCatalogLock(this.deps.db, entry.key) : null;
	}

	private onLock(key: CatalogKey): void {
		const entry = this.tracked.get(key.networkID);
		if (entry?.key.genesis === key.genesis) this.setPhase(entry, 'full', true);
	}

	/**
	 * Resume syncing a locked catalog from the stored cursors after the user raised the history cap.
	 * Refused while the stored log still fills the cap. The lock itself is lifted by the round that
	 * loads a peer's whole log (see `compareRound`), so nothing is shown before that.
	 */
	unlock(networkID: string): void {
		const entry = this.tracked.get(networkID);
		if (!entry) throw new CodedError(ErrorCodes.CATALOG_NOT_FOUND, networkID);
		const lock = getCatalogLock(this.deps.db, entry.key);
		if (!lock) return;
		if (lock === 'cap' && !this.store.belowCap(entry.key)) throw new CodedError(ErrorCodes.CATALOG_LOCKED, networkID);
		entry.unlockAsked = true;
		void this.compare(networkID);
	}

	/**
	 * Delete the catalog's log, derived state and images on this node and download it again from
	 * peers, replayed whole once loaded. Its reports stay. Events nobody else has yet are lost.
	 */
	async reset(networkID: string): Promise<void> {
		const entry = this.tracked.get(networkID);
		if (!entry) throw new CodedError(ErrorCodes.CATALOG_NOT_FOUND, networkID);
		const running = entry.comparing;
		// The membership check would follow the network again while the round below is awaited.
		this.resetting.add(networkID);
		try {
			this.untrack(networkID);
			// A session still running would move a peer cursor past events the wipe deletes.
			await running;
			this.deps.db.transaction(() => deleteCatalogsOfNetwork(this.deps.db, networkID, true))();
			this.deps.emit('catalog:changed', { networkID, genesis: entry.key.genesis, entries: true, roles: true });
		} finally {
			this.resetting.delete(networkID);
		}
		if (this.stopped || !this.deps.networks.joinedNetworkIDs().includes(networkID)) throw new CodedError(ErrorCodes.CATALOG_NOT_FOUND, networkID);
		this.track(networkID);
	}

	/** Sync status of a followed catalog, or null. */
	status(networkID: string): CatalogSyncStatus | null {
		const entry = this.tracked.get(networkID);
		if (!entry) return null;
		const state = getCatalogSyncState(this.deps.db, entry.key);
		const status: Record<string, unknown> = {
			networkID,
			genesis: entry.key.genesis,
			phase: entry.phase,
			fetched: entry.fetched || catalogMaxSeq(this.deps.db, entry.key),
			entries: countCatalogEntries(this.deps.db, entry.key),
			rolesFinal: state.fullyLoaded,
			comparedPeers: state.comparedPeers,
			writable: this.writable(networkID),
			locked: false,
		};
		const lock = getCatalogLock(this.deps.db, entry.key);
		if (lock) {
			status['locked'] = true;
			status['lockReason'] = lock;
		}
		if (entry.target !== undefined) status['target'] = entry.target;
		if (entry.peerEntries !== undefined) status['peerEntries'] = entry.peerEntries;
		if (state.lastComparedAt > 0) status['lastComparedAt'] = state.lastComparedAt;
		return status as unknown as CatalogSyncStatus;
	}

	/** Image fetches per network, at most {@link CATALOG_IMAGE_LIMITS.fetchesPerNetwork} at once: peers allow few streams, and each holds the whole file. */
	private readonly imageSlots = new Map<string, { running: number; waiting: Array<() => void> }>();

	private async inImageSlot<T>(networkID: string, body: () => Promise<T>): Promise<T> {
		let slots = this.imageSlots.get(networkID);
		if (!slots) {
			slots = { running: 0, waiting: [] };
			this.imageSlots.set(networkID, slots);
		}
		const own = slots;
		// A finishing fetch hands its slot straight to the next waiter, so the count never dips.
		if (own.running >= CATALOG_IMAGE_LIMITS.fetchesPerNetwork) await new Promise<void>(resolve => own.waiting.push(resolve));
		else own.running++;
		try {
			return await body();
		} finally {
			const next = own.waiting.shift();
			if (next) next();
			else if (--own.running === 0) this.imageSlots.delete(networkID);
		}
	}

	/** Disk space left above the catalog's free-space floor allows storing `bytes` more. */
	private async roomFor(bytes: number): Promise<boolean> {
		const floor = (this.deps.limits?.() ?? CATALOG_STORE_LIMITS).minFreeDisk;
		return (await this.deps.freeDiskBytes()) - bytes >= floor;
	}

	/** Store an uploaded original for an item about to name it (see {@link storeUploadedImage}). */
	async uploadImage(networkID: string, upload: CatalogImageUpload): Promise<IImageRef> {
		const entry = this.tracked.get(networkID);
		if (!entry) throw new CodedError(ErrorCodes.CATALOG_NOT_FOUND, networkID);
		if (!(await this.roomFor(upload.data.byteLength))) throw new CodedError(ErrorCodes.CATALOG_FULL, 'free disk space');
		if (entry.abort.signal.aborted) throw new CodedError(ErrorCodes.CATALOG_NOT_FOUND, networkID);
		if (this.locked(networkID)) throw new CodedError(ErrorCodes.CATALOG_LOCKED, networkID);
		return storeUploadedImage(this.deps.db, entry.key, upload, this.now());
	}

	/**
	 * The original of an image a live item of the library refers to (that item, when `lishID` is
	 * given): from the local store, or pulled from up to {@link CATALOG_IMAGE_LIMITS.fetchPeers}
	 * random peers of the network in turn and checked against the size and hash the item names
	 * before it is stored. An image no peer delivered is not asked for again for a while.
	 */
	async image(networkID: string, hash: string, lishID?: string): Promise<CatalogImage> {
		const entry = this.tracked.get(networkID);
		if (!entry) throw new CodedError(ErrorCodes.CATALOG_NOT_FOUND, networkID);
		const { key, imageFailures, imageFetches } = entry;
		const ref = catalogImageRef(this.deps.db, key, hash, lishID);
		if (!ref) throw new CodedError(ErrorCodes.CATALOG_IMAGE_NOT_FOUND, hash);
		const stored = getCatalogImage(this.deps.db, key, hash);
		if (stored) return stored;
		const id = `${hash}|${ref.size}|${ref.mime}`;
		if ((imageFailures.get(id) ?? 0) > this.now()) throw new CodedError(ErrorCodes.CATALOG_IMAGE_NOT_FOUND, hash);
		imageFailures.delete(id);
		let fetching = imageFetches.get(id);
		if (!fetching) {
			fetching = this.inImageSlot(networkID, () => this.fetchImage(entry, hash, ref))
				.catch(error => {
					imageFailures.set(id, this.now() + CATALOG_IMAGE_LIMITS.retryAfterMs);
					throw error;
				})
				.finally(() => imageFetches.delete(id));
			imageFetches.set(id, fetching);
		}
		const image = await fetching;
		if (entry.abort.signal.aborted || !catalogImageRef(this.deps.db, key, hash, lishID)) throw new CodedError(ErrorCodes.CATALOG_IMAGE_NOT_FOUND, hash);
		if (this.locked(networkID)) throw new CodedError(ErrorCodes.CATALOG_LOCKED, networkID);
		return image;
	}

	private async fetchImage(entry: Tracked, hash: string, ref: { mime: string; size: number }): Promise<CatalogImage> {
		if (this.stopped || entry.abort.signal.aborted) throw new CodedError(ErrorCodes.CATALOG_IMAGE_NOT_FOUND, hash);
		if (!(await this.roomFor(ref.size))) throw new CodedError(ErrorCodes.CATALOG_FULL, 'free disk space');
		if (entry.abort.signal.aborted) throw new CodedError(ErrorCodes.CATALOG_IMAGE_NOT_FOUND, hash);
		const network = this.deps.getNetwork();
		const self = network.getNodeInfo()?.peerID;
		const random = this.deps.random ?? Math.random;
		const pool = network.getTopicPeers(entry.key.networkID).filter(peer => peer !== self);
		for (let tried = 0; tried < CATALOG_IMAGE_LIMITS.fetchPeers && pool.length > 0; tried++) {
			const peer = pool.splice(Math.floor(random() * pool.length), 1)[0]!;
			let data: Uint8Array;
			try {
				data = await this.withPeer(peer, entry.abort.signal, client => {
					if (!client.blob) throw new Error('peer client cannot fetch images');
					const blob = client.blob;
					return fetchCatalogImage((offset, signal) => blob(entry.key, hash, offset, signal), { hash, size: ref.size }, entry.abort.signal);
				});
			} catch (error) {
				if (entry.abort.signal.aborted) break;
				console.log(`[Catalog] image ${hash.slice(7, 19)} from ${peer.slice(-8)} failed: ${error instanceof Error ? error.message : String(error)}`);
				continue;
			}
			if (entry.abort.signal.aborted) break;
			if (this.locked(entry.key.networkID)) throw new CodedError(ErrorCodes.CATALOG_LOCKED, entry.key.networkID);
			// The type comes from the verified bytes, as for an upload. The item only claims one.
			const image: CatalogImage = { hash, mime: sniffImageMime(data) ?? 'application/octet-stream', size: data.byteLength, data };
			if (catalogImageRef(this.deps.db, entry.key, hash)) putCatalogImage(this.deps.db, entry.key, image, null);
			return image;
		}
		throw new CodedError(ErrorCodes.CATALOG_IMAGE_NOT_FOUND, hash);
	}

	/** Key of a followed catalog, or null. */
	keyOf(networkID: string): CatalogKey | null {
		return this.tracked.get(networkID)?.key ?? null;
	}

	private setPhase(entry: Tracked, phase: CatalogSyncStatus['phase'], force = false): void {
		entry.phase = phase;
		const now = this.now();
		if (!force && now - entry.lastEmit < CATALOG_SERVICE_TIMING.progressIntervalMs) return;
		entry.lastEmit = now;
		const status = this.status(entry.key.networkID);
		if (status) this.deps.emit('catalog:sync', status as unknown as Record<string, unknown>);
	}
}

/** Base64url without padding, the gossip form of an event blob. */
export function encodeBase64url(bytes: Uint8Array): string {
	return encodeSignature(bytes);
}

/** Inverse of {@link encodeBase64url} for any length. */
export function decodeBase64url(text: string): Uint8Array {
	if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('not base64url');
	const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
	return Uint8Array.from(binary, char => char.charCodeAt(0));
}
