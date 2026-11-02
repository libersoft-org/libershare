import { createHash, createPrivateKey, sign } from 'node:crypto';
import { generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { encodeSignature, type LISHNetworkConfig } from '@shared';
import { cleanBootstrapList } from '../../../src/db/lishnets.ts';
import { deriveNetworkID, signedDefinitionBytes } from '../../../src/lishnet/lishnet-definition.ts';

const SEED = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i);
// PKCS#8 wrapper of a raw Ed25519 seed, so fixtures can sign synchronously with node:crypto.
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(SEED)]), format: 'der', type: 'pkcs8' });
const libp2pKey = await generateKeyPairFromSeed('Ed25519', SEED);

/** Peer ID of the node that owns every fixture network. */
export const TEST_OWNER_PEER_ID: string = peerIdFromPrivateKey(libp2pKey).toString();

/** `signAsNode` of the fixture owner, for mock nodes that must be able to sign a new version. */
export async function testOwnerSignAsNode(bytesFor: (author: string) => Uint8Array): Promise<{ author: string; signature: Uint8Array }> {
	return { author: TEST_OWNER_PEER_ID, signature: Uint8Array.from(sign(null, bytesFor(TEST_OWNER_PEER_ID), privateKey)) };
}

const labels = new Map<string, string>();

function saltOf(label: string): string {
	return encodeSignature(createHash('sha256').update(label).digest().subarray(0, 16));
}

/**
 * Network ID of the fixture network called `label`: derived from the fixture owner and a salt
 * fixed by the label, so a test can name it before the row exists.
 */
export function testNetworkID(label: string): string {
	const networkID = deriveNetworkID(TEST_OWNER_PEER_ID, saltOf(label));
	labels.set(networkID, label);
	return networkID;
}

/**
 * A stored network with a valid owner signature. `networkID` may be a {@link testNetworkID} or a
 * plain label; every other field defaults to an empty, disabled network at `seq` 1.
 */
export function testNetwork(fields: Partial<LISHNetworkConfig> & { networkID: string }): LISHNetworkConfig {
	const label = labels.get(fields.networkID) ?? fields.networkID;
	const salt = saltOf(label);
	const networkID = testNetworkID(label);
	const unsigned = {
		networkID,
		owner: TEST_OWNER_PEER_ID,
		salt,
		name: fields.name ?? label,
		description: fields.description ?? '',
		bootstrapPeers: cleanBootstrapList(fields.bootstrapPeers ?? []),
		created: fields.created || '2026-01-01T00:00:00.000Z',
		seq: fields.seq ?? 1,
	};
	const sig = encodeSignature(sign(null, signedDefinitionBytes(unsigned), privateKey));
	return { ...unsigned, sig, enabled: fields.enabled ?? false, localBootstrapPeers: fields.localBootstrapPeers ?? [] };
}
