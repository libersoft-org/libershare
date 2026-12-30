import { afterAll, beforeEach, expect, it } from 'bun:test';
import { basename, delimiter, dirname, join, parse, sep } from 'node:path';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { APIClient } from '../api-client.ts';

/**
 * Both programs as real processes against a stand-in server that misbehaves on request: it stays
 * silent, sends what cannot be read, or ignores a call. Neither program may wait without a limit
 * or die of what the server sent.
 */

const CLI = join(import.meta.dir, '..', 'cli.ts');
const MAKELISH = join(import.meta.dir, '..', 'makelish.ts');
// The real path: where the temporary directory is a link, a program started in it reports the target.
const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'libershare-cli-limits-')));
const input = join(fixture, 'payload.txt');
writeFileSync(input, 'CLI request limit fixture');
const MARKER = 'payload-marker';
const INVALID_TIMEOUT = 'Invalid --timeout-ms: expected an integer from 1 to 2147483647.';
const UNREADABLE = 'PARSE_ERROR: the server sent a message this client cannot read';

interface TestRequest {
	id: string;
	method: string;
	params: Record<string, unknown>;
}
interface TestSocket {
	send(data: string): unknown;
}

const requests: TestRequest[] = [];
let handshakes = 0;
/** What the stand-in server does with a request; by default it answers nothing. */
let onRequest: (ws: TestSocket, request: TestRequest) => void = () => {};
const server = Bun.serve({
	port: 0,
	hostname: '127.0.0.1',
	fetch(req, s) {
		handshakes++;
		return s.upgrade(req, { data: {} }) ? undefined : new Response('expected websocket', { status: 400 });
	},
	websocket: {
		message(ws, frame) {
			const request = JSON.parse(String(frame)) as TestRequest;
			requests.push(request);
			onRequest(ws, request);
		},
	},
});
const url = `ws://127.0.0.1:${server.port}`;
// Not awaited: after its sockets have closed, the promise from stop() may never settle.
afterAll(() => {
	void server.stop(true);
	rmSync(fixture, { recursive: true });
});
beforeEach(() => {
	requests.length = 0;
	handshakes = 0;
	onRequest = () => {};
});

function answer(ws: TestSocket, request: TestRequest, result: unknown): void {
	ws.send(JSON.stringify({ id: request.id, result }));
}

function sent(method: string): TestRequest[] {
	return requests.filter(request => request.method === method);
}

interface Running {
	/** Type one line into the program. */
	send(line: string): void;
	/** Everything printed so far, both streams. */
	output(): string;
	/** Wait until the text is printed after whatever was awaited before; fails the test when it never is. */
	waitFor(text: string): Promise<void>;
	/** Press a key: what it types is sent without an end of line. */
	press(key: string): void;
	/** Close the input and wait for the program to end. */
	exit(): Promise<number>;
	/** What Ctrl+C sends. Windows has no such signal to send: there it would end the program outright. */
	interrupt(): void;
	/** Stop the program where it is, as Ctrl+Z does, and let it go on again. Not on Windows. */
	suspend(): void;
	resume(): void;
	/** Read what it prints as output no more, as a `head` that has enough; its errors are still read. */
	leave(): Promise<void>;
}

/** @param options.script the entry is a launch script, and Ctrl+C reaches it and what it started alike, as in a terminal. */
function start(entry: string, args: string[], options: { cwd?: string; home?: string; script?: boolean } = {}): Running {
	const env: Record<string, string> = { ...(process.env as Record<string, string>) };
	delete env['LISH_TOKEN'];
	if (options.home) env['HOME'] = env['USERPROFILE'] = options.home;
	// The scripts call Bun by its name.
	if (options.script) env['PATH'] = dirname(process.execPath) + delimiter + (env['PATH'] ?? '');
	const proc = Bun.spawn([options.script ? 'sh' : process.execPath, entry, ...args], { env, stdout: 'pipe', stderr: 'pipe', stdin: 'pipe', detached: options.script === true, ...(options.cwd ? { cwd: options.cwd } : {}) });
	let output = '';
	// Where the last awaited text ended, so that a text printed twice is awaited twice.
	let awaited = 0;
	const pump = async (reader: { read(): Promise<{ done: boolean; value?: Uint8Array | undefined }> }): Promise<void> => {
		const decoder = new TextDecoder();
		for (let part = await reader.read(); !part.done; part = await reader.read()) output += decoder.decode(part.value, { stream: true });
	};
	const printed = proc.stdout.getReader();
	const drained = Promise.all([pump(printed), pump(proc.stderr.getReader())]);
	// A program that waits without a limit is ended here, and its exit code then fails the test.
	const killer = setTimeout(() => proc.kill(), 15_000);
	return {
		send: line => {
			proc.stdin.write(`${line}\n`);
			proc.stdin.flush();
		},
		press: key => {
			proc.stdin.write(key);
			proc.stdin.flush();
		},
		output: () => output,
		waitFor: async text => {
			for (let waited = 0; !output.includes(text, awaited) && waited < 1_000 && proc.exitCode === null; waited++) await Bun.sleep(10);
			// A program that has just ended may still have its last lines on the way.
			if (!output.includes(text, awaited)) await Bun.sleep(100);
			expect(output.slice(awaited)).toContain(text);
			awaited = output.indexOf(text, awaited) + text.length;
		},
		exit: async () => {
			try {
				proc.stdin.end();
			} catch {}
			const code = await proc.exited;
			await drained;
			clearTimeout(killer);
			return code;
		},
		interrupt: () => void (options.script ? process.kill(-proc.pid, 'SIGINT') : proc.kill('SIGINT')),
		suspend: () => proc.kill('SIGSTOP'),
		resume: () => proc.kill('SIGCONT'),
		leave: () => printed.cancel(),
	};
}

/** Run a program that takes no input to its end. */
async function run(entry: string, args: string[]): Promise<{ code: number; output: string }> {
	const program = start(entry, args);
	const code = await program.exit();
	return { code, output: program.output() };
}

function makelishArgs(...extra: string[]): string[] {
	return ['--url', url, '--input', input, '--add-to-sharing', ...extra];
}

it('cli: ends a command the server never answers and takes the next one', async () => {
	onRequest = (ws, request) => {
		if (request.method === 'fs.info') answer(ws, request, FS_INFO);
	};
	const cli = start(CLI, ['--url', url, '--timeout-ms', '500']);
	await cli.waitFor('Connected!');
	cli.send('lishnets.list');
	await cli.waitFor('REQUEST_TIMEOUT');
	expect(cli.output()).toContain('lishnets.list got no answer for 500 ms');
	expect(cli.output()).toContain('--timeout-ms');
	cli.send('fs.info');
	await cli.waitFor('Platform: test-platform');
	cli.send('quit');
	expect(await cli.exit()).toBe(0);
}, 30_000);

it('cli: reports a message it cannot read and stays at the prompt', async () => {
	onRequest = ws => ws.send(`{"id":"x","result":"${MARKER}"`);
	const cli = start(CLI, ['--url', url]);
	await cli.waitFor('Connected!');
	cli.send('lishnets.list');
	await cli.waitFor(`Error: ${UNREADABLE}`);
	// The connection is gone; the next command says why instead of waiting.
	cli.send('fs.info');
	await cli.waitFor(`Error: ${UNREADABLE}`);
	cli.send('quit');
	await cli.waitFor('Bye!');
	expect(await cli.exit()).toBe(0);
	expect(cli.output().split(UNREADABLE).length - 1).toBe(2);
	expect(cli.output()).not.toContain(MARKER);
	expect(cli.output()).not.toContain('SyntaxError');
}, 30_000);

/** What a server on this machine answers. */
const FS_INFO = { platform: 'test-platform', separator: sep, home: '/home/test', roots: ['/'] };

