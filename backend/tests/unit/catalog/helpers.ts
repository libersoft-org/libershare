import { generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import type { PrivateKey } from '@libp2p/interface';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import type { CatalogEventSigner } from '../../../src/catalog/catalog-event.ts';

/** A deterministic Ed25519 test identity. */
export interface TestIdentity {
	readonly key: PrivateKey;
	readonly peerID: string;
	readonly signer: CatalogEventSigner;
}

/** Ed25519 identity derived from a one-byte seed, so tests are reproducible. */
export async function identity(seed: number): Promise<TestIdentity> {
	const key = await generateKeyPairFromSeed(
		'Ed25519',
		Uint8Array.from({ length: 32 }, (_, i) => (seed + i) & 0xff)
	);
	const peerID = peerIdFromPrivateKey(key).toString();
	return {
		key,
		peerID,
		signer: {
			async signAsNode(bytesFor) {
				return { author: peerID, signature: await key.sign(bytesFor(peerID)) };
			},
		},
	};
}

/** A network ID in its wire form (64 lowercase hex digits). */
export const NETWORK_A: string = 'a'.repeat(64);
/** A second network ID. */
export const NETWORK_B: string = 'b'.repeat(64);
