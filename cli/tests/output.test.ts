import { expect, it } from 'bun:test';
import { clean, fields, json, percent, size, table } from '../output.ts';

/** The helpers every command prints through. */

it('table pads each column to its widest cell and leaves no spaces at the end of a line', () => {
	expect(
		table(
			['ID', 'NAME', 'NOTE'],
			[
				['a', 'Long name', ''],
				['bbbb', '', 'x'],
			]
		)
	).toEqual(['ID    NAME       NOTE', 'a     Long name', 'bbbb             x']);
});

it('table takes more rows than a call takes arguments', () => {
	const rows = Array.from({ length: 200_000 }, (_, index) => [String(index)]);
	expect(table(['N'], rows)).toHaveLength(200_001);
});

it('fields leaves out what is missing and continues a value of several lines under its first', () => {
	expect(
		fields([
			['ID', 'abc'],
			['Name', undefined],
			['Note', ''],
			['Peers', ['one', 'two']],
			['None', []],
		])
	).toEqual(['ID:    abc', 'Peers: one', '       two']);
});

it('size writes zero the way it writes every other size', () => {
	expect([0, 1, 1024, 1_572_864].map(size)).toEqual(['0 B', '1 B', '1 kB', '1.5 MB']);
});

it('percent rounds down, so that 100% means all of it', () => {
	expect([percent(0, 20), percent(8, 20), percent(1999, 2000), percent(2000, 2000), percent(0, 0)]).toEqual(['0%', '40%', '99%', '100%', '-']);
});

it('clean writes out the characters that would steer a terminal or reorder the text', () => {
	expect(clean('plain text, háčky a čárky, 日本')).toBe('plain text, háčky a čárky, 日本');
	expect(clean('a\u001b[31mb\nc\td\u0000e\u007ff\u009bg')).toBe('a\\x1b[31mb\\x0ac\\x09d\\x00e\\x7ff\\x9bg');
	expect(clean('exe\u202etxt.\u2066x\u200f')).toBe('exe\\u202etxt.\\u2066x\\u200f');
	expect(clean(clean('a\u001bb'))).toBe('a\\x1bb');
});

it('json escapes what JSON leaves to steer a terminal, and a reader gets the same value back', () => {
	const value = { name: 'exe\u202etxt.\u009b2Jx\u007f', note: 'two\nlines', plain: 'háčky 日本' };
	const text = json(value, 2);
	expect(text).not.toMatch(/[\u007f-\u009f\u202e]/);
	expect(text).toContain('"exe\\u202etxt.\\u009b2Jx\\u007f"');
	expect(text.split('\n')).toHaveLength(5);
	expect(JSON.parse(text)).toEqual(value);
	expect(json(value)).toBe(text.replace(/\n */g, '').replace(/": /g, '":'));
});

it('table and fields clean their cells before they measure them', () => {
	expect(
		table(
			['NAME', 'SIZE'],
			[
				['a\nb', '1 B'],
				['long name', '2 B'],
			]
		)
	).toEqual(['NAME       SIZE', 'a\\x0ab     1 B', 'long name  2 B']);
	expect(
		fields([
			['Name', 'a\u001bb'],
			['Peers', ['one\ntwo']],
		])
	).toEqual(['Name:  a\\x1bb', 'Peers: one\\x0atwo']);
});
