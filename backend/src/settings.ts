import { readFileSync } from 'fs';
import { mkdir } from 'fs/promises';
import { totalmem } from 'os';
import { Mutex } from 'async-mutex';
import { multiaddr } from '@multiformats/multiaddr';
import { JSONStorage } from './storage.ts';
import { Utils } from './utils.ts';
import { productName, productEnvPrefix, minMessageSizeFor, DEFAULT_MAX_RELAY_RESERVATIONS, type CompressionAlgorithm, CodedError, ErrorCodes } from '@shared';
// Default upper bound for chunk size accepted by the app (configurable via settings).
export const DEFAULT_MAX_CHUNK_SIZE: number = 100 * 1024 * 1024;
// Default upper bound for a single P2P message on the wire (configurable via settings).
// Must be >= maxChunkSize because a chunk is delivered as a single msgpack message.
export const DEFAULT_MAX_MESSAGE_SIZE: number = 128 * 1024 * 1024;
// Default bytes of chunk requests kept in flight to one peer (settings: network.chunkWindowBytes).
export const DEFAULT_CHUNK_WINDOW_BYTES: number = 16 * 1024 * 1024;

/**
 * Memory this process can really use: the machine's physical memory without swap, or the limit
 * of the container or service it runs in when that is lower. Read from the files on every call,
 * so that a reset sees a container resized since the start.
 */
export function usableMemoryBytes(total: number = totalmem(), read: (path: string) => string = path => readFileSync(path, 'utf8')): number {
	const least = (bytes: number, limit: () => number): number => {
		try {
			const value = limit();
			return value > 0 && value < bytes ? value : bytes;
		} catch {
			return bytes; // no such file: another system, or the other cgroup version
		}
	};
	let bytes = total;
	// The control group of this process: "0::/path" in cgroup v2, "N:memory:/path" in v1.
	let own = '';
	try {
		own = read('/proc/self/cgroup');
	} catch {}
	// shortcut: the usual mount points only; a tree mounted elsewhere would need /proc/self/mountinfo.
	const trees: Array<[RegExp, string, string]> = [
		[/^0::(\/.*)$/m, '/sys/fs/cgroup', 'memory.max'],
		// Where a hybrid setup mounts its v2 tree.
		[/^0::(\/.*)$/m, '/sys/fs/cgroup/unified', 'memory.max'],
		[/^\d+:(?:[^:]*,)?memory(?:,[^:]*)?:(\/.*)$/m, '/sys/fs/cgroup/memory', 'memory.limit_in_bytes'],
	];
	for (const [line, mount, file] of trees) {
		// That group and every one above it, since a limit anywhere on the way applies. A group
		// without one says "max" or a number above any machine.
		const group = (line.exec(own)?.[1] ?? '/').split('/').filter(part => part && part !== '..');
		for (let depth = group.length; depth >= 0; depth--) bytes = least(bytes, () => Number(read([mount, ...group.slice(0, depth), file].join('/'))));
	}
	// A system container shows its limit only here: its cgroup says "max" and totalmem() reports the host.
	return least(bytes, () => Number(/^MemTotal:\s+(\d+) kB/m.exec(read('/proc/meminfo'))?.[1]) * 1024);
}

/**
 * Default in-flight budget for a machine with `memoryBytes` of memory: a fifth of it in whole
 * megabytes, and never below one largest message, so that every chunk a default node accepts
 * still downloads.
 */
export function chunkInflightBudgetFor(memoryBytes: number): number {
	const MiB = 1024 * 1024;
	const fifth = Math.floor(memoryBytes / 5 / MiB) * MiB;
	return fifth > DEFAULT_MAX_MESSAGE_SIZE ? fifth : DEFAULT_MAX_MESSAGE_SIZE;
}

let memorySource: () => number = () => usableMemoryBytes();

/** Replace the memory reading the default budget is worked out from; no argument restores it. For tests. */
export function useMemorySource(read: () => number = () => usableMemoryBytes()): void {
	memorySource = read;
}

/**
 * Default bytes of chunk requests in flight across every download
 * (network.chunkInflightBudgetBytes), for the memory as it is now.
 */
