<script lang="ts">
	import { onMount, tick, untrack } from 'svelte';
	import { formatBytes, parseBytes } from '@shared';
	import { type Position } from '../../scripts/navigationLayout.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import { t } from '../../scripts/language.ts';
	import Dialog from '../../components/Dialog/Dialog.svelte';
	import ButtonBar from '../../components/Buttons/ButtonBar.svelte';
	import Button from '../../components/Buttons/Button.svelte';
	import Input from '../../components/Input/Input.svelte';
	interface Props {
		maxEvents: number;
		maxBytes: number;
		position: Position;
		/** Called with the new history cap; a value that does not parse is passed as 0. */
		onConfirm: (maxEvents: number, maxBytes: number) => void;
		onBack: () => void;
	}
	let { maxEvents, maxBytes, position, onConfirm, onBack }: Props = $props();
	let events = $state(untrack(() => String(maxEvents)));
	let bytes = $state(untrack(() => formatBytes(maxBytes)));
	let inputRef: ReturnType<typeof Input> | undefined = $state();

	function parsedBytes(): number {
		try {
			return parseBytes(bytes);
		} catch {
			return 0;
		}
	}

	createNavArea(() => ({ areaID: 'library-raise-limit', position, activate: true, trap: true, onBack }));

	onMount(() => {
		tick().then(() => inputRef?.focus());
	});
</script>

<style>
	.raise {
		display: flex;
		flex-direction: column;
		align-items: stretch;
		gap: 3vh;
		min-width: 50vh;
	}
</style>

<Dialog title={$t('library.locked.raise')}>
	<div class="raise">
		<Input bind:this={inputRef} bind:value={events} label={$t('library.locked.maxEvents')} type="number" min={1} position={[0, 0]} />
		<Input bind:value={bytes} label={$t('library.locked.maxBytes')} position={[0, 1]} />
		<ButtonBar justify="center" basePosition={[0, 2]}>
			<Button icon="/img/check.svg" label={$t('common.save')} onConfirm={() => onConfirm(Number(events), parsedBytes())} />
			<Button icon="/img/cross.svg" label={$t('common.back')} onConfirm={onBack} />
		</ButtonBar>
	</div>
</Dialog>
