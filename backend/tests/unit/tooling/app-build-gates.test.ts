import { afterAll, expect, it } from 'bun:test';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

const repo = resolve(import.meta.dir, '../../../..');
const roots: string[] = [];

it('every app and helper compilation embeds both native workers', () => {
	for (const path of ['backend/build.sh', 'backend/build.bat', 'app/build-steps.sh', 'app/build.bat', 'docker/Dockerfile']) {
		const commands = readFileSync(join(repo, path), 'utf8')
			.replace(/\\\r?\n/g, ' ')
			.split(/\r?\n/)
			.filter(line => /bun build .*src\/(?:app|network-helper)\.ts(?:\s|$)/.test(line));
		expect(commands.length, path).toBeGreaterThan(0);
		for (const command of commands) {
			expect(command, path).toContain('src/native/worker-runtime.ts');
			expect(command, path).toContain('src/system-network-corewlan-worker.js');
			expect(command, path).toContain('LISH_NATIVE_WORKER_ENTRY=');
			expect(command, path).toContain('LISH_COREWLAN_WORKER_ENTRY=');
			// A file in the folder the program starts in must not change or run code in it.
			for (const file of ['bunfig', 'package-json', 'tsconfig']) expect(command, path).toContain(`--no-compile-autoload-${file}`);
			// A server started by hand may keep its LISH_TOKEN only in the .env of the folder it starts in.
			if (command.includes('src/app.ts')) expect(command, path).not.toContain('--no-compile-autoload-dotenv');
		}
	}
});

