import {
  defineInventoryCatalog,
  inventoryCatalogFromSnapshot,
  inventoryCatalogSnapshot,
  type InventoryCatalogSnapshot,
  type InventoryCollectionDefinitionRevision,
  type InventoryCompositionDefinitionRevision,
  type InventoryFungibilityPoolDefinitionRevision,
  type InventoryItemDefinitionRevision,
  type InventoryPackagingDefinitionRevision,
  type InventoryTransformationDefinitionRevision,
} from "./catalog.js";
import { compareInventoryIdentityText } from "./ordering.js";
import { createInventorySparseRecord, setInventorySparseRecordValue } from "./sparse-record.js";
import {
  advanceInventoryCatalogRoot,
  INVENTORY_EMPTY_CATALOG_ROOT,
  inventoryCatalogKeyIdentity,
  inventoryCatalogRecordDigest,
} from "./keyed-catalog-admission.js";
import {
  InventoryCatalogQueryIndex,
  InventoryCatalogRecordKind,
  InventoryCatalogRevisionConflictError,
  type InventoryCatalogDelta,
  type InventoryCatalogKeyedReader,
  type InventoryCatalogRecord,
  type InventoryCatalogRecordContent,
  type InventoryCatalogRecordPage,
  type QueryInventoryCatalogRecordsInput,
  type ReadInventoryCatalogRecordsInput,
} from "./keyed-catalog-contract.js";

/** One exact relationship bucket containing a catalogue revision. */
export interface InventoryCatalogIndexMembership {
  /** Core-owned relationship whose records share one indexed bucket. */
  readonly index: InventoryCatalogQueryIndex;
  /** Stable item or exact item revision owning the bucket. */
  readonly id: string;
}

/** Derive selected relationship indexes from the same normalized record used by every adapter. */
export function inventoryCatalogRecordIndexMemberships(record: InventoryCatalogRecord): readonly InventoryCatalogIndexMembership[] {
  switch (record.kind) {
    case InventoryCatalogRecordKind.ItemRevision:
      return [{ index: InventoryCatalogQueryIndex.ItemRevisionsByItem, id: record.definition.itemId }];
    case InventoryCatalogRecordKind.PackagingRevision:
      return [{ index: InventoryCatalogQueryIndex.PackagingByItemRevision, id: record.definition.itemRevisionId }];
    case InventoryCatalogRecordKind.TransformationRevision: {
      /** Repeated definition lines still contribute one membership to each exact bucket. */
      const memberships = new Map<string, InventoryCatalogIndexMembership>();
      for (const line of record.definition.inputs) {
        const membership = { index: InventoryCatalogQueryIndex.TransformationsFromRevision, id: line.itemRevisionId };
        memberships.set(catalogIndexIdentity(membership), membership);
      }
      for (const line of record.definition.outputs) {
        const membership = { index: InventoryCatalogQueryIndex.TransformationsToRevision, id: line.itemRevisionId };
        memberships.set(catalogIndexIdentity(membership), membership);
      }
      for (const id of record.itemIds) {
        const membership = { index: InventoryCatalogQueryIndex.TransformationsForItem, id };
        memberships.set(catalogIndexIdentity(membership), membership);
      }
      return [...memberships.values()];
    }
    default:
      return [];
  }
}

