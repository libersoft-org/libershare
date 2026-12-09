<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { type Position } from '../../scripts/navigationLayout.ts';
	import { CONTENT_OFFSETS } from '../../scripts/navigationLayout.ts';
	import { createNavArea, navItem, type NavPos } from '../../scripts/navArea.svelte.ts';
	import SearchBar from '../../components/Search/SearchBar.svelte';
	import ProductsList, { type LibraryListItem } from './ProductsList.svelte';
	import { catalogRevision, catalogSync, followCatalogEvents, LIBRARY_PAGE, libraryItems, libraryStatuses, holdCatalogImages } from '../../scripts/catalog.ts';
	import { api } from '../../scripts/api.ts';
	import { type ICatalogSyncStatus } from '@shared';
	import { t, tt, translateError } from '../../scripts/language.ts';
	import { addNotification } from '../../scripts/notifications.ts';
	import { catalogMaxBytes, catalogMaxEvents, setCatalogCap } from '../../scripts/settings.ts';
	import Button from '../../components/Buttons/Button.svelte';
	import ConfirmDialog from '../../components/Dialog/ConfirmDialog.svelte';
	import LibraryRaiseLimit from '../Library/LibraryRaiseLimit.svelte';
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
	/** How many items the list asks for, and how many match in all: the rest waits for "show more". */
	let shown = $state(LIBRARY_PAGE);
	let total = $state(0);
	let statuses = $state<ICatalogSyncStatus[]>([]);
	/** Libraries that hit a local limit: shown only as a message with the ways out, never their content. */
	let locked = $state<{ networkID: string; name: string; reason: 'cap' | 'disk' }[]>([]);
	let raising = $state<string | null>(null);
	let resetting = $state<string | null>(null);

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
		const limit = shown;
		const all = await libraryStatuses();
		const lockedStatuses = all.filter(status => status.locked);
		const names = lockedStatuses.length > 0 ? new Map((await api.lishnets.list()).map(n => [n.networkID, n.name])) : new Map<string, string>();
		if (own !== generation) return;
		locked = lockedStatuses.map(status => ({ networkID: status.networkID, name: names.get(status.networkID) ?? status.networkID, reason: status.lockReason ?? 'cap' }));
		const networks = all.filter(status => !status.locked).map(status => status.networkID);
		if (networks.length === 0) {
			items = [];
			total = 0;
			statuses = [];
			message = locked.length > 0 ? '' : $t('library.noNetwork');
			return;
		}
		const [loadedStatuses, found] = await Promise.all([Promise.all(networks.map(networkID => api.catalog.status(networkID))), libraryItems(networks, currentQuery, category, limit)]);
		if (own !== generation) return;
		statuses = loadedStatuses;
		items = found.items.map(item => ({ id: `${item.networkID}/${item.lishID}`, title: item.name, item }));
		total = found.total;
		message = found.items.length === 0 ? $t('library.empty') : '';
	}

	// A new search starts from the first page again.
	$effect(() => {
		void query;
		shown = LIBRARY_PAGE;
	});

	// Reload on a new search, on "show more" and whenever the backend reports a changed library.
	$effect(() => {
		void $catalogRevision;
		void shown;
		load(query).catch(error => (message = translateError(error)));
	});

	// Progress reports only refresh the status lines, never the item list, unless a library got locked or unlocked.
	$effect(() => {
		const reported = $catalogSync;
		const lockedIDs = new Set(untrack(() => locked).map(entry => entry.networkID));
		const shownIDs = new Set(untrack(() => statuses).map(status => status.networkID));
		if (Object.values(reported).some(status => (status.locked && shownIDs.has(status.networkID)) || (!status.locked && lockedIDs.has(status.networkID)))) {
			untrack(() => load(query)).catch(error => (message = translateError(error)));
			return;
		}
		statuses = untrack(() => statuses).map(status => reported[status.networkID] ?? status);
	});

	async function raiseLimit(networkID: string, maxEvents: number, maxBytes: number): Promise<void> {
		raising = null;
		try {
			await setCatalogCap(maxEvents, maxBytes);
			await api.catalog.unlock(networkID);
			addNotification($t('library.locked.unlocked'), 'success');
		} catch (error) {
			addNotification(translateError(error), 'error');
		}
		await load(query).catch(error => (message = translateError(error)));
	}

	async function resetLibrary(networkID: string): Promise<void> {
		resetting = null;
		try {
			await api.catalog.reset(networkID);
			addNotification($t('library.locked.resetDone'), 'success');
		} catch (error) {
			addNotification(translateError(error), 'error');
		}
		await load(query).catch(error => (message = translateError(error)));
	}

	const searchNavHandle = createNavArea(() => ({
		areaID: searchAreaID,
		position: searchPosition,
		onBack,
	}));

	onMount(() => {
		followCatalogEvents();
		const releaseImages = holdCatalogImages();
		const unregister = searchNavHandle.controller.register(
			navItem(
				() => [0, 0] as NavPos,
				() => undefined,
				() => searchBar?.toggleFocus()
			)
		);
		return () => {
			unregister();
			releaseImages();
		};
	});
