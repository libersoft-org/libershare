import { type Database } from 'bun:sqlite';
import type { CatalogReportDeliveryState, ICatalogReportDelivery, ICatalogReportInboxItem, ICatalogReportOutboxItem } from '@shared';
import type { CatalogKey } from './catalog.ts';

/**
 * Storage of catalog reports, next to the catalog tables and deleted together with them. Reports
 * never enter the catalog log: the outbox keeps what this node sent (with one delivery row per
 * recipient), the inbox what it received and decrypted.
 */

/** Names of the report tables; each carries `network_id`. */
export const CATALOG_REPORT_TABLES: readonly string[] = ['catalog_report_outbox', 'catalog_report_delivery', 'catalog_report_inbox'];

/** Create the report tables. Called from {@link initCatalogTables}. */
export function initCatalogReportTables(db: Database): void {
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_report_outbox (
			id           TEXT PRIMARY KEY,
			network_id   TEXT NOT NULL,
			genesis      TEXT NOT NULL,
			lish_id      TEXT NOT NULL,
			reason       TEXT NOT NULL,
			created_at   INTEGER NOT NULL,
			core         BLOB NOT NULL,
			content_key  BLOB NOT NULL
		)
	`);
	db.run('CREATE INDEX IF NOT EXISTS idx_catalog_report_outbox_network ON catalog_report_outbox(network_id, created_at)');
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_report_delivery (
			report_id        TEXT NOT NULL,
			recipient        TEXT NOT NULL,
			network_id       TEXT NOT NULL,
			state            TEXT NOT NULL,
			attempts         INTEGER NOT NULL DEFAULT 0,
			next_attempt_at  INTEGER NOT NULL DEFAULT 0,
			delivered_at     INTEGER,
			last_error       TEXT,
			PRIMARY KEY (report_id, recipient)
		) WITHOUT ROWID
	`);
	db.run('CREATE INDEX IF NOT EXISTS idx_catalog_report_delivery_due ON catalog_report_delivery(state, next_attempt_at)');
	db.run(`
		CREATE TABLE IF NOT EXISTS catalog_report_inbox (
			id             TEXT PRIMARY KEY,
			network_id     TEXT NOT NULL,
			genesis        TEXT NOT NULL,
			reporter       TEXT NOT NULL,
			lish_id        TEXT NOT NULL,
			item_name      TEXT NOT NULL,
			manifest_hash  TEXT NOT NULL,
			reason         TEXT NOT NULL,
			reported_at    TEXT NOT NULL,
			received_at    INTEGER NOT NULL
		)
	`);
	db.run('CREATE INDEX IF NOT EXISTS idx_catalog_report_inbox_network ON catalog_report_inbox(network_id, received_at)');
}

/** A sent report as stored: the signed core and the key of its encrypted content. */
export interface StoredOutboxReport {
	readonly id: string;
	readonly networkID: string;
	readonly genesis: string;
	readonly lishID: string;
	readonly reason: string;
	readonly createdAt: number;
	readonly core: Uint8Array;
	readonly contentKey: Uint8Array;
}

