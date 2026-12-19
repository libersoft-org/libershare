import { helperRequestIdentity } from './fixtures/helper-request-v2.ts';
import { describe, expect, it } from 'bun:test';
import { CodedError, ErrorCodes } from '@shared';
import { decodeNetworkHelperRequest, encodeNetworkHelperRequest, executeNetworkHelperRequest, NETWORK_HELPER_EXIT, networkHelperExitCode, networkHelperFailure, parseNetworkHelperResponse } from '../../src/network-helper-protocol.ts';
import { HELPER_TIMEOUT_MS, linuxNetworkHelperArgs, MAC_HELPER_SHELL, macAppBundleRoot, macNetworkHelperScript, networkHelperPath, trustedLinuxHelperMetadata, windowsLauncherFailure, windowsNetworkLauncherPath } from '../../src/network-helper-client.ts';
import { NETWORK_MANAGER_CHECKPOINT_TIMEOUT_SECONDS } from '../../src/system-network-linux.ts';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { assertWindowsRequestOwner, parseWindowsRequestFileName, windowsCurrentProcessIdentity, windowsHelperParameters, WINDOWS_LAUNCHER_EXIT, windowsPowerShellPath, windowsProcessImagePath, windowsProgramFilesPath, windowsRequestFileHeld, windowsRequestFileName, windowsSystemEnvironment, writeWindowsRequestFile, elevationClock } from '../../src/network-helper-windows.ts';
import { trustIdentity, type TrustedFileIdentity } from '../../src/network-helper-integrity.ts';
import { elevatedSaveBudget, runElevatedSave } from '../../src/system-time-helper.ts';
import { remainingSaveBudget, SAVE_BUDGET_MS } from '../../src/system-time-common.ts';
import type { SystemTimeChanges } from '@shared';

/** A baseline of the exact shape the backend builds, which every request has to carry. */
const baseline = { mode: 'dhcp' as const, address: null, prefixLength: null, gateway: null, dns: [] };

