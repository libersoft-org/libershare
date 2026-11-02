import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ErrorCodes, type IImageRef } from '@shared';
import { catalogImageHash, fetchCatalogImage, storeUploadedImage, type CatalogBlobReader } from '../../../src/catalog/catalog-blobs.ts';
import { catalogGenesisHash } from '../../../src/catalog/catalog-event.ts';
import { CATALOG_IMAGE_LIMITS } from '../../../src/catalog/catalog-limits.ts';
import { answerCatalogRequest, parseCatalogRequest } from '../../../src/catalog/catalog-protocol.ts';
import { CatalogService } from '../../../src/catalog/catalog-service.ts';
import { rebuildCatalogState } from '../../../src/catalog/catalog-state.ts';
import { CatalogStore } from '../../../src/catalog/catalog-store.ts';
import { getCatalogImage, initCatalogTables, pruneCatalogImages, type CatalogKey } from '../../../src/db/catalog.ts';
import { identity, NETWORK_A, putBody, signedEvent } from './helpers.ts';

const founder = await identity(70);
const KEY: CatalogKey = { networkID: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A) };
const PNG = new Uint8Array(Buffer.from('89504e470d0a1a0a' + 'ab'.repeat(1500), 'hex'));
const services: CatalogService[] = [];

afterEach(async () => {
	for (const service of services.splice(0)) await service.stop();
});

function database(): Database {
	const db = new Database(':memory:');
	initCatalogTables(db);
	return db;
}

/** A catalog whose one item shows `image`, with the derived tables built. */
async function catalogWithImage(db: Database, image: IImageRef): Promise<void> {
	const store = new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
	await store.admit(KEY, [await signedEvent(founder, { kind: 'put', body: { ...putBody('item'), images: [image] } })], { sourcePeer: 's', allowPending: false });
	rebuildCatalogState(db, KEY, founder.peerID);
}

function readerOf(data: Uint8Array, tamper: (offset: number, chunk: Uint8Array) => { size: number; data: Uint8Array } = (_, chunk) => ({ size: data.byteLength, data: chunk })): CatalogBlobReader {
	return async offset => tamper(offset, data.subarray(offset, offset + CATALOG_IMAGE_LIMITS.chunkBytes));
}

describe('uploading an image', () => {
	it('keeps the original bytes, hashes them and reserves them for a day', () => {
		const db = database();
		const ref = storeUploadedImage(db, KEY, { data: PNG, mime: 'image/png', width: 10, height: 20 }, 1000);
		expect(ref).toEqual({ hash: catalogImageHash(PNG), mime: 'image/png', size: PNG.byteLength, width: 10, height: 20 });
		expect(getCatalogImage(db, KEY, ref.hash)?.data).toEqual(PNG);
		expect(pruneCatalogImages(db, KEY, 1000 + CATALOG_IMAGE_LIMITS.reservationMs - 1)).toBe(0);
		expect(pruneCatalogImages(db, KEY, 1000 + CATALOG_IMAGE_LIMITS.reservationMs + 1)).toBe(1);
	});

	it('accepts any MIME type but refuses empty, oversized or malformed uploads', () => {
		const db = database();
		expect(storeUploadedImage(db, KEY, { data: PNG, mime: 'image/x-made-up+xml', width: 0, height: 0 }, 0).mime).toBe('image/x-made-up+xml');
		const invalid = expect.objectContaining({ code: ErrorCodes.CATALOG_IMAGE_INVALID });
		expect(() => storeUploadedImage(db, KEY, { data: new Uint8Array(), mime: 'image/png', width: 1, height: 1 }, 0)).toThrow(invalid);
		expect(() => storeUploadedImage(db, KEY, { data: new Uint8Array(CATALOG_IMAGE_LIMITS.maxImageBytes + 1), mime: 'image/png', width: 1, height: 1 }, 0)).toThrow(invalid);
		expect(() => storeUploadedImage(db, KEY, { data: PNG, mime: 'text/html; x', width: 1, height: 1 }, 0)).toThrow(invalid);
		expect(() => storeUploadedImage(db, KEY, { data: PNG, mime: 'image/png', width: -1, height: 1 }, 0)).toThrow(invalid);
	});
});

