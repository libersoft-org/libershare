import type { PublicKey } from '@libp2p/interface';
import { peerIdFromString } from '@libp2p/peer-id';
import { CodedError, ErrorCodes, decodeSignature, isSignedLISH, signedManifestBytes, validateSignedLISHShape, type ILISH } from '@shared';

/** Outcome of checking a manifest's optional publisher signature. */
export type ManifestSignatureState = { readonly signed: false } | { readonly signed: true; readonly publisher: string };

function invalid(detail: string): never {
	throw new CodedError(ErrorCodes.LISH_INVALID_SIGNATURE, detail);
}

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
 * Verify the optional Ed25519 signature of a manifest against the public key embedded in its
 * `publisher` Peer ID. An unsigned manifest is valid and reported as such; a manifest that claims
 * a signature must carry a canonical Ed25519 Peer ID and a signature over the exact signed bytes.
 */
export async function verifyManifestSignature(lish: ILISH): Promise<ManifestSignatureState> {
	if (!isSignedLISH(lish)) return { signed: false };
	validateSignedLISHShape(lish);
	const publicKey = ed25519KeyOfPeerID(lish.publisher!, detail => invalid(`publisher ${detail}`));
	const ok = await publicKey.verify(signedManifestBytes(lish), decodeSignature(lish.signature!));
	if (!ok) invalid('signature does not match the manifest');
	return { signed: true, publisher: lish.publisher! };
}

/**
 * Publisher a manifest must carry: `string` for a known publisher, `null` for an explicitly
 * unsigned one, `undefined` when nothing is known yet.
 */
export type ExpectedPublisher = string | null | undefined;

/** Throw `LISH_PUBLISHER_MISMATCH` when the verified state does not match the expectation. */
export function assertExpectedPublisher(state: ManifestSignatureState, expected: ExpectedPublisher): void {
	if (expected === undefined) return;
	const actual = state.signed ? state.publisher : null;
	if (actual !== expected) throw new CodedError(ErrorCodes.LISH_PUBLISHER_MISMATCH, `expected ${expected ?? 'unsigned'}, got ${actual ?? 'unsigned'}`);
}
