import { constants, Database } from 'bun:sqlite';
import { realpathSync } from 'node:fs';
import { mkdir, open, readFile, readlink, realpath, rm, stat, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, zstdDecompressSync } from 'node:zlib';
import { detectCompression, formatBytes, type CompressionAlgorithm, type ILISHNetwork } from '@shared';
import { filledValueOf, refuseUnknown, valueOf } from './arguments';
import { ADDRESS_TURNED_PATH, isAddressTurnedPath } from './path-utils.ts';

/**
 * Characters a file name cannot hold on at least one of the systems a network file travels
 * between. On Windows a colon would write into a stream of another, empty-looking file.
 */
const NOT_IN_FILE_NAME = /[<>:"/\\|?*\x00-\x1f]/g;

/** The way the backend reads them: the functions of Bun leave out what follows the end of the compressed data. */
const DECOMPRESS: Record<CompressionAlgorithm, (data: Uint8Array<ArrayBuffer>) => Uint8Array> = {
	gzip: data => gunzipSync(data),
	brotli: data => brotliDecompressSync(data),
	zstd: data => zstdDecompressSync(data),
};

/** Read a network file. A byte order mark, which some editors put before the text, is left out. */
function parse(path: string, bytes: Uint8Array<ArrayBuffer>): any {
	const algorithm = detectCompression(path);
	return JSON.parse(new TextDecoder().decode(algorithm ? DECOMPRESS[algorithm](bytes) : bytes));
}

/**
 * Let one run at a time look at the file at `place` and write it, until the returned lock is closed. The system
 * gives the lock back also when the program is ended.
 */
function takeTurn(place: string): Database | undefined {
	let lock: Database | undefined;
	try {
		// Out of 4096, so that runs for other files seldom wait and the locks left behind stay few. "Lab" and "lab" can be one file, as can two Unicode forms of a name.
		// Capitals come last: the small sigma has two forms, and which one a name gets depends on the letters around it.
		const slot = BigInt(Bun.hash(place.normalize('NFC').toLowerCase().toUpperCase())) % 4096n;
		const file = join(realpathSync(tmpdir()), `libershare-makenet-${process.getuid?.() ?? 'user'}-${slot}.lock`);
		// Everybody can put a link of that name into a shared directory; following it would make a file wherever it leads.
		lock = new Database(file, constants.SQLITE_OPEN_READWRITE | constants.SQLITE_OPEN_CREATE | constants.SQLITE_OPEN_NOFOLLOW);
		lock.run('PRAGMA busy_timeout = 10000');
		lock.run('BEGIN EXCLUSIVE');
		return lock;
	} catch (error: any) {
		lock?.close();
		if (String(error.code).startsWith('SQLITE_BUSY')) throw new Error('another makenet has been writing its file for too long');
		// Without a place for the lock a single run still works, and two networks still do not share a file.
		return undefined;
	}
}

/** Refuse a file that is not of the network `name`; tells whether there is one of that network. Two names can give one file: "A:B" and "A_B", or on Windows and macOS "Lab" and "lab". */
async function refuseOther(path: string, name: string): Promise<boolean> {
	let taken: unknown;
	for (const deadline = Date.now() + 1000; ; await Bun.sleep(20)) {
		if (!(await Bun.file(path).exists())) return false;
		// What keeps it from being read is for the user to know.
		const content = await readFile(path).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== 'ENOENT') throw error;
		});
		if (!content) return false;
		try {
			taken = parse(path, content)?.name;
			break;
		} catch {
			// A run that does not share the lock may be just writing it.
			if (Date.now() >= deadline) break;
		}
	}
	if (taken !== name) throw new Error(`${path} is already there and is not of the network "${name}"; choose another file with --output`);
	return true;
}

/** What is in a file. Nothing else is read: a pipe would never end, nor would the console, which "CON" and "CONIN$" are on Windows. */
async function contentOf(path: string): Promise<Buffer<ArrayBuffer> | undefined> {
	const there = await stat(path).catch(() => undefined);
	return there?.isFile() ? readFile(path).catch(() => undefined) : undefined;
}

/** Remove what a failed run has written of its content, unless another run has put its own in its place. */
async function removePart(path: string, content: Uint8Array): Promise<void> {
	const place = await endOfLinks(path);
	const left = await contentOf(place);
	if (left?.equals(content.subarray(0, left.length))) await rm(place);
}

