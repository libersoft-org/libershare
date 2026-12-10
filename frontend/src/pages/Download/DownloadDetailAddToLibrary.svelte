<script lang="ts">
	import { onMount } from 'svelte';
	import { suggestContentType } from '@shared';
	import { type Position } from '../../scripts/navigationLayout.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import { t, tt, translateError } from '../../scripts/language.ts';
	import { addNotification } from '../../scripts/notifications.ts';
	import { api } from '../../scripts/api.ts';
	import { LIBRARY_CATEGORIES, libraryNetworks } from '../../scripts/catalog.ts';
	import Dialog from '../../components/Dialog/Dialog.svelte';
	import ButtonBar from '../../components/Buttons/ButtonBar.svelte';
	import Button from '../../components/Buttons/Button.svelte';
	import Spinner from '../../components/Spinner/Spinner.svelte';
	interface Props {
		lishID: string;
		position: Position;
		onBack: () => void;
	}
	let { lishID, position, onBack }: Props = $props();
	/** One followed library the item goes to, with the categories it offers and the one picked. */
	interface Target {
		networkID: string;
		name: string;
		/** Automatic categories by key (`name` null, translated when shown), then the library's custom ones. */
		options: Array<{ key: string; name: string | null }>;
		chosen: number;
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
				const suggested = LIBRARY_CATEGORIES.indexOf(suggestContentType({ files: lish?.files }));
				targets = await Promise.all(
					networks.map(async networkID => ({
						networkID,
						name: names.get(networkID) ?? networkID,
						options: [...LIBRARY_CATEGORIES.map(key => ({ key, name: null })), ...(await api.catalog.categories(networkID)).map(category => ({ key: category.id, name: category.name }))],
						chosen: suggested,
					}))
				);
			} catch (error) {
				addNotification(translateError(error), 'error');
				onBack();
			}
		})();
	});

	function nextCategory(target: Target): void {
		target.chosen = (target.chosen + 1) % target.options.length;
	}

	/** Add to each library under its picked category; a custom one keeps the suggested automatic one underneath. */
	async function add(): Promise<void> {
		if (!targets || busy) return;
		busy = true;
		for (const target of targets) {
			const option = target.options[target.chosen]!;
			try {
				await api.catalog.add(target.networkID, lishID, option.name === null ? { contentType: option.key } : { category: option.key });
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
			<ButtonBar justify="center" direction="column" basePosition={[0, 0]}>
				{#each targets as target (target.networkID)}
					{@const option = target.options[target.chosen]!}
					<Button label={$t('library.addCategory', { network: target.name, category: option.name ?? $t(`library.category.${option.key}`) })} onConfirm={() => nextCategory(target)} />
				{/each}
				<Button icon="/img/online.svg" label={$t('library.addToLibrary')} onConfirm={() => void add()} />
				<Button icon="/img/back.svg" label={$t('common.cancel')} onConfirm={onBack} />
			</ButtonBar>
		{/if}
	</div>
</Dialog>
