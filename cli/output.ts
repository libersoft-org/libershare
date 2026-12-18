import { formatBytes } from '@shared';

/** A table for the terminal: columns padded to their widest cell, no trailing spaces. */
export function table(header: readonly string[], rows: readonly (readonly string[])[]): string[] {
	const widths = header.map((title, column) => Math.max(title.length, ...rows.map(row => (row[column] ?? '').length)));
	return [header, ...rows].map(row =>
		row
			.map((cell, column) => cell.padEnd(widths[column]!))
			.join('  ')
			.trimEnd()
	);
}

/** Lines of `Label: value`, the values in one column; a value that is missing leaves its line out. */
export function fields(rows: readonly (readonly [string, string | undefined])[]): string[] {
	const present = rows.filter((row): row is readonly [string, string] => row[1] !== undefined && row[1] !== '');
	const width = Math.max(...present.map(([label]) => label.length)) + 1;
	return present.map(([label, value]) => `${(label + ':').padEnd(width)} ${value}`);
}

/** A size as people read it; zero is `0 B`, in line with every other size. */
export function size(bytes: number): string {
	return bytes === 0 ? '0 B' : formatBytes(bytes);
}

/** How much of a whole is done, in whole percent rounded down: 100% only when all of it is. */
export function percent(done: number, total: number): string {
	return total > 0 ? `${Math.floor((done * 100) / total)}%` : '-';
}
