import { readAfterInventoryFailure } from "./read-after-failure.js";
import { InMemoryInventoryReservationIndex } from "./reservation-index.js";
import { retainedInventoryOperation } from "./operation-replay.js";
import type { CommitInventoryReservationOperationResult, CommitInventorySegmentedReservationOperationInput, InventorySegmentedReservationStorageCapability, ReadInventorySegmentedReservationStateInput, InventorySegmentedReservationState, QueryInventorySegmentedReservationsInput, InventorySegmentedReservationQueryResult } from "./reservation-storage.js";
import { InventoryReservationStatus, type InventoryReservation, type InventoryReservationOperation } from "./reservations.js";
import { matchesInventoryPlacementNode } from "./inventory-reports.js";
import type { InventoryProjectedPlacementNodeDefinition } from "./projection.js";
import { applyInventoryTransferLifecycleEvent, type InventoryTransfer } from "./transfers.js";
import { planInventorySegmentedEmbodiment, type InventorySegmentedEmbodimentPlan, type InventorySegmentedEmbodiedSerial } from "./segmented-embodiment.js";
import { inventoryReservationRevisionDependencyKeys, inventoryCountRevisionDependencyKeys, inventoryTransferRevisionDependencyKeys, type InventoryRevisionDependencies, type InventorySegmentedMetadataStorageCapability } from "./segmented-metadata.js";
import { prepareInventoryCatalogLookup, type InventoryCatalogLookup } from "./catalog-lookup.js";
import { inventoryCatalogBootstrapIsAvailable, inventoryCatalogKeysForEvent, inventoryStorageSupportsKeyedCatalog } from "./scoped-catalog-context.js";
import { InMemoryInventoryKeyedCatalogStore, inventoryCatalogRootFromSnapshot } from "./keyed-catalog-store.js";
import { InventoryCatalogRevisionConflictError, InventoryCatalogRecordKind, type InventoryCatalogKeyedReader, type ReadInventoryCatalogRecordsInput, type QueryInventoryCatalogRecordsInput, type InventoryCatalogRecord, type InventoryCatalogRecordPage } from "./keyed-catalog-contract.js";
import { assertInventoryScopedTransformationAdmission, type InventoryScopedTransformationRelationDelta } from "./scoped-transformation-admission.js";
import { inventoryTraceabilityRelationIdentity, type InventoryTraceabilityRelation } from "./traceability.js";
import { inventoryTraceabilityNodeIdentity, type InventoryTraceabilityNodeRef } from "./model.js";
import { InventoryTraceabilityRelationKind } from "./events.js";
import type { InventorySegmentedOperationPlan } from "./segmented-operation.js";
import type { ReadInventorySegmentedLotDefinitionInput } from "./scoped-compositions.js";
import type { CommitInventorySegmentedCatalogOperationInput, InventoryCatalogPublicationResult } from "./scoped-catalog.js";
import { resumeInventoryDurableOperation } from "./coordinator.js";
import type { CommitInventoryCountOperationResult, CommitInventorySegmentedCountOperationInput, InventorySegmentedCountState, ReadInventorySegmentedCountStateInput } from "./scoped-counts.js";
import { stampInventoryOperationReplay } from "./operation-replay.js";
import { inventoryStockPoolRowReader, inventoryStockRowsByRevision, type InventoryScopedReservationEvidence, type InventoryScopedStockPool, type InventoryScopedStockPosition, type InventoryStockReportRow } from "./stock-scope.js";
import { assertInventoryStockPlacementAcceptsStock } from "./placement-contents.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { compareInventoryIdentityText } from "./ordering.js";
import {
  assertInventoryEpochMilliseconds,
  commitInventoryEvent,
  defineInventoryEvent,
  InventoryEventKind,
  type InventoryCommittedEvent,
  type InventoryEventDraft,
} from "./events.js";
import {
  assertInventoryCatalogRetainsSnapshot,
  inventoryCatalogFromSnapshot,
  inventoryCatalogSnapshot,
  type InventoryCatalogSnapshot,
  type InventoryTransformationDefinitionRevision,
} from "./catalog.js";
import {
  applyInventoryCountBookDelta,
  applyInventoryReservationBookDelta,
  inventoryDurableMigrationPlanDigest,
  inventoryDurablePlanDigest,
  inventoryWorldContentRoots,
  type InventoryCountBookDelta,
  type InventoryReservationBookDelta,
  type InventoryWorldContentRoots,
} from "./integrity.js";
import {
  planInventoryLotDefinitions,
  type InventoryLotChange,
  type InventoryProjectedLotDefinition,
  applyInventoryCommittedEvent,
  applyInventoryCommittedEvents,
  InventoryDeficitPolicy,
} from "./projection.js";
import { inventoryIntentFingerprint } from "./canonical.js";
import {
  inventoryMigrationSourceDispositionFingerprint,
  type InventoryMigrationSourceDisposition,
} from "./migration-evidence.js";
import { emptyInventoryWorldState, type InventoryWorldState } from "./world.js";
import {
  createInMemoryInventorySegmentedEventJournal,
  type InMemoryInventorySegmentedEventJournal,
  type InventorySegmentedEventResourceQuery,
  type InventorySegmentedResourceEventPage,
} from "./segmented-journal.js";
import {
  createInMemoryInventorySegmentedPositionStore,
  type CommitInventorySegmentedStockEventInput,
  type CommitInventorySegmentedStockEventResult,
  type InMemoryInventorySegmentedPositionStore,
  type InventorySegmentedPositionStorageCapability,
  type InventorySegmentedStockEventCommitCapability,
  type InventorySegmentedResult,
} from "./segmented-state.js";
import {
  createInMemoryInventorySegmentedPlacementStore,
  type InMemoryInventorySegmentedPlacementStore,
  type InventorySegmentedPlacementReader,
  type InventorySegmentedPlacementResult,
} from "./segmented-placement.js";
import type {
  InventoryPositionHistoryPage,
  InventoryPositionHistoryQuery,
  InventoryPositionHistoryStorageCapability,
} from "./position-history.js";
import { inventoryPlacementDestinationWithinSource } from "./segmented-placement-admission.js";
import { createInventoryPlacementEvent, type InventoryCommandHeader } from "./commands.js";
import { inventoryLotIdentity, inventorySerialIdentity, inventoryStockPositionIdentity, type InventoryStockPosition } from "./model.js";
import type { InventoryPlacementChange } from "./placement.js";
import type { InventoryStockSelector } from "./selectors.js";
import { inventoryCountSourceKey, type InventoryCount, type InventoryCountOperation } from "./counts.js";
import { inventoryOutgoingGenealogyEventKey, type InventoryEventPage, type InventoryEventQuery } from "./event-query.js";
import {
  cloneInventorySparseRecord,
  createInventorySparseRecord,
  deleteInventorySparseRecordValue,
  setInventorySparseRecordValue,
  inventorySparseRecordValue,
  inventorySparseRecordHas,
  freezeInventoryOwnedValue,
  snapshotInventoryOwnedValue,
} from "./sparse-record.js";

/** Synchronous reference-adapter read capability with no segment mutation methods. */
type InMemoryInventoryPublishedPositionReader = Pick<
  InMemoryInventorySegmentedPositionStore,
  | "revision"
  | "contentRoot"
  | "position"
  | "positivePositionBySerial"
  | "positionsByItem"
  | "positionsByItemRevision"
  | "positionsByPlacement"
  | "whereaboutsPositions"
  | "queryPositions"
  | "materialize"
>;

/** Clone one published world while restoring own-only semantics for application-id dictionaries. */
function cloneInventoryPublishedWorld(world: InventoryWorldState): InventoryWorldState {
  const cloned = structuredClone(world);
  const result: InventoryWorldState = {
    ...cloned,
    catalog: {
      ...cloned.catalog,
      activeItemRevisionIds: cloneInventorySparseRecord(cloned.catalog.activeItemRevisionIds),
      activeCompositionRevisionIds: cloneInventorySparseRecord(cloned.catalog.activeCompositionRevisionIds),
      activeTransformationRevisionIds: cloneInventorySparseRecord(cloned.catalog.activeTransformationRevisionIds),
      activeCollectionRevisionIds: cloneInventorySparseRecord(cloned.catalog.activeCollectionRevisionIds),
      activeFungibilityRevisionIds: cloneInventorySparseRecord(cloned.catalog.activeFungibilityRevisionIds),
    },
    projection: {
      ...cloned.projection,
      positionIdsByItemId: cloneInventorySparseRecord(cloned.projection.positionIdsByItemId),
      positionIdsByItemRevisionId: cloneInventorySparseRecord(cloned.projection.positionIdsByItemRevisionId),
      positionIdsByPlacementNodeId: cloneInventorySparseRecord(
        cloned.projection.positionIdsByPlacementNodeId
      ),
      positionIdsByWhereaboutsId: cloneInventorySparseRecord(cloned.projection.positionIdsByWhereaboutsId),
      placementNodes: cloneInventorySparseRecord(cloned.projection.placementNodes),
      placementNodeRootEventIdByNodeId: cloneInventorySparseRecord(
        cloned.projection.placementNodeRootEventIdByNodeId
      ),
      placement: {
        ...cloned.projection.placement,
        relationByNodeId: cloneInventorySparseRecord(
          cloned.projection.placement.relationByNodeId
        ),
        childNodeIdsByParentNodeId: cloneInventorySparseRecord(
          cloned.projection.placement.childNodeIdsByParentNodeId
        ),
      },
      lotIdentitiesByItemId: cloneInventorySparseRecord(cloned.projection.lotIdentitiesByItemId),
      placementNodeIdByEmbodiedSerialIdentity: cloneInventorySparseRecord(
        cloned.projection.placementNodeIdByEmbodiedSerialIdentity
      ),
      transfers: cloneInventorySparseRecord(cloned.projection.transfers),
      events: cloneInventorySparseRecord(cloned.projection.events),
      eventSequencesByWhereaboutsId: cloneInventorySparseRecord(
        cloned.projection.eventSequencesByWhereaboutsId
      ),
      eventIdByOperationId: cloneInventorySparseRecord(cloned.projection.eventIdByOperationId),
      correctionEventIdByCorrectedEventId: cloneInventorySparseRecord(
        cloned.projection.correctionEventIdByCorrectedEventId
      ),
    },
    reservations: {
      reservations: cloneInventorySparseRecord(cloned.reservations.reservations),
      operations: cloneInventorySparseRecord(cloned.reservations.operations),
    },
    counts: {
      counts: cloneInventorySparseRecord(cloned.counts.counts),
      operations: cloneInventorySparseRecord(cloned.counts.operations),
    },
  };
  return result;
}

/** Async execution context used only to reject same-adapter mutation re-entry from failpoints. */
const inventoryStorageFailpointExecution = new AsyncLocalStorage<object>();

/** Storage guarantee advertised by one durable adapter. */
export enum InventoryStorageGuarantee {
  /** Adapter commits the complete world plan in one real storage transaction. */
  Atomic = "atomic",
  /** Adapter may write pieces separately but hides them until operation completion. */
  OptimisticRepairable = "optimistic-repairable",
}

/** Durable lifecycle of one frozen inventory operation plan. */
export enum InventoryDurableOperationState {
  /** Complete next-world plan is frozen and may be partially persisted. */
  Applying = "applying",
  /** Every required piece is published as one logical world revision. */
  Completed = "completed",
  /** Explicitly abandoned before publication; no staged value became visible. */
  Aborted = "aborted",
}

/** Physical persistence boundaries available to deterministic failpoint tests. */
export enum InventoryStorageWriteStage {
  /** Freeze the complete next-world plan under one operation identity. */
  Begin = "begin",
  /** Persist the immutable committed event when the plan has one. */
  Event = "event",
  /** Persist the event-derived current projection. */
  Projection = "projection",
  /** Persist reservation lifecycle updates. */
  Reservations = "reservations",
  /** Persist physical-count lifecycle updates. */
  Counts = "counts",
  /** Persist the replay receipt. */
  Receipt = "receipt",
  /** Publish every staged value together. */
  Complete = "complete",
  /** Atomically claim abort so a concurrent world-publication CAS cannot also win. */
  ClaimAbort = "claim-abort",
  /** Persist terminal abort evidence after the abort claim owns the operation. */
  Abort = "abort",
  /** Publish the already-staged compact plan as the next visible world head. */
  PublishWorld = "publish-world",
  /** Remove the applying plan after its world head is already visible. */
  CompactOperation = "compact-operation",
  /** Freeze one migration manifest and its exact target base. */
  MigrationBegin = "migration-begin",
  /** Persist the frozen migration batch as staged but still invisible. */
  MigrationWorld = "migration-world",
  /** Publish the whole staged migration batch and mark its manifest terminal. */
  MigrationComplete = "migration-complete",
  /** Publish the staged migration world before compacting its applying manifest. */
  MigrationPublishWorld = "migration-publish-world",
  /** Remove the migration plan after its world is already visible. */
  MigrationCompactManifest = "migration-compact-manifest",
  /** Atomically claim migration abort so its publication CAS cannot also win. */
  MigrationClaimAbort = "migration-claim-abort",
  /** Persist terminal migration-abort evidence after the abort claim wins. */
  MigrationAbort = "migration-abort",
}

/** Whether a failpoint fires immediately before or after one physical write. */
export type InventoryStorageWriteTiming = "before" | "after";

/** Context passed to one optional storage failpoint. */
export interface InventoryStorageFailpointContext {
  /** Physical boundary being entered/exited. */
  readonly stage: InventoryStorageWriteStage;
  /** Before or after the adapter mutation. */
  readonly timing: InventoryStorageWriteTiming;
  /** Stable inventory operation identity. */
  readonly operationId: string;
}

/** Optional callback used only by tests/adapters to inject deterministic failures; it must not invoke storage mutations. */
export type InventoryStorageFailpoint = (
  context: InventoryStorageFailpointContext
) => void | Promise<void>;

/** Small immutable replay result returned by every completed operation. */
export interface InventoryOperationReceipt {
  /** Stable operation/idempotency identity. */
  readonly operationId: string;
  /** Durable record time frozen with the operation plan. */
  readonly recordedAtEpochMs: number;
  /** Published world revision after completion. */
  readonly worldRevision: number;
  /** Committed event identity when this operation wrote stock/traceability truth. */
  readonly eventId?: string;
  /** Reservation identity changed by this operation when applicable. */
  readonly reservationId?: string;
  /** Count identity changed by this operation when applicable. */
  readonly countId?: string;
}

/** Compact semantically validated next-world manifest frozen before any component write. */
export interface InventoryDurableOperationPlan {
  /** Versioned compact plan shape adapters must reject when unsupported. */
  readonly format: "inventoryonce-compact-plan-v1";
  /** Exact content root of the published base world. */
  readonly baseWorldRoot: string;
  /** Complete durable catalogue definitions needed to interpret the next world after restart. */
  readonly catalog: InventoryCatalogSnapshot;
  /** Exact catalogue content root repeated for complete-snapshot adapter checks. */
  readonly catalogRoot: string;
  /** Versioned catalogue publication commitment retained alongside the complete snapshot. */
  readonly catalogCommitment: string;
  /** Deficit rule needed to replay the event during planner-free repair. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Immutable committed event when this operation changes stock/traceability truth. */
  readonly event?: InventoryCommittedEvent;
  /** One validated append-only reservation lifecycle delta when claims change. */
  readonly reservationDelta?: InventoryReservationBookDelta;
  /** One validated append-only count lifecycle delta when count work changes. */
  readonly countDelta?: InventoryCountBookDelta;
  /** Frozen final receipt; adapter publishes it only with completion. */
  readonly receipt: InventoryOperationReceipt;
  /** Exact component roots expected after applying this compact plan. */
  readonly nextRoots: InventoryWorldContentRoots;
  /** Exact digest covering the base, catalogue, deltas, receipt, and next roots. */
  readonly planDigest: string;
}

/** Readonly durable operation snapshot visible to generic repair code. */
export interface InventoryDurableOperation {
  /** Stable operation/idempotency identity. */
  readonly operationId: string;
  /** Frozen command-intent fingerprint. */
  readonly intentFingerprint: string;
  /** Published world revision this plan was calculated from. */
  readonly baseRevision: number;
  /** Durable record time frozen before event commit. */
  readonly recordedAtEpochMs: number;
  /** Current durable lifecycle. */
  readonly state: InventoryDurableOperationState;
  /** Complete next-world plan retained only while Applying so repair needs no caller code. */
  readonly plan?: InventoryDurableOperationPlan;
  /** Compact indexed operation repair plan sharing this lifecycle and publication fence. */
  readonly segmentedPlan?: InventorySegmentedOperationPlan;
  /** Small frozen receipt retained after completed-plan compaction for exact replay. */
  readonly receipt: InventoryOperationReceipt;
  /** One committed event retained for command replay; absent for eventless operations. */
  readonly event?: InventoryCommittedEvent;
  /** Whether the optional event row has been physically staged. */
  readonly eventWritten: boolean;
  /** Whether the next projection has been physically staged. */
  readonly projectionWritten: boolean;
  /** Whether the next reservation book has been physically staged. */
  readonly reservationsWritten: boolean;
  /** Whether the next count book has been physically staged. */
  readonly countsWritten: boolean;
  /** Whether the replay receipt has been physically staged. */
  readonly receiptWritten: boolean;
  /** Whether the next world is visible even if applying-plan compaction still needs repair. */
  readonly worldPublished: boolean;
}

/** Inputs for atomically freezing one complete operation plan. */
export interface BeginInventoryDurableOperationInput {
  /** Stable operation/idempotency identity. */
  readonly operationId: string;
  /** Frozen command-intent fingerprint. */
  readonly intentFingerprint: string;
  /** Published world revision used to calculate the plan. */
  readonly baseRevision: number;
  /** Durable record time used by the committed event/receipt. */
  readonly recordedAtEpochMs: number;
  /** Complete semantically validated next-world plan. */
  readonly plan: InventoryDurableOperationPlan;
}

/** Atomic result of freezing a new plan or finding the existing exact operation. */
export interface BeginInventoryDurableOperationResult {
  /** Durable operation row created or found under this identity. */
  readonly operation: InventoryDurableOperation;
  /** True only for the caller whose begin created the operation row. */
  readonly created: boolean;
}

/** Durable lifecycle of one whole migration plan manifest. */
export enum InventoryMigrationManifestState {
  /** Exact batch plan is frozen and still needs staging/publication. */
  Applying = "applying",
  /** The complete frozen batch became visible in one world revision. */
  Completed = "completed",
  /** The frozen batch was abandoned before any part became visible. */
  Aborted = "aborted",
}

/** Complete compact migration batch frozen before any migration write after begin. */
export interface InventoryDurableMigrationPlan {
  /** Versioned batch shape adapters must reject when unsupported. */
  readonly format: "inventoryonce-migration-plan-v1";
  /** Exact content root of the published target world used for validation. */
  readonly baseWorldRoot: string;
  /** Complete retained catalogue definitions needed for restart repair. */
  readonly catalog: InventoryCatalogSnapshot;
  /** Exact catalogue content root repeated for complete-snapshot adapter checks. */
  readonly catalogRoot: string;
  /** Versioned catalogue publication commitment retained alongside the complete snapshot. */
  readonly catalogCommitment: string;
  /** Explicit deficit rule used while replaying legacy physical truth. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** All committed migration events in final durable sequence order. */
  readonly events: readonly InventoryCommittedEvent[];
  /** Non-physical legacy workflow rows frozen as do-not-replay evidence. */
  readonly sourceDispositions: readonly InventoryMigrationSourceDisposition[];
  /** Exact component roots expected after publishing the whole batch. */
  readonly nextRoots: InventoryWorldContentRoots;
  /** Digest covering the base, catalogue, events, policy, and next roots. */
  readonly durablePlanDigest: string;
}

/** Durable whole-plan identity and progress for one migration. */
export interface InventoryMigrationManifest {
  /** Stable migration identity supplied by the plugin declaration. */
  readonly migrationId: string;
  /** Fingerprint of the full normalized ordered migration plan. */
  readonly planDigest: string;
  /** Reviewed complete catalogue content digest, retained after the repair plan is compacted. */
  readonly catalogRoot: string;
  /** Reviewed versioned catalogue publication commitment, including an existing incremental chain. */
  readonly catalogCommitment: string;
  /** Target world revision reviewed and fenced before the first migration event. */
  readonly baseRevision: number;
  /** Exact target world content root reviewed before the first migration event. */
  readonly baseWorldRoot: string;
  /** Exact ordered event operation identities in this batch. */
  readonly operationIds: readonly string[];
  /** Immutable source rows explicitly superseded by opening-snapshot truth. */
  readonly sourceDispositions: readonly InventoryMigrationSourceDisposition[];
  /** Full batch plan retained only while Applying so repair needs no plugin/planner. */
  readonly plan?: InventoryDurableMigrationPlan;
  /** Whether the full batch has been physically staged but remains invisible. */
  readonly worldWritten: boolean;
  /** Whether the batch world is visible even if manifest compaction still needs repair. */
  readonly worldPublished: boolean;
  /** Exact published target-world content root, present once `worldPublished` is true. */
  readonly targetWorldRoot?: string;
  /** Exact published target-world revision, present once `worldPublished` is true. */
  readonly targetWorldRevision?: number;
  /** Applying, completed, or explicitly aborted. */
  readonly state: InventoryMigrationManifestState;
}

/** Inputs for atomically freezing one whole migration plan identity. */
export interface BeginInventoryMigrationManifestInput {
  /** Stable migration identity. */
  readonly migrationId: string;
  /** Fingerprint of the full normalized plan. */
  readonly planDigest: string;
  /** Target world revision used by the reviewed dry-run. */
  readonly baseRevision: number;
  /** Exact target world root used by the reviewed dry-run. */
  readonly baseWorldRoot: string;
  /** Exact ordered event operation identities. */
  readonly operationIds: readonly string[];
  /** Exact source dispositions retained through terminal compaction. */
  readonly sourceDispositions: readonly InventoryMigrationSourceDisposition[];
  /** Complete validated next-world batch frozen for planner-free repair. */
  readonly plan: InventoryDurableMigrationPlan;
}

/** Atomic result of creating or exactly replaying one migration manifest. */
export interface BeginInventoryMigrationManifestResult {
  /** Durable manifest created or found. */
  readonly manifest: InventoryMigrationManifest;
  /** True only for the caller that froze this migration identity first. */
  readonly created: boolean;
}

/** Bounded query for generic repair workers. */
export interface ListApplyingInventoryOperationsInput {
  /** Maximum applying rows to return. */
  readonly limit: number;
}

/** Retained count sheets and reservations for one item, including closed work. */
export interface InventoryOnceItemWork {
  /** Count sheets in every lifecycle state. */
  readonly counts: readonly InventoryCount[];
  /** Active and closed reservations. */
  readonly reservations: readonly InventoryReservation[];
}

