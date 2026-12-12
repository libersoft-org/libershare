import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ErrorCodes } from '@shared';
import { catalogGenesisHash } from '../../../src/catalog/catalog-event.ts';
import { CATALOG_REPORT_LIMITS } from '../../../src/catalog/catalog-limits.ts';
import { createReport, envelopeFor } from '../../../src/catalog/catalog-report.ts';
import { CatalogReportService } from '../../../src/catalog/catalog-report-service.ts';
import { dueDeliveries, insertInboxReport } from '../../../src/db/catalog-reports.ts';
import { initCatalogTables, type CatalogKey } from '../../../src/db/catalog.ts';
import { identity, NETWORK_A, type TestIdentity } from './helpers.ts';
import { memoryStreamPair } from './memory-stream.ts';

const founder = await identity(100);
const admin = await identity(101);
const moderator = await identity(102);
const publisher = await identity(103);
const outsider = await identity(104);
const KEY: CatalogKey = { networkID: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A) };
const LISH = 'item-1';
const MANIFEST = 'sha256:' + '2'.repeat(64);

interface Node {
	readonly who: TestIdentity;
	readonly db: Database;
	readonly service: CatalogReportService;
	readonly events: Array<Record<string, unknown>>;
	online: boolean;
	loaded: boolean;
	onUnseal?: () => void;
	gone: boolean;
	known: boolean;
}

const services: CatalogReportService[] = [];
const clock = { t: Date.parse('2026-11-02T10:00:00.000Z') };
let nodes = new Map<string, Node>();

function setRoles(db: Database, roles: Array<[TestIdentity, string]>): void {
	db.run('DELETE FROM catalog_roles');
	roles.forEach(([who, role], i) => db.run('INSERT INTO catalog_roles (network_id, genesis, subject, role, grant_hash) VALUES (?, ?, ?, ?, ?)', [KEY.networkID, KEY.genesis, who.peerID, role, role === 'founder' ? 'genesis' : `sha256:${String(i).repeat(64)}`]));
}

const ROLES: Array<[TestIdentity, string]> = [
	[founder, 'founder'],
	[admin, 'administrator'],
	[moderator, 'moderator'],
	[publisher, 'publisher'],
];

function addNode(who: TestIdentity, roles: Array<[TestIdentity, string]> = ROLES): Node {
	const db = new Database(':memory:');
	initCatalogTables(db);
	setRoles(db, roles);
	db.run('INSERT INTO catalog_entries (network_id, genesis, lish_id, manifest_hash, deleted, name) VALUES (?, ?, ?, ?, 0, ?)', [KEY.networkID, KEY.genesis, LISH, MANIFEST, 'Some item']);
	const events: Array<Record<string, unknown>> = [];
	const node: Node = { who, db, events, online: true, loaded: true, gone: false, known: true, service: undefined as unknown as CatalogReportService };
	const service = new CatalogReportService({
		db,
		keyOf: id => (id === NETWORK_A && !node.gone ? KEY : null),
		networkIDs: () => [NETWORK_A],
		writable: () => node.loaded,
		rolesFinal: () => node.loaded,
		emit: (_event, data) => void events.push(data),
		now: () => clock.t,
		random: () => 0.5,
		getNetwork: () => ({
			signAsNode: who.signer.signAsNode,
			async unsealAsNode(sealed) {
				node.onUnseal?.();
				return who.unsealAsNode(sealed);
			},
			getNodeInfo: () => (node.known ? { peerID: who.peerID } : null),
			getTopicPeers: () => [...nodes.keys()],
			getRecentTopicMembers: () => [],
			async dialProtocolByPeerId(peer) {
				const target = nodes.get(peer);
				if (!target || !target.online) throw new Error('peer unreachable');
				const [near, far] = memoryStreamPair();
				void target.service.serve(far, who.peerID, new AbortController().signal);
				return { stream: near };
			},
		}),
	});
	(node as { service: CatalogReportService }).service = service;
	nodes.set(who.peerID, node);
	service.start();
	services.push(service);
	return node;
}

function world(roles: Array<[TestIdentity, string]> = ROLES): Record<'founder' | 'admin' | 'moderator' | 'publisher' | 'outsider', Node> {
	return { founder: addNode(founder, roles), admin: addNode(admin, roles), moderator: addNode(moderator, roles), publisher: addNode(publisher, roles), outsider: addNode(outsider, roles) };
}