describe('network helper protocol', () => {
	it('round-trips one validated IPv4 operation', () => {
		const request = { ...helperRequestIdentity, operation: 'applyIPv4' as const, interfaceID: 'eth0', config: { mode: 'static' as const, address: '192.0.2.10', prefixLength: 24, gateway: '192.0.2.1', dns: ['192.0.2.53'] }, expected: baseline };
		expect(decodeNetworkHelperRequest(encodeNetworkHelperRequest(request))).toEqual(request);
	});

	it('rejects unknown operations, unsafe interfaces, and invalid network data', () => {
		for (const request of [
			{ ...helperRequestIdentity, operation: 'shell', interfaceID: 'eth0', config: { mode: 'dhcp' } },
			{ ...helperRequestIdentity, operation: 'applyIPv4', interfaceID: 'bad\nname', config: { mode: 'dhcp' } },
			{ ...helperRequestIdentity, operation: 'applyIPv4', interfaceID: 'eth0', config: { mode: 'static', address: '0.0.0.0', prefixLength: 24 } },
		]) {
			const encoded = Buffer.from(JSON.stringify(request)).toString('base64url');
			expect(() => decodeNetworkHelperRequest(encoded)).toThrow();
		}
	});

	it('dispatches only the typed apply operation', async () => {
		const calls: unknown[] = [];
		const request = decodeNetworkHelperRequest(encodeNetworkHelperRequest({ ...helperRequestIdentity, operation: 'applyIPv4', interfaceID: 'eth0', config: { mode: 'dhcp' }, expected: baseline }));
		const result = await executeNetworkHelperRequest(request, async (interfaceID, config, expected) => {
			calls.push({ interfaceID, config, expected });
			return { interfaces: [], primaryID: null, detail: 'full', known: true, capabilities: { ipv4: true, wifi: false, staticGatewayRequired: false } };
		});
		expect(calls).toEqual([{ interfaceID: 'eth0', config: { mode: 'dhcp' }, expected: baseline }]);
		expect(result).toEqual({ ok: true });
		expect(parseNetworkHelperResponse(JSON.stringify(result))).toEqual(result);
	});

	it('carries the baseline the change was built on into the privileged apply', async () => {
		// The authorization prompt can stay open for a long time; the helper must
		// re-check the baseline against its own fresh read, so it has to receive it.
		const expected = { mode: 'static' as const, address: '192.0.2.10', prefixLength: 24, gateway: '192.0.2.1', dns: ['192.0.2.53'] };
		const request = decodeNetworkHelperRequest(encodeNetworkHelperRequest({ ...helperRequestIdentity, operation: 'applyIPv4', interfaceID: 'eth0', config: { mode: 'dhcp' }, expected }));
		expect(request.operation === 'applyIPv4' && request.expected).toEqual(expected);
		const seen: unknown[] = [];
		await executeNetworkHelperRequest(request, async (_interfaceID, _config, baseline) => {
			seen.push(baseline);
			return null;
		});
		expect(seen).toEqual([expected]);
	});

	it('outlives the longest NetworkManager transaction it may have to wait for', () => {
		// Killing the helper before the checkpoint window closes would abandon a
		// rollback in progress and publish a state that is still changing.
		expect(HELPER_TIMEOUT_MS).toBeGreaterThan(NETWORK_MANAGER_CHECKPOINT_TIMEOUT_SECONDS * 1000);
	});

	it('rejects a baseline that is not exactly the shape the backend builds', () => {
		const base = { ...helperRequestIdentity, operation: 'applyIPv4', interfaceID: 'eth0', config: { mode: 'dhcp' } };
		for (const expected of [undefined, null, [], 'x', { mode: 'static' }, { mode: 'bogus', address: null, prefixLength: null, gateway: null, dns: [] }, { mode: 'dhcp', address: null, prefixLength: null, gateway: null, dns: [], extra: 1 }, { mode: 'dhcp', address: 'x'.repeat(65), prefixLength: null, gateway: null, dns: [] }, { mode: 'dhcp', address: null, prefixLength: 33, gateway: null, dns: [] }, { mode: 'dhcp', address: null, prefixLength: null, gateway: null, dns: 'nope' }, { mode: 'dhcp', address: null, prefixLength: null, gateway: null, dns: [1] }]) {
			expect(() => decodeNetworkHelperRequest(Buffer.from(JSON.stringify({ ...base, expected })).toString('base64url'))).toThrow('baseline');
		}
	});

	it('rejects extra request fields and malformed helper responses', () => {
		const extra = Buffer.from(JSON.stringify({ ...helperRequestIdentity, operation: 'applyIPv4', interfaceID: 'eth0', config: { mode: 'dhcp' }, expected: baseline, command: 'whoami' })).toString('base64url');
		expect(() => decodeNetworkHelperRequest(extra)).toThrow();
		for (const response of ['{"ok":true,"state":{}}', '{"ok":false,"error":"bad\\nline"}', '{"ok":true,"extra":1}', 'x'.repeat(4097)]) expect(() => parseNetworkHelperResponse(response)).toThrow();
	});

	it('returns a bounded error instead of leaking a stack trace', async () => {
		const request = decodeNetworkHelperRequest(encodeNetworkHelperRequest({ ...helperRequestIdentity, operation: 'applyIPv4', interfaceID: 'eth0', config: { mode: 'dhcp' }, expected: baseline }));
		const result = await executeNetworkHelperRequest(request, async () => {
			throw new Error('x'.repeat(2000));
		});
		expect(result).toMatchObject({ ok: false });
		if (result.ok) throw new Error('expected failure');
		expect(result.error.length).toBeLessThanOrEqual(500);
		expect(result.error).not.toContain('network-helper.test.ts');
	});

	it('carries the stale-form refusal back across the privilege boundary', async () => {
		// The screen reloads the form only on this exact code; a generic failure
		// would let the same stale values be saved on the next attempt.
		const request = decodeNetworkHelperRequest(encodeNetworkHelperRequest({ ...helperRequestIdentity, operation: 'applyIPv4', interfaceID: 'eth0', config: { mode: 'dhcp' }, expected: baseline }));
		const stale = await executeNetworkHelperRequest(request, async () => {
			throw new CodedError(ErrorCodes.NETCONFIG_STALE, 'interface configuration changed since the form was opened');
		});
		expect(stale).toMatchObject({ ok: false, code: 'NETCONFIG_STALE' });
		if (stale.ok) throw new Error('expected failure');
		expect(stale.error).toContain('changed since the form was opened');
		expect(parseNetworkHelperResponse(JSON.stringify(stale))).toEqual(stale);
		expect(networkHelperExitCode(stale)).toBe(NETWORK_HELPER_EXIT.stale);
		expect(networkHelperExitCode({ ok: false, error: 'x' })).toBe(NETWORK_HELPER_EXIT.rejected);
		expect(networkHelperExitCode({ ok: true })).toBe(NETWORK_HELPER_EXIT.applied);
		const failure = windowsLauncherFailure(NETWORK_HELPER_EXIT.stale);
		expect(failure.code).toBe('NETCONFIG_STALE');
		const foreign = await executeNetworkHelperRequest(request, async () => {
			throw new CodedError(ErrorCodes.INTERNAL_ERROR, 'not a network code');
		});
		expect(foreign).toEqual({ ok: false, error: 'INTERNAL_ERROR: not a network code' });
		for (const text of ['{"ok":false,"error":"x","code":"INTERNAL_ERROR"}', '{"ok":false,"error":"x","code":1}', '{"ok":true,"code":"NETCONFIG_STALE"}']) expect(() => parseNetworkHelperResponse(text)).toThrow();
	});

	it('shapes a decode failure into the same bounded response as an apply failure', () => {
		// A request that never decodes must not escape as a runtime stack trace:
		// on Linux the helper's stderr is what the UI shows as the reason.
		let thrown: unknown;
		try {
			decodeNetworkHelperRequest(Buffer.from(JSON.stringify({ ...helperRequestIdentity, operation: 'shell', interfaceID: 'eth0', config: { mode: 'dhcp' } })).toString('base64url'));
		} catch (error) {
			thrown = error;
		}
		const response = networkHelperFailure(thrown);
		expect(response).toEqual({ ok: false, error: 'unsupported network helper operation' });
		expect(parseNetworkHelperResponse(JSON.stringify(response))).toEqual(response);
		expect(networkHelperFailure(new Error(`bad\nline${'x'.repeat(900)}`)).ok).toBe(false);
		expect(networkHelperFailure(new Error('')).error).toBe('network change failed');
	});
});

