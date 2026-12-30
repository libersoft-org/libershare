import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { existsSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { ErrorCodes, isDerivedLISHID, validateLISHStructure, type ILISH } from '@shared';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { SafeDataset } from '../../../src/lish/safe-dataset-files.ts';
import { DEFAULT_MAX_CHUNK_SIZE, Settings } from '../../../src/settings.ts';
import { withExportedFile } from '../../../src/api/exported-file.ts';
import { initFsHandlers } from '../../../src/api/fs.ts';
import { initIdentityHandlers } from '../../../src/api/identity.ts';
import { initLISHnetsHandlers } from '../../../src/api/lishnets.ts';
import { initLISHsHandlers, type ManifestSigner } from '../../../src/api/lishs.ts';
import { initSettingsHandlers } from '../../../src/api/settings.ts';
import { type Networks } from '../../../src/lishnet/lishnets.ts';
import { ManifestAdmission } from '../../../src/lish/manifest-admission.ts';
import { Utils } from '../../../src/utils.ts';
import { VERIFIED } from '../helpers/signing.ts';
import { signManifestAs } from '../../../src/lish/manifest-signature.ts';

/** Every shape of source a user can pick for a new LISH, signed and unsigned, through the real create. */

const key = await generateKeyPairFromSeed(
	'Ed25519',
	Uint8Array.from({ length: 32 }, (_, i) => i + 7)
);
const publisher = peerIdFromPrivateKey(key).toString();
const signer: ManifestSigner = lish => signManifestAs(key, lish);

let dirs: string[] = [];
let handlers: ReturnType<typeof initLISHsHandlers>[] = [];
let db: ReturnType<typeof openDatabase>;
let dataServer: DataServer;
let settings: Settings;

async function tempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

beforeEach(async () => {
	dirs = [];
	handlers = [];
	const dataDir = await tempDir('lish-shapes-data-');
	db = openDatabase(dataDir);
	dataServer = new DataServer(db);
	settings = await Settings.create(dataDir);
});

afterEach(async () => {
	for (const handler of handlers) await handler.stopVerifyAll();
	db.close();
	for (const dir of dirs) await rm(dir, { recursive: true, force: true }).catch(() => {});
});

function create(dataPath: string, sign: boolean) {
	const handler = initLISHsHandlers(
		dataServer,
		() => {},
		() => {},
		settings,
		signer
	);
	handlers.push(handler);
	return handler.create({ dataPath, addToSharing: true, chunkSize: 1024, sign } as never, undefined as never);
}

for (const when of ['once the data is hashed', 'once its file is written'] as const) {
	it(`stores nothing when it is stopped ${when}`, async () => {
		const source = await tempDir('lish-stopped-');
		await writeFile(join(source, 'a.bin'), 'data');
		const lishFile = join(await tempDir('lish-stopped-out-'), 'out.lish');
		const client = {};
		const handler = initLISHsHandlers(
			dataServer,
			(_client, _event, data) => {
				// What is held back of the progress is reported right after the hashing has ended.
				if (when === 'once the data is hashed' && [data].flat().some((one: { type: string }) => one.type === 'file')) void handler.stopCreate(undefined, client);
			},
			() => {},
			settings
		);
		handlers.push(handler);
		const write = Utils.writeJSONToFile.bind(Utils);
		const writing = spyOn(Utils, 'writeJSONToFile').mockImplementation(async (...args) => {
			await write(...args);
			void handler.stopCreate(undefined, client);
		});
		try {
			const outcome = await handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, lishFile }, client).then(
				() => 'created',
				error => error.code
			);
			expect(outcome).toBe(ErrorCodes.LISH_CREATE_CANCELLED);
			expect(writing).toHaveBeenCalledTimes(when === 'once the data is hashed' ? 0 : 1);
		} finally {
			writing.mockRestore();
		}
		expect(dataServer.list()).toEqual([]);
		expect(existsSync(lishFile)).toBe(false);
	});
}

for (const replaced of [false, true]) {
	it(`stores nothing when it is stopped during the last look at the data${replaced ? ', and leaves the file another program wrote' : ''}`, async () => {
		const source = await tempDir('lish-stopped-late-');
		await writeFile(join(source, 'a.bin'), 'data');
		const lishFile = join(await tempDir('lish-stopped-late-out-'), 'out.lish');
		const client = {};
		const handler = initLISHsHandlers(
			dataServer,
			() => {},
			() => {},
			settings
		);
		handlers.push(handler);
		const prepare = SafeDataset.prototype.prepare;
		const looking = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
			await prepare.apply(this, args);
			if (replaced) await writeFile(lishFile, '{"name":"other"}');
			await handler.stopCreate(undefined, client);
		});
		try {
			const outcome = await handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, lishFile }, client).then(
				() => 'created',
				error => error.code
			);
			expect(outcome).toBe(ErrorCodes.LISH_CREATE_CANCELLED);
		} finally {
			looking.mockRestore();
		}
		expect(dataServer.list()).toEqual([]);
		expect(existsSync(lishFile)).toBe(replaced);
		if (replaced) expect(JSON.parse(await readFile(lishFile, 'utf8')).name).toBe('other');
	});
}

