import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { packageNames } from './package-output.ts';
import { checkArch, verifyType } from './package-type.ts';

const [arch, build, stage, ...formats] = Bun.argv.slice(2);
if (!arch || !build || !stage || !formats.length) throw Error('Expected architecture, binary directory, package directory and formats');
const product = JSON.parse(readFileSync(resolve(import.meta.dir, '../../shared/src/product.json'), 'utf8'));
const original = readFileSync(join(build, product.name + '.exe'));
const names = packageNames(product, 'windows', arch);
const backend = resolve(import.meta.dir, '../../backend/build');
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const thumbprint = process.env['WINDOWS_CERTIFICATE_THUMBPRINT']?.replaceAll(' ', '');
// Git Bash puts GNU tar first in PATH, which takes the drive letter for a remote host.
const tar = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe');
const sevenZip = Bun.which('7z') ?? join(process.env['ProgramFiles'] ?? 'C:\\Program Files', '7-Zip', '7z.exe');

function run(args: string[], env = process.env): void {
	const result = Bun.spawnSync(args, { env, stdout: 'pipe', stderr: 'pipe' });
	if (result.exitCode !== 0) throw Error(`${args[0]} could not verify package: ${result.stderr.toString()}`);
}

// Windows PowerShell started below PowerShell 7 inherits its module path and cannot load Get-AuthenticodeSignature.
const powershell = Bun.which('pwsh.exe') ?? 'powershell.exe';

function verifySignature(file: string): void {
	if (!thumbprint) return;
	const check = "$ErrorActionPreference='Stop'; $s=Get-AuthenticodeSignature -LiteralPath $env:LISH_SIGNED_FILE; if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Thumbprint -ne $env:LISH_SIGNER) { throw 'Unexpected Authenticode signature' }";
	run([powershell, '-NoProfile', '-NonInteractive', '-Command', check], { ...process.env, LISH_SIGNER: thumbprint, LISH_SIGNED_FILE: file });
}

function files(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return files(path);
		if (!entry.isFile()) throw Error('Unexpected non-file in Windows package');
		return [path];
	});
}

function verifyPayload(dir: string, format: string, cpu: string): void {
	if (format !== 'msi' && format !== 'nsis' && format !== 'zip') throw Error('Unexpected Windows format');
	const portable = format === 'zip';
	const expected = new Set<string>();
	for (const name of ['lish-backend.exe', 'lish-network-helper.exe', 'lish-network-launcher.exe']) {
		const file = join(backend, name);
		const data = readFileSync(file);
		checkArch(data, 'windows', cpu);
		if (!portable || name === 'lish-backend.exe') {
			verifySignature(file);
			expected.add(hash(data));
		}
	}
	let main: string | undefined;
	for (const file of files(dir)) {
		const bytes = readFileSync(file);
		if (expected.delete(hash(bytes))) continue;
		if (portable && file === join(dir, 'Debug.bat')) continue;
		// MSI stores resources by file ID. Locate the main executable by its Tauri slot.
		if (bytes.length < original.length || bytes.toString('ascii', 0, 2) !== 'MZ') {
			if (portable) throw Error('Unexpected file in portable ZIP');
			continue;
		}
		if (main) throw Error('Duplicate Windows executable');
		checkArch(bytes, 'windows', cpu);
		verifyType(original, bytes, portable ? 'portable' : format);
		main = file;
	}
	if (!main || expected.size) throw Error('Missing or changed Windows executable');
	if (thumbprint) {
		const exe = join(dir, 'signature-check.exe');
		copyFileSync(main, exe);
		verifySignature(exe);
	}
}

for (const format of formats) {
	const name = names[format];
	if (!name) throw Error('Invalid Windows package');
	const file = join(stage, name);
	const dir = mkdtempSync(join(tmpdir(), 'lish-win-'));
	try {
		if (format === 'zip') {
			run([tar, '-xf', file, '-C', dir]);
		} else {
			verifySignature(file);
			if (!existsSync(sevenZip)) throw Error('7-Zip is required to verify Windows installers');
			run([sevenZip, 'x', '-y', '-o' + dir, file]);
			// Depending on 7-Zip, MSI extraction may leave the embedded cabinet unopened.
			if (format === 'msi') {
				for (const cab of files(dir).filter(path => path.toLowerCase().endsWith('.cab'))) {
					run([sevenZip, 'x', '-y', '-o' + dir, cab]);
				}
			}
		}
		verifyPayload(dir, format, arch);
		console.log(`Verified ${name} payload`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
