import { planInventoryLotDefinitions } from "../projection.js";
import { replayInventoryOperation } from "../coordinator.js";
import type { InventoryEventDraft } from '../events.js';
import type { InventoryReservationBook } from '../reservations.js';
import { cloneInventorySparseRecord, freezeInventoryOwnedValue, setInventorySparseRecordValue } from '../sparse-record.js';
import { retainedInventoryOperation, stampInventoryOperationReplay } from '../operation-replay.js';
import { InventoryDocumentPublicationRepair } from './publication-repair.js';
import { applyInventoryDocumentStatePlan } from './state-plan-repair.js';
import { InventoryOnceIndexedJournal, type InventoryOnceJournalEventReference } from './indexed-journal.js';
import {
  InventoryOncePublicationDocuments,
  InventoryOnceFenceKind,
  InventoryOnceHistoryKind,
  clearInventoryOnceFenceFields,
  INVENTORY_ONCE_HEAD_CLASS,
  INVENTORY_ONCE_HISTORY_CLASS,
  type InventoryOnceRetainedTerminalReceipt,
} from './publication-documents.js';
import { InventoryOnceWorldDeltaDocuments, INVENTORY_ONCE_WORLD_DELTA_FAMILY, type InventoryOnceWorldDeltaDocument } from './world-delta-documents.js';
import {
  createInventoryOnceImmutableBlobStore,
  inventoryOnceDurableDigest,
  inventoryOnceDurableObjectId,
  type InventoryOnceImmutableBlobStore,
} from './immutable-blob-store.js';
import {
  InventoryOnceImmutableStatePlanStore,
  inventoryOnceStatePlanPages,
  type InventoryOnceStatePlanManifest,
  type InventoryOnceStatePlanPageReference,
} from './immutable-state-plan-store.js';
import type { InventoryOnceDocumentReadSnapshot } from './read-snapshot.js';
import { leaseInventorySnapshotReader } from './read-snapshot.js';
import { readAfterInventoryFailure } from '../read-after-failure.js';
import type { InventoryPositionHistoryPage, InventoryPositionHistoryQuery } from '../position-history.js';
import {
  InventoryOnceStateRecordKind as StateKind,
  InventoryOnceWorldDeltaFields,
  decodeInventoryOnceWorldDelta,
  type InventoryOnceWorldDeltaType,
  InventoryOnceDurableHeadFields,
  InventoryOnceDurableHistoryFields,
} from './record-contract.js';
import {
  InventoryApplyingOperationConflictError,
  InventoryDurableOperationState,
  InventoryMigrationManifestState,
  InventoryStorageGuarantee,
  InventoryStorageWriteStage,
  InventoryWorldRevisionConflictError,
  emptyInventoryWorldState,
  inventoryWorldContentRoots,
  materializeInventoryDurableMigrationWorld,
  materializeInventoryDurableOperationWorld,
  applyInventoryCountBookDelta,
  resumeInventoryDurableOperation,
  assertInventoryScopedTransformationAdmission,
  planInventorySegmentedEmbodiment,
  applyInventoryTransferLifecycleEvent,
  type ReadInventorySegmentedEmbodimentNodeInput,
  type InventoryRevisionDependencies,
  type InventorySegmentedCatalogStorageCapability,
  type InventoryCatalogWorldPublication,
  type CommitInventorySegmentedCatalogOperationInput,
  type InventorySegmentedCompositionStorageCapability,
  type ReadInventorySegmentedLotDefinitionInput,
  InventoryCatalogRevisionConflictError,
  InventoryCatalogRecordKind,
  inventoryCatalogKeyIdentity,
  inventoryCatalogRecordDigest,
  inventoryCatalogRecordsFromSnapshot,
  inventoryCatalogSnapshotFromRecords,
  inventoryCatalogRootFromSnapshot,
  advanceInventoryCatalogRoot,
  INVENTORY_EMPTY_CATALOG_ROOT,
  prepareInventoryCatalogLookup,
  type InventoryCatalogKeyedReader,
  type InventoryCatalogKey,
  type InventoryCatalogRecord,
  type ReadInventoryCatalogRecordsInput,
  type QueryInventoryCatalogRecordsInput,
  type InventoryCatalogRecordPage,
  type InventoryCountBookDelta,
  type InventoryReservationBookDelta,
  type InventorySegmentedOperationPlan,
  type InventorySegmentedReservationStorageCapability,
  type ReadInventorySegmentedReservationStateInput,
  type InventorySegmentedReservationState,
  type QueryInventorySegmentedReservationsInput,
  type InventorySegmentedReservationQueryResult,
  type CommitInventorySegmentedReservationOperationInput,
  InventoryReservationQuerySelection,
  type InventoryReservationQualifiedDimensionsForRevision,
  type CommitInventoryReservationOperationResult,
  type InventorySegmentedMetadataStorageCapability,
  type InventorySegmentedCountStorageCapability,
  type PrepareInventorySegmentedCountStartInput,
  type ReadInventorySegmentedCountStateInput,
  type InventorySegmentedCountState,
  type CommitInventorySegmentedCountOperationInput,
  type CommitInventoryCountOperationResult,
  type InventoryProjectedLotDefinition,
  validateInventoryDurableOperationBeginInput,
  validateInventoryMigrationManifestBeginInput,
  type BeginInventoryDurableOperationInput,
  type BeginInventoryDurableOperationResult,
  type BeginInventoryMigrationManifestInput,
  type BeginInventoryMigrationManifestResult,
  type InventoryDurableOperation,
  type InventoryDurableOperationPlan,
  type InventoryDurableStorage,
  type InventoryOperationRead,
  type InventoryOnceReadSnapshot,
  type InventorySegmentedPlacementStorageCapability,
  type CommitInventorySegmentedPlacementInput,
  type CommitInventorySegmentedStockEventInput,
  type CommitInventorySegmentedStockEventResult,
  type InventorySegmentedStockEventCommitCapability,
  type InventorySegmentedStockPlanningCapability,
  type InventorySegmentedPositionReader,
  type ReadInventorySegmentedStockPoolInput,
  type ReadInventorySegmentedDirectContentsInput,
  type InventoryScopedStockPool,
  type InventorySegmentedDirectContents,
  createInMemoryInventorySegmentedPositionStore,
  type InventorySegmentedPlacementReader,
  type InventorySegmentedStockHead,
  type InventoryEventQueryStorageCapability,
  type InventorySegmentedEventResourceQuery,
  type InventorySegmentedResourceEventPage,
  type InventoryMigrationManifest,
  type InventoryOperationReceipt,
  type InventoryStorageFailpoint,
  type InventoryStorageWriteTiming,
} from '../storage-api.js';
import {
  InventoryDeficitPolicy,
  InventoryEventKind,
  inventoryCatalogFromSnapshot,
  type InventoryWorldState,
  type InventoryCatalogSnapshot,
  type InventoryEventQuery,
  type InventoryEventPage,
  type InventoryCommittedEvent,
  type InventoryCount,
  type InventoryMetadata,
  type InventoryCatalogPublicationResult,
  type InventoryTransfer,
  type InventoryStockPosition,
  type InventoryProjectedPlacementNodeDefinition,
} from '../index.js';
import {
  applyInventoryCommittedEvents,
  commitInventoryEvent,
  createInventoryPlacementEvent,
  inventoryStockPositionIdentity,
  inventoryLotIdentity,
  inventorySerialIdentity,
  InventoryReservationStatus,
  type InventoryReservation,
  type InventoryReservationOperation,
} from '../kernel.js';
import { createInMemoryInventorySegmentedPlacementStore } from '../storage-api.js';
import type {
  InventoryOnceAtomicDocument,
  InventoryOnceAtomicDocumentPort,
} from './document-port.js';

import {
  InventoryOnceIndexedState,
  emptyInventoryOnceStateRoots,
  inventoryOnceStatePlanFromWorlds,
  compactInventoryRepairFact,
  expandInventoryRepairFact,
  inventoryOnceStatePlan,
  inventoryOncePositionFact,
  inventoryOnceWhereaboutsPositionFact,
  inventoryOncePlacementFact,
  INVENTORY_STATE_PAGE_SIZE,
  inventoryOnceStateFact,
  inventoryOnceCountFacts,
  inventoryOnceTransferFacts,
  inventoryOnceTraceabilityFact,
  inventoryOnceCatalogRecordFact,
  inventoryOnceCatalogIndexFacts,
  inventoryOnceCatalogRevisionCursorKey,
  type InventoryOnceIndexedPosition,
  type InventoryOnceStateFact,
  type InventoryOnceStateRoots,
  type InventoryOnceStatePlan,
} from './indexed-state.js';
import { inventoryCountSourceKey } from '../counts.js';
import { InventoryOnceIndexedReaders } from './indexed-state-readers.js';
import { InventoryOnceIndexedReservations } from './indexed-reservations.js';
import { InventoryOnceIndexedRevisionDependencies } from './indexed-revision-dependencies.js';

/** Select facts whose exact stock, metadata and lifecycle rows share one publication. */
function isEligibleWorldDeltaDraft(
  event: CommitInventorySegmentedStockEventInput['event']
): boolean {
  // Historical deltas have already replayed their dependencies. The same stock,
  // serial, placement and relation owners project the exact changes below.
  if (event.correction !== undefined || event.historicalRepair !== undefined) return true;
  if ((event.positiveLayerProvenanceOverrides?.length ?? 0) > 0) return false;
  if (
    event.catalogDigest !== undefined ||
    event.catalogSnapshot !== undefined ||
    event.catalogDelta !== undefined
  )
    return false;
  /** Metadata and topology can publish without changing stock quantities. */
  const metadataOrPlacement =
    event.kind === InventoryEventKind.PlacementNodeMetadata ||
    event.kind === InventoryEventKind.Placement ||
    event.kind === InventoryEventKind.LotMetadata ||
    event.kind === InventoryEventKind.Traceability;
  if (!metadataOrPlacement && event.stockEffects.length === 0) return false;
  // The core owns ordinary payload validation. Receipt provenance still needs its explicit historical owner.
  if (
    event.kind === InventoryEventKind.Receipt &&
    (event.lotDefinitions?.length ?? 0) > 0 &&
    (event.positiveLayerProvenanceTransfers?.length ?? 0) > 0
  )
    return false;
  switch (event.kind) {
    case InventoryEventKind.Transfer:
    case InventoryEventKind.Receipt:
    case InventoryEventKind.Issue:
    case InventoryEventKind.Scrap:
    case InventoryEventKind.Reclassification:
    case InventoryEventKind.RevisionTransition:
    case InventoryEventKind.Pack:
    case InventoryEventKind.Unpack:
    case InventoryEventKind.Transformation:
    case InventoryEventKind.CountAdjustment:
    case InventoryEventKind.PlacementNodeMetadata:
    case InventoryEventKind.Placement:
    case InventoryEventKind.LotMetadata:
    case InventoryEventKind.Traceability:
      return true;
    default:
      return false;
  }
}

/** Recognize native stock, metadata, topology, transfer and catalogue publication records. */
function isEligibleWorldDeltaEvent(event: InventoryCommittedEvent): boolean {
  if (event.kind === InventoryEventKind.CatalogPublication)
    return event.catalogDelta !== undefined || event.catalogSnapshot !== undefined;
  return isEligibleWorldDeltaDraft(event);
}

/** Read-only facts available to a host extension while planning or capturing a publication. */
export type InventoryOnceDocumentFactReader = Pick<
  InventoryOnceIndexedState, 'fact' | 'facts' | 'factsByKeys' | 'value' | 'page' | 'pageEnded'
>;

/** Exact before-images of facts changed on one repair page, never the mutable current index. */
export type InventoryOnceDocumentPagePredecessor = Pick<
  InventoryOnceDocumentFactReader, 'fact' | 'factsByKeys' | 'value'
>;

/** Hooks for optional host policies, count evidence and incremental publication. */
interface InventoryOnceDocumentHooks<CountEvidence> {
  /** Declare optional host-owned schemas before opening or creating the head. */
  initialize?(): Promise<void>;
  /** Prepare additional count metadata from a core-owned provisional count start. */
  prepareCountStart?(input: PrepareInventorySegmentedCountStartInput): InventoryMetadata | undefined;
  /** Validate count policy before any command write and return reversible event planning evidence. */
  validateCount?(count: InventoryCount, event?: InventoryEventDraft): CountEvidence | undefined;
  /** Optional fact kinds whose before-images the state-page hook consumes. Defaults to all changed kinds. */
  readonly beforeStatePageKinds?: readonly string[];
  /**
   * Capture idempotent host evidence from the same frozen before-images on each page attempt.
   * Read only through `previous`: a call back into this storage waits on the repair running the hook.
   */
  beforeStatePage?(
    revision: number,
    page: number,
    rows: readonly InventoryOnceStateFact[],
    previous: InventoryOnceDocumentPagePredecessor,
  ): Promise<void>;
}

/** Host facts always have a complete definition, even for corrections and other full-world writes. */
export type InventoryOnceDocumentExtension<CountEvidence = never> = InventoryOnceDocumentHooks<CountEvidence> & (
  | {
      /** Stable host-owned kinds, never builtin kinds. */
      readonly factKinds: readonly string[];
      /** Derive the full replacement set for these kinds from the accepted world. */
      projectWorld(world: InventoryWorldState): readonly InventoryOnceStateFact[];
      /**
       * Promise that `projectWorld` gives the same facts before and after any publication without a journal
       * event: count or reservation lifecycle changes and unchanged catalogue declarations. Those then
       * publish from indexed rows. Leave unset when any fact reads state that can change without an event.
       */
      readonly factsChangeOnlyWithEvents?: boolean;
      /** Opt in only when projectEvent can maintain facts for a definition-only correction. */
      readonly projectsMetadataCorrections?: true;
      /** Opt in when projectEvent can use the planner's evidence for a correction or historical insertion. */
      readonly projectsHistory?: true;
      /** Return one final replacement or tombstone per changed (recordKind, recordKey); undefined requires projectWorld. */
      projectEvent?(
        event: InventoryCommittedEvent,
        roots: InventoryOnceStateRoots,
        facts: InventoryOnceDocumentFactReader,
        countEvidence?: CountEvidence,
        history?: CommitInventorySegmentedStockEventInput["history"],
      ): Promise<readonly InventoryOnceStateFact[] | undefined>;
    }
  | {
      /** Hosts with only policy or repair hooks own no additional facts. */
      readonly factKinds: readonly [];
      /** No host state to rebuild. */
      readonly projectWorld?: never;
      /** No facts whose changes need a promise. */
      readonly factsChangeOnlyWithEvents?: never;
      /** No host event projection to maintain. */
      readonly projectEvent?: never;
      /** No extension projection. */
      readonly projectsMetadataCorrections?: never;
      /** No history projection. */
      readonly projectsHistory?: never;
    }
);

/** Inputs for durable storage over any honest atomic-document port. */
export interface AtomicDocumentInventoryOnceDurableStorageInput<CountEvidence = never> {
  /** Portable atomic document port backed by one real shared database. */
  readonly documents: InventoryOnceAtomicDocumentPort;
  /** Stable clinic/tenant/inventory stream identity. */
  readonly namespaceId: string;
  /** Optional initial published world used only when the namespace head is first created. */
  readonly initialWorld?: InventoryWorldState;
  /** Optional deterministic before/after persistence failure injector. */
  readonly failpoint?: InventoryStorageFailpoint;
  /** Use the same declared host row and policy extension for every writer to this namespace. */
  readonly extension?: InventoryOnceDocumentExtension<CountEvidence>;
}

/** Create one namespace-isolated atomic-document InventoryOnce durable store. */
export function createAtomicDocumentInventoryOnceDurableStorage<CountEvidence = never>(
  input: AtomicDocumentInventoryOnceDurableStorageInput<CountEvidence>
): AtomicDocumentInventoryOnceDurableStorage<CountEvidence> {
  return new AtomicDocumentInventoryOnceDurableStorage(input);
}

/**
 * Retain one published reservation change. Admission checked it against the placement topology of its own
 * revision, which later moves can change, so replay must not judge selector containment again.
 */
function replayReservationOperation(
  base: InventoryReservationBook,
  operation: InventoryReservationOperation,
): InventoryReservationBook {
  const reservations = cloneInventorySparseRecord(base.reservations);
  setInventorySparseRecordValue(reservations, operation.reservationId, operation.reservationAfter);
  const operations = cloneInventorySparseRecord(base.operations);
  setInventorySparseRecordValue(operations, operation.operationId, operation);
  return { reservations, operations };
}

/** State rows that also carry the lifecycle facts replayed into an explicit world. */
const lifecycleKinds: ReadonlySet<string> = new Set([StateKind.Count, StateKind.CountOperation, StateKind.ReservationOperation]);

/** Match the coordinator's stage order. Eventless plans already have both event flags. */
const operationStages = [
  ['eventWritten', InventoryStorageWriteStage.Event],
  ['projectionWritten', InventoryStorageWriteStage.Projection],
  ['reservationsWritten', InventoryStorageWriteStage.Reservations],
  ['countsWritten', InventoryStorageWriteStage.Counts],
  ['receiptWritten', InventoryStorageWriteStage.Receipt],
] as const;

/** Durable stage flags covered by an operation's claim. */
type OperationFlag = typeof operationStages[number][0];

/** Parsed singleton head state. */
interface InventoryOnceHeadState {
  /** Stable clinic/tenant/inventory namespace owning this head. */
  readonly namespaceId: string;
  /** Published world revision. */
  readonly revision: number;
  /** Highest published event sequence. */
  readonly recordSequence: number;
  /** Contiguous retained journal prefix with all committed resource postings present. */
  readonly journalIndexedThrough: number;
  /** Revision whose changed current rows have all reached durable indexes. */
  readonly stateIndexedRevision: number;
  /** Constant-size authenticated native stock and topology storage roots. */
  readonly stateRootsJson: string;
  /** Complete catalogue retained at the last explicit canonical checkpoint. */
  readonly catalogBlobId: string;
  /** Versioned commitment of the currently published keyed catalogue. */
  readonly catalogRoot: string;
  /** Immutable published world blob. */
  readonly worldBlobId: string;
  /** Verified published world digest/root. */
  readonly worldRoot: string;
  /** Published append-only world delta head since last canonical checkpoint. */
  readonly worldDeltaHeadId: string;
  /** Exact number of linked native operation revisions since the last explicit checkpoint. */
  readonly worldDeltaCount: number;
  /** Exclusive publication fence kind. */
  readonly fenceKind: InventoryOnceFenceKind;
  /** Increments on every fence claim and survives its release. */
  readonly fenceEpoch: number;
  /** Operation or migration identity owning the fence. */
  readonly fenceId: string;
  /** Intent fingerprint or migration plan digest. */
  readonly fenceIntent: string;
  /** Immutable frozen plan blob. */
  readonly fencePlanBlobId: string;
  /** Base world revision used by the plan. */
  readonly fenceBaseRevision: number;
  /** Base world root used by the plan. */
  readonly fenceBaseWorldRoot: string;
  /** Frozen durable record/cutover time. */
  readonly fenceRecordedAt: number;
  /** Ordinary-operation staged event flag. */
  readonly eventWritten: boolean;
  /** Ordinary-operation staged projection flag. */
  readonly projectionWritten: boolean;
  /** Ordinary-operation staged reservation flag. */
  readonly reservationsWritten: boolean;
  /** Ordinary-operation staged count flag. */
  readonly countsWritten: boolean;
  /** Ordinary-operation staged receipt flag. */
  readonly receiptWritten: boolean;
  /** Immutable target publication evidence exists. */
  readonly worldWritten: boolean;
  /** Published pointer already moved to target world. */
  readonly worldPublished: boolean;
  /** Abort has atomically won and publication/staging must stop. */
  readonly abortClaimed: boolean;
  /** Target whole-world blob for an explicitly materialized publication. */
  readonly targetWorldBlobId: string;
  /** Immutable changed-row repair plan for this publication. */
  readonly targetStateBlobId: string;
  /** Target world root when staged/published. */
  readonly targetWorldRoot: string;
}

/** Core native plan plus the exact application rows needed for planner-free repair. */
interface InventoryOnceSegmentedOperationPlan extends InventorySegmentedOperationPlan {
  /** Physical, lot, count, relation and financial values frozen before the Applying fence. */
  readonly statePlan: InventoryOnceStatePlan;
}

/** Changed rows and catalogue root saved by an explicit first-use bootstrap. */
interface InventoryOnceInitialCatalogStatePlan extends InventoryOnceStatePlan {
  /** Catalogue commitment published together with these exact initial rows. */
  readonly catalogRoot: string;
}

/** Both publication routes use the same operation fence and stage methods. */
type InventoryOnceOperationPlan =
  | InventoryDurableOperationPlan
  | InventoryOnceSegmentedOperationPlan;

/** Identity and event presence needed to claim the shared operation fence. */
interface InventoryOnceOperationFenceInput {
  /** Exact public retry identity. */
  readonly operationId: string;
  /** Original caller declaration, independent of derived cost metadata. */
  readonly intentFingerprint: string;
  /** Published revision accepted by the planner. */
  readonly baseRevision: number;
  /** Durable clock time frozen before staging. */
  readonly recordedAtEpochMs: number;
  /** Event presence decides whether event and projection stages start complete. */
  readonly plan: Pick<InventorySegmentedOperationPlan, 'event'>;
}

/** Core facts carried by one native publication, including eventless count or catalogue receipts. */
interface InventoryOnceDeltaFacts {
  /** Optional accepted physical or catalogue event. */
  readonly event?: InventoryCommittedEvent;
  /** Count after its operation; absent when the operation left the row unchanged. */
  readonly count?: InventoryCount;
  /** Optional immutable count lifecycle operation. */
  readonly countOperation?: InventoryCountBookDelta['operation'];
  /** Optional immutable reservation operation, including its resulting claim. */
  readonly reservationOperation?: InventoryReservationOperation;
}

/** Result of one inline append. Lifecycle facts are present only while they are still current. */
interface InventoryOnceNativePublication extends InventoryOnceDeltaFacts {
  /** Completed operation, including the event that was actually published. */
  readonly operation: InventoryOnceOperationHistoryPayload;
  /** Whether an earlier publication answered this request. */
  readonly replayed: boolean;
}

/** Progress kept only for an operation that never published. */
interface InventoryOnceAbortedOperation {
  /** Event the journal never received. */
  readonly event?: InventoryCommittedEvent;
  /** Whether the event component had been staged. */
  readonly eventWritten: boolean;
  /** Whether the projection component had been staged. */
  readonly projectionWritten: boolean;
  /** Whether reservations had been staged. */
  readonly reservationsWritten: boolean;
  /** Whether counts had been staged. */
  readonly countsWritten: boolean;
  /** Whether the receipt had been staged. */
  readonly receiptWritten: boolean;
}

/** Stamped completions retain only the exact journal reference. */
type InventoryOnceStoredOperationHistory = InventoryOnceJournalEventReference | InventoryOnceStandaloneReceipt;

/** Eventless commands, aborts and events without replay evidence need independent receipt fields. */
interface InventoryOnceStandaloneReceipt extends Partial<InventoryOnceJournalEventReference> {
  /** Base published revision. */
  readonly baseRevision: number;
  /** Durable record time. */
  readonly recordedAtEpochMs: number;
  /** Frozen replay receipt. */
  readonly receipt: InventoryOperationReceipt;
  /** Present only on an abort. A completion finished every stage and its event is in the journal. */
  readonly aborted?: InventoryOnceAbortedOperation;
}

/** Terminal operation rebuilt from its immutable history row and journal event. */
interface InventoryOnceOperationHistoryPayload {
  /** Public operation identity. */
  readonly operationId: string;
  /** Exact immutable command-intent fingerprint. */
  readonly intentFingerprint: string;
  /** Base published revision. */
  readonly baseRevision: number;
  /** Durable record time. */
  readonly recordedAtEpochMs: number;
  /** Completed or aborted terminal state. */
  readonly state: InventoryDurableOperationState.Completed | InventoryDurableOperationState.Aborted;
  /** Frozen replay receipt. */
  readonly receipt: InventoryOperationReceipt;
  /** Frozen committed event retained for exact command replay when present. */
  readonly event?: NonNullable<InventoryDurableOperation['event']>;
  /** Whether the event component had been staged. */
  readonly eventWritten: boolean;
  /** Whether the projection component had been staged. */
  readonly projectionWritten: boolean;
  /** Whether reservations had been staged. */
  readonly reservationsWritten: boolean;
  /** Whether counts had been staged. */
  readonly countsWritten: boolean;
  /** Whether the receipt had been staged. */
  readonly receiptWritten: boolean;
  /** Whether the world pointer was published. */
  readonly worldPublished: boolean;
}

/** A worker either still owns the real publication fence or has an exact terminal record. */
type InventoryOnceOperationHeadOrHistory =
  | {
      /** Matching live fence observed for this operation. */
      readonly head: InventoryOnceHeadState;
    }
  | {
      /** Immutable completion or abort record retained after a peer cleared the fence. */
      readonly history: InventoryOnceOperationHistoryPayload;
    };

/** Compact terminal migration payload stored in immutable history. */
interface InventoryOnceMigrationHistoryPayload {
  /** Stable migration identity. */
  readonly migrationId: string;
  /** Exact immutable migration-plan digest. */
  readonly planDigest: string;
  /** Reviewed complete catalogue content digest retained after the plan is compacted. */
  readonly catalogRoot: string;
  /** Reviewed catalogue publication commitment, including its existing incremental chain. */
  readonly catalogCommitment: string;
  /** Base published revision. */
  readonly baseRevision: number;
  /** Base world root. */
  readonly baseWorldRoot: string;
  /** Exact ordered event operation ids retained after plan compaction. */
  readonly operationIds: readonly string[];
  /** Source rows permanently classified as snapshot-superseded do-not-replay. */
  readonly sourceDispositions: InventoryMigrationManifest['sourceDispositions'];
  /** Completed or aborted terminal state. */
  readonly state:
    | InventoryMigrationManifestState.Completed
    | InventoryMigrationManifestState.Aborted;
  /** Whether the target world blob had been staged. */
  readonly worldWritten: boolean;
  /** Whether the target world pointer was published. */
  readonly worldPublished: boolean;
  /** Published target world root when completed. */
  readonly targetWorldRoot?: string;
  /** Published migration revision, preserved after compaction. */
  readonly targetWorldRevision?: number;
}

