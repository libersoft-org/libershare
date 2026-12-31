import { SUPPORTED_ALGOS, type HashAlgorithm, COMPRESSION_ALGORITHMS, type CompressionAlgorithm, detectCompression, DEFAULT_ALGO, DEFAULT_CHUNK_SIZE, DEFAULT_API_URL, ErrorCodes, formatBytes, parseBytes, eachProgress, API } from '@shared';
import { redactAnswer, APIClient, failureText, displayURL, parseTimeoutMs, CONNECT_HINT, CREATE_TIMEOUT_MS } from './api-client.ts';
import { filledValueOf, refuse, refuseUnknown, valueOf } from './arguments.ts';
import { clean } from './output.ts';

/** How long an interrupted run waits for the backend to confirm that it stopped the creation. */
const STOP_TIMEOUT_MS = 5_000;
/** What a shell reports for a command ended by Ctrl+C. */
const INTERRUPTED_EXIT_CODE = 130;
const STOP_UNCONFIRMED = 'The backend did not confirm the stop and may still be working on it.';
const END_UNCONFIRMED = 'The backend did not confirm the end of the creation and may still create the LISH.';

interface IArgs {
	input?: string;
	name?: string;
	chunk?: number;
	output?: string;
	algo?: string;
	description?: string;
	threads?: number;
	url?: string;
	addToSharing?: boolean;
	minifyJSON?: boolean;
	sign?: boolean;
	compress?: boolean;
	compressionAlgorithm?: CompressionAlgorithm;
	timeoutMs?: number;
}

function showHelp(program: string): void {
	console.log('Usage: ' + program + ' --input <file-or-directory> [options]');
	console.log('');
	console.log('Options:');
	console.log('  --input <path>          Input file or directory (required)');
	console.log('  --output <path>         Where the backend writes the LISH file (optional)');
	console.log('                          An existing directory gets a file named after the LISH ID.');
	console.log('                          A name that ends with .gz, .br or .zst gets a compressed file.');
	console.log('                          Without it no file is written.');
	console.log('  --name <text>           LISH name (optional)');
	console.log('  --description <text>    Description for the LISH (optional)');
	console.log('  --chunk <size>          Chunk size (optional, default: 1M), supports: K, M, G, T (multiples of 1024)');
	console.log('                          Examples: 512K, 5M, 1G, 2T or raw bytes: 5242880');
	console.log('  --algo <algorithm>      Hash algorithm (optional, default: sha256)');
	console.log('  --threads <number>      Number of worker threads (optional, default: 0 = auto detect by CPU cores)');
	console.log('  --url <url>             Backend WebSocket URL (default: ' + DEFAULT_API_URL + ', in libershare-cli');
	console.log('                          LISH_URL before it); the token is read from LISH_TOKEN');
	console.log('  --timeout-ms <ms>       Give up when the backend has sent neither progress nor the result for this long');
	console.log('                          (default: ' + CREATE_TIMEOUT_MS + '). The backend is then asked to stop.');
	console.log('  --add-to-sharing        Have the backend keep the LISH and share it (default: false)');
	console.log('  --sign                  Sign the manifest with the backend node identity (default: false)');
	console.log('                          The signature publicly links the LISH to the node Peer ID');
	console.log('  --minify-json           Minify JSON output (default: false)');
	console.log('  --compress              Compress LISH file (default algorithm: gzip)');
	console.log('  --compression <algo>    Compress LISH file with the given algorithm (implies --compress)');
	console.log('  -h, --help              Show this help message');
	console.log('');
	console.log('Give --output, --add-to-sharing, or both: with neither, nothing of the creation would be kept.');
	console.log('The backend reads both paths on its own machine; a relative one starts in its working directory.');
	console.log('Ctrl+C asks the backend to stop the creation; pressed again, it leaves without waiting for that.');
	console.log('');
	console.log('Supported hash algorithms:');
	console.log('  ' + SUPPORTED_ALGOS.join(', '));
	console.log('');
	console.log('Supported compression algorithms:');
	console.log('  ' + COMPRESSION_ALGORITHMS.join(', '));
	console.log('');
	console.log('Examples:');
	console.log('  ' + program + ' --input myfile.bin --output myfile.lish --name "Project documentation"');
	console.log('  ' + program + ' --input ./mydir --output project.lish --name "Project documentation" --algo sha512');
	console.log('  ' + program + ' --input data.zip --add-to-sharing --name "Project documentation" --chunk 1M --description "User manual and guides - created by John Doe"');
	console.log('  ' + program + ' --input bigfile.iso --output ./lish-files --add-to-sharing --name "ISO image" --threads 8 --chunk 50M');
	console.log('  ' + program + ' --input ./data --url ws://192.168.1.10:1158 --add-to-sharing --name "Remote server data"');
}

