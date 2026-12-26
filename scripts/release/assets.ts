import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { closeSync, copyFileSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { productGithub, productName, productVersion } from '../../shared/src/product.ts';
import { productRelease } from '../../shared/src/updates.ts';
import { packageNames } from '../../app/scripts/package-output.ts';
import { env, run, sha, stamp, testFeed, version, output } from './version.ts';

/** SHA-256 in hex. */
export const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
/** Read a JSON file. */
export const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
/** Write a JSON file that must not exist yet. */
export const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
/** One published file and its expected content. */
export interface Asset {
	name: string;
	size: number;
	sha256: string;
}
/** Identity of a build: everything that must be equal in all jobs of one release. */
export interface Origin {
	tag: string;
	sha: string;
	tagOid: string;
	runId: number;
	attempt: number;
	mode: string;
	keyHash: string;
	base: string;
}
/** Every file of a release together with the build it came from. */
export interface Inventory {
	origin: Origin;
	assets: Asset[];
}

/** File names of a version by build job, updater target and signing. */
export function matrix(v: string, updater = true) {
	version('v' + v);
	const prefix = productName + '_' + v + '_';
	const product = { name: productName, version: v };
	const mac = packageNames(product, 'macos', 'universal');
	const packages = new Map<string, string[]>();
	const targets = new Map<string, string>();
	for (const arch of ['x86_64', 'aarch64']) {
		const w = 'windows-' + arch;
		const l = 'linux-' + arch;
		const windows = packageNames(product, 'windows', arch);
		const linux = packageNames(product, 'linux', arch);
		packages.set(w, Object.values(windows));
		packages.set(l, Object.values(linux));
		for (const kind of ['nsis', 'msi']) targets.set(w + '-' + kind, windows[kind]!);
		for (const kind of ['appimage', 'deb', 'rpm']) targets.set(l + '-' + kind, linux[kind]!);
		targets.set('darwin-' + arch + '-app', mac['updater']!);
	}
	packages.set('macos-universal', updater ? Object.values(mac) : [mac['dmg']!, mac['zip']!]);
	const signed = [...new Set(targets.values())].sort();
	const source = prefix + 'source.tar.gz';
	const names = [...packages.values()].flat().sort();
	const complete = [...names, source, ...signed.map(name => name + '.sig'), 'latest.json', 'SHA256SUMS'].sort();
	return { packages, targets, names, signed, source, complete };
}

function fileHash(file: string, algorithm: string): Buffer {
	const fd = openSync(file, 'r');
	try {
		const digest = createHash(algorithm);
		const buffer = Buffer.alloc(1024 * 1024);
		let n: number;
		while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) digest.update(buffer.subarray(0, n));
		return digest.digest();
	} finally {
		closeSync(fd);
	}
}

/** Measure exactly the named files. Any other file in the directory is an error. */
export function assets(dir: string, names: string[]): Asset[] {
	assert.deepEqual(readdirSync(dir).sort(), [...names].sort(), 'Unexpected or missing files');
	return [...names].sort().map(name => {
		const file = join(dir, name);
		const stat = lstatSync(file);
		assert(stat.isFile() && stat.size > 0 && stat.size <= 512 * 1024 * 1024, name);
		return {
			name,
			size: stat.size,
			sha256: fileHash(file, 'sha256').toString('hex'),
		};
	});
}

function positive(value: string): number {
	const n = Number(value);
	assert(Number.isSafeInteger(n) && n > 0 && String(n) === value);
	return n;
}

/** Read the identity of this build from the workflow environment. */
export function origin(): Origin {
	const mode = env('LISH_UPDATE_MODE');
	assert(['off', 'test', 'release'].includes(mode));
	const tag = mode === 'off' ? 'v' + productVersion : env('RELEASE_TAG');
	version(tag);
	const commit = sha(env('BUILD_SHA'));
	const tagOid = mode === 'release' ? sha(env('TAG_OID')) : commit;
	const keyHash = mode === 'off' ? '' : hash(env('UPDATER_PUBLIC_KEY').trim());
	const base = mode === 'test' ? new URL('.', testFeed()).href : productGithub + '/releases/download/' + tag + '/';
	return {
		tag,
		sha: commit,
		tagOid,
		runId: positive(env('GITHUB_RUN_ID')),
		attempt: positive(env('BUILD_ATTEMPT')),
		mode,
		keyHash,
		base,
	};
}

/** Copy the packages of one job and store a receipt that binds them to this build. */
export function record(dir: string, dest: string, job: string, id: Origin): void {
	const v = version(id.tag);
	const names = matrix(v, id.mode !== 'off').packages.get(job);
	assert(names, 'Unknown target');
	const list = assets(dir, names);
	mkdirSync(dest);
	for (const { name } of list) copyFileSync(join(dir, name), join(dest, name));
	save(join(dest, 'receipt.json'), {
		origin: id,
		job,
		version: v,
		assets: list,
	});
}

/** Join the packages of all jobs after checking each receipt against this build. */
export function assemble(input: string, dest: string, id: Origin): void {
	assert(id.mode !== 'off');
	const v = version(id.tag);
	const { packages } = matrix(v);
	const seen = new Set<string>();
	mkdirSync(dest);
	for (const dir of readdirSync(input)) {
		const root = join(input, dir);
		assert(lstatSync(root).isDirectory());
		const receipt = json(join(root, 'receipt.json'));
		const names = packages.get(receipt.job);
		assert(names && !seen.has(receipt.job), 'Unknown or duplicate build');
		seen.add(receipt.job);
		const list = assets(root, [...names, 'receipt.json']).filter(a => a.name !== 'receipt.json');
		assert.deepEqual(receipt, { origin: id, job: receipt.job, version: v, assets: list }, 'Mismatched build');
		for (const { name } of list) copyFileSync(join(root, name), join(dest, name));
	}
	assert.equal(seen.size, packages.size, 'Incomplete build');
}

