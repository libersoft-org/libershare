import type { Readable, Writable } from 'node:stream';
import { ErrorCodes } from '@shared';
import { IPC_KIND, IPC_VERSION, IPC_MAX_PAYLOAD_SIZE, IPC_FRAGMENT_SIZE, encodeIpcFrame, IpcFrameDecoder, type IpcFrame, type IpcKind } from '@shared/ipc-frame.ts';
import type { APIClient } from './client.ts';

const MAX_SESSIONS = 16;
const MAX_QUEUED_FRAMES = 512;
const MAX_QUEUED_BYTES = 2 * (IPC_MAX_PAYLOAD_SIZE + 9);
const MAX_PENDING_REQUESTS = 128;
const MAX_HOST_REQUESTS = 4;
// One player reads one range at a time; the rest is room for a second player and reads being cancelled.
const MAX_MEDIA_READS = 8;

interface Session extends APIClient {
	id: number;
	active: boolean;
	pending: number;
}

interface Callbacks {
	open(client: APIClient): void;
	close(client: APIClient): void;
	message(client: APIClient, message: string | Buffer): Promise<void>;
	disconnect(failed: boolean): void;
	/** Bytes of a media session for the player inside the desktop app. */
	mediaRead(sessionID: string, offset: number, length: number, signal: AbortSignal): Promise<Uint8Array>;
}

/** RPC over the parent's private pipes. Session IDs must increase within one child process. */
/** A host request refused before it reached the app: the app never started it. */
function unsent(message: string): Error {
	return Object.assign(new Error(message), { mayHaveRun: false });
}

export class StdioTransport {
	private readonly decoder = new IpcFrameDecoder();
	private readonly sessions = new Map<number, Session>();
	/** Frames to write; `offset` is how much of the payload is out, `owner` the window session a close removes it with. */
	private readonly queue: Array<{ kind: IpcKind; session: number; owner: number; payload: Uint8Array; offset: number }> = [];
	private queuedBytes = 0;
	private writing = false;
	private ended = false;
	private inputEnded = false;
	private draining = false;
	private disconnected = false;
	private failed = false;
	private readySent = false;
	private lastSession = 0;
	private lastHostRequest = 0;
	private readonly hostCalls = new Map<number, { resolve: (reply: string) => void; reject: (error: Error) => void }>();
	private readonly mediaReads = new Map<number, AbortController>();
	private readonly idleWaiters = new Set<() => void>();
	private readonly callbacks: Callbacks;
	private readonly input: Readable;
	private readonly output: Writable;

	constructor(callbacks: Callbacks, input: Readable = process.stdin, output: Writable = process.stdout) {
		this.callbacks = callbacks;
		this.input = input;
		this.output = output;
	}

	start(): void {
		this.input.on('data', this.onData);
		this.input.once('end', this.onEnd);
		this.input.on('error', this.onError);
		this.output.on('error', this.onError);
	}

	ready(): void {
		if (this.ended || this.inputEnded || this.readySent) return;
		this.readySent = true;
		this.enqueue(IPC_KIND.Ready, 0, new Uint8Array([IPC_VERSION]));
	}

	/**
	 * Ask the desktop app for work only its own process may do. The reply settles the promise
	 * whenever the app finishes, so a caller that stops waiting still learns when it ended.
	 */
	hostCall(request: string): Promise<string> {
		if (this.ended || this.inputEnded || !this.readySent) return Promise.reject(unsent('The desktop app is not connected'));
		if (this.hostCalls.size >= MAX_HOST_REQUESTS) return Promise.reject(unsent('Too many desktop app requests'));
		const id = (this.lastHostRequest = (this.lastHostRequest % 0xffffffff) + 1);
		return new Promise((resolve, reject) => {
			this.hostCalls.set(id, { resolve, reject });
			if (!this.enqueue(IPC_KIND.HostRequest, id, Buffer.from(request))) {
				this.hostCalls.delete(id);
				reject(unsent('The desktop app request could not be queued'));
			}
		});
	}

	private readonly onData = (chunk: Buffer): void => {
		if (this.ended || this.inputEnded) return;
		try {
			for (const frame of this.decoder.push(chunk)) this.receive(frame);
		} catch {
			console.error('[IPC] Invalid frame; closing transport');
			this.finish(true);
		}
	};

	private readonly onEnd = (): void => {
		try {
			this.decoder.finish();
			this.beginShutdown();
			this.notifyDisconnect(false);
		} catch {
			console.error('[IPC] Truncated frame at EOF');
			this.finish(true);
		}
	};

