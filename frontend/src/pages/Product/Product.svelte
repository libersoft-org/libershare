<script lang="ts">
	import { onMount } from 'svelte';
	import { type Position } from '../../scripts/navigationLayout.ts';
	import { CONTENT_POSITIONS } from '../../scripts/navigationLayout.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import { t, tt, translateError } from '../../scripts/language.ts';
	import { addNotification } from '../../scripts/notifications.ts';
	import { api } from '../../scripts/api.ts';
	import { formatBytes, type ICatalogItem } from '@shared';
	import { LIBRARY_CATEGORIES } from '../../scripts/catalog.ts';
	import Button from '../../components/Buttons/Button.svelte';
	import Input from '../../components/Input/Input.svelte';
	import ProductFile from './ProductFile.svelte';
	interface Props {
		areaID: string;
		position?: Position;
		category?: string;
		item: ICatalogItem;
		onBack?: () => void;
	}
	let { areaID, position = CONTENT_POSITIONS.main, item: initial, onBack }: Props = $props();
	// The version this page last saved; the list behind it reloads on its own.
	let saved = $state<ICatalogItem | null>(null);
	let item = $derived(saved ?? initial);
	let files = $derived([{ id: item.lishID, name: item.name, size: formatBytes(item.totalSize) }]);
	let downloading = $state(false);
	let busy = $state(false);
	let editing = $state(false);
	let confirmDelete = $state(false);
	let name = $state('');
	let description = $state('');
	let tags = $state('');
	let category = $state('');
	let actionsRow = $derived(files.length + 1);

	function startEdit(): void {
		name = item.name;
		description = item.description ?? '';
		tags = (item.tags ?? []).join(', ');
		category = item.contentType ?? 'other';
		editing = true;
	}

	function nextCategory(): void {
		category = LIBRARY_CATEGORIES[(LIBRARY_CATEGORIES.indexOf(category) + 1) % LIBRARY_CATEGORIES.length]!;
	}

	async function save(): Promise<void> {
		if (busy) return;
		busy = true;
		try {
			saved = await api.catalog.update(item.networkID, item.lishID, { name: name.trim(), description: description.trim(), tags: tags.split(',').map(tag => tag.trim()).filter(Boolean), contentType: category });
			editing = false;
			addNotification($t('library.product.saved'), 'success');
		} catch (error) {
			addNotification(translateError(error), 'error');
		} finally {
			busy = false;
		}
	}

	async function remove(): Promise<void> {
		if (busy) return;
		if (!confirmDelete) {
			confirmDelete = true;
			addNotification($t('library.product.deleteWarning'), 'warning');
			return;
		}
		busy = true;
		try {
			await api.catalog.delete(item.networkID, item.lishID);
			addNotification(tt('library.product.deleted', { name: item.name }), 'success');
			onBack?.();
		} catch (error) {
			addNotification(translateError(error), 'error');
		} finally {
			busy = false;
			confirmDelete = false;
		}
	}

	async function download(): Promise<void> {
		if (downloading) return;
		downloading = true;
		try {
			const result = await api.catalog.download(item.networkID, item.lishID);
			addNotification(result.alreadyHave ? tt('library.product.alreadyHave', { name: item.name }) : tt('library.product.downloadStarted', { name: item.name }), 'success');
		} catch (error) {
			addNotification(translateError(error), 'error');
		} finally {
			downloading = false;
		}
	}
	let imageElement: HTMLElement;
	const navHandle = createNavArea(() => ({ areaID, position, activate: true, onBack, initialPosition: [0, 0], listRange: (): [number, number] => [1, Math.max(1, files.length)] }));
	let imageSelected = $derived(navHandle.controller.isSelected([0, 0]));

	onMount(() => {
		return navHandle.controller.register({
			pos: [0, 0],
			get el(): HTMLElement | undefined {
				return imageElement;
			},
		});
	});
</script>