export function defaultChunkInflightBudgetBytes(): number {
	return chunkInflightBudgetFor(memorySource());
}

export interface SettingsData {
	language: string;
	ui: {
		cursorSize: 'small' | 'medium' | 'large';
		footerVisible: boolean;
		footerPosition: 'left' | 'center' | 'right';
		footerWidgets: Record<string, boolean>;
		timeFormat24h: boolean;
		showSeconds: boolean;
	};
	audio: {
		enabled: boolean;
		volume: number;
	};
	storage: {
		downloadPath: string;
		tempPath: string;
		lishPath: string;
		lishnetPath: string;
		backupPath: string;
	};
	network: {
		incomingPort: number;
		maxDownloadPeersPerLISH: number;
		maxUploadPeersPerLISH: number;
		maxDownloadSpeed: number;
		maxUploadSpeed: number;
		maxChunkSize: number;
		maxMessageSize: number;
		/**
		 * Bytes of chunk requests kept in flight to one peer: the download pipelines
		 * `floor(chunkWindowBytes / chunkSize)` requests (at least 1). Never above
		 * `chunkInflightBudgetBytes`, which caps it anyway. Applies to running downloads.
		 */
		chunkWindowBytes: number;
		/**
		 * Bytes of chunk requests in flight across every download in the process, including
		 * verified chunks waiting for a write retry. A chunk is requested only when its length fits
		 * beside the bytes already in flight, and a chunk larger than the whole budget stops its
		 * download with `DOWNLOAD_CHUNK_EXCEEDS_BUDGET`. Applies to running downloads: after it is
		 * lowered, chunks already requested may stay above it until they are written, and nothing
		 * more is requested meanwhile. The default is a fifth of the machine's memory, stored when
		 * the settings are first created and worked out again by a reset.
		 */
		chunkInflightBudgetBytes: number;
		allowRelay: boolean;
		/** How many other peers may reserve a relay slot ON US (we are the relay server). 0 = unlimited. */
		maxRelayReservations: number;
		/**
		 * Master switch for the circuit-relay CLIENT role. When false, this node will not
		 * reserve relay slots on other peers regardless of `maxRelayClients`. When true,
		 * `maxRelayClients` defines how many slots to reserve.
		 */
		useRelayClients: boolean;
		/** How many other peers' relays we use AS A CLIENT (`discoverRelays` + `/p2p-circuit` listen slots). */
		maxRelayClients: number;
		autoStartSharing: boolean;
		autoStartDownloading: boolean;
		autoErrorRecovery: boolean;
		/**
		 * When true, networks added via API (manual form or public-list import) are
		 * immediately set to enabled=true so the node joins them without an extra click.
		 * Backwards-compatible: missing field is treated as true.
		 */
		autoConnectNewNetworks: boolean;
		announceAddresses: string[];
		/**
		 * Which host interface the UI treats as primary (its `id`: the adapter GUID
		 * on Windows, the device name elsewhere). Empty = follow the IPv4 default
		 * route.
		 *
		 * Display-only: it selects what the Settings screen highlights and what the
		 * footer connection widget reports. It deliberately does NOT influence
		 * libp2p announce or address filtering.
		 */
		primaryInterface: string;
		mdnsEnabled: boolean;
		mdnsInterval: number;
		/**
		 * UPnP-NAT port forwarding. When true, libp2p asks the local router (IGD)
		 * to forward the incoming port to this host. Default true so NAT'd nodes
		 * become reachable out of the box; set false to leave router state untouched.
		 */
		upnpEnabled: boolean;
		searchTimeout: number; // Browse network → LISH search timeout in milliseconds. Search session ends after this.
		/**
		 * GossipSub Peer Exchange (PX) local operator policy.
		 *
		 * PX allows peers to recommend other peers to each other through PRUNE control messages
		 * (see GossipSub v1.1 spec). Sybil-style injection is neutralised by a two-layer defence:
		 * (1) gossipsub scoring + acceptPXThreshold so only peers above a positive score can
		 * deliver PX, and (2) an ingress filter that strips PRUNE peer lists unless the sender
		 * is trusted. Trust is granted automatically to bootstrap peers (operator already chose
		 * them at lishnet-join time) and extended by the optional trustedPeerIds list.
		 */
		peerExchange: {
			/**
			 * Master switch for doPX emission (we advertise peers when pruning) AND for the
			 * local trust score that makes an individual peer's PX acceptable inbound.
			 * When false the score path fails closed for every peer, including bootstraps.
			 */
			enabled: boolean;
			/**
			 * Minimum gossipsub score a sender must reach before its PX is accepted. Must be
			 * above the neutral appSpecificScore baseline (1) to keep non-trusted peers from
			 * supplying peer lists. Unsafe values (<= 1, non-finite, non-number) fall back to
			 * the safe default.
			 */
			acceptPXThreshold: number;
			/**
			 * Extra allow-list of peer IDs on top of bootstrap peers. The appSpecificScore
			 * boost (+1000) is given to any peer that is either in this list OR in the
			 * bootstrap set derived from the lishnets this node has joined. Leave empty to
			 * rely purely on bootstrap trust.
			 */
			trustedPeerIds: string[];
			/**
			 * Independent defense-in-depth: when true, the gossipsub handleReceivedRpc wrapper
			 * strips `peers` from any PRUNE control message unless the sender is trusted
			 * (configured OR bootstrap) AND the topic is under the lishnet namespace. Can be
			 * enabled without `enabled` (belt-and-braces) or disabled to rely purely on scoring.
			 */
			ingressFilterEnabled: boolean;
		};
	};
	system: {
		autoStartOnBoot: boolean;
		showInTray: boolean;
		minimizeToTray: boolean;
		notificationTimeout: number;
	};
	export: {
		minifyJSON: boolean;
		compress: boolean;
		compressionAlgorithm: CompressionAlgorithm;
		/** Whether the switch for signing a new LISH starts turned on. */
		sign: boolean;
	};
	input: {
		initialDelay: number;
		repeatDelay: number;
		gamepadDeadzone: number;
	};
}

