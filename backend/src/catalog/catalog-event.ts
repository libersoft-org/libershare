import { createHash } from 'node:crypto';
import { CATALOG_DOMAIN, CATALOG_EVENT_KINDS, CATALOG_GRANTABLE_ROLES, CATALOG_LIMITS, CATALOG_RULES_VERSION, CATALOG_VIA_GENESIS, CodedError, ErrorCodes, canonicalJSON, decodeSignature, encodeSignature, formatUntrustedValue, isDerivedLISHID, signedManifestPayload, type ICatalogEvent, type ICatalogGenesis, type ILISH, type ISignedCatalogEvent } from '@shared';
import { decode, encode } from '../protocol/codec.ts';
import { ed25519KeyOfPeerID } from '../lish/manifest-signature.ts';

/** `sha256:` + 64 lowercase hex digits: the form of every catalog hash. */
export const CATALOG_HASH_PATTERN: RegExp = /^sha256:[0-9a-f]{64}$/;
const NETWORK_ID_PATTERN = /^[0-9a-f]{64}$/;
const PEER_ID_SHAPE = /^[1-9A-HJ-NP-Za-km-z]{1,128}$/;
/** Form of a custom category ID: 16 random bytes in lowercase hex. */
export const CATALOG_CATEGORY_ID_PATTERN: RegExp = /^[0-9a-f]{32}$/;
const SIGNATURE_SHAPE = /^[A-Za-z0-9_-]{86}$/;
const LONE_SURROGATE = /\p{Cs}/u;
const EVENT_FIELDS = ['v', 'catalog', 'genesis', 'author', 'kind', 'via', 'parents', 'body', 'created'];
const encoder = new TextEncoder();

function invalid(detail: string): never {
	throw new CodedError(ErrorCodes.CATALOG_INVALID_EVENT, detail);
}

function sha256(text: string): string {
	return 'sha256:' + createHash('sha256').update(encoder.encode(text)).digest('hex');
}

/** The derived genesis of the one catalog of `networkID`. */
export function catalogGenesis(networkID: string): ICatalogGenesis {
	return { v: 1, catalog: networkID, rules: CATALOG_RULES_VERSION };
}

/** Hash of the genesis of `networkID`; every node holding the network computes the same value. */
export function catalogGenesisHash(networkID: string): string {
	return sha256(CATALOG_DOMAIN.genesis + canonicalJSON(catalogGenesis(networkID)));
}

/** Bytes an event's hash and signature both cover. */
export function catalogEventBytes(event: ICatalogEvent): Uint8Array {
	return encoder.encode(CATALOG_DOMAIN.event + canonicalJSON(event));
}

/** Hash of an event; it is also the event's identity in the DAG. */
export function catalogEventHash(event: ICatalogEvent): string {
	return 'sha256:' + createHash('sha256').update(catalogEventBytes(event)).digest('hex');
}

/**
 * Hash pinning one exact manifest version: ID, publisher, `created`, names, metadata and item
 * order, over the same normalized payload a manifest signature covers.
 */
