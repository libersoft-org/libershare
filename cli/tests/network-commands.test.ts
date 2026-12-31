import { expect, it } from 'bun:test';
import { Failure, standIn } from './stand-in.ts';

/** The `network` commands: what each asks the backend for and what it prints. */

const server = standIn();
const PEER = '/ip4/192.0.2.10/tcp/9090/p2p/QmYyQSo1c1Ym7orWxLYvCrM2EmxFTANf8wXmmE7DWjhx5N';
const SECOND_PEER = '/dns4/bootstrap.example.com/tcp/9090/p2p/QmYyQSo1c1Ym7orWxLYvCrM2EmxFTANf8wXmmE7DWjhx5N';
const LAB = { networkID: '11110000-0000-4000-8000-000000000001', name: 'Lab', description: 'Lab machines', bootstrapPeers: [PEER, SECOND_PEER], created: '2026-02-01T09:00:00.000Z', enabled: true, peerID: '12D3KooWNode', addresses: ['/ip4/192.0.2.1/tcp/9090'], connected: 4, connectedPeers: ['a', 'b', 'c', 'd'], peersInStore: 12 };
const HOME = { networkID: '11220000-0000-4000-8000-000000000002', name: 'Home', description: '', bootstrapPeers: [PEER], created: '2026-02-02T09:00:00.000Z', enabled: false };
const NETWORKS = [LAB, HOME];
const APPLIED = { success: true, stored: true, applied: true, transitioned: true, joined: true };

it('network list prints a table of the networks', async () => {
	server.answer({ 'lishnets.infoAll': NETWORKS });
	const { code, out } = await server.run('network', 'list');
	expect(out.trimEnd().split('\n')).toEqual(['ID                                    NAME  STATE     PEERS  BOOTSTRAP', '11110000-0000-4000-8000-000000000001  Lab   enabled   4      2', '11220000-0000-4000-8000-000000000002  Home  disabled  -      1']);
	expect(code).toBe(0);
});

it('network list says so when there is none, and --json prints what the backend answered', async () => {
	server.answer({ 'lishnets.infoAll': [] });
	expect((await server.run('network', 'list')).out.trim()).toBe('No networks.');
	server.answer({ 'lishnets.infoAll': NETWORKS });
	expect(JSON.parse((await server.run('network', 'list', '--json')).out)).toEqual(NETWORKS);
});

it('network show describes one network, named by the start of its ID', async () => {
	server.answer({ 'lishnets.infoAll': NETWORKS });
	const { code, out } = await server.run('network', 'show', '1111');
	expect(out.trimEnd().split('\n')).toEqual(['ID:              11110000-0000-4000-8000-000000000001', 'Name:            Lab', 'Description:     Lab machines', 'Created:         2026-02-01T09:00:00.000Z', 'State:           enabled', 'Connected peers: 4', 'Peers in store:  12', `Bootstrap peers: ${PEER}`, `                 ${SECOND_PEER}`]);
	expect(code).toBe(0);
});

it('network show leaves out what a network that is off does not have', async () => {
	server.answer({ 'lishnets.infoAll': NETWORKS });
	const { out } = await server.run('network', 'show', HOME.networkID);
	expect(out.trimEnd().split('\n')).toEqual(['ID:              11220000-0000-4000-8000-000000000002', 'Name:            Home', 'Created:         2026-02-02T09:00:00.000Z', 'State:           disabled', `Bootstrap peers: ${PEER}`]);
});

it('refuses the start of an ID that several networks share, and fails for one that none has', async () => {
	server.answer({ 'lishnets.infoAll': NETWORKS });
	const shared = await server.run('network', 'show', '11');
	expect(shared.err.trim()).toBe(`Error: 2 networks have an ID that starts with 11: ${LAB.networkID}, ${HOME.networkID}`);
	expect(shared.code).toBe(1);
	const none = await server.run('network', 'show', '99');
	expect(none.err.trim()).toBe('Error: No network with the ID 99');
	expect(none.code).toBe(1);
});

it('network import has the backend read the file and joins the networks it holds', async () => {
	server.answer({ 'lishnets.importFromFile': { stored: true, applied: true, transitioned: true, value: [LAB, HOME], items: [{ networkID: LAB.networkID, stored: true, applied: true, transitioned: true, value: null }] } });
	const { code, out } = await server.run('network', 'import', '/nets/lab.lishnet', '--overwrite');
	expect(server.sent('lishnets.importFromFile')[0]!.params).toEqual({ path: '/nets/lab.lishnet', enabled: true, detailed: true });
	expect(out.trimEnd().split('\n')).toEqual([`Imported: Lab (${LAB.networkID})`, `Imported: Home (${HOME.networkID})`]);
	expect(code).toBe(0);
	await server.run('network', 'import', 'lab.lishnet', '--disabled', '--overwrite');
	expect(server.sent('lishnets.importFromFile')[1]!.params).toEqual({ path: 'lab.lishnet', enabled: false, detailed: true });
});

