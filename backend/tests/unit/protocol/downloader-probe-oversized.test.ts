/**
 * Peer discovery keeps probing while a download runs, and there `requestManifest` is only a
 * "do you have this LISH?" test — the answer is thrown away because the manifest is already
 * imported. A peer answering that probe with an over-limit manifest must therefore not be
 * able to fail a healthy transfer; the verdict belongs to the manifest-fetch path only.
 *
 * Uses the real LISHClient over a canned stream (same trick as lish-protocol.test.ts) rather
 * than mocking the module — a module mock leaks into every other test file in the run.
 */
import { afterAll, test, expect, afterEach } from 'bun:test';
import { encode as lpEncode } from 'it-length-prefixed';
import { Downloader } from '../../../src/protocol/downloader.ts';
import { encode as codecEncode } from '../../../src/protocol/codec.ts';
import { DEFAULT_MAX_CHUNK_SIZE, DEFAULT_MAX_MESSAGE_SIZE, useNetworkSettings, type SettingsData } from '../../../src/settings.ts';
import { CodedError, ErrorCodes, type IStoredLISH } from '@shared';
import { roundsEnded, settled, shortHaveGrace } from './downloader-test-helpers.ts';

const CHUNK_LIMIT = 1024 * 1024;
/** The chunk limit is read live from settings, so a test sets it by moving this. */
let chunkLimit = DEFAULT_MAX_CHUNK_SIZE;
useNetworkSettings(
	() =>
		({
			maxDownloadSpeed: 0,
			maxUploadSpeed: 0,
			maxDownloadPeersPerLISH: 30,
			maxUploadPeersPerLISH: 30,
			maxMessageSize: DEFAULT_MAX_MESSAGE_SIZE,
			maxChunkSize: chunkLimit,
		}) as SettingsData['network']
);
// This reader stays set for the whole process; take it away so that later test files start from the defaults.
afterAll(() => useNetworkSettings(null));
const priv = (o: unknown): Record<string, any> => o as unknown as Record<string, any>;
shortHaveGrace();

/** Manifest declaring a chunk size well past the limit set below. */
function oversizedManifest(): IStoredLISH {
	const chunkSize = 8 * CHUNK_LIMIT;
	return {
		id: 'test-probe-lish',
		created: new Date().toISOString(),
		chunkSize,
		checksumAlgo: 'sha256',
		files: [{ path: 'a.bin', size: chunkSize, checksums: ['h1'] }],
	} as IStoredLISH;
}

/** A manifest within the limit, as an honest peer serves it. */
function validManifest(): IStoredLISH {
	return { id: 'test-probe-lish', created: new Date().toISOString(), chunkSize: 1024, checksumAlgo: 'sha256', files: [{ path: 'a.bin', size: 1024, checksums: ['h1'] }] } as IStoredLISH;
}

/** Stream stub that answers any request with one length-prefixed manifest frame. */
function cannedStream(manifest: IStoredLISH): any {
	const frame = lpEncode.single(codecEncode({ manifest })).subarray();
	async function* source() {
		yield frame;
	}
	return { status: 'open', send() {}, close: async () => {}, abort() {}, [Symbol.asyncIterator]: source };
}

/** Network stub listing topic peers whose dial hands back a stream answering with that peer's manifest. */
class ProbeNetwork {
	private readonly manifests: Map<string, () => IStoredLISH>;
	constructor(manifests: Map<string, () => IStoredLISH>) {
		this.manifests = manifests;
	}
	subscribe(): void {}
	unsubscribeHandler(): void {}
	async broadcast(): Promise<void> {}
	getTopicPeers(): string[] {
		return [...this.manifests.keys()];
	}
	async dialProtocolByPeerId(peerID: string): Promise<{ stream: unknown; connectionType: string }> {
		return { stream: cannedStream(this.manifests.get(peerID)!()), connectionType: 'direct' };
	}
	isRunning(): boolean {
		return true;
	}
	isDialSuppressed(): boolean {
		return false;
	}
}

function makeDownloader(manifests = new Map([['peer-probe-0001', oversizedManifest]]), added: IStoredLISH[] = []): any {
	const ds = {
		getMissingChunks: () => [],
		getAllChunkCount: () => 2,
		add: (lish: IStoredLISH) => added.push(lish),
		isChunkDownloaded: () => false,
	};
	const dl = new Downloader('/tmp/dl-probe', new ProbeNetwork(manifests) as never, ds as never, 'net-001');
	priv(dl)['lishID'] = 'test-probe-lish';
	return dl;
}

afterEach(() => {
	chunkLimit = DEFAULT_MAX_CHUNK_SIZE;
});