/** Portable atomic-document staged-publication implementation. */
export class AtomicDocumentInventoryOnceDurableStorage<CountEvidence = never>
  implements
    InventoryDurableStorage,
    InventorySegmentedPlacementStorageCapability,
    InventorySegmentedStockEventCommitCapability,
    InventorySegmentedStockPlanningCapability,
    InventorySegmentedCountStorageCapability,
    InventorySegmentedReservationStorageCapability,
    InventorySegmentedMetadataStorageCapability,
    InventorySegmentedCatalogStorageCapability,
    InventorySegmentedCompositionStorageCapability,
    InventoryCatalogKeyedReader,
    InventoryEventQueryStorageCapability
{
  /** Publication is repairable across separately persisted immutable blobs/head flags. */
  readonly guarantee = InventoryStorageGuarantee.OptimisticRepairable;
  /** Advertise count-start enrichment only when the host actually owns that policy. */
  readonly prepareSegmentedCountStart?: NonNullable<InventorySegmentedCountStorageCapability['prepareSegmentedCountStart']>;
  /** Optional application extension used only at its declared planning and replay boundaries. */
  private readonly extension: InventoryOnceDocumentExtension<CountEvidence> | undefined;
  /** Registered app kinds, disjoint from builtin state facts. */
  private readonly extensionKinds = new Set<string>();
  /** Restrict immutable predecessor capture to the host's declared scope when supplied. */
  private readonly beforeStatePageKinds?: ReadonlySet<string>;
  /** A full-world projection cannot be advanced by a native event without an incremental projection. */
  private readonly worldProjectionOnly: boolean;
  /**
   * Publications without a journal event rebuild host facts from the whole world, unless the extension declares
   * that its facts change only with events. Those publish from indexed rows and, like every indexed publication,
   * append a world delta that the next whole-world read replays.
   */
  private readonly eventlessNeedsWorldProjection: boolean;
  /** Atomic row storage for the selected document namespace. */
  private readonly documents: InventoryOnceAtomicDocumentPort;
  /** Immutable chunked plan/world storage. */
  private readonly blobs: InventoryOnceImmutableBlobStore;
  /** Bounded immutable pages for full and native current-state repair plans. */
  private readonly statePlans: InventoryOnceImmutableStatePlanStore<InventoryOnceStateFact, InventoryOnceStateRoots>;
  /** Independently indexed retained-event journal, derived from the same publication fence. */
  private readonly journal: InventoryOnceIndexedJournal;
  /** Current facts repaired under the same publication fence. */
  private readonly state: InventoryOnceIndexedState;
  /** Historical claim intervals and exact lifecycle rows under the same current-state repair fence. */
  private readonly reservations: InventoryOnceIndexedReservations;
  /** Stable namespace. */
  private readonly namespaceId: string;
  /** Deterministic singleton head object id. */
  private readonly headObjectId: string;
  /** Optional before/after write failpoint. */
  private readonly failpoint: InventoryStorageFailpoint | undefined;
  /** Schema/head initialization shared by every method. */
  private readonly ready: Promise<InventoryOnceHeadState>;
  /** Only callers that started before the initial primary read may share its result. */
  private opening = true;
  /** Coalesce unfinished published-index repair, never ordinary head observations. */
  private readonly publicationRepair: InventoryDocumentPublicationRepair<
    InventoryOnceHeadState,
    InventoryCommittedEvent
  >;
  /** Immutable receipt writes and terminal fence release. */
  private readonly publicationDocuments: InventoryOncePublicationDocuments<InventoryOnceHeadState>;
  /** Immutable delta evidence and the native append pointer CAS. */
  private readonly worldDeltas: InventoryOnceWorldDeltaDocuments;
  /** Keep only the newest verified immutable world, including its checkpoint and delta tip. */
  private cachedWorld:
    | {
        /** Published content identity, independent of repair progress and writer fences. */
        readonly key: string;
        /** Head whose delta chain has already passed root verification. */
        readonly head: InventoryOnceHeadState;
        /** Frozen world shared by callers and later append-only materializations. */
        readonly value: InventoryWorldState;
      }
    | undefined;
  /** Readers at the same immutable publication share decoding, replay and root verification. */
  private readonly pendingWorlds = new Map<string, Promise<InventoryWorldState>>();

  /** Create one namespace-isolated durable store. */
  constructor({
    documents,
    namespaceId,
    initialWorld = emptyInventoryWorldState(),
    failpoint,
    extension,
  }: AtomicDocumentInventoryOnceDurableStorageInput<CountEvidence>) {
    if (namespaceId.trim().length === 0) {
      throw new Error('InventoryOnce durable namespaceId must not be empty.');
    }
    this.documents = documents;
    this.namespaceId = namespaceId;
    this.extension = extension;
    if (extension?.beforeStatePageKinds) this.beforeStatePageKinds = new Set(extension.beforeStatePageKinds);
    this.worldProjectionOnly = Boolean(extension?.projectWorld && !extension.projectEvent);
    this.eventlessNeedsWorldProjection = Boolean(extension?.projectWorld && !extension.factsChangeOnlyWithEvents);
    if (extension?.prepareCountStart)
      this.prepareSegmentedCountStart = extension.prepareCountStart.bind(extension);
    for (const kind of extension?.factKinds ?? []) {
      if (!kind || Object.values(StateKind).some(/** Check whether any builtin for this bounded operation. */ builtin => builtin === kind))
        throw new Error(`InventoryOnce invalid extension fact kind '${kind}'.`);
      this.extensionKinds.add(kind);
    }
    this.headObjectId = inventoryOnceDurableObjectId(`inventoryonce:head:${namespaceId}`);
    this.failpoint = failpoint;
    this.blobs = createInventoryOnceImmutableBlobStore({
      documents,
      namespaceId,
    });
    this.statePlans = new InventoryOnceImmutableStatePlanStore(this.blobs);
    this.journal = new InventoryOnceIndexedJournal(documents, namespaceId);
    this.state = new InventoryOnceIndexedState(documents, namespaceId);
    this.reservations = new InventoryOnceIndexedReservations(this.state);
    this.publicationRepair = new InventoryDocumentPublicationRepair({
      readHead: /** Read the authoritative head without recursive repair. */ () => this.readHeadUninitialized(),
      readPublishedEvents: /** Read only the event evidence selected by this published head. */ (head) => this.readPublishedJournalEvents(head),
      appendJournalEvent: /** Finish the deterministic index writes for this committed event. */ (event) => this.journal.append(event),
      advanceJournal: /** Fence both cursors when carrying a journal result into state repair. */ (head, through) =>
        this.advanceCursor(head, { journalIndexedThrough: through }),
      applyPublishedState: /** Apply this head’s retained state repair plan. */ (head) => this.applyPublishedState(head),
      advanceState: /** Every state page must finish before the cursor moves. */ head =>
        this.advanceCursor(head, { stateIndexedRevision: head.revision }),
    });
    this.publicationDocuments = new InventoryOncePublicationDocuments(
      documents, namespaceId, this.headObjectId,
      /** Recheck the repaired revision after the selected work. */
      () => this.readHeadUninitialized(),
      /** Resolve the selected typed input for this indexed operation. */
      (head) => this.publicationRepair.repair(head),
    );
    this.worldDeltas = new InventoryOnceWorldDeltaDocuments(
      documents, namespaceId, this.headObjectId, decodeInventoryOnceWorldDelta,
      /** Only a competing immutable append needs to resolve a different retained body. */
      async row => (await this.eventFromWorldDelta(row))?.operationReplay?.intentFingerprint,
    );
    this.ready = this.initialize(initialWorld);
    // Construction is synchronous; the first storage call still awaits the
    // original rejection even if setup fails before that call is made.
    void this.ready.catch(/** Awaiting the original promise still reports setup failure to callers. */ () => {});
  }

  /** Read retained native facts only when an explicit whole-world materialization asks for them. */
  private async worldDeltaChain(
    head: InventoryOnceHeadState,
    prefix?: InventoryOnceHeadState
  ): Promise<InventoryOnceWorldDeltaType[]> {
    if (head.worldDeltaCount === 0) {
      if (head.worldDeltaHeadId !== '') {
        throw new Error('Empty InventoryOnce world delta overlay has a nonempty pointer.');
      }
      return [];
    }
    if (!head.worldDeltaHeadId) {
      throw new Error('InventoryOnce world delta overlay exceeds its published bound.');
    }
    const reversed: InventoryOnceWorldDeltaType[] = [];
    let deltaId = head.worldDeltaHeadId;
    let nextRevision = head.revision;
    // The suffix must end at the exact previously verified delta, even across other writers.
    const remaining = head.worldDeltaCount - (prefix?.worldDeltaCount ?? 0);
    for (let index = 0; index < remaining; index++) {
      const raw = await this.documents.read(INVENTORY_ONCE_WORLD_DELTA_FAMILY, deltaId);
      if (!raw) throw new Error('Published InventoryOnce world delta is missing.');
      const row = decodeInventoryOnceWorldDelta(raw);
      if (
        row.namespaceId !== this.namespaceId ||
        row.nextRevision !== nextRevision ||
        row.baseRevision + 1 !== row.nextRevision
      ) {
        throw new Error('InventoryOnce world delta chain is not contiguous.');
      }
      // Counts and reservation operations are rebuilt from these stored rows, not from the event.
      if (inventoryOnceDurableDigest(row.stateChangesJson) !== row.stateChangesSha256)
        throw new Error('InventoryOnce world delta state digest mismatch.');
      reversed.push(row);
      deltaId = row.previousDeltaId;
      nextRevision = row.baseRevision;
    }
    if (deltaId !== (prefix?.worldDeltaHeadId ?? '')) {
      throw new Error('InventoryOnce bounded world delta chain has an unexpected predecessor.');
    }
    return reversed;
  }

  /** Decode only the immutable core facts owned by one published revision. */
  private factsFromWorldDelta(
    row: InventoryOnceWorldDeltaDocument,
    event: InventoryCommittedEvent | undefined
  ): InventoryOnceDeltaFacts {
    if (
      event === undefined
        ? row.recordSequence !== 0
        : event.operationId !== row.operationId ||
          event.recordedAtEpochMs !== row.recordedAtEpochMs ||
          !isEligibleWorldDeltaEvent(event)
    ) {
      throw new Error('Invalid durable InventoryOnce native event.');
    }
    let count: InventoryCount | undefined;
    let countOperation: InventoryCountBookDelta['operation'] | undefined;
    let reservationOperation: InventoryReservationOperation | undefined;
    const { rows } = JSON.parse(row.stateChangesJson) as Pick<InventoryOnceStatePlan, 'rows'>;
    for (const { recordKind, recordKey, payloadJson } of rows) {
      if (recordKind === StateKind.Count) count = JSON.parse(payloadJson) as InventoryCount;
      else if (recordKey !== row.operationId) continue;
      else if (recordKind === StateKind.CountOperation)
        countOperation = JSON.parse(payloadJson) as InventoryCountBookDelta['operation'];
      else if (recordKind === StateKind.ReservationOperation)
        reservationOperation = JSON.parse(payloadJson) as InventoryReservationOperation;
    }
    // An unchanged catalogue declaration retains its receipt without physical or lifecycle facts.
    return {
      ...(event === undefined ? {} : { event }),
      ...(count === undefined ? {} : { count }),
      ...(countOperation === undefined ? {} : { countOperation }),
      ...(reservationOperation === undefined ? {} : { reservationOperation }),
    };
  }

  /** Read the journal body named by one native append. */
  private async eventFromWorldDelta(
    row: InventoryOnceWorldDeltaDocument
  ): Promise<InventoryCommittedEvent | undefined> {
    return row.recordSequence === 0 ? undefined : (await this.journal.readBodies([row]))[0];
  }

  /** Exact native replay payload, before or after a later explicit checkpoint. */
  private operationFromWorldDelta(
    row: InventoryOnceWorldDeltaDocument,
    { event, countOperation, reservationOperation }: InventoryOnceDeltaFacts
  ): InventoryOnceOperationHistoryPayload {
    return {
      operationId: row.operationId,
      intentFingerprint: event?.operationReplay?.intentFingerprint ?? row.intentFingerprint,
      baseRevision: row.baseRevision,
      recordedAtEpochMs: row.recordedAtEpochMs,
      state: InventoryDurableOperationState.Completed,
      receipt: {
        operationId: row.operationId,
        recordedAtEpochMs: row.recordedAtEpochMs,
        worldRevision: row.nextRevision,
        ...(event === undefined ? {} : { eventId: event.eventId }),
        ...(countOperation === undefined ? {} : { countId: countOperation.countId }),
        ...(reservationOperation === undefined
          ? {}
          : { reservationId: reservationOperation.reservationId }),
      },
      ...(event === undefined ? {} : { event }),
      eventWritten: true,
      projectionWritten: true,
      reservationsWritten: true,
      countsWritten: true,
      receiptWritten: true,
      worldPublished: true,
    };
  }

  /**
   * Revision-fenced indexed placement reads. A reader is bound to one verified
   * published world; its second revision read checks current database state.
   * A concurrent publish therefore retries instead of returning stale
   * ancestry under an apparently coherent revision.
   */
  async readPlacementSegment(): Promise<InventorySegmentedPlacementReader> {
    return (await this.indexedReaders()).placementReader();
  }

  /** Expose indexed positions to the core facade's ordinary read and planning paths. */
  async readPositionSegment(): Promise<InventorySegmentedPositionReader> {
    return (await this.indexedReaders()).positionReader();
  }

  /** The application mirror reads both segments under one captured head and shared reader cache. */
  async readProjectionSegments() {
    const head = await this.readHead();
    const readers = await this.indexedReaders(head);
    return {
      head: {
        worldRevision: head.revision,
        recordSequence: head.recordSequence,
        catalogRoot: head.catalogRoot,
      },
      positions: readers.positionReader(),
      placement: readers.placementReader(),
      lotExpiryEvidence: /** Supply the lot expiry evidence required by this indexed read or write. */ (positions: readonly InventoryStockPosition[]) =>
        readers.lotExpiryEvidence(positions),
    };
  }

  /**
   * Run a pure read/planning callback at one optimistic publication cut.
   * The supplied port cannot publish. Discard both successful and failed
   * computations when the real closing head differs from the opening head.
   */
  async withInventoryReadSnapshot<T>(
    read: (snapshot: InventoryOnceDocumentReadSnapshot) => Promise<T>
  ): Promise<T> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const head = await this.readHead();
      let open = true;
      /** Even a nested stock/topology reader expires with the callback. */
      const assertOpen = () => {
        if (!open) throw new Error('InventoryOnce read snapshot has expired.');
      };
      const state = this.state.planningState(false, head.revision);
      const snapshot = leaseInventorySnapshotReader(this.planningSnapshot(head, assertOpen, state), assertOpen);
      this.attempts.set(snapshot, { head, state });
      let result: T;
      try {
        try {
          result = await read(snapshot);
        } finally {
          this.attempts.delete(snapshot);
          open = false;
        }
      } catch (error) {
        const current = await readAfterInventoryFailure(error, /** Recheck the head without repairing it. */ () => this.readHeadUninitialized());
        if (current.revision !== head.revision) continue;
        throw error;
      }
      if ((await this.readHeadUninitialized()).revision === head.revision) return result;
    }
    throw new Error('InventoryOnce read snapshot could not capture a current publication.');
  }

  /** Share keyed definitions, placement paths and positions within one optimistic cut. */
  private planningSnapshot(head: InventoryOnceHeadState, assertOpen: () => void, state = this.state.planningState(false, head.revision)): InventoryOnceDocumentReadSnapshot {
    const readers = new InventoryOnceIndexedReaders(
      state,
      head.revision,
      JSON.parse(head.stateRootsJson) as InventoryOnceStateRoots,
      /** Resolve the selected typed input for this indexed operation. */
      async () => head.revision
    );
    const stockHead = {
      worldRevision: head.revision,
      recordSequence: head.recordSequence,
      catalogRoot: head.catalogRoot,
    };
    // Reuse exact retained records and missing keys only within this cut.
    const records = new Map<string, InventoryCatalogRecord | undefined>();
    const readKeys = /** Resolve read keys from the selected document evidence. */ async (keys: readonly InventoryCatalogKey[]) => {
      const missing = new Map<string, InventoryCatalogKey>();
      for (const key of keys) {
        const id = inventoryCatalogKeyIdentity(key);
        if (!records.has(id)) missing.set(id, key);
      }
      if (missing.size) {
        const loaded = await this.catalogRecordsByKeys([...missing.values()], state);
        let offset = 0;
        for (const id of missing.keys()) records.set(id, loaded[offset++]);
      }
      return keys.map(/** Map each selected key to its exact retained identity. */ (key) => records.get(inventoryCatalogKeyIdentity(key)));
    };
    const assertRoot = /** Resolve assert root from the selected document evidence. */ (root: string) => {
      if (root !== head.catalogRoot)
        throw new InventoryCatalogRevisionConflictError(root, head.catalogRoot);
    };
    const snapshot: InventoryOnceDocumentReadSnapshot = {
      guarantee: this.guarantee,
      stockChangesSince: /** A missed publication makes the local change history insufficient. */ (after) =>
        this.changedStockItems(after, head.revision),
      placementNode: /** Use the same node cache as ancestry and pool selection. */ id => readers.node(id),
      placementNodes: /** Filter available holders at the index. */ options => readers.placementNodes(options),
      lots: /** Read one item posting on this same publication. */ (id, ids) => readers.lots(id, ids),
      queryInventoryEventsByResourceKeys: /** Read only events published at this cut. */ query =>
        this.journal.queryResources(query, head.recordSequence),
      readSegmentedEmbodimentNodeId: /** Pool selection already read this serial, including an absent binding. */ input =>
        state.value<string>(StateKind.PlacementEmbodimentBinding, inventorySerialIdentity(input.itemId, input.serialId)),
      readSegmentedTransfer: /** Use the same predecessor for planning and publication. */ id => state.value<InventoryTransfer>(StateKind.Transfer, id),
      readSegmentedMetadataRoot: /** Read only the owner of this definition. */ (kind, id) =>
        state.value<string>(kind === 'lot' ? StateKind.LotRoot : StateKind.PlacementDefinitionRoot, id),
      readSegmentedEvent: /** Use the captured journal prefix. */ id => this.journal.findEventById(id, head.recordSequence),
      queryInventoryEvents: /** Bound all pages to the original sequence. */ query => this.journal.query(query, head.recordSequence),
      relationOrigins: /** Resolve all current edges in bounded batches. */ async ids => {
        const rows = await state.factsByKeys(StateKind.TraceabilityRelation, ids);
        return rows.map(/** Missing rows include removed edges. */ row =>
          row && (JSON.parse(row.payloadJson) as InventoryWorldState['projection']['traceability']['relations'][string]).createdByEventId);
      },
      readStockOverviewRows: /** Bind current balances and inherited expiry to this publication. */ (itemIds, datedOnly) =>
        readers.stockOverviewRows(itemIds, datedOnly),
      readItemWork: /** Decode each indexed lifecycle fact once without per-row head or operation reads. */ async (itemId, countSourceReference) => {
        const [counts, reservations] = await Promise.all([
          state.facts({
            recordKind: StateKind.Count, itemId,
            ...(countSourceReference === undefined ? {} : { countSourceKey: inventoryCountSourceKey(itemId, countSourceReference) }),
          }),
          state.facts({ recordKind: StateKind.Reservation, itemId }),
        ]);
        return {
          counts: counts.map(/** Decode one retained count. */ (row) => JSON.parse(row.payloadJson) as InventoryCount),
          reservations: reservations.map(/** Decode one retained reservation. */ (row) => JSON.parse(row.payloadJson) as InventoryReservation),
        };
      },
      readSegmentedStockHead: /** Supply the read segmented stock head required by this indexed read or write. */ () => stockHead,
      readInventoryCatalogRecords: /** Supply the read inventory catalog records required by this indexed read or write. */ (input) => {
        assertRoot(input.catalogRoot);
        return readKeys(input.keys);
      },
      queryInventoryCatalogRecords: /** Page current memberships, whose definitions may be newer than this cut. */ async (input) => {
        assertRoot(input.catalogRoot);
        try {
          return await this.catalogRecordPage(input, readKeys);
        } catch (error) {
          // A peer catalogue explains the mismatch, so the caller should rebase instead of failing.
          const { catalogRoot } = await this.readHeadAfterFailure(error);
          if (catalogRoot !== head.catalogRoot) throw new InventoryCatalogRevisionConflictError(head.catalogRoot, catalogRoot);
          throw error;
        }
      },
      readPositionSegment: /** Supply the read position segment required by this indexed read or write. */ () => leaseInventorySnapshotReader(readers.positionReader(), assertOpen),
      readPlacementSegment: /** Supply the read placement segment required by this indexed read or write. */ () => leaseInventorySnapshotReader(readers.placementReader(), assertOpen),
      readSegmentedStockPool: /** Supply the read segmented stock pool required by this indexed read or write. */ (input) => readers.stockPool(input),
      readSegmentedDirectContents: /** Supply the read segmented direct contents required by this indexed read or write. */ (input) => readers.directContents(input),
    };
    return snapshot;
  }

  /** Read physical rows and claim indexes under one repaired publication revision. */
  async readSegmentedStockPool(
    input: ReadInventorySegmentedStockPoolInput
  ): Promise<InventoryScopedStockPool> {
    return this.readWithPublishedRevision(
      /** Read only the requested stock scope. */
      async (head) => (await this.indexedReaders(head)).stockPool(input),
      'InventoryOnce stock pool changed while reading.'
    );
  }

  /** Resolve direct contents without inspecting unrelated inventory. */
  async readSegmentedDirectContents(
    input: ReadInventorySegmentedDirectContentsInput
  ): Promise<InventorySegmentedDirectContents> {
    return this.readWithPublishedRevision(
      /** Read all parts of the direct-contents proof against one revision. */
      async (head) => (await this.indexedReaders(head)).directContents(input),
      'InventoryOnce direct contents changed while reading.'
    );
  }

  /** Reread the repaired head after a failure, keeping that failure if the head is also unreadable. */
  private readHeadAfterFailure(error: unknown): Promise<InventoryOnceHeadState> {
    return readAfterInventoryFailure(error, /** Recheck the repaired head. */ () => this.readHead());
  }

  /** A slow peer may advance publication while several mutable indexes are read. */
  private async readWithPublishedRevision<T>(
    read: (head: InventoryOnceHeadState) => Promise<T>,
    conflict: string,
  ): Promise<T> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const head = await this.readHead();
      let value: T;
      try {
        value = await read(head);
      } catch (error) {
        if ((await this.readHeadAfterFailure(error)).revision === head.revision) throw error;
        continue;
      }
      if ((await this.readHead()).revision === head.revision) return value;
    }
    throw new Error(conflict);
  }

  /** Bind all row reads to one repaired publication revision. */
  private async indexedReaders(
    observed?: InventoryOnceHeadState,
    state?: InventoryOnceIndexedState
  ): Promise<InventoryOnceIndexedReaders> {
    const head = observed ?? (await this.readHead());
    return new InventoryOnceIndexedReaders(
      state ?? this.state.planningState(false, head.revision),
      head.revision,
      JSON.parse(head.stateRootsJson) as InventoryOnceStateRoots,
      /** Recheck the repaired revision after the selected work. */
      async () => (await this.readHead()).revision
    );
  }

  /** Read host extension facts against a single repaired optimistic publication revision. */
  protected async withPublishedFacts<T>(
    read: (revision: number, facts: InventoryOnceDocumentFactReader) => Promise<T>,
    conflictMessage: string,
  ): Promise<T> {
    return this.readWithPublishedRevision(
      /** Host and built-in reads retry on the same publication boundary. */
      (head) => read(head.revision, this.state),
      conflictMessage
    );
  }

  /** Read a current placement definition through its exact stored identity. */
  async readInventoryPlacementNode(nodeId: string) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const head = await this.readHead();
      const value = await (await this.indexedReaders(head)).node(nodeId);
      if ((await this.readHead()).revision === head.revision) return value;
    }
    throw new Error('InventoryOnce placement definition changed while reading.');
  }

  /** Report a planning failure as a stale base if publication moved; otherwise throw it unchanged. */
  private async throwPlanningFailure(baseRevision: number, error: unknown): Promise<never> {
    const currentRevision = (await this.readHeadAfterFailure(error)).revision;
    if (currentRevision !== baseRevision)
      throw new InventoryWorldRevisionConflictError(baseRevision, currentRevision);
    throw error;
  }

  /** Report reads interrupted by a publication as a stale base; retain errors from a stable head. */
  private async readEventPlan<T>(baseRevision: number, plan: () => Promise<T>): Promise<T> {
    try {
      return await plan();
    } catch (error) {
      return this.throwPlanningFailure(baseRevision, error);
    }
  }

  /** Fold declared host facts into the exact same durable publication plan. */
  private async extendEventPlan(
    baseRevision: number,
    event: InventoryCommittedEvent,
    physical: InventoryOnceStatePlan,
    state = this.state,
    countEvidence?: CountEvidence,
    history?: CommitInventorySegmentedStockEventInput["history"],
  ): Promise<InventoryOnceStatePlan | undefined> {
    const project = this.extension?.projectEvent;
    if (!project) return physical;
    const facts = await this.readEventPlan(
      baseRevision,
      /** Project host facts under the same optimistic read boundary as the core plan. */
      () => project.call(this.extension, event, physical.roots, state, countEvidence, history)
    );
    if (facts === undefined) return undefined; // Rebuild from this extension's complete world definition.
    this.assertExtensionFacts(facts);
    return { rows: [...physical.rows, ...facts], roots: physical.roots };
  }

  /** Host facts cannot replace the original core-owned state rows or their commitments. */
  private assertExtensionFacts(facts: readonly InventoryOnceStateFact[]): void {
    for (const row of facts)
      if (!this.extensionKinds.has(row.recordKind))
        throw new Error(`InventoryOnce undeclared extension fact kind '${row.recordKind}'.`);
  }

  /** Retain the entire original core plus host snapshot when a world is explicitly materialized. */
  private planWorldState(
    before: InventoryWorldState | undefined,
    after: InventoryWorldState,
    roots: InventoryOnceStateRoots,
  ): InventoryOnceStatePlan {
    const project = this.extension?.projectWorld;
    return inventoryOnceStatePlanFromWorlds(before, after, roots, project && (/** Resolve the selected typed input for this indexed operation. */ (world) => {
      const facts = project.call(this.extension, world);
      this.assertExtensionFacts(facts);
      return facts;
    }));
  }

  /** Build a placement change from the captured head without publishing or replaying it. */
  private async prepareSegmentedPlacementChange(
    input: CommitInventorySegmentedPlacementInput,
    head: InventoryOnceHeadState,
    state = this.state
  ) {
    // A pure parent move preserves counts and claims; it needs no catalogue definitions.
    const catalog = await prepareInventoryCatalogLookup({
      reader: this,
      catalogRoot: head.catalogRoot,
      keys: [],
    });
    const reader = await this.indexedReaders(head, state);
    const source = await reader.node(input.nodeId);
    if (!source || source.retiredByEventId || source.definition.embodiedBy) return undefined;
    const destination = input.toParentNodeId ? await reader.node(input.toParentNodeId) : undefined;
    if (
      input.toParentNodeId &&
      (!destination ||
        destination.retiredByEventId ||
        destination.definition.acceptsPlacement === false)
    )
      return undefined;
    const placement = await reader.placement([
      input.nodeId,
      ...(input.toParentNodeId ? [input.toParentNodeId] : []),
    ]);
    const segment = createInMemoryInventorySegmentedPlacementStore({
      placement,
      revision: head.revision,
    });
    const previousParent = segment.parentNodeId(input.nodeId);
    const topologyError =
      input.expectedParent !== undefined && previousParent !== (input.expectedParent ?? undefined)
        ? 'InventoryOnce placement parent changed from the expected authorized parent.'
        : previousParent === input.toParentNodeId
          ? 'InventoryOnce placement is already at its requested direct parent.'
          : undefined;
    if (topologyError !== undefined) return { topologyError };
    const draft = createInventoryPlacementEvent({
      catalog,
      operationId: input.operationId,
      occurredAtEpochMs: input.occurredAtEpochMs,
      nodeId: input.nodeId,
      ...(previousParent === undefined ? {} : { fromParentNodeId: previousParent }),
      ...(input.toParentNodeId === undefined ? {} : { toParentNodeId: input.toParentNodeId }),
      ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
      ...(input.sourcePartyId === undefined ? {} : { sourcePartyId: input.sourcePartyId }),
      ...(input.destinationPartyId === undefined
        ? {}
        : { destinationPartyId: input.destinationPartyId }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(input.sourceReference === undefined ? {} : { sourceReference: input.sourceReference }),
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    });
    const event = commitNativeInventoryEvent(input, draft, head);
    segment.applyChange({
      expectedRevision: head.revision,
      nextRevision: head.revision + 1,
      eventId: event.eventId,
      nodeId: input.nodeId,
      ...(previousParent === undefined ? {} : { fromParentNodeId: previousParent }),
      ...(input.toParentNodeId === undefined
        ? {}
        : { toParentNodeId: input.toParentNodeId, targetAcceptsPlacement: true }),
    });
    const previous = await state.fact(StateKind.Placement, input.nodeId);
    const relation = segment.materialize().relationByNodeId[input.nodeId];
    const statePlan = inventoryOnceStatePlan(
      previous ? [previous] : [],
      relation ? [inventoryOncePlacementFact(relation)] : [],
      JSON.parse(head.stateRootsJson) as InventoryOnceStateRoots
    );
    return { event, statePlan };
  }

  /** Publish an independent direct-parent move from indexed edge and metadata reads. */
  async commitSegmentedPlacementChange(
    input: CommitInventorySegmentedPlacementInput
  ): Promise<CommitInventorySegmentedStockEventResult | undefined> {
    await this.ready;
    if (this.worldProjectionOnly) return undefined;
    /** Only the exact operation and frozen intent can own a placement replay. */
    const replayPlacement = async (existing: InventoryDurableOperation) => {
      if (existing.intentFingerprint !== input.intentFingerprint)
        throw new Error('InventoryOnce operationId already owns a different frozen intent.');
      const retained = await replayInventoryOperation(this, existing);
      return retained?.event && retained.state === InventoryDurableOperationState.Completed
        ? {
            worldRevision: retained.receipt.worldRevision,
            recordedAtEpochMs: retained.recordedAtEpochMs,
            event: retained.event,
            replayed: true,
          }
        : undefined;
    };
    const { head, operation: existing, attempt } = await this.readClaim(input.operationId, input.snapshot);
    if (existing) return replayPlacement(existing);
    if (head.fenceKind !== InventoryOnceFenceKind.None)
      assertHeadCanClaimOperation(head, head.revision);
    if (input.expectedWorldRevision !== undefined && input.expectedWorldRevision !== head.revision)
      return undefined;
    if (input.catalogRoot !== head.catalogRoot)
      throw new InventoryCatalogRevisionConflictError(input.catalogRoot, head.catalogRoot);
    const planned = await this.readEventPlan(
      head.revision,
      /** Prepare from live indexes; only the final commit can claim the observed revision. */
      () => this.prepareSegmentedPlacementChange(input, head, attempt?.state)
    );
    if (planned === undefined) return undefined;
    if (planned.topologyError !== undefined) {
      // A peer may have moved this node after the initial exact operation lookup.
      const winner = await this.readOperation(input.operationId);
      const result = winner && await replayPlacement(winner);
      if (result !== undefined) return result;
      return this.throwPlanningFailure(head.revision, new Error(planned.topologyError));
    }
    const { event, statePlan } = planned;
    const completeState = await this.extendEventPlan(head.revision, event, statePlan, attempt?.state);
    if (!completeState) return undefined;
    const compact = this.failpoint ? undefined : await this.compactRepairPlan(completeState, attempt?.state);
    if (compact)
      return publishedStockEvent(await this.publishWorldDelta({ ...input, head, event, statePlan: compact, state: attempt?.state }));
    const plan: InventoryOnceSegmentedOperationPlan = {
      format: 'inventoryonce-segmented-plan-v1',
      baseCatalogRoot: head.catalogRoot,
      catalogRoot: head.catalogRoot,
      baseRecordSequence: head.recordSequence,
      deficitPolicy: InventoryDeficitPolicy.Reject,
      event,
      statePlan: completeState,
      receipt: {
        operationId: input.operationId,
        recordedAtEpochMs: input.recordedAtEpochMs,
        worldRevision: head.revision + 1,
        eventId: event.eventId,
      },
    };
    const created = await this.beginSegmentedOperation(
      head,
      input.operationId,
      input.intentFingerprint,
      plan
    );
    if (created === undefined) return undefined;
    const receipt = await this.finishSegmentedOperation(input.operationId, created, plan, attempt?.state);
    const publishedEvent = created ? event : (await this.readOperation(input.operationId))?.event;
    if (!publishedEvent)
      throw new Error('InventoryOnce placement receipt references a missing event.');
    return {
      event: publishedEvent,
      worldRevision: receipt.worldRevision,
      recordedAtEpochMs: receipt.recordedAtEpochMs,
      replayed: !created,
    };
  }

  /** Apply eligible native stock events to exact touched positions using the public core segment reducer. */
  async commitSegmentedStockEvent(
    input: CommitInventorySegmentedStockEventInput,
    onWorldProjectionRequired?: () => void,
  ): Promise<CommitInventorySegmentedStockEventResult | undefined> {
    await this.ready;
    if (this.worldProjectionOnly) {
      onWorldProjectionRequired?.();
      return undefined;
    }
    if (!input.operationId.trim() || !input.intentFingerprint.trim()) return undefined;
    const { head, operation: earlier, attempt } = await this.readClaim(input.operationId, input.snapshot);
    if (earlier) {
      if (earlier.intentFingerprint !== input.intentFingerprint)
        throw new Error('InventoryOnce stock operationId has a different retained intent.');
      // Either publication route can own this exact applying operation.
      const retained = await replayInventoryOperation(this, earlier);
      return retained?.event && retained.state === InventoryDurableOperationState.Completed
        ? {
            event: retained.event,
            worldRevision: retained.receipt.worldRevision,
            recordedAtEpochMs: retained.recordedAtEpochMs,
            replayed: true,
          }
        : undefined;
    }
    // Keep peer repair on the indexed route instead of declining an unchanged publication head.
    if (head.fenceKind !== InventoryOnceFenceKind.None)
      assertHeadCanClaimOperation(head, head.revision);
    if (input.expectedWorldRevision !== undefined && input.expectedWorldRevision !== head.revision)
      return undefined;
    if (
      input.expectedRecordSequence !== undefined &&
      input.expectedRecordSequence !== head.recordSequence
    )
      return undefined;
    // A historical projector can borrow the planner's evidence only under the same two publication fences.
    if ((input.event.correction !== undefined || input.event.historicalRepair !== undefined) &&
        (input.expectedWorldRevision === undefined || input.expectedRecordSequence === undefined ||
         (this.extension?.projectWorld !== undefined &&
          !(input.metadataOnlyCorrection && this.extension.projectsMetadataCorrections) &&
          !(input.history && this.extension.projectsHistory)))) return undefined;
    // The core lifecycle reducer needs both captured fences for its exact pre-event sources.
    if (
      input.event.transferLifecycle !== undefined &&
      (input.expectedWorldRevision === undefined || input.expectedRecordSequence === undefined)
    )
      return undefined;
    if (input.event.operationId !== input.operationId || !isEligibleWorldDeltaDraft(input.event))
      return undefined;
    // Let core compare and bind an accepted fact instead of applying its stock twice.
    if (
      (await this.journal.findEventByOperationId(input.operationId, head.recordSequence)) !==
      undefined
    )
      return undefined;
    const genesis = await this.initialCatalogStatePlan(
      head,
      input.catalogRoot,
      input.initialCatalog
    );
    // Core already validated this draft against its captured scoped catalogue lookup.
    const event = commitNativeInventoryEvent(input, input.event, head);
    if (!isEligibleWorldDeltaEvent(event)) return undefined;
    // Counts reconcile their observation-time evidence. Neither open counts nor claims
    // veto recording an otherwise valid ordinary physical movement.
    const physical = await this.stockEventStatePlan(
      head,
      event,
      input.deficitPolicy,
      input.placementGenealogyRole,
      attempt?.state
    );
    if (physical === undefined) return undefined;
    // Freeze physical and financial rows once, before choosing either native publication route.
    const statePlan = await this.extendEventPlan(head.revision, event, {
      rows: [...genesis.rows, ...physical.rows],
      roots: physical.roots,
    }, attempt?.state, undefined, input.history);
    if (!statePlan) {
      onWorldProjectionRequired?.();
      return undefined;
    }
    const compact = genesis.rows.length === 0 && !this.failpoint ? await this.compactRepairPlan(statePlan, attempt?.state) : undefined;
    if (compact)
      return publishedStockEvent(await this.publishWorldDelta({ ...input, head, event, statePlan: compact, state: attempt?.state }));
    // Larger selected batches use the same staged owner and chunked immutable plan as other native operations.
    const plan: InventoryOnceSegmentedOperationPlan = {
      format: 'inventoryonce-segmented-plan-v1',
      baseCatalogRoot: head.catalogRoot,
      catalogRoot: genesis.catalogRoot,
      ...(input.initialCatalog === undefined ? {} : { initialCatalog: input.initialCatalog }),
      baseRecordSequence: head.recordSequence,
      deficitPolicy: input.deficitPolicy,
      event,
      statePlan,
      receipt: {
        operationId: input.operationId,
        recordedAtEpochMs: input.recordedAtEpochMs,
        worldRevision: head.revision + 1,
        eventId: event.eventId,
      },
    };
    const created = await this.beginSegmentedOperation(
      head,
      input.operationId,
      input.intentFingerprint,
      plan,
      true
    );
    if (created === undefined) return undefined;
    const receipt = await this.finishSegmentedOperation(input.operationId, created, plan, attempt?.state);
    // A peer may have frozen this same request first; return its exact event bytes.
    const publishedEvent = created ? event : (await this.readOperation(input.operationId))?.event;
    if (!publishedEvent) throw new Error('InventoryOnce stock receipt references a missing event.');
    return {
      event: publishedEvent,
      worldRevision: receipt.worldRevision,
      recordedAtEpochMs: receipt.recordedAtEpochMs,
      replayed: !created,
    };
  }

  /** Events need a world only without an event projector; eventless work needs one unless the host ruled it out. */
  private requiresWorldProjection(event: InventoryEventDraft | undefined): boolean {
    return event === undefined ? this.eventlessNeedsWorldProjection : this.worldProjectionOnly;
  }

  /** Publish a core-planned catalogue change or unchanged declaration through the existing operation fence. */
  async commitSegmentedCatalogOperation(
    input: CommitInventorySegmentedCatalogOperationInput
  ): Promise<InventoryCatalogPublicationResult | InventoryCatalogWorldPublication | undefined> {
    const { head, operation: earlier, attempt } = await this.readClaim(input.operationId, input.snapshot);
    if (earlier) {
      if (earlier.intentFingerprint !== input.intentFingerprint)
        throw new Error('InventoryOnce catalogue operationId has a different retained intent.');
      const { receipt, event } = await replayInventoryOperation(this, earlier);
      return {
        receipt,
        ...(event === undefined ? {} : { event }),
        published: event !== undefined,
        replayed: true,
      };
    }
    if (head.fenceKind !== InventoryOnceFenceKind.None)
      assertHeadCanClaimOperation(head, head.revision);
    if (
      head.revision !== input.expectedWorldRevision ||
      head.recordSequence !== input.expectedRecordSequence
    )
      return undefined;
    const delta = input.catalogDelta;
    if (delta.baseCatalogRoot !== head.catalogRoot) return undefined;
    if (
      advanceInventoryCatalogRoot({
        catalogRoot: delta.baseCatalogRoot,
        records: delta.records,
      }) !== delta.catalogRoot
    ) {
      throw new Error('InventoryOnce catalogue delta commitment is inconsistent.');
    }
    const event =
      input.event === undefined
        ? undefined
        : commitNativeInventoryEvent(input, input.event, head);
    if (
      delta.records.length > 0 !== (event !== undefined) ||
      (event !== undefined &&
        (event.operationId !== input.operationId ||
          event.catalogDelta?.catalogRoot !== delta.catalogRoot))
    ) {
      throw new Error('InventoryOnce catalogue event differs from its frozen declaration.');
    }
    if (this.requiresWorldProjection(input.event)) return { requiresWorldPublication: true };
    const physical = await this.catalogStatePlan(head, delta.records, attempt?.state);
    const statePlan = event === undefined ? physical : await this.extendEventPlan(head.revision, event, physical);
    if (statePlan === undefined) return { requiresWorldPublication: true };
    const plan: InventoryOnceSegmentedOperationPlan = {
      format: 'inventoryonce-segmented-plan-v1',
      baseCatalogRoot: head.catalogRoot,
      catalogRoot: delta.catalogRoot,
      catalogDelta: delta,
      baseRecordSequence: head.recordSequence,
      deficitPolicy: InventoryDeficitPolicy.Reject,
      statePlan,
      ...(event === undefined ? {} : { event }),
      receipt: {
        operationId: input.operationId,
        recordedAtEpochMs: input.recordedAtEpochMs,
        worldRevision: head.revision + 1,
        ...(event === undefined ? {} : { eventId: event.eventId }),
      },
    };
    const created = await this.beginSegmentedOperation(
      head,
      input.operationId,
      input.intentFingerprint,
      plan
    );
    if (created === undefined) return undefined;
    const receipt = await this.finishSegmentedOperation(input.operationId, created, plan, attempt?.state);
    const publishedEvent = created ? event : (await this.readOperation(input.operationId))?.event;
    return {
      receipt,
      ...(publishedEvent === undefined ? {} : { event: publishedEvent }),
      published: publishedEvent !== undefined,
      replayed: !created,
    };
  }

  /** Read the current lot assertion after repairing published indexes; the caller owns the surrounding head fence. */
  async readSegmentedLotDefinition(
    input: ReadInventorySegmentedLotDefinitionInput
  ): Promise<InventoryProjectedLotDefinition | undefined> {
    await this.readHead();
    return this.state.value<InventoryProjectedLotDefinition>(
      StateKind.Lot,
      inventoryLotIdentity(input.itemId, input.lotId)
    );
  }

  /** Read the immutable owner even when its current assertion was removed. */
  async readSegmentedMetadataRoot(kind: "lot" | "placement", identity: string): Promise<string | undefined> {
    await this.readHead();
    return this.state.value<string>(kind === "lot" ? StateKind.LotRoot : StateKind.PlacementDefinitionRoot, identity);
  }

  /** Read one current placement master without unrelated physical or journal state. */
  readSegmentedPlacementNode(
    nodeId: string
  ): Promise<InventoryProjectedPlacementNodeDefinition | undefined> {
    return this.readInventoryPlacementNode(nodeId);
  }

  /** Read the retained serial-to-node binding, including a node that has already retired. */
  async readSegmentedEmbodimentNodeId(
    input: ReadInventorySegmentedEmbodimentNodeInput
  ): Promise<string | undefined> {
    const identity = inventorySerialIdentity(input.itemId, input.serialId);
    for (let attempt = 0; attempt < 8; attempt++) {
      const head = await this.readHead();
      const nodeId = await this.state.value<string>(StateKind.PlacementEmbodimentBinding, identity);
      if ((await this.readHead()).revision === head.revision) return nodeId;
    }
    throw new Error('InventoryOnce serial node binding changed while reading.');
  }

  /** Enumerate only explicitly requested placement masters at one accepted revision. */
  async listSegmentedPlacementNodes(): Promise<
    readonly InventoryProjectedPlacementNodeDefinition[]
  > {
    for (let attempt = 0; attempt < 8; attempt++) {
      const head = await this.readHead();
      const nodes = await (await this.indexedReaders(head)).placementNodes();
      if ((await this.readHead()).revision === head.revision) return nodes;
    }
    throw new Error('InventoryOnce placement metadata changed while reading.');
  }

  /** Enumerate requested item lot masters, or all lot masters when explicitly asked. */
  async listSegmentedLots(itemId?: string, lotIds?: readonly string[]): Promise<readonly InventoryProjectedLotDefinition[]> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const head = await this.readHead();
      const lots = await (await this.indexedReaders(head)).lots(itemId, lotIds);
      if ((await this.readHead()).revision === head.revision) return lots;
    }
    throw new Error('InventoryOnce lot metadata changed while reading.');
  }

  /** Read one current first-class transfer lifecycle by exact identity. */
  async readSegmentedTransfer(transferId: string): Promise<InventoryTransfer | undefined> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const head = await this.readHead();
      const transfer = await this.state.planningState(false, head.revision).value<InventoryTransfer>(StateKind.Transfer, transferId);
      if ((await this.readHead()).revision === head.revision) return transfer;
    }
    throw new Error('InventoryOnce transfer changed while reading.');
  }

  /** Read current lifecycle rows that still bind one frozen item revision. */
  async readSegmentedRevisionDependencies(
    itemRevisionId: string
  ): Promise<InventoryRevisionDependencies> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const head = await this.readHead();
      try {
        const dependencies = await new InventoryOnceIndexedRevisionDependencies(this.state).read(
          itemRevisionId
        );
        if ((await this.readHead()).revision === head.revision) return dependencies;
      } catch (error) {
        // A concurrent lifecycle close can invalidate a posting before exact current-row hydration.
        if ((await this.readHeadAfterFailure(error)).revision === head.revision) throw error;
      }
    }
    throw new Error('InventoryOnce revision dependencies changed while reading.');
  }

  /** Read one immutable event within the captured published journal prefix. */
  async readSegmentedEvent(eventId: string): Promise<InventoryCommittedEvent | undefined> {
    const head = await this.readHead();
    return this.journal.findEventById(eventId, head.recordSequence);
  }

  /** Read one current reservation and exact immutable lifecycle evidence at one revision. */
  async readSegmentedReservationState(
    input: ReadInventorySegmentedReservationStateInput
  ): Promise<InventorySegmentedReservationState> {
    const capture = input.snapshot && this.attempts.get(input.snapshot);
    for (let attempt = 0; attempt < 8; attempt++) {
      const head = capture?.head ?? await this.readHead();
      const [claim, current, retry] = await (capture?.state ?? this.state).reservationFacts(input.reservationId, input.operationId);
      const reservation = claim && JSON.parse(claim.payloadJson) as InventoryReservation;
      const currentOperation = current && JSON.parse(current.payloadJson) as InventoryReservationOperation;
      const operation = retry && JSON.parse(retry.payloadJson) as InventoryReservationOperation;
      if (!capture && (await this.readHead()).revision !== head.revision) continue;
      return {
        ...(reservation === undefined ? {} : { reservation }),
        ...(currentOperation === undefined ? {} : { currentOperation }),
        ...(operation === undefined ? {} : { operation }),
      };
    }
    throw new Error('InventoryOnce reservation state changed while reading.');
  }

  /** Read only the item definitions needed by this reservation query or publication before following its posting trees. */
  private async readReservationQualifiedDimensions(
    catalogRoot: string,
    itemRevisionIds: readonly string[],
    initialCatalog?: InventoryCatalogSnapshot,
    reader: InventoryCatalogKeyedReader = this
  ): Promise<InventoryReservationQualifiedDimensionsForRevision> {
    /** A batch can contain several positions or lifecycle versions of the same immutable item revision. */
    const revisionIds = [...new Set(itemRevisionIds)];
    /** Both the query and its interval producer must use the complete declared dimension list, including absent values. */
    const qualifiedDimensionIdsByRevision = new Map<string, readonly string[]>();
    if (revisionIds.length > 0) {
      if (initialCatalog !== undefined) {
        // The first reservation can publish configured definitions before any durable catalogue row exists.
        const selectedRevisionIds = new Set(revisionIds);
        for (const revision of initialCatalog.itemRevisions) {
          if (selectedRevisionIds.has(revision.revisionId)) {
            qualifiedDimensionIdsByRevision.set(
              revision.revisionId,
              revision.qualifiedDimensions.map(/** Map each selected dimension to its exact retained identity. */ (dimension) => dimension.dimensionId)
            );
          }
        }
      } else {
        /** These exact records belong to the caller's captured catalogue root; no revision list or full catalogue is read. */
        const records = await reader.readInventoryCatalogRecords({
          catalogRoot,
          keys: revisionIds.map(/** Map each selected id to its exact retained identity. */ (id) => ({ kind: InventoryCatalogRecordKind.ItemRevision, id })),
        });
        for (let index = 0; index < revisionIds.length; index++) {
          const record = records[index];
          if (record?.kind !== InventoryCatalogRecordKind.ItemRevision) {
            throw new Error('InventoryOnce reservation index references a missing item revision.');
          }
          qualifiedDimensionIdsByRevision.set(
            revisionIds[index]!,
            record.definition.qualifiedDimensions.map(/** Map each selected dimension to its exact retained identity. */ (dimension) => dimension.dimensionId)
          );
        }
      }
    }
    // Exact, revision-wide, diagnostic and deficit-only queries never call this lookup or read definitions above.
    return /** Resolve the selected typed input for this indexed operation. */ (itemRevisionId) => {
      const dimensionIds = qualifiedDimensionIdsByRevision.get(itemRevisionId);
      if (dimensionIds === undefined)
        throw new Error('InventoryOnce reservation index did not prepare this item revision.');
      return dimensionIds;
    };
  }

  /** Select lifecycle intervals relevant to the core's explicit scope and occurrence cut. */
  async querySegmentedReservations(
    input: QueryInventorySegmentedReservationsInput
  ): Promise<InventorySegmentedReservationQueryResult> {
    const capture = input.snapshot && this.attempts.get(input.snapshot);
    const reservations = capture ? new InventoryOnceIndexedReservations(capture.state) : this.reservations;
    for (let attempt = 0; attempt < 8; attempt++) {
      const head = capture?.head ?? await this.readHead();
      try {
        /** Only ordinary positive-position branches need the item's declared qualified dimensions. */
        const itemRevisionIds: string[] = [];
        if (
          input.selection !== InventoryReservationQuerySelection.ExactAllocations &&
          input.selection !== InventoryReservationQuerySelection.BroadRepresentatives
        ) {
          for (const positionQuery of input.positions ?? []) {
            // The core's matching clause ignores other revisions before asking for dimensions.
            const revisionId = positionQuery.position.itemRevisionId;
            if (!positionQuery.deficitPool &&
                (input.itemRevisionId === undefined || revisionId === input.itemRevisionId))
              itemRevisionIds.push(revisionId);
          }
        }
        /** An initialized empty history needs no unpublished configured definitions; a populated index still resolves them exactly. */
        const emptyResult =
          head.catalogRoot === INVENTORY_EMPTY_CATALOG_ROOT && itemRevisionIds.length > 0
            ? await reservations.queryIfEmpty(input)
            : undefined;
        const result =
          emptyResult ??
          (await reservations.query(
            input,
            await this.readReservationQualifiedDimensions(head.catalogRoot, itemRevisionIds, undefined, capture ? input.snapshot : this)
          ));
        if (capture || (await this.readHead()).revision === head.revision) return result;
      } catch (error) {
        // A committed rotation can replace several rows while this older attempt is reading.
        if (capture || (await this.readHeadAfterFailure(error)).revision === head.revision) throw error;
      }
    }
    throw new Error('InventoryOnce reservation query changed while reading.');
  }

  /** Publish one core-owned reservation change and optional physical consumption together. */
  async commitSegmentedReservationOperation(
    input: CommitInventorySegmentedReservationOperationInput
  ): Promise<CommitInventoryReservationOperationResult | undefined> {
    if (this.requiresWorldProjection(input.event)) {
      await this.ready;
      return undefined;
    }
    const { head, operation: earlier, attempt } = await this.readClaim(input.operationId, input.snapshot);
    if (earlier) {
      if (earlier.intentFingerprint !== input.intentFingerprint)
        throw new Error('InventoryOnce reservation operationId has a different retained intent.');
      const { receipt, event } = await replayInventoryOperation(this, earlier);
      const state = await this.readSegmentedReservationState({
        reservationId: input.reservationDelta.reservation.reservationId,
      });
      if (!state.reservation)
        throw new Error('InventoryOnce reservation receipt references a missing reservation.');
      return {
        receipt,
        reservation: state.reservation,
        ...(event === undefined ? {} : { event }),
        replayed: true,
      };
    }
    if (head.fenceKind !== InventoryOnceFenceKind.None)
      assertHeadCanClaimOperation(head, head.revision);
    if (
      head.revision !== input.expectedWorldRevision ||
      head.recordSequence !== input.expectedRecordSequence
    )
      return undefined;
    const delta = input.reservationDelta;
    if (
      delta.operation.operationId !== input.operationId ||
      delta.operation.reservationId !== delta.reservation.reservationId
    ) {
      throw new Error('InventoryOnce reservation delta disagrees with its operation identity.');
    }
    const genesis = await this.initialCatalogStatePlan(
      head,
      input.catalogRoot,
      input.initialCatalog
    );
    const event =
      input.event === undefined
        ? undefined
        : commitNativeInventoryEvent(input, input.event, head, {
          reservationId: delta.reservation.reservationId,
        });
    if (
      event &&
      (event.kind !== InventoryEventKind.Issue ||
        event.operationId !== input.operationId ||
        !isEligibleWorldDeltaEvent(event))
    )
      return undefined;
    const physical =
      event === undefined
        ? { rows: [], roots: JSON.parse(head.stateRootsJson) as InventoryOnceStateRoots }
        : await this.stockEventStatePlan(head, event, input.deficitPolicy, undefined, attempt?.state);
    if (physical === undefined) return undefined;
    const previousOperation = await (attempt?.state ?? this.state).value<InventoryReservationOperation>(
      StateKind.ReservationCurrentOperation, delta.reservation.reservationId
    );
    let reservationPlan: InventoryOnceStatePlan;
    try {
      /** Closing the previous interval and opening the next one can touch distinct frozen item definitions. */
      const itemRevisionIds: string[] = [];
      for (const operation of [previousOperation, delta.operation]) {
        if (operation === undefined) continue;
        const reservation = operation.reservationAfter;
        // Exact holds already have position keys; terminal versions do not create posting intervals.
        if (
          reservation.status === InventoryReservationStatus.Active &&
          reservation.allocations.length === 0
        ) {
          itemRevisionIds.push(reservation.itemRevisionId);
        }
      }
      const qualifiedDimensionIdsForRevision = await this.readReservationQualifiedDimensions(
        head.catalogRoot,
        itemRevisionIds,
        input.initialCatalog,
        attempt ? input.snapshot : this
      );
      const reservations = attempt ? new InventoryOnceIndexedReservations(attempt.state) : this.reservations;
      const changes = await reservations.prepare({
        ...(previousOperation === undefined ? {} : { previousOperation }),
        operation: delta.operation,
        qualifiedDimensionIdsForRevision,
      });
      reservationPlan = inventoryOnceStatePlan(changes.before, changes.after, physical.roots);
    } catch (error) {
      // A changed publication invalidates this optimistic tree path; stable corruption still fails.
      if ((await this.readHeadAfterFailure(error)).revision !== head.revision) return undefined;
      throw error;
    }
    const combined = {
      rows: [...genesis.rows, ...physical.rows, ...reservationPlan.rows],
      roots: reservationPlan.roots,
    };
    const statePlan =
      event === undefined ? combined : await this.extendEventPlan(head.revision, event, combined, attempt?.state);
    if (!statePlan) return undefined;
    const compact = genesis.rows.length === 0 && !this.failpoint ? await this.compactRepairPlan(statePlan, attempt?.state) : undefined;
    if (compact) {
      if (!(await this.operationIdentityIsFree(head, input.operationId, event))) return undefined;
      const published = await this.publishWorldDelta({ ...input, head, event, statePlan: compact, state: attempt?.state });
      if (published === undefined) return undefined;
      const { operation: { receipt, event: publishedEvent }, reservationOperation, replayed } = published;
      const reservation = reservationOperation?.reservationAfter ??
        (await this.readSegmentedReservationState({ reservationId: delta.reservation.reservationId })).reservation;
      if (!reservation) throw new Error('InventoryOnce published reservation is missing.');
      return { receipt, reservation, ...(publishedEvent === undefined ? {} : { event: publishedEvent }), replayed };
    }
    const plan: InventoryOnceSegmentedOperationPlan = {
      format: 'inventoryonce-segmented-plan-v1',
      baseCatalogRoot: head.catalogRoot,
      catalogRoot: genesis.catalogRoot,
      ...(input.initialCatalog === undefined ? {} : { initialCatalog: input.initialCatalog }),
      baseRecordSequence: head.recordSequence,
      deficitPolicy: input.deficitPolicy,
      reservationDelta: delta,
      statePlan,
      ...(event === undefined ? {} : { event }),
      receipt: {
        operationId: input.operationId,
        recordedAtEpochMs: input.recordedAtEpochMs,
        worldRevision: head.revision + 1,
        reservationId: delta.reservation.reservationId,
        ...(event === undefined ? {} : { eventId: event.eventId }),
      },
    };
    const created = await this.beginSegmentedOperation(
      head,
      input.operationId,
      input.intentFingerprint,
      plan
    );
    if (created === undefined) return undefined;
    const receipt = await this.finishSegmentedOperation(input.operationId, created, plan, attempt?.state);
    const state = created && (await this.readHead()).revision === receipt.worldRevision
      ? { reservation: delta.reservation }
      : await this.readSegmentedReservationState({ reservationId: delta.reservation.reservationId });
    if (!state.reservation) throw new Error('InventoryOnce published reservation is missing.');
    const publishedEvent = created ? event : (await this.readOperation(input.operationId))?.event;
    return {
      receipt,
      reservation: state.reservation,
      ...(publishedEvent === undefined ? {} : { event: publishedEvent }),
      replayed: !created,
    };
  }

  /** The count planner supplies a published immutable sequence from its fenced head. */
  readInventoryOccurrenceBound(sequence: number): Promise<number> {
    return this.journal.occurrenceBoundThrough(sequence);
  }

  /** Read one count and lifecycle identity under one accepted publication revision. */
  async readSegmentedCountState(
    input: ReadInventorySegmentedCountStateInput
  ): Promise<InventorySegmentedCountState> {
    const capture = input.snapshot && this.attempts.get(input.snapshot);
    for (let attempt = 0; attempt < 8; attempt++) {
      const head = capture?.head ?? await this.readHead();
      const [row, retry] = input.operationId === undefined
        ? [await (capture?.state ?? this.state).fact(StateKind.Count, input.countId), undefined]
        : await (capture?.state ?? this.state).countPair(input.countId, input.operationId);
      // Exact kind and key checks precede decoding both core-owned payloads.
      const count = row && JSON.parse(row.payloadJson) as InventoryCount;
      const operation = retry && JSON.parse(retry.payloadJson) as InventoryCountBookDelta['operation'];
      if (!capture && (await this.readHead()).revision !== head.revision) continue;
      return {
        ...(count === undefined ? {} : { count }),
        ...(operation === undefined ? {} : { operation }),
      };
    }
    throw new Error('InventoryOnce count state changed while reading.');
  }

  /** Publish the core-owned count delta and optional adjustment with its frozen source costs. */
  async commitSegmentedCountOperation(
    input: CommitInventorySegmentedCountOperationInput
  ): Promise<CommitInventoryCountOperationResult | undefined> {
    if (this.requiresWorldProjection(input.event)) {
      await this.ready;
      return undefined;
    }
    const { head, operation: earlier, attempt } = await this.readClaim(input.operationId, input.snapshot);
    if (earlier) {
      if (earlier.intentFingerprint !== input.intentFingerprint)
        throw new Error('InventoryOnce count operationId has a different retained intent.');
      const { receipt, event } = await replayInventoryOperation(this, earlier);
      const state = await this.readSegmentedCountState({
        countId: input.countDelta.count.countId,
        operationId: input.operationId,
      });
      if (!state.count) throw new Error('InventoryOnce count receipt references a missing count.');
      return {
        receipt,
        count: state.count,
        ...(event === undefined ? {} : { event }),
        replayed: true,
      };
    }
    // Core resumes an Applying operation before retrying this captured revision.
    if (head.fenceKind !== InventoryOnceFenceKind.None)
      assertHeadCanClaimOperation(head, head.revision);
    if (
      head.revision !== input.expectedWorldRevision ||
      head.recordSequence !== input.expectedRecordSequence
    )
      return undefined;
    const genesis = await this.initialCatalogStatePlan(
      head,
      input.catalogRoot,
      input.initialCatalog
    );
    const event =
      input.event === undefined
        ? undefined
        : commitNativeInventoryEvent(input, input.event, head, {
          countId: input.countDelta.count.countId,
        });
    if (
      event &&
      (event.kind !== InventoryEventKind.CountAdjustment || !isEligibleWorldDeltaEvent(event))
    )
      return undefined;
    // Compare the final discrepancy with its frozen cost even for eventless completion.
    // A newly recorded earlier fact must not silently reprice an interrupted count.
    const countEvidence = this.extension?.validateCount?.(input.countDelta.count, event);
    const physical =
      event === undefined
        ? { rows: [], roots: JSON.parse(head.stateRootsJson) as InventoryOnceStateRoots }
        : await this.stockEventStatePlan(head, event, input.deficitPolicy, undefined, attempt?.state);
    if (physical === undefined) return undefined;
    const countId = input.countDelta.count.countId;
    // The planner already loaded these two slots. Direct adapter commits read them here.
    const [previousCount, previousOperation] = await (attempt?.state ?? this.state).countPair(countId, input.operationId);
    const before = [
      ...(previousCount ? inventoryOnceCountFacts(JSON.parse(previousCount.payloadJson) as InventoryCount) : []),
      ...(previousOperation ? [previousOperation] : []),
    ];
    const countPlan = inventoryOnceStatePlan(
      before,
      [
        ...inventoryOnceCountFacts(input.countDelta.count),
        inventoryOnceStateFact(
          StateKind.CountOperation,
          input.countDelta.operation.operationId,
          input.countDelta.operation
        ),
      ],
      physical.roots
    );
    const combined = {
      rows: [...genesis.rows, ...physical.rows, ...countPlan.rows],
      roots: countPlan.roots,
    };
    const statePlan =
      event === undefined
        ? combined
        : await this.extendEventPlan(head.revision, event, combined, attempt?.state, countEvidence);
    if (!statePlan) return undefined;
    const compact = genesis.rows.length === 0 && !this.failpoint ? await this.compactRepairPlan(statePlan, attempt?.state) : undefined;
    if (compact) {
      if (!(await this.operationIdentityIsFree(head, input.operationId, event))) return undefined;
      const published = await this.publishWorldDelta({ ...input, head, event, statePlan: compact, state: attempt?.state });
      if (published === undefined) return undefined;
      const { operation: { receipt, event: publishedEvent }, count: current, replayed } = published;
      const count = current ?? (await this.readSegmentedCountState({ countId })).count;
      if (count === undefined) throw new Error('InventoryOnce published count is missing.');
      return { receipt, count, ...(publishedEvent === undefined ? {} : { event: publishedEvent }), replayed };
    }
    const plan: InventoryOnceSegmentedOperationPlan = {
      format: 'inventoryonce-segmented-plan-v1',
      baseCatalogRoot: head.catalogRoot,
      catalogRoot: genesis.catalogRoot,
      ...(input.initialCatalog === undefined ? {} : { initialCatalog: input.initialCatalog }),
      baseRecordSequence: head.recordSequence,
      deficitPolicy: input.deficitPolicy,
      countDelta: input.countDelta,
      statePlan,
      ...(event === undefined ? {} : { event }),
      receipt: {
        operationId: input.operationId,
        recordedAtEpochMs: input.recordedAtEpochMs,
        worldRevision: head.revision + 1,
        countId: input.countDelta.count.countId,
        ...(event === undefined ? {} : { eventId: event.eventId }),
      },
    };
    const created = await this.beginSegmentedOperation(
      head,
      input.operationId,
      input.intentFingerprint,
      plan
    );
    if (created === undefined) return undefined;
    const receipt = await this.finishSegmentedOperation(input.operationId, created, plan, attempt?.state);
    /** Reuse this call's count only while its completed revision is still the current published head. */
    let count: InventoryCount | undefined;
    if (created && input.countDelta.count.status === 'completed') {
      // A terminal count cannot be modified by another count command.
      count = input.countDelta.count;
    } else if (created) {
      // readHead finishes pending journal and current-row writes before returning this revision.
      const publishedHead = await this.readHead();
      if (
        publishedHead.revision === receipt.worldRevision &&
        publishedHead.fenceKind === InventoryOnceFenceKind.None
      ) {
        count = input.countDelta.count;
      }
    }
    // A peer's later count, an applying fence, and every replay still require the current stored row.
    if (count === undefined) {
      count = (await this.readSegmentedCountState({ countId: input.countDelta.count.countId }))
        .count;
    }
    if (count === undefined) throw new Error('InventoryOnce published count is missing.');
    const publishedEvent = created ? event : (await this.readOperation(input.operationId))?.event;
    return {
      receipt,
      count,
      ...(publishedEvent === undefined ? {} : { event: publishedEvent }),
      replayed: !created,
    };
  }

  /** A receipt miss remains authoritative until another claim or compact publication changes the head. */
  private currentAttempt(head: InventoryOnceHeadState, operationId: string, snapshot?: InventoryOnceReadSnapshot) {
    const attempt = snapshot && this.attempts.get(snapshot);
    return attempt?.operationId === operationId && head.revision === attempt.head.revision &&
      head.fenceEpoch === attempt.head.fenceEpoch && head.fenceKind === InventoryOnceFenceKind.None ? attempt : undefined;
  }

  /** Check the exact retry identity under the same head used for admission and claim. */
  private async readClaim(operationId: string, snapshot?: InventoryOnceReadSnapshot) {
    let head = await this.readHead();
    const attempt = this.currentAttempt(head, operationId, snapshot);
    if (attempt) return { head, operation: undefined, attempt };
    if (head.fenceKind !== InventoryOnceFenceKind.None) {
      // This can finish a published peer's repair or find an applying owner.
      const operation = await this.readOperation(operationId);
      if (operation) return { head, operation };
      head = await this.readHead();
      if (head.fenceKind !== InventoryOnceFenceKind.None)
        assertHeadCanClaimOperation(head, head.revision);
    }
    const history = await this.readOperationHistory(operationId);
    return { head, operation: history && operationFromHistory(history) };
  }

  /** Carry the successful claim through conditional writes. A lost stage rejoins durable recovery. */
  private async finishSegmentedOperation(
    operationId: string,
    head: InventoryOnceHeadState | false,
    plan: InventoryOnceSegmentedOperationPlan,
    state?: InventoryOnceIndexedState
  ): Promise<InventoryOperationReceipt> {
    if (!head) return resumeInventoryDurableOperation(this, operationId);
    for (const [field, stage] of operationStages) {
      if (head[field]) continue;
      await this.fire(stage, 'before', operationId);
      if (!(await this.markOperationFlag(head, field))) return resumeInventoryDurableOperation(this, operationId);
      await this.fire(stage, 'after', operationId);
    }
    // Each flag was either part of the claim or advanced under its exact non-aborted fence.
    return this.completeSegmentedOperation({
      ...head, eventWritten: true, projectionWritten: true, reservationsWritten: true,
      countsWritten: true, receiptWritten: true,
    }, plan, state);
  }

  /** An accepted event can own an operation id without a terminal receipt. */
  private async operationIdentityIsFree(
    head: InventoryOnceHeadState,
    operationId: string,
    event: InventoryCommittedEvent | undefined
  ): Promise<boolean> {
    if ((await this.journal.findEventByOperationId(operationId, head.recordSequence)) === undefined) return true;
    // Keep a peer's applying fence and a moved head ahead of the identity check.
    const current = await this.readHead();
    if (current.fenceKind !== InventoryOnceFenceKind.None)
      assertHeadCanClaimOperation(current, head.revision);
    // An eventless plan cannot take the operation id of an accepted kernel event.
    if (current.revision === head.revision && event === undefined)
      throw new Error('InventoryOnce operationId has a different retained intent.');
    return false;
  }

  /** Retain one native plan behind the same Applying fence used by generic repair. */
  private async beginSegmentedOperation(
    head: InventoryOnceHeadState,
    operationId: string,
    intentFingerprint: string,
    plan: InventoryOnceSegmentedOperationPlan,
    operationPostingChecked = false
  ): Promise<InventoryOnceHeadState | false | undefined> {
    // readClaim checked the receipt after capturing this fence epoch. Any intervening
    // claim, even an abort without a revision change, invalidates the CAS below.
    if (!operationPostingChecked && !(await this.operationIdentityIsFree(head, operationId, plan.event)))
      return undefined;
    if (
      plan.event !== undefined &&
      (await this.journal.findEventById(plan.event.eventId, head.recordSequence)) !== undefined
    ) {
      // A retained retry owns replay; a new identity must decline before claiming Applying.
      const current = await this.readHead();
      if (current.fenceKind !== InventoryOnceFenceKind.None)
        assertHeadCanClaimOperation(current, head.revision);
      if (current.revision !== head.revision) return undefined;
      throw new Error('InventoryOnce eventId already belongs to a retained event.');
    }
    if (plan.baseCatalogRoot !== head.catalogRoot)
      throw new InventoryCatalogRevisionConflictError(plan.baseCatalogRoot, head.catalogRoot);
    await this.fire(InventoryStorageWriteStage.Begin, 'before', operationId);
    const blob = await this.blobs.put('operation-plan-v1', plan);
    const input: InventoryOnceOperationFenceInput = {
      operationId,
      intentFingerprint,
      baseRevision: head.revision,
      recordedAtEpochMs: plan.receipt.recordedAtEpochMs,
      plan,
    };
    for (let observed = head; ;) {
      const claim = {
        ...operationFenceReplacement(this.namespaceId, input, observed.worldRoot, blob.blobId),
        fenceEpoch: observed.fenceEpoch + 1,
      };
      const claimed = await this.documents.compareAndSet(
        INVENTORY_ONCE_HEAD_CLASS,
        this.headObjectId,
        {
          revision: head.revision,
          recordSequence: head.recordSequence,
          worldRoot: observed.worldRoot,
          catalogRoot: plan.baseCatalogRoot,
          fenceKind: InventoryOnceFenceKind.None,
          fenceEpoch: observed.fenceEpoch,
          stateIndexedRevision: head.revision,
          journalIndexedThrough: head.recordSequence,
        },
        claim
      );
      if (claimed) {
        await this.fire(InventoryStorageWriteStage.Begin, 'after', operationId);
        return { ...observed, ...claim };
      }
      // Capture the epoch before checking an exact terminal receipt: a later
      // abort invalidates our next claim rather than reopening that identity.
      const current = await this.readHead();
      const retained = await this.readOperation(operationId);
      if (retained) {
        if (retained.intentFingerprint !== intentFingerprint)
          throw new Error('InventoryOnce operationId has a different retained intent.');
        if (retained.state === InventoryDurableOperationState.Aborted)
          throw new Error('Aborted inventory operation identity cannot be reused.');
        return false;
      }
      if (current.fenceKind !== InventoryOnceFenceKind.None)
        assertHeadCanClaimOperation(current, head.revision);
      // An unrelated canonical claim can materialize this same publication.
      // Retry with its current root in both the claim and the new fence.
      if (current.revision !== head.revision || current.recordSequence !== head.recordSequence ||
          current.catalogRoot !== head.catalogRoot ||
          current.fenceEpoch <= observed.fenceEpoch) return undefined;
      observed = current;
    }
  }

  /** Freeze exact changed rows; only a composition planner marks its source placement as context instead of a consumed input. */
  private async stockEventStatePlan(
    head: InventoryOnceHeadState,
    event: InventoryCommittedEvent,
    deficitPolicy: InventoryDeficitPolicy,
    placementGenealogyRole?: CommitInventorySegmentedStockEventInput['placementGenealogyRole'],
    state = this.state
  ): Promise<InventoryOnceStatePlan | undefined> {
    try {
      const reader = await this.indexedReaders(head, state);
      /** Exact predecessors removed from the authenticated physical roots when this event publishes. */
      const before: InventoryOnceStateFact[] = [];
      /** Selected pre-event stock keeps source capacity and positive-layer age for shared core rules. */
      const positions: InventoryOnceIndexedPosition[] = [];
      const starts: Record<string, number> = {};
      // A correction can omit a master without naming it in the new event. Check both prior owners
      // and share these journal reads with the placement planner at the same captured sequence.
      const correctionSources = event.correction === undefined ? undefined : new Map<string, InventoryCommittedEvent>();
      if (event.correction && correctionSources) {
        for (const id of [event.correction.correctsEventId, event.correction.supersedesCorrectionEventId]) {
          if (id === undefined) continue;
          const source = await this.journal.findEventById(id, head.recordSequence);
          if (!source) return undefined;
          correctionSources.set(id, source);
        }
      }
      // Include each serial's existing positive owner in the same public stock-rule trial.
      const positionIds = new Set(
        event.stockEffects.map(/** Map each selected effect to its exact retained identity. */ (effect) => inventoryStockPositionIdentity(effect.position))
      );
      for (const row of event.historicalImpact?.restatedPositions ?? [])
        positionIds.add(inventoryStockPositionIdentity(row.key));
      // A change to the first receipt time can move FIFO priority with no stock effect.
      for (const override of event.positiveLayerProvenanceOverrides ?? []) {
        positionIds.add(inventoryStockPositionIdentity(override.position));
      }
      /** A touched serial with no final positive row must not fall back to its old owner. */
      const serials = new Set<string>();
      /** Retained serial bindings also control whether a conserved arrival may settle destination debt. */
      const boundNodeIds = new Map<string, string | undefined>();
      const positionReader = reader.positionReader();
      const serialKeys = [];
      for (const { position } of event.stockEffects) {
        if (position.serialId === undefined) continue;
        const identity = inventorySerialIdentity(position.itemId, position.serialId);
        if (serials.has(identity)) continue;
        serials.add(identity);
        serialKeys.push(position);
      }
      if (serials.size) {
        const ids = [...serials];
        const [owners, bindings] = await Promise.all([
          reader.positiveSerials(serialKeys),
          state.factsByKeys(StateKind.PlacementEmbodimentBinding, ids),
        ]);
        for (const [i, identity] of ids.entries()) boundNodeIds.set(identity, bindings[i]?.placementNodeId);
        for (const owner of owners.values()) positionIds.add(inventoryStockPositionIdentity(owner.key));
      }
      for (const row of await state.factsByKeys(StateKind.Position, [...positionIds])) {
        if (!row) continue;
        const id = row.recordKey;
        before.push(row);
        const value = JSON.parse(row.payloadJson) as InventoryOnceIndexedPosition;
        positions.push(value);
        if (value.position.key.whereaboutsId !== undefined)
          before.push(inventoryOnceWhereaboutsPositionFact(id, value));
        if (value.layerStartedAtEpochMs !== undefined) starts[id] = value.layerStartedAtEpochMs;
      }
      /** The shared lifecycle owner checks physical source capacity before the stock trial, as replay does. */
      let nextTransfer: InventoryTransfer | undefined;
      if (event.transferLifecycle !== undefined) {
        const transferId = event.transferLifecycle.transferId;
        const previousFact = await state.fact(StateKind.Transfer, transferId);
        // Retain every old source-revision membership in the same plan as the current transfer row.
        const previous =
          previousFact === undefined
            ? undefined
            : (JSON.parse(previousFact.payloadJson) as InventoryTransfer);
        if (previous !== undefined) before.push(...inventoryOnceTransferFacts(previous));
        /** Lifecycle admission checks only exact negative-effect sources before their stock changes. */
        const sourceIds = new Set<string>();
        for (const effect of event.stockEffects)
          if (effect.measurementsDelta.primary.quantity.amountMinor < 0)
            sourceIds.add(inventoryStockPositionIdentity(effect.position));
        const sourceEntries: [string, InventoryStockPosition][] = [];
        for (const value of positions) {
          const identity = inventoryStockPositionIdentity(value.position.key);
          if (sourceIds.has(identity)) sourceEntries.push([identity, value.position]);
        }
        const sources = Object.fromEntries(sourceEntries);
        const transfers: Record<string, InventoryTransfer> =
          previous === undefined ? {} : Object.fromEntries([[transferId, previous]]);
        nextTransfer = applyInventoryTransferLifecycleEvent(transfers, sources, event)[transferId];
      }
      const segment = createInMemoryInventorySegmentedPositionStore({
        positions: positions.map(/** Project the selected value for this bounded operation. */ (value) => value.position),
        positiveLayerStarts: starts,
        revision: head.revision,
      });
      segment.applyStockEffects({
        expectedRevision: head.revision,
        nextRevision: head.revision + 1,
        event,
        deficitPolicy,
        /** Embodied conserved arrivals must stay positive instead of erasing their carrier into debt. */
        boundNodeId: (serialIdentity) => boundNodeIds.get(serialIdentity),
      });
      const after: InventoryOnceStateFact[] = [];
      for (const [id, position] of Object.entries(segment.materialize().positions)) {
        const start = segment.positiveLayerStart(id);
        const value = { position, ...(start === undefined ? {} : { layerStartedAtEpochMs: start }) };
        if (position.key.whereaboutsId !== undefined) after.push(inventoryOnceWhereaboutsPositionFact(id, value));
        after.push(inventoryOncePositionFact(id, value));
      }
      if (nextTransfer !== undefined) after.push(...inventoryOnceTransferFacts(nextTransfer));
      // Metadata and embodied lifetimes use the same event-final stock as physical publication.
      const placementReader = reader.placementReader();
      const embodiment = await planInventorySegmentedEmbodiment({
        event,
        reader: {
          /** Exact pre-event definition, including retained retirement metadata. */
          node: (nodeId) => reader.node(nodeId),
          /** Removed definitions keep their original event owner. */
          rootEventId: (nodeId) =>
            state.value<string>(StateKind.PlacementDefinitionRoot, nodeId),
          /** Retired serial bindings remain reserved independently of positive stock. */
          boundNodeId: (serial) => {
            const identity = inventorySerialIdentity(serial.itemId, serial.serialId);
            return boundNodeIds.has(identity)
              ? boundNodeIds.get(identity)
              : state.value<string>(StateKind.PlacementEmbodimentBinding, identity);
          },
          /** Changed serials use the final trial even when their last positive stock disappeared. */
          finalPositivePosition: (serial) =>
            serials.has(inventorySerialIdentity(serial.itemId, serial.serialId))
              ? segment.positivePositionBySerial(serial.itemId, serial.serialId)
              : positionReader.positivePositionBySerial(serial.itemId, serial.serialId),
          /** A selected depleted position stays absent; untouched positions come from the accepted head. */
          finalPosition: (positionId) =>
            positionIds.has(positionId)
              ? segment.position(positionId)
              : positionReader.position(positionId),
          /** Signed direct contents prevent retirement even when the remaining quantity is negative. */
          positionsByPlacement: (nodeId) => positionReader.positionsByPlacement(nodeId),
          /** Only exact parents and required ancestors are captured by the core. */
          parentNodeId: (nodeId) => placementReader.parentNodeId(nodeId),
          /** Immediate child membership is read through the existing parent index. */
          childNodeIds: (nodeId) => placementReader.childNodeIds(nodeId),
          /** Historical authority is limited to the accepted immutable journal prefix. */
          retainedEvent: async (eventId) => correctionSources?.get(eventId) ?? this.journal.findEventById(eventId, head.recordSequence),
        },
      });
      // Persist only core-produced final metadata and edge changes. Repair reuses these frozen rows.
      for (const change of embodiment.nodeChanges) {
        const previous = await state.fact(StateKind.PlacementDefinition, change.nodeId);
        if (previous) before.push(previous);
        if (change.projectedNode !== undefined)
          after.push(
            inventoryOnceStateFact(
              StateKind.PlacementDefinition,
              change.nodeId,
              change.projectedNode,
              {
                placementNodeId: change.nodeId,
                itemId: change.projectedNode.definition.embodiedBy?.itemId ?? '',
                serialId: change.projectedNode.definition.embodiedBy?.serialId ?? '',
              }
            )
          );
      }
      for (const change of embodiment.rootChanges) {
        const previous = await state.fact(StateKind.PlacementDefinitionRoot, change.nodeId);
        if (previous) before.push(previous);
        after.push(
          inventoryOnceStateFact(
            StateKind.PlacementDefinitionRoot,
            change.nodeId,
            change.rootEventId,
            { placementNodeId: change.nodeId }
          )
        );
      }
      for (const change of embodiment.bindingChanges) {
        const previous = await state.fact(
          StateKind.PlacementEmbodimentBinding,
          change.serialIdentity
        );
        if (previous) before.push(previous);
        if (change.nodeId !== undefined)
          after.push(
            inventoryOnceStateFact(
              StateKind.PlacementEmbodimentBinding,
              change.serialIdentity,
              change.nodeId,
              { placementNodeId: change.nodeId }
            )
          );
      }
      // Core has checked the complete final forest. Do not replay these as independent one-edge moves.
      const parents = await state.factsByKeys(StateKind.Placement,
        embodiment.placementChanges.map(/** Exact edges replaced together. */ change => change.nodeId));
      for (const previous of parents) if (previous) before.push(previous);
      for (const change of embodiment.placementChanges) {
        if (change.toParentNodeId !== undefined)
          after.push(
            inventoryOncePlacementFact({
              nodeId: change.nodeId,
              parentNodeId: change.toParentNodeId,
              createdByEventId: event.eventId,
            })
          );
      }
      // The original and superseded assertions can both own a lot absent from the new event.
      if (event.lotDefinitions?.length || correctionSources) {
        const selected = new Set<string>();
        for (const source of [event, ...(correctionSources?.values() ?? [])]) {
          for (const { itemId, lotId } of source.lotDefinitions ?? []) selected.add(inventoryLotIdentity(itemId, lotId));
        }
        const lots = new Map<string, InventoryProjectedLotDefinition>();
        const roots = new Map<string, string>();
        const identities = [...selected];
        const current = await state.factsByKeys(StateKind.Lot, identities);
        const omitted: string[] = [];
        for (let i = 0; i < identities.length; i++) {
          const row = current[i];
          if (row) lots.set(row.recordKey, JSON.parse(row.payloadJson) as InventoryProjectedLotDefinition);
          else omitted.push(identities[i]!);
        }
        for (const root of await state.factsByKeys(StateKind.LotRoot, omitted))
          if (root) roots.set(root.recordKey, JSON.parse(root.payloadJson) as string);
        const changes = planInventoryLotDefinitions(event, correctionSources?.values() ?? [],
          /** Only selected current rows can be replaced. */
          (identity) => lots.get(identity),
          /** Omitted lots retain their first owner. */
          (identity) => roots.get(identity));
        for (const { identity, itemId, rootEventId, lot } of changes) {
          const prior = lots.get(identity);
          if (prior) before.push(inventoryOnceStateFact(StateKind.Lot, identity, prior, { itemId }));
          else if (!roots.has(identity)) after.push(inventoryOnceStateFact(StateKind.LotRoot, identity, rootEventId));
          if (lot) after.push(inventoryOnceStateFact(StateKind.Lot, identity, lot, { itemId }));
        }
      }
      if (event.traceabilityChanges.length > 0) {
        const changes = await assertInventoryScopedTransformationAdmission({
          event,
          ...(placementGenealogyRole === undefined ? {} : { placementGenealogyRole }),
          reader: {
            placement: reader.placementReader(),
            relation: /** Supply the relation required by this indexed read or write. */ (identity) => reader.traceabilityRelation(identity),
            outgoingGenealogy: /** Supply the outgoing genealogy required by this indexed read or write. */ (node) => reader.outgoingGenealogy(node),
          },
        });
        // The core returns only final touched relations. Recovery applies frozen rows without traversing again.
        const previousRelations = await state.factsByKeys(StateKind.TraceabilityRelation,
          changes.map(/** Current graph edges owned by the plan. */ change => change.identity));
        for (const previous of previousRelations) if (previous) before.push(previous);
        for (const change of changes) {
          if (change.relation) after.push(inventoryOnceTraceabilityFact(change.relation));
        }
      }
      // The publication CAS checks this base revision. Only a failed trial needs a separate head read.
      return inventoryOnceStatePlan(
        before,
        after,
        JSON.parse(head.stateRootsJson) as InventoryOnceStateRoots
      );
    } catch (error) {
      // Concurrent publication can invalidate selected parents or stock before admission finishes.
      if ((await this.readHeadAfterFailure(error)).revision !== head.revision) return undefined;
      throw error;
    }
  }

  /** Publish one optional immutable event and exact changed-row plan with a single head CAS. */
  private async publishWorldDelta(input: {
    /** Exact repaired head against which the public reducer planned. */
    readonly head: InventoryOnceHeadState;
    /** Public retry identity. */
    readonly operationId: string;
    /** Accepted immutable native event, absent for lifecycle-only work. */
    readonly event: InventoryCommittedEvent | undefined;
    /** Changed indexed values and their resulting component commitments. */
    readonly statePlan: InventoryOnceStatePlan;
    /** Only matching predecessor slots can skip an optimistic state write lookup. */
    readonly state: InventoryOnceIndexedState | undefined;
    /** Frozen caller intent for exact retries. */
    readonly intentFingerprint: string;
    /** Durable time frozen by the core clock. */
    readonly recordedAtEpochMs: number;
  }): Promise<InventoryOnceNativePublication | undefined> {
    const { head, operationId, event, statePlan, intentFingerprint, recordedAtEpochMs } = input;
    let reference: InventoryOnceJournalEventReference | undefined;
    let previous: InventoryOnceHeadState | undefined;
    for (let observed = head; ; previous = observed, observed = await this.readHead()) {
      // readClaim checked the first epoch. A lost CAS requires a new lookup even at the same revision.
      const retained = previous && await this.readOperationHistory(operationId);
      if (retained) {
        assertOperationHistoryIntent(retained, intentFingerprint);
        return { operation: retained, replayed: true };
      }
      if (previous) {
        if (observed.fenceKind !== InventoryOnceFenceKind.None)
          assertHeadCanClaimOperation(observed, previous.revision);
        // Different work can take and release a fence without changing this plan.
        if (observed.revision !== previous.revision || observed.fenceEpoch === previous.fenceEpoch)
          return undefined;
      } else if (event && await this.journal.findEventById(event.eventId, head.recordSequence)) {
        // Check the captured prefix only after resolving exact operation
        // ownership. The same head CAS still excludes later publications.
        throw new Error('InventoryOnce eventId already belongs to a retained event.');
      }
      // The journal keeps the only full body. Store it before anything durable refers to it.
      reference ??= event && await this.journal.prepare(event);
      const result = await this.worldDeltas.publishAppend({
        head: observed, operationId, intentFingerprint, recordedAtEpochMs, event: reference,
        statePlan: {
          roots: statePlan.roots,
          rows: statePlan.rows.map(compactInventoryRepairFact),
          ...(statePlan.previousRows && { previousRows: statePlan.previousRows.map(compactInventoryRepairFact) }),
        },
      });
      if (result === 'changed-plan') return undefined;
      if (result !== 'contended') {
        const { delta: publication, changes } = result;
        const facts = this.factsFromWorldDelta(publication, await this.eventFromWorldDelta(publication));
        const current = await this.publicationRepair.repair({ ...observed, ...changes },
          /** A newer peer publication must never inherit this attempt's row observations. */
          current => this.applyPublishedState(current, undefined, current.revision === head.revision + 1 ? input.state : undefined));
        return {
          // A later publication can already have changed this count or claim. Callers then read the current row.
          ...(current.revision === publication.nextRevision ? facts : {}),
          operation: this.operationFromWorldDelta(publication, facts),
          replayed: false,
        };
      }
    }
  }

  /** Freeze exactly the catalogue records and shared relationship memberships accepted by core. */
  private async catalogStatePlan(
    head: InventoryOnceHeadState,
    records: readonly InventoryCatalogRecord[],
    state = this.state
  ): Promise<InventoryOnceStatePlan> {
    const after: InventoryOnceStateFact[] = [];
    const recordKeys: string[] = [];
    const indexKeys: string[] = [];
    for (const record of records) {
      const fact = inventoryOnceCatalogRecordFact(record);
      after.push(fact);
      recordKeys.push(fact.recordKey);
      for (const index of inventoryOnceCatalogIndexFacts(record)) {
        after.push(index);
        indexKeys.push(index.recordKey);
      }
    }
    const groups = await Promise.all([
      state.factsByKeys(StateKind.CatalogRecord, recordKeys),
      state.factsByKeys(StateKind.CatalogIndex, indexKeys),
    ]);
    const before: InventoryOnceStateFact[] = [];
    for (const group of groups) for (const row of group) if (row !== undefined) before.push(row);
    return inventoryOnceStatePlan(
      before,
      after,
      JSON.parse(head.stateRootsJson) as InventoryOnceStateRoots
    );
  }

  /** Permit configured definitions while the durable catalogue and committed journal are still empty. */
  private async initialCatalogStatePlan(
    head: InventoryOnceHeadState,
    catalogRoot: string,
    initialCatalog: InventoryCatalogSnapshot | undefined
  ): Promise<InventoryOnceInitialCatalogStatePlan> {
    if (head.catalogRoot !== catalogRoot)
      throw new InventoryCatalogRevisionConflictError(catalogRoot, head.catalogRoot);
    if (initialCatalog === undefined)
      return {
        rows: [],
        roots: JSON.parse(head.stateRootsJson) as InventoryOnceStateRoots,
        catalogRoot,
      };
    // An eventless receipt can advance the world revision without establishing any definitions or event.
    if (head.recordSequence !== 0 || head.catalogRoot !== INVENTORY_EMPTY_CATALOG_ROOT) {
      throw new Error(
        'InventoryOnce configured catalogue is only accepted while the durable catalogue and committed journal are empty.'
      );
    }
    const plan = await this.catalogStatePlan(
      head,
      inventoryCatalogRecordsFromSnapshot(initialCatalog)
    );
    return { ...plan, catalogRoot: inventoryCatalogRootFromSnapshot(initialCatalog) };
  }

  /** Verify one stored core protocol record without reconstructing any other definition. */
  private catalogRecordFromFact(fact: InventoryOnceStateFact): InventoryCatalogRecord {
    const record = JSON.parse(fact.payloadJson) as InventoryCatalogRecord;
    const { digest, ...content } = record;
    if (
      inventoryCatalogKeyIdentity(record) !== fact.recordKey ||
      inventoryCatalogRecordDigest(content) !== digest
    ) {
      throw new Error(
        'InventoryOnce catalogue row has a different identity or payload commitment.'
      );
    }
    return record;
  }

  /** An explicit catalogue export may reuse verified definitions while only stock has advanced. */
  async readInventoryCatalogSnapshot(catalogRoot: string): Promise<InventoryCatalogSnapshot> {
    const verified = this.cachedWorld?.value;
    if (verified?.catalogCommitment === catalogRoot) {
      const current = await this.readHead();
      if (current.catalogRoot !== catalogRoot)
        throw new InventoryCatalogRevisionConflictError(catalogRoot, current.catalogRoot);
      return verified.catalog;
    }
    return this.materializeCatalog(catalogRoot);
  }

  /** A cold checkpoint read must establish the catalogue fence again after a peer retires its root. */
  private async materializeCatalog(catalogRoot: string): Promise<InventoryCatalogSnapshot> {
    const before = await this.readHead();
    if (before.catalogRoot !== catalogRoot)
      throw new InventoryCatalogRevisionConflictError(catalogRoot, before.catalogRoot);
    const rows = await this.state.facts({ recordKind: StateKind.CatalogRecord });
    const records = rows.map(/** Project the selected row for this bounded operation. */ (row) => this.catalogRecordFromFact(row));
    const after = await this.readHead();
    if (after.catalogRoot !== catalogRoot)
      throw new InventoryCatalogRevisionConflictError(catalogRoot, after.catalogRoot);
    return inventoryCatalogSnapshotFromRecords(records);
  }

  /** Read only requested catalogue keys and verify their core-owned payload commitments. */
  private async catalogRecordsByKeys(
    keys: readonly InventoryCatalogKey[],
    state = this.state,
  ): Promise<readonly (InventoryCatalogRecord | undefined)[]> {
    const facts = await state.factsByKeys(
      StateKind.CatalogRecord,
      keys.map(inventoryCatalogKeyIdentity)
    );
    return facts.map(/** Project the selected fact for this bounded operation. */ (fact) => (fact === undefined ? undefined : this.catalogRecordFromFact(fact)));
  }

  /** Resolve an ordered exact catalogue batch under the caller's accepted publication root. */
  async readInventoryCatalogRecords(
    input: ReadInventoryCatalogRecordsInput
  ): Promise<readonly (InventoryCatalogRecord | undefined)[]> {
    return this.readUnderCatalogRoot(
      input.catalogRoot,
      /** Resolve the requested keys inside one accepted root. */ () => this.catalogRecordsByKeys(input.keys)
    );
  }

  /**
   * Accept a catalogue read only while its root stays published. A concurrent publication can
   * expose pointers before their rows, so a failed read reports the retired root first.
   */
  private async readUnderCatalogRoot<Result>(
    catalogRoot: string,
    read: () => Promise<Result>
  ): Promise<Result> {
    /** Fail with the typed conflict once another catalogue is published. */
    const assertCurrentRoot = (head: InventoryOnceHeadState): void => {
      if (head.catalogRoot !== catalogRoot)
        throw new InventoryCatalogRevisionConflictError(catalogRoot, head.catalogRoot);
    };
    assertCurrentRoot(await this.readHead());
    let result: Result;
    try {
      result = await read();
    } catch (error) {
      assertCurrentRoot(await this.readHeadAfterFailure(error));
      throw error;
    }
    assertCurrentRoot(await this.readHead());
    return result;
  }

  /** Read one indexed catalogue relationship bucket and hydrate only its bounded page of revision keys. */
  async queryInventoryCatalogRecords(
    input: QueryInventoryCatalogRecordsInput
  ): Promise<InventoryCatalogRecordPage> {
    return this.readUnderCatalogRoot(
      input.catalogRoot,
      /** Page one relationship bucket inside one accepted root. */ () => this.catalogRecordPage(input)
    );
  }

  /**
   * Browse only active transformation pointers in the existing catalogue index.
   * Catalogue-record keys are JSON tuples [kind,id]. Seek the kind prefix in recordKey.
   * Membership pages use the same ordered index. No stock, event,
   * historical transformation or unrelated catalogue scan is required.
   */
  async readActiveTransformationPage(input: {
    /** Exact catalogue commitment selected before reading this page. */
    catalogRoot: string;
    /** Exclusive cursor from the previous definitions page. */
    afterKey?: string;
    /** Maximum number of selected durable rows. */
    limit: number;
  }): Promise<{
    /** Active transformation definitions in stored page order. */
    definitions: readonly import('../catalog.js').InventoryTransformationDefinitionRevision[];
    /** Exclusive cursor for the next result page. */
    nextAfterKey?: string;
  }> {
    const prefix =
      JSON.stringify([InventoryCatalogRecordKind.ActiveTransformation]).slice(0, -1) + ',';
    if (input.afterKey !== undefined && !input.afterKey.startsWith(prefix))
      throw new Error('Invalid recipe catalogue cursor.');
    return this.readUnderCatalogRoot(input.catalogRoot, /** Page and hydrate one accepted root. */ async () => {
      const facts = await this.catalogFactPage({
        recordKind: StateKind.CatalogRecord,
        afterKey: input.afterKey ?? prefix,
        beforeKey: prefix.slice(0, -1) + '-',
        limit: input.limit + 1,
      });
      const selected = facts.slice(0, input.limit);
      const keys = selected.map(/** Map each selected fact to its exact retained identity. */ (fact) => {
        const record = this.catalogRecordFromFact(fact);
        if (record.kind !== InventoryCatalogRecordKind.ActiveTransformation)
          throw new Error('Unexpected recipe catalogue record.');
        return { kind: InventoryCatalogRecordKind.TransformationRevision, id: record.revisionId };
      });
      const rows = await this.catalogRecordsByKeys(keys);
      const definitions = rows.map(/** Project the selected record for this bounded operation. */ (record) => {
        if (!record || record.kind !== InventoryCatalogRecordKind.TransformationRevision)
          throw new Error('Missing active transformation definition.');
        return record.definition;
      });
      return {
        definitions,
        ...(facts.length > input.limit ? { nextAfterKey: selected.at(-1)!.recordKey } : {}),
      };
    });
  }

  /** One bounded catalogue membership page, whose caller owns the outer root fence. */
  private async catalogRecordPage(
    input: QueryInventoryCatalogRecordsInput,
    readKeys: (
      keys: readonly InventoryCatalogKey[]
    ) => Promise<readonly (InventoryCatalogRecord | undefined)[]> = /** Resolve the selected typed input for this indexed operation. */ (keys) =>
      this.catalogRecordsByKeys(keys)
  ): Promise<InventoryCatalogRecordPage> {
    const bucket = JSON.stringify([input.index, input.id]);
    // ASCII cursor keys keep both database engines in the core's UTF-16 identity order.
    const prefix = bucket + ':';
    const memberships = await this.catalogFactPage({
      recordKind: StateKind.CatalogIndex,
      afterKey: input.afterRevisionId === undefined ? prefix : prefix + inventoryOnceCatalogRevisionCursorKey(input.afterRevisionId),
      // Every member has a nonempty hex suffix. The next character after ':' ends this exact bucket.
      beforeKey: bucket + ';',
      limit: input.limit + 1,
    });
    const page = memberships.slice(0, input.limit);
    const keys = page.map(/** Decode the exact selected payload before projecting it. */ (row) => JSON.parse(row.payloadJson) as InventoryCatalogKey);
    const selected = await readKeys(keys);
    const records: InventoryCatalogRecord[] = [];
    for (const record of selected) {
      if (record === undefined)
        throw new Error(
          'InventoryOnce catalogue membership references a missing committed revision.'
        );
      records.push(record);
    }
    const last = records.at(-1);
    return {
      records,
      ...(memberships.length > input.limit && last ? { nextAfterRevisionId: last.id } : {}),
    };
  }


  /** Fill a logical catalogue page even when a port returns short physical pages. */
  private async catalogFactPage(
    input: Parameters<InventoryOnceIndexedState['page']>[0] & {
      /** Number of facts to return, including the one-row logical lookahead. */
      readonly limit: number;
    }
  ): Promise<readonly InventoryOnceStateFact[]> {
    const result: InventoryOnceStateFact[] = [];
    let afterKey = input.afterKey;
    while (result.length < input.limit) {
      const page = await this.state.page({
        ...input,
        ...(afterKey === undefined ? {} : { afterKey }),
        limit: input.limit - result.length,
      });
      if (!page.length) break;
      for (const fact of page) result.push(fact);
      if (this.documents.fillsPages) break;
      afterKey = page[page.length - 1]!.recordKey;
    }
    return result;
  }

  /** Read the constant-size publication fence without loading catalogue definitions or retained history. */
  async readSegmentedStockHead(capture?: InventoryOperationRead): Promise<InventorySegmentedStockHead> {
    const head = await this.readHead();
    if (capture) capture.snapshot = this.planningSnapshot(head, /** The closure rechecks the catalogue root. */ () => {});
    return {
      worldRevision: head.revision,
      recordSequence: head.recordSequence,
      catalogRoot: head.catalogRoot,
    };
  }

  /** Return one exact retained-event page from persistent sequence/resource rows. */
  async queryInventoryEvents(input: InventoryEventQuery): Promise<InventoryEventPage> {
    const head = await this.readHead();
    return this.journal.query(input, head.recordSequence);
  }

  /** Read the exact resource union used by core historical dependency planning. */
  async queryInventoryEventsByResourceKeys(
    input: InventorySegmentedEventResourceQuery
  ): Promise<InventorySegmentedResourceEventPage> {
    const head = await this.readHead();
    return this.journal.queryResources(input, head.recordSequence);
  }

  /** Read one exact balance's movements from its position postings. */
  async queryInventoryPositionHistory(input: InventoryPositionHistoryQuery): Promise<InventoryPositionHistoryPage> {
    return this.journal.queryPositionHistory(input, (await this.readHead()).recordSequence);
  }

  /** Read only the world named by one coherent published-head observation. */
  async readWorld(): Promise<InventoryWorldState> {
    await this.ready;
    for (let attempt = 0; attempt < 8; attempt++) {
      const observedHead = await this.readHeadUninitialized();
      if (observedHead.fenceKind !== InventoryOnceFenceKind.None)
        await this.compactTerminalFence(observedHead);
      // A live applying fence still names the prior published world.
      const head =
        observedHead.fenceKind === InventoryOnceFenceKind.None
          ? observedHead
          : await this.readHeadUninitialized();
      try {
        return await this.readWorldFromHead(head);
      } catch (error) {
        if (!(error instanceof InventoryCatalogRevisionConflictError)) throw error;
      }
    }
    throw new Error('InventoryOnce catalogue changed while materializing an explicit world.');
  }

  /** Reader identity binds a receipt miss to one operation, adapter and fence epoch. */
  private readonly attempts = new WeakMap<InventoryOnceReadSnapshot, {
    /** Only a command attempt has checked an identity for replay. */
    readonly operationId?: string;
    /** An intervening abort changes the epoch even if the revision stays fixed. */
    readonly head: InventoryOnceHeadState;
    /** Exact observations shared by the planner and the conditional row writer. */
    readonly state: InventoryOnceIndexedState;
  }>();

  /** Last absent receipt, valid only until the next claim or revision, including same-revision aborts. */
  private receiptMiss?: {
    /** Host retry check followed by a command with the same id. */
    readonly id: string;
    /** Eventless writes also change the revision. */
    readonly revision: number;
    /** Taking and releasing a claim changes this even when nothing was published. */
    readonly epoch: number;
  };

  /** Read applying state from the head or compact replay state from immutable history. */
  async readOperation(operationId: string, capture?: InventoryOperationRead): Promise<InventoryDurableOperation | undefined> {
    const observed = await this.readHead();
    if (observed.fenceKind === InventoryOnceFenceKind.None) {
      // The entire published receipt prefix has already been repaired.
      // A later publisher is caught by the normal commit CAS / exact replay.
      if (this.currentAttempt(observed, operationId, capture?.snapshot)) return undefined;
      const miss = this.receiptMiss;
      const known = miss?.id === operationId && miss.revision === observed.revision && miss.epoch === observed.fenceEpoch;
      const history = known ? undefined : await this.readOperationHistory(operationId);
      if (!history && !known)
        this.receiptMiss = { id: operationId, revision: observed.revision, epoch: observed.fenceEpoch };
      if (!history && capture && !capture.snapshot) {
        const state = this.state.planningState(true, observed.revision);
        const snapshot = this.planningSnapshot(observed, /** The command checks this cut at commit. */ () => {}, state);
        this.attempts.set(snapshot, { operationId, head: observed, state });
        capture.snapshot = snapshot;
      }
      return history === undefined ? undefined : operationFromHistory(history);
    }
    // The claim checked terminal identity before acquiring this epoch. A later
    // completion cannot invalidate this observation, and stage writes still CAS.
    if (observed.fenceKind === InventoryOnceFenceKind.Operation && observed.fenceId === operationId &&
        !observed.abortClaimed && !observed.worldPublished) return this.operationFromHead(observed);
    await this.compactTerminalFence(observed);
    const history = await this.readOperationHistory(operationId);
    if (history !== undefined) return operationFromHistory(history);
    const head = await this.readHead();
    if (head.fenceKind === InventoryOnceFenceKind.Operation && head.fenceId === operationId) {
      return this.operationFromHead(head);
    }
    // readHead can repair a just-published native event's receipt. Recheck the exact key,
    // not the unrelated delta chain, when the first lookup raced that publication.
    const retained = await this.readOperationHistory(operationId);
    return retained === undefined ? undefined : operationFromHistory(retained);
  }

  /** Return at most the one ordinary operation owning the singleton publication fence. */
  async listApplyingOperations({
    limit,
  }: {
    /** Maximum number of selected durable rows. */
    readonly limit: number;
  }): Promise<readonly InventoryDurableOperation[]> {
    await this.ready;
    assertPositiveSafeInteger(limit, 'applying operation list limit');
    await this.compactTerminalFence();
    const head = await this.readHead();
    if (limit === 0 || head.fenceKind !== InventoryOnceFenceKind.Operation) {
      return [];
    }
    return [await this.operationFromHead(head)];
  }

  /** Freeze one complete operation plan, then claim the singleton publication head by CAS. */
  async begin(
    input: BeginInventoryDurableOperationInput
  ): Promise<BeginInventoryDurableOperationResult> {
    await this.ready;
    validateInventoryDurableOperationBeginInput(input);
    await this.fire(InventoryStorageWriteStage.Begin, 'before', input.operationId);
    await this.compactTerminalFence();
    const head = await this.readHead();
    const retained = await this.readOperationOwner(head, input);
    if (retained !== undefined) {
      await this.fire(InventoryStorageWriteStage.Begin, 'after', input.operationId);
      return { operation: retained, created: false };
    }
    assertHeadCanClaimOperation(head, input.baseRevision);
    if (input.plan.countDelta)
      this.extension?.validateCount?.(input.plan.countDelta.count, input.plan.event);
    const baseWorld = await this.readEventPlan(
      head.revision,
      /** A publication during a cold base read makes this frozen plan stale. */
      () => this.readWorldFromHead(head)
    );
    // The admitted world already names every accepted kernel event's operation id.
    if (
      input.plan.event === undefined &&
      Object.prototype.hasOwnProperty.call(
        baseWorld.projection.eventIdByOperationId,
        input.operationId
      )
    ) {
      throw new Error('InventoryOnce operationId has a different retained intent.');
    }
    materializeInventoryDurableOperationWorld(baseWorld, input.plan);
    const planBlob = await this.blobs.put('operation-plan-v1', input.plan);
    const baseWorldRoot = inventoryWorldContentRoots(baseWorld).world;
    const { owner: operation, created } = await this.claimCanonicalHead(
      head,
      { ...operationFenceReplacement(this.namespaceId, input, baseWorldRoot, planBlob.blobId), worldRoot: baseWorldRoot },
      /** Look for this exact operation and its original intent after every claim. */
      current => this.readOperationOwner(current, input),
      /** Never reuse the frozen plan against a changed revision or a live fence. */
      current => assertHeadCanClaimOperation(current, input.baseRevision),
      'InventoryOnce operation head CAS finished without durable ownership evidence.'
    );
    await this.fire(InventoryStorageWriteStage.Begin, 'after', input.operationId);
    return { operation, created };
  }

  /** Stage the immutable event component. */
  async writeEvent(operationId: string): Promise<InventoryDurableOperation> {
    return this.writeOperationFlag(operationId, 'eventWritten', InventoryStorageWriteStage.Event);
  }

  /** Stage the event-derived projection delta. */
  async writeProjection(operationId: string): Promise<InventoryDurableOperation> {
    return this.writeOperationFlag(
      operationId,
      'projectionWritten',
      InventoryStorageWriteStage.Projection
    );
  }

  /** Stage the reservation-book delta. */
  async writeReservations(operationId: string): Promise<InventoryDurableOperation> {
    return this.writeOperationFlag(
      operationId,
      'reservationsWritten',
      InventoryStorageWriteStage.Reservations
    );
  }

  /** Stage the physical-count-book delta. */
  async writeCounts(operationId: string): Promise<InventoryDurableOperation> {
    return this.writeOperationFlag(operationId, 'countsWritten', InventoryStorageWriteStage.Counts);
  }

  /** Stage the replay receipt. */
  async writeReceipt(operationId: string): Promise<InventoryDurableOperation> {
    return this.writeOperationFlag(
      operationId,
      'receiptWritten',
      InventoryStorageWriteStage.Receipt
    );
  }

  /** Publish one fully staged operation, then compact its replay history. */
  async complete(operationId: string): Promise<InventoryOperationReceipt> {
    await this.ready;
    const current = await this.readOperationHeadOrHistory(operationId, true);
    if ('history' in current) return this.completedOperationReceipt(current.history);
    let head = current.head;
    {
      if (head.abortClaimed) {
        throw new Error('Aborted inventory operation cannot complete.');
      }
      if (!head.eventWritten) {
        throw new Error('Inventory operation event has not been staged.');
      }
      if (!head.projectionWritten) {
        throw new Error('Inventory operation projection has not been staged.');
      }
      if (!head.reservationsWritten) {
        throw new Error('Inventory operation reservations have not been staged.');
      }
      if (!head.countsWritten) {
        throw new Error('Inventory operation counts have not been staged.');
      }
      if (!head.receiptWritten) {
        throw new Error('Inventory operation receipt has not been staged.');
      }
    }
    const plan = await this.requireOperationPlan(head);
    if (plan.format === 'inventoryonce-segmented-plan-v1')
      return this.completeSegmentedOperation(head, plan);
    await this.fire(InventoryStorageWriteStage.Complete, 'before', operationId);
    if (!head.worldWritten) {
      const base = await this.readStagingBaseOrHistory(head, this.readOperationHistory.bind(this));
      if ('history' in base) return this.completedOperationReceipt(base.history);
      const { baseWorld } = base;
      const target = materializeInventoryDurableOperationWorld(baseWorld, plan);
      const statePlan = this.planWorldState(
        baseWorld,
        target,
        JSON.parse(head.stateRootsJson) as InventoryOnceStateRoots
      );
      const stateBlob = await this.persistStatePlan(statePlan);
      const targetBlob = await this.blobs.put('published-world-v1', target);
      const targetRoot = inventoryWorldContentRoots(target).world;
      const marked = await this.documents.compareAndSet(
        INVENTORY_ONCE_HEAD_CLASS,
        this.headObjectId,
        operationFenceExpectation(head, { worldWritten: false }),
        {
          worldWritten: true,
          targetWorldBlobId: targetBlob.blobId,
          targetStateBlobId: stateBlob.blobId,
          targetWorldRoot: targetRoot,
        }
      );
      const retained = await this.readOperationHeadOrHistory(operationId);
      if ('history' in retained) return this.completedOperationReceipt(retained.history);
      head = retained.head;
      if (!marked && !head.worldWritten) {
        throw new Error('InventoryOnce target-world staging CAS failed.');
      }
    }
    if (!head.worldPublished) {
      const target = await this.blobs.get<InventoryWorldState>(
        head.targetWorldBlobId,
        'published-world-v1'
      );
      assertTargetWorldMatchesHead(target, head, plan.nextRoots.world);
      const statePlan = await this.statePlans.readManifest(head.targetStateBlobId);
      const catalogBlobId =
        plan.catalogCommitment === head.catalogRoot
          ? head.catalogBlobId
          : (await this.blobs.put('published-catalog-v1', target.catalog)).blobId;
      await this.fire(InventoryStorageWriteStage.PublishWorld, 'before', operationId);
      const published = await this.documents.compareAndSet(
        INVENTORY_ONCE_HEAD_CLASS,
        this.headObjectId,
        operationFenceExpectation(head, {
          worldWritten: true,
          worldPublished: false,
          revision: head.fenceBaseRevision,
          worldRoot: head.fenceBaseWorldRoot,
        }),
        {
          revision: plan.receipt.worldRevision,
          recordSequence: target.projection.lastRecordSequence,
          catalogBlobId,
          catalogRoot: plan.catalogCommitment,
          worldBlobId: head.targetWorldBlobId,
          stateRootsJson: JSON.stringify(statePlan.roots),
          worldRoot: head.targetWorldRoot,
          worldDeltaHeadId: '',
          worldDeltaCount: 0,
          worldPublished: true,
        }
      );
      const retained = await this.readOperationHeadOrHistory(operationId);
      if ('history' in retained) return this.completedOperationReceipt(retained.history);
      head = retained.head;
      if (!published && !head.worldPublished) {
        throw new Error('InventoryOnce published-head CAS failed.');
      }
      await this.fire(InventoryStorageWriteStage.PublishWorld, 'after', operationId);
    }
    await this.fire(InventoryStorageWriteStage.CompactOperation, 'before', operationId);
    const receiptEvidence = await this.writeOperationHistory(operationHistoryFromHead(head, plan, 'completed'));
    await this.fire(InventoryStorageWriteStage.CompactOperation, 'after', operationId);
    await this.publicationDocuments.releaseTerminalFence(receiptEvidence, head);
    await this.fire(InventoryStorageWriteStage.Complete, 'after', operationId);
    return plan.receipt;
  }

  /** Publish a fully staged native operation without loading or checkpointing the world. */
  private async completeSegmentedOperation(
    head: InventoryOnceHeadState,
    plan: InventoryOnceSegmentedOperationPlan,
    state?: InventoryOnceIndexedState
  ): Promise<InventoryOperationReceipt> {
    const operationId = head.fenceId;
    await this.fire(InventoryStorageWriteStage.Complete, 'before', operationId);
    const deltaId = this.worldDeltas.claimedId(head.fenceBaseRevision, operationId, head.fencePlanBlobId);
    const staging = {
      operationId,
      intentFingerprint: head.fenceIntent,
      previousDeltaId: head.worldDeltaHeadId,
      baseRevision: head.fenceBaseRevision,
      nextRevision: plan.receipt.worldRevision,
      recordedAtEpochMs: head.fenceRecordedAt,
      // World replay needs the body as soon as the head moves, before any posting is repaired.
      event: plan.event && (head.worldPublished ? this.journal.reference(plan.event) : await this.journal.prepare(plan.event)),
      // The claimed plan repairs every row. World replay needs only the lifecycle facts.
      statePlan: { rows: plan.statePlan.rows.filter(/** Keep the count and reservation evidence. */ ({ recordKind }) => lifecycleKinds.has(recordKind)) },
    };
    let fresh: Awaited<ReturnType<typeof this.persistStatePlan>> | undefined;
    if (head.worldWritten && !head.worldPublished &&
        !(await this.worldDeltas.matchesStage(staging, deltaId)))
      throw new Error('InventoryOnce native staging lost its exact world delta.');
    if (!head.worldWritten) {
      const staged = await this.worldDeltas.stage(staging, deltaId);
      if (!staged)
        throw new Error('InventoryOnce native operation changed after its immutable plan was frozen.');
      const stateBlob = await this.persistStatePlan(plan.statePlan, state);
      fresh = stateBlob;
      const marked = await this.documents.compareAndSet(
        INVENTORY_ONCE_HEAD_CLASS,
        this.headObjectId,
        operationFenceExpectation(head, { worldWritten: false }),
        { worldWritten: true, targetStateBlobId: stateBlob.blobId }
      );
      if (marked) {
        head = { ...head, worldWritten: true, targetStateBlobId: stateBlob.blobId };
      } else {
        const retained = await this.readOperationHeadOrHistory(operationId);
        if ('history' in retained) return this.completedOperationReceipt(retained.history);
        head = retained.head;
        if (!head.worldWritten) throw new Error('InventoryOnce native operation staging CAS failed.');
      }
    }
    if (!head.worldPublished) {
      await this.fire(InventoryStorageWriteStage.PublishWorld, 'before', operationId);
      const published = await this.documents.compareAndSet(
        INVENTORY_ONCE_HEAD_CLASS,
        this.headObjectId,
        operationFenceExpectation(head, {
          worldWritten: true,
          worldPublished: false,
          revision: head.fenceBaseRevision,
          recordSequence: plan.baseRecordSequence,
          catalogRoot: plan.baseCatalogRoot,
          worldRoot: head.fenceBaseWorldRoot,
        }),
        {
          revision: plan.receipt.worldRevision,
          recordSequence: plan.event?.recordSequence ?? plan.baseRecordSequence,
          catalogRoot: plan.catalogRoot,
          stateRootsJson: JSON.stringify(plan.statePlan.roots),
          worldRoot: '',
          worldDeltaHeadId: deltaId,
          worldDeltaCount: head.worldDeltaCount + 1,
          worldPublished: true,
        }
      );
      // Journal repair can consume our persisted event when the head still names this exact blob.
      if (published && plan.event) this.verifiedPlan = { id: head.fencePlanBlobId, value: plan };
      const retained = await this.readOperationHeadOrHistory(operationId, false, fresh);
      if ('history' in retained) return this.completedOperationReceipt(retained.history);
      head = retained.head;
      if (!published && !head.worldPublished)
        throw new Error('InventoryOnce native published-head CAS failed.');
      await this.fire(InventoryStorageWriteStage.PublishWorld, 'after', operationId);
    }
    await this.fire(InventoryStorageWriteStage.CompactOperation, 'before', operationId);
    const receiptEvidence = await this.writeOperationHistory(operationHistoryFromHead(head, plan, 'completed'));
    await this.fire(InventoryStorageWriteStage.CompactOperation, 'after', operationId);
    await this.publicationDocuments.releaseTerminalFence(receiptEvidence, head);
    await this.fire(InventoryStorageWriteStage.Complete, 'after', operationId);
    return plan.receipt;
  }

  /** Claim and abort one unpublished operation without racing world publication. */
  async abort(operationId: string): Promise<InventoryDurableOperation> {
    await this.ready;
    await this.compactTerminalFence();
    const opened = await this.readOperationHeadOrHistory(operationId);
    if ('history' in opened) return this.abortedOperation(opened.history);
    let head = opened.head;
    if (head.worldPublished) {
      throw new Error(
        'Published inventory operation cannot be aborted; finish plan compaction instead.'
      );
    }
    if (!head.abortClaimed) {
      await this.fire(InventoryStorageWriteStage.ClaimAbort, 'before', operationId);
      const claimed = await this.documents.compareAndSet(
        INVENTORY_ONCE_HEAD_CLASS,
        this.headObjectId,
        operationFenceExpectation(head, {
          worldPublished: false,
          abortClaimed: false,
        }),
        { abortClaimed: true }
      );
      if (claimed) await this.fire(InventoryStorageWriteStage.ClaimAbort, 'after', operationId);
      // Stage writes that won before this claim belong in the terminal receipt.
      const retained = await this.readOperationHeadOrHistory(operationId);
      if ('history' in retained) return this.abortedOperation(retained.history);
      head = retained.head;
    }
    if (head.worldPublished || !head.abortClaimed) {
      throw new Error('Inventory operation abort claim is inconsistent.');
    }
    const plan = await this.requireOperationPlan(head);
    await this.fire(InventoryStorageWriteStage.Abort, 'before', operationId);
    const payload = operationHistoryFromHead(head, plan, 'aborted');
    const receiptEvidence = await this.writeOperationHistory(payload);
    await this.publicationDocuments.releaseTerminalFence(receiptEvidence, head);
    await this.fire(InventoryStorageWriteStage.Abort, 'after', operationId);
    return operationFromHistory(payload);
  }

  /** Read compact migration history or the migration currently owning the head. */
  async readMigrationManifest(
    migrationId: string
  ): Promise<InventoryMigrationManifest | undefined> {
    await this.ready;
    await this.compactTerminalFence();
    const history = await this.readMigrationHistory(migrationId);
    if (history !== undefined) return migrationFromHistory(history);
    const head = await this.readHead();
    if (head.fenceKind !== InventoryOnceFenceKind.Migration || head.fenceId !== migrationId) {
      const terminal = await this.readMigrationHistory(migrationId);
      return terminal === undefined ? undefined : migrationFromHistory(terminal);
    }
    return this.migrationFromHead(head);
  }

  /** Return at most the one migration owning the singleton publication fence. */
  async listApplyingMigrationManifests({
    limit,
  }: {
    /** Maximum number of selected durable rows. */
    readonly limit: number;
  }): Promise<readonly InventoryMigrationManifest[]> {
    await this.ready;
    assertPositiveSafeInteger(limit, 'applying migration list limit');
    await this.compactTerminalFence();
    const head = await this.readHead();
    if (head.fenceKind !== InventoryOnceFenceKind.Migration) return [];
    return [await this.migrationFromHead(head)];
  }

  /** Freeze one whole migration plan, then claim the same singleton publication head. */
  async beginMigrationManifest(
    input: BeginInventoryMigrationManifestInput
  ): Promise<BeginInventoryMigrationManifestResult> {
    await this.ready;
    validateInventoryMigrationManifestBeginInput(input);
    await this.fire(InventoryStorageWriteStage.MigrationBegin, 'before', input.migrationId);
    await this.compactTerminalFence();
    // Capture the epoch before the exact receipt so a peer that aborts
    // and releases this identity cannot leave us holding a new stale claim.
    const head = await this.readHead();
    const retained = await this.readMigrationOwner(head, input);
    if (retained !== undefined) {
      await this.fire(InventoryStorageWriteStage.MigrationBegin, 'after', input.migrationId);
      return { manifest: retained, created: false };
    }
    await this.assertMigrationClaimable(head, input);
    const baseWorld = await this.readEventPlan(
      head.revision,
      /** A publication during a cold base read makes this frozen plan stale. */
      () => this.readWorldFromHead(head)
    );
    const baseWorldRoot = inventoryWorldContentRoots(baseWorld).world;
    if (baseWorldRoot !== input.baseWorldRoot)
      throw new Error(
        'InventoryOnce migration base root disagrees with its materialized native history.'
      );
    materializeInventoryDurableMigrationWorld(baseWorld, input.plan);
    const planBlob = await this.blobs.put('migration-plan-v1', input.plan);
    const { owner: manifest, created } = await this.claimCanonicalHead(
      head,
      {
        namespaceId: this.namespaceId,
        fenceKind: InventoryOnceFenceKind.Migration,
        fenceId: input.migrationId,
        fenceIntent: input.planDigest,
        fencePlanBlobId: planBlob.blobId,
        fenceBaseRevision: input.baseRevision,
        fenceBaseWorldRoot: input.baseWorldRoot,
        fenceRecordedAt: 0,
        eventWritten: false,
        projectionWritten: false,
        reservationsWritten: false,
        countsWritten: false,
        receiptWritten: false,
        worldWritten: false,
        worldPublished: false,
        abortClaimed: false,
        targetWorldBlobId: '',
        targetStateBlobId: '',
        targetWorldRoot: '',
        worldRoot: baseWorldRoot,
      },
      /** Look for this exact migration and its frozen plan after every claim. */
      current => this.readMigrationOwner(current, input),
      /** Keep the original base and exclude openings retained since the last claim. */
      current => this.assertMigrationClaimable(current, input),
      'InventoryOnce migration head CAS finished without durable ownership evidence.'
    );
    await this.fire(InventoryStorageWriteStage.MigrationBegin, 'after', input.migrationId);
    return { manifest, created };
  }

  /** Materialize and stage one complete migration target world while still invisible. */
  async writeMigrationWorld(migrationId: string): Promise<InventoryMigrationManifest> {
    await this.ready;
    const opened = await this.readMigrationHeadOrHistory(migrationId);
    if ('history' in opened) return this.completedMigration(opened.history, 'stage');
    const head = opened.head;
    if (head.abortClaimed) {
      throw new Error('Aborted inventory migration cannot be staged.');
    }
    if (head.worldWritten) return this.migrationFromHead(head);
    const plan = await this.requireMigrationPlan(head);
    const base = await this.readStagingBaseOrHistory(head, this.readMigrationHistory.bind(this));
    if ('history' in base) return this.completedMigration(base.history, 'stage');
    const { baseWorld } = base;
    const target = materializeInventoryDurableMigrationWorld(baseWorld, plan);
    await this.fire(InventoryStorageWriteStage.MigrationWorld, 'before', migrationId);
    const statePlan = this.planWorldState(
      baseWorld,
      target,
      JSON.parse(head.stateRootsJson) as InventoryOnceStateRoots
    );
    const stateBlob = await this.persistStatePlan(statePlan);
    const targetBlob = await this.blobs.put('published-world-v1', target);
    const targetRoot = inventoryWorldContentRoots(target).world;
    const written = await this.documents.compareAndSet(
      INVENTORY_ONCE_HEAD_CLASS,
      this.headObjectId,
      migrationFenceExpectation(head, { worldWritten: false }),
      {
        worldWritten: true,
        targetWorldBlobId: targetBlob.blobId,
        targetStateBlobId: stateBlob.blobId,
        targetWorldRoot: targetRoot,
      }
    );
    const current = await this.readMigrationManifest(migrationId);
    if (current?.state === InventoryMigrationManifestState.Aborted) {
      throw new Error('Aborted inventory migration cannot be staged.');
    }
    if (current?.state === InventoryMigrationManifestState.Completed) {
      return current;
    }
    if (current === undefined) {
      throw new Error('InventoryOnce migration lost its durable state.');
    }
    if (!written && !current.worldWritten) {
      throw new Error('InventoryOnce migration target-world CAS failed.');
    }
    await this.fire(InventoryStorageWriteStage.MigrationWorld, 'after', migrationId);
    return current;
  }

  /** Atomically publish one staged migration world, then compact its manifest history. */
  async completeMigrationManifest(migrationId: string): Promise<InventoryMigrationManifest> {
    await this.ready;
    await this.compactTerminalFence();
    const opened = await this.readMigrationHeadOrHistory(migrationId);
    if ('history' in opened) return this.completedMigration(opened.history, 'complete');
    let head = opened.head;
    if (!head.worldWritten) {
      throw new Error('Migration manifest cannot complete before its full batch is staged.');
    }
    const plan = await this.requireMigrationPlan(head);
    await this.fire(InventoryStorageWriteStage.MigrationComplete, 'before', migrationId);
    if (!head.worldPublished) {
      const target = await this.blobs.get<InventoryWorldState>(
        head.targetWorldBlobId,
        'published-world-v1'
      );
      assertTargetWorldMatchesHead(target, head, plan.nextRoots.world);
      const statePlan = await this.statePlans.readManifest(head.targetStateBlobId);
      const catalogBlobId =
        plan.catalogCommitment === head.catalogRoot
          ? head.catalogBlobId
          : (await this.blobs.put('published-catalog-v1', target.catalog)).blobId;
      await this.fire(InventoryStorageWriteStage.MigrationPublishWorld, 'before', migrationId);
      const published = await this.documents.compareAndSet(
        INVENTORY_ONCE_HEAD_CLASS,
        this.headObjectId,
        migrationFenceExpectation(head, {
          worldWritten: true,
          worldPublished: false,
          revision: head.fenceBaseRevision,
          worldRoot: head.fenceBaseWorldRoot,
        }),
        {
          revision: target.revision,
          recordSequence: target.projection.lastRecordSequence,
          catalogBlobId,
          catalogRoot: plan.catalogCommitment,
          worldBlobId: head.targetWorldBlobId,
          stateRootsJson: JSON.stringify(statePlan.roots),
          worldRoot: head.targetWorldRoot,
          worldDeltaHeadId: '',
          worldDeltaCount: 0,
          worldPublished: true,
        }
      );
      const retained = await this.readMigrationHeadOrHistory(migrationId);
      if ('history' in retained) return this.completedMigration(retained.history, 'complete');
      head = retained.head;
      if (!published && !head.worldPublished) {
        throw new Error('InventoryOnce migration published-head CAS failed.');
      }
      await this.fire(InventoryStorageWriteStage.MigrationPublishWorld, 'after', migrationId);
    }
    await this.fire(InventoryStorageWriteStage.MigrationCompactManifest, 'before', migrationId);
    const payload = migrationHistoryFromHead(head, plan, 'completed');
    const receiptEvidence = await this.writeMigrationHistory(payload);
    await this.fire(InventoryStorageWriteStage.MigrationCompactManifest, 'after', migrationId);
    await this.publicationDocuments.releaseTerminalFence(receiptEvidence, head);
    await this.fire(InventoryStorageWriteStage.MigrationComplete, 'after', migrationId);
    return migrationFromHistory(payload);
  }

  /** Claim and abort one unpublished migration without racing world publication. */
  async abortMigrationManifest(migrationId: string): Promise<InventoryMigrationManifest> {
    await this.ready;
    await this.compactTerminalFence();
    const opened = await this.readMigrationHeadOrHistory(migrationId);
    if ('history' in opened) return this.abortedMigration(opened.history);
    let head = opened.head;
    if (head.worldPublished) {
      throw new Error(
        'Published inventory migration cannot be aborted; finish manifest compaction instead.'
      );
    }
    if (!head.abortClaimed) {
      await this.fire(InventoryStorageWriteStage.MigrationClaimAbort, 'before', migrationId);
      const claimed = await this.documents.compareAndSet(
        INVENTORY_ONCE_HEAD_CLASS,
        this.headObjectId,
        migrationFenceExpectation(head, {
          worldPublished: false,
          abortClaimed: false,
        }),
        { abortClaimed: true }
      );
      if (claimed) await this.fire(InventoryStorageWriteStage.MigrationClaimAbort, 'after', migrationId);
      // Stage writes that won before this claim belong in the terminal receipt.
      const retained = await this.readMigrationHeadOrHistory(migrationId);
      if ('history' in retained) return this.abortedMigration(retained.history);
      head = retained.head;
    }
    if (head.worldPublished || !head.abortClaimed) {
      throw new Error('Inventory migration abort claim is inconsistent.');
    }
    const plan = await this.requireMigrationPlan(head);
    await this.fire(InventoryStorageWriteStage.MigrationAbort, 'before', migrationId);
    const payload = migrationHistoryFromHead(head, plan, 'aborted');
    const receiptEvidence = await this.writeMigrationHistory(payload);
    await this.publicationDocuments.releaseTerminalFence(receiptEvidence, head);
    await this.fire(InventoryStorageWriteStage.MigrationAbort, 'after', migrationId);
    return migrationFromHistory(payload);
  }

  /** Create schemas, immutable initial world, and the namespace singleton head. */
  private async initialize(initialWorld: InventoryWorldState): Promise<InventoryOnceHeadState> {
    await this.documents.ensureClass(INVENTORY_ONCE_HEAD_CLASS, InventoryOnceDurableHeadFields);
    await this.documents.ensureClass(
      INVENTORY_ONCE_WORLD_DELTA_FAMILY,
      InventoryOnceWorldDeltaFields
    );
    await this.documents.ensureClass(
      INVENTORY_ONCE_HISTORY_CLASS,
      InventoryOnceDurableHistoryFields
    );
    await this.journal.ensureSchema();
    await this.state.ensureSchema();
    await this.extension?.initialize?.();
    this.opening = false;
    const existingHead = await this.documents.read(INVENTORY_ONCE_HEAD_CLASS, this.headObjectId);
    // Reopening a namespace must not serialize an empty world or load its retained history.
    if (existingHead !== undefined) {
      const head = parseHead(existingHead);
      assertHeadNamespace(head, this.namespaceId);
      return head;
    }
    const roots = inventoryWorldContentRoots(initialWorld);
    const catalogBlob = await this.blobs.put('published-catalog-v1', initialWorld.catalog);
    const worldBlob = await this.blobs.put('published-world-v1', initialWorld);
    const statePlan = this.planWorldState(
      undefined,
      initialWorld,
      emptyInventoryOnceStateRoots()
    );
    const stateBlob = await this.persistStatePlan(statePlan);
    const initial: InventoryOnceAtomicDocument = {
      namespaceId: this.namespaceId,
      revision: initialWorld.revision,
      recordSequence: initialWorld.projection.lastRecordSequence,
      journalIndexedThrough: 0,
      stateIndexedRevision: -1,
      stateRootsJson: JSON.stringify(statePlan.roots),
      catalogBlobId: catalogBlob.blobId,
      catalogRoot: initialWorld.catalogCommitment,
      worldBlobId: worldBlob.blobId,
      worldRoot: roots.world,
      worldDeltaHeadId: '',
      worldDeltaCount: 0,
      fenceEpoch: 0,
      ...clearInventoryOnceFenceFields(),
      targetStateBlobId: stateBlob.blobId,
    };
    const created = await this.documents.create(INVENTORY_ONCE_HEAD_CLASS, this.headObjectId, initial);
    return created === 'created' ? parseHead(initial) : this.readHeadUninitialized();
  }

  /** Resolve an exact operation from history or the same head used for the next claim. */
  private async readOperationOwner(
    head: InventoryOnceHeadState,
    input: BeginInventoryDurableOperationInput
  ): Promise<InventoryDurableOperation | undefined> {
    const history = await this.readOperationHistory(input.operationId);
    if (history !== undefined) {
      assertOperationHistoryIntent(history, input.intentFingerprint);
      return operationFromHistory(history);
    }
    if (head.fenceKind !== InventoryOnceFenceKind.Operation || head.fenceId !== input.operationId)
      return undefined;
    assertFenceIntent(head, input.intentFingerprint);
    const operation = await this.operationFromHead(head);
    assertApplyingOperationMatchesBegin(operation, input);
    return operation;
  }

  /** Claim a validated canonical plan, retrying only real fence progress on the same publication. */
  private async claimCanonicalHead<Owner>(
    head: InventoryOnceHeadState,
    replacement: InventoryOnceAtomicDocument,
    readOwnership: (head: InventoryOnceHeadState) => Promise<Owner | undefined>,
    assertClaimable: (head: InventoryOnceHeadState) => void | Promise<void>,
    missingEvidence: string
  ): Promise<{
    /** The exact applying or retained operation or migration. */
    owner: Owner;
    /** This call, rather than a peer, won the fence. */
    created: boolean;
  }> {
    /** The newest head against which the unchanged frozen plan can be claimed. */
    let observed = head;
    for (;;) {
      const created = await this.documents.compareAndSet(
        INVENTORY_ONCE_HEAD_CLASS,
        this.headObjectId,
        {
          revision: observed.revision,
          worldRoot: observed.worldRoot,
          fenceKind: InventoryOnceFenceKind.None,
          fenceEpoch: observed.fenceEpoch,
        },
        { ...replacement, fenceEpoch: observed.fenceEpoch + 1 }
      );
      // Capture the retry epoch before checking the exact receipt. An earlier abort is
      // visible in history and a later claim invalidates this epoch at the next CAS.
      const current = await this.readHead();
      const owner = await readOwnership(current);
      if (owner !== undefined) return { owner, created };
      if (created) break;
      await assertClaimable(current);
      // A peer abort can materialize this same world without changing the publication.
      if (current.recordSequence !== head.recordSequence || current.catalogRoot !== head.catalogRoot ||
          (current.worldRoot && current.worldRoot !== replacement.worldRoot) ||
          current.fenceEpoch < observed.fenceEpoch ||
          (current.fenceEpoch === observed.fenceEpoch &&
            (observed.worldRoot !== '' || current.worldRoot !== replacement.worldRoot))) break;
      observed = current;
    }
    throw new Error(missingEvidence);
  }

  /** Resolve an exact migration from history or the same head used for the next claim. */
  private async readMigrationOwner(
    head: InventoryOnceHeadState,
    input: BeginInventoryMigrationManifestInput
  ): Promise<InventoryMigrationManifest | undefined> {
    const history = await this.readMigrationHistory(input.migrationId);
    if (history !== undefined) {
      assertMigrationHistoryMatchesBegin(history, input);
      return migrationFromHistory(history);
    }
    if (head.fenceKind !== InventoryOnceFenceKind.Migration || head.fenceId !== input.migrationId)
      return undefined;
    assertFenceIntent(head, input.planDigest);
    const manifest = await this.migrationFromHead(head);
    assertApplyingMigrationMatchesBegin(manifest, input);
    return manifest;
  }

  /** Require the reviewed base and unused opening operations before each migration claim. */
  private async assertMigrationClaimable(
    head: InventoryOnceHeadState,
    input: BeginInventoryMigrationManifestInput
  ): Promise<void> {
    assertHeadCanClaimMigration(head, input);
    // Eventless and aborted operations keep receipts outside the world. The captured
    // head precedes this read, so a later claim changes its epoch and defeats the CAS.
    const retained = await this.publicationDocuments.findRetainedIdentity(
      InventoryOnceHistoryKind.Operation, input.operationIds
    );
    if (retained !== undefined)
      throw new Error(`Inventory migration operation '${retained}' is already retained.`);
  }

  /** Write one operation staged flag monotonically. */
  private async writeOperationFlag(
    operationId: string,
    field: OperationFlag,
    stage: InventoryStorageWriteStage
  ): Promise<InventoryDurableOperation> {
    await this.ready;
    // Eventless plans set both event flags at claim time. One owner read
    // covers stage eligibility, retries and the subsequent CAS expectation.
    const retained = await this.readOperationHeadOrHistory(operationId, true);
    if ('history' in retained) {
      if (retained.history.state === InventoryDurableOperationState.Aborted) {
        throw new Error('Aborted inventory operation cannot be written.');
      }
      return operationFromHistory(retained.history);
    }
    const head = retained.head;
    if (head.abortClaimed) {
      throw new Error('Aborted inventory operation cannot be written.');
    }
    if (head[field]) return this.operationFromHead(head);
    if (head.worldPublished) {
      throw new Error('Published inventory operation cannot stage another component.');
    }
    await this.fire(stage, 'before', operationId);
    const changed = await this.markOperationFlag(head, field);
    const current = await this.readOperation(operationId);
    if (current?.state === InventoryDurableOperationState.Aborted) {
      throw new Error('Aborted inventory operation cannot be written.');
    }
    if (current?.state === InventoryDurableOperationState.Completed) {
      return current;
    }
    if (current === undefined) {
      throw new Error(`InventoryOnce operation '${field}' lost its durable state.`);
    }
    if (!changed && !current[field]) {
      throw new Error(`InventoryOnce operation '${field}' CAS failed.`);
    }
    await this.fire(stage, 'after', operationId);
    return current;
  }

  /** Advance only the nominated pending flag on this exact, non-aborted claim. */
  private markOperationFlag(head: InventoryOnceHeadState, field: OperationFlag) {
    return this.documents.compareAndSet(
      INVENTORY_ONCE_HEAD_CLASS,
      this.headObjectId,
      operationFenceExpectation(head, { [field]: false }),
      { [field]: true }
    );
  }

  /** Materialize one applying public operation from the head and immutable plan. */
  private async operationFromHead(
    head: InventoryOnceHeadState
  ): Promise<InventoryDurableOperation> {
    if (head.fenceKind !== InventoryOnceFenceKind.Operation) {
      throw new Error('InventoryOnce head does not contain an operation fence.');
    }
    const plan = await this.requireOperationPlan(head);
    return {
      operationId: head.fenceId,
      intentFingerprint: head.fenceIntent,
      baseRevision: head.fenceBaseRevision,
      recordedAtEpochMs: head.fenceRecordedAt,
      state: InventoryDurableOperationState.Applying,
      ...(plan.format === 'inventoryonce-segmented-plan-v1' ? { segmentedPlan: plan } : { plan }),
      receipt: plan.receipt,
      ...(plan.event === undefined ? {} : { event: plan.event }),
      eventWritten: head.eventWritten,
      projectionWritten: head.projectionWritten,
      reservationsWritten: head.reservationsWritten,
      countsWritten: head.countsWritten,
      receiptWritten: head.receiptWritten,
      worldPublished: head.worldPublished,
    };
  }

  /** Materialize one applying public migration manifest from the head and plan. */
  private async migrationFromHead(
    head: InventoryOnceHeadState
  ): Promise<InventoryMigrationManifest> {
    if (head.fenceKind !== InventoryOnceFenceKind.Migration) {
      throw new Error('InventoryOnce head does not contain a migration fence.');
    }
    const plan = await this.requireMigrationPlan(head);
    return {
      migrationId: head.fenceId,
      planDigest: head.fenceIntent,
      // Complete catalogue content digest from the already loaded frozen plan.
      catalogRoot: plan.catalogRoot,
      // Keep the frozen publication commitment rather than deriving a new one.
      catalogCommitment: plan.catalogCommitment,
      baseRevision: head.fenceBaseRevision,
      baseWorldRoot: head.fenceBaseWorldRoot,
      operationIds: plan.events.map(
        /** Retain the exact frozen batch order while the full plan is present. */
        (event) => event.operationId
      ),
      sourceDispositions: structuredClone(plan.sourceDispositions),
      state: InventoryMigrationManifestState.Applying,
      plan,
      worldWritten: head.worldWritten,
      worldPublished: head.worldPublished,
      ...(head.worldPublished
        ? { targetWorldRoot: head.targetWorldRoot, targetWorldRevision: head.revision }
        : {}),
    };
  }

  /** One verified content address, shared only by stages of the same immutable plan. */
  private verifiedPlan: {
    /** Immutable address selected by the observed fence. */
    readonly id: string;
    /** Decoded evidence, never a cached head or progress flag. */
    readonly value: InventoryOnceOperationPlan | NonNullable<BeginInventoryMigrationManifestInput['plan']>;
  } | undefined;

  /** Load one required frozen operation plan. */
  private async requireOperationPlan(
    head: InventoryOnceHeadState
  ): Promise<InventoryOnceOperationPlan> {
    if (head.fenceKind !== InventoryOnceFenceKind.Operation || head.fencePlanBlobId.length === 0) {
      throw new Error('InventoryOnce operation fence has no frozen plan blob.');
    }
    const id = head.fencePlanBlobId;
    if (this.verifiedPlan?.id === id && this.verifiedPlan.value.format !== 'inventoryonce-migration-plan-v1')
      return this.verifiedPlan.value;
    const value = await this.blobs.get<InventoryOnceOperationPlan>(id, 'operation-plan-v1');
    if (!head.worldPublished && !head.abortClaimed)
      // Operation reads return parts of this plan, so later stages must not share writable values.
      this.verifiedPlan = { id, value: freezeInventoryOwnedValue(value) };
    return value;
  }

  /** Load one required frozen migration plan. */
  private async requireMigrationPlan(
    head: InventoryOnceHeadState
  ): Promise<NonNullable<BeginInventoryMigrationManifestInput['plan']>> {
    if (head.fenceKind !== InventoryOnceFenceKind.Migration || head.fencePlanBlobId.length === 0) {
      throw new Error('InventoryOnce migration fence has no frozen plan blob.');
    }
    const id = head.fencePlanBlobId;
    if (this.verifiedPlan?.id === id && this.verifiedPlan.value.format === 'inventoryonce-migration-plan-v1')
      return this.verifiedPlan.value;
    const value = await this.blobs.get<NonNullable<BeginInventoryMigrationManifestInput['plan']>>(id, 'migration-plan-v1');
    if (!head.worldPublished && !head.abortClaimed)
      this.verifiedPlan = { id, value: freezeInventoryOwnedValue(value) };
    return value;
  }

  /** Recover the captured claimant's terminal result if its base catalogue is no longer current. */
  private async readStagingBaseOrHistory<History>(
    head: InventoryOnceHeadState,
    readHistory: (id: string) => Promise<History | undefined>
  ): Promise<
    | {
      /** Original published world on which the frozen plan can be staged. */
      readonly baseWorld: InventoryWorldState;
    }
    | {
      /** Completion or abort retained by the peer that released this fence. */
      readonly history: History;
    }
  > {
    try {
      return { baseWorld: await this.readWorldFromHead(head) };
    } catch (error) {
      // A peer can finish this plan and publish a new catalogue during a cold read.
      // Never stage the frozen plan on that newer world or hide an unrelated failure.
      if (!(error instanceof InventoryCatalogRevisionConflictError)) throw error;
      const history = await readHistory(head.fenceId);
      if (history === undefined) throw error;
      return { history };
    }
  }

  /** Share a single materialization only after each reader has captured its own published head. */
  private async readWorldFromHead(head: InventoryOnceHeadState): Promise<InventoryWorldState> {
    const key = JSON.stringify([
      head.revision, head.recordSequence, head.worldBlobId, head.worldRoot, head.worldDeltaHeadId,
      head.worldDeltaCount, head.catalogRoot, head.stateRootsJson,
    ]);
    if (this.cachedWorld?.key === key) return this.cachedWorld.value;
    const pending = this.pendingWorlds.get(key);
    if (pending !== undefined) return pending;
    const read = this.materializeWorld(head);
    this.pendingWorlds.set(key, read);
    try {
      const value = await read;
      // A slower prior reader still receives its own world without evicting a newer one.
      if (this.cachedWorld === undefined || this.cachedWorld.head.revision <= head.revision) {
        this.cachedWorld = { key, head, value };
      }
      return value;
    } finally {
      // A transient read failure must never poison the next attempt at this same publication.
      this.pendingWorlds.delete(key);
    }
  }

  /** Replay only new native appends when the verified world shares this checkpoint and chain. */
  private async materializeWorld(head: InventoryOnceHeadState): Promise<InventoryWorldState> {
    const cached = this.cachedWorld;
    const prefix = cached !== undefined && cached.head.worldBlobId === head.worldBlobId &&
      cached.head.worldDeltaCount < head.worldDeltaCount &&
      cached.head.revision - cached.head.worldDeltaCount === head.revision - head.worldDeltaCount
      ? cached : undefined;
    let world = prefix?.value ??
      await this.blobs.get<InventoryWorldState>(head.worldBlobId, 'published-world-v1');
    if (head.worldDeltaCount > 0) {
      if (!head.worldDeltaHeadId) {
        throw new Error(
          'InventoryOnce world delta overlay exceeds its published bounded contract.'
        );
      }
      const reversed = await this.worldDeltaChain(head, prefix?.head);
      if (world.revision !== head.revision - reversed.length) {
        throw new Error(
          'InventoryOnce world delta overlay is not rooted in its canonical checkpoint.'
        );
      }
      const ordered = reversed.reverse();
      const bodies = await this.journal.readBodies(ordered.filter(/** Eventless operations have no body. */ (row) => row.recordSequence !== 0));
      let body = 0;
      const facts = ordered.map(/** Project the selected row for this bounded operation. */ (row) =>
        this.factsFromWorldDelta(row, row.recordSequence === 0 ? undefined : bodies[body++]));
      const committed = facts.flatMap(/** Expand the retained rows represented by the selected entries for this bounded operation. */ ({ event }) => (event === undefined ? [] : [event]));
      let counts = world.counts;
      let reservations = world.reservations;
      for (const { count, countOperation, reservationOperation } of facts) {
        if (countOperation)
          counts = applyInventoryCountBookDelta(counts, {
            count: count ?? counts.counts[countOperation.countId]!, operation: countOperation,
          });
        if (reservationOperation)
          reservations = replayReservationOperation(reservations, reservationOperation);
      }
      const catalogSnapshot =
        world.catalogCommitment === head.catalogRoot
          ? world.catalog
          : await this.materializeCatalog(head.catalogRoot);
      const catalog = inventoryCatalogFromSnapshot(catalogSnapshot);
      // These events already passed their caller's admission policy. Replay the accepted
      // physical facts with the same Record policy used by InventoryOnce's durable replay.
      const nextProjection = applyInventoryCommittedEvents({
        catalog,
        state: world.projection,
        events: committed,
        deficitPolicy: InventoryDeficitPolicy.Record,
      });
      world = {
        ...world,
        revision: head.revision,
        catalog: catalogSnapshot,
        catalogCommitment: head.catalogRoot,
        projection: nextProjection,
        counts,
        reservations,
      };
    } else if (head.worldDeltaHeadId !== '') {
      throw new Error('InventoryOnce empty world delta overlay retains a nonempty pointer.');
    }
    {
      if (world.revision !== head.revision) {
        throw new Error(
          `InventoryOnce published world revision ${world.revision} differs from head ${head.revision}.`
        );
      }
      if (world.catalogCommitment !== head.catalogRoot) {
        throw new Error('InventoryOnce published catalogue commitment differs from durable head.');
      }
      if (!head.worldRoot) {
        const roots = inventoryOnceStatePlanFromWorlds(
          undefined,
          world,
          emptyInventoryOnceStateRoots()
        ).roots;
        if (JSON.stringify(roots) !== head.stateRootsJson)
          throw new Error(
            'InventoryOnce replayed state disagrees with its indexed publication roots.'
          );
      }
      if (head.worldRoot && inventoryWorldContentRoots(world).world !== head.worldRoot) {
        throw new Error('InventoryOnce published world root differs from durable head.');
      }
    }
    {
      const visited = new WeakSet<object>();
      /** Copy the validated operation plan before its original begin is attempted. */
      function freeze(value: unknown): void {
        if (
          value === null ||
          typeof value !== 'object' ||
          Object.isFrozen(value) ||
          visited.has(value)
        )
          return;
        visited.add(value);
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      freeze(world);
    }
    return world;
  }

  /** Recover only authoritative event evidence, retaining detached native retry receipts first. */
  private async readPublishedJournalEvents(
    head: InventoryOnceHeadState
  ): Promise<readonly InventoryCommittedEvent[] | undefined> {
    let events: readonly InventoryCommittedEvent[] | undefined;
    switch (head.fenceKind) {
      case InventoryOnceFenceKind.Operation: {
        if (!head.worldPublished) break;
        const plan = await this.requireOperationPlan(head);
        if (!plan.event)
          throw new Error('InventoryOnce published operation has no pending journal event.');
        events = [plan.event];
        break;
      }
      case InventoryOnceFenceKind.Migration:
        if (!head.worldPublished) break;
        // An explicitly adopted external batch can contain several new events.
        events = (await this.requireMigrationPlan(head)).events;
        break;
      case InventoryOnceFenceKind.None:
        if (head.worldDeltaHeadId) {
          const row = await this.worldDeltas.readPublished(head.worldDeltaHeadId);
          const event = await this.eventFromWorldDelta(row);
          if (!event) throw new Error('InventoryOnce published operation lost its journal event.');
          // Keep the native receipt under its operation key before advancing the journal prefix.
          // Future canonical publication never needs to walk the old delta chain to preserve retries.
          await this.writeOperationHistory(
            this.operationFromWorldDelta(row, this.factsFromWorldDelta(row, event)), row);
          events = [event];
        } else if (head.journalIndexedThrough === 0) {
          // Only a deliberately seeded genesis world can start with a nonempty journal.
          const seed = await this.blobs.get<InventoryWorldState>(
            head.worldBlobId,
            'published-world-v1'
          );
          events = Object.values(seed.projection.events).sort(
            /** Keep results in stable persisted identity order. */
            (a, b) => a.recordSequence - b.recordSequence
          );
          // A seeded event's replay evidence is its only receipt; retain it like any published one.
          for (const event of events) {
            const operation = retainedInventoryOperation(event);
            if (operation)
              await this.writeOperationHistory({ ...operation, state: InventoryDurableOperationState.Completed });
          }
        }
        break;
    }
    return events;
  }

  /** Capture only declared prior facts for the exact changed page before its publication. */
  private async capturePagePredecessors(state: InventoryOnceIndexedState, rows: readonly InventoryOnceStateFact[]): Promise<ReadonlyMap<InventoryOnceStateFact, InventoryOnceStateFact>> {
    const rowsByKind = new Map<string, InventoryOnceStateFact[]>();
    for (const row of rows) {
      if (this.beforeStatePageKinds && !this.beforeStatePageKinds.has(row.recordKind)) continue;
      let group = rowsByKind.get(row.recordKind);
      if (!group) rowsByKind.set(row.recordKind, group = []);
      group.push(row);
    }
    const previous = new Map<InventoryOnceStateFact, InventoryOnceStateFact>();
    for (const [kind, group] of rowsByKind) {
      const facts = await state.factsByKeys(kind, group.map(/** Read each requested replacement’s exact predecessor. */ row => row.recordKey));
      for (let index = 0; index < group.length; index++) {
        const fact = facts[index];
        if (fact) previous.set(group[index]!, fact);
      }
    }
    return previous;
  }

  /** Use the inline append only when roots, rows and frozen predecessors all fit. */
  private async compactRepairPlan(plan: InventoryOnceStatePlan, state = this.state): Promise<InventoryOnceStatePlan | undefined> {
    const budget = 128000 - Buffer.byteLength(',"roots":') - Buffer.byteLength(JSON.stringify(plan.roots));
    const capture = this.extension?.beforeStatePage ? this.capturePagePredecessors.bind(this, state) : undefined;
    for await (const { page, bytes } of inventoryOnceStatePlanPages(plan.rows, budget, capture)) {
      // The first split or indivisible wide row already rules out a compact publication.
      if (page.rows.length !== plan.rows.length || bytes > budget) return undefined;
      return { roots: plan.roots, ...page };
    }
    return undefined;
  }

  /** Freeze predecessors with the immutable repair pages before the head can select them. */
  private async persistStatePlan(plan: InventoryOnceStatePlan, state = this.state) {
    const stored = await this.statePlans.put(plan, this.extension?.beforeStatePage ? this.capturePagePredecessors.bind(this, state) : undefined);
    return { ...stored, state };
  }

  /** Short local log of complete native repairs. Missing revisions require an authoritative refresh. */
  private readonly stockChanges = new Map<number, ReadonlySet<string>>();

  /** Include deletions and lot edits. An ancestor or catalogue change can affect any item. */
  private changedStockItems(after: number, revision: number): ReadonlySet<string> | undefined {
    if (!Number.isSafeInteger(after) || after < 0 || after > revision || revision - after > this.stockChanges.size)
      return undefined;
    const items = new Set<string>();
    for (let next = after + 1; next <= revision; next++) {
      const changed = this.stockChanges.get(next);
      if (!changed) return undefined;
      for (const id of changed) items.add(id);
    }
    return items;
  }

  /** Replay the immutable plan and record app projection changes before overwriting their rows. */
  private async applyPublishedState(
    head: InventoryOnceHeadState,
    fresh?: Awaited<ReturnType<typeof this.persistStatePlan>>,
    compactState = this.state
  ): Promise<void> {
    let plan: InventoryOnceStatePlan | InventoryOnceStatePlanManifest<InventoryOnceStateRoots>;
    if (head.stateIndexedRevision === -1 || head.worldPublished) {
      if (!head.targetStateBlobId)
        throw new Error('InventoryOnce published state lost its immutable repair plan.');
      // The manifest address binds roots, ordered rows and frozen host predecessors.
      plan = fresh?.blobId === head.targetStateBlobId && fresh.inline
        ? fresh.inline : await this.statePlans.readManifest(head.targetStateBlobId);
    } else if (head.fenceKind === InventoryOnceFenceKind.None && head.worldDeltaHeadId) {
      const row = await this.worldDeltas.readPublished(head.worldDeltaHeadId);
      if (row.baseRevision !== head.stateIndexedRevision || row.nextRevision !== head.revision)
        throw new Error('InventoryOnce native state repair skipped a revision.');
      // Journal repair never sees an eventless append, so its receipt is retained here before any row changes.
      if (row.recordSequence === 0)
        await this.writeOperationHistory(this.operationFromWorldDelta(row, this.factsFromWorldDelta(row, undefined)));
      const { roots, rows, previousRows } = JSON.parse(row.stateChangesJson) as InventoryOnceStatePlan;
      plan = {
        roots, rows: rows.map(expandInventoryRepairFact),
        ...(previousRows && { previousRows: previousRows.map(expandInventoryRepairFact) }),
      };
    } else {
      throw new Error('InventoryOnce current state has no published repair evidence.');
    }
    // Only contiguous native appends have a known predecessor and item-scoped deltas.
    let changed = head.worldDeltaHeadId && head.stateIndexedRevision === head.revision - 1
      ? new Set<string>() : undefined;
    const beforeStatePage = this.extension?.beforeStatePage;
    await applyInventoryDocumentStatePlan<InventoryOnceStateRoots, InventoryOnceStateFact, InventoryOnceStatePlanPageReference>({
      revision: head.revision,
      expectedRootsJson: head.stateRootsJson,
      plan,
      readPage: /** Read a bounded immutable page from the selected plan. */ (reference) => this.statePlans.readPage(reference),
      ...(beforeStatePage ? {
        beforeApply: /** Capture host evidence from the immutable predecessors. */ (revision, page, rows, previousRows) =>
          beforeStatePage.call(this.extension, revision, page, rows, pagePredecessor(previousRows)),
      } : {}),
      apply: /** Include every verified page, even when a peer has already applied its rows. */ (revision, roots, rows) => {
        if (changed) for (const row of rows) {
          const kind = row.recordKind;
          if (kind === StateKind.Placement || kind === StateKind.PlacementDefinition || kind === StateKind.CatalogRecord) {
            changed = undefined;
            break;
          }
          if (kind !== StateKind.Position && kind !== StateKind.Lot) continue;
          if (row.itemId) changed.add(row.itemId);
          if (!row.itemId || changed.size > INVENTORY_STATE_PAGE_SIZE) {
            changed = undefined;
            break;
          }
        }
        const state = fresh?.blobId === head.targetStateBlobId ? fresh.state : compactState;
        return state.apply({ roots, rows }, revision);
      },
    });
    if (changed) {
      this.stockChanges.set(head.revision, changed);
      if (this.stockChanges.size > 32) this.stockChanges.delete(this.stockChanges.keys().next().value!);
    }
  }

  /** Idle heads are immutable between claims, publications and cursor writes. Active owners can still change flags. */
  private async advanceCursor(
    head: InventoryOnceHeadState,
    changes: Partial<Pick<InventoryOnceHeadState, 'journalIndexedThrough' | 'stateIndexedRevision'>>
  ) {
    const idle = head.fenceKind === InventoryOnceFenceKind.None;
    const won = await this.documents.compareAndSet(INVENTORY_ONCE_HEAD_CLASS, this.headObjectId, {
      revision: head.revision,
      recordSequence: head.recordSequence,
      journalIndexedThrough: head.journalIndexedThrough,
      stateIndexedRevision: head.stateIndexedRevision,
      ...(idle && { fenceKind: head.fenceKind, fenceEpoch: head.fenceEpoch }),
    }, changes);
    return idle && won ? { ...head, ...changes } : won;
  }

  /** Read the published head after completing any interrupted committed journal publication. */
  private async readHead(fresh?: Awaited<ReturnType<typeof this.persistStatePlan>>): Promise<InventoryOnceHeadState> {
    const opening = this.opening;
    const initial = await this.ready;
    const head = await this.publicationRepair.repair(opening ? initial : await this.readHeadUninitialized(),
      fresh && (/** Reuse only if repair selects this exact manifest. */ observed => this.applyPublishedState(observed, fresh)));
    if (this.verifiedPlan && (head.worldPublished || head.fencePlanBlobId !== this.verifiedPlan.id))
      this.verifiedPlan = undefined;
    return head;
  }

  /** Read and parse the singleton head without awaiting its own initializer. */
  private async readHeadUninitialized(): Promise<InventoryOnceHeadState> {
    const document = await this.documents.read(INVENTORY_ONCE_HEAD_CLASS, this.headObjectId);
    if (document === undefined) {
      throw new Error('InventoryOnce durable head is missing.');
    }
    const head = parseHead(document);
    assertHeadNamespace(head, this.namespaceId);
    return head;
  }

  /** Recheck only the requested terminal record when another worker has released its fence. */
  private async readOperationHeadOrHistory(
    operationId: string,
    settleTerminal = false,
    fresh?: Awaited<ReturnType<typeof this.persistStatePlan>>
  ): Promise<InventoryOnceOperationHeadOrHistory> {
    let head = await this.readHead(fresh);
    // A retained receipt can coexist with its unreleased fence only after
    // publication or an abort claim. Keep recovery on that uncommon path.
    if (settleTerminal && (head.worldPublished || head.abortClaimed)) {
      await this.compactTerminalFence(head);
      head = await this.readHead();
    }
    if (head.fenceKind === InventoryOnceFenceKind.Operation && head.fenceId === operationId) {
      return { head };
    }
    const history = await this.readOperationHistory(operationId);
    if (history === undefined) {
      throw new Error(`Unknown inventory durable operation '${operationId}'.`);
    }
    return { history };
  }

  /** Return the frozen successful receipt; a terminal abort cannot become a completion. */
  private completedOperationReceipt(
    history: InventoryOnceOperationHistoryPayload
  ): InventoryOperationReceipt {
    if (history.state === InventoryDurableOperationState.Aborted) {
      throw new Error('Aborted inventory operation cannot complete.');
    }
    return history.receipt;
  }

  /** Recheck only the selected migration receipt if another writer clears its fence. */
  private async readMigrationHeadOrHistory(migrationId: string): Promise<
    | {
      /** Exact live fence selected for this migration. */
      readonly head: InventoryOnceHeadState;
    }
    | {
      /** Exact terminal migration retained by the peer that released its fence. */
      readonly history: InventoryOnceMigrationHistoryPayload;
    }
  > {
    const head = await this.readHead();
    if (head.fenceKind === InventoryOnceFenceKind.Migration && head.fenceId === migrationId) return { head };
    const history = await this.readMigrationHistory(migrationId);
    if (!history) throw new Error(`Unknown inventory migration manifest '${migrationId}'.`);
    return { history };
  }

  /** Preserve the completed migration when a peer clears the fence before our next read. */
  private completedMigration(history: InventoryOnceMigrationHistoryPayload, action: 'stage' | 'complete'): InventoryMigrationManifest {
    if (history.state === InventoryMigrationManifestState.Aborted)
      throw new Error(`Aborted inventory migration cannot be ${action === 'stage' ? 'staged' : 'completed'}.`);
    return migrationFromHistory(history);
  }

  /** Only an exact aborted operation satisfies an abort retry. */
  private abortedOperation(history: InventoryOnceOperationHistoryPayload): InventoryDurableOperation {
    if (history.state === InventoryDurableOperationState.Completed)
      throw new Error('Completed inventory operation cannot be aborted.');
    return operationFromHistory(history);
  }

  /** Only an exact aborted migration satisfies an abort retry. */
  private abortedMigration(history: InventoryOnceMigrationHistoryPayload): InventoryMigrationManifest {
    if (history.state === InventoryMigrationManifestState.Completed)
      throw new Error('Completed inventory migration cannot be aborted.');
    return migrationFromHistory(history);
  }

  /** Read one compact terminal operation row and the journal event it names. */
  private async readOperationHistory(
    operationId: string
  ): Promise<InventoryOnceOperationHistoryPayload | undefined> {
    const retained = await this.publicationDocuments.readTerminalReceiptEvidence<InventoryOnceStoredOperationHistory>(
      InventoryOnceHistoryKind.Operation, operationId,
    );
    if (retained === undefined) return undefined;
    return this.operationFromReceipt(retained);
  }

  /** Resolve the exact command from the journal when the receipt names its replay stamp. */
  private async operationFromReceipt(
    retained: InventoryOnceRetainedTerminalReceipt<InventoryOnceStoredOperationHistory>
  ): Promise<InventoryOnceOperationHistoryPayload> {
    const operationId = retained.entityId;
    if (!('receipt' in retained.payload)) {
      const [event] = await this.journal.readBodies([retained.payload]);
      const operation = retainedInventoryOperation(event);
      if (!operation || operation.operationId !== operationId)
        throw new Error('InventoryOnce operation receipt lost its journal replay evidence.');
      return { ...operation, state: InventoryDurableOperationState.Completed };
    }
    const { baseRevision, recordedAtEpochMs, receipt, recordSequence, eventSha256, aborted } = retained.payload;
    const shared = { operationId, intentFingerprint: retained.intent, baseRevision, recordedAtEpochMs, receipt };
    if (aborted) return { ...shared, state: InventoryDurableOperationState.Aborted, ...aborted, worldPublished: false };
    let event: InventoryCommittedEvent | undefined;
    if (recordSequence !== undefined && eventSha256 !== undefined) {
      [event] = await this.journal.readBodies([{ recordSequence, eventSha256 }]);
      if (!event) throw new Error('InventoryOnce operation receipt lost its journal event.');
    }
    return {
      ...shared,
      state: InventoryDurableOperationState.Completed,
      ...(event === undefined ? {} : { event }),
      eventWritten: true,
      projectionWritten: true,
      reservationsWritten: true,
      countsWritten: true,
      receiptWritten: true,
      worldPublished: true,
    };
  }

  /** Read one compact terminal migration history row. */
  private async readMigrationHistory(
    migrationId: string
  ): Promise<InventoryOnceMigrationHistoryPayload | undefined> {
    return this.publicationDocuments.readTerminalReceipt(
      InventoryOnceHistoryKind.Migration, migrationId,
    );
  }

  /** Write one immutable compact operation row. A published event stays in the journal only. */
  private async writeOperationHistory(
    operation: InventoryOnceOperationHistoryPayload,
    body: InventoryOnceJournalEventReference | undefined = operation.event && this.journal.reference(operation.event)
  ): Promise<InventoryOnceRetainedTerminalReceipt<InventoryOnceStoredOperationHistory>> {
    const { baseRevision, recordedAtEpochMs, receipt, event } = operation;
    if (body && operation.state === InventoryDurableOperationState.Completed &&
        event?.operationReplay?.intentFingerprint === operation.intentFingerprint) {
      // A world delta can itself supply the reference. Never spread its other columns into history.
      const retained = await this.publicationDocuments.writeTerminalReceipt({
        kind: InventoryOnceHistoryKind.Operation, entityId: operation.operationId, intent: '', state: operation.state,
        payload: { recordSequence: body.recordSequence, eventSha256: body.eventSha256 },
      });
      return { ...retained, intent: operation.intentFingerprint };
    }
    let evidence: Partial<InventoryOnceStandaloneReceipt> = {};
    if (operation.state === InventoryDurableOperationState.Aborted) {
      const { eventWritten, projectionWritten, reservationsWritten, countsWritten, receiptWritten } = operation;
      evidence = {
        aborted: {
          ...(event === undefined ? {} : { event }),
          eventWritten, projectionWritten, reservationsWritten, countsWritten, receiptWritten,
        },
      };
    } else if (body) evidence = { recordSequence: body.recordSequence, eventSha256: body.eventSha256 };
    return this.publicationDocuments.writeTerminalReceipt({
      kind: InventoryOnceHistoryKind.Operation,
      entityId: operation.operationId,
      intent: operation.intentFingerprint,
      state: operation.state,
      payload: { baseRevision, recordedAtEpochMs, receipt, ...evidence },
    });
  }

  /** Write one immutable compact migration history row. */
  private writeMigrationHistory(
    payload: InventoryOnceMigrationHistoryPayload
  ): Promise<InventoryOnceRetainedTerminalReceipt<InventoryOnceMigrationHistoryPayload>> {
    return this.publicationDocuments.writeTerminalReceipt({
      kind: InventoryOnceHistoryKind.Migration,
      entityId: payload.migrationId,
      intent: payload.planDigest,
      state: payload.state,
      payload,
    });
  }

  /** Repair claimed aborts or compact already terminal publication fences after restart. */
  private async compactTerminalFence(observedHead?: InventoryOnceHeadState): Promise<void> {
    const head = observedHead ?? (await this.readHeadUninitialized());
    if (head.fenceKind === InventoryOnceFenceKind.None) return;
    if (head.fenceKind === InventoryOnceFenceKind.Operation) {
      let evidence = await this.publicationDocuments.readTerminalReceiptEvidence<InventoryOnceStoredOperationHistory>(
        InventoryOnceHistoryKind.Operation, head.fenceId,
      );
      if (evidence && !('receipt' in evidence.payload)) {
        // A restart between receipt creation and fence release must still compare the original intent.
        evidence = { ...evidence, intent: (await this.operationFromReceipt(evidence)).intentFingerprint };
      }
      if (evidence === undefined && head.abortClaimed) {
        if (head.worldPublished)
          throw new Error('InventoryOnce operation cannot be both abort-claimed and published.');
        const plan = await this.requireOperationPlan(head);
        await this.fire(InventoryStorageWriteStage.Abort, 'before', head.fenceId);
        evidence = await this.writeOperationHistory(operationHistoryFromHead(head, plan, 'aborted'));
        await this.fire(InventoryStorageWriteStage.Abort, 'after', head.fenceId);
      }
      if (evidence !== undefined) await this.releaseObservedTerminalFence(evidence, head);
      return;
    }
    let evidence = await this.publicationDocuments.readTerminalReceiptEvidence(
      InventoryOnceHistoryKind.Migration, head.fenceId,
    );
    if (evidence === undefined && head.abortClaimed) {
      if (head.worldPublished)
        throw new Error('InventoryOnce migration cannot be both abort-claimed and published.');
      const plan = await this.requireMigrationPlan(head);
      await this.fire(InventoryStorageWriteStage.MigrationAbort, 'before', head.fenceId);
      evidence = await this.writeMigrationHistory(migrationHistoryFromHead(head, plan, 'aborted'));
      await this.fire(InventoryStorageWriteStage.MigrationAbort, 'after', head.fenceId);
    }
    if (evidence !== undefined) await this.releaseObservedTerminalFence(evidence, head);
  }

  /** A terminal receipt may become visible after the head used to find it. */
  private async releaseObservedTerminalFence(
    evidence: InventoryOnceRetainedTerminalReceipt<unknown>, head: InventoryOnceHeadState,
  ): Promise<void> {
    const currentFlags = evidence.state === 'completed'
      ? head.worldPublished && !head.abortClaimed
      : !head.worldPublished && head.abortClaimed;
    if (!currentFlags) {
      const current = await this.readHeadUninitialized();
      if (current.fenceKind !== head.fenceKind || current.fenceId !== head.fenceId) return;
      head = current;
    }
    await this.publicationDocuments.releaseTerminalFence(evidence, head);
  }

  /** Fire one optional deterministic before/after persistence failpoint. */
  private async fire(
    stage: InventoryStorageWriteStage,
    timing: InventoryStorageWriteTiming,
    operationId: string
  ): Promise<void> {
    await this.failpoint?.({ stage, timing, operationId });
  }
}

