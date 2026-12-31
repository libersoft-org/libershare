import { Advised } from '../command.ts';
import type { API, LISHNetworkConfig, NetworkInfo, NetworkMutationOutcome, NetworkMutationResponse } from '@shared';
import type { Command, Group } from '../command.ts';
import { MAKENET_VALUED, runMakenet } from '../makenet.ts';
import { failureText } from '../api-client.ts';
import { matchID } from '../match.ts';
import { fields, table } from '../output.ts';
import { COMPRESS_SUMMARY, mustNameNoFolder, outputFile, PATH_NOTE, mustSucceed } from './lish.ts';

/** What the help of a command says about naming a network. */
const NETWORK_NOTE = 'A network is named by its ID, or by the start of the ID when no other network begins the same way.';

/** Whether the node is in a network. One that is enabled is joined only once the node runs. */
const stateOf = (network: NetworkInfo): string => (network.enabled ? (network.joined === false ? 'enabled, not joined' : 'enabled') : 'disabled');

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
				networks.map(network => [network.networkID, network.name, stateOf(network), network.connected === undefined ? '-' : String(network.connected), String(network.bootstrapPeers.length)])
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
				['State', stateOf(network)],
				['Connected peers', network.connected === undefined ? undefined : String(network.connected)],
				['Peers in store', network.peersInStore === undefined ? undefined : String(network.peersInStore)],
				['Bootstrap peers', network.bootstrapPeers],
			])
		);
	},
};

/**
 * Add the networks of a file the node does not know, each stored and joined in one step of the
 * backend: a network that another client adds or replaces at the same moment is left as it is.
 *
 * @returns the answer an import gives, the networks that were there first, and what ended it before its last network.
 */
async function addUnknown(api: API, path: string, join: boolean): Promise<{ response: NetworkMutationResponse<LISHNetworkConfig[]>; taken: { name: string; networkID: string }[]; failure?: string }> {
	const [offered, known] = await Promise.all([api.lishnets.parseFromFile(path), api.lishnets.infoAll()]);
	const already = known.filter(network => offered.some(({ networkID }) => networkID === network.networkID));
	if (already.length > 0) throw new Advised(`Nothing imported: the node already knows ${already.map(named).join(', ')}`, OVERWRITE_ADVICE);
	const value: LISHNetworkConfig[] = [];
	const items: NonNullable<NetworkMutationOutcome<unknown>['items']> = [];
	const taken: { name: string; networkID: string }[] = [];
	let legacy = false;
	let failure: string | undefined;
	for (const network of new Map(offered.map(network => [network.networkID, network])).values()) {
		const config: LISHNetworkConfig = { ...network, enabled: join };
		let added: Awaited<ReturnType<typeof api.lishnets.addDetailed>>;
		try {
			added = await api.lishnets.addDetailed(config);
		} catch (error) {
			// The ones before it stay, and nobody else says so.
			if (value.length === 0) throw error;
			failure = `Stopped at ${named(network)}: ${failureText(error)}`;
			break;
		}
		if (!added.value) {
			taken.push(network);
			items.push({ networkID: network.networkID, stored: false, applied: false, transitioned: false, value: null });
			continue;
		}
		value.push(config);
		if ('legacy' in added) legacy = true;
		else items.push({ networkID: network.networkID, stored: true, applied: added.applied, transitioned: added.transitioned, value: null });
	}
	const whole = failure === undefined;
	return { response: legacy ? { legacy, value } : { stored: whole && items.every(item => item.stored), applied: whole && items.every(item => item.applied), transitioned: items.some(item => item.transitioned), value, items }, taken, ...(failure && { failure }) };
}

const named = (network: { name: string; networkID: string }): string => `${network.name} (${network.networkID})`;

const OVERWRITE_ADVICE = 'To replace it with what the file holds, repeat the command with --overwrite.';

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
		const file = invocation.args[0]!;
		const join = !invocation.has('--disabled');
		const { response, taken, failure } = invocation.has('--overwrite') ? { response: await api.lishnets.importFromFileDetailed(file, join), taken: [], failure: undefined } : await addUnknown(api, file, join);
		const legacy = 'legacy' in response;
		const notApplied = new Set(legacy ? [] : (response.items ?? []).filter(item => !item.applied).map(item => item.networkID));
		invocation.show(response, () => response.value.filter(network => !notApplied.has(network.networkID)).map(network => `Imported: ${named(network)}${legacy ? '; the backend did not report whether the running node applied it' : ''}`));
		const waiting = response.value.filter(network => notApplied.has(network.networkID));
		const unapplied = waiting.length > 0 ? `Saved, but the running node has not applied it yet: ${waiting.map(named).join(', ')}` : '';
		const refused = taken.length > 0 ? `Not imported, as the node has just been told of it by someone else: ${taken.map(named).join(', ')}` : '';
		const problems = [unapplied, refused, failure].filter(Boolean).join('. ');
		if (refused) throw new Advised(problems, OVERWRITE_ADVICE);
		if (problems) throw new Error(problems);
	},
};

const exportNetwork: Command = {
	name: 'export',
	summary: 'Have the backend write the network file of a network',
	args: ['<network>', '<file>'],
	options: [
		{ name: '--minify', summary: 'Write the JSON without line breaks and indentation' },
		{ name: '--compress', summary: COMPRESS_SUMMARY },
	],
	notes: [NETWORK_NOTE, PATH_NOTE],
	run: async invocation => {
		const { file, compress } = outputFile(invocation, 'network export');
		const { api } = await invocation.connect();
		const network = await findNetwork(api, invocation.args[0]!);
		await mustNameNoFolder(api, invocation, file);
		const response = await api.lishnets.exportToFile(network.networkID, file, invocation.has('--minify'), compress);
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
	commands: [list, show, { name: 'create', summary: 'Write a network file; needs no backend', connects: false, valued: MAKENET_VALUED, start: runMakenet }, importNetwork, exportNetwork, setEnabled('enable', 'Join a network the node knows'), setEnabled('disable', 'Leave a network and keep it for later'), deleteNetwork, peers],
};
