import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Utils } from '../../src/utils.ts';

/**
 * A leading `~` stands for the home directory only when it is alone or right before a path
 * separator. `~name` is an ordinary name: joined to the home directory it would name another
 * path, which may even exist.
 */
describe('Utils.expandHome', () => {
	const HOME = '/home/tester';
	const saved = { HOME: process.env['HOME'], USERPROFILE: process.env['USERPROFILE'] };

	beforeEach(() => {
		process.env['HOME'] = HOME;
		delete process.env['USERPROFILE'];
	});
	afterEach(() => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	it('expands the tilde alone and before a slash', () => {
		for (const platform of ['linux', 'darwin', 'win32'] as const) {
			expect(Utils.expandHome('~', platform)).toBe(HOME);
			expect(Utils.expandHome('~/', platform)).toBe(`${HOME}/`);
			expect(Utils.expandHome('~/data/set', platform)).toBe(`${HOME}/data/set`);
		}
	});

	it('leaves a name that only starts with a tilde as it is', () => {
		for (const platform of ['linux', 'darwin', 'win32'] as const) {
			for (const path of ['~backup/data', '~2', '~~/data', '~.lish', '~ /data']) expect(Utils.expandHome(path, platform)).toBe(path);
		}
	});

	it('takes a backslash after the tilde for a separator on Windows only', () => {
		expect(Utils.expandHome('~\\data\\set', 'win32')).toBe(`${HOME}\\data\\set`);
		// Elsewhere a backslash is a character of the name.
		expect(Utils.expandHome('~\\data', 'linux')).toBe('~\\data');
		expect(Utils.expandHome('~\\data', 'darwin')).toBe('~\\data');
	});

	it('leaves a tilde anywhere else alone', () => {
		for (const path of ['/data/~/set', 'data/~', './~/set', '', 'C:\\data\\~\\set']) expect(Utils.expandHome(path)).toBe(path);
	});

	it('takes the home directory from USERPROFILE when HOME is not set', () => {
		delete process.env['HOME'];
		process.env['USERPROFILE'] = 'C:\\Users\\tester';
		expect(Utils.expandHome('~\\data', 'win32')).toBe('C:\\Users\\tester\\data');
	});

	it('returns the path as typed when no home directory is known', () => {
		delete process.env['HOME'];
		expect(Utils.expandHome('~/data')).toBe('~/data');
	});

	it('follows the running system when none is named', () => {
		expect(Utils.expandHome('~\\data')).toBe(process.platform === 'win32' ? `${HOME}\\data` : '~\\data');
	});
});
