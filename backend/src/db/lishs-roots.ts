import type { Database } from 'bun:sqlite';
import { CodedError, ErrorCodes, type IStoredLISH, type LISHid } from '@shared';
import type { DatasetRoot } from '../lish/safe-dataset-files.ts';
import { isAbsolute, resolve } from 'node:path';
import { datasetRootPath } from '../lish/dataset-root.ts';
import { addLISH, type AddLISHOptions } from './lishs.ts';

function validatedRoot(value: unknown): DatasetRoot {
	if (value && typeof value === 'object') {
		const root = value as Record<string, unknown>;
		if (root['kind'] === 'explicit' && typeof root['path'] === 'string' && isAbsolute(root['path']) && !root['path'].includes('\0')) return { kind: 'explicit', path: root['path'] };
		if (root['kind'] === 'derived' && typeof root['base'] === 'string' && isAbsolute(root['base']) && !root['base'].includes('\0') && typeof root['component'] === 'string' && root['component'] !== '' && root['component'] !== '.' && root['component'] !== '..' && !/[\\/\x00-\x1f:]/u.test(root['component'])) {
			return { kind: 'derived', base: root['base'], component: root['component'] };
		}
	}
	throw new CodedError(ErrorCodes.LISH_UNSAFE_PATH, 'Invalid local dataset root');
}

/** Root choices are local state and never come from an imported manifest. */
export function setDatasetRoot(db: Database, lishID: string, root: DatasetRoot | null, final = false): void {
	if (root === null) {
		db.run('DELETE FROM lishs_roots WHERE lish_id = ? AND is_final = ?', [lishID, Number(final)]);
		return;
	}
	const value = JSON.stringify(validatedRoot(root));
	db.run('INSERT INTO lishs_roots (lish_id, is_final, root) VALUES (?, ?, ?) ON CONFLICT(lish_id, is_final) DO UPDATE SET root = excluded.root', [lishID, Number(final), value]);
}

export function getDatasetRoot(db: Database, lishID: string, final = false): DatasetRoot | null {
	const row = db.query<{ root: string }, [string, number]>('SELECT root FROM lishs_roots WHERE lish_id = ? AND is_final = ?').get(lishID, Number(final));
	return row && parsedRoot(row.root);
}

function parsedRoot(stored: string): DatasetRoot {
	try {
		return validatedRoot(JSON.parse(stored));
	} catch {
		throw new CodedError(ErrorCodes.LISH_UNSAFE_PATH, 'Invalid stored dataset root');
	}
}

/** The directory of every item that has one, as a whole path, in one query and without reading any manifest. Left out is an item whose root is none on this system, such as one stored on another: nothing opens its data. */
export function getDatasetDirectories(db: Database): { lishID: LISHid; directory: string }[] {
	return db
		.query<{ lishID: LISHid; directory: string; root: string | null }, []>('SELECT l.lish_id AS lishID, l.directory, r.root FROM lishs l LEFT JOIN lishs_roots r ON r.lish_id = l.lish_id AND r.is_final = 0 WHERE l.directory IS NOT NULL')
		.all()
		.flatMap(({ lishID, directory, root }) => {
			if (root === null) return { lishID, directory: resolve(directory) };
			try {
				return { lishID, directory: datasetRootPath(parsedRoot(root)) };
			} catch {
				return [];
			}
		});
}

export function addDataset(db: Database, lish: IStoredLISH, root: DatasetRoot, finalRoot?: DatasetRoot, options: AddLISHOptions = {}): void {
	db.transaction(() => {
		addLISH(db, lish, options);
		setDatasetRoot(db, lish.id, root);
		setDatasetRoot(db, lish.id, finalRoot ?? null, true);
	})();
}

/** Directory and authority move together, so failed commits can safely discard the copy. */
export function relocateDataset(db: Database, lishID: string, root: DatasetRoot, clearFinal = false): void {
	const checked = validatedRoot(root);
	db.transaction(() => {
		const result = db.run('UPDATE lishs SET directory = ? WHERE lish_id = ?', [datasetRootPath(checked), lishID]);
		if (!result.changes) throw new CodedError(ErrorCodes.LISH_NOT_FOUND, lishID);
		setDatasetRoot(db, lishID, checked);
		if (clearFinal) {
			db.run('UPDATE lishs SET final_directory = NULL WHERE lish_id = ?', [lishID]);
			setDatasetRoot(db, lishID, null, true);
		}
	})();
}
