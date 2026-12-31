import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { appendFile, chmod, link, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { CodedError, ErrorCodes } from '@shared';
import { encode as lpEncode } from 'it-length-prefixed';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { SafeDataset } from '../../../src/lish/safe-dataset-files.ts';
import { Settings } from '../../../src/settings.ts';
import { getBusyReason, isBusy } from '../../../src/api/busy.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { ErrorRecovery } from '../../../src/api/error-recovery.ts';
import { disableReplacedDownload, forceDisableDownload, getDownloadEnabledLishs, getNetworkSuspendedLishs, initDownloadState, initTransferHandlers, isDownloadRunning, removeDownloadState, setNetworkSuspendedRef, triggerEnableDownload } from '../../../src/api/transfer.ts';
import { encode } from '../../../src/protocol/codec.ts';
import { Downloader } from '../../../src/protocol/downloader.ts';
import { enableUpload, getEnabledUploads, handleLISHProtocol, initUploadState } from '../../../src/protocol/lish-protocol.ts';
import { fixedIDOf, signFixed } from '../helpers/signing.ts';

/** Holds a look at one path of the disk; anything else passes. */
let holdLookup: ((path: string) => Promise<void>) | undefined;
const realDisk = { ...(await import('node:fs/promises')) };
mock.module('node:fs/promises', () => ({
	...realDisk,
	lstat: async (path: string, ...options: []) => {
		await holdLookup?.(path);
		return realDisk.lstat(path, ...options);
	},
}));

const CHUNK = 1024;
const ID = 'half-downloaded';
const content = Buffer.concat([1, 2, 3, 4].map(byte => Buffer.alloc(CHUNK, byte)));
let dir: string;
let film: string;
let db: Database;
let data: DataServer;
let transfer: ReturnType<typeof initTransferHandlers>;
let stop: () => Promise<unknown>;
let handlers: ReturnType<typeof initLISHsHandlers>;
let settings: Settings;
let verify: (lishID: string) => Promise<unknown>;
let joined: boolean;
/** Whether a second network, to which the download does not belong, is joined. */
let otherJoined: boolean;
/** Whether the network of the download was deleted. */
let deleted: boolean;
let events: string[];
/** Whether each download the backend said does not run waits for a network. */
let waiting: (true | undefined)[];
/** Downloads whose error the backend said it cleared while they wait. */
let cleared: string[];
/** Downloads the backend said are on. */
let enabled: string[];
/** How many times the backend said that a download is complete. */
let completed: number;
/** What the backend said of the automatic recovery. */
let recoveries: string[];
let leaveNetwork: () => void;
let joinNetwork: () => void;
let joinOther: () => void;
/** How many downloaders listened for lost peers: a new one knows no peer of the one before. */
let downloaders: number;

// Nobody answers a call for peers here, so its two seconds would only add up over the tests.
const realTimeout = globalThis.setTimeout;
beforeAll(async () => {
	globalThis.setTimeout = ((run: () => void, ms = 0, ...args: never[]) => realTimeout(run, ms === 2000 ? 20 : ms, ...args)) as never;
	// Handlers of an earlier test file resume what is on three seconds after their start, and would take the download of these tests for their own.
	initDownloadState(new Set(), () => {});
	await Bun.sleep(3100);
}, 20_000);
afterAll(() => {
	globalThis.setTimeout = realTimeout;
});

/** The message a call fails with. Not expect().rejects: it holds the event loop, and on Windows neither the worker that opens folders nor a timer already due comes to run then. */
const failureOf = (work: Promise<unknown>): Promise<unknown> =>
	work.then(
		() => undefined,
		error => error.message
	);

/** The first half of the only file is here, and the download is paused with its downloader kept. */
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'lish-resume-changed-'));
	film = join(dir, 'film.bin');
	db = openDatabase(dir);
	data = new DataServer(db);
	settings = await Settings.create(dir);
	await settings.set('storage.tempPath', join(dir, 'temp'));
	const lishs = initLISHsHandlers(
		data,
		() => {},
		(event, report) => {
			if (event === 'lishs:verify' && report.started) events.push('started');
			if (event === 'transfer.download:error') events.push(event);
			if (event === 'transfer.download:enabled') enabled.push(report.lishID);
		},
		settings
	);
	downloaders = 0;
	const network = { pauseLISHProtocolHandlersAndDrain: async () => {}, resumeLISHProtocolHandlers() {}, onPeerDisconnect: () => (downloaders++, () => {}), broadcast: async () => {}, getTopicPeers: () => [], isRunning: () => true };
	const isJoined = (networkID: string): boolean => (networkID === 'network-b' ? otherJoined : joined);
	const networks = { getNetwork: () => network, getRunningNetwork: () => network, getEnabled: () => [...(joined ? [{ networkID: 'network-a' }] : []), ...(otherJoined ? [{ networkID: 'network-b' }] : [])], isJoined, isJoinAnnounced: isJoined, exists: (networkID: string) => networkID !== 'network-a' || !deleted } as { onNetworkLeft?: (networkID: string) => void; onNetworkJoined?: (networkID: string) => void };
	joined = true;
	otherJoined = false;
	deleted = false;
	events = [];
	enabled = [];
	recoveries = [];
	completed = 0;
	waiting = [];
	cleared = [];
	leaveNetwork = (): void => {
		joined = false;
		networks.onNetworkLeft!('network-a');
	};
	joinNetwork = (): void => {
		joined = true;
		networks.onNetworkJoined!('network-a');
	};
	joinOther = (): void => {
		otherJoined = true;
		networks.onNetworkJoined!('network-b');
	};
	initDownloadState(new Set(), (lishID, enabled) => data.setDownloadEnabled(lishID as never, enabled));
	initUploadState(new Set(), () => {});
	transfer = initTransferHandlers(
		networks as never,
		data,
		dir,
		() => {},
		(event, report) => {
			if (event === 'transfer.download:enabled') enabled.push(report.lishID);
			if (event === 'transfer.download:complete') completed++;
			if (event.startsWith('transfer.recovery:')) recoveries.push(event.slice('transfer.recovery:'.length));
			if (event === 'transfer.download:disabled') waiting.push(report.waitsForNetwork);
			if (event === 'transfer.download:disabled' && report.errorCleared) cleared.push(report.lishID);
		},
		settings,
		lishs.startVerification,
		lishs.finalizeDownloadAdmitted
	);
	handlers = lishs;
	stop = lishs.stopVerifyAll;
	verify = lishID => lishs.verify({ lishID });
	const checksums = [0, 1, 2, 3].map(index => new Bun.CryptoHasher('sha256').update(content.subarray(index * CHUNK, (index + 1) * CHUNK)).digest('hex'));
	const half = content.subarray(0, 2 * CHUNK);
	await writeFile(film, Buffer.concat([half, Buffer.alloc(2 * CHUNK)]));
	data.add({ id: ID, created: '2026-01-01T00:00:00Z', chunkSize: CHUNK, checksumAlgo: 'sha256', directory: dir, files: [{ path: 'film.bin', size: content.length, checksums }] });
	for (const checksum of checksums.slice(0, 2)) data.markChunkDownloaded(ID as never, checksum as never);
	expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
	await until(() => transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
	transfer.disableDownload({ lishID: ID });
	expect(missing()).toBe(2);
});

afterEach(async () => {
	await stop();
	await transfer.clearAll();
	initDownloadState(new Set(), () => {});
	// The list of LISHs would go on asking the closed database.
	setNetworkSuspendedRef(new Map());
	db.close();
	await rm(dir, { recursive: true, force: true });
});

const missing = (): number => data.getMissingChunks(ID as never).length;

async function until(done: () => boolean | Promise<boolean>): Promise<void> {
	for (const deadline = Date.now() + 5000; !(await done()) && Date.now() < deadline;) await Bun.sleep(10);
	expect(await done()).toBe(true);
}

for (const stopped of [true, false]) {
	it(`a download whose verification failed${stopped ? ' and was stopped when it was repeated' : ''} stays on when its network is left and joined, until the next one starts it`, async () => {
		const runs = (): boolean => transfer.getActiveTransfers().some(({ lishID, type }) => lishID === ID && type === 'downloading');
		const isOn = (): boolean => {
			const { downloadEnabled, waitingForNetwork } = handlers.list();
			return downloadEnabled.includes(ID) || waitingForNetwork.includes(ID);
		};
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		await until(runs);
		const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		let repeated = false;
		const original = SafeDataset.prototype.openFile;
		const open = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof original>) {
			if (getBusyReason(ID) !== 'verifying') return original.apply(this, args);
			if (!repeated) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
			reach();
			await gate;
			return original.apply(this, args);
		} as typeof original);
		try {
			await verify(ID);
			await until(() => !isBusy(ID));
			if (stopped) {
				repeated = true;
				await verify(ID);
				await reached;
				const stopping = handlers.stopVerify({ lishID: ID });
				release();
				await stopping;
				await until(() => !isBusy(ID));
			}
		} finally {
			release();
			open.mockRestore();
		}
		expect(data.listSummaries().find(({ id }) => id === ID)?.errorCode).toBe(stopped ? 'LISH_VERIFY_STOPPED' : 'LISH_VERIFY_FAILED');
		leaveNetwork();
		expect(isOn()).toBe(true);
		joinNetwork();
		await Bun.sleep(50);
		expect(runs()).toBe(false);
		expect(isOn()).toBe(true);
		await verify(ID);
		await until(runs);
	});
}

it('ends with an error when the download is stored under a path of another system', async () => {
	const id = 'foreign' as never;
	data.add({ ...data.get(ID)!, id, directory: join(dir, 'foreign') });
	db.run('INSERT OR REPLACE INTO lishs_roots (lish_id, is_final, root) VALUES (?, 0, ?)', [id, JSON.stringify({ kind: 'explicit', path: process.platform === 'win32' ? 'data/films' : 'C:\\data\\films' })]);
	expect(await transfer.enableDownload({ lishID: id })).toEqual({ success: false });
	expect(data.listSummaries().find(lish => lish.id === id)?.errorCode).toBe('LISH_UNSAFE_PATH');
	expect(handlers.list()).not.toMatchObject({ downloadEnabled: expect.arrayContaining([id]) });
});

it('downloads the chunks a changed file of the same size no longer has', async () => {
	await writeFile(film, Buffer.concat([Buffer.alloc(CHUNK, 9), content.subarray(CHUNK, 2 * CHUNK), Buffer.alloc(2 * CHUNK)]));
	expect(await transfer.enableDownload({ lishID: ID, verify: true })).toEqual({ success: true });
	expect(getDownloadEnabledLishs().has(ID)).toBe(true);
	await until(() => missing() === 3 && transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
});

it('downloads a file whole when something was added to its end', async () => {
	await appendFile(film, 'more');
	expect(await transfer.enableDownload({ lishID: ID, verify: true })).toEqual({ success: true });
	await until(async () => missing() === 4 && (await stat(film)).size === content.length);
	expect(await readFile(film)).toEqual(Buffer.alloc(content.length));
});

for (const verify of [undefined, true]) {
	it(`downloads an emptied file whole after a pause${verify ? ' and a verification' : ''}`, async () => {
		await writeFile(film, '');
		expect(await transfer.enableDownload({ lishID: ID, ...(verify ? { verify } : {}) })).toEqual({ success: true });
		await until(async () => missing() === 4 && (await stat(film)).size === content.length);
		await until(() => transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
	});
}

for (const [how, change, verify] of [
	['an emptied file', () => writeFile(film, ''), undefined],
	['a deleted file', () => rm(film), undefined],
	['a verification', async () => {}, true],
] as const) {
	it(`keeps the peers it knew before the pause after ${how}`, async () => {
		await change();
		expect(await transfer.enableDownload({ lishID: ID, ...(verify ? { verify } : {}) })).toEqual({ success: true });
		await until(async () => (await stat(film).catch(() => null))?.size === content.length && transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
		expect(downloaders).toBe(1);
	});
}

it('shows a download that finds a peer right after a short pause as downloading', async () => {
	const { recheckFiles } = Downloader.prototype;
	const asked = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<void>();
	const requestChunk = async (): Promise<never> => {
		asked.resolve();
		await answer.promise;
		throw new Error('gone');
	};
	// The run before the pause still waits for a peer here, and goes on with this one.
	const resuming = spyOn(Downloader.prototype, 'recheckFiles').mockImplementationOnce(function (this: Downloader) {
		recheckFiles.call(this);
		(this as any).peerManager.tryAdd('peer', { requestChunk, close: async () => {}, abort() {} }, 'DIRECT');
	});
	try {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		await asked.promise;
		expect(transfer.getActiveTransfers().map(({ type }) => type)).toEqual(['downloading']);
	} finally {
		answer.resolve();
		resuming.mockRestore();
	}
});

for (const [who, begin] of [
	['a resumed download', () => transfer.enableDownload({ lishID: ID })],
	['a new download', () => removeDownloadState(ID).then(() => transfer.enableDownload({ lishID: ID }))],
	['a verification', () => verify(ID)],
] as const)
	for (const what of who === 'a verification' ? ['a folder'] : ['a folder', 'a file with a second name'])
		it(`names ${what} that ${who} finds in the place of a file`, async () => {
			await rm(film);
			if (what === 'a folder') await mkdir(film);
			else await writeFile(film, content).then(() => link(film, join(dir, 'second')));
			await begin();
			const stored = () => data.listSummaries().find(({ id }) => id === ID)!;
			await until(() => stored().errorCode !== undefined && !isBusy(ID));
			expect(stored()).toMatchObject({ errorCode: 'LISH_UNSAFE_PATH', errorDetail: expect.stringMatching(/^film\.bin: /) });
		});

it('looks at the files again when the run before a pause ends while the resume looks at the directory', async () => {
	await rm(film);
	const { enable } = Downloader.prototype;
	const resuming = spyOn(Downloader.prototype, 'enable').mockImplementationOnce(async function (this: Downloader) {
		const { workMutex } = this as unknown as { workMutex: { isLocked(): boolean } };
		expect(workMutex.isLocked()).toBe(true);
		await until(() => !workMutex.isLocked());
		return enable.call(this);
	});
	try {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
	} finally {
		resuming.mockRestore();
	}
	await until(async () => missing() === 4 && (await stat(film).catch(() => null))?.size === content.length);
});

it('says that a download is on when a verification overtook its resume', async () => {
	enabled = [];
	holdLookup = async path => {
		if (!path.endsWith('film.bin')) return;
		holdLookup = undefined;
		await verify(ID);
	};
	try {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
	} finally {
		holdLookup = undefined;
	}
	expect(enabled).toEqual([ID]);
	expect(getDownloadEnabledLishs().has(ID)).toBe(true);
	await until(() => transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
});

/** Have the data verified to an end without a result. */
async function verifyInVain(outcome: 'fails' | 'is stopped', lishID = ID): Promise<void> {
	const { openFile } = SafeDataset.prototype;
	const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
	const { promise: gate, resolve: release } = Promise.withResolvers<void>();
	const reading = spyOn(SafeDataset.prototype, 'openFile').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<typeof openFile>) {
		reach();
		await gate;
		if (outcome === 'fails') throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
		return openFile.apply(this, args);
	});
	try {
		await verify(lishID);
		await reached;
		const stopping = outcome === 'is stopped' ? handlers.stopVerify({ lishID }) : undefined;
		release();
		await stopping;
		await until(() => !isBusy(lishID));
	} finally {
		reading.mockRestore();
	}
}

const told = (lishID = ID): string | undefined => data.listSummaries().find(({ id }) => id === lishID)!.errorCode;
const downloading = (): boolean => transfer.getActiveTransfers().some(({ type }) => type === 'downloading');

describe('a download by the path of its signed file', () => {
	let signedID: string;
	let checksums: string[];
	let file: { networkID: string; lishPath: string };
	let downloadDir: string;

	/** Started once and gone again, as after a restart of the network. */
	beforeEach(async () => {
		const key = await generateKeyPair('Ed25519');
		signedID = fixedIDOf(key);
		checksums = [0, 1, 2, 3].map(index => new Bun.CryptoHasher('sha256').update(content.subarray(index * CHUNK, (index + 1) * CHUNK)).digest('hex'));
		const signed = await signFixed({ id: signedID, name: 'signed', created: '2026-01-01T00:00:00Z', chunkSize: CHUNK, checksumAlgo: 'sha256', files: [{ path: 'film.bin', size: content.length, checksums }] }, key);
		file = { networkID: 'network-a', lishPath: join(dir, 'signed.lish') };
		await writeFile(file.lishPath, JSON.stringify(signed));
		({ downloadDir } = await transfer.download(file, null));
		await until(async () => (await stat(join(downloadDir, 'film.bin')).catch(() => null))?.size === content.length);
	});

	for (const outcome of ['fails', 'is stopped'] as const)
		it(`does not take its data for whole after a verification that ${outcome}`, async () => {
			await transfer.clearAll();
			transfer.resumeAll();
			await writeFile(join(downloadDir, 'film.bin'), Buffer.alloc(content.length, 9));
			for (const checksum of checksums) data.markChunkDownloaded(signedID as never, checksum as never);
			await verifyInVain(outcome, signedID);
			const error = await transfer.download(file, null).then(
				() => undefined,
				error => error.code
			);
			await Bun.sleep(100);
			expect(error).toBe('DOWNLOAD_ERROR');
			expect(completed).toBe(0);
			expect(told(signedID)).toBe(outcome === 'fails' ? 'LISH_VERIFY_FAILED' : 'LISH_VERIFY_STOPPED');
			// A resume has them verified, which finds all of them changed.
			expect(await transfer.enableDownload({ lishID: signedID })).toEqual({ success: true });
			await until(() => !isBusy(signedID) && downloading());
			expect(data.getMissingChunks(signedID as never).length).toBe(4);
			expect(await transfer.download(file, null)).toEqual({ downloadDir });
		});

	it('is not refused for a verification that still runs when the file is not signed', async () => {
		const { directory: _directory, ...lish } = data.get(ID as never)!;
		const lishPath = join(dir, 'plain.lish');
		await writeFile(lishPath, JSON.stringify({ ...lish, id: 'plain' }));
		await mkdir(join(dir, 'plain'));
		await writeFile(join(dir, 'plain', 'film.bin'), content);
		data.add({ ...lish, id: 'plain', directory: join(dir, 'plain') } as never);
		const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		const { openFile } = SafeDataset.prototype;
		const reading = spyOn(SafeDataset.prototype, 'openFile').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<typeof openFile>) {
			reach();
			await gate;
			return openFile.apply(this, args);
		});
		try {
			await verify('plain');
			await reached;
			expect(await transfer.download({ networkID: 'network-a', lishPath, acceptUnverified: true }, null)).toHaveProperty('downloadDir');
		} finally {
			release();
			reading.mockRestore();
		}
		await until(() => !isBusy('plain'));
	});

	for (const outcome of ['fails', 'is stopped'] as const)
		it(`stays paused when a verification ${outcome} during its first resume`, async () => {
			await until(downloading);
			transfer.disableDownload({ lishID: signedID });
			holdLookup = async path => {
				if (path !== join(downloadDir, 'film.bin')) return;
				holdLookup = undefined;
				await verifyInVain(outcome, signedID);
			};
			try {
				expect(await transfer.enableDownload({ lishID: signedID })).toEqual({ success: false });
				expect(holdLookup).toBeUndefined();
			} finally {
				holdLookup = undefined;
			}
			expect(handlers.list().waitingForNetwork).not.toContain(signedID);
			expect(await transfer.enableDownload({ lishID: signedID, unlessPaused: true })).toEqual({ success: false, paused: true });
			await verify(signedID);
			await until(() => !isBusy(signedID));
			leaveNetwork();
			joinNetwork();
			await Bun.sleep(100);
			expect(downloading()).toBe(false);
			expect(await transfer.enableDownload({ lishID: signedID })).toEqual({ success: true });
		});

	it('ends the pause by the user', async () => {
		transfer.disableDownload({ lishID: signedID });
		await transfer.clearAll();
		transfer.resumeAll();
		expect(await transfer.enableDownload({ lishID: signedID, unlessPaused: true })).toEqual({ success: false, paused: true });
		await transfer.download(file, null);
		await until(downloading);
		expect(await transfer.enableDownload({ lishID: signedID, unlessPaused: true })).toEqual({ success: true });
	});
});

