import { expect, it } from 'bun:test';
import { join } from 'path';

const MAKENET = join(import.meta.dir, '..', 'makenet.ts');
const PEER = '/ip4/192.0.2.10/tcp/9090/p2p/QmYyQSo1c1Ym7orWxLYvCrM2EmxFTANf8wXmmE7DWjhx5N';

/** Run one of the programs to its end, without the token of whoever runs the tests. */
async function run(entry: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
	const env = { ...process.env };
	delete env['LISH_TOKEN'];
	const proc = Bun.spawn([process.execPath, entry, ...args], { env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out, err };
}

it.each([['makenet', MAKENET, ['--name', 'Lab', '--bootstrap', PEER, '--descripton', 'x'], '--descripton']])('%s: refuses an option it does not know', async (_program, entry, args, option) => {
	const { code, out, err } = await run(entry, ...args);
	expect(err).toContain(`Unknown option ${option}`);
	expect(out).not.toContain('created successfully');
	expect(code).toBe(1);
});

it.each([
	['makenet, at the end of the line', MAKENET, ['--bootstrap', PEER, '--name'], '--name'],
	['makenet, before another option', MAKENET, ['--name', 'Lab', '--bootstrap', '--description', 'x'], '--bootstrap'],
	['makenet, with an empty text for it', MAKENET, ['--name', 'Lab', '--bootstrap', PEER, '--output', ''], '--output'],
])('%s: refuses an option left without its value', async (_case, entry, args, option) => {
	const { code, out, err } = await run(entry, ...args);
	expect(err).toContain(`${option} needs a value`);
	expect(out).not.toContain('created successfully');
	expect(code).toBe(1);
});

it.each([['makenet', MAKENET]])('%s: shows the help for -h', async (_program, entry) => {
	const { code, out, err } = await run(entry, '-h');
	expect(out).toContain('Usage:');
	expect(err).toBe('');
	expect(code).toBe(0);
});

it.each([['makenet', MAKENET, ['--name', 'My', 'constructor', 'kit', '--bootstrap', PEER]]])('%s: takes no inherited name for an option', async (_program, entry, args) => {
	const { code, out, err } = await run(entry, ...args);
	expect(err).toContain('An argument that belongs to no option');
	expect(out).not.toContain('created successfully');
	expect(code).toBe(1);
});