/** Build the complete ordinary-operation fence claim. */
function operationFenceReplacement(
  namespaceId: string,
  input: InventoryOnceOperationFenceInput,
  baseWorldRoot: string,
  planBlobId: string
) {
  const noEvent = input.plan.event === undefined;
  return {
    namespaceId,
    fenceKind: InventoryOnceFenceKind.Operation,
    fenceId: input.operationId,
    fenceIntent: input.intentFingerprint,
    fencePlanBlobId: planBlobId,
    fenceBaseRevision: input.baseRevision,
    fenceBaseWorldRoot: baseWorldRoot,
    fenceRecordedAt: input.recordedAtEpochMs,
    eventWritten: noEvent,
    projectionWritten: noEvent,
    reservationsWritten: false,
    countsWritten: false,
    receiptWritten: false,
    worldWritten: false,
    worldPublished: false,
    abortClaimed: false,
    targetWorldBlobId: '',
    targetStateBlobId: '',
    targetWorldRoot: '',
  };
}

/** Parse one singleton head document strictly. */
function parseHead(document: InventoryOnceAtomicDocument): InventoryOnceHeadState {
  const fenceKind = requireString(document, 'fenceKind');
  if (
    fenceKind !== InventoryOnceFenceKind.None &&
    fenceKind !== InventoryOnceFenceKind.Operation &&
    fenceKind !== InventoryOnceFenceKind.Migration
  )
    throw new Error(`Unknown InventoryOnce fence kind '${fenceKind}'.`);
  const fenceRecordedAt = document.fenceRecordedAt;
  if (typeof fenceRecordedAt !== 'number' || !Number.isSafeInteger(fenceRecordedAt))
    throw new Error("InventoryOnce durable field 'fenceRecordedAt' must be a safe integer.");
  return {
    namespaceId: requireString(document, 'namespaceId'),
    revision: requireNonNegativeInteger(document, 'revision'),
    recordSequence: requireNonNegativeInteger(document, 'recordSequence'),
    journalIndexedThrough: requireNonNegativeInteger(document, 'journalIndexedThrough'),
    stateIndexedRevision:
      document.stateIndexedRevision === -1
        ? -1
        : requireNonNegativeInteger(document, 'stateIndexedRevision'),
    stateRootsJson: requireString(document, 'stateRootsJson'),
    catalogBlobId: requireString(document, 'catalogBlobId'),
    catalogRoot: requireString(document, 'catalogRoot'),
    worldBlobId: requireString(document, 'worldBlobId'),
    worldRoot: requireString(document, 'worldRoot'),
    worldDeltaHeadId: requireString(document, 'worldDeltaHeadId'),
    worldDeltaCount: requireNonNegativeInteger(document, 'worldDeltaCount'),
    fenceKind,
    fenceEpoch: requireNonNegativeInteger(document, 'fenceEpoch'),
    fenceId: requireString(document, 'fenceId'),
    fenceIntent: requireString(document, 'fenceIntent'),
    fencePlanBlobId: requireString(document, 'fencePlanBlobId'),
    fenceBaseRevision: requireNonNegativeInteger(document, 'fenceBaseRevision'),
    fenceBaseWorldRoot: requireString(document, 'fenceBaseWorldRoot'),
    fenceRecordedAt,
    eventWritten: requireBoolean(document, 'eventWritten'),
    projectionWritten: requireBoolean(document, 'projectionWritten'),
    reservationsWritten: requireBoolean(document, 'reservationsWritten'),
    countsWritten: requireBoolean(document, 'countsWritten'),
    receiptWritten: requireBoolean(document, 'receiptWritten'),
    worldWritten: requireBoolean(document, 'worldWritten'),
    worldPublished: requireBoolean(document, 'worldPublished'),
    abortClaimed: requireBoolean(document, 'abortClaimed'),
    targetWorldBlobId: requireString(document, 'targetWorldBlobId'),
    targetStateBlobId: requireString(document, 'targetStateBlobId'),
    targetWorldRoot: requireString(document, 'targetWorldRoot'),
  };
}

