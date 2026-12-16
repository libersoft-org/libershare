import { describe, expect, it } from 'bun:test';
import { peerIdFromString } from '@libp2p/peer-id';
import { CATALOG_POLICY } from '../../../src/catalog/catalog-rules.ts';
import { identity } from './helpers.ts';
import { DagBuilder, summary } from './replay-builder.ts';

const F = await identity(30); // founder (network owner)
const A = await identity(31); // administrator
const A2 = await identity(32);
const M = await identity(33); // moderator
const P = await identity(34); // publisher
const P2 = await identity(35);
const X = await identity(36); // member without a role
const tail = (id: { peerID: string }) => id.peerID.slice(-6);
const RESTORE = { ...CATALOG_POLICY, readdAfterDelete: 'restore' as const };
const STRONGEST = { ...CATALOG_POLICY, concurrentFirstPuts: 'strongest' as const };

function rolesOf(b: DagBuilder): string[] {
	return summary(b.replay()).roles;
}

describe('replay is independent of delivery order', () => {
	it('gives the same, prescribed state for 200 topological orders', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const gP = b.grant(A, P, 'publisher', { via: gA, after: [gA] });
		const gP2 = b.grant(F, P2, 'publisher', { after: [gA] });
		const p1 = b.put(P, 'one', { via: gP, after: [gP] });
		const p2 = b.put(P2, 'two', { via: gP2, after: [gP2] });
		const edit = b.put(A, 'one', { via: gA, after: [p1, p2], name: 'one-edited' });
		const r = b.revoke(F, gP, { after: [edit] });
		b.put(P, 'three', { via: gP, after: [p1] }); // concurrent with the revocation: lost
		b.delete(P2, 'two', { via: gP2, after: [r, p2] });
		const expected = { roles: [`${tail(F)}:founder`, `${tail(A)}:administrator`, `${tail(P2)}:publisher`].sort(), items: { one: `one-edited@${tail(P)}`, two: 'deleted' } };
		expect(summary(b.replay())).toEqual(expected);
		for (let seed = 1; seed <= 200; seed++) expect(summary(b.replayShuffled(seed))).toEqual(expected);
	});
});

describe('revocation', () => {
	it('keeps what was done before it, drops what was done concurrently, and lets a new grant work', () => {
		const b = new DagBuilder(F);
		const g = b.grant(F, P, 'publisher');
		const before = b.put(P, 'before', { via: g, after: [g] });
		const r = b.revoke(F, g, { after: [before] });
		b.put(P, 'concurrent', { via: g, after: [before] });
		b.put(P, 'backdated', { via: g, after: [g] }); // forged parents: still concurrent
		const g2 = b.grant(F, P, 'publisher', { after: [r] });
		b.put(P, 'after', { via: g2, after: [g2] });
		expect(Object.keys(summary(b.replay()).items).sort()).toEqual(['after', 'before']);
	});

	it('counts the revocation even when it arrives before the history it covers', () => {
		const b = new DagBuilder(F);
		const g = b.grant(F, P, 'publisher');
		const put = b.put(P, 'item', { via: g, after: [g] });
		b.revoke(F, g, { after: [put] });
		// Reverse delivery is still topological for the replay; the result must not move.
		for (let seed = 1; seed <= 20; seed++) expect(summary(b.replayShuffled(seed)).items).toEqual({ item: `item@${tail(P)}` });
	});

	it('does not cascade: grants a revoked administrator made earlier stay', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const gM = b.grant(A, M, 'moderator', { via: gA, after: [gA] });
		const gP = b.grant(A, P, 'publisher', { via: gA, after: [gM] });
		const r = b.revoke(F, gA, { after: [gP] });
		b.put(P, 'after-revoke', { via: gP, after: [r] });
		b.grant(A, X, 'publisher', { via: gA, after: [r] }); // A after its revocation: invalid
		expect(rolesOf(b)).toEqual([`${tail(F)}:founder`, `${tail(M)}:moderator`, `${tail(P)}:publisher`].sort());
		expect(Object.keys(summary(b.replay()).items)).toEqual(['after-revoke']);
		b.revoke(F, gM, { after: [r] });
		expect(rolesOf(b)).not.toContain(`${tail(M)}:moderator`);
	});

	it('refuses a grant and a revocation the revoked one signs concurrently with its revocation', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const gP = b.grant(A, P, 'publisher', { via: gA, after: [gA] });
		b.revoke(F, gA, { after: [gP] });
		b.grant(A, X, 'publisher', { via: gA, after: [gP] });
		b.revoke(A, gP, { via: gA, after: [gP] });
		expect(rolesOf(b)).toEqual([`${tail(F)}:founder`, `${tail(P)}:publisher`].sort());
	});

	it('revokes one grant, not a person: a second grant keeps working', () => {
		const b = new DagBuilder(F);
		const g1 = b.grant(F, P, 'publisher');
		const g2 = b.grant(F, P, 'publisher', { after: [g1] });
		const r = b.revoke(F, g1, { after: [g2] });
		b.put(P, 'via-g1', { via: g1, after: [g2] });
		b.put(P, 'via-g2', { via: g2, after: [g2] });
		b.revoke(A, g1, { after: [r] }); // A has no role: no effect either way
		expect(Object.keys(summary(b.replay()).items)).toEqual(['via-g2']);
		expect(rolesOf(b)).toContain(`${tail(P)}:publisher`);
	});

	it('lets anyone renounce their own role, the founder included', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const renounce = b.revoke(A, gA, { via: gA });
		b.revoke(F, 'genesis', { after: [renounce] });
		expect(rolesOf(b)).toEqual([]);
	});
});

