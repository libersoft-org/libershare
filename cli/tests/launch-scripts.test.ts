import { expect, it } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { LIST } from './samples.ts';
import { standIn } from './stand-in.ts';

/**
 * The launch scripts that lie next to the backend. Their help tells the user to call them as
 * `./makelish.sh`, so they have to find the programs from their own directory and from any other.
 */

const BACKEND = join(import.meta.dir, '..', '..', 'backend');
const windows = process.platform === 'win32';

/** The environment with the running Bun first on the search path, as the scripts call it by name, and without a backend of the user. */
function environment(): Record<string, string> {
	const env: Record<string, string> = { ...(process.env as Record<string, string>) };
	delete env['LISH_TOKEN'];
	delete env['LISH_URL'];
	const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH';
	env[key] = dirname(process.execPath) + delimiter + (env[key] ?? '');
	return env;
}

async function run(command: string[], cwd: string, env = environment()): Promise<{ code: number; output: string }> {
	const proc = Bun.spawn(command, { cwd, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, output: out + err };
}

function launch(script: string, cwd: string, ...args: string[]): Promise<{ code: number; output: string }> {
	return run([...(windows ? ['cmd', '/d', '/c', join(BACKEND, `${script}.bat`)] : ['sh', join(BACKEND, `${script}.sh`)]), ...args], cwd);
}

// The interactive client has a shell script only.
const scripts: Array<[string, string]> = [['makelish', 'Usage: ./makelish.sh'], ['makenet', 'Usage: ./makenet.sh'], ['libershare-cli', 'Usage: libershare-cli [options] <command>'], ...(windows ? [] : ([['cli', 'Usage: bun cli.ts']] as Array<[string, string]>))];

for (const [script, usage] of scripts) {
	it(`${script}: its launch script starts the program from its own directory and from another one`, async () => {
		for (const cwd of [BACKEND, tmpdir()]) {
			const { code, output } = await launch(script, cwd, '--help');
			expect(output).toContain(usage);
			expect(code).toBe(0);
		}
	}, 30_000);

	it(`${script}: its launch script runs no code from the directory it is started in`, async () => {
		const cwd = mkdtempSync(join(tmpdir(), 'libershare-launch-'));
		try {
			writeFileSync(join(cwd, 'bunfig.toml'), 'preload = ["./preloaded.ts"]\n');
			writeFileSync(join(cwd, 'preloaded.ts'), 'console.log("code from the working directory ran");\n');
			const { code, output } = await launch(script, cwd, '--help');
			expect(output).toContain(usage);
			expect(output).not.toContain('code from the working directory ran');
			expect(code).toBe(0);
		} finally {
			rmSync(cwd, { recursive: true });
		}
	}, 30_000);

	it.if(windows)(
		`${script}: its launch script starts the program also when PATH finds it by a name in quotes`,
		async () => {
			const dir = mkdtempSync(join(tmpdir(), 'libershare-launch-'));
			try {
				for (const name of ['cli', 'here']) mkdirSync(join(dir, name));
				writeFileSync(join(dir, 'cli', `${script}.ts`), 'console.log("another program ran");\n');
				writeFileSync(join(dir, 'here', 'call.bat'), `@"${script}.bat" --help\r\n`);
				const env = environment();
				const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH')!;
				env[key] = BACKEND + delimiter + env[key];
				const { code, output } = await run(['cmd', '/d', '/c', join(dir, 'here', 'call.bat')], join(dir, 'here'), env);
				expect(output).toContain(usage);
				expect(output).not.toContain('another program ran');
				expect(code).toBe(0);
			} finally {
				rmSync(dir, { recursive: true });
			}
		},
		30_000
	);

	it.skipIf(windows)(
		`${script}: its launch script starts the program also through a link to it`,
		async () => {
			const dir = mkdtempSync(join(tmpdir(), 'libershare-launch-'));
			try {
				symlinkSync(join(BACKEND, `${script}.sh`), join(dir, script));
				const { code, output } = await run([join(dir, script), '--help'], dir);
				expect(output).toContain(usage);
				expect(code).toBe(0);
			} finally {
				rmSync(dir, { recursive: true });
			}
		},
		30_000
	);
}

it.skipIf(windows)('build.sh refuses a --target without a value instead of building for this machine', async () => {
	// In a directory of its own: what is built there stays when it does build.
	const dir = mkdtempSync(join(tmpdir(), 'libershare-launch-'));
	try {
		cpSync(join(import.meta.dir, '..', 'build.sh'), join(dir, 'build.sh'));
		const { code, output } = await run(['sh', join(dir, 'build.sh'), '--target'], dir);
		expect(output).toBe('--target needs a value\n');
		expect(code).toBe(1);
	} finally {
		rmSync(dir, { recursive: true });
	}
});

it('makelish: its launch script sends no token from the directory it is started in', async () => {
	const cwd = mkdtempSync(join(tmpdir(), 'libershare-launch-'));
	const asked: string[] = [];
	const server = Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		fetch(req) {
			asked.push(new URL(req.url).search);
			return new Response('no backend', { status: 400 });
		},
	});
	try {
		writeFileSync(join(cwd, '.env'), 'LISH_TOKEN=token-from-dotenv\n');
		await launch('makelish', cwd, '--input', 'data', '--add-to-sharing', '--url', `ws://127.0.0.1:${server.port}`);
		expect(asked).toEqual(['']);
	} finally {
		void server.stop(true);
		rmSync(cwd, { recursive: true });
	}
}, 30_000);

