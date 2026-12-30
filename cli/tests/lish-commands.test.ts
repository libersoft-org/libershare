import { expect, it } from 'bun:test';
import { ARCHIVE, ARCHIVE_DETAIL, BROKEN, FILM, LIST, SETTINGS, UNSIGNED_DETAIL } from './samples.ts';
import { Failure, standIn } from './stand-in.ts';

/** The `lish` commands: what each asks the backend for and what it prints. */

const server = standIn();

it('lish list prints a table with the state of each LISH', async () => {
	server.answer({ 'lishs.list': LIST });
	const { code, out } = await server.run('lish', 'list');
	expect(out.trimEnd().split('\n')).toEqual(['ID                                    NAME     SIZE    FILES  DONE  STATE', 'aaaa1111-0000-4000-8000-000000000001  Film     1.5 GB  3      100%  sharing', 'bbbb2222-0000-4000-8000-000000000002  Archive  20 MB   1      40%   downloading, sharing', 'bbbb3333-0000-4000-8000-000000000003           1 kB    2      0%    error IO_NOT_FOUND, paused']);
	expect(server.sent('lishs.list')[0]!.params).toEqual({});
	expect(code).toBe(0);
});

it('lish list tells apart every state the backend reports', async () => {
	const waiting = { ...FILM, id: 'waiting' };
	const idle = { ...FILM, id: 'idle' };
	const added = { ...ARCHIVE, id: 'added' };
	const on = { ...ARCHIVE, id: 'on' };
	server.answer({ 'lishs.list': { items: [FILM, ARCHIVE, waiting, idle, added, on], verifying: FILM.id, pendingVerification: ['waiting', 'added', 'on'], moving: [ARCHIVE.id], uploadEnabled: [], downloadEnabled: ['on'] } });
	const { out } = await server.run('lish', 'list');
	const states = out
		.trimEnd()
		.split('\n')
		.slice(1)
		.map(line => line.split(/ {2,}/).pop());
	expect(states).toEqual(['verifying, not shared', 'moving, paused', 'waiting to verify, not shared', 'not shared', 'waiting to verify', 'waiting to verify, downloading']);
});

it('lish list says so when the backend keeps none', async () => {
	server.answer({ 'lishs.list': { ...LIST, items: [] } });
	const { code, out } = await server.run('lish', 'list');
	expect(out.trim()).toBe('No LISHs.');
	expect(code).toBe(0);
});

it('lish list passes the order on to the backend', async () => {
	server.answer({ 'lishs.list': LIST });
	await server.run('lish', 'list', '--sort', 'size', '--desc');
	await server.run('lish', 'list', '--sort', 'files');
	await server.run('lish', 'list', '--desc', '--check-disk');
	expect(server.sent('lishs.list').map(request => request.params)).toEqual([
		{ sortBy: 'totalSize', sortOrder: 'desc' },
		{ sortBy: 'fileCount', sortOrder: 'asc' },
		{ sortOrder: 'desc', checkDisk: true },
	]);
});

it('lish list refuses an order it does not know, before it connects', async () => {
	const { code, err } = await server.run('lish', 'list', '--sort', 'age');
	expect(err).toContain('Error: Invalid --sort age; give one of created, name, size, files');
	expect(err).toContain('See "libershare-cli lish list --help".');
	expect(code).toBe(1);
	expect(server.handshakes).toHaveLength(0);
});

it('lish list --json prints what the backend answered', async () => {
	server.answer({ 'lishs.list': LIST });
	const { out } = await server.run('lish', 'list', '--json');
	expect(JSON.parse(out)).toEqual(LIST);
});

it('--json prints a name that would steer the terminal as escapes that read back the same', async () => {
	const list = { ...LIST, items: [{ ...FILM, name: 'exe\u202etxt.\u009b2J' }] };
	server.answer({ 'lishs.list': list, 'lishs.get': list.items[0] });
	for (const line of [
		['lish', 'list', '--json'],
		['call', 'lishs.get', `{"lishID":"${FILM.id}"}`],
	]) {
		const { out } = await server.run(...line);
		expect(out).not.toMatch(/[\u007f-\u009f\u202e]/);
		expect(JSON.parse(out)).toEqual(line[0] === 'call' ? list.items[0] : list);
	}
});

