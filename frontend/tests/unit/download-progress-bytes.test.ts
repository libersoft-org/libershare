import { expect, jest, mock, test } from 'bun:test';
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
const summaries = details.map(({ files, directories, chunkSize, checksumAlgo, directory, ...summary }) => ({ ...summary, fileCount: files.length, directoryCount: directories.length }));
const findDetail = async (id: string): Promise<any> => details.find(d => d.id === id) ?? null;

const fakeApi = {
	lishs: {
		list: async () => ({ items: summaries, verifying: null, pendingVerification: [], moving: [], uploadEnabled: [], downloadEnabled: [detail.id] }),
		get: findDetail,
		delete: async () => true,
	},
	call: async (method: string, params?: Record<string, any>, _timeoutMs?: number): Promise<any> => (method === 'lishs.get' ? findDetail(params!['lishID']) : []),
	on: (event: string, handler: EventHandler) => handlers.set(event, handler),
};

mock.module('../../src/scripts/api.ts', () => ({ api: fakeApi }));

const { downloads, downloadsLoading, forgetTransfers, initDownloads, peerDetails, peerSnapshotReceived, transfersLoaded, transferStats } = await import('../../src/scripts/downloads.ts');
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

/** Run `action` with a server that sends an event only to those who have subscribed to it. */
async function withServer(overrides: { subscribe?: (timeoutMs?: number) => Promise<boolean>; get?: (id: string, timeoutMs?: number) => Promise<any>; call?: () => Promise<any> }, action: (emit: EventHandler, subscribed: Set<string>) => Promise<void>): Promise<void> {
	const original = { ...fakeApi };
	const subscribed = new Set<string>();
	Object.assign(fakeApi, {
		call: async (method: string, params?: any, timeoutMs?: number) => {
			if (method === 'lishs.get') return (overrides.get ?? findDetail)(params.lishID, timeoutMs);
			if (method !== 'events.subscribe') return overrides.call ? overrides.call() : [];
			if (overrides.subscribe) return overrides.subscribe(timeoutMs);
			for (const event of params!.events) subscribed.add(event);
			return true;
		},
	});
	try {
		forgetTransfers();
		await action(({ event, data }) => {
			if (subscribed.has(event)) handlers.get(event)!(data);
		}, subscribed);
	} finally {
		Object.assign(fakeApi, original);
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
					return findDetail(id);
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

const row = (id: string): any => get(downloads).find(download => download.id === id);
const progress = { lishID: detail.id, downloadedChunks: 2, totalChunks: 3, peers: 4, bytesPerSecond: 1, totalDownloadedBytes: 0 };

test('changes are used at once while a detail is missing, and the detail does not undo them', async () => {
	let answer = (_detail: any): void => {};
	const late = new Promise<any>(resolve => (answer = resolve));
	jest.useFakeTimers();
	try {
		await withServer({ get: async id => (id === detail.id ? late : findDetail(id)) }, async emit => {
			downloads.set([]);
			const loading = initDownloads();
			for (let i = 0; i < 20; i++) await Promise.resolve();
			for (let peers = 1; peers <= 4; peers++) {
				emit({ event: 'transfer.download:progress', data: { ...progress, peers } });
				expect(row(detail.id)).toMatchObject({ status: 'downloading', downloadPeers: peers });
			}
			expect(row(foldersOnly.id)).toMatchObject({ progress: 100, files: [{ name: 'Saves' }] });
			expect(get(downloadsLoading)).toBe(true);
			// The end of a session asks for the files, unless their detail is on its way already.
			const asked = jest.spyOn(fakeApi.lishs, 'get');
			emit({ event: 'transfer.download:progress', data: { ...progress, peers: 0 } });
			expect(asked).not.toHaveBeenCalled();
			asked.mockRestore();
			jest.advanceTimersByTime(5000);
			emit({ event: 'transfer.download:progress', data: progress });
			jest.advanceTimersByTime(5000);
			await loading;
			// The row is there with what the list says, only its files are not known yet.
			expect(get(downloadsLoading)).toBe(false);
			expect(get(transfersLoaded)).toBe(true);
			expect(row(detail.id)).toMatchObject({ name: detail.name, totalChunks: 3, downloadEnabled: true, downloadPeers: 4, files: [] });
			answer(detail);
			for (let i = 0; i < 20; i++) await Promise.resolve();
			expect(row(detail.id)).toMatchObject({ status: 'downloading', downloadEnabled: true, downloadPeers: 4, directory: detail.directory, files: [{ name: 'payload.bin', verifiedChunks: 2 }] });
		});
	} finally {
		jest.useRealTimers();
	}
});

test('a detail that got no answer is asked for once more, and one that fails leaves the rest of the list', async () => {
	const asked: string[] = [];
	await withServer(
		{
			get: (id, timeoutMs) => {
				asked.push(id);
				if (id === placeholder.id) return Promise.reject(new Error('INTERNAL_ERROR'));
				if (id !== detail.id || asked.filter(other => other === id).length > 1) return findDetail(id);
				// Like the client: a request without a limit would wait for ever.
				return new Promise((_resolve, reject) => timeoutMs && setTimeout(() => reject(new Error('REQUEST_TIMEOUT')), Math.min(timeoutMs, 20)));
			},
		},
		async () => {
			await initDownloads();
			expect(asked.sort()).toEqual([detail.id, detail.id, foldersOnly.id, placeholder.id, placeholder.id].sort());
			expect(row(detail.id).files).toHaveLength(1);
			// What the failed one had before the connection may no longer be true.
			expect(row(placeholder.id).directory).toBeUndefined();
			expect(get(downloads).map(download => download.id)).toEqual(details.map(d => d.id));
		}
	);
});

test('a row that was known before the connection waits for its detail', async () => {
	await initDownloads();
	let reached = (): void => {};
	let proceed = (): void => {};
	const waiting = new Promise<void>(resolve => (reached = resolve));
	const gate = new Promise<void>(resolve => (proceed = resolve));
	await withServer(
		{
			get: async id => {
				reached();
				await gate;
				return id === placeholder.id ? null : findDetail(id);
			},
		},
		async () => {
			const loading = initDownloads();
			await waiting;
			// All of it may have changed while the connection was down.
			expect(row(detail.id)).toMatchObject({ name: detail.name, directory: undefined, checks: undefined, chunkSize: 0, files: [] });
			// An event without chunks says nothing new about a row that has only folders.
			handlers.get('transfer.download:progress')!({ lishID: foldersOnly.id, downloadedChunks: 0, totalChunks: 0, peers: 0, bytesPerSecond: 0, totalDownloadedBytes: 0 });
			expect(row(foldersOnly.id)).toMatchObject({ progress: 100, files: [] });
			proceed();
			await loading;
			expect(row(detail.id)).toMatchObject({ directory: detail.directory, chunkSize: detail.chunkSize, files: [{ name: 'payload.bin' }] });
			expect(row(placeholder.id)).toBeUndefined();
		}
	);
});

for (const answered of [true, false]) {
	test(`the files from before the connection do not come back when the detail ${answered ? 'comes' : 'fails'}`, async () => {
		await initDownloads();
		expect(row(detail.id).files).toMatchObject([{ name: 'payload.bin', progress: 66.67 }]);
		const list = fakeApi.lishs.list;
		const finished = { ...detail, verifiedChunks: 3, files: [{ path: 'other.bin', size: detail.totalSize, totalChunks: 3, verifiedChunks: 3 }] };
		try {
			fakeApi.lishs.list = async () => ({ ...(await list()), items: [{ ...summaries[0]!, verifiedChunks: 3 }] });
			await withServer({ get: async () => (answered ? finished : Promise.reject(new Error('INTERNAL_ERROR'))) }, async () => {
				await initDownloads();
				expect(row(detail.id).progress).toBe(100);
				expect(row(detail.id).files.map((f: any) => [f.name, f.progress])).toEqual(answered ? [['other.bin', 100]] : []);
			});
		} finally {
			fakeApi.lishs.list = list;
		}
	});
}

test('a move that was shown before the connection starts from what this connection tells', async () => {
	await initDownloads();
	const list = fakeApi.lishs.list;
	const move = { lishID: detail.id, type: 'chunk', path: 'payload.bin', completedFiles: 0, totalBytes: 10, completedBytes: 5, fileBytes: 5, fileSize: 10 };
	handlers.get('lishs:move:status')!({ lishID: detail.id, moving: true });
	handlers.get('lishs:move:progress')!(move);
	expect(row(detail.id)).toMatchObject({ status: 'moving', progress: 50, files: [{ progress: 50 }] });
	try {
		fakeApi.lishs.list = async () => ({ ...(await list()), moving: [detail.id] as any });
		await withServer({}, async () => {
			await initDownloads();
			expect(row(detail.id)).toMatchObject({ status: 'moving', progress: 0, files: [{ progress: 0 }] });
			handlers.get('lishs:move:progress')!({ ...move, completedBytes: 7, fileBytes: 7 });
			expect(row(detail.id)).toMatchObject({ status: 'moving', progress: 70, files: [{ progress: 70 }] });
		});
	} finally {
		fakeApi.lishs.list = list;
		handlers.get('lishs:move:status')!({ lishID: detail.id, moving: false });
	}
});

for (const event of ['lishs:move', 'transfer.download:complete']) {
	for (const [step, known] of [
		['list', true],
		['list', false],
		['details', true],
	] as const) {
		test(`the directory from ${event} while the ${step} load is kept for ${known ? 'a known' : 'an unknown'} row when the detail fails`, async () => {
			if (known) await initDownloads();
			else downloads.set([]);
			const list = fakeApi.lishs.list;
			let moving = true;
			const moved = (): void => handlers.get(event)!({ lishID: detail.id, directory: '/new/test', downloadDir: '/new/test', totalDownloadedBytes: 0 });
			try {
				fakeApi.lishs.list = async () => {
					if (step === 'list') moved();
					return list();
				};
				await withServer(
					{
						get: async id => {
							if (id !== detail.id) return findDetail(id);
							if (step === 'details' && moving) moved();
							throw new Error('INTERNAL_ERROR');
						},
					},
					async () => {
						await initDownloads();
						expect(row(detail.id).directory).toBe('/new/test');
						// It says nothing about the next connection.
						forgetTransfers();
						moving = false;
						fakeApi.lishs.list = list;
						await initDownloads();
						expect(row(detail.id).directory).toBeUndefined();
					}
				);
			} finally {
				fakeApi.lishs.list = list;
			}
		});
	}
}

for (const known of [true, false]) {
	for (const [event, data] of [
		['lishs:move', { directory: '/old/test' }],
		['transfer.download:complete', { downloadDir: '/old/test', totalDownloadedBytes: 0 }],
		['transfer.download:progress', { downloadedChunks: 0, totalChunks: 3, peers: 0, totalDownloadedBytes: 0, filePath: '__allocating__', fileDownloadedChunks: 40, allocatingFile: 'payload.bin', allocatingFileProgress: 40 }],
	] as const) {
		test(`${known ? 'a known' : 'an unknown'} row that is added again while the list loads forgets the earlier ${event}`, async () => {
			if (known) await initDownloads();
			else downloads.set([]);
			const list = fakeApi.lishs.list;
			try {
				fakeApi.lishs.list = async () => {
					handlers.get(event)!({ lishID: detail.id, ...data });
					handlers.get('lishs:add')!({ ...detail, directory: '/new/test' });
					return list();
				};
				await withServer({ get: async id => (id === detail.id ? Promise.reject(new Error('INTERNAL_ERROR')) : findDetail(id)) }, async () => {
					await initDownloads();
					expect(row(detail.id)).toMatchObject({ directory: '/new/test', status: 'idling' });
				});
			} finally {
				fakeApi.lishs.list = list;
			}
		});
	}
}

test('the details of a long list are not requested all at once', async () => {
	const list = fakeApi.lishs.list;
	const items = Array.from({ length: 2500 }, (_, i) => ({ ...summaries[0]!, id: `long-${i}` }));
	let running = 0;
	let most = 0;
	fakeApi.lishs.list = async () => ({ ...(await list()), items });
	try {
		await withServer(
			{
				get: async id => {
					most = Math.max(most, ++running);
					await Promise.resolve();
					running--;
					return { ...detail, id };
				},
			},
			async () => {
				await initDownloads();
				// The desktop app queues 32 requests of the window, and other pages need some of them.
				expect(most).toBeLessThanOrEqual(16);
				expect(get(downloads).filter(download => download.files.length === 1)).toHaveLength(items.length);
			}
		);
	} finally {
		fakeApi.lishs.list = list;
	}
});

for (const known of [false, true]) {
	test(`the progress of a move survives the detail of a row ${known ? 'with' : 'without'} files`, async () => {
		await initDownloads();
		if (!known) downloads.set([]);
		let reached = (): void => {};
		let proceed = (): void => {};
		const waiting = new Promise<void>(resolve => (reached = resolve));
		const gate = new Promise<void>(resolve => (proceed = resolve));
		const files = ['done.bin', 'half.bin', 'next.bin'].map(path => ({ path, size: 10, totalChunks: 1, verifiedChunks: 1 }));
		await withServer(
			{
				get: async id => {
					reached();
					await gate;
					return id === detail.id ? { ...detail, files } : findDetail(id);
				},
			},
			async emit => {
				if (known) downloads.update(list => list.map(d => (d.id === detail.id ? { ...d, files: files.map((f, id) => ({ id, name: f.path, type: 'file' as const, progress: 100, size: '', rawSize: 10, totalChunks: 1, verifiedChunks: 1 })) } : d)));
				const loading = initDownloads();
				await waiting;
				const move = (data: object): void => emit({ event: 'lishs:move:progress', data: { lishID: detail.id, totalBytes: 30, ...data } });
				emit({ event: 'lishs:move:status', data: { lishID: detail.id, moving: true } });
				move({ type: 'file-list', completedFiles: 0, completedBytes: 0, files: files.map(({ path, size }) => ({ path, size })) });
				move({ type: 'file', completedFiles: 1, completedBytes: 10, path: 'done.bin' });
				move({ type: 'chunk', completedFiles: 1, completedBytes: 15, path: 'half.bin', fileBytes: 5, fileSize: 10 });
				proceed();
				await loading;
				expect(row(detail.id)).toMatchObject({ status: 'moving', progress: 50 });
				expect(row(detail.id).files.map((f: any) => [f.name, f.progress])).toEqual([
					['done.bin', 100],
					['half.bin', 50],
					['next.bin', 0],
				]);
			}
		);
	});
}

for (const when of ['before the list', 'before the detail', 'after the detail'] as const) {
	test(`a connection in the middle of a move shows the files as they are, with an event ${when}`, async () => {
		// Not in the order of their names: the move goes by the manifest.
		const files = ['z.bin', 'm.bin', 'a.bin'].map(path => ({ path, size: 10, totalChunks: 1, verifiedChunks: 1 }));
		const list = fakeApi.lishs.list;
		const shown = (): any => Object.fromEntries(row(detail.id).files.map((f: any) => [f.name, f.progress]));
		const copying = (): void => handlers.get('lishs:move:progress')!({ lishID: detail.id, type: 'chunk', path: 'm.bin', totalFiles: 3, completedFiles: 1, totalBytes: 30, completedBytes: 15, fileBytes: 5, fileSize: 10 });
		downloads.set([]);
		try {
			fakeApi.lishs.list = async () => {
				const answer = { ...(await list()), moving: [detail.id] as any };
				if (when === 'before the list') copying();
				return answer;
			};
			await withServer(
				{
					get: async id => {
						if (id !== detail.id) return findDetail(id);
						if (when === 'before the detail') copying();
						return { ...detail, files, directories: [{ path: 'dir' }] };
					},
				},
				async () => {
					await initDownloads();
					if (when === 'after the detail') {
						expect(row(detail.id)).toMatchObject({ status: 'moving', progress: 0 });
						expect(shown()).toEqual({ 'z.bin': 0, 'm.bin': 0, 'a.bin': 0, dir: 100 });
						copying();
					}
					expect(row(detail.id)).toMatchObject({ status: 'moving', progress: 50 });
					expect(shown()).toEqual({ 'z.bin': 100, 'm.bin': 50, 'a.bin': 0, dir: 100 });
				}
			);
		} finally {
			fakeApi.lishs.list = list;
		}
	});
}

for (const [when, known] of [
	['before the list', false],
	['before the detail', false],
	['before the detail', true],
	['after the detail', false],
] as const) {
	test(`the files of ${known ? 'a known' : 'an unknown'} row keep the progress of their allocation, with an event ${when}`, async () => {
		// Not in the order of their names: the allocation goes by the manifest.
		const files = ['z.bin', 'm.bin', 'a.bin'].map(path => ({ path, size: 10, totalChunks: 1, verifiedChunks: 0 }));
		const list = fakeApi.lishs.list;
		const shown = (): any => Object.fromEntries(row(detail.id).files.map((f: any) => [f.name, f.allocProgress]));
		const send = (data: object): void => handlers.get('transfer.download:progress')!({ lishID: detail.id, downloadedChunks: 0, totalChunks: 3, peers: 0, totalDownloadedBytes: 0, ...data });
		const allocating = (): void => send({ filePath: '__allocating__', fileDownloadedChunks: 47, allocatingFile: 'm.bin', allocatingFileProgress: 40 });
		const answer = { ...detail, files, directories: [{ path: 'dir' }] };
		let gets = async (): Promise<any> => answer;
		try {
			await withServer({ get: async id => (id === detail.id ? gets() : findDetail(id)) }, async () => {
				downloads.set([]);
				if (known) {
					await initDownloads();
					forgetTransfers();
				}
				gets = async () => {
					if (when === 'before the detail') allocating();
					return answer;
				};
				fakeApi.lishs.list = async () => {
					if (when === 'before the list') allocating();
					return list();
				};
				await initDownloads();
				if (when === 'after the detail') allocating();
				expect(row(detail.id)).toMatchObject({ status: 'allocating', progress: 47 });
				expect(shown()).toEqual({ 'z.bin': 100, 'm.bin': 40, 'a.bin': 0, dir: undefined });
				// The end of the allocation shows what is downloaded, also after the detail comes again.
				send({ peers: 1 });
				expect(row(detail.id).status).toBe('downloading');
				expect(shown()).toEqual({ 'z.bin': undefined, 'm.bin': undefined, 'a.bin': undefined, dir: undefined });
			});
		} finally {
			fakeApi.lishs.list = list;
			downloads.set([]);
			send({ peers: 0 });
		}
	});
}

test('a verification that runs before the detail comes does not reset the progress of the row', async () => {
	let reached = (): void => {};
	let proceed = (): void => {};
	const waiting = new Promise<void>(resolve => (reached = resolve));
	const gate = new Promise<void>(resolve => (proceed = resolve));
	downloads.set([]);
	await withServer(
		{
			get: async id => {
				reached();
				await gate;
				return findDetail(id);
			},
		},
		async emit => {
			const loading = initDownloads();
			await waiting;
			emit({ event: 'lishs:verify', data: { lishID: detail.id, filePath: 'payload.bin', verifiedChunks: 1 } });
			expect(row(detail.id)).toMatchObject({ status: 'verifying', verifiedChunks: 2, progress: 66.67 });
			proceed();
			await loading;
		}
	);
});

for (const when of ['before the list', 'before the detail', 'after the detail', 'without the detail'] as const) {
	test(`a move that fails gives the row back its own progress, with the end ${when}`, async () => {
		const list = fakeApi.lishs.list;
		const files = [
			{ path: 'done.bin', size: 20, totalChunks: 2, verifiedChunks: 2 },
			{ path: 'empty.bin', size: 0, totalChunks: 0, verifiedChunks: 0 },
			{ path: 'half.bin', size: 20, totalChunks: 2, verifiedChunks: 1 },
		];
		const failed = (): void => handlers.get('lishs:move:status')!({ lishID: detail.id, moving: false });
		downloads.set([]);
		try {
			fakeApi.lishs.list = async () => ({ ...(await list()), items: [{ ...summaries[0]!, totalChunks: 4, verifiedChunks: 3 }, summaries[1]!], moving: [detail.id, foldersOnly.id] as any });
			await withServer(
				{
					get: async id => {
						if (when === 'without the detail') throw new Error('INTERNAL_ERROR');
						if (id !== detail.id) return findDetail(id);
						if (when === 'before the detail') failed();
						return { ...detail, totalChunks: 4, verifiedChunks: 3, files };
					},
				},
				async () => {
					const loading = initDownloads();
					if (when === 'before the list') failed();
					await loading;
					if (when === 'after the detail') {
						handlers.get('lishs:move:progress')!({ lishID: detail.id, type: 'chunk', path: 'done.bin', completedFiles: 0, totalBytes: 40, completedBytes: 4, fileBytes: 4, fileSize: 20 });
						expect(row(detail.id)).toMatchObject({ status: 'moving', progress: 10 });
					}
					failed();
					expect(row(detail.id)).toMatchObject({ status: 'idling', progress: 75 });
					expect(row(detail.id).files.map((f: any) => [f.name, f.progress])).toEqual(
						when === 'without the detail'
							? []
							: [
									['done.bin', 100],
									['empty.bin', 100],
									['half.bin', 50],
								]
					);
					handlers.get('lishs:move:status')!({ lishID: foldersOnly.id, moving: false });
					expect(row(foldersOnly.id)).toMatchObject({ status: 'idling', progress: 100 });
				}
			);
		} finally {
			fakeApi.lishs.list = list;
		}
	});
}

test('a finished download whose files cannot be moved to their place stays complete', async () => {
	await initDownloads();
	// The last progress event may come before the last chunk.
	handlers.get('transfer.download:progress')!(progress);
	handlers.get('transfer.download:complete')!({ lishID: detail.id, downloadDir: detail.directory, totalDownloadedBytes: 0 });
	handlers.get('lishs:move:status')!({ lishID: detail.id, moving: true });
	handlers.get('lishs:move:progress')!({ lishID: detail.id, type: 'file-list', completedFiles: 0, totalBytes: 10, completedBytes: 0 });
	expect(row(detail.id).progress).toBe(0);
	handlers.get('lishs:move:status')!({ lishID: detail.id, moving: false });
	expect(row(detail.id)).toMatchObject({ status: 'idling', progress: 100, files: [{ progress: 100 }] });
});

test('the result of a verification that comes during a move is shown after it', async () => {
	await initDownloads();
	const getDetail = fakeApi.lishs.get;
	try {
		fakeApi.lishs.get = async () => ({ ...detail, verifiedChunks: 3, files: [{ ...detail.files[0]!, verifiedChunks: 3 }] });
		handlers.get('lishs:verify')!({ lishID: detail.id, filePath: '', verifiedChunks: 0, done: true });
		handlers.get('lishs:move:status')!({ lishID: detail.id, moving: true });
		handlers.get('lishs:move:progress')!({ lishID: detail.id, type: 'chunk', path: 'payload.bin', completedFiles: 0, totalBytes: 10, completedBytes: 1, fileBytes: 1, fileSize: 10 });
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(row(detail.id)).toMatchObject({ status: 'moving', progress: 10, files: [{ progress: 10 }] });
		handlers.get('lishs:move:status')!({ lishID: detail.id, moving: false });
		expect(row(detail.id)).toMatchObject({ status: 'idling', progress: 100, files: [{ progress: 100 }] });
	} finally {
		fakeApi.lishs.get = getDetail;
	}
});

const uploading = { lishID: detail.id, uploadedChunks: 1, bytesPerSecond: 1, peers: 2, totalUploadedBytes: 5000 };
const peers = { lishID: detail.id, peers: [{ peerID: 'peer' }] };
for (const [event, data, transfer] of [
	['transfer.download:progress', progress, { type: 'downloading', downloadPeers: 4 }],
	['transfer.upload:progress', uploading, { type: 'uploading', uploadPeers: 2 }],
	['transfer.upload:stopped', { lishID: detail.id }, { type: 'uploading', uploadPeers: 2 }],
	['transfer.peers', peers, { type: 'uploading', uploadPeers: 2 }],
] as const) {
	test(`${event} from before the connection does not end a transfer the server confirmed since`, async () => {
		const { type, ...shown } = transfer;
		jest.useFakeTimers();
		try {
			await initDownloads();
			handlers.get(event)!(data);
			jest.advanceTimersByTime(8000);
			forgetTransfers();
			expect(get(peerDetails).size).toBe(0);
			expect(get(peerSnapshotReceived).size).toBe(0);
			await withServer({ call: async () => [{ lishID: detail.id, type, peers: 'uploadPeers' in shown ? shown.uploadPeers : shown.downloadPeers, bytesPerSecond: 1 }] }, async () => {
				await initDownloads();
				peerDetails.set(new Map([[detail.id, [...peers.peers] as any]]));
				expect(row(detail.id)).toMatchObject({ status: type, ...shown });
				jest.advanceTimersByTime(60_000);
				expect(row(detail.id)).toMatchObject({ status: type, ...shown });
				expect(get(peerDetails).size).toBe(1);
			});
		} finally {
			jest.useRealTimers();
			forgetTransfers();
		}
	});
}

test('an upload that goes on during a move is shown again after it', async () => {
	jest.useFakeTimers();
	try {
		await initDownloads();
		handlers.get('transfer.upload:enabled')!({ lishID: detail.id });
		handlers.get('transfer.upload:progress')!(uploading);
		handlers.get('lishs:move:status')!({ lishID: detail.id, moving: true });
		expect(row(detail.id).status).toBe('moving');
		handlers.get('lishs:move:status')!({ lishID: detail.id, moving: false });
		expect(row(detail.id)).toMatchObject({ status: 'uploading', uploadPeers: 2 });

		// One that ends during the move is over after it. The next chunk may take 20 seconds.
		handlers.get('lishs:move:status')!({ lishID: detail.id, moving: true });
		handlers.get('transfer.upload:stopped')!({ lishID: detail.id });
		jest.advanceTimersByTime(20_000);
		handlers.get('lishs:move:status')!({ lishID: detail.id, moving: false });
		expect(row(detail.id).status).toBe('idling');
	} finally {
		jest.useRealTimers();
		forgetTransfers();
	}
});

test('an upload from before the connection is not shown next to a later download', async () => {
	await initDownloads();
	handlers.get('transfer.upload:progress')!({ ...uploading, uploadedChunks: 5 });
	forgetTransfers();
	await initDownloads();
	handlers.get('transfer.download:progress')!(progress);
	expect(row(detail.id).status).toBe('downloading');
	forgetTransfers();
});

test('the end of one of two confirmed transfers leaves the other one shown', async () => {
	const both = [
		{ lishID: detail.id, type: 'downloading', peers: 1, bytesPerSecond: 1 },
		{ lishID: detail.id, type: 'uploading', peers: 2, bytesPerSecond: 1 },
	];
	jest.useFakeTimers();
	try {
		for (const [event, data, left] of [
			['transfer.download:progress', { ...progress, peers: 0 }, 'uploading'],
			['transfer.upload:stopped', { lishID: detail.id }, 'downloading'],
		] as const) {
			await withServer({ call: async () => both }, async () => {
				await initDownloads();
				expect(row(detail.id).status).toBe('downloading-uploading');
				handlers.get(event)!(data);
				jest.advanceTimersByTime(20_000);
				expect(row(detail.id).status).toBe(left);
			});
		}
	} finally {
		jest.useRealTimers();
		forgetTransfers();
	}
});

const twoFiles = {
	...detail,
	totalChunks: 4,
	verifiedChunks: 4,
	files: [
		{ path: 'first.bin', size: 24 * 1024 * 1024, totalChunks: 2, verifiedChunks: 2 },
		{ path: 'second.bin', size: 24 * 1024 * 1024, totalChunks: 2, verifiedChunks: 2 },
	],
};
const verify = (data: Record<string, unknown>): void => handlers.get('lishs:verify')!({ lishID: detail.id, filePath: '', verifiedChunks: 0, ...data });

test('a verification of complete files runs until the server says that it is over', async () => {
	await withServer({ get: async id => (id === detail.id ? twoFiles : findDetail(id)) }, async () => {
		await initDownloads();
		verify({ started: true });
		for (const path of ['first.bin', 'second.bin']) {
			for (const verifiedChunks of [1, 2]) {
				verify({ filePath: path, verifiedChunks });
				expect(row(detail.id).status).toBe('verifying');
			}
		}
		expect(row(detail.id).progress).toBe(100);
		verify({ done: true });
		expect(row(detail.id).status).toBe('idling');
	});
});

test('a verification that failed ends without being announced as finished', async () => {
	await initDownloads();
	for (const [failed, announced] of [
		[true, 0],
		[undefined, 1],
	] as const) {
		notifications.set([]);
		verify({ started: true });
		verify({ done: true, failed });
		expect(row(detail.id).status).toBe('idling');
		expect(get(notifications)).toHaveLength(announced);
	}
});

for (const [reason, end] of [
	['the pause of the download', () => handlers.get('transfer.download:disabled')!({ lishID: detail.id })],
	['the last peer of the download', () => handlers.get('transfer.download:progress')!({ ...progress, peers: 0 })],
	['a silent download', () => jest.advanceTimersByTime(10_000)],
	['a finished download', () => handlers.get('transfer.download:complete')!({ lishID: detail.id, downloadDir: detail.directory, totalDownloadedBytes: 0 })],
] as const) {
	for (const status of ['verifying', 'pending-verification'] as const) {
		test(`a row that is ${status} during a download shows it after ${reason}`, async () => {
			jest.useFakeTimers();
			try {
				await initDownloads();
				handlers.get('transfer.download:progress')!(progress);
				verify({ started: true });
				if (status === 'pending-verification') verify({ queued: true });
				expect(row(detail.id).status).toBe('downloading');
				end();
				expect(row(detail.id)).toMatchObject({ status, verification: status });
				verify({ done: true });
				expect(row(detail.id)).toMatchObject({ status: 'idling', verification: undefined });
			} finally {
				jest.useRealTimers();
				forgetTransfers();
			}
		});
	}
}

test('a verification that waits is shown after an upload, a move and an error, also after a reconnect', async () => {
	jest.useFakeTimers();
	const list = fakeApi.lishs.list;
	try {
		await initDownloads();
		verify({ queued: true });
		// The LISH is added again, and its verification goes on.
		handlers.get('lishs:add')!(detail);
		expect(row(detail.id).status).toBe('pending-verification');
		fakeApi.lishs.list = async () => ({ ...(await list()), pendingVerification: [detail.id] as any, moving: [detail.id] as any });
		forgetTransfers();
		await initDownloads();
		expect(row(detail.id)).toMatchObject({ status: 'moving', verification: 'pending-verification' });
		handlers.get('lishs:move:status')!({ lishID: detail.id, moving: false });
		expect(row(detail.id).status).toBe('pending-verification');
		handlers.get('transfer.download:error')!({ lishID: detail.id, error: 'IO_NOT_FOUND' });
		// The update dialog must know about it even while the row shows the error.
		expect(row(detail.id)).toMatchObject({ status: 'error', verification: 'pending-verification' });
		handlers.get('transfer.download:enabled')!({ lishID: detail.id });
		expect(row(detail.id).status).toBe('pending-verification');
		// A verification that is over leaves nothing behind for the next connection.
		fakeApi.lishs.list = list;
		forgetTransfers();
		await initDownloads();
		expect(row(detail.id)).toMatchObject({ status: 'idling', verification: undefined });
	} finally {
		fakeApi.lishs.list = list;
		jest.useRealTimers();
		forgetTransfers();
	}
});

test('the result of a verification does not end the next one', async () => {
	await initDownloads();
	verify({ started: true });
	verify({ done: true });
	verify({ started: true });
	for (let i = 0; i < 20; i++) await Promise.resolve();
	expect(row(detail.id)).toMatchObject({ status: 'verifying', verifiedChunks: 2 });
});

for (const [activity, listed, transfers, event] of [
	['moving', { moving: [detail.id] }, []],
	['verifying', { verifying: detail.id }, []],
	['pending-verification', { pendingVerification: [detail.id] }, []],
	['allocating', {}, [{ lishID: detail.id, type: 'allocating', peers: 0, bytesPerSecond: 0 }]],
	['allocating', {}, [], { ...progress, peers: 0, filePath: '__allocating__', fileDownloadedChunks: 10 }],
	['error', {}, []],
] as const) {
	test(`a stored error leaves the row ${activity}${event ? ' by an event' : ''} after a reconnect`, async () => {
		const list = fakeApi.lishs.list;
		try {
			fakeApi.lishs.list = async () => ({ ...(await list()), items: [{ ...summaries[0]!, errorCode: 'IO_NOT_FOUND', errorDetail: '/old' } as any], ...(listed as any) });
			await withServer({ call: async () => transfers }, async () => {
				await initDownloads();
				if (event) handlers.get('transfer.download:progress')!(event);
				expect(row(detail.id)).toMatchObject({ status: activity, errorCode: 'IO_NOT_FOUND', errorMessage: '/old' });
			});
		} finally {
			fakeApi.lishs.list = list;
			forgetTransfers();
		}
	});
}

for (const [event, data, type, shown] of [
	['transfer.download:progress', progress, 'downloading', { downloadPeers: 3 }],
	['transfer.upload:progress', uploading, 'uploading', { uploadPeers: 3 }],
	['transfer.upload:stopped', { lishID: detail.id }, 'uploading', { uploadPeers: 3 }],
] as const) {
	test(`${event} from the time of the loading does not end a transfer the server confirmed after it`, async () => {
		jest.useFakeTimers();
		try {
			await withServer(
				{
					call: async () => {
						handlers.get(event)!(data);
						jest.advanceTimersByTime(9900);
						return [{ lishID: detail.id, type, peers: 3, bytesPerSecond: 1 }];
					},
				},
				async () => {
					await initDownloads();
					expect(row(detail.id)).toMatchObject({ status: type, ...shown });
					jest.advanceTimersByTime(60_000);
					expect(row(detail.id)).toMatchObject({ status: type, ...shown });
				}
			);
		} finally {
			jest.useRealTimers();
			forgetTransfers();
		}
	});
}

test('an upload whose next chunk takes long runs until the server says that it stopped', async () => {
	jest.useFakeTimers();
	try {
		await initDownloads();
		handlers.get('transfer.upload:enabled')!({ lishID: detail.id });
		handlers.get('transfer.upload:progress')!({ ...uploading, bytesPerSecond: 1000 });
		jest.advanceTimersByTime(60_000);
		expect(row(detail.id)).toMatchObject({ status: 'uploading', uploadPeers: 2, rawUploadSpeed: 0 });
		handlers.get('transfer.upload:stopped')!({ lishID: detail.id });
		jest.advanceTimersByTime(20_000);
		expect(row(detail.id)).toMatchObject({ status: 'idling', uploadPeers: 0 });
	} finally {
		jest.useRealTimers();
		forgetTransfers();
	}
});

test('a chunk that ends after its upload was switched off is counted, but the upload stays off', async () => {
	await initDownloads();
	handlers.get('transfer.upload:enabled')!({ lishID: detail.id });
	handlers.get('transfer.upload:progress')!(uploading);
	handlers.get('transfer.upload:disabled')!({ lishID: detail.id });
	// Each event tells the whole amount, because a chunk can be shorter than the chunk size.
	expect(row(detail.id).totalUploadedBytes).toBe(5000);
	handlers.get('transfer.upload:progress')!({ ...uploading, uploadedChunks: 2, totalUploadedBytes: 5700 });
	expect(row(detail.id)).toMatchObject({ status: 'idling', uploadEnabled: false, uploadPeers: 0, totalUploadedBytes: 5700 });
	handlers.get('transfer.upload:enabled')!({ lishID: detail.id });
	handlers.get('transfer.upload:progress')!({ ...uploading, uploadedChunks: 3 });
	expect(row(detail.id)).toMatchObject({ status: 'uploading', uploadPeers: 2 });
	forgetTransfers();
});

test('an upload that the loaded list shows as switched off is not started by a late chunk', async () => {
	await initDownloads();
	handlers.get('transfer.upload:progress')!(uploading);
	expect(row(detail.id)).toMatchObject({ status: 'idling', uploadPeers: 0 });
	forgetTransfers();
});
