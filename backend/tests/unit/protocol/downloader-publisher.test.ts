/**
 * A download keeps the publisher its item is stored with: every manifest fetch expects it, a
 * forged or stripped manifest from one peer only moves on to the next one, a local `.lish` file
 * never overrides it, and a downloader waiting to store a manifest never blocks its own destroy.
 */
import { describe, expect, it, afterEach } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairFromSeed } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { encode as lpEncode } from 'it-length-prefixed';
import { CodedError, ErrorCodes, unverifiedLISHFromError, type ILISH, type IStoredLISH } from '@shared';
import { Downloader } from '../../../src/protocol/downloader.ts';
import { encode as codecEncode } from '../../../src/protocol/codec.ts';
import { lishOwnershipUsers, withLISHOwnership } from '../../../src/lish/lish-ownership.ts';
import { LISHClient } from '../../../src/protocol/lish-protocol.ts';
import { ManifestAdmission } from '../../../src/lish/manifest-admission.ts';
import { DEFAULT_MAX_CHUNK_SIZE, DEFAULT_MAX_MESSAGE_SIZE, useNetworkSettings, type SettingsData } from '../../../src/settings.ts';
import { MockDataServer, MockLISHClient, priv, settled, shortHaveGrace } from './downloader-test-helpers.ts';
import { MockNetwork } from '../helpers/mock-network.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { createTestDB } from '../helpers/fixtures.ts';
import { addLISH } from '../../../src/db/lishs.ts';
import { VERIFIED, fixedIDOf, signFixed as sign, signKeepingID } from '../helpers/signing.ts';

useNetworkSettings(() => ({ maxDownloadSpeed: 0, maxUploadSpeed: 0, maxDownloadPeersPerLISH: 30, maxUploadPeersPerLISH: 30, maxMessageSize: DEFAULT_MAX_MESSAGE_SIZE, maxChunkSize: DEFAULT_MAX_CHUNK_SIZE }) as SettingsData['network']);
shortHaveGrace();

const keyA = await generateKeyPairFromSeed(
	'Ed25519',
	Uint8Array.from({ length: 32 }, (_, i) => i + 1)
);
const keyQ = await generateKeyPairFromSeed(
	'Ed25519',
	Uint8Array.from({ length: 32 }, (_, i) => 100 + i)
);
const A = peerIdFromPrivateKey(keyA).toString();
const ID = fixedIDOf(keyA);

function manifest(overrides: Record<string, unknown> = {}): ILISH {
	return { id: ID, name: 'Item', created: '2026-10-08T10:00:00.000Z', chunkSize: 4, checksumAlgo: 'sha256', files: [{ path: 'a.bin', size: 4, checksums: ['c'.repeat(64)] }], ...overrides } as ILISH;
}

/** Records the expectation every manifest request carried. */
class RecordingClient extends MockLISHClient {
	expectations: unknown[] = [];
	override async requestManifest(lishID: string, _onProgress?: unknown, expectedPublisher?: unknown): Promise<IStoredLISH | null> {
		this.expectations.push(expectedPublisher);
		return super.requestManifest(lishID as never);
	}
}

/** A downloader for a stored item whose manifest has not arrived yet (the add-from-search state). */
function awaitingManifest(ds: MockDataServer, stored: IStoredLISH | null, network: unknown = new MockNetwork()): Downloader {
	const dl = new Downloader('/tmp/dl-publisher', network as never, ds as never, 'net-001');
	const p = priv(dl);
	p['state'] = 'awaiting-manifest';
	p['needsManifest'] = true;
	p['lish'] = stored;
	p['lishID'] = ID;
	return dl;
}

function peers(dl: Downloader): Map<string, MockLISHClient> {
	return (priv(dl)['peerManager'] as { peers: Map<string, MockLISHClient> }).peers;
}

