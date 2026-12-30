<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { get } from 'svelte/store';
	import { t } from '../../scripts/language.ts';
	import { activateArea, activeArea } from '../../scripts/areas.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import { LAYOUT } from '../../scripts/navigationLayout.ts';
	import { downloads, transfersLoaded, transferStats } from '../../scripts/downloads.ts';
	import { formatSize } from '../../scripts/utils.ts';
	import { connected } from '../../scripts/ws-client.ts';
	import { productName, productVersion } from '@shared';
	import { desktopUpdate, dismissUpdate, installUpdate, installing, matchedBackend, recoverUpdate, updateDialog, openRelease, releaseAddress, checkingError } from '../../scripts/updates.ts';
	import Dialog from './Dialog.svelte';
	import Button from '../Buttons/Button.svelte';
	import ButtonBar from '../Buttons/ButtonBar.svelte';

	const areaID = 'update-dialog';
	let previous = get(activeArea);
	createNavArea(() => ({ areaID, position: LAYOUT.content, activate: true, trap: true, onBack: () => answer(dismissUpdate) }));
	const TYPING_PAUSE_MS = 1000;
	const SETTLE_MS = 500;
	let answerable = 0;
	// Buttons of the next step take the place of the previous ones. The second half of a double click or
	// a press meant for the page below must not answer them.
	function answer(action: () => void): void {
		if (performance.now() >= answerable) action();
	}
	// Everything that decides which buttons are shown. The download counter changes too often to count.
	let shown = $derived([$updateDialog, $desktopUpdate?.error, $matchedBackend && $connected].join());
	$effect.pre(() => {
		void shown;
		answerable = performance.now() + SETTLE_MS;
	});
	$effect.pre(() => {
		void $updateDialog;
		releaseAddress.set(null);
	});
	let overlay: HTMLElement | undefined = $state();
	let field: HTMLInputElement | HTMLTextAreaElement | undefined;
	let typed = 0;
	// The dialog can open in the middle of a word. A space or Enter meant for the text must not answer it,
	// and Backspace never does, because it is how people keep correcting the text.
	function ignoreTyping(event: KeyboardEvent): void {
		const typing = performance.now() - typed < TYPING_PAUSE_MS;
		if (typing) typed = performance.now();
		else if (event.key !== 'Backspace') return;
		event.preventDefault();
		event.stopImmediatePropagation();
	}
	// The buttons are not tab stops, so Tab would only reach the covered fields below.
	function keepFocus(event: KeyboardEvent): void {
		if (event.key === 'Tab') event.preventDefault();
	}
	onMount(() => {
		const focused = document.activeElement;
		// Anything below that kept the focus would still answer keys, for example a switch to Enter. A
		// screen reader also reads the dialog only when the focus moves into it.
		if (overlay) overlay.focus({ preventScroll: true });
		else if (focused instanceof HTMLElement) focused.blur();
		if (focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement) {
			field = focused;
			typed = performance.now();
			window.addEventListener('keydown', ignoreTyping, true);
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
			window.removeEventListener('keydown', ignoreTyping, true);
		};
	});
	onDestroy(() => {
		const area = previous;
		queueMicrotask(() => {
			if (area) activateArea(area);
			// The user goes on writing where the dialog interrupted.
			if (field?.isConnected && document.activeElement === document.body) field.focus();
		});
	});
	let busy = $derived($transferStats.downloadPeers > 0 || $transferStats.uploadPeers > 0 || $downloads.some(d => d.verification || ['downloading', 'uploading', 'downloading-uploading', 'moving', 'allocating', 'verifying'].includes(d.status) || (d.status === 'retrying' && d.downloadEnabled)));
</script>

