import { randomUUID } from 'crypto';
import { type Networks } from '../lishnet/lishnets.ts';
import { type Settings } from '../settings.ts';
import { lishTopic, MAX_SEARCH_QUERY_LENGTH } from '../protocol/constants.ts';
import { trace } from '../logger.ts';
import { LISH_PROTOCOL, LISHClient, registerSearchResultHandler, unregisterSearchResultHandler, type SearchResultAnnouncement } from '../protocol/lish-protocol.ts';
import { CodedError, ErrorCodes, MAX_MANIFEST_ID_BYTES, MAX_MANIFEST_NAME_BYTES, type LishSearchResult } from '@shared';
import { type Network } from '../protocol/network.ts';
import { listEntryHolds } from '../protocol/lish-list-pages.ts';

/**
 * Concurrency cap for the unicast `getLishs` fallback. Each fan-out opens a
 * fresh LISH protocol stream per peer; on large fleets a uncapped loop would
 * burst dozens of dials at once. 10 is a balance between LAN search latency
 * (sub-second for typical 5-30 peer fleets) and load on the libp2p dialer.
 */
export const UNICAST_FALLBACK_PARALLEL = 10;
/**
 * How long to wait before re-asking a peer that refused the listing for want of a
 * membership it cannot see yet, and how many times. Both sides converge in well under a
 * second on a healthy mesh; three tries spread over that cover a slow one without ever
 * outliving the default 30 s search.
 */
export const LISTING_REFUSAL_RETRY_MS = 1_500;
/** Spread added to each retry delay so peers refused in the same moment do not retry in lockstep. */
export const LISTING_REFUSAL_RETRY_JITTER_MS = 500;
export const MAX_LISTING_REFUSAL_RETRIES = 3;
/** How long {@link findLISHHolder} waits for holders to answer. */
export const HOLDER_SEARCH_TIMEOUT_MS = 10_000;
/**
 * Result rows one peer may hand to one search, over every channel and every message together.
 * A peer can repeat `searchResult` for as long as the search runs, and each row with a fresh
 * id is kept until it ends, so without a budget the memory held is the peer's choice.
 */
export const MAX_SEARCH_ROWS_PER_PEER = 10_000;
/**
 * Already-queried peer set lives on the session so the initial snapshot
 * dispatch and the live `peer:connect` listener can deduplicate against
 * each other without re-asking the same peer twice. handleResult's own
 * dedup catches the response side; this avoids the wasted dial.
 */
type Queried = Set<string>;

type BroadcastFn = (event: string, data: any) => void;

interface SearchSession {
	searchID: string;
	query: string;
	startedAt: number;
	timeout: ReturnType<typeof setTimeout>;
	/** Aggregated results, keyed by LISH id. New responders for the same LISH push into `peers`. */
	results: Map<string, LishSearchResult>;
	/** Peers we have already dispatched a unicast getLishs to. */
	queried: Queried;
	/** Disposer for the `peer:connect` listener, called on timeout/cancel. */
	disposePeerConnect: () => void;
	/** Retry bookkeeping for peers that refused us; see {@link RefusalState}. */
	refusals: Map<string, RefusalState>;
	/**
	 * Peers that refused to show us their listing and never relented.
	 *
	 * Reported rather than swallowed, because telling a refusal from an empty catalog is the
	 * whole point of the gate's error code and that distinction otherwise dies at the API
	 * boundary. Note what this is NOT: the fan-out asks every connected peer, so a relay or a
	 * peer of an unrelated lishnet refusing us is expected and lands here too — while a real
	 * member that simply failed to answer does not. It counts refusals, and the wording shown
	 * to the user says exactly that rather than claiming the results are incomplete.
	 */
	refusedListing: Set<string>;
	/**
	 * Peers that have served us, over any channel.
	 *
	 * A peer can answer over pubsub while our direct query to it is still out. That direct
	 * query then fails with a refusal, which without this would open a fresh retry cycle for
	 * a peer whose answer is already on screen — a late error overwriting a settled result.
	 */
	answered: Set<string>;
	/** Rows each peer has handed in so far, counted against {@link MAX_SEARCH_ROWS_PER_PEER}. */
	rowsFromPeer: Map<string, number>;
	/**
	 * Clients with a request on the wire for this search.
	 *
	 * Ending the session has to tear these down, not merely forget them. The dial permits
	 * they hold are shared with every other search, so a cancelled search whose peers never
	 * answer would otherwise keep the next one queued behind it for the full 15 s read
	 * timeout — and `close()` is not enough, since it ends only our write side and leaves
	 * the read waiting on a peer we no longer care about.
	 */
	inFlightClients: Set<LISHClient>;
	/**
	 * Cancellation for everything this search started.
	 *
	 * The client set can only reach a request that already has a stream; a dial still being
	 * established has none, and it holds a shared permit the whole time. Threading this into
	 * the dial is what lets a cancelled search stop occupying the slots the next one needs.
	 */
	abort: AbortController;
}

