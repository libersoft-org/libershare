import { expect, it } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ARCHIVE, ARCHIVE_DETAIL, BROKEN, FILM, LIST, SETTINGS, TRANSFERS, UNSIGNED_DETAIL } from './samples.ts';
import { BINARY, Failure, standIn } from './stand-in.ts';

/** The `download` commands: starting, pausing, resuming, listing and watching downloads. */

const server = standIn();
const DOWNLOAD_EVENTS = ['transfer.download:progress', 'transfer.download:complete', 'transfer.download:error', 'transfer.download:disabled', 'transfer.download:enabled', 'transfer.download:retrying', 'transfer.download:resumed', 'lishs:finalize', 'lishs:finalize:error', 'lishs:move:status', 'lishs:remove'];

/** How the line about a check that failed or was stopped goes on. */
const checkAgain = (lishID: string): string => `; "libershare-cli lish verify ${lishID}" has the data checked again`;

/** Send events once the tool has asked for the list the first time, which it does after subscribing. */
function emitAfterList(...events: [string, object][]): void {
	let sent = false;
	server.afterRequest(request => {
		if (request.method !== 'lishs.list' || sent) return;
		sent = true;
		for (const [event, data] of events) server.emit(event, data);
	});
}

/**
 * A backend that moves the finished data of the archive to its place: it reports the end of the
 * download after the first list, says in the later ones that it is moving, and then reports what
 * the test gives as the end of the move. It answers the other methods as given.
 */
function moveAfterDownload(others: Record<string, object>, ...end: [string, object][]): void {
	let lists = 0;
	server.answer({ ...others, 'events.subscribe': true, 'lishs.list': () => (lists++ === 0 ? LIST : { ...LIST, items: [FILM, WHOLE, BROKEN], moving: [ARCHIVE.id] }) });
	server.afterRequest(request => {
		if (request.method !== 'lishs.list') return;
		if (lists === 1) server.emit('transfer.download:complete', { lishID: ARCHIVE.id });
		// A move takes a while: the tool has the answer to its question long before.
		else if (lists === 2) setTimeout(() => end.forEach(([event, data]) => server.emit(event, data)), 300);
	});
}

it('download start adds the LISH and starts downloading it', async () => {
	server.answer({ 'settings.list': SETTINGS, 'lishs.list': { ...LIST, items: [{ ...ARCHIVE, finalDirectory: '/data/finished/Archive' }] }, 'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/temp/Archive' } });
	const { code, out } = await server.run('download', 'start', '/lish/archive.lish');
	expect(server.sent('lishs.importFromFile')[0]!.params).toEqual({ filePath: '/lish/archive.lish', downloadPath: '/data/finished', overwrite: false, enableSharing: true, enableDownloading: true, acceptUnverified: false });
	expect(out.trimEnd().split('\n')).toEqual([`Download started: ${ARCHIVE.id}`, 'Downloading to:   /data/temp/Archive', 'Then moved into:  /data/finished', 'Sharing:          on']);
	expect(code).toBe(0);
});

for (const [what, now, moved] of [
	['stay where they are', { directory: '/data/finished/Archive' }, false],
	['are to be moved onto themselves', { directory: '/data/finished/Archive', finalDirectory: '/data/finished/Archive' }, false],
	['were moved by the time it asks', { directory: '/data/elsewhere/Archive' }, true],
] as const)
	it(`download start ${moved ? 'names' : 'does not name'} a directory they are moved to when the data ${what}`, async () => {
		server.answer({ 'settings.list': SETTINGS, 'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/finished/Archive' }, 'lishs.list': { ...LIST, items: [{ ...ARCHIVE, ...('finalDirectory' in now ? { finalDirectory: now.finalDirectory } : {}) }] }, 'lishs.get': { ...ARCHIVE, ...now } });
		const { code, out } = await server.run('download', 'start', 'archive.lish');
		expect(out).toContain('Downloading to:   /data/finished/Archive');
		expect(out.includes('Then moved into')).toBe(moved);
		expect(code).toBe(0);
	});

for (const watch of [true, false])
	it(`download start${watch ? ' --watch' : ''} says what it added when the backend answers nothing about it any more`, async () => {
		server.answer({ 'events.subscribe': true, 'settings.list': SETTINGS, 'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/temp/Archive' }, 'lishs.list': new Failure('INTERNAL_ERROR', 'boom'), 'transfer.getActiveTransfers': [], 'lishnets.list': [] });
		const { code, out } = await server.run('download', 'start', 'archive.lish', ...(watch ? ['--watch'] : []));
		expect(out.trimEnd().split('\n')).toEqual([`Download started: ${ARCHIVE.id}`, 'Downloading to:   /data/temp/Archive', 'Then moved into:  /data/finished', 'Sharing:          on']);
		expect(code).toBe(watch ? 1 : 0);
	});

it('download start takes the same options as lish import', async () => {
	server.answer({ 'lishs.importFromURL': { lishID: ARCHIVE.id, directory: '/srv/temp/Archive' }, 'lishs.list': LIST, 'lishs.get': ARCHIVE });
	await server.run('download', 'start', 'https://example.com/a.lish', '--to', '/srv', '--no-share', '--overwrite', '--accept-unverified');
	expect(server.sent('lishs.importFromURL')[0]!.params).toEqual({ url: 'https://example.com/a.lish', downloadPath: '/srv', overwrite: true, enableSharing: false, enableDownloading: true, acceptUnverified: true });
});

it('refuses an empty --to, which the backend would take for its working directory', async () => {
	for (const command of ['download start', 'lish import']) {
		const { code, err } = await server.run(...command.split(' '), 'archive.lish', '--to', '');
		expect(err.trim().split('\n')).toEqual(['Error: --to needs a directory, not an empty text', `See "libershare-cli ${command} --help".`]);
		expect(code).toBe(1);
	}
	expect(server.sent('lishs.importFromFile')).toEqual([]);
});

it('download start says why a LISH that is not verified was not added', async () => {
	server.answer({ 'settings.list': SETTINGS, 'lishs.importFromFile': new Failure('LISH_UNSIGNED', UNSIGNED_DETAIL), 'lishs.answerUnverified': null });
	const { code, err } = await server.run('download', 'start', 'archive.lish');
	expect(err).toContain('Error: Not added: it is not signed');
	expect(code).toBe(1);
});

it('download start --watch follows the download to its end', async () => {
	server.answer({ 'events.subscribe': true, 'settings.list': SETTINGS, 'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/temp/Archive' }, 'lishs.list': LIST });
	emitAfterList(['transfer.download:progress', { lishID: ARCHIVE.id, downloadedChunks: 10, totalChunks: 20, peers: 3, bytesPerSecond: 1_048_576 }], ['transfer.download:complete', { lishID: ARCHIVE.id, downloadDir: '/data/temp/Archive' }]);
	const { code, out } = await server.run('download', 'start', 'archive.lish', '--watch');
	expect(out.trimEnd().split('\n')).toEqual([`Download started: ${ARCHIVE.id}`, 'Downloading to:   /data/temp/Archive', 'Then moved into:  /data/finished', 'Sharing:          on', 'Archive (bbbb2222): 50%, 1 MB/s, 3 peers', 'Archive (bbbb2222): complete']);
	expect(code).toBe(0);
	// Subscribed before the LISH was added: what the backend reports right after is not missed.
	const order = server.requests.map(request => request.method);
	expect(order.indexOf('events.subscribe')).toBeLessThan(order.indexOf('lishs.importFromFile'));
});

it('download start --watch of data that is already here ends at once', async () => {
	server.answer({ 'events.subscribe': true, 'settings.list': SETTINGS, 'lishs.importFromFile': { lishID: FILM.id, directory: '/data/finished/Film' }, 'lishs.list': LIST });
	const { code, out } = await server.run('download', 'start', 'film.lish', '--watch');
	expect(out.trimEnd().split('\n').at(-1)).toBe('Film (aaaa1111): complete');
	expect(code).toBe(0);
});

it('download start --watch --json reports data that is already here as complete', async () => {
	server.answer({ 'events.subscribe': true, 'settings.list': SETTINGS, 'lishs.importFromFile': { lishID: FILM.id, directory: '/data/finished/Film' }, 'lishs.list': LIST });
	const { code, out } = await server.run('download', 'start', 'film.lish', '--watch', '--json');
	expect(JSON.parse(out.trimEnd().split('\n').at(-1)!)).toEqual({ event: 'transfer.download:complete', data: { lishID: FILM.id } });
	expect(code).toBe(0);
});

/**
 * A backend that kept the data of the archive and checks them first: the first list has the archive
 * short of chunks, the later ones have it whole, and the download is reported as enabled, never as complete.
 */
function checkKeptData(): void {
	let lists = 0;
	const whole = { ...LIST, items: [FILM, { ...ARCHIVE, verifiedChunks: ARCHIVE.totalChunks }, BROKEN] };
	server.answer({ 'events.subscribe': true, 'settings.list': SETTINGS, 'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/finished/Archive' }, 'lishs.list': () => (lists++ === 0 ? LIST : whole) });
	emitAfterList(['transfer.download:enabled', { lishID: ARCHIVE.id }]);
}

it('download start --watch ends once the backend has checked the data it kept and found them whole', async () => {
	checkKeptData();
	const { code, out } = await server.run('download', 'start', 'archive.lish', '--overwrite', '--watch');
	expect(out.trimEnd().split('\n').at(-1)).toBe('Archive (bbbb2222): complete');
	expect(code).toBe(0);
});

it('download start --watch waits for the move of kept data that were found whole in the temporary directory', async () => {
	let lists = 0;
	const moving = { ...LIST, items: [FILM, { ...ARCHIVE, verifiedChunks: ARCHIVE.totalChunks }, BROKEN], moving: [ARCHIVE.id] };
	server.answer({ 'events.subscribe': true, 'settings.list': SETTINGS, 'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/temp/Archive' }, 'lishs.list': () => (lists++ === 0 ? LIST : moving) });
	server.afterRequest(request => {
		if (request.method !== 'lishs.list') return;
		if (lists === 1) server.emit('transfer.download:enabled', { lishID: ARCHIVE.id });
		// A move takes a while: the tool has the answer to its question long before.
		else if (lists === 2) setTimeout(() => server.emit('lishs:finalize', { lishID: ARCHIVE.id, directory: '/data/finished/Archive' }), 300);
	});
	const { code, out } = await server.run('download', 'start', 'archive.lish', '--overwrite', '--watch');
	expect(out.trimEnd().split('\n').slice(-2)).toEqual(['Archive (bbbb2222): complete', 'Archive (bbbb2222): moved to /data/finished/Archive']);
	expect(code).toBe(0);
});

it('download start --watch --json reports kept data that were found whole as complete', async () => {
	checkKeptData();
	const { code, out } = await server.run('download', 'start', 'archive.lish', '--overwrite', '--watch', '--json');
	expect(
		out
			.trimEnd()
			.split('\n')
			.slice(-2)
			.map(line => JSON.parse(line))
	).toEqual([
		{ event: 'transfer.download:enabled', data: { lishID: ARCHIVE.id } },
		{ event: 'transfer.download:complete', data: { lishID: ARCHIVE.id } },
	]);
	expect(code).toBe(0);
});

it('download pause and resume ask the backend for the LISH the name stands for', async () => {
	let items: object[] = LIST.items;
	server.answer({
		'lishs.list': () => ({ ...LIST, items }),
		'transfer.disableDownload': { success: true },
		// A start clears the error of the one before it.
		'transfer.enableDownload': () => {
			items = LIST.items.map(lish => ({ ...lish, errorCode: undefined, errorDetail: undefined }));
			return { success: true };
		},
	});
	const paused = await server.run('download', 'pause', 'bbbb2');
	const resumed = await server.run('download', 'resume', BROKEN.id);
	expect(server.sent('transfer.disableDownload')[0]!.params).toEqual({ lishID: ARCHIVE.id });
	expect(server.sent('transfer.enableDownload')[0]!.params).toEqual({ lishID: BROKEN.id });
	expect(paused.out.trim()).toBe(`Download paused: ${ARCHIVE.id}`);
	expect(resumed.out.trim()).toBe(`Download resumed: ${BROKEN.id}`);
	expect([paused.code, resumed.code]).toEqual([0, 0]);
});

it('download pause refuses a LISH that is all here, and resume says there is nothing to download', async () => {
	server.answer({ 'lishs.list': LIST, 'transfer.disableDownload': { success: true }, 'transfer.enableDownload': { success: true } });
	const paused = await server.run('download', 'pause', FILM.id);
	expect(paused.err.trim()).toBe(`Error: ${FILM.id} is complete; there is no download to pause`);
	expect(paused.code).toBe(1);
	const resumed = await server.run('download', 'resume', FILM.id);
	expect(resumed.out.trim()).toBe(`Nothing to download, the LISH is complete: ${FILM.id}`);
	expect(resumed.code).toBe(0);
	// Only the backend sees whether the files of a complete LISH are still there, so a resume is asked for.
	expect(server.requests.filter(request => request.method.startsWith('transfer.')).map(request => request.method)).toEqual(['transfer.getActiveTransfers', 'transfer.enableDownload', 'transfer.getActiveTransfers']);
});

it('download resume fails when the backend did not resume', async () => {
	server.answer({ 'lishs.list': LIST, 'transfer.enableDownload': { success: false } });
	const { code, out, err } = await server.run('download', 'resume', BROKEN.id);
	expect(err.trim()).toBe(`Error: The backend did not resume the download of ${BROKEN.id}: error IO_NOT_FOUND: missing directory`);
	expect(out).toBe('');
	expect(code).toBe(1);
});

it('download list shows what is not finished and what each download is doing', async () => {
	server.answer({ 'lishs.list': LIST, 'transfer.getActiveTransfers': TRANSFERS });
	const { code, out } = await server.run('download', 'list');
	expect(out.trimEnd().split('\n')).toEqual(['ID                                    NAME     DONE  SIZE   STATE', 'bbbb2222-0000-4000-8000-000000000002  Archive  40%   20 MB  downloading', 'bbbb3333-0000-4000-8000-000000000003           0%    1 kB   error IO_NOT_FOUND, paused']);
	expect(code).toBe(0);
});

it('download list prints no speed or peer count, which the backend does not report for a download', async () => {
	server.answer({ 'lishs.list': LIST, 'transfer.getActiveTransfers': [{ lishID: ARCHIVE.id, type: 'downloading', peers: 0, bytesPerSecond: 0 }] });
	const { out } = await server.run('download', 'list', '--json');
	expect(JSON.parse(out).map((row: object) => ['bytesPerSecond' in row, 'peers' in row])).toEqual([
		[false, false],
		[false, false],
	]);
	expect((await server.run('download', 'list')).out).not.toContain('0 B/s');
});

it('download list tells allocating and waiting apart from downloading', async () => {
	const waiting = { ...ARCHIVE, id: 'waiting' };
	server.answer({ 'lishs.list': { ...LIST, items: [ARCHIVE, waiting], downloadEnabled: [ARCHIVE.id, 'waiting'] }, 'transfer.getActiveTransfers': [{ lishID: ARCHIVE.id, type: 'allocating', peers: 0, bytesPerSecond: 0 }] });
	const { out } = await server.run('download', 'list', '--json');
	expect(JSON.parse(out).map((row: { state: string }) => row.state)).toEqual(['allocating', 'waiting']);
});

it('download list and resume take a LISH whose manifest has not come as not complete', async () => {
	const placeholder = { ...ARCHIVE, id: 'dddd5555-0000-4000-8000-000000000005', name: undefined, totalSize: 0, fileCount: 0, directoryCount: 0, verifiedChunks: 0, totalChunks: 0 };
	server.answer({ 'lishs.list': { ...LIST, items: [placeholder] }, 'transfer.getActiveTransfers': [], 'transfer.enableDownload': { success: true } });
	expect((await server.run('download', 'list')).out).toContain(placeholder.id);
	const resumed = await server.run('download', 'resume', placeholder.id);
	expect(resumed.out.trim()).toBe(`Download resumed: ${placeholder.id}`);
	expect(resumed.code).toBe(0);
});

it('download watch does not end a LISH whose manifest has not come as complete', async () => {
	const placeholder = { ...ARCHIVE, id: 'dddd5555-0000-4000-8000-000000000005', totalSize: 0, fileCount: 0, directoryCount: 0, verifiedChunks: 0, totalChunks: 0 };
	server.answer({ 'events.subscribe': true, 'lishs.list': { ...LIST, items: [placeholder], downloadEnabled: [placeholder.id] } });
	emitAfterList(['transfer.download:error', { lishID: placeholder.id, error: 'DOWNLOAD_ERROR', errorDetail: 'no manifest' }]);
	const { code, out } = await server.run('download', 'watch', placeholder.id);
	expect(out.trim()).toBe('Archive (dddd5555): error DOWNLOAD_ERROR: no manifest');
	expect(code).toBe(1);
});

it('download watch takes a LISH without chunks that lists folders as complete', async () => {
	const folders = { ...ARCHIVE, id: 'eeee6666-0000-4000-8000-000000000006', totalSize: 0, fileCount: 0, directoryCount: 2, verifiedChunks: 0, totalChunks: 0 };
	server.answer({ 'events.subscribe': true, 'lishs.list': { ...LIST, items: [folders] } });
	const { code, out } = await server.run('download', 'watch', folders.id);
	expect(out.trim()).toBe('Archive (eeee6666): complete');
	expect(code).toBe(0);
});

it('takes a LISH without chunks as not complete while its folders are not on the disk', async () => {
	const folders = { ...ARCHIVE, id: 'eeee6666-0000-4000-8000-000000000006', totalSize: 0, fileCount: 0, directoryCount: 2, verifiedChunks: 0, totalChunks: 0, diskFault: 'missing' };
	server.answer({ 'lishs.list': { ...LIST, items: [folders], uploadEnabled: [], downloadEnabled: [] } });
	const watched = await server.run('download', 'watch', folders.id);
	expect(watched.err).toContain(`${folders.id} is incomplete: a file or a folder is missing`);
	expect(watched.code).toBe(1);
	expect((await server.run('download', 'list', '--check-disk')).out).toMatch(/eeee6666.*incomplete/);
	expect((await server.run('lish', 'list', '--check-disk')).out).toMatch(/eeee6666.*incomplete/);
});

