<script lang="ts">
	import { onDestroy } from 'svelte';
	import { t } from '../../scripts/language.ts';
	import { type Position } from '../../scripts/navigationLayout.ts';
	import { LAYOUT } from '../../scripts/navigationLayout.ts';
	import { createNavArea, type NavPos } from '../../scripts/navArea.svelte.ts';
	import { autoStartOnBoot, showInTray, minimizeToTray, defaultMinifyJSON, defaultCompress, defaultCompressionAlgorithm, defaultSign, notificationTimeout, setAutoStartOnBoot, setShowInTray, setMinimizeToTray, setDefaultMinifyJSON, setDefaultCompress, setDefaultCompressionAlgorithm, setDefaultSign, setNotificationTimeout } from '../../scripts/settings.ts';
	import { type CompressionAlgorithm } from '@shared';
	import { updateCheck, setUpdateCheck } from '../../scripts/settings.ts';
	import { updateAvailable } from '../../scripts/updates.ts';
	import ButtonBar from '../../components/Buttons/ButtonBar.svelte';
	import Button from '../../components/Buttons/Button.svelte';
	import Input from '../../components/Input/Input.svelte';
	import SwitchRow from '../../components/Switch/SwitchRow.svelte';
	import CompressionAlgorithmRow from '../../components/Export/CompressionAlgorithmRow.svelte';
	interface Props {
		areaID: string;
		position?: Position | undefined;
		onBack?: (() => void) | undefined;
	}
	let { areaID, position = LAYOUT.content, onBack }: Props = $props();
	// Local state
	let autoStart = $state($autoStartOnBoot);
	let trayVisible = $state($showInTray);
	let trayMinimize = $state($minimizeToTray);
	let minifyJSON = $state($defaultMinifyJSON);
	let compress = $state($defaultCompress);
	let compressionAlgorithm = $state<CompressionAlgorithm>($defaultCompressionAlgorithm);
	let sign = $state($defaultSign);
	let timeout = $state($notificationTimeout.toString());
	let updateChoice = $state<boolean | null>(null);
	/** The values are on their way to the server and the page closes after its answer, so nothing may change until then. */
	let saving = $state(false);
	let left = false;
	onDestroy(() => (left = true));

	function toggleAutoStart(): void {
		autoStart = !autoStart;
	}

	function toggleShowInTray(): void {
		trayVisible = !trayVisible;
		if (!trayVisible) trayMinimize = false;
	}

	function toggleMinimizeToTray(): void {
		trayMinimize = !trayMinimize;
	}

	function toggleMinifyJSON(): void {
		minifyJSON = !minifyJSON;
	}

	function toggleCompress(): void {
		compress = !compress;
	}

	async function saveSettings(): Promise<void> {
		if (saving) return;
		setAutoStartOnBoot(autoStart);
		setShowInTray(trayVisible);
		setMinimizeToTray(trayMinimize);
		setDefaultMinifyJSON(minifyJSON);
		setDefaultCompress(compress);
		setDefaultCompressionAlgorithm(compressionAlgorithm);
		setDefaultSign(sign);
		setNotificationTimeout(parseInt(timeout) || 0);
		timeout = $notificationTimeout.toString();
		if (updateChoice !== null && updateChoice !== $updateCheck && $updateAvailable) {
			saving = true;
			const saved = await setUpdateCheck(updateChoice);
			saving = false;
			// The header and the breadcrumb stay usable while the server answers.
			if (left) return;
			if (!saved) {
				updateChoice = null;
				return;
			}
		}
		onBack?.();
	}

	// Reactive positions accounting for the hidden minimizeToTray row
	let minifyPos = $derived<NavPos>([0, trayVisible ? 3 : 2]);
	let compressPos = $derived<NavPos>([0, trayVisible ? 4 : 3]);
	let algorithmRow = $derived(trayVisible ? 5 : 4);
	let signPos = $derived<NavPos>([0, algorithmRow + 1]);
	let timeoutPos = $derived<NavPos>([0, algorithmRow + 2]);
	let buttonsY = $derived(algorithmRow + 4);

	createNavArea(() => ({
		areaID,
		position,
		onBack: () => {
			if (!saving) onBack?.();
		},
		activate: true,
	}));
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
</style>

<div class="settings">
	<div class="container">
		<div role="group" data-mouse-activate-area={areaID}>
			<SwitchRow label={$t('settings.system.autoStartOnBoot') + ':'} checked={autoStart} disabled={saving} position={[0, 0]} onToggle={toggleAutoStart} />
		</div>
		<div role="group" data-mouse-activate-area={areaID}>
			<SwitchRow label={$t('settings.system.showInTray') + ':'} checked={trayVisible} disabled={saving} position={[0, 1]} onToggle={toggleShowInTray} />
		</div>
		{#if trayVisible}
			<div role="group" data-mouse-activate-area={areaID}>
				<SwitchRow label={$t('settings.system.minimizeToTray') + ':'} checked={trayMinimize} disabled={saving} position={[0, 2]} onToggle={toggleMinimizeToTray} />
			</div>
		{/if}
		<div role="group" data-mouse-activate-area={areaID}>
			<SwitchRow label={$t('settings.system.defaultMinifyJSON') + ':'} checked={minifyJSON} disabled={saving} position={minifyPos} onToggle={toggleMinifyJSON} />
		</div>
		<div role="group" data-mouse-activate-area={areaID}>
			<SwitchRow label={$t('settings.system.defaultCompress') + ':'} checked={compress} disabled={saving} position={compressPos} onToggle={toggleCompress} />
		</div>
		<div role="group" data-mouse-activate-area={areaID}>
			<CompressionAlgorithmRow label={$t('settings.system.defaultCompressionAlgorithm')} value={compressionAlgorithm} row={algorithmRow} disabled={saving} onSelect={algorithm => (compressionAlgorithm = algorithm)} />
		</div>
		<div role="group" data-mouse-activate-area={areaID}>
			<SwitchRow label={$t('settings.system.defaultSign') + ':'} checked={sign} disabled={saving} position={signPos} onToggle={() => (sign = !sign)} />
		</div>
		<div role="group" data-mouse-activate-area={areaID}>
			<Input bind:value={timeout} label={$t('settings.system.notificationTimeout')} type="number" disabled={saving} position={timeoutPos} flex />
		</div>
		<div role="group" data-mouse-activate-area={areaID}>
			<SwitchRow label={$t('updates.automatic')} checked={updateChoice ?? $updateCheck ?? false} disabled={saving || !$updateAvailable || $updateCheck === null} position={[0, algorithmRow + 3]} onToggle={() => (updateChoice = !(updateChoice ?? $updateCheck))}>
				{$t($updateAvailable ? 'updates.privacy' : 'updates.unavailable')}
			</SwitchRow>
		</div>
	</div>
	<ButtonBar justify="center">
		<Button icon="/img/save.svg" label={$t('common.save')} disabled={saving} position={[0, buttonsY]} onConfirm={saveSettings} />
		<Button icon="/img/back.svg" label={$t('common.back')} disabled={saving} position={[1, buttonsY]} onConfirm={onBack} />
	</ButtonBar>
</div>