it('lish show describes one LISH', async () => {
	server.answer({ 'lishs.list': LIST, 'lishs.get': ARCHIVE_DETAIL });
	const { code, out } = await server.run('lish', 'show', ARCHIVE.id);
	expect(out.trimEnd().split('\n')).toEqual(['ID:          bbbb2222-0000-4000-8000-000000000002', 'Name:        Archive', 'Description: Backups of the lab', 'Created:     2026-04-02T08:30:00.000Z', 'Publisher:   12D3KooWPublisher (verified)', 'Size:        20 MB in 1 file', 'Chunks:      8 of 20 verified (40%), 1 MB each, sha256', 'State:       downloading, sharing', 'Directory:   /data/temp/Archive', 'Downloaded:  8 MB', 'Uploaded:    0 B']);
	expect(server.sent('lishs.get')[0]!.params).toEqual({ lishID: ARCHIVE.id, checkDisk: true });
	expect(code).toBe(0);
});

it('lish show says why a publisher is not verified, and when there is none', async () => {
	const { publisher: _publisher, ...unnamed } = ARCHIVE_DETAIL;
	const publisherLine = async (checks: object): Promise<string | undefined> => {
		server.answer({ 'lishs.list': LIST, 'lishs.get': { ...unnamed, checks } });
		return (await server.run('lish', 'show', ARCHIVE.id)).out.split('\n').find(line => line.startsWith('Publisher:'));
	};
	expect(await publisherLine({ signed: true, signatureValid: false, idMatchesPublisher: true })).toBe('Publisher:   not verified: the signature does not hold');
	expect(await publisherLine({ signed: true, signatureValid: true, idMatchesPublisher: false })).toBe('Publisher:   not verified: the ID does not belong to the one who signed');
	expect(await publisherLine({ signed: false })).toBe('Publisher:   none, the LISH is not signed');
});

it('lish show tells the error a LISH stopped on', async () => {
	const { name: _name, description: _description, ...rest } = ARCHIVE_DETAIL;
	server.answer({ 'lishs.list': LIST, 'lishs.get': { ...rest, ...BROKEN, checks: { signed: false } } });
	const { out } = await server.run('lish', 'show', BROKEN.id);
	expect(out).toContain('State:      error IO_NOT_FOUND, paused\n');
	expect(out).toContain('Error:      IO_NOT_FOUND: missing directory\n');
	expect(out).not.toMatch(/Name:|Description:/);
});

it('lish show --files lists the files with how much of each is here', async () => {
	server.answer({ 'lishs.list': LIST, 'lishs.get': ARCHIVE_DETAIL });
	const { out } = await server.run('lish', 'show', ARCHIVE.id, '--files');
	expect(out.trimEnd().split('\n').slice(-4)).toEqual(['', 'FILE         SIZE   DONE', 'archive.tar  20 MB  40%', 'empty.txt    0 B    -']);
});

it('lish show --json prints the detail the backend answered', async () => {
	server.answer({ 'lishs.list': LIST, 'lishs.get': ARCHIVE_DETAIL });
	expect(JSON.parse((await server.run('lish', 'show', ARCHIVE.id, '--json')).out)).toEqual(ARCHIVE_DETAIL);
});

it('takes the start of an ID that only one LISH has', async () => {
	server.answer({ 'lishs.list': LIST, 'lishs.get': ARCHIVE_DETAIL });
	const { code } = await server.run('lish', 'show', 'bbbb2');
	expect(server.sent('lishs.get')[0]!.params).toEqual({ lishID: ARCHIVE.id, checkDisk: true });
	expect(code).toBe(0);
});

it('refuses the start of an ID that several LISHs share, and names them', async () => {
	server.answer({ 'lishs.list': LIST });
	const { code, out, err } = await server.run('lish', 'show', 'bbbb');
	expect(err.trim()).toBe(`Error: 2 LISHs have an ID that starts with bbbb: ${ARCHIVE.id}, ${BROKEN.id}`);
	expect(out).toBe('');
	expect(code).toBe(1);
	expect(server.sent('lishs.get')).toHaveLength(0);
});

