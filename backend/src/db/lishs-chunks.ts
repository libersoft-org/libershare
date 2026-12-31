import { type Database } from 'bun:sqlite';
import { type LISHid, type ChunkID } from '@shared';
import { getInternalID } from './lishs-schema.ts';

export interface MissingChunk {
	fileIndex: number;
	chunkIndex: number;
	chunkID: ChunkID;
}

/** Whether every place that has this content is downloaded: files can share a chunk, and only some of them may have lost it. */
export function isChunkDownloaded(db: Database, lishID: LISHid, chunkID: ChunkID): boolean {
	const internalID = getInternalID(db, lishID);
	if (internalID === null) return false;
	const row = db
		.query<{ have: number | null }, [number, string]>(
			`SELECT MIN(c.have) AS have FROM lishs_chunks c
		 JOIN lishs_files f ON f.id = c.id_lishs_files
		 WHERE f.id_lishs = ? AND c.checksum = ?`
		)
		.get(internalID, chunkID);
	return row?.have === 1;
}

export function markChunkDownloaded(db: Database, lishID: LISHid, chunkID: ChunkID): void {
	const internalID = getInternalID(db, lishID);
	if (internalID === null) return;
	db.run(
		`UPDATE lishs_chunks SET have = TRUE
		 WHERE checksum = ? AND id_lishs_files IN (SELECT id FROM lishs_files WHERE id_lishs = ?)`,
		[chunkID, internalID]
	);
}

/** Take the chunk of just these slots for downloaded, not of every slot with the same content. */
export function markSlotsDownloaded(db: Database, rowIDs: readonly number[]): void {
	const mark = db.query<void, [number]>('UPDATE lishs_chunks SET have = TRUE WHERE id = ?');
	db.transaction(() => {
		for (const rowID of rowIDs) mark.run(rowID);
	})();
}

export function isComplete(db: Database, lishID: LISHid): boolean {
	const internalID = getInternalID(db, lishID);
	if (internalID === null) return false;
	const row = db
		.query<{ total: number; missing: number }, [number]>(
			`SELECT COUNT(*) as total, SUM(CASE WHEN c.have = FALSE THEN 1 ELSE 0 END) as missing FROM lishs_chunks c
		 JOIN lishs_files f ON f.id = c.id_lishs_files
		 WHERE f.id_lishs = ?`
		)
		.get(internalID);
	// 0 total chunks = not complete (prevents vacuous truth for LISHs with no files in DB)
	if ((row?.total ?? 0) === 0) return false;
	return (row?.missing ?? 1) === 0;
}

export function getHaveChunks(db: Database, lishID: LISHid): Set<ChunkID> | 'all' {
	const internalID = getInternalID(db, lishID);
	if (internalID === null) return new Set();

	const total = db
		.query<{ c: number }, [number]>(
			`SELECT COUNT(*) as c FROM lishs_chunks c
		 JOIN lishs_files f ON f.id = c.id_lishs_files
		 WHERE f.id_lishs = ?`
		)
		.get(internalID);

	const haveCount = db
		.query<{ c: number }, [number]>(
			`SELECT COUNT(*) as c FROM lishs_chunks c
		 JOIN lishs_files f ON f.id = c.id_lishs_files
		 WHERE f.id_lishs = ? AND c.have = TRUE`
		)
		.get(internalID);

	if ((total?.c ?? 0) > 0 && total?.c === haveCount?.c) return 'all';

	const rows = db
		.query<{ checksum: string }, [number]>(
			`SELECT c.checksum FROM lishs_chunks c
		 JOIN lishs_files f ON f.id = c.id_lishs_files
		 WHERE f.id_lishs = ? AND c.have = TRUE`
		)
		.all(internalID);
	return new Set(rows.map(r => r.checksum as ChunkID));
}

