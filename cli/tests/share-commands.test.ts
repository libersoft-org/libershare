import { expect, it } from 'bun:test';
import { BROKEN, FILM, LIST, TRANSFERS } from './samples.ts';
import { standIn } from './stand-in.ts';

/** The `share` commands: pausing and resuming the sharing of a LISH, listing what is shared. */

const server = standIn();

it('share pause and resume ask the backend for the LISH the name stands for', async () => {
	server.answer({ 'lishs.list': LIST, 'transfer.disableUpload': { success: true }, 'transfer.enableUpload': { success: true } });
	const paused = await server.run('share', 'pause', 'aaaa');
	const resumed = await server.run('share', 'resume', BROKEN.id);
	expect(server.sent('transfer.disableUpload')[0]!.params).toEqual({ lishID: FILM.id });
	expect(server.sent('transfer.enableUpload')[0]!.params).toEqual({ lishID: BROKEN.id });
	expect(paused.out.trim()).toBe(`Sharing paused: ${FILM.id}`);
	expect(resumed.out.trim()).toBe(`Sharing resumed: ${BROKEN.id}`);
});

it('share resume fails when the backend did not resume', async () => {
	server.answer({ 'lishs.list': LIST, 'transfer.enableUpload': { success: false } });
	const { code, err } = await server.run('share', 'resume', FILM.id);
	expect(err.trim()).toBe(`Error: The backend did not resume the sharing of ${FILM.id}`);
	expect(code).toBe(1);
});

it('share list shows what is shared, with speed and peers of what is being sent', async () => {
	server.answer({ 'lishs.list': LIST, 'transfer.getActiveTransfers': TRANSFERS });
	const { code, out } = await server.run('share', 'list');
	expect(out.trimEnd().split('\n')).toEqual(['ID                                    NAME     SIZE    DONE  UPLOADED  SPEED     PEERS', 'aaaa1111-0000-4000-8000-000000000001  Film     1.5 GB  100%  5 MB      512 kB/s  2', 'bbbb2222-0000-4000-8000-000000000002  Archive  20 MB   40%   0 B       -         -']);
	expect(code).toBe(0);
});

it('share list says so when nothing is shared', async () => {
	server.answer({ 'lishs.list': { ...LIST, uploadEnabled: [] }, 'transfer.getActiveTransfers': [] });
	expect((await server.run('share', 'list')).out.trim()).toBe('Nothing is shared.');
});

for (const [what, busy] of [
	['verified', { verifying: FILM.id }],
	['verified', { pendingVerification: [FILM.id] }],
	['moved', { moving: [FILM.id] }],
] as const) {
	it(`share resume says that the LISH is being ${what} (${Object.keys(busy)[0]})`, async () => {
		server.answer({ 'lishs.list': { ...LIST, ...busy }, 'transfer.enableUpload': { success: false } });
		const { code, err } = await server.run('share', 'resume', FILM.id);
		expect(err).toContain(`Error: ${FILM.id} is being ${what}; repeat the command once`);
		expect(code).toBe(1);
	});
}
