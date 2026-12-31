import { afterAll, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { productVersion } from '@shared';
import { ENTRIES } from '../commands.ts';
import { LIST } from './samples.ts';
import { Failure, standIn, toolCommand } from './stand-in.ts';

/**
 * The tool as a whole: help at every level, command lines it cannot read, how it finds and
 * reaches the backend, and the three older programs it carries.
 */

const server = standIn();
// A closed port: connecting to it fails at once.
const NOWHERE = 'ws://127.0.0.1:1';
const PEER = '/ip4/192.0.2.10/tcp/9090/p2p/QmYyQSo1c1Ym7orWxLYvCrM2EmxFTANf8wXmmE7DWjhx5N';
const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'libershare-cli-tool-')));
afterAll(() => rmSync(fixture, { recursive: true }));
/** For a run that writes a network file: the file and the lock it takes for that go into the fixture. */
const inFixture = { cwd: fixture, env: { TMPDIR: fixture, TEMP: fixture, TMP: fixture } };

/** Every command line that names a command: `lish list`, `console`, ... */
const COMMAND_LINES = ENTRIES.flatMap(entry => ('commands' in entry ? entry.commands.map(command => [entry.name, command.name]) : [[entry.name]]));

it('shows every command in the top-level help', async () => {
	const { code, out, err } = await server.bare(['--help']);
	for (const entry of ENTRIES) expect(out).toContain(`\n  ${entry.name} `);
	expect(out).toContain('Usage: libershare-cli [options] <command> [arguments]');
	expect(out).toContain('LISH_TOKEN');
	expect(out).toContain('LISH_URL');
	expect(err).toBe('');
	expect(code).toBe(0);
});

it('shows the same help for -h and for the help command', async () => {
	const long = await server.bare(['--help']);
	expect((await server.bare(['-h'])).out).toBe(long.out);
	for (const more of [[], ['--help'], ['-h'], ['help'], ['--url', 'ws://localhost:1']]) expect((await server.bare(['help', ...more])).out).toBe(long.out);
});

it('shows the help and fails when no command is given', async () => {
	const { code, out } = await server.bare([]);
	expect(out).toContain('Usage: libershare-cli [options] <command> [arguments]');
	expect(code).toBe(1);
});

it('shows the version', async () => {
	const { code, out } = await server.bare(['--version']);
	expect(out.trim()).toBe(`libershare-cli ${productVersion}`);
	expect(code).toBe(0);
});

it('lists the commands of a group in its help', async () => {
	for (const entry of ENTRIES) {
		if (!('commands' in entry)) continue;
		const { code, out } = await server.bare([entry.name, '--help']);
		expect(out).toContain(`Usage: libershare-cli ${entry.name} <command> [arguments]`);
		for (const command of entry.commands) expect(out).toContain(`\n  ${command.name} `);
		expect(code).toBe(0);
	}
});

it('shows the help of a group and fails when the group gets no command', async () => {
	const { code, out } = await server.bare(['lish']);
	expect(out).toContain('Usage: libershare-cli lish <command> [arguments]');
	expect(code).toBe(1);
});

it('has help for every command, shown without connecting', async () => {
	expect(COMMAND_LINES.length).toBeGreaterThan(3);
	for (const line of COMMAND_LINES) {
		const { code, out } = await server.run(...line, '--help');
		expect(out).toContain(`Usage: libershare-cli ${line.join(' ')}`);
		expect(code).toBe(0);
	}
	expect(server.handshakes).toHaveLength(0);
});

it('shows the same help through the help command', async () => {
	expect((await server.bare(['help', 'lish', 'list'])).out).toBe((await server.bare(['lish', 'list', '--help'])).out);
	expect((await server.bare(['help', 'lish'])).out).toBe((await server.bare(['lish', '--help'])).out);
});

it('refuses a command it does not know', async () => {
	const { code, out, err } = await server.run('lishes', 'list');
	expect(err).toContain('Error: Unknown command "lishes"');
	expect(err).toContain('See "libershare-cli --help".');
	expect(out).toBe('');
	expect(code).toBe(1);
});

