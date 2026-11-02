import { afterAll, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * A lishnet switched off while the node was down never ran its leave, so its peers stayed in
 * the peer store and were redialled after the next start. Two real backends from source: A
 * joins B's lishnet, B goes away, A's node goes down through a failed restart, the lishnet is
 * switched off, A starts again — and B must be gone from A's datastore.
 */

const repo = resolve(import.meta.dir, '../../..');
const lan = Object.values(networkInterfaces())
	.flat()
	.find(a => a && a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'))!.address;
const TOKEN = crypto.randomUUID();
const processes: ReturnType<typeof Bun.spawn>[] = [];
const sockets = new Set<WebSocket>();
const roots = new Set<string>();
const blockers: Array<{ stop(close: boolean): void }> = [];
afterAll(async () => {
	for (const socket of sockets) socket.close();
	for (const blocker of blockers) blocker.stop(true);
	for (const proc of processes) {
		if (proc.exitCode === null) proc.kill();
		await Promise.race([proc.exited, Bun.sleep(5000)]);
		if (proc.exitCode === null) proc.kill(9);
		await proc.exited;
	}
	for (const root of roots) await rm(root, { recursive: true, force: true });
}, 30_000);
const free = (): number => {
	const s = Bun.listen({ hostname: '0.0.0.0', port: 0, socket: { data() {} } });
	const port = s.port;
	s.stop(true);
	return port;
};

/** A backend process; given `existingRoot` it starts over that node's data as it was left. */
function node(tag: string, apiPort: number, p2pPort: number, existingRoot?: string) {
	const root = existingRoot ?? mkdtempSync(join(tmpdir(), `lish-291-${tag}-`));
	if (!existingRoot) roots.add(root);
	const storage = (name: string): string => {
		const dir = join(root, 'storage', name);
		mkdirSync(dir, { recursive: true });
		return dir;
	};
	if (!existingRoot) writeFileSync(join(root, 'settings.json'), JSON.stringify({ storage: { downloadPath: storage('finished'), tempPath: storage('temp'), lishPath: storage('lish'), lishnetPath: storage('lishnet'), backupPath: storage('backup') }, network: { incomingPort: p2pPort, mdnsEnabled: false, upnpEnabled: false, allowRelay: false, useRelayClients: false, autoConnectNewNetworks: false, peerExchange: { enabled: false } } }));
	const proc = Bun.spawn([process.execPath, 'run', 'backend/src/app.ts', '--datadir', root, '--port', String(apiPort), '--host', '127.0.0.1', '--token', TOKEN], { cwd: repo, env: { ...process.env, MEMTRACE: '0', HEAP_TRIGGER: '0' } as Record<string, string>, stdout: 'pipe', stderr: 'pipe' });
	processes.push(proc);
	let log = '';
	const drain = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
		for await (const chunk of stream) log = (log + new TextDecoder().decode(chunk)).slice(-64 * 1024);
	};
	void drain(proc.stdout as ReadableStream<Uint8Array>);
	void drain(proc.stderr as ReadableStream<Uint8Array>);
	return { root, proc, log: () => log, apiPort, p2pPort };
}

async function client(apiPort: number) {
	const ws = new WebSocket(`ws://localhost:${apiPort}?token=${TOKEN}`);
	sockets.add(ws);
	await new Promise<void>((ok, fail) => {
		const timer = setTimeout(() => {
			ws.close();
			fail(new Error('WebSocket connection timeout'));
		}, 10_000);
		ws.onopen = () => {
			clearTimeout(timer);
			ok();
		};
		ws.onerror = () => {
			clearTimeout(timer);
			fail(new Error('WebSocket connection failed'));
		};
	});
	let n = 0;
	return {
		call: (method: string, params: Record<string, unknown> = {}): Promise<any> =>
			new Promise((resolve, reject) => {
				const id = `r${++n}`;
				const cleanup = (): void => {
					clearTimeout(timer);
					ws.removeEventListener('message', onMessage);
					ws.removeEventListener('close', onClose);
				};
				const onClose = (): void => {
					cleanup();
					reject(new Error('WebSocket closed during RPC'));
				};
				const timer = setTimeout(() => {
					cleanup();
					reject(new Error(`RPC ${method} timed out`));
				}, 30_000);
				const onMessage = (e: MessageEvent): void => {
					const msg = JSON.parse(String(e.data));
					if (msg.id === id) {
						cleanup();
						resolve(msg);
					}
				};
				ws.addEventListener('message', onMessage);
				ws.addEventListener('close', onClose);
				ws.send(JSON.stringify({ id, method, params }));
			}),
		close: () => ws.close(),
	};
}

async function ready(n: ReturnType<typeof node>): Promise<void> {
	for (let i = 0; i < 160 && !n.log().includes('WebSocket server listening') && n.proc.exitCode === null; i++) await Bun.sleep(250);
	if (!n.log().includes('WebSocket server listening')) throw new Error(`Backend did not start: ${n.log().slice(-2000)}`);
}

describe('peer cleanup across a process restart', () => {
	it('reports a saved import when its new port is occupied and retries after it is freed', async () => {
		const a = node('import-settings', free(), free());
		await ready(a);
		const ac = await client(a.apiPort);
		const peerID = (await ac.call('lishnets.getNodeInfo')).result.peerID;
		const taken = free();
		const blocker = Bun.listen({ hostname: '0.0.0.0', port: taken, socket: { data() {} } });
		blockers.push(blocker);
		const data = { network: { incomingPort: taken }, ui: { cursorSize: 'large' } };
		try {
			const failed = await ac.call('settings.applyImported', { data });
			expect(failed).toMatchObject({ error: 'SETTINGS_SAVED_NOT_APPLIED' });
			expect(JSON.parse(failed.errorDetail)).toMatchObject({ code: 'NETWORK_PORT_IN_USE', detail: String(taken) });
			expect(failed.result).toBeUndefined();
			expect((await ac.call('settings.list')).result).toMatchObject(data);
			expect(JSON.parse(readFileSync(join(a.root, 'settings.json'), 'utf8'))).toMatchObject(data);
			expect((await ac.call('lishnets.getNodeInfo')).result).toBeNull();
			blocker.stop(true);
			expect((await ac.call('settings.applyImported', { data })).result).toMatchObject({ applied: 2, skipped: [] });
			expect((await ac.call('lishnets.getNodeInfo')).result.peerID).toBe(peerID);
		} finally {
			ac.close();
			a.proc.kill();
			await a.proc.exited;
		}
	}, 120_000);

	it('retries a failed port change without restarting for unrelated settings', async () => {
		const a = node('settings', free(), free());
		await ready(a);
		const ac = await client(a.apiPort);
		const created = await ac.call('lishnets.create', { network: { name: 'Settings test', description: '', bootstrapPeers: [] }, enabled: true });
		expect(created.error).toBeUndefined();
		const networkID: string = created.result.networkID;
		const originalIdentity = (await ac.call('lishnets.getNodeInfo')).result.peerID;
		const starts = () => a.log().split('Node started').length - 1;
		const before = starts();
		expect(before).toBeGreaterThan(0);
		expect((await ac.call('settings.set', { path: 'network.maxDownloadSpeed', value: 64 })).error).toBeUndefined();
		expect(starts()).toBe(before);
		const taken = free();
		const blocker = Bun.listen({ hostname: '0.0.0.0', port: taken, socket: { data() {} } });
		blockers.push(blocker);
		expect((await ac.call('settings.set', { path: 'network.incomingPort', value: taken })).error).toBe('NETWORK_PORT_IN_USE');
		const deferred = await ac.call('lishnets.updateBootstrapPeers', { networkID, bootstrapPeers: [], detailed: true });
		expect(deferred.result).toMatchObject({ stored: true, applied: false });
		blocker.stop(true);
		expect((await ac.call('settings.set', { path: 'audio.volume', value: 37 })).error).toBeUndefined();
		expect(starts()).toBe(before);
		expect((await ac.call('settings.set', { path: 'network.incomingPort', value: taken })).error).toBeUndefined();
		const info = (await ac.call('lishnets.getNodeInfo')).result;
		expect(info.peerID).toBe(originalIdentity);
		expect(starts()).toBe(before + 1);
		expect((await ac.call('lishnets.setEnabled', { networkID, enabled: true })).result).toMatchObject({ applied: true, joined: true, transitioned: false });
		expect((await ac.call('settings.set', { path: 'network.incomingPort', value: taken })).error).toBeUndefined();
		expect(starts()).toBe(before + 1);
		ac.close();
		a.proc.kill();
		await a.proc.exited;
	}, 120_000);

	it('removes the peers of a lishnet whose leave never ran before the node starts again', async () => {
		const b = node('b', free(), free());
		await ready(b);
		const bc = await client(b.apiPort);
		// b founds the network; a joins it with b as its own, unsigned bootstrap peer.
		const { result: definition } = await bc.call('lishnets.create', { network: { name: 'live-291', description: '', bootstrapPeers: [] }, enabled: true });
		const NET: string = definition.networkID;
		const info = (await bc.call('lishnets.getNodeInfo')).result;
		expect(typeof info?.peerID).toBe('string');
		// The test chose this bound port; a public address may not be advertised until verified.
		const bootstrap = `/ip4/${lan}/tcp/${b.p2pPort}/p2p/${info.peerID}`;

		const a = node('a', free(), free());
		await ready(a);
		const ac = await client(a.apiPort);
		await ac.call('lishnets.add', { network: { ...definition, enabled: true, localBootstrapPeers: [bootstrap] } });
		let connected = 0;
		for (let i = 0; i < 80 && connected < 1; i++) {
			connected = (await ac.call('lishnets.getStatus', { networkID: NET })).result?.connected ?? 0;
			await Bun.sleep(250);
		}
		expect(connected).toBeGreaterThanOrEqual(1);

		bc.close();
		b.proc.kill();
		await b.proc.exited;

		// Take A's node down through a failed restart, then switch the lishnet off: its leave cannot run.
		const taken = free();
		const blocker = Bun.listen({ hostname: '0.0.0.0', port: taken, socket: { data() {} } });
		blockers.push(blocker);
		let reply = await ac.call('settings.set', { path: 'network.incomingPort', value: taken });
		expect(reply.error).toBe('NETWORK_PORT_IN_USE');
		reply = await ac.call('lishnets.setEnabled', { networkID: NET, enabled: false });
		expect(reply.result).toMatchObject({ stored: true, joined: false });
		blocker.stop(true);
		// The process ends with the leave still undone; only what reached the disk survives.
		ac.close();
		a.proc.kill();
		await a.proc.exited;

		// A new process over the same data: the queue is the one thing that remembers B.
		const restarted = node('a', free(), free(), a.root);
		await ready(restarted);
		expect(restarted.log()).toContain('removed before start');
		restarted.proc.kill();
		await restarted.proc.exited;

		const { peerIdFromString } = await import(join(repo, 'backend/node_modules/@libp2p/peer-id/dist/src/index.js'));
		const bKey = `/peers/${peerIdFromString(info.peerID).toCID().toString()}`;
		const db = new Database(join(a.root, 'datastore.db'), { readonly: true });
		const present = db.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM datastore WHERE key = ?').get(bKey)!.n;
		db.close();
		expect(present).toBe(0);
	}, 240_000);
});
