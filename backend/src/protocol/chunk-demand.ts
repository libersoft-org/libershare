import type { ChunkID } from '@shared';

/** What one reader waits for. */
interface ReaderDemand {
	/** Chunks a read is blocked on right now. */
	readonly blocking: readonly ChunkID[];
	/** The chunks the reader will want next. */
	readonly ahead: readonly ChunkID[];
}

/**
 * The chunks that readers of one LISH wait for. A media session writes here what its reads are
 * blocked on; the chunk downloader of the LISH serves that before its own queue. The object is
 * owned by whoever starts the download and outlives single runs of it, so demand set while no
 * peer is connected is still there when one arrives.
 */
export class ChunkDemand {
	private readonly readers = new Map<object, ReaderDemand>();
	private readonly listeners = new Set<() => void>();
	private streaming = false;

	/**
	 * Whether the download fetches only what readers ask for. With no demand such a download
	 * waits; it does not go on to the rest of the LISH and it does not finish.
	 */
	get streamOnly(): boolean {
		return this.streaming;
	}

	set streamOnly(value: boolean) {
		if (this.streaming === value) return;
		this.streaming = value;
		this.notify();
	}

	/** Whether any reader is registered, waiting or not. */
	get active(): boolean {
		return this.readers.size > 0;
	}

	/** Set what a reader waits for; replaces what it said before. */
	set(reader: object, blocking: readonly ChunkID[], ahead: readonly ChunkID[] = []): void {
		// Re-inserted, so the reader that asked last is served first: after a seek the player's
		// new read matters, and the old one is about to be cancelled.
		const before = this.readers.get(reader);
		this.readers.delete(reader);
		this.readers.set(reader, { blocking, ahead });
		// A reader that wanted nothing and still wants nothing gives the download nothing new to do.
		if (before && before.blocking.length + before.ahead.length + blocking.length + ahead.length === 0) return;
		this.notify();
	}

	/** Forget a reader that got its data or went away. */
	clear(reader: object): void {
		if (this.readers.delete(reader)) this.notify();
	}

	/** Chunks reads are blocked on, the newest reader's first. */
	blocking(): ChunkID[] {
		return [...this.readers.values()].reverse().flatMap(demand => demand.blocking);
	}

	/** Chunks readers will want next, the newest reader's first. */
	ahead(): ChunkID[] {
		return [...this.readers.values()].reverse().flatMap(demand => demand.ahead);
	}

	/** Call `listener` on every change of the demand or the mode. Returns the function that removes it. */
	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** Resolves at the next change, or when `signal` aborts. */
	wait(signal: AbortSignal): Promise<void> {
		if (signal.aborted) return Promise.resolve();
		return new Promise(resolve => {
			const done = (): void => {
				signal.removeEventListener('abort', done);
				remove();
				resolve();
			};
			const remove = this.onChange(done);
			signal.addEventListener('abort', done, { once: true });
		});
	}

	private notify(): void {
		for (const listener of [...this.listeners]) listener();
	}
}