/** Let the running pass and the one it may have queued finish. */
async function settle(node: Node): Promise<void> {
	for (let i = 0; i < 6; i++) {
		await (node.service as unknown as { ticking: Promise<void> | null }).ticking;
		await Bun.sleep(5);
	}
}

const inbox = (node: Node) => node.service.reports(NETWORK_A).inbox;
const outbox = (node: Node) => node.service.reports(NETWORK_A).outbox;
const states = (node: Node) => Object.fromEntries(outbox(node)[0]!.deliveries.map(d => [d.recipient, d.state]));

afterEach(async () => {
	await Promise.all(services.splice(0).map(service => service.stop()));
	nodes = new Map();
	clock.t = Date.parse('2026-11-02T10:00:00.000Z');
});

describe('report recipients', () => {
	it('are the holders of a role with the right to receive reports, best role first, never the node itself', () => {
		const { publisher: sender, founder: top } = world();
		expect(sender.service.recipientsOf(KEY)).toEqual([founder.peerID, admin.peerID, moderator.peerID]);
		expect(top.service.recipientsOf(KEY)).toEqual([admin.peerID, moderator.peerID]);
	});

	it('follow role changes: a revoked moderator stops being a recipient, a new administrator becomes one', () => {
		const { publisher: sender } = world();
		setRoles(sender.db, [ROLES[0]!, ROLES[1]!, ROLES[3]!]);
		expect(sender.service.recipientsOf(KEY)).toEqual([founder.peerID, admin.peerID]);
		setRoles(sender.db, [...ROLES, [outsider, 'administrator']]);
		expect(sender.service.recipientsOf(KEY)).toContain(outsider.peerID);
		expect(sender.service.recipientsOf(KEY)).not.toContain(publisher.peerID);
	});

	it('count a holder of several roles once, at the highest', () => {
		const { publisher: sender } = world();
		setRoles(sender.db, [...ROLES, [moderator, 'administrator']]);
		expect(sender.service.recipientsOf(KEY)).toHaveLength(3);
		expect(sender.service.recipientsOf(KEY)[0]).toBe(founder.peerID);
		expect(sender.service.recipientsOf(KEY).filter(peer => peer === moderator.peerID)).toHaveLength(1);
	});
});

describe('sending a report', () => {
	it('reaches the founder, the administrator and the moderator, and nobody else', async () => {
		const n = world();
		const sent = await n.publisher.service.report(NETWORK_A, LISH, 'Contains a virus.');
		expect(sent.deliveries.map(d => d.recipient).sort()).toEqual([founder.peerID, admin.peerID, moderator.peerID].sort());
		await settle(n.publisher);
		expect(states(n.publisher)).toEqual({ [founder.peerID]: 'delivered', [admin.peerID]: 'delivered', [moderator.peerID]: 'delivered' });
		for (const node of [n.founder, n.admin, n.moderator]) {
			expect(inbox(node)).toHaveLength(1);
			expect(inbox(node)[0]).toMatchObject({ id: sent.id, reporter: publisher.peerID, lishID: LISH, itemName: 'Some item', manifestHash: MANIFEST, reason: 'Contains a virus.' });
		}
		expect(inbox(n.publisher)).toHaveLength(0);
		expect(inbox(n.outsider)).toHaveLength(0);
		expect(n.founder.events.length).toBeGreaterThan(0);
	});

	it('is refused before the whole log is loaded, for a deleted item, and when nobody could receive it', async () => {
		const n = world();
		n.publisher.loaded = false;
		await expect(n.publisher.service.report(NETWORK_A, LISH, 'x')).rejects.toMatchObject({ code: ErrorCodes.CATALOG_NOT_LOADED });
		n.publisher.loaded = true;
		await expect(n.publisher.service.report(NETWORK_A, 'missing', 'x')).rejects.toMatchObject({ code: ErrorCodes.CATALOG_ITEM_NOT_FOUND });
		n.publisher.db.run('UPDATE catalog_entries SET deleted = 1');
		await expect(n.publisher.service.report(NETWORK_A, LISH, 'x')).rejects.toMatchObject({ code: ErrorCodes.CATALOG_ITEM_NOT_FOUND });
		n.publisher.db.run('UPDATE catalog_entries SET deleted = 0');
		setRoles(n.publisher.db, [[publisher, 'founder']]);
		await expect(n.publisher.service.report(NETWORK_A, LISH, 'x')).rejects.toMatchObject({ code: ErrorCodes.CATALOG_NO_REPORT_RECIPIENT });
		await expect(n.publisher.service.report('f'.repeat(64), LISH, 'x')).rejects.toMatchObject({ code: ErrorCodes.CATALOG_NOT_FOUND });
	});

	it('does not queue a report after leaving the network during signing', async () => {
		const { publisher: node } = world();
		const sending = node.service.report(NETWORK_A, LISH, 'x');
		node.gone = true;
		await expect(sending).rejects.toMatchObject({ code: ErrorCodes.CATALOG_NOT_FOUND });
		expect(node.db.query('SELECT COUNT(*) AS c FROM catalog_report_outbox').get()).toEqual({ c: 0 });
	});

	it('keeps at most as many undelivered reports as the limit allows', async () => {
		const n = world();
		for (const peer of [n.founder, n.admin, n.moderator]) peer.online = false;
		for (let i = 0; i < CATALOG_REPORT_LIMITS.maxPendingPerNetwork; i++) await n.publisher.service.report(NETWORK_A, LISH, `reason ${i}`);
		await expect(n.publisher.service.report(NETWORK_A, LISH, 'one too many')).rejects.toMatchObject({ code: ErrorCodes.CATALOG_REPORT_QUEUE_FULL });
	});
});

