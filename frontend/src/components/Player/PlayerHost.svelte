<script lang="ts">
	import { onDestroy } from 'svelte';
	import { get } from 'svelte/store';
	import { activateArea, activeArea } from '../../scripts/areas.ts';
	import { t } from '../../scripts/language.ts';
	import { LAYOUT } from '../../scripts/navigationLayout.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import { addNotification } from '../../scripts/notifications.ts';
	import { closePlayer, keepPlayedData, playerPaused, playerStalled, type PlayerState } from '../../scripts/player.ts';
	import ButtonBar from '../Buttons/ButtonBar.svelte';
	import Button from '../Buttons/Button.svelte';
	interface Props {
		state: PlayerState;
	}
	let { state }: Props = $props();

	// The player covers whatever page it was opened from, and no page owns it to take the keyboard
	// back when it closes: the area that had it gets it again, once the player's own area is gone.
	const previousArea = get(activeArea);
	onDestroy(() =>
		queueMicrotask(() => {
			if (previousArea && get(activeArea) === null) activateArea(previousArea);
		})
	);

	createNavArea(() => ({ areaID: 'player', position: LAYOUT.content, activate: true, trap: true, onBack: () => void closePlayer(), initialPosition: [state.session.temporary ? 1 : 0, 0] }));

	// Set once the element has read the file's header: from then on it can play this format.
	let loaded = false;

	// A format the element cannot decode means this browser does not play the file. Any error after
	// the header was read, or a network error, means the bytes stopped coming (the backend went
	// away, the session was cut off): a session gone after a restart answers 404, which the element
	// reports as an unsupported source, so the error code alone does not tell the two apart.
	function handleError(event: Event): void {
		const interrupted = loaded || (event.currentTarget as HTMLVideoElement).error?.code === MediaError.MEDIA_ERR_NETWORK;
		addNotification($t(interrupted ? 'player.interrupted' : 'player.cannotPlay', { name: state.title }), 'error');
		void closePlayer();
	}
</script>

<style>
	.player {
		position: fixed;
		inset: 0;
		z-index: 900;
		display: flex;
		flex-direction: column;
		background-color: #000;
	}

	video {
		flex: 1;
		min-height: 0;
		width: 100%;
		background-color: #000;
	}

	.bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 2vh;
		padding: 1vh 2vh;
		color: var(--secondary-foreground);
		background-color: var(--secondary-background);
	}

	.title {
		font-size: 2vh;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.notice {
		font-size: 1.6vh;
		color: var(--primary-foreground);
		white-space: nowrap;
	}
</style>

<div class="player">
	<!-- svelte-ignore a11y_media_has_caption -->
	<video src={state.url} controls autoplay onloadedmetadata={() => (loaded = true)} onerror={handleError}></video>
	<div class="bar">
		<div class="title">{state.title}</div>
		{#if $playerStalled}
			<div class="notice">{$t($playerPaused ? 'player.paused' : 'player.stalled')}</div>
		{:else if state.session.temporary}
			<div class="notice">{$t('player.temporary')}</div>
		{/if}
		<ButtonBar justify="flex-end" basePosition={[0, 0]}>
			{#if state.session.temporary}
				<Button icon="/img/download.svg" label={$t('player.keep')} onConfirm={() => void keepPlayedData()} />
			{/if}
			<Button icon="/img/cross.svg" label={$t('common.back')} onConfirm={() => void closePlayer()} />
		</ButtonBar>
	</div>
</div>