for (const when of ['the resume looks at its files', 'the resume looks at its directory', 'a new start looks at its files', 'a new start is made ready', 'a new start fails', 'its whole data are looked at'] as const)
	for (const outcome of ['fails', 'is stopped'] as const)
		it(`stays paused when a verification ${outcome} while ${when}`, async () => {
			if (when !== 'the resume looks at its files' && when !== 'the resume looks at its directory') {
				await removeDownloadState(ID);
				transfer.disableDownload({ lishID: ID });
			}
			const { enable, initFromManifest } = Downloader.prototype;
			const { statFile } = SafeDataset.prototype;
			let overtaking: { mockRestore: () => void } | undefined;
			if (when === 'the resume looks at its directory')
				overtaking = spyOn(Downloader.prototype, 'enable').mockImplementationOnce(async function (this: Downloader) {
					await verifyInVain(outcome);
					return enable.call(this);
				});
			else if (when === 'a new start is made ready' || when === 'a new start fails')
				overtaking = spyOn(Downloader.prototype, 'initFromManifest').mockImplementationOnce(async function (this: Downloader, ...args: Parameters<typeof initFromManifest>) {
					await verifyInVain(outcome);
					if (when === 'a new start fails') throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
					return initFromManifest.apply(this, args);
				});
			else if (when === 'its whole data are looked at') {
				await writeFile(film, content);
				for (const checksum of data.get(ID as never)!.files![0]!.checksums) data.markChunkDownloaded(ID as never, checksum as never);
				overtaking = spyOn(SafeDataset.prototype, 'statFile').mockImplementationOnce(async function (this: SafeDataset, path) {
					await verifyInVain(outcome);
					return statFile.call(this, path);
				});
			} else
				holdLookup = async path => {
					if (path !== film) return;
					holdLookup = undefined;
					await verifyInVain(outcome);
				};
			enabled = [];
			try {
				expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: false });
			} finally {
				holdLookup = undefined;
				overtaking?.mockRestore();
			}
			expect(told()).toBe(outcome === 'fails' ? 'LISH_VERIFY_FAILED' : 'LISH_VERIFY_STOPPED');
			expect(downloading()).toBe(false);
			expect(enabled).toEqual([]);
			expect(getDownloadEnabledLishs().has(ID)).toBe(false);
			expect(data.getDownloadEnabledLishs().has(ID as never)).toBe(false);
			leaveNetwork();
			joinNetwork();
			await Bun.sleep(50);
			expect(downloading()).toBe(false);
			expect(await transfer.enableDownload({ lishID: ID, unlessPaused: true })).toEqual({ success: false, paused: true });

			expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
			await until(() => !data.isVerifyPending(ID as never) && (missing() === 0 || downloading()));
			expect(told()).toBeUndefined();
		});

for (const asked of ['a resume', '"verify all"'] as const)
	it(`does not count old data of a file that is filled with zeros after a verification by ${asked} has read them`, async () => {
		const own = join(dir, 'own');
		await mkdir(own);
		const parts = [content.subarray(0, CHUNK), content.subarray(CHUNK, 3 * CHUNK), content.subarray(3 * CHUNK)];
		const checksumsOf = (part: Buffer): string[] => Array.from({ length: part.length / CHUNK }, (_, index) => new Bun.CryptoHasher('sha256').update(part.subarray(index * CHUNK, (index + 1) * CHUNK)).digest('hex'));
		const files = parts.map((part, index) => ({ path: `${index}.bin`, size: part.length, checksums: checksumsOf(part) }));
		// The first is gone, so that it is filled first, the second has something added, and the third is whole.
		await writeFile(join(own, '1.bin'), Buffer.concat([parts[1]!, Buffer.from('more')]));
		await writeFile(join(own, '2.bin'), parts[2]!);
		data.add({ id: 'three', created: '2026-01-01T00:00:00Z', chunkSize: CHUNK, checksumAlgo: 'sha256', directory: own, files });
		for (const checksum of files.flatMap(({ checksums }) => checksums)) data.markChunkDownloaded('three' as never, checksum as never);

		const filling = Promise.withResolvers<void>();
		const fill = Promise.withResolvers<void>();
		const verified = Promise.withResolvers<void>();
		const go = Promise.withResolvers<void>();
		const { openFile } = SafeDataset.prototype;
		const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(async function (this: SafeDataset, ...args: Parameters<typeof openFile>) {
			const [path, mode] = args;
			if (path === '0.bin' && mode === 'write') {
				filling.resolve();
				await fill.promise;
			}
			if (path === '2.bin' && mode === 'read') {
				verified.resolve();
				await go.promise;
			}
			return openFile.apply(this, args);
		});
		try {
			expect(await transfer.enableDownload({ lishID: 'three' })).toEqual({ success: true });
			await filling.promise;
			if (asked === 'a resume') await transfer.enableDownload({ lishID: 'three', verify: true });
			else await handlers.verifyAll();
			await verified.promise;
			fill.resolve();
			await until(async () => (await readFile(join(own, '1.bin'))).equals(Buffer.alloc(2 * CHUNK)));
			go.resolve();
			await until(() => !isBusy('three'));
		} finally {
			fill.resolve();
			go.resolve();
			opening.mockRestore();
		}
		expect(data.getMissingChunks('three' as never).map(({ fileIndex }) => fileIndex)).toEqual([0, 1, 1]);
	});

it('keeps the error of a verification that failed during the first of two resumes', async () => {
	let second: Promise<unknown> | undefined;
	holdLookup = async path => {
		if (path !== film) return;
		holdLookup = undefined;
		second = transfer.enableDownload({ lishID: ID });
		await verifyInVain('fails');
	};
	try {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: false });
	} finally {
		holdLookup = undefined;
	}
	expect(await second).toEqual({ success: false, paused: true });
	expect(told()).toBe('LISH_VERIFY_FAILED');
	expect(downloading()).toBe(false);
	expect(data.getDownloadEnabledLishs().has(ID as never)).toBe(false);
});

it('stays on and does not run when a verification of it fails while it is resumed once more', async () => {
	expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
	await until(downloading);
	const { enable } = Downloader.prototype;
	const resuming = spyOn(Downloader.prototype, 'enable').mockImplementationOnce(async function (this: Downloader) {
		await verifyInVain('fails');
		return enable.call(this);
	});
	try {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: false });
	} finally {
		resuming.mockRestore();
	}
	expect(told()).toBe('LISH_VERIFY_FAILED');
	expect(downloading()).toBe(false);
	expect(data.getDownloadEnabledLishs().has(ID as never)).toBe(true);
	await verify(ID);
	await until(downloading);
	expect(told()).toBeUndefined();
});

it('says nothing of a cleared error when a verification fails while the resume without a network looks at its files', async () => {
	expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
	leaveNetwork();
	[waiting, cleared] = [[], []];
	holdLookup = async path => {
		if (path !== film) return;
		holdLookup = undefined;
		await verifyInVain('fails');
	};
	try {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: false, waitsForNetwork: true });
	} finally {
		holdLookup = undefined;
	}
	expect(waiting).toEqual([true]);
	expect(cleared).toEqual([]);
	expect(told()).toBe('LISH_VERIFY_FAILED');
	joinNetwork();
	await Bun.sleep(50);
	expect(downloading()).toBe(false);
});

it('waits for its verification when the downloads are restored after a teardown that failed', async () => {
	expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
	await until(downloading);
	const { openFile } = SafeDataset.prototype;
	const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
	const { promise: gate, resolve: release } = Promise.withResolvers<void>();
	const reading = spyOn(SafeDataset.prototype, 'openFile').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<typeof openFile>) {
		reach();
		await gate;
		return openFile.apply(this, args);
	});
	const { destroy } = Downloader.prototype;
	const failing = spyOn(Downloader.prototype, 'destroy').mockImplementationOnce(async function (this: Downloader) {
		await destroy.call(this);
		throw new Error('permission denied');
	});
	try {
		await verify(ID);
		await reached;
		const stopping = stop();
		release();
		await stopping;
		expect(data.isVerifyPending(ID as never)).toBe(true);
		const failure = await transfer.clearAll().then(
			() => undefined,
			error => error
		);
		expect(failure?.runtimeRestored).toBe(true);
	} finally {
		reading.mockRestore();
		failing.mockRestore();
	}
	expect(isDownloadRunning(ID)).toBe(false);
	transfer.resumeAll();
	handlers.resumePendingVerifications();
	await until(downloading);
	expect(data.isVerifyPending(ID as never)).toBe(false);
});

it('is not paused any more when the resume of whole data ended with an error', async () => {
	await settings.set('network.autoErrorRecovery', false);
	const [own, away] = [join(dir, 'disk'), join(dir, 'away')];
	await mkdir(join(own, 'whole'), { recursive: true });
	await writeFile(join(own, 'whole', 'film.bin'), content);
	const { files, created, chunkSize, checksumAlgo } = data.get(ID as never)!;
	data.add({ id: 'whole', created, chunkSize, checksumAlgo, directory: join(own, 'whole'), files, chunks: files![0]!.checksums } as never);
	const resume = (options = {}): Promise<unknown> => transfer.enableDownload({ lishID: 'whole', ...options });
	expect(await resume()).toEqual({ success: true });
	transfer.disableDownload({ lishID: 'whole' });
	await rename(own, away);
	expect(await resume()).toEqual({ success: false });
	await rename(away, own);
	expect(await resume({ unlessPaused: true })).toEqual({ success: true });
});

it('leaves a LISH alone that replaced the resumed one while its files were looked at', async () => {
	await writeFile(film, '');
	const resuming = transfer.enableDownload({ lishID: ID });
	for (let turn = 0; turn < 20; turn++) await Promise.resolve();
	const stored = data.get(ID as never)!;
	data.add({ ...stored, directory: join(dir, 'whole') });
	for (const checksum of stored.files![0]!.checksums) data.markChunkDownloaded(ID as never, checksum as never);
	await forceDisableDownload(ID);
	expect(await resuming).toEqual({ success: false });
	expect(missing()).toBe(0);
	expect(getDownloadEnabledLishs().has(ID)).toBe(false);
});

it('downloads only the changed one of two whole files again', async () => {
	const directory = join(dir, 'pair');
	await mkdir(directory);
	const files = ['kept.bin', 'changed.bin'].map((path, index) => {
		const part = content.subarray(index * 2 * CHUNK, (index + 1) * 2 * CHUNK);
		return { path, size: part.length, part, checksums: [0, 1].map(at => new Bun.CryptoHasher('sha256').update(part.subarray(at * CHUNK, (at + 1) * CHUNK)).digest('hex')) };
	});
	for (const { path, part } of files) await writeFile(join(directory, path), part);
	const pair = 'two-whole-files';
	data.add({ id: pair, created: '2026-01-01T00:00:00Z', chunkSize: CHUNK, checksumAlgo: 'sha256', directory, files: files.map(({ part: _part, ...file }) => file) });
	for (const { checksums } of files) for (const checksum of checksums) data.markChunkDownloaded(pair as never, checksum as never);
	await appendFile(join(directory, 'changed.bin'), 'more');
	expect(await transfer.enableDownload({ lishID: pair, verify: true })).toEqual({ success: true });
	const wanted = (): string[] => data.getMissingChunks(pair as never).map(({ chunkID }) => chunkID);
	await until(() => wanted().length > 0 && transfer.getActiveTransfers().some(({ type, lishID }) => type === 'downloading' && lishID === pair));
	expect(wanted().sort()).toEqual([...files[1]!.checksums].sort());
	expect(await readFile(join(directory, 'kept.bin'))).toEqual(Buffer.from(files[0]!.part));
});

