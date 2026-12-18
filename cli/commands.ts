import { runConsole } from './cli.ts';
import type { Entry } from './command.ts';
import { download } from './commands/download.ts';
import { lish } from './commands/lish.ts';
import { network } from './commands/network.ts';
import { share } from './commands/share.ts';

/** Everything the first word after the tool's name can stand for, in the order the help lists it. */
export const ENTRIES: readonly Entry[] = [lish, download, share, network, { name: 'console', summary: 'Interactive console: one command a line', connects: true, start: runConsole }];