/**
 * What a peer that refused the listing is owed, as ONE record per peer.
 *
 * The budget is spent when a query is DISPATCHED, not when its refusal comes back: counting
 * the answers let several re-asks pass the check while the first query was still on the
 * wire, so the bound meant nothing.
 */
interface RefusalState {
	/** Queries sent to this peer because of a refusal, counted as each goes out. */
	attempts: number;
	/** The pending timed re-ask, cancelled once the peer answers or the search ends. */
	timer: ReturnType<typeof setTimeout> | null;
}

export interface SearchManager {
	startSearch: (p: { query: string }) => Promise<{ searchID: string }>;
	cancelSearch: (p: { searchID: string }) => { ok: true };
	stopAll: () => void;
}

/**
 * Ask the topic of `networkID` who shares `lishID`, with the same `searchLishs` query the network
 * search sends, and hand each peer that answers with that ID to `tryHolder` in turn until it returns
 * a result or `timeoutMs` passes. A holder answers by dialing this node, so this reaches holders it
 * has no connection to and no address of. Answers stay unverified claims: `tryHolder` decides.
 */
export async function findLISHHolder<T>(network: Network, networkID: string, lishID: string, tryHolder: (peerID: string) => Promise<T | null>, timeoutMs: number = HOLDER_SEARCH_TIMEOUT_MS): Promise<T | null> {
	const searchID = randomUUID();
	const holders: string[] = [];
	// Each answering peer is tried once, however many answers it sends.
	const answered = new Set<string>();
	let wake = (): void => {};
	registerSearchResultHandler(searchID, ann => {
		if (answered.has(ann.peerID) || !ann.lishs.some(lish => lish.id === lishID)) return;
		answered.add(ann.peerID);
		holders.push(ann.peerID);
		wake();
	});
	const deadline = Date.now() + timeoutMs;
	try {
		await network.broadcast(lishTopic(networkID), { type: 'searchLishs', searchID, query: lishID });
		for (;;) {
			const holder = holders.shift();
			// No holder is started after the time is up, whatever is still queued.
			if (holder !== undefined && Date.now() < deadline) {
				const result = await tryHolder(holder);
				if (result !== null) return result;
				continue;
			}
			const left = deadline - Date.now();
			if (left <= 0) return null;
			await new Promise<void>(resolve => {
				const timer = setTimeout(resolve, left);
				wake = (): void => {
					clearTimeout(timer);
					resolve();
				};
			});
			wake = (): void => {};
		}
	} finally {
		unregisterSearchResultHandler(searchID);
	}
}

