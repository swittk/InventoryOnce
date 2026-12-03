import {
  InventoryCollectionMemberKind,
  compareTransformationRevision,
  findItemMeasurementAxis,
  inventoryCollectionMemberItemRevisionIds,
  type InventoryCatalog,
  type InventoryCollectionDefinitionRevision,
  type InventoryCollectionRevisionId,
  type InventoryItemDefinitionRevision,
  type InventoryPackagingDefinitionRevision,
  type InventoryTransformationDefinitionRevision,
} from "./catalog.js";
import {
  InventoryCatalogQueryIndex,
  InventoryCatalogRecordKind,
  type InventoryCatalogKey,
  type InventoryCatalogKeyedReader,
  type InventoryCatalogRecord,
  type QueryInventoryCatalogRecordsInput,
} from "./keyed-catalog-contract.js";
import {
  inventoryCatalogKeyIdentity,
  createInventoryCatalogClosureState,
  extendInventoryCatalogClosure,
} from "./keyed-catalog-admission.js";
import type { ItemRevisionId } from "./model.js";
import { compareInventoryIdentityText } from "./ordering.js";
import { inventoryCatalogRecordIndexMemberships } from "./keyed-catalog-store.js";

/**
 * Synchronous exact catalogue lookups backed by explicitly prepared keys and complete selected buckets.
 * Canonical catalogues provide the same methods. This view exposes no complete revision arrays,
 * whole-catalogue digest, or snapshot; unprepared keys and indexed buckets fail explicitly.
 */
export interface InventoryCatalogLookup extends Pick<InventoryCatalog,
  "activeItem" | "itemRevision" | "itemRevisionsForItem" |
  "packagingRevision" | "packagingRevisionsForItemRevision" |
  "activeComposition" | "compositionRevision" | "compositionForSourcePackagingRevision" |
  "activeTransformation" | "transformationRevision" |
  "transformationsForItem" | "transformationsFromRevision" | "transformationsToRevision" |
  "transformationsBetweenRevisions" | "activeCollection" | "collectionRevision" |
  "collectionItemRevisionIds" | "activeFungibilityPool" | "fungibilityRevision" | "measurementAxis"
> {}

/** Exact roots and complete indexed buckets needed by one synchronous catalogue consumer. */
export interface PrepareInventoryCatalogLookupInput {
  /** Coherent exact-row and indexed-page reader for the captured catalogue root. */
  readonly reader: InventoryCatalogKeyedReader;
  /** Published commitment shared by every page and dependency read. */
  readonly catalogRoot: string;
  /** Exact definition, active-pointer, or source-binding roots required by the consumer. */
  readonly keys: readonly InventoryCatalogKey[];
  /** Complete selected relationship buckets; other bucket methods remain unavailable. */
  readonly indexes?: readonly Pick<QueryInventoryCatalogRecordsInput, "index" | "id">[];
}

/** A private captured lookup may include already admitted publication rows before its fence is attempted. */
interface PrepareInventoryExtensibleCatalogLookupInput extends PrepareInventoryCatalogLookupInput {
  /** Shared admission's changed rows overlaid on the captured predecessor, never a new declaration. */
  readonly admittedRecords?: readonly InventoryCatalogRecord[];
}

/** Bound each page while continuing until the explicitly selected bucket is complete. */
const catalogLookupPageSize = 256;

/** Distinguish equal owner identities used by different relationship indexes. */
function inventoryCatalogLookupBucketIdentity({
  index, id,
}: Pick<QueryInventoryCatalogRecordsInput, "index" | "id">): string {
  return JSON.stringify([index, id]);
}

/** A semantic lookup and its private same-root dependency loader for one planning attempt. */
export interface InventoryExtensibleCatalogLookup {
  /** Synchronous access to definitions already prepared for this attempt. */
  readonly catalog: InventoryCatalogLookup;
  /** Read one prepared exact row or its captured absence without another adapter request. */
  readonly recordForKey: (key: InventoryCatalogKey) => InventoryCatalogRecord | undefined;
  /** Load only unseen exact keys and dependencies, retaining the same semantic lookup. */
  readonly catalogForKeys: (keys: readonly InventoryCatalogKey[]) => Promise<InventoryCatalogLookup>;
  /** Complete only new relationship buckets at this captured root, retaining earlier pages and dependencies. */
  readonly catalogForIndexes: (
    indexes: readonly Pick<QueryInventoryCatalogRecordsInput, "index" | "id">[],
  ) => Promise<InventoryCatalogLookup>;
}