const gitShell = join(process.env['ProgramFiles'] ?? '', 'Git', 'bin', 'sh.exe');
for (const script of ['makelish', 'makenet', 'cli', 'libershare-cli']) {
	it.if(windows && existsSync(gitShell))(
		`${script}: its shell script starts the program in Git Bash with the path conversion turned off`,
		async () => {
			const path = `/${join(BACKEND, `${script}.sh`).replace(':', '').replaceAll('\\', '/')}`;
			const { code, output } = await run([gitShell, '-c', `"${path}" --help`], tmpdir(), { ...environment(), MSYS_NO_PATHCONV: '1' });
			expect(output).toContain('Usage:');
			expect(code).toBe(0);
		},
		30_000
	);
}

const server = standIn();
const toolScript = join(BACKEND, `libershare-cli.${windows ? 'bat' : 'sh'}`);
const inGitBash = [gitShell, '-c', `"${join(BACKEND, 'libershare-cli.sh').replaceAll('\\', '/')}" "$@"`, 'sh'];
for (const [how, command, env, possible] of [
	['its launch script', [...(windows ? ['cmd', '/d', '/c'] : ['sh']), toolScript], {}, true],
	['its shell script in Git Bash', inGitBash, {}, windows && existsSync(gitShell)],
	['its shell script in Git Bash with the path conversion turned off', inGitBash, { MSYS_NO_PATHCONV: '1' }, windows && existsSync(gitShell)],
] as Array<[string, string[], Record<string, string>, boolean]>)
	it.if(possible)(
		`libershare-cli: ${how} takes neither a token nor code from the directory it is started in`,
		async () => {
			const cwd = mkdtempSync(join(tmpdir(), 'libershare-launch-'));
			try {
				writeFileSync(join(cwd, '.env'), 'LISH_TOKEN=token-from-dotenv\n');
				writeFileSync(join(cwd, 'bunfig.toml'), 'preload = ["./preloaded.ts"]\n');
				writeFileSync(join(cwd, 'preloaded.ts'), 'console.log("code from the working directory ran");\n');
				server.answer({ 'lishs.list': LIST });
				const { code, out, err } = await server.runWith({ command, cwd, env: { ...environment(), ...env } }, 'lish', 'list');
				expect(out + err).not.toContain('code from the working directory ran');
				expect(code).toBe(0);
				expect(new URL(server.handshakes[0]!).searchParams.get('token')).toBeNull();
			} finally {
				rmSync(cwd, { recursive: true });
			}
		},
		30_000
	);

it.if(windows && existsSync(gitShell)).each([
	['makenet', ''],
	['libershare-cli', ' network create'],
])(
	'%s: its shell script keeps Git Bash from rewriting a peer address',
	async (name, action) => {
		const dir = mkdtempSync(join(tmpdir(), 'libershare-launch-'));
		try {
			const id = 'QmYyQSo1c1Ym7orWxLYvCrM2EmxFTANf8wXmmE7DWjhx5N';
			const peers = [`/ip4/203.0.113.5/tcp/9090/p2p/${id}`, `/ip6/2001:db8::5/tcp/9090/p2p/${id}`, `/dns4/bootstrap.example.com/tcp/9090/p2p/${id}`];
			// The lock of the run goes with the directory.
			const env: Record<string, string> = { ...environment(), TEMP: dir, TMP: dir };
			delete env['MSYS_NO_PATHCONV'];
			delete env['MSYS2_ARG_CONV_EXCL'];
			const script = join(BACKEND, `${name}.sh`).replaceAll('\\', '/');
			// Called from a command line of the shell, as typed: only there would the addresses be rewritten.
			const command = `"${script}"${action} --name Lab ${peers.map(peer => `--bootstrap ${peer}`).join(' ')} --output net.lishnet`;
			const { code, output } = await run([gitShell, '-c', command], dir, env);
			expect(output).toContain('created successfully');
			expect(code).toBe(0);
			expect(JSON.parse(readFileSync(join(dir, 'net.lishnet'), 'utf8')).bootstrapPeers).toEqual(peers);
		} finally {
			rmSync(dir, { recursive: true });
		}
	},
	30_000
);