it('leaves the file to another creation that waited to write it', async () => {
	const source = await tempDir('lish-stopped-race-');
	await writeFile(join(source, 'a.bin'), 'data');
	const lishFile = join(await tempDir('lish-stopped-race-out-'), 'out.lish');
	const client = {};
	const handler = initLISHsHandlers(
		dataServer,
		() => {},
		() => {},
		settings
	);
	handlers.push(handler);
	let other: Promise<unknown> | undefined;
	const write = Utils.writeJSONToFile.bind(Utils);
	const writing = spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async (...args) => {
		await write(...args);
		other = handler.create({ dataPath: source, chunkSize: 1024, lishFile, name: 'other' }, {});
		await Promise.race([other, Bun.sleep(300)]);
	});
	const prepare = SafeDataset.prototype.prepare;
	const looking = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
		await prepare.apply(this, args);
		await handler.stopCreate(undefined, client);
	});
	try {
		const outcome = await handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, lishFile }, client).then(
			() => 'created',
			error => error.code
		);
		expect(outcome).toBe(ErrorCodes.LISH_CREATE_CANCELLED);
		await other;
	} finally {
		looking.mockRestore();
		writing.mockRestore();
	}
	expect(JSON.parse(await readFile(lishFile, 'utf8')).name).toBe('other');
});

for (const [name, same] of [
	['Lab', 'LAB'],
	['caf\u00e9', 'cafe\u0301'],
	['ΟΔΟΣ', 'οδοσ'],
] as const)
	it(`writes "${name}" and "${same}" one after the other, as a disk may take them for one file`, async () => {
		const dir = await tempDir('lish-one-file-');
		const steps: string[] = [];
		const write = (file: string) =>
			withExportedFile(join(dir, file), async () => {
				steps.push('begins');
				await Bun.sleep(20);
				steps.push('ends');
			});
		await Promise.all([write(name), write(same)]);
		expect(steps).toEqual(['begins', 'ends', 'begins', 'ends']);
	});

for (const what of ['a network', 'all networks', 'the settings', 'the identity', 'a text', 'a compressed text'] as const) {
	it(`leaves the file to an export of ${what} that came while it was written`, async () => {
		const source = await tempDir('lish-stopped-export-');
		await writeFile(join(source, 'a.bin'), 'data');
		const lishFile = join(await tempDir('lish-stopped-export-out-'), 'out.lish');
		const client = {};
		const handler = initLISHsHandlers(
			dataServer,
			() => {},
			() => {},
			settings
		);
		handlers.push(handler);
		const networks = {
			get: () => ({ networkID: 'net-a', name: 'A', enabled: true }),
			list: () => [{ networkID: 'net-a', name: 'A', enabled: true }],
			getNetwork: () => ({ exportIdentity: () => ({ peerID: 'peer-a', privateKeyBytes: new Uint8Array([1]) }) }),
		} as unknown as Networks;
		const lishnets = initLISHnetsHandlers(
			networks,
			dataServer,
			() => {},
			settings,
			async () => ({}) as never,
			run => run(),
			new AbortController().signal
		);
		const exports = {
			'a network': () => lishnets.exportToFile({ networkID: 'net-a', filePath: lishFile }),
			'all networks': () => lishnets.exportAllToFile({ filePath: lishFile }),
			'the settings': () => initSettingsHandlers(settings).exportToFile({ filePath: lishFile }),
			'the identity': () => initIdentityHandlers(networks).exportToFile({ filePath: lishFile }),
			'a text': () => initFsHandlers().writeText({ path: lishFile, content: 'a text' }),
			'a compressed text': () => initFsHandlers().writeCompressed({ path: lishFile, content: 'a text' }),
		};
		let exported: Promise<unknown> | undefined;
		const write = Utils.writeJSONToFile.bind(Utils);
		const writing = spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async (...args) => {
			await write(...args);
			// It has to wait for the creation; without that its file is taken for the one just written.
			exported = exports[what]();
			await Promise.race([exported, Bun.sleep(300)]);
			void handler.stopCreate(undefined, client);
		});
		try {
			await expect(handler.create({ dataPath: source, chunkSize: 1024, lishFile }, client)).rejects.toMatchObject({ code: ErrorCodes.LISH_CREATE_CANCELLED });
			expect(await exported).toEqual({ success: true });
		} finally {
			writing.mockRestore();
		}
		expect(existsSync(lishFile)).toBe(true);
	});
}