it('cli: prints the answers still on their way when the input ends', async () => {
	onRequest = (ws, request) => void setTimeout(() => answer(ws, request, FS_INFO), 300);
	// Typed ahead and closed, as a pipe does: the answer arrives after the input has ended.
	const cli = start(CLI, ['--url', url]);
	cli.send('fs.info');
	expect(await cli.exit()).toBe(0);
	expect(cli.output()).toContain('Platform: test-platform');
	expect(cli.output()).not.toContain('Waiting for');
	// The farewell answers quit; the end of the input gets none.
	expect(cli.output()).not.toContain('Bye!');
}, 30_000);

it('cli: lets quit wait for a running command and runs nothing typed after it', async () => {
	onRequest = (ws, request) => void setTimeout(() => answer(ws, request, FS_INFO), 300);
	const cli = start(CLI, ['--url', url]);
	// In one piece, as a pipe delivers a script: the reader has the last line before it acts on quit.
	cli.send('fs.info\nquit\nlishs.list');
	expect(await cli.exit()).toBe(0);
	// The farewell comes last, after what was still running.
	await cli.waitFor('Platform: test-platform');
	await cli.waitFor('Bye!');
	expect(sent('lishs.list')).toEqual([]);
}, 30_000);

it('cli: waits no longer than the limit of a command for its answer after the input ended', async () => {
	const cli = start(CLI, ['--url', url, '--timeout-ms', '1500']);
	cli.send('lishnets.list');
	const started = performance.now();
	expect(await cli.exit()).toBe(0);
	expect(performance.now() - started).toBeLessThan(10_000);
	expect(cli.output()).toContain('lishnets.list got no answer for 1500 ms');
	// Said once the wait has become noticeable, with the way out.
	expect(cli.output()).toContain('Waiting for 1 running command; press Ctrl+C to leave now.');
}, 30_000);

it('cli: sends datasets.import the path the user meant', async () => {
	onRequest = (ws, request) => answer(ws, request, request.method === 'fs.info' ? FS_INFO : { lishID: 'test-item' });
	const cli = start(CLI, ['--url', url], { cwd: fixture, home: fixture });
	await cli.waitFor('Connected!');
	const expected: Array<[string, string]> = [
		[input, input],
		['payload.txt', input],
		['~/payload.txt', `${fixture}/payload.txt`],
	];
	if (process.platform === 'win32') {
		const drive = parse(fixture).root.slice(0, 2);
		expected.push(['\\\\server\\share\\demo.txt', '\\\\server\\share\\demo.txt'], [input.replaceAll('\\', '/'), input.replaceAll('\\', '/')], ['\\data\\demo.txt', `${drive}\\data\\demo.txt`], ['/data/demo.txt', `${drive}\\data\\demo.txt`], ['~\\payload.txt', input]);
	}
	for (const [typed] of expected) {
		const before = sent('lishs.create').length;
		cli.send(`datasets.import ${typed}`);
		for (let waited = 0; sent('lishs.create').length === before && waited < 500; waited++) await Bun.sleep(10);
	}
	await Bun.sleep(100);
	cli.send('quit');
	expect(await cli.exit()).toBe(0);
	expect(sent('lishs.create').map(request => request.params['dataPath'])).toEqual(expected.map(([, path]) => path));
	expect(cli.output()).toContain(`Importing: ${input}`);
}, 30_000);

it('cli: has the server keep and share what datasets.import creates', async () => {
	onRequest = (ws, request) => answer(ws, request, { lishID: 'test-item' });
	const cli = start(CLI, ['--url', url]);
	cli.send(`datasets.import ${input}`);
	expect(await cli.exit()).toBe(0);
	// Without the flag the server hashes the data, answers with an ID and keeps nothing.
	expect(sent('lishs.create').map(request => request.params)).toEqual([{ dataPath: input, addToSharing: true }]);
}, 30_000);

it('cli: takes an argument in quotes without them', async () => {
	onRequest = (ws, request) => {
		if (request.method === 'lishnets.list') return answer(ws, request, [{ networkID: 'test-network', enabled: true }]);
		answer(ws, request, { lishID: 'test-item', downloadDir: 'test-directory' });
	};
	const cli = start(CLI, ['--url', url], { cwd: fixture });
	// A file manager copies a path in double quotes, a terminal drops one in single quotes.
	cli.send(`datasets.import "${input}"`);
	cli.send(`datasets.import 'two  spaces.txt'`);
	// Quotes that do not wrap the whole argument belong to the name.
	cli.send(`datasets.import "open.txt`);
	cli.send(`datasets.import "a" and "b"`);
	cli.send(`download "my  list.lish"`);
	cli.send(`download --accept-unverified  'other list.lish'`);
	expect(await cli.exit()).toBe(0);
	// Sorted: the commands overlap, so their requests leave in no fixed order.
	const paths = [input, join(fixture, 'two  spaces.txt'), join(fixture, '"open.txt'), join(fixture, '"a" and "b"')];
	expect(
		sent('lishs.create')
			.map(request => String(request.params['dataPath']))
			.sort()
	).toEqual(paths.sort());
	expect(
		sent('transfer.download')
			.map(request => `${request.params['lishPath']} ${request.params['acceptUnverified']}`)
			.sort()
	).toEqual(['my  list.lish undefined', 'other list.lish true']);
}, 30_000);

it('cli: keeps the spacing inside a path as it was typed', async () => {
	onRequest = (ws, request) => {
		if (request.method === 'lishnets.list') return answer(ws, request, [{ networkID: 'test-network', enabled: true }]);
		answer(ws, request, { lishID: 'test-item', downloadDir: 'test-directory' });
	};
	const cli = start(CLI, ['--url', url], { cwd: fixture });
	await cli.waitFor('Connected!');
	cli.send('  datasets.import   two  spaces   in a name.txt  ');
	await cli.waitFor('Import complete');
	cli.send('download my  list.lish');
	await cli.waitFor('Download started');
	cli.send(`download   --accept-unverified   my  list.lish`);
	await cli.waitFor('Download started');
	cli.send('quit');
	expect(await cli.exit()).toBe(0);
	expect(sent('lishs.create').map(request => request.params['dataPath'])).toEqual([join(fixture, 'two  spaces   in a name.txt')]);
	expect(sent('transfer.download').map(request => request.params['lishPath'])).toEqual(['my  list.lish', 'my  list.lish']);
	expect(sent('transfer.download').map(request => request.params['acceptUnverified'])).toEqual([undefined, true]);
}, 30_000);

/**
 * Make the stand-in report the progress of a creation the way the backend does: only to a client
 * that subscribed to it. Each creation reports `reports(request)` times, 50 ms apart, then answers.
 */
function reportProgress(reports: (request: TestRequest) => number): void {
	let subscribed = false;
	onRequest = (ws, request) => {
		if (request.method === 'events.subscribe' || request.method === 'events.unsubscribe') {
			subscribed = request.method === 'events.subscribe';
			return answer(ws, request, true);
		}
		if (request.method !== 'lishs.create') return;
		let left = reports(request);
		const timer = setInterval(() => {
			if (left-- > 0) {
				if (subscribed) ws.send(JSON.stringify({ event: 'lishs.create:progress', data: [{ type: 'chunk', path: 'payload.txt', current: 1, total: 12 }] }));
				return;
			}
			clearInterval(timer);
			answer(ws, request, { lishID: `item-${basename(String(request.params['dataPath']))}` });
		}, 50);
	};
}

