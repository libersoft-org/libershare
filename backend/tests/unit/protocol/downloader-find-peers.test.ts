import { describe, expect, it } from 'bun:test';
import { Downloader } from '../../../src/protocol/downloader.ts';
import { PeerManager } from '../../../src/protocol/peer-manager.ts';
import { BLOCKED_CHUNK_SECOND_ASK_MS } from '../../../src/protocol/constants.ts';

/** A bare downloader with `peers` connected peers that counts its discovery rounds. */
function makeDownloader(peers: number): { dl: Downloader; rounds: () => number } {
	const dl = Object.create(Downloader.prototype) as Downloader;
	let rounds = 0;
	(dl as any).peerManager = { size: () => peers };
	(dl as any).lastStuckSearch = 0;
	(dl as any).triggerPeerDiscovery = () => void rounds++;
	return { dl, rounds: () => rounds };
}

// A reader waits on a peer that went silent while another holder is idle in the lishnet. The
// download had a peer, so a waiting reader's call did nothing, and the other holder joined only
// with the next discovery round (seen once: 9.8 s for the first chunk of a new session).
describe('Downloader.findPeersNow', () => {
	it('only an explicit search retries a dropped source, and never a banned one', () => {
		const peers = new PeerManager();
		peers.remove('offline', 'drop');
		peers.remove('banned', 'ban');
		const dl: Downloader = Object.assign(Object.create(Downloader.prototype), {
			peerManager: peers,
			lishID: 'waiting',
			state: 'downloading',
			runPeerDiscoveryCycle: async () => {},
		});
		dl.findPeersNow(true);
		expect(peers.isDropped('offline')).toBe(true);
		dl.triggerPeerDiscovery();
		expect(peers.isDropped('offline')).toBe(false);
		expect(peers.isBanned('banned')).toBe(true);
	});

	it('looks for peers when it has none', () => {
		const t = makeDownloader(0);
		t.dl.findPeersNow();
		expect(t.rounds()).toBe(1);
	});

	it('with peers, looks for more only for a stuck reader, and not more often than the second ask', () => {
		const t = makeDownloader(1);
		t.dl.findPeersNow();
		expect(t.rounds()).toBe(0);
		t.dl.findPeersNow(true);
		t.dl.findPeersNow(true);
		expect(t.rounds()).toBe(1);
		(t.dl as any).lastStuckSearch = Date.now() - BLOCKED_CHUNK_SECOND_ASK_MS;
		t.dl.findPeersNow(true);
		expect(t.rounds()).toBe(2);
	});
});
