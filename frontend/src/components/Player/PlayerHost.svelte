<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { get, writable } from 'svelte/store';
	import { activateArea, activeArea, inputCount } from '../../scripts/areas.ts';
	import { toggleFullscreen } from '../../scripts/fullscreen.ts';
	import { t } from '../../scripts/language.ts';
	import { LAYOUT } from '../../scripts/navigationLayout.ts';
	import { createNavArea, type NavAction, type NavPos } from '../../scripts/navArea.svelte.ts';
	import { addNotification } from '../../scripts/notifications.ts';
	import { closePlayer, keepPlayedData, nativeState, playerPaused, playerStalled, saveProgress, seekPlayer, setPlayer, type NativeTrack, type PlayerState } from '../../scripts/player.ts';
	import { formatDuration } from '../../scripts/utils.ts';
	import Button from '../Buttons/Button.svelte';
	import Spinner from '../Spinner/Spinner.svelte';
	interface Props {
		state: PlayerState;
	}
	// Under another name here: a variable called `state` would take the `$state` rune for a store.
	let { state: player }: Props = $props();

	// The player covers whatever page it was opened from, and no page owns it to take the keyboard
	// back when it closes: the area that had it gets it again, once the player's own area is gone.
	const previousArea = get(activeArea);
	onDestroy(() =>
		queueMicrotask(() => {
			if (previousArea && get(activeArea) === null) activateArea(previousArea);
		})
	);

	// The grid the keyboard and a gamepad walk: the way back on top, the time line under it, the
	// buttons at the bottom. An open list of tracks stands between the time line and its button.
	const ROW = { top: 0, seek: 1, bar: 2 };
	const COLUMN = { volume: 0, back: 1, play: 2, forward: 3, audio: 4, subtitles: 5, fullscreen: 6 };
	const SEEK: NavPos = [COLUMN.play, ROW.seek];
	const VOLUME: NavPos = [COLUMN.volume, ROW.bar];

	// Focus starts on what is pressed most: play and pause in the app, the way back in a browser (the element has its own controls).
	const nav = createNavArea(() => ({
		areaID: 'player',
		position: LAYOUT.content,
		activate: true,
		trap: true,
		onBack: () => void closePlayer(),
		initialPosition: player.native ? [COLUMN.play, ROW.bar] : [0, ROW.top],
	}));

	// The app's player draws under the page: while it plays, the page shows nothing but these controls.
	$effect(() => {
		if (!player.native) return;
		document.documentElement.classList.add('native-player');
		return () => document.documentElement.classList.remove('native-player');
	});

	// The controls lie over the picture. While it plays they go away after a moment without input and
	// come back with any: a key, a gamepad button, the mouse.
	const HIDE_AFTER_MS = 3000;
	const idle = writable(false);
	let hideTimer: ReturnType<typeof setTimeout> | undefined;
	function wake(): void {
		idle.set(false);
		clearTimeout(hideTimer);
		hideTimer = setTimeout(() => idle.set(true), HIDE_AFTER_MS);
	}
	// A page that changes under a mouse lying still also reports a move; only a real one counts.
	let pointer = '';
	function wakeByMouse(event: MouseEvent): void {
		const at = `${event.screenX},${event.screenY}`;
		if (event.type === 'mousemove' && at === pointer) return;
		pointer = at;
		wake();
	}
	$effect(() => {
		$inputCount;
		wake();
	});
	let hidden = $derived(player.native && $idle && !!$nativeState && !$nativeState.paused && !$nativeState.ended && !$nativeState.buffering && !$playerStalled);

	// What the user asked for is shown at once: the player says where it stands four times a second,
	// and a held key or a drag asks faster than that. Its own report takes over when it agrees, or
	// after a moment when it never will (a seek lands on the nearest picture it can start from).
	const SETTLE_MS = 2000;
	const SEEK_STEP = 10;
	const VOLUME_STEP = 5;
	let sought = $state<number | null>(null);
	let wantedVolume = $state<number | null>(null);
	let soughtTimer: ReturnType<typeof setTimeout> | undefined;
	let volumeTimer: ReturnType<typeof setTimeout> | undefined;
	let duration = $derived($nativeState?.duration ?? 0);
	let position = $derived(sought ?? $nativeState?.position ?? 0);
	let volume = $derived(wantedVolume ?? Math.round($nativeState?.volume ?? 100));
	let paused = $derived($nativeState?.paused ?? false);
	let muted = $derived($nativeState?.muted ?? false);
	let progress = $derived(duration > 0 ? Math.min(100, (position / duration) * 100) : 0);
	$effect(() => {
		const reported = $nativeState;
		if (sought !== null && reported?.position != null && Math.abs(reported.position - sought) < 1) sought = null;
		if (wantedVolume !== null && reported?.volume != null && Math.round(reported.volume) === wantedVolume) wantedVolume = null;
	});
	onDestroy(() => {
		clearTimeout(hideTimer);
		clearTimeout(soughtTimer);
		clearTimeout(volumeTimer);
	});

	function seekTo(seconds: number): void {
		if (duration <= 0) return;
		sought = Math.max(0, Math.min(duration, seconds));
		seekPlayer(sought);
		clearTimeout(soughtTimer);
		soughtTimer = setTimeout(() => (sought = null), SETTLE_MS);
	}

	function seekBy(seconds: number): void {
		seekTo(position + seconds);
	}

	function setVolume(percent: number): void {
		wantedVolume = Math.round(Math.max(0, Math.min(100, percent)));
		setPlayer('volume', String(wantedVolume));
		clearTimeout(volumeTimer);
		volumeTimer = setTimeout(() => (wantedVolume = null), SETTLE_MS);
	}

	function setPaused(pause: boolean): void {
		setPlayer('pause', pause ? 'yes' : 'no');
	}

	// A click on the picture pauses and plays; the second click of a double one takes the first back
	// and switches full screen instead. The bars keep their own clicks.
	let pausedBeforeClick = false;
	function clickPicture(event: MouseEvent): void {
		if (!player.native || (event.target as Element).closest('.top, .bottom')) return;
		if (event.detail === 1) {
			pausedBeforeClick = paused;
			setPaused(!paused);
		} else if (event.detail === 2) {
			setPaused(pausedBeforeClick);
			toggleFullscreen();
		}
	}

	// Minutes alone while the file is under an hour, as players write it.
	function clock(seconds: number): string {
		const text = formatDuration(seconds);
		return duration < 3600 ? text.slice(3) : text;
	}

	// The time line: a click goes there, a drag asks along the way (not more often than the player can
	// follow) and its release is the click that ends it. The time under the pointer is shown above it.
	const DRAG_EVERY_MS = 120;
	let track = $state<HTMLElement>();
	let preview = $state<number | null>(null);
	let draggedAt = 0;
	function fractionAt(event: MouseEvent): number {
		const bar = (event.currentTarget as HTMLElement).getBoundingClientRect();
		return bar.width > 0 ? Math.max(0, Math.min(1, (event.clientX - bar.left) / bar.width)) : 0;
	}

	function seekToPointer(event: MouseEvent): void {
		seekTo(fractionAt(event) * duration);
	}

	function moveOverTrack(event: PointerEvent): void {
		preview = fractionAt(event);
		if (!(event.buttons & 1) || Date.now() - draggedAt < DRAG_EVERY_MS) return;
		draggedAt = Date.now();
		seekToPointer(event);
	}

	function holdPointer(event: PointerEvent): void {
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
	}

	// On the time line left and right move through the file instead of the selection.
	onMount(() => {
		if (!player.native) return undefined;
		return nav.controller.register({
			pos: SEEK,
			get el() {
				return track;
			},
			delegateMouse: false,
			onConfirm: () => setPaused(!paused),
			onNavigate: (action: NavAction) => {
				if (action !== 'left' && action !== 'right') return false;
				seekBy(action === 'left' ? -SEEK_STEP : SEEK_STEP);
				return true;
			},
		});
	});

	// The volume: its button mutes, up and down on it change the level, as does the wheel or a press on the level above it.
	let volumeIcon = $derived(muted ? '/img/volumeOff.svg' : volume === 0 ? '/img/volume0.svg' : volume <= 33 ? '/img/volume1.svg' : volume <= 66 ? '/img/volume2.svg' : '/img/volume3.svg');
	function volumeKeys(action: NavAction): boolean {
		if (action !== 'up' && action !== 'down') return false;
		setVolume(volume + (action === 'up' ? VOLUME_STEP : -VOLUME_STEP));
		return true;
	}

	function volumeToPointer(event: MouseEvent): void {
		const level = (event.currentTarget as HTMLElement).getBoundingClientRect();
		if (level.height > 0) setVolume(((level.bottom - event.clientY) / level.height) * 100);
	}

	function volumeByWheel(event: WheelEvent): void {
		event.preventDefault();
		setVolume(volume + (event.deltaY < 0 ? VOLUME_STEP : -VOLUME_STEP));
	}

	let audioTracks = $derived(($nativeState?.tracks ?? []).filter(item => item.type === 'audio'));
	let subtitleTracks = $derived(($nativeState?.tracks ?? []).filter(item => item.type === 'sub'));

	function selectedIndex(tracks: NativeTrack[]): number {
		return tracks.findIndex(item => item.selected);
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

	let waiting = $derived($playerStalled ? $t($playerPaused ? 'player.paused' : 'player.stalled') : player.native && (!$nativeState || $nativeState.buffering) ? $t('player.buffering') : null);
	let decoding = $derived(player.native && $nativeState?.hwdec ? ($nativeState.hwdec === 'no' ? $t('player.softwareDecoding') : $t('player.hardwareDecoding', { name: $nativeState.hwdec })) : null);

	// Set once the element has read the file's header: from then on it can play this format.
	let loaded = false;

	// The browser's element goes on where the file was left, and says where it is every few seconds.
	const SAVE_EVERY_S = 5;
	let savedAt = 0;
	function handleLoaded(event: Event): void {
		loaded = true;
		const resume = player.session.resume?.position;
		if (resume) (event.currentTarget as HTMLVideoElement).currentTime = savedAt = resume;
	}

	function handleTime(event: Event): void {
		const video = event.currentTarget as HTMLVideoElement;
		if (Math.abs(video.currentTime - savedAt) < SAVE_EVERY_S) return;
		savedAt = video.currentTime;
		void saveProgress(video.currentTime, video.duration);
	}

	// A format the element cannot decode means this browser does not play the file. Any error after
	// the header was read, or a network error, means the bytes stopped coming (the backend went
	// away, the session was cut off): a session gone after a restart answers 404, which the element
	// reports as an unsupported source, so the error code alone does not tell the two apart.
	function handleError(event: Event): void {
		const interrupted = loaded || (event.currentTarget as HTMLVideoElement).error?.code === MediaError.MEDIA_ERR_NETWORK;
		addNotification($t(interrupted ? 'player.interrupted' : 'player.cannotPlay', { name: player.title }), 'error');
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
		color: var(--secondary-foreground);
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

	/* In a browser the bar with the way back stands above the element, which brings its own controls. */
	video {
		order: 1;
		background-color: #000;
	}

	.top {
		display: flex;
		align-items: center;
		gap: 2vh;
		padding: 2vh 3vh 3vh 3vh;
		background-color: var(--secondary-background);
	}

	.heading {
		flex: 1;
		min-width: 0;
	}

	.title {
		font-size: 2.4vh;
		font-weight: bold;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.detail,
	.notice {
		font-size: 1.6vh;
		color: color-mix(in srgb, var(--secondary-foreground) 70%, transparent);
	}

	.detail {
		margin-top: 0.4vh;
	}

	.notice {
		white-space: nowrap;
	}

	/* Over the picture: the bars fade into it, and what is written on them keeps a dark edge. */
	.player.native .controls {
		position: absolute;
		inset: 0;
		display: flex;
		flex-direction: column;
		text-shadow: 0 0 0.8vh #000;
		transition: opacity 0.3s;
	}

	.player.native.idle .controls {
		opacity: 0;
		pointer-events: none;
	}

	.player.native .top {
		padding-bottom: 8vh;
		background: linear-gradient(to bottom, rgba(0, 0, 0, 0.8), transparent);
	}

	.middle {
		flex: 1;
		min-height: 0;
		display: flex;
		align-items: center;
		justify-content: center;
	}

	.waiting {
		display: flex;
		align-items: center;
		gap: 1.5vh;
		max-width: 80vw;
		padding: 1.5vh 2.5vh;
		border-radius: 2vh;
		font-size: 2vh;
		background-color: rgba(0, 0, 0, 0.7);
	}

	.bottom {
		padding: 9vh 3vh 4.5vh 3vh;
		background: linear-gradient(to top, rgba(0, 0, 0, 0.9), rgba(0, 0, 0, 0.55) 55%, transparent);
	}

	.seek {
		display: flex;
		align-items: center;
		gap: 2vh;
		font-size: 1.7vh;
		font-variant-numeric: tabular-nums;
	}

	/* The line is thin; what takes the pointer around it is not. */
	.track {
		position: relative;
		flex: 1;
		height: 3vh;
		touch-action: none;
	}

	.rail {
		position: absolute;
		border-radius: 1vh;
		background-color: color-mix(in srgb, var(--secondary-foreground) 30%, transparent);
		overflow: hidden;
	}

	.fill {
		background-color: var(--primary-foreground);
	}

	.thumb {
		position: absolute;
		width: 1.6vh;
		height: 1.6vh;
		border-radius: 50%;
		background-color: var(--primary-foreground);
		transition:
			transform 0.15s,
			box-shadow 0.15s;
	}

	.track .rail {
		left: 0;
		right: 0;
		top: 50%;
		height: 0.6vh;
		transform: translateY(-50%);
		transition: height 0.15s;
	}

	.track .fill {
		height: 100%;
	}

	.track .thumb {
		top: 50%;
		transform: translate(-50%, -50%) scale(0.6);
	}

	.track:hover .rail,
	.seek.selected .rail {
		height: 1vh;
	}

	.track:hover .thumb,
	.seek.selected .thumb {
		transform: translate(-50%, -50%) scale(1.3);
		box-shadow: 0 0 1.5vh var(--primary-foreground);
	}

	.bar {
		display: grid;
		grid-template-columns: 1fr auto 1fr;
		align-items: center;
		margin-top: 1vh;
	}

	.group {
		display: flex;
		align-items: center;
		gap: 1.5vh;
	}

	.group.end {
		justify-content: flex-end;
	}

	.control {
		position: relative;
		display: flex;
	}

	/* A round button shows its icon alone until it is selected or under the pointer; then it is the app's own button. */
	.control > :global(.button:not(.selected):not(:hover)) {
		background-color: transparent;
		border-color: transparent;
		backdrop-filter: none;
		opacity: 1;
	}

	.control > :global(.button:not(.selected):not(:hover) .icon-img) {
		background-color: var(--secondary-foreground) !important;
	}

	.control.primary > :global(.button:not(.selected):not(:hover)) {
		border-color: color-mix(in srgb, var(--secondary-foreground) 60%, transparent);
	}

	/* What an icon means, written under the button that is selected or under the pointer. */
	.caption {
		position: absolute;
		top: calc(100% + 0.7vh);
		left: 50%;
		transform: translateX(-50%);
		font-size: 1.5vh;
		white-space: nowrap;
		pointer-events: none;
		opacity: 0;
		transition: opacity 0.15s;
	}

	.control.selected > .caption {
		color: var(--primary-foreground);
	}

	.control.selected > .caption,
	.control:hover > .caption {
		opacity: 1;
	}

	/* At the edge of the window a caption keeps to its button's side instead of running out. */
	.control.start > .caption {
		left: 0;
		transform: none;
	}

	.control.end > .caption {
		left: auto;
		right: 0;
		transform: none;
	}

	/* The time under the pointer, above the line. */
	.at {
		position: absolute;
		bottom: calc(100% + 0.4vh);
		transform: translateX(-50%);
		padding: 0.5vh 1vh;
		border: 0.2vh solid var(--secondary-softer-background);
		border-radius: 1vh;
		text-shadow: none;
		background-color: var(--secondary-hard-background);
		pointer-events: none;
	}

	/* The level stands clear of the time line, above it. */
	.popover {
		position: absolute;
		bottom: calc(100% + 5.4vh);
		display: flex;
		flex-direction: column;
		border: 0.2vh solid var(--secondary-softer-background);
		text-shadow: none;
		background-color: var(--secondary-hard-background);
		left: 0;
		width: 6vh;
		box-sizing: border-box;
		align-items: center;
		gap: 1.2vh;
		padding: 1.4vh 0;
		border-radius: 3vh;
		font-size: 1.5vh;
		font-variant-numeric: tabular-nums;
		visibility: hidden;
		opacity: 0;
		transition:
			opacity 0.15s,
			visibility 0.15s;
	}

	/* The pointer crosses the gap between the button and the level without losing either. */
	.popover::after {
		content: '';
		position: absolute;
		top: 100%;
		left: 0;
		right: 0;
		height: 5.8vh;
	}

	.control.selected > .popover,
	.control:hover > .popover {
		visibility: visible;
		opacity: 1;
	}

	.level {
		position: relative;
		width: 4vh;
		height: 14vh;
		touch-action: none;
	}

	.level .rail {
		top: 0;
		bottom: 0;
		left: 50%;
		width: 0.6vh;
		transform: translateX(-50%);
		display: flex;
		align-items: flex-end;
	}

	.level .fill {
		width: 100%;
	}

	.level .thumb {
		left: 50%;
		transform: translate(-50%, 50%);
	}

	.level.muted .fill,
	.level.muted .thumb {
		background-color: var(--disabled-foreground);
	}

	@media (prefers-reduced-motion: reduce) {
		.player.native .controls,
		.rail,
		.thumb,
		.popover {
			transition: none;
		}
	}
</style>

<svelte:window onmousemove={wakeByMouse} onmousedown={wakeByMouse} ontouchstart={wake} />

{#snippet control(at: NavPos, icon: string, label: string, onConfirm: () => void, place: string = '', iconSize: string = '2.6vh')}
	{@const size = place === 'primary' ? '7.5vh' : '6vh'}
	<div class="control {place}" class:selected={nav.controller.isSelected(at)}>
		<Button {icon} alt={label} position={at} {onConfirm} width={size} height={size} padding="0" {iconSize} borderRadius="50%" />
		<div class="caption">{label}</div>
	</div>
{/snippet}

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -- the keyboard and a gamepad reach play and full screen through their buttons -->
<div class="player" class:native={player.native} class:idle={hidden} onclick={clickPicture}>
	{#if player.native}
		<div class="stage"></div>
	{:else}
		<!-- svelte-ignore a11y_media_has_caption -->
		<video src={player.url} controls autoplay onloadedmetadata={handleLoaded} ontimeupdate={handleTime} onerror={handleError}></video>
	{/if}
	<div class="controls">
		<div class="top">
			{@render control([0, ROW.top], '/img/back.svg', $t('common.back'), () => void closePlayer(), 'start')}
			<div class="heading">
				<div class="title">{player.title}</div>
				{#if decoding}
					<div class="detail">{decoding}</div>
				{/if}
			</div>
			{#if !player.native && waiting}
				<div class="notice">{waiting}</div>
			{/if}
			{#if player.session.temporary}
				<div class="notice">{$t('player.temporary')}</div>
				<Button icon="/img/download.svg" label={$t('player.keep')} position={[1, ROW.top]} onConfirm={() => void keepPlayedData()} height="6vh" padding="0 2.4vh" fontSize="1.8vh" borderRadius="3vh" />
			{/if}
		</div>
		{#if player.native}
			<div class="middle">
				{#if waiting}
					<div class="waiting"><Spinner size="3vh" />{waiting}</div>
				{/if}
			</div>
			<div class="bottom">
				<div class="seek" class:selected={nav.controller.isSelected(SEEK)}>
					<div class="time">{clock(position)}</div>
					<!-- svelte-ignore a11y_click_events_have_key_events -- the keys come through the navigation area -->
					<div class="track" bind:this={track} role="slider" tabindex="-1" aria-label={$t('player.timeline')} aria-valuemin={0} aria-valuemax={Math.round(duration)} aria-valuenow={Math.round(position)} aria-valuetext={clock(position)} onclick={seekToPointer} onpointerdown={holdPointer} onpointermove={moveOverTrack} onpointerleave={() => (preview = null)}>
						<div class="rail"><div class="fill" style:width="{progress}%"></div></div>
						<div class="thumb" style:left="{progress}%"></div>
						{#if preview !== null && duration > 0}
							<div class="at" style:left="{preview * 100}%">{clock(preview * duration)}</div>
						{/if}
					</div>
					<div class="time">{clock(duration)}</div>
				</div>
				<div class="bar">
					<div class="group">
						<!-- svelte-ignore a11y_no_static_element_interactions -- the wheel is one more way to what up and down do on the button -->
						<div class="control start" class:selected={nav.controller.isSelected(VOLUME)} onwheel={volumeByWheel}>
							<div class="popover">
								<div>{volume} %</div>
								<!-- svelte-ignore a11y_click_events_have_key_events -- the keys come through the button below -->
								<div class="level" class:muted role="slider" tabindex="-1" aria-label={$t('player.volume')} aria-orientation="vertical" aria-valuemin={0} aria-valuemax={100} aria-valuenow={volume} onclick={volumeToPointer} onpointerdown={holdPointer} onpointermove={event => event.buttons & 1 && volumeToPointer(event)}>
									<div class="rail"><div class="fill" style:height="{volume}%"></div></div>
									<div class="thumb" style:bottom="{volume}%"></div>
								</div>
							</div>
							<Button icon={volumeIcon} alt={muted ? $t('player.unmute') : $t('player.mute')} position={VOLUME} onConfirm={() => setPlayer('mute', muted ? 'no' : 'yes')} onNavigate={volumeKeys} width="6vh" height="6vh" padding="0" iconSize="2.6vh" borderRadius="50%" />
							<div class="caption">{muted ? $t('player.unmute') : $t('player.mute')}</div>
						</div>
					</div>
					<div class="group">
						{@render control([COLUMN.back, ROW.bar], '/img/skip-back.svg', $t('player.skipBack', { seconds: String(SEEK_STEP) }), () => seekBy(-SEEK_STEP), '', '3.4vh')}
						{@render control([COLUMN.play, ROW.bar], paused ? '/img/play.svg' : '/img/pause.svg', paused ? $t('player.play') : $t('player.pause'), () => setPaused(!paused), 'primary', '3vh')}
						{@render control([COLUMN.forward, ROW.bar], '/img/skip-forward.svg', $t('player.skipForward', { seconds: String(SEEK_STEP) }), () => seekBy(SEEK_STEP), '', '3.4vh')}
					</div>
					<div class="group end">
						{#if audioTracks.length > 1}
							{@render control([COLUMN.audio, ROW.bar], '/img/audio-track.svg', $t('player.audioTrack', { number: String(selectedIndex(audioTracks) + 1), count: String(audioTracks.length) }), nextAudio)}
						{/if}
						{#if subtitleTracks.length > 0}
							{@render control([COLUMN.subtitles, ROW.bar], '/img/subtitles.svg', selectedIndex(subtitleTracks) < 0 ? $t('player.subtitlesOff') : $t('player.subtitles', { number: String(selectedIndex(subtitleTracks) + 1), count: String(subtitleTracks.length) }), nextSubtitles)}
						{/if}
						{@render control([COLUMN.fullscreen, ROW.bar], '/img/fullscreen.svg', $t('player.fullscreen'), toggleFullscreen, 'end')}
					</div>
				</div>
			</div>
		{/if}
	</div>
</div>