describe('fetching an image chunk by chunk', () => {
	const big = new Uint8Array(CATALOG_IMAGE_LIMITS.chunkBytes * 2 + 7).map((_, i) => i % 251);
	const expected = { hash: catalogImageHash(big), size: big.byteLength };

	it('reassembles the original across chunks', async () => {
		expect(await fetchCatalogImage(readerOf(big), expected, AbortSignal.timeout(5000))).toEqual(big);
	});

	it('refuses another size, a chunk past the end, an empty or oversized chunk and other content', async () => {
		const signal = AbortSignal.timeout(5000);
		await expect(
			fetchCatalogImage(
				readerOf(big, (_, chunk) => ({ size: big.byteLength + 1, data: chunk })),
				expected,
				signal
			)
		).rejects.toThrow('another size');
		await expect(
			fetchCatalogImage(
				readerOf(big, (_, _chunk) => ({ size: big.byteLength, data: new Uint8Array() })),
				expected,
				signal
			)
		).rejects.toThrow('bad image chunk');
		await expect(
			fetchCatalogImage(
				readerOf(big, (_, _chunk) => ({ size: big.byteLength, data: new Uint8Array(CATALOG_IMAGE_LIMITS.chunkBytes + 1) })),
				expected,
				signal
			)
		).rejects.toThrow('bad image chunk');
		const flipped = big.slice();
		flipped[3] = flipped[3]! ^ 1;
		await expect(fetchCatalogImage(readerOf(flipped), expected, signal)).rejects.toThrow('hash mismatch');
	});
});

describe('serving images to peers', () => {
	it('serves only images of live items, in bounded chunks', async () => {
		const db = database();
		const ref = storeUploadedImage(db, KEY, { data: PNG, mime: 'image/png', width: 1, height: 1 }, Date.now());
		const ask = (hash: string, offset: number) => answerCatalogRequest({ db, hasCatalog: () => true }, parseCatalogRequest({ type: 'blob', catalog: KEY.networkID, genesis: KEY.genesis, hash, offset })!);
		// Uploaded but not referenced yet: a reservation is not public.
		expect(ask(ref.hash, 0)).toEqual({ error: 'not-found' });
		await catalogWithImage(db, ref);
		expect(ask(ref.hash, 0)).toEqual({ size: PNG.byteLength, data: PNG });
		expect(ask(ref.hash, PNG.byteLength)).toEqual({ error: 'not-found' });
		expect(parseCatalogRequest({ type: 'blob', catalog: KEY.networkID, genesis: KEY.genesis, hash: ref.hash, offset: -1 })).toBeNull();
	});

	it('drops an image once no live item refers to it', async () => {
		const db = database();
		const ref = storeUploadedImage(db, KEY, { data: PNG, mime: 'image/png', width: 1, height: 1 }, 0);
		await catalogWithImage(db, ref);
		expect(pruneCatalogImages(db, KEY, Number.MAX_SAFE_INTEGER)).toBe(0);
		const store = new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
		const head = db.query<{ hash: string }, []>('SELECT hash FROM catalog_heads').get()!.hash;
		await store.admit(KEY, [await signedEvent(founder, { kind: 'delete', parents: [head], body: { lishID: 'item' } })], { sourcePeer: 's', allowPending: false });
		rebuildCatalogState(db, KEY, founder.peerID);
		expect(pruneCatalogImages(db, KEY, Number.MAX_SAFE_INTEGER)).toBe(1);
	});
});

describe('catalog service image', () => {
	function service(db: Database, peers: Record<string, Database>): CatalogService {
		const instance = new CatalogService({
			db,
			getNetwork: () => ({ signAsNode: founder.signer.signAsNode, getNodeInfo: () => ({ peerID: 'self' }), broadcast: async () => {}, getTopicPeers: () => Object.keys(peers), dialProtocolByPeerId: async () => Promise.reject(new Error('not used')) }),
			networks: { trustedOwnerOf: () => founder.peerID, joinedNetworkIDs: () => [NETWORK_A], addMembershipListener: () => () => {} },
			freeDiskBytes: async () => 1e12,
			emit: () => {},
			openClient: async peer => ({
				peer,
				heads: async () => Promise.reject(new Error('unused')),
				log: async () => Promise.reject(new Error('unused')),
				events: async () => Promise.reject(new Error('unused')),
				blob: async (key, hash, offset) => answerCatalogRequest({ db: peers[peer]!, hasCatalog: () => true }, { type: 'blob', catalog: key.networkID, genesis: key.genesis, hash, offset }) as never,
				close: async () => {},
			}),
		});
		services.push(instance);
		instance.start();
		return instance;
	}

	it('pulls a missing image from a peer that has it, verifies and keeps it', async () => {
		const holder = database();
		const ref = storeUploadedImage(holder, KEY, { data: PNG, mime: 'image/png', width: 1, height: 1 }, 0);
		await catalogWithImage(holder, ref);
		const empty = database();
		await catalogWithImage(empty, ref);
		const db = database();
		await catalogWithImage(db, ref);
		const svc = service(db, { empty, holder });
		await Bun.sleep(20);
		const image = await svc.image(NETWORK_A, ref.hash);
		expect(image.data).toEqual(PNG);
		expect(getCatalogImage(db, KEY, ref.hash)?.data).toEqual(PNG);
	});

	it('refuses an image no live item refers to without asking anyone', async () => {
		const db = database();
		const svc = service(db, {});
		await Bun.sleep(20);
		await expect(svc.image(NETWORK_A, catalogImageHash(PNG))).rejects.toMatchObject({ code: ErrorCodes.CATALOG_IMAGE_NOT_FOUND });
	});
});
