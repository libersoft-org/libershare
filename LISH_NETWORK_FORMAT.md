# LISH network structure format specification

**Created**: 29 October 2025
**Last update**: 2 November 2026

## Overview

LISH network structure format describes a single LISH file sharing network: its identity, its owner, the bootstrap peers its owner publishes and a name and description. Users share network definitions to let others join. Every definition is signed by the network owner, and every node checks the signature and the network ID each time it loads one.

## Features

- Network ID derived from the owner's Peer ID and a random salt, so nobody else can found a network with the same ID
- Owner's Ed25519 signature over the whole definition
- Versioned definitions: the owner signs a new version with a higher `seq`
- Bootstrap peers published by the owner; each node may add its own local bootstrap peers, which are never part of the definition
- Support for IPv4, IPv6 and DNS-based multiaddrs

## Representation

The format is a data structure, used as objects in memory, serialized to JSON for interchange and storage, stored in files (commonly with the `.lishnet` extension) or in databases. A file may hold one definition or an array of them.

## Structure

```typescript
interface ILISHNetwork {
	v: 1; // Format version (required)
	networkID: string; // 64 lowercase hex digits, derived from owner and salt (required)
	owner: string; // Canonical Ed25519 Peer ID of the founder (required)
	salt: string; // 16 random bytes, base64url without padding (required)
	name: string; // Network name, 1 to 1024 bytes of UTF-8 (required)
	description?: string; // Free-form text, at most 16384 bytes; left out when empty (optional)
	bootstrapPeers: string[]; // Bootstrap multiaddrs published by the owner, at most 64 (required, may be empty)
	created: string; // ISO 8601 timestamp in UTC of the founding (required)
	seq: number; // Version of the definition, starting at 1 (required)
	sig: string; // Owner's Ed25519 signature, base64url without padding (required)
}
```

No other fields are allowed; a definition with an unknown field is refused.

## Network ID

```
networkID = hex(SHA-256("libershare/lishnet-id/v1\n" + canonicalJSON({ owner, salt })))
```

`canonicalJSON` is the canonical JSON of the manifest signatures (keys sorted by UTF-16 code units, no whitespace, strings and safe integers only). The salt is random, never a clock or a counter: the same owner founds a new network with a new ID every time. The owner and the salt are fixed for the life of the network; changing the owner means founding another network.

## Signature

```
sig = Ed25519(owner key, "libershare/lishnet/v1\n" + canonicalJSON(definition without sig))
```

An empty description is left out of the signed object. The bootstrap list must already be in its stored form (trimmed, no blank entries, one entry per address), since a list a node would rewrite could never verify again.

A node accepts a definition only when, in this order: the shape is exactly the structure above, `owner` is a canonical Ed25519 Peer ID, `networkID` equals the derivation from `owner` and `salt`, and `sig` verifies with the owner's key. This applies to every way a definition comes in: import from a file or URL, the API, a reorder of the network list, and loading from the node's own database at start. A stored network whose definition does not verify is listed but never joined.

## Versions

Only the owner can change the name, the description or the published bootstrap peers. The node of the owner signs a new version with `seq` increased by one. When a node imports a definition of a network it already has:

- a higher `seq` replaces the stored definition (the node's local bootstrap peers stay);
- the same `seq` with the same signed content changes nothing;
- the same `seq` with other signed content is refused as a conflict;
- a lower `seq` is refused as an older version.

## Bootstrap peers

Bootstrap peers are initial connection points for discovering other peers in the network, written as [**libp2p multiaddrs**](https://docs.libp2p.io/concepts/fundamentals/addressing/). The owner publishes them in the definition. Any member may add more for itself; those stay on that node, are dialed together with the published ones and are never exported.

**Multiaddr format examples**:

- `/ip4/192.0.2.10/tcp/9090/p2p/12D3KooWPvH1oQjQZS8TtucG4NsW2PsnW87jwMAiRLKgrNGS17fo`
- `/dns4/bootstrap.example.com/tcp/7070/p2p/12D3KooWPvH1oQjQZS8TtucG4NsW2PsnW87jwMAiRLKgrNGS17fo`
- `/ip6/2001:db8::1/tcp/5050/p2p/12D3KooWPvH1oQjQZS8TtucG4NsW2PsnW87jwMAiRLKgrNGS17fo`

## Example

```json
{
	"v": 1,
	"networkID": "2f5d0c7e6b1a4a7f9d3c8e0b5a6f7d8c9e0a1b2c3d4e5f60718293a4b5c6d7e8",
	"owner": "12D3KooWPvH1oQjQZS8TtucG4NsW2PsnW87jwMAiRLKgrNGS17fo",
	"salt": "q3X0m9Jt2bS1cV8dN4fK7w",
	"name": "Research Lab Network",
	"description": "Private network for research collaboration",
	"bootstrapPeers": ["/ip4/192.0.2.10/tcp/9090/p2p/12D3KooWPvH1oQjQZS8TtucG4NsW2PsnW87jwMAiRLKgrNGS17fo"],
	"created": "2026-11-02T10:00:00.000Z",
	"seq": 1,
	"sig": "<86 base64url characters>"
}
```

The ID and the signature in this example are placeholders; a real definition is created by a running node (the network list in the app, the `lishnets.create` API call or `makenet.sh`), because only that node holds the owner's private key.

## Notes

- All timestamps use ISO 8601 format in UTC (e.g. "2026-11-02T10:00:00.000Z")
- A definition does not prove who runs the network's peers: whoever receives a `.lishnet` from someone else joins that person's network. The signature only guarantees that the definition is the owner's and was not edited on the way.
- Losing the owner's key means no new version can ever be signed; members keep using the last one.
