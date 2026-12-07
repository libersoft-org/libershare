# LISH Network protocol specification

- **Document version**: 1
- **Protocol**: `/lish/0.0.1`
- **Created**: 24 October 2025
- **Last update**: 2 November 2026

## Overview

The LISH network protocol is a peer-to-peer communication protocol for sharing content described by the [**LISH data structure format**](./LISH_DATA_FORMAT.md). It enables decentralized, verifiable, and resumable file transfers with multi-source parallel downloading.

The protocol has two planes:

- **Control plane** — small broadcast messages exchanged over gossipsub topics (one topic per network), JSON-encoded
- **Data plane** — request / response messages exchanged over libp2p streams between two peers using the `/lish/0.0.1` protocol, MessagePack-encoded

## Architecture

### Transport stack

The protocol is built on [**libp2p**](https://libp2p.io/):

| Layer               | Implementation                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------ |
| Transport           | TCP, Circuit Relay v2 (for peers behind NAT)                                                           |
| Encryption          | Noise                                                                                                  |
| Stream multiplexing | Yamux                                                                                                  |
| Broadcast messaging | gossipsub (Peer Exchange is configurable and enabled by default)                                       |
| NAT traversal       | AutoNAT v2 (reachability detection), DCUtR (hole punching), optional UPnP port mapping, relay fallback |
| Peer metadata       | Identify / Identify Push, Ping                                                                         |

Peers with a public address may additionally run a **circuit relay server** and forward traffic for NAT'd peers that cannot be reached directly.

### Networks and topics

A **network** (lishnet) is defined by the [**LISH network structure format**](./LISH_NETWORK_FORMAT.md): an identifier derived from the owner's Peer ID and a random salt, a name, bootstrap peer multiaddrs and the owner's signature over all of it. Every node checks the identifier and the signature whenever it loads a definition. Joining a network means subscribing to its gossipsub topic:

```
lish/<networkID>
```

The subscribers of a network's topic are the network's participants. One node can join any number of networks. LISH data themselves do NOT contain a `networkID`.

The reference implementation currently has no per-LISH network assignment. Upload enablement is global: a peer that shares any joined lishnet with this node can discover and request every upload-enabled LISH. A lishnet is therefore a peer-membership boundary, not an isolation boundary between individual shares. This is intended: a shared LISH is published in every lishnet the node has joined, and there is no per-LISH network assignment to add later.

### Peer discovery

The protocol does not use a DHT. Peers are discovered through complementary mechanisms:

1. **Bootstrap peers** — dialed from the network definition when joining
2. **gossipsub Peer Exchange (PX)** — configurable and enabled by default in the reference implementation; mesh maintenance propagates peer addresses on prune
3. **`peer-announce` gossip** — periodic broadcast of own and known same-network peer multiaddrs (see below)
4. **mDNS** — optional discovery of peers on the local network

## Control plane (gossipsub messages)

Control messages are JSON objects encoded as UTF-8, published on a network's `lish/<networkID>` topic. Every message MUST be signed with the sender's peer key (gossipsub `StrictSign` policy) — unsigned or invalidly signed messages are rejected. Receivers MUST drop payloads that exceed 256 KiB or fail to parse. The sender's peer ID is always taken from the validated gossipsub envelope, never from the payload — control messages carry no sender field that could be spoofed.

### want

Broadcast by a peer that wants to download a LISH. Every subscriber that shares the LISH replies with a unicast `announceHave` on the data plane.

```typescript
{
	type: 'want',
	lishID: string // LISH identifier
}
```

**Receiver behavior**:

- Ignore when the LISH is not shared (upload disabled), temporarily busy (verification, data move, or deletion in progress), or its data directory is missing on disk
- Ignore when the responder has no verified chunks of the LISH yet (nothing to serve)
- After an `announceHave` is sent successfully, start a 60-second cooldown for that (peer, lishID) pair. Requests that arrive concurrently before the first send completes are not coalesced
- A node that stops or resets aborts its replies still in flight and waits for them before it starts again; a reply it aborted records no cooldown

### searchLishs

Broadcast by a peer searching the network for content. Peers whose shared LISHs match reply with a unicast `searchResult` on the data plane.

```typescript
{
	type: 'searchLishs',
	searchID: string, // Unique ID for pairing responses to this query
	query: string     // Case-insensitive substring, matched against LISH ID and name
}
```

**Receiver behavior**:

- Drop empty queries and queries longer than 256 characters
- Deduplicate by `searchID` — the same query can arrive via several gossipsub mesh paths, answer at most once (the reference implementation remembers seen IDs for 5 minutes)
- Match only upload-enabled LISHs that are not busy. As with `getLishs`, a search result does not prove that the data directory exists or that the peer still has a verified chunk
- No matching LISH → no response (the searcher treats silence as "no result")

### peer-announce

Periodic peer-discovery broadcast. Contains the sender's own directly dialable multiaddrs plus, transitively, the multiaddrs of peers recently seen subscribed to the same topic. Circuit-relay addresses are not propagated by this message. The transitive list is scoped to the topic's own subscribers, so peers of one network are never advertised into another.

```typescript
{
	type: 'peer-announce',
	multiaddrs: string[] // Multiaddrs including the /p2p/<peerID> suffix
}
```

**Sender behavior**:

- The announce interval adapts to peer-store size: 15 seconds below 20 peers, 30 seconds from 20 through 79 peers, and 180 seconds at 80 peers or more, each with ±25% random jitter. The reference implementation starts broadcasting once its peer store contains at least five peers
- The reference implementation sends at most 32 self addresses, three addresses per transitive peer, and 128 addresses in total
- Loopback and non-routable private addresses are filtered out before sending

**Receiver behavior**:

- Drop unparseable, loopback, non-local private, anonymous (no trailing `/p2p/<peerID>`), or overlong addresses — every receiver must filter defensively regardless of sender-side filtering
- Bound intake before dialing. The reference implementation has a 1,024-entry hard walk cap, accepts at most 128 unique addresses per message, limits each address to 512 characters, and applies per-announcing-peer token buckets to both raw parsing work and admitted addresses (384-entry initial burst, refilling at 256 entries per minute). Both bucket maps use a 1,024-source LRU cap
- Treat every announced address as an unverified claim. The reference implementation dials it but does not persist or keep-alive-tag the peer until a successful Noise-authenticated connection proves the identity
- A cryptographically proven identity mismatch definitively disproves only the announced address. The receiver removes it from the expected peer's usable addresses. A saved configuration remains only as a disproved entry; the implementation may purge the whole peer only after neither a live connection nor any other usable address remains

## Data plane (`/lish/0.0.1` stream protocol)

Request / response messages over a libp2p stream. Every message is a MessagePack-encoded object framed with an unsigned-varint length prefix. A single stream can carry any number of requests; the responder answers each request with exactly one response, in order. Binary chunk data uses the MessagePack native binary type — no base64 overhead.

A requester may pipeline: it can send further requests before the earlier replies arrive and pairs each reply with its request by order alone (replies carry no request ID). The responder may read and prepare the next reply (for a chunk, read it from disk) while the previous one is still being sent, but sends it only after the previous reply has left its write queue. This holds for every reply, errors included, so a requester that pipelines — or never reads — makes it hold at most one queued reply and one prepared one beyond what the stream's flow control lets through.

Frame size is checked on the length prefix, before the body is read, and depends on the direction:

- Everything a peer sends unasked — requests and the unicast `announceHave` / `searchResult` notifications — shares one inbound cap of 32 MiB (never more than the configured maximum message size). The kind of a message is known only after it is decoded, so the cap is common. A sender whose notification would exceed it gets a local `MESSAGE_TOO_LARGE` error and sends nothing; a larger frame makes the receiver drop the stream
- A reply is bounded by the request it answers: a manifest by the configured maximum message size (reference implementation default: 128 MiB), a `getLishs` page by 4 MiB, a chunk by the chunk-size limit plus encoding overhead, and an acknowledgement or error by 4 KiB. A reply over its bound, a read timeout, or a broken frame aborts the stream, so no late bytes are taken for the answer to a later request
- Before MessagePack is turned into objects, the receiver walks its tokens: at most 2,000,000 values, nesting at most 16 deep, no container declaring more values than bytes remain, no extension types other than the encoder's `undefined` (0) and timestamp (-1), and no bytes after the value

Requests are discriminated by a `type` field. Undecodable MessagePack, `null`, a primitive payload, or an unknown explicit request type is answered with `PEER_INVALID_REQUEST`, and the stream stays open for further messages. A decoded object-like payload without `type` is handled as the legacy `getChunk` request form. Version 0.0.1 does not apply one uniform runtime schema to the required fields of every known request type; operation-specific validation is described below.

The stream's remote peer ID is authenticated by libp2p. The reference implementation serves manifests and chunks only while the remote peer shares at least one currently joined lishnet with this node; a denial is indistinguishable from an unshared LISH. The lower-sensitivity `getLishs` listing additionally allows a non-infrastructure peer during the first 30 seconds of a new connection while gossipsub subscription state propagates.

Responders SHOULD answer promptly: the reference implementation treats a peer that does not respond within 15 seconds (list requests, acknowledgements) or 30 seconds (manifest and chunk requests) as unreachable and moves on.

### getLishs — list shared LISHs

Requests the list of LISHs the peer currently shares.

```typescript
// Request
{
	type: 'getLishs',
	query?: string, // Optional case-insensitive substring filter on LISH ID and name
	page?: true,    // Opt into bounded pages on this stream
	cursor?: string // Continuation returned by the preceding page
}

// Response
{
	type: 'getLishs-result',
	lishs: Array<{
		id: string,         // LISH identifier
		name?: string,      // LISH name, if set
		totalSize?: number, // Total size of all files in bytes
		publisher?: string, // Publisher Peer ID of a signed LISH (reported, not yet verified)
		nonce?: string      // Nonce of a signed LISH, sent with `publisher`
	}>,
	page?: true,        // Present on a paginated response
	offset?: number,    // Start position in the stream's snapshot
	nextCursor?: string // Omitted on the last page
}
// or
{ type: 'getLishs-result', error: string }
```

**Behavior**:

- Upload-enabled LISHs that are not busy are listed with those most recently added to the responder's local database first. This ordering does not use the manifest's `created` timestamp. Listing does not prove that the data directory still exists or that the peer has a verified chunk; the subsequent `want`, manifest, and chunk paths apply their own checks
- With `query`, the responder applies the same case-insensitive substring filter as `searchLishs` — this is the unicast fallback used to search freshly discovered peers that are not yet visible in the gossipsub subscriber set
- A peer outside the shared-lishnet or 30-second propagation window receives `PEER_LISTING_NOT_AUTHORIZED`. This check runs before creating a snapshot and again for every page
- Every encoded response is at most 4 MiB. Without `page: true`, the responder returns the complete legacy list or `PEER_LIST_TOO_LARGE`; it never returns a silent first-page subset
- A paginated request without a cursor creates a snapshot of the filtered list for this stream. The next request repeats the same query and supplies the returned cursor, formatted as `<snapshot UUID>:<next offset>`. A fresh first-page request replaces the snapshot. Cursors from another query, another stream, an earlier snapshot, a completed listing, or after 15 seconds are rejected with `PEER_INVALID_REQUEST`
- Entries that stop being advertised are omitted from later pages. Offsets may therefore have gaps. Entries added during the operation appear only in a new snapshot. A page with a continuation must make progress and contain at least one entry
- New requesters also accept a complete legacy response from an older peer. They reject malformed pages, repeated entries, stale offsets and cursor loops. The reference client applies one 15-second deadline to the whole listing and bounds the sum of encoded response bytes by the existing configured maximum message size. Exceeding that byte budget returns `PEER_LIST_TOO_LARGE`, without partial results; it is not an entry-count limit
- If one entry cannot fit in a page, the responder returns `PEER_LIST_TOO_LARGE`. Cancellation or a failed multi-page read aborts the stream so late replies cannot answer another request
- `publisher` is only what the responder reports: nobody has checked a signature at this point. A responder reports the publisher its stored manifest names, also for a LISH its user added without it being verified, since it serves that manifest as it was received. A requester drops an entry whose `publisher` is not a base58btc string, or whose `id` is not the one `publisher` and `nonce` derive (see ID of a signed LISH in `LISH_DATA_FORMAT.md`), and keeps the rest of the page: that publisher cannot have signed anything under that ID. Clients show a kept `publisher` as a reported one and verify it only with the manifest (`getLish`)

### getLish — fetch manifest

Requests the full manifest (LISH data format structure) of a single LISH.

```typescript
// Request
{
	type: 'getLish',
	lishID: string
}

// Response
{ manifest: ILISH } // LISH data format structure (see LISH_DATA_FORMAT.md)
// or
{ error: string }
```

**Behavior**:

- The manifest contains the complete LISH data format structure — directory tree, file list, chunk checksums — and MUST NOT include responder-local state (local paths, per-chunk possession)
- A LISH that is not shared is answered with `PEER_LISH_NOT_SHARED`; a LISH the peer does not have at all is answered with the same code, so possession is not revealed
- A temporarily busy LISH (verification, data move, or deletion in progress) is likewise answered with `PEER_LISH_NOT_SHARED` — `PEER_BUSY` is only used for chunk requests
- A manifest whose encoded reply would exceed the responder's own maximum message size is answered with `PEER_MANIFEST_TOO_LARGE` instead of a reply the stream cannot carry. The requester drops that peer for this transfer and tries another. An older requester does not know the code and reads it as `PEER_INVALID_REQUEST`
- The requester MUST check that the returned manifest's `id` equals the requested `lishID` — otherwise a peer could substitute an unrelated LISH for the one requested
- Every received manifest MUST have an `id` equal to the requested `lishID` and pass structural validation before it is persisted or allocated. The reference implementation validates the manifest object, the array shape of `files` and `directories`, file path / size / checksum types, and the following invariants: supported checksum algorithms, non-negative integer file sizes whose sum stays a safe integer, a positive integer `chunkSize` no larger than the configured limit (100 MiB by default), the exact checksum count `ceil(size / chunkSize)`, and consistent expected lengths for duplicate checksums. Text fields have byte limits: `id` 1–256, `name` 1,024, `description` 65,536, every entry path 4,096 bytes of UTF-8; each checksum is 1–128 printable ASCII characters. The entries must form one tree: no two entries at one path, no file where a directory (explicit or an implicit parent) is needed, and no empty, `.` or NUL path component
- The requester strips responder-local paths and per-chunk possession state at the trust boundary. These fields are never authoritative on the wire
- A manifest carrying `publisher` and `signature` is checked as `LISH_DATA_FORMAT.md` describes (Publisher signature, Verification). The requester may also expect a publisher: the one already stored for this ID, the one of the search result the user picked, or explicitly none for an unsigned item. A stripped signature or a different publisher than expected is the responding peer's fault (`PEER_INVALID_REQUEST`); the requester moves on to the next peer. So is a signed manifest that fails a check when the requester fetches it on its own, with nobody to ask. When a user is adding the LISH, such a manifest is kept and the user decides; a client asks the other peers first, since the failure may be one peer's doing. Any peer can relay a signed manifest unchanged, so the publisher and the peer the data came from are independent

### getChunk — fetch chunk data

Requests the binary data of one chunk.

```typescript
// Request
{
	type: 'getChunk', // May be omitted; a request without `type` is treated as getChunk
	lishID: string,
	chunkID: string // Chunk checksum from the manifest (a `files[].checksums[]` entry)
}

// Response
{ data: Uint8Array } // Raw binary chunk data (MessagePack binary type)
// or
{ error: string }
```

**Behavior**:

- Chunks are identified by their **checksum**, not by a positional index. Chunks with identical content therefore share one identifier — a single received chunk can satisfy every position (in any file) that lists the same checksum
- The requester MUST hash the received data with the manifest's `checksumAlgo` and compare the result to the requested `chunkID`; on mismatch it discards the data and re-queues the chunk (typically retried via another peer), banning peers that repeatedly deliver corrupt data (see Peer penalties)
- A LISH that is not shared (or that the peer does not have at all) is answered with `PEER_LISH_NOT_SHARED` — same non-revealing semantics as `getLish`
- A peer that has the LISH but not this chunk answers `PEER_CHUNK_NOT_FOUND` — this includes partial seeders and a backing file that has just disappeared and had its possession state reset; the requester goes elsewhere for that chunk
- A peer at its per-LISH upload capacity, or with the LISH temporarily busy (verification, data move, or deletion), answers `PEER_BUSY` — the requester retries later
- Other failures while reading a known chunk from disk answer `PEER_IO_ERROR`

### announceHave — availability announcement

Sent by a seeder in reply to a pubsub `want`, over a fresh stream to the requester.

```typescript
// Request
{
	type: 'announceHave',
	lishID: string,
	chunks: 'all' | string[], // Chunk checksums the seeder can serve ('all' = complete LISH)
	multiaddrs: string[]      // Seeder's dial addresses for the chunk-transfer connection
}

// Response
{ ok: true }
// or
{ error: string }
```

**Behavior**:

- The announcement itself is attributed to the verified stream remote peer ID, never to a payload field
- `multiaddrs` are untrusted dial hints. The current reference implementation does not yet bind the peer reached by the follow-up dial back to the announcer, so callers MUST NOT treat those addresses as authenticated by the announcement
- Partial seeders announce only the chunks they can serve; a downloader can therefore pull different chunks from different incomplete peers in parallel

### searchResult — search response

Sent by a peer in reply to a pubsub `searchLishs`, over a fresh stream to the searcher.

```typescript
// Request
{
	type: 'searchResult',
	searchID: string, // Matches searchLishs.searchID
	lishs: Array<{
		id: string,
		name?: string,
		totalSize?: number,
		publisher?: string, // Reported publisher of a signed LISH, as in getLishs
		nonce?: string      // Its nonce, as in getLishs
	}>
}

// Response
{ ok: true }
// or
{ error: string }
```

**Behavior**:

- An empty `lishs` array is accepted by receivers as an explicit "no match" signal; the reference implementation sends no response at all instead of an empty result
- The searcher groups results by the pair (`id`, `publisher`). Peers reporting different publishers under one ID give separate results, so an offer under another publisher never merges into the original publisher's row; an entry with a malformed `publisher`, or with an `id` that `publisher` and `nonce` do not derive, is ignored. A peer whose manifest names the original publisher but fails the signature check is told apart only when its manifest is fetched

### Error codes

Wire error codes returned in the `error` field:

| Code                      | Meaning                                                                                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PEER_INVALID_REQUEST`    | Undecodable MessagePack, `null`, primitive payloads, or an unknown explicit request type; an object-like payload without `type` follows the legacy `getChunk` path |
| `PEER_LISH_NOT_SHARED`    | The LISH is not shared by this peer (also returned when the peer does not have it — deliberately indistinguishable)                                                |
| `PEER_MANIFEST_TOO_LARGE` | The manifest's encoded reply to `getLish` would exceed this peer's maximum message size; ask another peer                                                          |
| `PEER_CHUNK_NOT_FOUND`    | The peer does not have the requested chunk (partial seeder or missing backing file)                                                                                |
| `PEER_BUSY`               | Transient rejection, returned for chunk requests only — verification, data move, deletion, or upload peer capacity reached; retry later                            |
| `PEER_IO_ERROR`           | The peer hit another I/O failure while reading a known chunk from disk                                                                                             |

A requester accepts an error reply only as a plain object whose own `error` is one of the codes the operation can really produce — `getChunk`: `PEER_INVALID_REQUEST`, `PEER_LISH_NOT_SHARED`, `PEER_BUSY`, `PEER_CHUNK_NOT_FOUND`, `PEER_IO_ERROR`; `getLish`: `PEER_INVALID_REQUEST`, `PEER_LISH_NOT_SHARED`, `PEER_MANIFEST_TOO_LARGE`; `getLishs`: `PEER_INVALID_REQUEST`, `PEER_LISTING_NOT_AUTHORIZED`, `PEER_LIST_TOO_LARGE`; `announceHave` and `searchResult`: `PEER_INVALID_REQUEST` — and that carries no result field (`manifest`, `data`, `lishs`, `ok`) next to it. Anything else, including a local code such as `LISH_CHUNK_SIZE_TOO_LARGE` sent over the wire, is treated as `PEER_INVALID_REQUEST`, and nothing of the peer's reply is copied into the local error detail.

## Transfer flow

1. **Join** — subscribe to `lish/<networkID>`, dial the network's bootstrap peers
2. **Want** — broadcast `want` with the LISH ID; while seeders are missing, the `want` may be re-broadcast periodically (receivers rate-limit their responses, see above)
3. **Have** — seeders reply with unicast `announceHave` (chunk availability + dial addresses)
4. **Manifest** — the downloader dials a seeder and fetches the manifest via `getLish` (skipped when it already has the structure, e.g. from an imported `.lish` file)
5. **Chunks** — the downloader requests chunks from multiple seeders in parallel via `getChunk`, pipelining several requests on each seeder's stream (up to `network.chunkWindowBytes` per seeder and `network.chunkInflightBudgetBytes` across all downloads; each request carries one chunk and is sent only when that chunk's length fits beside the chunks already requested and not yet written, so no request takes the total over the budget, and a chunk longer than the whole budget is not requested at all; when the budget is lowered during a download, the chunks already requested may stay above it until they are written and no further request is sent until they fit), and verifies every chunk against its manifest checksum
6. **Resume** — verified chunks are persisted; a restarted download requests only the missing chunks
7. **Seed** — a peer can serve every chunk it has verified, even before its own download completes (partial seeding)

**Peer penalties** (downloader-side, reference implementation): a peer that repeatedly delivers corrupt chunks is banned for the lifetime of that downloader; recreating the transfer creates a fresh peer manager. A peer that repeatedly fails transiently (busy, I/O errors) is dropped into a temporary quarantine and retried after a few minutes — or immediately after it sends a fresh `announceHave`. A `PEER_CHUNK_NOT_FOUND` answer is not a failure: it is remembered for that chunk in the current peer download loop and keeps the partial seeder in rotation for the chunks it does have. The peer is not asked for that chunk again unless a newer `announceHave` reports that it now has it.

## Search flow

1. The searcher broadcasts `searchLishs` with a unique `searchID`
2. Matching peers reply with unicast `searchResult`
3. As a fallback, the searcher may also issue `getLishs` with the same query directly to its currently connected peers (including peers that connect while the search is still running) — this covers peers not yet propagated through the gossipsub subscriber set

## Security properties and current limitations

- Strictly signed gossipsub envelopes authenticate the sender of control messages. Noise authenticates the remote endpoint of a data-plane stream. Neither property signs the LISH manifest itself; a publisher may sign it optionally (see `LISH_DATA_FORMAT.md`)
- The reference implementation generates the ID of an unsigned LISH as a random UUID and derives the ID of a signed one from its publisher. Imported IDs must be non-empty strings. For network-received manifests, the implementation requires the returned ID to equal the requested `lishID` and to be a string of 1–256 bytes, but does not require UUID syntax. The ID is not a content hash. Matching the requested ID, validating manifest structure, and hashing chunks proves internal consistency with the received manifest; it does not prove publisher authenticity on its own. A signed manifest proves its publisher; an unsigned one does not. For a network-only download, version 0.0.1 uses the first accepted manifest for that identifier as its trust root (and from then on its publisher, or its lack of one); an imported `.lish` structure serves that role when present
- Inbound frames share the 32 MiB cap described above, applied before the per-request serving gate. Version 0.0.1 has no small separate request-frame cap, because the kind of a message is inside its body
- Structural manifest validation does not cap total file count or checksum count; the manifest's frame size bounds them. The declared logical size is compared with the free space under the download directory before any file is allocated, and a dataset that does not fit fails with `DISK_FULL`
- Upload enablement is global across joined lishnets, as described above, by design: a node that must not offer a LISH to some group has to leave that group's lishnet or run as a separate node

## Network catalog (`/lish/catalog/1.0.0`)

Every network has one catalog (the library): items with a name, description, tags, a category, images and a pinned manifest hash, plus the roles that may change them. Each node keeps its own copy in SQLite. No node is a source of truth and there are no validator peers: changes are signed events linked by hashes into a DAG, and every node replays the DAG with the same rules. Two nodes holding the same set of events reach the same state, whatever order the events arrived in. Nothing is ever decided by a timestamp.

### Genesis

The catalog of a network is derived from the network, not founded by an event:

```
genesis = { v: 1, catalog: <networkID>, rules: 1 }
genesisHash = "sha256:" + hex(SHA-256("libershare/catalog-genesis/v1\n" + canonicalJSON(genesis)))
```

The network owner (see `LISH_NETWORK_FORMAT.md`) is the founder of its catalog. A different `rules` value is a different catalog.

### Events

```typescript
interface ICatalogEvent {
	v: 1;
	catalog: string; // network ID
	genesis: string; // genesis hash
	author: string; // canonical Ed25519 Peer ID of the signer
	kind: 'grant' | 'revoke' | 'put' | 'delete' | 'category';
	via: string; // 'genesis' (the founder) or the hash of the grant the author acts through
	parents: string[]; // 0–16 event hashes, sorted, unique
	body: GrantBody | RevokeBody | PutBody | DeleteBody | CategoryBody;
	created: string; // informative only
}
// grant:  { subject: PeerID, role: 'administrator' | 'moderator' | 'publisher' }
// revoke: { target: grantHash }   (or 'genesis' when the founder gives up the role)
// put:      { lishID, manifest: { hash, publisher? }, name, description?, tags?, contentType?, totalSize, fileCount, images?, category? }
// delete:   { lishID }
// category: { id, name } creates or renames a custom category, { id, deleted: true } deletes it
```

- **Hash** of an event: `"sha256:" + hex(SHA-256("libershare/catalog-event/v1\n" + canonicalJSON(event)))`; it is the event's identity.
- **Signature**: Ed25519 by `author` over the same bytes, base64url without padding. The wire form of an event is the MessagePack map `{ event, sig }`, at most 64 KiB.
- **Manifest hash** in `put`: `"sha256:" + hex(SHA-256("libershare/catalog-manifest/v1\n" + canonicalJSON(signedManifestPayload(lish))))` — the exact manifest version a download from the library accepts. The payload is the one a publisher signs (see `LISH_DATA_FORMAT.md`), `version` and `id` included; `nonce` counts only in a manifest that names a publisher. A signed manifest is added to a library only when it is verified.
- A custom category `id` is 32 lowercase hex digits (16 random bytes chosen by its creator); a category `name` has 1–128 bytes. `category` in `put` names such an `id`. A `category` body has exactly one of `name` and `deleted`.
- The schema is closed: unknown kinds or fields, `null`, floats, binary values, lone surrogates and texts over their limits are refused before the signature is checked.

### Admission

A node stores an event only when all its parents are stored (it waits in a bounded pending area until then, per catalog and per source peer). It refuses for good, and refuses every descendant of, an event that can never be valid from its ancestors alone: a `via` that is not an ancestor grant to the author (or `genesis` used by someone other than the owner), or a revocation whose target is not an ancestor grant. An event that is merely invalid today is still stored, because a later event can change that. Validity of rights is decided only by the replay.

### Roles and replay

Roles are explicit grants to one Peer ID: Founder (the network owner) > Administrator > Moderator > Publisher. Nothing is inherited and nothing cascades.

| Action | Founder | Administrator | Moderator | Publisher |
| --- | :-: | :-: | :-: | :-: |
| appoint / revoke Administrator | yes | – | – | – |
| appoint / revoke Moderator, Publisher | yes | yes | – | – |
| add an item | yes | yes | yes | yes |
| edit / delete own item | yes | yes | yes | yes |
| edit / delete someone else's item | yes | yes | only items added by a Moderator or Publisher | – |
| receive reports | yes | yes | yes | – |
| create / rename / delete custom categories | yes | yes | – | – |

- An event is valid when the grant in its `via` is valid, gives the right needed, and every valid revocation of that grant descends from the event. A revocation therefore wins over every concurrent use of the revoked grant, and what was done before it stays.
- A revocation removes exactly one grant; grants the revoked holder made earlier stay valid. A role is revoked only by a strictly higher role; anyone may revoke their own grant (renounce).
- Items: a valid `delete` removes a `put` that does not descend from it when the delete's author had the right to remove that `put`'s add (its own add, or one its role may remove); a `put` survives when no valid `delete` removes it. So a concurrent `put` and `delete` end deleted, while a `delete` never removes an add its author had no right over, whatever parents it was signed with. Among concurrent surviving `put`s the winner has the higher role in `via`, then the higher Peer ID (bytes), then, for the same author, the higher event hash. An item belongs to whoever added it.
- Custom categories: a `category` event is valid when its `via` grants the right to manage categories and stays live by the rule above; categories have no owner, so the founder and administrators may change any of them. A node refuses for good a `category` event signed through a role that never manages categories. Per category `id`, a `{ id, name }` event survives when every valid delete of that `id` is its ancestor (concurrent rename and delete → deleted; a rename that descends from the delete brings the category back). Among concurrent surviving renames the winner is chosen as for items: role in `via`, then Peer ID, then event hash.
- An item's category is an item field: changing it is an item edit with the rights above. A `put` may name any category `id`; the item is shown under it only while that category is live, otherwise under its `contentType` (the automatic category suggested from the file names). The `put` itself is never rewritten.
- A LISH ID is bound for good to the manifest hash of its first `put`; a `put` with another hash under that ID is invalid, also after a delete.
- A `put` under the ID of a signed LISH (a version 8 UUID, see `LISH_DATA_FORMAT.md`) must name the manifest's publisher. Such an ID is only ever made by signing, so without a publisher it would bind the ID to a copy whose signature was taken off; the event is malformed and refused like any other outside the schema.
- Concurrent first `put`s of one ID with different manifest hashes put the item in conflict: it is neither shown nor downloadable, no `put` of it is valid, and only a `delete` by someone allowed to remove every conflicting add ends the conflict (rules version 1, policy `concurrentFirstPuts: hide`). After that the ID stays unused: no later `put` of it is valid, whatever its role. Only a protected role (founder, administrator) outranks the others: when the highest role among the first `put`s is protected, only that role's first `put`s count, and if they agree, they win as for any first `put`. Otherwise a publisher whose grant predates an item could replace its content, or hide a protected item, with a back-dated add, and a moderator could swap a publisher's content.

### Requests

Each request and answer is one MessagePack message, length-prefixed, at most 1 MiB, answered within 15 s:

| Request | Answer |
| --- | --- |
| `{ type: 'heads', catalog, genesis }` | `{ heads: hash[≤256], more, maxSeq, events, entries }` — `events` and `entries` are hints for progress display only |
| `{ type: 'log', catalog, genesis, afterSeq, afterHash? }` | `{ events: [seq, blob][≤256, ≤512 KiB], complete }` or `{ mismatch: true }` |
| `{ type: 'events', catalog, genesis, want: hash[≤64] }` | `{ events: blob[] }` (within the `log` byte budget) |
| `{ type: 'blob', catalog, genesis, hash, offset }` | `{ size, data: bytes[≤512 KiB] }` from `offset`, or `{ error: 'not-found' }` |

`log` returns the responder's events in its own storage order, in which a parent always comes before its children. The requester keeps a cursor per peer, `(afterSeq, afterHash)`, where `afterHash` chains the whole prefix of that peer's log:

```
C0 = SHA-256("libershare/catalog-log/v1\n" + catalog + "\n" + genesis)
Ci = SHA-256(C(i-1) || seq as 8 bytes big-endian || 32 bytes of the event hash)
```

A responder whose log no longer has that prefix (a restored backup, lost commits after a power cut) answers `mismatch`, and the requester reads that peer's log from the start; events it already has are no-ops. The cursor moves in the same transaction as the events it covers.

### Images

An item names its images as `{ hash, mime, size, width, height }`; `hash` is `sha256:` + hex of the original file, which is stored and sent unchanged in its own format (no conversion). A node accepts an upload only as PNG, JPEG, GIF, WebP or BMP, recognised by the file's leading bytes, and records the type the bytes have; these are the formats every desktop WebView shows. Images of other types received from peers are stored and served as they are, but not displayed. A node serves with `blob` only images that a live item of that catalog names. The requester asks chunk by chunk from offset 0, accepts an answer only with the announced `size` and a non-empty chunk that continues at the requested offset, and stores the file only when its length and hash match the item; otherwise it tries another peer. An uploaded image stays reserved for 24 hours until an item names it; images no live item names are deleted.

### Gossip

A node that writes an event also publishes `{ type: 'catalog_event', catalog, genesis, blob: base64url }` (at most 96 KiB) on the network topic. Receivers limit gossip per forwarding peer before checking any signature, and per author only for verified new events; whatever a limit drops arrives later through `log`.

### Synchronization and writes

After joining, after a start and every 4 minutes, a node compares its catalog with up to three random peers of the topic and pulls their logs. It allows local writes only after it has pulled the whole log of at least one peer and compared successfully within the last 5 minutes; reading and downloading need neither. A download from the library fetches the manifest from peers of the network and imports only a manifest whose hash equals the pinned one. When no connected peer of the topic offers it, the node sends a `searchLishs` query for the LISH ID on the topic and asks the peers that answer (they dial the requester to answer, so this also reaches holders whose address it does not know), with the same hash check. It is refused while the node stores other content under the ID, or when this network's library once took other content under it (also after a delete); what another network's library or an import outside any library took under the ID does not refuse it (see `LISH_DATA_FORMAT.md`).

### Security properties and limits

- Every event is signed; every node checks the network, the genesis, the schema and the signature of every event, and replays rights itself.
- Two nodes that never met can accept different content under the same LISH ID outside the catalog; the conflict is refused when they meet. The catalog itself binds each ID to one manifest for all nodes holding its log.
- A node stops storing catalog events when its disk falls below a free-space floor or the catalog reaches its local history cap. Its copy may then end before a revocation, so the node locks the library: it shows, downloads and writes nothing of it and answers no catalog request for it. The lock is lifted by the first comparison that loads a peer's whole log again, after free space returned or the user raised the cap; the user may also delete the local copy and download it again.

### Reports (`/lish/catalog-report/1.0.0`)

A member can report a live library item. Reports are not catalog events: they never enter the log and only the holders of a role that receives reports (founder, administrator, moderator) can read them.

**Recipients.** Every Peer ID with a live role whose permissions include receiving reports in the replayed role table, except the reporter. The set is recomputed before every delivery attempt: a recipient who lost the role while a report is pending is dropped, a new holder is added. A report already received is not taken back.

**Report.** The reporter picks a random 32-byte content key and encrypts `{ lishID, manifestHash, name, reason }` (MessagePack; reason at most 2048 bytes of UTF-8, the item name made well-formed and cut to its limit) with `crypto_secretbox` under a random 24-byte nonce. The signed core is

```ts
core = { v: 1, catalog, genesis, reporter, created, nonce, keyHash, box }; // keyHash = hex SHA-256 of the content key; nonce and box in base64url inside the signed text
signature = Ed25519(reporterKey, "libershare/catalog-report/v1\n" + canonicalJSON(core))
reportID = "sha256:" + hex(SHA-256("libershare/catalog-report/v1\n" + canonicalJSON(core)))
```

For each recipient the content key is sealed with `crypto_box_seal` to the X25519 key converted from the recipient's Ed25519 Peer ID key. Nobody else can read the reason or the item. Because `keyHash` is signed and a recipient checks it against the key it unsealed, one report ID cannot show different texts to different recipients. The reporter's `created` is informative only.

**Exchange.** One stream per delivery. The reporter sends one length-prefixed MessagePack frame (at most 16 KiB): the core fields (`keyHash` included), `sig`, `to` (the recipient's Peer ID) and `key` (the sealed content key). The recipient answers with one frame, `{ ack: reportID }` or `{ error }` with `invalid`, `unknown-catalog`, `not-recipient`, `not-member`, `not-authorized` or `busy`.

**Receiving.** In this order, stopping at the first failure: before a stream gets a slot, the peer must be a topic peer or recent member of a followed network, and its first frame must arrive within 5 seconds; then the sender's rate (30 reports per peer and hour), the closed schema and sizes, `to` is this node, the catalog is followed, the sender is the reporter and a member of the network topic, the report is not in the inbox yet (a repeat is acknowledged again), the signature, this node holds a role that receives reports, and finally the decryption. The report is stored only if the network is still followed, and acknowledged. An inbox keeps one report per reporter and item (the newer replaces the older), at most 1000 per network and 100 per reporter (the oldest go first, a new report is never refused for that), and forgets reports after 30 days.

**Delivery.** Sending needs the same state as a write (whole log loaded, compared recently). The report is stored first in a local outbox with one delivery row per recipient. A retry loop attempts each pending delivery separately: after a failure the wait starts at 30 seconds, doubles per attempt and stops growing at 6 hours; a delivery ends with an acknowledgement, with the recipient losing the right, or after 14 days. An acknowledgement ends delivery to that recipient only. There is no mailbox: an offline recipient gets the report when it comes back and a retry reaches it. The limits live in one place in the code (`CATALOG_REPORT_LIMITS`).

## Planned extensions

The following features are planned and are NOT part of `/lish/0.0.1` or `/lish/catalog/1.0.0`.

### Network access control

Per-network restrictions on who may download content, independent of the catalog roles.

### Other planned features

- **Compression** — optional chunk compression (zstd, brotli, ...)
- **Incentives** — token-based upload / download credits
- **Smart routing** — automatically route through the fastest paths
- **Private networks** — hide data availability unless specific conditions are met (authentication, payment, ...)
