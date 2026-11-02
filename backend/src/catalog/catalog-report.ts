import { createHash } from 'node:crypto';
import sodium from 'libsodium-wrappers';
import { CATALOG_DOMAIN, CATALOG_LIMITS, CodedError, ErrorCodes, canonicalJSON, decodeSignature, encodeSignature } from '@shared';
import { ed25519KeyOfPeerID } from '../lish/manifest-signature.ts';
import { decode, encode } from '../protocol/codec.ts';
import { CATALOG_HASH_PATTERN, type CatalogEventSigner } from './catalog-event.ts';
import { CATALOG_REPORT_LIMITS } from './catalog-limits.ts';

await sodium.ready;

const NETWORK_ID_PATTERN = /^[0-9a-f]{64}$/;
const SIGNATURE_SHAPE = /^[A-Za-z0-9_-]{86}$/;
const LONE_SURROGATE = /\p{Cs}/u;
const SEALED_KEY_BYTES = sodium.crypto_secretbox_KEYBYTES + sodium.crypto_box_SEALBYTES;
const encoder = new TextEncoder();

/** Largest sealed content, in bytes: a full-size reason, name, ID and hash plus the encoding overhead and the MAC. */
const MAX_BOX_BYTES = sodium.crypto_secretbox_MACBYTES + CATALOG_REPORT_LIMITS.maxReasonBytes + CATALOG_LIMITS.maxNameBytes + CATALOG_LIMITS.maxLishIDBytes + 512;

/** `text` with lone surrogates replaced and cut to at most `maxBytes` of UTF-8 without splitting a character. */
export function wellFormedText(text: string, maxBytes: number): string {
	const clean = text.replace(/\p{Cs}/gu, '\uFFFD');
	let bytes = 0;
	let end = 0;
	for (const char of clean) {
		bytes += encoder.encode(char).length;
		if (bytes > maxBytes) break;
		end += char.length;
	}
	return clean.slice(0, end);
}

function invalid(detail: string): never {
	throw new CodedError(ErrorCodes.CATALOG_INVALID_EVENT, `report: ${detail}`);
}

/** What a report says, readable only by its recipients. */
export interface ReportContent {
	readonly lishID: string;
	/** Manifest hash and name of the item as the reporter saw it. */
	readonly manifestHash: string;
	readonly name: string;
	readonly reason: string;
}

/** The part of a report every recipient gets identically; the reporter signs it. */
export interface ReportCore {
	readonly v: 1;
	readonly catalog: string;
	readonly genesis: string;
	/** Canonical Ed25519 Peer ID of the signer. */
	readonly reporter: string;
	/** Reporter's clock; informative only. */
	readonly created: string;
	readonly nonce: Uint8Array;
	/** SHA-256 (hex) of the content key, so one report ID cannot carry different texts for different recipients. */
	readonly keyHash: string;
	/** The content under the random content key (XSalsa20-Poly1305). */
	readonly box: Uint8Array;
}

/** A report as it travels to one recipient: the signed core plus the content key sealed for that recipient. */
export interface ReportEnvelope extends ReportCore {
	readonly sig: string;
	readonly to: string;
	readonly key: Uint8Array;
}

/** A report this node created, before it is addressed to anyone. */
export interface CreatedReport {
	readonly id: string;
	readonly core: ReportCore;
	readonly sig: string;
	readonly contentKey: Uint8Array;
}

/** Decrypts a key sealed for the running node without ever handing out the private key. */
export interface ReportOpener {
	unsealAsNode(sealed: Uint8Array): Promise<Uint8Array>;
}

function textBytes(where: string, value: unknown, maxBytes: number, min = 1): string {
	if (typeof value !== 'string' || value.length > maxBytes || LONE_SURROGATE.test(value)) invalid(`${where} is not valid text`);
	const bytes = encoder.encode(value).length;
	if (bytes < min || bytes > maxBytes) invalid(`${where} is not text of ${min}-${maxBytes} bytes`);
	return value;
}

/** Check the content a reporter may send: a bounded reason and the item it names. */
export function checkReportContent(content: ReportContent): void {
	textBytes('lishID', content.lishID, CATALOG_LIMITS.maxLishIDBytes);
	textBytes('name', content.name, CATALOG_LIMITS.maxNameBytes);
	textBytes('reason', content.reason, CATALOG_REPORT_LIMITS.maxReasonBytes);
	if (!CATALOG_HASH_PATTERN.test(content.manifestHash)) invalid('manifestHash is not a catalog hash');
}

/** Bytes the signature and the ID cover: the core under the report domain, in canonical JSON. */
export function reportSignedBytes(core: ReportCore): Uint8Array {
	return encoder.encode(CATALOG_DOMAIN.report + canonicalJSON({ v: core.v, catalog: core.catalog, genesis: core.genesis, reporter: core.reporter, created: core.created, nonce: encodeSignature(core.nonce), keyHash: core.keyHash, box: encodeSignature(core.box) }));
}

/** ID of a report; every recipient computes the same one, so it is also the dedup key. */
export function reportID(core: ReportCore): string {
	return 'sha256:' + createHash('sha256').update(reportSignedBytes(core)).digest('hex');
}

/**
 * Encrypt `content` under a fresh random key and sign the result as the local node. Nobody can
 * read the content without the key, which is sealed once per recipient by {@link envelopeFor}.
 * The item name is made well-formed and cut to its limit; a content that still does not fit is refused.
 */
