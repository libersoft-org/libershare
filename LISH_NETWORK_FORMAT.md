# LISH network structure format specification

**Created**: 29 October 2025
**Last update**: 10 December 2026

## Overview

LISH network structure format describes a single LISH file sharing network: its identity, its owner, its bootstrap peers and a name and description. Users share network definitions to let others join. Every node checks that the network ID follows from the owner each time it loads a definition.

## Features

- Network ID derived from the owner's Peer ID and a random salt, so nobody else can found a network with the same ID
- Name, description and bootstrap peers are not signed: any member may edit them in its copy and share that copy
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
	bootstrapPeers: string[]; // Bootstrap multiaddrs, at most 64 (required, may be empty)
	created: string; // ISO 8601 timestamp in UTC of the founding (required)
}
```

No other fields are allowed; a definition with an unknown field is refused.

## Network ID

```
networkID = hex(SHA-256("libershare/lishnet-id/v1\n" + canonicalJSON({ owner, salt })))
```

`canonicalJSON` is the canonical JSON of the manifest signatures (keys sorted by UTF-16 code units, no whitespace, strings and safe integers only). The salt is random, never a clock or a counter: the same owner founds a new network with a new ID every time. The owner and the salt are fixed for the life of the network; changing the owner means founding another network.

## Checks

A node accepts a definition only when, in this order: the shape is exactly the structure above, `owner` is a canonical Ed25519 Peer ID, and `networkID` equals the derivation from `owner` and `salt`. This applies to every way a definition comes in: import from a file or URL, the API, a reorder of the network list, and loading from the node's own database at start. A stored network whose definition does not pass is listed but never joined.

The bootstrap list is stored trimmed, without blank entries and with one entry per address, whatever form it came in.

## Editing

Any node may change the name, the description and the bootstrap peers of its copy; the owner, the salt and so the ID stay as they are. Importing a definition of a network the node already has replaces those three fields with the imported ones.

## Bootstrap peers

Bootstrap peers are initial connection points for discovering other peers in the network, written as [**libp2p multiaddrs**](https://docs.libp2p.io/concepts/fundamentals/addressing/). A member who adds its own exports them with the definition.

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
	"created": "2026-11-02T10:00:00.000Z"
}
```

The ID in this example is a placeholder; a real definition is created by a running node (the network list in the app, the `lishnets.create` API call or `makenet.sh`), whose Peer ID becomes the owner.

## Notes

- All timestamps use ISO 8601 format in UTC (e.g. "2026-11-02T10:00:00.000Z")
- A definition does not prove who runs the network's peers: whoever receives a `.lishnet` from someone else joins that person's network. The ID only guarantees who founded it; the name, the description and the bootstrap peers are whatever the sender put in.