<style>
	.detail {
		display: flex;
		flex-direction: column;
		align-items: center;
	}

	.detail .content {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 2vh;
		width: 1200px;
		max-width: calc(94vw);
		padding: 2vh;
		margin: 2vh;
		border-radius: 2vh;
		box-sizing: border-box;
		background-color: var(--secondary-background);
		box-shadow: 0 0 2vh var(--secondary-background);
	}

	.detail .content .image {
		width: 100%;
		aspect-ratio: 16 / 9;
		border-radius: 2vh;
		overflow: hidden;
		border: 0.4vh solid var(--secondary-softer-background);
		box-sizing: border-box;
		transition: all 0.2s linear;
	}

	.detail .content .image.selected {
		border-color: var(--primary-foreground);
	}

	.detail .content .image img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.detail .content .card {
		display: flex;
		flex-direction: column;
		gap: 1vh;
		width: 100%;
	}

	.detail .content .card .name {
		font-size: 3.5vh;
		font-weight: bold;
	}

	.detail .content .card .description {
		font-size: 2.2vh;
		white-space: pre-wrap;
	}

	.detail .content .card .facts {
		display: flex;
		flex-wrap: wrap;
		gap: 2vh;
		font-size: 2vh;
		color: var(--disabled-foreground);
	}

	.detail .content .files {
		display: flex;
		flex-direction: column;
		gap: 2vh;
		width: 100%;
	}

	.detail .content .actions {
		display: flex;
		flex-wrap: wrap;
		gap: 2vh;
		width: 100%;
	}

	.detail .content .edit {
		display: flex;
		flex-direction: column;
		gap: 1.5vh;
		width: 100%;
	}

	.detail .content .files .title {
		display: flex;
		align-items: center;
		font-size: 3vh;
		font-weight: bold;
		padding: 2vh;
		border-radius: 2vh;
		background-color: var(--secondary-soft-background);
		border: 0.4vh solid var(--secondary-softer-background);
		color: var(--secondary-foreground);
	}

	@media (max-width: 1199px) {
		.detail .content {
			max-width: calc(100vw);
			margin: 0;
			border-radius: 0;
			box-shadow: none;
		}
	}
</style>

<div class="detail">
	<div class="content">
		<div class="image" class:selected={imageSelected} bind:this={imageElement}>
			<img src="/img/file.svg" alt={item.name} />
		</div>
		<div class="card">
			<div class="name">{item.name}</div>
			{#if item.description}<div class="description">{item.description}</div>{/if}
			<div class="facts">
				<span>{$t('common.size')}: {formatBytes(item.totalSize)}</span>
				<span>{$t('library.product.files')}: {item.fileCount}</span>
				{#if item.contentType}<span>{$t('library.product.category')}: {LIBRARY_CATEGORIES.includes(item.contentType) ? $t(`library.category.${item.contentType}`) : item.contentType}</span>{/if}
				<span>{item.manifestPublisher ? $t('library.product.signed') : $t('library.product.unsigned')}</span>
			</div>
			{#if item.tags?.length}<div class="facts">{item.tags.join(', ')}</div>{/if}
		</div>
		<div class="files">
			<div class="title">{$t('library.product.downloads')}:</div>
			{#each files as file, rowIndex (file.id)}
				<ProductFile name={file.name} size={file.size} rowY={rowIndex + 1} onDownload={() => void download()} />
			{/each}
		</div>
		<div class="actions">
			<Button label={$t('library.product.edit')} position={[0, actionsRow]} disabled={busy} onConfirm={() => (editing ? (editing = false) : startEdit())} />
			<Button label={confirmDelete ? $t('library.product.deleteConfirm') : $t('library.product.delete')} position={[1, actionsRow]} disabled={busy} onConfirm={() => void remove()} />
		</div>
		{#if editing}
			<div class="edit" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={name} label={$t('library.product.name')} position={[0, actionsRow + 1]} />
				<Input bind:value={description} label={$t('library.product.description')} multiline rows={4} position={[0, actionsRow + 2]} />
				<Input bind:value={tags} label={$t('library.product.tags')} position={[0, actionsRow + 3]} />
				<div class="actions">
					<Button label={`${$t('library.product.category')}: ${LIBRARY_CATEGORIES.includes(category) ? $t(`library.category.${category}`) : category}`} position={[0, actionsRow + 4]} onConfirm={nextCategory} />
				</div>
				<div class="actions">
					<Button label={$t('common.save')} position={[0, actionsRow + 5]} disabled={busy || !name.trim()} onConfirm={() => void save()} />
					<Button label={$t('common.cancel')} position={[1, actionsRow + 5]} onConfirm={() => (editing = false)} />
				</div>
			</div>
		{/if}
	</div>
</div>
