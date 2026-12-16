import { describe, expect, it } from 'bun:test';
import { ChunkDemand } from '../../../src/protocol/chunk-demand.ts';
import type { ChunkID } from '@shared';

const id = (name: string): ChunkID => name as ChunkID;

describe('ChunkDemand', () => {
	it('lists what readers wait for, the reader that asked last first', () => {
		const demand = new ChunkDemand();
		const old = {};
		const fresh = {};
		expect(demand.active).toBe(false);
		demand.set(old, [id('a')], [id('b')]);
		demand.set(fresh, [id('x')], [id('y')]);
		expect(demand.blocking()).toEqual([id('x'), id('a')]);
		expect(demand.ahead()).toEqual([id('y'), id('b')]);
		// The old reader asks again, as after a seek: now it is the newest.
		demand.set(old, [id('c')]);
		expect(demand.blocking()).toEqual([id('c'), id('x')]);
		expect(demand.ahead()).toEqual([id('y')]);
		demand.clear(old);
		demand.clear(fresh);
		expect(demand.active).toBe(false);
		expect(demand.blocking()).toEqual([]);
	});

	it('tells listeners about every change and stops when they are removed', () => {
		const demand = new ChunkDemand();
		let changes = 0;
		const remove = demand.onChange(() => changes++);
		const reader = {};
		demand.set(reader, [id('a')]);
		demand.streamOnly = true;
		demand.streamOnly = true; // unchanged: no call
		demand.clear(reader);
		demand.clear(reader); // already gone: no call
		expect(changes).toBe(3);
		remove();
		demand.set(reader, [id('b')]);
		expect(changes).toBe(3);
	});

	it('keeps a reader that wants nothing known, and tells listeners of it once', () => {
		const demand = new ChunkDemand();
		let changes = 0;
		demand.onChange(() => changes++);
		const reader = {};
		demand.set(reader, []);
		demand.set(reader, []);
		expect(demand.active).toBe(true);
		expect(changes).toBe(1);
		demand.set(reader, [], [id('a')]);
		demand.set(reader, []);
		expect(changes).toBe(3);
	});

	it('wait() ends with the next change or with the abort, and leaves no listener behind', async () => {
		const demand = new ChunkDemand();
		const listeners = (demand as unknown as { listeners: Set<unknown> }).listeners;
		const changed = demand.wait(new AbortController().signal);
		demand.set({}, [id('a')]);
		await changed;
		const abort = new AbortController();
		const aborted = demand.wait(abort.signal);
		abort.abort();
		await aborted;
		await demand.wait(abort.signal);
		expect(listeners.size).toBe(0);
	});
});