/** CAS expectation retaining one exact ordinary-operation fence. */
function operationFenceExpectation(
  head: InventoryOnceHeadState,
  extra: InventoryOnceAtomicDocument = {}
): InventoryOnceAtomicDocument {
  return {
    fenceKind: InventoryOnceFenceKind.Operation,
    fenceId: head.fenceId,
    fenceIntent: head.fenceIntent,
    fencePlanBlobId: head.fencePlanBlobId,
    abortClaimed: false,
    ...extra,
  };
}

/** CAS expectation retaining one exact migration fence. */
function migrationFenceExpectation(
  head: InventoryOnceHeadState,
  extra: InventoryOnceAtomicDocument = {}
): InventoryOnceAtomicDocument {
  return {
    fenceKind: InventoryOnceFenceKind.Migration,
    fenceId: head.fenceId,
    fenceIntent: head.fenceIntent,
    fencePlanBlobId: head.fencePlanBlobId,
    abortClaimed: false,
    ...extra,
  };
}

/** Reject stale revisions and any other live fence before an ordinary claim. */
function assertHeadCanClaimOperation(head: InventoryOnceHeadState, baseRevision: number): void {
  if (head.fenceKind === InventoryOnceFenceKind.Operation) {
    throw new InventoryApplyingOperationConflictError(head.fenceId);
  }
  if (head.fenceKind === InventoryOnceFenceKind.Migration) {
    throw new Error(
      `Inventory migration '${head.fenceId}' is still applying and must finish first.`
    );
  }
  if (head.revision !== baseRevision) {
    throw new InventoryWorldRevisionConflictError(baseRevision, head.revision);
  }
}

