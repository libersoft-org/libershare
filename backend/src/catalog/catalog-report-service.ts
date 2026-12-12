import { type Database } from 'bun:sqlite';
import type { Stream } from '@libp2p/interface';
import { CodedError, ErrorCodes, type CatalogRole, type ICatalogReportOutboxItem, type ICatalogReports } from '@shared';
import { decode, encode } from '../protocol/codec.ts';
import { CATALOG_REPORT_PROTOCOL } from '../protocol/constants.ts';
import { addPendingDelivery, countPendingReports, deferNetworkDeliveries, dueDeliveries, endDelivery, getOutboxItem, getOutboxReport, hasInboxReport, insertInboxReport, insertOutboxReport, listDeliveries, listInbox, listOutbox, markAttemptFailed, markDelivered, pendingRecipients, pruneInbox, pruneOutbox, reportsWithPendingDeliveries, type DueDelivery } from '../db/catalog-reports.ts';
import { getCatalogEntry, listCatalogRoles, type CatalogKey } from '../db/catalog.ts';
import { type CatalogEventSigner } from './catalog-event.ts';
import { CATALOG_REPORT_LIMITS } from './catalog-limits.ts';
import { createReport, envelopeFor, openReport, parseReportEnvelope, reportID, verifyReportSignature, type ReportCore, type ReportOpener } from './catalog-report.ts';
import { exchangeReportFrame, serveReportFrame } from './catalog-report-stream.ts';
import { CATALOG_ROLE_RANK, catalogRoleMay } from './catalog-rules.ts';

/** What reports need from the libp2p node. */
export interface CatalogReportNetwork extends CatalogEventSigner, ReportOpener {
	dialProtocolByPeerId(peerID: string, protocol: string, signal?: AbortSignal): Promise<{ stream: Stream }>;
	getTopicPeers(networkID: string): string[];
	getRecentTopicMembers(networkID: string): string[];
	getNodeInfo(): { peerID: string } | null;
}

/** Dependencies of {@link CatalogReportService}. */
export interface CatalogReportDeps {
	readonly db: Database;
	getNetwork(): CatalogReportNetwork;
	/** Key of a followed catalog, or null. */
	keyOf(networkID: string): CatalogKey | null;
	/** IDs of the followed networks. */
	networkIDs(): string[];
	/** Whether this node may write to the catalog now (whole log loaded and compared recently). */
	writable(networkID: string): boolean;
	/** Whether the roles of the network's library are known for good: the whole log of a peer is loaded. */
	rolesFinal(networkID: string): boolean;
	emit(event: 'catalog:reports', data: Record<string, unknown>): void;
	now?(): number;
	random?(): number;
}

/** Answer of a report receiver: the acknowledged report ID, or why the report was refused. */
export type ReportAnswer = { readonly ack: string } | { readonly error: 'invalid' | 'unknown-catalog' | 'not-recipient' | 'not-member' | 'not-authorized' | 'busy' };

interface Window {
	start: number;
	count: number;
}

/**
 * Reports about library items, delivered out of band: signed by the reporter's node key,
 * readable only by the holders of a role that receives reports, kept in a local outbox with one
 * delivery per recipient until each acknowledges. There is no mailbox: an unreachable recipient
 * is retried with backoff until the report's time to live ends.
 */
export class CatalogReportService {
	private readonly deps: CatalogReportDeps;
	private readonly senderWindows = new Map<string, Window>();
	private readonly inboundPeers = new Set<string>();
	private readonly inboundRuns = new Set<Promise<void>>();
	private abort = new AbortController();
	private timer: ReturnType<typeof setInterval> | null = null;
	private ticking: Promise<void> | null = null;
	private rerun = false;
	private stopped = true;

	constructor(deps: CatalogReportDeps) {
		this.deps = deps;
	}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	/** Start the retry loop. Idempotent. */
	start(): void {
		if (!this.stopped) return;
		this.stopped = false;
		this.abort = new AbortController();
		this.timer = setInterval(() => void this.tick(), CATALOG_REPORT_LIMITS.tickMs);
		void this.tick();
	}

	/** Stop the loop and resolve once running deliveries and inbound streams ended, so nothing touches the database afterwards. */
	async stop(): Promise<void> {
		this.stopped = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		this.abort.abort(new Error('reports stopped'));
		await Promise.allSettled([this.ticking, ...this.inboundRuns]);
	}

