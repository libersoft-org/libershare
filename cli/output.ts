import { writeSync } from 'node:fs';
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

/** {@link clean} for text that has lines of its own, such as the content of a file: line breaks and tabs stay. */
export function cleanLines(text: string): string {
	return text
		.split(/(\r?\n|\t)/)
		.map((part, index) => (index % 2 === 1 ? part : clean(part)))
		.join('');
}

/** Exit code of a run whose output nobody reads any more: what a shell gives a program that a closed pipe ended. */
const UNREAD = 141;

/**
 * Write a line to the output.
 *
 * @returns whether somebody reads it.
 * @throws when it cannot be written, as to a full disk; `console.log` drops it in silence.
 */
function write(text: string): boolean {
	const bytes = Buffer.from(`${text}\n`);
	for (let written = 0; written < bytes.length;) {
		try {
			written += writeSync(1, bytes, written);
		} catch (error) {
			const { code, message } = error as NodeJS.ErrnoException;
			// A full pipe of a slow reader takes the rest in a moment.
			if (code === 'EAGAIN') Bun.sleepSync(5);
			else if (code === 'EPIPE' || code === 'EOF') return false;
			else throw new Error(`The output cannot be written: ${message}`);
		}
	}
	return true;
}

/** Print what a command answers. One whose answer nobody reads has done its work all the same. */
export function print(text: string): void {
	write(text);
}

/**
 * Print one line of a report that goes on. When nobody reads any more, the run ends, as a program in
 * a pipe does, and not with 0, which would say that what it reports ended well.
 */
export function printLine(text: string): void {
	if (!write(text)) process.exit(UNREAD);
}

/**
 * JSON for the terminal. `JSON.stringify` escapes the control characters up to U+001F and leaves
 * the others that steer a terminal or reorder its text as they are; here those become `\u`
 * escapes, which a JSON reader turns back into the same characters.
 *
 * @param redact applied to every text in the value, before it is written as JSON: afterwards it could
 * cut an escape in half or change a number.
 */
export function json(value: unknown, indent?: number, redact?: (text: string) => string): string {
	// Of the first 32 characters only the line breaks between the lines of the JSON are left to match.
	const replacer = redact && ((_key: string, inner: unknown): unknown => (typeof inner === 'string' ? redact(inner) : inner));
	return JSON.stringify(value ?? null, replacer, indent).replace(STEERING, character => (character === '\n' ? character : `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`));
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
