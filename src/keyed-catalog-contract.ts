import type {
  ExtendInventoryCatalogInput,
  InventoryCollectionDefinitionRevision,
  InventoryCompositionDefinitionRevision,
  InventoryFungibilityPoolDefinitionRevision,
  InventoryItemDefinitionRevision,
  InventoryPackagingDefinitionRevision,
  InventoryTransformationDefinitionRevision,
} from "./catalog.js";
import type { InventorySegmentedResult } from "./segmented-state.js";

/** Exact catalogue row families retained beneath one published catalogue commitment. */
export enum InventoryCatalogRecordKind {
  /** Immutable item/form definition. */
  ItemRevision = "item-revision",
  /** Immutable exact package definition. */
  PackagingRevision = "packaging-revision",
  /** Immutable heterogeneous composition definition. */
  CompositionRevision = "composition-revision",
  /** Immutable transformation definition. */
  TransformationRevision = "transformation-revision",
  /** Immutable collection definition. */
  CollectionRevision = "collection-revision",
  /** Immutable fungibility pool definition. */
  FungibilityRevision = "fungibility-revision",
  /** Current item revision by stable item identity. */
  ActiveItem = "active-item",
  /** Current composition revision by stable composition identity. */
  ActiveComposition = "active-composition",
  /** Current transformation revision by stable transformation identity. */
  ActiveTransformation = "active-transformation",
  /** Current collection revision by stable collection identity. */
  ActiveCollection = "active-collection",
  /** Current fungibility revision by stable pool identity. */
  ActiveFungibility = "active-fungibility",
  /** Immutable composition owner of one exact source packaging revision. */
  SourceComposition = "source-composition",
}

/** One exact row identity; kind keeps otherwise equal identifiers in distinct namespaces. */
export interface InventoryCatalogKey {
  /** Revision, active-pointer or source-binding family. */
  readonly kind: InventoryCatalogRecordKind;
  /** Revision identity for definitions, stable entity identity for pointers, or exact source package. */
  readonly id: string;
}

/** Immutable item row content before its payload digest is attached. */
export interface InventoryCatalogItemRecordContent {
  /** Item revision row discriminator. */
  readonly kind: InventoryCatalogRecordKind.ItemRevision;
  /** Exact immutable revision identity. */
  readonly id: string;
  /** Complete normalized item definition. */
  readonly definition: InventoryItemDefinitionRevision;
}

/** Immutable packaging row content before its payload digest is attached. */
export interface InventoryCatalogPackagingRecordContent {
  /** Packaging revision row discriminator. */
  readonly kind: InventoryCatalogRecordKind.PackagingRevision;
  /** Exact immutable revision identity. */
  readonly id: string;
  /** Complete normalized packaging definition. */
  readonly definition: InventoryPackagingDefinitionRevision;
}

/** Immutable composition row content before its payload digest is attached. */
export interface InventoryCatalogCompositionRecordContent {
  /** Composition revision row discriminator. */
  readonly kind: InventoryCatalogRecordKind.CompositionRevision;
  /** Exact immutable revision identity. */
  readonly id: string;
  /** Complete normalized composition definition. */
  readonly definition: InventoryCompositionDefinitionRevision;
}

/** Immutable transformation row content before its payload digest is attached. */
export interface InventoryCatalogTransformationRecordContent {
  /** Transformation revision row discriminator. */
  readonly kind: InventoryCatalogRecordKind.TransformationRevision;
  /** Exact immutable revision identity. */
  readonly id: string;
  /** Complete normalized transformation definition. */
  readonly definition: InventoryTransformationDefinitionRevision;
  /** Stable item identities resolved from the exact input/output revisions for indexed discovery. */
  readonly itemIds: readonly string[];
}

/** Immutable collection row content before its payload digest is attached. */
export interface InventoryCatalogCollectionRecordContent {
  /** Collection revision row discriminator. */
  readonly kind: InventoryCatalogRecordKind.CollectionRevision;
  /** Exact immutable revision identity. */
  readonly id: string;
  /** Complete normalized collection definition. */
  readonly definition: InventoryCollectionDefinitionRevision;
}

/** Immutable fungibility row content before its payload digest is attached. */
export interface InventoryCatalogFungibilityRecordContent {
  /** Fungibility revision row discriminator. */
  readonly kind: InventoryCatalogRecordKind.FungibilityRevision;
  /** Exact immutable revision identity. */
  readonly id: string;
  /** Complete normalized fungibility definition. */
  readonly definition: InventoryFungibilityPoolDefinitionRevision;
}

/** Current active target or immutable source-composition binding. */
export interface InventoryCatalogPointerRecordContent {
  /** Active entity family or exact source-composition binding. */
  readonly kind:
    | InventoryCatalogRecordKind.ActiveItem
    | InventoryCatalogRecordKind.ActiveComposition
    | InventoryCatalogRecordKind.ActiveTransformation
    | InventoryCatalogRecordKind.ActiveCollection
    | InventoryCatalogRecordKind.ActiveFungibility
    | InventoryCatalogRecordKind.SourceComposition;
  /** Stable entity identity, or exact source packaging identity for a binding. */
  readonly id: string;
  /** Exact retained target revision. */
  readonly revisionId: string;
}

/** Typed normalized payload of one keyed catalogue record. */
export type InventoryCatalogRecordContent =
  | InventoryCatalogItemRecordContent
  | InventoryCatalogPackagingRecordContent
  | InventoryCatalogCompositionRecordContent
  | InventoryCatalogTransformationRecordContent
  | InventoryCatalogCollectionRecordContent
  | InventoryCatalogFungibilityRecordContent
  | InventoryCatalogPointerRecordContent;

