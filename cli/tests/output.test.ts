import { expect, it } from 'bun:test';
import { fields, percent, size, table } from '../output.ts';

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