it('fails for an ID no LISH has', async () => {
	server.answer({ 'lishs.list': LIST });
	const { code, err } = await server.run('lish', 'show', 'cccc');
	expect(err.trim()).toBe('Error: No LISH with the ID cccc');
	expect(code).toBe(1);
});

it('prefers the LISH whose whole ID was typed to one that only starts with it', async () => {
	const short = { ...FILM, id: 'bbbb' };
	server.answer({ 'lishs.list': { ...LIST, items: [...LIST.items, short] }, 'lishs.get': ARCHIVE_DETAIL });
	await server.run('lish', 'show', 'bbbb');
	expect(server.sent('lishs.get')[0]!.params).toEqual({ lishID: 'bbbb', checkDisk: true });
});

it('lish import adds a LISH without downloading it, where the settings say', async () => {
	server.answer({ 'settings.list': SETTINGS, 'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/finished/Archive' } });
	const { code, out } = await server.run('lish', 'import', '/lish/archive.lish');
	expect(server.sent('lishs.importFromFile')[0]!.params).toEqual({ filePath: '/lish/archive.lish', downloadPath: '/data/finished', overwrite: false, enableSharing: true, enableDownloading: false, acceptUnverified: false });
	expect(out.trimEnd().split('\n')).toEqual([`Added:     ${ARCHIVE.id}`, 'Directory: /data/finished/Archive', 'Sharing:   on']);
	expect(code).toBe(0);
});

it('lish import takes the directory and the sharing from the command line before the settings', async () => {
	server.answer({ 'settings.list': { ...SETTINGS, network: { autoStartSharing: false } }, 'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/srv/Archive' } });
	await server.run('lish', 'import', 'archive.lish', '--to', '/srv', '--share', '--overwrite', '--accept-unverified');
	expect(server.sent('lishs.importFromFile')[0]!.params).toEqual({ filePath: 'archive.lish', downloadPath: '/srv', overwrite: true, enableSharing: true, enableDownloading: false, acceptUnverified: true });
	expect(server.sent('settings.list')).toHaveLength(0);
	const { out } = await server.run('lish', 'import', 'archive.lish', '--to', '/srv');
	expect(server.sent('settings.list')).toHaveLength(1);
	expect(server.sent('lishs.importFromFile')[1]!.params).toMatchObject({ enableSharing: false });
	expect(out).toContain('Sharing:   off');
	await server.run('lish', 'import', 'archive.lish', '--no-share');
	expect(server.sent('lishs.importFromFile')[2]!.params).toMatchObject({ downloadPath: '/data/finished', enableSharing: false });
});

it('lish import refuses --share together with --no-share', async () => {
	const { code, err } = await server.run('lish', 'import', 'archive.lish', '--share', '--no-share');
	expect(err).toContain('Error: Give --share or --no-share, not both');
	expect(code).toBe(1);
	expect(server.handshakes).toHaveLength(0);
});

it('lish import has the backend fetch an address', async () => {
	server.answer({ 'settings.list': SETTINGS, 'lishs.importFromURL': { lishID: ARCHIVE.id, directory: '/data/finished/Archive' } });
	for (const url of ['https://example.com/a.lish', 'HTTP://example.com/a.lish']) await server.run('lish', 'import', url);
	expect(server.sent('lishs.importFromURL').map(request => request.params['url'])).toEqual(['https://example.com/a.lish', 'HTTP://example.com/a.lish']);
	expect(server.sent('lishs.importFromFile')).toHaveLength(0);
});

it('lish import fails when the settings name no directory and none was given', async () => {
	for (const storage of [{}, { downloadPath: '' }, { downloadPath: 7 }]) {
		server.answer({ 'settings.list': { storage, network: {} }, 'lishs.importFromFile': { lishID: ARCHIVE.id, directory: '/data/archive' } });
		const { code, err } = await server.run('lish', 'import', 'archive.lish');
		expect(err).toContain('Error: The backend has no download directory set; give --to <directory>');
		expect(code).toBe(1);
	}
	expect(server.sent('lishs.importFromFile')).toHaveLength(0);
});

it('lish import reports an error of the backend that is not about the signature as it came', async () => {
	server.answer({ 'settings.list': SETTINGS, 'lishs.importFromFile': new Failure('IO_NOT_FOUND', 'archive.lish') });
	const { code, err } = await server.run('lish', 'import', 'archive.lish');
	expect(err.trim()).toBe('Error: IO_NOT_FOUND: archive.lish');
	expect(code).toBe(1);
	expect(server.sent('lishs.answerUnverified')).toHaveLength(0);
});

