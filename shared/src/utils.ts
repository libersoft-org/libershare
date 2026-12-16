import { CodedError, ErrorCodes } from './errors.ts';
import type { ConnectionStatus, NetCapabilities, NetInterfaceInfo, NetIPv4Baseline, NetworkStateInfo } from './index.ts';

export function formatBytes(bytes: number, decimals: number = 2): string {
	if (bytes === 0) return '0 Bytes';
	const k = 1024;
	const dm = decimals < 0 ? 0 : decimals;
	const sizes = ['B', 'kB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'];
	const i = Math.floor(Math.log(bytes) / Math.log(k));
	return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

export function parseBytes(value: string | number): number {
	if (typeof value === 'number') return value;
	const match = value
		.trim()
		.toUpperCase()
		.match(/^(\d+(?:\.\d+)?)\s*([KMGTPEZY])?B?$/);
	if (!match) throw new CodedError(ErrorCodes.INVALID_SIZE_FORMAT);
	const [, num, suffix] = match;
	if (!suffix) return Math.floor(parseFloat(num!));
	const sizes = ['', 'K', 'M', 'G', 'T', 'P', 'E', 'Z', 'Y'];
	const i = sizes.indexOf(suffix);
	return Math.floor(parseFloat(num!) * Math.pow(1024, i));
}

/**
 * Wrap the handler of a progress event. The backend sends progress events that come close
 * together in one message, as an array, so a handler takes one event or several.
 */
export function eachProgress<T>(handler: (event: T) => void): (events: T | T[]) => void {
	return events => {
		for (const event of Array.isArray(events) ? events : [events]) handler(event);
	};
}

/**
 * Project the primary interface of a network state into the footer widget's shape.
 *
 * Every field is copied from what the OS reported — nothing is synthesized. When
 * the medium or the carrier state is not knowable (first read not settled yet, a
 * platform that only exposes addresses, a tunnel/bridge as primary) the result is
 * `unknown` so the widget can say so instead of inventing a signal percentage.
 */
export function deriveConnectionStatus(state: NetworkStateInfo): ConnectionStatus {
	const blank = { connected: false, signal: null, ssid: null, interfaceName: null } as const;
	if (!state.known) return { kind: 'unknown', ...blank };
	const primary = state.interfaces.find(i => i.id === state.primaryID);
	// A platform that only reports addresses cannot tell us there is no default
	// route — it never had routes to report. Saying "disconnected" there would be
	// exactly the fabrication this projection exists to prevent.
	if (state.detail === 'addressesOnly') return { kind: 'unknown', ...blank, interfaceName: primary?.name ?? null };
	if (!primary) return { kind: 'none', ...blank };
	const interfaceName = primary.name;
	if (primary.medium === 'wireless') {
		const wifi = primary.wifi;
		// A soft/hard-killed radio is a state the OS genuinely reports and is not
		// the same as "associated with nothing" — the widget labels it separately.
		if (wifi?.radio === 'off') return { kind: 'wifiOff', ...blank, interfaceName };
		if (primary.link === 'unknown') return { kind: 'unknown', ...blank, interfaceName };
		const connected = primary.link === 'up';
		return { kind: 'wifi', connected, signal: connected ? (wifi?.signal ?? null) : null, ssid: connected ? (wifi?.ssid ?? null) : null, interfaceName };
	}
	if (primary.link === 'unknown' || primary.medium === 'other') return { kind: 'unknown', ...blank, connected: primary.link === 'up', interfaceName };
	return { kind: 'wired', ...blank, connected: primary.link === 'up', interfaceName };
}

/**
 * True when an interface is worth offering the user as a primary pick.
 *
 * Real hardware always qualifies. A virtual device only qualifies once it either
 * carries the default route or holds an address the host can actually be reached
 * on — a link-local one (IPv6 fe80::/10, IPv4 APIPA) means the interface never
 * got a real address. Without that distinction a container host drowns the
 * picker: on a Docker node 111 of 137 interfaces are `veth*` pairs whose only
 * address is fe80::, and the two the user might actually choose are lost in them.
 */
export function isSelectableInterface(iface: NetInterfaceInfo): boolean {
	if (iface.medium !== 'other' || iface.defaultRoute) return true;
	return iface.addresses.some(a => !isIPv6LinkLocal(a.address) && !a.address.startsWith('169.254.'));
}

/** True for the IPv6 link-local block fe80::/10. */
function isIPv6LinkLocal(value: string): boolean {
	const first = value.split(':', 1)[0];
	if (!first || !/^[0-9a-f]{1,4}$/i.test(first)) return false;
	const group = parseInt(first, 16);
	return group >= 0xfe80 && group <= 0xfebf;
}

/** True for a dotted-quad IPv4 literal: four octets, 0-255, no leading zeros. */
export function isIPv4(value: string): boolean {
	const parts = value.split('.');
	if (parts.length !== 4) return false;
	return parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

/** True for an IPv6 literal without a zone/scope suffix. */
export function isIPv6(value: string): boolean {
	// URL is a convenient standards-compliant IPv6 parser, but it must never be
	// allowed to reinterpret trailing input as a path, query, or credentials.
	// DNS values reach an elevated PowerShell writer on Windows, so accept only
	// characters that can occur in an IPv6 literal before asking URL to parse it.
	if (!value.includes(':') || !/^[0-9a-f:.]+$/i.test(value)) return false;
	try {
		const parsed = new URL(`http://[${value}]/`);
		return parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']') && parsed.host === parsed.hostname && parsed.pathname === '/' && parsed.search === '' && parsed.hash === '';
	} catch {
		return false;
	}
}

/** True for an ISO 8601 date, or date and time with an optional offset, that names a real moment. */
export function isISODate(value: string): boolean {
	// shortcut: a day past the month's end (02-30) rolls over in Date.parse and passes; check the calendar if that ever matters.
	return /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(value) && !Number.isNaN(Date.parse(value));
}

export const MAX_DNS_SERVERS = 16;
export const MAX_DNS_LIST_BYTES = 1024;

/** The IPv4 facts of one interface, in the shape the edit form is seeded from. */
export function ipv4BaselineOf(iface: NetInterfaceInfo): NetIPv4Baseline {
	const ipv4 = iface.addresses.find(address => address.family === 'ipv4');
	return { mode: iface.ipv4Mode, address: ipv4?.address ?? null, prefixLength: ipv4?.prefixLength ?? null, gateway: iface.gateway ?? null, dns: [...iface.dns] };
}

/** True when two baselines describe the same IPv4 configuration. Tolerates a malformed value from the wire. */
export function sameIPv4Baseline(left: NetIPv4Baseline, right: unknown): boolean {
	if (!right || typeof right !== 'object' || Array.isArray(right)) return false;
	const other = right as Partial<NetIPv4Baseline>;
	if (!Array.isArray(other.dns) || other.dns.length !== left.dns.length) return false;
	return other.mode === left.mode && other.address === left.address && other.prefixLength === left.prefixLength && other.gateway === left.gateway && other.dns.every((server, index) => server === left.dns[index]);
}

/**
 * One spelling for one resolver address.
 *
 * An IPv6 literal can be written many ways; the operating system reports it
 * back in one (compressed, lowercase). Comparing what was requested with what
 * was applied only works when both sides use that same spelling, so every list
 * is canonicalised before it is deduplicated, stored, written or verified.
 */
export function canonicalDnsServer(server: string): string {
	if (!isIPv6(server)) return server;
	const canonical = new URL(`http://[${server}]/`).hostname.slice(1, -1);
	// URL turns an IPv4-mapped tail into hex; operating systems print it dotted.
	const mapped = server.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
	return mapped && canonical.startsWith('::ffff:') ? `::ffff:${mapped[1]}` : canonical;
}

export function normalizeDnsServers(servers: readonly string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const server of servers) {
		const canonical = canonicalDnsServer(server);
		if (seen.has(canonical)) continue;
		seen.add(canonical);
		result.push(canonical);
	}
	return result;
}