it('takes a LISH without chunks as not complete while it waits for a network', async () => {
	const folders = { ...ARCHIVE, id: 'eeee6666-0000-4000-8000-000000000006', totalSize: 0, fileCount: 0, directoryCount: 2, verifiedChunks: 0, totalChunks: 0, finalDirectory: '/data/finished/Archive' };
	const waiting = { ...LIST, items: [folders], uploadEnabled: [], downloadEnabled: [] as string[], waitingForNetwork: [folders.id] };
	// Nothing is on the disk yet, which the backend tells when it is asked to look.
	const listOf = ({ checkDisk }: Record<string, unknown>): object => (checkDisk ? { ...waiting, items: [{ ...folders, diskFault: 'missing' }] } : waiting);
	server.answer({ 'events.subscribe': true, 'lishs.list': listOf, 'transfer.getActiveTransfers': [], 'lishnets.infoAll': [] });
	for (const looked of [[], ['--check-disk']]) {
		expect((await server.run('download', 'list', ...looked)).out).toMatch(/eeee6666.* paused\n/);
		expect((await server.run('lish', 'list', ...looked)).out).toMatch(/eeee6666.* paused\n/);
	}
	const watched = await server.run('download', 'watch', folders.id);
	expect(watched.err.trim()).toBe(`Error: ${folders.id} is not downloading: no network is joined; join one with "libershare-cli network enable" or "libershare-cli network import"`);
	expect(watched.code).toBe(1);

	// The last network is left during the watch.
	let asked = 0;
	server.answer({ 'lishs.list': (params: Record<string, unknown>) => (asked++ === 0 ? { ...waiting, downloadEnabled: [folders.id], waitingForNetwork: [] } : listOf(params)) });
	emitAfterList(['transfer.download:disabled', { lishID: folders.id, waitsForNetwork: true }]);
	const left = await server.run('download', 'watch', folders.id);
	expect(left.out.trim()).toBe('Archive (eeee6666): waiting for a network');
	expect(left.code).toBe(1);
}, 20_000);

it('lists a LISH with all its data that lacks a folder on the disk, as a watch of it tells', async () => {
	server.answer({ 'lishs.list': { ...LIST, items: [{ ...WHOLE, diskFault: 'missing' }], uploadEnabled: [], downloadEnabled: [] }, 'transfer.getActiveTransfers': [] });
	expect((await server.run('download', 'list', '--check-disk')).out).toMatch(/bbbb2222.*incomplete/);
	expect((await server.run('download', 'watch', WHOLE.id)).code).toBe(1);
	expect(server.sent('lishs.list').map(({ params }) => params)).toEqual([{ checkDisk: true }, {}, { checkDisk: [WHOLE.id] }]);
});

it('download watch does not end a LISH as complete when only its detail tells of a missing folder', async () => {
	server.answer({
		'lishs.list': { ...LIST, items: [WHOLE], downloadEnabled: [] },
		'lishs.get': { ...WHOLE, directory: '/data/finished/Archive', diskFault: 'missing' },
	});
	const { code, out } = await server.run('download', 'watch', WHOLE.id);
	expect(out).not.toContain(': complete');
	expect(out).toContain('not downloading; resume it with');
	expect(code).toBe(1);
}, 20_000);

it('tells of a LISH that lacks a folder as incomplete although its download was left on', async () => {
	const lacking = { ...WHOLE, diskFault: 'missing' };
	server.answer({ 'lishs.list': { ...LIST, items: [lacking], uploadEnabled: [], downloadEnabled: [WHOLE.id] }, 'lishs.get': lacking, 'transfer.getActiveTransfers': [] });
	expect((await server.run('lish', 'list', '--check-disk')).out).toMatch(/bbbb2222.*incomplete/);
	expect((await server.run('download', 'list', '--check-disk')).out).toMatch(/bbbb2222.*incomplete/);
	const { code, out } = await server.run('download', 'watch', WHOLE.id);
	expect(out).toContain('incomplete: a file or a folder is missing on the disk');
	expect(code).toBe(1);
	server.answer({ 'lishs.list': { ...LIST, items: [lacking], downloadEnabled: [WHOLE.id] }, 'transfer.getActiveTransfers': [{ lishID: WHOLE.id, type: 'starting' }] });
	expect((await server.run('download', 'list')).out).toMatch(/bbbb2222.*starting/);
	expect((await server.run('lish', 'list')).out).toMatch(/bbbb2222.*downloading/);
}, 20_000);

it('download list says so when nothing is left to download', async () => {
	server.answer({ 'lishs.list': { ...LIST, items: [FILM] }, 'transfer.getActiveTransfers': [] });
	expect((await server.run('download', 'list')).out.trim()).toBe('No unfinished downloads.');
});

it('download watch follows one LISH to its end', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': LIST });
	emitAfterList(['transfer.download:progress', { lishID: FILM.id, downloadedChunks: 1, totalChunks: 2, peers: 1, bytesPerSecond: 1 }], ['transfer.download:progress', { lishID: ARCHIVE.id, downloadedChunks: 15, totalChunks: 20, peers: 1, bytesPerSecond: 0 }], ['transfer.download:complete', { lishID: ARCHIVE.id, downloadDir: '/data/temp/Archive' }]);
	const { code, out } = await server.run('download', 'watch', 'bbbb2');
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): 75%, 0 B/s, 1 peer', 'Archive (bbbb2222): complete']);
	expect(server.sent('events.subscribe')[0]!.params).toEqual({ events: DOWNLOAD_EVENTS });
	expect(code).toBe(0);
});

it('download watch prints at most one line of progress a second for a LISH', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': LIST });
	const progress = (downloadedChunks: number): [string, object] => ['transfer.download:progress', { lishID: ARCHIVE.id, downloadedChunks, totalChunks: 20, peers: 1, bytesPerSecond: 0 }];
	emitAfterList(progress(10), progress(11), progress(12), ['transfer.download:complete', { lishID: ARCHIVE.id }]);
	const { out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): 50%, 0 B/s, 1 peer', 'Archive (bbbb2222): complete']);
});

it('download watch does not repeat a line that says nothing new', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': LIST });
	const waiting = { lishID: ARCHIVE.id, downloadedChunks: 0, totalChunks: 20, peers: 0, bytesPerSecond: 0 };
	let sent = false;
	server.afterRequest(request => {
		if (request.method !== 'lishs.list' || sent) return;
		sent = true;
		server.emit('transfer.download:progress', waiting);
		// Past the interval of the progress lines: without the rule this would be a second line.
		setTimeout(() => {
			server.emit('transfer.download:progress', waiting);
			server.emit('transfer.download:complete', { lishID: ARCHIVE.id });
		}, 1_200);
	});
	const { out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): 0%, waiting for peers', 'Archive (bbbb2222): complete']);
});

it('download watch without a LISH follows everything that downloads', async () => {
	const second = { ...ARCHIVE, id: 'cccc4444-0000-4000-8000-000000000004', name: undefined };
	server.answer({ 'events.subscribe': true, 'lishs.list': { ...LIST, items: [...LIST.items, second], downloadEnabled: [ARCHIVE.id, second.id] } });
	emitAfterList(['transfer.download:complete', { lishID: ARCHIVE.id }], ['transfer.download:retrying', { lishID: second.id, errorCode: 'IO_ERROR', retryCount: 1, maxRetries: 3 }], ['transfer.download:resumed', { lishID: second.id }], ['transfer.download:complete', { lishID: second.id }]);
	const { code, out } = await server.run('download', 'watch');
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): complete', 'cccc4444: retrying after IO_ERROR (1 of 3)', 'cccc4444: downloading again', 'cccc4444: complete']);
	expect(code).toBe(0);
});

it('download watch ends at once when nothing downloads', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': { ...LIST, downloadEnabled: [] } });
	const { code, out } = await server.run('download', 'watch');
	expect(out.trim()).toBe('Nothing is downloading.');
	expect(code).toBe(0);
});

it('download watch says that a LISH is complete or paused instead of waiting for it', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': LIST });
	const complete = await server.run('download', 'watch', FILM.id);
	expect(complete.out.trim()).toBe('Film (aaaa1111): complete');
	expect(complete.code).toBe(0);
	const stopped = await server.run('download', 'watch', BROKEN.id);
	expect(stopped.err.trim()).toBe(`Error: ${BROKEN.id} stopped on the error IO_NOT_FOUND: missing directory; resume it with "libershare-cli download resume ${BROKEN.id}", which may write over files that were changed in its directory`);
	expect(stopped.code).toBe(1);
	server.answer({ 'lishs.list': { ...LIST, downloadEnabled: [] } });
	const paused = await server.run('download', 'watch', ARCHIVE.id);
	expect(paused.err.trim()).toBe(`Error: ${ARCHIVE.id} is paused; resume it with "libershare-cli download resume ${ARCHIVE.id}", which may write over files that were changed in its directory`);
	expect(paused.code).toBe(1);
});

it('download watch fails when the download stops on an error or is paused', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': LIST });
	emitAfterList(['transfer.download:error', { lishID: ARCHIVE.id, error: 'DOWNLOAD_ERROR', errorDetail: 'no peers' }]);
	const failed = await server.run('download', 'watch', ARCHIVE.id);
	expect(failed.out.trim()).toBe('Archive (bbbb2222): error DOWNLOAD_ERROR: no peers');
	expect(failed.code).toBe(1);
	emitAfterList(['transfer.download:disabled', { lishID: ARCHIVE.id }]);
	const paused = await server.run('download', 'watch', ARCHIVE.id);
	expect(paused.out.trim()).toBe('Archive (bbbb2222): paused');
	expect(paused.code).toBe(1);
	emitAfterList(['transfer.download:disabled', { lishID: ARCHIVE.id, waitsForNetwork: true }]);
	const left = await server.run('download', 'watch', ARCHIVE.id);
	expect(left.out.trim()).toBe('Archive (bbbb2222): waiting for a network');
	expect(left.code).toBe(1);
});

for (const [found, items, line, end] of [
	['finds them whole', [{ ...ARCHIVE, verifiedChunks: ARCHIVE.totalChunks }], 'complete', 0],
	['finds that some are missing', [ARCHIVE], 'not downloading: no network is joined; join one with "libershare-cli network enable" or "libershare-cli network import"', 1],
] as const) {
	for (const left of ['before the watch', 'during the watch'] as const) {
		it(`download watch waits for the check of the data when the last network was left ${left}, and the check ${found}`, async () => {
			let asked = 0;
			const checking = { ...LIST, items: [ARCHIVE], verifying: ARCHIVE.id, downloadEnabled: [] as string[], waitingForNetwork: [ARCHIVE.id] };
			server.answer({
				'events.subscribe': true,
				'transfer.getActiveTransfers': [],
				'lishnets.infoAll': [],
				'lishs.get': { ...ARCHIVE_DETAIL, ...items[0] },
				'lishs.list': () => (asked++ < 3 ? (left === 'during the watch' && asked === 1 ? { ...checking, downloadEnabled: [ARCHIVE.id], waitingForNetwork: [] } : checking) : { ...checking, items, verifying: null }),
			});
			if (left === 'during the watch') emitAfterList(['transfer.download:disabled', { lishID: ARCHIVE.id, waitsForNetwork: true }]);
			const { code, out } = await server.run('download', 'watch', ARCHIVE.id);
			expect(out.trim().split('\n')).toEqual([...(left === 'during the watch' ? ['Archive (bbbb2222): waiting for a network'] : []), `Archive (bbbb2222): ${line}`]);
			expect(code).toBe(end);
		}, 30_000);
	}
}

it('download watch fails for complete data that keep the error of a failed move', async () => {
	const unplaced = { ...FILM, errorCode: 'LISH_ALREADY_EXISTS', errorDetail: '/data/Film' };
	server.answer({ 'events.subscribe': true, 'lishs.list': { ...LIST, items: [unplaced] } });
	const text = await server.run('download', 'watch', FILM.id);
	expect(text.out.trim()).toBe(`Film (aaaa1111): error LISH_ALREADY_EXISTS: /data/Film; move away what is in its place, then run "libershare-cli download resume ${FILM.id}"`);
	expect(text.code).toBe(1);
	const asJSON = await server.run('download', 'watch', FILM.id, '--json');
	expect(JSON.parse(asJSON.out)).toEqual({ event: 'transfer.download:error', data: { lishID: FILM.id, error: 'LISH_ALREADY_EXISTS', errorDetail: '/data/Film' } });
	expect(asJSON.code).toBe(1);
});

it('download watch does not call data good whose check was stopped before they arrived', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': { ...LIST, items: [{ ...ARCHIVE, errorCode: 'LISH_VERIFY_STOPPED' }] } });
	emitAfterList(['transfer.download:complete', { lishID: ARCHIVE.id }]);
	const { code, out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trim().split('\n')).toEqual(['Archive (bbbb2222): complete', `Archive (bbbb2222): error LISH_VERIFY_STOPPED${checkAgain(ARCHIVE.id)}`]);
	expect(code).toBe(1);
});

for (const errorCode of ['LISH_VERIFY_STOPPED', 'LISH_UNSAFE_PATH'])
	it(`download watch does not call data good that are only moved after ${errorCode}`, async () => {
		server.answer({ 'events.subscribe': true, 'lishs.list': { ...LIST, items: [{ ...FILM, errorCode }], moving: [FILM.id] } });
		emitAfterList(['lishs:finalize', { lishID: FILM.id, directory: '/data/Film' }]);
		const { code, out } = await server.run('download', 'watch', FILM.id);
		expect(out.trim().split('\n')).toEqual(['Film (aaaa1111): moved to /data/Film', `Film (aaaa1111): error ${errorCode}${errorCode === 'LISH_UNSAFE_PATH' ? '' : checkAgain(FILM.id)}`]);
		expect(code).toBe(1);
	});

for (const [end, data, lines] of [
	['lishs:finalize', { directory: '/data/Film' }, ['Film (aaaa1111): moved to /data/Film']],
	['lishs:move:status', { moving: false }, []],
] as const)
	it(`download watch does not call data good whose check was stopped while they were moved, told by ${end}`, async () => {
		let asked = 0;
		server.answer({ 'events.subscribe': true, 'lishs.list': () => ({ ...LIST, items: [asked++ === 0 ? FILM : { ...FILM, errorCode: 'LISH_VERIFY_STOPPED' }], moving: [FILM.id] }) });
		emitAfterList(['transfer.download:error', { lishID: FILM.id, error: 'LISH_VERIFY_STOPPED' }], [end, { lishID: FILM.id, ...data }]);
		const { code, out } = await server.run('download', 'watch', FILM.id);
		expect(out.trim().split('\n')).toEqual(['Film (aaaa1111): complete', ...lines, `Film (aaaa1111): error LISH_VERIFY_STOPPED${checkAgain(FILM.id)}`]);
		expect(code).toBe(1);
	});

it('download watch ends when the LISH it follows is deleted', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': LIST });
	emitAfterList(['lishs:remove', { lishID: ARCHIVE.id }]);
	const { code, out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trim()).toBe('Archive (bbbb2222): deleted');
	expect(code).toBe(1);
});

it('download watch without a LISH follows complete data that are being moved to their place', async () => {
	let asked = 0;
	server.answer({ 'events.subscribe': true, 'lishs.list': () => ({ ...LIST, moving: asked++ === 0 ? [FILM.id] : [], downloadEnabled: [] }) });
	emitAfterList(['lishs:finalize', { lishID: FILM.id, directory: '/data/Film' }]);
	const { code, out } = await server.run('download', 'watch');
	expect(out.trim()).toBe('Film (aaaa1111): moved to /data/Film');
	expect(code).toBe(0);
});

it('download watch without a LISH tells of complete data that were moved at a request', async () => {
	let asked = 0;
	server.answer({ 'events.subscribe': true, 'lishs.get': { ...FILM, directory: '/data/Film' }, 'lishs.list': () => ({ ...LIST, moving: asked++ === 0 ? [FILM.id] : [], downloadEnabled: [] }) });
	emitAfterList(['lishs:move:status', { lishID: FILM.id, moving: false }]);
	const { code, out } = await server.run('download', 'watch');
	expect(out).toBe('Film (aaaa1111): complete\n');
	expect(code).toBe(0);
});

for (const [what, error, waitingForNetwork, line, end] of [
	['is only shared', 'LISH_VERIFY_STOPPED', [], '', 0],
	['is only shared', 'LISH_UNSAFE_PATH', [], '', 0],
	['waits for a network', 'LISH_VERIFY_STOPPED', [ARCHIVE.id], `Archive (bbbb2222): error LISH_VERIFY_STOPPED${checkAgain(ARCHIVE.id)}\n`, 1],
] as const) {
	it(`download watch without a LISH ends with ${end} when the check of a LISH that ${what} ends with ${error}`, async () => {
		let asked = 0;
		server.answer({ 'events.subscribe': true, 'transfer.getActiveTransfers': [], 'lishs.list': () => ({ ...LIST, moving: asked++ === 0 ? [FILM.id] : [], downloadEnabled: [], waitingForNetwork: [...waitingForNetwork] }) });
		emitAfterList(['transfer.download:error', { lishID: ARCHIVE.id, error, ...(what === 'is only shared' ? { downloadWasOff: true } : {}) }], ['lishs:finalize', { lishID: FILM.id, directory: '/data/Film' }]);
		const { code, out } = await server.run('download', 'watch');
		expect(out).toBe(`${line}Film (aaaa1111): moved to /data/Film\n`);
		expect(code).toBe(end);
	}, 20_000);
}

it('download watch without a LISH ignores something unsafe in a LISH that is only shared and was reported before the first list came', async () => {
	server.answer({ 'events.subscribe': true, 'transfer.getActiveTransfers': [], 'lishs.list': { ...LIST, items: [{ ...ARCHIVE, errorCode: 'LISH_UNSAFE_PATH' }], downloadEnabled: [] } });
	server.afterRequest(request => {
		if (request.method === 'events.subscribe') server.emit('transfer.download:error', { lishID: ARCHIVE.id, error: 'LISH_UNSAFE_PATH', downloadWasOff: true });
	});
	const { code, out } = await server.run('download', 'watch');
	expect(out.trim()).toBe('Nothing is downloading.');
	expect(code).toBe(0);
}, 20_000);