describe('windows launcher outcomes', () => {
	it('tells a cancelled prompt apart from a failed change', () => {
		expect(windowsLauncherFailure(WINDOWS_LAUNCHER_EXIT.cancelled).error).toContain('cancelled');
		expect(windowsLauncherFailure(WINDOWS_LAUNCHER_EXIT.denied).error).toContain('may not elevate');
		expect(windowsLauncherFailure(WINDOWS_LAUNCHER_EXIT.timeout).error).toContain('timed out');
		expect(windowsLauncherFailure(WINDOWS_LAUNCHER_EXIT.untrusted).error).toContain('not trusted');
		expect(windowsLauncherFailure(NETWORK_HELPER_EXIT.rejected).error).toContain('could not apply');
	});

	it('falls back to one generic reason for an unmapped or absent exit code', () => {
		for (const code of [null, undefined, 1, 255, 'boom']) expect(windowsLauncherFailure(code)).toEqual({ ok: false, error: 'the privileged network helper failed' });
	});

	it('reserves launcher codes that cannot collide with the helper', () => {
		// 0 = applied and 10 = helper rejected the change both come from the helper
		// itself, so the launcher's own reasons must live outside that set.
		for (const helperCode of Object.values(NETWORK_HELPER_EXIT)) expect(Object.values(WINDOWS_LAUNCHER_EXIT)).not.toContain(helperCode);
		expect(new Set(Object.values(WINDOWS_LAUNCHER_EXIT)).size).toBe(4);
	});
});