describe('permission matrix', () => {
	it('lets only the founder appoint administrators and nobody revoke an equal role', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const gA2 = b.grant(A, A2, 'administrator', { via: gA, after: [gA] });
		const gM = b.grant(A, M, 'moderator', { via: gA, after: [gA] });
		const gP = b.grant(A, P, 'publisher', { via: gA, after: [gA] });
		b.grant(M, X, 'publisher', { via: gM, after: [gM] });
		b.grant(P, X, 'publisher', { via: gP, after: [gP] });
		const gA3 = b.grant(F, A2, 'administrator', { after: [gA2] });
		b.revoke(A, gA3, { via: gA, after: [gA3] });
		expect(rolesOf(b)).toEqual([`${tail(F)}:founder`, `${tail(A)}:administrator`, `${tail(A2)}:administrator`, `${tail(M)}:moderator`, `${tail(P)}:publisher`].sort());
	});

	it('lets an administrator moderate the founder, a publisher only its own items, and nobody without a role', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const gP = b.grant(F, P, 'publisher', { after: [gA] });
		const fItem = b.put(F, 'f-item', { after: [gP] });
		const pItem = b.put(P, 'p-item', { via: gP, after: [gP] });
		b.put(P, 'f-item', { via: gP, after: [fItem], name: 'hijacked' });
		b.delete(A, 'f-item', { via: gA, after: [fItem] });
		b.put(X, 'x-item', { after: [pItem] });
		b.put(P, 'p-item', { via: gP, after: [pItem], name: 'p-item-2' });
		expect(summary(b.replay()).items).toEqual({ 'f-item': 'deleted', 'p-item': `p-item-2@${tail(P)}` });
	});

	it('lets a moderator handle unprotected items only', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const gM = b.grant(A, M, 'moderator', { via: gA, after: [gA] });
		const gP = b.grant(A, P, 'publisher', { via: gA, after: [gM] });
		const aItem = b.put(A, 'admin-item', { via: gA, after: [gP] });
		const pItem = b.put(P, 'pub-item', { via: gP, after: [gP] });
		b.put(M, 'admin-item', { via: gM, after: [aItem], name: 'moderated' });
		b.put(M, 'pub-item', { via: gM, after: [pItem], name: 'moderated' });
		expect(summary(b.replay()).items).toEqual({ 'admin-item': `admin-item@${tail(A)}`, 'pub-item': `moderated@${tail(P)}` });
	});

	it('judges protection by the role the item was added under, not by a later promotion', () => {
		const b = new DagBuilder(F);
		const gM = b.grant(F, M, 'moderator');
		const gP = b.grant(F, P, 'publisher', { after: [gM] });
		const item = b.put(P, 'item', { via: gP, after: [gP] });
		const gPA = b.grant(F, P, 'administrator', { after: [item] });
		b.delete(M, 'item', { via: gM, after: [gPA] });
		expect(summary(b.replay()).items).toEqual({ item: 'deleted' });
	});
});