it('refuses a command a group does not have', async () => {
	const { code, err } = await server.run('lish', 'lsit');
	expect(err).toContain('Error: Unknown command "lish lsit"');
	expect(err).toContain('See "libershare-cli lish --help".');
	expect(code).toBe(1);
});

it('refuses an option of the tool it does not know', async () => {
	const { code, out, err } = await server.bare(['--bogus', 'lish', 'list']);
	expect(err.trim().split('\n')).toEqual(['Error: Unknown option --bogus', 'See "libershare-cli --help".']);
	expect(out).toBe('');
	expect(code).toBe(1);
});

it('writes out the control characters of a command line it refuses', async () => {
	const { err } = await server.bare(['lish', 'li\u001b[2Jst\nError: forged']);
	expect(err.trim().split('\n')).toEqual(['Error: Unknown command "lish li\\x1b[2Jst\\x0aError: forged"', 'See "libershare-cli lish --help".']);
});

it('says in the help of a command that the options of the tool apply to it', async () => {
	const { out } = await server.bare(['lish', 'list', '--help']);
	expect(out).toContain('The options of the tool apply too: --url, --timeout-ms, --json (see "libershare-cli --help").');
});

it('refuses --json for the programs it carries, which print text only, and says so in its help', async () => {
	expect((await server.run('--help')).out).toContain('not for console, lish create and network create');
	for (const [path, words] of ['console', 'lish create', 'network create'].flatMap(
		path =>
			[
				[path, ['--json', ...path.split(' ')]],
				[path, [...path.split(' '), '--json']],
			] as const
	)) {
		const { code, out, err } = await server.run(...words);
		expect(err.trim().split('\n')).toEqual([`Error: --json is not available for ${path}`, `See "libershare-cli ${path} --help".`]);
		expect(out).toBe('');
		expect(code).toBe(1);
	}
	expect(server.handshakes).toHaveLength(0);
});

it('refuses an option the command does not have, before it connects', async () => {
	const { code, out, err } = await server.run('lish', 'list', '--sorted');
	expect(err).toContain('Error: Unknown option --sorted');
	expect(err).toContain('See "libershare-cli lish list --help".');
	expect(out).toBe('');
	expect(code).toBe(1);
	expect(server.handshakes).toHaveLength(0);
});

it('refuses an option left without its value', async () => {
	for (const line of [
		['lish', 'list', '--sort'],
		['lish', 'list', '--sort', '--desc'],
		['lish', 'list', '--url'],
		['lish', 'create', '--description', '--version', '--input', 'data'],
		['lish', 'create', '--timeout-ms', '--json'],
		['network', 'create', '--bootstrap', '--version'],
		['console', '-u', '--version'],
	]) {
		const { code, err } = await server.bare(line);
		expect(err + line.join(' ')).toContain(`${line.find(word => word.startsWith('-'))} needs a value`);
		expect(code).toBe(1);
	}
});

it('refuses a command line with an argument missing or left over', async () => {
	const missing = await server.run('lish', 'show');
	expect(missing.err).toContain('Error: Missing <lish>');
	expect(missing.code).toBe(1);
	const extra = await server.run('lish', 'show', 'one', 'two');
	expect(extra.err).toContain('Error: Too many arguments: at most 1 expected');
	expect(extra.err).not.toContain('two');
	expect(extra.code).toBe(1);
	expect(server.handshakes).toHaveLength(0);
});

it('takes what follows -- as arguments, not options', async () => {
	server.answer({ 'lishs.list': { items: [], verifying: null, pendingVerification: [], moving: [], uploadEnabled: [], downloadEnabled: [] } });
	const { err } = await server.run('lish', 'show', '--', '--odd-id');
	expect(server.sent('lishs.list')).toHaveLength(1);
	expect(err).toContain('No LISH with the ID --odd-id');
});

it('says what to check when it cannot connect', async () => {
	const { code, out, err } = await server.bare(['--url', NOWHERE, 'lish', 'list']);
	expect(err).toContain(`Failed to connect to ${NOWHERE}/: WebSocket connection failed`);
	expect(err).toContain('Check that the backend runs at this address and that LISH_TOKEN holds its token.');
	expect(out).toBe('');
	expect(code).toBe(1);
});