for (const when of ['while the folder of its file is made', 'while its file is written'] as const) {
	it(`keeps nothing of a creation for its file alone that is stopped ${when}`, async () => {
		const source = await tempDir('lish-stopped-file-');
		await writeFile(join(source, 'a.bin'), 'data');
		const lishFile = join(await tempDir('lish-stopped-file-out-'), 'out.lish');
		const before = when === 'while the folder of its file is made';
		if (before) await writeFile(lishFile, 'mine');
		const client = {};
		const handler = initLISHsHandlers(
			dataServer,
			() => {},
			() => {},
			settings
		);
		handlers.push(handler);
		const makeDirectory = fsPromises.mkdir;
		const write = Utils.writeJSONToFile.bind(Utils);
		const stopping = before
			? spyOn(fsPromises, 'mkdir').mockImplementationOnce((async (...args: Parameters<typeof makeDirectory>) => {
					const made = await makeDirectory(...args);
					await handler.stopCreate(undefined, client);
					return made;
				}) as never)
			: spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async (...args) => {
					await write(...args);
					await handler.stopCreate(undefined, client);
				});
		try {
			const outcome = await handler.create({ dataPath: source, chunkSize: 1024, lishFile }, client).then(
				() => 'created',
				error => error.code
			);
			expect(stopping).toHaveBeenCalled();
			expect(outcome).toBe(ErrorCodes.LISH_CREATE_CANCELLED);
		} finally {
			stopping.mockRestore();
		}
		if (before) expect(await readFile(lishFile, 'utf8')).toBe('mine');
		else expect(existsSync(lishFile)).toBe(false);
	});
}

for (const when of ['before its file is written', 'during the last look at the data'] as const) {
	for (const [typed, left] of [
		['new/deeper/out.lish', []],
		['new/../out.lish', []],
		['new/one/../../new/two/out.lish', []],
		['there/new/out.lish', ['there']],
		['new/../there/out.lish', ['there']],
		['new/deeper/out.lish', ['new', 'new/deeper', 'new/deeper/other.txt']],
	] as [string, string[]][]) {
		const last = left[left.length - 1];
		it(`leaves ${last ? `only ${last}` : 'no folder'} of the path ${typed} when it is stopped ${when}`, async () => {
			const source = await tempDir('lish-stopped-folders-');
			await writeFile(join(source, 'a.bin'), 'data');
			const out = await tempDir('lish-stopped-folders-out-');
			await mkdir(join(out, 'there'));
			const client = {};
			const handler = initLISHsHandlers(
				dataServer,
				() => {},
				() => {},
				settings
			);
			handlers.push(handler);
			const stop = async (): Promise<void> => {
				if (last === 'new/deeper/other.txt') await writeFile(join(out, 'new/deeper/other.txt'), 'theirs');
				await handler.stopCreate(undefined, client);
			};
			const makeDirectory = fsPromises.mkdir;
			const prepare = SafeDataset.prototype.prepare;
			const stopping =
				when === 'before its file is written'
					? spyOn(fsPromises, 'mkdir').mockImplementationOnce((async (...args: Parameters<typeof makeDirectory>) => {
							const made = await makeDirectory(...args);
							await stop();
							return made;
						}) as never)
					: spyOn(SafeDataset.prototype, 'prepare').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
							await prepare.apply(this, args);
							await stop();
						});
			try {
				const outcome = await handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, lishFile: `${out}/${typed}` }, client).then(
					() => 'created',
					error => error.code
				);
				expect(stopping).toHaveBeenCalled();
				expect(outcome).toBe(ErrorCodes.LISH_CREATE_CANCELLED);
			} finally {
				stopping.mockRestore();
			}
			const names = (await readdir(out, { recursive: true })).map(name => name.replaceAll('\\', '/'));
			expect(names.sort()).toEqual([...new Set(['there', ...left])].sort());
		});
	}
}

for (const when of ['while its file is written', 'during the last look at the data'] as const) {
	it(`gives a file written over what it had when it is stopped ${when}`, async () => {
		const source = await tempDir('lish-stopped-over-');
		await writeFile(join(source, 'a.bin'), 'data');
		const lishFile = join(await tempDir('lish-stopped-over-out-'), 'out.lish');
		await writeFile(lishFile, 'mine');
		const client = {};
		const handler = initLISHsHandlers(
			dataServer,
			() => {},
			() => {},
			settings
		);
		handlers.push(handler);
		const write = Utils.writeJSONToFile.bind(Utils);
		const prepare = SafeDataset.prototype.prepare;
		const stopping =
			when === 'while its file is written'
				? spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async (...args) => {
						await write(...args);
						await handler.stopCreate(undefined, client);
					})
				: spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
						await prepare.apply(this, args);
						expect(await readFile(lishFile, 'utf8')).not.toBe('mine');
						await handler.stopCreate(undefined, client);
					});
		try {
			const outcome = await handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, lishFile }, client).then(
				() => 'created',
				error => error.code
			);
			expect(stopping).toHaveBeenCalled();
			expect(outcome).toBe(ErrorCodes.LISH_CREATE_CANCELLED);
		} finally {
			stopping.mockRestore();
		}
		expect(dataServer.list()).toEqual([]);
		expect(await readFile(lishFile, 'utf8')).toBe('mine');
	});
}

