import type { ILISH } from '@shared';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join, sep } from 'node:path';
import { directoriesOf } from './dataset-transfer.ts';

/** A path in the form that two names of one entry share on a disk that ignores case or Unicode form. */
export function comparable(path: string): string {
	return path.normalize('NFC').toLowerCase();
}

/** The real path of a directory. What does not exist keeps its name in the real path of what is above it. */
export function realPathOf(directory: string): Promise<string> {
	return realpath(directory).catch(async () => {
		const parent = dirname(directory);
		return parent === directory ? directory : join(await realPathOf(parent), basename(directory));
	});
}

/** Whether a real path may be `directory` or lie in it: names that differ only in case count as one. */
function mayBeIn(path: string, directory: string): boolean {
	const [inner, outer] = [comparable(path), comparable(directory)];
	return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
}

/** Whether one of two real paths may lie in the other or be the same. */
export function mayOverlap(a: string, b: string): boolean {
	return mayBeIn(a, b) || mayBeIn(b, a);
}

/**
 * Finds which entries of a dataset in `place`, a real path, other datasets have as well. Two names
 * that differ only in case are one entry or two depending on the disk, so the disk is asked.
 */
export class DatasetUsage {
	private readonly place: string;
	private readonly entries = new Map<string, string[]>();
	private readonly used = new Set<string>();
	private readonly looked = new Set<string>();
	private readonly listings = new Map<string, Promise<ReadonlySet<string> | null>>();

	constructor(place: string, manifest: ILISH) {
		this.place = place;
		for (const path of [...(manifest.files ?? []).map(file => file.path), ...directoriesOf(manifest), '']) {
			const key = comparable(join(place, path));
			const same = this.entries.get(key);
			if (same) same.push(path);
			else this.entries.set(key, [path]);
		}
	}

	/** Whether a file or directory of the dataset, `''` for its root, is one of another dataset or holds one. */
	readonly isUsed = (path: string): boolean => this.used.has(path);

	/** Whether removing the files and directories of the dataset, its root only `withRoot`, may get in the way of reading `path`, a real path. */
	mayDisturb(path: string, withRoot: boolean): boolean {
		// Reading the whole place, or a directory above it, meets every file that goes.
		if (mayBeIn(this.place, path)) return true;
		// A directory is renamed for a moment when it is removed, also one that then turns out not to be empty.
		for (let entry = path; mayBeIn(entry, this.place); entry = dirname(entry)) {
			if (this.entries.get(comparable(entry))?.some(own => own !== '' || withRoot)) return true;
			if (dirname(entry) === entry) break;
		}
		return false;
	}

	/** Take in a dataset stored in `root`, a real path. */
	async add(root: string, manifest: ILISH): Promise<void> {
		for (const path of ['', ...(manifest.files ?? []).map(file => file.path), ...(manifest.directories ?? []).map(directory => directory.path)]) {
			// Up to the place itself, so that the directories above an entry stay with it.
			for (let entry = join(root, path); !this.looked.has(entry) && mayBeIn(entry, this.place); entry = dirname(entry)) {
				this.looked.add(entry);
				for (const own of this.entries.get(comparable(entry)) ?? []) if (await this.isSame(join(this.place, own), entry)) this.used.add(own);
			}
		}
	}

	/** Whether two paths that are {@link comparable} name one entry of the disk. When in doubt they do. */
	private async isSame(a: string, b: string): Promise<boolean> {
		// The letter of a drive has no case.
		if (a === b || dirname(a) === a) return true;
		if (!(await this.isSame(dirname(a), dirname(b)))) return false;
		if (basename(a) === basename(b)) return true;
		const names = await this.list(dirname(a));
		if (names?.has(basename(a)) && names.has(basename(b))) return false;
		return lstat(b).then(
			() => true,
			error => error.code !== 'ENOENT'
		);
	}

	private list(directory: string): Promise<ReadonlySet<string> | null> {
		let listing = this.listings.get(directory);
		if (!listing) {
			listing = readdir(directory).then(
				names => new Set(names),
				() => null
			);
			this.listings.set(directory, listing);
		}
		return listing;
	}
}
