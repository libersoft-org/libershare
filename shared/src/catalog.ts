/**
 * Shared network catalog (library): a signed, hash-linked event log every member replays on its
 * own. Nothing here is decided by time or by delivery order; only by the DAG of events.
 */

/** Version of the replay rules a catalog is bound to. A different value is a different catalog. */
export const CATALOG_RULES_VERSION = 1;

/** Domain prefixes of every hashed or signed catalog structure, so no bytes are valid in two places. */
export const CATALOG_DOMAIN = {
	genesis: 'libershare/catalog-genesis/v1\n',
	event: 'libershare/catalog-event/v1\n',
	manifest: 'libershare/catalog-manifest/v1\n',
	log: 'libershare/catalog-log/v1\n',
	report: 'libershare/catalog-report/v1\n',
} as const;

/** Roles a grant can hand out. The founder is the network owner and is never granted. */
export const CATALOG_GRANTABLE_ROLES = ['administrator', 'moderator', 'publisher'] as const;

/** A role that can be granted to a Peer ID. */
export type CatalogGrantableRole = (typeof CATALOG_GRANTABLE_ROLES)[number];

/** Every catalog role, `founder` included. */
export type CatalogRole = 'founder' | CatalogGrantableRole;

/** Kinds of catalog events. The set is closed: an unknown kind is refused, not ignored. */
export const CATALOG_EVENT_KINDS = ['grant', 'revoke', 'put', 'delete', 'category'] as const;

/** Kind of a catalog event. */
export type CatalogEventKind = (typeof CATALOG_EVENT_KINDS)[number];

/** `via` of an event signed by the network owner acting as founder. */
export const CATALOG_VIA_GENESIS = 'genesis';

/** Hard limits of the event format. They protect every node and never decide validity of rights. */
export const CATALOG_LIMITS = {
	/** Largest encoded event blob (`{ event, sig }` in MessagePack). */
	maxEventBytes: 65536,
	/** Most parents one event may name. */
	maxParents: 16,
	maxNameBytes: 1024,
	maxDescriptionBytes: 16384,
	maxTags: 32,
	maxTagBytes: 64,
	maxContentTypeBytes: 64,
	maxImages: 64,
	maxMimeBytes: 128,
	maxCreatedBytes: 64,
	/** Longest `lishID` a catalog item may carry; matches the manifest limit. */
	maxLishIDBytes: 256,
	/** Longest name of a custom category. */
	maxCategoryNameBytes: 128,
} as const;

/**
 * Derived, unsigned genesis of the one catalog of a network. Every node holding the same network
 * computes the same hash, so no founding event and no "catalog not created yet" state exists.
 */
export interface ICatalogGenesis {
	v: 1;
	/** The network ID; it already commits to the owner. */
	catalog: string;
	/** Version of the replay rules ({@link CATALOG_RULES_VERSION}). */
	rules: 1;
}

/**
 * Image types an upload may have: the ones every desktop WebView shows (WebView2, WKWebView,
 * WebKitGTK). Images of other types received from peers are kept but not shown.
 */
export const CATALOG_IMAGE_MIMES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'];

/** Image attached to a catalog item: the original file, unchanged, addressed by its SHA-256. */
export interface IImageRef {
	/** `sha256:` + hex of the original bytes. */
	hash: string;
	/** MIME type of the original file; not a closed list. */
	mime: string;
	size: number;
	width: number;
	height: number;
}

/** Body of a `grant`: one explicit role for one Peer ID. */
export interface ICatalogGrantBody {
	subject: string;
	role: CatalogGrantableRole;
}

/** Body of a `revoke`: the hash of exactly one grant, or `genesis` when the founder renounces. */
export interface ICatalogRevokeBody {
	target: string;
}

/** Pinned manifest version of a catalog item. */
export interface ICatalogManifestRef {
	/** `sha256:` + hex of the canonical signed-manifest payload under the catalog-manifest domain. */
	hash: string;
	/** Peer ID of the manifest publisher, present only when the manifest is signed. */
	publisher?: string;
}

/** Body of a `put`: the full public state of one item. */
export interface ICatalogPutBody {
	lishID: string;
	manifest: ICatalogManifestRef;
	name: string;
	description?: string;
	tags?: string[];
	contentType?: string;
	totalSize: number;
	fileCount: number;
	images?: IImageRef[];
	/** ID of a custom category; while that category is deleted the item shows under `contentType`. */
	category?: string;
}

/** Body of a `delete`. */
export interface ICatalogDeleteBody {
	lishID: string;
}

/**
 * Body of a `category`: with `name` it creates custom category `id` or renames it, with
 * `deleted: true` it deletes it. Exactly one of the two is present.
 */
export interface ICatalogCategoryBody {
	/** 32 lowercase hex digits, random, chosen by the creator. */
	id: string;
	name?: string;
	deleted?: true;
}

/** Body type for each event kind. */
export interface CatalogEventBodies {
	grant: ICatalogGrantBody;
	revoke: ICatalogRevokeBody;
	put: ICatalogPutBody;
	delete: ICatalogDeleteBody;
	category: ICatalogCategoryBody;
}

