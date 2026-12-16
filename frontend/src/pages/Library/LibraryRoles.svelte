<script lang="ts">
	import { getAbortSignal } from 'svelte';
	import { type CatalogGrantableRole, type ICatalogRole } from '@shared';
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
	const GRANTABLE: CatalogGrantableRole[] = ['administrator', 'moderator', 'publisher'];
	let networks = $state<{ id: string; name: string }[]>([]);
	let selected = $state(0);
	let roles = $state<ICatalogRole[]>([]);
	let subject = $state('');
	let self = $state('');
	/** The founder giving up the role cannot be undone: it takes a second confirmation. */
	let confirmFounder = $state(false);
	let network = $derived(networks[selected]);

	async function loadNetworks(): Promise<void> {
		const names = new Map((await api.lishnets.list()).map(n => [n.networkID, n.name]));
		networks = (await libraryNetworks()).map(id => ({ id, name: names.get(id) ?? id }));
		self = (await api.lishnets.getNodeInfo())?.peerID ?? '';
	}

	let refresh = $state(0);

	// Roles come from the replay only: reload on every library change and on another network.
	$effect(() => {
		void $catalogRevision;
		void refresh;
		if (!network) return;
		const signal = getAbortSignal();
		api.catalog.roles(network.id).then(
			list => {
				if (!signal.aborted) roles = list;
			},
			error => {
				if (signal.aborted) return;
				roles = [];
				addNotification(translateError(error), 'error');
			}
		);
	});

	async function run(action: () => Promise<unknown>, done: string): Promise<void> {
		try {
			await action();
			addNotification(done, 'success');
			refresh++;
		} catch (error) {
			addNotification(translateError(error), 'error');
		}
	}

	function grant(role: CatalogGrantableRole): void {
		const peer = subject.trim();
		if (!network || !peer) return;
		void run(() => api.catalog.grant(network.id, peer, role), tt('library.roles.granted', { role: $t(`library.roles.${role}`) }));
	}

	function switchNetwork(): void {
		// The warning was about the network shown then; the next press must not renounce in this one.
		confirmFounder = false;
		if (networks.length < 2) return;
		roles = [];
		selected = (selected + 1) % networks.length;
	}

	function revoke(entry: ICatalogRole): void {
		if (!network) return;
		const own = entry.subject === self;
		if (own && entry.role === 'founder' && !confirmFounder) {
			confirmFounder = true;
			addNotification($t('library.roles.founderWarning'), 'warning');
			return;
		}
		confirmFounder = false;
		void run(() => (own ? api.catalog.renounce(network.id, entry.role) : api.catalog.revoke(network.id, entry.subject, entry.role as CatalogGrantableRole)), $t('library.roles.revoked'));
	}

	function recompute(): void {
		if (!network) return;
		const id = network.id;
		void run(() => api.catalog.rebuild(id), $t('library.recomputed'));
	}

	createNavArea(() => ({ areaID, position, onBack, activate: true }));
	followCatalogEvents();
	void loadNetworks().catch(error => addNotification(translateError(error), 'error'));
</script>

<style>
	.roles {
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

	.subject {
		font-size: 2vh;
		word-break: break-all;
	}

	.role {
		font-size: 1.8vh;
		color: var(--disabled-foreground);
	}

	.hint {
		font-size: 1.8vh;
		color: var(--disabled-foreground);
	}
</style>

<div class="roles">
	<div class="container">
		{#if networks.length === 0}
			<div class="hint">{$t('library.noNetwork')}</div>
		{:else}
			<div class="buttons">
				<Button label={`${$t('library.roles.network')}: ${network?.name ?? ''}`} position={[0, 0]} onConfirm={switchNetwork} />
				<Button label={$t('library.recompute')} icon="/img/restart.svg" position={[1, 0]} onConfirm={recompute} />
			</div>
			<div class="hint">{$t('library.recomputeHint')}</div>
			<div role="group" data-mouse-activate-area={areaID}>
				<Input bind:value={subject} label={$t('library.roles.peerID')} position={[0, 1]} />
			</div>
			<div class="buttons">
				{#each GRANTABLE as role, index (role)}
					<Button label={tt('library.roles.grant', { role: $t(`library.roles.${role}`) })} position={[index, 2]} onConfirm={() => grant(role)} />
				{/each}
			</div>
			<div class="hint">{$t('library.roles.hint')}</div>
			{#each roles as entry, index (entry.grant)}
				<Row>
					<div>
						<div class="subject">{entry.subject}{entry.subject === self ? ` (${$t('library.roles.you')})` : ''}</div>
						<div class="role">{$t(`library.roles.${entry.role}`)}</div>
					</div>
					{#if entry.role !== 'founder' || entry.subject === self}
						<Button label={entry.subject === self ? (entry.role === 'founder' && confirmFounder ? $t('library.roles.renounceConfirm') : $t('library.roles.renounce')) : $t('library.roles.revoke')} position={[0, 3 + index]} onConfirm={() => revoke(entry)} />
					{/if}
				</Row>
			{/each}
		{/if}
	</div>
</div>
