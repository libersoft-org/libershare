import { expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dir, '../../../..');
const read = (path: string): string => readFileSync(join(repo, path), 'utf8');
const pinned = read('.bun-version').trim();

it('.bun-version names one release', () => {
	expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
});

it('every workflow installs Bun from .bun-version, apart from the Windows ARM64 minimum', () => {
	for (const name of ['ci', 'packages', 'release']) {
		const workflow = read(`.github/workflows/${name}.yml`);
		const setups = workflow.match(/uses: oven-sh\/setup-bun@/g) ?? [];
		const fromFile = workflow.match(/^ {10}bun-version-file: \.bun-version$/gm) ?? [];
		const fromStep = workflow.match(/^ {10}bun-version: \$\{\{ steps\.bun\.outputs\.version \}\}$/gm) ?? [];
		expect(setups.length, name).toBeGreaterThan(0);
		expect(fromFile.length + fromStep.length, name).toBe(setups.length);
		expect(workflow.match(/bun-version: \d|bun-v\d/g) ?? [], name).toEqual([]);
	}
	expect(read('.github/workflows/ci.yml')).toContain('bun: ["1.4.0", "pinned"]');
});

it('every Dockerfile builds on the pinned Bun', () => {
	for (const path of ['docker/Dockerfile', 'docker/frontend.Dockerfile', 'app/Dockerfile']) {
		const text = read(path);
		expect(text.match(/^ARG BUN_VERSION=(.+)$/m)?.[1], path).toBe(pinned);
		expect(text.match(/oven\/bun:\d[^\s]*/g) ?? [], path).toEqual([]);
	}
	expect(read('docker/README.md').match(/oven\/bun:[^\s]+/g) ?? []).toEqual([`oven/bun:${pinned}-debian`]);
});

it('the checked types are those of the pinned Bun', () => {
	for (const dir of ['backend', 'frontend', 'cli']) {
		const types = (JSON.parse(read(`${dir}/package.json`)) as { devDependencies?: Record<string, string> }).devDependencies?.['@types/bun'];
		expect(types, dir).toBe(pinned);
		const lockfile = read(`${dir}/bun.lock`);
		expect(lockfile.match(/"(@types\/bun|bun-types)@[^"]+"/g)?.sort(), dir).toEqual([`"@types/bun@${pinned}"`, `"bun-types@${pinned}"`]);
	}
});