for (const error of ['LISH_UNSAFE_PATH', 'LISH_VERIFY_FAILED', 'LISH_VERIFY_STOPPED'])
	it(`download watch without a LISH ignores ${error} of a paused download whose data are all in the temporary directory`, async () => {
		let asked = 0;
		const paused = { ...ARCHIVE, verifiedChunks: ARCHIVE.totalChunks, finalDirectory: '/data/finished/Archive' };
		server.answer({ 'events.subscribe': true, 'transfer.getActiveTransfers': [], 'lishs.list': () => ({ ...LIST, items: [FILM, paused], moving: asked++ === 0 ? [FILM.id] : [], downloadEnabled: [] }) });
		emitAfterList(['transfer.download:error', { lishID: ARCHIVE.id, error, downloadWasOff: true }], ['lishs:finalize', { lishID: FILM.id, directory: '/data/Film' }]);
		const { code, out } = await server.run('download', 'watch');
		expect(out).toBe('Film (aaaa1111): moved to /data/Film\n');
		expect(code).toBe(0);
	}, 20_000);

for (const error of ['LISH_UNSAFE_PATH', 'LISH_VERIFY_FAILED', 'LISH_VERIFY_STOPPED'])
	for (const wasOff of [true, false])
		for (const alone of [true, false])
			it(`download watch without a LISH ${wasOff ? 'ignores' : 'tells of'} ${error} of a LISH that was ${wasOff ? 'only shared' : 'downloaded'} and is deleted by the time it asks, ${alone ? 'alone' : 'next to a download that ends well'}`, async () => {
				let asked = 0;
				const [items, moving] = alone ? [[], []] : [[FILM], [FILM.id]];
				server.answer({ 'events.subscribe': true, 'transfer.getActiveTransfers': [], 'lishs.list': () => ({ ...LIST, items: asked === 0 ? [...items, ARCHIVE] : items, moving: asked++ === 0 ? moving : [], downloadEnabled: [] }) });
				const reports: [string, Record<string, unknown>][] = [
					['transfer.download:error', { lishID: ARCHIVE.id, error, ...(wasOff ? { downloadWasOff: true } : {}) }],
					['lishs:remove', { lishID: ARCHIVE.id }],
				];
				if (alone) {
					server.afterRequest(request => {
						if (request.method === 'events.subscribe') for (const [event, data] of reports) server.emit(event, data);
					});
				} else emitAfterList(...reports, ['lishs:finalize', { lishID: FILM.id, directory: '/data/Film' }]);
				const { code, out } = await server.run('download', 'watch');
				const told = wasOff ? [] : [`Archive (bbbb2222): error ${error}${error === 'LISH_UNSAFE_PATH' ? '' : checkAgain(ARCHIVE.id)}`];
				expect(out.trim().split('\n')).toEqual(alone && wasOff ? ['Nothing is downloading.'] : [...told, ...(alone ? [] : ['Film (aaaa1111): moved to /data/Film'])]);
				expect(code).toBe(wasOff ? 0 : 1);
			}, 20_000);

it('download watch without a LISH ignores something unsafe in a LISH added again only for sharing', async () => {
	let asked = 0;
	server.answer({ 'events.subscribe': true, 'transfer.getActiveTransfers': [], 'lishs.list': () => ({ ...LIST, moving: asked++ === 0 ? [FILM.id] : [], downloadEnabled: [] }) });
	emitAfterList(['transfer.download:enabled', { lishID: ARCHIVE.id }], ['lishs:remove', { lishID: ARCHIVE.id }], ['transfer.download:error', { lishID: ARCHIVE.id, error: 'LISH_UNSAFE_PATH', downloadWasOff: true }], ['lishs:finalize', { lishID: FILM.id, directory: '/data/Film' }]);
	const { code, out } = await server.run('download', 'watch');
	expect(out).toBe('Film (aaaa1111): moved to /data/Film\n');
	expect(code).toBe(0);
}, 20_000);

it('download watch without a LISH ignores something unsafe in a LISH that was added meanwhile and is no download', async () => {
	let asked = 0;
	const [before, after] = [
		{ ...LIST, items: [FILM], moving: [FILM.id], downloadEnabled: [] },
		{ ...LIST, downloadEnabled: [] },
	];
	server.answer({ 'events.subscribe': true, 'transfer.getActiveTransfers': [], 'lishs.list': () => (asked++ === 0 ? before : after) });
	emitAfterList(['transfer.download:error', { lishID: ARCHIVE.id, error: 'LISH_UNSAFE_PATH', downloadWasOff: true }], ['lishs:finalize', { lishID: FILM.id, directory: '/data/Film' }]);
	const { code, out } = await server.run('download', 'watch');
	expect(out).toBe('Film (aaaa1111): moved to /data/Film\n');
	expect(code).toBe(0);
}, 20_000);

for (const [when, first] of [
	['while the run followed it', { items: [{ ...FILM, verifiedChunks: 8 }, ARCHIVE] }],
	['before the run', { items: [FILM, ARCHIVE] }],
] as const)
	it(`download watch without a LISH tells of something unsafe in a LISH whose download ended ${when}`, async () => {
		let [asked, on, whole] = [0, [FILM.id, ARCHIVE.id], false];
		server.answer({
			'events.subscribe': true,
			'transfer.getActiveTransfers': [],
			'lishs.get': (params: Record<string, unknown>) => ({ id: params['lishID'], directory: '/data/finished', fileCount: 1, directoryCount: 0, verifiedChunks: 1, totalChunks: 1 }),
			'lishs.list': () => ({ ...LIST, ...(asked++ === 0 ? first : { items: [FILM, whole ? WHOLE : ARCHIVE] }), downloadEnabled: on }),
		});
		server.afterRequest(request => {
			if (request.method !== 'lishs.list' || asked !== 1) return;
			asked++;
			if (first.items[0].verifiedChunks === 8) server.emit('transfer.download:complete', { lishID: FILM.id });
			setTimeout(() => {
				// The backend turns the download off with it, and keeps what it knew of the data.
				on = [ARCHIVE.id];
				server.emit('transfer.download:error', { lishID: FILM.id, error: 'LISH_UNSAFE_PATH' });
			}, 300);
			setTimeout(() => {
				whole = true;
				server.emit('transfer.download:complete', { lishID: ARCHIVE.id });
			}, 900);
		});
		const { code, out } = await server.run('download', 'watch');
		expect(out.trimEnd().split('\n').slice(-2)).toEqual(['Film (aaaa1111): error LISH_UNSAFE_PATH', 'Archive (bbbb2222): complete']);
		expect(code).toBe(1);
	}, 20_000);

it('download start --watch does not take the end of the download it replaces for its own', async () => {
	server.answer({ 'events.subscribe': true, 'settings.list': SETTINGS, 'transfer.getActiveTransfers': [], 'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/temp/Archive' }, 'lishs.list': LIST });
	server.afterRequest(request => {
		if (request.method === 'settings.list') {
			// The download goes on while the backend reads the file, and ends right before it is replaced.
			server.emit('transfer.download:complete', { lishID: ARCHIVE.id });
			server.emit('lishs:finalize', { lishID: ARCHIVE.id, directory: '/data/finished/Archive' });
			server.emit('lishs:add', { id: ARCHIVE.id });
			server.emit('transfer.download:enabled', { lishID: ARCHIVE.id });
		} else if (request.method === 'lishs.importFromFile') setTimeout(() => server.emit('transfer.download:error', { lishID: ARCHIVE.id, error: 'DISK_FULL' }), 300);
	});
	const { code, out } = await server.run('download', 'start', 'archive.lish', '--overwrite', '--watch');
	expect(out).not.toContain('complete');
	expect(out).not.toContain('moved to');
	expect(out.trimEnd().split('\n').at(-1)).toBe('Archive (bbbb2222): error DISK_FULL');
	expect(code).toBe(1);
}, 20_000);

it('download watch without a LISH tells of a download that met something unsafe before the run knew of it', async () => {
	let asked = 0;
	const [before, after] = [
		{ ...LIST, moving: [FILM.id], downloadEnabled: [] },
		{ ...LIST, downloadEnabled: [] },
	];
	server.answer({ 'events.subscribe': true, 'transfer.getActiveTransfers': [], 'lishs.list': () => (asked++ === 0 ? before : after) });
	emitAfterList(['transfer.download:enabled', { lishID: ARCHIVE.id }], ['transfer.download:error', { lishID: ARCHIVE.id, error: 'LISH_UNSAFE_PATH' }], ['lishs:finalize', { lishID: FILM.id, directory: '/data/Film' }]);
	const { code, out } = await server.run('download', 'watch');
	expect(out).toBe('Archive (bbbb2222): error LISH_UNSAFE_PATH\nFilm (aaaa1111): moved to /data/Film\n');
	expect(code).toBe(1);
}, 20_000);

it('download watch keeps the token out of what a report of the backend says', async () => {
	const token = 'secret-token-5f3a91';
	const detail = `could not reach ws://127.0.0.1:1158/?token=${token}`;
	for (const extra of [[], ['--json']]) {
		server.answer({ 'events.subscribe': true, 'lishs.list': LIST });
		emitAfterList(['transfer.download:error', { lishID: ARCHIVE.id, error: 'DOWNLOAD_ERROR', errorDetail: detail }]);
		const { code, out } = await server.runWith({ env: { LISH_TOKEN: token } }, 'download', 'watch', ARCHIVE.id, ...extra);
		expect(out).toContain('DOWNLOAD_ERROR');
		expect(out).not.toContain(token);
		expect(code).toBe(1);
	}
});

it('download watch fails when the backend goes away', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': LIST });
	server.afterRequest(request => {
		if (request.method === 'lishs.list') server.disconnect();
	});
	const { code, err } = await server.run('download', 'watch', ARCHIVE.id);
	expect(err.trim()).toBe('Error: Connection closed');
	expect(code).toBe(1);
});

it('download watch reports the allocation of disk space', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': LIST });
	emitAfterList(['transfer.download:progress', { lishID: ARCHIVE.id, downloadedChunks: 0, totalChunks: 20, peers: 0, bytesPerSecond: 0, filePath: '__allocating__', fileDownloadedChunks: 37, allocatingFile: 'archive.tar' }], ['transfer.download:complete', { lishID: ARCHIVE.id }]);
	const { out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): allocating disk space, 37%', 'Archive (bbbb2222): complete']);
});

/** The list before and after a further download was switched on. */
function listThenEnabled(...items: object[]): () => never {
	let asked = 0;
	return () => (asked++ === 0 ? LIST : { ...LIST, items: [...LIST.items, ...items], downloadEnabled: [ARCHIVE.id, BROKEN.id, ...items.map(item => (item as { id: string }).id)] }) as never;
}

it('download watch leaves alone a paused download and data long here that are reported on', async () => {
	server.answer({ 'lishs.list': LIST });
	emitAfterList(['transfer.download:progress', { lishID: BROKEN.id, downloadedChunks: 0, totalChunks: 0, peers: 0, bytesPerSecond: 0 }], ['transfer.download:enabled', { lishID: FILM.id }], ['transfer.download:complete', { lishID: ARCHIVE.id }]);
	const { code, out } = await server.run('download', 'watch');
	expect(out.trim()).toBe('Archive (bbbb2222): complete');
	expect(code).toBe(0);
});

it('download watch takes in a download that starts while it follows everything', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': listThenEnabled() });
	emitAfterList(['transfer.download:enabled', { lishID: BROKEN.id }], ['transfer.download:complete', { lishID: ARCHIVE.id }], ['transfer.download:error', { lishID: BROKEN.id, error: 'DOWNLOAD_ERROR' }]);
	const { code, out } = await server.run('download', 'watch');
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): complete', 'bbbb3333: error DOWNLOAD_ERROR']);
	expect(code).toBe(1);
});

it('download watch takes in a download that reports progress while it follows everything', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': listThenEnabled() });
	emitAfterList(['transfer.download:progress', { lishID: BROKEN.id, downloadedChunks: 1, totalChunks: 2, peers: 1, bytesPerSecond: 0 }], ['transfer.download:complete', { lishID: ARCHIVE.id }], ['transfer.download:complete', { lishID: BROKEN.id }]);
	const { code, out } = await server.run('download', 'watch');
	expect(out.trimEnd().split('\n')).toEqual(['bbbb3333: 50%, 0 B/s, 1 peer', 'Archive (bbbb2222): complete', 'bbbb3333: complete']);
	expect(code).toBe(0);
});

it('download watch passes over a report that names no LISH', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': LIST });
	emitAfterList(['transfer.download:progress', { downloadedChunks: 1, totalChunks: 2 }], ['transfer.download:complete', { lishID: ARCHIVE.id }]);
	const { code, out, err } = await server.run('download', 'watch');
	expect(out.trim()).toBe('Archive (bbbb2222): complete');
	expect(err).toBe('');
	expect(code).toBe(0);
});

it('download watch reports a download that starts over after its data was moved to its place', async () => {
	const both = { ...LIST, downloadEnabled: [ARCHIVE.id, BROKEN.id] };
	let lists = 0;
	server.answer({ 'events.subscribe': true, 'lishs.list': () => (lists++ === 0 ? both : { ...both, moving: [ARCHIVE.id] }) });
	server.afterRequest(request => {
		if (request.method !== 'lishs.list') return;
		if (lists === 1) return server.emit('transfer.download:complete', { lishID: ARCHIVE.id });
		server.emit('lishs:finalize', { lishID: ARCHIVE.id, directory: '/data/finished/Archive' });
		server.emit('transfer.download:enabled', { lishID: ARCHIVE.id });
		server.emit('transfer.download:error', { lishID: ARCHIVE.id, error: 'DOWNLOAD_ERROR' });
		server.emit('transfer.download:disabled', { lishID: BROKEN.id });
	});
	const { code, out } = await server.run('download', 'watch');
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): complete', 'Archive (bbbb2222): moved to /data/finished/Archive', 'Archive (bbbb2222): error DOWNLOAD_ERROR', 'bbbb3333: paused']);
	expect(code).toBe(1);
});

/** Send Ctrl+C to the tool a moment after it has asked for the given method. */
function interruptAfter(method: string): { onSpawn: (process: { kill(signal?: NodeJS.Signals): void }) => void } {
	let tool: { kill(signal?: NodeJS.Signals): void } | undefined;
	server.afterRequest(request => {
		if (request.method === method) setTimeout(() => tool?.kill('SIGINT'), 300);
	});
	return { onSpawn: process => (tool = process) };
}

it.skipIf(process.platform === 'win32')('download watch ends by itself with 130 on Ctrl+C', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': LIST });
	// Once the list was asked for, the tool only waits for reports.
	const { code, signal, out } = await server.runWith(interruptAfter('lishs.list'), 'download', 'watch', ARCHIVE.id);
	expect(out).toBe('');
	expect(signal).toBeNull();
	expect(code).toBe(130);
});

it.skipIf(process.platform === 'win32')('download start --watch ends on Ctrl+C while the backend is still adding the LISH', async () => {
	// No answer to the request that adds the LISH: the backend is still fetching it.
	server.answer({ 'events.subscribe': true, 'settings.list': SETTINGS });
	const started = performance.now();
	const { code, signal } = await server.runWith(interruptAfter('lishs.importFromFile'), 'download', 'start', 'archive.lish', '--watch');
	expect(performance.now() - started).toBeLessThan(5_000);
	expect(signal).toBeNull();
	expect(code).toBe(130);
});

it('download watch --json prints each event on a line of its own', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': LIST });
	const progress = { lishID: ARCHIVE.id, downloadedChunks: 15, totalChunks: 20, peers: 1, bytesPerSecond: 0 };
	emitAfterList(['transfer.download:progress', progress], ['transfer.download:complete', { lishID: ARCHIVE.id }]);
	const { out } = await server.run('download', 'watch', ARCHIVE.id, '--json');
	expect(
		out
			.trimEnd()
			.split('\n')
			.map(line => JSON.parse(line))
	).toEqual([
		{ event: 'transfer.download:progress', data: progress },
		{ event: 'transfer.download:complete', data: { lishID: ARCHIVE.id } },
	]);
});

it('--json of a download escapes what would steer the terminal, and it reads back the same', async () => {
	const added = { lishID: ARCHIVE.id, directory: '/data/temp/\u202eevihcrA' };
	const failure = { lishID: ARCHIVE.id, error: 'IO_NOT_FOUND', errorDetail: '/data/\u009b2Jgone' };
	server.answer({ 'events.subscribe': true, 'settings.list': SETTINGS, 'lishs.importFromFile': added, 'lishs.list': LIST });
	emitAfterList(['transfer.download:error', failure]);
	const started = await server.run('download', 'start', 'archive.lish', '--watch', '--json');
	expect(started.out).not.toMatch(/[\u009b\u202e]/);
	const lines = started.out.trimEnd().split('\n');
	expect(JSON.parse(lines[0]!).data).toMatchObject(added);
	expect(JSON.parse(lines[1]!)).toEqual({ event: 'transfer.download:error', data: failure });
	const here = { ...FILM, id: 'aaaa\u202e1111' };
	server.answer({ 'events.subscribe': true, 'lishs.list': { ...LIST, items: [here] } });
	const complete = await server.run('download', 'watch', 'aaaa', '--json');
	expect(complete.out).not.toMatch(/\u202e/);
	expect(JSON.parse(complete.out)).toEqual({ event: 'transfer.download:complete', data: { lishID: here.id } });
});

it('download watch is not held by a report that comes after a download has ended', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': { ...LIST, downloadEnabled: [ARCHIVE.id, BROKEN.id] } });
	emitAfterList(['transfer.download:complete', { lishID: ARCHIVE.id }], ['transfer.download:progress', { lishID: ARCHIVE.id, downloadedChunks: 20, totalChunks: 20, peers: 1, bytesPerSecond: 0 }], ['transfer.download:complete', { lishID: BROKEN.id }]);
	const { code, out } = await server.run('download', 'watch');
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): complete', 'bbbb3333: complete']);
	expect(code).toBe(0);
});

it('download watch takes a download back in once it is resumed', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': { ...LIST, downloadEnabled: [ARCHIVE.id, BROKEN.id] } });
	emitAfterList(['transfer.download:disabled', { lishID: ARCHIVE.id }], ['transfer.download:enabled', { lishID: ARCHIVE.id }], ['transfer.download:complete', { lishID: BROKEN.id }], ['transfer.download:complete', { lishID: ARCHIVE.id }]);
	const { code, out } = await server.run('download', 'watch');
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): paused', 'bbbb3333: complete', 'Archive (bbbb2222): complete']);
	expect(code).toBe(0);
});

