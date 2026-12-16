import { type ILISH } from './lish.ts';

/** Category of a library item when the publisher gives none; anything unknown is `other`. */
export type CatalogContentType = 'video' | 'audio' | 'image' | 'document' | 'archive' | 'software' | 'other';

/** Every automatic category; a content type outside it (from another client) is filed under `other`. */
export const CATALOG_CONTENT_TYPES: readonly CatalogContentType[] = ['video', 'audio', 'image', 'document', 'archive', 'software', 'other'];

const BY_EXTENSION: Readonly<Record<string, CatalogContentType>> = Object.fromEntries(
	(
		[
			['video', 'mp4 mkv avi mov webm m4v wmv flv mpg mpeg ts m2ts mts vob ogv 3gp'],
			['audio', 'mp3 flac wav ogg opus m4a aac wma ac3 dts mka ape wv aiff'],
			['image', 'jpg jpeg png gif webp avif bmp tif tiff svg heic'],
			['document', 'pdf epub mobi txt md doc docx odt rtf xls xlsx ods ppt pptx odp'],
			['archive', 'zip 7z rar tar gz bz2 xz zst iso'],
			['software', 'exe msi dmg pkg deb rpm appimage apk'],
		] as const
	).flatMap(([type, list]) => list.split(' ').map(ext => [ext, type]))
);

/**
 * Suggest a category from the names and extensions of the manifest's files: the type holding most
 * of the bytes wins, so a film with its subtitles is a video. The UI preselects it when an item is
 * added, and the user can pick another one then or later.
 */
export function suggestContentType(lish: { readonly files?: ReadonlyArray<Pick<NonNullable<ILISH['files']>[number], 'path' | 'size'>> | undefined }): CatalogContentType {
	const bytes = new Map<CatalogContentType, number>();
	for (const file of lish.files ?? []) {
		const ext = /\.([^./]+)$/.exec(file.path)?.[1]?.toLowerCase() ?? '';
		const type = BY_EXTENSION[ext] ?? 'other';
		bytes.set(type, (bytes.get(type) ?? 0) + Math.max(file.size, 1));
	}
	let best: CatalogContentType = 'other';
	let most = 0;
	for (const [type, size] of bytes) if (size > most) [best, most] = [type, size];
	return best;
}