/** Select a single embodied item, one of its serials or all available stock holders. */
export interface InventoryPlacementNodeListOptions {
  /** Restrict to live embodied nodes that accept stock. */
  readonly activeHoldersOnly?: boolean;
  /** Restrict to definitions backed by this physical item. */
  readonly embodiedBy?: {
    /** Owner of the serial namespace. */
    readonly itemId: string;
    /** One unit when resolving a physical label. */
    readonly serialId?: string;
  };
}

/** Read-only stock capabilities fenced by one native publication, with optional report indexes. */
export type InventoryOnceReadSnapshot = Pick<InventoryDurableStorage, "guarantee"> &
  Omit<InventorySegmentedStockPlanningCapability, "commitSegmentedStockEvent"> & {
  /** One exact node definition at the same cut as the placement topology. */
  placementNode?(nodeId: string): Promise<InventoryProjectedPlacementNodeDefinition | undefined>;
  /** Current placement masters at this cut, optionally restricted to available embodied holders. */
  placementNodes?(options?: InventoryPlacementNodeListOptions): Promise<readonly InventoryProjectedPlacementNodeDefinition[]>;
  /** Lot masters from the same cut as physical balances. */
  lots?(itemId: string, lotIds?: readonly string[]): Promise<readonly InventoryProjectedLotDefinition[]>;
  /** Query immutable postings through this snapshot's already captured journal prefix. */
  queryInventoryEventsByResourceKeys?: InventoryEventQueryStorageCapability['queryInventoryEventsByResourceKeys'];
  /** Exact outer event, prior metadata assertion and latest correction at the captured sequence. */
  readSegmentedEvent?: InventorySegmentedMetadataStorageCapability['readSegmentedEvent'];
  /** Retained serial binding at this cut, including a retired holder. */
  readSegmentedEmbodimentNodeId?: InventorySegmentedMetadataStorageCapability['readSegmentedEmbodimentNodeId'];
  /** Lifetime owner of a lot or placement definition. */
  readSegmentedMetadataRoot?: InventorySegmentedMetadataStorageCapability['readSegmentedMetadataRoot'];
  /** Exact transfer in this attempt, before any lifecycle change is published. */
  readSegmentedTransfer?: InventorySegmentedMetadataStorageCapability['readSegmentedTransfer'];
  /** No second head read for a history page already bounded by this attempt. */
  queryInventoryEvents?: InventoryEventQueryStorageCapability['queryInventoryEvents'];
  /** Current edge origins, preserving absent and removed relations. */
  relationOrigins?(ids: readonly string[]): Promise<readonly (string | undefined)[]>;
  /** A complete superset of changed item ids since this revision, or undefined for a full refresh. */
  stockChangesSince?(revision: number): ReadonlySet<string> | undefined;
  /** Signed balances excluding claims. A dated query may omit rows with no inherited expiry. */
  readStockOverviewRows?(itemIds: ReadonlySet<string>, datedOnly?: boolean): Promise<readonly InventoryStockReportRow[]>;
  /** Select one item's work, optionally restricting only the count sheets to an exact source. */
  readItemWork?(itemId: string, countSourceReference?: string): Promise<InventoryOnceItemWork>;
};

/**
 * One fresh command attempt. On a receipt miss an indexed adapter may supply
 * speculative readers. The caller must check the head on failure, preview or
 * publication. Never carry the readers into recovery or another attempt.
 */
export interface InventoryOperationRead {
  /** Shares exact facts and the opening revision with this attempt's planner. */
  snapshot?: InventoryOnceReadSnapshot;
}

/** Generic durable adapter contract; inventory semantics stay outside the adapter. */
export interface InventoryDurableStorage {
  /** Page active catalogue pointers without hydrating unrelated definitions. */
  readActiveTransformationPage?(input: {
    /** Published root that owns the requested cursor. */
    readonly catalogRoot: string;
    /** Last pointer returned on the previous page. */
    readonly afterKey?: string;
    /** Requested page size. */
    readonly limit: number;
  }): Promise<{
    /** Definitions in active pointer order. */
    readonly definitions: readonly InventoryTransformationDefinitionRevision[];
    /** Resume after this pointer while the root is unchanged. */
    readonly nextAfterKey?: string;
  }>;
  /** Retry the callback if the publication changes before its reads finish. */
  withInventoryReadSnapshot?<T>(read: (snapshot: InventoryOnceReadSnapshot) => Promise<T>): Promise<T>;
  /** Adapter's real transaction/publication guarantee. */
  readonly guarantee: InventoryStorageGuarantee;
  /** Read the latest fully published world; staged plans are invisible. */
  readWorld(): Promise<InventoryWorldState>;
  /** Export an explicitly requested catalogue snapshot at one root without projecting the journal. */
  readInventoryCatalogSnapshot?(catalogRoot: string): InventorySegmentedResult<InventoryCatalogSnapshot>;
  /** Read one durable operation row for replay/repair. */
  readOperation(
    operationId: string,
    capture?: InventoryOperationRead
  ): Promise<InventoryDurableOperation | undefined>;
  /** List applying plans so a generic worker can finish them. */
  listApplyingOperations(
    input: ListApplyingInventoryOperationsInput
  ): Promise<readonly InventoryDurableOperation[]>;
  /** List applying migration batches so a generic worker can finish them. */
  listApplyingMigrationManifests(
    input: ListApplyingInventoryOperationsInput
  ): Promise<readonly InventoryMigrationManifest[]>;
  /** Freeze one complete plan or return the existing exact replay row. */
  begin(
    input: BeginInventoryDurableOperationInput
  ): Promise<BeginInventoryDurableOperationResult>;
  /** Read one durable whole-migration manifest. */
  readMigrationManifest(
    migrationId: string
  ): Promise<InventoryMigrationManifest | undefined>;
  /** Freeze one whole migration plan or return its exact existing manifest. */
  beginMigrationManifest(
    input: BeginInventoryMigrationManifestInput
  ): Promise<BeginInventoryMigrationManifestResult>;
  /** Stage the complete frozen migration batch without changing the visible world. */
  writeMigrationWorld(migrationId: string): Promise<InventoryMigrationManifest>;
  /** Publish the staged batch as one visible world revision and mark it completed. */
  completeMigrationManifest(
    migrationId: string
  ): Promise<InventoryMigrationManifest>;
  /** Abort one unpublished migration batch without publishing staged values. */
  abortMigrationManifest(
    migrationId: string
  ): Promise<InventoryMigrationManifest>;
  /** Stage the plan's optional immutable event. */
  writeEvent(operationId: string): Promise<InventoryDurableOperation>;
  /** Stage the plan's complete next projection. */
  writeProjection(operationId: string): Promise<InventoryDurableOperation>;
  /** Stage the plan's complete next reservation book. */
  writeReservations(operationId: string): Promise<InventoryDurableOperation>;
  /** Stage the plan's complete next count book. */
  writeCounts(operationId: string): Promise<InventoryDurableOperation>;
  /** Stage the plan's final replay receipt. */
  writeReceipt(operationId: string): Promise<InventoryDurableOperation>;
  /** Publish every staged component together or return completed replay receipt. */
  complete(operationId: string): Promise<InventoryOperationReceipt>;
  /** Abort one applying plan without publishing staged values. */
  abort(operationId: string): Promise<InventoryDurableOperation>;
}

/** Thrown when a new plan was calculated from a stale published revision. */
export class InventoryWorldRevisionConflictError extends Error {
  /** Revision the caller planned against. */
  readonly expectedRevision: number;
  /** Revision currently published by storage. */
  readonly actualRevision: number;

  /** Build one retryable stale-plan error. */
  constructor(expectedRevision: number, actualRevision: number) {
    super(
      `Inventory world changed from revision ${expectedRevision} to ${actualRevision} before operation begin.`
    );
    this.name = "InventoryWorldRevisionConflictError";
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

/** Thrown when another operation owns the one unpublished reference stream. */
export class InventoryApplyingOperationConflictError extends Error {
  /** Applying operation that must be repaired/completed first. */
  readonly applyingOperationId: string;

  /** Build one retryable pending-operation conflict. */
  constructor(applyingOperationId: string) {
    super(
      `Inventory operation '${applyingOperationId}' is still applying and must finish before another reference-world commit.`
    );
    this.name = "InventoryApplyingOperationConflictError";
    this.applyingOperationId = applyingOperationId;
  }
}

/** Exact semantic definitions needed by one already-built native event. */
interface InventorySegmentedEventCatalogInput {
  /** Current accepted catalogue commitment. */
  readonly catalogRoot: string;
  /** Built event whose immutable item/package references are needed. */
  readonly event?: InventoryEventDraft;
  /** Explicit complete configuration allowed only while establishing genesis. */
  readonly initialCatalog?: InventoryCatalogSnapshot;
}

/** Shared identity and publication fences for native operations that may omit an event. */
interface InventorySegmentedEventlessAdmissionInput {
  /** Durable identity shared by the operation row and committed journal facts. */
  readonly operationId: string;
  /** Frozen authored intent compared before any publication fence. */
  readonly intentFingerprint: string;
  /** Optional fact distinguishes an eventless operation from a journal publication. */
  readonly event?: InventoryEventDraft;
  /** Position revision observed by the caller before planning. */
  readonly expectedWorldRevision: number;
  /** Last committed journal sequence observed by the caller before planning. */
  readonly expectedRecordSequence: number;
  /** Published catalogue commitment accepted by this operation's planner. */
  readonly catalogRoot: string;
}

/** Exact stock trial and publication revisions for one admitted native event. */
interface PlanInventorySegmentedStockEventInput {
  /** Committed fact whose stock effects and derived topology are validated together. */
  readonly event: InventoryCommittedEvent;
  /** Published position revision from which the trial starts. */
  readonly baseRevision: number;
  /** Revision published when the complete durable operation finishes. */
  readonly nextRevision: number;
  /** Accepted policy for an exact negative balance produced by the event. */
  readonly deficitPolicy: InventoryDeficitPolicy;
}

/** Private reference-adapter row with physically staged but unpublished values. */
interface StoredInventoryOperation {
  /** Public durable row fields. */
  readonly value: InventoryDurableOperation;
  /** Ephemeral already-validated next world reused only by this live reference adapter. */
  readonly validatedNextWorld?: InventoryWorldState;
}

/** Exact standalone topology command accepted by an optional native placement adapter. */
export interface CommitInventorySegmentedPlacementInput extends InventoryCommandHeader, InventoryOperationRead {
  /** Stable semantic intent fingerprint generated by the façade before current-world resolution. */
  readonly intentFingerprint: string;
  /** Captured versioned catalogue commitment; a pure parent move needs no definition rows. */
  readonly catalogRoot: string;
  /** Reviewed publication required by the caller; omission accepts the current one. */
  readonly expectedWorldRevision?: number;
  /** Wall-clock commit time selected by the façade clock. */
  readonly recordedAtEpochMs: number;
  /** Existing independent placement node moving between known direct parents. */
  readonly nodeId: string;
  /** New direct parent; omission unplaces this node. */
  readonly toParentNodeId?: string;
  /** Optional client optimistic expectation: null asserts the source is currently root. */
  readonly expectedParent?: string | null;
}

/** Adapter-native coherent placement reads and atomic standalone topology publication. */
export interface InventorySegmentedPlacementStorageCapability {
  /** Read one current indexed placement segment without materializing canonical stock. */
  readPlacementSegment(): InventorySegmentedPlacementResult<InventorySegmentedPlacementReader>;
  /** Publish one eligible standalone topology command or decline to the canonical coordinator. */
  commitSegmentedPlacementChange(
    input: CommitInventorySegmentedPlacementInput
  ): Promise<CommitInventorySegmentedStockEventResult | undefined>;
}

/** Discover the optional placement-store capability without changing the normal application API. */
export function inventoryStorageSupportsSegmentedPlacement(
  value: unknown
): value is InventorySegmentedPlacementStorageCapability {
  if (value === null || typeof value !== "object") return false;
  return (
    typeof Reflect.get(value, "readPlacementSegment") === "function" &&
    typeof Reflect.get(value, "commitSegmentedPlacementChange") === "function"
  );
}

/** Published stock-planning fence, shared with the native position and journal transaction. */
export interface InventorySegmentedStockHead {
  /** The same monotonic publication revision used by stock and claims. */
  readonly worldRevision: number;
  /** Last published journal sequence at this revision. */
  readonly recordSequence: number;
  /** Constant-size versioned catalogue commitment, without loading any definition rows. */
  readonly catalogRoot: string;
}

/** Physical discovery and exact holds can span revisions. Broad claims require a named revision. */
export type ReadInventorySegmentedStockPoolInput = {
  /** Complete signed backing selector. */
  readonly selector: InventoryStockSelector;
  /** Set for physical availability, which needs only the holds on returned positions. */
  readonly exactHoldsOnly?: boolean;
  /** Authority time at which claim evidence is resolved. */
  readonly reservationAtEpochMs: number;
} & ({
  /** Select physical evidence without loading any claims. */
  readonly physicalOnly: true;
  /** Omission permits physical revision discovery for an item. */
  readonly itemRevisionId?: string;
} | {
  /** Discover populated revisions and only their position-bound evidence. */
  readonly exactHoldsOnly: true;
  /** Exact evidence always follows the revision declared on each stock row. */
  readonly itemRevisionId?: string;
  /** Exact holds accompany physical rows by default. */
  readonly physicalOnly?: false;
} | {
  /** Return claims as well as physical rows. */
  readonly physicalOnly?: false;
  /** Exact retained item revision addressed by the claim index. */
  readonly itemRevisionId: string;
});

/** Indexed facts needed to plan the existing direct-contents move. */
export interface InventorySegmentedDirectContents {
  /** Exact signed positions anchored immediately at the source. */
  readonly positions: readonly InventoryStockPosition[];
  /** Immediate source children and their live stock embodiments. */
  readonly children: readonly InventorySegmentedDirectChild[];
  /** Destination followed by its current ancestors. */
  readonly destinationAncestry: readonly string[];
}

/** Endpoints for reading the current facts of a direct-contents move. */
export interface ReadInventorySegmentedDirectContentsInput {
  /** Placement whose direct stock and child edges are moving. */
  readonly sourceNodeId: string;
  /** New placement whose current ancestry determines whether the move is legal. */
  readonly destinationNodeId: string;
}

/** One direct child and its exact positive serial, when stock embodies the node. */
export interface InventorySegmentedDirectChild {
  /** Child identity in the current forest. */
  readonly nodeId: string;
  /** Live exact position driving the child's parent edge, when embodied. */
  readonly embodiedPosition?: InventoryStockPosition;
}

/** Indexed stock planning reads behind the existing native stock publication fence. */
export interface InventorySegmentedStockPlanningCapability
  extends InventoryCatalogKeyedReader,
    InventorySegmentedStockEventCommitCapability,
    InventorySegmentedPositionStorageCapability,
    Pick<InventorySegmentedPlacementStorageCapability, "readPlacementSegment"> {
  /** Read the latest published fence. Callers confirm it after multi-read planning. */
  readSegmentedStockHead(): InventorySegmentedResult<InventorySegmentedStockHead>;
  /**
   * Read signed rows matching the pool selector and their claim, ancestry, age and expiry evidence.
   * Include all exact holds on these rows and enough active broad evidence to exclude one own claim.
   * physicalOnly suppresses claim reads and returns an empty reservations list at the same stock cut.
   */
  readSegmentedStockPool(input: ReadInventorySegmentedStockPoolInput): InventorySegmentedResult<InventoryScopedStockPool>;
  /** Read exact source rows, direct children and destination ancestry under the same fence. */
  readSegmentedDirectContents(input: ReadInventorySegmentedDirectContentsInput): InventorySegmentedResult<InventorySegmentedDirectContents>;
}

/** Discover optional indexed planning on the existing durable storage adapter. */
export function inventoryStorageSupportsSegmentedStockPlanning(
  storage: InventoryDurableStorage
): storage is InventoryDurableStorage & InventorySegmentedStockPlanningCapability {
  return inventoryStorageSupportsKeyedCatalog(storage) && typeof Reflect.get(storage, "readSegmentedStockPool") === "function";
}

/** Optional adapter-native retained-event query acceleration. */
export interface InventoryEventQueryStorageCapability {
  /** Query one stable durable-order event page through adapter-native indexes. */
  queryInventoryEvents(input: InventoryEventQuery): Promise<InventoryEventPage>;
  /** Query internal resource-index rows for scoped historical replay. */
  queryInventoryEventsByResourceKeys(
    input: InventorySegmentedEventResourceQuery
  ): Promise<InventorySegmentedResourceEventPage>;
}

/** Detect optional indexed event-query support without changing the base adapter contract. */
export function inventoryStorageSupportsEventQuery(
  value: unknown
): value is InventoryEventQueryStorageCapability {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof Reflect.get(value, "queryInventoryEvents") === "function" &&
    typeof Reflect.get(value, "queryInventoryEventsByResourceKeys") ===
      "function"
  );
}

/** Inputs for the deterministic reference in-memory durable adapter. */
export interface InMemoryInventoryDurableStorageInput {
  /** Atomic or optimistic-repairable behavior advertised to tests/callers. */
  readonly guarantee?: InventoryStorageGuarantee;
  /** Optional initial fully published world. */
  readonly initialWorld?: InventoryWorldState;
  /** Optional before/after physical-write failure injector. */
  readonly failpoint?: InventoryStorageFailpoint;
}

/** Keep only read operations on a frozen view of the adapter-owned mutable placement forest. */
function inventoryReadonlyPlacementReader(
  segment: InventorySegmentedPlacementReader
): InventorySegmentedPlacementReader {
  return Object.freeze({
    /** Report this captured placement generation's optimistic revision. */
    revision: () => segment.revision(),
    /** Read its authenticated placement edge root. */
    contentRoot: () => segment.contentRoot(),
    /** Read one exact direct-parent edge. */
    parentNodeId: (nodeId: string) => segment.parentNodeId(nodeId),
    /** Keep the requested direct edges on this same generation. */
    parentNodeIds: (nodeIds: readonly string[]) => segment.parentNodeIds(nodeIds),
    /** Read children without exposing the mutable inverse-parent index. */
    childNodeIds: (nodeId: string) => segment.childNodeIds(nodeId),
    /** Walk exact direct ancestors inside this segment generation. */
    ancestry: (nodeId: string) => segment.ancestry(nodeId),
    /** Walk one descendant subtree inside this segment generation. */
    subtreeNodeIds: (nodeId: string) => segment.subtreeNodeIds(nodeId),
    /** Materialize a defensive canonical topology snapshot only when requested. */
    materialize: () => segment.materialize(),
  });
}

/** One current lifecycle row and its core-owned exact revision memberships. */
interface PublishInventoryRevisionDependencyInput<Row> {
  /** Current dependency revisions returned by the shared membership owner. */
  readonly itemRevisionIds: readonly string[];
  /** Reservation, count or transfer identity within its own book. */
  readonly rowId: string;
  /** Current immutable lifecycle row replacing the previous row. */
  readonly row: Row;
}

/** Exact revision buckets expose unordered current dependency memberships. */
class InventoryRevisionDependencyPostings<Row> {
  /** Exact revision buckets contain only current nonterminal rows. */
  private readonly rowsByRevision = new Map<string, Record<string, Row>>();
  /** Local cardinality removes an empty revision bucket without scanning retained siblings. */
  private readonly rowCountsByRevision = new Map<string, number>();
  /** Previous memberships allow terminal publication to remove only the touched row. */
  private readonly revisionIdsByRowId = new Map<string, readonly string[]>();

  /** Reinitialize postings only while importing a complete authoritative world. */
  clear(): void {
    this.rowsByRevision.clear();
    this.rowCountsByRevision.clear();
    this.revisionIdsByRowId.clear();
  }

  /** Enumerate only the requested revision's current dependency rows. */
  read(itemRevisionId: string): readonly Row[] {
    const rows = this.rowsByRevision.get(itemRevisionId);
    return rows === undefined ? [] : Object.values(rows);
  }

