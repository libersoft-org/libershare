<script lang="ts">
	import { productName, productVersion, productGithub, productWebsite } from '@shared';
	import { isNewerVersion, isReleaseVersion, productRelease } from '@shared/updates.ts';
	import { updateTargets } from '@shared/watch-updates.ts';
	import { desktopUpdate, webUpdate, updateAvailable, checking, checkingError, checkNow, dismissedVersion, openRelease } from '../../scripts/updates.ts';
	import { buildDate, commitHash } from '../../scripts/app.ts';
	import { t } from '../../scripts/language.ts';
	import { LAYOUT, type Position } from '../../scripts/navigationLayout.ts';
	import { openExternalURL } from '../../scripts/utils.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import Dialog from '../../components/Dialog/Dialog.svelte';
	import ButtonBar from '../../components/Buttons/ButtonBar.svelte';
	import Button from '../../components/Buttons/Button.svelte';
	interface Props {
		areaID: string;
		position?: Position | undefined;
		onBack?: (() => void) | undefined;
	}
	let { areaID, position = LAYOUT.content, onBack }: Props = $props();
	let status = $derived($desktopUpdate ?? $webUpdate);
	let latest = $derived(status?.state === 'ok' && !$checkingError && isReleaseVersion(status.latestVersion) ? status.latestVersion : null);
	let targets = $derived($webUpdate ? updateTargets($webUpdate, productRelease ? productVersion : null) : []);
	let newer = $derived($desktopUpdate && latest && isNewerVersion(latest, productVersion));
	let canInstall = $derived(newer && $desktopUpdate?.state === 'ok' && $desktopUpdate.mode === 'install' && $desktopUpdate.offerId);
	let checkActive = $derived($checking || status?.state === 'checking');

	createNavArea(() => ({
		areaID,
		position,
		activate: true,
		trap: true,
		initialPosition: [0, 2],
		onBack,
	}));
</script>

<style>
	.build {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 1vh;
		font-size: 2vh;
		width: min(74vh, 85vw);
		text-align: center;
		overflow-wrap: anywhere;
	}

	.build .row {
		display: flex;
		gap: 1vh;
	}

	.build .row .label {
		color: var(--disabled-foreground);
	}

	.value {
		min-width: 0;
	}

	.update-actions {
		max-width: 100%;
		margin-top: 1vh;
	}

	.links {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 1vh;
		margin-top: 2vh;
	}
</style>

<Dialog title={productName}>
	<div class="build">
		<div class="row">
			<span class="label">{$t('common.version')}:</span>
			<span class="value">{productVersion}</span>
		</div>
		<div class="row">
			<span class="label">{$t('about.buildDate')}:</span>
			<span class="value">{buildDate}</span>
		</div>
		<div class="row">
			<span class="label">{$t('about.commit')}:</span>
			<span class="value">{commitHash}</span>
		</div>
		{#if $webUpdate}
			<div>{$t('updates.serverVersion', { version: $webUpdate.serverVersion })}</div>
		{/if}
		{#if latest}
			<div>{$t('updates.latest', { version: latest })}</div>
		{/if}
		{#if status?.checkedAt != null}
			<div>{$t('updates.checked', { time: new Date(status.checkedAt).toLocaleString() })}</div>
		{/if}
		<div aria-live="polite">
			{#if checkActive}
				{$t('updates.checking')}
			{:else if $checkingError || status?.state === 'error'}
				{$t($desktopUpdate?.installFailed && !$checkingError ? 'updates.installError' : 'updates.checkFailed')}
			{:else if !$updateAvailable}
				{$t('updates.unavailable')}
			{:else if status?.state === 'disabled'}
				{$t('updates.disabled')}
			{:else if status?.state === 'ok' && latest}
				{#if newer && !canInstall}
					{$t($desktopUpdate?.mode === 'install' ? 'updates.refresh' : $desktopUpdate?.misplaced ? 'updates.misplaced' : 'updates.manual')}
				{:else if targets.length}
					{#each targets as target}
						<div>{$t('updates.' + target, { version: latest })}</div>
					{/each}
					{$t('updates.admin')}
				{:else if !newer}
					{$t('updates.current')}
				{/if}
			{/if}
		</div>
		{#if $updateAvailable}
			<div class="update-actions">
				<ButtonBar justify="center">
					<Button label={$t('updates.check')} disabled={checkActive} position={[0, -1]} onConfirm={checkNow} />
					{#if canInstall}
						<Button label={$t('updates.review')} position={[1, -1]} onConfirm={() => dismissedVersion.set(null)} />
					{/if}
					{#if latest && (newer || targets.length)}
						<Button label={$t('updates.release')} position={[2, -1]} onConfirm={openRelease} />
					{/if}
				</ButtonBar>
			</div>
		{/if}
	</div>
	<div class="links">
		<ButtonBar direction="column" gap="1vh" basePosition={[0, 0]}>
			<Button icon="/img/github.svg" label={$t('about.githubPage')} padding="1vh" width="20vh" fontSize="1.4vh" borderRadius="1vh" onConfirm={() => openExternalURL(productGithub)} />
			<Button icon="/img/online.svg" label={$t('about.officialWebsite')} padding="1vh" width="20vh" fontSize="1.4vh" borderRadius="1vh" onConfirm={() => openExternalURL(productWebsite)} />
			<Button icon="/img/check.svg" label={$t('common.ok')} width="20vh" onConfirm={onBack} />
		</ButtonBar>
	</div>
</Dialog>