it('cli: keeps an import waiting past the limit while the server reports progress', async () => {
	reportProgress(() => 30);
	const cli = start(CLI, ['--url', url, '--timeout-ms', '1000']);
	await cli.waitFor('Connected!');
	cli.send(`datasets.import ${input}`);
	await cli.waitFor('Import complete. LISH ID: item-payload.txt');
	// Once nothing is being imported, the server is told to stop reporting.
	for (let waited = 0; sent('events.unsubscribe').length === 0 && waited < 100; waited++) await Bun.sleep(10);
	cli.send('quit');
	expect(await cli.exit()).toBe(0);
	expect(cli.output()).not.toContain('REQUEST_TIMEOUT');
	expect(sent('events.subscribe').map(request => request.params['events'])).toEqual([['lishs.create:progress']]);
	expect(sent('events.unsubscribe').map(request => request.params['events'])).toEqual([['lishs.create:progress']]);
}, 30_000);

it('cli: keeps the progress of an import while another one ends', async () => {
	// The second import answers at once; the first one reports for longer than twice the limit.
	reportProgress(request => (String(request.params['dataPath']).endsWith('short.txt') ? 0 : 45));
	const cli = start(CLI, ['--url', url, '--timeout-ms', '1000']);
	await cli.waitFor('Connected!');
	cli.send(`datasets.import ${input}`);
	cli.send(`datasets.import ${join(fixture, 'short.txt')}`);
	await cli.waitFor('Import complete. LISH ID: item-payload.txt');
	await cli.waitFor('Import complete. LISH ID: item-short.txt');
	cli.send('quit');
	expect(await cli.exit()).toBe(0);
	expect(cli.output()).not.toContain('REQUEST_TIMEOUT');
	expect(sent('events.subscribe').length).toBe(1);
}, 30_000);

for (const [name, entry, args] of [
	['cli', CLI, ['--url', url]],
	['makelish', MAKELISH, makelishArgs()],
] as const) {
	it(`${name}: refuses a --timeout-ms that is not a usable limit, before connecting`, async () => {
		for (const value of ['0', '-1', '1.5', 'abc', 'NaN', 'Infinity', '2147483648', '', ' ', '1e3', '0x10', '100ms']) {
			const { code, output } = await run(entry, [...args, '--timeout-ms', value]);
			expect(output).toContain(INVALID_TIMEOUT);
			expect(code).toBe(1);
		}
		// Given last, the option has no value at all.
		const missing = await run(entry, [...args, '--timeout-ms']);
		expect(missing.output).toContain(INVALID_TIMEOUT);
		expect(missing.code).toBe(1);
		expect(handshakes).toBe(0);
	}, 120_000);
}

for (const [name, entry, args] of [
	['cli', CLI, [] as string[]],
	['makelish', MAKELISH, ['--input', input, '--add-to-sharing']],
] as const) {
	it(`${name}: says in one line that it could not connect, and what to check`, async () => {
		const refusing = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('refused', { status: 401 }) });
		try {
			const { code, output } = await run(entry, ['--url', `ws://127.0.0.1:${refusing.port}/?token=${MARKER}`, ...args]);
			expect(code).toBe(1);
			expect(output).toContain('Failed to connect: WebSocket connection failed\nCheck that the backend runs at this address and that LISH_TOKEN holds its token.');
			// No source lines and no stack: the user did nothing a stack would explain.
			expect(output).not.toContain('api-client.ts');
			expect(output).not.toContain(MARKER);
		} finally {
			void refusing.stop(true);
		}
	}, 30_000);
}

it('makelish: refuses an unusable --url in one line', async () => {
	const { code, output } = await run(MAKELISH, ['--url', `http://127.0.0.1:1/?token=${MARKER}`, '--input', input, '--add-to-sharing']);
	expect(code).toBe(1);
	expect(output).toContain('Error: Invalid --url: the URL must use ws:// or wss://');
	expect(output).not.toContain('api-client.ts');
	expect(output).not.toContain(MARKER);
}, 30_000);

it('makelish: gives up on a creation the server never answers, without calling it cancelled', async () => {
	onRequest = (ws, request) => {
		if (request.method === 'events.subscribe') answer(ws, request, true);
	};
	const { code, output } = await run(MAKELISH, makelishArgs('--timeout-ms', '500'));
	expect(code).toBe(1);
	expect(output).toContain('REQUEST_TIMEOUT');
	expect(output).toContain('lishs.create got neither an answer nor progress for 500 ms');
	expect(output).toContain('the server was asked to stop it');
	expect(output).toContain('--timeout-ms');
	expect(output).not.toContain('LISH created successfully');
	expect(sent('lishs.create').length).toBe(1);
}, 30_000);

it('makelish: gives up when the server does not confirm the subscription, and creates nothing', async () => {
	const { code, output } = await run(MAKELISH, makelishArgs('--timeout-ms', '200'));
	expect(code).toBe(1);
	expect(output).toContain('REQUEST_TIMEOUT');
	expect(output).toContain('events.subscribe got no answer for 200 ms');
	expect(sent('lishs.create')).toEqual([]);
}, 30_000);

it('makelish: keeps waiting past the limit while the creation reports progress', async () => {
	onRequest = (ws, request) => {
		if (request.method === 'events.subscribe') return answer(ws, request, true);
		if (request.method !== 'lishs.create') return;
		let reported = 0;
		const timer = setInterval(() => {
			if (++reported < 50) return ws.send(JSON.stringify({ event: 'lishs.create:progress', data: [{ type: 'chunk', path: 'payload.txt', current: reported, total: 50 }] }));
			clearInterval(timer);
			answer(ws, request, { lishID: 'test-item' });
		}, 50);
	};
	const { code, output } = await run(MAKELISH, makelishArgs('--timeout-ms', '2000'));
	expect(output).toContain('LISH created successfully');
	expect(code).toBe(0);
}, 30_000);

it('makelish: reports a creation that someone else cancelled as failed', async () => {
	onRequest = (ws, request) => {
		if (request.method === 'events.subscribe') return answer(ws, request, true);
		// What a factory reset does to a running creation: nobody interrupted this program.
		if (request.method === 'lishs.create') ws.send(JSON.stringify({ id: request.id, error: 'LISH_CREATE_CANCELLED' }));
	};
	const { code, output } = await run(MAKELISH, makelishArgs());
	expect(output).toContain('Error creating LISH:');
	expect(output).toContain('LISH_CREATE_CANCELLED');
	expect(output).not.toContain('LISH creation cancelled.');
	expect(code).toBe(1);
}, 30_000);

const UNCONFIRMED = 'The backend did not confirm the stop and may still be working on it.';

