import { describe, expect, it } from 'bun:test';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJSON, decodeSignature, encodeSignature, ErrorCodes, signedManifestBytes, signedManifestPayload, validateLISHStructure, validateSignedLISHShape, validateStableLISHShape, type ILISH } from '@shared';
import { createLISH, entryTimes, getPermissions } from '../../../src/lish/lish.ts';

const PUBLISHER = '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo';
const SIGNATURE = 'A'.repeat(86);
const NONCE = 'A'.repeat(22);

function signed(overrides: Record<string, unknown> = {}): ILISH {
	return {
		version: 1,
		id: '5f0c6d2e-0000-4000-8000-000000000001',
		publisher: PUBLISHER,
		nonce: NONCE,
		signature: SIGNATURE,
		name: 'Demo',
		created: '2026-10-08T10:00:00.000Z',
		chunkSize: 4,
		checksumAlgo: 'sha256',
		directories: [{ path: 'docs', permissions: '755' }],
		files: [{ path: 'docs/a.txt', size: 5, permissions: '644', modified: '2026-10-08T09:00:00Z', checksums: ['aa', 'bb'] }],
		...overrides,
	} as ILISH;
}

describe('signed manifest bytes', () => {
	it('match a fixed vector', () => {
		const text = new TextDecoder().decode(signedManifestBytes(signed()));
		// Nothing precedes the JSON; the format version is the `version` field inside it.
		expect(text).toBe('{"checksumAlgo":"sha256","chunkSize":4,"created":"2026-10-08T10:00:00.000Z","directories":[{"path":"docs","permissions":"755"}],"files":[{"checksums":["aa","bb"],"modified":"2026-10-08T09:00:00Z","path":"docs/a.txt","permissions":"644","size":5}],"id":"5f0c6d2e-0000-4000-8000-000000000001","name":"Demo","nonce":"AAAAAAAAAAAAAAAAAAAAAA","publisher":"12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xo","version":1}');
	});

	it('ignore key order, the signature itself and node-local fields', () => {
		const base = signedManifestBytes(signed());
		const reordered = JSON.parse(JSON.stringify(signed()), (_key, value) => (value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).reverse()) : value));
		expect(signedManifestBytes(reordered)).toEqual(base);
		expect(signedManifestBytes(signed({ signature: 'B'.repeat(86) }))).toEqual(base);
		expect(signedManifestBytes({ ...signed(), directory: '/tmp/x', finalDirectory: '/tmp/y', chunks: ['aa'] } as ILISH)).toEqual(base);
	});

	it('normalize what the database rebuilds differently', () => {
		const stored = signed({ directories: undefined, files: [{ path: 'docs/a.txt', size: 5, permissions: '644', modified: '2026-10-08T09:00:00Z', checksums: ['aa', 'bb'] }], description: undefined });
		const explicit = signed({ directories: [], description: '' });
		expect(signedManifestBytes(stored)).toEqual(signedManifestBytes(explicit));
	});

	it('change with any signed content', () => {
		const base = signedManifestBytes(signed());
		for (const change of [{ name: 'Other' }, { created: '2026-10-08T10:00:01.000Z' }, { publisher: '12D3KooWQYhTNQdmr3ArTeUHRYzFg94BKyTkoWBDWez9kSCVe2Xp' }, { nonce: 'B'.repeat(22) }, { files: [{ path: 'docs/a.txt', size: 5, checksums: ['aa', 'bc'] }] }]) {
			expect(signedManifestBytes(signed(change))).not.toEqual(base);
		}
	});

	it('keep item order', () => {
		const two = signed({
			files: [
				{ path: 'b', size: 1, checksums: ['aa'] },
				{ path: 'a', size: 1, checksums: ['bb'] },
			],
			directories: [],
		});
		const swapped = signed({
			files: [
				{ path: 'a', size: 1, checksums: ['bb'] },
				{ path: 'b', size: 1, checksums: ['aa'] },
			],
			directories: [],
		});
		expect(signedManifestPayload(two)['files']).not.toEqual(signedManifestPayload(swapped)['files']);
	});
});