test('a probe answered with an over-limit manifest does not fail a running download', async () => {
	chunkLimit = CHUNK_LIMIT;
	const dl = makeDownloader();
	// Manifest already fetched and validated — the probe only looks for more peers here.
	priv(dl)['state'] = 'downloading';
	priv(dl)['needsManifest'] = false;
	priv(dl)['lish'] = { id: 'test-probe-lish', chunkSize: 1024, files: [] };

	await priv(dl)['probeTopicPeers']();

	expect(priv(dl)['state']).toBe('downloading');
	expect(priv(dl)['errorCode']).toBeUndefined();
});

test('an over-limit answer from one topic peer does not stop the next peer serving the manifest', async () => {
	chunkLimit = CHUNK_LIMIT;
	const added: IStoredLISH[] = [];
	const dl = makeDownloader(
		new Map([
			['peer-probe-0001', oversizedManifest],
			['peer-probe-0002', validManifest],
		]),
		added
	);
	priv(dl)['state'] = 'awaiting-manifest';
	priv(dl)['needsManifest'] = true;
	priv(dl)['lish'] = null;

	await priv(dl)['probeTopicPeers']();

	expect(priv(dl)['errorCode']).toBeUndefined();
	expect(added.map(lish => lish.chunkSize)).toEqual([1024]);
});

test('the same answer is terminal while the manifest is still missing and no other peer is left', async () => {
	chunkLimit = CHUNK_LIMIT;
	const dl = makeDownloader();
	priv(dl)['state'] = 'awaiting-manifest';
	priv(dl)['needsManifest'] = true;
	priv(dl)['lish'] = null;

	await priv(dl)['probeTopicPeers']();
	// Not yet: the refusal came from the probe itself, so one more round asks around first.
	expect(dl.getError()).toBeNull();
	await settled(dl);

	expect(priv(dl)['state']).toBe('error');
	expect(priv(dl)['errorCode']).toBe(ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE);
});

test('a refusal is reported when the last peer was dropped while it waited to be dialed again', async () => {
	chunkLimit = CHUNK_LIMIT;
	const dl = makeDownloader(new Map([['peer-probe-0002', () => ({ ...validManifest(), chunkSize: 0 })]]));
	priv(dl)['state'] = 'awaiting-manifest';
	priv(dl)['needsManifest'] = true;
	priv(dl)['lish'] = null;
	priv(dl)['peerManager'].peers.set('peer-connected-01', {
		async requestManifest(): Promise<IStoredLISH> {
			throw new CodedError(ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE, '8.00 MB > 1.00 MB');
		},
		async close(): Promise<void> {},
	});
	priv(dl)['onPeerConnectionLost']('peer-probe-0002');
	try {
		await dl.doWork();
		await priv(dl)['probeTopicPeers']();
		await roundsEnded(dl);
		expect(priv(dl)['peerManager'].isDropped('peer-probe-0002')).toBe(true);
		expect(dl.getError()).toBeNull();
		await Bun.sleep(1200);
		await settled(dl);
		expect(priv(dl)['errorCode']).toBe(ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE);
	} finally {
		await dl.destroy();
	}
});

test('a peer that comes back and refuses again does not put the report off a second time', async () => {
	chunkLimit = CHUNK_LIMIT;
	const dl = makeDownloader();
	priv(dl)['state'] = 'awaiting-manifest';
	priv(dl)['needsManifest'] = true;
	priv(dl)['lish'] = null;
	// The only peer answers every call for peers, as its HAVE would: it is asked again in each round.
	priv(dl)['network'].broadcast = async () => {
		priv(dl)['peerManager'].clearDropped('peer-probe-0001');
	};
	priv(dl)['peerManager'].peers.set('peer-probe-0001', {
		async requestManifest(): Promise<IStoredLISH> {
			throw new CodedError(ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE, '8.00 MB > 1.00 MB');
		},
		async close(): Promise<void> {},
	});
	try {
		await dl.doWork();
		await settled(dl);
		// One round asked around; the same peer refusing in it again is nothing new.
		expect(priv(dl)['errorCode']).toBe(ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE);
		expect(priv(dl)['discoveryRoundsBegun']).toBe(1);
	} finally {
		await dl.destroy();
	}
});

