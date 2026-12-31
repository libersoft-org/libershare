import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import * as fsPromises from 'node:fs/promises';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initFsHandlers } from '../../../src/api/fs.ts';
import { initLISHnetsHandlers } from '../../../src/api/lishnets.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Networks } from '../../../src/lishnet/lishnets.ts';
import { Settings } from '../../../src/settings.ts';
import { Utils } from '../../../src/utils.ts';
import { ErrorCodes } from '@shared';

let root: string;
let home: string;
let db: ReturnType<typeof openDatabase>;
let dataServer: DataServer;
let settings: Settings;
const oldHome = process.env['HOME'];

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'export-home-'));
	home = join(root, 'home');
	await mkdir(home);
	await mkdir(join(root, 'data'));
	db = openDatabase(join(root, 'data'));
	dataServer = new DataServer(db);
	settings = await Settings.create(join(root, 'data'));
	process.env['HOME'] = home;
});

afterEach(async () => {
	if (oldHome === undefined) delete process.env['HOME'];
	else process.env['HOME'] = oldHome;
	db.close();
	await rm(root, { recursive: true, force: true }).catch(() => {});
});

it('exports LISHs into the home folder of a path with ~', async () => {
	const handlers = initLISHsHandlers(
		dataServer,
		() => {},
		() => {},
		settings
	);
	await writeFile(join(root, 'a.bin'), 'data');
	const { lishID } = await handlers.create({ dataPath: join(root, 'a.bin'), addToSharing: true, chunkSize: 1024 }, {});
	await handlers.exportToFile({ lishID, filePath: '~/one.lish' });
	await handlers.exportAllToFile({ filePath: '~/all.lishs' });
	expect((await readdir(home)).sort()).toEqual(['all.lishs', 'one.lish']);
	expect(await handlers.parseFromFile({ filePath: '~/one.lish' })).toHaveLength(1);
	await handlers.stopVerifyAll();
});

it('takes a name that only begins with ~ for a name', () => {
	expect(Utils.expandHome('~backup.lish')).toBe('~backup.lish');
	expect(Utils.expandHome('~')).toBe(home);
	expect(Utils.expandHome('~\\one.lish')).toBe(`${home}\\one.lish`);
});

it('finds a file in the home folder of a path with ~', async () => {
	await writeFile(join(home, 'one.lish'), 'mine');
	const { exists } = initFsHandlers();
	expect(await exists({ path: '~/one.lish' })).toEqual({ exists: true, type: 'file' });
	expect(await exists({ path: '~' })).toEqual({ exists: true, type: 'directory' });
	expect(await exists({ path: '~/two.lish' })).toEqual({ exists: false });
	expect(await exists({ path: '~/one.lish/two.lish' })).toEqual({ exists: false });
});

it('finds nothing at an empty path', async () => {
	expect(await initFsHandlers().exists({ path: '' })).toEqual({ exists: false });
});

for (const [code, told] of [
	['EIO', ErrorCodes.FS_IO],
	['EACCES', ErrorCodes.FS_ACCESS_DENIED],
	['ESTALE', ErrorCodes.FS_ERROR],
] as const) {
	it(`does not say that a file is not there when the disk answers with ${code}`, async () => {
		await writeFile(join(home, 'one.lish'), 'mine');
		const { exists } = initFsHandlers();
		const failing = spyOn(fsPromises, 'stat').mockRejectedValue(Object.assign(new Error(code), { code }));
		try {
			await expect(exists({ path: '~/one.lish' })).rejects.toMatchObject({ code: told });
		} finally {
			failing.mockRestore();
		}
	});
}

it('writes a text to the file in the home folder that it is asked about and read from', async () => {
	const { exists, readCompressed, readText, writeCompressed, writeText } = initFsHandlers();
	await writeText({ path: '~/notes.txt', content: 'mine' });
	await writeCompressed({ path: '~/notes.txt.gz', content: 'mine too' });
	expect((await readdir(home)).sort()).toEqual(['notes.txt', 'notes.txt.gz']);
	expect(await exists({ path: '~/notes.txt' })).toEqual({ exists: true, type: 'file' });
	expect(await readText({ path: '~/notes.txt' })).toEqual({ content: 'mine' });
	expect(await readCompressed({ path: '~/notes.txt.gz' })).toEqual({ content: 'mine too' });
});

it.skipIf(process.platform !== 'win32')('takes a name with dots at its end for the one Windows gives the file', async () => {
	const handlers = initLISHsHandlers(
		dataServer,
		() => {},
		() => {},
		settings
	);
	await writeFile(join(root, 'a.bin'), 'data');
	const { lishID } = await handlers.create({ dataPath: join(root, 'a.bin'), addToSharing: true, chunkSize: 1024 }, {});
	await handlers.exportToFile({ lishID, filePath: '~/one.lish.gz. .' });
	expect(await readdir(home)).toEqual(['one.lish.gz']);
	expect(await handlers.parseFromFile({ filePath: '~/one.lish.gz' })).toHaveLength(1);
	const { exists } = initFsHandlers();
	expect(await exists({ path: '~/one.lish.gz.' })).toEqual({ exists: true, type: 'file' });
	expect(await exists({ path: `\\\\?\\${home}\\one.lish.gz.` })).toEqual({ exists: false });
	await handlers.stopVerifyAll();
});

it('finds the file that a write to a path through a folder that is not there ends in', async () => {
	const { exists, writeText } = initFsHandlers();
	await writeFile(join(home, 'one.lish'), 'mine');
	expect(await exists({ path: '~/not-there/../one.lish' })).toEqual({ exists: true, type: 'file' });
	expect(await exists({ path: '~/not-there/../two.lish' })).toEqual({ exists: false });
	expect(await exists({ path: '~/not-there/one.lish' })).toEqual({ exists: false });
	await writeText({ path: '~/not-there/../one.lish', content: 'other' });
	expect(await readFile(join(home, 'one.lish'), 'utf8')).toBe('other');
});

it('exports networks into the home folder of a path with ~, and reads them from there', async () => {
	const networks = new Networks(db, root, dataServer, settings);
	const handlers = initLISHnetsHandlers(
		networks,
		dataServer,
		() => {},
		settings,
		async () => ({}) as never,
		run => run(),
		new AbortController().signal
	);
	await networks.importFromLISHnet({ networkID: 'net-a', name: 'A' } as never);
	await handlers.exportToFile({ networkID: 'net-a', filePath: '~/one.lishnet' });
	await handlers.exportAllToFile({ filePath: '~/all.lishnets' });
	expect((await readdir(home)).sort()).toEqual(['all.lishnets', 'one.lishnet']);
	expect(await handlers.parseFromFile({ path: '~/one.lishnet' })).toMatchObject([{ networkID: 'net-a', name: 'A' }]);
});
