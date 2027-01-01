/** Retained-event resource and dependency postings shared by native journals and scoped readers. */
export { inventoryEventResourceKeys, inventoryEventDependencyIndexKeys, inventoryDisplacedEventKeys, type InventoryDisplacedEventKeysInput, inventoryWhereaboutsItemEventKey, inventoryOutgoingGenealogyEventKey, inventoryOutgoingLotEventKey } from "./event-query.js";
/** Compact movements of one exact balance, persisted with its existing journal posting. */
export * from "./position-history.js";
export * from "./keyed-catalog-contract.js";
export {
  prepareInventoryCatalogDelta, inventoryCatalogRecordDigest, inventoryCatalogKeyIdentity,
  advanceInventoryCatalogRoot, INVENTORY_EMPTY_CATALOG_ROOT,
} from "./keyed-catalog-admission.js";
export { prepareInventoryCatalogLookup, type InventoryCatalogLookup, type PrepareInventoryCatalogLookupInput } from "./catalog-lookup.js";
export {
  inventoryCatalogRecordIndexMemberships, inventoryCatalogRecordsFromSnapshot,
  inventoryCatalogSnapshotFromRecords, inventoryCatalogRootFromSnapshot,
  type InventoryCatalogIndexMembership,
} from "./keyed-catalog-store.js";
export {
  prepareInventoryScopedCatalog, inventoryStorageSupportsKeyedCatalog,
  inventoryCatalogKeysForStockLines, inventoryCatalogKeysForEvent, inventoryCatalogKeysForSelector,
  type InventoryKeyedCatalogStorageCapability, type InventoryScopedCatalogContext,
  type PrepareInventoryScopedCatalogInput, type InventoryCatalogStockLine,
} from "./scoped-catalog-context.js";
/** Segmented append-only journal contracts for database/native storage adapters. */
export * from "./segmented-journal.js";
/** Segmented indexed hot-state contracts for database/native storage adapters. */
export * from "./segmented-state.js";
/** Segmented generic placement-forest contracts for native/database adapters. */
export * from "./segmented-placement.js";
/** Durable storage contracts, guarantees, failpoints, and reference memory adapter. */
export * from "./storage.js";
/** Generic durable operation coordinator used by storage adapters/conformance tests. */
export {
  commitInventoryOperation, resumeInventoryDurableOperation, repairInventoryDurableOperations,
  InventoryReservationProtection, assertReservationConsumptionMatchesIssue,
  inventoryReservationConsumptionDoesNotIncreaseShortage,
  type InventoryClock, type InventoryOperationPlanningContext, type InventoryOperationPlan,
  type CommitInventoryOperationResult, type CommitInventoryOperationInput,
  type RepairInventoryDurableOperationsInput,
} from "./coordinator.js";
/** Compact-plan deltas and exact content roots adapters/conformance tests must preserve. */
export * from "./integrity.js";
/** Published world shape persisted by a durable adapter. */
export * from "./world.js";

/** Exact signed stock and claim evidence returned by indexed planning adapters. */
export type { InventoryScopedStockPool, InventoryScopedStockPosition, InventoryStockReportRow, InventoryScopedReservationEvidence } from "./stock-scope.js";

/** Scoped physical availability for indexed stock/lot readers. */
export { readInventoryScopedStockAvailability, type ReadInventoryScopedStockAvailabilityInput } from "./scoped-availability.js";
export type { InventoryPhysicalAvailabilityRevisionSummary } from "./availability.js";

export { inventoryStorageSupportsSegmentedCounts } from "./scoped-counts.js";
export type { PrepareInventorySegmentedCountStartInput, InventorySegmentedCountStorageCapability, InventorySegmentedCountState, ReadInventorySegmentedCountStateInput, CommitInventorySegmentedCountOperationInput, CommitInventoryCountOperationResult } from "./scoped-counts.js";

export type { InventorySegmentedOperationPlan } from "./segmented-operation.js";
export { applyInventoryLotDefinitionAssertion } from "./projection.js";
export type { ApplyInventoryLotDefinitionAssertionInput, InventoryProjectedLotDefinition } from "./projection.js";

/** Indexed catalogue publication with exact eventless receipts and the ordinary staged repair owner. */
export {
  inventoryStorageSupportsSegmentedCatalog,
  type InventorySegmentedCatalogStorageCapability,
  type InventoryCatalogWorldPublication,
  type CommitInventorySegmentedCatalogOperationInput,
} from "./scoped-catalog.js";

/** Exact source-lot planning behind the public composition preview and opening verbs. */
export {
  inventoryStorageSupportsSegmentedComposition,
  type InventorySegmentedCompositionStorageCapability,
  type ReadInventorySegmentedLotDefinitionInput,
} from "./scoped-compositions.js";

/** Shared indexed detached-endpoint and genealogy admission with validated publication deltas. */
export {
  InventoryPlacementGenealogyRole, assertInventoryScopedTransformationAdmission,
  type InventoryScopedTransformationRelationDelta,
  type InventoryScopedTransformationAdmissionReader,
  type AssertInventoryScopedTransformationAdmissionInput,
} from "./scoped-transformation-admission.js";

/** Scoped reservation reads, query indexes and compact lifecycle publication. */
export * from "./reservation-storage.js";
export { inventoryReservationIndexKeys, inventoryReservationIndexClauses, inventoryReservationMatchesQuery, inventoryReservationExactEvidencePostings, inventoryReservationExactEvidenceForPool, type InventoryReservationQualifiedDimensionsForRevision } from "./reservation-index.js";
export type { InventoryReservationIndexKeyGroup, InventoryReservationIndexClause, InventoryReservationExactAllocationEvidence, InventoryReservationExactEvidencePosting, InventoryReservationExactEvidenceForPoolInput } from "./reservation-index.js";
/** Exact metadata reads and explicitly requested metadata lists. */
export * from "./segmented-metadata.js";

/** Shared selected metadata/lifetime planning for atomic native stock publication. */
export {
  planInventorySegmentedEmbodiment,
  type InventorySegmentedEmbodiedSerial,
  type InventorySegmentedEmbodimentReader,
  type InventorySegmentedEmbodimentPlan,
  type PlanInventorySegmentedEmbodimentInput,
} from "./segmented-embodiment.js";
export type { ReadInventorySegmentedEmbodimentNodeInput } from "./segmented-metadata.js";

export { applyInventoryTransferLifecycleEvent } from "./transfers.js";
