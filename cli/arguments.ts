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
 * The value of the option at `index`: the argument after it. An option of the program standing
 * there means that the value was left out, so it is not taken for one.
 */
export function valueOf(args: readonly string[], index: number, options: ReadonlySet<string>): string {
	const value = args[index + 1];
	if (value === undefined || options.has(value)) refuse(args[index] + ' needs a value');
	return value;
}
