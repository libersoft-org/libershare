import { afterEach, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkArch, label, verifyType } from '../scripts/package-type.ts';
import { checkInputs, clearNative, collectNative, finish, packageNames } from '../scripts/package-output.ts';

const script = resolve(import.meta.dir, '../scripts/package-type.ts');
const marker = '__TAURI_BUNDLE_TYPE_VAR_UNK';
const elf = Buffer.alloc(64);
elf.writeUInt32BE(0x7f454c46);
elf[4] = 2;
elf[5] = 1;
elf.writeUInt16LE(62, 18);
const original = Buffer.concat([elf, Buffer.from(marker + '\0__TAURI_BUNDLE_TYPE_VAR_MSI')]);
const dirs: string[] = [];

it('checks prepared versions and the Docker update mode before a build', () => {
	const cargo = '[package]\r\nname="app"\r\nversion="1.10.0"\r\n';
	const lock = cargo.replace('[package]', '[[package]]');
	const env = { LISH_UPDATE_MODE: 'test', LISH_EXPECTED_UPDATE_MODE: 'test' };
	checkInputs('linux', '1.10.0', cargo, lock, env);
	checkInputs('linux', '1.10.0', cargo, lock, {});
	expect(() => checkInputs('linux', '1.10.0', cargo, lock, { LISH_EXPECTED_UPDATE_MODE: 'release' })).toThrow('Docker');
	expect(() => checkInputs('linux', '1.10.0', cargo, lock, { LISH_UPDATE_MODE: 'unstable' })).toThrow('LISH_UPDATE_MODE');
	expect(() => checkInputs('linux', '1.10.0', cargo, lock + lock, env)).toThrow('Cargo.lock');
	expect(() => checkInputs('linux', '1.10.0', cargo, lock.replace('1.10.0', '1.9.9'), env)).toThrow('Cargo.lock');
	expect(() => checkInputs('windows', '1.10.0', cargo, lock, { LISH_UPDATE_MODE: 'release' })).toThrow('Authenticode');
	expect(() => checkInputs('macos', '1.10.0', cargo, lock, { LISH_UPDATE_MODE: 'release' })).toThrow('identity');
});

it('rejects stale, ambiguous, empty or skipped Windows packages before moving them', () => {
	const root = mkdtempSync(join(tmpdir(), 'lish-output-'));
	dirs.push(root);
	const stage = join(root, 'stage');
	const source = join(root, 'nsis');
	mkdirSync(stage);
	mkdirSync(source);
	const product = { name: 'Demo', version: '1.10.0' };
	const names = packageNames(product, 'windows', 'aarch64');
	const collect = () => collectNative(root, stage, product, 'windows', 'aarch64', 'nsis');
	const file = join(source, 'Demo_1.10.0_arm64-setup.exe');
	const other = join(source, 'Demo_1.9.9_x64-setup.exe');
	writeFileSync(other, 'older');
	expect(collect).toThrow('exactly one');
	writeFileSync(file, 'fixture');
	expect(collect).toThrow('exactly one');
	clearNative(root);
	expect(existsSync(stage) && !existsSync(source)).toBe(true);
	mkdirSync(source);
	writeFileSync(file, '');
	expect(collect).toThrow('empty');
	writeFileSync(file, 'fixture');
	collect();
	const close = (result: string) => finish(stage, root, names, ['nsis'], 'EXPECTED nsis\r\n' + result);
	expect(() => close('SKIP nsis')).toThrow('failed format');
	expect(() => close('OK nsis\nOK nsis')).toThrow('failed format');
	writeFileSync(join(stage, 'extra'), 'x');
	expect(() => close('OK nsis')).toThrow('extra');
	rmSync(join(stage, 'extra'));
	close('OK nsis');
	expect(readFileSync(join(root, 'Demo_1.10.0_windows_aarch64_setup.exe'), 'utf8')).toBe('fixture');
});

afterEach(() => {
	for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

it('marks independent Linux copies in parallel without changing portable files', async () => {
	const root = mkdtempSync(join(tmpdir(), 'lish-bundle-'));
	dirs.push(root);
	mkdirSync(join(root, 'input/usr/bin'), { recursive: true });
	const input = join(root, 'input/usr/bin/demo');
	writeFileSync(input, original);
	const formats = ['deb', 'rpm', 'appimage'] as const;
	const shell = `
		set -eu
		SCRIPT_DIR=$1 PKG_STAGING=$PWD/input PRODUCT_NAME_LOWER=demo BUILD_ARCH=x86_64
		. "$SCRIPT_DIR/build-packages.sh"
		_stage_linux_package "$PWD/$2" "$2"
	`;
	await Promise.all(
		formats.map(async format => {
			mkdirSync(join(root, format));
			const file = join(root, format, 'usr/bin/demo');
			const proc = Bun.spawn(['sh', '-c', shell, 'sh', resolve(import.meta.dir, '..').replaceAll('\\', '/'), format], { cwd: root });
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

// Windows ships bsdtar as tar.exe, but Git Bash puts GNU tar before it. On Linux the packaging image provides bsdtar.
const tar = Bun.which('bsdtar') || (process.platform === 'win32' ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe') : process.platform !== 'linux' ? Bun.which('tar') : null);
it.skipIf(!tar || !Bun.which('sh') || !Bun.which('xz'))('portable ZIP and pacman payloads retain the unpatched slot', () => {
	const root = mkdtempSync(join(tmpdir(), 'lish-portable-'));
	dirs.push(root);
	for (const dir of ['staging/usr/bin', 'work', 'zip', 'backend/build']) mkdirSync(join(root, dir), { recursive: true });
	writeFileSync(join(root, 'staging/usr/bin/demo'), original);
	writeFileSync(join(root, 'backend/build/lish-backend'), 'backend');
	const shell = `
		set -eu
		. "$1"
		if ! command -v bsdtar >/dev/null; then bsdtar() { "$BSDTAR_PATH" "$@"; }; fi
		ROOT_DIR=$PWD FINAL_DIR=$PWD WORK=$PWD/work PKG_STAGING=$PWD/staging ZIP_STAGING=$PWD/zip
		BUILD_RELEASE_DIR=$PKG_STAGING/usr/bin PRODUCT_NAME=Demo PRODUCT_NAME_LOWER=demo
		PRODUCT_VERSION=1.0.0 PRODUCT_WEBSITE=https://example.invalid PKG_PACMAN_ARCH=x86_64 XZ_FLAGS=-0
		_copy_debug_script() { :; }
		_stage_zip_linux
		bsdtar -acf demo.zip -C zip demo lish-backend
		_build_pacman
	`;
	const result = Bun.spawnSync(['sh', '-c', shell, 'sh', resolve(import.meta.dir, '../build-packages.sh').replaceAll('\\', '/')], { cwd: root, env: { ...process.env, BSDTAR_PATH: tar!.replaceAll('\\', '/') } });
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
