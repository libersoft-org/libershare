import { describe, expect, mock, spyOn, test } from 'bun:test';
import { get } from 'svelte/store';

type EventHandler = (data: any) => void;

const handlers = new Map<string, EventHandler>();
const subscribed = new Set<string>();
const detail = {
	id: 'download-bytes-test',
	name: 'download-bytes-test',
	created: '2026-01-01T00:00:00Z',
	directory: '/downloads/test',
	chunkSize: 16 * 1024 * 1024,
	checksumAlgo: 'sha256',
	totalSize: 48 * 1024 * 1024,
	totalChunks: 3,
	verifiedChunks: 2,
	totalUploadedBytes: 0,
	totalDownloadedBytes: 32 * 1024 * 1024,
	files: [
		{
			path: 'payload.bin',
			size: 48 * 1024 * 1024,
			totalChunks: 3,
			verifiedChunks: 2,
		},
	],
	directories: [],
};

// No chunk at all: one lists folders and is complete as it stands, the other lists nothing and waits for its manifest.
const foldersOnly = { ...detail, id: 'folders-only-test', totalSize: 0, totalChunks: 0, verifiedChunks: 0, files: [], directories: [{ path: 'Saves' }] };
const placeholder = { ...foldersOnly, id: 'placeholder-test', directories: [] };
const details = [detail, foldersOnly, placeholder];

const fakeApi = {
	lishs: {
		list: async () => ({ items: details.map(d => ({ id: d.id })), verifying: null, pendingVerification: [], moving: [], uploadEnabled: [], downloadEnabled: [detail.id], waitingForNetwork: [foldersOnly.id] }),
		get: async (id: string) => details.find(d => d.id === id) ?? null,
		delete: async () => true,
	},
	call: async () => [],
	on: (event: string, handler: EventHandler) => handlers.set(event, handler),
	subscribe: (event: string) => void subscribed.add(event),
};

mock.module('../../src/scripts/api.ts', () => ({ api: fakeApi }));

const { downloads, initDownloads, isStartable, resetMovedState } = await import('../../src/scripts/downloads.ts');
const { notifications } = await import('../../src/scripts/notifications.ts');

test('progress uses the backend cumulative byte count after a fresh database snapshot', async () => {
	await initDownloads();
	const progress = handlers.get('transfer.download:progress');
	expect(progress).toBeDefined();

	progress!({ lishID: detail.id, downloadedChunks: 0, totalChunks: 3, peers: 0, bytesPerSecond: 0, totalDownloadedBytes: 32 * 1024 * 1024 });
	progress!({ lishID: detail.id, downloadedChunks: 3, totalChunks: 3, peers: 0, bytesPerSecond: 0, totalDownloadedBytes: 48 * 1024 * 1024 });

	expect(get(downloads).find(download => download.id === detail.id)?.totalDownloadedBytes).toBe(48 * 1024 * 1024);

	const complete = handlers.get('transfer.download:complete');
	expect(complete).toBeDefined();
	complete!({ lishID: detail.id, downloadDir: detail.directory, totalDownloadedBytes: 64 * 1024 * 1024 });
	expect(get(downloads).find(download => download.id === detail.id)?.totalDownloadedBytes).toBe(64 * 1024 * 1024);
});

test('a LISH that lists only folders shows as complete, a placeholder without a manifest does not', async () => {
	await initDownloads();
	const progressOf = (id: string): number | undefined => get(downloads).find(download => download.id === id)?.progress;
	expect(progressOf(foldersOnly.id)).toBe(100);
	expect(progressOf(placeholder.id)).toBe(0);

	// A progress event without chunks, as the backend sends while it creates the folders, keeps it there.
	handlers.get('transfer.download:progress')!({ lishID: foldersOnly.id, downloadedChunks: 0, totalChunks: 0, peers: 0, bytesPerSecond: 0, totalDownloadedBytes: 0 });
	expect(progressOf(foldersOnly.id)).toBe(100);
});