describe('the connected-peer loop', () => {
	it('expects the stored publisher, null for a stored unsigned item, nothing for an unknown one', async () => {
		for (const [stored, expected] of [
			[{ ...manifest({ files: [] }), publisher: A } as IStoredLISH, A],
			[manifest({ files: [] }) as IStoredLISH, null],
			[null, undefined],
		] as const) {
			const dl = awaitingManifest(new MockDataServer(), stored);
			const client = new RecordingClient();
			client.requestManifestError = new CodedError(ErrorCodes.PEER_UNREACHABLE, 'x');
			peers(dl).set('peer-recording-01', client);
			await dl.doWork();
			expect(client.expectations).toEqual([expected]);
			await dl.destroy();
		}
	});

	it('a refused write leaves the download waiting instead of storing or failing it', async () => {
		const ds = new MockDataServer();
		ds.add = () => {
			throw new CodedError(ErrorCodes.LISH_PUBLISHER_MISMATCH, 'stored A, received Q');
		};
		const stored = { ...manifest({ files: [] }), publisher: A } as IStoredLISH;
		const dl = awaitingManifest(ds, stored);
		let imported = false;
		priv(dl)['onManifestImported'] = () => (imported = true);
		const client = new MockLISHClient();
		client.requestManifestResult = (await sign(manifest(), keyA)) as IStoredLISH;
		peers(dl).set('peer-refused-0001', client);
		await dl.doWork();
		expect(imported).toBe(false);
		expect(priv(dl)['lish']).toBe(stored);
		expect(priv(dl)['state']).not.toBe('error');
		await dl.destroy();
	});

	it('an unsigned stub whose only peer serves another publisher reports it instead of waiting silently', async () => {
		const dl = awaitingManifest(new MockDataServer(), manifest({ files: [] }) as IStoredLISH);
		const client = new MockLISHClient();
		const cause = new CodedError(ErrorCodes.LISH_PUBLISHER_MISMATCH, `expected unsigned, got ${A}`);
		client.requestManifestError = new CodedError(ErrorCodes.PEER_INVALID_REQUEST, 'refused', { cause });
		peers(dl).set('peer-signed-00001', client);
		await dl.doWork();
		// Reported only after a discovery round has asked around and found no other source.
		await settled(dl);
		expect(priv(dl)['state']).toBe('error');
		expect(priv(dl)['errorCode']).toBe(ErrorCodes.LISH_PUBLISHER_MISMATCH);
		await dl.destroy();
	});

	it('a downloader waiting to store a manifest is released by destroy while the owner still holds the ID', async () => {
		const ds = new MockDataServer();
		const dl = awaitingManifest(ds, null);
		const client = new MockLISHClient();
		client.requestManifestResult = manifest() as IStoredLISH;
		peers(dl).set('peer-waiting-0001', client);
		let release!: () => void;
		let destroyed = false;
		// The owner (an import) waits for this destroy before it lets the ID go.
		const owner = withLISHOwnership(ID, async () => {
			const work = (priv(dl) as Record<string, any>)['trackLifecycle'](dl.doWork());
			await new Promise(resolve => setTimeout(resolve, 20));
			await Promise.race([dl.destroy().then(() => (destroyed = true)), new Promise(resolve => setTimeout(resolve, 2000))]);
			await new Promise<void>(resolve => (release = resolve));
			await work.catch(() => {});
		});
		while (!release) await new Promise(resolve => setTimeout(resolve, 5));
		expect(destroyed).toBe(true);
		release();
		await owner;
		expect(ds.addedLishs).toHaveLength(0);
	});
});

