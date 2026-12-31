import { afterAll, beforeAll, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initSettingsHandlers } from '../../../src/api/settings.ts';
import { downloadLimiter } from '../../../src/protocol/speed-limiter.ts';
import { Settings } from '../../../src/settings.ts';

let dir: string;
let settings: Settings;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'lish-settings-addresses-'));
	settings = await Settings.create(dir);
});

afterAll(async () => {
	// The imports set the limit of the whole process.
	downloadLimiter.setLimit(0);
	await settings.flush();
	await rm(dir, { recursive: true, force: true });
});

for (const [path, value] of [
	['network.announceAddresses', ['203.0.113.5']],
	['network.announceAddresses', ['/ip4/203.0.113.5/tcp/9090', 7]],
	['network.announceAddresses', '/ip4/203.0.113.5/tcp/9090'],
	['network.announceAddresses', [null]],
	['network.announceAddresses', {}],
	['network.announceAddresses', ['']],
	['network.announceAddresses', ['/']],
	['network.announceAddresses', ['/ip4/203.0.113.5/tcp/9090/p2p/PEER_ID']],
	['network.incomingPort', 99999],
	['network.incomingPort', -1],
	['network.incomingPort', 80.5],
	['network.incomingPort', null],
] as const) {
	it(`does not save ${path} = ${JSON.stringify(value)}, which no node can be built from`, async () => {
		const before = settings.get(path);
		await expect(settings.set(path, value)).rejects.toMatchObject({ code: 'INVALID_INPUT_TYPE' });
		expect(settings.get(path)).toEqual(before);
	});
}

for (const [path, value] of [
	['network.maxUploadSpeed', -5],
	['network.maxDownloadPeersPerLISH', -1],
	['network.maxDownloadSpeed', '-1'],
	['network.maxDownloadSpeed', null],
	['network.allowRelay', 'false'],
	['network.mdnsInterval', '999'],
	['network.mdnsInterval', 0],
	['network.mdnsInterval', 999],
	['network.mdnsInterval', 2_147_483_648],
	['network.maxChunkSize', 1.5],
	['network.maxMessageSize', 1e9 + 0.5],
	['network.chunkWindowBytes', 1.5],
	['network.chunkInflightBudgetBytes', 1e9 + 0.5],
	['network.peerExchange.enabled', 'false'],
	['network.peerExchange.acceptPXThreshold', '2'],
	['network.peerExchange.trustedPeerIds', 'peer'],
	['network.peerExchange', { enabled: 'false' }],
	['network.peerExchange', null],
	['network.primaryInterface', {}],
	['network', null],
	['network', 'text'],
	['network', []],
] as const) {
	it(`does not save ${path} = ${JSON.stringify(value)}, which is no limit, interval or flag`, async () => {
		const before = settings.get(path);
		await expect(settings.set(path, value)).rejects.toMatchObject({ code: 'INVALID_INPUT_TYPE' });
		expect(settings.get(path)).toEqual(before);
	});
}

for (const [path, value] of [
	['network.incomingPort', 65536],
	['network.maxUploadSpeed', -5],
	['network.maxUploadSpeed', '-1'],
	['network.mdnsInterval', 999],
	['network.mdnsInterval', '999'],
	['network.chunkWindowBytes', -1],
	['network.chunkWindowBytes', 1.5],
	['network.chunkInflightBudgetBytes', 1e9 + 0.5],
	['network.maxChunkSize', 1.5],
	['network.maxMessageSize', 1e9 + 0.5],
	['network.peerExchange.enabled', 'false'],
	['network.peerExchange.acceptPXThreshold', '2'],
	['network.peerExchange.trustedPeerIds', [7]],
	['network.announceAddresses', ['203.0.113.5']],
] as const) {
	it(`an import leaves out ${path} = ${JSON.stringify(value)}, says so and saves the rest`, async () => {
		const before = structuredClone(settings.get(path));
		const speed = settings.get('network.maxDownloadSpeed') + 1;
		expect(
			await settings.setMany([
				{ path, value },
				{ path: 'network.maxDownloadSpeed', value: speed },
			])
		).toEqual({ applied: 1, skipped: [path] });
		expect(settings.get(path)).toEqual(before);
		expect(settings.get('network.maxDownloadSpeed')).toBe(speed);
	});
}