for (const [command, advice] of [
	['lish import', 'To replace it with what the file holds, repeat the command with --overwrite.'],
	['download start', 'To go on with its download, run "libershare-cli download resume" with this ID; to add it anew, repeat the command with --overwrite.'],
] as const) {
	it(`${command} says what to do about a LISH that the backend keeps already`, async () => {
		server.answer({ 'settings.list': SETTINGS, 'lishs.importFromFile': new Failure('LISH_ALREADY_EXISTS', ARCHIVE.id) });
		const kept = await server.run(...command.split(' '), 'archive.lish');
		expect(kept.err.trimEnd().split('\n')).toEqual([`Error: LISH_ALREADY_EXISTS: ${ARCHIVE.id}`, advice]);
		expect(kept.code).toBe(1);
		// Told to replace it, the backend refuses only one that it works on.
		for (const [detail, ...options] of [[ARCHIVE.id, '--overwrite'], [`Waits to be deleted: ${ARCHIVE.id}`]]) {
			server.answer({ 'settings.list': SETTINGS, 'lishs.importFromFile': new Failure('LISH_ALREADY_EXISTS', detail) });
			expect((await server.run(...command.split(' '), 'archive.lish', ...options)).err.trim()).toBe(`Error: LISH_ALREADY_EXISTS: ${detail}`);
		}
	});
}

it('lish import says why a LISH that is not verified was not added, and lets the backend drop it', async () => {
	server.answer({ 'settings.list': SETTINGS, 'lishs.importFromFile': new Failure('LISH_UNSIGNED', UNSIGNED_DETAIL), 'lishs.answerUnverified': null });
	const { code, out, err } = await server.run('lish', 'import', 'archive.lish');
	expect(err.trimEnd().split('\n')).toEqual(['Error: Not added: it is not signed, so nobody vouches for what is in it', 'To add it anyway, repeat the command with --accept-unverified.']);
	expect(out).toBe('');
	expect(code).toBe(1);
	expect(server.sent('lishs.answerUnverified')[0]!.params).toEqual({ token: 'offer-token', accept: false });
});

it('lish import names the publisher whose signature does not hold', async () => {
	const detail = JSON.stringify({ checks: { signed: true, signatureValid: false, idMatchesPublisher: true }, publisher: '12D3KooWPublisher' });
	server.answer({ 'settings.list': SETTINGS, 'lishs.importFromFile': new Failure('LISH_INVALID_SIGNATURE', detail) });
	const { err } = await server.run('lish', 'import', 'archive.lish');
	expect(err).toContain('Not added: the signature does not match: the content changed after signing, or 12D3KooWPublisher did not sign it');
	expect(server.sent('lishs.answerUnverified')).toHaveLength(0);
});

it('lish export has the backend write the LISH file', async () => {
	server.answer({ 'lishs.list': LIST, 'lishs.exportToFile': { success: true } });
	const { code, out } = await server.run('lish', 'export', 'aaaa', '/lish/film.lish');
	expect(server.sent('lishs.exportToFile')[0]!.params).toEqual({ lishID: FILM.id, filePath: '/lish/film.lish', minifyJSON: false, compress: false });
	expect(out.trim()).toBe('Written: /lish/film.lish');
	expect(code).toBe(0);
	server.answer({ 'lishs.list': LIST, 'lishs.exportToFile': { success: true }, 'fs.exists': { exists: true, type: 'file' } });
	await server.run('lish', 'export', 'aaaa', 'film.lish', '--minify', '--compress');
	expect(server.sent('lishs.exportToFile')[1]!.params).toEqual({ lishID: FILM.id, filePath: 'film.lish.gz', minifyJSON: true, compress: true });
});

it('lish export --compress writes no file beside a folder it is given', async () => {
	server.answer({ 'lishs.list': LIST, 'lishs.exportToFile': { success: true }, 'fs.exists': { exists: true, type: 'directory' } });
	const { code, out, err } = await server.run('lish', 'export', 'aaaa', '/exports', '--compress');
	expect(server.sent('fs.exists').map(({ params }) => params)).toEqual([{ path: '/exports' }]);
	expect(server.sent('lishs.exportToFile')).toHaveLength(0);
	expect(err.trim()).toBe('Error: "/exports" is a folder; give the path with the name of the file');
	expect(out).toBe('');
	expect(code).toBe(1);
});