/** One signed catalog event. Its hash and signature cover the canonical JSON of this object. */
export interface ICatalogEvent<K extends CatalogEventKind = CatalogEventKind> {
	v: 1;
	/** Network ID. */
	catalog: string;
	/** Genesis hash of the catalog. */
	genesis: string;
	/** Canonical Ed25519 Peer ID of the signer. */
	author: string;
	kind: K;
	/** Grant the author acts through: {@link CATALOG_VIA_GENESIS} for the founder, else a grant hash. */
	via: string;
	/** 0–16 event hashes, sorted, unique; empty only for an event whose only ancestor is genesis. */
	parents: string[];
	body: CatalogEventBodies[K];
	/** Informative only; nothing is ever decided by it. */
	created: string;
}

/** Event together with its detached Ed25519 signature (base64url, no padding). */
export interface ISignedCatalogEvent {
	event: ICatalogEvent;
	sig: string;
}

/** One live library item as the API returns it. */
export interface ICatalogItem {
	networkID: string;
	genesis: string;
	lishID: string;
	name: string;
	description?: string;
	tags?: string[];
	contentType?: string;
	/** Custom category of the item, present only while that category exists. */
	category?: string;
	totalSize: number;
	fileCount: number;
	images?: IImageRef[];
	/** Pinned manifest version: a download from the library accepts only this manifest. */
	manifestHash: string;
	/** Publisher of the manifest, present only when the manifest is signed. */
	manifestPublisher?: string;
	/** Peer ID that added the item; it stays theirs whoever edits it. */
	owner: string;
	/** Peer ID that made the current version. */
	editor: string;
	/** Role the item was added under. */
	addedAs: CatalogRole;
	/** Added by a founder or administrator: moderators may not touch it. */
	protected: boolean;
}

/** A live role in a catalog and the grant (or `genesis`) it comes from. */
export interface ICatalogRole {
	subject: string;
	role: CatalogRole;
	grant: string;
}

/** Page of library items. */
export interface ICatalogItemPage {
	items: ICatalogItem[];
	total: number;
}

/** Sync progress and freshness of a library. Peer counts are unverified hints and never decide anything. */
export interface ICatalogSyncStatus {
	networkID: string;
	genesis: string;
	phase: 'idle' | 'comparing' | 'fetching' | 'done' | 'failed' | 'full';
	fetched: number;
	target?: number;
	peerEntries?: number;
	entries: number;
	/** Rights are final once the whole log of at least one peer is loaded. */
	rolesFinal: boolean;
	comparedPeers: number;
	lastComparedAt?: number;
	writable: boolean;
	/** The library hit a local limit and may miss revocations: nothing of it is shown, downloaded or written. */
	locked: boolean;
	/** Which limit locked it: the history cap (`cap`) or the free-disk floor (`disk`, lifts by itself). */
	lockReason?: 'cap' | 'disk';
}

/** Editable metadata of a library item; the manifest itself never changes under an ID. */
export interface ICatalogItemMetadata {
	name?: string;
	description?: string;
	tags?: string[];
	contentType?: string;
	/** Images of the item, each uploaded first with `catalog.addImage`. */
	images?: IImageRef[];
	/** ID of a live custom category; an empty string puts the item back under its automatic category. */
	category?: string;
}

/** A live custom category of a library. */
export interface ICatalogCategory {
	id: string;
	name: string;
}

/** Where a report to one recipient stands. `dropped`: the recipient lost the right before delivery. `expired`: the report outlived its time to live. */
export type CatalogReportDeliveryState = 'pending' | 'delivered' | 'dropped' | 'expired';

/** Delivery of one sent report to one recipient. */
export interface ICatalogReportDelivery {
	recipient: string;
	state: CatalogReportDeliveryState;
	attempts: number;
	deliveredAt?: number;
	nextAttemptAt?: number;
	lastError?: string;
}

/** A report this node sent, with the delivery state per recipient. */
export interface ICatalogReportOutboxItem {
	id: string;
	networkID: string;
	lishID: string;
	/** Current local name of the item, when the library still has it. */
	itemName?: string;
	reason: string;
	createdAt: number;
	deliveries: ICatalogReportDelivery[];
}

/** A report this node received and decrypted. */
export interface ICatalogReportInboxItem {
	id: string;
	networkID: string;
	reporter: string;
	lishID: string;
	/** Name and manifest hash of the item as the reporter saw it. */
	itemName: string;
	/** The item's name in this node's library, when it is there; trust it over `itemName`. */
	localName?: string;
	manifestHash: string;
	reason: string;
	/** Reporter's clock; informative only. */
	reportedAt: string;
	receivedAt: number;
}

/** Reports of one library: received ones and the delivery state of sent ones. */
export interface ICatalogReports {
	inbox: ICatalogReportInboxItem[];
	outbox: ICatalogReportOutboxItem[];
}
