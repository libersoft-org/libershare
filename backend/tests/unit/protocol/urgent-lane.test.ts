import { describe, expect, it } from 'bun:test';
import { ByteBudget } from '../../../src/protocol/inflight-budget.ts';
import { SpeedLimiter } from '../../../src/protocol/speed-limiter.ts';

describe('urgent reservations in the in-flight budget', () => {
	it('are granted before ordinary ones that waited longer, in their own order', async () => {
		const budget = new ByteBudget(() => 10);
		const held = await budget.reserve(10);
		const order: string[] = [];
		const queue = (name: string, urgent: boolean): Promise<void> =>
			budget.reserve(10, undefined, urgent).then(release => {
				order.push(name);
				release();
			});
		const all = [queue('ordinary-1', false), queue('ordinary-2', false), queue('urgent-1', true), queue('urgent-2', true)];
		held();
		await Promise.all(all);
		expect(order).toEqual(['urgent-1', 'urgent-2', 'ordinary-1', 'ordinary-2']);
	});

	it('never push the reserved total over the capacity', async () => {
		const budget = new ByteBudget(() => 10);
		const held = await budget.reserve(8);
		let granted = false;
		const urgent = budget.reserve(5, undefined, true).then(release => {
			granted = true;
			return release;
		});
		await Bun.sleep(5);
		expect(granted).toBe(false);
		expect(budget.reservedBytes).toBe(8);
		held();
		(await urgent)();
		expect(budget.reservedBytes).toBe(0);
	});
});

describe('urgent callers of the speed limiter', () => {
	it('take the next slot before ordinary callers already waiting', async () => {
		const limiter = new SpeedLimiter('urgent-test');
		limiter.setLimit(100); // 100 KB/s: a 10 KB slot lasts 100 ms
		const order: string[] = [];
		const call = (name: string, urgent: boolean): Promise<void> => limiter.throttle(10 * 1024, undefined, urgent).then(() => void order.push(name));
		// The first caller starts at once and owns the running slot; the rest queue behind it.
		const all = [call('running', false), call('ordinary-1', false), call('ordinary-2', false), call('urgent', true)];
		await Promise.all(all);
		expect(order).toEqual(['running', 'urgent', 'ordinary-1', 'ordinary-2']);
		limiter.setLimit(0);
	});
});
