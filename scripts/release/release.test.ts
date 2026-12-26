import { afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { assets, assemble, compose, hash, json, matrix, record, verifySignature, type Origin } from './assets.ts';
import { checkOrder, checkTag, repo, requireCI, run, stamp, version, separateKeys } from './version.ts';
import { eventually, matchRelease, remaining, verifyDownload, requireApproval } from './publish.ts';

const dirs: string[] = [];
const temp = () => {
	const path = mkdtempSync(join(tmpdir(), 'lish-artifacts-'));
	dirs.push(path);
	return path;
};
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tag = 'v1.10.0';
const sha = 'a'.repeat(40);
const v = version(tag);
const id: Origin = {
	tag,
	sha,
	tagOid: 'b'.repeat(40),
	runId: 1,
	attempt: 1,
	mode: 'test',
	keyHash: '',
	base: 'https://example.org/files/',
};
const releases = [
	{
		id: 5,
		tag_name: tag,
		target_commitish: sha,
		draft: true,
		prerelease: false,
	},
];

test('accept only the latest passing main workflow on the tagged commit', () => {
	const run = { id: 5, repository: { full_name: repo }, head_repository: { full_name: repo }, workflow_id: 1, path: '.github/workflows/ci.yml', head_branch: 'main', event: 'push', head_sha: sha, status: 'completed', conclusion: 'success', run_number: 1, run_attempt: 1 };
	requireCI([run], 1, sha);
	for (const patch of [{ workflow_id: 2 }, { head_sha: 'b'.repeat(40) }, { event: 'pull_request' }, { head_branch: 'dev' }, { path: 'other.yml' }, { head_repository: { full_name: 'example/project' } }, { conclusion: 'failure' }]) expect(() => requireCI([{ ...run, ...patch }], 1, sha)).toThrow();
	expect(() => requireCI([run, { ...run, run_attempt: 2, status: 'in_progress' }], 1, sha)).toThrow();
	expect(() => requireCI([{ ...run, run_number: 2, conclusion: 'failure' }, run], 1, sha)).toThrow();
});

test('start at v0.0.1 and allow v0.0.2 only after publication', () => {
	const draft = { ...releases[0]!, tag_name: 'v0.0.1' };
	const preview = { ...draft, id: 6, tag_name: 'v1.0.0-rc', draft: false, prerelease: true };
	checkOrder('v0.0.1', []);
	checkOrder('v0.0.1', [preview]);
	checkOrder('v0.0.1', [draft], draft.id);
	expect(() => checkOrder('v0.0.2', [])).toThrow('first stable');
	expect(() => checkOrder('v0.0.2', [draft, preview])).toThrow('first stable');
	const first = { ...draft, draft: false };
	checkOrder('v0.0.1', [first], first.id);
	expect(() => checkOrder('v0.0.1', [first])).toThrow();
	checkOrder('v0.0.2', [first]);
});

test('refuse duplicate or older releases and malformed tags', () => {
	for (const bad of ['v0.0.0', '1.2.3', 'v1.02.3', 'v256.0.0', 'v1.2.3-beta', 'v1.2.3\n', 'v1.2.3/fix']) expect(() => version(bad)).toThrow();
	const current = { ...releases[0]!, draft: false };
	checkOrder(tag, [
		{ ...current, tag_name: 'v1.9.9' },
		{ ...current, tag_name: 'v3.0.0-rc', prerelease: true },
	]);
	for (const tag_name of [tag, 'v1.11.0', 'v2.0.0', 'invalid']) expect(() => checkOrder(tag, [{ ...current, tag_name }])).toThrow();
	const history = [...releases, { ...current, id: 4, tag_name: 'v1.9.9' }];
	expect(() => checkOrder(tag, history)).toThrow();
	checkOrder(tag, history, 5);
});

test('resolve lightweight and annotated tags and notice a replaced annotation', () => {
	const cwd = temp();
	const git = (...args: string[]) => run(['git', ...args], cwd);
	git('init', '-q');
	git('remote', 'add', 'origin', cwd);
	// The disposable repository has no network remote and uses a synthetic identity for tag objects.
	const object = (type: string, data: string) => {
		const path = join(cwd, 'object');
		writeFileSync(path, data);
		return git('hash-object', '-t', type, '-w', path);
	};
	const tree = object('tree', '');
	const who = 'Fixture <fixture@example.org> 1000000000 +0000';
	const commit = object('commit', 'tree ' + tree + '\nauthor ' + who + '\ncommitter ' + who + '\n\nfixture\n');
	const ref = 'refs/tags/' + tag;
	git('update-ref', ref, commit);
	expect(checkTag(tag, commit, undefined, cwd)).toBe(commit);
	const annotate = (note: string) => object('tag', 'object ' + commit + '\ntype commit\ntag ' + tag + '\ntagger ' + who + '\n\n' + note + '\n');
	const first = annotate('one');
	git('update-ref', ref, first);
	expect(checkTag(tag, commit, undefined, cwd)).toBe(first);
	git('update-ref', ref, annotate('two'));
	expect(() => checkTag(tag, commit, first, cwd)).toThrow();
	expect(() => checkTag(tag, sha, undefined, cwd)).toThrow();
});

test('read an annotated tag again after the checkout left a lightweight copy', () => {
	const origin = temp();
	const clone = temp();
	const git = (cwd: string, ...args: string[]) => run(['git', ...args], cwd);
	const object = (type: string, data: string) => {
		const path = join(origin, 'object');
		writeFileSync(path, data);
		return git(origin, 'hash-object', '-t', type, '-w', path);
	};
	git(origin, 'init', '-q');
	const who = 'Fixture <fixture@example.org> 1000000000 +0000';
	const commit = object('commit', 'tree ' + object('tree', '') + '\nauthor ' + who + '\ncommitter ' + who + '\n\nfixture\n');
	const ref = 'refs/tags/' + tag;
	const annotated = object('tag', 'object ' + commit + '\ntype commit\ntag ' + tag + '\ntagger ' + who + '\n\nrelease\n');
	git(origin, 'update-ref', ref, annotated);
	git(clone, 'init', '-q');
	git(clone, 'remote', 'add', 'origin', origin);
	git(clone, 'fetch', '-q', 'origin', '+refs/tags/*:refs/tags/*');
	// On a tag push the checkout action fetches the tag once more by its commit.
	git(clone, 'update-ref', ref, commit);
	expect(checkTag(tag, commit, undefined, clone)).toBe(annotated);
	expect(checkTag(tag, commit, annotated, clone)).toBe(annotated);
	git(origin, 'update-ref', ref, commit);
	expect(() => checkTag(tag, commit, annotated, clone)).toThrow('Tag was replaced');
});

test('stamp one local package with LF or CRLF and reject mismatched inputs before writes', () => {
	for (const [eol, tag] of [
		['\n', 'v0.0.1'],
		['\r\n', 'v0.0.2'],
	] as const) {
		const v = version(tag);
		const dir = temp();
		mkdirSync(join(dir, 'app'));
		mkdirSync(join(dir, 'shared/src'), { recursive: true });
		const product = join(dir, 'shared/src/product.json');
		writeFileSync(product, JSON.stringify({ version: '0.0.1' }));
		const manifest = join(dir, 'app/Cargo.toml');
		const lock = join(dir, 'app/Cargo.lock');
		writeFileSync(manifest, ['[package]', 'name = "app"', 'version = "0.0.1"', ''].join(eol));
		const src = ['[[package]]', 'name = "app"', 'version = "0.0.1"', '[[package]]', 'name = "other"', 'version = "0.0.1"', ''].join(eol);
		writeFileSync(lock, src.replace('0.0.1', '0.0.2'));
		expect(() => stamp(dir, tag, sha)).toThrow();
		expect(json(product)).toEqual({ version: '0.0.1' });
		writeFileSync(lock, src);
		stamp(dir, tag, sha);
		expect(json(product)).toEqual({ version: v, release: { tag, sha } });
		expect(readFileSync(lock, 'utf8')).toBe(src.replace('0.0.1', v));
		expect(() => stamp(dir, tag, sha)).toThrow();
	}
});

function fixtures(build: Origin): string {
	const input = temp();
	for (const [job, names] of matrix(v).packages) {
		const dir = temp();
		for (const name of names) writeFileSync(join(dir, name), 'inert package fixture ' + name);
		record(dir, join(input, job), job, build);
	}
	return input;
}

test('do not sign a partial, modified or mixed matrix', () => {
	expect(matrix(v, false).names).toHaveLength(18);
	const input = fixtures(id);
	const dest = () => join(temp(), 'files');
	assemble(input, dest(), id);
	for (const patch of [{ attempt: 2 }, { runId: 2 }, { sha: 'c'.repeat(40) }, { tagOid: 'd'.repeat(40) }, { keyHash: 'other' }]) expect(() => assemble(input, dest(), { ...id, ...patch })).toThrow();
	const job = join(input, 'macos-universal');
	writeFileSync(join(job, matrix(v).packages.get('macos-universal')![0]!), 'changed');
	expect(() => assemble(input, dest(), id)).toThrow();
	rmSync(job, { recursive: true });
	expect(() => assemble(input, dest(), id)).toThrow();
});

test('resume only the same draft with known assets', () => {
	const items = [
		{ name: 'a', size: 5, sha256: hash('first') },
		{ name: 'b', size: 6, sha256: hash('second') },
	];
	const inventory = { origin: id, assets: items };
	matchRelease(releases, 5, inventory);
	expect(() => matchRelease(releases, 4, inventory)).toThrow();
	expect(() => matchRelease([...releases, ...releases], 5, inventory)).toThrow();
	const first = { id: 1, name: 'a', size: 5, state: 'uploaded' };
	expect(remaining(items, [first])).toEqual(['b']);
	for (const patch of [{ name: 'other' }, { size: 6 }, { state: 'starter' }]) expect(() => remaining(items, [{ ...first, ...patch }])).toThrow();
	expect(() => remaining(items, [first, first])).toThrow();
});

const cli = process.env['TAURI_CLI'];
test.skipIf(!cli)(
	'Tauri CLI signs all 11 payloads and binds their bytes, version, name and key',
	() => {
		const root = temp();
		const key = join(root, 'ephemeral');
		const sign = (args: string[]) => {
			const proc = Bun.spawnSync(['node', cli!, 'signer', ...args], {
				cwd: root,
				env: {
					...process.env,
					TAURI_SIGNING_PRIVATE_KEY_PATH: key,
					TAURI_SIGNING_PRIVATE_KEY_PASSWORD: '',
				},
				stdout: 'ignore',
				stderr: 'ignore',
			});
			expect(proc.exitCode).toBe(0);
		};
		sign(['generate', '--ci', '-w', key]);
		const pub = readFileSync(key + '.pub', 'utf8').trim();
		const build = { ...id, keyHash: hash(pub) };
		const files = join(root, 'files');
		assemble(fixtures(build), files, build);
		const { signed, source, complete } = matrix(v);
		writeFileSync(join(files, source), 'source fixture');
		for (const name of signed) sign(['sign', '--app-version', v, join(files, name)]);
		const inventory = compose(files, build, pub, new Date().toISOString());
		expect(inventory.assets).toHaveLength(33);
		expect(assets(files, complete)).toEqual(inventory.assets);
		const manifest = json(join(files, 'latest.json'));
		expect(Object.keys(manifest.platforms)).toHaveLength(12);
		expect(manifest.platforms['darwin-x86_64-app']).toEqual(manifest.platforms['darwin-aarch64-app']);
		expect(readFileSync(join(files, 'SHA256SUMS'), 'utf8').trim().split('\n')).toHaveLength(32);
		const name = signed[0]!;
		const file = join(files, name);
		const sig = readFileSync(file + '.sig', 'utf8');
		expect(() => verifySignature(file, sig, pub, name, '1.11.0')).toThrow();
		expect(() => verifySignature(file, sig, pub, signed[1]!, v)).toThrow();
		sign(['generate', '--ci', '-w', key + '-other']);
		expect(() => verifySignature(file, sig, readFileSync(key + '-other.pub', 'utf8'), name, v)).toThrow();
		expect(() => separateKeys(pub, pub)).toThrow();
		separateKeys(pub, readFileSync(key + '-other.pub', 'utf8'));
		copyFileSync(join(files, signed[1]!), file);
		expect(() => verifySignature(file, sig, pub, name, v)).toThrow();
	},
	60000
);

test('verify public download status, size and digest', async () => {
	const expected = { name: 'file', size: 5, sha256: hash('hello') };
	await verifyDownload(new Response('hello'), expected);
	const answers = [new Response('', { status: 404 }), new Response('hello')];
	await eventually(() => verifyDownload(answers.shift()!, expected), 2, 1);
	let tries = 0;
	await expect(eventually(() => Promise.reject(Error('try ' + ++tries)), 3, 1)).rejects.toThrow('try 3');
	for (const response of [new Response('error'), new Response('hello!'), new Response(''), new Response('hello', { status: 403 })]) await expect(verifyDownload(response, expected)).rejects.toThrow();
});

test('approval must name this exact draft, digest and environment', () => {
	const review = { state: 'approved', comment: '123-digest', environments: [{ name: 'release-approval' }] };
	requireApproval([review], '123-digest');
	for (const patch of [{ state: 'rejected' }, { comment: '456-digest' }, { comment: '123-other' }, { environments: [] }]) expect(() => requireApproval([{ ...review, ...patch }], '123-digest')).toThrow();
});
