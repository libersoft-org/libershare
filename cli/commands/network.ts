import { Advised } from '../command.ts';
import type { API, NetworkInfo, NetworkMutationResponse } from '@shared';
import type { Command, Group } from '../command.ts';
import { runMakenet } from '../makenet.ts';
import { matchID } from '../match.ts';
import { fields, table } from '../output.ts';
import { compressedName, PATH_NOTE, mustSucceed } from './lish.ts';

/** What the help of a command says about naming a network. */
const NETWORK_NOTE = 'A network is named by its ID, or by the start of the ID when no other network begins the same way.';

/**
 * The network a typed name stands for.
 *
 * @param whole what the command does that cannot be undone; given, the start of an ID is refused.
 */
async function findNetwork(api: API, typed: string, whole?: string): Promise<NetworkInfo> {
	return matchID(await api.lishnets.infoAll(), network => network.networkID, typed, ['network', 'networks'], whole);
}

const list: Command = {
	name: 'list',
	summary: 'List the networks the node knows',
	run: async invocation => {
		const { api } = await invocation.connect();
		invocation.show(await api.lishnets.infoAll(), networks => {
			if (networks.length === 0) return 'No networks.';
			return table(
				['ID', 'NAME', 'STATE', 'PEERS', 'BOOTSTRAP'],
				networks.map(network => [network.networkID, network.name, network.enabled ? 'enabled' : 'disabled', network.connected === undefined ? '-' : String(network.connected), String(network.bootstrapPeers.length)])
			);
		});
	},
};

const show: Command = {
	name: 'show',
	summary: 'Show one network: its bootstrap peers and how many peers are connected',
	args: ['<network>'],
	notes: [NETWORK_NOTE],
	run: async invocation => {
		const { api } = await invocation.connect();
		invocation.show(await findNetwork(api, invocation.args[0]!), network =>
			fields([
				['ID', network.networkID],
				['Name', network.name],
				['Description', network.description],
				['Created', network.created],
				['State', network.enabled ? 'enabled' : 'disabled'],
				['Connected peers', network.connected === undefined ? undefined : String(network.connected)],
				['Peers in store', network.peersInStore === undefined ? undefined : String(network.peersInStore)],
				['Bootstrap peers', network.bootstrapPeers],
			])
		);
	},
};

const importNetwork: Command = {
	name: 'import',
	summary: 'Add the networks of a network file and join them',
	args: ['<file>'],
	options: [
		{ name: '--disabled', summary: 'Add the networks without joining them' },
		{ name: '--overwrite', summary: 'Replace a network the node already knows, its name, bootstrap peers and state included' },
	],
	notes: [PATH_NOTE],
	run: async invocation => {
		const { api } = await invocation.connect();
		if (!invocation.has('--overwrite')) {
			const [offered, known] = await Promise.all([api.lishnets.parseFromFile(invocation.args[0]!), api.lishnets.infoAll()]);
			const taken = known.filter(network => offered.some(({ networkID }) => networkID === network.networkID));
			if (taken.length > 0) throw new Advised(`Nothing imported: the node already knows ${taken.map(network => `${network.name} (${network.networkID})`).join(', ')}`, 'To replace it with what the file holds, repeat the command with --overwrite.');
		}
		const response = await api.lishnets.importFromFileDetailed(invocation.args[0]!, !invocation.has('--disabled'));
		const legacy = 'legacy' in response;
		const notApplied = new Set(legacy ? [] : (response.items ?? []).filter(item => !item.applied).map(item => item.networkID));
		const named = (network: { name: string; networkID: string }): string => `${network.name} (${network.networkID})`;
		invocation.show(response, () => response.value.filter(network => !notApplied.has(network.networkID)).map(network => `Imported: ${named(network)}${legacy ? '; the backend did not report whether the running node applied it' : ''}`));
		const waiting = response.value.filter(network => notApplied.has(network.networkID));
		if (waiting.length > 0) throw new Error(`Saved, but the running node has not applied it yet: ${waiting.map(named).join(', ')}`);
	},
};

