import type { Stream } from '@libp2p/interface';
import { Uint8ArrayList } from 'uint8arraylist';

/** One end of an in-memory duplex stream, just enough for the length-prefixed catalog protocols. */
class MemoryStreamEnd {
	status = 'open';
	writeBufferLength = 0;
	peer!: MemoryStreamEnd;
	private readonly queue: Uint8Array[] = [];
	private readonly waiting: Array<(result: IteratorResult<Uint8Array>) => void> = [];
	private ended = false;

	send(data: Uint8ArrayList | Uint8Array): boolean {
		this.peer.push(data instanceof Uint8ArrayList ? data.subarray() : data);
		return true;
	}

	private push(bytes: Uint8Array): void {
		const waiter = this.waiting.shift();
		if (waiter) waiter({ done: false, value: bytes });
		else this.queue.push(bytes);
	}

	private end(): void {
		this.ended = true;
		for (const waiter of this.waiting.splice(0)) waiter({ done: true, value: undefined });
	}

	async close(): Promise<void> {
		this.status = 'closed';
		this.peer.end();
	}

	abort(): void {
		this.status = 'closed';
		this.peer.end();
		this.end();
	}

	addEventListener(): void {}
	removeEventListener(): void {}

	[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
		return {
			next: () => (this.queue.length > 0 ? Promise.resolve({ done: false, value: this.queue.shift()! }) : this.ended ? Promise.resolve({ done: true, value: undefined }) : new Promise<IteratorResult<Uint8Array>>(resolve => this.waiting.push(resolve))),
			return: async () => ({ done: true, value: undefined }),
		};
	}
}

/** Two connected in-memory streams: what one sends the other reads. */
export function memoryStreamPair(): [Stream, Stream] {
	const a = new MemoryStreamEnd();
	const b = new MemoryStreamEnd();
	a.peer = b;
	b.peer = a;
	return [a as unknown as Stream, b as unknown as Stream];
}
