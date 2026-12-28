import { expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * The launch scripts that lie next to the backend. Their help tells the user to call them as
 * `./makelish.sh`, so they have to find the programs from their own directory and from any other.
 */

const BACKEND = join(import.meta.dir, '..', '..', 'backend');
const windows = process.platform === 'win32';

/** The environment with the running Bun first on the search path: the scripts call it by name. */
function environment(): Record<string, string> {
	const env: Record<string, string> = { ...(process.env as Record<string, string>) };
	const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH';
	env[key] = dirname(process.execPath) + delimiter + (env[key] ?? '');
	return env;
}

async function launch(script: string, cwd: string): Promise<{ code: number; output: string }> {
	const command = windows ? ['cmd', '/d', '/c', join(BACKEND, `${script}.bat`), '--help'] : ['sh', join(BACKEND, `${script}.sh`), '--help'];
	const proc = Bun.spawn(command, { cwd, env: environment(), stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, output: out + err };
}

// The interactive client has a shell script only.
const scripts: Array<[string, string]> = [['makelish', 'Usage: ./makelish.sh'], ['makenet', 'Usage: ./makenet.sh'], ['libershare-cli', 'Usage: libershare-cli [options] <command>'], ...(windows ? [] : ([['cli', 'Usage: bun cli.ts']] as Array<[string, string]>))];

for (const [script, usage] of scripts) {
	it(`${script}: its launch script starts the program from its own directory and from another one`, async () => {
		for (const cwd of [BACKEND, tmpdir()]) {
			const { code, output } = await launch(script, cwd);
			expect(output).toContain(usage);
			expect(code).toBe(0);
		}
	}, 30_000);
}

const gitShell = join(process.env['ProgramFiles'] ?? '', 'Git', 'bin', 'sh.exe');
for (const script of ['makelish', 'makenet', 'cli']) {
	it.if(windows && existsSync(gitShell))(
		`${script}: its shell script starts the program in Git Bash with the path conversion turned off`,
		async () => {
			const path = `/${join(BACKEND, `${script}.sh`).replace(':', '').replaceAll('\\', '/')}`;
			const proc = Bun.spawn([gitShell, '-c', `"${path}" --help`], { cwd: tmpdir(), env: { ...environment(), MSYS_NO_PATHCONV: '1' }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
			const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
			expect(out + err).toContain('Usage:');
			expect(code).toBe(0);
		},
		30_000
	);
}