describe('items', () => {
	it('lets a concurrent delete win, even over the founder', () => {
		const b = new DagBuilder(F);
		const gP = b.grant(F, P, 'publisher');
		const item = b.put(P, 'item', { via: gP, after: [gP] });
		b.delete(P, 'item', { via: gP, after: [item] });
		b.put(F, 'item', { after: [item], name: 'founder edit' });
		expect(summary(b.replay()).items).toEqual({ item: 'deleted' });
	});

	it('does not let a publisher delete a protected item through a back-dated add of the same content', () => {
		const b = new DagBuilder(F);
		const gP = b.grant(F, P, 'publisher');
		b.put(F, 'item', { after: [gP] });
		// Forged parents: the publisher's add and its delete never saw the founder's item.
		const own = b.put(P, 'item', { via: gP, after: [gP] });
		b.delete(P, 'item', { via: gP, after: [own] });
		for (let seed = 0; seed < 5; seed++) expect(summary(b.replayShuffled(seed)).items).toEqual({ item: `item@${tail(F)}` });
	});

	it("leaves another publisher's add of the same content alive when a publisher deletes its own", () => {
		const b = new DagBuilder(F);
		const gP = b.grant(F, P, 'publisher');
		const gP2 = b.grant(F, P2, 'publisher', { after: [gP] });
		b.put(P2, 'item', { via: gP2, after: [gP2] });
		const own = b.put(P, 'item', { via: gP, after: [gP] });
		b.delete(P, 'item', { via: gP, after: [own] });
		expect(summary(b.replay()).items).toEqual({ item: `item@${tail(P2)}` });
	});

	it('undoes a takeover by a back-dated add of the same content: revoke, delete, add again', () => {
		const [low, high] = P.peerID < P2.peerID ? [P, P2] : [P2, P];
		const b = new DagBuilder(F);
		const gM = b.grant(F, M, 'moderator');
		const gLow = b.grant(F, low, 'publisher', { after: [gM] });
		const gHigh = b.grant(F, high, 'publisher', { after: [gLow] });
		const original = b.put(low, 'item', { via: gLow, after: [gHigh], name: 'original' });
		// Forged parents: the add claims it never saw the item it copies. Among equal roles the higher Peer ID wins.
		const forged = b.put(high, 'item', { via: gHigh, after: [gHigh], name: 'taken' });
		expect(summary(b.replay()).items).toEqual({ item: `taken@${tail(high)}` });
		const revoked = b.revoke(F, gHigh, { after: [original, forged] });
		const removed = b.delete(M, 'item', { via: gM, after: [revoked] });
		b.put(low, 'item', { via: gLow, after: [removed], name: 'original' });
		// The revoked publisher tries again, with forged parents and with honest ones.
		b.put(high, 'item', { via: gHigh, after: [gHigh], name: 'taken again' });
		b.put(high, 'item', { via: gHigh, after: [removed], name: 'taken openly' });
		for (let seed = 0; seed < 20; seed++) expect(summary(b.replayShuffled(seed)).items).toEqual({ item: `original@${tail(low)}` });
	});

	it('replays a long chain of edits by a revoked publisher without running out of stack', () => {
		const b = new DagBuilder(F);
		const g = b.grant(F, P, 'publisher');
		let last = b.put(P, 'item', { via: g, after: [g] });
		last = b.revoke(F, g, { after: [last] });
		for (let i = 0; i < 30_000; i++) last = b.put(P, 'item', { via: g, after: [last], name: `late-${i}` });
		expect(summary(b.replay()).items).toEqual({ item: `item@${tail(P)}` });
	});

	it('deletes for good when a later put knows only one of two concurrent deletes', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const item = b.put(F, 'item', { after: [gA] });
		const d1 = b.delete(F, 'item', { after: [item] });
		b.delete(A, 'item', { via: gA, after: [item] });
		b.put(F, 'item', { after: [d1] });
		expect(summary(b.replay()).items).toEqual({ item: 'deleted' });
	});

	it('resolves concurrent puts by role, then Peer ID, then hash, and a follow-up ends it', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const gP = b.grant(F, P, 'publisher', { after: [gA] });
		const gP2 = b.grant(F, P2, 'publisher', { after: [gP] });
		const base = b.put(F, 'item', { after: [gP2] });
		const byA = b.put(A, 'item', { via: gA, after: [base], name: 'admin' });
		const byF = b.put(F, 'item', { after: [base], name: 'founder' });
		expect(summary(b.replay()).items).toEqual({ item: `founder@${tail(F)}` });
		b.put(A, 'item', { via: gA, after: [byA, byF], name: 'follow-up' });
		expect(summary(b.replay()).items).toEqual({ item: `follow-up@${tail(F)}` });
		const two = new DagBuilder(F);
		const tP = two.grant(F, P, 'publisher');
		const tP2 = two.grant(F, P2, 'publisher', { after: [tP] });
		// Two publishers add the same new ID concurrently: both are additions, the higher Peer ID wins.
		two.put(P, 'item', { via: tP, after: [tP2], name: 'P' });
		two.put(P2, 'item', { via: tP2, after: [tP2], name: 'P2' });
		const higher = P.peerID > P2.peerID ? 'P' : 'P2';
		for (let seed = 1; seed <= 30; seed++) expect(summary(two.replayShuffled(seed)).items['item']).toStartWith(`${higher}@`);
	});

	it('falls back to the next concurrent put when the winner loses its grant concurrently', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const gP = b.grant(F, P, 'publisher', { after: [gA] });
		const base = b.put(P, 'item', { via: gP, after: [gP] });
		b.put(A, 'item', { via: gA, after: [base], name: 'admin' });
		b.put(P, 'item', { via: gP, after: [base], name: 'publisher' });
		b.revoke(F, gA, { after: [base] });
		expect(summary(b.replay()).items).toEqual({ item: `publisher@${tail(P)}` });
	});

	it('never lets a used ID carry another manifest, not even after a delete', () => {
		const b = new DagBuilder(F);
		const item = b.put(F, 'item', {});
		b.put(F, 'item', { after: [item], manifest: '2', name: 'swapped' });
		const del = b.delete(F, 'item', { after: [item] });
		b.put(F, 'item', { after: [del], manifest: '3' });
		const result = b.replay();
		expect(summary(result).items).toEqual({ item: 'deleted' });
		expect(result.items.get('item')!.manifestHash).toBe('sha256:' + '1'.repeat(64));
	});

	it('re-adds a deleted item for whoever adds it again under the current policy', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const gP = b.grant(F, P, 'publisher', { after: [gA] });
		const gP2 = b.grant(F, P2, 'publisher', { after: [gP] });
		const item = b.put(P, 'item', { via: gP, after: [gP2] });
		const del = b.delete(A, 'item', { via: gA, after: [item] });
		b.put(P2, 'item', { via: gP2, after: [del] });
		expect(summary(b.replay()).items).toEqual({ item: `item@${tail(P2)}` });
	});

	it('under the restore policy, lets only someone allowed to edit foreign items undo a deletion', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const gP = b.grant(F, P, 'publisher', { after: [gA] });
		const item = b.put(P, 'item', { via: gP, after: [gP] });
		const del = b.delete(A, 'item', { via: gA, after: [item] });
		const byP = b.put(P, 'item', { via: gP, after: [del] });
		expect(summary(b.replay(RESTORE)).items).toEqual({ item: 'deleted' });
		b.put(A, 'item', { via: gA, after: [byP] });
		expect(summary(b.replay(RESTORE)).items).toEqual({ item: `item@${tail(P)}` });
		const own = new DagBuilder(F);
		const oP = own.grant(F, P, 'publisher');
		const oItem = own.put(P, 'item', { via: oP, after: [oP] });
		const oDel = own.delete(P, 'item', { via: oP, after: [oItem] });
		own.put(P, 'item', { via: oP, after: [oDel] });
		expect(summary(own.replay(RESTORE)).items).toEqual({ item: `item@${tail(P)}` });
	});
});

