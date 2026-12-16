/**
 * A topic peer that went silent (its packets dropped, the connection not reset) holds a probe
 * until the request timeout. The probe used to ask the peers one after another, and a download
 * starts only once the probe round is over, so a new download with no peer waited ~37 s for a
 * holder that sat connected and idle the whole time (seen when playing during an outage).
 */
import { afterAll, expect, test } from 'bun:test';
import { encode as lpEncode } from 'it-length-prefixed';
import { pipelineDepth } from '../../../src/protocol/chunk-downloader.ts';
import { Downloader } from '../../../src/protocol/downloader.ts';
import { encode as codecEncode } from '../../../src/protocol/codec.ts';
import { DEFAULT_MAX_CHUNK_SIZE, DEFAULT_MAX_MESSAGE_SIZE, useNetworkSettings, type SettingsData } from '../../../src/settings.ts';
import type { IStoredLISH } from '@shared';

useNetworkSettings(
	() =>
		({
			maxDownloadSpeed: 0,
			maxUploadSpeed: 0,
			maxDownloadPeersPerLISH: 30,
			maxUploadPeersPerLISH: 30,
			maxMessageSize: DEFAULT_MAX_MESSAGE_SIZE,
			maxChunkSize: DEFAULT_MAX_CHUNK_SIZE,
		}) as SettingsData['network']
);
// This reader stays set for the whole process; take it away so that later test files start from the defaults.
afterAll(() => useNetworkSettings(null));
const priv = (o: unknown): Record<string, any> => o as unknown as Record<string, any>;

const manifest = (): IStoredLISH => ({ id: 'test-silent-lish', created: new Date().toISOString(), chunkSize: 1024, checksumAlgo: 'sha256', files: [{ path: 'a.bin', size: 1024, checksums: ['h1'] }] }) as IStoredLISH;

/** Answers any request with the manifest. */
function answeringStream(): any {
	const frame = lpEncode.single(codecEncode({ manifest: manifest() })).subarray();
	async function* source() {
		yield frame;
	}
	return { status: 'open', send() {}, close: async () => {}, abort() {}, [Symbol.asyncIterator]: source };
}

/** Takes the request and never answers, until it is aborted. */
function silentStream(): any {
	const aborted = Promise.withResolvers<void>();
	async function* source() {
		await aborted.promise;
	}
	return { status: 'open', send() {}, close: async () => aborted.resolve(), abort: () => aborted.resolve(), [Symbol.asyncIterator]: source };
}

class ProbeNetwork {
	silentDials = 0;
	subscribe(): void {}
	unsubscribeHandler(): void {}
	async broadcast(): Promise<void> {}
	getTopicPeers(): string[] {
		// The silent one first: asked one after another, it held up the other.
		return ['peer-silent-0001', 'peer-answer-0002'];
	}
	async dialProtocolByPeerId(peerID: string): Promise<{ stream: unknown; connectionType: string }> {
		if (peerID === 'peer-silent-0001') this.silentDials++;
		return { stream: peerID === 'peer-silent-0001' ? silentStream() : answeringStream(), connectionType: 'direct' };
	}
	isRunning(): boolean {
		return true;
	}
	isDialSuppressed(): boolean {
		return false;
	}
}

test('a silent topic peer does not hold up the next one, and the download starts with the first found', async () => {
	const ds = { getMissingChunks: () => [], getAllChunkCount: () => 2, add: () => {}, isChunkDownloaded: () => false, getNamedPublisher: (): null => null, getPublisher: (): null => null };
	const network = new ProbeNetwork();
	const dl = new Downloader('/tmp/dl-probe-silent', network as never, ds as never, 'net-001');
	priv(dl)['lishID'] = 'test-silent-lish';
	priv(dl)['state'] = 'downloading';
	priv(dl)['needsManifest'] = false;
	priv(dl)['lish'] = { id: 'test-silent-lish', chunkSize: 1024, files: [] };
	let started = 0;
	priv(dl)['doWork'] = async (): Promise<void> => void started++;

	const probe = priv(dl)['probeTopicPeers']();
	for (let i = 0; i < 100 && !priv(dl)['peerManager'].has('peer-answer-0002'); i++) await Bun.sleep(10);

	expect(priv(dl)['peerManager'].has('peer-answer-0002')).toBe(true);
	expect(started).toBe(1);
	// Another reader asks again while the first probe still waits on the same connection.
	const peer = 'peer-silent-0001';
	const repeat = priv(dl)['probeTopicPeers']();
	try {
		expect(network.silentDials).toBe(1);
		expect(pipelineDepth(1024, peer)).toBe(1);
		expect(pipelineDepth(1024, 'another-peer')).toBeGreaterThan(1);
	} finally {
		priv(dl)['abortController'].abort();
		await Promise.all([probe, repeat]);
	}
	expect(pipelineDepth(1024, peer)).toBeGreaterThan(1);
});

test('pausing a silent probe releases the connection window for other downloads from that peer', async () => {
	const network = new ProbeNetwork();
	const peer = 'peer-silent-0001';
	network.getTopicPeers = () => [peer];
	const dl = new Downloader('/tmp', network as never, {} as never, 'net-001');
	const state = priv(dl);
	state['lishID'] = 'test-silent-lish';
	state['state'] = 'downloading';
	state['needsManifest'] = false;
	const probe = state['probeTopicPeers']();
	try {
		await Bun.sleep(10);
		expect(network.silentDials).toBe(1);
		expect(pipelineDepth(1024, peer)).toBe(1);
		dl.disable();
		await Promise.race([probe, Bun.sleep(250)]);
		expect(pipelineDepth(1024, peer)).toBeGreaterThan(1);
		expect(state['peerManager'].isDropped(peer)).toBe(false);
	} finally {
		state['abortController'].abort();
		await probe;
	}
});