/** The options that take a value. */
export const MAKELISH_VALUED: readonly string[] = ['--input', '--output', '--name', '--chunk', '--algo', '--description', '--threads', '--url', '--timeout-ms', '--compression'];

function parseArgs(args: string[]): IArgs {
	const parsed: IArgs = {};
	// A map: "constructor" is a name every plain object answers to.
	const argMap = new Map<string, keyof IArgs>([
		['--input', 'input'],
		['--output', 'output'],
		['--name', 'name'],
		['--chunk', 'chunk'],
		['--algo', 'algo'],
		['--description', 'description'],
		['--threads', 'threads'],
		['--url', 'url'],
	]);
	const options = new Set([...MAKELISH_VALUED, '--add-to-sharing', '--sign', '--minify-json', '--compress', '--compress-gzip', '--help', '-h']);
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === '--help' || arg === '-h') continue;
		if (arg === '--add-to-sharing') {
			parsed.addToSharing = true;
			continue;
		}
		if (arg === '--sign') {
			parsed.sign = true;
			continue;
		}
		if (arg === '--minify-json') {
			parsed.minifyJSON = true;
			continue;
		}
		if (arg === '--compress-gzip' || arg === '--compress') {
			parsed.compress = true;
			continue;
		}
		if (arg === '--timeout-ms') {
			try {
				parsed.timeoutMs = parseTimeoutMs(args[++i]);
			} catch (error) {
				console.error(error instanceof Error ? error.message : String(error));
				process.exit(1);
			}
			continue;
		}
		if (arg === '--compression') {
			const value = valueOf(args, i++, options);
			if (!(COMPRESSION_ALGORITHMS as readonly string[]).includes(value)) {
				console.error('Unsupported compression algorithm: ' + value + ' (supported: ' + COMPRESSION_ALGORITHMS.join(', ') + ')');
				process.exit(1);
			}
			parsed.compress = true;
			parsed.compressionAlgorithm = value as CompressionAlgorithm;
			continue;
		}
		const key = argMap.get(arg);
		if (!key) refuseUnknown(arg);
		const value = (key === 'output' || key === 'algo' ? filledValueOf : valueOf)(args, i++, options);
		if (key === 'chunk') parsed.chunk = chunkBytes(value);
		else if (key === 'threads') parsed.threads = threadCount(value);
		else (parsed as any)[key] = value;
	}
	return parsed;
}

/** Read the value of `--chunk`: at least one byte, written as a number with an optional K, M, G or T. */
function chunkBytes(value: string): number {
	let bytes = 0;
	try {
		bytes = parseBytes(value);
	} catch {
		// Refused below, in words that name the option.
	}
	if (bytes < 1) refuse('Invalid --chunk ' + value + '; give a size such as 512K, 5M or 1G, or a number of bytes');
	return bytes;
}

/** Read the value of `--threads`: a whole number, where 0 leaves the count to the backend. */
function threadCount(value: string): number {
	if (!/^[0-9]+$/.test(value)) refuse('Invalid --threads ' + value + '; give a whole number, 0 to use every CPU core');
	return Number(value);
}

async function main(argv: string[], program: string): Promise<void> {
	console.log('');
	console.log('=================');
	console.log('LISH file creator');
	console.log('=================');
	console.log('');
	const args = parseArgs(argv);
	if (argv.includes('--help') || argv.includes('-h')) {
		showHelp(program);
		process.exit(0);
	}
	if (!args.input) {
		showHelp(program);
		console.log();
		console.error('Error: --input parameter is required');
		process.exit(1);
	}
	// The backend writes a file only where it is told to, and stores only what it shares.
	if (!args.output && !args.addToSharing) refuse('Nothing would be kept. Give --output to have the LISH file written, --add-to-sharing to have the backend keep the LISH and share it, or both.');
	const algo = (args.algo || DEFAULT_ALGO) as HashAlgorithm;
	if (!SUPPORTED_ALGOS.includes(algo as any)) {
		console.error('Error: Unsupported algorithm "' + algo + '"');
		console.error('Supported algorithms: ' + SUPPORTED_ALGOS.join(', '));
		process.exit(1);
	}
	try {
		await makeLISH(args);
	} catch (error) {
		// The message alone: printing the error itself adds source lines and a stack to it.
		console.error('Error: ' + failureText(error));
		process.exit(1);
	}
}

