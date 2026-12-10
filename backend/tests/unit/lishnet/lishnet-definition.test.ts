import { describe, expect, it } from 'bun:test';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { canonicalJSON, ErrorCodes, toLISHNetworkFile } from '@shared';
import { createNetworkDefinition, deriveNetworkID, verifyNetworkDefinition } from '../../../src/lishnet/lishnet-definition.ts';
import { identity } from '../catalog/helpers.ts';

const owner = await identity(10);
const other = await identity(11);
const content = { name: 'Lab', description: 'Test network', bootstrapPeers: ['/ip4/192.0.2.10/tcp/9090/p2p/' + other.peerID] };
const code = (value: string) => expect.objectContaining({ code: value });

describe('network ID', () => {
	it('is derived from owner and salt by a fixed rule', () => {
		const salt = 'AAAAAAAAAAAAAAAAAAAAAA';
		// Fixed vector: changing the domain prefix or the encoding must break it.
		const expected = new Bun.CryptoHasher('sha256').update('libershare/lishnet-id/v1\n' + canonicalJSON({ owner: owner.peerID, salt })).digest('hex');
		expect(deriveNetworkID(owner.peerID, salt)).toBe(expected);
		expect(deriveNetworkID(other.peerID, salt)).not.toBe(expected);
		expect(deriveNetworkID(owner.peerID, 'AAAAAAAAAAAAAAAAAAAAAB')).not.toBe(expected);
	});
});

describe('network definition', () => {
	it('is created for the given owner with a fresh salt each time', () => {
		const a = createNetworkDefinition(owner.peerID, content);
		const b = createNetworkDefinition(owner.peerID, content);
		expect(a.owner).toBe(owner.peerID);
		expect(a.networkID).toBe(deriveNetworkID(owner.peerID, a.salt));
		expect(a.salt).not.toBe(b.salt);
		expect(a.networkID).not.toBe(b.networkID);
	});

	it('survives export and verification unchanged, with no signature or version in the file', () => {
		const definition = createNetworkDefinition(owner.peerID, content);
		const file = JSON.parse(JSON.stringify(toLISHNetworkFile(definition)));
		expect(Object.keys(file).sort()).toEqual(['bootstrapPeers', 'created', 'description', 'name', 'networkID', 'owner', 'salt', 'v']);
		expect(verifyNetworkDefinition(file)).toEqual(definition);
	});

	it('accepts a copy with another name, description or bootstrap list: nothing is signed', () => {
		const file = toLISHNetworkFile(createNetworkDefinition(owner.peerID, content));
		const edited = verifyNetworkDefinition({ ...file, name: 'Renamed', description: 'other', bootstrapPeers: ['/ip4/198.51.100.7/tcp/9090/p2p/' + owner.peerID] });
		expect(edited.networkID).toBe(file.networkID);
		expect(edited.owner).toBe(owner.peerID);
		expect(edited.name).toBe('Renamed');
	});

	it('refuses a file whose ID does not follow from owner and salt', () => {
		const file = toLISHNetworkFile(createNetworkDefinition(owner.peerID, content));
		expect(() => verifyNetworkDefinition({ ...file, networkID: 'c'.repeat(64) })).toThrow(code(ErrorCodes.NETWORK_ID_MISMATCH));
		expect(() => verifyNetworkDefinition({ ...file, salt: 'BBBBBBBBBBBBBBBBBBBBBB' })).toThrow(code(ErrorCodes.NETWORK_ID_MISMATCH));
		expect(() => verifyNetworkDefinition({ ...file, owner: other.peerID })).toThrow(code(ErrorCodes.NETWORK_ID_MISMATCH));
		expect(() => verifyNetworkDefinition({ ...file, networkID: 'test' })).toThrow(code(ErrorCodes.NETWORK_INVALID));
	});

	it('refuses an owner whose key is not Ed25519 and fields outside the closed shape', async () => {
		const file = toLISHNetworkFile(createNetworkDefinition(owner.peerID, content));
		const secp = peerIdFromPrivateKey(await generateKeyPair('secp256k1')).toString();
		expect(() => verifyNetworkDefinition({ ...file, owner: secp })).toThrow(code(ErrorCodes.NETWORK_INVALID));
		for (const extra of [{ enabled: true }, { sig: 'x' }, { seq: 1 }]) expect(() => verifyNetworkDefinition({ ...file, ...extra })).toThrow(code(ErrorCodes.NETWORK_INVALID));
		const { created: _created, ...withoutCreated } = file;
		expect(() => verifyNetworkDefinition(withoutCreated)).toThrow(code(ErrorCodes.NETWORK_INVALID));
	});

	it('normalizes the bootstrap list it reads instead of refusing it', () => {
		const file = toLISHNetworkFile(createNetworkDefinition(owner.peerID, content));
		const peer = content.bootstrapPeers[0]!;
		expect(verifyNetworkDefinition({ ...file, bootstrapPeers: [' ' + peer, '', peer] }).bootstrapPeers).toEqual([peer]);
	});
});