/** Reject stale base roots/revisions and any live fence before a migration claim. */
function assertHeadCanClaimMigration(
  head: InventoryOnceHeadState,
  input: BeginInventoryMigrationManifestInput
): void {
  if (head.fenceKind === InventoryOnceFenceKind.Operation) {
    throw new InventoryApplyingOperationConflictError(head.fenceId);
  }
  if (head.fenceKind === InventoryOnceFenceKind.Migration) {
    throw new Error(
      `Inventory migration '${head.fenceId}' is still applying and must finish first.`
    );
  }
  if (head.revision !== input.baseRevision) {
    throw new InventoryWorldRevisionConflictError(input.baseRevision, head.revision);
  }
  if (head.worldRoot && head.worldRoot !== input.baseWorldRoot) {
    throw new Error(
      `Inventory migration base world root '${input.baseWorldRoot}' differs from published '${head.worldRoot}'.`
    );
  }
}

/** Reject changed intent under an existing publication fence. */
function assertFenceIntent(head: InventoryOnceHeadState, intent: string): void {
  if (head.fenceIntent !== intent) {
    throw new Error('Inventory durable identity was retried with changed intent.');
  }
}

/** Reject a retry that kept the fingerprint but changed the live frozen plan/base/time. */
function assertApplyingOperationMatchesBegin(
  operation: InventoryDurableOperation,
  input: BeginInventoryDurableOperationInput
): void {
  // A native owner has no canonical plan to compare. Its fence intent already matched,
  // and the coordinator resumes its frozen native plan.
  if (operation.segmentedPlan !== undefined) return;
  if (
    operation.baseRevision !== input.baseRevision ||
    operation.recordedAtEpochMs !== input.recordedAtEpochMs ||
    operation.plan?.planDigest !== input.plan.planDigest
  ) {
    throw new Error('Inventory operationId was retried with changed intent.');
  }
}

