import { afterAll, expect, it } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

/** makenet as a real process: it talks to no backend and leaves one file behind. */

const MAKENET = join(import.meta.dir, '..', 'makenet.ts');
const PEER = '/ip4/192.0.2.10/tcp/9090/p2p/QmYyQSo1c1Ym7orWxLYvCrM2EmxFTANf8wXmmE7DWjhx5N';
const OTHER_PEER = '/dns4/bootstrap.example.com/tcp/7070/p2p/QmU3vQnXwYp7zRfKjLmN9BcDeTpRsWxYvZqNmLkJhGfTxP';
const CREATED = 'Network definition created successfully!';
const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'libershare-makenet-')));
afterAll(() => rmSync(fixture, { recursive: true }));
/** With the locks of the runs in the fixture as well. */
const env = { ...process.env, ...withTemp('locks') };

/** The environment of a run whose temporary directory is the one named. */
function withTemp(name: string): Record<'TMPDIR' | 'TEMP' | 'TMP', string> {
	const place = join(fixture, name);
	mkdirSync(place, { recursive: true });
	return { TMPDIR: place, TEMP: place, TMP: place };
}

/** Windows lets only some users make links. */
const canLink = ((): boolean => {
	try {
		symlinkSync('nowhere', join(fixture, 'tried'), 'file');
		return true;
	} catch {
		return false;
	}
})();

let runs = 0;
/** Run makenet in an empty directory of its own and list what it left there. */
async function makenet(...args: string[]): Promise<{ code: number; output: string; dir: string; left: string[] }> {
	return makenetWith({}, ...args);
}

/** The same with more in its environment. */
async function makenetWith(more: Record<string, string>, ...args: string[]): Promise<{ code: number; output: string; dir: string; left: string[] }> {
	const dir = join(fixture, `run-${++runs}`);
	mkdirSync(dir);
	return { ...(await makenetIn(dir, more, ...args)), dir };
}

/** The same in a directory that is there already. */
async function makenetIn(dir: string, more: Record<string, string>, ...args: string[]): Promise<{ code: number; output: string; left: string[] }> {
	const proc = Bun.spawn([process.execPath, MAKENET, ...args], { cwd: dir, env: { ...env, ...more }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, output: out + err, left: readdirSync(dir) };
}

function written(dir: string, file: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(dir, file), 'utf8')) as Record<string, unknown>;
}

it('writes the network into a file named after it', async () => {
	const { code, output, dir, left } = await makenet('--name', 'Lab network', '--bootstrap', PEER, '--bootstrap', OTHER_PEER, '--description', 'For tests');
	expect(output).toContain(CREATED);
	expect(code).toBe(0);
	expect(left).toEqual(['Lab network.lishnet']);
	const network = written(dir, 'Lab network.lishnet');
	expect(network['name']).toBe('Lab network');
	expect(network['description']).toBe('For tests');
	expect(network['bootstrapPeers']).toEqual([PEER, OTHER_PEER]);
	expect(String(network['networkID'])).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
	expect(Number.isNaN(Date.parse(String(network['created'])))).toBe(false);
	expect(Object.keys(network).sort()).toEqual(['bootstrapPeers', 'created', 'description', 'name', 'networkID']);
});

for (const [ending, unpack] of [
	['gz', Bun.gunzipSync],
	['GZIP', Bun.gunzipSync],
	['br', brotliDecompressSync],
	['zst', Bun.zstdDecompressSync],
	['zstd', Bun.zstdDecompressSync],
] as const) {
	it(`compresses a file whose name ends with .${ending}, as an import expects`, async () => {
		const { code, dir } = await makenet('--name', 'Packed', '--bootstrap', PEER, '--output', `packed.lishnet.${ending}`);
		expect(code).toBe(0);
		const content = new TextDecoder().decode(unpack(new Uint8Array(readFileSync(join(dir, `packed.lishnet.${ending}`)))));
		expect(JSON.parse(content)).toMatchObject({ name: 'Packed', bootstrapPeers: [PEER] });
	});
}

it('leaves the description out when none is given', async () => {
	const { code, dir } = await makenet('--name', 'Plain', '--bootstrap', PEER);
	expect(code).toBe(0);
	expect(Object.keys(written(dir, 'Plain.lishnet')).sort()).toEqual(['bootstrapPeers', 'created', 'name', 'networkID']);
});

it('fills the ID and the name of the network into --output', async () => {
	const { code, dir, left } = await makenet('--name', 'Lab', '--bootstrap', PEER, '--output', 'net-[UUID]-[NAME]-[NAME].lishnet');
	expect(code).toBe(0);
	expect(left.length).toBe(1);
	const id = String(written(dir, left[0]!)['networkID']);
	expect(left[0]).toBe(`net-${id}-Lab-Lab.lishnet`);
});

