import { expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Failure, standIn, toolCommand } from './stand-in.ts';

/** The `node`, `settings` and `call` commands: what each asks the backend for and what it prints. */

const server = standIn();
const PEER = '/ip4/192.0.2.10/tcp/9090/p2p/QmYyQSo1c1Ym7orWxLYvCrM2EmxFTANf8wXmmE7DWjhx5N';

it('node info shows the peer ID and the addresses of the node', async () => {
	server.answer({ 'lishnets.getNodeInfo': { peerID: '12D3KooWNode', addresses: ['/ip4/192.0.2.1/tcp/9090', '/ip4/198.51.100.7/tcp/9090'] } });
	const { code, out } = await server.run('node', 'info');
	expect(out.trimEnd().split('\n')).toEqual(['Peer ID:   12D3KooWNode', 'Addresses: /ip4/192.0.2.1/tcp/9090', '           /ip4/198.51.100.7/tcp/9090']);
	expect(code).toBe(0);
});

it('node info fails when the node is not running', async () => {
	server.answer({ 'lishnets.getNodeInfo': null });
	const { code, err } = await server.run('node', 'info');
	expect(err.trim()).toBe('Error: The node is not running');
	expect(code).toBe(1);
});

it('node connect has the node dial an address', async () => {
	server.answer({ 'lishnets.connect': { success: true } });
	const { code, out } = await server.run('node', 'connect', PEER);
	expect(server.sent('lishnets.connect')[0]!.params).toEqual({ multiaddr: PEER });
	expect(out.trim()).toBe(`Connected: ${PEER}`);
	expect(code).toBe(0);
});

it('node connect says so when the shell turned the address into a path, and asks the backend for nothing', async () => {
	const { code, out, err } = await server.run('node', 'connect', `C:/Program Files/Git${PEER}`);
	expect(code).toBe(1);
	expect(out).toBe('');
	expect(err).toContain('MSYS_NO_PATHCONV=1');
	expect(server.sent('lishnets.connect')).toEqual([]);
});

it('node connect fails when the node did not connect', async () => {
	server.answer({ 'lishnets.connect': { success: false } });
	const { code, out, err } = await server.run('node', 'connect', PEER);
	expect(err.trim()).toBe(`Error: The backend did not connect to ${PEER}`);
	expect(out).toBe('');
	expect(code).toBe(1);
});

it('settings list prints every setting on a line with its path', async () => {
	server.answer({ 'settings.list': { storage: { downloadPath: '/data/finished' }, network: { maxUploadSpeed: 0, autoStartSharing: true, announceAddresses: ['/ip4/192.0.2.1/tcp/9090'], relay: {} } } });
	const { code, out } = await server.run('settings', 'list');
	expect(out.trimEnd().split('\n')).toEqual(['storage.downloadPath = "/data/finished"', 'network.maxUploadSpeed = 0', 'network.autoStartSharing = true', 'network.announceAddresses = ["/ip4/192.0.2.1/tcp/9090"]', 'network.relay = {}']);
	expect(code).toBe(0);
});

/** A backend that keeps these settings, and reads a path in them as the real one does; `store` is what it makes of a value it is told to save. */
function keepSettings(settings: Record<string, unknown>, store: (value: unknown) => unknown = value => value, saved: unknown = true): void {
	const read = (path: string): any => path.split('.').reduce((value: any, key) => value?.[key], settings);
	server.answer({
		'settings.list': () => settings as never,
		'settings.get': (params: any) => read(params.path) as never,
		'settings.set': (params: any) => {
			const dot = params.path.lastIndexOf('.');
			read(params.path.slice(0, dot))[params.path.slice(dot + 1)] = store(params.value);
			return saved as never;
		},
	});
}

it('settings get prints one value, text as it is and the rest as JSON', async () => {
	keepSettings({ storage: { downloadPath: '/data/finished' }, network: { maxUploadSpeed: 0 } });
	expect((await server.run('settings', 'get', 'storage.downloadPath')).out).toBe('/data/finished\n');
	expect((await server.run('settings', 'get', 'storage.downloadPath', '--json')).out).toBe('"/data/finished"\n');
	expect(JSON.parse((await server.run('settings', 'get', 'network')).out)).toEqual({ maxUploadSpeed: 0 });
	expect(server.sent('settings.get')[0]!.params).toEqual({ path: 'storage.downloadPath' });
	const missing = await server.run('settings', 'get', 'storage.nothing');
	expect(missing.err.trim()).toBe('Error: No setting storage.nothing');
	expect(missing.code).toBe(1);
});