it('network import fails when the running node did not apply a network', async () => {
	server.answer({ 'lishnets.importFromFile': { stored: true, applied: false, transitioned: false, value: [LAB, HOME], items: [{ networkID: HOME.networkID, stored: true, applied: false, transitioned: false, value: null }] } });
	const { code, out, err } = await server.run('network', 'import', 'lab.lishnet', '--overwrite');
	expect(out.trim()).toBe(`Imported: Lab (${LAB.networkID})`);
	expect(err.trim()).toBe(`Error: Saved, but the running node has not applied it yet: Home (${HOME.networkID})`);
	expect(code).toBe(1);
});

it('network import says when an older backend did not tell whether it applied the networks', async () => {
	server.answer({ 'lishnets.importFromFile': [LAB] });
	const { code, out } = await server.run('network', 'import', 'lab.lishnet', '--overwrite');
	expect(out.trim()).toBe(`Imported: Lab (${LAB.networkID}); the backend did not report whether the running node applied it`);
	expect(code).toBe(0);
});

it('network export has the backend write the network file', async () => {
	server.answer({ 'lishnets.infoAll': NETWORKS, 'lishnets.exportToFile': { success: true }, 'fs.exists': { exists: false } });
	const { code, out } = await server.run('network', 'export', '1111', '/nets/lab.lishnet', '--minify', '--compress');
	expect(server.sent('lishnets.exportToFile')[0]!.params).toEqual({ networkID: LAB.networkID, filePath: '/nets/lab.lishnet.gz', minifyJSON: true, compress: true });
	expect(out.trim()).toBe('Written: /nets/lab.lishnet.gz');
	expect(code).toBe(0);
});

it('network export --compress writes no file beside a folder it is given', async () => {
	server.answer({ 'lishnets.infoAll': NETWORKS, 'lishnets.exportToFile': { success: true }, 'fs.exists': { exists: true, type: 'directory' } });
	const { code, err } = await server.run('network', 'export', '1111', '/nets', '--compress');
	expect(server.sent('lishnets.exportToFile')).toHaveLength(0);
	expect(err.trim()).toBe('Error: "/nets" is a folder; give the path with the name of the file');
	expect(code).toBe(1);
});

it('network export fails when the backend did not write the file', async () => {
	server.answer({ 'lishnets.infoAll': NETWORKS, 'lishnets.exportToFile': { success: false } });
	const { code, out, err } = await server.run('network', 'export', '1111', '/nets/lab.lishnet');
	expect(err.trim()).toBe(`Error: The backend did not write the network file of ${LAB.networkID}`);
	expect(out).toBe('');
	expect(code).toBe(1);
});

it('network import writes out the control characters of the names in the file', async () => {
	const hostile = { ...LAB, name: 'La\u001b[2Jb\nError: forged' };
	const answer = (applied: boolean): unknown => ({ stored: true, applied, transitioned: applied, value: [hostile], items: [{ networkID: LAB.networkID, stored: true, applied, transitioned: applied, value: null }] });
	server.answer({ 'lishnets.importFromFile': answer(true) });
	expect((await server.run('network', 'import', 'lab.lishnet', '--overwrite')).out.trim()).toBe(`Imported: La\\x1b[2Jb\\x0aError: forged (${LAB.networkID})`);
	server.answer({ 'lishnets.importFromFile': answer(false) });
	expect((await server.run('network', 'import', 'lab.lishnet', '--overwrite')).err.trim()).toBe(`Error: Saved, but the running node has not applied it yet: La\\x1b[2Jb\\x0aError: forged (${LAB.networkID})`);
});

it('network enable and disable ask the backend and report what it applied', async () => {
	server.answer({ 'lishnets.infoAll': NETWORKS, 'lishnets.setEnabled': APPLIED });
	const enabled = await server.run('network', 'enable', '1122');
	const disabled = await server.run('network', 'disable', '1111');
	expect(server.sent('lishnets.setEnabled').map(request => request.params)).toEqual([
		{ networkID: HOME.networkID, enabled: true },
		{ networkID: LAB.networkID, enabled: false },
	]);
	expect(enabled.out.trim()).toBe(`Network enabled: ${HOME.networkID}`);
	expect(disabled.out.trim()).toBe(`Network disabled: ${LAB.networkID}`);
	expect([enabled.code, disabled.code]).toEqual([0, 0]);
});

