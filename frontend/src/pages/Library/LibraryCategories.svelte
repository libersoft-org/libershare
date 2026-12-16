<script lang="ts">
	import { getAbortSignal } from 'svelte';
	import { type ICatalogCategory } from '@shared';
	import { type Position } from '../../scripts/navigationLayout.ts';
	import { LAYOUT } from '../../scripts/navigationLayout.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import { t, tt, translateError } from '../../scripts/language.ts';
	import { addNotification } from '../../scripts/notifications.ts';
	import { api } from '../../scripts/api.ts';
	import { catalogRevision, followCatalogEvents, libraryNetworks } from '../../scripts/catalog.ts';
	import Button from '../../components/Buttons/Button.svelte';
	import Input from '../../components/Input/Input.svelte';
	import Row from '../../components/Row/Row.svelte';
	interface Props {
		areaID: string;
		position?: Position | undefined;
		onBack?: (() => void) | undefined;
	}
	let { areaID, position = LAYOUT.content, onBack }: Props = $props();
	let networks = $state<{ id: string; name: string }[]>([]);
	let selected = $state(0);
	let categories = $state<ICatalogCategory[]>([]);
	let canManage = $state(false);
	let name = $state('');
	let self = $state('');
	let network = $derived(networks[selected]);

	async function loadNetworks(): Promise<void> {
		const names = new Map((await api.lishnets.list()).map(n => [n.networkID, n.name]));
		networks = (await libraryNetworks()).map(id => ({ id, name: names.get(id) ?? id }));
		self = (await api.lishnets.getNodeInfo())?.peerID ?? '';
	}

	function switchNetwork(): void {
		if (networks.length < 2) return;
		categories = [];
		canManage = false;
		selected = (selected + 1) % networks.length;
	}

	let refresh = $state(0);

	// Categories and roles come from the replay only: reload on every library change and on another network.
	$effect(() => {
		void $catalogRevision;
		void refresh;
		void self;
		if (!network) return;
		const signal = getAbortSignal();
		Promise.all([api.catalog.categories(network.id), api.catalog.roles(network.id)]).then(
			([list, roles]) => {
				if (signal.aborted) return;
				categories = list;
				canManage = roles.some(role => role.subject === self && (role.role === 'founder' || role.role === 'administrator'));
			},
			error => {
				if (signal.aborted) return;
				categories = [];
				canManage = false;
				addNotification(translateError(error), 'error');
			}
		);
	});

	async function run(action: () => Promise<unknown>, done: string): Promise<void> {
		try {
			await action();
			addNotification(done, 'success');
			name = '';
			refresh++;
		} catch (error) {
			addNotification(translateError(error), 'error');
		}
	}

	function create(): void {
		const text = name.trim();
		if (!network || !text) return;
		void run(() => api.catalog.createCategory(network.id, text), tt('library.categories.created', { name: text }));
	}

	function rename(category: ICatalogCategory): void {
		const text = name.trim();
		if (!network || !text) return;
		void run(() => api.catalog.renameCategory(network.id, category.id, text), tt('library.categories.renamed', { name: text }));
	}

	function remove(category: ICatalogCategory): void {
		if (!network) return;
		void run(() => api.catalog.deleteCategory(network.id, category.id), tt('library.categories.deleted', { name: category.name }));
	}

	createNavArea(() => ({ areaID, position, onBack, activate: true }));
	followCatalogEvents();
	void loadNetworks().catch(error => addNotification(translateError(error), 'error'));
</script>

<style>
	.categories {
		display: flex;
		flex-direction: column;
		align-items: center;
		height: 100%;
		padding: 2vh;
		gap: 2vh;
		overflow-y: auto;
	}

	.container {
		display: flex;
		flex-direction: column;
		gap: 1.5vh;
		width: 1000px;
		max-width: 100%;
	}

	.buttons {
		display: flex;
		flex-wrap: wrap;
		gap: 1vh;
	}

	.name {
		font-size: 2vh;
		word-break: break-word;
	}

	.hint {
		font-size: 1.8vh;
		color: var(--disabled-foreground);
	}
</style>

<div class="categories">
	<div class="container">
		{#if networks.length === 0}
			<div class="hint">{$t('library.noNetwork')}</div>
		{:else}
			<div class="buttons">
				<Button label={`${$t('library.roles.network')}: ${network?.name ?? ''}`} position={[0, 0]} onConfirm={switchNetwork} />
			</div>
			{#if canManage}
				<div role="group" data-mouse-activate-area={areaID}>
					<Input bind:value={name} label={$t('library.categories.name')} position={[0, 1]} />
				</div>
				<div class="buttons">
					<Button label={$t('library.categories.create')} position={[0, 2]} disabled={!name.trim()} onConfirm={create} />
				</div>
			{/if}
			<div class="hint">{canManage ? $t('library.categories.hint') : $t('library.categories.readOnly')}</div>
			{#if categories.length === 0}
				<div class="hint">{$t('library.categories.empty')}</div>
			{/if}
			{#each categories as category, index (category.id)}
				<Row>
					<div class="name">{category.name}</div>
					{#if canManage}
						<div class="buttons">
							<Button icon="/img/edit.svg" label={$t('library.categories.rename')} position={[0, 3 + index]} disabled={!name.trim()} onConfirm={() => rename(category)} />
							<Button icon="/img/del.svg" label={$t('library.categories.delete')} position={[1, 3 + index]} onConfirm={() => remove(category)} />
						</div>
					{/if}
				</Row>
			{/each}
		{/if}
	</div>
</div>
