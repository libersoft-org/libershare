import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

type Product = { name: string; version: string };
const app = resolve(import.meta.dir, '..');
const NATIVE = ['nsis', 'msi', 'dmg'];

/** Refuse to build with mismatched versions, a changed update mode or a release without its signing identity. */
export function checkInputs(os: string, version: string, manifest: string, lock: string, env: NodeJS.ProcessEnv): void {
	const mode = env['LISH_UPDATE_MODE'] || '';
	if (!['', 'off', 'notify', 'test', 'release'].includes(mode)) throw Error('Invalid LISH_UPDATE_MODE');
	if (env['LISH_EXPECTED_UPDATE_MODE'] !== undefined && env['LISH_EXPECTED_UPDATE_MODE'] !== (mode || 'auto')) throw Error('Update mode changed in Docker');
	const cargo = Bun.TOML.parse(manifest) as { package: { name: string; version: string } };
	const packages = Bun.TOML.parse(lock) as { package: { name: string; version: string; source?: string }[] };
	const local = packages.package.filter(p => p.name === 'app' && !p.source);
	if (cargo.package.name !== 'app' || cargo.package.version !== version || local.length !== 1 || local[0]?.version !== version) throw Error('Prepare matching product, Cargo.toml and Cargo.lock versions before building');
	if (mode === 'release') {
		if (os === 'macos' && (!env['APPLE_SIGNING_IDENTITY'] || env['APPLE_SIGNING_IDENTITY'] === '-')) throw Error('Missing macOS signing identity');
		if (os === 'windows' && (!env['WINDOWS_CERTIFICATE_THUMBPRINT'] || process.platform !== 'win32')) throw Error('A Windows release requires native Authenticode signing');
	}
}

/** Published file names of one target by package format. */
export function packageNames({ name, version }: Product, os: string, arch: string): Record<string, string> {
	const base = `${name}_${version}_${os}_${arch}`;
	const zip = base + '.zip';
	if (os === 'macos' && ['x86_64', 'aarch64', 'universal'].includes(arch)) return { zip, dmg: base + '.dmg', updater: base + '.app.tar.gz' };
	if (!['x86_64', 'aarch64'].includes(arch)) throw Error('Invalid architecture');
	if (os === 'windows') return { zip, nsis: base + '_setup.exe', msi: base + '.msi' };
	if (os !== 'linux') throw Error('Invalid OS');
	const lower = name.toLowerCase();
	return {
		zip,
		appimage: base + '.AppImage',
		deb: `${lower}_${version}_${arch === 'x86_64' ? 'amd64' : 'arm64'}.deb`,
		rpm: `${lower}-${version}-1.${arch}.rpm`,
		pacman: `${lower}-${version}-1-${arch}.pkg.tar.xz`,
	};
}

function checkFile(path: string): void {
	const stat = lstatSync(path);
	if (!stat.isFile() || !stat.size) throw Error('Missing or empty package: ' + path);
}

/** Delete what the Tauri bundler left in its folders. It only adds files, so an installer of another version would stay. */
export function clearNative(dir: string): void {
	for (const format of NATIVE) rmSync(join(dir, format), { recursive: true, force: true });
}

/** Move a package made by the Tauri bundler to the staging directory under its published name. */
export function collectNative(dir: string, stage: string, product: Product, os: string, arch: string, format: string): void {
	const cpu = arch === 'x86_64' ? 'x64' : os === 'windows' ? 'arm64' : arch;
	const base = `${product.name}_${product.version}_${cpu}`;
	const name = packageNames(product, os, arch)[format];
	const suffix = format === 'nsis' ? '-setup.exe' : format === 'msi' ? '_en-US.msi' : '.dmg';
	if (!name || !NATIVE.includes(format)) throw Error('Invalid Tauri bundle');
	const source = join(dir, format);
	const files = readdirSync(source).filter(f => f.toLowerCase().endsWith(suffix.slice(-4)));
	if (files.length !== 1 || files[0] !== base + suffix) throw Error(`Expected exactly one ${base + suffix} in ${source}`);
	checkFile(join(source, files[0]));
	renameSync(join(source, files[0]), join(stage, name));
}

/** Each target builds in its own empty directory. Publish it to the shared output only once all formats pass. */
export function finish(stage: string, output: string, names: Record<string, string>, formats: string[], results: string): void {
	const lines = results.trim().split(/\r?\n/);
	if (!formats.length || new Set(formats).size !== formats.length || lines.shift() !== 'EXPECTED ' + formats.join(' ')) throw Error('Unexpected format list');
	const files = formats.map(format => {
		const name = names[format];
		if (!name || !lines.includes('OK ' + format) || lines.length !== formats.length) throw Error('Missing or failed format: ' + format);
		checkFile(join(stage, name));
		if (existsSync(join(output, name))) throw Error('Duplicate package: ' + name);
		return name;
	});
	if (readdirSync(stage).length !== files.length) throw Error('Unexpected extra package');
	for (const name of files) renameSync(join(stage, name), join(output, name));
	rmdirSync(stage);
}

if (import.meta.main) {
	const [command, os, arch, ...formats] = Bun.argv.slice(2);
	if (!os || !arch) throw Error('Missing package target');
	const product: Product = JSON.parse(readFileSync(join(app, '../shared/src/product.json'), 'utf8'));
	const names = packageNames(product, os, arch);
	const output = join(app, 'build/release/bundle');
	const stage = join(output, `.stage-${os}-${arch}`);
	const results = join(output, `.build-results-${os}-${arch}`);
	if (command === 'prepare') {
		checkInputs(os, product.version, readFileSync(join(app, 'Cargo.toml'), 'utf8'), readFileSync(join(app, 'Cargo.lock'), 'utf8'), process.env);
		mkdirSync(stage);
		if (formats[0]) clearNative(formats[0]);
		const certificateThumbprint = process.env['WINDOWS_CERTIFICATE_THUMBPRINT']?.replaceAll(' ', '');
		if (os === 'windows' && certificateThumbprint) {
			if (!/^[a-f0-9]{40}$/i.test(certificateThumbprint)) throw Error('Invalid certificate thumbprint');
			const windows = { certificateThumbprint, digestAlgorithm: 'sha256', timestampUrl: 'http://timestamp.digicert.com' };
			writeFileSync(join(app, 'build/windows-sign.json'), JSON.stringify({ bundle: { windows } }));
		}
	} else if (command === 'collect') {
		const [dir, ...native] = formats;
		if (!dir) throw Error('Missing Tauri bundle directory');
		for (const format of native) collectNative(dir, stage, product, os, arch, format);
	} else if (command === 'finish') {
		finish(stage, output, names, formats, readFileSync(results, 'utf8'));
	} else throw Error('Unknown packaging command');
}
