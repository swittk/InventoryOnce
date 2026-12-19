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
  /** Read deterministic rows in the given input order, including missing positions. */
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
  /**
   * Primary read of matching namespace/keys within both inclusive sequence bounds.
   * Return rows in requested sequence order, with duplicates adjacent; limit counts raw postings.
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