  /** Replace one row's exact memberships without visiting sibling rows or lifecycle history. */
  publish({ itemRevisionIds, rowId, row }: PublishInventoryRevisionDependencyInput<Row>): void {
    /** Set membership keeps removal linear in this row's distinct source revisions. */
    const nextRevisions = new Set(itemRevisionIds);
    for (const previousRevision of this.revisionIdsByRowId.get(rowId) ?? []) {
      if (nextRevisions.has(previousRevision)) continue;
      const rows = this.rowsByRevision.get(previousRevision);
      if (rows !== undefined && deleteInventorySparseRecordValue(rows, rowId)) {
        /** The first row initializes this owned count, and replacements never increase it. */
        const previousCount = this.rowCountsByRevision.get(previousRevision)!;
        if (previousCount === 1) {
          this.rowsByRevision.delete(previousRevision);
          this.rowCountsByRevision.delete(previousRevision);
        } else {
          this.rowCountsByRevision.set(previousRevision, previousCount - 1);
        }
      }
    }
    if (itemRevisionIds.length === 0) {
      this.revisionIdsByRowId.delete(rowId);
      return;
    }
    this.revisionIdsByRowId.set(rowId, itemRevisionIds);
    for (const itemRevisionId of itemRevisionIds) {
      let rows = this.rowsByRevision.get(itemRevisionId);
      if (rows === undefined) {
        rows = createInventorySparseRecord<Row>();
        this.rowsByRevision.set(itemRevisionId, rows);
      }
      if (!inventorySparseRecordHas(rows, rowId)) {
        this.rowCountsByRevision.set(itemRevisionId, (this.rowCountsByRevision.get(itemRevisionId) ?? 0) + 1);
      }
      setInventorySparseRecordValue(rows, rowId, row);
    }
  }
}

/** Deterministic reference adapter proving staged values stay hidden until completion. */
export class InMemoryInventoryDurableStorage
  implements
    InventoryDurableStorage,
    InventorySegmentedPositionStorageCapability,
    InventorySegmentedStockPlanningCapability,
    InventorySegmentedMetadataStorageCapability,
    InventorySegmentedReservationStorageCapability,
    InventoryPositionHistoryStorageCapability,
    InventoryEventQueryStorageCapability
{
  /** Advertised publication guarantee. */
  readonly guarantee: InventoryStorageGuarantee;
  /** Latest fully published world. */
  private world: InventoryWorldState;
  /** Indexed hot position segment mirroring the same published world revision. */
  private positionSegment: InMemoryInventorySegmentedPositionStore;
  /** Immutable read-only stock capability delegating to the current segment. */
  private readonly publishedPositionReader: InMemoryInventoryPublishedPositionReader;
  /** Indexed placement forest, independent of total stock-position count. */
  private placementSegment: InMemoryInventorySegmentedPlacementStore;
  /** Frozen read-only placement view captured from the current mutable segment. */
  private placementReader: InventorySegmentedPlacementReader;
  /** Append-only event authority independent of canonical flat projection materialization. */
  private eventJournal: InMemoryInventorySegmentedEventJournal;
  /** Published keyed definitions and pointers, independent of complete-world materialization. */
  private catalogStore: InMemoryInventoryKeyedCatalogStore;
  /** Durable operation rows including unpublished staged values. */
  private readonly operations = new Map<string, StoredInventoryOperation>();
  /** Applying rows only, sharing the archived row objects for constant-time fence checks. */
  private readonly applyingOperations = new Map<string, StoredInventoryOperation>();
  /** Applying migration batches only; completed history is never scanned for a fence. */
  private readonly applyingMigrationManifests = new Map<
    string,
    InventoryMigrationManifest
  >();
  /** Durable whole-migration manifests kept separately from event operation rows. */
  private readonly migrationManifests = new Map<
    string,
    InventoryMigrationManifest
  >();
  /** Published full claim rows with indexed current/historical occurrence intervals. */
  private reservationIndex: InMemoryInventoryReservationIndex;
  /** Current claim rows addressed directly for lifecycle planning and exact retry results. */
  private readonly reservationRows = new Map<string, InventoryReservation>();
  /** Item reports include closed work, unlike active reservation and open count indexes. */
  private readonly reservationsByItem = new Map<string, Map<string, InventoryReservation>>();
  /** Each lifecycle publication replaces the same count reference under its immutable item. */
  private readonly countsByItem = new Map<string, Map<string, InventoryCount>>();
  /** Counts without a source never enter the source-specific index. */
  private readonly countsBySource = new Map<string, Map<string, InventoryCount>>();
  /** Raw Active claim dependencies remain indexed even after their wall-clock expiry. */
  private readonly reservationRevisionDependencies = new InventoryRevisionDependencyPostings<InventoryReservation>();
  /** Retained lifecycle operation identities addressed without book enumeration. */
  private readonly reservationOperations = new Map<string, InventoryReservationOperation>();
  /** Published lifecycle deltas waiting only for explicit canonical materialization. */
  private readonly pendingReservationDeltas: InventoryReservationBookDelta[] = [];
  /** Current count rows addressed without materializing the canonical book. */
  private readonly countRows = new Map<string, InventoryCount>();
  /** Started and Observed count rows indexed by their frozen item revision. */
  private readonly countRevisionDependencies = new InventoryRevisionDependencyPostings<InventoryCount>();
  /** Append-only count lifecycle identities addressed directly for exact retries. */
  private readonly countOperations = new Map<string, InventoryCountOperation>();
  /** Published count changes waiting for explicit canonical materialization. */
  private readonly pendingCountDeltas: InventoryCountBookDelta[] = [];
  /** Published lot assertions waiting for explicit canonical materialization. */
  private readonly pendingLots = new Map<string, InventoryLotChange>();
  /** Pending lot identities by item for selected metadata listing. */
  private readonly pendingLotIdentitiesByItem = new Map<string, Set<string>>();
  /** Current indexed node assertions, including retired metadata. */
  private placementNodeRows: Record<string, InventoryProjectedPlacementNodeDefinition> = createInventorySparseRecord();
  /** Retained original metadata owners, including currently removed assertions. */
  private placementNodeRootEventIds: Record<string, string> = createInventorySparseRecord();
  /** Current/historical serial bindings survive node retirement. */
  private embodimentNodeIds: Record<string, string> = createInventorySparseRecord();
  /** Published transfer lifecycle rows awaiting explicit canonical materialization. */
  private readonly pendingTransfers = new Map<string, InventoryTransfer>();
  /** Unfinished transfers indexed under every distinct retained source revision. */
  private readonly transferRevisionDependencies = new InventoryRevisionDependencyPostings<InventoryTransfer>();
  /** Effective relation replacements and deletions published since canonical catch-up. */
  private readonly pendingTraceability = new Map<string, InventoryTraceabilityRelation | undefined>();
  /** Optional deterministic failure injector. */
  private readonly failpoint: InventoryStorageFailpoint | undefined;
  /** Serializes reference-adapter mutations so concurrent callers cannot overwrite stale state. */
  private storageMutationBarrier: Promise<void> = Promise.resolve();

  /** Create one isolated reference adapter. */
  constructor(input: InMemoryInventoryDurableStorageInput = {}) {
    this.guarantee =
      input.guarantee ?? InventoryStorageGuarantee.OptimisticRepairable;
    this.world = freezeInventoryOwnedValue(
      cloneInventoryPublishedWorld(
        input.initialWorld ?? emptyInventoryWorldState()
      )
    );
    validatePublishedInventoryWorld(this.world);
    this.catalogStore = new InMemoryInventoryKeyedCatalogStore({ snapshot: this.world.catalog, catalogRoot: this.world.catalogCommitment });
    this.positionSegment = createInMemoryInventorySegmentedPositionStore({
      positions: Object.values(this.world.projection.positions),
      positiveLayerStarts: this.world.projection.positiveLayerStartedAtEpochMsByPositionId,
      revision: this.world.revision,
    });
    // Do not expose the writable store through the optional read capability.
    // Cache a frozen façade whose methods look up the CURRENT backing stock
    // segment even when canonical or migration publication replaces it.
    this.publishedPositionReader = Object.freeze({
      /** Read the current published segment revision. */
      revision: () => this.positionSegment.revision(),
      /** Read the authenticated root of current exact positions. */
      contentRoot: () => this.positionSegment.contentRoot(),
      /** Borrow the published position by exact identity. */
      position: (positionId: string) =>
        this.positionSegment.position(positionId),
      /** Read one positive serialized row through the exact serial index. */
      positivePositionBySerial: (itemId: string, serialId: string) =>
        this.positionSegment.positivePositionBySerial(itemId, serialId),
      /** Read all current rows for one item identity. */
      positionsByItem: (itemId: string) =>
        this.positionSegment.positionsByItem(itemId),
      /** Read all current rows for one item revision. */
      positionsByItemRevision: (itemRevisionId: string) =>
        this.positionSegment.positionsByItemRevision(itemRevisionId),
      /** Read current direct-stock rows for one exact placement. */
      positionsByPlacement: (placementNodeId: string) =>
        this.positionSegment.positionsByPlacement(placementNodeId),
      /** Query one indexed direct-position selector. */
      queryPositions: (selector: InventoryStockSelector) =>
        this.positionSegment.queryPositions(selector, this.placementSegment),
      /** Capture only unresolved stock at the selected last placements. */
      whereaboutsPositions: (nodes?: readonly string[]) => this.positionSegment.whereaboutsPositions(nodes),
      /** Materialize the complete index with the same published positions. */
      materialize: () => this.positionSegment.materialize(),
    });
    this.placementSegment = createInMemoryInventorySegmentedPlacementStore({
      placement: this.world.projection.placement,
      revision: this.world.revision,
    });
    this.placementReader = inventoryReadonlyPlacementReader(this.placementSegment);
    this.eventJournal = createInMemoryInventorySegmentedEventJournal({
      events: Object.values(this.world.projection.events),
    });
    this.reservationIndex = new InMemoryInventoryReservationIndex(this.world.reservations,
      /** Ordinary claim discovery reads only its exact immutable item revision. */
      (revisionId) => this.reservationQualifiedDimensionIds(revisionId));
    this.refreshReservationRows(this.world);
    this.refreshOpenCountScopes(this.world);
    this.refreshTransferRevisionDependencies(this.world);
    this.refreshPlacementMetadata(this.world);
    this.failpoint = input.failpoint;
  }

  /** Read the published indexed segment without exposing its mutable store. */
  readPositionSegment(): InMemoryInventoryPublishedPositionReader {
    return this.publishedPositionReader;
  }

  /** Resolve a complete catalogue at the requested publication without flushing pending stock. */
  readInventoryCatalogSnapshot(catalogRoot: string): InventoryCatalogSnapshot {
    const current = this.catalogStore.root();
    if (current !== catalogRoot) throw new InventoryCatalogRevisionConflictError(catalogRoot, current);
    return this.world.catalogCommitment === current ? this.world.catalog : this.catalogStore.materialize();
  }

  /** Read exact committed catalogue rows through the captured root fence. */
  readInventoryCatalogRecords(input: ReadInventoryCatalogRecordsInput): readonly (InventoryCatalogRecord | undefined)[] {
    return this.catalogStore.readInventoryCatalogRecords(input);
  }

  /** Page one exact catalogue relationship bucket through the same root fence. */
  queryInventoryCatalogRecords(input: QueryInventoryCatalogRecordsInput): InventoryCatalogRecordPage {
    return this.catalogStore.queryInventoryCatalogRecords(input);
  }

  /** Read indexed direct-parent topology without exposing private mutable state. */
  readPlacementSegment(): InventorySegmentedPlacementReader {
    return this.placementReader;
  }

  /** Return the live publication fence and catalogue commitment without reading definitions or history. */
  readSegmentedStockHead(): InventorySegmentedStockHead {
    return {
      worldRevision: this.positionSegment.revision(),
      recordSequence: this.eventJournal.lastRecordSequence(),
      catalogRoot: this.catalogStore.root(),
    };
  }

  /** Fence selected report rows and definitions without flushing the pending journal into a world. */
  async withInventoryReadSnapshot<T>(read: (snapshot: InventoryOnceReadSnapshot) => Promise<T>): Promise<T> {
    const snapshot: InventoryOnceReadSnapshot = {
      guarantee: this.guarantee,
      readSegmentedStockHead: this.readSegmentedStockHead.bind(this),
      readPositionSegment: this.readPositionSegment.bind(this),
      readPlacementSegment: this.readPlacementSegment.bind(this),
      readInventoryCatalogRecords: this.readInventoryCatalogRecords.bind(this),
      queryInventoryCatalogRecords: this.queryInventoryCatalogRecords.bind(this),
      readSegmentedStockPool: this.readSegmentedStockPool.bind(this),
      readSegmentedDirectContents: this.readSegmentedDirectContents.bind(this),
      /** Read one exact node from the current metadata overlay. */
      placementNode: async (id) => this.readSegmentedPlacementNode(id),
      /** Select only live embodied holders when requested. */
      placementNodes: async options => this.listSegmentedPlacementNodes().filter(
        /** Preserve all masters for an unfiltered request. */ node => !options || matchesInventoryPlacementNode(node, options)),
      /** Resolve one item's retained lots. */
      lots: async (id, ids) => this.listSegmentedLots(id, ids),
      /** Resolve graph edges from the pending overlay and base. */
      relationOrigins: async (ids) => ids.map(/** Preserve each requested slot. */ id => this.segmentedTraceabilityRelation(id)?.createdByEventId),
      /** Select only the requested items. The report never reads claim evidence. */
      readStockOverviewRows: async (itemIds, datedOnly) => {
        const rows: InventoryStockReportRow[] = [];
        for (const itemId of itemIds) {
          const pool = this.readSegmentedStockPool({ selector: { itemId }, reservationAtEpochMs: 0, physicalOnly: true });
          for (const row of pool.positions)
            if (!datedOnly || row.effectiveUseByEpochMs !== undefined) rows.push(row);
        }
        return rows;
      },
      /** Current and terminal work for this item, without reading its operation history. */
      readItemWork: async (itemId, countSourceReference) => ({
        counts: [...(countSourceReference === undefined
          ? this.countsByItem.get(itemId)
          : this.countsBySource.get(inventoryCountSourceKey(itemId, countSourceReference)))?.values() ?? []],
        reservations: [...this.reservationsByItem.get(itemId)?.values() ?? []],
      }),
    };
    for (let attempt = 0; attempt < 8; attempt++) {
      const revision = this.positionSegment.revision();
      try {
        const result = await read(snapshot);
        if (this.positionSegment.revision() === revision) return result;
      } catch (error) {
        const head = await readAfterInventoryFailure(error, /** Recheck without replacing the original failure. */
          async () => this.readSegmentedStockHead());
        if (head.worldRevision === revision) throw error;
      }
    }
    throw new Error("Inventory reads could not capture a stable publication.");
  }

  /** Gather only the rows and immediate edges participating in one composite move. */
  readSegmentedDirectContents({
    sourceNodeId,
    destinationNodeId,
  }: ReadInventorySegmentedDirectContentsInput): InventorySegmentedDirectContents {
    const children: InventorySegmentedDirectChild[] = [];
    for (const childId of this.placementSegment.childNodeIds(sourceNodeId)) {
      const projected = inventorySparseRecordValue(this.placementNodeRows, childId);
      const embodiment = projected?.definition.embodiedBy;
      if (embodiment === undefined || projected?.retiredByEventId !== undefined) {
        children.push({ nodeId: childId });
      } else {
        const position = this.positionSegment.positivePositionBySerial(embodiment.itemId, embodiment.serialId);
        if (position === undefined) throw new Error(`Embodied placement node '${childId}' has no live serialized stock instance.`);
        children.push({ nodeId: childId, embodiedPosition: position });
      }
    }
    return {
      positions: this.positionSegment.positionsByPlacement(sourceNodeId),
      children,
      destinationAncestry: this.placementSegment.ancestry(destinationNodeId),
    };
  }

  /** Freeze catalogue truth and its optional event through the shared operation repair protocol. */
  async commitSegmentedCatalogOperation(input: CommitInventorySegmentedCatalogOperationInput): Promise<InventoryCatalogPublicationResult | undefined> {
    const begun = await this.runStorageMutationAtomically(
      /** Validate the same head used by the append-only catalogue owner. */
      () => this.beginSegmentedCatalogOperation(input));
    if (begun === undefined) return undefined;
    const receipt = await resumeInventoryDurableOperation(this, input.operationId);
    const event = this.operations.get(input.operationId)?.value.event ?? this.eventJournal.eventByOperation(input.operationId);
    return { receipt, ...(event === undefined ? {} : { event }), published: event !== undefined, replayed: !begun };
  }

  /** Check shared native identity, fences and fresh revision capacity before retaining a plan. */
  private checkSegmentedEventlessAdmission(input: InventorySegmentedEventlessAdmissionInput): boolean | undefined {
    /** A retained durable row owns replay before the current publication head matters. */
    const stored = this.operations.get(input.operationId)?.value;
    /** A journal fact may own the identity before a durable receipt is retained. */
    const retainedEvent = stored === undefined ? this.eventJournal.eventByOperation(input.operationId) : undefined;
    /** Replay metadata can come from either current durable representation. */
    const retained = stored ?? retainedInventoryOperation(retainedEvent);
    if (retained !== undefined) {
      assertSameInventoryOperationIntent(retained, input.intentFingerprint);
      return false;
    }
    // An eventless declaration must never reuse an earlier kernel fact's identity.
    assertInventoryEventlessOperationHasNoKernelFact(input.event, retainedEvent);
    for (const stored of this.applyingOperations.values()) {
      throw new InventoryApplyingOperationConflictError(stored.value.operationId);
    }
    this.assertNoApplyingMigrationFence();
    // Stale planners replan only after replay, kernel identity, and writer fences are checked.
    if (input.expectedWorldRevision !== this.positionSegment.revision() ||
        input.expectedRecordSequence !== this.eventJournal.lastRecordSequence()) return undefined;
    if (input.catalogRoot !== this.catalogStore.root()) return undefined;
    // Exact replay and stale planners above need no new revision; fresh plans must remain completable.
    if (!Number.isSafeInteger(input.expectedWorldRevision + 1)) {
      throw new Error("Inventory segmented nextRevision must be a safe integer.");
    }
    return true;
  }

  /** Retain a catalogue declaration before any event, receipt or head becomes visible. */
  private async beginSegmentedCatalogOperation(input: CommitInventorySegmentedCatalogOperationInput): Promise<boolean | undefined> {
    await this.fire(InventoryStorageWriteStage.Begin, "before", input.operationId);
    /** Catalogue deltas admit against their exact predecessor commitment. */
    const admitted = this.checkSegmentedEventlessAdmission({
      /** Preserve the catalogue operation's durable replay identity. */
      operationId: input.operationId,
      /** Compare the authored declaration before checking its current root. */
      intentFingerprint: input.intentFingerprint,
      ...(input.event === undefined ? {} : {
        /** An optional declaration event shares the same journal namespace. */
        event: input.event,
      }),
      /** Reuse the planner's captured position revision. */
      expectedWorldRevision: input.expectedWorldRevision,
      /** Reuse the planner's captured committed sequence. */
      expectedRecordSequence: input.expectedRecordSequence,
      /** The delta owns its predecessor; it does not bootstrap a stock catalogue. */
      catalogRoot: input.catalogDelta.baseCatalogRoot,
    });
    if (admitted !== true) return admitted;
    const receipt: InventoryOperationReceipt = {
      operationId: input.operationId, recordedAtEpochMs: input.recordedAtEpochMs,
      worldRevision: input.expectedWorldRevision + 1,
      ...(input.event === undefined ? {} : { eventId: input.event.eventId }),
    };
    const event = input.event === undefined ? undefined : commitInventoryEvent(
      defineInventoryEvent({
        catalog: await this.segmentedEventCatalog({ catalogRoot: input.catalogDelta.baseCatalogRoot }),
        event: stampInventoryOperationReplay(input.event, input.intentFingerprint, receipt),
      }),
      input.recordedAtEpochMs, input.expectedRecordSequence + 1,
    );
    // Reject journal collisions before retaining an Applying plan that would block other writers.
    if (event !== undefined) this.eventJournal.validateAppend(event);
    const segmentedPlan: InventorySegmentedOperationPlan = {
      /** Identify the retained native repair-plan format. */
      format: "inventoryonce-segmented-plan-v1",
      /** Catalogue commitment accepted before this operation publishes its delta. */
      baseCatalogRoot: input.catalogDelta.baseCatalogRoot,
      /** Catalogue commitment repair must publish after applying that delta. */
      catalogRoot: input.catalogDelta.catalogRoot,
      /** Retain the exact keyed catalogue mutations accepted by Begin. */
      catalogDelta: input.catalogDelta,
      /** Last committed journal sequence at Begin, before any event in this plan. */
      baseRecordSequence: input.expectedRecordSequence,
      /** Catalogue-only publication cannot introduce a physical stock deficit. */
      deficitPolicy: InventoryDeficitPolicy.Reject,
      /** Replay returns the same receipt reserved for this accepted head. */
      receipt,
      ...(event === undefined ? {} : {
        /** Optional committed event follows baseRecordSequence by one. */
        event,
      }),
    };
    const value: InventoryDurableOperation = {
      operationId: input.operationId, intentFingerprint: input.intentFingerprint,
      baseRevision: input.expectedWorldRevision, recordedAtEpochMs: input.recordedAtEpochMs,
      state: InventoryDurableOperationState.Applying, segmentedPlan, receipt,
      ...(event === undefined ? {} : { event }),
      eventWritten: event === undefined, projectionWritten: event === undefined,
      reservationsWritten: false, countsWritten: false, receiptWritten: false, worldPublished: false,
    };
    this.storeOperation(input.operationId, { value });
    await this.fire(InventoryStorageWriteStage.Begin, "after", input.operationId);
    return true;
  }

  /** Retain the first assertion even when a correction removes the current lot or node. */
  readSegmentedMetadataRoot(kind: "lot" | "placement", identity: string): string | undefined {
    if (kind === "placement") return inventorySparseRecordValue(this.placementNodeRootEventIds, identity);
    return this.pendingLots.get(identity)?.rootEventId ??
      inventorySparseRecordValue(this.world.projection.lotRootEventIdByIdentity, identity);
  }

  /** A pending omission hides the last materialized definition. */
  private currentLot(identity: string): InventoryProjectedLotDefinition | undefined {
    const change = this.pendingLots.get(identity);
    return change ? change.lot : inventorySparseRecordValue(this.world.projection.lots, identity);
  }

  /** Read one exact currently published lot assertion without materializing pending stock events. */
  readSegmentedLotDefinition(input: ReadInventorySegmentedLotDefinitionInput): InventoryProjectedLotDefinition | undefined {
    const identity = inventoryLotIdentity(input.itemId, input.lotId);
    return this.currentLot(identity);
  }

  /** Read one current placement metadata row without materializing physical stock. */
  readSegmentedPlacementNode(nodeId: string): InventoryProjectedPlacementNodeDefinition | undefined {
    return inventorySparseRecordValue(this.placementNodeRows, nodeId);
  }

  /** Read the retained exact serial binding, including a retired node's reserved identity. */
  readSegmentedEmbodimentNodeId(input: InventorySegmentedEmbodiedSerial): string | undefined {
    return inventorySparseRecordValue(this.embodimentNodeIds, inventorySerialIdentity(input.itemId, input.serialId));
  }

  /** Enumerate only explicitly requested placement metadata. */
  listSegmentedPlacementNodes(): readonly InventoryProjectedPlacementNodeDefinition[] {
    return Object.values(this.placementNodeRows).sort(
      /** Master ordering is independent of publication insertion order. */
      (left, right) => compareInventoryIdentityText(left.definition.nodeId, right.definition.nodeId));
  }

  /** Enumerate one item's indexed lot masters, or the explicitly requested global metadata list. */
  listSegmentedLots(itemId?: string, lotIds?: readonly string[]): readonly InventoryProjectedLotDefinition[] {
    if (itemId !== undefined && lotIds) {
      const selected: InventoryProjectedLotDefinition[] = [];
      for (const lotId of new Set(lotIds)) {
        const lot = this.readSegmentedLotDefinition({ itemId, lotId });
        if (lot) selected.push(lot);
      }
      return selected.sort(/** Preserve deterministic lot order. */ (a, b) => compareInventoryIdentityText(a.definition.lotId, b.definition.lotId));
    }
    const identities = new Set(itemId === undefined ? Object.keys(this.world.projection.lots) :
      inventorySparseRecordValue(this.world.projection.lotIdentitiesByItemId, itemId) ?? []);
    for (const identity of itemId === undefined ? this.pendingLots.keys() : this.pendingLotIdentitiesByItem.get(itemId) ?? []) identities.add(identity);
    const result: InventoryProjectedLotDefinition[] = [];
    for (const identity of identities) {
      const lot = this.currentLot(identity);
      if (lot) result.push(lot);
    }
    result.sort(
      /** Preserve stable item/lot metadata order. */
      (left, right) => compareInventoryIdentityText(left.definition.itemId, right.definition.itemId) ||
        compareInventoryIdentityText(left.definition.lotId, right.definition.lotId));
    return result;
  }

  /** Read one current transfer from published indexed facts or the canonical base. */
  readSegmentedTransfer(transferId: string): InventoryTransfer | undefined {
    return this.pendingTransfers.get(transferId) ?? inventorySparseRecordValue(this.world.projection.transfers, transferId);
  }

  /** Read raw current lifecycle dependencies from three exact revision buckets. */
  readSegmentedRevisionDependencies(itemRevisionId: string): InventoryRevisionDependencies {
    return {
      reservations: this.reservationRevisionDependencies.read(itemRevisionId),
      counts: this.countRevisionDependencies.read(itemRevisionId),
      transfers: this.transferRevisionDependencies.read(itemRevisionId),
    };
  }

  /** Read the retained event directly from its immutable journal identity index. */
  readSegmentedEvent(eventId: string): InventoryCommittedEvent | undefined {
    return this.eventJournal.event(eventId);
  }

  /** Read only matching stock postings and their indexed claim and expiry evidence. */
  readSegmentedStockPool(input: ReadInventorySegmentedStockPoolInput): InventoryScopedStockPool {
    const positions = this.positionSegment.queryPositions(input.selector, this.placementSegment) ?? [];
    const rows: InventoryScopedStockPosition[] = [];
    // Placement metadata is canonical; newly published lot assertions also have an indexed overlay.
    const readRow = inventoryStockPoolRowReader(
      { lots: this.world.projection.lots, placementNodes: this.placementNodeRows, placementNodeIdByEmbodiedSerialIdentity: this.embodimentNodeIds },
      /** Capture the direct links at the same published fence as the rows. */
      (nodeId) => this.placementSegment.parentNodeId(nodeId),
      /** Read lot evidence at the same published fence without canonical catch-up. */
      (identity) => this.currentLot(identity),
    );
    for (const position of positions) {
      const layerStartedAtEpochMs = this.positionSegment.positiveLayerStart(inventoryStockPositionIdentity(position.key));
      rows.push(readRow(position, layerStartedAtEpochMs));
    }
    if (input.physicalOnly) return { positions: rows, reservations: [] };
    if (input.itemRevisionId === undefined) {
      const reservations: InventoryScopedReservationEvidence[] = [];
      for (const [revisionId, group] of inventoryStockRowsByRevision(rows)) {
        reservations.push(...this.reservationIndex.forPool({
          revisionId, atEpochMs: input.reservationAtEpochMs, exactHoldsOnly: true,
          positions: group.map(/** Each exact allocation belongs to this physical revision. */ row => row.position),
        }));
      }
      return { positions: rows, reservations };
    }
    return {
      positions: rows,
      reservations: this.reservationIndex.forPool({
        revisionId: input.itemRevisionId,
        positions,
        atEpochMs: input.reservationAtEpochMs,
        exactHoldsOnly: input.exactHoldsOnly ?? false,
      }),
    };
  }


  /** A direct count can use current stock when the entire observed prefix fits its physical cut. */
  readInventoryOccurrenceBound(sequence: number): number | undefined {
    return this.eventJournal.occurrenceBoundThrough(sequence);
  }

  /** Read one published count and one immutable lifecycle operation without traversing count history. */
  readSegmentedCountState(input: ReadInventorySegmentedCountStateInput): InventorySegmentedCountState {
    const count = this.countRows.get(input.countId);
    const operation = input.operationId === undefined ? undefined : this.countOperations.get(input.operationId);
    return { ...(count === undefined ? {} : { count }), ...(operation === undefined ? {} : { operation }) };
  }

  /** Freeze a scoped count plan, then run the existing staged publication and repair protocol. */
  async commitSegmentedCountOperation(input: CommitInventorySegmentedCountOperationInput): Promise<CommitInventoryCountOperationResult | undefined> {
    const begun = await this.runStorageMutationAtomically(
      /** Freeze this count behind the shared mutation fence. */
      () => this.beginSegmentedCountOperation(input));
    if (begun === undefined) return undefined;
    const receipt = await resumeInventoryDurableOperation(this, input.operationId);
    const count = this.countRows.get(input.countDelta.count.countId);
    if (count === undefined) throw new Error("Inventory count receipt references missing count.");
    const event = this.operations.get(input.operationId)?.value.event ?? this.eventJournal.eventByOperation(input.operationId);
    return { receipt, count, ...(event === undefined ? {} : { event }), replayed: !begun };
  }

  /** Freeze one count delta under the same exclusive Applying fence as canonical operations. */
  private async beginSegmentedCountOperation(input: CommitInventorySegmentedCountOperationInput): Promise<boolean | undefined> {
    await this.fire(InventoryStorageWriteStage.Begin, "before", input.operationId);
    /** Matching replay, stale planning, and fresh admission retain distinct outcomes. */
    const admitted = this.checkSegmentedEventlessAdmission(input);
    if (admitted !== true) return admitted;
    const mayEstablishCatalog = inventoryCatalogBootstrapIsAvailable(input.catalogRoot, input.expectedRecordSequence) && input.initialCatalog !== undefined;
    if (input.initialCatalog !== undefined && !mayEstablishCatalog) return undefined;
    const catalog = await this.segmentedEventCatalog(input);
    const nextCatalogRoot = input.initialCatalog === undefined ? input.catalogRoot : inventoryCatalogRootFromSnapshot(input.initialCatalog);
    const receipt: InventoryOperationReceipt = {
      operationId: input.operationId, recordedAtEpochMs: input.recordedAtEpochMs,
      worldRevision: input.expectedWorldRevision + 1, countId: input.countDelta.count.countId,
      ...(input.event === undefined ? {} : { eventId: input.event.eventId }),
    };
    const event = input.event === undefined ? undefined : commitInventoryEvent(
      defineInventoryEvent({ catalog, event: stampInventoryOperationReplay(input.event, input.intentFingerprint, receipt) }),
      input.recordedAtEpochMs, input.expectedRecordSequence + 1,
    );
    if (event !== undefined && event.kind !== InventoryEventKind.CountAdjustment) return undefined;
    const embodiment = event === undefined ? undefined : await this.planSegmentedStockEvent({
      /** Validate the exact committed event retained by this operation. */
      event,
      /** Trial starts from the caller's accepted published revision. */
      baseRevision: input.expectedWorldRevision,
      /** Publish stock and derived topology at the receipt's next revision. */
      nextRevision: receipt.worldRevision,
      /** Preserve the deficit policy accepted during admission. */
      deficitPolicy: input.deficitPolicy,
    });
    const segmentedPlan: InventorySegmentedOperationPlan = {
      /** Identify the retained native repair-plan format. */
      format: "inventoryonce-segmented-plan-v1",
      /** Catalogue commitment accepted from the current published head. */
      baseCatalogRoot: input.catalogRoot,
      /** Repair publishes this commitment, including an accepted initial catalogue. */
      catalogRoot: nextCatalogRoot,
      ...(input.initialCatalog === undefined ? {} : {
        /** Retain the exact initial catalogue accepted by the bootstrap path. */
        initialCatalog: input.initialCatalog,
      }),
      /** Last committed sequence before this operation's optional event. */
      baseRecordSequence: input.expectedRecordSequence,
      /** Repair preserves the stock-deficit policy used during admission. */
      deficitPolicy: input.deficitPolicy,
      /** Publish the same accepted count transition during repair. */
      countDelta: input.countDelta,
      /** Replay returns the receipt reserved by this Begin. */
      receipt,
      ...(event === undefined ? {} : {
        /** Optional committed event follows baseRecordSequence by one. */
        event,
      }),
      ...(embodiment === undefined ? {} : {
        /** Keep derived embodied placement changes with their stock event. */
        embodiment,
      }),
    };
    const value: InventoryDurableOperation = {
      operationId: input.operationId, intentFingerprint: input.intentFingerprint,
      baseRevision: input.expectedWorldRevision, recordedAtEpochMs: input.recordedAtEpochMs,
      state: InventoryDurableOperationState.Applying, segmentedPlan, receipt,
      ...(event === undefined ? {} : { event }),
      eventWritten: event === undefined, projectionWritten: event === undefined,
      reservationsWritten: false, countsWritten: false, receiptWritten: false, worldPublished: false,
    };
    this.storeOperation(input.operationId, { value });
    await this.fire(InventoryStorageWriteStage.Begin, "after", input.operationId);
    return true;
  }

  /** Read the exact current claim and requested immutable lifecycle operation. */
  readSegmentedReservationState(input: ReadInventorySegmentedReservationStateInput): InventorySegmentedReservationState {
    const reservation = this.reservationRows.get(input.reservationId);
    const currentOperation = this.reservationIndex.currentOperation(input.reservationId);
    const operation = input.operationId === undefined ? undefined : this.reservationOperations.get(input.operationId);
    return { ...(reservation === undefined ? {} : { reservation }), ...(currentOperation === undefined ? {} : { currentOperation }), ...(operation === undefined ? {} : { operation }) };
  }

  /** Read only active lifecycle intervals matching the indexed dependency query. */
  querySegmentedReservations(input: QueryInventorySegmentedReservationsInput): InventorySegmentedReservationQueryResult {
    return this.reservationIndex.query(input);
  }

  /** Freeze one scoped claim delta and resume its ordinary staged publication. */
  async commitSegmentedReservationOperation(input: CommitInventorySegmentedReservationOperationInput): Promise<CommitInventoryReservationOperationResult | undefined> {
    const begun = await this.runStorageMutationAtomically(
      /** Freeze this reservation behind the shared mutation fence. */
      () => this.beginSegmentedReservationOperation(input));
    if (begun === undefined) return undefined;
    const receipt = await resumeInventoryDurableOperation(this, input.operationId);
    const reservation = this.reservationRows.get(input.reservationDelta.reservation.reservationId);
    if (reservation === undefined) throw new Error("Inventory reservation receipt references missing reservation.");
    const event = this.operations.get(input.operationId)?.value.event ?? this.eventJournal.eventByOperation(input.operationId);
    return { receipt, reservation, ...(event === undefined ? {} : { event }), replayed: !begun };
  }

  /** Freeze one reservation delta under the same exclusive Applying fence as canonical operations. */
  private async beginSegmentedReservationOperation(input: CommitInventorySegmentedReservationOperationInput): Promise<boolean | undefined> {
    await this.fire(InventoryStorageWriteStage.Begin, "before", input.operationId);
    /** Matching replay, stale planning, and fresh admission retain distinct outcomes. */
    const admitted = this.checkSegmentedEventlessAdmission(input);
    if (admitted !== true) return admitted;
    const mayEstablishCatalog = inventoryCatalogBootstrapIsAvailable(input.catalogRoot, input.expectedRecordSequence) && input.initialCatalog !== undefined;
    if (input.initialCatalog !== undefined && !mayEstablishCatalog) return undefined;
    const catalog = await this.segmentedEventCatalog(input);
    const nextCatalogRoot = input.initialCatalog === undefined ? input.catalogRoot : inventoryCatalogRootFromSnapshot(input.initialCatalog);
    const receipt: InventoryOperationReceipt = {
      operationId: input.operationId, recordedAtEpochMs: input.recordedAtEpochMs,
      worldRevision: input.expectedWorldRevision + 1, reservationId: input.reservationDelta.reservation.reservationId,
      ...(input.event === undefined ? {} : { eventId: input.event.eventId }),
    };
    const event = input.event === undefined ? undefined : commitInventoryEvent(
      defineInventoryEvent({ catalog, event: stampInventoryOperationReplay(input.event, input.intentFingerprint, receipt) }),
      input.recordedAtEpochMs, input.expectedRecordSequence + 1,
    );
    if (event !== undefined && event.kind !== InventoryEventKind.Issue) return undefined;
    const embodiment = event === undefined ? undefined : await this.planSegmentedStockEvent({
      /** Validate the exact committed event retained by this operation. */
      event,
      /** Trial starts from the caller's accepted published revision. */
      baseRevision: input.expectedWorldRevision,
      /** Publish stock and derived topology at the receipt's next revision. */
      nextRevision: receipt.worldRevision,
      /** Preserve the deficit policy accepted during admission. */
      deficitPolicy: input.deficitPolicy,
    });
    const segmentedPlan: InventorySegmentedOperationPlan = {
      /** Identify the retained native repair-plan format. */
      format: "inventoryonce-segmented-plan-v1",
      /** Catalogue commitment accepted from the current published head. */
      baseCatalogRoot: input.catalogRoot,
      /** Repair publishes this commitment, including an accepted initial catalogue. */
      catalogRoot: nextCatalogRoot,
      ...(input.initialCatalog === undefined ? {} : {
        /** Retain the exact initial catalogue accepted by the bootstrap path. */
        initialCatalog: input.initialCatalog,
      }),
      /** Last committed sequence before this operation's optional event. */
      baseRecordSequence: input.expectedRecordSequence,
      /** Repair preserves the stock-deficit policy used during admission. */
      deficitPolicy: input.deficitPolicy,
      /** Publish the same accepted reservation transition during repair. */
      reservationDelta: input.reservationDelta,
      /** Replay returns the receipt reserved by this Begin. */
      receipt,
      ...(event === undefined ? {} : {
        /** Optional committed event follows baseRecordSequence by one. */
        event,
      }),
      ...(embodiment === undefined ? {} : {
        /** Keep derived embodied placement changes with their stock event. */
        embodiment,
      }),
    };
    const value: InventoryDurableOperation = {
      operationId: input.operationId, intentFingerprint: input.intentFingerprint,
      baseRevision: input.expectedWorldRevision, recordedAtEpochMs: input.recordedAtEpochMs,
      state: InventoryDurableOperationState.Applying, segmentedPlan, receipt,
      ...(event === undefined ? {} : { event }),
      eventWritten: event === undefined, projectionWritten: event === undefined,
      reservationsWritten: false, countsWritten: false, receiptWritten: false, worldPublished: false,
    };
    this.storeOperation(input.operationId, { value });
    await this.fire(InventoryStorageWriteStage.Begin, "after", input.operationId);
    return true;
  }

  /** Resolve only this event's immutable definitions, or an explicit complete genesis declaration. */
  private async segmentedEventCatalog(input: InventorySegmentedEventCatalogInput): Promise<InventoryCatalogLookup> {
    if (input.initialCatalog !== undefined) return inventoryCatalogFromSnapshot(input.initialCatalog);
    return prepareInventoryCatalogLookup({
      reader: this, catalogRoot: input.catalogRoot,
      keys: input.event === undefined ? [] : inventoryCatalogKeysForEvent(input.event),
    });
  }

  /** Freeze ordinary stock, lot and genealogy facts before the first durable stage. */
  private async beginSegmentedStockOperation(input: CommitInventorySegmentedStockEventInput): Promise<boolean | undefined> {
    const stored = this.operations.get(input.operationId)?.value;
    /** A missing operation row may still have a retained kernel fact without replay metadata. */
    const retainedEvent = stored === undefined ? this.eventJournal.eventByOperation(input.operationId) : undefined;
    const retained = stored ?? retainedInventoryOperation(retainedEvent);
    if (retained !== undefined) {
      assertSameInventoryOperationIntent(retained, input.intentFingerprint);
      return false;
    }
    // The existing canonical owner compares that fact and binds its present receipt without appending it again.
    if (retainedEvent !== undefined) return undefined;
    for (const stored of this.applyingOperations.values()) {
      throw new InventoryApplyingOperationConflictError(stored.value.operationId);
    }
    this.assertNoApplyingMigrationFence();
    const baseRevision = this.positionSegment.revision();
    const baseRecordSequence = this.eventJournal.lastRecordSequence();
    if ((input.expectedWorldRevision !== undefined && input.expectedWorldRevision !== baseRevision) ||
        (input.expectedRecordSequence !== undefined && input.expectedRecordSequence !== baseRecordSequence)) return undefined;
    if (!this.segmentedStockEventIsEligible(input)) return undefined;
    await this.fire(InventoryStorageWriteStage.Begin, "before", input.operationId);
    if (input.catalogRoot !== this.catalogStore.root()) return undefined;
    const mayEstablishCatalog = inventoryCatalogBootstrapIsAvailable(input.catalogRoot, baseRecordSequence) && input.initialCatalog !== undefined;
    if (input.initialCatalog !== undefined && !mayEstablishCatalog) return undefined;
    const catalog = await this.segmentedEventCatalog(input);
    const nextCatalogRoot = input.initialCatalog === undefined ? input.catalogRoot : inventoryCatalogRootFromSnapshot(input.initialCatalog);
    const receipt: InventoryOperationReceipt = {
      operationId: input.operationId, recordedAtEpochMs: input.recordedAtEpochMs,
      worldRevision: baseRevision + 1, eventId: input.event.eventId,
    };
    const event = commitInventoryEvent(
      defineInventoryEvent({ catalog, event: stampInventoryOperationReplay(input.event, input.intentFingerprint, receipt) }),
      input.recordedAtEpochMs, baseRecordSequence + 1,
    );
    const sources: InventoryCommittedEvent[] = [];
    if (event.correction) {
      for (const id of [event.correction.correctsEventId, event.correction.supersedesCorrectionEventId]) {
        if (id !== undefined) sources.push(this.eventJournal.event(id)!);
      }
    }
    const lots = planInventoryLotDefinitions(event, sources,
      /** Include earlier native publications without materializing their stock. */
      (identity) => this.currentLot(identity),
      /** Removed definitions retain their owner. */
      (identity) => this.readSegmentedMetadataRoot("lot", identity));
    /** Freeze only the changed graph facts returned by the shared traceability owner. */
    const traceability = event.traceabilityChanges.length === 0 ? undefined :
      await assertInventoryScopedTransformationAdmission({
        event,
        ...(input.placementGenealogyRole === undefined ? {} : { placementGenealogyRole: input.placementGenealogyRole }),
        reader: {
          placement: this.placementSegment,
          /** Effective facts include earlier native publications without materialization. */
          relation: (identity) => this.segmentedTraceabilityRelation(identity),
          /** Follow only retained paths capable of closing a proposed genealogy cycle. */
          outgoingGenealogy: (node) => this.segmentedOutgoingGenealogy(node),
        },
      });
    const transfer = this.planSegmentedTransfer(event);
    const embodiment = await this.planSegmentedStockEvent({
      /** Validate this already-stamped ordinary stock event. */
      event,
      /** Trial begins at the captured stock revision. */
      baseRevision,
      /** The complete operation publishes the receipt's next revision. */
      nextRevision: receipt.worldRevision,
      /** Keep the same accepted negative-balance policy. */
      deficitPolicy: input.deficitPolicy,
    });
    const segmentedPlan: InventorySegmentedOperationPlan = {
      /** Identify the retained native repair-plan format. */
      format: "inventoryonce-segmented-plan-v1",
      /** Catalogue commitment accepted from the current published head. */
      baseCatalogRoot: input.catalogRoot,
      /** Repair publishes this commitment, including an accepted initial catalogue. */
      catalogRoot: nextCatalogRoot,
      ...(input.initialCatalog === undefined ? {} : {
        /** Retain the exact initial catalogue accepted by the bootstrap path. */
        initialCatalog: input.initialCatalog,
      }),
      /** Last committed journal sequence before this plan's event. */
      baseRecordSequence,
      /** Repair preserves the stock-deficit policy used during admission. */
      deficitPolicy: input.deficitPolicy,
      /** Accepted lot masters publish with the stock facts that use them. */
      lots,
      /** Committed event carries baseRecordSequence plus one. */
      event,
      /** Replay returns the receipt reserved for this accepted head. */
      receipt,
      /** Derived placement changes stay atomic with embodied stock changes. */
      embodiment,
      ...(transfer === undefined ? {} : {
        /** Retain the lifecycle partition planned from the same stock event. */
        transfer,
      }),
      ...(traceability === undefined || traceability.length === 0 ? {} : {
        /** Publish the admitted genealogy relations with their producing event. */
        traceability,
      }),
    };
    const value: InventoryDurableOperation = {
      operationId: input.operationId, intentFingerprint: input.intentFingerprint,
      baseRevision, recordedAtEpochMs: input.recordedAtEpochMs,
      state: InventoryDurableOperationState.Applying, segmentedPlan, receipt, event,
      eventWritten: false, projectionWritten: false, reservationsWritten: false,
      countsWritten: false, receiptWritten: false, worldPublished: false,
    };
    this.storeOperation(input.operationId, { value });
    await this.fire(InventoryStorageWriteStage.Begin, "after", input.operationId);
    return true;
  }

  /** Resolve one effective relation from newly published facts or the canonical metadata base. */
  private segmentedTraceabilityRelation(identity: string): InventoryTraceabilityRelation | undefined {
    if (this.pendingTraceability.has(identity)) return this.pendingTraceability.get(identity);
    return inventorySparseRecordValue(this.world.projection.traceability.relations, identity);
  }

  /** Read genealogy posted under its fully qualified source, then resolve effective published rows. */
  private async segmentedOutgoingGenealogy(node: InventoryTraceabilityNodeRef): Promise<readonly InventoryTraceabilityRelation[]> {
    const nodeIdentity = inventoryTraceabilityNodeIdentity(node);
    const relations: InventoryTraceabilityRelation[] = [];
    /** Repeated assertions and invalidations of one edge need one current-row lookup. */
    const seen = new Set<string>();
    /** Advance through journal postings even when assertions collapse to one effective edge. */
    let afterRecordSequence: number | undefined;
    do {
      const page = await this.queryInventoryEventsByResourceKeys({
        resourceKeys: [inventoryOutgoingGenealogyEventKey(node)],
        ...(afterRecordSequence === undefined ? {} : { afterRecordSequence }), limit: 1_000,
      });
      for (const event of page.events) {
        // The envelope carries the final relation delta. Resolve its current row even
        // when a later correction invalidated the original assertion.
        for (const change of event.traceabilityChanges) {
          if (change.kind !== InventoryTraceabilityRelationKind.Genealogy ||
              inventoryTraceabilityNodeIdentity(change.from) !== nodeIdentity) continue;
          const identity = inventoryTraceabilityRelationIdentity(change.kind, change.from, change.to);
          if (seen.has(identity)) continue;
          seen.add(identity);
          const current = this.segmentedTraceabilityRelation(identity);
          if (current !== undefined) relations.push(current);
        }
      }
      afterRecordSequence = page.nextAfterRecordSequence;
    } while (afterRecordSequence !== undefined);
    return relations;
  }

  /** Validate selected stock, then freeze metadata and derived topology with the shared semantic owners. */
  private async planSegmentedStockEvent({
    event, baseRevision, nextRevision, deficitPolicy,
  }: PlanInventorySegmentedStockEventInput): Promise<InventorySegmentedEmbodimentPlan> {
    this.eventJournal.validateAppend(event);
    /** Touched exact rows and prior serial owners provide complete stock admission context. */
    const positions: InventoryStockPosition[] = [];
    /** Exact selected FIFO origins stay with the existing conserved stock owner. */
    const starts: Record<string, number> = {};
    /** Explicit absence after the stock trial must not fall through to the old row. */
    const selected = new Set<string>();
    /** Only serials touched by stock effects differ from the published serial index. */
    const changedSerials = new Set<string>();
    /** Include an affected row or a serial's current positive owner once. */
    const includePosition = (identity: string): void => {
      if (selected.has(identity)) return;
      selected.add(identity);
      const position = this.positionSegment.position(identity);
      if (position !== undefined) positions.push(position);
      const start = this.positionSegment.positiveLayerStart(identity);
      if (start !== undefined) starts[identity] = start;
    };
    for (const effect of event.stockEffects) {
      includePosition(inventoryStockPositionIdentity(effect.position));
      if (effect.position.serialId !== undefined) {
        changedSerials.add(inventorySerialIdentity(effect.position.itemId, effect.position.serialId));
        const owner = this.positionSegment.positivePositionBySerial(effect.position.itemId, effect.position.serialId);
        if (owner !== undefined) includePosition(inventoryStockPositionIdentity(owner.key));
      }
    }
    // Redating an unchanged positive layer can also leave the physical delta empty.
    for (const { position } of event.positiveLayerProvenanceOverrides ?? []) includePosition(inventoryStockPositionIdentity(position));
    // An edit can replace the digits of a row without moving stock.
    for (const { key } of event.historicalImpact?.restatedPositions ?? []) includePosition(inventoryStockPositionIdentity(key));
    const trial = createInMemoryInventorySegmentedPositionStore({ positions, positiveLayerStarts: starts, revision: baseRevision });
    trial.applyStockEffects({ expectedRevision: baseRevision, nextRevision, event, deficitPolicy,
      /** Conserved serial arrivals retain the same binding authority as canonical admission. */
      boundNodeId: (serialIdentity) => inventorySparseRecordValue(this.embodimentNodeIds, serialIdentity),
    });
    return planInventorySegmentedEmbodiment({
      event,
      reader: {
        /** Current metadata includes earlier native publications without materialization. */
        node: (nodeId) => inventorySparseRecordValue(this.placementNodeRows, nodeId),
        /** Removed assertions retain their original exact metadata owner. */
        rootEventId: (nodeId) => inventorySparseRecordValue(this.placementNodeRootEventIds, nodeId),
        /** Retired bindings remain reserved in the same exact serial index. */
        boundNodeId: (serial) => this.readSegmentedEmbodimentNodeId(serial),
        /** Read changed serials from validated final stock, and untouched ones from the captured segment. */
        finalPositivePosition: (serial) => changedSerials.has(inventorySerialIdentity(serial.itemId, serial.serialId))
          ? trial.positivePositionBySerial(serial.itemId, serial.serialId)
          : this.positionSegment.positivePositionBySerial(serial.itemId, serial.serialId),
        /** A depleted selected row is absent, not its predecessor from the live store. */
        finalPosition: (identity) => selected.has(identity) ? trial.position(identity) : this.positionSegment.position(identity),
        /** Occupancy checks read only exact direct signed cargo for potential retirement. */
        positionsByPlacement: (nodeId) => this.positionSegment.positionsByPlacement(nodeId),
        /** Load only selected direct edges and their ancestors. */
        parentNodeId: (nodeId) => this.placementSegment.parentNodeId(nodeId),
        /** Immediate children prevent retirement without traversing descendants. */
        childNodeIds: (nodeId) => this.placementSegment.childNodeIds(nodeId),
        /** Exact retained envelopes establish correction and retirement authority. */
        retainedEvent: (eventId) => this.eventJournal.event(eventId),
      },
    });
  }

  /** Freeze the existing lifecycle owner's one next row against exact pre-event physical stock. */
  private planSegmentedTransfer(event: InventoryCommittedEvent): InventoryTransfer | undefined {
    const lifecycle = event.transferLifecycle;
    if (lifecycle === undefined) return undefined;
    const current = createInventorySparseRecord<InventoryTransfer>();
    const transfer = this.readSegmentedTransfer(lifecycle.transferId);
    if (transfer !== undefined) setInventorySparseRecordValue(current, lifecycle.transferId, transfer);
    /** Lifecycle admission needs exactly the negative-effect source rows before stock changes. */
    const positions = createInventorySparseRecord<InventoryStockPosition>();
    for (const effect of event.stockEffects) {
      if (effect.measurementsDelta.primary.quantity.amountMinor >= 0) continue;
      const identity = inventoryStockPositionIdentity(effect.position);
      const position = this.positionSegment.position(identity);
      if (position !== undefined) setInventorySparseRecordValue(positions, identity, position);
    }
    return applyInventoryTransferLifecycleEvent(current, positions, event)[lifecycle.transferId];
  }

  /** Publish staged catalogue, stock, lot, graph and count facts together, retaining the plan until compaction finishes. */
  private async completeSegmentedOperation(stored: StoredInventoryOperation): Promise<InventoryOperationReceipt> {
    const { operationId, segmentedPlan: plan } = stored.value;
    if (plan === undefined) throw new Error("Applying indexed operation has no frozen repair plan.");
    assertInventoryOperationReadyToComplete(stored);
    await this.fire(InventoryStorageWriteStage.Complete, "before", operationId);
    if (!stored.value.worldPublished) {
      if (this.positionSegment.revision() !== stored.value.baseRevision ||
          this.eventJournal.lastRecordSequence() !== plan.baseRecordSequence) {
        throw new InventoryWorldRevisionConflictError(stored.value.baseRevision, this.positionSegment.revision());
      }
      if (this.catalogStore.root() !== plan.baseCatalogRoot) throw new Error("Indexed operation repair catalogue changed under its publication fence.");
      /** Build an explicitly configured genesis store before any stock component can become visible. */
      const initialCatalogStore = plan.initialCatalog === undefined ? undefined : new InMemoryInventoryKeyedCatalogStore({ snapshot: plan.initialCatalog, catalogRoot: plan.catalogRoot });
      /** Bootstrap reservation postings use the supplied catalogue before that store becomes visible. */
      const reservation = plan.reservationDelta?.operation.reservationAfter;
      const reservationDimensions = reservation === undefined || reservation.status !== InventoryReservationStatus.Active || reservation.allocations.length > 0
        ? [] : this.reservationQualifiedDimensionIds(reservation.itemRevisionId, initialCatalogStore ?? this.catalogStore);
      /** Validate frozen exact predecessors before any component becomes visible. */
      const publishPlacement = plan.event === undefined || plan.embodiment === undefined ? undefined :
        this.placementSegment.prepareChanges(plan.event.eventId, plan.embodiment.placementChanges);
      await this.fire(InventoryStorageWriteStage.PublishWorld, "before", operationId);
      if (plan.event === undefined) {
        this.positionSegment.applyDelta({ expectedRevision: stored.value.baseRevision, nextRevision: plan.receipt.worldRevision });
      } else {
        this.eventJournal.validateAppend(plan.event);
        this.positionSegment.applyStockEffects({
          expectedRevision: stored.value.baseRevision, nextRevision: plan.receipt.worldRevision,
          event: plan.event, deficitPolicy: plan.deficitPolicy,
          /** Repair publishes under the same retained binding fence as its validated trial. */
          boundNodeId: (serialIdentity) => inventorySparseRecordValue(this.embodimentNodeIds, serialIdentity),
        });
        this.eventJournal.append(plan.event);
      }
      publishPlacement?.();
      if (plan.embodiment !== undefined) this.publishSegmentedEmbodiment(plan.embodiment);
      if (plan.transfer !== undefined) {
        this.pendingTransfers.set(plan.transfer.transferId, plan.transfer);
        this.publishTransferRevisionDependency(plan.transfer);
      }
      if (plan.reservationDelta !== undefined) {
        this.publishReservationIndexDelta(plan.reservationDelta, reservationDimensions);
        this.pendingReservationDeltas.push(plan.reservationDelta);
      }
      if (plan.countDelta !== undefined) {
        this.publishCountIndexDelta(plan.countDelta);
        this.pendingCountDeltas.push(plan.countDelta);
      }
      for (const change of plan.lots ?? []) {
        const { identity, itemId } = change;
        this.pendingLots.set(identity, change);
        const ids = this.pendingLotIdentitiesByItem.get(itemId);
        if (ids === undefined) this.pendingLotIdentitiesByItem.set(itemId, new Set([identity]));
        else ids.add(identity);
      }
      for (const delta of plan.traceability ?? []) this.pendingTraceability.set(delta.identity, delta.relation);
      if (initialCatalogStore !== undefined) this.catalogStore = initialCatalogStore;
      if (plan.catalogDelta !== undefined) this.catalogStore.publish(plan.catalogDelta);
      this.storeOperation(operationId, { value: { ...stored.value, worldPublished: true } });
      await this.fire(InventoryStorageWriteStage.PublishWorld, "after", operationId);
    }
    await this.fire(InventoryStorageWriteStage.CompactOperation, "before", operationId);
    const { segmentedPlan: _completedPlan, ...retained } = this.requireStored(operationId).value;
    this.storeOperation(operationId, { value: { ...retained, state: InventoryDurableOperationState.Completed } });
    await this.fire(InventoryStorageWriteStage.CompactOperation, "after", operationId);
    await this.fire(InventoryStorageWriteStage.Complete, "after", operationId);
    return plan.receipt;
  }

  /** Publish one count and its revision membership without scanning other counts. */
  private publishCountIndexDelta(delta: InventoryCountBookDelta): void {
    const current = delta.count;
    this.countRows.set(current.countId, current);
    this.publishCountRevisionDependency(current);
    this.countOperations.set(delta.operation.operationId, delta.operation);
  }

  /** Atomically commit one simple non-embodied topology change or decline to the canonical coordinator. */
  async commitSegmentedPlacementChange(
    input: CommitInventorySegmentedPlacementInput
  ): Promise<CommitInventorySegmentedStockEventResult | undefined> {
    const run =
      /** Serialize one topology publication with stock, journal and canonical adapter mutations. */
      (): Promise<CommitInventorySegmentedStockEventResult | undefined> =>
        this.commitSegmentedPlacementChangeUnlocked(input);
    return this.runStorageMutationAtomically(run);
  }

  /** Commit eligible stock events under the shared publication fence without materializing the whole world. */
  async commitSegmentedStockEvent(
    input: CommitInventorySegmentedStockEventInput
  ): Promise<CommitInventorySegmentedStockEventResult | undefined> {
    if (inventoryStockEventNeedsStagedPublication(input.event)) {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        /** Retained plans finish through the same staged repair owner as counts and canonical operations. */
        let begun: boolean | undefined;
        try {
          begun = await this.runStorageMutationAtomically(
            /** Freeze touched stock, lot and graph facts under one mutation fence. */
            () => this.beginSegmentedStockOperation(input));
        } catch (error) {
          if (!(error instanceof InventoryApplyingOperationConflictError)) throw error;
          await resumeInventoryDurableOperation(this, error.applyingOperationId);
          continue;
        }
        if (begun === undefined) return undefined;
        const receipt = await resumeInventoryDurableOperation(this, input.operationId);
        const event = this.operations.get(input.operationId)?.value.event ?? this.eventJournal.eventByOperation(input.operationId);
        if (event === undefined) throw new Error("Inventory receipt references a missing stock event.");
        return { worldRevision: receipt.worldRevision, recordedAtEpochMs: receipt.recordedAtEpochMs, event, replayed: !begun };
      }
      throw new Error(`Inventory operation '${input.operationId}' could not freeze a current stock revision.`);
    }
    const commitOperation =
      /** Serialize one atomic segmented stock-event commit behind the adapter mutation fence. */
      (): Promise<CommitInventorySegmentedStockEventResult | undefined> =>
        this.commitSegmentedStockEventUnlocked(input);
    return this.runStorageMutationAtomically(commitOperation);
  }

