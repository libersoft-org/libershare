import { afterAll, afterEach, expect, it } from 'bun:test';
import { APIClient } from '../api-client';

/**
 * What the client does with messages a healthy backend never sends. None of them may throw out
 * of the socket callback — that ends the process — and none may leave a request waiting.
 */

interface TestRequest {
	id: string;
	method: string;
}
interface TestSocket {
	send(data: string | Uint8Array): unknown;
}

const MARKER = 'payload-marker';
let onRequest: (ws: TestSocket, request: TestRequest) => void = () => {};
let closed = 0;
const server = Bun.serve({
	port: 0,
	hostname: '127.0.0.1',
	fetch(req, s) {
		return s.upgrade(req, { data: {} }) ? undefined : new Response('expected websocket', { status: 400 });
	},
	websocket: {
		message(ws, frame) {
			onRequest(ws, JSON.parse(String(frame)) as TestRequest);
		},
		close() {
			closed++;
		},
	},
});
const clients: APIClient[] = [];
// Not awaited: after its sockets have closed, the promise from stop() may never settle.
afterAll(() => {
	void server.stop(true);
});
afterEach(() => {
	for (const client of clients.splice(0)) client.close();
	onRequest = () => {};
});

async function connected(): Promise<APIClient> {
	const client = new APIClient(`ws://127.0.0.1:${server.port}`, { requestTimeoutMs: 2_000 });
	clients.push(client);
	await client.connect();
	return client;
}

const UNREADABLE = 'PARSE_ERROR: the server sent a message this client cannot read';

const malformed: Array<[string, (request: TestRequest) => string | Uint8Array]> = [
	['truncated JSON', () => `{"id":"x","result":"${MARKER}"`],
	['text that is not JSON', () => MARKER],
	['an empty frame', () => ''],
	['null', () => 'null'],
	['an array', request => JSON.stringify([{ id: request.id, result: MARKER }])],
	['a number', () => '42'],
	['a string', () => JSON.stringify(MARKER)],
	['an object that is neither an answer nor an event', () => JSON.stringify({ note: MARKER })],
	['an answer with a numeric id', () => JSON.stringify({ id: 7, result: MARKER })],
	['an error that names no request', () => JSON.stringify({ id: null, error: 'PARSE_ERROR', errorDetail: MARKER })],
	['an error without an id', () => JSON.stringify({ error: 'METHOD_REQUIRED', errorDetail: MARKER })],
	['an answer whose error is not a code', request => JSON.stringify({ id: request.id, error: { code: MARKER } })],
	['an event whose name is not text', () => JSON.stringify({ event: 5, data: MARKER })],
	['an event without a name', () => JSON.stringify({ event: '', data: MARKER })],
	// Its bytes spell a well-formed answer: the protocol is text frames, whatever a binary one holds.
	['a binary frame', request => new TextEncoder().encode(JSON.stringify({ id: request.id, result: MARKER }))],
];

for (const [name, frame] of malformed) {
	it(`ends the waiting request and the connection on ${name}`, async () => {
		onRequest = (ws, request) => ws.send(frame(request));
		const client = await connected();
		const before = closed;
		const started = performance.now();
		const error = await client.call('lishs.list').catch(error => error);
		// Well before the request limit: the request was ended by the message, not by waiting it out.
		expect(performance.now() - started).toBeLessThan(1_000);
		expect(error.message).toBe(UNREADABLE);
		expect(error.code).toBe('PARSE_ERROR');
		expect(String(error.stack)).not.toContain(MARKER);
		// Whatever is asked next is told why the connection is gone, not sent into the void.
		await expect(client.call('lishs.list')).rejects.toThrow(UNREADABLE);
		for (let waited = 0; closed === before && waited < 100; waited++) await Bun.sleep(10);
		expect(closed).toBe(before + 1);
	}, 5_000);
}

