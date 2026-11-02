import { api } from './api.ts';
import { type LISHNetworkConfig, type LISHNetworkDefinition, type LISHNetworkDraft, type NetworkMutationResponse } from '@shared';
import { translateError, tt } from './language.ts';
import { addNotification } from './notifications.ts';

// Storage Operations (async, using backend API)

export async function getNetworks(): Promise<LISHNetworkConfig[]> {
	return api.lishnets.list();
}

export async function getNetworkByID(networkID: string): Promise<LISHNetworkConfig | undefined> {
	return api.lishnets.get(networkID);
}

export async function addNetwork(network: LISHNetworkConfig): Promise<boolean> {
	return reportMutation(await api.lishnets.addDetailed(network), tt('settings.lishNetwork.networkAdded', { name: network.name }));
}

/** Found a new network owned by this node; the backend picks its ID and signs it. */
export async function createNetwork(network: LISHNetworkDraft): Promise<boolean> {
	return reportMutation(await api.lishnets.createDetailed(network), tt('settings.lishNetwork.networkAdded', { name: network.name }));
}

export async function updateNetwork(network: LISHNetworkConfig): Promise<boolean> {
	return reportMutation(await api.lishnets.updateDetailed(network), tt('settings.lishNetwork.networkUpdated', { name: network.name }));
}

export async function deleteNetwork(networkID: string): Promise<boolean> {
	return reportMutation(await api.lishnets.deleteDetailed(networkID), null);
}

export async function networkExists(networkID: string): Promise<boolean> {
	return api.lishnets.exists(networkID);
}

export async function addNetworkIfNotExists(network: LISHNetworkDefinition): Promise<boolean> {
	return reportMutation(await api.lishnets.addIfNotExistsDetailed(network), tt('settings.lishNetwork.networkAdded', { name: network.name }));
}

/** Save the whole list (order, enabled flags); warns when the running node has not caught up. */
export async function replaceNetworks(networks: LISHNetworkConfig[]): Promise<boolean> {
	return reportMutation(await api.lishnets.replaceDetailed(networks), null);
}

/** Switch a network on or off; distinguish saved changes from unconfirmed older replies. */
export async function setNetworkEnabled(networkID: string, enabled: boolean): Promise<boolean> {
	const result = await api.lishnets.setEnabled(networkID, enabled);
	if (result.stored === undefined && !(result.success && result.applied)) {
		addNotification(tt('settings.lishNetwork.changeUnconfirmed'), 'warning');
		return false;
	}
	if (result.stored === false) return false;
	if (!result.applied) addNotification(tt('settings.lishNetwork.savedNotApplied'), 'warning');
	return true;
}

/**
 * Save a network's bootstrap list and hand back the stored config — also when the node has not
 * applied it yet, which is then said in a warning.
 */
export async function updateNetworkBootstrapPeers(networkID: string, bootstrapPeers: string[], success: string | null = null): Promise<LISHNetworkConfig | null> {
	const response = await api.lishnets.updateBootstrapPeersDetailed(networkID, bootstrapPeers);
	return reportMutation(response, success) ? response.value : null;
}

/**
 * Tell the user what a network write did and return whether it was saved. Saved but not applied
 * is a warning, not a success; an older server's plain answer says only that it was saved.
 */
function reportMutation<T>(response: NetworkMutationResponse<T>, success: string | null): boolean {
	if ('legacy' in response) {
		if (!response.value) return false;
		addNotification(tt('settings.lishNetwork.savedUnconfirmed'), 'warning');
		return true;
	}
	if (!response.stored) return false;
	if (!response.applied) addNotification(tt('settings.lishNetwork.savedNotApplied'), 'warning');
	else if (success) addNotification(success, 'success');
	return true;
}

export async function getExistingNetworkIDs(): Promise<Set<string>> {
	const networks = await getNetworks();
	return new Set(networks.map(n => n.networkID));
}

// Network Data Conversion (for AddEdit form)

export interface NetworkFormData {
	id: string;
	name: string;
	description: string;
	/** For the owner the signed bootstrap list, for everyone else this node's own additions. */
	bootstrapServers: string[];
	/** Whether this node owns the network and so may change its signed name, description and peers. */
	owned?: boolean;
	/** Bootstrap peers the owner signed, shown read-only to other members. */
	signedServers?: string[];
}

/** Form data of a stored network; only its owner edits the signed part, others their local peers. */
export function networkToFormData(network: LISHNetworkConfig, localPeerID: string | undefined): NetworkFormData {
	const owned = network.owner === localPeerID;
	const servers = owned ? network.bootstrapPeers : network.localBootstrapPeers;
	return { id: network.networkID, name: network.name, description: network.description, bootstrapServers: servers.length > 0 ? [...servers] : [''], owned, signedServers: [...network.bootstrapPeers] };
}

/** The editable content of a network form. */
export function formDataToDraft(formData: NetworkFormData): LISHNetworkDraft {
	return { name: formData.name, description: formData.description, bootstrapPeers: formData.bootstrapServers.filter(s => s.trim() !== '') };
}

/**
 * Save a network from form data. A new network is founded by this node; an edit changes only
 * the content, and the backend signs a new version when this node owns the network.
 */
export async function saveNetworkFromForm(formData: NetworkFormData, existingNetworkID?: string): Promise<void> {
	if (!existingNetworkID) {
		await createNetwork(formDataToDraft(formData));
		return;
	}
	const existing = await getNetworkByID(existingNetworkID);
	if (!existing) return;
	if (formData.owned === false) await updateNetwork({ ...existing, localBootstrapPeers: formDataToDraft(formData).bootstrapPeers });
	else await updateNetwork({ ...existing, ...formDataToDraft(formData) });
}

// Public Network List Fetching

export interface FetchPublicNetworksResult {
	networks: LISHNetworkDefinition[];
	error: string | null;
}

export async function fetchPublicNetworks(url: string): Promise<FetchPublicNetworksResult> {
	try {
		const networks = await api.lishnets.parseFromURL(url);
		return { networks, error: null };
	} catch (e) {
		return { networks: [], error: translateError(e) };
	}
}