for (const typed of ['out.lish.', 'out.lish ', 'out.lish. .', 'folder.\\out.lish']) {
	for (const before of ['mine', undefined]) {
		it.skipIf(process.platform !== 'win32')(`${before ? 'gives a file back what it had' : 'leaves no file'} when it is stopped and the path is typed as "${typed}", which Windows writes without the end`, async () => {
			const source = await tempDir('lish-stopped-dots-');
			await writeFile(join(source, 'a.bin'), 'data');
			const out = await tempDir('lish-stopped-dots-out-');
			await mkdir(join(out, 'folder'));
			const lishFile = join(out, typed.startsWith('folder') ? 'folder' : '', 'out.lish');
			if (before) await writeFile(lishFile, before);
			const client = {};
			const handler = initLISHsHandlers(
				dataServer,
				() => {},
				() => {},
				settings
			);
			handlers.push(handler);
			const prepare = SafeDataset.prototype.prepare;
			const stopping = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
				await prepare.apply(this, args);
				expect(await readFile(lishFile, 'utf8')).not.toBe('mine');
				await handler.stopCreate(undefined, client);
			});
			try {
				const outcome = await handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, lishFile: `${out}\\${typed}` }, client).then(
					() => 'created',
					error => error.code
				);
				expect(stopping).toHaveBeenCalled();
				expect(outcome).toBe(ErrorCodes.LISH_CREATE_CANCELLED);
			} finally {
				stopping.mockRestore();
			}
			expect(existsSync(lishFile) ? await readFile(lishFile, 'utf8') : undefined).toBe(before);
		});
	}
}

it('gives a file written over what it had when both were written in the same tick of the clock', async () => {
	const source = await tempDir('lish-tick-');
	await writeFile(join(source, 'a.bin'), 'data');
	const lishFile = join(await tempDir('lish-tick-out-'), 'out.lish');
	const client = {};
	const handler = initLISHsHandlers(
		dataServer,
		() => {},
		() => {},
		settings
	);
	handlers.push(handler);
	const time = new Date(1_700_000_000_000);
	const write = Utils.writeJSONToFile.bind(Utils);
	const writing = spyOn(Utils, 'writeJSONToFile').mockImplementation(async (...args) => {
		await write(...args);
		await utimes(lishFile, time, time);
	});
	try {
		await handler.create({ dataPath: source, chunkSize: 1024, name: 'A', lishFile }, client);
		const first = await readFile(lishFile, 'utf8');
		const { ino, size } = await stat(lishFile);
		writing.mockImplementation(async (...args) => {
			await write(...args);
			await utimes(lishFile, time, time);
			expect(await stat(lishFile)).toMatchObject({ ino, size });
			await handler.stopCreate(undefined, client);
		});
		await expect(handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, name: 'B', lishFile }, client)).rejects.toMatchObject({ code: ErrorCodes.LISH_CREATE_CANCELLED });
		expect(await readFile(lishFile, 'utf8')).toBe(first);
	} finally {
		writing.mockRestore();
	}
});

for (const how of ['stopped once it is written', 'failing before a byte is written'] as const) {
	for (const back of ['new/..', 'new/../link']) {
		it.skipIf(process.platform === 'win32')(`gives a file written over what it had when the path goes through ${back} with a folder yet to be made, ${how}`, async () => {
			const source = await tempDir('lish-back-');
			await writeFile(join(source, 'a.bin'), 'data');
			const out = await tempDir('lish-back-out-');
			await mkdir(join(out, 'real'));
			await symlink('real', join(out, 'link'));
			const file = join(out, back === 'new/..' ? '' : 'real', 'out.lish');
			await writeFile(file, 'mine');
			const client = {};
			const handler = initLISHsHandlers(
				dataServer,
				() => {},
				() => {},
				settings
			);
			handlers.push(handler);
			const write = Utils.writeJSONToFile.bind(Utils);
			const writing = spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async (...args) => {
				if (how === 'failing before a byte is written') throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
				await write(...args);
				expect(await readFile(file, 'utf8')).not.toBe('mine');
				await handler.stopCreate(undefined, client);
			});
			try {
				await expect(handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, lishFile: `${out}/${back}/out.lish` }, client)).rejects.toMatchObject({ code: how === 'failing before a byte is written' ? 'ENOSPC' : ErrorCodes.LISH_CREATE_CANCELLED });
			} finally {
				writing.mockRestore();
			}
			expect(await readFile(file, 'utf8')).toBe('mine');
			expect(dataServer.list()).toEqual([]);
		});
	}
}

