import { describe, expect, it } from 'bun:test';
import { isLocalClientAddress } from '../../../src/api/api.ts';
import { initFsHandlers } from '../../../src/api/fs.ts';

describe('local filesystem client detection', () => {
	const localAddresses = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', '192.0.2.10']);

	it('recognises loopback and host-interface clients as local', () => {
		for (const address of localAddresses) expect(isLocalClientAddress(address, localAddresses)).toBe(true);
	});

	// Root enumeration is stubbed: on Windows the real one probes all 26 drive
	// letters, and a single stale network mapping makes that outlast the test
	// timeout. None of these assertions are about which roots exist.
	const roots = async () => ['/'];

	it('keeps remote clients away from the host filesystem', async () => {
		expect(isLocalClientAddress('198.51.100.25', localAddresses)).toBe(false);
		// Behind a proxy on this machine every client arrives from a local address.
		for (const address of localAddresses) expect(isLocalClientAddress(address, localAddresses, true)).toBe(false);
		const info = await initFsHandlers(async () => false, roots).info({}, { data: { isLocalClient: false } });
		expect(info.localFilesystem).toBe(false);
	});

	it('keeps the host filesystem disabled inside a container', async () => {
		const client = { data: { isLocalClient: true } };
		expect((await initFsHandlers(async () => true, roots).info({}, client)).localFilesystem).toBe(false);
		expect((await initFsHandlers(async () => false, roots).info({}, client)).localFilesystem).toBe(true);
	});

	// The message is asserted, not only the code: without a display Linux refuses with the same
	// code for its own reason, which would let this pass with the check removed.
	it('opens a file only for a client on this machine', async () => {
		const refusal = 'Opening local files requires a client on this machine';
		const path = '/no-such-directory/no-such-file';
		await expect(initFsHandlers(async () => false, roots).open({ path }, { data: { isLocalClient: false } })).rejects.toThrow(refusal);
		await expect(initFsHandlers(async () => false, roots).open({ path })).rejects.toThrow(refusal);
		await expect(initFsHandlers(async () => true, roots).open({ path }, { data: { isLocalClient: true } })).rejects.toThrow(refusal);
	});
});