it('network enable fails when the change was saved but not applied, or not confirmed', async () => {
	server.answer({ 'lishnets.infoAll': NETWORKS, 'lishnets.setEnabled': { ...APPLIED, applied: false } });
	const saved = await server.run('network', 'enable', HOME.networkID);
	expect(saved.err.trim()).toBe(`Error: Saved as enabled, but the running node has not applied it yet: ${HOME.networkID}`);
	expect(saved.code).toBe(1);
	// An older backend does not say whether it saved the change: only one it both took and applied counts.
	for (const answer of [
		{ success: false, applied: false },
		{ success: true, applied: false },
		{ success: false, applied: true },
	]) {
		server.answer({ 'lishnets.infoAll': NETWORKS, 'lishnets.setEnabled': answer });
		const unconfirmed = await server.run('network', 'enable', HOME.networkID);
		expect(unconfirmed.err.trim()).toBe(`Error: The backend did not confirm the change of ${HOME.networkID}`);
		expect(unconfirmed.code).toBe(1);
	}
	server.answer({ 'lishnets.infoAll': NETWORKS, 'lishnets.setEnabled': { ...APPLIED, stored: false } });
	const missing = await server.run('network', 'enable', HOME.networkID);
	expect(missing.err.trim()).toBe(`Error: No network with the ID ${HOME.networkID}`);
});

it('network delete wants the whole ID and reports what the backend did', async () => {
	server.answer({ 'lishnets.infoAll': NETWORKS, 'lishnets.delete': { stored: true, applied: true, transitioned: true, value: true } });
	const partial = await server.run('network', 'delete', '1111');
	expect(partial.err.trim()).toBe(`Error: Give the whole ID to delete a network: ${LAB.networkID}`);
	expect(server.sent('lishnets.delete')).toHaveLength(0);
	const { code, out } = await server.run('network', 'delete', LAB.networkID);
	expect(server.sent('lishnets.delete')[0]!.params).toEqual({ networkID: LAB.networkID, detailed: true });
	expect(out.trim()).toBe(`Network deleted: ${LAB.networkID} (Lab)`);
	expect(code).toBe(0);
});

it('network delete fails when nothing was deleted or the node did not apply it', async () => {
	server.answer({ 'lishnets.infoAll': NETWORKS, 'lishnets.delete': { stored: false, applied: false, transitioned: false, value: false } });
	expect((await server.run('network', 'delete', LAB.networkID)).err.trim()).toBe(`Error: No network with the ID ${LAB.networkID}`);
	server.answer({ 'lishnets.infoAll': NETWORKS, 'lishnets.delete': { stored: true, applied: false, transitioned: false, value: true } });
	const saved = await server.run('network', 'delete', LAB.networkID);
	expect(saved.err.trim()).toBe(`Error: Saved as deleted, but the running node has not applied it yet: ${LAB.networkID}`);
	expect(saved.code).toBe(1);
	server.answer({ 'lishnets.infoAll': NETWORKS, 'lishnets.delete': false });
	expect((await server.run('network', 'delete', LAB.networkID)).err.trim()).toBe(`Error: No network with the ID ${LAB.networkID}`);
});

it('network peers lists the connected peers, of every network or of one', async () => {
	const peers = [
		{
			peerID: '12D3KooWFirst',
			networks: [
				{ networkID: LAB.networkID, networkName: 'Lab' },
				{ networkID: HOME.networkID, networkName: 'Home' },
			],
			direct: 1,
			relay: 0,
		},
		{ peerID: '12D3KooWSecond', networks: [{ networkID: LAB.networkID, networkName: 'Lab' }], direct: 0, relay: 2 },
	];
	server.answer({ 'lishnets.infoAll': NETWORKS, 'lishnets.getPeers': peers });
	const { out } = await server.run('network', 'peers');
	expect(out.trimEnd().split('\n')).toEqual(['PEER            DIRECT  RELAY  NETWORKS', '12D3KooWFirst   1       0      Lab, Home', '12D3KooWSecond  0       2      Lab']);
	expect(server.sent('lishnets.getPeers')[0]!.params).toEqual({});
	await server.run('network', 'peers', '1111');
	expect(server.sent('lishnets.getPeers')[1]!.params).toEqual({ networkID: LAB.networkID });
	server.answer({ 'lishnets.getPeers': [] });
	expect((await server.run('network', 'peers')).out.trim()).toBe('No peers connected.');
});

it('network import leaves a network the node knows as it is unless told to replace it', async () => {
	server.answer({ 'lishnets.infoAll': NETWORKS, 'lishnets.parseFromFile': [LAB], 'lishnets.importFromFile': { stored: true, applied: true, transitioned: true, value: [LAB], items: [] } });
	const refused = await server.run('network', 'import', 'lab.lishnet', '--disabled');
	expect(refused.err).toContain(`Error: Nothing imported: the node already knows Lab (${LAB.networkID})`);
	expect(refused.err).toContain('--overwrite');
	expect(refused.code).toBe(1);
	expect(server.sent('lishnets.importFromFile')).toEqual([]);
	expect((await server.run('network', 'import', 'lab.lishnet', '--disabled', '--overwrite')).code).toBe(0);
});

