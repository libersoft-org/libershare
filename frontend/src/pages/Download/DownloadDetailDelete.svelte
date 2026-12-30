<script lang="ts">
	import { type Position } from '../../scripts/navigationLayout.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import { t, tt } from '../../scripts/language.ts';
	import { deleteDownload, setCurrentDetailLISHID, resetVerifyState } from '../../scripts/downloads.ts';
	import { addNotification } from '../../scripts/notifications.ts';
	import Dialog from '../../components/Dialog/Dialog.svelte';
	import ButtonBar from '../../components/Buttons/ButtonBar.svelte';
	import Button from '../../components/Buttons/Button.svelte';
	import Spinner from '../../components/Spinner/Spinner.svelte';
	interface Props {
		lishID: string;
		lishName?: string | undefined;
		position: Position;
		onResult: (deleteLISH: boolean, success: boolean) => void;
		onBack: () => void;
	}
	let { lishID, lishName, position, onResult, onBack }: Props = $props();
	const options = [
		{ label: $t('common.cancel'), icon: '/img/back.svg', deleteLISH: false, deleteData: false },
		{ label: $t('downloads.deleteDialog.lishOnly'), icon: '/img/del.svg', deleteLISH: true, deleteData: false },
		{ label: $t('downloads.deleteDialog.lishAndData'), icon: '/img/del.svg', deleteLISH: true, deleteData: true },
		{ label: $t('downloads.deleteDialog.dataOnly'), icon: '/img/del.svg', deleteLISH: false, deleteData: true },
	];
	let deleting = $state(false);

	async function handleConfirm(index: number): Promise<void> {
		const option = options[index];
		if (!option) return;
		if (!option.deleteLISH && !option.deleteData) {
			onBack();
			return;
		}
		deleting = true;
		const name = lishName || lishID;
		if (option.deleteLISH) setCurrentDetailLISHID(null);
		const { success, filesKept } = await deleteDownload(lishID, option.deleteLISH, option.deleteData);
		deleting = false;
		// Data-only delete leaves the LISH entry but wipes its files. The backend resets
		// verification and re-verifies, but until those events arrive the store still shows
		// the stale per-file progress (100%). Optimistically reset to 0 to match disk state.
		if (success && !option.deleteLISH && option.deleteData) resetVerifyState(lishID);
		if (success) {
			if (filesKept) addNotification(tt(option.deleteLISH ? 'downloads.lishDeletedFilesKept' : 'downloads.dataDeletedFilesKept', { name }), 'warning');
			else if (option.deleteLISH && option.deleteData) addNotification(tt('downloads.lishAndDataDeleted', { name }), 'warning');
			else if (option.deleteLISH) addNotification(tt('downloads.lishDeleted', { name }), 'warning');
			else addNotification(tt('downloads.dataDeleted', { name }), 'warning');
		}
		onResult(option.deleteLISH, success);
	}

	createNavArea(() => ({
		areaID: 'delete-dialog',
		position,
		activate: true,
		trap: true,
		onBack: (): void => {
			if (!deleting) onBack();
		},
	}));
</script>

<style>
	.delete-dialog {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 3vh;
	}

	.message {
		font-size: 2vh;
		text-align: center;
		line-height: 1.6;
	}

	.details {
		display: flex;
		flex-direction: column;
		align-items: center;
		font-size: 2vh;
		line-height: 1.6;
	}

	.highlight {
		color: var(--primary-foreground);
	}
</style>

<Dialog title={$t('common.delete')}>
	<div class="delete-dialog">
		{#if deleting}
			<Spinner size="8vh" />
		{:else}
			<div class="message">{$t('downloads.deleteDialog.message')}</div>
			<div class="details">
				<div>LISH ID: <span class="highlight">{lishID}</span></div>
				{#if lishName && lishName !== lishID}
					<div>{$t('common.name')}: <span class="highlight">{lishName}</span></div>
				{/if}
			</div>
			<ButtonBar justify="center" direction="column" basePosition={[0, 0]}>
				{#each options as option, index}
					<Button icon={option.icon} label={option.label} onConfirm={() => handleConfirm(index)} />
				{/each}
			</ButtonBar>
		{/if}
	</div>
</Dialog>