	private readonly onError = (): void => {
		console.error('[IPC] Pipe failed');
		this.finish(true);
	};

	private receive(frame: IpcFrame): void {
		if (this.ended || this.inputEnded) return;
		if (!this.readySent || frame.session === 0) throw new Error('Invalid session');
		if (frame.kind === IPC_KIND.HostReply) {
			const call = this.hostCalls.get(frame.session);
			if (!call) throw new Error('Unknown host reply');
			this.hostCalls.delete(frame.session);
			call.resolve(new TextDecoder('utf-8', { fatal: true }).decode(frame.payload));
			return;
		}
		if (frame.kind === IPC_KIND.MediaRead) {
			this.mediaRead(frame);
			return;
		}
		if (frame.kind === IPC_KIND.MediaCancel) {
			if (frame.payload.length) throw new Error('Invalid media cancel');
			// A cancel that lost the race with the answer finds nothing to stop.
			this.mediaReads.get(frame.session)?.abort();
			return;
		}
		if (frame.kind === IPC_KIND.Open) {
			if (frame.payload.length || frame.session <= this.lastSession || this.sessions.size >= MAX_SESSIONS) throw new Error('Invalid open');
			this.lastSession = frame.session;
			const client: Session = {
				id: frame.session,
				active: true,
				pending: 0,
				data: { subscribedEvents: new Set(), isLocalClient: true },
				send: message => {
					if (!client.active || this.ended) return false;
					const bytes = Buffer.from(message);
					if (bytes.length > IPC_MAX_PAYLOAD_SIZE || !this.enqueue(IPC_KIND.Text, client.id, bytes)) {
						if (this.draining) this.finish(true);
						else this.closeSession(client);
						return false;
					}
					return true;
				},
				close: () => this.closeSession(client),
			};
			this.sessions.set(client.id, client);
			this.callbacks.open(client);
			if (client.active && !this.enqueue(IPC_KIND.Opened, client.id)) this.finish(true);
			return;
		}
		if (frame.kind !== IPC_KIND.Close && frame.kind !== IPC_KIND.Text && frame.kind !== IPC_KIND.Binary) throw new Error('Invalid direction');
		if (frame.kind === IPC_KIND.Close && frame.payload.length) throw new Error('Invalid close');
		const client = this.sessions.get(frame.session);
		// A late frame from a retired window cannot reach the replacement session.
		if (!client) {
			if (frame.session <= this.lastSession) return;
			throw new Error('Unknown session');
		}
		if (frame.kind === IPC_KIND.Close) {
			this.closeSession(client);
			return;
		}
		if (client.pending >= MAX_PENDING_REQUESTS) {
			this.closeSession(client);
			return;
		}
		client.pending++;
		const message = frame.kind === IPC_KIND.Text ? new TextDecoder('utf-8', { fatal: true }).decode(frame.payload) : Buffer.from(frame.payload);
		void this.callbacks
			.message(client, message)
			.catch(() => {
				console.error('[IPC] Request failed');
				this.closeSession(client);
			})
			.finally(() => client.pending--);
	}