// Git Bash puts GNU tar first in PATH, which takes a drive letter for a remote host.
const tar = process.platform === 'win32' ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe') : Bun.which('tar');
const bsdtar = Bun.which('bsdtar') ?? (process.platform !== 'linux' ? tar : null);
it.skipIf(!bsdtar || !Bun.which('xz'))('Pacman payload paths do not start with the metadata dot prefix', () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'lish-pacman-gate-')));
	roots.push(root);
	const staging = join(root, 'staging'),
		work = join(root, 'work'),
		output = join(root, 'output');
	for (const path of [join(staging, 'usr/bin'), work, output]) mkdirSync(path, { recursive: true });
	writeFileSync(join(staging, 'usr/bin/demo'), 'payload');
	const result = Bun.spawnSync(['sh', '-c', 'set -e; bsdtar() { "$BSDTAR_PATH" "$@"; }; . "$1"; _build_pacman', 'sh', join(repo, 'app/build-packages.sh').replaceAll('\\', '/')], {
		env: { ...process.env, BSDTAR_PATH: bsdtar!.replaceAll('\\', '/'), PKG_STAGING: staging.replaceAll('\\', '/'), WORK: work.replaceAll('\\', '/'), FINAL_DIR: output.replaceAll('\\', '/'), PRODUCT_NAME_LOWER: 'demo', PRODUCT_NAME: 'Demo', PRODUCT_VERSION: '0.0.1', PRODUCT_WEBSITE: 'https://example.invalid', PKG_PACMAN_ARCH: 'x86_64', XZ_FLAGS: '-0' },
		stdout: 'pipe',
		stderr: 'pipe',
	});
	expect(result.exitCode, result.stderr.toString()).toBe(0);
	const archive = Bun.spawnSync([bsdtar!, '-tf', join(output, 'demo-0.0.1-1-x86_64.pkg.tar.xz')], { stdout: 'pipe', stderr: 'pipe' });
	expect(archive.exitCode, archive.stderr.toString()).toBe(0);
	const entries = archive.stdout.toString().trim().split(/\r?\n/);
	expect(entries).toContain('.PKGINFO');
	expect(entries).toContain('.MTREE');
	expect(entries).toContain('usr/bin/demo');
	expect(entries.some(path => path.startsWith('./'))).toBe(false);
});
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function build(failure: string, formats = ['zip'], mode = 'off'): { code: number; output: string; packaged: boolean; zipInvoked: boolean; root: string } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'lish-app-gate-')));
	roots.push(root);
	const shellRoot = root.split('\\').join('/');
	for (const dir of ['app/icons', 'app/bundle-scripts', 'app/scripts', 'backend/build', 'frontend/build', 'shared/src', 'bin']) mkdirSync(join(root, dir), { recursive: true });
	for (const name of ['build.sh', 'build-steps.sh', 'build-packages.sh', 'scripts/package-output.ts']) copyFileSync(join(repo, 'app', name), join(root, 'app', name));
	writeFileSync(join(root, 'app/icons/icon.png'), 'cached fixture');
	writeFileSync(join(root, 'frontend/build/index.html'), 'cached fixture');
	writeFileSync(join(root, 'app/Cargo.toml'), '[package]\nname = "app"\nversion = "0.0.1"\n');
	writeFileSync(join(root, 'app/Cargo.lock'), '[[package]]\nname = "app"\nversion = "0.0.1"\n');
	writeFileSync(join(root, 'shared/src/product.json'), '{"name":"Demo","version":"0.0.1"}');
	writeFileSync(join(root, 'app/sync-config.ts'), 'export {};');
	writeFileSync(join(root, 'app/bundle-scripts/debug.sh'), '#!/bin/sh\n');
	const script = (name: string, body: string): void => {
		const path = join(root, name);
		writeFileSync(path, `#!/bin/sh\n${body}\n`);
		chmodSync(path, 0o755);
	};
	script('backend/build.sh', "printf '#!backend' > build/lish-backend; printf '#!helper' > build/lish-network-helper");
	script('bin/bun', `exec '${process.execPath.replaceAll('\\', '/')}' "$@"`);
	script('bin/lipo', '[ "$FAIL_STAGE" != architecture ]');
	script('bin/plutil', 'echo 0.0.1');
	script('bin/rustup', 'exit 0');
	script('bin/jq', 'case "$2" in .name) echo Demo ;; .version) echo 0.0.1 ;; .identifier) echo org.example.demo ;; *) echo https://example.invalid ;; esac');
	script(
		'bin/cargo',
		`count=0
[ ! -f '${shellRoot}/cargo-count' ] || count=$(cat '${shellRoot}/cargo-count')
count=$((count + 1))
printf '%s' "$count" > '${shellRoot}/cargo-count'
printf '%s' "$*" > '${shellRoot}/cargo-args'
if [ "$FAIL_STAGE" = compile ]; then exit 23; fi
base=build/aarch64-apple-darwin/release/bundle
target=$base/macos/Demo.app/Contents/MacOS
if [ "$FAIL_STAGE" != copy ]; then
 mkdir -p "$target"
 printf '#!app' > "$target/Demo"
 cp ../backend/build/lish-* "$target/"
 chmod +x "$target"/*
 if [ "$FAIL_STAGE" = sign ]; then printf resigned >> "$target/lish-network-helper"; fi
fi
if [ "$WANT_DMG" = 1 ]; then
 mkdir -p "$base/dmg"
 printf script > "$base/dmg/bundle_dmg.sh"
 if [ "$FAIL_STAGE" != missing ]; then printf 'fixture' > "$base/dmg/Demo_0.0.1_aarch64.dmg"; fi
fi
exit 0`
	);
	script(
		'bin/zip',
		`printf 'called' > '${shellRoot}/zip-called'
[ "$FAIL_STAGE" != zip ] || exit 25
if [ -n "$ZIP_EXE" ]; then exec "$ZIP_EXE" "$@"; fi
'${tar!.replaceAll('\\', '/')}' -acf "$3" Demo.app debug.sh`
	);
	const env = { ...process.env, APPLE_SIGNING_IDENTITY: '', FAIL_STAGE: failure, ZIP_EXE: Bun.which('zip')?.replaceAll('\\', '/') ?? '', LISH_EXPECTED_UPDATE_MODE: mode, LISH_UPDATE_MODE: mode, WANT_DMG: formats.includes('dmg') ? '1' : '0', PATH: [join(root, 'bin'), dirname(Bun.which('sh')!), process.env['PATH']].join(delimiter) };
	const result = Bun.spawnSync(['sh', join(root, 'app/build.sh'), '--docker-inner', '--inner-os', 'macos', '--inner-arch', 'aarch64', '--format', ...formats], { cwd: root, env, stdout: 'pipe', stderr: 'pipe' });
	const results = join(root, 'app/build/release/bundle/.build-results-macos-aarch64');
	return { root, code: result.exitCode ?? -1, output: result.stdout.toString() + result.stderr.toString() + (existsSync(results) ? readFileSync(results, 'utf8') : ''), packaged: existsSync(join(root, 'app/build/release/bundle/Demo_0.0.1_macos_aarch64.zip')), zipInvoked: existsSync(join(root, 'zip-called')) };
}

