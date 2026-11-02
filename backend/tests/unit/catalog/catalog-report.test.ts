import { describe, expect, it } from 'bun:test';
import { createReport, envelopeFor, openReport, parseReportEnvelope, reportID, verifyReportSignature, type ReportContent } from '../../../src/catalog/catalog-report.ts';
import { catalogGenesisHash } from '../../../src/catalog/catalog-event.ts';
import { CATALOG_REPORT_LIMITS } from '../../../src/catalog/catalog-limits.ts';
import { identity, NETWORK_A } from './helpers.ts';

const reporter = await identity(90);
const moderator = await identity(91);
const stranger = await identity(92);

const CONTENT: ReportContent = { lishID: 'item-1', manifestHash: 'sha256:' + '1'.repeat(64), name: 'Some item', reason: 'Contains a virus.' };

async function sample(content: ReportContent = CONTENT) {
	return createReport(reporter.signer, { catalog: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A), created: '2026-11-02T10:00:00.000Z', content });
}

describe('catalog report format', () => {
	it('lets a recipient verify and read a report', async () => {
		const report = await sample();
		const envelope = parseReportEnvelope(envelopeFor(report, moderator.peerID));
		expect(envelope.reporter).toBe(reporter.peerID);
		expect(await verifyReportSignature(envelope)).toBe(true);
		expect(reportID(envelope)).toBe(report.id);
		expect(await openReport(envelope, moderator)).toEqual(CONTENT);
	});

	it('gives every recipient the same report ID but a key only they can open', async () => {
		const report = await sample();
		const forModerator = envelopeFor(report, moderator.peerID);
		const forStranger = envelopeFor(report, stranger.peerID);
		expect(reportID(forModerator)).toBe(reportID(forStranger));
		expect(Buffer.from(forModerator.key).equals(Buffer.from(forStranger.key))).toBe(false);
	});

	it('does not let anyone else read it, not even with the envelope of another recipient', async () => {
		const report = await sample();
		await expect(openReport(envelopeFor(report, moderator.peerID), stranger)).rejects.toThrow();
		await expect(openReport(envelopeFor(report, moderator.peerID), reporter)).rejects.toThrow();
		const swapped = { ...envelopeFor(report, moderator.peerID), to: stranger.peerID };
		await expect(openReport(swapped, stranger)).rejects.toThrow();
	});

	it('keeps the reason out of everything that is not encrypted', async () => {
		const report = await sample();
		const wire = Buffer.from(JSON.stringify({ ...envelopeFor(report, moderator.peerID), key: [], box: [], nonce: [] }));
		expect(wire.includes('virus')).toBe(false);
		expect(Buffer.from(report.core.box).includes('virus')).toBe(false);
	});

	it('refuses a tampered or foreign signature', async () => {
		const report = await sample();
		const envelope = envelopeFor(report, moderator.peerID);
		expect(await verifyReportSignature({ ...envelope, created: '2026-11-02T10:00:01.000Z' })).toBe(false);
		const box = Uint8Array.from(envelope.box);
		box[0] = box[0]! ^ 1;
		expect(await verifyReportSignature({ ...envelope, box })).toBe(false);
		expect(await verifyReportSignature({ ...envelope, reporter: stranger.peerID })).toBe(false);
		const other = await createReport(stranger.signer, { catalog: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A), created: '2026-11-02T10:00:00.000Z', content: CONTENT });
		expect(await verifyReportSignature({ ...envelope, sig: other.sig })).toBe(false);
	});

	it('refuses an altered box even when the signature is not checked first', async () => {
		const report = await sample();
		const envelope = envelopeFor(report, moderator.peerID);
		const box = Uint8Array.from(envelope.box);
		box[box.length - 1] = box[box.length - 1]! ^ 1;
		await expect(openReport({ ...envelope, box }, moderator)).rejects.toThrow();
	});

	it('binds the content key to the signature', async () => {
		const report = await sample();
		const envelope = envelopeFor(report, moderator.peerID);
		expect(await verifyReportSignature({ ...envelope, keyHash: '0'.repeat(64) })).toBe(false);
		// A different key sealed for another recipient cannot open a box signed for the first one.
		const other = await sample();
		const forged = { ...envelope, key: envelopeFor(other, moderator.peerID).key };
		await expect(openReport(forged, moderator)).rejects.toThrow();
	});

	it('packs control characters compactly and refuses what cannot fit', async () => {
		await expect(sample({ ...CONTENT, name: '\u0001'.repeat(1024) })).resolves.toBeDefined();
		const cut = await sample({ ...CONTENT, name: 'ž'.repeat(5000) });
		expect((await openReport(envelopeFor(cut, moderator.peerID), moderator)).name).toBe('ž'.repeat(512));
		const lone = await sample({ ...CONTENT, name: 'a\ud800b' });
		expect((await openReport(envelopeFor(lone, moderator.peerID), moderator)).name).toBe('a\ufffdb');
	});

	it('refuses malformed envelopes before any cryptography', async () => {
		const envelope = envelopeFor(await sample(), moderator.peerID);
		expect(() => parseReportEnvelope({ ...envelope, extra: 1 })).toThrow();
		expect(() => parseReportEnvelope({ ...envelope, key: new Uint8Array(10) })).toThrow();
		expect(() => parseReportEnvelope({ ...envelope, nonce: new Uint8Array(5) })).toThrow();
		expect(() => parseReportEnvelope({ ...envelope, box: new Uint8Array(1 << 20) })).toThrow();
		expect(() => parseReportEnvelope({ ...envelope, catalog: 'nope' })).toThrow();
		expect(() => parseReportEnvelope({ ...envelope, sig: 'short' })).toThrow();
		expect(() => parseReportEnvelope({ ...envelope, v: 2 })).toThrow();
		expect(() => parseReportEnvelope(null)).toThrow();
		expect(() => parseReportEnvelope([])).toThrow();
	});

	it('bounds the reason in bytes, not characters', async () => {
		await expect(sample({ ...CONTENT, reason: 'x'.repeat(CATALOG_REPORT_LIMITS.maxReasonBytes) })).resolves.toBeDefined();
		await expect(sample({ ...CONTENT, reason: 'x'.repeat(CATALOG_REPORT_LIMITS.maxReasonBytes + 1) })).rejects.toThrow();
		await expect(sample({ ...CONTENT, reason: 'ž'.repeat(CATALOG_REPORT_LIMITS.maxReasonBytes / 2 + 1) })).rejects.toThrow();
		await expect(sample({ ...CONTENT, reason: '' })).rejects.toThrow();
		await expect(sample({ ...CONTENT, reason: 'bad \ud800 text' })).rejects.toThrow();
	});
});
