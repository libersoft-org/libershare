import { spyOn } from 'bun:test';
import * as fsPromises from 'node:fs/promises';
import { sep } from 'node:path';

/**
 * Have the disk at `directory` answer nothing until `answer` is called, as one of a server that is
 * off. The wait for an answer, five seconds, takes 300 ms meanwhile. `asked` tells how many questions wait.
 * With `answered`, it falls silent only after that many answers.
 */
export function silence(directory: string, answered = 0): { answer: () => void; asked: () => number } {
	const gate = Promise.withResolvers<void>();
	let asked = 0;
	const spies = (['stat', 'realpath', 'lstat', 'readdir'] as const).map(name => {
		const original = fsPromises[name] as (path: string, ...rest: unknown[]) => Promise<unknown>;
		return spyOn(fsPromises, name).mockImplementation((async (path: string, ...rest: unknown[]) => {
			if ((path === directory || String(path).startsWith(directory + sep)) && answered-- <= 0) {
				asked++;
				await gate.promise;
			}
			return original(path, ...rest);
		}) as never);
	});
	const { setTimeout } = globalThis;
	const waiting = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0, ...rest: never[]) => setTimeout(run, ms === 5_000 ? 300 : ms, ...rest)) as never);
	return {
		answer: () => {
			for (const spy of [...spies, waiting]) spy.mockRestore();
			gate.resolve();
		},
		asked: () => asked,
	};
}
