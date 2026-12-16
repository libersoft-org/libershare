/** Longest a progress event is held back before it is passed on. */
export const PROGRESS_EVENT_INTERVAL_MS = 100;
/** Most events one message carries, so a message stays small whatever paths are in it. */
export const PROGRESS_BATCH_MAX = 500;

/** Takes progress events. `flush` passes on what is still held back and stops the pending send; call it when the work ends. */
export type ProgressSink<T> = ((event: T) => void) & { flush(): void };

/**
 * Pass on progress events at most once per `intervalMs`, several in one message when needed.
 *
 * Hashing and copying report once per chunk and a few times per file: thousands of events a
 * second for a large file, and as many for a folder of small ones. Each message is one a
 * subscribed client has to take in order, and over the desktop app's pipe the reply to an
 * unrelated request waits behind all of them. So events that come inside one interval leave
 * together, as an array, and the number of messages no longer follows the number of files.
 *
 * `itemOf` names the item a progress value reports on. A newer value of the same item replaces
 * the one held back: the values in between are not needed. `waits` tells which other events may
 * wait with them (a file started, a file done). Any other event (a list, an end) goes out at
 * once, after everything held back, so events always arrive in the order they were made.
 *
 * What is held back leaves at the end of its interval even when no further event comes: a
 * slow disk or a large chunk can keep the work quiet for seconds after a burst.
 *
 * `now` is a monotonic clock: the system clock can be set back, and an interval measured on it
 * would then last until the clock caught up again.
 */
export function coalesceProgress<T>(send: (events: T | T[]) => void, itemOf: (event: T) => string | undefined, waits: (event: T) => boolean = () => false, intervalMs: number = PROGRESS_EVENT_INTERVAL_MS, now: () => number = () => performance.now()): ProgressSink<T> {
	let held: T[] = [];
	const slots = new Map<string, number>();
	let lastSent = -Infinity;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const flush = (): void => {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
		if (held.length === 0) return;
		const events = held;
		held = [];
		slots.clear();
		lastSent = now();
		send(events.length === 1 ? events[0]! : events);
	};
	// A send from the timer has no caller to take its error, so one would end the process.
	const flushFromTimer = (): void => {
		try {
			flush();
		} catch (error) {
			console.warn('[API] A held progress event could not be sent:', (error as Error)?.message ?? error);
		}
	};
	const push = (event: T): void => {
		const item = itemOf(event);
		if (item === undefined && !waits(event)) {
			flush();
			send(event);
			return;
		}
		const slot = item === undefined ? undefined : slots.get(item);
		if (slot !== undefined) held[slot] = event;
		else {
			if (item !== undefined) slots.set(item, held.length);
			held.push(event);
		}
		const waited = now() - lastSent;
		if (held.length >= PROGRESS_BATCH_MAX || waited >= intervalMs) flush();
		// Never longer than one interval, whatever the clock says.
		else timer ??= setTimeout(flushFromTimer, Math.min(intervalMs, Math.max(0, intervalMs - waited)));
	};
	return Object.assign(push, { flush });
}

/** Run `work` with a progress sink and pass on what the sink still holds once the work has ended. */
export async function withProgress<T, R>(sink: ProgressSink<T>, work: (progress: (event: T) => void) => Promise<R>): Promise<R> {
	try {
		return await work(sink);
	} finally {
		sink.flush();
	}
}
