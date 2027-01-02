import { inventoryTraceabilityRelationIdentity } from "./traceability.js";
import { matchesInventoryPlacementNode, inventoryDatedPositions, inventoryWorldStockRows, type InventoryOnceDatedPosition, inventoryIndexedStockOverview, inventoryWorldStockOverview, type InventoryOnceReports, type InventoryOnceStockOverview } from "./inventory-reports.js";
import type { InventoryOnceItemWork } from "./storage.js";
export type { InventoryOnceDatedPosition, InventoryOnceReports, InventoryOnceStockOverview, InventoryOncePhysicalStock } from "./inventory-reports.js";
export type { InventoryOnceItemWork } from "./storage.js";
import { InventoryPlacementGenealogyRole } from "./scoped-transformation-admission.js";
import { planInventoryTransformationPreview, readInventoryScopedTransformationPlan } from "./scoped-transformation-preview.js";
import { readInventoryScopedCollectionSummary, readInventoryScopedFungibilitySummary, readInventoryScopedStockSummary } from "./scoped-summaries.js";
import { commitInventoryScopedTransferOperation, type InventoryScopedTransferCommand } from "./scoped-transfers.js";
import { inventoryStorageSupportsScopedFungibility, readInventoryScopedFungibilityContext, readInventoryScopedFungibilityPlan } from "./scoped-fungibility.js";
import { planInventoryFungibilityRecordingAllocationInContext } from "./fungibility.js";
import { commitInventoryReservationOperation, readInventoryScopedReservationFeasibility, readInventoryItemAvailability } from "./scoped-reservations.js";
import type { InventoryReservationStockContext } from "./reservation-stock.js";
import { planInventorySegmentedEmbodiment, type InventorySegmentedEmbodimentReader } from "./segmented-embodiment.js";
import { inventoryStorageSupportsSegmentedMetadata } from "./segmented-metadata.js";
import { inventoryStorageSupportsPositionHistory } from "./position-history.js";
import { inventoryStorageSupportsSegmentedReservations } from "./reservation-storage.js";
import type { InventoryPackagingDefinitionRevision } from "./catalog.js";
import { InventoryApplyingOperationConflictError, InventoryWorldRevisionConflictError, type InventoryDurableOperation } from "./storage.js";
import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import { inventoryCatalogForCapturedWorld as inventoryCatalogForPublishedWorld, inventoryCatalogBootstrapIsAvailable, captureInventoryItemCatalog, captureInventoryScopedCatalog, prepareInventoryScopedCatalog, readInventoryScopedCatalog, inventoryStorageSupportsKeyedCatalog, inventoryCatalogKeysForStockLines, inventoryCatalogKeysForEvent, inventoryCatalogKeysForSelector, type InventoryScopedCatalogContext, type InventoryCatalogStockLine, type InventoryOnceInspectItemCatalogInput, type InventoryItemCatalogInspectionInput } from "./scoped-catalog-context.js";
/** Preserve the public item-selection input while its capture owner is shared internally. */
export type { InventoryOnceInspectItemCatalogInput } from "./scoped-catalog-context.js";
import { InventoryCatalogRecordKind, InventoryCatalogQueryIndex, InventoryCatalogRevisionConflictError, type InventoryCatalogKey, type InventoryCatalogExtension, type QueryInventoryCatalogRecordsInput } from "./keyed-catalog-contract.js";
import { prepareInventoryCompositionOpen, inventoryStorageSupportsSegmentedComposition, type InventoryCompositionOpenPreview } from "./scoped-compositions.js";
export type { InventoryCompositionOpenPreview } from "./scoped-compositions.js";
import { commitInventoryCatalogOperation, inventoryCatalogExtensionIntentFingerprint, inventoryStorageSupportsSegmentedCatalog, type InventoryCatalogPublicationResult } from "./scoped-catalog.js";
export type { InventoryCatalogPublicationResult } from "./scoped-catalog.js";
import { type InventorySegmentedCountState, runInventoryCountOperation, inventoryStorageSupportsSegmentedCounts, type CommitInventoryCountOperationInput, type InventoryCountReconciliationPreview } from "./scoped-counts.js";
export type { InventoryCountReconciliationPreview } from "./scoped-counts.js";
import { readInventoryScopedAvailability, type InventoryOnceScopedReadInput, type InventoryOnceScopedReadResult } from "./scoped-availability.js";
import { readInventoryScopedWhereabouts } from "./scoped-whereabouts.js";
import type { InventoryWhereaboutsPositionReadState, InventoryWhereaboutsReadState } from "./whereabouts.js";
import { createInventoryRecordedMovement, type InventoryUnwitnessedMovementLine } from "./recorded-movement.js";
import { historicalWhereaboutsId } from "./stock-age.js";
import {
  inventoryScopedStockMatches,
  type InventoryScopedStockPool,
  type InventoryScopedStockPosition,
} from "./stock-scope.js";
import { inventoryPositionWithAmountPackaging, inventoryTransferCreditIsAdmissible, assertInventoryAmountKind } from "./stock-amount-rules.js";
import { compareInventoryIdentityText } from "./ordering.js";
import { InventoryExactAllocationLimitError } from "./allocation.js";
import {
  summarizeInventoryAvailability,
  type InventoryAvailabilitySummary,
} from "./availability.js";
import {
  InventoryAmountKind,
  inventoryMeasuredAmountFromVector,
  measuredStockAmount,
  packageAmount,
  resolveInventoryAmount,
  stockAmount,
  assertInventoryAmountSum,
  type InventoryAmount,
  type InventoryIndependentAmountInput,
} from "./amounts.js";
import {
  assertInventoryCatalogRetainsSnapshot,
  assertPositionMatchesItem,
  inventoryCatalogFromSnapshot,
  inventoryCatalogSnapshot,
  extendInventoryCatalog,
  type InventoryCatalog,
  type InventoryItemDefinitionRevision,
  type InventoryCollectionDefinitionRevision,
  type InventoryCollectionId,
  type InventoryCollectionRevisionId,
  type InventoryCompositionDefinitionRevision,
  type InventoryCompositionId,
  type InventoryCompositionRevisionId,
  type InventoryTransformationDefinitionRevision,
  type InventoryTransformationId,
  type InventoryTransformationRevisionId,
  type InventoryFungibilityPoolDefinitionRevision,
  type InventoryFungibilityPoolId,
  type InventoryFungibilityRevisionId,
} from "./catalog.js";
import {
  inventoryIntentFingerprint,
  inventoryMetadataFingerprint,
  type InventoryIntentFingerprintValue,
} from "./canonical.js";
import {
  createInventoryCompositionOpenEvent,
  inventoryCompositionOpenIntentFingerprint,
  type CreateInventoryCompositionOpenEventInput,
} from "./composition.js";
import {
  summarizeInventoryCollection,
  type InventoryCollectionStockScope,
  type InventoryCollectionSummary,
} from "./collections.js";
import {
  type CommitInventoryOperationResult,
  InventoryReservationProtection,
  commitInventoryOperation,
  replayInventoryOperation,
  resumeInventoryDurableOperation,
  type InventoryClock,
} from "./coordinator.js";
import {
  abandonInventoryCount,
  completeInventoryCount,
  recordInventoryCountCompletion,
  normalizeCountObservations,
  planInventoryCountReconciliation,
  observeInventoryCount,
  startInventoryCount,
  type AbandonInventoryCountInput,
  InventoryCountStatus,
  type InventoryCount,
  type InventoryCountObservationLine,
} from "./counts.js";
import {
  createInventoryCatalogPublicationEvent,
  createInventoryDeindividualizeEvent,
  createInventoryDetachEvent,
  createInventoryIndividualizeEvent,
  createInventoryIssueEvent,
  createInventoryIssueManyEvent,
  createInventoryPlacementNodeMetadataEvent,
  createInventoryPlacementEvent,
  createInventoryLotMetadataEvent,
  createInventoryMarkMissingEvent,
  createInventoryOpeningEvent,
  createInventoryPackEvent,
  createInventoryPlaceEvent,
  createInventoryReceiptEvent,
  createInventoryReceiptManyEvent,
  createInventoryReclassificationEvent,
  createInventoryReclassificationManyEvent,
  createInventoryRevisionTransitionEvent,
  createInventoryRevisionTransitionDraft,
  createInventoryScrapEvent,
  createInventoryScrapManyEvent,
  createInventoryTraceabilityEvent,
  createInventoryTransferEvent,
  createInventoryTransferManyEvent,
  createInventoryTransformationEvent,
  createInventoryUnpackEvent,
  inventoryEventIdForOperation,
  type CreateInventoryCatalogPublicationInput,
  type CreateInventoryDeindividualizeInput,
  type CreateInventoryIndividualizeInput,
  type CreateInventoryIssueInput,
  type CreateInventoryIssueManyInput,
  type CreateInventoryPlacementNodeMetadataInput,
  type CreateInventoryPlacementInput,
  type CreateInventoryLotMetadataInput,
  type CreateInventoryOpeningInput,
  type CreateInventoryPackInput,
  type CreateInventoryReceiptInput,
  type CreateInventoryReceiptManyInput,
  type CreateInventoryReclassificationInput,
  type CreateInventoryReclassificationManyInput,
  type CreateInventoryScrapInput,
  type CreateInventoryScrapManyInput,
  type CreateInventoryTraceabilityInput,
  type CreateInventoryTransferInput,
  type CreateInventoryTransferManyInput,
  type CreateInventoryTransformationInput,
  type CreateInventoryUnpackInput,
  type InventoryCommandHeader,
  type InventoryTransferLine,
  type InventoryPlacementNodeMetadataInput,
  type InventoryLotMetadataInput,
  type InventoryTransformationLine,
} from "./commands.js";
import {
  assertInventoryRevisionTransitionPlanIntent,
  assertInventoryRevisionTransitionPlanCurrent,
  inventoryRevisionTransitionContextFromWorld,
  type InventoryRevisionTransitionPlan,
  type InventoryRevisionTransitionRequest,
} from "./revision-transitions.js";
import {
  assertInventoryScopedRevisionTransitionClaims,
  inventoryRevisionTransitionCatalogKeys,
  inventoryStorageSupportsScopedRevisionTransitions,
  readInventoryScopedRevisionTransitionContext,
  readInventoryScopedRevisionTransitionPlan,
} from "./scoped-revision-transitions.js";
import { createInventoryCorrectionEvent } from "./corrections.js";
import {
  inventoryDefinitionCorrectionOutcome,
  InventoryHistoricalReplayConflictError,
  type InventoryHistoricalReplayConflict,
} from "./historical-replay.js";
import {
  createInventoryHistoricalRepairEvent,
  InventoryHistoricalRepairMetadataError,
} from "./historical-repair.js";
import {
  captureInventoryHistoricalContext,
  inventoryHistoricalContextFromWorld,
  prepareInventoryHistoricalReplay,
  type InventoryHistoricalDependencies,
  type InventoryHistoricalPlanningContext,
} from "./historical-dependencies.js";
import {
  InventoryEventQueryDirection,
  inventoryOutgoingLotEventKey,
  inventoryEventDayKeys,
  queryInventoryProjectionEvents,
  type InventoryEventPage,
  type InventoryEventQuery,
} from "./event-query.js";
import {
  INVENTORY_RECORDED_DEFICIT_LOT_ID,
  inventoryRecordedDeficitPoolSelector,
  inventoryPositionIsDeficit,
} from "./deficits.js";
import {
  assertInventoryEpochMilliseconds,
  InventoryEventKind,
  InventoryTransferLifecycleAction,
  InventoryTraceabilityRelationAction,
  InventoryTraceabilityRelationKind,
  commitInventoryEvent,
  defineInventoryEvent,
  inventoryEventIntentFingerprint,
  inventoryRevisionTransitionDraftIntentFingerprint,
  type InventoryCommittedEvent,
  type InventoryEventDraft,
  type InventoryHistoricalAssertion,
  type InventoryHistoricalImpact,
  type InventoryStockEffect,
  type InventoryPositiveLayerProvenanceTransfer,
  type InventoryTraceabilityRelationChange,
} from "./events.js";
import {
  InventoryFungibilityReservationEffectKind,
  inventoryFungibilityScopeIdentity,
  normalizeInventoryFungibilityScope,
  planInventoryFungibilityPreview,
  planInventoryFungibilityRecordingAllocation,
  summarizeInventoryFungibility,
  type InventoryFungibilityAllocationLine,
  type InventoryFungibilityAllocationPlan,
  type InventoryFungibilityReservationEffect,
  type InventoryFungibilityScope,
  type InventoryFungibilitySummary,
  type PlanInventoryFungibilityAllocationInput,
} from "./fungibility.js";
import {
  addInventoryMeasurementTotals,
  inventoryMeasurementTotalsFitStorage,
  inventoryMeasurementTotalsAreZero,
  inventoryMeasurementTotalsFromVector,
  materializeInventoryMeasurementTotals,
  type InventoryMeasurementTotals,
} from "./measurement-totals.js";
import { inventoryMeasurementsConflictingAxis } from "./measurement-balance.js";
import {
  addExactQuantityDigits,
  InventoryQuantityRepresentationError,
  type ExactQuantityDigits,
} from "./quantity-storage.js";
import {
  inventoryMeasurementsCoverRequired,
  inventoryMeasurementVector,
  inventoryMeasurementAt,
  inventoryMeasurementsEqual,
  inventoryMeasurementsAreZero,
  inventoryMeasurementsFingerprint,
  negateInventoryMeasurements,
  nonNegativeInventoryMeasurements,
  subtractInventoryMeasurements,
  zeroInventoryMeasurements,
  type InventoryMeasurementVector,
} from "./measurements.js";
import {
  assertInventoryIdentity,
  inventoryPlacementNodeIdentity,
  inventoryLotIdentity,
  inventorySerialIdentity,
  inventoryStockPositionIdentity,
  inventoryTraceabilityNodeIdentity,
  normalizeInventoryStockPositionKey,
  InventoryStockWhereaboutsState,
  InventoryTraceabilityNodeKind,
  type InventoryPlacementNodeDefinition,
  type InventoryLotDefinition,
  type InventoryMetadata,
  type InventoryMetadataValue,
  type InventoryQualifiedDimension,
  type InventoryStockPosition,
  type InventoryStockPositionInput,
  type InventoryStockPositionKey,
  type InventoryTraceabilityNodeRef,
  type PartyId,
} from "./model.js";
import {
  inventoryPlacementAncestry,
  inventoryPlacementNodeIsWithin,
  inventoryPlacementParentNodeId,
  inventoryPlacementSubtreeNodeIds,
  type InventoryPlacementChange,
} from "./placement.js";
import {
  findInventoryPositions,
  InventoryDeficitPolicy,
  type InventoryProjectedPlacementNodeDefinition,
  type InventoryProjectedLotDefinition,
  type InventoryProjectionState,
} from "./projection.js";
import {
  compareQuantity,
  quantity,
  quantityEq,
  parseQuantity,
  quantityToDecimalString,
  quantityWholeMultipleCount,
  subtractQuantity,
  zeroQuantity,
  type Quantity,
} from "./quantity.js";
import {
  listInventoryPackagingRevisions,
  summarizeInventoryStock,
  summarizeInventoryStockPositions,
  type InventoryStockSummary,
  type ListInventoryPackagingRevisionsInput,
} from "./read-model.js";
import { readAfterInventoryFailure } from "./read-after-failure.js";
import {
  createInventorySparseRecord,
  inventorySparseRecordValue,
  setInventorySparseRecordValue,
} from "./sparse-record.js";
import {
  inventoryAmountForPrimaryAllocation,
  planInventoryAllocation,
  inventoryAllocationPoolFromWorld,
  inventoryAllocationPoolSelector,
  inventoryPolicyMovementRemainder,
  inventoryPolicyPositionMeasurement,
  InventoryPolicyTrialUnstorableError,
  inventoryPolicyMovementTrialFits,
  planInventoryAllocationInPool,
  planWorkingInventoryAllocation,
  resolveAllocationItemAndSelector,
  type ResolvedAllocationSelection,
  type PlanWorkingInventoryAllocationInput,
  type InventoryAllocationPolicyRequest,
  type InventoryPolicyAllocationLine,
  type InventoryPolicyAllocationPlan,
  type InventoryPolicyWorkingPool,
  type InventoryPolicyWorkingPosition,
  type InventoryPolicyWorkingRow,
  type InventoryWorkingPolicyAllocationPlan,
} from "./picking.js";
import {
  allocateInventoryReservation,
  createInventoryReservation,
  expireInventoryReservation,
  markInventoryReservationConsumed,
  normalizeReservationAllocations,
  refineInventoryReservation,
  releaseInventoryReservation,
  type InventoryReservation,
  type InventoryReservationAllocation,
  type NewInventoryReservation,
  inspectInventoryReservationFeasibility,
  type InventoryReservationFeasibilityReport,
} from "./reservations.js";
import {
  assertPositionInsideSelector,
  InventoryOptionalIdentityConstraintKind,
  inventoryStockPositionMatchesNormalizedSelector,
  inventoryStockSelectorIdentity,
  normalizeInventoryStockSelector,
  type InventoryOptionalIdentityConstraint,
  type InventoryQualifiedDimensionConstraint,
  type InventoryStockSelector,
} from "./selectors.js";
import {
  inventoryStorageSupportsEventQuery,
  inventoryStorageSupportsSegmentedPlacement,
  inventoryStorageSupportsSegmentedStockPlanning,
  type InventorySegmentedDirectContents,
  type InventorySegmentedStockPlanningCapability,
  type InventoryOperationRead,
  type InventoryOnceReadSnapshot,
  type InventoryPlacementNodeListOptions,
  type InventorySegmentedStockHead,
  type InventoryDurableStorage,
  type InventoryOperationReceipt,
  type InventorySegmentedPlacementStorageCapability,
} from "./storage.js";
import { readInventoryPublishedSegment } from "./segment-snapshot.js";
import type { InventorySegmentedPlacementReader } from "./segmented-placement.js";
import {
  createInMemoryInventorySegmentedPositionStore,
  inventoryStorageSupportsSegmentedPositions,
  inventoryStorageSupportsSegmentedStockEventCommit,
  readInventorySegmentedPositionSnapshot,
  type InventorySegmentedPositionReader,
  type InventorySegmentedResult,
} from "./segmented-state.js";
import {
  findInventoryWhereaboutsHistory,
  inventoryWhereaboutsLifecycles,
  type InventoryWhereaboutsHistoryQuery,
  type InventoryWhereaboutsLifecycle,
} from "./whereabouts.js";
import {
  createInventoryTransferDispatchEvent,
  createInventoryTransferPrepareEvent,
  createInventoryTransferReceiveEvent,
  createInventoryTransferReleaseEvent,
  inventoryTransferDispatchIntentFingerprint,
  inventoryTransferPrepareIntentFingerprint,
  assertInventoryTransferPrepareRetainedIntent,
  inventoryTransferReceiveIntentFingerprint,
  inventoryTransferReleaseIntentFingerprint,
  type CreateInventoryTransferPrepareEventInput,
  type InventoryTransfer,
  type InventoryTransferReceiveLineInput,
} from "./transfers.js";
import { inventoryPositionIsExpiredAt } from "./usability.js";
import type { InventoryWorldState } from "./world.js";
/** Default wall clock used when applications do not inject one. */
const systemInventoryClock: InventoryClock = {
  /** Return canonical current UTC time. */
  nowEpochMs: (): number => Date.now(),
};
/** Private runtime configuration retained for one InventoryOnce façade. */
interface InventoryOnceInternals {
  /** Complete configured catalogue for explicit canonical operations and genesis. */
  readonly configuredCatalog?: InventoryCatalog;
  /** Require the configured complete catalogue only on explicit full-world paths. */
  readonly catalog: InventoryCatalog;
  /** Durable staged storage. */
  readonly storage: InventoryDurableStorage;
  /** Record-time clock. */
  readonly clock: InventoryClock;
  /** Explicit negative-stock policy. */
  readonly deficitPolicy: InventoryDeficitPolicy;
}

/** Private internal configuration by public façade instance. */
const inventoryOnceInternals = new WeakMap<
  InventoryOnce,
  InventoryOnceInternals
>();

/** One published-world catalogue read kept on the same durable snapshot. */
export interface PublishedInventoryCatalogRead {
  /** Exact durable world supplying this catalogue. */
  readonly world: InventoryWorldState;
  /** Catalogue reconstructed only from that world's retained snapshot. */
  readonly catalog: InventoryCatalog;
}

/** Read one durable world and reconstruct its exact retained catalogue without application snapshot plumbing. */
export async function readPublishedInventoryCatalog(
  storage: InventoryDurableStorage
): Promise<PublishedInventoryCatalogRead> {
  const world = await storage.readWorld();
  return {
    world,
    catalog: inventoryCatalogFromSnapshot(world.catalog),
  };
}

/** Read one coherent public snapshot directly from fully published durable truth. */
export async function readPublishedInventorySnapshot(
  storage: InventoryDurableStorage,
  atEpochMs = systemInventoryClock.nowEpochMs()
): Promise<InventoryOnceReadSnapshotApi> {
  const world = await storage.readWorld();
  return new InventoryOnceReadSnapshotImplementation(
    world,
    inventoryCatalogFromSnapshot(world.catalog),
    atEpochMs
  );
}

/** Complete command header and prepared catalogue for publication only when durable truth differs. */
export interface PublishInventoryCatalogIfChangedInput extends InventoryCommandHeader {
  /** Durable InventoryOnce storage owning the published catalogue snapshot. */
  readonly storage: InventoryDurableStorage;
  /** Complete proposed catalogue retaining every current durable revision. */
  readonly catalog: InventoryCatalog;
  /** Optional deterministic record-time clock. */
  readonly clock?: InventoryClock;
}

/** Publish a complete catalogue with its full command attribution, retaining an exact receipt when unchanged. */
export async function publishInventoryCatalogIfChanged({
  storage, catalog, clock, ...header
}: PublishInventoryCatalogIfChangedInput): Promise<InventoryCatalogPublicationResult> {
  return commitInventoryCatalogOperation({
    storage, header, allowUnchanged: true,
    intentFingerprint: inventoryIntentFingerprint(["catalog-if-changed", inventoryEventIntentFingerprint(createInventoryCatalogPublicationEvent({ ...header, catalog }))]),
    ...(clock === undefined ? {} : { clock }),
    /** A complete declaration must retain the current catalogue, rather than silently rebasing it. */
    declaration: { kind: "complete", catalog },
  });
}

/** Append-only catalogue changes without the current catalogue repeated by callers. */
export type { InventoryCatalogExtension } from "./keyed-catalog-contract.js";

/** Inputs for rebasing one append-only catalogue extension onto current durable truth. */
export interface PublishInventoryCatalogExtensionInput
  extends Omit<PublishInventoryCatalogIfChangedInput, "catalog"> {
  /** New immutable revisions and active-pointer updates. */
  readonly extension: InventoryCatalogExtension;
  /** Bounded retry count when another catalogue publisher wins first. */
  readonly maxRevisionRetries?: number;
}

/** Rebase an append/activation declaration with the same full command header as the grouped interface. */
export function publishInventoryCatalogExtension({
  storage, clock, extension, maxRevisionRetries = 8, ...header
}: PublishInventoryCatalogExtensionInput): Promise<InventoryCatalogPublicationResult> {
  const intentFingerprint = inventoryCatalogExtensionIntentFingerprint({ ...header, extension });
  return commitInventoryCatalogOperation({
    storage, header, intentFingerprint, allowUnchanged: true, maxRevisionRetries,
    ...(clock === undefined ? {} : { clock }),
    /** Use the same immutable definition and active-pointer owners on every accepted head. */
    declaration: { kind: "extension", extension },
  });
}

/** Inputs for creating one application-facing InventoryOnce authority. */
export interface CreateInventoryOnceInput {
  /** Complete catalogue for explicit genesis or canonical adapters; keyed adapters resolve routine definitions directly. */
  readonly catalog?: InventoryCatalog;
  /** Durable staged storage adapter. */
  readonly storage: InventoryDurableStorage;
  /** Optional record-time clock. */
  readonly clock?: InventoryClock;
  /** Explicit negative-stock rule, defaulting to reject. */
  readonly deficitPolicy?: InventoryDeficitPolicy;
}

/** Common durable operation result fields. */
export interface InventoryOnceOperationResult {
  /** Frozen durable receipt. */
  readonly receipt: InventoryOperationReceipt;
  /** True when this operation already existed before this call. */
  readonly replayed: boolean;
}

/** Result for one resource/traceability/correction event command. */
export interface InventoryOnceEventResult extends InventoryOnceOperationResult {
  /** Committed immutable event. */
  readonly event: InventoryCommittedEvent;
  /** Exact durable shortfall when a policy command records a physical report. */
  readonly deficit?: InventoryOnceRecordedDeficit;
}

/** Result for one first-class physical transfer lifecycle mutation. */
export interface InventoryOnceTransferResult extends InventoryOnceEventResult {
  /** Current transfer truth after the committed/replayed transition. */
  readonly transfer: InventoryTransfer;
}

/** Prepare exact source stock under one durable physical transfer identity. */
export type InventoryOncePrepareTransferInput = Omit<
  CreateInventoryTransferPrepareEventInput,
  "catalog"
>;

/** Dispatch one prepared transfer into its configured transit placement. */
export interface InventoryOnceDispatchTransferInput
  extends InventoryCommandHeader {
  /** Transfer-lifecycle transferId value retained or supplied by this record. */ readonly transferId: string;
  /** Transfer-lifecycle carrierCustodianId value retained or supplied by this record. */ readonly carrierCustodianId?: PartyId;
}

/** Receive some/all remaining stock belonging only to one dispatched transfer. */
export interface InventoryOnceReceiveTransferInput
  extends InventoryCommandHeader {
  /** Transfer-lifecycle transferId value retained or supplied by this record. */ readonly transferId: string;
  /** Omit to receive every remaining line in full. */
  readonly lines?: readonly InventoryTransferReceiveLineInput[];
}

/** Release a prepared transfer before dispatch, restoring ordinary source availability. */
export interface InventoryOnceReleaseTransferInput
  extends InventoryCommandHeader {
  /** Transfer-lifecycle transferId value retained or supplied by this record. */ readonly transferId: string;
}

/** Exact first-class transfer lookup. */
export interface InventoryOnceFindTransferInput {
  /** Transfer-lifecycle transferId value retained or supplied by this record. */ readonly transferId: string;
}

/** Result for one reservation lifecycle command. */
export interface InventoryOnceReservationResult
  extends InventoryOnceOperationResult {
  /** Current reservation after the operation. */
  readonly reservation: InventoryReservation;
  /** Committed issue event when reservation consumption changed stock. */
  readonly event?: InventoryCommittedEvent;
}

/** Result for one physical-count lifecycle command. */
export interface InventoryOnceCountResult extends InventoryOnceOperationResult {
  /** Current count after the operation. */
  readonly count: InventoryCount;
  /** Committed discrepancy event when reconciliation changed stock. */
  readonly event?: InventoryCommittedEvent;
}

/** Catalogue publication command without repeated catalogue plumbing. */
export type InventoryOncePublishCatalogInput = Omit<
  CreateInventoryCatalogPublicationInput,
  "catalog"
>;

/** Normal receipt command without repeated catalogue plumbing. */
export type InventoryOnceReceiveInput = Omit<
  CreateInventoryReceiptInput,
  "catalog"
>;
/** Normal issue command without repeated catalogue plumbing. */
export type InventoryOnceIssueInput = Omit<
  CreateInventoryIssueInput,
  "catalog"
>;
/** Atomic multi-line receipt without repeated catalogue plumbing. */
export type InventoryOnceReceiveManyInput = Omit<
  CreateInventoryReceiptManyInput,
  "catalog"
>;
/** Atomic multi-position issue without repeated catalogue plumbing. */
export type InventoryOnceIssueManyInput = Omit<
  CreateInventoryIssueManyInput,
  "catalog"
>;
/** Normal direct-placement transfer command without repeated catalogue plumbing. */
export type InventoryOnceTransferInput = Omit<
  CreateInventoryTransferInput,
  "catalog"
>;
/** Atomic multi-position transfer without repeated catalogue plumbing. */
export type InventoryOnceTransferManyInput = Omit<
  CreateInventoryTransferManyInput,
  "catalog"
>;
/** Atomic conserved split/merge/reclassification without repeated catalogue plumbing. */
export type InventoryOnceReclassifyManyInput = Omit<
  CreateInventoryReclassificationManyInput,
  "catalog"
>;
/** Commit a frozen preview against exactly the world that was reviewed. */
export interface InventoryOnceTransitionRevisionInput extends InventoryCommandHeader {
  /** Complete preview whose source rows and mapping were reviewed before commit. */
  readonly plan: InventoryRevisionTransitionPlan;
}

/** Split one exact fungible unit into a new current serial identity. */
export type InventoryOnceIndividualizeInput = Omit<
  CreateInventoryIndividualizeInput,
  "catalog"
>;
/** Merge one exact serial identity back into otherwise identical fungible stock. */
export type InventoryOnceDeindividualizeInput = Omit<
  CreateInventoryDeindividualizeInput,
  "catalog"
>;

/** Normal pack command without repeated catalogue plumbing. */
export type InventoryOncePackInput = Omit<CreateInventoryPackInput, "catalog">;
/** Normal unpack command without repeated catalogue plumbing. */
export type InventoryOnceUnpackInput = Omit<
  CreateInventoryUnpackInput,
  "catalog"
>;
/** Normal transformation command without repeated catalogue plumbing. */
export type InventoryOnceTransformationInput = Omit<
  CreateInventoryTransformationInput,
  "catalog"
>;
/** Normal scrap command without repeated catalogue plumbing. */
export type InventoryOnceScrapInput = Omit<
  CreateInventoryScrapInput,
  "catalog"
>;
/** Atomic multi-position scrap without repeated catalogue plumbing. */
export type InventoryOnceScrapManyInput = Omit<
  CreateInventoryScrapManyInput,
  "catalog"
>;
/** Normal lot-metadata assertion without repeated catalogue plumbing. */
export type InventoryOnceDefineLotInput = Omit<
  CreateInventoryLotMetadataInput,
  "catalog"
>;

/** Inputs for append-only correction of current lot metadata without reconstructing its root event. */
export interface InventoryOnceCorrectLotInput extends InventoryCommandHeader {
  /** Stable item owning the item-scoped lot. */
  readonly itemId: string;
  /** Stable lot/batch identity. */
  readonly lotId: string;
  /** Correct current lot metadata, or omit it when the retained assertion was entirely wrong. */
  readonly lot?: InventoryLotMetadataInput;
}

/** Normal placement-node metadata assertion without repeated catalogue plumbing. */
export type InventoryOnceDefinePlacementNodeInput = Omit<
  CreateInventoryPlacementNodeMetadataInput,
  "catalog"
>;

/** Inputs for append-only correction of current placement-node metadata/policy. */
export interface InventoryOnceCorrectPlacementNodeInput
  extends InventoryCommandHeader {
  /** Stable generic placement-node identity. */
  readonly nodeId: string;
  /** Correct current metadata, or omission when the retained assertion was entirely wrong. */
  readonly placementNode?: InventoryPlacementNodeMetadataInput;
}

/** Optional optimistic direct-parent expectation for one topology move. */
export type InventoryExpectedPlacementParent = string | null;

/** Inputs for moving one node beneath another without rewriting descendant stock. */
export interface InventoryOnceMovePlacementInput extends InventoryCommandHeader {
  /** Node whose direct placement changes. */
  readonly nodeId: string;
  /** Destination node accepting this node. */
  readonly into: string;
  /** Optional optimistic parent expectation; null means currently unplaced. */
  readonly expectedParent?: InventoryExpectedPlacementParent;
  /** Optional metadata/policy assertion for the moved node. */
  readonly node?: InventoryPlacementNodeMetadataInput;
  /** Optional metadata/policy assertion for the destination node. */
  readonly destination?: InventoryPlacementNodeMetadataInput;
}

/** Inputs for removing one node from its current parent without changing descendants. */
export interface InventoryOnceUnplaceInput extends InventoryCommandHeader {
  /** Node becoming an unplaced/root node. */
  readonly nodeId: string;
  /** Optional optimistic parent expectation; null means currently unplaced. */
  readonly expectedParent?: InventoryExpectedPlacementParent;
  /** Optional metadata/policy assertion for the moved node. */
  readonly node?: InventoryPlacementNodeMetadataInput;
}

/** Inputs for emptying one node's direct stock and child nodes into another node. */
export interface InventoryOnceMovePlacementContentsInput
  extends InventoryCommandHeader {
  /** Node whose direct contents are moved out. */
  readonly nodeId: string;
  /** Destination receiving every direct stock row and direct child node. */
  readonly into: string;
}

/** Inputs for issuing every current stock row in one placement subtree. */
export interface InventoryOnceIssuePlacementContentsInput
  extends InventoryCommandHeader {
  /** Root node whose current direct and nested stock leaves inventory together. */
  readonly nodeId: string;
}

/** Inputs for destroying every current stock row in one placement subtree. */
export interface InventoryOnceScrapPlacementContentsInput
  extends InventoryCommandHeader {
  /** Root node whose current direct and nested stock is destroyed together. */
  readonly nodeId: string;
}

/** Inputs for applying one stock status to every current row in a placement subtree. */
export interface InventoryOnceChangePlacementContentsStatusInput
  extends InventoryCommandHeader {
  /** Root node whose current direct and nested stock changes status together. */
  readonly nodeId: string;
  /** New explicit status applied to every direct and nested stock row. */
  readonly toStatusId: string;
}

/** Inputs for clearing stock status from every current row in a placement subtree. */
export interface InventoryOnceClearPlacementContentsStatusInput
  extends InventoryCommandHeader {
  /** Root node whose current direct and nested stock loses its status together. */
  readonly nodeId: string;
}

/** Read-side native allocation preview with optional authority-time override. */
export interface InventoryOncePlanAllocationInput
  extends InventoryAllocationPolicyRequest {
  /** Physical authority time for lot/placement-ancestry expiry; defaults to the façade clock. */
  readonly atEpochMs?: number;
  /** Claim-book authority time; defaults to the physical authority time. */
  readonly reservationAtEpochMs?: number;
}

/** Common header plus native FIFO/FEFO allocation policy for one physical movement. */
export interface InventoryOncePolicyMovementInput
  extends InventoryCommandHeader,
    InventoryAllocationPolicyRequest {
  /** Explicit unallocated position used only when Record mode must persist policy shortfall. */
  readonly deficitPosition?: InventoryStockPositionInput;
}

/** Native FIFO/FEFO issue/dispense request. */
export type InventoryOnceIssueByPolicyInput = InventoryOncePolicyMovementInput;

/** One independently identified request inside an atomic multi-request policy command. */
export type InventoryOncePolicyBatchRequest = Omit<
  InventoryAllocationPolicyRequest,
  "reservationId" | "allowAllocatedStock"
> & {
  /** Stable caller identity used to recover this request's exact frozen allocation. */
  readonly requestId: string;
  /** Optional stable result group joining several exact subrequests for one caller line. */
  readonly groupId?: string;
  /** Explicit unallocated position used only when Record mode must persist this request shortfall. */
  readonly deficitPosition?: InventoryStockPositionInput;
};

/** Common header for one atomic group of independently identified policy requests. */
export interface InventoryOncePolicyBatchInput extends InventoryCommandHeader {
  /** Non-empty requests planned in this exact order against one evolving frozen world. */
  readonly requests: readonly InventoryOncePolicyBatchRequest[];
}

/** Native atomic FIFO/FEFO issue across multiple requests/items. */
export type InventoryOnceIssueManyByPolicyInput = InventoryOncePolicyBatchInput;

/** Native FIFO/FEFO transfer request from one source direct placement to one destination. */
export interface InventoryOnceTransferByPolicyInput
  extends InventoryOncePolicyMovementInput {
  /** Destination direct placement; the selector must resolve one source direct placement. */
  readonly toPlacementNodeId: string;
}

/** Native atomic FIFO/FEFO transfer across multiple requests/items. */
export interface InventoryOnceTransferManyByPolicyInput
  extends InventoryOncePolicyBatchInput {
  /** One destination shared by every exact selected source line. */
  readonly toPlacementNodeId: string;
}

/** One exact source allocation retained for an identified policy-batch request. */
export interface InventoryOncePolicyBatchAllocationLine {
  /** Exact validated source position present in the committed event. */
  readonly position: InventoryStockPositionKey;
  /** Canonical identity of that exact source position. */
  readonly positionIdentity: string;
  /** Exact measured/package amount assigned to this request and source position. */
  readonly amount: InventoryAmount;
  /** Exact positive primary quantity assigned to this request. */
  readonly allocatedPrimary: Quantity;
  /** FIFO layer age frozen while planning the durable operation. */
  readonly layerStartedAtEpochMs: number;
  /** Effective expiry used by FEFO when known. */
  readonly expiresAtEpochMs?: number;
}

/** Exact durable shortfall posted as a signed debit at its source. */
export interface InventoryOnceRecordedDeficit {
  /** Exact position receiving the negative shortfall effect, which can settle against an existing balance. */
  readonly position: InventoryStockPositionKey;
  /** Positive reported amount that the negative posting represents. */
  readonly amount: InventoryAmount;
  /** Exact positive primary shortfall represented by this deficit. */
  readonly primary: Quantity;
}

/** Exact frozen allocation for one caller request inside a policy batch. */
export interface InventoryOncePolicyBatchAllocation {
  /** Stable request identity supplied by the caller. */
  readonly requestId: string;
  /** Stable result group, defaulting to requestId when the caller omitted one. */
  readonly groupId: string;
  /** Exact source lines assigned to only this request. */
  readonly lines: readonly InventoryOncePolicyBatchAllocationLine[];
  /** Durable unallocated shortfall recorded under Record mode. */
  readonly deficit?: InventoryOnceRecordedDeficit;
}

/** Replay-safe aggregate of several exact policy subrequests for one caller result line. */
export interface InventoryOncePolicyBatchAllocationGroup {
  /** Stable caller result-group identity. */
  readonly groupId: string;
  /** Ordered request identities contributing to this group. */
  readonly requestIds: readonly string[];
  /** Exact validated source lines attributed to the complete group. */
  readonly lines: readonly InventoryOncePolicyBatchAllocationLine[];
}

/** One atomic event plus replay-safe per-request allocation evidence. */
export interface InventoryOncePolicyBatchResult
  extends InventoryOnceEventResult {
  /** Frozen exact allocations recovered from immutable event metadata on first call or replay. */
  readonly allocations: readonly InventoryOncePolicyBatchAllocation[];
  /** Frozen allocations regrouped by caller-supplied group identity. */
  readonly allocationGroups: readonly InventoryOncePolicyBatchAllocationGroup[];
}

/** Hypothetical issue at one revision, without a receipt or publication. */
export interface InventoryOncePolicyBatchPreview extends Pick<InventoryOncePolicyBatchResult, "event" | "allocations" | "allocationGroups"> {
  /** Published revision used for the entire quote. Holds are judged at quote time and can expire before it advances. */
  readonly worldRevision: number;
}

/** Native FIFO/FEFO physical scrap request; may explicitly include allocated stock. */
export type InventoryOnceScrapByPolicyInput = InventoryOncePolicyMovementInput;

/** Native heterogeneous package opening without repeated catalogue/projection plumbing. */
export type InventoryOnceOpenCompositionInput = Omit<
  CreateInventoryCompositionOpenEventInput,
  "catalog" | "projection"
>;

/** Read-side exact collection summary request. */
export interface InventoryOnceCollectionSummaryInput {
  /** Exact immutable collection revision to summarize. */
  readonly collectionRevisionId: InventoryCollectionRevisionId;
  /** Optional common stock dimensions such as placement/status/owner. */
  readonly scope?: InventoryCollectionStockScope;
}

/** Read-side exact fungibility summary request. */
export interface InventoryOnceFungibilitySummaryInput {
  /** Exact immutable pool revision to summarize. */
  readonly fungibilityRevisionId: InventoryFungibilityRevisionId;
  /** Optional common stock dimensions such as placement/status/owner. */
  readonly scope?: InventoryFungibilityScope;
}

/** Read-side common-basis allocation preview with optional authority-time override. */
export interface InventoryOncePlanFungibilityInput {
  /** Exact immutable pool revision used for all conversions. */
  readonly fungibilityRevisionId: InventoryFungibilityRevisionId;
  /** Exact requested quantity in the pool basis unit. */
  readonly requested: Quantity;
  /** FIFO or FEFO ordering across all member positions. */
  readonly method: InventoryAllocationPolicyRequest["method"];
  /** Optional common stock dimensions such as one source direct placement. */
  readonly scope?: InventoryFungibilityScope;
  /** Physical authority time for use-by; defaults to the façade clock. */
  readonly atEpochMs?: number;
  /** Claim-book authority time; defaults to the physical authority time. */
  readonly reservationAtEpochMs?: number;
  /** Preview depletion or one exact direct-placement transfer. */
  readonly reservationEffect?: InventoryFungibilityReservationEffect;
  /** Explicit override permitting expired member stock. */
  readonly allowExpiredLots?: boolean;
  /** Physical-truth override permitting exactly allocated positions. */
  readonly allowAllocatedStock?: boolean;
}

/** Common immutable header plus exact revision-frozen pool allocation request. */
export interface InventoryOnceFungibilityMovementInput
  extends InventoryCommandHeader {
  /** Exact immutable pool revision; active pointers are never resolved during retry. */
  readonly fungibilityRevisionId: InventoryFungibilityRevisionId;
  /** Exact requested quantity in the pool basis unit. */
  readonly requested: Quantity;
  /** FIFO or FEFO ordering across all member positions. */
  readonly method: InventoryAllocationPolicyRequest["method"];
  /** Optional common stock dimensions such as one source direct placement. */
  readonly scope?: InventoryFungibilityScope;
  /** Explicit override permitting expired member stock. */
  readonly allowExpiredLots?: boolean;
  /** Physical-truth override permitting exactly allocated positions. */
  readonly allowAllocatedStock?: boolean;
}

/** Revision-frozen mutual-fungibility issue/dispense request. */
export type InventoryOnceIssueFungibleInput =
  InventoryOnceFungibilityMovementInput;

/** Revision-frozen mutual-fungibility transfer request. */
export interface InventoryOnceTransferFungibleInput
  extends InventoryOnceFungibilityMovementInput {
  /** Destination direct placement; scope must name exactly one source direct placement. */
  readonly toPlacementNodeId: string;
}

/** Revision-frozen physical scrap request over mutually fungible members. */
export type InventoryOnceScrapFungibleInput =
  InventoryOnceFungibilityMovementInput;

/** Opening assertion available only while correcting/importing retained migration facts. */
export type InventoryOnceOpeningReplacementInput = Omit<
  CreateInventoryOpeningInput,
  "catalog" | "operationId"
>;

/** Shared fields for one named dimension-only stock change. */
export interface InventoryOnceDimensionChangeInput
  extends InventoryCommandHeader {
  /** Exact source position before the named dimension changes. */
  readonly from: InventoryStockPositionInput;
  /** Exact amount changing classification. */
  readonly amount: InventoryAmount;
  /** Optional exact item revision; defaults to active/package revision. */
  readonly itemRevisionId?: string;
}

/** Inputs for intentionally removing stock from a known placement without issuing it. */
export type InventoryOnceDetachInput = InventoryOnceDimensionChangeInput;

/** Inputs for placing currently detached/missing stock at one known node. */
export interface InventoryOncePlaceInput
  extends InventoryOnceDimensionChangeInput {
  /** New exact direct placement node. */
  readonly into: string;
}

/** Inputs for classifying stock as genuinely missing while it remains accounted-for inventory. */
export type InventoryOnceMarkMissingInput = InventoryOnceDimensionChangeInput;

/** Inputs for changing only stock status/disposition. */
export interface InventoryOnceChangeStatusInput
  extends InventoryOnceDimensionChangeInput {
  /** New explicit stock status. */
  readonly toStatusId: string;
}

/** Inputs for removing the current stock status while preserving every other dimension. */
export type InventoryOnceClearStatusInput = InventoryOnceDimensionChangeInput;

/** Inputs for changing only legal/economic ownership. */
export interface InventoryOnceChangeOwnerInput
  extends InventoryOnceDimensionChangeInput {
  /** New owner party. */
  readonly toOwnerId: PartyId;
}

/** Inputs for removing the current owner while preserving every other dimension. */
export type InventoryOnceClearOwnerInput = InventoryOnceDimensionChangeInput;

/** Inputs for changing only physical custody/possession. */
export interface InventoryOnceChangeCustodianInput
  extends InventoryOnceDimensionChangeInput {
  /** New custodian/possessor party. */
  readonly toCustodianId: PartyId;
}

/** Inputs for removing the current custodian while preserving every other dimension. */
export type InventoryOnceClearCustodianInput =
  InventoryOnceDimensionChangeInput;

/** Inputs for changing only disposition authority. */
export interface InventoryOnceChangeDispositionAuthorityInput
  extends InventoryOnceDimensionChangeInput {
  /** New party entitled to decide use/disposal. */
  readonly toDispositionAuthorityId: PartyId;
}

/** Inputs for removing the current disposition authority while preserving every other dimension. */
export type InventoryOnceClearDispositionAuthorityInput =
  InventoryOnceDimensionChangeInput;

/** Inputs for setting one item-defined qualified stock dimension. */
export interface InventoryOnceChangeQualifiedDimensionInput
  extends InventoryOnceDimensionChangeInput {
  /** Item-defined extra dimension. */
  readonly dimensionId: string;
  /** New value in that dimension. */
  readonly toValueId: string;
}

/** Inputs for removing one currently present item-defined qualified dimension. */
export interface InventoryOnceClearQualifiedDimensionInput
  extends InventoryOnceDimensionChangeInput {
  /** Item-defined extra dimension to remove. */
  readonly dimensionId: string;
}

/** Shared fields for one explicit traceability relation change. */
export interface InventoryOnceRelationInput extends InventoryCommandHeader {
  /** Child/subject/transformation-input node. */
  readonly from: InventoryTraceabilityNodeRef;
  /** Parent/object/transformation-output node. */
  readonly to: InventoryTraceabilityNodeRef;
}

/** One corrected physical-count statement used to derive a count-adjustment replacement. */
export interface InventoryOnceCountAdjustmentReplacementLine {
  /** Exact stock row whose observation was wrong. */
  readonly position: InventoryStockPositionKey;
  /** Stock expected from committed movements through the corrected observation time. */
  readonly expectedAtObservation: InventoryMeasurementVector;
  /** Correct physical measurements that should have been observed. */
  readonly observed: InventoryMeasurementVector;
}

/** Declarative replacement for one retained count discrepancy event. */
export interface InventoryOnceCountAdjustmentReplacementInput
  extends Omit<InventoryCommandHeader, "operationId"> {
  /** Correct expected/observed rows; InventoryOnce derives signed discrepancy effects. */
  readonly lines: readonly InventoryOnceCountAdjustmentReplacementLine[];
}

/** Opaque replacement assertion returned by the declarative correction planner. */
export interface InventoryOnceReplacementPlan {
  /** Human-readable event kind or omit marker without exposing journal internals. */
  readonly kind: InventoryEventKind | "omit";
}

/** Planner passed into a correction callback so replacements use the same normal verbs. */
export interface InventoryOnceReplacementPlans {
  /** Say the retained root assertion never happened; correction derives its exact inverse. */
  omit(): InventoryOnceReplacementPlan;
  /** Plan a replacement opening/migration assertion. */
  opening(
    input: InventoryOnceOpeningReplacementInput
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement receipt assertion. */
  receive(
    input: Omit<InventoryOnceReceiveInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement issue assertion. */
  issue(
    input: Omit<InventoryOnceIssueInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement direct-placement transfer assertion. */
  transfer(
    input: Omit<InventoryOnceTransferInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement intentional detach without issuing stock. */
  detach(
    input: Omit<InventoryOnceDetachInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement placement/recovery of detached or missing stock. */
  place(
    input: Omit<InventoryOncePlaceInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement missing-stock classification. */
  markMissing(
    input: Omit<InventoryOnceMarkMissingInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement status-only reclassification. */
  changeStatus(
    input: Omit<InventoryOnceChangeStatusInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement that clears stock status. */
  clearStatus(
    input: Omit<InventoryOnceClearStatusInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement owner-only reclassification. */
  changeOwner(
    input: Omit<InventoryOnceChangeOwnerInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement that clears legal/economic owner. */
  clearOwner(
    input: Omit<InventoryOnceClearOwnerInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement custodian-only reclassification. */
  changeCustodian(
    input: Omit<InventoryOnceChangeCustodianInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement that clears custodian/possessor. */
  clearCustodian(
    input: Omit<InventoryOnceClearCustodianInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement disposition-authority-only reclassification. */
  changeDispositionAuthority(
    input: Omit<InventoryOnceChangeDispositionAuthorityInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement that clears disposition authority. */
  clearDispositionAuthority(
    input: Omit<InventoryOnceClearDispositionAuthorityInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement item-defined qualified-dimension change. */
  changeQualifiedDimension(
    input: Omit<InventoryOnceChangeQualifiedDimensionInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement that removes one qualified dimension. */
  clearQualifiedDimension(
    input: Omit<InventoryOnceClearQualifiedDimensionInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement that gives one fungible unit a new serial/embodied-node identity. */
  individualize(
    input: Omit<InventoryOnceIndividualizeInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement that merges one exact serial back into fungible stock. */
  deindividualize(
    input: Omit<InventoryOnceDeindividualizeInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement atomic conserved split/merge/reclassification. */
  reclassifyMany(
    input: Omit<InventoryOnceReclassifyManyInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Replace an earlier prospective definition transition using one previously reviewed exact plan. */
  revisionTransition(
    input: Omit<InventoryOnceTransitionRevisionInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement pack assertion. */
  pack(
    input: Omit<InventoryOncePackInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement unpack assertion. */
  unpack(
    input: Omit<InventoryOnceUnpackInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement transformation assertion. */
  transform(
    input: Omit<InventoryOnceTransformationInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement scrap assertion. */
  scrap(
    input: Omit<InventoryOnceScrapInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement standalone placement-node metadata assertion. */
  placementNodeMetadata(
    input: Omit<InventoryOnceDefinePlacementNodeInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement standalone lot-metadata assertion. */
  lotMetadata(
    input: Omit<InventoryOnceDefineLotInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement physical-count discrepancy from corrected expected/observed rows. */
  countAdjustment(
    input: InventoryOnceCountAdjustmentReplacementInput
  ): InventoryOnceReplacementPlan;
  /** Plan one exact replacement direct-parent transition. */
  placement(
    input: Omit<CreateInventoryPlacementInput, "catalog" | "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement association add. */
  associate(
    input: Omit<InventoryOnceRelationInput, "operationId">
  ): InventoryOnceReplacementPlan;
  /** Plan a replacement association removal. */
  disassociate(
    input: Omit<InventoryOnceRelationInput, "operationId">
  ): InventoryOnceReplacementPlan;
}

/** Inputs for append-only correction/supersession of one retained root event. */
export interface InventoryOnceCorrectInput extends InventoryCommandHeader {
  /** Root event whose current assertion is wrong/incomplete. */
  readonly correctsEventId: string;
  /** Declarative replacement built from normal stock verbs. */
  readonly replaceWith: (
    plans: InventoryOnceReplacementPlans
  ) => InventoryOnceReplacementPlan;
}

/** Valid side-effect-free correction preview against one exact published revision. */
export interface InventoryOnceValidCorrectionPlan {
  /** Discriminator proving this plan reached one coherent corrected history. */
  readonly valid: true;
  /** Published world revision from which the plan was derived. */
  readonly basedOnWorldRevision: number;
  /** Exact uncommitted correction event that normal `stock.correct` would publish. */
  readonly event: InventoryEventDraft;
  /** Typed replay consequences retained on the correction event. */
  readonly impact: InventoryHistoricalImpact;
}

/** Side-effect-free correction preview whose historical replay is not coherent. */
export interface InventoryOnceInvalidCorrectionPlan {
  /** Discriminator proving nothing can be committed from this result. */
  readonly valid: false;
  /** Published world revision from which the conflict was derived. */
  readonly basedOnWorldRevision: number;
  /** Structured exact replay failure. */
  readonly conflict: InventoryHistoricalReplayConflict;
}

/** Side-effect-free correction planning result. */
export type InventoryOnceCorrectionPlan =
  | InventoryOnceValidCorrectionPlan
  | InventoryOnceInvalidCorrectionPlan;

/** Historical physical-verb planner plus safe references to prior bundle assertions.
 * Prospective item-revision transitions are intentionally excluded from late-history assertions.
 */
export type InventoryOnceHistoricalAssertionPlans = Omit<
  InventoryOnceReplacementPlans,
  "revisionTransition"
> & {
  /** Read one prior assertion's exact consumed/source position by negative-effect order. */
  inputOf(assertionId: string, index?: number): InventoryStockPositionInput;
  /** Read one prior assertion's exact produced/destination position by positive-effect order. */
  outputOf(assertionId: string, index?: number): InventoryStockPositionInput;
};

/** One stable ordinary assertion to insert into effective physical history. */
export interface InventoryOnceHistoricalAssertionInput {
  /** Stable identity used for audit and later append-only omission/replacement. */
  readonly assertionId: string;
  /** Optional retained/effective event after which this assertion must replay. */
  readonly afterEventId?: string;
  /** Build one ordinary assertion from the existing correction-plan verbs. */
  readonly assert: (
    plans: InventoryOnceHistoricalAssertionPlans
  ) => InventoryOnceReplacementPlan;
}

/** Inputs for one atomic append-only late-history repair bundle. */
export interface InventoryOnceHistoricalRepairInput extends InventoryCommandHeader {
  /** Late assertions that must become coherent together. */
  readonly assertions: readonly InventoryOnceHistoricalAssertionInput[];
  /** Earlier embedded assertion identities removed from latest effective history. */
  readonly omittedAssertionIds?: readonly string[];
}

/** Coherent side-effect-free late-history repair plan. */
export interface InventoryOnceValidHistoricalRepairPlan {
  /** Discriminator proving this bundle replays coherently. */
  readonly valid: true;
  /** Published world revision against which the bundle was planned. */
  readonly basedOnWorldRevision: number;
  /** Exact uncommitted repair envelope. */
  readonly event: InventoryEventDraft;
  /** Typed affected-event and historical-deficit consequences. */
  readonly impact: InventoryHistoricalImpact;
}

/** Late-history repair plan that cannot be coherently replayed. */
export interface InventoryOnceInvalidHistoricalRepairPlan {
  /** Discriminator proving this bundle cannot be committed. */
  readonly valid: false;
  /** Published world revision against which the conflict was derived. */
  readonly basedOnWorldRevision: number;
  /** Structured deterministic replay failure. */
  readonly conflict: InventoryHistoricalReplayConflict;
}

/** Side-effect-free atomic late-history repair result. */
export type InventoryOnceHistoricalRepairPlan =
  | InventoryOnceValidHistoricalRepairPlan
  | InventoryOnceInvalidHistoricalRepairPlan;

/** Inputs for creating one broad/exact inventory reservation. */
export type InventoryOnceReserveInput = NewInventoryReservation;

/** Inputs for narrowing one active reservation scope. */
export interface InventoryOnceRefineReservationInput {
  /** Stable lifecycle retry identity. */
  readonly operationId: string;
  /** Reservation being narrowed. */
  readonly reservationId: string;
  /** New no-broader eligible-stock scope. */
  readonly selector: InventoryStockSelector;
  /** Lifecycle occurrence time. */
  readonly occurredAtEpochMs: number;
}

/** Inputs for binding one reservation to exact positions. */
export interface InventoryOnceAllocateReservationInput {
  /** Stable lifecycle retry identity. */
  readonly operationId: string;
  /** Reservation being allocated. */
  readonly reservationId: string;
  /** Exact position quantities totaling the request. */
  readonly allocations: readonly InventoryReservationAllocation[];
  /** Lifecycle occurrence time. */
  readonly occurredAtEpochMs: number;
}

/** Inputs for binding one claim by native FIFO/FEFO selection. */
export interface InventoryOnceAllocateReservationByPolicyInput {
  /** Stable lifecycle retry identity. */
  readonly operationId: string;
  /** Reservation being allocated/reallocated. */
  readonly reservationId: string;
  /** Lifecycle operation occurrence/selection time. */
  readonly occurredAtEpochMs: number;
  /** FIFO or FEFO ordering used to choose exact positions. */
  readonly method: InventoryAllocationPolicyRequest["method"];
  /** Explicit override permitting expired lots in the allocation. */
  readonly allowExpiredLots?: boolean;
}

/** Inputs for releasing/expiring one reservation. */
export interface InventoryOnceCloseReservationInput {
  /** Stable lifecycle retry identity. */
  readonly operationId: string;
  /** Reservation being closed. */
  readonly reservationId: string;
  /** Lifecycle occurrence time. */
  readonly occurredAtEpochMs: number;
}

/** One exact measured fulfillment line for consuming an allocated reservation. */
export interface InventoryReservationFulfillmentLine {
  /** Exact allocated source position. */
  readonly from: InventoryStockPositionKey;
  /** Exact amount actually issued, including required independent measurements. */
  readonly amount: InventoryAmount;
}

/** Inputs for atomically issuing stock and consuming one allocated reservation. */
export interface InventoryOnceConsumeReservationInput
  extends InventoryCommandHeader {
  /** Reservation being fulfilled. */
  readonly reservationId: string;
  /** Exact measured issue lines; reservation-axis totals must match allocations exactly. */
  readonly fulfillment: readonly InventoryReservationFulfillmentLine[];
}

/** Inputs for consuming the current exact reservation allocation directly. */
export interface InventoryOnceConsumeAllocatedReservationInput
  extends InventoryCommandHeader {
  /** Active allocated reservation being fulfilled exactly. */
  readonly reservationId: string;
}

/**
 * Inputs for one complete movement-safe absolute count of one exact physical bucket.
 * A transfer-bound bucket may be observed unchanged; a nonzero discrepancy is rejected
 * before the count publishes because only the transfer lifecycle can change its stock.
 */
export interface InventoryOnceReplaceAbsoluteCountInput {
  /** Stable identity of the retained physical-count row. */
  readonly countId: string;
  /** Stable identity for the complete start/observe/reconcile command. */
  readonly operationId: string;
  /** Optional exact item revision; omitted means freeze the active revision on first use. */
  readonly itemRevisionId?: string;
  /** Candidate scope that must currently resolve to at most one non-zero exact position. */
  readonly selector: InventoryStockSelector;
  /** Exact observed measurements; omission means the selected bucket was observed as zero. */
  readonly observedMeasurements?: InventoryMeasurementVector;
  /** Exact bucket used when the candidate scope currently contains no non-zero position. */
  readonly positionWhenEmpty?: InventoryStockPositionKey;
  /** Time the immediate count, observation, and approval physically occurred. */
  readonly occurredAtEpochMs: number;
  /** Actor responsible for and approving the count. */
  readonly actorId?: PartyId;
  /** Application/source row requesting this replacement. */
  readonly sourceReference?: string;
  /** Human reason for the discrepancy reconciliation. */
  readonly reason?: string;
  /** Extra application facts that do not change count math. */
  readonly metadata?: InventoryMetadata;
}

/** Inputs for opening one movement-safe physical count. */
export interface InventoryOnceStartCountInput {
  /** Stable count identity. */
  readonly countId: string;
  /** Stable creation retry identity. */
  readonly operationId: string;
  /** Optional exact item revision; defaults to selector item's active revision. */
  readonly itemRevisionId?: string;
  /** Complete stock scope staff promise to observe. */
  readonly selector: InventoryStockSelector;
  /** Time count work started. */
  readonly startedAtEpochMs: number;
  /** Actor responsible for the count. */
  readonly actorId?: PartyId;
  /** Application/source row requesting this count. */
  readonly sourceReference?: string;
  /** Extra application metadata. */
  readonly metadata?: NewInventoryReservation["metadata"];
}

/** Inputs for recording one complete physical-count observation. */
export interface InventoryOnceObserveCountInput {
  /** Stable lifecycle retry identity. */
  readonly operationId: string;
  /** Started count being observed. */
  readonly countId: string;
  /** Time physical observation completed. */
  readonly observedAtEpochMs: number;
  /** Complete non-zero observed rows; omitted eligible rows mean observed zero. */
  readonly observations: readonly InventoryCountObservationLine[];
}

/** Inputs for reconciling one observed count without erasing later movements. */
export interface InventoryOnceReconcileCountInput {
  /** Stable completion/reconciliation retry identity. */
  readonly operationId: string;
  /** Observed count being completed. */
  readonly countId: string;
  /** Time reconciliation was approved/recorded. */
  readonly completedAtEpochMs: number;
  /** Optional actor approving reconciliation. */
  readonly actorId?: PartyId;
  /** Optional human reason for discrepancy adjustment. */
  readonly reason?: string;
}

/** Inputs for abandoning one non-terminal count. */
export type InventoryOnceAbandonCountInput = Omit<
  AbandonInventoryCountInput,
  "book"
>;

/** Coherent item metadata for clinical unit selection and package inspection. */
export interface InventoryOnceItemCatalogInspection {
  /** Stable selected item identity. */
  readonly itemId: string;
  /** Shared published revision supplying all returned definitions. */
  readonly worldRevision: number;
  /** Last committed journal sequence at this revision. */
  readonly recordSequence: number;
  /** Published active definition; absent when the item has not been declared. */
  readonly activeItem?: InventoryItemDefinitionRevision;
  /** All retained revisions of this one item, sorted by revision identity. */
  readonly itemRevisions: readonly InventoryItemDefinitionRevision[];
  /** All retained exact packages for the selected item's revisions. */
  readonly packagingRevisions: readonly InventoryPackagingDefinitionRevision[];
  /** Requested source-package compositions, including retained inactive revisions. */
  readonly compositions: readonly InventoryCompositionDefinitionRevision[];
  /** Exact item revisions named by those composition output lines. */
  readonly compositionOutputItemRevisions: readonly InventoryItemDefinitionRevision[];
  /** Readonly selected lookup for internal unit/amount integration, without a complete catalogue snapshot. */
  readonly lookup: InventoryCatalogLookup;
}

/** Append immutable catalogue definitions or change their active selections through the normal façade. */
export interface InventoryOnceExtendCatalogInput extends InventoryCommandHeader {
  /** New retained revisions and explicit active revision choices. */
  readonly extension: InventoryCatalogExtension;
}

/** Grouped catalogue publication and selected definition reads for normal application callers. */
export interface InventoryOnceCatalogApi {
  /** Read coherent metadata for one item without requiring storage or keyed-index arguments. */
  inspectItem(input: InventoryOnceInspectItemCatalogInput): Promise<InventoryOnceItemCatalogInspection>;
  /** Read one exact retained item/form revision. */
  itemRevision(revisionId: string): Promise<InventoryItemDefinitionRevision>;
  /** Read one exact retained package definition, including its owning item and revision. */
  packagingRevision(revisionId: string): Promise<InventoryPackagingDefinitionRevision>;
  /** Read the current active item/form revision for one stable item identity. */
  activeItem(itemId: string): Promise<InventoryItemDefinitionRevision>;
  /** List every retained item/form revision for one stable item identity. */
  itemRevisionsForItem(
    itemId: string
  ): Promise<readonly InventoryItemDefinitionRevision[]>;
  /** Append definitions or activate retained revisions, retaining a receipt even when unchanged. */
  extend(input: InventoryOnceExtendCatalogInput): Promise<InventoryCatalogPublicationResult>;
  /** Publish this façade's complete retained catalogue as append-only durable definition truth. */
  publish(
    input: InventoryOncePublishCatalogInput
  ): Promise<InventoryOnceEventResult>;
}

/** Revision-frozen heterogeneous composition read/open surface. */
export interface InventoryOnceCompositionsApi {
  /** Read one exact retained composition revision. */
  definition(
    revisionId: InventoryCompositionRevisionId
  ): Promise<InventoryCompositionDefinitionRevision>;
  /** Read the current active revision for one stable composition identity. */
  activeDefinition(
    compositionId: InventoryCompositionId
  ): Promise<InventoryCompositionDefinitionRevision>;
  /** Read the exact composition attached to one immutable source package revision. */
  forSourcePackagingRevision(
    packagingRevisionId: string
  ): Promise<InventoryCompositionDefinitionRevision>;
  /** Preview exact outputs and derived lot metadata with the publication fence for scoped costing. */
  previewOpen(input: InventoryOnceOpenCompositionInput): Promise<InventoryCompositionOpenPreview>;
  /** Atomically consume whole exact source packages and produce their frozen output vectors. */
  open(
    input: InventoryOnceOpenCompositionInput
  ): Promise<InventoryOnceEventResult>;
}

/** One exact transformation input line checked independently against current physical stock. */
export interface InventoryOnceTransformationInputPlan {
  /** Stable line identity from the frozen transformation definition. */
  readonly lineId: string;
  /** Exact item/form revision required by this line. */
  readonly itemRevisionId: string;
  /** Exact selector used to inspect current physical stock for this line. */
  readonly selector: InventoryStockSelector;
  /** Exact required amount from the transformation definition. */
  readonly required: InventoryMeasurementVector;
  /** Exact positive physical stock under this line's selector, including rows also counted by other lines. */
  readonly available: InventoryMeasurementVector;
  /** Current exact positions contributing to this line's `available`; these are not disjoint allocations. */
  readonly positions: readonly InventoryStockPosition[];
  /** True when this line alone has every required measurement axis available. */
  readonly sufficient: boolean;
}

/** Read-only physical coverage per input line; overlapping lines may reuse stock, so this does not prove one execution is feasible. */
export interface InventoryOnceTransformationPlan {
  /** Exact immutable definition revision being previewed. */
  readonly definition: InventoryTransformationDefinitionRevision;
  /** Current world revision used for every input check. */
  readonly worldRevision: number;
  /** Independently checked input lines, with no stock allocation between lines or claim protection. */
  readonly inputs: readonly InventoryOnceTransformationInputPlan[];
  /** Frozen outputs the definition says one execution produces. */
  readonly outputs: InventoryTransformationDefinitionRevision["outputs"];
  /** True when each line independently has enough stock; shared rows may be counted again and are not reserved. */
  readonly applicable: boolean;
}

/** Inputs for previewing a transformation against current stock without writing. */
export interface InventoryOncePlanTransformationDefinitionInput {
  /** Exact immutable transformation definition revision to preview. */
  readonly transformationRevisionId: InventoryTransformationRevisionId;
  /** Optional exact selector override for each input line, keyed by line id. */
  readonly selectorsByInputLine?: Readonly<
    Record<string, InventoryStockSelector>
  >;
}

/** Reuse the catalogue cursor and result types from the native catalogue reader. */
type ActiveTransformationPageReader = NonNullable<InventoryDurableStorage["readActiveTransformationPage"]>;

/** Revision-frozen reusable physical transformation definition/query surface. */
export interface InventoryOnceTransformationsApi {
  /** Browse active definitions under a single catalogue commitment. */
  activePage(input: Parameters<ActiveTransformationPageReader>[0]): ReturnType<ActiveTransformationPageReader>;
  /** Read one exact historical/current transformation definition revision. */
  definition(
    revisionId: InventoryTransformationRevisionId
  ): Promise<InventoryTransformationDefinitionRevision>;
  /** Read the current active revision for one stable transformation identity. */
  activeDefinition(
    transformationId: InventoryTransformationId
  ): Promise<InventoryTransformationDefinitionRevision>;
  /** List every retained definition revision touching one stable item identity. */
  definitionsForItem(
    itemId: string
  ): Promise<readonly InventoryTransformationDefinitionRevision[]>;
  /** List current active definitions consuming one exact item/form revision. */
  fromRevision(
    itemRevisionId: string
  ): Promise<readonly InventoryTransformationDefinitionRevision[]>;
  /** List current active definitions producing one exact item/form revision. */
  toRevision(
    itemRevisionId: string
  ): Promise<readonly InventoryTransformationDefinitionRevision[]>;
  /** List current active definitions connecting one exact input/output revision pair. */
  betweenRevisions(
    fromRevisionId: string,
    toRevisionId: string
  ): Promise<readonly InventoryTransformationDefinitionRevision[]>;
  /** Preview each input line's physical coverage and quantities independently, without allocating or writing inventory. */
  plan(
    input: InventoryOncePlanTransformationDefinitionInput
  ): Promise<InventoryOnceTransformationPlan>;
}

/** Revision-frozen read-only collection/taxonomy surface. */
export interface InventoryOnceCollectionsApi {
  /** Read one exact retained collection revision. */
  definition(
    revisionId: InventoryCollectionRevisionId
  ): Promise<InventoryCollectionDefinitionRevision>;
  /** Read the current active revision for one stable collection identity. */
  activeDefinition(
    collectionId: InventoryCollectionId
  ): Promise<InventoryCollectionDefinitionRevision>;
  /** Summarize exact member identities and only explicitly declared scalar roll-ups. */
  summary(
    input: InventoryOnceCollectionSummaryInput
  ): Promise<InventoryCollectionSummary>;
}

/** Revision-frozen mutual-fungibility read and movement surface. */
export interface InventoryOnceFungibilityApi {
  /** Read one exact retained pool revision. */
  definition(
    revisionId: InventoryFungibilityRevisionId
  ): Promise<InventoryFungibilityPoolDefinitionRevision>;
  /** Read the current active revision for one stable pool identity. */
  activeDefinition(
    poolId: InventoryFungibilityPoolId
  ): Promise<InventoryFungibilityPoolDefinitionRevision>;
  /** Summarize exact member stock in one common basis without merging item identity. */
  summary(
    input: InventoryOnceFungibilitySummaryInput
  ): Promise<InventoryFungibilitySummary>;
  /** Preview exact member lines selected for one common-basis request. */
  plan(
    input: InventoryOncePlanFungibilityInput
  ): Promise<InventoryFungibilityAllocationPlan>;
  /** Issue/dispense exact selected members while retaining their real item identities. */
  issue(
    input: InventoryOnceIssueFungibleInput
  ): Promise<InventoryOnceEventResult>;
  /** Transfer exact selected members while retaining package/lot/item identity. */
  transfer(
    input: InventoryOnceTransferFungibleInput
  ): Promise<InventoryOnceEventResult>;
  /** Scrap exact selected members under one explicit physical-truth reason. */
  scrap(
    input: InventoryOnceScrapFungibleInput
  ): Promise<InventoryOnceEventResult>;
}

/** Declarative resource/physical-stock command surface. */
export interface InventoryOnceStockApi {
  /** Receive stock from outside this inventory world. */
  receive(input: InventoryOnceReceiveInput): Promise<InventoryOnceEventResult>;
  /** Receive several exact item/lot/package lines as one immutable physical fact. */
  receiveMany(
    input: InventoryOnceReceiveManyInput
  ): Promise<InventoryOnceEventResult>;
  /** Issue/dispense stock out of this inventory world. */
  issue(input: InventoryOnceIssueInput): Promise<InventoryOnceEventResult>;
  /** Issue several exact positions as one immutable physical fact. */
  issueMany(
    input: InventoryOnceIssueManyInput
  ): Promise<InventoryOnceEventResult>;
  /** Issue FIFO/FEFO picks atomically. Reject mode fails on shortfall, and Record mode can commit and return a recordable deficit. */
  issueByPolicy(
    input: InventoryOnceIssueByPolicyInput
  ): Promise<InventoryOnceEventResult>;
  /** Plan several identified FIFO/FEFO requests against one world and issue one atomic event. */
  issueManyByPolicy(
    input: InventoryOnceIssueManyByPolicyInput
  ): Promise<InventoryOncePolicyBatchResult>;
  /** Intentionally detach stock from a known placement while keeping it conserved inventory. */
  detach(input: InventoryOnceDetachInput): Promise<InventoryOnceEventResult>;
  /** Place or recover detached/missing stock at one known direct placement node. */
  place(input: InventoryOncePlaceInput): Promise<InventoryOnceEventResult>;
  /** Mark placed or detached stock genuinely missing without destroying quantity. */
  markMissing(
    input: InventoryOnceMarkMissingInput
  ): Promise<InventoryOnceEventResult>;
  /**
   * Move stock to another direct placement, preserving every other dimension when fully witnessed.
   * Under Record, an unwitnessed shortage portion omits its optional lot; the witnessed portion retains it.
   */
  transfer(
    input: InventoryOnceTransferInput
  ): Promise<InventoryOnceEventResult>;
  /**
   * Move several exact positions as one conserved immutable transfer fact.
   * Fully witnessed portions preserve every non-placement dimension; under Record,
   * unwitnessed shortage portions omit their optional lot.
   */
  transferMany(
    input: InventoryOnceTransferManyInput
  ): Promise<InventoryOnceEventResult>;
  /** Select FIFO/FEFO positions from one source placement and transfer them atomically. */
  transferByPolicy(
    input: InventoryOnceTransferByPolicyInput
  ): Promise<InventoryOnceEventResult>;
  /** Plan several identified FIFO/FEFO requests and publish one conserved transfer event. */
  transferManyByPolicy(
    input: InventoryOnceTransferManyByPolicyInput
  ): Promise<InventoryOncePolicyBatchResult>;
  /** Change only status/disposition. */
  changeStatus(
    input: InventoryOnceChangeStatusInput
  ): Promise<InventoryOnceEventResult>;
  /** Clear only status/disposition. */
  clearStatus(
    input: InventoryOnceClearStatusInput
  ): Promise<InventoryOnceEventResult>;
  /** Change only legal/economic ownership. */
  changeOwner(
    input: InventoryOnceChangeOwnerInput
  ): Promise<InventoryOnceEventResult>;
  /** Clear only legal/economic ownership. */
  clearOwner(
    input: InventoryOnceClearOwnerInput
  ): Promise<InventoryOnceEventResult>;
  /** Change only physical custody/possession. */
  changeCustodian(
    input: InventoryOnceChangeCustodianInput
  ): Promise<InventoryOnceEventResult>;
  /** Clear only physical custody/possession. */
  clearCustodian(
    input: InventoryOnceClearCustodianInput
  ): Promise<InventoryOnceEventResult>;
  /** Change only disposition authority. */
  changeDispositionAuthority(
    input: InventoryOnceChangeDispositionAuthorityInput
  ): Promise<InventoryOnceEventResult>;
  /** Clear only disposition authority. */
  clearDispositionAuthority(
    input: InventoryOnceClearDispositionAuthorityInput
  ): Promise<InventoryOnceEventResult>;
  /** Set one explicitly item-defined extra dimension. */
  changeQualifiedDimension(
    input: InventoryOnceChangeQualifiedDimensionInput
  ): Promise<InventoryOnceEventResult>;
  /** Remove one item-defined extra dimension. */
  clearQualifiedDimension(
    input: InventoryOnceClearQualifiedDimensionInput
  ): Promise<InventoryOnceEventResult>;
  /** Split one exact fungible unit into a serial identity and optional embodied node. */
  individualize(
    input: InventoryOnceIndividualizeInput
  ): Promise<InventoryOnceEventResult>;
  /** Merge one exact serialized unit back into fungible stock after dependencies are empty. */
  deindividualize(
    input: InventoryOnceDeindividualizeInput
  ): Promise<InventoryOnceEventResult>;
  /** Atomically split, merge, relot, replace direct placement, or otherwise reclassify conserved stock. */
  reclassifyMany(
    input: InventoryOnceReclassifyManyInput
  ): Promise<InventoryOnceEventResult>;
  /** Preview stock against published or proposed definitions. After publishing an extension, plan again before committing. */
  planRevisionTransition(
    request: InventoryRevisionTransitionRequest,
    proposedExtension?: InventoryCatalogExtension,
  ): Promise<InventoryRevisionTransitionPlan>;
  /** Atomically apply a reviewed exact world-fenced definition transition as a distinct accounting fact. */
  transitionRevision(
    input: InventoryOnceTransitionRevisionInput
  ): Promise<InventoryOnceEventResult>;
  /** Convert loose/inner stock into exact intact package stock. */
  pack(input: InventoryOncePackInput): Promise<InventoryOnceEventResult>;
  /** Convert intact package stock into loose/inner stock. */
  unpack(input: InventoryOnceUnpackInput): Promise<InventoryOnceEventResult>;
  /** Atomically consume inputs, produce outputs, and preserve optional complete genealogy. */
  transform(
    input: InventoryOnceTransformationInput
  ): Promise<InventoryOnceEventResult>;
  /** Explicitly destroy/discard stock with a reason. */
  scrap(input: InventoryOnceScrapInput): Promise<InventoryOnceEventResult>;
  /** Explicitly destroy several exact positions under one reason/fact. */
  scrapMany(
    input: InventoryOnceScrapManyInput
  ): Promise<InventoryOnceEventResult>;
  /** Select FIFO/FEFO positions and record their physical destruction atomically. */
  scrapByPolicy(
    input: InventoryOnceScrapByPolicyInput
  ): Promise<InventoryOnceEventResult>;
  /** Plan one atomic late-history assertion bundle without writing inventory truth. */
  planHistorical(
    input: InventoryOnceHistoricalRepairInput
  ): Promise<InventoryOnceHistoricalRepairPlan>;
  /** Append one atomic late-history assertion bundle after replanning current truth. */
  recordHistorical(
    input: InventoryOnceHistoricalRepairInput
  ): Promise<InventoryOnceEventResult>;
  /** Plan one correction against the current world without writing inventory truth. */
  planCorrection(
    input: InventoryOnceCorrectInput
  ): Promise<InventoryOnceCorrectionPlan>;
  /** Append/supersede one correction using a normal declarative replacement plan. */
  correct(input: InventoryOnceCorrectInput): Promise<InventoryOnceEventResult>;
}

/** Generic placement topology plus explicit subtree-content command surface. */
export interface InventoryOncePlacementApi {
  /** Move one node beneath another; descendants resolve through the new ancestry automatically. */
  move(input: InventoryOnceMovePlacementInput): Promise<InventoryOnceEventResult>;
  /** Remove one node from its direct parent without rewriting descendants. */
  unplace(input: InventoryOnceUnplaceInput): Promise<InventoryOnceEventResult>;
  /** Move every direct stock row and direct child node into one destination atomically. */
  moveContents(
    input: InventoryOnceMovePlacementContentsInput
  ): Promise<InventoryOnceEventResult>;
  /** Issue every current direct/nested stock row as one immutable physical fact. */
  issueContents(
    input: InventoryOnceIssuePlacementContentsInput
  ): Promise<InventoryOnceEventResult>;
  /** Destroy every current direct/nested stock row under one explicit reason. */
  scrapContents(
    input: InventoryOnceScrapPlacementContentsInput
  ): Promise<InventoryOnceEventResult>;
  /** Apply one status to every direct/nested stock row while preserving other fields. */
  changeContentsStatus(
    input: InventoryOnceChangePlacementContentsStatusInput
  ): Promise<InventoryOnceEventResult>;
  /** Clear status from every direct/nested stock row while preserving other fields. */
  clearContentsStatus(
    input: InventoryOnceClearPlacementContentsStatusInput
  ): Promise<InventoryOnceEventResult>;
  /** Assert exact generic node category/policy/identifier/use-by metadata. */
  define(
    input: InventoryOnceDefinePlacementNodeInput
  ): Promise<InventoryOnceEventResult>;
  /** Correct/omit/restore current placement-node metadata append-only. */
  correct(
    input: InventoryOnceCorrectPlacementNodeInput
  ): Promise<InventoryOnceEventResult>;
}

/** Lot/batch metadata command surface; quantity changes remain stock/count commands. */
export interface InventoryOnceLotsApi {
  /** Assert lot metadata without changing physical quantity. Conflicting assertions require correction. */
  define(input: InventoryOnceDefineLotInput): Promise<InventoryOnceEventResult>;
  /** Correct current lot metadata append-only while retaining the root assertion/history. */
  correct(
    input: InventoryOnceCorrectLotInput
  ): Promise<InventoryOnceEventResult>;
}

/** First-class time-separated physical transfer lifecycle. */
export interface InventoryOnceTransfersApi {
  /** Commit exact source stock to a transfer while preserving its claim competition component; unrelated shortages do not block preparation. */
  prepare(
    input: InventoryOncePrepareTransferInput
  ): Promise<InventoryOnceTransferResult>;
  /** Move the complete prepared transfer into real conserved transit stock. */
  dispatch(
    input: InventoryOnceDispatchTransferInput
  ): Promise<InventoryOnceTransferResult>;
  /** Receive only this transfer's dispatched stock, partially or completely. */
  receive(
    input: InventoryOnceReceiveTransferInput
  ): Promise<InventoryOnceTransferResult>;
  /** Release a prepared-but-not-dispatched commitment. */
  release(
    input: InventoryOnceReleaseTransferInput
  ): Promise<InventoryOnceTransferResult>;
  /** Read current lifecycle truth by exact transfer identity. */
  find(
    input: InventoryOnceFindTransferInput
  ): Promise<InventoryTransfer | undefined>;
}

/** Declarative reservation/claim command surface. */
export interface InventoryOnceReservationsApi {
  /** Create one broad/exact claim whose affected competition component is feasible; unrelated shortages may remain. */
  reserve(
    input: InventoryOnceReserveInput
  ): Promise<InventoryOnceReservationResult>;
  /** Narrow one active claim's eligible scope. */
  refine(
    input: InventoryOnceRefineReservationInput
  ): Promise<InventoryOnceReservationResult>;
  /** Bind one claim to exact stock positions. */
  allocate(
    input: InventoryOnceAllocateReservationInput
  ): Promise<InventoryOnceReservationResult>;
  /** Bind one claim using native FIFO/FEFO selection. */
  allocateByPolicy(
    input: InventoryOnceAllocateReservationByPolicyInput
  ): Promise<InventoryOnceReservationResult>;
  /** Release one active claim without changing physical stock. */
  release(
    input: InventoryOnceCloseReservationInput
  ): Promise<InventoryOnceReservationResult>;
  /** Durably expire one active claim after its configured time. */
  expire(
    input: InventoryOnceCloseReservationInput
  ): Promise<InventoryOnceReservationResult>;
  /** Atomically issue exact measured stock and consume one allocated claim. */
  consume(
    input: InventoryOnceConsumeReservationInput
  ): Promise<InventoryOnceReservationResult>;
  /** Atomically issue the current exact allocation and consume its claim. */
  consumeAllocated(
    input: InventoryOnceConsumeAllocatedReservationInput
  ): Promise<InventoryOnceReservationResult>;
}

/** Movement-safe physical-count command surface. */
export interface InventoryOnceCountsApi {
  /**
   * Replace one exact bucket and publish its completed count and optional adjustment together.
   * Transfer-bound positions reject nonzero discrepancies; matching observations remain valid.
   */
  replaceAbsolute(
    input: InventoryOnceReplaceAbsoluteCountInput
  ): Promise<InventoryOnceCountResult>;
  /** Open one count snapshot at the current durable event sequence. */
  start(input: InventoryOnceStartCountInput): Promise<InventoryOnceCountResult>;
  /** Record one complete physical observation without changing stock. */
  observe(
    input: InventoryOnceObserveCountInput
  ): Promise<InventoryOnceCountResult>;
  /** Preview the observed discrepancy using a fresh reconciliation intent. Nothing is reserved or written. */
  planReconciliation(input: InventoryOnceReconcileCountInput): Promise<InventoryCountReconciliationPreview>;
  /** Reconcile only the discrepancy that existed at observation time. */
  reconcile(
    input: InventoryOnceReconcileCountInput
  ): Promise<InventoryOnceCountResult>;
  /** Abandon one non-terminal count without changing stock. */
  abandon(
    input: InventoryOnceAbandonCountInput
  ): Promise<InventoryOnceCountResult>;
}

/** Explicit association graph command surface; genealogy comes from transformations. */
export interface InventoryOnceTraceabilityApi {
  /** Add one durable association/installation relationship. */
  associate(
    input: InventoryOnceRelationInput
  ): Promise<InventoryOnceEventResult>;
  /** Remove one reversible association/installation relationship. */
  disassociate(
    input: InventoryOnceRelationInput
  ): Promise<InventoryOnceEventResult>;
}

/** Cross-item query for current stock whose physical placement is unresolved. */
export interface InventoryOnceWhereaboutsQuery {
  /** Optional item identities; omission searches every current item. */
  readonly itemIds?: readonly string[];
  /** Optional detached/missing states; omission searches both unresolved states. */
  readonly states?: readonly InventoryStockWhereaboutsState[];
  /** Optional exact lifecycle/cohort identities. */
  readonly whereaboutsIds?: readonly string[];
  /** Optional last-known direct placement nodes. */
  readonly lastPlacementNodeIds?: readonly string[];
  /** Return only stock detached at or before this time. */
  readonly detachedBeforeEpochMs?: number;
  /** Return only missing stock marked missing at or before this time. */
  readonly missingBeforeEpochMs?: number;
}

/** Immutable public read surface bound to one fully published InventoryOnce world. */
export interface InventoryOnceReadSnapshotApi {
  /** Exact published world revision backing every method on this snapshot. */
  readonly worldRevision: number;
  /** Last retained record in this frozen journal. */
  readonly recordSequence: number;
  /** Current positions with a known lot or placement cutoff. */
  datedPositions(itemIds: readonly string[], atEpochMs?: number): readonly InventoryOnceDatedPosition[];
  /** Physical totals and expiry at this publication, including zero balances. */
  stockOverview(itemIds: readonly string[], atEpochMs?: number): InventoryOnceStockOverview;
  /** All item reservations and count sheets from the requested source, or all sources when omitted. */
  itemWork(itemId: string, countSourceReference?: string): InventoryOnceItemWork;
  /** Read current positions matching one broad selector. */
  positions(
    selector: InventoryStockSelector
  ): ReturnType<typeof findInventoryPositions>;
  /** Read current detached/missing lifecycles with originating event provenance. */
  whereabouts(
    input?: InventoryOnceWhereaboutsQuery
  ): readonly InventoryWhereaboutsLifecycle[];
  /** Read current and resolved whereabouts lifecycles with append-only event history. */
  whereaboutsHistory(
    input?: InventoryWhereaboutsHistoryQuery
  ): readonly InventoryWhereaboutsLifecycle[];
  /** Query retained events from this exact published snapshot in durable order. */
  events(input?: InventoryEventQuery): InventoryEventPage;
  /** Read one revision-safe physical summary from this exact snapshot. */
  summary(selector: InventoryStockSelector): InventoryStockSummary;
  /** Read claim-aware physical and expiry availability from this exact snapshot. */
  availability(
    selector: InventoryStockSelector,
    atEpochMs?: number
  ): InventoryAvailabilitySummary;
  /** Preview native FIFO/FEFO lines against this exact snapshot. */
  planAllocation(
    input: InventoryOncePlanAllocationInput
  ): InventoryPolicyAllocationPlan;
  /** List exact retained package revisions for one item/revision. */
  packagingRevisions(
    input: Omit<ListInventoryPackagingRevisionsInput, "catalog">
  ): ReturnType<typeof listInventoryPackagingRevisions>;
  /** Read one current placement-node metadata master by exact identity. */
  placementNode(
    nodeId: string
  ): InventoryProjectedPlacementNodeDefinition | undefined;
  /** List current placement-node metadata masters in deterministic identity order. */
  placementNodes(): readonly InventoryProjectedPlacementNodeDefinition[];
  /** Read one node's direct parent, or undefined when it is unplaced/root. */
  placementParent(nodeId: string): string | undefined;
  /** Read direct children in deterministic identity order. */
  placementChildren(nodeId: string): readonly string[];
  /** Read a node followed by every current direct ancestor. */
  placementAncestry(nodeId: string): readonly string[];
  /** Read one current item-scoped lot/batch master by exact identity. */
  lot(
    itemId: string,
    lotId: string
  ): InventoryProjectedLotDefinition | undefined;
  /** List current lot/batch masters, optionally for one item only. */
  lots(itemId?: string): readonly InventoryProjectedLotDefinition[];
  /** List frozen composition revisions whose source package belongs to one item. */
  compositionRevisionsForItem(
    itemId: string
  ): readonly InventoryCompositionDefinitionRevision[];
  /** Summarize one exact read-only collection revision on this snapshot. */
  collectionSummary(
    input: InventoryOnceCollectionSummaryInput
  ): InventoryCollectionSummary;
  /** Summarize one exact fungibility revision on this snapshot. */
  fungibilitySummary(
    input: InventoryOnceFungibilitySummaryInput
  ): InventoryFungibilitySummary;
  /** Read one committed event by identity. */
  event(eventId: string): InventoryCommittedEvent | undefined;
  /** Read one current reservation by identity. */
  reservation(reservationId: string): InventoryReservation | undefined;
  /** Read one current physical count by identity. */
  count(countId: string): InventoryCount | undefined;
  /** Check current physical stock against claims at one lifecycle time. */
  reservationFeasibility(atEpochMs?: number): InventoryReservationFeasibilityReport;
}

/** One outgoing lot association change with its live graph membership. */
export interface InventoryOnceLotAssociation {
  /** Retained journal record containing the change. */
  readonly event: InventoryCommittedEvent;
  /** Original endpoints and action. */
  readonly change: InventoryTraceabilityRelationChange;
  /** This add is the current source of the edge. */
  readonly current: boolean;
}

/** Read-only current/history query surface. */
export interface InventoryOnceReadApi extends Pick<InventoryOnceReports, "stockOverview" | "itemWork" | "datedPositions"> {
  /** Retry a read-only callback if the publication changes. Await all reads inside the callback. */
  withRevision<T>(read: (reports: InventoryOnceReports) => Promise<T>): Promise<T>;
  /** Freeze one coherent public read surface from exactly one published world. */
  snapshot(): Promise<InventoryOnceReadSnapshotApi>;
  /** Read the latest fully published world revision. */
  world(): Promise<InventoryWorldState>;
  /** Read matching positions from one coherent publication with bounded retries. */
  positions(
    selector: InventoryStockSelector
  ): Promise<ReturnType<typeof findInventoryPositions>>;
  /** Read current detached/missing lifecycles with originating event provenance. */
  whereabouts(
    input?: InventoryOnceWhereaboutsQuery
  ): Promise<readonly InventoryWhereaboutsLifecycle[]>;
  /** Read current and resolved whereabouts lifecycles with append-only event history. */
  whereaboutsHistory(
    input?: InventoryWhereaboutsHistoryQuery
  ): Promise<readonly InventoryWhereaboutsLifecycle[]>;
  /** Query retained events through adapter-native indexes when available. */
  events(input?: InventoryEventQuery): Promise<InventoryEventPage>;
  /** Look up a group of immutable outer events at one journal cut. Missing identities are absent. */
  eventsById(eventIds: readonly string[]): Promise<ReadonlyMap<string, InventoryCommittedEvent>>;
  /** Current effective physical activity in an inclusive occurrence window, without replaying balances. */
  effectiveStockMovements(
    occurredFromEpochMs: number, occurredThroughEpochMs: number
  ): Promise<readonly Pick<InventoryEventDraft, "eventId" | "kind" | "occurredAtEpochMs" | "stockEffects">[]>;
  /** Read one revision-safe physical summary with package/lot/direct-placement/status/party breakdowns. */
  summary(selector: InventoryStockSelector): Promise<InventoryStockSummary>;
  /** Return both item views from a single captured set of physical rows. */
  summaryAndAvailability(selector: InventoryStockSelector, atEpochMs?: number): Promise<{
    /** Signed physical totals and dimension buckets. */
    readonly summary: InventoryStockSummary;
    /** Physical and item-wide reservation evidence at the same publication. */
    readonly availability: InventoryAvailabilitySummary;
  }>;
  /** Read scoped physical availability, retained definitions and ancestry at one published revision and authority time. */
  scoped(input: InventoryOnceScopedReadInput): Promise<InventoryOnceScopedReadResult>;
  /** Read selected stock and check all claims on that item across its retained revisions at one publication. */
  availability(
    selector: InventoryStockSelector,
    atEpochMs?: number
  ): Promise<InventoryAvailabilitySummary>;
  /** Quote ordered policy issues with the same allocation, deficit, balance and holder rules as publication. */
  planAllocations(input: InventoryOncePolicyBatchInput): Promise<InventoryOncePolicyBatchPreview>;
  /** Preview exact native FIFO/FEFO source lines without writing inventory truth. */
  planAllocation(
    input: InventoryOncePlanAllocationInput
  ): Promise<InventoryPolicyAllocationPlan>;
  /** List exact retained package revisions for one item, optionally constrained to one item revision. */
  packagingRevisions(
    input: Omit<ListInventoryPackagingRevisionsInput, "catalog">
  ): Promise<ReturnType<typeof listInventoryPackagingRevisions>>;
  /** Read one current placement-node metadata master by exact identity. */
  placementNode(
    nodeId: string
  ): Promise<InventoryProjectedPlacementNodeDefinition | undefined>;
  /** List current placement-node metadata masters in deterministic identity order. */
  placementNodes(options?: InventoryPlacementNodeListOptions): Promise<readonly InventoryProjectedPlacementNodeDefinition[]>;
  /** Read one node's direct parent, or undefined when it is unplaced/root. */
  placementParent(nodeId: string): Promise<string | undefined>;
  /** Read direct edges for selected children at one revision. Roots have no entry. */
  placementParents(nodeIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /** Read direct children in deterministic identity order. */
  placementChildren(nodeId: string): Promise<readonly string[]>;
  /** Read a node followed by every current direct ancestor. */
  placementAncestry(nodeId: string): Promise<readonly string[]>;
  /** Read one current item-scoped lot/batch master by exact identity. */
  lot(
    itemId: string,
    lotId: string
  ): Promise<InventoryProjectedLotDefinition | undefined>;
  /** List current lot/batch masters, optionally for one item only. */
  lots(itemId?: string, lotIds?: readonly string[]): Promise<readonly InventoryProjectedLotDefinition[]>;
  /** Read one committed event by identity. */
  event(eventId: string): Promise<InventoryCommittedEvent | undefined>;
  /** Read one current reservation by identity. */
  reservation(reservationId: string): Promise<InventoryReservation | undefined>;
  /** Read one current physical count by identity. */
  count(countId: string): Promise<InventoryCount | undefined>;
  /** Resolve a count and its optional lifecycle retry together. */
  countState(countId: string, operationId?: string): Promise<InventorySegmentedCountState>;
  /** Read just the latest publication identifiers. */
  head(): Promise<InventorySegmentedStockHead>;
  /** Point lookup for recovery and review of a specific operation. */
  operation(operationId: string): Promise<InventoryDurableOperation | undefined>;
  /** Outgoing lot association history and current membership on one revision. */
  lotAssociations(itemId: string): Promise<readonly InventoryOnceLotAssociation[]>;
  /** Check current physical stock against claims active now or at one supplied lifecycle time. */
  reservationFeasibility(
    atEpochMs?: number
  ): Promise<InventoryReservationFeasibilityReport>;
}

/** Application-facing InventoryOnce authority with small verb-grouped APIs. */
export class InventoryOnce {
  /** Retained item/package definition publication commands. */
  readonly catalog: InventoryOnceCatalogApi;
  /** Revision-frozen heterogeneous composition reads and openings. */
  readonly compositions: InventoryOnceCompositionsApi;
  /** Revision-frozen reusable physical transformation definitions and previews. */
  readonly transformations: InventoryOnceTransformationsApi;
  /** Revision-frozen read-only collection/taxonomy views. */
  readonly collections: InventoryOnceCollectionsApi;
  /** Revision-frozen mutual-fungibility reads and movements. */
  readonly fungibility: InventoryOnceFungibilityApi;
  /** Physical resource commands. */
  readonly stock: InventoryOnceStockApi;
  /** Generic physical placement topology and subtree-content commands. */
  readonly placement: InventoryOncePlacementApi;
  /** Lot/batch metadata commands. */
  readonly lots: InventoryOnceLotsApi;
  /** First-class time-separated physical transfer lifecycle. */
  readonly transfers: InventoryOnceTransfersApi;
  /** Reservation/claim commands. */
  readonly reservations: InventoryOnceReservationsApi;
  /** Physical-count commands. */
  readonly counts: InventoryOnceCountsApi;
  /** Association traceability commands. */
  readonly traceability: InventoryOnceTraceabilityApi;
  /** Read-only current/history queries. */
  readonly read: InventoryOnceReadApi;

  /**
   * Bind a reviewed command to its accepted publication, including replans and canonical fallback.
   * Reads and idempotent replay remain available after the world advances.
   * This fixes the revision, not a quoted allocation. A hold can expire without a new revision, and a policy
   * issue may then choose other stock. Issue the quoted exact positions when the choice itself must not change.
   */
  atRevision(revision: number, conflict?: () => Error): InventoryOnce {
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid reviewed inventory revision.");
    const { storage, configuredCatalog, clock, deficitPolicy } = requireInventoryOnceInternals(this);
    // Bind methods to the original adapter. A guarded view must retain optional capability discovery,
    // private fields and reader identity without copying the storage object.
    const guarded = new Proxy(storage, {
      /** Check only admission, never repair of a previously admitted operation. */
      get(target, key) {
        const method: unknown = Reflect.get(target, key);
        if (typeof method !== "function") return method;
        if (key !== "begin" && key !== "commitSegmentedStockEvent" && key !== "commitSegmentedCatalogOperation" &&
            key !== "commitSegmentedPlacementChange" && key !== "commitSegmentedReservationOperation" &&
            key !== "commitSegmentedCountOperation") return method.bind(target);
        return /** Preserve any additional adapter-specific arguments. */ async (input: {
          /** Durable identity of the command being admitted. */
          operationId: string;
          /** Canonical admission revision. */
          baseRevision?: number;
          /** Native planned revision. */
          expectedWorldRevision?: number;
        }, ...args: unknown[]) => {
          const actual = key === "begin" ? input.baseRevision : input.expectedWorldRevision;
          if (actual === undefined && (key === "commitSegmentedStockEvent" || key === "commitSegmentedPlacementChange")) {
            // Exact commands and parent moves can omit a planning fence. Supply the reviewed one to the atomic CAS.
            return Reflect.apply(method, target, [{ ...input, expectedWorldRevision: revision }, ...args]);
          }
          // A matching command may have finished since the caller looked. The adapter checks its intent and replays it.
          if (actual !== revision && await target.readOperation(input.operationId) === undefined)
            throw conflict?.() ?? new Error("Inventory changed after review.");
          return Reflect.apply(method, target, [input, ...args]);
        };
      },
    });
    return new InventoryOnce({ storage: guarded, clock, deficitPolicy, ...(configuredCatalog && { catalog: configuredCatalog }) });
  }

  /** Build one façade and bind its safe grouped command implementations. */
  constructor(input: CreateInventoryOnceInput) {
    inventoryOnceInternals.set(this, {
      ...(input.catalog === undefined ? {} : { configuredCatalog: input.catalog }),
      /** Explicit complete-world commands require a real configured catalogue. */
      get catalog(): InventoryCatalog {
        if (input.catalog === undefined) throw new Error("This complete-world operation requires a configured inventory catalogue.");
        return input.catalog;
      },
      storage: input.storage,
      clock: input.clock ?? systemInventoryClock,
      deficitPolicy: input.deficitPolicy ?? InventoryDeficitPolicy.Reject,
    });
    this.catalog = new InventoryOnceCatalogImplementation(this);
    this.compositions = new InventoryOnceCompositionsImplementation(this);
    this.transformations = new InventoryOnceTransformationsImplementation(this);
    this.collections = new InventoryOnceCollectionsImplementation(this);
    this.fungibility = new InventoryOnceFungibilityImplementation(this);
    this.stock = new InventoryOnceStockImplementation(this);
    this.placement = new InventoryOncePlacementImplementation(this);
    this.lots = new InventoryOnceLotsImplementation(this);
    this.transfers = new InventoryOnceTransfersImplementation(this);
    this.reservations = new InventoryOnceReservationsImplementation(this);
    this.counts = new InventoryOnceCountsImplementation(this);
    this.traceability = new InventoryOnceTraceabilityImplementation(this);
    this.read = new InventoryOnceReadImplementation(this);
  }
}

/** Create one application-facing InventoryOnce authority. */
export function createInventoryOnce(
  input: CreateInventoryOnceInput
): InventoryOnce {
  return new InventoryOnce(input);
}

/** Return private façade configuration or fail when an API object was forged. */
function requireInventoryOnceInternals(
  owner: InventoryOnce
): InventoryOnceInternals {
  const internals = inventoryOnceInternals.get(owner);
  if (internals === undefined)
    throw new Error("Unknown InventoryOnce façade instance.");
  return internals;
}

/** Identify the exact amount, lot tracking and embodiment definitions before a typed movement. */
function inventoryPhysicalCatalogKeys(lines: readonly Omit<InventoryPhysicalCommandLine, "role">[]): readonly InventoryCatalogKey[] {
  /** Lot and embodiment declarations also require the owning stable item to be published. */
  const keys = [...inventoryCatalogKeysForStockLines(lines.map(/** Include active tracking rules only for newly asserted lot metadata. */ (line) => ({ ...line, requiresActiveItem: line.lot !== undefined })))];
  for (const line of lines) {
    if (line.placementNode?.embodiedBy !== undefined) keys.push({ kind: InventoryCatalogRecordKind.ActiveItem, id: line.placementNode.embodiedBy.itemId });
  }
  return keys;
}

/** Original physical line whose declaration is frozen before resolving active definitions. */
interface InventoryPhysicalCommandLine extends InventoryCatalogStockLine {
  /** Source, destination or transformation side retained in retry intent. */
  readonly role: string;
  /** Exact transfer destination when this line moves between placements. */
  readonly toPlacementNodeId?: string;
  /** Optional immutable lot metadata assertion. */
  readonly lot?: InventoryLotMetadataInput;
  /** Optional placement policy or embodied resource assertion. */
  readonly placementNode?: InventoryPlacementNodeMetadataInput;
  /** Optional genealogy endpoint. */
  readonly traceabilityNode?: InventoryTraceabilityNodeRef;
  /** Application facts attached to this line. */
  readonly metadata?: InventoryMetadata;
}

/** A public physical command and the existing pure builder that owns its event. */
interface CommitInventoryPhysicalCommandInput {
  /** Application façade retaining storage and clock authority. */
  readonly owner: InventoryOnce;
  /** Public verb kept distinct even when its current postings happen to match. */
  readonly kind: string;
  /** Original public header, before any mutable storage read. */
  readonly header: InventoryCommandHeader;
  /** Exact original physical inputs and outputs. */
  readonly lines: readonly InventoryPhysicalCommandLine[];
  /** Additional verb-specific primitive choices. */
  readonly extraIntent?: readonly (string | number | boolean | null)[];
  /** Additional exact definitions named outside the physical amount. */
  readonly catalogKeys?: readonly InventoryCatalogKey[];
  /** Record-mode transfers retain their existing witnessed/unknown partitioning owner. */
  readonly recordedTransfer?: boolean;
  /** Canonical-only invariant when this event shape requires the complete projection. */
  readonly validateCanonical?: (world: InventoryWorldState, event: InventoryEventDraft) => void;
  /** Existing semantic event builder, given only its exact definition dependencies. */
  readonly buildEvent: (catalog: InventoryCatalogLookup) => InventoryEventDraft;
}

/** Freeze original physical intent, then use the shared scoped publication planner. */
function commitInventoryPhysicalCommand(input: CommitInventoryPhysicalCommandInput): Promise<InventoryOnceEventResult> {
  const internals = requireInventoryOnceInternals(input.owner);
  const header = input.header;
  assertInventoryEpochMilliseconds(header.occurredAtEpochMs, "command occurredAtEpochMs");
  const lineFingerprints = input.lines.map(
    /** Pack amounts describe the output package; other movement amounts identify their own stock line. */
    (line) => inventoryPhysicalCommandLineFingerprint(line, input.kind !== "pack"),
  );
  lineFingerprints.sort(compareInventoryIdentityText);
  const intentFingerprint = inventoryIntentFingerprint([
    "inventory-physical-command", input.kind, header.operationId, header.occurredAtEpochMs,
    header.actorId ?? null, header.sourcePartyId ?? null, header.destinationPartyId ?? null,
    header.sourceReference ?? null, header.reason ?? null, inventoryMetadataFingerprint(header.metadata),
    lineFingerprints, input.extraIntent ?? [],
  ]);
  const keys = [...inventoryPhysicalCatalogKeys(input.lines), ...(input.catalogKeys ?? [])];
  return commitInventoryScopedMovement({
    internals, operationId: header.operationId, intentFingerprint, catalogKeys: keys,
    buildRequestedEvent: input.buildEvent,
    /** Validate redundant package-owner assertions against frozen evidence before replay or repair. */
    assertRetainedIntent: (retained) => {
      if (input.kind !== "pack") assertInventoryPhysicalPackageOwners({
        /** Direct package amounts fix the owner of their own physical line. */
        lines: input.lines,
        /** Both durable plan formats retain the same immutable physical event. */
        event: inventoryRetainedOperationEvent(retained),
      });
    },
    ...(input.recordedTransfer === true && internals.deficitPolicy === InventoryDeficitPolicy.Record ? {} : { exactEvent: input.buildEvent }),
    ...(input.validateCanonical === undefined ? {} : { validateCanonical: input.validateCanonical }),
    /** The same builder and Record partitioner own both indexed and canonical routes. */
    plan: async (source, _recordedAtEpochMs, catalog) => {
      const event = input.buildEvent(catalog);
      return input.recordedTransfer === true && internals.deficitPolicy === InventoryDeficitPolicy.Record
        ? planRecordedExactTransfer({ catalog, event, readPosition: source.position }) : event;
    },
  });
}

/** Project only declared optional lot facts while retaining every key in application metadata. */
function inventoryLotMetadataIntent(lot: InventoryLotMetadataInput | undefined): InventoryIntentFingerprintValue {
  return lot === undefined ? null : [
    lot.manufacturedAtEpochMs ?? null, lot.expiresAtEpochMs ?? null, inventoryMetadataFingerprint(lot.metadata),
  ];
}

/** Project declared placement policy, embodiment and metadata without inspecting application-only properties. */
function inventoryPlacementNodeMetadataIntent(node: InventoryPlacementNodeMetadataInput | undefined): InventoryIntentFingerprintValue {
  return node === undefined ? null : [
    node.category ?? null, node.acceptsPlacement ?? null,
    node.embodiedBy?.itemId ?? null, node.embodiedBy?.serialId ?? null, inventoryMetadataFingerprint(node.identifiers),
    node.openedAtEpochMs ?? null, node.useByEpochMs ?? null, inventoryMetadataFingerprint(node.metadata),
  ];
}

/** Normalize physical declarations through their shared value owners without consulting active pointers or stock. */
function inventoryPhysicalCommandLineFingerprint(line: InventoryPhysicalCommandLine, inferAmountPackaging: boolean): string {
  /** The command builder infers the same exact package when the position omits its redundant identity. */
  const position = line.amount === undefined || !inferAmountPackaging ? line.position : inventoryPositionWithAmountPackaging(
    line.position, line.amount.kind === InventoryAmountKind.Package ? line.amount.packagingRevisionId : undefined,
  );
  return inventoryIntentFingerprint([
    line.role, policyDeficitPositionFingerprint(position),
    /** A direct package amount already fixes its owner; measured revision-selection intent stays explicit. */
    inferAmountPackaging && line.amount?.kind === InventoryAmountKind.Package ? null : line.itemRevisionId ?? null,
    line.amount === undefined ? null : inventoryParsedAmountIntent(line.amount), line.toPlacementNodeId?.trim() ?? null,
    inventoryLotMetadataIntent(line.lot), inventoryPlacementNodeMetadataIntent(line.placementNode),
    line.traceabilityNode === undefined ? null : inventoryTraceabilityNodeIdentity(line.traceabilityNode),
    inventoryMetadataFingerprint(line.metadata),
  ]);
}

/** Authored package assertions and the original immutable event used to check them. */
interface AssertInventoryPhysicalPackageOwnersInput {
  /** Original command lines, with measured and package amounts still distinguished. */
  readonly lines: readonly InventoryPhysicalCommandLine[];
  /** Committed event or the event in the retained Applying plan. */
  readonly event: InventoryEventDraft | undefined;
}

/** Reject a changed explicit package owner before the retained operation can return or resume. */
function assertInventoryPhysicalPackageOwners({ lines, event }: AssertInventoryPhysicalPackageOwnersInput): void {
  /** Build package ownership once, and only when an explicit assertion needs retained evidence. */
  let packagePositions: ReadonlyMap<string, InventoryStockPositionKey> | undefined;
  for (const line of lines) {
    if (line.amount?.kind !== InventoryAmountKind.Package || line.itemRevisionId === undefined) continue;
    if (packagePositions === undefined) {
      packagePositions = inventoryRetainedPackagePositions(event);
    }
    const position = packagePositions.get(line.amount.packagingRevisionId);
    if (position?.itemId !== line.position.itemId || position.itemRevisionId !== line.itemRevisionId) {
      throw new Error("Inventory operationId was retried with changed intent.");
    }
  }
}

/** Index immutable package owners once for physical or historical retry assertions. */
function inventoryRetainedPackagePositions(event: InventoryEventDraft | undefined): ReadonlyMap<string, InventoryStockPositionKey> {
  const positions = new Map<string, InventoryStockPositionKey>();
  for (const effect of event?.stockEffects ?? []) {
    if (effect.position.packagingRevisionId !== undefined) positions.set(effect.position.packagingRevisionId, effect.position);
  }
  return positions;
}

/** Reuse the same assertion, omission and anchor closure across preview and publication. */
function inventoryRepairDependencies(
  assertions: readonly InventoryHistoricalAssertion[],
  omittedAssertionIds: readonly string[],
  plans: readonly InventoryOnceReplacementPlan[],
): InventoryHistoricalDependencies {
  return {
    ...inventoryReplacementCatalogDependencies(plans),
    change: { assertions, omittedAssertionIds },
    seedEvents: assertions.map(
      /** Seed the component with every new physical assertion. */
      (assertion) => assertion.event
    ),
    assertionIds: omittedAssertionIds,
    proposedAssertionIds: assertions.map(
      /** Check active assertion identities even in otherwise unrelated pools. */
      (assertion) => assertion.assertionId
    ),
    afterEventIds: collectHistoricalAfterEventIds(assertions),
  };
}

/** Select the retained root, every supersession and the proposed replacement's own resources. */
function inventoryCorrectionDependencies(
  correctsEventId: string,
  replacement: InventoryEventDraft | undefined,
  plan: InventoryOnceReplacementPlan,
): InventoryHistoricalDependencies {
  return {
    ...inventoryReplacementCatalogDependencies([plan]),
    change: { rootReplacement: { rootEventId: correctsEventId, ...(replacement === undefined ? {} : { replacement }) } },
    seedEvents: replacement === undefined ? [] : [replacement],
    reverseAnchorEventIds: [correctsEventId],
  };
}

/** Replan a stale correction from indexed facts. Only a stable adapter decline needs the coordinator. */
async function commitInventorySegmentedHistoricalEventIfEligible<Context extends InventoryHistoricalPlanningContext & {
  /** Only an edit proven to preserve every physical effect may reuse a host's current cost queues. */
  readonly metadataOnlyCorrection?: boolean;
}>(
  owner: InventoryOnce,
  operationId: string,
  intentFingerprint: string,
  prepare: (snapshot?: InventoryOnceReadSnapshot) => Promise<Context>,
  planEvent: (context: Context, recordedAtEpochMs: number) => InventoryEventDraft,
): Promise<InventoryOnceEventResult | undefined> {
  const internals = requireInventoryOnceInternals(owner);
  const { storage, clock, deficitPolicy } = internals;
  /** Return the retained result of this exact intent, including one a peer published during planning. */
  const replay = async (capture?: InventoryOperationRead): Promise<InventoryOnceEventResult | undefined> => {
    const retained = await storage.readOperation(operationId, capture);
    if (retained === undefined) return undefined;
    if (retained.intentFingerprint !== intentFingerprint) throw new Error("Inventory operationId was retried with changed intent.");
    const { receipt, event } = await replayInventoryOperation(storage, retained);
    return createInventoryOnceEventResult({ receipt, ...(event === undefined ? {} : { event }), replayed: true });
  };
  for (let attempt = 0; attempt < 8; attempt++) {
    const capture: InventoryOperationRead = {};
    const retained = await replay(capture);
    if (retained !== undefined) return retained;
    if (!inventoryStorageSupportsSegmentedStockEventCommit(storage)) return undefined;
    let context: Context;
    let recordedAtEpochMs: number;
    let event: InventoryEventDraft;
    try {
      context = await prepare(capture.snapshot);
      recordedAtEpochMs = clock.nowEpochMs();
      event = planEvent(context, recordedAtEpochMs);
    } catch (error) {
      if (error instanceof InventoryCatalogRevisionConflictError ||
          await readConcurrentInventoryOperation(storage, operationId, error) !== undefined) continue;
      const { snapshot } = capture;
      // Captured reads can see a peer's active pointer before the definition it names.
      if (snapshot && inventoryStorageSupportsKeyedCatalog(storage) &&
          await readAfterInventoryFailure(error, /** Check whether a peer published since this attempt opened. */
            async () => (await storage.readSegmentedStockHead()).worldRevision !==
              (await snapshot.readSegmentedStockHead()).worldRevision)) continue;
      throw error;
    }
    const { head, initialCatalog } = context;
    try {
      const committed = await storage.commitSegmentedStockEvent({
        ...capture, catalogRoot: head.catalogRoot, operationId, intentFingerprint, recordedAtEpochMs, deficitPolicy, event,
        ...(context.metadataOnlyCorrection ? { metadataOnlyCorrection: true } : context.history.historyEvents ? {
          history: {
            events: context.history.historyEvents,
            ...(context.afterRecordSequence === undefined ? {} : { afterRecordSequence: context.afterRecordSequence }),
          },
        } : {}),
        ...(initialCatalog ? { initialCatalog } : {}),
        expectedWorldRevision: head.worldRevision,
        expectedRecordSequence: head.recordSequence,
      });
      if (committed) return {
        receipt: {
          operationId, recordedAtEpochMs: committed.recordedAtEpochMs,
          worldRevision: committed.worldRevision, eventId: committed.event.eventId,
        },
        event: committed.event,
        replayed: committed.replayed,
      };
      if (!inventoryStorageSupportsKeyedCatalog(storage) ||
          (await storage.readSegmentedStockHead()).worldRevision === head.worldRevision) return undefined;
    } catch (error) {
      if (error instanceof InventoryApplyingOperationConflictError) {
        await resumeInventoryDurableOperation(storage, error.applyingOperationId);
        continue;
      }
      if (error instanceof InventoryWorldRevisionConflictError || error instanceof InventoryCatalogRevisionConflictError) continue;
      throw error;
    }
  }
  // A peer may have published this operation during the last attempt.
  const concurrent = await replay();
  if (concurrent !== undefined) return concurrent;
  throw new Error("Inventory historical publication could not capture a stable revision.");
}

/** Correct the active meaning of a retained owner, including previous quantity or sibling edits. */
async function commitInventoryMetadataCorrection(
  owner: InventoryOnce,
  input: InventoryCommandHeader,
  intentFingerprint: string,
  kind: "lot" | "placement",
  identity: string,
  edit: (current: InventoryEventDraft) => InventoryEventDraft | undefined,
): Promise<InventoryOnceEventResult> {
  const internals = requireInventoryOnceInternals(owner);
  const { storage, deficitPolicy, clock } = internals;
  const target = kind === "lot" ? "lot " + identity : "placement node '" + identity + "'";
  /** An omitted physical receipt cannot be brought back as a side effect of editing a date. */
  function replacementFor(root: InventoryCommittedEvent | undefined, latest?: InventoryCommittedEvent) {
    if (!root) throw new Error(`Inventory ${target} has no retained metadata assertion to correct.`);
    const active = latest === undefined ? root : latest.correctionReplacement;
    if (!active && root.kind !== InventoryEventKind.LotMetadata && root.kind !== InventoryEventKind.PlacementNodeMetadata)
      throw new Error("Restore the omitted physical event before correcting its metadata.");
    const replacement = edit(active ?? { ...root, lotDefinitions: [], placementNodeDefinitions: [] });
    return { correctsEventId: root.eventId, ...(replacement === undefined ? {} : { replacement }) };
  }
  if (inventoryStorageSupportsSegmentedMetadata(storage) && storage.readSegmentedMetadataRoot &&
      inventoryStorageSupportsEventQuery(storage) && inventoryStorageSupportsKeyedCatalog(storage)) {
    const segmented = await commitInventorySegmentedHistoricalEventIfEligible(owner, input.operationId, intentFingerprint,
      /** Descriptive edits leave every balance and anchor intact. Admission changes still replay their dependencies. */
      async opening => {
        for (let attempt = 0; attempt < 8; attempt++) {
          const cut = attempt === 0 ? opening : undefined;
          const captured = await captureInventoryHistoricalContext(internals, cut);
          const { head } = captured;
          const id = await (cut?.readSegmentedMetadataRoot ? cut : storage).readSegmentedMetadataRoot!(kind, identity);
          if (!id) throw new Error(`Inventory ${target} has no retained metadata assertion to correct.`);
          const [root, page] = await Promise.all([
            cut?.readSegmentedEvent ? cut.readSegmentedEvent(id) : storage.readSegmentedEvent(id),
            (cut?.queryInventoryEvents ? cut : storage).queryInventoryEvents!({
              correctsEventIds: [id], direction: InventoryEventQueryDirection.Descending, limit: 1,
            }),
          ]);
          if (!root || page.throughRecordSequence !== head.recordSequence) continue;
          const latest = page.events[0];
          const proposal = replacementFor(root, latest);
          const { replacement } = proposal;
          const active = latest ? latest.correctionReplacement : root;
          if (active && replacement && (kind === "lot" || samePlacementAdmission(active, replacement, identity))) {
            const catalog = await captured.catalogForKeys(inventoryCatalogKeysForEvent(replacement));
            return { ...captured, catalog, proposal, metadataOnlyCorrection: true, history: {
              projection: { lastRecordSequence: head.recordSequence },
              historyEvents: latest ? [root, latest] : [root],
              replayed: inventoryDefinitionCorrectionOutcome(id, active, replacement),
            } };
          }
          const context = await prepareInventoryHistoricalReplay(internals, {
            catalogKeys: [], seedEvents: replacement ? [replacement] : [], reverseAnchorEventIds: [id],
            change: { rootReplacement: { rootEventId: id, ...(replacement ? { replacement } : {}) } },
          }, captured);
          if (context.head.worldRevision === head.worldRevision) return { ...context, proposal };
        }
        throw new Error("Inventory metadata correction could not capture one published revision.");
      },
      /** Use the same correction normalizer and journal evidence as stock corrections. */
      ({ catalog, history, proposal }) => createInventoryCorrectionEvent({ ...input, catalog, ...history, ...proposal }, deficitPolicy));
    if (segmented) return segmented;
  }
  const result = await commitInventoryOperation({
    /** Use the coordinator's own catalogue snapshot. */
    catalog: (world) => inventoryCatalogForPublishedWorld(world, internals.configuredCatalog),
    storage, operationId: input.operationId, intentFingerprint, clock, deficitPolicy,
    /** Repeat the exact same edit against the accepted canonical revision. */
    plan: ({ world }) => {
      const { projection } = world;
      const id = inventorySparseRecordValue(kind === "lot" ? projection.lotRootEventIdByIdentity
        : projection.placementNodeRootEventIdByNodeId, identity);
      const latest = id && inventorySparseRecordValue(projection.correctionEventIdByCorrectedEventId, id);
      return { event: createInventoryCorrectionEvent({
        ...input, catalog: inventoryCatalogForPublishedWorld(world, internals.configuredCatalog), projection,
        ...replacementFor(id ? inventorySparseRecordValue(projection.events, id) : undefined,
          latest ? inventorySparseRecordValue(projection.events, latest) : undefined),
      }, deficitPolicy) };
    },
  });
  return createInventoryOnceEventResult(result);
}

/** Only placement admission and physical embodiment influence the validity of later stock. */
function samePlacementAdmission(before: InventoryEventDraft, after: InventoryEventDraft, nodeId: string): boolean {
  const previous = before.placementNodeDefinitions?.find(/** Exact edited node. */ (node) => node.nodeId === nodeId);
  const next = after.placementNodeDefinitions?.find(/** Exact edited node. */ (node) => node.nodeId === nodeId);
  return !!previous && !!next && previous.acceptsPlacement === next.acceptsPlacement &&
    previous.embodiedBy?.itemId === next.embodiedBy?.itemId && previous.embodiedBy?.serialId === next.embodiedBy?.serialId;
}

/** Resolve one committed event result from the coordinator's published world/receipt. */
function createInventoryOnceEventResult(
  result: Pick<CommitInventoryOperationResult, "receipt" | "event" | "replayed">
): InventoryOnceEventResult {
  const eventId = result.receipt.eventId;
  if (eventId === undefined)
    throw new Error("Inventory event command completed without eventId.");
  const event = result.event;
  if (event === undefined)
    throw new Error("Inventory event receipt references missing event.");
  return { receipt: result.receipt, event, replayed: result.replayed };
}

/** Reject transforming one placement node while it remains in a physical parent/child topology. */
function assertTransformationInputsAreDetached(
  world: InventoryWorldState,
  event: InventoryEventDraft
): void {
  const consumedPlacementNodeIds = new Set<string>();
  for (const change of event.traceabilityChanges) {
    if (
      change.action === InventoryTraceabilityRelationAction.Add &&
      change.kind === InventoryTraceabilityRelationKind.Genealogy &&
      change.from.kind === InventoryTraceabilityNodeKind.PlacementNode
    ) {
      consumedPlacementNodeIds.add(change.from.id);
    }
  }
  for (const nodeId of consumedPlacementNodeIds) {
    const parentNodeId = inventoryPlacementParentNodeId(
      world.projection.placement,
      nodeId
    );
    const childNodeIds =
      inventorySparseRecordValue(
        world.projection.placement.childNodeIdsByParentNodeId,
        nodeId
      ) ?? [];
    if (parentNodeId !== undefined || childNodeIds.length > 0) {
      throw new Error(
        "Transformation placement-node input must be unplaced and have no child nodes before it can be consumed."
      );
    }
  }
}

/** Plan each transfer attempt with the accepted world's catalogue and retain the existing publication/result semantics. */
async function commitInventoryTransferOperation(
  owner: InventoryOnce,
  operationId: string,
  intentFingerprint: string,
  transferId: string,
  command: InventoryScopedTransferCommand,
  planEvent: (catalog: InventoryCatalogLookup, world: InventoryWorldState) => InventoryEventDraft
): Promise<InventoryOnceTransferResult> {
  const internals = requireInventoryOnceInternals(owner);
  const native = await commitInventoryScopedTransferOperation({
    storage: internals.storage,
    ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }),
    clock: internals.clock,
    deficitPolicy: internals.deficitPolicy,
    intentFingerprint,
    command,
  });
  if (native !== undefined) return native;
  /** Only Prepare can repeat an explicit package-owner revision requiring retained-event validation. */
  const prepare = command.action === InventoryTransferLifecycleAction.Prepare ? command.input : undefined;
  const result = await commitInventoryOperation({
    /** Resolve definitions from this attempt's accepted publication. */
    catalog: (world) => inventoryCatalogForPublishedWorld(world, internals.configuredCatalog),
    storage: internals.storage,
    operationId,
    intentFingerprint,
    ...(prepare === undefined ? {} : {
      /** Reject a mismatching package owner before completed replay or frozen Applying repair resumes. */
      assertRetainedIntent: (retained: InventoryDurableOperation) => assertInventoryTransferPrepareRetainedIntent(
        prepare, inventoryRetainedOperationEvent(retained)),
    }),
    clock: internals.clock,
    deficitPolicy: internals.deficitPolicy,
    /** Only Prepare removes ordinary stock from the claim pool. */
    plan: ({ world }) => {
      const catalog = inventoryCatalogForPublishedWorld(world, internals.configuredCatalog);
      const event = planEvent(catalog, world);
      return {
        event,
        reservationProtection: event.transferLifecycle?.action === InventoryTransferLifecycleAction.Prepare
          ? InventoryReservationProtection.ProtectClaims
          : InventoryReservationProtection.RecordPhysicalTruth,
      };
    },
  });
  const event = result.event;
  if (event === undefined)
    throw new Error("Inventory transfer operation completed without an event.");
  const transfer = inventorySparseRecordValue(result.world.projection.transfers, transferId);
  if (transfer === undefined)
    throw new Error(
      `Inventory transfer '${transferId}' is missing after publication.`
    );
  return {
    receipt: result.receipt,
    event,
    transfer,
    replayed: result.replayed,
  };
}

/** Resolve one transfer from a published world or fail closed for an unknown identity. */
function requirePublishedInventoryTransfer(
  world: InventoryWorldState,
  transferId: string
): InventoryTransfer {
  const transfer = inventorySparseRecordValue(world.projection.transfers, transferId);
  if (transfer === undefined)
    throw new Error(`Unknown inventory transfer '${transferId}'.`);
  return transfer;
}

/** Private implementation of append-only retained catalogue publication. */
class InventoryOnceCatalogImplementation implements InventoryOnceCatalogApi {
  /** Owning façade. */
  private readonly owner: InventoryOnce;

  /** Bind catalogue publication to one façade. */
  constructor(owner: InventoryOnce) {
    this.owner = owner;
  }

  /** Read one item's definitions and requested composition dependencies at one publication fence. */
  async inspectItem(input: InventoryOnceInspectItemCatalogInput): Promise<InventoryOnceItemCatalogInspection> {
    return inspectInventoryItemCatalog(requireInventoryOnceInternals(this.owner), input);
  }

  /** Read one exact retained item/form revision from the published catalogue. */
  async itemRevision(
    revisionId: string
  ): Promise<InventoryItemDefinitionRevision> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [{ kind: InventoryCatalogRecordKind.ItemRevision, id: revisionId }]);
    return catalog.itemRevision(revisionId);
  }

  /** Read an exact package without requiring the application to know its owning item first. */
  async packagingRevision(revisionId: string): Promise<InventoryPackagingDefinitionRevision> {
    const catalog = await readInventoryCatalogForFacade(requireInventoryOnceInternals(this.owner), [{ kind: InventoryCatalogRecordKind.PackagingRevision, id: revisionId }]);
    return catalog.packagingRevision(revisionId);
  }

  /** Read the current active item/form revision for one stable item identity. */
  async activeItem(itemId: string): Promise<InventoryItemDefinitionRevision> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [{ kind: InventoryCatalogRecordKind.ActiveItem, id: itemId }]);
    return catalog.activeItem(itemId);
  }

  /** List all retained immutable item/form revisions for one stable item identity. */
  async itemRevisionsForItem(
    itemId: string
  ): Promise<readonly InventoryItemDefinitionRevision[]> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [], [{ index: InventoryCatalogQueryIndex.ItemRevisionsByItem, id: itemId }]);
    return catalog.itemRevisionsForItem(itemId);
  }

  /** Publish the original business declaration through indexed admission and the shared operation fence. */
  async extend(input: InventoryOnceExtendCatalogInput): Promise<InventoryCatalogPublicationResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    const intentFingerprint = inventoryCatalogExtensionIntentFingerprint(input);
    return commitInventoryCatalogOperation({
      storage: internals.storage, header: input, intentFingerprint, clock: internals.clock,
      allowUnchanged: true, declaration: { kind: "extension", extension: input.extension },
    });
  }

  /** Publish the complete supplied catalogue only when it advances durable definition truth. */
  async publish(
    input: InventoryOncePublishCatalogInput
  ): Promise<InventoryOnceEventResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    const event = createInventoryCatalogPublicationEvent({
      ...input,
      catalog: internals.catalog,
    });
    const result = await commitInventoryCatalogOperation({
      storage: internals.storage, header: input, intentFingerprint: inventoryEventIntentFingerprint(event),
      clock: internals.clock, allowUnchanged: false,
      /** Keep a complete configured declaration distinct from extension/rebase semantics. */
      declaration: { kind: "complete", catalog: internals.catalog },
    });
    return createInventoryOnceEventResult(result);
  }
}

/** Build business metadata from the selected immutable lookup and exact relationship results. */
function inventoryItemCatalogInspection({
  input, catalog, fence, compositions,
}: InventoryItemCatalogInspectionInput): InventoryOnceItemCatalogInspection {
  const itemRevisions = catalog.itemRevisionsForItem(input.itemId);
  const packagingRevisions: InventoryPackagingDefinitionRevision[] = [];
  for (const item of itemRevisions) {
    for (const packaging of catalog.packagingRevisionsForItemRevision(item.revisionId)) packagingRevisions.push(packaging);
  }
  packagingRevisions.sort(/** Order immutable definitions by exact revision identity. */ (left, right) => compareInventoryIdentityText(left.revisionId, right.revisionId));
  /** Deduplicate composition outputs by their exact item revision identity. */
  const outputItems = new Map<string, InventoryItemDefinitionRevision>();
  for (const composition of compositions) for (const output of composition.outputs) {
    outputItems.set(output.itemRevisionId, catalog.itemRevision(output.itemRevisionId));
  }
  return {
    itemId: input.itemId, worldRevision: fence.worldRevision, recordSequence: fence.recordSequence, lookup: catalog,
    ...(itemRevisions.length === 0 ? {} : { activeItem: catalog.activeItem(input.itemId) }),
    itemRevisions, packagingRevisions, compositions,
    compositionOutputItemRevisions: [...outputItems.values()].sort(/** Order immutable definitions by exact revision identity. */ (left, right) => compareInventoryIdentityText(left.revisionId, right.revisionId)),
  };
}

/** Bind inspection metadata to one complete world and journal fence. */
async function inspectInventoryItemCatalog(
  internals: InventoryOnceInternals,
  input: InventoryOnceInspectItemCatalogInput,
): Promise<InventoryOnceItemCatalogInspection> {
  return inventoryItemCatalogInspection(await captureInventoryItemCatalog(internals, input, true));
}

/** Private implementation of revision-frozen heterogeneous composition reads/opening. */
class InventoryOnceCompositionsImplementation
  implements InventoryOnceCompositionsApi
{
  /** Owning façade. */
  private readonly owner: InventoryOnce;

  /** Bind composition operations to one façade. */
  constructor(owner: InventoryOnce) {
    this.owner = owner;
  }

  /** Read one exact composition revision already present in durable catalogue truth. */
  async definition(
    revisionId: InventoryCompositionRevisionId
  ): Promise<InventoryCompositionDefinitionRevision> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [{ kind: InventoryCatalogRecordKind.CompositionRevision, id: revisionId }]);
    return catalog.compositionRevision(revisionId);
  }

  /** Read the current durable active revision for one stable composition identity. */
  async activeDefinition(
    compositionId: InventoryCompositionId
  ): Promise<InventoryCompositionDefinitionRevision> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [{ kind: InventoryCatalogRecordKind.ActiveComposition, id: compositionId }]);
    return catalog.activeComposition(compositionId);
  }

  /** Read the exact composition attached to one immutable source package revision. */
  async forSourcePackagingRevision(
    packagingRevisionId: string
  ): Promise<InventoryCompositionDefinitionRevision> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [{ kind: InventoryCatalogRecordKind.SourceComposition, id: packagingRevisionId }]);
    return catalog.compositionForSourcePackagingRevision(packagingRevisionId);
  }

  /** Preview exact composition outputs and source-lot meaning at one published head for scoped costing. */
  async previewOpen(input: InventoryOnceOpenCompositionInput): Promise<InventoryCompositionOpenPreview> {
    const internals = requireInventoryOnceInternals(this.owner);
    const prepared = await prepareInventoryCompositionOpen({ storage: internals.storage, ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }), command: input });
    return { event: prepared.event, worldRevision: prepared.worldRevision, recordSequence: prepared.recordSequence };
  }

  /** Open whole exact packages using their immutable composition rather than the active pointer. */
  async open(
    input: InventoryOnceOpenCompositionInput
  ): Promise<InventoryOnceEventResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    const intentFingerprint = inventoryCompositionOpenIntentFingerprint(input);
    const indexed = await commitInventoryIndexedCompositionOpen(this.owner, input, intentFingerprint);
    if (indexed !== undefined) return indexed;
    const result = await commitInventoryOperation({
      /** Resolve definitions from this attempt's accepted publication. */
      catalog: (world) => inventoryCatalogForPublishedWorld(world, internals.configuredCatalog),
      storage: internals.storage,
      operationId: input.operationId,
      intentFingerprint,
      clock: internals.clock,
      deficitPolicy: internals.deficitPolicy,
      /** Build exact outputs from the same published world/catalog revision being committed. */
      plan: ({ world, recordedAtEpochMs }) => {
        assertInventoryLifecycleTimeWasRecorded(
          input.occurredAtEpochMs,
          recordedAtEpochMs,
          "composition opening"
        );
        const catalog = inventoryCatalogForPublishedWorld(
          world,
          internals.configuredCatalog
        );
        return {
          event: createInventoryCompositionOpenEvent({
            ...input,
            catalog,
            projection: world.projection,
          }),
        };
      },
    });
    return createInventoryOnceEventResult(result);
  }
}

/** Commit a composition from scoped metadata, retaining original intent before any derived read. */
async function commitInventoryIndexedCompositionOpen(
  owner: InventoryOnce,
  input: InventoryOnceOpenCompositionInput,
  intentFingerprint: string,
): Promise<InventoryOnceEventResult | undefined> {
  const internals = requireInventoryOnceInternals(owner);
  const storage = internals.storage;
  if (!inventoryStorageSupportsSegmentedComposition(storage)) return undefined;
  /** Exact retries keep the original event even if source stock or lot metadata has since changed. */
  const replay = async (preservePlanningFailure?: () => never, capture?: InventoryOperationRead): Promise<InventoryOnceEventResult | undefined> => {
    /** Only the recovery lookup is diagnostic; intent and retained-plan repair stay authoritative. */
    let operation: InventoryDurableOperation | undefined;
    try {
      operation = await storage.readOperation(input.operationId, capture);
    } catch (error) {
      if (preservePlanningFailure !== undefined) return preservePlanningFailure();
      throw error;
    }
    if (operation === undefined) return undefined;
    if (operation.intentFingerprint !== intentFingerprint) throw new Error("Inventory operationId was retried with changed intent.");
    const { receipt, event } = await replayInventoryOperation(storage, operation);
    return createInventoryOnceEventResult({ receipt, ...(event === undefined ? {} : { event }), replayed: true });
  };
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const capture: InventoryOperationRead = {};
    const retained = await replay(undefined, capture);
    if (retained !== undefined) return retained;
    /** Real publisher failures stay visible; only pre-publication races may replan. */
    let publicationAttempted = false;
    try {
      const prepared = await prepareInventoryCompositionOpen({ ...capture, storage, ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }), command: input });
      const recordedAtEpochMs = internals.clock.nowEpochMs();
      assertInventoryLifecycleTimeWasRecorded(input.occurredAtEpochMs, recordedAtEpochMs, "composition opening");
      publicationAttempted = true;
      const committed = await storage.commitSegmentedStockEvent({
        ...capture,
        catalogRoot: prepared.catalogRoot, ...(prepared.initialCatalog === undefined ? {} : { initialCatalog: prepared.initialCatalog }), operationId: input.operationId, intentFingerprint,
        recordedAtEpochMs, deficitPolicy: internals.deficitPolicy, event: prepared.event,
        expectedWorldRevision: prepared.worldRevision, expectedRecordSequence: prepared.recordSequence,
        placementGenealogyRole: InventoryPlacementGenealogyRole.SourceContext,
      });
      if (committed !== undefined) {
        return {
          receipt: { operationId: input.operationId, recordedAtEpochMs: committed.recordedAtEpochMs, worldRevision: committed.worldRevision, eventId: committed.event.eventId },
          event: committed.event, replayed: committed.replayed,
        };
      }
      const latest = await storage.readSegmentedStockHead();
      if (latest.worldRevision === prepared.worldRevision && latest.recordSequence === prepared.recordSequence) {
        // A stable-head decline denotes an unsupported event shape, not contention.
        return undefined;
      }
    } catch (error) {
      if (error instanceof InventoryApplyingOperationConflictError) {
        await resumeInventoryDurableOperation(storage, error.applyingOperationId);
        continue;
      }
      if (error instanceof InventoryWorldRevisionConflictError || error instanceof InventoryCatalogRevisionConflictError) continue;
      if (!publicationAttempted) {
        const concurrent = await replay(
          /** A failed probe cannot supersede the source read that stopped planning. */
          () => { throw error; },
        );
        if (concurrent !== undefined) return concurrent;
      }
      throw error;
    }
  }
  const concurrent = await replay();
  if (concurrent !== undefined) return concurrent;
  throw new Error("Inventory composition operation '" + input.operationId + "' could not freeze one published revision after 8 attempts.");
}

/** Private implementation of reusable physical transformation-definition reads and previews. */
class InventoryOnceTransformationsImplementation
  implements InventoryOnceTransformationsApi
{
  /** Owning façade. */
  private readonly owner: InventoryOnce;
  /** Bind transformation discovery and planning to one façade. */
  constructor(owner: InventoryOnce) {
    this.owner = owner;
  }
  /** Read one exact transformation definition from the published catalogue. */
  async definition(
    revisionId: InventoryTransformationRevisionId
  ): Promise<InventoryTransformationDefinitionRevision> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [{ kind: InventoryCatalogRecordKind.TransformationRevision, id: revisionId }]);
    return catalog.transformationRevision(revisionId);
  }
  /** Use the native pointer index, or the captured catalogue on a canonical adapter. */
  async activePage(input: Parameters<ActiveTransformationPageReader>[0]) {
    const { storage, configuredCatalog } = requireInventoryOnceInternals(this.owner);
    if (!Number.isSafeInteger(input.limit) || input.limit < 1) throw new Error("Invalid transformation page size.");
    if (storage.readActiveTransformationPage) return storage.readActiveTransformationPage(input);
    const world = await storage.readWorld();
    if (world.catalogCommitment !== input.catalogRoot)
      throw new InventoryCatalogRevisionConflictError(input.catalogRoot, world.catalogCommitment);
    const catalog = inventoryCatalogForPublishedWorld(world, configuredCatalog);
    const pointers = [];
    for (const id of Object.keys(catalog.activeTransformationRevisionIds)) {
      const key = inventoryIntentFingerprint([InventoryCatalogRecordKind.ActiveTransformation, id]);
      if (input.afterKey === undefined || key > input.afterKey) pointers.push({ id, key });
    }
    pointers.sort(/** Match durable pointer ordering. */ (left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
    const page = pointers.slice(0, input.limit);
    return {
      definitions: page.map(/** Hydrate the selected revisions. */ row => catalog.activeTransformation(row.id)),
      ...(pointers.length > page.length && { nextAfterKey: page.at(-1)!.key }),
    };
  }

  /** Read the active immutable definition for one stable transformation identity. */
  async activeDefinition(
    transformationId: InventoryTransformationId
  ): Promise<InventoryTransformationDefinitionRevision> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [{ kind: InventoryCatalogRecordKind.ActiveTransformation, id: transformationId }]);
    return catalog.activeTransformation(transformationId);
  }
  /** List every retained definition revision that touches one stable item identity. */
  async definitionsForItem(
    itemId: string
  ): Promise<readonly InventoryTransformationDefinitionRevision[]> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [], [{ index: InventoryCatalogQueryIndex.TransformationsForItem, id: itemId }]);
    return catalog.transformationsForItem(itemId);
  }
  /** List current definitions that consume one exact item/form revision. */
  async fromRevision(
    itemRevisionId: string
  ): Promise<readonly InventoryTransformationDefinitionRevision[]> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [], [{ index: InventoryCatalogQueryIndex.TransformationsFromRevision, id: itemRevisionId }]);
    return catalog.transformationsFromRevision(itemRevisionId);
  }
  /** List current definitions that produce one exact item/form revision. */
  async toRevision(
    itemRevisionId: string
  ): Promise<readonly InventoryTransformationDefinitionRevision[]> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [], [{ index: InventoryCatalogQueryIndex.TransformationsToRevision, id: itemRevisionId }]);
    return catalog.transformationsToRevision(itemRevisionId);
  }
  /** List current definitions that connect one exact input/output form pair. */
  async betweenRevisions(
    fromRevisionId: string,
    toRevisionId: string
  ): Promise<readonly InventoryTransformationDefinitionRevision[]> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [], [{ index: InventoryCatalogQueryIndex.TransformationsFromRevision, id: fromRevisionId }]);
    return catalog.transformationsBetweenRevisions(fromRevisionId, toRevisionId);
  }
  /** Preview each exact transformation input independently; overlapping stock may contribute to several lines. */
  async plan(
    input: InventoryOncePlanTransformationDefinitionInput
  ): Promise<InventoryOnceTransformationPlan> {
    const internals = requireInventoryOnceInternals(this.owner);
    const scoped = await readInventoryScopedTransformationPlan({
      ...input,
      storage: internals.storage,
      ...(internals.configuredCatalog === undefined ? {} : { configuredCatalog: internals.configuredCatalog }),
    });
    if (scoped !== undefined) return scoped;
    const world = await internals.storage.readWorld();
    return planInventoryTransformationPreview({
      ...input,
      catalog: inventoryCatalogForPublishedWorld(world, internals.configuredCatalog),
      worldRevision: world.revision,
      /** The canonical route keeps the same complete published projection. */
      positionsForSelector: (selector) => findInventoryPositions(world.projection, selector),
    });
  }
}

/** Private implementation of revision-frozen read-only collection/taxonomy views. */
class InventoryOnceCollectionsImplementation
  implements InventoryOnceCollectionsApi
{
  /** Owning façade. */
  private readonly owner: InventoryOnce;

  /** Bind collection reads to one façade. */
  constructor(owner: InventoryOnce) {
    this.owner = owner;
  }

  /** Read one exact collection revision already present in durable catalogue truth. */
  async definition(
    revisionId: InventoryCollectionRevisionId
  ): Promise<InventoryCollectionDefinitionRevision> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [{ kind: InventoryCatalogRecordKind.CollectionRevision, id: revisionId }]);
    return catalog.collectionRevision(revisionId);
  }

  /** Read the current durable active revision for one stable collection identity. */
  async activeDefinition(
    collectionId: InventoryCollectionId
  ): Promise<InventoryCollectionDefinitionRevision> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [{ kind: InventoryCatalogRecordKind.ActiveCollection, id: collectionId }]);
    return catalog.activeCollection(collectionId);
  }

  /** Summarize exact member identities plus only explicitly compatible roll-ups. */
  async summary(
    input: InventoryOnceCollectionSummaryInput
  ): Promise<InventoryCollectionSummary> {
    const internals = requireInventoryOnceInternals(this.owner);
    const scoped = await readInventoryScopedCollectionSummary({
      ...input,
      storage: internals.storage,
      ...(internals.configuredCatalog === undefined ? {} : { configuredCatalog: internals.configuredCatalog }),
    });
    if (scoped !== undefined) return scoped;
    const world = await internals.storage.readWorld();
    return summarizeInventoryCollection({
      catalog: inventoryCatalogForPublishedWorld(world, internals.configuredCatalog),
      projection: world.projection,
      collectionRevisionId: input.collectionRevisionId,
      ...(input.scope === undefined ? {} : { scope: input.scope }),
    });
  }
}

/** Private implementation of revision-frozen mutual-fungibility reads and movements. */
class InventoryOnceFungibilityImplementation
  implements InventoryOnceFungibilityApi
{
  /** Owning façade. */
  private readonly owner: InventoryOnce;

  /** Bind mutual-fungibility operations to one façade. */
  constructor(owner: InventoryOnce) {
    this.owner = owner;
  }

  /** Read one exact pool revision already present in durable catalogue truth. */
  async definition(
    revisionId: InventoryFungibilityRevisionId
  ): Promise<InventoryFungibilityPoolDefinitionRevision> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [{ kind: InventoryCatalogRecordKind.FungibilityRevision, id: revisionId }]);
    return catalog.fungibilityRevision(revisionId);
  }

  /** Read the current durable active revision for one stable pool identity. */
  async activeDefinition(
    poolId: InventoryFungibilityPoolId
  ): Promise<InventoryFungibilityPoolDefinitionRevision> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = await readInventoryCatalogForFacade(internals, [{ kind: InventoryCatalogRecordKind.ActiveFungibility, id: poolId }]);
    return catalog.activeFungibilityPool(poolId);
  }

  /** Summarize exact member stock in one immutable common-basis revision. */
  async summary(
    input: InventoryOnceFungibilitySummaryInput
  ): Promise<InventoryFungibilitySummary> {
    const internals = requireInventoryOnceInternals(this.owner);
    const scoped = await readInventoryScopedFungibilitySummary({
      ...input,
      storage: internals.storage,
      ...(internals.configuredCatalog === undefined ? {} : { configuredCatalog: internals.configuredCatalog }),
    });
    if (scoped !== undefined) return scoped;
    const world = await internals.storage.readWorld();
    return summarizeInventoryFungibility({
      catalog: inventoryCatalogForPublishedWorld(world, internals.configuredCatalog),
      projection: world.projection,
      fungibilityRevisionId: input.fungibilityRevisionId,
      ...(input.scope === undefined ? {} : { scope: input.scope }),
    });
  }

  /** Preview exact FIFO/FEFO member lines without writing inventory truth. */
  async plan(input: InventoryOncePlanFungibilityInput): Promise<InventoryFungibilityAllocationPlan> {
    const internals = requireInventoryOnceInternals(this.owner);
    const scoped = await readInventoryScopedFungibilityPlan({
      ...input, storage: internals.storage, clock: internals.clock, deficitPolicy: internals.deficitPolicy,
      ...(internals.configuredCatalog === undefined ? {} : { configuredCatalog: internals.configuredCatalog }),
    });
    if (scoped !== undefined) return scoped;
    const world = await internals.storage.readWorld();
    /** Canonical current time follows capture of the published world, matching the native attempt boundary. */
    const request = { ...input, atEpochMs: input.atEpochMs ?? internals.clock.nowEpochMs() };
    return planInventoryFungibilityPreview({ ...request, world,
      catalog: inventoryCatalogForPublishedWorld(world, internals.configuredCatalog),
    }, internals.deficitPolicy);
  }

  /** Issue exact selected member items while retaining their real identities. */
  async issue(
    input: InventoryOnceIssueFungibleInput
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryFungibilityMovement(
      this.owner,
      InventoryFungibilityMovementKind.Issue,
      input
    );
  }

  /** Transfer exact selected member items while retaining every non-placement dimension. */
  async transfer(
    input: InventoryOnceTransferFungibleInput
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryFungibilityMovement(
      this.owner,
      InventoryFungibilityMovementKind.Transfer,
      input,
      input.toPlacementNodeId
    );
  }

  /** Scrap exact selected member items under one explicit physical-truth reason. */
  async scrap(
    input: InventoryOnceScrapFungibleInput
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryFungibilityMovement(
      this.owner,
      InventoryFungibilityMovementKind.Scrap,
      input
    );
  }
}

/** Resolve unpack's effective destination while preserving the position owner's exact identity rules. */
function inventoryUnpackDestination(
  input: Pick<InventoryOnceUnpackInput, "from" | "toPlacementNodeId">
): string | undefined {
  const destination = input.toPlacementNodeId ?? input.from.placementNodeId;
  if (destination !== undefined) assertInventoryIdentity(destination, "unpack destination placementNodeId");
  return destination;
}

/** Private implementation of the safe physical-stock command surface. */
class InventoryOnceStockImplementation implements InventoryOnceStockApi {
  /** Owning façade. */
  private readonly owner: InventoryOnce;

  /** Bind stock commands to one façade. */
  constructor(owner: InventoryOnce) {
    this.owner = owner;
  }

  /** Receive stock from outside this inventory world. */
  async receive(input: InventoryOnceReceiveInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "receive", header: input,
      lines: [{ ...input, position: input.to, role: "to" }],
      /** Resolve this public verb through its existing pure builder. */
      buildEvent: (catalog) => createInventoryReceiptEvent({ ...input, catalog }),
    });
  }

  /** Receive several exact item/lot/package lines atomically. */
  async receiveMany(input: InventoryOnceReceiveManyInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "receive-many", header: input,
      lines: input.lines.map(/** Retain each original receipt destination in command intent. */ (line) => ({ ...line, position: line.to, role: "to" })),
      /** Resolve this public verb through its existing pure builder. */
      buildEvent: (catalog) => createInventoryReceiptManyEvent({ ...input, catalog }),
    });
  }

  /** Issue/dispense stock out of this inventory world. */
  async issue(input: InventoryOnceIssueInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "issue", header: input,
      lines: [{ ...input, position: input.from, role: "from" }],
      /** Resolve this public verb through its existing pure builder. */
      buildEvent: (catalog) => createInventoryIssueEvent({ ...input, catalog }),
    });
  }

  /** Issue several exact stock positions atomically. */
  async issueMany(input: InventoryOnceIssueManyInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "issue-many", header: input,
      lines: input.lines.map(/** Retain each original physical source in command intent. */ (line) => ({ ...line, position: line.from, role: "from" })),
      /** Resolve this public verb through its existing pure builder. */
      buildEvent: (catalog) => createInventoryIssueManyEvent({ ...input, catalog }),
    });
  }

  /** Select FIFO/FEFO sources and issue them atomically. */
  async issueByPolicy(
    input: InventoryOnceIssueByPolicyInput
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryPolicyMovement(
      this.owner,
      InventoryPolicyMovementKind.Issue,
      input
    );
  }

  /** Plan several identified FIFO/FEFO requests and issue one atomic event. */
  async issueManyByPolicy(
    input: InventoryOnceIssueManyByPolicyInput
  ): Promise<InventoryOncePolicyBatchResult> {
    return commitInventoryPolicyBatch(
      this.owner,
      InventoryPolicyMovementKind.Issue,
      input
    );
  }

  /** Intentionally detach stock from a known placement while preserving every other dimension. */
  async detach(input: InventoryOnceDetachInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "detach", header: input,
      lines: [{ ...input, position: input.from, role: "from" }],
      /** Resolve this public verb through its existing pure builder. */
      buildEvent: (catalog) => createInventoryDetachEvent({ ...input, catalog }),
    });
  }

  /** Place or recover detached/missing stock at one known direct placement node. */
  async place(input: InventoryOncePlaceInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "place", header: input,
      lines: [{ ...input, position: input.from, role: "from" }],
      extraIntent: [input.into.trim()],
      /** Resolve this public verb through its existing pure builder. */
      buildEvent: (catalog) => createInventoryPlaceEvent({ ...input, catalog }),
    });
  }

  /** Mark placed or detached stock as genuinely missing while keeping quantity conserved. */
  async markMissing(input: InventoryOnceMarkMissingInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "mark-missing", header: input,
      lines: [{ ...input, position: input.from, role: "from" }],
      /** Resolve this public verb through its existing pure builder. */
      buildEvent: (catalog) => createInventoryMarkMissingEvent({ ...input, catalog }),
    });
  }

  /**
   * Move stock to another direct placement, preserving every other dimension when fully witnessed.
   * Under Record, an unwitnessed shortage portion omits its optional lot; the witnessed portion retains it.
   */
  async transfer(input: InventoryOnceTransferInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "transfer", header: input,
      lines: [{ ...input, position: input.from, role: "from" }],
      recordedTransfer: true,
      /** Resolve this public verb through its existing pure builder. */
      buildEvent: (catalog) => createInventoryTransferEvent({ ...input, catalog }),
    });
  }

  /**
   * Move several exact positions as one conserved immutable transfer fact.
   * Fully witnessed portions preserve every non-placement dimension; under Record,
   * unwitnessed shortage portions omit their optional lot.
   */
  async transferMany(input: InventoryOnceTransferManyInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "transfer-many", header: input,
      lines: input.lines.map(/** Retain each original physical source in command intent. */ (line) => ({ ...line, position: line.from, role: "from" })),
      recordedTransfer: true,
      /** Resolve this public verb through its existing pure builder. */
      buildEvent: (catalog) => createInventoryTransferManyEvent({ ...input, catalog }),
    });
  }

  /** Select FIFO/FEFO sources from one direct placement and transfer them atomically. */
  async transferByPolicy(
    input: InventoryOnceTransferByPolicyInput
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryPolicyMovement(
      this.owner,
      InventoryPolicyMovementKind.Transfer,
      input,
      input.toPlacementNodeId
    );
  }

  /** Plan several identified FIFO/FEFO requests and publish one conserved transfer event. */
  async transferManyByPolicy(
    input: InventoryOnceTransferManyByPolicyInput
  ): Promise<InventoryOncePolicyBatchResult> {
    return commitInventoryPolicyBatch(
      this.owner,
      InventoryPolicyMovementKind.Transfer,
      input,
      input.toPlacementNodeId
    );
  }

  /** Change only status/disposition. */
  async changeStatus(
    input: InventoryOnceChangeStatusInput
  ): Promise<InventoryOnceEventResult> {
    const from = requireStockPositionInput(input.from, "change status");
    return this.commitReclassification(input, {
      ...from,
      statusId: requireChangedIdentity(from.statusId, input.toStatusId, "status"),
    });
  }

  /** Remove stock status without changing any other position field. */
  async clearStatus(
    input: InventoryOnceClearStatusInput
  ): Promise<InventoryOnceEventResult> {
    const from = requireStockPositionInput(input.from, "clear status");
    const { statusId, ...withoutStatus } = from;
    requirePresentIdentity(statusId, "status");
    return this.commitReclassification(input, withoutStatus);
  }

  /** Change only legal/economic ownership. */
  async changeOwner(
    input: InventoryOnceChangeOwnerInput
  ): Promise<InventoryOnceEventResult> {
    const from = requireStockPositionInput(input.from, "change owner");
    return this.commitReclassification(input, {
      ...from,
      ownerId: requireChangedIdentity(from.ownerId, input.toOwnerId, "owner"),
    });
  }

  /** Remove legal/economic owner without changing any other position field. */
  async clearOwner(
    input: InventoryOnceClearOwnerInput
  ): Promise<InventoryOnceEventResult> {
    const from = requireStockPositionInput(input.from, "clear owner");
    const { ownerId, ...withoutOwner } = from;
    requirePresentIdentity(ownerId, "owner");
    return this.commitReclassification(input, withoutOwner);
  }

  /** Change only physical custody/possession. */
  async changeCustodian(
    input: InventoryOnceChangeCustodianInput
  ): Promise<InventoryOnceEventResult> {
    const from = requireStockPositionInput(input.from, "change custodian");
    return this.commitReclassification(input, {
      ...from,
      custodianId: requireChangedIdentity(
        from.custodianId,
        input.toCustodianId,
        "custodian"
      ),
    });
  }

  /** Remove custodian/possessor without changing any other position field. */
  async clearCustodian(
    input: InventoryOnceClearCustodianInput
  ): Promise<InventoryOnceEventResult> {
    const from = requireStockPositionInput(input.from, "clear custodian");
    const { custodianId, ...withoutCustodian } = from;
    requirePresentIdentity(custodianId, "custodian");
    return this.commitReclassification(input, withoutCustodian);
  }

  /** Change only disposition authority. */
  async changeDispositionAuthority(
    input: InventoryOnceChangeDispositionAuthorityInput
  ): Promise<InventoryOnceEventResult> {
    const from = requireStockPositionInput(
      input.from,
      "change disposition authority"
    );
    return this.commitReclassification(input, {
      ...from,
      dispositionAuthorityId: requireChangedIdentity(
        from.dispositionAuthorityId,
        input.toDispositionAuthorityId,
        "disposition authority"
      ),
    });
  }

  /** Remove disposition authority without changing any other position field. */
  async clearDispositionAuthority(
    input: InventoryOnceClearDispositionAuthorityInput
  ): Promise<InventoryOnceEventResult> {
    const from = requireStockPositionInput(
      input.from,
      "clear disposition authority"
    );
    const { dispositionAuthorityId, ...withoutAuthority } = from;
    requirePresentIdentity(dispositionAuthorityId, "disposition authority");
    return this.commitReclassification(input, withoutAuthority);
  }

  /** Set one item-defined extra dimension while preserving every other dimension. */
  async changeQualifiedDimension(
    input: InventoryOnceChangeQualifiedDimensionInput
  ): Promise<InventoryOnceEventResult> {
    return this.commitReclassification(
      input,
      createPositionWithChangedQualifiedDimension(input)
    );
  }

  /** Remove one configured extra dimension while preserving every other field. */
  async clearQualifiedDimension(
    input: InventoryOnceClearQualifiedDimensionInput
  ): Promise<InventoryOnceEventResult> {
    return this.commitReclassification(
      input,
      createPositionWithoutQualifiedDimension(input)
    );
  }

  /** Split one exact fungible unit into a serial identity and optional embodied node. */
  async individualize(input: InventoryOnceIndividualizeInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "individualize", header: input,
      lines: [{ ...input, position: input.from, role: "from", ...(input.asPlacementNode === undefined ? {} : { placementNode: input.asPlacementNode }) }],
      extraIntent: [input.serialId, input.asPlacementNode === undefined ? null : input.asPlacementNode.nodeId ?? input.serialId],
      catalogKeys: input.asPlacementNode === undefined ? [] : [{ kind: InventoryCatalogRecordKind.ActiveItem, id: input.from.itemId }],
      /** Existing serial and embodiment semantics determine the exact event. */
      buildEvent: (catalog) => createInventoryIndividualizeEvent({ ...input, catalog }),
    });
  }

  /** Merge one exact serialized unit back into fungible stock. */
  async deindividualize(input: InventoryOnceDeindividualizeInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "deindividualize", header: input,
      lines: [{ ...input, position: input.from, role: "from" }],
      /** Existing identity merge rules retain the exact measurements. */
      buildEvent: (catalog) => createInventoryDeindividualizeEvent({ ...input, catalog }),
    });
  }

  /** Atomically split, merge, relot, replace direct placement, or otherwise reclassify conserved stock. */
  async reclassifyMany(input: InventoryOnceReclassifyManyInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "reclassify-many", header: input,
      lines: [...input.consume.map(/** Identify consumed reclassification sources. */ (line) => ({ ...line, position: line.from, role: "consume" })),
        ...input.produce.map(/** Identify produced reclassification destinations. */ (line) => ({ ...line, position: line.to, role: "produce" }))],
      /** The established conservation owner checks every selected revision and package. */
      buildEvent: (catalog) => createInventoryReclassificationManyEvent({ ...input, catalog }),
    });
  }

  /** Preview the current complete old-revision rows and dependent blockers. */
  async planRevisionTransition(
    request: InventoryRevisionTransitionRequest,
    proposedExtension?: InventoryCatalogExtension,
  ): Promise<InventoryRevisionTransitionPlan> {
    const { storage, configuredCatalog } = requireInventoryOnceInternals(this.owner);
    return readInventoryScopedRevisionTransitionPlan({
      storage, request, ...(proposedExtension && { proposedExtension }), ...(configuredCatalog === undefined ? {} : { configuredCatalog }),
    });
  }

  /** Apply one exact, reviewed revision transition with normal atomic/idempotent durability. */
  async transitionRevision(
    input: InventoryOnceTransitionRevisionInput
  ): Promise<InventoryOnceEventResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    if (!input.plan.applicable) {
      throw new Error("Revision-transition preview is blocked; resolve its reported dependencies first.");
    }
    // Exact operation replay validates the caller's request against its frozen approval before current reads.
    assertInventoryRevisionTransitionPlanIntent(input.plan);
    const draft = createInventoryRevisionTransitionDraft({
      ...input, transition: input.plan.evidence, lines: input.plan.lines,
    });
    /** Preserve the existing normalized event fingerprint while deferring catalogue validation for new work. */
    const intentFingerprint = inventoryRevisionTransitionDraftIntentFingerprint(draft);
    /** Only a new publication or retained kernel fact needs the event owner's current-definition validation. */
    const buildEvent = (catalog: InventoryCatalogLookup): InventoryEventDraft => defineInventoryEvent({ catalog, event: draft });
    const nativeStorage = inventoryStorageSupportsScopedRevisionTransitions(internals.storage) ? internals.storage : undefined;
    const planScoped = nativeStorage === undefined ? undefined :
      /** Recheck the approved facts and protect their complete claim component at the accepted native head. */
      async (catalogContext: InventoryScopedCatalogContext, recordedAtEpochMs: number): Promise<InventoryEventDraft> => {
        const event = buildEvent(catalogContext.catalog);
        const current = await readInventoryScopedRevisionTransitionContext({
          storage: nativeStorage, catalogContext, request: input.plan.request,
        });
        assertInventoryRevisionTransitionPlanCurrent({ plan: input.plan, context: current });
        await assertInventoryScopedRevisionTransitionClaims({
          storage: nativeStorage, catalogContext, event, recordedAtEpochMs, deficitPolicy: internals.deficitPolicy,
        });
        return event;
      };
    return commitInventoryScopedMovement({
      internals, operationId: input.operationId, intentFingerprint,
      buildRequestedEvent: buildEvent,
      catalogKeys: [
        ...inventoryRevisionTransitionCatalogKeys(input.plan.request),
        ...inventoryCatalogKeysForStockLines(input.plan.lines.map(/** Retain exact package definitions from approved rows. */ (line) => ({ position: line.from, itemRevisionId: line.from.itemRevisionId }))),
      ],
      reservationProtection: InventoryReservationProtection.ProtectClaims,
      ...(planScoped === undefined ? {} : { planScoped }),
      /** The canonical route supplies its actual complete world to the same reviewed-plan checks. */
      planCanonical: (world, _recordedAtEpochMs, catalog) => {
        assertInventoryRevisionTransitionPlanCurrent({
          plan: input.plan, context: inventoryRevisionTransitionContextFromWorld(world, input.plan.request),
        });
        return buildEvent(catalog);
      },
    });
  }

  /** Convert loose/inner stock into exact intact package stock. */
  async pack(input: InventoryOncePackInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "pack", header: input,
      lines: [{ position: input.from, role: "from", amount: packageAmount(input.packageCount, input.packagingRevisionId, input.independent) }],
      /** Keep exact package conversion with the existing amount owner. */
      buildEvent: (catalog) => createInventoryPackEvent({ ...input, catalog }),
    });
  }

  /** Convert intact package stock into loose/inner stock. */
  async unpack(input: InventoryOnceUnpackInput): Promise<InventoryOnceEventResult> {
    /** Omitted destination leaves the contents at the source's direct placement. */
    const destination = inventoryUnpackDestination(input);
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "unpack", header: input,
      lines: [{ ...input, ...(destination === undefined ? {} : { toPlacementNodeId: destination }), position: input.from, role: "from",
        ...(input.from.packagingRevisionId === undefined ? {} : { amount: packageAmount(input.packageCount, input.from.packagingRevisionId, input.independent) }) }],
      extraIntent: [input.packageCount, destination ?? null],
      /** Keep exact package conversion and independent measurement checks in the existing builder. */
      buildEvent: (catalog) => createInventoryUnpackEvent({ ...input, catalog }),
    });
  }

  /** Record a physical transformation, including consumed inputs, outputs and optional lineage, even when claims become short. */
  async transform(input: InventoryOnceTransformationInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "transformation", header: input,
      lines: [
        ...input.consume.map(/** Preserve transformation input roles in retry intent. */ (line) => ({ ...line, role: "consume" })),
        ...input.produce.map(/** Preserve transformation output roles in retry intent. */ (line) => ({ ...line, role: "produce" })),
      ],
      /** The native graph owner checks this invariant from exact rows; canonical fallback uses the real forest. */
      validateCanonical: assertTransformationInputsAreDetached,
      /** Preserve the existing transformation amount and genealogy semantics. */
      buildEvent: (catalog) => createInventoryTransformationEvent({ ...input, catalog }),
    });
  }

  /** Explicitly destroy/discard stock with a reason. */
  async scrap(input: InventoryOnceScrapInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "scrap", header: input,
      lines: [{ ...input, position: input.from, role: "from" }],
      /** Resolve this public verb through its existing pure builder. */
      buildEvent: (catalog) => createInventoryScrapEvent({ ...input, catalog }),
    });
  }

  /** Destroy several exact stock positions atomically under one explicit reason. */
  async scrapMany(input: InventoryOnceScrapManyInput): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "scrap-many", header: input,
      lines: input.lines.map(/** Retain each original physical source in command intent. */ (line) => ({ ...line, position: line.from, role: "from" })),
      /** Resolve this public verb through its existing pure builder. */
      buildEvent: (catalog) => createInventoryScrapManyEvent({ ...input, catalog }),
    });
  }

  /** Select FIFO/FEFO sources and record their physical destruction atomically. */
  async scrapByPolicy(
    input: InventoryOnceScrapByPolicyInput
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryPolicyMovement(
      this.owner,
      InventoryPolicyMovementKind.Scrap,
      input
    );
  }

  /** Plan one late-history bundle through the exact commit-time replay engine. */
  async planHistorical(
    input: InventoryOnceHistoricalRepairInput
  ): Promise<InventoryOnceHistoricalRepairPlan> {
    const internals = requireInventoryOnceInternals(this.owner);
    const captured = await captureInventoryHistoricalContext(internals);
    /** Preserve the chosen defaults if a publication races dependency capture. */
    const selectedPlans: InventoryOnceReplacementPlan[] = [];
    const assertions = await buildInventoryHistoricalAssertions(internals, captured, input, undefined, selectedPlans);
    const omittedAssertionIds = normalizeHistoricalAssertionIds(
      input.omittedAssertionIds ?? [],
      "omitted historical assertionId"
    );
    const { catalog, head, history } = await prepareInventoryHistoricalReplay(
      internals, inventoryRepairDependencies(assertions, omittedAssertionIds, selectedPlans), captured
    );
    for (const plan of selectedPlans) assertReplacementPlanRevisionSelectionCurrent(plan, catalog);
    try {
      const planned = createInventoryHistoricalRepairEvent(
        {
          operationId: input.operationId,
          occurredAtEpochMs: input.occurredAtEpochMs,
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
          catalog,
          ...history,
          recordedAtEpochMs: internals.clock.nowEpochMs(),
          assertions,
          omittedAssertionIds,
        },
        internals.deficitPolicy
      );
      if (planned.event.historicalImpact === undefined) {
        throw new Error("Historical repair planner did not retain impact.");
      }
      return {
        valid: true,
        basedOnWorldRevision: head.worldRevision,
        event: planned.event,
        impact: planned.event.historicalImpact,
      };
    } catch (error) {
      if (error instanceof InventoryHistoricalReplayConflictError) {
        return {
          valid: false,
          basedOnWorldRevision: head.worldRevision,
          conflict: error.conflict,
        };
      }
      if (error instanceof InventoryHistoricalRepairMetadataError) {
        return {
          valid: false,
          basedOnWorldRevision: head.worldRevision,
          conflict: { code: "invalid-history", message: error.message },
        };
      }
      throw error;
    }
  }

  /** Append one late-history bundle as one normal atomically published repair envelope. */
  async recordHistorical(
    input: InventoryOnceHistoricalRepairInput
  ): Promise<InventoryOnceEventResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    /** Preserve the ordered caller declarations independently of current catalogue defaults. */
    const authoredIntents: string[] = [];
    /** Only returned genuine plans can constrain the revision choices of this repair. */
    const selectedPlans: InventoryOnceReplacementPlan[] = [];
    const assertions = await prepareInventoryHistoricalCallback(internals, input.operationId,
      /** Capture ordered typed assertions using current definitions for new work and frozen events on retry. */
      (source) => {
        authoredIntents.length = 0;
        selectedPlans.length = 0;
        return buildInventoryHistoricalAssertions(
          internals, "retained" in source ? { retained: source.retained?.historicalRepair?.assertions ?? [] } : source,
          input, authoredIntents, selectedPlans,
        );
      },
    );
    const omittedAssertionIds = normalizeHistoricalAssertionIds(
      input.omittedAssertionIds ?? [],
      "omitted historical assertionId"
    );
    const intentFingerprint = inventoryIntentFingerprint([
      "historical-repair-authored-v1",
      input.operationId,
      input.occurredAtEpochMs,
      input.actorId ?? null,
      input.sourcePartyId ?? null,
      input.destinationPartyId ?? null,
      input.sourceReference ?? null,
      input.reason ?? null,
      authoredIntents,
      omittedAssertionIds,
      inventoryMetadataFingerprint(input.metadata),
    ]);
    const dependencies = inventoryRepairDependencies(assertions, omittedAssertionIds, selectedPlans);
    /** Validate captured choices at the exact replay head, including coordinator retries. */
    const planEvent = (
      { catalog, history }: InventoryHistoricalPlanningContext,
      recordedAtEpochMs: number
    ): InventoryEventDraft => {
      for (const plan of selectedPlans) assertReplacementPlanRevisionSelectionCurrent(plan, catalog);
      return createInventoryHistoricalRepairEvent(
        {
          operationId: input.operationId,
          occurredAtEpochMs: input.occurredAtEpochMs,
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
          catalog,
          ...history,
          recordedAtEpochMs,
          assertions,
          omittedAssertionIds,
        },
        internals.deficitPolicy
      ).event;
    };
    const segmented =
      await commitInventorySegmentedHistoricalEventIfEligible(
        this.owner,
        input.operationId,
        intentFingerprint,
        /** Reacquire the dependency cut on each attempt. */
        () => prepareInventoryHistoricalReplay(internals, dependencies),
        planEvent
      );
    if (segmented !== undefined) return segmented;
    const result = await commitInventoryOperation({
      /** Each new planning attempt uses its published catalogue, with configured definitions only at genesis. */
      catalog: (world) => inventoryCatalogForPublishedWorld(world, internals.configuredCatalog),
      storage: internals.storage,
      operationId: input.operationId,
      intentFingerprint,
      clock: internals.clock,
      deficitPolicy: internals.deficitPolicy,
      /** Replan the exact dependency cone against the won published revision. */
      plan: async ({ world, recordedAtEpochMs }) => ({
        event: planEvent(await prepareInventoryHistoricalReplay(
          internals, dependencies, inventoryHistoricalContextFromWorld(internals, world)
        ), recordedAtEpochMs),
      }),
    });
    return createInventoryOnceEventResult(result);
  }

  /** Plan one exact correction through the same replay engine without durable writes. */
  async planCorrection(
    input: InventoryOnceCorrectInput
  ): Promise<InventoryOnceCorrectionPlan> {
    const internals = requireInventoryOnceInternals(this.owner);
    const captured = await captureInventoryHistoricalContext(internals);
    const replacementPlans = new InventoryOnceReplacementPlansImplementation(
      captured,
      `${input.operationId}:replacement`
    );
    const opaqueReplacement = await resolveInventoryReplacement(internals, input.replaceWith(replacementPlans));
    const replacement = readReplacementEventDraft(opaqueReplacement);
    const { catalog, head, history } = await prepareInventoryHistoricalReplay(
      internals, inventoryCorrectionDependencies(input.correctsEventId, replacement, opaqueReplacement), captured
    );
    assertReplacementPlanRevisionSelectionCurrent(opaqueReplacement, catalog);
    try {
      const event = createInventoryCorrectionEvent(
        {
          catalog,
          ...history,
          correctsEventId: input.correctsEventId,
          ...(replacement === undefined ? {} : { replacement }),
          operationId: input.operationId,
          occurredAtEpochMs: input.occurredAtEpochMs,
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
        },
        internals.deficitPolicy
      );
      if (event.historicalImpact === undefined) {
        throw new Error("Correction planner did not retain historical impact.");
      }
      return {
        valid: true,
        basedOnWorldRevision: head.worldRevision,
        event,
        impact: event.historicalImpact,
      };
    } catch (error) {
      if (error instanceof InventoryHistoricalReplayConflictError) {
        return {
          valid: false,
          basedOnWorldRevision: head.worldRevision,
          conflict: error.conflict,
        };
      }
      throw error;
    }
  }

  /** Append/supersede one correction using a normal declarative replacement plan. */
  async correct(
    input: InventoryOnceCorrectInput
  ): Promise<InventoryOnceEventResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    const opaqueReplacement = await prepareInventoryHistoricalCallback(internals, input.operationId,
      /** Capture authored replacement intent without resolving new active revisions on retained retry. */
      (source) => resolveInventoryReplacement(internals, input.replaceWith(new InventoryOnceReplacementPlansImplementation(
        "retained" in source ? { retained: source.retained?.correctionReplacement ?? undefined } : source,
        `${input.operationId}:replacement`,
      ))),
    );
    const replacement = readReplacementEventDraft(opaqueReplacement);
    const intentFingerprint = inventoryIntentFingerprint([
      "correction-authored-v1",
      input.operationId,
      input.correctsEventId,
      input.occurredAtEpochMs,
      input.actorId ?? null,
      input.sourcePartyId ?? null,
      input.destinationPartyId ?? null,
      input.sourceReference ?? null,
      input.reason ?? null,
      inventoryMetadataFingerprint(input.metadata),
      readReplacementAuthoredIntent(opaqueReplacement),
    ]);
    const dependencies = inventoryCorrectionDependencies(input.correctsEventId, replacement, opaqueReplacement);
    /** Validate captured choices at the exact replay head, including coordinator retries. */
    const planEvent = (
      { catalog, history }: InventoryHistoricalPlanningContext,
      _recordedAtEpochMs: number
    ): InventoryEventDraft => {
      assertReplacementPlanRevisionSelectionCurrent(opaqueReplacement, catalog);
      return createInventoryCorrectionEvent(
        {
          catalog,
          ...history,
          correctsEventId: input.correctsEventId,
          ...(replacement === undefined ? {} : { replacement }),
          operationId: input.operationId,
          occurredAtEpochMs: input.occurredAtEpochMs,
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
        },
        internals.deficitPolicy
      );
    };
    const segmented =
      await commitInventorySegmentedHistoricalEventIfEligible(
        this.owner,
        input.operationId,
        intentFingerprint,
        /** Reacquire the dependency cut on each attempt. */
        () => prepareInventoryHistoricalReplay(internals, dependencies),
        planEvent
      );
    if (segmented !== undefined) return segmented;
    const result = await commitInventoryOperation({
      /** Each new planning attempt uses its published catalogue, with configured definitions only at genesis. */
      catalog: (world) => inventoryCatalogForPublishedWorld(world, internals.configuredCatalog),
      storage: internals.storage,
      operationId: input.operationId,
      intentFingerprint,
      clock: internals.clock,
      deficitPolicy: internals.deficitPolicy,
      /** Recalculate the exact dependency cone against the won published revision. */
      plan: async ({ world, recordedAtEpochMs }) => ({
        event: planEvent(await prepareInventoryHistoricalReplay(
          internals, dependencies, inventoryHistoricalContextFromWorld(internals, world)
        ), recordedAtEpochMs),
      }),
    });
    return createInventoryOnceEventResult(result);
  }

  /** Commit one explicitly constructed one-dimension reclassification. */
  private async commitReclassification(
    input: InventoryOnceDimensionChangeInput,
    to: InventoryStockPositionInput
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "reclassification", header: input,
      lines: [{ ...input, position: input.from, role: "from" }, { ...input, position: to, role: "to" }],
      /** Named dimension changes preserve the existing exact conservation checks. */
      buildEvent: (catalog) => createInventoryReclassificationEvent({ ...input, catalog, to }),
    });
  }

}

/** Physical movement selected through one exact mutual-fungibility pool revision. */
enum InventoryFungibilityMovementKind {
  /** Selected member stock leaves inventory for use/dispense. */
  Issue = "issue",
  /** Selected member stock moves unchanged between direct placements. */
  Transfer = "transfer",
  /** Selected member stock is explicitly destroyed/discarded. */
  Scrap = "scrap",
}

/** Plan and commit one cross-item pool movement against the same published world revision. */
async function commitInventoryFungibilityMovement(
  owner: InventoryOnce,
  kind: InventoryFungibilityMovementKind,
  input: InventoryOnceFungibilityMovementInput,
  toPlacementNodeId?: string
): Promise<InventoryOnceEventResult> {
  const internals = requireInventoryOnceInternals(owner);
  const scope = normalizeInventoryFungibilityScope(input.scope ?? {});
  assertFungibilityMovementRequest(kind, input, scope, toPlacementNodeId);
  const reservationEffect = fungibilityReservationEffectForMovement(
    kind,
    toPlacementNodeId
  );
  const intentFingerprint = inventoryIntentFingerprint([
    `inventory-fungibility-${kind}`,
    input.operationId,
    input.occurredAtEpochMs,
    input.actorId ?? null,
    input.sourcePartyId ?? null,
    input.destinationPartyId ?? null,
    input.sourceReference ?? null,
    input.reason ?? null,
    inventoryMetadataFingerprint(input.metadata),
    input.fungibilityRevisionId,
    inventoryFungibilityScopeIdentity(scope),
    quantityToDecimalString(input.requested),
    input.requested.unit,
    input.method,
    input.allowExpiredLots ?? false,
    input.allowAllocatedStock ?? false,
    toPlacementNodeId ?? null,
  ]);
  /** Immutable authored planning fields reused by either accepted storage authority. */
  const planning = {
    fungibilityRevisionId: input.fungibilityRevisionId,
    requested: input.requested,
    method: input.method,
    atEpochMs: input.occurredAtEpochMs,
    reservationEffect,
    scope,
    ...(input.allowExpiredLots === undefined ? {} : { allowExpiredLots: input.allowExpiredLots }),
    ...(input.allowAllocatedStock === undefined ? {} : { allowAllocatedStock: input.allowAllocatedStock }),
  };
  const storage = inventoryStorageSupportsScopedFungibility(internals.storage) ? internals.storage : undefined;
  return commitInventoryScopedMovement({
    internals, operationId: input.operationId, intentFingerprint,
    catalogKeys: [{ kind: InventoryCatalogRecordKind.FungibilityRevision, id: input.fungibilityRevisionId }],
    ...(storage === undefined ? {} : {
      /** Capture the full selected physical and claim component under this same keyed head. */
      planScoped: async (catalogContext: InventoryScopedCatalogContext, recordedAtEpochMs: number, snapshot?: InventoryOnceReadSnapshot) => {
        assertInventoryLifecycleTimeWasRecorded(input.occurredAtEpochMs, recordedAtEpochMs, `${kind} fungibility movement`);
        const context = await readInventoryScopedFungibilityContext({ ...planning, storage, ...(snapshot && { snapshot }), catalogContext, reservationAtEpochMs: recordedAtEpochMs });
        const allocation = planInventoryFungibilityRecordingAllocationInContext({ ...planning, context,
          catalog: catalogContext.catalog, reservationAtEpochMs: recordedAtEpochMs,
        }, internals.deficitPolicy);
        assertFungibilityAllocationComplete(allocation);
        return createFungibilityMovementEvent(catalogContext.catalog, kind, input, allocation, toPlacementNodeId);
      },
    }),
    /** Explicit canonical adapters use the same shared planner against the accepted published catalogue. */
    planCanonical: async (world, recordedAtEpochMs, catalog) => {
      assertInventoryLifecycleTimeWasRecorded(input.occurredAtEpochMs, recordedAtEpochMs, `${kind} fungibility movement`);
      const allocation = planInventoryFungibilityRecordingAllocation({ ...planning, catalog, world, reservationAtEpochMs: recordedAtEpochMs }, internals.deficitPolicy);
      assertFungibilityAllocationComplete(allocation);
      return createFungibilityMovementEvent(catalog, kind, input, allocation, toPlacementNodeId);
    },
  });
}

/** Return the exact claim-feasibility effect for one validated movement kind. */
function fungibilityReservationEffectForMovement(
  kind: InventoryFungibilityMovementKind,
  toPlacementNodeId: string | undefined
): InventoryFungibilityReservationEffect {
  if (kind !== InventoryFungibilityMovementKind.Transfer) {
    return { kind: InventoryFungibilityReservationEffectKind.Deplete };
  }
  if (toPlacementNodeId === undefined) {
    throw new Error("Fungibility transfer lost destination direct placement.");
  }
  return {
    kind: InventoryFungibilityReservationEffectKind.Transfer,
    toPlacementNodeId,
  };
}

/** Reject ambiguous/unsafe pool movement combinations before planning. */
function assertFungibilityMovementRequest(
  kind: InventoryFungibilityMovementKind,
  input: InventoryOnceFungibilityMovementInput,
  scope: InventoryFungibilityScope,
  toPlacementNodeId: string | undefined
): void {
  if (
    kind !== InventoryFungibilityMovementKind.Scrap &&
    input.allowAllocatedStock === true
  ) {
    throw new Error(
      "Only fungibility scrap may skip the preference for unallocated stock."
    );
  }
  if (kind === InventoryFungibilityMovementKind.Transfer) {
    if (toPlacementNodeId === undefined || toPlacementNodeId.trim().length === 0) {
      throw new Error("Fungibility transfer needs toPlacementNodeId.");
    }
    if (scope.placementNodeIds?.length !== 1) {
      throw new Error(
        "Fungibility transfer scope must name exactly one source direct placement."
      );
    }
    if (scope.placementNodeIds[0] === toPlacementNodeId) {
      throw new Error(
        "Fungibility transfer source/destination direct placements must differ."
      );
    }
  }
  if (
    kind === InventoryFungibilityMovementKind.Scrap &&
    (input.reason ?? "").trim().length === 0
  ) {
    throw new Error("Fungibility scrap needs an explicit reason.");
  }
  if (input.metadata?.inventoryOnceFungibility !== undefined) {
    throw new Error(
      "Metadata key 'inventoryOnceFungibility' is reserved for core pool evidence."
    );
  }
}

/** Fail closed instead of inventing pooled deficit when exact member candidates are insufficient. */
function assertFungibilityAllocationComplete(
  plan: InventoryFungibilityAllocationPlan
): void {
  if (plan.shortfall.amountMinor === 0) return;
  const shortfall = `${quantityToDecimalString(plan.shortfall)} ${
    plan.shortfall.unit
  }`;
  if (plan.expiredStockWasExcluded) {
    throw new Error(
      `Inventory fungibility pool has ${shortfall} shortfall after excluding expired stock; explicitly allow expired lots to use them.`
    );
  }
  if (plan.allocationConstraintBlockedStock) {
    throw new Error(
      `Inventory fungibility pool has ${shortfall} shortfall because every exact member assignment would violate current reservation claims.`
    );
  }
  if (plan.incrementBlockedStock) {
    throw new Error(
      `Inventory fungibility pool has ${shortfall} shortfall because the request does not fit the eligible members' exact allocation increments.`
    );
  }
  throw new Error(
    `Inventory fungibility pool has insufficient eligible stock (${shortfall} shortfall).`
  );
}

/** Build one normal multi-line stock event whose lines retain actual pool member identities. */
function createFungibilityMovementEvent(
  catalog: InventoryCatalogLookup,
  kind: InventoryFungibilityMovementKind,
  input: InventoryOnceFungibilityMovementInput,
  plan: InventoryFungibilityAllocationPlan,
  toPlacementNodeId: string | undefined
): InventoryEventDraft {
  const header = inventoryCommandHeaderFromFungibilityInput(input, plan);
  if (kind === InventoryFungibilityMovementKind.Issue) {
    return createInventoryIssueManyEvent({
      catalog,
      ...header,
      lines: plan.lines.map(
        /** Preserve each selected member's exact item revision and physical position. */
        (line) => fungibilityIssueLine(line, plan.definition)
      ),
    });
  }
  if (kind === InventoryFungibilityMovementKind.Transfer) {
    if (toPlacementNodeId === undefined) {
      throw new Error("Fungibility transfer lost destination direct placement.");
    }
    return createInventoryTransferManyEvent({
      catalog,
      ...header,
      lines: plan.lines.map(
        /** Add only the destination direct placement to each exact selected member line. */
        (line) => ({
          ...fungibilityIssueLine(line, plan.definition),
          toPlacementNodeId,
        })
      ),
    });
  }
  return createInventoryScrapManyEvent({
    catalog,
    ...header,
    lines: plan.lines.map(
      /** Preserve each destroyed member identity and common-basis evidence. */
      (line) => fungibilityIssueLine(line, plan.definition)
    ),
  });
}

/** Retain normal provenance plus one reserved common-basis audit record. */
function inventoryCommandHeaderFromFungibilityInput(
  input: InventoryOnceFungibilityMovementInput,
  plan: InventoryFungibilityAllocationPlan
): InventoryCommandHeader {
  return {
    operationId: input.operationId,
    occurredAtEpochMs: input.occurredAtEpochMs,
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
    metadata: {
      ...(input.metadata ?? {}),
      inventoryOnceFungibility: {
        poolId: plan.definition.poolId,
        revisionId: plan.definition.revisionId,
        basisAxisId: plan.definition.basisAxisId,
        basisUnit: plan.definition.basisUnit,
        requested: quantityToDecimalString(plan.requested),
        method: input.method,
      },
    },
  };
}

/** Convert one selected pool member to a normal exact issue/scrap/transfer source line. */
function fungibilityIssueLine(
  line: InventoryFungibilityAllocationLine,
  definition: InventoryFungibilityPoolDefinitionRevision
): CreateInventoryIssueManyInput["lines"][number] {
  const { itemRevisionId, ...from } = line.position;
  if (itemRevisionId !== line.itemRevisionId) {
    throw new Error(
      "Fungibility allocation line item revision does not match its position."
    );
  }
  return {
    from,
    amount: line.amount,
    itemRevisionId,
    metadata: {
      fungibilityRevisionId: definition.revisionId,
      fungibilityPoolId: definition.poolId,
      selectedPoolQuantity: quantityToDecimalString(line.poolQuantity),
      selectedPoolUnit: line.poolQuantity.unit,
      selectedMemberQuantity: quantityToDecimalString(line.memberQuantity),
      selectedMemberUnit: line.memberQuantity.unit,
      allocationLayerStartedAtEpochMs: line.layerStartedAtEpochMs,
      ...(line.expiresAtEpochMs === undefined
        ? {}
        : { allocationEffectiveUseByEpochMs: line.expiresAtEpochMs }),
    },
  };
}

/** Native policy movement selected by the shared planner. */
enum InventoryPolicyMovementKind {
  /** Stock leaves inventory for dispense/use. */
  Issue = "issue",
  /** Stock moves unchanged between direct placements. */
  Transfer = "transfer",
  /** Physical stock is explicitly destroyed/discarded. */
  Scrap = "scrap",
}

/** Reserved immutable event-metadata key retaining per-request batch allocations. */
const inventoryPolicyBatchMetadataKey = "inventoryOncePolicyBatch";
/** Version of the compact replay evidence encoded under the reserved metadata key. */
const inventoryPolicyBatchMetadataVersion = 2;
/** Reserved event-metadata key identifying one recorded policy shortfall. */
const inventoryPolicyDeficitMetadataKey = "inventoryOncePolicyDeficit";
/** Version of single-request recorded-deficit evidence. */
const inventoryPolicyDeficitMetadataVersion = 1;

/** Compact immutable allocation line encoded in event metadata before position enrichment. */
type InventoryPolicyBatchAllocationEvidenceLine = Omit<
  InventoryOncePolicyBatchAllocationLine,
  "position"
>;

/** Compact recorded-deficit evidence decoded before position enrichment. */
type InventoryPolicyBatchDeficitEvidence = Omit<
  InventoryOnceRecordedDeficit,
  "position"
> & {
  /** Exact signed stock-effect position retained in the event. */
  readonly positionIdentity: string;
};

/** Compact request allocation decoded from immutable event metadata. */
interface InventoryPolicyBatchAllocationEvidence {
  /** Stable caller request identity. */
  readonly requestId: string;
  /** Stable caller result-group identity retained for replay. */
  readonly groupId: string;
  /** Exact encoded source evidence for this request. */
  readonly lines: readonly InventoryPolicyBatchAllocationEvidenceLine[];
  /** Optional durable shortfall recorded by this request under Record mode. */
  readonly deficit?: InventoryPolicyBatchDeficitEvidence;
}

/** One policy shortfall frozen as an exact signed posting and public replay evidence. */
interface InventoryPolicyRecordedDeficit {
  /** Positive exact reported quantity at the source position that takes the deficit. */
  readonly line: CreateInventoryIssueManyInput["lines"][number];
  /** Public exact evidence retained in immutable event metadata. */
  readonly evidence: InventoryOnceRecordedDeficit;
}

/** The signed pools and exact lookups needed by one policy or batch planner. */
interface InventoryPolicyStockSource {
  /** Add only exact definitions discovered in the selected physical rows. */
  catalogForPositions(positions: readonly InventoryStockPositionKey[]): Promise<InventoryCatalogLookup>;
  /** Complete signed pool plus current exact holds for this request. */
  pool(selection: ResolvedAllocationSelection): InventorySegmentedResult<InventoryScopedStockPool>;
  /** Exact current signed row for a reported source or deficit. */
  position(positionId: string): InventorySegmentedResult<InventoryStockPosition | undefined>;
  /** Current ancestry for an explicit deficit position that a later request may need. */
  ancestry(nodeId: string): InventorySegmentedResult<readonly string[]>;
  /** Exact facts for a direct contents move without visiting any descendants. */
  directContents(nodeId: string, into: string): InventorySegmentedResult<InventorySegmentedDirectContents>;
}

/** One exact reported transfer and the source facts at its publication fence. */
interface PlanRecordedExactTransferInput {
  /** Retained definitions used to interpret exact amounts. */
  readonly catalog: InventoryCatalogLookup;
  /** Normalized caller intent before partitioning witnessed and unknown stock. */
  readonly event: InventoryEventDraft;
  /** Read exact positions at the revision used for publication. */
  readonly readPosition: InventoryPolicyStockSource["position"];
}

/** Partition normalized one-to-one transfer routes using exact current source quantities. */
async function planRecordedExactTransfer({
  catalog, event, readPosition,
}: PlanRecordedExactTransferInput): Promise<InventoryEventDraft> {
  /** The normalized one-to-one draft provides both exact postings for each route. */
  const effectsByPosition = new Map<string, InventoryStockEffect>();
  for (const effect of event.stockEffects) {
    effectsByPosition.set(inventoryStockPositionIdentity(effect.position), effect);
  }
  /** Keep fully backed postings verbatim, including explicit optional measurements. */
  const witnessedEffects: InventoryStockEffect[] = [];
  /** Every backed portion carries its original exact FIFO route. */
  const witnessedRoutes: InventoryPositiveLayerProvenanceTransfer[] = [];
  /** Only partial witnesses need new amounts and signed postings. */
  const partial: InventoryTransferLine[] = [];
  /** Unbacked remainders are posted independently of witnessed lots. */
  const unknown: InventoryUnwitnessedMovementLine[] = [];
  for (const route of event.positiveLayerProvenanceTransfers ?? []) {
    const sourceId = inventoryStockPositionIdentity(route.from);
    const effect = effectsByPosition.get(sourceId);
    const destination = effectsByPosition.get(inventoryStockPositionIdentity(route.to));
    const toPlacementNodeId = route.to.placementNodeId;
    if (effect === undefined || destination === undefined || toPlacementNodeId === undefined) {
      throw new Error("Exact transfer lost a signed route endpoint.");
    }
    const requested = negateInventoryMeasurements(effect.measurementsDelta);
    const current = await readPosition(sourceId);
    const backed = current !== undefined && current.measurements.primary.quantity.amountMinor > 0;
    if (backed && inventoryMeasurementsCoverRequired(current.measurements, requested)) {
      witnessedEffects.push(effect, destination);
      witnessedRoutes.push(route);
      continue;
    }
    // Independently measured axes cannot be apportioned from the primary
    // count. A partial witness must be the whole source, with a valid remainder.
    if (backed && (
      compareQuantity(requested.primary.quantity, current.measurements.primary.quantity) <= 0 ||
      !inventoryMeasurementsCoverRequired(requested, current.measurements)
    )) {
      throw new Error("Reported transfer cannot partition independent measurements into an exact witness and remainder.");
    }
    const { itemRevisionId, ...from } = route.from;
    const witnessedMeasurements = backed ? current.measurements : undefined;
    if (witnessedMeasurements !== undefined) {
      partial.push({
        from, toPlacementNodeId, itemRevisionId,
        amount: inventoryAmountForPrimaryAllocation({
          catalog, itemRevisionId,
          position: { key: route.from, measurements: witnessedMeasurements },
          allocatedPrimary: witnessedMeasurements.primary.quantity,
        }),
        ...(effect.metadata === undefined ? {} : { metadata: effect.metadata }),
      });
    }
    if (from.serialId !== undefined) {
      throw new Error("Unwitnessed transfer cannot claim a serial identity.");
    }
    // The ledger nets signed postings at the real unlabelled key. The typed
    // portion preserves the exact report even when the row stays positive.
    const { lotId: _witnessedLot, ...unlabelledSource } = from;
    const remainder = witnessedMeasurements === undefined ? requested :
      subtractRecordedTransferWitness(requested, witnessedMeasurements);
    unknown.push({
      from: unlabelledSource, toPlacementNodeId, itemRevisionId,
      amount: reportedRemainderAmount(catalog, route.from.packagingRevisionId, remainder),
    });
  }
  if (unknown.length === 0) return event;
  const partialEvent = partial.length === 0 ? undefined : createInventoryTransferManyEvent({
    catalog, operationId: event.operationId, occurredAtEpochMs: event.occurredAtEpochMs, lines: partial,
  });
  for (const effect of partialEvent?.stockEffects ?? []) witnessedEffects.push(effect);
  for (const route of partialEvent?.positiveLayerProvenanceTransfers ?? []) witnessedRoutes.push(route);
  return createInventoryRecordedMovement({
    catalog, header: inventoryCommandHeaderFromPlacementInput(event), kind: InventoryEventKind.Transfer,
    witnessed: witnessedEffects.length === 0 ? undefined : {
      ...event, stockEffects: witnessedEffects, positiveLayerProvenanceTransfers: witnessedRoutes,
    },
    unknown,
  });
}

/** Take a witnessed portion from the exact report without adding unreported axes. */
function subtractRecordedTransferWitness(
  report: InventoryMeasurementVector,
  witness: InventoryMeasurementVector,
): InventoryMeasurementVector {
  const independent: InventoryMeasurementVector["independent"][number][] = [];
  for (const { axisId, quantity } of report.independent) {
    independent.push({
      /** Axis explicitly measured or fixed by the requested package. */
      axisId,
      /** Exact reported quantity still outside the witnessed stock. */
      quantity: subtractQuantity(quantity, inventoryMeasurementAt(witness, axisId, quantity.unit)),
    });
  }
  return {
    /** Remaining amount in the primary axis already shared by report and witness. */
    primary: {
      /** Frozen primary axis of the item revision. */
      axisId: report.primary.axisId,
      /** Exact primary quantity still outside the witnessed stock. */
      quantity: subtractQuantity(report.primary.quantity, witness.primary.quantity),
    },
    /** Only the exact report's independent axes, including any explicit zero. */
    independent,
  };
}

/** Store reported remainder axes verbatim, including measured zero for an optional axis. */
function reportedRemainderAmount(
  catalog: InventoryCatalogLookup,
  packagingRevisionId: string | undefined,
  measurements: InventoryMeasurementVector,
): InventoryAmount {
  if (packagingRevisionId === undefined) return inventoryMeasuredAmountFromVector(measurements);
  const packaging = catalog.packagingRevision(packagingRevisionId);
  const count = quantityWholeMultipleCount(measurements.primary.quantity, packaging.fixedContents.primary.quantity);
  const independent: InventoryIndependentAmountInput[] = [];
  for (const { axisId, quantity } of measurements.independent) {
    if (packaging.fixedContents.independent.some(
      /** Fixed axes come from the retained package definition when resolving the amount. */
      (axis) => axis.axisId === axisId,
    )) continue;
    independent.push({
      /** Independently reported axis not fixed by the intact package. */
      axisId,
      /** Exact decimal representation of the measured remainder. */
      value: quantityToDecimalString(quantity),
      /** Unit frozen by the item revision's axis. */
      unit: quantity.unit,
    });
  }
  return packageAmount(count, packagingRevisionId, independent);
}

/** Read policy facts from the canonical snapshot held by the staged coordinator. */
function canonicalPolicyStockSource(
  world: InventoryWorldState,
  recordedAtEpochMs: number,
  catalog: InventoryCatalogLookup
): InventoryPolicyStockSource {
  return {
    /** The canonical path already owns a real complete catalogue. */
    catalogForPositions: async () => catalog,
    /** Read only this exact signed pool from the canonical position index. */
    pool: (selection) => inventoryAllocationPoolFromWorld(world, selection, recordedAtEpochMs),
    /** Look up one optional explicit deficit position from the same snapshot. */
    position: (positionId) => world.projection.positions[positionId],
    /** Resolve the direct placement against the same published forest. */
    ancestry: (nodeId) => inventoryPlacementAncestry(world.projection.placement, nodeId),
    /** Read the same immediate facts from the coordinator's complete snapshot. */
    directContents: (nodeId, into) => {
      const childNodeIds = inventorySparseRecordValue(world.projection.placement.childNodeIdsByParentNodeId, nodeId) ?? [];
      const children = childNodeIds.map(
        /** Pair each immediate child with its live serial row when physically embodied. */
        (childId) => {
        const embodiedPosition = inventoryEmbodiedPlacementNodePosition(world, childId);
        return { nodeId: childId, ...(embodiedPosition === undefined ? {} : { embodiedPosition }) };
        }
      );
      return {
        positions: inventoryDirectPositivePositionsAtNode(world, nodeId),
        children,
        destinationAncestry: inventoryPlacementAncestry(world.projection.placement, into),
      };
    },
  };
}

/** Read policy facts through published segmented indexes. */
function segmentedPolicyStockSource(
  storage: Omit<InventorySegmentedStockPlanningCapability, "commitSegmentedStockEvent">,
  recordedAtEpochMs: number,
  context: InventoryScopedCatalogContext
): InventoryPolicyStockSource {
  /** Reuse the same reader for exact positions in this scoped planning attempt. */
  let positions: ReturnType<InventorySegmentedStockPlanningCapability["readPositionSegment"]> | undefined;
  return {
    /** Related positions extend this captured lookup without resubmitting previously resolved keys. */
    catalogForPositions: (selected) => context.catalogForKeys(inventoryCatalogKeysForStockLines(
      selected.map(/** Pin selected positions to their retained item revisions. */ (position) => ({ position, itemRevisionId: position.itemRevisionId }))
    )),
    /** Read the complete affected pool with the claim and FIFO evidence it needs. */
    pool: (selection) => storage.readSegmentedStockPool({
      selector: inventoryAllocationPoolSelector(selection),
      itemRevisionId: selection.item.revisionId,
      reservationAtEpochMs: recordedAtEpochMs,
    }),
    /** Read one exact signed row for an optional explicit deficit identity. */
    position: async (positionId) => (await (positions ??= storage.readPositionSegment())).position(positionId),
    /** Read live ancestry through the same published topology index. */
    ancestry: async (nodeId) => (await storage.readPlacementSegment()).ancestry(nodeId),
    /** Read direct rows and child bindings from the adapter's current indexes. */
    directContents: (sourceNodeId, destinationNodeId) =>
      storage.readSegmentedDirectContents({ sourceNodeId, destinationNodeId }),
  };
}

/** A physical command's frozen input and its shared scoped event planner. */
interface InventoryScopedMovementInput {
  /** Configuration of the application façade running this command. */
  readonly internals: InventoryOnceInternals;
  /** Stable operation id. */
  readonly operationId: string;
  /** Frozen command intent before any adapter await. */
  readonly intentFingerprint: string;
  /** Reject conflicting authored assertions using retained evidence before replay or repair. */
  readonly assertRetainedIntent?: (operation: InventoryDurableOperation) => void;
  /** Exact normalized command before current-stock planning may rewrite its postings. */
  readonly requestedEvent?: InventoryEventDraft;
  /** Build the original exact command when a retained kernel fact already owns this operation. */
  readonly buildRequestedEvent?: (catalog: InventoryCatalogLookup) => InventoryEventDraft;
  /** A definition-only command needs no stock-planning fence before the publisher validates it. */
  readonly exactEvent?: (catalog: InventoryCatalogLookup) => InventoryEventDraft;
  /** Exact declared definitions needed before reading selected physical pools. */
  readonly catalogKeys?: readonly InventoryCatalogKey[];
  /** Additional canonical invariant owned by the complete-world reducer. */
  readonly validateCanonical?: (world: InventoryWorldState, event: InventoryEventDraft) => void;
  /** Plan state-dependent native work using the same captured catalogue dependency closure. */
  readonly planScoped?: (context: InventoryScopedCatalogContext, recordedAtEpochMs: number, snapshot?: InventoryOnceReadSnapshot) => Promise<InventoryEventDraft>;
  /** Canonical policy whose affected-claim contract is also enforced by the native planner. */
  readonly reservationProtection?: InventoryReservationProtection;
}

/** Share publication while keeping canonical-world and selected-stock planners explicit. */
type CommitInventoryScopedMovementInput = InventoryScopedMovementInput & (
  | {
      /** Plan one event from the signed view and selected definitions. */
      readonly plan: (source: InventoryPolicyStockSource, recordedAtEpochMs: number, catalog: InventoryCatalogLookup) => Promise<InventoryEventDraft>;
      /** This planner already receives canonical stock through the shared stock source. */
      readonly planCanonical?: never;
    }
  | {
      /** Canonical adapters supply their actual accepted world to the shared event builder. */
      readonly planCanonical: (world: InventoryWorldState, recordedAtEpochMs: number, catalog: InventoryCatalogLookup) => InventoryEventDraft | Promise<InventoryEventDraft>;
      /** Exact metadata planners use their native captured context instead of a stock-source callback. */
      readonly plan?: never;
    }
);

/** Commit a scoped event through the existing segmented fence or canonical coordinator. */
async function commitInventoryScopedMovement({
  internals, operationId, intentFingerprint, assertRetainedIntent, requestedEvent, buildRequestedEvent, exactEvent, catalogKeys = [], validateCanonical, plan, planScoped, planCanonical, reservationProtection,
}: CommitInventoryScopedMovementInput): Promise<InventoryOnceEventResult> {
  const { storage, clock, deficitPolicy } = internals;
  /** Exact state-dependent commands retain their current-kernel event identity before planning. */
  const needsRetainedFactCheck = requestedEvent !== undefined || (buildRequestedEvent !== undefined && exactEvent === undefined);
  const requestedEventQuery = needsRetainedFactCheck && inventoryStorageSupportsEventQuery(storage) ? storage : undefined;
  /** Resolve receipts before planning; recovery can preserve its original failure if only the lookup fails. */
  const readScopedReplay = async (preservePlanningFailure?: () => never, capture?: InventoryOperationRead): Promise<InventoryOnceEventResult | null | undefined> => {
    /** Only storage lookup failures are diagnostic; retained intent and repair failures remain authoritative. */
    let existing: InventoryDurableOperation | undefined;
    try {
      existing = await storage.readOperation(operationId, capture);
      if (existing === undefined && requestedEventQuery !== undefined) {
        const retained = await requestedEventQuery.queryInventoryEventsByResourceKeys({ resourceKeys: ["event:" + (requestedEvent?.eventId ?? inventoryEventIdForOperation(operationId))], limit: 1 });
        if (retained.events.length !== 0) return null;
      }
    } catch (error) {
      if (preservePlanningFailure !== undefined) return preservePlanningFailure();
      throw error;
    }
    if (existing === undefined) return undefined;
    if (existing.intentFingerprint !== intentFingerprint) throw new Error("Inventory operationId was retried with changed intent.");
    assertRetainedIntent?.(existing);
    const { receipt, event } = await replayInventoryOperation(storage, existing);
    return event === undefined ? null : { receipt, event, replayed: true };
  };
  const planningStorage = inventoryStorageSupportsSegmentedStockPlanning(storage) ? storage : undefined;
  if (inventoryStorageSupportsSegmentedStockEventCommit(storage) && inventoryStorageSupportsKeyedCatalog(storage) &&
      (exactEvent !== undefined || (planningStorage !== undefined && (planScoped !== undefined || plan !== undefined))) &&
      (!needsRetainedFactCheck || requestedEventQuery !== undefined)) {
    let attempt = 0;
    for (; attempt < 8; attempt += 1) {
      const capture: InventoryOperationRead = {};
      const replay = await readScopedReplay(undefined, capture);
      if (replay === null) break;
      if (replay !== undefined) return replay;
      /** Retain a successfully captured head when later prepublication planning needs conflict recovery. */
      let context: InventoryScopedCatalogContext | undefined;
      /** Storage errors after publication starts must remain visible for explicit repair. */
      let publicationAttempted = false;
      try {
        context = await captureInventoryScopedCatalog({
          ...capture,
          storage, ...(internals.configuredCatalog === undefined ? {} : { configuredCatalog: internals.configuredCatalog }),
          keys: requestedEvent === undefined ? catalogKeys : [...catalogKeys, ...inventoryCatalogKeysForEvent(requestedEvent)],
          requireStockFence: exactEvent === undefined,
        });
        const head = context.head;
        // Catalogue capture may have retried under a newer root. Never plan with an earlier pool.
        if (capture.snapshot && (await capture.snapshot.readSegmentedStockHead()).worldRevision !== head.worldRevision) continue;
        const recordedAtEpochMs = clock.nowEpochMs();
        let event: InventoryEventDraft;
        if (exactEvent !== undefined) event = exactEvent(context.catalog);
        else if (planScoped !== undefined) event = await planScoped(context, recordedAtEpochMs, capture.snapshot);
        else {
          if (planningStorage === undefined || plan === undefined) break;
          const source = segmentedPolicyStockSource(capture.snapshot ?? planningStorage, recordedAtEpochMs, context);
          event = await plan(source, recordedAtEpochMs, context.catalog);
        }
        publicationAttempted = true;
        const committed = await storage.commitSegmentedStockEvent({
          ...capture,
          catalogRoot: head.catalogRoot,
          ...(context.initialCatalog === undefined ? {} : { initialCatalog: context.initialCatalog }),
          operationId, intentFingerprint, recordedAtEpochMs, deficitPolicy,
          ...(exactEvent === undefined ? { expectedWorldRevision: head.worldRevision, expectedRecordSequence: head.recordSequence } : {}), event,
        });
        if (committed !== undefined) return {
          receipt: { operationId, eventId: committed.event.eventId, recordedAtEpochMs: committed.recordedAtEpochMs, worldRevision: committed.worldRevision },
          event: committed.event, replayed: committed.replayed,
        };
        // A stable decline denotes unsupported semantics; a changed head only requires replanning.
        const after = await storage.readSegmentedStockHead();
        if (after.catalogRoot === head.catalogRoot && (exactEvent !== undefined ||
            (after.worldRevision === head.worldRevision && after.recordSequence === head.recordSequence))) break;
      } catch (error) {
        if (error instanceof InventoryApplyingOperationConflictError) {
          await resumeInventoryDurableOperation(storage, error.applyingOperationId);
          continue;
        }
        if (error instanceof InventoryWorldRevisionConflictError || error instanceof InventoryCatalogRevisionConflictError) continue;
        if (publicationAttempted) throw error;
        const concurrent = await readScopedReplay(
          /** A failed recovery lookup must not replace the original prepublication planning error. */
          () => { throw error; },
        );
        if (concurrent === null) break;
        if (concurrent !== undefined) return concurrent;
        if (context !== undefined) {
          try {
            if ((await storage.readSegmentedStockHead()).worldRevision !== context.head.worldRevision) continue;
          } catch {
            // A failed diagnostic probe cannot replace the original planning error.
          }
        }
        throw error;
      }
    }
    if (attempt === 8) {
      const concurrent = await readScopedReplay();
      if (concurrent !== undefined && concurrent !== null) return concurrent;
      throw new Error(`Inventory operation '${operationId}' could not freeze a current stock revision.`);
    }
  }
  const replay = await readScopedReplay();
  if (replay !== undefined && replay !== null) return replay;
  /** Unsupported topology/history and canonical adapters use one real complete catalogue. */
  return createInventoryOnceEventResult(await commitInventoryOperation({
    /** Resolve definitions from this attempt's accepted publication. */
    catalog: (world) => inventoryCatalogForPublishedWorld(world, internals.configuredCatalog),
    storage, operationId, intentFingerprint, clock, deficitPolicy,
    ...(assertRetainedIntent === undefined ? {} : { assertRetainedIntent }),
    /** Compare an existing exact fact before planning new effects from current stock. */
    plan: async ({ world, recordedAtEpochMs }) => {
      const catalog = inventoryCatalogForPublishedWorld(world, internals.configuredCatalog);
      const retainedFact = inventorySparseRecordValue(world.projection.eventIdByOperationId, operationId) !== undefined;
      let event: InventoryEventDraft;
      if (retainedFact && requestedEvent !== undefined) event = requestedEvent;
      else if (retainedFact && buildRequestedEvent !== undefined) event = buildRequestedEvent(catalog);
      else if (planCanonical !== undefined) event = await planCanonical(world, recordedAtEpochMs, catalog);
      else event = await plan(canonicalPolicyStockSource(world, recordedAtEpochMs, catalog), recordedAtEpochMs, catalog);
      validateCanonical?.(world, event);
      return { event, ...(reservationProtection === undefined ? {} : { reservationProtection }) };
    },
  }));
}

/** Working pool and exact positions indexed once for this view. */
interface PolicyBatchPoolView {
  /** Signed pool passed to the shared allocator. */
  readonly pool: InventoryPolicyWorkingPool;
  /** Same current rows keyed by their stable position identity. */
  readonly rowsById: ReadonlyMap<string, InventoryPolicyWorkingRow>;
}

/** Overlay facts from earlier requests onto one distinct original batch pool. */
interface PolicyPoolAfterPriorRequestsInput {
  /** Original published stock and claim facts for this pool. */
  readonly published: PolicyBatchPoolView;
  /** All exact rows changed by earlier requests in the batch. */
  readonly changed: ReadonlyMap<string, InventoryPolicyWorkingPosition>;
  /** Newly introduced deficit candidates for this revision and placement scope. */
  readonly addedDeficits: Iterable<[string, PolicyBatchDeficitRow]>;
  /** Signed pool selector used to admit new rows. */
  readonly selector: InventoryStockSelector;
}

/** Apply shared ordered-request changes to one pool without copying unrelated positions. */
function policyPoolAfterPriorRequests({
  published, changed, addedDeficits, selector,
}: PolicyPoolAfterPriorRequestsInput): PolicyBatchPoolView {
  if (changed.size === 0) return published;
  const positions: InventoryPolicyWorkingRow[] = [];
  const rowsById = new Map<string, InventoryPolicyWorkingRow>();
  for (const [id, row] of published.rowsById) {
    const next = changed.get(id);
    // Prior requests change balances. The published pool still owns age and expiry.
    const current = next === undefined ? row : {
      position: next,
      ...(row.layerStartedAtEpochMs === undefined ? {} : { layerStartedAtEpochMs: row.layerStartedAtEpochMs }),
      ...(row.effectiveUseByEpochMs === undefined ? {} : { effectiveUseByEpochMs: row.effectiveUseByEpochMs }),
    };
    positions.push(current);
    rowsById.set(id, current);
  }
  for (const [id, row] of addedDeficits) {
    if (!inventoryScopedStockMatches(row.position.key, selector, row.ancestry)) continue;
    positions.push(row);
    rowsById.set(id, row);
  }
  return { pool: { positions, reservations: published.pool.reservations }, rowsById };
}

/** A new deficit needs its ancestry when admitting it to a different request's pool. */
interface PolicyBatchDeficitRow extends InventoryPolicyWorkingRow {
  /** Direct placement and its ancestors at the batch's publication fence. */
  readonly ancestry: readonly string[];
}

/** Newly introduced batch deficits indexed by exact position, direct placement and ancestry. */
interface PolicyBatchDeficitRows {
  /** All rows for one revision, including stock without a direct placement. */
  readonly all: Map<string, PolicyBatchDeficitRow>;
  /** Direct nodes with new rows, for pools that name one or more exact nodes. */
  readonly byPlacement: Map<string, Map<string, PolicyBatchDeficitRow>>;
  /** Exact row identities below each direct or ancestor node, for subtree pools. */
  readonly byAncestor: Map<string, Set<string>>;
}

/** Select candidate deficits without walking earlier requests from other bins. */
function* policyBatchDeficitCandidates(
  deficits: PolicyBatchDeficitRows | undefined,
  { placementNodeIds, withinPlacementNodeIds }: InventoryStockSelector
): IterableIterator<[string, PolicyBatchDeficitRow]> {
  if (deficits === undefined) return;
  if (placementNodeIds !== undefined) {
    for (const nodeId of placementNodeIds) yield* deficits.byPlacement.get(nodeId)?.entries() ?? [];
    return;
  }
  if (withinPlacementNodeIds === undefined) {
    yield* deficits.all.entries();
    return;
  }
  const selected = new Set<string>();
  for (const nodeId of withinPlacementNodeIds) {
    for (const id of deficits.byAncestor.get(nodeId) ?? []) {
      if (selected.has(id)) continue;
      selected.add(id);
      yield [id, deficits.all.get(id)!];
    }
  }
}

/** Apply a debit to one unpublished row. All individual axes stay exact until commit. */
function debitPolicyBatchPosition(
  position: InventoryPolicyWorkingRow["position"] | undefined,
  key: InventoryStockPositionKey,
  amount: InventoryMeasurementVector,
): InventoryPolicyWorkingPosition {
  // Only the first debit needs to copy the published vector into working totals.
  const totals: InventoryMeasurementTotals = position !== undefined && "totals" in position
    ? position.totals : new Map();
  if (position !== undefined && "measurements" in position) {
    addInventoryMeasurementTotals(totals, position.measurements);
  }
  addInventoryMeasurementTotals(totals, amount, -1n);
  return { key, totals };
}

/** Plan every request against one evolving world and publish one durable event. */
async function commitInventoryPolicyBatch(
  owner: InventoryOnce,
  kind: InventoryPolicyMovementKind,
  input: InventoryOncePolicyBatchInput,
  toPlacementNodeId?: string
): Promise<InventoryOncePolicyBatchResult> {
  return prepareInventoryPolicyBatch(owner, kind, input, toPlacementNodeId).commit();
}

/** Keep quote and commit on the same ordered selection, balance trial and event construction. */
function prepareInventoryPolicyBatch(
  owner: InventoryOnce, kind: InventoryPolicyMovementKind, input: InventoryOncePolicyBatchInput, toPlacementNodeId?: string
) {
  if (
    kind !== InventoryPolicyMovementKind.Issue &&
    kind !== InventoryPolicyMovementKind.Transfer
  ) {
    throw new Error("Inventory policy batch supports only issue or transfer.");
  }
  const internals = requireInventoryOnceInternals(owner);
  /** Only new planning needs to check whether this façade can record a deficit. */
  const hasDeficitPosition = assertInventoryPolicyBatchInput(kind, input, toPlacementNodeId);
  /** Reuse the accepted attempt's definitions when decoding its immutable result. */
  let resultCatalog: InventoryCatalogLookup | undefined;
  const catalogKeys = inventoryCatalogKeysForPolicyRequests(input.requests);
  /** Freeze ordered requests over one published fence and their private signed overlay. */
  async function plan(source: InventoryPolicyStockSource, recordedAtEpochMs: number, catalog: InventoryCatalogLookup,
    quotedPositions?: Map<string, InventoryStockPosition>) {
      resultCatalog = catalog;
      assertInventoryPolicyDeficitMode(hasDeficitPosition, internals.deficitPolicy);
      assertInventoryLifecycleTimeWasRecorded(
        input.occurredAtEpochMs,
        recordedAtEpochMs,
        `${kind} policy batch`
      );
      const destination = toPlacementNodeId?.trim();
      /** Consume one bounded wave of independently selected stock pools in caller order. */
      const pendingPools = new Map<string, InventoryScopedStockPool>();
      /** Extend definitions only from rows actually returned by this selected pool. */
      async function readPool(selection: ResolvedAllocationSelection): Promise<InventoryScopedStockPool> {
        const id = inventoryStockSelectorIdentity(inventoryAllocationPoolSelector(selection));
        const pool = pendingPools.get(id) ?? await source.pool(selection);
        pendingPools.delete(id);
        catalog = await source.catalogForPositions(pool.positions.map(/** Resolve definitions only for physical positions in this pool. */ ({ position }) => position.key));
        resultCatalog = catalog;
        return pool;
      }
      /** Requests for the same revision can settle earlier debits and credits on the same exact row. */
      const requestCountsByRevision = new Map<string, number>();
      /** The last transfer from each revision and direct source, even across different selectors. */
      const lastTransferAtSource = destination === undefined ? undefined : new Map<string, number>();
      /** Only revisions repeated in this batch need checks against their grouped balances. */
      let hasRepeatedRevision = false;
      /** Resolve a genuine shortage from the current rows, including earlier batch effects. */
      const recordDeficit = (
        request: InventoryOncePolicyBatchRequest,
        allocation: InventoryWorkingPolicyAllocationPlan,
        settlementRow: PolicyRecordedDeficitInput["settlementRow"],
      ) => policyRecordedDeficit({
        catalog: catalog,
        kind,
        deficitPolicy: internals.deficitPolicy,
        input: policyMovementInputFromBatchRequest(input, request),
        allocation,
        settlementRow,
        ancestry: source.ancestry,
      });
      /** The last request that can reuse each original signed stock pool. */
      const lastRequestIndexByPool = new Map<string, number>();
      /** Resolve each selection once and keep its widened pool identity for planning. */
      const preparedRequests = input.requests.map(
        /** Register the last use while retaining the caller's request order. */
        (request, index) => {
          const selection = resolveAllocationItemAndSelector(
            catalog, request.selector, request.amount, request.itemRevisionId
          );
          const poolSelector = inventoryAllocationPoolSelector(selection);
          const poolId = inventoryStockSelectorIdentity(poolSelector);
          lastRequestIndexByPool.set(poolId, index);
          const revisionId = selection.item.revisionId;
          const requestsForRevision = (requestCountsByRevision.get(revisionId) ?? 0) + 1;
          requestCountsByRevision.set(revisionId, requestsForRevision);
          hasRepeatedRevision ||= requestsForRevision > 1;
          /** Direct source identity for destination planning. */
          let transferSource: string | undefined;
          if (destination !== undefined) {
            transferSource = JSON.stringify([revisionId, selection.selector.placementNodeIds?.[0]]);
            lastTransferAtSource?.set(transferSource, index);
          }
          return { request, selection, poolSelector, poolId, transferSource };
        }
      );
      /** Reuse exact destination lookups across request trials and the final grouped credits. */
      let destinationBalances: Map<string, InventoryMeasurementVector | undefined> | undefined;
      /** Read one exact destination from the planning fence, including cached absences. */
      async function readBatchDestinationBalance(id: string): Promise<InventoryMeasurementVector | undefined> {
        destinationBalances ??= new Map();
        if (!destinationBalances.has(id)) destinationBalances.set(id, (await source.position(id))?.measurements);
        return destinationBalances.get(id);
      }
      /** Keep one eligibility snapshot while the descending walk visits contributors in that pool. */
      let retryPool: {
        /** Widened stock scope of the latest contributor checked. */
        readonly id: string;
        /** Fenced rows handed to planning when that pool is next needed. */
        readonly pool: InventoryScopedStockPool;
      } | undefined;
      /** Reuse the latest eligibility pool without retaining earlier unrelated scopes. */
      async function readRetryPool(poolId: string, selection: ResolvedAllocationSelection): Promise<InventoryScopedStockPool> {
        if (retryPool?.id !== poolId) {
          retryPool = { id: poolId, pool: await readPool(selection) };
        }
        return retryPool.pool;
      }
      /** Transfer an eligibility snapshot to this pass; other pools follow normal last-use eviction. */
      async function takePlanningPool(poolId: string, selection: ResolvedAllocationSelection): Promise<InventoryScopedStockPool> {
        if (retryPool?.id !== poolId) return readPool(selection);
        const { pool } = retryPool;
        retryPool = undefined;
        return pool;
      }
      /** Plan requests in caller order through the same source overlay and allocation owner. */
      async function planRequests(retry?: PolicyBatchBalanceRetry, first?: PolicyBatchMovementPlan): Promise<PolicyBatchMovementPlan> {
        /** Keep original pool rows only until their final request. */
        const pools = new Map<string, PolicyBatchPoolView>();
        /** Exact rows changed by earlier requests in this same logical event. */
        const changed = new Map<string, InventoryPolicyWorkingPosition>();
        /** Newly negative rows absent from the published pools, grouped by revision and placement. */
        const addedDeficits = new Map<string, PolicyBatchDeficitRows>();
        /** Keep the other requests' credits current as the bounded retry rebuilds the ordered suffix. */
        let destinationPeerCredits: Map<string, InventoryMeasurementTotals> | undefined;
        if (retry !== undefined && first !== undefined && destination !== undefined) {
          destinationPeerCredits = new Map();
          for (const effect of first.event.stockEffects) {
            if (effect.position.placementNodeId === destination) {
              destinationPeerCredits.set(inventoryStockPositionIdentity(effect.position),
                inventoryMeasurementTotalsFromVector(effect.measurementsDelta));
            }
          }
        }
        /** Remove an old contribution or retain its replacement before planning the next request. */
        function changeDestinationCredits(allocation: InventoryOncePolicyBatchAllocation, item: InventoryItemDefinitionRevision, sign: 1n | -1n): void {
          if (destinationPeerCredits === undefined || destination === undefined) return;
          for (const line of [...allocation.lines, ...(allocation.deficit === undefined ? [] : [allocation.deficit])]) {
            const id = inventoryStockPositionIdentity({ ...line.position, placementNodeId: destination });
            let credits = destinationPeerCredits.get(id);
            if (credits === undefined) destinationPeerCredits.set(id, credits = new Map());
            addInventoryMeasurementTotals(credits, resolveInventoryAmount(catalog, item, line.amount).measurements, sign);
          }
        }
        /** Combine the fenced destination with the other requests' current credits for this retry. */
        async function readDestinationAfterPeers(id: string, primaryAxisId: string): Promise<InventoryMeasurementVector | undefined> {
          const balance = await readBatchDestinationBalance(id);
          const credits = destinationPeerCredits?.get(id);
          if (credits === undefined || inventoryMeasurementTotalsAreZero(credits)) return balance;
          const totals: InventoryMeasurementTotals = new Map();
          for (const [axisId, total] of credits) totals.set(axisId, { ...total });
          if (balance !== undefined) addInventoryMeasurementTotals(totals, balance);
          return materializeInventoryMeasurementTotals(totals, primaryAxisId);
        }
        /** Separate receipt evidence for each ordered request. */
        const allocations: InventoryOncePolicyBatchAllocation[] = [];
        /** Witnessed postings combined into the atomic movement event. */
        const selectedLines: InventoryPolicyAllocationLine[] = [];
        /** Genuine shortfall postings combined with the witnessed movement. */
        const deficitLines: CreateInventoryIssueManyInput["lines"][number][] = [];
        /** Retain the receipt and movement lines in request order for the one combined event. */
        const appendSelection = (request: InventoryOncePolicyBatchRequest, { allocation, deficit }: InventoryPolicyMovementSelection): void => {
          allocations.push(policyBatchAllocation(request, allocation.lines, deficit?.evidence));
          for (const line of allocation.lines) selectedLines.push(line);
          if (deficit !== undefined) deficitLines.push(deficit.line);
        };
        for (const [index, { request, selection, poolSelector, poolId, transferSource }] of preparedRequests.entries()) {
          if (!retry && pendingPools.size === 0 && !pools.has(poolId)) {
            const wave = new Map<string, ResolvedAllocationSelection>();
            for (let next = index; next < Math.min(index + 128, preparedRequests.length); next++) {
              const candidate = preparedRequests[next]!;
              if (!pools.has(candidate.poolId)) wave.set(candidate.poolId, candidate.selection);
            }
            await Promise.all([...wave].map(/** Acquire only independent inputs. Debits remain sequential. */ async ([id, selected]) => {
              pendingPools.set(id, await source.pool(selected));
            }));
          }
          const allocationInput = {
            catalog: catalog,
            ...(quotedPositions && { quotedPositions }),
            selection, amount: request.amount, method: request.method,
            allowMeasuredShortfall: internals.deficitPolicy === InventoryDeficitPolicy.Record,
            atEpochMs: input.occurredAtEpochMs,
            reservationAtEpochMs: recordedAtEpochMs,
            ...(request.allowExpiredLots === undefined ? {} : { allowExpiredLots: request.allowExpiredLots }),
          };
          const revisionId = selection.item.revisionId;
          // A different revision cannot settle either endpoint, so the published source remainder is final.
          if (requestCountsByRevision.get(revisionId) === 1) {
            const pool = retry === undefined ? await readPool(selection) : await takePlanningPool(poolId, selection);
            const standaloneInput: ScopedPolicyAllocationInput = { ...allocationInput, catalog, pool, checkSourceBalance: true };
            /** Settle a shortage against the same published pool as the witnesses. */
            const recordAgainstPublishedPool = (allocation: InventoryWorkingPolicyAllocationPlan) => recordDeficit(
              request, allocation,
              /** Recover the settlement identity only when the report leaves a shortage. */
              (id) => policySettlementRowInPool(pool, id)
            );
            const result = destination === undefined
              ? await selectPolicyMovement(standaloneInput, recordAgainstPublishedPool)
              : await planPolicyTransferSelection(source, standaloneInput, destination, request.deficitPosition, recordAgainstPublishedPool);
            appendSelection(request, result);
            continue;
          }
          const lastUse = lastRequestIndexByPool.get(poolId) === index;
          let initialPool = pools.get(poolId);
          if (initialPool === undefined) {
            const pool = retry === undefined ? await readPool(selection) : await takePlanningPool(poolId, selection);
            const rowsById = new Map<string, InventoryPolicyWorkingRow>();
            for (const row of pool.positions) rowsById.set(inventoryStockPositionIdentity(row.position.key), row);
            initialPool = { pool, rowsById };
            if (!lastUse) pools.set(poolId, initialPool);
          } else if (lastUse) {
            pools.delete(poolId);
          }
          const { pool, rowsById: currentRows } = policyPoolAfterPriorRequests({
            published: initialPool, changed, selector: poolSelector,
            addedDeficits: policyBatchDeficitCandidates(addedDeficits.get(revisionId), poolSelector),
          });
          /** Use the exact row after the earlier requests changed it. */
          const recordAgainstWorkingRows = (allocation: InventoryWorkingPolicyAllocationPlan) =>
            recordDeficit(request, allocation,
              /** Look up the settlement row in the current ordered view. */
              (id) => currentRows.get(id),
            );
          /** Keep the original source constraint on the selected contributor. */
          const requestRetry = retry?.requestIndex === index ? retry : undefined;
          /** Later requests can select rows freed by this retry, so their destination trials need the updated peers too. */
          const checksRetriedDestination = destinationPeerCredits !== undefined && retry !== undefined && index >= retry.requestIndex;
          if (checksRetriedDestination) changeDestinationCredits(first!.allocations[index]!, selection.item, -1n);
          const workingInput = {
            ...allocationInput, catalog, pool,
            ...(requestRetry?.endpoint === "source" ? {
              sourceBalanceTrial: policyBatchSourceBalanceTrial({
                retry: requestRetry, selection, request, kind,
                recordShortfall: allocationInput.allowMeasuredShortfall,
                rowsById: currentRows, firstSources: first?.changedSources,
              }),
            } : {}),
          };
          // Even a primary-only credit can exceed the destination's exact quantity range.
          const { allocation, deficit } = destination !== undefined && transferSource !== undefined
            ? await planPolicyTransferSelection(source, workingInput, destination,
              request.deficitPosition, recordAgainstWorkingRows, {
                rowsById: currentRows,
                readPublishedBalance: readBatchDestinationBalance,
                ...(checksRetriedDestination ? {
                  /** Read this revision's destination after the current peer selections. */
                  readRetainedBalance: (id: string) => readDestinationAfterPeers(id, selection.item.primaryAxis.axisId),
                } : {}),
                finalAtSource: lastTransferAtSource?.get(transferSource) === index,
              })
            : await selectPolicyMovement(workingInput, recordAgainstWorkingRows);
          appendSelection(request, { allocation, deficit });
          if (checksRetriedDestination) changeDestinationCredits(allocations[index]!, selection.item, 1n);
          for (const line of allocation.lines) {
            const id = inventoryStockPositionIdentity(line.position);
            const row = currentRows.get(id);
            if (row === undefined) throw new Error(`Inventory policy allocation lost position '${id}'.`);
            changed.set(id, debitPolicyBatchPosition(
              row.position, row.position.key,
              resolveInventoryAmount(catalog, selection.item, line.amount).measurements,
            ));
          }
          if (deficit !== undefined) {
            const position = deficit.evidence.position;
            const id = inventoryStockPositionIdentity(position);
            const prior = changed.get(id) ?? currentRows.get(id)?.position ?? await source.position(id);
            const measurements = resolveInventoryAmount(catalog, selection.item, deficit.evidence.amount).measurements;
            // An unwitnessed debit may leave positive stock with its original FIFO and expiry facts.
            const debited = debitPolicyBatchPosition(prior, position, measurements);
            changed.set(id, debited);
            let revisionDeficits = addedDeficits.get(revisionId);
            const existingDeficit = revisionDeficits?.all.get(id);
            if (prior === undefined || existingDeficit !== undefined) {
              if (revisionDeficits === undefined) {
                revisionDeficits = { all: new Map(), byPlacement: new Map(), byAncestor: new Map() };
                addedDeficits.set(revisionId, revisionDeficits);
              }
              const nodeId = position.placementNodeId;
              const deficitRow: PolicyBatchDeficitRow = {
                /** Current signed balance after this request. */
                position: debited,
                /** The first request captures ancestry for admission to later pools. */
                ancestry: existingDeficit?.ancestry ?? (nodeId === undefined ? [] : await source.ancestry(nodeId)),
              };
              revisionDeficits.all.set(id, deficitRow);
              if (existingDeficit === undefined) {
                for (const ancestorId of deficitRow.ancestry) {
                  let ids = revisionDeficits.byAncestor.get(ancestorId);
                  if (ids === undefined) revisionDeficits.byAncestor.set(ancestorId, ids = new Set());
                  ids.add(id);
                }
              }
              if (nodeId !== undefined) {
                let placementDeficits = revisionDeficits.byPlacement.get(nodeId);
                if (placementDeficits === undefined) {
                  placementDeficits = new Map();
                  revisionDeficits.byPlacement.set(nodeId, placementDeficits);
                }
                placementDeficits.set(id, deficitRow);
              }
            }
          }
        }
        const event = createPolicyBatchMovementEvent(
          catalog, kind, input, allocations, selectedLines, deficitLines, toPlacementNodeId
        );
        return { event, allocations, changedSources: changed };
      }
      const first = await planRequests();
      if (!hasRepeatedRevision) return first.event;
      /** Restore first-pass debits in reverse order only while checking rare retry eligibility. */
      let rewindRequestIndex = first.allocations.length - 1;
      /** Primary balances before the contributor being checked, for rows debited in the first pass. */
      let prefixPrimaryByPosition: Map<string, ExactQuantityDigits> | undefined;
      /** Undo one actual primary debit without materializing any intermediate balance. */
      function undoSourceDebit(positionId: string, primaryAxisId: string, quantity: Quantity): void {
        const final = first.changedSources.get(positionId)?.totals.get(primaryAxisId);
        if (final === undefined) return;
        prefixPrimaryByPosition ??= new Map();
        let prefix = prefixPrimaryByPosition.get(positionId);
        if (prefix === undefined) {
          prefix = { minor: final.minor, decimals: final.decimals };
          prefixPrimaryByPosition.set(positionId, prefix);
        }
        addExactQuantityDigits(prefix, BigInt(quantity.amountMinor), quantity.decimals);
      }
      const retries = policyBatchBalanceRetries({
        catalog: catalog, destination, requestCountsByRevision, first, readBatchDestinationBalance,
        allowDestinationDeficit: internals.deficitPolicy === InventoryDeficitPolicy.Record,
        /** Reconsider a contribution only when an eligible witness or permitted remainder can change that endpoint. */
        async hasAlternativePosting(requestIndex, failedPositionId, arrival) {
          // A different failed row can restart the contributor walk at a later request.
          if (rewindRequestIndex < requestIndex - 1) {
            rewindRequestIndex = first.allocations.length - 1;
            prefixPrimaryByPosition = undefined;
          }
          while (rewindRequestIndex >= requestIndex) {
            const { lines, deficit } = first.allocations[rewindRequestIndex]!;
            const primaryAxisId = preparedRequests[rewindRequestIndex]!.selection.item.primaryAxis.axisId;
            for (const { position, allocatedPrimary } of lines) {
              undoSourceDebit(inventoryStockPositionIdentity(position), primaryAxisId, allocatedPrimary);
            }
            if (deficit !== undefined) {
              undoSourceDebit(inventoryStockPositionIdentity(deficit.position), primaryAxisId, deficit.primary);
            }
            rewindRequestIndex -= 1;
          }
          const { request, selection, poolId } = preparedRequests[requestIndex]!;
          /** Compare the actual endpoint while keeping prefix capacity indexed by its source. */
          const postingId = (position: InventoryStockPositionKey): string => inventoryStockPositionIdentity(
            arrival === undefined ? position : { ...position, placementNodeId: arrival }
          );
          if (arrival !== undefined && internals.deficitPolicy === InventoryDeficitPolicy.Record &&
              first.allocations[requestIndex]!.lines.length > 0) {
            const remainder = policyDeficitPositionKey({
              explicit: request.deficitPosition, selector: selection.selector, item: selection.item,
              packagingRevisionId: request.amount.kind === InventoryAmountKind.Package ? request.amount.packagingRevisionId : undefined,
              unwitnessed: true,
            });
            if (typeof remainder !== "string" && postingId(normalizeInventoryStockPositionKey(remainder)) !== failedPositionId) return true;
          }
          const pool = await readRetryPool(poolId, selection);
          for (const row of pool.positions) {
            if (!policyBatchSourceRowIsEligible(row, selection, request, input.occurredAtEpochMs)) continue;
            const positionId = inventoryStockPositionIdentity(row.position.key);
            // A row changed only by earlier requests already has its prefix balance in the final overlay.
            const prefix = prefixPrimaryByPosition?.get(positionId) ??
              first.changedSources.get(positionId)?.totals.get(selection.item.primaryAxis.axisId);
            if (postingId(row.position.key) !== failedPositionId && (prefix === undefined || prefix.minor > 0n)) return true;
          }
          // Earlier contributors in this same pool can still have an eligible alternative.
          return false;
        },
      });
      /** Preserve the failure if every contributor's existing endpoint-constrained trial is unusable. */
      let failedTrial: InventoryPolicyTrialUnstorableError | undefined;
      for await (const retry of retries) {
        try {
          return (await planRequests(retry, first)).event;
        } catch (error) {
          if (!(error instanceof InventoryPolicyTrialUnstorableError)) throw error;
          // A pinned witness can contribute to the bad row without being able to repair it.
          // Continue this same descending contributor walk; search-limit and unrelated errors still propagate.
          failedTrial = error;
        }
      }
      if (failedTrial !== undefined) throw failedTrial;
      return first.event;
  }

  /** Decode persisted evidence for both a new event and a replay. */
  function evidence(catalog: InventoryCatalogLookup, event: InventoryCommittedEvent) {
    const allocations = inventoryPolicyBatchAllocationsFromEvent(catalog, event);
    return { allocations, allocationGroups: inventoryPolicyBatchAllocationGroups(allocations) };
  }

  /** Publication alone needs a durable intent and replay handling. */
  async function commit(): Promise<InventoryOncePolicyBatchResult> {
    const intentFingerprint = inventoryIntentFingerprint([
      `inventory-policy-batch-${kind}`,
      input.operationId,
      input.occurredAtEpochMs,
      input.actorId ?? null,
      input.sourcePartyId ?? null,
      input.destinationPartyId ?? null,
      input.sourceReference ?? null,
      input.reason ?? null,
      inventoryMetadataFingerprint(input.metadata),
      input.requests.map(policyBatchRequestFingerprint),
      toPlacementNodeId ?? null,
    ]);
    const result = await commitInventoryScopedMovement({
      internals, operationId: input.operationId, intentFingerprint, catalogKeys, plan,
    });
    const catalog = !result.replayed && resultCatalog !== undefined ? resultCatalog
      : await readInventoryCatalogForFacade(internals, inventoryCatalogKeysForEvent(result.event));
    return { ...result, ...evidence(catalog, result.event) };
  }

  /** Materialize the hypothetical record at the selected cut, with no durable receipt. */
  async function preview(snapshot?: InventoryOnceReadSnapshot): Promise<InventoryOncePolicyBatchPreview> {
    const { storage, configuredCatalog, clock } = internals;
    if (!snapshot && storage.withInventoryReadSnapshot) return storage.withInventoryReadSnapshot(preview);
    const world = snapshot ? undefined : await storage.readWorld();
    const context = snapshot ? await captureInventoryScopedCatalog({
      storage, snapshot, keys: catalogKeys, requireStockFence: true, ...(configuredCatalog && { configuredCatalog }),
    }) : undefined;
    const recorded = clock.nowEpochMs();
    const catalog = context?.catalog ?? inventoryCatalogForPublishedWorld(world!, configuredCatalog);
    const source = snapshot ? segmentedPolicyStockSource(snapshot, recorded, context!) : canonicalPolicyStockSource(world!, recorded, catalog);
    // A quote can span more than one adapter page. Retain selected rows only for this attempt.
    const quotedPositions = snapshot && new Map<string, InventoryStockPosition>();
    const draft = await plan(source, recorded, catalog, quotedPositions);
    const event = commitInventoryEvent(defineInventoryEvent({ catalog: resultCatalog!, event: draft }), recorded,
      (context?.head.recordSequence ?? world!.projection.lastRecordSequence) + 1);
    await assertInventoryIssueCanPublish({
      event, deficitPolicy: internals.deficitPolicy,
      position: /** Unwitnessed deficits can still need an exact source lookup. */ id => quotedPositions?.get(id) ?? source.position(id),
      reader: snapshot ? await snapshotIssueReader(storage, snapshot) : canonicalIssueReader(world!.projection),
    });
    return { worldRevision: context?.head.worldRevision ?? world!.revision, event, ...evidence(resultCatalog!, event) };
  }
  return { commit, preview };
}

/** Holder facts an issue can affect, all read at the quoted revision. */
type InventoryIssueReader = Pick<InventorySegmentedEmbodimentReader,
  "node" | "boundNodeId" | "positionsByPlacement" | "parentNodeId" | "childNodeIds"> &
  Pick<InventorySegmentedPositionReader, "positivePositionBySerial">;

/** Share the snapshot's row caches, using direct metadata reads only where a snapshot has none. */
async function snapshotIssueReader(storage: InventoryDurableStorage, snapshot: InventoryOnceReadSnapshot): Promise<InventoryIssueReader> {
  const [positions, placement] = await Promise.all([snapshot.readPositionSegment(), snapshot.readPlacementSegment()]);
  const metadata = inventoryStorageSupportsSegmentedMetadata(storage) ? storage : undefined;
  return {
    /** Read one holder definition. */
    node: (id) => snapshot.placementNode ? snapshot.placementNode(id) : metadata?.readSegmentedPlacementNode(id),
    /** Resolve the holder formed by one serialized unit. */
    boundNodeId: (serial) => (snapshot.readSegmentedEmbodimentNodeId ? snapshot : metadata)?.readSegmentedEmbodimentNodeId?.(serial),
    /** Find the serial's current stock row. */
    positivePositionBySerial: (itemId, serialId) => positions.positivePositionBySerial(itemId, serialId),
    /** Read stock directly inside one holder. */
    positionsByPlacement: (id) => positions.positionsByPlacement(id),
    /** Read one holder's parent. */
    parentNodeId: (id) => placement.parentNodeId(id),
    /** Read holders directly inside one holder. */
    childNodeIds: (id) => placement.childNodeIds(id),
  };
}

/** Select the same facts from one complete projection. */
function canonicalIssueReader(projection: InventoryWorldState["projection"]): InventoryIssueReader {
  return {
    /** Read one holder definition. */
    node: (id) => inventorySparseRecordValue(projection.placementNodes, id),
    /** Resolve the holder formed by one serialized unit. */
    boundNodeId: ({ itemId, serialId }) =>
      inventorySparseRecordValue(projection.placementNodeIdByEmbodiedSerialIdentity, inventorySerialIdentity(itemId, serialId)),
    /** Find the serial's current stock row. */
    positivePositionBySerial: (itemId, serialId) => {
      const id = inventorySparseRecordValue(projection.positivePositionIdBySerialIdentity, inventorySerialIdentity(itemId, serialId));
      return id === undefined ? undefined : projection.positions[id];
    },
    /** Read stock directly inside one holder. */
    positionsByPlacement: (id) => (inventorySparseRecordValue(projection.positionIdsByPlacementNodeId, id) ?? [])
      .map(/** Resolve one indexed row. */ (positionId) => projection.positions[positionId]!),
    /** Read one holder's parent. */
    parentNodeId: (id) => inventoryPlacementParentNodeId(projection.placement, id),
    /** Read holders directly inside one holder. */
    childNodeIds: (id) => inventorySparseRecordValue(projection.placement.childNodeIdsByParentNodeId, id) ?? [],
  };
}

/** A hypothetical issue and the facts needed to check it. */
interface AssertInventoryIssueCanPublishInput {
  /** Complete batch, before anything is written. */
  readonly event: InventoryCommittedEvent;
  /** Same negative-stock rule used by publication. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Read one exact stock row, usually already selected by the planner. */
  readonly position: InventoryPolicyStockSource["position"];
  /** Holder facts at the same revision. */
  readonly reader: InventoryIssueReader;
}

/** Run publication's stock and holder checks on the finished batch without writing it. */
async function assertInventoryIssueCanPublish({
  event, deficitPolicy, position, reader,
}: AssertInventoryIssueCanPublishInput): Promise<void> {
  /** Touched rows, plus the current row of each touched serial. */
  const rows = new Map<string, InventoryStockPosition>();
  /** Identities whose absence after the trial is final. */
  const touched = new Set<string>();
  /** Serials whose holder may be emptied by this batch. */
  const serials = new Set<string>();
  await Promise.all(event.stockEffects.map(/** Most rows were already selected at this cut. */ async ({ position: key }) => {
    const id = inventoryStockPositionIdentity(key);
    touched.add(id);
    const row = await position(id);
    if (row) rows.set(id, row);
    if (key.serialId === undefined) return;
    serials.add(inventorySerialIdentity(key.itemId, key.serialId));
    // One serial has at most one positive row, so a positive source is already its owner.
    if (row && row.measurements.primary.quantity.amountMinor > 0) return;
    const owner = await reader.positivePositionBySerial(key.itemId, key.serialId);
    if (owner) rows.set(inventoryStockPositionIdentity(owner.key), owner);
  }));
  const stock = createInMemoryInventorySegmentedPositionStore({ positions: [...rows.values()], revision: 0 });
  stock.applyStockEffects({ expectedRevision: 0, nextRevision: 1, event, deficitPolicy });
  // An unserialized issue without a shortage cannot empty out a holder or post to a retired one.
  if (!serials.size && !event.stockEffects.some(/** Find a recorded shortage. */ ({ position: key }) =>
    (stock.position(inventoryStockPositionIdentity(key))?.measurements.primary.quantity.amountMinor ?? 0) < 0)) return;
  await planInventorySegmentedEmbodiment({
    event,
    reader: {
      ...reader,
      /** An issue declares no definitions, so their original owners are never consulted. */
      rootEventId: () => undefined,
      /** An issue corrects no earlier event. */
      retainedEvent: () => undefined,
      /** A touched serial uses its balance after the whole batch. */
      finalPositivePosition: ({ itemId, serialId }) => serials.has(inventorySerialIdentity(itemId, serialId))
        ? stock.positivePositionBySerial(itemId, serialId) : reader.positivePositionBySerial(itemId, serialId),
      /** A depleted row stays absent. */
      finalPosition: (id) => touched.has(id) ? stock.position(id) : position(id),
    },
  });
}

/** One exact final balance the planner can reconsider before publication. */
interface PolicyBatchBalanceRetry {
  /** One request that contributed a witness or remainder to the failed row. */
  readonly requestIndex: number;
  /** Whether the request's contribution posts at its source or the common destination. */
  readonly endpoint: "source" | "destination";
  /** Full stock identity at the affected endpoint. */
  readonly positionId: string;
  /** Exact balance after the other requests' contributions. */
  readonly retainedBalance: InventoryMeasurementVector;
}

/** Inputs for constraining one retried request to a final source balance. */
interface PolicyBatchSourceBalanceTrialInput {
  /** Exact source row and the other requests' contributions. */
  readonly retry: PolicyBatchBalanceRetry;
  /** Frozen item and normalized picker scope. */
  readonly selection: ResolvedAllocationSelection;
  /** Original selector, amount and optional explicit shortfall bucket. */
  readonly request: InventoryOncePolicyBatchRequest;
  /** Issue and transfer infer their remainder rows differently. */
  readonly kind: InventoryPolicyMovementKind;
  /** Whether the configured recording policy permits a shortage. */
  readonly recordShortfall: boolean;
  /** Exact candidate rows at this step of the retry. */
  readonly rowsById: ReadonlyMap<string, InventoryPolicyWorkingRow>;
  /** Rows changed by the first draft, which may also receive other requests' debits. */
  readonly firstSources: ReadonlyMap<string, InventoryPolicyWorkingPosition> | undefined;
}

/** Constrain the witness and any genuine remainder that would debit the failed source. */
function policyBatchSourceBalanceTrial({
  retry, selection, request, kind, recordShortfall, rowsById, firstSources,
}: PolicyBatchSourceBalanceTrialInput): NonNullable<PlanWorkingInventoryAllocationInput["sourceBalanceTrial"]> {
  const balancesByPositionId = new Map([[retry.positionId, retry.retainedBalance]]);
  // A row untouched by the first draft and the retry prefix has no known peer debit to combine.
  for (const [id, { position }] of rowsById) {
    if (!firstSources?.has(id) && "measurements" in position && position.measurements.primary.quantity.amountMinor > 0) {
      balancesByPositionId.set(id, position.measurements);
    }
  }
  if (!recordShortfall) return { balancesByPositionId };
  const position = policyDeficitPositionKey({
    explicit: request.deficitPosition, selector: selection.selector, item: selection.item,
    packagingRevisionId: request.amount.kind === InventoryAmountKind.Package ? request.amount.packagingRevisionId : undefined,
    unwitnessed: kind !== InventoryPolicyMovementKind.Issue,
  });
  if (typeof position !== "string") {
    const id = inventoryStockPositionIdentity(normalizeInventoryStockPositionKey(position));
    if (balancesByPositionId.has(id)) return { balancesByPositionId, unwitnessedPositionId: id };
  }
  return { balancesByPositionId };
}

/** Rule out rows excluded by the request or its expiry cut before choosing a retry contributor. */
function policyBatchSourceRowIsEligible(
  row: InventoryScopedStockPosition,
  selection: ResolvedAllocationSelection,
  request: InventoryOncePolicyBatchRequest,
  atEpochMs: number,
): boolean {
  return row.position.measurements.primary.quantity.amountMinor > 0 &&
    (request.allowExpiredLots === true || row.effectiveUseByEpochMs === undefined || row.effectiveUseByEpochMs > atEpochMs) &&
    inventoryScopedStockMatches(row.position.key, selection.selector,
      selection.selector.withinPlacementNodeIds === undefined ? [] : row.ancestry);
}

/** Plan and per-request evidence from one pass over the ordered batch. */
interface PolicyBatchMovementPlan {
  /** Complete atomic draft with merged exact signed stock effects. */
  readonly event: InventoryEventDraft;
  /** Each request's witnessed lines and any genuine remainder. */
  readonly allocations: readonly InventoryOncePolicyBatchAllocation[];
  /** Final exact debits already computed by the ordered overlay, including settlement rows. */
  readonly changedSources: ReadonlyMap<string, InventoryPolicyWorkingPosition>;
}

/** Inputs for locating an unstorable grouped balance in one movement batch. */
interface PolicyBatchBalanceRetriesInput {
  /** Retained item and amount rules for the contributing request. */
  readonly catalog: InventoryCatalogLookup;
  /** Shared destination when the first event draft is a transfer. */
  readonly destination: string | undefined;
  /** Number of ordered requests sharing each immutable item revision. */
  readonly requestCountsByRevision: ReadonlyMap<string, number>;
  /** First ordered plan, including the exact publication effects. */
  readonly first: PolicyBatchMovementPlan;
  /** Read one published destination balance within the same revision fence. */
  readonly readBatchDestinationBalance: (id: string) => Promise<InventoryMeasurementVector | undefined>;
  /** Whether final grouped credits may leave debt at the destination. */
  readonly allowDestinationDeficit: boolean;
  /** Whether this request can change the failed posting using its fenced pool or a permitted remainder route. */
  readonly hasAlternativePosting: (requestIndex: number, failedPositionId: string, destination: string | undefined) => Promise<boolean>;
}

/** Offer one-contributor trials for the first failed grouped balance, keeping earlier policy choices preferred. */
async function* policyBatchBalanceRetries({
  catalog, destination, requestCountsByRevision, first, readBatchDestinationBalance, allowDestinationDeficit, hasAlternativePosting,
}: PolicyBatchBalanceRetriesInput): AsyncGenerator<PolicyBatchBalanceRetry, void, void> {
  for (const { position, measurementsDelta } of first.event.stockEffects) {
    if ((requestCountsByRevision.get(position.itemRevisionId) ?? 0) < 2) continue;
    const positionId = inventoryStockPositionIdentity(position);
    const arrival = destination !== undefined && position.placementNodeId === destination ? destination : undefined;
    /** Use the exact row net of all contributions before trying to remove one contributor. */
    let totals: InventoryMeasurementTotals;
    if (arrival === undefined) {
      const changed = first.changedSources.get(positionId);
      if (changed === undefined) continue;
      if (inventoryMeasurementTotalsFitStorage(changed.totals) &&
          inventoryMeasurementsConflictingAxis(materializeInventoryMeasurementTotals(
            changed.totals, measurementsDelta.primary.axisId
          )) === undefined) continue;
      totals = changed.totals;
    } else {
      const balance = await readBatchDestinationBalance(positionId);
      if (balance === undefined || inventoryTransferCreditIsAdmissible({ balance, credit: measurementsDelta, allowDeficit: allowDestinationDeficit, serialId: position.serialId })) continue;
      totals = inventoryMeasurementTotalsFromVector(balance);
      addInventoryMeasurementTotals(totals, measurementsDelta);
    }
    const item = catalog.itemRevision(position.itemRevisionId);
    const sign = arrival === undefined ? 1n : -1n;
    /** Match the requested posting at its exact source or at the common destination. */
    const postsToFailedRow = (from: InventoryStockPositionKey) =>
      inventoryStockPositionIdentity(arrival === undefined ? from : { ...from, placementNodeId: arrival }) === positionId;
    // Start with the latest eligible contributor so earlier selections keep their priority.
    for (let requestIndex = first.allocations.length - 1; requestIndex >= 0; requestIndex -= 1) {
      const { lines, deficit } = first.allocations[requestIndex]!;
      const line = lines.find(
        /** Match the actual witness including lot, owner and every other exact dimension. */
        ({ position: from }) => postsToFailedRow(from)
      );
      const remainderAmount = deficit !== undefined && postsToFailedRow(deficit.position) ? deficit.amount : undefined;
      if (line === undefined && remainderAmount === undefined) continue;
      /** Removing a contribution must leave the original working balance intact for the next trial. */
      const retained: InventoryMeasurementTotals = new Map();
      for (const [axisId, total] of totals) retained.set(axisId, { ...total });
      for (const amount of [line?.amount, remainderAmount]) {
        if (amount !== undefined) addInventoryMeasurementTotals(retained, resolveInventoryAmount(catalog, item, amount).measurements, sign);
      }
      let retainedBalance: InventoryMeasurementVector;
      try {
        retainedBalance = materializeInventoryMeasurementTotals(retained, measurementsDelta.primary.axisId);
      } catch (error) {
        if (!(error instanceof InventoryQuantityRepresentationError)) throw error;
        continue;
      }
      if (inventoryMeasurementsConflictingAxis(retainedBalance) !== undefined) continue;
      const endpoint = arrival === undefined ? "source" : "destination";
      if ((endpoint === "destination" || lines.length === 0 || (deficit === undefined && line !== undefined && lines.length === 1)) &&
          !(await hasAlternativePosting(requestIndex, positionId, arrival))) continue;
      yield { requestIndex, positionId, retainedBalance, endpoint };
    }
    return;
  }
  return;
}

/** Validate batch intent and report whether any request names a deficit position. */
function assertInventoryPolicyBatchInput(
  kind: InventoryPolicyMovementKind,
  input: InventoryOncePolicyBatchInput,
  toPlacementNodeId: string | undefined
): boolean {
  if (input.requests.length === 0) {
    throw new Error("Inventory policy batch needs at least one request.");
  }
  if (input.metadata?.[inventoryPolicyBatchMetadataKey] !== undefined) {
    throw new Error(
      `Inventory metadata key '${inventoryPolicyBatchMetadataKey}' is reserved for core allocation evidence.`
    );
  }
  /** Remember explicit deficit positions while visiting each request once. */
  let hasDeficitPosition = false;
  const requestIds = new Set<string>();
  for (const request of input.requests) {
    const requestId = request.requestId.trim();
    if (requestId.length === 0 || requestId !== request.requestId) {
      throw new Error(
        "Inventory policy batch requestId must be non-empty and trimmed."
      );
    }
    if (requestIds.has(requestId)) {
      throw new Error(
        `Inventory policy batch repeats requestId '${requestId}'.`
      );
    }
    requestIds.add(requestId);
    const groupId = request.groupId ?? requestId;
    if (groupId.trim().length === 0 || groupId !== groupId.trim()) {
      throw new Error(
        "Inventory policy batch groupId must be non-empty and trimmed."
      );
    }
    assertPolicyMovementRequest(
      kind,
      {
        operationId: input.operationId,
        occurredAtEpochMs: input.occurredAtEpochMs,
        selector: request.selector,
        amount: request.amount,
        method: request.method,
        ...(request.itemRevisionId === undefined
          ? {}
          : { itemRevisionId: request.itemRevisionId }),
        ...(request.allowExpiredLots === undefined
          ? {}
          : { allowExpiredLots: request.allowExpiredLots }),
        ...(request.deficitPosition === undefined
          ? {}
          : { deficitPosition: request.deficitPosition }),
      },
      toPlacementNodeId
    );
    hasDeficitPosition ||= request.deficitPosition !== undefined;
  }
  return hasDeficitPosition;
}

/** Stable caller-intent identity for one ordered policy-batch request. */
function policyBatchRequestFingerprint(
  request: InventoryOncePolicyBatchRequest
): string {
  return inventoryIntentFingerprint([
    request.requestId,
    request.groupId ?? request.requestId,
    inventoryStockSelectorIdentity(request.selector),
    inventoryAmountFingerprint(request.amount),
    request.itemRevisionId ?? null,
    request.method,
    request.allowExpiredLots ?? false,
    policyDeficitPositionFingerprint(request.deficitPosition),
  ]);
}

/** Bind one batch request to the shared single-policy shortfall semantics. */
function policyMovementInputFromBatchRequest(
  input: InventoryOncePolicyBatchInput,
  request: InventoryOncePolicyBatchRequest
): InventoryOncePolicyMovementInput {
  return {
    operationId: input.operationId,
    occurredAtEpochMs: input.occurredAtEpochMs,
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
    selector: request.selector,
    amount: request.amount,
    method: request.method,
    ...(request.itemRevisionId === undefined
      ? {}
      : { itemRevisionId: request.itemRevisionId }),
    ...(request.allowExpiredLots === undefined
      ? {}
      : { allowExpiredLots: request.allowExpiredLots }),
    ...(request.deficitPosition === undefined
      ? {}
      : { deficitPosition: request.deficitPosition }),
  };
}

/** Normalize an amount-bearing correction position through the event builder's exact package identity owner. */
function inventoryAmountPositionFingerprint(
  position: InventoryStockPositionInput,
  amount: InventoryAmount
): string | null {
  assertInventoryAmountKind(amount);
  return policyDeficitPositionFingerprint(inventoryPositionWithAmountPackaging(
    position, amount.kind === InventoryAmountKind.Package ? amount.packagingRevisionId : undefined,
  ));
}

/** Stable intent identity for an optional unallocated deficit position. */
function policyDeficitPositionFingerprint(
  position: InventoryStockPositionInput | undefined
): string | null {
  if (position === undefined) return null;
  const dimensions = [...(position.qualifiedDimensions ?? [])];
  dimensions.sort(
    /** Qualified dimension order is not physical intent. */
    (left, right) => {
      const dimensionOrder = compareInventoryIdentityText(left.dimensionId, right.dimensionId);
      return dimensionOrder === 0
        ? compareInventoryIdentityText(left.valueId, right.valueId)
        : dimensionOrder;
    }
  );
  return inventoryIntentFingerprint([
    position.itemId,
    position.placementNodeId ?? null,
    position.whereaboutsId ?? null,
    position.whereaboutsState ?? null,
    position.lastPlacementNodeId ?? null,
    position.detachedAtEpochMs ?? null,
    position.missingAtEpochMs ?? null,
    position.lotId ?? null,
    position.serialId ?? null,
    position.packagingRevisionId ?? null,
    position.statusId ?? null,
    position.ownerId ?? null,
    position.custodianId ?? null,
    position.dispositionAuthorityId ?? null,
    dimensions.map(
      /** Freeze one exact application-defined physical dimension. */
      (dimension) => [dimension.dimensionId, dimension.valueId]
    ),
  ]);
}

/** Copy planner output into the small public replay-evidence shape. */
function policyBatchAllocation(
  request: InventoryOncePolicyBatchRequest,
  lines: readonly InventoryPolicyAllocationLine[],
  deficit: InventoryOnceRecordedDeficit | undefined
): InventoryOncePolicyBatchAllocation {
  return {
    requestId: request.requestId,
    groupId: request.groupId ?? request.requestId,
    lines: lines.map(
      /** Retain exact amount and source identity without duplicating the full position. */
      (line) => ({
        position: line.position,
        positionIdentity: inventoryStockPositionIdentity(line.position),
        amount: line.amount,
        allocatedPrimary: line.allocatedPrimary,
        layerStartedAtEpochMs: line.layerStartedAtEpochMs,
        ...(line.expiresAtEpochMs === undefined ? {} : { expiresAtEpochMs: line.expiresAtEpochMs }),
      })
    ),
    ...(deficit === undefined ? {} : { deficit }),
  };
}

/** Build one issue/transfer event after combining repeated exact source positions. */
function createPolicyBatchMovementEvent(
  catalog: InventoryCatalogLookup,
  kind: InventoryPolicyMovementKind,
  input: InventoryOncePolicyBatchInput,
  allocations: readonly InventoryOncePolicyBatchAllocation[],
  selectedLines: readonly InventoryPolicyAllocationLine[],
  deficitLines: readonly CreateInventoryIssueManyInput["lines"][number][],
  toPlacementNodeId: string | undefined
): InventoryEventDraft {
  const header: InventoryCommandHeader = {
    ...inventoryCommandHeaderFromPolicyInput(input),
    metadata: {
      ...(input.metadata ?? {}),
      [inventoryPolicyBatchMetadataKey]: policyBatchMetadataValue(allocations),
    },
  };
  if (kind === InventoryPolicyMovementKind.Issue) {
    /** Positions combining witnessed and unwitnessed debits have per-request evidence only. */
    const deficitPositionIds = new Set<string>();
    for (const allocation of allocations) {
      if (allocation.deficit !== undefined) {
        deficitPositionIds.add(inventoryStockPositionIdentity(allocation.deficit.position));
      }
    }
    return createInventoryIssueManyEvent({
      catalog,
      ...header,
      lines: [
        ...policyIssueLines({ lines: selectedLines, deficitPositionIds }),
        ...deficitLines,
      ],
    });
  }
  if (kind === InventoryPolicyMovementKind.Transfer) {
    if (toPlacementNodeId === undefined) {
      throw new Error("Policy transfer batch lost destination direct placement.");
    }
    const transferLines = selectedLines.map(
      /** Apply the shared destination after every source allocation is frozen. */
      (line) => ({ ...policyIssueLine(line), toPlacementNodeId })
    );
    if (deficitLines.length !== 0) {
      return createInventoryRecordedMovement({
        catalog, header, kind: InventoryEventKind.Transfer, witnessed: undefined,
        witnessedTransferLines: transferLines,
        unknown: deficitLines.map(
          /** Retain each request shortage with the same observed destination. */
          (line) => ({ ...line, toPlacementNodeId })
        ),
      });
    }
    if (transferLines.length === 0) throw new Error("Inventory policy transfer batch has no stock effects.");
    return createInventoryTransferManyEvent({ catalog, ...header, lines: transferLines });
  }
  throw new Error("Inventory policy batch cannot create a scrap event.");
}

/** Encode exact per-request allocations as JSON-safe immutable event metadata. */
function policyBatchMetadataValue(
  allocations: readonly InventoryOncePolicyBatchAllocation[]
): InventoryMetadataValue {
  return {
    version: inventoryPolicyBatchMetadataVersion,
    allocations: allocations.map(
      /** Preserve request order because it determines sequential allocation. */
      (allocation) => ({
        requestId: allocation.requestId,
        groupId: allocation.groupId,
        lines: allocation.lines.map(
          /** Store exact allocation facts needed to recover and verify a replay. */
          (line) => ({
            positionIdentity: line.positionIdentity,
            amount: policyBatchAmountMetadataValue(line.amount),
            allocatedPrimary: policyBatchQuantityMetadataValue(
              line.allocatedPrimary
            ),
            layerStartedAtEpochMs: line.layerStartedAtEpochMs,
            ...(line.expiresAtEpochMs === undefined
              ? {}
              : { expiresAtEpochMs: line.expiresAtEpochMs }),
          })
        ),
        ...(allocation.deficit === undefined
          ? {}
          : { deficit: policyDeficitMetadataValue(allocation.deficit) }),
      })
    ),
  };
}

/** Encode one measured/package amount without undefined metadata values. */
function policyBatchAmountMetadataValue(
  amount: InventoryAmount
): InventoryMetadataValue {
  const independent = amount.independent.map(
    /** Retain one independently measured axis exactly. */
    (measured) => ({
      axisId: measured.axisId,
      value: measured.value,
      unit: measured.unit,
    })
  );
  return amount.kind === InventoryAmountKind.Measured
    ? {
        kind: amount.kind,
        primaryValue: amount.primaryValue,
        primaryUnit: amount.primaryUnit,
        independent,
      }
    : {
        kind: amount.kind,
        count: amount.count,
        packagingRevisionId: amount.packagingRevisionId,
        independent,
      };
}

/** Encode one exact quantity as a JSON-safe object. */
function policyBatchQuantityMetadataValue(
  value: Quantity
): InventoryMetadataValue {
  return {
    amountMinor: value.amountMinor,
    decimals: value.decimals,
    unit: value.unit,
  };
}

/** Recover and verify exact policy allocations from a committed/replayed event. */
function inventoryPolicyBatchAllocationsFromEvent(
  catalog: InventoryCatalogLookup,
  event: InventoryCommittedEvent
): readonly InventoryOncePolicyBatchAllocation[] {
  if (
    event.kind !== InventoryEventKind.Issue &&
    event.kind !== InventoryEventKind.Transfer
  ) {
    throw new Error(
      "Inventory policy batch evidence belongs only to issue/transfer events."
    );
  }
  const root = requirePolicyBatchMetadataRecord(
    event.metadata?.[inventoryPolicyBatchMetadataKey],
    inventoryPolicyBatchMetadataKey
  );
  const version = requirePolicyBatchMetadataNumber(
    root.version,
    "policy batch version"
  );
  if (version !== inventoryPolicyBatchMetadataVersion) {
    throw new Error(
      `Unsupported inventory policy batch metadata version '${version}'.`
    );
  }
  const values = requirePolicyBatchMetadataArray(
    root.allocations,
    "policy batch allocations"
  );
  const allocations: InventoryPolicyBatchAllocationEvidence[] = [];
  const requestIds = new Set<string>();
  for (const value of values) {
    const record = requirePolicyBatchMetadataRecord(
      value,
      "policy batch allocation"
    );
    const requestId = requirePolicyBatchMetadataString(
      record.requestId,
      "policy batch requestId"
    );
    if (requestIds.has(requestId)) {
      throw new Error(
        `Inventory policy batch evidence repeats requestId '${requestId}'.`
      );
    }
    requestIds.add(requestId);
    const groupId = requirePolicyBatchMetadataString(
      record.groupId,
      "policy batch groupId"
    );
    const lineValues = requirePolicyBatchMetadataArray(
      record.lines,
      `policy batch '${requestId}' lines`
    );
    const lines: InventoryPolicyBatchAllocationEvidenceLine[] = [];
    for (const lineValue of lineValues) {
      const line = requirePolicyBatchMetadataRecord(
        lineValue,
        `policy batch '${requestId}' line`
      );
      lines.push({
        positionIdentity: requirePolicyBatchMetadataString(
          line.positionIdentity,
          "policy batch positionIdentity"
        ),
        amount: policyBatchAmountFromMetadata(line.amount),
        allocatedPrimary: policyBatchQuantityFromMetadata(
          line.allocatedPrimary
        ),
        layerStartedAtEpochMs: requirePolicyBatchEpochMilliseconds(
          line.layerStartedAtEpochMs,
          "policy batch layerStartedAtEpochMs"
        ),
        ...(line.expiresAtEpochMs === undefined
          ? {}
          : {
              expiresAtEpochMs: requirePolicyBatchEpochMilliseconds(
                line.expiresAtEpochMs,
                "policy batch expiresAtEpochMs"
              ),
            }),
      });
    }
    const deficit =
      record.deficit === undefined
        ? undefined
        : policyBatchDeficitFromMetadata(record.deficit);
    if (lines.length === 0 && deficit === undefined) {
      throw new Error(
        `Inventory policy batch '${requestId}' has no allocation or deficit evidence.`
      );
    }
    allocations.push({
      requestId,
      groupId,
      lines,
      ...(deficit === undefined ? {} : { deficit }),
    });
  }
  if (allocations.length === 0) {
    throw new Error("Inventory policy batch evidence has no requests.");
  }
  assertPolicyBatchEvidenceMatchesEvent(catalog, event, allocations);
  return enrichPolicyBatchAllocationPositions(event, allocations);
}

/** Decode one exact recorded-deficit evidence object from immutable metadata. */
function policyBatchDeficitFromMetadata(
  value: InventoryMetadataValue
): InventoryPolicyBatchDeficitEvidence {
  const record = requirePolicyBatchMetadataRecord(
    value,
    "policy batch deficit"
  );
  const version = requirePolicyBatchMetadataNumber(
    record.version,
    "policy batch deficit version"
  );
  if (version !== inventoryPolicyDeficitMetadataVersion) {
    throw new Error(
      `Unsupported inventory policy deficit metadata version '${version}'.`
    );
  }
  return {
    positionIdentity: requirePolicyBatchMetadataString(
      record.positionIdentity,
      "policy batch deficit positionIdentity"
    ),
    amount: policyBatchAmountFromMetadata(record.amount),
    primary: policyBatchQuantityFromMetadata(record.primary),
  };
}

/** Recover and verify one single-request policy deficit from immutable event evidence. */
function inventoryPolicyDeficitFromEvent(
  catalog: InventoryCatalogLookup,
  event: InventoryCommittedEvent
): InventoryOnceRecordedDeficit | undefined {
  const encoded = event.metadata?.[inventoryPolicyDeficitMetadataKey];
  if (encoded === undefined) return undefined;
  if (event.kind !== InventoryEventKind.Issue && event.unwitnessedStockMovements === undefined) {
    throw new Error("Inventory policy deficit needs an Issue or an unwitnessed movement.");
  }
  const evidence = policyBatchDeficitFromMetadata(encoded);
  const effect = event.stockEffects.find(
    /** Find the exact signed source effect named by durable deficit evidence. */
    (candidate) =>
      candidate.measurementsDelta.primary.quantity.amountMinor < 0 &&
      inventoryStockPositionIdentity(candidate.position) ===
        evidence.positionIdentity
  );
  if (effect === undefined) {
    throw new Error(
      `Inventory policy deficit references non-source position '${evidence.positionIdentity}'.`
    );
  }
  const item = catalog.itemRevision(effect.itemRevisionId);
  const resolved = resolveInventoryAmount(
    catalog,
    item,
    evidence.amount
  ).measurements;
  if (!quantityEq(resolved.primary.quantity, evidence.primary)) {
    throw new Error(
      `Inventory policy deficit primary evidence disagrees at '${evidence.positionIdentity}'.`
    );
  }
  const unwitnessed = event.unwitnessedStockMovements?.[0];
  if (unwitnessed !== undefined &&
      inventoryStockPositionIdentity(unwitnessed.from) !== evidence.positionIdentity) {
    throw new Error("Inventory policy shortfall disagrees with its unwitnessed source.");
  }
  if (unwitnessed === undefined) {
    // Issue may combine consumed stock and shortfall at one source identity.
    // The compact deficit receipt names only the shortfall; its remainder must be valid witnessed stock.
    nonNegativeInventoryMeasurements(
      subtractInventoryMeasurements(negateInventoryMeasurements(effect.measurementsDelta), resolved),
      "Inventory policy witnessed source remainder"
    );
  } else if (!inventoryMeasurementsEqual(resolved, unwitnessed.measurements)) {
    throw new Error(
      `Inventory policy deficit evidence does not match source effect '${evidence.positionIdentity}'.`
    );
  }
  return {
    position: effect.position,
    amount: evidence.amount,
    primary: evidence.primary,
  };
}

/** Attach exact event source positions after compact allocation evidence is verified. */
function enrichPolicyBatchAllocationPositions(
  event: InventoryCommittedEvent,
  allocations: readonly InventoryPolicyBatchAllocationEvidence[]
): readonly InventoryOncePolicyBatchAllocation[] {
  const sourcePositions = new Map<string, InventoryStockPositionKey>();
  for (const effect of event.stockEffects) {
    if (effect.measurementsDelta.primary.quantity.amountMinor >= 0) continue;
    sourcePositions.set(
      inventoryStockPositionIdentity(effect.position),
      effect.position
    );
  }
  return allocations.map(
    /** Enrich one request with the exact validated event source positions. */
    (allocation) => ({
      requestId: allocation.requestId,
      groupId: allocation.groupId,
      lines: allocation.lines.map(
        /** Recover one exact source position already proven by the partition check. */
        (line) => {
          const position = sourcePositions.get(line.positionIdentity);
          if (position === undefined) {
            throw new Error(
              `Inventory policy batch lost source position '${line.positionIdentity}' after validation.`
            );
          }
          return { ...line, position };
        }
      ),
      ...(allocation.deficit === undefined
        ? {}
        : {
            deficit: {
              amount: allocation.deficit.amount,
              primary: allocation.deficit.primary,
              position: requirePolicyBatchSourcePosition(
                sourcePositions,
                allocation.deficit.positionIdentity
              ),
            },
          }),
    })
  );
}

/** Require one exact negative source position retained by batch evidence. */
function requirePolicyBatchSourcePosition(
  sourcePositions: ReadonlyMap<string, InventoryStockPositionKey>,
  positionIdentity: string
): InventoryStockPositionKey {
  const position = sourcePositions.get(positionIdentity);
  if (position === undefined) {
    throw new Error(
      `Inventory policy batch lost source position '${positionIdentity}' after validation.`
    );
  }
  return position;
}

/** Regroup exact request allocations by stable caller result identity. */
function inventoryPolicyBatchAllocationGroups(
  allocations: readonly InventoryOncePolicyBatchAllocation[]
): readonly InventoryOncePolicyBatchAllocationGroup[] {
  const groups = new Map<string, InventoryOncePolicyBatchAllocationGroup>();
  for (const allocation of allocations) {
    const current = groups.get(allocation.groupId);
    groups.set(
      allocation.groupId,
      current === undefined
        ? {
            groupId: allocation.groupId,
            requestIds: [allocation.requestId],
            lines: allocation.lines,
          }
        : {
            groupId: current.groupId,
            requestIds: [...current.requestIds, allocation.requestId],
            lines: [...current.lines, ...allocation.lines],
          }
    );
  }
  return [...groups.values()];
}

/** Decode one exact measured/package amount from immutable metadata. */
function policyBatchAmountFromMetadata(
  value: InventoryMetadataValue | undefined
): InventoryAmount {
  const record = requirePolicyBatchMetadataRecord(value, "policy batch amount");
  const kind = requirePolicyBatchMetadataString(
    record.kind,
    "policy batch amount kind"
  );
  const independentValues = requirePolicyBatchMetadataArray(
    record.independent,
    "policy batch independent amounts"
  );
  const independent = independentValues.map(
    /** Decode and validate one independent amount axis. */
    (independentValue) => {
      const measured = requirePolicyBatchMetadataRecord(
        independentValue,
        "policy batch independent amount"
      );
      return {
        axisId: requirePolicyBatchMetadataString(
          measured.axisId,
          "policy batch independent axisId"
        ),
        value: requirePolicyBatchMetadataString(
          measured.value,
          "policy batch independent value"
        ),
        unit: requirePolicyBatchMetadataString(
          measured.unit,
          "policy batch independent unit"
        ),
      };
    }
  );
  if (kind === InventoryAmountKind.Measured) {
    return measuredStockAmount(
      requirePolicyBatchMetadataString(
        record.primaryValue,
        "policy batch primaryValue"
      ),
      requirePolicyBatchMetadataString(
        record.primaryUnit,
        "policy batch primaryUnit"
      ),
      independent
    );
  }
  if (kind === InventoryAmountKind.Package) {
    return packageAmount(
      requirePolicyBatchMetadataNumber(
        record.count,
        "policy batch package count"
      ),
      requirePolicyBatchMetadataString(
        record.packagingRevisionId,
        "policy batch packagingRevisionId"
      ),
      independent
    );
  }
  throw new Error(`Unknown inventory policy batch amount kind '${kind}'.`);
}

/** Decode one exact positive quantity from immutable metadata. */
function policyBatchQuantityFromMetadata(
  value: InventoryMetadataValue | undefined
): Quantity {
  const record = requirePolicyBatchMetadataRecord(
    value,
    "policy batch quantity"
  );
  const result = quantity({
    amountMinor: requirePolicyBatchMetadataNumber(
      record.amountMinor,
      "policy batch quantity amountMinor"
    ),
    decimals: requirePolicyBatchMetadataNumber(
      record.decimals,
      "policy batch quantity decimals"
    ),
    unit: requirePolicyBatchMetadataString(
      record.unit,
      "policy batch quantity unit"
    ),
  });
  if (result.amountMinor <= 0) {
    throw new Error(
      "Inventory policy batch allocated quantity must be positive."
    );
  }
  return result;
}

/** Prove retained request evidence partitions every exact negative source effect. */
function assertPolicyBatchEvidenceMatchesEvent(
  catalog: InventoryCatalogLookup,
  event: InventoryCommittedEvent,
  allocations: readonly InventoryPolicyBatchAllocationEvidence[]
): void {
  const sourceEffects = new Map<string, InventoryStockEffect>();
  for (const effect of event.stockEffects) {
    if (effect.measurementsDelta.primary.quantity.amountMinor >= 0) continue;
    sourceEffects.set(inventoryStockPositionIdentity(effect.position), effect);
  }
  const allocatedByPosition = new Map<string, InventoryMeasurementTotals>();
  /** Preserve each exact source partition until the complete evidence has been read. */
  const addPart = (positionIdentity: string, part: InventoryMeasurementVector): void => {
    let totals = allocatedByPosition.get(positionIdentity);
    if (totals === undefined) {
      totals = new Map();
      allocatedByPosition.set(positionIdentity, totals);
    }
    addInventoryMeasurementTotals(totals, part);
  };
  for (const allocation of allocations) {
    for (const line of allocation.lines) {
      const effect = sourceEffects.get(line.positionIdentity);
      if (effect === undefined) {
        throw new Error(
          `Inventory policy batch evidence references non-source position '${line.positionIdentity}'.`
        );
      }
      const item = catalog.itemRevision(effect.itemRevisionId);
      const resolved = resolveInventoryAmount(
        catalog,
        item,
        line.amount
      ).measurements;
      if (!quantityEq(resolved.primary.quantity, line.allocatedPrimary)) {
        throw new Error(
          `Inventory policy batch primary evidence disagrees at '${line.positionIdentity}'.`
        );
      }
      addPart(line.positionIdentity, resolved);
    }
    if (allocation.deficit !== undefined) {
      const effect = sourceEffects.get(allocation.deficit.positionIdentity);
      if (effect === undefined) {
        throw new Error(
          `Inventory policy batch deficit references non-source position '${allocation.deficit.positionIdentity}'.`
        );
      }
      const item = catalog.itemRevision(effect.itemRevisionId);
      const resolved = resolveInventoryAmount(
        catalog,
        item,
        allocation.deficit.amount
      ).measurements;
      if (!quantityEq(resolved.primary.quantity, allocation.deficit.primary)) {
        throw new Error(
          `Inventory policy batch deficit primary evidence disagrees at '${allocation.deficit.positionIdentity}'.`
        );
      }
      addPart(allocation.deficit.positionIdentity, resolved);
    }
  }
  for (const [positionIdentity, effect] of sourceEffects) {
    const allocated = allocatedByPosition.get(positionIdentity);
    if (
      allocated === undefined ||
      !inventoryMeasurementsEqual(
        materializeInventoryMeasurementTotals(allocated, effect.measurementsDelta.primary.axisId),
        negateInventoryMeasurements(effect.measurementsDelta)
      )
    ) {
      throw new Error(
        `Inventory policy batch evidence does not exactly partition source '${positionIdentity}'.`
      );
    }
  }
  if (allocatedByPosition.size !== sourceEffects.size) {
    throw new Error(
      "Inventory policy batch evidence contains unmatched source positions."
    );
  }
}

/** Narrow one recursive metadata value to a plain record. */
function requirePolicyBatchMetadataRecord(
  value: InventoryMetadataValue | undefined,
  field: string
): InventoryMetadata {
  if (!isPolicyBatchMetadataRecord(value)) {
    throw new Error(`Inventory ${field} must be an object.`);
  }
  return value;
}

/** Recognize the object branch of recursive JSON-safe metadata. */
function isPolicyBatchMetadataRecord(
  value: InventoryMetadataValue | undefined
): value is InventoryMetadata {
  return (
    value !== undefined &&
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

/** Narrow one recursive metadata value to an array. */
function requirePolicyBatchMetadataArray(
  value: InventoryMetadataValue | undefined,
  field: string
): readonly InventoryMetadataValue[] {
  if (!Array.isArray(value)) {
    throw new Error(`Inventory ${field} must be an array.`);
  }
  return value;
}

/** Narrow one recursive metadata value to a finite number. */
function requirePolicyBatchMetadataNumber(
  value: InventoryMetadataValue | undefined,
  field: string
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Inventory ${field} must be a finite number.`);
  }
  return value;
}

/** Narrow one recursive metadata value to a non-empty string. */
function requirePolicyBatchMetadataString(
  value: InventoryMetadataValue | undefined,
  field: string
): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Inventory ${field} must be a non-empty string.`);
  }
  return value;
}

/** A policy request that plans directly against published rows and their live ancestry. */
interface ScopedPolicyAllocationInput extends PlanWorkingInventoryAllocationInput {
  /** Current signed rows under the movement's publication fence. */
  readonly pool: InventoryScopedStockPool;
}

/** Selected witnesses and the exact unwitnessed part to record with them. */
interface InventoryPolicyMovementSelection {
  /** Policy pick with accounting for the full requested amount. */
  readonly allocation: InventoryWorkingPolicyAllocationPlan;
  /** Genuine shortage identified at the request's exact source. */
  readonly deficit: InventoryPolicyRecordedDeficit | undefined;
}

/** Find the exact settlement row in the widened published pool. */
function policySettlementRowInPool(pool: InventoryScopedStockPool, positionId: string): InventoryScopedStockPosition | undefined {
  return pool.positions.find(
    /** Match every exact dimension, including those omitted by the widened selector. */
    (row) => inventoryStockPositionIdentity(row.position.key) === positionId
  );
}

/** Collect only definitions named by policy requests before their physical pools are read. */
function inventoryCatalogKeysForPolicyRequests(
  requests: readonly Pick<InventoryOncePolicyMovementInput, "selector" | "amount" | "itemRevisionId">[],
): readonly InventoryCatalogKey[] {
  const keys: InventoryCatalogKey[] = [];
  for (const request of requests) {
    keys.push(...inventoryCatalogKeysForSelector(request.selector));
    keys.push(...inventoryCatalogKeysForStockLines([{
      position: { itemId: request.selector.itemId }, amount: request.amount,
      ...(request.itemRevisionId === undefined ? {} : { itemRevisionId: request.itemRevisionId }),
    }]));
  }
  return keys;
}

/** Plan and commit one policy movement against the same world revision it selects from. */
async function commitInventoryPolicyMovement(
  owner: InventoryOnce,
  kind: InventoryPolicyMovementKind,
  input: InventoryOncePolicyMovementInput,
  toPlacementNodeId?: string
): Promise<InventoryOnceEventResult> {
  const internals = requireInventoryOnceInternals(owner);
  assertPolicyMovementRequest(kind, input, toPlacementNodeId);
  const intentFingerprint = inventoryIntentFingerprint([
    `inventory-policy-${kind}`,
    input.operationId,
    input.occurredAtEpochMs,
    input.actorId ?? null,
    input.sourcePartyId ?? null,
    input.destinationPartyId ?? null,
    input.sourceReference ?? null,
    input.reason ?? null,
    inventoryMetadataFingerprint(input.metadata),
    inventoryStockSelectorIdentity(input.selector),
    inventoryAmountFingerprint(input.amount),
    input.itemRevisionId ?? null,
    input.method,
    input.allowExpiredLots ?? false,
    input.allowAllocatedStock ?? false,
    policyDeficitPositionFingerprint(input.deficitPosition),
    toPlacementNodeId ?? null,
  ]);
  /** Reuse the accepted attempt's definitions when decoding its immutable result. */
  let resultCatalog: InventoryCatalogLookup | undefined;
  const eventResult = await commitInventoryScopedMovement({
    internals,
    operationId: input.operationId,
    intentFingerprint,
    catalogKeys: inventoryCatalogKeysForPolicyRequests([input]),
    /** Derive the exact movement legs from one published signed pool. */
    plan: async (source, recordedAtEpochMs, catalog) => {
      resultCatalog = catalog;
      assertInventoryPolicyDeficitMode(input.deficitPosition !== undefined, internals.deficitPolicy);
      assertInventoryLifecycleTimeWasRecorded(
        input.occurredAtEpochMs,
        recordedAtEpochMs,
        `${kind} policy movement`
      );
      const selection = resolveAllocationItemAndSelector(
        catalog, input.selector, input.amount, input.itemRevisionId
      );
      const pool = await source.pool(selection);
      catalog = await source.catalogForPositions(pool.positions.map(/** Resolve definitions only for physical positions in this pool. */ ({ position }) => position.key));
      resultCatalog = catalog;
      const destination = toPlacementNodeId?.trim();
      const allocationInput: ScopedPolicyAllocationInput = {
        catalog: catalog,
        selection, pool, amount: input.amount, method: input.method,
        allowMeasuredShortfall: internals.deficitPolicy === InventoryDeficitPolicy.Record,
        checkSourceBalance: true,
        atEpochMs: input.occurredAtEpochMs,
        reservationAtEpochMs: recordedAtEpochMs,
        ...(input.allowExpiredLots === undefined
          ? {}
          : { allowExpiredLots: input.allowExpiredLots }),
        ...(input.allowAllocatedStock === undefined
          ? {}
          : { allowAllocatedStock: input.allowAllocatedStock }),
      };
      /** Resolve a genuine shortage against the signed pool that supplied the witnesses. */
      const recordDeficit = (allocation: InventoryWorkingPolicyAllocationPlan) => policyRecordedDeficit({
        catalog: catalog,
        kind,
        deficitPolicy: internals.deficitPolicy,
        input,
        allocation,
        /** The widened pool contains any existing stock at the settlement identity. */
        settlementRow: (id) => policySettlementRowInPool(pool, id),
        ancestry: source.ancestry,
      });
      const selected = destination === undefined
        ? await selectPolicyMovement(allocationInput, recordDeficit)
        : await planPolicyTransferSelection(source, allocationInput, destination, input.deficitPosition, recordDeficit);
      return createPolicyMovementEvent(
        catalog, kind, input, selected.allocation.lines, toPlacementNodeId, selected.deficit
      );
    },
  });
  /** Only retained deficit evidence needs catalogue definitions to decode the result. */
  const deficit = eventResult.event.metadata?.[inventoryPolicyDeficitMetadataKey] === undefined
    ? undefined
    : inventoryPolicyDeficitFromEvent(
      !eventResult.replayed && resultCatalog !== undefined ? resultCatalog
        : await readInventoryCatalogForFacade(internals, inventoryCatalogKeysForEvent(eventResult.event)),
      eventResult.event
    );
  return {
    ...eventResult,
    ...(deficit === undefined ? {} : { deficit }),
  };
}

/** Select the physical witnesses and resolve any actual remaining debit. */
async function selectPolicyMovement(
  input: PlanWorkingInventoryAllocationInput,
  recordDeficit: (allocation: InventoryWorkingPolicyAllocationPlan) => Promise<InventoryPolicyRecordedDeficit | undefined>,
): Promise<InventoryPolicyMovementSelection> {
  const allocation = planInventoryAllocationForRecording(input);
  const deficit = await recordDeficit(allocation);
  // A shared batch source is checked after all ordered debits have been combined.
  if (input.checkSourceBalance !== true || deficit === undefined || allocation.lines.length === 0) return { allocation, deficit };
  const positionId = inventoryStockPositionIdentity(deficit.evidence.position);
  const row = input.pool.positions.find(
    /** The settlement debit keeps its exact identity even when the selector hides it. */
    ({ position }) => inventoryStockPositionIdentity(position.key) === positionId
  );
  if (row === undefined || !("measurements" in row.position)) return { allocation, deficit };
  const sourceBalanceTrial = {
    ...input.sourceBalanceTrial,
    balancesByPositionId: new Map(input.sourceBalanceTrial?.balancesByPositionId)
      .set(positionId, row.position.measurements),
    unwitnessedPositionId: positionId,
  };
  if (inventoryPolicyMovementTrialFits({
    catalog: input.catalog, item: input.selection.item,
    report: allocation.requestedMeasurements, lines: allocation.lines, balances: sourceBalanceTrial,
    reportedRemainder: resolveInventoryAmount(input.catalog, input.selection.item, deficit.evidence.amount).measurements,
  })) return { allocation, deficit };
  const retry = planInventoryAllocationForRecording({ ...input, sourceBalanceTrial });
  return { allocation: retry, deficit: await recordDeficit(retry) };
}

/** The ordered source state used to identify destination credits that can no longer change. */
interface PolicyBatchTransferSelection {
  /** Exact source rows, including any debits from earlier requests in the event. */
  readonly rowsById: ReadonlyMap<string, InventoryPolicyWorkingRow>;
  /** Whether this is the last request for this revision at the same direct source. */
  readonly finalAtSource: boolean;
  /** Reuse exact published balance reads across the same ordered batch. */
  readonly readPublishedBalance: (id: string) => Promise<InventoryMeasurementVector | undefined>;
  /** During a retry, read the destination after the other requests' current credits. */
  readonly readRetainedBalance?: (id: string) => Promise<InventoryMeasurementVector | undefined>;
}

/** Select a transfer against destination credits that are final before building one event. */
async function planPolicyTransferSelection(
  source: InventoryPolicyStockSource,
  input: PlanWorkingInventoryAllocationInput,
  toPlacementNodeId: string,
  deficitPosition: InventoryStockPositionInput | undefined,
  recordDeficit: (allocation: InventoryWorkingPolicyAllocationPlan) => Promise<InventoryPolicyRecordedDeficit | undefined>,
  batch?: PolicyBatchTransferSelection,
): Promise<InventoryPolicyMovementSelection> {
  const first = await selectPolicyMovement(input, recordDeficit);
  /** Cache absent rows and published balances for the exact destination identities read here. */
  const balances = new Map<string, InventoryMeasurementVector | undefined>();
  /** An unused labelled route is final in full, or at any amount when its source has no later request. */
  const finalBatchCredits = batch === undefined ? undefined : new Map<string, Quantity | null>();
  /** Whether any selected credit lands on a published balance. */
  let hasBalance = false;
  /** Direct transfer keeps the exact source identity except for its placement. */
  async function readDestination(from: InventoryStockPositionKey, picked?: Quantity): Promise<string | undefined> {
    // The final draft will include all credits to a shared unlabelled row.
    if (batch !== undefined && batch.readRetainedBalance === undefined && from.lotId === undefined && from.serialId === undefined) return undefined;
    const intoId = inventoryStockPositionIdentity({ ...from, placementNodeId: toPlacementNodeId });
    if (batch?.readRetainedBalance !== undefined) {
      if (!balances.has(intoId)) balances.set(intoId, await batch.readRetainedBalance(intoId));
      finalBatchCredits?.set(intoId, null);
      hasBalance ||= balances.get(intoId) !== undefined;
      return intoId;
    }
    let wholePrimary: Quantity | null | undefined;
    if (batch !== undefined) {
      // A distinct lot or serial route cannot merge with an unwitnessed arrival.
      const row = batch.rowsById.get(inventoryStockPositionIdentity(from))?.position;
      if (row === undefined || !("measurements" in row)) return undefined;
      wholePrimary = batch.finalAtSource ? null : row.measurements.primary.quantity;
      if (wholePrimary !== null && picked !== undefined && compareQuantity(picked, wholePrimary) !== 0) return undefined;
    }
    if (!balances.has(intoId)) {
      const balance = batch === undefined
        ? (await source.position(intoId))?.measurements : await batch.readPublishedBalance(intoId);
      balances.set(intoId, balance);
      hasBalance ||= balance !== undefined;
    }
    if (wholePrimary !== undefined) finalBatchCredits?.set(intoId, wholePrimary);
    return intoId;
  }
  for (const line of first.allocation.lines) await readDestination(line.position, line.allocatedPrimary);
  // Shared-revision requests can settle the same unlabelled row together later in this event.
  const unwitnessed = first.deficit?.evidence;
  /** Read an unwitnessed arrival only when its final balance is part of this trial. */
  async function readRemainderDestination(from: InventoryStockPositionKey): Promise<string | undefined> {
    if (batch !== undefined && batch.readRetainedBalance === undefined) return undefined;
    return readDestination(from);
  }
  /** The same arrival also applies if the retry first needs an unwitnessed remainder. */
  let unwitnessedPositionId = unwitnessed === undefined ? undefined : await readRemainderDestination(unwitnessed.position);
  if (!hasBalance) return first;
  /** Scoped source evidence distinguishes live placement resources without an extra storage read. */
  let embodiedPositionIds: Set<string> | undefined;
  for (const row of input.pool.positions) {
    if (row.embodiedPlacementNodeId === undefined) continue;
    (embodiedPositionIds ??= new Set()).add(inventoryStockPositionIdentity({ ...row.position.key, placementNodeId: toPlacementNodeId }));
  }
  const transferDestinations = {
    ...(embodiedPositionIds === undefined ? {} : { embodiedPositionIds }),
    /** Every witness and the unwitnessed part use the same destination placement. */
    placementNodeId: toPlacementNodeId,
    /** The same Record mode allows measured remainders and partially settled destination debt. */
    allowDeficit: input.allowMeasuredShortfall === true,
    /** Exact balances from the same publication fence as the source pool. */
    balancesByPositionId: balances,
    ...(finalBatchCredits === undefined ? {} : { finalBatchCredits }),
    ...(unwitnessedPositionId === undefined ? {} : { unwitnessedPositionId }),
  };
  const { catalog, selection: { item } } = input;
  if (inventoryPolicyMovementTrialFits({
    catalog, item, report: first.allocation.requestedMeasurements, lines: first.allocation.lines,
    balances: transferDestinations,
    destinationPlacementNodeId: toPlacementNodeId,
    allowDestinationDeficit: transferDestinations.allowDeficit,
    ...(unwitnessed === undefined || unwitnessedPositionId === undefined ? {} : {
      /** Use the recorded amount even when the original request did not specify every axis. */
      reportedRemainder: resolveInventoryAmount(catalog, item, unwitnessed.amount).measurements,
    }),
  })) return first;

  if (unwitnessedPositionId === undefined && input.allowMeasuredShortfall &&
      (batch?.readRetainedBalance !== undefined || (batch === undefined && input.amount.independent.length > 0))) {
    const packagingRevisionId = input.amount.kind === InventoryAmountKind.Package ? input.amount.packagingRevisionId : undefined;
    const position = policyDeficitPositionKey({
      explicit: deficitPosition, selector: first.allocation.selector, item, packagingRevisionId, unwitnessed: true,
    });
    // The first witness already proves ancestry for the request's one direct source.
    // Only a bucket inside that same settlement scope can supply an arrival to this retry.
    const { withinPlacementNodeIds: _within, ...direct } = policyDeficitSettlementSelector(first.allocation.selector);
    if (typeof position !== "string" && inventoryStockPositionMatchesNormalizedSelector(position, direct)) {
      const id = await readRemainderDestination(position);
      if (id !== undefined && balances.get(id) !== undefined) unwitnessedPositionId = id;
    }
  }
  // Read alternative destinations only when the ordinary pick cannot be stored.
  // The scoped pool and its ordered overlay already enforce the ancestry constraint.
  const { withinPlacementNodeIds: _within, ...direct } = input.selection.selector;
  for (const row of input.pool.positions) {
    const primary = inventoryPolicyPositionMeasurement(row.position, item.primaryAxis.axisId, item.primaryAxis.unit);
    if (primary.amountMinor <= 0 ||
        !inventoryStockPositionMatchesNormalizedSelector(row.position.key, direct) ||
        (input.allowExpiredLots !== true && row.effectiveUseByEpochMs !== undefined &&
          row.effectiveUseByEpochMs <= input.atEpochMs)) continue;
    await readDestination(row.position.key);
  }
  return selectPolicyMovement({
    ...input,
    transferDestinations: {
      ...transferDestinations,
      ...(unwitnessedPositionId === undefined ? {} : { unwitnessedPositionId }),
    },
  }, recordDeficit);
}

/** Prefer stock free of exact holds, then use actual held stock if it covers more of the physical report. */
function planInventoryAllocationForRecording(
  input: PlanWorkingInventoryAllocationInput
): InventoryWorkingPolicyAllocationPlan {
  /** Plan against all eligible physical stock, including stock held by a reservation. */
  const planPhysical = () => planWorkingInventoryAllocation({
    ...input, allowAllocatedStock: true, recordingAttempt: "all-physical",
  });
  /** Keep the preferred result only when its search decides a pick within budget. */
  let preferred: InventoryWorkingPolicyAllocationPlan | undefined;
  if (!input.allowAllocatedStock) {
    try {
      preferred = planWorkingInventoryAllocation({ ...input, recordingAttempt: "prefer-unheld" });
    } catch (error) {
      if (!(error instanceof InventoryExactAllocationLimitError) &&
          !((input.transferDestinations !== undefined || input.sourceBalanceTrial !== undefined) &&
            error instanceof InventoryPolicyTrialUnstorableError)) throw error;
      // A preferred-pool limit or destination rejection says nothing about the full physical pool.
    }
  }
  const measured = input.amount.independent.length !== 0;
  const item = input.selection.item;
  /** Calculate the remaining reported axes for one measured witness plan. */
  const remainderOf = (plan: InventoryWorkingPolicyAllocationPlan): InventoryMeasurementVector | undefined =>
    inventoryPolicyMovementRemainder({
      catalog: input.catalog, item, report: plan.requestedMeasurements, lines: plan.lines,
    });
  let selected = preferred ?? planPhysical();
  let residual = measured ? remainderOf(selected) : undefined;
  if (preferred !== undefined && (preferred.shortfall.amountMinor !== 0 ||
    (measured && residual === undefined))) {
    const physical = planPhysical();
    const physicalResidual = measured ? remainderOf(physical) : undefined;
    const shortfallComparison = compareQuantity(physical.shortfall, preferred.shortfall);
    // A coherent partial witness is better than a fuller count that contradicts the report.
    if ((!measured || physicalResidual !== undefined) &&
        ((measured && residual === undefined) ||
          shortfallComparison < 0)) {
      selected = physical;
      residual = physicalResidual;
    }
    // Keep the preferred witness on a tie while retaining a proven split requirement in the physical pool.
    if (shortfallComparison === 0 && physical.incrementBlockedStock &&
        (!measured || physicalResidual !== undefined) && !selected.incrementBlockedStock) {
      selected = { ...selected, incrementBlockedStock: true };
    }
    // Holds can hide expired stock in the preferred pass, even on a shortfall tie.
    if (physical.expiredStockWasExcluded && !selected.expiredStockWasExcluded) {
      selected = { ...selected, expiredStockWasExcluded: true };
    }
  }
  if (!measured) return selected;
  if (residual === undefined) {
    throw new Error("Reported physical movement remainder cannot exactly match its witnessed axes.");
  }
  if (inventoryMeasurementsAreZero(residual)) return selected;
  const packagingRevisionId = input.amount.kind === InventoryAmountKind.Package ? input.amount.packagingRevisionId : undefined;
  return { ...selected, shortfallAmount: reportedRemainderAmount(input.catalog, packagingRevisionId, residual) };
}

/** Reject unsafe combinations of fields in the frozen policy intent. */
function assertPolicyMovementRequest(
  kind: InventoryPolicyMovementKind,
  input: InventoryOncePolicyMovementInput,
  toPlacementNodeId: string | undefined
): void {
  if (input.reservationId !== undefined) {
    throw new Error(
      "Policy stock movement cannot consume a reservation implicitly; allocate/consume it explicitly."
    );
  }
  if (
    input.metadata?.[inventoryPolicyBatchMetadataKey] !== undefined ||
    input.metadata?.[inventoryPolicyDeficitMetadataKey] !== undefined
  ) {
    throw new Error(
      "Inventory policy metadata cannot replace core allocation/deficit evidence."
    );
  }
  if (kind !== InventoryPolicyMovementKind.Issue && input.deficitPosition?.lotId !== undefined) {
    throw new Error("Unwitnessed stock cannot name a source lot.");
  }
  if (input.deficitPosition?.serialId !== undefined) {
    throw new Error(
      "Recorded inventory deficit cannot claim a physical serial."
    );
  }
  if (
    kind !== InventoryPolicyMovementKind.Scrap &&
    input.allowAllocatedStock === true
  ) {
    throw new Error(
      "Only physical scrap may skip the preference for unallocated stock."
    );
  }
  if (kind === InventoryPolicyMovementKind.Transfer) {
    if (toPlacementNodeId === undefined || toPlacementNodeId.trim().length === 0) {
      throw new Error("Policy transfer needs toPlacementNodeId.");
    }
    const selector = normalizeInventoryStockSelector(input.selector);
    if (selector.placementNodeIds?.length !== 1) {
      throw new Error(
        "Policy transfer selector must name exactly one source direct placement."
      );
    }
    if (selector.placementNodeIds[0] === toPlacementNodeId) {
      throw new Error(
        "Policy transfer source/destination direct placements must differ."
      );
    }
  }
  if (
    kind === InventoryPolicyMovementKind.Scrap &&
    (input.reason ?? "").trim().length === 0
  ) {
    throw new Error("Policy scrap needs an explicit reason.");
  }
}

/** Allow explicit deficit positions only when planning a new Record-mode operation. */
function assertInventoryPolicyDeficitMode(hasDeficitPosition: boolean, deficitPolicy: InventoryDeficitPolicy): void {
  if (hasDeficitPosition && deficitPolicy !== InventoryDeficitPolicy.Record) {
    throw new Error("Inventory deficitPosition is accepted only under Record mode.");
  }
}

/** Fail closed instead of inventing negative/untracked stock on policy shortfall. */
function assertPolicyAllocationComplete(
  plan: Pick<InventoryPolicyAllocationPlan, "shortfall" | "expiredStockWasExcluded" |
    "allocationConstraintBlockedStock" | "incrementBlockedStock">
): void {
  if (plan.shortfall.amountMinor === 0) return;
  const shortfall = `${quantityToDecimalString(plan.shortfall)} ${
    plan.shortfall.unit
  }`;
  if (plan.expiredStockWasExcluded) {
    throw new Error(
      `Inventory policy has ${shortfall} shortfall after excluding expired stock; explicitly allow expired lots to use them.`
    );
  }
  if (plan.allocationConstraintBlockedStock) {
    throw new Error(
      `Inventory policy has ${shortfall} shortfall because every exact assignment violates current operation constraints.`
    );
  }
  if (plan.incrementBlockedStock) {
    throw new Error(
      `Inventory policy has ${shortfall} shortfall because intact package/serial increments cannot be split; unpack or select exact lines.`
    );
  }
  throw new Error(
    `Inventory policy has insufficient eligible stock (${shortfall} shortfall).`
  );
}

/** Inputs for deciding whether one policy shortfall becomes durable deficit. */
interface PolicyRecordedDeficitInput {
  /** Frozen catalogue used to resolve amount/package/position identity. */
  readonly catalog: InventoryCatalogLookup;
  /** Physical policy verb. */
  readonly kind: InventoryPolicyMovementKind;
  /** Configured ordinary negative-stock rule. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Caller command including optional explicit deficit position. */
  readonly input: InventoryOncePolicyMovementInput;
  /** Exact native allocation/shortfall result. */
  readonly allocation: InventoryWorkingPolicyAllocationPlan;
  /** Signed settlement balance after earlier requests, before this allocation debits its own witnesses. */
  settlementRow(positionId: string): InventoryPolicyWorkingRow | undefined;
  /** Resolve exact placement ancestry from the signed planning view. */
  readonly ancestry: InventoryPolicyStockSource["ancestry"];
}

/** Resolve a shortfall against the exact source balance remaining after this allocation witnesses stock. */
async function policyRecordedDeficit({
  catalog,
  kind,
  deficitPolicy,
  input,
  allocation,
  settlementRow,
  ancestry: readAncestry,
}: PolicyRecordedDeficitInput): Promise<InventoryPolicyRecordedDeficit | undefined> {
  if (allocation.shortfall.amountMinor === 0) return undefined;
  if (deficitPolicy !== InventoryDeficitPolicy.Record) {
    assertPolicyAllocationComplete(allocation);
    return undefined;
  }
  const unwitnessed = kind !== InventoryPolicyMovementKind.Issue;
  const serial = allocation.selector.serial;
  if (unwitnessed && serial !== undefined && serial.kind !== InventoryOptionalIdentityConstraintKind.Absent) {
    throw new Error("Unwitnessed stock cannot claim a serial identity.");
  }
  assertPolicyShortfallIsRecordable(allocation);
  const amount = allocation.shortfallAmount;
  if (amount === undefined) {
    throw new Error(
      "Inventory policy shortfall lost its exact deficit amount."
    );
  }
  const item = catalog.itemRevision(allocation.itemRevisionId);
  const resolved = resolveInventoryAmount(catalog, item, amount);
  const key = policyDeficitPositionKey({
    explicit: input.deficitPosition, selector: allocation.selector, item,
    packagingRevisionId: resolved.packaging?.revisionId, unwitnessed,
  });
  if (typeof key === "string") throw new Error(key);
  const position = normalizeInventoryStockPositionKey(key);
  assertPositionMatchesItem(item, position);
  const placementScope = inventoryRecordedDeficitPoolSelector(allocation.selector, item.revisionId);
  const ancestry = placementScope.withinPlacementNodeIds === undefined || position.placementNodeId === undefined
    ? []
    : await readAncestry(position.placementNodeId);
  if (!inventoryScopedStockMatches(position, placementScope, ancestry)) {
    throw new Error("Inventory policy deficit position is outside the selected placement scope or whereabouts.");
  }
  const settlementScope = policyDeficitSettlementSelector(allocation.selector);
  const positionId = inventoryStockPositionIdentity(position);
  const row = settlementRow(positionId);
  const primary = row === undefined ? undefined
    : inventoryPolicyPositionMeasurement(row.position, item.primaryAxis.axisId, item.primaryAxis.unit);
  /** This request's witnesses may empty the settlement row; earlier batch state remains untouched. */
  let positiveAfterWitness = false;
  if (primary !== undefined && primary.amountMinor > 0n) {
    /** Compare working digits without narrowing a wide batch balance or copying the whole pool. */
    const remainingPrimary: ExactQuantityDigits = { minor: BigInt(primary.amountMinor), decimals: primary.decimals };
    for (const line of allocation.lines) {
      if (inventoryStockPositionIdentity(line.position) !== positionId) continue;
      addExactQuantityDigits(remainingPrimary, -BigInt(line.allocatedPrimary.amountMinor), line.allocatedPrimary.decimals);
    }
    positiveAfterWitness = remainingPrimary.minor > 0n;
  }
  if (row !== undefined && positiveAfterWitness) {
    if (!unwitnessed) {
      throw new Error("Inventory policy deficit position currently contains allocatable physical stock.");
    }
    if (!inventoryScopedStockMatches(position, settlementScope, ancestry)) {
      throw new Error("Inventory policy deficit position contains positive stock outside the selected stock scope.");
    }
    // The lot filter may have hidden this row from allocation, but settling its physical stock still requires the expiry override.
    if (!input.allowExpiredLots && row.effectiveUseByEpochMs !== undefined &&
        row.effectiveUseByEpochMs <= input.occurredAtEpochMs) {
      assertPolicyAllocationComplete({ ...allocation, expiredStockWasExcluded: true });
    }
  } else if (unwitnessed && !inventoryScopedStockMatches(position, settlementScope, ancestry)) {
    const { owner, status } = settlementScope;
    if (owner !== undefined && !inventoryStockPositionMatchesNormalizedSelector(position, { itemId: item.itemId, owner })) {
      throw new Error("Inventory policy deficit position is outside the selected owner scope.");
    }
    if (status !== undefined && !inventoryStockPositionMatchesNormalizedSelector(position, { itemId: item.itemId, status })) {
      throw new Error("Inventory policy deficit position is outside the selected status scope.");
    }
    throw new Error("Inventory policy deficit position is outside the selected stock scope.");
  }
  const { itemRevisionId, ...exactFrom } = position;
  return {
    line: {
      from: exactFrom,
      itemRevisionId,
      amount,
    },
    evidence: {
      position,
      amount,
      primary: allocation.shortfall,
    },
  };
}

/** Omit the lot when checking the shortage bucket against the remaining selected stock facts. */
function policyDeficitSettlementSelector(selector: InventoryStockSelector): InventoryStockSelector {
  const { lot: _lot, lotIds: _lotIds, ...settlementScope } = selector;
  return settlementScope;
}

/** Infer a shortage bucket identity only when the selector provides exactly one value. */
function inventorySingleSelectedDeficitIdentity(constraint: InventoryOptionalIdentityConstraint | undefined): string | undefined {
  return constraint?.kind === InventoryOptionalIdentityConstraintKind.Allowed && constraint.valueIds?.length === 1
    ? constraint.valueIds[0] : undefined;
}

/** Identity inputs shared by a trial arrival and a recorded source debit. */
interface PolicyDeficitPositionKeyInput {
  /** The exact bucket supplied by the command, if any. */
  readonly explicit: InventoryStockPositionInput | undefined;
  /** The resolved item, package, and stock scope. */
  readonly selector: InventoryStockSelector;
  /** Item revision frozen for the movement. */
  readonly item: InventoryItemDefinitionRevision;
  /** Exact packaging in the reported amount, if any. */
  readonly packagingRevisionId: string | undefined;
  /** A transfer or scrap remainder must remain unlabelled. */
  readonly unwitnessed: boolean;
}

/** Derive the exact shortage bucket, returning why it cannot be identified for actual recording. */
function policyDeficitPositionKey({
  explicit, selector, item, packagingRevisionId, unwitnessed,
}: PolicyDeficitPositionKeyInput): InventoryStockPositionKey | string {
  if (explicit !== undefined) {
    if (explicit.itemId !== item.itemId) {
      return "Inventory policy deficit position belongs to another item.";
    }
    if (explicit.serialId !== undefined) {
      return "Recorded inventory deficit cannot claim a physical serial.";
    }
    if (explicit.packagingRevisionId !== undefined && explicit.packagingRevisionId !== packagingRevisionId) {
      return "Inventory policy deficit position packaging revision differs from its amount.";
    }
    return {
      ...explicit,
      itemRevisionId: item.revisionId,
      ...(packagingRevisionId === undefined ? {} : { packagingRevisionId }),
    };
  }
  // An exact bucket cannot be inferred from several possible direct placements.
  const placementNodeId = selector.placementNodeIds?.length === 1 ? selector.placementNodeIds[0] : undefined;
  if (placementNodeId === undefined) {
    return "Record policy shortfall needs exactly one selected direct placement or an explicit deficitPosition.";
  }
  const defaultScope = unwitnessed ? selector : undefined;
  const ownerId = inventorySingleSelectedDeficitIdentity(defaultScope?.owner);
  const statusId = inventorySingleSelectedDeficitIdentity(defaultScope?.status);
  const custodianId = inventorySingleSelectedDeficitIdentity(defaultScope?.custodian);
  const dispositionAuthorityId = inventorySingleSelectedDeficitIdentity(defaultScope?.dispositionAuthority);
  /** The default bucket inherits only dimensions with one exact selected value. */
  const qualifiedDimensions: InventoryQualifiedDimension[] = [];
  for (const dimension of defaultScope?.qualifiedDimensions ?? []) {
    if (dimension.kind !== InventoryOptionalIdentityConstraintKind.Allowed || dimension.valueIds?.length !== 1) continue;
    const valueId = dimension.valueIds[0];
    if (valueId !== undefined) qualifiedDimensions.push({ dimensionId: dimension.dimensionId, valueId });
  }
  return {
    itemId: item.itemId,
    itemRevisionId: item.revisionId,
    placementNodeId,
    ...(unwitnessed ? {} : { lotId: INVENTORY_RECORDED_DEFICIT_LOT_ID }),
    ...(packagingRevisionId === undefined ? {} : { packagingRevisionId }),
    ...(ownerId === undefined ? {} : { ownerId }),
    ...(statusId === undefined ? {} : { statusId }),
    ...(custodianId === undefined ? {} : { custodianId }),
    ...(dispositionAuthorityId === undefined ? {} : { dispositionAuthorityId }),
    ...(qualifiedDimensions.length === 0 ? {} : { qualifiedDimensions }),
  };
}

/** Encode one recorded shortfall as immutable JSON-safe event evidence. */
function policyDeficitMetadataValue(
  deficit: InventoryOnceRecordedDeficit
): InventoryMetadataValue {
  return {
    version: inventoryPolicyDeficitMetadataVersion,
    positionIdentity: inventoryStockPositionIdentity(deficit.position),
    amount: policyBatchAmountMetadataValue(deficit.amount),
    primary: policyBatchQuantityMetadataValue(deficit.primary),
  };
}

/** Preserve ambiguity errors while allowing only genuine lack of stock to become deficit. */
function assertPolicyShortfallIsRecordable(
  allocation: InventoryWorkingPolicyAllocationPlan
): void {
  if (allocation.expiredStockWasExcluded) {
    assertPolicyAllocationComplete(allocation);
  }
  if (allocation.allocationConstraintBlockedStock) {
    assertPolicyAllocationComplete(allocation);
  }
  if (allocation.incrementBlockedStock) {
    assertPolicyAllocationComplete(allocation);
  }
}

/** Build one normal multi-line event from native policy output. */
function createPolicyMovementEvent(
  catalog: InventoryCatalogLookup,
  kind: InventoryPolicyMovementKind,
  input: InventoryOncePolicyMovementInput,
  lines: readonly InventoryPolicyAllocationLine[],
  toPlacementNodeId: string | undefined,
  deficit: InventoryPolicyRecordedDeficit | undefined
): InventoryEventDraft {
  const header = inventoryCommandHeaderFromPolicyInput(input);
  if (kind === InventoryPolicyMovementKind.Issue) {
    return createInventoryIssueManyEvent({
      catalog,
      ...header,
      metadata: {
        ...(header.metadata ?? {}),
        ...(deficit === undefined
          ? {}
          : {
              [inventoryPolicyDeficitMetadataKey]: policyDeficitMetadataValue(
                deficit.evidence
              ),
            }),
      },
      lines: [...policyIssueLines({
        lines,
        ...(deficit === undefined ? {} : { deficitPositionIds: new Set([inventoryStockPositionIdentity(deficit.evidence.position)]) }),
      }), ...(deficit === undefined ? [] : [deficit.line])],
    });
  }
  const eventKind = kind === InventoryPolicyMovementKind.Transfer
    ? InventoryEventKind.Transfer
    : InventoryEventKind.Scrap;
  const witnessed = lines.length === 0 ? undefined : createWitnessedPolicyMovement(
    catalog, header, kind, lines, toPlacementNodeId
  );
  if (deficit !== undefined) {
    return createInventoryRecordedMovement({
      catalog,
      header: {
        ...header,
        metadata: {
          ...(header.metadata ?? {}),
          [inventoryPolicyDeficitMetadataKey]: policyDeficitMetadataValue(deficit.evidence),
        },
      },
      kind: eventKind,
      witnessed,
      unknown: [{
        ...deficit.line,
        ...(toPlacementNodeId === undefined ? {} : { toPlacementNodeId }),
      }],
    });
  }
  if (witnessed === undefined) throw new Error("Inventory policy movement has no stock effects.");
  return witnessed;
}

/** Build the witnessed portion with the checked ordinary physical builders. */
function createWitnessedPolicyMovement(
  catalog: InventoryCatalogLookup,
  header: InventoryCommandHeader,
  kind: InventoryPolicyMovementKind,
  lines: readonly InventoryPolicyAllocationLine[],
  toPlacementNodeId: string | undefined
): InventoryEventDraft {
  if (kind === InventoryPolicyMovementKind.Transfer) {
    if (toPlacementNodeId === undefined) {
      throw new Error("Policy transfer lost destination direct placement.");
    }
    return createInventoryTransferManyEvent({
      catalog,
      ...header,
      lines: lines.map(
        /** Apply one destination while keeping the exact witnessed identity and FIFO evidence. */
        (line) => ({ ...policyIssueLine(line), toPlacementNodeId })
      ),
    });
  }
  return createInventoryScrapManyEvent({ catalog, ...header, lines: lines.map(policyIssueLine) });
}

/** Strip allocation-only fields while retaining the normal immutable command header. */
function inventoryCommandHeaderFromPolicyInput(
  input: InventoryCommandHeader
): InventoryCommandHeader {
  return {
    operationId: input.operationId,
    occurredAtEpochMs: input.occurredAtEpochMs,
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
  };
}

/** Witnessed source lines and any identities whose posting also includes an unwitnessed deficit. */
interface PolicyIssueLinesInput {
  /** Exact selected amounts with their independent FIFO/expiry evidence. */
  readonly lines: readonly InventoryPolicyAllocationLine[];
  /** Shared postings whose merged quantity cannot claim allocation evidence for every unit. */
  readonly deficitPositionIds?: ReadonlySet<string>;
}

/** Share single/batch posting metadata rules without attributing FIFO evidence to unwitnessed quantity. */
function policyIssueLines({ lines, deficitPositionIds }: PolicyIssueLinesInput): readonly CreateInventoryIssueManyInput["lines"][number][] {
  if (deficitPositionIds === undefined || deficitPositionIds.size === 0) return lines.map(policyIssueLine);
  return lines.map(
    /** Keep ordinary witness metadata unless a deficit shares this complete position identity. */
    (selected) => {
      const effect = policyIssueLine(selected);
      if (!deficitPositionIds.has(inventoryStockPositionIdentity(selected.position))) return effect;
      const { metadata: _metadata, ...posting } = effect;
      return posting;
    },
  );
}

/** Convert one policy selection to a normal exact issue/scrap/transfer source line. */
function policyIssueLine(
  line: InventoryPolicyAllocationLine
): CreateInventoryIssueManyInput["lines"][number] {
  const { itemRevisionId, ...from } = line.position;
  return {
    from,
    amount: line.amount,
    itemRevisionId,
    metadata: {
      allocationLayerStartedAtEpochMs: line.layerStartedAtEpochMs,
      ...(line.expiresAtEpochMs === undefined
        ? {}
        : { allocationLotExpiresAtEpochMs: line.expiresAtEpochMs }),
    },
  };
}

/** Return the exact destination after changing one configured extra dimension and nothing else. */
function createPositionWithChangedQualifiedDimension(
  input: Omit<InventoryOnceChangeQualifiedDimensionInput, "operationId">
): InventoryStockPositionInput {
  const from = requireStockPositionInput(input.from, "change qualified dimension");
  const dimensions = [...(from.qualifiedDimensions ?? [])];
  let replaced = false;
  for (let index = 0; index < dimensions.length; index += 1) {
    const dimension = dimensions[index];
    if (dimension?.dimensionId !== input.dimensionId) continue;
    if (dimension.valueId === input.toValueId) {
      throw new Error(
        `Qualified dimension '${input.dimensionId}' already has that value.`
      );
    }
    dimensions[index] = {
      dimensionId: input.dimensionId,
      valueId: input.toValueId,
    };
    replaced = true;
    break;
  }
  if (!replaced) {
    dimensions.push({
      dimensionId: input.dimensionId,
      valueId: input.toValueId,
    });
  }
  return {
    ...from,
    qualifiedDimensions: dimensions,
  };
}

/** Return the exact destination after removing one currently present extra dimension. */
function createPositionWithoutQualifiedDimension(
  input: Omit<InventoryOnceClearQualifiedDimensionInput, "operationId">
): InventoryStockPositionInput {
  const from = requireStockPositionInput(input.from, "clear qualified dimension");
  const { qualifiedDimensions, ...withoutQualifiedDimensions } = from;
  const dimensions = qualifiedDimensions ?? [];
  const kept = dimensions.filter(
    /** Keep every configured value except the one this verb explicitly removes. */
    (dimension) => dimension.dimensionId !== input.dimensionId
  );
  if (kept.length === dimensions.length) {
    throw new Error(
      `Stock has no qualified dimension '${input.dimensionId}' to remove.`
    );
  }
  return kept.length === 0
    ? withoutQualifiedDimensions
    : { ...withoutQualifiedDimensions, qualifiedDimensions: kept };
}

/** Require one position-shaped source before a reclassification helper reads its fields. */
function requireStockPositionInput(
  value: InventoryStockPositionInput | null | undefined,
  label: string
): InventoryStockPositionInput {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Inventory ${label} needs a source position.`);
  }
  return value;
}

/** Require a target dimension identity to differ and be non-empty. */
function requireChangedIdentity(
  earlier: string | undefined,
  next: string,
  label: string
): string {
  if (typeof next !== "string" || next.trim().length === 0)
    throw new Error(`New ${label} identity must not be empty.`);
  if (earlier === next) throw new Error(`Stock already has that ${label}.`);
  return next;
}

/** Require one optional position identity to exist before a clear verb removes it. */
function requirePresentIdentity(
  value: string | undefined,
  label: string
): string {
  if (typeof value !== "string" || value.length === 0)
    throw new Error(`Stock has no ${label} to clear.`);
  return value;
}

/** Private event draft by opaque replacement-plan object. */
const replacementEventDrafts = new WeakMap<
  InventoryOnceReplacementPlan,
  InventoryEventDraft | null
>();

/** Either current published definitions for new work or the frozen event retained by one durable operation. */
type InventoryHistoricalCallbackSource =
  | InventoryScopedCatalogContext
  | {
      /** Frozen event retained by a completed operation or either current Applying plan. */
      readonly retained: InventoryCommittedEvent | undefined;
    };

/** Read the one immutable event from its completed or Applying operation owner. */
function inventoryRetainedOperationEvent(operation: InventoryDurableOperation): InventoryCommittedEvent | undefined {
  return operation.event ?? operation.plan?.event ?? operation.segmentedPlan?.event;
}

/** Look for a peer that retained this operation while planning failed, without hiding the original failure. */
async function readConcurrentInventoryOperation(
  storage: InventoryDurableStorage,
  operationId: string,
  planningError: unknown,
): Promise<InventoryDurableOperation | undefined> {
  try {
    return await storage.readOperation(operationId);
  } catch {
    // A failed diagnostic lookup cannot establish a retained winner or replace the planning error.
    throw planningError;
  }
}

/** Capture callback intent before mutable planning; a racing retained publication remains authoritative for retry. */
async function prepareInventoryHistoricalCallback<T>(
  internals: InventoryOnceInternals,
  operationId: string,
  build: (source: InventoryHistoricalCallbackSource) => Promise<T>,
): Promise<T> {
  const retained = await internals.storage.readOperation(operationId);
  if (retained !== undefined) return build({ retained: inventoryRetainedOperationEvent(retained) });
  try {
    const context = await captureInventoryHistoricalContext(internals);
    return await build(context);
  } catch (error) {
    const concurrent = await readConcurrentInventoryOperation(internals.storage, operationId, error);
    if (concurrent !== undefined) return build({ retained: inventoryRetainedOperationEvent(concurrent) });
    throw error;
  }
}

/** Authored typed-command identity retained privately alongside each opaque replacement plan. */
const replacementPlanIntents = new WeakMap<InventoryOnceReplacementPlan, string>();

/** Definitions and the typed constructor that selected one fresh opaque plan's stock revisions. */
interface InventoryReplacementPlanRevisionSelection {
  /** The same keyed lookup serves every selected declaration in a bundle. */
  readonly source: InventoryScopedCatalogContext;
  /** Exact owner and revision keys required before the normal event constructor runs. */
  readonly keys: readonly InventoryCatalogKey[];
  /** Pure library constructor independent of the application callback. */
  readonly build: (catalog: InventoryCatalogLookup) => InventoryEventDraft | undefined;
}

/** Keep declaration ownership private to the genuine opaque candidate. */
const replacementPlanRevisionSelections = new WeakMap<InventoryOnceReplacementPlan, InventoryReplacementPlanRevisionSelection>();

/** Resolve only the chosen candidate, before exposing its outputs to a later assertion. */
async function resolveInventoryReplacement(
  internals: InventoryOnceInternals,
  plan: InventoryOnceReplacementPlan,
): Promise<InventoryOnceReplacementPlan> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const selected = replacementPlanRevisionSelections.get(plan);
    if (!selected) return plan;
    try {
      const catalog = await selected.source.catalogForKeys(selected.keys);
      replacementEventDrafts.set(plan, selected.build(catalog) ?? null);
      return plan;
    } catch (error) {
      // A catalogue being published can expose its active pointer before the definition it names.
      const source = await readAfterInventoryFailure(error, /** Capture the catalogue published since. */
        () => captureInventoryHistoricalContext(internals));
      if (source.head.catalogRoot === selected.source.head.catalogRoot) throw error;
      replacementPlanRevisionSelections.set(plan, { ...selected, source });
    }
  }
  throw new Error("Historical command could not read its definitions from one published catalogue after 8 attempts.");
}

/** Keep the selected definitions available when a racing publisher changes the catalogue root. */
function inventoryReplacementCatalogDependencies(plans: readonly InventoryOnceReplacementPlan[]) {
  const catalogKeys: InventoryCatalogKey[] = [];
  let authored: InventoryScopedCatalogContext | undefined;
  for (const plan of plans) {
    const selected = replacementPlanRevisionSelections.get(plan);
    if (!selected) continue;
    authored ??= selected.source;
    catalogKeys.push(...selected.keys);
  }
  return { catalogKeys, ...(authored ? { authored } : {}) };
}

/** Reject changed default choices before publication while preserving explicit and exact-package authority. */
function assertReplacementPlanRevisionSelectionCurrent(
  plan: InventoryOnceReplacementPlan,
  catalog: InventoryCatalogLookup,
): void {
  const selected = replacementPlanRevisionSelections.get(plan);
  if (selected === undefined || selected.source.catalog === catalog) return;
  /** Retained definitions are immutable; rebuilding only this declaration resolves any actual active defaults. */
  const current = selected.build(catalog)?.stockEffects ?? [];
  const captured = readReplacementEventDraft(plan)?.stockEffects ?? [];
  if (current.length !== captured.length || captured.some(
    /** Exact item identities selected by explicit revisions or packages stay unchanged after activation. */
    (effect, index) => effect.itemRevisionId !== current[index]?.itemRevisionId,
  )) {
    throw new Error("Historical command active item revision changed after its callback was captured.");
  }
}

/** New commands use published definitions; retries need only their genuine retained event draft. */
type InventoryReplacementPlanSource = InventoryScopedCatalogContext | {
  /** Frozen replacement/assertion event, absent only for an omit or a changed assertion identity. */
  readonly retained: InventoryEventDraft | undefined;
};

/** Freeze the documented event header while the synthetic operation identity remains owned by the plan. */
function inventoryReplacementHeaderIntent(header: Omit<InventoryCommandHeader, "operationId">): InventoryIntentFingerprintValue {
  return [
    header.occurredAtEpochMs, header.actorId ?? null, header.sourcePartyId ?? null,
    header.destinationPartyId ?? null, header.sourceReference ?? null, header.reason ?? null,
    inventoryMetadataFingerprint(header.metadata),
  ];
}

/** Project one authored source movement while retaining measured defaults and equivalent exact-package ownership. */
function inventoryReplacementSourceIntent(input: Omit<InventoryOnceDimensionChangeInput, "operationId">, itemRevisionIntent: string | null): InventoryIntentFingerprintValue {
  return [
    inventoryReplacementHeaderIntent(input), inventoryAmountPositionFingerprint(input.from, input.amount),
    inventoryParsedAmountIntent(input.amount), itemRevisionIntent,
  ];
}

/** Freeze intake meaning with normalized exact-package ownership and unchanged measured-revision defaults. */
function inventoryReplacementIntakeIntent(input: InventoryOnceOpeningReplacementInput, itemRevisionIntent: string | null): InventoryIntentFingerprintValue {
  return [
    inventoryReplacementHeaderIntent(input), inventoryAmountPositionFingerprint(input.to, input.amount),
    inventoryParsedAmountIntent(input.amount), itemRevisionIntent,
    inventoryLotMetadataIntent(input.lot), inventoryPlacementNodeMetadataIntent(input.placementNode),
  ];
}

/** Preserve the explicitly requested node role while leaving its derived embodiment to the event constructor. */
function inventoryReplacementIndividualizedNodeIntent(node: InventoryOnceIndividualizeInput["asPlacementNode"]): InventoryIntentFingerprintValue {
  return node === undefined ? null : [
    node.nodeId ?? null, node.category ?? null, node.acceptsPlacement ?? null,
    inventoryMetadataFingerprint(node.identifiers), node.openedAtEpochMs ?? null,
    node.useByEpochMs ?? null, inventoryMetadataFingerprint(node.metadata),
  ];
}

/** Retain each ordered transformation line with its normalized exact-package owner and authored metadata. */
function inventoryReplacementTransformationLineIntent(line: InventoryTransformationLine, itemRevisionIntent: string | null): InventoryIntentFingerprintValue {
  return [
    inventoryAmountPositionFingerprint(line.position, line.amount), inventoryParsedAmountIntent(line.amount),
    itemRevisionIntent,
    line.traceabilityNode === undefined ? null : inventoryTraceabilityNodeIdentity(line.traceabilityNode),
    inventoryLotMetadataIntent(line.lot), inventoryPlacementNodeMetadataIntent(line.placementNode),
    inventoryMetadataFingerprint(line.metadata),
  ];
}

/** Preserve authored constraint kind, allowed-value order and optional absence without defaulting the selector. */
function inventoryReplacementOptionalConstraintIntent(constraint: InventoryOptionalIdentityConstraint | undefined): InventoryIntentFingerprintValue {
  return constraint === undefined ? null : [constraint.kind, constraint.valueIds ?? null];
}

/** Project the reviewed selector's declared fields while preserving optional defaults and authored array order. */
function inventoryReplacementSelectorIntent(selector: InventoryStockSelector | undefined): InventoryIntentFingerprintValue {
  return selector === undefined ? null : [
    selector.itemId, selector.itemRevisionIds ?? null,
    inventoryReplacementOptionalConstraintIntent(selector.placement), selector.placementNodeIds ?? null,
    inventoryReplacementOptionalConstraintIntent(selector.whereabouts), selector.whereaboutsIds ?? null,
    selector.whereaboutsStates ?? null, selector.withinPlacementNodeIds ?? null,
    inventoryReplacementOptionalConstraintIntent(selector.lot), selector.lotIds ?? null,
    inventoryReplacementOptionalConstraintIntent(selector.serial), selector.serialIds ?? null,
    inventoryReplacementOptionalConstraintIntent(selector.packagingRevision), selector.packagingRevisionIds ?? null,
    inventoryReplacementOptionalConstraintIntent(selector.status), selector.statusIds ?? null,
    inventoryReplacementOptionalConstraintIntent(selector.owner), selector.ownerIds ?? null,
    inventoryReplacementOptionalConstraintIntent(selector.custodian), selector.custodianIds ?? null,
    inventoryReplacementOptionalConstraintIntent(selector.dispositionAuthority), selector.dispositionAuthorityIds ?? null,
    selector.qualifiedDimensions === undefined ? null : selector.qualifiedDimensions.map(
      /** Keep an omitted constraint kind distinct from its explicitly authored default. */
      (constraint) => [constraint.dimensionId, constraint.kind ?? null, constraint.valueIds ?? null],
    ),
  ];
}

/** Freeze all documented approval fields without rebuilding the transition against a newer catalogue or world. */
function inventoryReplacementTransitionPlanIntent(plan: InventoryRevisionTransitionPlan): InventoryIntentFingerprintValue {
  /** The authored request and captured approval evidence remain separate parts of the same reviewed plan. */
  const { request, evidence } = plan;
  return [
    plan.worldRevision,
    [request.itemId, request.fromRevisionId, request.toRevisionId,
      [request.conversion.sourceAmount, request.conversion.targetAmount],
      inventoryReplacementSelectorIntent(request.selector)],
    [evidence.itemId, evidence.fromRevisionId, evidence.toRevisionId,
      [evidence.sourceUnit.amountMinor, evidence.sourceUnit.decimals, evidence.sourceUnit.unit],
      [evidence.targetUnit.amountMinor, evidence.targetUnit.decimals, evidence.targetUnit.unit],
      evidence.expectedWorldRevision, evidence.selectorIdentity],
    plan.lines.map(
      /** Keep every ordered exact source position and both complete measurement vectors. */
      (line) => [inventoryStockPositionIdentity(line.from),
        inventoryMeasurementsFingerprint(line.sourceMeasurements), inventoryMeasurementsFingerprint(line.targetMeasurements)],
    ),
    plan.blockers.map(
      /** Preserve documented blocker details rather than narrowing approval identity to its applicable flag. */
      (blocker) => [blocker.code, blocker.message,
        blocker.position === undefined ? null : inventoryStockPositionIdentity(blocker.position)],
    ),
    plan.applicable,
  ];
}

/** Preserve exact decimal parsing and independent-axis normalization without resolving an active revision. */
function inventoryParsedAmountIntent(amount: InventoryAmount): string {
  const normalized = normalizeFacadeAmount(amount);
  const independent = normalized.independent.map(
    /** Parse each authored decimal with the same exact quantity owner as event construction. */
    (measured) => {
      const parsed = parseQuantity(measured.value, measured.unit);
      return { axisId: measured.axisId, value: quantityToDecimalString(parsed), unit: parsed.unit };
    },
  );
  if (normalized.kind === InventoryAmountKind.Package) {
    return inventoryAmountFingerprint({ ...normalized, independent });
  }
  const primary = parseQuantity(normalized.primaryValue, normalized.primaryUnit);
  return inventoryAmountFingerprint({
    ...normalized, primaryValue: quantityToDecimalString(primary), primaryUnit: primary.unit, independent,
  });
}

/** Normalize optional pack/unpack observations by exact parsed quantity and axis identity. */
function inventoryReplacementIndependentIntent(
  independent: InventoryAmount["independent"] | undefined,
): string {
  const ordered = [...(independent ?? [])];
  ordered.sort(compareIndependentAmountAxis);
  return inventoryIntentFingerprint(ordered.map(
    /** Observation order and equivalent decimal spelling do not change the package measurement. */
    (measured) => {
      const parsed = parseQuantity(measured.value, measured.unit);
      return [measured.axisId, parsed.amountMinor, parsed.decimals, parsed.unit];
    },
  ));
}

/** Read authored declaration identity from a genuine opaque plan, independent of resolved active revisions. */
function readReplacementAuthoredIntent(plan: InventoryOnceReplacementPlan): string {
  const intent = replacementPlanIntents.get(plan);
  if (intent === undefined) throw new Error("Correction replacement plan was not created by InventoryOnce.");
  return intent;
}

/** Opaque replacement-plan implementation; users can inspect kind but not journal/effect fields. */
class InventoryOnceReplacementPlanImplementation
  implements InventoryOnceReplacementPlan
{
  /** Human-readable event kind or omit marker. */
  readonly kind: InventoryEventKind | "omit";

  /** Freeze one authored plan and its normal event draft or explicit omit marker privately. */
  constructor(kind: InventoryEventKind | "omit", intent: string, draft?: InventoryEventDraft) {
    this.kind = kind;
    replacementEventDrafts.set(this, draft ?? null);
    replacementPlanIntents.set(this, intent);
  }
}

/** Read an opaque replacement or reject a plan forged outside this module. */
function readReplacementEventDraft(
  plan: InventoryOnceReplacementPlan
): InventoryEventDraft | undefined {
  if (!replacementEventDrafts.has(plan)) {
    throw new Error(
      "Correction replacement plan was not created by InventoryOnce."
    );
  }
  const draft = replacementEventDrafts.get(plan);
  return draft ?? undefined;
}

/** Private correction-planner implementation backed by the same normal event constructors. */
class InventoryOnceReplacementPlansImplementation
  implements InventoryOnceReplacementPlans
{
  /** Current published catalogue for new work, or the original frozen draft for replay. */
  private readonly source: InventoryReplacementPlanSource;
  /** Frozen package owners are indexed only when an explicit retry assertion needs them. */
  private retainedPackagePositions: ReadonlyMap<string, InventoryStockPositionKey> | undefined;
  /** Ordered inputOf/outputOf references used while authoring this assertion. */
  private readonly references: InventoryIntentFingerprintValue[] = [];
  /** Synthetic stable operation identity used only inside the replacement assertion. */
  private readonly operationId: string;
  /** Distinct whereabouts cohort override isolating historical repairs from ordinary commands. */
  private readonly whereaboutsId: string | undefined;

  /** Bind replacement plans to current definitions or a retained event and one stable operation identity. */
  constructor(
    source: InventoryReplacementPlanSource,
    operationId: string,
    whereaboutsId?: string
  ) {
    this.source = source;
    this.operationId = operationId;
    this.whereaboutsId = whereaboutsId;
  }

  /** Retain authored graph edges even when different references resolve to the same physical position. */
  protected rememberReference(direction: string, assertionId: string, index: number): void {
    this.references.push([direction, assertionId, index]);
  }

  /** Exact packages already name their owner; measured declarations retain their active/default distinction. */
  private itemRevisionIntent(amount: InventoryAmount, itemRevisionId: string | undefined): string | null {
    if (amount.kind !== InventoryAmountKind.Package) return itemRevisionId ?? null;
    if (itemRevisionId !== undefined && "retained" in this.source) {
      this.retainedPackagePositions ??= inventoryRetainedPackagePositions(this.source.retained);
      if (this.retainedPackagePositions.get(amount.packagingRevisionId)?.itemRevisionId !== itemRevisionId) {
        // Only the returned candidate owns retry intent; preserve a mismatch so its normal fingerprint check rejects it.
        return itemRevisionId;
      }
    }
    // Fresh constructors validate explicit owners against definitions; retained plans use only their frozen evidence.
    return null;
  }

  /** Capture typed intent once; only new work invokes the existing semantic event constructor. */
  private createPlan(
    method: string,
    kind: InventoryEventKind | "omit",
    declaration: InventoryIntentFingerprintValue,
    build: (catalog: InventoryCatalogLookup) => InventoryEventDraft | undefined,
    keys: readonly InventoryCatalogKey[] = [],
  ): InventoryOnceReplacementPlan {
    const intent = inventoryIntentFingerprint([
      "replacement-authored-v1", this.operationId, method,
      declaration, this.references,
    ]);
    if ("retained" in this.source) {
      return new InventoryOnceReplacementPlanImplementation(kind, intent, this.source.retained);
    }
    const plan = new InventoryOnceReplacementPlanImplementation(kind, intent);
    replacementPlanRevisionSelections.set(plan, { source: this.source, keys, build });
    return plan;
  }

  /** Plan an append-only correction that removes the retained root from current truth. */
  omit(): InventoryOnceReplacementPlan {
    return this.createPlan("omit", "omit", null, /** Omission has no replacement event. */ () => undefined);
  }

  /** Plan a replacement opening assertion for one retained migration/adoption event. */
  opening(
    input: InventoryOnceOpeningReplacementInput
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "opening", InventoryEventKind.Opening, inventoryReplacementIntakeIntent(input, this.itemRevisionIntent(input.amount, input.itemRevisionId)),
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryOpeningEvent({
        ...input,
        catalog,
        operationId: this.operationId,
      }),
      inventoryPhysicalCatalogKeys([{ ...input, position: input.to }]),
    );
  }

  /** Plan a replacement receipt assertion. */
  receive(
    input: Omit<InventoryOnceReceiveInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "receive", InventoryEventKind.Receipt, inventoryReplacementIntakeIntent(input, this.itemRevisionIntent(input.amount, input.itemRevisionId)),
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryReceiptEvent({
        ...input,
        catalog,
        operationId: this.operationId,
      }),
      inventoryPhysicalCatalogKeys([{ ...input, position: input.to }]),
    );
  }

  /** Plan a replacement issue assertion. */
  issue(
    input: Omit<InventoryOnceIssueInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "issue", InventoryEventKind.Issue, inventoryReplacementSourceIntent(input, this.itemRevisionIntent(input.amount, input.itemRevisionId)),
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryIssueEvent({
        ...input,
        catalog,
        operationId: this.operationId,
      }),
      inventoryPhysicalCatalogKeys([{ ...input, position: input.from }]),
    );
  }

  /** Plan a replacement direct-placement transfer assertion. */
  transfer(
    input: Omit<InventoryOnceTransferInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "transfer", InventoryEventKind.Transfer, [
        inventoryReplacementSourceIntent(input, this.itemRevisionIntent(input.amount, input.itemRevisionId)),
        /** Match the existing transfer builder's trimmed destination identity. */
        input.toPlacementNodeId.trim(),
      ],
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryTransferEvent({
        ...input,
        catalog,
        operationId: this.operationId,
      }),
      inventoryPhysicalCatalogKeys([{ ...input, position: input.from }]),
    );
  }

  /** Plan a replacement intentional detach without issuing stock. */
  detach(
    input: Omit<InventoryOnceDetachInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "detach", InventoryEventKind.Reclassification, inventoryReplacementSourceIntent(input, this.itemRevisionIntent(input.amount, input.itemRevisionId)),
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryDetachEvent({
        ...input,
        catalog,
        operationId: this.operationId,
        ...(this.whereaboutsId === undefined
          ? {}
          : { [historicalWhereaboutsId]: this.whereaboutsId }),
      }),
      inventoryPhysicalCatalogKeys([{ ...input, position: input.from }]),
    );
  }

  /** Plan a replacement placement/recovery of detached or missing stock. */
  place(
    input: Omit<InventoryOncePlaceInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "place", InventoryEventKind.Reclassification, [
        inventoryReplacementSourceIntent(input, this.itemRevisionIntent(input.amount, input.itemRevisionId)),
        /** Match the existing place builder's trimmed destination identity. */
        input.into.trim(),
      ],
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryPlaceEvent({
        ...input,
        catalog,
        operationId: this.operationId,
      }),
      inventoryPhysicalCatalogKeys([{ ...input, position: input.from }]),
    );
  }

  /** Plan a replacement missing-stock classification. */
  markMissing(
    input: Omit<InventoryOnceMarkMissingInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "markMissing", InventoryEventKind.Reclassification, inventoryReplacementSourceIntent(input, this.itemRevisionIntent(input.amount, input.itemRevisionId)),
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryMarkMissingEvent({
        ...input,
        catalog,
        operationId: this.operationId,
        ...(this.whereaboutsId === undefined
          ? {}
          : { [historicalWhereaboutsId]: this.whereaboutsId }),
      }),
      inventoryPhysicalCatalogKeys([{ ...input, position: input.from }]),
    );
  }

  /** Plan a replacement status-only reclassification. */
  changeStatus(
    input: Omit<InventoryOnceChangeStatusInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.reclassification(input, {
      ...input.from,
      statusId: requireChangedIdentity(
        input.from.statusId,
        input.toStatusId,
        "status"
      ),
    });
  }

  /** Plan a replacement that removes stock status only. */
  clearStatus(
    input: Omit<InventoryOnceClearStatusInput, "operationId">
  ): InventoryOnceReplacementPlan {
    const { statusId, ...withoutStatus } = input.from;
    requirePresentIdentity(statusId, "status");
    return this.reclassification(input, withoutStatus);
  }

  /** Plan a replacement owner-only reclassification. */
  changeOwner(
    input: Omit<InventoryOnceChangeOwnerInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.reclassification(input, {
      ...input.from,
      ownerId: requireChangedIdentity(
        input.from.ownerId,
        input.toOwnerId,
        "owner"
      ),
    });
  }

  /** Plan a replacement that removes legal/economic owner only. */
  clearOwner(
    input: Omit<InventoryOnceClearOwnerInput, "operationId">
  ): InventoryOnceReplacementPlan {
    const { ownerId, ...withoutOwner } = input.from;
    requirePresentIdentity(ownerId, "owner");
    return this.reclassification(input, withoutOwner);
  }

  /** Plan a replacement custodian-only reclassification. */
  changeCustodian(
    input: Omit<InventoryOnceChangeCustodianInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.reclassification(input, {
      ...input.from,
      custodianId: requireChangedIdentity(
        input.from.custodianId,
        input.toCustodianId,
        "custodian"
      ),
    });
  }

  /** Plan a replacement that removes custodian/possessor only. */
  clearCustodian(
    input: Omit<InventoryOnceClearCustodianInput, "operationId">
  ): InventoryOnceReplacementPlan {
    const { custodianId, ...withoutCustodian } = input.from;
    requirePresentIdentity(custodianId, "custodian");
    return this.reclassification(input, withoutCustodian);
  }

  /** Plan a replacement disposition-authority-only reclassification. */
  changeDispositionAuthority(
    input: Omit<InventoryOnceChangeDispositionAuthorityInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.reclassification(input, {
      ...input.from,
      dispositionAuthorityId: requireChangedIdentity(
        input.from.dispositionAuthorityId,
        input.toDispositionAuthorityId,
        "disposition authority"
      ),
    });
  }

  /** Plan a replacement that removes disposition authority only. */
  clearDispositionAuthority(
    input: Omit<InventoryOnceClearDispositionAuthorityInput, "operationId">
  ): InventoryOnceReplacementPlan {
    const { dispositionAuthorityId, ...withoutAuthority } = input.from;
    requirePresentIdentity(dispositionAuthorityId, "disposition authority");
    return this.reclassification(input, withoutAuthority);
  }

  /** Plan a replacement item-defined qualified-dimension reclassification. */
  changeQualifiedDimension(
    input: Omit<InventoryOnceChangeQualifiedDimensionInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.reclassification(
      input,
      createPositionWithChangedQualifiedDimension(input)
    );
  }

  /** Plan a replacement that removes one configured extra dimension. */
  clearQualifiedDimension(
    input: Omit<InventoryOnceClearQualifiedDimensionInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.reclassification(
      input,
      createPositionWithoutQualifiedDimension(input)
    );
  }

  /** Plan a replacement that gives one fungible unit a new serial/embodied-node identity. */
  individualize(
    input: Omit<InventoryOnceIndividualizeInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "individualize", InventoryEventKind.Reclassification, [
        inventoryReplacementSourceIntent(input, this.itemRevisionIntent(input.amount, input.itemRevisionId)), input.serialId, inventoryReplacementIndividualizedNodeIntent(input.asPlacementNode),
      ],
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryIndividualizeEvent({
        ...input,
        catalog,
        operationId: this.operationId,
      }),
      inventoryCatalogKeysForStockLines([{ ...input, position: input.from, requiresActiveItem: !!input.asPlacementNode }]),
    );
  }

  /** Plan a replacement that merges one exact serial back into fungible stock. */
  deindividualize(
    input: Omit<InventoryOnceDeindividualizeInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "deindividualize", InventoryEventKind.Reclassification, inventoryReplacementSourceIntent(input, this.itemRevisionIntent(input.amount, input.itemRevisionId)),
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryDeindividualizeEvent({
        ...input,
        catalog,
        operationId: this.operationId,
      }),
      inventoryPhysicalCatalogKeys([{ ...input, position: input.from }]),
    );
  }

  /** Plan a replacement atomic conserved split/merge/reclassification. */
  reclassifyMany(
    input: Omit<InventoryOnceReclassifyManyInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "reclassifyMany", InventoryEventKind.Reclassification, [
        inventoryReplacementHeaderIntent(input),
        input.consume.map(
          /** Preserve each authored source line, its optional revision and its own metadata in order. */
          (line) => [inventoryAmountPositionFingerprint(line.from, line.amount), inventoryParsedAmountIntent(line.amount),
            this.itemRevisionIntent(line.amount, line.itemRevisionId), inventoryMetadataFingerprint(line.metadata)],
        ),
        input.produce.map(
          /** Preserve each ordered destination declaration and its optional lot, node and line metadata. */
          (line) => [inventoryAmountPositionFingerprint(line.to, line.amount), inventoryParsedAmountIntent(line.amount),
            this.itemRevisionIntent(line.amount, line.itemRevisionId), inventoryLotMetadataIntent(line.lot),
            inventoryPlacementNodeMetadataIntent(line.placementNode), inventoryMetadataFingerprint(line.metadata)],
        ),
      ],
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryReclassificationManyEvent({
        ...input,
        catalog,
        operationId: this.operationId,
      }),
      inventoryPhysicalCatalogKeys([
        ...input.consume.map(/** Bind consumed positions. */ line => ({ ...line, position: line.from })),
        ...input.produce.map(/** Bind produced positions. */ line => ({ ...line, position: line.to })),
      ]),
    );
  }

  /** Replace one recorded accounting conversion, retaining source-revision audit identity. */
  revisionTransition(
    input: Omit<InventoryOnceTransitionRevisionInput, "operationId">
  ): InventoryOnceReplacementPlan {
    if (!input.plan.applicable) {
      throw new Error("Revision-transition preview is blocked; resolve its reported dependencies first.");
    }
    return this.createPlan(
      "revisionTransition", InventoryEventKind.RevisionTransition, [
        inventoryReplacementHeaderIntent(input), inventoryReplacementTransitionPlanIntent(input.plan),
      ],
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => {
        assertInventoryRevisionTransitionPlanIntent(input.plan, catalog);
        return createInventoryRevisionTransitionEvent({
          ...input,
          catalog,
          operationId: this.operationId,
          transition: input.plan.evidence,
          lines: input.plan.lines,
        });
      },
      [...inventoryRevisionTransitionCatalogKeys(input.plan.request),
        ...inventoryCatalogKeysForStockLines(input.plan.lines.map(
          /** Use approved package and item identities. */
          line => ({ position: line.from, itemRevisionId: line.from.itemRevisionId })
        ))],
    );
  }

  /** Plan a replacement pack assertion. */
  pack(
    input: Omit<InventoryOncePackInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "pack", InventoryEventKind.Pack, [
        inventoryReplacementHeaderIntent(input), policyDeficitPositionFingerprint(input.from),
        input.packagingRevisionId, input.packageCount, inventoryReplacementIndependentIntent(input.independent),
      ],
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryPackEvent({
        ...input,
        catalog,
        operationId: this.operationId,
      }),
      inventoryCatalogKeysForStockLines([{ position: input.from, amount: packageAmount(input.packageCount, input.packagingRevisionId, input.independent) }]),
    );
  }

  /** Plan a replacement unpack assertion. */
  unpack(
    input: Omit<InventoryOnceUnpackInput, "operationId">
  ): InventoryOnceReplacementPlan {
    /** Authored omission and the same explicit placement have one physical meaning. */
    const destination = inventoryUnpackDestination(input);
    return this.createPlan(
      "unpack", InventoryEventKind.Unpack, [
        inventoryReplacementHeaderIntent(input), policyDeficitPositionFingerprint(input.from),
        input.packageCount, inventoryReplacementIndependentIntent(input.independent),
        destination ?? null, inventoryPlacementNodeMetadataIntent(input.placementNode),
      ],
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryUnpackEvent({
        ...input,
        catalog,
        operationId: this.operationId,
      }),
      inventoryPhysicalCatalogKeys([{ ...input, position: input.from }]),
    );
  }

  /** Plan a replacement transformation assertion. */
  transform(
    input: Omit<InventoryOnceTransformationInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "transform", InventoryEventKind.Transformation, [
        inventoryReplacementHeaderIntent(input),
        input.consume.map(
          /** Keep each exact package owner equivalent while preserving measured revision selection. */
          (line) => inventoryReplacementTransformationLineIntent(line, this.itemRevisionIntent(line.amount, line.itemRevisionId)),
        ),
        input.produce.map(
          /** The output package fixes its owner under the same retained-event authority. */
          (line) => inventoryReplacementTransformationLineIntent(line, this.itemRevisionIntent(line.amount, line.itemRevisionId)),
        ),
      ],
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryTransformationEvent({
        ...input,
        catalog,
        operationId: this.operationId,
      }),
      inventoryPhysicalCatalogKeys([...input.consume, ...input.produce]),
    );
  }

  /** Plan a replacement scrap assertion. */
  scrap(
    input: Omit<InventoryOnceScrapInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "scrap", InventoryEventKind.Scrap, inventoryReplacementSourceIntent(input, this.itemRevisionIntent(input.amount, input.itemRevisionId)),
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryScrapEvent({
        ...input,
        catalog,
        operationId: this.operationId,
      }),
      inventoryPhysicalCatalogKeys([{ ...input, position: input.from }]),
    );
  }

  /** Plan a replacement standalone placement-node metadata assertion. */
  placementNodeMetadata(
    input: Omit<InventoryOnceDefinePlacementNodeInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "placementNodeMetadata", InventoryEventKind.PlacementNodeMetadata, [
        inventoryReplacementHeaderIntent(input), input.nodeId, inventoryPlacementNodeMetadataIntent(input.placementNode),
      ],
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryPlacementNodeMetadataEvent({
        ...input,
        catalog,
        operationId: this.operationId,
      }),
      input.placementNode.embodiedBy ? [{ kind: InventoryCatalogRecordKind.ActiveItem, id: input.placementNode.embodiedBy.itemId }] : [],
    );
  }

  /** Plan a replacement standalone lot-metadata assertion. */
  lotMetadata(
    input: Omit<InventoryOnceDefineLotInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "lotMetadata", InventoryEventKind.LotMetadata, [
        inventoryReplacementHeaderIntent(input), input.itemId, input.lotId, inventoryLotMetadataIntent(input.lot),
      ],
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryLotMetadataEvent({
        ...input,
        catalog,
        operationId: this.operationId,
      }),
      [{ kind: InventoryCatalogRecordKind.ActiveItem, id: input.itemId }],
    );
  }

  /** Plan a replacement count discrepancy without asking callers to construct signed effects. */
  countAdjustment(
    input: InventoryOnceCountAdjustmentReplacementInput
  ): InventoryOnceReplacementPlan {
    const stockEffects: InventoryStockEffect[] = [];
    for (const line of input.lines) {
      const measurementsDelta = subtractInventoryMeasurements(
        line.observed,
        line.expectedAtObservation
      );
      if (inventoryMeasurementsAreZero(measurementsDelta)) continue;
      stockEffects.push({
        itemRevisionId: line.position.itemRevisionId,
        position: line.position,
        measurementsDelta,
        metadata: {
          expectedAtObservation: inventoryMeasurementsFingerprint(
            line.expectedAtObservation
          ),
          observed: inventoryMeasurementsFingerprint(line.observed),
        },
      });
    }
    return this.createPlan(
      "countAdjustment", InventoryEventKind.CountAdjustment, [
        inventoryReplacementHeaderIntent(input),
        input.lines.map(
          /** Freeze only declared exact positions and normalized expected/observed measurement vectors in order. */
          (line) => [inventoryStockPositionIdentity(line.position),
            inventoryMeasurementsFingerprint(inventoryMeasurementVector(line.expectedAtObservation.primary, line.expectedAtObservation.independent)),
            inventoryMeasurementsFingerprint(inventoryMeasurementVector(line.observed.primary, line.observed.independent))],
        ),
      ],
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => defineInventoryEvent({
        catalog,
        event: {
          eventId: inventoryEventIdForOperation(this.operationId),
          operationId: this.operationId,
          kind: InventoryEventKind.CountAdjustment,
          occurredAtEpochMs: input.occurredAtEpochMs,
          stockEffects,
          traceabilityChanges: [],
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
        },
      }),
      inventoryCatalogKeysForStockLines(stockEffects.map(
        /** Delta rows name exact retained revisions. */
        effect => ({ position: effect.position, itemRevisionId: effect.itemRevisionId })
      )),
    );
  }

  /** Plan one exact replacement direct-parent transition. */
  placement(
    input: Omit<CreateInventoryPlacementInput, "catalog" | "operationId">
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "placement", InventoryEventKind.Placement, [
        inventoryReplacementHeaderIntent(input), input.nodeId,
        input.fromParentNodeId ?? null, input.toParentNodeId ?? null,
        inventoryPlacementNodeMetadataIntent(input.node), inventoryPlacementNodeMetadataIntent(input.parent),
      ],
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryPlacementEvent({
        ...input,
        catalog,
        operationId: this.operationId,
      }),
      [input.node, input.parent].flatMap(
        /** Resolve both ends of an embodied placement edge. */
        node => node?.embodiedBy ? [{ kind: InventoryCatalogRecordKind.ActiveItem, id: node.embodiedBy.itemId }] : []
      ),
    );
  }

  /** Plan a replacement association add. */
  associate(
    input: Omit<InventoryOnceRelationInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.relation(
      input,
      InventoryTraceabilityRelationAction.Add,
      InventoryTraceabilityRelationKind.Association
    );
  }

  /** Plan a replacement association removal. */
  disassociate(
    input: Omit<InventoryOnceRelationInput, "operationId">
  ): InventoryOnceReplacementPlan {
    return this.relation(
      input,
      InventoryTraceabilityRelationAction.Remove,
      InventoryTraceabilityRelationKind.Association
    );
  }

  /** Create one opaque replacement from the same exact reclassification builder as normal stock verbs. */
  private reclassification(
    input: Omit<InventoryOnceDimensionChangeInput, "operationId">,
    to: InventoryStockPositionInput
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "reclassification", InventoryEventKind.Reclassification, [
        inventoryReplacementSourceIntent(input, this.itemRevisionIntent(input.amount, input.itemRevisionId)), inventoryAmountPositionFingerprint(to, input.amount),
      ],
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryReclassificationEvent({
        ...input,
        to,
        catalog,
        operationId: this.operationId,
      }),
      inventoryPhysicalCatalogKeys([{ ...input, position: input.from }]),
    );
  }

  /** Create one opaque replacement traceability assertion from a normal public relation verb. */
  private relation(
    input: Omit<InventoryOnceRelationInput, "operationId">,
    action: InventoryTraceabilityRelationAction,
    kind: InventoryTraceabilityRelationKind
  ): InventoryOnceReplacementPlan {
    return this.createPlan(
      "relation", InventoryEventKind.Traceability, [
        inventoryReplacementHeaderIntent(input),
        inventoryTraceabilityNodeIdentity(input.from), inventoryTraceabilityNodeIdentity(input.to), action, kind,
      ],
      /** New work retains the existing semantic event constructor and catalogue validation. */
      (catalog) => createInventoryTraceabilityEvent({
        ...input,
        catalog,
        operationId: this.operationId,
        changes: [{ action, kind, from: input.from, to: input.to }],
      })
    );
  }
}

/** Historical assertion planner that safely exposes prior assertion positions. */
class InventoryOnceHistoricalAssertionPlansImplementation
  extends InventoryOnceReplacementPlansImplementation
  implements InventoryOnceHistoricalAssertionPlans
{
  /** Earlier assertions in this same ordered atomic bundle. */
  private readonly earlierAssertions: ReadonlyMap<string, InventoryEventDraft>;

  /** Bind ordinary verbs and stable prior-output references to one assertion. */
  constructor(
    source: InventoryReplacementPlanSource,
    operationId: string,
    earlierAssertions: ReadonlyMap<string, InventoryEventDraft>,
    whereaboutsId: string
  ) {
    super(source, operationId, whereaboutsId);
    this.earlierAssertions = earlierAssertions;
  }

  /** Read one prior assertion's exact negative-effect position. */
  inputOf(assertionId: string, index = 0): InventoryStockPositionInput {
    return this.positionOf(assertionId, index, -1, "input");
  }

  /** Read one prior assertion's exact positive-effect position. */
  outputOf(assertionId: string, index = 0): InventoryStockPositionInput {
    return this.positionOf(assertionId, index, 1, "output");
  }

  /** Resolve one signed stock-effect position without exposing kernel-owned construction. */
  private positionOf(
    assertionId: string,
    index: number,
    sign: -1 | 1,
    label: string
  ): InventoryStockPositionInput {
    assertInventoryIdentity(assertionId, `historical ${label} assertionId`);
    if (!Number.isSafeInteger(index) || index < 0) {
      throw new Error(`Historical ${label} index must be a non-negative safe integer.`);
    }
    const event = this.earlierAssertions.get(assertionId);
    if (event === undefined) {
      throw new Error(
        `Historical ${label} references unknown or later assertion '${assertionId}'.`
      );
    }
    const effects = event.stockEffects.filter(
      /** Select signed stock effects matching the requested source/output direction. */
      (effect) =>
        Math.sign(effect.measurementsDelta.primary.quantity.amountMinor) === sign
    );
    const effect = effects[index];
    if (effect === undefined) {
      throw new Error(
        `Historical assertion '${assertionId}' has no ${label} stock effect at index ${index}.`
      );
    }
    const { itemRevisionId: _itemRevisionId, transferId: _transferId, ...position } =
      effect.position;
    this.rememberReference(label, assertionId, index);
    return position;
  }
}

/** Build disjoint, injective operation, event, and cohort identities for historical assertions. */
function inventoryHistoricalAssertionScopedId(
  kind: "op" | "event" | "whereabouts",
  repairOperationId: string,
  assertionId: string
): string {
  const encodedRepair = encodeURIComponent(repairOperationId);
  const encodedAssertion = encodeURIComponent(assertionId);
  if (kind === "whereabouts") {
    return `inventory:historical-whereabouts:${encodedRepair}:${encodedAssertion}`;
  }
  return `inventory:historical-assertion:${kind}:${encodedRepair}:${encodedAssertion}`;
}

/** Build stable ordinary assertion drafts from existing correction-plan verbs. */
async function buildInventoryHistoricalAssertions(
  internals: InventoryOnceInternals,
  source: InventoryScopedCatalogContext | {
    /** Original events supply earlier assertion positions on durable replay. */
    readonly retained: readonly InventoryHistoricalAssertion[];
  },
  input: InventoryOnceHistoricalRepairInput,
  authoredIntents?: string[],
  selectedPlans?: InventoryOnceReplacementPlan[],
): Promise<readonly InventoryHistoricalAssertion[]> {
  if (
    input.assertions.length === 0 &&
    (input.omittedAssertionIds?.length ?? 0) === 0
  ) {
    throw new Error("Historical repair must add or omit at least one assertion.");
  }
  assertInventoryIdentity(input.operationId, "historical repair operationId");
  const assertionIds = new Set<string>();
  const result: InventoryHistoricalAssertion[] = [];
  const retained = new Map<string, InventoryEventDraft>();
  if ("retained" in source) {
    for (const assertion of source.retained) retained.set(assertion.assertionId, assertion.event);
  }
  const earlierAssertions = new Map<string, InventoryEventDraft>();
  for (const assertion of input.assertions) {
    assertInventoryIdentity(assertion.assertionId, "historical assertionId");
    if (assertionIds.has(assertion.assertionId)) {
      throw new Error(
        `Historical repair repeats assertionId '${assertion.assertionId}'.`
      );
    }
    assertionIds.add(assertion.assertionId);
    if (assertion.afterEventId !== undefined) {
      assertInventoryIdentity(
        assertion.afterEventId,
        "historical assertion afterEventId"
      );
    }
    const plans = new InventoryOnceHistoricalAssertionPlansImplementation(
      "retained" in source ? { retained: retained.get(assertion.assertionId) } : source,
      inventoryHistoricalAssertionScopedId(
        "op",
        input.operationId,
        assertion.assertionId
      ),
      earlierAssertions,
      inventoryHistoricalAssertionScopedId(
        "whereabouts",
        input.operationId,
        assertion.assertionId
      )
    );
    const opaque = await resolveInventoryReplacement(internals, assertion.assert(plans));
    authoredIntents?.push(inventoryIntentFingerprint([
      assertion.assertionId, assertion.afterEventId ?? null, readReplacementAuthoredIntent(opaque),
    ]));
    selectedPlans?.push(opaque);
    if (opaque.kind === "omit") {
      throw new Error(
        "Historical assertion cannot use omit(); omit an earlier assertionId instead."
      );
    }
    if ("retained" in source) {
      const event = retained.get(assertion.assertionId);
      if (event !== undefined) earlierAssertions.set(assertion.assertionId, event);
      continue;
    }
    const draft = readReplacementEventDraft(opaque);
    if (draft === undefined) throw new Error("Historical assertion must contain an event.");
    const event = defineInventoryEvent({
      // Resolution may have moved this plan to a newer published catalogue.
      catalog: (replacementPlanRevisionSelections.get(opaque)?.source ?? source).catalog,
      event: {
        ...draft,
        eventId: inventoryHistoricalAssertionScopedId(
          "event",
          input.operationId,
          assertion.assertionId
        ),
      },
    });
    result.push({
      assertionId: assertion.assertionId,
      ...(assertion.afterEventId === undefined
        ? {}
        : { afterEventId: assertion.afterEventId }),
      event,
    });
    earlierAssertions.set(assertion.assertionId, event);
  }
  const omitted = normalizeHistoricalAssertionIds(
    input.omittedAssertionIds ?? [],
    "omitted historical assertionId"
  );
  for (const assertionId of omitted) {
    if (assertionIds.has(assertionId)) {
      throw new Error(
        `Historical repair cannot add and omit assertion '${assertionId}' together.`
      );
    }
  }
  return "retained" in source ? source.retained : result;
}

/** Collect every explicit anchor event id referenced by pending historical assertions. */
function collectHistoricalAfterEventIds(
  assertions: readonly InventoryHistoricalAssertion[]
): readonly string[] {
  const afterEventIds: string[] = [];
  for (const assertion of assertions) {
    if (assertion.afterEventId !== undefined) {
      afterEventIds.push(assertion.afterEventId);
    }
  }
  return afterEventIds;
}

/** Normalize one stable unique assertion-id set. */
function normalizeHistoricalAssertionIds(
  values: readonly string[],
  label: string
): readonly string[] {
  const result = new Set<string>();
  for (const value of values) {
    assertInventoryIdentity(value, label);
    if (result.has(value)) {
      throw new Error(`Historical repair repeats ${label} '${value}'.`);
    }
    result.add(value);
  }
  return [...result].sort(compareInventoryIdentityText);
}

/** Physical action that genuinely touches every positive stock row in one placement subtree. */
enum InventoryPlacementContentsOperationKind {
  /** Issue every physical stock row out of inventory. */
  Issue = "issue",
  /** Destroy every physical stock row. */
  Scrap = "scrap",
  /** Set one status on every physical stock row. */
  ChangeStatus = "change-status",
  /** Remove status from every physical stock row. */
  ClearStatus = "clear-status",
}

/** Kind-correlated command accepted by the shared placement-subtree planner. */
type InventoryPlacementContentsOperation =
  | {
      /** Subtree issue. */
      readonly kind: InventoryPlacementContentsOperationKind.Issue;
      /** Issue command. */
      readonly input: InventoryOnceIssuePlacementContentsInput;
    }
  | {
      /** Subtree physical destruction. */
      readonly kind: InventoryPlacementContentsOperationKind.Scrap;
      /** Scrap command. */
      readonly input: InventoryOnceScrapPlacementContentsInput;
    }
  | {
      /** Subtree status set. */
      readonly kind: InventoryPlacementContentsOperationKind.ChangeStatus;
      /** Status-set command. */
      readonly input: InventoryOnceChangePlacementContentsStatusInput;
    }
  | {
      /** Subtree status removal. */
      readonly kind: InventoryPlacementContentsOperationKind.ClearStatus;
      /** Status-clear command. */
      readonly input: InventoryOnceClearPlacementContentsStatusInput;
    };

/** Exact positive stock rows loaded from one fenced placement subtree. */
interface InventoryPlacementSubtreeContents {
  /** Every positive physical stock row anchored directly at one node in the subtree. */
  readonly positions: readonly InventoryStockPosition[];
}

/** Exact full-position source line created inside a fenced subtree-content plan. */
interface InventoryPlacementContentsSourceLine {
  /** Current position without its separately supplied frozen item revision. */
  readonly from: InventoryStockPositionInput;
  /** Frozen item revision already present on the projected position. */
  readonly itemRevisionId: string;
  /** Exact whole current row amount, including package and independent axes. */
  readonly amount: InventoryAmount;
}

/** Private implementation of generic placement topology, metadata, and subtree-content commands. */
class InventoryOncePlacementImplementation
  implements InventoryOncePlacementApi
{
  /** Owning façade. */
  private readonly owner: InventoryOnce;

  /** Bind placement commands to one façade. */
  constructor(owner: InventoryOnce) {
    this.owner = owner;
  }

  /** Move one node beneath another without rewriting any descendant stock position. */
  async move(
    input: InventoryOnceMovePlacementInput
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryPlacementTopologyChange(this.owner, input, input.into);
  }

  /** Remove one node from its current parent without rewriting descendants. */
  async unplace(
    input: InventoryOnceUnplaceInput
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryPlacementTopologyChange(this.owner, input, undefined);
  }

  /** Move every direct stock row and direct child node into one destination atomically. */
  async moveContents(
    input: InventoryOnceMovePlacementContentsInput
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryPlacementDirectContentsMove(this.owner, input);
  }

  /** Issue every positive stock row anchored in one current placement subtree. */
  async issueContents(
    input: InventoryOnceIssuePlacementContentsInput
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryPlacementContentsOperation(this.owner, {
      kind: InventoryPlacementContentsOperationKind.Issue,
      input,
    });
  }

  /** Destroy every positive stock row anchored in one current placement subtree. */
  async scrapContents(
    input: InventoryOnceScrapPlacementContentsInput
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryPlacementContentsOperation(this.owner, {
      kind: InventoryPlacementContentsOperationKind.Scrap,
      input,
    });
  }

  /** Apply one status to every positive stock row that does not already have it. */
  async changeContentsStatus(
    input: InventoryOnceChangePlacementContentsStatusInput
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryPlacementContentsOperation(this.owner, {
      kind: InventoryPlacementContentsOperationKind.ChangeStatus,
      input,
    });
  }

  /** Clear status from every positive stock row that currently has one. */
  async clearContentsStatus(
    input: InventoryOnceClearPlacementContentsStatusInput
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryPlacementContentsOperation(this.owner, {
      kind: InventoryPlacementContentsOperationKind.ClearStatus,
      input,
    });
  }

  /** Assert current generic node metadata/policy without changing stock or topology. */
  async define(
    input: InventoryOnceDefinePlacementNodeInput
  ): Promise<InventoryOnceEventResult> {
    const node = input.placementNode;
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "placement-node-definition", header: input, lines: [],
      extraIntent: [input.nodeId, node.category ?? null, node.acceptsPlacement ?? null,
        node.embodiedBy?.itemId ?? null, node.embodiedBy?.serialId ?? null,
        inventoryMetadataFingerprint(node.identifiers), node.openedAtEpochMs ?? null,
        node.useByEpochMs ?? null, inventoryMetadataFingerprint(node.metadata)],
      catalogKeys: node.embodiedBy === undefined ? [] : [{ kind: InventoryCatalogRecordKind.ActiveItem, id: node.embodiedBy.itemId }],
      /** Metadata publication retains the existing definition and lifetime semantic owner. */
      buildEvent: (catalog) => createInventoryPlacementNodeMetadataEvent({ ...input, catalog }),
    });
  }

  /** Correct/omit/restore current placement-node metadata while retaining its root event. */
  async correct(
    input: InventoryOnceCorrectPlacementNodeInput
  ): Promise<InventoryOnceEventResult> {
    const correctionReason = input.reason;
    if (
      correctionReason === undefined ||
      correctionReason.trim().length === 0
    ) {
      throw new Error(
        "Inventory placement-node correction needs an explicit reason."
      );
    }
    inventoryPlacementNodeIdentity(input.nodeId);
    const nextDefinition: InventoryPlacementNodeDefinition | undefined =
      input.placementNode === undefined
        ? undefined
        : {
            ...input.placementNode,
            /** The explicit command target owns identity even when structural metadata carries incidental fields. */
            nodeId: input.nodeId,
          };
    const intentFingerprint = inventoryIntentFingerprint([
      "placement-node-correction",
      input.operationId,
      input.nodeId,
      input.occurredAtEpochMs,
      input.actorId ?? null,
      input.sourcePartyId ?? null,
      input.destinationPartyId ?? null,
      input.sourceReference ?? null,
      correctionReason,
      input.placementNode?.category ?? null,
      input.placementNode?.acceptsPlacement ?? null,
      input.placementNode?.embodiedBy?.itemId ?? null,
      input.placementNode?.embodiedBy?.serialId ?? null,
      inventoryMetadataFingerprint(input.placementNode?.identifiers),
      input.placementNode?.openedAtEpochMs ?? null,
      input.placementNode?.useByEpochMs ?? null,
      inventoryMetadataFingerprint(input.placementNode?.metadata),
      inventoryMetadataFingerprint(input.metadata),
    ]);
    return commitInventoryMetadataCorrection(this.owner, input, intentFingerprint, "placement", input.nodeId,
      /** A retained assertion may also describe other nodes. */
      (current) => {
        const placementNodeDefinitions = replacePlacementNodeDefinition(current.placementNodeDefinitions ?? [], input.nodeId, nextDefinition);
        return current.kind === InventoryEventKind.PlacementNodeMetadata && !placementNodeDefinitions.length
          ? undefined : { ...current, placementNodeDefinitions };
      });
  }
}

/** Commit one state-dependent direct-parent transition through normal durable publication. */
async function commitInventoryPlacementTopologyChange(
  owner: InventoryOnce,
  input: InventoryOnceMovePlacementInput | InventoryOnceUnplaceInput,
  toParentNodeId: string | undefined
): Promise<InventoryOnceEventResult> {
  const internals = requireInventoryOnceInternals(owner);
  inventoryPlacementNodeIdentity(input.nodeId);
  if (toParentNodeId !== undefined) inventoryPlacementNodeIdentity(toParentNodeId);
  /** Keep omitted, explicitly unplaced, and literal parent identities distinct in replay intent. */
  const expectedParentIntent =
    input.expectedParent === undefined
      ? "unspecified"
      : input.expectedParent === null
        ? "unplaced"
        : "parent";
  const destinationMetadata =
    "destination" in input ? input.destination : undefined;
  const intentFingerprint = inventoryIntentFingerprint([
    "placement-topology",
    input.operationId,
    input.nodeId,
    toParentNodeId ?? null,
    expectedParentIntent,
    input.expectedParent ?? null,
    input.occurredAtEpochMs,
    input.actorId ?? null,
    input.sourcePartyId ?? null,
    input.destinationPartyId ?? null,
    input.sourceReference ?? null,
    input.reason ?? null,
    // An empty object authors metadata; omission leaves the node's metadata untouched.
    input.node !== undefined,
    input.node?.category ?? null,
    input.node?.acceptsPlacement ?? null,
    input.node?.embodiedBy?.itemId ?? null,
    input.node?.embodiedBy?.serialId ?? null,
    inventoryMetadataFingerprint(input.node?.identifiers),
    input.node?.openedAtEpochMs ?? null,
    input.node?.useByEpochMs ?? null,
    inventoryMetadataFingerprint(input.node?.metadata),
    // Destination metadata presence is independent of the moved node's assertion.
    destinationMetadata !== undefined,
    destinationMetadata?.category ?? null,
    destinationMetadata?.acceptsPlacement ?? null,
    destinationMetadata?.embodiedBy?.itemId ?? null,
    destinationMetadata?.embodiedBy?.serialId ?? null,
    inventoryMetadataFingerprint(destinationMetadata?.identifiers),
    destinationMetadata?.openedAtEpochMs ?? null,
    destinationMetadata?.useByEpochMs ?? null,
    inventoryMetadataFingerprint(destinationMetadata?.metadata),
    inventoryMetadataFingerprint(input.metadata),
  ]);
  const storage = internals.storage;
  if (input.node === undefined && destinationMetadata === undefined &&
      inventoryStorageSupportsSegmentedPlacement(storage) && inventoryStorageSupportsKeyedCatalog(storage)) {
    /** A matching winner may publish during any conflict, including the final bounded attempt. */
    const readPlacementReplay = async (capture?: InventoryOperationRead): Promise<InventoryOnceEventResult | undefined> => {
      const retained = await storage.readOperation(input.operationId, capture);
      if (retained === undefined) return undefined;
      if (retained.intentFingerprint !== intentFingerprint) throw new Error("Inventory operationId was retried with changed intent.");
      const { receipt, event } = await replayInventoryOperation(storage, retained);
      return createInventoryOnceEventResult({ receipt, ...(event === undefined ? {} : { event }), replayed: true });
    };
    let attempt = 0;
    for (; attempt < 8; attempt += 1) {
      const capture: InventoryOperationRead = {};
      const replay = await readPlacementReplay(capture);
      if (replay !== undefined) return replay;
      const head = await (capture.snapshot ?? storage).readSegmentedStockHead();
      try {
        const committed = await storage.commitSegmentedPlacementChange({
          ...capture,
          catalogRoot: head.catalogRoot, ...inventoryCommandHeaderFromPlacementInput(input), nodeId: input.nodeId,
          intentFingerprint, recordedAtEpochMs: internals.clock.nowEpochMs(),
          ...(input.expectedParent === undefined ? {} : { expectedParent: input.expectedParent }),
          ...(toParentNodeId === undefined ? {} : { toParentNodeId }),
        });
        if (committed !== undefined) return {
          receipt: { operationId: input.operationId, recordedAtEpochMs: committed.recordedAtEpochMs, worldRevision: committed.worldRevision, eventId: committed.event.eventId },
          event: committed.event, replayed: committed.replayed,
        };
        if ((await storage.readSegmentedStockHead()).worldRevision === head.worldRevision) break;
      } catch (error) {
        if (error instanceof InventoryApplyingOperationConflictError) {
          await resumeInventoryDurableOperation(storage, error.applyingOperationId);
          continue;
        }
        if (error instanceof InventoryWorldRevisionConflictError || error instanceof InventoryCatalogRevisionConflictError) continue;
        throw error;
      }
    }
    if (attempt === 8) {
      const replay = await readPlacementReplay();
      if (replay !== undefined) return replay;
      throw new Error(`Inventory operation '${input.operationId}' could not freeze a current placement revision.`);
    }
  }
  /** Authored embodiment metadata needs only its exact active item definition. */
  const catalogKeys: InventoryCatalogKey[] = [];
  for (const definition of [input.node, destinationMetadata]) {
    if (definition?.embodiedBy !== undefined) {
      catalogKeys.push({ kind: InventoryCatalogRecordKind.ActiveItem, id: definition.embodiedBy.itemId });
    }
  }
  const scopedStorage = inventoryStorageSupportsSegmentedStockPlanning(storage) &&
    inventoryStorageSupportsSegmentedMetadata(storage) ? storage : undefined;
  return commitInventoryScopedMovement({
    internals,
    operationId: input.operationId,
    intentFingerprint,
    catalogKeys,
    ...(scopedStorage === undefined ? {} : {
      /** Resolve the exact node, parent and serialized resource inside the captured publication fence. */
      planScoped: async (context: InventoryScopedCatalogContext, recordedAtEpochMs: number, snapshot?: InventoryOnceReadSnapshot) => {
        const reader = snapshot ?? scopedStorage;
        const [placement, positions, projected] = await Promise.all([
          reader.readPlacementSegment(),
          reader.readPositionSegment(),
          snapshot?.placementNode ? snapshot.placementNode(input.nodeId) : scopedStorage.readSegmentedPlacementNode(input.nodeId),
        ]);
        const fromParentNodeId = await placement.parentNodeId(input.nodeId);
        const embodiment = projected?.definition.embodiedBy;
        const embodiedPosition = embodiment === undefined || projected?.retiredByEventId !== undefined
          ? undefined
          : await positions.positivePositionBySerial(embodiment.itemId, embodiment.serialId);
        /** Extend this same lookup with the selected resource's immutable stock definitions. */
        const selectedKeys = embodiedPosition === undefined ? [] : [...inventoryCatalogKeysForStockLines([
          { position: embodiedPosition.key, itemRevisionId: embodiedPosition.key.itemRevisionId },
        ])];
        if (input.node !== undefined && embodiment !== undefined) {
          selectedKeys.push({ kind: InventoryCatalogRecordKind.ActiveItem, id: embodiment.itemId });
        }
        const catalog = await context.catalogForKeys(selectedKeys);
        return planInventoryPlacementTopologyChange({
          input, toParentNodeId, fromParentNodeId, projected, embodiedPosition, recordedAtEpochMs, catalog,
        });
      },
    }),
    /** Canonical storage supplies the same builder with exact facts from its accepted world. */
    planCanonical: (world, recordedAtEpochMs, catalog) => planInventoryPlacementTopologyChange({
      input, toParentNodeId, recordedAtEpochMs, catalog,
      fromParentNodeId: inventoryPlacementParentNodeId(world.projection.placement, input.nodeId),
      projected: inventorySparseRecordValue(world.projection.placementNodes, input.nodeId),
      embodiedPosition: inventoryEmbodiedPlacementNodePosition(world, input.nodeId),
    }),
  });
}

/** Exact selected facts and authored intent for one direct-parent movement. */
interface PlanInventoryPlacementTopologyChangeInput {
  /** Public movement or unplacement command whose intent is already frozen. */
  readonly input: InventoryOnceMovePlacementInput | InventoryOnceUnplaceInput;
  /** Selected destination, or omission for unplacement. */
  readonly toParentNodeId: string | undefined;
  /** Current parent at the accepted publication revision. */
  readonly fromParentNodeId: string | undefined;
  /** Current metadata and retained lifetime for this exact node. */
  readonly projected: InventoryProjectedPlacementNodeDefinition | undefined;
  /** One positive row owning a live embodiment, when the node has one. */
  readonly embodiedPosition: InventoryStockPosition | undefined;
  /** Trusted recording time for lifecycle validation. */
  readonly recordedAtEpochMs: number;
  /** Exact definitions for the selected stock and authored metadata. */
  readonly catalog: InventoryCatalogLookup;
}

/** Build the same physical or generic parent-change event from canonical and indexed facts. */
function planInventoryPlacementTopologyChange({
  input, toParentNodeId, fromParentNodeId, projected, embodiedPosition, recordedAtEpochMs, catalog,
}: PlanInventoryPlacementTopologyChangeInput): InventoryEventDraft {
  assertInventoryLifecycleTimeWasRecorded(
    input.occurredAtEpochMs,
    recordedAtEpochMs,
    "placement topology change"
  );
  if (input.expectedParent !== undefined) {
    const expectedParentNodeId =
      input.expectedParent === null ? undefined : input.expectedParent;
    if (fromParentNodeId !== expectedParentNodeId) {
      throw new Error(
        `Placement node '${input.nodeId}' expected parent '${
          expectedParentNodeId ?? "<unplaced>"
        }', not '${fromParentNodeId ?? "<unplaced>"}'.`
      );
    }
  }
  if (fromParentNodeId === toParentNodeId) {
    throw new Error(
      toParentNodeId === undefined
        ? `Placement node '${input.nodeId}' is already unplaced.`
        : `Placement node '${input.nodeId}' is already directly in '${toParentNodeId}'.`
    );
  }
  if (projected?.definition.embodiedBy !== undefined && projected.retiredByEventId === undefined &&
      embodiedPosition === undefined) {
    throw new Error(
      `Embodied placement node '${input.nodeId}' has no live serialized stock instance.`
    );
  }
  const destinationMetadata = "destination" in input ? input.destination : undefined;
  if (embodiedPosition !== undefined) {
    const source = placementContentsSourceLine(catalog, embodiedPosition);
    const header = inventoryCommandHeaderFromPlacementInput(input);
    const stockEvent =
      toParentNodeId === undefined
        ? createInventoryDetachEvent({
            catalog,
            ...header,
            from: source.from,
            amount: source.amount,
            itemRevisionId: source.itemRevisionId,
          })
        : embodiedPosition.key.placementNodeId === undefined
          ? createInventoryPlaceEvent({
              catalog,
              ...header,
              from: source.from,
              into: toParentNodeId,
              amount: source.amount,
              itemRevisionId: source.itemRevisionId,
            })
          : createInventoryTransferEvent({
              catalog,
              ...header,
              from: source.from,
              toPlacementNodeId: toParentNodeId,
              amount: source.amount,
              itemRevisionId: source.itemRevisionId,
            });
    /** Stock movement and any authored metadata remain one indivisible event. */
    const placementNodeDefinitions: InventoryPlacementNodeDefinition[] = [
      ...(stockEvent.placementNodeDefinitions ?? []),
    ];
    if (input.node !== undefined) {
      const embodiedBy = projected?.definition.embodiedBy;
      if (embodiedBy === undefined) {
        throw new Error(
          "Embodied placement move lost its projected embodiment definition."
        );
      }
      if (
        input.node.embodiedBy !== undefined &&
        (input.node.embodiedBy.itemId !== embodiedBy.itemId ||
          input.node.embodiedBy.serialId !== embodiedBy.serialId)
      ) {
        throw new Error(
          "Placement move cannot change the node's embodied resource."
        );
      }
      placementNodeDefinitions.push({
        nodeId: input.nodeId,
        ...input.node,
        embodiedBy,
      });
    }
    if (destinationMetadata !== undefined && toParentNodeId !== undefined) {
      placementNodeDefinitions.push({
        nodeId: toParentNodeId,
        ...destinationMetadata,
      });
    }
    return placementNodeDefinitions.length === 0
      ? stockEvent
      : defineInventoryEvent({
          catalog,
          event: { ...stockEvent, placementNodeDefinitions },
        });
  }
  return createInventoryPlacementEvent({
    catalog,
    ...inventoryCommandHeaderFromPlacementInput(input),
    nodeId: input.nodeId,
    ...(fromParentNodeId === undefined ? {} : { fromParentNodeId }),
    ...(toParentNodeId === undefined ? {} : { toParentNodeId }),
    ...(input.node === undefined ? {} : { node: input.node }),
    ...(destinationMetadata === undefined ? {} : { parent: destinationMetadata }),
  });
}

/** Empty one node into another as one stock-plus-topology fact. */
async function commitInventoryPlacementDirectContentsMove(
  owner: InventoryOnce,
  input: InventoryOnceMovePlacementContentsInput
): Promise<InventoryOnceEventResult> {
  const internals = requireInventoryOnceInternals(owner);
  inventoryPlacementNodeIdentity(input.nodeId);
  inventoryPlacementNodeIdentity(input.into);
  if (input.nodeId === input.into) {
    throw new Error("Placement contents destination must differ from its source node.");
  }
  const intentFingerprint = inventoryIntentFingerprint([
    "placement-move-contents",
    input.operationId,
    input.nodeId,
    input.into,
    input.occurredAtEpochMs,
    input.actorId ?? null,
    input.sourcePartyId ?? null,
    input.destinationPartyId ?? null,
    input.sourceReference ?? null,
    input.reason ?? null,
    inventoryMetadataFingerprint(input.metadata),
  ]);
  return commitInventoryScopedMovement({
    internals,
    operationId: input.operationId,
    intentFingerprint,
    /** Plan one composite event from direct rows and edges at the publication fence. */
    plan: async (source, recordedAtEpochMs) => {
      assertInventoryLifecycleTimeWasRecorded(input.occurredAtEpochMs, recordedAtEpochMs, "placement contents move");
      const facts = await source.directContents(input.nodeId, input.into);
      const positions = facts.positions.map(/** Extract exact direct-content stock identities. */ (position) => position.key);
      for (const child of facts.children) if (child.embodiedPosition !== undefined) positions.push(child.embodiedPosition.key);
      const catalog = await source.catalogForPositions(positions);
      return planInventoryDirectContentsMove(catalog, input, facts);
    },
  });
}

/** Build the same atomic placement event from canonical or segmented direct facts. */
function planInventoryDirectContentsMove(
  catalog: InventoryCatalogLookup,
  input: InventoryOnceMovePlacementContentsInput,
  facts: InventorySegmentedDirectContents
): InventoryEventDraft {
  if (facts.destinationAncestry.includes(input.nodeId)) {
    throw new Error("Placement contents destination cannot be the source node or one of its descendants.");
  }
  const placementChanges: InventoryPlacementChange[] = [];
  for (const { nodeId, embodiedPosition } of facts.children) {
    if (embodiedPosition !== undefined) {
      // The serial stock effect drives the embodied node's parent.
      if (embodiedPosition.key.placementNodeId !== input.nodeId) {
        throw new Error(`Embodied child node '${nodeId}' disagrees with its unique stock placement.`);
      }
      continue;
    }
    placementChanges.push({ nodeId, fromParentNodeId: input.nodeId, toParentNodeId: input.into });
  }
  const positions: InventoryStockPosition[] = [];
  for (const row of facts.positions) {
    if (row.measurements.primary.quantity.amountMinor > 0) positions.push(row);
  }
  if (positions.length === 0 && placementChanges.length === 0) {
    throw new Error(`Inventory placement node '${input.nodeId}' has no direct contents to move.`);
  }
  const header = inventoryCommandHeaderFromPlacementInput(input);
  const stockEvent = positions.length === 0 ? undefined : createInventoryTransferManyEvent({
    catalog,
    // Transfer supplies the postings only. The enclosing placement event owns the audit header.
    operationId: input.operationId,
    occurredAtEpochMs: input.occurredAtEpochMs,
    lines: positions.map(
      /** Move each whole direct row using its exact measured or package amount. */
      (position) => ({ ...placementContentsSourceLine(catalog, position), toPlacementNodeId: input.into })
    ),
  });
  return defineInventoryEvent({
    catalog,
    event: {
      ...header,
      eventId: stockEvent?.eventId ?? inventoryEventIdForOperation(input.operationId),
      kind: InventoryEventKind.Placement,
      stockEffects: stockEvent?.stockEffects ?? [],
      traceabilityChanges: [],
      ...(stockEvent === undefined ? {} : { positiveLayerProvenanceTransfers: stockEvent.positiveLayerProvenanceTransfers ?? [] }),
      placementChanges,
    },
  });
}

/** Return every positive stock row anchored directly at one exact node. */
function inventoryDirectPositivePositionsAtNode(
  world: InventoryWorldState,
  nodeId: string
): readonly InventoryStockPosition[] {
  const result: InventoryStockPosition[] = [];
  const positionIds =
    inventorySparseRecordValue(
      world.projection.positionIdsByPlacementNodeId,
      nodeId
    ) ?? [];
  for (const positionId of positionIds) {
    const position = inventorySparseRecordValue(
      world.projection.positions,
      positionId
    );
    if (position === undefined) {
      throw new Error(
        `Inventory direct-placement index references missing position ${positionId}.`
      );
    }
    if (position.measurements.primary.quantity.amountMinor <= 0) continue;
    result.push(position);
  }
  return result;
}

/** Resolve the one live stock row that physically embodies a current node. */
function inventoryEmbodiedPlacementNodePosition(
  world: InventoryWorldState,
  nodeId: string
): InventoryStockPosition | undefined {
  const projected = inventorySparseRecordValue(
    world.projection.placementNodes,
    nodeId
  );
  const embodiment = projected?.definition.embodiedBy;
  if (embodiment === undefined || projected?.retiredByEventId !== undefined) {
    return undefined;
  }
  const serialIdentity = inventorySerialIdentity(
    embodiment.itemId,
    embodiment.serialId
  );
  const positionId = inventorySparseRecordValue(
    world.projection.positivePositionIdBySerialIdentity,
    serialIdentity
  );
  if (positionId === undefined) {
    throw new Error(
      `Embodied placement node '${nodeId}' has no live serialized stock instance.`
    );
  }
  const position = inventorySparseRecordValue(
    world.projection.positions,
    positionId
  );
  if (position === undefined) {
    throw new Error(
      `Embodied placement node '${nodeId}' references missing stock position '${positionId}'.`
    );
  }
  return position;
}

/** Copy the normal immutable command header from one placement command. */
function inventoryCommandHeaderFromPlacementInput(
  input: InventoryCommandHeader
): InventoryCommandHeader {
  return {
    operationId: input.operationId,
    occurredAtEpochMs: input.occurredAtEpochMs,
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
  };
}

/** Plan one subtree-content fact from exact rows inside the same fenced world revision. */
async function commitInventoryPlacementContentsOperation(
  owner: InventoryOnce,
  operation: InventoryPlacementContentsOperation
): Promise<InventoryOnceEventResult> {
  const internals = requireInventoryOnceInternals(owner);
  const { kind, input } = operation;
  const targetStatusId =
    operation.kind === InventoryPlacementContentsOperationKind.ChangeStatus
      ? operation.input.toStatusId
      : null;
  const intentFingerprint = inventoryIntentFingerprint([
    "placement-subtree-contents",
    kind,
    input.operationId,
    input.nodeId,
    targetStatusId,
    input.occurredAtEpochMs,
    input.actorId ?? null,
    input.sourcePartyId ?? null,
    input.destinationPartyId ?? null,
    input.sourceReference ?? null,
    input.reason ?? null,
    inventoryMetadataFingerprint(input.metadata),
  ]);
  /** Indexed readers keep state-dependent selection inside the shared publication fence. */
  const scopedStorage = inventoryStorageSupportsSegmentedStockPlanning(internals.storage)
    ? internals.storage : undefined;
  /** Build one physical fact from selected rows and their accepted catalogue definitions. */
  const plan = async (
    recordedAtEpochMs: number,
    readContents: () => Promise<InventoryPlacementSubtreeContents>,
    catalogForPositions: (positions: readonly InventoryStockPositionKey[]) => Promise<InventoryCatalogLookup>,
  ): Promise<InventoryEventDraft> => {
    assertInventoryLifecycleTimeWasRecorded(input.occurredAtEpochMs, recordedAtEpochMs, "placement subtree " + kind);
    const contents = await readContents();
    const affectedPositions = findPositionsChangedByPlacementContentsOperation(operation, contents);
    const catalog = await catalogForPositions(affectedPositions.map(
      /** Resolve only retained definitions for rows this disposition actually changes. */
      (position) => position.key,
    ));
    // Keep exact claims in place so feasibility can report any resulting shortage.
    return createInventoryPlacementContentsEvent(catalog, operation, affectedPositions);
  };
  return commitInventoryScopedMovement({
    internals, operationId: input.operationId, intentFingerprint,
    ...(scopedStorage === undefined ? {} : {
      /** Capture this subtree through existing indexes at the accepted publication cut. */
      planScoped: async (context: InventoryScopedCatalogContext, recordedAtEpochMs: number, snapshot?: InventoryOnceReadSnapshot) => {
        const reader = snapshot ?? scopedStorage;
        const [placement, positions] = await Promise.all([
          reader.readPlacementSegment(), reader.readPositionSegment(),
        ]);
        return plan(
          recordedAtEpochMs,
          /** Collect direct rows only at the selected root and its descendants. */
          () => findInventoryPlacementSubtreeContents(
            input.nodeId,
            /** The placement index owns the selected descendant traversal. */
            () => placement.subtreeNodeIds(input.nodeId),
            /** Direct postings retain signed rows for the shared physical selection. */
            (nodeId) => positions.positionsByPlacement(nodeId),
          ),
          /** Extend this captured catalogue with the affected exact stock definitions. */
          (selected) => context.catalogForKeys(inventoryCatalogKeysForStockLines(selected.map(
            /** Existing stock retains its immutable item revision and package identity. */
            (position) => ({ position, itemRevisionId: position.itemRevisionId }),
          ))),
        );
      },
    }),
    /** Canonical adapters provide the same planner with their actual accepted world and catalogue. */
    planCanonical: (world, recordedAtEpochMs, catalog) => plan(
      recordedAtEpochMs,
      /** Read exact direct postings from the coordinator's real complete projection. */
      () => findInventoryPlacementSubtreeContents(
        input.nodeId,
        /** Use the canonical descendant owner without constructing a partial placement state. */
        () => inventoryPlacementSubtreeNodeIds(world.projection.placement, input.nodeId),
        /** Preserve canonical direct-index consistency checks and physical row selection. */
        (nodeId) => inventoryDirectPositivePositionsAtNode(world, nodeId),
      ),
      /** The canonical coordinator already resolved its accepted complete catalogue. */
      async () => catalog,
    ),
  });
}

/** Find every positive stock row anchored at the root node or one current descendant. */
async function findInventoryPlacementSubtreeContents(
  nodeId: string,
  subtreeNodeIds: () => InventorySegmentedResult<readonly string[]>,
  positionsByPlacement: (nodeId: string) => InventorySegmentedResult<readonly InventoryStockPosition[]>,
): Promise<InventoryPlacementSubtreeContents> {
  inventoryPlacementNodeIdentity(nodeId);
  /** Physical rows selected once across the requested subtree. */
  const positions: InventoryStockPosition[] = [];
  /** Preserve exact identity deduplication before sorting the selected rows. */
  const seenPositionIds = new Set<string>();
  /** Keep adapter requests bounded while independent direct postings are in flight. */
  const readBatchSize = 8;
  /** The placement owner determines the complete selected subtree at this publication fence. */
  const includedNodeIds = await subtreeNodeIds();
  for (let offset = 0; offset < includedNodeIds.length; offset += readBatchSize) {
    // Settle the whole bounded batch before reporting failure so an immediate retry cannot overlap it.
    const nodeRows = await Promise.allSettled(includedNodeIds.slice(offset, offset + readBatchSize).map(
      /** Async wrapping also reports a synchronous adapter read failure through this batch. */
      async (includedNodeId) => positionsByPlacement(includedNodeId),
    ));
    for (const result of nodeRows) {
      if (result.status === "rejected") throw result.reason;
      for (const position of result.value) {
        const positionId = inventoryStockPositionIdentity(position.key);
        if (seenPositionIds.has(positionId)) continue;
        seenPositionIds.add(positionId);
        // Deficits and zero rows are bookkeeping truth, not physical subtree contents.
        if (position.measurements.primary.quantity.amountMinor <= 0) continue;
        positions.push(position);
      }
    }
  }
  if (positions.length === 0) {
    throw new Error(
      "Inventory placement node '" + nodeId + "' has no current positive physical contents."
    );
  }
  positions.sort(comparePlacementContentsPosition);
  return { positions };
}

/** Keep only rows that really change for a subtree status verb; issue/scrap use all contents. */
function findPositionsChangedByPlacementContentsOperation(
  operation: InventoryPlacementContentsOperation,
  contents: InventoryPlacementSubtreeContents
): readonly InventoryStockPosition[] {
  if (
    operation.kind === InventoryPlacementContentsOperationKind.ChangeStatus
  ) {
    if (operation.input.toStatusId.trim().length === 0) {
      throw new Error(
        "Placement subtree status change needs a non-empty status."
      );
    }
    const changed = contents.positions.filter(
      /** Rows already carrying the requested status remain untouched. */
      (position) => position.key.statusId !== operation.input.toStatusId
    );
    if (changed.length === 0) {
      throw new Error(
        "Every placement-subtree content row already has that status."
      );
    }
    return changed;
  }
  if (
    operation.kind === InventoryPlacementContentsOperationKind.ClearStatus
  ) {
    const changed = contents.positions.filter(
      /** Only rows with a current status need a conserved reclassification line. */
      (position) => position.key.statusId !== undefined
    );
    if (changed.length === 0) {
      throw new Error("Placement-subtree contents have no status to clear.");
    }
    return changed;
  }
  return contents.positions;
}

/** Build one immutable event carrying every exact subtree-content stock line. */
function createInventoryPlacementContentsEvent(
  catalog: InventoryCatalogLookup,
  operation: InventoryPlacementContentsOperation,
  positions: readonly InventoryStockPosition[]
): InventoryEventDraft {
  const { input } = operation;
  const header = inventoryCommandHeaderFromPlacementContentsInput(input);
  if (operation.kind === InventoryPlacementContentsOperationKind.Issue) {
    return createInventoryIssueManyEvent({
      catalog,
      ...header,
      lines: positions.map(
        /** Issue one complete current row from this fenced subtree snapshot. */
        (position) => placementContentsSourceLine(catalog, position)
      ),
    });
  }
  if (operation.kind === InventoryPlacementContentsOperationKind.Scrap) {
    return createInventoryScrapManyEvent({
      catalog,
      ...header,
      lines: positions.map(
        /** Destroy one complete current row from this fenced subtree snapshot. */
        (position) => placementContentsSourceLine(catalog, position)
      ),
    });
  }
  return createInventoryReclassificationManyEvent({
    catalog,
    ...header,
    consume: positions.map(
      /** Remove one full old-status row. */
      (position) => placementContentsSourceLine(catalog, position)
    ),
    produce: positions.map(
      /** Recreate the same full row with only status changed. */
      (position) => {
        const source = placementContentsSourceLine(catalog, position);
        const to =
          operation.kind ===
          InventoryPlacementContentsOperationKind.ChangeStatus
            ? { ...source.from, statusId: operation.input.toStatusId }
            : positionWithoutStatus(source.from);
        return {
          to,
          amount: source.amount,
          itemRevisionId: source.itemRevisionId,
        };
      }
    ),
  });
}

/** Build one exact full-position source line without asking the application to rebuild package math. */
function placementContentsSourceLine(
  catalog: InventoryCatalogLookup,
  position: InventoryStockPosition
): InventoryPlacementContentsSourceLine {
  const { itemRevisionId, ...from } = position.key;
  return {
    from,
    itemRevisionId,
    amount: inventoryAmountForPrimaryAllocation({
      catalog,
      itemRevisionId,
      position,
      allocatedPrimary: position.measurements.primary.quantity,
    }),
  };
}

/** Strip subtree selector fields while keeping the normal immutable command header. */
function inventoryCommandHeaderFromPlacementContentsInput(
  input: InventoryPlacementContentsOperation["input"]
): InventoryCommandHeader {
  return {
    operationId: input.operationId,
    occurredAtEpochMs: input.occurredAtEpochMs,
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
  };
}

/** Remove status while preserving every other exact stock-position field. */
function positionWithoutStatus(
  position: InventoryStockPositionInput
): InventoryStockPositionInput {
  const { statusId, ...withoutStatus } = position;
  if (statusId === undefined) {
    throw new Error(
      "Placement-subtree clear-status selected a row without status."
    );
  }
  return withoutStatus;
}

/** Sort subtree rows by their full revision-qualified position identity. */
function comparePlacementContentsPosition(
  left: InventoryStockPosition,
  right: InventoryStockPosition
): number {
  return compareInventoryIdentityText(
    inventoryStockPositionIdentity(left.key),
    inventoryStockPositionIdentity(right.key)
  );
}

/** Replace, append, or omit one exact placement-node definition in a retained root assertion. */
function replacePlacementNodeDefinition(
  definitions: readonly InventoryPlacementNodeDefinition[],
  nodeId: string,
  replacement: InventoryPlacementNodeDefinition | undefined
): readonly InventoryPlacementNodeDefinition[] {
  inventoryPlacementNodeIdentity(nodeId);
  const next: InventoryPlacementNodeDefinition[] = [];
  let found = false;
  for (const definition of definitions) {
    if (definition.nodeId === nodeId) {
      found = true;
      if (replacement !== undefined) next.push(replacement);
    } else {
      next.push(definition);
    }
  }
  if (!found && replacement !== undefined) next.push(replacement);
  next.sort(
    /** Keep replacement intent independent of retained array order. */
    (left, right) =>
      compareInventoryIdentityText(left.nodeId, right.nodeId)
  );
  return next;
}

/** Private implementation of item-scoped lot/batch metadata commands. */
class InventoryOnceLotsImplementation implements InventoryOnceLotsApi {
  /** Owning façade. */
  private readonly owner: InventoryOnce;

  /** Bind lot metadata commands to one façade. */
  constructor(owner: InventoryOnce) {
    this.owner = owner;
  }

  /** Publish a lot assertion against the accepted catalogue after checking retained intent. */
  async define(
    input: InventoryOnceDefineLotInput
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "lot-metadata", header: input, lines: [],
      catalogKeys: [{ kind: InventoryCatalogRecordKind.ActiveItem, id: input.itemId }],
      extraIntent: [
        input.itemId, input.lotId, input.lot.manufacturedAtEpochMs ?? null,
        input.lot.expiresAtEpochMs ?? null, inventoryMetadataFingerprint(input.lot.metadata),
      ],
      /** Validate the authored lot with the definitions accepted for this publication attempt. */
      buildEvent: (catalog) => createInventoryLotMetadataEvent({ ...input, catalog }),
    });
  }

  /** Correct current lot metadata while retaining stock effects and the original root event. */
  async correct(
    input: InventoryOnceCorrectLotInput
  ): Promise<InventoryOnceEventResult> {
    const correctionReason = input.reason;
    if (
      correctionReason === undefined ||
      correctionReason.trim().length === 0
    ) {
      throw new Error("Inventory lot correction needs an explicit reason.");
    }
    const nextDefinition: InventoryLotDefinition | undefined =
      input.lot === undefined
        ? undefined
        : {
            ...input.lot,
            /** The explicit item owns the retained lot's namespace. */
            itemId: input.itemId,
            /** The explicit lot selects the assertion corrected within that namespace. */
            lotId: input.lotId,
          };
    const intentFingerprint = inventoryIntentFingerprint([
      "lot-correction",
      input.operationId,
      input.itemId,
      input.lotId,
      // Omission removes the metadata assertion; an empty object retains the lot identity.
      input.lot !== undefined,
      input.occurredAtEpochMs,
      input.actorId ?? null,
      input.sourcePartyId ?? null,
      input.destinationPartyId ?? null,
      input.sourceReference ?? null,
      correctionReason,
      input.lot?.manufacturedAtEpochMs ?? null,
      input.lot?.expiresAtEpochMs ?? null,
      inventoryMetadataFingerprint(input.lot?.metadata),
      inventoryMetadataFingerprint(input.metadata),
    ]);
    return commitInventoryMetadataCorrection(this.owner, input, intentFingerprint, "lot",
      inventoryLotIdentity(input.itemId, input.lotId),
      /** Preserve every other lot and the current physical assertion. */
      (current) => {
        const lotDefinitions = replaceLotDefinition(current.lotDefinitions ?? [], input.itemId, input.lotId, nextDefinition);
        return current.kind === InventoryEventKind.LotMetadata && !lotDefinitions.length
          ? undefined : { ...current, lotDefinitions };
      });
  }
}

/** Replace or append one exact item-scoped lot definition inside a retained root assertion. */
function replaceLotDefinition(
  definitions: readonly InventoryLotDefinition[],
  itemId: string,
  lotId: string,
  replacement: InventoryLotDefinition | undefined
): readonly InventoryLotDefinition[] {
  const targetIdentity = inventoryLotIdentity(itemId, lotId);
  const next: InventoryLotDefinition[] = [];
  let found = false;
  for (const definition of definitions) {
    if (
      inventoryLotIdentity(definition.itemId, definition.lotId) ===
      targetIdentity
    ) {
      found = true;
      if (replacement !== undefined) next.push(replacement);
    } else {
      next.push(definition);
    }
  }
  if (!found && replacement !== undefined) next.push(replacement);
  return next;
}

/** Private implementation of the first-class physical transfer lifecycle. */
class InventoryOnceTransfersImplementation
  implements InventoryOnceTransfersApi
{
  /** Transfer-lifecycle owner value retained or supplied by this record. */ private readonly owner: InventoryOnce;
  /** Bind one transfer-lifecycle implementation to its owning façade. */ constructor(
    owner: InventoryOnce
  ) {
    this.owner = owner;
  }

  /** Freeze authored Prepare intent, checking redundant package-owner revisions against planned or retained event evidence. */ async prepare(
    input: InventoryOncePrepareTransferInput
  ): Promise<InventoryOnceTransferResult> {
    return commitInventoryTransferOperation(
      this.owner,
      input.operationId,
      inventoryTransferPrepareIntentFingerprint(input, policyDeficitPositionFingerprint),
      input.transferId,
      { action: InventoryTransferLifecycleAction.Prepare, input },
      /** Build the original request only after replay has been ruled out for this attempt. */
      (catalog) => createInventoryTransferPrepareEvent({ ...input, catalog })
    );
  }

  /** Execute the dispatch transfer-lifecycle operation. */ async dispatch(
    input: InventoryOnceDispatchTransferInput
  ): Promise<InventoryOnceTransferResult> {
    return commitInventoryTransferOperation(
      this.owner,
      input.operationId,
      inventoryTransferDispatchIntentFingerprint(
        input,
        input.transferId,
        input.carrierCustodianId
      ),
      input.transferId,
      { action: InventoryTransferLifecycleAction.Dispatch, input },
      /** Retained line definitions and lifecycle state come from the same accepted world. */
      (catalog, world) =>
        createInventoryTransferDispatchEvent({
          ...input,
          catalog,
          transfer: requirePublishedInventoryTransfer(world, input.transferId),
        })
    );
  }

  /** Execute the receive transfer-lifecycle operation. */ async receive(
    input: InventoryOnceReceiveTransferInput
  ): Promise<InventoryOnceTransferResult> {
    return commitInventoryTransferOperation(
      this.owner,
      input.operationId,
      inventoryTransferReceiveIntentFingerprint(
        input,
        input.transferId,
        input.lines
      ),
      input.transferId,
      { action: InventoryTransferLifecycleAction.Receive, input },
      /** Resolve named quantities using the same published definitions as the lifecycle row. */
      (catalog, world) =>
        createInventoryTransferReceiveEvent({
          ...input,
          catalog,
          transfer: requirePublishedInventoryTransfer(world, input.transferId),
        })
    );
  }

  /** Execute the release transfer-lifecycle operation. */ async release(
    input: InventoryOnceReleaseTransferInput
  ): Promise<InventoryOnceTransferResult> {
    return commitInventoryTransferOperation(
      this.owner,
      input.operationId,
      inventoryTransferReleaseIntentFingerprint(input, input.transferId),
      input.transferId,
      { action: InventoryTransferLifecycleAction.Release, input },
      /** Release exact retained lines under the accepted published catalogue. */
      (catalog, world) =>
        createInventoryTransferReleaseEvent({
          ...input,
          catalog,
          transfer: requirePublishedInventoryTransfer(world, input.transferId),
        })
    );
  }

  /** Execute the find transfer-lifecycle operation. */ async find(
    input: InventoryOnceFindTransferInput
  ): Promise<InventoryTransfer | undefined> {
    const { storage } = requireInventoryOnceInternals(this.owner);
    if (inventoryStorageSupportsSegmentedMetadata(storage)) return storage.readSegmentedTransfer(input.transferId);
    const world = await storage.readWorld();
    return inventorySparseRecordValue(world.projection.transfers, input.transferId);
  }
}

/** Private implementation of reservation commands that admit their complete affected competition component. */
class InventoryOnceReservationsImplementation
  implements InventoryOnceReservationsApi
{
  /** Owning façade. */
  private readonly owner: InventoryOnce;

  /** Bind reservation commands to one façade. */
  constructor(owner: InventoryOnce) {
    this.owner = owner;
  }

  /** Create one broad/exact claim when its complete competition component remains assignable. */
  async reserve(
    input: InventoryOnceReserveInput
  ): Promise<InventoryOnceReservationResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    const selector = normalizeInventoryStockSelector(input.selector);
    const reservation: NewInventoryReservation = { ...input, selector };
    const result = await commitInventoryReservationOperation({
      ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }),
      storage: internals.storage,
      operationId: input.operationId,
      reservationId: input.reservationId,
      atEpochMs: input.createdAtEpochMs,
      selector, itemRevisionId: input.itemRevisionId,
      intentFingerprint: newReservationFacadeFingerprint(reservation),
      clock: internals.clock,
      deficitPolicy: internals.deficitPolicy,
      /** Add the claim only after testing it against the current published stock/claims. */
      plan: ({ catalog, stock, book, recordedAtEpochMs, lifecycleSequence, binding }) => {
        const created = createInventoryReservation({
          catalog,
          projection: stock,
          book, lifecycleSequence,
          reservation,
          nowEpochMs: recordedAtEpochMs,
        });
        return {
          reservationResult: created,
          reservationId: input.reservationId,
        };
      },
    });
    return result;
  }

  /** Narrow one active claim while preserving its complete competition component. */
  async refine(
    input: InventoryOnceRefineReservationInput
  ): Promise<InventoryOnceReservationResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    const selector = normalizeInventoryStockSelector(input.selector);
    const fingerprint = inventoryIntentFingerprint([
      "reservation-refine",
      input.reservationId,
      input.occurredAtEpochMs,
      inventoryStockSelectorIdentity(selector),
    ]);
    const result = await commitInventoryReservationOperation({
      ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }),
      storage: internals.storage,
      operationId: input.operationId,
      reservationId: input.reservationId,
      atEpochMs: input.occurredAtEpochMs,
      selector,
      intentFingerprint: fingerprint,
      clock: internals.clock,
      deficitPolicy: internals.deficitPolicy,
      /** Narrow the claim against the current published allocation and competing claims. */
      plan: ({ catalog, stock, book, recordedAtEpochMs, lifecycleSequence, binding }) => {
        assertInventoryLifecycleTimeWasRecorded(
          input.occurredAtEpochMs,
          recordedAtEpochMs,
          "reservation refinement"
        );
        const refined = refineInventoryReservation({
          catalog,
          projection: stock,
          book, lifecycleSequence,
          operationId: input.operationId,
          reservationId: input.reservationId,
          selector,
          occurredAtEpochMs: input.occurredAtEpochMs,
        });
        return {
          reservationResult: refined,
          reservationId: input.reservationId,
        };
      },
    });
    return result;
  }

  /** Bind one claim to exact stock positions while preserving all claims together. */
  async allocate(
    input: InventoryOnceAllocateReservationInput
  ): Promise<InventoryOnceReservationResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    const allocations = normalizeReservationAllocations(input.allocations);
    const fingerprint = inventoryIntentFingerprint([
      "reservation-allocate",
      input.reservationId,
      input.occurredAtEpochMs,
      allocations.map(reservationAllocationFingerprint),
    ]);
    const result = await commitInventoryReservationOperation({
      ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }),
      storage: internals.storage,
      operationId: input.operationId,
      reservationId: input.reservationId,
      /** Capture the requested new bindings as well as the claim's retained old allocation. */
      allocationPositions: allocations.map(
        /** The shared dependency owner expands only this exact position's real backing and competitors. */
        (allocation) => allocation.position),
      atEpochMs: input.occurredAtEpochMs,
      intentFingerprint: fingerprint,
      clock: internals.clock,
      deficitPolicy: internals.deficitPolicy,
      /** Bind exact positions against the current published stock and competing claims. */
      plan: ({ catalog, stock, book, recordedAtEpochMs, lifecycleSequence, binding }) => {
        assertInventoryLifecycleTimeWasRecorded(
          input.occurredAtEpochMs,
          recordedAtEpochMs,
          "reservation allocation"
        );
        const allocated = allocateInventoryReservation({
          catalog,
          projection: stock,
          book, lifecycleSequence,
          operationId: input.operationId,
          reservationId: input.reservationId,
          allocations,
          occurredAtEpochMs: input.occurredAtEpochMs,
        });
        return {
          reservationResult: allocated,
          reservationId: input.reservationId,
        };
      },
    });
    return result;
  }

  /** Bind one claim using native FIFO/FEFO selection against the same committed world. */
  async allocateByPolicy(
    input: InventoryOnceAllocateReservationByPolicyInput
  ): Promise<InventoryOnceReservationResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    const fingerprint = inventoryIntentFingerprint([
      "reservation-allocate-by-policy",
      input.reservationId,
      input.occurredAtEpochMs,
      input.method,
      input.allowExpiredLots ?? false,
    ]);
    const result = await commitInventoryReservationOperation({
      ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }),
      storage: internals.storage,
      operationId: input.operationId,
      reservationId: input.reservationId,
      /** Rebinding considers every eligible row in the claim's declared scope, beyond its old allocation. */
      needsBindingPool: true,
      atEpochMs: input.occurredAtEpochMs,
      intentFingerprint: fingerprint,
      clock: internals.clock,
      deficitPolicy: internals.deficitPolicy,
      /** Select exact positions and freeze the resulting allocation in one durable operation. */
      plan: ({ catalog, stock, book, recordedAtEpochMs, lifecycleSequence, binding }) => {
        assertInventoryLifecycleTimeWasRecorded(
          input.occurredAtEpochMs,
          recordedAtEpochMs,
          "reservation policy allocation"
        );
        const reservation =
          inventorySparseRecordValue(
          book.reservations,
          input.reservationId
        );
        if (reservation === undefined)
          throw new Error("Unknown inventory reservation.");
        const item = catalog.itemRevision(reservation.itemRevisionId);
        if (
          input.allowExpiredLots === true &&
          reservation.allowExpiredStock !== true
        ) {
          throw new Error(
            "Reservation policy allocation cannot opt into expired stock unless the claim itself explicitly permits it."
          );
        }
        if (item.reservationAxisId !== item.primaryAxis.axisId) {
          throw new Error(
            "Native FIFO/FEFO allocation currently requires the reservation axis to be the primary stock axis; allocate exact independent measurements explicitly."
          );
        }
        const selected = binding({
          selector: reservation.selector,
          amount: stockAmount(
            quantityToDecimalString(reservation.requested),
            reservation.requested.unit
          ),
          itemRevisionId: reservation.itemRevisionId,
          method: input.method,
          atEpochMs: input.occurredAtEpochMs,
          reservationAtEpochMs: recordedAtEpochMs,
          reservationId: input.reservationId,
          allowExpiredLots:
            input.allowExpiredLots ?? reservation.allowExpiredStock ?? false,
        });
        assertPolicyAllocationComplete(selected);
        const allocations: InventoryReservationAllocation[] = [];
        for (const line of selected.lines) {
          allocations.push({
            position: line.position,
            quantity: line.allocatedPrimary,
          });
        }
        const allocated = allocateInventoryReservation({
          catalog,
          projection: stock,
          book, lifecycleSequence,
          operationId: input.operationId,
          reservationId: input.reservationId,
          allocations,
          occurredAtEpochMs: input.occurredAtEpochMs,
        });
        return {
          reservationResult: allocated,
          reservationId: input.reservationId,
        };
      },
    });
    return result;
  }

  /** Release one active claim without changing physical stock. */
  async release(
    input: InventoryOnceCloseReservationInput
  ): Promise<InventoryOnceReservationResult> {
    return this.closeReservation(input, "release");
  }

  /** Durably expire one active claim after its configured expiry time. */
  async expire(
    input: InventoryOnceCloseReservationInput
  ): Promise<InventoryOnceReservationResult> {
    return this.closeReservation(input, "expire");
  }

  /** Atomically issue measured stock and close one allocated claim exactly once. */
  async consume(
    input: InventoryOnceConsumeReservationInput
  ): Promise<InventoryOnceReservationResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    const fulfillment = normalizeReservationFulfillment(input.fulfillment);
    const intentFingerprint = inventoryIntentFingerprint([
      "reservation-consume",
      input.reservationId,
      input.occurredAtEpochMs,
      input.actorId ?? null,
      input.sourcePartyId ?? null,
      input.destinationPartyId ?? null,
      input.sourceReference ?? null,
      input.reason ?? null,
      inventoryMetadataFingerprint(input.metadata),
      fulfillment.map(reservationFulfillmentFingerprint),
    ]);
    const result = await commitInventoryReservationOperation({
      ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }),
      storage: internals.storage,
      operationId: input.operationId,
      reservationId: input.reservationId,
      atEpochMs: input.occurredAtEpochMs,
      intentFingerprint,
      clock: internals.clock,
      deficitPolicy: internals.deficitPolicy,
      /** Build the issue and reservation close from the same published world revision. */
      plan: ({ catalog, stock, book, recordedAtEpochMs, lifecycleSequence, binding }) => {
        assertInventoryLifecycleTimeWasRecorded(
          input.occurredAtEpochMs,
          recordedAtEpochMs,
          "reservation consumption"
        );
        const reservation =
          inventorySparseRecordValue(
          book.reservations,
          input.reservationId
        );
        if (reservation === undefined)
          throw new Error("Unknown inventory reservation.");
        const event = createReservationConsumptionEvent(
          catalog,
          stock,
          reservation,
          { ...input, fulfillment }
        );
        const consumed = markInventoryReservationConsumed({
          book, lifecycleSequence,
          operationId: input.operationId,
          reservationId: input.reservationId,
          consumptionEventId: event.eventId,
          occurredAtEpochMs: input.occurredAtEpochMs,
        });
        return {
          event,
          reservationResult: consumed,
          reservationId: input.reservationId,
        };
      },
    });
    return result;
  }

  /** Issue the current exact allocation and close its claim without caller-built fulfillment lines. */
  async consumeAllocated(
    input: InventoryOnceConsumeAllocatedReservationInput
  ): Promise<InventoryOnceReservationResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    const intentFingerprint = inventoryIntentFingerprint([
      "reservation-consume-allocated",
      input.reservationId,
      input.occurredAtEpochMs,
      input.actorId ?? null,
      input.sourcePartyId ?? null,
      input.destinationPartyId ?? null,
      input.sourceReference ?? null,
      input.reason ?? null,
      inventoryMetadataFingerprint(input.metadata),
    ]);
    const result = await commitInventoryReservationOperation({
      ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }),
      storage: internals.storage,
      operationId: input.operationId,
      reservationId: input.reservationId,
      atEpochMs: input.occurredAtEpochMs,
      intentFingerprint,
      clock: internals.clock,
      deficitPolicy: internals.deficitPolicy,
      /** Materialize exact legal issue amounts from the current frozen allocation. */
      plan: ({ catalog, stock, book, recordedAtEpochMs, lifecycleSequence, binding }) => {
        assertInventoryLifecycleTimeWasRecorded(
          input.occurredAtEpochMs,
          recordedAtEpochMs,
          "reservation allocated consumption"
        );
        const reservation =
          inventorySparseRecordValue(
          book.reservations,
          input.reservationId
        );
        if (reservation === undefined)
          throw new Error("Unknown inventory reservation.");
        const fulfillment = createAllocatedReservationFulfillment(
          catalog,
          stock,
          reservation
        );
        const event = createReservationConsumptionEvent(
          catalog,
          stock,
          reservation,
          { ...input, fulfillment }
        );
        const consumed = markInventoryReservationConsumed({
          book, lifecycleSequence,
          operationId: input.operationId,
          reservationId: input.reservationId,
          consumptionEventId: event.eventId,
          occurredAtEpochMs: input.occurredAtEpochMs,
        });
        return {
          event,
          reservationResult: consumed,
          reservationId: input.reservationId,
        };
      },
    });
    return result;
  }

  /** Apply one release/expiry lifecycle command through the same durable coordinator. */
  private async closeReservation(
    input: InventoryOnceCloseReservationInput,
    kind: "release" | "expire"
  ): Promise<InventoryOnceReservationResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    const fingerprint = inventoryIntentFingerprint([
      `reservation-${kind}`,
      input.reservationId,
      input.occurredAtEpochMs,
    ]);
    const result = await commitInventoryReservationOperation({
      ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }),
      storage: internals.storage,
      operationId: input.operationId,
      reservationId: input.reservationId,
      atEpochMs: input.occurredAtEpochMs,
      intentFingerprint: fingerprint,
      clock: internals.clock,
      deficitPolicy: internals.deficitPolicy,
      needsStock: false,
      /** Close the current claim row without changing physical stock. */
      plan: ({ catalog, stock, book, recordedAtEpochMs, lifecycleSequence, binding }) => {
        assertInventoryLifecycleTimeWasRecorded(
          input.occurredAtEpochMs,
          recordedAtEpochMs,
          `reservation ${kind}`
        );
        const closed =
          kind === "release"
            ? releaseInventoryReservation({
                book, lifecycleSequence,
                operationId: input.operationId,
                reservationId: input.reservationId,
                occurredAtEpochMs: input.occurredAtEpochMs,
              })
            : expireInventoryReservation({
                book, lifecycleSequence,
                operationId: input.operationId,
                reservationId: input.reservationId,
                occurredAtEpochMs: input.occurredAtEpochMs,
              });
        return {
          reservationResult: closed,
          reservationId: input.reservationId,
        };
      },
    });
    return result;
  }
}

/** Build exact public issue amounts from one primary-axis reservation allocation. */
function createAllocatedReservationFulfillment(
  catalog: InventoryCatalogLookup,
  stock: InventoryReservationStockContext,
  reservation: InventoryReservation
): readonly InventoryReservationFulfillmentLine[] {
  if (reservation.allocations.length === 0) {
    throw new Error("Reservation must be allocated before it can be consumed.");
  }
  const item = catalog.itemRevision(reservation.itemRevisionId);
  if (item.reservationAxisId !== item.primaryAxis.axisId) {
    throw new Error(
      "Automatic allocated consumption requires the reservation axis to be primary; provide exact measured fulfillment for independent-axis claims."
    );
  }
  const fulfillment: InventoryReservationFulfillmentLine[] = [];
  for (const allocation of reservation.allocations) {
    const amount = fixedAllocatedReservationAmount(catalog, item, allocation);
    if (amount !== undefined) {
      // Known frozen quantities use the ordinary consumption authority, including its deficit policy.
      fulfillment.push({ from: allocation.position, amount });
      continue;
    }
    const identity = inventoryStockPositionIdentity(allocation.position);
    const position = stock.positions[identity];
    if (position === undefined) {
      throw new Error(
        `Allocated inventory position ${identity} has no current stock.`
      );
    }
    fulfillment.push({
      from: allocation.position,
      amount: inventoryAmountForPrimaryAllocation({
        catalog,
        itemRevisionId: reservation.itemRevisionId,
        position,
        allocatedPrimary: allocation.quantity,
      }),
    });
  }
  fulfillment.sort(compareReservationFulfillmentLine);
  return fulfillment;
}

/** Derive an exact frozen amount when every measurement is known from the allocation and catalogue. */
function fixedAllocatedReservationAmount(
  catalog: InventoryCatalogLookup,
  item: InventoryItemDefinitionRevision,
  allocation: InventoryReservationAllocation,
): InventoryAmount | undefined {
  const packagingRevisionId = allocation.position.packagingRevisionId;
  if (packagingRevisionId === undefined) {
    if (item.independentAxes.length !== 0) return undefined;
    return stockAmount(quantityToDecimalString(allocation.quantity), allocation.quantity.unit);
  }
  const packaging = catalog.packagingRevision(packagingRevisionId);
  // Retained package definitions fix distinct axes of this item revision.
  if (packaging.fixedContents.independent.length !== item.independentAxes.length) return undefined;
  const count = quantityWholeMultipleCount(allocation.quantity, packaging.fixedContents.primary.quantity);
  return packageAmount(count, packagingRevisionId);
}

/** Stable normalized fingerprint for one reservation creation request. */
function newReservationFacadeFingerprint(
  reservation: NewInventoryReservation
): string {
  return inventoryIntentFingerprint([
    "reservation-create",
    reservation.reservationId,
    reservation.operationId,
    reservation.itemRevisionId,
    inventoryStockSelectorIdentity(reservation.selector),
    quantityFingerprint(reservation.requested),
    reservation.createdAtEpochMs,
    reservation.expiresAtEpochMs ?? null,
    reservation.allowExpiredStock ?? false,
    reservation.actorId ?? null,
    reservation.sourceReference ?? null,
    inventoryMetadataFingerprint(reservation.metadata),
  ]);
}

/** Stable exact allocation fingerprint. */
function reservationAllocationFingerprint(
  allocation: InventoryReservationAllocation
): string {
  return inventoryIntentFingerprint([
    inventoryStockPositionIdentity(allocation.position),
    quantityFingerprint(allocation.quantity),
  ]);
}

/** Stable exact quantity fingerprint. */
function quantityFingerprint(value: Quantity): string {
  return inventoryIntentFingerprint([
    value.amountMinor,
    value.decimals,
    value.unit,
  ]);
}

/** Normalize fulfillment amount axes and exact position ordering for retry identity. */
function normalizeReservationFulfillment(
  fulfillment: readonly InventoryReservationFulfillmentLine[]
): readonly InventoryReservationFulfillmentLine[] {
  if (fulfillment.length === 0) {
    throw new Error(
      "Reservation consumption needs at least one fulfillment line."
    );
  }
  const normalized: InventoryReservationFulfillmentLine[] = [];
  const seenPositions = new Set<string>();
  for (const line of fulfillment) {
    const identity = inventoryStockPositionIdentity(line.from);
    if (seenPositions.has(identity)) {
      throw new Error(`Reservation fulfillment repeats position ${identity}.`);
    }
    seenPositions.add(identity);
    normalized.push({
      from: line.from,
      amount: normalizeFacadeAmount(line.amount),
    });
  }
  normalized.sort(compareReservationFulfillmentLine);
  return normalized;
}

/** Stable normalized fulfillment fingerprint. */
function reservationFulfillmentFingerprint(
  line: InventoryReservationFulfillmentLine
): string {
  return inventoryIntentFingerprint([
    inventoryStockPositionIdentity(line.from),
    inventoryAmountFingerprint(line.amount),
  ]);
}

/** Sort fulfillment lines by exact source position. */
function compareReservationFulfillmentLine(
  left: InventoryReservationFulfillmentLine,
  right: InventoryReservationFulfillmentLine
): number {
  return compareInventoryIdentityText(inventoryStockPositionIdentity(left.from), inventoryStockPositionIdentity(right.from));
}

/** Return a stable amount copy with independently measured axes sorted/rejected if duplicated. */
function normalizeFacadeAmount(amount: InventoryAmount): InventoryAmount {
  assertInventoryAmountKind(amount);
  const independent = [...amount.independent];
  independent.sort(compareIndependentAmountAxis);
  let previousAxisId: string | undefined;
  for (const measured of independent) {
    if (measured.axisId === previousAxisId) {
      throw new Error(
        `Inventory amount repeats independent axis '${measured.axisId}'.`
      );
    }
    previousAxisId = measured.axisId;
  }
  return amount.kind === InventoryAmountKind.Measured
    ? { ...amount, independent }
    : { ...amount, independent };
}

/** Stable normalized amount fingerprint. */
function inventoryAmountFingerprint(amount: InventoryAmount): string {
  const normalized = normalizeFacadeAmount(amount);
  return inventoryIntentFingerprint([
    normalized.kind,
    normalized.kind === InventoryAmountKind.Measured
      ? [normalized.primaryValue, normalized.primaryUnit]
      : [normalized.count, normalized.packagingRevisionId],
    normalized.independent.map(
      /** Turn one independent amount into collision-free fingerprint parts. */
      (measured) => [measured.axisId, measured.value, measured.unit]
    ),
  ]);
}

/** Sort independently measured amount inputs by axis identity. */
function compareIndependentAmountAxis(
  left: InventoryAmount["independent"][number],
  right: InventoryAmount["independent"][number]
): number {
  return compareInventoryIdentityText(left.axisId, right.axisId);
}

/** Build one exact multi-position issue event and prove it matches the frozen allocation. */
function createReservationConsumptionEvent(
  catalog: InventoryCatalogLookup,
  projection: InventoryReservationStockContext,
  reservation: InventoryReservation,
  input: InventoryOnceConsumeReservationInput
): InventoryEventDraft {
  if (reservation.allocations.length === 0) {
    throw new Error("Reservation must be allocated before consumption.");
  }
  const reservationItem = catalog.itemRevision(reservation.itemRevisionId);
  const reservationAxisId = reservationItem.reservationAxisId;
  const expectedByPosition = new Map<string, Quantity>();
  for (const allocation of reservation.allocations) {
    expectedByPosition.set(
      inventoryStockPositionIdentity(allocation.position),
      allocation.quantity
    );
  }
  const actualByPosition = new Map<string, Quantity>();
  const stockEffects: InventoryStockEffect[] = [];
  for (const line of input.fulfillment) {
    const identity = inventoryStockPositionIdentity(line.from);
    const expected = expectedByPosition.get(identity);
    if (expected === undefined) {
      throw new Error(
        `Fulfillment position ${identity} was not allocated to this reservation.`
      );
    }
    if (
      reservation.allowExpiredStock !== true &&
      projection.isExpiredAt(line.from, input.occurredAtEpochMs)
    ) {
      throw new Error(
        "Reservation fulfillment cannot use stock past its lot/placement-ancestor use-by unless the claim explicitly permits it."
      );
    }
    const item = catalog.itemRevision(line.from.itemRevisionId);
    if (item.itemId !== line.from.itemId) {
      throw new Error("Fulfillment position item/revision do not match.");
    }
    const resolved = resolveInventoryAmount(catalog, item, line.amount);
    if (resolved.packaging === undefined) {
      if (line.from.packagingRevisionId !== undefined) {
        throw new Error("Intact packaged fulfillment must use packageAmount.");
      }
    } else if (
      line.from.packagingRevisionId !== resolved.packaging.revisionId
    ) {
      throw new Error(
        "Fulfillment package amount differs from exact allocated package revision."
      );
    }
    const reservationAxis = catalog.measurementAxis(item, reservationAxisId);
    if (reservationAxis.unit !== reservation.requested.unit) {
      throw new Error(
        "Allocated item revision uses an incompatible reservation-axis unit."
      );
    }
    const actual = inventoryMeasurementAt(
      resolved.measurements,
      reservationAxisId,
      reservationAxis.unit
    );
    actualByPosition.set(identity, actual);
    stockEffects.push({
      itemRevisionId: item.revisionId,
      position: line.from,
      measurementsDelta: negateInventoryMeasurements(resolved.measurements),
      evidence: {
        transactedMeasurements: resolved.measurements,
        ...(resolved.packaging === undefined
          ? {}
          : { packagingRevisionId: resolved.packaging.revisionId }),
        ...(resolved.packageCount === undefined
          ? {}
          : { packageCount: String(resolved.packageCount) }),
      },
      metadata: { reservationId: reservation.reservationId },
    });
  }
  for (const [identity, expected] of expectedByPosition) {
    const actual = actualByPosition.get(identity);
    if (actual === undefined || !quantityEq(actual, expected)) {
      throw new Error(
        `Fulfillment does not exactly match reservation allocation at ${identity}.`
      );
    }
  }
  return defineInventoryEvent({
    catalog,
    event: {
      eventId: inventoryEventIdForOperation(input.operationId),
      operationId: input.operationId,
      kind: InventoryEventKind.Issue,
      occurredAtEpochMs: input.occurredAtEpochMs,
      stockEffects,
      traceabilityChanges: [],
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
      metadata: {
        ...(input.metadata ?? {}),
        reservationId: reservation.reservationId,
      },
    },
  });
}

/** Structural amount line accepted by a validated parent/child group. */
export interface InventoryAmountLineRead {
  /** Exact measured or package amount represented by this line. */
  readonly amount: InventoryAmount;
  /** Frozen revision interpreting the amount. */
  readonly itemRevisionId: string;
}

/** Inputs for validating one non-empty group of amount-bearing command lines. */
export interface DefineInventoryAmountLineGroupInput<
  TLine extends InventoryAmountLineRead
> {
  /** Retained catalogue resolving every line. */
  readonly catalog: InventoryCatalogLookup;
  /** Stable item shared by the parent and every line. */
  readonly itemId: string;
  /** Frozen revision governing the parent amount. */
  readonly expectedItemRevisionId: string;
  /** Exact parent amount represented by all child lines. */
  readonly expectedAmount: InventoryAmount;
  /** Non-empty exact child command lines. */
  readonly lines: readonly TLine[];
  /** Optional diagnostic context for conservation failures. */
  readonly label?: string;
}

/** Validate one exact parent/child amount-line group while preserving the caller's generic line subtype. */
export function defineInventoryAmountLineGroup<
  TLine extends InventoryAmountLineRead
>({
  catalog,
  itemId,
  expectedItemRevisionId,
  expectedAmount,
  lines,
  label = "Inventory amount line group",
}: DefineInventoryAmountLineGroupInput<TLine>): readonly TLine[] {
  assertInventoryAmountSum({
    catalog,
    itemId,
    expectedItemRevisionId,
    expectedAmount,
    lines,
    label,
  });
  // This helper groups application-owned generic lines; copying the array must not erase subtype behavior.
  return [...lines];
}

/** Flatten already-validated generic amount-line groups while preserving each application-owned line. */
export function combineInventoryAmountLineGroups<
  TLine extends InventoryAmountLineRead
>(groups: readonly (readonly TLine[])[]): readonly TLine[] {
  const lines: TLine[] = [];
  for (const group of groups) {
    for (const line of group) lines.push(line);
  }
  return lines;
}

/** Snapshot one policy request's documented kernel fields without traversing opaque structural extensions. */
function snapshotInventoryPolicyBatchRequest(
  request: InventoryOncePolicyBatchRequest
): InventoryOncePolicyBatchRequest {
  return {
    requestId: request.requestId,
    selector: normalizeInventoryStockSelector(request.selector),
    amount: snapshotInventoryPolicyAmount(request.amount),
    method: request.method,
    ...(request.groupId === undefined ? {} : { groupId: request.groupId }),
    ...(request.itemRevisionId === undefined
      ? {}
      : { itemRevisionId: request.itemRevisionId }),
    ...(request.allowExpiredLots === undefined
      ? {}
      : { allowExpiredLots: request.allowExpiredLots }),
    ...(request.deficitPosition === undefined
      ? {}
      : { deficitPosition: snapshotInventoryPolicyDeficitPosition(request.deficitPosition) }),
  };
}

/** Snapshot one exact policy amount using only the public amount contract. */
function snapshotInventoryPolicyAmount(amount: InventoryAmount): InventoryAmount {
  const independent = amount.independent.map(
    /** Copy one independently measured axis into kernel-owned request state. */
    (entry) => ({ axisId: entry.axisId, value: entry.value, unit: entry.unit })
  );
  return amount.kind === InventoryAmountKind.Measured
    ? {
        kind: amount.kind,
        primaryValue: amount.primaryValue,
        primaryUnit: amount.primaryUnit,
        independent,
      }
    : {
        kind: amount.kind,
        count: amount.count,
        packagingRevisionId: amount.packagingRevisionId,
        independent,
      };
}

/** Snapshot one optional deficit position using only the public position-input contract. */
function snapshotInventoryPolicyDeficitPosition(
  position: InventoryStockPositionInput
): InventoryStockPositionInput {
  return {
    itemId: position.itemId,
    ...(position.placementNodeId === undefined ? {} : { placementNodeId: position.placementNodeId }),
    ...(position.whereaboutsId === undefined ? {} : { whereaboutsId: position.whereaboutsId }),
    ...(position.whereaboutsState === undefined ? {} : { whereaboutsState: position.whereaboutsState }),
    ...(position.lastPlacementNodeId === undefined ? {} : { lastPlacementNodeId: position.lastPlacementNodeId }),
    ...(position.detachedAtEpochMs === undefined ? {} : { detachedAtEpochMs: position.detachedAtEpochMs }),
    ...(position.missingAtEpochMs === undefined ? {} : { missingAtEpochMs: position.missingAtEpochMs }),
    ...(position.lotId === undefined ? {} : { lotId: position.lotId }),
    ...(position.serialId === undefined ? {} : { serialId: position.serialId }),
    ...(position.packagingRevisionId === undefined
      ? {}
      : { packagingRevisionId: position.packagingRevisionId }),
    ...(position.statusId === undefined ? {} : { statusId: position.statusId }),
    ...(position.ownerId === undefined ? {} : { ownerId: position.ownerId }),
    ...(position.custodianId === undefined ? {} : { custodianId: position.custodianId }),
    ...(position.dispositionAuthorityId === undefined
      ? {}
      : { dispositionAuthorityId: position.dispositionAuthorityId }),
    ...(position.qualifiedDimensions === undefined
      ? {}
      : {
          qualifiedDimensions: position.qualifiedDimensions.map(
            /** Copy one caller-owned qualified dimension into request-owned position state. */
            (dimension) => ({
              dimensionId: dimension.dimensionId,
              valueId: dimension.valueId,
            })
          ),
        }),
  };
}

/** One validated policy-request group belonging to a single application reference. */
export interface InventoryPolicyBatchRequestGroup {
  /** Stable application reference echoed only for allocation partitioning. */
  readonly reference: string;
  /** Non-empty exact native requests whose amounts conserve the parent declaration. */
  readonly requests: readonly InventoryOncePolicyBatchRequest[];
  /** Frozen request-to-reference lookup used by generic allocation reads. */
  readonly referenceByRequestId: ReadonlyMap<string, string>;
}

/** Combined validated policy requests plus their generic allocation references. */
export interface InventoryPolicyBatchRequestSet {
  /** Ordered requests ready for one native policy batch. */
  readonly requests: readonly InventoryOncePolicyBatchRequest[];
  /** Exact request-to-application reference lookup. */
  readonly referenceByRequestId: ReadonlyMap<string, string>;
}

/** Inputs for proving one application request group conserves its parent amount. */
export interface DefineInventoryPolicyBatchRequestGroupInput {
  /** Retained catalogue resolving every request amount. */
  readonly catalog: InventoryCatalogLookup;
  /** Stable item identity shared by the parent and every request. */
  readonly itemId: string;
  /** Frozen revision governing the parent amount. */
  readonly expectedItemRevisionId: string;
  /** Exact parent amount represented by all requests together. */
  readonly expectedAmount: InventoryAmount;
  /** Stable application reference used only to partition returned allocation evidence. */
  readonly reference: string;
  /** Non-empty exact native requests. */
  readonly requests: readonly InventoryOncePolicyBatchRequest[];
  /** Optional diagnostic context for conservation failures. */
  readonly label?: string;
}

/** Define one exact policy-request group and freeze its allocation-read reference. */
export function defineInventoryPolicyBatchRequestGroup({
  catalog,
  itemId,
  expectedItemRevisionId,
  expectedAmount,
  reference,
  requests,
  label = "Inventory policy request group",
}: DefineInventoryPolicyBatchRequestGroupInput): InventoryPolicyBatchRequestGroup {
  if (reference.trim().length === 0) {
    throw new Error("Inventory policy allocation reference must not be empty.");
  }
  if (requests.length === 0) {
    throw new Error(`${label} needs at least one request.`);
  }
  const requestIds = new Set<string>();
  for (const request of requests) {
    if (request.requestId.trim().length === 0) {
      throw new Error("Inventory policy batch requestId must not be empty.");
    }
    if (requestIds.has(request.requestId)) {
      throw new Error(
        `Inventory policy request group repeats requestId '${request.requestId}'.`
      );
    }
    requestIds.add(request.requestId);
    const selector = normalizeInventoryStockSelector(request.selector);
    if (selector.itemId !== itemId) {
      throw new Error(
        `Inventory policy request '${request.requestId}' belongs to another item.`
      );
    }
    const itemRevisionId = request.itemRevisionId ?? expectedItemRevisionId;
    const item = catalog.itemRevision(itemRevisionId);
    if (item.itemId !== itemId) {
      throw new Error(
        `Inventory policy request '${request.requestId}' uses a revision from another item.`
      );
    }
    if (
      selector.itemRevisionIds !== undefined &&
      !selector.itemRevisionIds.includes(itemRevisionId)
    ) {
      throw new Error(
        `Inventory policy request '${request.requestId}' selector excludes its frozen item revision.`
      );
    }
  }
  assertInventoryAmountSum({
    catalog,
    itemId,
    expectedItemRevisionId,
    expectedAmount,
    lines: requests.map(
      /** Retain only the exact amount and frozen revision needed for conservation. */
      (request) => ({
        itemRevisionId: request.itemRevisionId ?? expectedItemRevisionId,
        amount: request.amount,
      })
    ),
    label,
  });
  /** Owned request snapshots whose documented kernel fields cannot be rewritten by the caller. */
  const retainedRequests: InventoryOncePolicyBatchRequest[] = [];
  for (const request of requests) {
    retainedRequests.push(snapshotInventoryPolicyBatchRequest(request));
  }
  return {
    reference,
    requests: retainedRequests,
    referenceByRequestId: new Map(
      retainedRequests.map(
        /** Freeze one native request identity to its application result reference. */
        (request) => [request.requestId, reference]
      )
    ),
  };
}

/** Combine validated request groups while rejecting request identities shared across groups. */
export function combineInventoryPolicyBatchRequestGroups(
  groups: readonly InventoryPolicyBatchRequestGroup[]
): InventoryPolicyBatchRequestSet {
  const requests: InventoryOncePolicyBatchRequest[] = [];
  const referenceByRequestId = new Map<string, string>();
  for (const group of groups) {
    for (const request of group.requests) {
      if (referenceByRequestId.has(request.requestId)) {
        throw new Error(
          `Inventory policy batch repeats requestId '${request.requestId}'.`
        );
      }
      /** Own the documented request fields without imposing cloneability on structural application extensions. */
      const retainedRequest = snapshotInventoryPolicyBatchRequest(request);
      requests.push(retainedRequest);
      const reference = group.referenceByRequestId.get(request.requestId);
      if (reference === undefined) {
        throw new Error(
          `Inventory policy request group lost request '${request.requestId}'.`
        );
      }
      referenceByRequestId.set(request.requestId, reference);
    }
  }
  return { requests, referenceByRequestId };
}

/** Minimal policy allocation shape accepted by the generic application-reference index. */
export interface InventoryPolicyBatchAllocationRead {
  /** Stable native request identity returned by the policy batch. */
  readonly requestId: string;
  /** Exact selected positions and amounts for this request. */
  readonly lines: readonly InventoryOncePolicyBatchAllocationLine[];
}

/** Index native policy allocations by an application-supplied reference without rebuilding allocation truth. */
export function inventoryPolicyBatchAllocationLinesByReference(
  allocations: readonly InventoryPolicyBatchAllocationRead[],
  referenceByRequestId: ReadonlyMap<string, string>
): ReadonlyMap<string, readonly InventoryOncePolicyBatchAllocationLine[]> {
  const result = new Map<string, InventoryOncePolicyBatchAllocationLine[]>();
  for (const allocation of allocations) {
    const reference = referenceByRequestId.get(allocation.requestId);
    if (reference === undefined) {
      throw new Error(
        `Inventory policy batch returned unknown request '${allocation.requestId}'.`
      );
    }
    const lines = result.get(reference) ?? [];
    for (const line of allocation.lines) lines.push(line);
    result.set(reference, lines);
  }
  return result;
}

/** Private implementation of movement-safe physical-count commands. */
class InventoryOnceCountsImplementation implements InventoryOnceCountsApi {
  /** Owning façade. */
  private readonly owner: InventoryOnce;

  /** Bind count commands to one façade. */
  constructor(owner: InventoryOnce) {
    this.owner = owner;
  }

  /** Publish the exact observation and optional adjustment under one retry identity. */
  async replaceAbsolute(
    input: InventoryOnceReplaceAbsoluteCountInput
  ): Promise<InventoryOnceCountResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    if (!input.operationId.trim()) throw new Error("Absolute count operationId must not be empty.");
    const requestedSelector = normalizeInventoryStockSelector(input.selector);
    const fallbackPosition =
      input.positionWhenEmpty === undefined
        ? undefined
        : normalizeInventoryStockPositionKey(input.positionWhenEmpty);
    const intentFingerprint = absoluteCountIntentFingerprint(
      input,
      requestedSelector,
      fallbackPosition
    );
    return commitAbsoluteCount({
      internals,
      input,
      requestedSelector,
      ...(fallbackPosition === undefined ? {} : { fallbackPosition }),
      intentFingerprint,
    });
  }

  /** Open one count snapshot at the current durable event sequence. */
  async start(
    input: InventoryOnceStartCountInput
  ): Promise<InventoryOnceCountResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    const selector = normalizeInventoryStockSelector(input.selector);
    const fingerprint = inventoryIntentFingerprint([
      "count-start",
      input.countId,
      input.operationId,
      input.itemRevisionId ?? null,
      inventoryStockSelectorIdentity(selector),
      input.startedAtEpochMs,
      input.actorId ?? null,
      input.sourceReference ?? null,
      inventoryMetadataFingerprint(input.metadata),
    ]);
    const result = await runInventoryCountOperation({
      ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }),
      storage: internals.storage,
      catalogKeys: [...inventoryCatalogKeysForSelector(selector), ...(input.itemRevisionId === undefined ? [] : [{ kind: InventoryCatalogRecordKind.ItemRevision, id: input.itemRevisionId }])],
      countId: input.countId,
      operationId: input.operationId,
      intentFingerprint: fingerprint,
      clock: internals.clock,
      deficitPolicy: internals.deficitPolicy,
      /** Freeze the count's snapshot sequence from the current published event stream. */
      plan: async ({ catalog, book, recordSequence, recordedAtEpochMs }) => {
        assertInventoryLifecycleTimeWasRecorded(
          input.startedAtEpochMs,
          recordedAtEpochMs,
          "count start"
        );
        const started = startInventoryCount({
          catalog,
          projection: { lastRecordSequence: recordSequence },
          book,
          countId: input.countId,
          operationId: input.operationId,
          selector,
          startedAtEpochMs: input.startedAtEpochMs,
          ...(input.itemRevisionId === undefined
            ? {}
            : { itemRevisionId: input.itemRevisionId }),
          ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
          ...(input.sourceReference === undefined
            ? {}
            : { sourceReference: input.sourceReference }),
          ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
        });
        return {
          countResult: started,
          countId: input.countId,
        };
      },
    });
    return result;
  }

  /** Record one complete observation without changing physical stock. */
  async observe(
    input: InventoryOnceObserveCountInput
  ): Promise<InventoryOnceCountResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    const observations = normalizeFacadeCountObservations(input.observations);
    const fingerprint = inventoryIntentFingerprint([
      "count-observe",
      input.countId,
      input.observedAtEpochMs,
      observations.map(countObservationFingerprint),
    ]);
    const result = await runInventoryCountOperation({
      ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }),
      storage: internals.storage,
      catalogKeys: inventoryCatalogKeysForStockLines(observations.map(/** Pin observed stock to its exact counted revision. */ ({ position }) => ({ position, itemRevisionId: position.itemRevisionId }))),
      countId: input.countId,
      operationId: input.operationId,
      intentFingerprint: fingerprint,
      clock: internals.clock,
      deficitPolicy: internals.deficitPolicy,
      /** Record the observation against the current count row and bounded event sequence. */
      plan: async ({ catalog, book, recordSequence, recordedAtEpochMs }) => {
        assertInventoryLifecycleTimeWasRecorded(
          input.observedAtEpochMs,
          recordedAtEpochMs,
          "count observation"
        );
        const observed = observeInventoryCount({
          catalog,
          projection: { lastRecordSequence: recordSequence },
          book,
          operationId: input.operationId,
          countId: input.countId,
          observedAtEpochMs: input.observedAtEpochMs,
          observations,
        });
        return {
          countResult: observed,
          countId: input.countId,
        };
      },
    });
    return result;
  }

  /** Review the same command against a coherent publication without completing the sheet. */
  async planReconciliation(input: InventoryOnceReconcileCountInput): Promise<InventoryCountReconciliationPreview> {
    return runInventoryCountOperation(this.reconciliationCommand(input), "preview");
  }

  /** Reconcile only the discrepancy that existed at physical observation time. */
  async reconcile(
    input: InventoryOnceReconcileCountInput
  ): Promise<InventoryOnceCountResult> {
    return runInventoryCountOperation(this.reconciliationCommand(input));
  }

  /** Share timing, exact scope, historical replay and prepared-discrepancy checks across both paths. */
  private reconciliationCommand(input: InventoryOnceReconcileCountInput): CommitInventoryCountOperationInput {
    const internals = requireInventoryOnceInternals(this.owner);
    const fingerprint = inventoryIntentFingerprint([
      "count-reconcile",
      input.countId,
      input.completedAtEpochMs,
      input.actorId ?? null,
      input.reason ?? null,
    ]);
    return {
      ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }),
      storage: internals.storage,
      countId: input.countId,
      operationId: input.operationId,
      intentFingerprint: fingerprint,
      clock: internals.clock,
      deficitPolicy: internals.deficitPolicy,
      /** Derive and freeze the observation-time discrepancy plus terminal count row together. */
      plan: async ({ reconciliationEvidence, book, recordedAtEpochMs }) => {
        assertInventoryLifecycleTimeWasRecorded(
          input.completedAtEpochMs,
          recordedAtEpochMs,
          "count reconciliation"
        );
        const count = inventorySparseRecordValue(book.counts, input.countId);
        if (count === undefined) throw new Error("Unknown inventory count.");
        const plan = planInventoryCountReconciliation({
          ...await reconciliationEvidence(count),
          deficitPolicy: internals.deficitPolicy,
          book,
          operationId: input.operationId,
          countId: input.countId,
          completedAtEpochMs: input.completedAtEpochMs,
          ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        });
        const completed = completeInventoryCount({
          book,
          operationId: input.operationId,
          countId: input.countId,
          intentFingerprint: plan.intentFingerprint,
          completedAtEpochMs: input.completedAtEpochMs,
          ...(plan.event === undefined
            ? {}
            : { reconciliationEventId: plan.event.eventId }),
        });
        return {
          ...(plan.event === undefined ? {} : { event: plan.event }),
          countResult: completed,
          countId: input.countId,
        };
      },
    };
  }

  /** Abandon one non-terminal count without changing physical stock. */
  async abandon(
    input: InventoryOnceAbandonCountInput
  ): Promise<InventoryOnceCountResult> {
    const internals = requireInventoryOnceInternals(this.owner);
    const fingerprint = inventoryIntentFingerprint([
      "count-abandon",
      input.countId,
      input.occurredAtEpochMs,
      input.reason,
    ]);
    const result = await runInventoryCountOperation({
      ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }),
      storage: internals.storage,
      countId: input.countId,
      operationId: input.operationId,
      intentFingerprint: fingerprint,
      clock: internals.clock,
      deficitPolicy: internals.deficitPolicy,
      /** Mark the current non-terminal count abandoned without touching stock. */
      plan: ({ book, recordedAtEpochMs }) => {
        assertInventoryLifecycleTimeWasRecorded(
          input.occurredAtEpochMs,
          recordedAtEpochMs,
          "count abandonment"
        );
        const abandoned = abandonInventoryCount({
          ...input,
          book,
        });
        return {
          countResult: abandoned,
          countId: input.countId,
        };
      },
    });
    return result;
  }
}

/** Inputs for a single exact-bucket publication. */
interface CommitAbsoluteCountInput {
  /** Private façade dependencies used by the normal lifecycle planners. */
  readonly internals: InventoryOnceInternals;
  /** Complete public one-call command. */
  readonly input: InventoryOnceReplaceAbsoluteCountInput;
  /** Normalized candidate scope supplied by the caller. */
  readonly requestedSelector: InventoryStockSelector;
  /** Exact fallback bucket used only when the candidate scope is currently empty. */
  readonly fallbackPosition?: InventoryStockPositionKey;
  /** Stable complete caller-intent fingerprint. */
  readonly intentFingerprint: string;
}

/** Plan the observation, price and reconciliation against one captured revision. */
async function commitAbsoluteCount({
  internals,
  input,
  requestedSelector,
  fallbackPosition,
  intentFingerprint,
}: CommitAbsoluteCountInput): Promise<InventoryOnceCountResult> {
  return runInventoryCountOperation({
    ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }),
    storage: internals.storage,
    catalogKeys: [...inventoryCatalogKeysForSelector(requestedSelector),
      ...(input.itemRevisionId === undefined ? [] : [{ kind: InventoryCatalogRecordKind.ItemRevision, id: input.itemRevisionId }]),
      ...inventoryCatalogKeysForStockLines(fallbackPosition === undefined ? [] : [{ position: fallbackPosition, itemRevisionId: fallbackPosition.itemRevisionId }])],
    countId: input.countId,
    operationId: input.operationId,
    intentFingerprint,
    clock: internals.clock,
    deficitPolicy: internals.deficitPolicy,
    /** Resolve the exact bucket against the same revision used to publish the adjustment. */
    plan: async ({ catalog, catalogForPositions, reconciliationEvidence, book, recordSequence, placementAncestry, positions, prepareStartMetadata, recordedAtEpochMs }) => {
      assertInventoryLifecycleTimeWasRecorded(
        input.occurredAtEpochMs,
        recordedAtEpochMs,
        "absolute count start"
      );
      const item =
        input.itemRevisionId === undefined
          ? catalog.activeItem(requestedSelector.itemId)
          : catalog.itemRevision(input.itemRevisionId);
      if (item.itemId !== requestedSelector.itemId) {
        throw new Error(
          "Absolute count selector item differs from the requested item revision."
        );
      }
      if (
        requestedSelector.itemRevisionIds !== undefined &&
        !requestedSelector.itemRevisionIds.includes(item.revisionId)
      ) {
        throw new Error(
          "Absolute count selector excludes the requested item revision."
        );
      }
      const revisionSelector = normalizeInventoryStockSelector({
        ...requestedSelector,
        itemRevisionIds: [item.revisionId],
      });
      const currentPosition = findSingleNonzeroCountPosition(await positions(revisionSelector));
      const observedPosition = currentPosition ?? fallbackPosition;
      if (observedPosition === undefined) {
        throw new Error(
          "Absolute count replacement needs positionWhenEmpty when its selector has no current stock position."
        );
      }
      const ancestry = observedPosition.placementNodeId === undefined
        ? [] : await placementAncestry(observedPosition.placementNodeId);
      if (!inventoryScopedStockMatches(observedPosition, revisionSelector, ancestry)) {
        throw new Error(`Stock position ${inventoryStockPositionIdentity(observedPosition)} is outside the declared selector.`);
      }
      catalog = await catalogForPositions([observedPosition]);
      assertAbsoluteCountPositionMatchesItem(
        catalog,
        item,
        observedPosition
      );
      const exactSelector = exactCountSelectorForPosition(
        item,
        observedPosition
      );
      if (inventorySparseRecordValue(book.counts, input.countId) !== undefined) {
        throw new Error(`Inventory count '${input.countId}' already exists.`);
      }
      // Use the same observation rules as a staff count. No intermediate row or operation is stored.
      const snapshot: InventoryCount = {
        countId: input.countId,
        operationId: input.operationId,
        itemRevisionId: item.revisionId,
        selector: exactSelector,
        absolutePosition: observedPosition,
        startedAtEpochMs: input.occurredAtEpochMs,
        snapshotRecordSequence: recordSequence,
        status: InventoryCountStatus.Started,
        observations: [],
        ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
        ...(input.sourceReference === undefined ? {} : { sourceReference: input.sourceReference }),
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      };
      const observed: InventoryCount = {
        ...snapshot,
        status: InventoryCountStatus.Observed,
        observedAtEpochMs: input.occurredAtEpochMs,
        observedThroughRecordSequence: recordSequence,
        observations: normalizeCountObservations(catalog, snapshot, input.observedMeasurements === undefined
          ? [] : [{ position: observedPosition, measurements: input.observedMeasurements }]),
      };
      const { event } = planInventoryCountReconciliation({
        ...await reconciliationEvidence(observed),
        deficitPolicy: internals.deficitPolicy,
        // The planner needs only this observation. Keep the caller's real book for the final delta.
        book: { counts: { [input.countId]: observed }, operations: book.operations },
        operationId: input.operationId,
        countId: input.countId,
        completedAtEpochMs: input.occurredAtEpochMs,
        ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      });
      const pricing = await prepareStartMetadata(snapshot, event);
      const countResult = recordInventoryCountCompletion({
        book,
        operationId: input.operationId,
        countId: input.countId,
        intentFingerprint,
        completedAtEpochMs: input.occurredAtEpochMs,
        ...(event === undefined ? {} : { reconciliationEventId: event.eventId }),
      }, pricing === undefined ? observed : { ...observed, metadata: { ...observed.metadata, ...pricing } });
      return { countResult, countId: input.countId, ...(event === undefined ? {} : { event }) };
    },
  });
}

/** Return the only current non-zero bucket in a count scope, or fail if it is ambiguous. */
function findSingleNonzeroCountPosition(
  positions: readonly InventoryStockPosition[]
): InventoryStockPositionKey | undefined {
  let found: InventoryStockPositionKey | undefined;
  for (const position of positions) {
    if (inventoryMeasurementsAreZero(position.measurements)) continue;
    if (found !== undefined) {
      throw new Error(
        "Absolute count replacement selector resolves to more than one current stock position."
      );
    }
    found = position.key;
  }
  return found;
}

/** Validate one selected exact bucket against its frozen item/package definitions. */
function assertAbsoluteCountPositionMatchesItem(
  catalog: InventoryCatalogLookup,
  item: InventoryItemDefinitionRevision,
  position: InventoryStockPositionKey
): void {
  if (
    position.itemId !== item.itemId ||
    position.itemRevisionId !== item.revisionId
  ) {
    throw new Error(
      "Absolute count position differs from its frozen item revision."
    );
  }
  assertPositionMatchesItem(item, position);
  const packagingRevisionId = position.packagingRevisionId;
  if (packagingRevisionId === undefined) return;
  const packaging = catalog.packagingRevision(packagingRevisionId);
  if (
    packaging.itemId !== item.itemId ||
    packaging.itemRevisionId !== item.revisionId
  ) {
    throw new Error(
      "Absolute count position package differs from its frozen item revision."
    );
  }
}

/** Build finite selector fields for an exact bucket; its transfer partition remains in the separately retained identity. */
function exactCountSelectorForPosition(
  item: InventoryItemDefinitionRevision,
  rawPosition: InventoryStockPositionKey
): InventoryStockSelector {
  const position = normalizeInventoryStockPositionKey(rawPosition);
  const valueByDimensionId = new Map<string, string>();
  for (const dimension of position.qualifiedDimensions ?? []) {
    valueByDimensionId.set(dimension.dimensionId, dimension.valueId);
  }
  const qualifiedDimensions: InventoryQualifiedDimensionConstraint[] = [];
  for (const definition of item.qualifiedDimensions) {
    const valueId = valueByDimensionId.get(definition.dimensionId);
    qualifiedDimensions.push(
      valueId === undefined
        ? {
            dimensionId: definition.dimensionId,
            kind: InventoryOptionalIdentityConstraintKind.Absent,
          }
        : {
            dimensionId: definition.dimensionId,
            kind: InventoryOptionalIdentityConstraintKind.Allowed,
            valueIds: [valueId],
          }
    );
  }
  return normalizeInventoryStockSelector({
    itemId: position.itemId,
    itemRevisionIds: [position.itemRevisionId],
    placement: exactOptionalIdentityConstraint(position.placementNodeId),
    whereabouts: exactOptionalIdentityConstraint(position.whereaboutsId),
    ...(position.whereaboutsState === undefined
      ? {}
      : { whereaboutsStates: [position.whereaboutsState] }),
    lot: exactOptionalIdentityConstraint(position.lotId),
    serial: exactOptionalIdentityConstraint(position.serialId),
    packagingRevision: exactOptionalIdentityConstraint(
      position.packagingRevisionId
    ),
    status: exactOptionalIdentityConstraint(position.statusId),
    owner: exactOptionalIdentityConstraint(position.ownerId),
    custodian: exactOptionalIdentityConstraint(position.custodianId),
    dispositionAuthority: exactOptionalIdentityConstraint(
      position.dispositionAuthorityId
    ),
    ...(qualifiedDimensions.length === 0 ? {} : { qualifiedDimensions }),
  });
}

/** Build one exact allowed-value or explicit-absence selector rule. */
function exactOptionalIdentityConstraint(
  value: string | undefined
): InventoryOptionalIdentityConstraint {
  return value === undefined
    ? { kind: InventoryOptionalIdentityConstraintKind.Absent }
    : {
        kind: InventoryOptionalIdentityConstraintKind.Allowed,
        valueIds: [value],
      };
}

/** Freeze every caller-visible absolute-count field under the single durable operation. */
function absoluteCountIntentFingerprint(
  input: InventoryOnceReplaceAbsoluteCountInput,
  requestedSelector: InventoryStockSelector,
  fallbackPosition: InventoryStockPositionKey | undefined
): string {
  return inventoryIntentFingerprint([
    "absolute-count-replacement",
    input.operationId,
    input.countId,
    input.itemRevisionId ?? null,
    inventoryStockSelectorIdentity(requestedSelector),
    fallbackPosition === undefined
      ? null
      : inventoryStockPositionIdentity(fallbackPosition),
    input.occurredAtEpochMs,
    input.observedMeasurements === undefined
      ? null
      : inventoryMeasurementsFingerprint(input.observedMeasurements),
    input.actorId ?? null,
    input.sourceReference ?? null,
    input.reason ?? null,
    inventoryMetadataFingerprint(input.metadata),
  ]);
}

/** Normalize physical-count observations for stable retries before durable begin. */
function normalizeFacadeCountObservations(
  observations: readonly InventoryCountObservationLine[]
): readonly InventoryCountObservationLine[] {
  const normalized = [...observations];
  normalized.sort(compareCountObservationLine);
  let previousPositionId: string | undefined;
  for (const observation of normalized) {
    const positionId = inventoryStockPositionIdentity(observation.position);
    if (positionId === previousPositionId) {
      throw new Error(`Count observation repeats position ${positionId}.`);
    }
    previousPositionId = positionId;
  }
  return normalized;
}

/** Stable count-observation fingerprint. */
function countObservationFingerprint(
  observation: InventoryCountObservationLine
): string {
  return inventoryIntentFingerprint([
    inventoryStockPositionIdentity(observation.position),
    inventoryMeasurementsFingerprint(observation.measurements),
  ]);
}

/** Sort count observations by exact stock-position identity. */
function compareCountObservationLine(
  left: InventoryCountObservationLine,
  right: InventoryCountObservationLine
): number {
  return compareInventoryIdentityText(inventoryStockPositionIdentity(left.position), inventoryStockPositionIdentity(right.position));
}

/** Private implementation of explicit association traceability verbs. */
class InventoryOnceTraceabilityImplementation
  implements InventoryOnceTraceabilityApi
{
  /** Owning façade. */
  private readonly owner: InventoryOnce;

  /** Bind graph commands to one façade. */
  constructor(owner: InventoryOnce) {
    this.owner = owner;
  }

  /** Add one durable association/installation relationship. */
  async associate(
    input: InventoryOnceRelationInput
  ): Promise<InventoryOnceEventResult> {
    return this.commitRelation(
      input,
      InventoryTraceabilityRelationAction.Add,
      InventoryTraceabilityRelationKind.Association
    );
  }

  /** Remove one reversible association/installation relationship. */
  async disassociate(
    input: InventoryOnceRelationInput
  ): Promise<InventoryOnceEventResult> {
    return this.commitRelation(
      input,
      InventoryTraceabilityRelationAction.Remove,
      InventoryTraceabilityRelationKind.Association
    );
  }

  /** Publish exact relation intent through the shared native or canonical event owner. */
  private async commitRelation(
    input: InventoryOnceRelationInput,
    action: InventoryTraceabilityRelationAction,
    kind: InventoryTraceabilityRelationKind
  ): Promise<InventoryOnceEventResult> {
    return commitInventoryPhysicalCommand({
      owner: this.owner, kind: "traceability", header: input, lines: [],
      extraIntent: [
        action, kind, inventoryTraceabilityNodeIdentity(input.from),
        inventoryTraceabilityNodeIdentity(input.to),
      ],
      /** Preserve relation normalization without introducing catalogue dependencies for graph endpoints. */
      buildEvent: (catalog) => createInventoryTraceabilityEvent({
        ...input, catalog, changes: [{ action, kind, from: input.from, to: input.to }],
      }),
    });
  }
}


/** Filter current unresolved whereabouts truth without requiring one item-scoped selector. */
function findInventoryWhereaboutsPositions(
  projection: InventoryWhereaboutsPositionReadState,
  input: InventoryOnceWhereaboutsQuery
): readonly InventoryStockPosition[] {
  const itemIds = normalizeOptionalInventoryWhereaboutsIdentitySet(
    input.itemIds,
    "whereabouts itemIds"
  );
  const whereaboutsIds = normalizeOptionalInventoryWhereaboutsIdentitySet(
    input.whereaboutsIds,
    "whereabouts whereaboutsIds"
  );
  const lastPlacementNodeIds = normalizeOptionalInventoryWhereaboutsIdentitySet(
    input.lastPlacementNodeIds,
    "whereabouts lastPlacementNodeIds"
  );
  if (input.detachedBeforeEpochMs !== undefined) {
    assertInventoryEpochMilliseconds(
      input.detachedBeforeEpochMs,
      "whereabouts detachedBeforeEpochMs"
    );
  }
  if (input.missingBeforeEpochMs !== undefined) {
    assertInventoryEpochMilliseconds(
      input.missingBeforeEpochMs,
      "whereabouts missingBeforeEpochMs"
    );
  }
  const states = input.states === undefined ? undefined : new Set(input.states);
  if (states !== undefined) {
    if (states.size === 0) {
      throw new Error("Whereabouts states must be omitted instead of empty.");
    }
    for (const state of states) {
      if (
        state !== InventoryStockWhereaboutsState.Detached &&
        state !== InventoryStockWhereaboutsState.Missing
      ) {
        throw new Error("Whereabouts query contains an unknown state.");
      }
    }
  }
  // Exact cohorts and item filters are already backed by private indexes:
  // avoid scanning unrelated warehouse stock just to answer a narrow query.
  let candidates: readonly InventoryStockPosition[];
  if (whereaboutsIds !== undefined) {
    const selected: InventoryStockPosition[] = [];
    for (const whereaboutsId of whereaboutsIds) {
      const positionIds =
        inventorySparseRecordValue(
          projection.positionIdsByWhereaboutsId,
          whereaboutsId
        ) ?? [];
      for (const positionId of positionIds) {
        const position = inventorySparseRecordValue(
          projection.positions,
          positionId
        );
        if (
          position === undefined ||
          position.key.whereaboutsId !== whereaboutsId
        ) {
          throw new Error(
            "Whereabouts cohort-position index references invalid stock."
          );
        }
        selected.push(position);
      }
    }
    candidates = selected;
  } else if (itemIds !== undefined) {
    const selected: InventoryStockPosition[] = [];
    for (const itemId of itemIds) {
      const positionIds =
        inventorySparseRecordValue(projection.positionIdsByItemId, itemId) ?? [];
      for (const positionId of positionIds) {
        const position = inventorySparseRecordValue(
          projection.positions,
          positionId
        );
        if (position === undefined) {
          throw new Error(
            "Whereabouts item-position index references missing stock."
          );
        }
        selected.push(position);
      }
    }
    candidates = selected;
  } else {
    candidates = Object.values(projection.positions);
  }
  const result: InventoryStockPosition[] = [];
  for (const position of candidates) {
    const key = position.key;
    if (
      key.whereaboutsId === undefined ||
      key.whereaboutsState === undefined ||
      key.lastPlacementNodeId === undefined ||
      key.detachedAtEpochMs === undefined
    ) {
      continue;
    }
    if (itemIds !== undefined && !itemIds.has(key.itemId)) continue;
    if (states !== undefined && !states.has(key.whereaboutsState)) continue;
    if (whereaboutsIds !== undefined && !whereaboutsIds.has(key.whereaboutsId))
      continue;
    if (
      lastPlacementNodeIds !== undefined &&
      !lastPlacementNodeIds.has(key.lastPlacementNodeId)
    ) {
      continue;
    }
    if (
      input.detachedBeforeEpochMs !== undefined &&
      key.detachedAtEpochMs > input.detachedBeforeEpochMs
    ) {
      continue;
    }
    if (input.missingBeforeEpochMs !== undefined) {
      if (
        key.whereaboutsState !== InventoryStockWhereaboutsState.Missing ||
        key.missingAtEpochMs === undefined ||
        key.missingAtEpochMs > input.missingBeforeEpochMs
      ) {
        continue;
      }
    }
    result.push(position);
  }
  result.sort(
    /** Sort unresolved rows by canonical full position identity. */
    (left, right) =>
    compareInventoryIdentityText(
      inventoryStockPositionIdentity(left.key),
      inventoryStockPositionIdentity(right.key)
    )
  );
  return result;
}

/** Attach current filtered unresolved rows to their complete retained lifecycle provenance. */
function findCurrentInventoryWhereaboutsLifecycles(
  projection: InventoryWhereaboutsReadState,
  input: InventoryOnceWhereaboutsQuery
): readonly InventoryWhereaboutsLifecycle[] {
  const filteredPositions = findInventoryWhereaboutsPositions(projection, input);
  /** Exact current filtered rows grouped by stable lifecycle identity. */
  const positionsByWhereaboutsId = new Map<string, InventoryStockPosition[]>();
  for (const position of filteredPositions) {
    const whereaboutsId = position.key.whereaboutsId;
    if (whereaboutsId === undefined) {
      throw new Error("Filtered unresolved stock lost its whereabouts identity.");
    }
    const positions = positionsByWhereaboutsId.get(whereaboutsId) ?? [];
    positions.push(position);
    positionsByWhereaboutsId.set(whereaboutsId, positions);
  }
  const result: InventoryWhereaboutsLifecycle[] = [];
  const selectedWhereaboutsIds = new Set(positionsByWhereaboutsId.keys());
  for (const lifecycle of inventoryWhereaboutsLifecycles(
    projection,
    selectedWhereaboutsIds
  )) {
    const currentPositions = positionsByWhereaboutsId.get(
      lifecycle.whereaboutsId
    );
    if (currentPositions === undefined) continue;
    result.push({
      ...lifecycle,
      currentPositions,
      resolved: false,
    });
  }
  return result;
}

/** Normalize one optional whereabouts query identity set. */
function normalizeOptionalInventoryWhereaboutsIdentitySet(
  values: readonly string[] | undefined,
  label: string
): ReadonlySet<string> | undefined {
  if (values === undefined) return undefined;
  if (values.length === 0) {
    throw new Error(label + " must be omitted instead of empty.");
  }
  const result = new Set<string>();
  for (const value of values) {
    assertInventoryIdentity(value, label + " identity");
    result.add(value);
  }
  return result;
}

/** Private immutable implementation of one snapshot-bound public read surface. */
class InventoryOnceReadSnapshotImplementation
  implements InventoryOnceReadSnapshotApi
{
  /** Exact published world revision backing this object. */
  readonly worldRevision: number;
  /** Last retained journal record in the same published world. */
  readonly recordSequence: number;
  /** Fully published world frozen for every method. */
  private readonly world: InventoryWorldState;
  /** Exact retained catalogue from the same published world. */
  private readonly catalog: InventoryCatalog;
  /** Default lifecycle time frozen when the snapshot was created. */
  private readonly defaultAtEpochMs: number;

  /** Bind every public read helper to one coherent world/catalogue pair. */
  constructor(
    world: InventoryWorldState,
    catalog: InventoryCatalog,
    defaultAtEpochMs: number
  ) {
    this.world = world;
    this.catalog = catalog;
    this.defaultAtEpochMs = defaultAtEpochMs;
    this.worldRevision = world.revision;
    this.recordSequence = world.projection.lastRecordSequence;
  }

  /** Select dated positions from the same projection as the stock overview. */
  datedPositions(itemIds: readonly string[], atEpochMs = this.defaultAtEpochMs): readonly InventoryOnceDatedPosition[] {
    return inventoryDatedPositions(inventoryWorldStockRows(this.world, new Set(itemIds)), atEpochMs);
  }

  /** Resolve the requested physical balances and expiry from this frozen projection. */
  stockOverview(itemIds: readonly string[], atEpochMs = this.defaultAtEpochMs): InventoryOnceStockOverview {
    return inventoryWorldStockOverview(this.world, this.catalog, itemIds, atEpochMs);
  }

  /** Select lifecycle rows without copying the retained records. */
  itemWork(itemId: string, countSourceReference?: string): InventoryOnceItemWork {
    const counts: InventoryCount[] = [];
    const reservations: InventoryReservation[] = [];
    for (const count of Object.values(this.world.counts.counts)) {
      if (count.selector.itemId === itemId && (countSourceReference === undefined || count.sourceReference === countSourceReference)) counts.push(count);
    }
    for (const reservation of Object.values(this.world.reservations.reservations)) {
      if (reservation.selector.itemId === itemId) reservations.push(reservation);
    }
    return { counts, reservations };
  }

  /** Read current positions matching one broad selector. */
  positions(
    selector: InventoryStockSelector
  ): ReturnType<typeof findInventoryPositions> {
    return findInventoryPositions(this.world.projection, selector);
  }

  /** Read current detached/missing lifecycles from the frozen world. */
  whereabouts(
    input: InventoryOnceWhereaboutsQuery = {}
  ): readonly InventoryWhereaboutsLifecycle[] {
    return findCurrentInventoryWhereaboutsLifecycles(
      this.world.projection,
      input
    );
  }

  /** Read complete current/resolved whereabouts history from the frozen world. */
  whereaboutsHistory(
    input: InventoryWhereaboutsHistoryQuery = {}
  ): readonly InventoryWhereaboutsLifecycle[] {
    return findInventoryWhereaboutsHistory(this.world.projection, input);
  }

  /** Query retained events from this exact frozen world. */
  events(input: InventoryEventQuery = {}): InventoryEventPage {
    return queryInventoryProjectionEvents(this.world.projection, input);
  }

  /** Read one revision-safe physical summary from the frozen world. */
  summary(selector: InventoryStockSelector): InventoryStockSummary {
    return summarizeInventoryStock({
      catalog: this.catalog,
      projection: this.world.projection,
      selector,
    });
  }

  /** Read truthful availability from the frozen world and claim book. */
  availability(
    selector: InventoryStockSelector,
    atEpochMs = this.defaultAtEpochMs
  ): InventoryAvailabilitySummary {
    return summarizeInventoryAvailability({
      catalog: this.catalog,
      projection: this.world.projection,
      reservations: this.world.reservations,
      selector,
      atEpochMs,
    });
  }

  /** Preview FIFO/FEFO allocation without consulting a newer world. */
  planAllocation(
    input: InventoryOncePlanAllocationInput
  ): InventoryPolicyAllocationPlan {
    return planInventoryAllocation({
      catalog: this.catalog,
      world: this.world,
      selector: input.selector,
      amount: input.amount,
      method: input.method,
      atEpochMs: input.atEpochMs ?? this.defaultAtEpochMs,
      ...(input.reservationAtEpochMs === undefined
        ? {}
        : { reservationAtEpochMs: input.reservationAtEpochMs }),
      ...(input.itemRevisionId === undefined
        ? {}
        : { itemRevisionId: input.itemRevisionId }),
      ...(input.allowExpiredLots === undefined
        ? {}
        : { allowExpiredLots: input.allowExpiredLots }),
      ...(input.reservationId === undefined
        ? {}
        : { reservationId: input.reservationId }),
      ...(input.allowAllocatedStock === undefined
        ? {}
        : { allowAllocatedStock: input.allowAllocatedStock }),
    });
  }

  /** List exact retained package revisions without reading storage again. */
  packagingRevisions(
    input: Omit<ListInventoryPackagingRevisionsInput, "catalog">
  ): ReturnType<typeof listInventoryPackagingRevisions> {
    return listInventoryPackagingRevisions({
      catalog: this.catalog,
      ...input,
    });
  }

  /** Read one current placement-node metadata master by exact identity. */
  placementNode(
    nodeId: string
  ): InventoryProjectedPlacementNodeDefinition | undefined {
    inventoryPlacementNodeIdentity(nodeId);
    return inventorySparseRecordValue(
      this.world.projection.placementNodes,
      nodeId
    );
  }

  /** List current placement-node metadata masters in stable identity order. */
  placementNodes(): readonly InventoryProjectedPlacementNodeDefinition[] {
    const result = Object.values(this.world.projection.placementNodes);
    result.sort(compareProjectedPlacementNodeDefinition);
    return result;
  }

  /** Read one node's current direct parent. */
  placementParent(nodeId: string): string | undefined {
    return inventoryPlacementParentNodeId(
      this.world.projection.placement,
      nodeId
    );
  }

  /** Read one node's current direct children in stable identity order. */
  placementChildren(nodeId: string): readonly string[] {
    inventoryPlacementNodeIdentity(nodeId);
    return (
      inventorySparseRecordValue(
        this.world.projection.placement.childNodeIdsByParentNodeId,
        nodeId
      ) ?? []
    );
  }

  /** Read one node followed by every current direct ancestor. */
  placementAncestry(nodeId: string): readonly string[] {
    return inventoryPlacementAncestry(
      this.world.projection.placement,
      nodeId
    );
  }

  /** Read one current item-scoped lot master by exact identity. */
  lot(
    itemId: string,
    lotId: string
  ): InventoryProjectedLotDefinition | undefined {
    return this.world.projection.lots[inventoryLotIdentity(itemId, lotId)];
  }

  /** List current lot masters in stable item/lot order. */
  lots(itemId?: string): readonly InventoryProjectedLotDefinition[] {
    return inventoryProjectedLots(this.world.projection, itemId);
  }

  /** List frozen compositions whose exact source package belongs to one item. */
  compositionRevisionsForItem(
    itemId: string
  ): readonly InventoryCompositionDefinitionRevision[] {
    const result: InventoryCompositionDefinitionRevision[] = [];
    for (const composition of this.catalog.compositionRevisions) {
      const packaging = this.catalog.packagingRevision(
        composition.sourcePackagingRevisionId
      );
      if (packaging.itemId === itemId) result.push(composition);
    }
    result.sort(compareInventoryCompositionRevision);
    return result;
  }

  /** Summarize one exact read-only collection revision from the frozen world. */
  collectionSummary(
    input: InventoryOnceCollectionSummaryInput
  ): InventoryCollectionSummary {
    return summarizeInventoryCollection({
      catalog: this.catalog,
      projection: this.world.projection,
      collectionRevisionId: input.collectionRevisionId,
      ...(input.scope === undefined ? {} : { scope: input.scope }),
    });
  }

  /** Summarize one exact fungibility revision from the frozen world. */
  fungibilitySummary(
    input: InventoryOnceFungibilitySummaryInput
  ): InventoryFungibilitySummary {
    return summarizeInventoryFungibility({
      catalog: this.catalog,
      projection: this.world.projection,
      fungibilityRevisionId: input.fungibilityRevisionId,
      ...(input.scope === undefined ? {} : { scope: input.scope }),
    });
  }

  /** Read one committed event by identity. */
  event(eventId: string): InventoryCommittedEvent | undefined {
    return inventorySparseRecordValue(this.world.projection.events, eventId);
  }

  /** Read one current reservation by identity. */
  reservation(reservationId: string): InventoryReservation | undefined {
    return inventorySparseRecordValue(this.world.reservations.reservations, reservationId);
  }

  /** Read one current physical count by identity. */
  count(countId: string): InventoryCount | undefined {
    return inventorySparseRecordValue(this.world.counts.counts, countId);
  }

  /** Check current physical stock against claims at one lifecycle time. */
  reservationFeasibility(
    atEpochMs = this.defaultAtEpochMs
  ): InventoryReservationFeasibilityReport {
    return inspectInventoryReservationFeasibility({
      catalog: this.catalog,
      projection: this.world.projection,
      book: this.world.reservations,
      atEpochMs,
    });
  }
}

/** Read one selector through the adapter-native direct-position query surface. */
async function findInventoryPositionsFromSegment(
  segment: InventorySegmentedPositionReader,
  selector: InventoryStockSelector
): Promise<ReturnType<typeof findInventoryPositions> | undefined> {
  return await segment.queryPositions(selector);
}

/** One coherent placement read; preserve stable failures and retry mixed revisions. */
async function readInventorySegmentedPlacementSnapshot<Result>(
  storage: InventorySegmentedPlacementStorageCapability & InventoryDurableStorage,
  read: (segment: InventorySegmentedPlacementReader) => InventorySegmentedResult<Result>
): Promise<Result> {
  if (storage.withInventoryReadSnapshot) {
    return storage.withInventoryReadSnapshot(/** The outer snapshot already confirms the live revision. */
      async snapshot => read(await snapshot.readPlacementSegment()));
  }
  return readInventoryPublishedSegment({
    /** Observe the adapter's current placement reader with its receiver. */
    readSegment: () => storage.readPlacementSegment(),
    read,
    kind: "placement",
    maxAttempts: 3,
  });
}

/** Private implementation of current/history reads. */
class InventoryOnceReadImplementation implements InventoryOnceReadApi {
  /** Owning façade. */
  private readonly owner: InventoryOnce;

  /** Bind reads to one façade. */
  constructor(owner: InventoryOnce) {
    this.owner = owner;
  }

  /** Freeze one coherent public read surface from exactly one published world. */
  async snapshot(): Promise<InventoryOnceReadSnapshotApi> {
    const internals = requireInventoryOnceInternals(this.owner);
    const world = await internals.storage.readWorld();
    return new InventoryOnceReadSnapshotImplementation(
      world,
      inventoryCatalogForPublishedWorld(world, internals.configuredCatalog),
      internals.clock.nowEpochMs()
    );
  }

  /** Read the latest fully published world revision. */
  async world(): Promise<InventoryWorldState> {
    const internals = requireInventoryOnceInternals(this.owner);
    return internals.storage.readWorld();
  }

  /** Bind independently selectable item views to the same optimistic attempt. */
  private itemReports(snapshot?: InventoryOnceReadSnapshot) {
    return {
      /** Resolve the chosen item under the same revision as its placement path. */
      itemDefinition: async (itemId: string, revisionId?: string) => {
        const lookup = await readInventoryCatalogForFacade(requireInventoryOnceInternals(this.owner),
          [revisionId === undefined ? { kind: InventoryCatalogRecordKind.ActiveItem, id: itemId }
            : { kind: InventoryCatalogRecordKind.ItemRevision, id: revisionId }], [], snapshot);
        const item = revisionId === undefined ? lookup.activeItem(itemId) : lookup.itemRevision(revisionId);
        if (item.itemId !== itemId) throw new Error("Item revision belongs to another item.");
        return item;
      },
      /** Use the captured reader directly, including its selector support check. */
      positions: async (selector: InventoryStockSelector) => {
        if (snapshot) {
          const rows = await findInventoryPositionsFromSegment(await snapshot.readPositionSegment(), selector);
          if (rows !== undefined) return rows;
        }
        return this.positions(selector);
      },
      /** Keep all reservation competition reads on the original cut. */
      summaryAndAvailability: (selector: InventoryStockSelector, at?: number) => this.combinedSummary(selector, at, snapshot),
      /** Read the selected lot posting. */
      lots: (id: string, ids?: readonly string[]) => snapshot?.lots?.(id, ids) ?? this.lots(id, ids),
      /** Independent exact requests share the document reader's batch. */
      placementNode: (id: string) => {
        inventoryPlacementNodeIdentity(id);
        return snapshot?.placementNode?.(id) ?? this.placementNode(id);
      },
      /** Use only the direct child index at this cut. */
      placementChildren: async (id: string) => {
        inventoryPlacementNodeIdentity(id);
        return snapshot ? (await snapshot.readPlacementSegment()).childNodeIds(id) : this.placementChildren(id);
      },
      /** Share parent paths across selected nodes. */
      placementAncestry: async (id: string) => {
        inventoryPlacementNodeIdentity(id);
        return snapshot ? (await snapshot.readPlacementSegment()).ancestry(id) : this.placementAncestry(id);
      },
      /** Push holder eligibility into the adapter when available. */
      placementNodes: (options?: InventoryPlacementNodeListOptions) =>
        snapshot?.placementNodes?.(options) ?? this.placementNodes(options),
      /** Share direct parents with ancestry walks. */
      placementParents: async (ids: readonly string[]) => {
        if (!snapshot) return this.placementParents(ids);
        for (const id of ids) inventoryPlacementNodeIdentity(id);
        return (await snapshot.readPlacementSegment()).parentNodeIds(ids);
      },
      /** Resolve count identity and retry in one batch. */
      countState: (id: string, operationId?: string) => this.selectedCount(id, operationId, snapshot),
    };
  }

  /** Keep report evidence and any accompanying façade reads on one published revision. */
  async withRevision<T>(read: (reports: InventoryOnceReports) => Promise<T>): Promise<T> {
    const { storage, clock, configuredCatalog } = requireInventoryOnceInternals(this.owner);
    if (storage.withInventoryReadSnapshot) {
      return storage.withInventoryReadSnapshot(/** Rebuild the report view on each native retry. */ async (snapshot) => {
        const head = await snapshot.readSegmentedStockHead();
        const now = clock.nowEpochMs();
        let fallback: Promise<InventoryOnceReadSnapshotApi> | undefined;
        return read({
          ...this.itemReports(snapshot),
          worldRevision: head.worldRevision,
          recordSequence: head.recordSequence,
          /** The adapter must cover every intervening revision or report a gap. */
          stockChangesSince: (revision) => revision === head.worldRevision ? new Set<string>() : snapshot.stockChangesSince?.(revision),
          /** Skip totals, revision definitions and provably undated balances. */
          datedPositions: async (itemIds, atEpochMs = now) => {
            if (!snapshot.readStockOverviewRows) return (await (fallback ??= this.snapshot())).datedPositions(itemIds, atEpochMs);
            return inventoryDatedPositions(await snapshot.readStockOverviewRows(new Set(itemIds), true), atEpochMs);
          },
          /** Use active pointers even when the item has no current balance. */
          stockOverview: async (itemIds, atEpochMs = now) => {
            assertInventoryEpochMilliseconds(atEpochMs, "atEpochMs");
            if (!snapshot.readStockOverviewRows) return (await (fallback ??= this.snapshot())).stockOverview(itemIds, atEpochMs);
            const ids = new Set(itemIds);
            const rows = await snapshot.readStockOverviewRows(ids);
            return inventoryIndexedStockOverview(snapshot, head, rows, ids, atEpochMs, configuredCatalog);
          },
          /** The publication fence covers the lifecycle books and the caller's follow-up reads. */
          itemWork: async (itemId, source) => snapshot.readItemWork
            ? snapshot.readItemWork(itemId, source)
            : (await (fallback ??= this.snapshot())).itemWork(itemId, source),
        });
      });
    }
    // The callback can also issue independent reads, so confirm the revision even on errors.
    for (let attempt = 0; attempt < 8; attempt++) {
      const snapshot = await this.snapshot();
      const { worldRevision } = snapshot;
      try {
        const result = await read({
          ...this.itemReports(),
          worldRevision,
          recordSequence: snapshot.recordSequence,
          /** A frozen world has no local repair history. */
          stockChangesSince: (revision) => revision === worldRevision ? new Set<string>() : undefined,
          /** Select expiry without materializing revision totals. */
          datedPositions: async (ids, at) => snapshot.datedPositions(ids, at),
          /** Reuse this attempt's immutable catalogue and balances. */
          stockOverview: async (ids, at) => snapshot.stockOverview(ids, at),
          /** Select work from the same publication as the balances. */
          itemWork: async (id, source) => snapshot.itemWork(id, source),
        });
        if ((await storage.readWorld()).revision === worldRevision) return result;
      } catch (error) {
        const current = await readAfterInventoryFailure(error, /** Recheck the published world. */ () => storage.readWorld());
        if (current.revision === worldRevision) throw error;
      }
    }
    throw new Error("Inventory reads could not capture a stable publication.");
  }

  /** Select dated balances at one publication without loading an entire stock overview. */
  async datedPositions(itemIds: readonly string[], atEpochMs?: number): Promise<readonly InventoryOnceDatedPosition[]> {
    if (!requireInventoryOnceInternals(this.owner).storage.withInventoryReadSnapshot) {
      return (await this.snapshot()).datedPositions(itemIds, atEpochMs);
    }
    return this.withRevision(/** Select just the dated balances. */ (reports) => reports.datedPositions(itemIds, atEpochMs));
  }

  /** Read physical balances in one batch without opening a caller-managed scope. */
  async stockOverview(itemIds: readonly string[], atEpochMs?: number): Promise<InventoryOnceStockOverview> {
    if (!requireInventoryOnceInternals(this.owner).storage.withInventoryReadSnapshot) {
      return (await this.snapshot()).stockOverview(itemIds, atEpochMs);
    }
    return this.withRevision(/** Select just this published overview. */ (reports) => reports.stockOverview(itemIds, atEpochMs));
  }

  /** Read a single item's retained count and reservation books. */
  async itemWork(itemId: string, countSourceReference?: string): Promise<InventoryOnceItemWork> {
    if (!requireInventoryOnceInternals(this.owner).storage.withInventoryReadSnapshot) {
      return (await this.snapshot()).itemWork(itemId, countSourceReference);
    }
    return this.withRevision(/** Select just this item's work. */ (reports) => reports.itemWork(itemId, countSourceReference));
  }

  /** Read matching positions from one coherent publication with bounded retries. */
  async positions(
    selector: InventoryStockSelector
  ): Promise<ReturnType<typeof findInventoryPositions>> {
    const internals = requireInventoryOnceInternals(this.owner);
    if (internals.storage.withInventoryReadSnapshot) {
      const result = await internals.storage.withInventoryReadSnapshot(/** Select positions under the outer publication fence. */
        async snapshot => findInventoryPositionsFromSegment(await snapshot.readPositionSegment(), selector));
      if (result !== undefined) return result;
    } else if (inventoryStorageSupportsSegmentedPositions(internals.storage)) {
      const segmented = await readInventorySegmentedPositionSnapshot(
        internals.storage,
        /** Resolve every index read against one stable segmented revision. */
        (segment) => findInventoryPositionsFromSegment(segment, selector)
      );
      // A coherent undefined result is the adapter's supported selector decline.
      if (segmented !== undefined) return segmented;
    }
    const world = await this.world();
    return findInventoryPositions(world.projection, selector);
  }

  /** Read current detached/missing lifecycles from one published world. */
  async whereabouts(
    input: InventoryOnceWhereaboutsQuery = {}
  ): Promise<readonly InventoryWhereaboutsLifecycle[]> {
    const { storage } = requireInventoryOnceInternals(this.owner);
    const indexed = await readInventoryScopedWhereabouts({
      storage,
      /** Discover only cohorts passing the same current item/state/time filters used for the final result. */
      currentPositions: (state) => findInventoryWhereaboutsPositions(state, input),
      ...(input.lastPlacementNodeIds === undefined ? {} : { lastPlacementNodeIds: input.lastPlacementNodeIds }),
      ...(input.whereaboutsIds === undefined ? {} : { whereaboutsIds: input.whereaboutsIds }),
      ...(input.itemIds === undefined ? {} : { itemIds: input.itemIds }),
      /** Keep current item/state/time filters with the existing semantic owner. */
      read: (state) => findCurrentInventoryWhereaboutsLifecycles(state, input),
    });
    if (indexed !== undefined) return indexed;
    return findCurrentInventoryWhereaboutsLifecycles(
      (await this.world()).projection,
      input
    );
  }

  /** Read current and resolved whereabouts history from one published world. */
  async whereaboutsHistory(
    input: InventoryWhereaboutsHistoryQuery = {}
  ): Promise<readonly InventoryWhereaboutsLifecycle[]> {
    const { storage } = requireInventoryOnceInternals(this.owner);
    const indexed = await readInventoryScopedWhereabouts({
      storage,
      ...(input.whereaboutsIds === undefined ? {} : { whereaboutsIds: input.whereaboutsIds }),
      ...(input.itemIds === undefined ? {} : { itemIds: input.itemIds }),
      /** Preserve retained item/action/resolution filtering over complete captured cohorts. */
      read: (state) => findInventoryWhereaboutsHistory(state, input),
    });
    if (indexed !== undefined) return indexed;
    return findInventoryWhereaboutsHistory((await this.world()).projection, input);
  }

  /** Query retained history through an optional adapter-native index or canonical fallback. */
  async events(input: InventoryEventQuery = {}): Promise<InventoryEventPage> {
    const internals = requireInventoryOnceInternals(this.owner);
    if (inventoryStorageSupportsEventQuery(internals.storage)) {
      return internals.storage.queryInventoryEvents(input);
    }
    return queryInventoryProjectionEvents((await this.world()).projection, input);
  }

  /** Stream immutable postings at the given or first observed cut, even if a writer appends between pages. */
  private async *retainedEvents(keys: readonly string[], cut?: number, snapshot?: InventoryOnceReadSnapshot): AsyncGenerator<InventoryCommittedEvent> {
    const { storage } = requireInventoryOnceInternals(this.owner);
    if (!inventoryStorageSupportsEventQuery(storage)) {
      const projection = (await this.world()).projection;
      for (let sequence = 1; sequence <= projection.lastRecordSequence; sequence++)
        yield projection.events[projection.eventIdsBySequence[String(sequence)]!]!;
      return;
    }
    const query = snapshot?.queryInventoryEventsByResourceKeys?.bind(snapshot) ?? storage.queryInventoryEventsByResourceKeys.bind(storage);
    let through = cut;
    let afterRecordSequence: number | undefined;
    do {
      const page = await query({
        resourceKeys: keys, limit: 1000, ...(afterRecordSequence ? { afterRecordSequence } : {}),
      });
      through ??= page.throughRecordSequence;
      for (const event of page.events) {
        if (event.recordSequence > through) return;
        yield event;
      }
      afterRecordSequence = page.nextAfterRecordSequence;
    } while (afterRecordSequence !== undefined && afterRecordSequence < through);
  }

  /** Collect selected event identities without one request per source layer. */
  async eventsById(eventIds: readonly string[]): Promise<ReadonlyMap<string, InventoryCommittedEvent>> {
    const ids = new Set(eventIds);
    const result = new Map<string, InventoryCommittedEvent>();
    if (!ids.size) return result;
    const keys: string[] = [];
    for (const id of ids) keys.push("identity:event:" + id);
    for await (const event of this.retainedEvents(keys)) {
      if (ids.has(event.eventId)) result.set(event.eventId, event);
    }
    return result;
  }

  /** Resolve only physical assertions. Graph replay, deficit validation and FIFO remain write-time work. */
  async effectiveStockMovements(from: number, through: number) {
    assertInventoryEpochMilliseconds(from, "occurredFromEpochMs");
    assertInventoryEpochMilliseconds(through, "occurredThroughEpochMs");
    if (from > through) throw new Error("Inventory movement window ends before it starts.");
    // A correction also posts to its root and previous replacement days. An omission posts
    // to its previous assertion day. Thus a later edit can remove an in-window fact from outside.
    const roots = new Map<string, InventoryEventDraft>();
    const embedded = new Map<string, InventoryEventDraft>();
    /** Preserve the durable root identity even when the replacement builder used a temporary ID. */
    function retain(rows: Map<string, InventoryEventDraft>, id: string, event?: InventoryEventDraft | null): void {
      if (event?.stockEffects.length && event.occurredAtEpochMs >= from && event.occurredAtEpochMs <= through)
        rows.set(id, event);
      else rows.delete(id);
    }
    const { storage } = requireInventoryOnceInternals(this.owner);
    let cut: number | undefined;
    let last = through;
    // An open-ended window would otherwise name every future day.
    if (inventoryStorageSupportsPositionHistory(storage) && inventoryStorageSupportsKeyedCatalog(storage)) {
      cut = (await storage.readSegmentedStockHead()).recordSequence;
      last = Math.min(through, await storage.readInventoryOccurrenceBound(cut) ?? through);
      if (from > last) return [];
    }
    const keys = inventoryStorageSupportsEventQuery(storage) ? inventoryEventDayKeys(from, last) : [];
    for await (const event of this.retainedEvents(keys, cut)) {
      if (event.correction) retain(roots, event.correction.correctsEventId, event.correctionReplacement);
      else if (event.historicalRepair) {
        for (const id of event.historicalRepair.omittedAssertionIds) embedded.delete(id);
        for (const assertion of event.historicalRepair.assertions) retain(embedded, assertion.assertionId, assertion.event);
      } else retain(roots, event.eventId, event);
    }
    const result: Pick<InventoryEventDraft, "eventId" | "kind" | "occurredAtEpochMs" | "stockEffects">[] = [];
    for (const [eventId, { kind, occurredAtEpochMs, stockEffects }] of roots)
      result.push({ eventId, kind, occurredAtEpochMs, stockEffects });
    for (const { eventId, kind, occurredAtEpochMs, stockEffects } of embedded.values())
      result.push({ eventId, kind, occurredAtEpochMs, stockEffects });
    return result;
  }

  /** Read one revision-safe physical summary without leaking projection mechanics to callers. */
  async summary(
    selector: InventoryStockSelector
  ): Promise<InventoryStockSummary> {
    const internals = requireInventoryOnceInternals(this.owner);
    const scoped = await readInventoryScopedStockSummary({
      selector,
      storage: internals.storage,
      ...(internals.configuredCatalog === undefined ? {} : { configuredCatalog: internals.configuredCatalog }),
    });
    if (scoped !== undefined) return scoped;
    const world = await this.world();
    return summarizeInventoryStock({
      catalog: inventoryCatalogForPublishedWorld(world, internals.configuredCatalog),
      projection: world.projection,
      selector,
    });
  }

  /** Read indexed physical pools and their context under one fence, or one canonical world. */
  async scoped(input: InventoryOnceScopedReadInput): Promise<InventoryOnceScopedReadResult> {
    const { storage, configuredCatalog, clock } = requireInventoryOnceInternals(this.owner);
    return readInventoryScopedAvailability({ ...input, storage, clock, ...(configuredCatalog === undefined ? {} : { catalog: configuredCatalog }) });
  }

  /** Read truthful availability without collapsing broad claims into one misleading scalar. */
  async availability(
    selector: InventoryStockSelector,
    atEpochMs?: number
  ): Promise<InventoryAvailabilitySummary> {
    return (await this.availabilityContext(selector, atEpochMs)).availability;
  }

  /** Derive grouped totals from the selected rows already returned by availability. */
  async summaryAndAvailability(selector: InventoryStockSelector, atEpochMs?: number) {
    return this.combinedSummary(selector, atEpochMs);
  }

  /** Derive the summary without rereading the positions selected for availability. */
  private async combinedSummary(selector: InventoryStockSelector, atEpochMs?: number, snapshot?: InventoryOnceReadSnapshot) {
    const { catalog, availability } = await this.availabilityContext(selector, atEpochMs, snapshot);
    const positions: InventoryStockPosition[] = [];
    for (const revision of availability.revisions)
      for (const row of revision.positions) positions.push(row.position);
    return { summary: summarizeInventoryStockPositions({ catalog, selector: availability.selector, positions }), availability };
  }

  /** Keep the captured catalogue private while both views consume the same publication. */
  private availabilityContext(selector: InventoryStockSelector, atEpochMs?: number, snapshot?: InventoryOnceReadSnapshot) {
    const internals = requireInventoryOnceInternals(this.owner);
    return readInventoryItemAvailability({ ...(snapshot && { snapshot }), storage: internals.storage, clock: internals.clock, selector,
      ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }),
      ...(atEpochMs === undefined ? {} : { atEpochMs }),
    });
  }

  /** Use the publishing planner without reserving an operation identity. */
  async planAllocations(input: InventoryOncePolicyBatchInput): Promise<InventoryOncePolicyBatchPreview> {
    return prepareInventoryPolicyBatch(this.owner, InventoryPolicyMovementKind.Issue, input).preview();
  }

  /** Preview native FIFO/FEFO lines against the current fully published world. */
  async planAllocation(
    input: InventoryOncePlanAllocationInput
  ): Promise<InventoryPolicyAllocationPlan> {
    const internals = requireInventoryOnceInternals(this.owner);
    const storage = internals.storage;
    const {
      selector, itemRevisionId, amount, method, allowExpiredLots, allowAllocatedStock, reservationId,
      atEpochMs: requestedAt, reservationAtEpochMs: requestedReservationAt,
    } = input;
    /** Public allocation options shared by the native and canonical planners. */
    const request = {
      amount,
      method,
      ...(allowExpiredLots === undefined ? {} : { allowExpiredLots }),
      ...(allowAllocatedStock === undefined ? {} : { allowAllocatedStock }),
      ...(reservationId === undefined ? {} : { reservationId }),
    };
    if (inventoryStorageSupportsSegmentedStockPlanning(storage)) {
      const keys = inventoryCatalogKeysForPolicyRequests([{ selector, amount, ...(itemRevisionId === undefined ? {} : { itemRevisionId }) }]);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          // Definition capture needs only its catalogue root; the closing check fences the physical pool.
          const context = await captureInventoryScopedCatalog({ storage, keys, requireStockFence: false,
            ...(internals.configuredCatalog === undefined ? {} : { configuredCatalog: internals.configuredCatalog }) });
          // Authority time is sampled after the opening head so visible claims are included.
          const atEpochMs = requestedAt ?? internals.clock.nowEpochMs();
          const reservationAtEpochMs = requestedReservationAt ?? atEpochMs;
          const selection = resolveAllocationItemAndSelector(context.catalog, selector, amount, itemRevisionId);
          const source = segmentedPolicyStockSource(storage, reservationAtEpochMs, context);
          const pool = await source.pool(selection);
          const catalog = await source.catalogForPositions(pool.positions.map(/** Resolve definitions only for physical positions in this pool. */ ({ position }) => position.key));
          if ((await storage.readSegmentedStockHead()).worldRevision !== context.head.worldRevision) continue;
          return planInventoryAllocationInPool({ ...request, catalog, selection, pool, atEpochMs, reservationAtEpochMs });
        } catch (error) {
          if (error instanceof InventoryCatalogRevisionConflictError) continue;
          throw error;
        }
      }
      throw new Error("Inventory allocation could not read a current stock revision.");
    }
    const world = await this.world();
    return planInventoryAllocation({
      ...request,
      catalog: inventoryCatalogForPublishedWorld(world, internals.configuredCatalog),
      world,
      selector,
      atEpochMs: requestedAt ?? internals.clock.nowEpochMs(),
      ...(requestedReservationAt === undefined
        ? {}
        : { reservationAtEpochMs: requestedReservationAt }),
      ...(itemRevisionId === undefined
        ? {}
        : { itemRevisionId }),
    });
  }

  /** List exact retained package revisions for one item/revision. */
  async packagingRevisions(
    input: Omit<ListInventoryPackagingRevisionsInput, "catalog">
  ): Promise<ReturnType<typeof listInventoryPackagingRevisions>> {
    const internals = requireInventoryOnceInternals(this.owner);
    const catalog = input.itemRevisionId === undefined
      ? (await captureInventoryItemCatalog(internals, { itemId: input.itemId }, false)).catalog
      : await readInventoryCatalogForFacade(internals,
          [{ kind: InventoryCatalogRecordKind.ItemRevision, id: input.itemRevisionId }],
          [{ index: InventoryCatalogQueryIndex.PackagingByItemRevision, id: input.itemRevisionId }]);
    return listInventoryPackagingRevisions({ catalog, ...input });
  }

  /** Read one current placement-node metadata master by exact identity. */
  async placementNode(
    nodeId: string
  ): Promise<InventoryProjectedPlacementNodeDefinition | undefined> {
    inventoryPlacementNodeIdentity(nodeId);
    const { storage } = requireInventoryOnceInternals(this.owner);
    if (inventoryStorageSupportsSegmentedMetadata(storage)) return storage.readSegmentedPlacementNode(nodeId);
    return inventorySparseRecordValue((await this.world()).projection.placementNodes, nodeId);
  }

  /** List current placement-node metadata masters in deterministic identity order. */
  async placementNodes(options?: InventoryPlacementNodeListOptions): Promise<
    readonly InventoryProjectedPlacementNodeDefinition[]
  > {
    const { storage } = requireInventoryOnceInternals(this.owner);
    if ((options?.activeHoldersOnly || options?.embodiedBy) && storage.withInventoryReadSnapshot) {
      const selected = await storage.withInventoryReadSnapshot(/** Narrow at the current definition index. */
        async snapshot => snapshot.placementNodes?.(options));
      if (selected) return selected;
    }
    const result = inventoryStorageSupportsSegmentedMetadata(storage)
      ? await storage.listSegmentedPlacementNodes()
      : Object.values((await this.world()).projection.placementNodes).sort(compareProjectedPlacementNodeDefinition);
    return options ? result.filter(/** Apply the same filters on a complete view. */
      node => matchesInventoryPlacementNode(node, options)) : result;
  }

  /** Read one node's current direct parent. */
  async placementParent(nodeId: string): Promise<string | undefined> {
    inventoryPlacementNodeIdentity(nodeId);
    const internals = requireInventoryOnceInternals(this.owner);
    if (inventoryStorageSupportsSegmentedPlacement(internals.storage)) {
      return readInventorySegmentedPlacementSnapshot(
        internals.storage,
        /** Read one current direct parent under the segment revision fence. */
        (segment) => segment.parentNodeId(nodeId)
      );
    }
    return inventoryPlacementParentNodeId(
      (await this.world()).projection.placement,
      nodeId
    );
  }

  /** Resolve a batch of displayed places without exporting the entire placement tree. */
  async placementParents(nodeIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
    if (nodeIds.length === 0) return new Map();
    for (const id of nodeIds) inventoryPlacementNodeIdentity(id);
    const { storage } = requireInventoryOnceInternals(this.owner);
    if (inventoryStorageSupportsSegmentedPlacement(storage)) {
      return readInventorySegmentedPlacementSnapshot(storage,
        /** Read only direct links on this publication. */
        (segment) => segment.parentNodeIds(nodeIds));
    }
    const { placement } = (await this.world()).projection;
    const parents = new Map<string, string>();
    for (const id of nodeIds) {
      const parent = inventoryPlacementParentNodeId(placement, id);
      if (parent !== undefined) parents.set(id, parent);
    }
    return parents;
  }

  /** Read one node's current direct children in stable identity order. */
  async placementChildren(nodeId: string): Promise<readonly string[]> {
    inventoryPlacementNodeIdentity(nodeId);
    const internals = requireInventoryOnceInternals(this.owner);
    if (inventoryStorageSupportsSegmentedPlacement(internals.storage)) {
      return readInventorySegmentedPlacementSnapshot(
        internals.storage,
        /** Read every current direct child under the segment revision fence. */
        (segment) => segment.childNodeIds(nodeId)
      );
    }
    const world = await this.world();
    return (
      inventorySparseRecordValue(
        world.projection.placement.childNodeIdsByParentNodeId,
        nodeId
      ) ?? []
    );
  }

  /** Read one node followed by every current direct ancestor. */
  async placementAncestry(nodeId: string): Promise<readonly string[]> {
    inventoryPlacementNodeIdentity(nodeId);
    const internals = requireInventoryOnceInternals(this.owner);
    if (inventoryStorageSupportsSegmentedPlacement(internals.storage)) {
      return readInventorySegmentedPlacementSnapshot(
        internals.storage,
        /** Read this node and its current ancestry under one segment revision. */
        (segment) => segment.ancestry(nodeId)
      );
    }
    return inventoryPlacementAncestry(
      (await this.world()).projection.placement,
      nodeId
    );
  }

  /** Read one current item-scoped lot/batch master by exact identity. */
  async lot(
    itemId: string,
    lotId: string
  ): Promise<InventoryProjectedLotDefinition | undefined> {
    const identity = inventoryLotIdentity(itemId, lotId);
    const { storage } = requireInventoryOnceInternals(this.owner);
    if (inventoryStorageSupportsSegmentedMetadata(storage)) return storage.readSegmentedLotDefinition({ itemId, lotId });
    return (await this.world()).projection.lots[identity];
  }

  /** List current lot/batch masters in deterministic item/lot order. */
  async lots(
    itemId?: string, lotIds?: readonly string[]
  ): Promise<readonly InventoryProjectedLotDefinition[]> {
    const { storage } = requireInventoryOnceInternals(this.owner);
    if (lotIds && itemId === undefined) throw new Error("Select the item that owns these lots.");
    if (inventoryStorageSupportsSegmentedMetadata(storage)) {
      const lots = [...await storage.listSegmentedLots(itemId, lotIds)];
      lots.sort(compareProjectedLotDefinition);
      return lots;
    }
    const all = inventoryProjectedLots((await this.world()).projection, itemId);
    const selected = lotIds && new Set(lotIds);
    return selected ? all.filter(/** Intersect with the requested item-scoped lots. */ lot => selected.has(lot.definition.lotId)) : all;
  }

  /** Read one committed event by identity. */
  async event(eventId: string): Promise<InventoryCommittedEvent | undefined> {
    const { storage } = requireInventoryOnceInternals(this.owner);
    if (inventoryStorageSupportsSegmentedMetadata(storage)) return storage.readSegmentedEvent(eventId);
    const world = await this.world();
    return inventorySparseRecordValue(world.projection.events, eventId);
  }

  /** Read one current reservation by identity. */
  async reservation(
    reservationId: string
  ): Promise<InventoryReservation | undefined> {
    const { storage } = requireInventoryOnceInternals(this.owner);
    if (inventoryStorageSupportsSegmentedReservations(storage)) return (await storage.readSegmentedReservationState({ reservationId })).reservation;
    const world = await this.world();
    return inventorySparseRecordValue(world.reservations.reservations, reservationId);
  }

  /** Read one current physical count by identity. */
  async count(countId: string): Promise<InventoryCount | undefined> {
    return (await this.countState(countId)).count;
  }

  /** Read one count and its retry in the same selected batch. */
  async countState(countId: string, operationId?: string) {
    return this.selectedCount(countId, operationId);
  }

  /** Retain any outer report fence for the selected lifecycle identities. */
  private async selectedCount(countId: string, operationId?: string, snapshot?: InventoryOnceReadSnapshot): Promise<InventorySegmentedCountState> {
    const { storage } = requireInventoryOnceInternals(this.owner);
    if (inventoryStorageSupportsSegmentedCounts(storage)) return storage.readSegmentedCountState({
      countId, ...(operationId !== undefined && { operationId }), ...(snapshot && { snapshot }),
    });
    const { counts } = await this.world();
    const count = inventorySparseRecordValue(counts.counts, countId);
    const operation = operationId === undefined ? undefined : inventorySparseRecordValue(counts.operations, operationId);
    return { ...(count && { count }), ...(operation && { operation }) };
  }

  /** Read publication metadata without reconstructing stock. */
  async head(): Promise<InventorySegmentedStockHead> {
    const { storage } = requireInventoryOnceInternals(this.owner);
    if (inventoryStorageSupportsKeyedCatalog(storage)) return storage.readSegmentedStockHead();
    const world = await this.world();
    return { worldRevision: world.revision, recordSequence: world.projection.lastRecordSequence, catalogRoot: world.catalogCommitment };
  }

  /** Retrieve retained evidence without reissuing the command. */
  async operation(operationId: string) {
    return requireInventoryOnceInternals(this.owner).storage.readOperation(operationId);
  }

  /** Join item-scoped journal changes to their authoritative live edge in bounded batches. */
  async lotAssociations(itemId: string): Promise<readonly InventoryOnceLotAssociation[]> {
    const { storage } = requireInventoryOnceInternals(this.owner);
    /** Preserve newest-first history, including removals and re-links. */
    const read = async (snapshot?: InventoryOnceReadSnapshot) => {
      const rows: {
        /** Original journal record. */
        event: InventoryCommittedEvent;
        /** Association added or removed in that record. */
        change: InventoryTraceabilityRelationChange;
        /** Index into the current origin batch. */
        slot: number;
      }[] = [];
      const ids = new Map<string, number>();
      for await (const event of this.retainedEvents([inventoryOutgoingLotEventKey(itemId)], undefined, snapshot)) {
        // Corrections and late repairs also add or remove links.
        for (const change of event.traceabilityChanges) {
          const { kind, from, to } = change;
          if (kind !== InventoryTraceabilityRelationKind.Association || from.kind !== InventoryTraceabilityNodeKind.Lot || from.itemId !== itemId) continue;
          const id = inventoryTraceabilityRelationIdentity(kind, from, to);
          if (!ids.has(id)) ids.set(id, ids.size);
          rows.push({ event, change, slot: ids.get(id)! });
        }
      }
      if (!ids.size) return [];
      const keys = [...ids.keys()];
      const relations = snapshot?.relationOrigins ? undefined : (await this.world()).projection.traceability.relations;
      const origins = relations ? keys.map(/** Look up a canonical edge. */ id => inventorySparseRecordValue(relations, id)?.createdByEventId)
        : await snapshot!.relationOrigins!(keys);
      return rows.reverse().map(/** Membership belongs only to the current add. */ ({ event, change, slot }) => ({
        event, change, current: change.action === InventoryTraceabilityRelationAction.Add && origins[slot] === event.eventId,
      }));
    };
    if (storage.withInventoryReadSnapshot) return storage.withInventoryReadSnapshot(read);
    return this.withRevision(/** Discard the result on a concurrent publication. */ () => read());
  }

  /** Check current physical stock against claims active now or at one supplied lifecycle time. */
  async reservationFeasibility(
    atEpochMs?: number
  ): Promise<InventoryReservationFeasibilityReport> {
    const internals = requireInventoryOnceInternals(this.owner);
    return readInventoryScopedReservationFeasibility({ storage: internals.storage, clock: internals.clock,
      ...(internals.configuredCatalog === undefined ? {} : { catalog: internals.configuredCatalog }),
      ...(atEpochMs === undefined ? {} : { atEpochMs }),
    });
  }
}

/** Read catalogue-only authority from an available head capability without materializing stock or history. */
async function readInventoryCatalogForFacade(
  internals: InventoryOnceInternals,
  keys: readonly InventoryCatalogKey[],
  indexes: readonly Pick<QueryInventoryCatalogRecordsInput, "index" | "id">[] = [],
  snapshot?: InventoryOnceReadSnapshot,
): Promise<InventoryCatalogLookup> {
  return readInventoryScopedCatalog({
    storage: internals.storage, keys, indexes, ...(snapshot && { snapshot }),
    ...(internals.configuredCatalog === undefined ? {} : { configuredCatalog: internals.configuredCatalog }),
  });
}

/** Sort frozen composition revisions by immutable revision identity. */
function compareInventoryCompositionRevision(
  left: InventoryCompositionDefinitionRevision,
  right: InventoryCompositionDefinitionRevision
): number {
  return compareInventoryIdentityText(left.revisionId, right.revisionId);
}

/** Sort current placement-node masters by exact node identity. */
function compareProjectedPlacementNodeDefinition(
  left: InventoryProjectedPlacementNodeDefinition,
  right: InventoryProjectedPlacementNodeDefinition
): number {
  return compareInventoryIdentityText(
    left.definition.nodeId,
    right.definition.nodeId
  );
}

/** Read item-filtered lot masters from the rebuildable index and fail closed on index drift. */
function inventoryProjectedLots(
  projection: InventoryProjectionState,
  itemId?: string
): readonly InventoryProjectedLotDefinition[] {
  const identities =
    itemId === undefined
      ? Object.keys(projection.lots)
      : inventorySparseRecordValue(projection.lotIdentitiesByItemId, itemId) ?? [];
  const result: InventoryProjectedLotDefinition[] = [];
  for (const identity of identities) {
    const projected = projection.lots[identity];
    if (projected === undefined) {
      throw new Error(
        `Inventory lot index references missing lot '${identity}'.`
      );
    }
    if (itemId !== undefined && projected.definition.itemId !== itemId) {
      throw new Error(
        `Inventory lot index '${itemId}' contains foreign lot '${identity}'.`
      );
    }
    result.push(projected);
  }
  result.sort(compareProjectedLotDefinition);
  return result;
}

/** Sort current lot masters by collision-free item-scoped identity. */
function compareProjectedLotDefinition(
  left: InventoryProjectedLotDefinition,
  right: InventoryProjectedLotDefinition
): number {
  return compareInventoryIdentityText(inventoryLotIdentity(
    left.definition.itemId,
    left.definition.lotId
  ), inventoryLotIdentity(right.definition.itemId, right.definition.lotId));
}

/** Reject future lifecycle facts because current claim authority is frozen at durable record time. */
function assertInventoryLifecycleTimeWasRecorded(
  occurredAtEpochMs: number,
  recordedAtEpochMs: number,
  label: string
): void {
  if (occurredAtEpochMs > recordedAtEpochMs) {
    throw new Error(`${label} cannot occur after its durable record time.`);
  }
}

/** Decode an exact instant retained in policy allocation metadata. */
function requirePolicyBatchEpochMilliseconds(value: InventoryMetadataValue | undefined, label: string): number {
  const epochMs = requirePolicyBatchMetadataNumber(value, label);
  assertInventoryEpochMilliseconds(epochMs, label);
  return epochMs;
}
