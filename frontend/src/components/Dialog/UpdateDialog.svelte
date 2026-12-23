<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { get } from 'svelte/store';
	import { t } from '../../scripts/language.ts';
	import { activateArea, activeArea } from '../../scripts/areas.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import { LAYOUT } from '../../scripts/navigationLayout.ts';
	import { downloads, transferStats } from '../../scripts/downloads.ts';
	import { formatSize } from '../../scripts/utils.ts';
	import { connected } from '../../scripts/ws-client.ts';
	import { productVersion } from '@shared';
	import { desktopUpdate, dismissUpdate, installUpdate, installing, matchedBackend, recoverUpdate, updateDialog, openRelease, checkingError } from '../../scripts/updates.ts';
	import Dialog from './Dialog.svelte';
	import Button from '../Buttons/Button.svelte';
	import ButtonBar from '../Buttons/ButtonBar.svelte';

	const areaID = 'update-dialog';
	let previous = get(activeArea);
	createNavArea(() => ({ areaID, position: LAYOUT.content, activate: true, trap: true, onBack: dismissUpdate }));
	const typingPause = 1000;
	let typing: ReturnType<typeof setTimeout> | undefined;
	// The dialog can open in the middle of a word. A space or Enter meant for the text must not answer it.
	function ignoreTyping(event?: KeyboardEvent): void {
		event?.preventDefault();
		event?.stopImmediatePropagation();
		clearTimeout(typing);
		typing = setTimeout(acceptKeys, typingPause);
	}
	function acceptKeys(): void {
		clearTimeout(typing);
		window.removeEventListener('keydown', ignoreTyping, true);
	}
	onMount(() => {
		const field = document.activeElement;
		if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
			field.blur();
			window.addEventListener('keydown', ignoreTyping, true);
			ignoreTyping();
		}
		// A page that mounts or finishes loading under the dialog activates itself. Take the input back
		// and leave it to that page once the dialog closes.
		const release = activeArea.subscribe(area => {
			if (area === areaID) return;
			if (area) previous = area;
			activateArea(areaID);
		});
		return () => {
			release();
			acceptKeys();
		};
	});
	onDestroy(() => {
		const area = previous;
		if (area) queueMicrotask(() => activateArea(area));
	});
	let busy = $derived($transferStats.downloadPeers > 0 || $transferStats.uploadPeers > 0 || $downloads.some(d => ['downloading', 'uploading', 'downloading-uploading', 'moving', 'allocating', 'verifying'].includes(d.status)));
</script>

<style>
	.overlay {
		position: fixed;
		inset: 0;
		z-index: 3000;
		background-color: rgb(0 0 0 / 65%);
	}
	.update {
		display: flex;
		flex-direction: column;
		gap: 2vh;
		width: min(72vh, 85vw);
		font-size: 2vh;
		line-height: 1.45;
		text-align: center;
	}
	.notes {
		max-height: 32vh;
		overflow-y: auto;
		overflow-wrap: anywhere;
		white-space: pre-wrap;
		text-align: left;
	}
	progress {
		width: 100%;
		accent-color: var(--primary-foreground);
	}
</style>

{#if $desktopUpdate}
	{@const update = $desktopUpdate}
	<div class="overlay" role="dialog" aria-modal="true" aria-label={$t('updates.title')}>
		<Dialog title={$t('updates.title')}>
			<div class="update" aria-live="polite">
				{#if $updateDialog === 'recovery'}
					{#if update.error === 'install'}
						<div>{$t('updates.notInstalled', { version: update.expectedVersion ?? '', current: productVersion })}</div>
						{#if update.reason}<div class="notes">{$t('updates.reason', { reason: update.reason })}</div>{/if}
					{:else}
						<div>{$t('updates.recovery', { version: update.expectedVersion ?? '' })}</div>
					{/if}
					{#if $checkingError}<div>{$t('updates.installError')}</div>{/if}
					<ButtonBar justify="center">
						{#if $matchedBackend && $connected}
							<Button label={$t('updates.continue')} position={[0, 0]} onConfirm={dismissUpdate} />
						{/if}
						{#if update.error !== 'install'}
							<Button label={$t('updates.retry')} icon="/img/restart.svg" position={[1, 0]} onConfirm={() => recoverUpdate('retry')} />
						{/if}
						<Button label={$t('updates.release')} icon="/img/online.svg" position={[2, 0]} onConfirm={openRelease} />
						<Button label={$t('exit.quitApplication.title')} icon="/img/exit.svg" position={[3, 0]} onConfirm={() => recoverUpdate('quit')} />
					</ButtonBar>
				{:else if $updateDialog === 'error'}
					<div>{$t('updates.installError')}</div>
					<ButtonBar justify="center">
						<Button label={$t('common.ok')} position={[0, 0]} onConfirm={dismissUpdate} />
						<Button label={$t('updates.release')} icon="/img/online.svg" position={[1, 0]} onConfirm={openRelease} />
					</ButtonBar>
				{:else if $updateDialog === 'progress'}
					<div>{$t('updates.' + update.state)}</div>
					{#if update.state === 'downloading'}
						<progress value={update.total ? update.received : undefined} max={update.total || 1}></progress>
						<div>{formatSize(update.received)}{update.total ? ' / ' + formatSize(update.total) : ''}</div>
					{/if}
					{#if update.state === 'installing'}<div>{$t('updates.permission')}</div>{/if}
					{#if update.quitting}<strong>{$t('updates.quitting')}</strong>{/if}
					{#if update.offerId && (update.state === 'downloading' || update.state === 'verifying')}
						<Button label={$t('common.cancel')} icon="/img/cross.svg" position={[0, 0]} onConfirm={dismissUpdate} />
					{/if}
				{:else if update.offerId}
					{@const id = update.offerId}
					<strong>{$t('updates.client', { version: update.latestVersion ?? '' })}</strong>
					{#if update.notes}<div class="notes">{update.notes}</div>{/if}
					<div>{$t('updates.restart')}</div>
					{#if busy}<strong>{$t('updates.transfers')}</strong>{/if}
					<ButtonBar justify="center">
						<Button label={$t('updates.later')} position={[0, 0]} disabled={$installing} onConfirm={dismissUpdate} />
						<Button label={$t('updates.install')} icon="/img/download.svg" position={[1, 0]} disabled={$installing} onConfirm={() => installUpdate(id)} />
					</ButtonBar>
				{/if}
			</div>
		</Dialog>
	</div>
{/if}
