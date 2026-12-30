import { acquireMoveLease } from './dataset-move-lease.ts';
import { dlopen, FFIType, ptr, read } from 'bun:ffi';
import { close, constants, fchmod, fstat, fstatSync, ftruncate, read as readFile, write } from 'node:fs';
import { getSystemErrorName } from 'node:util';
import type { DatasetDirectoryHandle, DatasetEntryInfo, DatasetFileHandle, DatasetContentGuard } from './safe-dataset-types';

function failure(code: string, message: string): NodeJS.ErrnoException {
	return Object.assign(new Error(message), { code });
}

function component(name: string): Buffer {
	if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) throw failure('LISH_UNSAFE_PATH', 'Invalid dataset path component');
	return Buffer.from(`${name}\0`);
}

function loadNative() {
	if (process.platform !== 'linux' && process.platform !== 'darwin') throw failure('ENOTSUP', 'POSIX dataset access is unavailable');
	const library = process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6';
	const api = dlopen(library, {
		mkdirat: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
		linkat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
		unlinkat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
	});
	// Darwin's public openat is variadic: arm64 takes mode from the stack. The
	// fixed-argument syscall entry avoids passing mode with the wrong ABI.
	const openat = process.platform === 'darwin' ? dlopen(library, { __openat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.u32], returns: FFIType.i32 } }).symbols.__openat : dlopen(library, { openat: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.u32], returns: FFIType.i32 } }).symbols.openat;
	const errno = process.platform === 'darwin' ? dlopen(library, { __error: { args: [], returns: FFIType.ptr } }).symbols.__error : dlopen(library, { __errno_location: { args: [], returns: FFIType.ptr } }).symbols.__errno_location;
	return { api, openat, errno };
}

let native: ReturnType<typeof loadNative> | undefined;
function nativeApi(): ReturnType<typeof loadNative> {
	return (native ??= loadNative());
}

function syscall(result: number): number {
	if (result >= 0) return result;
	const address = nativeApi().errno();
	if (address === null) throw failure('EIO', 'Cannot read filesystem error');
	const code = getSystemErrorName(-read.i32(address));
	throw failure(code === 'ELOOP' || code === 'ENOTDIR' || code === 'EISDIR' ? 'LISH_UNSAFE_PATH' : code, `Dataset filesystem operation failed: ${code}`);
}

function openAt(fd: number, name: Buffer, flags: number): number {
	// Node does not expose O_CLOEXEC. These are the native Linux and Darwin flags.
	const cloexec = process.platform === 'darwin' ? 0x1000000 : 0x80000;
	return syscall(nativeApi().openat(fd, ptr(name), flags | cloexec | constants.O_NONBLOCK, 0o600));
}

function loadRenamer() {
	const signature = { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 } as const;
	try {
		return process.platform === 'darwin' ? dlopen('/usr/lib/libSystem.B.dylib', { renameatx_np: signature }).symbols.renameatx_np : dlopen('libc.so.6', { renameat2: signature }).symbols.renameat2;
	} catch {
		throw failure('LISH_UNSAFE_PATH', 'Atomic no-replace rename is unavailable');
	}
}

let renamer: ReturnType<typeof loadRenamer> | undefined;
function renameNoReplace(fromFd: number, from: Buffer, toFd: number, to: Buffer): void {
	// Darwin RENAME_EXCL and Linux RENAME_NOREPLACE both refuse an existing target.
	try {
		syscall((renamer ??= loadRenamer())(fromFd, ptr(from), toFd, ptr(to), process.platform === 'darwin' ? 0x4 : 0x1));
	} catch (error) {
		if (['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EINVAL'].includes((error as NodeJS.ErrnoException).code ?? '')) throw failure('LISH_UNSAFE_PATH', 'Atomic no-replace rename is unavailable');
		throw error;
	}
}

function directoryRemovalFlag(): number {
	return process.platform === 'darwin' ? 0x80 : 0x200;
}

