import { type Database } from 'bun:sqlite';
import { initPeerCleanupTable } from './peer-cleanup.ts';
import { deleteCatalogsOfNetwork, initCatalogTables } from './catalog.ts';
import { type LISHNetworkConfig, type LISHNetworkDefinition } from '@shared';
import { canonicalMultiaddr } from '../protocol/multiaddr-utils.ts';

/**
 * Normalise a bootstrap list: drop non-strings and blanks, trim, and keep one entry per
 * canonical address.
 *
 * Trimming matters because the list usually came from a text field — a value with stray
 * whitespace passed the old blank check and then failed to parse at dial time.
 * Deduplicating matters because two spellings of one address (DNS case, trailing dot,
 * expanded vs compressed IPv6) would otherwise each get their own forced probe and their
 * own status row for the same endpoint.
 *
 * It lives HERE, at the write boundary, and is applied by every writer below. As a helper
 * the callers were free to skip, only the two edit paths used it, so import, add and
 * wholesale replace could all store values that the rest of the system then had to cope
 * with.
 */
export function cleanBootstrapList(peers: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of peers) {
		if (typeof raw !== 'string') continue;
		const trimmed = raw.trim();
		if (trimmed.length === 0) continue;
		const key = canonicalMultiaddr(trimmed);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(trimmed);
	}
	return out;
}

export function initLISHnetsTables(db: Database): void {
	// The cleanup queue of left lishnets lives with the catalog it is written together with.
	initPeerCleanupTable(db);
	// A network's library is deleted in the same transaction as the network, so its tables exist with it.
	initCatalogTables(db);
	db.run(`
		CREATE TABLE IF NOT EXISTS lishnets (
			id              INTEGER PRIMARY KEY AUTOINCREMENT,
			lishnet_id      TEXT NOT NULL UNIQUE,
			name            TEXT NOT NULL,
			description     TEXT,
			enabled         BOOL NOT NULL DEFAULT FALSE,
			created         TIMESTAMP,
			added           TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
			owner           TEXT NOT NULL DEFAULT '',
			salt            TEXT NOT NULL DEFAULT '',
			position        INTEGER NOT NULL DEFAULT 0
		)
	`);
	const addedPosition = addMissingColumns(db, 'lishnets', { owner: "TEXT NOT NULL DEFAULT ''", salt: "TEXT NOT NULL DEFAULT ''", position: 'INTEGER NOT NULL DEFAULT 0' }).includes('position');
	// Rows from before explicit positions keep the order they were listed in.
	if (addedPosition) db.run('UPDATE lishnets SET position = id');

	db.run(`
		CREATE TABLE IF NOT EXISTS lishnets_peers (
			id              INTEGER PRIMARY KEY AUTOINCREMENT,
			id_lishnets     INTEGER NOT NULL REFERENCES lishnets(id) ON DELETE CASCADE,
			address         TEXT NOT NULL
		)
	`);

	db.run('CREATE INDEX IF NOT EXISTS idx_lishnets_peers_id_lishnets ON lishnets_peers(id_lishnets)');
}

// -- Internal helpers --

/**
 * Bring a table created by an older build up to the current columns. A row from before the owner
 * and salt existed gets empty values, which no definition check accepts, so such a network is
 * kept for the user to delete but never joined.
 */
function addMissingColumns(db: Database, table: string, columns: Record<string, string>): string[] {
	const existing = new Set(
		db
			.query<{ name: string }, []>(`PRAGMA table_info(${table})`)
			.all()
			.map(c => c.name)
	);
	const added: string[] = [];
	for (const [name, type] of Object.entries(columns)) {
		if (existing.has(name)) continue;
		db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
		added.push(name);
	}
	return added;
}

function getInternalID(db: Database, networkID: string): number | null {
	const row = db.query<{ id: number }, [string]>('SELECT id FROM lishnets WHERE lishnet_id = ?').get(networkID);
	return row?.id ?? null;
}

/** The one place a bootstrap list is written — so the one place it is normalised. */
function writeBootstrapPeers(db: Database, internalID: number, peers: string[]): void {
	for (const peer of cleanBootstrapList(peers)) db.run('INSERT INTO lishnets_peers (id_lishnets, address) VALUES (?, ?)', [internalID, peer]);
}

function getBootstrapPeers(db: Database, internalID: number): string[] {
	return cleanBootstrapList(
		db
			.query<{ address: string }, [number]>('SELECT address FROM lishnets_peers WHERE id_lishnets = ? ORDER BY id')
			.all(internalID)
			.map(r => r.address)
	);
}

interface LISHnetRow {
	id: number;
	lishnet_id: string;
	name: string;
	description: string | null;
	enabled: number;
	created: string | null;
	owner: string;
	salt: string;
}

const ROW_COLUMNS = 'id, lishnet_id, name, description, enabled, created, owner, salt';

function buildConfig(db: Database, row: LISHnetRow): LISHNetworkConfig {
	return {
		networkID: row.lishnet_id,
		owner: row.owner,
		salt: row.salt,
		name: row.name,
		description: row.description ?? '',
		bootstrapPeers: getBootstrapPeers(db, row.id),
		created: row.created ?? '',
		enabled: row.enabled === 1,
	};
}

