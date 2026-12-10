import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import { getDebugSnapshot, recordDownloadBytes, recordUploadBytes, registerDownloadPeer, registerUploadPeer, unregisterAllPeersForLISH } from '../../../src/protocol/peer-tracker.ts';

/**
 * Speed samples are one object per chunk. Nothing here subscribes a client to the LISH, which
 * is how a headless seeder runs for its whole life.
 */
describe('peer speed samples with no client watching', () => {
	const LISH = 'tracker-samples-lish';
	const START = new Date('2026-01-01T00:00:00Z').getTime();

	afterEach(() => {
		unregisterAllPeersForLISH(LISH);
		setSystemTime();
	});

	for (const [direction, register, record] of [
		['upload', registerUploadPeer, recordUploadBytes],
		['download', registerDownloadPeer, recordDownloadBytes],
	] as const) {
		it(`keeps only the samples inside the speed window of a running ${direction}`, () => {
			setSystemTime(new Date(START));
			register(LISH, 'peer-a', 'DIRECT');
			// One chunk a second for ten minutes: the entry never goes idle, so it is never dropped.
			for (let second = 0; second < 600; second++) {
				setSystemTime(new Date(START + second * 1000));
				record(LISH, 'peer-a', 1024);
			}
			const entry = getDebugSnapshot(LISH).entries.find(e => e.direction === direction)!;
			expect(entry.totalBytes).toBe(600 * 1024);
			expect(entry.sampleCount).toBeLessThanOrEqual(30);
		});
	}
});
