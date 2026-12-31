import { ErrorCodes } from '@shared';
import { mkdir } from 'fs/promises';

export interface RecoveryState {
	downloadWasEnabled: boolean;
	uploadWasEnabled: boolean;
	errorCode: string;
	retryCount: number;
	nextRetryDelay: number;
	timer: ReturnType<typeof setTimeout> | null;
	scheduledAt: number;
}

interface RecoveryLISHRef {
	directory?: string;
	/** Some data are already in the directory. An empty one in its place would have them all downloaded again. */
	hasData?: boolean;
	/** How many chunks are still to be downloaded. */
	missing?: number;
	id: string;
}

interface RecoveryDeps {
	/**
	 * Re-enable what was on before the error. `isCurrentAttempt` turns false as soon as the user
	 * or a reset supersedes this attempt; the callback must check it right before each side
	 * effect, since the attempt spends most of its time awaiting.
	 */
	attemptRecover: (lishID: string, downloadWasEnabled: boolean, uploadWasEnabled: boolean, isCurrentAttempt: () => boolean) => Promise<boolean | 'deferred'>;
	broadcast: (event: string, data: any) => void;
	getLISH: (lishID: string) => RecoveryLISHRef | null;
	/** Fails while the directory, or with `downloadID` a file or folder of that download in it, cannot be opened. */
	checkAccess: (path: string, downloadID?: string) => Promise<void>;
	/** Whether the download waits for the user: the verification of its data failed or was stopped. */
	isDownloadHeld?: (lishID: string) => boolean;
}

/** Only these error codes trigger auto-recovery (IO-related, may self-resolve). */
const RECOVERABLE_CODES = new Set([ErrorCodes.IO_NOT_FOUND, ErrorCodes.DISK_FULL, ErrorCodes.DIRECTORY_ACCESS_DENIED]);

const FAST_DELAY = 7_000; // IO_NOT_FOUND: 7 seconds (base)
const SLOW_DELAY = 60_000; // Other errors: 60 seconds (base)
const MAX_DELAY = 300_000; // Cap: 5 minutes
const MAX_RECOVERY_ATTEMPTS = 5;
/** An error this soon after a recovery can be the one before it: a failed write is retried for five minutes until it is told. */
const SAME_ERROR = 3_600_000;

function getDelay(errorCode: string, retryCount: number): number {
	const base = errorCode === ErrorCodes.IO_NOT_FOUND ? FAST_DELAY : SLOW_DELAY;
	return Math.min(base * Math.pow(2, retryCount), MAX_DELAY);
}

export class ErrorRecovery {
	private readonly entries = new Map<string, RecoveryState>();
	private readonly cumulativeRetries = new Map<string, number>(); // persists across stop/restart cycles
	/** Downloads started again after an error: when, and how many chunks they missed then. */
	private readonly restarted = new Map<string, { at: number; missing: number }>();
	private readonly lishGenerations = new Map<string, number>();
	private generation = 0;
	private paused = false;
	private readonly inFlightAttempts = new Set<Promise<void>>();
	private readonly deps: RecoveryDeps;

	constructor(deps: RecoveryDeps) {
		this.deps = deps;
	}

	/** Returns true if this error code is recoverable. */
	static isRecoverable(errorCode: string): boolean {
		return RECOVERABLE_CODES.has(errorCode as any);
	}

	start(lishID: string, errorCode: string, prev: { downloadEnabled: boolean; uploadEnabled: boolean }): void {
		if (!RECOVERABLE_CODES.has(errorCode as any)) return;
		const pending = this.entries.get(lishID);
		if (prev.downloadEnabled && this.deps.isDownloadHeld?.(lishID)) {
			if (!prev.uploadEnabled && !pending) {
				this.deps.broadcast('transfer.recovery:exhausted', { lishID, errorCode, attempts: this.cumulativeRetries.get(lishID) ?? 0 });
				return;
			}
			prev = { ...prev, downloadEnabled: false };
		}
		// Independent failures share a retry without losing either direction's intent.
		if (pending) {
			pending.downloadWasEnabled ||= prev.downloadEnabled;
			pending.uploadWasEnabled ||= prev.uploadEnabled;
			// Whoever shows the errors took the direction that failed now for switched off, and its recovery for over.
			this.deps.broadcast('transfer.recovery:scheduled', { lishID, delayMs: Math.max(0, pending.nextRetryDelay - (Date.now() - pending.scheduledAt)), retryCount: pending.retryCount });
			return;
		}
		// An error soon after a recovery, with nothing downloaded since, is the same one again.
		const restarted = this.restarted.get(lishID);
		this.restarted.delete(lishID);
		if (restarted && (performance.now() - restarted.at > SAME_ERROR || this.missingChunks(lishID) < restarted.missing)) this.cumulativeRetries.delete(lishID);
		// Check cumulative retry limit (persists across stop/restart cycles)
		const cumulative = this.cumulativeRetries.get(lishID) ?? 0;
		if (cumulative >= MAX_RECOVERY_ATTEMPTS) {
			console.error(`[Recovery] ${lishID.slice(0, 8)}: cumulative retry limit (${MAX_RECOVERY_ATTEMPTS}) reached, not scheduling`);
			this.deps.broadcast('transfer.recovery:exhausted', { lishID, errorCode, attempts: cumulative });
			return;
		}
		const delay = getDelay(errorCode, cumulative);
		const entry: RecoveryState = {
			downloadWasEnabled: prev.downloadEnabled,
			uploadWasEnabled: prev.uploadEnabled,
			errorCode,
			retryCount: cumulative,
			nextRetryDelay: delay,
			timer: null,
			scheduledAt: Date.now(),
		};
		this.entries.set(lishID, entry);
		console.debug(`[Recovery] ${lishID.slice(0, 8)}: scheduling recovery for ${errorCode}, delay ${Math.round(delay / 1000)}s (attempt ${cumulative + 1}/${MAX_RECOVERY_ATTEMPTS})`);
		this.deps.broadcast('transfer.recovery:scheduled', { lishID, delayMs: delay, retryCount: cumulative });
		this.schedule(lishID, delay);
	}

