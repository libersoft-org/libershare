import { afterEach, expect, it } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkArch, label, verifyType } from '../scripts/package-type.ts';

const script = resolve(import.meta.dir, '../scripts/package-type.ts');
const marker = '__TAURI_BUNDLE_TYPE_VAR_UNK';
const elf = Buffer.alloc(64);
elf.writeUInt32BE(0x7f454c46);
elf[4] = 2;
elf[5] = 1;
elf.writeUInt16LE(62, 18);
const original = Buffer.concat([elf, Buffer.from(marker + '\0__TAURI_BUNDLE_TYPE_VAR_MSI')]);
const dirs: string[] = [];

afterEach(() => {
	for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

it('marks independent Linux copies in parallel without changing portable files', async () => {
	const root = mkdtempSync(join(tmpdir(), 'lish-bundle-'));
	dirs.push(root);
	const input = join(root, 'input');
	writeFileSync(input, original);
	const formats = ['deb', 'rpm', 'appimage'] as const;
	await Promise.all(
		formats.map(async format => {
			const file = join(root, format);
			copyFileSync(input, file);
			const proc = Bun.spawn([process.execPath, script, 'linux', 'x86_64', input, format, file]);
			expect(await proc.exited).toBe(0);
			const bytes = readFileSync(file);
			expect(bytes.length).toBe(original.length);
			verifyType(original, bytes, format);
			expect(() => verifyType(original, bytes, 'portable')).toThrow();
		})
	);
	expect(readFileSync(input)).toEqual(original);
	expect(Bun.spawnSync([process.execPath, script, 'linux', 'x86_64', input, 'deb', input]).exitCode).not.toBe(0);
	expect(readFileSync(input)).toEqual(original);
});

it('rejects missing and ambiguous markers, the wrong architecture and switched installers', () => {
	expect(() => label(elf, 'deb')).toThrow('exactly one');
	expect(() => label(Buffer.concat([original, original]), 'deb')).toThrow('exactly one');
	expect(() => checkArch(original, 'linux', 'aarch64')).toThrow('aarch64');
	expect(() => verifyType(original, label(original, 'nsis'), 'msi')).toThrow('MSI');
	expect(() => verifyType(original, label(original, 'msi'), 'nsis')).toThrow('NSS');
});

// Windows ships bsdtar as tar.exe. On Linux the packaging image provides bsdtar.
const tar = Bun.which('bsdtar') || (process.platform !== 'linux' ? Bun.which('tar') : null);
it.skipIf(!tar || !Bun.which('sh') || !Bun.which('xz'))('portable ZIP and pacman payloads retain the unpatched slot', () => {
	const root = mkdtempSync(join(tmpdir(), 'lish-portable-'));
	dirs.push(root);
	for (const dir of ['staging/usr/bin', 'work', 'zip', 'backend/build']) mkdirSync(join(root, dir), { recursive: true });
	writeFileSync(join(root, 'staging/usr/bin/demo'), original);
	writeFileSync(join(root, 'backend/build/lish-backend'), 'backend');
	const shell = `
		set -eu
		. "$1"
		if ! command -v bsdtar >/dev/null; then bsdtar() { tar "$@"; }; fi
		ROOT_DIR=$PWD FINAL_DIR=$PWD WORK=$PWD/work PKG_STAGING=$PWD/staging ZIP_STAGING=$PWD/zip
		BUILD_RELEASE_DIR=$PKG_STAGING/usr/bin PRODUCT_NAME=Demo PRODUCT_NAME_LOWER=demo
		PRODUCT_VERSION=1.0.0 PRODUCT_WEBSITE=https://example.invalid PKG_PACMAN_ARCH=x86_64 XZ_FLAGS=-0
		_copy_debug_script() { :; }
		_stage_zip_linux
		bsdtar -acf demo.zip -C zip demo lish-backend
		_build_pacman
	`;
	const result = Bun.spawnSync(['sh', '-c', shell, 'sh', resolve(import.meta.dir, '../build-packages.sh').replaceAll('\\', '/')], { cwd: root });
	expect(result.exitCode, result.stderr.toString()).toBe(0);
	for (const [name, path] of [
		['demo.zip', 'demo'],
		['demo-1.0.0-1-x86_64.pkg.tar.xz', 'usr/bin/demo'],
	] as const) {
		const unpacked = Bun.spawnSync([tar!, '-xOf', name, path], { cwd: root });
		expect(unpacked.exitCode, unpacked.stderr.toString()).toBe(0);
		verifyType(original, unpacked.stdout, 'portable');
	}
});