// -- Public API --

export function lishnetExists(db: Database, networkID: string): boolean {
	const row = db.query<{ c: number }, [string]>('SELECT COUNT(*) as c FROM lishnets WHERE lishnet_id = ?').get(networkID);
	return (row?.c ?? 0) > 0;
}

export function getLISHnet(db: Database, networkID: string): LISHNetworkConfig | undefined {
	const row = db.query<LISHnetRow, [string]>(`SELECT ${ROW_COLUMNS} FROM lishnets WHERE lishnet_id = ?`).get(networkID);
	if (!row) return undefined;
	return buildConfig(db, row);
}

export function listLISHnets(db: Database): LISHNetworkConfig[] {
	const rows = db.query<LISHnetRow, []>(`SELECT ${ROW_COLUMNS} FROM lishnets ORDER BY position, id`).all();
	return rows.map(r => buildConfig(db, r));
}

export function listEnabledLISHnets(db: Database): LISHNetworkConfig[] {
	const rows = db.query<LISHnetRow, []>(`SELECT ${ROW_COLUMNS} FROM lishnets WHERE enabled = TRUE ORDER BY position, id`).all();
	return rows.map(r => buildConfig(db, r));
}

function insertLISHnet(db: Database, network: LISHNetworkConfig): void {
	const result = db.run(
		`INSERT INTO lishnets (lishnet_id, name, description, enabled, created, owner, salt, position)
		 VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM lishnets))`,
		[network.networkID, network.name, network.description || null, network.enabled ? 1 : 0, network.created || null, network.owner, network.salt]
	);
	writeBootstrapPeers(db, Number(result.lastInsertRowid), network.bootstrapPeers);
}

/** Insert a network the caller has verified. The ID always comes from its definition, never invented here. */
export function addLISHnet(db: Database, network: LISHNetworkConfig): boolean {
	if (!network.networkID || lishnetExists(db, network.networkID)) return false;
	db.transaction(() => insertLISHnet(db, network))();
	return true;
}

/**
 * Rewrite a stored network from `network`. `owner` and `salt` are not written: they are part of
 * the network ID and fixed from the insert on, whatever the caller passes.
 */
export function updateLISHnet(db: Database, network: LISHNetworkConfig): boolean {
	const internalID = getInternalID(db, network.networkID);
	if (internalID === null) return false;

	const tx = db.transaction(() => {
		db.run(
			`UPDATE lishnets SET name = ?, description = ?, enabled = ?, created = ?
			 WHERE id = ?`,
			[network.name, network.description || null, network.enabled ? 1 : 0, network.created || null, internalID]
		);

		// Replace peers
		db.run('DELETE FROM lishnets_peers WHERE id_lishnets = ?', [internalID]);
		writeBootstrapPeers(db, internalID, network.bootstrapPeers);
	});
	tx();
	return true;
}

/** Delete a network and its whole library in one transaction; downloads and downloaded LISHs stay. */
export function deleteLISHnet(db: Database, networkID: string): boolean {
	return db.transaction(() => {
		deleteCatalogsOfNetwork(db, networkID);
		return db.run('DELETE FROM lishnets WHERE lishnet_id = ?', [networkID]).changes > 0;
	})();
}

export function setLISHnetEnabled(db: Database, networkID: string, enabled: boolean): boolean {
	const result = db.run('UPDATE lishnets SET enabled = ? WHERE lishnet_id = ?', [enabled ? 1 : 0, networkID]);
	return result.changes > 0;
}

export function addLISHnetIfNotExists(db: Database, network: LISHNetworkDefinition): boolean {
	if (lishnetExists(db, network.networkID)) return false;
	return addLISHnet(db, { ...network, enabled: false });
}

export function importLISHnets(db: Database, networks: LISHNetworkDefinition[]): number {
	let imported = 0;
	for (const network of networks) if (addLISHnetIfNotExists(db, network)) imported++;
	return imported;
}

/** Upsert a verified lishnet from an import (file or JSON). */
export function upsertLISHnet(db: Database, config: LISHNetworkConfig): void {
	if (lishnetExists(db, config.networkID)) updateLISHnet(db, config);
	else addLISHnet(db, config);
}

/**
 * Make the stored list exactly `networks`, in that order (reordering, bulk edit). Rows that stay
 * are updated in place, so their internal IDs and everything keyed to their network survive a
 * reorder; only a network missing from the list is deleted, and its library with it.
 */
export function replaceLISHnets(db: Database, networks: LISHNetworkConfig[]): void {
	const tx = db.transaction(() => {
		const kept = new Set(networks.map(n => n.networkID));
		for (const { lishnet_id } of db.query<{ lishnet_id: string }, []>('SELECT lishnet_id FROM lishnets').all()) if (!kept.has(lishnet_id)) deleteLISHnet(db, lishnet_id);
		networks.forEach((network, index) => {
			if (!updateLISHnet(db, network)) insertLISHnet(db, network);
			db.run('UPDATE lishnets SET position = ? WHERE lishnet_id = ?', [index + 1, network.networkID]);
		});
	});
	tx();
}
