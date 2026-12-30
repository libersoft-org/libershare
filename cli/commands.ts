import { CONSOLE_VALUED, runConsole } from './cli.ts';
import type { Entry } from './command.ts';
import { call } from './commands/call.ts';
import { download } from './commands/download.ts';
import { lish } from './commands/lish.ts';
import { network } from './commands/network.ts';
import { node } from './commands/node.ts';
import { settings } from './commands/settings.ts';
import { share } from './commands/share.ts';

/** Everything the first word after the tool's name can stand for, in the order the help lists it. */
export const ENTRIES: readonly Entry[] = [lish, download, share, network, node, settings, call, { name: 'console', summary: 'Interactive console: one command a line', connects: true, valued: CONSOLE_VALUED, start: runConsole }];