export async function createReport(signer: CatalogEventSigner, fields: { catalog: string; genesis: string; created: string; content: ReportContent }): Promise<CreatedReport> {
	const content: ReportContent = { ...fields.content, name: wellFormedText(fields.content.name, CATALOG_LIMITS.maxNameBytes) };
	checkReportContent(content);
	const contentKey = sodium.randombytes_buf(sodium.crypto_secretbox_KEYBYTES);
	const nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
	const box = sodium.crypto_secretbox_easy(encode({ lishID: content.lishID, manifestHash: content.manifestHash, name: content.name, reason: content.reason }), nonce, contentKey);
	if (box.length > MAX_BOX_BYTES) invalid('content is too large');
	const keyHash = createHash('sha256').update(contentKey).digest('hex');
	let core: ReportCore | undefined;
	const { signature } = await signer.signAsNode(reporter => {
		core = { v: 1, catalog: fields.catalog, genesis: fields.genesis, reporter, created: fields.created, nonce, keyHash, box };
		return reportSignedBytes(core);
	});
	return { id: reportID(core!), core: core!, sig: encodeSignature(signature), contentKey };
}

/** Address a report to one recipient: seal the content key to the key behind their Peer ID. */
export function envelopeFor(report: Pick<CreatedReport, 'core' | 'sig' | 'contentKey'>, recipient: string): ReportEnvelope {
	const edKey = ed25519KeyOfPeerID(recipient, detail => invalid(`recipient ${detail}`));
	const key = sodium.crypto_box_seal(report.contentKey, sodium.crypto_sign_ed25519_pk_to_curve25519(edKey.raw));
	return { ...report.core, sig: report.sig, to: recipient, key };
}

function bytesOf(where: string, value: unknown, min: number, max: number): Uint8Array {
	if (!(value instanceof Uint8Array) || value.byteLength < min || value.byteLength > max) invalid(`${where} is not ${min === max ? min : `${min}-${max}`} bytes`);
	return value;
}

/** Closed schema of an incoming envelope, checked before any cryptographic work. */
export function parseReportEnvelope(raw: unknown): ReportEnvelope {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('envelope is not an object');
	const fields = ['v', 'catalog', 'genesis', 'reporter', 'created', 'nonce', 'keyHash', 'box', 'sig', 'to', 'key'];
	const value = raw as Record<string, unknown>;
	for (const name of Object.keys(value)) if (!fields.includes(name)) invalid(`unknown field ${name.slice(0, 32)}`);
	for (const name of fields) if (!(name in value)) invalid(`missing field ${name}`);
	if (value['v'] !== 1) invalid('unsupported version');
	if (typeof value['catalog'] !== 'string' || !NETWORK_ID_PATTERN.test(value['catalog'])) invalid('catalog is not a network ID');
	if (typeof value['genesis'] !== 'string' || !CATALOG_HASH_PATTERN.test(value['genesis'])) invalid('genesis is not a catalog hash');
	for (const name of ['reporter', 'to'] as const) if (typeof value[name] !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{1,128}$/.test(value[name])) invalid(`${name} is not a Peer ID`);
	textBytes('created', value['created'], CATALOG_LIMITS.maxCreatedBytes);
	if (typeof value['keyHash'] !== 'string' || !/^[0-9a-f]{64}$/.test(value['keyHash'])) invalid('keyHash is not a SHA-256');
	if (typeof value['sig'] !== 'string' || !SIGNATURE_SHAPE.test(value['sig'])) invalid('invalid signature encoding');
	return {
		v: 1,
		catalog: value['catalog'] as string,
		genesis: value['genesis'] as string,
		reporter: value['reporter'] as string,
		created: value['created'] as string,
		keyHash: value['keyHash'] as string,
		nonce: bytesOf('nonce', value['nonce'], sodium.crypto_secretbox_NONCEBYTES, sodium.crypto_secretbox_NONCEBYTES),
		box: bytesOf('box', value['box'], sodium.crypto_secretbox_MACBYTES + 1, MAX_BOX_BYTES),
		sig: value['sig'] as string,
		to: value['to'] as string,
		key: bytesOf('key', value['key'], SEALED_KEY_BYTES, SEALED_KEY_BYTES),
	};
}

/** Whether the envelope's core is signed by its claimed reporter. */
export async function verifyReportSignature(envelope: ReportEnvelope): Promise<boolean> {
	const key = ed25519KeyOfPeerID(envelope.reporter, detail => {
		throw new CodedError(ErrorCodes.CATALOG_INVALID_SIGNATURE, `reporter ${detail}`);
	});
	return key.verify(reportSignedBytes(envelope), decodeSignature(envelope.sig));
}

/**
 * Decrypt the content of a report addressed to this node. Throws when the key was not sealed for
 * this node, the box was altered, or the plaintext is not a well-formed content.
 */
export async function openReport(envelope: ReportEnvelope, opener: ReportOpener): Promise<ReportContent> {
	let contentKey: Uint8Array;
	let plain: Uint8Array;
	try {
		contentKey = await opener.unsealAsNode(envelope.key);
		if (createHash('sha256').update(contentKey).digest('hex') !== envelope.keyHash) throw new Error('key does not match the signed hash');
		plain = sodium.crypto_secretbox_open_easy(envelope.box, envelope.nonce, contentKey);
	} catch {
		invalid('content cannot be decrypted by this node');
	}
	let parsed: unknown;
	try {
		parsed = decode(plain);
	} catch {
		invalid('content is not valid');
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) invalid('content is not an object');
	const value = parsed as Record<string, unknown>;
	const keys = Object.keys(value).sort().join(',');
	if (keys !== 'lishID,manifestHash,name,reason') invalid('content has unexpected fields');
	const content: ReportContent = { lishID: value['lishID'] as string, manifestHash: value['manifestHash'] as string, name: value['name'] as string, reason: value['reason'] as string };
	checkReportContent(content);
	return content;
}