it('settings set refuses a name, a kind of value or a group the backend would take without a word', async () => {
	keepSettings({ network: { maxUploadSpeed: 0 }, storage: { downloadPath: '/data' } });
	const cases = [
		['network.maxUplodSpeed', '512', 'Error: No setting network.maxUplodSpeed'],
		['network.maxUploadSpeed', '512KB', 'Error: network.maxUploadSpeed takes a number, not text'],
		['storage', '/data', 'Error: storage is a group of settings; change one of them, such as storage.downloadPath'],
	] as const;
	for (const [path, value, message] of cases) {
		const { code, err } = await server.run('settings', 'set', path, value);
		expect(err.trim()).toBe(message);
		expect(code).toBe(1);
	}
	expect(server.sent('settings.set')).toEqual([]);
});

it('settings know only what a group or a list holds', async () => {
	keepSettings({ network: { maxUploadSpeed: 0 }, storage: { downloadPath: '/data' } });
	for (const path of ['storage.downloadPath.length', 'storage.downloadPath.0', 'network.constructor.name', 'constructor.name', 'constructor', '__proto__']) {
		for (const args of [
			['get', path],
			['set', path, '5'],
		]) {
			const { code, err } = await server.run('settings', ...args);
			expect(err.trim()).toBe(`Error: No setting ${path}`);
			expect(code).toBe(1);
		}
	}
	expect(server.sent('settings.set')).toEqual([]);
	expect(JSON.parse((await server.run('settings', 'get', 'storage')).out)).toEqual({ downloadPath: '/data' });
});

it('settings take the items of a list, not its length', async () => {
	keepSettings({ network: { peers: ['a', 'b'] } });
	for (const args of [
		['set', 'network.peers.length', '1'],
		['get', 'network.peers.length'],
	]) {
		const { code, err } = await server.run('settings', ...args);
		expect(err.trim()).toBe('Error: No setting network.peers.length');
		expect(code).toBe(1);
	}
	expect(server.sent('settings.set')).toEqual([]);
	expect((await server.run('settings', 'set', 'network.peers.0', 'c')).out.trim()).toBe('network.peers.0 = "c"');
});

it('settings set prints what the backend stored, also when it could not apply it', async () => {
	keepSettings({ network: { maxMessageSize: 5 } }, () => 1000);
	expect((await server.run('settings', 'set', 'network.maxMessageSize', '10')).out.trim()).toBe('network.maxMessageSize = 1000');
	keepSettings({ network: { incomingPort: 9090 } }, value => value, new Failure('NETWORK_PORT_IN_USE', '9191'));
	const { code, err } = await server.run('settings', 'set', 'network.incomingPort', '9191');
	expect(err.trim()).toBe('Error: Saved, but not applied: network.incomingPort = 9191: NETWORK_PORT_IN_USE: 9191');
	expect(code).toBe(1);
});

it('--json keeps the token out of every answer and stays JSON', async () => {
	const token = 'secret"token-5f3a91';
	server.answer({ 'lishs.list': { items: [{ id: 'x', errorDetail: `"ws://127.0.0.1/?token=abc" and ${token}` }] } });
	for (const args of [
		['call', 'lishs.list'],
		['lish', 'list', '--json'],
	]) {
		const { out } = await server.runWith({ env: { LISH_TOKEN: token } }, ...args);
		expect(JSON.parse(out).items[0].errorDetail).toBe('"ws://127.0.0.1/?token=***" and ***');
	}
	// A short token also occurs in numbers and IDs, which have to stay usable.
	server.answer({ 'lishs.list': { items: [{ id: 'ab1234cd', totalSize: 1234567 }] } });
	expect(JSON.parse((await server.runWith({ env: { LISH_TOKEN: '1234' } }, 'call', 'lishs.list')).out)).toEqual({ items: [{ id: 'ab1234cd', totalSize: 1234567 }] });
});

it('settings set reads the value as JSON, and as text when it is not JSON', async () => {
	keepSettings({ storage: { downloadPath: '/data' }, network: { maxUploadSpeed: 0, autoStartSharing: true, announceAddresses: [] }, ui: { name: '' } });
	const { code, out } = await server.run('settings', 'set', 'storage.downloadPath', '/data/finished');
	await server.run('settings', 'set', 'network.maxUploadSpeed', '100');
	await server.run('settings', 'set', 'network.autoStartSharing', 'false');
	await server.run('settings', 'set', 'network.announceAddresses', '["/ip4/192.0.2.1/tcp/9090"]');
	await server.run('settings', 'set', 'ui.name', '"100"');
	expect(server.sent('settings.set').map(request => request.params)).toEqual([
		{ path: 'storage.downloadPath', value: '/data/finished' },
		{ path: 'network.maxUploadSpeed', value: 100 },
		{ path: 'network.autoStartSharing', value: false },
		{ path: 'network.announceAddresses', value: ['/ip4/192.0.2.1/tcp/9090'] },
		{ path: 'ui.name', value: '100' },
	]);
	expect(out.trim()).toBe('storage.downloadPath = "/data/finished"');
	expect(code).toBe(0);
});