/** Convert an explicit complete import/export snapshot into the current keyed record representation. */
export function inventoryCatalogRecordsFromSnapshot(snapshot: InventoryCatalogSnapshot): readonly InventoryCatalogRecord[] {
  const catalog = inventoryCatalogFromSnapshot(snapshot);
  const records: InventoryCatalogRecord[] = [];
  /** Attach the shared complete row commitment to a normalized snapshot fact. */
  const append = (content: InventoryCatalogRecordContent): void => {
    records.push({ ...content, digest: inventoryCatalogRecordDigest(content) });
  };
  for (const definition of catalog.itemRevisions) append({ kind: InventoryCatalogRecordKind.ItemRevision, id: definition.revisionId, definition });
  for (const definition of catalog.packagingRevisions) append({ kind: InventoryCatalogRecordKind.PackagingRevision, id: definition.revisionId, definition });
  for (const definition of catalog.compositionRevisions) {
    append({ kind: InventoryCatalogRecordKind.CompositionRevision, id: definition.revisionId, definition });
    append({ kind: InventoryCatalogRecordKind.SourceComposition, id: definition.sourcePackagingRevisionId, revisionId: definition.revisionId });
  }
  for (const definition of catalog.transformationRevisions) {
    const itemIds = new Set<string>();
    for (const line of definition.inputs) itemIds.add(catalog.itemRevision(line.itemRevisionId).itemId);
    for (const line of definition.outputs) itemIds.add(catalog.itemRevision(line.itemRevisionId).itemId);
    append({ kind: InventoryCatalogRecordKind.TransformationRevision, id: definition.revisionId, definition, itemIds: [...itemIds].sort(compareInventoryIdentityText) });
  }
  for (const definition of catalog.collectionRevisions) append({ kind: InventoryCatalogRecordKind.CollectionRevision, id: definition.revisionId, definition });
  for (const definition of catalog.fungibilityRevisions) append({ kind: InventoryCatalogRecordKind.FungibilityRevision, id: definition.revisionId, definition });
  for (const [id, revisionId] of Object.entries(catalog.activeItemRevisionIds)) append({ kind: InventoryCatalogRecordKind.ActiveItem, id, revisionId });
  for (const [id, revisionId] of Object.entries(catalog.activeCompositionRevisionIds)) append({ kind: InventoryCatalogRecordKind.ActiveComposition, id, revisionId });
  for (const [id, revisionId] of Object.entries(catalog.activeTransformationRevisionIds)) append({ kind: InventoryCatalogRecordKind.ActiveTransformation, id, revisionId });
  for (const [id, revisionId] of Object.entries(catalog.activeCollectionRevisionIds)) append({ kind: InventoryCatalogRecordKind.ActiveCollection, id, revisionId });
  for (const [id, revisionId] of Object.entries(catalog.activeFungibilityRevisionIds)) append({ kind: InventoryCatalogRecordKind.ActiveFungibility, id, revisionId });
  return records;
}

/** Materialize a deliberately complete keyed export through the existing full catalogue validator. */
export function inventoryCatalogSnapshotFromRecords(records: readonly InventoryCatalogRecord[]): InventoryCatalogSnapshot {
  /** Retained immutable revisions are collected independently of which revision is currently active. */
  const itemRevisions: InventoryItemDefinitionRevision[] = [];
  const packagingRevisions: InventoryPackagingDefinitionRevision[] = [];
  const compositionRevisions: InventoryCompositionDefinitionRevision[] = [];
  const transformationRevisions: InventoryTransformationDefinitionRevision[] = [];
  const collectionRevisions: InventoryCollectionDefinitionRevision[] = [];
  const fungibilityRevisions: InventoryFungibilityPoolDefinitionRevision[] = [];
  /** Current entity pointers select among the retained revisions without discarding historical definitions. */
  const activeItemRevisionIds = createInventorySparseRecord<string>();
  const activeCompositionRevisionIds = createInventorySparseRecord<string>();
  const activeTransformationRevisionIds = createInventorySparseRecord<string>();
  const activeCollectionRevisionIds = createInventorySparseRecord<string>();
  const activeFungibilityRevisionIds = createInventorySparseRecord<string>();
  for (const record of records) {
    switch (record.kind) {
      case InventoryCatalogRecordKind.ItemRevision: itemRevisions.push(record.definition); break;
      case InventoryCatalogRecordKind.PackagingRevision: packagingRevisions.push(record.definition); break;
      case InventoryCatalogRecordKind.CompositionRevision: compositionRevisions.push(record.definition); break;
      case InventoryCatalogRecordKind.TransformationRevision: transformationRevisions.push(record.definition); break;
      case InventoryCatalogRecordKind.CollectionRevision: collectionRevisions.push(record.definition); break;
      case InventoryCatalogRecordKind.FungibilityRevision: fungibilityRevisions.push(record.definition); break;
      case InventoryCatalogRecordKind.ActiveItem: setInventorySparseRecordValue(activeItemRevisionIds, record.id, record.revisionId); break;
      case InventoryCatalogRecordKind.ActiveComposition: setInventorySparseRecordValue(activeCompositionRevisionIds, record.id, record.revisionId); break;
      case InventoryCatalogRecordKind.ActiveTransformation: setInventorySparseRecordValue(activeTransformationRevisionIds, record.id, record.revisionId); break;
      case InventoryCatalogRecordKind.ActiveCollection: setInventorySparseRecordValue(activeCollectionRevisionIds, record.id, record.revisionId); break;
      case InventoryCatalogRecordKind.ActiveFungibility: setInventorySparseRecordValue(activeFungibilityRevisionIds, record.id, record.revisionId); break;
      case InventoryCatalogRecordKind.SourceComposition: break;
    }
  }
  return inventoryCatalogSnapshot(defineInventoryCatalog({
    itemRevisions, activeItemRevisionIds, packagingRevisions,
    compositionRevisions, activeCompositionRevisionIds,
    transformationRevisions, activeTransformationRevisionIds,
    collectionRevisions, activeCollectionRevisionIds,
    fungibilityRevisions, activeFungibilityRevisionIds,
  }));
}