describe('the topic-peer probe', () => {
	function servingNetwork(served: ILISH) {
		const frame = lpEncode.single(codecEncode({ manifest: served })).subarray();
		return {
			subscribe() {},
			unsubscribeHandler() {},
			async broadcast() {},
			getTopicPeers: () => ['peer-probe-0001'],
			isRunning: () => true,
			async dialProtocolByPeerId() {
				return {
					stream: {
						status: 'open',
						send() {},
						close: async () => {},
						abort() {},
						async *[Symbol.asyncIterator]() {
							yield frame;
						},
					},
					connectionType: 'direct',
				};
			},
		};
	}

	it('refuses a manifest of another publisher and stores the expected one', async () => {
		const stored = { ...manifest({ files: [] }), publisher: A } as IStoredLISH;
		const forged = new MockDataServer();
		await (priv(awaitingManifest(forged, stored, servingNetwork(await signKeepingID(manifest(), keyQ)))) as Record<string, any>)['probeTopicPeers']();
		expect(forged.addedLishs).toHaveLength(0);
		const genuine = new MockDataServer();
		await (priv(awaitingManifest(genuine, stored, servingNetwork(await sign(manifest(), keyA)))) as Record<string, any>)['probeTopicPeers']();
		expect(genuine.addedLishs.map(lish => lish.publisher)).toEqual([A]);
	});

	it('an unsigned stub offered only a signed manifest reports the publisher mismatch', async () => {
		const ds = new MockDataServer();
		const dl = awaitingManifest(ds, manifest({ files: [] }) as IStoredLISH, servingNetwork(await sign(manifest(), keyA)));
		await (priv(dl) as Record<string, any>)['probeTopicPeers']();
		await settled(dl);
		expect(ds.addedLishs).toHaveLength(0);
		expect(priv(dl)['errorCode']).toBe(ErrorCodes.LISH_PUBLISHER_MISMATCH);
		await dl.destroy();
	});

	it('keeps as a source a peer serving the very manifest an item that failed a check is stored with', async () => {
		const forged = { ...(await sign(manifest(), keyA)), name: 'Changed' };
		/** A running download of the item the user added although its signature does not hold. */
		async function probing(served: ILISH): Promise<{ kept: boolean; dropped: boolean }> {
			const db = createTestDB();
			addLISH(db, { ...forged, directory: '/tmp/stored-item' }, { checks: await ManifestAdmission.check(forged) });
			const ds = new DataServer(db);
			const dl = new Downloader('/tmp/dl-publisher', servingNetwork(served) as never, ds as never, 'net-001');
			const p = priv(dl) as Record<string, any>;
			p['state'] = 'downloading';
			p['lish'] = ds.get(ID as never);
			p['lishID'] = ID;
			try {
				await p['probeTopicPeers']();
				return { kept: p['peerManager'].has('peer-probe-0001'), dropped: p['peerManager'].isDropped('peer-probe-0001') };
			} finally {
				await dl.destroy();
			}
		}
		// The peer holds what this node holds: the same manifest, signature that does not hold and all.
		expect(await probing(forged)).toEqual({ kept: true, dropped: false });
		// Anything else under this ID is not the item's data: another change, the original, an unsigned body.
		for (const other of [{ ...forged, name: 'Changed again' }, await sign(manifest(), keyA), manifest({ name: 'Changed' })]) expect(await probing(other)).toEqual({ kept: false, dropped: true });
	});
});

describe('a local .lish file', () => {
	const dirs: string[] = [];
	afterEach(async () => {
		for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
	});

	async function initFrom(file: ILISH, stored: IStoredLISH | null, acceptUnverified = false, ds: MockDataServer | DataServer = new MockDataServer()): Promise<Downloader> {
		const dir = await mkdtemp(join(tmpdir(), 'lish-local-'));
		dirs.push(dir);
		const path = join(dir, 'item.lish');
		await writeFile(path, JSON.stringify(file));
		if (stored && ds instanceof MockDataServer) ds.storedLishs.set(ID, stored);
		const dl = new Downloader(dir, new MockNetwork() as never, ds as never, 'net-001');
		try {
			await dl.init(path, acceptUnverified);
		} finally {
			await dl.destroy();
		}
		return dl;
	}

	it('never overrides the stored publisher', async () => {
		const stored = (await sign(manifest(), keyA)) as IStoredLISH;
		// Whatever the user agreed to, a file that is not verified has no verified publisher, and the stored item has A.
		for (const file of [await signKeepingID(manifest(), keyQ), { ...(await sign(manifest(), keyA)), name: 'Changed' }, manifest()]) {
			await expect(initFrom(file, stored, true)).rejects.toMatchObject({ code: ErrorCodes.LISH_PUBLISHER_MISMATCH });
		}
		await initFrom(await sign(manifest(), keyA), stored);
	});

	it('takes for a stored item that failed a check only the very manifest that is stored', async () => {
		const db = createTestDB();
		const forged = { ...(await sign(manifest(), keyA)), name: 'Changed' };
		addLISH(db, { ...forged, directory: '/tmp/stored-item' }, { checks: await ManifestAdmission.check(forged) });
		const ds = new DataServer(db);
		const other = [{ path: 'other.bin', size: 4, checksums: ['d'.repeat(64)] }];
		// Another publisher or none under the same ID: the chunk records kept for it are not theirs.
		for (const file of [manifest({ files: other }), await signKeepingID(manifest({ files: other }), keyQ), await sign(manifest(), keyA)]) {
			await expect(initFrom(file, null, true, ds)).rejects.toMatchObject({ code: ErrorCodes.LISH_PUBLISHER_MISMATCH });
		}
		// The same publisher named over other files: a signature that does not hold binds nothing.
		await expect(initFrom({ ...forged, files: other }, null, true, ds)).rejects.toMatchObject({ code: ErrorCodes.LISH_INVALID_MANIFEST });
		await initFrom(forged, null, true, ds);
	});

	it('refuses a file that is not verified until the user agrees, then takes it as it is, with no verified publisher', async () => {
		const forged = { ...(await sign(manifest(), keyA)), name: 'Changed' };
		const refusal = unverifiedLISHFromError(await initFrom(forged, null).catch(error => error))!;
		expect(refusal).toMatchObject({ code: 'LISH_INVALID_SIGNATURE', checks: { signed: true, signatureValid: false, idMatchesPublisher: true }, publisher: A });
		// The file is on disk and read again on the next call, so nothing is held for an answer.
		expect(refusal.token).toBeUndefined();
		await expect(initFrom(await signKeepingID(manifest(), keyQ), null)).rejects.toMatchObject({ code: ErrorCodes.LISH_ID_MISMATCH });
		await expect(initFrom(manifest(), null)).rejects.toMatchObject({ code: ErrorCodes.LISH_UNSIGNED });
		const accepted = priv(await initFrom(forged, null, true));
		expect(accepted['localPublisher']).toBeNull();
		expect(accepted['lish']).toEqual(forged);
	});
});