const exportNetwork: Command = {
	name: 'export',
	summary: 'Have the backend write the network file of a network',
	args: ['<network>', '<file>'],
	options: [
		{ name: '--minify', summary: 'Write the JSON without line breaks and indentation' },
		{ name: '--compress', summary: 'Compress the file with gzip; its name gets the ending .gz' },
	],
	notes: [NETWORK_NOTE, PATH_NOTE],
	run: async invocation => {
		const file = compressedName(invocation.args[1]!, invocation.has('--compress'));
		const { api } = await invocation.connect();
		const network = await findNetwork(api, invocation.args[0]!);
		const response = await api.lishnets.exportToFile(network.networkID, file, invocation.has('--minify'), invocation.has('--compress'));
		mustSucceed(response, `write the network file of ${network.networkID}`);
		invocation.show({ ...response, networkID: network.networkID, filePath: file }, () => `Written: ${file}`);
	},
};

/** `network enable` and `network disable`: the same but for the state asked for. */
function setEnabled(name: 'enable' | 'disable', summary: string): Command {
	const enabled = name === 'enable';
	const done = `${name}d`;
	return {
		name,
		summary,
		args: ['<network>'],
		notes: [NETWORK_NOTE],
		run: async invocation => {
			const { api } = await invocation.connect();
			const { networkID } = await findNetwork(api, invocation.args[0]!);
			const response = await api.lishnets.setEnabled(networkID, enabled);
			// A backend that predates `stored` confirms a change only by having applied it.
			if (response.stored === undefined && !(response.success && response.applied)) throw new Error(`The backend did not confirm the change of ${networkID}`);
			if (response.stored === false) throw new Error(`No network with the ID ${networkID}`);
			if (!response.applied) throw new Error(`Saved as ${done}, but the running node has not applied it yet: ${networkID}`);
			invocation.show({ ...response, networkID }, () => `Network ${done}: ${networkID}`);
		},
	};
}

/** Whether a detailed answer about a network says it was saved; an older backend answers with the plain value. */
function wasStored(response: NetworkMutationResponse<boolean>): boolean {
	return 'legacy' in response ? response.value === true : response.stored;
}

const deleteNetwork: Command = {
	name: 'delete',
	summary: 'Have the node leave a network and forget it',
	args: ['<network-id>'],
	notes: ['The whole ID is needed: a deleted network comes back only from its network file.'],
	run: async invocation => {
		const { api } = await invocation.connect();
		const network = await findNetwork(api, invocation.args[0]!, 'delete a network');
		const response = await api.lishnets.deleteDetailed(network.networkID);
		if (!wasStored(response)) throw new Error(`No network with the ID ${network.networkID}`);
		if (!('legacy' in response) && !response.applied) throw new Error(`Saved as deleted, but the running node has not applied it yet: ${network.networkID}`);
		invocation.show({ ...response, networkID: network.networkID }, () => `Network deleted: ${network.networkID} (${network.name})`);
	},
};

const peers: Command = {
	name: 'peers',
	summary: 'List the connected peers: of every network, or of one',
	args: ['[network]'],
	notes: [NETWORK_NOTE],
	run: async invocation => {
		const typed = invocation.args[0];
		const { api } = await invocation.connect();
		const networkID = typed === undefined ? undefined : (await findNetwork(api, typed)).networkID;
		invocation.show(await api.lishnets.getPeers(networkID), connected => {
			if (connected.length === 0) return 'No peers connected.';
			return table(
				['PEER', 'DIRECT', 'RELAY', 'NETWORKS'],
				connected.map(peer => [peer.peerID, String(peer.direct), String(peer.relay), peer.networks.map(network => network.networkName).join(', ')])
			);
		});
	},
};

/** `network`: the LISH networks the node knows. */
export const network: Group = {
	name: 'network',
	summary: 'LISH networks the node knows, and the peers connected in them',
	commands: [list, show, { name: 'create', summary: 'Write a network file; needs no backend', connects: false, start: runMakenet }, importNetwork, exportNetwork, setEnabled('enable', 'Join a network the node knows'), setEnabled('disable', 'Leave a network and keep it for later'), deleteNetwork, peers],
};
