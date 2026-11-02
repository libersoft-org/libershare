<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { type Position } from '../../scripts/navigationLayout.ts';
	import { CONTENT_OFFSETS } from '../../scripts/navigationLayout.ts';
	import { createNavArea, navItem, type NavPos } from '../../scripts/navArea.svelte.ts';
	import SearchBar from '../../components/Search/SearchBar.svelte';
	import ProductsList, { type LibraryListItem } from './ProductsList.svelte';
	import { catalogRevision, catalogSync, followCatalogEvents, libraryItems, libraryNetworks, releaseCatalogImages } from '../../scripts/catalog.ts';
	import { api } from '../../scripts/api.ts';
	import { type ICatalogSyncStatus } from '@shared';
	import { t, translateError } from '../../scripts/language.ts';
	interface Props {
		areaID: string;
		position: Position;
		title?: string;
		category?: string;
		onBack?: () => void;
	}
	let { areaID, position, title = 'Items', category, onBack }: Props = $props();
	let searchAreaID = $derived(`${areaID}-search`);
	let listAreaID = $derived(`${areaID}-list`);
	let searchPosition = $derived({ x: position.x + CONTENT_OFFSETS.top.x, y: position.y + CONTENT_OFFSETS.top.y });
	let listPosition = $derived({ x: position.x + CONTENT_OFFSETS.main.x, y: position.y + CONTENT_OFFSETS.main.y });
	let items = $state<LibraryListItem[]>([]);
	let query = $state('');
	let message = $state('');
	let statuses = $state<ICatalogSyncStatus[]>([]);

	/** One honest line per library: loading progress, or how fresh the copy is — never "up to date". */
	function describe(status: ICatalogSyncStatus): string {
		if (!status.rolesFinal)
			return $t('library.loading')
				.replace('{fetched}', String(status.fetched))
				.replace('{target}', String(status.target ?? '?'));
		const minutes = status.lastComparedAt ? Math.max(0, Math.round((Date.now() - status.lastComparedAt) / 60000)) : null;
		return $t('library.loaded')
			.replace('{entries}', String(status.entries))
			.replace('{peers}', String(status.comparedPeers))
			.replace('{minutes}', minutes === null ? '?' : String(minutes));
	}
	let searchBar: SearchBar | undefined = $state();

	// Searches and library updates overlap; only the newest load may write its result.
	let generation = 0;

	async function load(currentQuery: string): Promise<void> {
		const own = ++generation;
		const networks = await libraryNetworks();
		if (own !== generation) return;
		if (networks.length === 0) {
			items = [];
			message = $t('library.noNetwork');
			return;
		}
		const [loadedStatuses, found] = await Promise.all([Promise.all(networks.map(networkID => api.catalog.status(networkID))), libraryItems(networks, currentQuery, category)]);
		if (own !== generation) return;
		statuses = loadedStatuses;
		items = found.map(item => ({ id: `${item.networkID}/${item.lishID}`, title: item.name, item }));
		message = found.length === 0 ? $t('library.empty') : '';
	}

	// Reload on a new search and whenever the backend reports a changed library.
	$effect(() => {
		void $catalogRevision;
		load(query).catch(error => (message = translateError(error)));
	});

	// Progress reports only refresh the status lines, never the item list.
	$effect(() => {
		const reported = $catalogSync;
		statuses = untrack(() => statuses).map(status => reported[status.networkID] ?? status);
	});

	const searchNavHandle = createNavArea(() => ({
		areaID: searchAreaID,
		position: searchPosition,
		onBack,
	}));

	onMount(() => {
		followCatalogEvents();
		const unregister = searchNavHandle.controller.register(
			navItem(
				() => [0, 0] as NavPos,
				() => undefined,
				() => searchBar?.toggleFocus()
			)
		);
		return () => {
			unregister();
			releaseCatalogImages();
		};
	});
</script>

<style>
	.status {
		padding: 1vh 2vh 0 2vh;
		font-size: 1.8vh;
		color: var(--disabled-foreground);
	}

	.message {
		padding: 2vh;
		font-size: 2.4vh;
		color: var(--disabled-foreground);
		text-align: center;
	}
</style>

<SearchBar bind:this={searchBar} bind:value={query} selected={searchNavHandle.controller.isSelected([0, 0])} />
{#each statuses as status (status.networkID)}
	<div class="status">{describe(status)}</div>
{/each}
{#if message}
	<div class="message">{message}</div>
{/if}
<ProductsList areaID={listAreaID} position={listPosition} {title} {items} {onBack} />