for (const paused of [false, true]) {
	it(`has a folder that is gone whole downloaded again by the user's resume${paused ? ' of a paused download' : ''}, not by another start`, async () => {
		const own = join(dir, 'gone');
		const stored = data.get(ID as never)!;
		await removeDownloadState(ID);
		await mkdir(own);
		await writeFile(join(own, 'film.bin'), content);
		data.add({ ...stored, directory: own });
		for (const checksum of stored.files![0]!.checksums.slice(0, 2)) data.markChunkDownloaded(ID as never, checksum as never);
		if (paused) {
			expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
			await until(() => transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
			leaveNetwork();
		}
		await rm(own, { recursive: true });
		if (paused) {
			joined = true;
			transfer.disableDownload({ lishID: ID });
		} else {
			triggerEnableDownload(ID);
			await until(() => data.listSummaries()[0]!.errorCode === 'IO_NOT_FOUND');
			expect(missing()).toBe(2);
		}
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		await until(async () => missing() === 4 && (await stat(join(own, 'film.bin')).catch(() => null))?.size === content.length);
	});
}

it('keeps what is downloaded when the network comes back while the folder of the download is not there', async () => {
	const own = join(dir, 'gone');
	const stored = data.get(ID as never)!;
	await removeDownloadState(ID);
	await mkdir(own);
	await writeFile(join(own, 'film.bin'), content);
	data.add({ ...stored, directory: own });
	for (const checksum of stored.files![0]!.checksums.slice(0, 2)) data.markChunkDownloaded(ID as never, checksum as never);
	triggerEnableDownload(ID);
	await until(() => transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
	leaveNetwork();
	await rename(own, join(dir, 'away'));
	joinNetwork();
	await until(() => data.listSummaries()[0]!.errorCode === 'IO_NOT_FOUND');
	expect(missing()).toBe(2);
});

/** A LISH of two files in `directory`, both stored as whole, or only the first one. */
async function addPair(directory: string, whole = true): Promise<{ id: string; lost: string[] }> {
	await mkdir(directory, { recursive: true });
	const files = ['kept.bin', 'lost.bin'].map((path, index) => {
		const part = content.subarray(index * 2 * CHUNK, (index + 1) * 2 * CHUNK);
		return { path, size: part.length, part, checksums: [0, 1].map(at => new Bun.CryptoHasher('sha256').update(part.subarray(at * CHUNK, (at + 1) * CHUNK)).digest('hex')) };
	});
	for (const { path, part } of files) await writeFile(join(directory, path), part);
	const id = 'two-whole-files';
	data.add({ id, created: '2026-01-01T00:00:00Z', chunkSize: CHUNK, checksumAlgo: 'sha256', directory, files: files.map(({ part: _part, ...file }) => file) });
	for (const { checksums } of whole ? files : files.slice(0, 1)) for (const checksum of checksums) data.markChunkDownloaded(id as never, checksum as never);
	return { id, lost: files[1]!.checksums };
}

for (const kept of [true, false]) {
	it(`wants a half-downloaded file again that is gone when the transfers are restored ${kept ? 'after a change of settings' : 'at a start'}`, async () => {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		const snapshot = await transfer.clearAll();
		await rm(film);
		await transfer.restoreAll(new Set([ID]), ...(kept ? [snapshot] : []));
		transfer.resumeAll();
		await until(() => transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
		expect(missing()).toBe(4);
	});
}

for (const paused of [true, false])
	for (const wiped of [true, false])
		it(`${wiped ? 'goes on in another network' : 'waits for its network'} after a factory reset that ${wiped ? 'wiped' : 'kept'} the networks, ${paused ? 'paused before' : 'running until'} it`, async () => {
			if (!paused) expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
			const snapshot = await transfer.clearAll();
			joined = false;
			await transfer.restoreAll(new Set(paused ? [] : [ID]), snapshot, () => !wiped);
			transfer.resumeAll();
			otherJoined = true;
			expect(await transfer.enableDownload({ lishID: ID })).toEqual(wiped ? { success: true } : { success: false, waitsForNetwork: true });
			expect(transfer.getActiveTransfers().length).toBe(wiped ? 1 : 0);
		});

it('wants only the file that is gone when the transfers are restored', async () => {
	const directory = join(dir, 'pair');
	const { id, lost } = await addPair(directory);
	await rm(join(directory, 'lost.bin'));
	await transfer.clearAll();
	transfer.resumeAll();
	await transfer.restoreAll(new Set([id]));
	await until(() => transfer.getActiveTransfers().some(({ type, lishID }) => type === 'downloading' && lishID === id));
	expect(
		data
			.getMissingChunks(id as never)
			.map(({ chunkID }) => chunkID as string)
			.sort()
	).toEqual([...lost].sort());
});

for (const whole of [true, false]) {
	it(`restores the other downloads when the folder of one with ${whole ? 'all' : 'some'} of its data is not there, and leaves that one to wait for it`, async () => {
		const directory = join(dir, 'pair');
		const { id } = await addPair(directory, whole);
		data.setDownloadEnabled(id as never, true);
		await rename(directory, join(dir, 'away'));
		await transfer.clearAll();
		transfer.resumeAll();
		await transfer.restoreAll(new Set([id, ID]));
		await until(() => transfer.getActiveTransfers().some(({ type, lishID }) => type === 'downloading' && lishID === ID));
		expect(data.listSummaries().find(item => item.id === id)!.errorCode).toBe('IO_NOT_FOUND');
		expect(data.getMissingChunks(id as never).length).toBe(whole ? 0 : 2);
		expect(await stat(directory).catch(() => null)).toBeNull();
		expect(data.getDownloadEnabledLishs().has(id as never)).toBe(true);
	});
}

it('keeps whole data whose folder is not there at a start that is not of the user', async () => {
	const own = join(dir, 'gone');
	const stored = data.get(ID as never)!;
	await removeDownloadState(ID);
	await mkdir(own);
	await writeFile(join(own, 'film.bin'), content);
	data.add({ ...stored, directory: own });
	for (const checksum of stored.files![0]!.checksums) data.markChunkDownloaded(ID as never, checksum as never);
	await rm(own, { recursive: true });
	triggerEnableDownload(ID);
	await until(() => data.listSummaries()[0]!.errorCode === 'IO_NOT_FOUND');
	expect(missing()).toBe(0);
	expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
	await until(() => missing() === 4);
});

for (const [start, begin] of [
	['a resume', () => transfer.enableDownload({ lishID: ID })],
	['a start that is not of the user', async () => triggerEnableDownload(ID)],
	['the start of the backend', () => transfer.restoreAll(new Set([ID]))],
] as const) {
	it(`goes on from the files that are left at ${start} when their directory was typed as relative and the backend runs elsewhere now`, async () => {
		const own = join(dir, 'typed');
		const stored = data.get(ID as never)!;
		await removeDownloadState(ID);
		await mkdir(own);
		await writeFile(join(own, 'film.bin'), content);
		const other = Buffer.alloc(CHUNK, 7);
		const files = [stored.files![0]!, { path: 'gone.bin', size: CHUNK, checksums: [new Bun.CryptoHasher('sha256').update(other).digest('hex') as never] }];
		data.addDataset({ ...stored, files, directory: 'typed-as-relative' }, { kind: 'explicit', path: own });
		for (const checksum of files[0]!.checksums) data.markChunkDownloaded(ID as never, checksum);
		await begin();
		await until(() => transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
		expect(missing()).toBe(1);
		expect(data.listSummaries()[0]!.errorCode).toBeUndefined();
		expect(await readFile(join(own, 'film.bin'))).toEqual(content);
		await until(async () => (await stat(join(own, 'gone.bin')).catch(() => null))?.size === CHUNK);
	});
}

it('goes on after an error in the directory of the data, also when it was typed as relative', async () => {
	const own = join(dir, 'typed');
	const stored = data.get(ID as never)!;
	await removeDownloadState(ID);
	data.addDataset({ ...stored, directory: 'typed-as-relative' }, { kind: 'explicit', path: own });
	for (const checksum of stored.files![0]!.checksums.slice(0, 2)) data.markChunkDownloaded(ID as never, checksum);
	triggerEnableDownload(ID);
	await until(() => data.listSummaries()[0]!.errorDetail === own);
});

for (const whole of [false, true]) {
	it(`waits for the directory of ${whole ? 'whole' : 'half'} data to come back and downloads nothing again`, async () => {
		const own = join(dir, 'disk', 'data');
		const away = join(dir, 'away');
		const stored = data.get(ID as never)!;
		await removeDownloadState(ID);
		await mkdir(own, { recursive: true });
		await writeFile(join(own, 'film.bin'), whole ? content : await readFile(film));
		data.addDataset({ ...stored, directory: own }, { kind: 'explicit', path: own });
		for (const checksum of stored.files![0]!.checksums.slice(0, whole ? 4 : 2)) data.markChunkDownloaded(ID as never, checksum);
		const left = whole ? 0 : 2;
		expect(missing()).toBe(left);
		await rename(own, away);
		// The waits between the attempts, 7 s and more, take a fiftieth of their time.
		const wait = globalThis.setTimeout;
		const attempts = spyOn(ErrorRecovery.prototype as unknown as { attempt(): Promise<void> }, 'attempt');
		const sooner = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0, ...args: never[]) => wait(run, ms >= 7000 ? ms / 50 : ms, ...args)) as never);
		try {
			triggerEnableDownload(ID);
			await until(() => attempts.mock.calls.length >= 2);
			await Bun.sleep(50);
			expect(await stat(own).catch(() => undefined)).toBeUndefined();
			expect(missing()).toBe(left);
			await rename(away, own);
			await until(() => data.listSummaries()[0]!.errorCode === undefined);
			if (!whole) await until(() => transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
		} finally {
			sooner.mockRestore();
			attempts.mockRestore();
		}
		expect(missing()).toBe(left);
	}, 15_000);
}

for (const back of [true, false]) {
	it(`${back ? 'recovers once a file can be opened again' : 'gives up the recovery of a download that has a file it cannot open'}`, async () => {
		let denied = true;
		const { prepare } = SafeDataset.prototype;
		const opening = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args) {
			if (denied) throw Object.assign(new Error('permission denied'), { code: 'EACCES', path: 'film.bin' });
			return prepare.apply(this, args);
		});
		// The waits between the attempts take a minute and more.
		const wait = globalThis.setTimeout;
		const sooner = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0, ...args: never[]) => wait(run, ms >= 60_000 ? ms / 2000 : ms, ...args)) as never);
		try {
			await transfer.enableDownload({ lishID: ID });
			await until(() => recoveries.includes('scheduled'));
			expect(data.listSummaries()[0]).toMatchObject({ errorCode: ErrorCodes.DIRECTORY_ACCESS_DENIED, errorDetail: film });
			if (back) denied = false;
			await until(() => recoveries.includes(back ? 'recovered' : 'exhausted'));
			expect(recoveries.includes('recovered')).toBe(back);
			if (!back) {
				recoveries.length = 0;
				const starting = spyOn(Downloader.prototype, 'initFromManifest').mockRejectedValueOnce(new CodedError(ErrorCodes.DIRECTORY_ACCESS_DENIED, film));
				expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: false });
				starting.mockRestore();
				denied = false;
				await until(() => recoveries.includes('recovered'));
			}
			await until(() => transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
			expect(data.listSummaries()[0]!.errorCode).toBeUndefined();
			expect(missing()).toBe(2);
		} finally {
			sooner.mockRestore();
			opening.mockRestore();
		}
	}, 15_000);
}

for (const outcome of ['fails', 'is stopped'] as const) {
	for (const isShared of [false, true]) {
		it(`gives up the recovery of a download whose verification ${outcome}${isShared ? ', and still recovers its sharing' : ''}`, async () => {
			if (isShared) enableUpload(ID);
			let denied = true;
			const { prepare } = SafeDataset.prototype;
			const opening = spyOn(SafeDataset.prototype, 'prepare').mockImplementation(async function (this: SafeDataset, ...args) {
				if (denied) throw Object.assign(new Error('permission denied'), { code: 'EACCES', path: 'film.bin' });
				return prepare.apply(this, args);
			});
			// The first wait takes a minute.
			const wait = globalThis.setTimeout;
			const sooner = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0, ...args: never[]) => wait(run, ms >= 60_000 ? ms / 100 : ms, ...args)) as never);
			try {
				await transfer.enableDownload({ lishID: ID });
				await until(() => recoveries.includes('scheduled'));
				denied = false;
				recoveries.length = 0;
				await verifyInVain(outcome);
				expect(recoveries).toEqual(isShared ? [] : ['exhausted']);
				if (isShared) await until(() => recoveries.includes('recovered'));
				else await Bun.sleep(800);
				expect(recoveries).toEqual(isShared ? ['attempting', 'recovered'] : ['exhausted']);
				expect(getEnabledUploads().has(ID)).toBe(isShared);
				expect(told()).toBe(outcome === 'fails' ? 'LISH_VERIFY_FAILED' : 'LISH_VERIFY_STOPPED');
				expect(downloading()).toBe(false);
				expect((await transfer.enableDownload({ lishID: ID })).success).toBe(true);
				await until(downloading);
				expect(told()).toBeUndefined();
			} finally {
				sooner.mockRestore();
				opening.mockRestore();
			}
		}, 15_000);
	}
}

for (const what of ['file', 'folder'] as const) {
	it(`gives up the recovery of a download that may read its data and not create a missing ${what}`, async () => {
		const stored = data.get(ID as never)!;
		await removeDownloadState(ID);
		data.add({ ...stored, ...(what === 'folder' ? { directories: [{ path: 'folder' }] } : {}) });
		for (const checksum of stored.files![0]!.checksums.slice(0, 2)) data.markChunkDownloaded(ID as never, checksum as never);
		if (what === 'file') await rm(film);
		const refuse = (): never => {
			throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
		};
		const internals = SafeDataset.prototype as unknown as { file(path: string, use: string, readOnly: boolean): Promise<unknown>; ensureDirectory(path: string): Promise<unknown> };
		const { file } = internals;
		const creating = [
			spyOn(internals, 'file').mockImplementation(async function (this: typeof internals, path, use, readOnly) {
				return use === 'create' ? refuse() : file.call(this, path, use, readOnly);
			}),
			spyOn(internals, 'ensureDirectory').mockImplementation(async () => refuse()),
		];
		// The waits between the attempts take a minute and more.
		const wait = globalThis.setTimeout;
		const sooner = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0, ...args: never[]) => wait(run, ms >= 60_000 ? ms / 2000 : ms, ...args)) as never);
		try {
			await transfer.enableDownload({ lishID: ID });
			await until(() => recoveries.includes('exhausted'));
			expect(recoveries.filter(event => event === 'attempting')).toHaveLength(5);
			expect(data.listSummaries()[0]).toMatchObject({ errorCode: ErrorCodes.DIRECTORY_ACCESS_DENIED, errorDetail: what === 'file' ? film : join(dir, 'folder') });
		} finally {
			sooner.mockRestore();
			for (const spy of creating) spy.mockRestore();
		}
	}, 15_000);
}