/** Payload commitment established during catalogue admission and publication; readers enforce the captured catalogue root. */
export interface InventoryCatalogRecordCommitment {
  /** Digest binding row kind, identity and complete normalized content. */
  readonly digest: string;
}

/** One complete typed row whose visibility belongs to a published catalogue head. */
export type InventoryCatalogRecord = InventoryCatalogRecordContent & InventoryCatalogRecordCommitment;

/** Inputs for a batch of exact row reads at one captured catalogue commitment. */
export interface ReadInventoryCatalogRecordsInput {
  /** Accepted catalogue commitment; a different current root must reject this read. */
  readonly catalogRoot: string;
  /** Requested keys, preserving request order in the result. */
  readonly keys: readonly InventoryCatalogKey[];
}

/** Indexed relationship families used by selected catalogue readers. */
export enum InventoryCatalogQueryIndex {
  /** Every retained item revision for one stable item. */
  ItemRevisionsByItem = "item-revisions-by-item",
  /** Every exact package revision for one item revision. */
  PackagingByItemRevision = "packaging-by-item-revision",
  /**
   * All retained transformation revisions consuming one exact item revision, including inactive revisions.
   * Prepared catalogue lookups apply active-pointer filtering to these bucket rows.
   */
  TransformationsFromRevision = "transformations-from-revision",
  /**
   * All retained transformation revisions producing one exact item revision, including inactive revisions.
   * Prepared catalogue lookups apply active-pointer filtering to these bucket rows.
   */
  TransformationsToRevision = "transformations-to-revision",
  /** Transformation definitions touching one stable item identity. */
  TransformationsForItem = "transformations-for-item",
}

/** Inputs for a bounded page from one exact catalogue relationship bucket. */
export interface QueryInventoryCatalogRecordsInput {
  /** Accepted catalogue commitment, shared with exact row reads. */
  readonly catalogRoot: string;
  /** Exact indexed relationship to read. */
  readonly index: InventoryCatalogQueryIndex;
  /** Stable item or exact revision identity owning the bucket. */
  readonly id: string;
  /** Exclusive last revision identity; compare with the same locale-independent UTF-16 code-unit order as page records. */
  readonly afterRevisionId?: string;
  /** Maximum returned records in this page; callers supply a positive safe integer. */
  readonly limit: number;
}

/** One indexed catalogue page at the requested published root. */
export interface InventoryCatalogRecordPage {
  /** Complete committed records sorted by immutable revision identity in locale-independent UTF-16 code-unit order. */
  readonly records: readonly InventoryCatalogRecord[];
  /** Exclusive continuation in that same UTF-16 code-unit order when the bucket has more records. */
  readonly nextAfterRevisionId?: string;
}

/** Exact persistent catalogue reads without whole-snapshot materialization. */
export interface InventoryCatalogKeyedReader {
  /**
   * Return one record per requested key in request order, with undefined for missing keys at the captured root.
   * Throw InventoryCatalogRevisionConflictError when the requested root no longer matches the published root.
   */
  readInventoryCatalogRecords(input: ReadInventoryCatalogRecordsInput): InventorySegmentedResult<readonly (InventoryCatalogRecord | undefined)[]>;
  /**
   * Read one relationship bucket without scanning unrelated catalogue rows; an empty bucket is a successful page.
   * Throw InventoryCatalogRevisionConflictError when the requested root no longer matches the published root.
   */
  queryInventoryCatalogRecords(input: QueryInventoryCatalogRecordsInput): InventorySegmentedResult<InventoryCatalogRecordPage>;
}

/** Original append/activation declaration, independent of any mutable catalogue head. */
export type InventoryCatalogExtension = Omit<ExtendInventoryCatalogInput, "catalog">;

/** Frozen touched catalogue writes under the existing shared publication fence. */
export interface InventoryCatalogDelta {
  /** Current incremental catalogue protocol, distinct from a complete snapshot digest. */
  readonly format: "inventoryonce-catalog-delta-v1";
  /** Published predecessor commitment used to validate the declaration. */
  readonly baseCatalogRoot: string;
  /** Versioned commitment after applying the canonical touched records. */
  readonly catalogRoot: string;
  /** Only changed immutable definitions, active pointers and source bindings. */
  readonly records: readonly InventoryCatalogRecord[];
}

/** Shared semantic admission inputs for an incremental catalogue declaration. */
export interface PrepareInventoryCatalogDeltaInput {
  /** Exact keyed lookup owner at the captured publication root. */
  readonly reader: Pick<InventoryCatalogKeyedReader, "readInventoryCatalogRecords">;
  /** Captured predecessor commitment. */
  readonly catalogRoot: string;
  /** Original typed append/activation declaration. */
  readonly extension: InventoryCatalogExtension;
}

/** Inputs for advancing the versioned catalogue publication commitment. */
export interface AdvanceInventoryCatalogRootInput {
  /** Published predecessor commitment. */
  readonly catalogRoot: string;
  /** Canonical changed rows whose exact payload commitments advance the root. */
  readonly records: readonly InventoryCatalogRecord[];
}

/** A keyed read observed a different catalogue publication than its captured root. */
export class InventoryCatalogRevisionConflictError extends Error {
  /** Retain the exact expected and observed commitments for caller retry policy. */
  constructor(
    /** Commitment captured by the reader. */
    readonly expectedCatalogRoot: string,
    /** Commitment currently published by the adapter. */
    readonly actualCatalogRoot: string,
  ) {
    super("Inventory catalogue publication changed during scoped planning.");
    this.name = "InventoryCatalogRevisionConflictError";
  }
}