it('takes a dollar sign in the name as it is', async () => {
	// The name goes into the file name by a replacement, which reads "$&" and its like as commands.
	const name = 'Cash $& and $$ club';
	const { code, dir, left } = await makenet('--name', name, '--bootstrap', PEER);
	expect(code).toBe(0);
	expect(left).toEqual([`${name}.lishnet`]);
	expect(written(dir, left[0]!)['name']).toBe(name);
});

it('names the file without the characters a file name cannot hold', async () => {
	// As typed, "/" would start a directory, "?" stops the write on Windows, and ":" writes
	// there into a stream of a file called "Lab" that shows up empty. A tab stands for the control characters.
	const name = 'Lab: one/two\\three? <a|b> "c" *\tend';
	const { code, output, dir, left } = await makenet('--name', name, '--bootstrap', PEER);
	expect(output).toContain(CREATED);
	expect(code).toBe(0);
	expect(left).toEqual(['Lab_ one_two_three_ _a_b_ _c_ __end.lishnet']);
	expect(written(dir, left[0]!)['name']).toBe(name);
});

it('does not write over the file of a network whose name gives the same file', async () => {
	const { dir } = await makenet('--name', 'A:B', '--bootstrap', PEER);
	const output = join(dir, '[NAME].lishnet');
	const other = await makenet('--name', 'A_B', '--bootstrap', PEER, '--output', output);
	expect(other.code).toBe(1);
	expect(other.output).toContain('is not of the network "A_B"');
	expect(written(dir, 'A_B.lishnet')['name']).toBe('A:B');
	const same = await makenet('--name', 'A:B', '--bootstrap', PEER, '--output', output);
	expect(same.code).toBe(0);
});

for (const ending of ['gz', 'br', 'zst']) {
	it(`writes the compressed file of a network again, and refuses it to another, with .${ending}`, async () => {
		const output = join(fixture, `again-${ending}`, `[NAME].lishnet.${ending}`);
		const codes: number[] = [];
		for (const name of ['A:B', 'A:B', 'A_B']) codes.push((await makenet('--name', name, '--bootstrap', PEER, '--output', output)).code);
		expect(codes).toEqual([0, 0, 1]);
	});
}

for (const linked of [false, true]) {
	it.skipIf(linked && process.platform === 'win32')(
		`lets only one of two networks with the same file name write it when they run at once${linked ? ', also where a link of that name leads to no file yet' : ''}`,
		async () => {
			for (let round = 0; round < 5; round++) {
				const dir = join(fixture, `at-once-${linked}-${round}`);
				if (linked) {
					mkdirSync(dir);
					symlinkSync('net', join(dir, 'A_B.lishnet'));
				}
				const names = ['A:B', 'A_B', 'A?B', 'A*B'];
				const runs = await Promise.all(names.map(name => makenet('--name', name, '--bootstrap', PEER, '--output', join(dir, '[NAME].lishnet'))));
				const created = names.filter((_, index) => runs[index]!.code === 0);
				expect(created).toHaveLength(1);
				expect(written(dir, 'A_B.lishnet')['name']).toBe(created[0]);
			}
		},
		60_000
	);
}

for (const output of ['[NAME].lishnet', 'Lab.lishnet'])
	it(`lets the runs of one network that do not share a temporary directory write over its file ${output} at once`, async () => {
		const { dir } = await makenet('--name', 'Lab', '--bootstrap', PEER);
		for (let round = 0; round < 40; round++) {
			const runs = await Promise.all(Array.from({ length: 4 }, (_, run) => makenetWith(withTemp(`temp-over-${run}`), '--name', 'Lab', '--bootstrap', PEER, '--description', 'x'.repeat(run * 1500), '--output', join(dir, output))));
			expect(runs.map(({ code }) => code)).toEqual([0, 0, 0, 0]);
			expect(written(dir, 'Lab.lishnet')['name']).toBe('Lab');
		}
	}, 120_000);