/** Reject a retry that changed the applying migration catalogue, base or ordered event identity. */
function assertApplyingMigrationMatchesBegin(
  manifest: InventoryMigrationManifest,
  input: BeginInventoryMigrationManifestInput
): void {
  if (
    manifest.catalogRoot !== input.plan.catalogRoot ||
    manifest.catalogCommitment !== input.plan.catalogCommitment
  ) {
    throw new Error('Inventory migrationId was retried with a changed reviewed catalogue.');
  }
  if (
    manifest.baseRevision !== input.baseRevision ||
    manifest.baseWorldRoot !== input.baseWorldRoot ||
    manifest.plan?.durablePlanDigest !== input.plan.durablePlanDigest ||
    !stringListsEqual(manifest.operationIds, input.operationIds) ||
    !sameJson(
      manifest.sourceDispositions,
      input.sourceDispositions
    )
  ) {
    throw new Error('Inventory migrationId was retried with changed plan intent.');
  }
}

/** Build compact terminal operation evidence from the live head and frozen plan. */
function operationHistoryFromHead(
  head: InventoryOnceHeadState,
  plan: InventoryOnceOperationPlan,
  state: 'completed' | 'aborted'
): InventoryOnceOperationHistoryPayload {
  return {
    operationId: head.fenceId,
    intentFingerprint: head.fenceIntent,
    baseRevision: head.fenceBaseRevision,
    recordedAtEpochMs: head.fenceRecordedAt,
    state:
      state === 'completed'
        ? InventoryDurableOperationState.Completed
        : InventoryDurableOperationState.Aborted,
    receipt: plan.receipt,
    ...(plan.event === undefined ? {} : { event: plan.event }),
    eventWritten: head.eventWritten,
    projectionWritten: head.projectionWritten,
    reservationsWritten: head.reservationsWritten,
    countsWritten: head.countsWritten,
    receiptWritten: head.receiptWritten,
    worldPublished: head.worldPublished,
  };
}