it('download watch stays until the backend has moved the finished data to its place', async () => {
	moveAfterDownload({}, ['lishs:finalize', { lishID: ARCHIVE.id, directory: '/data/finished/Archive' }], ['lishs:move:status', { lishID: ARCHIVE.id, moving: false }]);
	const { code, out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): complete', 'Archive (bbbb2222): moved to /data/finished/Archive']);
	expect(code).toBe(0);
});

for (const [args, isStopped] of [
	[['watch', ARCHIVE.id], false],
	[['watch', ARCHIVE.id], true],
	[['start', 'archive.lish', '--watch'], true],
] as const)
	it(`download ${args[0]} stays with moved data until the check of them ${isStopped ? 'is stopped, and fails then' : 'is over'}`, async () => {
		let state: 'downloading' | 'moving' | 'moved' | 'over' = 'downloading';
		server.answer({
			'events.subscribe': true,
			'settings.list': SETTINGS,
			'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/temp/Archive' },
			'lishs.list': () => ({
				...LIST,
				items: [state === 'downloading' ? ARCHIVE : { ...WHOLE, ...(state === 'over' && isStopped ? { errorCode: 'LISH_VERIFY_STOPPED' } : {}) }],
				...(state === 'moving' ? { moving: [ARCHIVE.id] } : {}),
				...(state === 'moving' || state === 'moved' ? { verifying: ARCHIVE.id } : {}),
			}),
		});
		server.afterRequest(request => {
			if (request.method !== 'lishs.list' || state !== 'downloading') return;
			state = 'moving';
			server.emit('transfer.download:complete', { lishID: ARCHIVE.id });
			setTimeout(() => {
				state = 'moved';
				server.emit('lishs:finalize', { lishID: ARCHIVE.id, directory: '/data/finished/Archive' });
				server.emit('lishs:move:status', { lishID: ARCHIVE.id, moving: false });
			}, 300);
			setTimeout(() => {
				state = 'over';
				if (isStopped) server.emit('transfer.download:error', { lishID: ARCHIVE.id, error: 'LISH_VERIFY_STOPPED' });
				else server.emit('transfer.download:enabled', { lishID: ARCHIVE.id });
			}, 1500);
		});
		const { code, out } = await server.run('download', ...args);
		expect(out).toContain('Archive (bbbb2222): moved to /data/finished/Archive');
		expect(state as string).toBe('over');
		expect(code).toBe(isStopped ? 1 : 0);
	});

for (const [args, check, end] of [
	[['watch', ARCHIVE.id], { verifying: ARCHIVE.id }, 'finds them whole'],
	[['watch', ARCHIVE.id], { pendingVerification: [ARCHIVE.id] }, 'is stopped'],
	[['watch', ARCHIVE.id], { verifying: ARCHIVE.id }, 'finds some of them lost'],
	[['watch'], { verifying: ARCHIVE.id }, 'is stopped'],
	[['start', 'archive.lish', '--watch'], { pendingVerification: [ARCHIVE.id] }, 'is stopped'],
] as const)
	it(`download ${args.join(' ')} stays with data that arrived in their place until the check of them ${end}, ${'verifying' in check ? 'which runs' : 'which waits for its turn'}`, async () => {
		let state: 'downloading' | 'checked' | 'over' = 'downloading';
		const after = { 'finds them whole': WHOLE, 'is stopped': { ...WHOLE, errorCode: 'LISH_VERIFY_STOPPED' }, 'finds some of them lost': ARCHIVE }[end];
		server.answer({
			'events.subscribe': true,
			'settings.list': SETTINGS,
			'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/finished/Archive' },
			'lishs.list': () => ({ ...LIST, items: [{ downloading: ARCHIVE, checked: WHOLE, over: after }[state]], downloadEnabled: state === 'downloading' ? [ARCHIVE.id] : [], ...(state === 'checked' ? check : {}) }),
		});
		server.afterRequest(request => {
			if (request.method !== 'lishs.list' || state !== 'downloading') return;
			state = 'checked';
			server.emit('transfer.download:complete', { lishID: ARCHIVE.id });
			setTimeout(() => {
				state = 'over';
				if (end === 'is stopped') server.emit('transfer.download:error', { lishID: ARCHIVE.id, error: 'LISH_VERIFY_STOPPED' });
			}, 1000);
		});
		const { code, out } = await server.run('download', ...args);
		expect(out).toContain('Archive (bbbb2222): complete');
		expect(state as string).toBe('over');
		expect(code).toBe(end === 'finds them whole' ? 0 : 1);
	}, 20_000);

for (const args of [
	['watch', ARCHIVE.id],
	['start', 'archive.lish', '--watch'],
])
	it(`download ${args[0]} fails when a check during the move of the data has found some of them lost`, async () => {
		let state: 'downloading' | 'moving' | 'moved' = 'downloading';
		server.answer({
			'events.subscribe': true,
			'settings.list': SETTINGS,
			'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/temp/Archive' },
			'transfer.getActiveTransfers': [],
			'lishnets.list': [{ networkID: 'net', enabled: true }],
			'lishs.list': () => ({ ...LIST, items: [state === 'moving' ? WHOLE : ARCHIVE], ...(state === 'moving' ? { moving: [ARCHIVE.id] } : {}), downloadEnabled: state === 'moved' ? [] : [ARCHIVE.id] }),
		});
		server.afterRequest(request => {
			if (request.method !== 'lishs.list' || state !== 'downloading') return;
			state = 'moving';
			server.emit('transfer.download:complete', { lishID: ARCHIVE.id });
			setTimeout(() => {
				state = 'moved';
				server.emit('lishs:finalize', { lishID: ARCHIVE.id, directory: '/data/finished/Archive' });
			}, 300);
		});
		const { code, out } = await server.run('download', ...args);
		expect(out).toContain('Archive (bbbb2222): moved to /data/finished/Archive');
		expect(out).toContain('Archive (bbbb2222): not downloading');
		expect(code).toBe(1);
	}, 20_000);

it('download watch fails when the finished data could not be moved to its place', async () => {
	moveAfterDownload({}, ['lishs:finalize:error', { lishID: ARCHIVE.id, error: 'IO_NOT_FOUND', errorDetail: '/data/finished is gone' }], ['lishs:move:status', { lishID: ARCHIVE.id, moving: false }]);
	const { code, out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): complete', 'Archive (bbbb2222): not moved to its place: IO_NOT_FOUND: /data/finished is gone']);
	expect(code).toBe(1);
});

it.skipIf(BINARY !== undefined)(
	'download watch goes on telling of the progress when the clock is set back',
	async () => {
		const dir = await mkdtemp(join(tmpdir(), 'libershare-clock-'));
		try {
			const preload = join(dir, 'clock.ts').replaceAll('\\', '/');
			await writeFile(preload, 'const { now } = Date;\nconst start = now();\nDate.now = () => (now() - start > 1500 ? now() - 3_600_000 : now());\n');
			server.answer({ 'events.subscribe': true, 'lishs.list': LIST });
			let [listens, sent] = [false, 0];
			server.afterRequest(({ method }) => {
				if (method === 'events.subscribe') listens = true;
			});
			const sending = setInterval(() => {
				if (!listens) return;
				if (++sent <= 20) server.emit('transfer.download:progress', { lishID: ARCHIVE.id, downloadedChunks: sent, totalChunks: 20, peers: 1, bytesPerSecond: 0 });
				else server.emit('lishs:remove', { lishID: ARCHIVE.id });
			}, 300);
			const { out } = await server.runWith({ env: { BUN_OPTIONS: `--preload=${preload}` } }, 'download', 'watch', ARCHIVE.id).finally(() => clearInterval(sending));
			expect(out.trimEnd().split('\n').length).toBeGreaterThan(4);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
	20_000
);

it('download watch says what to do when something is in the place of the data', async () => {
	moveAfterDownload({}, ['lishs:finalize:error', { lishID: ARCHIVE.id, error: 'LISH_ALREADY_EXISTS', errorDetail: 'EEXIST' }], ['lishs:move:status', { lishID: ARCHIVE.id, moving: false }]);
	const { code, out } = await server.run('download', 'watch');
	expect(out.trimEnd().split('\n').at(-1)).toBe(`Archive (bbbb2222): not moved to its place: LISH_ALREADY_EXISTS: EEXIST; move away what is in its place, then run "libershare-cli download resume ${ARCHIVE.id}"`);
	expect(code).toBe(1);
});

it('download watch tells of a move that ended before the tool could ask about it', async () => {
	let lists = 0;
	server.answer({ 'events.subscribe': true, 'lishs.list': () => (lists++ === 0 ? LIST : { ...LIST, items: [FILM, WHOLE, BROKEN] }) });
	const progress = { lishID: ARCHIVE.id, downloadedChunks: 20, totalChunks: 20, peers: 1, bytesPerSecond: 0 };
	emitAfterList(['transfer.download:complete', { lishID: ARCHIVE.id }], ['lishs:move:status', { lishID: ARCHIVE.id, moving: true }], ['transfer.download:progress', progress], ['lishs:finalize', { lishID: ARCHIVE.id, directory: '/data/finished/Archive' }], ['lishs:move:status', { lishID: ARCHIVE.id, moving: false }]);
	const { code, out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): complete', 'Archive (bbbb2222): moved to /data/finished/Archive']);
	expect(code).toBe(0);
});

it('download watch of a LISH that is all here and being moved waits for the move', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': { ...LIST, moving: [FILM.id] } });
	server.afterRequest(request => {
		if (request.method === 'lishs.list') setTimeout(() => server.emit('lishs:move:status', { lishID: FILM.id, moving: false }), 300);
	});
	const started = performance.now();
	const { code, out } = await server.run('download', 'watch', FILM.id);
	expect(performance.now() - started).toBeGreaterThan(300);
	expect(out.trim()).toBe('Film (aaaa1111): complete');
	expect(code).toBe(0);
});

it('download start --watch stays until the data is in its place', async () => {
	moveAfterDownload({ 'settings.list': SETTINGS, 'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/temp/Archive' } }, ['lishs:finalize', { lishID: ARCHIVE.id, directory: '/data/finished/Archive' }]);
	const { code, out } = await server.run('download', 'start', 'archive.lish', '--watch');
	expect(out.trimEnd().split('\n').slice(-2)).toEqual(['Archive (bbbb2222): complete', 'Archive (bbbb2222): moved to /data/finished/Archive']);
	expect(code).toBe(0);
});

it('download watch keeps reporting a download whose data is being moved elsewhere', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': { ...LIST, moving: [ARCHIVE.id] } });
	emitAfterList(['transfer.download:progress', { lishID: ARCHIVE.id, downloadedChunks: 15, totalChunks: 20, peers: 1, bytesPerSecond: 0 }], ['transfer.download:error', { lishID: ARCHIVE.id, error: 'DOWNLOAD_ERROR' }]);
	const { code, out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): 75%, 0 B/s, 1 peer', 'Archive (bbbb2222): error DOWNLOAD_ERROR']);
	expect(code).toBe(1);
});

it('download watch names a LISH without letting its name steer the terminal', async () => {
	server.answer({ 'events.subscribe': true, 'lishs.list': { ...LIST, items: [{ ...ARCHIVE, name: 'Arch\u001b[2Jive' }] } });
	emitAfterList(['transfer.download:error', { lishID: ARCHIVE.id, error: 'IO_NOT_FOUND', errorDetail: '/tmp/\u001b[31mx' }]);
	const { out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trim()).toBe('Arch\\x1b[2Jive (bbbb2222): error IO_NOT_FOUND: /tmp/\\x1b[31mx');
});

for (const [what, listed, name] of [
	['that is not in the list', false, 'ab\\x1b[2Jcd'],
	['that came into the list meanwhile', true, 'Archive (ab\\x1b[2Jcd)'],
] as const) {
	it(`download watch names a LISH ${what} without letting its ID steer the terminal`, async () => {
		const late = { ...ARCHIVE, id: 'ab\u001b[2Jcd-new' };
		let asked = 0;
		server.answer({ 'events.subscribe': true, 'lishs.list': () => (asked++ === 0 || !listed ? LIST : { ...LIST, items: [...LIST.items, late], downloadEnabled: [ARCHIVE.id, late.id] }) as never });
		emitAfterList(['transfer.download:enabled', { lishID: late.id }], ['transfer.download:complete', { lishID: ARCHIVE.id }], ['transfer.download:error', { lishID: late.id, error: 'DOWNLOAD_ERROR' }]);
		const { code, out } = await server.run('download', 'watch');
		expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): complete', `${name}: error DOWNLOAD_ERROR`]);
		expect(code).toBe(1);
	});
}

it('download start --watch ends with the reason when the backend downloads nothing', async () => {
	server.answer({ 'settings.list': SETTINGS, 'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/temp/Archive' }, 'lishs.list': { ...LIST, downloadEnabled: [] }, 'lishnets.infoAll': [] });
	const { code, out } = await server.run('download', 'start', 'archive.lish', '--watch');
	expect(out.trimEnd().split('\n').at(-1)).toBe('Archive (bbbb2222): not downloading: no network is joined; join one with "libershare-cli network enable" or "libershare-cli network import"');
	expect(code).toBe(1);
}, 20_000);

it('download start and resume say that no network is joined', async () => {
	server.answer({ 'settings.list': SETTINGS, 'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/temp/Archive' }, 'lishnets.infoAll': [], 'lishs.list': LIST, 'transfer.enableDownload': { success: false } });
	const started = await server.run('download', 'start', 'archive.lish');
	expect(started.err).toContain('waits for a network: no network is joined');
	expect(started.code).toBe(0);
	const resumed = await server.run('download', 'resume', ARCHIVE.id);
	expect(resumed.err).toContain('waits for a network: no network is joined');
	expect(resumed.code).toBe(1);
});

it('download watch keeps waiting for a download that runs without a word', async () => {
	server.answer({ 'lishs.list': LIST, 'transfer.getActiveTransfers': TRANSFERS });
	server.afterRequest(request => {
		if (request.method === 'lishs.list' && server.sent('lishs.list').length === 1) setTimeout(() => server.emit('transfer.download:complete', { lishID: ARCHIVE.id }), 7_500);
	});
	const { code, out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trim()).toBe('Archive (bbbb2222): complete');
	expect(code).toBe(0);
}, 20_000);

for (const asJSON of [false, true]) {
	it(`download watch says once that a download waits for peers when the backend said so before${asJSON ? ', with --json' : ''}`, async () => {
		server.answer({ 'lishs.list': LIST, 'transfer.getActiveTransfers': [{ lishID: ARCHIVE.id, type: 'downloading', peers: 0, bytesPerSecond: 0 }] });
		server.afterRequest(request => {
			if (request.method === 'lishs.list' && server.sent('lishs.list').length === 1) setTimeout(() => server.emit('transfer.download:complete', { lishID: ARCHIVE.id }), 12_000);
		});
		const { code, out } = await server.run('download', 'watch', ARCHIVE.id, ...(asJSON ? ['--json'] : []));
		const lines = out.trimEnd().split('\n');
		expect(lines).toHaveLength(2);
		if (asJSON) expect(JSON.parse(lines[0]!)).toEqual({ event: 'transfer.download:progress', data: { lishID: ARCHIVE.id, downloadedChunks: ARCHIVE.verifiedChunks, totalChunks: ARCHIVE.totalChunks, peers: 0, bytesPerSecond: 0 } });
		else expect(lines[0]).toContain('waiting for peers');
		expect(code).toBe(0);
	}, 25_000);
}

it('download watch says that a download waits for peers after a report that it was turned on', async () => {
	server.answer({ 'lishs.list': LIST, 'transfer.getActiveTransfers': [{ lishID: ARCHIVE.id, type: 'downloading', peers: 0, bytesPerSecond: 0 }] });
	server.afterRequest(request => {
		if (request.method !== 'lishs.list' || server.sent('lishs.list').length !== 1) return;
		setTimeout(() => server.emit('transfer.download:enabled', { lishID: ARCHIVE.id }), 100);
		setTimeout(() => server.emit('transfer.download:complete', { lishID: ARCHIVE.id }), 6_000);
	});
	const { out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out).toContain('waiting for peers');
}, 20_000);

it('download watch does not call data in the temporary directory finished', async () => {
	server.answer({ 'lishs.get': { id: FILM.id, directory: '/data/temp/Film', finalDirectory: '/data/finished/Film' }, 'lishs.list': LIST });
	emitAfterList(['lishs:move:status', { lishID: FILM.id, moving: true }]);
	const left = await server.run('download', 'watch', FILM.id);
	expect(left.out.trim()).toBe('Film (aaaa1111): complete, but still in the temporary directory');
	expect(left.code).toBe(1);
}, 20_000);

it('download start --watch follows every LISH of a file that holds several', async () => {
	const second = { ...ARCHIVE, id: 'cccc4444-0000-4000-8000-000000000004', name: 'Second' };
	server.answer({
		'settings.list': SETTINGS,
		'lishs.list': { ...LIST, items: [ARCHIVE, second], downloadEnabled: [ARCHIVE.id, second.id] },
		'lishs.importFromFile': { lishID: second.id, directory: '/data/temp/Second', lishIDs: [ARCHIVE.id, second.id] },
	});
	emitAfterList(['transfer.download:complete', { lishID: second.id }], ['transfer.download:error', { lishID: ARCHIVE.id, error: 'DOWNLOAD_ERROR' }]);
	const { code, out } = await server.run('download', 'start', 'both.lishs', '--watch');
	expect(out).toContain(ARCHIVE.id);
	expect(out).toContain('Second (cccc4444): complete');
	expect(out).toContain('Archive (bbbb2222): error DOWNLOAD_ERROR');
	expect(code).toBe(1);
});