it('names the address it could not reach when the address was not typed', async () => {
	const fromVariable = await server.bare(['lish', 'list'], { env: { LISH_URL: NOWHERE } });
	expect(fromVariable.err).toContain(`Failed to connect to ${NOWHERE}/ (from LISH_URL): WebSocket connection failed`);
	const withToken = await server.bare(['--url', `${NOWHERE}/?token=typed-secret`, 'lish', 'list']);
	expect(withToken.err).toContain(`Failed to connect to ${NOWHERE}/`);
	expect(withToken.err).not.toContain('typed-secret');
	const withPassword = await server.bare(['lish', 'list'], { env: { LISH_URL: NOWHERE.replace('ws://', 'ws://operator:hidden@') } });
	expect(withPassword.err).toContain('Failed to connect to ');
	expect(withPassword.err).not.toMatch(/operator|hidden/);
});

it('refuses an address it cannot read', async () => {
	const { code, err } = await server.bare(['--url', 'not an address', 'lish', 'list']);
	// The whole of it: this failure has no advice, and no empty line stands in for one.
	expect(err).toBe('Invalid --url: the URL cannot be parsed\n');
	expect(code).toBe(1);
});

for (const command of [['lish', 'list'], ['lish', 'create', '--input', '/data/film'], ['console']])
	it(`names LISH_URL when the address ${command.slice(0, 2).join(' ')} cannot read came from there`, async () => {
		const { code, out, err } = await server.bare(command, { env: { LISH_URL: 'not an address' } });
		expect(err).toBe('Invalid LISH_URL: the URL cannot be parsed\n');
		expect(out).toBe('');
		expect(code).toBe(1);
	});

it('refuses an empty address, as from a variable that is not set, instead of taking another one', async () => {
	for (const words of [
		['--url', '', 'lish', 'list'],
		['--url', '', 'lish', 'create', '--input', '/data/film', '--add-to-sharing'],
		['lish', 'create', '--input', '/data/film', '--add-to-sharing', '--url', ''],
		['--url', '', 'console'],
	]) {
		const { code, err } = await server.bare(words, { env: { LISH_URL: server.url } });
		expect(err).toContain('Invalid --url: the URL cannot be parsed');
		expect(code).toBe(1);
	}
	expect(server.handshakes).toHaveLength(0);
});

it('needs no address from LISH_URL for the help of an older program or when one is given to it', async () => {
	const env = { LISH_URL: 'not an address' };
	for (const words of [
		['console', '--help'],
		['--help', 'lish', 'create'],
	])
		expect(await server.bare(words, { env })).toMatchObject({ code: 0, err: '' });
	expect(await server.bare(['console', '-u', NOWHERE], { env })).toMatchObject({ code: 1, out: `Connecting to ${NOWHERE}/...\n` });
});

it('prints the whole of a long answer before it ends', async () => {
	const items = Array.from({ length: 20_000 }, (_, index) => ({ id: `id-${index}`, name: `Item ${index}`, created: '2026-01-01T00:00:00.000Z', totalSize: index, fileCount: 1, directoryCount: 0, verifiedChunks: 1, totalChunks: 1, totalUploadedBytes: 0, totalDownloadedBytes: 0 }));
	server.answer({ 'lishs.list': { items, verifying: null, pendingVerification: [], moving: [], uploadEnabled: [], downloadEnabled: [] } });
	const asJSON = await server.run('lish', 'list', '--json');
	expect(asJSON.out.length).toBeGreaterThan(2_000_000);
	expect(JSON.parse(asJSON.out).items).toHaveLength(20_000);
	const asTable = await server.run('lish', 'list');
	expect(asTable.out.trimEnd().split('\n')).toHaveLength(20_001);
});

it('takes the address from LISH_URL, and --url before it', async () => {
	server.answer({ 'lishs.list': { items: [], verifying: null, pendingVerification: [], moving: [], uploadEnabled: [], downloadEnabled: [] } });
	const fromEnv = await server.bare(['lish', 'list'], { env: { LISH_URL: server.url } });
	expect(fromEnv.code).toBe(0);
	expect(server.sent('lishs.list')).toHaveLength(1);
	const overridden = await server.bare(['--url', server.url, 'lish', 'list'], { env: { LISH_URL: NOWHERE } });
	expect(overridden.code).toBe(0);
	expect(server.sent('lishs.list')).toHaveLength(2);
});