/** Expose the stock result only for an operation that retained an event. */
function publishedStockEvent(
  published: InventoryOnceNativePublication | undefined
): CommitInventorySegmentedStockEventResult | undefined {
  const event = published?.operation.event;
  if (!published || !event) return undefined;
  const { receipt, recordedAtEpochMs } = published.operation;
  return { worldRevision: receipt.worldRevision, recordedAtEpochMs, event, replayed: published.replayed };
}

/** Commit one natively planned event with the replay evidence a reseeded world restores it from. */
function commitNativeInventoryEvent(
  command: {
    /** Exact command identity owning the publication. */
    readonly operationId: string;
    /** Frozen intent a same-operation retry must repeat. */
    readonly intentFingerprint: string;
    /** Authority time shared by the event and its receipt. */
    readonly recordedAtEpochMs: number;
  },
  draft: InventoryEventDraft,
  head: InventoryOnceHeadState,
  record?: {
    /** Reservation the same publication advances. */
    readonly reservationId?: string;
    /** Count the same publication advances. */
    readonly countId?: string;
  }
): InventoryCommittedEvent {
  const { operationId, intentFingerprint, recordedAtEpochMs } = command;
  return commitInventoryEvent(
    stampInventoryOperationReplay(draft, intentFingerprint, {
      operationId,
      recordedAtEpochMs,
      worldRevision: head.revision + 1,
      ...record,
    }),
    recordedAtEpochMs,
    head.recordSequence + 1
  );
}

