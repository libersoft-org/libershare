import type { LISHid } from '@shared';
import type { LISHClient } from './lish-protocol.ts';
import type { ConnectionType } from './peer-tracker.ts';
import { registerDownloadPeer, unregisterDownloadPeer, unregisterAllPeersForLISH, updatePeerHavePercent } from './peer-tracker.ts';
import { trace } from '../logger.ts';
import { networkSetting } from '../settings.ts';
type NodeID = string;
export interface PeerManagerCallbacks {
	/**
	 * Fired synchronously after a peer is successfully added via tryAdd().
	 * Used by downloadChunks() to dynamically spawn a peerLoop for newly-joined peers
	 * (whether they arrived via pubsub 'have' or probeTopicPeers).
	 */
	onPeerAdded?: (peerID: NodeID, client: LISHClient) => void;
}

/**
 * Global per-LISH download peer cap from settings. 0 = unlimited. Applied per
 * PeerManager instance (one manager per Downloader = one per LISH). Enforced in
 * tryAdd() and queryable via hasCapacity() so callers can skip expensive dials.
 */
function maxDownloadPeersPerLISH(): number {
	return Math.max(0, Math.floor(networkSetting('maxDownloadPeersPerLISH')));
}

/**
 * Central owner of peer-related state for a single download session.
 *
 * Invariants (maintained by atomic methods on this class):
 *  - A peerID is in at most one of `peers` / `dropped` / `banned` at any time.
 *  - `activeLoops ⊆ peers` (a peer has an active loop only while it's connected).
 *  - Every entry in `peers` maps to a live LISHClient; remove() always closes it.
 *
 * All check-then-act patterns (the "if not connected, dial + add" race) are replaced
 * by a single atomic tryAdd() — caller hands over the dialed client, which either becomes
 * the canonical client (true returned) or must be closed by the caller (false returned).
 *
 * Dropped peers are soft quarantine (auto-recover via 'have' pubsub or ~5min cyclic reset).
 * Banned peers are permanent for the app session (actively malicious behavior only).
 */
export class PeerManager {
	private lishID: LISHid | null = null;
	private readonly peers = new Map<NodeID, LISHClient>();
	/** An idle loop keeps its stream for a reader without reserving any of the peer's window. */
	private readonly activeLoops = new Map<NodeID, 'busy' | 'idle'>();
	private static readonly downloadsPerPeer = new Map<NodeID, number>();
	private static readonly probesPerPeer = new Map<NodeID, number>();
	private readonly probing = new Set<NodeID>();
	private readonly bannedPeers = new Set<NodeID>();
	private readonly droppedPeers = new Set<NodeID>();
	/** Wall-clock timestamp of the last droppedPeers reset. Drives maybeResetDroppedAfter5Min(). */
	private lastDroppedReset = Date.now();
	private callbacks: PeerManagerCallbacks = {};
	/** Callers of waitForPeer() that have not been answered yet. */
	private readonly peerWaiters = new Set<() => void>();

	// ============ Lifecycle ============

	/**
	 * Bind the manager to a concrete LISH. Must be called before any add/remove operation
	 * that interacts with the peer-tracker (i.e. before peers are added).
	 */
	setLishID(lishID: LISHid): void {
		this.lishID = lishID;
	}

	setCallbacks(cb: PeerManagerCallbacks): void {
		this.callbacks = cb;
	}

	clearCallbacks(): void {
		this.callbacks = {};
	}

	// ============ Membership queries ============

	size(): number {
		return this.peers.size;
	}

	has(peerID: NodeID): boolean {
		return this.peers.has(peerID);
	}

	isBanned(peerID: NodeID): boolean {
		return this.bannedPeers.has(peerID);
	}

	isDropped(peerID: NodeID): boolean {
		return this.droppedPeers.has(peerID);
	}

	bannedSize(): number {
		return this.bannedPeers.size;
	}

	droppedSize(): number {
		return this.droppedPeers.size;
	}

	/** True if the peer is eligible for a new dial (not connected, not banned, not dropped). */
	canDial(peerID: NodeID): boolean {
		return !this.peers.has(peerID) && !this.bannedPeers.has(peerID) && !this.droppedPeers.has(peerID);
	}

	/**
	 * True if we can accept another peer under the per-LISH cap.
	 * Callers check this before dialing to avoid wasted network round-trips.
	 * tryAdd() re-checks atomically — this is just an advisory gate.
	 */
	hasCapacity(): boolean {
		const cap = maxDownloadPeersPerLISH();
		return cap === 0 || this.peers.size < cap;
	}