for (const stopped of [true, false])
	test(`a verification that ${stopped ? 'was stopped is not' : 'came to its end is'} said to have succeeded`, async () => {
		await initDownloads();
		notifications.set([]);
		handlers.get('lishs:verify')!({ lishID: detail.id, filePath: '', verifiedChunks: 0, queued: true });
		handlers.get('lishs:verify')!({ lishID: detail.id, filePath: '', verifiedChunks: 0, done: true, ...(stopped ? { stopped } : {}) });
		expect(get(notifications).map(({ type }) => type)).toEqual(stopped ? [] : ['success']);
	});

for (const [error, on] of [
	['LISH_VERIFY_STOPPED', true],
	['LISH_VERIFY_FAILED', true],
	['DISK_FULL', false],
] as const) {
	test(`a download that is on is shown ${on ? 'on' : 'off'} after ${error}`, async () => {
		await initDownloads();
		const item = () => get(downloads).find(download => download.id === detail.id);
		expect(item()?.downloadEnabled).toBe(true);
		handlers.get('transfer.download:error')!({ lishID: detail.id, error });
		expect(item()).toMatchObject({ status: 'error', errorCode: error, downloadEnabled: on });
	});
}

for (const [error, taken] of [
	['LISH_VERIFY_STOPPED', true],
	['LISH_VERIFY_FAILED', true],
	['DISK_FULL', false],
] as const) {
	test(`a paused download is ${taken ? 'started' : 'left out'} by a request to start all after ${error}`, async () => {
		await initDownloads();
		const item = () => get(downloads).find(download => download.id === detail.id)!;
		expect(isStartable(item())).toBe(true);
		handlers.get('transfer.download:error')!({ lishID: detail.id, error });
		handlers.get('transfer.download:disabled')!({ lishID: detail.id });
		expect(item()).toMatchObject({ status: 'error', downloadEnabled: false });
		expect(isStartable(item())).toBe(taken);
		handlers.get('lishs:verify')!({ lishID: detail.id, filePath: '', verifiedChunks: 0, queued: true });
		expect(isStartable(item())).toBe(false);
	});
}

for (const [error, stays] of [
	['LISH_VERIFY_STOPPED', true],
	['LISH_VERIFY_FAILED', true],
	['IO_NOT_FOUND', false],
] as const) {
	test(`${error} ${stays ? 'stays' : 'is gone'} when only sharing is turned on`, async () => {
		await initDownloads();
		const item = () => get(downloads).find(download => download.id === detail.id);
		handlers.get('transfer.download:error')!({ lishID: detail.id, error, errorDetail: 'a.bin' });
		handlers.get('transfer.upload:enabled')!({ lishID: detail.id });
		expect(item()).toMatchObject({ uploadEnabled: true, status: stays ? 'error' : 'idling', errorCode: stays ? error : undefined, errorMessage: stays ? 'a.bin' : undefined });
	});
}

test('an error of sharing is told once a later check came to its end', async () => {
	await initDownloads();
	const item = () => get(downloads).find(download => download.id === detail.id);
	handlers.get('transfer.download:error')!({ lishID: detail.id, error: 'LISH_VERIFY_STOPPED' });
	handlers.get('lishs:verify')!({ lishID: detail.id, filePath: '', verifiedChunks: 0, queued: true });
	handlers.get('transfer.download:enabled')!({ lishID: detail.id });
	handlers.get('transfer.upload:error')!({ lishID: detail.id, error: 'IO_NOT_FOUND' });
	expect(item()).toMatchObject({ status: 'error', errorCode: 'IO_NOT_FOUND', downloadEnabled: true });
});

test('a check that did not end is still told after an error of sharing and its recovery', async () => {
	await initDownloads();
	const item = () => get(downloads).find(download => download.id === detail.id);
	handlers.get('transfer.download:error')!({ lishID: detail.id, error: 'LISH_VERIFY_STOPPED' });
	handlers.get('transfer.upload:error')!({ lishID: detail.id, error: 'IO_NOT_FOUND' });
	expect(item()).toMatchObject({ status: 'error', errorCode: 'LISH_VERIFY_STOPPED', uploadEnabled: false });
	handlers.get('transfer.upload:enabled')!({ lishID: detail.id });
	expect(item()).toMatchObject({ status: 'error', errorCode: 'LISH_VERIFY_STOPPED', uploadEnabled: true });
});