export function getMissingChunks(db: Database, lishID: LISHid): MissingChunk[] {
	const internalID = getInternalID(db, lishID);
	if (internalID === null) return [];

	// Get files in insertion order (by id) with their checksums
	const files = db.query<{ id: number; path: string }, [number]>('SELECT id, path FROM lishs_files WHERE id_lishs = ? ORDER BY id').all(internalID);

	const missing: MissingChunk[] = [];
	for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
		const file = files[fileIndex]!;
		const chunks = db.query<{ checksum: string; have: number }, [number]>('SELECT checksum, have FROM lishs_chunks WHERE id_lishs_files = ? ORDER BY id').all(file.id);
		for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
			const chunk = chunks[chunkIndex]!;
			if (!chunk.have) missing.push({ fileIndex, chunkIndex, chunkID: chunk.checksum as ChunkID });
		}
	}
	return missing;
}

/**
 * Every chunk slot (fileIndex, chunkIndex, checksum) for a LISH, in manifest order.
 * Mirrors getMissingChunks ordering so the indexes line up with DataServer.writeChunk.
 * Used so a downloaded chunk can be written to EVERY missing offset that shares its checksum;
 * only the slots written are then marked, see markSlotsDownloaded.
 */
/** A single chunk slot: which file and chunk index it occupies, plus its checksum. */
export interface ChunkSlot {
	fileIndex: number;
	chunkIndex: number;
	checksum: ChunkID;
	rowID: number;
}

/** Whether the chunk of this one slot is still to be downloaded. */
export function isSlotMissing(db: Database, rowID: number): boolean {
	return db.query<{ have: number }, [number]>('SELECT have FROM lishs_chunks WHERE id = ?').get(rowID)?.have === 0;
}

export function getAllChunkSlots(db: Database, lishID: LISHid): ChunkSlot[] {
	const internalID = getInternalID(db, lishID);
	if (internalID === null) return [];
	const files = db.query<{ id: number }, [number]>('SELECT id FROM lishs_files WHERE id_lishs = ? ORDER BY id').all(internalID);
	const slots: ChunkSlot[] = [];
	for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
		const chunks = db.query<{ id: number; checksum: string }, [number]>('SELECT id, checksum FROM lishs_chunks WHERE id_lishs_files = ? ORDER BY id').all(files[fileIndex]!.id);
		for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) slots.push({ fileIndex, chunkIndex, checksum: chunks[chunkIndex]!.checksum as ChunkID, rowID: chunks[chunkIndex]!.id });
	}
	return slots;
}

/** Where a chunk lives on disk: the file path and the chunk's index within that file. */
export interface ChunkLocation {
	filePath: string;
	chunkIndex: number;
	/** DB row id of the owning lishs_files record — lets callers reset that file's chunks. */
	fileInternalID: number;
}

/**
 * Find which file a chunk belongs to and return its index info.
 * Used for reading/writing chunk data from/to disk.
 */
export function findChunkLocation(db: Database, lishID: LISHid, chunkID: ChunkID): ChunkLocation | null {
	const internalID = getInternalID(db, lishID);
	if (internalID === null) return null;

	// Indexed lookups only: the seeder runs this for every chunk it serves, and reading every chunk
	// row of the LISH made each lookup — and so each served chunk — cost O(chunks in the LISH).
	// A chunk's index is its position among its file's rows in insertion (id) order. addLISH inserts
	// a file's rows in one go inside one transaction and rows are never deleted one by one, so the
	// ids of a file are consecutive and the index is the distance from the file's first id — one
	// index probe, where counting the rows before it grew with the chunk's position in the file.
	const row = db
		.query<{ path: string; fileID: number; chunkRowID: number }, [number, string]>(
			`SELECT f.path AS path, f.id AS fileID, c.id AS chunkRowID FROM lishs_chunks c
			 JOIN lishs_files f ON f.id = c.id_lishs_files
			 WHERE f.id_lishs = ? AND c.checksum = ? AND c.have
			 ORDER BY f.id, c.id LIMIT 1`
		)
		.get(internalID, chunkID);
	if (!row) return null;
	const first = db.query<{ id: number }, [number]>('SELECT MIN(id) AS id FROM lishs_chunks WHERE id_lishs_files = ?').get(row.fileID);
	return { filePath: row.path, chunkIndex: row.chunkRowID - (first?.id ?? row.chunkRowID), fileInternalID: row.fileID };
}
