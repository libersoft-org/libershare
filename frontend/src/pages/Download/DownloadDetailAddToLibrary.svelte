<script lang="ts">
	import { onMount } from 'svelte';
	import { suggestContentType, type ICatalogCategory } from '@shared';
	import { type Position } from '../../scripts/navigationLayout.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import { t, tt, translateError } from '../../scripts/language.ts';
	import { addNotification } from '../../scripts/notifications.ts';
	import { api } from '../../scripts/api.ts';
	import { LIBRARY_CATEGORIES, libraryNetworks } from '../../scripts/catalog.ts';
	import Dialog from '../../components/Dialog/Dialog.svelte';
	import ButtonBar from '../../components/Buttons/ButtonBar.svelte';
	import Button from '../../components/Buttons/Button.svelte';
	import Select from '../../components/Input/Select.svelte';
	import SelectOption from '../../components/Input/SelectOption.svelte';
	import Spinner from '../../components/Spinner/Spinner.svelte';
	interface Props {
		lishID: string;
		position: Position;
		onBack: () => void;
	}
	let { lishID, position, onBack }: Props = $props();
	/** One followed library the item goes to, with its custom categories and the category picked (a predefined key or a custom ID). */
	interface Target {
		networkID: string;
		name: string;
		custom: ICatalogCategory[];
		chosen: string;
	}
	let targets = $state<Target[] | null>(null);
	let busy = $state(false);

	// Every followed library gets the item; each preselects the category suggested from the files.
	onMount(() => {
		void (async (): Promise<void> => {
			try {
				const [networks, all, lish] = await Promise.all([libraryNetworks(), api.lishnets.list(), api.lishs.get(lishID)]);
				if (networks.length === 0) {
					addNotification($t('library.noNetwork'), 'warning');
					onBack();
					return;
				}
				const names = new Map(all.map(network => [network.networkID, network.name]));
				const suggested = suggestContentType({ files: lish?.files });
				targets = await Promise.all(networks.map(async networkID => ({ networkID, name: names.get(networkID) ?? networkID, custom: await api.catalog.categories(networkID), chosen: suggested })));
			} catch (error) {
				addNotification(translateError(error), 'error');
				onBack();
			}
		})();
	});

	/** Add to each library under its picked category; a custom one keeps the suggested predefined one underneath. */
	async function add(): Promise<void> {
		if (!targets || busy) return;
		busy = true;
		for (const target of targets) {
			const custom = target.custom.some(category => category.id === target.chosen);
			try {
				await api.catalog.add(target.networkID, lishID, custom ? { category: target.chosen } : { contentType: target.chosen });
				addNotification(tt('library.added', { network: target.name }), 'success');
			} catch (error) {
				addNotification(`${target.name}: ${translateError(error)}`, 'error');
			}
		}
		busy = false;
		onBack();
	}

	createNavArea(() => ({
		areaID: 'add-to-library-dialog',
		position,
		activate: true,
		trap: true,
		onBack: (): void => {
			if (!busy) onBack();
		},
	}));
</script>

<style>
	.add-dialog {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 3vh;
	}

	.hint {
		font-size: 2vh;
		text-align: center;
		line-height: 1.6;
	}
</style>

<Dialog title={$t('library.addToLibrary')}>
	<div class="add-dialog">
		{#if !targets || busy}
			<Spinner size="8vh" />
		{:else}
			<div class="hint">{$t('library.addHint')}</div>
			{#each targets as target, index (target.networkID)}
				<Select bind:value={target.chosen} label={$t('library.addCategory', { network: target.name })} position={[0, index]}>
					{#each LIBRARY_CATEGORIES as key (key)}
						<SelectOption value={key} label={$t(`library.category.${key}`)} />
					{/each}
					{#each target.custom as category (category.id)}
						<SelectOption value={category.id} label={category.name} />
					{/each}
				</Select>
			{/each}
			<ButtonBar justify="center" direction="column" basePosition={[0, targets.length]}>
				<Button icon="/img/online.svg" label={$t('library.addToLibrary')} onConfirm={() => void add()} />
				<Button icon="/img/back.svg" label={$t('common.cancel')} onConfirm={onBack} />
			</ButtonBar>
		{/if}
	</div>
</Dialog>
