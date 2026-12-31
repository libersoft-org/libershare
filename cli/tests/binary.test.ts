import { afterAll, expect, it } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LIST } from './samples.ts';
import { BINARY, standIn, TOOL, toolCommand } from './stand-in.ts';

/**
 * The built binary. `LIBERSHARE_CLI_BINARY=<path> bun test` runs every test of the tool against
 * it; what holds for the binary alone is tested here.
 */

const server = standIn();
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'libershare-cli-binary-')));
afterAll(() => rmSync(dir, { recursive: true }));

it('the tests run the built binary when LIBERSHARE_CLI_BINARY names one, and the sources otherwise', () => {
	expect(toolCommand({})).toEqual([process.execPath, TOOL]);
	expect(toolCommand({ LIBERSHARE_CLI_BINARY: '/opt/libershare-cli' })).toEqual(['/opt/libershare-cli']);
});

// Bun reads both files itself; the binary is built not to. The launch scripts have a test of their own.
it.skipIf(!BINARY)('the binary takes neither a token nor code from the directory it is started in', async () => {
	writeFileSync(join(dir, '.env'), 'LISH_TOKEN=token-from-dotenv\n');
	writeFileSync(join(dir, 'bunfig.toml'), 'preload = ["./preloaded.ts"]\n');
	writeFileSync(join(dir, 'preloaded.ts'), 'console.log("code from the working directory ran");\n');
	server.answer({ 'lishs.list': LIST });
	const { code, out } = await server.runWith({ cwd: dir }, 'lish', 'list');
	expect(out).not.toContain('code from the working directory ran');
	expect(new URL(server.handshakes[0]!).searchParams.get('token')).toBeNull();
	expect(code).toBe(0);
});
