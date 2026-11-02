import { afterEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ErrorCodes } from '@shared';
import { catalogGenesisHash } from '../../../src/catalog/catalog-event.ts';
import { CATALOG_REPORT_LIMITS } from '../../../src/catalog/catalog-limits.ts';
import { createReport, envelopeFor } from '../../../src/catalog/catalog-report.ts';
import { CatalogReportService } from '../../../src/catalog/catalog-report-service.ts';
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
	const node: Node = { who, db, events, online: true, loaded: true, service: undefined as unknown as CatalogReportService };
	const service = new CatalogReportService({
		db,
		keyOf: id => (id === NETWORK_A ? KEY : null),
		writable: () => node.loaded,
		emit: (_event, data) => void events.push(data),
		now: () => clock.t,
		random: () => 0.5,
		getNetwork: () => ({
			signAsNode: who.signer.signAsNode,
			unsealAsNode: who.unsealAsNode,
			getNodeInfo: () => ({ peerID: who.peerID }),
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

		for (let i = 0; i < CATALOG_REPORT_LIMITS.inboxCapPerReporter; i++) {
			node.db.run('INSERT INTO catalog_report_inbox (id, network_id, genesis, reporter, lish_id, item_name, manifest_hash, reason, reported_at, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [`sha256:${String(i).padStart(64, '0')}`, KEY.networkID, KEY.genesis, admin.peerID, LISH, 'n', MANIFEST, 'r', 'now', clock.t]);
		}
		expect(await node.service.receive(admin.peerID, await envelopeTo(moderator, admin))).toEqual({ error: 'busy' });
		expect(await node.service.receive(publisher.peerID, await envelopeTo(moderator, publisher, { lishID: LISH, manifestHash: MANIFEST, name: 'Other', reason: 'again' }))).toHaveProperty('ack');
	});
});
