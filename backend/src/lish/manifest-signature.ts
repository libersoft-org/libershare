import type { PrivateKey, PublicKey } from '@libp2p/interface';
import { peerIdFromPrivateKey, peerIdFromString } from '@libp2p/peer-id';
import { LISH_FORMAT_VERSION, encodeSignature, signedManifestBytes, type ILISH } from '@shared';
import { deriveLISHID, newLISHNonce } from './lish-id.ts';

/**
 * Public key of a canonical Ed25519 Peer ID. The Peer ID string is part of signed bytes wherever
 * it is used, so only its one canonical spelling counts; anything else goes to `fail`.
 */
export function ed25519KeyOfPeerID(text: string, fail: (detail: string) => never): PublicKey {
	let peerID;
	try {
		peerID = peerIdFromString(text);
	} catch {
		fail('is not a Peer ID');
	}
	if (peerID.toString() !== text) fail('is not in canonical form');
	if (peerID.type !== 'Ed25519' || !peerID.publicKey) fail('key is not Ed25519');
	return peerID.publicKey;
}

/**
 * Sign a manifest as its publisher. Signing gives the manifest the ID derived from the key and
 * the nonce, so the ID it had before is gone; the result is in the current format.
 */
export async function signManifestAs(key: PrivateKey, lish: ILISH, nonce: string = newLISHNonce()): Promise<ILISH> {
	const { signature: _old, ...unsigned } = lish;
	const publisher = peerIdFromPrivateKey(key).toString();
	const signed: ILISH = { ...unsigned, version: LISH_FORMAT_VERSION, id: deriveLISHID(publisher, nonce), publisher, nonce };
	return { ...signed, signature: encodeSignature(await key.sign(signedManifestBytes(signed))) };
}