it.skipIf(process.platform === 'win32')('leaves a link that led nowhere, and no file behind it, when it is stopped', async () => {
	const source = await tempDir('lish-stopped-link-');
	await writeFile(join(source, 'a.bin'), 'data');
	const out = await tempDir('lish-stopped-link-out-');
	const lishFile = join(out, 'link.lish');
	await symlink(join(out, 'target.lish'), lishFile);
	const client = {};
	const handler = initLISHsHandlers(
		dataServer,
		() => {},
		() => {},
		settings
	);
	handlers.push(handler);
	const write = Utils.writeJSONToFile.bind(Utils);
	const stopping = spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async (...args) => {
		await write(...args);
		await handler.stopCreate(undefined, client);
	});
	try {
		await expect(handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, lishFile }, client)).rejects.toMatchObject({ code: ErrorCodes.LISH_CREATE_CANCELLED });
	} finally {
		stopping.mockRestore();
	}
	expect(await readdir(out)).toEqual(['link.lish']);
	expect((await lstat(lishFile)).isSymbolicLink()).toBe(true);
});

it('removes the file it made and no other when it is stopped and the path goes back from a linked folder', async () => {
	const source = await tempDir('lish-stopped-back-');
	await writeFile(join(source, 'a.bin'), 'data');
	const out = await tempDir('lish-stopped-back-out-');
	await mkdir(join(out, 'real', 'inner'), { recursive: true });
	await symlink(join(out, 'real', 'inner'), join(out, 'link'), 'junction');
	// Windows takes `link/..` for the folder the link is in, other systems for the one it leads to.
	const [made, other] = process.platform === 'win32' ? [out, join(out, 'real')] : [join(out, 'real'), out];
	await writeFile(join(other, 'out.lish'), 'mine');
	const client = {};
	const handler = initLISHsHandlers(
		dataServer,
		() => {},
		() => {},
		settings
	);
	handlers.push(handler);
	const write = Utils.writeJSONToFile.bind(Utils);
	const stopping = spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async (...args) => {
		await write(...args);
		expect(existsSync(join(made, 'out.lish'))).toBe(true);
		await handler.stopCreate(undefined, client);
	});
	try {
		await expect(handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, lishFile: `${out}/link/../out.lish` }, client)).rejects.toMatchObject({ code: ErrorCodes.LISH_CREATE_CANCELLED });
	} finally {
		stopping.mockRestore();
	}
	expect(existsSync(join(made, 'out.lish'))).toBe(false);
	expect(await readFile(join(other, 'out.lish'), 'utf8')).toBe('mine');
});

for (const through of ['', 'link.lish']) {
	it.skipIf(process.platform === 'win32')(`keeps the file that is there when the path of a LISH file ends with a slash${through && ', also behind a link'}`, async () => {
		const source = await tempDir('lish-slash-');
		await writeFile(join(source, 'a.bin'), 'data');
		const out = await tempDir('lish-slash-out-');
		await writeFile(join(out, 'out.lish'), 'mine');
		if (through) await symlink('out.lish', join(out, through));
		const handler = initLISHsHandlers(
			dataServer,
			() => {},
			() => {},
			settings
		);
		handlers.push(handler);
		await expect(handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, lishFile: `${join(out, through || 'out.lish')}/` }, {})).rejects.toThrow();
		expect(await readFile(join(out, 'out.lish'), 'utf8')).toBe('mine');
		expect(dataServer.list()).toEqual([]);
	});
}

it('writes over a file that cannot be read', async () => {
	const source = await tempDir('lish-unreadable-');
	await writeFile(join(source, 'a.bin'), 'data');
	const lishFile = join(await tempDir('lish-unreadable-out-'), 'out.lish');
	await writeFile(lishFile, 'mine');
	const read = fsPromises.readFile;
	const handler = initLISHsHandlers(
		dataServer,
		() => {},
		() => {},
		settings
	);
	handlers.push(handler);
	const refused = spyOn(fsPromises, 'readFile').mockImplementation(((path: string, ...rest: []) => (basename(path) === basename(lishFile) ? Promise.reject(Object.assign(new Error('not enough memory'), { code: 'ENOMEM' })) : read(path, ...rest))) as never);
	try {
		await handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, lishFile }, {});
	} finally {
		refused.mockRestore();
	}
	expect(dataServer.list().length).toBe(1);
	expect(JSON.parse(await readFile(lishFile, 'utf8')).id).toBe(dataServer.list()[0]!.id);
});