it('lish delete forgets the LISH and keeps its data', async () => {
	server.answer({ 'lishs.list': LIST, 'lishs.delete': true });
	const { code, out } = await server.run('lish', 'delete', FILM.id);
	expect(server.sent('lishs.delete')[0]!.params).toEqual({ lishID: FILM.id, deleteLISH: true, deleteData: false });
	expect(out.trim()).toBe(`Deleted ${FILM.id} (Film); its data was kept.`);
	expect(code).toBe(0);
});

it('lish delete removes the data too, or only the data, when told', async () => {
	server.answer({ 'lishs.list': LIST, 'lishs.delete': true });
	const both = await server.run('lish', 'delete', FILM.id, '--data');
	const only = await server.run('lish', 'delete', BROKEN.id, '--only-data');
	expect(server.sent('lishs.delete').map(request => request.params)).toEqual([
		{ lishID: FILM.id, deleteLISH: true, deleteData: true },
		{ lishID: BROKEN.id, deleteLISH: false, deleteData: true },
	]);
	expect(both.out.trim()).toBe(`Deleted ${FILM.id} (Film) and its data.`);
	expect(only.out.trim()).toBe(`Deleted the data of ${BROKEN.id}; the LISH was kept.`);
});

it('lish delete tells of the files that the backend keeps for another LISH, and not of those of another deletion', async () => {
	const deletesKeeping = (kept: string) => ({
		'lishs.list': LIST,
		'lishs.delete': () => {
			server.emit('lishs:delete:kept', { lishID: kept });
			return true;
		},
	});
	server.answer(deletesKeeping(FILM.id));
	const both = await server.run('lish', 'delete', FILM.id, '--data');
	expect(server.sent('events.subscribe')[0]!.params).toEqual({ events: ['lishs:delete:kept'] });
	expect(both.out.trim()).toBe(`Deleted ${FILM.id} (Film) and its data, except the files another LISH uses.`);
	const only = await server.run('lish', 'delete', FILM.id, '--only-data');
	expect(only.out.trim()).toBe(`Deleted the data of ${FILM.id}, except the files another LISH uses; the LISH was kept.`);
	const asJSON = await server.run('lish', 'delete', FILM.id, '--data', '--json');
	expect(JSON.parse(asJSON.out)).toEqual({ lishID: FILM.id, deletedLISH: true, deletedData: true, keptFiles: true });
	server.answer(deletesKeeping(BROKEN.id));
	expect((await server.run('lish', 'delete', FILM.id, '--data')).out.trim()).toBe(`Deleted ${FILM.id} (Film) and its data.`);
});

for (const waits of [false, true]) {
	it(`lish delete --only-data says that a download that ${waits ? 'waits for a network' : 'is on'} brings the data back`, async () => {
		const list = { ...LIST, downloadEnabled: waits ? [] : [FILM.id], waitingForNetwork: waits ? [FILM.id] : [] };
		server.answer({ 'lishs.list': list, 'lishs.delete': true });
		const { out } = await server.run('lish', 'delete', FILM.id, '--only-data');
		expect(out.trim()).toBe(`Deleted the data of ${FILM.id}; the LISH was kept. Its download is on, so the data are downloaded again; "download pause" stops that.`);
		const asJSON = await server.run('lish', 'delete', FILM.id, '--only-data', '--json');
		expect(JSON.parse(asJSON.out)).toEqual({ lishID: FILM.id, deletedLISH: false, deletedData: true, downloadsAgain: true });
	});
}

it('lish delete wants the whole ID', async () => {
	server.answer({ 'lishs.list': LIST, 'lishs.delete': true });
	const { code, err } = await server.run('lish', 'delete', 'aaaa');
	expect(err.trim()).toBe(`Error: Give the whole ID to delete a LISH: ${FILM.id}`);
	expect(code).toBe(1);
	expect(server.sent('lishs.delete')).toHaveLength(0);
});