/** Store a sent report with a pending delivery per recipient, atomically. */
export function insertOutboxReport(db: Database, report: StoredOutboxReport, recipients: readonly string[], now: number): void {
	db.transaction(() => {
		db.run('INSERT INTO catalog_report_outbox (id, network_id, genesis, lish_id, reason, created_at, core, content_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [report.id, report.networkID, report.genesis, report.lishID, report.reason, report.createdAt, report.core, report.contentKey]);
		for (const recipient of recipients) addPendingDelivery(db, report.id, report.networkID, recipient, now);
	})();
}

/** Add a pending delivery; a recipient who was dropped and holds the right again becomes pending again. Delivered and expired rows stay. */
export function addPendingDelivery(db: Database, reportID: string, networkID: string, recipient: string, now: number): void {
	db.run("INSERT INTO catalog_report_delivery (report_id, recipient, network_id, state, next_attempt_at) VALUES (?, ?, ?, 'pending', ?) ON CONFLICT (report_id, recipient) DO UPDATE SET state = 'pending', next_attempt_at = excluded.next_attempt_at WHERE state = 'dropped'", [reportID, recipient, networkID, now]);
}

/** Forget sent reports older than `before` that wait for nobody. */
export function pruneOutbox(db: Database, before: number): void {
	const stale = "SELECT o.id FROM catalog_report_outbox o WHERE o.created_at < ? AND NOT EXISTS (SELECT 1 FROM catalog_report_delivery d WHERE d.report_id = o.id AND d.state = 'pending')";
	db.run(`DELETE FROM catalog_report_delivery WHERE report_id IN (${stale})`, [before]);
	db.run('DELETE FROM catalog_report_outbox WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM catalog_report_delivery d WHERE d.report_id = id)', [before]);
}

/** Reports of a network that still wait for at least one recipient. */
export function reportsWithPendingDeliveries(db: Database): Array<{ id: string; networkID: string }> {
	return db
		.query<{ id: string; network_id: string }, []>("SELECT DISTINCT o.id, o.network_id FROM catalog_report_outbox o JOIN catalog_report_delivery d ON d.report_id = o.id WHERE d.state = 'pending'")
		.all()
		.map(row => ({ id: row.id, networkID: row.network_id }));
}

/** Number of reports of a network with a pending delivery. */
export function countPendingReports(db: Database, networkID: string): number {
	return db.query<{ c: number }, [string]>("SELECT COUNT(DISTINCT report_id) AS c FROM catalog_report_delivery WHERE network_id = ? AND state = 'pending'").get(networkID)!.c;
}

/** One stored sent report, or null. */
export function getOutboxReport(db: Database, id: string): StoredOutboxReport | null {
	const row = db.query<{ id: string; network_id: string; genesis: string; lish_id: string; reason: string; created_at: number; core: Uint8Array; content_key: Uint8Array }, [string]>('SELECT id, network_id, genesis, lish_id, reason, created_at, core, content_key FROM catalog_report_outbox WHERE id = ?').get(id);
	return row ? { id: row.id, networkID: row.network_id, genesis: row.genesis, lishID: row.lish_id, reason: row.reason, createdAt: row.created_at, core: row.core, contentKey: row.content_key } : null;
}

interface DeliveryRow {
	report_id: string;
	recipient: string;
	state: CatalogReportDeliveryState;
	attempts: number;
	next_attempt_at: number;
	delivered_at: number | null;
	last_error: string | null;
}

function toDelivery(row: DeliveryRow): ICatalogReportDelivery {
	const delivery: ICatalogReportDelivery = { recipient: row.recipient, state: row.state, attempts: row.attempts };
	if (row.delivered_at !== null) delivery.deliveredAt = row.delivered_at;
	if (row.state === 'pending') delivery.nextAttemptAt = row.next_attempt_at;
	if (row.last_error !== null) delivery.lastError = row.last_error;
	return delivery;
}

/** Deliveries of one report, in a stable order. */
export function listDeliveries(db: Database, reportID: string): ICatalogReportDelivery[] {
	return db.query<DeliveryRow, [string]>('SELECT report_id, recipient, state, attempts, next_attempt_at, delivered_at, last_error FROM catalog_report_delivery WHERE report_id = ? ORDER BY recipient').all(reportID).map(toDelivery);
}

/** The newest sent reports of a catalog with their deliveries. */
export function listOutbox(db: Database, key: CatalogKey, limit: number): ICatalogReportOutboxItem[] {
	return db
		.query<{ id: string; lish_id: string; reason: string; created_at: number; name: string | null }, [string, string, number]>('SELECT o.id, o.lish_id, o.reason, o.created_at, e.name FROM catalog_report_outbox o LEFT JOIN catalog_entries e ON e.network_id = o.network_id AND e.genesis = o.genesis AND e.lish_id = o.lish_id WHERE o.network_id = ? AND o.genesis = ? ORDER BY o.created_at DESC, o.id LIMIT ?')
		.all(key.networkID, key.genesis, limit)
		.map(row => ({ id: row.id, networkID: key.networkID, lishID: row.lish_id, ...(row.name ? { itemName: row.name } : {}), reason: row.reason, createdAt: row.created_at, deliveries: listDeliveries(db, row.id) }));
}

/** One sent report with its deliveries, or null. */
export function getOutboxItem(db: Database, id: string): ICatalogReportOutboxItem | null {
	const row = getOutboxReport(db, id);
	if (!row) return null;
	const name = db.query<{ name: string | null }, [string, string, string]>('SELECT name FROM catalog_entries WHERE network_id = ? AND genesis = ? AND lish_id = ?').get(row.networkID, row.genesis, row.lishID)?.name;
	return { id: row.id, networkID: row.networkID, lishID: row.lishID, ...(name ? { itemName: name } : {}), reason: row.reason, createdAt: row.createdAt, deliveries: listDeliveries(db, id) };
}

/** Recipients of a report that are still pending. */
export function pendingRecipients(db: Database, reportID: string): string[] {
	return db
		.query<{ recipient: string }, [string]>("SELECT recipient FROM catalog_report_delivery WHERE report_id = ? AND state = 'pending'")
		.all(reportID)
		.map(row => row.recipient);
}

/** A delivery that is due for an attempt. */
export interface DueDelivery {
	readonly reportID: string;
	readonly recipient: string;
	readonly networkID: string;
	readonly attempts: number;
}

/** Pending deliveries whose next attempt time has come, oldest first, at most one per recipient so a peer never gets two attempts at once. */
export function dueDeliveries(db: Database, now: number, limit: number): DueDelivery[] {
	const seen = new Set<string>();
	return db
		.query<{ report_id: string; recipient: string; network_id: string; attempts: number }, [number, number]>("SELECT report_id, recipient, network_id, attempts FROM catalog_report_delivery WHERE state = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?")
		.all(now, limit * 8)
		.filter(row => !seen.has(row.recipient) && seen.add(row.recipient))
		.slice(0, limit)
		.map(row => ({ reportID: row.report_id, recipient: row.recipient, networkID: row.network_id, attempts: row.attempts }));
}

/** Wait for the next pass without spending delivery attempts while the library is unavailable. */
export function deferNetworkDeliveries(db: Database, networkID: string, until: number): void {
	db.run("UPDATE catalog_report_delivery SET next_attempt_at = ? WHERE network_id = ? AND state = 'pending' AND next_attempt_at < ?", [until, networkID, until]);
}

/** Record that a recipient acknowledged the report. */
export function markDelivered(db: Database, reportID: string, recipient: string, now: number): void {
	db.run("UPDATE catalog_report_delivery SET state = 'delivered', attempts = attempts + 1, delivered_at = ?, last_error = NULL WHERE report_id = ? AND recipient = ? AND state = 'pending'", [now, reportID, recipient]);
}

/** Record a failed attempt and when the next one is due. */
export function markAttemptFailed(db: Database, reportID: string, recipient: string, nextAttemptAt: number, error: string): void {
	db.run("UPDATE catalog_report_delivery SET attempts = attempts + 1, next_attempt_at = ?, last_error = ? WHERE report_id = ? AND recipient = ? AND state = 'pending'", [nextAttemptAt, error.slice(0, 200), reportID, recipient]);
}

/** End a pending delivery without an acknowledgement (`dropped` or `expired`). */
export function endDelivery(db: Database, reportID: string, recipient: string, state: 'dropped' | 'expired'): void {
	db.run("UPDATE catalog_report_delivery SET state = ? WHERE report_id = ? AND recipient = ? AND state = 'pending'", [state, reportID, recipient]);
}

/** A received, decrypted report. */
export interface InboxReportRow {
	readonly id: string;
	readonly reporter: string;
	readonly lishID: string;
	readonly itemName: string;
	readonly manifestHash: string;
	readonly reason: string;
	readonly reportedAt: string;
}

/** Whether the inbox already holds a report with this ID in any catalog. */
export function hasInboxReport(db: Database, id: string): boolean {
	return db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM catalog_report_inbox WHERE id = ?').get(id)!.c > 0;
}

/** Reports in the inbox of a catalog, in total and from one reporter. */
export function countInbox(db: Database, key: CatalogKey, reporter?: string): number {
	return reporter === undefined ? db.query<{ c: number }, [string, string]>('SELECT COUNT(*) AS c FROM catalog_report_inbox WHERE network_id = ? AND genesis = ?').get(key.networkID, key.genesis)!.c : db.query<{ c: number }, [string, string, string]>('SELECT COUNT(*) AS c FROM catalog_report_inbox WHERE network_id = ? AND genesis = ? AND reporter = ?').get(key.networkID, key.genesis, reporter)!.c;
}

/** How many reports an inbox keeps, in total and per reporter. */
export interface InboxCaps {
	readonly total: number;
	readonly perReporter: number;
}

/**
 * Store a received report. A reporter has at most one report per item: a newer one replaces the
 * older, an older one than the stored is ignored. When a reporter's cap is reached its oldest
 * report goes; when the inbox is full the oldest report of whoever holds the most goes, so a flood
 * of reporters pushes out its own reports before anyone else's and never shuts the inbox. False
 * when nothing was stored.
 */
export function insertInboxReport(db: Database, key: CatalogKey, report: InboxReportRow, receivedAt: number, caps: InboxCaps): boolean {
	return db.transaction(() => {
		if (hasInboxReport(db, report.id)) return false;
		const same = db.query<{ id: string; reported_at: string }, [string, string, string, string]>('SELECT id, reported_at FROM catalog_report_inbox WHERE network_id = ? AND genesis = ? AND reporter = ? AND lish_id = ?').get(key.networkID, key.genesis, report.reporter, report.lishID);
		if (same && same.reported_at >= report.reportedAt) return false;
		if (same) db.run('DELETE FROM catalog_report_inbox WHERE id = ?', [same.id]);
		const oldestOf = (reporter: string): void => void db.run('DELETE FROM catalog_report_inbox WHERE id IN (SELECT id FROM catalog_report_inbox WHERE network_id = ? AND genesis = ? AND reporter = ? ORDER BY received_at, id LIMIT 1)', [key.networkID, key.genesis, reporter]);
		while (countInbox(db, key, report.reporter) >= caps.perReporter) oldestOf(report.reporter);
		while (countInbox(db, key, undefined) >= caps.total) {
			const busiest = db.query<{ reporter: string }, [string, string]>('SELECT reporter FROM catalog_report_inbox WHERE network_id = ? AND genesis = ? GROUP BY reporter ORDER BY COUNT(*) DESC, MIN(received_at), reporter LIMIT 1').get(key.networkID, key.genesis);
			if (!busiest) break;
			oldestOf(busiest.reporter);
		}
		db.run('INSERT INTO catalog_report_inbox (id, network_id, genesis, reporter, lish_id, item_name, manifest_hash, reason, reported_at, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [report.id, key.networkID, key.genesis, report.reporter, report.lishID, report.itemName, report.manifestHash, report.reason, report.reportedAt, receivedAt]);
		return true;
	})();
}

/** Forget received reports older than `before`. Returns how many went. */
export function pruneInbox(db: Database, before: number): number {
	return db.run('DELETE FROM catalog_report_inbox WHERE received_at < ?', [before]).changes;
}

/** The newest received reports of a catalog. */
export function listInbox(db: Database, key: CatalogKey, limit: number): ICatalogReportInboxItem[] {
	return db
		.query<{ id: string; reporter: string; lish_id: string; item_name: string; manifest_hash: string; reason: string; reported_at: string; received_at: number; local_name: string | null }, [string, string, number]>('SELECT i.id, i.reporter, i.lish_id, i.item_name, i.manifest_hash, i.reason, i.reported_at, i.received_at, e.name AS local_name FROM catalog_report_inbox i LEFT JOIN catalog_entries e ON e.network_id = i.network_id AND e.genesis = i.genesis AND e.lish_id = i.lish_id WHERE i.network_id = ? AND i.genesis = ? ORDER BY i.received_at DESC, i.id LIMIT ?')
		.all(key.networkID, key.genesis, limit)
		.map(row => ({ id: row.id, networkID: key.networkID, reporter: row.reporter, lishID: row.lish_id, itemName: row.item_name, ...(row.local_name ? { localName: row.local_name } : {}), manifestHash: row.manifest_hash, reason: row.reason, reportedAt: row.reported_at, receivedAt: row.received_at }));
}