/** Capture a name before checking it. Never unlink whatever later appears at the original name. */
async function removeCaptured(parent: number, name: Buffer, kind: 'file' | 'directory', expectedIdentity: string, guard?: DatasetContentGuard, confirm?: () => Promise<void>): Promise<void> {
	renamer ??= loadRenamer();
	const workspaceName = `.lish-remove-${crypto.randomUUID()}`;
	const workspace = component(workspaceName);
	const item = component('entry');
	syscall(nativeApi().api.symbols.mkdirat(parent, ptr(workspace), 0o700));
	let directory: number | undefined;
	let captured = false;
	try {
		directory = openAt(parent, workspace, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
		renameNoReplace(parent, name, directory, item);
		captured = true;
		const fd = openAt(directory, item, constants.O_RDONLY | constants.O_NOFOLLOW | (kind === 'directory' ? constants.O_DIRECTORY : 0));
		const file = new FileHandle(fd);
		let lease: ReturnType<typeof acquireMoveLease> | undefined;
		try {
			const info = await file.stat();
			if (info.kind !== kind || info.identity !== expectedIdentity) throw failure('LISH_UNSAFE_PATH', 'Dataset entry changed before removal');
			if (guard && (info.size !== guard.size || info.modified !== guard.modified)) throw failure('FS_FILE_CHANGED', 'Source file changed');
			// Content with another name outlives this one, and a lease would keep that name from being opened.
			const isLast = guard !== undefined && fstatSync(fd).nlink === 1;
			if (isLast) {
				if (process.platform === 'linux') lease = acquireMoveLease(fd);
				const hash = new Bun.CryptoHasher('sha256');
				const buffer = new Uint8Array(256 * 1024);
				let position = 0;
				while (position < info.size) {
					const count = await file.read(buffer.subarray(0, Math.min(buffer.length, info.size - position)), position);
					if (!count) throw failure('FS_FILE_CHANGED', 'Source file changed');
					hash.update(buffer.subarray(0, count));
					position += count;
				}
				if (hash.digest('hex') !== guard.checksum) throw failure('FS_FILE_CHANGED', 'Source file changed');
			}
			await confirm?.();
			// No await from this look to the removal, so that no other name can go in between.
			// Linux holds a lease here. macOS copy moves require other programs to leave the source unchanged.
			const final = fstatSync(fd, { bigint: true });
			if (isLast ? final.size !== BigInt(info.size) || final.mtimeNs.toString() !== info.modified || final.ctimeNs.toString() !== info.changed : guard && final.nlink === 1n) throw failure('FS_FILE_CHANGED', 'Source file changed');
			lease?.check();
			syscall(nativeApi().api.symbols.unlinkat(directory, ptr(item), kind === 'directory' ? directoryRemovalFlag() : 0));
			captured = false;
		} finally {
			lease?.close();
			await file.close();
		}
	} catch (error) {
		if (captured && directory !== undefined) {
			try {
				renameNoReplace(directory, item, parent, name);
				captured = false;
			} catch {
				// The private directory protects ordinary pathname races, not malicious code with the same UID.
				throw Object.assign(failure('LISH_UNSAFE_PATH', 'Removal stopped; captured data was preserved'), { retainedDirectory: workspaceName });
			}
		}
		throw error;
	} finally {
		if (directory !== undefined) await closeFd(directory);
		if (!captured) syscall(nativeApi().api.symbols.unlinkat(parent, ptr(workspace), directoryRemovalFlag()));
	}
}

function statFd(fd: number): Promise<DatasetEntryInfo> {
	return new Promise((resolve, reject) => {
		fstat(fd, { bigint: true }, (error, info) => {
			if (error) {
				reject(error);
				return;
			}
			if (info.size < 0n || info.size > BigInt(Number.MAX_SAFE_INTEGER)) {
				reject(failure('LISH_UNSAFE_PATH', 'Dataset entry size is outside the supported range'));
				return;
			}
			resolve({ identity: `${info.dev}:${info.ino}`, device: info.dev.toString(), kind: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other', size: Number(info.size), links: Number(info.nlink), modified: info.mtimeNs.toString(), changed: info.ctimeNs.toString() });
		});
	});
}

function closeFd(fd: number): Promise<void> {
	return new Promise((resolve, reject) => close(fd, error => (error ? reject(error) : resolve())));
}

class Descriptor {
	private readonly fd: number;
	private closing: Promise<void> | undefined;
	private readonly pending = new Set<Promise<unknown>>();
	constructor(fd: number) {
		this.fd = fd;
	}

	protected async use<T>(operation: (fd: number) => Promise<T>): Promise<T> {
		if (this.closing) throw failure('EBADF', 'Dataset handle is closed');
		const result = operation(this.fd);
		this.pending.add(result);
		try {
			return await result;
		} finally {
			this.pending.delete(result);
		}
	}

	stat(): Promise<DatasetEntryInfo> {
		return this.use(statFd);
	}

	close(): Promise<void> {
		return (this.closing ??= Promise.allSettled([...this.pending]).then(() => closeFd(this.fd)));
	}
}

function offset(value: number): void {
	if (!Number.isSafeInteger(value) || value < 0) throw failure('EINVAL', 'Invalid dataset file offset');
}

class FileHandle extends Descriptor implements DatasetFileHandle {
	read(buffer: Uint8Array, position: number): Promise<number> {
		offset(position);
		return this.use(fd => new Promise((resolve, reject) => readFile(fd, buffer, 0, buffer.byteLength, position, (error, count) => (error ? reject(error) : resolve(count)))));
	}

	write(buffer: Uint8Array, position: number): Promise<number> {
		offset(position);
		return this.use(fd => new Promise((resolve, reject) => write(fd, buffer, 0, buffer.byteLength, position, (error, count) => (error ? reject(error) : resolve(count)))));
	}

	truncate(size: number): Promise<void> {
		offset(size);
		return this.use(fd => new Promise((resolve, reject) => ftruncate(fd, size, error => (error ? reject(error) : resolve()))));
	}

	async copyPermissionsTo(target: DatasetFileHandle): Promise<void> {
		if (!(target instanceof FileHandle)) return;
		const mode = await this.use(fd => new Promise<number>((resolve, reject) => fstat(fd, (error, info) => (error ? reject(error) : resolve(info.mode & 0o777)))));
		// A disk that refuses them leaves the file with those it was made with, which its owner can read and write.
		await target.use(fd => new Promise<void>(resolve => fchmod(fd, mode, () => resolve())));
	}
}

async function checked<T extends Descriptor>(handle: T, kind: 'file' | 'directory'): Promise<T> {
	try {
		if ((await handle.stat()).kind !== kind) throw failure('LISH_UNSAFE_PATH', 'Unexpected dataset entry type');
		return handle;
	} catch (error) {
		await handle.close();
		throw error;
	}
}

class DirectoryHandle extends Descriptor implements DatasetDirectoryHandle {
	openDirectory(name: string): Promise<DatasetDirectoryHandle> {
		const path = component(name);
		return this.use(async fd => checked(new DirectoryHandle(openAt(fd, path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)), 'directory'));
	}

	createDirectory(name: string): Promise<DatasetDirectoryHandle> {
		const path = component(name);
		return this.use(async fd => {
			syscall(nativeApi().api.symbols.mkdirat(fd, ptr(path), 0o700));
			return checked(new DirectoryHandle(openAt(fd, path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)), 'directory');
		});
	}

	openFile(name: string, mode: 'read' | 'write' | 'create'): Promise<DatasetFileHandle> {
		const path = component(name);
		const flags = mode === 'read' ? constants.O_RDONLY : constants.O_RDWR | (mode === 'create' ? constants.O_CREAT | constants.O_EXCL : 0);
		return this.use(async fd => checked(new FileHandle(openAt(fd, path, flags | constants.O_NOFOLLOW)), 'file'));
	}

	linkFileTo(name: string, destination: DatasetDirectoryHandle, expectedIdentity: string): Promise<void> {
		if (!(destination instanceof DirectoryHandle)) return Promise.reject(failure('EXDEV', 'Different dataset adapters'));
		const path = component(name);
		return this.use(parent =>
			destination.use(async target => {
				try {
					syscall(nativeApi().api.symbols.linkat(parent, ptr(path), target, ptr(path), 0));
				} catch (error) {
					if (['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw failure('FS_MOVE_UNSUPPORTED', 'The filesystem cannot preserve the source object');
					throw error;
				}
				const file = await checked(new FileHandle(openAt(target, path, constants.O_RDONLY | constants.O_NOFOLLOW)), 'file');
				try {
					if ((await file.stat()).identity !== expectedIdentity) throw failure('LISH_UNSAFE_PATH', 'Linked source was replaced');
				} finally {
					await file.close();
				}
			})
		);
	}

	checkFileForCopyMove(name: string, expectedIdentity: string): Promise<void> {
		const path = component(name);
		return this.use(async parent => {
			const fd = openAt(parent, path, constants.O_RDONLY | constants.O_NOFOLLOW);
			try {
				const info = await statFd(fd);
				if (info.kind !== 'file' || info.identity !== expectedIdentity) throw failure('LISH_UNSAFE_PATH', 'Source file was replaced');
				if (process.platform === 'linux') {
					const lease = acquireMoveLease(fd);
					lease.close();
				}
			} finally {
				await closeFd(fd);
			}
		});
	}

	replaceFile(name: string, by: string, expectedIdentity: string): Promise<void> {
		const path = component(name);
		const replacement = component(by);
		return this.use(async parent => {
			renamer ??= loadRenamer();
			const fd = openAt(parent, path, constants.O_RDONLY | constants.O_NOFOLLOW);
			try {
				// No await from this look to the rename, so that no other file can take the name in between.
				const info = fstatSync(fd, { bigint: true });
				if (`${info.dev}:${info.ino}` !== expectedIdentity) throw failure('LISH_UNSAFE_PATH', 'Dataset file was replaced');
				syscall(renamer(parent, ptr(replacement), parent, ptr(path), 0));
			} finally {
				await closeFd(fd);
			}
		});
	}

	removeFile(name: string, expectedIdentity: string, guard?: DatasetContentGuard, confirm?: () => Promise<void>): Promise<void> {
		const path = component(name);
		return this.use(fd => removeCaptured(fd, path, 'file', expectedIdentity, guard, confirm));
	}

	removeDirectory(name: string, expectedIdentity: string): Promise<void> {
		const path = component(name);
		return this.use(fd => removeCaptured(fd, path, 'directory', expectedIdentity));
	}
}

/** Only the explicitly selected root may resolve through a link. Children use held directory descriptors. */
export async function openPosixDatasetDirectory(path: string): Promise<DatasetDirectoryHandle> {
	if (!path || path.includes('\0')) throw failure('LISH_UNSAFE_PATH', 'Invalid dataset root');
	const fd = openAt(process.platform === 'darwin' ? -2 : -100, Buffer.from(`${path}\0`), constants.O_RDONLY | constants.O_DIRECTORY);
	return checked(new DirectoryHandle(fd), 'directory');
}
