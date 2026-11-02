import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { canonicalJSON, CodedError, decodeSignature, encodeSignature, ErrorCodes, formatUntrustedValue, type LISHNetworkDefinition } from '@shared';
import { cleanBootstrapList } from '../db/lishnets.ts';
import { ed25519KeyOfPeerID } from '../lish/manifest-signature.ts';

/** Domain prefix of the network ID derivation. */
export const LISHNET_ID_DOMAIN = 'libershare/lishnet-id/v1\n';
/** Domain prefix of the owner's signature over a network definition. */
export const LISHNET_SIGNATURE_DOMAIN = 'libershare/lishnet/v1\n';

/** Limits of a network definition; they keep a hostile `.lishnet` from costing more than a page of text. */
export const LISHNET_LIMITS = {
	maxNameBytes: 1024,
	maxDescriptionBytes: 16384,
	maxBootstrapPeers: 64,
	maxBootstrapPeerBytes: 1024,
} as const;

const SALT_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/;
const NETWORK_ID_PATTERN = /^[0-9a-f]{64}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const LONE_SURROGATE = /\p{Cs}/u;
const REQUIRED_FIELDS = ['v', 'networkID', 'owner', 'salt', 'name', 'bootstrapPeers', 'created', 'seq', 'sig'];
const OPTIONAL_FIELDS = ['description'];
const encoder = new TextEncoder();

function invalid(detail: string): never {
	throw new CodedError(ErrorCodes.NETWORK_INVALID, detail);
}

/** `networkID` of the network `owner` founded with `salt`: hex SHA-256 over both, domain-separated. */
export function deriveNetworkID(owner: string, salt: string): string {
	return createHash('sha256')
		.update(encoder.encode(LISHNET_ID_DOMAIN + canonicalJSON({ owner, salt })))
		.digest('hex');
}

/** Fresh random salt: 16 bytes, base64url without padding. Never a clock or a counter. */
export function newNetworkSalt(): string {
	return encodeSignature(randomBytes(16));
}

/** The object the owner signs: every definition field except `sig`; an empty description is absent. */
export function signedDefinitionPayload(definition: Omit<LISHNetworkDefinition, 'sig'>): Record<string, unknown> {
	const payload: Record<string, unknown> = {
		v: 1,
		networkID: definition.networkID,
		owner: definition.owner,
		salt: definition.salt,
		name: definition.name,
		bootstrapPeers: [...definition.bootstrapPeers],
		created: definition.created,
		seq: definition.seq,
	};
	if (definition.description) payload['description'] = definition.description;
	return payload;
}

/** Exact bytes of a definition the owner signs and every node verifies. */
export function signedDefinitionBytes(definition: Omit<LISHNetworkDefinition, 'sig'>): Uint8Array {
	return encoder.encode(LISHNET_SIGNATURE_DOMAIN + canonicalJSON(signedDefinitionPayload(definition)));
}

function text(name: string, value: unknown, maxBytes: number, required: boolean): string | undefined {
	if (value === undefined && !required) return undefined;
	if (typeof value !== 'string' || (required && value.length === 0) || value.length > maxBytes || encoder.encode(value).length > maxBytes || LONE_SURROGATE.test(value)) invalid(`${name} is not a string of at most ${maxBytes} bytes`);
	return value;
}

/**
 * Check the closed shape of a raw `.lishnet` entry and return it as a definition. The bootstrap
 * list must already be in its stored form, because a list the store would rewrite could never
 * verify again once read back.
 */
function parseDefinitionShape(raw: unknown): LISHNetworkDefinition {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('network definition is not an object');
	const data = raw as Record<string, unknown>;
	for (const key of Object.keys(data)) if (!REQUIRED_FIELDS.includes(key) && !OPTIONAL_FIELDS.includes(key)) invalid(`unknown field ${formatUntrustedValue(key)}`);
	for (const key of REQUIRED_FIELDS) if (data[key] === undefined) invalid(`missing field ${key}`);
	if (data['v'] !== 1) invalid(`unsupported definition version ${formatUntrustedValue(data['v'])}`);
	if (typeof data['networkID'] !== 'string' || !NETWORK_ID_PATTERN.test(data['networkID'])) invalid(`invalid networkID ${formatUntrustedValue(data['networkID'])}`);
	if (typeof data['owner'] !== 'string') invalid('invalid owner');
	if (typeof data['salt'] !== 'string' || !SALT_PATTERN.test(data['salt'])) invalid('invalid salt');
	if (typeof data['created'] !== 'string' || !TIMESTAMP.test(data['created'])) invalid(`invalid created ${formatUntrustedValue(data['created'])}`);
	const seq = data['seq'];
	if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) invalid('invalid seq');
	if (typeof data['sig'] !== 'string' || !SIGNATURE_PATTERN.test(data['sig'])) invalid('invalid signature encoding');
	const peers = data['bootstrapPeers'];
	if (!Array.isArray(peers) || peers.length > LISHNET_LIMITS.maxBootstrapPeers) invalid(`bootstrapPeers is not a list of at most ${LISHNET_LIMITS.maxBootstrapPeers}`);
	for (const peer of peers) text('bootstrap peer', peer, LISHNET_LIMITS.maxBootstrapPeerBytes, true);
	const cleaned = cleanBootstrapList(peers as string[]);
	if (cleaned.length !== peers.length || cleaned.some((peer, i) => peer !== peers[i])) invalid('bootstrapPeers is not in its normalized form');
	return {
		networkID: data['networkID'],
		owner: data['owner'],
		salt: data['salt'],
		name: text('name', data['name'], LISHNET_LIMITS.maxNameBytes, true)!,
		description: text('description', data['description'], LISHNET_LIMITS.maxDescriptionBytes, false) ?? '',
		bootstrapPeers: cleaned,
		created: data['created'],
		seq,
		sig: data['sig'],
	};
}

