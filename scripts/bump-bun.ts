/**
 * Moves every pinned Bun version in the repository to one release.
 *
 *   bun scripts/bump-bun.ts            the latest stable release
 *   bun scripts/bump-bun.ts 1.5.0      a given release
 *
 * Writes `.bun-version` (read by CI), the Bun images and the checksummed download in the
 * Dockerfiles, the Docker README example, `@types/bun` and the three lockfiles.
 * Each pin must be found exactly once and every lockfile must resolve, otherwise nothing is written.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dir, '..');
const typesPackages = ['backend', 'frontend', 'cli'];

async function latestRelease(): Promise<string> {
	const response = await fetch('https://api.github.com/repos/oven-sh/bun/releases/latest', { headers: { Accept: 'application/vnd.github+json' } });
	if (!response.ok) throw new Error(`GitHub releases: HTTP ${response.status}`);
	const tag: unknown = ((await response.json()) as { tag_name?: unknown }).tag_name;
	if (typeof tag !== 'string' || !tag.startsWith('bun-v')) throw new Error(`Unexpected release tag: ${String(tag)}`);
	return tag.slice('bun-v'.length);
}

async function linuxChecksums(version: string): Promise<{ x64: string; aarch64: string }> {
	const response = await fetch(`https://github.com/oven-sh/bun/releases/download/bun-v${version}/SHASUMS256.txt`);
	if (!response.ok) throw new Error(`SHASUMS256.txt for ${version}: HTTP ${response.status}`);
	const sums = new Map<string, string>();
	for (const line of (await response.text()).split('\n')) {
		const match = /^([0-9a-f]{64})\s+(\S+)$/.exec(line.trim());
		if (match) sums.set(match[2]!, match[1]!);
	}
	const x64 = sums.get('bun-linux-x64.zip');
	const aarch64 = sums.get('bun-linux-aarch64.zip');
	if (!x64 || !aarch64) throw new Error(`SHASUMS256.txt for ${version} lacks a Linux archive`);
	return { x64, aarch64 };
}

const version = process.argv[2] ?? (await latestRelease());
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Not a release version: ${version}`);
const sums = await linuxChecksums(version);

const pending = new Map<string, string>();
function edit(path: string, steps: [RegExp, string][]): void {
	const raw = readFileSync(join(repo, path), 'utf8');
	let text = raw;
	for (const [pattern, replacement] of steps) {
		const found = text.match(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'))?.length ?? 0;
		if (found !== 1) throw new Error(`${path}: ${pattern} found ${found} times, expected once`);
		text = text.replace(pattern, replacement);
	}
	pending.set(path, text);
}

edit('app/Dockerfile', [
	[/^ARG BUN_VERSION=.*$/m, `ARG BUN_VERSION=${version}`],
	[/^ARG BUN_SHA256_AMD64=.*$/m, `ARG BUN_SHA256_AMD64=${sums.x64}`],
	[/^ARG BUN_SHA256_ARM64=.*$/m, `ARG BUN_SHA256_ARM64=${sums.aarch64}`],
]);
edit('docker/Dockerfile', [[/^ARG BUN_VERSION=.*$/m, `ARG BUN_VERSION=${version}`]]);
edit('docker/frontend.Dockerfile', [[/^ARG BUN_VERSION=.*$/m, `ARG BUN_VERSION=${version}`]]);
edit('docker/README.md', [[/oven\/bun:[0-9.]+-debian/, `oven/bun:${version}-debian`]]);
// Exact, because a range would take newer types, which let through calls that the pinned Bun does not have.
for (const dir of typesPackages) edit(`${dir}/package.json`, [[/"@types\/bun": "[^"]+"/, `"@types/bun": "${version}"`]]);

pending.set('.bun-version', `${version}\n`);

/** Resolves the new lockfiles in a copy, because a download can fail halfway through. */
function resolveLockfiles(): void {
	const scratch = mkdtempSync(join(tmpdir(), 'bump-bun-'));
	try {
		for (const dir of typesPackages) {
			const copy = join(scratch, dir);
			mkdirSync(copy);
			writeFileSync(join(copy, 'package.json'), pending.get(`${dir}/package.json`)!);
			cpSync(join(repo, dir, 'bun.lock'), join(copy, 'bun.lock'));
			const patches = join(repo, dir, 'patches');
			if (existsSync(patches)) cpSync(patches, join(copy, 'patches'), { recursive: true });
			const install = Bun.spawnSync([process.execPath, 'install', '--lockfile-only'], { cwd: copy, stdout: 'inherit', stderr: 'inherit' });
			if (install.exitCode !== 0) throw new Error(`bun install in ${dir} failed, nothing was changed`);
			pending.set(`${dir}/bun.lock`, readFileSync(join(copy, 'bun.lock'), 'utf8'));
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
resolveLockfiles();

const originals = new Map([...pending.keys()].map(path => [path, readFileSync(join(repo, path))]));
try {
	for (const [path, text] of pending) writeFileSync(join(repo, path), text);
} catch (error) {
	for (const [path, content] of originals) {
		if (!readFileSync(join(repo, path)).equals(content)) writeFileSync(join(repo, path), content);
	}
	throw error;
}
for (const path of pending.keys()) console.log(`updated ${path}`);
console.log(`Run bun install in ${typesPackages.join(', ')} to update node_modules.`);
console.log(`Bun ${version}: install it locally with  curl -fsSL https://bun.sh/install | bash -s "bun-v${version}"`);
