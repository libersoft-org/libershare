import { lstat, mkdir, open, readlink, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { detectCompression, formatBytes, type CompressionAlgorithm, type ILISHNetwork } from '@shared';
import { refuseUnknown, valueOf } from './arguments';
import { ADDRESS_TURNED_PATH, isAddressTurnedPath } from './path-utils.ts';

/**
 * Characters a file name cannot hold on at least one of the systems a network file travels
 * between. On Windows a colon would write into a stream of another, empty-looking file.
 */
const NOT_IN_FILE_NAME = /[<>:"/\\|?*\x00-\x1f]/g;

const DECOMPRESS: Record<CompressionAlgorithm, (data: Uint8Array<ArrayBuffer>) => Uint8Array> = {
	gzip: data => Bun.gunzipSync(data),
	brotli: data => brotliDecompressSync(data),
	zstd: data => Bun.zstdDecompressSync(data),
};

function parse(path: string, bytes: Uint8Array<ArrayBuffer>): any {
	const algorithm = detectCompression(path);
	return JSON.parse(new TextDecoder().decode(algorithm ? DECOMPRESS[algorithm](bytes) : bytes));
}

/** What a file already there holds and the name of its network, or nothing when there is no such file. */
async function networkIn(path: string): Promise<{ name: string; content: Uint8Array } | undefined> {
	for (const deadline = Date.now() + 1000; ; await Bun.sleep(20)) {
		if (!(await Bun.file(path).exists())) return undefined;
		// What keeps it from being read is for the user to know.
		const content = await Bun.file(path).bytes();
		try {
			return { name: String(parse(path, content)?.name ?? ''), content };
		} catch {
			// Another run may be just writing it.
			if (Date.now() >= deadline) return { name: '', content };
		}
	}
}

/** Write the file the user named, whatever it holds. One that only this run made goes when it cannot be written whole. */
async function writeOver(path: string, content: string | Uint8Array): Promise<void> {
	const there = await stat(path).catch(() => undefined);
	try {
		await Bun.write(path, content);
	} catch (error) {
		// Where a link led to no file yet, the file goes and the link stays.
		if (!there)
			await realpath(path)
				.then(made => rm(made))
				.catch(() => {});
		throw error;
	}
}

/** Refuse a file that holds another network. Two names can give one file: "A:B" and "A_B", or on Windows and macOS "Lab" and "lab". Returns what the file of the same network holds, or nothing when there is no file. */
async function refuseOther(path: string, name: string): Promise<Uint8Array | undefined> {
	const taken = await networkIn(path);
	if (taken && taken.name !== name) throw new Error(`${path} is already there and is not of the network "${name}"; choose another file with --output`);
	return taken?.content;
}

/** Write over the file of the same network, which held `before`. Runs at once can mix their contents, so each reads it back; the last one to write is also the last to look. */
async function writeAgain(path: string, before: Uint8Array, content: string | Uint8Array): Promise<void> {
	const isWhole = async (): Promise<boolean> => {
		try {
			return parse(path, await Bun.file(path).bytes()) !== null;
		} catch {
			return false;
		}
	};
	for (let tries = 0; tries < 20; tries++) {
		try {
			await writeFile(path, content);
		} catch (error) {
			// A full disk has room for what was there.
			await writeFile(path, before).catch(() => {});
			throw error;
		}
		if (await isWhole()) return;
		// Another run may be about to write a whole one.
		await Bun.sleep(Math.random() * 50);
		if (await isWhole()) return;
	}
	throw new Error(`${path} is being written by other programs`);
}

/** Write a file named after its network. It is created only when it is not there, so that of two runs at once the later one sees the file of the other. */
async function writeNamed(path: string, name: string, content: string | Uint8Array, links = 40): Promise<void> {
	// The write says why when the directory cannot be made.
	await mkdir(dirname(resolve(path)), { recursive: true }).catch(() => {});
	const file = await open(path, 'wx').catch(async (error: NodeJS.ErrnoException) => {
		if (error.code !== 'EEXIST') throw error;
	});
	if (!file) {
		const before = await refuseOther(path, name);
		if (before) return writeAgain(path, before, content);
		// A link that leads to no file yet: the file is made there, by the same rules.
		const target = links > 0 ? await readlink(path).catch(() => undefined) : undefined;
		if (target !== undefined) return writeNamed(isAbsolute(target) ? target : `${dirname(path)}/${target}`, name, content, links - 1);
		// Another run could not write it whole and removed it; whoever makes it again is the one to have it.
		const there = await lstat(path).catch(() => undefined);
		if (links > 0 && (!there || there.isFile())) return writeNamed(path, name, content, links - 1);
		// Not a file: the system says what is wrong with it.
		return writeFile(path, content);
	}
	try {
		await file.writeFile(content);
		await file.close();
	} catch (error) {
		await file.close().catch(() => {});
		// What a full disk left of it would be taken for the file of another network by the next run.
		await rm(path, { force: true }).catch(() => {});
		throw error;
	}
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
function contentFor(file: string, network: ILISHNetwork): string | Uint8Array {
	const text = JSON.stringify(network, null, '\t');
	const algorithm = detectCompression(file);
	return algorithm ? COMPRESS[algorithm](new TextEncoder().encode(text)) : text;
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
	const options = new Set([...argMap.keys(), '--bootstrap', '--help', '-h']);
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const key = argMap.get(arg);
		if (key) (parsed as any)[key] = valueOf(args, i++, options);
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
	const outputTemplate = args.output || defaultOutput;
	const networkID = globalThis.crypto.randomUUID();
	// A function, not the name itself: as a replacement text, "$&" and its like in a name are commands.
	const outputFile = outputTemplate.replace(/\[UUID\]/g, networkID).replace(/\[NAME\]/g, () => name.replace(NOT_IN_FILE_NAME, '_'));
	if (outputTemplate.includes('[NAME]') && !name) {
		console.error('Error: --output contains [NAME] placeholder but --name parameter is not provided');
		process.exit(1);
	}
	try {
		const named = outputTemplate.includes('[NAME]');
		if (named) await refuseOther(outputFile, name);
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
		if (named) await writeNamed(outputFile, name, content);
		else await writeOver(outputFile, content);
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