const { networkID, name, description, bootstrapPeers, created } = LAB;
const OFFERED = { networkID, name, description, bootstrapPeers, created };
const ADDED = { stored: true, applied: true, transitioned: true, value: true };

it('network import adds a new network and joins it in one step, without writing over it', async () => {
	server.answer({ 'lishnets.infoAll': [HOME], 'lishnets.parseFromFile': [OFFERED], 'lishnets.add': ADDED });
	const { code, out } = await server.run('network', 'import', '/nets/lab.lishnet');
	expect(server.sent('lishnets.parseFromFile')[0]!.params).toEqual({ path: '/nets/lab.lishnet' });
	expect(server.sent('lishnets.add').map(request => request.params)).toEqual([{ network: { ...OFFERED, enabled: true }, detailed: true }]);
	expect(server.sent('lishnets.importFromFile')).toEqual([]);
	expect(out.trim()).toBe(`Imported: Lab (${networkID})`);
	expect(code).toBe(0);
	expect((await server.run('network', 'import', 'lab.lishnet', '--disabled')).code).toBe(0);
	expect(server.sent('lishnets.add')[1]!.params).toEqual({ network: { ...OFFERED, enabled: false }, detailed: true });
	// Somebody else may have replaced the network by then.
	expect(server.sent('lishnets.setEnabled')).toEqual([]);
});

it('network import leaves alone a network that another client adds at the same moment', async () => {
	const other = { ...OFFERED, networkID: HOME.networkID, name: 'Home' };
	server.answer({ 'lishnets.infoAll': [], 'lishnets.parseFromFile': [OFFERED, other], 'lishnets.add': (params: Record<string, unknown>) => ((params['network'] as typeof OFFERED).networkID === networkID ? { ...ADDED, stored: false, applied: false, value: false } : ADDED) });
	const { code, out, err } = await server.run('network', 'import', 'lab.lishnet');
	expect(out.trim()).toBe(`Imported: Home (${HOME.networkID})`);
	expect(err).toContain(`Not imported, as the node has just been told of it by someone else: Lab (${networkID})`);
	expect(err).toContain('--overwrite');
	expect(code).toBe(1);
	server.answer({ 'lishnets.infoAll': [], 'lishnets.parseFromFile': [OFFERED], 'lishnets.add': { ...ADDED, stored: false, applied: false, value: false } });
	const none = await server.run('network', 'import', 'lab.lishnet', '--json');
	expect(JSON.parse(none.out)).toEqual({ stored: false, applied: false, transitioned: false, value: [], items: [{ networkID, stored: false, applied: false, transitioned: false, value: null }] });
	expect(none.code).toBe(1);
});

it('network import says which added network the running node did not join', async () => {
	server.answer({ 'lishnets.infoAll': [], 'lishnets.parseFromFile': [OFFERED], 'lishnets.add': { ...ADDED, applied: false } });
	const { code, err } = await server.run('network', 'import', 'lab.lishnet');
	expect(err.trim()).toBe(`Error: Saved, but the running node has not applied it yet: Lab (${networkID})`);
	expect(code).toBe(1);
});

it('network import that fails at a later network says which one, and which it added before it', async () => {
	const other = { ...OFFERED, networkID: HOME.networkID, name: 'Home' };
	const answers = { 'lishnets.infoAll': [], 'lishnets.parseFromFile': [OFFERED, other], 'lishnets.add': (params: Record<string, unknown>) => ((params['network'] as typeof OFFERED).networkID === networkID ? ADDED : new Failure('INTERNAL_ERROR', 'cannot be stored')) };
	server.answer(answers);
	const { code, out, err } = await server.run('network', 'import', 'two.lishnet');
	expect(out.trim()).toBe(`Imported: Lab (${networkID})`);
	expect(err.trim()).toBe(`Error: Stopped at Home (${HOME.networkID}): INTERNAL_ERROR: cannot be stored`);
	expect(code).toBe(1);
	server.answer(answers);
	const asJSON = await server.run('network', 'import', 'two.lishnet', '--json');
	expect(JSON.parse(asJSON.out)).toMatchObject({ stored: false, applied: false, items: [{ networkID, stored: true, applied: true }] });
	expect(asJSON.code).toBe(1);
});

it('network list and show tell an enabled network the node is not in', async () => {
	server.answer({ 'lishnets.infoAll': [{ ...LAB, joined: false }] });
	expect((await server.run('network', 'list')).out).toContain('enabled, not joined');
	expect((await server.run('network', 'show', '1111')).out).toContain('State:           enabled, not joined');
});