function ipv4Number(value: string): number {
	return value.split('.').reduce((result, part) => ((result << 8) | Number(part)) >>> 0, 0);
}

function isUsableInterfaceAddress(value: string, prefixLength: number): boolean {
	if (!isIPv4(value)) return false;
	const first = Number(value.split('.')[0]);
	if (first === 0 || first === 127 || first >= 224) return false;
	if (prefixLength >= 31) return true;
	const hostMask = 0xffffffff >>> prefixLength;
	const host = ipv4Number(value) & hostMask;
	return host !== 0 && host !== hostMask;
}

function sameIPv4Subnet(left: string, right: string, prefixLength: number): boolean {
	const mask = prefixLength === 32 ? 0xffffffff : (0xffffffff << (32 - prefixLength)) >>> 0;
	return (ipv4Number(left) & mask) === (ipv4Number(right) & mask);
}

/**
 * Validate a desired IPv4 configuration. Returns the name of the offending field,
 * or null when the whole config is usable.
 *
 * The strictness here is a security boundary rather than politeness: on Windows
 * these values are interpolated into a PowerShell script, so anything that is not
 * a plain IPv4 literal or a small integer must never get that far. Callers on
 * every platform validate before touching a child process.
 */
export function validateIPv4Config(value: unknown, capabilities?: Pick<NetCapabilities, 'staticGatewayRequired'>): string | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return 'mode';
	const config = value as { mode?: unknown; dns?: unknown; address?: unknown; prefixLength?: unknown; gateway?: unknown };
	if (config.mode !== 'dhcp' && config.mode !== 'static') return 'mode';
	if (config.dns !== undefined && !Array.isArray(config.dns)) return 'dns';
	for (const server of config.dns ?? []) if (typeof server !== 'string' || (!isIPv4(server) && !isIPv6(server))) return 'dns';
	const dns = normalizeDnsServers((config.dns ?? []) as string[]);
	if (dns.length > MAX_DNS_SERVERS || new TextEncoder().encode(dns.join(',')).byteLength > MAX_DNS_LIST_BYTES) return 'dns';
	if (config.mode === 'dhcp') return null;
	if (typeof config.address !== 'string' || !isIPv4(config.address)) return 'address';
	if (!Number.isInteger(config.prefixLength) || (config.prefixLength as number) < 1 || (config.prefixLength as number) > 32) return 'prefixLength';
	if (!isUsableInterfaceAddress(config.address, config.prefixLength as number)) return 'address';
	// An interface on an isolated segment legitimately has no gateway, so only a
	// present-but-malformed value is an error.
	if (config.gateway !== undefined && (typeof config.gateway !== 'string' || (config.gateway !== '' && !isIPv4(config.gateway)))) return 'gateway';
	if (config.gateway && (!isUsableInterfaceAddress(config.gateway, config.prefixLength as number) || config.gateway === config.address || !sameIPv4Subnet(config.address, config.gateway, config.prefixLength as number))) return 'gateway';
	if (capabilities?.staticGatewayRequired && !config.gateway) return 'gateway';
	return null;
}