	/**
	 * One read of the app's player. It is always answered, with bytes or with an error code, so the
	 * player thread that waits for it is never left waiting for nothing.
	 */
	private mediaRead(frame: IpcFrame): void {
		const id = frame.session;
		const request: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame.payload));
		const { sessionID, offset, length } = (request ?? {}) as { sessionID?: unknown; offset?: unknown; length?: unknown };
		if (typeof sessionID !== 'string' || typeof offset !== 'number' || typeof length !== 'number' || this.mediaReads.has(id)) throw new Error('Invalid media read');
		const reply = (failed: boolean, body: Uint8Array): void => {
			const payload = new Uint8Array(1 + body.length);
			payload[0] = failed ? 1 : 0;
			payload.set(body, 1);
			if (!this.enqueue(IPC_KIND.MediaData, id, payload) && !this.ended) this.finish(true);
		};
		if (this.mediaReads.size >= MAX_MEDIA_READS) {
			reply(true, Buffer.from('IPC_BACKPRESSURE'));
			return;
		}
		const abort = new AbortController();
		this.mediaReads.set(id, abort);
		void this.callbacks
			.mediaRead(sessionID, offset, length, abort.signal)
			.then(
				data => reply(false, data),
				error => reply(true, Buffer.from(String((error as { code?: unknown } | null)?.code ?? ErrorCodes.INTERNAL_ERROR)))
			)
			.finally(() => this.mediaReads.delete(id));
	}

	private closeSession(client: Session, notify = true): void {
		if (!client.active) return;
		client.active = false;
		this.sessions.delete(client.id);
		for (let index = this.queue.length - 1; index >= 0; index--) {
			const frame = this.queue[index]!;
			// A frame partly written is finished: the app would otherwise keep its first pieces for good.
			if (frame.owner !== client.id || frame.offset > 0) continue;
			this.queuedBytes -= 9 + frame.payload.length;
			this.queue.splice(index, 1);
		}
		this.callbacks.close(client);
		if (notify && !this.ended && !this.enqueue(IPC_KIND.Close, client.id)) this.finish(true);
	}

	private enqueue(kind: IpcKind, session: number, payload: Uint8Array = new Uint8Array(0)): boolean {
		const size = 9 + payload.length;
		if (this.ended || this.queue.length >= MAX_QUEUED_FRAMES || this.queuedBytes + size > MAX_QUEUED_BYTES) return false;
		// Request and read ids share the field with window sessions but belong to none: closing a
		// window that happens to carry the same number must not take their frames out of the queue.
		this.queue.push({ kind, session, owner: kind === IPC_KIND.HostRequest || kind === IPC_KIND.MediaData ? 0 : session, payload, offset: 0 });
		this.queuedBytes += size;
		this.pump();
		return true;
	}

	/** Writes one piece: of the oldest answer to the player if one waits, of the oldest frame otherwise. */
	private pump(): void {
		if (this.writing || this.ended) return;
		// A long frame for a window goes out in pieces, and what the player reads goes between them, not behind it.
		const index = Math.max(
			0,
			this.queue.findIndex(frame => frame.kind === IPC_KIND.MediaData)
		);
		const next = this.queue[index];
		if (!next) {
			for (const resolve of this.idleWaiters) resolve();
			this.idleWaiters.clear();
			return;
		}
		let last = true;
		const written = (): void => {
			if (last) this.queuedBytes = Math.max(0, this.queuedBytes - 9 - next.payload.length);
			this.writing = false;
		};
		this.writing = true;
		try {
			const piece = encodeIpcFrame(next.kind, next.session, next.payload, next.offset);
			next.offset += IPC_FRAGMENT_SIZE;
			last = next.offset >= next.payload.length;
			if (last) this.queue.splice(index, 1);
			this.output.write(piece, error => {
				written();
				if (error) this.finish(true);
				else this.pump();
			});
		} catch {
			written();
			this.finish(true);
		}
	}

	private stopInput(): void {
		this.inputEnded = true;
		// No reply can arrive any more; a caller must not wait for one.
		for (const call of this.hostCalls.values()) call.reject(new Error('The desktop app disconnected'));
		this.hostCalls.clear();
		// Nobody is left to read the bytes; the waits end and free their place in the downloader.
		for (const read of this.mediaReads.values()) read.abort();
		this.input.off('data', this.onData);
		this.input.off('end', this.onEnd);
		this.input.pause();
	}

	/** The API owns the drain; accepted requests keep their session and upload ownership. */
	beginShutdown(): void {
		this.draining = true;
		this.stopInput();
	}

	private notifyDisconnect(failed: boolean): void {
		if (this.failed || (this.disconnected && !failed)) return;
		this.disconnected = true;
		this.failed ||= failed;
		this.callbacks.disconnect(failed);
	}

	private finish(failed: boolean): void {
		if (this.ended) {
			this.notifyDisconnect(failed);
			return;
		}
		this.ended = true;
		this.stopInput();
		if (!this.draining) for (const client of this.sessions.values()) this.closeSession(client, false);
		this.queue.length = 0;
		this.queuedBytes = 0;
		for (const resolve of this.idleWaiters) resolve();
		this.idleWaiters.clear();
		this.notifyDisconnect(failed);
	}

	async stop(): Promise<void> {
		this.beginShutdown();
		// The API has drained accepted handlers; deliver their queued replies before Close.
		if (!this.ended && (this.writing || this.queue.length)) await new Promise<void>(resolve => this.idleWaiters.add(resolve));
		for (const client of this.sessions.values()) this.closeSession(client);
		if (!this.ended && (this.writing || this.queue.length)) await new Promise<void>(resolve => this.idleWaiters.add(resolve));
		this.ended = true;
		this.input.off('data', this.onData);
		this.input.off('end', this.onEnd);
		this.input.off('error', this.onError);
		this.input.pause();
	}
}