it('settings set fails when the backend did not save the value', async () => {
	keepSettings({ storage: { downloadPath: '/data' } }, value => value, false);
	const { code, err } = await server.run('settings', 'set', 'storage.downloadPath', '/data');
	expect(err.trim()).toBe('Error: The backend did not save storage.downloadPath');
	expect(code).toBe(1);
});

it('call sends any method with its parameters and prints the answer as JSON', async () => {
	server.answer({ 'lishs.get': params => ({ asked: params }), 'lishs.list': { items: [] } });
	const withParams = await server.run('call', 'lishs.get', '{"lishID":"abc"}');
	expect(JSON.parse(withParams.out)).toEqual({ asked: { lishID: 'abc' } });
	expect(withParams.code).toBe(0);
	const bare = await server.run('call', 'lishs.list');
	expect(JSON.parse(bare.out)).toEqual({ items: [] });
	expect(server.sent('lishs.list')[0]!.params).toBeUndefined();
});

it('call prints null for an answer that carries nothing', async () => {
	server.answer({ 'lishs.stopCreate': undefined });
	expect((await server.run('call', 'lishs.stopCreate')).out).toBe('null\n');
});

it('call refuses parameters that are not a JSON object, before it connects', async () => {
	for (const params of ['{lishID: abc}', '[1]', '"text"', '5', 'null']) {
		const { code, err } = await server.run('call', 'lishs.get', params);
		expect(err + params).toContain(process.platform === 'win32' ? 'Error: The parameters must be a JSON object, such as {"lishID":"..."}; the help shows how its quotes are typed' : 'Error: The parameters must be a JSON object, such as \'{"lishID":"..."}\'');
		expect(code).toBe(1);
	}
	expect(server.handshakes).toHaveLength(0);
});

it.skipIf(process.platform !== 'win32')(
	'the JSON the help shows for a shell of Windows reaches the backend from that shell',
	async () => {
		server.answer({ 'lishs.get': null });
		const help = (await server.run('call', '--help')).out;
		const dir = mkdtempSync(join(tmpdir(), 'lish-shell-'));
		const tool = toolCommand(process.env);
		try {
			for (const [shell, file, line, command] of [
				['cmd', 'call.cmd', (typed: string) => `@${tool.map(part => `"${part}"`).join(' ')} --url ${server.url} call lishs.get ${typed}\r\n`, ['cmd', '/d', '/c']],
				['Windows PowerShell', 'call.ps1', (typed: string) => `& ${tool.map(part => `'${part}'`).join(' ')} --url ${server.url} call lishs.get ${typed}\r\n`, ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File']],
			] as const) {
				const typed = help
					.split(/\r?\n/)
					.find(row => row.startsWith(`  ${shell}  `))!
					.slice(shell.length + 2)
					.trim();
				writeFileSync(join(dir, file), line(typed) + line(typed.replace('value', 'two words')));
				await Bun.spawn([...command, join(dir, file)], { stdout: 'ignore', stderr: 'ignore', stdin: 'ignore' }).exited;
			}
		} finally {
			rmSync(dir, { recursive: true });
		}
		expect(server.sent('lishs.get').map(({ params }) => params)).toEqual([{ name: 'value' }, { name: 'two words' }, { name: 'value' }, { name: 'two words' }]);
	},
	30_000
);

it('call reports an error of the backend and fails', async () => {
	server.answer({ 'nothing.here': new Failure('UNKNOWN_METHOD', 'nothing.here') });
	const { code, out, err } = await server.run('call', 'nothing.here');
	expect(err.trim()).toBe('Error: UNKNOWN_METHOD: nothing.here');
	expect(out).toBe('');
	expect(code).toBe(1);
});

it('settings set takes a negative number as the value, not as an option', async () => {
	keepSettings({ network: { maxUploadSpeed: 0 } });
	const { code } = await server.run('settings', 'set', 'network.maxUploadSpeed', '-1');
	expect(server.sent('settings.set')[0]!.params).toEqual({ path: 'network.maxUploadSpeed', value: -1 });
	expect(code).toBe(0);
});

it('settings get prints a setting that holds null, and fails only for one that is not there', async () => {
	keepSettings({ ui: { theme: null } });
	const empty = await server.run('settings', 'get', 'ui.theme');
	expect(empty.out).toBe('null\n');
	expect(empty.code).toBe(0);
	expect((await server.run('settings', 'get', 'ui.nothing')).err.trim()).toBe('Error: No setting ui.nothing');
});

it('settings set refuses a number too large to be stored', async () => {
	server.answer({ 'settings.get': 0 });
	const { code, err } = await server.run('settings', 'set', 'network.maxUploadSpeed', '1e999');
	expect(err).toContain('Error: 1e999 is too large a number');
	expect(server.sent('settings.set')).toHaveLength(0);
	expect(code).toBe(1);
});
