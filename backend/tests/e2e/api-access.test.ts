import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startNodes, stopNodes, getNodeURL, getNodeLog, TEST_API_TOKEN } from './helpers/node-manager.ts';
import { TestClient } from './helpers/ws-test-client.ts';
import { productEnvPrefix } from '@shared';
import { isContainer } from '../../src/container.ts';

const REPO = resolve(import.meta.dir, '../../..');

describe('a backend without a token', () => {
	it('refuses to start and creates no data', async () => {
		const root = mkdtempSync(join(tmpdir(), 'lish-notoken-'));
		const dataDir = join(root, 'data');
		const home = join(root, 'home');
		try {
			const env: Record<string, string> = { MEMTRACE: '0', HEAP_TRIGGER: '0', HOME: home, USERPROFILE: home, STORAGE_ROOT: join(root, 'storage'), TMP: root, TEMP: root, TMPDIR: root, BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(root, 'runtime-cache') };
			for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT']) {
				if (process.env[key]) env[key] = process.env[key]!;
			}
			for (const name of ['DOWNLOAD', 'TEMP', 'LISH', 'LISHNET', 'BACKUP']) env[`${productEnvPrefix}_${name}_PATH`] = join(root, 'storage', name.toLowerCase());
			const proc = Bun.spawn([process.execPath, 'run', 'backend/tests/e2e/helpers/no-network-startup.ts', '--datadir', dataDir, '--port', '0'], { cwd: REPO, env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
			const code = await Promise.race([proc.exited, Bun.sleep(30_000).then(() => 'timeout' as const)]);
			if (code === 'timeout') {
				proc.kill(9);
				await proc.exited;
			}
			expect(code).toBe(78);
			expect(existsSync(dataDir) ? readdirSync(dataDir) : []).toEqual([]);
			expect(existsSync(env['STORAGE_ROOT']!)).toBe(false);
			// `.bun` is the runtime's own cache, created before any backend code runs.
			expect((existsSync(home) ? readdirSync(home) : []).filter(entry => entry !== '.bun')).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 40_000);
});

describe('a backend with a token', () => {
	let base = '';
	beforeAll(async () => {
		await startNodes(1);
		base = getNodeURL(0).replace('ws://', 'http://').replace(/\?.*$/, '');
	}, 90_000);
	afterAll(async () => {
		await stopNodes();
	}, 60_000);

	it('/status answers 401 without the token and 200 with it, never cached', async () => {
		const denied = await fetch(`${base}/status`);
		expect(denied.status).toBe(401);
		expect(await denied.json()).toEqual({ ok: false, authRequired: true, authenticated: false, error: 'UNAUTHORIZED' });
		expect(denied.headers.get('cache-control')).toBe('no-store');
		const allowed = await fetch(`${base}/status?token=${TEST_API_TOKEN}`);
		expect(allowed.status).toBe(200);
		expect((await fetch(`${base}/status?token=${TEST_API_TOKEN}&token=${TEST_API_TOKEN}`)).status).toBe(401);
	});

	it('refuses the WebSocket upgrade without the right token, from any origin', async () => {
		for (const query of ['', '?token=wrong', `?token=${TEST_API_TOKEN}x`]) {
			const res = await fetch(`${base}/${query}`, { headers: { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13', origin: 'https://evil.example' } });
			expect(res.status).toBe(401);
		}
	});

	it('serves a client with the token regardless of its origin', async () => {
		const client = new TestClient(getNodeURL(0));
		try {
			await client.waitConnected();
			const settings = await client.call('settings.list');
			expect(settings.network).toBeDefined();
		} finally {
			client.destroy();
		}
	});

	it('treats a client connecting from this machine as local', async () => {
		const client = new TestClient(getNodeURL(0));
		try {
			await client.waitConnected();
			expect((await client.call('fs.info')).localFilesystem).toBe(!(await isContainer()));
		} finally {
			client.destroy();
		}
	});

	it('says once in its log that a local request named a forwarded client', async () => {
		const warnings = (): number => getNodeLog(0).split('proxy forwarding header').length - 1;
		expect(warnings()).toBe(0);
		for (let i = 0; i < 2; i++) {
			const socket = new WebSocket(getNodeURL(0), { headers: { 'X-Forwarded-For': '203.0.113.9' } } as any);
			await new Promise<void>((done, fail) => {
				socket.onopen = () => done();
				socket.onerror = () => fail(new Error('WebSocket failed'));
			});
			socket.close();
		}
		for (let i = 0; i < 100 && warnings() === 0; i++) await Bun.sleep(20);
		await Bun.sleep(200);
		expect(warnings()).toBe(1);
	});
});

describe('a backend started with --behind-proxy', () => {
	beforeAll(async () => {
		await startNodes(1, [], ['--behind-proxy']);
	}, 90_000);
	afterAll(async () => {
		await stopNodes();
	}, 60_000);

	// The connection comes from this machine either way: so does every connection a proxy makes.
	it('treats no TCP client as local, and refuses what only a local client may do', async () => {
		const client = new TestClient(getNodeURL(0));
		try {
			await client.waitConnected();
			expect((await client.call('fs.info')).localFilesystem).toBe(false);
			await expect(client.call('fs.open', { path: join(tmpdir(), 'no-such-file') })).rejects.toThrow('FS_NOT_SUPPORTED');
		} finally {
			client.destroy();
		}
	});
});
