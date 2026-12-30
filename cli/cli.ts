#!/usr/bin/env bun
import { sep } from 'node:path';
import * as readline from 'readline';
import { APIClient, failureText, withToken, redactTokens, displayURL, parseTimeoutMs, CONNECT_HINT, REQUEST_TIMEOUT_MS, CREATE_TIMEOUT_MS, STOP_TIMEOUT_MS } from './api-client';
import { refuseUnknown, valueOf } from './arguments';
import { resolvePath } from './path-utils';
import { API, DEFAULT_API_URL, unverifiedLISHFromError, type NetworkMutationResponse, type SetLISHNetworkEnabledResponse, type UnverifiedLISH, type UnverifiedLISHCode } from '@shared';

const ACCEPT_UNVERIFIED = '--accept-unverified';
const CREATE_PROGRESS_EVENT = 'lishs.create:progress';
/** What a shell reports for a program ended by Ctrl+C. */
const INTERRUPTED_EXIT_CODE = 130;

/**
 * An argument without the one pair of quotes that wraps all of it: a path copied from a file
 * manager or dropped into a terminal arrives that way. Quotes anywhere else belong to the name.
 */
function unquoted(argument: string): string {
	return /^"[^"]*"$|^'[^']*'$/.test(argument) ? argument.slice(1, -1) : argument;
}

/** One line saying why a LISH is not verified. */
function unverifiedReason(unverified: UnverifiedLISH & { code: UnverifiedLISHCode }): string {
	if (unverified.code === 'LISH_INVALID_SIGNATURE') return `the signature does not match: the content changed after signing, or ${unverified.publisher ?? 'the stated publisher'} did not sign it`;
	if (unverified.code === 'LISH_ID_MISMATCH') return `the ID does not belong to ${unverified.publisher ?? 'the publisher'}, who signed it`;
	return 'it is not signed, so nobody vouches for what is in it';
}

const HELP = `
Commands:
  lishnets.list                      List all networks
  lishnets.get <id>                  Get network details
  lishnets.import <path>             Import network from file
  lishnets.enable <id>               Enable a network
  lishnets.disable <id>              Disable a network
  lishnets.delete <id>               Delete a network
  lishnets.connect <multiaddr>       Connect to a peer
  lishnets.findPeer <peerID>         Find peer by ID
  lishnets.infoAll                   Show all networks with config and runtime info
  lishnets.status                    Show network status
  lishnets.peers                     List connected peers
  lishnets.addresses                 List node addresses
  lishnets.nodeInfo                  Show node info (peer ID, addresses)

  lishs.list                       List all LISHs
  lishs.get <id>                   Get LISH details

  datasets.list                     List all datasets
  datasets.get <id>                 Get dataset details
  datasets.import <path>            Import file/directory as dataset and share it

  fs.info                           Show filesystem info
  fs.list [path]                    List directory contents
  fs.read <path>                    Read file contents
  fs.mkdir <path>                   Create directory
  fs.delete <path>                  Delete file or directory

  download [--accept-unverified] <lishPath>
                                   Download from .lish file; the flag says you agree to
                                   download a LISH that is unsigned or fails a signature check
  help                              Show this help
  quit                              Exit once the running commands have ended

An argument is all the text after the command, spaces included. One pair of quotes around
the whole of it is dropped.
`;

const OPTIONS: ReadonlySet<string> = new Set(['--url', '-u', '--timeout-ms', '--help', '-h']);
const args = process.argv.slice(2);
let serverURL = DEFAULT_API_URL;
let requestTimeoutMs: number | undefined;

for (let i = 0; i < args.length; i++) {
	if (args[i] === '--url' || args[i] === '-u') {
		serverURL = valueOf(args, i++, OPTIONS);
	} else if (args[i] === '--timeout-ms') {
		try {
			requestTimeoutMs = parseTimeoutMs(args[++i]);
		} catch (error: any) {
			console.error(error.message);
			process.exit(1);
		}
	} else if (args[i] === '--help' || args[i] === '-h') {
		console.log(`
CLI - Connect to a running server

Usage: bun cli.ts [options]

Options:
  -u, --url <url>        Server WebSocket URL (default: ${DEFAULT_API_URL}); the API token is read from LISH_TOKEN
      --timeout-ms <ms>  Give up on a command the server has not answered for this long
                         (default: ${REQUEST_TIMEOUT_MS}; for datasets.import ${CREATE_TIMEOUT_MS} since its last
                         progress). The server is asked to stop an import and nothing else, so
                         check what it did before repeating another command.
  -h, --help             Show this help message
${HELP}`);
		process.exit(0);
	} else refuseUnknown(args[i]!);
}