it.skipIf(process.platform === 'win32')(
	'download watch ends once nobody reads its output, and not as if the download were whole',
	async () => {
		server.answer({ 'lishs.list': LIST, 'transfer.getActiveTransfers': TRANSFERS });
		let chunks = 0;
		const timer = setInterval(() => server.emit('transfer.download:error', { lishID: 'other', chunks: chunks++ }), 100);
		const progress = setInterval(() => server.emit('transfer.download:retrying', { lishID: ARCHIVE.id, errorCode: 'IO_ERROR', retryCount: chunks, maxRetries: 3 }), 200);
		try {
			const tool = [process.execPath, join(import.meta.dir, '..', 'libershare-cli.ts'), '--url', server.url, 'download', 'watch', ARCHIVE.id].map(word => `'${word}'`).join(' ');
			const started = performance.now();
			const proc = Bun.spawn(['sh', '-c', `{ ${tool}; echo "ended with $?" >&2; } | head -n 1`], { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
			expect(await new Response(proc.stdout).text()).toContain('retrying after IO_ERROR');
			expect((await new Response(proc.stderr).text()).trim()).toBe('ended with 141');
			await proc.exited;
			expect(performance.now() - started).toBeLessThan(6_000);
		} finally {
			clearInterval(timer);
			clearInterval(progress);
		}
	},
	20_000
);

it('download start names the LISHs the backend says it added, and reads the source once', async () => {
	server.answer({
		'settings.list': SETTINGS,
		'lishs.importFromURL': () => {
			// Another client adds a LISH meanwhile.
			for (const id of [ARCHIVE.id, FILM.id, BROKEN.id]) server.emit('lishs:add', { id });
			return { lishID: BROKEN.id, directory: '/data/temp/Broken', lishIDs: [ARCHIVE.id, BROKEN.id] };
		},
	});
	const { out } = await server.run('download', 'start', 'https://example.com/once', '--json');
	expect(JSON.parse(out).lishIDs).toEqual([ARCHIVE.id, BROKEN.id]);
	expect(server.requests.map(request => request.method).filter(method => method.startsWith('lishs.parse'))).toEqual([]);
});

/** A backend whose finished download waits for its move: in its temporary directory, and not in the list of moves. */
function waitWithMove(then: (request: { method: string }, lists: number) => void): void {
	let lists = 0;
	server.answer({ 'lishs.list': () => (lists++ === 0 ? LIST : { ...LIST, items: [FILM, WHOLE, BROKEN] }), 'lishs.get': { id: ARCHIVE.id, directory: '/data/temp/Archive', finalDirectory: '/data/finished/Archive' } });
	server.afterRequest(request => {
		if (request.method === 'lishs.list' && lists === 1) server.emit('transfer.download:complete', { lishID: ARCHIVE.id });
		then(request, lists);
	});
}

it('download watch waits for a move that starts only after the download was reported complete', async () => {
	waitWithMove(({ method }) => {
		if (method === 'lishs.get') setTimeout(() => server.emit('lishs:finalize', { lishID: ARCHIVE.id, directory: '/data/finished/Archive' }), 300);
	});
	const { code, out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): complete', 'Archive (bbbb2222): moved to /data/finished/Archive']);
	expect(code).toBe(0);
});

it('download watch follows the download of a LISH that replaced the one it waited to see moved', async () => {
	let asked = 0;
	waitWithMove(({ method }) => {
		if (method !== 'lishs.get') return;
		if (++asked === 1) server.emit('lishs:move:status', { lishID: ARCHIVE.id, moving: false });
		else server.emit('transfer.download:error', { lishID: ARCHIVE.id, error: 'IO_NOT_FOUND' });
	});
	const { code, out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trimEnd().split('\n').at(-1)).toBe('Archive (bbbb2222): error IO_NOT_FOUND');
	expect(code).toBe(1);
});

it('download resume during a verification says whether the download goes on after it', async () => {
	const refused = { 'transfer.enableDownload': { success: false } };
	for (const busy of [{ verifying: ARCHIVE.id }, { pendingVerification: [ARCHIVE.id] }]) {
		server.answer({ ...refused, 'lishs.list': { ...LIST, ...busy } });
		const on = await server.run('download', 'resume', ARCHIVE.id);
		expect(on.out.trim()).toBe(`The download is on and goes on once the data are verified: ${ARCHIVE.id}`);
		expect(on.code).toBe(0);
		server.answer({ ...refused, 'lishs.list': { ...LIST, ...busy, downloadEnabled: [] } });
		const off = await server.run('download', 'resume', ARCHIVE.id);
		expect(off.err).toContain(`${ARCHIVE.id} is being verified; repeat the command`);
		expect(off.code).toBe(1);
	}
});

for (const [where, networks, answer, reason] of [
	['with no network', [], {}, 'no network is joined'],
	['with only another network joined', [{ networkID: 'other', name: 'Other', enabled: true, joined: true }], { waitsForNetwork: true }, 'the network it was started in is not joined'],
] as const) {
	for (const slow of [false, true]) {
		it(`download resume --overwrite ${where} says so of data in the temporary directory a ${slow ? 'slow' : 'quick'} verification found damaged`, async () => {
			let asked = 0;
			let lists = 0;
			const damaged = { ...FILM, verifiedChunks: FILM.totalChunks - 1 };
			server.answer({
				'lishs.get': { ...FILM, directory: '/data/temp/Film', finalDirectory: '/data/finished/Film' },
				'lishs.list': () => (asked === 0 ? { ...LIST, items: [FILM] } : { ...LIST, items: [damaged], downloadEnabled: [], verifying: slow && ++lists < 3 ? FILM.id : null }),
				'transfer.getActiveTransfers': [],
				'transfer.enableDownload': () => ({ success: ++asked === 1, ...answer }),
				'lishnets.infoAll': [...networks],
			});
			const resumed = await server.run('download', 'resume', FILM.id, '--overwrite');
			expect(resumed.err).toContain(`waits for a network: ${reason}`);
			expect(resumed.err).not.toContain('is complete');
			expect(resumed.code).toBe(1);
		});
	}
}

it('download resume moves whole data that wait in the temporary directory', async () => {
	const waiting = { 'lishs.get': { ...FILM, directory: '/data/temp/Film', finalDirectory: '/data/finished/Film' }, 'transfer.enableDownload': { success: true } };
	let lists = 0;
	server.answer({ ...waiting, 'lishs.list': () => (lists++ === 0 ? LIST : { ...LIST, moving: [FILM.id] }) });
	const { code, out, err } = await server.run('download', 'resume', FILM.id);
	expect(err).toBe('');
	expect(out.trim()).toBe(`The data are being moved to their place; "libershare-cli download watch ${FILM.id}" shows how it ends`);
	expect(code).toBe(0);
	lists = 0;
	const taken = { ...FILM, errorCode: 'LISH_ALREADY_EXISTS', errorDetail: 'EEXIST' };
	server.answer({ ...waiting, 'lishs.list': () => (++lists === 2 ? { ...LIST, moving: [FILM.id] } : { ...LIST, items: [taken] }) });
	const refused = await server.run('download', 'resume', FILM.id);
	expect(refused.err).toContain(`The backend did not resume the download of ${FILM.id}: error LISH_ALREADY_EXISTS`);
	expect(refused.code).toBe(1);
	server.answer({ ...waiting, 'lishs.list': LIST });
	const left = await server.run('download', 'resume', FILM.id);
	expect(left.err.trim()).toBe(`Error: ${FILM.id} is complete, but still in the temporary directory: the backend did not move it`);
	expect(left.code).toBe(1);
});

it('download resume tells of the move of data that only the verification found whole', async () => {
	let [listed, asked] = [0, 0];
	server.answer({
		'lishs.get': { ...ARCHIVE, directory: '/data/temp/Archive', finalDirectory: '/data/finished/Archive' },
		'lishs.list': () => (++listed < 4 ? { ...LIST, items: [ARCHIVE], uploadEnabled: [], downloadEnabled: [ARCHIVE.id], verifying: ARCHIVE.id } : { ...LIST, items: [WHOLE], uploadEnabled: [], downloadEnabled: [ARCHIVE.id], moving: [ARCHIVE.id] }) as never,
		'transfer.getActiveTransfers': [],
		'transfer.enableDownload': () => ({ success: ++asked === 1 }),
		'lishnets.infoAll': [],
	});
	const { code, out, err } = await server.run('download', 'resume', ARCHIVE.id);
	expect(err.trim()).toBe(`Verifying the data first: ${ARCHIVE.id}`);
	expect(out.trim()).toBe(`The data are being moved to their place; "libershare-cli download watch ${ARCHIVE.id}" shows how it ends`);
	expect(code).toBe(0);
});

for (const found of ['before the resume', 'by the verification'] as const) {
	it(`download resume without a network succeeds for data found whole ${found} whose move is over soon`, async () => {
		let [listed, asked, moves] = [0, 0, 0];
		const quiet = { ...LIST, uploadEnabled: [], downloadEnabled: [ARCHIVE.id] };
		server.answer({
			'lishs.get': () => ({ ...ARCHIVE, directory: moves < 2 ? '/data/temp/Archive' : '/data/finished/Archive', ...(moves < 2 ? { finalDirectory: '/data/finished/Archive' } : {}) }),
			'lishs.list': () => {
				listed++;
				if (found === 'by the verification' && listed < 4) return { ...quiet, items: [ARCHIVE], verifying: ARCHIVE.id } as never;
				if (asked === 0) return { ...quiet, items: [WHOLE] } as never;
				return { ...quiet, items: [WHOLE], moving: moves++ < 2 ? [ARCHIVE.id] : [] } as never;
			},
			'transfer.getActiveTransfers': [],
			'transfer.enableDownload': () => ({ success: ++asked === 1 || moves > 2 }),
			'lishnets.infoAll': [],
		});
		const { code, out, err } = await server.run('download', 'resume', ARCHIVE.id);
		expect(err.replace(`Verifying the data first: ${ARCHIVE.id}`, '').trim()).toBe('');
		expect(out).toContain(ARCHIVE.id);
		expect(code).toBe(0);
	});
}

for (const joined of [true, false]) {
	for (const [what, whole, moves, end] of [
		['whole data that are being moved', true, Infinity, 'being moved to their place'],
		['whole data whose move is over soon', true, 3, 'Download resumed'],
		['data that are being moved elsewhere', false, Infinity, 'is being moved; repeat the command once that is over'],
		['data whose move elsewhere is over soon', false, 3, joined ? 'Download resumed' : 'waits for a network: no network is joined'],
		['data whose move elsewhere ends right after the first look', false, 1, joined ? 'Download resumed' : 'waits for a network: no network is joined'],
	] as const) {
		it(`download resume of a paused download with ${what} does not call it paused meanwhile${joined ? '' : ', without a network'}`, async () => {
			let [listed, paused] = [0, true];
			const isMoving = (): boolean => listed < moves;
			server.answer({
				'lishs.get': () => ({ ...ARCHIVE, directory: '/data/temp/Archive', ...(whole && isMoving() ? { finalDirectory: '/data/finished/Archive' } : {}) }),
				'lishs.list': () => {
					const moving = isMoving() ? [ARCHIVE.id] : [];
					listed++;
					return { ...LIST, items: [whole ? WHOLE : ARCHIVE], uploadEnabled: [], downloadEnabled: paused ? [] : [ARCHIVE.id], moving } as never;
				},
				'transfer.getActiveTransfers': () => (whole || paused || !joined ? [] : TRANSFERS),
				// The backend puts the pause back that a resume during a move finds.
				'transfer.enableDownload': ({ unlessPaused }: Record<string, unknown>) => {
					if (paused && unlessPaused) return { success: false, paused: true };
					// The last list that told of the move was asked for before it ended.
					if (listed <= moves) return { success: false };
					paused = false;
					return { success: whole || joined };
				},
				'lishnets.infoAll': joined ? [{ networkID: 'n1', name: 'Home', enabled: true, joined: true }] : [],
			});
			const { code, out, err } = await server.run('download', 'resume', ARCHIVE.id);
			expect(out + err).toContain(end);
			expect(err).not.toContain('paused');
			expect(code).toBe(whole || end === 'Download resumed' ? 0 : 1);
		}, 20_000);
	}
}

it('download resume --overwrite asks for the verification again that a move refused', async () => {
	let listed = 0;
	server.answer({
		'lishs.list': () => ({ ...LIST, items: [{ ...ARCHIVE, diskFault: 'changed' }], uploadEnabled: [], downloadEnabled: [], moving: listed++ < 2 ? [ARCHIVE.id] : [] }) as never,
		'transfer.enableDownload': () => ({ success: listed > 2 }),
		'transfer.getActiveTransfers': () => (listed > 2 ? TRANSFERS : []),
		'lishnets.infoAll': [{ networkID: 'n1', name: 'Home', enabled: true, joined: true }],
	});
	expect((await server.run('download', 'resume', ARCHIVE.id, '--overwrite')).code).toBe(0);
	expect(server.sent('transfer.enableDownload').map(({ params }) => params)).toEqual([
		{ lishID: ARCHIVE.id, verify: true },
		{ lishID: ARCHIVE.id, verify: true },
	]);
});

for (const during of ['move', 'verification'] as const) {
	it(`download resume says that the LISH was deleted during the ${during} of its data`, async () => {
		let [listed, asked] = [0, 0];
		const quiet = { ...LIST, uploadEnabled: [], downloadEnabled: [ARCHIVE.id] };
		server.answer({
			'lishs.get': { ...ARCHIVE, directory: '/data/temp/Archive', finalDirectory: '/data/finished/Archive' },
			'lishs.list': () => {
				listed++;
				if (asked > 0 && listed > 5) return { ...quiet, items: [], downloadEnabled: [] } as never;
				if (during === 'verification') return { ...quiet, items: [ARCHIVE], verifying: ARCHIVE.id } as never;
				return { ...quiet, items: [WHOLE], moving: asked > 0 ? [ARCHIVE.id] : [] } as never;
			},
			'transfer.getActiveTransfers': [],
			'transfer.enableDownload': () => ({ success: ++asked === 1 }),
			'lishnets.infoAll': during === 'verification' ? [] : [{ networkID: 'n1', name: 'Home', enabled: true, joined: true }],
		});
		const { code, out, err } = await server.run('download', 'resume', ARCHIVE.id);
		expect(err.trimEnd().split('\n').at(-1)).toBe(`Error: ${ARCHIVE.id} was deleted before its download went on`);
		expect(out).toBe('');
		expect(code).toBe(1);
	});
}

it('download watch and start --watch fail for a complete LISH that is deleted while they ask where its data is', async () => {
	for (const args of [
		['watch', FILM.id],
		['start', 'film.lish', '--watch'],
	]) {
		server.answer({
			'settings.list': SETTINGS,
			'lishs.importFromFile': { lishID: FILM.id, directory: '/data/finished/Film' },
			'lishs.list': LIST,
			'lishs.get': () => {
				server.emit('lishs:remove', { lishID: FILM.id });
				return null;
			},
		});
		const { code, out } = await server.run('download', ...args);
		expect(out.trimEnd().split('\n').at(-1)).toBe('Film (aaaa1111): deleted');
		expect(out).not.toContain('complete');
		expect(code).toBe(1);
	}
});

it('download watch fails for a followed LISH whose deletion is found by the check of the state', async () => {
	const whole = { ...ARCHIVE, verifiedChunks: ARCHIVE.totalChunks };
	let lists = 0;
	server.answer({ 'lishs.list': () => (lists++ === 0 ? LIST : { ...LIST, items: [whole] }), 'lishs.get': null });
	const { code, out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trim()).toBe('Archive (bbbb2222): deleted');
	expect(code).toBe(1);
}, 20_000);

it('download watch fails for a LISH that is deleted right after its download is complete', async () => {
	for (const extra of [[], ['--json']]) {
		let lists = 0;
		server.answer({ 'lishs.list': () => (lists++ === 0 ? LIST : { ...LIST, items: [FILM] }) });
		emitAfterList(['transfer.download:complete', { lishID: ARCHIVE.id }]);
		const { code, out } = await server.run('download', 'watch', ARCHIVE.id, ...extra);
		const last = out.trimEnd().split('\n').at(-1)!;
		if (extra.length > 0) expect(JSON.parse(last)).toEqual({ event: 'stopped', data: { lishID: ARCHIVE.id, reason: 'deleted' } });
		else expect(last).toBe('Archive (bbbb2222): deleted');
		expect(code).toBe(1);
	}
});

for (const json of [false, true]) {
	it(`download watch fails when what downloads is deleted before the tool has the list${json ? ' (--json)' : ''}`, async () => {
		let deleted = false;
		server.answer({
			'lishs.list': () => ({ ...LIST, items: [FILM], downloadEnabled: [] }),
			'transfer.getActiveTransfers': () => (deleted ? [] : TRANSFERS),
		});
		server.afterRequest(request => {
			if (request.method !== 'transfer.getActiveTransfers' || deleted) return;
			deleted = true;
			server.emit('lishs:remove', { lishID: ARCHIVE.id });
		});
		const { code, out } = await server.run('download', 'watch', ...(json ? ['--json'] : []));
		if (json) expect(JSON.parse(out)).toEqual({ event: 'stopped', data: { lishID: ARCHIVE.id, reason: 'deleted' } });
		else expect(out.trim()).toBe('bbbb2222: deleted');
		expect(code).toBe(1);
	});
}

it('download watch keeps the token out of the name of a complete LISH', async () => {
	const token = 'secret-token-5f3a91';
	server.answer({ 'lishs.list': { ...LIST, items: [{ ...FILM, name: `copy of ${token}` }] } });
	const { code, out } = await server.runWith({ env: { LISH_TOKEN: token } }, 'download', 'watch', FILM.id);
	expect(out).toContain('complete');
	expect(out).not.toContain(token);
	expect(code).toBe(0);
});

/** The archive with all its data here. */
const WHOLE = { ...ARCHIVE, verifiedChunks: ARCHIVE.totalChunks };

it('download watch does not take the end of a move for success when the LISH was added again elsewhere, without its data', async () => {
	let moved = false;
	server.answer({
		'lishs.list': () => ({ ...LIST, items: [moved ? { ...ARCHIVE, verifiedChunks: 0 } : WHOLE], moving: moved ? [] : [ARCHIVE.id], downloadEnabled: [] }),
		'lishs.get': () => (moved ? { ...ARCHIVE, verifiedChunks: 0, directory: '/data/other/Archive' } : { ...WHOLE, directory: '/data/temp/Archive', finalDirectory: '/data/finished/Archive' }),
	});
	server.afterRequest(request => {
		if (request.method !== 'lishs.list' || moved) return;
		setTimeout(() => {
			moved = true;
			server.emit('lishs:move:status', { lishID: ARCHIVE.id, moving: false });
		}, 300);
	});
	const { code, out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trimEnd().split('\n').at(-1)).toContain('Archive (bbbb2222): not downloading; resume it with');
	expect(code).toBe(1);
}, 20_000);

it('download watch does not take a complete report for success when the place lacks the data', async () => {
	server.answer({ 'lishs.list': { ...LIST, downloadEnabled: [ARCHIVE.id] }, 'lishs.get': { ...ARCHIVE, directory: '/data/other/Archive' } });
	emitAfterList(['transfer.download:complete', { lishID: ARCHIVE.id }]);
	const { code } = await server.run('download', 'watch', ARCHIVE.id);
	expect(code).toBe(1);
}, 20_000);

/** A backend whose LISH has all its data, but still lacks an empty file that its download creates. */
function createsEmptyFile(...end: [string, object]): void {
	let running = true;
	let lists = 0;
	const failed = end[0].endsWith(':error');
	server.answer({
		'settings.list': SETTINGS,
		'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/finished/Archive' },
		'lishs.list': () => (lists++, { ...LIST, items: [!running && failed ? { ...WHOLE, errorCode: 'DIRECTORY_ACCESS_DENIED' } : WHOLE] }),
		'transfer.getActiveTransfers': () => (running ? [{ lishID: ARCHIVE.id, type: 'downloading', peers: 0, bytesPerSecond: 0 }] : []),
	});
	server.afterRequest(request => {
		if (request.method !== 'lishs.list' || lists !== 1) return;
		server.emit('transfer.download:enabled', { lishID: ARCHIVE.id });
		setTimeout(() => {
			running = false;
			server.emit(...end);
		}, 500);
	});
}

for (const args of [
	['watch', ARCHIVE.id],
	['start', 'archive.lish', '--overwrite', '--watch'],
]) {
	it(`download ${args[0]} waits for a missing empty file and fails when it cannot be created`, async () => {
		createsEmptyFile('transfer.download:error', { lishID: ARCHIVE.id, error: 'DIRECTORY_ACCESS_DENIED', errorDetail: '/data/finished/Archive' });
		const { code, out } = await server.run('download', ...args);
		expect(out).not.toContain('(bbbb2222): complete');
		expect(out.trimEnd().split('\n').at(-1)).toBe('Archive (bbbb2222): error DIRECTORY_ACCESS_DENIED: /data/finished/Archive');
		expect(code).toBe(1);
	});

	it(`download ${args[0]} tells of a LISH that lacked only an empty file once it is created`, async () => {
		createsEmptyFile('transfer.download:complete', { lishID: ARCHIVE.id });
		const { code, out } = await server.run('download', ...args);
		expect(out.trimEnd().split('\n').at(-1)).toBe('Archive (bbbb2222): complete');
		expect(out.match(/: complete/g)).toHaveLength(1);
		expect(code).toBe(0);
	});
}

it('download watch waits for the check of whole data whose download was turned on', async () => {
	let checking = true;
	server.answer({ 'lishs.list': () => ({ ...LIST, items: [WHOLE], ...(checking ? { pendingVerification: [ARCHIVE.id] } : {}) }) });
	let first = true;
	server.afterRequest(request => {
		if (request.method !== 'lishs.list' || !first) return;
		first = false;
		server.emit('transfer.download:enabled', { lishID: ARCHIVE.id });
		setTimeout(() => {
			checking = false;
			server.emit('transfer.download:error', { lishID: ARCHIVE.id, error: 'DOWNLOAD_ERROR' });
		}, 500);
	});
	const { code, out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out).not.toContain('complete');
	expect(code).toBe(1);
});

it('download resume of a LISH with all its data says when something is still checked or created', async () => {
	const resumed = { 'transfer.enableDownload': { success: true } };
	server.answer({ ...resumed, 'lishs.list': { ...LIST, items: [WHOLE], verifying: ARCHIVE.id } });
	expect((await server.run('download', 'resume', ARCHIVE.id)).out.trim()).toBe(`The download is on and goes on once the data are verified: ${ARCHIVE.id}`);
	server.answer({ ...resumed, 'lishs.list': { ...LIST, items: [WHOLE] }, 'transfer.getActiveTransfers': TRANSFERS });
	expect((await server.run('download', 'resume', ARCHIVE.id)).out.trim()).toBe(`Download resumed: ${ARCHIVE.id}`);
	server.answer({ ...resumed, 'lishs.list': { ...LIST, items: [WHOLE] } });
	expect((await server.run('download', 'resume', ARCHIVE.id)).out.trim()).toBe(`Nothing to download, the LISH is complete: ${ARCHIVE.id}`);
});

for (const [what, state, code] of [
	['is still checked for its download', { pendingVerification: [ARCHIVE.id], downloadEnabled: [ARCHIVE.id] }, 0],
	['is still checked for a download that waits for its network', { verifying: ARCHIVE.id, downloadEnabled: [], waitingForNetwork: [ARCHIVE.id] }, 0],
	['would be downloaded again if they were deleted', { downloadEnabled: [ARCHIVE.id] }, 0],
	['is checked without a download', { verifying: ARCHIVE.id, downloadEnabled: [] }, 1],
	['is moved to its place', { moving: [ARCHIVE.id], downloadEnabled: [ARCHIVE.id] }, 0],
	['is moved while its download is off', { moving: [ARCHIVE.id], downloadEnabled: [] }, 1],
] as const) {
	it(`download pause ${code === 0 ? 'pauses' : 'refuses'} a LISH with all its data that ${what}`, async () => {
		server.answer({ 'transfer.disableDownload': { success: true }, 'lishs.list': { ...LIST, items: [WHOLE], ...state } });
		const paused = await server.run('download', 'pause', ARCHIVE.id);
		expect(server.sent('transfer.disableDownload')).toHaveLength(code === 0 ? 1 : 0);
		expect(paused.code).toBe(code);
		if (code === 0) expect(paused.out.trim()).toBe(`Download paused: ${ARCHIVE.id}${'moving' in state ? '; the move of its data goes on' : ''}`);
		if (!('moving' in state)) expect((await server.run('download', 'list')).out.includes(ARCHIVE.id)).toBe('verifying' in state ? code === 0 : 'pendingVerification' in state);
	});
}

it('download watch without a LISH follows one that lacks only an empty file', async () => {
	createsEmptyFile('transfer.download:error', { lishID: ARCHIVE.id, error: 'DIRECTORY_ACCESS_DENIED' });
	const { code, out } = await server.run('download', 'watch');
	expect(out).not.toContain('Nothing is downloading.');
	expect(out.trimEnd().split('\n').at(-1)).toBe('Archive (bbbb2222): error DIRECTORY_ACCESS_DENIED');
	expect(code).toBe(1);
});

it('download watch without a LISH follows whole data that are checked for a download', async () => {
	let checking = true;
	server.answer({ 'lishs.list': () => ({ ...LIST, items: [WHOLE], ...(checking ? { verifying: ARCHIVE.id } : {}) }) });
	let first = true;
	server.afterRequest(request => {
		if (request.method !== 'lishs.list' || !first) return;
		first = false;
		setTimeout(() => {
			checking = false;
			server.emit('transfer.download:error', { lishID: ARCHIVE.id, error: 'DOWNLOAD_ERROR' });
		}, 300);
	});
	const { code, out } = await server.run('download', 'watch');
	expect(out.trim()).toBe('Archive (bbbb2222): error DOWNLOAD_ERROR');
	expect(code).toBe(1);
});

for (const [when, first] of [
	['turned on', 'transfer.download:enabled'],
	['complete', 'transfer.download:complete'],
	['moved', 'lishs:move:status'],
] as const) {
	it(`download watch reads a failure that came while it asked about a download just ${when}`, async () => {
		const moves = first === 'lishs:move:status';
		let failing = false;
		server.answer({
			'lishs.list': () => ({ ...LIST, items: [moves || failing ? WHOLE : ARCHIVE], downloadEnabled: [ARCHIVE.id], ...(moves && !failing ? { moving: [ARCHIVE.id] } : {}) }),
			// Sent before the answer, so the tool has it when it learns where the data is.
			'lishs.get': (params: Record<string, unknown>) => {
				if (failing) server.emit('transfer.download:error', { lishID: ARCHIVE.id, error: 'DOWNLOAD_ERROR' });
				return { id: params['lishID'], directory: '/data/finished/Archive', fileCount: 1, directoryCount: 0, verifiedChunks: 1, totalChunks: 1 };
			},
		});
		server.afterRequest(request => {
			if (request.method !== 'lishs.list' || failing) return;
			failing = true;
			server.emit(first, { lishID: ARCHIVE.id, ...(moves ? { moving: false } : {}) });
		});
		const { code, out } = await server.run('download', 'watch', ARCHIVE.id);
		expect(out.trimEnd().split('\n').at(-1)).toBe('Archive (bbbb2222): error DOWNLOAD_ERROR');
		expect(code).toBe(1);
	});
}

for (const args of [
	['watch', ARCHIVE.id],
	['start', 'archive.lish', '--watch'],
]) {
	it(`download ${args[0]} of whole data reads a failure that came while it asked where they are`, async () => {
		server.answer({
			'settings.list': SETTINGS,
			'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/finished/Archive' },
			'lishs.list': { ...LIST, items: [WHOLE] },
			'lishs.get': (params: Record<string, unknown>) => {
				server.emit('transfer.download:error', { lishID: ARCHIVE.id, error: 'DOWNLOAD_ERROR' });
				return { id: params['lishID'], directory: '/data/finished/Archive', fileCount: 1, directoryCount: 0, verifiedChunks: 1, totalChunks: 1 };
			},
		});
		const { code, out } = await server.run('download', ...args);
		expect(out).not.toContain(': complete');
		expect(out.trimEnd().split('\n').at(-1)).toBe('Archive (bbbb2222): error DOWNLOAD_ERROR');
		expect(code).toBe(1);
	});
}