it('a changed Dockerfile, for example with a new Bun, never reuses the builder image of an older one', () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'lish-image-gate-')));
	roots.push(root);
	const source = readFileSync(join(repo, 'app/build.sh'), 'utf8').replaceAll('\r', '');
	// A stand-in for Docker: the image is a file that holds the label of the last build.
	const script = `set -e
SCRIPT_DIR=. DOCKER_IMAGE=demo DOCKER_REBUILD=0
docker() {
	case "$1" in
	image) cat image 2>/dev/null ;;
	build)
		while [ "$1" != --label ]; do shift; done
		printf '%s' "\${2#*=}" >image
		echo built >>builds
		;;
	esac
}
${/^build_docker_image\(\) \{\n[\s\S]*?^\}/m.exec(source)![0]}
build_docker_image`;
	const builds = (): number => {
		const result = Bun.spawnSync(['sh', '-c', script], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		return readFileSync(join(root, 'builds'), 'utf8').trim().split('\n').length;
	};
	writeFileSync(join(root, 'Dockerfile'), 'ARG BUN_VERSION=1.4.4\n');
	expect([builds(), builds()]).toEqual([1, 1]);
	writeFileSync(join(root, 'Dockerfile'), 'ARG BUN_VERSION=1.4.5\n');
	expect([builds(), builds()]).toEqual([2, 2]);
	writeFileSync(join(root, 'image'), '');
	expect(builds()).toBe(3);

	const batch = readFileSync(join(repo, 'app/build.bat'), 'utf8').split(/\r?\n/);
	const commands = batch.filter(line => /^\s*docker build /.test(line));
	expect(commands).toHaveLength(2);
	for (const command of commands) expect(command).toContain('--label "org.libershare.dockerfile-sha256=!_dockerfile_sum!"');
	const cached = batch.findIndex(line => line.includes('already exists ^(cached^)'));
	expect(batch[cached - 1]!.trim()).toBe('if "!_image_sum!"=="!_dockerfile_sum!" (');
});

for (const stage of ['compile', 'sign', 'architecture', 'copy', 'zip']) {
	it(`reports failure when the macOS ${stage} step fails`, () => {
		const result = build(stage);
		expect(result.code).not.toBe(0);
		expect(result.output).toContain('FAIL zip');
		expect(result.output).not.toContain('OK zip');
		expect(result.packaged).toBe(false);
		expect(result.zipInvoked).toBe(stage === 'zip');
	});
}

it('builds the macOS ZIP alone with a single app target', () => {
	const result = build('none');
	expect(result.code, result.output).toBe(0);
	expect(readFileSync(join(result.root, 'cargo-count'), 'utf8')).toBe('1');
	expect(readFileSync(join(result.root, 'cargo-args'), 'utf8')).toContain('"targets":["app"]');
	expect(result.output).toContain('OK zip');
	expect(result.packaged).toBe(true);
});

it('keeps the same macOS app for DMG, ZIP and updater and excludes bundler scripts', () => {
	const result = build('none', ['dmg', 'zip'], 'test');
	expect(result.code, result.output).toBe(0);
	expect(readFileSync(join(result.root, 'cargo-count'), 'utf8')).toBe('1');
	expect(readFileSync(join(result.root, 'cargo-args'), 'utf8')).toContain('"targets":["app","dmg"]');
	const dir = join(result.root, 'app/build/release/bundle');
	expect(existsSync(join(dir, 'bundle_dmg.sh'))).toBe(false);
	for (const ext of ['dmg', 'zip', 'app.tar.gz']) expect(existsSync(join(dir, 'Demo_0.0.1_macos_aarch64.' + ext))).toBe(true);
	for (const [binary, contents] of [
		['Demo', 'app'],
		['lish-backend', 'backend'],
		['lish-network-helper', 'helper'],
	] as const) {
		const path = 'Demo.app/Contents/MacOS/' + binary;
		for (const ext of ['zip', 'app.tar.gz']) {
			const archive = join(dir, 'Demo_0.0.1_macos_aarch64.' + ext);
			const command = ext === 'zip' && process.platform !== 'win32' ? ['unzip', '-p', archive, path] : [tar!, '-xOf', archive, path];
			const read = Bun.spawnSync(command);
			expect(read.exitCode, read.stderr.toString()).toBe(0);
			expect(read.stdout.toString()).toBe('#!' + contents);
		}
	}
});