/** Establish a versioned initial commitment from an explicit complete bootstrap snapshot. */
export function inventoryCatalogRootFromSnapshot(snapshot: InventoryCatalogSnapshot): string {
  return advanceInventoryCatalogRoot({ catalogRoot: INVENTORY_EMPTY_CATALOG_ROOT, records: inventoryCatalogRecordsFromSnapshot(snapshot) });
}

/** Explicit initial snapshot and its already published commitment when reopening a materialized world. */
export interface InMemoryInventoryKeyedCatalogStoreInput {
  /** Complete import/initial world snapshot; ordinary publications use touched deltas instead. */
  readonly snapshot: InventoryCatalogSnapshot;
  /** Retained commitment when this snapshot was materialized after incremental publication. */
  readonly catalogRoot?: string;
}

/** Exact revision identities and rows maintained for one selected relationship bucket. */
interface InventoryCatalogIndexBucket {
  /** Sorted revision identities permit bounded cursor pages without re-sorting the bucket. */
  readonly revisionIds: string[];
  /** Committed row by revision identity. */
  readonly records: Map<string, InventoryCatalogRecord>;
}

/** Reference keyed catalogue storage; admission stays with the shared declaration planner. */
export class InMemoryInventoryKeyedCatalogStore implements InventoryCatalogKeyedReader {
  /** Current versioned commitment, advanced only with its complete touched record set. */
  private catalogRoot: string;
  /** Exact immutable revision, active pointer and source binding rows. */
  private readonly records = new Map<string, InventoryCatalogRecord>();
  /** Selected relationship buckets maintained from the shared core membership function. */
  private readonly indexes = new Map<string, InventoryCatalogIndexBucket>();

  /** Seed a complete initial world, sorting each collected relationship bucket once and retaining its published commitment. */
  constructor(input: InMemoryInventoryKeyedCatalogStoreInput) {
    const records = inventoryCatalogRecordsFromSnapshot(input.snapshot);
    // Normalized bootstrap rows have unique exact identities; collect each membership before ordering its complete bucket.
    for (const record of records) {
      this.records.set(inventoryCatalogKeyIdentity(record), record);
      for (const membership of inventoryCatalogRecordIndexMemberships(record)) {
        const identity = catalogIndexIdentity(membership);
        let bucket = this.indexes.get(identity);
        if (bucket === undefined) {
          bucket = { revisionIds: [], records: new Map() };
          this.indexes.set(identity, bucket);
        }
        bucket.revisionIds.push(record.id);
        bucket.records.set(record.id, record);
      }
    }
    for (const bucket of this.indexes.values()) bucket.revisionIds.sort(compareInventoryIdentityText);
    this.catalogRoot = input.catalogRoot ?? advanceInventoryCatalogRoot({ catalogRoot: INVENTORY_EMPTY_CATALOG_ROOT, records });
  }

  /** Read the constant-size currently published catalogue commitment. */
  root(): string {
    return this.catalogRoot;
  }

  /** Read only the exact requested rows at the captured commitment. */
  readInventoryCatalogRecords(input: ReadInventoryCatalogRecordsInput): readonly (InventoryCatalogRecord | undefined)[] {
    this.assertRoot(input.catalogRoot);
    const result: (InventoryCatalogRecord | undefined)[] = [];
    for (const key of input.keys) result.push(this.records.get(inventoryCatalogKeyIdentity(key)));
    return result;
  }

