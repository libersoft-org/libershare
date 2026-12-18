/**
 * The one of `items` a typed name stands for: the one with that ID, or the only one whose ID
 * starts with it. An ID is long, and its start is enough to tell a few items apart.
 *
 * @param kind what the items are called, one and several, for the messages.
 * @param whole what the command does that cannot be undone; given, the start of an ID is refused.
 * @throws when no item or more than one fits.
 */
export function matchID<T>(items: readonly T[], idOf: (item: T) => string, typed: string, kind: readonly [string, string], whole?: string): T {
	const exact = items.find(item => idOf(item) === typed);
	if (exact !== undefined) return exact;
	const matches = typed === '' ? [] : items.filter(item => idOf(item).startsWith(typed));
	if (matches.length === 0) throw new Error(`No ${kind[0]} with the ID ${typed}`);
	// The first few are enough to see what to type; a node can keep thousands.
	const shown = matches.slice(0, 5).map(idOf);
	if (matches.length > 1) throw new Error(`${matches.length} ${kind[1]} have an ID that starts with ${typed}: ${shown.join(', ')}${matches.length > shown.length ? ', ...' : ''}`);
	if (whole) throw new Error(`Give the whole ID to ${whole}: ${idOf(matches[0]!)}`);
	return matches[0]!;
}
