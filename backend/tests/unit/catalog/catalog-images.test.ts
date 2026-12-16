import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ErrorCodes, type IImageRef } from '@shared';
import { catalogImageHash, fetchCatalogImage, sniffImageMime, storeUploadedImage, type CatalogBlobReader } from '../../../src/catalog/catalog-blobs.ts';
import { catalogGenesisHash } from '../../../src/catalog/catalog-event.ts';
import { CATALOG_IMAGE_LIMITS } from '../../../src/catalog/catalog-limits.ts';
import { answerCatalogRequest, parseCatalogRequest } from '../../../src/catalog/catalog-protocol.ts';
import { CatalogService } from '../../../src/catalog/catalog-service.ts';
import { rebuildCatalogState } from '../../../src/catalog/catalog-state.ts';
import { CatalogStore } from '../../../src/catalog/catalog-store.ts';
import { catalogImageRef, getCatalogImage, initCatalogTables, pruneCatalogImages, putCatalogImage, type CatalogKey } from '../../../src/db/catalog.ts';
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

	it('reserves an upload even when the same bytes were fetched first or again later', () => {
		const db = database();
		const image = { hash: catalogImageHash(PNG), mime: 'image/png', data: PNG, size: PNG.byteLength };
		putCatalogImage(db, KEY, image, null);
		storeUploadedImage(db, KEY, { data: PNG, mime: 'image/png', width: 1, height: 1 }, 1000);
		expect(pruneCatalogImages(db, KEY, 2000)).toBe(0);
		putCatalogImage(db, KEY, image, null);
		expect(pruneCatalogImages(db, KEY, 2000)).toBe(0);
		expect(pruneCatalogImages(db, KEY, 1001 + CATALOG_IMAGE_LIMITS.reservationMs)).toBe(1);
	});

	it('records the type the bytes have, whatever the UI claimed, and refuses empty or oversized uploads', () => {
		const db = database();
		expect(storeUploadedImage(db, KEY, { data: PNG, mime: 'text/html; x', width: 0, height: 0 }, 0).mime).toBe('image/png');
		const invalid = expect.objectContaining({ code: ErrorCodes.CATALOG_IMAGE_INVALID });
		expect(() => storeUploadedImage(db, KEY, { data: new Uint8Array(), mime: 'image/png', width: 1, height: 1 }, 0)).toThrow(invalid);
		expect(() => storeUploadedImage(db, KEY, { data: new Uint8Array(CATALOG_IMAGE_LIMITS.maxImageBytes + 1), mime: 'image/png', width: 1, height: 1 }, 0)).toThrow(invalid);
		expect(() => storeUploadedImage(db, KEY, { data: PNG, mime: 'image/png', width: -1, height: 1 }, 0)).toThrow(invalid);
	});

	it('accepts only PNG, JPEG, GIF, WebP and BMP, recognised by their bytes', () => {
		const bytes = (hex: string, pad = 32): Uint8Array => new Uint8Array([...Buffer.from(hex, 'hex'), ...new Uint8Array(pad)]);
		const ascii = (text: string): string => Buffer.from(text).toString('hex');
		const bmp = bytes(ascii('BM') + '00'.repeat(8) + '1a000000');
		expect(sniffImageMime(PNG)).toBe('image/png');
		expect(sniffImageMime(bytes('ffd8ffe0'))).toBe('image/jpeg');
		expect(sniffImageMime(bytes(ascii('GIF87a')))).toBe('image/gif');
		expect(sniffImageMime(bytes(ascii('GIF89a')))).toBe('image/gif');
		expect(sniffImageMime(bytes(ascii('RIFF') + '24000000' + ascii('WEBPVP8 ')))).toBe('image/webp');
		expect(sniffImageMime(bmp)).toBe('image/bmp');
		const refused: Record<string, Uint8Array> = {
			avif: bytes('00000020' + ascii('ftypavif')),
			heic: bytes('00000018' + ascii('ftypheic')),
			jxl: bytes('ff0a'),
			jxlContainer: bytes('0000000c' + ascii('JXL ') + '0d0a870a'),
			svg: bytes(ascii('<svg xmlns="http://www.w3.org/2000/svg">')),
			html: bytes(ascii('<!doctype html>')),
			wave: bytes(ascii('RIFF') + '24000000' + ascii('WAVEfmt ')),
			truncatedPNG: new Uint8Array(Buffer.from('89504e470d0a1a', 'hex')),
			textStartingWithBM: bytes(ascii('BMW drivers wanted') + 'ffffffff'),
		};
		const db = database();
		for (const [name, data] of Object.entries(refused)) {
			expect([name, sniffImageMime(data)]).toEqual([name, null]);
			expect(() => storeUploadedImage(db, KEY, { data, mime: 'image/png', width: 1, height: 1 }, 0)).toThrow(expect.objectContaining({ code: ErrorCodes.CATALOG_IMAGE_UNSUPPORTED }));
		}
	});

	it('reports the type already stored for the same bytes', () => {
		const db = database();
		storeUploadedImage(db, KEY, { data: PNG, mime: 'image/png', width: 1, height: 1 }, 0);
		expect(storeUploadedImage(db, KEY, { data: PNG, mime: 'image/x-other', width: 1, height: 1 }, 0).mime).toBe('image/png');
	});

	it('keeps a large original in chunks and returns it whole', () => {
		const db = database();
		const big = new Uint8Array(CATALOG_IMAGE_LIMITS.chunkBytes * 2 + 5).map((_, i) => i % 199);
		big.set(PNG.subarray(0, 8));
		const ref = storeUploadedImage(db, KEY, { data: big, mime: 'image/png', width: 1, height: 1 }, 0);
		expect(getCatalogImage(db, KEY, ref.hash)?.data).toEqual(big);
		expect(db.query('SELECT COUNT(*) AS n FROM catalog_image_chunks').get()).toEqual({ n: 3 });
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
		// One byte at a time would take millions of rounds: shorter chunks than an honest peer sends are refused.
		await expect(
			fetchCatalogImage(
				readerOf(big, (_, chunk) => ({ size: big.byteLength, data: chunk.subarray(0, 1) })),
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
			getNetwork: () => ({ signAsNode: founder.signer.signAsNode, unsealAsNode: founder.unsealAsNode, getRecentTopicMembers: () => [], getNodeInfo: () => ({ peerID: 'self' }), broadcast: async () => {}, getTopicPeers: () => Object.keys(peers), dialProtocolByPeerId: async () => Promise.reject(new Error('not used')) }),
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

	it('cancels a pending upload on reset', async () => {
		const db = database();
		const svc = service(db, {});
		await svc.compare(NETWORK_A);
		const upload = svc.uploadImage(NETWORK_A, { data: PNG, mime: 'image/png', width: 1, height: 1 });
		const reset = svc.reset(NETWORK_A);
		await expect(upload).rejects.toMatchObject({ code: ErrorCodes.CATALOG_NOT_FOUND });
		await reset;
		expect(getCatalogImage(db, KEY, catalogImageHash(PNG))).toBeNull();
	});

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
		await expect(svc.image(NETWORK_A, ref.hash, 'other-item')).rejects.toMatchObject({ code: ErrorCodes.CATALOG_IMAGE_NOT_FOUND });
	});

	it('retries a missing image after the library is reset and rebuilt', async () => {
		const db = database();
		const holder = database();
		const ref = storeUploadedImage(holder, KEY, { data: PNG, mime: 'image/png', width: 1, height: 1 }, 0);
		await catalogWithImage(holder, ref);
		await catalogWithImage(db, ref);
		const peers: Record<string, Database> = {};
		const svc = service(db, peers);
		await expect(svc.image(NETWORK_A, ref.hash)).rejects.toMatchObject({ code: ErrorCodes.CATALOG_IMAGE_NOT_FOUND });
		await svc.reset(NETWORK_A);
		await catalogWithImage(db, ref);
		peers['holder'] = holder;
		expect((await svc.image(NETWORK_A, ref.hash)).data).toEqual(PNG);
	});

	it('records a fetched image under the type its bytes have, not the one the item claims', async () => {
		const holder = database();
		const ref = storeUploadedImage(holder, KEY, { data: PNG, mime: 'image/png', width: 1, height: 1 }, 0);
		const claimed = { ...ref, mime: 'image/gif' };
		await catalogWithImage(holder, claimed);
		const db = database();
		await catalogWithImage(db, claimed);
		const svc = service(db, { holder });
		await Bun.sleep(20);
		expect((await svc.image(NETWORK_A, ref.hash)).mime).toBe('image/png');
		expect(getCatalogImage(db, KEY, ref.hash)?.mime).toBe('image/png');
	});

	it('fetches at most two images of a network at a time and does not ask again right after every peer failed', async () => {
		const ref = storeUploadedImage(database(), KEY, { data: PNG, mime: 'image/png', width: 1, height: 1 }, 0);
		const otherRef = storeUploadedImage(database(), KEY, { data: PNG.map((byte, i) => (i < 8 ? byte : 7)), mime: 'image/png', width: 1, height: 1 }, 0);
		const thirdRef = storeUploadedImage(database(), KEY, { data: PNG.map((byte, i) => (i < 8 ? byte : 9)), mime: 'image/png', width: 1, height: 1 }, 0);
		const db = database();
		const store = new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
		await store.admit(KEY, [await signedEvent(founder, { kind: 'put', body: { ...putBody('a'), images: [ref, otherRef, thirdRef] } })], { sourcePeer: 's', allowPending: false });
		rebuildCatalogState(db, KEY, founder.peerID);
		let running = 0;
		let most = 0;
		let opened = 0;
		const svc = new CatalogService({
			db,
			getNetwork: () => ({ signAsNode: founder.signer.signAsNode, unsealAsNode: founder.unsealAsNode, getRecentTopicMembers: () => [], getNodeInfo: () => ({ peerID: 'self' }), broadcast: async () => {}, getTopicPeers: () => ['empty'], dialProtocolByPeerId: async () => Promise.reject(new Error('not used')) }),
			networks: { trustedOwnerOf: () => founder.peerID, joinedNetworkIDs: () => [NETWORK_A], addMembershipListener: () => () => {} },
			freeDiskBytes: async () => 1e12,
			emit: () => {},
			// Comparison rounds open clients too; only image requests are counted.
			openClient: async peer => ({
				peer,
				heads: async () => Promise.reject(new Error('unused')),
				log: async () => Promise.reject(new Error('unused')),
				events: async () => Promise.reject(new Error('unused')),
				blob: async () => {
					running++;
					opened++;
					most = Math.max(most, running);
					await Bun.sleep(20);
					running--;
					return { size: 0, data: new Uint8Array() };
				},
				close: async () => {},
			}),
		});
		services.push(svc);
		svc.start();
		await Bun.sleep(20);
		const before = opened;
		const results = await Promise.allSettled([ref, otherRef, thirdRef].map(image => svc.image(NETWORK_A, image.hash)));
		expect(results.map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
		expect(most).toBe(CATALOG_IMAGE_LIMITS.fetchesPerNetwork);
		expect(opened - before).toBe(3);
		await expect(svc.image(NETWORK_A, ref.hash)).rejects.toMatchObject({ code: ErrorCodes.CATALOG_IMAGE_NOT_FOUND });
		expect(opened - before).toBe(3);
	});

	it('takes size and type from the item the caller names', async () => {
		const db = database();
		const ref = storeUploadedImage(database(), KEY, { data: PNG, mime: 'image/png', width: 1, height: 1 }, 0);
		const store = new CatalogStore({ db, networkOwner: () => founder.peerID, freeDiskBytes: async () => 1e12 });
		await store.admit(KEY, [await signedEvent(founder, { kind: 'put', body: { ...putBody('a-liar'), images: [{ ...ref, size: ref.size + 1, mime: 'image/x-wrong' }] } }), await signedEvent(founder, { kind: 'put', body: { ...putBody('b-honest', 'b-honest', '2'), images: [ref] } })], { sourcePeer: 's', allowPending: false });
		rebuildCatalogState(db, KEY, founder.peerID);
		expect(catalogImageRef(db, KEY, ref.hash, 'b-honest')).toEqual({ mime: 'image/png', size: ref.size });
		expect(catalogImageRef(db, KEY, ref.hash, 'missing')).toBeNull();
	});

	it('refuses an image no live item refers to without asking anyone', async () => {
		const db = database();
		const svc = service(db, {});
		await Bun.sleep(20);
		await expect(svc.image(NETWORK_A, catalogImageHash(PNG))).rejects.toMatchObject({ code: ErrorCodes.CATALOG_IMAGE_NOT_FOUND });
	});
});
