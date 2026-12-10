<script lang="ts">
	import { onMount } from 'svelte';
	import { CATALOG_LIMITS, suggestContentType, type ICatalogCategory } from '@shared';
	import { type Position } from '../../scripts/navigationLayout.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import { t, tt, translateError } from '../../scripts/language.ts';
	import { addNotification } from '../../scripts/notifications.ts';
	import { api } from '../../scripts/api.ts';
	import { IMAGE_ACCEPT, LIBRARY_CATEGORIES, libraryNetworks, readImageFile } from '../../scripts/catalog.ts';
	import Dialog from '../../components/Dialog/Dialog.svelte';
	import Button from '../../components/Buttons/Button.svelte';
	import Input from '../../components/Input/Input.svelte';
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
	let name = $state('');
	let description = $state('');
	let tags = $state('');
	/** Picked images, read once; each library stores its own copy when the item is added. */
	let images = $state<Array<{ data: string; mime: string; width: number; height: number; file: string }>>([]);
	let fileInput: HTMLInputElement | undefined = $state();
	let categoriesRow = 3;
	let imagesRow = $derived(categoriesRow + (targets?.length ?? 0));

	// Every followed library gets the item. The form starts from the LISH, and each library preselects the category suggested from the files.
	onMount(() => {
		void (async (): Promise<void> => {
			try {
				const [networks, all, lish] = await Promise.all([libraryNetworks(), api.lishnets.list(), api.lishs.get(lishID)]);
				if (networks.length === 0) {
					addNotification($t('library.noNetwork'), 'warning');
					onBack();
					return;
				}
				name = lish?.name ?? lishID;
				description = lish?.description ?? '';
				const names = new Map(all.map(network => [network.networkID, network.name]));
				const suggested = suggestContentType({ files: lish?.files });
				targets = await Promise.all(networks.map(async networkID => ({ networkID, name: names.get(networkID) ?? networkID, custom: await api.catalog.categories(networkID), chosen: suggested })));
			} catch (error) {
				addNotification(translateError(error), 'error');
				onBack();
			}
		})();
	});

	async function addImage(file: File | undefined): Promise<void> {
		if (!file) return;
		try {
			images = [...images, { ...(await readImageFile(file)), file: file.name }];
		} catch (error) {
			addNotification(translateError(error), 'error');
		} finally {
			if (fileInput) fileInput.value = '';
		}
	}

	/** Add to each library under its picked category; a custom one keeps the suggested predefined one underneath. */
	async function add(): Promise<void> {
		if (!targets || busy || !name.trim()) return;
		busy = true;
		const common = {
			name: name.trim(),
			description: description.trim(),
			tags: tags
				.split(',')
				.map(tag => tag.trim())
				.filter(Boolean),
		};
		for (const target of targets) {
			const custom = target.custom.some(category => category.id === target.chosen);
			try {
				const refs = await Promise.all(images.map(image => api.catalog.addImage(target.networkID, image.data, image.mime, image.width, image.height)));
				await api.catalog.add(target.networkID, lishID, { ...common, ...(custom ? { category: target.chosen } : { contentType: target.chosen }), ...(refs.length ? { images: refs } : {}) });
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
		gap: 2vh;
		width: min(90vw, 900px);
		max-height: 75vh;
		overflow-y: auto;
		box-sizing: border-box;
		padding: 0.5vh;
	}

	.hint {
		font-size: 2vh;
		line-height: 1.6;
	}

	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 2vh;
	}

	.busy {
		display: flex;
		justify-content: center;
	}
</style>

<Dialog title={$t('library.addToLibrary')}>
	<div class="add-dialog">
		{#if !targets || busy}
			<div class="busy"><Spinner size="8vh" /></div>
		{:else}
			<div class="hint">{$t('library.addHint')}</div>
			<Input bind:value={name} label={$t('library.product.name')} position={[0, 0]} />
			<Input bind:value={description} label={$t('library.product.description')} multiline rows={4} position={[0, 1]} />
			<Input bind:value={tags} label={$t('library.product.tags')} position={[0, 2]} />
			{#each targets as target, index (target.networkID)}
				<Select bind:value={target.chosen} label={$t('library.addCategory', { network: target.name })} position={[0, categoriesRow + index]}>
					{#each LIBRARY_CATEGORIES as key (key)}
						<SelectOption value={key} label={$t(`library.category.${key}`)} />
					{/each}
					{#each target.custom as category (category.id)}
						<SelectOption value={category.id} label={category.name} />
					{/each}
				</Select>
			{/each}
			<div class="actions">
				<input bind:this={fileInput} type="file" accept={IMAGE_ACCEPT} hidden onchange={event => void addImage((event.currentTarget as HTMLInputElement).files?.[0])} />
				<Button label={$t('library.product.addImage')} position={[0, imagesRow]} disabled={images.length >= CATALOG_LIMITS.maxImages} onConfirm={() => fileInput?.click()} />
				{#each images as image, index (index)}
					<Button icon="/img/del.svg" label={image.file} position={[index + 1, imagesRow]} onConfirm={() => (images = images.filter((_, other) => other !== index))} />
				{/each}
			</div>
			<div class="actions">
				<Button icon="/img/online.svg" label={$t('library.addToLibrary')} position={[0, imagesRow + 1]} disabled={!name.trim()} onConfirm={() => void add()} />
				<Button icon="/img/back.svg" label={$t('common.cancel')} position={[1, imagesRow + 1]} onConfirm={onBack} />
			</div>
		{/if}
	</div>
</Dialog>
