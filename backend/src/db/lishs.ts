import { type Database } from 'bun:sqlite';
import { CodedError, ErrorCodes, isMetadataOnly, isVerifiedLISH, type IStoredLISH, type LISHChecks, type LISHid } from '@shared';
import { getInternalID } from './lishs-schema.ts';
import { getLISH } from './lishs-queries.ts';
import { catalogManifestHash } from '../catalog/catalog-event.ts';

// Schema/DDL + migrations (and the shared getInternalID resolver) live in
// lishs-schema.ts; re-exported via the barrel below.
export * from './lishs-schema.ts';

// Chunk operations live in lishs-chunks.ts; re-exported via this barrel.
export * from './lishs-chunks.ts';

// Verification operations live in lishs-verification.ts; re-exported via this barrel.
export * from './lishs-verification.ts';

// Read queries and row mappers live in lishs-queries.ts; re-exported via this barrel.
export * from './lishs-queries.ts';

// -- Public API --

/** Scope of LISHs stored outside any network library: created here, imported, or fetched from a peer. */
export const LOCAL_LISH_SCOPE = '';

/**
 * Record the manifest of every stored LISH from before the hash was kept with it, so it decides
 * conflicts like any other and deleting it later still leaves its ID bound here. One pass at
 * start; a LISH already recorded costs nothing.
 */
export function backfillLishIDHistory(db: Database): number {
	const missing = db.query<{ lish_id: string }, []>('SELECT lish_id FROM lishs WHERE manifest_hash IS NULL').all();
	for (const { lish_id } of missing) {
		const lish = getLISH(db, lish_id as LISHid);
		// A placeholder names an ID without content, so there is nothing to bind it to.
		if (!lish || isMetadataOnly(lish)) continue;
		let hash: string;
		try {
			hash = catalogManifestHash(lish);
		} catch (error) {
			// A manifest stored before its shape was checked may not hash (a timestamp SQLite turned
			// into a fraction): it stays unrecorded and only its own ID is affected, not the start.
			console.warn(`[DB] cannot record the manifest of ${lish_id}: ${error instanceof Error ? error.message : String(error)}`);
			continue;
		}
		// Both or neither: a crash between them would leave a stored hash this pass no longer picks up.
		db.transaction(() => {
			db.run('UPDATE lishs SET manifest_hash = ? WHERE lish_id = ?', [hash, lish_id]);
			db.run('INSERT OR IGNORE INTO lish_id_history (scope, lish_id, manifest_hash, first_seen) VALUES (?, ?, ?, ?)', [LOCAL_LISH_SCOPE, lish_id, hash, Date.now()]);
		})();
	}
	return missing.length;
}

/** Manifest hash `scope` first saw under `lishID`, also after the LISH was deleted. */
export function knownManifestHash(db: Database, lishID: LISHid, scope: string = LOCAL_LISH_SCOPE): string | null {
	return db.query<{ manifest_hash: string }, [string, string]>('SELECT manifest_hash FROM lish_id_history WHERE scope = ? AND lish_id = ?').get(scope, lishID)?.manifest_hash ?? null;
}

/** Manifest hash of the LISH stored under `lishID`, or null when none is stored or only a placeholder waits for its manifest. */
export function storedManifestHash(db: Database, lishID: LISHid): string | null {
	const row = db.query<{ manifest_hash: string | null }, [string]>('SELECT manifest_hash FROM lishs WHERE lish_id = ?').get(lishID);
	if (!row) return null;
	if (row.manifest_hash !== null) return row.manifest_hash;
	const stored = getLISH(db, lishID)!;
	return isMetadataOnly(stored) ? null : catalogManifestHash(stored);
}

/**
 * Refuse a manifest `manifestHash` under `lishID`: with `LISH_ID_STORED_CONFLICT` while this node
 * stores other content under the ID (one LISH per ID, whatever scope stored it), and with
 * `LISH_ID_CONFLICT` when `scope` has seen the ID with another manifest, also after a delete.
 * Other scopes are not consulted: a network's library is never refused by what another one did.
 */