/** Build compact terminal migration evidence from the live head and frozen plan. */
function migrationHistoryFromHead(
  head: InventoryOnceHeadState,
  plan: NonNullable<BeginInventoryMigrationManifestInput['plan']>,
  state: 'completed' | 'aborted'
): InventoryOnceMigrationHistoryPayload {
  return {
    migrationId: head.fenceId,
    planDigest: head.fenceIntent,
    // Retain the reviewed content digest after the full repair plan is compacted.
    catalogRoot: plan.catalogRoot,
    // Preserve the reviewed publication chain for completed and aborted manifests.
    catalogCommitment: plan.catalogCommitment,
    baseRevision: head.fenceBaseRevision,
    baseWorldRoot: head.fenceBaseWorldRoot,
    operationIds: plan.events.map(
      /** Keep terminal migration retry evidence in the original event order. */
      (event) => event.operationId
    ),
    sourceDispositions: structuredClone(plan.sourceDispositions),
    state:
      state === 'completed'
        ? InventoryMigrationManifestState.Completed
        : InventoryMigrationManifestState.Aborted,
    worldWritten: head.worldWritten,
    worldPublished: head.worldPublished,
    ...(state === 'completed'
      ? { targetWorldRoot: plan.nextRoots.world, targetWorldRevision: head.revision }
      : {}),
  };
}

/** Rebuild one public compact operation row. */
function operationFromHistory(
  history: InventoryOnceOperationHistoryPayload
): InventoryDurableOperation {
  return {
    operationId: history.operationId,
    intentFingerprint: history.intentFingerprint,
    baseRevision: history.baseRevision,
    recordedAtEpochMs: history.recordedAtEpochMs,
    state: history.state,
    receipt: history.receipt,
    ...(history.event === undefined ? {} : { event: history.event }),
    eventWritten: history.eventWritten,
    projectionWritten: history.projectionWritten,
    reservationsWritten: history.reservationsWritten,
    countsWritten: history.countsWritten,
    receiptWritten: history.receiptWritten,
    worldPublished: history.worldPublished,
  };
}

/** Rebuild one public compact migration manifest. */
function migrationFromHistory(
  history: InventoryOnceMigrationHistoryPayload
): InventoryMigrationManifest {
  return {
    migrationId: history.migrationId,
    planDigest: history.planDigest,
    // Return the same reviewed catalogue content digest after a cold reopen.
    catalogRoot: history.catalogRoot,
    // Return the original publication commitment without reloading the plan.
    catalogCommitment: history.catalogCommitment,
    baseRevision: history.baseRevision,
    baseWorldRoot: history.baseWorldRoot,
    operationIds: [...history.operationIds],
    sourceDispositions: structuredClone(history.sourceDispositions),
    state: history.state,
    worldWritten: history.worldWritten,
    worldPublished: history.worldPublished,
    ...(history.targetWorldRoot === undefined ? {} : { targetWorldRoot: history.targetWorldRoot }),
    ...(history.targetWorldRevision === undefined
      ? {}
      : { targetWorldRevision: history.targetWorldRevision }),
  };
}

/** Reject changed operation intent under immutable terminal history. */
function assertOperationHistoryIntent(
  history: InventoryOnceOperationHistoryPayload,
  intent: string
): void {
  if (history.intentFingerprint !== intent) {
    throw new Error('Inventory operationId was retried with changed intent.');
  }
  if (history.state === InventoryDurableOperationState.Aborted) {
    throw new Error('Aborted inventory operation identity cannot be reused.');
  }
}

/** Reject changed terminal migration catalogue, base or ordered event intent. */
function assertMigrationHistoryMatchesBegin(
  history: InventoryOnceMigrationHistoryPayload,
  input: BeginInventoryMigrationManifestInput
): void {
  {
    const intent: string = input.planDigest;

    if (history.planDigest !== intent) {
      throw new Error('Inventory migrationId was retried with changed plan intent.');
    }
    if (history.state === InventoryMigrationManifestState.Aborted) {
      throw new Error('Aborted inventory migration identity cannot be reused.');
    }
  }
  if (
    history.catalogRoot !== input.plan.catalogRoot ||
    history.catalogCommitment !== input.plan.catalogCommitment
  ) {
    throw new Error('Inventory migrationId was retried with a changed reviewed catalogue.');
  }
  if (
    history.baseRevision !== input.baseRevision ||
    history.baseWorldRoot !== input.baseWorldRoot ||
    !stringListsEqual(history.operationIds, input.operationIds) ||
    !sameJson(
      history.sourceDispositions,
      input.sourceDispositions
    )
  ) {
    throw new Error('Inventory migrationId was retried with changed plan intent.');
  }
}

/** Expose exact reads of the immutable predecessor facts without touching the current index. */
function pagePredecessor(rows: readonly InventoryOnceStateFact[]): InventoryOnceDocumentPagePredecessor {
  const kinds = new Map<string, Map<string, InventoryOnceStateFact>>();
  for (const row of rows) {
    let keys = kinds.get(row.recordKind);
    if (!keys) kinds.set(row.recordKind, keys = new Map());
    keys.set(row.recordKey, row);
  }
  const fact = /** Read one exact retained before-image. */ (kind: string, key: string) => kinds.get(kind)?.get(key);
  return {
    fact: /** Expose the prior value of this exact fact, when it existed. */ async (kind, key) => fact(kind, key),
    factsByKeys: /** Preserve requested key order and missing slots. */ async (kind, keys) => keys.map(/** Read this exact key from the retained page. */ key => fact(kind, key)),
    /** Decode one requested predecessor. */ async value<T>(kind: string, key: string): Promise<T | undefined> {
      const row = fact(kind, key);
      return row === undefined ? undefined : JSON.parse(row.payloadJson) as T;
    },
  };
}

/** Compare two canonical JSON-safe audit payloads without losing reviewed order. */
function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Compare two small ordered identity lists without sorting away migration order. */
function stringListsEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/** Verify one staged migration target against both head and frozen plan roots. */
function assertTargetWorldMatchesHead(
  world: InventoryWorldState,
  head: InventoryOnceHeadState,
  expectedRoot: string
): void {
  const root = inventoryWorldContentRoots(world).world;
  if (root !== head.targetWorldRoot || root !== expectedRoot) {
    throw new Error('InventoryOnce staged migration world root mismatch.');
  }
}

/** Verify one namespace field on the head. */
function assertHeadNamespace(head: InventoryOnceHeadState, namespaceId: string): void {
  if (namespaceId.trim().length === 0) {
    throw new Error('InventoryOnce durable namespace must not be empty.');
  }
  if (head.namespaceId !== namespaceId) {
    throw new Error(
      `InventoryOnce durable head namespace '${head.namespaceId}' differs from '${namespaceId}'.`
    );
  }
}

/** Read one required string field. */
function requireString(document: InventoryOnceAtomicDocument, field: string): string {
  const value = document[field];
  if (typeof value !== 'string') {
    throw new Error(`InventoryOnce durable field '${field}' must be a string.`);
  }
  return value;
}

/** Read one required boolean field. */
function requireBoolean(document: InventoryOnceAtomicDocument, field: string): boolean {
  const value = document[field];
  if (typeof value !== 'boolean') {
    throw new Error(`InventoryOnce durable field '${field}' must be boolean.`);
  }
  return value;
}

/** Read one required non-negative safe integer field. */
function requireNonNegativeInteger(document: InventoryOnceAtomicDocument, field: string): number {
  const value = document[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`InventoryOnce durable field '${field}' must be a non-negative safe integer.`);
  }
  return value;
}

/** Reject unsafe bounded-list values. */
function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Inventory ${label} must be a positive safe integer.`);
  }
}