for (const [ending, read] of [
	['', (file: string) => readFileSync(file, 'utf8')],
	// As an import reads it, which refuses what follows the end of the compressed data.
	['.gz', (file: string) => gunzipSync(readFileSync(file)).toString()],
] as const)
	it(`leaves a whole file${ending && ` ${ending}`} when a run that names it after the network and one given its path, which do not share a temporary directory, make it at once`, async () => {
		// Of different length, also when it is compressed, so what is mixed of them cannot be read.
		const long = randomBytes(1500).toString('hex');
		for (let round = 0; round < 40; round++) {
			const dir = mkdtempSync(join(fixture, 'both-'));
			const runs = await Promise.all([makenetIn(dir, withTemp('temp-named'), '--name', 'Lab', '--bootstrap', PEER, '--output', `[NAME].lishnet${ending}`), makenetIn(dir, withTemp('temp-given'), '--name', 'Lab', '--bootstrap', PEER, '--description', long, '--output', `Lab.lishnet${ending}`)]);
			expect(runs.map(({ code }) => code)).toEqual([0, 0]);
			expect(JSON.parse(read(join(dir, `Lab.lishnet${ending}`))).name).toBe('Lab');
		}
	}, 120_000);

it.skipIf(process.platform === 'win32')(
	'does not wait for a run that cannot finish another file',
	async () => {
		const dir = mkdtempSync(join(fixture, 'stuck-'));
		expect(Bun.spawnSync(['mkfifo', join(dir, 'Stuck.lishnet')]).exitCode).toBe(0);
		// It holds the pipe open and reads nothing, and the network is more than fits into a pipe.
		const reader = Bun.spawn(['sh', '-c', 'exec sleep 60 < Stuck.lishnet'], { cwd: dir });
		const stuck = Bun.spawn([process.execPath, MAKENET, '--name', 'Stuck', '--bootstrap', PEER, '--description', 'x'.repeat(100_000)], { cwd: dir, env, stdout: Bun.file(join(dir, 'said')), stderr: 'ignore', stdin: 'ignore' });
		try {
			while (
				stuck.exitCode === null &&
				!(
					await Bun.file(join(dir, 'said'))
						.text()
						.catch(() => '')
				).includes('Output file:')
			)
				await Bun.sleep(10);
			await Bun.sleep(200);
			// One of them could share a lock with that run by chance.
			const runs = await Promise.all(['Lab', 'Field'].map(name => makenet('--name', name, '--bootstrap', PEER)));
			expect(runs.map(({ code }) => code)).toContain(0);
			expect(stuck.exitCode).toBeNull();
		} finally {
			stuck.kill();
			reader.kill();
			await Promise.all([stuck.exited, reader.exited]);
		}
	},
	40_000
);

for (const temp of ['of its own', 'that is not there'])
	it(`lets only one of two networks with the same file name write it, and every run of one network, when each run has a temporary directory ${temp}`, async () => {
		for (let round = 0; round < 25; round++) {
			const dir = join(fixture, `apart-${temp.length}-${round}`);
			// The last rounds are of one network, whose runs write over the file of each other.
			const names = round < 15 ? ['A:B', 'A_B', 'A?B', 'A*B'] : ['A:B', 'A:B', 'A:B', 'A:B'];
			const runs = await Promise.all(
				names.map((name, index) => {
					const place = join(fixture, `temp-${temp.length}-${index}`);
					if (temp === 'of its own') mkdirSync(place, { recursive: true });
					// Of a length of its own, so what is mixed of two of them cannot be read.
					return makenetWith({ TMPDIR: place, TEMP: place, TMP: place }, '--name', name, '--bootstrap', PEER, '--description', 'x'.repeat(index * 1500), '--output', join(dir, '[NAME].lishnet'));
				})
			);
			const created = names.filter((_, index) => runs[index]!.code === 0);
			expect(created).toHaveLength(round < 15 ? 1 : names.length);
			expect(written(dir, 'A_B.lishnet')['name']).toBe(created[0]);
		}
	}, 120_000);

it.skipIf(process.platform === 'win32')(
	'writes into a pipe that has the name of the file',
	async () => {
		const dir = mkdtempSync(join(fixture, 'pipe-'));
		expect(Bun.spawnSync(['mkfifo', join(dir, 'Lab.lishnet')]).exitCode).toBe(0);
		const reader = Bun.spawn(['cat', join(dir, 'Lab.lishnet')], { stdout: 'pipe' });
		const { code } = await makenet('--name', 'Lab', '--bootstrap', PEER, '--output', join(dir, '[NAME].lishnet'));
		expect(code).toBe(0);
		expect(JSON.parse(await new Response(reader.stdout).text()).name).toBe('Lab');
	},
	20_000
);

it.skipIf(process.platform === 'win32')('says that a link of the name of the file leads to itself', async () => {
	const dir = mkdtempSync(join(fixture, 'circle-'));
	symlinkSync('Lab.lishnet', join(dir, 'Lab.lishnet'));
	const { code, output } = await makenet('--name', 'Lab', '--bootstrap', PEER, '--output', join(dir, '[NAME].lishnet'));
	expect(code).toBe(1);
	expect(output).toContain('ELOOP');
});

