import { randomBytes } from 'node:crypto';
import { CATALOG_GRANTABLE_ROLES, CATALOG_LIMITS, CATALOG_VIA_GENESIS, CodedError, ErrorCodes, isDerivedLISHID, isMetadataOnly, suggestContentType, validateStableLISHShape, type CatalogGrantableRole, type CatalogRole, type ICatalogCategory, type ICatalogItem, type ICatalogItemMetadata, type ICatalogItemPage, type ICatalogPutBody, type ICatalogRole, type ICatalogSyncStatus, type IImageRef, type IStoredLISH, type LISHid, type ICatalogReportOutboxItem, type ICatalogReports } from '@shared';
import { CATALOG_REPORT_LIMITS } from '../catalog/catalog-limits.ts';
import { catalogManifestHash } from '../catalog/catalog-event.ts';
import { type CatalogService } from '../catalog/catalog-service.ts';
import { extendCatalogImageReservations, getCatalogEntry, getCatalogImage, listCatalogCategories, listCatalogRoles, releaseCatalogImageReservations, searchCatalogEntries, type CatalogEntryRow, type CatalogKey } from '../db/catalog.ts';
import { CATALOG_IMAGE_LIMITS } from '../catalog/catalog-limits.ts';
import { ManifestAdmission } from '../lish/manifest-admission.ts';
import { type Database } from 'bun:sqlite';
import { Utils } from '../utils.ts';
import { MAX_SEARCH_QUERY_LENGTH } from '../protocol/constants.ts';
import { LISTING_REFUSAL_RETRY_MS, MAX_LISTING_REFUSAL_RETRIES } from './search.ts';

const assert = Utils.assertParams;

function assertString(value: unknown, name: string, maxLength: number, minLength: number = 1): string {
	if (typeof value !== 'string' || value.length < minLength || value.length > maxLength) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, `${name} must be a string of ${minLength}-${maxLength} characters`);
	return value;
}
const MAX_PAGE = 200;

/** Pinning a placeholder would prevent the real manifest from ever using its ID. */
function validateCatalogManifest(lish: IStoredLISH): void {
	validateStableLISHShape(lish);
	if (isMetadataOnly(lish)) throw new CodedError(ErrorCodes.LISH_INVALID_MANIFEST, 'a library item needs at least one file or directory');
}

/** Handlers of the `catalog.*` RPC methods. */
export interface CatalogHandlers {
	status(p: { networkID: string }): ICatalogSyncStatus;
	list(p: { networkID: string; query?: string; offset?: number; limit?: number; category?: string }): ICatalogItemPage;
	get(p: { networkID: string; lishID: string }): ICatalogItem | null;
	roles(p: { networkID: string }): ICatalogRole[];
	categories(p: { networkID: string }): ICatalogCategory[];
	createCategory(p: { networkID: string; name: string }): Promise<ICatalogCategory>;
	renameCategory(p: { networkID: string; id: string; name: string }): Promise<ICatalogCategory[]>;
	deleteCategory(p: { networkID: string; id: string }): Promise<ICatalogCategory[]>;
	add(p: { networkID: string; lishID: string; metadata?: ICatalogItemMetadata }): Promise<ICatalogItem>;
	update(p: { networkID: string; lishID: string; metadata: ICatalogItemMetadata }): Promise<ICatalogItem>;
	delete(p: { networkID: string; lishID: string }): Promise<boolean>;
	grant(p: { networkID: string; subject: string; role: CatalogGrantableRole }): Promise<ICatalogRole[]>;
	revoke(p: { networkID: string; subject: string; role: CatalogGrantableRole }): Promise<ICatalogRole[]>;
	renounce(p: { networkID: string; role: CatalogRole }): Promise<ICatalogRole[]>;
	report(p: { networkID: string; lishID: string; reason: string }): Promise<ICatalogReportOutboxItem>;
	reports(p: { networkID: string }): ICatalogReports;
	compare(p: { networkID: string }): Promise<ICatalogSyncStatus>;
	rebuild(p: { networkID: string }): ICatalogSyncStatus;
	unlock(p: { networkID: string }): ICatalogSyncStatus;
	reset(p: { networkID: string }): Promise<ICatalogSyncStatus>;
	download(p: { networkID: string; lishID: string }): Promise<{ lishID: string; peerID?: string; alreadyHave?: boolean }>;
	addImage(p: { networkID: string; data: string; mime: string; width: number; height: number }): Promise<IImageRef>;
	image(p: { networkID: string; hash: string; lishID?: string }): Promise<{ hash: string; mime: string; size: number; data: string }>;
}

