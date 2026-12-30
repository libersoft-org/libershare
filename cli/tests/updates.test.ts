import { afterAll, expect, spyOn, test } from 'bun:test';
import { join } from 'node:path';
import { API } from '@shared';
import { checkForUpdates } from '@shared/watch-updates.ts';
import { APIClient } from '../api-client';
import { printUpdateStatus } from '../updates';

const requests: string[] = [];
const status = { available: true, enabled: false, state: 'ok', revision: 1, checkedAt: '2026-12-17T22:00:00Z', latestVersion: '1.10.0', serverVersion: '1.9.9' };
const server = Bun.serve({
	port: 0,
	hostname: '127.0.0.1',
	fetch(req, s) {
		if (!s.upgrade(req)) return new Response('Expected WebSocket', { status: 400 });
	},
	websocket: {
		message(ws, data) {
			const { id, method } = JSON.parse(String(data));
			requests.push(method);
			if (method === 'system.updateCheck') setTimeout(() => ws.send(JSON.stringify({ id, result: status })), 150);
			else if (method === 'lishnets.list') ws.send(JSON.stringify({ id, result: [] }));
		},
	},
});
afterAll(() => {
	void server.stop(true);
});
const url = 'ws://127.0.0.1:' + server.port;

test('a late check and an unanswered subscription release their pending requests and leave the socket usable', async () => {
	const client = new APIClient(url);
	try {
		await client.connect();
		const api = new API(client);
		await expect(checkForUpdates(api, 40)).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
		await expect(api.call('events.subscribe', { events: ['system:updateStatus'] }, 40)).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
		await Bun.sleep(175);
		expect(client['pending'].size).toBe(0);
		expect(await api.call('lishnets.list', {}, 500)).toEqual([]);
	} finally {
		client.close();
	}
});

test('a manual check leaves the limit to the client, and the client gives an unanswered one up completely', async () => {
	const silent = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req, s) => (s.upgrade(req) ? undefined : new Response('Expected WebSocket', { status: 400 })), websocket: { message() {} } });
	const client = new APIClient('ws://127.0.0.1:' + silent.port);
	const wait = globalThis.setTimeout;
	const limits: number[] = [];
	const printed: string[] = [];
	const log = spyOn(console, 'log').mockImplementation((...parts) => void printed.push(parts.join(' ')));
	try {
		await client.connect();
		const call = spyOn(client, 'call');
		const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms: number) => (limits.push(ms), wait(run, Math.min(ms, 20)))) as any);
		try {
			await printUpdateStatus(new API(client));
		} finally {
			timer.mockRestore();
		}
		expect(call.mock.calls[0]).toEqual(['system.updateCheck', {}, undefined]);
		expect(limits.filter(ms => ms >= 20000).length).toBe(1);
		expect(client['pending'].size).toBe(0);
		expect(printed.at(-1)).toBe('Update information unavailable.');
	} finally {
		client.close();
		await silent.stop(true);
		log.mockRestore();
	}
});

async function piped(command: string, marker: string) {
	requests.length = 0;
	const proc = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'cli.ts'), '--url', url], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
	const timer = setTimeout(() => proc.kill(), 10000);
	const err = new Response(proc.stderr).text();
	const decoder = new TextDecoder();
	let out = '';
	let done = false;
	try {
		proc.stdin.write(command + '\n');
		for await (const chunk of proc.stdout) {
			out += decoder.decode(chunk, { stream: true });
			if (!done && out.includes(marker)) {
				done = true;
				proc.stdin.write('quit\n');
				proc.stdin.end();
			}
		}
		expect(await proc.exited).toBe(0);
		expect(await err).toBe('');
		expect(out).toContain(marker);
		expect(out).toContain('Bye!');
		expect(requests).toEqual([command === 'update.check' ? 'system.updateCheck' : command]);
		return out;
	} finally {
		clearTimeout(timer);
		if (proc.exitCode === null) proc.kill();
	}
}

test('piped commands never subscribe, only an explicit check asks for release information', async () => {
	const list = await piped('lishnets.list', '(none)');
	expect(list).not.toContain('version:');
	const result = await piped('update.check', 'Latest release: 1.10.0');
	expect(result).toContain('CLI version:');
	expect(result).toContain('Server version: 1.9.9');
	expect(result).toContain('/releases/tag/v1.10.0');
}, 25000);

test.skipIf(process.platform === 'win32')(
	'a notice waits until the user finishes the command being typed',
	async () => {
		let answer = (): void => {};
		const busy = Bun.serve({
			port: 0,
			hostname: '127.0.0.1',
			fetch: (req, s) => (s.upgrade(req) ? undefined : new Response('Expected WebSocket', { status: 400 })),
			websocket: {
				message(ws, data) {
					const { id, method } = JSON.parse(String(data));
					const reply = (result: unknown): unknown => ws.send(JSON.stringify({ id, result }));
					if (method === 'system.updateStatus') answer = () => reply({ ...status, enabled: true });
					else reply(method === 'lishnets.list' ? [] : true);
				},
			},
		});
		const decoder = new TextDecoder();
		let out = '';
		const seen = async (text: string): Promise<void> => {
			while (!out.includes(text)) await Bun.sleep(10);
		};
		const proc = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'cli.ts'), '--url', 'ws://127.0.0.1:' + busy.port], {
			terminal: { cols: 200, rows: 24, data: (_terminal, data) => void (out += decoder.decode(data, { stream: true })) },
		});
		try {
			await seen('Type "help"');
			proc.terminal!.write('lishnets.li');
			await seen('lishnets.li');
			answer();
			await Bun.sleep(400);
			expect(out).not.toContain('New version');
			proc.terminal!.write('st\r');
			await seen('(none)');
			await seen('New version for the server: 1.9.9 → 1.10.0');
			expect(out).toContain('lishnets.list');
		} finally {
			proc.kill();
			await proc.exited;
			await busy.stop(true);
		}
	},
	15000
);
