import { get, readable, writable, type Readable, type Writable } from 'svelte/store';
import { CATALOG_CONTENT_TYPES, CATALOG_IMAGE_MIMES, CodedError, ErrorCodes, type ICatalogCategory, type ICatalogItem, type ICatalogSyncStatus, type IImageRef } from '@shared';
import { api } from './api.ts';
import { connected } from './ws-client.ts';

/** Categories an item can be filed under, in menu order (`all` is only a filter). */
export const LIBRARY_CATEGORIES: readonly string[] = CATALOG_CONTENT_TYPES;

/** Increases whenever the backend reports a changed library, so open views reload. */
export const catalogRevision: Writable<number> = writable(0);
/** Increases whenever reports were received or their delivery changed. */
export const catalogReportsRevision: Writable<number> = writable(0);
/** Last sync progress the backend reported, per network. */
export const catalogSync: Writable<Record<string, ICatalogSyncStatus>> = writable({});

let following = false;

/** Start listening to library events once for the whole app. */
export function followCatalogEvents(): void {
	if (following) return;
	following = true;
	api.on('catalog:changed', () => catalogRevision.update(n => n + 1));
	api.on('catalog:sync', (status: ICatalogSyncStatus) => {
		const previous = get(catalogSync)[status.networkID];
		catalogSync.update(all => ({ ...all, [status.networkID]: status }));
		// Locks arrive only as progress events. All open views must drop content they can no longer read.
		if (previous?.locked !== status.locked) {
			catalogRevision.update(n => n + 1);
			catalogReportsRevision.update(n => n + 1);
		}
	});
	api.on('catalog:reports', () => catalogReportsRevision.update(n => n + 1));
	// Every new connection starts without subscriptions, and what changed while it was down was
	// never announced: subscribe again and make open views reload.
	connected.subscribe(isConnected => {
		if (!isConnected) {
			catalogSync.set({});
			return;
		}
		api.subscribe('catalog:changed', 'catalog:sync', 'catalog:reports').catch(() => {});
		catalogRevision.update(n => n + 1);
		catalogReportsRevision.update(n => n + 1);
	});
}

const imageURLs = new Map<string, Promise<string>>();

/** A peer names the MIME type; only types every WebView shows are displayed, nothing else runs as a page (HTML, SVG). */
function safeImageMime(mime: string): string {
	return CATALOG_IMAGE_MIMES.includes(mime) ? mime : 'application/octet-stream';
}

/**
 * Object URL of an item image: the original bytes as a Blob of their own MIME type, never inserted
 * as HTML. Fetched once while pages hold them; see {@link holdCatalogImages}.
 */
export function catalogImageURL(networkID: string, image: IImageRef, lishID?: string): Promise<string> {
	const id = `${networkID}|${image.hash}`;
	let url = imageURLs.get(id);
	if (!url) {
		const created = api.catalog.image(networkID, image.hash, lishID).then(({ data, mime }) => URL.createObjectURL(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: safeImageMime(mime) })));
		// A failed fetch is tried again next time, not remembered; a later visit's entry stays.
		created.catch(() => imageURLs.get(id) === created && imageURLs.delete(id));
		imageURLs.set(id, created);
		url = created;
	}
	return url;
}

let imageHolders = 0;

/**
 * Called by a page that shows item images, for as long as it is open; the returned function ends
 * the hold. The image object URLs are freed when the last page lets go: a page still open (the one
 * navigated to may open before the one left closes) keeps showing its images.
 */
export function holdCatalogImages(): () => void {
	imageHolders++;
	let held = true;
	return () => {
		if (!held) return;
		held = false;
		imageHolders--;
		if (imageHolders > 0) return;
		for (const url of imageURLs.values()) url.then(URL.revokeObjectURL, () => {});
		imageURLs.clear();
	};
}

/** `accept` of an image file picker: the types an upload may have. */
export const IMAGE_ACCEPT: string = CATALOG_IMAGE_MIMES.join(',');

/** Read a picked file for upload: base64 of the original bytes, and its size if this WebView can decode it. Other types than {@link CATALOG_IMAGE_MIMES} are refused. */
export async function readImageFile(file: File): Promise<{ data: string; mime: string; width: number; height: number }> {
	// The backend checks the bytes as well; this only saves uploading a file it would refuse.
	if (!CATALOG_IMAGE_MIMES.includes(file.type)) throw new CodedError(ErrorCodes.CATALOG_IMAGE_UNSUPPORTED, file.type || file.name);
	const dataURL = await new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(file);
	});
	let width = 0;
	let height = 0;
	try {
		const bitmap = await createImageBitmap(file);
		width = bitmap.width;
		height = bitmap.height;
		bitmap.close();
	} catch {
		// Not decodable here: still uploaded unchanged, other systems may show it.
	}
	return { data: dataURL.slice(dataURL.indexOf(',') + 1), mime: file.type, width, height };
}

