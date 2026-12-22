import { afterAll, beforeAll, expect, it } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Settings } from '../../../src/settings.ts';

let dir: string;
let settings: Settings;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), 'lish-settings-addresses-'));
	settings = await Settings.create(dir);
});

afterAll(async () => {
	await settings.flush();
	await rm(dir, { recursive: true, force: true });
});

for (const [path, value] of [
	['network.announceAddresses', ['203.0.113.5']],
	['network.announceAddresses', ['/ip4/203.0.113.5/tcp/9090', 7]],
	['network.announceAddresses', '/ip4/203.0.113.5/tcp/9090'],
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

it('saves addresses and ports a node can be built from', async () => {
	await settings.set('network.announceAddresses', ['/ip4/203.0.113.5/tcp/9090', '/dns4/example.org/tcp/9090']);
	await settings.set('network.incomingPort', 0);
	await settings.set('network.incomingPort', 65535);
	expect(settings.get('network.announceAddresses')).toHaveLength(2);
	expect(settings.get('network.incomingPort')).toBe(65535);
});