it('download watch reads a failure that came while the check of the state asked where the data is', async () => {
	let asked = 0;
	server.answer({
		'lishs.list': () => ({ ...LIST, items: [asked++ === 0 ? ARCHIVE : WHOLE], downloadEnabled: [ARCHIVE.id] }),
		'lishs.get': (params: Record<string, unknown>) => {
			server.emit('transfer.download:error', { lishID: ARCHIVE.id, error: 'DOWNLOAD_ERROR' });
			return { id: params['lishID'], directory: '/data/finished/Archive', fileCount: 1, directoryCount: 0, verifiedChunks: 1, totalChunks: 1 };
		},
	});
	const { code, out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trim()).toBe('Archive (bbbb2222): error DOWNLOAD_ERROR');
	expect(code).toBe(1);
}, 20_000);

/** Follow everything while ARCHIVE downloads; FILM, which has all its data, is what `film` says until it fails. */
async function filmFails(film: object, event: string, archiveEndsFirst: boolean): Promise<{ code: number; out: string }> {
	let lists = 0;
	let filmWorks = true;
	let archiveDone = false;
	server.answer({
		'lishs.list': () => (lists++, { ...LIST, items: [FILM, archiveDone ? WHOLE : ARCHIVE], downloadEnabled: [ARCHIVE.id, FILM.id], ...(lists > 1 && filmWorks ? film : {}) }),
	});
	const failFilm = (): void => {
		filmWorks = false;
		server.emit(event, { lishID: FILM.id, error: 'IO_NOT_FOUND' });
	};
	const endArchive = (): void => {
		archiveDone = true;
		server.emit('transfer.download:complete', { lishID: ARCHIVE.id });
	};
	server.afterRequest(request => {
		if (request.method !== 'lishs.list' || lists !== 1) return;
		if (archiveEndsFirst) {
			endArchive();
			setTimeout(failFilm, 500);
		} else {
			failFilm();
			setTimeout(endArchive, 100);
		}
	});
	return await server.run('download', 'watch');
}

for (const [what, film, event] of [
	['checked', { verifying: FILM.id }, 'transfer.download:error'],
	['moved', { moving: [FILM.id] }, 'lishs:finalize:error'],
] as const) {
	for (const archiveEndsFirst of [false, true]) {
		it(`download watch fails when whole data that began to be ${what} meanwhile fail ${archiveEndsFirst ? 'after' : 'before'} the others end`, async () => {
			const { code, out } = await filmFails(film, event, archiveEndsFirst);
			expect(out).toContain('Archive (bbbb2222): complete');
			expect(out).toContain('IO_NOT_FOUND');
			expect(out.match(/IO_NOT_FOUND/g)).toHaveLength(1);
			expect(code).toBe(1);
		});
	}
}

for (const event of ['transfer.download:error', 'lishs:finalize:error']) {
	it(`download watch counts a failure that came before the first answer about the state (${event})`, async () => {
		server.answer({
			'lishs.list': { ...LIST, items: [FILM] },
			'transfer.getActiveTransfers': () => {
				if (server.sent('transfer.getActiveTransfers').length === 1) server.emit(event, { lishID: FILM.id, error: 'IO_NOT_FOUND' });
				return [];
			},
		});
		const { code, out } = await server.run('download', 'watch');
		expect(out).toContain('IO_NOT_FOUND');
		expect(out).not.toContain('Nothing is downloading.');
		expect(code).toBe(1);
	});
}

for (const [what, transfers, event] of [
	['shows as running only later', [{ lishID: FILM.id, type: 'allocating', peers: 0, bytesPerSecond: 0 }], undefined],
	['is reported before it shows as running', [], ['transfer.download:progress', { lishID: FILM.id, filePath: '__allocating__', fileDownloadedChunks: 0 }]],
] as const) {
	it(`download watch does not say that nothing downloads while a missing folder begins to be created (${what})`, async () => {
		let asked = 0;
		let failed = false;
		server.answer({
			'lishs.list': { ...LIST, items: [FILM], downloadEnabled: [FILM.id] },
			'transfer.getActiveTransfers': () => (asked++ === 0 || failed ? [] : event ? [{ lishID: FILM.id, type: 'allocating', peers: 0, bytesPerSecond: 0 }] : transfers) as never,
		});
		let lists = 0;
		server.afterRequest(request => {
			if (request.method !== 'lishs.list' || lists++ !== 0) return;
			if (event) server.emit(event[0], event[1]);
			setTimeout(() => {
				failed = true;
				server.emit('transfer.download:error', { lishID: FILM.id, error: 'DIRECTORY_ACCESS_DENIED' });
			}, 300);
		});
		const { code, out } = await server.run('download', 'watch');
		expect(out).toContain('Film (aaaa1111): error DIRECTORY_ACCESS_DENIED');
		expect(out).not.toContain('Nothing is downloading.');
		expect(code).toBe(1);
	});
}

it('download watch follows a LISH again that is checked once more after its download ended', async () => {
	let archiveDone = false;
	let filmDone = false;
	let filmFailed = false;
	const film = { ...FILM, verifiedChunks: 8 };
	server.answer({
		'lishs.get': (params: Record<string, unknown>) => ({ id: params['lishID'], directory: '/data/finished', fileCount: 1, directoryCount: 0, verifiedChunks: 1, totalChunks: 1 }),
		'lishs.list': () => ({ ...LIST, items: [filmDone ? FILM : film, archiveDone ? WHOLE : ARCHIVE], downloadEnabled: [ARCHIVE.id, FILM.id], verifying: archiveDone && !filmFailed ? FILM.id : null }),
	});
	let lists = 0;
	server.afterRequest(request => {
		if (request.method !== 'lishs.list' || lists++ !== 0) return;
		filmDone = true;
		server.emit('transfer.download:complete', { lishID: FILM.id });
		setTimeout(() => {
			archiveDone = true;
			server.emit('transfer.download:complete', { lishID: ARCHIVE.id });
		}, 300);
		setTimeout(() => {
			filmFailed = true;
			server.emit('transfer.download:error', { lishID: FILM.id, error: 'IO_NOT_FOUND' });
		}, 900);
	});
	const { code, out } = await server.run('download', 'watch');
	expect(out.trimEnd().split('\n')).toEqual(['Film (aaaa1111): complete', 'Archive (bbbb2222): complete', 'Film (aaaa1111): error IO_NOT_FOUND']);
	expect(code).toBe(1);
});

for (const [state, list, transfers] of [
	['moving', { moving: [FILM.id] }, []],
	['verifying', { verifying: FILM.id }, []],
	['waiting to verify', { pendingVerification: [FILM.id] }, []],
	['allocating', {}, [{ lishID: FILM.id, type: 'allocating', peers: 0, bytesPerSecond: 0 }]],
	['starting', {}, [{ lishID: FILM.id, type: 'starting', peers: 0, bytesPerSecond: 0 }]],
] as const) {
	it(`download list shows a LISH with all its data whose download has not ended (${state})`, async () => {
		server.answer({ 'lishs.list': { ...LIST, items: [FILM], downloadEnabled: [FILM.id], ...list }, 'transfer.getActiveTransfers': transfers as never });
		const { out } = await server.run('download', 'list', '--json');
		expect(JSON.parse(out).map((row: { id: string; state: string }) => [row.id, row.state])).toEqual([[FILM.id, state]]);
	});
}

for (const [state, list] of [
	['verifying', { verifying: ARCHIVE.id }],
	['waiting to verify', { pendingVerification: [ARCHIVE.id] }],
	['moving', { moving: [ARCHIVE.id] }],
] as const) {
	it(`download list does not call a LISH paused whose data are only looked at or moved (${state})`, async () => {
		const states: string[] = [];
		for (const downloadEnabled of [[], [ARCHIVE.id]]) {
			server.answer({ 'lishs.list': { ...LIST, items: [ARCHIVE], downloadEnabled, ...list }, 'transfer.getActiveTransfers': [] });
			states.push(JSON.parse((await server.run('download', 'list', '--json')).out)[0].state);
		}
		expect(states).toEqual([state, 'waiting']);
	});
}

for (const [ends, item, out, err, code] of [
	['whole', WHOLE, 'Archive (bbbb2222): complete\n', '', 0],
	['not whole', ARCHIVE, `Archive (bbbb2222): not downloading; resume it with "libershare-cli download resume ${ARCHIVE.id}", which may write over files that were changed in its directory\n`, '', 1],
	['with an error', { ...ARCHIVE, errorCode: 'LISH_VERIFY_FAILED' }, `Archive (bbbb2222): error LISH_VERIFY_FAILED${checkAgain(ARCHIVE.id)}\n`, '', 1],
] as const) {
	it(`download watch waits for the check of a LISH that is not downloading, which ends ${ends}`, async () => {
		let asked = 0;
		server.answer({ 'events.subscribe': true, 'lishs.list': () => (asked++ < 3 ? { ...LIST, items: [ARCHIVE], downloadEnabled: [], verifying: ARCHIVE.id } : { ...LIST, items: [item], downloadEnabled: [] }), 'lishs.get': { ...ARCHIVE_DETAIL, verifiedChunks: item.verifiedChunks } });
		expect(await server.run('download', 'watch', ARCHIVE.id)).toMatchObject({ out, err: `Verifying the data: ${ARCHIVE.id}\n${err}`, code });
	}, 30_000);
}

