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

/** MIME type of `data` by its leading bytes, when it is one of {@link CATALOG_IMAGE_MIMES}; else null. */
export function sniffImageMime(data: Uint8Array): string | null {
	const starts = (offset: number, bytes: readonly number[]): boolean => data.byteLength >= offset + bytes.length && bytes.every((byte, i) => data[offset + i] === byte);
	const ascii = (text: string): number[] => [...text].map(char => char.charCodeAt(0));
	if (starts(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
	if (starts(0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
	if (starts(0, ascii('GIF87a')) || starts(0, ascii('GIF89a'))) return 'image/gif';
	if (starts(0, ascii('RIFF')) && starts(8, ascii('WEBP'))) return 'image/webp';
	// "BM" alone is two printable letters; the pixel-data offset at byte 10 must also point inside the file.
	if (starts(0, ascii('BM')) && data.byteLength >= 26 && new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(10, true) < data.byteLength) return 'image/bmp';
	return null;
}

/**
 * Store an uploaded original unchanged and reserve it for the item that will refer to it. Only
 * types every WebView shows are accepted, recognised by their bytes, and recorded under the type
 * the bytes have, whatever the UI claimed. Dimensions are what the uploading UI saw.
 */
export function storeUploadedImage(db: Database, key: CatalogKey, upload: CatalogImageUpload, now: number): IImageRef {
	const { data, width, height } = upload;
	if (data.byteLength === 0 || data.byteLength > CATALOG_IMAGE_LIMITS.maxImageBytes) throw new CodedError(ErrorCodes.CATALOG_IMAGE_INVALID, `size ${data.byteLength}`);
	for (const value of [width, height]) if (!Number.isSafeInteger(value) || value < 0) throw new CodedError(ErrorCodes.CATALOG_IMAGE_INVALID, 'dimensions');
	const mime = sniffImageMime(data);
	if (!mime) throw new CodedError(ErrorCodes.CATALOG_IMAGE_UNSUPPORTED, `claimed ${upload.mime.slice(0, CATALOG_LIMITS.maxMimeBytes)}`);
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
