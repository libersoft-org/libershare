<script lang="ts">
	import { type ICatalogReportDelivery, type ICatalogReports } from '@shared';
	import { type Position } from '../../scripts/navigationLayout.ts';
	import { LAYOUT } from '../../scripts/navigationLayout.ts';
	import { createNavArea } from '../../scripts/navArea.svelte.ts';
	import { t, tt, translateError } from '../../scripts/language.ts';
	import { addNotification } from '../../scripts/notifications.ts';
	import { api } from '../../scripts/api.ts';
	import { catalogReportsRevision, followCatalogEvents, libraryNetworks } from '../../scripts/catalog.ts';
	import Button from '../../components/Buttons/Button.svelte';
	import Row from '../../components/Row/Row.svelte';
	interface Props {
		areaID: string;
		position?: Position | undefined;
		onBack?: (() => void) | undefined;
	}
	let { areaID, position = LAYOUT.content, onBack }: Props = $props();
	let networks = $state<{ id: string; name: string }[]>([]);
	let selected = $state(0);
	let reports = $state<ICatalogReports>({ inbox: [], outbox: [] });
	let names = $state<Record<string, string>>({});
	let network = $derived(networks[selected]);

	async function loadNetworks(): Promise<void> {
		const known = new Map((await api.lishnets.list()).map(n => [n.networkID, n.name]));
		networks = (await libraryNetworks()).map(id => ({ id, name: known.get(id) ?? id }));
	}

	async function loadReports(): Promise<void> {
		if (!network) {
			reports = { inbox: [], outbox: [] };
			return;
		}
		const { id } = network;
		const loaded = await api.catalog.reports(id);
		// Sent reports name only the item ID; show the item's current name where it still exists.
		const found: Record<string, string> = {};
		for (const lishID of new Set(loaded.outbox.map(report => report.lishID))) {
			const item = await api.catalog.get(id, lishID).catch(() => null);
			if (item) found[lishID] = item.name;
		}
		if (network?.id !== id) return;
		names = found;
		reports = loaded;
	}

	// Delivery and receipt are reported by the backend; reload on every change and on another network.
	$effect(() => {
		void $catalogReportsRevision;
		void network;
		loadReports().catch(error => addNotification(translateError(error), 'error'));
	});

	function time(ms: number): string {
		return new Date(ms).toLocaleString();
	}

	function delivery(entry: ICatalogReportDelivery): string {
		const state = $t(`library.reports.state.${entry.state}`);
		return entry.state === 'delivered' && entry.deliveredAt ? `${state} ${time(entry.deliveredAt)}` : state;
	}

	createNavArea(() => ({ areaID, position, onBack, activate: true }));
	followCatalogEvents();
	void loadNetworks().catch(error => addNotification(translateError(error), 'error'));
</script>

<style>
	.reports {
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

	.title {
		font-size: 2.6vh;
		font-weight: bold;
	}

	.main {
		font-size: 2vh;
		word-break: break-word;
	}

	.detail {
		font-size: 1.8vh;
		color: var(--disabled-foreground);
		word-break: break-all;
	}

	.hint {
		font-size: 1.8vh;
		color: var(--disabled-foreground);
	}
</style>

<div class="reports">
	<div class="container">
		{#if networks.length === 0}
			<div class="hint">{$t('library.noNetwork')}</div>
		{:else}
			<div>
				<Button label={`${$t('library.roles.network')}: ${network?.name ?? ''}`} position={[0, 0]} onConfirm={() => (selected = (selected + 1) % networks.length)} />
			</div>
			<div class="title">{$t('library.reports.inbox')}</div>
			{#if reports.inbox.length === 0}
				<div class="hint">{$t('library.reports.inboxEmpty')}</div>
			{/if}
			{#each reports.inbox as report (report.id)}
				<Row>
					<div>
						<div class="main">{report.itemName}: {report.reason}</div>
						<div class="detail">{tt('library.reports.from', { peer: report.reporter, time: time(report.receivedAt) })}</div>
						<div class="detail">{report.lishID}</div>
					</div>
				</Row>
			{/each}
			<div class="title">{$t('library.reports.outbox')}</div>
			{#if reports.outbox.length === 0}
				<div class="hint">{$t('library.reports.outboxEmpty')}</div>
			{/if}
			{#each reports.outbox as report (report.id)}
				<Row>
					<div>
						<div class="main">{names[report.lishID] ?? report.lishID}: {report.reason}</div>
						<div class="detail">{time(report.createdAt)}</div>
						{#each report.deliveries as entry (entry.recipient)}
							<div class="detail">{entry.recipient}: {delivery(entry)}</div>
						{/each}
					</div>
				</Row>
			{/each}
			<div class="hint">{$t('library.reports.hint')}</div>
		{/if}
	</div>
</div>