describe('replay review findings', () => {
	it('never lets a version of the losing manifest win the card of an ID', () => {
		const [hi, lo] = P.peerID > P2.peerID ? [P, P2] : [P2, P];
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const gHi = b.grant(F, hi, 'publisher', { after: [gA] });
		const gLo = b.grant(F, lo, 'publisher', { after: [gHi] });
		b.put(hi, 'item', { via: gHi, after: [gLo], manifest: '1', name: 'hi' });
		const pLo = b.put(lo, 'item', { via: gLo, after: [gLo], manifest: '2', name: 'lo' });
		b.put(A, 'item', { via: gA, after: [pLo], manifest: '2', name: 'admin-edit-of-lo' });
		const item = b.replay(STRONGEST).items.get('item')!;
		expect(item.manifestHash).toBe('sha256:' + '1'.repeat(64));
		expect(item.live!.body.manifest.hash).toBe(item.manifestHash);
		expect(item.live!.body.name).toBe('hi');
	});

	it('refuses an edit of a live item that changes its manifest', () => {
		const b = new DagBuilder(F);
		const item = b.put(F, 'item', {});
		b.put(F, 'item', { after: [item], manifest: '2', name: 'swapped' });
		expect(summary(b.replay()).items).toEqual({ item: `item@${tail(F)}` });
	});

	it('breaks a tie between two concurrent puts of one author by the event hash', () => {
		const b = new DagBuilder(F);
		const base = b.put(F, 'item', {});
		const one = b.put(F, 'item', { after: [base], name: 'one' });
		const two = b.put(F, 'item', { after: [base], name: 'two' });
		expect(summary(b.replay()).items['item']).toBe(`${one > two ? 'one' : 'two'}@${tail(F)}`);
	});

	it('replays thousands of edits of one item in well under a second', () => {
		const b = new DagBuilder(F);
		let last = b.put(F, 'item', {});
		for (let i = 0; i < 3000; i++) last = b.put(F, 'item', { after: [last], name: `edit-${i}` });
		const started = performance.now();
		expect(summary(b.replay()).items).toEqual({ item: `edit-2999@${tail(F)}` });
		expect(performance.now() - started).toBeLessThan(1000);
	});

	it('keeps a moderator from adding items when the policy says so', () => {
		const b = new DagBuilder(F);
		const gM = b.grant(F, M, 'moderator');
		b.put(M, 'item', { via: gM, after: [gM] });
		expect(Object.keys(summary(b.replay()).items)).toEqual(['item']);
		expect(Object.keys(summary(b.replay({ ...CATALOG_POLICY, moderatorMayAdd: false })).items)).toEqual([]);
	});
});