describe('a move of the data', () => {
	const item = () => get(downloads).find(download => download.id === detail.id)!;
	const send = (event: string, data: object): void => handlers.get(event)!({ lishID: detail.id, ...data });
	const verify = (data: object): void => send('lishs:verify', { filePath: '', verifiedChunks: 0, ...data });

	for (const error of ['LISH_VERIFY_STOPPED', 'LISH_VERIFY_FAILED'])
		test(`leaves ${error} shown`, async () => {
			await initDownloads();
			send('transfer.download:error', { error, errorDetail: 'a.bin' });
			send('lishs:move:status', { moving: true });
			expect(item().status).toBe('moving');
			send('transfer.upload:error', { error: 'IO_NOT_FOUND' });
			send('lishs:move:status', { moving: false });
			expect(item()).toMatchObject({ status: 'error', errorCode: error, errorMessage: 'a.bin' });
		});

	test('does not bring back the error of a check that a later one settled', async () => {
		await initDownloads();
		send('transfer.download:error', { error: 'LISH_VERIFY_STOPPED' });
		verify({ started: true });
		verify({ done: true });
		await Bun.sleep(0);
		expect(item().status).toBe('idling');
		send('lishs:move:status', { moving: true });
		send('lishs:move:status', { moving: false });
		expect(item()).toMatchObject({ status: 'idling', errorCode: undefined, errorMessage: undefined });
	});

	test('during which a check was asked for shows that check, and not how the last one ended', async () => {
		await initDownloads();
		send('transfer.download:error', { error: 'LISH_VERIFY_FAILED' });
		send('lishs:move:status', { moving: true });
		verify({ queued: true });
		send('lishs:move:status', { moving: false });
		expect(item()).toMatchObject({ status: 'idling', errorCode: undefined });
		verify({ started: true });
		expect(item().status).toBe('verifying');
	});

	test('during which a check was stopped tells it', async () => {
		await initDownloads();
		send('lishs:move:status', { moving: true });
		verify({ started: true });
		send('transfer.download:error', { error: 'LISH_VERIFY_STOPPED' });
		verify({ done: true, stopped: true });
		send('lishs:move:status', { moving: false });
		expect(item()).toMatchObject({ status: 'error', errorCode: 'LISH_VERIFY_STOPPED' });
	});

	for (const [then, after, status] of [
		['is verified', [{ started: true }, { queued: true }, { started: true }], 'verifying'],
		['waits for its verification', [{ started: true }, { queued: true }], 'pending-verification'],
	] as const)
		test(`that ${then} counts its data from the start`, async () => {
			await initDownloads();
			send('lishs:verify', { filePath: 'payload.bin', verifiedChunks: 1 });
			send('lishs:move:status', { moving: true });
			send('lishs:move:status', { moving: false });
			for (const told of after) verify(told);
			resetMovedState(detail.id);
			expect(item()).toMatchObject({ status, verifiedChunks: 0, progress: 0, errorCode: undefined });
		});

	for (const error of ['LISH_VERIFY_STOPPED', undefined])
		test(`that is not verified ${error ? 'after a check the user stopped' : 'any more'} changes nothing shown`, async () => {
			await initDownloads();
			if (error) send('transfer.download:error', { error });
			send('lishs:move:status', { moving: true });
			send('lishs:move:status', { moving: false });
			const before = item();
			resetMovedState(detail.id);
			expect(item()).toEqual(before);
			expect([before.status, before.errorCode]).toEqual([error ? 'error' : 'idling', error]);
		});

	for (const error of ['LISH_VERIFY_STOPPED', undefined])
		test(`that is over shows again how much is downloaded${error ? ', after a check the user stopped too' : ''}`, async () => {
			await initDownloads();
			if (error) send('transfer.download:error', { error });
			const { progress, files } = item();
			expect([progress, files[0]?.progress]).toEqual([66.67, 66.67]);
			send('lishs:move:status', { moving: true });
			send('lishs:move:progress', { type: 'chunk', path: 'payload.bin', fileBytes: detail.totalSize, fileSize: detail.totalSize, completedBytes: detail.totalSize, totalBytes: detail.totalSize });
			expect(item().progress).toBe(100);
			send('lishs:move:status', { moving: false });
			expect(item()).toMatchObject({ progress, files });
		});
});

