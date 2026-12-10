import { createHash, randomBytes } from 'node:crypto';
import { canonicalJSON, CodedError, encodeSignature, ErrorCodes, formatUntrustedValue, type LISHNetworkDefinition } from '@shared';
import { cleanBootstrapList } from '../db/lishnets.ts';
import { ed25519KeyOfPeerID } from '../lish/manifest-signature.ts';

/** Domain prefix of the network ID derivation. */
export const LISHNET_ID_DOMAIN = 'libershare/lishnet-id/v1\n';

/** Limits of a network definition; they keep a hostile `.lishnet` from costing more than a page of text. */
export const LISHNET_LIMITS = {
	maxNameBytes: 1024,
	maxDescriptionBytes: 16384,
	maxBootstrapPeers: 64,
	maxBootstrapPeerBytes: 1024,
} as const;

const SALT_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const NETWORK_ID_PATTERN = /^[0-9a-f]{64}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const LONE_SURROGATE = /\p{Cs}/u;
const REQUIRED_FIELDS = ['v', 'networkID', 'owner', 'salt', 'name', 'bootstrapPeers', 'created'];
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

function text(name: string, value: unknown, maxBytes: number, required: boolean): string | undefined {
	if (value === undefined && !required) return undefined;
	if (typeof value !== 'string' || (required && value.length === 0) || value.length > maxBytes || encoder.encode(value).length > maxBytes || LONE_SURROGATE.test(value)) invalid(`${name} is not a string of at most ${maxBytes} bytes`);
	return value;
}

/** Check the closed shape of a raw `.lishnet` entry and return it as a definition with a normalized bootstrap list. */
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
	const peers = data['bootstrapPeers'];
	if (!Array.isArray(peers) || peers.length > LISHNET_LIMITS.maxBootstrapPeers) invalid(`bootstrapPeers is not a list of at most ${LISHNET_LIMITS.maxBootstrapPeers}`);
	// Blank entries are allowed and dropped below, the way a bootstrap list from a form is stored.
	for (const peer of peers) text('bootstrap peer', peer, LISHNET_LIMITS.maxBootstrapPeerBytes, false);
	return {
		networkID: data['networkID'],
		owner: data['owner'],
		salt: data['salt'],
		name: text('name', data['name'], LISHNET_LIMITS.maxNameBytes, true)!,
		description: text('description', data['description'], LISHNET_LIMITS.maxDescriptionBytes, false) ?? '',
		bootstrapPeers: cleanBootstrapList(peers as string[]),
		created: data['created'],
	};
}

/**
 * Verify a network definition on any load path (file, URL, API, database): closed shape, a
 * canonical Ed25519 `owner` and an ID derived from `owner` and `salt`. Synchronous, so every
 * parser can use it without changing shape.
 */
export function verifyNetworkDefinition(raw: unknown): LISHNetworkDefinition {
	const definition = parseDefinitionShape(raw);
	ed25519KeyOfPeerID(definition.owner, detail => invalid(`owner ${detail}`));
	if (deriveNetworkID(definition.owner, definition.salt) !== definition.networkID) throw new CodedError(ErrorCodes.NETWORK_ID_MISMATCH, definition.networkID);
	return definition;
}

/** Fields of a definition the user chooses; owner, salt and ID are made here. */
export type DefinitionContent = Pick<LISHNetworkDefinition, 'name' | 'description' | 'bootstrapPeers'>;

/** Found a new network owned by `owner` (the local node): fresh salt and the ID derived from both. */
export function createNetworkDefinition(owner: string, content: DefinitionContent, created: string = new Date().toISOString()): LISHNetworkDefinition {
	const salt = newNetworkSalt();
	return verifyNetworkDefinition({ v: 1, networkID: deriveNetworkID(owner, salt), owner, salt, name: content.name, ...(content.description ? { description: content.description } : {}), bootstrapPeers: cleanBootstrapList(content.bootstrapPeers), created });
}
