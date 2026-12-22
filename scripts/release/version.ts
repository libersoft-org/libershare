import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isNewerVersion, isReleaseVersion } from '../../shared/src/updates.ts';
import { productGithub } from '../../shared/src/product.ts';

/** Repository that publishes the releases, as owner/name. */
export const repo = productGithub.replace('https://github.com/', '');
/** Read a required environment variable. */
export function env(name: string): string {
	const value = process.env[name];
	assert(value, 'Missing ' + name);
	return value;
}

/** Version of a release tag, without its leading v. */
export function version(tag: string): string {
	assert(tag.startsWith('v') && isReleaseVersion(tag.slice(1)), 'Expected vX.Y.Z in the installer range');
	return tag.slice(1);
}

/** Require a full Git object ID. */
export function sha(value: string): string {
	assert(/^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value), 'Expected a full object ID');
	return value;
}

/** Run a command and return its trimmed output. Throws when it fails. */
export function run(cmd: string[], cwd = process.cwd()): string {
	const proc = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
	assert.equal(proc.exitCode, 0, cmd.slice(0, 2).join(' ') + ' failed: ' + proc.stderr.toString().slice(0, 400));
	return proc.stdout.toString().trim();
}

type Package = { name: string; version: string; source?: string };
/** Write the version and commit of a release into a clean checkout. */
export function stamp(root: string, tag: string, commit: string): void {
	const next = version(tag);
	sha(commit);
	const json = join(root, 'shared/src/product.json');
	const manifest = join(root, 'app/Cargo.toml');
	const lock = join(root, 'app/Cargo.lock');
	const product = JSON.parse(readFileSync(json, 'utf8'));
	const toml = readFileSync(manifest, 'utf8');
	const locked = readFileSync(lock, 'utf8');
	const pkg = (Bun.TOML.parse(toml) as { package: Package }).package;
	const app = (Bun.TOML.parse(locked) as { package: Package[] }).package.filter(p => p.name === 'app' && !p.source);
	assert.equal(app.length, 1, 'Expected one local app in Cargo.lock');
	assert.equal(pkg.name, 'app');
	assert.equal(pkg.version, product.version, 'Cargo.toml version');
	assert.equal(app[0]!.version, product.version, 'Cargo.lock version');
	assert(!('release' in product), 'Expected a clean checkout');
	const replace = (s: string, re: RegExp) => {
		assert.equal([...s.matchAll(re)].length, 1, 'Unexpected package layout');
		return s.replace(re, (_, prefix) => prefix + next + '"');
	};
	const nextToml = replace(toml, /^(\[package\]\r?\nname = "app"\r?\nversion = ")[^"]+"$/gm);
	const nextLock = replace(locked, /^(\[\[package\]\]\r?\nname = "app"\r?\nversion = ")[^"]+"$/gm);
	product.version = next;
	product.release = { tag, sha: commit };
	writeFileSync(json, JSON.stringify(product, null, '\t') + '\n');
	writeFileSync(manifest, nextToml);
	writeFileSync(lock, nextLock);
}

interface Run {
	id: number;
	repository: { full_name: string };
	head_repository: { full_name: string };
	workflow_id: number;
	path: string;
	head_branch: string;
	event: string;
	head_sha: string;
	status: string;
	conclusion: string | null;
	run_number: number;
	run_attempt: number;
}

/** Require that the latest CI run of a commit on main passed. */
export function requireCI(runs: Run[], workflow: number, commit: string): Run {
	const matches = runs.filter(r => r.repository?.full_name === repo && r.head_repository?.full_name === repo && r.workflow_id === workflow && r.path === '.github/workflows/ci.yml' && r.event === 'push' && r.head_branch === 'main' && r.head_sha === commit);
	const latest = matches.sort((a, b) => b.run_number - a.run_number || b.run_attempt - a.run_attempt)[0];
	assert(latest?.status === 'completed' && latest.conclusion === 'success', 'Latest main CI for this commit has not passed');
	return latest;
}

/** Call the GitHub API of the release repository. */
export function api(path: string, ...args: string[]): any {
	return JSON.parse(run(['gh', 'api', 'repos/' + repo + '/' + path, ...args]));
}

/** Read all pages of a GitHub API list. */
export function pages(path: string): any[] {
	return api(path + (path.includes('?') ? '&' : '?') + 'per_page=100', '--paginate', '--slurp').flat();
}

/** Require a commit that is on main and passed its CI. */
export function checkMain(commit: string): void {
	sha(commit);
	run(['git', 'merge-base', '--is-ancestor', commit, 'origin/main']);
	const workflow = api('actions/workflows/ci.yml').id;
	const runs = pages('actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=' + commit).flatMap(page => page.workflow_runs);
	const ci = requireCI(runs, workflow, commit);
	const summary = process.env['GITHUB_STEP_SUMMARY'];
	const message = 'Main CI ' + ci.id + ' / attempt ' + ci.run_attempt + ' / ' + commit;
	if (summary) appendFileSync(summary, message + '\n');
	console.log(message);
}

/** Require a tag that still points at the commit, here and on GitHub. Returns the tag object ID. */
export function checkTag(tag: string, commit: string, original?: string, cwd?: string): string {
	version(tag);
	const ref = 'refs/tags/' + tag;
	// On a tag push actions/checkout fetches the tag again by its commit, which turns an annotated tag into a lightweight one.
	run(['git', 'fetch', '--quiet', '--no-tags', 'origin', '+' + ref + ':' + ref], cwd);
	const oid = sha(run(['git', 'rev-parse', '--verify', ref], cwd));
	if (original) assert.equal(oid, sha(original), 'Tag was replaced');
	assert.equal(run(['git', 'ls-remote', '--refs', '--exit-code', 'origin', ref], cwd), oid + '\t' + ref, 'Remote tag changed');
	assert.equal(run(['git', 'rev-parse', ref + '^{commit}'], cwd), sha(commit), 'Tag points at another commit');
	return oid;
}

/** The fields of a GitHub release that identify it. */
export type Release = {
	id: number;
	tag_name: string;
	target_commitish: string;
	draft: boolean;
	prerelease: boolean;
};

/** Refuse a version that is not newer than every stable release. */
export function checkOrder(tag: string, releases: Release[], existing?: number): void {
	const next = version(tag);
	if (!releases.some(r => !r.draft && !r.prerelease)) {
		assert.equal(tag, 'v0.0.1', 'The first stable release must be v0.0.1');
	}
	for (const r of releases) {
		if (r.tag_name === tag) {
			assert(!r.prerelease && r.id === existing, 'Unrelated release already exists for this tag');
		} else if (!r.draft && !r.prerelease) {
			assert(isNewerVersion(next, version(r.tag_name)), 'Newer or equal stable version already exists');
		}
	}
}

/** All checks that must hold before each step that changes the release. */
export function preflight(existing?: number): {
	oid: string;
	releases: Release[];
} {
	const tag = env('RELEASE_TAG');
	const commit = env('BUILD_SHA');
	assert.equal(env('GITHUB_REPOSITORY'), repo);
	assert.equal(env('GITHUB_EVENT_NAME'), 'push');
	assert.equal(env('GITHUB_REF'), 'refs/tags/' + tag);
	assert.equal(run(['git', 'rev-parse', 'HEAD']), commit);
	const event = JSON.parse(readFileSync(env('GITHUB_EVENT_PATH'), 'utf8'));
	assert(event.created && !event.deleted && !event.forced, 'Only newly created tags can release');
	const oid = checkTag(tag, commit, process.env['TAG_OID']);
	assert([oid, commit].includes(event.after) && [oid, commit].includes(env('GITHUB_SHA')), 'Push does not match tag');
	checkMain(commit);
	const releases = pages('releases');
	checkOrder(tag, releases, existing);
	return { oid, releases };
}

/** Set an output of the workflow step. */
export function output(name: string, value: string): void {
	assert(!/[\r\n]/.test(value));
	appendFileSync(env('GITHUB_OUTPUT'), name + '=' + value + '\n');
}

/** Refuse a test key that equals the production key. */
export function separateKeys(test: string, production: string | undefined): void {
	const keyBytes = (value: string) => {
		const key = Buffer.from(Buffer.from(value, 'base64').toString('utf8').trim().split(/\r?\n/)[1] ?? '', 'base64');
		assert(key.length === 42 && key.subarray(0, 2).toString() === 'Ed', 'Invalid public key');
		return key.subarray(10);
	};
	const a = keyBytes(test);
	if (production) assert(!a.equals(keyBytes(production)), 'Use a separate test key');
}

/** Address of the test update manifest, which must not be the public one. */
export function testFeed(): string {
	const url = new URL(env('TEST_FEED'));
	assert(url.protocol === 'https:' && url.pathname.endsWith('/latest.json') && !url.search && !url.hash && !url.username && !url.password && url.hostname !== 'github.com', 'Expected a separate HTTPS test feed');
	return url.href;
}

if (import.meta.main) {
	switch (Bun.argv[2]) {
		case 'prepare': {
			const commit = run(['git', 'rev-parse', 'HEAD']);
			process.env['BUILD_SHA'] = commit;
			output('oid', preflight().oid);
			output('sha', commit);
			output('attempt', env('GITHUB_RUN_ATTEMPT'));
			break;
		}
		case 'test': {
			assert.equal(env('GITHUB_EVENT_NAME'), 'workflow_dispatch');
			assert.equal(env('GITHUB_REF'), 'refs/heads/main');
			assert(isNewerVersion(version(env('TAG_B')), version(env('TAG_A'))), 'B must be newer than A');
			testFeed();
			separateKeys(env('UPDATER_TEST_PUBLIC_KEY'), process.env['UPDATER_PUBLIC_KEY']);
			for (const key of ['SHA_A', 'SHA_B']) checkMain(env(key));
			output('attempt', env('GITHUB_RUN_ATTEMPT'));
			break;
		}
		case 'verify':
			sha(env('TAG_OID'));
			preflight();
			break;
		case 'stamp': {
			const commit = env('BUILD_SHA');
			assert.equal(run(['git', 'rev-parse', 'HEAD']), commit);
			const tag = env('RELEASE_TAG');
			if (process.env['LISH_UPDATE_MODE'] === 'release') checkTag(tag, commit, sha(env('TAG_OID')));
			stamp(process.cwd(), tag, commit);
			break;
		}
		default:
			throw Error('Expected prepare, test, verify or stamp');
	}
}
