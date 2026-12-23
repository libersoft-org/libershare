import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { productGithub, productVersion } from '@shared/product.ts';
import { isNewerVersion, isReleaseVersion, productRelease, type UpdateStatus } from '@shared/updates.ts';

const DAY_MS = 86_400_000;
const WAKE_MS = 60_000;
const MAX_BYTES = 256 * 1024;
const FEED = productGithub + '/releases/latest/download/latest.json';

type FetchMetadata = (url: string, init: RequestInit) => Promise<Response>;

/** Read the version of the newest release from its update manifest. */
export async function fetchVersion(signal: AbortSignal, request: FetchMetadata = fetch): Promise<string> {
	const response = await request(FEED, { signal, credentials: 'omit', headers: { Accept: 'application/json' } });
	const reader = response.body?.getReader();
	if (!reader) throw Error('Empty manifest');
	try {
		if (response.status !== 200 || (response.url && !response.url.startsWith('https://')) || Number(response.headers.get('content-length')) > MAX_BYTES) throw Error('Invalid response');
		const bytes = new Uint8Array(MAX_BYTES);
		let offset = 0;
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			if (value.length > bytes.length - offset) throw Error('Manifest too large');
			bytes.set(value, offset);
			offset += value.length;
		}
		const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset)));
		if (!isReleaseVersion(data?.version) || 'url' in data || 'signature' in data || !data.platforms || typeof data.platforms !== 'object' || Array.isArray(data.platforms) || !Object.keys(data.platforms).length) throw Error('Invalid manifest');
		return data.version;
	} finally {
		await reader.cancel().catch(() => {});
	}
}

/** What the checks take from outside, so that tests can replace it. */
export interface UpdateChecksDeps {
	readonly available?: boolean;
	readonly now?: () => number;
	/** Milliseconds from a clock that a time correction cannot move. */
	readonly elapsed?: () => number;
	readonly request?: FetchMetadata;
}

/** Checks once a day for a new release and tells connected clients. The last result survives a restart. */
export class UpdateChecks {
	private readonly file: string;
	private readonly now: () => number;
	private readonly elapsed: () => number;
	private readonly send: (status: UpdateStatus) => void;
	private readonly request: FetchMetadata | undefined;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private active: { controller: AbortController; result: Promise<UpdateStatus> } | null = null;
	// Both limits use the elapsed clock, so correcting the system time cannot extend them.
	private retryAt = 0;
	private manualAt = 0;
	private failures = 0;
	private notified: string | null = null;
	private stopped = false;
	private status: UpdateStatus;

	constructor(dataDir: string, ipc: boolean, send: (status: UpdateStatus) => void, deps: UpdateChecksDeps = {}) {
		this.file = join(dataDir, 'update-check.json');
		this.send = send;
		this.now = deps.now ?? Date.now;
		this.elapsed = deps.elapsed ?? (() => performance.now());
		this.request = deps.request;
		const available = !ipc && (deps.available ?? Boolean(productRelease));
		this.status = { serverVersion: productVersion, latestVersion: null, checkedAt: null, revision: 0, state: 'disabled', enabled: false, available };
		if (available) this.restore();
	}

	private restore(): void {
		try {
			const { latestVersion, checkedAt, notified } = JSON.parse(readFileSync(this.file, 'utf8'));
			if (!isReleaseVersion(latestVersion) || typeof checkedAt !== 'string' || !(Date.parse(checkedAt) <= this.now()) || new Date(checkedAt).toISOString() !== checkedAt) return;
			this.status = { ...this.status, latestVersion, checkedAt };
			if (isReleaseVersion(notified)) this.notified = notified;
		} catch {
			// A missing or unreadable cache does not affect startup.
		}
	}

