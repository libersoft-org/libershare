import { afterAll, afterEach, expect, it } from 'bun:test';
import { APIClient } from '../api-client';

/**
 * The client against a stand-in server that answers only what a test tells it to. A request the
 * server ignores, and a connection that never opens, must both end in an error after their limit.
 */

interface TestRequest {
	id: string;
	method: string;
	params?: Record<string, unknown>;
}
interface TestSocket {
	send(data: string): unknown;
}

let onRequest: (ws: TestSocket, request: TestRequest) => void = () => {};
let upgrades = 0;
const server = Bun.serve({
	port: 0,
	hostname: '127.0.0.1',
	fetch(req, s) {
		upgrades++;
		return s.upgrade(req, { data: {} }) ? undefined : new Response('expected websocket', { status: 400 });
	},
	websocket: {
		message(ws, frame) {
			onRequest(ws, JSON.parse(String(frame)) as TestRequest);
		},
	},
});
const url = `ws://127.0.0.1:${server.port}`;
const clients: APIClient[] = [];
// Not awaited: after its sockets have closed, the promise from stop() may never settle.
afterAll(() => {
	void server.stop(true);
});
afterEach(() => {
	for (const client of clients.splice(0)) client.close();
	onRequest = () => {};
});

async function connected(options?: ConstructorParameters<typeof APIClient>[1]): Promise<APIClient> {
	const client = new APIClient(url, options);
	clients.push(client);
	await client.connect();
	return client;
}

/** Answer `echo` with its parameters and stay silent for every other method. */
function answerEcho(ws: TestSocket, request: TestRequest): void {
	if (request.method === 'echo') ws.send(JSON.stringify({ id: request.id, result: request.params }));
}

/** Record every timer armed through the global functions, and forget the ones cleared again. */
function watchTimers(): { armed: Map<unknown, number>; restore: () => void } {
	const realSet = globalThis.setTimeout;
	const realClear = globalThis.clearTimeout;
	const armed = new Map<unknown, number>();
	globalThis.setTimeout = ((handler: () => void, delay?: number) => {
		const timer = realSet(() => {
			armed.delete(timer);
			handler();
		}, delay);
		armed.set(timer, delay ?? 0);
		return timer;
	}) as unknown as typeof setTimeout;
	globalThis.clearTimeout = ((timer?: Parameters<typeof clearTimeout>[0]) => {
		armed.delete(timer);
		realClear(timer);
	}) as typeof clearTimeout;
	return {
		armed,
		restore: () => {
			globalThis.setTimeout = realSet;
			globalThis.clearTimeout = realClear;
		},
	};
}

it('ends a request the server never answers and keeps the connection for the next one', async () => {
	onRequest = answerEcho;
	const client = await connected({ requestTimeoutMs: 100 });
	const started = performance.now();
	const error = await client.call('silent', { secret: 'parameter-marker' }).catch(error => error);
	expect(performance.now() - started).toBeLessThan(2000);
	expect(error.code).toBe('REQUEST_TIMEOUT');
	expect(error.message).toContain('silent');
	expect(error.message).toContain('100 ms');
	// The server is not told to stop, so the message must not read as a cancellation.
	expect(error.message).toContain('may still');
	expect(error.message).not.toContain('parameter-marker');
	expect(await client.call('echo', { value: 1 }, 5_000)).toEqual({ value: 1 });
}, 5_000);

it('lets a limit given with the request win over the one of the client', async () => {
	const client = await connected({ requestTimeoutMs: 60_000 });
	const started = performance.now();
	await expect(client.call('silent', {}, 100)).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
	expect(performance.now() - started).toBeLessThan(2000);
}, 5_000);

