import { formatBytes } from '@shared';

/** A table for the terminal: columns padded to their widest cell, no trailing spaces. */
export function table(header: readonly string[], rows: readonly (readonly string[])[]): string[] {
	// Not Math.max(...rows): a node can keep more LISHs than a call takes arguments.
	const widths = header.map((title, column) => rows.reduce((width, row) => Math.max(width, (row[column] ?? '').length), title.length));
	return [header, ...rows].map(row =>
		row
			.map((cell, column) => cell.padEnd(widths[column]!))
			.join('  ')
			.trimEnd()
	);
}

/**
 * Lines of `Label: value`, the values in one column. A value that is missing leaves its line
 * out; a value of several lines continues under its first one.
 */
export function fields(rows: readonly (readonly [string, string | readonly string[] | undefined])[]): string[] {
	const present = rows.map(([label, value]) => [label, typeof value === 'string' ? [value] : (value ?? [])] as const).filter(([, lines]) => lines.length > 0 && lines[0] !== '');
	const width = present.reduce((longest, [label]) => Math.max(longest, label.length), 0) + 1;
	return present.flatMap(([label, lines]) => lines.map((line, index) => `${(index === 0 ? label + ':' : '').padEnd(width)} ${line}`));
}

/** A size as people read it; zero is `0 B`, in line with every other size. */
export function size(bytes: number): string {
	return bytes === 0 ? '0 B' : formatBytes(bytes);
}

/** How much of a whole is done, in whole percent rounded down: 100% only when all of it is. */
export function percent(done: number, total: number): string {
	return total > 0 ? `${Math.floor((done * 100) / total)}%` : '-';
}