/**
 * Verify a network definition on any load path (file, URL, API, database): closed shape, a
 * canonical Ed25519 `owner`, an ID derived from `owner` and `salt`, and the owner's signature over
 * the exact signed bytes. Synchronous, so every parser can use it without changing shape.
 */
export function verifyNetworkDefinition(raw: unknown): LISHNetworkDefinition {
	const definition = parseDefinitionShape(raw);
	const key = ed25519KeyOfPeerID(definition.owner, detail => invalid(`owner ${detail}`));
	if (deriveNetworkID(definition.owner, definition.salt) !== definition.networkID) throw new CodedError(ErrorCodes.NETWORK_ID_MISMATCH, definition.networkID);
	const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: encodeSignature(key.raw) }, format: 'jwk' });
	if (!verify(null, signedDefinitionBytes(definition), publicKey, decodeSignature(definition.sig))) throw new CodedError(ErrorCodes.NETWORK_SIGNATURE_INVALID, definition.networkID);
	return definition;
}

/** Signer of network definitions: the running node identity. */
export interface DefinitionSigner {
	signAsNode(bytesFor: (author: string) => Uint8Array): Promise<{ author: string; signature: Uint8Array }>;
}

/** Fields of a definition the owner chooses; everything else is derived or versioned here. */
export type DefinitionContent = Pick<LISHNetworkDefinition, 'name' | 'description' | 'bootstrapPeers'>;

/**
 * Found a new network owned by the local node: fresh salt, derived ID, `seq` 1, signed. The
 * owner is whatever key signs, so the ID and the signature can never name two different nodes.
 */
export async function createNetworkDefinition(signer: DefinitionSigner, content: DefinitionContent, created: string = new Date().toISOString()): Promise<LISHNetworkDefinition> {
	const salt = newNetworkSalt();
	let unsigned: Omit<LISHNetworkDefinition, 'sig'> | undefined;
	const { signature } = await signer.signAsNode(owner => {
		unsigned = { networkID: deriveNetworkID(owner, salt), owner, salt, name: content.name, description: content.description, bootstrapPeers: cleanBootstrapList(content.bootstrapPeers), created, seq: 1 };
		return signedDefinitionBytes(unsigned);
	});
	return verifyNetworkDefinition({ ...signedDefinitionPayload(unsigned!), sig: encodeSignature(signature) });
}

/**
 * Next version of an existing definition with new content: `seq` + 1, signed again. Only the
 * owner can do it; any other node gets `NETWORK_NOT_OWNER` before anything is signed.
 */
export async function reviseNetworkDefinition(signer: DefinitionSigner, current: LISHNetworkDefinition, content: DefinitionContent): Promise<LISHNetworkDefinition> {
	let unsigned: Omit<LISHNetworkDefinition, 'sig'> | undefined;
	const { signature } = await signer.signAsNode(author => {
		if (author !== current.owner) throw new CodedError(ErrorCodes.NETWORK_NOT_OWNER, current.networkID);
		unsigned = { ...current, name: content.name, description: content.description, bootstrapPeers: cleanBootstrapList(content.bootstrapPeers), seq: current.seq + 1 };
		return signedDefinitionBytes(unsigned);
	});
	return verifyNetworkDefinition({ ...signedDefinitionPayload(unsigned!), sig: encodeSignature(signature) });
}

/** How an incoming verified definition relates to the stored one of the same network. */
export type DefinitionOrder = 'same' | 'newer' | 'older' | 'conflict';

/**
 * Order two verified versions of one network by `seq`. The same `seq` with other signed content
 * is a conflict: the owner signed two different versions, and neither may silently win.
 */
export function compareDefinitions(stored: LISHNetworkDefinition, incoming: LISHNetworkDefinition): DefinitionOrder {
	if (incoming.seq > stored.seq) return 'newer';
	if (incoming.seq < stored.seq) return 'older';
	return canonicalJSON(signedDefinitionPayload(incoming)) === canonicalJSON(signedDefinitionPayload(stored)) ? 'same' : 'conflict';
}
