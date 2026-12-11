import { NativeWorkerChannel, NativeWorkerFailure } from '../native/worker-host.ts';
import { displayEnvironment } from '../native/linux/gio.ts';
import { readdir, stat, lstat, access, unlink, mkdir as fsMkdirNode, rename as fsRenameNode } from 'fs/promises';
import { type Dirent } from 'fs';
import { join, sep, dirname, resolve } from 'path';
import { homedir, platform } from 'os';
import { Utils } from '../utils.ts';
import { CodedError, ErrorCodes, type ErrorCode, type FsInfo, type FsEntry, type FsListResult, type IPathExistsResult, type SuccessResponse, type CompressionAlgorithm } from '@shared';
import { isContainer } from '../container.ts';
const assert = Utils.assertParams;
const isWindows = platform() === 'win32';
const nativeOpenWorker = new NativeWorkerChannel('read');

// Map Node.js errno codes → CodedError codes for the frontend.
const ERRNO_MAP: Record<string, ErrorCode> = {
	ENOENT: ErrorCodes.FS_NOT_FOUND,
	EACCES: ErrorCodes.FS_ACCESS_DENIED,
	EPERM: ErrorCodes.FS_NOT_PERMITTED,
	EEXIST: ErrorCodes.FS_ALREADY_EXISTS,
	ENOTEMPTY: ErrorCodes.FS_NOT_EMPTY,
	EISDIR: ErrorCodes.FS_IS_DIRECTORY,
	ENOTDIR: ErrorCodes.FS_NOT_DIRECTORY,
	EBUSY: ErrorCodes.FS_BUSY,
	ENOSPC: ErrorCodes.FS_NO_SPACE,
	EROFS: ErrorCodes.FS_READ_ONLY,
	ENAMETOOLONG: ErrorCodes.FS_NAME_TOO_LONG,
	EMFILE: ErrorCodes.FS_TOO_MANY_OPEN,
	ENFILE: ErrorCodes.FS_TOO_MANY_OPEN,
	EINVAL: ErrorCodes.FS_INVALID,
	EXDEV: ErrorCodes.FS_CROSS_DEVICE,
	ENOTSUP: ErrorCodes.FS_NOT_SUPPORTED,
	EOPNOTSUPP: ErrorCodes.FS_NOT_SUPPORTED,
	EIO: ErrorCodes.FS_IO,
	ELOOP: ErrorCodes.FS_TOO_MANY_LINKS,
	EFBIG: ErrorCodes.FS_FILE_TOO_LARGE,
	ETIMEDOUT: ErrorCodes.FS_TIMEOUT,
};

function wrapFsError(err: any, path?: string): CodedError {
	if (err instanceof CodedError) return err;
	const errno: string | undefined = err?.code;
	const code: ErrorCode = (errno && ERRNO_MAP[errno]) || ErrorCodes.FS_ERROR;
	const detail = path ? `${errno ?? 'error'}: ${path}` : (err?.message ?? String(err));
	return new CodedError(code, detail);
}

/** Re-indent a JSON document with tabs; non-JSON content is returned untouched. */
function prettyPrintJSON(content: string): string {
	try {
		return JSON.stringify(JSON.parse(content), null, '\t');
	} catch {
		return content;
	}
}

async function fsCall<T>(path: string | undefined, fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (err: any) {
		throw wrapFsError(err, path);
	}
}

async function getWindowsDrives(): Promise<FsEntry[]> {
	const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
	const results = await Promise.allSettled([...letters].map(letter => access(`${letter}:\\`).then(() => letter)));
	return results.filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled').map(r => ({ name: `${r.value}:`, path: `${r.value}:\\`, type: 'drive' as const }));
}

interface FsHandlers {
	info: (p: any, client?: any) => Promise<FsInfo>;
	list: (p: { path?: string; requestID?: string }, client?: any) => Promise<FsListResult>;
	readText: (p: { path: string }) => Promise<{ content: string }>;
	readCompressed: (p: { path: string; algorithm?: CompressionAlgorithm; prettyJSON?: boolean }) => Promise<{ content: string }>;
	delete: (p: { path: string }) => Promise<void>;
	mkdir: (p: { path: string }) => Promise<void>;
	open: (p: { path: string }) => Promise<void>;
	rename: (p: { path: string; newName: string }) => Promise<void>;
	exists: (p: { path: string }) => Promise<IPathExistsResult>;
	writeText: (p: { path: string; content: string }) => Promise<SuccessResponse>;
	writeCompressed: (p: { path: string; content: string; algorithm?: CompressionAlgorithm }) => Promise<SuccessResponse>;
}

