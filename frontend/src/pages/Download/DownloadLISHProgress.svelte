<script lang="ts">
	import { eachProgress } from '@shared';
	import { onDestroy } from 'svelte';
	import { t, translateError } from '../../scripts/language.ts';
	import { type Position } from '../../scripts/navigationLayout.ts';
	import { CONTENT_POSITIONS } from '../../scripts/navigationLayout.ts';
	import { api } from '../../scripts/api.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import Alert from '../../components/Alert/Alert.svelte';
	import ProgressBar from '../../components/ProgressBar/ProgressBar.svelte';
	import ButtonBar from '../../components/Buttons/ButtonBar.svelte';
	import Button from '../../components/Buttons/Button.svelte';
	import Table from '../../components/Table/Table.svelte';
	import TableHeader from '../../components/Table/TableHeader.svelte';
	import TableRow from '../../components/Table/TableRow.svelte';
	import TableCell from '../../components/Table/TableCell.svelte';

	interface FileProgress {
		path: string;
		size: number;
		chunks: number;
		currentChunk: number;
		done: boolean;
	}

	interface ProgressEvent {
		type: 'file-list' | 'file-start' | 'chunk' | 'file';
		path?: string;
		current?: number;
		total?: number;
		size?: number;
		chunks?: number;
		files?: { path: string; size: number; chunks: number }[];
	}

	interface Props {
		areaID: string;
		position?: Position;
		params: Record<string, any>;
		onBack?: () => void;
		onComplete?: () => void;
	}
	let { areaID, position = CONTENT_POSITIONS.main, params, onBack, onComplete }: Props = $props();

	// Progress state
	type Status = 'creating' | 'done' | 'cancelled' | 'error';
	let status = $state<Status>('creating');
	let resultLISHID = $state('');
	let resultLISHFile = $state('');
	let resultPublisher = $state('');
	let errorText = $state('');

	// File list with per-file progress
	let allFiles = $state<FileProgress[]>([]);
	let completedCount = $derived(allFiles.filter(f => f.done).length);

	// Unsubscribe function for progress events
	let unsubProgress: (() => void) | null = null;

	function formatBytes(bytes: number, decimals: number = 2): string {
		if (bytes === 0) return '0 B';
		const k = 1024;
		const dm = decimals < 0 ? 0 : decimals;
		const sizes = ['B', 'kB', 'MB', 'GB', 'TB', 'PB'];
		const i = Math.floor(Math.log(bytes) / Math.log(k));
		return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
	}

	function handleProgressEvent(data: ProgressEvent): void {
		if (data.type === 'file-list') {
			allFiles = (data.files || []).map(f => ({
				path: f.path,
				size: f.size,
				chunks: f.chunks,
				currentChunk: 0,
				done: false,
			}));
		} else if (data.type === 'chunk') {
			const path = data.path || '';
			const idx = allFiles.findIndex(f => f.path === path);
			if (idx >= 0) allFiles[idx]!.currentChunk = data.current || 0;
		} else if (data.type === 'file') {
			const path = data.path || '';
			const idx = allFiles.findIndex(f => f.path === path);
			if (idx >= 0) {
				allFiles[idx]!.done = true;
				allFiles[idx]!.currentChunk = allFiles[idx]!.chunks;
			}
		}
	}

	async function startCreate(): Promise<void> {
		status = 'creating';
		errorText = '';
		allFiles = [];

		// Subscribe to progress events (both local listener and server subscription)
		unsubProgress = api.on('lishs.create:progress', eachProgress(handleProgressEvent)) || null;
		await api.subscribe('lishs.create:progress');

		try {
			const result = await api.lishs.create(params['dataPath'], params['lishFile'], params['addToSharing'], params['addToDownloading'], params['name'], params['description'], params['algorithm'], params['chunkSize'], params['threads'], params['minifyJSON'], params['compress'], params['compressionAlgorithm'], params['sign']);
			resultLISHID = result.lishID;
			resultLISHFile = result.lishFile || '';
			resultPublisher = result.publisher ?? '';
			status = 'done';
			onComplete?.();
		} catch (err: any) {
			const code = err?.code || err?.message || '';
			// A cancel is not always this screen's own: a factory reset stops every creation
			// before it starts, and if the reset then fails there is no reload to close this
			// view. Leaving the status on 'creating' would keep showing work that has stopped.
			// When the user pressed the button, the view is already navigating away and nobody
			// sees this state.
			if (code === 'LISH_CREATE_CANCELLED') {
				status = 'cancelled';
				return;
			}
			errorText = translateError(err);
			status = 'error';
		} finally {
			await api.unsubscribe('lishs.create:progress').catch(() => {});
			if (unsubProgress) {
				unsubProgress();
				unsubProgress = null;
			}
		}
	}

	createNavArea(() => ({ areaID, position, activate: true, onBack: handleCancel }));

	function handleCancel(): void {
		if (status === 'creating') api.lishs.stopCreate().catch(() => {});
		onBack?.();
	}

	startCreate();

	onDestroy(() => {
		if (status === 'creating') api.lishs.stopCreate().catch(() => {});
		if (unsubProgress) {
			unsubProgress();
			unsubProgress = null;
		}
	});