	// ============ Adding / removing peers ============

	/**
	 * Atomically try to add a peer. If another codepath already added the peer concurrently
	 * (classic check-then-act race), returns false — caller MUST close the passed client to
	 * avoid a stream leak.
	 *
	 * Fires onPeerAdded callback when add succeeds. Callback may synchronously spawn a peerLoop.
	 */
	tryAdd(peerID: NodeID, client: LISHClient, connectionType: ConnectionType, havePercent?: number): boolean {
		if (this.peers.has(peerID)) return false;
		const cap = maxDownloadPeersPerLISH();
		if (cap > 0 && this.peers.size >= cap) return false;
		this.peers.set(peerID, client);
		if (this.lishID) {
			if (havePercent !== undefined) registerDownloadPeer(this.lishID, peerID, connectionType, havePercent);
			else registerDownloadPeer(this.lishID, peerID, connectionType);
		}
		this.callbacks.onPeerAdded?.(peerID, client);
		for (const wake of [...this.peerWaiters]) wake();
		return true;
	}

	/**
	 * Resolves as soon as a peer is connected: at once when one already is, otherwise with the
	 * next successful tryAdd(), after `timeoutMs`, or when `signal` aborts — whichever comes first.
	 */
	waitForPeer(timeoutMs: number, signal?: AbortSignal): Promise<void> {
		if (this.peers.size > 0 || signal?.aborted) return Promise.resolve();
		return new Promise(resolve => {
			const done = (): void => {
				clearTimeout(timer);
				signal?.removeEventListener('abort', done);
				this.peerWaiters.delete(done);
				resolve();
			};
			const timer = setTimeout(done, timeoutMs);
			signal?.addEventListener('abort', done, { once: true });
			this.peerWaiters.add(done);
		});
	}

	/**
	 * Remove a peer with a given disposition:
	 *  - 'drop'       — soft quarantine (can auto-recover via 'have' pubsub or ~5min cyclic reset)
	 *  - 'ban'        — permanent for this app session (malicious behavior)
	 *  - 'disconnect' — plain removal (graceful end of download / enable/disable cycle)
	 *
	 * Fire-and-forget close. Returns immediately. Close errors logged at trace level.
	 */
	remove(peerID: NodeID, reason: 'drop' | 'ban' | 'disconnect'): void {
		const client = this.peers.get(peerID);
		this.peers.delete(peerID);
		this.markInactive(peerID);
		if (this.lishID) unregisterDownloadPeer(this.lishID, peerID);
		if (reason === 'drop') this.droppedPeers.add(peerID);
		if (reason === 'ban') this.bannedPeers.add(peerID);
		if (client) {
			client.close().catch((err: any) => trace(`[PM] remove(${reason}) close: ${err?.message ?? err}`));
		}
	}

	/** Like remove(), but awaits client.close() — for shutdown paths that want to ensure graceful close. */
	async removeAwait(peerID: NodeID, reason: 'drop' | 'ban' | 'disconnect'): Promise<void> {
		const client = this.peers.get(peerID);
		this.peers.delete(peerID);
		this.markInactive(peerID);
		if (this.lishID) unregisterDownloadPeer(this.lishID, peerID);
		if (reason === 'drop') this.droppedPeers.add(peerID);
		if (reason === 'ban') this.bannedPeers.add(peerID);
		if (client) {
			await client.close().catch((err: any) => trace(`[PM] removeAwait(${reason}) close: ${err?.message ?? err}`));
		}
	}

	// ============ Iteration ============

	/** Live view. Use when you need to see peers added after iteration started (e.g. dynamic loop spawn). */
	entries(): IterableIterator<[NodeID, LISHClient]> {
		return this.peers.entries();
	}

	/** Immutable point-in-time snapshot. */
	snapshot(): Array<[NodeID, LISHClient]> {
		return [...this.peers.entries()];
	}

	// ============ Active peerLoop tracking ============

	/** All LISHs downloading from this peer share its connection and request window. */
	static activeDownloads(peerID: NodeID): number {
		return PeerManager.downloadsPerPeer.get(peerID) ?? 0;
	}

	/** A pending probe shares the transport with every other LISH fetched from this peer. */
	static hasPendingProbe(peerID: NodeID): boolean {
		return PeerManager.probesPerPeer.has(peerID);
	}

