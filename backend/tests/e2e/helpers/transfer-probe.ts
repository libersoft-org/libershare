import { DataServer } from '../../../src/lish/data-server.ts';
import { ChunkDownloader } from '../../../src/protocol/chunk-downloader.ts';
import { type Network } from '../../../src/protocol/network.ts';
import { peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';

export type ProbeCommand = 'drain-downloads' | 'hold-second-write' | 'wait-write-held' | 'release-write' | 'remember-address' | 'block-peer' | 'block-outbound';
export interface ProbeRequest {
	type: 'transfer-probe';
	id: number;
	command: ProbeCommand;
	lishID?: string | undefined;
	/** `remember-address`: a full multiaddr ending in `/p2p/<peer ID>`; `block-*`: a peer ID. */
	address?: string | undefined;
}

interface ProbeNode {
	peerStore: { merge(id: unknown, data: unknown): Promise<unknown> };
	getConnections(): Array<{ remotePeer: { toString(): string }; close(): Promise<void> }>;
	components: { connectionGater: Record<string, ((...args: any[]) => unknown) | undefined> };
}
let network: Network | null = null;
/** Peers this node may not connect to: in both directions, or only by dialing them itself. */
const blocked = new Map<string, 'all' | 'outbound'>();
/** The running network of this backend, for probes that act on libp2p directly. */
export function setProbeNetwork(running: Network): void {
	network = running;
	const gater = (running as unknown as { node: ProbeNode | null }).node?.components.connectionGater;
	if (!gater) return;
	const denyDial = gater['denyDialPeer'];
	gater['denyDialPeer'] = async (peer: { toString(): string }) => blocked.has(peer.toString()) || (await denyDial?.call(gater, peer)) === true;
	const denyInbound = gater['denyInboundEncryptedConnection'];
	gater['denyInboundEncryptedConnection'] = async (peer: { toString(): string }, ...rest: unknown[]) => blocked.get(peer.toString()) === 'all' || (await denyInbound?.call(gater, peer, ...rest)) === true;
}

function probeNode(): ProbeNode {
	const node = (network as unknown as { node: ProbeNode | null } | null)?.node;
	if (!node) throw new Error('probe needs a running network');
	return node;
}

const runs = new Set<Promise<void>>();
const run = ChunkDownloader.prototype.run;
ChunkDownloader.prototype.run = function (): Promise<void> {
	const pending = run.call(this).finally(() => runs.delete(pending));
	runs.add(pending);
	return pending;
};

interface HeldWrite {
	count: number;
	entered: Promise<void>;
	onEntered: () => void;
	released: Promise<void>;
	release: () => void;
}
const holds = new Map<string, HeldWrite>();
const writeChunk = DataServer.prototype.writeChunk;
DataServer.prototype.writeChunk = async function (...args: Parameters<DataServer['writeChunk']>): Promise<void> {
	const hold = holds.get(args[1].id);
	if (hold && ++hold.count === 2) {
		hold.onEntered();
		await hold.released;
	}
	return writeChunk.apply(this, args);
};

async function handle(request: ProbeRequest): Promise<void> {
	if (request.command === 'drain-downloads') {
		// run() includes the disk write and the subsequent database counters.
		while (runs.size > 0) await Promise.all([...runs]);
		return;
	}
	if (request.command === 'remember-address') {
		// As if the peer had been met before: its address is known here.
		const address = multiaddr(request.address ?? '');
		const peer = address.getPeerId();
		if (!peer) throw new Error('remember-address needs an address with /p2p/');
		await probeNode().peerStore.merge(peerIdFromString(peer), { multiaddrs: [address] });
		return;
	}
	if (request.command === 'block-peer' || request.command === 'block-outbound') {
		const peer = request.address;
		if (!peer) throw new Error('a peer ID is required');
		blocked.set(peer, request.command === 'block-peer' ? 'all' : 'outbound');
		if (request.command === 'block-peer') for (const connection of probeNode().getConnections()) if (connection.remotePeer.toString() === peer) await connection.close();
		return;
	}
	const id = request.lishID;
	if (!id) throw new Error('LISH ID is required');
	if (request.command === 'hold-second-write') {
		if (holds.has(id)) throw new Error('Write hold already exists');
		const entered = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		holds.set(id, { count: 0, entered: entered.promise, onEntered: entered.resolve, released: released.promise, release: released.resolve });
		return;
	}
	const hold = holds.get(id);
	if (!hold) throw new Error('Write hold does not exist');
	if (request.command === 'wait-write-held') await hold.entered;
	else if (request.command === 'release-write') {
		hold.release();
		holds.delete(id);
	} else throw new Error('Unknown transfer probe command');
}

process.on('message', (message: unknown) => {
	const request = message as ProbeRequest;
	if (request?.type !== 'transfer-probe') return;
	void handle(request).then(
		() => process.send?.({ type: 'transfer-probe', id: request.id }),
		error => process.send?.({ type: 'transfer-probe', id: request.id, error: String(error) })
	);
});
