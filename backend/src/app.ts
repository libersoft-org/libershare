import { dirname, join } from 'path';
import { installRuntimeErrorHandlers } from './runtime-errors.ts';
import { productName, productVersion } from '@shared';
import { resolveHealthcheckPort } from './healthcheck.ts';
import { setupLogger, type LogLevel } from './logger.ts';
import { Networks } from './lishnet/lishnets.ts';
import { DataServer } from './lish/data-server.ts';
import { openDatabase } from './db/database.ts';
import { APIServer } from './api/api.ts';
import { assertUsableToken } from './api/access-policy.ts';
import { Settings } from './settings.ts';
import { createProcessShutdown } from './shutdown.ts';
import { startMemoryTrace } from './monitoring/memory-trace.ts';
import { startHeapSnapshotTrigger } from './monitoring/heap-snapshot.ts';
import { runTimeAccessProbeArgument } from './native/linux/time-access-probe.ts';

// Parse command line arguments
const args = process.argv.slice(2);
if (args[0] === '--access-probe') {
	const status = args.length === 2 ? await runTimeAccessProbeArgument(args[1]!).catch(() => 3) : 3;
	process.exit(status);
}
const ipc = args.includes('--ipc');
if (ipc && args.some(arg => ['--healthcheck', '--host', '--port', '--secure', '--privkey', '--pubkey', '--token', '--behind-proxy'].includes(arg))) {
	console.error('[API] --ipc cannot be combined with HTTP/WebSocket options');
	process.exit(78);
}
// Default dataDir: next to binary if compiled, otherwise ./data (relative to CWD)
const isCompiledBinary = process.execPath !== Bun.which('bun');
let dataDir = isCompiledBinary ? join(dirname(process.execPath), 'data') : './data';

let logLevel: LogLevel = isCompiledBinary ? 'info' : 'debug';
let apiHost = 'localhost';
let apiPort = 0;
let apiSecure = false;
let apiKeyFile: string | undefined;
let apiCertFile: string | undefined;
let apiToken: string | undefined = process.env['LISH_TOKEN'];
let apiTokenFromArgs = false;
let apiBehindProxy = false;
let logFile: string | undefined;

for (let i = 0; i < args.length; i++) {
	if (args[i] === '--datadir' && i + 1 < args.length) {
		dataDir = args[i + 1]!;
		i++;
	} else if (args[i] === '--loglevel' && i + 1 < args.length) {
		logLevel = args[i + 1]! as LogLevel;
		i++;
	} else if (args[i] === '--host' && i + 1 < args.length) {
		apiHost = args[i + 1]!;
		i++;
	} else if (args[i] === '--port' && i + 1 < args.length) {
		apiPort = parseInt(args[i + 1]!, 10);
		i++;
	} else if (args[i] === '--secure') apiSecure = true;
	else if (args[i] === '--behind-proxy') apiBehindProxy = true;
	else if (args[i] === '--privkey' && i + 1 < args.length) {
		apiKeyFile = args[i + 1];
		i++;
	} else if (args[i] === '--pubkey' && i + 1 < args.length) {
		apiCertFile = args[i + 1];
		i++;
	} else if (args[i] === '--token' && i + 1 < args.length) {
		apiToken = args[i + 1]!;
		apiTokenFromArgs = true;
		i++;
	} else if (args[i] === '--logfile' && i + 1 < args.length) {
		logFile = args[i + 1]!;
		i++;
	}
}

// Self-healthcheck mode used by docker-compose / orchestrators. Performs a
// single HTTP GET against the running instance's `/health` endpoint and exits
// 0 on 2xx, 1 otherwise — no logger setup, no DB open, no libp2p init.
if (args.includes('--healthcheck')) {
	const decision = resolveHealthcheckPort(apiPort, process.env['BACKEND_PORT']);
	if (decision.exit !== undefined) {
		if (decision.message) console.error(decision.message);
		process.exit(decision.exit);
	}
	// Try IPv4 first, then IPv6 — `--host localhost` on Windows binds only to
	// `[::1]` while the same flag in a Docker container binds to `127.0.0.1`.
	// Probing both addresses keeps the self-flag portable across deployments.
	const targets = [`http://127.0.0.1:${decision.port}/health`, `http://[::1]:${decision.port}/health`];
	for (const target of targets) {
		try {
			const res = await fetch(target, { signal: AbortSignal.timeout(2500) });
			if (res.ok) process.exit(0);
		} catch {
			// Try the next address.
		}
	}
	process.exit(1);
}