/**
 * A key the network's own security can carry.
 *
 * The rule is not the same for both WPA generations, and measured against
 * NetworkManager 1.52: a WPA-PSK key is 8 to 63 bytes, or exactly 64 hexadecimal
 * digits of the pre-shared key itself — it counts bytes, so a four-character
 * accented passphrase passes as eight. WPA3 replaces that with SAE, which
 * derives from the password rather than hashing it to a fixed-length key and so
 * accepts any length; holding a WPA3 network to the PSK rule would refuse a
 * short password that works.
 *
 * Only networks this app offers to join reach here — open ones take no key, and
 * anything but WPA personal is refused earlier. The check exists so a key that
 * cannot work is named as such, instead of arriving as a generic activation
 * failure that says nothing about what to type instead.
 */
export function isValidWifiKey(security: string, password: string): boolean {
	if (/WPA3|SAE/i.test(security)) return password.length > 0;
	const bytes = new TextEncoder().encode(password).byteLength;
	return /^[0-9a-f]{64}$/i.test(password) || (bytes >= 8 && bytes <= 63);
}

/**
 * Whether one scanned row names a target a join can resolve on its own.
 *
 * One name can belong to two networks that are not the same network, and a scan
 * reports both. An access point of its own settles which is meant; without one,
 * and with a second row of the same name, nothing does. Shared so the screen
 * offers exactly what the join will accept — a row that looked available and was
 * then refused after the user had already typed the password is worse than a row
 * that says up front it cannot be told apart.
 */