/** Fill the file at `path`, which this run has just made. When it cannot be written whole, it goes. */
async function fill(file: FileHandle, path: string, content: Uint8Array): Promise<void> {
	try {
		await file.writeFile(content);
		await file.close();
	} catch (error) {
		await file.close().catch(() => {});
		await removePart(path, content).catch(() => {});
		throw error;
	}
}

/** Write the file. When it cannot be written whole, what was there is put back, and a file that this run made goes. */
async function write(path: string, content: Uint8Array): Promise<void> {
	const there = await stat(path).catch(() => undefined);
	if (!there) {
		// Where a link leads to no file yet, only the file is made and may go.
		const file = await open(await endOfLinks(path), 'wx').catch(() => undefined);
		if (file) return fill(file, path, content);
	}
	const before = await contentOf(path);
	try {
		await Bun.write(path, content);
	} catch (error) {
		// A full disk has room for what was there.
		if (before) await Bun.write(path, before).catch(() => {});
		throw error;
	}
}

/**
 * Write over a file until what is in it is what was written. Runs that do not share the lock can do so at once and
 * mix their contents; the one that writes last also looks last.
 */
async function writeOver(path: string, content: Uint8Array): Promise<void> {
	for (let tries = 0; tries < 40; tries++) {
		await write(path, content);
		try {
			// A device or a pipe does not give back what it got.
			if (!(await stat(path)).isFile() || (await readFile(path)).equals(content)) return;
		} catch {
			// What was written is not for this user to read, or another program has taken it away already.
			return;
		}
	}
	throw new Error(`${path} is being written by other programs`);
}

/** Where a directory really is. Name by name: Bun before 1.4.5 drops a ".." together with the name before it, also when that is a link. */
async function realDirectory(path: string): Promise<string> {
	// That is what Windows itself does.
	if (process.platform === 'win32') return realpath(path);
	let place = isAbsolute(path) ? '/' : await realpath('.');
	for (const name of path.split('/')) place = await realpath(join(place, name));
	return place;
}

/** Where a path leads to, also when there is no file yet at the end of its links. Then Windows gives the link back. */
async function endOfLinks(path: string): Promise<string> {
	// Windows makes the file a link leads to by itself, and what a link in a junction or on another drive means is best left to it.
	if (process.platform === 'win32') return realpath(path).catch(() => path);
	let place = path;
	for (let links = 0; links < 40; links++) {
		const target = await readlink(place).catch(() => undefined);
		if (target === undefined) break;
		// A link leads on from where it really is.
		place = isAbsolute(target) ? target : `${await realDirectory(dirname(place))}/${target}`;
	}
	return place;
}

/** The file a path leads to, as every other path to it gives it. Makes its directory. */
async function placeOf(path: string): Promise<string> {
	const end = await endOfLinks(path);
	// Left as it is typed: the system goes up with ".." from where a link leads, not from where the link is.
	const dir = dirname(end);
	// Without the directory the write fails.
	await mkdir(dir, { recursive: true }).catch(() => {});
	return join(await realDirectory(dir).catch(() => resolve(dir)), basename(end));
}

/** Whether what is in the file at `path` is one network and not a part of one or what two runs mixed. */
function isWhole(path: string, content: Uint8Array<ArrayBuffer>): boolean {
	try {
		parse(path, content);
		return true;
	} catch {
		return false;
	}
}

/**
 * Write a file named after its network. Only the run that makes the file fills it, so of two networks with one
 * file name the later one finds the file of the other, also when the runs do not share the lock.
 */
async function writeNamed(path: string, name: string, content: Uint8Array): Promise<void> {
	for (let tries = 0; tries < 40; tries++) {
		const place = await endOfLinks(path);
		const file = await open(place, 'wx').catch((error: NodeJS.ErrnoException) => {
			if (error.code !== 'EEXIST') throw error;
		});
		if (file) {
			await fill(file, path, content);
			// A run that was given the whole path does not wait for this one and may have written at the same time.
			const left = await contentOf(place);
			return left && !isWhole(path, left) ? writeOver(path, content) : undefined;
		}
		// Something that is no file is not read: a pipe would never end, and of a directory the write complains.
		const there = await stat(path).catch(() => undefined);
		if (there && !there.isFile()) return write(path, content);
		if (there && (await refuseOther(path, name))) return writeOver(path, content);
		// Not there any more: the run that made it could not fill it.
	}
	// A link in a circle says so here.
	await stat(path);
	throw new Error(`${path} is being written by other programs`);
}