	/**
	 * Peer IDs whose live role has the right to receive reports in `key`'s catalog, highest role
	 * first, never this node itself. The right comes from the permission matrix.
	 */
	recipientsOf(key: CatalogKey, self: string | undefined = this.deps.getNetwork().getNodeInfo()?.peerID): string[] {
		const best = new Map<string, number>();
		for (const row of listCatalogRoles(this.deps.db, key)) {
			const role = row.role as CatalogRole;
			if (row.subject === self || !(role in CATALOG_ROLE_RANK) || !catalogRoleMay(role, 'reports:receive')) continue;
			best.set(row.subject, Math.max(best.get(row.subject) ?? 0, CATALOG_ROLE_RANK[role]));
		}
		return [...best.entries()]
			.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
			.slice(0, CATALOG_REPORT_LIMITS.maxRecipients)
			.map(([peer]) => peer);
	}

	// -- sending --

	/**
	 * Report a live item. Refused before the whole log is loaded, like every write. The report is
	 * stored in the outbox first and then delivered to each recipient by the retry loop.
	 */
	async report(networkID: string, lishID: string, reason: string): Promise<ICatalogReportOutboxItem> {
		const key = this.deps.keyOf(networkID);
		if (!key) throw new CodedError(ErrorCodes.CATALOG_NOT_FOUND, networkID);
		if (!this.deps.writable(networkID)) throw new CodedError(ErrorCodes.CATALOG_NOT_LOADED, networkID);
		const network = this.deps.getNetwork();
		const self = network.getNodeInfo()?.peerID;
		if (!self) throw new CodedError(ErrorCodes.NETWORK_NOT_RUNNING);
		const item = getCatalogEntry(this.deps.db, key, lishID);
		if (!item || item.deleted) throw new CodedError(ErrorCodes.CATALOG_ITEM_NOT_FOUND, lishID);
		const now = this.now();
		const created = await createReport(network, { catalog: networkID, genesis: key.genesis, created: new Date(now).toISOString(), content: { lishID, manifestHash: item.manifestHash, name: item.name ?? lishID, reason } });
		// No await from here to the insert, so concurrent reports cannot both pass the queue check.
		if (this.deps.keyOf(networkID)?.genesis !== key.genesis) throw new CodedError(ErrorCodes.CATALOG_NOT_FOUND, networkID);
		if (!this.deps.writable(networkID)) throw new CodedError(ErrorCodes.CATALOG_NOT_LOADED, networkID);
		const current = getCatalogEntry(this.deps.db, key, lishID);
		if (!current || current.deleted || current.manifestHash !== item.manifestHash) throw new CodedError(ErrorCodes.CATALOG_ITEM_NOT_FOUND, lishID);
		const recipients = this.recipientsOf(key, self);
		if (recipients.length === 0) throw new CodedError(ErrorCodes.CATALOG_NO_REPORT_RECIPIENT, networkID);
		if (countPendingReports(this.deps.db, networkID) >= CATALOG_REPORT_LIMITS.maxPendingPerNetwork) throw new CodedError(ErrorCodes.CATALOG_REPORT_QUEUE_FULL, networkID);
		insertOutboxReport(this.deps.db, { id: created.id, networkID, genesis: key.genesis, lishID, reason, createdAt: now, core: encode({ ...created.core, sig: created.sig }), contentKey: created.contentKey }, recipients, now);
		this.deps.emit('catalog:reports', { networkID });
		void this.tick();
		return getOutboxItem(this.deps.db, created.id)!;
	}

	/** Received reports and the delivery state of sent ones. */
	reports(networkID: string): ICatalogReports {
		const key = this.deps.keyOf(networkID);
		if (!key) throw new CodedError(ErrorCodes.CATALOG_NOT_FOUND, networkID);
		return { inbox: listInbox(this.deps.db, key, 500), outbox: listOutbox(this.deps.db, key, 200) };
	}

	/**
	 * One pass of the retry loop: give up expired reports, bring the delivery rows of the rest in
	 * line with the roles held now, and try every due delivery. One pass at a time; a call during a
	 * pass makes another follow it. Never rejects.
	 */
	tick(): Promise<void> {
		if (this.stopped) return Promise.resolve();
		if (this.ticking) {
			this.rerun = true;
			return this.ticking;
		}
		this.ticking = this.pass()
			.catch(error => console.log(`[Catalog] report delivery pass failed: ${error instanceof Error ? error.message : String(error)}`))
			.finally(() => {
				this.ticking = null;
				if (this.rerun && !this.stopped) {
					this.rerun = false;
					void this.tick();
				}
			});
		return this.ticking;
	}