/**
 * Network-wide LISH search.
 *
 * Flow:
 * 1. Frontend calls `searchLishs({ query })` → backend creates a session, broadcasts a pubsub
 *    `searchLishs` query on every joined network topic.
 * 2. Each receiving peer (see Network.handleSearchLishs) filters its locally shared LISHs and
 *    replies with a unicast `searchResult` over the LISH protocol stream.
 * 3. We register a per-searchID handler (registerSearchResultHandler) that aggregates results
 *    by LISH id and incrementally broadcasts `search:lishs:update` over WebSocket.
 * 4. On timeout (`network.searchTimeout`) or explicit cancel, we unregister the handler and emit
 *    `search:lishs:complete`.
 */
export function initSearchManager(networks: Networks, settings: Settings, broadcast: BroadcastFn): SearchManager {
	const sessions = new Map<string, SearchSession>();
	/**
	 * One dial budget for every unicast getLishs, opening fan-out and retry alike.
	 *
	 * {@link UNICAST_FALLBACK_PARALLEL} exists to keep the libp2p dialer from being hit with
	 * dozens of streams at once, and a retry is the same kind of dial — so it cannot have a
	 * budget of its own beside the fan-out's, or the real ceiling is the sum of the two.
	 * Retries are also the case most likely to arrive together: a node that has just joined
	 * is refused by EVERY peer, so their re-asks come due in the same tick and would dial the
	 * whole fleet at once, precisely when connections are still settling.
	 */
	let dialsInFlight = 0;
	const dialWaiters: Array<() => void> = [];

	async function acquireDial(): Promise<void> {
		if (dialsInFlight < UNICAST_FALLBACK_PARALLEL) {
			dialsInFlight++;
			return;
		}
		// Woken by releaseDial, which hands its permit straight over — the count already
		// includes ours, so nothing is added here.
		await new Promise<void>(resolve => dialWaiters.push(resolve));
	}

	function releaseDial(): void {
		// Hand the permit directly to whoever is waiting rather than freeing it and waking
		// them: between those two steps the slot looked free, so a newly arriving dial could
		// take it and the woken waiter would then take it as well — eleven at once.
		const next = dialWaiters.shift();
		if (next) next();
		else dialsInFlight--;
	}

	function endSession(searchID: string, reason: 'timeout' | 'cancel'): void {
		const session = sessions.get(searchID);
		if (!session) return;
		clearTimeout(session.timeout);
		// No armed re-ask may outlive the session it belongs to.
		for (const state of session.refusals.values()) if (state.timer) clearTimeout(state.timer);
		// A peer still inside its retry budget refused us just as much — the search simply ended
		// before its next attempt. Counting only the ones that ran out of tries reported zero
		// for a peer that refused in the last second of the search.
		for (const peerID of session.refusals.keys()) session.refusedListing.add(peerID);
		session.refusals.clear();
		// Nor may a request: it holds a shared dial permit until it finishes, so abandoning it
		// silently would make a cancelled search slow down the next one. The signal covers the
		// dials still being established, the client teardown the streams already reading.
		session.abort.abort(new Error('search ended'));
		for (const client of session.inFlightClients) client.abort(new Error('search ended'));
		session.inFlightClients.clear();
		session.disposePeerConnect();
		unregisterSearchResultHandler(searchID);
		sessions.delete(searchID);
		broadcast('search:lishs:complete', { searchID, reason, refusedPeers: session.refusedListing.size });
	}

	function handleResult(ann: SearchResultAnnouncement): void {
		trace(`[Search] result in: searchID=${ann.searchID.slice(0, 8)} from=${ann.peerID.slice(0, 12)} lishs=${ann.lishs.length} sessionExists=${sessions.has(ann.searchID)}`);
		const session = sessions.get(ann.searchID);
		if (!session) return;
		// This peer has served us, so a re-ask armed by an earlier refusal is moot however the
		// answer reached us — the pubsub path lands here too, not only the unicast one.
		session.answered.add(ann.peerID);
		session.refusedListing.delete(ann.peerID);
		clearRefusal(session, ann.peerID);
		// Map peerID → networkID is non-trivial without checking pubsub subscribers across topics;
		// for the UI we only need the peerID + a representative networkID. Pick the first joined network
		// the peer is a member of (so the FE can later open PeerDetail with that networkID).
		const networkID = findNetworkForPeer(ann.peerID);
		const updates: LishSearchResult[] = [];
		// Every row is counted, valid or not and new or not, so a repeated or malformed batch
		// spends the same budget as a fresh one and the loop below stays bounded per peer.
		let rowsLeft = MAX_SEARCH_ROWS_PER_PEER - (session.rowsFromPeer.get(ann.peerID) ?? 0);
		for (const lish of ann.lishs) {
			if (rowsLeft <= 0) break;
			rowsLeft--;
			// Rows come off the wire untyped, and they are kept and sent on to the API clients.
			if (!lish || typeof lish.id !== 'string' || lish.id.length === 0 || Buffer.byteLength(lish.id) > MAX_MANIFEST_ID_BYTES) continue;
			// A row naming a publisher that cannot own the ID is not an offer of anything that publisher signed.
			if (!listEntryHolds(lish)) continue;
			// One row per (id, publisher): a peer reporting another publisher under the same ID
			// must stay visible as a separate offer, not merge into the original publisher's row.
			const key = `${lish.id}\u0000${lish.publisher ?? ''}`;
			let row = session.results.get(key);
			if (!row) {
				row = {
					id: lish.id,
					...(typeof lish.name === 'string' && Buffer.byteLength(lish.name) <= MAX_MANIFEST_NAME_BYTES ? { name: lish.name } : {}),
					...(Number.isSafeInteger(lish.totalSize) && lish.totalSize! >= 0 ? { totalSize: lish.totalSize } : {}),
					...(lish.publisher !== undefined ? { publisher: lish.publisher } : {}),
					peers: [],
				};
				session.results.set(key, row);
			}
			// Avoid duplicate peer entries for the same LISH (same peer responding twice via mesh paths).
			if (!row.peers.some(p => p.peerID === ann.peerID)) {
				row.peers.push({ peerID: ann.peerID, networkID });
			}
			updates.push(row);
		}
		session.rowsFromPeer.set(ann.peerID, MAX_SEARCH_ROWS_PER_PEER - rowsLeft);
		if (updates.length > 0) broadcast('search:lishs:update', { searchID: ann.searchID, lishs: updates });
	}

	/**
	 * Best-effort lookup: find any joined network this peer is currently subscribed to.
	 * Used so the FE can later dial the peer through that network. Empty string if not found
	 * (peer is reachable on a different network or already disconnected — FE shows it but dial may fail).
	 */
	function findNetworkForPeer(peerID: string): string {
		const network = networks.getNetwork();
		if (!network.isRunning()) return '';
		for (const config of networks.list()) {
			if (!config.enabled || !networks.isJoined(config.networkID)) continue;
			if (network.getTopicPeers(config.networkID).includes(peerID)) return config.networkID;
		}
		return '';
	}

	async function startSearch(p: { query: string }): Promise<{ searchID: string }> {
		const query = (p.query ?? '').trim();
		if (query.length === 0) throw new Error('search query is empty');
		// Refuse here what every responder refuses anyway. Without this the search is sent,
		// each peer drops it on the same bound and answers with an empty list, and the user is
		// told nothing was found — which is not what happened.
		if (query.length > MAX_SEARCH_QUERY_LENGTH) throw new CodedError(ErrorCodes.SEARCH_QUERY_TOO_LONG, String(query.length));
		const searchID = randomUUID();
		const timeoutMs = settings.get('network.searchTimeout') ?? 30_000;
		const network = networks.getRunningNetwork();
		const selfPeerID = network.getNodeInfo()?.peerID ?? '';
		const queried: Queried = new Set();
		const refusals = new Map<string, RefusalState>();
		// Live listener: every peer that completes a libp2p connection while
		// this search is in flight gets a unicast `getLishs(query)`. Catches
		// the case where a peer appears via mDNS / peer-announce / hole-punch
		// AFTER the user clicked Search but BEFORE the timeout fires, so the
		// result shows up without the user having to retry.
		const disposePeerConnect = network.onPeerConnect(peerID => {
			if (!sessions.has(searchID)) return;
			if (!peerID || peerID === selfPeerID) return;
			if (queried.has(peerID)) return;
			queried.add(peerID);
			void queryOnePeer(searchID, query, peerID).catch(() => {
				/* logged inside queryOnePeer */
			});
		});
		// NOT driven by the peer's SUBSCRIBE, deliberately. That event says only that WE now
		// know the peer is a member; the refusal we are recovering from is the other
		// direction — it has not processed OUR subscription yet — so the event carries no
		// news about whether asking again would work. Using it to bring a retry forward meant
		// a handful of subscription events could spend the whole budget inside a second,
		// before the peer was ready, after which nothing asked again for the rest of the
		// search. The timer is the only honest signal here: neither side can observe the
		// other's readiness, so the retry simply waits and tries.
		const session: SearchSession = {
			searchID,
			query,
			startedAt: Date.now(),
			results: new Map(),
			timeout: setTimeout(() => endSession(searchID, 'timeout'), timeoutMs),
			queried,
			disposePeerConnect,
			refusals,
			refusedListing: new Set<string>(),
			answered: new Set<string>(),
			rowsFromPeer: new Map<string, number>(),
			inFlightClients: new Set<LISHClient>(),
			abort: new AbortController(),
		};
		sessions.set(searchID, session);
		registerSearchResultHandler(searchID, handleResult);
		// Broadcast the query on every joined network topic. If broadcast fails on a particular
		// topic, log and continue — the search is still useful on other networks.
		const message = { type: 'searchLishs', searchID, query };
		for (const config of networks.list()) {
			if (!config.enabled || !networks.isJoined(config.networkID)) continue;
			try {
				await network.broadcast(lishTopic(config.networkID), message);
			} catch (err: any) {
				console.warn(`[Search] broadcast on ${config.networkID.slice(0, 8)} failed: ${err?.message ?? err}`);
			}
		}
		// Kick off the unicast fallback in parallel with the pubsub broadcast.
		// The fallback covers two windows the pubsub path leaves open:
		//  1. Peer subscribed but skipped by floodPublish (NaN score, dead
		//     RPC stream, sparse mesh) — `getPeers()` returns them too.
		//  2. Peer connected at the libp2p layer but the gossipsub SUBSCRIBE
		//     RPC has not yet propagated. floodPublish only iterates
		//     `pubsub.getSubscribers(topic)` so these peers silently miss the
		//     query; the unicast dial reaches them the moment the connection
		//     is up, independent of gossipsub state.
		runUnicastFallback(session).catch(err => trace(`[Search] unicast fallback ${searchID.slice(0, 8)} failed: ${err?.message ?? err}`));
		return { searchID };
	}

	/**
	 * Initial unicast fan-out at search start. Queries the union of every
	 * libp2p-connected peer (across all networks; we don't try to map peers
	 * to lishnets here — the server-side `isUploadAdvertisable` guard plus
	 * the optional query filter handle that on the responder). Live peers
	 * that connect AFTER this snapshot are picked up by the
	 * `peer:connect` listener installed in `startSearch`.
	 */
	async function runUnicastFallback(session: SearchSession): Promise<void> {
		const { searchID, query, queried } = session;
		const network = networks.getRunningNetwork();
		const selfPeerID = network.getNodeInfo()?.peerID ?? '';
		// `getPeers()` is the libp2p-connection peer set, NOT the gossipsub
		// subscriber set. Includes peers freshly dialed via mDNS for whom
		// gossipsub SUBSCRIBE has not yet completed — exactly the case the
		// fallback exists to fix.
		const peerList = network.getPeers().filter(p => p && p !== selfPeerID && !queried.has(p));
		for (const p of peerList) queried.add(p);
		if (peerList.length === 0) {
			trace(`[Search] unicast fallback ${searchID.slice(0, 8)}: no connected peers in snapshot`);
			return;
		}
		trace(`[Search] unicast fallback ${searchID.slice(0, 8)}: snapshot dispatching to ${peerList.length} peer(s)`);
		let cursor = 0;
		// The dial permit inside queryOnePeer is what now enforces the ceiling — the retry path
		// shares it, so this pool alone could not. It stays because it also bounds how many
		// pending queries exist at once: without it a large fleet would build one promise per
		// peer up front, all of them queued on the same permit.
		const workerCount = Math.min(UNICAST_FALLBACK_PARALLEL, peerList.length);
		const workers = Array.from({ length: workerCount }, async () => {
			for (;;) {
				// Bail immediately if the session has been cancelled or timed
				// out — no point opening a stream for results we will discard.
				if (!sessions.has(searchID)) return;
				const idx = cursor++;
				if (idx >= peerList.length) return;
				await queryOnePeer(searchID, query, peerList[idx]!);
			}
		});
		await Promise.allSettled(workers);
	}

	/**
	 * Forget a peer's retry state and cancel whatever it still had pending.
	 *
	 * Called when the peer has served us — over either channel, and an empty list is an
	 * answer too — so it also stops counting as one we could not search.
	 */
	function clearRefusal(session: SearchSession, peerID: string): void {
		session.refusedListing.delete(peerID);
		const state = session.refusals.get(peerID);
		if (!state) return;
		if (state.timer) clearTimeout(state.timer);
		session.refusals.delete(peerID);
	}

	/**
	 * Arm the delayed re-ask of a peer that just refused us.
	 *
	 * The refusal means the peer has not yet processed our own subscription. Both sides
	 * converge out of that on their own, but on no schedule we control or can observe: the
	 * peer's own SUBSCRIBE tells us only that WE now know it is a member, never that it knows
	 * about us. There is therefore no event worth waiting for, so the retry is simply timed,
	 * and the attempt is spent when the query goes out rather than when its answer comes back.
	 */
	function scheduleRefusalRetry(session: SearchSession, peerID: string): void {
		const state = session.refusals.get(peerID);
		if (!state || state.timer) return;
		if (state.attempts >= MAX_LISTING_REFUSAL_RETRIES) {
			trace(`[Search] ${session.searchID.slice(0, 8)}: ${peerID.slice(0, 12)} still refuses the listing, giving up`);
			session.refusedListing.add(peerID);
			session.refusals.delete(peerID);
			return;
		}
		// Jittered, because the peers that refuse us usually refuse us together — a fixed
		// delay would line their retries up into one burst on every tick.
		const delay = LISTING_REFUSAL_RETRY_MS + Math.floor(Math.random() * LISTING_REFUSAL_RETRY_JITTER_MS);
		state.timer = setTimeout(() => {
			state.timer = null;
			if (!sessions.has(session.searchID)) return;
			state.attempts++;
			// queryOnePeer waits for a dial permit, so a fleet-wide burst of re-asks queues up
			// behind the same cap the opening fan-out obeys instead of going out at once.
			void queryOnePeer(session.searchID, session.query, peerID).catch(() => {
				/* logged inside queryOnePeer */
			});
		}, delay);
	}

	async function queryOnePeer(searchID: string, query: string, peerID: string): Promise<void> {
		if (!sessions.has(searchID)) return;
		// Every caller funnels through here, so holding the dial permit around the whole
		// exchange is what makes UNICAST_FALLBACK_PARALLEL a real ceiling rather than one the
		// retry path can step around.
		await acquireDial();
		try {
			await queryOnePeerAdmitted(searchID, query, peerID);
		} finally {
			releaseDial();
		}
	}

	async function queryOnePeerAdmitted(searchID: string, query: string, peerID: string): Promise<void> {
		// Re-read after the wait: the session may have ended while we queued for a permit.
		const session = sessions.get(searchID);
		if (!session) return;
		// And the peer may have answered over the other channel while we queued. Asking it
		// again would spend a slot the peers we are still waiting on need.
		if (session.answered.has(peerID)) return;
		const network = networks.getRunningNetwork();
		let client: LISHClient | undefined;
		try {
			const { stream } = await network.dialProtocolByPeerId(peerID, LISH_PROTOCOL, session.abort.signal);
			client = new LISHClient(stream);
			// The abort signal above ends the dial when the session does, but a dial that had
			// already produced a stream can still land after that — and there was no client to
			// tear down while it ran. Ask again before spending the stream on a question
			// nobody is waiting for the answer to.
			if (!sessions.has(searchID)) {
				client.abort(new Error('search ended'));
				return;
			}
			// Registered before the request, so ending the session can tear it down mid-read.
			session.inFlightClients.add(client);
			const lishs = await client.requestList(query);
			if (!sessions.has(searchID)) return;
			// Defense-in-depth: peers running an older version silently ignore
			// the `query` field in our getLishs request and respond with their
			// FULL advertised list. Without a client-side filter that would
			// produce false-positive matches in the UI. Apply the same
			// case-insensitive substring rule used by the server-side filter
			// (network.ts:handleSearchLishs) so old peers behave identically
			// to upgraded ones from the caller's perspective.
			const q = query.toLowerCase();
			const matches = lishs.filter(l => {
				if (typeof l.id !== 'string') return false;
				if (l.id.toLowerCase().includes(q)) return true;
				return (l.name?.toLowerCase() ?? '').includes(q);
			});
			// An empty list is now a final answer — a peer that cannot serve us says so with
			// PEER_LISTING_NOT_AUTHORIZED instead, handled below.
			if (matches.length > 0) {
				// Re-use the same aggregation/dedup path as the pubsub-driven
				// responses, so a peer reachable through both channels never
				// produces a duplicate row in the FE result list.
				handleResult({ searchID, peerID, lishs: matches });
			}
			// The peer answered, so nothing is owed — including a timer armed by an earlier
			// refusal, which would otherwise fire after the question was already settled.
			clearRefusal(session, peerID);
		} catch (err: any) {
			if (err?.code === ErrorCodes.PEER_LISTING_NOT_AUTHORIZED) {
				// Not for a peer that has already served us: its answer settled the question, and
				// this refusal is only the other channel arriving late.
				if (!session.answered.has(peerID)) {
					if (!session.refusals.has(peerID)) session.refusals.set(peerID, { attempts: 0, timer: null });
					scheduleRefusalRetry(session, peerID);
				}
				return;
			}
			trace(`[Search] unicast getLishs to ${peerID.slice(0, 12)} failed: ${err?.message ?? err}`);
			// A peer already in the retry cycle that now fails to answer at all is in the same
			// unsettled state the cycle exists for, so keep it going on its remaining budget.
			// Dropping it here left the peer holding spent state that nothing would ever arm.
			if (session.refusals.has(peerID)) scheduleRefusalRetry(session, peerID);
		} finally {
			// Deregistered only once it is actually closed. `close()` can wait — on a write
			// draining, on the remote — and until it returns this request still holds its dial
			// permit, so dropping it from the set any earlier left a cancelled search with a
			// slot nothing was allowed to tear down.
			try {
				await client?.close().catch(() => {});
			} finally {
				if (client) session.inFlightClients.delete(client);
			}
		}
	}

	function cancelSearch(p: { searchID: string }): { ok: true } {
		endSession(p.searchID, 'cancel');
		return { ok: true };
	}

	function stopAll(): void {
		for (const id of [...sessions.keys()]) endSession(id, 'cancel');
	}

	return { startSearch, cancelSearch, stopAll };
}
