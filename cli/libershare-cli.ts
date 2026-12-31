#!/usr/bin/env bun
import { API, DEFAULT_API_URL, productVersion } from '@shared';
import { APIClient, CONNECT_HINT, displayURL, redactAnswer, redactTokens } from './api-client.ts';
import { Advised, commandHelp, groupHelp, readCommandLine, Refusal, takeToolOption, TOOL_NAME, TOOL_OPTIONS, toolHelp, type Command, type Connection, type Entry, type Group, type Invocation, type Program, type ToolOptions, unknownOption } from './command.ts';
import { ENTRIES } from './commands.ts';
import { clean, json, print } from './output.ts';

/** A failure with a message that is complete as it stands: no "Error:" in front of it. */
class Plain extends Advised {
	constructor(message: string, advice = '') {
		super(message, advice);
	}
}

function showVersion(): number {
	print(`${TOOL_NAME} ${productVersion}`);
	return 0;
}

function isGroup(entry: Entry): entry is Group {
	return 'commands' in entry;
}

function isProgram(entry: Command | Program): entry is Program {
	return 'start' in entry;
}

/** The backend's address and where it came from, for the message about one that cannot be read. */
function address(tool: ToolOptions): { url: string; source: string } {
	if (tool.url !== undefined) return { url: tool.url, source: '--url' };
	const fromEnv = process.env['LISH_URL'];
	return fromEnv ? { url: fromEnv, source: 'LISH_URL' } : { url: DEFAULT_API_URL, source: '--url' };
}

/** {@link redactAnswer} for the backend the tool talks to. */
function redactData(text: string, tool: ToolOptions): string {
	return redactAnswer(text, address(tool).url, process.env['LISH_TOKEN']);
}

/** Everything the tool prints about a failure goes through here: a token never reaches the terminal. */
function redact(text: string, tool: ToolOptions): string {
	return redactTokens(text, address(tool).url, process.env['LISH_TOKEN']);
}

/** A client for the backend the tool talks to, not connected yet. */
function clientOf(tool: ToolOptions): APIClient {
	const { url, source } = address(tool);
	try {
		return new APIClient(url, { requestTimeoutMs: tool.timeoutMs });
	} catch (error) {
		throw new Plain(String(error instanceof Error ? error.message : error).replace(/^Invalid --url/, `Invalid ${source}`));
	}
}

async function open(tool: ToolOptions): Promise<Connection> {
	const { url, source } = address(tool);
	const client = clientOf(tool);
	try {
		await client.connect();
	} catch (error) {
		// The address is named: one from LISH_URL or the default was never typed, so it is not on the screen.
		throw new Plain(`Failed to connect to ${displayURL(url)}${source === 'LISH_URL' ? ' (from LISH_URL)' : ''}: ${error instanceof Error ? error.message : String(error)}`, CONNECT_HINT);
	}
	return { api: new API(client), client, redact: text => redactData(text, tool) };
}

/** Run a command that answers through an {@link Invocation}; the connection it opened is closed on the way out. */
async function runCommand(command: Command, path: string, words: readonly string[], tool: ToolOptions): Promise<number> {
	const line = readCommandLine(command, words, tool, path);
	if (tool.help) {
		print(commandHelp(command, path));
		return 0;
	}
	if (tool.version) return showVersion();
	let connection: Promise<Connection> | undefined;
	const invocation: Invocation = {
		args: line.args,
		json: tool.json,
		has: option => line.options.has(option),
		value: option => {
			const value = line.options.get(option);
			return typeof value === 'string' ? value : undefined;
		},
		connect: () => (connection ??= open(tool)),
		show: (data, text) => {
			if (tool.json) return print(json(data, 2, text => redactData(text, tool)));
			const lines = text(data);
			// What the backend keeps was written by others: a line of text is cleaned here, as JSON is where it is made.
			print((typeof lines === 'string' ? [lines] : lines).map(line => redactData(clean(line), tool)).join('\n'));
		},
	};
	try {
		return (await command.run(invocation)) ?? 0;
	} finally {
		// Not awaited when it failed: the failure of the connection is what the command already reported.
		void connection?.then(
			open => open.client.close(),
			() => {}
		);
	}
}

/**
 * Hand the command line to one of the older programs. It prints and ends the run on its own, so
 * nothing is returned for the tool to exit with. They know neither the version, which is shown here, nor JSON.
 */