/** Each makes its layout in the folder and returns the path of the LISH file to write. */
const layouts = {
	'a file': async (out: string): Promise<string> => {
		await writeFile(join(out, 'out.lish'), 'mine');
		return join(out, 'out.lish');
	},
	'into a new folder behind a link': async (out: string): Promise<string> => {
		await mkdir(join(out, 'real'));
		await symlink('real', join(out, 'link'));
		return join(out, 'link', 'new', 'deeper', 'out.lish');
	},
	'by two paths, one of them back from a linked folder': async (out: string): Promise<string> => {
		await mkdir(join(out, 'real', 'inner'), { recursive: true });
		await symlink('real/inner', join(out, 'link'));
		await writeFile(join(out, 'real', 'out.lish'), 'mine');
		// Not joined, which would drop the link: `link/..` is the folder `real`.
		return `${out}/link/../out.lish`;
	},
	'by two paths, one of them back from a folder that is not there and through a link': async (out: string): Promise<string> => {
		await mkdir(join(out, 'real'));
		await symlink('real', join(out, 'link'));
		await writeFile(join(out, 'real', 'out.lish'), 'mine');
		return `${out}/new/../link/out.lish`;
	},
	'through a link that leads nowhere': async (out: string): Promise<string> => {
		await symlink(join(out, 'target.lish'), join(out, 'out.lish'));
		return join(out, 'out.lish');
	},
	'through a chain of relative links that leads nowhere': async (out: string): Promise<string> => {
		await mkdir(join(out, 'real', 'inner'), { recursive: true });
		await symlink('real/inner', join(out, 'link'));
		// The `..` leaves `real/inner`, where `link` leads, and not the folder `link` is in.
		await symlink('link/../next.lish', join(out, 'out.lish'));
		await symlink('target.lish', join(out, 'real', 'next.lish'));
		return join(out, 'out.lish');
	},
};

for (const layout of Object.keys(layouts) as (keyof typeof layouts)[]) {
	it.skipIf(process.platform === 'win32' && layout !== 'a file')(`leaves what was there when two creations that write ${layout} are stopped`, async () => {
		const out = await tempDir('lish-stopped-both-out-');
		const lishFile = await layouts[layout](out);
		// The first creation names a file that is there by its real path.
		const there = join(out, 'real', 'out.lish');
		const first = existsSync(there) ? there : lishFile;
		const content = (): Promise<string | undefined> => readFile(first, 'utf8').catch(() => undefined);
		const original = await content();
		const paths = [first, lishFile];
		const handler = initLISHsHandlers(
			dataServer,
			() => {},
			() => {},
			settings
		);
		handlers.push(handler);
		const prepare = SafeDataset.prototype.prepare;
		let release!: () => void;
		const held = new Promise<void>(resolve => (release = resolve));
		const holding = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args: Parameters<SafeDataset['prepare']>) {
			await prepare.apply(this, args);
			await held;
		});
		try {
			const clients = [{}, {}];
			const outcomes: Promise<string>[] = [];
			for (const client of clients) {
				const source = await tempDir('lish-stopped-both-');
				await writeFile(join(source, 'a.bin'), `data ${outcomes.length}`);
				const before = await content();
				outcomes.push(
					handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, lishFile: paths[outcomes.length]! }, client).then(
						() => 'created',
						error => error.code
					)
				);
				// The second one has to wait here for the end of the first.
				for (const deadline = Date.now() + 500; (await content()) === before && Date.now() < deadline;) await Bun.sleep(10);
			}
			expect(await content()).not.toBe(original);
			for (const client of clients) await handler.stopCreate(undefined, client);
			release();
			expect(await Promise.all(outcomes)).toEqual([ErrorCodes.LISH_CREATE_CANCELLED, ErrorCodes.LISH_CREATE_CANCELLED]);
		} finally {
			release();
			holding.mockRestore();
		}
		expect(await content()).toBe(original);
	});
}

for (const back of [false, true]) {
	it.skipIf(process.platform === 'win32')(`fails, and does not hang, when its file is a loop of links${back ? ' that go back from one another' : ''}`, async () => {
		const source = await tempDir('lish-link-loop-');
		await writeFile(join(source, 'a.bin'), 'data');
		const out = await tempDir('lish-link-loop-out-');
		await symlink(back ? 'b.lish/../b.lish' : 'b.lish', join(out, 'a.lish'));
		await symlink(back ? 'a.lish/../a.lish' : 'a.lish', join(out, 'b.lish'));
		const handler = initLISHsHandlers(
			dataServer,
			() => {},
			() => {},
			settings
		);
		handlers.push(handler);
		await expect(handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, lishFile: join(out, 'a.lish') }, {})).rejects.toMatchObject({ code: 'ELOOP' });
		expect((await readdir(out)).sort()).toEqual(['a.lish', 'b.lish']);
		expect(dataServer.list()).toEqual([]);
	});
}