function storagePath(envName: string, defaultRelative: string, fallback: string): string {
	const explicit = process.env[envName];
	if (explicit) return explicit;
	const root = process.env['STORAGE_ROOT'];
	if (!root) return fallback;
	return `${root.replace(/[\\/]+$/, '')}/${defaultRelative}/`;
}

/** The longest delay a timer takes, in milliseconds. */
const MAX_TIMER_MS = 2_147_483_647;

/** The network values that count bytes; half a byte is none. */
const WHOLE_BYTES: ReadonlySet<string> = new Set(['maxChunkSize', 'maxMessageSize', 'chunkWindowBytes', 'chunkInflightBudgetBytes']);

/** Whether a value of the settings is a group of others, not a list or a single value. */
export function isGroup(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const DEFAULT_SETTINGS: SettingsData = {
	language: '',
	ui: {
		cursorSize: 'medium',
		footerVisible: true,
		footerPosition: 'right',
		footerWidgets: {
			version: false,
			peerId: true,
			download: true,
			upload: true,
			relay: false,
			cpu: false,
			ram: false,
			storage: false,
			lishStatus: true,
			gamepad: false,
			connection: true,
			volume: true,
			clock: true,
		},
		timeFormat24h: true,
		showSeconds: false,
	},
	audio: {
		enabled: true,
		volume: 50,
	},
	storage: {
		downloadPath: storagePath(`${productEnvPrefix}_DOWNLOAD_PATH`, 'finished', `~/${productName}/finished/`),
		tempPath: storagePath(`${productEnvPrefix}_TEMP_PATH`, 'temp', `~/${productName}/temp/`),
		lishPath: storagePath(`${productEnvPrefix}_LISH_PATH`, 'lish', `~/${productName}/lish/`),
		lishnetPath: storagePath(`${productEnvPrefix}_LISHNET_PATH`, 'lishnet', `~/${productName}/lishnet/`),
		backupPath: storagePath(`${productEnvPrefix}_BACKUP_PATH`, 'backup', `~/${productName}/backup/`),
	},
	network: {
		incomingPort: 9090,
		maxDownloadPeersPerLISH: 30,
		maxUploadPeersPerLISH: 30,
		maxDownloadSpeed: 0,
		maxUploadSpeed: 0,
		maxChunkSize: DEFAULT_MAX_CHUNK_SIZE,
		maxMessageSize: DEFAULT_MAX_MESSAGE_SIZE,
		chunkWindowBytes: DEFAULT_CHUNK_WINDOW_BYTES,
		// A getter: every copy of the defaults (the first start, a reset, the values the settings screen offers) takes the memory as it is then.
		get chunkInflightBudgetBytes(): number {
			return defaultChunkInflightBudgetBytes();
		},
		allowRelay: false,
		maxRelayReservations: DEFAULT_MAX_RELAY_RESERVATIONS,
		useRelayClients: true,
		maxRelayClients: 5,
		autoStartSharing: true,
		autoStartDownloading: true,
		autoErrorRecovery: true,
		autoConnectNewNetworks: true,
		announceAddresses: [],
		primaryInterface: '',
		mdnsEnabled: true,
		mdnsInterval: 30000,
		// UPnP enabled by default so NAT'd nodes auto-open their port for reachability.
		upnpEnabled: true,
		searchTimeout: 30_000,
		peerExchange: {
			// Enabled by default: bootstrap peers (operator-configured in lishnet joins)
			// are automatically trusted PX sources, so mesh density converges without
			// operator having to seed trustedPeerIds manually. See
			// network-config.ts appSpecificScore for the bootstrap-trust rationale.
			enabled: true,
			acceptPXThreshold: 5,
			trustedPeerIds: [],
			// Defense-in-depth: even if a non-bootstrap peer somehow crosses the score
			// threshold, the ingress filter still strips its PX peer list unless it is
			// in the trusted set (configured OR bootstrap).
			ingressFilterEnabled: true,
		},
	},
	system: {
		autoStartOnBoot: true,
		showInTray: true,
		minimizeToTray: true,
		notificationTimeout: 5,
	},
	export: {
		minifyJSON: false,
		compress: false,
		compressionAlgorithm: 'gzip' as CompressionAlgorithm,
		sign: false,
	},
	input: {
		initialDelay: 400,
		repeatDelay: 150,
		gamepadDeadzone: 0.5,
	},
};

/**
 * Settings storage.
 * Wraps JSONStorage with SettingsData type.
 */
/** What one settings write asked for: its kind and the paths it accepted, changed or not. */
export interface SettingsWriteScope {
	readonly kind: 'set' | 'setMany' | 'reset';
	readonly paths: readonly string[];
}

/** A prepared settings change handed to the {@link SettingsChangeApplier} before it goes live. */
export interface SettingsChange {
	readonly before: SettingsData;
	readonly after: SettingsData;
	readonly scope: SettingsWriteScope;
	/** Save and publish `after`. Idempotent; a failure leaves the previous document in place. */
	commit(): Promise<void>;
}

export type SettingsChangeApplier = (change: SettingsChange) => Promise<void>;

export class Settings {
	private storage!: JSONStorage<SettingsData>;
	/**
	 * One writer at a time, across every path that writes settings.
	 *
	 * An import writes key by key and awaits between them, while the factory reset restores
	 * the defaults through the same storage. Interleaved, the stored file ended up part
	 * imported and part default and both operations reported success — and the node reads
	 * some of these values only when it is built, so the mixture outlived the request.
	 *
	 * The lock belongs here rather than in the handlers because this class is the one place
	 * every writer goes through: the API, the import and the reset.
	 */
	private readonly writeLock = new Mutex();
	private changeApplier: SettingsChangeApplier | null = null;

	private constructor() {}

	static async create(dataDir: string): Promise<Settings> {
		const instance = new Settings();
		// A file written before a rule existed is held to it as well. In memory only: a start must not
		// depend on rewriting the file (a write that fails for good ends the process), and the next
		// settings write saves the repaired values with it.
		instance.storage = await JSONStorage.create(dataDir, 'settings.json', DEFAULT_SETTINGS, loaded => Settings.repairDraft(loaded));
		return instance;
	}

	get(path?: string): any {
		return this.storage.get(path);
	}

	/**
	 * Write one key as a single normalized document: the value and the message-size floor it
	 * may require land in one save, so a failed write reports exactly one attempt and no reader
	 * ever sees the pair below the floor. A rejected key throws before anything is published.
	 */
	async set(path: string, value: any): Promise<void> {
		await this.write('set', () =>
			this.storage.prepare(
				[{ path, value }],
				draft => {
					const [refused] = Settings.refusedChanges(this.storage.list(), draft);
					if (isGroup(draft.network)) Settings.checkChunkWindow(this.storage.list().network, draft.network);
					if (refused) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, refused.reason);
					Settings.repairDraft(draft);
				},
				'throw'
			)
		);
	}

	/**
	 * Write many keys as one operation, keeping the ones the storage rejects out of the way.
	 *
	 * An import is a single user action and has to land as one: applied key by key without
	 * the lock, a reset arriving mid-loop split the result between the two.
	 *
	 * Not all-or-nothing — a key the storage rejects, or a network value {@link set} would refuse, is reported and the rest still lands.
	 * What the lock buys is that no other writer sees or extends the half-written document.
	 */
	async setMany(entries: ReadonlyArray<{ path: string; value: any }>): Promise<{ applied: number; skipped: string[] }> {
		const prepared = await this.write('setMany', () => {
			const refused = new Set<string>();
			const change = this.storage.prepare(entries, draft => {
				for (const { path, reason, putBack } of Settings.refusedChanges(this.storage.list(), draft)) {
					console.warn(`Skipped settings key '${path}':`, reason);
					putBack();
					refused.add(path);
				}
				Settings.repairDraft(draft);
			});
			// An entry may name a part of what was refused, such as one address of the list.
			return { draft: change.draft, applied: change.applied.filter(path => ![...refused].some(left => `${path}.`.startsWith(`${left}.`))), skipped: [...change.skipped, ...refused] };
		});
		return { applied: prepared.applied.length, skipped: prepared.skipped };
	}

	/**
	 * Install what runs between preparing a settings change and publishing it — the network
	 * restart manager. It receives the documents before and after, what the request wrote and a
	 * `commit` that saves and publishes; it must call `commit` itself, at the point where the
	 * change may go live. One applier for every writer: set, setMany and reset.
	 */
	setChangeApplier(applier: SettingsChangeApplier | null): void {
		this.changeApplier = applier;
	}

	/**
	 * One write session under {@link writeLock}: prepare the document, let the applier decide
	 * how the change goes live, commit. Nothing is published unless the save succeeded, and a
	 * change whose preparation failed is not saved at all.
	 */
	private async write(kind: SettingsWriteScope['kind'], prepare: () => { draft: SettingsData; applied: string[]; skipped: string[] }, applyRuntime = true): Promise<{ draft: SettingsData; applied: string[]; skipped: string[] }> {
		return await this.writeLock.runExclusive(async () => {
			const prepared = prepare();
			let committed: Promise<void> | null = null;
			const commit = (): Promise<void> => (committed ??= this.storage.commit(prepared.draft));
			const applier = applyRuntime ? this.changeApplier : null;
			if (applier) await applier({ before: structuredClone(this.storage.list()), after: structuredClone(prepared.draft), scope: { kind, paths: [...prepared.applied] }, commit });
			await commit();
			return prepared;
		});
	}

	/**
	 * Bring a message-size limit that cannot carry one chunk back up to the floor, and a chunk
	 * budget that cannot hold one, on a draft
	 * that has not been published yet. Done on the draft rather than as a second write, a
	 * concurrent import could land between the two and the repair would derive the floor from
	 * the wrong chunk size. The protocol layer enforces the same floor at runtime; persisting
	 * it keeps the settings screen from showing a value the protocol silently overrides.
	 */
	private static repairDraft(draft: SettingsData): void {
		const floor = minMessageSizeFor(draft.network.maxChunkSize);
		if (draft.network.maxMessageSize < floor) draft.network.maxMessageSize = floor;
		// The memory shared by all downloads has to hold one chunk of the largest size this node takes:
		// below that, a LISH the node accepts could never be downloaded.
		if (draft.network.chunkInflightBudgetBytes < draft.network.maxChunkSize) draft.network.chunkInflightBudgetBytes = draft.network.maxChunkSize;
		// An import keeps its other keys; a per-peer window above the shared budget would be capped by it anyway.
		if (draft.network.chunkWindowBytes > draft.network.chunkInflightBudgetBytes) draft.network.chunkWindowBytes = draft.network.chunkInflightBudgetBytes;
	}

	/**
	 * Refuse a write that sets a chunk window or budget that is not a positive whole number of
	 * bytes, or leaves the per-peer window above the budget shared by every download: the budget
	 * would cap it anyway, so the screen would show a window that never applies.
	 */
	private static checkChunkWindow(before: SettingsData['network'], after: SettingsData['network']): void {
		const changed = (['chunkWindowBytes', 'chunkInflightBudgetBytes'] as const).filter(key => before[key] !== after[key]);
		if (changed.length === 0) return;
		for (const key of changed) if (!Number.isSafeInteger(after[key]) || after[key] <= 0) throw new CodedError(ErrorCodes.INVALID_INPUT_TYPE, `network.${key}`);
		if (after.chunkWindowBytes > after.chunkInflightBudgetBytes) throw new CodedError(ErrorCodes.SETTINGS_CHUNK_WINDOW_EXCEEDS_BUDGET);
	}

	/**
	 * Why a network value cannot be saved, or undefined when it can. A port or an announced address
	 * no node can be built from would keep the backend from starting again, a limit below zero would be
	 * taken for none at all, and an mDNS interval under a second would have the node ask the local
	 * network without a pause. A number or a flag given as text would pass for one without being checked as one.
	 */
	private static refusalOf(key: string, value: unknown, usual: unknown): string | undefined {
		if (key === 'incomingPort') return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 65535 ? undefined : 'network.incomingPort takes a port, 0 to 65535';
		if (key === 'announceAddresses') {
			if (!Array.isArray(value)) return 'network.announceAddresses takes a list of multiaddrs';
			for (const address of value) {
				let parts = 0;
				try {
					// Nothing, an empty text and a bare slash pass for an address without a single part, and one that cannot be sent to others, such as a wrong peer ID, shows only as bytes.
					if (typeof address === 'string' && multiaddr(address).bytes.length > 0) parts = multiaddr(address).getComponents().length;
				} catch {}
				if (parts === 0) return `network.announceAddresses: ${String(address)} is not a multiaddr, such as /ip4/203.0.113.5/tcp/9090`;
			}
			return undefined;
		}
		if (Array.isArray(usual)) return Array.isArray(value) && value.every(item => typeof item === 'string') ? undefined : `network.${key} takes a list of texts`;
		if (isGroup(usual)) return `network.${key} takes a group of settings`;
		const kind = typeof usual;
		if (kind === 'boolean' && typeof value !== 'boolean') return `network.${key} takes true or false`;
		if (kind === 'string' && typeof value !== 'string') return `network.${key} takes a text`;
		if (kind !== 'number' && typeof value !== 'number') return undefined;
		if (WHOLE_BYTES.has(key) && !Number.isSafeInteger(value)) return `network.${key} takes a whole number of bytes`;
		const least = key === 'mdnsInterval' ? 1000 : key === 'chunkWindowBytes' || key === 'chunkInflightBudgetBytes' ? 1 : 0;
		if (!Number.isFinite(value) || (value as number) < least) return `network.${key} takes a number from ${least} up`;
		// A timer takes a longer one for no wait at all.
		return key === 'mdnsInterval' && (value as number) > MAX_TIMER_MS ? `network.${key} takes a number up to ${MAX_TIMER_MS}` : undefined;
	}

	/** The network values a write changes to one that cannot be saved. A value that was there before is left alone. */
	private static refusedChanges(before: SettingsData, draft: SettingsData): { path: string; reason: string; putBack: () => void }[] {
		// "toString" and its like are no settings, although every group answers to them.
		const own = (group: Record<string, unknown>, name: string): unknown => (Object.prototype.hasOwnProperty.call(group, name) ? group[name] : undefined);
		const changesIn = (before: Record<string, unknown>, after: Record<string, unknown>, usual: Record<string, unknown>, group: string): ReturnType<typeof Settings.refusedChanges> =>
			Object.keys(after).flatMap(name => {
				const [was, value, usually, key] = [own(before, name), after[name], own(usual, name), group + name];
				if (JSON.stringify(value) === JSON.stringify(was)) return [];
				if (isGroup(value) && isGroup(usually)) return changesIn(isGroup(was) ? was : {}, value, usually, `${key}.`);
				const reason = Settings.refusalOf(key, value, usually);
				return reason === undefined ? [] : [{ path: `network.${key}`, reason, putBack: () => void (after[name] = structuredClone(was)) }];
			});
		if (!isGroup(draft.network)) return [{ path: 'network', reason: 'network takes a group of settings', putBack: () => void (draft.network = structuredClone(before.network)) }];
		return changesIn({ ...before.network }, draft.network as unknown as Record<string, unknown>, { ...DEFAULT_SETTINGS.network }, '');
	}

	/**
	 * Wait for every settings write already accepted — including one still waiting for the
	 * lock — and fail if the last one did not reach the disk. Called at shutdown after the
	 * producers have stopped; it is a barrier, not a lock against later writes.
	 */
	async flush(): Promise<void> {
		await this.writeLock.runExclusive(() => this.storage.flush());
	}

	list(): SettingsData {
		return this.storage.list();
	}

	getDefaults(): SettingsData {
		return structuredClone(DEFAULT_SETTINGS);
	}

	/**
	 * Hold every settings write until `release()`, for an operation that has to take the settings
	 * session BEFORE other locks — the factory reset takes it ahead of the network maintenance
	 * lease, the same order a settings restart uses, so the two cannot wait on each other. The
	 * hold's own `reset` writes the defaults without the change applier: the caller restarts.
	 */
	async holdWrites(): Promise<{ reset(): Promise<SettingsData>; release(): void }> {
		const release = await this.writeLock.acquire();
		return {
			reset: async () => {
				const defaults = this.storage.prepareReset();
				await this.storage.commit(defaults);
				return defaults;
			},
			release,
		};
	}

	/**
	 * Restore the defaults. `applyRuntime: false` is for a caller that restarts the node itself
	 * (the factory reset), so the change applier does not restart it a second time.
	 */
	async reset(options: { applyRuntime?: boolean } = {}): Promise<SettingsData> {
		const defaults = this.storage.prepareReset();
		return (await this.write('reset', () => ({ draft: defaults, applied: Object.keys(defaults), skipped: [] }), options.applyRuntime !== false)).draft;
	}

	/** Create all storage directories from current settings (expanding ~ to home). */
	async ensureStorageDirs(): Promise<void> {
		const storage = this.get('storage') as SettingsData['storage'];
		const paths = [storage.downloadPath, storage.tempPath, storage.lishPath, storage.lishnetPath, storage.backupPath];
		for (const p of paths) {
			const resolved = Utils.expandHome(p);
			await mkdir(resolved, { recursive: true });
		}
	}
}

/**
 * Live reader for the `network` settings group, registered once at startup.
 * Null until then — module-level code (tests, imports evaluated before the
 * settings file is loaded) falls back to the defaults.
 */
let liveNetwork: (() => SettingsData['network']) | null = null;

/**
 * Point {@link networkSetting} at the running Settings instance. Called once from
 * the entry point; every later settings write is picked up automatically because
 * the reader hits the live object rather than a copy. A test that sets its own reader
 * passes `null` when it is done, so the next test file starts from the defaults again.
 */
export function useNetworkSettings(read: (() => SettingsData['network']) | null): void {
	liveNetwork = read;
}

/**
 * Current value of one `network.*` limit, read straight from settings on every
 * call. Consumers must not cache it in module state: a stale copy is exactly the
 * bug this replaces — a limit applied in one code path and silently forgotten in
 * another. Falls back to the built-in default before registration.
 */
export function networkSetting<K extends keyof SettingsData['network']>(key: K): SettingsData['network'][K] {
	return (liveNetwork?.() ?? DEFAULT_SETTINGS.network)[key];
}
