<script lang="ts">
	import { t, tt } from '../../scripts/language.ts';
	import { addNotification } from '../../scripts/notifications.ts';
	import { type Position } from '../../scripts/navigationLayout.ts';
	import { LAYOUT } from '../../scripts/navigationLayout.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import { createSubPage } from '../../scripts/subPage.svelte.ts';
	import { storagePath, storageTempPath, storageLISHPath, storageLISHnetPath, storageBackupPath, setStoragePath, setStorageTempPath, setStorageLISHPath, setStorageLISHnetPath, setStorageBackupPath, incomingPort, maxDownloadPeersPerLISH, maxUploadPeersPerLISH, maxDownloadSpeed, maxUploadSpeed, maxChunkSize, maxMessageSize, chunkWindowBytes, chunkInflightBudgetBytes, allowRelay, maxRelayReservations, useRelayClients, maxRelayClients, autoStartSharing, autoStartDownloading, autoErrorRecovery, autoConnectNewNetworks, mdnsEnabled, mdnsInterval, upnpEnabled, setIncomingPort, setMaxDownloadPeersPerLISH, setMaxUploadPeersPerLISH, setMaxDownloadSpeed, setMaxUploadSpeed, setMaxChunkSize, setMaxMessageSize, setChunkWindowLimits, chunkWindowLimitsError, setAllowRelay, setMaxRelayReservations, setUseRelayClients, setMaxRelayClients, setAutoStartSharing, setAutoStartDownloading, setAutoErrorRecovery, setAutoConnectNewNetworks, setMdnsEnabled, setMdnsInterval, setUpnpEnabled, catalogMaxEvents, catalogMaxBytes, setCatalogCap, settingsDefaults } from '../../scripts/settings.ts';
	import { normalizePath } from '../../scripts/utils.ts';
	import { parseBytes, formatBytes, parseRelayReservationLimit, DEFAULT_MAX_RELAY_RESERVATIONS } from '@shared';
	import ButtonBar from '../../components/Buttons/ButtonBar.svelte';
	import Button from '../../components/Buttons/Button.svelte';
	import Input from '../../components/Input/Input.svelte';
	import SwitchRow from '../../components/Switch/SwitchRow.svelte';
	import SettingsStorageBrowse from './SettingsStorageBrowse.svelte';
	interface Props {
		areaID: string;
		position?: Position | undefined;
		onBack?: (() => void) | undefined;
	}
	let { areaID, position = LAYOUT.content, onBack }: Props = $props();
	let browsingFor = $state<'storage' | 'temp' | 'lish' | 'lishnet' | 'backup' | null>(null);

	// Local state for inputs
	let storagePathValue = $state($storagePath);
	let tempPathValue = $state($storageTempPath);
	let lishPathValue = $state($storageLISHPath);
	let lishnetPathValue = $state($storageLISHnetPath);
	let backupPathValue = $state($storageBackupPath);
	let port = $state($incomingPort.toString());
	let downloadConnections = $state($maxDownloadPeersPerLISH.toString());
	let uploadConnections = $state($maxUploadPeersPerLISH.toString());
	let downloadSpeed = $state($maxDownloadSpeed.toString());
	let uploadSpeed = $state($maxUploadSpeed.toString());
	let chunkSizeLimit = $state(formatBytes($maxChunkSize));
	let messageSizeLimit = $state(formatBytes($maxMessageSize));
	let chunkWindow = $state(formatBytes($chunkWindowBytes));
	let chunkBudget = $state(formatBytes($chunkInflightBudgetBytes));
	let relay = $state($allowRelay);
	let relayReservations = $state($maxRelayReservations.toString());
	let useRelayClientsState = $state($useRelayClients);
	let relayClients = $state($maxRelayClients.toString());
	let autoStart = $state($autoStartSharing);
	let autoStartDl = $state($autoStartDownloading);
	let autoRecovery = $state($autoErrorRecovery);
	let autoConnectNetworks = $state($autoConnectNewNetworks);
	let mdns = $state($mdnsEnabled);
	// UI exposes the interval in whole seconds; backend stores it in milliseconds.
	let mdnsIntervalSec = $state(Math.round($mdnsInterval / 1000).toString());
	let upnp = $state($upnpEnabled);
	let catalogEvents = $state($catalogMaxEvents.toString());
	let catalogBytes = $state(formatBytes($catalogMaxBytes));

	// Browse functions
	function openBrowse(type: 'storage' | 'temp' | 'lish' | 'lishnet' | 'backup'): void {
		browsingFor = type;
		const labels = {
			storage: $t('settings.download.directoryDownload'),
			temp: $t('settings.download.directoryTemp'),
			lish: $t('settings.download.directoryLISH'),
			lishnet: $t('settings.download.directoryLISHnet'),
			backup: $t('settings.download.directoryBackup'),
		};
		browseSubPage.enter(labels[type]);
	}

	function handleBrowseSelect(path: string): void {
		const normalizedPath = normalizePath(path);
		if (browsingFor === 'storage') storagePathValue = normalizedPath;
		else if (browsingFor === 'temp') tempPathValue = normalizedPath;
		else if (browsingFor === 'lish') lishPathValue = normalizedPath;
		else if (browsingFor === 'lishnet') lishnetPathValue = normalizedPath;
		else if (browsingFor === 'backup') backupPathValue = normalizedPath;
		void browseSubPage.exit();
	}

	// Save functions
	function savePort(): void {
		setIncomingPort(parseInt(port) || 9090);
		port = $incomingPort.toString();
	}

	function saveDownloadConnections(): void {
		setMaxDownloadPeersPerLISH(parseInt(downloadConnections) || 0);
		downloadConnections = $maxDownloadPeersPerLISH.toString();
	}

	function saveUploadConnections(): void {
		setMaxUploadPeersPerLISH(parseInt(uploadConnections) || 0);
		uploadConnections = $maxUploadPeersPerLISH.toString();
	}

	function saveDownloadSpeed(): void {
		setMaxDownloadSpeed(parseInt(downloadSpeed) || 0);
		downloadSpeed = $maxDownloadSpeed.toString();
	}

	function saveUploadSpeed(): void {
		setMaxUploadSpeed(parseInt(uploadSpeed) || 0);
		uploadSpeed = $maxUploadSpeed.toString();
	}

	function parseSizeOrFallback(value: string, fallback: number): number {
		try {
			const bytes = parseBytes(value);
			if (bytes > 0) return bytes;
		} catch {
			// fall through
		}
		return fallback;
	}

	function saveChunkSizeLimit(): void {
		setMaxChunkSize(parseSizeOrFallback(chunkSizeLimit, $maxChunkSize));
		chunkSizeLimit = formatBytes($maxChunkSize);
	}

	function saveMessageSizeLimit(): void {
		setMaxMessageSize(parseSizeOrFallback(messageSizeLimit, $maxMessageSize));
		messageSizeLimit = formatBytes($maxMessageSize);
	}

	function parseSizeOrZero(value: string): number {
		try {
			return parseBytes(value);
		} catch {
			return 0;
		}
	}

	function saveChunkWindows(): void {
		void setChunkWindowLimits(parseSizeOrZero(chunkWindow), parseSizeOrZero(chunkBudget)).then(() => {
			chunkWindow = formatBytes($chunkWindowBytes);
			chunkBudget = formatBytes($chunkInflightBudgetBytes);
		});
	}

	function saveRelayReservations(): void {
		// An invalid entry keeps the last valid value and sends nothing.
		const limit = parseRelayReservationLimit(relayReservations);
		if (limit !== null) setMaxRelayReservations(limit);
		relayReservations = $maxRelayReservations.toString();
		setMaxRelayClients(parseInt(relayClients) || 5);
		relayClients = $maxRelayClients.toString();
	}

	function saveMdnsInterval(): void {
		const seconds = parseInt(mdnsIntervalSec);
		setMdnsInterval(Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 10000);
		mdnsIntervalSec = Math.round($mdnsInterval / 1000).toString();
	}

	function saveCatalogCap(): void {
		void setCatalogCap(parseInt(catalogEvents), parseSizeOrZero(catalogBytes)).then(() => {
			catalogEvents = $catalogMaxEvents.toString();
			catalogBytes = formatBytes($catalogMaxBytes);
		});
	}

	function saveAll(): void {
		setStoragePath(storagePathValue);
		setStorageTempPath(tempPathValue);
		setStorageLISHPath(lishPathValue);
		setStorageLISHnetPath(lishnetPathValue);
		setStorageBackupPath(backupPathValue);
		savePort();
		saveDownloadConnections();
		saveUploadConnections();
		saveDownloadSpeed();
		saveUploadSpeed();
		saveChunkSizeLimit();
		saveMessageSizeLimit();
		saveChunkWindows();
		saveRelayReservations();
		saveMdnsInterval();
		saveCatalogCap();
	}

	function handleSave(): void {
		// Stay on the page so the pair can be corrected rather than half saved.
		const windowError = chunkWindowLimitsError(parseSizeOrZero(chunkWindow), parseSizeOrZero(chunkBudget));
		if (windowError) {
			addNotification(tt(windowError), 'error');
			return;
		}
		saveAll();
		onBack?.();
	}

	function toggleAllowRelay(): void {
		relay = !relay;
		setAllowRelay(relay);
	}

	function toggleUseRelayClients(): void {
		useRelayClientsState = !useRelayClientsState;
		setUseRelayClients(useRelayClientsState);
	}

	function toggleAutoStart(): void {
		autoStart = !autoStart;
		setAutoStartSharing(autoStart);
	}

	function toggleAutoStartDl(): void {
		autoStartDl = !autoStartDl;
		setAutoStartDownloading(autoStartDl);
	}

	function toggleAutoRecovery(): void {
		autoRecovery = !autoRecovery;
		setAutoErrorRecovery(autoRecovery);
	}

	function toggleAutoConnectNetworks(): void {
		autoConnectNetworks = !autoConnectNetworks;
		setAutoConnectNewNetworks(autoConnectNetworks);
	}

	function toggleMdns(): void {
		mdns = !mdns;
		setMdnsEnabled(mdns);
	}

	function toggleUpnp(): void {
		upnp = !upnp;
		setUpnpEnabled(upnp);
	}

	// Reset functions
	function resetStoragePath(): void {
		storagePathValue = settingsDefaults?.storage?.downloadPath ?? '';
	}

	function resetTempPath(): void {
		tempPathValue = settingsDefaults?.storage?.tempPath ?? '';
	}

	function resetLISHPath(): void {
		lishPathValue = settingsDefaults?.storage?.lishPath ?? '';
	}

	function resetLISHnetPath(): void {
		lishnetPathValue = settingsDefaults?.storage?.lishnetPath ?? '';
	}

	function resetBackupPath(): void {
		backupPathValue = settingsDefaults?.storage?.backupPath ?? '';
	}

	function resetPort(): void {
		port = String(settingsDefaults?.network?.incomingPort ?? 0);
	}

	function resetDownloadConnections(): void {
		downloadConnections = String(settingsDefaults?.network?.maxDownloadPeersPerLISH ?? 0);
	}

	function resetUploadConnections(): void {
		uploadConnections = String(settingsDefaults?.network?.maxUploadPeersPerLISH ?? 0);
	}

	function resetDownloadSpeed(): void {
		downloadSpeed = String(settingsDefaults?.network?.maxDownloadSpeed ?? 0);
	}

	function resetUploadSpeed(): void {
		uploadSpeed = String(settingsDefaults?.network?.maxUploadSpeed ?? 0);
	}

	function resetChunkSizeLimit(): void {
		chunkSizeLimit = formatBytes(settingsDefaults?.network?.maxChunkSize ?? 0);
	}

	function resetMessageSizeLimit(): void {
		messageSizeLimit = formatBytes(settingsDefaults?.network?.maxMessageSize ?? 0);
	}

	function resetChunkWindow(): void {
		chunkWindow = formatBytes(settingsDefaults?.network?.chunkWindowBytes ?? 0);
	}

	function resetChunkBudget(): void {
		chunkBudget = formatBytes(settingsDefaults?.network?.chunkInflightBudgetBytes ?? 0);
	}

	function resetRelayReservations(): void {
		relayReservations = String(settingsDefaults?.network?.maxRelayReservations ?? DEFAULT_MAX_RELAY_RESERVATIONS);
	}

	function resetRelayClients(): void {
		relayClients = String(settingsDefaults?.network?.maxRelayClients ?? 5);
	}

	function resetMdnsInterval(): void {
		mdnsIntervalSec = String(Math.round((settingsDefaults?.network?.mdnsInterval ?? 10000) / 1000));
	}

	function resetCatalogEvents(): void {
		catalogEvents = String(settingsDefaults?.catalog?.maxEvents ?? $catalogMaxEvents);
	}

	function resetCatalogBytes(): void {
		catalogBytes = formatBytes(settingsDefaults?.catalog?.maxBytes ?? $catalogMaxBytes);
	}

	const navHandle = createNavArea(() => ({ areaID, position, onBack, activate: true }));
	const browseSubPage = createSubPage(navHandle, () => areaID);