/** Dependencies of the catalog handlers. */
export interface CatalogHandlerDeps {
	readonly db: Database;
	readonly service: CatalogService;
	getLISH(lishID: LISHid): IStoredLISH | null;
	localPeerID(): string | undefined;
	/** Refuse a manifest under an ID the stored LISH or the history of `scope` holds with other content. */
	assertLishIDFree(lishID: LISHid, manifestHash: string, scope: string): void;
	/** Peers of the network's topic, best first. */
	topicPeers(networkID: string): string[];
	/**
	 * Ask the network who shares `lishID` and hand each answering peer to `tryHolder` until it returns
	 * a result; null when none did in time. Reaches holders this node has no connection to.
	 */
	findHolder<T>(networkID: string, lishID: LISHid, tryHolder: (peerID: string) => Promise<T | null>): Promise<T | null>;
	/** Fetch a manifest from one peer; the signature and expected publisher are checked by the client. */
	fetchManifest(peerID: string, lishID: LISHid, expectedPublisher: string | null): Promise<IStoredLISH>;
	/** Import a verified manifest into the history of network `scope` and start downloading it. */
	importForDownload(manifest: IStoredLISH, expectedPublisher: string | null, scope: string): Promise<{ lishID: string }>;
}

/** The public form of a derived item row. */
export function toCatalogItem(key: CatalogKey, row: CatalogEntryRow): ICatalogItem {
	const item: Record<string, unknown> = { networkID: key.networkID, genesis: key.genesis, lishID: row.lishID, name: row.name ?? '', totalSize: row.totalSize ?? 0, fileCount: row.fileCount ?? 0, manifestHash: row.manifestHash, owner: row.owner ?? '', editor: row.editor ?? '', addedAs: row.addedAs ?? 'publisher', protected: row.protected === true };
	for (const name of ['description', 'tags', 'contentType', 'category', 'images', 'manifestPublisher'] as const) if (row[name] !== undefined) item[name] = row[name];
	return item as unknown as ICatalogItem;
}

function checkMetadata(metadata: unknown): ICatalogItemMetadata {
	if (metadata === undefined) return {};
	if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, 'metadata must be an object');
	const m = metadata as Record<string, unknown>;
	const out: ICatalogItemMetadata = {};
	for (const key of Object.keys(m)) if (!['name', 'description', 'tags', 'contentType', 'images', 'category'].includes(key)) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, `unknown metadata field ${key}`);
	if (m['name'] !== undefined) out.name = assertString(m['name'], 'name', CATALOG_LIMITS.maxNameBytes);
	if (m['description'] !== undefined) out.description = assertString(m['description'], 'description', CATALOG_LIMITS.maxDescriptionBytes, 0);
	if (m['contentType'] !== undefined) out.contentType = assertString(m['contentType'], 'contentType', CATALOG_LIMITS.maxContentTypeBytes);
	if (m['category'] !== undefined) out.category = assertString(m['category'], 'category', 32, 0);
	if (m['tags'] !== undefined) {
		if (!Array.isArray(m['tags']) || m['tags'].length > CATALOG_LIMITS.maxTags) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, 'tags must be a short list');
		out.tags = [...new Set(m['tags'].map(tag => assertString(tag, 'tag', CATALOG_LIMITS.maxTagBytes).trim()).filter(Boolean))];
	}
	if (m['images'] !== undefined) {
		if (!Array.isArray(m['images']) || m['images'].length > CATALOG_LIMITS.maxImages) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, `images must be a list of at most ${CATALOG_LIMITS.maxImages}`);
		out.images = m['images'].map((image: unknown): IImageRef => {
			const ref = image as Record<string, unknown>;
			if (!ref || typeof ref !== 'object' || typeof ref['hash'] !== 'string' || typeof ref['mime'] !== 'string' || ![ref['size'], ref['width'], ref['height']].every(n => Number.isSafeInteger(n) && (n as number) >= 0)) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, 'image must be { hash, mime, size, width, height }');
			return { hash: ref['hash'], mime: ref['mime'], size: ref['size'] as number, width: ref['width'] as number, height: ref['height'] as number };
		});
	}
	return out;
}