/** Sync status of every library this node follows (enabled networks), locked ones included. */
export async function libraryStatuses(): Promise<ICatalogSyncStatus[]> {
	const followed: ICatalogSyncStatus[] = [];
	for (const network of (await api.lishnets.list()).filter(n => n.enabled)) {
		try {
			followed.push(await api.catalog.status(network.networkID));
		} catch {
			// Not followed (yet): not joined, or a definition from an older build.
		}
	}
	return followed;
}

/** Enabled networks whose catalog this node follows and may show: a locked library is left out. */
export async function libraryNetworks(): Promise<string[]> {
	return (await libraryStatuses()).filter(status => !status.locked).map(status => status.networkID);
}

/** A custom category together with the library it belongs to. */
export interface LibraryCategory extends ICatalogCategory {
	networkID: string;
	networkName: string;
}

async function loadLibraryCategories(): Promise<LibraryCategory[]> {
	const [networks, all] = await Promise.all([libraryNetworks(), api.lishnets.list()]);
	const names = new Map(all.map(network => [network.networkID, network.name]));
	const lists = await Promise.all(networks.map(async networkID => (await api.catalog.categories(networkID)).map(category => ({ ...category, networkID, networkName: names.get(networkID) ?? networkID }))));
	return lists.flat();
}

/** Menu label of a custom category: its name, with its network's when another followed library uses the same name. */
export function libraryCategoryLabel(category: LibraryCategory, all: readonly LibraryCategory[]): string {
	return all.some(other => other !== category && other.name === category.name) ? `${category.name} (${category.networkName})` : category.name;
}

/** Custom categories of every followed library, reloaded on each library change while anything (the menu) listens. */
export const libraryCategories: Readable<LibraryCategory[]> = readable<LibraryCategory[]>([], set => {
	let generation = 0;
	const refresh = (): void => {
		const own = ++generation;
		if (!get(connected)) return;
		void loadLibraryCategories().then(
			list => {
				if (generation === own) set(list);
			},
			() => {}
		);
	};
	const stopConnected = connected.subscribe(isConnected => {
		if (isConnected) followCatalogEvents();
		else generation++;
	});
	const stopRevision = catalogRevision.subscribe(refresh);
	return () => {
		generation++;
		stopConnected();
		stopRevision();
	};
});

/** Category an item is filed under: its custom category while that exists, else its automatic one, `other` when unknown. */
export function itemCategory(item: ICatalogItem): string {
	return item.category ?? (item.contentType && LIBRARY_CATEGORIES.includes(item.contentType) ? item.contentType : 'other');
}

// Merge pages in the same order as SQLite's COLLATE NOCASE, which folds only ASCII.
function catalogOrder(a: ICatalogItem, b: ICatalogItem): number {
	const fold = (code: number) => (code >= 65 && code <= 90 ? code + 32 : code);
	for (let i = 0; i < Math.min(a.name.length, b.name.length); i++) {
		const difference = fold(a.name.codePointAt(i)!) - fold(b.name.codePointAt(i)!);
		if (difference) return difference;
	}
	return a.name.length - b.name.length || (a.lishID < b.lishID ? -1 : a.lishID > b.lishID ? 1 : 0);
}

/**
 * Items of the libraries of every followed network matching a search, optionally of one category
 * (automatic or custom). Each item carries its network, which a download from the library needs.
 */
export async function libraryItems(networkIDs: readonly string[], query: string, category: string | undefined, limit: number): Promise<{ items: ICatalogItem[]; total: number }> {
	// The first `limit` of every library, so the first `limit` of them all together is among them.
	const perNetwork = await Promise.all(
		networkIDs.map(async networkID => {
			const items = new Map<string, ICatalogItem>();
			let offset = 0;
			let total = 0;
			let retried = false;
			while (offset < limit) {
				const page = await api.catalog.list(networkID, { query, offset, limit: Math.min(LIBRARY_PAGE, limit - offset), ...(category ? { category } : {}) });
				// A change between requests can shift a row across the page boundary.
				// Restart once, then leave further changes to the next catalog event.
				if (offset > 0 && !retried && (page.total !== total || page.items.some(item => items.has(item.lishID)))) {
					retried = true;
					items.clear();
					offset = 0;
					continue;
				}
				total = page.total;
				for (const item of page.items) items.set(item.lishID, item);
				offset += page.items.length;
				if (!page.items.length || offset >= total) break;
			}
			return { items: [...items.values()].slice(0, total), total };
		})
	);
	return {
		items: perNetwork
			.flatMap(library => library.items)
			.sort(catalogOrder)
			.slice(0, limit),
		total: perNetwork.reduce((sum, library) => sum + library.total, 0),
	};
}

/** Items a library list shows at first and adds with each "show more"; also the most one request returns. */
export const LIBRARY_PAGE = 200;

/**
 * Names of the networks this node founded. Its identity is their owner: losing it means nobody
 * can ever appoint an administrator or sign a new network definition again.
 */
export async function ownedNetworkNames(): Promise<string[]> {
	const self = (await api.lishnets.getNodeInfo())?.peerID;
	if (!self) return [];
	return (await api.lishnets.list()).filter(network => network.owner === self).map(network => network.name);
}