/** Run the outer build script with a stand-in for Docker. `docker run` executes `inner` in the project root. */
function orchestrate(args: string[], options: { inner?: string; uid?: number; env?: Record<string, string> } = {}): { code: number; output: string; runs: string[] } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'lish-app-systems-')));
	roots.push(root);
	for (const dir of ['app/scripts', 'shared/src', 'bin', 'home']) mkdirSync(join(root, dir), { recursive: true });
	for (const name of ['build.sh', 'build-steps.sh', 'build-packages.sh', 'Dockerfile', 'scripts/package-output.ts']) copyFileSync(join(repo, 'app', name), join(root, 'app', name));
	writeFileSync(join(root, 'shared/src/product.json'), '{"name":"Demo","version":"0.0.1"}');
	const log = join(root, 'docker-log').replaceAll('\\', '/');
	for (const [name, body] of [
		['docker', `[ "$1" = run ] || exit 0\nprintf '%s\\n' "$*" >> '${log}'\ncd '${root.replaceAll('\\', '/')}'\n${options.inner ?? ''}`],
		['id', `echo ${options.uid ?? 0}`],
		['uname', 'case "$1" in -m) echo x86_64 ;; *) echo Linux ;; esac'],
	] as const) {
		writeFileSync(join(root, 'bin', name), `#!/bin/sh\n${body}\n`);
		chmodSync(join(root, 'bin', name), 0o755);
	}
	const env = { ...process.env, ...options.env, HOME: join(root, 'home').replaceAll('\\', '/'), PATH: [join(root, 'bin'), dirname(Bun.which('sh')!), process.env['PATH']].join(delimiter) };
	const result = Bun.spawnSync(['sh', join(root, 'app/build.sh'), ...args], { cwd: root, env, stdout: 'pipe', stderr: 'pipe' });
	return { code: result.exitCode ?? -1, output: result.stdout.toString() + result.stderr.toString(), runs: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
}

it('builds only the systems that a requested format belongs to', () => {
	const { output, runs } = orchestrate(['--target', 'x86_64', '--format', 'deb']);
	expect(runs.length, output).toBe(1);
	expect(runs[0]).toContain('--inner-os linux --inner-arch x86_64');
	expect(output).toContain('Skipping windows');
	expect(output).toContain('Skipping macos');
});

it('does not report packages of an incomplete target as published', () => {
	const results = 'app/build/release/bundle/.build-results-linux-x86_64';
	const args = ['--os', 'linux', '--target', 'x86_64', '--format', 'deb', 'rpm'];
	const partial = orchestrate(args, { inner: `printf 'EXPECTED deb rpm\\nOK deb\\nFAIL rpm\\n' > ${results}; exit 1` });
	expect(partial.code).toBe(1);
	expect(partial.output).toContain('0 passed, 2 failed (2 total)');
	expect(partial.output).not.toContain('Succeeded:');
	expect(partial.output).toContain('Built but not published');
	const complete = orchestrate(args, { inner: `printf 'EXPECTED deb rpm\\nOK deb\\nOK rpm\\n' > ${results}` });
	expect(complete.code, complete.output).toBe(0);
	expect(complete.output).toContain('2 passed, 0 failed (2 total)');
});

it('refuses an MSI before it builds anything', () => {
	const { code, output, runs } = orchestrate(['--os', 'windows', '--target', 'x86_64', '--format', 'nsis', 'msi']);
	expect(code).toBe(1);
	expect(output).toContain('MSI packages require Windows');
	expect(runs).toEqual([]);
});

it('suggests a sudo command that keeps the build settings and hides the password', () => {
	const clean = { LISH_UPDATE_MODE: '', WINDOWS_CERTIFICATE_PFX: '', WINDOWS_CERTIFICATE_PASSWORD: '' };
	expect(orchestrate(['--os', 'linux'], { uid: 1000, env: clean }).output).toContain('sudo ./build.sh --os linux\n');
	const { code, output } = orchestrate(['--os', 'linux'], { uid: 1000, env: { ...clean, LISH_UPDATE_MODE: 'notify', WINDOWS_CERTIFICATE_PASSWORD: 'secret' } });
	expect(code).toBe(1);
	expect(output).toContain('sudo --preserve-env=LISH_UPDATE_MODE,WINDOWS_CERTIFICATE_PASSWORD ./build.sh --os linux\n');
	expect(output).not.toContain('secret');
});

it('rejects a missing DMG even when Cargo reports success', () => {
	const result = build('missing', ['dmg', 'zip']);
	expect(result.code).not.toBe(0);
	expect(result.output).not.toContain('OK dmg');
	expect(result.packaged).toBe(false);
});
