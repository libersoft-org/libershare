import { DEFAULT_API_URL, type API } from '@shared';
import type { APIClient } from './api-client.ts';
import { parseTimeoutMs, REQUEST_TIMEOUT_MS } from './api-client.ts';

/** The name the tool goes by in its own messages. */
export const TOOL_NAME = 'libershare-cli';

/**
 * A command line that cannot be carried out as typed. Guessing what was meant hides the mistake,
 * so the run ends instead, before anything is sent to the backend.
 */
export class Refusal extends Error {
	/** The command whose help shows the right form, as typed after the tool's name; empty for the help of the tool itself. */
	readonly helpOf: string;

	constructor(message: string, helpOf = '') {
		super(message);
		this.helpOf = helpOf;
	}
}

/**
 * A failure the tool has advice for. The message is printed as one line, whatever it quotes;
 * the advice is the tool's own words and follows on a line of its own.
 */
export class Advised extends Error {
	readonly advice: string;

	constructor(message: string, advice: string) {
		super(message);
		this.advice = advice;
	}
}

/** An option of a command or of the tool. */
export interface OptionSpec {
	/** As typed, e.g. `--sort`. */
	readonly name: string;
	/** What the help calls the value, e.g. `<field>`; an option without it is a switch. */
	readonly value?: string;
	readonly summary: string;
}

/** The open connection a command works over. */
export interface Connection {
	readonly api: API;
	readonly client: APIClient;
	/** The text without the token of the connection; for what the backend sent, before it is printed. */
	readonly redact: (text: string) => string;
}

/** One run of a command: what was typed after its name, and the ways out to the backend and the terminal. */
export interface Invocation {
	/** The arguments that are not options, in the order typed. */
	readonly args: readonly string[];
	/** Whether a switch was given. */
	has(option: string): boolean;
	/** The value of an option, when it was given. */
	value(option: string): string | undefined;
	/** Connect to the backend; later calls return the same connection. */
	connect(): Promise<Connection>;
	/** Whether `--json` was given, for a command that prints more than one outcome. */
	readonly json: boolean;
	/**
	 * Print the outcome: with `--json` the data as the backend sent it, otherwise the lines `text`
	 * makes of it. A string is one line: what would break it or steer the terminal is written out.
	 */
	show<T>(data: T, text: (data: T) => string | readonly string[]): void;
}

/** A command that reads its own command line here and answers through an {@link Invocation}. */
export interface Command {
	readonly name: string;
	/** One line for the lists of commands. */
	readonly summary: string;
	/** Arguments in order: `<required>` or `[optional]`. */
	readonly args?: readonly string[];
	readonly options?: readonly OptionSpec[];
	/** More to say in the help of the command, one line each. */
	readonly notes?: readonly string[];
	/** Returns the exit code; nothing stands for 0. */
	readonly run: (invocation: Invocation) => Promise<number | void>;
}

/** One of the older programs, which reads the rest of the command line itself and ends the run itself. */
export interface Program {
	readonly name: string;
	readonly summary: string;
	/** Whether the program talks to the backend, and so takes the address and the limit of the tool. */
	readonly connects: boolean;
	/** The options of the program that take a value: an option of the tool right after one stands where the value was left out. */
	readonly valued: readonly string[];
	/** @param program how the program's own help should name it. */
	readonly start: (argv: string[], program: string) => Promise<void>;
}

/** Commands under one name, e.g. `lish list` and `lish show` under `lish`. */
export interface Group {
	readonly name: string;
	readonly summary: string;
	readonly commands: readonly (Command | Program)[];
}

/** What the first word after the tool's name can stand for. */
export type Entry = Group | Command | Program;

/** The options the tool itself takes, on either side of a command. */
export const TOOL_OPTIONS: readonly OptionSpec[] = [
	{ name: '--url', value: '<url>', summary: `Backend WebSocket URL (default: LISH_URL, else ${DEFAULT_API_URL})` },
	{ name: '--timeout-ms', value: '<ms>', summary: `Give up on a request the backend has not answered for this long (default: ${REQUEST_TIMEOUT_MS})` },
	{ name: '--json', summary: 'Print what the backend answered as JSON; not for console, lish create and network create' },
	{ name: '--help', summary: 'Show help; -h for short, and after a command for the help of that command' },
	{ name: '--version', summary: 'Show the version' },
];

/**
 * JSON as the help shows it: quoted for the shell where one way of doing so is right in all of them. Windows hands
 * a program its arguments as one line of text, and each shell there writes the double quotes into it in its own way.
 */
export function shellJSON(text: string): string {
	return process.platform === 'win32' ? text : `'${text}'`;
}

/** What the help of a command that takes JSON adds on Windows. */
export const JSON_NOTES: readonly string[] = process.platform === 'win32' ? ['How the quotes of JSON are typed depends on the shell:', '  cmd                       "{\\"name\\":\\"value\\"}"', '  Windows PowerShell        \'{ \\"name\\":\\"value\\" }\'', '  PowerShell 7.3 and newer  \'{"name":"value"}\'', 'Windows PowerShell splits a value at its spaces unless there is a space outside the double quotes too, as after { here.'] : [];

/** What was given of {@link TOOL_OPTIONS}. */
export interface ToolOptions {
	url?: string;
	timeoutMs?: number;
	json: boolean;
	help: boolean;
	version: boolean;
}

/**
 * Take one option of the tool from the command line.
 *
 * @returns how many words it took, 0 when the word at `index` is not an option of the tool.
 */