</script>

<style>
	.settings {
		display: flex;
		flex-direction: column;
		align-items: center;
		height: 100%;
		padding: 2vh;
		box-sizing: border-box;
		gap: 1vh;
		overflow-y: auto;
	}

	.container {
		display: flex;
		flex-direction: column;
		gap: 1vh;
		width: 1000px;
		max-width: 100%;
	}

	.row {
		display: flex;
		gap: 1vh;
		align-items: flex-end;
	}
</style>

{#if browseSubPage.active && browsingFor}
	<SettingsStorageBrowse {areaID} {position} initialPath={browsingFor === 'storage' ? $storagePath : browsingFor === 'temp' ? $storageTempPath : browsingFor === 'lish' ? $storageLISHPath : browsingFor === 'lishnet' ? $storageLISHnetPath : $storageBackupPath} onSelect={handleBrowseSelect} onBack={() => void browseSubPage.exit()} />
{:else}
	<div class="settings">
		<div class="container">
			<!-- Storage paths -->
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={storagePathValue} label={$t('settings.download.directoryDownload')} position={[0, 0]} flex />
				<Button icon="/img/directory.svg" position={[1, 0]} onConfirm={() => openBrowse('storage')} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
				<Button icon="/img/restart.svg" position={[2, 0]} onConfirm={resetStoragePath} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={tempPathValue} label={$t('settings.download.directoryTemp')} position={[0, 1]} flex />
				<Button icon="/img/directory.svg" position={[1, 1]} onConfirm={() => openBrowse('temp')} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
				<Button icon="/img/restart.svg" position={[2, 1]} onConfirm={resetTempPath} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={lishPathValue} label={$t('settings.download.directoryLISH')} position={[0, 2]} flex />
				<Button icon="/img/directory.svg" position={[1, 2]} onConfirm={() => openBrowse('lish')} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
				<Button icon="/img/restart.svg" position={[2, 2]} onConfirm={resetLISHPath} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={lishnetPathValue} label={$t('settings.download.directoryLISHnet')} position={[0, 3]} flex />
				<Button icon="/img/directory.svg" position={[1, 3]} onConfirm={() => openBrowse('lishnet')} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
				<Button icon="/img/restart.svg" position={[2, 3]} onConfirm={resetLISHnetPath} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={backupPathValue} label={$t('settings.download.directoryBackup')} position={[0, 4]} flex />
				<Button icon="/img/directory.svg" position={[1, 4]} onConfirm={() => openBrowse('backup')} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
				<Button icon="/img/restart.svg" position={[2, 4]} onConfirm={resetBackupPath} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={port} label={$t('settings.download.incomingPort')} type="number" position={[0, 5]} flex />
				<Button icon="/img/restart.svg" position={[1, 5]} onConfirm={resetPort} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={downloadConnections} label={$t('settings.download.maxDownloadPeersPerLISH')} type="number" position={[0, 6]} flex />
				<Button icon="/img/restart.svg" position={[1, 6]} onConfirm={resetDownloadConnections} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={uploadConnections} label={$t('settings.download.maxUploadPeersPerLISH')} type="number" position={[0, 7]} flex />
				<Button icon="/img/restart.svg" position={[1, 7]} onConfirm={resetUploadConnections} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={downloadSpeed} label={$t('settings.download.maxDownloadSpeed')} type="number" min={0} position={[0, 8]} flex />
				<Button icon="/img/restart.svg" position={[1, 8]} onConfirm={resetDownloadSpeed} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={uploadSpeed} label={$t('settings.download.maxUploadSpeed')} type="number" min={0} position={[0, 9]} flex />
				<Button icon="/img/restart.svg" position={[1, 9]} onConfirm={resetUploadSpeed} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={chunkSizeLimit} label={$t('settings.download.maxChunkSize')} position={[0, 10]} flex />
				<Button icon="/img/restart.svg" position={[1, 10]} onConfirm={resetChunkSizeLimit} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={messageSizeLimit} label={$t('settings.download.maxMessageSize')} position={[0, 11]} flex />
				<Button icon="/img/restart.svg" position={[1, 11]} onConfirm={resetMessageSizeLimit} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={chunkWindow} label={$t('settings.download.chunkWindowBytes')} position={[0, 12]} flex />
				<Button icon="/img/restart.svg" position={[1, 12]} onConfirm={resetChunkWindow} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={chunkBudget} label={$t('settings.download.chunkInflightBudgetBytes')} position={[0, 13]} flex />
				<Button icon="/img/restart.svg" position={[1, 13]} onConfirm={resetChunkBudget} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div role="group" data-mouse-activate-area={areaID}>
				<SwitchRow label={$t('settings.download.allowRelay') + ':'} checked={relay} position={[0, 14]} onToggle={toggleAllowRelay} />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={relayReservations} label={$t('settings.download.maxRelayReservations')} type="number" position={[0, 15]} flex />
				<Button icon="/img/restart.svg" position={[1, 15]} onConfirm={resetRelayReservations} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div role="group" data-mouse-activate-area={areaID}>
				<SwitchRow label={$t('settings.download.useRelayClients') + ':'} checked={useRelayClientsState} position={[0, 16]} onToggle={toggleUseRelayClients} />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={relayClients} label={$t('settings.download.maxRelayClients')} type="number" position={[0, 17]} flex />
				<Button icon="/img/restart.svg" position={[1, 17]} onConfirm={resetRelayClients} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div role="group" data-mouse-activate-area={areaID}>
				<SwitchRow label={$t('settings.download.autoStartSharingDefault') + ':'} checked={autoStart} position={[0, 18]} onToggle={toggleAutoStart} />
			</div>
			<div role="group" data-mouse-activate-area={areaID}>
				<SwitchRow label={$t('settings.download.autoStartDownloadingDefault') + ':'} checked={autoStartDl} position={[0, 19]} onToggle={toggleAutoStartDl} />
			</div>
			<div role="group" data-mouse-activate-area={areaID}>
				<SwitchRow label={$t('settings.download.autoErrorRecovery') + ':'} checked={autoRecovery} position={[0, 20]} onToggle={toggleAutoRecovery} />
			</div>
			<div role="group" data-mouse-activate-area={areaID}>
				<SwitchRow label={$t('settings.download.autoConnectNewNetworks') + ':'} checked={autoConnectNetworks} position={[0, 21]} onToggle={toggleAutoConnectNetworks} />
			</div>
			<div role="group" data-mouse-activate-area={areaID}>
				<SwitchRow label={$t('settings.download.mdnsEnabled') + ':'} checked={mdns} position={[0, 22]} onToggle={toggleMdns} />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={mdnsIntervalSec} label={$t('settings.download.mdnsInterval')} type="number" min={1} position={[0, 23]} flex />
				<Button icon="/img/restart.svg" position={[1, 23]} onConfirm={resetMdnsInterval} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div role="group" data-mouse-activate-area={areaID}>
				<SwitchRow label={$t('settings.download.upnpEnabled') + ':'} checked={upnp} position={[0, 24]} onToggle={toggleUpnp} />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={catalogEvents} label={$t('settings.download.catalogMaxEvents')} type="number" min={1} position={[0, 25]} flex />
				<Button icon="/img/restart.svg" position={[1, 25]} onConfirm={resetCatalogEvents} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
			<div class="row" role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={catalogBytes} label={$t('settings.download.catalogMaxBytes')} position={[0, 26]} flex />
				<Button icon="/img/restart.svg" position={[1, 26]} onConfirm={resetCatalogBytes} padding="1vh" fontSize="4vh" borderRadius="1vh" width="6.6vh" height="6.6vh" />
			</div>
		</div>
		<ButtonBar justify="center" basePosition={[0, 27]}>
			<Button icon="/img/save.svg" label={$t('common.save')} onConfirm={handleSave} />
			<Button icon="/img/back.svg" label={$t('common.back')} onConfirm={onBack} />
		</ButtonBar>
	</div>
{/if}
