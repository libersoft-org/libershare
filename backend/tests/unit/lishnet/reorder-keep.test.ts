import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { addLISHnet, initLISHnetsTables, listLISHnets, replaceLISHnets } from '../../../src/db/lishnets.ts';
import { testNetwork, testNetworkID } from '../helpers/test-network.ts';

const A = testNetworkID('reorder-a');
const B = testNetworkID('reorder-b');
const C = testNetworkID('reorder-c');

function internalIDs(db: Database): Record<string, number> {
	return Object.fromEntries(
		db
			.query<{ lishnet_id: string; id: number }, []>('SELECT lishnet_id, id FROM lishnets')
			.all()
			.map(r => [r.lishnet_id, r.id])
	);
}

describe('reordering networks', () => {
	it('keeps every row, its definition and its library, and only drops what left the list', () => {
		const db = new Database(':memory:');
		initLISHnetsTables(db);
		for (const id of [A, B, C]) addLISHnet(db, testNetwork({ networkID: id, localBootstrapPeers: ['/ip4/198.51.100.1/tcp/1/p2p/12D3KooWPvH1oQjQZS8TtucG4NsW2PsnW87jwMAiRLKgrNGS17fo'] }));
		const before = internalIDs(db);
		db.run('INSERT INTO catalog_sync_state (network_id, genesis, fully_loaded) VALUES (?, ?, 1)', [A, 'sha256:' + '0'.repeat(64)]);
		db.run('INSERT INTO catalog_sync_state (network_id, genesis, fully_loaded) VALUES (?, ?, 1)', [C, 'sha256:' + '0'.repeat(64)]);
		const rows = listLISHnets(db);
		replaceLISHnets(db, [rows[1]!, rows[0]!]);
		expect(listLISHnets(db).map(n => n.networkID)).toEqual([B, A]);
		expect(internalIDs(db)).toEqual({ [A]: before[A]!, [B]: before[B]! });
		expect(listLISHnets(db).find(n => n.networkID === A)).toEqual(rows[0]);
		const libraries = db
			.query<{ network_id: string }, []>('SELECT network_id FROM catalog_sync_state')
			.all()
			.map(r => r.network_id);
		expect(libraries).toEqual([A]);
	});
});
