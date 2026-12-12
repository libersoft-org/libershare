<script lang="ts">
	import { type ICatalogItem } from '@shared';
	import { catalogImageURL } from '../../scripts/catalog.ts';
	import Icon from '../../components/Icon/Icon.svelte';
	interface Props {
		title?: string;
		item?: ICatalogItem | undefined;
		isGamepadHovered?: boolean;
		isAPressed?: boolean;
		el?: HTMLElement | undefined;
	}
	let { title = '', item, isGamepadHovered = false, isAPressed = false, el = $bindable() }: Props = $props();
	// Until the item's first image is here (or when it has none) the tile shows a file icon in the middle.
	let loaded = $state<{ hash: string; url: string } | null>(null);
	let image = $derived(loaded && loaded.hash === item?.images?.[0]?.hash ? loaded.url : null);

	// The first image is fetched only once the tile scrolls into view.
	$effect(() => {
		const first = item?.images?.[0];
		if (!el || !item || !first) return;
		const { networkID, lishID } = item;
		let current = true;
		const observer = new IntersectionObserver(entries => {
			if (!current || !entries.some(entry => entry.isIntersecting)) return;
			observer.disconnect();
			catalogImageURL(networkID, first, lishID).then(
				url => {
					if (current) loaded = { hash: first.hash, url };
				},
				() => {}
			);
		});
		observer.observe(el);
		return () => {
			current = false;
			observer.disconnect();
		};
	});
</script>

<style>
	.item {
		position: relative;
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
		background-size: cover;
		background-position: center;
		background-repeat: no-repeat;
		border: 0.5vh solid var(--secondary-soft-background);
		border-radius: 2vh;
		overflow: hidden;
		aspect-ratio: 16 / 9;
		box-sizing: border-box;
		transition: all 0.3s linear;
	}

	.item.hover {
		transform: scale(1.05);
		border-color: var(--primary-foreground);
	}

	.item.pressed {
		transform: scale(1);
	}

	.placeholder {
		position: absolute;
		inset: 0;
		display: flex;
		align-items: center;
		justify-content: center;
	}

	.title {
		position: relative;
		color: var(--secondary-foreground);
		font-size: 2vh;
		font-weight: bold;
		padding: 1vh;
		background-color: var(--secondary-hard-background);
		opacity: 0.8;
	}
</style>

<div bind:this={el} class="item" class:hover={isGamepadHovered} class:pressed={isAPressed} style:background-image={image ? `url('${image}')` : undefined}>
	{#if !image}
		<div class="placeholder"><Icon img="/img/file.svg" size="5vh" padding="0" colorVariable="--disabled-foreground" /></div>
	{/if}
	<div class="title">{title}</div>
</div>
