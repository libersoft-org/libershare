import type { SuccessResponse } from '@shared';
import { Advised, type Command, type Group } from '../command.ts';
import { fields } from '../output.ts';
import { ADDRESS_TURNED_PATH, isAddressTurnedPath } from '../path-utils.ts';
import { mustSucceed } from './lish.ts';

const info: Command = {
	name: 'info',
	summary: 'Show the peer ID of the node and the addresses it listens on',
	run: async invocation => {
		const { api } = await invocation.connect();
		const node = await api.lishnets.getNodeInfo();
		if (!node) throw new Error('The node is not running');
		invocation.show(node, node =>
			fields([
				['Peer ID', node.peerID],
				['Addresses', node.addresses],
			])
		);
	},
};

const connect: Command = {
	name: 'connect',
	summary: 'Have the node dial a peer by its address',
	args: ['<multiaddr>'],
	notes: ['The address is a multiaddr that ends with the peer ID, such as /ip4/192.0.2.10/tcp/9090/p2p/<peer-id>.'],
	run: async invocation => {
		const multiaddr = invocation.args[0]!;
		if (isAddressTurnedPath(multiaddr)) throw new Advised(`Not an address: ${multiaddr}`, ADDRESS_TURNED_PATH);
		const { api } = await invocation.connect();
		const response = await api.call<SuccessResponse>('lishnets.connect', { multiaddr });
		mustSucceed(response, `connect to ${multiaddr}`);
		invocation.show({ ...response, multiaddr }, () => `Connected: ${multiaddr}`);
	},
};

/** `node`: the node the backend runs. */
export const node: Group = {
	name: 'node',
	summary: 'The node itself: who it is and whom it dials',
	commands: [info, connect],
};
