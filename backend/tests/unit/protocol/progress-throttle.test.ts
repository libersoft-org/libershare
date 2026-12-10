import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { ProgressThrottle } from '../../../src/protocol/progress-throttle.ts';

const INTERVAL_MS = 40;
/** Longer than the interval, so a timer started in it has fired. */
const PAST_INTERVAL_MS = INTERVAL_MS + 40;

interface Value {
	n: number;
}

/** A throttle on a clock the test moves by hand. */
function throttle(send: (value: Value) => void = () => {}): { progress: ProgressThrottle<Value>; sent: Value[]; setClock: (ms: number) => void } {
	let clock = 1_000;
	const sent: Value[] = [];
	const progress = new ProgressThrottle<Value>(
		value => {
			sent.push(value);
			send(value);
		},
		() => clock,
		INTERVAL_MS
	);
	return { progress, sent, setClock: ms => (clock = ms) };
}

const throttles: ProgressThrottle<Value>[] = [];
afterEach(() => {
	for (const progress of throttles.splice(0)) progress.clear();
});
function track<T extends { progress: ProgressThrottle<Value> }>(made: T): T {
	throttles.push(made.progress);
	return made;
}

describe('ProgressThrottle', () => {
	it('sends the first of 1 000 values in one window at once and the last when the window ends', async () => {
		const { progress, sent } = track(throttle());
		for (let n = 1; n <= 1000; n++) progress.push('a', { n });
		expect(sent).toEqual([{ n: 1 }]);
		expect(progress.pending).toBe(1);
		await Bun.sleep(PAST_INTERVAL_MS);
		expect(sent).toEqual([{ n: 1 }, { n: 1000 }]);
		expect(progress.pending).toBe(0);
	});

	it('sends at once a value that comes after a quiet interval', () => {
		const { progress, sent, setClock } = track(throttle());
		progress.push('a', { n: 1 });
		setClock(1_000 + INTERVAL_MS);
		progress.push('a', { n: 2 });
		expect(sent).toEqual([{ n: 1 }, { n: 2 }]);
		expect(progress.pending).toBe(0);
	});

	it('paces each key on its own', () => {
		const { progress, sent } = track(throttle());
		progress.push('a', { n: 1 });
		progress.push('b', { n: 2 });
		progress.push('a', { n: 3 });
		expect(sent).toEqual([{ n: 1 }, { n: 2 }]);
		expect(progress.pending).toBe(1);
	});

	it('waits only for the rest of the interval after the last send', async () => {
		const { progress, sent, setClock } = track(throttle());
		progress.push('a', { n: 1 });
		// Most of the interval has gone: the held value leaves after the rest of it, not a whole one.
		setClock(1_000 + INTERVAL_MS - 5);
		progress.push('a', { n: 2 });
		await Bun.sleep(20);
		expect(sent).toEqual([{ n: 1 }, { n: 2 }]);
	});

	it('flush sends the held value at once and leaves no timer behind', async () => {
		const { progress, sent } = track(throttle());
		progress.push('a', { n: 1 });
		progress.push('a', { n: 2 });
		progress.flush('a');
		expect(sent).toEqual([{ n: 1 }, { n: 2 }]);
		expect(progress.pending).toBe(0);
		await Bun.sleep(PAST_INTERVAL_MS);
		expect(sent).toHaveLength(2);
	});

	it('flush sends nothing when nothing is held, and the next value of the key goes at once', () => {
		const { progress, sent } = track(throttle());
		progress.push('a', { n: 1 });
		progress.flush('a');
		expect(sent).toEqual([{ n: 1 }]);
		progress.push('a', { n: 2 });
		expect(sent).toEqual([{ n: 1 }, { n: 2 }]);
	});

	it('clear drops the held values and their timers', async () => {
		const { progress, sent } = track(throttle());
		progress.push('a', { n: 1 });
		progress.push('a', { n: 2 });
		progress.push('b', { n: 3 });
		progress.push('b', { n: 4 });
		progress.clear();
		expect(progress.pending).toBe(0);
		await Bun.sleep(PAST_INTERVAL_MS);
		expect(sent).toEqual([{ n: 1 }, { n: 3 }]);
	});

	it('holds a value no longer than the interval when the clock goes back', async () => {
		const { progress, sent, setClock } = track(throttle());
		progress.push('a', { n: 1 });
		setClock(1_000 - 3_600_000);
		progress.push('a', { n: 2 });
		await Bun.sleep(PAST_INTERVAL_MS);
		expect(sent).toEqual([{ n: 1 }, { n: 2 }]);
	});

	it('keeps going when sending throws, inside the timer too', async () => {
		const errors = spyOn(console, 'error').mockImplementation(() => {});
		try {
			let failing = true;
			const { progress, sent, setClock } = track(
				throttle(() => {
					if (failing) throw new Error('receiver gone');
				})
			);
			expect(() => progress.push('a', { n: 1 })).not.toThrow();
			progress.push('a', { n: 2 });
			await Bun.sleep(PAST_INTERVAL_MS);
			expect(errors).toHaveBeenCalledTimes(2);
			failing = false;
			setClock(1_000 + INTERVAL_MS);
			progress.push('a', { n: 3 });
			expect(sent).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
		} finally {
			errors.mockRestore();
		}
	});
});