  /** Query retained event history without materializing deferred canonical position state. */
  async queryInventoryEvents(
    input: InventoryEventQuery
  ): Promise<InventoryEventPage> {
    return this.eventJournal.queryEvents(input);
  }

  /** Query exact internal resource rows without materializing canonical current state. */
  async queryInventoryEventsByResourceKeys(
    input: InventorySegmentedEventResourceQuery
  ): Promise<InventorySegmentedResourceEventPage> {
    return this.eventJournal.queryEventsByResourceKeys(input);
  }

  /** Read one exact balance's movements without scanning other positions. */
  queryInventoryPositionHistory(input: InventoryPositionHistoryQuery): InventoryPositionHistoryPage {
    return this.eventJournal.queryPositionHistory(input);
  }

  /** Read the latest deeply immutable published world, materializing deferred segmented commits on demand. */
  async readWorld(): Promise<InventoryWorldState> {
    this.materializePendingSegmentedEvents();
    return this.world;
  }

  /** Read a detached immutable operation row without copying its retained plan again. */
  async readOperation(
    operationId: string,
    _capture?: InventoryOperationRead
  ): Promise<InventoryDurableOperation | undefined> {
    const stored = this.operations.get(operationId);
    if (stored?.value.event !== undefined) return stored.value;
    const event = this.eventJournal.eventByOperation(operationId);
    if (stored === undefined) return retainedInventoryOperation(event);
    return event === undefined
      ? stored.value
      : freezeInventoryOwnedValue({ ...stored.value, event });
  }