/**
 * Tauri uses Minisign's ED (prehashed Ed25519) signatures. The second signature
 * covers the exact trusted comment, including both file name and app version.
 */
export function verifySignature(file: string, signature: string, publicKey: string, name: string, v: string): void {
	const decode = (s: string) => Buffer.from(s, 'base64');
	const lines = (s: string) => decode(s).toString('utf8').trimEnd().split(/\r?\n/);
	const key = decode(lines(publicKey)[1]!);
	const sig = lines(signature);
	const packet = decode(sig[1]!);
	const comment = sig[2]!;
	assert(key.length === 42 && key.subarray(0, 2).toString() === 'Ed');
	assert(sig.length === 4 && packet.length === 74 && packet.subarray(0, 2).toString() === 'ED');
	assert.deepEqual(key.subarray(2, 10), packet.subarray(2, 10));
	assert(/^trusted comment: timestamp:\d+$/.test(comment.split('\t')[0]!));
	assert.equal(comment.slice(comment.indexOf('\t')), '\tfile:' + name + '\tversion:' + v);
	const k = createPublicKey({
		key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key.subarray(10)]),
		type: 'spki',
		format: 'der',
	});
	const signatureBytes = packet.subarray(10);
	assert(verify(null, Buffer.concat([signatureBytes, Buffer.from(comment.slice('trusted comment: '.length))]), k, decode(sig[3]!)), 'Unverified version or file name');
	assert(verify(null, fileHash(file, 'blake2b512'), k, signatureBytes), 'Invalid package signature');
}

/** Verify all signatures, then write the update manifest and the checksums. */
export function compose(dir: string, id: Origin, publicKey: string, published: string): Inventory {
	const v = version(id.tag);
	const { targets, signed, complete } = matrix(v);
	assert.equal(hash(publicKey.trim()), id.keyHash);
	const signatures = new Map<string, string>();
	for (const name of signed) {
		const signature = readFileSync(join(dir, name + '.sig'), 'utf8').trim();
		verifySignature(join(dir, name), signature, publicKey, name, v);
		signatures.set(name, signature);
	}
	const platforms = Object.fromEntries([...targets].map(([key, name]) => [key, { url: id.base + name, signature: signatures.get(name)! }]));
	const latest = join(dir, 'latest.json');
	save(latest, {
		version: v,
		pub_date: published,
		notes: productName + ' ' + id.tag,
		platforms,
	});
	assert(lstatSync(latest).size <= 256 * 1024);
	const list = assets(
		dir,
		complete.filter(name => name !== 'SHA256SUMS')
	);
	writeFileSync(join(dir, 'SHA256SUMS'), list.map(a => a.sha256 + '  ' + a.name + '\n').join(''), { flag: 'wx' });
	return { origin: id, assets: assets(dir, complete) };
}

function sourceArchive(dir: string, id: Origin): void {
	assert.equal(run(['git', 'rev-parse', 'HEAD']), id.sha);
	const prefix = productName + '-' + id.tag;
	const temp = join(env('RUNNER_TEMP'), 'sources');
	mkdirSync(temp);
	const file = join(temp, 'source.tar');
	run(['git', 'archive', '--format=tar', '--prefix=' + prefix + '/', '--output=' + file, id.sha]);
	run(['tar', '-xf', file, '-C', temp]);
	stamp(join(temp, prefix), id.tag, id.sha);
	run(['tar', '-czf', join(dir, matrix(version(id.tag)).source), '-C', temp, prefix]);
}

if (import.meta.main) {
	const id = origin();
	assert.equal(run(['git', 'rev-parse', 'HEAD']), id.sha);
	switch (Bun.argv[2]) {
		case 'configure':
			if (id.mode !== 'off') {
				writeFileSync('app/updater.pub', env('UPDATER_PUBLIC_KEY').trim(), {
					flag: 'wx',
				});
				if (id.mode === 'test') writeFileSync('app/updater-test-url.txt', testFeed(), { flag: 'wx' });
			}
			break;
		case 'record':
			assert.equal(productVersion, version(id.tag));
			assert.deepEqual(productRelease, id.mode === 'off' ? null : { tag: id.tag, sha: id.sha });
			if (id.mode !== 'off') assert.equal(hash(readFileSync('app/updater.pub')), id.keyHash);
			record('app/build/release/bundle', 'dist-packages', env('BUILD_JOB'), id);
			break;
		case 'sign': {
			assert(id.mode === 'release' || id.mode === 'test');
			const dir = 'signed/files';
			mkdirSync('signed');
			assemble('packages', dir, id);
			sourceArchive(dir, id);
			const v = version(id.tag);
			const cli = env('TAURI_CLI');
			assert.match(run(['node', cli, '--version']), /\b2\.13\.0$/);
			for (const name of matrix(v).signed) run(['node', cli, 'signer', 'sign', '--app-version', v, join(dir, name)]);
			const inventory = compose(dir, id, env('UPDATER_PUBLIC_KEY'), new Date().toISOString());
			save('signed/inventory.json', inventory);
			output('digest', hash(JSON.stringify(inventory)));
			break;
		}
		default:
			throw Error('Expected configure, record or sign');
	}
}
