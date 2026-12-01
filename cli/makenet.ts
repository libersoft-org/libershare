import { API, DEFAULT_API_URL, formatBytes, toLISHNetworkFile } from '@shared';
import { APIClient, displayURL, redactTokens, withToken } from './api-client';
interface IArgs {
	url?: string;
	name?: string;
	description?: string;
	bootstrap?: string[];
	output?: string;
}

function showHelp(): void {
	console.log('Usage: ./makenet.sh --name <network-name> --bootstrap <multiaddr> [options]');
	console.log('');
	console.log('The network is founded by the running node at --url: that node becomes its owner,');
	console.log('derives the network ID from its Peer ID and a random salt, and signs the definition.');
	console.log('');
	console.log('Options:');
	console.log('  --name <text>            Network name (required)');
	console.log('  --bootstrap <multiaddr>  Bootstrap peer multiaddr (required, can be specified multiple times)');
	console.log('  --description <text>     Description for the network (optional)');
	console.log('  --url <url>              Server WebSocket URL (default: ' + DEFAULT_API_URL + '); the API token is read from LISH_TOKEN');
	console.log('  --output <path>          Output network file (optional, default: [NAME].lishnet)');
	console.log('                           Supports placeholders: [ID], [NAME]');
	console.log('                           [ID] will be replaced with the network ID');
	console.log('                           [NAME] will be replaced with network name');
	console.log('  --help                   Show this help message');
	console.log('');
	console.log('Multiaddr format examples:');
	console.log('  /ip4/192.168.0.10/tcp/9090/p2p/QmYyQSo1c1Ym7orWxLYvCrM2EmxFTANf8wXmmE7DWjhx5N');
	console.log('  /dns4/bootstrap.example.com/tcp/7070/p2p/QmU3vQnXwYp7zRfKjLmN9BcDeTpRsWxYvZqNmLkJhGfTxP');
	console.log('  /ip6/fd00::1/tcp/5050/p2p/QmV9wRyYzP8bNcMjDkLqTnWsXvZpRmLkJhGfTxPuOnXwYq');
	console.log('');
	console.log('Examples:');
	console.log('  ./makenet.sh --name "Open source network" --bootstrap "/ip4/192.168.0.10/tcp/9090/p2p/Qm..."');
	console.log('  ./makenet.sh --name "Research network" --bootstrap "/ip4/192.168.0.10/tcp/9090/p2p/Qm..." --bootstrap "/ip4/192.168.0.11/tcp/7070/p2p/Qm..." --description "Private research network"');
	console.log('  ./makenet.sh --name "Lab network" --bootstrap "/dns4/bootstrap.example.com/tcp/9090/p2p/Qm..." --bootstrap "/ip4/192.168.0.10/tcp/9090/p2p/Qm..." --output [ID].lishnet');
}

function parseArgs(args: string[]): IArgs {
	const parsed: IArgs = {
		bootstrap: [],
	};
	const argMap: Record<string, keyof IArgs> = {
		'--name': 'name',
		'--description': 'description',
		'--output': 'output',
		'--url': 'url',
	};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const key = argMap[arg];
		if (key && i + 1 < args.length) (parsed as any)[key] = args[++i];
		else if (arg === '--bootstrap' && i + 1 < args.length) parsed.bootstrap!.push(args[++i]!);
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

async function main(): Promise<void> {
	console.log('');
	console.log('=========================');
	console.log('LISH network file creator');
	console.log('=========================');
	console.log('');
	const args = parseArgs(Bun.argv.slice(2));
	if (Bun.argv.includes('--help')) {
		showHelp();
		process.exit(0);
	}
	if (!args.name) {
		showHelp();
		console.log();
		console.error('Error: --name parameter is required');
		process.exit(1);
	}
	if (!args.bootstrap || args.bootstrap.length === 0) {
		showHelp();
		console.log();
		console.error('Error: At least one --bootstrap parameter is required');
		process.exit(1);
	}
	// Validate bootstrap peers
	for (const peer of args.bootstrap) {
		if (!validateMultiaddr(peer)) {
			console.error('Error: Invalid multiaddr format: ' + peer);
			console.error('Expected format: /ip4/<address>/tcp/<port>/p2p/<peerID>');
			console.error('See --help for examples');
			process.exit(1);
		}
	}
	const name = args.name;
	const outputTemplate = args.output || '[NAME].lishnet';
	// Signing needs the owner's private key, which never leaves its node: the node founds the network.
	const serverURL = args.url ?? DEFAULT_API_URL;
	const token = process.env['LISH_TOKEN'];
	let client: APIClient;
	try {
		client = new APIClient(withToken(serverURL, token));
		await client.connect();
	} catch (error: any) {
		console.error(`Error: cannot reach the node at ${displayURL(serverURL)}: ${redactTokens(String(error?.message ?? error), serverURL, token)}`);
		process.exit(1);
	}
	try {
		const startTime = Date.now();
		const network = toLISHNetworkFile(await new API(client).lishnets.create({ name, description: args.description ?? '', bootstrapPeers: args.bootstrap }));
		// [UUID] is the placeholder's earlier name; scripts written for it must not all write one literal path.
		const outputFile = outputTemplate.replace(/\[(?:ID|UUID)\]/g, network.networkID).replace(/\[NAME\]/g, name);
		console.log('\x1b[33mCreation time:\x1b[0m        ' + new Date().toLocaleString());
		console.log('');
		console.log('\x1b[33mNetwork ID:\x1b[0m           ' + network.networkID);
		console.log('\x1b[33mOwner:\x1b[0m                ' + network.owner);
		console.log('\x1b[33mName:\x1b[0m                 ' + name);
		if (args.description) console.log('\x1b[33mDescription:\x1b[0m          ' + args.description);
		console.log('\x1b[33mBootstrap peers:\x1b[0m      ' + network.bootstrapPeers.length);
		for (let i = 0; i < network.bootstrapPeers.length; i++) {
			const prefix = i === 0 ? '' : '                          ';
			console.log(prefix + network.bootstrapPeers[i]);
		}
		console.log('\x1b[33mOutput file:\x1b[0m          ' + outputFile);
		console.log('');
		await Bun.write(outputFile, JSON.stringify(network, null, '\t'));
		const elapsedMs = Date.now() - startTime;
		console.log('\x1b[33mNetwork file size:\x1b[0m    ' + formatBytes(Bun.file(outputFile).size));
		console.log('\x1b[33mElapsed time:\x1b[0m         ' + elapsedMs + 'ms');
		console.log('');
		console.log('\x1b[32mNetwork definition created and signed successfully!\x1b[0m');
	} catch (error) {
		console.error('Error:', error);
		process.exit(1);
	} finally {
		client.close();
	}
}

main();