interface IArgs {
	name?: string;
	description?: string;
	bootstrap?: string[];
	output?: string;
}

const COMPRESS: Record<CompressionAlgorithm, (data: Uint8Array<ArrayBuffer>) => Uint8Array> = {
	gzip: data => Bun.gzipSync(data),
	brotli: data => brotliCompressSync(data),
	zstd: data => Bun.zstdCompressSync(data),
};

/** The content of a network file. An import tells a compressed file by the ending of its name only, so a name with such an ending gets one. */
function contentFor(file: string, network: ILISHNetwork): Uint8Array {
	const text = new TextEncoder().encode(JSON.stringify(network, null, '\t'));
	const algorithm = detectCompression(file);
	return algorithm ? COMPRESS[algorithm](text) : text;
}

function showHelp(program: string): void {
	console.log('Usage: ' + program + ' --name <network-name> --bootstrap <multiaddr> [options]');
	console.log('');
	console.log('Options:');
	console.log('  --name <text>            Network name (required)');
	console.log('  --bootstrap <multiaddr>  Bootstrap peer multiaddr (required, can be specified multiple times)');
	console.log('  --description <text>     Description for the network (optional)');
	console.log('  --output <path>          Output network file (optional, default: [NAME].lishnet)');
	console.log('                           Supports placeholders: [UUID], [NAME]');
	console.log('                           [UUID] will be replaced with network UUID');
	console.log('                           [NAME] will be replaced with network name,');
	console.log('                           with _ for each character a file name cannot hold');
	console.log('                           A name that ends with .gz, .br or .zst gets a compressed file.');
	console.log('  -h, --help               Show this help message');
	console.log('');
	console.log('Multiaddr format examples:');
	console.log('  /ip4/192.168.0.10/tcp/9090/p2p/QmYyQSo1c1Ym7orWxLYvCrM2EmxFTANf8wXmmE7DWjhx5N');
	console.log('  /dns4/bootstrap.example.com/tcp/7070/p2p/QmU3vQnXwYp7zRfKjLmN9BcDeTpRsWxYvZqNmLkJhGfTxP');
	console.log('  /ip6/fd00::1/tcp/5050/p2p/QmV9wRyYzP8bNcMjDkLqTnWsXvZpRmLkJhGfTxPuOnXwYq');
	console.log('');
	console.log('Examples:');
	console.log('  ' + program + ' --name "Open source network" --bootstrap "/ip4/192.168.0.10/tcp/9090/p2p/Qm..."');
	console.log('  ' + program + ' --name "Research network" --bootstrap "/ip4/192.168.0.10/tcp/9090/p2p/Qm..." --bootstrap "/ip4/192.168.0.11/tcp/7070/p2p/Qm..." --description "Private research network"');
	console.log('  ' + program + ' --name "Lab network" --bootstrap "/dns4/bootstrap.example.com/tcp/9090/p2p/Qm..." --bootstrap "/ip4/192.168.0.10/tcp/9090/p2p/Qm..." --output [UUID].lishnet');
}

/** The options that take a value. */
export const MAKENET_VALUED: readonly string[] = ['--name', '--description', '--output', '--bootstrap'];

function parseArgs(args: string[]): IArgs {
	const parsed: IArgs = {
		bootstrap: [],
	};
	// A map: "constructor" is a name every plain object answers to.
	const argMap = new Map<string, keyof IArgs>([
		['--name', 'name'],
		['--description', 'description'],
		['--output', 'output'],
	]);
	const options = new Set([...MAKENET_VALUED, '--help', '-h']);
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const key = argMap.get(arg);
		if (key) (parsed as any)[key] = (key === 'output' ? filledValueOf : valueOf)(args, i++, options);
		else if (arg === '--bootstrap') parsed.bootstrap!.push(valueOf(args, i++, options));
		else if (arg !== '--help' && arg !== '-h') refuseUnknown(arg);
	}
	return parsed;
}