  /** Read one whole-migration manifest without exposing the stored object alias. */
  async readMigrationManifest(
    migrationId: string
  ): Promise<InventoryMigrationManifest | undefined> {
    const manifest = this.migrationManifests.get(migrationId);
    return manifest === undefined ? undefined : structuredClone(manifest);
  }

  /** Atomically freeze one complete migration batch or reject changed intent/base. */
  async beginMigrationManifest(
    input: BeginInventoryMigrationManifestInput
  ): Promise<BeginInventoryMigrationManifestResult> {
    /** Run this migration begin only after every earlier begin attempt has left the critical section. */
    const beginOperation = (): Promise<BeginInventoryMigrationManifestResult> =>
      this.beginMigrationManifestUnlocked(input);
    return this.runStorageMutationAtomically(beginOperation);
  }

  /** Perform one migration begin while the reference adapter's begin lock is held. */
  private async beginMigrationManifestUnlocked(
    input: BeginInventoryMigrationManifestInput
  ): Promise<BeginInventoryMigrationManifestResult> {
    this.materializePendingSegmentedEvents();
    validateBeginInventoryMigrationManifest(input);
    await this.fire(
      InventoryStorageWriteStage.MigrationBegin,
      "before",
      input.migrationId
    );
    const existing = this.migrationManifests.get(input.migrationId);
    if (existing !== undefined) {
      assertSameInventoryMigrationManifest(existing, input);
      await this.fire(
        InventoryStorageWriteStage.MigrationBegin,
        "after",
        input.migrationId
      );
      return { manifest: structuredClone(existing), created: false };
    }
    for (const manifest of this.applyingMigrationManifests.values()) {
      if (manifest.state === InventoryMigrationManifestState.Applying) {
        throw new Error(
          `Inventory migration '${manifest.migrationId}' already fences this target.`
        );
      }
    }
    for (const stored of this.applyingOperations.values()) {
      if (stored.value.state === InventoryDurableOperationState.Applying) {
        throw new InventoryApplyingOperationConflictError(
          stored.value.operationId
        );
      }
    }
    const currentRoot = inventoryWorldContentRoots(this.world).world;
    if (
      input.baseRevision !== this.world.revision ||
      input.baseWorldRoot !== currentRoot
    ) {
      throw new InventoryWorldRevisionConflictError(
        input.baseRevision,
        this.world.revision
      );
    }
    validateInventoryDurableMigrationPlanAgainstBase(this.world, input.plan);
    // Existing-manifest replay returned above; a new migration cannot adopt another operation's receipt.
    // Eventless publications are retained outside the world projection and own the same operation namespace.
    for (const operationId of input.operationIds) {
      if (this.operations.has(operationId) || this.eventJournal.eventByOperation(operationId) !== undefined) {
        throw new Error(`Inventory migration operation '${operationId}' is already retained.`);
      }
    }
    const manifest: InventoryMigrationManifest = {
      migrationId: input.migrationId,
      planDigest: input.planDigest,
      catalogRoot: input.plan.catalogRoot,
      catalogCommitment: input.plan.catalogCommitment,
      baseRevision: input.baseRevision,
      baseWorldRoot: input.baseWorldRoot,
      operationIds: [...input.operationIds],
      sourceDispositions: structuredClone(input.sourceDispositions),
      plan: structuredClone(input.plan),
      worldWritten: false,
      worldPublished: false,
      state: InventoryMigrationManifestState.Applying,
    };
    this.storeMigrationManifest(input.migrationId, manifest);
    await this.fire(
      InventoryStorageWriteStage.MigrationBegin,
      "after",
      input.migrationId
    );
    return { manifest: structuredClone(manifest), created: true };
  }

  /** Stage one frozen migration batch while keeping the public world unchanged. */
  async writeMigrationWorld(
    migrationId: string
  ): Promise<InventoryMigrationManifest> {
    /** Serialize migration staging so concurrent retries cannot lose progress. */
    const storageMutation = (): Promise<InventoryMigrationManifest> =>
      this.writeMigrationWorldUnlocked(migrationId);
    return this.runStorageMutationAtomically(storageMutation);
  }

  /** Perform `writeMigrationWorld` while the reference adapter mutation lock is held. */
  private async writeMigrationWorldUnlocked(
    migrationId: string
  ): Promise<InventoryMigrationManifest> {
    const manifest = this.requireMigrationManifest(migrationId);
    if (manifest.state === InventoryMigrationManifestState.Completed)
      return structuredClone(manifest);
    if (manifest.state === InventoryMigrationManifestState.Aborted) {
      throw new Error("Aborted inventory migration cannot be staged.");
    }
    if (manifest.worldWritten) return structuredClone(manifest);
    if (manifest.plan === undefined) {
      throw new Error(
        "Applying inventory migration lost its complete repair plan."
      );
    }
    await this.fire(
      InventoryStorageWriteStage.MigrationWorld,
      "before",
      migrationId
    );
    const staged: InventoryMigrationManifest = {
      ...manifest,
      worldWritten: true,
    };
    this.storeMigrationManifest(migrationId, staged);
    await this.fire(
      InventoryStorageWriteStage.MigrationWorld,
      "after",
      migrationId
    );
    return structuredClone(staged);
  }

  /** Publish one staged migration batch, then compact its manifest as a repairable write. */
  async completeMigrationManifest(
    migrationId: string
  ): Promise<InventoryMigrationManifest> {
    /** Serialize migration publication/compaction under one adapter mutation. */
    const storageMutation = (): Promise<InventoryMigrationManifest> =>
      this.completeMigrationManifestUnlocked(migrationId);
    return this.runStorageMutationAtomically(storageMutation);
  }

  /** Perform `completeMigrationManifest` while the reference adapter mutation lock is held. */
  private async completeMigrationManifestUnlocked(
    migrationId: string
  ): Promise<InventoryMigrationManifest> {
    const manifest = this.requireMigrationManifest(migrationId);
    if (manifest.state === InventoryMigrationManifestState.Completed) {
      assertPublishedInventoryMigrationTarget(manifest);
      return structuredClone(manifest);
    }
    if (manifest.state === InventoryMigrationManifestState.Aborted) {
      throw new Error("Aborted inventory migration cannot complete.");
    }
    if (!manifest.worldWritten || manifest.plan === undefined) {
      throw new Error(
        "Migration manifest cannot complete before its full batch is staged."
      );
    }
    await this.fire(
      InventoryStorageWriteStage.MigrationComplete,
      "before",
      migrationId
    );
    if (!manifest.worldPublished) {
      await this.fire(
        InventoryStorageWriteStage.MigrationPublishWorld,
        "before",
        migrationId
      );
      const nextWorld = validateInventoryDurableMigrationPlanAgainstBase(
        this.world,
        manifest.plan
      );
      const published: InventoryMigrationManifest = {
        ...manifest,
        worldPublished: true,
        targetWorldRoot: inventoryWorldContentRoots(nextWorld).world,
        targetWorldRevision: nextWorld.revision,
      };
      const publishedWorld = freezeInventoryOwnedValue(nextWorld);
      this.world = publishedWorld;
      this.refreshPlacementMetadata(publishedWorld);
      if (this.catalogStore.root() !== publishedWorld.catalogCommitment) this.catalogStore = new InMemoryInventoryKeyedCatalogStore({ snapshot: publishedWorld.catalog, catalogRoot: publishedWorld.catalogCommitment });
      this.positionSegment = createInMemoryInventorySegmentedPositionStore({
        positions: Object.values(publishedWorld.projection.positions),
        positiveLayerStarts: publishedWorld.projection.positiveLayerStartedAtEpochMsByPositionId,
        revision: publishedWorld.revision,
      });
      this.eventJournal = createInMemoryInventorySegmentedEventJournal({
        events: Object.values(publishedWorld.projection.events),
      });
      this.placementSegment = createInMemoryInventorySegmentedPlacementStore({
        placement: publishedWorld.projection.placement,
        revision: publishedWorld.revision,
      });
      this.placementReader = inventoryReadonlyPlacementReader(this.placementSegment);
      this.reservationIndex = new InMemoryInventoryReservationIndex(publishedWorld.reservations,
        /** The explicit adopted snapshot already installed its complete catalogue store. */
        (revisionId) => this.reservationQualifiedDimensionIds(revisionId));
      this.refreshReservationRows(publishedWorld);
      this.refreshOpenCountScopes(publishedWorld);
      this.refreshTransferRevisionDependencies(publishedWorld);
      this.storeMigrationManifest(migrationId, published);
      await this.fire(
        InventoryStorageWriteStage.MigrationPublishWorld,
        "after",
        migrationId
      );
    } else {
      const publishedWorldRoot = inventoryWorldContentRoots(this.world).world;
      if (
        publishedWorldRoot !== manifest.plan.nextRoots.world ||
        manifest.targetWorldRoot !== publishedWorldRoot ||
        manifest.targetWorldRevision !== this.world.revision
      ) {
        throw new Error(
          "Published migration world no longer matches its applying batch plan."
        );
      }
    }
    await this.fire(
      InventoryStorageWriteStage.MigrationCompactManifest,
      "before",
      migrationId
    );
    const latestManifest = this.requireMigrationManifest(migrationId);
    assertPublishedInventoryMigrationTarget(latestManifest);
    const { plan: completedPlan, ...manifestWithoutPlan } = latestManifest;
    if (completedPlan === undefined) {
      throw new Error(
        "Applying inventory migration lost its complete repair plan."
      );
    }
    const completed: InventoryMigrationManifest = {
      ...manifestWithoutPlan,
      state: InventoryMigrationManifestState.Completed,
    };
    this.storeMigrationManifest(migrationId, completed);
    await this.fire(
      InventoryStorageWriteStage.MigrationCompactManifest,
      "after",
      migrationId
    );
    await this.fire(
      InventoryStorageWriteStage.MigrationComplete,
      "after",
      migrationId
    );
    return structuredClone(completed);
  }

  /** Abort one unpublished migration batch and discard its full repair plan. */
  async abortMigrationManifest(
    migrationId: string
  ): Promise<InventoryMigrationManifest> {
    /** Serialize migration abort against concurrent publish/repair. */
    const storageMutation = (): Promise<InventoryMigrationManifest> =>
      this.abortMigrationManifestUnlocked(migrationId);
    return this.runStorageMutationAtomically(storageMutation);
  }

  /** Perform `abortMigrationManifest` while the reference adapter mutation lock is held. */
  private async abortMigrationManifestUnlocked(
    migrationId: string
  ): Promise<InventoryMigrationManifest> {
    const manifest = this.requireMigrationManifest(migrationId);
    if (manifest.state === InventoryMigrationManifestState.Completed) {
      throw new Error("Completed inventory migration cannot be aborted.");
    }
    if (manifest.state === InventoryMigrationManifestState.Aborted)
      return structuredClone(manifest);
    if (manifest.worldPublished) {
      throw new Error(
        "Published inventory migration cannot be aborted; finish manifest compaction."
      );
    }
    const { plan: abortedPlan, ...manifestWithoutPlan } = manifest;
    if (abortedPlan === undefined) {
      throw new Error(
        "Applying inventory migration lost its complete repair plan."
      );
    }
    await this.fire(
      InventoryStorageWriteStage.MigrationClaimAbort,
      "before",
      migrationId
    );
    const aborted: InventoryMigrationManifest = {
      ...manifestWithoutPlan,
      state: InventoryMigrationManifestState.Aborted,
    };
    this.storeMigrationManifest(migrationId, aborted);
    await this.fire(
      InventoryStorageWriteStage.MigrationClaimAbort,
      "after",
      migrationId
    );
    await this.fire(
      InventoryStorageWriteStage.MigrationAbort,
      "before",
      migrationId
    );
    await this.fire(
      InventoryStorageWriteStage.MigrationAbort,
      "after",
      migrationId
    );
    return structuredClone(aborted);
  }