	/** Repeated searches from waiting readers need only one probe per LISH and peer. */
	async probeOnce<T>(peerID: NodeID, probe: () => Promise<T>): Promise<T | undefined> {
		if (this.probing.has(peerID)) return;
		this.probing.add(peerID);
		const counts = PeerManager.probesPerPeer;
		counts.set(peerID, (counts.get(peerID) ?? 0) + 1);
		try {
			return await probe();
		} finally {
			this.probing.delete(peerID);
			const left = counts.get(peerID)! - 1;
			if (left) counts.set(peerID, left);
			else counts.delete(peerID);
		}
	}

	markActive(peerID: NodeID): void {
		if (this.activeLoops.has(peerID)) return;
		this.setLoopState(peerID, 'busy');
	}

	markInactive(peerID: NodeID): void {
		if (!this.activeLoops.has(peerID)) return;
		this.setLoopState(peerID, 'idle');
		this.activeLoops.delete(peerID);
	}

	setLoopState(peerID: NodeID, state: 'busy' | 'idle', client?: LISHClient): void {
		// A worker may wake after its stream has been replaced.
		if (client && (this.peers.get(peerID) !== client || !this.activeLoops.has(peerID))) return;
		if (this.activeLoops.get(peerID) === state) return;
		this.activeLoops.set(peerID, state);
		const count = PeerManager.activeDownloads(peerID) + (state === 'busy' ? 1 : -1);
		if (count > 0) PeerManager.downloadsPerPeer.set(peerID, count);
		else PeerManager.downloadsPerPeer.delete(peerID);
	}

	isActive(peerID: NodeID): boolean {
		return this.activeLoops.has(peerID);
	}

	// ============ Dropped cycle management ============

	/** A 'have' pubsub message arrived from a dropped peer — it's alive, remove from quarantine. */
	clearDropped(peerID: NodeID): boolean {
		return this.droppedPeers.delete(peerID);
	}

	clearAllDropped(): void {
		this.droppedPeers.clear();
		this.lastDroppedReset = Date.now();
	}

	/**
	 * Time-based dropped-peers reset. Called from any peer-discovery cycle.
	 * Returns true iff ≥5 minutes elapsed since the last reset and droppedPeers was cleared.
	 * Replaces the old fixed-cycle-count logic so the reset cadence is independent of the
	 * (now adaptive) discovery interval.
	 */
	maybeResetDroppedAfter5Min(): boolean {
		if (Date.now() - this.lastDroppedReset >= 5 * 60_000) {
			this.droppedPeers.clear();
			this.lastDroppedReset = Date.now();
			return true;
		}
		return false;
	}

	// ============ Have-percent passthrough ============

	updateHavePercent(peerID: NodeID, havePercent: number): void {
		if (this.lishID) updatePeerHavePercent(this.lishID, peerID, havePercent);
	}

	// ============ Bulk operations ============

	/**
	 * Close all peer clients and clear the peers map (preserves banned/dropped state).
	 * For hot paths (disable, setError, doWork retry) — every one of them discards
	 * these clients, so the streams are aborted rather than half-closed: `close()`
	 * ends our write side only and a chunk already in flight would keep arriving
	 * from the remote. Leaving a lishnet must stop the transfer now, not eventually.
	 */
	closeAll(reason: string): void {
		const clients = [...this.peers.values()];
		this.peers.clear();
		for (const id of this.activeLoops.keys()) this.markInactive(id);
		if (this.lishID) unregisterAllPeersForLISH(this.lishID);
		for (const client of clients) client.abort(new Error(`closeAll(${reason})`));
	}

	/**
	 * Close-all with awaited closes — for destroy() / downloadChunks finally.
	 * `immediate` aborts instead of half-closing, for teardown paths where no
	 * in-flight read may outlive the call.
	 */
	async closeAllAwait(reason: string, immediate = false): Promise<void> {
		const clients = [...this.peers.values()];
		this.peers.clear();
		for (const id of this.activeLoops.keys()) this.markInactive(id);
		if (this.lishID) unregisterAllPeersForLISH(this.lishID);
		for (const client of clients) {
			if (immediate) {
				client.abort(new Error(`closeAllAwait(${reason})`));
				continue;
			}
			await client.close().catch((err: any) => trace(`[PM] closeAllAwait(${reason}) close: ${err?.message ?? err}`));
		}
	}
}