test('a peer answering first with an over-limit size does not end the download when asking around finds an honest one', async () => {
	chunkLimit = CHUNK_LIMIT;
	const added: IStoredLISH[] = [];
	// The honest peer is on the topic but was not connected when the other one answered.
	const dl = makeDownloader(new Map([['peer-probe-0002', validManifest]]), added);
	priv(dl)['state'] = 'awaiting-manifest';
	priv(dl)['needsManifest'] = true;
	priv(dl)['lish'] = null;
	priv(dl)['peerManager'].peers.set('peer-connected-01', {
		async requestManifest(): Promise<IStoredLISH> {
			throw new CodedError(ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE, '8.00 MB > 1.00 MB');
		},
		async close(): Promise<void> {},
	});
	try {
		await dl.doWork();
		await settled(dl);
		expect(priv(dl)['errorCode']).not.toBe(ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE);
		expect(added.map(lish => lish.chunkSize)).toEqual([1024]);
	} finally {
		await dl.destroy();
	}
});

test('a peer answering first with an over-limit size does not end the download when the honest seeder only answers with a HAVE', async () => {
	chunkLimit = CHUNK_LIMIT;
	const added: IStoredLISH[] = [];
	// No gossip neighbour holds the LISH, so probing finds nobody: the honest seeder has to dial in.
	const dl = makeDownloader(new Map(), added);
	priv(dl)['network'].dialProtocol = async () => ({ stream: cannedStream(validManifest()), connectionType: 'direct' });
	priv(dl)['state'] = 'awaiting-manifest';
	priv(dl)['needsManifest'] = true;
	priv(dl)['lish'] = null;
	priv(dl)['peerManager'].peers.set('peer-connected-01', {
		async requestManifest(): Promise<IStoredLISH> {
			throw new CodedError(ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE, '8.00 MB > 1.00 MB');
		},
		async close(): Promise<void> {},
	});
	try {
		await dl.doWork();
		await roundsEnded(dl);
		// The round has asked around and found nobody, yet the answer to its WANT is still on the way.
		expect(dl.getError()).toBeNull();
		await priv(dl)['onHaveAnnouncement']({ lishID: 'test-probe-lish', peerID: 'peer-have-0001', multiaddrs: ['/ip4/192.0.2.1/tcp/4001'], chunks: 'all' });
		await settled(dl);
		expect(priv(dl)['errorCode']).not.toBe(ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE);
		expect(added.map(lish => lish.chunkSize)).toEqual([1024]);
	} finally {
		await dl.destroy();
	}
});

test('an over-limit answer from the last connected peer does not fail the download while a probe is about to store a valid manifest', async () => {
	chunkLimit = CHUNK_LIMIT;
	const added: IStoredLISH[] = [];
	const dl = makeDownloader(new Map([['peer-probe-0002', validManifest]]), added);
	priv(dl)['state'] = 'awaiting-manifest';
	priv(dl)['needsManifest'] = true;
	priv(dl)['lish'] = null;
	const mutex = priv(dl)['workMutex'];
	const original = mutex.runExclusive.bind(mutex);
	let probe!: Promise<unknown>;
	// Answers only once a probe holding a valid manifest waits for the lock this loop holds.
	const connected = {
		async requestManifest(): Promise<IStoredLISH> {
			const probeWaiting = new Promise<void>(resolve => (mutex.runExclusive = (fn: () => Promise<unknown>) => (resolve(), original(fn))));
			probe = priv(dl)['probeTopicPeers']();
			await probeWaiting;
			throw new CodedError(ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE, '8.00 MB > 1.00 MB');
		},
		async close(): Promise<void> {},
	};
	priv(dl)['peerManager'].peers.set('peer-connected-01', connected);

	await dl.doWork();
	expect(priv(dl)['errorCode']).toBeUndefined();
	await probe;
	expect(priv(dl)['errorCode']).not.toBe(ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE);
	expect(added.map(lish => lish.chunkSize)).toEqual([1024]);
});

test('a discovery cycle can still find a peer while its WANT broadcast is pending', async () => {
	chunkLimit = CHUNK_LIMIT;
	const added: IStoredLISH[] = [];
	const dl = makeDownloader(new Map([['peer-probe-0002', validManifest]]), added);
	priv(dl)['state'] = 'awaiting-manifest';
	priv(dl)['needsManifest'] = true;
	priv(dl)['lish'] = null;
	priv(dl)['peerManager'].peers.set('peer-connected-01', {
		async requestManifest(): Promise<IStoredLISH> {
			throw new CodedError(ErrorCodes.LISH_CHUNK_SIZE_TOO_LARGE);
		},
		async close(): Promise<void> {},
	});
	const broadcast = Promise.withResolvers<void>();
	priv(dl)['network'].broadcast = () => broadcast.promise;
	const cycle = priv(dl)['runPeerDiscoveryCycle']();
	try {
		await dl.doWork();
		expect(dl.getError()).toBeNull();
		broadcast.resolve();
		await cycle;
		expect(added.map(lish => lish.chunkSize)).toEqual([1024]);
	} finally {
		broadcast.resolve();
		await dl.destroy();
	}
});