	private async pass(): Promise<void> {
		const { db } = this.deps;
		const now = this.now();
		pruneOutbox(db, now - CATALOG_REPORT_LIMITS.outboxRetentionMs);
		pruneInbox(db, now - CATALOG_REPORT_LIMITS.inboxRetentionMs);
		for (const report of reportsWithPendingDeliveries(db)) this.refresh(report.id, report.networkID, now);
		while (!this.stopped) {
			const due = dueDeliveries(db, this.now(), CATALOG_REPORT_LIMITS.concurrency);
			if (due.length === 0) return;
			await Promise.all(due.map(delivery => this.deliver(delivery)));
		}
	}

	/** Expire an old report, or make its pending deliveries match the recipients of the roles held now. */
	private refresh(id: string, networkID: string, now: number): void {
		const { db } = this.deps;
		const report = getOutboxReport(db, id);
		if (!report) return;
		let changed = false;
		if (now - report.createdAt >= CATALOG_REPORT_LIMITS.ttlMs) {
			for (const recipient of pendingRecipients(db, id)) endDelivery(db, id, recipient, 'expired');
			changed = true;
		} else {
			const key = this.deps.keyOf(networkID);
			if (!key || !this.deps.writable(networkID)) return;
			const self = this.deps.getNetwork().getNodeInfo()?.peerID;
			if (!self) return;
			const current = new Set(this.recipientsOf(key, self));
			const known = new Map(listDeliveries(db, id).map(delivery => [delivery.recipient, delivery.state]));
			for (const recipient of current) {
				const state = known.get(recipient);
				if (state !== undefined && state !== 'dropped') continue;
				addPendingDelivery(db, id, networkID, recipient, now);
				changed = true;
			}
			// Only roles known for good take a recipient away: while the library is loaded again (after
			// a reset) nobody holds a role yet, and dropping then would lose the report for good.
			if (this.deps.rolesFinal(networkID))
				for (const recipient of pendingRecipients(db, id))
					if (!current.has(recipient)) {
						endDelivery(db, id, recipient, 'dropped');
						changed = true;
					}
		}
		if (changed) this.deps.emit('catalog:reports', { networkID });
	}

	private async deliver(due: DueDelivery): Promise<void> {
		const { db } = this.deps;
		// A locked or stale library can still list a former moderator as a recipient.
		if (!this.deps.writable(due.networkID)) return deferNetworkDeliveries(db, due.networkID, this.now() + CATALOG_REPORT_LIMITS.tickMs);
		const report = getOutboxReport(db, due.reportID);
		if (!report) return;
		try {
			const stored = decode<ReportCore & { sig: string }>(report.core);
			const envelope = envelopeFor({ core: stored, sig: stored.sig, contentKey: report.contentKey }, due.recipient);
			const { stream } = await this.deps.getNetwork().dialProtocolByPeerId(due.recipient, CATALOG_REPORT_PROTOCOL, AbortSignal.any([this.abort.signal, AbortSignal.timeout(CATALOG_REPORT_LIMITS.attemptTimeoutMs)]));
			// The dial took a while: a recipient revoked meanwhile gets nothing. The attempt counts as
			// failed, so it waits its backoff, and the next pass drops the recipient.
			const key = this.deps.keyOf(due.networkID);
			if (!key || !this.deps.writable(due.networkID) || !this.recipientsOf(key).includes(due.recipient)) {
				stream.abort(new Error('no longer a recipient'));
				throw new Error('no longer a recipient');
			}
			const answer = (await exchangeReportFrame(stream, encode(envelope), this.abort.signal)) as Partial<Record<'ack' | 'error', unknown>> | null;
			if (answer?.['ack'] !== report.id) throw new Error(`recipient answered ${typeof answer?.['error'] === 'string' ? answer['error'].slice(0, 40) : 'nothing usable'}`);
			markDelivered(db, due.reportID, due.recipient, this.now());
			this.deps.emit('catalog:reports', { networkID: due.networkID });
		} catch (error) {
			if (this.stopped) return;
			markAttemptFailed(db, due.reportID, due.recipient, this.now() + this.backoff(due.attempts + 1), error instanceof Error ? error.message : String(error));
		}
	}

	/** Wait before attempt number `attempt + 1`: doubling from the base up to the cap, with some jitter. */
	private backoff(attempt: number): number {
		const base = Math.min(CATALOG_REPORT_LIMITS.retryMaxMs, CATALOG_REPORT_LIMITS.retryBaseMs * 2 ** Math.min(attempt - 1, 20));
		return Math.round(base * (0.75 + 0.5 * (this.deps.random ?? Math.random)()));
	}