/** One line about a network write: done, saved but not applied, or nothing saved. */
function describeMutation(response: NetworkMutationResponse<unknown>, done: string): string {
	if ('legacy' in response) return response.value ? `✓ Network ${done} (the server did not report whether it was applied)` : '✗ Network not found';
	if (!response.stored) return '✗ Network not found';
	return response.applied ? `✓ Network ${done}` : `! Network saved as ${done}, but the running node has not applied it yet`;
}

function describeEnabled(response: SetLISHNetworkEnabledResponse, done: string): string {
	if (response.stored === undefined && !(response.success && response.applied)) return `! Network change to ${done} was not confirmed by the server`;
	if (response.stored === false) return '✗ Network not found';
	return response.applied ? `✓ Network ${done}` : `! Network saved as ${done}, but the running node has not applied it yet`;
}

async function main(): Promise<void> {
	let connectURL: string;
	try {
		connectURL = withToken(serverURL, process.env['LISH_TOKEN']);
	} catch (error: any) {
		console.error(`Invalid --url: ${redactTokens(String(error?.message ?? error), serverURL, process.env['LISH_TOKEN'])}`);
		process.exit(1);
	}
	console.log(`Connecting to ${displayURL(serverURL)}...`);
	const client = new APIClient(connectURL, { requestTimeoutMs });
	try {
		await client.connect();
	} catch (error: any) {
		console.error(`Failed to connect: ${redactTokens(String(error?.message ?? error), connectURL, process.env['LISH_TOKEN'])}`);
		console.error(CONNECT_HINT);
		process.exit(1);
	}
	console.log('Connected!\n');
	const api = new API(client);

	async function getFirstNetworkID(): Promise<string | null> {
		const networks = await api.lishnets.list();
		const enabled = networks.filter(n => n.enabled);
		if (enabled.length === 0) {
			console.log('No enabled networks');
			return null;
		}
		return enabled[0]!.networkID;
	}

	/** Imports that have not ended yet. Commands overlap, so the progress subscription is shared between them. */
	let importsRunning = 0;
	let progressSubscribed: Promise<unknown> | undefined;
	/** Ends when the import typed last has ended: they run in the order they were typed. */
	let importTail: Promise<unknown> = Promise.resolve();
	/** The imports the server was not sent yet. */
	const unsent = new Set<{ dataPath: string }>();
	let leaving = false;

	client.onLateCreation = (result, params) => console.log(`✓ Import complete after all. LISH ID: ${result?.lishID} (${params?.['dataPath']})`);

	const notImported = (dataPath: string): string => `Not imported, the console is being left: ${dataPath}`;

	/** Keep an import that waited in line from being sent once the console is being left. */
	function refuseWhenLeaving(dataPath: string): void {
		if (leaving) throw new Error(notImported(dataPath));
	}

	/**
	 * Create a LISH from a path and have the server keep and share it; without that the server
	 * hashes the data and keeps nothing. Progress is asked for only so that the limit of the request
	 * counts from the server's last sign of life, as it does in makelish; none of it is shown.
	 */
	async function importDataset(line: { dataPath: string }): Promise<string> {
		const { dataPath } = line;
		refuseWhenLeaving(dataPath);
		console.log(`Importing: ${dataPath}`);
		await (progressSubscribed ??= api.subscribe(CREATE_PROGRESS_EVENT).catch(error => {
			// The next import in line asks again.
			progressSubscribed = undefined;
			throw error;
		}));
		refuseWhenLeaving(dataPath);
		unsent.delete(line);
		return (await api.lishs.create(dataPath, undefined, true)).lishID;
	}

	/**
	 * The path to import as the server is to read it. Windows completes a path that starts with a
	 * separator with the drive of this machine, and elsewhere a path with a drive is an ordinary
	 * file name; a server that has another disk gets either as typed. Through a tunnel the server
	 * takes this program for one on its own machine, so its separator is compared too.
	 */
	async function serverPath(typed: string): Promise<string> {
		const resolved = resolvePath(typed);
		if (resolved === typed || !/^([A-Za-z]:)?[\\/]/.test(typed)) return resolved;
		const info = await api.fs.info().catch(() => undefined);
		return info && (info.localFilesystem === false || info.separator !== sep) ? typed : resolved;
	}

	/** Say on leaving that the data of an import may still end up shared. */
	function warnUnconfirmed(): void {
		if (client.creationUnconfirmed) console.error('The server did not confirm the end of an import and may still import and share the data.');
	}

	/**
	 * Leave at once. An import still running would be finished and shared for somebody who has just
	 * left it, so the server is asked to stop it. A stop can come too late: the server confirms it
	 * all the same, and only the end of the import, which is printed, tells what became of the data.
	 */
	async function leaveNow(): Promise<void> {
		const exit = (): void => {
			// Their turn did not come before the time was up.
			for (const { dataPath } of unsent) console.log(`✗ Error: ${notImported(dataPath)}`);
			warnUnconfirmed();
			process.exit(INTERRUPTED_EXIT_CODE);
		};
		if (leaving || importsRunning === 0) exit();
		leaving = true;
		setTimeout(exit, Math.min(STOP_TIMEOUT_MS, requestTimeoutMs ?? STOP_TIMEOUT_MS));
		client.stopCreation().catch(exit);
		await importTail;
		exit();
	}
	process.on('SIGINT', () => void leaveNow());

	// Whoever reads the output may leave first, as a "| tee" does that Ctrl+C ends too. An import under way still has to be stopped then.
	process.stdout.on('error', () => {});

	const rl = readline.createInterface({
		input: process.stdin,
		output: process.stdout,
		terminal: true,
	});

	// While it reads the terminal, readline takes the key itself and no signal is raised; without
	// this it would close the input and wait for every import still in line.
	rl.on('SIGINT', () => void leaveNow());

	console.log('Type "help" for commands\n');

	/** Commands that have not ended yet. Whoever ends the session waits for them, so that commands from a pipe get their answers. */
	const running = new Set<Promise<void>>();
	let saidQuit = false;

	async function run(line: string): Promise<void> {
		const text = line.trim();
		const parts = text.split(/\s+/);
		const command = parts[0];
		if (!command) return;
		// The text after the command, not its words joined back: a path may hold several spaces in a row.
		const typed = text.slice(command.length).trimStart();
		const arg = unquoted(typed);
		try {
			switch (command) {
				// ============ Networks ============
				case 'lishnets.list': {
					const networks = await api.lishnets.list();
					console.log('Networks:');
					if (networks.length === 0) console.log('  (none)');
					else {
						networks.forEach(n => {
							const status = n.enabled ? '✓' : '✗';
							console.log(`  ${status} ${n.name} (${n.networkID})`);
						});
					}
					break;
				}

				case 'lishnets.get': {
					if (!arg) {
						console.log('Usage: lishnets.get <id>');
						break;
					}
					const network = await api.lishnets.get(arg);
					console.log(JSON.stringify(network, null, 2));
					break;
				}

				case 'lishnets.import': {
					if (!arg) {
						console.log('Usage: lishnets.import <path>');
						break;
					}
					console.log(`Importing network from: ${arg}`);
					const response = await api.lishnets.importFromFileDetailed(arg, true);
					const applied = new Map(('legacy' in response ? [] : (response.items ?? [])).map(item => [item.networkID, item.applied]));
					for (const n of response.value) {
						if ('legacy' in response) console.log(`✓ Network imported: ${n.name} (${n.networkID}) (the server did not report whether it was applied)`);
						else if (applied.get(n.networkID) === false) console.log(`! Network imported: ${n.name} (${n.networkID}), but the running node has not applied it yet`);
						else console.log(`✓ Network imported: ${n.name} (${n.networkID})`);
					}
					break;
				}

				case 'lishnets.enable': {
					if (!arg) {
						console.log('Usage: lishnets.enable <id>');
						break;
					}
					console.log(describeEnabled(await api.lishnets.setEnabled(arg, true), 'enabled'));
					break;
				}

				case 'lishnets.disable': {
					if (!arg) {
						console.log('Usage: lishnets.disable <id>');
						break;
					}
					console.log(describeEnabled(await api.lishnets.setEnabled(arg, false), 'disabled'));
					break;
				}

				case 'lishnets.delete': {
					if (!arg) {
						console.log('Usage: lishnets.delete <id>');
						break;
					}
					console.log(describeMutation(await api.lishnets.deleteDetailed(arg), 'deleted'));
					break;
				}

				case 'lishnets.connect': {
					if (!arg) {
						console.log('Usage: lishnets.connect <multiaddr>');
						break;
					}
					const networkID = await getFirstNetworkID();
					if (!networkID) break;
					await api.lishnets.connect(networkID, arg);
					console.log('✓ Connected');
					break;
				}

				case 'lishnets.findPeer': {
					if (!arg) {
						console.log('Usage: lishnets.findPeer <peerID>');
						break;
					}
					const networkID = await getFirstNetworkID();
					if (!networkID) break;
					const result = await api.lishnets.findPeer(networkID, arg);
					console.log('Peer info:', JSON.stringify(result, null, 2));
					break;
				}

				case 'lishnets.infoAll': {
					const infos = await api.lishnets.infoAll();
					if (infos.length === 0) {
						console.log('No networks');
						break;
					}
					for (const info of infos) {
						const status = info.enabled ? '✓' : '✗';
						console.log(`${status} ${info.name} (${info.networkID})`);
						if (info.description) console.log(`    description: ${info.description}`);
						console.log(`    bootstrapPeers: ${info.bootstrapPeers.length}`);
						if (info.enabled && info.peerID) {
							console.log(`    peerID: ${info.peerID}`);
							console.log(`    addresses: ${info.addresses?.length || 0}`);
							info.addresses?.forEach(a => console.log(`      ${a}`));
							console.log(`    connected: ${info.connected || 0}`);
							if (info.connectedPeers && info.connectedPeers.length > 0) info.connectedPeers.forEach(p => console.log(`      ${p}`));
							console.log(`    peersInStore: ${info.peersInStore || 0}`);
						}
						console.log('');
					}
					break;
				}

				case 'lishnets.nodeInfo': {
					const info = await api.lishnets.getNodeInfo();
					console.log(`Peer ID: ${info.peerID}`);
					console.log('Addresses:');
					info.addresses.forEach(addr => console.log(`  ${addr}`));
					break;
				}

				case 'lishnets.status': {
					const networkID = await getFirstNetworkID();
					if (!networkID) break;
					const status = await api.lishnets.getStatus(networkID);
					console.log(`Connected peers: ${status.connected}`);
					console.log(`Peers in store: ${status.peersInStore}`);
					console.log(`Datasets: ${status.datasets}`);
					if (status.connectedPeers.length > 0) {
						console.log('Connected:');
						status.connectedPeers.forEach(p => console.log(`  ${p}`));
					}
					break;
				}

				case 'lishnets.peers': {
					const networkID = await getFirstNetworkID();
					if (!networkID) break;
					const peers = await api.lishnets.getPeers(networkID);
					console.log('Peers:');
					if (peers.length === 0) console.log('  (none)');
					else peers.forEach(p => console.log(`  ${p}`));
					break;
				}

				case 'lishnets.addresses': {
					const networkID = await getFirstNetworkID();
					if (!networkID) break;
					const addresses = await api.lishnets.getAddresses(networkID);
					console.log('Addresses:');
					if (addresses.length === 0) console.log('  (none)');
					else addresses.forEach(a => console.log(`  ${a}`));
					break;
				}

				// ============ LISHs ============
				case 'lishs.list': {
					const { items: lishs } = await api.lishs.list();
					console.log('LISHs:');
					if (lishs.length === 0) console.log('  (none)');
					else lishs.forEach(m => console.log(`  ${m.id}`));
					break;
				}

				case 'lishs.get': {
					if (!arg) {
						console.log('Usage: lishs.get <id>');
						break;
					}
					const lish = await api.lishs.get(arg);
					console.log(JSON.stringify(lish, null, 2));
					break;
				}

				// ============ Datasets ============
				case 'datasets.list': {
					const datasets = await api.datasets.list();
					console.log('Datasets:');
					if (datasets.length === 0) console.log('  (none)');
					else {
						datasets.forEach(d => {
							const status = d.complete ? '✓' : '⋯';
							console.log(`  ${status} ${d.lishID} (${d.directory})`);
						});
					}
					break;
				}

				case 'datasets.get': {
					if (!arg) {
						console.log('Usage: datasets.get <id>');
						break;
					}
					const dataset = await api.datasets.get(arg);
					console.log(JSON.stringify(dataset, null, 2));
					break;
				}

				case 'datasets.import': {
					if (!arg) {
						console.log('Usage: datasets.import <path>');
						break;
					}
					importsRunning++;
					const line = { dataPath: arg };
					unsent.add(line);
					// Its end is told within its turn, so that whoever waits for the turn has it on the screen.
					importTail = importTail.then(async () => {
						try {
							line.dataPath = await serverPath(arg);
							console.log(`✓ Import complete. LISH ID: ${await importDataset(line)} (${line.dataPath})`);
						} catch (error) {
							unsent.delete(line);
							console.log(`✗ Error: ${failureText(error)}`);
						}
						if (--importsRunning === 0) {
							progressSubscribed = undefined;
							// Not awaited: the import has ended either way, and a silent server would hold the command for one more limit.
							void api.unsubscribe(CREATE_PROGRESS_EVENT).catch(() => {});
						}
					});
					await importTail;
					break;
				}

				// ============ Filesystem ============
				case 'fs.info': {
					const info = await api.fs.info();
					console.log(`Platform: ${info.platform}`);
					console.log(`Separator: ${info.separator}`);
					console.log(`Home: ${info.home}`);
					console.log('Roots:');
					info.roots.forEach(r => console.log(`  ${r}`));
					break;
				}

				case 'fs.list': {
					const result = await api.fs.list(arg || undefined);
					console.log(`Path: ${result.path}`);
					console.log('Entries:');
					if (result.entries.length === 0) console.log('  (empty)');
					else {
						result.entries.forEach(e => {
							const icon = e.type === 'directory' ? '📁' : e.type === 'drive' ? '💾' : '📄';
							const size = e.size !== undefined ? ` (${e.size})` : '';
							console.log(`  ${icon} ${e.name}${size}`);
						});
					}
					break;
				}

				case 'fs.read': {
					if (!arg) {
						console.log('Usage: fs.read <path>');
						break;
					}
					const content = await api.fs.readText(arg);
					console.log(content);
					break;
				}

				case 'fs.mkdir': {
					if (!arg) {
						console.log('Usage: fs.mkdir <path>');
						break;
					}
					await api.fs.mkdir(arg);
					console.log(`✓ Directory created`);
					break;
				}

				case 'fs.delete': {
					if (!arg) {
						console.log('Usage: fs.delete <path>');
						break;
					}
					await api.fs.delete(arg);
					console.log(`✓ Deleted`);
					break;
				}

				// ============ Top-level ============
				case 'download': {
					const acceptUnverified = parts[1] === ACCEPT_UNVERIFIED;
					const lishPath = acceptUnverified ? unquoted(typed.slice(ACCEPT_UNVERIFIED.length).trimStart()) : arg;
					if (!lishPath) {
						console.log(`Usage: download [${ACCEPT_UNVERIFIED}] <lishPath>`);
						break;
					}
					const networkID = await getFirstNetworkID();
					if (!networkID) break;
					console.log(`Downloading: ${lishPath}`);
					try {
						const result = await api.transfer.download(networkID, lishPath, acceptUnverified);
						console.log(`✓ Download started. Directory: ${result.downloadDir}`);
					} catch (error) {
						// The backend adds a LISH that is not verified only when told the user agreed.
						const unverified = unverifiedLISHFromError(error);
						if (!unverified) throw error;
						console.log(`✗ Not downloaded: ${unverifiedReason(unverified)}`);
						console.log(`  To download it anyway: download ${ACCEPT_UNVERIFIED} ${lishPath}`);
					}
					break;
				}

				case 'help':
				case 'h':
				case '?':
					console.log(HELP);
					break;

				case 'quit':
				case 'exit':
				case 'q': {
					saidQuit = true;
					rl.close();
					break;
				}

				default:
					console.log(`Unknown command: ${command}. Type "help" for commands.`);
			}
		} catch (error: any) {
			console.log(`✗ Error: ${failureText(error)}`);
		}
	}

	rl.on('line', (line: string) => {
		// Interrupted: only what runs already is waited for.
		if (leaving) return;
		const command = run(line);
		running.add(command);
		void command.finally(() => running.delete(command));
	});

	rl.on('close', async () => {
		// Every command has a limit, so this wait ends. A quick answer needs no notice.
		const notice = setTimeout(() => console.error(`Waiting for ${running.size} running command${running.size === 1 ? '' : 's'}; press Ctrl+C to ${importsRunning > 0 ? 'stop the import and ' : ''}leave now.`), 1_000);
		await Promise.allSettled([...running]);
		clearTimeout(notice);
		// Interrupted meanwhile: leaveNow() ends the program, with the exit code of an interrupt.
		if (leaving) return;
		warnUnconfirmed();
		if (saidQuit) console.log('Bye!');
		client.close();
		process.exit(0);
	});
}

main().catch(err => {
	console.error('Fatal error:', err);
	process.exit(1);
});