  /** List applying rows in stable operation-id order for a generic repair worker. */
  async listApplyingOperations({
    limit,
  }: ListApplyingInventoryOperationsInput): Promise<
    readonly InventoryDurableOperation[]
  > {
    assertPositiveSafeInteger(limit, "applying operation list limit");
    const rows: InventoryDurableOperation[] = [];
    for (const stored of this.applyingOperations.values()) {
      if (stored.value.state === InventoryDurableOperationState.Applying) {
        rows.push(stored.value);
      }
    }
    rows.sort(compareDurableOperationId);
    return rows.slice(0, limit);
  }

  /** List applying migration batches in stable migration-id order. */
  async listApplyingMigrationManifests({
    limit,
  }: ListApplyingInventoryOperationsInput): Promise<
    readonly InventoryMigrationManifest[]
  > {
    assertPositiveSafeInteger(limit, "applying migration list limit");
    const manifests: InventoryMigrationManifest[] = [];
    for (const manifest of this.applyingMigrationManifests.values()) {
      if (manifest.state === InventoryMigrationManifestState.Applying) {
        manifests.push(structuredClone(manifest));
      }
    }
    manifests.sort(compareMigrationManifestId);
    return manifests.slice(0, limit);
  }

  /** Freeze one compact next-world manifest before any component write. */
  async begin(
    input: BeginInventoryDurableOperationInput
  ): Promise<BeginInventoryDurableOperationResult> {
    /** Run this operation begin only after every earlier begin attempt has left the critical section. */
    const beginOperation = (): Promise<BeginInventoryDurableOperationResult> =>
      this.beginUnlocked(input);
    return this.runStorageMutationAtomically(beginOperation);
  }

  /** Perform one normal operation begin while the reference adapter's begin lock is held. */
  private async beginUnlocked(
    input: BeginInventoryDurableOperationInput
  ): Promise<BeginInventoryDurableOperationResult> {
    this.materializePendingSegmentedEvents();
    validateBeginInventoryOperation(input);
    await this.fire(
      InventoryStorageWriteStage.Begin,
      "before",
      input.operationId
    );
    const existing = this.operations.get(input.operationId);
    /** Only a missing durable row needs the current kernel fact for identity admission. */
    const retainedEvent = existing === undefined ? this.eventJournal.eventByOperation(input.operationId) : undefined;
    const existingOperation = existing?.value ?? retainedInventoryOperation(retainedEvent);
    if (existingOperation !== undefined) {
      assertSameInventoryOperationIntent(
        existingOperation,
        input.intentFingerprint
      );
      await this.fire(
        InventoryStorageWriteStage.Begin,
        "after",
        input.operationId
      );
      return { operation: existingOperation, created: false };
    }
    assertInventoryEventlessOperationHasNoKernelFact(input.plan.event, retainedEvent);
    for (const stored of this.applyingOperations.values()) {
      if (stored.value.state === InventoryDurableOperationState.Applying) {
        throw new InventoryApplyingOperationConflictError(
          stored.value.operationId
        );
      }
    }
    if (input.baseRevision !== this.world.revision) {
      throw new InventoryWorldRevisionConflictError(
        input.baseRevision,
        this.world.revision
      );
    }
    this.assertNoApplyingMigrationFence();
    const validatedNextWorld = freezeInventoryOwnedValue(
      validateInventoryDurablePlanAgainstBase(this.world, input.plan)
    );
    const validatedRoots = inventoryWorldContentRoots(validatedNextWorld);
    if (!inventoryWorldContentRootsEqual(validatedRoots, input.plan.nextRoots)) {
      throw new Error(
        "Frozen validated inventory world roots changed during cache admission."
      );
    }
    const value: InventoryDurableOperation = {
      operationId: input.operationId,
      intentFingerprint: input.intentFingerprint,
      baseRevision: input.baseRevision,
      recordedAtEpochMs: input.recordedAtEpochMs,
      state: InventoryDurableOperationState.Applying,
      plan: input.plan,
      receipt: input.plan.receipt,
      ...(input.plan.event === undefined
        ? {}
        : { event: input.plan.event }),
      eventWritten: input.plan.event === undefined,
      projectionWritten: input.plan.event === undefined,
      reservationsWritten: false,
      countsWritten: false,
      receiptWritten: false,
      worldPublished: false,
    };
    const retained = this.storeOperation(input.operationId, { value, validatedNextWorld });
    await this.fire(
      InventoryStorageWriteStage.Begin,
      "after",
      input.operationId
    );
    return { operation: retained, created: true };
  }

  /** Stage the optional immutable event from the frozen plan exactly once. */
  async writeEvent(operationId: string): Promise<InventoryDurableOperation> {
    /** Serialize event-stage progress so flags cannot overwrite each other. */
    const storageMutation = (): Promise<InventoryDurableOperation> =>
      this.writeEventUnlocked(operationId);
    return this.runStorageMutationAtomically(storageMutation);
  }

  /** Perform `writeEvent` while the reference adapter mutation lock is held. */
  private async writeEventUnlocked(
    operationId: string
  ): Promise<InventoryDurableOperation> {
    const stored = this.requireWritableOperation(operationId);
    if (stored.value.eventWritten) return stored.value;
    const plan = requireInventoryOperationRepairPlan(stored.value);
    if (plan.event === undefined) {
      throw new Error("Inventory operation plan has no event to write.");
    }
    await this.fire(InventoryStorageWriteStage.Event, "before", operationId);
    const value = { ...stored.value, eventWritten: true };
    const retained = this.storeOperation(operationId, { ...stored, value });
    await this.fire(InventoryStorageWriteStage.Event, "after", operationId);
    return retained;
  }

  /** Stage the optional event-derived projection delta from the frozen plan. */
  async writeProjection(
    operationId: string
  ): Promise<InventoryDurableOperation> {
    /** Serialize projection-stage progress so flags cannot overwrite each other. */
    const storageMutation = (): Promise<InventoryDurableOperation> =>
      this.writeProjectionUnlocked(operationId);
    return this.runStorageMutationAtomically(storageMutation);
  }

  /** Perform `writeProjection` while the reference adapter mutation lock is held. */
  private async writeProjectionUnlocked(
    operationId: string
  ): Promise<InventoryDurableOperation> {
    const stored = this.requireWritableOperation(operationId);
    if (stored.value.projectionWritten) return stored.value;
    const plan = requireInventoryOperationRepairPlan(stored.value);
    if (plan.event === undefined) {
      throw new Error(
        "Inventory operation without an event has no projection write."
      );
    }
    await this.fire(
      InventoryStorageWriteStage.Projection,
      "before",
      operationId
    );
    const value = { ...stored.value, projectionWritten: true };
    const retained = this.storeOperation(operationId, { ...stored, value });
    await this.fire(
      InventoryStorageWriteStage.Projection,
      "after",
      operationId
    );
    return retained;
  }

  /** Stage the compact reservation lifecycle delta from the frozen plan. */
  async writeReservations(
    operationId: string
  ): Promise<InventoryDurableOperation> {
    /** Serialize reservation-stage progress so flags cannot overwrite each other. */
    const storageMutation = (): Promise<InventoryDurableOperation> =>
      this.writeReservationsUnlocked(operationId);
    return this.runStorageMutationAtomically(storageMutation);
  }

  /** Perform `writeReservations` while the reference adapter mutation lock is held. */
  private async writeReservationsUnlocked(
    operationId: string
  ): Promise<InventoryDurableOperation> {
    const stored = this.requireWritableOperation(operationId);
    if (stored.value.reservationsWritten) return stored.value;
    requireInventoryOperationRepairPlan(stored.value);
    await this.fire(
      InventoryStorageWriteStage.Reservations,
      "before",
      operationId
    );
    const value = { ...stored.value, reservationsWritten: true };
    const retained = this.storeOperation(operationId, { ...stored, value });
    await this.fire(
      InventoryStorageWriteStage.Reservations,
      "after",
      operationId
    );
    return retained;
  }

  /** Stage the compact count lifecycle delta from the frozen plan. */
  async writeCounts(operationId: string): Promise<InventoryDurableOperation> {
    /** Serialize count-stage progress so flags cannot overwrite each other. */
    const storageMutation = (): Promise<InventoryDurableOperation> =>
      this.writeCountsUnlocked(operationId);
    return this.runStorageMutationAtomically(storageMutation);
  }

  /** Perform `writeCounts` while the reference adapter mutation lock is held. */
  private async writeCountsUnlocked(
    operationId: string
  ): Promise<InventoryDurableOperation> {
    const stored = this.requireWritableOperation(operationId);
    if (stored.value.countsWritten) return stored.value;
    requireInventoryOperationRepairPlan(stored.value);
    await this.fire(InventoryStorageWriteStage.Counts, "before", operationId);
    const value = { ...stored.value, countsWritten: true };
    const retained = this.storeOperation(operationId, { ...stored, value });
    await this.fire(InventoryStorageWriteStage.Counts, "after", operationId);
    return retained;
  }

  /** Stage the final replay receipt from the frozen plan. */
  async writeReceipt(operationId: string): Promise<InventoryDurableOperation> {
    /** Serialize receipt-stage progress so flags cannot overwrite each other. */
    const storageMutation = (): Promise<InventoryDurableOperation> =>
      this.writeReceiptUnlocked(operationId);
    return this.runStorageMutationAtomically(storageMutation);
  }

  /** Perform `writeReceipt` while the reference adapter mutation lock is held. */
  private async writeReceiptUnlocked(
    operationId: string
  ): Promise<InventoryDurableOperation> {
    const stored = this.requireWritableOperation(operationId);
    if (stored.value.receiptWritten) return stored.value;
    requireInventoryOperationRepairPlan(stored.value);
    await this.fire(InventoryStorageWriteStage.Receipt, "before", operationId);
    const value = { ...stored.value, receiptWritten: true };
    const retained = this.storeOperation(operationId, { ...stored, value });
    await this.fire(InventoryStorageWriteStage.Receipt, "after", operationId);
    return retained;
  }

  /** Publish the staged compact plan, then compact its applying row as two repairable writes. */
  async complete(operationId: string): Promise<InventoryOperationReceipt> {
    /** Serialize world publication/compaction so exact concurrent retries converge. */
    const storageMutation = (): Promise<InventoryOperationReceipt> =>
      this.completeUnlocked(operationId);
    return this.runStorageMutationAtomically(storageMutation);
  }

  /** Perform `complete` while the reference adapter mutation lock is held. */
  private async completeUnlocked(
    operationId: string
  ): Promise<InventoryOperationReceipt> {
    const stored = this.operations.get(operationId);
    if (stored === undefined) {
      // A reopened world can retain the completed operation only in its event journal.
      const completed = retainedInventoryOperation(this.eventJournal.eventByOperation(operationId));
      if (completed === undefined) throw new Error("Unknown inventory durable operation.");
      return completed.receipt;
    }
    if (stored.value.state === InventoryDurableOperationState.Completed) {
      return stored.value.receipt;
    }
    if (stored.value.state === InventoryDurableOperationState.Aborted) {
      throw new Error("Aborted inventory operation cannot complete.");
    }
    if (stored.value.segmentedPlan !== undefined) return this.completeSegmentedOperation(stored);
    assertInventoryOperationReadyToComplete(stored);
    const plan = requireApplyingInventoryOperationPlan(stored.value);
    await this.fire(InventoryStorageWriteStage.Complete, "before", operationId);
    if (!stored.value.worldPublished) {
      await this.fire(
        InventoryStorageWriteStage.PublishWorld,
        "before",
        operationId
      );
      const nextWorld =
        stored.validatedNextWorld ??
        validateInventoryDurablePlanAgainstBase(this.world, plan);
      const publishedValue: InventoryDurableOperation = {
        ...stored.value,
        worldPublished: true,
      };
      const appendEvent =
        plan.event !== undefined &&
        this.eventJournal.eventByOperation(plan.event.operationId) === undefined
          ? plan.event
          : undefined;
      if (appendEvent !== undefined) {
        this.eventJournal.validateAppend(appendEvent);
      }
      const publishedWorld = freezeInventoryOwnedValue(nextWorld);
      const baseWorld = this.world;
      this.publishPositionSegment(publishedWorld, plan.event);
      if (
        publishedWorld.projection.placement !== this.world.projection.placement
      ) {
        this.placementSegment = createInMemoryInventorySegmentedPlacementStore({
          placement: publishedWorld.projection.placement,
          revision: publishedWorld.revision,
        });
        this.placementReader = inventoryReadonlyPlacementReader(this.placementSegment);
      }
      if (appendEvent !== undefined) {
        this.eventJournal.append(appendEvent);
      }
      this.world = publishedWorld;
      this.refreshPlacementMetadata(publishedWorld, baseWorld);
      if (this.catalogStore.root() !== publishedWorld.catalogCommitment) this.catalogStore = new InMemoryInventoryKeyedCatalogStore({ snapshot: publishedWorld.catalog, catalogRoot: publishedWorld.catalogCommitment });
      const publishedReservation = plan.reservationDelta === undefined ? undefined :
        inventorySparseRecordValue(publishedWorld.reservations.operations, plan.reservationDelta.operation.operationId);
      if (publishedReservation !== undefined) {
        // Retain the published immutable evidence, not the applying plan's staged copy.
        this.publishReservationIndexDelta({ reservation: publishedReservation.reservationAfter, operation: publishedReservation });
      }
      // Canonical and native publication share the same touched-row index updates.
      if (plan.countDelta !== undefined) {
        this.publishCountIndexDelta(plan.countDelta);
      }
      const transferId = plan.event?.transferLifecycle?.transferId;
      const publishedTransfer = transferId === undefined ? undefined :
        inventorySparseRecordValue(publishedWorld.projection.transfers, transferId);
      if (publishedTransfer !== undefined) this.publishTransferRevisionDependency(publishedTransfer);
      this.storeOperation(operationId, { value: publishedValue });
      await this.fire(
        InventoryStorageWriteStage.PublishWorld,
        "after",
        operationId
      );
    } else if (
      inventoryWorldContentRoots(this.world).world !== plan.nextRoots.world
    ) {
      throw new Error(
        "Published inventory world no longer matches its applying compact plan."
      );
    }
    await this.fire(
      InventoryStorageWriteStage.CompactOperation,
      "before",
      operationId
    );
    const latestStored = this.requireStored(operationId);
    const { plan: completedPlan, ...operationWithoutFullPlan } =
      latestStored.value;
    if (completedPlan === undefined) {
      throw new Error("Applying inventory operation lost its complete plan.");
    }
    const value: InventoryDurableOperation = {
      ...operationWithoutFullPlan,
      state: InventoryDurableOperationState.Completed,
    };
    // Completed retry evidence stays small; the published world now owns the only full snapshots.
    this.storeOperation(operationId, { value });
    await this.fire(
      InventoryStorageWriteStage.CompactOperation,
      "after",
      operationId
    );
    await this.fire(InventoryStorageWriteStage.Complete, "after", operationId);
    return plan.receipt;
  }

  /** Publish only event-touched stock rows into the indexed hot-state position segment. */
  private publishPositionSegment(
    nextWorld: InventoryWorldState,
    event: InventoryCommittedEvent | undefined
  ): void {
    const touchedPositionIds = new Set<string>();
    for (const effect of event?.stockEffects ?? []) {
      touchedPositionIds.add(inventoryStockPositionIdentity(effect.position));
    }
    for (const row of event?.historicalImpact?.restatedPositions ?? [])
      touchedPositionIds.add(inventoryStockPositionIdentity(row.key));
    for (const override of event?.positiveLayerProvenanceOverrides ?? []) {
      touchedPositionIds.add(inventoryStockPositionIdentity(override.position));
    }
    const positiveLayerStarts = new Map<string, number>();
    const removePositionIds: string[] = [];
    const upsertPositions = [];
    for (const positionId of touchedPositionIds) {
      const start = nextWorld.projection.positiveLayerStartedAtEpochMsByPositionId[positionId];
      if (start !== undefined) positiveLayerStarts.set(positionId, start);
      const position = nextWorld.projection.positions[positionId];
      if (position === undefined) {
        if (this.positionSegment.position(positionId) !== undefined) {
          removePositionIds.push(positionId);
        }
      } else {
        upsertPositions.push(position);
      }
    }
    this.positionSegment.applyDelta({
      expectedRevision: this.positionSegment.revision(),
      nextRevision: nextWorld.revision,
      positiveLayerStarts,
      ...(removePositionIds.length === 0 ? {} : { removePositionIds }),
      ...(upsertPositions.length === 0 ? {} : { upsertPositions }),
    });
  }

  /** Recover either native publication route from its retained operation or event without reading the world. */
  private replaySegmentedOperation(
    operationId: string,
    intentFingerprint: string,
  ): CommitInventorySegmentedStockEventResult | null | undefined {
    const stored = this.operations.get(operationId)?.value;
    /** Only journal-only receipts require the event before their intent/state can be resolved. */
    const retainedEvent = stored === undefined ? this.eventJournal.eventByOperation(operationId) : undefined;
    const operation = stored ?? retainedInventoryOperation(retainedEvent);
    // A kernel-projected journal may contain a fact without an originating durable receipt.
    if (operation === undefined) return retainedEvent === undefined ? undefined : null;
    assertSameInventoryOperationIntent(operation, intentFingerprint);
    if (operation.state !== InventoryDurableOperationState.Completed) return null;
    /** A compact operation can leave the immutable event in the journal alone. */
    const event = stored === undefined ? retainedEvent : stored.event ?? this.eventJournal.eventByOperation(operationId);
    if (event === undefined) return null;
    return {
      worldRevision: operation.receipt.worldRevision,
      recordedAtEpochMs: operation.recordedAtEpochMs,
      event,
      replayed: true,
    };
  }