describe('concurrent first adds of one ID with different manifests', () => {
	/** P's grant predates V's item; P then signs a back-dated add of the same ID with other content. */
	function hijack(): { b: DagBuilder; gP: string; gV: string; legitEdit: string; evil: string; gM: string } {
		const b = new DagBuilder(F);
		const gM = b.grant(F, M, 'moderator');
		const gP = b.grant(F, P, 'publisher', { after: [gM] });
		const gV = b.grant(F, P2, 'publisher', { after: [gP] });
		const legit = b.put(P2, 'item', { via: gV, after: [gV], manifest: 'a', name: 'legit' });
		const legitEdit = b.put(P2, 'item', { via: gV, after: [legit], manifest: 'a', name: 'legit2' });
		const evil = b.put(P, 'item', { via: gP, after: [gP], manifest: 'b', name: 'evil' });
		return { b, gP, gV, legitEdit, evil, gM };
	}

	it('never lets a lower role contest an add of a higher one', () => {
		const b = new DagBuilder(F);
		const gP = b.grant(F, P, 'publisher');
		b.put(F, 'item', { after: [gP], manifest: 'a', name: 'founder' });
		b.put(P, 'item', { via: gP, after: [gP], manifest: 'b', name: 'evil' });
		const item = b.replay().items.get('item')!;
		expect(item.deleted).toBe(false);
		expect(item.live!.body.name).toBe('founder');
	});

	it('never lets a moderator swap a publisher item for its own content with a back-dated add', () => {
		const b = new DagBuilder(F);
		const gM = b.grant(F, M, 'moderator');
		const gP = b.grant(F, P, 'publisher', { after: [gM] });
		b.put(P, 'item', { via: gP, after: [gP], manifest: 'a', name: 'legit' });
		b.put(M, 'item', { via: gM, after: [gM], manifest: 'b', name: 'evil' });
		expect(b.replay().items.get('item')!.deleted).toBe(true);
	});

	it('keeps an ID that ended in a conflict unused even for a back-dated add of a higher role', () => {
		const { b, legitEdit, evil, gM } = hijack();
		const gA = b.grant(F, A, 'administrator', { after: [gM] });
		const removed = b.delete(A, 'item', { via: gA, after: [evil, legitEdit, gA] });
		const backdated = b.put(M, 'item', { via: gM, after: [gM], manifest: 'c', name: 'moderator' });
		const follow = b.put(M, 'item', { via: gM, after: [backdated, removed], manifest: 'c', name: 'moderator2' });
		const result = b.replay();
		expect(result.valid.has(follow)).toBe(false);
		expect(result.items.get('item')!.live).toBeUndefined();
	});

	it("keeps an administrator's add that a moderator ending a conflict never saw and could not have removed", () => {
		const { b, legitEdit, evil, gM } = hijack();
		const gA = b.grant(F, A, 'administrator', { after: [gM] });
		const moderated = b.delete(M, 'item', { via: gM, after: [evil, legitEdit] });
		const concurrent = b.put(A, 'item', { via: gA, after: [gA], manifest: 'c', name: 'admin' });
		b.put(A, 'item', { via: gA, after: [concurrent, moderated], manifest: 'c', name: 'admin2' });
		expect(summary(b.replay()).items).toEqual({ item: `admin2@${tail(A)}` });
	});

	it('keeps an ID that ended in a conflict unused, whichever manifest comes back', () => {
		const { b, gV, gP, legitEdit, evil, gM } = hijack();
		const moderated = b.delete(M, 'item', { via: gM, after: [evil, legitEdit] });
		const legitAgain = b.put(P2, 'item', { via: gV, after: [moderated], manifest: 'a', name: 'legit3' });
		const evilAgain = b.put(P, 'item', { via: gP, after: [moderated], manifest: 'b', name: 'evil3' });
		const result = b.replay();
		expect(result.valid.has(moderated)).toBe(true);
		expect(result.valid.has(legitAgain)).toBe(false);
		expect(result.valid.has(evilAgain)).toBe(false);
		expect(result.items.get('item')!.deleted).toBe(true);
	});

	it('hides the item instead of letting the back-dated add replace its content', () => {
		const { b } = hijack();
		const item = b.replay().items.get('item')!;
		expect(item.deleted).toBe(true);
		expect(item.live).toBeUndefined();
	});

	it('under the strongest policy one add wins, which is what the hide policy prevents', () => {
		const { b } = hijack();
		const item = b.replay(STRONGEST).items.get('item')!;
		expect(item.deleted).toBe(false);
		expect(['legit2', 'evil']).toContain(item.live!.body.name);
	});

	it('refuses edits during the conflict and lets a moderator end it by deleting', () => {
		const { b, gP, legitEdit, evil, gM } = hijack();
		const edit = b.put(P, 'item', { via: gP, after: [evil, legitEdit], manifest: 'b', name: 'evil2' });
		const own = b.delete(P, 'item', { via: gP, after: [evil, legitEdit] });
		const moderated = b.delete(M, 'item', { via: gM, after: [evil, legitEdit] });
		const result = b.replay();
		expect(result.valid.has(edit)).toBe(false);
		// The attacker alone cannot clear a conflict that includes someone else's add.
		expect(result.valid.has(own)).toBe(false);
		expect(result.valid.has(moderated)).toBe(true);
		expect(result.items.get('item')!.deleted).toBe(true);
	});
});