/** Read selected buckets and their exact dependency closure once, then expose synchronous catalogue methods. */
export async function prepareInventoryCatalogLookup(input: PrepareInventoryCatalogLookupInput): Promise<InventoryCatalogLookup> {
  return (await prepareInventoryExtensibleCatalogLookup(input)).catalog;
}

/** Prepare selected captured-root relationships, optionally including an admitted publication before its commit. */
export async function prepareInventoryExtensibleCatalogLookup({
  reader,
  catalogRoot,
  keys,
  indexes = [],
  admittedRecords = [],
}: PrepareInventoryExtensibleCatalogLookupInput): Promise<InventoryExtensibleCatalogLookup> {
  /** Complete bucket results stay distinct from incidental definition rows in the dependency closure. */
  const buckets = new Map<string, readonly InventoryCatalogRecord[]>();
  /** Exact rows, known absences and visited dependencies survive only within this lookup attempt. */
  const closure = createInventoryCatalogClosureState();
  /** Active pointers are read before deciding which transformation dependencies are relevant. */
  const transformationPointers = new Map<string, InventoryCatalogRecord | undefined>();
  /** Index only this attempt's admitted rows using the same relationship membership owner as storage. */
  const admittedBuckets = new Map<string, InventoryCatalogRecord[]>();
  for (const record of admittedRecords) {
    closure.retained.set(inventoryCatalogKeyIdentity(record), record);
    if (record.kind === InventoryCatalogRecordKind.ActiveTransformation) transformationPointers.set(record.id, record);
    for (const membership of inventoryCatalogRecordIndexMemberships(record)) {
      const identity = inventoryCatalogLookupBucketIdentity(membership);
      const records = admittedBuckets.get(identity);
      if (records === undefined) admittedBuckets.set(identity, [record]);
      else records.push(record);
    }
  }

  /** Reuse the same page walker and closure, exposing new buckets only after their dependencies finish. */
  const loadIndexes = async (
    additionalIndexes: readonly Pick<QueryInventoryCatalogRecordsInput, "index" | "id">[],
    additionalKeys: readonly InventoryCatalogKey[],
  ): Promise<void> => {
    /** New same-root page rows seed the exact reader without requesting those rows again. */
    const pageRecords: InventoryCatalogRecord[] = [];
    /** A failed extension leaves unfinished buckets retryable while earlier completed buckets remain available. */
    const completedBuckets = new Map<string, readonly InventoryCatalogRecord[]>();
    for (const selection of additionalIndexes) {
      const identity = inventoryCatalogLookupBucketIdentity(selection);
      if (buckets.has(identity) || completedBuckets.has(identity)) continue;
      /** Complete rows accumulated for this selected relationship bucket across its bounded pages. */
      const records: InventoryCatalogRecord[] = [];
      /** Last retained revision identity advances only this bucket's next page. */
      let afterRevisionId: string | undefined;
      do {
        const page = await reader.queryInventoryCatalogRecords({
          catalogRoot,
          index: selection.index,
          id: selection.id,
          limit: catalogLookupPageSize,
          ...(afterRevisionId === undefined ? {} : { afterRevisionId }),
        });
        for (const record of page.records) records.push(record);
        afterRevisionId = page.nextAfterRevisionId;
      } while (afterRevisionId !== undefined);
      const additions = admittedBuckets.get(identity);
      if (additions !== undefined) {
        // Shared admission includes only new immutable definitions, so these cannot duplicate captured bucket rows.
        // Reader page limits do not bound this complete admitted bucket.
        for (const record of additions) records.push(record);
        records.sort(/** Keep exact revision order across captured and newly admitted rows. */ (left, right) =>
          compareInventoryIdentityText(left.id, right.id));
      }
      if (selection.index === InventoryCatalogQueryIndex.TransformationsFromRevision ||
          selection.index === InventoryCatalogQueryIndex.TransformationsToRevision) {
        /** Repeated historical rows share one exact active-pointer read. */
        const pointerKeys = new Map<string, InventoryCatalogKey>();
        for (const record of records) {
          if (record.kind !== InventoryCatalogRecordKind.TransformationRevision) continue;
          const id = record.definition.transformationId;
          if (!transformationPointers.has(id)) pointerKeys.set(id, { kind: InventoryCatalogRecordKind.ActiveTransformation, id });
        }
        if (pointerKeys.size > 0) {
          const requested = [...pointerKeys.values()];
          const pointers = await reader.readInventoryCatalogRecords({ catalogRoot, keys: requested });
          for (const [index, key] of requested.entries()) transformationPointers.set(key.id, pointers[index]);
        }
        /** Inactive matches do not load either their own dependencies or an unrelated active recipe. */
        const activeRecords: InventoryCatalogRecord[] = [];
        for (const record of records) {
          if (record.kind !== InventoryCatalogRecordKind.TransformationRevision) continue;
          const pointer = transformationPointers.get(record.definition.transformationId);
          if (pointer?.kind !== InventoryCatalogRecordKind.ActiveTransformation || pointer.revisionId !== record.id) continue;
          activeRecords.push(record);
          pageRecords.push(pointer, record);
        }
        completedBuckets.set(identity, activeRecords);
      } else {
        completedBuckets.set(identity, records);
        for (const record of records) pageRecords.push(record);
      }
    }
    await extendInventoryCatalogClosure({ reader, catalogRoot, keys: additionalKeys, records: pageRecords }, closure);
    for (const [identity, records] of completedBuckets) buckets.set(identity, records);
  };
  await loadIndexes(indexes, keys);
  const retained = closure.retained;
  /** Derived collection membership is cached only within this captured lookup. */
  const collectionItemsByRevisionId = new Map<InventoryCollectionRevisionId, readonly ItemRevisionId[]>();

  /** Expose rows and captured absences only after their complete dependency closure succeeds. */
  const readRecord = (key: InventoryCatalogKey): InventoryCatalogRecord | undefined => {
    const identity = inventoryCatalogKeyIdentity(key);
    if (!closure.visited.has(identity)) {
      throw new Error(`Inventory catalogue key '${key.kind}' '${key.id}' was not prepared.`);
    }
    return retained.get(identity);
  };

  /** A complete bucket can be empty; incidental closure rows can never stand in for an unprepared bucket. */
  const readBucket = (
    index: InventoryCatalogQueryIndex,
    id: string,
  ): readonly InventoryCatalogRecord[] => {
    const records = buckets.get(inventoryCatalogLookupBucketIdentity({ index, id }));
    if (records === undefined) {
      throw new Error(`Inventory catalogue query '${index}' for '${id}' was not prepared.`);
    }
    return records;
  };

  /** Keep active-only From/To semantics while ForItem exposes every retained indexed revision. */
  const transformationBucket = (
    index: InventoryCatalogQueryIndex,
    id: string,
  ): readonly InventoryTransformationDefinitionRevision[] => {
    const definitions: InventoryTransformationDefinitionRevision[] = [];
    for (const record of readBucket(index, id)) {
      if (record.kind !== InventoryCatalogRecordKind.TransformationRevision) continue;
      const definition = record.definition;
      definitions.push(definition);
    }
    definitions.sort(compareTransformationRevision);
    return definitions;
  };

  /** Resolve captured, canonically validated members in postorder through the shared flattening owner. */
  const collectionItemRevisionIds = (revisionId: InventoryCollectionRevisionId): readonly ItemRevisionId[] => {
    const existing = collectionItemsByRevisionId.get(revisionId);
    if (existing !== undefined) return existing;
    /** One selected parent waiting for its uncached children to complete. */
    interface CollectionLookupFrame {
      /** Exact captured definition whose membership is being derived. */
      readonly collection: InventoryCollectionDefinitionRevision;
      /** Next direct member to visit before flattening this parent. */
      nextMember: number;
    }
    /** Parent frames retain their place while selected nested collections are completed. */
    const pending: CollectionLookupFrame[] = [{ collection: lookup.collectionRevision(revisionId), nextMember: 0 }];
    /** The requested root is the last membership produced by this postorder traversal. */
    let members: readonly ItemRevisionId[] = [];
    for (;;) {
      const frame = pending.at(-1);
      if (frame === undefined) return members;
      const member = frame.collection.members[frame.nextMember];
      if (member !== undefined) {
        frame.nextMember += 1;
        if (member.kind === InventoryCollectionMemberKind.CollectionRevision && !collectionItemsByRevisionId.has(member.revisionId)) {
          pending.push({ collection: lookup.collectionRevision(member.revisionId), nextMember: 0 });
        }
        continue;
      }
      members = inventoryCollectionMemberItemRevisionIds({
        /** Every direct member retains the canonical definition's identity and ordering. */
        members: frame.collection.members,
        /** Postorder ensures nested calls return already memoized membership without further traversal. */
        nestedItemRevisionIds: collectionItemRevisionIds,
      });
      collectionItemsByRevisionId.set(frame.collection.revisionId, members);
      pending.pop();
    }
  };

  /** Expose only prepared catalogue capabilities, without pretending the closure is a complete catalogue. */
  const lookup: InventoryCatalogLookup = {
    /** Resolve one current item pointer and its exact captured definition. */
    activeItem(itemId) {
      const record = readRecord({ kind: InventoryCatalogRecordKind.ActiveItem, id: itemId });
      if (record?.kind !== InventoryCatalogRecordKind.ActiveItem) {
        throw new Error(`Unknown active inventory item '${itemId}'.`);
      }
      return lookup.itemRevision(record.revisionId);
    },
    /** Read one exact retained item definition. */
    itemRevision(revisionId) {
      const record = readRecord({ kind: InventoryCatalogRecordKind.ItemRevision, id: revisionId });
      if (record?.kind !== InventoryCatalogRecordKind.ItemRevision) {
        throw new Error(`Unknown inventory item revision '${revisionId}'.`);
      }
      return record.definition;
    },
    /** Return the complete explicitly prepared item-revision bucket. */
    itemRevisionsForItem(itemId) {
      const definitions: InventoryItemDefinitionRevision[] = [];
      for (const record of readBucket(InventoryCatalogQueryIndex.ItemRevisionsByItem, itemId)) {
        if (record.kind === InventoryCatalogRecordKind.ItemRevision) definitions.push(record.definition);
      }
      return definitions;
    },
    /** Read one exact retained package definition. */
    packagingRevision(revisionId) {
      const record = readRecord({ kind: InventoryCatalogRecordKind.PackagingRevision, id: revisionId });
      if (record?.kind !== InventoryCatalogRecordKind.PackagingRevision) {
        throw new Error(`Unknown inventory packaging revision '${revisionId}'.`);
      }
      return record.definition;
    },
    /** Return the complete explicitly prepared package bucket for an exact item revision. */
    packagingRevisionsForItemRevision(itemRevisionId) {
      const definitions: InventoryPackagingDefinitionRevision[] = [];
      for (const record of readBucket(InventoryCatalogQueryIndex.PackagingByItemRevision, itemRevisionId)) {
        if (record.kind === InventoryCatalogRecordKind.PackagingRevision) definitions.push(record.definition);
      }
      return definitions;
    },
    /** Resolve one current heterogeneous composition pointer. */
    activeComposition(compositionId) {
      const record = readRecord({ kind: InventoryCatalogRecordKind.ActiveComposition, id: compositionId });
      if (record?.kind !== InventoryCatalogRecordKind.ActiveComposition) {
        throw new Error(`Unknown active inventory composition '${compositionId}'.`);
      }
      return lookup.compositionRevision(record.revisionId);
    },
    /** Read one exact retained heterogeneous composition. */
    compositionRevision(revisionId) {
      const record = readRecord({ kind: InventoryCatalogRecordKind.CompositionRevision, id: revisionId });
      if (record?.kind !== InventoryCatalogRecordKind.CompositionRevision) {
        throw new Error(`Unknown inventory composition revision '${revisionId}'.`);
      }
      return record.definition;
    },
    /** Resolve immutable source-package ownership, including inactive historical compositions. */
    compositionForSourcePackagingRevision(packagingRevisionId) {
      const record = readRecord({ kind: InventoryCatalogRecordKind.SourceComposition, id: packagingRevisionId });
      if (record?.kind !== InventoryCatalogRecordKind.SourceComposition) {
        throw new Error(`Inventory packaging revision '${packagingRevisionId}' has no heterogeneous composition.`);
      }
      return lookup.compositionRevision(record.revisionId);
    },
    /** Resolve one current physical transformation pointer. */
    activeTransformation(transformationId) {
      const record = readRecord({ kind: InventoryCatalogRecordKind.ActiveTransformation, id: transformationId });
      if (record?.kind !== InventoryCatalogRecordKind.ActiveTransformation) {
        throw new Error(`Unknown active inventory transformation '${transformationId}'.`);
      }
      return lookup.transformationRevision(record.revisionId);
    },
    /** Read one exact retained physical transformation. */
    transformationRevision(revisionId) {
      const record = readRecord({ kind: InventoryCatalogRecordKind.TransformationRevision, id: revisionId });
      if (record?.kind !== InventoryCatalogRecordKind.TransformationRevision) {
        throw new Error(`Unknown inventory transformation revision '${revisionId}'.`);
      }
      return record.definition;
    },
    /** Return every retained transformation revision in the explicitly prepared stable-item bucket. */
    transformationsForItem(itemId) {
      return transformationBucket(InventoryCatalogQueryIndex.TransformationsForItem, itemId);
    },
    /** Return current active transformations from the explicitly prepared exact input bucket. */
    transformationsFromRevision(itemRevisionId) {
      return transformationBucket(InventoryCatalogQueryIndex.TransformationsFromRevision, itemRevisionId);
    },
    /** Return current active transformations from the explicitly prepared exact output bucket. */
    transformationsToRevision(itemRevisionId) {
      return transformationBucket(InventoryCatalogQueryIndex.TransformationsToRevision, itemRevisionId);
    },
    /** Filter a complete prepared From bucket by exact output revision, retaining active-only semantics. */
    transformationsBetweenRevisions(fromRevisionId, toRevisionId) {
      return lookup.transformationsFromRevision(fromRevisionId).filter(
        /** Keep current definitions that also produce the exact requested output form. */
        (definition) => definition.outputs.some(
          /** Match the exact output definition revision. */
          (line) => line.itemRevisionId === toRevisionId
        )
      );
    },
    /** Resolve one current read-only collection pointer. */
    activeCollection(collectionId) {
      const record = readRecord({ kind: InventoryCatalogRecordKind.ActiveCollection, id: collectionId });
      if (record?.kind !== InventoryCatalogRecordKind.ActiveCollection) {
        throw new Error(`Unknown active inventory collection '${collectionId}'.`);
      }
      return lookup.collectionRevision(record.revisionId);
    },
    /** Read one exact retained read-only collection. */
    collectionRevision(revisionId) {
      const record = readRecord({ kind: InventoryCatalogRecordKind.CollectionRevision, id: revisionId });
      if (record?.kind !== InventoryCatalogRecordKind.CollectionRevision) {
        throw new Error(`Unknown inventory collection revision '${revisionId}'.`);
      }
      return record.definition;
    },
    /** Return sorted unique nested item membership at this lookup's captured catalogue root. */
    collectionItemRevisionIds,
    /** Resolve one current mutual-fungibility pool pointer. */
    activeFungibilityPool(poolId) {
      const record = readRecord({ kind: InventoryCatalogRecordKind.ActiveFungibility, id: poolId });
      if (record?.kind !== InventoryCatalogRecordKind.ActiveFungibility) {
        throw new Error(`Unknown active inventory fungibility pool '${poolId}'.`);
      }
      return lookup.fungibilityRevision(record.revisionId);
    },
    /** Read one exact retained mutual-fungibility definition. */
    fungibilityRevision(revisionId) {
      const record = readRecord({ kind: InventoryCatalogRecordKind.FungibilityRevision, id: revisionId });
      if (record?.kind !== InventoryCatalogRecordKind.FungibilityRevision) {
        throw new Error(`Unknown inventory fungibility revision '${revisionId}'.`);
      }
      return record.definition;
    },
    /** Resolve a declared axis through the existing catalogue semantic helper. */
    measurementAxis: findItemMeasurementAxis,
  };
  return {
    catalog: lookup,
    /** The existing closure distinguishes a known absence from an unprepared key. */
    recordForKey: readRecord,
    /** Later selected pools share the captured root and only follow unseen exact dependencies. */
    catalogForKeys: async (additionalKeys) => {
      await extendInventoryCatalogClosure({ reader, catalogRoot, keys: additionalKeys }, closure);
      return lookup;
    },
    /** Later inspection stages keep complete earlier buckets and read only newly requested relationships. */
    catalogForIndexes: async (additionalIndexes) => {
      await loadIndexes(additionalIndexes, []);
      return lookup;
    },
  };
}