describe('the countdown to a recovery', () => {
	const item = () => get(downloads).find(download => download.id === detail.id)!;
	const send = (event: string, data: object): void => handlers.get(event)!({ lishID: detail.id, ...data });

	for (const [ends, event, data] of [
		['once the attempts are used up', 'transfer.recovery:exhausted', { errorCode: 'IO_NOT_FOUND', attempts: 5 }],
		['with a pause of the download', 'transfer.download:disabled', {}],
		['with a pause of sharing', 'transfer.upload:disabled', {}],
	] as const)
		test(`ends ${ends}, and the error stays`, async () => {
			await initDownloads();
			send('transfer.download:error', { error: 'IO_NOT_FOUND', errorDetail: '/gone' });
			send('transfer.recovery:scheduled', { delayMs: 60_000, retryCount: 4 });
			expect(item().recoveryNextAt).toBeGreaterThan(Date.now());
			expect(subscribed).toContain(event);
			send(event, data);
			expect(item()).toMatchObject({ status: 'error', errorCode: 'IO_NOT_FOUND', recoveryNextAt: undefined, recoveryRetryCount: undefined });
		});
});

for (const [work, status] of [
	[{ verifying: detail.id }, 'verifying'],
	[{ pendingVerification: [detail.id] }, 'pending-verification'],
	[{ moving: [detail.id] }, 'moving'],
] as const)
	test(`a window opened while a LISH with an error is ${status} shows that, and how it goes on`, async () => {
		const listed = await fakeApi.lishs.list();
		const listing = spyOn(fakeApi.lishs, 'list').mockResolvedValueOnce({ ...listed, items: [{ id: detail.id, errorCode: 'IO_NOT_FOUND', errorDetail: '/gone' }], ...work } as never);
		await initDownloads();
		listing.mockRestore();
		const item = () => get(downloads).find(download => download.id === detail.id)!;
		expect(item()).toMatchObject({ status, errorCode: 'IO_NOT_FOUND', errorMessage: '/gone' });
		if (status === 'moving') return;
		notifications.set([]);
		handlers.get('lishs:verify')!({ lishID: detail.id, filePath: 'payload.bin', verifiedChunks: 1 });
		expect(item()).toMatchObject({ status: 'verifying', verifiedChunks: 1, progress: 33.33 });
		handlers.get('lishs:verify')!({ lishID: detail.id, filePath: '', verifiedChunks: 0, done: true });
		expect(get(notifications).map(({ type }) => type)).toEqual(['success']);
	});

test('a download that waits for a network is shown on, a paused one is not', async () => {
	await initDownloads();
	const isOn = (id: string): boolean | undefined => get(downloads).find(download => download.id === id)?.downloadEnabled;
	expect([detail, foldersOnly, placeholder].map(({ id }) => isOn(id))).toEqual([true, true, false]);
	handlers.get('transfer.download:disabled')!({ lishID: detail.id, waitsForNetwork: true });
	expect(isOn(detail.id)).toBe(true);
	handlers.get('transfer.download:disabled')!({ lishID: detail.id });
	expect(isOn(detail.id)).toBe(false);
});

test('a download that waits for a network is shown without its error only once the backend cleared it', async () => {
	await initDownloads();
	const row = () => get(downloads).find(download => download.id === detail.id)!;
	handlers.get('transfer.download:error')!({ lishID: detail.id, error: 'IO_NOT_FOUND', errorDetail: '/gone' });
	handlers.get('transfer.download:disabled')!({ lishID: detail.id });
	expect(row()).toMatchObject({ status: 'error', errorCode: 'IO_NOT_FOUND', downloadEnabled: false });
	handlers.get('transfer.download:disabled')!({ lishID: detail.id, waitsForNetwork: true });
	expect(row()).toMatchObject({ status: 'error', errorCode: 'IO_NOT_FOUND', downloadEnabled: true });
	handlers.get('transfer.download:disabled')!({ lishID: detail.id, waitsForNetwork: true, errorCleared: true });
	expect(row().status).not.toBe('error');
	expect(row().errorCode).toBeUndefined();
	expect(row().downloadEnabled).toBe(true);
});