<style>
	.overlay {
		position: fixed;
		inset: 0;
		z-index: 3000;
		background-color: rgb(0 0 0 / 65%);
		outline: none;
	}
	.update,
	.messages {
		display: flex;
		flex-direction: column;
		gap: 2vh;
	}
	.update {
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
	.address {
		overflow-wrap: anywhere;
		user-select: text;
	}
	progress {
		width: 100%;
		accent-color: var(--primary-foreground);
	}
</style>

<svelte:window onkeydowncapture={keepFocus} />

{#if $desktopUpdate}
	{@const update = $desktopUpdate}
	<div bind:this={overlay} class="overlay" role="dialog" aria-modal="true" aria-label={$t('updates.title', { productName })} aria-describedby="update-messages" tabindex="-1">
		<Dialog title={$t('updates.title', { productName })}>
			<div class="update">
				<!-- Only the messages. A screen reader would also read out every change of the download counter. -->
				<div class="messages" id="update-messages" aria-live="polite">
					{#if $updateDialog === 'recovery'}
						{#if update.error === 'install'}
							<div>{$t('updates.notInstalled', { version: update.expectedVersion ?? '', current: productVersion })}</div>
							{#if update.reason}<div class="notes">{$t('updates.reason', { reason: update.reason })}</div>{/if}
						{:else}
							<div>{$t('updates.recovery', { version: update.expectedVersion ?? '' })}</div>
						{/if}
						{#if $checkingError}<div>{$t('updates.installError')}</div>{/if}
					{:else if $updateDialog === 'error'}
						<div>{$t('updates.installError')}</div>
					{:else if $updateDialog === 'progress'}
						<div>{$t('updates.' + update.state)}</div>
						{#if update.state === 'installing'}<div>{$t('updates.permission')}</div>{/if}
						{#if update.quitting}<strong>{$t('updates.quitting')}</strong>{/if}
					{:else if update.offerId}
						<strong>{$t('updates.client', { version: update.latestVersion ?? '' })}</strong>
						{#if update.notes}<div class="notes">{update.notes}</div>{/if}
						<div>{$t('updates.restart')}</div>
						{#if update.manualStart}<div>{$t('updates.manualStart')}</div>{/if}
						{#if busy}<strong>{$t('updates.transfers')}</strong>{:else if !$transfersLoaded}<strong>{$t('updates.transfersUnknown')}</strong>{/if}
					{/if}
					{#if $releaseAddress}<div class="address">{$t('updates.releaseAddress')} {$releaseAddress}</div>{/if}
				</div>
				{#if $updateDialog === 'recovery'}
					<ButtonBar justify="center">
						{#if $matchedBackend && $connected}
							<Button label={$t('updates.continue')} position={[0, 0]} onConfirm={() => answer(dismissUpdate)} />
						{/if}
						{#if update.error !== 'install'}
							<Button label={$t('updates.retry')} icon="/img/restart.svg" position={[1, 0]} onConfirm={() => answer(() => recoverUpdate('retry'))} />
						{/if}
						<Button label={$t('updates.release')} icon="/img/online.svg" position={[2, 0]} onConfirm={() => answer(openRelease)} />
						<Button label={$t('exit.quitApplication.title')} icon="/img/exit.svg" position={[3, 0]} onConfirm={() => answer(() => recoverUpdate('quit'))} />
					</ButtonBar>
				{:else if $updateDialog === 'error'}
					<ButtonBar justify="center">
						<Button label={$t('common.ok')} position={[0, 0]} onConfirm={() => answer(dismissUpdate)} />
						<Button label={$t('updates.release')} icon="/img/online.svg" position={[1, 0]} onConfirm={() => answer(openRelease)} />
					</ButtonBar>
				{:else if $updateDialog === 'progress'}
					{#if update.state === 'downloading'}
						<progress value={update.total ? update.received : undefined} max={update.total || 1}></progress>
						<div>{formatSize(update.received)}{update.total ? ' / ' + formatSize(update.total) : ''}</div>
					{/if}
					{#if update.offerId && (update.state === 'downloading' || update.state === 'verifying')}
						<Button label={$t('common.cancel')} icon="/img/cross.svg" position={[0, 0]} onConfirm={() => answer(dismissUpdate)} />
					{/if}
				{:else if update.offerId}
					{@const id = update.offerId}
					<ButtonBar justify="center">
						<Button label={$t('updates.later')} position={[0, 0]} disabled={$installing} onConfirm={() => answer(dismissUpdate)} />
						<Button label={$t('updates.install')} icon="/img/download.svg" position={[1, 0]} disabled={$installing} onConfirm={() => answer(() => installUpdate(id))} />
					</ButtonBar>
				{/if}
			</div>
		</Dialog>
	</div>
{/if}