  /** Commit an existing, non-embodied placement-node parent change as one indexed event. */
  private async commitSegmentedPlacementChangeUnlocked(
    input: CommitInventorySegmentedPlacementInput
  ): Promise<CommitInventorySegmentedStockEventResult | undefined> {
    if (
      input.operationId.trim().length === 0 ||
      input.intentFingerprint.trim().length === 0
    ) {
      throw new Error("Segmented placement operation identity and intent are required.");
    }
    assertInventoryEpochMilliseconds(
      input.recordedAtEpochMs,
      "segmented placement recordedAtEpochMs"
    );
    assertInventoryEpochMilliseconds(
      input.occurredAtEpochMs,
      "segmented placement occurredAtEpochMs"
    );
    const replay = this.replaySegmentedOperation(input.operationId, input.intentFingerprint);
    if (replay !== undefined) return replay ?? undefined;
    // The occurrence time is checked against the clock only for a new publication.
    if (input.occurredAtEpochMs > input.recordedAtEpochMs) {
      throw new Error(
        "placement topology change cannot occur after its durable record time."
      );
    }
    for (const stored of this.applyingOperations.values()) {
      if (stored.value.state === InventoryDurableOperationState.Applying) {
        throw new InventoryApplyingOperationConflictError(stored.value.operationId);
      }
    }
    if (this.failpoint !== undefined || this.applyingMigrationManifests.size !== 0) return undefined;
    if (input.expectedWorldRevision !== undefined && input.expectedWorldRevision !== this.positionSegment.revision())
      return undefined;

    // A pure parent move leaves stock identities and count rows unchanged. Counts that
    // depend on changing ancestry still reconstruct the retained topology at observation time.
    const sourceNode = inventorySparseRecordValue(
      this.placementNodeRows,
      input.nodeId
    );
    if (
      sourceNode === undefined ||
      sourceNode.retiredByEventId !== undefined ||
      sourceNode.definition.embodiedBy !== undefined
    ) {
      return undefined;
    }
    const destinationNode =
      input.toParentNodeId === undefined
        ? undefined
        : inventorySparseRecordValue(
            this.placementNodeRows,
            input.toParentNodeId
          );
    if (
      input.toParentNodeId !== undefined &&
      (destinationNode === undefined ||
        destinationNode.retiredByEventId !== undefined ||
        destinationNode.definition.acceptsPlacement !== true)
    ) {
      return undefined;
    }

    if (input.catalogRoot !== this.catalogStore.root()) return undefined;
    const suppliedCatalog = await this.segmentedEventCatalog({ catalogRoot: input.catalogRoot });

    const originalParent = this.placementSegment.parentNodeId(input.nodeId);
    if (input.expectedParent !== undefined) {
      const expectedParentNodeId =
        input.expectedParent === null ? undefined : input.expectedParent;
      if (originalParent !== expectedParentNodeId) {
        throw new Error(
          `Placement node '${input.nodeId}' expected parent '${expectedParentNodeId ?? "<unplaced>"}', not '${originalParent ?? "<unplaced>"}'.`
        );
      }
    }
    if (originalParent === input.toParentNodeId) {
      throw new Error(
        input.toParentNodeId === undefined
          ? `Placement node '${input.nodeId}' is already unplaced.`
          : `Placement node '${input.nodeId}' is already directly in '${input.toParentNodeId}'.`
      );
    }

    const normalizedEvent = createInventoryPlacementEvent({
      catalog: suppliedCatalog,
      operationId: input.operationId,
      occurredAtEpochMs: input.occurredAtEpochMs,
      nodeId: input.nodeId,
      ...(originalParent === undefined
        ? {}
        : { fromParentNodeId: originalParent }),
      ...(input.toParentNodeId === undefined
        ? {}
        : { toParentNodeId: input.toParentNodeId }),
      ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
      ...(input.sourcePartyId === undefined
        ? {}
        : { sourcePartyId: input.sourcePartyId }),
      ...(input.destinationPartyId === undefined
        ? {}
        : { destinationPartyId: input.destinationPartyId }),
      ...(input.sourceReference === undefined
        ? {}
        : { sourceReference: input.sourceReference }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    });
    const baseRevision = this.positionSegment.revision();
    // Admit the stock generation before changing the independently versioned placement edge.
    if (!Number.isSafeInteger(baseRevision + 1)) {
      throw new Error("Inventory segmented nextRevision must be a safe integer.");
    }
    const receipt: InventoryOperationReceipt = {
      operationId: input.operationId,
      recordedAtEpochMs: input.recordedAtEpochMs,
      worldRevision: baseRevision + 1,
      eventId: normalizedEvent.eventId,
    };
    const event = commitInventoryEvent(
      stampInventoryOperationReplay(normalizedEvent, input.intentFingerprint, receipt),
      input.recordedAtEpochMs,
      this.eventJournal.lastRecordSequence() + 1
    );
    const earlierEvent = this.eventJournal.event(event.eventId);
    if (earlierEvent !== undefined) {
      throw new Error(
        "Inventory eventId already exists under another operationId."
      );
    }

    this.eventJournal.validateAppend(event);
    const placementRevision = this.placementSegment.revision();
    await this.fire(
      InventoryStorageWriteStage.PublishWorld,
      "before",
      input.operationId
    );
    this.placementSegment.applyChange({
      expectedRevision: placementRevision,
      nextRevision: placementRevision + 1,
      eventId: event.eventId,
      nodeId: input.nodeId,
      ...(originalParent === undefined
        ? {}
        : { fromParentNodeId: originalParent }),
      ...(input.toParentNodeId === undefined
        ? {}
        : { toParentNodeId: input.toParentNodeId, targetAcceptsPlacement: true }),
    });
    // The world revision advances even though no exact stock rows changed.
    this.positionSegment.applyDelta({
      expectedRevision: baseRevision,
      nextRevision: baseRevision + 1,
    });
    this.eventJournal.append(event);
    const value: InventoryDurableOperation = {
      operationId: input.operationId,
      intentFingerprint: input.intentFingerprint,
      baseRevision,
      recordedAtEpochMs: input.recordedAtEpochMs,
      state: InventoryDurableOperationState.Completed,
      receipt,
      eventWritten: true,
      projectionWritten: true,
      reservationsWritten: true,
      countsWritten: true,
      receiptWritten: true,
      worldPublished: true,
    };
    this.storeOperation(input.operationId, { value });
    await this.fire(
      InventoryStorageWriteStage.PublishWorld,
      "after",
      input.operationId
    );
    return {
      worldRevision: receipt.worldRevision,
      recordedAtEpochMs: input.recordedAtEpochMs,
      event,
      replayed: false,
    };
  }

  /** Perform one atomic segmented stock write while the reference adapter mutation lock is held. */
  private async commitSegmentedStockEventUnlocked(
    input: CommitInventorySegmentedStockEventInput
  ): Promise<CommitInventorySegmentedStockEventResult | undefined> {
    if (input.operationId.trim().length === 0) {
      throw new Error("Inventory operationId must not be empty.");
    }
    if (input.intentFingerprint.trim().length === 0) {
      throw new Error("Inventory operation intent fingerprint must not be empty.");
    }
    assertInventoryEpochMilliseconds(
      input.recordedAtEpochMs,
      "inventory segmented stock event recordedAtEpochMs"
    );
    if (
      input.expectedWorldRevision !== undefined &&
      (!Number.isSafeInteger(input.expectedWorldRevision) ||
        input.expectedWorldRevision < 0)
    ) {
      throw new Error(
        "Segmented stock event expectedWorldRevision must be a non-negative safe integer."
      );
    }
    if (
      input.expectedRecordSequence !== undefined &&
      (!Number.isSafeInteger(input.expectedRecordSequence) ||
        input.expectedRecordSequence < 0)
    ) {
      throw new Error(
        "Segmented stock event expectedRecordSequence must be a non-negative safe integer."
      );
    }

    const replay = this.replaySegmentedOperation(input.operationId, input.intentFingerprint);
    if (replay !== undefined) return replay ?? undefined;
    for (const stored of this.applyingOperations.values()) {
      if (stored.value.state === InventoryDurableOperationState.Applying) {
        // Historical callers use the canonical owner to resume the peer and rebuild at its new head.
        if (input.event.kind === InventoryEventKind.Correction || input.event.kind === InventoryEventKind.HistoricalRepair) return undefined;
        throw new InventoryApplyingOperationConflictError(stored.value.operationId);
      }
    }
    for (const manifest of this.applyingMigrationManifests.values()) {
      if (manifest.state === InventoryMigrationManifestState.Applying) {
        return undefined;
      }
    }
    if (
      input.expectedWorldRevision !== undefined &&
      input.expectedWorldRevision !== this.positionSegment.revision()
    ) {
      return undefined;
    }
    if (
      input.expectedRecordSequence !== undefined &&
      input.expectedRecordSequence !== this.eventJournal.lastRecordSequence()
    ) {
      return undefined;
    }
    if (!this.segmentedStockEventIsEligible(input)) return undefined;

    const currentRevision = this.positionSegment.revision();
    const mayEstablishCatalog = inventoryCatalogBootstrapIsAvailable(this.catalogStore.root(), this.eventJournal.lastRecordSequence()) && input.initialCatalog !== undefined;
    if (input.catalogRoot !== this.catalogStore.root() || (input.initialCatalog !== undefined && !mayEstablishCatalog)) return undefined;
    const catalogForEvent = await this.segmentedEventCatalog(input);
    /** Prepare complete genesis definitions before publishing any stock or journal component. */
    const initialCatalogStore = input.initialCatalog === undefined ? undefined : new InMemoryInventoryKeyedCatalogStore({ snapshot: input.initialCatalog });
    const receipt: InventoryOperationReceipt = {
      operationId: input.operationId,
      recordedAtEpochMs: input.recordedAtEpochMs,
      worldRevision: currentRevision + 1,
      eventId: input.event.eventId,
    };
    const draft = stampInventoryOperationReplay(input.event, input.intentFingerprint, receipt);
    const normalizedEvent = defineInventoryEvent({
      catalog: catalogForEvent,
      event: draft,
    });

    const baseRevision = currentRevision;
    const event = commitInventoryEvent(
      normalizedEvent,
      input.recordedAtEpochMs,
      this.eventJournal.lastRecordSequence() + 1
    );
    const existingEvent = this.eventJournal.event(event.eventId);
    if (
      existingEvent !== undefined &&
      existingEvent.operationId !== input.operationId
    ) {
      throw new Error(
        "Inventory eventId already exists under another operationId."
      );
    }

    for (const effect of event.stockEffects) {
      const placementNodeId = effect.position.placementNodeId;
      if (placementNodeId === undefined) continue;
      assertInventoryStockPlacementAcceptsStock(this.placementNodeRows, placementNodeId, effect.measurementsDelta);
    }

    this.eventJournal.validateAppend(event);
    /** Prepared edge updates to publish with the stock effects. */
    let publishContentsEdges: (() => void) | undefined;
    if (event.kind === InventoryEventKind.Placement) {
      try {
        publishContentsEdges = this.prepareSegmentedDirectContentsEdges(event);
      } catch (error) {
        // An exact placement into a sibling can belong to the ordinary placement path.
        if (error instanceof Error && error.cause === inventoryPlacementDestinationWithinSource) return undefined;
        throw error;
      }
    }
    await this.fire(
      InventoryStorageWriteStage.PublishWorld,
      "before",
      input.operationId
    );
    this.positionSegment.applyStockEffects({
      expectedRevision: baseRevision,
      nextRevision: baseRevision + 1,
      event,
      deficitPolicy: input.deficitPolicy,
      /** Legacy direct publication keeps embodied conserved arrivals positive as well. */
      boundNodeId: (serialIdentity) => inventorySparseRecordValue(this.embodimentNodeIds, serialIdentity),
    });
    // Every edge is prepared before stock can change. Readers see both or neither.
    publishContentsEdges?.();
    const value: InventoryDurableOperation = {
      operationId: input.operationId,
      intentFingerprint: input.intentFingerprint,
      baseRevision,
      recordedAtEpochMs: input.recordedAtEpochMs,
      state: InventoryDurableOperationState.Completed,
      receipt,
      eventWritten: true,
      projectionWritten: true,
      reservationsWritten: true,
      countsWritten: true,
      receiptWritten: true,
      worldPublished: true,
    };
    this.eventJournal.append(event);
    this.storeOperation(input.operationId, { value });
    if (initialCatalogStore !== undefined) this.catalogStore = initialCatalogStore;
    await this.fire(
      InventoryStorageWriteStage.PublishWorld,
      "after",
      input.operationId
    );
    return {
      worldRevision: receipt.worldRevision,
      recordedAtEpochMs: input.recordedAtEpochMs,
      event,
      replayed: false,
    };
  }

  /** Prepare explicit sibling moves and the same edges implied by embodied serial transfers. */
  private prepareSegmentedDirectContentsEdges(event: InventoryCommittedEvent): (() => void) | undefined {
    const changes: InventoryPlacementChange[] = [...(event.placementChanges ?? [])];
    for (const route of event.positiveLayerProvenanceTransfers ?? []) {
      const serialId = route.from.serialId;
      if (serialId === undefined) continue;
      const nodeId = inventorySparseRecordValue(
        this.embodimentNodeIds,
        inventorySerialIdentity(route.from.itemId, serialId)
      );
      if (nodeId === undefined) continue;
      const fromParentNodeId = route.from.placementNodeId;
      const toParentNodeId = route.to.placementNodeId;
      if (fromParentNodeId === undefined || toParentNodeId === undefined) {
        throw new Error("An embodied direct contents move requires exact source and destination placements.");
      }
      changes.push({ nodeId, fromParentNodeId, toParentNodeId });
    }
    for (const change of changes) {
      const source = inventorySparseRecordValue(this.placementNodeRows, change.nodeId);
      const destination = change.toParentNodeId === undefined ? undefined :
        inventorySparseRecordValue(this.placementNodeRows, change.toParentNodeId);
      if (source?.retiredByEventId !== undefined || destination?.retiredByEventId !== undefined ||
          destination?.definition.acceptsPlacement === false) {
        throw new Error(`Placement node '${change.toParentNodeId}' cannot accept moved direct contents.`);
      }
    }
    return changes.length === 0 ? undefined : this.placementSegment.prepareDirectContentsEdges(event.eventId, changes);
  }

  /** Return whether one event can publish through the existing segmented write fence. */
  private segmentedStockEventIsEligible(
    input: CommitInventorySegmentedStockEventInput
  ): boolean {
    const event = input.event;
    const lotReceipt = event.kind === InventoryEventKind.Receipt && (event.lotDefinitions?.length ?? 0) > 0;
    // Metadata, package changes and revision transitions retain the shared staged repair plan.
    if (this.failpoint !== undefined && !inventoryStockEventNeedsStagedPublication(event)) return false;
    const compositeContents = event.kind === InventoryEventKind.Placement &&
      input.expectedWorldRevision !== undefined && input.expectedRecordSequence !== undefined &&
      inventorySegmentedEventMovesDirectContents(event);
    const historicalEnvelope =
      event.kind === InventoryEventKind.Correction ||
      event.kind === InventoryEventKind.HistoricalRepair;
    if (
      event.kind !== InventoryEventKind.Transfer &&
      event.kind !== InventoryEventKind.Receipt &&
      event.kind !== InventoryEventKind.Issue &&
      event.kind !== InventoryEventKind.Reclassification &&
      event.kind !== InventoryEventKind.Scrap &&
      event.kind !== InventoryEventKind.Transformation &&
      event.kind !== InventoryEventKind.Pack &&
      event.kind !== InventoryEventKind.Unpack &&
      event.kind !== InventoryEventKind.RevisionTransition &&
      event.kind !== InventoryEventKind.LotMetadata &&
      event.kind !== InventoryEventKind.Traceability &&
      event.kind !== InventoryEventKind.PlacementNodeMetadata &&
      event.kind !== InventoryEventKind.Placement &&
      !historicalEnvelope && !compositeContents
    ) {
      return false;
    }
    if (event.operationId !== input.operationId) return false;
    if (
      historicalEnvelope &&
      (input.expectedWorldRevision === undefined ||
        input.expectedRecordSequence === undefined)
    ) {
      return false;
    }
    if (!historicalEnvelope && !compositeContents && event.kind !== InventoryEventKind.PlacementNodeMetadata &&
        event.kind !== InventoryEventKind.LotMetadata && event.kind !== InventoryEventKind.Traceability &&
        event.kind !== InventoryEventKind.Placement && event.stockEffects.length === 0) return false;
    if (lotReceipt && (event.positiveLayerProvenanceTransfers?.length ?? 0) !== 0) return false;
    if (!historicalEnvelope && event.positiveLayerProvenanceOverrides?.length) return false;
    if (event.transferLifecycle !== undefined &&
        (input.expectedWorldRevision === undefined || input.expectedRecordSequence === undefined)) return false;
    if (!historicalEnvelope && event.correction !== undefined) return false;
    if (
      event.kind === InventoryEventKind.Correction &&
      event.correction === undefined
    ) return false;
    if (
      event.kind === InventoryEventKind.HistoricalRepair &&
      event.historicalRepair === undefined
    ) return false;
    if (event.catalogDigest !== undefined || event.catalogSnapshot !== undefined || event.catalogDelta !== undefined) {
      return false;
    }
    // Counts reconcile from the frozen observation cut. The signed stock reducer
    // checks current deficits and historical repairs against the same accepted head.
    return true;
  }

  /** Initialize canonical metadata indexes, retaining records unchanged from the accepted publication base. */
  private refreshPlacementMetadata(world: InventoryWorldState, baseWorld?: InventoryWorldState): void {
    const projection = world.projection;
    const previous = baseWorld?.projection;
    if (projection.placementNodes !== previous?.placementNodes) {
      this.placementNodeRows = cloneInventorySparseRecord(projection.placementNodes);
    }
    if (projection.placementNodeRootEventIdByNodeId !== previous?.placementNodeRootEventIdByNodeId) {
      this.placementNodeRootEventIds = cloneInventorySparseRecord(projection.placementNodeRootEventIdByNodeId);
    }
    if (projection.placementNodeIdByEmbodiedSerialIdentity !== previous?.placementNodeIdByEmbodiedSerialIdentity) {
      this.embodimentNodeIds = cloneInventorySparseRecord(projection.placementNodeIdByEmbodiedSerialIdentity);
    }
  }

  /** Publish only the frozen changed metadata/ownership/binding rows with stock and topology. */
  private publishSegmentedEmbodiment(plan: InventorySegmentedEmbodimentPlan): void {
    for (const change of plan.nodeChanges) {
      if (change.projectedNode === undefined) deleteInventorySparseRecordValue(this.placementNodeRows, change.nodeId);
      else setInventorySparseRecordValue(this.placementNodeRows, change.nodeId, change.projectedNode);
    }
    for (const change of plan.rootChanges) setInventorySparseRecordValue(this.placementNodeRootEventIds, change.nodeId, change.rootEventId);
    for (const change of plan.bindingChanges) {
      if (change.nodeId === undefined) deleteInventorySparseRecordValue(this.embodimentNodeIds, change.serialIdentity);
      else setInventorySparseRecordValue(this.embodimentNodeIds, change.serialIdentity, change.nodeId);
    }
  }

  /** Rebuild exact claim rows only during explicit initialization or whole-world migration. */
  private refreshReservationRows(world: InventoryWorldState): void {
    this.reservationRows.clear();
    this.reservationsByItem.clear();
    this.reservationRevisionDependencies.clear();
    this.reservationOperations.clear();
    this.pendingReservationDeltas.length = 0;
    for (const reservation of Object.values(world.reservations.reservations)) {
      this.reservationRows.set(reservation.reservationId, reservation);
      this.publishReservationRevisionDependency(reservation);
    }
    for (const operation of Object.values(world.reservations.operations)) this.reservationOperations.set(operation.operationId, operation);
  }

  /** Read the complete declared dimensions of one immutable revision without materializing the catalogue. */
  private reservationQualifiedDimensionIds(revisionId: string, catalogStore: InMemoryInventoryKeyedCatalogStore = this.catalogStore): readonly string[] {
    const [record] = catalogStore.readInventoryCatalogRecords({
      catalogRoot: catalogStore.root(), keys: [{ kind: InventoryCatalogRecordKind.ItemRevision, id: revisionId }],
    });
    if (record?.kind !== InventoryCatalogRecordKind.ItemRevision) throw new Error("Unknown item revision '" + revisionId + "' for reservation postings.");
    return record.definition.qualifiedDimensions.map(
      /** Only declared identities are needed by the shared physical posting recipe. */
      (dimension) => dimension.dimensionId,
    );
  }

  /** Publish touched claim indexes together without enumerating unrelated reservations. */
  private publishReservationIndexDelta(delta: InventoryReservationBookDelta, qualifiedDimensionIds?: readonly string[]): void {
    const operation = delta.operation;
    this.reservationIndex.publish(operation, qualifiedDimensionIds);
    this.reservationRows.set(operation.reservationId, operation.reservationAfter);
    this.publishReservationRevisionDependency(operation.reservationAfter);
    this.reservationOperations.set(operation.operationId, operation);
  }

  /** Index open counts on initialization and whole-world migration. */
  private refreshOpenCountScopes(world: InventoryWorldState): void {
    this.countRows.clear();
    this.countsByItem.clear();
    this.countsBySource.clear();
    this.countRevisionDependencies.clear();
    this.countOperations.clear();
    this.pendingCountDeltas.length = 0;
    for (const count of Object.values(world.counts.counts)) {
      this.countRows.set(count.countId, count);
      this.publishCountRevisionDependency(count);
    }
    for (const operation of Object.values(world.counts.operations)) this.countOperations.set(operation.operationId, operation);
  }

  /** Publish raw current claim memberships through the shared adapter contract. */
  private publishReservationRevisionDependency(reservation: InventoryReservation): void {
    const itemId = reservation.selector.itemId;
    let rows = this.reservationsByItem.get(itemId);
    if (!rows) this.reservationsByItem.set(itemId, rows = new Map());
    rows.set(reservation.reservationId, reservation);
    this.reservationRevisionDependencies.publish({
      itemRevisionIds: inventoryReservationRevisionDependencyKeys(reservation),
      rowId: reservation.reservationId, row: reservation,
    });
  }

  /** Publish open count memberships through the shared adapter contract. */
  private publishCountRevisionDependency(count: InventoryCount): void {
    const itemId = count.selector.itemId;
    let rows = this.countsByItem.get(itemId);
    if (!rows) this.countsByItem.set(itemId, rows = new Map());
    rows.set(count.countId, count);
    if (count.sourceReference !== undefined) {
      const key = inventoryCountSourceKey(itemId, count.sourceReference);
      let sheets = this.countsBySource.get(key);
      if (!sheets) this.countsBySource.set(key, sheets = new Map());
      sheets.set(count.countId, count);
    }
    this.countRevisionDependencies.publish({
      itemRevisionIds: inventoryCountRevisionDependencyKeys(count),
      rowId: count.countId, row: count,
    });
  }

  /** Publish exact unfinished transfer memberships through the shared adapter contract. */
  private publishTransferRevisionDependency(transfer: InventoryTransfer): void {
    this.transferRevisionDependencies.publish({
      itemRevisionIds: inventoryTransferRevisionDependencyKeys(transfer),
      rowId: transfer.transferId, row: transfer,
    });
  }

  /** Rebuild transfer postings only during explicit initialization or whole-world migration. */
  private refreshTransferRevisionDependencies(world: InventoryWorldState): void {
    this.transferRevisionDependencies.clear();
    for (const transfer of Object.values(world.projection.transfers)) this.publishTransferRevisionDependency(transfer);
  }

  /** Catch the canonical proof/export world up to already-published segmented events. */
  private materializePendingSegmentedEvents(): void {
    const firstPendingSequence =
      this.world.projection.lastRecordSequence + 1;
    const lastSequence = this.eventJournal.lastRecordSequence();
    if (firstPendingSequence > lastSequence && this.pendingCountDeltas.length === 0 && this.pendingReservationDeltas.length === 0 && this.world.catalogCommitment === this.catalogStore.root() && this.world.revision === this.positionSegment.revision()) return;

    const events: InventoryCommittedEvent[] = [];
    for (
      let sequence = firstPendingSequence;
      sequence <= lastSequence;
      sequence += 1
    ) {
      const event = this.eventJournal.eventBySequence(sequence);
      if (event === undefined) {
        throw new Error(
          `Segmented journal lost committed recordSequence ${sequence}.`
        );
      }
      events.push(event);
    }
    const catalogSnapshot = this.world.catalogCommitment === this.catalogStore.root() ? this.world.catalog : this.catalogStore.materialize();
    const catalog = inventoryCatalogFromSnapshot(catalogSnapshot);
    const projection = events.length === 0 ? this.world.projection : applyInventoryCommittedEvents({
      catalog,
      state: this.world.projection,
      events,
      // The published journal can contain signed effects accepted under Record.
      deficitPolicy: InventoryDeficitPolicy.Record,
    });
    let counts = this.world.counts;
    if (this.pendingCountDeltas.length > 0) {
      const countRows = cloneInventorySparseRecord(counts.counts);
      const operations = cloneInventorySparseRecord(counts.operations);
      for (const delta of this.pendingCountDeltas) {
        setInventorySparseRecordValue(countRows, delta.count.countId, delta.count);
        setInventorySparseRecordValue(operations, delta.operation.operationId, delta.operation);
      }
      counts = { counts: countRows, operations };
    }
    let reservations = this.world.reservations;
    if (this.pendingReservationDeltas.length > 0) {
      const rows = cloneInventorySparseRecord(reservations.reservations);
      const operations = cloneInventorySparseRecord(reservations.operations);
      for (const delta of this.pendingReservationDeltas) {
        setInventorySparseRecordValue(rows, delta.reservation.reservationId, delta.reservation);
        setInventorySparseRecordValue(operations, delta.operation.operationId, delta.operation);
      }
      reservations = { reservations: rows, operations };
    }
    this.world = freezeInventoryOwnedValue({
      revision: this.positionSegment.revision(),
      catalog: catalogSnapshot,
      catalogCommitment: this.catalogStore.root(),
      projection,
      reservations,
      counts,
    });
    this.pendingCountDeltas.length = 0;
    this.pendingReservationDeltas.length = 0;
    this.pendingLots.clear();
    this.pendingLotIdentitiesByItem.clear();
    this.pendingTransfers.clear();
    this.pendingTraceability.clear();
  }

  /** Abort one applying plan without publishing any staged component. */
  async abort(operationId: string): Promise<InventoryDurableOperation> {
    /** Serialize abort against concurrent publication/repair. */
    const storageMutation = (): Promise<InventoryDurableOperation> =>
      this.abortUnlocked(operationId);
    return this.runStorageMutationAtomically(storageMutation);
  }

  /** Perform `abort` while the reference adapter mutation lock is held. */
  private async abortUnlocked(
    operationId: string
  ): Promise<InventoryDurableOperation> {
    const stored = this.requireStored(operationId);
    if (stored.value.state === InventoryDurableOperationState.Completed) {
      throw new Error("Completed inventory operation cannot be aborted.");
    }
    if (stored.value.state === InventoryDurableOperationState.Aborted) {
      return stored.value;
    }
    if (stored.value.worldPublished) {
      throw new Error(
        "Published inventory operation cannot be aborted; finish plan compaction instead."
      );
    }
    const { plan: abortedPlan, segmentedPlan: abortedSegmentedPlan, ...operationWithoutFullPlan } = stored.value;
    if (abortedPlan === undefined && abortedSegmentedPlan === undefined) {
      throw new Error("Applying inventory operation lost its complete plan.");
    }
    await this.fire(
      InventoryStorageWriteStage.ClaimAbort,
      "before",
      operationId
    );
    const value: InventoryDurableOperation = {
      ...operationWithoutFullPlan,
      state: InventoryDurableOperationState.Aborted,
    };
    const retained = this.storeOperation(operationId, { value });
    await this.fire(
      InventoryStorageWriteStage.ClaimAbort,
      "after",
      operationId
    );
    await this.fire(InventoryStorageWriteStage.Abort, "before", operationId);
    await this.fire(InventoryStorageWriteStage.Abort, "after", operationId);
    return retained;
  }

  /** Serialize one reference-adapter mutation and release the chain after success or failure. */
  private async runStorageMutationAtomically<Result>(
    operation: () => Promise<Result>
  ): Promise<Result> {
    if (inventoryStorageFailpointExecution.getStore() === this) {
      throw new Error(
        "Inventory storage failpoint callbacks must not invoke storage mutations."
      );
    }
    const result = this.storageMutationBarrier.then(operation);
    this.storageMutationBarrier = result.then(
      finishInventoryStorageMutationSection,
      finishInventoryStorageMutationSection
    );
    return result;
  }

  /** Publish one operation row and maintain the exact Applying-only repair/fence index. */
  private storeOperation(
    operationId: string,
    stored: StoredInventoryOperation
  ): InventoryDurableOperation {
    // Take ownership of the command graph once. Later stages replace the
    // operation row and reuse its immutable facts instead of recopying them.
    const value = this.operations.has(operationId) ? freezeInventoryOwnedValue(stored.value) :
      snapshotInventoryOwnedValue(stored.value);
    stored = { ...stored, value };
    this.operations.set(operationId, stored);
    if (stored.value.state === InventoryDurableOperationState.Applying) {
      this.applyingOperations.set(operationId, stored);
    } else {
      this.applyingOperations.delete(operationId);
    }
    return stored.value;
  }

  /** Publish one migration row and maintain the exact Applying-only repair/fence index. */
  private storeMigrationManifest(
    migrationId: string,
    manifest: InventoryMigrationManifest
  ): void {
    this.migrationManifests.set(migrationId, manifest);
    if (manifest.state === InventoryMigrationManifestState.Applying) {
      this.applyingMigrationManifests.set(migrationId, manifest);
    } else {
      this.applyingMigrationManifests.delete(migrationId);
    }
  }

  /** Load one operation row or fail rather than inventing repair state. */
  private requireStored(operationId: string): StoredInventoryOperation {
    const stored = this.operations.get(operationId);
    if (stored === undefined)
      throw new Error("Unknown inventory durable operation.");
    return stored;
  }

  /** Load one migration manifest or fail rather than inventing progress. */
  private requireMigrationManifest(
    migrationId: string
  ): InventoryMigrationManifest {
    const manifest = this.migrationManifests.get(migrationId);
    if (manifest === undefined)
      throw new Error("Unknown inventory migration manifest.");
    return manifest;
  }

  /** Reject every normal operation while an unpublished migration batch fences this target. */
  private assertNoApplyingMigrationFence(): void {
    for (const manifest of this.applyingMigrationManifests.values()) {
      if (manifest.state !== InventoryMigrationManifestState.Applying) continue;
      throw new Error(
        `Inventory migration '${manifest.migrationId}' fences unrelated operations.`
      );
    }
  }

  /** Load one operation writable by staged-write calls; completed rows are returned for idempotent no-ops. */
  private requireWritableOperation(operationId: string): StoredInventoryOperation {
    const stored = this.operations.get(operationId);
    if (stored === undefined) {
      // A reopened journal can prove completion even when the staged row is absent.
      const completed = retainedInventoryOperation(this.eventJournal.eventByOperation(operationId));
      if (completed === undefined) throw new Error("Unknown inventory durable operation.");
      return { value: completed };
    }
    if (stored.value.state === InventoryDurableOperationState.Aborted) {
      throw new Error("Aborted inventory operation cannot be written.");
    }
    return stored;
  }

  /** Fire one optional deterministic failpoint around a physical boundary. */
  private async fire(
    stage: InventoryStorageWriteStage,
    timing: InventoryStorageWriteTiming,
    operationId: string
  ): Promise<void> {
    if (this.failpoint === undefined) return;
    await inventoryStorageFailpointExecution.run(
      this,
      /** Execute only the deterministic failure injector inside the marked async context. */
      () => this.failpoint?.({ stage, timing, operationId })
    );
  }
}

/** An eventless intent cannot take an operation identity already owned by a retained kernel fact. */
function assertInventoryEventlessOperationHasNoKernelFact(
  event: InventoryEventDraft | undefined,
  retainedEvent: InventoryCommittedEvent | undefined,
): void {
  if (event === undefined && retainedEvent !== undefined) {
    throw new Error("Inventory operationId was retried with changed intent.");
  }
}

/** Resolve the serialized mutation barrier after either a successful or failed adapter mutation. */
function finishInventoryStorageMutationSection(): void {}

/** Check which normalized placement events fit the native sibling-relocation transaction. */
function inventorySegmentedEventMovesDirectContents(event: InventoryEventDraft): boolean {
  const changes = event.placementChanges ?? [];
  const routes = event.positiveLayerProvenanceTransfers ?? [];
  const source = changes[0]?.fromParentNodeId ?? routes[0]?.from.placementNodeId;
  const destination = changes[0]?.toParentNodeId ?? routes[0]?.to.placementNodeId;
  if (source === undefined || destination === undefined || event.stockEffects.length !== routes.length * 2) {
    return false;
  }
  for (const change of changes) {
    if (change.fromParentNodeId !== source || change.toParentNodeId !== destination) return false;
  }
  for (const route of routes) {
    if (route.from.placementNodeId !== source || route.to.placementNodeId !== destination ||
        route.from.serialId !== route.to.serialId) return false;
  }
  return true;
}

/** Create one isolated reference adapter with staged-publication semantics. */
export function createInMemoryInventoryDurableStorage(
  input: InMemoryInventoryDurableStorageInput = {}
): InMemoryInventoryDurableStorage {
  return new InMemoryInventoryDurableStorage(input);
}

/** Validate one adapter begin request before any durable claim becomes visible. */
export function validateInventoryDurableOperationBeginInput(
  input: BeginInventoryDurableOperationInput
): void {
  validateBeginInventoryOperation(input);
}

/** Rebuild and verify the exact next world frozen by one durable operation plan. */
export function materializeInventoryDurableOperationWorld(
  base: InventoryWorldState,
  plan: InventoryDurableOperationPlan
): InventoryWorldState {
  return validateInventoryDurablePlanAgainstBase(base, plan);
}

/** Validate one whole migration begin request before its publication fence is claimed. */
export function validateInventoryMigrationManifestBeginInput(
  input: BeginInventoryMigrationManifestInput
): void {
  validateBeginInventoryMigrationManifest(input);
}

/** Rebuild and verify the exact next world frozen by one migration batch. */
export function materializeInventoryDurableMigrationWorld(
  base: InventoryWorldState,
  plan: InventoryDurableMigrationPlan
): InventoryWorldState {
  return validateInventoryDurableMigrationPlanAgainstBase(base, plan);
}

/** Load either current repair plan while preserving the common staged-operation protocol. */
function requireInventoryOperationRepairPlan(operation: InventoryDurableOperation): InventoryDurableOperationPlan | InventorySegmentedOperationPlan {
  const plan = operation.plan ?? operation.segmentedPlan;
  if (operation.state !== InventoryDurableOperationState.Applying || plan === undefined) {
    throw new Error("Only an applying inventory operation retains a repair plan.");
  }
  return plan;
}

/** Load the complete frozen plan required while one operation is still repairable. */
function requireApplyingInventoryOperationPlan(
  operation: InventoryDurableOperation
): InventoryDurableOperationPlan {
  if (
    operation.state !== InventoryDurableOperationState.Applying ||
    operation.plan === undefined
  ) {
    throw new Error(
      "Only an applying inventory operation retains a repair plan."
    );
  }
  return operation.plan;
}

/** Validate the frozen plan/receipt identities before any durable row is created. */
function validateBeginInventoryOperation(
  input: BeginInventoryDurableOperationInput
): void {
  if (input.operationId.trim().length === 0) {
    throw new Error("Inventory durable operationId must not be empty.");
  }
  if (input.intentFingerprint.trim().length === 0) {
    throw new Error("Inventory durable intent fingerprint must not be empty.");
  }
  if (!Number.isSafeInteger(input.baseRevision) || input.baseRevision < 0) {
    throw new Error(
      "Inventory durable baseRevision must be a non-negative safe integer."
    );
  }
  assertInventoryEpochMilliseconds(
    input.recordedAtEpochMs,
    "inventory operation recordedAtEpochMs"
  );
  if (input.plan.format !== "inventoryonce-compact-plan-v1") {
    throw new Error(
      "Inventory durable adapter does not support this compact plan format."
    );
  }
  const planCatalog = inventoryCatalogFromSnapshot(input.plan.catalog);
  if (planCatalog.digest !== input.plan.catalogRoot) {
    throw new Error(
      "Inventory durable plan catalogue root does not match its definitions."
    );
  }
  const receipt = input.plan.receipt;
  if (receipt.operationId !== input.operationId) {
    throw new Error(
      "Inventory operation receipt must use the frozen operationId."
    );
  }
  if (receipt.recordedAtEpochMs !== input.recordedAtEpochMs) {
    throw new Error(
      "Inventory operation receipt must use the frozen recordedAtEpochMs."
    );
  }
  if (receipt.worldRevision !== input.baseRevision + 1) {
    throw new Error(
      "Inventory operation receipt worldRevision must be baseRevision + 1."
    );
  }
  const event = input.plan.event;
  if (event !== undefined) {
    if (event.operationId !== input.operationId) {
      throw new Error(
        "Inventory committed event must use the frozen operationId."
      );
    }
    if (event.recordedAtEpochMs !== input.recordedAtEpochMs) {
      throw new Error(
        "Inventory committed event must use the frozen recordedAtEpochMs."
      );
    }
    if (receipt.eventId !== event.eventId) {
      throw new Error(
        "Inventory receipt eventId must match the frozen committed event."
      );
    }
  } else if (receipt.eventId !== undefined) {
    throw new Error(
      "Inventory receipt cannot name an event when the plan has none."
    );
  }
  if (
    input.plan.reservationDelta?.reservation.reservationId !==
    receipt.reservationId
  ) {
    throw new Error(
      "Inventory receipt reservationId must match the compact reservation delta."
    );
  }
  if (input.plan.countDelta?.count.countId !== receipt.countId) {
    throw new Error(
      "Inventory receipt countId must match the compact count delta."
    );
  }
}

/** Re-derive one complete next world from compact immutable deltas and verify every content root. */
function validateInventoryDurablePlanAgainstBase(
  base: InventoryWorldState,
  plan: InventoryDurableOperationPlan
): InventoryWorldState {
  const baseRoots = inventoryWorldContentRoots(base);
  if (baseRoots.world !== plan.baseWorldRoot) {
    throw new Error(
      "Inventory durable plan is not bound to this exact base world."
    );
  }
  const catalog = inventoryCatalogFromSnapshot(plan.catalog);
  if (base.revision > 0)
    assertInventoryCatalogRetainsSnapshot(catalog, base.catalog);
  if (catalog.digest !== plan.catalogRoot) {
    throw new Error(
      "Inventory durable plan catalogue root does not match its definitions."
    );
  }
  const projection =
    plan.event === undefined
      ? base.projection
      : applyInventoryCommittedEvent({
          catalog,
          state: base.projection,
          event: plan.event,
          deficitPolicy: plan.deficitPolicy,
        }).state;
  const reservations = applyInventoryReservationBookDelta(
    base.reservations,
    plan.reservationDelta,
    base.projection.placement
  );
  const counts = applyInventoryCountBookDelta(base.counts, plan.countDelta);
  const next: InventoryWorldState = {
    revision: base.revision + 1,
    catalog: plan.catalog,
    catalogCommitment: plan.catalogCommitment,
    projection,
    reservations,
    counts,
  };
  const nextRoots = inventoryWorldContentRoots(next);
  if (!inventoryWorldContentRootsEqual(nextRoots, plan.nextRoots)) {
    throw new Error(
      "Inventory durable plan next-world roots do not match its compact deltas."
    );
  }
  const digest = inventoryDurablePlanDigest({
    baseWorldRoot: plan.baseWorldRoot,
    catalogRoot: plan.catalogRoot,
    deficitPolicy: plan.deficitPolicy,
    ...(plan.event === undefined ? {} : { event: plan.event }),
    ...(plan.reservationDelta === undefined
      ? {}
      : { reservationDelta: plan.reservationDelta }),
    ...(plan.countDelta === undefined ? {} : { countDelta: plan.countDelta }),
    receipt: plan.receipt,
    nextRoots: plan.nextRoots,
  });
  if (digest !== plan.planDigest) {
    throw new Error(
      "Inventory durable plan digest does not match its frozen compact manifest."
    );
  }
  return next;
}

/** Compare fixed world roots field-by-field so object key insertion order is irrelevant. */
function inventoryWorldContentRootsEqual(
  left: InventoryWorldContentRoots,
  right: InventoryWorldContentRoots
): boolean {
  return (
    left.world === right.world &&
    left.catalog === right.catalog &&
    left.projection === right.projection &&
    left.reservations === right.reservations &&
    left.counts === right.counts
  );
}

/** Validate one loaded world before a restarted adapter lets it interpret retained revision ids. */
function validatePublishedInventoryWorld(world: InventoryWorldState): void {
  if (!Number.isSafeInteger(world.revision) || world.revision < 0) {
    throw new Error(
      "Published inventory world revision must be a non-negative safe integer."
    );
  }
  const catalog = inventoryCatalogFromSnapshot(world.catalog);
  if (world.revision === 0 && world.projection.lastRecordSequence === 0) return;
  for (const position of Object.values(world.projection.positions)) {
    const item = catalog.itemRevision(position.key.itemRevisionId);
    if (item.itemId !== position.key.itemId) {
      throw new Error(
        "Published inventory position item differs from its retained revision."
      );
    }
  }
}

/** Validate one whole migration identity before storing its first manifest. */
function validateBeginInventoryMigrationManifest(
  input: BeginInventoryMigrationManifestInput
): void {
  if (input.migrationId.trim().length === 0) {
    throw new Error("Inventory migration manifest id must not be empty.");
  }
  if (input.planDigest.trim().length === 0) {
    throw new Error("Inventory migration manifest digest must not be empty.");
  }
  if (!Number.isSafeInteger(input.baseRevision) || input.baseRevision < 0) {
    throw new Error(
      "Inventory migration baseRevision must be a non-negative safe integer."
    );
  }
  if (input.baseWorldRoot.trim().length === 0) {
    throw new Error("Inventory migration base world root must not be empty.");
  }
  if (
    input.plan.format !== "inventoryonce-migration-plan-v1" ||
    input.plan.baseWorldRoot !== input.baseWorldRoot
  ) {
    throw new Error(
      "Inventory migration manifest and frozen batch base disagree."
    );
  }
  const seen = new Set<string>();
  for (let index = 0; index < input.operationIds.length; index += 1) {
    const operationId = input.operationIds[index];
    if (operationId === undefined) {
      throw new Error(
        "Inventory migration manifest operation id must not be empty."
      );
    }
    if (operationId.trim().length === 0) {
      throw new Error(
        "Inventory migration manifest operation id must not be empty."
      );
    }
    if (seen.has(operationId)) {
      throw new Error(
        `Inventory migration manifest repeats operation '${operationId}'.`
      );
    }
    seen.add(operationId);
    if (input.plan.events[index]?.operationId !== operationId) {
      throw new Error(
        "Inventory migration manifest operation order differs from its frozen batch."
      );
    }
  }
  if (input.plan.events.length !== input.operationIds.length) {
    throw new Error(
      "Inventory migration manifest event count differs from its operation list."
    );
  }
  if (
    !migrationSourceDispositionsEqual(
      input.sourceDispositions,
      input.plan.sourceDispositions
    )
  ) {
    throw new Error(
      "Inventory migration manifest source dispositions differ from its frozen batch."
    );
  }
}

/** Require exact target evidence after a migration batch becomes visible. */
function assertPublishedInventoryMigrationTarget(
  manifest: InventoryMigrationManifest
): void {
  if (
    !manifest.worldPublished ||
    typeof manifest.targetWorldRoot !== "string" ||
    manifest.targetWorldRoot.length === 0 ||
    manifest.targetWorldRoot.trim() !== manifest.targetWorldRoot ||
    !Number.isSafeInteger(manifest.targetWorldRevision) ||
    manifest.targetWorldRevision !== manifest.baseRevision + 1
  ) {
    throw new Error(
      "Published inventory migration manifest is missing exact target-world evidence."
    );
  }
}

/** Enforce the frozen plan, reviewed catalogue and predecessor on every repeated migration begin. */
function assertSameInventoryMigrationManifest(
  existing: InventoryMigrationManifest,
  input: BeginInventoryMigrationManifestInput
): void {
  if (existing.planDigest !== input.planDigest) {
    throw new Error(
      "Inventory migrationId was retried with a changed whole plan."
    );
  }
  if (existing.state === InventoryMigrationManifestState.Aborted) {
    throw new Error("Aborted inventory migration identity cannot be reused.");
  }
  if (existing.catalogRoot !== input.plan.catalogRoot ||
      existing.catalogCommitment !== input.plan.catalogCommitment) {
    throw new Error("Inventory migrationId was retried with a changed reviewed catalogue.");
  }
  if (
    existing.baseRevision !== input.baseRevision ||
    existing.baseWorldRoot !== input.baseWorldRoot
  ) {
    throw new Error(
      "Inventory migrationId was retried against a changed target base."
    );
  }
  if (existing.operationIds.length !== input.operationIds.length) {
    throw new Error(
      "Inventory migrationId was retried with a changed whole plan."
    );
  }
  for (let index = 0; index < existing.operationIds.length; index += 1) {
    if (existing.operationIds[index] !== input.operationIds[index]) {
      throw new Error(
        "Inventory migrationId was retried with a changed whole plan."
      );
    }
  }
  if (
    !migrationSourceDispositionsEqual(
      existing.sourceDispositions,
      input.sourceDispositions
    )
  ) {
    throw new Error(
      "Inventory migrationId was retried with changed source dispositions."
    );
  }
}

/** Re-derive one complete migration world from frozen events and verify every content root. */
function validateInventoryDurableMigrationPlanAgainstBase(
  base: InventoryWorldState,
  plan: InventoryDurableMigrationPlan
): InventoryWorldState {
  const baseRoots = inventoryWorldContentRoots(base);
  if (baseRoots.world !== plan.baseWorldRoot) {
    throw new Error(
      "Inventory migration batch is not bound to this exact target world."
    );
  }
  const catalog = inventoryCatalogFromSnapshot(plan.catalog);
  if (base.revision > 0)
    assertInventoryCatalogRetainsSnapshot(catalog, base.catalog);
  if (catalog.digest !== plan.catalogRoot) {
    throw new Error(
      "Inventory migration batch catalogue root does not match its definitions."
    );
  }
  let projection = base.projection;
  for (const event of plan.events) {
    projection = applyInventoryCommittedEvent({
      catalog,
      state: projection,
      event,
      deficitPolicy: plan.deficitPolicy,
    }).state;
  }
  const next: InventoryWorldState = {
    revision: base.revision + 1,
    catalog: plan.catalog,
    catalogCommitment: plan.catalogCommitment,
    projection,
    reservations: base.reservations,
    counts: base.counts,
  };
  const nextRoots = inventoryWorldContentRoots(next);
  if (!inventoryWorldContentRootsEqual(nextRoots, plan.nextRoots)) {
    throw new Error(
      "Inventory migration batch roots do not match its frozen events."
    );
  }
  const durablePlanDigest = inventoryDurableMigrationPlanDigest({
    baseWorldRoot: plan.baseWorldRoot,
    catalogRoot: plan.catalogRoot,
    deficitPolicy: plan.deficitPolicy,
    events: plan.events,
    sourceDispositions: plan.sourceDispositions,
    nextRoots: plan.nextRoots,
  });
  if (durablePlanDigest !== plan.durablePlanDigest) {
    throw new Error(
      "Inventory migration batch digest does not match its frozen plan."
    );
  }
  return next;
}

/** Compare canonical source-disposition rows without sorting away reviewed order. */
function migrationSourceDispositionsEqual(
  left: readonly InventoryMigrationSourceDisposition[],
  right: readonly InventoryMigrationSourceDisposition[]
): boolean {
  return (
    inventoryIntentFingerprint(
      left.map(inventoryMigrationSourceDispositionFingerprint)
    ) ===
    inventoryIntentFingerprint(
      right.map(inventoryMigrationSourceDispositionFingerprint)
    )
  );
}

/** Reject changed intent under an existing durable operation identity. */
function assertSameInventoryOperationIntent(
  existing: InventoryDurableOperation,
  intentFingerprint: string
): void {
  if (existing.intentFingerprint !== intentFingerprint) {
    throw new Error("Inventory operationId was retried with changed intent.");
  }
  if (existing.state === InventoryDurableOperationState.Aborted) {
    throw new Error("Aborted inventory operation identity cannot be reused.");
  }
}

/** Require every plan component before logical publication. */
function assertInventoryOperationReadyToComplete(
  stored: StoredInventoryOperation
): void {
  const operation = stored.value;
  if (!operation.eventWritten) {
    throw new Error("Inventory operation event has not been staged.");
  }
  if (!operation.projectionWritten) {
    throw new Error("Inventory operation projection has not been staged.");
  }
  if (!operation.reservationsWritten) {
    throw new Error("Inventory operation reservations have not been staged.");
  }
  if (!operation.countsWritten) {
    throw new Error("Inventory operation counts have not been staged.");
  }
  if (!operation.receiptWritten) {
    throw new Error("Inventory operation receipt has not been staged.");
  }
}

/** Sort applying operations deterministically for bounded repair workers. */
function compareDurableOperationId(
  left: InventoryDurableOperation,
  right: InventoryDurableOperation
): number {
  return compareInventoryIdentityText(left.operationId, right.operationId);
}

/** Sort applying migration manifests deterministically for bounded repair workers. */
function compareMigrationManifestId(
  left: InventoryMigrationManifest,
  right: InventoryMigrationManifest
): number {
  return compareInventoryIdentityText(left.migrationId, right.migrationId);
}

/** Reject unsafe bounded list/query values. */
function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Inventory ${label} must be a positive safe integer.`);
  }
}


/** Metadata, package, revision, topology, serial and lifecycle changes share the frozen staged publisher. */
function inventoryStockEventNeedsStagedPublication(event: InventoryEventDraft): boolean {
  return event.correction !== undefined || event.historicalRepair !== undefined ||
    event.kind === InventoryEventKind.Transformation || event.kind === InventoryEventKind.Pack ||
    event.kind === InventoryEventKind.Unpack || event.kind === InventoryEventKind.RevisionTransition ||
    event.transferLifecycle !== undefined ||
    (event.placementNodeDefinitions?.length ?? 0) > 0 || (event.placementChanges?.length ?? 0) > 0 ||
    event.stockEffects.some(
      /** Serial movement can change retained embodiment lifetime and derived topology. */
      (effect) => effect.position.serialId !== undefined) ||
    (event.lotDefinitions?.length ?? 0) > 0 || event.traceabilityChanges.length > 0;
}
