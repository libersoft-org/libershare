import type { API } from '@shared';
import { failureText } from '../api-client.ts';
import { JSON_NOTES, shellJSON, type Command, type Group } from '../command.ts';

/**
 * Every setting of a tree as a line `path = value`, the value as JSON. A list and an empty
 * group are values: only a group with something in it is walked into.
 */
function flatten(value: unknown, path: string): string[] {
	const group = value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [];
	if (group.length === 0) return path === '' ? [] : [`${path} = ${JSON.stringify(value)}`];
	return group.flatMap(([key, inner]) => flatten(inner, path === '' ? key : `${path}.${key}`));
}

const list: Command = {
	name: 'list',
	summary: 'List every setting of the backend with its value',
	run: async invocation => {
		const { api } = await invocation.connect();
		invocation.show(await api.settings.list<unknown>(), settings => flatten(settings, ''));
	},
};

/** The value of a setting. A setting can hold null; one that is not there comes back as nothing at all. */
async function read(api: API, path: string): Promise<unknown> {
	const value = await api.settings.get<unknown>(path);
	const dot = path.lastIndexOf('.');
	// The backend also answers for what a text, a list or a group has besides its content, such as a length.
	const parent = value === undefined ? undefined : dot > 0 ? await api.settings.get<unknown>(path.slice(0, dot)) : await api.settings.list<unknown>();
	if (parent === null || typeof parent !== 'object' || !Object.keys(parent).includes(path.slice(dot + 1))) throw new Error(`No setting ${path}`);
	return value;
}

const get: Command = {
	name: 'get',
	summary: 'Print one setting, or one group of settings',
	args: ['<path>'],
	notes: ['A path names a setting the way "settings list" prints it, such as storage.downloadPath.'],
	run: async invocation => {
		const path = invocation.args[0]!;
		const { api } = await invocation.connect();
		invocation.show(await read(api, path), value => (typeof value === 'string' ? value : JSON.stringify(value, null, 2).split('\n')));
	},
};

/** A typed value: JSON when it reads as JSON, otherwise the text itself. */
function readValue(typed: string): unknown {
	try {
		return JSON.parse(typed) as unknown;
	} catch {
		return typed;
	}
}

/** What kind of value a setting holds, in a word. */
function kindOf(value: unknown): string {
	if (value === null) return 'null';
	if (Array.isArray(value)) return 'a list';
	return { number: 'a number', boolean: 'true or false', string: 'text', object: 'a group of settings' }[typeof value as string] ?? typeof value;
}

const set: Command = {
	name: 'set',
	summary: 'Change one setting',
	args: ['<path>', '<value>'],
	notes: ['The value is read as JSON: 100, true, ["a","b"]. What is not JSON is taken as text, so a path needs no quotes.', `For text that reads as JSON, quote it as JSON: ${shellJSON('"100"')}.`, ...JSON_NOTES],
	run: async invocation => {
		const path = invocation.args[0]!;
		const value = readValue(invocation.args[1]!);
		if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`${invocation.args[1]} is too large a number`);
		const { api } = await invocation.connect();
		// The backend stores whatever it is given, under any name.
		const before = await read(api, path);
		const kind = kindOf(before);
		if (kind === 'a group of settings') throw new Error(`${path} is a group of settings; change one of them, such as ${path}.${Object.keys(before as object)[0]}`);
		if (before !== null && kind !== kindOf(value)) throw new Error(`${path} takes ${kind}, not ${kindOf(value)}`);
		let failure: unknown;
		try {
			if ((await api.settings.set(path, value)) !== true) throw new Error(`The backend did not save ${path}`);
		} catch (error) {
			failure = error;
		}
		// Read back: the backend adjusts some values, and saves network settings before it applies them.
		const stored = await api.settings.get<unknown>(path).catch(error => {
			throw failure ?? error;
		});
		const line = `${path} = ${JSON.stringify(stored)}`;
		if (failure !== undefined) {
			if (JSON.stringify(stored) === JSON.stringify(before)) throw failure;
			throw new Error(`Saved, but not applied: ${line}: ${failureText(failure)}`);
		}
		invocation.show({ path, value: stored }, () => line);
	},
};

/** `settings`: the settings of the backend. */
export const settings: Group = {
	name: 'settings',
	summary: 'Settings of the backend: list, read and change them',
	commands: [list, get, set],
};
