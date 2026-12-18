import { formatBytes } from '@shared';

/** The characters that steer a terminal (C0, DEL, C1) and those that reorder the text it shows. */
const STEERING = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Text that came from elsewhere, made safe to print on one line. A name, a path or a
 * description in a LISH is written by whoever published it; a control character in it would
 * move the cursor, recolour the terminal or forge a line of the output. Each such character is
 * written out as its code instead.
 */
export function clean(text: string): string {
	return text.replace(STEERING, character => {
		const code = character.charCodeAt(0);
		return code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`;
	});
}

/** {@link clean} for text of several lines: the line breaks stay, each line is cleaned. */
export function cleanLines(text: string): string {
	return text.split('\n').map(clean).join('\n');
}

/**
 * JSON for the terminal. `JSON.stringify` escapes the control characters up to U+001F and leaves
 * the others that steer a terminal or reorder its text as they are; here those become `\u`
 * escapes, which a JSON reader turns back into the same characters.
 */
export function json(value: unknown, indent?: number): string {
	// Of the first 32 characters only the line breaks between the lines of the JSON are left to match.
	return JSON.stringify(value, null, indent).replace(STEERING, character => (character === '\n' ? character : `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`));
}

/** A table for the terminal: columns padded to their widest cell, no trailing spaces. */
export function table(header: readonly string[], rows: readonly (readonly string[])[]): string[] {
	// Cleaned before measured: a cell grows when a character in it is written out.
	const cells = rows.map(row => row.map(clean));
	// Not Math.max(...rows): a node can keep more LISHs than a call takes arguments.
	const widths = header.map((title, column) => cells.reduce((width, row) => Math.max(width, (row[column] ?? '').length), title.length));
	return [header, ...cells].map(row =>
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
	return present.flatMap(([label, lines]) => lines.map((line, index) => `${(index === 0 ? label + ':' : '').padEnd(width)} ${clean(line)}`));
}

/** A size as people read it; zero is `0 B`, in line with every other size. */
export function size(bytes: number): string {
	return bytes === 0 ? '0 B' : formatBytes(bytes);
}

/** How much of a whole is done, in whole percent rounded down: 100% only when all of it is. */
export function percent(done: number, total: number): string {
	return total > 0 ? `${Math.floor((done * 100) / total)}%` : '-';
}