	stop(lishID: string): void {
		this.lishGenerations.set(lishID, (this.lishGenerations.get(lishID) ?? 0) + 1);
		this.removeEntry(lishID);
	}

	/**
	 * Stop the recovery for something that may fail.
	 *
	 * @returns schedules it again, unless something else has stopped it since.
	 */
	suspend(lishID: string): () => void {
		const pending = this.entries.get(lishID);
		this.stop(lishID);
		const { generation } = this;
		const lishGeneration = this.lishGenerations.get(lishID)!;
		return () => {
			if (pending && this.isCurrent(lishID, generation, lishGeneration)) this.start(lishID, pending.errorCode, { downloadEnabled: pending.downloadWasEnabled, uploadEnabled: pending.uploadWasEnabled });
		};
	}

	/** Give all attempts anew to what the user starts, whether or not that start succeeds. */
	renewAttempts(lishID: string): void {
		this.cumulativeRetries.delete(lishID);
		const pending = this.entries.get(lishID);
		if (pending) pending.retryCount = 0;
	}

	/** Completing one direction must not discard the other direction's pending retry. */
	completeDirection(lishID: string, direction: 'download' | 'upload'): void {
		const pending = this.entries.get(lishID);
		if (!pending) return;
		if (direction === 'download') pending.downloadWasEnabled = false;
		else pending.uploadWasEnabled = false;
		if (!pending.downloadWasEnabled && !pending.uploadWasEnabled) {
			this.stop(lishID);
			this.cumulativeRetries.delete(lishID);
		}
	}

	/** Give up a download that waits for the user from now on. The sharing is still recovered. */
	giveUpDownload(lishID: string): void {
		const pending = this.entries.get(lishID);
		if (!pending?.downloadWasEnabled) return;
		this.completeDirection(lishID, 'download');
		if (!this.entries.has(lishID)) this.deps.broadcast('transfer.recovery:exhausted', { lishID, errorCode: pending.errorCode, attempts: pending.retryCount });
	}

	private removeEntry(lishID: string): void {
		const entry = this.entries.get(lishID);
		if (!entry) return;
		if (entry.timer) clearTimeout(entry.timer);
		this.entries.delete(lishID);
		console.debug(`[Recovery] ${lishID.slice(0, 8)}: recovery stopped`);
	}

	stopAll(): void {
		this.generation++;
		for (const [lishID] of this.entries) this.stop(lishID);
	}

	/** Cancel scheduled work and wait for attempts already past their timer callback. */
	async stopAllAndDrain(): Promise<void> {
		this.stopAll();
		while (this.inFlightAttempts.size > 0) await Promise.allSettled([...this.inFlightAttempts]);
	}