it('lets every run for the same network write its file when they run at once', async () => {
	for (let round = 0; round < 20; round++) {
		const dir = mkdtempSync(join(fixture, 'same-'));
		// The first four find no file, the next four the one of those.
		for (const step of ['new', 'there']) {
			const done = await Promise.all(
				Array.from({ length: 4 }, async (_, run) => {
					const proc = Bun.spawn([process.execPath, MAKENET, '--name', 'A:B', '--bootstrap', PEER, '--description', 'x'.repeat(run * 1500)], { cwd: dir, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
					const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
					return { code, output: out + err };
				})
			);
			for (const { code, output } of done) {
				expect(output, step).toContain(CREATED);
				expect(code).toBe(0);
			}
			// Theirs differ in length, so what is mixed of two of them cannot be read.
			expect(written(dir, 'A_B.lishnet')['name']).toBe('A:B');
			expect(readdirSync(dir)).toEqual(['A_B.lishnet']);
		}
	}
}, 120_000);

it('leaves a path given in --output as it is', async () => {
	const { code, dir, left } = await makenet('--name', 'Lab: one', '--bootstrap', PEER, '--output', 'nets/[NAME].lishnet');
	expect(code).toBe(0);
	expect(left).toEqual(['nets']);
	expect(readdirSync(join(dir, 'nets'))).toEqual(['Lab_ one.lishnet']);
});

it('refuses to run without a name or without a bootstrap peer', async () => {
	const unnamed = await makenet('--bootstrap', PEER);
	expect(unnamed.output).toContain('Error: --name parameter is required');
	expect(unnamed.code).toBe(1);
	expect(unnamed.left).toEqual([]);
	const alone = await makenet('--name', 'Lab');
	expect(alone.output).toContain('Error: At least one --bootstrap parameter is required');
	expect(alone.code).toBe(1);
	expect(alone.left).toEqual([]);
});

it('refuses a bootstrap address that is not a multiaddr', async () => {
	for (const address of ['192.0.2.10:9090', '/ip4/192.0.2.10/tcp/9090', '/ip4/192.0.2.10/p2p/QmYyQSo1c1Ym7orWxLYvCrM2EmxFTANf8wXmmE7DWjhx5N/x/y']) {
		const { code, output, left } = await makenet('--name', 'Lab', '--bootstrap', PEER, '--bootstrap', address);
		expect(output).toContain(`Error: Invalid multiaddr format: ${address}`);
		expect(output).not.toContain('MSYS_NO_PATHCONV');
		expect(code).toBe(1);
		expect(left).toEqual([]);
	}
});

it('says so when the shell turned the address into a path', async () => {
	// What Git Bash on Windows hands over for an argument that starts with a slash.
	const { code, output, left } = await makenet('--name', 'Lab', '--bootstrap', `C:/Program Files/Git${PEER}`);
	expect(output).toContain(`Error: Invalid multiaddr format: C:/Program Files/Git${PEER}`);
	expect(output).toContain('MSYS_NO_PATHCONV=1');
	expect(code).toBe(1);
	expect(left).toEqual([]);
});

it('says in one line that the file could not be written', async () => {
	const taken = join(fixture, 'taken');
	writeFileSync(taken, 'a file where a directory is asked for');
	const { code, output } = await makenet('--name', 'Lab', '--bootstrap', PEER, '--output', join(taken, 'net.lishnet'));
	expect(code).toBe(1);
	expect(output).toContain('Error: ');
	expect(output).not.toContain(CREATED);
	// Neither source lines nor a stack.
	expect(output).not.toContain('makenet.ts');
	expect(output).not.toContain('await Bun.write');
});

it.skipIf(process.platform !== 'win32').each(['CON', 'CONIN$'])('does not wait for the keyboard when the network is named %s, as the console is', name => {
	const dir = mkdtempSync(join(fixture, 'console-'));
	const run = Bun.spawnSync([process.execPath, MAKENET, '--name', name, '--bootstrap', PEER, '--output', '[NAME]'], { cwd: dir, env, stdout: 'pipe', stderr: 'pipe', timeout: 10_000 });
	expect(run.signalCode).toBeUndefined();
	expect(readdirSync(dir)).toEqual([]);
});

it.skipIf(process.platform === 'win32')('leaves no file when it cannot be written whole, so the next run is not refused', async () => {
	const dir = mkdtempSync(join(fixture, 'full-'));
	// No file may grow past zero bytes, as on a full disk; the signal that comes with it would end the program.
	const full = Bun.spawnSync(['sh', '-c', `trap '' XFSZ; ulimit -f 0; exec "$0" "$@"`, process.execPath, MAKENET, '--name', 'Lab', '--bootstrap', PEER], { cwd: dir, env, stdout: 'pipe', stderr: 'pipe' });
	expect(full.exitCode).toBe(1);
	expect(readdirSync(dir)).toEqual([]);
	const again = Bun.spawnSync([process.execPath, MAKENET, '--name', 'Lab', '--bootstrap', PEER], { cwd: dir, env, stdout: 'pipe', stderr: 'pipe' });
	expect(again.stdout.toString()).toContain(CREATED);
});

it.skipIf(process.platform === 'win32')('leaves no file that it made when the one given in --output cannot be written whole', async () => {
	const dir = mkdtempSync(join(fixture, 'full-plain-'));
	for (const [output, left] of [
		['new.lishnet', []],
		['link.lishnet', ['link.lishnet']],
		['there.lishnet', ['link.lishnet', 'there.lishnet']],
	] as const) {
		if (output === 'link.lishnet') symlinkSync('net', join(dir, output));
		if (output === 'there.lishnet') writeFileSync(join(dir, output), 'old');
		// No file may grow past zero bytes, as on a full disk; the signal that comes with it would end the program.
		const run = Bun.spawnSync(['sh', '-c', `trap '' XFSZ; ulimit -f 0; exec "$0" "$@"`, process.execPath, MAKENET, '--name', 'Lab', '--bootstrap', PEER, '--output', output], { cwd: dir, env, stdout: 'pipe', stderr: 'pipe' });
		expect(run.exitCode).toBe(1);
		expect(readdirSync(dir).sort()).toEqual([...left]);
	}
});

it('leaves what another run has put in the place of a file that it could not write whole', async () => {
	const dir = mkdtempSync(join(fixture, 'full-other-'));
	const other = JSON.stringify({ name: 'Lab', networkID: 'other' });
	const full = join(fixture, 'full.ts');
	writeFileSync(
		full,
		`import { writeFileSync } from 'node:fs';
		import { open } from 'node:fs/promises';
		const file = await open(import.meta.path);
		Object.getPrototypeOf(file).writeFile = async () => {
			writeFileSync('Lab.lishnet', ${JSON.stringify(other)});
			throw new Error('no space left on device');
		};
		await file.close();`
	);
	const run = Bun.spawnSync([process.execPath, '--preload', full, MAKENET, '--name', 'Lab', '--bootstrap', PEER], { cwd: dir, env, stdout: 'pipe', stderr: 'pipe' });
	expect(run.stderr.toString()).toContain('no space left on device');
	expect(run.exitCode).toBe(1);
	expect(readFileSync(join(dir, 'Lab.lishnet'), 'utf8')).toBe(other);
});

it.skipIf(process.platform === 'win32')('removes what it could not write whole behind a "..", and not a file of that name elsewhere', async () => {
	const dir = mkdtempSync(join(fixture, 'full-up-'));
	mkdirSync(join(dir, 'else', 'deep'), { recursive: true });
	symlinkSync(join('else', 'deep'), join(dir, 'link'));
	writeFileSync(join(dir, 'net.lishnet'), 'unrelated');
	// No file may grow past zero bytes, as on a full disk; the signal that comes with it would end the program.
	const run = Bun.spawnSync(['sh', '-c', `trap '' XFSZ; ulimit -f 0; exec "$0" "$@"`, process.execPath, MAKENET, '--name', 'Lab', '--bootstrap', PEER, '--output', 'link/../net.lishnet'], { cwd: dir, env, stdout: 'pipe', stderr: 'pipe' });
	expect(run.exitCode).toBe(1);
	expect(readFileSync(join(dir, 'net.lishnet'), 'utf8')).toBe('unrelated');
	expect(readdirSync(join(dir, 'else'))).toEqual(['deep']);
});

it.skipIf(process.platform === 'win32')('leaves a link that leads in a circle', async () => {
	const dir = mkdtempSync(join(fixture, 'circle-'));
	symlinkSync('Lab.lishnet', join(dir, 'Lab.lishnet'));
	for (const output of ['Lab.lishnet', '[NAME].lishnet']) expect(await Bun.spawn([process.execPath, MAKENET, '--name', 'Lab', '--bootstrap', PEER, '--output', output], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' }).exited).toBe(1);
	expect(readlinkSync(join(dir, 'Lab.lishnet'))).toBe('Lab.lishnet');
});

for (const output of ['[NAME].lishnet', 'Lab.lishnet', '[NAME].lishnet.gz']) {
	it(`writes ${output} once also when another program takes it away at once`, async () => {
		const dir = mkdtempSync(join(fixture, 'taken-away-'));
		const file = join(dir, output.replace('[NAME]', 'Lab'));
		const taken: string[] = [];
		for (let run = 0; run < 5; run++) {
			let ended = false;
			const code = Bun.spawn([process.execPath, MAKENET, '--name', 'Lab', '--bootstrap', PEER, '--output', output], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' }).exited.finally(() => (ended = true));
			while (!ended) {
				try {
					taken.push(JSON.parse(output.endsWith('.gz') ? Buffer.from(Bun.gunzipSync(readFileSync(file))).toString() : readFileSync(file, 'utf8')).networkID);
					rmSync(file);
				} catch {
					// Not there, or not whole yet.
				}
				await new Promise(resolve => setImmediate(resolve));
			}
			expect(await code).toBe(0);
			rmSync(file, { force: true });
			expect(taken.length).toBeLessThanOrEqual(run + 1);
		}
		expect(taken.length).toBeGreaterThan(0);
	});
}

it('keeps the file of the network when it cannot be written over', async () => {
	const dir = mkdtempSync(join(fixture, 'closed-'));
	const before = JSON.stringify({ name: 'Lab', networkID: 'old' });
	const write = async (...before: string[]): Promise<number> => await Bun.spawn([...before, process.execPath, MAKENET, '--name', 'Lab', '--bootstrap', PEER], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' }).exited;
	writeFileSync(join(dir, 'Lab.lishnet'), before, { mode: 0o444 });
	// The administrator writes also over a file that is only for reading.
	if (process.getuid?.() !== 0) expect(await write()).toBe(1);
	// No file may grow past one block, which holds what was there but not the new network.
	if (process.platform !== 'win32') expect(await write('bash', '-c', `chmod 644 Lab.lishnet; trap '' XFSZ; ulimit -f 1; exec "$0" "$@" --description ${'x'.repeat(2000)}`)).toBe(1);
	expect(readFileSync(join(dir, 'Lab.lishnet'), 'utf8')).toBe(before);
});

it.skipIf(process.platform === 'win32')(
	'keeps the file of the network when runs at once cannot write it over',
	async () => {
		const dir = mkdtempSync(join(fixture, 'closed-at-once-'));
		const before = JSON.stringify({ name: 'Lab', networkID: 'old' });
		writeFileSync(join(dir, 'Lab.lishnet'), before);
		for (let round = 0; round < 25; round++) {
			// No file may grow past one block, which holds what was there but not the new network.
			const runs = Array.from({ length: 4 }, () => Bun.spawn(['bash', '-c', `trap '' XFSZ; ulimit -f 1; exec "$0" "$@" --description ${'x'.repeat(2000)}`, process.execPath, MAKENET, '--name', 'Lab', '--bootstrap', PEER], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' }).exited);
			expect(await Promise.all(runs)).toEqual([1, 1, 1, 1]);
			expect(readFileSync(join(dir, 'Lab.lishnet'), 'utf8')).toBe(before);
		}
	},
	60_000
);

for (const [output, others, there] of [
	['Lab.lishnet', 'Lab.lishnet', false],
	['[NAME].lishnet', '[NAME].lishnet', false],
	['[NAME].lishnet', '[NAME].lishnet', true],
] as const) {
	it.skipIf(process.platform === 'win32')(
		`leaves the file one run wrote to ${output} when others at once cannot write ${there ? 'over the old one' : 'theirs'} to ${others}`,
		async () => {
			const dir = mkdtempSync(join(fixture, 'mixed-'));
			for (let round = 0; round < 25; round++) {
				rmSync(join(dir, 'Lab.lishnet'), { force: true });
				if (there) writeFileSync(join(dir, 'Lab.lishnet'), JSON.stringify({ name: 'Lab', networkID: 'old' }));
				// No file of the others may grow past one block, which is too little for their network.
				const failing = Array.from({ length: 3 }, () => Bun.spawn(['bash', '-c', `trap '' XFSZ; ulimit -f 1; exec "$0" "$@" --description ${'x'.repeat(2000)}`, process.execPath, MAKENET, '--name', 'Lab', '--bootstrap', PEER, '--output', others], { cwd: dir, env, stdout: 'ignore', stderr: 'ignore' }).exited);
				const good = Bun.spawn([process.execPath, MAKENET, '--name', 'Lab', '--bootstrap', PEER, '--output', output], { cwd: dir, env, stdout: 'pipe', stderr: 'ignore' });
				const printed = await new Response(good.stdout).text();
				expect(await good.exited).toBe(0);
				expect(await Promise.all(failing)).toEqual([1, 1, 1]);
				expect(printed).toContain(written(dir, 'Lab.lishnet')['networkID'] as string);
			}
		},
		60_000
	);
}

/** The lock a run leaves in a temporary directory of its own. */
async function lockOf(cwd: string, output: string): Promise<string> {
	const temp = withTemp(`locks-${++runs}`);
	expect((await makenetIn(cwd, temp, '--name', 'Lab', '--bootstrap', PEER, '--output', output)).code).toBe(0);
	const [lock, ...more] = readdirSync(temp.TMPDIR);
	expect(more).toEqual([]);
	return lock!;
}

it('waits for the same turn when a disk may take two names for one file', async () => {
	const dir = mkdtempSync(join(fixture, 'alike-'));
	for (const [name, same] of [
		['Lab.lishnet', 'LAB.lishnet'],
		['caf\u00e9.lishnet', 'cafe\u0301.lishnet'],
		['ΟΔΟΣ', 'οδοσ'],
	] as const)
		expect([same, await lockOf(dir, same)]).toEqual([same, await lockOf(dir, name)]);
});

it.skipIf(process.platform === 'win32')('waits for the same turn however the path to the file is written', async () => {
	const dir = mkdtempSync(join(fixture, 'spelled-'));
	mkdirSync(join(dir, 'else', 'deep'), { recursive: true });
	symlinkSync('.', join(dir, 'here'));
	symlinkSync('else/Lab.lishnet', join(dir, 'link'));
	symlinkSync('else/deep', join(dir, 'deep'));
	const lock = await lockOf(dir, 'else/Lab.lishnet');
	for (const output of ['else/[NAME].lishnet', './else/deep/../Lab.lishnet', join(dir, 'else/Lab.lishnet'), 'here/else/Lab.lishnet', 'link', 'here/link', 'deep/../Lab.lishnet', 'deep/../[NAME].lishnet']) expect([output, await lockOf(dir, output)]).toEqual([output, lock]);
	// One of them could share the lock by chance.
	expect([await lockOf(dir, 'else/Other.lishnet'), await lockOf(dir, 'else/Field.lishnet')].some(other => other !== lock)).toBe(true);
	expect(readdirSync(dir).sort()).toEqual(['deep', 'else', 'here', 'link']);
	expect(readdirSync(join(dir, 'else')).sort()).toEqual(['Field.lishnet', 'Lab.lishnet', 'Other.lishnet', 'deep']);
});

it.skipIf(process.platform === 'win32')('makes a directory after ".." where the link before it leads', async () => {
	const dir = mkdtempSync(join(fixture, 'up-'));
	mkdirSync(join(dir, 'else', 'deep'), { recursive: true });
	symlinkSync('else/deep', join(dir, 'link'));
	symlinkSync('real/net', join(dir, 'else', 'Lab.lishnet'));
	for (const [output, made] of [
		['link/../[NAME].lishnet', 'else/real/net'],
		['link/../named/[NAME].lishnet', 'else/named/Lab.lishnet'],
		['link/../whole/net', 'else/whole/net'],
	] as const) {
		expect((await makenetIn(dir, {}, '--name', 'Lab', '--bootstrap', PEER, '--output', output)).output).toContain(CREATED);
		expect(written(dir, made)['name']).toBe('Lab');
	}
	expect(readdirSync(dir).sort()).toEqual(['else', 'link']);
});

it.skipIf(!canLink)('finds the file of a link that is in a linked directory', async () => {
	const dir = mkdtempSync(join(fixture, 'far-'));
	mkdirSync(join(dir, 'else', 'deep'), { recursive: true });
	symlinkSync(join('else', 'deep'), join(dir, 'link'), 'dir');
	symlinkSync(join('..', 'shared', 'net'), join(dir, 'else', 'deep', 'Lab.lishnet'), 'file');
	// Windows says of a link only that what it leads to is missing, not where that would be.
	if (process.platform === 'win32') mkdirSync(join(dir, 'else', 'shared'));
	const make = () => makenetIn(dir, {}, '--name', 'Lab', '--bootstrap', PEER, '--output', 'link/[NAME].lishnet');
	expect((await make()).output).toContain(CREATED);
	expect(written(join(dir, 'else', 'shared'), 'net')['name']).toBe('Lab');
	const other = JSON.stringify({ name: 'Other' });
	writeFileSync(join(dir, 'else', 'shared', 'net'), other);
	expect((await make()).output).toContain('is not of the network "Lab"');
	expect(readFileSync(join(dir, 'else', 'shared', 'net'), 'utf8')).toBe(other);
	expect(readdirSync(dir).sort()).toEqual(['else', 'link']);
});

it.skipIf(process.platform !== 'win32' || !canLink)('makes the file where Windows leads with a link in a junction', async () => {
	const dir = mkdtempSync(join(fixture, 'junction-'));
	mkdirSync(join(dir, 'else', 'deep'), { recursive: true });
	mkdirSync(join(dir, 'else', 'shared'));
	mkdirSync(join(dir, 'shared'));
	symlinkSync(join(dir, 'else', 'deep'), join(dir, 'junction'), 'junction');
	symlinkSync(join('..', 'shared', 'net'), join(dir, 'else', 'deep', 'Lab.lishnet'), 'file');
	for (const output of ['junction/[NAME].lishnet', 'junction/Lab.lishnet']) {
		expect((await makenetIn(dir, {}, '--name', 'Lab', '--bootstrap', PEER, '--output', output)).output).toContain(CREATED);
		expect(written(join(dir, 'shared'), 'net')['name']).toBe('Lab');
		rmSync(join(dir, 'shared', 'net'));
	}
	expect(readdirSync(join(dir, 'else', 'shared'))).toEqual([]);
});

it('takes the file of its network for its own also with a byte order mark', async () => {
	const dir = mkdtempSync(join(fixture, 'mark-'));
	writeFileSync(join(dir, 'Lab.lishnet'), `\uFEFF${JSON.stringify({ name: 'Lab' })}`);
	expect((await makenetIn(dir, {}, '--name', 'Lab', '--bootstrap', PEER)).output).toContain(CREATED);
});

it.skipIf(process.platform === 'win32')('does not follow a link in the place of its lock', async () => {
	const dir = mkdtempSync(join(fixture, 'planted-'));
	const lock = await lockOf(dir, 'net');
	const temp = withTemp('planted');
	symlinkSync(join(dir, 'made'), join(temp.TMPDIR, lock));
	const { output, left } = await makenetIn(dir, temp, '--name', 'Lab', '--bootstrap', PEER, '--output', 'net');
	expect(output).toContain(CREATED);
	expect(left).toEqual(['net']);
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('says why the file already there cannot be read', async () => {
	const dir = mkdtempSync(join(fixture, 'unread-'));
	writeFileSync(join(dir, 'Lab.lishnet'), JSON.stringify({ name: 'Lab' }), { mode: 0o000 });
	const { code, output } = await makenet('--name', 'Lab', '--bootstrap', PEER, '--output', join(dir, '[NAME].lishnet'));
	expect(code).toBe(1);
	expect(output).toContain('EACCES');
});

it.skipIf(process.platform === 'win32')('makes the file a link of its name leads to', async () => {
	const dir = mkdtempSync(join(fixture, 'dangling-'));
	symlinkSync('net', join(dir, 'Lab.lishnet'));
	const full = Bun.spawnSync(['sh', '-c', `trap '' XFSZ; ulimit -f 0; exec "$0" "$@"`, process.execPath, MAKENET, '--name', 'Lab', '--bootstrap', PEER], { cwd: dir, env, stdout: 'pipe', stderr: 'pipe' });
	expect(full.exitCode).toBe(1);
	expect(readdirSync(dir)).toEqual(['Lab.lishnet']);
	expect((await makenet('--name', 'Lab', '--bootstrap', PEER, '--output', join(dir, '[NAME].lishnet'))).code).toBe(0);
	expect(lstatSync(join(dir, 'Lab.lishnet')).isSymbolicLink()).toBe(true);
	expect(written(dir, 'net')['name']).toBe('Lab');
});

it.skipIf(process.platform === 'win32')('keeps the link and the permissions of the file of the network it writes over', async () => {
	const dir = mkdtempSync(join(fixture, 'linked-'));
	mkdirSync(join(dir, 'real'));
	writeFileSync(join(dir, 'real', 'net'), JSON.stringify({ name: 'Lab' }), { mode: 0o600 });
	symlinkSync('real/net', join(dir, 'Lab.lishnet'));
	const { code } = await makenet('--name', 'Lab', '--bootstrap', PEER, '--output', join(dir, '[NAME].lishnet'));
	expect(code).toBe(0);
	expect(lstatSync(join(dir, 'Lab.lishnet')).isSymbolicLink()).toBe(true);
	expect(statSync(join(dir, 'real', 'net')).mode & 0o777).toBe(0o600);
	expect(written(join(dir, 'real'), 'net')['bootstrapPeers']).toEqual([PEER]);
});

it('prints its help and writes nothing', async () => {
	const { code, output, left } = await makenet('--help');
	expect(output).toContain('Usage: ./makenet.sh --name <network-name> --bootstrap <multiaddr> [options]');
	expect(code).toBe(0);
	expect(left).toEqual([]);
});
