/*
 * A simple API client that communicates with a server over WebSocket.
 * we should partly unify this with the
 */

import { CodedError, ErrorCodes } from '@shared';

interface Request {
	id: string;
	method: string;
	params?: Record<string, any> | undefined;
}

/**
 * The URL to connect to: a token given in `--url` wins, otherwise `LISH_TOKEN` is added as the
 * single `token` parameter. Two tokens in the URL are refused rather than guessed between.
 */
export function withToken(url: string, envToken: string | undefined): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		// A malformed URL can contain credentials that cannot be safely extracted.
		throw new Error('the URL cannot be parsed');
	}
	if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') throw new Error('the URL must use ws:// or wss://');
	const given = parsed.searchParams.getAll('token');
	if (given.length > 1) throw new Error('the URL carries more than one token');
	// A WebSocket URL cannot carry one, and the error that says so would print the token.
	if (parsed.href.includes('#')) throw new Error('the URL must not have a fragment');
	if (given.length === 0 && envToken) parsed.searchParams.set('token', envToken);
	return parsed.toString();
}

/**
 * A message fit for the terminal: every token the CLI knows of — from the environment or the
 * URL, raw or percent-encoded — and any `token=` query value replaced by `***`. Error messages
 * from URL parsing and from the WebSocket quote the URL they were given.
 */
