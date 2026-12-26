import { expect, test } from 'bun:test';
import { isNewerVersion, isReleaseVersion } from '../src/updates.ts';

test('stable installer versions are canonical and fit MSI', () => {
	for (const v of ['0.0.1', '1.0.0', '255.255.65535']) expect(isReleaseVersion(v)).toBe(true);
	for (const v of [null, 1, '0.0.0', '1.2', '1.0.00', '01.2.3', '256.0.0', '0.256.0', '1.0.65536', '1.2.3\n', 'v1.2.3', '1.2.3-rc', '1.2.3+4']) expect(isReleaseVersion(v)).toBe(false);
});

test('compare numeric components and only offer upgrades', () => {
	expect(isNewerVersion('1.10.0', '1.9.9')).toBe(true);
	expect(isNewerVersion('1.0.1', '1.0.0')).toBe(true);
	expect(isNewerVersion('1.0.0', '1.0.0')).toBe(false);
	expect(isNewerVersion('1.10.0', '2.0.0')).toBe(false);
	expect(isNewerVersion('2.0.0-rc', '1.0.0')).toBe(false);
	expect(isNewerVersion('2.0.0', 'dev')).toBe(false);
});
