import { FFIType, ptr } from 'bun:ffi';
import { join } from 'node:path';
import { loadSystemLibrary } from '../library.ts';

const FILE_WRITE_DATA = 0x0002;
const FILE_READ_ATTRIBUTES = 0x0080;
const FILE_SHARE_ALL = 0x0007; // read | write | delete: the allocator holds the file open while this runs
const OPEN_EXISTING = 3;
// A link in place of the file is opened itself, never followed: the flag must not land elsewhere.
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
const FSCTL_SET_SPARSE = 0x000900c4;
const FILE_ATTRIBUTE_SPARSE_FILE = 0x200;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const INVALID_FILE_ATTRIBUTES = 0xffffffff;
// The handle is a pointer-sized integer; -1 is the failure value of CreateFileW.
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn;

function kernel32() {
	return loadSystemLibrary('kernel32.dll', {
		CreateFileW: { args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u64], returns: FFIType.u64 },
		DeviceIoControl: { args: [FFIType.u64, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		GetFileAttributesW: { args: [FFIType.ptr], returns: FFIType.u32 },
		CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
	} as const);
}

const wide = (value: string): Buffer => Buffer.from(`${value}\0`, 'utf16le');

/**
 * Mark a file of a dataset as sparse, so that extending it reserves no blocks. NTFS keeps a plain
 * file's unwritten part as real zeros: the first write far into a large new file would otherwise
 * fill everything before it. Call it while the file is still empty.
 *
 * Returns false where the filesystem has no sparse files (FAT, exFAT) or the file is a link; the
 * file then simply stays an ordinary one.
 */
export function markSparseFile(datasetDirectory: string, filePath: string): boolean {
	const kernel = kernel32();
	try {
		const name = wide(join(datasetDirectory, filePath));
		const attributes = kernel.symbols.GetFileAttributesW(ptr(name));
		if (attributes === INVALID_FILE_ATTRIBUTES || (attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) return false;
		const handle = kernel.symbols.CreateFileW(ptr(name), FILE_WRITE_DATA | FILE_READ_ATTRIBUTES, FILE_SHARE_ALL, null, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, 0n);
		if (handle === INVALID_HANDLE_VALUE) return false;
		try {
			const returned = new Uint32Array(1);
			return kernel.symbols.DeviceIoControl(handle, FSCTL_SET_SPARSE, null, 0, null, 0, ptr(returned), null) !== 0;
		} finally {
			kernel.symbols.CloseHandle(handle);
		}
	} finally {
		kernel.close();
	}
}

/** Whether the filesystem holds a file as sparse. */
export function isSparseFile(path: string): boolean {
	const kernel = kernel32();
	try {
		const attributes = kernel.symbols.GetFileAttributesW(ptr(wide(path)));
		return attributes !== INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_SPARSE_FILE) !== 0;
	} finally {
		kernel.close();
	}
}