it('names the file in the error of a download that was whole and cannot open it', async () => {
	const stored = data.get(ID as never)!;
	await writeFile(film, content);
	await removeDownloadState(ID);
	for (const checksum of stored.files![0]!.checksums) data.markChunkDownloaded(ID as never, checksum as never);
	const opening = spyOn(SafeDataset.prototype as unknown as { file(): Promise<unknown> }, 'file').mockRejectedValue(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
	try {
		expect(await transfer.enableDownload({ lishID: ID })).toMatchObject({ success: false });
	} finally {
		opening.mockRestore();
	}
	expect(data.listSummaries()[0]).toMatchObject({ errorCode: ErrorCodes.DOWNLOAD_ERROR, errorDetail: 'film.bin: permission denied' });
});

describe('a folder that is away while something reads it', () => {
	let disk: string;
	let own: string;
	let away: string;
	const error = (): string | undefined => data.listSummaries()[0]!.errorCode;
	const downloading = (): boolean => transfer.getActiveTransfers().some(({ type }) => type === 'downloading');

	/** The LISH has its own folder on a disk of its own, with `have` of its four chunks. */
	async function place(have: number): Promise<void> {
		disk = join(dir, 'disk');
		own = join(disk, 'data');
		away = join(dir, 'away');
		const stored = data.get(ID as never)!;
		await removeDownloadState(ID);
		await mkdir(own, { recursive: true });
		await writeFile(join(own, 'film.bin'), Buffer.concat([content.subarray(0, have * CHUNK), Buffer.alloc((4 - have) * CHUNK)]));
		data.addDataset({ ...stored, directory: own }, { kind: 'explicit', path: own });
		data.resetVerification(ID as never);
		for (const checksum of stored.files![0]!.checksums.slice(0, have)) data.markChunkDownloaded(ID as never, checksum as never);
		expect(missing()).toBe(4 - have);
	}

	/** Do what Windows refuses while a file is still being closed, which a stopped verification does after its LISH is no longer busy. */
	async function onceClosed(work: () => Promise<void>): Promise<void> {
		for (let tries = 0; ; tries++) {
			try {
				return await work();
			} catch (error) {
				if (tries === 200) throw error;
				await Bun.sleep(5);
			}
		}
	}

	/** One peer asks for the first chunk `times` times. */
	async function peerAsks(times: number): Promise<void> {
		const frame = lpEncode.single(encode({ type: 'getChunk', lishID: ID, chunkID: data.get(ID as never)!.files![0]!.checksums[0] })).subarray();
		const stream = {
			status: 'open',
			send: () => true,
			close: async () => {},
			abort() {},
			async *[Symbol.asyncIterator]() {
				for (let asked = 0; asked < times; asked++) yield frame;
			},
		};
		await handleLISHProtocol(stream as never, data, 'peer-a');
	}

	it('goes on with a verification that began while a peer asked for a file that is lost', async () => {
		await place(4);
		enableUpload(ID);
		// The first one is the peer's, the second one the verification's.
		const gates = [0, 1].map(() => ({ reached: Promise.withResolvers<void>(), gate: Promise.withResolvers<void>() }));
		const { openFile } = SafeDataset.prototype;
		const opening = spyOn(SafeDataset.prototype, 'openFile');
		for (const { reached, gate } of gates)
			opening.mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
				reached.resolve();
				await gate.promise;
				return openFile.apply(this, args);
			});
		const asking = peerAsks(1);
		try {
			await gates[0]!.reached.promise;
			await verify(ID);
			await gates[1]!.reached.promise;
			const begun = events.length;
			await rm(join(own, 'film.bin'));
			gates[0]!.gate.resolve();
			await asking;
			expect(missing()).toBe(4);
			gates[1]!.gate.resolve();
			await until(() => !isBusy(ID));
			expect(events).toHaveLength(begun);
			expect(data.isVerifyPending(ID as never)).toBe(false);
		} finally {
			for (const { gate } of gates) gate.resolve();
			await asking;
			opening.mockRestore();
		}
	});

	it('shares whole data again once their folder is back, also when a verification failed on it', async () => {
		await place(4);
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		enableUpload(ID);
		await rename(own, away);
		await verify(ID);
		await until(() => !isBusy(ID));
		expect(data.isVerifyPending(ID as never)).toBe(true);
		const wait = globalThis.setTimeout;
		const sooner = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0, ...args: never[]) => wait(run, ms >= 7000 ? ms / 50 : ms, ...args)) as never);
		try {
			await peerAsks(3);
			expect(getEnabledUploads().has(ID)).toBe(false);
			await rename(away, own);
			await until(() => getEnabledUploads().has(ID));
		} finally {
			sooner.mockRestore();
		}
		expect(missing()).toBe(0);
	}, 15_000);

	for (const what of ['folder', 'disk'] as const) {
		it(`keeps whole data when a peer asks for them while their ${what} is away, and shares them once it is back`, async () => {
			await place(4);
			expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
			enableUpload(ID);
			const gone = what === 'folder' ? own : disk;
			await rename(gone, away);
			// The waits between the attempts, 7 s and more, take a fiftieth of their time.
			const wait = globalThis.setTimeout;
			const attempts = spyOn(ErrorRecovery.prototype as unknown as { attempt(): Promise<void> }, 'attempt');
			const sooner = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0, ...args: never[]) => wait(run, ms >= 7000 ? ms / 50 : ms, ...args)) as never);
			try {
				await peerAsks(1);
				expect(missing()).toBe(0);
				expect(isBusy(ID)).toBe(false);
				await peerAsks(3);
				expect(error()).toBe('IO_NOT_FOUND');
				expect(getEnabledUploads().has(ID)).toBe(false);
				await until(() => attempts.mock.calls.length >= 2);
				expect(await stat(gone).catch(() => null)).toBeNull();
				expect(missing()).toBe(0);
				await rename(away, gone);
				await until(() => getEnabledUploads().has(ID));
			} finally {
				sooner.mockRestore();
				attempts.mockRestore();
			}
			expect(error()).toBeUndefined();
			expect(missing()).toBe(0);
			expect(getDownloadEnabledLishs().has(ID)).toBe(true);
		}, 15_000);
	}

	for (const what of ['folder', 'disk'] as const) {
		it(`keeps the progress when the ${what} goes away while a chunk is downloaded, and goes on once it is back`, async () => {
			await place(2);
			const gone = what === 'folder' ? own : disk;
			const { checksums } = data.get(ID as never)!.files![0]!;
			const requestChunk = async (_lish: string, chunk: string): Promise<Uint8Array> => {
				await rename(gone, away).catch(() => {});
				const index = checksums.indexOf(chunk as never);
				return new Uint8Array(content.subarray(index * CHUNK, (index + 1) * CHUNK));
			};
			const { download } = Downloader.prototype;
			const starting = spyOn(Downloader.prototype, 'download').mockImplementationOnce(function (this: Downloader) {
				(this as any).peerManager.tryAdd('peer', { requestChunk, close: async () => {}, abort() {} }, 'DIRECT');
				return download.call(this);
			});
			// The waits before the recovery and between its attempts, 7 s and more, take a fiftieth of their time.
			const wait = globalThis.setTimeout;
			const attempts = spyOn(ErrorRecovery.prototype as unknown as { attempt(): Promise<void> }, 'attempt');
			const sooner = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0, ...args: never[]) => wait(run, ms >= 7000 ? ms / 50 : ms, ...args)) as never);
			try {
				expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
				await until(() => error() === 'IO_NOT_FOUND');
				await until(() => attempts.mock.calls.length >= 2);
				expect(await stat(gone).catch(() => null)).toBeNull();
				expect(missing()).toBe(2);
				await rename(away, gone);
				await until(() => error() === undefined && downloading());
			} finally {
				sooner.mockRestore();
				attempts.mockRestore();
				starting.mockRestore();
			}
			expect(missing()).toBe(2);
			expect(await readFile(join(own, 'film.bin'))).toEqual(Buffer.concat([content.subarray(0, 2 * CHUNK), Buffer.alloc(2 * CHUNK)]));
		}, 15_000);
	}

	for (const outcome of ['stopped', 'failed'] as const) {
		it(`still verifies at the user's next resume when the folder was away after a verification ${outcome}`, async () => {
			await place(4);
			expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
			enableUpload(ID);
			await writeFile(join(own, 'film.bin'), Buffer.concat([content.subarray(0, 3 * CHUNK), Buffer.alloc(CHUNK, 9)]));
			const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
			const { promise: gate, resolve: release } = Promise.withResolvers<void>();
			const openFile = SafeDataset.prototype.openFile;
			const reading = spyOn(SafeDataset.prototype, 'openFile').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<typeof openFile>) {
				reach();
				await gate;
				if (outcome === 'failed') throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
				return openFile.apply(this, args);
			} as never);
			await verify(ID);
			await reached;
			const stopping = outcome === 'stopped' ? handlers.stopVerify({ lishID: ID }) : undefined;
			release();
			await stopping;
			await until(() => !isBusy(ID));
			reading.mockRestore();
			const told = outcome === 'stopped' ? 'LISH_VERIFY_STOPPED' : 'LISH_VERIFY_FAILED';
			expect(error()).toBe(told);

			await onceClosed(() => rename(own, away));
			// The waits between the attempts, 7 s and more, take a fiftieth of their time.
			const wait = globalThis.setTimeout;
			const sooner = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0, ...args: never[]) => wait(run, ms >= 7000 ? ms / 50 : ms, ...args)) as never);
			try {
				await peerAsks(3);
				expect(getEnabledUploads().has(ID)).toBe(false);
				// An open window goes on telling this one too.
				expect(error()).toBe(told);
				await rename(away, own);
				if (outcome === 'stopped') await until(() => getEnabledUploads().has(ID));
			} finally {
				sooner.mockRestore();
			}
			expect(error()).toBe(told);
			expect(data.isVerifyPending(ID as never)).toBe(true);
			expect(data.getVerifyPendingLishs()).toEqual(outcome === 'stopped' ? [] : [ID]);
			expect(await transfer.enableDownload({ lishID: ID, unlessPaused: true })).toEqual({ success: false });
			expect(missing()).toBe(0);

			expect((await transfer.enableDownload({ lishID: ID })).success).toBe(true);
			await until(() => missing() === 1 && downloading());
			expect(error()).toBeUndefined();
			expect(data.isVerifyPending(ID as never)).toBe(false);
		}, 15_000);
	}

	for (const what of ['a peer asks for a file that is lost', 'a peer asks for a file that cannot be read', 'the data are moved', 'a move is refused', 'a deletion of the data fails', 'an import fails to replace the LISH'] as const) {
		it(`leaves a verification stopped until the user's resume when ${what}`, async () => {
			await place(2);
			const [reached, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const { openFile } = SafeDataset.prototype;
			const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<typeof openFile>) {
				reached.resolve();
				await gate.promise;
				return openFile.apply(this, args);
			} as never);
			try {
				expect(await transfer.enableDownload({ lishID: ID, verify: true })).toMatchObject({ success: true });
				await reached.promise;
				const stopping = handlers.stopVerify({ lishID: ID });
				gate.resolve();
				await stopping;
				await until(() => !isBusy(ID));
				enableUpload(ID);
				if (what === 'a peer asks for a file that is lost') await onceClosed(() => rm(join(own, 'film.bin')));
				if (what === 'a peer asks for a file that cannot be read') opening.mockRejectedValue(Object.assign(new Error('input/output error'), { code: 'EIO' }));
				const denied = new Error('permission denied');
				if (what.startsWith('a peer')) await peerAsks(3);
				else if (what === 'a deletion of the data fails') {
					const holding = spyOn(data, 'holdChunkFiles').mockRejectedValueOnce(denied);
					expect(await failureOf(handlers.delete({ lishID: ID, deleteLISH: false, deleteData: true }))).toBe('permission denied');
					holding.mockRestore();
				} else if (what === 'an import fails to replace the LISH') {
					const { directory: _directory, chunks: _chunks, ...manifest } = data.get(ID as never)!;
					const preparing = spyOn(SafeDataset.prototype, 'prepare').mockRejectedValueOnce(denied);
					expect(await failureOf(handlers.importManifest(manifest as never, join(dir, 'new'), { overwrite: true, enableDownloading: true, acceptUnverified: true }))).toBe('permission denied');
					preparing.mockRestore();
				} else {
					if (what === 'a move is refused') {
						await mkdir(away);
						await writeFile(join(away, 'film.bin'), 'of the user');
					}
					const moving = failureOf(handlers.move({ lishID: ID, newDirectory: away, moveData: true, createSubdirectory: false }));
					expect(await moving).toEqual(what === 'a move is refused' ? expect.stringContaining('FS_ALREADY_EXISTS') : undefined);
				}
				await Bun.sleep(50);
			} finally {
				gate.resolve();
				opening.mockRestore();
			}
			expect(error()).toBe('LISH_VERIFY_STOPPED');
			expect(data.isVerifyStopped(ID as never)).toBe(true);
			expect(isBusy(ID) || downloading()).toBe(false);
			expect((await transfer.enableDownload({ lishID: ID })).success).toBe(true);
			await until(downloading);
			expect(missing()).toBe(what === 'a peer asks for a file that is lost' ? 4 : 2);
		});
	}

	it('verifies the data in another folder that a LISH is given after its verification was stopped', async () => {
		await place(2);
		data.setVerifyPending(ID as never, true);
		data.setVerifyStopped(ID as never);
		await mkdir(away);
		await writeFile(join(away, 'film.bin'), content);
		await handlers.move({ lishID: ID, newDirectory: away, moveData: false, createSubdirectory: false });
		await until(() => !isBusy(ID));
		expect(error()).toBeUndefined();
		expect(missing()).toBe(0);
	});

	it('names the folder in the error of a verification that cannot open it', async () => {
		await place(2);
		const opening = spyOn(data, 'openDataset').mockRejectedValueOnce(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
		try {
			await verify(ID);
			await until(() => !isBusy(ID));
		} finally {
			opening.mockRestore();
		}
		expect(data.listSummaries()[0]).toMatchObject({ errorCode: 'LISH_VERIFY_FAILED', errorDetail: `${own}: permission denied` });
	});

	for (const what of ['folder', 'disk'] as const) {
		it(`keeps half-downloaded data when the backend starts with a verification owed while their ${what} is away`, async () => {
			await place(2);
			data.setVerifyPending(ID as never, true);
			getDownloadEnabledLishs().add(ID);
			const gone = what === 'folder' ? own : disk;
			await rename(gone, away);
			handlers.resumePendingVerifications();
			await until(() => !isBusy(ID));
			expect(error()).toBe('LISH_VERIFY_FAILED');
			expect(data.isVerifyPending(ID as never)).toBe(true);
			expect(missing()).toBe(2);
			expect(await stat(gone).catch(() => null)).toBeNull();
			await rename(away, gone);
			handlers.resumePendingVerifications();
			await until(downloading);
			expect(error()).toBeUndefined();
			expect(missing()).toBe(2);
		});
	}

	for (const paused of [false, true]) {
		it(`has a folder that is gone downloaded again by the user's resume after a verification failed on it${paused ? ', also of a paused download' : ''}`, async () => {
			await place(2);
			if (paused) {
				expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
				await until(downloading);
				transfer.disableDownload({ lishID: ID });
			}
			await rm(own, { recursive: true });
			await verify(ID);
			await until(() => !isBusy(ID));
			expect(error()).toBe('LISH_VERIFY_FAILED');
			expect(missing()).toBe(2);
			triggerEnableDownload(ID);
			await Bun.sleep(50);
			expect(missing()).toBe(2);
			expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
			await until(async () => downloading() && (await stat(join(own, 'film.bin')).catch(() => null))?.size === content.length);
			expect(missing()).toBe(4);
			expect(error()).toBeUndefined();
			expect(data.isVerifyPending(ID as never)).toBe(false);
		});
	}

	it("keeps the data at the user's resume where no new folder can be made", async () => {
		await place(2);
		await rename(disk, away);
		for (const verify of [true, undefined]) {
			await transfer.enableDownload({ lishID: ID, ...(verify ? { verify } : {}) });
			await until(() => !isBusy(ID) && error() === 'LISH_VERIFY_FAILED');
			expect(missing()).toBe(2);
		}
	});

	it('verifies a LISH without any data whose folder is not there', async () => {
		await place(0);
		await rm(own, { recursive: true });
		await verify(ID);
		await until(() => !isBusy(ID));
		expect(error()).toBeUndefined();
		expect(data.isVerifyPending(ID as never)).toBe(false);
	});
});

for (const [when, held] of [
	['its files are looked at', undefined],
	['its downloader is made, which takes longer than the move', 'moved'],
	['its downloader is made, which ends during the move', 'moving'],
] as const)
	it(`goes on in the new folder when a download is moved while ${when}`, async () => {
		const stored = data.get(ID as never)!;
		const [from, to] = [join(dir, 'from'), join(dir, 'to')];
		await removeDownloadState(ID);
		await mkdir(from);
		await writeFile(join(from, 'film.bin'), await readFile(film));
		data.addDataset({ ...stored, directory: from }, { kind: 'explicit', path: from });
		for (const checksum of stored.files![0]!.checksums.slice(0, 2)) data.markChunkDownloaded(ID as never, checksum as never);
		const downloading = (): boolean => transfer.getActiveTransfers().some(({ type }) => type === 'downloading');
		const { download } = Downloader.prototype;
		const started: string[] = [];
		const [making, made] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const [moveHeld, goOn] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const { initFromManifest } = Downloader.prototype;
		const preparing =
			held &&
			spyOn(Downloader.prototype, 'initFromManifest').mockImplementationOnce(async function (this: Downloader, ...args: Parameters<typeof initFromManifest>) {
				making.resolve();
				await made.promise;
				return initFromManifest.apply(this, args);
			});
		const holdChunkFiles = data.holdChunkFiles.bind(data);
		const holding =
			held === 'moving' &&
			spyOn(data, 'holdChunkFiles').mockImplementationOnce(async lishID => {
				moveHeld.resolve();
				await goOn.promise;
				return holdChunkFiles(lishID);
			});
		const starting = spyOn(Downloader.prototype, 'download').mockImplementation(function (this: Downloader) {
			started.push(this.getDownloadDirectory());
			return download.call(this);
		});
		try {
			const resuming = transfer.enableDownload({ lishID: ID });
			if (held) await making.promise;
			else for (let turn = 0; turn < 20; turn++) await Promise.resolve();
			const moving = handlers.move({ lishID: ID, newDirectory: to, moveData: true, createSubdirectory: false });
			if (held === 'moved') {
				await moving;
				await until(() => !isBusy(ID));
			} else if (held) await moveHeld.promise;
			made.resolve();
			await resuming;
			goOn.resolve();
			await moving;
			await until(() => !isBusy(ID) && downloading());
		} finally {
			made.resolve();
			goOn.resolve();
			starting.mockRestore();
			if (preparing) preparing.mockRestore();
			if (holding) holding.mockRestore();
		}
		// The look may end before the move has stopped the download, which then begins once more in the new folder.
		expect(held ? started : started.slice(-1)).toEqual([to]);
		expect(data.listSummaries()[0]!.errorCode).toBeUndefined();
		expect(missing()).toBe(2);
		expect(await stat(join(from, 'film.bin')).catch(() => null)).toBeNull();
		expect((await stat(join(to, 'film.bin'))).size).toBe(content.length);
	});

for (const [who, when] of [
	['a resume', 'before its download has ended'],
	['the user', 'before its download has ended'],
	['the user', 'while its files are moved'],
] as const)
	it(`goes on only in the new folder when ${who} has a download verified during its move, ${when}`, async () => {
		const stored = data.get(ID as never)!;
		const [from, to] = [join(dir, 'from'), join(dir, 'to')];
		await removeDownloadState(ID);
		await mkdir(from);
		await writeFile(join(from, 'film.bin'), await readFile(film));
		data.addDataset({ ...stored, directory: from }, { kind: 'explicit', path: from });
		for (const checksum of stored.files![0]!.checksums.slice(0, 2)) data.markChunkDownloaded(ID as never, checksum as never);
		const downloading = (): boolean => transfer.getActiveTransfers().some(({ type }) => type === 'downloading');
		await transfer.enableDownload({ lishID: ID });
		await until(downloading);
		const [held, goOn] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const hold = async (): Promise<void> => {
			held.resolve();
			await goOn.promise;
		};
		const { destroy, download } = Downloader.prototype;
		const holdChunkFiles = data.holdChunkFiles.bind(data);
		const holding =
			when === 'while its files are moved'
				? spyOn(data, 'holdChunkFiles').mockImplementationOnce(lishID => hold().then(() => holdChunkFiles(lishID)))
				: spyOn(Downloader.prototype, 'destroy').mockImplementationOnce(async function (this: Downloader) {
						await hold();
						return destroy.call(this);
					});
		const started: string[] = [];
		const starting = spyOn(Downloader.prototype, 'download').mockImplementation(function (this: Downloader) {
			started.push(this.getDownloadDirectory());
			return download.call(this);
		});
		try {
			const moving = handlers.move({ lishID: ID, newDirectory: to, moveData: true, createSubdirectory: false });
			await held.promise;
			if (who === 'a resume') expect(await transfer.enableDownload({ lishID: ID, verify: true })).toEqual({ success: true });
			else await verify(ID);
			if (when === 'while its files are moved') {
				await until(() => getBusyReason(ID) !== 'verifying');
				expect(getBusyReason(ID)).toBe('moving');
			}
			goOn.resolve();
			await moving;
			await until(() => !isBusy(ID) && downloading());
		} finally {
			goOn.resolve();
			starting.mockRestore();
			holding.mockRestore();
		}
		expect(started).toEqual([to]);
		expect(data.listSummaries()[0]!.errorCode).toBeUndefined();
		expect(missing()).toBe(2);
	});