  /** Page one already sorted relationship bucket without scanning unrelated definitions. */
  queryInventoryCatalogRecords(input: QueryInventoryCatalogRecordsInput): InventoryCatalogRecordPage {
    this.assertRoot(input.catalogRoot);
    const bucket = this.indexes.get(catalogIndexIdentity(input));
    if (bucket === undefined) return { records: [] };
    const start = input.afterRevisionId === undefined ? 0 : catalogRevisionInsertionIndex(bucket.revisionIds, input.afterRevisionId, true);
    const end = Math.min(start + input.limit, bucket.revisionIds.length);
    const records: InventoryCatalogRecord[] = [];
    for (let index = start; index < end; index += 1) {
      const id = bucket.revisionIds[index];
      if (id === undefined) continue;
      const record = bucket.records.get(id);
      if (record !== undefined) records.push(record);
    }
    const nextAfterRevisionId = end < bucket.revisionIds.length ? bucket.revisionIds[end - 1] : undefined;
    return { records, ...(nextAfterRevisionId === undefined ? {} : { nextAfterRevisionId }) };
  }

  /** Publish admitted records and merge each affected bucket before advancing the shared commitment. */
  publish(delta: InventoryCatalogDelta): void {
    this.assertRoot(delta.baseCatalogRoot);
    /** Only newly indexed identities need ordering; retained rows keep their existing bucket slots. */
    const additionsByBucket = new Map<InventoryCatalogIndexBucket, string[]>();
    for (const record of delta.records) {
      this.records.set(inventoryCatalogKeyIdentity(record), record);
      for (const membership of inventoryCatalogRecordIndexMemberships(record)) {
        const identity = catalogIndexIdentity(membership);
        let bucket = this.indexes.get(identity);
        if (bucket === undefined) {
          bucket = {
            /** Publish new revision identities in deterministic sorted order. */
            revisionIds: [],
            /** Retain the accepted definition for each indexed identity. */
            records: new Map(),
          };
          this.indexes.set(identity, bucket);
        }
        if (!bucket.records.has(record.id)) {
          const additions = additionsByBucket.get(bucket);
          if (additions === undefined) additionsByBucket.set(bucket, [record.id]);
          else additions.push(record.id);
        }
        bucket.records.set(record.id, record);
      }
    }
    for (const [bucket, additions] of additionsByBucket) {
      if (additions.length === 1) {
        // Preserve the existing binary-search insertion for one newly indexed revision.
        for (const id of additions) {
          bucket.revisionIds.splice(catalogRevisionInsertionIndex(bucket.revisionIds, id, false), 0, id);
        }
        continue;
      }
      additions.sort(/** Merge from the largest new identity so unread retained IDs are never overwritten. */
        (left, right) => compareInventoryIdentityText(right, left));
      /** Read each retained suffix identity at most once during this bucket's complete merge. */
      let retainedIndex = bucket.revisionIds.length - 1;
      /** Fill the final sorted array backwards without repeatedly shifting the retained suffix. */
      let writeIndex = bucket.revisionIds.length + additions.length - 1;
      for (const id of additions) {
        let retainedId = bucket.revisionIds[retainedIndex];
        while (retainedId !== undefined && compareInventoryIdentityText(retainedId, id) > 0) {
          bucket.revisionIds[writeIndex] = retainedId;
          writeIndex -= 1;
          retainedIndex -= 1;
          retainedId = bucket.revisionIds[retainedIndex];
        }
        bucket.revisionIds[writeIndex] = id;
        writeIndex -= 1;
      }
    }
    this.catalogRoot = delta.catalogRoot;
  }

  /** Materialize every current definition only for an explicit complete-world/export request. */
  materialize(): InventoryCatalogSnapshot {
    return inventoryCatalogSnapshotFromRecords([...this.records.values()]);
  }

  /** Reject a read/publication whose captured catalogue no longer owns the current rows. */
  private assertRoot(expectedCatalogRoot: string): void {
    if (expectedCatalogRoot !== this.catalogRoot) throw new InventoryCatalogRevisionConflictError(expectedCatalogRoot, this.catalogRoot);
  }
}

/** Stable collision-free identity of one exact selected catalogue bucket. */
function catalogIndexIdentity(membership: InventoryCatalogIndexMembership): string {
  return JSON.stringify([membership.index, membership.id]);
}

/** Find the lower or exclusive upper bound in one retained sorted revision bucket. */
function catalogRevisionInsertionIndex(ids: readonly string[], id: string, exclusive: boolean): number {
  let low = 0;
  let high = ids.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const candidate = ids[middle];
    if (candidate !== undefined && (candidate < id || (exclusive && candidate === id))) low = middle + 1;
    else high = middle;
  }
  return low;
}