// The network API requires a token before initialization. IPC trusts only its inherited pipes.
try {
	if (!ipc) assertUsableToken(apiToken);
} catch (error) {
	console.error(`[API] ${(error as Error).message}`);
	process.exit(78); // sysexits.h EX_CONFIG
}

setupLogger(logLevel, logFile ?? join(dataDir, `${productName.toLowerCase()}.log`), ipc);
// Arguments of a running process can be read by other accounts on most systems; the environment cannot.
if (apiTokenFromArgs) console.warn('[API] --token is visible in the process list to other users of this machine; set LISH_TOKEN instead');
const header = `${productName} v${productVersion}`;
console.log('='.repeat(header.length));
console.log(header);
console.log('='.repeat(header.length));
console.log(`Data directory: ${dataDir}`);
// Before anything touches the storage directories, the database or the network: a settings
// file that exists but cannot be read must stop the node, not be replaced with defaults.
let settings: Settings;
try {
	settings = await Settings.create(dataDir);
} catch (error) {
	console.error(`[Settings] ${(error as Error).message}`);
	process.exit(74); // sysexits.h EX_IOERR
}
await settings.ensureStorageDirs();
const db = openDatabase(dataDir);
const dataServer = new DataServer(db);
const networks = new Networks(db, dataDir, dataServer, settings);
networks.init();

// Point the protocol layer at the live settings, then push the transfer rates
import { setUploadBroadcast, initUploadState } from './protocol/lish-protocol.ts';
import { applyNetworkLimits } from './protocol/network-limits.ts';
import { useNetworkSettings } from './settings.ts';
import { getUploadEnabledLishs, setUploadEnabled, getDownloadEnabledLishs, setDownloadEnabled } from './db/lishs.ts';
import { initDownloadState } from './api/transfer.ts';
useNetworkSettings(() => settings.get().network);
applyNetworkLimits(settings.get().network);
initUploadState(getUploadEnabledLishs(db), (lishID, enabled) => setUploadEnabled(db, lishID, enabled));
initDownloadState(getDownloadEnabledLishs(db), (lishID, enabled) => setDownloadEnabled(db, lishID, enabled));

let ipcFailed = false;
const apiServer = new APIServer(dataDir, dataServer, networks, settings, {
	host: apiHost,
	port: apiPort,
	secure: apiSecure,
	keyFile: apiKeyFile,
	certFile: apiCertFile,
	apiToken,
	behindProxy: apiBehindProxy,
	ipc,
	onIpcDisconnect: failed => {
		ipcFailed ||= failed;
		if (!isShuttingDown()) void shutdown();
	},
});

// Wire upload progress broadcast (after apiServer is created)
setUploadBroadcast((event, data) => apiServer.broadcastEvent(event, data));

// Periodic internet connectivity check
import { startConnectivityCheck } from './connectivity.ts';
const stopConnectivityCheck = startConnectivityCheck((event, data) => apiServer.broadcastEvent(event, data));

// Memory profiling: JSONL log RSS/heap/internal sizes. MEMTRACE=0 disables.
// Diagnostic env vars use stable, un-branded names (set by the operator on a
// deployed node) so docker-compose and systemd units stay valid across rebrands.
if (process.env['MEMTRACE'] !== '0') {
	const intervalMs = Number(process.env['MEMTRACE_INTERVAL_MS'] ?? 30_000);
	const tracePath = process.env['MEMTRACE_FILE'] ?? join(dataDir, 'memory-trace.jsonl');
	startMemoryTrace({ filePath: tracePath, intervalMs, stdout: true });
}

// Heap snapshot on-demand: touch <dataDir>/trigger-heap OR kill -USR2 <pid>
if (process.env['HEAP_TRIGGER'] !== '0') startHeapSnapshotTrigger(dataDir);

const { shutdown, isShuttingDown } = createProcessShutdown({
	stopConnectivityCheck,
	stopApi: () => apiServer.stop(),
	flushSettings: () => settings.flush(),
	closeDatabase: () => db.close(),
	exit: code => process.exit(ipcFailed && code === 0 ? 1 : code),
});

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

installRuntimeErrorHandlers();

if (ipc) apiServer.prepareIPC();
await networks.startEnabledNetworks();
// A signal during the network start has already begun the shutdown: never open the API after it.
if (!isShuttingDown()) apiServer.start();
