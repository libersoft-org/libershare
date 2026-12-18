import type { Command, Group } from '../command.ts';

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

const get: Command = {
	name: 'get',
	summary: 'Print one setting, or one group of settings',
	args: ['<path>'],
	notes: ['A path names a setting the way "settings list" prints it, such as storage.downloadPath.'],
	run: async invocation => {
		const path = invocation.args[0]!;
		const { api } = await invocation.connect();
		const value = await api.settings.get<unknown>(path);
		// A setting can hold null; one that is not there comes back as nothing at all.
		if (value === undefined) throw new Error(`No setting ${path}`);
		invocation.show(value, value => (typeof value === 'string' ? value : JSON.stringify(value, null, 2).split('\n')));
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

const set: Command = {
	name: 'set',
	summary: 'Change one setting',
	args: ['<path>', '<value>'],
	notes: ['The value is read as JSON: 100, true, ["a","b"]. What is not JSON is taken as text, so a path needs no quotes.', 'For text that reads as JSON, quote it as JSON: \'"100"\'.'],
	run: async invocation => {
		const path = invocation.args[0]!;
		const value = readValue(invocation.args[1]!);
		const { api } = await invocation.connect();
		if ((await api.settings.set(path, value)) !== true) throw new Error(`The backend did not save ${path}`);
		invocation.show({ path, value }, () => `${path} = ${JSON.stringify(value)}`);
	},
};

/** `settings`: the settings of the backend. */
export const settings: Group = {
	name: 'settings',
	summary: 'Settings of the backend: list, read and change them',
	commands: [list, get, set],
};
