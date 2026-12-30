import * as nativePath from 'node:path';
import { homedir } from 'node:os';

/**
 * What path resolution depends on. The defaults describe the running system; tests pass the
 * rules of another one, because a Windows path cannot be told from a POSIX file name by its
 * spelling.
 */
export interface ResolvePathDeps {
	/** Path rules of the client's operating system. */
	readonly path: Pick<typeof nativePath, 'isAbsolute' | 'parse' | 'resolve' | 'sep'>;
	/** The client's working directory. */
	readonly cwd: () => string;
	/** The client's home directory. */
	readonly home: () => string;
}

/** What to do about an address that {@link isAddressTurnedPath} recognized. */
export const ADDRESS_TURNED_PATH = 'The shell turned the address into a path. In Git Bash, start the command with MSYS_NO_PATHCONV=1.';

/** Whether a peer address came as a path: Git Bash on Windows puts an argument that starts with a slash under its own directory. */
export function isAddressTurnedPath(address: string): boolean {
	return /^[A-Za-z]:[\\/].*\/p2p\//.test(address);
}

const NATIVE: ResolvePathDeps = { path: nativePath, cwd: () => process.cwd(), home: homedir };

/**
 * Replace a leading `~` segment with the home directory. `~name` is left alone: looking up
 * another user's home is the shell's job, and here it is an ordinary file name.
 */
export function expandHome(input: string, deps: ResolvePathDeps = NATIVE): string {
	if (input === '~') return deps.home();
	const separated = input.startsWith('~/') || (deps.path.sep === '\\' && input.startsWith('~\\'));
	if (!separated) return input;
	// A home that is a root directory already ends with the separator the rest starts with.
	return deps.home().replace(/[\\/]+$/, '') + input.slice(1);
}

/**
 * Turn a path typed by the user into an absolute one for the server.
 *
 * A complete path is passed on as typed. A Windows path that starts with a separator but names
 * no drive gets the drive of the client's working directory, so the server does not pick its
 * own. Anything else is resolved against the working directory, a POSIX path with a `..` as typed:
 * the `..` goes back from where a link before it leads, not from where the link is.
 */
export function resolvePath(input: string, deps: ResolvePathDeps = NATIVE): string {
	const expanded = expandHome(input, deps);
	const complete = deps.path.isAbsolute(expanded) && (deps.path.sep === '/' || deps.path.parse(expanded).root.length > 1);
	if (complete) return expanded;
	if (deps.path.sep === '/' && expanded.split('/').includes('..')) return `${deps.cwd().replace(/\/$/, '')}/${expanded}`;
	return deps.path.resolve(deps.cwd(), expanded);
}