it('ignores an answer that arrives after its request has timed out', async () => {
	onRequest = (ws, request) => {
		if (request.method === 'late') setTimeout(() => ws.send(JSON.stringify({ id: request.id, result: 'late answer' })), 250);
		else answerEcho(ws, request);
	};
	const client = await connected({ requestTimeoutMs: 100 });
	await expect(client.call('late')).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
	// Sent while the late answer is still on its way, and must not be mistaken for it.
	const next = client.call('silent', {}, 1_000).catch(error => error);
	await Bun.sleep(300);
	expect(await client.call('echo', { value: 2 }, 5_000)).toEqual({ value: 2 });
	expect((await next).code).toBe('REQUEST_TIMEOUT');
}, 5_000);

it('times out one request without ending the others', async () => {
	onRequest = (ws, request) => {
		if (request.method === 'slow') setTimeout(() => ws.send(JSON.stringify({ id: request.id, result: 'slow answer' })), 300);
	};
	const client = await connected({ requestTimeoutMs: 2_000 });
	const slow = client.call('slow');
	await expect(client.call('silent', {}, 100)).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
	expect(await slow).toBe('slow answer');
}, 5_000);

it('waits a minute for an ordinary request and an hour for a creation by default', async () => {
	const timers = watchTimers();
	try {
		const client = await connected();
		expect(timers.armed.size).toBe(0);
		// `toString` is on every object: a method with such a name is still an ordinary request.
		// The signed creation waits for the first one to end, so its limit is not armed yet.
		const waiting = [client.call('lishs.list'), client.call('toString'), client.call('lishs.create', { dataPath: 'demo' }), client.call('lishs.createSigned', { dataPath: 'demo' })].map(call => call.catch(error => error));
		expect([...timers.armed.values()]).toEqual([60_000, 60_000, 3_600_000]);
		client.close();
		// Nothing may keep the process alive, or fire into a closed client, after close().
		expect(timers.armed.size).toBe(0);
		for (const error of await Promise.all(waiting)) expect(error.message).toBe('Connection closed');
		const signing = await connected();
		const signed = signing.call('lishs.createSigned', { dataPath: 'demo' }).catch(error => error);
		expect([...timers.armed.values()]).toEqual([3_600_000]);
		signing.close();
		expect((await signed).message).toBe('Connection closed');
	} finally {
		timers.restore();
	}
}, 5_000);

it('counts the limit of a creation from its last progress message', async () => {
	onRequest = (ws, request) => {
		if (request.method !== 'lishs.create') return;
		let sent = 0;
		const timer = setInterval(() => {
			if (++sent < 30) return ws.send(JSON.stringify({ event: 'lishs.create:progress', data: { type: 'chunk' } }));
			clearInterval(timer);
			ws.send(JSON.stringify({ id: request.id, result: { lishID: 'test-item' } }));
		}, 50);
	};
	const client = await connected({ requestTimeoutMs: 1_000 });
	const started = performance.now();
	expect(await client.call('lishs.create', { dataPath: 'demo' })).toEqual({ lishID: 'test-item' });
	// Longer than the limit, so the request lived only because progress kept arriving.
	expect(performance.now() - started).toBeGreaterThan(1_200);
}, 5_000);

it('sends a creation made while another runs only when that one has ended, and counts its limit from then', async () => {
	const order: string[] = [];
	onRequest = (ws, request) => {
		if (request.method !== 'lishs.create') return;
		const name = String(request.params?.['name']);
		order.push(`start ${name}`);
		// The second creation is never answered: its own limit has to end it, whatever the first reports.
		if (name !== 'first') return;
		let sent = 0;
		const timer = setInterval(() => {
			if (++sent < 24) return ws.send(JSON.stringify({ event: 'lishs.create:progress', data: { type: 'chunk' } }));
			clearInterval(timer);
			order.push('end first');
			ws.send(JSON.stringify({ id: request.id, result: { lishID: 'first' } }));
		}, 50);
	};
	const client = await connected({ requestTimeoutMs: 600 });
	const first = client.call('lishs.create', { name: 'first' });
	const second = client.call('lishs.create', { name: 'second' }).catch(error => error);
	expect(await first).toEqual({ lishID: 'first' });
	const firstEnded = performance.now();
	expect((await second).code).toBe('REQUEST_TIMEOUT');
	expect(performance.now() - firstEnded).toBeLessThan(2_000);
	expect(order).toEqual(['start first', 'end first', 'start second']);
}, 5_000);