export function catalogManifestHash(lish: ILISH): string {
	const payload = signedManifestPayload(lish);
	// Storage keeps a nonce only with a publisher, so the hash leaves out whatever an unsigned manifest carries there.
	if (lish.publisher === undefined) delete payload['nonce'];
	return sha256(CATALOG_DOMAIN.manifest + canonicalJSON(payload));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function exactKeys(where: string, value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
	if (!isPlainObject(value)) invalid(`${where} is not an object`);
	for (const key of Object.keys(value)) {
		if (!required.includes(key) && !optional.includes(key)) invalid(`${where}: unknown field ${formatUntrustedValue(key)}`);
		if (value[key] === undefined) invalid(`${where}: field ${key} is undefined`);
	}
	for (const key of required) if (!(key in value)) invalid(`${where}: missing field ${key}`);
	return value;
}

/** Refuse anything outside the canonical-JSON domain: null, floats, binary data, lone surrogates. */
function checkValueDomain(where: string, value: unknown, depth = 0): void {
	if (depth > 8) invalid(`${where} nests too deep`);
	if (typeof value === 'string') {
		if (LONE_SURROGATE.test(value)) invalid(`${where} is not valid Unicode`);
	} else if (typeof value === 'number') {
		if (!Number.isSafeInteger(value)) invalid(`${where} is not a safe integer`);
	} else if (typeof value === 'boolean') {
		// allowed
	} else if (Array.isArray(value)) {
		for (const item of value) checkValueDomain(where, item, depth + 1);
	} else if (isPlainObject(value)) {
		for (const [key, item] of Object.entries(value)) {
			if (LONE_SURROGATE.test(key)) invalid(`${where} has a key that is not valid Unicode`);
			checkValueDomain(`${where}.${key}`, item, depth + 1);
		}
	} else invalid(`${where} has a value of type ${value === null ? 'null' : typeof value}`);
}

function text(where: string, value: unknown, maxBytes: number, required = true): void {
	if (value === undefined && !required) return;
	if (typeof value !== 'string' || value.length === 0 || value.length > maxBytes || encoder.encode(value).length > maxBytes) invalid(`${where} is not a string of 1–${maxBytes} bytes`);
}

function hash(where: string, value: unknown): void {
	if (typeof value !== 'string' || !CATALOG_HASH_PATTERN.test(value)) invalid(`${where} is not a catalog hash`);
}

function peerID(where: string, value: unknown): void {
	if (typeof value !== 'string' || !PEER_ID_SHAPE.test(value)) invalid(`${where} is not a Peer ID`);
}

/**
 * A Peer ID an event names besides its author: it must be an Ed25519 key in its one canonical form.
 * Checked when an event is signed as well as when it is received: an event signed with anything
 * else is refused by every other node, and with it everything written after it.
 */
function namedPeer(where: string, value: unknown): void {
	peerID(where, value);
	ed25519KeyOfPeerID(value as string, detail => invalid(`${where} ${detail}`));
}

function count(where: string, value: unknown): void {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(`${where} is not a non-negative safe integer`);
}

function categoryID(where: string, value: unknown): void {
	if (typeof value !== 'string' || !CATALOG_CATEGORY_ID_PATTERN.test(value)) invalid(`${where} is not a category ID`);
}

function checkCategoryBody(value: unknown): void {
	const body = exactKeys('category body', value, ['id'], ['name', 'deleted']);
	categoryID('category id', body['id']);
	if ((body['name'] === undefined) === (body['deleted'] === undefined)) invalid('category body needs exactly one of name and deleted');
	if (body['deleted'] !== undefined && body['deleted'] !== true) invalid('category deleted is not true');
	text('category name', body['name'], CATALOG_LIMITS.maxCategoryNameBytes, false);
}

function checkPutBody(value: unknown): void {
	const body = exactKeys('put body', value, ['lishID', 'manifest', 'name', 'totalSize', 'fileCount'], ['description', 'tags', 'contentType', 'images', 'category']);
	if (body['category'] !== undefined) categoryID('category', body['category']);
	text('lishID', body['lishID'], CATALOG_LIMITS.maxLishIDBytes);
	const manifest = exactKeys('manifest', body['manifest'], ['hash'], ['publisher']);
	hash('manifest.hash', manifest['hash']);
	if (manifest['publisher'] !== undefined) namedPeer('manifest.publisher', manifest['publisher']);
	// A derived ID is only ever made by signing: a put under one that names no publisher would pin
	// a manifest whose signature was taken off, and bind the ID to it in this library for good.
	else if (isDerivedLISHID(body['lishID'])) invalid('lishID is the ID of a signed LISH, but the manifest names no publisher');
	text('name', body['name'], CATALOG_LIMITS.maxNameBytes);
	text('description', body['description'], CATALOG_LIMITS.maxDescriptionBytes, false);
	text('contentType', body['contentType'], CATALOG_LIMITS.maxContentTypeBytes, false);
	count('totalSize', body['totalSize']);
	count('fileCount', body['fileCount']);
	const tags = body['tags'];
	if (tags !== undefined) {
		if (!Array.isArray(tags) || tags.length > CATALOG_LIMITS.maxTags) invalid(`tags is not a list of at most ${CATALOG_LIMITS.maxTags}`);
		for (const tag of tags) text('tag', tag, CATALOG_LIMITS.maxTagBytes);
		if (new Set(tags).size !== tags.length) invalid('tags repeat');
	}
	const images = body['images'];
	if (images !== undefined) {
		if (!Array.isArray(images) || images.length > CATALOG_LIMITS.maxImages) invalid(`images is not a list of at most ${CATALOG_LIMITS.maxImages}`);
		for (const image of images) {
			const ref = exactKeys('image', image, ['hash', 'mime', 'size', 'width', 'height']);
			hash('image.hash', ref['hash']);
			text('image.mime', ref['mime'], CATALOG_LIMITS.maxMimeBytes);
			for (const key of ['size', 'width', 'height']) count(`image.${key}`, ref[key]);
		}
	}
}

/**
 * Closed schema of one event, checked before any signature work: exact fields per kind, every
 * text within its limit, hashes and Peer IDs in their one wire form, parents sorted and unique.
 */
export function validateCatalogEventShape(value: unknown): asserts value is ICatalogEvent {
	const event = exactKeys('event', value, EVENT_FIELDS);
	checkValueDomain('event', event);
	if (event['v'] !== 1) invalid(`unsupported event version ${formatUntrustedValue(event['v'])}`);
	if (typeof event['catalog'] !== 'string' || !NETWORK_ID_PATTERN.test(event['catalog'])) invalid('catalog is not a network ID');
	hash('genesis', event['genesis']);
	peerID('author', event['author']);
	const kind = event['kind'];
	if (typeof kind !== 'string' || !(CATALOG_EVENT_KINDS as readonly string[]).includes(kind)) invalid(`unknown kind ${formatUntrustedValue(kind)}`);
	if (event['via'] !== CATALOG_VIA_GENESIS) hash('via', event['via']);
	const parents = event['parents'];
	if (!Array.isArray(parents) || parents.length > CATALOG_LIMITS.maxParents) invalid(`parents is not a list of at most ${CATALOG_LIMITS.maxParents}`);
	for (let i = 0; i < parents.length; i++) {
		hash('parent', parents[i]);
		if (i > 0 && !(parents[i - 1] < parents[i])) invalid('parents are not sorted and unique');
	}
	text('created', event['created'], CATALOG_LIMITS.maxCreatedBytes);
	const body = event['body'];
	if (kind === 'grant') {
		const grant = exactKeys('grant body', body, ['subject', 'role']);
		namedPeer('subject', grant['subject']);
		if (!(CATALOG_GRANTABLE_ROLES as readonly unknown[]).includes(grant['role'])) invalid(`unknown role ${formatUntrustedValue(grant['role'])}`);
	} else if (kind === 'revoke') {
		// The founder gives up the role by revoking `genesis` itself; every other target is one grant.
		const target = exactKeys('revoke body', body, ['target'])['target'];
		if (target !== CATALOG_VIA_GENESIS) hash('target', target);
	} else if (kind === 'delete') {
		text('lishID', exactKeys('delete body', body, ['lishID'])['lishID'], CATALOG_LIMITS.maxLishIDBytes);
	} else if (kind === 'category') checkCategoryBody(body);
	else checkPutBody(body);
}

/** Wire form of a signed event: MessagePack `{ event, sig }`. */
export function encodeCatalogEventBlob(signed: ISignedCatalogEvent): Uint8Array {
	const blob = encode({ event: signed.event, sig: signed.sig });
	if (blob.byteLength > CATALOG_LIMITS.maxEventBytes) invalid(`event is larger than ${CATALOG_LIMITS.maxEventBytes} bytes`);
	return blob;
}

/** A verified event together with its hash and its original wire bytes. */
export interface IVerifiedCatalogEvent {
	readonly hash: string;
	readonly event: ICatalogEvent;
	readonly sig: string;
	readonly blob: Uint8Array;
}

/** The catalog an event must belong to: the network (with a verified ID) and its genesis hash. */
export interface CatalogTarget {
	readonly catalog: string;
	readonly genesis: string;
}

/**
 * Stateless admission of one event blob, cheapest checks first: size, bounded decoding, closed
 * schema, target catalog and genesis, then the Ed25519 signature of the author. Dedup and
 * causality are the store's job; nothing here looks at time or at the author's history.
 */
export async function verifyCatalogEventBlob(blob: Uint8Array, target: CatalogTarget): Promise<IVerifiedCatalogEvent> {
	if (blob.byteLength > CATALOG_LIMITS.maxEventBytes) invalid(`event is larger than ${CATALOG_LIMITS.maxEventBytes} bytes`);
	let decoded: unknown;
	try {
		decoded = decode(blob);
	} catch (error) {
		invalid(`undecodable event: ${error instanceof Error ? error.message : String(error)}`);
	}
	const envelope = exactKeys('envelope', decoded, ['event', 'sig']);
	validateCatalogEventShape(envelope['event']);
	const event = envelope['event'];
	if (event.catalog !== target.catalog) invalid('event belongs to another network');
	if (event.genesis !== target.genesis) invalid('event belongs to another catalog');
	const sig = envelope['sig'];
	if (typeof sig !== 'string' || !SIGNATURE_SHAPE.test(sig)) invalid('invalid signature encoding');
	const failSignature = (detail: string): never => {
		throw new CodedError(ErrorCodes.CATALOG_INVALID_SIGNATURE, detail);
	};
	const key = ed25519KeyOfPeerID(event.author, detail => failSignature(`author ${detail}`));
	const ok = await key.verify(catalogEventBytes(event), decodeSignature(sig));
	if (!ok) failSignature('signature does not match the event');
	return { hash: catalogEventHash(event), event, sig, blob };
}

/** Signer of catalog events: the running node's identity, never exposing its private key. */
export interface CatalogEventSigner {
	/** Sign the bytes built for the signing Peer ID; throws when the node is not running or its key is not Ed25519. */
	signAsNode(bytesFor: (author: string) => Uint8Array): Promise<{ author: string; signature: Uint8Array }>;
}

/** Sign `event` as the local node. The author is set from the signing key, not taken from the caller. */
export async function signCatalogEvent(signer: CatalogEventSigner, event: Omit<ICatalogEvent, 'author'>): Promise<IVerifiedCatalogEvent> {
	let full: ICatalogEvent | undefined;
	const { signature } = await signer.signAsNode(author => {
		full = { ...event, author } as ICatalogEvent;
		validateCatalogEventShape(full);
		return catalogEventBytes(full);
	});
	const signed = { event: full!, sig: encodeSignature(signature) };
	return { hash: catalogEventHash(signed.event), event: signed.event, sig: signed.sig, blob: encodeCatalogEventBlob(signed) };
}