describe('delivery bookkeeping', () => {
	it('tracks every recipient on its own: one acknowledgement does not end delivery to the others', async () => {
		const n = world();
		n.moderator.online = false;
		const sent = await n.publisher.service.report(NETWORK_A, LISH, 'Contains a virus.');
		await settle(n.publisher);
		expect(states(n.publisher)).toEqual({ [founder.peerID]: 'delivered', [admin.peerID]: 'delivered', [moderator.peerID]: 'pending' });
		const pending = outbox(n.publisher)[0]!.deliveries.find(d => d.recipient === moderator.peerID)!;
		expect(pending).toMatchObject({ attempts: 1, nextAttemptAt: clock.t + CATALOG_REPORT_LIMITS.retryBaseMs });
		expect(pending.lastError).toContain('unreachable');
		expect(inbox(n.moderator)).toHaveLength(0);

		// Nothing is retried before the backoff has passed.
		await n.publisher.service.tick();
		await settle(n.publisher);
		expect(outbox(n.publisher)[0]!.deliveries.find(d => d.recipient === moderator.peerID)!.attempts).toBe(1);

		// The wait doubles with every failed attempt.
		clock.t += CATALOG_REPORT_LIMITS.retryBaseMs;
		await n.publisher.service.tick();
		await settle(n.publisher);
		expect(outbox(n.publisher)[0]!.deliveries.find(d => d.recipient === moderator.peerID)).toMatchObject({ attempts: 2, nextAttemptAt: clock.t + 2 * CATALOG_REPORT_LIMITS.retryBaseMs });

		// The recipient comes back and receives the very same report.
		n.moderator.online = true;
		clock.t += 2 * CATALOG_REPORT_LIMITS.retryBaseMs;
		await n.publisher.service.tick();
		await settle(n.publisher);
		expect(states(n.publisher)[moderator.peerID]).toBe('delivered');
		expect(inbox(n.moderator).map(r => r.id)).toEqual([sent.id]);
		expect(inbox(n.founder)).toHaveLength(1);
	});

	it('caps the backoff', async () => {
		const n = world();
		n.moderator.online = false;
		await n.publisher.service.report(NETWORK_A, LISH, 'x');
		for (let i = 0; i < 20; i++) {
			await settle(n.publisher);
			clock.t += CATALOG_REPORT_LIMITS.retryMaxMs;
			await n.publisher.service.tick();
		}
		await settle(n.publisher);
		const delivery = outbox(n.publisher)[0]!.deliveries.find(d => d.recipient === moderator.peerID)!;
		expect(delivery.nextAttemptAt! - clock.t).toBeLessThanOrEqual(CATALOG_REPORT_LIMITS.retryMaxMs);
	});

	it('recomputes recipients on every retry: a revoked one is dropped, a new one is added', async () => {
		const n = world();
		n.moderator.online = false;
		n.outsider.online = false;
		await n.publisher.service.report(NETWORK_A, LISH, 'x');
		await settle(n.publisher);
		setRoles(n.publisher.db, [ROLES[0]!, ROLES[1]!, ROLES[3]!, [outsider, 'moderator']]);
		await n.publisher.service.tick();
		await settle(n.publisher);
		expect(states(n.publisher)).toEqual({ [founder.peerID]: 'delivered', [admin.peerID]: 'delivered', [moderator.peerID]: 'dropped', [outsider.peerID]: 'pending' });
		setRoles(n.outsider.db, [...ROLES, [outsider, 'moderator']]);
		n.outsider.online = true;
		clock.t += CATALOG_REPORT_LIMITS.retryBaseMs;
		await n.publisher.service.tick();
		await settle(n.publisher);
		expect(states(n.publisher)[outsider.peerID]).toBe('delivered');
		expect(inbox(n.moderator)).toHaveLength(0);
		expect(inbox(n.outsider)).toHaveLength(1);
	});

	it('keeps a pending recipient while the library is loaded again and nobody holds a role yet', async () => {
		const n = world();
		n.moderator.online = false;
		await n.publisher.service.report(NETWORK_A, LISH, 'x');
		await settle(n.publisher);
		// A reset: the roles are gone until the log is back.
		n.publisher.loaded = false;
		setRoles(n.publisher.db, []);
		await n.publisher.service.tick();
		await settle(n.publisher);
		expect(states(n.publisher)[moderator.peerID]).toBe('pending');
		n.publisher.loaded = true;
		setRoles(n.publisher.db, ROLES);
		n.moderator.online = true;
		clock.t += CATALOG_REPORT_LIMITS.retryBaseMs;
		await n.publisher.service.tick();
		await settle(n.publisher);
		expect(states(n.publisher)[moderator.peerID]).toBe('delivered');
	});

	it('defers delivery while the sender cannot rely on its local copy of the roles', async () => {
		const n = world();
		n.moderator.online = false;
		await n.publisher.service.report(NETWORK_A, LISH, 'x');
		await settle(n.publisher);
		n.publisher.loaded = false;
		n.moderator.online = true;
		clock.t += CATALOG_REPORT_LIMITS.retryBaseMs;
		await n.publisher.service.tick();
		expect(inbox(n.moderator)).toHaveLength(0);
		expect(outbox(n.publisher)[0]!.deliveries.find(d => d.recipient === moderator.peerID)).toMatchObject({ attempts: 1, state: 'pending' });
		n.publisher.loaded = true;
		clock.t += CATALOG_REPORT_LIMITS.tickMs;
		await n.publisher.service.tick();
		expect(inbox(n.moderator)).toHaveLength(1);
	});

	it('sends nothing to a recipient revoked while it was being dialed', async () => {
		const n = world();
		// The moderator's role goes exactly while the reporter dials it.
		Object.defineProperty(n.moderator, 'online', {
			get() {
				setRoles(n.publisher.db, [ROLES[0]!, ROLES[1]!, ROLES[3]!]);
				return true;
			},
		});
		await n.publisher.service.report(NETWORK_A, LISH, 'x');
		await settle(n.publisher);
		expect(inbox(n.moderator)).toHaveLength(0);
		expect(inbox(n.founder)).toHaveLength(1);
	});

	it('does not take back a report already received when the role is removed afterwards', async () => {
		const n = world();
		await n.publisher.service.report(NETWORK_A, LISH, 'x');
		await settle(n.publisher);
		setRoles(n.publisher.db, [ROLES[0]!, ROLES[1]!, ROLES[3]!]);
		await n.publisher.service.tick();
		expect(states(n.publisher)[moderator.peerID]).toBe('delivered');
		expect(inbox(n.moderator)).toHaveLength(1);
	});

	it('gives up on a recipient after the time to live', async () => {
		const n = world();
		n.moderator.online = false;
		await n.publisher.service.report(NETWORK_A, LISH, 'x');
		await settle(n.publisher);
		clock.t += CATALOG_REPORT_LIMITS.ttlMs;
		await n.publisher.service.tick();
		await settle(n.publisher);
		expect(states(n.publisher)).toEqual({ [founder.peerID]: 'delivered', [admin.peerID]: 'delivered', [moderator.peerID]: 'expired' });
	});

	it('keeps retrying a recipient that answers with a refusal', async () => {
		const n = world();
		setRoles(n.moderator.db, [ROLES[0]!, ROLES[1]!, ROLES[3]!]);
		await n.publisher.service.report(NETWORK_A, LISH, 'x');
		await settle(n.publisher);
		const delivery = outbox(n.publisher)[0]!.deliveries.find(d => d.recipient === moderator.peerID)!;
		expect(delivery.state).toBe('pending');
		expect(delivery.lastError).toContain('not-authorized');
		expect(inbox(n.moderator)).toHaveLength(0);
	});
});

