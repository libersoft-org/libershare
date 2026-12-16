import { describe, it, expect } from 'bun:test';
import { Downloader } from '../../../src/protocol/downloader.ts';
import { PeerManager } from '../../../src/protocol/peer-manager.ts';
import type { ChunkID } from '@shared';
import { MockNetwork } from '../helpers/mock-network.ts';
import { MockDataServer, MockLISHClient, makeLISH, makeMissingChunk, priv } from './downloader-test-helpers.ts';

describe('PeerManager.waitForPeer', () => {
	it('resolves at once when a peer is already connected', async () => {
		const peers = new PeerManager();
		peers.tryAdd('peer-a', new MockLISHClient() as never, 'DIRECT' as never);
		const started = Date.now();
		await peers.waitForPeer(5000);
		expect(Date.now() - started).toBeLessThan(100);
	});

	it('resolves with the next peer, the timeout or the abort, whichever comes first', async () => {
		const peers = new PeerManager();
		let started = Date.now();
		setTimeout(() => peers.tryAdd('peer-a', new MockLISHClient() as never, 'DIRECT' as never), 20);
		await peers.waitForPeer(5000);
		expect(Date.now() - started).toBeLessThan(1000);

		const empty = new PeerManager();
		started = Date.now();
		await empty.waitForPeer(40);
		expect(Date.now() - started).toBeGreaterThanOrEqual(30);

		const abort = new AbortController();
		started = Date.now();
		setTimeout(() => abort.abort(), 20);
		await empty.waitForPeer(5000, abort.signal);
		expect(Date.now() - started).toBeLessThan(1000);
	});
});

describe('Downloader – start with no peer connected', () => {
	it('starts fetching when the first peer answers, not after the whole wait', async () => {
		const ds = new MockDataServer();
		const chunk = makeMissingChunk('chunk-a' as ChunkID);
		ds.missingChunks = [chunk];
		ds.allChunkCount = 1;
		const dl = new Downloader('/tmp/dl-first-peer', new MockNetwork() as never, ds as never, 'net-001');
		const lish = makeLISH();
		ds.storedLishs.set(lish.id, lish);
		await dl.initFromManifest(lish);
		const p = priv(dl);
		p['state'] = 'downloading';
		p['missingChunks'] = [chunk];
		let ranAfterMs = -1;
		const started = Date.now();
		p['chunkDownloader'] = {
			run: async (): Promise<void> => {
				ranAfterMs = Date.now() - started;
				ds.missingChunks = [];
			},
			resetRetryState: (): void => {},
		};
		p['fileAllocator'] = { findMissingFiles: async (): Promise<number[]> => [] };
		const peers = p['peerManager'] as PeerManager;
		setTimeout(() => peers.tryAdd('peer-a', new MockLISHClient() as never, 'DIRECT' as never), 30);
		await (p['doWorkInternal'] as () => Promise<void>).call(dl);
		expect(ranAfterMs).toBeGreaterThanOrEqual(0);
		expect(ranAfterMs).toBeLessThan(1000);
		await dl.destroy();
	});
});
