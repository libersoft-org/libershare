import { describe, expect, it } from 'bun:test';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { encodeSignature, ErrorCodes, type ICatalogEvent, type ILISH } from '@shared';
import { catalogEventBytes, catalogEventHash, catalogGenesisHash, catalogManifestHash, signCatalogEvent, verifyCatalogEventBlob } from '../../../src/catalog/catalog-event.ts';
import { encode } from '../../../src/protocol/codec.ts';
import { identity, NETWORK_A, NETWORK_B } from './helpers.ts';

const alice = await identity(1);
const bob = await identity(2);
const GENESIS_A = catalogGenesisHash(NETWORK_A);
const target = { catalog: NETWORK_A, genesis: GENESIS_A };
const LONE_SURROGATE = String.fromCharCode(0xd800);

function draft(overrides: Partial<ICatalogEvent> = {}): Omit<ICatalogEvent, 'author'> {
	return {
		v: 1,
		catalog: NETWORK_A,
		genesis: GENESIS_A,
		kind: 'grant',
		via: 'genesis',
		parents: [],
		body: { subject: bob.peerID, role: 'publisher' },
		created: '2026-11-02T10:00:00.000Z',
		...overrides,
	} as Omit<ICatalogEvent, 'author'>;
}

/** Sign an arbitrary (possibly invalid) event without the signer's shape check. */
async function forge(event: unknown, key = alice.key): Promise<Uint8Array> {
	const signature = await key.sign(catalogEventBytes(event as ICatalogEvent));
	return encode({ event, sig: encodeSignature(signature) });
}

const CATEGORY_ID = 'c'.repeat(32);
const rejectedAs = (code: string) => expect.objectContaining({ code });
const sha256 = (text: string) => 'sha256:' + new Bun.CryptoHasher('sha256').update(text).digest('hex');

describe('catalog hashes', () => {
	it('derive the genesis hash from the network alone', () => {
		// Fixed vector: a changed domain prefix or genesis shape must break it.
		expect(GENESIS_A).toBe(sha256('libershare/catalog-genesis/v1\n{"catalog":"' + NETWORK_A + '","rules":1,"v":1}'));
		expect(catalogGenesisHash(NETWORK_B)).not.toBe(GENESIS_A);
	});

	it('pin one exact manifest version', () => {
		const lish = { id: 'x', created: '2026-11-02T10:00:00.000Z', chunkSize: 4, checksumAlgo: 'sha256', files: [{ path: 'a', size: 1, checksums: ['aa'] }] } as ILISH;
		const hash = catalogManifestHash(lish);
		expect(hash).toBe(sha256('libershare/catalog-manifest/v1\n{"checksumAlgo":"sha256","chunkSize":4,"created":"2026-11-02T10:00:00.000Z","directories":[],"files":[{"checksums":["aa"],"path":"a","size":1}],"id":"x"}'));
		expect(catalogManifestHash({ ...lish, directory: '/local', chunks: ['aa'] } as ILISH)).toBe(hash);
		// Storage keeps a nonce only with a publisher, so an unsigned manifest hashes the same with one.
		expect(catalogManifestHash({ ...lish, nonce: 'AAAAAAAAAAAAAAAAAAAAAA' })).toBe(hash);
		expect(catalogManifestHash({ ...lish, publisher: 'p', nonce: 'AAAAAAAAAAAAAAAAAAAAAA' })).not.toBe(catalogManifestHash({ ...lish, publisher: 'p', nonce: 'AAAAAAAAAAAAAAAAAAAAAQ' }));
		expect(catalogManifestHash({ ...lish, name: 'renamed' })).not.toBe(hash);
	});
});