it('lish delete refuses --data together with --only-data, and fails when the backend deleted nothing', async () => {
	const both = await server.run('lish', 'delete', FILM.id, '--data', '--only-data');
	expect(both.err).toContain('Error: Give --data or --only-data, not both');
	expect(both.code).toBe(1);
	server.answer({ 'lishs.list': LIST, 'lishs.delete': false });
	const nothing = await server.run('lish', 'delete', FILM.id);
	expect(nothing.err.trim()).toBe(`Error: The backend deleted nothing for ${FILM.id}`);
	expect(nothing.code).toBe(1);
});

it('lish verify queues one LISH or all of them, and stops the same way', async () => {
	server.answer({ 'lishs.list': LIST, 'lishs.verify': { success: true }, 'lishs.verifyAll': { success: true }, 'lishs.stopVerify': { success: true }, 'lishs.stopVerifyAll': { success: true } });
	const one = await server.run('lish', 'verify', 'aaaa');
	const all = await server.run('lish', 'verify');
	const stopOne = await server.run('lish', 'verify', 'aaaa', '--stop');
	const stopAll = await server.run('lish', 'verify', '--stop');
	expect(server.sent('lishs.verify')[0]!.params).toEqual({ lishID: FILM.id });
	expect(server.sent('lishs.stopVerify')[0]!.params).toEqual({ lishID: FILM.id });
	expect(server.sent('lishs.verifyAll')).toHaveLength(1);
	expect(server.sent('lishs.stopVerifyAll')).toHaveLength(1);
	expect([one, all, stopOne, stopAll].map(run => run.out.trim())).toEqual([`Verification queued: ${FILM.id}`, 'Verification of every LISH queued.', `Verification stopped: ${FILM.id}`, 'Verification of every LISH stopped.']);
	expect([one, all, stopOne, stopAll].map(run => run.code)).toEqual([0, 0, 0, 0]);
});

it('fails when the backend answers that it did not do it', async () => {
	const refused = { success: false };
	server.answer({ 'lishs.list': LIST, 'lishs.verify': refused, 'lishs.verifyAll': refused, 'lishs.stopVerifyAll': refused, 'lishs.exportToFile': refused });
	const runs = [await server.run('lish', 'verify', 'aaaa'), await server.run('lish', 'verify'), await server.run('lish', 'verify', '--stop'), await server.run('lish', 'export', 'aaaa', 'film.lish')];
	expect(runs.map(run => run.err.trim())).toEqual([`Error: The backend did not queue the verification of ${FILM.id}`, 'Error: The backend did not queue the verification', 'Error: The backend did not stop the verification', `Error: The backend did not write the LISH file of ${FILM.id}`]);
	expect(runs.map(run => run.out)).toEqual(['', '', '', '']);
	expect(runs.map(run => run.code)).toEqual([1, 1, 1, 1]);
});

it('lish show fails for a LISH the backend lists and then does not have', async () => {
	server.answer({ 'lishs.list': LIST, 'lishs.get': null });
	const { code, out, err } = await server.run('lish', 'show', 'aaaa');
	expect(err.trim()).toBe(`Error: No LISH with the ID ${FILM.id}`);
	expect(out).toBe('');
	expect(code).toBe(1);
});

it('lish list refuses a sort field that is only a name every object knows', async () => {
	const { code, err } = await server.run('lish', 'list', '--sort', 'constructor');
	expect(err).toContain('Error: Invalid --sort constructor; give one of created, name, size, files');
	expect(server.handshakes).toHaveLength(0);
	expect(code).toBe(1);
});

it('prints the name of a LISH without letting it steer the terminal', async () => {
	server.answer({ 'lishs.list': { ...LIST, items: [{ ...FILM, name: 'Film\u001b[2J\nbbbb2222  Fake\u202e' }] } });
	const { out } = await server.run('lish', 'list');
	const lines = out.trimEnd().split('\n');
	expect(lines).toHaveLength(2);
	expect(lines[1]).toContain('Film\\x1b[2J\\x0abbbb2222  Fake\\u202e  1.5 GB');
	expect(out).not.toMatch(/[\u001b\u202e]/);
});