export function redactTokens(message: string, url: string, envToken: string | undefined): string {
	const secrets = new Set<string>();
	if (envToken) secrets.add(envToken);
	try {
		for (const token of new URL(url).searchParams.getAll('token')) if (token) secrets.add(token);
	} catch {}
	let out = message;
	for (const secret of secrets) {
		// Match partially encoded values too, including percent escapes for unreserved letters.
		const pattern = Array.from(secret, character => {
			const literal = character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			const encoded = [...new TextEncoder().encode(character)]
				.map(byte => {
					const hex = byte.toString(16).padStart(2, '0');
					return '%' + hex.replace(/[a-f]/g, digit => `[${digit}${digit.toUpperCase()}]`);
				})
				.join('');
			return `(?:${literal}|${encoded})`;
		}).join('');
		// Short tokens still get redacted when quoted or delimited, without destroying words.
		const bounded = secret.length < 4 ? `(?<![\\p{L}\\p{N}_])${pattern}(?![\\p{L}\\p{N}_])` : pattern;
		out = out.replace(new RegExp(bounded, 'gu'), '***');
	}
	return out.replace(/([?&])([^=&#\s"']+)=([^&#\s"']*)/g, (field, separator: string, key: string) => {
		try {
			if (decodeURIComponent(key.replace(/\+/g, ' ')).toLowerCase() === 'token') return `${separator}${key}=***`;
		} catch {}
		return field;
	});
}

/**
 * {@link redactTokens} for the data of an answer. A token of a few characters is left to its `token`
 * field there: the same characters occur in IDs and paths, and nobody could use those any more.
 */
export function redactAnswer(text: string, url: string, envToken: string | undefined): string {
	const long = (token: string | null | undefined): boolean => !!token && token.length >= 8;
	const fromURL = URL.canParse(url) ? new URL(url).searchParams.get('token') : null;
	return redactTokens(text, long(fromURL) ? url : '', long(envToken) ? envToken : undefined);
}

/** The URL as shown to the user: no query (it holds the token) and no credentials. */
export function displayURL(url: string): string {
	const parsed = new URL(url);
	parsed.search = '';
	parsed.username = '';
	parsed.password = '';
	return parsed.toString();
}

/** How long connecting may take. A server that accepts the TCP connection and then says nothing reports no error on its own. */
export const CONNECT_TIMEOUT_MS = 10_000;
/**
 * What both programs print after a failed connection. Why it failed stays unsaid — the text the
 * runtime gives quotes the URL with its token — so the two usual reasons are named instead.
 */
export const CONNECT_HINT = 'Check that the backend runs at this address and that LISH_TOKEN holds its token.';
/** How long a request may stay unanswered. */
export const REQUEST_TIMEOUT_MS = 60_000;
/** How long a LISH creation may stay silent: it scans and hashes all of its data before it answers. */
export const CREATE_TIMEOUT_MS = 3_600_000;
/** How long stopping a creation may take: the server only marks it as cancelled. */
export const STOP_TIMEOUT_MS = 5_000;
/** The longest delay a timer takes; a longer one fires at once. */
export const MAX_TIMEOUT_MS = 2_147_483_647;
/** A timer this much behind its time was held up by more than a busy moment. */
const LATE_TIMER_MS = 100;
/** How long a request may still get its answer or progress after such a delay. */
const RESUME_GRACE_MS = 5_000;

/** What both programs print for a `--timeout-ms` they cannot use. The value is not repeated. */
export const INVALID_TIMEOUT = `Invalid --timeout-ms: expected an integer from 1 to ${MAX_TIMEOUT_MS}.`;

/**
 * Read the value of `--timeout-ms`: whole milliseconds, written in plain digits. Zero and "no
 * limit" are not offered, since waiting without a limit is what the option exists to prevent.
 *
 * @throws an error carrying {@link INVALID_TIMEOUT} for anything else, a missing value included.
 */
export function parseTimeoutMs(value: string | undefined): number {
	const timeoutMs = value !== undefined && /^[1-9][0-9]*$/.test(value) ? Number(value) : NaN;
	if (!(timeoutMs <= MAX_TIMEOUT_MS)) throw new Error(INVALID_TIMEOUT);
	return timeoutMs;
}

/** What a failed request says: its message, with the detail the server gave unless the message holds it already. */
export function failureText(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const detail = (error as { detail?: unknown } | null)?.detail;
	return typeof detail === 'string' && detail !== '' && !message.includes(detail) ? `${message}: ${detail}` : message;
}

/** Requests that report progress while they run, and the event that carries it. */
const PROGRESS_EVENTS: ReadonlyMap<string, string> = new Map([
	['lishs.create', 'lishs.create:progress'],
	['lishs.createSigned', 'lishs.create:progress'],
]);

/** Limits of one {@link APIClient}; the defaults apply where a field is left out. */
export interface APIClientOptions {
	/** Limit for connecting, in milliseconds. */
	readonly connectTimeoutMs?: number | undefined;
	/** Limit for every request, in milliseconds, in place of {@link REQUEST_TIMEOUT_MS} and {@link CREATE_TIMEOUT_MS}. */
	readonly requestTimeoutMs?: number | undefined;
}

interface PendingRequest {
	readonly method: string;
	readonly params: Record<string, any> | undefined;
	readonly timeoutMs: number;
	/** The event whose arrival shows that the server is still working on this request. */
	readonly progressEvent: string | undefined;
	readonly resolve: (value: any) => void;
	readonly reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout> | undefined;
}

/** An answer to a request, as the server sends it. */
interface ServerResponse {
	readonly id: string;
	readonly result?: unknown;
	readonly error?: string | null;
	readonly errorDetail?: unknown;
}

/** A notification the server sends on its own. */
interface ServerEvent {
	readonly event: string;
	readonly data?: unknown;
}

/**
 * Read one message from the server, or `null` when it is neither an answer nor an event. Only
 * the envelope is checked — what a result or an event carries is up to whoever asked for it, and
 * fields this version does not know are left alone.
 */
function readMessage(data: unknown): ServerResponse | ServerEvent | null {
	if (typeof data !== 'string') return null;
	let message: unknown;
	try {
		message = JSON.parse(data);
	} catch {
		return null;
	}
	// An array passes as an object here and fails below, having neither an id nor an event.
	if (!message || typeof message !== 'object') return null;
	const { id, event, error } = message as Record<string, unknown>;
	if (typeof id === 'string') return error == null || typeof error === 'string' ? (message as ServerResponse) : null;
	return typeof event === 'string' && event !== '' ? (message as ServerEvent) : null;
}

/** An answer carries the id of its request; an event may carry an empty one or none. */
function isResponse(message: ServerResponse | ServerEvent): message is ServerResponse {
	return typeof (message as ServerResponse).id === 'string';
}

/** A limit that a timer can take, or `undefined` for a value that would disable or break it. */
function usableTimeout(timeoutMs: number | undefined): number | undefined {
	return timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.ceil(timeoutMs), MAX_TIMEOUT_MS) : undefined;
}

/**
 * WebSocket client of the backend API for the command-line tools.
 *
 * Nothing waits without a limit: connecting and every request end in an error when the server
 * stays silent. A timed-out request is only given up on locally, except for a creation, which the
 * server is asked to stop.
 */