describe('signed catalog events', () => {
	it('round-trip and hash the same on both sides', async () => {
		const signed = await signCatalogEvent(alice.signer, draft());
		expect(signed.event.author).toBe(alice.peerID);
		const verified = await verifyCatalogEventBlob(signed.blob, target);
		expect(verified.hash).toBe(signed.hash);
		expect(verified.hash).toBe(catalogEventHash(verified.event));
	});

	it('refuse any changed field after signing', async () => {
		const signed = await signCatalogEvent(alice.signer, draft());
		for (const change of [{ created: '2026-11-02T10:00:01.000Z' }, { body: { subject: bob.peerID, role: 'administrator' } }, { via: 'sha256:' + '0'.repeat(64) }]) {
			const tampered = encode({ event: { ...signed.event, ...change }, sig: signed.sig });
			await expect(verifyCatalogEventBlob(tampered, target)).rejects.toMatchObject(rejectedAs(ErrorCodes.CATALOG_INVALID_SIGNATURE));
		}
	});

	it('refuse an event of another network or another catalog', async () => {
		const other = await signCatalogEvent(alice.signer, draft({ catalog: NETWORK_B, genesis: catalogGenesisHash(NETWORK_B) }));
		await expect(verifyCatalogEventBlob(other.blob, target)).rejects.toMatchObject(rejectedAs(ErrorCodes.CATALOG_INVALID_EVENT));
		const wrongGenesis = await signCatalogEvent(alice.signer, draft({ genesis: catalogGenesisHash(NETWORK_B) }));
		await expect(verifyCatalogEventBlob(wrongGenesis.blob, target)).rejects.toMatchObject(rejectedAs(ErrorCodes.CATALOG_INVALID_EVENT));
	});

	it('refuse a signature by a key other than the author', async () => {
		const event = { ...draft(), author: alice.peerID };
		await expect(verifyCatalogEventBlob(await forge(event, bob.key), target)).rejects.toMatchObject(rejectedAs(ErrorCodes.CATALOG_INVALID_SIGNATURE));
	});

	it('refuse an author, grant subject or manifest publisher whose key is not Ed25519', async () => {
		const secp = await generateKeyPair('secp256k1');
		const secpID = peerIdFromPrivateKey(secp).toString();
		await expect(verifyCatalogEventBlob(await forge({ ...draft(), author: secpID }, secp), target)).rejects.toMatchObject(rejectedAs(ErrorCodes.CATALOG_INVALID_SIGNATURE));
		await expect(verifyCatalogEventBlob(await forge({ ...draft({ body: { subject: secpID, role: 'publisher' } }), author: alice.peerID }), target)).rejects.toMatchObject(rejectedAs(ErrorCodes.CATALOG_INVALID_EVENT));
		const put = { ...draft({ kind: 'put', body: { lishID: 'x', manifest: { hash: 'sha256:' + '1'.repeat(64), publisher: secpID }, name: 'n', totalSize: 1, fileCount: 1 } } as Partial<ICatalogEvent>), author: alice.peerID };
		await expect(verifyCatalogEventBlob(await forge(put), target)).rejects.toMatchObject(rejectedAs(ErrorCodes.CATALOG_INVALID_EVENT));
	});

	it('refuse values outside the closed schema', async () => {
		const base = { ...draft(), author: alice.peerID } as Record<string, unknown>;
		const putBody = { lishID: 'x', manifest: { hash: 'sha256:' + '1'.repeat(64) }, name: 'n', totalSize: 1, fileCount: 1 };
		const cases: Record<string, unknown>[] = [
			{ ...base, kind: 'comment' },
			{ ...base, extra: 1 },
			{ ...base, v: 2 },
			{ ...base, created: null },
			{ ...base, kind: 'put', body: { ...putBody, totalSize: 1.5 } },
			{ ...base, kind: 'put', body: { ...putBody, unknown: true } },
			{ ...base, kind: 'put', body: { ...putBody, tags: ['a', 'a'] } },
			{ ...base, kind: 'put', body: { ...putBody, name: '' } },
			{ ...base, kind: 'grant', body: { subject: bob.peerID, role: 'founder' } },
			{ ...base, parents: ['sha256:' + '2'.repeat(64), 'sha256:' + '1'.repeat(64)] },
			{ ...base, parents: Array.from({ length: 17 }, (_, i) => 'sha256:' + i.toString(16).padStart(64, '0')) },
			{ ...base, via: 'admin' },
			{ ...base, kind: 'put', body: { ...putBody, category: 'Films' } },
			{ ...base, kind: 'category', body: { id: CATEGORY_ID } },
			{ ...base, kind: 'category', body: { id: CATEGORY_ID, name: 'Films', deleted: true } },
			{ ...base, kind: 'category', body: { id: CATEGORY_ID, deleted: false } },
			{ ...base, kind: 'category', body: { id: CATEGORY_ID, name: '' } },
			{ ...base, kind: 'category', body: { id: CATEGORY_ID, name: 'x'.repeat(129) } },
			{ ...base, kind: 'category', body: { id: CATEGORY_ID.toUpperCase(), name: 'Films' } },
			{ ...base, kind: 'category', body: { id: CATEGORY_ID, name: 'Films', color: 'red' } },
		];
		for (const event of cases) {
			const blob = encode({ event, sig: encodeSignature(new Uint8Array(64)) });
			await expect(verifyCatalogEventBlob(blob, target)).rejects.toMatchObject(rejectedAs(ErrorCodes.CATALOG_INVALID_EVENT));
		}
	});

	it('accept category events and an item naming a category', async () => {
		for (const body of [
			{ id: CATEGORY_ID, name: 'Films' },
			{ id: CATEGORY_ID, deleted: true as const },
		]) {
			const signed = await signCatalogEvent(alice.signer, draft({ kind: 'category', body } as Partial<ICatalogEvent>));
			expect((await verifyCatalogEventBlob(signed.blob, target)).event.body).toEqual(body);
		}
		const put = { lishID: 'x', manifest: { hash: 'sha256:' + '1'.repeat(64) }, name: 'n', totalSize: 1, fileCount: 1, category: CATEGORY_ID };
		const signed = await signCatalogEvent(alice.signer, draft({ kind: 'put', body: put } as Partial<ICatalogEvent>));
		expect((await verifyCatalogEventBlob(signed.blob, target)).event.body).toEqual(put);
	});

	it('never sign an event outside the schema', async () => {
		const body = { lishID: 'x', manifest: { hash: 'sha256:' + '1'.repeat(64) }, name: 'x' + LONE_SURROGATE, totalSize: 1, fileCount: 1 };
		await expect(signCatalogEvent(alice.signer, draft({ kind: 'put', body } as Partial<ICatalogEvent>))).rejects.toMatchObject(rejectedAs(ErrorCodes.CATALOG_INVALID_EVENT));
	});

	it('never sign a grant or a manifest publisher that other nodes would refuse', async () => {
		// A mistyped Peer ID has the right alphabet; signed, it would be refused by every other node with all that follows it.
		await expect(signCatalogEvent(alice.signer, draft({ body: { subject: 'abc', role: 'publisher' } } as Partial<ICatalogEvent>))).rejects.toMatchObject(rejectedAs(ErrorCodes.CATALOG_INVALID_EVENT));
		const secpID = peerIdFromPrivateKey(await generateKeyPair('secp256k1')).toString();
		const body = { lishID: 'x', manifest: { hash: 'sha256:' + '1'.repeat(64), publisher: secpID }, name: 'n', totalSize: 1, fileCount: 1 };
		await expect(signCatalogEvent(alice.signer, draft({ kind: 'put', body } as Partial<ICatalogEvent>))).rejects.toMatchObject(rejectedAs(ErrorCodes.CATALOG_INVALID_EVENT));
	});

	it('refuse an item under the ID of a signed LISH that names no publisher', async () => {
		// A version 8 UUID is only ever made by signing: without a publisher the signature was taken off.
		const body = { lishID: '123add53-1166-8c2c-b024-1428dd1104aa', manifest: { hash: 'sha256:' + '1'.repeat(64) }, name: 'n', totalSize: 1, fileCount: 1 };
		await expect(signCatalogEvent(alice.signer, draft({ kind: 'put', body } as Partial<ICatalogEvent>))).rejects.toMatchObject(rejectedAs(ErrorCodes.CATALOG_INVALID_EVENT));
		const blob = encode({ event: { ...draft({ kind: 'put', body } as Partial<ICatalogEvent>), author: alice.peerID }, sig: encodeSignature(new Uint8Array(64)) });
		await expect(verifyCatalogEventBlob(blob, target)).rejects.toMatchObject(rejectedAs(ErrorCodes.CATALOG_INVALID_EVENT));
		const named = await signCatalogEvent(alice.signer, draft({ kind: 'put', body: { ...body, manifest: { ...body.manifest, publisher: alice.peerID } } } as Partial<ICatalogEvent>));
		expect((await verifyCatalogEventBlob(named.blob, target)).event.kind).toBe('put');
	});

	it('refuse an oversized blob before decoding it', async () => {
		await expect(verifyCatalogEventBlob(new Uint8Array(65537), target)).rejects.toMatchObject(rejectedAs(ErrorCodes.CATALOG_INVALID_EVENT));
	});
});