function validateMultiaddr(multiaddr: string): boolean {
	// Basic validation - should start with / and contain required components
	if (!multiaddr.startsWith('/')) return false;
	const parts = multiaddr.split('/').filter(p => p.length > 0);
	if (parts.length < 6) return false; // e.g., ip4, address, tcp, port, p2p, peerid
	// Check for required protocol components
	const hasTransport = parts.includes('ip4') || parts.includes('ip6') || parts.includes('dns4') || parts.includes('dns6');
	const hasTcp = parts.includes('tcp') || parts.includes('udp');
	const hasP2p = parts.includes('p2p');
	return hasTransport && hasTcp && hasP2p;
}

/**
 * Run the program on a command line.
 *
 * @param program how the help names the program: the launch script, or the command of the tool that runs it.
 */
export async function runMakenet(argv: string[], program = './makenet.sh'): Promise<void> {
	console.log('');
	console.log('=========================');
	console.log('LISH network file creator');
	console.log('=========================');
	console.log('');
	const args = parseArgs(argv);
	if (argv.includes('--help') || argv.includes('-h')) {
		showHelp(program);
		process.exit(0);
	}
	if (!args.name) {
		showHelp(program);
		console.log();
		console.error('Error: --name parameter is required');
		process.exit(1);
	}
	if (!args.bootstrap || args.bootstrap.length === 0) {
		showHelp(program);
		console.log();
		console.error('Error: At least one --bootstrap parameter is required');
		process.exit(1);
	}
	// Validate bootstrap peers
	for (const peer of args.bootstrap) {
		if (!validateMultiaddr(peer)) {
			console.error('Error: Invalid multiaddr format: ' + peer);
			if (isAddressTurnedPath(peer)) console.error(ADDRESS_TURNED_PATH);
			console.error('Expected format: /ip4/<address>/tcp/<port>/p2p/<peerID>');
			console.error('See --help for examples');
			process.exit(1);
		}
	}
	const name = args.name;
	const defaultOutput = '[NAME].lishnet';
	const outputTemplate = args.output ?? defaultOutput;
	const networkID = globalThis.crypto.randomUUID();
	// A function, not the name itself: as a replacement text, "$&" and its like in a name are commands.
	const outputFile = outputTemplate.replace(/\[UUID\]/g, networkID).replace(/\[NAME\]/g, () => name.replace(NOT_IN_FILE_NAME, '_'));
	if (outputTemplate.includes('[NAME]') && !name) {
		console.error('Error: --output contains [NAME] placeholder but --name parameter is not provided');
		process.exit(1);
	}
	try {
		const turn = takeTurn(await placeOf(outputFile));
		const network: ILISHNetwork = {
			networkID: networkID,
			name: name,
			bootstrapPeers: args.bootstrap,
			created: new Date().toISOString(),
		};
		if (args.description) network.description = args.description;
		const startTime = Date.now();
		console.log('\x1b[33mCreation time:\x1b[0m        ' + new Date().toLocaleString());
		console.log('');
		console.log('\x1b[33mNetwork ID:\x1b[0m           ' + networkID);
		console.log('\x1b[33mName:\x1b[0m                 ' + name);
		if (args.description) console.log('\x1b[33mDescription:\x1b[0m          ' + args.description);
		console.log('\x1b[33mBootstrap peers:\x1b[0m      ' + args.bootstrap.length);
		for (let i = 0; i < args.bootstrap.length; i++) {
			const prefix = i === 0 ? '' : '                          ';
			console.log(prefix + args.bootstrap[i]);
		}
		console.log('\x1b[33mOutput file:\x1b[0m          ' + outputFile);
		console.log('');
		const content = contentFor(outputFile, network);
		if (outputTemplate.includes('[NAME]')) await writeNamed(outputFile, name, content);
		else await writeOver(outputFile, content);
		turn?.close();
		const endTime = Date.now();
		const elapsedMs = endTime - startTime;
		const networkFile = Bun.file(outputFile);
		const networkFileSize = networkFile.size;
		console.log('\x1b[33mNetwork file size:\x1b[0m    ' + formatBytes(networkFileSize));
		console.log('\x1b[33mElapsed time:\x1b[0m         ' + elapsedMs + 'ms');
		console.log('');
		console.log('\x1b[32mNetwork definition created successfully!\x1b[0m');
	} catch (error) {
		// The message alone: printing the error itself adds source lines and a stack to it.
		console.error('Error: ' + (error instanceof Error ? error.message : String(error)));
		process.exit(1);
	}
}

if (import.meta.main) void runMakenet(Bun.argv.slice(2));