for (const [name, value] of [
	['incomingPort', {}],
	['incomingPort', { number: 9090 }],
	['announceAddresses', { first: '/ip4/203.0.113.5/tcp/9090', second: '/ip4/203.0.113.6/tcp/9090' }],
	['primaryInterface', { name: 'eth0' }],
	['allowRelay', {}],
	['peerExchange', { trustedPeerIds: { first: 'peer' } }],
] as const) {
	it(`an import names the setting that takes no group: ${name} = ${JSON.stringify(value)}`, async () => {
		const before = structuredClone(settings.get('network'));
		const maxDownloadSpeed = before.maxDownloadSpeed + 1;
		const { applyImported } = initSettingsHandlers(settings);
		expect(await applyImported({ data: { network: { [name]: value, maxDownloadSpeed } } })).toEqual({ applied: 1, skipped: [name === 'peerExchange' ? 'network.peerExchange.trustedPeerIds' : `network.${name}`] });
		expect(settings.get('network')).toEqual({ ...before, maxDownloadSpeed });
	});
}

for (const path of ['network.toString', 'network.peerExchange.toString']) {
	it(`an import leaves out ${path}, a name every object answers to, and saves the rest`, async () => {
		const speed = settings.get('network.maxDownloadSpeed') + 1;
		expect(
			await settings.setMany([
				{ path, value: -5 },
				{ path: 'network.maxDownloadSpeed', value: speed },
			])
		).toEqual({ applied: 1, skipped: [path] });
		expect(settings.get('network.maxDownloadSpeed')).toBe(speed);
	});
}

for (const value of [null, 'text', 5, []]) {
	it(`an import with network = ${JSON.stringify(value)} keeps every network value and saves the rest`, async () => {
		const before = structuredClone(settings.get('network'));
		const path = join(dir, 'lish', String(value));
		expect(
			await settings.setMany([
				{ path: 'network', value },
				{ path: 'storage.lishPath', value: path },
			])
		).toEqual({ applied: 1, skipped: ['network'] });
		expect(settings.get('network')).toEqual(before);
		expect(settings.get('storage.lishPath')).toBe(path);
	});
}

it('an import counts no address as saved when it leaves out the list it belongs to', async () => {
	const { applyImported } = initSettingsHandlers(settings);
	expect(await applyImported({ data: { network: { 'announceAddresses.0': '203.0.113.5' } } })).toEqual({ applied: 0, skipped: ['network.announceAddresses'] });
	expect(settings.get('network.announceAddresses')).toEqual([]);
});

it('saves the other values of a group of which one is left out', async () => {
	expect(
		await settings.setMany([
			{ path: 'network.peerExchange.enabled', value: 'false' },
			{ path: 'network.peerExchange.acceptPXThreshold', value: 7 },
			{ path: 'network.peerExchange.trustedPeerIds', value: ['peer'] },
		])
	).toEqual({ applied: 2, skipped: ['network.peerExchange.enabled'] });
	expect(settings.get('network.peerExchange')).toMatchObject({ enabled: true, acceptPXThreshold: 7, trustedPeerIds: ['peer'] });
});

it('saves the smallest limit and interval', async () => {
	await settings.set('network.maxUploadSpeed', 0);
	await settings.set('network.mdnsInterval', 1000);
	expect(settings.get('network.mdnsInterval')).toBe(1000);
});

it('saves addresses and ports a node can be built from', async () => {
	await settings.set('network.announceAddresses', ['/ip4/203.0.113.5/tcp/9090', '/dns4/example.org/tcp/9090']);
	await settings.set('network.incomingPort', 0);
	await settings.set('network.incomingPort', 65535);
	expect(settings.get('network.announceAddresses')).toHaveLength(2);
	expect(settings.get('network.incomingPort')).toBe(65535);
});
