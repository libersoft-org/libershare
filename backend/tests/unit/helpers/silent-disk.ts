import { spyOn } from 'bun:test';
import * as fsPromises from 'node:fs/promises';
import { sep } from 'node:path';

/** What a disk does before it falls silent. */
interface Before {
	/** How many answers it gives. */
	readonly answered?: number;
	/** After how many milliseconds it gives them. */
	readonly slow?: number;
	/** How many times as fast the waits for an answer run out. */
	readonly speed?: number;
}

/**
 * Have the disk at `directory` answer nothing until `answer` is called, as one of a server that is
 * off. The waits for an answer, four and five seconds, take 240 and 300 ms meanwhile. `asked` tells
 * how many questions wait, `ranOut` how many times the whole five seconds have passed.
 */
export function silence(directory: string, { answered = 0, slow = 0, speed = 50 / 3 }: Before = {}): { answer: () => void; asked: () => number; ranOut: () => number } {
	const gate = Promise.withResolvers<void>();
	let [left, asked, ranOut] = [answered, 0, 0];
	const spies = (['stat', 'realpath', 'lstat', 'readdir', 'statfs', 'readlink'] as const).map(name => {
		const original = fsPromises[name] as (path: string, ...rest: unknown[]) => Promise<unknown>;
		return spyOn(fsPromises, name).mockImplementation((async (path: string, ...rest: unknown[]) => {
			if (path !== directory && !String(path).startsWith(directory + sep)) return original(path, ...rest);
			if (left-- > 0) await Bun.sleep(slow);
			else {
				asked++;
				await gate.promise;
			}
			const found = (await original(path, ...rest)) as { dev?: number | bigint };
			// The test has one disk. This one is another.
			if (typeof found.dev === 'bigint') Object.defineProperty(found, 'dev', { value: found.dev + 1n });
			return found;
		}) as never);
	});
	const { setTimeout } = globalThis;
	const waiting = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0, ...rest: never[]) => {
		if (ms !== 4_000 && ms !== 5_000) return setTimeout(run, ms, ...rest);
		return setTimeout(() => {
			if (ms === 5_000) ranOut++;
			run();
		}, ms / speed);
	}) as never);
	return {
		answer: () => {
			for (const spy of [...spies, waiting]) spy.mockRestore();
			gate.resolve();
		},
		asked: () => asked,
		ranOut: () => ranOut,
	};
}