describe('receiving a report', () => {
	async function envelopeTo(recipient: TestIdentity, from: TestIdentity = publisher, content = { lishID: LISH, manifestHash: MANIFEST, name: 'Some item', reason: 'Bad.' }) {
		const created = await createReport(from.signer, { catalog: NETWORK_A, genesis: KEY.genesis, created: new Date(clock.t).toISOString(), content });
		return envelopeFor(created, recipient.peerID);
	}

	it('stores a report once and acknowledges a repeat', async () => {
		const { moderator: node } = world();
		const envelope = await envelopeTo(moderator);
		const first = await node.service.receive(publisher.peerID, envelope);
		const second = await node.service.receive(publisher.peerID, envelope);
		expect(first).toEqual(second);
		expect('ack' in first).toBe(true);
		expect(inbox(node)).toHaveLength(1);
	});

	it('refuses what is not for this node, not from its own sender, not from a member or not signed by the sender', async () => {
		const { moderator: node } = world();
		const envelope = await envelopeTo(moderator);
		expect(await node.service.receive(publisher.peerID, await envelopeTo(admin))).toEqual({ error: 'not-recipient' });
		expect(await node.service.receive(admin.peerID, envelope)).toEqual({ error: 'invalid' });
		expect(await node.service.receive(publisher.peerID, { ...envelope, catalog: 'c'.repeat(64) })).toEqual({ error: 'unknown-catalog' });
		expect(await node.service.receive(publisher.peerID, { ...envelope, genesis: 'sha256:' + '0'.repeat(64) })).toEqual({ error: 'unknown-catalog' });
		expect(await node.service.receive(publisher.peerID, { ...envelope, created: '2026-11-02T10:00:09.000Z' })).toEqual({ error: 'invalid' });
		expect(await node.service.receive(publisher.peerID, { ...envelope, extra: true })).toEqual({ error: 'invalid' });
		expect(await node.service.receive(publisher.peerID, 'garbage')).toEqual({ error: 'invalid' });
		nodes.delete(publisher.peerID);
		expect(await node.service.receive(publisher.peerID, envelope)).toEqual({ error: 'not-member' });
		expect(inbox(node)).toHaveLength(0);
	});

	it('refuses a node that does not hold a role with the right to receive reports', async () => {
		const { publisher: node } = world();
		expect(await node.service.receive(admin.peerID, await envelopeTo(publisher, admin))).toEqual({ error: 'not-authorized' });
		expect(inbox(node)).toHaveLength(0);
	});

	it('limits reports per sender and per inbox before spending work on them', async () => {
		const { moderator: node } = world();
		const answers: unknown[] = [];
		for (let i = 0; i < CATALOG_REPORT_LIMITS.inboundPerSenderPerHour + 2; i++) answers.push(await node.service.receive(publisher.peerID, 'garbage'));
		expect(answers.slice(-2)).toEqual([{ error: 'busy' }, { error: 'busy' }]);
		expect(answers[0]).toEqual({ error: 'invalid' });
		clock.t += 3_600_000;
		expect(await node.service.receive(publisher.peerID, await envelopeTo(moderator))).toHaveProperty('ack');
	});

	it('keeps one report per reporter and item, the newest', async () => {
		const { moderator: node } = world();
		await node.service.receive(publisher.peerID, await envelopeTo(moderator, publisher, { lishID: LISH, manifestHash: MANIFEST, name: 'Some item', reason: 'first' }));
		clock.t += 1000;
		await node.service.receive(publisher.peerID, await envelopeTo(moderator, publisher, { lishID: LISH, manifestHash: MANIFEST, name: 'Some item', reason: 'second' }));
		expect(inbox(node).map(r => r.reason)).toEqual(['second']);
	});

	it('evicts the oldest report when a cap is reached instead of refusing the new one', async () => {
		const { moderator: node } = world();
		let counter = 0;
		const fill = (reporter: string, count: number, at: number): void => {
			for (let i = 0; i < count; i++) node.db.run('INSERT INTO catalog_report_inbox (id, network_id, genesis, reporter, lish_id, item_name, manifest_hash, reason, reported_at, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [`sha256:${String(++counter).padStart(64, '0')}`, KEY.networkID, KEY.genesis, reporter, `l${i}`, 'n', MANIFEST, 'r', 'now', at + i]);
		};
		fill(admin.peerID, CATALOG_REPORT_LIMITS.inboxCapPerReporter, 1);
		expect(await node.service.receive(admin.peerID, await envelopeTo(moderator, admin))).toHaveProperty('ack');
		expect(inbox(node).filter(r => r.reporter === admin.peerID)).toHaveLength(CATALOG_REPORT_LIMITS.inboxCapPerReporter);
		expect(inbox(node).some(r => r.lishID === 'l0')).toBe(false);

		// Ten reporters fill the whole inbox; a later report still gets in and the oldest one leaves.
		node.db.run('DELETE FROM catalog_report_inbox');
		const total = CATALOG_REPORT_LIMITS.inboxCap;
		for (let r = 0; r < total / CATALOG_REPORT_LIMITS.inboxCapPerReporter; r++) fill(`reporter${r}`.padEnd(20, 'x'), CATALOG_REPORT_LIMITS.inboxCapPerReporter, 1 + r * 1000);
		expect(node.db.query('SELECT COUNT(*) AS c FROM catalog_report_inbox').get()).toEqual({ c: total });
		expect(await node.service.receive(publisher.peerID, await envelopeTo(moderator))).toHaveProperty('ack');
		expect(node.db.query('SELECT COUNT(*) AS c FROM catalog_report_inbox').get()).toEqual({ c: total });
		expect(inbox(node).some(r => r.reporter === publisher.peerID)).toBe(true);
	});

	it('forgets reports after the retention', async () => {
		const { moderator: node } = world();
		await node.service.receive(publisher.peerID, await envelopeTo(moderator));
		clock.t += CATALOG_REPORT_LIMITS.inboxRetentionMs + 1;
		await node.service.tick();
		await settle(node);
		expect(inbox(node)).toHaveLength(0);
	});

	it('does not store a report for a network that was left while it was decrypted', async () => {
		const { moderator: node } = world();
		node.onUnseal = () => (node.gone = true);
		expect(await node.service.receive(publisher.peerID, await envelopeTo(moderator))).toEqual({ error: 'unknown-catalog' });
		expect(node.db.query('SELECT COUNT(*) AS c FROM catalog_report_inbox').get()).toEqual({ c: 0 });
	});

	it('does not acknowledge or store a report when the role was revoked during decryption', async () => {
		const { moderator: node } = world();
		node.onUnseal = () => setRoles(node.db, [[founder, 'founder']]);
		expect(await node.service.receive(publisher.peerID, await envelopeTo(moderator))).toEqual({ error: 'not-authorized' });
		expect(inbox(node)).toHaveLength(0);
	});

	it('gives no stream slot to a peer that is not a member', async () => {
		const { moderator: node } = world();
		const [near, far] = memoryStreamPair();
		const aborted = new Promise<boolean>(resolve => {
			(far as unknown as { abort: () => void }).abort = () => resolve(true);
		});
		await node.service.serve(far, 'stranger-peer', new AbortController().signal);
		expect(await aborted).toBe(true);
		void near;
	});
});

describe('sending details', () => {
	it('reports an item whose name has control characters, a lone surrogate or is far too long', async () => {
		const n = world();
		n.publisher.db.run('UPDATE catalog_entries SET name = ?', ['\u0001'.repeat(1024) + '\ud800']);
		await n.publisher.service.report(NETWORK_A, LISH, 'x');
		await settle(n.publisher);
		expect(inbox(n.founder)[0]!.itemName.length).toBeGreaterThan(0);
		clock.t += 1000;
		n.publisher.db.run('UPDATE catalog_entries SET name = ?', ['ž'.repeat(5000)]);
		await n.publisher.service.report(NETWORK_A, LISH, 'y');
		await settle(n.publisher);
		expect(inbox(n.founder).find(r => r.reason === 'y')!.itemName).toBe('ž'.repeat(512));
	});

	it('shows the current local name of the item in the outbox and the inbox', async () => {
		const n = world();
		await n.publisher.service.report(NETWORK_A, LISH, 'x');
		await settle(n.publisher);
		n.publisher.db.run("UPDATE catalog_entries SET name = 'Renamed'");
		n.founder.db.run("UPDATE catalog_entries SET name = 'Renamed'");
		expect(outbox(n.publisher)[0]!.itemName).toBe('Renamed');
		expect(inbox(n.founder)[0]).toMatchObject({ localName: 'Renamed', itemName: 'Some item' });
	});

	it('lets only one of two concurrent reports take the last place in the queue', async () => {
		const n = world();
		for (const peer of [n.founder, n.admin, n.moderator]) peer.online = false;
		for (let i = 0; i < CATALOG_REPORT_LIMITS.maxPendingPerNetwork - 1; i++) await n.publisher.service.report(NETWORK_A, LISH, `r${i}`);
		const results = await Promise.allSettled([n.publisher.service.report(NETWORK_A, LISH, 'a'), n.publisher.service.report(NETWORK_A, LISH, 'b')]);
		expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
	});

	it('never has two attempts to one peer in the same batch', async () => {
		const n = world();
		for (const peer of [n.founder, n.admin, n.moderator]) peer.online = false;
		for (let i = 0; i < 6; i++) await n.publisher.service.report(NETWORK_A, LISH, `r${i}`);
		const due = dueDeliveries(n.publisher.db, clock.t + 1_000_000, 50);
		expect(due.map(d => d.recipient).sort()).toEqual([founder.peerID, admin.peerID, moderator.peerID].sort());
	});

	it('does not touch recipients while its own Peer ID is unknown', async () => {
		const n = world();
		for (const peer of [n.founder, n.admin, n.moderator]) peer.online = false;
		await n.publisher.service.report(NETWORK_A, LISH, 'x');
		await settle(n.publisher);
		n.publisher.known = false;
		setRoles(n.publisher.db, [[publisher, 'founder']]);
		await n.publisher.service.tick();
		await settle(n.publisher);
		expect(Object.values(states(n.publisher))).toEqual(['pending', 'pending', 'pending']);
	});

	it('tells the UI only when a delivery state changed', async () => {
		const n = world();
		n.moderator.online = false;
		await n.publisher.service.report(NETWORK_A, LISH, 'x');
		await settle(n.publisher);
		const before = n.publisher.events.length;
		clock.t += CATALOG_REPORT_LIMITS.retryBaseMs;
		await n.publisher.service.tick();
		await settle(n.publisher);
		expect(n.publisher.events.length).toBe(before);
	});
});

describe('report inbox eviction', () => {
	it('pushes out the busiest reporter first when the inbox is full', () => {
		const db = new Database(':memory:');
		initCatalogTables(db);
		const key = { networkID: NETWORK_A, genesis: catalogGenesisHash(NETWORK_A) };
		let n = 0;
		const add = (reporter: string): boolean => {
			n++;
			return insertInboxReport(db, key, { id: `r${n}`, reporter, lishID: `item-${n}`, itemName: 'x', manifestHash: 'sha256:' + '1'.repeat(64), reason: 'r', reportedAt: new Date(n * 1000).toISOString() }, n, { total: 4, perReporter: 10 });
		};
		for (let i = 0; i < 3; i++) add('flooder');
		add('honest');
		expect(add('another')).toBe(true);
		const left = db.query<{ reporter: string; n: number }, []>('SELECT reporter, COUNT(*) AS n FROM catalog_report_inbox GROUP BY reporter ORDER BY reporter').all();
		expect(left).toEqual([
			{ reporter: 'another', n: 1 },
			{ reporter: 'flooder', n: 2 },
			{ reporter: 'honest', n: 1 },
		]);
	});
});
