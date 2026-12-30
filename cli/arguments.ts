/**
 * End the run over a command line that cannot be carried out as typed. Guessing what was meant
 * hides the mistake: a mistyped option used to be skipped, and the run went on without it.
 */
export function refuse(message: string): never {
	console.error('Error: ' + message);
	console.error('See --help for the options.');
	process.exit(1);
}

/**
 * Refuse a word that is no option of the program. What follows `=`, or a word that is not written as
 * an option, may be an address with its token or the token itself, so neither is repeated.
 */
export function refuseUnknown(word: string): never {
	if (!word.startsWith('-')) refuse('An argument that belongs to no option');
	const [name] = word.split('=', 1);
	refuse('Unknown option ' + name + (name === word ? '' : '; an option and its value are written as two words'));
}

/**
 * The value of the option at `index`: the argument after it. An option of the program standing
 * there means that the value was left out, so it is not taken for one.
 */
export function valueOf(args: readonly string[], index: number, options: ReadonlySet<string>): string {
	const value = args[index + 1];
	if (value === undefined || options.has(value)) refuse(args[index] + ' needs a value');
	return value;
}

/** The same of an option that means nothing when it is empty, as from a variable that is not set: it would pass for one not given. */
export function filledValueOf(args: readonly string[], index: number, options: ReadonlySet<string>): string {
	const value = valueOf(args, index, options);
	if (value === '') refuse(args[index] + ' needs a value, not an empty text');
	return value;
}