async function startProgram(program: Program, path: string, words: readonly string[], tool: ToolOptions): Promise<number | undefined> {
	const end = words.indexOf('--');
	const options = end < 0 ? words : words.slice(0, end);
	const left = options.find((word, at) => program.valued.includes(word) && ['--version', '--json'].includes(options[at + 1] ?? ''));
	if (left) throw new Refusal(`${left} needs a value`, path);
	if (options.includes('--version')) return showVersion();
	if (tool.json || options.includes('--json')) throw new Refusal(`--json is not available for ${path}`, path);
	const argv = [...words];
	// Given before the command, these are the tool's. They go in front: the program takes the same
	// ones after its name, and of two it uses the later.
	if (program.connects) {
		const { url } = address(tool);
		// The program would call one from LISH_URL that cannot be read its --url. Its help and an address given to it need none.
		if (tool.url === undefined && !tool.help && !words.some(word => ['--url', '-u', '--help', '-h'].includes(word))) clientOf(tool);
		if (tool.url !== undefined || process.env['LISH_URL']) argv.unshift('--url', url);
		if (tool.timeoutMs !== undefined) argv.unshift('--timeout-ms', String(tool.timeoutMs));
	}
	if (tool.help) argv.push('--help');
	await program.start(argv, `${TOOL_NAME} ${path}`);
	return undefined;
}

/**
 * Carry out one command line.
 *
 * @returns the exit code, or nothing when one of the older programs took over and ends the run itself.
 */
export async function main(argv: readonly string[]): Promise<number | undefined> {
	const tool: ToolOptions = { json: false, help: false, version: false };
	try {
		const known = new Set([...TOOL_OPTIONS.map(option => option.name), '-h']);
		/** The words from `at` on that follow the options of the tool there. */
		const afterOptions = (words: readonly string[], at: number, path = ''): string[] => {
			while (at < words.length && words[at]!.startsWith('-')) {
				const taken = takeToolOption(words, at, known, tool, path);
				if (taken === 0) throw new Refusal(unknownOption(words[at]!), path);
				at += taken;
			}
			return words.slice(at);
		};
		let words = afterOptions(argv, 0);
		while (!tool.version && words[0] === 'help') {
			tool.help = true;
			words = afterOptions(words, 1);
		}
		if (tool.version) return showVersion();
		const name = words[0];
		if (name === undefined) {
			print(toolHelp(ENTRIES, productVersion));
			return tool.help ? 0 : 1;
		}
		const entry = ENTRIES.find(entry => entry.name === name);
		if (!entry) throw new Refusal(`Unknown command "${name}"`);
		if (!isGroup(entry)) return await (isProgram(entry) ? startProgram(entry, name, words.slice(1), tool) : runCommand(entry, name, words.slice(1), tool));
		// The options of the tool may stand between the group and its command, too.
		const [sub, ...rest] = afterOptions(words, 1, name);
		if (tool.version) return showVersion();
		if (sub === undefined) {
			print(groupHelp(entry));
			return tool.help ? 0 : 1;
		}
		const command = entry.commands.find(command => command.name === sub);
		if (!command) throw new Refusal(`Unknown command "${name} ${sub}"`, name);
		const path = `${name} ${sub}`;
		return await (isProgram(command) ? startProgram(command, path, rest, tool) : runCommand(command, path, rest, tool));
	} catch (error) {
		if (error instanceof Refusal) {
			console.error(redact(clean(`Error: ${error.message}`), tool));
			console.error(`See "${[TOOL_NAME, error.helpOf, '--help'].filter(Boolean).join(' ')}".`);
			return 1;
		}
		const code = (error as { code?: unknown }).code;
		const detail = (error as { detail?: unknown }).detail;
		// One line, whatever the message quotes: an ID or a name from the backend may hold a line break.
		const message = clean(typeof code === 'string' && typeof detail === 'string' ? `${code}: ${detail}` : error instanceof Error ? error.message : String(error));
		console.error(redact(error instanceof Plain ? message : `Error: ${message}`, tool));
		if (error instanceof Advised && error.advice) console.error(error.advice);
		return 1;
	}
}

if (import.meta.main) {
	const code = await main(process.argv.slice(2));
	if (code !== undefined) process.exit(code);
}