export class APIClient {
	private readonly url: string;
	private readonly envToken = process.env['LISH_TOKEN'];
	private readonly connectTimeoutMs: number;
	private readonly requestTimeoutMs: number | undefined;
	private ws: WebSocket | null = null;
	private connecting: Promise<void> | null = null;
	/** Ends the connection attempt in progress with the given error. */
	private abortConnect: ((error: Error) => void) | null = null;
	/** Why the connection ended, for requests made after it did. */
	private lost: Error | null = null;
	private pending = new Map<string, PendingRequest>();
	private eventHandlers = new Map<string, ((data: any) => void)[]>();
	private lostHandlers: ((error: Error) => void)[] = [];
	/** Ends when the last creation made has ended; `undefined` when none runs. */
	private creationTurn: Promise<void> | undefined;
	/** Creations given up on that the server has not answered yet, with their parameters: until it does, they may be reporting progress. */
	private readonly abandoned = new Map<string, Record<string, any> | undefined>();
	/** Whether the connection ended before the server answered a creation: what became of it is never told. */
	private endLost = false;
	/** Takes the result of a creation given up on while its caller still waits for the stop. */
	private claimLate: ((result: unknown) => void) | undefined;
	/** Called with the result of a creation that ended well only after its caller was told that it timed out. */
	onLateCreation: ((result: any, params: Record<string, any> | undefined) => void) | undefined;
	/** Called when the last of {@link abandoned} has been answered. */
	private onNoneAbandoned: (() => void) | undefined;
	/** Raised by close() and stopCreation(), so that a creation still waiting for its turn is not sent afterwards. */
	private generation = 0;

	constructor(url: string, options: APIClientOptions = {}) {
		try {
			this.url = withToken(url, this.envToken);
		} catch (error) {
			throw new Error('Invalid --url: ' + redactTokens(String(error instanceof Error ? error.message : error), url, this.envToken));
		}
		this.connectTimeoutMs = usableTimeout(options.connectTimeoutMs) ?? CONNECT_TIMEOUT_MS;
		this.requestTimeoutMs = usableTimeout(options.requestTimeoutMs);
	}

	/** Open the connection. Calls made while it is opening share one attempt; an open connection is kept. */
	connect(): Promise<void> {
		if (this.connecting) return this.connecting;
		if (this.ws) return Promise.resolve();
		let socket: WebSocket;
		try {
			socket = new WebSocket(this.url);
		} catch {
			// Runtime constructor errors may quote arbitrary URL encodings and credentials.
			return Promise.reject(new Error('WebSocket connection could not be created'));
		}
		this.ws = socket;
		this.lost = null;
		this.connecting = new Promise<void>((resolve, reject) => {
			let opened = false;
			const finish = (error?: Error): void => {
				clearTimeout(timer);
				this.connecting = null;
				this.abortConnect = null;
				if (!error) return resolve();
				this.drop(socket);
				reject(error);
			};
			const timer = setTimeout(() => finish(new Error(`Connection timed out after ${this.connectTimeoutMs} ms`)), this.connectTimeoutMs);
			this.abortConnect = finish;
			socket.onopen = () => {
				opened = true;
				finish();
			};
			// The event's own text quotes the URL with its credentials, so it is not passed on.
			socket.onerror = () => {
				if (!opened) finish(new Error('WebSocket connection failed'));
			};
			socket.onclose = () => {
				if (opened) this.disconnected(socket, new Error('Connection closed'));
				else finish(new Error('Connection closed before it was established'));
			};
			socket.onmessage = event => this.receive(socket, event.data);
		});
		return this.connecting;
	}

	/** Whether the server was sent a creation and has not told its end, also one this client gave up on or lost with the connection. */
	get creationUnconfirmed(): boolean {
		return this.endLost || this.abandoned.size > 0 || [...this.pending.values()].some(request => request.progressEvent);
	}

	private error(message: string): Error {
		return new Error(this.redact(message));
	}

	/** The text with the token of this client, and the value of any `token` query field, replaced by `***`. */
	redact(text: string): string {
		return redactTokens(text, this.url, this.envToken);
	}

	/** Detach from a socket and close it, so that nothing it reports later reaches this client. */
	private drop(socket: WebSocket): void {
		socket.onopen = null;
		socket.onerror = null;
		socket.onclose = null;
		socket.onmessage = null;
		try {
			socket.close();
		} catch {}
		if (this.ws === socket) this.ws = null;
		// No answer comes over a connection that is gone.
		this.endLost = this.creationUnconfirmed;
		this.abandoned.clear();
		this.onNoneAbandoned?.();
	}

	/** The connection is gone: every waiting request ends with the reason, and later ones are told it too. */
	private disconnected(socket: WebSocket, error: Error): void {
		if (this.ws !== socket) return;
		this.drop(socket);
		this.lost = error;
		this.failAll(error);
		for (const handler of this.lostHandlers.splice(0)) handler(error);
	}

