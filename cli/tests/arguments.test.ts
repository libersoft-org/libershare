import { expect, it } from 'bun:test';
import { join } from 'path';

const CLI = join(import.meta.dir, '..', 'cli.ts');
const MAKELISH = join(import.meta.dir, '..', 'makelish.ts');
const MAKENET = join(import.meta.dir, '..', 'makenet.ts');
/** Nothing listens here: a program that got past its arguments says that it connects, and fails. */
const NOWHERE = 'ws://127.0.0.1:1';
const PEER = '/ip4/192.0.2.10/tcp/9090/p2p/QmYyQSo1c1Ym7orWxLYvCrM2EmxFTANf8wXmmE7DWjhx5N';

/** Run one of the programs to its end, without the token of whoever runs the tests. */
async function run(entry: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
	const env = { ...process.env };
	delete env['LISH_TOKEN'];
	const proc = Bun.spawn([process.execPath, entry, ...args], { env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out, err };
}

it.each([
	['cli', CLI, ['--url', NOWHERE, '--timeout', '500'], '--timeout'],
	['makelish', MAKELISH, ['--url', NOWHERE, '--input', 'data', '--add-to-shareing'], '--add-to-shareing'],
	['makenet', MAKENET, ['--name', 'Lab', '--bootstrap', PEER, '--descripton', 'x'], '--descripton'],
])('%s: refuses an option it does not know', async (_program, entry, args, option) => {
	const { code, out, err } = await run(entry, ...args);
	expect(err).toContain(`Unknown option ${option}`);
	expect(out).not.toContain('Connecting to');
	expect(out).not.toContain('created successfully');
	expect(code).toBe(1);
});

it.each([
	['cli, at the end of the line', CLI, ['--url'], '--url'],
	['cli, before another option', CLI, ['-u', '--timeout-ms', '500'], '-u'],
	['makelish, at the end of the line', MAKELISH, ['--url', NOWHERE, '--input', 'data', '--add-to-sharing', '--name'], '--name'],
	['makelish, before another option', MAKELISH, ['--url', NOWHERE, '--input', 'data', '--output', '--add-to-sharing'], '--output'],
	['makelish, the compression', MAKELISH, ['--url', NOWHERE, '--input', 'data', '--add-to-sharing', '--compression'], '--compression'],
	['makelish, with an empty text for the file', MAKELISH, ['--url', NOWHERE, '--input', 'data', '--add-to-sharing', '--output', ''], '--output'],
	['makelish, with an empty text for the algorithm', MAKELISH, ['--url', NOWHERE, '--input', 'data', '--add-to-sharing', '--algo', ''], '--algo'],
	['makenet, at the end of the line', MAKENET, ['--bootstrap', PEER, '--name'], '--name'],
	['makenet, before another option', MAKENET, ['--name', 'Lab', '--bootstrap', '--description', 'x'], '--bootstrap'],
	['makenet, with an empty text for it', MAKENET, ['--name', 'Lab', '--bootstrap', PEER, '--output', ''], '--output'],
])('%s: refuses an option left without its value', async (_case, entry, args, option) => {
	const { code, out, err } = await run(entry, ...args);
	expect(err).toContain(`${option} needs a value`);
	expect(out).not.toContain('Connecting to');
	expect(out).not.toContain('created successfully');
	expect(code).toBe(1);
});

it.each([
	['--chunk', 'abc'],
	['--chunk', '0'],
	['--chunk', '0.5'],
	['--chunk', '-1M'],
	['--threads', 'abc'],
	['--threads', '-1'],
	['--threads', '1.5'],
])('makelish: refuses %s %s', async (option, value) => {
	const { code, out, err } = await run(MAKELISH, '--url', NOWHERE, '--input', 'data', '--add-to-sharing', option, value);
	expect(err).toContain(`Invalid ${option} ${value}`);
	expect(out).not.toContain('Connecting to');
	expect(code).toBe(1);
});

it.each([
	['--chunk', '512K', 'Chunk size:\x1b[0m           512 kB'],
	['--chunk', '2097152', 'Chunk size:\x1b[0m           2 MB'],
	['--threads', '0', 'Threads:\x1b[0m              0 (auto detect)'],
	['--threads', '8', 'Threads:\x1b[0m              8\n'],
	['--output', 'film.lish.br', 'Compress:\x1b[0m              brotli\n'],
])('makelish: takes %s %s', async (option, value, printed) => {
	const { out } = await run(MAKELISH, '--url', NOWHERE, '--input', 'data', '--add-to-sharing', option, value);
	expect(out).toContain(printed);
	expect(out).toContain('Connecting to');
});

it('makelish: says the compression that the name of the file asks for, not another one that is typed', async () => {
	const { out } = await run(MAKELISH, '--url', NOWHERE, '--input', 'data', '--output', 'film.lish.br', '--compression', 'gzip');
	expect(out).toContain('Compress:\x1b[0m              brotli\n');
});

it.each([
	['makelish', MAKELISH],
	['makenet', MAKENET],
])('%s: shows the help for -h', async (_program, entry) => {
	const { code, out, err } = await run(entry, '-h');
	expect(out).toContain('Usage:');
	expect(err).toBe('');
	expect(code).toBe(0);
});

it('makelish: the help promises no file that is not written', async () => {
	const { code, out } = await run(MAKELISH, '--help');
	expect(out).not.toContain('[UUID]');
	expect(out).not.toContain('[NAME]');
	expect(out).toContain('Without it no file is written');
	expect(code).toBe(0);
});

it('makelish: every example of the help gets past the arguments', async () => {
	const examples = (await run(MAKELISH, '--help')).out.split('\n').filter(line => line.startsWith('  ./makelish.sh '));
	expect(examples.length).toBeGreaterThan(3);
	for (const example of examples) {
		const typed = example
			.match(/"[^"]*"|\S+/g)!
			.slice(1)
			.map(word => word.replace(/^"|"$/g, ''));
		const at = typed.indexOf('--url');
		if (at >= 0) typed.splice(at, 2);
		const { out, err } = await run(MAKELISH, '--url', NOWHERE, ...typed);
		expect(err + example).toContain('Failed to connect');
		expect(out).toContain('Connecting to');
	}
});

it('makelish: refuses a creation that would keep nothing', async () => {
	const { code, out, err } = await run(MAKELISH, '--url', NOWHERE, '--input', 'data', '--name', 'Lab');
	expect(err).toContain('Nothing would be kept');
	expect(out).not.toContain('Connecting to');
	expect(code).toBe(1);
});

it.each([
	['--output', ['--output', 'lab.lish']],
	['--add-to-sharing', ['--add-to-sharing']],
])('makelish: goes on with %s alone', async (_option, kept) => {
	const { out, err } = await run(MAKELISH, '--url', NOWHERE, '--input', 'data', ...kept);
	expect(err).not.toContain('Nothing would be kept');
	expect(out).toContain('Connecting to');
});

it.each([
	['cli, --url=', CLI, ['--url=ws://127.0.0.1:1/?token=SECRET']],
	['cli, the address alone', CLI, ['ws://127.0.0.1:1/?token=SECRET']],
	['cli, --token=', CLI, ['--token=SECRET']],
	['makelish, --url=', MAKELISH, ['--input', 'data', '--add-to-sharing', '--url=ws://127.0.0.1:1/?token=SECRET']],
])('%s: refuses it without repeating the token', async (_case, entry, args) => {
	const { code, out, err } = await run(entry, ...args);
	expect(err).toContain('Error: ');
	expect(out + err).not.toContain('SECRET');
	expect(code).toBe(1);
});

it.each([
	['makelish', MAKELISH, ['--input', 'data', '--add-to-sharing', 'constructor', 'x']],
	['makenet', MAKENET, ['--name', 'My', 'constructor', 'kit', '--bootstrap', PEER]],
])('%s: takes no inherited name for an option', async (_program, entry, args) => {
	const { code, out, err } = await run(entry, ...args);
	expect(err).toContain('An argument that belongs to no option');
	expect(out).not.toContain('created successfully');
	expect(code).toBe(1);
});
