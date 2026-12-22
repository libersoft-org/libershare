import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { TOOL_OPTIONS } from '../command.ts';
import { ENTRIES } from '../commands.ts';
import { standIn } from './stand-in.ts';

const server = standIn();
const lines = readFileSync(join(import.meta.dir, '../libershare-cli.1'), 'utf8').split('\n');

/** The options that have an item of their own in these lines. */
function documented(block: readonly string[]): string[] {
	return block.flatMap(line => (line.startsWith('.It Fl ') ? [...line.matchAll(/(?:^| )-([a-z][a-z-]+)/g)].map(match => `--${match[1]}`) : [])).sort();
}

/** The lines from the item of a command to the next command or heading. */
function section(path: string): string[] {
	const start = lines.findIndex(line => line === `.It Ic ${path}` || line.startsWith(`.It Ic ${path} `));
	if (start === -1) return [];
	const rest = lines.slice(start + 1);
	const end = rest.findIndex(line => /^\.(It Ic|S[hs]) /.test(line));
	return rest.slice(0, end);
}

describe('the manual page', () => {
	it('lists the options of the tool', () => {
		const commands = lines.indexOf('.Sh COMMANDS');
		expect(documented(lines.slice(0, commands))).toEqual(TOOL_OPTIONS.map(option => option.name).sort());
	});

	for (const entry of ENTRIES) {
		for (const [path, command] of 'commands' in entry ? entry.commands.map(command => [`${entry.name} ${command.name}`, command] as const) : [[entry.name, entry] as const]) {
			it(`describes ${path} with exactly its options`, async () => {
				const block = section(path);
				expect(block).not.toEqual([]);
				if ('start' in command) {
					const { out } = await server.bare([...path.split(' '), '--help']);
					const options = [...out.matchAll(/^ {2,6}(?:-\w, )?(--[a-z-]+)/gm)].map(match => match[1]!).filter(option => option !== '--help');
					expect(options).not.toEqual([]);
					expect(documented(block)).toEqual(options.sort());
				} else expect(documented(block)).toEqual((command.options ?? []).map(option => option.name).sort());
			});
		}
	}

	// "Op" runs to the end of the line, so a second one on it would be printed inside the first.
	it('puts no optional part inside another', () => {
		expect(lines.filter(line => (line.match(/ Op /g)?.length ?? 0) > 1)).toEqual([]);
	});

	it('describes no command the tool does not have', () => {
		const paths = ENTRIES.flatMap(entry => ('commands' in entry ? entry.commands.map(command => `${entry.name} ${command.name}`) : [entry.name]));
		const items = lines.filter(line => line.startsWith('.It Ic ')).map(line => line.slice(7).split(/ (?:Op|Oo|Ar|Fl)\b/)[0]!);
		expect(items.sort()).toEqual([...paths, 'help'].sort());
	});
});
