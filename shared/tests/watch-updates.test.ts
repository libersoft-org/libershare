import { expect, test } from 'bun:test';
import type { IRpcClient } from '../src/api.ts';
import { CodedError, ErrorCodes } from '../src/errors.ts';
import type { UpdateStatus } from '../src/updates.ts';
import { checkForUpdates, readUpdateStatus, updateTargets, watchUpdates } from '../src/watch-updates.ts';

const status: UpdateStatus = { available: true, enabled: true, state: 'ok', revision: 1, checkedAt: '2026-12-17T22:00:00Z', latestVersion: '1.10.0', serverVersion: '1.9.9' };

function connection() {
	const calls: string[] = [];
	const listeners = new Set<(data: UpdateStatus) => void>();
	let answer!: (data: UpdateStatus) => void;
	const pending = new Promise<UpdateStatus>(resolve => (answer = resolve));
	const api: IRpcClient = {
		async call<T>(method: string): Promise<T> {
			calls.push(method);
			return (method === 'system.updateStatus' ? await pending : true) as T;
		},
		on: (_, fn) => {
			listeners.add(fn);
		},
		off: (_, fn) => {
			listeners.delete(fn);
		},
	};
	return { api, answer, calls, listeners, emit: (data: UpdateStatus) => listeners.forEach(fn => fn(data)) };
}

test('the client and server may have independently installed a release', () => {
	const current = { ...status, serverVersion: '1.10.0' };
	expect(updateTargets(status, '1.9.9')).toEqual(['client', 'server']);
	expect(updateTargets(status, '1.10.0')).toEqual(['server']);
	expect(updateTargets(current, '1.9.9')).toEqual(['client']);
	expect(updateTargets(current, '1.10.0')).toEqual([]);
	expect(updateTargets(status, null)).toEqual(['server']);
	expect(updateTargets({ ...status, state: 'error' }, '1.9.9')).toEqual([]);
	expect(() => readUpdateStatus({ ...status, latestVersion: '1.10.0\n' })).toThrow();
});

test('one subscription precedes the snapshot and only newer revisions win, even with identical timestamps', async () => {
	const c = connection();
	const got: number[] = [];
	const stop = watchUpdates(
		c.api,
		value => got.push(value.revision),
		() => got.push(-1)
	);
	await Bun.sleep(0);
	expect(c.calls).toEqual(['events.subscribe', 'system.updateStatus']);
	c.emit({ ...status, revision: 4 });
	c.answer(status);
	await Bun.sleep(0);
	c.emit({ ...status, revision: 4 });
	c.emit({ ...status, revision: 5 });
	stop();
	stop();
	expect(got).toEqual([4, 5]);
	expect(c.calls.at(-1)).toBe('events.unsubscribe');
	expect(c.listeners.size).toBe(0);
});

test('disconnect forgets the previous server, even if its answer is late', async () => {
	const old = connection();
	const next = connection();
	const got: number[] = [];
	const receive = (value: UpdateStatus) => got.push(value.revision);
	const stop = watchUpdates(old.api, receive, () => got.push(-1));
	await Bun.sleep(0);
	old.emit({ ...status, revision: 8 });
	stop(false);
	const close = watchUpdates(next.api, receive, () => got.push(-1));
	next.answer(status);
	old.answer({ ...status, revision: 10 });
	await Bun.sleep(0);
	close();
	expect(old.listeners.size).toBe(0);
	expect(old.calls).not.toContain('events.unsubscribe');
	expect(got).toEqual([8, 1]);
});

test('a refused subscription or an old server cannot leave a listener behind', async () => {
	for (const failing of ['events.subscribe', 'system.updateStatus']) {
		const c = connection();
		const reported: string[] = [];
		c.api.call = async <T>(method: string, _params?: object, ms?: number) => {
			reported.push(method + ':' + ms);
			if (method === failing) throw new Error('UNKNOWN_METHOD');
			return true as T;
		};
		watchUpdates(
			c.api,
			() => reported.push('received'),
			() => reported.push('unavailable'),
			40
		);
		await Bun.sleep(0);
		expect(c.listeners.size).toBe(0);
		expect(reported).toEqual(['events.subscribe:40', ...(failing === 'system.updateStatus' ? ['system.updateStatus:40'] : []), 'events.unsubscribe:40', 'unavailable']);
	}
});

test('a lost first answer does not end a watch that already receives events', async () => {
	const c = connection();
	const got: string[] = [];
	const call = c.api.call;
	c.api.call = async <T>(method: string) => {
		if (method !== 'system.updateStatus') return call<T>(method);
		c.emit({ ...status, state: 'checking', revision: 3 });
		throw new Error('Request timed out');
	};
	const stop = watchUpdates(
		c.api,
		value => got.push(value.state),
		() => got.push('unavailable')
	);
	await Bun.sleep(0);
	c.emit({ ...status, revision: 4 });
	stop();
	expect(got).toEqual(['checking', 'ok']);
	expect(c.calls).toEqual(['events.subscribe', 'events.unsubscribe']);
});

/** Short sleeps take a whole timer tick on some systems, so wait for the result and not for a time. */
async function until(done: () => boolean): Promise<void> {
	for (const end = performance.now() + 3000; !done() && performance.now() < end;) await Bun.sleep(5);
}

test('a server that answers late is asked again until it answers or the watch ends', async () => {
	for (const slow of ['events.subscribe', 'system.updateStatus']) {
		const c = connection();
		const got: string[] = [];
		let lost = 2;
		c.api.call = async <T>(method: string) => {
			c.calls.push(method);
			await Bun.sleep(1);
			if (method === slow && lost && lost--) throw new CodedError(ErrorCodes.REQUEST_TIMEOUT, '5000');
			return (method === 'system.updateStatus' ? status : true) as T;
		};
		const stop = watchUpdates(
			c.api,
			value => got.push(value.state),
			() => got.push('unavailable')
		);
		await until(() => got.length > 0);
		expect(got).toEqual(['ok']);
		expect(c.calls.filter(method => method === slow).length).toBe(3);
		expect(c.listeners.size).toBe(1);
		stop();
	}
	const c = connection();
	c.api.call = async <T>(method: string): Promise<T> => {
		c.calls.push(method);
		await Bun.sleep(1);
		throw new CodedError(ErrorCodes.REQUEST_TIMEOUT, '5000');
	};
	const stop = watchUpdates(
		c.api,
		() => {},
		() => {}
	);
	await until(() => c.calls.length > 1);
	stop(false);
	const asked = c.calls.length;
	await Bun.sleep(50);
	expect(asked).toBeGreaterThan(1);
	expect(c.calls.length).toBe(asked);
});

test('an explicit check keeps a shorter client timeout and rejects malformed status', async () => {
	const api = { call: async <T>(_method: string, _p?: object, ms?: number) => ({ ...status, revision: ms }) as T };
	expect((await checkForUpdates(api, 40)).revision).toBe(40);
	expect((await checkForUpdates(api, 30000)).revision).toBe(20000);
	await expect(checkForUpdates({ call: async <T>() => ({ ...status, serverVersion: 'bad' }) as T })).rejects.toThrow();
});