for (const stopped of [true, false]) {
	for (const failing of ['the last look at the data', 'the writing of the file'] as const) {
		for (const before of ['mine', undefined]) {
			it(`${before ? 'gives a file back what it had' : 'leaves no file'} when ${failing} fails${stopped ? ' while the creation is stopped' : ''}`, async () => {
				const source = await tempDir('lish-failed-');
				await writeFile(join(source, 'a.bin'), 'data');
				const lishFile = join(await tempDir('lish-failed-out-'), 'out.lish');
				if (before) await writeFile(lishFile, before);
				const client = {};
				const handler = initLISHsHandlers(
					dataServer,
					() => {},
					() => {},
					settings
				);
				handlers.push(handler);
				const fail = async (): Promise<never> => {
					if (stopped) await handler.stopCreate(undefined, client);
					throw new Error('read or write failed');
				};
				const failingCall =
					failing === 'the last look at the data'
						? spyOn(SafeDataset.prototype, 'prepare').mockImplementation(fail)
						: spyOn(Utils, 'writeJSONToFile').mockImplementation(async (_data, path) => {
								await writeFile(path, '{"id":');
								await fail();
							});
				try {
					await expect(handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, lishFile }, client)).rejects.toThrow('read or write failed');
				} finally {
					failingCall.mockRestore();
				}
				expect(dataServer.list()).toEqual([]);
				expect(await readFile(lishFile, 'utf8').catch(() => undefined)).toBe(before);
			});
		}
	}
}

for (const addToSharing of [true, false]) {
	for (const before of ['mine', undefined]) {
		it(`${before ? 'gives a file back what it had' : 'leaves no file'} when another client adds the LISH from it before the creation${addToSharing ? '' : ' for the file alone'} is stopped`, async () => {
			const source = await tempDir('lish-taken-');
			await writeFile(join(source, 'a.bin'), 'data');
			const lishFile = join(await tempDir('lish-taken-out-'), 'out.lish');
			if (before) await writeFile(lishFile, before);
			const client = {};
			const handler = initLISHsHandlers(
				dataServer,
				() => {},
				() => {},
				settings
			);
			handlers.push(handler);
			const write = Utils.writeJSONToFile.bind(Utils);
			const writing = spyOn(Utils, 'writeJSONToFile').mockImplementation(async (...args) => {
				await write(...args);
				dataServer.add({ ...JSON.parse(await readFile(lishFile, 'utf8')), directory: source });
				await handler.stopCreate(undefined, client);
			});
			try {
				await expect(handler.create({ dataPath: source, addToSharing, chunkSize: 1024, lishFile }, client)).rejects.toMatchObject({ code: ErrorCodes.LISH_CREATE_CANCELLED });
			} finally {
				writing.mockRestore();
			}
			expect(await readFile(lishFile, 'utf8').catch(() => undefined)).toBe(before);
			expect(dataServer.list()).toHaveLength(1);
		});
	}
}

it('keeps the file of a LISH that is stored already when a later step fails', async () => {
	const source = await tempDir('lish-kept-');
	await writeFile(join(source, 'a.bin'), 'data');
	const lishFile = join(await tempDir('lish-kept-out-'), 'out.lish');
	const handler = initLISHsHandlers(
		dataServer,
		() => {},
		event => {
			if (event === 'lishs:add') throw new Error('report failed');
		},
		settings
	);
	handlers.push(handler);
	await expect(handler.create({ dataPath: source, addToSharing: true, chunkSize: 1024, lishFile }, {})).rejects.toThrow('report failed');
	expect(JSON.parse(await readFile(lishFile, 'utf8')).id).toBe(dataServer.list()[0]!.id);
});

it('stores the whole path of a folder typed as relative', async () => {
	const source = await tempDir('lish-relative-');
	await writeFile(join(source, 'a.bin'), 'data');
	const before = process.cwd();
	try {
		process.chdir(dirname(source));
		const { lishID } = await create(basename(source), false);
		expect(dataServer.get(lishID as never)?.directory).toBe(join(process.cwd(), basename(source)));
	} finally {
		process.chdir(before);
	}
});

for (const [what, typed, stored] of [
	['a folder', 'alias/../source', 'source'],
	['a folder behind another link', 'alias/../link', 'link'],
	['a file', 'alias/../source/a.bin', 'source'],
	['the folder it ends in', 'alias/inner/..', 'linked'],
] as const) {
	it.skipIf(process.platform === 'win32')(`reads and stores the same place when the path of ${what} goes back from a linked folder`, async () => {
		const base = await realpath(await tempDir('lish-back-'));
		// The system goes back to `real`; without the link followed, the path is one next to it.
		for (const [root, data] of [
			[join(base, 'real'), 'right'],
			[base, 'wrong'],
		] as const) {
			await mkdir(join(root, 'source'), { recursive: true });
			await writeFile(join(root, 'source', 'a.bin'), data);
			await symlink('source', join(root, 'link'));
		}
		await mkdir(join(base, 'real', 'linked', 'inner'), { recursive: true });
		await writeFile(join(base, 'real', 'linked', 'a.bin'), 'right');
		await symlink(join(base, 'real', 'linked'), join(base, 'alias'));
		const { lishID } = await create(`${base}/${typed}`, false);
		const { directory, files } = dataServer.get(lishID as never)!;
		expect(directory).toBe(join(base, 'real', stored));
		expect(files).toMatchObject([{ path: 'a.bin', size: 5, checksums: [new Bun.CryptoHasher('sha256').update('right').digest('hex')] }]);
		expect(await readFile(join(directory!, 'a.bin'), 'utf8')).toBe('right');
	});
}