	/**
	 * Run `handler` once the connection is lost, with the reason; at once when it already is.
	 * Whoever only listens for events has no request that would end with it. Closing the
	 * connection with {@link close} is not a loss.
	 */
	onLost(handler: (error: Error) => void): void {
		if (this.lost) handler(this.lost);
		else this.lostHandlers.push(handler);
	}

	private failAll(error: Error): void {
		const requests = [...this.pending.values()];
		this.pending.clear();
		for (const request of requests) {
			clearTimeout(request.timer);
			request.reject(error);
		}
	}

	/** Remove a request from the waiting ones, with its timer; `undefined` when it already ended. */
	private take(id: string): PendingRequest | undefined {
		const request = this.pending.get(id);
		if (!request) return undefined;
		this.pending.delete(id);
		clearTimeout(request.timer);
		return request;
	}

	/** Start the limit of a request, or start it again from now. */
	private arm(id: string, request: PendingRequest, limitMs = request.timeoutMs): void {
		clearTimeout(request.timer);
		const due = performance.now() + limitMs;
		request.timer = setTimeout(() => {
			if (this.pending.get(id) !== request) return;
			// This program was suspended, or the computer slept: what the server sent meanwhile is not read yet.
			if (performance.now() - due > LATE_TIMER_MS) return this.arm(id, request, Math.min(request.timeoutMs, RESUME_GRACE_MS));
			this.pending.delete(id);
			if (request.progressEvent) this.abandoned.set(id, request.params);
			// A creation that reported for an hour and then fell silent did not go "without an answer" for its limit.
			const missed = request.progressEvent ? 'neither an answer nor progress' : 'no answer';
			const after = request.progressEvent ? 'the server was asked to stop it' : 'the server may still be working on it';
			request.reject(new CodedError(ErrorCodes.REQUEST_TIMEOUT, `${request.method} got ${missed} for ${request.timeoutMs} ms; ${after} (--timeout-ms sets the limit)`));
		}, limitMs);
	}

	private receive(socket: WebSocket, data: unknown): void {
		if (this.ws !== socket) return;
		const msg = readMessage(data);
		if (!msg) {
			// Nothing says which request such a message was meant for, so none of them can be
			// left waiting for an answer that may have just been lost. The text of the message
			// and of the parser's complaint about it stay out of the error: both quote the server.
			this.disconnected(socket, new CodedError(ErrorCodes.PARSE_ERROR, 'the server sent a message this client cannot read'));
			return;
		}
		if (isResponse(msg)) {
			// Response to a request; one that already timed out is not waited for any more.
			const request = this.take(msg.id);
			if (!request) {
				const params = this.abandoned.get(msg.id);
				if (!this.abandoned.delete(msg.id)) return;
				if (!msg.error) (this.claimLate ?? this.onLateCreation)?.(msg.result, params);
				if (this.abandoned.size === 0) this.onNoneAbandoned?.();
				return;
			}
			if (msg.error) request.reject(Object.assign(this.error(msg.error), { code: msg.error, detail: typeof msg.errorDetail === 'string' ? this.redact(msg.errorDetail) : msg.errorDetail }));
			else request.resolve(msg.result);
			return;
		}
		// Progress restarts the limit of the creation that runs, and of no other request. The event
		// does not say which creation it reports on, which is why one runs at a time (see call()).
		for (const [id, request] of this.pending) if (request.progressEvent === msg.event) this.arm(id, request);
		for (const handler of [...(this.eventHandlers.get(msg.event) || [])]) {
			try {
				handler(msg.data);
			} catch {
				// An exception leaving this callback ends the process. A handler that only displays
				// progress must not take a creation that runs for hours down with it.
			}
		}
	}

