import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { coalesceProgress, withProgress, PROGRESS_BATCH_MAX, PROGRESS_EVENT_INTERVAL_MS } from '../../../src/api/progress-events.ts';

type Event = { type: 'list' } | { type: 'start'; path: string } | { type: 'chunk'; path: string; current: number } | { type: 'file'; path: string };

/** A sink set up as the LISH handlers set theirs (chunk values per file, file marks that may wait), on a clock the test moves. */
function recorder() {
	const sent: Array<Event | Event[]> = [];
	let time = 1_000;
	const sink = coalesceProgress<Event>(
		events => sent.push(events),
		event => (event.type === 'chunk' ? event.path : undefined),
		event => event.type === 'start' || event.type === 'file',
		PROGRESS_EVENT_INTERVAL_MS,
		() => time
	);
	return { sent, sink, advance: (ms: number) => (time += ms) };
}

describe('coalesced progress events', () => {
	afterEach(() => setSystemTime());

	it('send the first value of a file at once and its last value with the end of the file, and nothing between', () => {
		const { sent, sink } = recorder();
		sink({ type: 'list' });
		for (let current = 1; current <= 3000; current++) sink({ type: 'chunk', path: 'big.bin', current });
		sink({ type: 'file', path: 'big.bin' });
		sink.flush();
		expect(sent).toEqual([
			{ type: 'list' },
			{ type: 'chunk', path: 'big.bin', current: 1 },
			[
				{ type: 'chunk', path: 'big.bin', current: 3000 },
				{ type: 'file', path: 'big.bin' },
			],
		]);
	});

	it('let a value through again once the interval has passed', () => {
		const { sent, sink, advance } = recorder();
		sink({ type: 'chunk', path: 'a', current: 1 });
		sink({ type: 'chunk', path: 'a', current: 2 });
		advance(PROGRESS_EVENT_INTERVAL_MS);
		sink({ type: 'chunk', path: 'a', current: 3 });
		// The value overtaken by a newer one is gone for good: it must not come out later.
		sink.flush();
		expect(sent).toEqual([
			{ type: 'chunk', path: 'a', current: 1 },
			{ type: 'chunk', path: 'a', current: 3 },
		]);
	});

	it('send the events of many small files as one message, each file with its last value and its end, in order', () => {
		const { sent, sink } = recorder();
		sink({ type: 'list' });
		const paths = Array.from({ length: 100 }, (_, index) => `f${index}`);
		for (const path of paths) {
			sink({ type: 'start', path });
			sink({ type: 'chunk', path, current: 1 });
			sink({ type: 'chunk', path, current: 2 });
			sink({ type: 'file', path });
		}
		sink.flush();
		// The list, the first event (nothing had been sent yet) and one message for all the rest.
		expect(sent).toHaveLength(3);
		const events = sent.flat();
		expect(events.filter(event => event.type === 'file').map(event => event.path)).toEqual(paths);
		expect(events.filter(event => event.type === 'chunk').map(event => event.current)).toEqual(paths.map(() => 2));
		for (const path of paths) {
			const own = events.filter(event => event.type !== 'list' && event.path === path).map(event => event.type);
			expect(own).toEqual(['start', 'chunk', 'file']);
		}
	});

	it('send what was held back before an event that cannot wait', () => {
		const { sent, sink } = recorder();
		for (const path of ['a', 'b']) for (let current = 1; current <= 5; current++) sink({ type: 'chunk', path, current });
		sink({ type: 'list' });
		expect(sent).toEqual([
			{ type: 'chunk', path: 'a', current: 1 },
			[
				{ type: 'chunk', path: 'a', current: 5 },
				{ type: 'chunk', path: 'b', current: 5 },
			],
			{ type: 'list' },
		]);
	});

	it('keep one message within the batch limit', () => {
		const { sent, sink } = recorder();
		for (let index = 0; index <= PROGRESS_BATCH_MAX * 2; index++) sink({ type: 'file', path: `f${index}` });
		expect(sent.map(events => (Array.isArray(events) ? events.length : 1))).toEqual([1, PROGRESS_BATCH_MAX, PROGRESS_BATCH_MAX]);
	});

	// Real time from here on: the held value has to leave by a timer, with no further event to carry it.
	it('send a held value at the end of its interval when no further event comes', async () => {
		const sent: Event[][] = [];
		const sink = coalesceProgress<Event>(
			events => sent.push(([] as Event[]).concat(events)),
			event => (event.type === 'chunk' ? event.path : undefined),
			event => event.type === 'start' || event.type === 'file',
			40
		);
		sink({ type: 'chunk', path: 'a', current: 1 });
		sink({ type: 'chunk', path: 'a', current: 2 });
		sink({ type: 'chunk', path: 'a', current: 3 });
		expect(sent).toEqual([[{ type: 'chunk', path: 'a', current: 1 }]]);
		await Bun.sleep(120);
		expect(sent).toEqual([[{ type: 'chunk', path: 'a', current: 1 }], [{ type: 'chunk', path: 'a', current: 3 }]]);
	});

	it('send nothing more after a flush, also once its interval would have ended', async () => {
		const sent: Array<Event | Event[]> = [];
		const sink = coalesceProgress<Event>(
			events => sent.push(events),
			event => (event.type === 'chunk' ? event.path : undefined),
			event => event.type === 'start' || event.type === 'file',
			40
		);
		await withProgress(sink, async progress => {
			progress({ type: 'chunk', path: 'a', current: 1 });
			progress({ type: 'chunk', path: 'a', current: 2 });
		});
		expect(sent).toEqual([
			{ type: 'chunk', path: 'a', current: 1 },
			{ type: 'chunk', path: 'a', current: 2 },
		]);
		await Bun.sleep(120);
		expect(sent).toHaveLength(2);
	});

	// The default clock: a system clock set back an hour must not hold a value for that hour.
	it('send a held value at the end of its interval after the system clock was set back', async () => {
		const sent: Event[][] = [];
		const sink = coalesceProgress<Event>(
			events => sent.push(([] as Event[]).concat(events)),
			event => (event.type === 'chunk' ? event.path : undefined),
			undefined,
			40
		);
		sink({ type: 'chunk', path: 'a', current: 1 });
		setSystemTime(new Date(Date.now() - 60 * 60 * 1000));
		sink({ type: 'chunk', path: 'a', current: 2 });
		await Bun.sleep(150);
		expect(sent).toEqual([[{ type: 'chunk', path: 'a', current: 1 }], [{ type: 'chunk', path: 'a', current: 2 }]]);
	});

	it('wait at most one interval whatever the clock it is given says', async () => {
		const sent: Event[][] = [];
		let time = 10_000;
		const sink = coalesceProgress<Event>(
			events => sent.push(([] as Event[]).concat(events)),
			event => (event.type === 'chunk' ? event.path : undefined),
			undefined,
			40,
			() => time
		);
		sink({ type: 'chunk', path: 'a', current: 1 });
		time -= 60 * 60 * 1000;
		sink({ type: 'chunk', path: 'a', current: 2 });
		await Bun.sleep(150);
		expect(sent).toEqual([[{ type: 'chunk', path: 'a', current: 1 }], [{ type: 'chunk', path: 'a', current: 2 }]]);
	});

	// A send from the timer has no caller to take its error; it must not reach the process.
	it('keep going when a send from the timer fails', async () => {
		const sent: Event[][] = [];
		let failNext = false;
		const sink = coalesceProgress<Event>(
			events => {
				if (failNext) {
					failNext = false;
					throw new Error('connection gone');
				}
				sent.push(([] as Event[]).concat(events));
			},
			event => (event.type === 'chunk' ? event.path : undefined),
			undefined,
			40
		);
		sink({ type: 'chunk', path: 'a', current: 1 });
		failNext = true;
		sink({ type: 'chunk', path: 'a', current: 2 });
		await Bun.sleep(150);
		// The failed value is gone, and the sink still works.
		sink({ type: 'chunk', path: 'a', current: 3 });
		sink.flush();
		expect(sent).toEqual([[{ type: 'chunk', path: 'a', current: 1 }], [{ type: 'chunk', path: 'a', current: 3 }]]);
	});

	it('pass on what is still held back when the work ends, also when it fails', async () => {
		for (const fails of [false, true]) {
			const { sent, sink } = recorder();
			const work = withProgress(sink, async progress => {
				progress({ type: 'file', path: 'a' });
				progress({ type: 'file', path: 'b' });
				if (fails) throw new Error('stopped');
			});
			if (fails) await expect(work).rejects.toThrow('stopped');
			else await work;
			expect(sent).toEqual([
				{ type: 'file', path: 'a' },
				{ type: 'file', path: 'b' },
			]);
		}
	});
});
