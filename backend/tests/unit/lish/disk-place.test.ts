import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathFrom, placeInTime, placeOf, type DiskPlace } from '../../../src/lish/disk-place.ts';
import { mountAgain, overNetwork } from '../helpers/second-path.ts';
import { silence } from '../helpers/silent-disk.ts';

describe('the place of a directory on the disk', () => {
	let base: string;
	beforeAll(async () => {
		base = await realpath(await mkdtemp(join(tmpdir(), 'lish-place-')));
		await mkdir(join(base, 'data', 'films'), { recursive: true });
		await symlink(join(base, 'data'), join(base, 'link'), 'junction');
	});
	afterAll(() => rm(base, { recursive: true, force: true }));

	/** The place of the last of `names`, each `name=number` a directory in the one before it. */
	function made(...names: string[]): DiskPlace {
		return names.reduce<DiskPlace | undefined>((parent, name) => {
			const [path, entry] = name.split('=') as [string, string | undefined];
			return { path: parent ? join(parent.path, path) : join('/', path), entry, parent };
		}, undefined)!;
	}
	const disk = ['=1', 'data=2', 'films=3'];

	for (const [what, place, other, path] of [
		['by its other name', disk, ['=8', 'mnt=9', 'films=3'], ['data', 'films']],
		['in the other name of the place', disk, ['=8', 'films=3', 'new=4', 'one=5'], ['data', 'films', 'new', 'one']],
		['above the place', disk, ['=8', 'share=2'], ['data']],
		['beside the place', disk, ['=8', 'share=2', 'music=6'], ['data', 'music']],
		['not there yet in the other name of the place', disk, ['=8', 'films=3', 'new'], ['data', 'films', 'new']],
		['of another disk', disk, ['=8', 'share=9'], ['share']],
		['of a disk that numbers nothing', ['=', 'data='], ['=', 'share='], ['share']],
	] as [string, string[], string[], string[]][])
		it(`gives a directory ${what} the path it has from there`, () => {
			expect(pathFrom(made(...place), made(...other))).toBe(join('/', ...path));
		});

	it('is told by the real path, also of what is not there yet', async () => {
		expect((await placeOf(join(base, 'link', 'films'))).path).toBe(join(base, 'data', 'films'));
		const absent = await placeOf(join(base, 'link', 'new', 'one'));
		expect(absent.path).toBe(join(base, 'data', 'new', 'one'));
		expect(absent.entry).toBeUndefined();
	});

	it.skipIf(process.platform === 'win32')('goes back with .. from where a link leads', async () => {
		await mkdir(join(base, 'data', 'music'), { recursive: true });
		await symlink(join(base, 'data', 'films'), join(base, 'films-link'));
		const [music, none] = [`${base}/films-link/../music`, `${base}/films-link/../none/../one`];
		for (const find of [placeOf, placeInTime]) {
			expect(await find(music)).toEqual(await placeOf(join(base, 'data', 'music')));
			expect((await find(none)).path).toBe(join(base, 'data', 'one'));
		}
	});

	it('looks at a directory above several others once', async () => {
		const known = new Map<string, DiskPlace>();
		const [one, other] = [await placeOf(join(base, 'data'), known), await placeOf(join(base, 'data', 'films'), known)];
		expect(other.parent).toBe(one);
	});

	it('is not waited for on a disk that does not answer, which is asked once', async () => {
		const away = join(base, 'away');
		await mkdir(join(away, 'films'), { recursive: true });
		const disk = silence(away);
		try {
			for (const name of ['films', 'music', 'films']) expect(await placeInTime(join(away, name))).toEqual({ path: join(away, name), entry: undefined, parent: undefined });
			expect(disk.asked()).toBe(1);
			expect(await placeInTime(join(base, 'data'))).toEqual(await placeOf(join(base, 'data')));
		} finally {
			disk.answer();
		}
		await Bun.sleep(20);
		expect((await placeInTime(join(base, 'link', 'films'))).path).toBe(join(base, 'data', 'films'));
		expect(await placeInTime(join(away, 'films'))).toEqual(await placeOf(join(away, 'films')));
	});

	// The questions about an item: the directory, its disk and the folder, then the real path of the folder, and both again by that.
	for (const answered of [1, 2, 3, 4, 5, 6])
		it(`is waited for once on a disk that answers ${answered} times and then falls silent`, async () => {
			const away = join(base, `falling-${answered}`);
			await mkdir(join(away, 'films'), { recursive: true });
			await mkdir(join(away, 'music'));
			const disk = silence(away, { answered });
			const known = new Map<string, DiskPlace>();
			const found: Record<string, DiskPlace> = {};
			try {
				for (const name of ['films', 'music', 'new', 'one', 'other']) found[name] = await placeInTime(join(away, name), known);
				// Once where it fell silent, and once for the directory all of them are in.
				expect(disk.asked()).toBeLessThanOrEqual(2);
				expect(disk.ranOut()).toBeLessThanOrEqual(1);
				expect(await placeInTime(join(base, 'data'), known)).toEqual(await placeOf(join(base, 'data')));
			} finally {
				disk.answer();
			}
			for (const name of ['new', 'one', 'other']) expect(found[name]).toEqual({ path: join(away, name), entry: undefined, parent: undefined });
			// What it was asked about before that is known.
			expect(found['films']!.entry !== undefined).toBe(answered > 5);
		});

	it('is waited for five seconds together on a disk that takes three to answer and then falls silent', async () => {
		const away = join(base, 'slow');
		await mkdir(join(away, 'films'), { recursive: true });
		const disk = silence(away, { answered: 1, slow: 600, speed: 5 });
		try {
			const start = performance.now();
			expect((await placeInTime(join(away, 'films'))).entry).toBeUndefined();
			expect(performance.now() - start).toBeLessThan(1_300);
			expect(await placeInTime(join(base, 'data'))).toEqual(await placeOf(join(base, 'data')));
		} finally {
			disk.answer();
		}
	});

	it('is asked about once on a silent disk when several items on it are looked up together', async () => {
		const away = join(base, 'together');
		await mkdir(away);
		const disk = silence(away);
		try {
			const names = ['films', 'music', 'series'];
			const found = await Promise.all(names.map(name => placeInTime(join(away, name))));
			expect(found.map(({ path }) => path)).toEqual(names.map(name => join(away, name)));
			expect(disk.asked()).toBe(1);
		} finally {
			disk.answer();
		}
	});

	it('is waited for once on a silent disk that several links lead to', async () => {
		const away = join(base, 'linked');
		const links = ['films', 'music', 'series'];
		for (const name of links) {
			await mkdir(join(away, name), { recursive: true });
			await symlink(join(away, name), join(base, `to-${name}`), 'junction');
		}
		const disk = silence(away);
		try {
			for (const name of links) expect(await placeInTime(join(base, `to-${name}`, 'one'))).toEqual({ path: join(base, `to-${name}`, 'one'), entry: undefined, parent: undefined });
			expect(disk.asked()).toBe(1);
		} finally {
			disk.answer();
		}
		await Bun.sleep(20);
		for (const name of links) expect(await placeInTime(join(base, `to-${name}`, 'one'))).toEqual(await placeOf(join(away, name, 'one')));
	});

	it('is found in time also through links that lead in a circle or nowhere', async () => {
		await symlink(join(base, 'circle-2'), join(base, 'circle-1'), 'junction');
		await symlink(join(base, 'circle-1'), join(base, 'circle-2'), 'junction');
		await symlink(join(base, 'nowhere'), join(base, 'broken'), 'junction');
		for (const name of ['circle-1', 'broken']) expect(await placeInTime(join(base, name, 'films'))).toEqual(await placeOf(join(base, name, 'films')));
	});

	it('is the same where the disk is mounted again', async () => {
		const films = join(base, 'data', 'films');
		const mounted = await mountAgain(join(base, 'data'), join(base, 'mounted'));
		try {
			expect(pathFrom(await placeOf(films), await placeOf(join(base, 'mounted', 'films', 'new')))).toBe(join(films, 'new'));
			expect(pathFrom(await placeOf(join(base, 'mounted', 'films')), await placeOf(films))).toBe(join(base, 'mounted', 'films'));
		} finally {
			mounted.mockRestore();
		}
	});

	it.skipIf(!existsSync(overNetwork(tmpdir())))('is the same over the network', async () => {
		const films = join(base, 'data', 'films');
		expect(pathFrom(await placeOf(films), await placeOf(overNetwork(films)))).toBe(films);
		expect(pathFrom(await placeOf(overNetwork(films)), await placeOf(join(films, 'new')))).toBe(join(await realpath(overNetwork(films)), 'new'));
	});
});
