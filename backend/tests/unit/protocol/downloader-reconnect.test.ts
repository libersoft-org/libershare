import { describe, it, expect, afterEach, beforeEach, setSystemTime } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Downloader } from '../../../src/protocol/downloader.ts';
import { setPeerEmit, startPeerEmitter, stopPeerEmitter, subscribePeers, unsubscribeAllPeers } from '../../../src/protocol/peer-tracker.ts';
import { applyNetworkLimits } from '../../../src/protocol/network-limits.ts';
import { MockNetwork } from '../helpers/mock-network.ts';
import { DEFAULT_MAX_CHUNK_SIZE, DEFAULT_MAX_MESSAGE_SIZE, useNetworkSettings } from '../../../src/settings.ts';
import { CodedError, ErrorCodes, type ChunkID } from '@shared';
import { MockDataServer, MockLISHClient, makeLISH, makeMissingChunk, priv } from './downloader-test-helpers.ts';

/**
 * A seeder whose connection dies mid-transfer still has the data. It must be dialed again at
 * once, not left in quarantine until its next HAVE — which its want cooldown delays a minute.
 */
class DialingNetwork extends MockNetwork {
	dials: Array<{ kind: 'addrs' | 'id'; target: string }> = [];
	failDials = false;
	/** The one peer no dial gets to. */
	unreachable: string | undefined;
	/** When set, every dial waits for it — a dial still in flight while the test changes the download. */
	gate: Promise<void> | undefined;
	aborted = 0;
	private stream(): MockLISHClient {
		const stream = new MockLISHClient() as MockLISHClient & { abort(): void };
		stream.abort = (): void => {
			this.aborted++;
		};
		return stream;
	}
	override async dialProtocol(multiaddrs: unknown[]): Promise<never> {
		this.dials.push({ kind: 'addrs', target: String(multiaddrs[0]) });
		await this.gate;
		if (this.failDials) throw new Error('dial failed');
		return { stream: this.stream(), connectionType: 'RELAY' } as never;
	}
	override async dialProtocolByPeerId(peerID: string): Promise<never> {
		this.dials.push({ kind: 'id', target: peerID });
		await this.gate;
		if (this.failDials || peerID === this.unreachable) throw new Error('dial failed');
		return { stream: this.stream(), connectionType: 'DIRECT' } as never;
	}
}

const RELAYED = '/ip4/198.51.100.7/tcp/9090/p2p/12D3KooWPvH1oQjQZS8TtucG4NsW2PsnW87jwMAiRLKgrNGS17fo/p2p-circuit';

async function setup(directory = '/tmp/dl'): Promise<{ dl: Downloader; net: DialingNetwork }> {
	const net = new DialingNetwork();
	const ds = new MockDataServer();
	ds.missingChunks = [];
	const dl = new Downloader(directory, net as never, ds as never, 'net-001');
	await dl.initFromManifest(makeLISH());
	// No real chunk transfer: a reconnect only has to put the peer back.
	(dl as any).doWork = async (): Promise<void> => {};
	return { dl, net };
}

const lost = (dl: Downloader, peerID: string): void => (dl as any).onPeerConnectionLost(peerID);
const peerManager = (dl: Downloader): { has(id: string): boolean; isDropped(id: string): boolean } => priv(dl)['peerManager'] as never;
const directories: string[] = [];
/** A directory a resume finds in place; removed after the test. */
const resumeDirectory = (): string => {
	const directory = mkdtempSync(join(tmpdir(), 'lish-resume-'));
	directories.push(directory);
	return directory;
};
const joined = (dl: Downloader, peerID: string): boolean => (priv(dl)['peerManager'] as { tryAdd(id: string, client: unknown, type: string): boolean }).tryAdd(peerID, Object.assign(new MockLISHClient(), { abort(): void {} }), 'DIRECT');
const settle = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

