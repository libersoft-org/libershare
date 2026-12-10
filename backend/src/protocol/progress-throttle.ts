/** Shortest gap between two progress events of one key. */
export const PROGRESS_INTERVAL_MS = 100;

interface KeyState<T> {
	/** When the last value of the key went out, on the throttle's clock. */
	sentAt: number;
	/** The newest value that has not gone out yet. */
	held: T | undefined;
	timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Passes on progress values at most once per `intervalMs` for each key.
 *
 * The first value of a key goes out at once, and so does a value that comes after a quiet
 * interval. A value that comes sooner is held back and a newer one replaces it. What is held
 * goes out when the interval ends, whether or not anything else comes: a burst of chunks can be
 * followed by seconds of silence, and the last value must not wait for the next chunk.
 *
 * `now` must not go backwards, so the default is `performance.now()`, not `Date.now()`: system
 * time set back by an hour would otherwise hold a value for that hour. The wait is capped at
 * `intervalMs` all the same.
 */
export class ProgressThrottle<T extends object> {
	private readonly keys = new Map<string, KeyState<T>>();
	private readonly send: (value: T) => void;
	private readonly now: () => number;
	private readonly intervalMs: number;

	constructor(send: (value: T) => void, now: () => number = () => performance.now(), intervalMs: number = PROGRESS_INTERVAL_MS) {
		this.send = send;
		this.now = now;
		this.intervalMs = intervalMs;
	}

	/** Takes the newest value of `key`. */
	push(key: string, value: T): void {
		const now = this.now();
		const state = this.keys.get(key);
		if (!state) {
			this.keys.set(key, { sentAt: now, held: undefined, timer: undefined });
			this.emit(value);
			return;
		}
		if (state.timer !== undefined) {
			state.held = value;
			return;
		}
		const waited = now - state.sentAt;
		if (waited >= this.intervalMs) {
			state.sentAt = now;
			this.emit(value);
			return;
		}
		state.held = value;
		state.timer = setTimeout(() => this.release(state), Math.min(this.intervalMs, this.intervalMs - waited));
	}

	/** Sends what `key` still holds and forgets the key. Call it when the work the key reports on ends. */
	flush(key: string): void {
		const state = this.keys.get(key);
		if (!state) return;
		this.keys.delete(key);
		clearTimeout(state.timer);
		if (state.held !== undefined) this.emit(state.held);
	}

	/** Drops every value held back and stops every timer. */
	clear(): void {
		for (const state of this.keys.values()) clearTimeout(state.timer);
		this.keys.clear();
	}

	/** Number of keys whose value waits for its timer. */
	get pending(): number {
		let count = 0;
		for (const state of this.keys.values()) if (state.timer !== undefined) count++;
		return count;
	}

	private release(state: KeyState<T>): void {
		state.timer = undefined;
		const value = state.held;
		if (value === undefined) return;
		state.held = undefined;
		state.sentAt = this.now();
		this.emit(value);
	}

	/** A receiver that fails must not stop the work that reports to it, and nothing may throw out of a timer. */
	private emit(value: T): void {
		try {
			this.send(value);
		} catch (error) {
			console.error(`[Progress] sending a progress event failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}