it('keeps accepting every well-formed message until the first malformed one', async () => {
	const seen: unknown[] = [];
	onRequest = (ws, request) => {
		const answer = (fields: object): unknown => ws.send(JSON.stringify({ id: request.id, ...fields }));
		if (request.method === 'no-result') answer({});
		else if (request.method === 'zero') answer({ result: 0 });
		else if (request.method === 'null-result') answer({ result: null });
		else if (request.method === 'extra-field') answer({ result: 1, addedInALaterVersion: true });
		else if (request.method === 'null-error') answer({ error: null, result: 2 });
		else if (request.method === 'coded-error') answer({ error: 'LISH_NOT_FOUND', errorDetail: 'test-item' });
		else if (request.method === 'after-noise') {
			ws.send(JSON.stringify({ event: 'unknown:event', data: 1 }));
			ws.send(JSON.stringify({ id: 'no-such-request', result: 'for somebody else' }));
			ws.send(JSON.stringify({ event: 'known:event', data: { value: 3 } }));
			ws.send(JSON.stringify({ event: 'known:event' }));
			ws.send(JSON.stringify({ id: null, event: 'known:event', data: 'with an empty id' }));
			answer({ result: 4 });
		} else ws.send('{');
	};
	const client = await connected();
	client.on('known:event', data => seen.push(data));
	expect(await client.call('no-result')).toBeUndefined();
	expect(await client.call('zero')).toBe(0);
	expect(await client.call('null-result')).toBeNull();
	expect(await client.call('extra-field')).toBe(1);
	expect(await client.call('null-error')).toBe(2);
	expect(await client.call('coded-error').catch(error => error)).toMatchObject({ message: 'LISH_NOT_FOUND', code: 'LISH_NOT_FOUND', detail: 'test-item' });
	expect(await client.call('after-noise')).toBe(4);
	expect(seen).toEqual([{ value: 3 }, undefined, 'with an empty id']);
	await expect(client.call('malformed')).rejects.toThrow(UNREADABLE);
}, 5_000);

it('hides its token in the message and in the detail of an error', async () => {
	onRequest = (ws, request) => ws.send(JSON.stringify({ id: request.id, error: 'INTERNAL_ERROR', errorDetail: 'refused ws://127.0.0.1/?token=detail-secret' }));
	const client = new APIClient(`ws://127.0.0.1:${server.port}/?token=detail-secret`);
	await client.connect();
	try {
		const error = await client.call('anything').catch(reason => reason);
		expect(error.detail).toBe('refused ws://127.0.0.1/?token=***');
	} finally {
		client.close();
	}
}, 5_000);

it('ends every waiting request on a malformed message, not only the latest', async () => {
	let received = 0;
	onRequest = ws => {
		if (++received === 3) ws.send('{');
	};
	const client = await connected();
	const errors = await Promise.all(['first', 'second', 'third'].map(method => client.call(method).catch(error => error)));
	expect(errors.map(error => error.message)).toEqual([UNREADABLE, UNREADABLE, UNREADABLE]);
}, 5_000);

it('survives an event handler that throws, and still runs the handlers after it', async () => {
	const seen: unknown[] = [];
	onRequest = (ws, request) => {
		ws.send(JSON.stringify({ event: 'lishs.create:progress', data: null }));
		ws.send(JSON.stringify({ id: request.id, result: 'answer' }));
	};
	const client = await connected();
	// What a display handler does with a payload it was not written for.
	client.on('lishs.create:progress', (data: { type: string }) => seen.push(data.type));
	client.on('lishs.create:progress', data => seen.push(data));
	expect(await client.call('lishs.create')).toBe('answer');
	expect(seen).toEqual([null]);
}, 5_000);

it('says that it is not connected before connecting and after its own close()', async () => {
	const client = new APIClient(`ws://127.0.0.1:${server.port}`);
	await expect(client.call('lishs.list')).rejects.toThrow('Not connected');
	onRequest = ws => ws.send('{');
	const lost = await connected();
	await expect(lost.call('lishs.list')).rejects.toThrow(UNREADABLE);
	// Closing on purpose is not a failure to report again.
	lost.close();
	await expect(lost.call('lishs.list')).rejects.toThrow('Not connected');
}, 5_000);

it('tells a request made after the server closed the connection that it is closed', async () => {
	onRequest = ws => (ws as unknown as { close(): void }).close();
	const client = await connected();
	await expect(client.call('lishs.list')).rejects.toThrow('Connection closed');
	await expect(client.call('lishs.list')).rejects.toThrow('Connection closed');
}, 5_000);

it('tells whoever only listens that the connection is gone, with the reason', async () => {
	onRequest = ws => (ws as unknown as { close(): void }).close();
	const client = await connected();
	const lost = new Promise<Error>(resolve => client.onLost(resolve));
	client.call('lishs.list').catch(() => {});
	expect((await lost).message).toBe('Connection closed');
	// Asked after the loss, the answer is the same one.
	expect((await new Promise<Error>(resolve => client.onLost(resolve))).message).toBe('Connection closed');
}, 5_000);

it('does not call its own close() a loss', async () => {
	const client = await connected();
	let lost = 0;
	client.onLost(() => lost++);
	client.close();
	await Bun.sleep(50);
	expect(lost).toBe(0);
}, 5_000);
