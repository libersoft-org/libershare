#!/usr/bin/env bun
import { API, DEFAULT_API_URL, productVersion } from '@shared';
import { APIClient, CONNECT_HINT, displayURL, redactTokens } from './api-client.ts';
import { Advised, commandHelp, groupHelp, readCommandLine, Refusal, takeToolOption, TOOL_NAME, TOOL_OPTIONS, toolHelp, type Command, type Connection, type Entry, type Group, type Invocation, type Program, type ToolOptions, unknownOption } from './command.ts';
import { ENTRIES } from './commands.ts';
import { clean, json } from './output.ts';

/** A failure with a message that is complete as it stands: no "Error:" in front of it. */
class Plain extends Advised {
	constructor(message: string, advice = '') {
		super(message, advice);
	}
}

function showVersion(): number {
	console.log(`${TOOL_NAME} ${productVersion}`);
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

/** Everything the tool prints about a failure goes through here: a token never reaches the terminal. */
/**
 * {@link redact} for the data of an answer. A token of a few characters is left to its `token` field
 * there: the same characters occur in IDs and paths, and a script could not use those any more.
 */
function redactData(text: string, tool: ToolOptions): string {
	const { url } = address(tool);
	const long = (token: string | null | undefined): token is string => !!token && token.length >= 8;
	const fromURL = URL.canParse(url) ? new URL(url).searchParams.get('token') : null;
	const fromEnv = process.env['LISH_TOKEN'];
	return redactTokens(text, long(fromURL) ? url : '', long(fromEnv) ? fromEnv : undefined);
}

function redact(text: string, tool: ToolOptions): string {
	return redactTokens(text, address(tool).url, process.env['LISH_TOKEN']);
}

async function open(tool: ToolOptions): Promise<Connection> {
	const { url, source } = address(tool);
	let client: APIClient;
	try {
		client = new APIClient(url, { requestTimeoutMs: tool.timeoutMs });
	} catch (error) {
		throw new Plain(String(error instanceof Error ? error.message : error).replace(/^Invalid --url/, `Invalid ${source}`));
	}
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
		console.log(commandHelp(command, path));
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
			if (tool.json) return console.log(json(data, 2, text => redactData(text, tool)));
			const lines = text(data);
			// What the backend keeps was written by others: a line of text is cleaned here, as JSON is where it is made.
			console.log((typeof lines === 'string' ? [lines] : lines).map(line => redactData(clean(line), tool)).join('\n'));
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
 * nothing is returned for the tool to exit with.
 */
async function startProgram(program: Program, path: string, words: readonly string[], tool: ToolOptions): Promise<undefined> {
	if (tool.json) throw new Refusal(`--json is not available for ${path}`, path);
	const argv = [...words];
	// Given before the command, these are the tool's. They go in front: the program takes the same
	// ones after its name, and of two it uses the later.
	if (program.connects) {
		const { url } = address(tool);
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
		let at = 0;
		while (at < argv.length && argv[at]!.startsWith('-')) {
			const taken = takeToolOption(argv, at, known, tool, '');
			if (taken === 0) throw new Refusal(unknownOption(argv[at]!));
			at += taken;
		}
		if (tool.version) return showVersion();
		let words = argv.slice(at);
		if (words[0] === 'help') {
			words = words.slice(1);
			tool.help = true;
		}
		const name = words[0];
		if (name === undefined) {
			console.log(toolHelp(ENTRIES, productVersion));
			return tool.help ? 0 : 1;
		}
		const entry = ENTRIES.find(entry => entry.name === name);
		if (!entry) throw new Refusal(`Unknown command "${name}"`);
		if (!isGroup(entry)) return await (isProgram(entry) ? startProgram(entry, name, words.slice(1), tool) : runCommand(entry, name, words.slice(1), tool));
		// The options of the tool may stand between the group and its command, too.
		let next = 1;
		while (next < words.length && words[next]!.startsWith('-')) {
			const taken = takeToolOption(words, next, known, tool, name);
			if (taken === 0) throw new Refusal(unknownOption(words[next]!), name);
			next += taken;
		}
		if (tool.version) return showVersion();
		const sub = words[next];
		if (sub === undefined) {
			console.log(groupHelp(entry));
			return tool.help ? 0 : 1;
		}
		const command = entry.commands.find(command => command.name === sub);
		if (!command) throw new Refusal(`Unknown command "${name} ${sub}"`, name);
		const path = `${name} ${sub}`;
		return await (isProgram(command) ? startProgram(command, path, words.slice(next + 1), tool) : runCommand(command, path, words.slice(next + 1), tool));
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