/** A stream answering one manifest request, as a peer would. */
function answeringStream(manifest: () => ILISH) {
	return {
		status: 'open',
		send() {},
		close: async () => {},
		abort() {},
		async *[Symbol.asyncIterator]() {
			yield lpEncode.single(codecEncode({ manifest: manifest() })).subarray();
		},
	};
}

function servingNetworkOf(peers: Array<{ peer: string; manifest: () => ILISH }>) {
	return {
		subscribe() {},
		unsubscribeHandler() {},
		async broadcast() {},
		getTopicPeers: () => peers.map(p => p.peer),
		isRunning: () => true,
		async dialProtocolByPeerId(peerID: string) {
			return { stream: answeringStream(peers.find(p => p.peer === peerID)!.manifest), connectionType: 'direct' };
		},
	};
}

/**
 * Both loops fetch through the real client, so the answer is verified before anything else.
 * The barrier is the ID lock: the test owns it, and only once the downloader is confirmed waiting
 * for it (owner + one waiter) does the test change state, i.e. strictly after verification.
 */
describe('late manifest answers against the real store', () => {
	function run(dl: Downloader, loop: 'connected' | 'probe', answer: () => ILISH): Promise<unknown> {
		if (loop === 'connected') {
			peers(dl).set('peer-late-00001', new LISHClient(answeringStream(answer) as never) as never);
			return (priv(dl) as Record<string, any>)['trackLifecycle'](dl.doWork());
		}
		return (priv(dl) as Record<string, any>)['probeTopicPeers']();
	}

	async function waitingForID(): Promise<void> {
		while (lishOwnershipUsers(ID) < 2) await Bun.sleep(2);
	}

	for (const loop of ['connected', 'probe'] as const) {
		it(`${loop}: a publisher stored after the answer was verified wins over it`, async () => {
			const ds = new DataServer(createTestDB());
			// Unsigned, so with nothing stored yet it passes verification.
			const forged = manifest({ name: 'Forged' });
			const dl = awaitingManifest(ds as never, null, loop === 'probe' ? servingNetworkOf([{ peer: 'peer-late-00001', manifest: () => forged }]) : new MockNetwork());
			let imported = false;
			priv(dl)['onManifestImported'] = () => (imported = true);
			let running!: Promise<unknown>;
			await withLISHOwnership(ID, async () => {
				running = run(dl, loop, () => forged);
				await waitingForID();
				// Another operation stores the genuine publisher under this ID.
				ds.add((await sign(manifest(), keyA)) as IStoredLISH);
			});
			await running;
			expect(imported).toBe(false);
			expect(ds.get(ID as never)?.publisher).toBe(A);
			await dl.destroy();
		});

		it(`${loop}: a verified answer is never stored once destroy ran, and destroy does not wait for the owner`, async () => {
			const ds = new DataServer(createTestDB());
			const genuine = await sign(manifest(), keyA);
			const dl = awaitingManifest(ds as never, null, loop === 'probe' ? servingNetworkOf([{ peer: 'peer-late-00001', manifest: () => genuine }]) : new MockNetwork());
			let running!: Promise<unknown>;
			let destroyed = false;
			await withLISHOwnership(ID, async () => {
				running = run(dl, loop, () => genuine);
				await waitingForID();
				await Promise.race([dl.destroy().then(() => (destroyed = true)), Bun.sleep(2000)]);
				// Still inside the owner: destroy finished without the lock being released.
				expect(destroyed).toBe(true);
			});
			await running.catch(() => {});
			expect(ds.get(ID as never)).toBeFalsy();
			expect(lishOwnershipUsers(ID)).toBe(0);
		});
	}

	it('connected: a newer signed body of the same publisher is refused as another manifest, keeping old directories', async () => {
		const ds = new DataServer(createTestDB());
		ds.add((await sign(manifest({ directories: [{ path: 'old' }] }), keyA)) as IStoredLISH);
		const stored = ds.get(ID as never)!;
		const dl = awaitingManifest(ds as never, stored);
		const newer = await sign(manifest(), keyA);
		peers(dl).set('peer-newer-00001', new LISHClient(answeringStream(() => newer) as never) as never);
		// Only the manifest write matters here; the chunk transfer that follows has no engine in this harness.
		await dl.doWork().catch(() => {});
		const reloaded = ds.get(ID as never)!;
		expect(reloaded.directories).toEqual([{ path: 'old' }]);
		expect(await ManifestAdmission.check(reloaded)).toEqual(VERIFIED);
		await dl.destroy();
	});

	it('a refusal from the last connected peer does not fail the download while a probe is about to store a valid manifest', async () => {
		const ds = new MockDataServer();
		const stored = { ...manifest({ files: [] }), publisher: A } as IStoredLISH;
		const genuine = await sign(manifest(), keyA);
		const dl = awaitingManifest(ds, stored, servingNetworkOf([{ peer: 'peer-probe-0001', manifest: () => genuine }]));
		let probe!: Promise<unknown>;
		/** Answers only once a probe holding a verified manifest waits for the lock this loop holds. */
		class RefusingWhileProbing extends MockLISHClient {
			override async requestManifest(): Promise<IStoredLISH | null> {
				const mutex = priv(dl)['workMutex'] as { runExclusive: (fn: () => Promise<unknown>) => Promise<unknown> };
				const original = mutex.runExclusive.bind(mutex);
				const probeWaiting = new Promise<void>(resolve => (mutex.runExclusive = fn => (resolve(), original(fn))));
				probe = (priv(dl) as Record<string, any>)['probeTopicPeers']();
				await probeWaiting;
				throw new CodedError(ErrorCodes.PEER_INVALID_REQUEST, 'refused', { cause: new CodedError(ErrorCodes.LISH_PUBLISHER_MISMATCH, `expected ${A}, got another`) });
			}
		}
		peers(dl).set('peer-refusing-001', new RefusingWhileProbing());
		await dl.doWork();
		expect(priv(dl)['errorCode']).toBeUndefined();
		await probe;
		expect(priv(dl)['errorCode']).toBeUndefined();
		expect(ds.addedLishs.map(lish => lish.publisher)).toEqual([A]);
		await dl.destroy();
	});

	it('probe: one pass refuses the forged peer and stores the genuine one', async () => {
		const ds = new DataServer(createTestDB());
		const stored = { ...manifest({ files: [] }), publisher: A } as IStoredLISH;
		const forged = await signKeepingID(manifest({ name: 'Forged' }), keyQ);
		const genuine = await sign(manifest(), keyA);
		const network = servingNetworkOf([
			{ peer: 'peer-forged-0001', manifest: () => forged },
			{ peer: 'peer-genuine-001', manifest: () => genuine },
		]);
		const dl = awaitingManifest(ds as never, stored, network);
		await (priv(dl) as Record<string, any>)['probeTopicPeers']();
		expect(ds.get(ID as never)).toMatchObject({ name: 'Item', publisher: A });
		await dl.destroy();
	});
});