export function isUnambiguousWifiTarget(networks: readonly { ssid: string; bssid: string | null }[], row: { ssid: string; bssid: string | null }): boolean {
	if (row.bssid !== null) return true;
	return networks.filter(item => item.ssid === row.ssid).length === 1;
}

/**
 * True when a Wi-Fi credential is a raw 256-bit pre-shared key rather than a
 * passphrase: exactly 64 hexadecimal digits.
 *
 * The distinction is not cosmetic. A Windows WLAN profile has to declare which
 * of the two it carries - `<keyType>networkKey</keyType>` for this form and
 * `passPhrase` for the other - and a raw key announced as a passphrase is hashed
 * a second time, so the profile is written, accepted, and then never
 * authenticates.
 */
export function isWifiHexKey(key: unknown): boolean {
	return typeof key === 'string' && /^[0-9a-f]{64}$/i.test(key);
}

/**
 * The most bytes a DECODED SSID can occupy.
 *
 * An SSID is at most 32 octets on the air, but it is a byte sequence and need not
 * be UTF-8 - a scanner decodes each undecodable octet to U+FFFD, which is three
 * bytes. The decoded form of a legitimate 32-octet name therefore reaches 96, and
 * measuring it against 32 refused networks the scan had just listed.
 */
const MAX_SSID_TEXT_BYTES = 96;

/**
 * True for an SSID this app will carry across the wire.
 *
 * A bound and a NUL check, and deliberately nothing more. The name arriving here
 * has already been through a lossy decode, so its byte length is no longer the
 * SSID's; the 32-octet rule belongs where the actual bytes are, and every join
 * has to match this name against a fresh scan anyway, which is the real proof
 * that the network exists. Platform rules stay on their platform: the characters
 * a Windows profile document cannot carry are refused by the Windows writer, not
 * here, where the same name is legal for NetworkManager.
 */
export function isValidSSID(ssid: unknown): ssid is string {
	if (typeof ssid !== 'string' || ssid.includes('\0')) return false;
	const bytes = new TextEncoder().encode(ssid).length;
	return bytes >= 1 && bytes <= MAX_SSID_TEXT_BYTES;
}

/**
 * Strip characters a file name may not contain and normalise whitespace.
 *
 * The control range goes too: a NUL truncates the path at the system-call
 * boundary, so a name containing one can address a different file than the one
 * it appears to name, and the rest of C0 makes for names that cannot be typed,
 * listed or deleted through ordinary tools.
 */
export function sanitizeFilename(filename: string): string {
	return filename
		.replace(/[<>:"/\\|?*]/g, '')
		.replace(/\p{Cc}/gu, '')
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * Keep at most `maxBytes` UTF-8 bytes from the end of `value`, never splitting a
 * character. Byte length is what a filesystem limits — the usual cap is 255
 * bytes per path component — while `String.length` counts UTF-16 units, so a
 * hundred emoji or CJK characters measure as well within a hundred-character
 * budget and still overflow the real one several times over.
 */
export function truncateUTF8End(value: string, maxBytes: number): string {
	const bytes = new TextEncoder().encode(value);
	if (bytes.byteLength <= maxBytes) return value;
	let start = bytes.byteLength - maxBytes;
	// Walk forward off any continuation byte, so the slice begins on a character.
	while (start < bytes.byteLength && (bytes[start]! & 0xc0) === 0x80) start++;
	return new TextDecoder().decode(bytes.subarray(start));
}