it('sends the token from LISH_TOKEN and prints it nowhere', async () => {
	const token = 'secret-token-0123456789';
	const { out, err } = await server.bare(['--url', server.url, 'lish', 'list', '--timeout-ms', '200'], { env: { LISH_TOKEN: token } });
	expect(new URL(server.handshakes[0]!).searchParams.get('token')).toBe(token);
	expect(err).toContain('lishs.list got no answer for 200 ms');
	expect(out + err).not.toContain(token);
});

it('refuses a limit that is not a whole number of milliseconds', async () => {
	for (const value of ['0', '1.5', 'soon', '2147483648']) {
		const { code, err } = await server.run('lish', 'list', '--timeout-ms', value);
		expect(err).toContain('Invalid --timeout-ms: expected an integer from 1 to 2147483647.');
		expect(code).toBe(1);
	}
	expect(server.handshakes).toHaveLength(0);
});

it('reports an error of the backend with its code and detail, and fails', async () => {
	server.answer({ 'lishs.list': new Failure('LISH_NOT_FOUND', 'nothing here') });
	const { code, out, err } = await server.run('lish', 'list');
	expect(err.trim()).toBe('Error: LISH_NOT_FOUND: nothing here');
	expect(out).toBe('');
	expect(code).toBe(1);
});

it('reports an error of the backend that has no detail by its code alone', async () => {
	server.answer({ 'lishs.list': new Failure('LISH_NOT_FOUND') });
	const { code, err } = await server.run('lish', 'list');
	expect(err.trim()).toBe('Error: LISH_NOT_FOUND');
	expect(code).toBe(1);
});

it('takes the options of the tool on either side of the command', async () => {
	server.answer({ 'lishs.list': { items: [], verifying: null, pendingVerification: [], moving: [], uploadEnabled: [], downloadEnabled: [] } });
	const after = await server.bare(['lish', 'list', '--json', '--url', server.url]);
	expect(JSON.parse(after.out)).toHaveProperty('items');
	const before = await server.bare(['--json', '--url', server.url, 'lish', 'list']);
	expect(before.out).toBe(after.out);
});

it('network create writes the network file without a backend', async () => {
	const { code, out } = await server.bare(['network', 'create', '--name', 'Lab', '--bootstrap', PEER], inFixture);
	expect(out).toContain('Network definition created successfully!');
	expect(code).toBe(0);
	expect(JSON.parse(readFileSync(join(fixture, 'Lab.lishnet'), 'utf8')).name).toBe('Lab');
	expect(server.handshakes).toHaveLength(0);
});

it('network create is not handed the address of a backend it does not use', async () => {
	const { code } = await server.runWith(inFixture, '--timeout-ms', '500', 'network', 'create', '--name', 'Addressed', '--bootstrap', PEER);
	expect(code).toBe(0);
	expect(existsSync(join(fixture, 'Addressed.lishnet'))).toBe(true);
});

it('names itself in the help of the programs it carries', async () => {
	expect((await server.bare(['network', 'create', '--help'])).out).toContain('Usage: libershare-cli network create --name');
	for (const [command, usage] of [
		[['lish', 'create'], '--input'],
		[['console'], '[options]'],
	] as const) {
		const { out } = await server.bare([...command, '--help']);
		expect(out).toContain(`Usage: libershare-cli ${command.join(' ')} ${usage}`);
		expect(out).toMatch(/--url <url> +.*\(default: ws:\/\/localhost:1158, in libershare-cli\s+LISH_URL\s+before it\)/);
	}
});

it('lish create refuses what makelish refuses', async () => {
	const { code, err } = await server.run('lish', 'create', '--input', 'data');
	expect(err).toContain('Nothing would be kept');
	expect(code).toBe(1);
	expect(existsSync(join(fixture, 'data'))).toBe(false);
});

it('lish create and console get the address given before the command', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.create': { lishID: 'made-id' } });
	const created = await server.run('lish', 'create', '--input', 'data', '--add-to-sharing');
	expect(created.out).toContain('made-id');
	expect(server.sent('lishs.create')[0]!.params).toMatchObject({ dataPath: 'data', addToSharing: true });
	const consoleRun = await server.run('console');
	expect(consoleRun.out).toContain('Connected!');
	expect(consoleRun.code).toBe(0);
});

