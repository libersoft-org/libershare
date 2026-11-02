import { createHash } from 'crypto';
import { type Database } from 'bun:sqlite';
import { CATALOG_LIMITS, CodedError, ErrorCodes, type IImageRef } from '@shared';
import { putCatalogImage, type CatalogKey } from '../db/catalog.ts';
import { CATALOG_IMAGE_LIMITS } from './catalog-limits.ts';
import { type CatalogBlobResponse } from './catalog-protocol.ts';

/** `sha256:` + hex of the original image bytes. */
export function catalogImageHash(data: Uint8Array): string {
	return 'sha256:' + createHash('sha256').update(data).digest('hex');
}

/** An image as the UI uploads it: the original bytes and what the UI measured when it showed them. */
export interface CatalogImageUpload {
	readonly data: Uint8Array;
	readonly mime: string;
	readonly width: number;
	readonly height: number;
}

/**
 * Store an uploaded original unchanged and reserve it for the item that will refer to it. No
 * format list and no decoding: the MIME type and dimensions are what the uploading UI saw.
 */
export function storeUploadedImage(db: Database, key: CatalogKey, upload: CatalogImageUpload, now: number): IImageRef {
	const { data, mime, width, height } = upload;
	if (data.byteLength === 0 || data.byteLength > CATALOG_IMAGE_LIMITS.maxImageBytes) throw new CodedError(ErrorCodes.CATALOG_IMAGE_INVALID, `size ${data.byteLength}`);
	if (!/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(mime) || Buffer.byteLength(mime) > CATALOG_LIMITS.maxMimeBytes) throw new CodedError(ErrorCodes.CATALOG_IMAGE_INVALID, 'mime');
	for (const value of [width, height]) if (!Number.isSafeInteger(value) || value < 0) throw new CodedError(ErrorCodes.CATALOG_IMAGE_INVALID, 'dimensions');
	const hash = catalogImageHash(data);
	// The same bytes stored earlier (e.g. fetched from a peer) keep their recorded type.
	const stored = putCatalogImage(db, key, { hash, mime, size: data.byteLength, data }, now + CATALOG_IMAGE_LIMITS.reservationMs);
	return { hash, mime: stored.mime, size: stored.size, width, height };
}

/** Asks one peer for one chunk of an image. */
export type CatalogBlobReader = (offset: number, signal: AbortSignal) => Promise<CatalogBlobResponse>;

/**
 * Pull an image from one peer chunk by chunk, within {@link CATALOG_IMAGE_LIMITS.fetchTimeoutMs}.
 * Every answer must keep the announced size and be exactly the chunk an honest peer sends from the
 * requested offset; the whole file must match the size and hash the item names. Anything else
 * throws, and nothing of it is stored.
 */
export async function fetchCatalogImage(read: CatalogBlobReader, expected: { hash: string; size: number }, signal: AbortSignal): Promise<Uint8Array> {
	if (expected.size <= 0 || expected.size > CATALOG_IMAGE_LIMITS.maxImageBytes) throw new Error('image size out of bounds');
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(CATALOG_IMAGE_LIMITS.fetchTimeoutMs)]);
	const data = new Uint8Array(expected.size);
	let offset = 0;
	while (offset < expected.size) {
		if (deadline.aborted) throw new Error('image fetch timed out');
		const answer = await read(offset, deadline);
		if (answer.size !== expected.size) throw new Error('peer announced another size');
		if (!(answer.data instanceof Uint8Array) || answer.data.byteLength !== Math.min(CATALOG_IMAGE_LIMITS.chunkBytes, expected.size - offset)) throw new Error('bad image chunk');
		data.set(answer.data, offset);
		offset += answer.data.byteLength;
	}
	if (catalogImageHash(data) !== expected.hash) throw new Error('image hash mismatch');
	return data;
}