export function assertLishIDFree(db: Database, lishID: LISHid, manifestHash: string, scope: string): void {
	const stored = storedManifestHash(db, lishID);
	if (stored !== null && stored !== manifestHash) throw new CodedError(ErrorCodes.LISH_ID_STORED_CONFLICT, lishID);
	const known = knownManifestHash(db, lishID, scope);
	if (known !== null && known !== manifestHash) throw new CodedError(ErrorCodes.LISH_ID_CONFLICT, lishID);
}

/** {@link assertLishIDFree}, then remember the ID in `scope`. Run inside the storing transaction. */
export function recordLishID(db: Database, lishID: LISHid, manifestHash: string, scope: string): void {
	assertLishIDFree(db, lishID, manifestHash, scope);
	db.run('INSERT OR IGNORE INTO lish_id_history (scope, lish_id, manifest_hash, first_seen) VALUES (?, ?, ?, ?)', [scope, lishID, manifestHash, Date.now()]);
}

export function lishExists(db: Database, lishID: LISHid): boolean {
	const row = db.query<{ c: number }, [string]>('SELECT COUNT(*) as c FROM lishs WHERE lish_id = ?').get(lishID);
	return (row?.c ?? 0) > 0;
}

/** Options of {@link addLISH}. */
export interface AddLISHOptions {
	/** Refuse with `LISH_ALREADY_EXISTS` when the ID is already stored (checked inside the write). */
	readonly requireNew?: boolean;
	/** Whose history the ID is checked against and recorded in; {@link LOCAL_LISH_SCOPE} when omitted. */
	readonly scope?: string;
	/**
	 * What checking the manifest found when the user added it. A manifest that claimed a signature
	 * and failed a check is stored as it came, and these failed checks are what tells it from a
	 * verified one; without them the row keeps what it has.
	 */
	readonly checks?: LISHChecks;
}

/** The two checks of a signed manifest as bits: 1 the signature matches, 2 the ID belongs to the publisher. */
function failedChecksBits(checks: LISHChecks): number | null {
	if (!checks.signed || isVerifiedLISH(checks)) return null;
	return (checks.signatureValid ? 1 : 0) | (checks.idMatchesPublisher ? 2 : 0);
}

/** How a refusal names a publisher: unsigned, verified, or only named by a manifest that failed a check. */
export function describePublisher(publisher: string | null, verified: boolean): string {
	if (publisher === null) return 'unsigned';
	return verified ? publisher : `${publisher} (not verified)`;
}