describe('Downloader – reconnecting a seeder after a lost connection', () => {
	let dl: Downloader | undefined;
	afterEach(async () => {
		await dl?.destroy();
		dl = undefined;
		for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	});

	it('dials on resume a seeder that was waiting to reconnect at the pause, and one that announced itself meanwhile', async () => {
		const s = await setup(resumeDirectory());
		dl = s.dl;
		(dl as any).transitionTo('downloading', 'test', true);
		lost(dl, 'peer-reconnecting');
		dl.disable();
		await (dl as any).onHaveAnnouncement({ lishID: priv(dl)['lishID'], peerID: 'peer-announced', multiaddrs: [RELAYED], chunks: 'all' });
		expect(s.net.dials).toEqual([]);
		await dl.enable();
		await settle(50);
		expect(peerManager(dl).has('peer-reconnecting')).toBe(true);
		expect(peerManager(dl).has('peer-announced')).toBe(true);
	});

	for (const kept of [true, false]) {
		it(`shows what a peer announced last when that came during its dial${kept ? ', not what it announced in the pause' : ''}`, async () => {
			const s = await setup(resumeDirectory());
			dl = s.dl;
			const have = (chunks: unknown): Promise<void> => (dl as any).onHaveAnnouncement({ lishID: priv(dl!)['lishID'], peerID: 'peer-growing', multiaddrs: [RELAYED], chunks });
			let open!: () => void;
			s.net.gate = new Promise(resolve => (open = resolve));
			(dl as any).transitionTo('downloading', 'test', true);
			dl.disable();
			if (kept) await have([]);
			else (priv(dl)['pausedPeers'] as Set<string>).add('peer-growing');
			await dl.enable();
			await settle(20);
			expect(s.net.dials).toHaveLength(1);
			await have('all');
			open();
			await settle(20);
			expect(peerManager(dl).has('peer-growing')).toBe(true);
			const client = {};
			const shown = new Promise<unknown>(resolve => setPeerEmit((_client, _event, data) => resolve(data.peers[0]?.havePercent)));
			subscribePeers(client, priv(dl)['lishID'] as string);
			startPeerEmitter();
			try {
				expect(await shown).toBe(100);
			} finally {
				stopPeerEmitter();
				unsubscribeAllPeers(client);
				setPeerEmit(() => {});
			}
		});
	}

	describe('with every place taken', () => {
		const network = (maxDownloadPeersPerLISH: number): never => ({ maxDownloadSpeed: 0, maxUploadSpeed: 0, maxDownloadPeersPerLISH, maxUploadPeersPerLISH: 30, maxMessageSize: DEFAULT_MAX_MESSAGE_SIZE, maxChunkSize: DEFAULT_MAX_CHUNK_SIZE }) as never;
		const remove = (dl: Downloader, peerID: string): void => (priv(dl)['peerManager'] as { remove(id: string, reason: string): void }).remove(peerID, 'drop');
		const have = (dl: Downloader, peerID: string): Promise<void> => (dl as any).onHaveAnnouncement({ lishID: priv(dl)['lishID'], peerID, multiaddrs: [RELAYED], chunks: 'all' });
		afterEach(() => useNetworkSettings(null));

		it('gives a free place to the peer that waits, not to one that had come back by itself', async () => {
			useNetworkSettings(() => network(1));
			const s = await setup(resumeDirectory());
			dl = s.dl;
			(dl as any).transitionTo('downloading', 'test', true);
			lost(dl, 'peer-back');
			joined(dl, 'peer-back');
			await settle(1100);
			await have(dl, 'peer-waiting');
			(priv(dl)['peerManager'] as { remove(id: string, reason: string): void }).remove('peer-back', 'disconnect');
			await settle(50);
			expect(peerManager(dl).has('peer-waiting')).toBe(true);
			expect(peerManager(dl).has('peer-back')).toBe(false);
		});

		for (const limit of [1, 30]) {
			it(`dials the peer a resume found no place for once a faster one is dropped, with a limit of ${limit}`, async () => {
				useNetworkSettings(() => network(limit));
				const s = await setup(resumeDirectory());
				dl = s.dl;
				const fast = Array.from({ length: limit }, (_, i) => `peer-fast-${i}`);
				(dl as any).transitionTo('downloading', 'test', true);
				dl.disable();
				for (const peerID of [...fast, 'peer-full']) (priv(dl)['pausedPeers'] as Set<string>).add(peerID);
				await dl.enable();
				await settle(80);
				expect(fast.every(peerID => peerManager(dl!).has(peerID))).toBe(true);
				expect(peerManager(dl).has('peer-full')).toBe(false);
				remove(dl, fast[0]!);
				await settle(60);
				expect(peerManager(dl).has('peer-full')).toBe(true);
			});
		}

		it('dials on resume no more peers than there are places, those the pause cut off first', async () => {
			useNetworkSettings(() => network(3));
			const s = await setup(resumeDirectory());
			dl = s.dl;
			(dl as any).transitionTo('downloading', 'test', true);
			dl.disable();
			for (let i = 0; i < 20; i++) await have(dl, `peer-announced-${i}`);
			for (const peerID of ['peer-a', 'peer-b']) (priv(dl)['pausedPeers'] as Set<string>).add(peerID);
			await dl.enable();
			await settle(50);
			expect(s.net.dials.map(({ kind, target }) => (kind === 'id' ? target : kind))).toEqual(['peer-a', 'peer-b', 'addrs']);
			expect(s.net.aborted).toBe(0);
			remove(dl, 'peer-a');
			await settle(20);
			expect(s.net.dials.length).toBe(4);
		});

		describe('and seeders that are gone', () => {
			const ADDRESS = '/ip4/198.51.100.7/tcp/';
			/** Announce the peer under a port of its own, by which its dials are told apart. */
			const haveAt = (dl: Downloader, port: number): Promise<void> => (dl as any).onHaveAnnouncement({ lishID: priv(dl)['lishID'], peerID: `peer-${port}`, multiaddrs: [ADDRESS + port], chunks: 'all' });
			/** Dials to ports up to 100 fail after `ms`, the others connect. */
			const dialing = (net: DialingNetwork, ms: number): number[] => {
				const ports: number[] = [];
				const dial = net.dialProtocol.bind(net);
				net.dialProtocol = async (multiaddrs: unknown[]): Promise<never> => {
					const port = Number(String(multiaddrs[0]).slice(ADDRESS.length));
					ports.push(port);
					if (port > 100) return dial(multiaddrs);
					await settle(ms);
					throw new Error('dial timed out');
				};
				return ports;
			};
			/** A download with `limit` places that knows `gone` seeders from before its pauses. */
			async function resumed(limit: number, gone: number, ms: number, pauses = 1): Promise<number[]> {
				useNetworkSettings(() => network(limit));
				const s = await setup(resumeDirectory());
				dl = s.dl;
				(dl as any).transitionTo('downloading', 'test', true);
				for (let port = 1; port <= gone; port++) (priv(dl)['seederHave'] as Map<string, unknown>).set(`peer-${port}`, { multiaddrs: [ADDRESS + port], chunks: 'all' });
				const ports = dialing(s.net, ms);
				for (let i = 0; i < pauses; i++) {
					dl.disable();
					await dl.enable();
					await settle(20);
				}
				return ports;
			}

			it('dials at once a seeder that announces itself while those of before the pause are dialed', async () => {
				const ports = await resumed(3, 12, 1500);
				expect(ports).toEqual([1, 2]);
				await haveAt(dl!, 101);
				expect(peerManager(dl!).has('peer-101')).toBe(true);
			});

			for (const pauses of [1, 3])
				it(`dials with one place a seeder that announces itself before those not heard of since ${pauses} pause(s)`, async () => {
					const ports = await resumed(1, 6, 150, pauses);
					await haveAt(dl!, 101);
					await settle(400);
					expect(peerManager(dl!).has('peer-101')).toBe(true);
					expect(ports.filter(port => port > 1)).toEqual([101]);
				});

			it('dials with one place a seeder that announces itself before those that waited for the place at the pause', async () => {
				useNetworkSettings(() => network(1));
				const s = await setup(resumeDirectory());
				dl = s.dl;
				(dl as any).transitionTo('downloading', 'test', true);
				for (const port of [1, 2, 3, 4]) await haveAt(dl, port);
				expect(peerManager(dl).has('peer-1')).toBe(true);
				const ports = dialing(s.net, 150);
				dl.disable();
				await dl.enable();
				await settle(20);
				await haveAt(dl, 101);
				await settle(400);
				expect(peerManager(dl).has('peer-101')).toBe(true);
				expect(ports).toEqual([1, 101]);
			});

			for (const limit of [1, 3])
				it(`dials a seeder that announces itself before those that have waited in silence, with a limit of ${limit}`, async () => {
					useNetworkSettings(() => network(limit));
					const s = await setup(resumeDirectory());
					dl = s.dl;
					(dl as any).transitionTo('downloading', 'test', true);
					const connected = Array.from({ length: limit }, (_, i) => 201 + i);
					try {
						const ports = dialing(s.net, 150);
						for (const port of [...connected, 1, 2, 3, 4, 5]) await haveAt(dl, port);
						expect(ports).toEqual(connected);
						setSystemTime(Date.now() + 600_000);
						for (const port of connected) remove(dl, `peer-${port}`);
						await settle(20);
						await haveAt(dl, 101);
						await settle(400);
						expect(peerManager(dl).has('peer-101')).toBe(true);
						expect(ports.slice(limit, limit + Math.max(2, limit))).toEqual(limit === 1 ? [1, 101] : [1, 2, 101]);
					} finally {
						setSystemTime();
					}
				});

			describe('or whose dials take long', () => {
				const holding = Downloader as unknown as { PLACE_HOLD_MS: number };
				const usual = holding.PLACE_HOLD_MS;
				beforeEach(() => void (holding.PLACE_HOLD_MS = 100));
				afterEach(() => void (holding.PLACE_HOLD_MS = usual));

				it('dials the next one as well after a while', async () => {
					const ports = await resumed(1, 0, 400);
					const slow = haveAt(dl!, 1);
					await haveAt(dl!, 101);
					await settle(40);
					expect(ports).toEqual([1]);
					await settle(120);
					expect(ports).toEqual([1, 101]);
					expect(peerManager(dl!).has('peer-101')).toBe(true);
					await slow;
				});

				it('gives one of them the only place when both connect in the end, and the other waits', async () => {
					useNetworkSettings(() => network(1));
					const s = await setup(resumeDirectory());
					dl = s.dl;
					(dl as any).transitionTo('downloading', 'test', true);
					const gate = Promise.withResolvers<void>();
					s.net.gate = gate.promise;
					const slow = have(dl, 'peer-slow');
					await have(dl, 'peer-next');
					await settle(150);
					expect(s.net.dials).toHaveLength(2);
					gate.resolve();
					await slow;
					await settle(20);
					expect(['peer-slow', 'peer-next'].map(peerID => peerManager(dl!).has(peerID))).toEqual([true, false]);
					expect(s.net.aborted).toBe(1);
					remove(dl, 'peer-slow');
					await settle(20);
					expect(peerManager(dl).has('peer-next')).toBe(true);
				});
			});

			it('dials first the seeders that announced themselves during the pause', async () => {
				useNetworkSettings(() => network(2));
				const s = await setup(resumeDirectory());
				dl = s.dl;
				(dl as any).transitionTo('downloading', 'test', true);
				for (const port of [1, 2, 3]) (priv(dl)['seederHave'] as Map<string, unknown>).set(`peer-${port}`, { multiaddrs: [ADDRESS + port], chunks: 'all' });
				const ports = dialing(s.net, 1500);
				dl.disable();
				await haveAt(dl, 101);
				await haveAt(dl, 102);
				await dl.enable();
				await settle(50);
				expect(ports).toEqual([101, 102]);
			});

			it('dials a seeder that lost its connection before others that wait', async () => {
				useNetworkSettings(() => network(1));
				const s = await setup(resumeDirectory());
				dl = s.dl;
				(dl as any).transitionTo('downloading', 'test', true);
				const ports = dialing(s.net, 1200);
				await haveAt(dl, 101);
				for (const port of [1, 2, 3, 4]) await haveAt(dl, port);
				(priv(dl)['peerManager'] as { remove(id: string, reason: string): void }).remove('peer-101', 'disconnect');
				lost(dl, 'peer-101');
				await settle(1500);
				expect(ports).toEqual([101, 1, 101]);
				expect(peerManager(dl).has('peer-101')).toBe(true);
			});

			it('gives up on a seeder no dial gets to, however far apart its dials are', async () => {
				const start = Date.now();
				try {
					const ports = await resumed(1, 1, 0);
					for (let hours = 1; hours < 6; hours++) {
						setSystemTime(start + hours * 3_600_000);
						await settle(1050);
					}
					expect(ports).toEqual([1, 1, 1, 1]);
					expect(peerManager(dl!).isDropped('peer-1')).toBe(true);
				} finally {
					setSystemTime();
				}
			}, 10_000);
		});

		describe('and a seeder whose connection dies', () => {
			let clients: { fail: () => void }[] = [];
			const die = (): void => clients[0]!.fail();
			// The end of the download waits for the requests under way.
			afterEach(() => clients.forEach(({ fail }) => fail()));
			/** A download that has its only place taken by a seeder it loads from. No chunk ever comes. */
			const loading = async (): Promise<DialingNetwork> => {
				useNetworkSettings(() => network(1));
				const net = new DialingNetwork();
				const ds = new MockDataServer();
				ds.missingChunks = [makeMissingChunk('chunk-left' as ChunkID)];
				ds.allChunkCount = 1;
				dl = new Downloader(resumeDirectory(), net as never, ds as never, 'net-001');
				await dl.initFromManifest(makeLISH());
				(dl as any).missingChunks = ds.getMissingChunks('');
				(dl as any).transitionTo('downloading', 'test', true);
				clients = [];
				const manager = priv(dl)['peerManager'] as { tryAdd(id: string, client: unknown, type: string): boolean };
				const tryAdd = manager.tryAdd.bind(manager);
				manager.tryAdd = (peerID, _client, type) => {
					const reply = Promise.withResolvers<never>();
					reply.promise.catch(() => {});
					const fail = (): void => reply.reject(new CodedError(ErrorCodes.PEER_UNREACHABLE, 'circuit limit'));
					clients.push({ fail });
					return tryAdd(peerID, Object.assign(new MockLISHClient(), { requestChunk: () => reply.promise, abort: fail }), type);
				};
				joined(dl, 'peer-lost');
				await have(dl, 'peer-waiting');
				dl.doWork().catch(() => {});
				await settle(50);
				return net;
			};
			const targets = (net: DialingNetwork): string[] => net.dials.map(({ kind, target }) => (kind === 'id' ? target : 'peer-waiting'));

			for (const order of [['its loop'], ['the network'], ['the network', 'its loop'], ['its loop', 'the network']]) {
				it(`keeps its place for it when ${order.join(' and then ')} noticed`, async () => {
					const net = await loading();
					for (const who of order) {
						if (who === 'the network') dl!.dropPeer('peer-lost');
						else die();
						await settle(20);
					}
					await settle(1100);
					expect(targets(net)).toEqual(['peer-lost']);
					expect(peerManager(dl!).has('peer-lost')).toBe(true);
				});
			}

			it('gives the place to the one that waits when the dial fails', async () => {
				const net = await loading();
				net.unreachable = 'peer-lost';
				die();
				await settle(1200);
				expect(targets(net)).toEqual(['peer-lost', 'peer-waiting']);
				expect(peerManager(dl!).has('peer-waiting')).toBe(true);
			});

			it('gives the place to the one that waits when the new connection dies too and brought nothing', async () => {
				const net = await loading();
				die();
				await settle(1100);
				expect(peerManager(dl!).has('peer-lost')).toBe(true);
				dl!.dropPeer('peer-lost');
				await settle(50);
				expect(targets(net)).toEqual(['peer-lost', 'peer-waiting']);
			});

			it('gives the place to the one that waits at once when nothing was being loaded from it', async () => {
				useNetworkSettings(() => network(1));
				const s = await setup(resumeDirectory());
				dl = s.dl;
				(dl as any).transitionTo('downloading', 'test', true);
				joined(dl, 'peer-idle');
				await have(dl, 'peer-waiting');
				dl.dropPeer('peer-idle');
				await settle(50);
				expect(peerManager(dl).has('peer-waiting')).toBe(true);
			});

			it('leaves its new connection alone when the loop of the old one ends after it', async () => {
				await loading();
				dl!.dropPeer('peer-lost');
				joined(dl!, 'peer-lost');
				die();
				await settle(1200);
				expect(peerManager(dl!).has('peer-lost')).toBe(true);
				expect(peerManager(dl!).has('peer-waiting')).toBe(false);
			});
		});

		it('dials the peers that wait once the limit is raised', async () => {
			let limit = 1;
			useNetworkSettings(() => network(limit));
			const s = await setup(resumeDirectory());
			dl = s.dl;
			(dl as any).transitionTo('downloading', 'test', true);
			for (const peerID of ['peer-first', 'peer-second', 'peer-third']) await have(dl, peerID);
			expect(s.net.dials).toHaveLength(1);
			limit = 2;
			applyNetworkLimits(network(limit));
			await settle(20);
			expect(peerManager(dl).has('peer-second')).toBe(true);
			expect(peerManager(dl).has('peer-third')).toBe(false);
			await dl.destroy();
			limit = 3;
			applyNetworkLimits(network(limit));
			await settle(20);
			expect(s.net.dials).toHaveLength(2);
		});

		it('dials no more peers at once than there are places when failed dials are repeated', async () => {
			useNetworkSettings(() => network(1));
			const s = await setup(resumeDirectory());
			dl = s.dl;
			let running = 0;
			let most = 0;
			s.net.dialProtocolByPeerId = async (peerID: string): Promise<never> => {
				s.net.dials.push({ kind: 'id', target: peerID });
				most = Math.max(most, ++running);
				await settle(s.net.dials.length <= 6 ? 10 : 200);
				running--;
				throw new Error('dial failed');
			};
			(dl as any).transitionTo('downloading', 'test', true);
			dl.disable();
			for (let i = 0; i < 6; i++) (priv(dl)['pausedPeers'] as Set<string>).add(`peer-${i}`);
			await dl.enable();
			for (let waited = 0; s.net.dials.length <= 7 && waited < 4000; waited += 50) await settle(50);
			expect(s.net.dials.length).toBeGreaterThan(7);
			expect(most).toBe(1);
		});

		it('dials no more peers at once than there are places when others announce themselves meanwhile, and none twice', async () => {
			useNetworkSettings(() => network(1));
			const s = await setup(resumeDirectory());
			dl = s.dl;
			let open!: () => void;
			s.net.gate = new Promise(resolve => (open = resolve));
			(dl as any).transitionTo('downloading', 'test', true);
			dl.disable();
			(priv(dl)['pausedPeers'] as Set<string>).add('peer-0');
			await dl.enable();
			await settle(20);
			const announced = Promise.all(Array.from({ length: 8 }, (_, i) => have(dl!, `peer-${i}`)));
			await settle(20);
			expect(s.net.dials).toEqual([{ kind: 'id', target: 'peer-0' }]);
			open();
			await announced;
			await settle(20);
			expect(s.net.dials.length).toBe(1);
			expect(peerManager(dl).has('peer-0')).toBe(true);
			remove(dl, 'peer-0');
			await settle(20);
			expect(peerManager(dl).has('peer-1')).toBe(true);
		});

		it('owes no dial to a neighbour that was only asked at the pause and has nothing', async () => {
			useNetworkSettings(() => network(1));
			const s = await setup(resumeDirectory());
			dl = s.dl;
			(dl as any).transitionTo('downloading', 'test', true);
			const asked = Promise.withResolvers<void>();
			(dl as any).requestPeerManifest = async (): Promise<never> => {
				await asked.promise;
				throw new CodedError(ErrorCodes.PEER_LISH_NOT_SHARED, 'not shared');
			};
			s.net.getTopicPeers = (): string[] => ['peer-neighbour'];
			dl.triggerPeerDiscovery();
			await settle(20);
			s.net.getTopicPeers = (): string[] => [];
			dl.disable();
			asked.resolve();
			await settle(20);
			await dl.enable();
			await settle(20);
			expect(peerManager(dl).has('peer-neighbour')).toBe(false);
			await have(dl, 'peer-seeder');
			await settle(20);
			expect(peerManager(dl).has('peer-seeder')).toBe(true);
		});

		it('gives nobody a place in a run that a pause interrupted, and dials them all once it has ended', async () => {
			useNetworkSettings(() => network(3));
			const s = await setup(resumeDirectory());
			dl = s.dl;
			(dl as any).transitionTo('downloading', 'test', true);
			const endRun = await (priv(dl)['workMutex'] as { acquire(): Promise<() => void> }).acquire();
			dl.disable();
			(priv(dl)['pausedPeers'] as Set<string>).add('peer-cut-off');
			await dl.enable();
			await have(dl, 'peer-announced');
			await settle(20);
			expect(peerManager(dl).has('peer-announced')).toBe(false);
			endRun();
			await settle(50);
			expect(['peer-cut-off', 'peer-announced'].map(peerID => peerManager(dl!).has(peerID))).toEqual([true, true]);
		});

		it('gives the place of a lost peer to the one that waits, not to the one that announced itself twice before it got in', async () => {
			useNetworkSettings(() => network(1));
			const s = await setup();
			dl = s.dl;
			(dl as any).transitionTo('downloading', 'test', true);
			let open!: () => void;
			s.net.gate = new Promise(resolve => (open = resolve));
			const first = have(dl, 'peer-first');
			await settle(10);
			await have(dl, 'peer-first');
			await have(dl, 'peer-waiting');
			open();
			await first;
			expect(peerManager(dl).has('peer-first')).toBe(true);
			(priv(dl)['peerManager'] as { remove(id: string, reason: string): void }).remove('peer-first', 'disconnect');
			await settle(20);
			expect(peerManager(dl).has('peer-waiting')).toBe(true);
		});

		it('dials a peer that announces itself again during its dial no second time when another dial fails', async () => {
			useNetworkSettings(() => network(2));
			const s = await setup();
			dl = s.dl;
			(dl as any).transitionTo('downloading', 'test', true);
			let running = 0;
			let most = 0;
			const fail: (() => void)[] = [];
			s.net.dialProtocol = async (): Promise<never> => {
				most = Math.max(most, ++running);
				await new Promise<void>(resolve => fail.push(resolve));
				running--;
				throw new Error('dial failed');
			};
			for (const peerID of ['peer-a', 'peer-b', 'peer-a', 'peer-c']) void have(dl, peerID);
			await settle(20);
			expect(fail.length).toBe(2);
			fail[1]!();
			await settle(20);
			expect(fail.length).toBe(3);
			expect(most).toBe(2);
			fail[0]!();
			await settle(20);
			// The dial of peer-a is over, so what it announced meanwhile counts.
			expect(fail.length).toBe(4);
			expect(most).toBe(2);
			dl.disable();
			for (const end of fail) end();
		});

		for (const announced of [false, true]) {
			it(`dials no second peer after quick pauses while the dial of ${announced ? 'an announced one' : 'the first one'} still runs`, async () => {
				useNetworkSettings(() => network(1));
				const s = await setup(resumeDirectory());
				dl = s.dl;
				let open!: () => void;
				s.net.gate = new Promise(resolve => (open = resolve));
				(dl as any).transitionTo('downloading', 'test', true);
				if (announced) void have(dl, 'peer-a');
				else joined(dl, 'peer-a');
				for (let round = 0; round < 4; round++) {
					dl.disable();
					(priv(dl)['pausedPeers'] as Set<string>).add('peer-b');
					await dl.enable();
					await settle(10);
				}
				expect(s.net.dials.length).toBe(1);
				open();
				await settle(20);
				// What the dial brought serves the resumed download.
				expect(peerManager(dl).has('peer-a')).toBe(true);
				expect(s.net.dials.length).toBe(1);
			});
		}

		for (const first of ['resume', 'search'] as const) {
			it(`dials one peer at a time when a search for peers ${first === 'resume' ? 'comes during the dial of a resume' : 'is under way and others announce themselves'}`, async () => {
				useNetworkSettings(() => network(1));
				const s = await setup(resumeDirectory());
				dl = s.dl;
				let open!: () => void;
				s.net.gate = new Promise(resolve => (open = resolve));
				s.net.failDials = true;
				s.net.getTopicPeers = (): string[] => ['peer-a', 'peer-b'];
				(dl as any).transitionTo('downloading', 'test', true);
				if (first === 'resume') {
					joined(dl, 'peer-a');
					dl.disable();
					await dl.enable();
					await settle(10);
				}
				for (let i = 0; i < 3; i++) dl.triggerPeerDiscovery();
				await settle(20);
				const announced = Promise.all([have(dl, 'peer-a'), have(dl, 'peer-b')]);
				await settle(20);
				expect(s.net.dials).toEqual([{ kind: 'id', target: 'peer-a' }]);
				s.net.gate = undefined;
				s.net.failDials = false;
				open();
				await announced;
				await settle(50);
				// Whoever was put off meanwhile gets the place.
				expect(['peer-a', 'peer-b'].filter(peerID => peerManager(dl!).has(peerID)).length).toBe(1);
			});
		}

		for (const paused of [false, true]) {
			it(`dials a peer found while the only place was held once that dial fails${paused ? ', also after a pause' : ''}`, async () => {
				useNetworkSettings(() => network(1));
				const s = await setup(resumeDirectory());
				dl = s.dl;
				let open!: () => void;
				s.net.gate = new Promise(resolve => (open = resolve));
				s.net.unreachable = 'peer-a';
				s.net.getTopicPeers = (): string[] => ['peer-b'];
				(dl as any).requestPeerManifest = async (): Promise<unknown> => makeLISH();
				(dl as any).transitionTo('downloading', 'test', true);
				joined(dl, 'peer-a');
				dl.disable();
				await dl.enable();
				await settle(10);
				dl.triggerPeerDiscovery();
				await settle(20);
				expect(s.net.dials).toEqual([{ kind: 'id', target: 'peer-a' }]);
				if (paused) {
					dl.disable();
					await dl.enable();
				}
				s.net.gate = undefined;
				open();
				await settle(80);
				expect(peerManager(dl).has('peer-b')).toBe(true);
			});
		}

		it('goes on to the next peers when the dials of a resume fail', async () => {
			useNetworkSettings(() => network(2));
			const s = await setup(resumeDirectory());
			dl = s.dl;
			(dl as any).transitionTo('downloading', 'test', true);
			dl.disable();
			for (const peerID of ['gone-1', 'gone-2', 'gone-3', 'peer-a', 'peer-b']) (priv(dl)['pausedPeers'] as Set<string>).add(peerID);
			const dial = s.net.dialProtocolByPeerId.bind(s.net);
			s.net.dialProtocolByPeerId = async (peerID: string): Promise<never> => {
				if (peerID.startsWith('gone')) throw new Error('dial failed');
				return dial(peerID);
			};
			await dl.enable();
			await settle(50);
			expect(peerManager(dl).has('peer-a')).toBe(true);
			expect(peerManager(dl).has('peer-b')).toBe(true);
		});

		it('offers the free place to the next peer when the dial of the first one fails', async () => {
			useNetworkSettings(() => network(1));
			const s = await setup();
			dl = s.dl;
			(dl as any).transitionTo('downloading', 'test', true);
			joined(dl, 'peer-partial');
			await have(dl, 'peer-gone');
			await have(dl, 'peer-full');
			expect(s.net.dials).toEqual([]);
			const dial = s.net.dialProtocol.bind(s.net);
			let dials = 0;
			s.net.dialProtocol = async (multiaddrs: unknown[]): Promise<never> => {
				if (dials++ === 0) throw new Error('dial failed');
				return dial(multiaddrs);
			};
			remove(dl, 'peer-partial');
			await settle(50);
			expect(peerManager(dl).has('peer-full')).toBe(true);
		});

		it('dials nobody for a place that a pause made free, and owes the peer to the resume', async () => {
			useNetworkSettings(() => network(1));
			const s = await setup(resumeDirectory());
			dl = s.dl;
			(dl as any).transitionTo('downloading', 'test', true);
			joined(dl, 'peer-partial');
			await have(dl, 'peer-full');
			dl.disable();
			await settle(20);
			expect(s.net.dials).toEqual([]);
			expect((priv(dl)['pausedPeers'] as Set<string>).has('peer-full')).toBe(true);
		});
	});

	for (const limit of [0, 1]) {
		for (const paused of ['', 'during a pause', 'before a pause']) {
			for (const answer of ['fails', 'finds nothing']) {
				it(`dials a peer that announced itself ${paused || 'without a pause'} once an older question to it ${answer}, ${limit ? 'with one place' : 'without a limit'}`, async () => {
					useNetworkSettings(() => ({ maxDownloadSpeed: 0, maxUploadSpeed: 0, maxDownloadPeersPerLISH: limit, maxUploadPeersPerLISH: 30, maxMessageSize: DEFAULT_MAX_MESSAGE_SIZE, maxChunkSize: DEFAULT_MAX_CHUNK_SIZE }) as never);
					try {
						const s = await setup(resumeDirectory());
						dl = s.dl;
						const asked = Promise.withResolvers<null>();
						s.net.getTopicPeers = (): string[] => ['peer-a'];
						(dl as any).requestPeerManifest = (): Promise<null> => asked.promise;
						(dl as any).transitionTo('downloading', 'test', true);
						dl.triggerPeerDiscovery();
						await settle(20);
						const announce = (): Promise<void> => (dl as any).onHaveAnnouncement({ lishID: priv(dl!)['lishID'], peerID: 'peer-a', multiaddrs: [RELAYED], chunks: 'all' });
						if (paused !== 'during a pause') await announce();
						if (paused) dl.disable();
						if (paused === 'during a pause') await announce();
						if (paused) await dl.enable();
						await settle(20);
						expect(peerManager(dl).has('peer-a')).toBe(false);
						if (answer === 'fails') asked.reject(new Error('manifest request timed out'));
						else asked.resolve(null);
						await settle(50);
						expect(peerManager(dl).has('peer-a')).toBe(true);
						expect(s.net.dials.filter(({ kind }) => kind === 'addrs')).toHaveLength(1);
					} finally {
						useNetworkSettings(null);
					}
				});
			}
		}
	}

	for (const needed of [false, true]) {
		it(`${needed ? 'still waits for the manifest it needs from' : 'does not wait for the whole manifest of'} a seeder that announces itself while a search asks it`, async () => {
			const s = await setup(resumeDirectory());
			dl = s.dl;
			let stopped = false;
			s.net.getTopicPeers = (): string[] => ['peer-a'];
			// The manifest of a big LISH: it goes on until the client is closed.
			(dl as any).requestPeerManifest = (client: { abort(error: Error): void }): Promise<never> =>
				new Promise((_, reject) => {
					client.abort = error => {
						stopped = true;
						reject(error);
					};
				});
			(dl as any).transitionTo('downloading', 'test', true);
			(dl as any).needsManifest = needed;
			dl.triggerPeerDiscovery();
			await settle(20);
			await (dl as any).onHaveAnnouncement({ lishID: priv(dl)['lishID'], peerID: 'peer-a', multiaddrs: [RELAYED], chunks: 'all' });
			await settle(50);
			expect(stopped).toBe(!needed);
			expect(peerManager(dl).has('peer-a')).toBe(!needed);
			expect(s.net.dials.map(({ kind }) => kind)).toEqual(needed ? ['id'] : ['id', 'addrs']);
		});
	}

	for (const by of ['a search asks', 'is connected'] as const) {
		it(`dials a seeder that announced itself while it was asked for the manifest once another peer that ${by} has given it`, async () => {
			const s = await setup(resumeDirectory());
			dl = s.dl;
			// The slow one goes on until its client is closed; the other one answers at once.
			(dl as any).requestPeerManifest = (client: { abort(error: Error): void }): Promise<unknown> => (asked++ === 0 ? new Promise((_, reject) => (client.abort = reject)) : Promise.resolve(makeLISH()));
			let asked = 0;
			(dl as any).transitionTo('awaiting-manifest', 'test', true);
			(dl as any).needsManifest = true;
			s.net.getTopicPeers = (): string[] => ['peer-slow'];
			dl.triggerPeerDiscovery();
			await settle(20);
			await (dl as any).onHaveAnnouncement({ lishID: priv(dl)['lishID'], peerID: 'peer-slow', multiaddrs: [RELAYED], chunks: 'all' });
			await settle(20);
			expect(peerManager(dl).has('peer-slow')).toBe(false);
			if (by === 'is connected') {
				joined(dl, 'peer-other');
				// Only as far as the manifest: the seeder is dialed before the files are made.
				(dl as any).onManifestImported = (): void => void ((dl as any).fileAllocator = undefined);
				await (Downloader.prototype as any).doWork.call(dl).catch(() => {});
			} else {
				s.net.getTopicPeers = (): string[] => ['peer-slow', 'peer-other'];
				dl.triggerPeerDiscovery();
			}
			await settle(50);
			expect(asked).toBe(2);
			expect(peerManager(dl).has('peer-slow')).toBe(true);
		});
	}

	for (const known of ['announced itself long before', 'announces itself during the pause'] as const) {
		it(`dials on resume a seeder that ${known} without waiting for a question it was asked before the pause`, async () => {
			const s = await setup(resumeDirectory());
			dl = s.dl;
			const have = (): Promise<void> => (dl as any).onHaveAnnouncement({ lishID: priv(dl!)['lishID'], peerID: 'peer-a', multiaddrs: [RELAYED], chunks: 'all' });
			(dl as any).requestPeerManifest = (client: { abort(error: Error): void }): Promise<never> => new Promise((_, reject) => (client.abort = reject));
			(dl as any).transitionTo('downloading', 'test', true);
			if (known === 'announced itself long before') {
				await have();
				(priv(dl)['peerManager'] as { remove(id: string, reason: string): void }).remove('peer-a', 'disconnect');
			}
			s.net.getTopicPeers = (): string[] => ['peer-a'];
			dl.triggerPeerDiscovery();
			await settle(20);
			dl.disable();
			if (known === 'announces itself during the pause') await have();
			await dl.enable();
			await settle(50);
			expect(peerManager(dl).has('peer-a')).toBe(true);
		});
	}

	it('dials on resume a seeder that announced itself during the pause without waiting for its dial at addresses that lead nowhere', async () => {
		const s = await setup(resumeDirectory());
		dl = s.dl;
		const have = (): Promise<void> => (dl as any).onHaveAnnouncement({ lishID: priv(dl!)['lishID'], peerID: 'peer-moved', multiaddrs: [RELAYED], chunks: 'all' });
		const connect = s.net.dialProtocol.bind(s.net);
		s.net.dialProtocol = ((_target: unknown, _protocol: string, signal: AbortSignal): Promise<never> => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))) as never;
		(dl as any).transitionTo('downloading', 'test', true);
		const first = have();
		await settle(20);
		dl.disable();
		s.net.dialProtocol = connect;
		s.net.direct.add('peer-moved');
		await have();
		await first;
		await dl.enable();
		await settle(50);
		expect(peerManager(dl).has('peer-moved')).toBe(true);
		expect(s.net.dials).toHaveLength(1);
	});

	it('dials a known seeder again without waiting for a question that a search asked it meanwhile', async () => {
		const s = await setup(resumeDirectory());
		dl = s.dl;
		(dl as any).requestPeerManifest = (client: { abort(error: Error): void }): Promise<never> => new Promise((_, reject) => (client.abort = reject));
		(dl as any).transitionTo('downloading', 'test', true);
		await (dl as any).onHaveAnnouncement({ lishID: priv(dl)['lishID'], peerID: 'peer-a', multiaddrs: [RELAYED], chunks: 'all' });
		(priv(dl)['peerManager'] as { remove(id: string, reason: string): void }).remove('peer-a', 'disconnect');
		s.net.getTopicPeers = (): string[] => ['peer-a'];
		lost(dl, 'peer-a');
		dl.triggerPeerDiscovery();
		await settle(1100);
		expect(peerManager(dl).has('peer-a')).toBe(true);
		expect(peerManager(dl).isDropped('peer-a')).toBe(false);
	});

	for (const by of ['a resume', 'an announcement', 'a search', 'a question for its manifest'] as const) {
		it(`takes the connection of a seeder that announces itself while ${by} has it dialed at addresses that lead nowhere`, async () => {
			const s = await setup(resumeDirectory());
			dl = s.dl;
			const have = (): Promise<void> => (dl as any).onHaveAnnouncement({ lishID: priv(dl!)['lishID'], peerID: 'peer-moved', multiaddrs: [RELAYED], chunks: 'all' });
			let dials = 0;
			const connect = s.net.dialProtocol.bind(s.net);
			const dial = (_target: unknown, _protocol: string, signal: AbortSignal): Promise<never> => {
				// Once the seeder has connected, a dial has that connection at once.
				if (dials++ !== 0) return connect([RELAYED]);
				return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
			};
			Object.assign(s.net, { dialProtocol: dial, dialProtocolByPeerId: dial });
			(dl as any).transitionTo('downloading', 'test', true);
			let first: Promise<void> | undefined;
			if (by === 'a resume') {
				dl.disable();
				await have();
				await dl.enable();
			} else if (by !== 'an announcement') {
				(dl as any).requestPeerManifest = async (): Promise<unknown> => makeLISH();
				(dl as any).network.getTopicPeers = (): string[] => ['peer-moved'];
				(dl as any).needsManifest = by !== 'a search';
				// The question goes through; the dial after it is what gets stuck.
				if (by === 'a search') dials = -1;
				dl.triggerPeerDiscovery();
			} else first = have();
			await settle(50);
			expect(peerManager(dl).has('peer-moved')).toBe(false);
			s.net.direct.add('peer-moved');
			await have();
			await first;
			await settle(50);
			expect(peerManager(dl).has('peer-moved')).toBe(true);
			expect(dials).toBe(2);
		});
	}

	for (const during of ['a resume', 'a pause', 'the download'] as const) {
		for (const moved of [false, true]) {
			it(`${moved ? 'starts anew' : 'goes on with'} the dial of a seeder that announces itself over a relay ${moved ? 'at another address' : 'where it was'} during ${during}`, async () => {
				const s = await setup(resumeDirectory());
				dl = s.dl;
				const have = (address: string): Promise<void> => (dl as any).onHaveAnnouncement({ lishID: priv(dl!)['lishID'], peerID: 'peer-a', multiaddrs: ['/ip4/192.0.2.1/tcp/9090', address], chunks: 'all' });
				const open = Promise.withResolvers<void>();
				const connect = s.net.dialProtocol.bind(s.net);
				let ended = false;
				// The first one gets to its last address, the relay, once `open` is resolved.
				s.net.dialProtocol = (async (addresses: unknown[], _protocol: string, signal: AbortSignal): Promise<never> => {
					if (s.net.dials.length === 0) {
						signal.addEventListener('abort', () => open.reject(signal.reason));
						s.net.dials.push({ kind: 'addrs', target: String(addresses[1]) });
						await open.promise.catch(error => {
							ended = true;
							throw error;
						});
					}
					return connect(addresses.slice(1));
				}) as never;
				(dl as any).transitionTo('downloading', 'test', true);
				if (during === 'a resume') {
					dl.disable();
					await have(RELAYED);
					await dl.enable();
				} else void have(RELAYED);
				await settle(20);
				if (during === 'a pause') dl.disable();
				await have(moved ? RELAYED.replace('198.51.100.7', '198.51.100.8') : RELAYED);
				await settle(20);
				expect(ended).toBe(moved);
				if (during === 'a pause') await dl.enable();
				open.resolve();
				await settle(50);
				expect(peerManager(dl).has('peer-a')).toBe(true);
			});
		}
	}

	it('still drops a peer that has nothing and said nothing since it was asked', async () => {
		const s = await setup(resumeDirectory());
		dl = s.dl;
		(dl as any).transitionTo('downloading', 'test', true);
		// Announced long before, as by a seeder that has deleted the LISH since.
		dl.disable();
		await (dl as any).onHaveAnnouncement({ lishID: priv(dl)['lishID'], peerID: 'peer-a', multiaddrs: [RELAYED], chunks: 'all' });
		(dl as any).disabled = false;
		s.net.getTopicPeers = (): string[] => ['peer-a'];
		(dl as any).requestPeerManifest = async (): Promise<null> => null;
		dl.triggerPeerDiscovery();
		await settle(50);
		expect(peerManager(dl).isDropped('peer-a')).toBe(true);
	});

	it('counts no lost connection for a dial that fails after the peer announced itself again', async () => {
		const s = await setup(resumeDirectory());
		dl = s.dl;
		(dl as any).transitionTo('downloading', 'test', true);
		const have = (): Promise<void> => (dl as any).onHaveAnnouncement({ lishID: priv(dl!)['lishID'], peerID: 'peer-a', multiaddrs: [RELAYED], chunks: 'all' });
		(priv(dl)['reconnectAttempts'] as Map<string, number[]>).set('peer-a', [Date.now(), Date.now(), Date.now()]);
		const gate = Promise.withResolvers<void>();
		s.net.gate = gate.promise;
		s.net.unreachable = 'peer-a';
		(priv(dl)['turnedAway'] as Map<string, number>).set('peer-a', Date.now());
		(dl as any).offerFreePlaces();
		await settle(10);
		expect(s.net.dials).toEqual([{ kind: 'id', target: 'peer-a' }]);
		await have();
		s.net.gate = undefined;
		gate.resolve();
		await settle(50);
		expect(peerManager(dl).has('peer-a')).toBe(true);
	});

	it('still owes a peer whose dial after a resume failed when the next pause comes', async () => {
		const s = await setup(resumeDirectory());
		dl = s.dl;
		joined(dl, 'peer-paused');
		(dl as any).transitionTo('downloading', 'test', true);
		s.net.failDials = true;
		dl.disable();
		await dl.enable();
		await settle(50);
		s.net.failDials = false;
		dl.disable();
		await dl.enable();
		await settle(50);
		expect(peerManager(dl).has('peer-paused')).toBe(true);
	});

	it('owes to the resume a peer found by probing whose reconnect was being dialed at the pause', async () => {
		const s = await setup(resumeDirectory());
		dl = s.dl;
		(dl as any).transitionTo('downloading', 'test', true);
		let open!: () => void;
		s.net.gate = new Promise(resolve => (open = resolve));
		s.net.failDials = true;
		lost(dl, 'peer-probed');
		await settle(1100);
		expect(s.net.dials.length).toBe(1);
		dl.disable();
		open();
		await settle(10);
		s.net.gate = undefined;
		s.net.failDials = false;
		await dl.enable();
		await settle(50);
		expect(peerManager(dl).has('peer-probed')).toBe(true);
	});

	it('keeps a peer that is back when a dial begun before the last pause fails after it', async () => {
		const s = await setup(resumeDirectory());
		dl = s.dl;
		(dl as any).transitionTo('downloading', 'test', true);
		joined(dl, 'peer-a');
		const failures: Array<() => void> = [];
		s.net.dialProtocolByPeerId = (): Promise<never> => new Promise((_resolve, reject) => failures.push(() => reject(new Error('dial failed'))));
		for (let i = 0; i < 5; i++) {
			dl.disable();
			await dl.enable();
			await settle(10);
		}
		// The first dial still runs, so no resume makes another. When it fails, the last resume does.
		expect(failures.length).toBe(1);
		failures[0]!();
		await settle(10);
		expect(failures.length).toBe(2);
		dl.disable();
		await dl.enable();
		await settle(10);
		expect(joined(dl, 'peer-a')).toBe(true);
		failures[1]!();
		await settle(10);
		expect(peerManager(dl).has('peer-a')).toBe(true);
		expect(peerManager(dl).isDropped('peer-a')).toBe(false);
		expect((priv(dl)['reconnectAttempts'] as Map<string, number[]>).get('peer-a') ?? []).toEqual([]);
	});

	it('dials a paused peer once after several pauses during one busy run', async () => {
		const s = await setup(resumeDirectory());
		dl = s.dl;
		joined(dl, 'peer-paused');
		(dl as any).transitionTo('downloading', 'test', true);
		const endRun = await (priv(dl)['workMutex'] as { acquire(): Promise<() => void> }).acquire();
		for (let round = 0; round < 4; round++) {
			dl.disable();
			await dl.enable();
		}
		endRun();
		await settle(50);
		expect(s.net.dials).toEqual([{ kind: 'id', target: 'peer-paused' }]);
	});

	it('takes new peers after a second resume of a download that runs', async () => {
		const s = await setup(resumeDirectory());
		dl = s.dl;
		(dl as any).transitionTo('downloading', 'test', true);
		dl.disable();
		await dl.enable();
		await settle(20);
		const endRun = await (priv(dl)['workMutex'] as { acquire(): Promise<() => void> }).acquire();
		await dl.enable();
		await (dl as any).onHaveAnnouncement({ lishID: priv(dl)['lishID'], peerID: 'peer-new', multiaddrs: [RELAYED], chunks: 'all' });
		await settle(20);
		expect(peerManager(dl).has('peer-new')).toBe(true);
		endRun();
	});

	it('starts nothing after a run that failed while it was paused and resumed', async () => {
		const ds = new MockDataServer();
		ds.missingChunks = [makeMissingChunk('chunk-left' as ChunkID)];
		const net = new DialingNetwork();
		dl = new Downloader(resumeDirectory(), net as never, ds as never, 'net-001');
		await dl.initFromManifest(makeLISH());
		let fail!: (error: Error) => void;
		let runs = 0;
		(dl as any).chunkDownloader.run = (): Promise<void> => {
			runs++;
			return new Promise((_, reject) => (fail = reject));
		};
		(dl as any).missingChunks = ds.getMissingChunks('');
		(dl as any).transitionTo('downloading', 'test', true);
		joined(dl, 'peer-paused');
		const work = dl.doWork().catch(error => error);
		await settle(20);
		dl.disable();
		await dl.enable();
		fail(new Error('file is locked'));
		expect((await work).message).toBe('file is locked');
		await settle(50);
		expect(runs).toBe(1);
		expect(net.dials).toEqual([]);
	});

	it('redials through the addresses of its last HAVE', async () => {
		const s = await setup();
		dl = s.dl;
		(dl as any).seederHave.set('peer-relayed', { multiaddrs: [RELAYED], chunks: 'all' });

		lost(dl, 'peer-relayed');
		await settle(1300);

		expect(s.net.dials).toEqual([{ kind: 'addrs', target: RELAYED }]);
		expect(peerManager(dl).has('peer-relayed')).toBe(true);
	});

	it('dials by identity a peer that was found without a HAVE', async () => {
		const s = await setup();
		dl = s.dl;

		lost(dl, 'peer-neighbour');
		await settle(1300);

		expect(s.net.dials).toEqual([{ kind: 'id', target: 'peer-neighbour' }]);
		expect(peerManager(dl).has('peer-neighbour')).toBe(true);
	});

	it('quarantines a peer whose connection keeps dying instead of redialing forever', async () => {
		const s = await setup();
		dl = s.dl;
		s.net.failDials = true;

		lost(dl, 'peer-flaky');
		// Attempts 1 s, 2 s and 3 s apart; the third failure exhausts the budget.
		await settle(6500);

		expect(s.net.dials.length).toBe(3);
		expect(peerManager(dl).isDropped('peer-flaky')).toBe(true);
	}, 10_000);

	it('keeps reconnecting a seeder that delivers data between losses, as at every relay data limit', async () => {
		const s = await setup();
		dl = s.dl;
		const delivered = (dl as any).chunkDownloader.deps.onChunkVerified as (peerID: string) => void;

		// Each circuit carries its full data limit, then the relay ends it.
		for (let i = 0; i < 4; i++) {
			lost(dl, 'peer-fast');
			await settle(1100);
			delivered('peer-fast');
			peerManager(dl).has('peer-fast') && (priv(dl)['peerManager'] as { remove(id: string, kind: string): void }).remove('peer-fast', 'disconnect');
		}

		expect(s.net.dials.length).toBe(4);
		expect(peerManager(dl).isDropped('peer-fast')).toBe(false);
	}, 10_000);

	it('tells the chunk engine which peers announced the LISH', async () => {
		const s = await setup();
		dl = s.dl;
		const announcedHave = (dl as any).chunkDownloader.deps.announcedHave as (peerID: string) => boolean;
		(dl as any).seederHave.set('peer-seeder', { multiaddrs: [RELAYED], chunks: 'all' });

		expect(announcedHave('peer-seeder')).toBe(true);
		expect(announcedHave('peer-probed')).toBe(false);
	});

	it('still quarantines a peer whose reconnects succeed but never deliver anything', async () => {
		const s = await setup();
		dl = s.dl;

		for (let i = 1; i <= 3; i++) {
			lost(dl, 'peer-empty');
			await settle(1000 * i + 100);
			(priv(dl)['peerManager'] as { remove(id: string, kind: string): void }).remove('peer-empty', 'disconnect');
		}
		lost(dl, 'peer-empty');

		expect(s.net.dials.length).toBe(3);
		expect(peerManager(dl).isDropped('peer-empty')).toBe(true);
	}, 10_000);

	it('stops a pending reconnect when the download is disabled', async () => {
		const s = await setup();
		dl = s.dl;

		lost(dl, 'peer-late');
		dl.disable();
		await settle(1300);

		expect(s.net.dials).toEqual([]);
	});

	it('dials again on resume the peer its pause closed, without waiting a minute for the next HAVE', async () => {
		const s = await setup(resumeDirectory());
		dl = s.dl;
		const client = Object.assign(new MockLISHClient(), { abort(): void {} });
		(priv(dl)['peerManager'] as { tryAdd(id: string, client: unknown, type: string): boolean }).tryAdd('peer-paused', client, 'DIRECT');
		(dl as any).transitionTo('downloading', 'test', true);

		dl.disable();
		// Disabling twice finds no peer the second time; the resume still owes the one of the first.
		dl.disable();
		expect(peerManager(dl).has('peer-paused')).toBe(false);
		await dl.enable();
		await settle(50);

		expect(s.net.dials).toEqual([{ kind: 'id', target: 'peer-paused' }]);
		expect(peerManager(dl).has('peer-paused')).toBe(true);
	});

	it('dials on resume only after the run its pause interrupted has ended, as that run closes every peer on its way out', async () => {
		const s = await setup(resumeDirectory());
		dl = s.dl;
		(priv(dl)['peerManager'] as { tryAdd(id: string, client: unknown, type: string): boolean }).tryAdd('peer-paused', Object.assign(new MockLISHClient(), { abort(): void {} }), 'DIRECT');
		(dl as any).transitionTo('downloading', 'test', true);
		const endInterruptedRun = await (priv(dl)['workMutex'] as { acquire(): Promise<() => void> }).acquire();

		dl.disable();
		await dl.enable();
		await settle(50);
		expect(s.net.dials).toEqual([]);

		endInterruptedRun();
		await settle(50);
		expect(s.net.dials).toEqual([{ kind: 'id', target: 'peer-paused' }]);
	});

	it('keeps the peers of a pause for the next resume when another pause comes before they were dialed', async () => {
		const s = await setup(resumeDirectory());
		dl = s.dl;
		(priv(dl)['peerManager'] as { tryAdd(id: string, client: unknown, type: string): boolean }).tryAdd('peer-paused', Object.assign(new MockLISHClient(), { abort(): void {} }), 'DIRECT');
		(dl as any).transitionTo('downloading', 'test', true);
		const endInterruptedRun = await (priv(dl)['workMutex'] as { acquire(): Promise<() => void> }).acquire();

		dl.disable();
		await dl.enable();
		dl.disable();
		endInterruptedRun();
		await settle(50);
		expect(s.net.dials).toEqual([]);

		await dl.enable();
		await settle(50);
		expect(s.net.dials).toEqual([{ kind: 'id', target: 'peer-paused' }]);
	});

	it('does not arm a retry, or lengthen the next one, when a pause ends the chunk run', async () => {
		const ds = new MockDataServer();
		ds.missingChunks = [makeMissingChunk('chunk-left' as ChunkID)];
		dl = new Downloader('/tmp/dl', new DialingNetwork() as never, ds as never, 'net-001');
		await dl.initFromManifest(makeLISH());
		let endRun!: () => void;
		(dl as any).chunkDownloader.run = (): Promise<void> => new Promise(resolve => (endRun = resolve));
		(dl as any).missingChunks = ds.getMissingChunks('');
		(dl as any).transitionTo('downloading', 'test', true);
		(priv(dl)['peerManager'] as { tryAdd(id: string, client: unknown, type: string): boolean }).tryAdd('peer-paused', Object.assign(new MockLISHClient(), { abort(): void {} }), 'DIRECT');

		const work = dl.doWork();
		await settle(20);
		dl.disable();
		endRun();
		await work;

		expect(priv(dl)['retryTimer']).toBeUndefined();
		expect(priv(dl)['noPeersRetryCount']).toBe(0);
	});

	it('keeps a paused peer for the next resume when another pause interrupts its dial', async () => {
		const s = await setup(resumeDirectory());
		dl = s.dl;
		(priv(dl)['peerManager'] as { tryAdd(id: string, client: unknown, type: string): boolean }).tryAdd('peer-paused', Object.assign(new MockLISHClient(), { abort(): void {} }), 'DIRECT');
		(dl as any).transitionTo('downloading', 'test', true);
		let openDial!: () => void;
		s.net.gate = new Promise<void>(resolve => (openDial = resolve));

		dl.disable();
		await dl.enable();
		await settle(50);
		expect(s.net.dials).toEqual([{ kind: 'id', target: 'peer-paused' }]);
		dl.disable();
		openDial();
		await settle(50);
		expect(peerManager(dl).has('peer-paused')).toBe(false);

		s.net.gate = undefined;
		await dl.enable();
		await settle(50);
		expect(s.net.dials).toEqual([
			{ kind: 'id', target: 'peer-paused' },
			{ kind: 'id', target: 'peer-paused' },
		]);
		expect(peerManager(dl).has('peer-paused')).toBe(true);
	});

	it('does not arm a retry when the download is resumed before the run its pause ended is over', async () => {
		const ds = new MockDataServer();
		ds.missingChunks = [makeMissingChunk('chunk-left' as ChunkID)];
		const net = new DialingNetwork();
		// The resume dials the paused peer once the run ends; a failed dial keeps that from starting another run.
		net.failDials = true;
		dl = new Downloader(resumeDirectory(), net as never, ds as never, 'net-001');
		await dl.initFromManifest(makeLISH());
		let endRun!: () => void;
		(dl as any).chunkDownloader.run = (): Promise<void> => new Promise(resolve => (endRun = resolve));
		(dl as any).missingChunks = ds.getMissingChunks('');
		(dl as any).transitionTo('downloading', 'test', true);
		(priv(dl)['peerManager'] as { tryAdd(id: string, client: unknown, type: string): boolean }).tryAdd('peer-paused', Object.assign(new MockLISHClient(), { abort(): void {} }), 'DIRECT');

		const work = dl.doWork();
		await settle(20);
		dl.disable();
		await dl.enable();
		endRun();
		await work;

		expect(priv(dl)['retryTimer']).toBeUndefined();
		expect(priv(dl)['noPeersRetryCount']).toBe(0);
	});

	it('downloads from a peer that joined after the resume while the run its pause ended was still waiting', async () => {
		const ds = new MockDataServer();
		ds.missingChunks = [makeMissingChunk('chunk-left' as ChunkID)];
		dl = new Downloader(resumeDirectory(), new DialingNetwork() as never, ds as never, 'net-001');
		await dl.initFromManifest(makeLISH());
		let runs = 0;
		(dl as any).chunkDownloader.run = (): Promise<void> => {
			runs++;
			return new Promise(() => {});
		};
		(dl as any).missingChunks = ds.getMissingChunks('');
		(dl as any).transitionTo('downloading', 'test', true);

		const work = dl.doWork();
		await settle(100);
		dl.disable();
		await dl.enable();
		(priv(dl)['peerManager'] as { tryAdd(id: string, client: unknown, type: string): boolean }).tryAdd('peer-new', Object.assign(new MockLISHClient(), { abort(): void {} }), 'DIRECT');
		// What a HAVE does once its peer is connected; the old run still holds the mutex, so this start is skipped.
		await dl.doWork();
		await work;
		await settle(50);

		expect(runs).toBe(1);
		// The run above never ends by itself, and destroying the download would wait for it.
		(priv(dl)['activeLifecyclePromises'] as Set<Promise<unknown>>).clear();
	});

	it('does not arm a retry when the download is paused while it waits for peers to answer', async () => {
		const ds = new MockDataServer();
		ds.missingChunks = [makeMissingChunk('chunk-left' as ChunkID)];
		dl = new Downloader('/tmp/dl', new DialingNetwork() as never, ds as never, 'net-001');
		await dl.initFromManifest(makeLISH());
		(dl as any).missingChunks = ds.getMissingChunks('');
		(dl as any).transitionTo('downloading', 'test', true);

		const work = dl.doWork();
		await settle(100);
		dl.disable();
		await work;

		expect(priv(dl)['retryTimer']).toBeUndefined();
		expect(priv(dl)['noPeersRetryCount']).toBe(0);
	});

	it('cancels a pending reconnect when another seeder completes the download', async () => {
		const s = await setup();
		dl = s.dl;

		lost(dl, 'peer-a');
		(dl as any).transitionTo('downloaded', 'test: last chunk came from another seeder', true);
		await settle(1300);

		expect(s.net.dials).toEqual([]);
		expect(peerManager(dl).has('peer-a')).toBe(false);
	});

	it('resumes the transfer right after the last seeder reconnects, without waiting out the exhausted-run pause', async () => {
		const net = new DialingNetwork();
		const ds = new MockDataServer();
		ds.missingChunks = [makeMissingChunk('chunk-left' as ChunkID)];
		dl = new Downloader('/tmp/dl', net as never, ds as never, 'net-001');
		await dl.initFromManifest(makeLISH());
		// Real doWork(); only the chunk transfer itself is recorded instead of run.
		const runs: number[] = [];
		(dl as any).chunkDownloader.run = async (): Promise<void> => {
			runs.push(Date.now());
			await (priv(dl!)['peerManager'] as { closeAllAwait(reason: string): Promise<void> }).closeAllAwait('end of run');
		};
		(dl as any).missingChunks = ds.getMissingChunks('');
		(dl as any).transitionTo('downloading', 'test', true);
		// The chunk run just ended because its only seeder dropped.
		(dl as any).lastExhaustedTime = Date.now();

		lost(dl, 'peer-back');
		await settle(1300);

		// The run started within the reconnect delay, not after the 10 s pause.
		expect(net.dials).toEqual([{ kind: 'id', target: 'peer-back' }]);
		expect(runs.length).toBe(1);
	});

	it('goes on at once with a peer that was connected while the run was ending', async () => {
		const ds = new MockDataServer();
		ds.missingChunks = [makeMissingChunk('chunk-left' as ChunkID)];
		dl = new Downloader('/tmp/dl', new DialingNetwork() as never, ds as never, 'net-001');
		await dl.initFromManifest(makeLISH());
		const seen: string[][] = [];
		(dl as any).chunkDownloader.run = async (): Promise<void> => {
			const manager = priv(dl!)['peerManager'] as { snapshot(): [string, unknown][]; closeAllAwait(reason: string): Promise<void> };
			seen.push(manager.snapshot().map(([peerID]) => peerID));
			await manager.closeAllAwait('end of run');
			if (seen.length === 1) joined(dl!, 'peer-late');
		};
		(dl as any).missingChunks = ds.getMissingChunks('');
		(dl as any).transitionTo('downloading', 'test', true);
		joined(dl, 'peer-first');
		await dl.doWork();
		await settle(50);
		expect(seen).toEqual([['peer-first'], ['peer-late']]);
	});

	it('offers the places of the peers a run closed as it ended to one that waits', async () => {
		const ds = new MockDataServer();
		ds.missingChunks = [makeMissingChunk('chunk-left' as ChunkID)];
		dl = new Downloader('/tmp/dl', new DialingNetwork() as never, ds as never, 'net-001');
		await dl.initFromManifest(makeLISH());
		const seen: string[][] = [];
		(dl as any).chunkDownloader.run = async (): Promise<void> => {
			const manager = priv(dl!)['peerManager'] as { snapshot(): [string, unknown][]; closeAllAwait(reason: string): Promise<void> };
			seen.push(manager.snapshot().map(([peerID]) => peerID));
			await manager.closeAllAwait('end of run');
		};
		(dl as any).missingChunks = ds.getMissingChunks('');
		(dl as any).transitionTo('downloading', 'test', true);
		joined(dl, 'peer-first');
		(priv(dl)['turnedAway'] as Map<string, number>).set('peer-waiting', Date.now());
		await dl.doWork();
		await settle(50);
		expect(seen).toEqual([['peer-first'], ['peer-waiting']]);
	});

	it('does not redial a seeder of a lishnet we left while the download goes on through another', async () => {
		const s = await setup();
		dl = s.dl;
		(dl as any).seederHave.set('peer-left-net', { multiaddrs: [RELAYED], chunks: 'all' });

		lost(dl, 'peer-left-net');
		// Leaving the lishnet: the download keeps its other networks, the network layer suppresses the peer.
		dl.removeNetwork('net-001');
		s.net.dialSuppressed.add('peer-left-net');
		await settle(1300);

		expect(s.net.dials).toEqual([]);
		expect(peerManager(dl).has('peer-left-net')).toBe(false);
	});

	for (const viaHave of [true, false]) {
		it(`drops a reconnect ${viaHave ? 'by HAVE addresses' : 'by peer ID'} whose lishnet was left while the dial ran, connection included`, async () => {
			const s = await setup();
			dl = s.dl;
			if (viaHave) (dl as any).seederHave.set('peer-left-net', { multiaddrs: [RELAYED], chunks: 'all' });
			let release!: () => void;
			s.net.gate = new Promise(r => (release = r));

			lost(dl, 'peer-left-net');
			await settle(1100);
			s.net.dialSuppressed.add('peer-left-net');
			release();
			await settle(50);

			expect(peerManager(dl).has('peer-left-net')).toBe(false);
			expect(s.net.aborted).toBe(1);
			// The stream alone is not enough: the dial opened a connection to the peer as well.
			expect(s.net.hungUpIfLeft).toEqual(['peer-left-net']);
		});
	}

	it('does not let an older reconnect bring back a seeder dropped since', async () => {
		const s = await setup();
		dl = s.dl;

		lost(dl, 'peer-refused');
		// Before the timer fires the peer came back on its own, refused to serve and was dropped.
		(priv(dl)['peerManager'] as { remove(id: string, kind: string): void }).remove('peer-refused', 'drop');
		await settle(1300);

		expect(s.net.dials).toEqual([]);
		expect(peerManager(dl).has('peer-refused')).toBe(false);
	});

	for (const viaHave of [true, false]) {
		it(`drops a reconnect ${viaHave ? 'by HAVE addresses' : 'by peer ID'} that finishes after the download was stopped`, async () => {
			const s = await setup();
			dl = s.dl;
			if (viaHave) (dl as any).seederHave.set('peer-slow', { multiaddrs: [RELAYED], chunks: 'all' });
			let release!: () => void;
			s.net.gate = new Promise(r => (release = r));

			lost(dl, 'peer-slow');
			await settle(1100);
			expect(s.net.dials.length).toBe(1);
			dl.disable();
			release();
			await settle(50);

			expect(peerManager(dl).has('peer-slow')).toBe(false);
			expect(s.net.aborted).toBe(1);
		});
	}
});