	/**
	 * Send a request and wait for its answer.
	 *
	 * @param timeoutMs limit for this request; otherwise the one of the client, otherwise the default
	 * for the method. A creation counts it from its last progress message, which arrives only when
	 * the caller subscribed to it. A creation made while another runs is sent when that one ends,
	 * and its limit starts then. After one that was given up on, the server has to confirm its end
	 * within the limit of an ordinary request; otherwise the next one fails without being sent.
	 */
	call<T = any>(method: string, params?: Record<string, any>, timeoutMs?: number): Promise<T> {
		if (!PROGRESS_EVENTS.has(method)) return this.send<T>(method, params, timeoutMs);
		const generation = this.generation;
		const run = async (): Promise<T> => {
			if (this.generation === generation && this.abandoned.size > 0) await this.noneAbandoned(usableTimeout(timeoutMs) ?? this.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
			if (this.generation !== generation) throw new Error(this.ws ? `${method} was not sent: the creations were stopped` : 'Connection closed');
			// Its progress would extend the limit of this creation.
			if (this.abandoned.size > 0) throw new CodedError(ErrorCodes.REQUEST_TIMEOUT, `${method} was not sent: the server has not confirmed the end of the creation before it`);
			try {
				return await this.send<T>(method, params, timeoutMs);
			} catch (error) {
				if ((error as { code?: unknown }).code !== ErrorCodes.REQUEST_TIMEOUT) throw error;
				let late: { readonly value: T } | undefined;
				this.claimLate = result => (late = { value: result as T });
				const stopped = await this.sendStop(timeoutMs).then(
					() => true,
					() => false
				);
				if (stopped && this.abandoned.size > 0) await this.noneAbandoned(this.stopLimit(timeoutMs));
				this.claimLate = undefined;
				// The stop came too late: the LISH is there, and its ID is worth more than the error.
				if (late) return (late as { value: T }).value;
				throw error;
			}
		};
		const turn = this.creationTurn ? this.creationTurn.then(run) : run();
		const ended: Promise<void> = turn.then(
			() => {},
			() => {}
		);
		this.creationTurn = ended;
		void ended.then(() => {
			if (this.creationTurn === ended) this.creationTurn = undefined;
		});
		return turn;
	}

	/** Ask the server to stop the creation of this client, and drop those that wait for their turn. Waits no longer than the creation itself was allowed to be silent. */
	stopCreation(timeoutMs?: number): Promise<unknown> {
		this.generation++;
		return this.sendStop(timeoutMs);
	}

	private sendStop(timeoutMs?: number): Promise<unknown> {
		return this.send('lishs.stopCreate', undefined, this.stopLimit(timeoutMs));
	}

	private stopLimit(timeoutMs: number | undefined): number {
		return Math.min(STOP_TIMEOUT_MS, usableTimeout(timeoutMs) ?? this.requestTimeoutMs ?? STOP_TIMEOUT_MS);
	}

	/** Wait until the server has answered every creation given up on, but no longer than the limit. */
	private async noneAbandoned(limitMs: number): Promise<void> {
		await new Promise<void>(resolve => {
			const timer = setTimeout(resolve, limitMs);
			this.onNoneAbandoned = () => {
				clearTimeout(timer);
				resolve();
			};
		});
		this.onNoneAbandoned = undefined;
	}

	private async send<T>(method: string, params: Record<string, any> | undefined, timeoutMs: number | undefined): Promise<T> {
		const socket = this.ws;
		if (!socket || socket.readyState !== WebSocket.OPEN) throw this.lost ?? new Error('Not connected');
		const id = crypto.randomUUID();
		const request: Request = { id, method, params };
		// Serialized before the request is registered: a value JSON cannot carry then leaves nothing behind.
		const frame = JSON.stringify(request);
		const progressEvent = PROGRESS_EVENTS.get(method);
		const limit = usableTimeout(timeoutMs) ?? this.requestTimeoutMs ?? (progressEvent ? CREATE_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
		return new Promise((resolve, reject) => {
			const waiting: PendingRequest = { method, params, timeoutMs: limit, progressEvent, resolve, reject, timer: undefined };
			// Registered before sending, so an answer cannot arrive ahead of the request it belongs to.
			this.pending.set(id, waiting);
			this.arm(id, waiting);
			try {
				socket.send(frame);
			} catch {
				this.take(id);
				reject(new Error('The request could not be sent'));
			}
		});
	}

	on(event: string, handler: (data: any) => void): void {
		const handlers = this.eventHandlers.get(event) || [];
		handlers.push(handler);
		this.eventHandlers.set(event, handlers);
	}

	off(event: string, handler: (data: any) => void): void {
		const handlers = this.eventHandlers.get(event) || [];
		const index = handlers.indexOf(handler);
		if (index !== -1) handlers.splice(index, 1);
	}

	/** Close the connection and end everything that waits on it, without waiting for the server. Safe to repeat. */
	close(): void {
		const error = new Error('Connection closed');
		this.generation++;
		this.abortConnect?.(error);
		if (this.ws) this.drop(this.ws);
		this.lost = null;
		this.lostHandlers = [];
		this.failAll(error);
	}
}