</script>

<style>
	.progress-page {
		display: flex;
		flex-direction: column;
		align-items: center;
		height: 100%;
		padding: 2vh;
		gap: 2vh;
		overflow-y: auto;
		box-sizing: border-box;
	}

	.container {
		display: flex;
		flex-direction: column;
		gap: 1.5vh;
		width: 1000px;
		max-width: 100%;
	}

	.status-label {
		font-size: 2.5vh;
		color: var(--primary-foreground);
		font-weight: bold;
	}

	.done-info {
		font-size: 2vh;
		color: var(--secondary-foreground);
	}

	.done-info .lish-id {
		color: var(--primary-foreground);
		font-family: var(--font-mono);
		word-break: break-all;
	}
</style>

<div class="progress-page">
	<div class="container">
		<ButtonBar basePosition={[0, 0]}>
			<Button icon="/img/back.svg" label={status === 'creating' ? $t('common.cancel') : $t('common.back')} onConfirm={handleCancel} />
		</ButtonBar>
		{#if status === 'creating'}
			<div class="status-label">{$t('lish.create.progress.creating')}</div>
		{:else if status === 'done'}
			<Alert type="info" message={$t('lish.create.progress.done')} />
			<div class="done-info">
				<div>LISH ID: <span class="lish-id">{resultLISHID}</span></div>
				{#if resultPublisher}
					<div>{$t('lish.signedBy')}: <span class="lish-id">{resultPublisher}</span></div>
				{/if}
				{#if resultLISHFile}
					<div>{$t('common.file')}: <span class="lish-id">{resultLISHFile}</span></div>
				{/if}
				<div>{$t('lish.create.progress.filesProcessed')}: {allFiles.length}</div>
			</div>
		{:else if status === 'cancelled'}
			<Alert type="info" message={$t('lish.create.progress.cancelled')} />
		{:else if status === 'error'}
			<Alert type="error" message={errorText} />
		{/if}
		{#if allFiles.length > 0}
			<Table columns="1fr 10vh 14vh" columnsMobile="1fr 10vh 14vh">
				<TableHeader>
					<TableCell>{$t('common.fileName')}</TableCell>
					<TableCell align="right">{$t('common.size')}</TableCell>
					<TableCell align="center">{$t('common.progress')}</TableCell>
				</TableHeader>
				{#each allFiles as file, i}
					<TableRow position={[0, i + 1]}>
						<TableCell wrap>{file.path}</TableCell>
						<TableCell align="right">{formatBytes(file.size)}</TableCell>
						<TableCell align="center">
							<ProgressBar progress={file.chunks > 0 ? (file.currentChunk / file.chunks) * 100 : file.done ? 100 : 0} height="3vh" animated={status === 'creating' && !file.done && file.currentChunk > 0} />
						</TableCell>
					</TableRow>
				{/each}
			</Table>
			{#if status === 'creating'}
				<div class="done-info">
					{$t('lish.create.progress.filesProcessed')}: {completedCount} / {allFiles.length}
				</div>
			{/if}
		{/if}
	</div>
</div>
