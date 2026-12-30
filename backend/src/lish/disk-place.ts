import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

/**
 * Where a file or directory really is, with the directories above it. One directory may have several
 * real paths: on the disk and over a network share of it, or at two places where the disk is
 * mounted. The disk numbers it the same by each.
 */
export interface DiskPlace {
	/** Its real path. */
	readonly path: string;
	/** Its number, empty when the disk numbers nothing, and undefined when there is nothing. */
	readonly entry: string | undefined;
	/** The directory it is in, undefined for the root. */
	readonly parent: DiskPlace | undefined;
}

/** The whole path of what the user typed. The system goes back with a `..` from where a link before it leads, Windows from where the link is. */
async function wholePath(typed: string): Promise<string> {
	if (process.platform === 'win32' || !typed.split('/').includes('..')) return resolve(typed);
	// Name by name: Bun before 1.4.5 drops a `..` together with a link before it when it is asked for the real path.
	let whole = resolve(typed.startsWith('/') ? '/' : '.');
	for (const name of typed.split('/')) whole = name === '..' ? dirname(await realpath(whole).catch(() => whole)) : join(whole, name);
	return whole;
}

/** Find where a path really is. What does not exist keeps its name in the real path of what is above it. `known` spares looking again at directories that several paths are in. */
export async function placeOf(typed: string, known: Map<string, DiskPlace> = new Map()): Promise<DiskPlace> {
	const path = await wholePath(typed);
	const real = await realpath(path).catch(() => undefined);
	if (real !== undefined) return realPlaceOf(real, known);
	if (dirname(path) === path) return { path, entry: undefined, parent: undefined };
	const parent = await placeOf(dirname(path), known);
	return { path: join(parent.path, basename(path)), entry: undefined, parent };
}

async function realPlaceOf(path: string, known: Map<string, DiskPlace>): Promise<DiskPlace> {
	const seen = known.get(path);
	if (seen) return seen;
	const info = await stat(path, { bigint: true }).catch(() => undefined);
	const place = { path, entry: info && (info.ino === 0n ? '' : `${info.dev}:${info.ino}`), parent: dirname(path) === path ? undefined : await realPlaceOf(dirname(path), known) };
	known.set(path, place);
	return place;
}

/** How long a disk has to answer. One that is off or cannot be reached over the network does so after a minute or never. */
const ANSWER_TIME_MS = 5_000;

/** Directories somebody still waits for an answer about after that time. */
const silent = new Set<string>();

/**
 * Find where the data of another item are, as {@link placeOf} does, when they need not be reachable
 * for the work at hand. What is on a disk that does not answer has the path it is stored under.
 */
export async function placeInTime(path: string, known: Map<string, DiskPlace> = new Map()): Promise<DiskPlace> {
	const whole = await inTime(path, () => wholePath(path));
	const absolute = whole === 'silent' ? resolve(path) : whole;
	const way = [absolute];
	while (dirname(way[0]!) !== way[0]) way.unshift(dirname(way[0]!));
	const look = async (): Promise<DiskPlace | 'silent'> => {
		// From the root, so that all items on one silent disk meet the same directory.
		for (const directory of way) if (!known.has(directory) && (await inTime(directory, () => stat(directory).catch(() => undefined))) === 'silent') return 'silent';
		return inTime(absolute, () => placeOf(absolute, known));
	};
	const place = await look();
	if (place !== 'silent') return place;
	// The disk may have answered before. The next item on it has to meet that directory all the same.
	for (const directory of way) known.delete(directory);
	return { path: absolute, entry: undefined, parent: undefined };
}

/** What `ask` finds out about a directory, unless the disk does not answer in time. */
function inTime<T>(directory: string, ask: () => Promise<T>): Promise<T | 'silent'> {
	if (silent.has(directory)) return Promise.resolve('silent');
	return new Promise(settle => {
		const timer = setTimeout(() => {
			silent.add(directory);
			settle('silent');
		}, ANSWER_TIME_MS);
		void ask().then(answer => {
			clearTimeout(timer);
			silent.delete(directory);
			settle(answer);
		});
	});
}

/**
 * The path of `other` as it is from `place`: a directory that is above both, or is one of them, has
 * the path it has there. A second path that begins below `place`, as a network share of a folder in
 * it does, is not recognized: nothing tells what is above it.
 */
export function pathFrom(place: DiskPlace, other: DiskPlace): string {
	for (let theirs: DiskPlace | undefined = other; theirs; theirs = theirs.parent) {
		if (!theirs.entry) continue;
		for (let own: DiskPlace | undefined = place; own; own = own.parent) {
			if (own.entry === theirs.entry) return own.path === theirs.path ? other.path : join(own.path, other.path.slice(theirs.path.length));
		}
	}
	return other.path;
}
