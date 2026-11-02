import { writable, type Writable } from 'svelte/store';
import { type ICatalogItem, type ICatalogSyncStatus } from '@shared';
import { api } from './api.ts';

/** Categories an item can be filed under, in menu order (`all` is only a filter). */
export const LIBRARY_CATEGORIES: readonly string[] = ['video', 'audio', 'image', 'document', 'archive', 'software', 'other'];

/** Increases whenever the backend reports a changed library, so open views reload. */
export const catalogRevision: Writable<number> = writable(0);
/** Last sync progress the backend reported, per network. */
export const catalogSync: Writable<Record<string, ICatalogSyncStatus>> = writable({});

let following = false;

/** Start listening to library events once for the whole app. */
export function followCatalogEvents(): void {
	if (following) return;
	following = true;
	api.on('catalog:changed', () => catalogRevision.update(n => n + 1));
	api.on('catalog:sync', (status: ICatalogSyncStatus) => catalogSync.update(all => ({ ...all, [status.networkID]: status })));
	api.subscribe('catalog:changed', 'catalog:sync').catch(() => {
		following = false;
	});
}

/** Enabled networks whose catalog this node follows. */
export async function libraryNetworks(): Promise<string[]> {
	const followed: string[] = [];
	for (const network of (await api.lishnets.list()).filter(n => n.enabled)) {
		try {
			await api.catalog.status(network.networkID);
			followed.push(network.networkID);
		} catch {
			// Not followed (yet): not joined, or a definition from an older build.
		}
	}
	return followed;
}

/**
 * Items of the libraries of every followed network matching a search, optionally of one category.
 * Each item carries its network, which a download from the library needs.
 */
export async function libraryItems(networkIDs: readonly string[], query: string, category?: string): Promise<ICatalogItem[]> {
	const pages = await Promise.all(networkIDs.map(networkID => api.catalog.list(networkID, { query, limit: 200 })));
	// shortcut: category filter on the first 200 matches per network, move it into catalog.list when libraries grow.
	const items = pages.flatMap(page => page.items);
	return (category ? items.filter(item => item.contentType === category) : items).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Names of the networks this node founded. Its identity is their owner: losing it means nobody
 * can ever appoint an administrator or sign a new network definition again.
 */
export async function ownedNetworkNames(): Promise<string[]> {
	const self = (await api.lishnets.getNodeInfo())?.peerID;
	if (!self) return [];
	return (await api.lishnets.list()).filter(network => network.owner === self).map(network => network.name);
}