it('lets the address after the name of a carried program win over the one before it', async () => {
	const { code, out } = await server.bare(['--url', NOWHERE, 'console', '--url', server.url]);
	expect(out).toContain('Connected!');
	expect(code).toBe(0);
});

it('lish create writes out the control characters of the files the backend names', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.create': { lishID: 'made-id', lishFile: '/out/\u001b[31mmade.lish' } });
	server.afterRequest(request => {
		if (request.method === 'events.subscribe') server.emit('lishs.create:progress', { type: 'file-start', path: 'evil\u001b[2Jname\u202e.bin', size: 10, chunks: 1 });
	});
	const { code, out } = await server.run('lish', 'create', '--input', 'data', '--output', '/out');
	expect(out).toContain('evil\\x1b[2Jname\\u202e.bin');
	expect(out).toContain('/out/\\x1b[31mmade.lish');
	// The colours of the program itself stay; nothing the backend named reaches the terminal as it came.
	expect(out).not.toMatch(/\u001b\[2J|\u202e|\u001b\[31mmade/);
	expect(code).toBe(0);
});

it('lish create writes out the control characters of the failure the backend reports', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.create': new Failure('IO_NOT_FOUND', '/data/\u001b[2Jgone\nLISH file: forged') });
	const { code, err } = await server.run('lish', 'create', '--input', 'data', '--add-to-sharing');
	expect(err).toContain('/data/\\x1b[2Jgone\\x0aLISH file: forged');
	expect(err).not.toContain('\u001b[2J');
	expect(code).toBe(1);
});

it('console writes out the control characters of what the backend names', async () => {
	const network = { networkID: 'n1', name: 'net\u001b[2Jwork\u202e\u009b\nforged', description: '', bootstrapPeers: [], created: '', enabled: true };
	server.answer({ 'lishnets.list': [network], 'lishnets.get': network });
	const { code, out } = await server.runWith({ input: 'lishnets.list\nlishnets.get n1\nexit\n' }, 'console');
	// A line of text is written out whole; JSON keeps its own escapes and gets the ones it lacks.
	expect(out).toContain('net\\x1b[2Jwork\\u202e\\x9b\\x0aforged (n1)');
	expect(out).toContain('"name": "net\\u001b[2Jwork\\u202e\\u009b\\nforged"');
	expect(out).not.toMatch(/[\u001b\u009b\u202e]/);
	expect(code).toBe(0);
});

it('takes the options of the tool between a group and its command', async () => {
	const answer = { items: [], verifying: null, pendingVerification: [], moving: [], uploadEnabled: [], downloadEnabled: [] };
	server.answer({ 'lishs.list': answer });
	const { code, out } = await server.bare(['lish', '--url', server.url, '--json', 'list']);
	expect(JSON.parse(out)).toEqual(answer);
	expect(code).toBe(0);
	const unknown = await server.bare(['lish', '--bogus', 'list']);
	expect(unknown.err.trim().split('\n')).toEqual(['Error: Unknown option --bogus', 'See "libershare-cli lish --help".']);
	expect(unknown.code).toBe(1);
});

it('shows the version when --version follows a command or a group', async () => {
	for (const line of [
		['lish', 'list', '--version'],
		['lish', '--version'],
		['lish', 'create', '--version'],
		['network', 'create', '--name', 'Lab', '--version'],
		['console', '--version'],
	]) {
		const { code, out } = await server.run(...line);
		expect(out.trim()).toBe(`libershare-cli ${productVersion}`);
		expect(code).toBe(0);
	}
	expect(server.handshakes).toHaveLength(0);
});

/** The tool behind a line of the shell, in which "$@" stands for it. */
const inShell = (line: string): { command: string[] } => ({ command: ['sh', '-c', line, 'sh', ...toolCommand(process.env)] });

it.if(existsSync('/dev/full'))(
	'fails when its output cannot be written',
	async () => {
		server.answer({ 'lishs.list': LIST, 'node.version': '1.0' });
		for (const words of [['lish', 'list'], ['lish', 'list', '--json'], ['call', 'node.version'], ['--help'], ['lish', 'list', '--help'], ['--version']]) {
			const { code, err } = await server.runWith(inShell('"$@" > /dev/full'), ...words);
			expect(err).toStartWith('Error: The output cannot be written: ENOSPC');
			expect(code).toBe(1);
		}
	},
	20_000
);

it.skipIf(process.platform === 'win32')(
	'has done its work also when nobody reads the answer',
	async () => {
		server.answer({ 'lishs.list': LIST });
		for (const words of [['lish', 'list'], ['--help']]) expect((await server.runWith(inShell('{ "$@"; echo "ended with $?" >&2; } | true'), ...words)).err).toBe('ended with 0\n');
	},
	20_000
);

it('says in the help how to give an argument that starts with a dash', async () => {
	const { out } = await server.bare(['--help']);
	expect(out).toContain('An argument that starts with a dash goes after --.');
});

it('keeps the token out of the refusal of a command line that repeats it', async () => {
	const token = 'secret-token-0123456789';
	const { code, out, err } = await server.bare(['--url', server.url, 'lish', 'list', '--sort', token], { env: { LISH_TOKEN: token } });
	expect(err).toContain('Invalid --sort');
	expect(out + err).not.toContain(token);
	expect(code).toBe(1);
});

it('console prints the content of a file with its lines, and answers without a result', async () => {
	server.answer({ 'fs.readText': { content: '127.0.0.1\tlocalhost\nnext \u001b[2J line\n' }, 'lishnets.list': [{ networkID: 'n', name: 'N', enabled: true }], 'lishnets.get': undefined as never, 'lishnets.findPeer': undefined as never });
	const { out } = await server.runWith({ input: 'fs.read /etc/hosts\nlishnets.get unknown\nlishnets.findPeer 12D3\n' }, 'console');
	expect(out).toContain('127.0.0.1\tlocalhost\nnext \\x1b[2J line\n');
	expect(out).toContain('Search finished');
	expect(out).not.toContain('Error');
});

for (const [how, args, env] of [
	['LISH_TOKEN', [], { LISH_TOKEN: 'secret-token-0123456789' }],
	['--url', ['--url', `${server.url}/?token=secret-token-0123456789`], {}],
] as const) {
	it(`console and lish create leave out a token from ${how} that the backend gives back within its data`, async () => {
		const token = 'secret-token-0123456789';
		const named = `/data/${token}/film`;
		server.answer({
			'lishs.get': { id: 'x', name: named },
			'lishnets.list': [{ networkID: 'n', name: named, enabled: true }],
			'lishnets.get': { networkID: 'n', name: named },
			'fs.list': { path: named, entries: [{ name: token, type: 'file' }] },
			'fs.readText': { content: `first\n${named}\n` },
			'datasets.getDatasets': [{ lishID: 'x', directory: named, complete: true }],
			'datasets.getDataset': { lishID: 'x', directory: named },
			'lishs.create': { lishID: 'x', lishFile: named },
		});
		const url = args.length > 0 ? args : ['--url', server.url];
		const input = ['lishs.get x', 'datasets.list', 'datasets.get x', 'lishnets.list', 'lishnets.get n', 'fs.list /', 'fs.read /f', 'exit', ''].join('\n');
		const inConsole = await server.bare([...url, 'console'], { env, input });
		expect(inConsole.out.match(/\/data\/\*\*\*\/film/g)?.length).toBe(7);
		expect(inConsole.out).toContain('first\n/data/***/film\n');
		const created = await server.bare([...url, 'lish', 'create', '--input', 'data', '--output', named], { env });
		expect(created.out).toContain('/data/***/film');
		for (const { out, err } of [inConsole, created]) expect(out + err).not.toContain(token);
	});
}

it('does not repeat what follows the name of an unknown option', async () => {
	for (const args of [
		['lish', 'list', '--address=wss://user:secret-password@example.org'],
		['--address=wss://user:secret-password@example.org', 'lish', 'list'],
		['lish', '--address=wss://user:secret-password@example.org', 'list'],
	]) {
		const { code, err } = await server.run(...args);
		expect(err).toContain('Error: Unknown option --address; an option and its value are written as two words');
		expect(err).not.toContain('secret-password');
		expect(code).toBe(1);
	}
});