	private persist(): void {
		const tmp = this.file + '.' + crypto.randomUUID();
		const { latestVersion, checkedAt } = this.status;
		try {
			writeFileSync(tmp, JSON.stringify({ latestVersion, checkedAt, notified: this.notified }), { flag: 'wx', mode: 0o600 });
			renameSync(tmp, this.file);
		} catch {
			try {
				unlinkSync(tmp);
			} catch {}
			console.warn('[Updates] Could not save the last check');
		}
	}

	/** A copy of the current status. */
	get(): UpdateStatus {
		return { ...this.status };
	}

	private publish(patch: Partial<UpdateStatus>): void {
		this.status = { ...this.status, ...patch, revision: this.status.revision + 1 };
		try {
			this.send(this.get());
		} catch {
			console.warn('[Updates] Could not deliver update status');
		}
	}

	/** Turn the daily check on or off. Turning it off also cancels a running check. */
	configure(enabled: boolean): void {
		if (this.stopped || enabled === this.status.enabled) return;
		if (!enabled) {
			this.cancel();
			// The last result is hidden now, so a manual check must be able to bring it back at once.
			this.manualAt = 0;
		}
		const state = !enabled || !this.status.available ? 'disabled' : this.active ? 'checking' : this.status.checkedAt ? 'ok' : 'unknown';
		this.publish({ enabled, state });
		this.schedule();
	}

	/** Milliseconds until the next automatic check. */
	private delay(): number {
		const age = this.status.checkedAt ? this.now() - Date.parse(this.status.checkedAt) : DAY_MS;
		// Only a successful check may wait a day. After a failed one, the growing retry limit decides. A check
		// from the future means that the clock was wrong then, so nobody knows how old it is.
		const due = this.failures || age < 0 ? 0 : DAY_MS - age;
		return Math.max(0, this.retryAt - this.elapsed(), due);
	}

	private schedule(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		if (this.stopped || this.active || !this.status.enabled || !this.status.available) return;
		// Timers stand still while the computer sleeps, so one long wait would take days on a laptop.
		this.timer = setTimeout(
			() => {
				if (this.delay() <= 0) void this.check();
				if (!this.active) this.schedule();
			},
			Math.min(WAKE_MS, this.delay())
		);
		this.timer.unref();
	}

	/** Check now, or return the last status when the previous check is less than a minute old. */
	check(): Promise<UpdateStatus> {
		if (this.active) return this.active.result;
		if (this.stopped || !this.status.available || this.elapsed() < this.manualAt) return Promise.resolve(this.get());
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		const controller = new AbortController();
		this.manualAt = this.elapsed() + 60_000;
		this.retryAt = this.manualAt;
		const result = Promise.resolve().then(() => this.run(controller));
		this.active = { controller, result };
		this.publish({ state: 'checking' });
		return result;
	}

	private async run(controller: AbortController): Promise<UpdateStatus> {
		const deadline = setTimeout(() => controller.abort(), 15_000);
		try {
			controller.signal.throwIfAborted();
			const version = await fetchVersion(controller.signal, this.request);
			controller.signal.throwIfAborted();
			if (isNewerVersion(version, productVersion) && version !== this.notified) {
				console.log(`[Updates] ${productVersion} → ${version} ${productGithub}/releases/tag/v${version}`);
				this.notified = version;
			}
			this.failures = 0;
			this.publish({ latestVersion: version, checkedAt: new Date(this.now()).toISOString(), state: 'ok' });
			this.persist();
		} catch {
			if (this.active?.controller === controller) {
				this.retryAt = this.elapsed() + Math.min(DAY_MS, 60_000 * 2 ** this.failures++);
				this.publish({ state: 'error' });
			}
		} finally {
			clearTimeout(deadline);
			if (this.active?.controller === controller) {
				this.active = null;
				this.schedule();
			}
		}
		return this.get();
	}

	private cancel(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		this.active?.controller.abort();
		this.active = null;
	}

	/** Cancel everything for good. */
	stop(): void {
		this.stopped = true;
		this.cancel();
	}
}
