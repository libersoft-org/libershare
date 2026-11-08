import { type Database } from 'bun:sqlite';
import { type ICatalogEvent } from '@shared';
import { decode } from '../protocol/codec.ts';
import { catalogEventsInOrder, writeCatalogDerived, type CatalogEntryRow, type CatalogKey } from '../db/catalog.ts';
import { replayCatalog, type ReplayResult } from './catalog-replay.ts';
import { CATALOG_POLICY, type CatalogPolicy } from './catalog-rules.ts';

/** Which parts of the derived state a replay changed. */
export interface CatalogChange {
	readonly entries: boolean;
	readonly roles: boolean;
}

/** Replay every stored event of a catalog. */
export function replayStoredCatalog(db: Database, key: CatalogKey, owner: string, policy: CatalogPolicy = CATALOG_POLICY): ReplayResult {
	const inputs = catalogEventsInOrder(db, key).map(row => ({ hash: row.hash, seq: row.seq, event: decode<{ event: ICatalogEvent }>(row.blob).event }));
	return replayCatalog(inputs, owner, policy);
}

/**
 * Rebuild the derived tables of a catalog from its whole log, in one transaction with the caller's
 * write. The state only ever comes from the replay: no API call or sync step edits it directly.
 */
export function rebuildCatalogState(db: Database, key: CatalogKey, owner: string, policy: CatalogPolicy = CATALOG_POLICY): CatalogChange {
	const result = replayStoredCatalog(db, key, owner, policy);
	const entries: CatalogEntryRow[] = [];
	for (const item of result.items.values()) {
		if (!item.live) {
			entries.push({ lishID: item.lishID, manifestHash: item.manifestHash, deleted: true });
			continue;
		}
		const { body } = item.live;
		const entry: Record<string, unknown> = {
			lishID: item.lishID,
			manifestHash: item.manifestHash,
			deleted: false,
			event: item.live.event,
			name: body.name,
			totalSize: body.totalSize,
			fileCount: body.fileCount,
			editor: item.live.editor,
			owner: item.live.owner,
			addedAs: item.live.addedAs,
			protected: item.live.protected,
		};
		if (body.description !== undefined) entry['description'] = body.description;
		if (body.tags !== undefined) entry['tags'] = body.tags;
		if (body.contentType !== undefined) entry['contentType'] = body.contentType;
		if (body.images !== undefined) entry['images'] = body.images;
		// A deleted category leaves the item under its automatic category; the put stays as signed.
		if (body.category !== undefined && result.categories.has(body.category)) entry['category'] = body.category;
		if (body.manifest.publisher !== undefined) entry['manifestPublisher'] = body.manifest.publisher;
		entries.push(entry as unknown as CatalogEntryRow);
	}
	return writeCatalogDerived(
		db,
		key,
		entries,
		result.roles,
		[...result.categories].map(([id, name]) => ({ id, name }))
	);
}
