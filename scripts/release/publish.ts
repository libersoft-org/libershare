import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { api, env, output, pages, preflight, repo, sha, version, type Release } from './version.ts';
import { assets, hash, json, matrix, origin, type Asset, type Inventory } from './assets.ts';

type Remote = { id: number; name: string; size: number; state: string };
/** Names still to upload. Throws when the draft holds anything unexpected. */
export function remaining(want: Asset[], remote: Remote[]): string[] {
	const missing = new Map(want.map(a => [a.name, a]));
	for (const item of remote) {
		const expected = missing.get(item.name);
		assert(expected && item.state === 'uploaded' && item.size === expected.size && Number.isSafeInteger(item.id), 'Unexpected, incomplete or duplicate asset');
		missing.delete(item.name);
	}
	return [...missing.keys()];
}

/** Find the release of this build and make sure nobody replaced it. */
export function matchRelease(releases: Release[], id: number, inventory: Inventory): Release {
	const matches = releases.filter(r => r.tag_name === inventory.origin.tag);
	assert.equal(matches.length, 1);
	const release = matches[0]!;
	assert(release.id === id && !release.prerelease && release.target_commitish === inventory.origin.sha, 'Release identity changed');
	return release;
}

async function downloadDigest(args: string[]): Promise<string> {
	const proc = Bun.spawn(['gh', ...args], {
		stdout: 'pipe',
		stderr: 'inherit',
	});
	const hash = createHash('sha256');
	for await (const chunk of proc.stdout) hash.update(chunk);
	assert.equal(await proc.exited, 0, 'Cannot read back asset');
	return hash.digest('hex');
}

async function checkRemote(id: number, expected: Asset[], complete: boolean): Promise<string[]> {
	const remote: Remote[] = pages('releases/' + id + '/assets');
	const missing = remaining(expected, remote);
	if (complete) assert.equal(missing.length, 0, 'Missing files after upload');
	for (const item of remote) {
		const digest = await downloadDigest(['api', 'repos/' + repo + '/releases/assets/' + item.id, '-H', 'Accept: application/octet-stream']);
		assert.equal(digest, expected.find(a => a.name === item.name)!.sha256, item.name);
	}
	return missing;
}

function local(): Inventory {
	const id = origin();
	assert.equal(id.mode, 'release');
	sha(id.tagOid);
	const inventory: Inventory = json('signed/inventory.json');
	assert.deepEqual(inventory.origin, id);
	assert.equal(hash(JSON.stringify(inventory)), env('INVENTORY_DIGEST'));
	assert.deepEqual(assets('signed/files', matrix(version(id.tag)).complete), inventory.assets);
	return inventory;
}

/** Check that a public download has the expected size and content. */
export async function verifyDownload(response: Response, expected: Asset): Promise<void> {
	assert(response.status === 200 && response.body, 'Public download failed for ' + expected.name);
	const stream = response.body.getReader();
	const digest = createHash('sha256');
	let size = 0;
	try {
		while (true) {
			const { value, done } = await stream.read();
			if (done) break;
			size += value.length;
			assert(size <= expected.size, expected.name);
			digest.update(value);
		}
		assert.equal(size, expected.size);
		assert.equal(digest.digest('hex'), expected.sha256, expected.name);
	} finally {
		await stream.cancel().catch(() => {});
	}
}

/** Repeat a check of the public release, because GitHub shows a new release everywhere only after a moment. */
export async function eventually(check: () => unknown, tries = 6, pause = 10000): Promise<void> {
	while (true) {
		try {
			await check();
			return;
		} catch (error) {
			if (!--tries) throw error;
			await Bun.sleep(pause);
		}
	}
}

type Approval = { state: string; comment?: string; environments: { name: string }[] };

/** Require a review comment that names exactly the verified draft and digest. */
export function requireApproval(reviews: Approval[], expected: string): void {
	assert(
		reviews.some(r => r.state === 'approved' && r.comment?.trim() === expected && r.environments.some(e => e.name === 'release-approval')),
		'Missing release-approval review with the verified draft ID and digest'
	);
}

async function operate(action: string): Promise<void> {
	const inventory = local();
	const { tag, sha: commit } = inventory.origin;
	if (action === 'draft') {
		preflight();
		const result = api('releases', '-f', 'tag_name=' + tag, '-f', 'name=' + tag, '-f', 'target_commitish=' + commit, '-F', 'draft=true', '-F', 'prerelease=false', '-F', 'generate_release_notes=true');
		assert(result.draft && Number.isSafeInteger(result.id));
		matchRelease([result], result.id, inventory);
		// Job outputs on this workflow run bind retries to the original draft and inventory.
		output('id', String(result.id));
		output('digest', env('INVENTORY_DIGEST'));
		return;
	}
	assert(action === 'upload' || action === 'publish');
	const id = Number(env('DRAFT_ID'));
	assert(Number.isSafeInteger(id) && id > 0);
	const refresh = () => matchRelease(preflight(id).releases, id, inventory);
	const release = refresh();
	if (action === 'upload') {
		assert(release.draft);
		const missing = await checkRemote(id, inventory.assets, false);
		for (const name of missing) {
			const result = apiUpload(id, name);
			assert(result.name === name && result.state === 'uploaded');
		}
		assert(refresh().draft);
		await checkRemote(id, inventory.assets, true);
		const approval = id + '-' + env('INVENTORY_DIGEST');
		output('approval', approval);
		console.log('To approve, copy the following draft ID and digest into the release-approval review comment', approval);
		return;
	}
	assert.equal(env('APPROVED'), id + '-' + env('INVENTORY_DIGEST'));
	requireApproval(api('actions/runs/' + inventory.origin.runId + '/approvals'), env('APPROVED'));
	await checkRemote(id, inventory.assets, true);
	if (release.draft) {
		assert(refresh().draft);
		const result = api('releases/' + id, '-X', 'PATCH', '-F', 'draft=false', '-f', 'make_latest=true');
		assert(!result.draft && result.id === id);
	}
	await eventually(() => assert(!refresh().draft));
	await eventually(() => assert.equal(api('releases/latest').id, id, 'Latest release changed'));
	const download = (url: string, item: Asset, timeout: number) => eventually(async () => verifyDownload(await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(timeout) }), item));
	for (const item of inventory.assets) await download(inventory.origin.base + item.name, item, 300000);
	await download(inventory.origin.base.split('/download/')[0] + '/latest/download/latest.json', inventory.assets.find(a => a.name === 'latest.json')!, 15000);
}

function apiUpload(id: number, name: string): Remote {
	// Address the draft by ID. Never replace an existing upload.
	const url = 'https://uploads.github.com/repos/' + repo + '/releases/' + id + '/assets?name=' + encodeURIComponent(name);
	const proc = Bun.spawnSync(['gh', 'api', url, '-X', 'POST', '-H', 'Content-Type: application/octet-stream', '--input', join('signed/files', name)], { stdout: 'pipe', stderr: 'inherit' });
	assert.equal(proc.exitCode, 0, 'Upload failed for ' + name);
	return JSON.parse(proc.stdout.toString());
}

if (import.meta.main) await operate(Bun.argv[2] ?? '');