describe('canonical JSON', () => {
	it('sorts keys by UTF-16 code units and escapes like JSON', () => {
		expect(canonicalJSON({ b: 1, a: [true, 'x\n"'], é: 0, Z: 2 })).toBe('{"Z":2,"a":[true,"x\\n\\""],"b":1,"é":0}');
		expect(canonicalJSON({ '😀': 1, דּ: 2 })).toBe('{"😀":1,"דּ":2}');
	});
	it('refuses values outside the manifest domain', () => {
		expect(() => canonicalJSON(1.5)).toThrow();
		expect(() => canonicalJSON(new Date())).toThrow();
	});
});

describe('signed manifest shape', () => {
	const reject = (lish: unknown) => expect(() => validateLISHStructure(lish as ILISH, 1 << 30)).toThrow(expect.objectContaining({ code: ErrorCodes.LISH_INVALID_MANIFEST }));

	it('accepts the canonical shape', () => {
		expect(() => validateLISHStructure(signed(), 1 << 30)).not.toThrow();
	});

	it('rejects fields the database would drop', () => {
		reject({ ...signed(), extra: 'x' });
		// A LISH lists no links, so the field is one more that nobody defined.
		reject({ ...signed(), links: [] });
		reject(signed({ files: [{ path: 'docs/a.txt', size: 5, checksums: ['aa', 'bb'], extra: 1 } as never] }));
	});

	it('rejects values that do not survive storage', () => {
		reject(signed({ files: [{ path: 'docs/a.txt', size: 5, modified: '123', checksums: ['aa', 'bb'] }] }));
		reject({ ...signed(), name: null });
		reject({ ...signed(), created: new Date() });
		reject(signed({ files: [{ path: 'docs/a.txt', size: 5, permissions: '9', checksums: ['aa', 'bb'] }] }));
	});

	it('rejects non-text name or description on its own, which normalization would drop unsigned', () => {
		// Signature verification runs this check without the full structure validation (previews).
		for (const extra of [{ name: false }, { description: 0 }]) expect(() => validateSignedLISHShape({ ...signed(), ...extra } as never)).toThrow(expect.objectContaining({ code: ErrorCodes.LISH_INVALID_MANIFEST }));
	});

	it('requires the publisher, nonce and signature in their wire form', () => {
		reject({ ...signed(), signature: undefined });
		reject({ ...signed(), publisher: undefined });
		reject({ ...signed(), nonce: undefined });
		reject(signed({ nonce: 'A'.repeat(21) }));
		reject(signed({ nonce: 'A'.repeat(21) + '+' }));
		reject(signed({ publisher: 'not a peer id!' }));
		reject(signed({ signature: 'short' }));
	});

	it('accepts one spelling only of a signature and of a nonce', () => {
		// The last character holds two bits of data; with its four spare bits set the text would
		// decode to the same bytes, so a relay could respell a manifest under a signature that holds.
		for (const last of ['B', 'S', 'x', '_']) {
			reject(signed({ signature: 'A'.repeat(85) + last }));
			reject(signed({ nonce: 'A'.repeat(21) + last }));
			expect(() => decodeSignature('A'.repeat(85) + last)).toThrow(expect.objectContaining({ code: ErrorCodes.LISH_INVALID_MANIFEST }));
		}
		for (const last of ['A', 'Q', 'g', 'w']) expect(() => validateSignedLISHShape(signed({ signature: 'A'.repeat(85) + last, nonce: 'A'.repeat(21) + last }))).not.toThrow();
	});

	it('requires the current format version when signed', () => {
		reject({ ...signed(), version: undefined });
		reject(signed({ version: 2 }));
		reject(signed({ version: '1' }));
	});

	it('refuses an unknown format version even unsigned, and reads a missing one as the first', () => {
		const unsigned = (version: unknown): ILISH => ({ ...signed(), publisher: undefined, signature: undefined, version }) as unknown as ILISH;
		for (const version of [2, 0, 1.5, '1']) expect(() => validateLISHStructure(unsigned(version), 1 << 30)).toThrow(expect.objectContaining({ code: ErrorCodes.LISH_INVALID_MANIFEST }));
		for (const version of [1, undefined]) expect(() => validateLISHStructure(unsigned(version), 1 << 30)).not.toThrow();
	});

	it('changes the signed bytes with the version', () => {
		expect(signedManifestBytes(signed({ version: 2 }))).not.toEqual(signedManifestBytes(signed()));
	});

	it('accepts permissions the creator writes without leading zeros', () => {
		for (const permissions of ['0', '4', '44', '644']) expect(() => validateLISHStructure(signed({ directories: [{ path: 'docs', permissions }] }), 1 << 30)).not.toThrow();
		expect(getPermissions(0o044)).toBe('44');
	});

	it('leaves unsigned manifests on the old lenient rules', () => {
		const unsigned = { ...signed(), publisher: undefined, signature: undefined, files: [{ path: 'docs/a.txt', size: 5, modified: '123', checksums: ['aa', 'bb'] }] };
		expect(() => validateLISHStructure(unsigned as unknown as ILISH, 1 << 30)).not.toThrow();
	});

	it('holds unsigned manifests to the stable shape when asked to', () => {
		const unsigned = (overrides: Record<string, unknown> = {}) => ({ ...signed(), publisher: undefined, signature: undefined, ...overrides }) as unknown as ILISH;
		expect(() => validateStableLISHShape(unsigned())).not.toThrow();
		for (const bad of [{ files: [{ path: 'docs/a.txt', size: 5, modified: '123', checksums: ['aa', 'bb'] }] }, { created: '123' }, { extra: 1 }, { publisher: 'not a peer id!' }, { signature: 'short' }]) {
			expect(() => validateStableLISHShape(unsigned(bad))).toThrow(expect.objectContaining({ code: ErrorCodes.LISH_INVALID_MANIFEST }));
		}
	});

	it('accepts what createLISH produces once signed', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'lish-sig-'));
		try {
			await writeFile(join(dir, 'a.txt'), 'hello');
			await chmod(join(dir, 'a.txt'), 0o400);
			const lish = await createLISH(dir, 'x', 4, 'sha256', 1);
			expect(() => validateLISHStructure({ ...lish, publisher: PUBLISHER, nonce: NONCE, signature: SIGNATURE }, 1 << 30)).not.toThrow();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it('leaves out of a new manifest a file time the format cannot write', () => {
		const fine = new Date('2026-10-08T09:00:00.000Z');
		// A year of five digits or below zero has no four-digit form, and a signed manifest refuses any other.
		for (const odd of [new Date('+010000-01-01T00:00:00.000Z'), new Date('-000001-12-31T00:00:00.000Z'), new Date(Number.NaN)]) {
			expect(entryTimes({ mtime: odd, birthtime: fine })).toEqual({ created: fine.toISOString() });
			expect(entryTimes({ mtime: fine, birthtime: odd })).toEqual({ modified: fine.toISOString() });
		}
		const times = entryTimes({ mtime: new Date('9999-12-31T23:59:59.999Z'), birthtime: new Date('0000-01-01T00:00:00.000Z') });
		expect(times).toEqual({ modified: '9999-12-31T23:59:59.999Z', created: '0000-01-01T00:00:00.000Z' });
		expect(() => validateSignedLISHShape(signed({ files: [{ path: 'docs/a.txt', size: 5, checksums: ['aa', 'bb'], ...times }] }))).not.toThrow();
	});
});

describe('signature encoding', () => {
	it('round-trips 64 bytes as unpadded base64url', () => {
		const bytes = Uint8Array.from({ length: 64 }, (_, i) => (i * 37) & 0xff);
		const text = encodeSignature(bytes);
		expect(text).toMatch(/^[A-Za-z0-9_-]{86}$/);
		expect(decodeSignature(text)).toEqual(bytes);
	});
});