for (const [what, extra, state] of [
	['waits', {}, 'waiting to move'],
	['failed', { errorCode: 'LISH_ALREADY_EXISTS' }, 'error LISH_ALREADY_EXISTS, waiting to move'],
] as const) {
	it(`download list shows whole data whose move to their place ${what}, also when the download is off`, async () => {
		const lish = { ...FILM, ...extra, finalDirectory: '/data/finished/Film' };
		for (const downloadEnabled of [[FILM.id], []]) {
			server.answer({ 'lishs.list': { ...LIST, items: [lish], downloadEnabled }, 'transfer.getActiveTransfers': [] });
			const { out } = await server.run('download', 'list', '--json');
			expect(JSON.parse(out).map((row: { id: string; state: string }) => [row.id, row.state])).toEqual([[FILM.id, state]]);
		}
		expect((await server.run('lish', 'list')).out).toContain(state);
	});
}

for (const [what, extra, line] of [
	['did not come', {}, 'complete, but still in the temporary directory'],
	['failed', { errorCode: 'LISH_ALREADY_EXISTS', errorDetail: 'Film' }, `error LISH_ALREADY_EXISTS: Film; move away what is in its place, then run "libershare-cli download resume ${FILM.id}"`],
] as const) {
	it(`download watch without a LISH does not end well over whole data whose move ${what}`, async () => {
		const lish = { ...FILM, ...extra, finalDirectory: '/data/finished/Film' };
		server.answer({ 'events.subscribe': true, 'lishs.list': { ...LIST, items: [lish], downloadEnabled: [FILM.id] }, 'lishs.get': lish, 'transfer.getActiveTransfers': [] });
		const { code, out } = await server.run('download', 'watch');
		expect(out.trim()).toBe(`Film (aaaa1111): ${line}`);
		expect(code).toBe(1);
	}, 20_000);
}

it('a download that runs without being on, as one started in the console, is listed and watched like any other', async () => {
	const transfer = { lishID: ARCHIVE.id, type: 'downloading', peers: 1, bytesPerSecond: 0 };
	let done = false;
	server.answer({ 'lishs.list': () => ({ ...LIST, items: [done ? WHOLE : ARCHIVE], downloadEnabled: [] }), 'transfer.getActiveTransfers': () => (done ? [] : [transfer]) });
	expect((await server.run('lish', 'list')).out).toContain('downloading');
	for (const args of [['watch'], ['watch', ARCHIVE.id]]) {
		done = false;
		let lists = 0;
		server.afterRequest(request => {
			if (request.method !== 'lishs.list' || lists++ !== 0) return;
			done = true;
			server.emit('transfer.download:complete', { lishID: ARCHIVE.id });
		});
		const { code, out, err } = await server.run('download', ...args);
		expect(err).toBe('');
		expect(out.trim()).toBe('Archive (bbbb2222): complete');
		expect(code).toBe(0);
	}
});

it('download watch waits for a resume that is still looking for the files of a complete LISH', async () => {
	let failed = false;
	server.answer({
		'lishs.list': () => ({ ...LIST, items: [failed ? { ...FILM, verifiedChunks: 0, errorCode: 'IO_NOT_FOUND' } : FILM], downloadEnabled: failed ? [] : [FILM.id] }),
		'transfer.getActiveTransfers': () => (failed ? [] : [{ lishID: FILM.id, type: 'starting', peers: 0, bytesPerSecond: 0 }]),
	});
	server.afterRequest(request => {
		if (request.method !== 'lishs.list' || failed) return;
		setTimeout(() => {
			failed = true;
			server.emit('transfer.download:error', { lishID: FILM.id, error: 'IO_NOT_FOUND' });
		}, 300);
	});
	const { code, out } = await server.run('download', 'watch', FILM.id);
	expect(out.trim()).toBe('Film (aaaa1111): error IO_NOT_FOUND');
	expect(code).toBe(1);
});

it('download resume fails when the download it started has already ended with an error', async () => {
	let resumed = false;
	server.answer({
		'lishs.list': () => ({ ...LIST, items: [resumed ? { ...FILM, errorCode: 'DIRECTORY_ACCESS_DENIED' } : FILM] }),
		'transfer.enableDownload': () => ({ success: (resumed = true) }),
	});
	const { code, out, err } = await server.run('download', 'resume', FILM.id);
	expect(err).toContain('did not resume the download');
	expect(err).toContain('DIRECTORY_ACCESS_DENIED');
	expect(out).toBe('');
	expect(code).toBe(1);
});

it('download watch says at once that a download waits for peers after its files were made', async () => {
	server.answer({ 'lishs.list': LIST });
	const progress = { lishID: ARCHIVE.id, downloadedChunks: 5, totalChunks: 20, peers: 0, bytesPerSecond: 0 };
	emitAfterList(['transfer.download:progress', { ...progress, filePath: '__allocating__', fileDownloadedChunks: 100 }], ['transfer.download:progress', progress], ['transfer.download:error', { lishID: ARCHIVE.id, error: 'DOWNLOAD_ERROR' }]);
	const { out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): allocating disk space, 100%', 'Archive (bbbb2222): 25%, waiting for peers', 'Archive (bbbb2222): error DOWNLOAD_ERROR']);
});

it('download watch without a LISH looks at the disk only for one that stopped, not for the whole library', async () => {
	let asked = 0;
	server.answer({ 'lishs.list': () => ({ ...LIST, items: [FILM, ARCHIVE], downloadEnabled: asked++ === 0 ? [ARCHIVE.id] : [] }) as never, 'transfer.getActiveTransfers': [] });
	expect((await server.run('download', 'watch')).code).toBe(1);
	const looked = server.sent('lishs.list').map(({ params }) => (params as { checkDisk: unknown }).checkDisk);
	expect(looked.length).toBeGreaterThan(2);
	expect(new Set(looked.flat())).toEqual(new Set([ARCHIVE.id]));
}, 20_000);

it('download watch tells the check after a file was gone from the progress of the download', async () => {
	server.answer({ 'lishs.list': LIST });
	emitAfterList(['transfer.download:progress', { lishID: ARCHIVE.id, filePath: '__verifying__', downloadedChunks: 1, totalChunks: 20, peers: 0, bytesPerSecond: 0 }], ['transfer.download:error', { lishID: ARCHIVE.id, error: 'DOWNLOAD_ERROR' }]);
	const { out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out.trimEnd().split('\n')).toEqual(['Archive (bbbb2222): verifying the data on the disk', 'Archive (bbbb2222): error DOWNLOAD_ERROR']);
});

it('does not advise a resume over a file that was changed, and resumes it only with --overwrite', async () => {
	const changed = { ...WHOLE, diskFault: 'changed' };
	server.answer({ 'lishs.list': () => ({ ...LIST, items: [changed], uploadEnabled: [], downloadEnabled: server.sent('transfer.enableDownload').map(() => WHOLE.id) }), 'transfer.getActiveTransfers': [], 'transfer.enableDownload': { success: true } });
	const watched = await server.run('download', 'watch', WHOLE.id);
	expect(watched.code).toBe(1);
	expect(watched.err).toContain('move away what you want to keep');
	expect(watched.err).toContain('may write over it');
	const refused = await server.run('download', 'resume', WHOLE.id);
	expect(refused.code).toBe(1);
	expect(refused.err).toContain('Nothing was resumed: a file on the disk has another size');
	expect(server.sent('transfer.enableDownload')).toEqual([]);
	const resumed = await server.run('download', 'resume', WHOLE.id, '--overwrite');
	expect(resumed.code).toBe(0);
	expect(server.sent('transfer.enableDownload').map(({ params }) => params)).toEqual([{ lishID: WHOLE.id, verify: true }]);
}, 20_000);

it('refuses a resume over a changed file also while the download runs, and says how to stop that', async () => {
	server.answer({ 'lishs.list': { ...LIST, items: [{ ...WHOLE, verifiedChunks: 1, diskFault: 'changed' }], uploadEnabled: [], downloadEnabled: [WHOLE.id] }, 'transfer.getActiveTransfers': [{ lishID: WHOLE.id, type: 'downloading', peers: 0, bytesPerSecond: 0 }], 'transfer.enableDownload': { success: true } });
	const refused = await server.run('download', 'resume', WHOLE.id);
	expect(refused.err).toContain('Nothing was resumed: a file on the disk has another size');
	expect(refused.err).toContain(`"libershare-cli download pause ${WHOLE.id}" stops that`);
	expect(refused.code).toBe(1);
	expect(server.sent('transfer.enableDownload')).toEqual([]);
});

for (const [diskFault, waits, warns] of [
	['changed', true, true],
	['unreadable', true, true],
	['missing', true, false],
	['changed', false, false],
] as const)
	it(`${warns ? 'says' : 'does not say'} that a download which ${waits ? 'waits for a network' : 'is paused'} may write over a file that is ${diskFault}`, async () => {
		server.answer({ 'lishs.list': { ...LIST, items: [{ ...WHOLE, verifiedChunks: 1, diskFault }], uploadEnabled: [], downloadEnabled: [], waitingForNetwork: waits ? [WHOLE.id] : [] }, 'transfer.getActiveTransfers': [], 'transfer.enableDownload': { success: false } });
		const line = `The download is on and may write over it once its network is joined; "libershare-cli download pause ${WHOLE.id}" stops that`;
		for (const command of ['watch', 'resume']) {
			const { code, err } = await server.run('download', command, WHOLE.id);
			expect(err.includes(line)).toBe(warns);
			expect(code).toBe(1);
		}
	}, 20_000);

it('says that a followed download may write over a changed file once its network is joined', async () => {
	let asked = 0;
	const changed = { ...WHOLE, verifiedChunks: 1, diskFault: 'changed' };
	server.answer({ 'lishs.list': () => ({ ...LIST, items: [changed], uploadEnabled: [], downloadEnabled: asked++ === 0 ? [WHOLE.id] : [], waitingForNetwork: asked > 1 ? [WHOLE.id] : [] }), 'transfer.getActiveTransfers': [] });
	const { code, out } = await server.run('download', 'watch', WHOLE.id);
	expect(out).toContain('incomplete: a file on the disk has another size');
	expect(out).toContain(`may write over it once its network is joined; "libershare-cli download pause ${WHOLE.id}" stops that`);
	expect(code).toBe(1);
}, 20_000);

it('pauses without a look at the disk, unless the LISH looks complete', async () => {
	server.answer({ 'lishs.list': { ...LIST, items: [WHOLE], uploadEnabled: [], downloadEnabled: [WHOLE.id], verifying: WHOLE.id }, 'transfer.getActiveTransfers': [], 'transfer.disableDownload': { success: true } });
	expect((await server.run('download', 'pause', WHOLE.id)).code).toBe(0);
	expect(server.sent('lishs.list').map(({ params }) => params)).toEqual([{}]);
	server.answer({ 'lishs.list': (params: Record<string, unknown>) => ({ ...LIST, items: [params['checkDisk'] ? { ...WHOLE, diskFault: 'missing' } : WHOLE], uploadEnabled: [], downloadEnabled: [WHOLE.id] }), 'transfer.getActiveTransfers': [], 'transfer.disableDownload': { success: true } });
	expect((await server.run('download', 'pause', WHOLE.id)).code).toBe(0);
});

it('refuses a resume over a changed file whose chunks a verification found wrong', async () => {
	const changed = { ...WHOLE, verifiedChunks: 0, diskFault: 'changed' };
	server.answer({ 'lishs.list': { ...LIST, items: [changed], uploadEnabled: [], downloadEnabled: [] }, 'transfer.getActiveTransfers': [] });
	const watched = await server.run('download', 'watch', WHOLE.id);
	expect(watched.code).toBe(1);
	expect(watched.err).toContain('move away what you want to keep');
	expect(watched.err).not.toContain('resume it with');
	const refused = await server.run('download', 'resume', WHOLE.id);
	expect(refused.code).toBe(1);
	expect(refused.err).toContain('Nothing was resumed');
	expect(server.sent('transfer.enableDownload')).toEqual([]);
	expect(server.sent('lishs.list').map(({ params }) => params)).toEqual([{}, { checkDisk: [WHOLE.id] }, { checkDisk: [WHOLE.id] }]);
}, 20_000);

it('does not take a LISH for complete when its files cannot be looked at', async () => {
	server.answer({ 'lishs.list': { ...LIST, items: [{ ...WHOLE, diskFault: 'unreadable' }], uploadEnabled: [], downloadEnabled: [] }, 'transfer.getActiveTransfers': [] });
	const watched = await server.run('download', 'watch', WHOLE.id);
	expect(watched.code).toBe(1);
	expect(watched.err).toContain('cannot be looked at on the disk');
});

it('does not resume a download whose files cannot be looked at, unless told to overwrite', async () => {
	server.answer({ 'lishs.list': { ...LIST, items: [{ ...WHOLE, verifiedChunks: 1, diskFault: 'unreadable' }], uploadEnabled: [], downloadEnabled: [] }, 'transfer.getActiveTransfers': [], 'transfer.enableDownload': { success: true } });
	const watched = await server.run('download', 'watch', WHOLE.id);
	expect(watched.err).toContain('cannot be looked at on the disk');
	const refused = await server.run('download', 'resume', WHOLE.id);
	expect(refused.code).toBe(1);
	expect(refused.err).toContain('Nothing was resumed: a file or a folder cannot be looked at');
	expect(server.sent('transfer.enableDownload')).toEqual([]);
	expect((await server.run('download', 'resume', WHOLE.id, '--overwrite')).code).toBe(0);
}, 20_000);

for (const network of [true, false]) {
	for (const checks of [0, 2]) {
		for (const flags of [['--overwrite'], []]) {
			it(`takes no data for whole after ${checks === 0 ? 'a quick' : 'a slow'} verification that failed, resumed ${flags.length ? 'with --overwrite' : 'plainly'}${network ? '' : ' without a network'}`, async () => {
				let asked = 0;
				const failed = { ...WHOLE, errorCode: 'LISH_VERIFY_FAILED', errorDetail: 'b.bin: permission denied' };
				server.answer({
					'lishs.list': () => {
						const verifying = asked++ > 0 && asked <= checks + 1;
						return { ...LIST, items: [verifying ? WHOLE : failed], uploadEnabled: [], downloadEnabled: [WHOLE.id], verifying: verifying ? WHOLE.id : null } as never;
					},
					'transfer.getActiveTransfers': [],
					'transfer.enableDownload': () => ({ success: server.sent('transfer.enableDownload').length === 1 }),
					'lishnets.infoAll': network ? [{ networkID: 'net', name: 'Net', enabled: true, joined: true }] : [],
				});
				const resumed = await server.run('download', 'resume', WHOLE.id, ...flags);
				expect(resumed.out).not.toContain('complete');
				if (network && checks) expect(resumed.out).toContain('goes on once the data are verified');
				else {
					expect(resumed.err).toContain('error LISH_VERIFY_FAILED: b.bin: permission denied');
					expect(resumed.code).toBe(1);
				}
				asked = checks + 1;
				const watched = await server.run('download', 'watch', WHOLE.id);
				expect(watched.out + watched.err).toContain('error LISH_VERIFY_FAILED');
				expect(watched.out).not.toContain('complete');
				expect(watched.code).toBe(1);
			}, 20_000);
		}
	}
}

it('download list tells of data in which a verification met something unsafe', async () => {
	server.answer({ 'lishs.list': { ...LIST, items: [{ ...WHOLE, errorCode: 'LISH_UNSAFE_PATH' }], uploadEnabled: [], downloadEnabled: [] }, 'transfer.getActiveTransfers': [] });
	expect((await server.run('download', 'list')).out).toContain('error LISH_UNSAFE_PATH, paused');
});

it('download pause and resume do not call data complete in which a verification met something unsafe', async () => {
	let verifying = false;
	server.answer({
		'lishs.list': () => ({ ...LIST, verifying: verifying ? WHOLE.id : null, items: [verifying ? WHOLE : { ...WHOLE, errorCode: 'LISH_UNSAFE_PATH' }], uploadEnabled: [], downloadEnabled: verifying ? [WHOLE.id] : [] }) as never,
		'transfer.getActiveTransfers': [],
		'transfer.disableDownload': { success: true },
		'transfer.enableDownload': ({ verify }: Record<string, unknown>) => ({ success: (verifying = verify === true) }),
		'lishnets.infoAll': [{ networkID: 'net', name: 'Net', enabled: true, joined: true }],
	});
	const paused = await server.run('download', 'pause', WHOLE.id);
	expect(paused.err).toBe('');
	expect(paused.code).toBe(0);
	const resumed = await server.run('download', 'resume', WHOLE.id);
	expect(resumed.out).toContain('goes on once the data are verified');
	expect(resumed.code).toBe(0);
});

for (const errorCode of ['LISH_VERIFY_FAILED', 'LISH_VERIFY_STOPPED']) {
	for (const on of [true, false]) {
		it(`keeps a download that is ${on ? 'on' : 'off'} among the unfinished ones after ${errorCode}, whatever is stored about its data`, async () => {
			server.answer({ 'lishs.list': { ...LIST, items: [{ ...WHOLE, errorCode }], uploadEnabled: [], downloadEnabled: on ? [WHOLE.id] : [] }, 'transfer.getActiveTransfers': [], 'transfer.disableDownload': { success: true } });
			for (const flags of [[], ['--check-disk']]) {
				const listed = await server.run('download', 'list', ...flags);
				expect(listed.out).toContain(`error ${errorCode}, ${on ? 'waiting' : 'paused'}`);
			}
			const paused = await server.run('download', 'pause', WHOLE.id);
			expect(paused.err).toBe('');
			expect(paused.code).toBe(0);
			expect(server.sent('transfer.disableDownload').map(({ params }) => params)).toEqual([{ lishID: WHOLE.id }]);
			const all = await server.run('download', 'watch');
			expect(all.out.includes(errorCode)).toBe(on);
			expect(all.code).toBe(on ? 1 : 0);
			const one = await server.run('download', 'watch', WHOLE.id);
			expect(one.out).toContain(errorCode);
			expect(one.code).toBe(1);
		}, 30_000);
	}
}

