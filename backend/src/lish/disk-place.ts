import { lstat, readlink, realpath, stat, statfs } from 'node:fs/promises';
import { basename, dirname, join, parse, resolve, sep } from 'node:path';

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

/** How long the disks have to answer all questions about one path. One that is off or cannot be reached over the network does so after a minute or never. */
const ANSWER_TIME_MS = 4_000;

/** How long that takes at most with the question whether the directory above the one without an answer is on the same silent disk. */
const WAIT_TIME_MS = 5_000;

/** How many links a path may lead through, as many as Linux follows. */
const MAX_LINKS = 40;

/** Directories on disks that have not answered in that time, until they do. */
const silent = new Set<string>();

/** The questions about entries that wait for their answer. */
const asked = new Map<string, ReturnType<typeof lookAt>>();

/**
 * Find where the data of another item are, as {@link placeOf} does, when they need not be reachable
 * for the work at hand. What is on a disk that does not answer has the path it is stored under.
 */
export async function placeInTime(path: string, known: Map<string, DiskPlace> = new Map()): Promise<DiskPlace> {
	const absolute = resolve(path);
	const timers: ReturnType<typeof setTimeout>[] = [];
	const after = (ms: number): Promise<'silent'> => new Promise(settle => timers.push(setTimeout(() => settle('silent'), ms)));
	const [late, over] = [after(ANSWER_TIME_MS), after(WAIT_TIME_MS)];
	/** The disk of each directory on the way that has answered. */
	const disks = new Map<string, string>();
	const inTime = async <T>(directory: string, answer: Promise<T>): Promise<T | 'silent'> => {
		const given = await Promise.race([answer, late]);
		if (given !== 'silent') return given;
		markSilent([directory], answer);
		// The disk may have answered before. The next item on it has to meet a directory that is marked all the same.
		const above = sameDiskAbove(directory, disks);
		if (above.length > 0) {
			const check = askDisk(above[0]!);
			if ((await Promise.race([check, over])) === 'silent') markSilent(above, check);
		}
		return 'silent';
	};
	const look = async (): Promise<DiskPlace | 'silent'> => {
		// From the root and through the links, so that all items on one silent disk meet the same directory.
		let { root: directory } = parse(absolute);
		// With each `..` as it was typed: the directory before it is real by then, and so is the one above that.
		const names = process.platform === 'win32' ? namesIn(absolute) : [...(path.startsWith('/') ? [] : namesIn(process.cwd())), ...path.split('/').filter(Boolean)];
		let links = 0;
		for (;;) {
			if (silent.has(directory)) return 'silent';
			const entry = known.get(directory)?.entry;
			if (entry) disks.set(directory, entry.split(':')[0]!);
			if (!disks.has(directory)) {
				const found = await inTime(directory, askAbout(directory, disks.get(dirname(directory))));
				if (found === 'silent') return 'silent';
				if (found?.target !== undefined && links++ < MAX_LINKS) {
					directory = parse(found.target).root;
					names.unshift(...namesIn(found.target));
					continue;
				}
				if (found) disks.set(directory, found.disk);
			}
			if (names.length === 0) return inTime(directory, placeOf(path, known));
			directory = join(directory, names.shift()!);
		}
	};
	try {
		const place = await look();
		return place === 'silent' ? { path: absolute, entry: undefined, parent: undefined } : place;
	} finally {
		for (const timer of timers) clearTimeout(timer);
	}
}

function namesIn(path: string): string[] {
	return path.slice(parse(path).root.length).split(sep).filter(Boolean);
}

/** Ask about an entry as {@link lookAt} does, once for all who wait: every question a silent disk is asked keeps one of the few threads of the runtime. */
function askAbout(path: string, diskAbove: string | undefined): ReturnType<typeof lookAt> {
	let answer = asked.get(path);
	if (!answer) {
		answer = lookAt(path, diskAbove).finally(() => asked.delete(path));
		asked.set(path, answer);
	}
	return answer;
}

/** The disk an entry is on and, of a link, the path it leads to. A disk that the way comes to has to answer itself. */
async function lookAt(path: string, diskAbove: string | undefined): Promise<{ disk: string; target?: string } | undefined> {
	try {
		const info = await lstat(path, { bigint: true });
		const disk = `${info.dev}`;
		if (info.isSymbolicLink()) return { disk, target: resolve(dirname(path), await readlink(path)) };
		if (disk !== diskAbove) await askDisk(path);
		return { disk };
	} catch {
		return undefined;
	}
}

/** Have the disk of a directory answer: the system may remember what `stat` tells, but not how full a network disk is. */
async function askDisk(directory: string): Promise<void> {
	await statfs(directory).catch(() => undefined);
}

/** The nearest directory above that is there, with those above it on the same disk. */
function sameDiskAbove(directory: string, disks: Map<string, string>): string[] {
	const above: string[] = [];
	let at = directory;
	while (dirname(at) !== at) {
		at = dirname(at);
		if (!disks.has(at)) continue;
		if (above.length > 0 && disks.get(at) !== disks.get(above[0]!)) break;
		above.push(at);
	}
	return above;
}

function markSilent(directories: string[], answer: Promise<unknown>): void {
	for (const directory of directories) silent.add(directory);
	void answer.then(() => {
		for (const directory of directories) silent.delete(directory);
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
