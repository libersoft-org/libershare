<script lang="ts">
	import { onDestroy } from 'svelte';
	import { get } from 'svelte/store';
	import { activateArea, activeArea } from '../../scripts/areas.ts';
	import { t } from '../../scripts/language.ts';
	import { LAYOUT } from '../../scripts/navigationLayout.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import { addNotification } from '../../scripts/notifications.ts';
	import { closePlayer, keepPlayedData, nativeState, playerPaused, playerStalled, seekPlayer, setPlayer, type NativeTrack, type PlayerState } from '../../scripts/player.ts';
	import { formatDuration } from '../../scripts/utils.ts';
	import ProgressBar from '../ProgressBar/ProgressBar.svelte';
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

	// Focus starts on what is pressed most: play and pause in the app, the way back in a browser (the element has its own controls).
	createNavArea(() => ({ areaID: 'player', position: LAYOUT.content, activate: true, trap: true, onBack: () => void closePlayer(), initialPosition: [state.session.temporary ? 1 : 0, 0] }));

	// The app's player draws under the page: while it plays, the page shows nothing but these controls.
	$effect(() => {
		if (!state.native) return;
		document.documentElement.classList.add('native-player');
		return () => document.documentElement.classList.remove('native-player');
	});

	// The picture is drawn under the whole page; the player is told how much of the bottom the controls cover.
	function reportCovered(area: HTMLElement): { destroy: () => void } {
		const observer = new ResizeObserver(() => setPlayer('video-margin-ratio-bottom', Math.max(0, 1 - area.offsetHeight / window.innerHeight).toFixed(4)));
		observer.observe(area);
		return { destroy: () => observer.disconnect() };
	}

	const SEEK_STEP = 10;
	let position = $derived($nativeState?.position ?? 0);
	let duration = $derived($nativeState?.duration ?? 0);
	let audioTracks = $derived(($nativeState?.tracks ?? []).filter(track => track.type === 'audio'));
	let subtitleTracks = $derived(($nativeState?.tracks ?? []).filter(track => track.type === 'sub'));

	function seekBy(seconds: number): void {
		seekPlayer(Math.max(0, Math.min(duration, position + seconds)));
	}

	function seekToPointer(event: MouseEvent): void {
		const bar = (event.currentTarget as HTMLElement).getBoundingClientRect();
		if (duration > 0 && bar.width > 0) seekPlayer(Math.max(0, Math.min(1, (event.clientX - bar.left) / bar.width)) * duration);
	}

	function selectedIndex(tracks: NativeTrack[]): number {
		return tracks.findIndex(track => track.selected);
	}

	// Audio goes round its tracks; subtitles go round theirs and "off".
	function nextAudio(): void {
		const next = audioTracks[(selectedIndex(audioTracks) + 1) % audioTracks.length];
		if (next) setPlayer('aid', String(next.id));
	}

	function nextSubtitles(): void {
		const next = subtitleTracks[selectedIndex(subtitleTracks) + 1];
		setPlayer('sid', next ? String(next.id) : 'no');
	}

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

	.player.native {
		background-color: transparent;
	}

	video,
	.stage {
		flex: 1;
		min-height: 0;
		width: 100%;
	}

	video {
		background-color: #000;
	}

	.seek {
		display: flex;
		align-items: center;
		gap: 2vh;
		padding: 1vh 2vh 0 2vh;
		font-size: 1.6vh;
		color: var(--secondary-foreground);
		background-color: var(--secondary-background);
	}

	.seek .track {
		flex: 1;
		cursor: pointer;
	}

	.seek .time {
		white-space: nowrap;
		font-variant-numeric: tabular-nums;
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

<div class="player" class:native={state.native}>
	{#if state.native}
		<div class="stage" use:reportCovered></div>
		<div class="seek">
			<div class="time">{formatDuration(position)}</div>
			<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
			<div class="track" onclick={seekToPointer}>
				<ProgressBar progress={duration > 0 ? (position / duration) * 100 : 0} showText={false} height="1.2vh" />
			</div>
			<div class="time">{formatDuration(duration)}</div>
		</div>
	{:else}
		<!-- svelte-ignore a11y_media_has_caption -->
		<video src={state.url} controls autoplay onloadedmetadata={() => (loaded = true)} onerror={handleError}></video>
	{/if}
	<div class="bar">
		<div class="title">{state.title}</div>
		{#if $playerStalled}
			<div class="notice">{$t($playerPaused ? 'player.paused' : 'player.stalled')}</div>
		{:else if state.native && $nativeState?.buffering}
			<div class="notice">{$t('player.buffering')}</div>
		{:else if state.session.temporary}
			<div class="notice">{$t('player.temporary')}</div>
		{:else if state.native && $nativeState?.hwdec}
			<div class="notice">{$nativeState.hwdec === 'no' ? $t('player.softwareDecoding') : $t('player.hardwareDecoding', { name: $nativeState.hwdec })}</div>
		{/if}
		<ButtonBar justify="flex-end" basePosition={[0, 0]}>
			{#if state.session.temporary}
				<Button icon="/img/download.svg" label={$t('player.keep')} onConfirm={() => void keepPlayedData()} />
			{/if}
			{#if state.native}
				<Button icon={$nativeState?.paused ? '/img/play.svg' : '/img/pause.svg'} label={$nativeState?.paused ? $t('player.play') : $t('player.pause')} onConfirm={() => setPlayer('pause', $nativeState?.paused ? 'no' : 'yes')} />
				<Button icon="/img/back.svg" label="{SEEK_STEP} s" onConfirm={() => seekBy(-SEEK_STEP)} />
				<Button icon="/img/caret-right.svg" label="{SEEK_STEP} s" onConfirm={() => seekBy(SEEK_STEP)} />
				<Button icon={$nativeState?.muted ? '/img/volumeOff.svg' : '/img/volume2.svg'} label={$nativeState?.muted ? $t('player.unmute') : $t('player.mute')} onConfirm={() => setPlayer('mute', $nativeState?.muted ? 'no' : 'yes')} />
				{#if audioTracks.length > 1}
					<Button label={$t('player.audioTrack', { number: String(selectedIndex(audioTracks) + 1), count: String(audioTracks.length) })} onConfirm={nextAudio} />
				{/if}
				{#if subtitleTracks.length > 0}
					<Button label={selectedIndex(subtitleTracks) < 0 ? $t('player.subtitlesOff') : $t('player.subtitles', { number: String(selectedIndex(subtitleTracks) + 1), count: String(subtitleTracks.length) })} onConfirm={nextSubtitles} />
				{/if}
			{/if}
			<Button icon="/img/cross.svg" label={$t('common.back')} onConfirm={() => void closePlayer()} />
		</ButtonBar>
	</div>
</div>
