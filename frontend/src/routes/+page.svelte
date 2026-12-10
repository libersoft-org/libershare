<script lang="ts">
	import { onMount } from 'svelte';
	import { createNavigation, breadcrumbItems, setContentElement, confirmDialog, hideConfirmDialog, resetComponentNavigation } from '../scripts/navigation.ts';
	import { confirmDialogs } from '../scripts/menu.ts';
	import { productName } from '@shared';
	import { startInput } from '../scripts/input/input.ts';
	import { api } from '../scripts/api.ts';
	import { activateArea } from '../scripts/areas.ts';
	import { LAYOUT } from '../scripts/navigationLayout.ts';
	import { initAudio, play } from '../scripts/audio.ts';
	import { cursorVisible } from '../scripts/input/mouse.ts';
	import { cursorSize, cursorSizes, footerVisible, loadSettings } from '../scripts/settings.ts';
	import { connected, apiURL, backendConnectionStatus, setBackendToken } from '../scripts/ws-client.ts';
	import { initDownloads } from '../scripts/downloads.ts';
	import { initSystemStats } from '../scripts/systemStats.ts';
	import { initNetworkState } from '../scripts/networkState.ts';
	import { initRelayStats } from '../scripts/relayStats.ts';
	import { initNetworkEvents, subscribePeerCounts, refreshNodeInfo } from '../scripts/networks.ts';
	import { detectLocalFilesystem } from '../scripts/localFilesystem.ts';
	const { currentItems, currentComponent, currentTitle, currentOrientation, selectedID: selectedID, navigate, onBack: onBack } = createNavigation();
	import NotificationContainer from '../components/Notification/NotificationContainer.svelte';
	import Header from '../pages/Header/Header.svelte';
	import NavigationBreadcrumb from '../components/Breadcrumb/NavigationBreadcrumb.svelte';
	import Menu from '../components/Menu/Menu.svelte';
	import Footer from '../pages/Footer/Footer.svelte';
	import ConfirmDialog from '../components/Dialog/ConfirmDialog.svelte';
	import SplashWelcome from '../pages/Splash/SplashWelcome.svelte';
	import SplashExit from '../pages/Splash/SplashExit.svelte';
	let contentElement: HTMLElement = $state(null!);
	let cursorX = $state(0);
	let cursorY = $state(0);
	let cursorMoved = $state(false);
	let isTouchDevice = $state(false);
	let exitAction = $state<'restart' | 'shutdown' | 'quit' | null>(null);
	let cursorSizeValue = $derived(cursorSizes[$cursorSize]);

	function handleMouseMove(e: MouseEvent): void {
		if (isTouchDevice) return; // Ignore mouse events triggered by touch
		cursorX = e.clientX;
		cursorY = e.clientY;
		cursorMoved = true;
	}

	function handleTouchStart(): void {
		isTouchDevice = true;
		cursorMoved = false;
	}

	async function handleConfirm(): Promise<void> {
		if ($confirmDialog.action && $confirmDialog.action !== 'back') {
			const action = $confirmDialog.action as 'restart' | 'shutdown' | 'quit';
			hideConfirmDialog();
			exitAction = action;
			await play('exit');
			if ((window as any).__TAURI_INTERNALS__) {
				const { invoke } = (window as any).__TAURI_INTERNALS__;
				const tauriCommands: Record<string, string> = { quit: 'app_quit', restart: 'app_restart', shutdown: 'app_shutdown' };
				if (tauriCommands[action]) invoke(tauriCommands[action]);
			} else {
				const dialogConfig = $confirmDialogs[action];
				if (dialogConfig) api.call(dialogConfig.apiAction).catch(() => console.error(`[App] Action '${action}' is supported in native application only`));
			}
			return;
		}
		hideConfirmDialog();
	}

	function handleCancel(): void {
		hideConfirmDialog();
	}

	function handleBackendTokenSubmit(token: string): void {
		setBackendToken(token);
	}

	let peerCountsSubscribed = false;

	async function onConnected(): Promise<void> {
		try {
			await loadSettings(); //	Load settings immediately on connect to ensure they're available for the rest of the initialization
			await initDownloads(); // Load download list and subscribe to verify/list events
			await initNetworkEvents(); // Subscribe to LISH network join/leave events
			if (!peerCountsSubscribed) {
				peerCountsSubscribed = true;
				await subscribePeerCounts(); // Global peer-count subscription for Footer LISH widget (only once; reconnects handled internally)
			}
			initSystemStats(); // Subscribe to system stats (RAM, etc.)
			initNetworkState(); // Subscribe to host network state for the Footer connection widget + Settings
			initRelayStats(); // Subscribe to relay server stats
			refreshNodeInfo(); // Load own peerID for the Footer peer-ID widget
			detectLocalFilesystem(); // Detect if browser and backend share filesystem
			play('welcome'); //	Play welcome sound on connect
		} catch (error) {
			console.error('[App] Backend initialization error:', error);
		}
	}

	onMount(() => {
		// Initialize local systems (don't need backend)
		setContentElement(contentElement);
		startInput();
		activateArea('content');
		initAudio();
		// Call onConnected when backend connects
		const unsubscribe = connected.subscribe(isConnected => {
			if (isConnected) onConnected();
			// Without a backend the page content unmounts, and on reconnect the menu page starts again
			// from its first screen. A sub-page open at the drop (a running LISH creation, a file
			// browser) is gone, so its breadcrumb step and Back handler must go too.
			else resetComponentNavigation();
		});
		return unsubscribe;
	});