/**
 * The `catalog.*` RPC handlers. Writes go through {@link CatalogService.write}, which signs only
 * what a trial replay accepts; reads come from the derived tables, never from events directly.
 */
export function initCatalogHandlers(deps: CatalogHandlerDeps): CatalogHandlers {
	const { db, service } = deps;

	/** Key of a followed catalog, locked or not: for status and for the ways out of a lock. */
	function followedKey(networkID: unknown): CatalogKey {
		if (typeof networkID !== 'string') throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, 'networkID must be a string');
		const key = service.keyOf(networkID);
		if (!key) throw new CodedError(ErrorCodes.CATALOG_NOT_FOUND, networkID);
		return key;
	}

	/**
	 * Key of a followed catalog that is not locked. Everything showing, downloading or writing
	 * library content goes through here: a locked catalog may miss revocations, so this node
	 * cannot vouch for any of it (CATALOG_LOCKED).
	 */
	function keyOf(networkID: unknown): CatalogKey {
		const key = followedKey(networkID);
		if (service.locked(key.networkID)) throw new CodedError(ErrorCodes.CATALOG_LOCKED, key.networkID);
		return key;
	}

	function liveItem(key: CatalogKey, lishID: string): ICatalogItem {
		const row = getCatalogEntry(db, key, lishID);
		if (!row || row.deleted) throw new CodedError(ErrorCodes.CATALOG_ITEM_NOT_FOUND, lishID);
		return toCatalogItem(key, row);
	}

	function lishIDOf(value: unknown): string {
		return assertString(value, 'lishID', CATALOG_LIMITS.maxLishIDBytes);
	}

	function rolesOf(key: CatalogKey): ICatalogRole[] {
		return listCatalogRoles(db, key) as ICatalogRole[];
	}

	/** A live custom category of the catalog, or throws. */
	function liveCategory(key: CatalogKey, id: unknown): ICatalogCategory {
		const category = listCatalogCategories(db, key).find(c => c.id === id);
		if (!category) throw new CodedError(ErrorCodes.CATALOG_CATEGORY_NOT_FOUND, String(id));
		return category;
	}

	function categoryName(value: unknown): string {
		const name = assertString(value, 'name', CATALOG_LIMITS.maxCategoryNameBytes).trim();
		if (name.length === 0 || Buffer.byteLength(name) > CATALOG_LIMITS.maxCategoryNameBytes) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, `name must be text of 1-${CATALOG_LIMITS.maxCategoryNameBytes} bytes`);
		return name;
	}

	/**
	 * An image the item already names must stay exactly as it was; a new one must be stored here as
	 * named, so this node can serve it. Reservations of new images are extended for the write.
	 */
	function checkImages(key: CatalogKey, images: readonly IImageRef[], kept: readonly unknown[] = []): void {
		const known = new Map((kept as IImageRef[]).map(image => [image.hash, image]));
		for (const image of images) {
			const old = known.get(image.hash);
			if (old) {
				if (old.mime !== image.mime || old.size !== image.size || old.width !== image.width || old.height !== image.height) throw new CodedError(ErrorCodes.CATALOG_IMAGE_INVALID, `${image.hash} changed`);
				continue;
			}
			const stored = getCatalogImage(db, key, image.hash);
			if (!stored || stored.size !== image.size || stored.mime !== image.mime) throw new CodedError(ErrorCodes.CATALOG_IMAGE_NOT_FOUND, image.hash);
		}
		extendCatalogImageReservations(
			db,
			key,
			images.map(image => image.hash),
			Date.now() + CATALOG_IMAGE_LIMITS.reservationMs
		);
	}

	return {
		status(p) {
			assert(p, ['networkID']);
			followedKey(p.networkID);
			return service.status(p.networkID)!;
		},
		list(p) {
			assert(p, ['networkID']);
			const key = keyOf(p.networkID);
			const query = p.query === undefined ? '' : assertString(p.query, 'query', MAX_SEARCH_QUERY_LENGTH, 0);
			if (query.length > MAX_SEARCH_QUERY_LENGTH) throw new CodedError(ErrorCodes.SEARCH_QUERY_TOO_LONG);
			const offset = Math.max(0, Math.floor(Number(p.offset ?? 0)) || 0);
			const limit = Math.min(MAX_PAGE, Math.max(1, Math.floor(Number(p.limit ?? 50)) || 50));
			const category = p.category === undefined ? undefined : assertString(p.category, 'category', CATALOG_LIMITS.maxContentTypeBytes);
			const { entries, total } = searchCatalogEntries(db, key, query, offset, limit, category);
			return { items: entries.map(row => toCatalogItem(key, row)), total };
		},
		get(p) {
			assert(p, ['networkID', 'lishID']);
			const key = keyOf(p.networkID);
			const row = getCatalogEntry(db, key, lishIDOf(p.lishID));
			return row && !row.deleted ? toCatalogItem(key, row) : null;
		},
		roles(p) {
			assert(p, ['networkID']);
			return rolesOf(keyOf(p.networkID));
		},
		categories(p) {
			assert(p, ['networkID']);
			return listCatalogCategories(db, keyOf(p.networkID));
		},
		async createCategory(p) {
			assert(p, ['networkID', 'name']);
			const key = keyOf(p.networkID);
			const category = { id: randomBytes(16).toString('hex'), name: categoryName(p.name) };
			await service.write(key.networkID, 'category', category);
			return category;
		},
		async renameCategory(p) {
			assert(p, ['networkID', 'id', 'name']);
			const key = keyOf(p.networkID);
			const { id } = liveCategory(key, p.id);
			await service.write(key.networkID, 'category', { id, name: categoryName(p.name) });
			return listCatalogCategories(db, key);
		},
		async deleteCategory(p) {
			assert(p, ['networkID', 'id']);
			const key = keyOf(p.networkID);
			const { id } = liveCategory(key, p.id);
			await service.write(key.networkID, 'category', { id, deleted: true });
			return listCatalogCategories(db, key);
		},
		async add(p) {
			assert(p, ['networkID', 'lishID']);
			const key = keyOf(p.networkID);
			const lishID = lishIDOf(p.lishID);
			const metadata = checkMetadata(p.metadata);
			const lish = deps.getLISH(lishID);
			if (!lish) throw new CodedError(ErrorCodes.LISH_NOT_FOUND, lishID);
			validateCatalogManifest(lish);
			// A stored manifest that failed a check names a publisher nobody verified: the library pins none of those.
			const publisher = await ManifestAdmission.requireUnattended(lish);
			if (publisher === null && isDerivedLISHID(lishID)) throw new CodedError(ErrorCodes.CATALOG_SIGNATURE_REMOVED, lishID);
			const manifestHash = catalogManifestHash(lish);
			const existing = getCatalogEntry(db, key, lishID);
			// An ID is bound to one manifest for good; a live item is not added twice.
			if (existing && existing.manifestHash !== manifestHash) throw new CodedError(ErrorCodes.CATALOG_ID_USED, lishID);
			if (existing && !existing.deleted) throw new CodedError(ErrorCodes.CATALOG_ITEM_EXISTS, lishID);
			const body: ICatalogPutBody = {
				lishID,
				manifest: publisher !== null ? { hash: manifestHash, publisher } : { hash: manifestHash },
				name: metadata.name ?? lish.name ?? lishID,
				totalSize: (lish.files ?? []).reduce((sum, file) => sum + file.size, 0),
				fileCount: (lish.files ?? []).length,
			};
			const description = metadata.description ?? lish.description;
			if (description) body.description = description;
			if (metadata.tags?.length) body.tags = metadata.tags;
			body.contentType = metadata.contentType ?? suggestContentType(lish);
			if (metadata.category) body.category = liveCategory(key, metadata.category).id;
			if (metadata.images?.length) {
				checkImages(key, metadata.images);
				body.images = metadata.images;
			}
			await service.write(key.networkID, 'put', body);
			releaseCatalogImageReservations(
				db,
				key,
				(body.images ?? []).map(image => image.hash)
			);
			return liveItem(key, lishID);
		},
		async update(p) {
			assert(p, ['networkID', 'lishID', 'metadata']);
			const key = keyOf(p.networkID);
			const lishID = lishIDOf(p.lishID);
			const metadata = checkMetadata(p.metadata);
			const current = getCatalogEntry(db, key, lishID);
			if (!current || current.deleted) throw new CodedError(ErrorCodes.CATALOG_ITEM_NOT_FOUND, lishID);
			const body: ICatalogPutBody = {
				lishID,
				manifest: current.manifestPublisher ? { hash: current.manifestHash, publisher: current.manifestPublisher } : { hash: current.manifestHash },
				name: metadata.name ?? current.name ?? lishID,
				totalSize: current.totalSize ?? 0,
				fileCount: current.fileCount ?? 0,
			};
			const description = metadata.description ?? current.description;
			if (description) body.description = description;
			const tags = metadata.tags ?? current.tags;
			if (tags?.length) body.tags = tags;
			const contentType = metadata.contentType ?? current.contentType;
			if (contentType) body.contentType = contentType;
			// The current row names a category only while it is live, so a deleted one is dropped here.
			const category = metadata.category ?? current.category;
			if (category) body.category = liveCategory(key, category).id;
			const images = metadata.images ?? (current.images as IImageRef[] | undefined);
			if (metadata.images) checkImages(key, metadata.images, current.images);
			if (images?.length) body.images = images;
			await service.write(key.networkID, 'put', body);
			releaseCatalogImageReservations(
				db,
				key,
				(body.images ?? []).map(image => image.hash)
			);
			return liveItem(key, lishID);
		},
		async delete(p) {
			assert(p, ['networkID', 'lishID']);
			const key = keyOf(p.networkID);
			const lishID = lishIDOf(p.lishID);
			// An item in conflict is stored as deleted but can still be deleted; the replay decides.
			if (!getCatalogEntry(db, key, lishID)) throw new CodedError(ErrorCodes.CATALOG_ITEM_NOT_FOUND, lishID);
			await service.write(key.networkID, 'delete', { lishID });
			return true;
		},
		async grant(p) {
			assert(p, ['networkID', 'subject', 'role']);
			const key = keyOf(p.networkID);
			if (!(CATALOG_GRANTABLE_ROLES as readonly unknown[]).includes(p.role)) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, 'unknown role');
			await service.write(key.networkID, 'grant', { subject: assertString(p.subject, 'subject', 128), role: p.role });
			return rolesOf(key);
		},
		async revoke(p) {
			assert(p, ['networkID', 'subject', 'role']);
			const key = keyOf(p.networkID);
			const grants = rolesOf(key).filter(role => role.subject === p.subject && role.role === p.role && role.grant !== CATALOG_VIA_GENESIS);
			if (grants.length === 0) throw new CodedError(ErrorCodes.CATALOG_ITEM_NOT_FOUND, 'no such live grant');
			// One revocation per known live grant: a grant this node has not seen yet keeps the role.
			for (const grant of grants) await service.write(key.networkID, 'revoke', { target: grant.grant });
			return rolesOf(key);
		},
		async renounce(p) {
			assert(p, ['networkID', 'role']);
			const key = keyOf(p.networkID);
			const self = deps.localPeerID();
			const own = rolesOf(key).filter(role => role.subject === self && role.role === p.role);
			if (own.length === 0) throw new CodedError(ErrorCodes.CATALOG_NOT_ALLOWED, 'no such own role');
			for (const role of own) await service.write(key.networkID, 'revoke', { target: role.grant });
			return rolesOf(key);
		},
		/**
		 * Download a library item. Only a manifest whose hash equals the pinned hash of the item (and
		 * whose publisher matches, when the item names one) is imported; a peer offering anything else
		 * is skipped. Once stored, the ID is bound to that manifest in this network's history, so no
		 * later answer can change it here. Only that history and the LISH stored now can refuse it:
		 * what another network's library or a plain import once took under the ID does not.
		 */
		async download(p) {
			assert(p, ['networkID', 'lishID']);
			const key = keyOf(p.networkID);
			const lishID = lishIDOf(p.lishID);
			const item = liveItem(key, lishID);
			const assertCurrent = (): void => {
				const current = liveItem(keyOf(p.networkID), lishID);
				if (current.manifestHash !== item.manifestHash || current.manifestPublisher !== item.manifestPublisher) throw new CodedError(ErrorCodes.CATALOG_ITEM_NOT_FOUND, lishID);
			};
			const alreadyStored = (): boolean => {
				deps.assertLishIDFree(lishID, item.manifestHash, key.networkID);
				const stored = deps.getLISH(lishID);
				return !!stored && !isMetadataOnly(stored);
			};
			if (alreadyStored()) return { lishID, alreadyHave: true };
			const publisher = item.manifestPublisher ?? null;
			const tried = new Set([deps.localPeerID()]);
			let lastError: unknown = new CodedError(ErrorCodes.PEER_UNREACHABLE, 'no peer of the network offers this item');
			const fromPeer = async (peer: string): Promise<Awaited<ReturnType<CatalogHandlers['download']>> | null> => {
				if (tried.has(peer)) return null;
				tried.add(peer);
				let manifest: IStoredLISH;
				try {
					manifest = await deps.fetchManifest(peer, lishID as LISHid, publisher);
				} catch (error) {
					lastError = error;
					return null;
				}
				// Only a manifest that comes back from storage unchanged has the hash it is pinned by: a
				// value storage would turn into another one (a number for a flag) is refused like other content.
				try {
					validateCatalogManifest(manifest);
				} catch (error) {
					lastError = error;
					return null;
				}
				// A peer serving another version under this ID is refused, the next one is asked.
				if (manifest.id !== lishID || catalogManifestHash(manifest) !== item.manifestHash) {
					lastError = new CodedError(ErrorCodes.LISH_ID_CONFLICT, `peer ${peer.slice(0, 12)} offers another manifest`);
					return null;
				}
				// The peer took its time: meanwhile the library may have been locked, or the item deleted.
				assertCurrent();
				try {
					const imported = await deps.importForDownload(manifest, publisher, key.networkID);
					return { lishID: imported.lishID, peerID: peer };
				} catch (error) {
					// Another request may have finished first. Only the very same item counts.
					if (!(error instanceof CodedError && error.code === ErrorCodes.LISH_ALREADY_EXISTS)) throw error;
					assertCurrent();
					if (!alreadyStored()) throw error;
					return { lishID, alreadyHave: true };
				}
			};
			for (const peer of deps.topicPeers(key.networkID)) {
				const done = await fromPeer(peer);
				if (done) return done;
			}
			// A parallel request may have got the only reply before the holder went offline.
			assertCurrent();
			if (alreadyStored()) return { lishID, alreadyHave: true };
			// The holder may be a member this node has no connection to or address of (no peer
			// exchange, relay only): it is found by the network search, which it answers by dialing us.
			console.log(`[Catalog] ${lishID.slice(0, 8)}: no connected peer offers it, searching the network`);
			const found = await deps.findHolder(key.networkID, lishID as LISHid, async peer => {
				// A holder that has just dialed us may not have seen our membership yet and refuses the
				// manifest for a moment, like a listing right after a connect (see search.ts).
				for (let attempt = 0; ; attempt++) {
					const done = await fromPeer(peer);
					if (done || attempt >= MAX_LISTING_REFUSAL_RETRIES || (lastError as { code?: string } | null)?.code !== ErrorCodes.PEER_LISH_NOT_SHARED) return done;
					tried.delete(peer);
					await Bun.sleep(LISTING_REFUSAL_RETRY_MS);
				}
			});
			if (found) return found;
			// A holder still checking the data it has just published refuses like a peer without the
			// item and does not answer the search either. The search took its time, so the connected
			// peers are asked once more before the download gives up; what is reported stays the
			// refusal from before, which says more than a second "not shared".
			const refusal = lastError;
			for (const peer of deps.topicPeers(key.networkID)) {
				tried.delete(peer);
				const done = await fromPeer(peer);
				if (done) return done;
			}
			assertCurrent();
			if (alreadyStored()) return { lishID, alreadyHave: true };
			throw refusal;
		},
		async addImage(p) {
			assert(p, ['networkID', 'data', 'mime', 'width', 'height']);
			const key = keyOf(p.networkID);
			// Base64 of the largest original, so nothing bigger is decoded.
			const data = assertString(p.data, 'data', Math.ceil(CATALOG_IMAGE_LIMITS.maxImageBytes / 3) * 4);
			return service.uploadImage(key.networkID, { data: new Uint8Array(Buffer.from(data, 'base64')), mime: assertString(p.mime, 'mime', CATALOG_LIMITS.maxMimeBytes), width: Number(p.width), height: Number(p.height) });
		},
		async image(p) {
			assert(p, ['networkID', 'hash']);
			const key = keyOf(p.networkID);
			const image = await service.image(key.networkID, assertString(p.hash, 'hash', 71), p.lishID === undefined ? undefined : lishIDOf(p.lishID));
			return { hash: image.hash, mime: image.mime, size: image.size, data: Buffer.from(image.data).toString('base64') };
		},
		/** Report a live item to the holders of a role that receives reports; delivery continues in the background. */
		async report(p) {
			assert(p, ['networkID', 'lishID', 'reason']);
			const key = keyOf(p.networkID);
			const lishID = lishIDOf(p.lishID);
			const reason = assertString(p.reason, 'reason', CATALOG_REPORT_LIMITS.maxReasonBytes).trim();
			if (reason.length === 0 || new TextEncoder().encode(reason).length > CATALOG_REPORT_LIMITS.maxReasonBytes) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, `reason must be text of 1-${CATALOG_REPORT_LIMITS.maxReasonBytes} bytes`);
			return service.reports.report(key.networkID, lishID, reason);
		},
		reports(p) {
			assert(p, ['networkID']);
			return service.reports.reports(keyOf(p.networkID).networkID);
		},
		async compare(p) {
			assert(p, ['networkID']);
			const key = followedKey(p.networkID);
			await service.compare(key.networkID);
			return service.status(key.networkID)!;
		},
		/** Recompute the library from its whole log; normally only the items a new batch touches are. */
		rebuild(p) {
			assert(p, ['networkID']);
			const key = followedKey(p.networkID);
			service.recompute(key.networkID);
			return service.status(key.networkID)!;
		},
		/** Unlock a catalog locked by the history cap once the cap was raised above its stored size. */
		unlock(p) {
			assert(p, ['networkID']);
			const key = followedKey(p.networkID);
			service.unlock(key.networkID);
			return service.status(key.networkID)!;
		},
		/** Delete the library on this node and download it again (the other way out of a lock). */
		async reset(p) {
			assert(p, ['networkID']);
			const key = followedKey(p.networkID);
			await service.reset(key.networkID);
			return service.status(key.networkID)!;
		},
	};
}
