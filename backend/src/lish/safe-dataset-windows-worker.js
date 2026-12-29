// File asset for compiled builds: keep this worker self-contained and valid JavaScript.
import { dlopen, FFIType, ptr } from 'bun:ffi';
import { realpath } from 'node:fs/promises';
const READ_ATTRIBUTES = 0x80;
const SYNCHRONIZE = 0x100000;
const DELETE = 0x10000;
const OPEN_REPARSE_POINT = 0x200000;
const SYNCHRONOUS_IO_NONALERT = 0x20;
const SHARE_READ_WRITE = 3;
const SHARE_DELETE = 4;
const INVALID_HANDLE = 0xffffffffffffffffn;
function nativeLibraries() {
	return {
		kernel: dlopen('kernel32.dll', {
			CreateFileW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u64], returns: FFIType.u64 },
			CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
			GetLastError: { args: [], returns: FFIType.u32 },
			GetFileType: { args: [FFIType.u64], returns: FFIType.u32 },
			GetFileInformationByHandleEx: { args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
			GetFileInformationByHandle: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
			GetFinalPathNameByHandleW: { args: [FFIType.u64, FFIType.ptr, FFIType.u32, FFIType.u32], returns: FFIType.u32 },
			SetFileInformationByHandle: { args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
			SetFilePointerEx: { args: [FFIType.u64, FFIType.i64, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
			ReadFile: { args: [FFIType.u64, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
			WriteFile: { args: [FFIType.u64, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		}),
		nt: dlopen('ntdll.dll', {
			NtCreateFile: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
			RtlNtStatusToDosError: { args: [FFIType.i32], returns: FFIType.u32 },
		}),
	};
}
let libraries;
function native() {
	if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) throw new Error('Windows dataset handles require 64-bit Windows');
	return (libraries ??= nativeLibraries());
}
function fail(code, message) {
	throw Object.assign(new Error(message), { code });
}
function windowsError(operation, number = native().kernel.symbols.GetLastError()) {
	throw Object.assign(new Error(operation), { operation, number });
}
// ERROR_INVALID_FUNCTION, ERROR_NOT_SUPPORTED, ERROR_INVALID_PARAMETER: what FAT, exFAT and Samba
// shares answer for information classes they do not implement.
const UNSUPPORTED_INFO_CLASS = new Set([1, 50, 87]);
/** Read an extended information class; false when the filesystem does not implement it. */
function extendedInformation(handle, infoClass, buffer, operation) {
	const kernel = native().kernel.symbols;
	if (kernel.GetFileInformationByHandleEx(handle, infoClass, ptr(buffer), buffer.length)) return true;
	const number = kernel.GetLastError();
	if (!UNSUPPORTED_INFO_CLASS.has(number)) windowsError(operation, number);
	return false;
}
/** Whether the handle is the root directory of its volume or share. */
function isVolumeRoot(handle) {
	const kernel = native().kernel.symbols;
	// VOLUME_NAME_DOS is `\\?\D:\` for a drive root and `\\?\UNC\server\share` for a share root.
	let buffer = Buffer.alloc(1024);
	let length = kernel.GetFinalPathNameByHandleW(handle, ptr(buffer), buffer.length / 2, 0);
	if (length >= buffer.length / 2) {
		buffer = Buffer.alloc((length + 1) * 2);
		length = kernel.GetFinalPathNameByHandleW(handle, ptr(buffer), buffer.length / 2, 0);
	}
	if (length === 0 || length >= buffer.length / 2) windowsError('Read final path');
	const path = buffer.toString('utf16le', 0, length * 2);
	return /^\\\\\?\\[A-Za-z]:\\$/u.test(path) || /^\\\\\?\\UNC\\[^\\]+\\[^\\]+\\?$/iu.test(path);
}
/** BY_HANDLE_FILE_INFORMATION, which every filesystem and SMB server answers. */
function handleInformation(handle) {
	const info = Buffer.alloc(52);
	if (!native().kernel.symbols.GetFileInformationByHandle(handle, ptr(info))) windowsError('Read file information');
	return info;
}
function component(name) {
	if (!name || name === '.' || name === '..' || /[\x00-\x1f\\/:*?"<>|]/u.test(name) || /[. ]$/u.test(name) || /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])(?:\.|$)/iu.test(name)) {
		fail('LISH_UNSAFE_PATH', 'Unsafe dataset path component');
	}
	if (Buffer.byteLength(name, 'utf16le') > 65532) fail('LISH_UNSAFE_PATH', 'Dataset path component is too long');
}
function offset(value) {
	if (!Number.isSafeInteger(value) || value < 0) fail('EINVAL', 'Invalid dataset file offset');
}
class WindowsHandle {
	references = 1;
	closed = false;
	handle;
	parent;
	constructor(handle, parent) {
		this.handle = handle;
		this.parent = parent;
		if (parent) parent.references++;
	}
	value() {
		if (this.closed) fail('EBADF', 'Dataset handle is closed');
		return this.handle;
	}
	release() {
		if (--this.references !== 0) return;
		const result = native().kernel.symbols.CloseHandle(this.handle);
		this.parent?.release();
		if (!result) windowsError('CloseHandle');
	}
	async close() {
		if (this.closed) return;
		this.closed = true;
		this.release();
	}
	async stat() {
		const handle = this.value();
		const kernel = native().kernel.symbols;
		let legacy;
		const attributes = Buffer.alloc(8);
		const attributeBits = extendedInformation(handle, 9, attributes, 'Read file attributes') ? attributes.readUInt32LE(0) : (legacy ??= handleInformation(handle)).readUInt32LE(0);
		if (attributeBits & 0x400) fail('LISH_UNSAFE_PATH', 'Dataset child is a reparse point');
		if (kernel.GetFileType(handle) !== 1) fail('LISH_UNSAFE_PATH', 'Dataset object is not a disk file');
		const standard = Buffer.alloc(24);
		if (!kernel.GetFileInformationByHandleEx(handle, 1, ptr(standard), standard.length)) windowsError('Read file metadata');
		const identity = Buffer.alloc(24);
		if (!extendedInformation(handle, 18, identity, 'Read file identity')) {
			// Same FILE_ID_INFO layout: volume serial, then the 64-bit file index as the low half of the id.
			legacy ??= handleInformation(handle);
			identity.writeUInt32LE(legacy.readUInt32LE(28), 0);
			identity.writeUInt32LE(legacy.readUInt32LE(48), 8);
			identity.writeUInt32LE(legacy.readUInt32LE(44), 12);
		}
		// A zero file id would make unrelated objects look identical. FAT gives it to the volume
		// root directory alone, so it is accepted only there.
		if (identity.subarray(8).every(byte => byte === 0) && !(standard[21] && isVolumeRoot(handle))) fail('LISH_UNSAFE_PATH', 'Filesystem does not report file identity');
		const times = Buffer.alloc(40);
		if (!kernel.GetFileInformationByHandleEx(handle, 0, ptr(times), times.length)) windowsError('Read file timestamps');
		const size = standard.readBigInt64LE(8);
		if (size < 0n || size > BigInt(Number.MAX_SAFE_INTEGER)) fail('EFBIG', 'Dataset file is too large');
		return { identity: identity.toString('hex'), kind: standard[21] ? 'directory' : 'file', size: Number(size), links: standard.readUInt32LE(16), modified: times.readBigInt64LE(16).toString(), changed: times.readBigInt64LE(24).toString() };
	}
	async requireKind(kind) {
		try {
			if ((await this.stat()).kind !== kind) fail('LISH_UNSAFE_PATH', `Dataset object is not a ${kind}`);
		} catch (error) {
			await this.close();
			throw error;
		}
	}
}
class WindowsFile extends WindowsHandle {
	transfer(buffer, position, write) {
		offset(position);
		const handle = this.value();
		if (!buffer.byteLength) return 0;
		if (buffer.byteLength > 0xffffffff) fail('EINVAL', 'Dataset IO buffer is too large');
		const kernel = native().kernel.symbols;
		// Synchronous calls do not yield between moving the pointer and doing the IO.
		if (!kernel.SetFilePointerEx(handle, BigInt(position), null, 0)) windowsError('Set file position');
		const count = Buffer.alloc(4);
		const operation = write ? kernel.WriteFile : kernel.ReadFile;
		if (!operation(handle, ptr(buffer), buffer.byteLength, ptr(count), null)) windowsError(write ? 'Write file' : 'Read file');
		return count.readUInt32LE(0);
	}
	async read(buffer, position) {
		return this.transfer(buffer, position, false);
	}
	async write(buffer, position) {
		return this.transfer(buffer, position, true);
	}
	async truncate(size) {
		offset(size);
		const info = Buffer.alloc(8);
		info.writeBigInt64LE(BigInt(size));
		if (!native().kernel.symbols.SetFileInformationByHandle(this.value(), 6, ptr(info), info.length)) windowsError('Truncate file');
	}
	/** Remove the entry once its handles are closed. The handle has to be open for that. */
	discard() {
		const disposition = new Uint8Array([1]);
		if (!native().kernel.symbols.SetFileInformationByHandle(this.value(), 4, ptr(disposition), disposition.length)) windowsError('Delete dataset child');
	}
}
class WindowsDirectory extends WindowsHandle {
	openChild(name, access, create, directory, share = SHARE_READ_WRITE) {
		component(name);
		const nameBytes = Buffer.from(name, 'utf16le');
		const unicode = Buffer.alloc(16);
		unicode.writeUInt16LE(nameBytes.length, 0);
		unicode.writeUInt16LE(nameBytes.length, 2);
		unicode.writeBigUInt64LE(BigInt(ptr(nameBytes)), 8);
		const attributes = Buffer.alloc(48);
		attributes.writeUInt32LE(attributes.length, 0);
		attributes.writeBigUInt64LE(this.value(), 8);
		attributes.writeBigUInt64LE(BigInt(ptr(unicode)), 16);
		attributes.writeUInt32LE(0x40, 24); // OBJ_CASE_INSENSITIVE
		const output = Buffer.alloc(8);
		const io = Buffer.alloc(16);
		const { nt } = native();
		// Omit type flags when opening existing children so reparse points reach our check.
		const options = OPEN_REPARSE_POINT | SYNCHRONOUS_IO_NONALERT | (create ? (directory ? 1 : 0x40) : 0);
		const status = nt.symbols.NtCreateFile(ptr(output), access | READ_ATTRIBUTES | SYNCHRONIZE, ptr(attributes), ptr(io), null, 0x80, share, create ? 2 : 1, options, null, 0);
		if (status < 0) windowsError('Open dataset child', nt.symbols.RtlNtStatusToDosError(status));
		return output.readBigUInt64LE(0);
	}
	async openDirectory(name) {
		const child = new WindowsDirectory(this.openChild(name, 0x21, false, true), this);
		await child.requireKind('directory');
		return child;
	}
	async createDirectory(name) {
		const child = new WindowsDirectory(this.openChild(name, 0x21, true, true), this);
		await child.requireKind('directory');
		return child;
	}
	async openFile(name, mode) {
		const child = new WindowsFile(this.openChild(name, mode === 'read' ? 1 : 3, mode === 'create', false), this);
		await child.requireKind('file');
		return child;
	}
	/** Open an entry that is to be removed with `access`, once it is sure that it is the right one. */
	async hold(name, kind, expectedIdentity, guard, access, share = 0) {
		// A guarded delete refuses existing writers and new write opens through any hardlink.
		const child = new WindowsFile(this.openChild(name, access | (guard ? 1 : 0), false, kind === 'directory', share | (guard ? 1 : SHARE_READ_WRITE)), this);
		try {
			const info = await child.stat();
			if (info.kind !== kind || info.identity !== expectedIdentity) fail('LISH_UNSAFE_PATH', 'Dataset object was replaced before removal');
			if (guard) {
				if (info.size !== guard.size || info.modified !== guard.modified) fail('FS_FILE_CHANGED', 'Source file changed');
				const hash = new Bun.CryptoHasher('sha256');
				const buffer = new Uint8Array(256 * 1024);
				let position = 0;
				while (position < info.size) {
					const count = await child.read(buffer.subarray(0, Math.min(buffer.length, info.size - position)), position);
					if (!count) fail('FS_FILE_CHANGED', 'Source file changed');
					hash.update(buffer.subarray(0, count));
					position += count;
				}
				const after = await child.stat();
				if (hash.digest('hex') !== guard.checksum || after.size !== info.size || after.modified !== info.modified || after.changed !== info.changed) fail('FS_FILE_CHANGED', 'Source file changed');
			}
			return child;
		} catch (error) {
			await child.close();
			throw error;
		}
	}
	async remove(name, kind, expectedIdentity, guard) {
		const child = await this.hold(name, kind, expectedIdentity, guard, DELETE);
		try {
			child.discard();
		} finally {
			await child.close();
		}
	}
	async removeFile(name, expectedIdentity, guard) {
		await this.remove(name, 'file', expectedIdentity, guard);
	}
	async removeDirectory(name, expectedIdentity) {
		await this.remove(name, 'directory', expectedIdentity);
	}
}
async function openWindowsDatasetDirectory(path) {
	// realpath('D:\\') answers 'D:', and '\\\\?\\D:' would open the volume device, not its root directory.
	const resolved = (await realpath(path)).replace(/^([A-Za-z]:)$/u, '$1\\');
	const extended = resolved.startsWith('\\\\?\\') ? resolved : resolved.startsWith('\\\\') ? `\\\\?\\UNC\\${resolved.slice(2)}` : `\\\\?\\${resolved}`;
	const encoded = Buffer.from(`${extended}\0`, 'utf16le');
	// The explicitly selected root may resolve a link once; children never do.
	const handle = BigInt(native().kernel.symbols.CreateFileW(ptr(encoded), 0x21 | READ_ATTRIBUTES | SYNCHRONIZE, SHARE_READ_WRITE, null, 3, 0x02000000 | 0x00200000, 0n));
	if (handle === INVALID_HANDLE) windowsError('Open dataset root');
	const root = new WindowsDirectory(handle);
	await root.requireKind('directory');
	return root;
}

const handles = new Map();
let nextHandle = 1;
let queue = Promise.resolve();

function remember(handle) {
	const id = nextHandle++;
	handles.set(id, handle);
	return id;
}

async function dispatch(request) {
	if (request.operation === 'openRoot') return remember(await openWindowsDatasetDirectory(request.path));
	const handle = handles.get(request.handle);
	if (!handle) fail('EBADF', 'Dataset handle is closed');
	switch (request.operation) {
		case 'stat':
			return handle.stat();
		case 'openDirectory':
			return remember(await handle.openDirectory(request.name));
		case 'createDirectory':
			return remember(await handle.createDirectory(request.name));
		case 'openFile':
			return remember(await handle.openFile(request.name, request.mode));
		case 'read': {
			const bytes = new Uint8Array(request.length);
			const count = await handle.read(bytes, request.position);
			return bytes.subarray(0, count);
		}
		case 'write':
			return handle.write(request.bytes, request.position);
		case 'truncate':
			return handle.truncate(request.size);
		case 'removeFile':
			return handle.removeFile(request.name, request.identity, request.guard);
		case 'removeDirectory':
			return handle.removeDirectory(request.name, request.identity);
		case 'holdFile':
			// Others may open the file under its other names meanwhile, also to remove those: open for that, it would refuse them.
			return remember(await handle.hold(request.name, 'file', request.identity, request.guard, 1, SHARE_DELETE));
		case 'close':
			try {
				await handle.close();
			} finally {
				handles.delete(request.handle);
			}
			return;
		default:
			fail('EINVAL', 'Unknown dataset operation');
	}
}

// FIFO keeps the shared file position and handle lifetimes ordered, including close after IO.
self.onmessage = event => {
	const { id, request } = event.data;
	queue = queue.then(async () => {
		try {
			const value = await dispatch(request);
			self.postMessage({ id, value }, value instanceof Uint8Array ? [value.buffer] : []);
		} catch (error) {
			self.postMessage({ id, error: { message: error.message, code: error.code, operation: error.operation, number: error.number } });
		}
	});
};
