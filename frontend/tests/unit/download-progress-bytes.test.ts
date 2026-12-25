import { expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

type EventHandler = (data: any) => void;

const handlers = new Map<string, EventHandler>();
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
		list: async () => ({ items: details.map(d => ({ id: d.id })), verifying: null, pendingVerification: [], moving: [], uploadEnabled: [], downloadEnabled: [detail.id] }),
		get: async (id: string) => details.find(d => d.id === id) ?? null,
		delete: async () => true,
	},
	call: async (_method: string, _params?: Record<string, any>, _timeoutMs?: number): Promise<any> => [],
	on: (event: string, handler: EventHandler) => handlers.set(event, handler),
};

mock.module('../../src/scripts/api.ts', () => ({ api: fakeApi }));

const { downloads, forgetTransfers, initDownloads, transfersLoaded, transferStats } = await import('../../src/scripts/downloads.ts');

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

/** Run `action` with a server that sends an event only to those who have subscribed to it. */
async function withServer(overrides: { subscribe?: (timeoutMs?: number) => Promise<boolean>; get?: (id: string) => Promise<any>; call?: () => Promise<any> }, action: (emit: EventHandler, subscribed: Set<string>) => Promise<void>): Promise<void> {
	const original = { ...fakeApi, lishs: { ...fakeApi.lishs } };
	const subscribed = new Set<string>();
	Object.assign(fakeApi, {
		call: async (method: string, params?: { events: string[] }, timeoutMs?: number) => {
			if (method !== 'events.subscribe') return overrides.call ? overrides.call() : [];
			if (overrides.subscribe) return overrides.subscribe(timeoutMs);
			for (const event of params!.events) subscribed.add(event);
			return true;
		},
	});
	fakeApi.lishs.get = overrides.get ?? original.lishs.get;
	try {
		forgetTransfers();
		await action(({ event, data }) => {
			if (subscribed.has(event)) handlers.get(event)!(data);
		}, subscribed);
	} finally {
		Object.assign(fakeApi, original);
		fakeApi.lishs = original.lishs;
	}
}

const added = { ...detail, id: 'added-while-loading' };
const started = [
	{ event: 'lishs:add', data: added },
	{ event: 'transfer.download:enabled', data: { lishID: added.id } },
	{ event: 'transfer.download:progress', data: { lishID: added.id, downloadedChunks: 0, totalChunks: 3, peers: 1, bytesPerSecond: 1, totalDownloadedBytes: 0 } },
];

for (const step of ['details', 'transfers'] as const) {
	test(`a download that starts while the ${step} load is not missed`, async () => {
		let reached = (): void => {};
		let proceed = (): void => {};
		const waiting = new Promise<void>(resolve => (reached = resolve));
		const gate = new Promise<void>(resolve => (proceed = resolve));
		const pause = async (): Promise<void> => {
			reached();
			await gate;
		};
		await withServer(
			{
				get: async id => {
					if (step === 'details') await pause();
					return details.find(d => d.id === id) ?? null;
				},
				call: async () => {
					if (step === 'transfers') await pause();
					return [];
				},
			},
			async emit => {
				const loading = initDownloads();
				await waiting;
				for (const message of started) emit(message);
				expect(get(transfersLoaded)).toBe(false);
				proceed();
				await loading;
				expect(get(downloads).find(download => download.id === added.id)).toMatchObject({ status: 'downloading', downloadEnabled: true, downloadPeers: 1 });
				expect(get(downloads).length).toBe(details.length + 1);
				expect(get(transferStats).downloadPeers).toBe(1);
				expect(get(transfersLoaded)).toBe(true);
			}
		);
	});
}

test('the list loads and the transfers stay unknown when the server does not confirm the events', async () => {
	await withServer(
		{
			// Like the client: a request without a limit would wait for ever.
			subscribe: timeoutMs => new Promise((_resolve, reject) => timeoutMs && setTimeout(() => reject(new Error('REQUEST_TIMEOUT')), Math.min(timeoutMs, 20))),
		},
		async () => {
			await initDownloads();
			expect(get(downloads).length).toBe(details.length);
			expect(get(transfersLoaded)).toBe(false);
		}
	);
});

test('an answer that belongs to an earlier connection does not make the transfers known', async () => {
	let reached = (): void => {};
	let proceed = (): void => {};
	const waiting = new Promise<void>(resolve => (reached = resolve));
	const gate = new Promise<void>(resolve => (proceed = resolve));
	await withServer(
		{
			call: async () => {
				reached();
				await gate;
				return [];
			},
		},
		async () => {
			const loading = initDownloads();
			await waiting;
			forgetTransfers();
			proceed();
			await loading;
			expect(get(transfersLoaded)).toBe(false);
		}
	);
});
