import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import { TOOL_OPTIONS } from '../command.ts';
import { ENTRIES } from '../commands.ts';
import { standIn } from './stand-in.ts';

const server = standIn();
const PATHS = ENTRIES.flatMap(entry => ('commands' in entry ? entry.commands.map(command => [`${entry.name} ${command.name}`, command] as const) : [[entry.name, entry] as const]));

/** The options a command prints in its help. */
async function offered(path: string): Promise<string[]> {
	const { out } = await server.bare([...path.split(' '), '--help']);
	return [...out.matchAll(/^ {2,6}(?:-\w, )?(--[a-z-]+)/gm)].map(match => match[1]!).filter(option => option !== '--help');
}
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

	for (const [path, command] of PATHS)
		it(`describes ${path} with exactly its options`, async () => {
			const block = section(path);
			expect(block).not.toEqual([]);
			const options = await offered(path);
			if ('start' in command) expect(options).not.toEqual([]);
			else expect(options).toEqual((command.options ?? []).map(option => option.name));
			expect(documented(block)).toEqual(options.sort());
		});

	// "Op" runs to the end of the line, so a second one on it would be printed inside the first.
	it('puts no optional part inside another', () => {
		expect(lines.filter(line => (line.match(/ Op /g)?.length ?? 0) > 1)).toEqual([]);
	});

	it('describes no command the tool does not have', () => {
		const items = lines.filter(line => line.startsWith('.It Ic ')).map(line => line.slice(7).split(/ (?:Op|Oo|Ar|Fl)\b/)[0]!);
		expect(items.sort()).toEqual([...PATHS.map(([path]) => path), 'help'].sort());
	});
});

describe('README.md', () => {
	const sections = readFileSync(join(import.meta.dir, '../README.md'), 'utf8').split(/^#+ /m);
	const rowOf = (text: string): string | undefined => text.match(/^\| `([a-z]+(?: [a-z]+)?)/m)?.[1];

	for (const [path] of PATHS)
		it(`has a row for ${path}, and all its options in the same section`, async () => {
			const section = sections.find(text => text.split('\n').some(line => rowOf(line) === path));
			expect(section).toBeDefined();
			// The console is described in its own section; what it takes is what every command takes.
			const missing = path === 'console' ? [] : (await offered(path)).filter(option => !new RegExp(`${option}(?![a-z-])`).test(section!));
			expect(missing).toEqual([]);
		});

	it('names no command the tool does not have', () => {
		const commands = sections.slice(
			sections.findIndex(text => text.startsWith('LISHs')),
			sections.findIndex(text => text.startsWith('Scripts'))
		);
		const rows = commands.flatMap(text => text.split('\n').map(rowOf)).filter(row => row !== undefined);
		expect(rows.sort()).toEqual([...PATHS.map(([path]) => path), 'help'].sort());
	});
});