it('prints the name of a LISH it deleted without letting it steer the terminal', async () => {
	server.answer({ 'lishs.list': { ...LIST, items: [{ ...FILM, name: 'Film\u001b[2J\nDeleted everything' }] }, 'lishs.delete': true });
	const { out } = await server.run('lish', 'delete', FILM.id);
	expect(out.trim()).toBe(`Deleted ${FILM.id} (Film\\x1b[2J\\x0aDeleted everything); its data was kept.`);
});

it('names an ID in an error without letting it forge a line', async () => {
	server.answer({ 'lishs.list': { ...LIST, items: [{ ...FILM, id: 'aaaa\nError: forged' }] }, 'lishs.delete': true });
	const { err } = await server.run('lish', 'delete', 'aaaa');
	expect(err.trim()).toBe('Error: Give the whole ID to delete a LISH: aaaa\\x0aError: forged');
	expect(server.sent('lishs.delete')).toHaveLength(0);
});

it('prints an error of the backend without letting its detail steer the terminal', async () => {
	server.answer({ 'lishs.list': new Failure('IO_NOT_FOUND', '/data/\u001b[31mred\nError: forged') });
	const { err } = await server.run('lish', 'list');
	expect(err.trim()).toBe('Error: IO_NOT_FOUND: /data/\\x1b[31mred\\x0aError: forged');
});

it('names the publisher of a LISH that was not added without letting it steer the terminal', async () => {
	const detail = JSON.stringify({ checks: { signed: true, signatureValid: false }, token: 'offer-token', publisher: '12D3\u001b[1mKoo\nW' });
	server.answer({ 'settings.list': SETTINGS, 'lishs.importFromFile': new Failure('LISH_INVALID_SIGNATURE', detail), 'lishs.answerUnverified': { success: true } });
	const { err } = await server.run('lish', 'import', '/lish/film.lish');
	expect(err.trim().split('\n')).toEqual(['Error: Not added: the signature does not match: the content changed after signing, or 12D3\\x1b[1mKoo\\x0aW did not sign it', 'To add it anyway, repeat the command with --accept-unverified.']);
});

it('lish show keeps the token out of the error of a LISH', async () => {
	const token = 'secret-token-5f3a91';
	const failed = { ...ARCHIVE, errorCode: 'IO_ERROR', errorDetail: `could not reach ws://127.0.0.1:1158/?token=${token}` };
	server.answer({ 'lishs.list': { ...LIST, items: [failed] }, 'lishs.get': ARCHIVE_DETAIL });
	const { code, out } = await server.runWith({ env: { LISH_TOKEN: token } }, 'lish', 'show', ARCHIVE.id);
	expect(out).toContain('IO_ERROR: could not reach');
	expect(out).not.toContain(token);
	expect(code).toBe(0);
});

it('lish export compresses a file whose name says so', async () => {
	server.answer({ 'lishs.list': LIST, 'lishs.exportToFile': { success: true } });
	const { out } = await server.run('lish', 'export', 'aaaa', 'film.lish.gz');
	expect(server.sent('lishs.exportToFile')[0]!.params).toMatchObject({ filePath: 'film.lish.gz', compress: true });
	expect(out.trim()).toBe('Written: film.lish.gz');
});

it('an export refuses a path that names a directory, before it connects', async () => {
	for (const command of ['lish export', 'network export'])
		for (const path of ['/exports/', 'C:\\exports\\', '/exports/..', 'C:', 'C:..', '.', '~', '']) {
			const { code, out, err } = await server.run(...command.split(' '), 'aaaa', path, '--compress');
			expect(err.trim().split('\n')).toEqual([`Error: "${path}" names no file to write; give the path with the name of the file`, `See "libershare-cli ${command} --help".`]);
			expect(out).toBe('');
			expect(code).toBe(1);
		}
	expect(server.handshakes).toHaveLength(0);
}, 30_000);

it('an export writes a file whose name starts or ends with dots', async () => {
	server.answer({ 'lishs.list': LIST, 'lishs.exportToFile': { success: true } });
	for (const path of ['/exports/.film', 'film..', '~film', '/exports/~']) await server.run('lish', 'export', 'aaaa', path);
	expect(server.sent('lishs.exportToFile').map(({ params }) => params['filePath'])).toEqual(['/exports/.film', 'film..', '~film', '/exports/~']);
}, 30_000);