/**
 * The Windows trust check is 9-14 seconds of reading three single-file runtime builds, and
 * after the host clock was set the same read measured 167 seconds while the system-time lock
 * was held - so a save has to be able to recognise a verification it already made. The
 * identity is what decides that, which makes "it changes whenever the file does" the whole
 * contract.
 */
describe('trusted binary identity', () => {
	const file = (overrides: Partial<TrustedFileIdentity> = {}): TrustedFileIdentity => ({ path: 'C:\\Program Files\\LiberShare\\lish-network-helper.exe', size: 118_077_944, mtimeMs: 1_760_000_000_000, ctimeMs: 1_760_000_000_000, ino: 42, ...overrides });

	it('is stable for the same files', () => {
		expect(trustIdentity([file()])).toBe(trustIdentity([file()]));
		expect(trustIdentity([file(), file({ path: 'b.exe' })])).toBe(trustIdentity([file(), file({ path: 'b.exe' })]));
	});

	it('changes when anything about a file changes', () => {
		const base = trustIdentity([file()]);
		for (const changed of [file({ size: 118_077_945 }), file({ mtimeMs: 1_760_000_000_001 }), file({ ctimeMs: 1_760_000_000_001 }), file({ ino: 43 }), file({ path: 'other.exe' })]) {
			expect(trustIdentity([changed])).not.toBe(base);
		}
	});

	/** Windows paths are case-insensitive, so the same file reached by a differently cased path is the same file. */
	it('ignores path case', () => {
		expect(trustIdentity([file({ path: 'C:\\PROGRAM FILES\\X.EXE' })])).toBe(trustIdentity([file({ path: 'c:\\program files\\x.exe' })]));
	});

	it('distinguishes a different set or order of files', () => {
		const a = file({ path: 'a.exe' });
		const b = file({ path: 'b.exe' });
		expect(trustIdentity([a, b])).not.toBe(trustIdentity([b, a]));
		expect(trustIdentity([a, b])).not.toBe(trustIdentity([a]));
		expect(trustIdentity([])).toBe('');
	});

	/** A bigint inode (what `stat({ bigint: true })` answers) must not read as a different file. */
	it('treats an equal inode as equal whether it arrives as a number or a bigint', () => {
		expect(trustIdentity([file({ ino: 42n })])).toBe(trustIdentity([file({ ino: 42 })]));
	});
});

