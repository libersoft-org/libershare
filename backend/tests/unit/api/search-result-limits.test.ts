import { describe, expect, it } from 'bun:test';
import { initSearchManager, MAX_SEARCH_ROWS_PER_PEER } from '../../../src/api/search.ts';
import { getSearchResultHandler } from '../../../src/protocol/lish-protocol.ts';
import { MAX_MANIFEST_ID_BYTES, MAX_MANIFEST_NAME_BYTES } from '@shared';

/**
 * A `searchResult` is an unsolicited message any peer that saw the search id can repeat for as
 * long as the search runs. These feed the real SearchManager through the handler the wire
 * layer calls, with no peers to dial, and watch what reaches the API clients.
 */
async function runningSearch() {
	const updates: Array<{ id: string; name?: string; totalSize?: number; peers: Array<{ peerID: string }> }> = [];
	const network = {
		isRunning: () => true,
		getNodeInfo: () => ({ peerID: 'self-peer' }),
		getPeers: () => [],
		getTopicPeers: () => [],
		onPeerConnect: () => () => {},
		onPeerSubscribe: () => () => {},
		broadcast: async (): Promise<void> => {},
	};
	const networks = { getNetwork: () => network, getRunningNetwork: () => network, list: () => [{ networkID: 'net-a', enabled: true }], isJoined: () => true };
	const manager = initSearchManager(networks as any, { get: () => 30_000 } as any, (event, data) => {
		if (event === 'search:lishs:update') updates.push(...data.lishs);
	});
	const { searchID } = await manager.startSearch({ query: 'anything' });
	const deliver = (peerID: string, lishs: unknown[]): void => getSearchResultHandler(searchID)!({ searchID, peerID, lishs: lishs as any });
	return { manager, updates, deliver };
}

const rows = (prefix: string, count: number): Array<{ id: string }> => Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}` }));

describe('search results from one peer', () => {
	it('stop being kept once the peer has spent its row budget', async () => {
		const { manager, updates, deliver } = await runningSearch();

		deliver('peer-a', rows('first', MAX_SEARCH_ROWS_PER_PEER));
		deliver('peer-a', rows('second', MAX_SEARCH_ROWS_PER_PEER));
		deliver('peer-a', rows('third', 5));

		expect(new Set(updates.map(row => row.id)).size).toBe(MAX_SEARCH_ROWS_PER_PEER);
		expect(updates.some(row => row.id.startsWith('second') || row.id.startsWith('third'))).toBe(false);
		manager.stopAll();
	});

	it('leave the budget of every other peer alone', async () => {
		const { manager, updates, deliver } = await runningSearch();

		deliver('peer-a', rows('flood', MAX_SEARCH_ROWS_PER_PEER + 1));
		deliver('peer-b', [{ id: 'honest', name: 'Shared', totalSize: 10 }]);

		expect(updates.find(row => row.id === 'honest')).toEqual({ id: 'honest', name: 'Shared', totalSize: 10, peers: [{ peerID: 'peer-b', networkID: '' }] } as any);
		manager.stopAll();
	});

	it('count a repeated batch too, so resending one costs the sender', async () => {
		const { manager, updates, deliver } = await runningSearch();

		deliver('peer-a', rows('same', MAX_SEARCH_ROWS_PER_PEER));
		updates.length = 0;
		deliver('peer-a', rows('same', MAX_SEARCH_ROWS_PER_PEER));

		expect(updates).toHaveLength(0);
		manager.stopAll();
	});

	it('drop rows and fields that are not what a result row holds', async () => {
		const { manager, updates, deliver } = await runningSearch();

		deliver('peer-a', [null, 'text', { id: 7 }, { id: '' }, { id: 'x'.repeat(MAX_MANIFEST_ID_BYTES + 1) }, { id: 'odd-fields', name: { nested: true }, totalSize: -1 }, { id: 'long-name', name: 'n'.repeat(MAX_MANIFEST_NAME_BYTES + 1), totalSize: 1.5 }, { id: 'fine', name: 'Shared', totalSize: 0 }]);

		expect(updates.map(row => ({ id: row.id, name: row.name, totalSize: row.totalSize }))).toEqual([
			{ id: 'odd-fields', name: undefined, totalSize: undefined },
			{ id: 'long-name', name: undefined, totalSize: undefined },
			{ id: 'fine', name: 'Shared', totalSize: 0 },
		]);
		manager.stopAll();
	});
});