it('does not let progress of a creation, or any other event, extend another request', async () => {
	onRequest = (ws, request) => {
		const event = request.method === 'lishs.create' ? 'lishs:verify' : 'lishs.create:progress';
		let sent = 0;
		const timer = setInterval(() => {
			if (++sent >= 24) return clearInterval(timer);
			ws.send(JSON.stringify({ event, data: {} }));
		}, 50);
	};
	const client = await connected({ requestTimeoutMs: 150 });
	for (const method of ['lishs.create', 'lishs.list']) {
		const started = performance.now();
		await expect(client.call(method, { dataPath: 'demo' })).rejects.toMatchObject({ code: 'REQUEST_TIMEOUT' });
		expect(performance.now() - started).toBeLessThan(1_000);
	}
}, 5_000);

it('says of a silent creation that neither an answer nor progress came', async () => {
	const client = await connected({ requestTimeoutMs: 100 });
	const creation = await client.call('lishs.create', { dataPath: 'demo' }).catch(error => error);
	// Its limit counts from the last progress, so "no answer for 100 ms" would be wrong after an hour of work.
	expect(creation.message).toContain('lishs.create got neither an answer nor progress for 100 ms');
	const ordinary = await client.call('lishs.list').catch(error => error);
	expect(ordinary.message).toContain('lishs.list got no answer for 100 ms');
}, 5_000);

it('gives up on a server that accepts the connection and never finishes the handshake', async () => {
	const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {}, open() {}, close() {}, error() {} } });
	try {
		const client = new APIClient(`ws://127.0.0.1:${listener.port}/?token=handshake-marker`, { connectTimeoutMs: 150 });
		clients.push(client);
		const started = performance.now();
		const error = await client.connect().catch(error => error);
		expect(performance.now() - started).toBeLessThan(2000);
		expect(error.message).toBe('Connection timed out after 150 ms');
		await expect(client.call('echo')).rejects.toThrow('Not connected');
	} finally {
		listener.stop(true);
	}
}, 5_000);

it('allows ten seconds for connecting by default and disarms the limit once connected', async () => {
	const timers = watchTimers();
	try {
		const client = new APIClient(url);
		clients.push(client);
		const connecting = client.connect();
		expect([...timers.armed.values()]).toEqual([10_000]);
		await connecting;
		expect(timers.armed.size).toBe(0);
	} finally {
		timers.restore();
	}
}, 5_000);

it('fails to connect when the socket closes without opening or reporting an error', async () => {
	const original = globalThis.WebSocket;
	globalThis.WebSocket = class {
		static readonly OPEN = 1;
		readyState = 3;
		onopen: (() => void) | null = null;
		onerror: (() => void) | null = null;
		onmessage: (() => void) | null = null;
		onclose: (() => void) | null = null;
		constructor() {
			queueMicrotask(() => this.onclose?.());
		}
		close(): void {}
		send(): void {}
	} as unknown as typeof WebSocket;
	try {
		await expect(new APIClient(url).connect()).rejects.toThrow('Connection closed before it was established');
	} finally {
		globalThis.WebSocket = original;
	}
}, 5_000);

it('opens one socket when connect() is called again before or after it opened', async () => {
	upgrades = 0;
	const client = new APIClient(url);
	clients.push(client);
	await Promise.all([client.connect(), client.connect()]);
	await client.connect();
	expect(upgrades).toBe(1);
}, 5_000);

it('reports a refused handshake without quoting the address', async () => {
	const refusing = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('refused', { status: 401 }) });
	try {
		const client = new APIClient(`ws://user:password-marker@127.0.0.1:${refusing.port}/?token=handshake-marker`);
		const error = await client.connect().catch(error => error);
		expect(error.message).toBe('WebSocket connection failed');
	} finally {
		void refusing.stop(true);
	}
}, 5_000);
