import { afterAll, beforeEach } from 'bun:test';
import { join } from 'node:path';

/** The tool's entry point, run by the tests as a real process. */
export const TOOL = join(import.meta.dir, '..', 'libershare-cli.ts');

/** The built binary the tests run in place of the sources, when `LIBERSHARE_CLI_BINARY` names one. */
export const BINARY = process.env['LIBERSHARE_CLI_BINARY'] || undefined;

/** The command that starts the tool: the built binary an environment names, or the sources under the running Bun. */
export function toolCommand(env: Record<string, string | undefined>): string[] {
	const binary = env['LIBERSHARE_CLI_BINARY'];
	return binary ? [binary] : [process.execPath, TOOL];
}

/** One request the stand-in server received. */
export interface TestRequest {
	id: string;
	method: string;
	params: Record<string, unknown>;
}

/** An answer that is an error: the code and detail the backend would send. */
export class Failure {
	readonly code: string;
	readonly detail: string | undefined;

	constructor(code: string, detail?: string) {
		this.code = code;
		this.detail = detail;
	}
}

/** What the server answers a method with: a value, or a function of the request's parameters. */
export type Answer = unknown | ((params: Record<string, unknown>) => unknown);

/** What one run of the tool printed and how it ended. */
export interface Outcome {
	code: number;
	/** The signal that ended the run; `null` when the tool ended by itself. */
	signal: NodeJS.Signals | null;
	out: string;
	err: string;
}

interface Socket {
	send(data: string): unknown;
	close(): unknown;
}

/** How a test changes one run of the tool. */
export interface RunOptions {
	/** What starts the tool in place of {@link toolCommand}. */
	command?: string[];
	env?: Record<string, string>;
	cwd?: string;
	/** Handed the process once it runs, for a test that signals it. */
	onSpawn?: (process: { kill(signal?: NodeJS.Signals): void }) => void;
	/** What the program reads from its standard input; without it there is none. */
	input?: string;
}

/** What the tool asks about on the way, answered as by a node with nothing to say; a test that cares gives its own answer. */
const QUIET: Record<string, Answer> = {
	'events.subscribe': true,
	'lishs.get': (params: Record<string, unknown>) => ({ id: params['lishID'], directory: `/data/finished/${params['lishID']}`, fileCount: 1, directoryCount: 0, verifiedChunks: 1, totalChunks: 1 }),
	'transfer.getActiveTransfers': [],
	'lishnets.infoAll': [{ networkID: 'joined', name: 'Joined', enabled: true, joined: true, bootstrapPeers: [] }],
	'lishnets.parseFromFile': [],
};

/**
 * A stand-in for the backend: it answers from a table, records what it was asked, and stays
 * silent about a method the table does not hold. Registers its own cleanup with the test runner.
 */
export function standIn() {
	const requests: TestRequest[] = [];
	const handshakes: string[] = [];
	const sockets = new Set<Socket>();
	let answers: Record<string, Answer> = {};
	let onRequest: (request: TestRequest) => void = () => {};
	const server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		fetch(req, s) {
			handshakes.push(req.url);
			return s.upgrade(req, { data: {} }) ? undefined : new Response('expected websocket', { status: 400 });
		},
		websocket: {
			open(ws) {
				sockets.add(ws);
			},
			close(ws) {
				sockets.delete(ws);
			},
			message(ws, frame) {
				const request = JSON.parse(String(frame)) as TestRequest;
				requests.push(request);
				if (request.method in answers) {
					const answer = answers[request.method];
					const result = typeof answer === 'function' ? answer(request.params) : answer;
					if (result instanceof Failure) ws.send(JSON.stringify({ id: request.id, error: result.code, errorDetail: result.detail }));
					else ws.send(JSON.stringify({ id: request.id, result }));
				}
				onRequest(request);
			},
		},
	});
	const url = `ws://127.0.0.1:${server.port}`;
	// Not awaited: after its sockets have closed, the promise from stop() may never settle.
	afterAll(() => void server.stop(true));
	beforeEach(() => {
		requests.length = 0;
		handshakes.length = 0;
		answers = { ...QUIET };
		onRequest = () => {};
	});

	/** Run the tool to its end on the given command line; the server's address is not added. */
	async function bare(args: string[], options: RunOptions = {}): Promise<Outcome> {
		const env: Record<string, string> = { ...(process.env as Record<string, string>) };
		delete env['LISH_TOKEN'];
		delete env['LISH_URL'];
		Object.assign(env, options.env);
		const proc = Bun.spawn([...(options.command ?? toolCommand(process.env)), ...args], { env, stdout: 'pipe', stderr: 'pipe', stdin: options.input === undefined ? 'ignore' : new Blob([options.input]), ...(options.cwd ? { cwd: options.cwd } : {}) });
		// A run that waits without a limit is ended here, and its exit code then fails the test.
		options.onSpawn?.(proc);
		const killer = setTimeout(() => proc.kill(), 20_000);
		const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		clearTimeout(killer);
		return { code, signal: proc.signalCode, out, err };
	}

	return {
		url,
		requests,
		handshakes,
		/** Set what the server answers; a method left out gets no answer at all. */
		answer(table: Record<string, Answer>): void {
			answers = { ...QUIET, ...table };
		},
		/** Run a function after every request, once its answer was sent. */
		afterRequest(hook: (request: TestRequest) => void): void {
			onRequest = hook;
		},
		/** Send an event to every connected client. */
		emit(event: string, data: unknown): void {
			for (const socket of sockets) socket.send(JSON.stringify({ event, data }));
		},
		/** Close the connection of every client, as a backend that went away does. */
		disconnect(): void {
			for (const socket of sockets) socket.close();
		},
		/** The requests of one method, in the order they came. */
		sent(method: string): TestRequest[] {
			return requests.filter(request => request.method === method);
		},
		bare,
		/** Run the tool against this server. */
		run(...args: string[]): Promise<Outcome> {
			return bare(['--url', url, ...args]);
		},
		/** Run the tool against this server, with options for the run. */
		runWith(options: RunOptions, ...args: string[]): Promise<Outcome> {
			return bare(['--url', url, ...args], options);
		},
	};
}