describe('replay cost against floods', () => {
	it('still ends a role given up many times over, and stays fast', () => {
		const b = new DagBuilder(F);
		const g = b.grant(F, P, 'publisher');
		let head = b.put(P, 'x0', { via: g, after: [g] });
		for (let i = 1; i < 2000; i++) head = b.put(P, `x${i}`, { via: g, after: [head] });
		const renounces = Array.from({ length: 400 }, () => b.revoke(P, g, { via: g, after: [head] }));
		const late = b.put(P, 'late', { via: g, after: renounces });
		const start = performance.now();
		const result = b.replay();
		expect(performance.now() - start).toBeLessThan(2000);
		expect(result.valid.has(head)).toBe(true);
		expect(result.valid.has(late)).toBe(false);
		expect(summary(result).roles).toEqual([`${tail(F)}:founder`]);
	});

	it('replays thousands of edits of one item in linear-ish time', () => {
		const b = new DagBuilder(F);
		const g = b.grant(F, P, 'publisher');
		let last = b.put(P, 'item', { via: g, after: [g] });
		for (let i = 0; i < 8000; i++) last = b.put(P, 'item', { via: g, after: [last], name: `n${i}` });
		const start = performance.now();
		const item = b.replay().items.get('item')!;
		expect(performance.now() - start).toBeLessThan(2000);
		expect(item.live!.body.name).toBe('n7999');
	});
});

