import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { coalesceProgress, PROGRESS_EVENT_INTERVAL_MS } from '../../../src/api/progress-events.ts';

type Event = { type: 'list' } | { type: 'chunk'; path: string; current: number } | { type: 'file'; path: string };

/** A sender that coalesces chunk values per file, as the LISH handlers do. */
function recorder() {
	const sent: Event[] = [];
	const send = coalesceProgress<Event>(
		event => sent.push(event),
		event => (event.type === 'chunk' ? event.path : undefined)
	);
	return { sent, send };
}

describe('coalesced progress events', () => {
	const START = new Date('2026-01-01T00:00:00Z').getTime();
	afterEach(() => setSystemTime());

	it('send the first and the last value of a file hashed inside one interval, and nothing between', () => {
		setSystemTime(new Date(START));
		const { sent, send } = recorder();
		send({ type: 'list' });
		for (let current = 1; current <= 3000; current++) send({ type: 'chunk', path: 'big.bin', current });
		send({ type: 'file', path: 'big.bin' });
		expect(sent).toEqual([{ type: 'list' }, { type: 'chunk', path: 'big.bin', current: 1 }, { type: 'chunk', path: 'big.bin', current: 3000 }, { type: 'file', path: 'big.bin' }]);
	});

	it('let a value through again once the interval has passed', () => {
		setSystemTime(new Date(START));
		const { sent, send } = recorder();
		send({ type: 'chunk', path: 'a', current: 1 });
		send({ type: 'chunk', path: 'a', current: 2 });
		setSystemTime(new Date(START + PROGRESS_EVENT_INTERVAL_MS));
		send({ type: 'chunk', path: 'a', current: 3 });
		expect(sent.map(event => (event as { current: number }).current)).toEqual([1, 3]);
		// The value overtaken by a newer one is gone for good: it must not come out later.
		send({ type: 'file', path: 'a' });
		expect(sent).toHaveLength(3);
	});

	it('end every file on its last value when the next file starts', () => {
		setSystemTime(new Date(START));
		const { sent, send } = recorder();
		for (const path of ['a', 'b']) for (let current = 1; current <= 5; current++) send({ type: 'chunk', path, current });
		send({ type: 'list' });
		expect(sent).toEqual([{ type: 'chunk', path: 'a', current: 1 }, { type: 'chunk', path: 'a', current: 5 }, { type: 'chunk', path: 'b', current: 1 }, { type: 'chunk', path: 'b', current: 5 }, { type: 'list' }]);
	});

	it('never hold back an event that is not a progress value', () => {
		setSystemTime(new Date(START));
		const { sent, send } = recorder();
		for (let i = 0; i < 4; i++) send({ type: 'file', path: `f${i}` });
		expect(sent).toHaveLength(4);
	});
});
