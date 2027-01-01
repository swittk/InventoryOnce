/** Flat database field supported by the portable document layout. */
export type InventoryOnceAtomicScalar = string | number | boolean | null;

/** Scalar columns of one durable row, excluding any SDK wrapper. */
export type InventoryOnceAtomicDocument = Readonly<Record<string, InventoryOnceAtomicScalar>>;

/** Scalar kinds a database port uses to declare a document family. */
export type InventoryOnceAtomicFieldKind = 'String' | 'Number' | 'Boolean';

/** Portable field declarations, not database names, indexes or permissions. */
export type InventoryOnceAtomicClassFields = Readonly<Record<string, InventoryOnceAtomicFieldKind>>;

/** Storage methods shared by immutable plans, histories and journal writers. */
export interface InventoryOnceImmutableDocumentPort {
  /** Declare one named row family; physical naming, indexes and permissions belong to the port. */
  ensureClass(family: string, fields: InventoryOnceAtomicClassFields): Promise<void>;
  /** Read a deterministic row from primary storage. */
  read(family: string, id: string): Promise<InventoryOnceAtomicDocument | undefined>;
  /**
   * Read from primary or with equivalent repaired-head visibility, in input order including missing slots.
   * Include every immutable row `read` already returns: a plan manifest and its chunks are read separately.
   */
  readMany(
    family: string,
    ids: readonly string[],
  ): Promise<readonly (InventoryOnceAtomicDocument | undefined)[]>;
  /** Atomically create the deterministic row without overwriting an existing identity. */
  create(family: string, id: string, row: InventoryOnceAtomicDocument): Promise<'created' | 'existing'>;
}

/** One bounded indexed journal posting page. */
export interface InventoryOnceJournalPostingQuery {
  /** Stable clinic inventory stream. */
  readonly namespaceId: string;
  /** Exact union of resource keys. */
  readonly resourceKeys: readonly string[];
  /** Inclusive lower sequence bound. */
  readonly from: number;
  /** Inclusive upper sequence bound. */
  readonly through: number;
  /** Durable traversal direction. */
  readonly direction: 1 | -1;
  /** Maximum returned posting rows. */
  readonly limit: number;
}

/** Indexed SQL/document read seam for the portable journal. */
export interface InventoryOnceIndexedJournalPort extends InventoryOnceImmutableDocumentPort {
  /** Both state and posting queries fill the requested limit unless the range ends. */
  readonly fillsPages?: true;
  /**
   * Primary read of matching namespace/keys within both inclusive sequence bounds.
   * Return a contiguous prefix in requested sequence order, with duplicates adjacent; limit counts raw postings.
   * A short prefix is allowed. An empty result means no matching rows remain.
   */
  readJournalPostings(input: InventoryOnceJournalPostingQuery): Promise<readonly InventoryOnceAtomicDocument[]>;
}

/** CAS capability required when atomically changing the singleton publication head. */
export interface InventoryOncePublicationDocumentPort extends InventoryOnceImmutableDocumentPort {
  /** Replace specified columns only when every expected scalar still matches. */
  compareAndSet(
    family: string,
    id: string,
    expected: InventoryOnceAtomicDocument,
    replacement: InventoryOnceAtomicDocument,
  ): Promise<boolean>;
}

/** One bounded page of current native facts using exact database indexes. */
export interface InventoryOnceStateRecordQuery {
  /** Stable clinic inventory stream. */
  readonly namespaceId: string;
  /** One current fact table. */
  readonly recordKind: string;
  /** Exact item identity when the requested facts are item-scoped. */
  readonly itemId?: string;
  /** Union of exact item postings, intersected with other supplied filters. */
  readonly itemIds?: readonly string[];
  /** Exact item-qualified lot identities on current positions. */
  readonly lotIdentities?: readonly string[];
  /** Only definitions with an explicit lot or placement cutoff. */
  readonly hasUseBy?: true;
  /** Only live, embodied placement nodes that accept stock. */
  readonly activeHolder?: true;
  /** Direct children of any selected placement parent. */
  readonly parentNodeIds?: readonly string[];
  /** Selected retained item revisions. */
  readonly itemRevisionIds?: readonly string[];
  /** Selected direct placements. */
  readonly placementNodeIds?: readonly string[];
  /** One parent whose immediate children are requested. */
  readonly parentNodeId?: string;
  /** Serial union within the supplied item namespace. */
  readonly serialIds?: readonly string[];
  /** Exact held positions; an empty string selects broad claim postings. */
  readonly positionIds?: readonly string[];
  /** Complete core source-node identity for an outgoing genealogy lookup. */
  readonly genealogyFromNodeIdentity?: string;
  /** Exact catalogue relationship bucket; record keys retain revision order within the bucket. */
  readonly catalogIndexBucket?: string;
  /** Exact item and count source pair, excluding counts with no source reference. */
  readonly countSourceKey?: string;
  /** Claim activity interval containing this authority time: activeFrom inclusive, activeThrough exclusive. */
  readonly activeAt?: number;
  /** Exclusive last identity from the previous page. */
  readonly afterKey?: string;
  /** Exclusive upper bound for an indexed record-key family. */
  readonly beforeKey?: string;
  /** Maximum rows in a primary (or equivalent repaired-head) read, ordered by record key. Any nonempty page can have a successor; only an empty page ends the stream. */
  readonly limit: number;
}

/** Result of idempotently creating one immutable deterministic document. */
export enum InventoryOnceAtomicCreateResult {
  /** This call created the document. */
  Created = 'created',
  /** A document with the same deterministic identity already existed. */
  Existing = 'existing',
}

/** Full native document adapter port, without tenant-specific policies or Parse dependencies. */
export interface InventoryOnceAtomicDocumentPort
  extends InventoryOncePublicationDocumentPort, InventoryOnceIndexedJournalPort {
  /** Return a contiguous prefix of matching present rows in key order, starting with the first match after the cursor. */
  readStateRecords(input: InventoryOnceStateRecordQuery): Promise<readonly InventoryOnceAtomicDocument[]>;
}