for (const [what, isBad, runsOn] of [
	['goes on once the move has failed when a verification missed a chunk meanwhile', true, false],
	['is told of once when a verification found everything meanwhile', false, false],
	['is whole and stays on when a verification still runs at the end of the move', false, true],
] as const)
	it(`a finished download that moves to its place ${what}`, async () => {
		const stored = data.get(ID as never)!;
		const [from, to] = [join(dir, 'from'), join(dir, 'to')];
		await removeDownloadState(ID);
		await mkdir(from);
		await writeFile(join(from, 'film.bin'), isBad ? Buffer.concat([Buffer.alloc(CHUNK, 9), content.subarray(CHUNK)]) : content);
		data.addDataset({ ...stored, directory: from, finalDirectory: to }, { kind: 'explicit', path: from }, { kind: 'explicit', path: to });
		for (const checksum of stored.files![0]!.checksums) data.markChunkDownloaded(ID as never, checksum as never);
		const downloading = (): boolean => transfer.getActiveTransfers().some(({ type }) => type === 'downloading');
		const [held, goOn, reading, readOn] = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const holdChunkFiles = data.holdChunkFiles.bind(data);
		const holding = spyOn(data, 'holdChunkFiles').mockImplementationOnce(async lishID => {
			held.resolve();
			await goOn.promise;
			return holdChunkFiles(lishID);
		});
		const { download } = Downloader.prototype;
		const { openFile } = SafeDataset.prototype;
		const started: string[] = [];
		const starting = spyOn(Downloader.prototype, 'download').mockImplementation(function (this: Downloader) {
			started.push(this.getDownloadDirectory());
			return download.call(this);
		});
		const opening = spyOn(SafeDataset.prototype, 'openFile');
		try {
			expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
			await held.promise;
			if (runsOn)
				opening.mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
					reading.resolve();
					await readOn.promise;
					return openFile.apply(this, args);
				});
			await verify(ID);
			await (runsOn ? reading.promise : until(() => getBusyReason(ID) === 'moving'));
			expect(started).toEqual([]);
			goOn.resolve();
			if (!isBad) await until(() => data.get(ID as never)?.directory === to);
			readOn.resolve();
			await until(() => !isBusy(ID) && !data.isVerifyPending(ID as never) && (!isBad || downloading()));
			if (!isBad) expect(data.listSummaries()[0]!.errorCode).toBeUndefined();
			expect(getDownloadEnabledLishs().has(ID)).toBe(true);
		} finally {
			goOn.resolve();
			readOn.resolve();
			opening.mockRestore();
			starting.mockRestore();
			holding.mockRestore();
		}
		expect(started).toEqual(isBad ? [from] : []);
		expect(missing()).toBe(isBad ? 1 : 0);
		expect(completed).toBe(1);
	});

for (const isQueued of [false, true])
	it(`a verification ${isQueued ? 'that waits for its turn' : 'under way'} can still be stopped once the final move of the data has failed`, async () => {
		const stored = data.get(ID as never)!;
		const [from, to, other] = [join(dir, 'from'), join(dir, 'to'), join(dir, 'other')];
		await removeDownloadState(ID);
		for (const path of [from, to, other]) await mkdir(path);
		await writeFile(join(from, 'film.bin'), content);
		data.addDataset({ ...stored, directory: from, finalDirectory: to }, { kind: 'explicit', path: from }, { kind: 'explicit', path: to });
		for (const checksum of stored.files![0]!.checksums) data.markChunkDownloaded(ID as never, checksum as never);
		// Something else is in the final place, so the move is refused.
		await writeFile(join(to, 'film.bin'), 'in the way');
		await writeFile(join(other, 'film.bin'), content);
		data.add({ ...stored, id: 'other', directory: other });
		const [reading, readOn] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const { openFile } = SafeDataset.prototype;
		const opening = spyOn(SafeDataset.prototype, 'openFile').mockImplementationOnce(async function (this: SafeDataset, ...args: Parameters<SafeDataset['openFile']>) {
			reading.resolve();
			await readOn.promise;
			return openFile.apply(this, args);
		});
		try {
			if (isQueued) await verify('other');
			await verify(ID);
			await reading.promise;
			const moving = handlers.finalizeDownload(ID);
			// Whether it fails now or waits for the verification first.
			await Promise.race([moving, Bun.sleep(200)]);
			expect(getBusyReason(ID)).toBe('verifying');
			const stopping = handlers.stopVerify({ lishID: ID });
			readOn.resolve();
			await stopping;
			expect(await moving).toEqual({ success: false });
			await until(() => !isBusy(ID) && !isBusy('other'));
		} finally {
			readOn.resolve();
			opening.mockRestore();
		}
		// The next start does not go on with it.
		expect(data.getVerifyPendingLishs()).toEqual([]);
		// One that has begun leaves the data in doubt.
		expect(data.listSummaries().find(({ id }) => id === ID)!.errorCode).toBe(isQueued ? 'LISH_ALREADY_EXISTS' : 'LISH_VERIFY_STOPPED');
	});

for (const moveData of [true, false])
	it(`goes on in the new folder when a paused download is moved ${moveData ? 'with' : 'without'} its data while its files are looked at`, async () => {
		const to = join(dir, 'to');
		const stored = data.get(ID as never)!;
		const own = join(dir, 'own');
		await mkdir(own);
		await writeFile(join(own, 'film.bin'), await readFile(film));
		await removeDownloadState(ID);
		data.addDataset({ ...stored, directory: own }, { kind: 'explicit', path: own });
		for (const checksum of stored.files![0]!.checksums.slice(0, 2)) data.markChunkDownloaded(ID as never, checksum as never);
		if (!moveData) {
			await mkdir(to);
			await writeFile(join(to, 'film.bin'), await readFile(film));
		}
		const downloading = (): boolean => transfer.getActiveTransfers().some(({ type }) => type === 'downloading');
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		await until(downloading);
		transfer.disableDownload({ lishID: ID });
		const [reached, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		holdLookup = async path => {
			if (path !== join(own, 'film.bin')) return;
			holdLookup = undefined;
			reached.resolve();
			await gate.promise;
		};
		try {
			const resuming = transfer.enableDownload({ lishID: ID });
			await reached.promise;
			await handlers.move({ lishID: ID, newDirectory: to, moveData, createSubdirectory: false });
			await until(() => !isBusy(ID));
			expect(missing()).toBe(2);
			gate.resolve();
			expect(await resuming).toEqual({ success: true });
			await until(downloading);
			expect(missing()).toBe(2);
		} finally {
			holdLookup = undefined;
			gate.resolve();
		}
	});

it('leaves no downloader behind that was started while a move stopped the one before', async () => {
	const to = join(dir, 'to');
	const stored = data.get(ID as never)!;
	const own = join(dir, 'own');
	await mkdir(own);
	await writeFile(join(own, 'film.bin'), await readFile(film));
	await removeDownloadState(ID);
	data.addDataset({ ...stored, directory: own }, { kind: 'explicit', path: own });
	for (const checksum of stored.files![0]!.checksums.slice(0, 2)) data.markChunkDownloaded(ID as never, checksum as never);
	const downloading = (): boolean => transfer.getActiveTransfers().some(({ type }) => type === 'downloading');
	const working = new Set<Downloader>();
	const { download, destroy } = Downloader.prototype;
	const starting = spyOn(Downloader.prototype, 'download').mockImplementation(function (this: Downloader) {
		working.add(this);
		return download.call(this);
	});
	const [reached, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
	let first = true;
	const destroying = spyOn(Downloader.prototype, 'destroy').mockImplementation(async function (this: Downloader) {
		const holds = first;
		first = false;
		await destroy.call(this);
		working.delete(this);
		if (!holds) return;
		reached.resolve();
		await gate.promise;
	});
	try {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		await until(downloading);
		const [old] = working;
		const moving = handlers.move({ lishID: ID, newDirectory: to, moveData: true, createSubdirectory: false });
		await reached.promise;
		// As a start does that finds the old one in an error.
		spyOn(old!, 'getError').mockReturnValue({ code: 'IO_NOT_FOUND' } as never);
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		gate.resolve();
		await moving;
		await until(() => !isBusy(ID) && downloading());
		expect([...working].map(one => one.getDownloadDirectory())).toEqual([to]);
	} finally {
		gate.resolve();
		starting.mockRestore();
		destroying.mockRestore();
	}
});

it('moves whole data that waited in the temporary directory to their place', async () => {
	const stored = data.get(ID as never)!;
	await removeDownloadState(ID);
	const [temp, place] = [join(dir, 'temp-whole'), join(dir, 'place')];
	await mkdir(temp);
	await writeFile(join(temp, 'film.bin'), content);
	data.add({ ...stored, directory: temp, finalDirectory: place });
	for (const checksum of stored.files![0]!.checksums) data.markChunkDownloaded(ID as never, checksum as never);
	expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
	await until(() => data.get(ID as never)!.finalDirectory === undefined);
	expect(await readFile(join(place, 'film.bin'))).toEqual(content);
});

for (const again of [false, true]) {
	it(`${again ? 'moves' : 'does not move'} whole data that were paused${again ? ' and resumed' : ''} while the disk was asked about them`, async () => {
		const id = 'whole-in-temp';
		const [temp, final] = [join(dir, 'temp'), join(dir, 'final')];
		await mkdir(temp);
		const { checksums } = data.get(ID as never)!.files![0]!;
		await writeFile(join(temp, '0.bin'), content.subarray(0, CHUNK));
		data.add({ id, created: '2026-01-01T00:00:00Z', chunkSize: CHUNK, checksumAlgo: 'sha256', directory: temp, finalDirectory: final, files: [{ path: '0.bin', size: CHUNK, checksums: [checksums[0]!] }] });
		data.markChunkDownloaded(id as never, checksums[0] as never);
		enabled = [];
		let second: Promise<unknown> | undefined;
		const statFile = SafeDataset.prototype.statFile;
		const look = spyOn(SafeDataset.prototype, 'statFile').mockImplementationOnce(async function (this: SafeDataset, path) {
			expect(transfer.disableDownload({ lishID: id })).toEqual({ success: true });
			if (again) second = transfer.enableDownload({ lishID: id });
			return statFile.call(this, path);
		});
		try {
			expect(await transfer.enableDownload({ lishID: id })).toEqual(again ? { success: true } : { success: false, paused: true });
		} finally {
			look.mockRestore();
		}
		await second;
		if (!again) {
			await Bun.sleep(100);
			expect(enabled).toEqual([]);
			expect(data.get(id as never)!.finalDirectory).toBe(final);
			expect(await transfer.enableDownload({ lishID: id })).toEqual({ success: true });
		}
		await until(() => data.get(id as never)!.finalDirectory === undefined);
		expect(await readFile(join(final, '0.bin'))).toEqual(Buffer.from(content.subarray(0, CHUNK)));
	});
}

it('says that a download was paused, not that it waits for a network, when the pause comes while its files are looked at', async () => {
	expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
	leaveNetwork();
	const resuming = transfer.enableDownload({ lishID: ID });
	for (let turn = 0; turn < 20; turn++) await Promise.resolve();
	expect(transfer.disableDownload({ lishID: ID })).toEqual({ success: true });
	expect(await resuming).toEqual({ success: false, paused: true });
	expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: false, waitsForNetwork: true });
});