/** Start makelish and interrupt it once its creation is under way. */
async function interruptedMakelish(...extra: string[]): Promise<{ code: number; output: string }> {
	const makelish = start(MAKELISH, makelishArgs(...extra));
	for (let waited = 0; sent('lishs.create').length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
	expect(sent('lishs.create').length).toBe(1);
	makelish.interrupt();
	return { code: await makelish.exit(), output: makelish.output() };
}

it.skipIf(process.platform === 'win32')(
	'makelish: has the server stop the creation when interrupted',
	async () => {
		let creation: { ws: TestSocket; request: TestRequest } | undefined;
		onRequest = (ws, request) => {
			if (request.method === 'lishs.create') return void (creation = { ws, request });
			answer(ws, request, { success: true });
			// As the backend does: the stopped creation ends with an error of its own.
			if (request.method === 'lishs.stopCreate' && creation) creation.ws.send(JSON.stringify({ id: creation.request.id, error: 'LISH_CREATE_CANCELLED' }));
		};
		const { code, output } = await interruptedMakelish();
		expect(sent('lishs.stopCreate').length).toBe(1);
		expect(output).toContain('LISH creation cancelled.');
		expect(output).not.toContain(UNCONFIRMED);
		expect(output).not.toContain('Error creating LISH');
		// What a shell reports for a command ended by Ctrl+C.
		expect(code).toBe(130);
	},
	30_000
);

it.skipIf(process.platform === 'win32')(
	'makelish: leaves an interrupted creation the server does not stop, and says so',
	async () => {
		onRequest = (ws, request) => {
			if (request.method === 'events.subscribe') return answer(ws, request, true);
			if (request.method !== 'lishs.create') return;
			// Progress keeps the creation within its limit, so only the unanswered stop can end the wait.
			const timer = setInterval(() => ws.send(JSON.stringify({ event: 'lishs.create:progress', data: [{ type: 'chunk', path: 'payload.txt', current: 1, total: 12 }] })), 50);
			setTimeout(() => clearInterval(timer), 10_000);
		};
		const started = performance.now();
		// Well under the five seconds the stop may take by itself: the limit given on the command line bounds it too.
		const { code, output } = await interruptedMakelish('--timeout-ms', '500');
		expect(performance.now() - started).toBeLessThan(4_000);
		expect(sent('lishs.stopCreate').length).toBe(1);
		expect(output).toContain(UNCONFIRMED);
		expect(output).not.toContain('LISH creation cancelled.');
		expect(code).toBe(130);
	},
	30_000
);

it.skipIf(process.platform === 'win32')(
	'makelish: leaves an interrupted creation whose stop the server accepts but never ends, and says so',
	async () => {
		onRequest = (ws, request) => {
			if (request.method === 'events.subscribe' || request.method === 'lishs.stopCreate') return answer(ws, request, true);
			if (request.method !== 'lishs.create') return;
			// Progress keeps the creation within its limit, so only the deadline of the stop can end the wait.
			const timer = setInterval(() => ws.send(JSON.stringify({ event: 'lishs.create:progress', data: [{ type: 'chunk', path: 'payload.txt', current: 1, total: 12 }] })), 50);
			setTimeout(() => clearInterval(timer), 10_000);
		};
		const started = performance.now();
		const { code, output } = await interruptedMakelish('--timeout-ms', '2000');
		expect(performance.now() - started).toBeLessThan(9_000);
		expect(sent('lishs.stopCreate').length).toBe(1);
		expect(output).toContain(UNCONFIRMED);
		expect(output).not.toContain('LISH creation cancelled.');
		expect(code).toBe(130);
	},
	30_000
);

it.skipIf(process.platform === 'win32')(
	'makelish: does not call an interrupted creation cancelled when the connection is lost instead',
	async () => {
		onRequest = (ws, request) => {
			if (request.method === 'events.subscribe') return answer(ws, request, true);
			if (request.method === 'lishs.stopCreate') (ws as unknown as { close(): void }).close();
		};
		const { code, output } = await interruptedMakelish();
		expect(output).toContain(UNCONFIRMED);
		expect(output).not.toContain('LISH creation cancelled.');
		expect(output).not.toContain('Error creating LISH');
		expect(code).toBe(130);
	},
	30_000
);

it.skipIf(process.platform === 'win32')(
	'makelish: says that an interrupted creation may go on when its confirmed stop is followed by an answer that cannot be read',
	async () => {
		onRequest = (ws, request) => {
			if (request.method === 'lishs.create') return;
			answer(ws, request, true);
			if (request.method === 'lishs.stopCreate') ws.send('not JSON');
		};
		const { code, output } = await interruptedMakelish();
		expect(output).toContain(UNCONFIRMED);
		expect(code).toBe(130);
	},
	30_000
);

for (const [what, unconfirmed] of [
	['the connection is lost', true],
	['an answer cannot be read', true],
	['it times out and its stop is not answered', true],
	['it times out and its stop is confirmed', false],
	['the server ends it with an error', false],
] as const) {
	it(`makelish: ${unconfirmed ? 'says' : 'does not say'} that a creation may go on when ${what}`, async () => {
		onRequest = (ws, request) => {
			if (request.method === 'events.subscribe') return answer(ws, request, true);
			if (request.method === 'lishs.stopCreate' && what === 'it times out and its stop is confirmed') {
				answer(ws, request, true);
				return void ws.send(JSON.stringify({ id: sent('lishs.create')[0]!.id, error: 'LISH_CREATE_CANCELLED' }));
			}
			if (request.method !== 'lishs.create') return;
			if (what === 'the connection is lost') (ws as unknown as { close(): void }).close();
			if (what === 'an answer cannot be read') ws.send('not JSON');
			if (what === 'the server ends it with an error') ws.send(JSON.stringify({ id: request.id, error: 'DIRECTORY_EMPTY' }));
		};
		const { code, output } = await run(MAKELISH, makelishArgs('--timeout-ms', '500'));
		expect(output).toContain('Error creating LISH:');
		const said = 'The backend did not confirm the end of the creation and may still create the LISH.';
		expect(output.includes(said)).toBe(unconfirmed);
		expect(code).toBe(1);
	}, 30_000);
}

it.skipIf(process.platform === 'win32')(
	'makelish: reports an interrupted creation that failed for another reason as failed',
	async () => {
		let creation: { ws: TestSocket; request: TestRequest } | undefined;
		onRequest = (ws, request) => {
			if (request.method === 'lishs.create') return void (creation = { ws, request });
			answer(ws, request, { success: true });
			// The stop is confirmed, and the creation ends with an error that is not the cancellation.
			if (request.method === 'lishs.stopCreate' && creation) creation.ws.send(JSON.stringify({ id: creation.request.id, error: 'DIRECTORY_EMPTY' }));
		};
		const { code, output } = await interruptedMakelish();
		expect(output).toContain('Error creating LISH:');
		expect(output).toContain('DIRECTORY_EMPTY');
		expect(output).not.toContain('LISH creation cancelled.');
		expect(output).not.toContain(UNCONFIRMED);
		expect(code).toBe(1);
	},
	30_000
);

it.skipIf(process.platform === 'win32')(
	'makelish: leaves at once when interrupted a second time',
	async () => {
		onRequest = (ws, request) => {
			if (request.method === 'events.subscribe') answer(ws, request, true);
		};
		const makelish = start(MAKELISH, makelishArgs());
		for (let waited = 0; sent('lishs.create').length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
		makelish.interrupt();
		for (let waited = 0; sent('lishs.stopCreate').length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
		expect(sent('lishs.stopCreate').length).toBe(1);
		const started = performance.now();
		makelish.interrupt();
		const code = await makelish.exit();
		// The stop is never answered here: waiting for it would take five seconds and end with a notice.
		expect(performance.now() - started).toBeLessThan(2_000);
		expect(makelish.output()).not.toContain(UNCONFIRMED);
		expect(sent('lishs.stopCreate').length).toBe(1);
		expect(code).not.toBe(0);
	},
	30_000
);

it.skipIf(process.platform === 'win32')(
	'makelish: reports a creation that finished in spite of the interrupt as created',
	async () => {
		let creation: { ws: TestSocket; request: TestRequest } | undefined;
		onRequest = (ws, request) => {
			if (request.method === 'events.subscribe') return answer(ws, request, true);
			if (request.method === 'lishs.create') return void (creation = { ws, request });
			// Too late to stop: the creation was past its hashing and answers with its result. The
			// stop itself is still unanswered when the program closes the connection.
			if (request.method === 'lishs.stopCreate' && creation) answer(creation.ws, creation.request, { lishID: 'test-item' });
		};
		const { code, output } = await interruptedMakelish();
		expect(output).toContain('LISH created successfully');
		expect(output).not.toContain(UNCONFIRMED);
		expect(code).toBe(0);
	},
	30_000
);

it.skipIf(process.platform === 'win32').each([
	['makelish', []],
	['libershare-cli', ['lish', 'create']],
] as Array<[string, string[]]>)(
	'%s: its launch script passes on that a creation finished in spite of the interrupt',
	async (script, action) => {
		let creation: { ws: TestSocket; request: TestRequest } | undefined;
		onRequest = (ws, request) => {
			if (request.method === 'events.subscribe') return answer(ws, request, true);
			if (request.method === 'lishs.create') return void (creation = { ws, request });
			if (request.method === 'lishs.stopCreate' && creation) answer(creation.ws, creation.request, { lishID: 'test-item' });
		};
		const program = start(join(import.meta.dir, '..', '..', 'backend', `${script}.sh`), [...action, ...makelishArgs()], { script: true });
		for (let waited = 0; sent('lishs.create').length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
		program.interrupt();
		expect(await program.exit()).toBe(0);
		expect(program.output()).toContain('LISH created successfully');
	},
	30_000
);

for (const how of ['goes on to the end', 'has the server stop the creation on Ctrl+C'] as const) {
	it.skipIf(process.platform === 'win32' && how !== 'goes on to the end')(
		`makelish: ${how} when nobody reads its output any more`,
		async () => {
			let creation: { ws: TestSocket; request: TestRequest } | undefined;
			onRequest = (ws, request) => {
				if (request.method === 'lishs.create') return void (creation = { ws, request });
				answer(ws, request, true);
				if (request.method === 'lishs.stopCreate') creation!.ws.send(JSON.stringify({ id: creation!.request.id, error: 'LISH_CREATE_CANCELLED' }));
			};
			const makelish = start(MAKELISH, makelishArgs());
			for (let waited = 0; !creation && waited < 1_000; waited++) await Bun.sleep(10);
			const { ws, request } = creation!;
			await makelish.leave();
			for (let current = 1; current <= 5; current++) {
				ws.send(
					JSON.stringify({
						event: 'lishs.create:progress',
						data: [
							{ type: 'file-start', path: 'payload.txt', size: 12, chunks: 12 },
							{ type: 'chunk', path: 'payload.txt', current, total: 12 },
						],
					})
				);
				await Bun.sleep(20);
			}
			if (how === 'goes on to the end') answer(ws, request, { lishID: 'test-item' });
			else makelish.interrupt();
			expect(await makelish.exit()).toBe(how === 'goes on to the end' ? 0 : 130);
			expect(makelish.output()).not.toContain('EPIPE');
			if (how !== 'goes on to the end') expect(makelish.output()).toContain('LISH creation cancelled.');
		},
		30_000
	);
}

it('makelish: ends after the result without waiting for an answer to anything else', async () => {
	onRequest = (ws, request) => {
		if (request.method === 'events.subscribe') answer(ws, request, true);
		if (request.method === 'lishs.create') answer(ws, request, { lishID: 'test-item' });
	};
	const started = performance.now();
	const { code, output } = await run(MAKELISH, makelishArgs());
	expect(output).toContain('LISH created successfully');
	expect(code).toBe(0);
	expect(performance.now() - started).toBeLessThan(10_000);
}, 30_000);

it('makelish: survives progress it cannot display', async () => {
	onRequest = (ws, request) => {
		if (request.method !== 'lishs.create') return answer(ws, request, true);
		for (const data of [null, 7, [null], { type: 'chunk', path: 5 }, [{ type: 'file-start', path: 'payload.txt', size: 'large', chunks: 1 }]]) ws.send(JSON.stringify({ event: 'lishs.create:progress', data }));
		answer(ws, request, { lishID: 'test-item' });
	};
	const { code, output } = await run(MAKELISH, makelishArgs());
	expect(output).toContain('LISH created successfully');
	expect(output).not.toContain('TypeError');
	expect(code).toBe(0);
}, 30_000);

it('makelish: fails with a plain message on a message it cannot read', async () => {
	onRequest = (ws, request) => {
		if (request.method === 'events.subscribe') return answer(ws, request, true);
		ws.send(`{"id":"${request.id}","result":"${MARKER}"`);
	};
	const { code, output } = await run(MAKELISH, makelishArgs());
	expect(code).toBe(1);
	expect(output).toContain(UNREADABLE);
	expect(output).not.toContain(MARKER);
	expect(output).not.toContain('SyntaxError');
	expect(output).not.toContain('LISH created successfully');
}, 30_000);

it('cli: runs imports in the order they were typed and says which path an ID belongs to', async () => {
	onRequest = (ws, request) => {
		if (request.method === 'events.subscribe') return void setTimeout(() => answer(ws, request, true), 100);
		if (request.method === 'lishs.create') answer(ws, request, { lishID: `id-of-${basename(String(request.params['dataPath']))}` });
	};
	const cli = start(CLI, ['--url', url]);
	cli.send(['one', 'two', 'three'].map(name => `datasets.import ${join(fixture, name)}`).join('\n'));
	expect(await cli.exit()).toBe(0);
	expect(sent('lishs.create').map(request => basename(String(request.params['dataPath'])))).toEqual(['one', 'two', 'three']);
	expect(cli.output()).toContain(`LISH ID: id-of-two (${join(fixture, 'two')})`);
}, 30_000);

it('makelish: shows the reason the server gave for refusing the subscription', async () => {
	onRequest = (ws, request) => void ws.send(JSON.stringify({ id: request.id, error: 'INTERNAL_ERROR', errorDetail: 'The backend is shutting down' }));
	const { code, output } = await run(MAKELISH, makelishArgs());
	expect(code).toBe(1);
	expect(output).toContain('Error: INTERNAL_ERROR: The backend is shutting down');
	expect(sent('lishs.create')).toEqual([]);
}, 30_000);

for (const [server, info] of [
	['a server with another disk', { localFilesystem: false }],
	// Through a tunnel it looks as if it were on this machine.
	['a server of another system reached through a tunnel', { localFilesystem: true, separator: sep === '/' ? '\\' : '/' }],
] as const)
	it(`cli: sends a path as typed to ${server}, and the reason of a failure is shown`, async () => {
		onRequest = (ws, request) => {
			if (request.method === 'fs.info') return answer(ws, request, { ...FS_INFO, ...info });
			if (request.method === 'lishs.create') return void ws.send(JSON.stringify({ id: request.id, error: 'INTERNAL_ERROR', errorDetail: 'ENOENT: no such file' }));
			answer(ws, request, true);
		};
		const cli = start(CLI, ['--url', url], { cwd: fixture });
		cli.send('datasets.import /srv/data\ndatasets.import C:\\data\\x\ndatasets.import data/set');
		expect(await cli.exit()).toBe(0);
		expect(sent('lishs.create').map(request => request.params['dataPath'])).toEqual(['/srv/data', 'C:\\data\\x', join(fixture, 'data', 'set')]);
		expect(cli.output()).toContain('Error: INTERNAL_ERROR: ENOENT: no such file');
	}, 30_000);

it('has the server stop a creation that timed out before the next one is sent', async () => {
	const order: string[] = [];
	onRequest = (ws, request) => {
		order.push(request.method);
		if (request.method === 'lishs.create') return;
		answer(ws, request, true);
		if (request.method === 'lishs.stopCreate') ws.send(JSON.stringify({ id: sent('lishs.create').at(-1)!.id, error: 'LISH_CREATE_CANCELLED' }));
	};
	const cli = start(CLI, ['--url', url, '--timeout-ms', '300']);
	cli.send(`datasets.import ${input}\ndatasets.import ${input}`);
	expect(await cli.exit()).toBe(0);
	expect(order.filter(method => method.startsWith('lishs.'))).toEqual(['lishs.create', 'lishs.stopCreate', 'lishs.create', 'lishs.stopCreate']);
	expect(cli.output()).toContain('the server was asked to stop it');
	expect(cli.output()).not.toContain('may still import');
}, 30_000);

it.skipIf(process.platform === 'win32')(
	'cli: has the server stop the import it is left in',
	async () => {
		onRequest = (ws, request) => {
			if (request.method !== 'lishs.create') answer(ws, request, true);
			if (request.method === 'lishs.stopCreate') ws.send(JSON.stringify({ id: sent('lishs.create')[0]!.id, error: 'LISH_CREATE_CANCELLED' }));
		};
		const cli = start(CLI, ['--url', url]);
		cli.send(`datasets.import ${input}\ndatasets.import ${join(fixture, 'second')}`);
		for (let waited = 0; sent('lishs.create').length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
		cli.interrupt();
		expect(await cli.exit()).toBe(130);
		expect(cli.output()).toContain('LISH_CREATE_CANCELLED');
		expect(cli.output()).not.toContain('may still import');
		expect(sent('lishs.stopCreate').length).toBe(1);
		expect(sent('lishs.create').length).toBe(1);
	},
	30_000
);

it.skipIf(process.platform === 'win32')(
	'makelish: ends the line of progress before it says that the creation was cancelled',
	async () => {
		let creation: { ws: TestSocket; request: TestRequest } | undefined;
		const progress = (ws: TestSocket): unknown =>
			ws.send(
				JSON.stringify({
					event: 'lishs.create:progress',
					data: [
						{ type: 'file-start', path: 'payload.txt', size: 12, chunks: 12 },
						{ type: 'chunk', path: 'payload.txt', current: 1, total: 12 },
					],
				})
			);
		onRequest = (ws, request) => {
			if (request.method === 'lishs.create') {
				creation = { ws, request };
				return void progress(ws);
			}
			answer(ws, request, true);
			if (request.method !== 'lishs.stopCreate' || !creation) return;
			progress(ws);
			ws.send(JSON.stringify({ id: creation.request.id, error: 'LISH_CREATE_CANCELLED' }));
		};
		const { code, output } = await interruptedMakelish();
		expect(output).toContain('\nLISH creation cancelled.');
		expect(code).toBe(130);
	},
	30_000
);

// A terminal hands readline the key; the signal of the test above reaches only a console whose input has ended.
it('cli: has the server stop the import when Ctrl+C is typed into the console, and sends none that waits', async () => {
	onRequest = (ws, request) => {
		if (request.method !== 'lishs.create') answer(ws, request, true);
		if (request.method !== 'lishs.stopCreate') return;
		// The stopped creation ends, which lets the next one in line go.
		ws.send(JSON.stringify({ id: sent('lishs.create')[0]!.id, error: 'LISH_CREATE_CANCELLED' }));
	};
	const cli = start(CLI, ['--url', url]);
	cli.send(`datasets.import ${input}\ndatasets.import ${join(fixture, 'second')}\ndatasets.import ${join(fixture, 'third')}`);
	for (let waited = 0; sent('lishs.create').length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
	cli.press('\x03');
	for (let waited = 0; sent('lishs.stopCreate').length === 0 && waited < 300; waited++) await Bun.sleep(10);
	expect(await cli.exit()).toBe(130);
	expect(sent('lishs.stopCreate').length).toBe(1);
	expect(sent('lishs.create').length).toBe(1);
	for (const name of ['second', 'third']) {
		expect(cli.output()).toContain(`Not imported, the console is being left: ${join(fixture, name)}`);
		expect(cli.output()).not.toContain(`Importing: ${join(fixture, name)}`);
	}
}, 30_000);

for (const silent of ['events.subscribe', 'lishs.stopCreate'])
	it(`cli: names the imports it did not send when it is left while the server is silent on ${silent}`, async () => {
		onRequest = (ws, request) => {
			if (request.method !== 'lishs.create' && request.method !== silent) answer(ws, request, true);
		};
		const cli = start(CLI, ['--url', url]);
		cli.send(`datasets.import ${input}\ndatasets.import ${join(fixture, 'second')}\ndatasets.import ${join(fixture, 'third')}`);
		const last = silent === 'events.subscribe' ? silent : 'lishs.create';
		for (let waited = 0; sent(last).length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
		cli.press('\x03');
		expect(await cli.exit()).toBe(130);
		const isSent = silent === 'lishs.stopCreate';
		expect(cli.output().split('Not imported, the console is being left: ').length - 1).toBe(isSent ? 2 : 3);
		for (const path of [...(isSent ? [] : [input]), join(fixture, 'second'), join(fixture, 'third')]) expect(cli.output()).toContain(`Not imported, the console is being left: ${path}`);
		expect(cli.output().includes('may still import')).toBe(isSent);
	}, 30_000);

it('cli: has the server stop the import on Ctrl+C when nobody reads its output any more', async () => {
	onRequest = (ws, request) => {
		if (request.method !== 'lishs.create') answer(ws, request, true);
		if (request.method === 'lishs.stopCreate') ws.send(JSON.stringify({ id: sent('lishs.create')[0]!.id, error: 'LISH_CREATE_CANCELLED' }));
	};
	const cli = start(CLI, ['--url', url]);
	await cli.waitFor('Connected!');
	await cli.leave();
	cli.send(`datasets.import ${input}`);
	for (let waited = 0; sent('lishs.create').length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
	cli.press('\x03');
	for (let waited = 0; sent('lishs.stopCreate').length === 0 && waited < 300; waited++) await Bun.sleep(10);
	expect(await cli.exit()).toBe(130);
	expect(sent('lishs.stopCreate').length).toBe(1);
	expect(cli.output()).not.toContain('EPIPE');
}, 30_000);

it('cli: takes no command typed after Ctrl+C, and does not warn about one', async () => {
	onRequest = (ws, request) => {
		if (request.method === 'lishs.create') return;
		if (request.method !== 'lishs.stopCreate') return answer(ws, request, true);
		// An import would be refused by itself, whether the line is taken or not.
		cli.send(`fs.delete ${join(fixture, 'late')}`);
		void cli.waitFor(join(fixture, 'late')).then(() => {
			answer(ws, request, true);
			ws.send(JSON.stringify({ id: sent('lishs.create')[0]!.id, error: 'LISH_CREATE_CANCELLED' }));
		});
	};
	const cli = start(CLI, ['--url', url]);
	cli.send(`datasets.import ${input}`);
	for (let waited = 0; sent('lishs.create').length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
	cli.press('\x03');
	await cli.waitFor('LISH_CREATE_CANCELLED');
	expect(await cli.exit()).toBe(130);
	expect(cli.output()).not.toContain('may still import');
	expect(sent('fs.delete')).toEqual([]);
}, 30_000);

it('cli: says what was imported when Ctrl+C comes too late to stop it', async () => {
	onRequest = (ws, request) => {
		if (request.method !== 'lishs.create') answer(ws, request, true);
		// The server confirms every stop, also one of an import it is just storing.
		if (request.method === 'lishs.stopCreate') setTimeout(() => answer(ws, sent('lishs.create')[0]!, { lishID: 'stored-item' }), 200);
	};
	const cli = start(CLI, ['--url', url]);
	cli.send(`datasets.import ${input}`);
	for (let waited = 0; sent('lishs.create').length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
	cli.press('\x03');
	await cli.waitFor('Import complete. LISH ID: stored-item');
	expect(await cli.exit()).toBe(130);
	expect(cli.output()).not.toContain('may still import');
}, 30_000);

for (const how of ['the limit', 'a second Ctrl+C', 'the connection is lost', 'an answer that cannot be read'] as const) {
	it(`cli: says that an import may go on when it does not end before ${how}`, async () => {
		onRequest = (ws, request) => {
			if (request.method === 'lishs.create') return;
			if (request.method === 'lishs.stopCreate' && how === 'the connection is lost') return (ws as unknown as { close(): void }).close();
			answer(ws, request, true);
			if (request.method === 'lishs.stopCreate' && how === 'an answer that cannot be read') ws.send('not JSON');
		};
		const cli = start(CLI, ['--url', url, ...(how === 'the limit' ? ['--timeout-ms', '1000'] : [])]);
		cli.send(`datasets.import ${input}`);
		for (let waited = 0; sent('lishs.create').length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
		cli.press('\x03');
		for (let waited = 0; sent('lishs.stopCreate').length === 0 && waited < 300; waited++) await Bun.sleep(10);
		if (how === 'a second Ctrl+C') cli.press('\x03');
		await cli.waitFor('may still import and share the data');
		expect(await cli.exit()).toBe(130);
	}, 30_000);
}

it('cli: sends no import that waited for the end of a timed-out one when Ctrl+C is typed', async () => {
	onRequest = (ws, request) => {
		if (request.method === 'lishs.create') return;
		// The server confirms the end of the timed-out creation only once the console is being left.
		if (sent('lishs.stopCreate').length === 2) ws.send(JSON.stringify({ id: sent('lishs.create')[0]!.id, error: 'LISH_CREATE_CANCELLED' }));
		answer(ws, request, true);
	};
	const cli = start(CLI, ['--url', url, '--timeout-ms', '1500']);
	cli.send(`datasets.import ${input}\ndatasets.import ${join(fixture, 'second')}`);
	await cli.waitFor(`Importing: ${join(fixture, 'second')}`);
	await Bun.sleep(200);
	cli.press('\x03');
	expect(await cli.exit()).toBe(130);
	expect(sent('lishs.stopCreate').length).toBe(2);
	expect(sent('lishs.create').length).toBe(1);
}, 30_000);

for (const [name, program, args, line] of [
	['cli', CLI, ['--url', url], 'Import complete. LISH ID: stored-late'],
	['makelish', MAKELISH, makelishArgs(), 'stored-late'],
] as const) {
	it(`${name}: tells the ID of a LISH the server stored just after the limit, when the stop came too late`, async () => {
		onRequest = (ws, request) => {
			if (request.method !== 'lishs.create') answer(ws, request, true);
			if (request.method === 'lishs.stopCreate') setTimeout(() => answer(ws, sent('lishs.create')[0]!, { lishID: 'stored-late' }), 100);
		};
		const running = start(program, [...args, '--timeout-ms', '500']);
		if (name === 'cli') running.send(`datasets.import ${input}`);
		await running.waitFor(line);
		expect(await running.exit()).toBe(0);
		expect(running.output()).not.toContain('REQUEST_TIMEOUT');
	}, 30_000);
}

it('cli: says that a timed-out import may go on when Ctrl+C is typed while the next one waits for its end', async () => {
	onRequest = (ws, request) => {
		if (request.method !== 'lishs.create') answer(ws, request, true);
	};
	const cli = start(CLI, ['--url', url, '--timeout-ms', '1500']);
	cli.send(`datasets.import ${input}\ndatasets.import ${join(fixture, 'second')}`);
	await cli.waitFor(`Importing: ${join(fixture, 'second')}`);
	await Bun.sleep(1_000);
	cli.press('\x03');
	await cli.waitFor('may still import and share the data');
	expect(await cli.exit()).toBe(130);
	expect(sent('lishs.create').length).toBe(1);
}, 30_000);

for (const [how, lost, code] of [
	['quit', false, 0],
	['the end of the input', false, 0],
	['quit', true, 0],
	['the end of the input', true, 0],
	['Ctrl+C', true, 130],
] as const) {
	it(`cli: says once that a timed-out import may go on when left by ${how}${lost ? ' after the connection was lost' : ''}`, async () => {
		onRequest = (ws, request) => {
			if (request.method === 'lishs.list') return (ws as unknown as { close(): void }).close();
			// The stop is accepted, but the creation never ends.
			if (request.method === 'events.subscribe' || request.method === 'lishs.stopCreate') answer(ws, request, true);
		};
		const cli = start(CLI, ['--url', url, '--timeout-ms', '500']);
		cli.send(`datasets.import ${input}`);
		await cli.waitFor('lishs.create got neither an answer nor progress for 500 ms');
		if (lost) {
			cli.send('lishs.list');
			await cli.waitFor('Connection closed');
		}
		if (how === 'quit') cli.send('quit');
		if (how === 'Ctrl+C') cli.press('\x03');
		expect(await cli.exit()).toBe(code);
		expect(cli.output().split('may still import and share the data').length - 1).toBe(1);
	}, 30_000);
}

for (const [name, program, args, warning] of [
	['cli', CLI, ['--url', url], 'may still import and share the data'],
	['makelish', MAKELISH, makelishArgs(), UNCONFIRMED],
] as const) {
	for (const confirmed of [true, false]) {
		it.skipIf(name === 'makelish' && process.platform === 'win32')(
			`${name}: ${confirmed ? 'does not say' : 'says'} that a timed-out creation may go on when Ctrl+C comes before its end is ${confirmed ? 'confirmed' : 'lost with the connection'}`,
			async () => {
				onRequest = (ws, request) => {
					if (request.method === 'events.subscribe') return answer(ws, request, true);
					if (request.method !== 'lishs.stopCreate') return;
					// The first stop is the one of the timeout, the second the one of Ctrl+C.
					if (sent('lishs.stopCreate').length === 1) return name === 'cli' ? running.press('\x03') : running.interrupt();
					if (!confirmed) return (ws as unknown as { close(): void }).close();
					ws.send(JSON.stringify({ id: sent('lishs.create')[0]!.id, error: 'LISH_CREATE_CANCELLED' }));
					for (const stop of sent('lishs.stopCreate')) answer(ws, stop, true);
				};
				const running = start(program, [...args, '--timeout-ms', '1500']);
				if (name === 'cli') running.send(`datasets.import ${input}`);
				await running.waitFor(confirmed ? 'lishs.create got neither an answer nor progress for 1500 ms' : warning);
				expect(await running.exit()).toBe(130);
				expect(sent('lishs.stopCreate').length).toBe(2);
				expect(running.output().split(warning).length - 1).toBe(confirmed ? 0 : 1);
			},
			30_000
		);
	}
}

for (const [when, how, unreadable] of [
	['before', 'quit', false],
	['before', 'the end of the input', false],
	['after', 'quit', false],
	['after', 'the end of the input', false],
	['before', 'quit', true],
] as const) {
	it(`cli: says once that a running import may go on when ${unreadable ? 'an answer cannot be read' : 'the connection is lost'} ${when} it is left by ${how}`, async () => {
		let socket!: TestSocket;
		onRequest = (ws, request) => {
			socket = ws;
			if (request.method !== 'lishs.create') answer(ws, request, true);
		};
		const cli = start(CLI, ['--url', url]);
		cli.send(`datasets.import ${input}`);
		for (let waited = 0; sent('lishs.create').length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
		const lose = (): unknown => (unreadable ? socket.send('not JSON') : (socket as unknown as { close(): void }).close());
		if (when === 'before') {
			lose();
			await cli.waitFor(unreadable ? UNREADABLE : 'Connection closed');
		}
		if (how === 'quit') cli.send('quit');
		const ended = cli.exit();
		if (when === 'after') {
			await cli.waitFor('Waiting for 1 running command');
			lose();
		}
		expect(await ended).toBe(0);
		expect(cli.output().split('may still import and share the data').length - 1).toBe(1);
	}, 30_000);
}

for (const reports of [true, false]) {
	it.skipIf(process.platform === 'win32')(
		`makelish: ${reports ? 'goes on with a creation that reported' : 'gives up on a creation that was silent'} while the program was suspended for longer than the limit`,
		async () => {
			let progress: ReturnType<typeof setInterval> | undefined;
			onRequest = (ws, request) => {
				if (request.method !== 'lishs.create') return answer(ws, request, true);
				if (reports) progress = setInterval(() => ws.send(JSON.stringify({ event: 'lishs.create:progress', data: { type: 'file-list', files: [] } })), 100);
			};
			try {
				const makelish = start(MAKELISH, [...makelishArgs(), '--timeout-ms', '1000']);
				for (let waited = 0; sent('lishs.create').length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
				makelish.suspend();
				await Bun.sleep(2_000);
				makelish.resume();
				await Bun.sleep(2_000);
				expect(sent('lishs.stopCreate').length).toBe(reports ? 0 : 1);
				if (reports) makelish.interrupt();
				expect(await makelish.exit()).toBe(reports ? 130 : 1);
			} finally {
				clearInterval(progress);
			}
		},
		30_000
	);
}

it('cli: does not warn about an import that Ctrl+C kept from being sent', async () => {
	// Nothing is answered, so the import still waits for its events.
	onRequest = () => {};
	const cli = start(CLI, ['--url', url]);
	cli.send(`datasets.import ${input}`);
	for (let waited = 0; sent('events.subscribe').length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
	cli.press('\x03');
	for (let waited = 0; sent('lishs.stopCreate').length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
	// The second one leaves without waiting for the server.
	cli.press('\x03');
	expect(await cli.exit()).toBe(130);
	expect(sent('lishs.create')).toEqual([]);
	expect(cli.output()).not.toContain('may still import');
}, 30_000);

it('cli: does not warn about an import that the lost connection kept from being sent', async () => {
	onRequest = ws => (ws as unknown as { close(): void }).close();
	const cli = start(CLI, ['--url', url]);
	cli.send(`datasets.import ${input}`);
	await cli.waitFor('Connection closed');
	expect(await cli.exit()).toBe(0);
	expect(sent('lishs.create')).toEqual([]);
	expect(cli.output()).not.toContain('may still import');
}, 30_000);

for (const next of [false, true]) {
	it(`cli: tells the ID of a LISH the server stored after the wait for the stop${next ? ', while the next import waits for its end' : ''}`, async () => {
		let socket!: TestSocket;
		onRequest = (ws, request) => {
			socket = ws;
			if (request.method !== 'lishs.create') return answer(ws, request, true);
			if (sent('lishs.create').length === 2) answer(ws, request, { lishID: 'stored-next' });
		};
		const second = join(fixture, 'second');
		const cli = start(CLI, ['--url', url, '--timeout-ms', '1000']);
		cli.send(`datasets.import ${input}`);
		if (next) cli.send(`datasets.import ${second}`);
		await cli.waitFor('lishs.create got neither an answer nor progress for 1000 ms');
		if (next) await cli.waitFor(`Importing: ${second}`);
		answer(socket, sent('lishs.create')[0]!, { lishID: 'stored-late' });
		await cli.waitFor(`LISH ID: stored-late (${input})`);
		if (next) await cli.waitFor(`LISH ID: stored-next (${second})`);
		cli.send('quit');
		expect(await cli.exit()).toBe(0);
		expect(cli.output().split('stored-late').length - 1).toBe(1);
		expect(cli.output()).not.toContain('may still import');
	}, 30_000);
}

it('sends no creation that waits for its turn once the creations are stopped', async () => {
	const client = new APIClient(url);
	onRequest = (ws, request) => {
		if (request.method !== 'lishs.stopCreate') return;
		answer(ws, request, true);
		ws.send(JSON.stringify({ id: sent('lishs.create')[0]!.id, error: 'LISH_CREATE_CANCELLED' }));
	};
	await client.connect();
	try {
		const calls = [client.call('lishs.create', {}), client.call('lishs.create', {})].map(call => call.catch(error => String(error.message)));
		await client.stopCreation();
		expect(await calls[0]).toBe('LISH_CREATE_CANCELLED');
		expect(await calls[1]).toContain('lishs.create was not sent');
		expect(sent('lishs.create').length).toBe(1);
	} finally {
		client.close();
	}
}, 30_000);

it('sends no creation while one given up on may still be reporting, and sends the next once the server ends it', async () => {
	const client = new APIClient(url, { requestTimeoutMs: 300 });
	let reporting: ReturnType<typeof setInterval> | undefined;
	let socket!: TestSocket;
	onRequest = (ws, request) => {
		socket = ws;
		if (request.method === 'lishs.stopCreate') return answer(ws, request, true);
		if (request.method !== 'lishs.create') return;
		if (sent('lishs.create').length > 1) return answer(ws, request, 'created');
		// Silent past its limit, then its late list of files and progress without an end.
		setTimeout(() => {
			ws.send(JSON.stringify({ event: 'lishs.create:progress', data: { type: 'file-list', files: [] } }));
			reporting = setInterval(() => ws.send(JSON.stringify({ event: 'lishs.create:progress', data: [] })), 50);
		}, 400);
	};
	await client.connect();
	try {
		const failed = [client.call('lishs.create', {}), client.call('lishs.create', {})].map(call => call.catch(error => String(error.message)));
		expect(await failed[0]).toContain('got neither an answer nor progress for 300 ms');
		expect(await Promise.race([failed[1], Bun.sleep(3_000).then(() => 'still waiting')])).toContain('lishs.create was not sent: the server has not confirmed the end of the creation before it');
		expect(sent('lishs.create').length).toBe(1);
		const third = client.call('lishs.create', {});
		socket.send(JSON.stringify({ id: sent('lishs.create')[0]!.id, error: 'LISH_CREATE_CANCELLED' }));
		expect(await third).toBe('created');
	} finally {
		clearInterval(reporting);
		client.close();
	}
}, 30_000);

it('counts progress for the next creation once the server has answered the one given up on', async () => {
	const client = new APIClient(url, { requestTimeoutMs: 1000 });
	let reporting: ReturnType<typeof setInterval> | undefined;
	onRequest = (ws, request) => {
		if (request.method === 'lishs.stopCreate') {
			answer(ws, request, true);
			ws.send(JSON.stringify({ id: sent('lishs.create')[0]!.id, error: 'LISH_CREATE_CANCELLED' }));
		}
		if (request.method !== 'lishs.create' || sent('lishs.create').length < 2) return;
		reporting = setInterval(() => ws.send(JSON.stringify({ event: 'lishs.create:progress', data: [] })), 50);
		setTimeout(() => answer(ws, request, 'created'), 2500);
	};
	await client.connect();
	try {
		const first = client.call('lishs.create', {}).catch(error => String(error.message));
		const second = client.call('lishs.create', {});
		expect(await first).toContain('got neither an answer nor progress for 1000 ms');
		expect(await second).toBe('created');
	} finally {
		clearInterval(reporting);
		client.close();
	}
}, 30_000);

it('cli: asks for the progress again for the next import when the first subscription failed', async () => {
	onRequest = (ws, request) => {
		if (request.method === 'events.subscribe' && sent('events.subscribe').length === 1) return void ws.send(JSON.stringify({ id: request.id, error: 'INTERNAL_ERROR' }));
		answer(ws, request, request.method === 'lishs.create' ? { lishID: `id-${sent('lishs.create').length}` } : true);
	};
	const cli = start(CLI, ['--url', url]);
	cli.send(`datasets.import ${input}\ndatasets.import ${input}\ndatasets.import ${input}`);
	expect(await cli.exit()).toBe(0);
	expect(sent('lishs.create').length).toBe(2);
	expect(sent('events.subscribe').length).toBe(2);
	expect(cli.output()).toContain('LISH ID: id-2');
}, 30_000);

it.skipIf(process.platform === 'win32')(
	'cli: ends as interrupted when Ctrl+C comes while quit waits for an import',
	async () => {
		onRequest = (ws, request) => {
			if (request.method === 'lishs.create') return;
			if (request.method !== 'lishs.stopCreate') return answer(ws, request, true);
			// The creation ends first, and with it the last command quit waits for.
			ws.send(JSON.stringify({ id: sent('lishs.create')[0]!.id, error: 'LISH_CREATE_CANCELLED' }));
			setTimeout(() => answer(ws, request, true), 300);
		};
		const cli = start(CLI, ['--url', url]);
		cli.send(`datasets.import ${input}`);
		for (let waited = 0; sent('lishs.create').length === 0 && waited < 1_000; waited++) await Bun.sleep(10);
		cli.send('quit');
		await cli.waitFor('Waiting for 1 running command');
		cli.interrupt();
		expect(await cli.exit()).toBe(130);
		expect(cli.output()).not.toContain('Bye!');
	},
	30_000
);