</script>

<style>
	.page {
		display: flex;
		flex-direction: column;
		height: 100dvh;
		overflow: hidden;
	}

	.content {
		flex: 1;
		overflow-y: auto;
		overflow-anchor: none;
		background-color: var(--secondary-hard-background);
	}
</style>

<svelte:head>
	<title>{productName}</title>
</svelte:head>
<svelte:window onmousemove={handleMouseMove} ontouchstart={handleTouchStart} />

{#if $cursorVisible && cursorMoved && !isTouchDevice}
	<img class="cursor" src="/img/cursor.svg" alt="" style="left: {cursorX}px; top: {cursorY}px; width: {cursorSizeValue}; height: {cursorSizeValue};" />
{/if}
{#if exitAction}
	<SplashExit action={exitAction} />
{:else if !$connected}
	<SplashWelcome url={apiURL} connectionStatus={$backendConnectionStatus} onTokenSubmit={handleBackendTokenSubmit} />
{:else}
	<div class="page">
		<Header areaID="header" position={LAYOUT.header} {onBack} />
		<NavigationBreadcrumb areaID="breadcrumb" position={LAYOUT.breadcrumb} items={$breadcrumbItems} {onBack} />
		<div class="content" data-content-scroll bind:this={contentElement}>
			{#if $confirmDialog.visible && $confirmDialog.action && $confirmDialog.action !== 'back'}
				{@const dialogConfig = $confirmDialogs[$confirmDialog.action as 'restart' | 'shutdown' | 'quit']}
				<ConfirmDialog title={dialogConfig.title ?? ''} message={dialogConfig.message ?? ''} confirmLabel={dialogConfig.confirmLabel} cancelLabel={dialogConfig.cancelLabel} position={LAYOUT.content} onConfirm={handleConfirm} onBack={handleCancel} />
			{:else if $currentComponent}
				{@const Component = $currentComponent.component}
				<Component areaID="content" title={$currentComponent.label ?? ''} items={$currentItems.map(i => ({ id: i.id, label: i.label ?? '', icon: i.icon, iconPosition: i.iconPosition, iconSize: i.iconSize, noColorFilter: i.noColorFilter, selected: i.selected?.() }))} orientation={$currentOrientation} selectedID={$selectedID} position={LAYOUT.content} onselect={navigate} {...$currentComponent.props} {onBack} />
			{:else}
				<Menu areaID="content" title={$currentTitle ?? ''} items={$currentItems.map(i => ({ id: i.id, label: i.label ?? '', icon: i.icon, iconPosition: i.iconPosition, iconSize: i.iconSize, noColorFilter: i.noColorFilter, selected: i.selected?.() }))} orientation={$currentOrientation} selectedID={$selectedID} position={LAYOUT.content} buttonWidth="25vh" onselect={navigate} {onBack} />
			{/if}
		</div>
		{#if $footerVisible}
			<Footer />
		{/if}
	</div>
	<NotificationContainer />
{/if}