it('says that a download waits when its network is left and when it is resumed without one', async () => {
	expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
	waiting = [];
	leaveNetwork();
	expect(waiting).toEqual([true]);
	transfer.disableDownload({ lishID: ID });
	expect((await transfer.enableDownload({ lishID: ID })).success).toBe(false);
	expect(waiting).toEqual([true, undefined, true]);
	enabled = [];
	joinNetwork();
	await until(() => enabled.length > 0 && transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
});

it('does not say that a download waits for a network that is joined when its disk is away', async () => {
	const { chunkSize, checksumAlgo, created, files } = data.get(ID as never)!;
	data.add({ id: 'away' as never, chunkSize, checksumAlgo, created, files, directory: join(dir, 'disk', 'away') } as never);
	await mkdir(join(dir, 'disk'));
	expect(await transfer.enableDownload({ lishID: 'away' })).toEqual({ success: true });
	await until(() => transfer.getActiveTransfers().some(({ lishID, type }) => lishID === 'away' && type === 'downloading'));
	leaveNetwork();
	await rm(join(dir, 'disk'), { recursive: true });
	joinNetwork();
	await until(() => data.listSummaries().some(({ id, errorCode }) => id === 'away' && errorCode === 'IO_NOT_FOUND'));
	waiting = [];
	expect((await transfer.enableDownload({ lishID: 'away' })).success).toBe(false);
	expect(waiting).toEqual([]);
});

it('takes for a pause only what the user turned off, and that no longer once the LISH is replaced', async () => {
	await disableReplacedDownload(ID);
	expect(await transfer.enableDownload({ lishID: ID, unlessPaused: true })).toEqual({ success: true });
	transfer.disableDownload({ lishID: ID });
	expect(await transfer.enableDownload({ lishID: ID, unlessPaused: true })).toEqual({ success: false, paused: true });
	await removeDownloadState(ID);
	expect(await transfer.enableDownload({ lishID: ID, unlessPaused: true })).toEqual({ success: true });
});

it('starts nothing for a resume that is not to undo a pause, once the download was paused', async () => {
	expect(await transfer.enableDownload({ lishID: ID, unlessPaused: true })).toEqual({ success: false, paused: true });
	expect(getDownloadEnabledLishs().has(ID)).toBe(false);
	expect(data.getDownloadEnabledLishs().has(ID)).toBe(false);
	expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
	expect(await transfer.enableDownload({ lishID: ID, unlessPaused: true })).toEqual({ success: true });
});

describe('a verification that cannot read a file', () => {
	const pair = 'one-unreadable';
	const [good, bad] = [content.subarray(0, CHUNK), content.subarray(CHUNK, 2 * CHUNK)];
	let unreadable: boolean;
	let open: ReturnType<typeof spyOn>;
	const wanting = (): number => data.getMissingChunks(pair as never).length;
	const summary = () => data.listSummaries().find(({ id }) => id === pair);
	const stored = (): { code: string | undefined; owed: boolean } => ({ code: summary()?.errorCode, owed: data.isVerifyPending(pair as never) });
	const ended = (): Promise<void> => until(() => !isBusy(pair));

	/** Both files are stored as whole, but the second one has changed and cannot be opened. */
	beforeEach(async () => {
		const directory = join(dir, 'pair');
		await mkdir(directory);
		const files = [good, bad].map((part, index) => ({ path: `${index}.bin`, size: CHUNK, checksums: [new Bun.CryptoHasher('sha256').update(part).digest('hex')] }));
		data.add({ id: pair, created: '2026-01-01T00:00:00Z', chunkSize: CHUNK, checksumAlgo: 'sha256', directory, files });
		for (const { checksums } of files) data.markChunkDownloaded(pair as never, checksums[0] as never);
		await writeFile(join(directory, '0.bin'), good);
		await writeFile(join(directory, '1.bin'), Buffer.alloc(CHUNK, 9));
		unreadable = true;
		const original = SafeDataset.prototype.openFile;
		open = spyOn(SafeDataset.prototype, 'openFile').mockImplementation(function (this: SafeDataset, ...args: Parameters<typeof original>) {
			if (unreadable && args[0] === '1.bin') return Promise.reject(Object.assign(new Error('permission denied'), { code: 'EACCES' }));
			return original.apply(this, args);
		} as typeof original);
	});
	afterEach(() => void open.mockRestore());

	for (const network of [true, false]) {
		it(`leaves an error that only the user's next resume takes back${network ? '' : ', without a network'}`, async () => {
			joined = network;
			expect((await transfer.enableDownload({ lishID: pair, verify: true })).success).toBe(true);
			await ended();
			expect(stored()).toEqual({ code: 'LISH_VERIFY_FAILED', owed: true });
			expect(summary()?.errorDetail).toBe('1.bin: permission denied');
			expect(events).toContain('transfer.download:error');
			// What the command line repeats after a verification, and what turns sharing on.
			expect(await transfer.enableDownload({ lishID: pair, unlessPaused: true })).toEqual({ success: false });
			transfer.enableUpload({ lishID: pair });
			expect(stored()).toEqual({ code: 'LISH_VERIFY_FAILED', owed: true });

			// A plain resume verifies too: that is owed since.
			expect((await transfer.enableDownload({ lishID: pair })).success).toBe(true);
			await ended();
			expect(stored()).toEqual({ code: 'LISH_VERIFY_FAILED', owed: true });

			unreadable = false;
			expect((await transfer.enableDownload({ lishID: pair })).success).toBe(true);
			await until(() => wanting() === 1 && !isBusy(pair));
			expect(stored()).toEqual({ code: undefined, owed: false });
		});
	}

	it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('names a file nobody may read', async () => {
		unreadable = false;
		await chmod(join(dir, 'pair', '1.bin'), 0);
		await verify(pair);
		await ended();
		expect(summary()?.errorDetail).toStartWith('1.bin: ');
	});

	it('does not take data for missing when the disk fails while they are read', async () => {
		unreadable = false;
		const original = open.getMockImplementation()!;
		open.mockImplementation(async function (this: SafeDataset, ...args: unknown[]) {
			const file = await original.apply(this, args);
			if (args[0] === '0.bin') file.read = () => Promise.reject(Object.assign(new Error('input/output error'), { code: 'EIO' }));
			return file;
		});
		await verify(pair);
		await ended();
		expect(stored()).toEqual({ code: 'LISH_VERIFY_FAILED', owed: true });
		expect(summary()?.errorDetail).toBe('0.bin: input/output error');
		expect(wanting()).toBe(0);
	});

	for (const [way, before] of [
		['at its first run', false],
		['after one that failed', true],
	] as const) {
		for (const all of [false, true]) {
			it(`takes no data for right that a verification stopped ${way} did not get to${all ? ', stopped with all others' : ''}`, async () => {
				const stopVerification = (): Promise<unknown> => (all ? handlers.cancelVerifyAll() : handlers.stopVerify({ lishID: pair }));
				if (before) {
					await verify(pair);
					await ended();
					expect(stored().code).toBe('LISH_VERIFY_FAILED');
					// Nothing runs that could be stopped, and what failed stays so.
					await stopVerification();
					expect(stored()).toEqual({ code: 'LISH_VERIFY_FAILED', owed: true });
				}
				unreadable = false;
				const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
				const { promise: gate, resolve: release } = Promise.withResolvers<void>();
				const original = open.getMockImplementation()!;
				open.mockImplementation(async function (this: SafeDataset, ...args: unknown[]) {
					if (args[0] === '1.bin') {
						reach();
						await gate;
					}
					return original.apply(this, args);
				});
				await verify(pair);
				await reached;
				const stopping = stopVerification();
				release();
				await stopping;
				await ended();
				expect(stored()).toEqual({ code: 'LISH_VERIFY_STOPPED', owed: true });
				expect(events).toContain('transfer.download:error');
				expect(data.getVerifyPendingLishs()).toEqual([]);
				transfer.enableUpload({ lishID: pair });
				expect(await transfer.enableDownload({ lishID: pair, unlessPaused: true })).toEqual({ success: false });
				expect(stored().code).toBe('LISH_VERIFY_STOPPED');

				open.mockImplementation(original);
				expect((await transfer.enableDownload({ lishID: pair })).success).toBe(true);
				await until(() => wanting() === 1 && !isBusy(pair));
				expect(stored()).toEqual({ code: undefined, owed: false });
			});
		}
	}

	const isDownloading = (): boolean => transfer.getActiveTransfers().some(({ lishID, type }) => lishID === pair && type === 'downloading');
	/** Have the second file downloaded, with the download running. */
	const startDownload = async (): Promise<void> => {
		await rm(join(dir, 'pair', '1.bin'));
		unreadable = false;
		expect((await transfer.enableDownload({ lishID: pair })).success).toBe(true);
		await until(isDownloading);
		expect(wanting()).toBe(1);
	};

	for (const all of [false, true]) {
		it(`lets a running download go on when its verification is stopped${all ? ' with all others' : ''}`, async () => {
			await startDownload();
			const release = holdReads();
			await verify(pair);
			const stopping = all ? handlers.cancelVerifyAll() : handlers.stopVerify({ lishID: pair });
			release();
			await stopping;
			await ended();
			expect(stored()).toEqual({ code: undefined, owed: false });
			expect(events).not.toContain('transfer.download:error');
			expect(isDownloading()).toBe(true);
		});
	}

	it('pauses a running download when its verification fails, until one succeeds', async () => {
		await startDownload();
		unreadable = true;
		await verify(pair);
		await ended();
		expect(stored()).toEqual({ code: 'LISH_VERIFY_FAILED', owed: true });
		expect(isDownloading()).toBe(false);
		unreadable = false;
		expect((await transfer.enableDownload({ lishID: pair })).success).toBe(true);
		await until(isDownloading);
		expect(stored()).toEqual({ code: undefined, owed: false });
	});

	it('forgets a verification stopped before it began', async () => {
		unreadable = false;
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		const original = open.getMockImplementation()!;
		open.mockImplementation(async function (this: SafeDataset, ...args: unknown[]) {
			await gate;
			return original.apply(this, args);
		});
		await verify(ID);
		await verify(pair);
		await handlers.stopVerify({ lishID: pair });
		expect(stored()).toEqual({ code: undefined, owed: false });
		release();
		await until(() => !isBusy(ID));
	});

	for (const all of [false, true]) {
		for (const network of [true, false]) {
			it(`takes no data for right when the verification a resume asked for is stopped before it began${all ? ' with all others' : ''}${network ? '' : ', without a network'}`, async () => {
				unreadable = false;
				if (!network) leaveNetwork();
				const { promise: gate, resolve: release } = Promise.withResolvers<void>();
				const original = open.getMockImplementation()!;
				open.mockImplementation(async function (this: SafeDataset, ...args: unknown[]) {
					await gate;
					return original.apply(this, args);
				});
				await verify(ID);
				enabled = [];
				expect((await transfer.enableDownload({ lishID: pair, verify: true })).success).toBe(true);
				// An open window has to know before the verification ends, or a pause of all would leave this one out.
				expect(enabled).toEqual([pair]);
				const stopping = all ? handlers.cancelVerifyAll() : handlers.stopVerify({ lishID: pair });
				release();
				await stopping;
				expect(stored()).toEqual({ code: 'LISH_VERIFY_STOPPED', owed: true });
				expect(events).toContain('transfer.download:error');
				expect(getDownloadEnabledLishs().has(pair)).toBe(true);
				await until(() => !isBusy(ID));
				expect(await transfer.enableDownload({ lishID: pair, unlessPaused: true })).toEqual({ success: false });
			});
		}
	}

	for (const all of [false, true]) {
		it(`leaves an error when the verification of an added LISH that is to be downloaded is stopped before it began${all ? ' with all others' : ''}`, async () => {
			unreadable = false;
			const { promise: gate, resolve: release } = Promise.withResolvers<void>();
			await verify(ID);
			const original = open.getMockImplementation()!;
			open.mockImplementation(async function (this: SafeDataset, ...args: unknown[]) {
				await gate;
				return original.apply(this, args);
			});
			const { directory: _directory, ...manifest } = { ...data.get(pair as never)!, id: 'added' };
			await handlers.importManifest(manifest as never, dir, { enableDownloading: true, acceptUnverified: true });
			const stopping = all ? handlers.cancelVerifyAll() : handlers.stopVerify({ lishID: 'added' });
			release();
			await stopping;
			expect(getDownloadEnabledLishs().has('added')).toBe(true);
			expect(data.listSummaries().find(({ id }) => id === 'added')?.errorCode).toBe('LISH_VERIFY_STOPPED');
			await until(() => !isBusy(ID));
			expect(await transfer.enableDownload({ lishID: 'added' })).toEqual({ success: true });
			await until(() => transfer.getActiveTransfers().some(({ lishID, type }) => lishID === 'added' && type === 'downloading'));
		});
	}

	let release: () => void;
	/** Settles once somebody waits for the release of the last {@link holdReads}. */
	let held: Promise<void>;
	/** Have verifications read nothing until the returned release. A move may copy the data, which reads them too. */
	const holdReads = (): (() => void) => {
		unreadable = false;
		const { promise: gate, resolve: release } = Promise.withResolvers<void>();
		const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
		held = reached;
		const original = open.getMockImplementation()!;
		open.mockImplementation(async function (this: SafeDataset, ...args: unknown[]) {
			if (getBusyReason(ID) !== 'moving') {
				reach();
				await gate;
			}
			return original.apply(this, args);
		});
		return release;
	};

	const running = (): boolean => transfer.getActiveTransfers().some(({ lishID, type }) => lishID === ID && type === 'downloading');

	for (const all of [false, true]) {
		for (const [why, wait] of [
			[
				'its network was left and joined',
				async () => {
					leaveNetwork();
					joinNetwork();
				},
			],
			[
				'the network was restarted',
				async () => {
					const paused = [transfer.pauseAll(), handlers.pauseForNetworkRestart()];
					release();
					await Promise.all(paused);
					const snapshot = await transfer.clearAll({ preserveRecovery: true });
					release = holdReads();
					await transfer.restoreAll(data.getDownloadEnabledLishs(), snapshot);
					transfer.resumeAll();
					handlers.resumeMutations();
				},
			],
			['it was moved', () => handlers.move({ lishID: ID, newDirectory: join(dir, 'moved'), moveData: true, createSubdirectory: false })],
			[
				'it was paused and resumed',
				async () => {
					transfer.disableDownload({ lishID: ID });
					expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
				},
			],
		] as [string, () => Promise<unknown>][]) {
			it(`goes on with a download that waits for its verification since ${why}, when that is stopped before it began${all ? ' with all others' : ''}`, async () => {
				expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
				release = holdReads();
				await verify(pair);
				// Before a move begins, during which it would not be held.
				await held;
				await verify(ID);
				await wait();
				await until(() => handlers.list().pendingVerification.includes(ID));
				await Bun.sleep(20);
				expect(running()).toBe(false);
				const stopping = all ? handlers.cancelVerifyAll() : handlers.stopVerify({ lishID: ID });
				if (all) release();
				await stopping;
				// Asked for by the stop itself, not by the backend looking after its downloads a while after its start.
				expect(transfer.getActiveTransfers()).toContainEqual(expect.objectContaining({ lishID: ID, type: expect.stringMatching(/^(starting|downloading)$/) }));
				await until(running);
				expect(data.isVerifyPending(ID as never)).toBe(false);
				expect(data.listSummaries().find(({ id }) => id === ID)!.errorCode).toBeUndefined();
				release();
				await ended();
			});
		}
	}

	it('goes on after the verification with a download that waited for its network, which was joined during it', async () => {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		await until(running);
		leaveNetwork();
		expect(getDownloadEnabledLishs().has(ID)).toBe(false);
		const release = holdReads();
		await verify(ID);
		joinNetwork();
		await Bun.sleep(20);
		expect(running()).toBe(false);
		release();
		await until(running);
		expect(getDownloadEnabledLishs().has(ID)).toBe(true);
	});

	it('leaves a download off after a verification when its start at the join of its network failed', async () => {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		await until(running);
		leaveNetwork();
		const enabling = spyOn(Downloader.prototype, 'enable').mockImplementationOnce(async function (this: Downloader) {
			(this as any).setError('IO_NOT_FOUND', dir);
		});
		try {
			joinNetwork();
			await until(() => data.listSummaries()[0]!.errorCode === 'IO_NOT_FOUND');
		} finally {
			enabling.mockRestore();
		}
		await verify(ID);
		await until(() => !isBusy(ID));
		await Bun.sleep(50);
		expect(running()).toBe(false);
		expect(getDownloadEnabledLishs().has(ID)).toBe(false);
	});

	it('goes on with a download that waited for its network, which was joined during a move that failed', async () => {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		await until(running);
		leaveNetwork();
		const holding = spyOn(data, 'holdChunkFiles').mockImplementationOnce(async () => {
			joinNetwork();
			await Bun.sleep(20);
			throw new Error('permission denied');
		});
		try {
			expect(await failureOf(handlers.move({ lishID: ID, newDirectory: join(dir, 'moved'), moveData: true, createSubdirectory: false }))).toBe('permission denied');
		} finally {
			holding.mockRestore();
		}
		await until(running);
		expect(getDownloadEnabledLishs().has(ID)).toBe(true);
	});

	it('tells of a verification that was stopped while a move of its data ended it', async () => {
		const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
		const { promise: gate, resolve: go } = Promise.withResolvers<void>();
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		const destroy = Downloader.prototype.destroy;
		const destroying = spyOn(Downloader.prototype, 'destroy').mockImplementationOnce(async function (this: Downloader) {
			reach();
			await gate;
			return destroy.call(this);
		});
		try {
			release = holdReads();
			await verify(ID);
			const moving = handlers.move({ lishID: ID, newDirectory: join(dir, 'moved'), moveData: true, createSubdirectory: false }).catch(() => {});
			release();
			await reached;
			transfer.disableDownload({ lishID: ID });
			await handlers.stopVerify({ lishID: ID });
			go();
			await moving;
		} finally {
			destroying.mockRestore();
		}
		expect(data.listSummaries().find(({ id }) => id === ID)!.errorCode).toBe('LISH_VERIFY_STOPPED');
		expect(data.getVerifyPendingLishs()).toEqual([]);
	});

	for (const all of [false, true]) {
		for (const isQueued of [true, false]) {
			it(`starts a download only after the move of its data when its verification ${isQueued ? 'that waits for its turn' : 'under way'} is stopped meanwhile${all ? ' with all others' : ''}`, async () => {
				expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
				await until(running);
				release = holdReads();
				if (isQueued) {
					await verify(pair);
					await held;
				}
				const [moves, goOn] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
				const holdChunkFiles = data.holdChunkFiles.bind(data);
				const holding = spyOn(data, 'holdChunkFiles').mockImplementationOnce(async lishID => {
					moves.resolve();
					await goOn.promise;
					return holdChunkFiles(lishID);
				});
				// The stop ends the move, and a file that was linked to its new place would keep that second name.
				const linking = spyOn(SafeDataset.prototype, 'linkFileTo').mockRejectedValue(new CodedError(ErrorCodes.FS_MOVE_UNSUPPORTED));
				const { download } = Downloader.prototype;
				let started = 0;
				const starting = spyOn(Downloader.prototype, 'download').mockImplementation(function (this: Downloader) {
					started++;
					return download.call(this);
				});
				try {
					const moving = handlers.move({ lishID: ID, newDirectory: join(dir, 'moved'), moveData: true, createSubdirectory: false }).catch(() => {});
					await moves.promise;
					await verify(ID);
					if (!isQueued) await held;
					const stopping = all ? handlers.cancelVerifyAll() : handlers.stopVerify({ lishID: ID });
					expect(getBusyReason(ID)).toBe('moving');
					release();
					await stopping;
					await ended();
					await Bun.sleep(50);
					expect(getBusyReason(ID)).toBe('moving');
					expect(started).toBe(0);
					goOn.resolve();
					await moving;
					// One that has begun leaves the data in doubt, and the download to the user.
					if (isQueued) await until(running);
					expect(isBusy(ID)).toBe(false);
					expect(started).toBe(isQueued ? 1 : 0);
				} finally {
					release();
					goOn.resolve();
					starting.mockRestore();
					linking.mockRestore();
					holding.mockRestore();
				}
				expect(data.listSummaries().find(({ id }) => id === ID)!.errorCode).toBe(isQueued ? undefined : 'LISH_VERIFY_STOPPED');
			});
		}
	}

	for (const back of [true, false]) {
		it(`goes on with a download whose network was left during its verification${back ? ' and joined again before the end of it' : ' once it is joined again'}`, async () => {
			expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
			const release = holdReads();
			await verify(ID);
			leaveNetwork();
			if (back) joinNetwork();
			await Bun.sleep(20);
			expect(running()).toBe(false);
			release();
			await until(() => !isBusy(ID));
			if (!back) {
				await Bun.sleep(50);
				expect(running()).toBe(false);
				expect(getNetworkSuspendedLishs()).toEqual([ID]);
				joinNetwork();
			}
			await until(running);
			expect(getNetworkSuspendedLishs()).toEqual([]);
			expect(getDownloadEnabledLishs().has(ID)).toBe(true);
		});
	}

	for (const owed of [true, false]) {
		it(`starts a download that was paused and resumed again during a verification ${owed ? 'its first resume' : 'the user'} started`, async () => {
			if (owed) data.setVerifyPending(ID as never, true);
			const release = holdReads();
			if (owed) expect((await transfer.enableDownload({ lishID: ID })).success).toBe(true);
			else await verify(ID);
			expect(isBusy(ID)).toBe(true);
			const started = events.filter(event => event === 'started').length;
			transfer.disableDownload({ lishID: ID });
			expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
			expect(data.getDownloadEnabledLishs().has(ID as never)).toBe(true);
			release();
			await until(() => transfer.getActiveTransfers().some(({ lishID, type }) => lishID === ID && type === 'downloading'));
			expect(events.filter(event => event === 'started').length).toBe(started);
		});
	}

	it('goes on with the verification and the download that waits for it after a factory reset that keeps them', async () => {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		const release = holdReads();
		await verify(ID);
		const paused = [transfer.pauseAll(), handlers.pauseMutations()];
		await Promise.all(paused);
		const stopping = stop();
		release();
		await stopping;
		const snapshot = await transfer.clearAll();
		await transfer.restoreAll(data.getDownloadEnabledLishs(), snapshot);
		handlers.resumeMutations();
		transfer.resumeAll();
		await until(running);
		expect(data.isVerifyPending(ID as never)).toBe(false);
	});

	for (const what of ['deletion', 'deletion of its data', 'replacement'] as const) {
		it(`goes on with a download after a ${what} that failed`, async () => {
			expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
			unreadable = false;
			const release = holdReads();
			enableUpload(ID);
			data.setUploadEnabled(ID as never, true);
			await verify(pair);
			await verify(ID);
			const { directory: _directory, ...manifest } = data.get(ID as never)!;
			const failure = new Error('permission denied');
			const prepare = SafeDataset.prototype.prepare;
			const failing =
				what === 'replacement'
					? spyOn(SafeDataset.prototype, 'prepare').mockImplementation(function (this: SafeDataset, ...args: Parameters<typeof prepare>) {
							return args[1]?.writable ? Promise.reject(failure) : prepare.apply(this, args);
						})
					: spyOn(data, 'holdChunkFiles').mockRejectedValueOnce(failure);
			try {
				const failed = what === 'replacement' ? handlers.importManifest(manifest as never, join(dir, 'new'), { overwrite: true, enableDownloading: true, acceptUnverified: true }) : handlers.delete({ lishID: ID, deleteLISH: what === 'deletion', deleteData: true });
				expect(await failureOf(failed)).toBe('permission denied');
				otherJoined = true;
			} finally {
				failing.mockRestore();
				release();
			}
			await until(running);
			expect(data.isVerifyPending(ID as never)).toBe(false);
			expect(missing()).toBe(2);
			if (what !== 'replacement') expect(getEnabledUploads().has(ID)).toBe(true);
			leaveNetwork();
			expect(running()).toBe(false);
		});
	}

	for (const [what, answer] of [
		['waits for its own network', { success: false, waitsForNetwork: true }],
		['was paused by the user', { success: false, paused: true }],
	] as const)
		it(`keeps to itself that a download ${what} when its deletion fails`, async () => {
			unreadable = false;
			if (what === 'waits for its own network') {
				expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
				otherJoined = true;
				leaveNetwork();
			}
			expect(await transfer.enableDownload({ lishID: ID, unlessPaused: true })).toEqual(answer);
			const failing = spyOn(data, 'holdChunkFiles').mockRejectedValueOnce(new Error('permission denied'));
			try {
				expect(await failureOf(handlers.delete({ lishID: ID, deleteLISH: true, deleteData: true }))).toBe('permission denied');
			} finally {
				failing.mockRestore();
			}
			await until(() => !isBusy(ID) && !data.isVerifyPending(ID as never));
			await Bun.sleep(50);
			expect(transfer.getActiveTransfers()).toEqual([]);
			expect(await transfer.enableDownload({ lishID: ID, unlessPaused: true })).toEqual(answer);
		});

	it('stays paused when its deletion fails right after a resume with a verification that it overtook', async () => {
		unreadable = false;
		const failing = spyOn(data, 'holdChunkFiles').mockRejectedValueOnce(new Error('permission denied'));
		try {
			const resumed = transfer.enableDownload({ lishID: ID, verify: true });
			expect(await failureOf(handlers.delete({ lishID: ID, deleteLISH: true, deleteData: true }))).toBe('permission denied');
			expect(await resumed).toMatchObject({ success: false });
		} finally {
			failing.mockRestore();
		}
		await until(() => !isBusy(ID) && !data.isVerifyPending(ID as never));
		leaveNetwork();
		joinNetwork();
		await Bun.sleep(100);
		expect(running()).toBe(false);
		expect(await transfer.enableDownload({ lishID: ID, unlessPaused: true })).toEqual({ success: false, paused: true });
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
	});

	for (const what of ['deletion', 'replacement'] as const)
		for (const again of [false, true])
			it(`resumes a paused download only in its own network after a ${what} that failed${again ? ', also when it is paused once more' : ''}`, async () => {
				unreadable = false;
				otherJoined = true;
				joined = false;
				const { directory: _directory, ...manifest } = data.get(ID as never)!;
				const failure = new Error('permission denied');
				const failing = what === 'replacement' ? spyOn(SafeDataset.prototype, 'prepare').mockRejectedValueOnce(failure) : spyOn(data, 'holdChunkFiles').mockRejectedValueOnce(failure);
				try {
					const failed = what === 'replacement' ? handlers.importManifest(manifest as never, join(dir, 'new'), { overwrite: true, enableDownloading: true, acceptUnverified: true }) : handlers.delete({ lishID: ID, deleteLISH: true, deleteData: true });
					expect(await failureOf(failed)).toBe('permission denied');
				} finally {
					failing.mockRestore();
				}
				await until(() => !isBusy(ID) && !data.isVerifyPending(ID as never));
				if (again) transfer.disableDownload({ lishID: ID });
				expect(getNetworkSuspendedLishs()).toEqual([]);
				joinNetwork();
				await Bun.sleep(50);
				expect(running()).toBe(false);
				joined = false;
				expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: false, waitsForNetwork: true });
				joinNetwork();
				await until(running);
			});

	it('says that a download waits each time its network is left during its verification', async () => {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		const release = holdReads();
		await verify(ID);
		waiting = [];
		leaveNetwork();
		joinNetwork();
		leaveNetwork();
		expect(waiting).toEqual([true, true]);
		release();
		await until(() => !isBusy(ID));
		transfer.disableDownload({ lishID: ID });
		joinNetwork();
		await Bun.sleep(50);
		expect(transfer.getActiveTransfers()).toEqual([]);
	});

	it('does not start a download paused during a verification in which its network was left and joined', async () => {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		const release = holdReads();
		await verify(ID);
		leaveNetwork();
		transfer.disableDownload({ lishID: ID });
		joinNetwork();
		release();
		await until(() => !isBusy(ID));
		await Bun.sleep(50);
		expect(transfer.getActiveTransfers()).toEqual([]);
		expect(getDownloadEnabledLishs().has(ID)).toBe(false);
	});

	it('lets a running download go on when it is resumed once more during its verification', async () => {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		await until(running);
		const release = holdReads();
		await verify(ID);
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		// A run that has just begun is made ready first.
		await until(running);
		const stopping = handlers.stopVerify({ lishID: ID });
		release();
		await stopping;
		await until(() => !isBusy(ID));
		await until(running);
		expect(data.isVerifyPending(ID as never)).toBe(false);
	});

	for (const { removed, stopped } of [{ removed: true }, { removed: false }, { removed: false, stopped: true }]) {
		it(`leaves no error when a LISH only shared now, whose download was ${removed ? 'removed' : 'replaced'} before its verification began${stopped ? ' and after that was stopped' : ''}, is not verified either`, async () => {
			const release = holdReads();
			await verify(ID);
			const { directory: _directory, ...manifest } = { ...data.get(pair as never)!, id: 'added' };
			await handlers.importManifest(manifest as never, dir, { enableDownloading: true, acceptUnverified: true });
			if (stopped) await handlers.stopVerify({ lishID: 'added' });
			if (removed) await handlers.delete({ lishID: 'added', deleteLISH: true, deleteData: false });
			await handlers.importManifest(manifest as never, dir, { enableSharing: true, overwrite: !removed, acceptUnverified: true });
			await handlers.stopVerify({ lishID: 'added' });
			expect(data.listSummaries().find(({ id }) => id === 'added')?.errorCode).toBeUndefined();
			expect(data.isVerifyPending('added' as never)).toBe(false);
			release();
			await until(() => !isBusy(ID));
		});
	}

	it('says that the download of an added LISH is on before its data are verified', async () => {
		unreadable = false;
		const lish = { ...data.get(pair as never)!, id: 'added' };
		const { directory: _directory, ...manifest } = lish;
		enabled = [];
		await handlers.importManifest(manifest as never, dir, { enableDownloading: true, acceptUnverified: true });
		expect(enabled[0]).toBe('added');
		await until(() => !isBusy('added'));
	});

	it('keeps the error of something else when a verification succeeds', async () => {
		unreadable = false;
		data.setError(pair as never, 'DISK_FULL', 'detail');
		await verify(pair);
		await until(() => wanting() === 1 && !isBusy(pair));
		expect(stored()).toEqual({ code: 'DISK_FULL', owed: false });
	});
});