for (const joined of [true, false]) {
	it(`does not call data whole when the verification that --overwrite asked for was stopped while it waited${joined ? '' : ', without a network'}`, async () => {
		const asked = (): boolean => server.sent('transfer.enableDownload').length > 0;
		server.answer({
			'lishs.list': () => ({ ...LIST, items: [asked() ? { ...WHOLE, errorCode: 'LISH_VERIFY_STOPPED' } : WHOLE], uploadEnabled: [], downloadEnabled: asked() ? [WHOLE.id] : [] }) as never,
			'transfer.getActiveTransfers': [],
			'transfer.enableDownload': ({ unlessPaused }: Record<string, unknown>) => ({ success: !unlessPaused }),
			'lishnets.infoAll': joined ? [{ networkID: 'net', name: 'Net', enabled: true, joined: true }] : [],
		});
		const resumed = await server.run('download', 'resume', WHOLE.id, '--overwrite');
		expect(resumed.err).toContain('LISH_VERIFY_STOPPED');
		expect(resumed.out).not.toContain('complete');
		expect(resumed.code).toBe(1);
	});
}

for (const paused of [false, true]) {
	it(`asks again after a quick new verification of data whose last one did not end${paused ? ', and tells of a pause meanwhile' : ' without a network'}`, async () => {
		const asked = (): number => server.sent('transfer.enableDownload').length;
		server.answer({
			'lishs.list': () => ({ ...LIST, items: [asked() === 0 ? { ...WHOLE, errorCode: 'LISH_VERIFY_STOPPED' } : { ...WHOLE, verifiedChunks: 1 }], uploadEnabled: [], downloadEnabled: paused && asked() > 0 ? [] : [WHOLE.id] }) as never,
			'transfer.getActiveTransfers': [],
			'transfer.enableDownload': () => (asked() === 1 ? { success: true } : { success: false, ...(paused ? { paused: true } : {}) }),
			'lishnets.infoAll': paused ? [{ networkID: 'net', name: 'Net', enabled: true, joined: true }] : [],
		});
		const resumed = await server.run('download', 'resume', WHOLE.id);
		expect(resumed.err).toContain(paused ? 'was paused while its data were verified' : 'waits for a network: no network is joined');
		expect(resumed.code).toBe(1);
		expect(server.sent('transfer.enableDownload').map(({ params }) => params)).toEqual([{ lishID: WHOLE.id }, { lishID: WHOLE.id, unlessPaused: true }]);
	});
}

for (const checks of [0, 2]) {
	it(`says after ${checks === 0 ? 'a quick' : 'a slow'} verification that a resume with --overwrite waits for a network`, async () => {
		let asked = 0;
		const changed = { ...WHOLE, diskFault: 'changed' };
		server.answer({
			'lishs.list': () => ({ ...LIST, items: [changed], uploadEnabled: [], downloadEnabled: [WHOLE.id], verifying: asked++ > 0 && asked <= checks + 1 ? WHOLE.id : null }) as never,
			'transfer.getActiveTransfers': [],
			'transfer.enableDownload': { success: true },
			'lishnets.infoAll': [],
		});
		const resumed = await server.run('download', 'resume', WHOLE.id, '--overwrite');
		expect(resumed.err).toContain('waits for a network: no network is joined');
		expect(resumed.code).toBe(1);
	});
}

it('says that a resume with --overwrite waits for the network it was started in', async () => {
	const changed = { ...WHOLE, diskFault: 'changed' };
	server.answer({ 'lishs.list': { ...LIST, items: [changed], uploadEnabled: [], downloadEnabled: [] }, 'transfer.getActiveTransfers': [], 'transfer.enableDownload': { success: true, waitsForNetwork: true }, 'lishnets.infoAll': [{ networkID: 'other', name: 'Other', enabled: true, joined: true }] });
	const resumed = await server.run('download', 'resume', WHOLE.id, '--overwrite');
	expect(resumed.err).toContain('waits for a network: the network it was started in is not joined');
	expect(resumed.code).toBe(1);
});

for (const whole of [false, true]) {
	it(`a resume during the verification of another one waits for its end and ${whole ? 'finds the data whole' : 'says that the network is not joined'}`, async () => {
		let listed = 0;
		server.answer({
			'lishs.list': () => ({ ...LIST, items: [whole ? WHOLE : ARCHIVE], uploadEnabled: [], downloadEnabled: [whole ? WHOLE.id : ARCHIVE.id], verifying: ++listed < 4 ? (whole ? WHOLE.id : ARCHIVE.id) : null }),
			'transfer.getActiveTransfers': [],
			'transfer.enableDownload': () => (listed >= 4 && whole ? { success: true } : { success: false, waitsForNetwork: true }),
			'lishnets.infoAll': [{ networkID: 'other', name: 'Other', enabled: true, joined: true }],
		});
		const resumed = await server.run('download', 'resume', whole ? WHOLE.id : ARCHIVE.id);
		expect(server.sent('transfer.enableDownload')).toHaveLength(2);
		if (whole) expect(resumed.out).toContain('Nothing to download');
		else expect(resumed.err).toContain('waits for a network: the network it was started in is not joined');
		expect(resumed.code).toBe(whole ? 0 : 1);
	});
}

for (const offline of [false, true]) {
	it(`says that a download was paused while the backend looked at its files${offline ? ', not that it waits for a network' : ''}`, async () => {
		server.answer({
			'lishs.list': { ...LIST, items: [ARCHIVE], uploadEnabled: [], downloadEnabled: [] },
			'transfer.enableDownload': { success: false, paused: true },
			...(offline ? { 'lishnets.infoAll': [] } : {}),
		});
		const resumed = await server.run('download', 'resume', ARCHIVE.id);
		expect(resumed.err).toContain('was paused before it went on');
		expect(resumed.err).not.toContain('network');
		expect(resumed.code).toBe(1);
		expect(server.sent('transfer.enableDownload')).toHaveLength(1);
	});
}

it('leaves a download paused that was paused while the resume waited for the end of a verification', async () => {
	let listed = 0;
	server.answer({
		'lishs.list': () => ({ ...LIST, items: [ARCHIVE], uploadEnabled: [], downloadEnabled: [], verifying: ++listed < 4 ? ARCHIVE.id : null }),
		'transfer.enableDownload': ({ unlessPaused }: Record<string, unknown>) => (unlessPaused ? { success: false, paused: true } : { success: false, waitsForNetwork: true }),
	});
	const resumed = await server.run('download', 'resume', ARCHIVE.id);
	expect(server.sent('transfer.enableDownload').map(({ params }) => params)).toEqual([{ lishID: ARCHIVE.id }, { lishID: ARCHIVE.id, unlessPaused: true }]);
	expect(resumed.err).toContain('was paused while its data were verified');
	expect(resumed.code).toBe(1);
});

for (const offline of [false, true]) {
	it(`says that a resume with --overwrite was paused during the verification${offline ? ' without a network' : ''}`, async () => {
		let listed = 0;
		server.answer({
			'lishs.list': () => ({ ...LIST, items: [{ ...WHOLE, diskFault: 'changed' }], uploadEnabled: [], downloadEnabled: [], verifying: ++listed > 1 && listed < 4 ? WHOLE.id : null }),
			'transfer.enableDownload': ({ unlessPaused }: Record<string, unknown>) => (unlessPaused ? { success: false, paused: true } : { success: true }),
			...(offline ? { 'lishnets.infoAll': [] } : {}),
		});
		const resumed = await server.run('download', 'resume', WHOLE.id, '--overwrite');
		expect(resumed.err).toContain('was paused while its data were verified');
		expect(resumed.code).toBe(1);
	});
}

for (const ended of [false, true]) {
	for (const overwrite of [true, false]) {
		it(`tells the pause of a verification of whole data${ended ? ' also when that has ended by the time it looks' : ''}${overwrite ? '' : ', which was under way before the resume'}`, async () => {
			let asked = false;
			server.answer({
				'lishs.list': () => ({ ...LIST, items: [WHOLE], uploadEnabled: [], downloadEnabled: [], verifying: (asked ? !ended : !overwrite) ? WHOLE.id : null }),
				'transfer.enableDownload': ({ unlessPaused }: Record<string, unknown>) => ((asked = true), unlessPaused ? { success: false, paused: true } : { success: true }),
			});
			const resumed = await server.run('download', 'resume', WHOLE.id, ...(overwrite ? ['--overwrite'] : []));
			expect(resumed.out).not.toContain('complete');
			expect(resumed.err).toContain('was paused while its data were verified');
			expect(resumed.code).toBe(1);
		});
	}
}

for (const seen of [true, false]) {
	for (const lacking of [false, true]) {
		it(`resumes ${lacking ? 'a download' : 'whole data'} refused during the verification of another resume${seen ? '' : ' that began after the first look'}, once that is over`, async () => {
			let asked = 0;
			const item = lacking ? ARCHIVE : WHOLE;
			server.answer({
				'lishs.list': () => ({ ...LIST, items: [item], uploadEnabled: [], downloadEnabled: [item.id], verifying: seen && asked === 0 ? item.id : null }),
				'transfer.getActiveTransfers': () => (lacking && asked > 0 ? TRANSFERS : []),
				'transfer.enableDownload': () => ({ success: ++asked > 1 }),
			});
			const resumed = await server.run('download', 'resume', item.id);
			expect(resumed.err).toBe('');
			expect(resumed.code).toBe(0);
			expect(server.sent('transfer.enableDownload').map(({ params }) => params)).toEqual([{ lishID: item.id }, { lishID: item.id, unlessPaused: true }]);
		});
	}
}

for (const [where, networks, bound] of [
	['with no network', [], false],
	['with a network that is not joined', [{ networkID: 'home', name: 'Home', enabled: true, joined: false }], false],
	['with only another network joined', [{ networkID: 'other', name: 'Other', enabled: true, joined: true }], true],
] as const) {
	for (const [what, item, paused] of [
		['finds data whole', WHOLE, false],
		['tells the pause of whole data', WHOLE, true],
		['tells the pause of a download', ARCHIVE, true],
		['says that a download waits for a network', ARCHIVE, false],
	] as const) {
		it(`${what} ${where} when the verification that refused the resume is over at once`, async () => {
			let asked = 0;
			const refusal = { success: false, ...(bound ? { waitsForNetwork: true } : {}) };
			server.answer({
				'lishs.list': () => ({ ...LIST, items: [item], uploadEnabled: [], downloadEnabled: paused ? [] : [item.id], verifying: asked === 0 ? item.id : null }),
				'transfer.getActiveTransfers': [],
				'transfer.enableDownload': () => (++asked === 1 ? refusal : paused ? { success: false, paused: true } : item === WHOLE ? { success: true } : refusal),
				'lishnets.infoAll': [...networks],
			});
			const resumed = await server.run('download', 'resume', item.id);
			if (paused) expect(resumed.err).toContain('was paused while its data were verified');
			else if (item === WHOLE) expect(resumed.out).toContain('Nothing to download');
			else expect(resumed.err).toContain('waits for a network');
			expect(resumed.code).toBe(!paused && item === WHOLE ? 0 : 1);
			expect(server.sent('transfer.enableDownload').map(({ params }) => params)).toEqual([{ lishID: item.id }, { lishID: item.id, unlessPaused: true }]);
		});
	}
}

it('looks at no disk for a download that runs, started with --watch or come while everything is followed', async () => {
	const running = { ...LIST, items: [ARCHIVE], uploadEnabled: [], downloadEnabled: [ARCHIVE.id] };
	const looks = (): unknown[] => server.sent('lishs.list').flatMap(({ params }) => params['checkDisk'] ?? []);
	server.answer({ 'events.subscribe': true, 'settings.list': SETTINGS, 'lishs.list': running, 'lishs.importFromFile': { lishID: ARCHIVE.id, lishIDs: [ARCHIVE.id], directory: '/temp/Archive' } });
	server.afterRequest(({ method }) => {
		if (method === 'lishs.list') server.emit('transfer.download:error', { lishID: ARCHIVE.id, error: 'DOWNLOAD_ERROR' });
	});
	expect((await server.run('download', 'start', 'archive.lish', '--watch')).out).toContain('error DOWNLOAD_ERROR');
	expect(server.sent('lishs.list').length).toBeGreaterThan(0);
	expect(looks()).toEqual([]);

	let listed = 0;
	const other = { ...ARCHIVE, id: 'cccc3333', name: 'Later' };
	server.answer({ 'lishs.list': () => (++listed === 1 ? running : { ...running, items: [ARCHIVE, other], downloadEnabled: [ARCHIVE.id, other.id] }) });
	server.afterRequest(({ method }) => {
		if (method !== 'lishs.list') return;
		if (listed === 1) server.emit('transfer.download:enabled', { lishID: other.id });
		else for (const { id } of [ARCHIVE, other]) server.emit('transfer.download:error', { lishID: id, error: 'DOWNLOAD_ERROR' });
	});
	expect((await server.run('download', 'watch')).out).toContain('Later (cccc3333)');
	expect(looks()).toEqual([]);
}, 20_000);

it('advises no resume of a download that waits for the network it was started in', async () => {
	server.answer({ 'lishs.list': { ...LIST, items: [ARCHIVE], downloadEnabled: [], waitingForNetwork: [ARCHIVE.id] } });
	const watched = await server.run('download', 'watch', ARCHIVE.id);
	expect(watched.err).toContain('not downloading: the network it was started in is not joined');
	expect(watched.err).not.toContain('resume');
	expect(watched.code).toBe(1);
});

it('follows a download without looking at the disk, and says that one without a manifest waits for peers', async () => {
	server.answer({ 'lishs.list': { ...LIST, items: [{ ...ARCHIVE, totalChunks: 0, verifiedChunks: 0, fileCount: 0, directoryCount: 0 }], downloadEnabled: [ARCHIVE.id] } });
	server.afterRequest(({ method }) => {
		if (method !== 'lishs.list') return;
		for (const peers of [0, 1]) server.emit('transfer.download:progress', { lishID: ARCHIVE.id, downloadedChunks: 0, totalChunks: 0, peers, bytesPerSecond: 0 });
		server.emit('transfer.download:error', { lishID: ARCHIVE.id, error: 'DOWNLOAD_ERROR' });
	});
	const { out } = await server.run('download', 'watch', ARCHIVE.id);
	expect(out).toContain('Archive (bbbb2222): waiting for peers');
	expect(out).not.toContain('0 B/s');
	expect(server.sent('lishs.list').map(({ params }) => params['checkDisk'] ?? [])).toEqual([[]]);
});

it('says of a network that is enabled but not joined that the download waits for it', async () => {
	server.answer({
		'lishs.list': { ...LIST, items: [ARCHIVE], uploadEnabled: [], downloadEnabled: [ARCHIVE.id] },
		'transfer.enableDownload': { success: false },
		'lishnets.infoAll': [{ networkID: 'late', name: 'Late', enabled: true, joined: false }],
	});
	const [resumed, watched] = await Promise.all([server.run('download', 'resume', ARCHIVE.id), server.run('download', 'watch', ARCHIVE.id)]);
	for (const { err, out, code } of [resumed, watched]) {
		expect(err + out).toContain('the node has not joined the one that is enabled');
		expect(code).toBe(1);
	}
}, 20_000);

it('looks at the disk once when a download is turned on whose data are all here', async () => {
	let whole = false;
	let looks = 0;
	server.answer({
		'lishs.list': () => ({ ...LIST, items: [whole ? WHOLE : ARCHIVE], uploadEnabled: [], downloadEnabled: [ARCHIVE.id] }),
		'transfer.getActiveTransfers': () => (whole ? [] : [{ lishID: ARCHIVE.id, type: 'downloading', peers: 1, bytesPerSecond: 1 }]),
	});
	server.afterRequest(({ method, params }) => {
		if (whole && (params?.['checkDisk'] === true || (params?.['checkDisk'] as string[] | undefined)?.length)) looks++;
		if (whole || method !== 'lishs.list' || server.sent('lishs.list').length < 2) return;
		whole = true;
		server.emit('transfer.download:enabled', { lishID: ARCHIVE.id });
	});
	const watched = await server.run('download', 'watch', ARCHIVE.id);
	expect(watched.out).toContain('complete');
	expect(watched.code).toBe(0);
	expect(looks).toBe(1);
}, 20_000);

it('ends well without a network when the verification finds the data whole', async () => {
	let asked = 0;
	server.answer({
		'lishs.list': () => ({ ...LIST, items: [WHOLE], uploadEnabled: [], downloadEnabled: [WHOLE.id], verifying: asked++ === 1 ? WHOLE.id : null }) as never,
		'transfer.getActiveTransfers': [],
		'transfer.enableDownload': { success: true },
		'lishnets.infoAll': [],
	});
	const resumed = await server.run('download', 'resume', WHOLE.id, '--overwrite');
	expect(resumed.out).toContain('Nothing to download, the LISH is complete');
	expect(resumed.err).toContain('Verifying the data first');
	expect(resumed.code).toBe(0);
});

it('says which LISH is verified without letting its ID steer the terminal', async () => {
	const strange = { ...WHOLE, id: 'evil\u001b[2J\nVerified' };
	let asked = 0;
	server.answer({ 'lishs.list': () => ({ ...LIST, items: [strange], uploadEnabled: [], downloadEnabled: [strange.id], verifying: asked++ === 1 ? strange.id : null }) as never, 'transfer.getActiveTransfers': [], 'transfer.enableDownload': { success: true }, 'lishnets.infoAll': [] });
	const { err } = await server.run('download', 'resume', 'evil', '--overwrite');
	expect(err).toContain('Verifying the data first: evil\\x1b[2J\\x0aVerified');
	expect(err).not.toContain('\u001b');
});

it('resumes a LISH that lacks a file on the disk without asking for --overwrite', async () => {
	server.answer({ 'lishs.list': { ...LIST, items: [{ ...WHOLE, diskFault: 'missing' }], uploadEnabled: [], downloadEnabled: [] }, 'transfer.getActiveTransfers': [], 'transfer.enableDownload': { success: true } });
	expect((await server.run('download', 'resume', WHOLE.id)).code).toBe(0);
	expect(server.sent('transfer.enableDownload')).toHaveLength(1);
});
