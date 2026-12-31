import { expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';
import { resolvePath, type ResolvePathDeps } from '../path-utils';

/** The path rules of one operating system, with a fixed working directory and home. */
function platform(path: ResolvePathDeps['path'], cwd: string, home: string): ResolvePathDeps {
	return { path, cwd: () => cwd, home: () => home };
}

const windows = platform(win32, 'C:\\work\\demo', 'C:\\Users\\tester');
const linux = platform(posix, '/work/demo', '/home/tester');

it('leaves a fully qualified Windows path as the user typed it', () => {
	for (const path of ['C:\\data\\file.txt', 'C:/data/file.txt', 'D:\\', '\\\\server\\share\\file.txt', '\\\\?\\C:\\data\\file.txt', 'C:\\data\\CLI Demo\\žluťoučký soubor.txt']) expect(resolvePath(path, windows)).toBe(path);
});

it('gives a Windows path without a drive the drive of the working directory', () => {
	const other = platform(win32, 'D:\\work', 'C:\\Users\\tester');
	expect(resolvePath('\\data\\file.txt', other)).toBe('D:\\data\\file.txt');
	expect(resolvePath('/data/file.txt', other)).toBe('D:\\data\\file.txt');
	expect(resolvePath('\\', other)).toBe('D:\\');
	expect(resolvePath('/', other)).toBe('D:\\');
	const share = platform(win32, '\\\\server\\share\\work', 'C:\\Users\\tester');
	expect(resolvePath('\\data\\file.txt', share)).toBe('\\\\server\\share\\data\\file.txt');
});

it('resolves a relative Windows path against the working directory', () => {
	expect(resolvePath('data\\file.txt', windows)).toBe('C:\\work\\demo\\data\\file.txt');
	expect(resolvePath('data/file.txt', windows)).toBe('C:\\work\\demo\\data\\file.txt');
	expect(resolvePath('..\\other\\file.txt', windows)).toBe('C:\\work\\other\\file.txt');
	expect(resolvePath('.', windows)).toBe('C:\\work\\demo');
	expect(resolvePath('my data\\žluťoučký.txt', windows)).toBe('C:\\work\\demo\\my data\\žluťoučký.txt');
	// A drive letter without a separator names the current directory of that drive.
	expect(resolvePath('C:file.txt', windows)).toBe('C:\\work\\demo\\file.txt');
});

it('keeps an absolute POSIX path and resolves a relative one', () => {
	expect(resolvePath('/tmp/file.txt', linux)).toBe('/tmp/file.txt');
	expect(resolvePath('/tmp/link/../file.txt', linux)).toBe('/tmp/link/../file.txt');
	expect(resolvePath('data/file.txt', linux)).toBe('/work/demo/data/file.txt');
	expect(resolvePath('./file.txt', linux)).toBe('/work/demo/file.txt');
	expect(resolvePath('', linux)).toBe('/work/demo');
});

it('leaves it to the server where a .. in a relative POSIX path leads', () => {
	expect(resolvePath('../file.txt', linux)).toBe('/work/demo/../file.txt');
	expect(resolvePath('link/../file.txt', linux)).toBe('/work/demo/link/../file.txt');
	expect(resolvePath('link/..', platform(posix, '/', '/home/tester'))).toBe('/link/..');
	// Names that only look like it.
	expect(resolvePath('data/..file/a...txt', linux)).toBe('/work/demo/data/..file/a...txt');
});

it.skipIf(process.platform === 'win32')('names the file the user means behind a linked directory', () => {
	const base = mkdtempSync(join(tmpdir(), 'libershare-paths-'));
	try {
		mkdirSync(join(base, 'real', 'inner'), { recursive: true });
		symlinkSync('real/inner', join(base, 'link'));
		writeFileSync(join(base, 'real', 'text'), 'meant');
		writeFileSync(join(base, 'text'), 'other');
		expect(readFileSync(resolvePath('link/../text', platform(posix, base, '/home/tester')), 'utf8')).toBe('meant');
	} finally {
		rmSync(base, { recursive: true });
	}
});

it('treats a backslash and a drive letter as part of a POSIX file name', () => {
	expect(resolvePath('C:\\data\\file.txt', linux)).toBe('/work/demo/C:\\data\\file.txt');
	expect(resolvePath('\\\\server\\share', linux)).toBe('/work/demo/\\\\server\\share');
});

it('expands a leading tilde to the home directory', () => {
	expect(resolvePath('~', linux)).toBe('/home/tester');
	expect(resolvePath('~/data/file.txt', linux)).toBe('/home/tester/data/file.txt');
	expect(resolvePath('~', windows)).toBe('C:\\Users\\tester');
	expect(resolvePath('~\\data\\file.txt', windows)).toBe('C:\\Users\\tester\\data\\file.txt');
	expect(resolvePath('~/data/file.txt', windows)).toBe('C:\\Users\\tester/data/file.txt');
});

it('does not double the separator when the home directory is a root', () => {
	expect(resolvePath('~/data', platform(posix, '/work', '/'))).toBe('/data');
	expect(resolvePath('~', platform(posix, '/work', '/'))).toBe('/');
	expect(resolvePath('~\\data', platform(win32, 'C:\\work', 'D:\\'))).toBe('D:\\data');
});

it('reads a tilde that is not a whole path segment as a file name', () => {
	expect(resolvePath('~other/file.txt', linux)).toBe('/work/demo/~other/file.txt');
	expect(resolvePath('~other', windows)).toBe('C:\\work\\demo\\~other');
	expect(resolvePath('data/~/file.txt', linux)).toBe('/work/demo/data/~/file.txt');
	// On POSIX the backslash does not end the segment, so this is one odd file name.
	expect(resolvePath('~\\data', linux)).toBe('/work/demo/~\\data');
});

it('uses the rules of the running system when none are given', () => {
	expect(resolvePath('some-relative-name')).toBe(resolve(process.cwd(), 'some-relative-name'));
	expect(resolvePath(process.cwd())).toBe(process.cwd());
});