it('ends at once when it is stopped while it waits for its file, and does not wait for another file', async () => {
	const source = await tempDir('lish-stopped-wait-');
	await writeFile(join(source, 'a.bin'), 'data');
	const out = await tempDir('lish-stopped-wait-out-');
	const client = {};
	const handler = initLISHsHandlers(
		dataServer,
		() => {},
		() => {},
		settings
	);
	handlers.push(handler);
	const write = Utils.writeJSONToFile.bind(Utils);
	const { promise: held, resolve: release } = Promise.withResolvers<void>();
	const { promise: begun, resolve: begin } = Promise.withResolvers<void>();
	const writing = spyOn(Utils, 'writeJSONToFile').mockImplementationOnce(async (...args) => {
		begin();
		await held;
		await write(...args);
	});
	const createIn = (name: string, client: object): Promise<string> =>
		handler.create({ dataPath: source, chunkSize: 1024, lishFile: join(out, name) }, client).then(
			() => 'created',
			error => error.code
		);
	try {
		const first = createIn('first.lish', {});
		await begun;
		expect(await createIn('other.lish', {})).toBe('created');
		const stopped = createIn('first.lish', client);
		await Bun.sleep(300);
		await handler.stopCreate(undefined, client);
		expect(await stopped).toBe(ErrorCodes.LISH_CREATE_CANCELLED);
		expect(existsSync(join(out, 'first.lish'))).toBe(false);
		release();
		expect(await first).toBe('created');
	} finally {
		release();
		writing.mockRestore();
	}
	expect(existsSync(join(out, 'first.lish'))).toBe(true);
});

for (const sign of [false, true]) {
	describe(`create ${sign ? 'signed' : 'unsigned'}`, () => {
		/** The stored manifest, checked the way every receiver checks it. */
		async function stored(lishID: string): Promise<ILISH> {
			const lish = dataServer.get(lishID)!;
			validateLISHStructure(lish, DEFAULT_MAX_CHUNK_SIZE);
			expect(await ManifestAdmission.check(lish)).toEqual(sign ? VERIFIED : { signed: false });
			expect(lish.publisher).toBe(sign ? publisher : undefined);
			// A signed item is stored under the ID its publisher derives, an unsigned one under a random ID.
			expect(isDerivedLISHID(lish.id)).toBe(sign);
			return lish;
		}

		it('a single file', async () => {
			const dir = await tempDir('lish-shapes-src-');
			await writeFile(join(dir, 'data.bin'), Buffer.alloc(3000, 1));
			const lish = await stored((await create(join(dir, 'data.bin'), sign)).lishID);
			expect(lish.files!.map(f => [f.path, f.size, f.checksums.length])).toEqual([['data.bin', 3000, 3]]);
		});

		it('nested folders with content next to empty folders', async () => {
			const dir = await tempDir('lish-shapes-src-');
			await mkdir(join(dir, 'a', 'b'), { recursive: true });
			await mkdir(join(dir, 'a', 'empty-inner'));
			await mkdir(join(dir, 'empty-top'));
			await writeFile(join(dir, 'a', 'b', 'deep.bin'), Buffer.alloc(2048, 2));
			await writeFile(join(dir, 'a', 'note.txt'), 'note');
			await writeFile(join(dir, 'root.txt'), 'root');
			const lish = await stored((await create(dir, sign)).lishID);
			expect(lish.files!.map(f => f.path).sort()).toEqual(['a/b/deep.bin', 'a/note.txt', 'root.txt']);
			expect(lish.directories!.map(d => d.path).sort()).toEqual(['a', 'a/b', 'a/empty-inner', 'empty-top']);
		});

		it('a folder whose only file is empty', async () => {
			const dir = await tempDir('lish-shapes-src-');
			await writeFile(join(dir, 'zero.bin'), '');
			const lish = await stored((await create(dir, sign)).lishID);
			expect(lish.files!.map(f => [f.path, f.size, f.checksums.length])).toEqual([['zero.bin', 0, 0]]);
		});

		it('an empty file on its own', async () => {
			const dir = await tempDir('lish-shapes-src-');
			await writeFile(join(dir, 'zero.bin'), '');
			const lish = await stored((await create(join(dir, 'zero.bin'), sign)).lishID);
			expect(lish.files!.map(f => [f.path, f.size])).toEqual([['zero.bin', 0]]);
		});

		it('refuses an empty folder, storing nothing', async () => {
			const empty = await tempDir('lish-shapes-src-');
			await expect(create(empty, sign)).rejects.toMatchObject({ code: ErrorCodes.DIRECTORY_EMPTY });
			expect(dataServer.list()).toHaveLength(0);
		});
	});
}