/**
 * Entries of one listing statted at a time. One by one, a folder of 100 000 entries took about 3 s
 * on Windows; this many at once took about 0.3 s.
 */
export const LIST_STAT_PARALLEL = 64;
/** A listing this long reports how far it got; a shorter one is done before a report would show. */
export const LIST_PROGRESS_MIN_ENTRIES = 2000;
/** Least time between two progress reports of one listing. */
export const LIST_PROGRESS_INTERVAL_MS = 150;
/** What a client may name its listing with; it only comes back to that client in the progress reports. */
const LIST_REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Progress of one `fs.list`: `done` of `total` entries statted, for the request the client named `requestID`. */
export interface FsListProgress {
	requestID: string;
	done: number;
	total: number;
}

/** Every path a browse can start from. On Windows that means probing drive letters, which touches the disk. */
async function listRootPaths(): Promise<string[]> {
	return isWindows ? (await getWindowsDrives()).map(d => d.path) : ['/'];
}

export function initFsHandlers(containerCheck: () => Promise<boolean> = isContainer, listRoots: () => Promise<string[]> = listRootPaths, emit?: (client: any, event: string, data: FsListProgress) => void): FsHandlers {
	async function info(_p: any, client?: any): Promise<FsInfo> {
		const plat = platform();
		const roots = await listRoots();
		const isLocal = client?.data?.isLocalClient ?? false;
		const inContainer = await containerCheck();
		return {
			platform: plat === 'win32' ? 'windows' : plat === 'darwin' ? 'darwin' : 'linux',
			separator: sep,
			home: homedir(),
			roots,
			localFilesystem: localFilesystemAvailable(isLocal, inContainer),
		};
	}

	/** One directory entry with the size and time of what it points to; a link that leads nowhere is marked broken. */
	async function describeEntry(path: string, dirent: Dirent): Promise<any> {
		const entryPath = join(path, dirent.name);
		// Symlinks and Windows junctions report isDirectory() === false; their type comes from the stat below, which follows the link.
		const isLink = dirent.isSymbolicLink();
		const entry: any = {
			name: dirent.name,
			path: entryPath,
			type: dirent.isDirectory() ? 'directory' : 'file',
			hidden: dirent.name.startsWith('.'),
		};
		if (isLink) entry.link = true;
		try {
			const stats = await stat(entryPath);
			if (isLink && stats.isDirectory()) entry.type = 'directory';
			entry.size = stats.size;
			entry.modified = stats.mtime.toISOString();
		} catch {
			if (isLink) entry.broken = true;
		}
		return entry;
	}

	async function list(p: { path?: string; requestID?: string }, client?: any): Promise<FsListResult> {
		let path = p.path;
		if (!path || path === '') {
			if (isWindows) return { path: '', entries: await getWindowsDrives() };
			else path = '/';
		}
		// Windows: bare drive letter (e.g. "C:") needs trailing backslash for readdir
		if (isWindows && /^[A-Z]:$/i.test(path)) path += '\\';
		let dirents: Dirent[];
		try {
			dirents = await readdir(path, { withFileTypes: true });
		} catch (err: any) {
			// Permission errors on listing are returned as a soft error in the result so the UI can show an inline notice.
			if (err?.code === 'EPERM' || err?.code === 'EACCES') return { path, entries: [], error: `Permission denied: ${path}` };
			throw wrapFsError(err, path);
		}
		const entries: any[] = new Array(dirents.length);
		const requestID = typeof p.requestID === 'string' && LIST_REQUEST_ID.test(p.requestID) ? p.requestID : undefined;
		const reports = emit && client && requestID !== undefined && dirents.length >= LIST_PROGRESS_MIN_ENTRIES;
		let next = 0;
		let done = 0;
		let reported = 0;
		const listedPath = path;
		await Promise.all(
			Array.from({ length: Math.min(LIST_STAT_PARALLEL, dirents.length) }, async () => {
				while (next < dirents.length) {
					const index = next++;
					entries[index] = await describeEntry(listedPath, dirents[index]!);
					done++;
					if (reports && Date.now() - reported >= LIST_PROGRESS_INTERVAL_MS) {
						reported = Date.now();
						emit!(client, 'fs.list:progress', { requestID: requestID!, done, total: dirents.length });
					}
				}
			})
		);
		if (reports) emit!(client, 'fs.list:progress', { requestID: requestID!, done, total: dirents.length });
		entries.sort((a: any, b: any) => {
			if (a.type === 'directory' && b.type !== 'directory') return -1;
			if (a.type !== 'directory' && b.type === 'directory') return 1;
			return a.name.localeCompare(b.name);
		});
		return { path, entries };
	}

	async function readText(p: { path: string }): Promise<{ content: string }> {
		assert(p, ['path']);
		return fsCall(p.path, async () => {
			const file = Bun.file(p.path);
			return { content: await file.text() };
		});
	}

	/**
	 * Read a file, decompressing it when the path (or the explicit `algorithm`)
	 * says it is compressed. With `prettyJSON` the JSON body is re-indented,
	 * so the frontend never has to parse or re-serialise it for display.
	 */
	async function readCompressed(p: { path: string; algorithm?: CompressionAlgorithm; prettyJSON?: boolean }): Promise<{ content: string }> {
		assert(p, ['path']);
		return fsCall(p.path, async () => {
			const content = await Utils.readFileCompressed(p.path, p.algorithm);
			return { content: p.prettyJSON ? prettyPrintJSON(content) : content };
		});
	}

	async function del(p: { path: string }): Promise<void> {
		assert(p, ['path']);
		return fsCall(p.path, async () => {
			const stats = await lstat(p.path);
			if (stats.isDirectory()) {
				const { rm } = await import('fs/promises');
				await rm(p.path, { recursive: true });
			} else await unlink(p.path);
		});
	}

	async function mkdirFn(p: { path: string }): Promise<void> {
		assert(p, ['path']);
		return fsCall(p.path, () => fsMkdirNode(p.path, { recursive: true }).then(() => undefined));
	}

	async function open(p: { path: string }): Promise<void> {
		assert(p, ['path']);
		return fsCall(p.path, async () => {
			// The native API receives a file path without shell parsing.
			const target = resolve(p.path);
			const os = platform();
			const environment = displayEnvironment(process.env);
			if (os === 'linux' && !environment['DISPLAY'] && !environment['WAYLAND_DISPLAY']) throw new CodedError(ErrorCodes.FS_NOT_SUPPORTED, 'Opening local files requires a graphical session');
			const method = os === 'win32' ? 'win32.open' : os === 'darwin' ? 'darwin.open' : 'linux.open';
			try {
				await nativeOpenWorker.call({ method, args: { path: target, environment, timeoutMs: 10000 } }, 10000);
			} catch (error) {
				if (error instanceof NativeWorkerFailure && error.message === 'Native read timed out') throw new CodedError(ErrorCodes.FS_TIMEOUT, 'The file handler did not respond in time; it may still open the file');
				throw error;
			}
		});
	}

	async function renameFn(p: { path: string; newName: string }): Promise<void> {
		assert(p, ['path', 'newName']);
		const dir = dirname(p.path);
		const newPath = join(dir, p.newName);
		return fsCall(p.path, () => fsRenameNode(p.path, newPath));
	}

	async function exists(p: { path: string }): Promise<IPathExistsResult> {
		assert(p, ['path']);
		try {
			const s = await stat(p.path);
			return { exists: true, type: s.isDirectory() ? 'directory' : 'file' };
		} catch {
			return { exists: false };
		}
	}

	async function writeText(p: { path: string; content: string }): Promise<SuccessResponse> {
		assert(p, ['path', 'content']);
		return fsCall(p.path, async () => {
			await Bun.write(p.path, p.content);
			return { success: true };
		});
	}

	async function writeCompressed(p: { path: string; content: string; algorithm?: CompressionAlgorithm }): Promise<SuccessResponse> {
		assert(p, ['path', 'content']);
		return fsCall(p.path, async () => {
			const compressed = Utils.compress(Buffer.from(p.content, 'utf-8'), p.algorithm);
			await Bun.write(p.path, compressed);
			return { success: true };
		});
	}

	return { info, list, readText, readCompressed, delete: del, mkdir: mkdirFn, open, rename: renameFn, exists, writeText, writeCompressed };
}

/** Host paths are meaningful only to a same-host client outside a container. */
function localFilesystemAvailable(isLocalClient: boolean, inContainer: boolean): boolean {
	return isLocalClient && !inContainer;
}