interface LISHProgressEvent {
	type: 'file-list' | 'file-start' | 'chunk' | 'file';
	path?: string;
	current?: number;
	total?: number;
	size?: number;
	chunks?: number;
	files?: { path: string; size: number; chunks: number }[];
}

async function makeLISH(args: IArgs): Promise<void> {
	const inputPath = args.input!;
	const name = args.name;
	const chunkSize = args.chunk || DEFAULT_CHUNK_SIZE;
	const algo = (args.algo || DEFAULT_ALGO) as HashAlgorithm;
	const description = args.description;
	const threads = args.threads !== undefined ? args.threads : 0;
	// An empty one, as from a variable that is not set, is refused: the LISH would go to another backend than meant.
	const serverURL = args.url ?? DEFAULT_API_URL;
	const client = new APIClient(serverURL, { requestTimeoutMs: args.timeoutMs });
	/** Text fit for the terminal: the paths and names in it may come from somebody else, and the backend can give the token back within them. */
	const shown = (text: string): string => redactAnswer(clean(text), serverURL, process.env['LISH_TOKEN']);
	const addToSharing = args.addToSharing || false;
	const minifyJSON = args.minifyJSON || false;
	const sign = args.sign || false;
	const lishFile = args.output;
	const named = lishFile === undefined ? null : detectCompression(lishFile);
	const compress = args.compress || named !== null;
	const compressionAlgorithm: CompressionAlgorithm = args.compressionAlgorithm ?? named ?? 'gzip';

	const startTime = Date.now();
	console.log('\x1b[33mStart time:\x1b[0m           ' + new Date().toLocaleString());
	console.log('');
	if (name) console.log('\x1b[33mName:\x1b[0m                 ' + shown(name));
	if (description) console.log('\x1b[33mDescription:\x1b[0m          ' + shown(description));
	console.log('\x1b[33mData path:\x1b[0m            ' + shown(inputPath));
	if (lishFile) console.log('\x1b[33mOutput file:\x1b[0m          ' + shown(lishFile));
	console.log('\x1b[33mChunk size:\x1b[0m           ' + formatBytes(chunkSize));
	console.log('\x1b[33mChecksum algorithm:\x1b[0m   ' + algo);
	console.log('\x1b[33mThreads:\x1b[0m              ' + threads + (threads === 0 ? ' (auto detect)' : ''));
	console.log('\x1b[33mServer:\x1b[0m               ' + displayURL(serverURL));
	if (addToSharing) console.log('\x1b[33mAdd to sharing:\x1b[0m       yes');
	if (sign) console.log('\x1b[33mSign:\x1b[0m                 yes');
	if (minifyJSON) console.log('\x1b[33mMinify JSON:\x1b[0m          yes');
	// The backend goes by the name of the file before the algorithm it is asked for.
	if (compress) console.log('\x1b[33mCompress:\x1b[0m              ' + (named ?? compressionAlgorithm));
	console.log('');

	// Connect to backend via WebSocket
	console.log('Connecting to ' + displayURL(serverURL) + '...');
	try {
		await client.connect();
	} catch (error) {
		console.error('Failed to connect: ' + (error instanceof Error ? error.message : String(error)));
		console.error(CONNECT_HINT);
		process.exit(1);
	}
	const api = new API(client);
	console.log('Connected.');
	console.log('');

	// Whoever reads the output may leave first, as "| head" does or a "| tee" that Ctrl+C ends too. The creation goes on, and the exit code tells how it ended.
	process.stdout.on('error', () => {});

	// Track progress. The paths are names of files in the input, which somebody else may have chosen.
	let lastProgress = '';
	const processedFiles = new Map<string, { size: number; chunks: number }>();

	const handleProgress = (info: LISHProgressEvent): void => {
		if (info.type === 'file-start' && info.path && info.size !== undefined && info.chunks !== undefined) {
			if (lastProgress) {
				process.stdout.write('\n');
				lastProgress = '';
			}
			processedFiles.set(info.path, { size: info.size, chunks: info.chunks });
			lastProgress = '\x1b[33mCreating checksums:\x1b[0m   ' + shown(info.path) + ' (' + formatBytes(info.size) + ')';
			process.stdout.write(lastProgress);
		} else if (info.type === 'chunk' && info.path && info.current && info.total) {
			const fileInfo = processedFiles.get(info.path);
			if (fileInfo) {
				const prefix = '\x1b[33mCreating checksums:\x1b[0m   ' + shown(info.path) + ' (' + formatBytes(fileInfo.size) + ')';
				lastProgress = prefix + ' - ' + info.current + '/' + info.total;
				process.stdout.write('\r' + lastProgress);
			}
		} else if (info.type === 'file' && info.path) {
			if (lastProgress) {
				process.stdout.write('\n');
				lastProgress = '';
			}
		}
	};

	// Subscribe to progress events
	client.on('lishs.create:progress', eachProgress(handleProgress));
	await api.subscribe('lishs.create:progress');

	// Ctrl+C: leaving alone would not stop the creation, the backend goes on hashing for a client
	// that is gone. It is asked to stop, and the creation then ends with an error of its own.
	/** Progress is written over one line; what comes next starts on its own. */
	const endProgressLine = (): void => {
		if (lastProgress) process.stdout.write('\n');
		lastProgress = '';
	};
	let interrupted = false;
	let ended = false;
	let stopDeadline: ReturnType<typeof setTimeout> | undefined;
	const onInterrupt = (): void => {
		interrupted = true;
		endProgressLine();
		console.error('Interrupted; asking the backend to stop the creation. Ctrl+C again leaves at once.');
		const unconfirmed = (): void => {
			// Closing the connection after the creation ended fails the stop call too.
			if (ended) return;
			endProgressLine();
			console.error(STOP_UNCONFIRMED);
			process.exit(INTERRUPTED_EXIT_CODE);
		};
		const stopTimeoutMs = Math.min(STOP_TIMEOUT_MS, args.timeoutMs ?? STOP_TIMEOUT_MS);
		client.call('lishs.stopCreate', undefined, stopTimeoutMs).catch(unconfirmed);
		// A stop the backend accepts is confirmed only by the creation ending; one that never ends would otherwise be waited for as long as the creation limit.
		stopDeadline = setTimeout(unconfirmed, stopTimeoutMs);
	};
	process.once('SIGINT', onInterrupt);

	try {
		const result = await api.lishs.create(inputPath, lishFile, addToSharing, undefined, name, description, algo, chunkSize, threads, minifyJSON, compress, compressionAlgorithm, sign);
		if (lastProgress) process.stdout.write('\n');

		const endTime = Date.now();
		const elapsedSeconds = Math.floor((endTime - startTime) / 1000);
		const hours = Math.floor(elapsedSeconds / 3600);
		const minutes = Math.floor((elapsedSeconds % 3600) / 60);
		const seconds = elapsedSeconds % 60;
		const timeStr = hours.toString().padStart(2, '0') + ':' + minutes.toString().padStart(2, '0') + ':' + seconds.toString().padStart(2, '0');

		console.log('');
		console.log('\x1b[33mLISH ID:\x1b[0m              ' + shown(result.lishID));
		if (result.lishFile) console.log('\x1b[33mLISH file:\x1b[0m            ' + shown(result.lishFile));
		if (result.publisher) console.log('\x1b[33mSigned by:\x1b[0m            ' + shown(result.publisher));
		console.log('');
		console.log('\x1b[33mEnd time:\x1b[0m             ' + new Date().toLocaleString());
		console.log('\x1b[33mElapsed time:\x1b[0m         ' + timeStr);
		console.log('');
		console.log('\x1b[32mLISH created successfully!\x1b[0m');
	} catch (error: any) {
		// Only this answer of the backend says that the stop worked; any other answer is the failure it says it is.
		endProgressLine();
		if (interrupted && error?.code === ErrorCodes.LISH_CREATE_CANCELLED) {
			console.error('LISH creation cancelled.');
			process.exit(INTERRUPTED_EXIT_CODE);
		}
		// Without an answer nobody knows whether the stop came in time.
		const timedOut = error?.code === ErrorCodes.REQUEST_TIMEOUT;
		if (interrupted && client.creationUnconfirmed) {
			console.error(STOP_UNCONFIRMED);
			process.exit(INTERRUPTED_EXIT_CODE);
		}
		console.error('\x1b[31mError creating LISH:\x1b[0m ' + shown(failureText(error)));
		if (client.creationUnconfirmed) console.error(END_UNCONFIRMED);
		process.exit(interrupted && timedOut ? INTERRUPTED_EXIT_CODE : 1);
	} finally {
		ended = true;
		clearTimeout(stopDeadline);
		process.off('SIGINT', onInterrupt);
		// No unsubscribe first: the backend drops a client's subscriptions when its socket closes,
		// and waiting for that answer would hold a finished run for as long as the request limit.
		client.close();
	}
}

/**
 * Run the program on a command line.
 *
 * @param program how the help names the program: the launch script, or the command of the tool that runs it.
 */
export function runMakelish(argv: string[], program = './makelish.sh'): Promise<void> {
	return main(argv, program).catch(error => {
		console.error('Error: ' + failureText(error));
		process.exitCode = 1;
	});
}

if (import.meta.main) void runMakelish(Bun.argv.slice(2));