	// -- receiving --

	/** Answer an inbound report stream within the overall and per-peer stream budgets. */
	async serve(stream: Stream, remotePeer: string, signal: AbortSignal): Promise<void> {
		if (this.stopped || this.inboundRuns.size >= CATALOG_REPORT_LIMITS.maxInboundStreams || this.inboundPeers.has(remotePeer) || !this.isMemberOfAny(remotePeer)) {
			try {
				stream.abort(new Error('report busy'));
			} catch {}
			return;
		}
		this.inboundPeers.add(remotePeer);
		const run = serveReportFrame(stream, raw => this.receive(remotePeer, raw), AbortSignal.any([signal, this.abort.signal, AbortSignal.timeout(CATALOG_REPORT_LIMITS.inboundStreamMs)])).finally(() => {
			this.inboundPeers.delete(remotePeer);
			this.inboundRuns.delete(run);
		});
		this.inboundRuns.add(run);
		await run;
	}

	/** Whether `peer` is a topic peer or recent member of a followed network; strangers get no stream slot. */
	private isMemberOfAny(peer: string): boolean {
		const network = this.deps.getNetwork();
		return this.deps.networkIDs().some(id => network.getTopicPeers(id).includes(peer) || network.getRecentTopicMembers(id).includes(peer));
	}

	/**
	 * Take one report from `sender`, the peer the stream came from. Cheapest checks first: the
	 * sender's rate, the closed schema, whether the report is for this node and a followed catalog,
	 * whether the sender is its own reporter and a member; only then the signature and decryption.
	 * A report already in the inbox is acknowledged again, so a lost acknowledgement costs nothing.
	 */
	async receive(sender: string, raw: unknown): Promise<ReportAnswer> {
		if (this.stopped || !this.take(sender)) return { error: 'busy' };
		let envelope;
		try {
			envelope = parseReportEnvelope(raw);
		} catch {
			return { error: 'invalid' };
		}
		const network = this.deps.getNetwork();
		const self = network.getNodeInfo()?.peerID;
		if (!self || envelope.to !== self) return { error: 'not-recipient' };
		const key = this.deps.keyOf(envelope.catalog);
		if (!key || key.genesis !== envelope.genesis) return { error: 'unknown-catalog' };
		if (envelope.reporter !== sender || sender === self) return { error: 'invalid' };
		if (!network.getTopicPeers(key.networkID).includes(sender) && !network.getRecentTopicMembers(key.networkID).includes(sender)) return { error: 'not-member' };
		const id = reportID(envelope);
		if (hasInboxReport(this.deps.db, id)) return { ack: id };
		try {
			if (!(await verifyReportSignature(envelope))) return { error: 'invalid' };
		} catch {
			return { error: 'invalid' };
		}
		const authorized = (): boolean => listCatalogRoles(this.deps.db, key).some(row => row.subject === self && row.role in CATALOG_ROLE_RANK && catalogRoleMay(row.role as CatalogRole, 'reports:receive'));
		if (!authorized()) return { error: 'not-authorized' };
		let content;
		try {
			content = await openReport(envelope, network);
		} catch {
			return { error: 'invalid' };
		}
		// The network may have been left while the signature was checked and the content decrypted.
		if (this.stopped || this.deps.keyOf(envelope.catalog)?.genesis !== key.genesis) return { error: 'unknown-catalog' };
		if (!authorized()) return { error: 'not-authorized' };
		if (insertInboxReport(this.deps.db, key, { id, reporter: sender, lishID: content.lishID, itemName: content.name, manifestHash: content.manifestHash, reason: content.reason, reportedAt: envelope.created }, this.now(), { total: CATALOG_REPORT_LIMITS.inboxCap, perReporter: CATALOG_REPORT_LIMITS.inboxCapPerReporter })) this.deps.emit('catalog:reports', { networkID: key.networkID });
		return { ack: id };
	}

	private take(sender: string): boolean {
		const now = this.now();
		let window = this.senderWindows.get(sender);
		if (!window || now - window.start >= 3_600_000) {
			// Forget only expired windows, so a flood of new identities cannot reset everyone's count.
			if (this.senderWindows.size > 10_000) for (const [peer, old] of this.senderWindows) if (now - old.start >= 3_600_000) this.senderWindows.delete(peer);
			window = { start: now, count: 0 };
			this.senderWindows.set(sender, window);
		}
		if (window.count >= CATALOG_REPORT_LIMITS.inboundPerSenderPerHour) return false;
		window.count++;
		return true;
	}
}
