import { lstatSync, readFileSync, writeFileSync } from 'node:fs';

const UNKNOWN = '__TAURI_BUNDLE_TYPE_VAR_UNK';
const MARKERS = { deb: 'DEB', rpm: 'RPM', appimage: 'APP', nsis: 'NSS', msi: 'MSI' } as const;
type Format = keyof typeof MARKERS;

function markerPosition(data: Buffer): number {
	const at = data.indexOf(UNKNOWN);
	if (at === -1 || data.lastIndexOf(UNKNOWN) !== at) throw Error('Expected exactly one unpatched Tauri bundle type');
	return at + UNKNOWN.length - 3;
}

/** Mark a copy of the binary with its package format. The unmodified input also feeds pacman and portable ZIPs. */
export function label(data: Buffer, format: Format): Buffer {
	const copy = Buffer.from(data);
	copy.write(MARKERS[format], markerPosition(data), 'ascii');
	return copy;
}

/** Check that a packaged binary carries the mark of its format, so the updater downloads the same kind. */
export function verifyType(original: Buffer, packaged: Buffer, format: Format | 'portable'): void {
	// Rust can also embed all five string constants in bundle_type(). Check the original slot.
	const pos = markerPosition(original);
	const expected = format === 'portable' ? 'UNK' : MARKERS[format];
	if (packaged.toString('ascii', pos, pos + 3) !== expected) throw Error(`Expected ${expected} in packaged binary`);
}

/** Check the CPU type in the ELF or PE header. */
export function checkArch(data: Buffer, os: string, arch: string): void {
	if (!['x86_64', 'aarch64'].includes(arch)) throw Error(`Unexpected CPU: ${arch}`);
	if (os === 'linux') {
		if (data.readUInt32BE(0) === 0x7f454c46 && data[4] === 2 && data[5] === 1 && data.readUInt16LE(18) === (arch === 'x86_64' ? 62 : 183)) return;
	} else if (os === 'windows' && data.readUInt16LE(0) === 0x5a4d) {
		const pe = data.readUInt32LE(60);
		if (data.readUInt32LE(pe) === 0x4550 && data.readUInt16LE(pe + 4) === (arch === 'x86_64' ? 0x8664 : 0xaa64)) return;
	}
	throw Error(`Expected a ${os} ${arch} binary`);
}

if (import.meta.main) {
	const [os, arch, input, format, destination] = Bun.argv.slice(2);
	if (!input || !os || !arch) throw Error('Expected OS, architecture and path to Tauri binary');
	const data = readFileSync(input);
	checkArch(data, os, arch);
	if (!format) {
		markerPosition(data);
	} else {
		if (os !== 'linux' || !destination || (format !== 'deb' && format !== 'rpm' && format !== 'appimage')) throw Error('Invalid Linux bundle type or destination');
		const stat = lstatSync(destination);
		if (!stat.isFile() || stat.nlink !== 1 || stat.ino === lstatSync(input).ino || !readFileSync(destination).equals(data)) throw Error('Expected a private copy of the binary');
		writeFileSync(destination, label(data, format));
		verifyType(data, readFileSync(destination), format);
	}
}
