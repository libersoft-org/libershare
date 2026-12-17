import { join } from 'path';

/** Replace a leading `~` with the home directory. */
export function expandHome(p: string): string {
	if (p.startsWith('~')) return p.replace('~', process.env['HOME'] || '/');
	return p;
}

/** Turn a path typed by the user into an absolute one for the server. */
export function resolvePath(x: string): string {
	x = expandHome(x);
	if (!x.startsWith('/')) x = join(process.cwd(), x);
	return x;
}