describe('network helper launch commands', () => {
	const request = 'eyJ2ZXJzaW9uIjoxfQ';

	it('hands the Windows helper one readable file path instead of an encoded request', () => {
		// UAC shows this command line to the user under "Program location".
		const file = 'C:\\Users\\alice\\AppData\\Local\\LiberShare\\network-request.json';
		expect(windowsHelperParameters(file)).toBe(`--request-file "${file}"`);
		expect(windowsHelperParameters(file)).not.toContain(request);
		expect(() => windowsHelperParameters(`${file}" --request ${request}`)).toThrow();
		expect(() => windowsHelperParameters('network-request.json')).toThrow();
		expect(() => windowsHelperParameters(`C:\\x\n.json`)).toThrow();
	});

	it('freezes the request file until the launcher releases it', () => {
		if (process.platform !== 'win32') return;
		const path = join(tmpdir(), `lish-request-${process.pid}.json`);
		const guard = writeWindowsRequestFile(path, '{"version":1}');
		try {
			expect(() => writeFileSync(path, 'tampered')).toThrow();
			expect(() => unlinkSync(path)).toThrow();
			expect(readFileSync(path, 'utf8')).toBe('{"version":1}');
			// The same lock is what tells the elevated helper its launcher is still
			// waiting for the answer.
			expect(windowsRequestFileHeld(path)).toBe(true);
		} finally {
			guard.release();
		}
		expect(existsSync(path)).toBe(false);
	});

	it('reports a request file nobody holds any more', () => {
		if (process.platform !== 'win32') return;
		// UAC leaves its prompt on screen after the launcher is killed, and the file
		// it left behind is unprotected. Approving that prompt must not apply a
		// change the backend already gave up on.
		const path = join(tmpdir(), `lish-orphan-${process.pid}.json`);
		writeFileSync(path, '{"version":1}');
		try {
			expect(windowsRequestFileHeld(path)).toBe(false);
		} finally {
			unlinkSync(path);
		}
		expect(windowsRequestFileHeld(path)).toBe(false);
	});

	it('names a request file after the launcher that wrote it', () => {
		const identity = { pid: 4321, created: 0x1dc9a3b4c5d6e7fn };
		const name = windowsRequestFileName(identity);
		expect(parseWindowsRequestFileName(name)).toEqual(identity);
		expect(parseWindowsRequestFileName(['C:', 'Users', 'alice', 'AppData', 'Local', 'LiberShare', name].join(win32.sep))).toEqual(identity);
		// Two launchers, and a launcher and a file an earlier one left behind, never
		// share a name.
		expect(windowsRequestFileName(identity)).not.toBe(name);
		// A name nothing wrote carries no owner, so nothing can be verified about it.
		for (const foreign of ['network-request.json', 'network-request-4321-1dc-.json', 'network-request-4321-nothex-00112233445566778899aabbccddeeff.json', `network-request-99999999999-1dc-${'0'.repeat(32)}.json`]) expect(parseWindowsRequestFileName(foreign)).toBeNull();
	});

	it('resolves a live process and refuses a stale identity', () => {
		if (process.platform !== 'win32') return;
		const identity = windowsCurrentProcessIdentity();
		expect(identity.pid).toBe(process.pid);
		expect(windowsProcessImagePath(identity)?.toLowerCase()).toBe(process.execPath.toLowerCase());
		// A process id says nothing on its own: Windows hands it out again once the
		// process is gone, so the creation time is what makes it an identity.
		expect(windowsProcessImagePath({ pid: identity.pid, created: identity.created + 1n })).toBeNull();
		expect(windowsProcessImagePath({ pid: 0xffffffe, created: identity.created })).toBeNull();
	});

	it('refuses a request whose launcher cannot be verified', async () => {
		if (process.platform !== 'win32') return;
		const unnamed = join(tmpdir(), `lish-unnamed-${process.pid}.json`);
		writeFileSync(unnamed, '{"version":1}');
		try {
			await expect(assertWindowsRequestOwner(unnamed)).rejects.toThrow('not named by a launcher');
			// A well-formed name is only a claim. This test process is not the
			// installed launcher, so the claim fails on the running process too.
			await expect(assertWindowsRequestOwner(join(tmpdir(), windowsRequestFileName({ pid: 0xffffffe, created: 1n })))).rejects.toThrow();
		} finally {
			unlinkSync(unnamed);
		}
	});

	it('sweeps request files an earlier launcher left behind', () => {
		if (process.platform !== 'win32') return;
		const directory = join(tmpdir(), `lish-sweep-${process.pid}`);
		const leftover = join(directory, windowsRequestFileName({ pid: 4321, created: 1n }));
		const held = join(directory, windowsRequestFileName({ pid: 4322, created: 2n }));
		const guard = writeWindowsRequestFile(held, '{"version":1}');
		try {
			writeFileSync(leftover, '{"version":1}');
			const next = writeWindowsRequestFile(join(directory, windowsRequestFileName(windowsCurrentProcessIdentity())), '{"version":1}');
			try {
				// A launcher killed while its prompt was up never deletes its own file.
				expect(existsSync(leftover)).toBe(false);
				// One a live launcher still holds is not swept out from under it.
				expect(existsSync(held)).toBe(true);
			} finally {
				next.release();
			}
		} finally {
			guard.release();
		}
	});

	it('reads Program Files through the Windows known-folder API', () => {
		if (process.platform === 'win32') {
			expect(windowsProgramFilesPath()).toMatch(/^[A-Z]:\\/i);
			expect(windowsPowerShellPath()).toMatch(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
			const env = windowsSystemEnvironment();
			expect(env['PATH']).not.toContain(process.cwd());
			expect(env['PSModulePath']).toBeUndefined();
		} else expect(() => windowsProgramFilesPath()).toThrow('unavailable');
	});

	it('uses the system authorization dialog on macOS', () => {
		const script = macNetworkHelperScript();
		expect(script).toContain('with administrator privileges');
		expect(script).toContain('quoted form of helperPath');
		expect(script).toContain('quoted form of shellProgram');
		expect(script).not.toContain(request);
		expect(MAC_HELPER_SHELL).toContain('/usr/bin/codesign --verify --strict');
		expect(MAC_HELPER_SHELL).toContain('unset TZ;');
		expect(MAC_HELPER_SHELL).toContain('TeamIdentifier=');
		expect(MAC_HELPER_SHELL).toContain('Identifier=');
		expect(MAC_HELPER_SHELL).toContain('/usr/bin/shasum -a 256');
		expect(MAC_HELPER_SHELL).toContain('/usr/bin/mktemp -d /private/var/tmp/');
	});

	it('uses pkexec with a fixed executable and stdin on Linux', () => {
		expect(linuxNetworkHelperArgs('/opt/libershare/lish-network-helper')).toEqual(['/opt/libershare/lish-network-helper', '--stdin']);
	});

	it('never resolves a Linux helper from the application directory', () => {
		expect(networkHelperPath('linux', '/tmp/.mount_LiberShare/lish-backend')).toBe('/usr/libexec/libershare/lish-network-helper');
		expect(networkHelperPath('win32', 'C:\\Program Files\\LiberShare\\lish-backend.exe')).toBe('C:\\Program Files\\LiberShare\\lish-network-helper.exe');
		expect(windowsNetworkLauncherPath('C:\\Program Files\\LiberShare\\lish-backend.exe')).toBe('C:\\Program Files\\LiberShare\\lish-network-launcher.exe');
	});

	it('accepts only a root-owned regular Linux helper without group or other writes', () => {
		expect(trustedLinuxHelperMetadata(0, 0o100755, true)).toBe(true);
		expect(trustedLinuxHelperMetadata(1000, 0o100755, true)).toBe(false);
		expect(trustedLinuxHelperMetadata(0, 0o100775, true)).toBe(false);
		expect(trustedLinuxHelperMetadata(0, 0o100755, false)).toBe(false);
	});

	it('recognises only system Applications bundles on macOS', () => {
		expect(macAppBundleRoot('/Applications/LiberShare.app/Contents/Resources/lish-network-helper')).toBe('/Applications/LiberShare.app');
		expect(macAppBundleRoot('/Users/alice/Applications/LiberShare.app/Contents/Resources/lish-network-helper')).toBeNull();
		expect(macAppBundleRoot('/tmp/LiberShare.app/Contents/Resources/lish-network-helper')).toBeNull();
	});
});

describe('the clock the elevation wait measures against', () => {
	/**
	 * The bug this exists for: the deadline was `Date.now()`, and the helper being waited
	 * on may be setting the WALL clock. Measured on Windows 11 - a hand-set clock 1 h 47 min
	 * ahead made the very next poll look like a 180-second timeout, so a clock change that
	 * HAD been applied came back as `the privileged helper timed out`, and the helper was
	 * terminated on the way out. A wall-clock reading is orders of magnitude larger than a
	 * monotonic one, which is what this tells apart.
	 */
	it('is monotonic, not the wall clock', () => {
		expect(elevationClock()).toBeLessThan(Date.now() / 1000);
	});

	it('moves forward on its own', async () => {
		const before = elevationClock();
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(elevationClock()).toBeGreaterThan(before);
	});
});

/**
 * The caller's wait has to survive the privilege boundary.
 *
 * It did not: the elevated helper opened a budget of its own, so a request that had already
 * spent most of the user's wait queueing behind another save got a fresh allowance the moment
 * it crossed - and the host could be changed after the screen had stopped waiting. Modelled
 * from the reported shape: 190 s in the queue leaves 10 s, the request passes the entry check
 * with that to spare, and the elevated side then spent a 120 s prompt and 35 s of work.
 *
 * The deadline travels as a host UPTIME rather than as a remaining count, because a remaining
 * count is measured before the consent prompt and read after it - the prompt's minutes would
 * go uncounted exactly as they did one layer down - and a wall-clock deadline cannot be used
 * at all here: this is the operation that moves the wall clock.
 */
describe('the deadline an elevated save is handed', () => {
	it('follows the caller when there is one and its own bound when there is not', () => {
		// No deadline at all: a direct writer or a test, so the helper's own bound stands.
		expect(elevatedSaveBudget(undefined, 45_000, 1_000)).toBe(45_000);
		// Plenty left, so the helper's bound is still the smaller of the two.
		expect(elevatedSaveBudget(1_000 + 300, 45_000, 1_000)).toBe(45_000);
		// Less left than the bound: the caller's remainder wins.
		expect(elevatedSaveBudget(1_000 + 10, 45_000, 1_000)).toBe(10_000);
	});

	it('refuses a request whose wait was already over', () => {
		expect(elevatedSaveBudget(1_000, 45_000, 1_000)).toBeNull();
		expect(elevatedSaveBudget(1_000, 45_000, 1_030)).toBeNull();
	});

	/**
	 * The consequence, which is the point: an expired request must not merely stop being
	 * waited for, it must not change anything. The save is never reached.
	 */
	it('changes nothing when the request expired before the helper could start it', async () => {
		const applied: SystemTimeChanges[] = [];
		const answer = await runElevatedSave({ ntpServer: 'ntp.example.org' }, 1_000, 45_000, 1_155, async changes => {
			applied.push(changes);
			return { success: true, outcome: 'ok', message: null };
		});
		expect(applied).toEqual([]);
		expect(answer.success).toBe(false);
		expect(answer.message).toContain('ran out');
		// Nothing ran, so this is the one late answer that can honestly say the host was left
		// alone - neither flag may be set, or the caller reports a half-applied save.
		expect(answer.changed).toBeUndefined();
		expect(answer.stateMayHaveChanged).toBeUndefined();
	});

	/** With time left the save runs, and sees the caller's remainder - not a fresh allowance. */
	it('runs the save under what the caller has left', async () => {
		const seen: Array<number | null> = [];
		// A held clock, so the remainder is the figure under test and not that figure minus
		// however long the call itself took.
		const answer = await runElevatedSave(
			{ ntpServer: 'ntp.example.org' },
			1_010,
			45_000,
			1_000,
			async () => {
				seen.push(remainingSaveBudget());
				return { success: true, outcome: 'ok', message: null };
			},
			() => 0
		);
		expect(answer.success).toBe(true);
		expect(seen).toEqual([10_000]);
		expect(seen[0]!).toBeLessThan(SAVE_BUDGET_MS);
	});

	it('carries the deadline across the encoding and refuses a nonsense one', () => {
		const changes: SystemTimeChanges = { ntpServer: 'ntp.example.org' };
		expect(decodeNetworkHelperRequest(encodeNetworkHelperRequest({ ...helperRequestIdentity, operation: 'applySystemTime', changes, deadlineUptime: 12_345.5 }))).toEqual({ ...helperRequestIdentity, operation: 'applySystemTime', changes, deadlineUptime: 12_345.5 });
		// Absent stays absent, so a caller without a deadline does not acquire one.
		expect(decodeNetworkHelperRequest(encodeNetworkHelperRequest({ ...helperRequestIdentity, operation: 'applySystemTime', changes }))).toEqual({ ...helperRequestIdentity, operation: 'applySystemTime', changes });
		for (const bad of ['soon', -1, Number.NaN, Number.POSITIVE_INFINITY, 1e20, null]) {
			const encoded = Buffer.from(JSON.stringify({ ...helperRequestIdentity, operation: 'applySystemTime', changes, deadlineUptime: bad })).toString('base64url');
			expect(() => decodeNetworkHelperRequest(encoded)).toThrow();
		}
	});
});
