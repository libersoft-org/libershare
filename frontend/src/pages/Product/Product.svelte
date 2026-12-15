<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { type Position } from '../../scripts/navigationLayout.ts';
	import { CONTENT_POSITIONS } from '../../scripts/navigationLayout.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import { t, tt, translateError } from '../../scripts/language.ts';
	import { addNotification } from '../../scripts/notifications.ts';
	import { api } from '../../scripts/api.ts';
	import { CATALOG_LIMITS, formatBytes, type ICatalogItem, type ICatalogItemMetadata, type IImageRef } from '@shared';
	import { catalogImageURL, catalogRevision, holdCatalogImages, IMAGE_ACCEPT, itemCategory, LIBRARY_CATEGORIES, libraryCategories, readImageFile } from '../../scripts/catalog.ts';
	import { unverifiedOffer, type UnverifiedOffer } from '../../scripts/lishVerification.ts';
	import { answerUnverifiedOffers } from '../../scripts/lishUnverifiedAnswer.ts';
	import UnverifiedLISHDialog from '../../components/Dialog/UnverifiedLISHDialog.svelte';
	import Button from '../../components/Buttons/Button.svelte';
	import Input from '../../components/Input/Input.svelte';
	import Select from '../../components/Input/Select.svelte';
	import SelectOption from '../../components/Input/SelectOption.svelte';
	import ProductFile from './ProductFile.svelte';
	interface Props {
		areaID: string;
		position?: Position;
		category?: string;
		item: ICatalogItem;
		onBack?: () => void;
	}
	let { areaID, position = CONTENT_POSITIONS.main, item: initial, onBack }: Props = $props();
	// The item as the library has it now: what this page last saved, or what a library change brought.
	let saved = $state<ICatalogItem | null>(null);
	let item = $derived(saved ?? initial);

	// The page outlives the list behind it: on every library change it asks for its item again, so
	// someone else's edit shows here, and an item deleted meanwhile (or a library locked) closes the page.
	$effect(() => {
		void $catalogRevision;
		let current = true;
		const { networkID, lishID, name: shownName } = untrack(() => item);
		api.catalog.get(networkID, lishID).then(
			found => {
				if (!current || leaving) return;
				if (found) saved = found;
				else {
					leaving = true;
					addNotification(tt('library.product.gone', { name: shownName }), 'warning');
					onBack?.();
				}
			},
			error => {
				if (!current || leaving) return;
				leaving = true;
				addNotification(translateError(error), 'error');
				onBack?.();
			}
		);
		return () => {
			current = false;
		};
	});
	// Set once this page is on its way out (deleted here or gone from the library), so it closes once.
	let leaving = false;
	let disposed = false;
	let files = $derived([{ id: item.lishID, name: item.name, size: formatBytes(item.totalSize) }]);
	let downloading = $state(false);
	// The unverified LISH the user is being asked about before it is downloaded.
	let offer = $state<UnverifiedOffer | null>(null);
	let busy = $state(false);
	let editing = $state(false);
	let confirmDelete = $state(false);
	let reporting = $state(false);
	let reason = $state('');
	let name = $state('');
	let description = $state('');
	let tags = $state('');
	let category = $state('');
	let images = $state<IImageRef[]>([]);
	let fileInput: HTMLInputElement | undefined = $state();
	let actionsRow = $derived(files.length + 1);
	let actionsBlocked = $derived(busy || downloading || offer !== null);
	let downloadBlocked = $derived(actionsBlocked || editing || reporting);
	let imageIndex = $state(0);
	let imageURL = $state('');
	let imageError = $state('');
	let customCategories = $derived($libraryCategories.filter(category => category.networkID === item.networkID));
	let shownImage = $derived(item.images?.length ? item.images[imageIndex % item.images.length] : undefined);

	// The shown original comes from this node or, the first time, from peers of the network.
	$effect(() => {
		const ref = shownImage;
		imageURL = '';
		imageError = '';
		if (!ref) return;
		let current = true;
		catalogImageURL(item.networkID, ref, item.lishID).then(
			url => current && (imageURL = url),
			error => current && (imageError = translateError(error))
		);
		return () => {
			current = false;
		};
	});

	function nextImage(): void {
		if ((item.images?.length ?? 0) > 1) imageIndex = (imageIndex + 1) % item.images!.length;
	}

	async function addImage(file: File | undefined): Promise<void> {
		if (!file || busy) return;
		busy = true;
		try {
			const read = await readImageFile(file);
			const ref = await api.catalog.addImage(item.networkID, read.data, read.mime, read.width, read.height);
			if (!images.some(image => image.hash === ref.hash)) images = [...images, ref];
		} catch (error) {
			addNotification(translateError(error), 'error');
		} finally {
			busy = false;
			if (fileInput) fileInput.value = '';
		}
	}

	/** Name of a custom category of this library, or the translated predefined one. */
	function categoryLabel(key: string): string {
		return customCategories.find(custom => custom.id === key)?.name ?? (LIBRARY_CATEGORIES.includes(key) ? $t(`library.category.${key}`) : key);
	}

	let editBase: ICatalogItem;

	function startEdit(): void {
		editBase = item;
		name = item.name;
		description = item.description ?? '';
		tags = (item.tags ?? []).join(', ');
		category = itemCategory(item);
		images = [...(item.images ?? [])];
		editing = true;
	}

	async function save(): Promise<void> {
		if (busy) return;
		busy = true;
		try {
			// A refresh can replace the item while this draft is open. Leave untouched fields to the backend.
			const changes: ICatalogItemMetadata = {};
			if (name !== editBase.name) changes.name = name.trim();
			if (description !== (editBase.description ?? '')) changes.description = description.trim();
			if (tags !== (editBase.tags ?? []).join(', ')) {
				changes.tags = tags
					.split(',')
					.map(tag => tag.trim())
					.filter(Boolean);
			}
			if (category !== itemCategory(editBase)) {
				// A custom category keeps the automatic one underneath, for when it is deleted.
				if (LIBRARY_CATEGORIES.includes(category)) {
					changes.contentType = category;
					changes.category = '';
				} else changes.category = category;
			}
			const previous = editBase.images ?? [];
			if (images.length !== previous.length || images.some((image, i) => image.hash !== previous[i]?.hash)) changes.images = images;
			if (Object.keys(changes).length) saved = await api.catalog.update(item.networkID, item.lishID, changes);
			editing = false;
			addNotification($t('library.product.saved'), 'success');
		} catch (error) {
			addNotification(translateError(error), 'error');
		} finally {
			busy = false;
		}
	}

	async function sendReport(): Promise<void> {
		if (busy || !reason.trim()) return;
		busy = true;
		try {
			await api.catalog.report(item.networkID, item.lishID, reason.trim());
			addNotification($t('library.product.reportSent'), 'success');
			reporting = false;
			reason = '';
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
			leaving = true;
			await api.catalog.delete(item.networkID, item.lishID);
			addNotification(tt('library.product.deleted', { name: item.name }), 'success');
			if (!disposed) onBack?.();
		} catch (error) {
			leaving = false;
			addNotification(translateError(error), 'error');
		} finally {
			busy = false;
			confirmDelete = false;
		}
	}

	async function download(): Promise<void> {
		if (downloadBlocked) return;
		downloading = true;
		try {
			const result = await api.catalog.download(item.networkID, item.lishID);
			addNotification(result.alreadyHave ? tt('library.product.alreadyHave', { name: item.name }) : tt('library.product.downloadStarted', { name: item.name }), 'success');
		} catch (error) {
			// The manifest is not verified: the backend holds it and the user decides.
			const pending = unverifiedOffer(error, { id: item.lishID, name: item.name });
			if (pending?.token) offer = pending;
			else addNotification(translateError(error), 'error');
		} finally {
			downloading = false;
		}
	}

	async function answerOffer(accept: boolean): Promise<void> {
		const answered = offer;
		offer = null;
		if (!answered) return;
		downloading = true;
		try {
			if (await answerUnverifiedOffers([answered], accept)) addNotification(tt('library.product.downloadStarted', { name: answered.name }), 'success');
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
		const releaseImages = holdCatalogImages();
		const unregister = navHandle.controller.register({
			pos: [0, 0],
			get el(): HTMLElement | undefined {
				return imageElement;
			},
			onConfirm: nextImage,
		});
		return () => {
			disposed = true;
			unregister();
			releaseImages();
		};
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
		color: var(--secondary-foreground);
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

	.detail .content .image {
		position: relative;
	}

	.detail .content .image img {
		width: 100%;
		height: 100%;
		object-fit: contain;
	}

	.detail .content .image .overlay {
		position: absolute;
		right: 1vh;
		bottom: 1vh;
		padding: 0.5vh 1vh;
		border-radius: 1vh;
		font-size: 1.8vh;
		background-color: var(--secondary-hard-background);
		color: var(--secondary-foreground);
		opacity: 0.85;
	}

	.detail .content .image .overlay.left {
		right: auto;
		left: 1vh;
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

	.detail .content .hint {
		font-size: 1.8vh;
		color: var(--disabled-foreground);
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
			<img src={imageURL || '/img/file.svg'} alt={item.name} onerror={() => imageURL && ((imageURL = ''), (imageError = tt('library.product.imageUnsupported', { mime: shownImage?.mime ?? '' })))} />
			{#if (item.images?.length ?? 0) > 1}<div class="overlay">{(imageIndex % item.images!.length) + 1} / {item.images!.length}</div>{/if}
			{#if imageError}<div class="overlay left">{imageError}</div>{/if}
		</div>
		<div class="card">
			<div class="name">{item.name}</div>
			{#if item.description}<div class="description">{item.description}</div>{/if}
			<div class="facts">
				<span>{$t('common.size')}: {formatBytes(item.totalSize)}</span>
				<span>{$t('library.product.files')}: {item.fileCount}</span>
				{#if item.category || item.contentType}<span>{$t('library.product.category')}: {categoryLabel(itemCategory(item))}</span>{/if}
				<span>{item.manifestPublisher ? $t('library.product.signed') : $t('library.product.unsigned')}</span>
			</div>
			{#if item.tags?.length}<div class="facts">{item.tags.join(', ')}</div>{/if}
		</div>
		<div class="files">
			<div class="title">{$t('library.product.downloads')}:</div>
			{#each files as file, rowIndex (file.id)}
				<ProductFile name={file.name} size={file.size} rowY={rowIndex + 1} disabled={downloadBlocked} onDownload={() => void download()} />
			{/each}
		</div>
		<div class="actions">
			<Button label={$t('library.product.edit')} position={[0, actionsRow]} disabled={actionsBlocked} onConfirm={() => (editing ? (editing = false) : (startEdit(), (reporting = false)))} />
			<Button label={confirmDelete ? $t('library.product.deleteConfirm') : $t('library.product.delete')} position={[1, actionsRow]} disabled={actionsBlocked} onConfirm={() => void remove()} />
			<Button label={$t('library.product.report')} position={[2, actionsRow]} disabled={actionsBlocked} onConfirm={() => ((reporting = !reporting), (editing = false))} />
		</div>
		{#if reporting}
			<div class="edit" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={reason} label={$t('library.product.reportReason')} multiline rows={3} position={[0, actionsRow + 1]} />
				<div class="actions">
					<Button label={$t('library.product.reportSend')} position={[0, actionsRow + 2]} disabled={busy || !reason.trim()} onConfirm={() => void sendReport()} />
					<Button label={$t('common.cancel')} position={[1, actionsRow + 2]} onConfirm={() => (reporting = false)} />
				</div>
				<div class="hint">{$t('library.product.reportHint')}</div>
			</div>
		{/if}
		{#if editing}
			<div class="edit" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={name} label={$t('library.product.name')} position={[0, actionsRow + 1]} />
				<Input bind:value={description} label={$t('library.product.description')} multiline rows={4} position={[0, actionsRow + 2]} />
				<Input bind:value={tags} label={$t('library.product.tags')} position={[0, actionsRow + 3]} />
				<Select bind:value={category} label={$t('library.product.category')} position={[0, actionsRow + 4]}>
					{#each LIBRARY_CATEGORIES as key (key)}
						<SelectOption value={key} label={$t(`library.category.${key}`)} />
					{/each}
					{#each customCategories as custom (custom.id)}
						<SelectOption value={custom.id} label={custom.name} />
					{/each}
				</Select>
				<div class="actions">
					<input bind:this={fileInput} type="file" accept={IMAGE_ACCEPT} hidden onchange={event => void addImage((event.currentTarget as HTMLInputElement).files?.[0])} />
					<Button label={$t('library.product.addImage')} position={[0, actionsRow + 5]} disabled={busy || images.length >= CATALOG_LIMITS.maxImages} onConfirm={() => fileInput?.click()} />
					{#each images as image, index (image.hash)}
						<Button icon="/img/del.svg" label={`${$t('library.product.image')} ${index + 1}`} position={[index + 1, actionsRow + 5]} onConfirm={() => (images = images.filter(other => other.hash !== image.hash))} />
					{/each}
				</div>
				<div class="actions">
					<Button label={$t('common.save')} position={[0, actionsRow + 6]} disabled={busy || !name.trim()} onConfirm={() => void save()} />
					<Button label={$t('common.cancel')} position={[1, actionsRow + 6]} onConfirm={() => (editing = false)} />
				</div>
			</div>
		{/if}
	</div>
</div>
{#if offer}
	<UnverifiedLISHDialog {offer} {position} onAccept={() => answerOffer(true)} onRefuse={() => answerOffer(false)} />
{/if}
