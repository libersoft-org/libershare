<script lang="ts">
	import { type ICatalogItem } from '@shared';
	import { catalogImageURL } from '../../scripts/catalog.ts';
	interface Props {
		title?: string;
		item?: ICatalogItem | undefined;
		isGamepadHovered?: boolean;
		isAPressed?: boolean;
		el?: HTMLElement | undefined;
	}
	let { title = '', item, isGamepadHovered = false, isAPressed = false, el = $bindable() }: Props = $props();
	let image = $state('/img/file.svg');

	// The first image is fetched only once the tile scrolls into view.
	$effect(() => {
		const first = item?.images?.[0];
		if (!el || !item || !first) return;
		const { networkID, lishID } = item;
		const observer = new IntersectionObserver(entries => {
			if (!entries.some(entry => entry.isIntersecting)) return;
			observer.disconnect();
			catalogImageURL(networkID, first, lishID).then(
				url => (image = url),
				() => {}
			);
		});
		observer.observe(el);
		return () => observer.disconnect();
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

<div bind:this={el} class="item" class:hover={isGamepadHovered} class:pressed={isAPressed} style="background-image: url('{image}')">
	<div class="title">{title}</div>
</div>