it('stays off when it is paused before the verification ends', async () => {
	const enabling = transfer.enableDownload({ lishID: ID, verify: true });
	transfer.disableDownload({ lishID: ID });
	await enabling;
	await until(() => !data.isVerifyPending(ID as never));
	expect(getDownloadEnabledLishs().has(ID)).toBe(false);
	expect(transfer.getActiveTransfers().some(({ type }) => type === 'downloading' || type === 'allocating')).toBe(false);
});

it('verifies the data when that is asked for while a resume paused again still looks at the disk', async () => {
	await writeFile(film, Buffer.concat([Buffer.alloc(CHUNK, 9), content.subarray(CHUNK, 2 * CHUNK), Buffer.alloc(2 * CHUNK)]));
	const first = transfer.enableDownload({ lishID: ID });
	for (let turn = 0; turn < 20; turn++) await Promise.resolve();
	transfer.disableDownload({ lishID: ID });
	expect(await Promise.all([first, transfer.enableDownload({ lishID: ID, verify: true })])).toEqual([{ success: false }, { success: true }]);
	await until(() => missing() === 3 && transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
});

it('verifies the data also when the download runs already', async () => {
	await writeFile(film, Buffer.concat([Buffer.alloc(CHUNK, 9), content.subarray(CHUNK, 2 * CHUNK), Buffer.alloc(2 * CHUNK)]));
	expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
	expect(await transfer.enableDownload({ lishID: ID, verify: true })).toEqual({ success: true });
	await until(() => missing() === 3 && transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
	expect(downloaders).toBe(1);
});

it('refuses a verification while the network is about to restart, and lets the download run', async () => {
	expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
	await until(() => transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
	await handlers.pauseForNetworkRestart();
	expect(await transfer.enableDownload({ lishID: ID, verify: true })).toEqual({ success: false });
	expect(transfer.getActiveTransfers().some(({ type }) => type === 'downloading')).toBe(true);
	handlers.resumeMutations();
	expect(await transfer.enableDownload({ lishID: ID, verify: true })).toEqual({ success: true });
});

it('verifies from the beginning when that is asked for during a verification', async () => {
	expect(await transfer.enableDownload({ lishID: ID, verify: true })).toEqual({ success: true });
	expect(data.isVerifyPending(ID as never)).toBe(true);
	const started = events.filter(event => event === 'started').length;
	expect(await transfer.enableDownload({ lishID: ID, verify: true })).toEqual({ success: true });
	expect(events.filter(event => event === 'started').length).toBe(started + 1);
	await until(() => transfer.getActiveTransfers().some(({ type }) => type === 'downloading'));
});

for (const verify of [undefined, true]) {
	it(`says that the download waits for the network it was started in${verify ? ', also when it verifies the data' : ''}`, async () => {
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		leaveNetwork();
		expect(await transfer.enableDownload({ lishID: ID, ...(verify ? { verify } : {}) })).toEqual({ success: verify === true, waitsForNetwork: true });
		await until(() => !data.isVerifyPending(ID as never));
		expect(transfer.getActiveTransfers().some(({ type }) => type === 'downloading')).toBe(false);
	});
}

it('stays off when the pause comes last, also after a verification that waited for its turn', async () => {
	const first = transfer.enableDownload({ lishID: ID });
	for (let turn = 0; turn < 20; turn++) await Promise.resolve();
	const second = transfer.enableDownload({ lishID: ID, verify: true });
	transfer.disableDownload({ lishID: ID });
	expect(await Promise.all([first, second])).toEqual([
		{ success: false, paused: true },
		{ success: false, paused: true },
	]);
	expect(getDownloadEnabledLishs().has(ID)).toBe(false);
	expect(data.isVerifyPending(ID as never)).toBe(false);
});

it('moves whole data to their place when the last network was left', async () => {
	const id = 'half-in-temp';
	const [temp, final] = [join(dir, 'temp'), join(dir, 'final')];
	await mkdir(temp);
	const { checksums } = data.get(ID as never)!.files![0]!;
	const part = (index: number): Buffer => content.subarray(index * CHUNK, (index + 1) * CHUNK);
	const files = [0, 1].map(index => ({ path: `${index}.bin`, size: CHUNK, checksums: [checksums[index]!] }));
	await writeFile(join(temp, '0.bin'), part(0));
	data.add({ id, created: '2026-01-01T00:00:00Z', chunkSize: CHUNK, checksumAlgo: 'sha256', directory: temp, finalDirectory: final, files });
	data.markChunkDownloaded(id as never, checksums[0] as never);
	expect(await transfer.enableDownload({ lishID: id })).toEqual({ success: true });
	await until(() => transfer.getActiveTransfers().some(({ type, lishID }) => type === 'downloading' && lishID === id));
	leaveNetwork();
	await writeFile(join(temp, '1.bin'), part(1));
	expect(await transfer.enableDownload({ lishID: id, verify: true })).toMatchObject({ success: true });
	await until(() => data.get(id as never)!.finalDirectory === undefined);
	expect(await readFile(join(final, '1.bin'))).toEqual(Buffer.from(part(1)));
});

describe('a download that belongs to one of two joined networks', () => {
	const running = (): boolean => transfer.getActiveTransfers().some(({ lishID, type }) => lishID === ID && (type === 'downloading' || type === 'allocating'));
	let own: string;
	let current: Downloader;
	let watching: { mockRestore: () => void };

	afterEach(() => watching.mockRestore());

	beforeEach(async () => {
		const { download } = Downloader.prototype;
		watching = spyOn(Downloader.prototype, 'download').mockImplementation(function (this: Downloader) {
			current = this;
			return download.call(this);
		});
		own = join(dir, 'disk', 'own');
		const stored = data.get(ID as never)!;
		await mkdir(own, { recursive: true });
		await writeFile(join(own, 'film.bin'), await readFile(film));
		await removeDownloadState(ID);
		data.addDataset({ ...stored, directory: own }, { kind: 'explicit', path: own });
		for (const checksum of stored.files![0]!.checksums.slice(0, 2)) data.markChunkDownloaded(ID as never, checksum as never);
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		await until(running);
		// Windows renames no folder that a look at the files has open.
		await until(() => (current as any).state === 'downloading');
	});

	/** Have the recovery try soon. */
	function hurry(): () => void {
		const wait = globalThis.setTimeout;
		const sooner = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0, ...args: never[]) => wait(run, ms > 5000 ? 200 : ms, ...args)) as never);
		return () => sooner.mockRestore();
	}

	for (const state of ['paused', 'failed', 'running'] as const)
		it(`goes on in another network when its own was deleted while it was ${state}`, async () => {
			if (state === 'paused') transfer.disableDownload({ lishID: ID });
			if (state === 'failed') await fail('DISK_FULL');
			leaveNetwork();
			await Bun.sleep(50);
			deleted = true;
			otherJoined = true;
			if (state === 'running') transfer.disableDownload({ lishID: ID });
			expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
			await until(running);
			expect(current.getOriginalNetworkIDs()).toEqual(['network-b']);
		});

	it('goes on by itself at the join of any network when its own was deleted', async () => {
		leaveNetwork();
		await Bun.sleep(50);
		deleted = true;
		expect(running()).toBe(false);
		joinOther();
		await until(running);
		expect(current.getOriginalNetworkIDs()).toEqual(['network-b']);
	});

	it('waits for its network after an error and a factory reset that kept the networks', async () => {
		await fail('DISK_FULL');
		const snapshot = await transfer.clearAll();
		await transfer.restoreAll(new Set(), snapshot, () => true);
		transfer.resumeAll();
		joined = false;
		otherJoined = true;
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: false, waitsForNetwork: true });
	});

	it('stays in its network when it is resumed during a deletion that fails', async () => {
		otherJoined = true;
		const gate = Promise.withResolvers<void>();
		const failing = spyOn(data, 'holdChunkFiles').mockImplementationOnce(async () => {
			await gate.promise;
			throw new Error('permission denied');
		});
		try {
			const deleting = handlers.delete({ lishID: ID, deleteLISH: true, deleteData: true }).catch(error => error.message);
			await until(() => failing.mock.calls.length > 0);
			expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: false });
			gate.resolve();
			expect(await deleting).toBe('permission denied');
		} finally {
			gate.resolve();
			failing.mockRestore();
		}
		await until(running);
		expect(current.getOriginalNetworkIDs()).toEqual(['network-a']);
	});

	it('goes on after a verification that overtook a resume waiting for an earlier one', async () => {
		transfer.disableDownload({ lishID: ID });
		const gate = Promise.withResolvers<void>();
		let looked = false;
		holdLookup = path => {
			if (!path.endsWith('film.bin')) return Promise.resolve();
			looked = true;
			return gate.promise;
		};
		try {
			const first = transfer.enableDownload({ lishID: ID });
			await until(() => looked);
			transfer.disableDownload({ lishID: ID });
			const second = transfer.enableDownload({ lishID: ID });
			await verify(ID);
			expect(getBusyReason(ID)).toBe('verifying');
			gate.resolve();
			expect(await first).toMatchObject({ success: false });
			expect(await second).toEqual({ success: true });
		} finally {
			gate.resolve();
			holdLookup = undefined;
		}
		await until(running);
	});

	it('says that it runs to the last of several resumes with pauses between them', async () => {
		transfer.disableDownload({ lishID: ID });
		holdLookup = path => (path.endsWith('film.bin') ? Bun.sleep(300) : Promise.resolve());
		try {
			const answers: Promise<unknown>[] = [];
			for (let i = 0; i < 3; i++) {
				if (i > 0) transfer.disableDownload({ lishID: ID });
				answers.push(transfer.enableDownload({ lishID: ID }));
				await Bun.sleep(50);
			}
			expect((await Promise.all(answers))[2]).toEqual({ success: true });
			expect(running()).toBe(true);
		} finally {
			holdLookup = undefined;
		}
	});

	it('waits for its network when it was paused before that was left', async () => {
		transfer.disableDownload({ lishID: ID });
		otherJoined = true;
		leaveNetwork();
		await Bun.sleep(50);
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: false, waitsForNetwork: true });
		expect(running()).toBe(false);
		joinNetwork();
		await until(running);
	});

	it('stays in its network when its data are moved', async () => {
		otherJoined = true;
		let waiting: string[] | undefined;
		const hold = data.holdChunkFiles.bind(data);
		const holding = spyOn(data, 'holdChunkFiles').mockImplementationOnce(lishID => {
			waiting = getNetworkSuspendedLishs();
			return hold(lishID);
		});
		await handlers.move({ lishID: ID, newDirectory: join(dir, 'to'), moveData: true, createSubdirectory: false });
		holding.mockRestore();
		expect(waiting).toEqual([]);
		await until(() => !isBusy(ID) && running());
		leaveNetwork();
		expect(running()).toBe(false);
	});

	it('stays in its network when its folder was away at a restart of the network', async () => {
		otherJoined = true;
		const snapshot = await transfer.clearAll({ preserveRecovery: true });
		await rename(own, join(dir, 'away'));
		const slow = hurry();
		try {
			await transfer.restoreAll(new Set([ID]), snapshot);
			expect(running()).toBe(false);
			await rename(join(dir, 'away'), own);
			transfer.resumeAll();
			await until(running);
		} finally {
			slow();
		}
		leaveNetwork();
		expect(running()).toBe(false);
	});

	const errorCode = (): string | undefined => data.listSummaries().find(({ id }) => id === ID)!.errorCode;

	/** End the running download with an error. */
	async function fail(code: string, before = async (): Promise<void> => {}): Promise<void> {
		const downloader = current as unknown as { setError(code: string, detail: string): void; downloadReject?: unknown };
		// Before that its start would go over the error.
		await until(() => !!downloader.downloadReject);
		await before();
		downloader.setError(code, own);
		await until(() => errorCode() === code && !running() && !getDownloadEnabledLishs().has(ID));
	}

	for (const recovers of [false, true])
		it(`${recovers ? 'is recovered from an error' : 'is resumed by the user after an error'} in its own network`, async () => {
			otherJoined = true;
			const slow = hurry();
			try {
				await fail(recovers ? 'IO_NOT_FOUND' : 'DOWNLOAD_ERROR');
				if (!recovers) expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
				await until(running);
			} finally {
				slow();
			}
			leaveNetwork();
			expect(running()).toBe(false);
		});

	it('is recovered from an error in its own network also after a restart of the network', async () => {
		otherJoined = true;
		const slow = hurry();
		try {
			await fail('IO_NOT_FOUND', () => rename(own, join(dir, 'away')));
			const snapshot = await transfer.clearAll({ preserveRecovery: true });
			await transfer.restoreAll(data.getDownloadEnabledLishs(), snapshot);
			expect(running()).toBe(false);
			await rename(join(dir, 'away'), own);
			transfer.resumeAll();
			await until(running);
		} finally {
			slow();
		}
		leaveNetwork();
		expect(running()).toBe(false);
	});

	it('stays off after an error when its network is joined again', async () => {
		await fail('DISK_FULL');
		leaveNetwork();
		expect(getNetworkSuspendedLishs()).toEqual([]);
		joinNetwork();
		await Bun.sleep(100);
		expect(running()).toBe(false);
		expect(errorCode()).toBe('DISK_FULL');
		expect(data.getDownloadEnabledLishs().has(ID as never)).toBe(false);
	});

	for (const why of ['a resume after a pause', 'the join of its network'])
		it(`stays off when ${why} ends with an error and its network is joined again`, async () => {
			await settings.set('network.autoErrorRecovery', false);
			if (why === 'a resume after a pause') transfer.disableDownload({ lishID: ID });
			else leaveNetwork();
			await Bun.sleep(50);
			// With its disk, so that no new folder can be made.
			await rename(join(dir, 'disk'), join(dir, 'away'));
			if (why === 'a resume after a pause') await transfer.enableDownload({ lishID: ID });
			else joinNetwork();
			await until(() => errorCode() === 'IO_NOT_FOUND');
			await rename(join(dir, 'away'), join(dir, 'disk'));
			leaveNetwork();
			expect(getNetworkSuspendedLishs()).toEqual([]);
			joinNetwork();
			await Bun.sleep(100);
			expect(running()).toBe(false);
			expect(errorCode()).toBe('IO_NOT_FOUND');
		});

	it('says that it waits for its network when a recovery ends so', async () => {
		const restore = hurry();
		try {
			await rename(join(dir, 'disk'), join(dir, 'away'));
			(current as any).setError('IO_NOT_FOUND', own);
			await until(() => errorCode() === 'IO_NOT_FOUND');
			otherJoined = true;
			leaveNetwork();
			waiting = [];
			await rename(join(dir, 'away'), join(dir, 'disk'));
			await until(() => getNetworkSuspendedLishs().includes(ID));
			await until(() => waiting.length > 0);
			expect(waiting).toEqual([true]);
			expect(cleared).toEqual([ID]);
			expect(errorCode()).toBeUndefined();
		} finally {
			restore();
		}
	});

	for (const paused of [false, true])
		it(`keeps its network ${paused ? 'and its pause ' : ''}when a verification finds an unsafe path`, async () => {
			if (paused) transfer.disableDownload({ lishID: ID });
			otherJoined = true;
			const checking = spyOn(SafeDataset.prototype, 'openFile').mockRejectedValue(new CodedError(ErrorCodes.LISH_UNSAFE_PATH, 'film.bin'));
			try {
				await verify(ID);
				await until(() => errorCode() === 'LISH_UNSAFE_PATH' && !isBusy(ID));
			} finally {
				checking.mockRestore();
			}
			leaveNetwork();
			expect(await transfer.enableDownload({ lishID: ID, unlessPaused: true })).toEqual(paused ? { success: false, paused: true } : { success: false, waitsForNetwork: true });
			expect(running()).toBe(false);
		});

	it('says nothing of a cleared error when its network is left while a verification that failed is owed', async () => {
		const reading = spyOn(SafeDataset.prototype, 'openFile').mockRejectedValue(new Error('permission denied'));
		try {
			await verify(ID);
			await until(() => errorCode() === 'LISH_VERIFY_FAILED' && !isBusy(ID));
		} finally {
			reading.mockRestore();
		}
		waiting = [];
		leaveNetwork();
		expect(waiting).toContain(true);
		expect(cleared).toEqual([]);
		expect(errorCode()).toBe('LISH_VERIFY_FAILED');
	});

	for (const left of [false, true])
		it(`stays paused when a resume was refused during a move${left ? ' while its network was left' : ''}`, async () => {
			transfer.disableDownload({ lishID: ID });
			if (left) leaveNetwork();
			let answer: unknown;
			const holding = spyOn(data, 'holdChunkFiles').mockImplementationOnce(async () => {
				answer = await transfer.enableDownload({ lishID: ID });
				throw new Error('permission denied');
			});
			try {
				expect(await failureOf(handlers.move({ lishID: ID, newDirectory: join(dir, 'to'), moveData: true, createSubdirectory: false }))).toBe('permission denied');
			} finally {
				holding.mockRestore();
			}
			expect(answer).toEqual({ success: false });
			expect(await transfer.enableDownload({ lishID: ID, unlessPaused: true })).toEqual({ success: false, paused: true });
			if (!left) leaveNetwork();
			expect(getNetworkSuspendedLishs()).toEqual([]);
			joinNetwork();
			await Bun.sleep(100);
			expect(running()).toBe(false);
			expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		});

	it('stays paused when whole data were resumed during a move', async () => {
		await writeFile(join(own, 'film.bin'), content);
		await removeDownloadState(ID);
		await verify(ID);
		await until(() => !isBusy(ID) && missing() === 0);
		transfer.disableDownload({ lishID: ID });
		const resume = (options = {}): Promise<unknown> => transfer.enableDownload({ lishID: ID, ...options });
		expect(await resume({ unlessPaused: true })).toEqual({ success: false, paused: true });
		let answers: unknown[] = [];
		const holding = spyOn(data, 'holdChunkFiles').mockImplementationOnce(async () => {
			answers = await Promise.all([resume(), resume()]);
			throw new Error('permission denied');
		});
		try {
			expect(await failureOf(handlers.move({ lishID: ID, newDirectory: join(dir, 'to'), moveData: true, createSubdirectory: false }))).toBe('permission denied');
		} finally {
			holding.mockRestore();
		}
		expect(answers).toHaveLength(2);
		for (const answer of answers) expect(answer).toMatchObject({ success: false });
		expect(await resume({ unlessPaused: true })).toEqual({ success: false, paused: true });
		expect(await resume()).toEqual({ success: true });
	});

	for (const how of ['with a verification', 'after an error'])
		it(`does not say that it waits for its network when a resume ${how} was refused during a move`, async () => {
			if (how === 'after an error') {
				await settings.set('network.autoErrorRecovery', false);
				(current as any).setError('DOWNLOAD_ERROR');
				await until(() => errorCode() === 'DOWNLOAD_ERROR' && !running());
			} else transfer.disableDownload({ lishID: ID });
			leaveNetwork();
			let answer: unknown;
			const holding = spyOn(data, 'holdChunkFiles').mockImplementationOnce(async () => {
				answer = await transfer.enableDownload({ lishID: ID, ...(how === 'with a verification' ? { verify: true } : {}) });
				throw new Error('permission denied');
			});
			try {
				expect(await failureOf(handlers.move({ lishID: ID, newDirectory: join(dir, 'to'), moveData: true, createSubdirectory: false }))).toBe('permission denied');
			} finally {
				holding.mockRestore();
			}
			expect(answer).toEqual({ success: false });
			joinNetwork();
			await Bun.sleep(100);
			expect(running()).toBe(false);
		});

	it('keeps its progress when its folder goes away while its files are looked at', async () => {
		leaveNetwork();
		await until(() => !running());
		holdLookup = async path => {
			if (!path.startsWith(own)) return;
			holdLookup = undefined;
			await rename(join(dir, 'disk'), join(dir, 'away'));
		};
		joinNetwork();
		await until(() => errorCode() === 'IO_NOT_FOUND');
		expect(holdLookup).toBeUndefined();
		expect(missing()).toBe(2);
	});

	it('is started in any network once it was whole', async () => {
		otherJoined = true;
		await writeFile(join(own, 'film.bin'), content);
		enabled = [];
		await handlers.move({ lishID: ID, newDirectory: join(dir, 'to'), moveData: true, createSubdirectory: false });
		await until(() => !isBusy(ID) && missing() === 0 && enabled.length > 0);
		leaveNetwork();
		await rm(join(dir, 'to', 'film.bin'));
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: true });
		await until(running);
	});

	it('waits for its network when the user resumes it after an error', async () => {
		otherJoined = true;
		await fail('DISK_FULL');
		leaveNetwork();
		expect(await transfer.enableDownload({ lishID: ID })).toEqual({ success: false, waitsForNetwork: true });
		expect(getNetworkSuspendedLishs()).toEqual([ID]);
		joinNetwork();
		await until(running);
	});

	/** Have a peer ask for a chunk of the folder that is away until the sharing goes off. */
	async function loseSharing(): Promise<void> {
		const frame = lpEncode.single(encode({ type: 'getChunk', lishID: ID, chunkID: data.get(ID as never)!.files![0]!.checksums[0] } as never)).subarray();
		await handleLISHProtocol(
			{
				status: 'open',
				send: () => true,
				close: async () => {},
				abort() {},
				async *[Symbol.asyncIterator]() {
					for (let asked = 0; asked < 3; asked++) yield frame;
				},
			} as never,
			data,
			'peer-a'
		);
		expect(getEnabledUploads().has(ID)).toBe(false);
	}

	it('has its sharing back with its folder while it waits for its own network', async () => {
		otherJoined = true;
		enableUpload(ID);
		const slow = hurry();
		try {
			await fail('IO_NOT_FOUND', () => rename(own, join(dir, 'away')));
			await loseSharing();
			leaveNetwork();
			await rename(join(dir, 'away'), own);
			await until(() => getEnabledUploads().has(ID));
		} finally {
			slow();
		}
		expect(running()).toBe(false);
		expect(getNetworkSuspendedLishs()).toEqual([ID]);
		joinNetwork();
		await until(running);
	});

	it('is recovered in its own network after a restart of the network when its resume after a pause failed', async () => {
		otherJoined = true;
		transfer.disableDownload({ lishID: ID });
		leaveNetwork();
		joinNetwork();
		const slow = hurry();
		try {
			// With its disk, so that no new folder can be made.
			await rename(join(dir, 'disk'), join(dir, 'away'));
			await transfer.enableDownload({ lishID: ID });
			await until(() => errorCode() === 'IO_NOT_FOUND');
			const snapshot = await transfer.clearAll({ preserveRecovery: true });
			await transfer.restoreAll(data.getDownloadEnabledLishs(), snapshot);
			await rename(join(dir, 'away'), join(dir, 'disk'));
			transfer.resumeAll();
			await until(running);
		} finally {
			slow();
		}
		leaveNetwork();
		expect(running()).toBe(false);
	});

	it('stays on over a restart of the network without its own when its data were found whole', async () => {
		otherJoined = true;
		await writeFile(join(own, 'film.bin'), content);
		await handlers.move({ lishID: ID, newDirectory: join(dir, 'to'), moveData: true, createSubdirectory: false });
		await until(() => !isBusy(ID) && missing() === 0);
		leaveNetwork();
		const snapshot = await transfer.clearAll({ preserveRecovery: true });
		await transfer.restoreAll(data.getDownloadEnabledLishs(), snapshot);
		transfer.resumeAll();
		expect(getDownloadEnabledLishs().has(ID)).toBe(true);
		expect(getNetworkSuspendedLishs()).toEqual([]);
	});

	for (const stopped of [false, true])
		it(`${stopped ? 'leaves its sharing off that the user turned off during a deletion that failed' : 'has its sharing back that waited for its folder when a deletion failed'}`, async () => {
			enableUpload(ID);
			await rename(own, join(dir, 'away'));
			const slow = hurry();
			const failing = spyOn(data, 'holdChunkFiles').mockImplementationOnce(async () => {
				if (stopped) transfer.disableUpload({ lishID: ID });
				throw new Error('permission denied');
			});
			try {
				await loseSharing();
				expect(await failureOf(handlers.delete({ lishID: ID, deleteLISH: true, deleteData: true }))).toBe('permission denied');
				await rename(join(dir, 'away'), own);
				if (stopped) await Bun.sleep(1500);
				else await until(() => getEnabledUploads().has(ID));
				expect(getEnabledUploads().has(ID)).toBe(!stopped);
			} finally {
				slow();
				failing.mockRestore();
			}
		});
});
