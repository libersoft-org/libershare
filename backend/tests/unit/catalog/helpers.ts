import { generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import sodium from 'libsodium-wrappers';
import type { PrivateKey } from '@libp2p/interface';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { CATALOG_VIA_GENESIS, type CatalogEventKind, type ICatalogEvent } from '@shared';
import { catalogGenesisHash, signCatalogEvent, type CatalogEventSigner, type IVerifiedCatalogEvent } from '../../../src/catalog/catalog-event.ts';

/** A deterministic Ed25519 test identity. */
export interface TestIdentity {
	readonly key: PrivateKey;
	readonly peerID: string;
	readonly signer: CatalogEventSigner;
	/** Opens a sealed box addressed to this identity, like the running node does. */
	unsealAsNode(sealed: Uint8Array): Promise<Uint8Array>;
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
		async unsealAsNode(sealed) {
			await sodium.ready;
			return sodium.crypto_box_seal_open(sealed, sodium.crypto_sign_ed25519_pk_to_curve25519(key.publicKey.raw), sodium.crypto_sign_ed25519_sk_to_curve25519(key.raw));
		},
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

/** Build and sign one event of the test catalog on network {@link NETWORK_A}. */
export async function signedEvent(author: TestIdentity, fields: { kind: CatalogEventKind; via?: string; parents?: string[]; body: unknown; created?: string; catalog?: string }): Promise<IVerifiedCatalogEvent> {
	const catalog = fields.catalog ?? NETWORK_A;
	return signCatalogEvent(author.signer, {
		v: 1,
		catalog,
		genesis: catalogGenesisHash(catalog),
		kind: fields.kind,
		via: fields.via ?? CATALOG_VIA_GENESIS,
		parents: [...(fields.parents ?? [])].sort(),
		body: fields.body,
		created: fields.created ?? '2026-11-02T10:00:00.000Z',
	} as Omit<ICatalogEvent, 'author'>);
}

/** Body of a `put` for an item with `lishID`. */
export function putBody(lishID: string, name: string = lishID, manifestByte: string = '1'): Record<string, unknown> {
	return { lishID, manifest: { hash: 'sha256:' + manifestByte.repeat(64) }, name, totalSize: 1, fileCount: 1 };
}