export function addLISH(db: Database, lish: IStoredLISH, options: AddLISHOptions = {}): void {
	const tx = db.transaction(() => {
		// The final check against concurrent writers: whatever was verified before an await, the row
		// as it is now decides. An item keeps for its whole life the publisher its manifest names
		// (or stays unsigned), and whether that publisher was verified.
		const stored = db.query<{ publisher: string | null; signature_checks: number | null }, [string]>('SELECT publisher, signature_checks FROM lishs WHERE lish_id = ?').get(lish.id);
		if (stored && options.requireNew) throw new CodedError(ErrorCodes.LISH_ALREADY_EXISTS, lish.id);
		const publisher = lish.publisher ?? null;
		// A write that gives no checks comes from a caller that takes only verified or unsigned manifests.
		const verified = publisher !== null && (options.checks === undefined || isVerifiedLISH(options.checks));
		if (stored && (stored.publisher !== publisher || (stored.publisher !== null && stored.signature_checks === null) !== verified)) throw new CodedError(ErrorCodes.LISH_PUBLISHER_MISMATCH, `stored ${describePublisher(stored.publisher, stored.signature_checks === null)}, received ${describePublisher(publisher, verified)}`);
		// Only a signed manifest has a nonce, and only there is its shape checked: whatever an unsigned
		// one carries under that name is not stored.
		const nonce = publisher !== null ? (lish.nonce ?? null) : null;
		// A placeholder (an ID with neither files nor folders) binds nothing: the manifest it waits for
		// is checked against the history when it arrives. It never replaces content stored under the ID.
		const manifestHash = isMetadataOnly(lish) ? null : catalogManifestHash(lish);
		if (manifestHash !== null) recordLishID(db, lish.id as LISHid, manifestHash, options.scope ?? LOCAL_LISH_SCOPE);
		else if (storedManifestHash(db, lish.id as LISHid) !== null) throw new CodedError(ErrorCodes.LISH_ID_STORED_CONFLICT, lish.id);
		// Upsert main record — preserves upload_enabled/download_enabled on conflict
		db.run(
			`INSERT INTO lishs (lish_id, name, description, created, chunk_size, checksum_algo, directory, final_directory, publisher, signature, version, nonce, manifest_hash)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(lish_id) DO UPDATE SET
			   name = excluded.name,
			   description = excluded.description,
			   created = excluded.created,
			   chunk_size = excluded.chunk_size,
			   checksum_algo = excluded.checksum_algo,
			   directory = excluded.directory,
			   final_directory = excluded.final_directory,
			   publisher = excluded.publisher,
			   signature = excluded.signature,
			   version = excluded.version,
			   nonce = excluded.nonce,
			   manifest_hash = excluded.manifest_hash`,
			[lish.id, lish.name ?? null, lish.description ?? null, lish.created ?? null, lish.chunkSize, lish.checksumAlgo, lish.directory ?? null, lish.finalDirectory ?? null, publisher, lish.signature ?? null, lish.version ?? null, nonce, manifestHash]
		);
		if (options.checks) db.run('UPDATE lishs SET signature_checks = ? WHERE lish_id = ?', [failedChecksBits(options.checks), lish.id]);
		// A signed body is replaced whole: a collection it leaves out is empty, never "keep the old
		// rows", or the stored body would no longer match its signature.
		if (lish.signature !== undefined) lish = { ...lish, files: lish.files ?? [], directories: lish.directories ?? [] };
		const internalID = getInternalID(db, lish.id as LISHid)!;

		// Replace child records only when replacement data is provided (prevents wiping download progress)
		if (lish.files) {
			db.run('DELETE FROM lishs_files WHERE id_lishs = ?', [internalID]);
			const haveChunks = new Set(lish.chunks ?? []);
			for (const file of lish.files) {
				const fileResult = db.run(
					`INSERT INTO lishs_files (id_lishs, path, size, permissions, modified, created)
					 VALUES (?, ?, ?, ?, ?, ?)`,
					[internalID, file.path, file.size, file.permissions ?? null, file.modified ?? null, file.created ?? null]
				);
				const fileID = Number(fileResult.lastInsertRowid);
				for (const checksum of file.checksums) db.run('INSERT INTO lishs_chunks (id_lishs_files, checksum, have) VALUES (?, ?, ?)', [fileID, checksum, haveChunks.has(checksum) ? 1 : 0]);
			}
		}

		if (lish.directories) {
			db.run('DELETE FROM lishs_directories WHERE id_lishs = ?', [internalID]);
			for (const dir of lish.directories) {
				db.run(
					`INSERT INTO lishs_directories (id_lishs, path, permissions, modified, created)
					 VALUES (?, ?, ?, ?, ?)`,
					[internalID, dir.path, dir.permissions ?? null, dir.modified ?? null, dir.created ?? null]
				);
			}
		}
	});
	tx();
}

export function deleteLISH(db: Database, lishID: LISHid): boolean {
	const result = db.run('DELETE FROM lishs WHERE lish_id = ?', [lishID]);
	return result.changes > 0;
}

export function updateLISHDirectory(db: Database, lishID: LISHid, directory: string): boolean {
	const result = db.run('UPDATE lishs SET directory = ? WHERE lish_id = ?', [directory, lishID]);
	return result.changes > 0;
}

export function updateLISHFinalDirectory(db: Database, lishID: LISHid, finalDirectory: string | null): boolean {
	const result = db.run('UPDATE lishs SET final_directory = ? WHERE lish_id = ?', [finalDirectory, lishID]);
	return result.changes > 0;
}

// Enabled-flag, transfer-stat, and error-state persistence live in lishs-flags.ts; re-exported via this barrel.
export * from './lishs-flags.ts';
