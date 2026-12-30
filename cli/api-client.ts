/*
 * A simple API client that communicates with a server over WebSocket.
 * we should partly unify this with the
 */

import { CodedError, ErrorCodes } from '@shared';
import { CHECK_TIMEOUT_MS } from '@shared/watch-updates.ts';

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

/** The URL as shown to the user: no query (it holds the token) and no credentials. */
export function displayURL(url: string): string {
	const parsed = new URL(url);
	parsed.search = '';
	parsed.username = '';
	parsed.password = '';
	return parsed.toString();
}

/** Limits of the requests that have one of their own. The others may take as long as the work they start. */
const DEFAULT_TIMEOUTS_MS: ReadonlyMap<string, number> = new Map([['system.updateCheck', CHECK_TIMEOUT_MS]]);

export class APIClient {
	private readonly url: string;
	private readonly envToken = process.env['LISH_TOKEN'];
	private ws: WebSocket | null = null;
	private pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void }>();
	private eventHandlers = new Map<string, ((data: any) => void)[]>();

	constructor(url: string) {
		try {
			this.url = withToken(url, this.envToken);
		} catch (error) {
			throw new Error('Invalid --url: ' + redactTokens(String(error instanceof Error ? error.message : error), url, this.envToken));
		}
	}

	async connect(): Promise<void> {
		return new Promise((resolve, reject) => {
			try {
				this.ws = new WebSocket(this.url);
			} catch {
				// Runtime constructor errors may quote arbitrary URL encodings and credentials.
				reject(new Error('WebSocket connection could not be created'));
				return;
			}

			this.ws.onopen = () => resolve();
			this.ws.onerror = err => reject(this.error(`WebSocket error: ${err}`));

			this.ws.onmessage = event => {
				const msg = JSON.parse(event.data as string);

				if (msg.id !== undefined) {
					// Response to a request
					const pending = this.pending.get(msg.id);
					if (pending) {
						this.pending.delete(msg.id);
						if (msg.error) pending.reject(Object.assign(this.error(String(msg.error)), { code: msg.error, detail: msg.errorDetail }));
						else pending.resolve(msg.result);
					}
				} else if (msg.event) {
					// Event notification
					const handlers = this.eventHandlers.get(msg.event) || [];
					handlers.forEach(h => h(msg.data));
				}
			};

			this.ws.onclose = () => {
				// Reject all pending requests
				for (const [, pending] of this.pending) pending.reject(new Error('Connection closed'));
				this.pending.clear();
			};
		});
	}

	private error(message: string): Error {
		return new Error(redactTokens(message, this.url, this.envToken));
	}

	async call<T = any>(method: string, params?: Record<string, any>, timeoutMs: number | undefined = DEFAULT_TIMEOUTS_MS.get(method)): Promise<T> {
		if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('Not connected');
		const id = crypto.randomUUID();
		const request: Request = { id, method, params };
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await new Promise<T>((resolve, reject) => {
				this.pending.set(id, { resolve, reject });
				if (timeoutMs && timeoutMs > 0) timer = setTimeout(() => reject(new CodedError(ErrorCodes.REQUEST_TIMEOUT)), timeoutMs);
				this.ws!.send(JSON.stringify(request));
			});
		} finally {
			if (timer) clearTimeout(timer);
			this.pending.delete(id);
		}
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

	close(): void {
		if (this.ws) {
			this.ws.close();
			this.ws = null;
		}
	}
}
