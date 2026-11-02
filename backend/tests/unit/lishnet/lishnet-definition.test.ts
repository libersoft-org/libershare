import { describe, expect, it } from 'bun:test';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { canonicalJSON, encodeSignature, ErrorCodes, toLISHNetworkFile } from '@shared';
import { compareDefinitions, createNetworkDefinition, deriveNetworkID, reviseNetworkDefinition, signedDefinitionBytes, verifyNetworkDefinition } from '../../../src/lishnet/lishnet-definition.ts';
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
	it('is created by the signing node with a fresh salt each time', async () => {
		const a = await createNetworkDefinition(owner.signer, content);
		const b = await createNetworkDefinition(owner.signer, content);
		expect(a.owner).toBe(owner.peerID);
		expect(a.seq).toBe(1);
		expect(a.networkID).toBe(deriveNetworkID(owner.peerID, a.salt));
		expect(a.salt).not.toBe(b.salt);
		expect(a.networkID).not.toBe(b.networkID);
	});

	it('survives export and verification unchanged', async () => {
		const definition = await createNetworkDefinition(owner.signer, content);
		const file = JSON.parse(JSON.stringify(toLISHNetworkFile(definition)));
		expect(verifyNetworkDefinition(file)).toEqual(definition);
	});

	it('refuses a file whose ID does not follow from owner and salt', async () => {
		const file = toLISHNetworkFile(await createNetworkDefinition(owner.signer, content));
		expect(() => verifyNetworkDefinition({ ...file, networkID: 'c'.repeat(64) })).toThrow(code(ErrorCodes.NETWORK_ID_MISMATCH));
		expect(() => verifyNetworkDefinition({ ...file, salt: 'BBBBBBBBBBBBBBBBBBBBBB' })).toThrow(code(ErrorCodes.NETWORK_ID_MISMATCH));
		expect(() => verifyNetworkDefinition({ ...file, owner: other.peerID })).toThrow(code(ErrorCodes.NETWORK_ID_MISMATCH));
		expect(() => verifyNetworkDefinition({ ...file, networkID: 'test' })).toThrow(code(ErrorCodes.NETWORK_INVALID));
	});

	it('refuses a missing signature, a foreign signature and any edited signed field', async () => {
		const file = toLISHNetworkFile(await createNetworkDefinition(owner.signer, content));
		const { sig: _sig, ...unsigned } = file;
		expect(() => verifyNetworkDefinition(unsigned)).toThrow(code(ErrorCodes.NETWORK_INVALID));
		const foreign = encodeSignature(await other.key.sign(signedDefinitionBytes(verifyNetworkDefinition(file))));
		expect(() => verifyNetworkDefinition({ ...file, sig: foreign })).toThrow(code(ErrorCodes.NETWORK_SIGNATURE_INVALID));
		for (const edit of [{ name: 'Renamed' }, { description: 'other' }, { bootstrapPeers: [] }, { created: '2020-01-01T00:00:00.000Z' }, { seq: 2 }]) {
			expect(() => verifyNetworkDefinition({ ...file, ...edit })).toThrow(code(ErrorCodes.NETWORK_SIGNATURE_INVALID));
		}
	});

	it('refuses an owner whose key is not Ed25519 and fields outside the closed shape', async () => {
		const file = toLISHNetworkFile(await createNetworkDefinition(owner.signer, content));
		const secp = peerIdFromPrivateKey(await generateKeyPair('secp256k1')).toString();
		expect(() => verifyNetworkDefinition({ ...file, owner: secp })).toThrow(code(ErrorCodes.NETWORK_INVALID));
		expect(() => verifyNetworkDefinition({ ...file, enabled: true })).toThrow(code(ErrorCodes.NETWORK_INVALID));
		expect(() => verifyNetworkDefinition({ ...file, bootstrapPeers: [' ' + content.bootstrapPeers[0]] })).toThrow(code(ErrorCodes.NETWORK_INVALID));
	});

	it('is revised only by its owner, one seq at a time', async () => {
		const first = await createNetworkDefinition(owner.signer, content);
		const second = await reviseNetworkDefinition(owner.signer, first, { ...content, name: 'Lab 2' });
		expect(second.seq).toBe(2);
		expect(second.networkID).toBe(first.networkID);
		expect(compareDefinitions(first, second)).toBe('newer');
		expect(compareDefinitions(second, first)).toBe('older');
		expect(compareDefinitions(second, second)).toBe('same');
		const fork = await reviseNetworkDefinition(owner.signer, first, { ...content, name: 'Fork' });
		expect(compareDefinitions(second, fork)).toBe('conflict');
		await expect(reviseNetworkDefinition(other.signer, first, content)).rejects.toMatchObject(code(ErrorCodes.NETWORK_NOT_OWNER));
	});
});