describe('custom categories', () => {
	const C1 = '1'.repeat(32);
	const C2 = '2'.repeat(32);
	const categoriesOf = (b: DagBuilder): Record<string, string> => Object.fromEntries(b.replay().categories);

	it('are created, renamed and deleted by the founder and administrators', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const create = b.category(F, C1, 'Films', { after: [gA] });
		const other = b.category(A, C2, 'Music', { via: gA, after: [create] });
		const rename = b.category(A, C1, 'Movies', { via: gA, after: [other] });
		expect(categoriesOf(b)).toEqual({ [C1]: 'Movies', [C2]: 'Music' });
		b.category(F, C2, null, { after: [rename] });
		expect(categoriesOf(b)).toEqual({ [C1]: 'Movies' });
	});

	it('refuses category events of moderators, publishers and members without a role', () => {
		const b = new DagBuilder(F);
		const gM = b.grant(F, M, 'moderator');
		const gP = b.grant(F, P, 'publisher', { after: [gM] });
		const create = b.category(F, C1, 'Films', { after: [gP] });
		const byModerator = b.category(M, C1, 'Renamed by moderator', { via: gM, after: [create] });
		const byPublisher = b.category(P, C2, 'Publisher category', { via: gP, after: [create] });
		const byMember = b.category(X, C1, null, { after: [create] });
		const result = b.replay();
		for (const hash of [byModerator, byPublisher, byMember]) expect(result.valid.has(hash)).toBe(false);
		expect(Object.fromEntries(result.categories)).toEqual({ [C1]: 'Films' });
	});

	it('lets a concurrent delete win over a rename, and a later rename bring the category back', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const create = b.category(F, C1, 'Films', { after: [gA] });
		const rename = b.category(F, C1, 'Movies', { after: [create] });
		const del = b.category(A, C1, null, { via: gA, after: [create] });
		expect(categoriesOf(b)).toEqual({});
		for (let seed = 1; seed <= 50; seed++) expect(Object.fromEntries(b.replayShuffled(seed).categories)).toEqual({});
		b.category(A, C1, 'Cinema', { via: gA, after: [rename, del] });
		expect(categoriesOf(b)).toEqual({ [C1]: 'Cinema' });
	});

	it('resolves concurrent renames by role, then Peer ID, then event hash', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const gA2 = b.grant(F, A2, 'administrator', { after: [gA] });
		const create = b.category(A, C1, 'Films', { via: gA, after: [gA2] });
		b.category(A, C1, 'By A', { via: gA, after: [create] });
		b.category(F, C1, 'By founder', { after: [create] });
		expect(categoriesOf(b)).toEqual({ [C1]: 'By founder' });

		const peers = new DagBuilder(F);
		const pA = peers.grant(F, A, 'administrator');
		const pA2 = peers.grant(F, A2, 'administrator', { after: [pA] });
		const base = peers.category(F, C1, 'Films', { after: [pA2] });
		peers.category(A, C1, 'By A', { via: pA, after: [base] });
		peers.category(A2, C1, 'By A2', { via: pA2, after: [base] });
		const higher = Buffer.compare(Buffer.from(peerIdFromString(A.peerID).toMultihash().bytes), Buffer.from(peerIdFromString(A2.peerID).toMultihash().bytes)) > 0 ? 'By A' : 'By A2';
		for (let seed = 1; seed <= 50; seed++) expect(Object.fromEntries(peers.replayShuffled(seed).categories)).toEqual({ [C1]: higher });

		const same = new DagBuilder(F);
		const first = same.category(F, C1, 'Films');
		const one = same.category(F, C1, 'One', { after: [first] });
		const two = same.category(F, C1, 'Two', { after: [first] });
		expect(Object.fromEntries(same.replay().categories)).toEqual({ [C1]: one > two ? 'One' : 'Two' });
	});

	it('drops a rename signed concurrently with the revocation of its grant, keeps one signed before it', () => {
		const b = new DagBuilder(F);
		const gA = b.grant(F, A, 'administrator');
		const before = b.category(A, C1, 'Before', { via: gA, after: [gA] });
		const revoke = b.revoke(F, gA, { after: [before] });
		const concurrent = b.category(A, C1, 'Concurrent', { via: gA, after: [before] });
		const backdated = b.category(A, C2, 'Backdated', { via: gA, after: [gA] });
		const result = b.replay();
		expect(result.valid.has(revoke)).toBe(true);
		expect(result.valid.has(concurrent)).toBe(false);
		expect(result.valid.has(backdated)).toBe(false);
		expect(Object.fromEntries(result.categories)).toEqual({ [C1]: 'Before' });
	});

	it('keeps an item event unchanged while its category is deleted', () => {
		const b = new DagBuilder(F);
		const gP = b.grant(F, P, 'publisher');
		const create = b.category(F, C1, 'Films', { after: [gP] });
		const put = b.put(P, 'item', { via: gP, after: [create], category: C1 });
		b.category(F, C1, null, { after: [put] });
		const result = b.replay();
		expect(result.items.get('item')!.live!.body.category).toBe(C1);
		expect(result.categories.has(C1)).toBe(false);
	});

	it('changes an item category as an item edit: own item by its publisher, a foreign one only with the right', () => {
		const b = new DagBuilder(F);
		const gM = b.grant(F, M, 'moderator');
		const gP = b.grant(F, P, 'publisher', { after: [gM] });
		const gP2 = b.grant(F, P2, 'publisher', { after: [gP] });
		const create = b.category(F, C1, 'Films', { after: [gP2] });
		const fItem = b.put(F, 'f-item', { after: [create] });
		const pItem = b.put(P, 'p-item', { via: gP, after: [create] });
		const own = b.put(P, 'p-item', { via: gP, after: [pItem], category: C1 });
		const foreign = b.put(P2, 'p-item', { via: gP2, after: [own], category: C2 });
		const protectedEdit = b.put(M, 'f-item', { via: gM, after: [fItem], category: C1 });
		const result = b.replay();
		expect(result.valid.has(own)).toBe(true);
		expect(result.valid.has(foreign)).toBe(false);
		expect(result.valid.has(protectedEdit)).toBe(false);
		expect(result.items.get('p-item')!.live!.body.category).toBe(C1);
	});

	it('replays a long chain of renames quickly', () => {
		const b = new DagBuilder(F);
		let last = b.category(F, C1, 'n');
		for (let i = 0; i < 2000; i++) last = b.category(F, C1, `n${i}`, { after: [last] });
		const start = performance.now();
		const result = b.replay();
		expect(performance.now() - start).toBeLessThan(2000);
		expect(result.categories.get(C1)).toBe('n1999');
	});
});