</script>

<style>
	.status {
		padding: 1vh 2vh 0 2vh;
		font-size: 1.8vh;
		color: var(--disabled-foreground);
	}

	.locked {
		display: flex;
		flex-direction: column;
		gap: 1.5vh;
		margin: 2vh 2vh 0 2vh;
		padding: 2vh;
		border-radius: 2vh;
		background-color: var(--secondary-background);
		color: var(--secondary-foreground);
	}

	.locked .text {
		font-size: 2.2vh;
	}

	.locked .buttons {
		display: flex;
		flex-wrap: wrap;
		gap: 1vh;
	}

	.more {
		display: flex;
		align-items: center;
		gap: 2vh;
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
{#each locked as library, index (library.networkID)}
	<div class="locked">
		<div class="text">{tt(library.reason === 'cap' ? 'library.locked.cap' : 'library.locked.disk', { network: library.name })}</div>
		<div class="buttons">
			{#if library.reason === 'cap'}
				<Button icon="/img/edit.svg" label={$t('library.locked.raise')} position={[0, 1 + index]} onConfirm={() => (raising = library.networkID)} />
			{/if}
			<Button icon="/img/del.svg" label={$t('library.locked.reset')} position={[library.reason === 'cap' ? 1 : 0, 1 + index]} onConfirm={() => (resetting = library.networkID)} />
		</div>
	</div>
{/each}
{#each statuses as status (status.networkID)}
	<div class="status">{describe(status)}</div>
{/each}
{#if message}
	<div class="message">{message}</div>
{/if}
{#if total > items.length}
	<div class="more">
		<span>{tt('library.shown', { shown: String(items.length), total: String(total) })}</span>
		<Button label={$t('library.showMore')} position={[0, 1 + locked.length]} onConfirm={() => (shown += LIBRARY_PAGE)} />
	</div>
{/if}
<ProductsList areaID={listAreaID} position={listPosition} {title} {items} {onBack} />
{#if raising}
	{@const networkID = raising}
	<LibraryRaiseLimit maxEvents={$catalogMaxEvents} maxBytes={$catalogMaxBytes} {position} onConfirm={(maxEvents, maxBytes) => void raiseLimit(networkID, maxEvents, maxBytes)} onBack={() => (raising = null)} />
{/if}
{#if resetting}
	{@const networkID = resetting}
	<ConfirmDialog title={$t('library.locked.reset')} message={$t('library.locked.resetConfirm')} confirmLabel={$t('common.yes')} cancelLabel={$t('common.no')} confirmIcon="/img/check.svg" cancelIcon="/img/cross.svg" {position} onConfirm={() => void resetLibrary(networkID)} onBack={() => (resetting = null)} />
{/if}
