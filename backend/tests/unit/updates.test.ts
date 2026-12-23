import { afterEach, expect, jest, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { productGithub } from '@shared/product.ts';
import { initSettingsHandlers } from '../../src/api/settings.ts';
import { Settings } from '../../src/settings.ts';
import { fetchVersion, UpdateChecks } from '../../src/updates.ts';

const dirs: string[] = [];
function directory(): string {
	const dir = mkdtempSync(join(tmpdir(), 'lish-checks-'));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const manifest = { version: '1.10.0', platforms: { 'linux-x86_64-deb': { signature: 'unused', url: 'https://example.org/app.deb' } } };

test('only fetch metadata and reject invalid, oversized and unsuccessful responses', async () => {
	const signal = new AbortController().signal;
	expect(
		await fetchVersion(signal, async (url, init) => {
			expect(url).toBe(productGithub + '/releases/latest/download/latest.json');
			expect(init.credentials).toBe('omit');
			expect(init.headers).toEqual({ Accept: 'application/json' });
			return Response.json(manifest);
		})
	).toBe('1.10.0');
	for (const response of [new Response(null, { status: 204 }), Response.json(manifest, { status: 503 }), new Response('{'), Response.json({ version: '1.0.0' }), Response.json({ ...manifest, url: 'https://example.org/other' }), Response.json({ ...manifest, version: '1.2.3-beta' }), Response.json({ ...manifest, notes: 'x'.repeat(256 * 1024) })]) {
		await expect(fetchVersion(signal, async () => response)).rejects.toThrow();
	}
});

test('one manual check when opted out, rate limiting, restart and retry after an outage', async () => {
	let requests = 0;
	let now = Date.now();
	const versions: number[] = [];
	const dir = directory();
	const options = { available: true, now: () => now, elapsed: () => now, request: async () => (++requests === 1 ? Response.json(manifest) : new Response(null, { status: 503 })) };
	const checks = new UpdateChecks(dir, false, s => versions.push(s.revision), options);
	const one = checks.check();
	expect(checks.check()).toBe(one);
	const done = await one;
	expect(done).toMatchObject({ enabled: false, state: 'ok', latestVersion: '1.10.0' });
	expect(await checks.check()).toEqual(done);
	expect(versions).toEqual([1, 2]);
	checks.stop();
	const next = new UpdateChecks(dir, false, () => {}, options);
	try {
		next.configure(true);
		await Bun.sleep(10);
		expect(requests).toBe(1);
		expect(next.get().checkedAt).toBe(done.checkedAt);
		now += 86_400_000;
		expect(await next.check()).toMatchObject({ state: 'error', checkedAt: done.checkedAt });
		await next.check();
		expect(requests).toBe(2);
		now += 60_000;
		await next.check();
		expect(requests).toBe(3);
	} finally {
		next.stop();
	}
});

test('a clock moved back after a failed check neither blocks the next one nor drops the timer', async () => {
	jest.useFakeTimers();
	let requests = 0;
	let now = Date.now();
	let elapsed = 0;
	const request = async () => (++requests === 1 ? new Response(null, { status: 503 }) : Response.json(manifest));
	const checks = new UpdateChecks(directory(), false, () => {}, { available: true, now: () => now, elapsed: () => elapsed, request });
	try {
		checks.configure(true);
		expect(await checks.check()).toMatchObject({ state: 'error' });
		now -= 3_600_000;
		// The timer fires a moment before the limit ends, so this check is refused.
		elapsed += 59_999;
		jest.advanceTimersByTime(60_000);
		expect(checks.get().state).toBe('error');
		elapsed += 1;
		jest.advanceTimersByTime(1);
		expect(checks.get().state).toBe('checking');
		expect(await checks.check()).toMatchObject({ state: 'ok', latestVersion: '1.10.0' });
		expect(requests).toBe(2);
	} finally {
		checks.stop();
		jest.useRealTimers();
	}
});

test('the daily check comes soon after a sleep and after a clock that was ahead', async () => {
	jest.useFakeTimers();
	let requests = 0;
	let now = Date.now();
	let elapsed = 0;
	const request = async () => {
		requests++;
		return Response.json(manifest);
	};
	const checks = new UpdateChecks(directory(), false, () => {}, { available: true, now: () => now, elapsed: () => elapsed, request });
	const pass = (ms: number) => {
		now += ms;
		elapsed += ms;
		jest.advanceTimersByTime(ms);
	};
	try {
		checks.configure(true);
		await checks.check();
		pass(3_600_000);
		expect(requests).toBe(1);
		// The clock goes on during a sleep and the timers do not.
		now += 86_400_000;
		pass(60_000);
		expect(checks.get().state).toBe('checking');
		await checks.check();
		pass(3_600_000);
		expect(requests).toBe(2);
		now -= 7 * 86_400_000;
		pass(60_000);
		expect(checks.get().state).toBe('checking');
		await checks.check();
		pass(3_600_000);
		expect(requests).toBe(3);
	} finally {
		checks.stop();
		jest.useRealTimers();
	}
});

test('a failed manual check is retried soon although the last good one is recent', async () => {
	jest.useFakeTimers();
	let requests = 0;
	let now = Date.now();
	const request = async () => (++requests === 2 ? new Response(null, { status: 503 }) : Response.json(manifest));
	const checks = new UpdateChecks(directory(), false, () => {}, { available: true, now: () => now, elapsed: () => now, request });
	const pass = (ms: number) => {
		now += ms;
		jest.advanceTimersByTime(ms);
	};
	try {
		checks.configure(true);
		expect(await checks.check()).toMatchObject({ state: 'ok' });
		pass(3_600_000);
		expect(requests).toBe(1);
		expect(await checks.check()).toMatchObject({ state: 'error' });
		pass(60_000);
		expect(checks.get().state).toBe('checking');
		expect(await checks.check()).toMatchObject({ state: 'ok' });
		pass(3_600_000);
		expect(requests).toBe(3);
	} finally {
		checks.stop();
		jest.useRealTimers();
	}
});

test('turning the checks off does not leave a manual check without an effect', async () => {
	let requests = 0;
	const checks = new UpdateChecks(directory(), false, () => {}, {
		available: true,
		request: async () => {
			requests++;
			return Response.json(manifest);
		},
	});
	checks.configure(true);
	await checks.check();
	checks.configure(false);
	expect(checks.get().state).toBe('disabled');
	expect(await checks.check()).toMatchObject({ state: 'ok', enabled: false });
	expect(requests).toBe(2);
	checks.stop();
});

test('automatic check is cancelled on opt-out and cannot report a late version', async () => {
	const start = Promise.withResolvers<AbortSignal>();
	const result = Promise.withResolvers<Response>();
	const updates = new UpdateChecks(directory(), false, () => {}, {
		available: true,
		request: async (_, init) => {
			start.resolve(init.signal!);
			return result.promise;
		},
	});
	updates.configure(true);
	const signal = await start.promise;
	const inflight = updates.check();
	updates.configure(false);
	expect(signal.aborted).toBe(true);
	result.resolve(Response.json(manifest));
	expect(await inflight).toMatchObject({ state: 'disabled', latestVersion: null });
	updates.stop();
});

test('IPC and unstamped builds never contact the feed', async () => {
	for (const ipc of [true, false]) {
		let requests = 0;
		const updates = new UpdateChecks(directory(), ipc, () => {}, {
			available: ipc,
			request: async () => {
				requests++;
				return Response.json(manifest);
			},
		});
		updates.configure(true);
		expect((await updates.check()).available).toBe(false);
		expect(requests).toBe(0);
		updates.stop();
	}
});

test('older settings default on, malformed values stay off and writes follow successful commits', async () => {
	for (const system of [null, 1, [], { updateCheck: 'yes' }, { updateCheck: null }, { updateCheck: false }]) {
		const dir = directory();
		writeFileSync(join(dir, 'settings.json'), JSON.stringify({ system }));
		expect((await Settings.create(dir)).get('system.updateCheck')).toBe(false);
	}
	const dir = directory();
	writeFileSync(join(dir, 'settings.json'), JSON.stringify({ system: { showInTray: true } }));
	const settings = await Settings.create(dir);
	const handlers = initSettingsHandlers(settings);
	expect(settings.get('system.updateCheck')).toBe(true);
	const changes: boolean[] = [];
	settings.onUpdateCheckChange = value => changes.push(value);
	await handlers.set({ path: 'system.updateCheck', value: false });
	await handlers.set({ path: 'system', value: { showInTray: true } });
	await expect(handlers.set({ path: 'system.updateCheck', value: 1 })).rejects.toThrow();
	const result = await handlers.applyImported({ data: { system: { updateCheck: 'true' }, language: 'cs' } });
	expect(result.skipped).toContain('system.updateCheck');
	expect((await Settings.create(dir)).get('system.updateCheck')).toBe(false);
	settings.setChangeApplier(async () => {
		throw Error('before commit');
	});
	await expect(handlers.reset()).rejects.toThrow();
	expect(changes).toEqual([false]);
	settings.setChangeApplier(async change => {
		await change.commit();
		throw Error('after commit');
	});
	await expect(handlers.reset()).rejects.toThrow();
	expect(changes).toEqual([false, true]);
	settings.setChangeApplier(null);
	await handlers.applyImported({ data: { system: { updateCheck: false } } });
	await handlers.reset();
	expect(changes).toEqual([false, true, false, true]);
});
