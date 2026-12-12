import { type Database } from 'bun:sqlite';
import { type LISHid, type MediaProgress } from '@shared';
import { getInternalID } from './lishs-schema.ts';

/**
 * Life of data that was fetched only to be played. `temporary`: removed some time after the last
 * session ends. `kept`: the user chose to keep it; nothing removes it on its own any more.
 * `deleting`: removal has started and can no longer be called off.
 */
export type MediaState = 'temporary' | 'kept' | 'deleting';

export function canDiscardMedia(db: Database, lishID: LISHid): boolean {
	return !!db
		.query<{ id: number }, [string]>(
			`SELECT id FROM lishs WHERE lish_id = ? AND media_state IS NULL AND NOT upload_enabled AND NOT download_enabled
		 AND NOT EXISTS (SELECT 1 FROM lishs_files f JOIN lishs_chunks c ON c.id_lishs_files = f.id
		                 WHERE f.id_lishs = lishs.id AND c.have)`
		)
		.get(lishID);
}

/** The media state of a LISH, or null for ordinary user data. */
export function getMediaState(db: Database, lishID: LISHid): MediaState | null {
	return db.query<{ media_state: MediaState | null }, [string]>('SELECT media_state FROM lishs WHERE lish_id = ?').get(lishID)?.media_state ?? null;
}

/**
 * Move a LISH from one media state to another, only if it still is in `from` (null = ordinary
 * data). Whoever gets `true` decided: of a removal and a request to keep racing each other,
 * exactly one wins.
 */
export function changeMediaState(db: Database, lishID: LISHid, from: MediaState | null, to: MediaState | null): boolean {
	return db.run('UPDATE lishs SET media_state = ? WHERE lish_id = ? AND media_state IS ?', [to, lishID, from]).changes > 0;
}

/** LISHs in a media state, oldest first. */
export function getLishsInMediaState(db: Database, state: MediaState): LISHid[] {
	return db
		.query<{ lish_id: string }, [string]>('SELECT lish_id FROM lishs WHERE media_state = ? ORDER BY id')
		.all(state)
		.map(r => r.lish_id as LISHid);
}

/** Marks one file as prepared (to be on disk) or left out on purpose. */
export function setFilePrepared(db: Database, lishID: LISHid, fileIndex: number, prepared: boolean): void {
	const internalID = getInternalID(db, lishID);
	if (internalID === null) return;
	db.run('UPDATE lishs_files SET prepared = ? WHERE id = (SELECT id FROM lishs_files WHERE id_lishs = ? ORDER BY id LIMIT 1 OFFSET ?)', [prepared ? 1 : 0, internalID, fileIndex]);
}

/** Marks every file of a LISH as prepared or left out. */
export function setAllFilesPrepared(db: Database, lishID: LISHid, prepared: boolean): void {
	const internalID = getInternalID(db, lishID);
	if (internalID !== null) db.run('UPDATE lishs_files SET prepared = ? WHERE id_lishs = ?', [prepared ? 1 : 0, internalID]);
}

/** Manifest indexes of the files left out on purpose; empty for a LISH downloaded as a whole. */
export function getUnpreparedFiles(db: Database, lishID: LISHid): number[] {
	const internalID = getInternalID(db, lishID);
	if (internalID === null) return [];
	const files = db.query<{ prepared: number }, [number]>('SELECT prepared FROM lishs_files WHERE id_lishs = ? ORDER BY id').all(internalID);
	return files.flatMap((file, index) => (file.prepared ? [] : [index]));
}

/** Where playing of the file at `path` stopped and the tracks chosen for it; null when nothing is remembered. */
export function getPlayProgress(db: Database, lishID: LISHid, path: string): MediaProgress | null {
	return db.query<MediaProgress, [string, string]>('SELECT position, audio, subtitles FROM lishs_play_progress WHERE id_lishs = (SELECT id FROM lishs WHERE lish_id = ?) AND path = ?').get(lishID, path);
}

/** Remembers where playing of the file at `path` stopped and its tracks; a LISH that is not stored remembers nothing. */
export function setPlayProgress(db: Database, lishID: LISHid, path: string, progress: MediaProgress): void {
	const internalID = getInternalID(db, lishID);
	if (internalID === null) return;
	db.run('INSERT OR REPLACE INTO lishs_play_progress (id_lishs, path, position, audio, subtitles) VALUES (?, ?, ?, ?, ?)', [internalID, path, progress.position, progress.audio, progress.subtitles]);
}