export function takeToolOption(words: readonly string[], index: number, known: ReadonlySet<string>, into: ToolOptions, helpOf: string): number {
	const word = words[index];
	if (word === '--json') into.json = true;
	else if (word === '--help' || word === '-h') into.help = true;
	else if (word === '--version') into.version = true;
	else if (word === '--url') into.url = valueAt(words, index, known, helpOf);
	else if (word === '--timeout-ms') {
		try {
			into.timeoutMs = parseTimeoutMs(valueAt(words, index, known, helpOf));
		} catch (error) {
			throw new Refusal(error instanceof Error ? error.message : String(error), helpOf);
		}
	} else return 0;
	return word === '--url' || word === '--timeout-ms' ? 2 : 1;
}

/** The value of the option at `index`: the word after it. An option standing there means the value was left out. */
function valueAt(words: readonly string[], index: number, known: ReadonlySet<string>, helpOf: string): string {
	const value = words[index + 1];
	if (value === undefined || known.has(value)) throw new Refusal(`${words[index]} needs a value`, helpOf);
	return value;
}

/** What a command line of a {@link Command} holds once read. */
export interface ReadLine {
	readonly args: string[];
	readonly options: Map<string, string | true>;
}

/**
 * Read the words after a command's name: its own options, the options of the tool, and the
 * arguments. Everything after `--` is an argument, whatever it starts with.
 *
 * @throws a {@link Refusal} for an unknown option, a value left out, or a wrong number of arguments;
 * the count is not checked when the help or the version was asked for.
 */
export function readCommandLine(command: Command, words: readonly string[], tool: ToolOptions, helpOf: string): ReadLine {
	const own = new Map((command.options ?? []).map(option => [option.name, option]));
	const known = new Set([...own.keys(), ...TOOL_OPTIONS.map(option => option.name), '-h']);
	const args: string[] = [];
	const options = new Map<string, string | true>();
	for (let i = 0; i < words.length; i++) {
		const word = words[i]!;
		if (word === '--') {
			args.push(...words.slice(i + 1));
			break;
		}
		// No option starts with a digit, so "-1" is a number: the value of a setting, say.
		if (!word.startsWith('-') || word === '-' || /^-\.?\d/.test(word)) {
			args.push(word);
			continue;
		}
		const taken = takeToolOption(words, i, known, tool, helpOf);
		if (taken > 0) {
			i += taken - 1;
			continue;
		}
		const option = own.get(word);
		if (!option) throw new Refusal(unknownOption(word), helpOf);
		if (option.value) options.set(word, valueAt(words, i++, known, helpOf));
		else options.set(word, true);
	}
	if (tool.help || tool.version) return { args, options };
	const expected = command.args ?? [];
	const missing = expected.find((name, index) => name.startsWith('<') && args[index] === undefined);
	if (missing) throw new Refusal(`Missing ${missing}`, helpOf);
	if (args.length > expected.length) throw new Refusal(`Too many arguments: ${expected.length === 0 ? 'none is expected' : `at most ${expected.length} expected`}`, helpOf);
	return { args, options };
}

/** What to say about an option that is not known. What follows its name is left out: it may be a password or a token. */
export function unknownOption(word: string): string {
	const [name] = word.split('=', 1);
	return `Unknown option ${name}${name === word ? '' : '; an option and its value are written as two words'}`;
}

/** Lines of names and what they stand for, the names padded to one width. */
function listing(rows: readonly (readonly [string, string])[]): string[] {
	const width = Math.max(...rows.map(([name]) => name.length));
	return rows.map(([name, summary]) => `  ${name.padEnd(width)}  ${summary}`);
}

function optionRows(options: readonly OptionSpec[]): [string, string][] {
	return options.map(option => [option.value ? `${option.name} ${option.value}` : option.name, option.summary]);
}

/** The help of the tool: every command and every option of the tool. */
export function toolHelp(entries: readonly Entry[], version: string): string {
	return [`${TOOL_NAME} ${version} - command-line client of a running LiberShare backend`, '', `Usage: ${TOOL_NAME} [options] <command> [arguments]`, '', 'Commands:', ...listing([...entries.map(entry => [entry.name, entry.summary] as const), ['help', 'Show the help of a command']]), '', 'Options:', ...listing(optionRows(TOOL_OPTIONS)), '', 'The API token is read from LISH_TOKEN; one in the address of --url or LISH_URL goes before it.', 'An argument that starts with a dash goes after --.', `Run "${TOOL_NAME} <command> --help" for what a command takes.`].join('\n');
}

/** The help of a group: its commands. */
export function groupHelp(group: Group): string {
	return [`Usage: ${TOOL_NAME} ${group.name} <command> [arguments]`, '', group.summary, '', 'Commands:', ...listing(group.commands.map(command => [command.name, command.summary] as const)), '', `Run "${TOOL_NAME} ${group.name} <command> --help" for what a command takes.`].join('\n');
}

/** The help of one command. */
export function commandHelp(command: Command, path: string): string {
	const usage = [TOOL_NAME, path, ...(command.args ?? []), ...(command.options?.length ? ['[options]'] : [])].join(' ');
	const lines = [`Usage: ${usage}`, '', command.summary];
	if (command.notes?.length) lines.push('', ...command.notes);
	if (command.options?.length) lines.push('', 'Options:', ...listing(optionRows(command.options)));
	lines.push('', `The options of the tool apply too: --url, --timeout-ms, --json (see "${TOOL_NAME} --help").`);
	return lines.join('\n');
}
