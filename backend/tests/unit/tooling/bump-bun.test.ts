import { afterAll, beforeAll, expect, it } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Runs the real script in a scratch copy of the pinned files. A local server stands in for the
 * npm registry and a preload answers the checksum download, so nothing leaves this machine.
 */
const REPO = resolve(import.meta.dir, '../../../..');
const PINNED = ['.bun-version', 'app/Dockerfile', 'docker/Dockerfile', 'docker/frontend.Dockerfile', 'docker/README.md', 'scripts/bump-bun.ts'];
const PACKAGES = ['backend', 'frontend', 'cli'];
const dirs: string[] = [];
let registry: ReturnType<typeof Bun.serve>;

beforeAll(() => {
	registry = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		fetch(request) {
			const name = decodeURIComponent(new URL(request.url).pathname.slice(1));
			if (name !== '@types/bun') return new Response('not found', { status: 404 });
			const release = (version: string): object => ({ name, version, dist: { tarball: `${registry.url}bun-${version}.tgz`, integrity: `sha512-${Buffer.alloc(64, version).toString('base64')}` } });
			return Response.json({ name, 'dist-tags': { latest: '9.9.0' }, versions: { '1.0.0': release('1.0.0'), '9.8.7': release('9.8.7'), '9.9.0': release('9.9.0') } });
		},
	});
});
afterAll(() => {
	registry.stop(true);
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function run(cwd: string, args: string[]): Promise<number> {
	const child = Bun.spawn([process.execPath, ...args], { cwd, env: { ...process.env, BUN_CONFIG_REGISTRY: registry.url.href, BUN_INSTALL_CACHE_DIR: join(cwd, '.cache') }, stdout: 'ignore', stderr: 'ignore' });
	return child.exited;
}

/** A tree on Bun types 1.0.0, in which the package named by `broken` needs a missing dependency. */
async function scratch(broken: string | null): Promise<string> {
	const root = mkdtempSync(join(tmpdir(), 'lish-bump-'));
	dirs.push(root);
	for (const path of PINNED) cpSync(join(REPO, path), join(root, path));
	for (const name of PACKAGES) {
		const dir = join(root, name);
		mkdirSync(dir);
		const manifest = (dependencies: object): string => JSON.stringify({ name, dependencies, devDependencies: { '@types/bun': '1.0.0' } }, null, '\t');
		writeFileSync(join(dir, 'package.json'), manifest({}));
		expect(await run(dir, ['install', '--lockfile-only'])).toBe(0);
		if (name === broken) writeFileSync(join(dir, 'package.json'), manifest({ 'no-such-package': '1.0.0' }));
	}
	const sums = ['x64', 'aarch64'].map((arch, i) => `${String(i + 1).repeat(64)}  bun-linux-${arch}.zip`).join('\n');
	writeFileSync(join(root, 'preload.ts'), `globalThis.fetch = async () => new Response(${JSON.stringify(sums)});`);
	return root;
}

function pins(root: string): Record<string, string> {
	const paths = [...PINNED, ...PACKAGES.flatMap(name => [`${name}/package.json`, `${name}/bun.lock`])];
	return Object.fromEntries(paths.map(path => [path, readFileSync(join(root, path), 'utf8')]));
}

const bump = (root: string): Promise<number> => run(root, ['--preload', './preload.ts', 'scripts/bump-bun.ts', '9.8.7']);

it('moves every pin and lockfile to the given release', async () => {
	const root = await scratch(null);
	expect(await bump(root)).toBe(0);
	const after = pins(root);
	expect(after['.bun-version']).toBe('9.8.7\n');
	for (const path of ['app/Dockerfile', 'docker/Dockerfile', 'docker/frontend.Dockerfile']) expect(after[path], path).toContain('ARG BUN_VERSION=9.8.7');
	expect(after['app/Dockerfile']).toContain(`ARG BUN_SHA256_ARM64=${'2'.repeat(64)}`);
	for (const name of PACKAGES) {
		expect(after[`${name}/package.json`], name).toContain('"@types/bun": "9.8.7"');
		expect(after[`${name}/bun.lock`], name).toContain('@types/bun@9.8.7');
	}
}, 60000);

it('changes nothing when the lockfile of a later package does not resolve', async () => {
	const root = await scratch('frontend');
	const before = pins(root);
	expect(await bump(root)).not.toBe(0);
	expect(pins(root)).toEqual(before);
}, 60000);