	/** Retain retry intent while network maintenance drains admitted attempts. */
	async pauseAllAndDrain(): Promise<void> {
		this.paused = true;
		for (const entry of this.entries.values()) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.timer = null;
		}
		while (this.inFlightAttempts.size > 0) await Promise.allSettled([...this.inFlightAttempts]);
	}

	/** Restart retained timers only after transfer admission opens again. */
	resumeAll(): void {
		if (!this.paused) return;
		this.paused = false;
		for (const [lishID, entry] of this.entries) this.schedule(lishID, Math.max(0, entry.nextRetryDelay - (Date.now() - entry.scheduledAt)));
	}

	private missingChunks(lishID: string): number {
		return this.deps.getLISH(lishID)?.missing ?? 0;
	}

	getState(lishID: string): RecoveryState | undefined {
		return this.entries.get(lishID);
	}

	private schedule(lishID: string, delay: number): void {
		const entry = this.entries.get(lishID);
		if (!entry) return;
		entry.scheduledAt = Date.now();
		entry.nextRetryDelay = delay;
		if (this.paused) return;
		const generation = this.generation;
		const lishGeneration = this.lishGenerations.get(lishID) ?? 0;
		entry.timer = setTimeout(() => this.launchAttempt(lishID, generation, lishGeneration), delay);
	}

	private launchAttempt(lishID: string, generation: number, lishGeneration: number): void {
		const attempt = this.attempt(lishID, generation, lishGeneration);
		this.inFlightAttempts.add(attempt);
		attempt.then(
			() => this.inFlightAttempts.delete(attempt),
			() => this.inFlightAttempts.delete(attempt)
		);
		void attempt.catch(error => console.error(`[Recovery] ${lishID.slice(0, 8)}: attempt failed`, error));
	}

	private isCurrent(lishID: string, generation: number, lishGeneration: number): boolean {
		return this.generation === generation && (this.lishGenerations.get(lishID) ?? 0) === lishGeneration;
	}

	private async attempt(lishID: string, generation: number, lishGeneration: number): Promise<void> {
		if (this.paused || !this.isCurrent(lishID, generation, lishGeneration)) return;
		const entry = this.entries.get(lishID);
		if (!entry) return;
		const retriesBeforeAttempt = entry.retryCount;
		entry.retryCount++;
		this.cumulativeRetries.set(lishID, entry.retryCount);
		entry.timer = null;

		const lish = this.deps.getLISH(lishID);
		if (!lish || !lish.directory) {
			console.debug(`[Recovery] ${lishID.slice(0, 8)}: LISH deleted or no directory, stopping recovery`);
			this.stop(lishID);
			return;
		}

		// For IO_NOT_FOUND: try to recreate directory before checking, unless data are to come back with it
		if (entry.errorCode === ErrorCodes.IO_NOT_FOUND && !lish.hasData) {
			try {
				await mkdir(lish.directory, { recursive: true });
			} catch {
				/* best effort */
			}
			if (!this.isCurrent(lishID, generation, lishGeneration)) return;
		}

		let accessFailed = false;
		try {
			await this.deps.checkAccess(lish.directory, entry.downloadWasEnabled ? lishID : undefined);
		} catch {
			accessFailed = true;
		}
		if (!this.isCurrent(lishID, generation, lishGeneration)) return;
		if (this.paused) {
			// Maintenance interrupted this attempt before it could restore any work.
			entry.retryCount = retriesBeforeAttempt;
			this.cumulativeRetries.set(lishID, retriesBeforeAttempt);
			return;
		}
		if (accessFailed && entry.retryCount >= MAX_RECOVERY_ATTEMPTS) {
			console.error(`[Recovery] ${lishID.slice(0, 8)}: still inaccessible after ${entry.retryCount} attempts for ${entry.errorCode}, giving up`);
			this.stop(lishID);
			this.deps.broadcast('transfer.recovery:exhausted', { lishID, errorCode: entry.errorCode, attempts: entry.retryCount });
			return;
		}
		if (accessFailed) {
			const nextDelay = getDelay(entry.errorCode, entry.retryCount);
			console.warn(`[Recovery] ${lishID.slice(0, 8)}: still inaccessible (attempt ${entry.retryCount}/${MAX_RECOVERY_ATTEMPTS}), retry in ${Math.round(nextDelay / 1000)}s`);
			this.deps.broadcast('transfer.recovery:scheduled', { lishID, delayMs: nextDelay, retryCount: entry.retryCount });
			this.schedule(lishID, nextDelay);
			return;
		}
		// Directory accessible — attempt re-enable
		console.debug(`[Recovery] ${lishID.slice(0, 8)}: directory accessible, attempting recovery (attempt ${entry.retryCount}/${MAX_RECOVERY_ATTEMPTS})`);
		this.deps.broadcast('transfer.recovery:attempting', { lishID, retryCount: entry.retryCount });

		// Save state before stopping (stop deletes the entry)
		const { downloadWasEnabled, uploadWasEnabled } = entry;
		// Stop recovery BEFORE calling enableDownload to prevent re-entrancy
		this.removeEntry(lishID);

		const success = await this.deps.attemptRecover(lishID, downloadWasEnabled, uploadWasEnabled, () => this.isCurrent(lishID, generation, lishGeneration));
		if (!this.isCurrent(lishID, generation, lishGeneration)) return;
		if (success === true) {
			// A download that started may still fail at once on what stopped it before.
			if (downloadWasEnabled) this.restarted.set(lishID, { at: performance.now(), missing: this.missingChunks(lishID) });
			else this.cumulativeRetries.delete(lishID);
			console.log(`[Recovery] ${lishID.slice(0, 8)}: recovered successfully`);
			this.deps.broadcast('transfer.recovery:recovered', { lishID });
		} else {
			// Verification is temporary contention, not another failed disk recovery.
			if (success === 'deferred') this.cumulativeRetries.set(lishID, Math.max(0, entry.retryCount - 1));
			this.start(lishID, entry.errorCode, { downloadEnabled: downloadWasEnabled, uploadEnabled: uploadWasEnabled });
		}
	}
}
