import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import { inventoryEventWhereaboutsMembership } from "./whereabouts-membership.js";
import { candidateSubtreePositionIds } from "./stock-scope.js";
import {
  assertInventoryStockAgeOverride,
  captureConservedPositiveLayerStarts,
  inventoryConservedArrivalCanSettleDeficit,
  replayCountScope,
  replayEffectiveStockAge,
  type InventoryStockAgeReplay,
} from "./stock-age.js";
import { compareInventoryIdentityText } from "./ordering.js";
import { addExactQuantityDigits, type ExactQuantityDigits } from "./quantity-storage.js";
import {
  cloneInventorySparseRecord,
  createInventorySparseRecord,
  deleteInventorySparseRecordValue,
  inventorySparseRecordValue,
  setInventorySparseRecordValue,
  updateInventorySortedIdentitySet,
} from "./sparse-record.js";
import { inventoryMetadataFingerprint } from "./canonical.js";

import {
  InventoryEventKind,
  commitInventoryEvent,
  defineInventoryEvent,
  inventoryEventIntentFingerprint,
  type InventoryCommittedEvent,
  type InventoryEventDraft,
} from "./events.js";
import {
  addInventoryMeasurements,
  assertInventoryMeasurementsFollowPrimarySign,
  inventoryMeasurementsAreZero,
  nonNegativeInventoryMeasurements,
  zeroInventoryMeasurements,
} from "./measurements.js";
import {
  assertInventoryIdentity,
  inventoryLotIdentity,
  inventorySerialIdentity,
  inventoryStockPositionIdentity,
  type InventoryPlacementNodeDefinition,
  type InventoryLotDefinition,
  type InventoryStockPosition,
  type InventoryStockPositionKey,
} from "./model.js";
import {
  applyInventoryPlacementChanges,
  emptyInventoryPlacementState,
  inventoryPlacementNodesChildrenFirst,
  inventoryPlacementParentNodeId,
  type InventoryPlacementChange,
  type InventoryPlacementState,
} from "./placement.js";
import { assertInventoryStockPlacementAcceptsStock, inventoryPlacementHasContents } from "./placement-contents.js";
import {
  compareQuantity,
  parseQuantity,
  zeroQuantity,
  type Quantity,
} from "./quantity.js";
import { assertInventoryActiveSerialQuantity } from "./stock-amount-rules.js";
import {
  InventoryOptionalIdentityConstraintKind,
  inventoryStockPositionMatchesNormalizedSelector,
  normalizeInventoryStockSelector,
  type InventoryStockSelector,
} from "./selectors.js";
import {
  applyInventoryTraceabilityChanges,
  applyInventoryTraceabilityChangesBatch,
  emptyInventoryTraceabilityState,
  type ApplyInventoryTraceabilityChangesInput,
  type InventoryTraceabilityState,
} from "./traceability.js";
import { projectInventoryTraceabilityEvents } from "./traceability-replay.js";
import {
  applyInventoryTransferLifecycleEvent,
  type InventoryTransfer,
} from "./transfers.js";

/** Whether one operation may explicitly record that physical reality outran bookkeeping. */
export enum InventoryDeficitPolicy {
  /** Reject an event that would make any exact stock position negative. */
  Reject = "reject",
  /** Keep an explicit coherent negative position until a later reconciliation repairs it. */
  Record = "record",
}

/** Current placement-node metadata plus the retained root assertion that owns it. */
export interface InventoryProjectedPlacementNodeDefinition {
  /** Current exact placement-node metadata/use-by/embodiment assertion. */
  readonly definition: InventoryPlacementNodeDefinition;
  /** Retained non-correction event that first established this placement-node master. */
  readonly rootEventId: string;
  /** Latest event that established/corrected the current metadata value. */
  readonly assertedByEventId: string;
  /** Event that ended the embodied resource and retired this node from current placement use. */
  readonly retiredByEventId?: string;
}

/** Current lot/batch metadata plus the retained root event whose assertion may be corrected. */
export interface InventoryProjectedLotDefinition {
  /** Current lot metadata assertion. */
  readonly definition: InventoryLotDefinition;
  /** Retained non-correction event that originally established this current lot master. */
  readonly rootEventId: string;
  /** Latest event that established/corrected the current metadata value. */
  readonly assertedByEventId: string;
}

/** Immutable event stream plus current rebuildable stock/traceability projection. */
export interface InventoryProjectionState {
  /** Current non-zero stock positions keyed by deterministic position identity. */
  readonly positions: Readonly<Record<string, InventoryStockPosition>>;
  /** Exact current position identities grouped by stable item identity for item-local reads. */
  readonly positionIdsByItemId: Readonly<Record<string, readonly string[]>>;
  /** Exact current position identities grouped by immutable item revision. */
  readonly positionIdsByItemRevisionId: Readonly<
    Record<string, readonly string[]>
  >;
  /** Exact current position identities grouped by their direct placement node. */
  readonly positionIdsByPlacementNodeId: Readonly<
    Record<string, readonly string[]>
  >;
  /** Exact current position identities grouped by kernel-owned whereabouts cohort. */
  readonly positionIdsByWhereaboutsId: Readonly<
    Record<string, readonly string[]>
  >;
  /** Current uninterrupted positive-layer occurrence time by exact position identity. */
  readonly positiveLayerStartedAtEpochMsByPositionId: Readonly<Record<string, number>>;
  /** Current positive exact position by item-scoped serial identity. */
  readonly positivePositionIdBySerialIdentity: Readonly<Record<string, string>>;
  /** Current and retired placement-node metadata keyed by exact node id. */
  readonly placementNodes: Readonly<
    Record<string, InventoryProjectedPlacementNodeDefinition>
  >;
  /** Historical/current unique embodiment binding from item-scoped serial to node id. */
  readonly placementNodeIdByEmbodiedSerialIdentity: Readonly<
    Record<string, string>
  >;
  /** First retained root event that owns each placement-node metadata identity. */
  readonly placementNodeRootEventIdByNodeId: Readonly<Record<string, string>>;
  /** Current item-scoped lot metadata keyed by deterministic lot identity. */
  readonly lots: Readonly<Record<string, InventoryProjectedLotDefinition>>;
  /** Current lot identities grouped by item id for item-local metadata reads. */
  readonly lotIdentitiesByItemId: Readonly<Record<string, readonly string[]>>;
  /** First retained root event that owns each item-scoped lot master identity. */
  readonly lotRootEventIdByIdentity: Readonly<Record<string, string>>;
  /** First-class physical transfer lifecycle truth keyed by stable transfer identity. */
  readonly transfers: Readonly<Record<string, InventoryTransfer>>;
  /** Every committed event keyed by stable event id. */
  readonly events: Readonly<Record<string, InventoryCommittedEvent>>;
  /** Durable sequence -> event id index used by snapshot/replay/count semantics. */
  readonly eventIdsBySequence: Readonly<Record<string, string>>;
  /** Whereabouts lifecycle -> durable event sequences touching that exact cohort. */
  readonly eventSequencesByWhereaboutsId: Readonly<
    Record<string, readonly number[]>
  >;
  /** Operation id -> committed event id index for exact retry semantics. */
  readonly eventIdByOperationId: Readonly<Record<string, string>>;
  /** Corrected event id -> one current direct correction event id. */
  readonly correctionEventIdByCorrectedEventId: Readonly<
    Record<string, string>
  >;
  /** Current direct-parent placement forest. */
  readonly placement: InventoryPlacementState;
  /** Current association plus append-only genealogy graph. */
  readonly traceability: InventoryTraceabilityState;
  /** Highest applied durable sequence; zero means no events. */
  readonly lastRecordSequence: number;
}

/** Inputs for applying/replaying one committed event. */
export interface ApplyInventoryCommittedEventInput {
  /** Frozen catalogue needed to validate every event reference. */
  readonly catalog: InventoryCatalogLookup;
  /** Current projection before this event. */
  readonly state: InventoryProjectionState;
  /** Event with durable record time/order already assigned. */
  readonly event: InventoryCommittedEvent;
  /** Explicit negative-stock rule. */
  readonly deficitPolicy: InventoryDeficitPolicy;
}

/** Result of applying/replaying one committed event. */
export interface ApplyInventoryCommittedEventResult {
  /** Next projection; unchanged on an exact replay. */
  readonly state: InventoryProjectionState;
  /** Stored event (the earlier event on replay). */
  readonly event: InventoryCommittedEvent;
  /** True when this exact operation intent was already committed. */
  readonly replayed: boolean;
}

/** Inputs for replaying a whole event stream. */
export interface ProjectInventoryEventsInput {
  /** Frozen catalogue used by every event. */
  readonly catalog: InventoryCatalogLookup;
  /** Events in any order; projection sorts by durable sequence. */
  readonly events: readonly InventoryCommittedEvent[];
  /** Explicit negative-stock rule. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Optional inclusive durable sequence for historical snapshot projection. */
  readonly throughRecordSequence?: number;
}

/** Create an empty projection with no hidden initial stock. */
export function emptyInventoryProjectionState(): InventoryProjectionState {
  return {
    positions: {},
    positionIdsByItemId: createInventorySparseRecord(),
    positionIdsByItemRevisionId: createInventorySparseRecord(),
    positionIdsByPlacementNodeId: createInventorySparseRecord(),
    positionIdsByWhereaboutsId: createInventorySparseRecord(),
    positiveLayerStartedAtEpochMsByPositionId: {},
    positivePositionIdBySerialIdentity: {},
    placementNodes: createInventorySparseRecord(),
    placementNodeIdByEmbodiedSerialIdentity: createInventorySparseRecord(),
    placementNodeRootEventIdByNodeId: createInventorySparseRecord(),
    lots: {},
    lotIdentitiesByItemId: createInventorySparseRecord(),
    lotRootEventIdByIdentity: {},
    transfers: createInventorySparseRecord(),
    events: createInventorySparseRecord(),
    eventIdsBySequence: {},
    eventSequencesByWhereaboutsId: createInventorySparseRecord(),
    eventIdByOperationId: createInventorySparseRecord(),
    correctionEventIdByCorrectedEventId: createInventorySparseRecord(),
    placement: emptyInventoryPlacementState(),
    traceability: emptyInventoryTraceabilityState(),
    lastRecordSequence: 0,
  };
}

/** Apply one committed event atomically without mutating the caller-owned projection. */
export function applyInventoryCommittedEvent(
  input: ApplyInventoryCommittedEventInput
): ApplyInventoryCommittedEventResult {
  return applyInventoryCommittedEventInternal(input, false, true);
}

/** Inputs for appending a committed event batch to one already published projection. */
export interface ApplyInventoryCommittedEventsInput {
  /** Frozen catalogue validating every appended event. */
  readonly catalog: InventoryCatalogLookup;
  /** Existing immutable projection; never modified by this operation. */
  readonly state: InventoryProjectionState;
  /** Ordered or unordered committed events, including exact idempotent replays. */
  readonly events: readonly InventoryCommittedEvent[];
  /** Same explicit deficit semantics as single-event commit and cold replay. */
  readonly deficitPolicy: InventoryDeficitPolicy;
}

/**
 * Catch up an existing projection through many committed events atomically.
 * Clone the flat maps once into a private workspace, then reuse the exact
 * validated reducer in its mutable replay mode. A failure cannot expose any
 * partial state, while N pending events avoid N growing whole-record copies.
 */
export function applyInventoryCommittedEvents({
  catalog,
  state,
  events,
  deficitPolicy,
}: ApplyInventoryCommittedEventsInput): InventoryProjectionState {
  if (events.length === 0) return state;
  const ordered = inventoryEventsInRecordSequence(events);
  // Exact retries must not clone a giant published projection just to prove
  // that no new event is necessary. The ordinary single-event validator
  // remains the authority for both replay equivalence and changed intent.
  let allPreviouslyCommitted = true;
  for (const event of ordered) {
    if (
      inventorySparseRecordValue(
        state.eventIdByOperationId,
        event.operationId
      ) === undefined
    ) {
      allPreviouslyCommitted = false;
      break;
    }
  }
  if (allPreviouslyCommitted) {
    for (const event of ordered) {
      const replay = applyInventoryCommittedEventInternal(
        { catalog, state, event, deficitPolicy },
        false,
        true
      );
      if (!replay.replayed) {
        throw new Error("Committed batch replay unexpectedly changed the projection.");
      }
    }
    return state;
  }
  let next = cloneInventoryProjectionForEventBatch(state);
  // Placement is not copied for ordinary stock-only batches. The first real
  // topology change uses the single-event COW rule, then its copy belongs
  // exclusively to this batch and may be mutated for later changes.
  let ownsPlacement = false;
  let changed = false;
  const traceabilityTail: Array<
    Pick<ApplyInventoryTraceabilityChangesInput, "eventId" | "changes">
  > = [];
  for (const event of ordered) {
    // Validate all stock/placement/transfer state via the existing exact
    // reducer, but do not repeatedly copy the full traceability relation
    // map while catching up a deferred event sequence.
    const result = applyInventoryCommittedEventInternal(
      { catalog, state: next, event, deficitPolicy },
      true,
      false,
      ownsPlacement
    );
    if (result.state.placement !== next.placement) ownsPlacement = true;
    next = result.state;
    changed ||= !result.replayed;
    if (!result.replayed && result.event.traceabilityChanges.length !== 0) {
      traceabilityTail.push({
        eventId: result.event.eventId,
        changes: result.event.traceabilityChanges,
      });
    }
  }
  if (!changed) return state;
  return {
    ...next,
    traceability: applyInventoryTraceabilityChangesBatch({
      state: state.traceability,
      events: traceabilityTail,
    }),
  };
}

/** Clone each mutable root once; immutable rows and sorted arrays remain shared. */
function cloneInventoryProjectionForEventBatch(
  state: InventoryProjectionState
): InventoryProjectionState {
  return {
    ...state,
    positions: cloneInventorySparseRecord(state.positions),
    positionIdsByItemId: cloneInventorySparseRecord(state.positionIdsByItemId),
    positionIdsByItemRevisionId: cloneInventorySparseRecord(
      state.positionIdsByItemRevisionId
    ),
    positionIdsByPlacementNodeId: cloneInventorySparseRecord(
      state.positionIdsByPlacementNodeId
    ),
    positionIdsByWhereaboutsId: cloneInventorySparseRecord(
      state.positionIdsByWhereaboutsId
    ),
    positiveLayerStartedAtEpochMsByPositionId: cloneInventorySparseRecord(
      state.positiveLayerStartedAtEpochMsByPositionId
    ),
    positivePositionIdBySerialIdentity: cloneInventorySparseRecord(
      state.positivePositionIdBySerialIdentity
    ),
    placementNodes: cloneInventorySparseRecord(state.placementNodes),
    placementNodeIdByEmbodiedSerialIdentity: cloneInventorySparseRecord(
      state.placementNodeIdByEmbodiedSerialIdentity
    ),
    placementNodeRootEventIdByNodeId: cloneInventorySparseRecord(
      state.placementNodeRootEventIdByNodeId
    ),
    lots: cloneInventorySparseRecord(state.lots),
    lotIdentitiesByItemId: cloneInventorySparseRecord(
      state.lotIdentitiesByItemId
    ),
    lotRootEventIdByIdentity: cloneInventorySparseRecord(
      state.lotRootEventIdByIdentity
    ),
    transfers: cloneInventorySparseRecord(state.transfers),
    events: cloneInventorySparseRecord(state.events),
    eventIdsBySequence: cloneInventorySparseRecord(state.eventIdsBySequence),
    eventSequencesByWhereaboutsId: cloneInventorySparseRecord(
      state.eventSequencesByWhereaboutsId
    ),
    eventIdByOperationId: cloneInventorySparseRecord(state.eventIdByOperationId),
    correctionEventIdByCorrectedEventId: cloneInventorySparseRecord(
      state.correctionEventIdByCorrectedEventId
    ),
    // Placement is kept read-only until the first actual topology change.
  };
}

/** Prepared stock and placement selection used only by a private count cut. */
interface InventoryCountProjectionScope {
  /** The topology prepass excludes unrelated metadata ownership after normalizing the full event. */
  readonly topologyOnly?: true;
  /** Historical placement nodes that can affect membership in the counted subtrees. */
  readonly placementNodeIds: ReadonlySet<string>;
  /** Placement-changing events that can affect membership or ancestry in the counted subtrees. */
  readonly placementEventIds?: ReadonlySet<string>;
  /** Exact (eventId, nodeId) edges authorized in the counted placement subgraph. */
  readonly retainedPlacementEdgeKeys?: ReadonlySet<string>;
  /** Event/node pairs that leave the tracked subgraph and must replay as unplacements. */
  readonly detachedPlacementEdgeKeys?: ReadonlySet<string>;
  /** Descendant links restored together at the event that brings their parent back into scope. */
  readonly returningPlacementChanges?: ReadonlyMap<string, ReadonlyMap<string, InventoryPlacementChange>>;
  /** Stock selected by the count or needed to fund it at this sequence. */
  readonly includesPosition: (position: InventoryStockPositionKey, recordSequence: number) => boolean;
  /** Complete structured transfers whose lines can contribute to the observed stock. */
  readonly transferIds: ReadonlySet<string>;
}

/** Compare physical retry intent without publisher-owned receipt evidence; journal fingerprints retain it. */
function inventoryPhysicalEventIntentFingerprint(event: InventoryEventDraft): string {
  if (event.operationReplay === undefined) return inventoryEventIntentFingerprint(event);
  // A retry returns the retained event unchanged; the caller need not reconstruct its publication receipt.
  const { operationReplay: _receiptEvidence, ...physicalIntent } = event;
  return inventoryEventIntentFingerprint(physicalIntent);
}

/**
 * Shared reducer. Whole-history replay owns a fresh private projection and may mutate its maps
 * to avoid cloning every growing index once per event; live commits always use copy-on-write.
 */
function applyInventoryCommittedEventInternal(
  { catalog, state, event, deficitPolicy }: ApplyInventoryCommittedEventInput,
  mutateProjection: boolean,
  projectTraceability: boolean,
  ownsPlacement = mutateProjection,
  replayStockAge?: InventoryStockAgeReplay,
  countScope?: InventoryCountProjectionScope
): ApplyInventoryCommittedEventResult {
  const normalizedDraft = defineInventoryEvent({ catalog, event });
  const normalizedEvent = commitInventoryEvent(
    normalizedDraft,
    event.recordedAtEpochMs,
    event.recordSequence
  );
  const earlierEventId = inventorySparseRecordValue(
    state.eventIdByOperationId,
    normalizedEvent.operationId
  );
  if (earlierEventId !== undefined) {
    const earlier = inventorySparseRecordValue(state.events, earlierEventId);
    if (earlier === undefined) {
      throw new Error("Inventory operation index references a missing event.");
    }
    if (
      inventoryPhysicalEventIntentFingerprint(earlier) !==
      inventoryPhysicalEventIntentFingerprint(normalizedEvent)
    ) {
      throw new Error("Inventory operationId was retried with changed intent.");
    }
    return { state, event: earlier, replayed: true };
  }
  const existingEventWithSameId = inventorySparseRecordValue(
    state.events,
    normalizedEvent.eventId
  );
  if (existingEventWithSameId !== undefined) {
    if (
      inventoryPhysicalEventIntentFingerprint(existingEventWithSameId) !==
      inventoryPhysicalEventIntentFingerprint(normalizedEvent)
    ) {
      throw new Error("Inventory eventId was reused with changed intent.");
    }
    throw new Error(
      "Inventory eventId already exists under another operationId."
    );
  }
  if (normalizedEvent.recordSequence !== state.lastRecordSequence + 1) {
    throw new Error(
      `Inventory recordSequence must be ${state.lastRecordSequence + 1}, not ${
        normalizedEvent.recordSequence
      }.`
    );
  }
  if (
    state.eventIdsBySequence[String(normalizedEvent.recordSequence)] !==
    undefined
  ) {
    throw new Error(
      `Inventory recordSequence ${normalizedEvent.recordSequence} already exists.`
    );
  }
  // Normalize the full fact before limiting private replay to the stock the count can depend on.
  const transferId = normalizedEvent.transferLifecycle?.transferId;
  const replayTransfer = transferId !== undefined && (countScope === undefined || countScope.transferIds.has(transferId));
  const stockEvent = countScope === undefined
    ? normalizedEvent
    : transferId === undefined
      ? countScopedStockEvent(normalizedEvent, countScope)
      : replayTransfer ? normalizedEvent : { ...normalizedEvent, stockEffects: [], positiveLayerProvenanceTransfers: [] };
  const eventPlacementDefinitions = normalizedEvent.placementNodeDefinitions ?? [];
  const placementNodeDefinitions = countScope === undefined ? eventPlacementDefinitions : eventPlacementDefinitions.filter(
    /** Retain definitions for the placement component the observation uses. */
    ({ nodeId }) => countScope.placementNodeIds.has(nodeId)
  );
  /** Whether this event can change the correction ownership index. */
  const correctionProjectionChanges = normalizedEvent.correction !== undefined;
  /** Whether stock effects touch a serial historically/currently bound to a node. */
  const embodiedSerialStockChanges = stockEvent.stockEffects.some(
    /** Detect one serial whose lifetime or placement can change embodied topology. */
    (effect) =>
      effect.position.serialId !== undefined &&
      inventorySparseRecordValue(
        state.placementNodeIdByEmbodiedSerialIdentity,
        inventorySerialIdentity(effect.position.itemId, effect.position.serialId)
      ) !== undefined
  );
  /** Whether node metadata, embodiment lifetime, or root ownership needs a private copy. */
  const placementNodeProjectionChanges =
    correctionProjectionChanges ||
    embodiedSerialStockChanges ||
    placementNodeDefinitions.length > 0;
  /** Whether lot metadata/root ownership needs a private copy for this event. */
  const lotProjectionChanges = countScope?.topologyOnly !== true && (
    correctionProjectionChanges || (normalizedEvent.lotDefinitions?.length ?? 0) > 0
  );
  /** Whether any current stock/index/FIFO/serial value can change. */
  const stockProjectionChanges =
    stockEvent.stockEffects.length > 0 ||
    (stockEvent.positiveLayerProvenanceOverrides?.length ?? 0) > 0;
  const correctionEventIdByCorrectedEventId: Record<string, string> =
    mutateProjection
      ? (state.correctionEventIdByCorrectedEventId as Record<string, string>)
      : correctionProjectionChanges
        ? cloneInventorySparseRecord(state.correctionEventIdByCorrectedEventId)
        : (state.correctionEventIdByCorrectedEventId as Record<string, string>);
  if (normalizedEvent.correction !== undefined) {
    const correctedEventId = normalizedEvent.correction.correctsEventId;
    const correctedEvent = inventorySparseRecordValue(
      state.events,
      correctedEventId
    );
    if (correctedEvent === undefined) {
      throw new Error(
        `Correction target event '${correctedEventId}' does not exist.`
      );
    }
    if (correctedEvent.kind === InventoryEventKind.Correction) {
      throw new Error(
        "Correction must name the retained root event, not a correction event."
      );
    }
    const currentCorrectionEventId = inventorySparseRecordValue(
      correctionEventIdByCorrectedEventId,
      correctedEventId
    );
    const supersedesCorrectionEventId =
      normalizedEvent.correction.supersedesCorrectionEventId;
    if (currentCorrectionEventId === undefined) {
      if (supersedesCorrectionEventId !== undefined) {
        throw new Error(
          "First correction cannot supersede a missing correction event."
        );
      }
    } else if (supersedesCorrectionEventId !== currentCorrectionEventId) {
      throw new Error(
        `Correction must supersede current correction '${currentCorrectionEventId}'.`
      );
    }
    setInventorySparseRecordValue(
      correctionEventIdByCorrectedEventId,
      correctedEventId,
      normalizedEvent.eventId
    );
  }

  /** Copy used while deriving the next all-or-nothing placement-node metadata projection. */
  const placementNodes: Record<
    string,
    InventoryProjectedPlacementNodeDefinition
  > = mutateProjection
    ? (state.placementNodes as Record<
        string,
        InventoryProjectedPlacementNodeDefinition
      >)
    : placementNodeProjectionChanges
      ? cloneInventorySparseRecord(state.placementNodes)
      : (state.placementNodes as Record<
          string,
          InventoryProjectedPlacementNodeDefinition
        >);
  /** Pre-event metadata for nodes changed in this mutable batch replay step. */
  const previousPlacementNodeById =
    mutateProjection && placementNodeProjectionChanges
      ? new Map<string, InventoryProjectedPlacementNodeDefinition | undefined>()
      : undefined;
  /** Capture only a changed node's pre-event row before mutating the shared batch workspace. */
  const rememberPreviousPlacementNode = (nodeId: string): void => {
    if (
      previousPlacementNodeById !== undefined &&
      !previousPlacementNodeById.has(nodeId)
    ) {
      previousPlacementNodeById.set(
        nodeId,
        inventorySparseRecordValue(state.placementNodes, nodeId)
      );
    }
  };
  /** Historical/current embodied serial -> node binding; retired embodiments remain reserved. */
  const placementNodeIdByEmbodiedSerialIdentity: Record<string, string> =
    mutateProjection
      ? (state.placementNodeIdByEmbodiedSerialIdentity as Record<string, string>)
      : placementNodeProjectionChanges
        ? cloneInventorySparseRecord(
            state.placementNodeIdByEmbodiedSerialIdentity
          )
        : (state.placementNodeIdByEmbodiedSerialIdentity as Record<
            string,
            string
          >);
  /** Embodied nodes whose serial or definition may need topology/lifetime reconciliation. */
  const touchedEmbodiedNodeIds = new Set<string>();
  /** Retained root ownership survives when one correction temporarily omits node metadata. */
  const placementNodeRootEventIdByNodeId: Record<string, string> =
    mutateProjection
      ? (state.placementNodeRootEventIdByNodeId as Record<string, string>)
      : placementNodeProjectionChanges
        ? cloneInventorySparseRecord(state.placementNodeRootEventIdByNodeId)
        : (state.placementNodeRootEventIdByNodeId as Record<string, string>);
  const correctedPlacementNodeRootEventId =
    normalizedEvent.correction?.correctsEventId;
  // Only the retained root and its latest superseded correction can own
  // currently effective metadata for this root. Do not scan the warehouse.
  const correctedMetadataSources = inventoryCorrectionMetadataSources(
    state,
    normalizedEvent
  );
  const replacementPlacementNodeIds = new Set<string>();
  for (const definition of placementNodeDefinitions) {
    replacementPlacementNodeIds.add(definition.nodeId);
  }
  /** Only nodes redefined or removed by this event can change serial binding identities. */
  const changedPlacementNodeIds = new Set(replacementPlacementNodeIds);
  if (correctedPlacementNodeRootEventId !== undefined) {
    const previouslyOwnedNodeIds = new Set<string>();
    for (const sourceEvent of correctedMetadataSources) {
      for (const definition of sourceEvent.placementNodeDefinitions ?? []) {
        previouslyOwnedNodeIds.add(definition.nodeId);
      }
    }
    for (const nodeId of previouslyOwnedNodeIds) {
      const projected = inventorySparseRecordValue(placementNodes, nodeId);
      if (
        projected?.rootEventId === correctedPlacementNodeRootEventId &&
        !replacementPlacementNodeIds.has(nodeId)
      ) {
        if (projected.retiredByEventId !== undefined) {
          throw new Error(
            `Retired embodied placement node '${nodeId}' cannot be erased by correction.`
          );
        }
        if (projected.definition.embodiedBy !== undefined) {
          touchedEmbodiedNodeIds.add(nodeId);
        }
        rememberPreviousPlacementNode(nodeId);
        changedPlacementNodeIds.add(nodeId);
        deleteInventorySparseRecordValue(placementNodes, nodeId);
      }
    }
  }
  for (const definition of placementNodeDefinitions) {
    const nodeId = definition.nodeId;
    rememberPreviousPlacementNode(nodeId);
    const rootEventId =
      correctedPlacementNodeRootEventId ?? normalizedEvent.eventId;
    const existingRootEventId = inventorySparseRecordValue(
      placementNodeRootEventIdByNodeId,
      nodeId
    );
    const current = inventorySparseRecordValue(placementNodes, nodeId);
    if (
      current?.retiredByEventId !== undefined &&
      (current.definition.embodiedBy?.itemId !== definition.embodiedBy?.itemId ||
        current.definition.embodiedBy?.serialId !== definition.embodiedBy?.serialId)
    ) {
      throw new Error(
        `Retired embodied placement node '${nodeId}' cannot change its physical embodiment.`
      );
    }
    if (
      current?.definition.embodiedBy !== undefined ||
      definition.embodiedBy !== undefined
    ) {
      touchedEmbodiedNodeIds.add(nodeId);
    }
    if (existingRootEventId === undefined) {
      setInventorySparseRecordValue(
        placementNodeRootEventIdByNodeId,
        nodeId,
        rootEventId
      );
      setInventorySparseRecordValue(placementNodes, nodeId, {
        definition,
        rootEventId,
        assertedByEventId: normalizedEvent.eventId,
      });
      continue;
    }
    const sameDefinition =
      current !== undefined &&
      inventoryPlacementNodeDefinitionFingerprint(current.definition) ===
        inventoryPlacementNodeDefinitionFingerprint(definition);
    if (correctedPlacementNodeRootEventId === undefined) {
      if (current === undefined) {
        throw new Error(
          `Inventory placement node '${nodeId}' was removed by correction; correct its retained root to restore it.`
        );
      }
      if (!sameDefinition) {
        throw new Error(
          `Inventory placement node '${nodeId}' already has different metadata; correct retained root '${existingRootEventId}'.`
        );
      }
      continue;
    }
    if (existingRootEventId !== correctedPlacementNodeRootEventId) {
      if (!sameDefinition) {
        throw new Error(
          `Inventory placement node '${nodeId}' belongs to retained root '${existingRootEventId}', not '${correctedPlacementNodeRootEventId}'.`
        );
      }
      continue;
    }
    setInventorySparseRecordValue(placementNodes, nodeId, {
      definition,
      rootEventId: existingRootEventId,
      assertedByEventId: normalizedEvent.eventId,
      ...(current?.retiredByEventId === undefined
        ? {}
        : { retiredByEventId: current.retiredByEventId }),
    });
  }
  if (changedPlacementNodeIds.size !== 0) {
    /** Next serial bindings wait until every affected previous binding is removed. */
    const nextSerialByChangedNodeId = new Map<string, string>();
    for (const nodeId of changedPlacementNodeIds) {
      const previous =
        previousPlacementNodeById?.has(nodeId) === true
          ? previousPlacementNodeById.get(nodeId)
          : inventorySparseRecordValue(state.placementNodes, nodeId);
      const before = previous?.definition.embodiedBy;
      const after = inventorySparseRecordValue(placementNodes, nodeId)
        ?.definition.embodiedBy;
      const previousSerialIdentity =
        before === undefined
          ? undefined
          : inventorySerialIdentity(before.itemId, before.serialId);
      const nextSerialIdentity =
        after === undefined
          ? undefined
          : inventorySerialIdentity(after.itemId, after.serialId);
      // A stable serial keeps its exact binding, including retired embodiments.
      if (previousSerialIdentity === nextSerialIdentity) continue;
      if (
        previousSerialIdentity !== undefined &&
        inventorySparseRecordValue(
          placementNodeIdByEmbodiedSerialIdentity,
          previousSerialIdentity
        ) === nodeId
      ) {
        deleteInventorySparseRecordValue(
          placementNodeIdByEmbodiedSerialIdentity,
          previousSerialIdentity
        );
      }
      if (nextSerialIdentity !== undefined) {
        nextSerialByChangedNodeId.set(nodeId, nextSerialIdentity);
      }
    }
    // Release all old bindings before adding new ones so corrected nodes can
    // exchange serial identities without transient duplicate conflicts.
    for (const [nodeId, serialIdentity] of nextSerialByChangedNodeId) {
      const existingNodeId = inventorySparseRecordValue(
        placementNodeIdByEmbodiedSerialIdentity,
        serialIdentity
      );
      if (existingNodeId !== undefined && existingNodeId !== nodeId) {
        throw new Error(
          "Embodied serial " + serialIdentity +
            " is already bound to placement node '" + existingNodeId + "'."
        );
      }
      setInventorySparseRecordValue(
        placementNodeIdByEmbodiedSerialIdentity,
        serialIdentity,
        nodeId
      );
    }
  }

  /** Copy used while deriving the next all-or-nothing lot-metadata projection. */
  const lots: Record<string, InventoryProjectedLotDefinition> = mutateProjection
    ? (state.lots as Record<string, InventoryProjectedLotDefinition>)
    : lotProjectionChanges
      ? cloneInventorySparseRecord(state.lots)
      : (state.lots as Record<string, InventoryProjectedLotDefinition>);
  /** Item -> current lot identities index supports item-local lot reads without a global scan. */
  const lotIdentitiesByItemId: Record<string, readonly string[]> =
    mutateProjection
      ? (state.lotIdentitiesByItemId as Record<string, readonly string[]>)
      : lotProjectionChanges
        ? cloneInventorySparseRecord(state.lotIdentitiesByItemId)
        : (state.lotIdentitiesByItemId as Record<string, readonly string[]>);
  /** One desired final membership per touched item lot-index row. */
  const lotIndexMutations = new Map<string, Map<string, boolean>>();
  /** Retained root ownership survives even when one correction temporarily omits the lot master. */
  const lotRootEventIdByIdentity: Record<string, string> = mutateProjection
    ? (state.lotRootEventIdByIdentity as Record<string, string>)
    : lotProjectionChanges
      ? cloneInventorySparseRecord(state.lotRootEventIdByIdentity)
      : (state.lotRootEventIdByIdentity as Record<string, string>);
  // The topology prepass has no complete lot-owner history; main replay projects lot truth.
  if (countScope?.topologyOnly !== true) {
    const correctedRootEventId = normalizedEvent.correction?.correctsEventId;
    const replacementLotIdentities = new Set<string>();
    for (const definition of normalizedEvent.lotDefinitions ?? []) {
      replacementLotIdentities.add(
        inventoryLotIdentity(definition.itemId, definition.lotId)
      );
    }
    if (correctedRootEventId !== undefined) {
      const previouslyOwnedLotIdentities = new Set<string>();
      for (const sourceEvent of correctedMetadataSources) {
        for (const definition of sourceEvent.lotDefinitions ?? []) {
          previouslyOwnedLotIdentities.add(
            inventoryLotIdentity(definition.itemId, definition.lotId)
          );
        }
      }
      for (const identity of previouslyOwnedLotIdentities) {
        const projected = inventorySparseRecordValue(lots, identity);
        if (
          projected?.rootEventId === correctedRootEventId &&
          !replacementLotIdentities.has(identity)
        ) {
          deleteInventorySparseRecordValue(lots, identity);
          recordIndexedIdentityMutation(
            lotIndexMutations,
            projected.definition.itemId,
            identity,
            false
          );
        }
      }
    }
    for (const definition of normalizedEvent.lotDefinitions ?? []) {
      const identity = inventoryLotIdentity(definition.itemId, definition.lotId);
      const current = inventorySparseRecordValue(lots, identity);
      const projected = applyInventoryLotDefinitionAssertion({
        definition, eventId: normalizedEvent.eventId,
        ...(current === undefined ? {} : { current }),
        ...(lotRootEventIdByIdentity[identity] === undefined ? {} : { retainedRootEventId: lotRootEventIdByIdentity[identity] }),
        ...(correctedRootEventId === undefined ? {} : { correctedRootEventId }),
      });
      if (projected === current) continue;
      setInventorySparseRecordValue(lotRootEventIdByIdentity, identity, projected.rootEventId);
      setInventorySparseRecordValue(lots, identity, projected);
      recordIndexedIdentityMutation(lotIndexMutations, definition.itemId, identity, true);
    }
    applyIndexedIdentityMutations(lotIdentitiesByItemId, lotIndexMutations);
  }

  /** Structured transfer truth is rebuilt from the same immutable event before publication. */
  const transfers = replayTransfer
    ? applyInventoryTransferLifecycleEvent(state.transfers, state.positions, normalizedEvent)
    : state.transfers;

  /** Copy used while deriving the next all-or-nothing stock projection. */
  const positions: Record<string, InventoryStockPosition> = mutateProjection
    ? (state.positions as Record<string, InventoryStockPosition>)
    : stockProjectionChanges
      ? cloneInventorySparseRecord(state.positions)
      : (state.positions as Record<string, InventoryStockPosition>);
  /** Copy-on-write item indexes avoid scanning unrelated inventory on normal reads. */
  const positionIdsByItemId: Record<string, readonly string[]> =
    mutateProjection
      ? (state.positionIdsByItemId as Record<string, readonly string[]>)
      : stockProjectionChanges
        ? cloneInventorySparseRecord(state.positionIdsByItemId)
        : (state.positionIdsByItemId as Record<string, readonly string[]>);
  /** Copy-on-write revision indexes support revisioned collections and summaries. */
  const positionIdsByItemRevisionId: Record<string, readonly string[]> =
    mutateProjection
      ? (state.positionIdsByItemRevisionId as Record<string, readonly string[]>)
      : stockProjectionChanges
        ? cloneInventorySparseRecord(state.positionIdsByItemRevisionId)
        : (state.positionIdsByItemRevisionId as Record<string, readonly string[]>);
  /** Copy-on-write direct-placement index supports subtree operations across item types. */
  const positionIdsByPlacementNodeId: Record<string, readonly string[]> =
    mutateProjection
      ? (state.positionIdsByPlacementNodeId as Record<
          string,
          readonly string[]
        >)
      : stockProjectionChanges
        ? cloneInventorySparseRecord(state.positionIdsByPlacementNodeId)
        : (state.positionIdsByPlacementNodeId as Record<
            string,
            readonly string[]
          >);
  /** Current unresolved-cohort memberships, copied only when stock changes. */
  const positionIdsByWhereaboutsId: Record<string, readonly string[]> =
    mutateProjection
      ? (state.positionIdsByWhereaboutsId as Record<string, readonly string[]>)
      : stockProjectionChanges
        ? cloneInventorySparseRecord(state.positionIdsByWhereaboutsId)
        : (state.positionIdsByWhereaboutsId as Record<string, readonly string[]>);
  /** One desired final membership per touched whereabouts cohort. */
  const whereaboutsIndexMutations = new Map<string, Map<string, boolean>>();
  /** One desired final membership per touched item index row; applied once after all effects. */
  const itemIndexMutations = new Map<string, Map<string, boolean>>();
  /** One desired final membership per touched revision index row. */
  const revisionIndexMutations = new Map<string, Map<string, boolean>>();
  /** One desired final membership per touched direct-placement index row. */
  const placementNodeIndexMutations = new Map<string, Map<string, boolean>>();
  /** O(1) FIFO provenance for each current uninterrupted positive layer. */
  const positiveLayerStartedAtEpochMsByPositionId: Record<string, number> =
    mutateProjection
      ? (state.positiveLayerStartedAtEpochMsByPositionId as Record<string, number>)
      : stockProjectionChanges
        ? cloneInventorySparseRecord(
            state.positiveLayerStartedAtEpochMsByPositionId
          )
        : (state.positiveLayerStartedAtEpochMsByPositionId as Record<
            string,
            number
          >);
  /** Current serial ownership index updated only for serials touched by this event. */
  const positivePositionIdBySerialIdentity: Record<string, string> =
    mutateProjection
      ? (state.positivePositionIdBySerialIdentity as Record<string, string>)
      : stockProjectionChanges
        ? cloneInventorySparseRecord(
            state.positivePositionIdBySerialIdentity
          )
        : (state.positivePositionIdBySerialIdentity as Record<string, string>);
  const touchedPositionIdsBySerialIdentity = new Map<string, Set<string>>();
  /** Conserved moves carry the oldest current source/destination layer into the destination. */
  const conservedPositiveLayerStartByDestinationId =
    captureConservedPositiveLayerStarts({
      event: stockEvent,
      /** Read a FIFO start from the published state before applying any effect. */
      positiveLayerStart: (positionId) => state.positiveLayerStartedAtEpochMsByPositionId[positionId],
      /** Unknown age on an existing positive row cannot become known through a conserved top-up. */
      positionIsPositive: (positionId) => (state.positions[positionId]?.measurements.primary.quantity.amountMinor ?? 0) > 0,
      ...(replayStockAge === undefined ? {} : { replay: replayStockAge }),
    });
  for (const effect of stockEvent.stockEffects) {
    /** Embodied serial stock must still have a positive instance after a move. */
    let embodiedNodeId: string | undefined;
    if (effect.position.serialId !== undefined) {
      const serialIdentity = inventorySerialIdentity(
        effect.position.itemId,
        effect.position.serialId
      );
      embodiedNodeId = inventorySparseRecordValue(
        placementNodeIdByEmbodiedSerialIdentity,
        serialIdentity
      );
      if (embodiedNodeId !== undefined) {
        touchedEmbodiedNodeIds.add(embodiedNodeId);
      }
    }
    const identity = inventoryStockPositionIdentity(effect.position);
    const earlier = positions[identity];
    const current =
      earlier?.measurements ??
      zeroInventoryMeasurements(effect.measurementsDelta);
    const next = addInventoryMeasurements(current, effect.measurementsDelta);
    // A count cut can omit receipts that backed primary and independent axes at publication.
    // Keep the exact signed axes in the private cut while preserving serial and transfer-lifecycle checks.
    if (replayStockAge !== "occurrence-cut" || effect.position.serialId !== undefined ||
        normalizedEvent.transferLifecycle !== undefined) {
      assertInventoryMeasurementsFollowPrimarySign(next, normalizedEvent.kind === InventoryEventKind.CountAdjustment
        ? `Count reconciliation requires a recount for stock position ${identity}: the resulting balance`
        : `Stock position ${identity}`);
      // A verified correction may improve a previously recorded deficit without closing it.
      if (deficitPolicy === InventoryDeficitPolicy.Reject && normalizedEvent.kind !== InventoryEventKind.Correction &&
          normalizedEvent.kind !== InventoryEventKind.HistoricalRepair) {
        nonNegativeInventoryMeasurements(next, `Stock position ${identity}`);
      }
    }
    const wasPositive = quantityIsPositive(current.primary.quantity);
    const isPositive = quantityIsPositive(next.primary.quantity);
    if (!isPositive && conservedPositiveLayerStartByDestinationId.has(identity) &&
      !inventoryConservedArrivalCanSettleDeficit(normalizedEvent, effect.position.serialId, embodiedNodeId !== undefined)) {
      throw new Error(
        `Conserved FIFO provenance destination ${identity} is not positive after its event.`
      );
    }
    if (inventoryMeasurementsAreZero(next)) {
      deleteInventorySparseRecordValue(positions, identity);
      if (effect.position.whereaboutsId !== undefined) {
        recordIndexedIdentityMutation(
          whereaboutsIndexMutations,
          effect.position.whereaboutsId,
          identity,
          false
        );
      }
      recordIndexedIdentityMutation(
        itemIndexMutations,
        effect.position.itemId,
        identity,
        false
      );
      recordIndexedIdentityMutation(
        revisionIndexMutations,
        effect.position.itemRevisionId,
        identity,
        false
      );
      if (effect.position.placementNodeId !== undefined) {
        recordIndexedIdentityMutation(
          placementNodeIndexMutations,
          effect.position.placementNodeId,
          identity,
          false
        );
      }
    } else {
      setInventorySparseRecordValue(positions, identity, {
        key: effect.position,
        measurements: next,
      });
      if (earlier === undefined) {
        if (effect.position.whereaboutsId !== undefined) {
          recordIndexedIdentityMutation(
            whereaboutsIndexMutations,
            effect.position.whereaboutsId,
            identity,
            true
          );
        }
        recordIndexedIdentityMutation(
          itemIndexMutations,
          effect.position.itemId,
          identity,
          true
        );
        recordIndexedIdentityMutation(
          revisionIndexMutations,
          effect.position.itemRevisionId,
          identity,
          true
        );
        if (effect.position.placementNodeId !== undefined) {
          recordIndexedIdentityMutation(
            placementNodeIndexMutations,
            effect.position.placementNodeId,
            identity,
            true
          );
        }
      }
    }
    if (!wasPositive && isPositive) {
      setInventorySparseRecordValue(
        positiveLayerStartedAtEpochMsByPositionId,
        identity,
        normalizedEvent.occurredAtEpochMs
      );
    } else if (wasPositive && !isPositive) {
      deleteInventorySparseRecordValue(
        positiveLayerStartedAtEpochMsByPositionId,
        identity
      );
    }
    registerTouchedSerialPosition(
      touchedPositionIdsBySerialIdentity,
      positivePositionIdBySerialIdentity,
      effect.position,
      identity
    );
  }
  applyIndexedIdentityMutations(positionIdsByItemId, itemIndexMutations);
  applyIndexedIdentityMutations(
    positionIdsByWhereaboutsId,
    whereaboutsIndexMutations
  );
  applyIndexedIdentityMutations(
    positionIdsByItemRevisionId,
    revisionIndexMutations
  );
  applyIndexedIdentityMutations(
    positionIdsByPlacementNodeId,
    placementNodeIndexMutations
  );
  for (const [
    identity,
    startedAtEpochMs,
  ] of conservedPositiveLayerStartByDestinationId) {
    const position = positions[identity];
    if (
      position === undefined ||
      !quantityIsPositive(position.measurements.primary.quantity)
    ) {
      // The event still witnessed this conserved route. All incoming stock
      // paid down the signed balance, leaving no current layer to age.
      continue;
    }
    setInventorySparseRecordValue(
      positiveLayerStartedAtEpochMsByPositionId,
      identity,
      startedAtEpochMs
    );
  }
  for (const override of stockEvent.positiveLayerProvenanceOverrides ??
    []) {
    const identity = inventoryStockPositionIdentity(override.position);
    const position = positions[identity];
    // Counts need signed balances from included postings. A full-ledger
    // correction age can refer to a layer outside that observation cut.
    const startedAtEpochMs = replayStockAge === "occurrence-cut"
      ? inventorySparseRecordValue(positiveLayerStartedAtEpochMsByPositionId, identity)
      : override.startedAtEpochMs;
    assertInventoryStockAgeOverride(
      startedAtEpochMs,
      position !== undefined && quantityIsPositive(position.measurements.primary.quantity),
      identity
    );
    if (startedAtEpochMs === undefined) {
      deleteInventorySparseRecordValue(
        positiveLayerStartedAtEpochMsByPositionId,
        identity
      );
      continue;
    }
    setInventorySparseRecordValue(
      positiveLayerStartedAtEpochMsByPositionId,
      identity,
      startedAtEpochMs
    );
  }
  refreshTouchedSerialIndexes({
    positions,
    touchedPositionIdsBySerialIdentity,
    positivePositionIdBySerialIdentity,
  });
  restoreAuthorizedInventoryPlacementEmbodiments({
    placementNodes,
    positivePositionIdBySerialIdentity,
    touchedEmbodiedNodeIds,
    event: normalizedEvent,
    retainedEvents: state.events,
  });
  // Restored parents are active here; carriers depleted by this event have not
  // retired yet, so their selected child debits still use the original admission.
  for (const effect of stockEvent.stockEffects) {
    if (effect.position.placementNodeId !== undefined) {
      assertInventoryStockPlacementAcceptsStock(placementNodes, effect.position.placementNodeId);
    }
  }
  const eventPlacementChanges = normalizedEvent.placementChanges ?? [];
  const placementChanges = countScope === undefined
    ? eventPlacementChanges
    : filterScopedPlacementChanges(normalizedEvent.eventId, eventPlacementChanges, countScope);
  for (const change of placementChanges) {
    const projected = inventorySparseRecordValue(placementNodes, change.nodeId);
    if (
      projected?.retiredByEventId === undefined &&
      projected?.definition.embodiedBy !== undefined
    ) {
      throw new Error(
        `Embodied placement node '${change.nodeId}' must move through its unique stock instance.`
      );
    }
    if (projected?.retiredByEventId !== undefined) {
      throw new Error(`Retired placement node '${change.nodeId}' cannot move.`);
    }
  }
  /** Resolve destination policy from the event-final projected node metadata. */
  const acceptsPlacement = (nodeId: string): boolean => {
    const projected = inventorySparseRecordValue(placementNodes, nodeId);
    return projected?.retiredByEventId === undefined && projected?.definition.acceptsPlacement !== false;
  };
  let placement = applyInventoryPlacementChanges({
    state: state.placement,
    eventId: normalizedEvent.eventId,
    changes: replayStockAge === "occurrence-cut"
      ? placementChangesForOccurrenceCut(state.placement, placementChanges)
      : placementChanges,
    mutatePrivateBatch: ownsPlacement,
    acceptsPlacement,
  });
  placement = reconcileInventoryPlacementEmbodiments({
    previousPlacementNodes: state.placementNodes,
    ...(previousPlacementNodeById === undefined
      ? {}
      : { previousPlacementNodeById }),
    placementNodes,
    placementNodeIdByEmbodiedSerialIdentity,
    positions,
    positionIdsByPlacementNodeId,
    positivePositionIdBySerialIdentity,
    touchedEmbodiedNodeIds,
    placement,
    mutatePrivateBatch: ownsPlacement || placement !== state.placement,
    eventId: normalizedEvent.eventId,
    ...(countScope === undefined ? {} : { countScope }),
  });
  const returning = countScope?.returningPlacementChanges?.get(normalizedEvent.eventId);
  if (returning !== undefined && returning.size > 0) {
    // Restore the active links as one batch so discarded outside transitions cannot create a transient cycle.
    placement = applyInventoryPlacementChanges({
      state: placement, eventId: normalizedEvent.eventId,
      changes: placementChangesForOccurrenceCut(placement, [...returning.values()]),
      mutatePrivateBatch: ownsPlacement || placement !== state.placement, acceptsPlacement,
    });
  }
  for (const definition of placementNodeDefinitions) {
    if (definition.acceptsPlacement !== false) continue;
    const directPositions =
      inventorySparseRecordValue(
        positionIdsByPlacementNodeId,
        definition.nodeId
      ) ?? [];
    const childNodes =
      inventorySparseRecordValue(
        placement.childNodeIdsByParentNodeId,
        definition.nodeId
      ) ?? [];
    if (directPositions.length > 0 || childNodes.length > 0) {
      throw new Error(
        `Placement node '${definition.nodeId}' cannot reject placement while it still has direct contents.`
      );
    }
  }
  const traceability = projectTraceability
    ? applyInventoryTraceabilityChanges({
        state: state.traceability,
        eventId: normalizedEvent.eventId,
        changes: normalizedEvent.traceabilityChanges,
      })
    : state.traceability;
  const touchedWhereaboutsIds = inventoryWhereaboutsIdsTouchedByProjectionEvent(
    state,
    normalizedEvent
  );
  const eventSequencesByWhereaboutsId: Record<string, readonly number[]> =
    mutateProjection
      ? (state.eventSequencesByWhereaboutsId as Record<string, readonly number[]>)
      : touchedWhereaboutsIds.length === 0
        ? (state.eventSequencesByWhereaboutsId as Record<
            string,
            readonly number[]
          >)
        : cloneInventorySparseRecord(state.eventSequencesByWhereaboutsId);
  for (const whereaboutsId of touchedWhereaboutsIds) {
    const earlierSequences =
      inventorySparseRecordValue(
        eventSequencesByWhereaboutsId,
        whereaboutsId
      ) ?? [];
    setInventorySparseRecordValue(
      eventSequencesByWhereaboutsId,
      whereaboutsId,
      [...earlierSequences, normalizedEvent.recordSequence]
    );
  }
  const events: Record<string, InventoryCommittedEvent> = mutateProjection
    ? (state.events as Record<string, InventoryCommittedEvent>)
    : cloneInventorySparseRecord(state.events);
  const eventIdsBySequence: Record<string, string> = mutateProjection
    ? (state.eventIdsBySequence as Record<string, string>)
    : cloneInventorySparseRecord(state.eventIdsBySequence);
  const eventIdByOperationId: Record<string, string> = mutateProjection
    ? (state.eventIdByOperationId as Record<string, string>)
    : cloneInventorySparseRecord(state.eventIdByOperationId);
  setInventorySparseRecordValue(
    events,
    normalizedEvent.eventId,
    normalizedEvent
  );
  setInventorySparseRecordValue(
    eventIdsBySequence,
    String(normalizedEvent.recordSequence),
    normalizedEvent.eventId
  );
  setInventorySparseRecordValue(
    eventIdByOperationId,
    normalizedEvent.operationId,
    normalizedEvent.eventId
  );

  return {
    event: normalizedEvent,
    replayed: false,
    state: {
      positions,
      positionIdsByItemId,
      positionIdsByItemRevisionId,
      positionIdsByPlacementNodeId,
      positionIdsByWhereaboutsId,
      positiveLayerStartedAtEpochMsByPositionId,
      positivePositionIdBySerialIdentity,
      placementNodes,
      placementNodeIdByEmbodiedSerialIdentity,
      placementNodeRootEventIdByNodeId,
      lots,
      lotIdentitiesByItemId,
      lotRootEventIdByIdentity,
      transfers,
      events,
      eventIdsBySequence,
      eventSequencesByWhereaboutsId,
      eventIdByOperationId,
      correctionEventIdByCorrectedEventId,
      placement,
      traceability,
      lastRecordSequence: normalizedEvent.recordSequence,
    },
  };
}

/** Inputs for synchronizing active placement topology with unique embodied stock truth. */
interface ReconcileInventoryPlacementEmbodimentsInput {
  /** Node projection before this event, used to distinguish creation from retirement. */
  readonly previousPlacementNodes: Readonly<
    Record<string, InventoryProjectedPlacementNodeDefinition>
  >;
  /** Pre-event changed rows captured before in-place mutation of the batch workspace. */
  readonly previousPlacementNodeById?: ReadonlyMap<
    string,
    InventoryProjectedPlacementNodeDefinition | undefined
  >;
  /** Private event-final node projection with authorized restorations already active. */
  readonly placementNodes: Record<
    string,
    InventoryProjectedPlacementNodeDefinition
  >;
  /** Historical/current item-scoped serial -> node binding. */
  readonly placementNodeIdByEmbodiedSerialIdentity: Readonly<
    Record<string, string>
  >;
  /** Complete next stock projection. */
  readonly positions: Readonly<Record<string, InventoryStockPosition>>;
  /** Complete next direct-stock index. */
  readonly positionIdsByPlacementNodeId: Readonly<
    Record<string, readonly string[]>
  >;
  /** Complete next positive serial index. */
  readonly positivePositionIdBySerialIdentity: Readonly<Record<string, string>>;
  /** Nodes whose embodiment definition or serial stock changed in this event. */
  readonly touchedEmbodiedNodeIds: ReadonlySet<string>;
  /** Placement topology after explicit standalone-node changes. */
  readonly placement: InventoryPlacementState;
  /** True only when this reducer owns the detached batch/cold-replay placement maps. */
  readonly mutatePrivateBatch: boolean;
  /** Event responsible for any derived parent synchronization or retirement. */
  readonly eventId: string;
  /** Count topology scope when replaying embodied carrier edges inside a scoped count cut. */
  readonly countScope?: InventoryCountProjectionScope;
}

/** Allow revival only when the exact retained repair's serialized retirement is omitted. */
function historicalRepairOmitsEmbodiedRetirement({
  omittedAssertionIds,
  retainedEvents,
  retirementEventId,
  itemId,
  serialId,
}: {
  /** Explicit source assertion identities removed from effective history, if any. */
  readonly omittedAssertionIds: readonly string[] | undefined;
  /** Previously committed envelopes, including the retirement owner. */
  readonly retainedEvents: Readonly<Record<string, InventoryCommittedEvent>>;
  /** Envelope that retired the embodied node. */
  readonly retirementEventId: string;
  /** Item identity of the embodied physical instance. */
  readonly itemId: string;
  /** Serial identity of the embodied physical instance. */
  readonly serialId: string;
}): boolean {
  if (omittedAssertionIds === undefined || omittedAssertionIds.length === 0) {
    return false;
  }
  const retiredBy = inventorySparseRecordValue(retainedEvents, retirementEventId);
  if (retiredBy?.historicalRepair === undefined) return false;
  const omitted = new Set(omittedAssertionIds);
  for (const assertion of retiredBy.historicalRepair.assertions) {
    if (!omitted.has(assertion.assertionId)) continue;
    for (const effect of assertion.event.stockEffects) {
      if (
        effect.position.itemId === itemId &&
        effect.position.serialId === serialId &&
        effect.measurementsDelta.primary.quantity.amountMinor < 0
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Inputs for activating event-final embodiments through their exact retirement authority. */
interface RestoreAuthorizedInventoryPlacementEmbodimentsInput {
  /** Private next node projection, including this event's metadata assertions. */
  readonly placementNodes: Record<string, InventoryProjectedPlacementNodeDefinition>;
  /** Validated positive serial positions after every stock effect in this event. */
  readonly positivePositionIdBySerialIdentity: Readonly<Record<string, string>>;
  /** Only definitions and embodied serials changed by this event. */
  readonly touchedEmbodiedNodeIds: ReadonlySet<string>;
  /** Current committed event carrying exact correction or historical omission authority. */
  readonly event: InventoryCommittedEvent;
  /** Retained events used to authenticate an omitted historical retirement. */
  readonly retainedEvents: Readonly<Record<string, InventoryCommittedEvent>>;
}

/** Activate authorized live embodiments before stock or child placement checks use their parents. */
function restoreAuthorizedInventoryPlacementEmbodiments({
  placementNodes,
  positivePositionIdBySerialIdentity,
  touchedEmbodiedNodeIds,
  event,
  retainedEvents,
}: RestoreAuthorizedInventoryPlacementEmbodimentsInput): void {
  for (const nodeId of touchedEmbodiedNodeIds) {
    let projected = inventorySparseRecordValue(placementNodes, nodeId);
    const embodiment = projected?.definition.embodiedBy;
    if (projected === undefined || projected.retiredByEventId === undefined ||
        embodiment === undefined) continue;
    const serialIdentity = inventorySerialIdentity(
      embodiment.itemId,
      embodiment.serialId
    );
    const positivePositionId = inventorySparseRecordValue(
      positivePositionIdBySerialIdentity,
      serialIdentity
    );
    if (positivePositionId === undefined) continue;
    if (
      event.correction?.correctsEventId !== projected.retiredByEventId &&
      event.correction?.supersedesCorrectionEventId !== projected.retiredByEventId &&
      !historicalRepairOmitsEmbodiedRetirement({
        omittedAssertionIds: event.historicalRepair?.omittedAssertionIds,
        retainedEvents,
        retirementEventId: projected.retiredByEventId,
        itemId: embodiment.itemId,
        serialId: embodiment.serialId,
      })
    ) {
      throw new Error(
        `Retired embodied serial ${serialIdentity} cannot become current stock again without correcting its retirement event.`
      );
    }
    const {
      retiredByEventId: _retiredByEventId,
      ...restoredProjection
    } = projected;
    projected = {
      ...restoredProjection,
      assertedByEventId: event.eventId,
    };
    setInventorySparseRecordValue(placementNodes, nodeId, projected);
  }
}

/** Apply live embodied parent edges together, then retire depleted carriers in child-first order. */
function reconcileInventoryPlacementEmbodiments({
  previousPlacementNodes,
  previousPlacementNodeById,
  placementNodes,
  placementNodeIdByEmbodiedSerialIdentity,
  positions,
  positionIdsByPlacementNodeId,
  positivePositionIdBySerialIdentity,
  touchedEmbodiedNodeIds,
  placement,
  mutatePrivateBatch,
  eventId,
  countScope,
}: ReconcileInventoryPlacementEmbodimentsInput): InventoryPlacementState {
  let nextPlacement = placement;
  // The live-parent batch or first retirement creates the private forest;
  // subsequent retirements within this event reuse that owned state.
  let ownsPlacement = mutatePrivateBatch;
  /** Selected depleted children must leave before their parents are checked for remaining contents. */
  const nodeIds = inventoryPlacementNodesChildrenFirst({
    state: placement,
    nodeIds: [...touchedEmbodiedNodeIds],
  });
  /** All live derived edges share one final-forest validation. */
  const liveParentChanges: InventoryPlacementChange[] = [];
  /** Depleted carriers retain the selected child-before-parent order. */
  const retiringNodes = new Map<string, InventoryProjectedPlacementNodeDefinition>();
  for (const nodeId of nodeIds) {
    const projected = inventorySparseRecordValue(placementNodes, nodeId);
    const embodiment = projected?.definition.embodiedBy;
    if (projected === undefined || embodiment === undefined) continue;
    const serialIdentity = inventorySerialIdentity(
      embodiment.itemId,
      embodiment.serialId
    );
    const boundNodeId = inventorySparseRecordValue(
      placementNodeIdByEmbodiedSerialIdentity,
      serialIdentity
    );
    if (boundNodeId !== nodeId) {
      throw new Error(
        `Embodied serial ${serialIdentity} is not bound to placement node '${nodeId}'.`
      );
    }
    const positivePositionId = inventorySparseRecordValue(
      positivePositionIdBySerialIdentity,
      serialIdentity
    );
    // Authorized restorations were activated before stock and placement admission.
    if (projected.retiredByEventId !== undefined) continue;
    if (positivePositionId === undefined) {
      retiringNodes.set(nodeId, projected);
      continue;
    }
    const position = inventorySparseRecordValue(positions, positivePositionId);
    if (position === undefined) {
      throw new Error(
        `Embodied serial index ${serialIdentity} references missing stock.`
      );
    }
    const currentParentNodeId = inventoryPlacementParentNodeId(
      nextPlacement,
      nodeId
    );
    const rawChange: InventoryPlacementChange = {
      nodeId,
      ...(currentParentNodeId === undefined
        ? {}
        : { fromParentNodeId: currentParentNodeId }),
      ...(position.key.placementNodeId === undefined
        ? {}
        : { toParentNodeId: position.key.placementNodeId }),
    };
    const scopedChanges = countScope === undefined
      ? [rawChange]
      : filterScopedPlacementChanges(eventId, [rawChange], countScope);
    const scopedChange = scopedChanges[0];
    if (scopedChange === undefined || scopedChange.fromParentNodeId === scopedChange.toParentNodeId) {
      continue;
    }
    const desiredParentNodeId = scopedChange.toParentNodeId;
    if (desiredParentNodeId !== undefined) {
      const desiredParent = inventorySparseRecordValue(
        placementNodes,
        desiredParentNodeId
      );
      if (desiredParent?.retiredByEventId !== undefined) {
        throw new Error(
          `Embodied placement node '${nodeId}' cannot move into retired node '${desiredParentNodeId}'.`
        );
      }
    }
    liveParentChanges.push(scopedChange);
  }
  if (liveParentChanges.length > 0) {
    nextPlacement = applyInventoryPlacementChanges({
      state: nextPlacement,
      eventId,
      changes: liveParentChanges,
      mutatePrivateBatch: ownsPlacement,
      acceptsPlacement:
        /** Resolve one derived embodied parent against current active node policy. */
        (parentNodeId) => {
        const parent = inventorySparseRecordValue(
          placementNodes,
          parentNodeId
        );
        return (
          parent?.retiredByEventId === undefined &&
          parent?.definition.acceptsPlacement !== false
        );
      },
    });
    ownsPlacement = true;
  }
  for (const [nodeId, projected] of retiringNodes) {
    const previous =
      previousPlacementNodeById?.has(nodeId) === true
        ? previousPlacementNodeById.get(nodeId)
        : inventorySparseRecordValue(previousPlacementNodes, nodeId);
    if (
      previous === undefined ||
      previous.definition.embodiedBy === undefined ||
      previous.retiredByEventId !== undefined
    ) {
      throw new Error(
        `Placement node '${nodeId}' cannot be embodied without one live serialized resource.`
      );
    }
    if (inventoryPlacementHasContents(nextPlacement, positionIdsByPlacementNodeId, nodeId)) {
      throw new Error(
        `Embodied placement node '${nodeId}' must be empty before its unique resource can leave or become generic.`
      );
    }
    const currentParentNodeId = inventoryPlacementParentNodeId(
      nextPlacement,
      nodeId
    );
    if (currentParentNodeId !== undefined) {
      const retireChange: InventoryPlacementChange = {
        nodeId,
        fromParentNodeId: currentParentNodeId,
      };
      const scopedRetire = countScope === undefined
        ? [retireChange]
        : filterScopedPlacementChanges(eventId, [retireChange], countScope);
      if (scopedRetire.length > 0) {
        nextPlacement = applyInventoryPlacementChanges({
          state: nextPlacement,
          eventId,
          changes: scopedRetire,
          mutatePrivateBatch: ownsPlacement,
          acceptsPlacement:
            /** Removing an edge while retiring a node never adds a new parent. */
            () => true,
        });
        ownsPlacement = true;
      }
    }
    setInventorySparseRecordValue(placementNodes, nodeId, {
      ...projected,
      retiredByEventId: eventId,
    });
  }
  return nextPlacement;
}

/** Identify only metadata-owner events whose definitions can survive into a root correction. */
function inventoryCorrectionMetadataSources(
  state: InventoryProjectionState,
  event: InventoryCommittedEvent
): readonly InventoryCommittedEvent[] {
  const correction = event.correction;
  if (correction === undefined) return [];
  const root = inventorySparseRecordValue(state.events, correction.correctsEventId);
  if (root === undefined || root.kind === InventoryEventKind.Correction) {
    throw new Error("Metadata correction lost its retained root event.");
  }
  const supersededId = correction.supersedesCorrectionEventId;
  if (supersededId === undefined) return [root];
  const superseded = inventorySparseRecordValue(state.events, supersededId);
  if (
    superseded === undefined ||
    superseded.correction?.correctsEventId !== correction.correctsEventId
  ) {
    throw new Error("Metadata correction lost its superseded root assertion.");
  }
  return [root, superseded];
}

/** Resolve the exact retained root for cohort membership before applying a correction. */
function inventoryWhereaboutsIdsTouchedByProjectionEvent(
  state: InventoryProjectionState,
  event: InventoryCommittedEvent
): readonly string[] {
  const rootId = event.correction?.correctsEventId;
  if (rootId === undefined) return inventoryEventWhereaboutsMembership(event);
  const root = inventorySparseRecordValue(state.events, rootId);
  if (root === undefined) throw new Error("Whereabouts correction references missing event '" + rootId + "'.");
  return inventoryEventWhereaboutsMembership(event, root);
}

/** Stable current placement-node comparison including policy, identifiers, and metadata. */
function inventoryPlacementNodeDefinitionFingerprint(
  definition: InventoryPlacementNodeDefinition
): string {
  return JSON.stringify([
    definition.nodeId,
    definition.category ?? null,
    definition.acceptsPlacement ?? null,
    definition.embodiedBy?.itemId ?? null,
    definition.embodiedBy?.serialId ?? null,
    inventoryMetadataFingerprint(definition.identifiers),
    definition.openedAtEpochMs ?? null,
    definition.useByEpochMs ?? null,
    inventoryMetadataFingerprint(definition.metadata),
  ]);
}


/** Inputs for the shared immutable lot-assertion owner. */
export interface ApplyInventoryLotDefinitionAssertionInput {
  /** Validated maker/batch definition carried by the event. */
  readonly definition: InventoryLotDefinition;
  /** Immutable event making this assertion. */
  readonly eventId: string;
  /** Current retained definition, absent after an authorized removal. */
  readonly current?: InventoryProjectedLotDefinition;
  /** Original metadata owner, retained even when the current definition is removed. */
  readonly retainedRootEventId?: string;
  /** Retained root explicitly being corrected; ordinary receipts omit it. */
  readonly correctedRootEventId?: string;
}

/** Apply the same lot ownership and equality rules for canonical and indexed publication. */
export function applyInventoryLotDefinitionAssertion({
  definition, eventId, current, retainedRootEventId, correctedRootEventId,
}: ApplyInventoryLotDefinitionAssertionInput): InventoryProjectedLotDefinition {
  const identity = inventoryLotIdentity(definition.itemId, definition.lotId);
  if (retainedRootEventId === undefined) {
    return { definition, rootEventId: correctedRootEventId ?? eventId, assertedByEventId: eventId };
  }
  const sameDefinition = current !== undefined &&
    inventoryLotDefinitionFingerprint(current.definition) === inventoryLotDefinitionFingerprint(definition);
  if (correctedRootEventId === undefined) {
    if (current === undefined) {
      throw new Error(`Inventory lot ${identity} was removed by correction; correct its retained root to restore it.`);
    }
    if (!sameDefinition) {
      throw new Error(`Inventory lot ${identity} already has different metadata; correct retained root '${retainedRootEventId}'.`);
    }
    return current;
  }
  if (retainedRootEventId !== correctedRootEventId) {
    if (current === undefined || !sameDefinition) {
      throw new Error(`Inventory lot ${identity} belongs to retained root '${retainedRootEventId}', not '${correctedRootEventId}'.`);
    }
    return current;
  }
  return { definition, rootEventId: retainedRootEventId, assertedByEventId: eventId };
}

/** Stable current-lot comparison including JSON-safe metadata. */
function inventoryLotDefinitionFingerprint(
  definition: InventoryLotDefinition
): string {
  return JSON.stringify([
    definition.itemId,
    definition.lotId,
    definition.manufacturedAtEpochMs ?? null,
    definition.expiresAtEpochMs ?? null,
    inventoryMetadataFingerprint(definition.metadata),
  ]);
}

/** Apply a retained destination relative to the topology reconstructed at observation. */
function placementChangesForOccurrenceCut(
  state: InventoryPlacementState,
  changes: readonly InventoryPlacementChange[]
): readonly InventoryPlacementChange[] {
  if (changes.length === 0) return changes;
  const replayChanges: InventoryPlacementChange[] = [];
  for (const { nodeId, toParentNodeId } of changes) {
    // The earlier parent recorded at publication can come from an omitted event.
    const fromParentNodeId = inventoryPlacementParentNodeId(state, nodeId);
    if (fromParentNodeId === toParentNodeId) continue;
    replayChanges.push({
      nodeId,
      ...(fromParentNodeId === undefined ? {} : { fromParentNodeId }),
      ...(toParentNodeId === undefined ? {} : { toParentNodeId }),
    });
  }
  return replayChanges;
}

/** Keep only stock effects and corresponding age evidence used by a count cut. */
function countScopedStockEvent(
  event: InventoryCommittedEvent,
  { includesPosition }: InventoryCountProjectionScope
): InventoryCommittedEvent {
  const { positiveLayerProvenanceTransfers, positiveLayerProvenanceOverrides, recordSequence } = event;
  return {
    ...event,
    stockEffects: event.stockEffects.filter(
      /** Limit stock effects to the item's balances and any needed embodiment stock. */
      ({ position }) => includesPosition(position, recordSequence)
    ),
    ...(positiveLayerProvenanceTransfers === undefined ? {} : {
      positiveLayerProvenanceTransfers: positiveLayerProvenanceTransfers.filter(
        /** A retained arrival needs its source layer, while an isolated debit does not need its destination. */
        ({ to }) => includesPosition(to, recordSequence)
      ),
    }),
    ...(positiveLayerProvenanceOverrides === undefined ? {} : {
      positiveLayerProvenanceOverrides: positiveLayerProvenanceOverrides.filter(
        /** Apply FIFO overrides only to positions retained in the cut. */
        ({ position }) => includesPosition(position, recordSequence)
      ),
    }),
  };
}

/** Build the canonical key identifying an (eventId, nodeId) transition inside a scoped placement cut. */
function placementScopedEdgeKey(eventId: string, nodeId: string): string {
  return JSON.stringify([eventId, nodeId]);
}

/** Filter and rewrite leaving placement changes inside a count cut so former subtrees detach cleanly. */
function filterScopedPlacementChanges(
  eventId: string,
  changes: readonly InventoryPlacementChange[],
  countScope: InventoryCountProjectionScope
): readonly InventoryPlacementChange[] {
  const retainedEdges = countScope.retainedPlacementEdgeKeys;
  const detachedKeys = countScope.detachedPlacementEdgeKeys;
  const checkDetached = detachedKeys !== undefined && detachedKeys.size > 0;
  const result: InventoryPlacementChange[] = [];
  for (const change of changes) {
    if (!countScope.placementNodeIds.has(change.nodeId)) continue;
    if (countScope.placementEventIds !== undefined && !countScope.placementEventIds.has(eventId)) {
      continue;
    }
    const edgeKey = retainedEdges !== undefined || checkDetached
      ? placementScopedEdgeKey(eventId, change.nodeId)
      : undefined;
    if (retainedEdges !== undefined && !retainedEdges.has(edgeKey!)) continue;
    if (checkDetached && detachedKeys.has(edgeKey!)) {
      const { toParentNodeId: _outsideParent, ...detached } = change;
      result.push(detached);
      continue;
    }
    result.push(change);
  }
  return result;
}

/** Retain entire routes for serials that can affect the selected positions or their ancestry. */
function prepareCountProjectionScope(
  input: ProjectInventoryEventsInput & {
    /** Internal selector dependency passed only by count reconciliation. */
    readonly [replayCountScope]?: InventoryStockSelector;
  },
  events: readonly InventoryCommittedEvent[]
): InventoryCountProjectionScope | undefined {
  const selector = input[replayCountScope];
  if (selector === undefined) return undefined;
  const { withinPlacementNodeIds, ...directSelector } = selector;
  const placement = withinPlacementNodeIds === undefined
    ? undefined : countPlacementDependencies(events, withinPlacementNodeIds);
  /** Exact subtree membership after the retained topology and carrier history have replayed. */
  const observedNodes = placement === undefined ? undefined : countObservedPlacementNodes(input, events, placement);
  /** Match the direct stock filters and placement membership at observation. */
  const matchesObservedPosition = (position: InventoryStockPositionKey): boolean =>
    inventoryStockPositionMatchesNormalizedSelector(position, directSelector) &&
    (observedNodes === undefined || (position.placementNodeId !== undefined && observedNodes.has(position.placementNodeId)));
  const serials = new Set<string>();
  for (const event of events) {
    for (const { position } of event.stockEffects) {
      if (position.serialId === undefined || !matchesObservedPosition(position)) continue;
      serials.add(inventorySerialIdentity(position.itemId, position.serialId));
    }
  }
  /** Preserve all positions of each selected serial so incoming and outgoing stock remain paired. */
  const includesObservedPosition = (position: InventoryStockPositionKey, sequence: number): boolean => {
    if (position.serialId === undefined) return matchesObservedPosition(position);
    const identity = inventorySerialIdentity(position.itemId, position.serialId);
    return serials.has(identity) || sequence <= (placement?.embodiedSerialThrough.get(identity) ?? 0);
  };
  return {
    placementNodeIds: placement?.nodeIds ?? new Set(),
    ...(placement === undefined
      ? {}
      : {
          placementEventIds: placement.placementEventIds,
          retainedPlacementEdgeKeys: placement.retainedPlacementEdgeKeys,
          detachedPlacementEdgeKeys: placement.detachedPlacementEdgeKeys,
          returningPlacementChanges: placement.returningPlacementChanges,
        }),
    ...countStockDependencies(events, includesObservedPosition),
  };
}

/** Derive subtree membership through the shared reducer using its placement and carrier inputs. */
function countObservedPlacementNodes(
  { catalog, deficitPolicy }: ProjectInventoryEventsInput,
  events: readonly InventoryCommittedEvent[],
  placement: InventoryCountPlacementDependencies
): ReadonlySet<string> {
  /** A carrier's stock position supplies the parent of its embodied node. */
  const includesCarrier = (position: InventoryStockPositionKey, sequence: number): boolean =>
    position.serialId !== undefined &&
    sequence <= (placement.embodiedSerialThrough.get(inventorySerialIdentity(position.itemId, position.serialId)) ?? 0);
  /** A standalone topology needs only placement and correction facts. */
  const hasCarriers = placement.embodiedSerialThrough.size !== 0;
  const scope: InventoryCountProjectionScope = {
    placementNodeIds: placement.nodeIds,
    placementEventIds: placement.placementEventIds,
    retainedPlacementEdgeKeys: placement.retainedPlacementEdgeKeys,
    detachedPlacementEdgeKeys: placement.detachedPlacementEdgeKeys,
    returningPlacementChanges: placement.returningPlacementChanges,
    ...(hasCarriers ? countStockDependencies(events, includesCarrier) :
      { transferIds: new Set<string>(), includesPosition: includesCarrier }),
  };
  const retained = countPlacementReplayEvents(events, scope, hasCarriers);
  const replayScope: InventoryCountProjectionScope = {
    ...scope,
    topologyOnly: true,
    /** Funding bounds use the original cut sequence, even after the prepass compacts it. */
    includesPosition: (position, sequence) => scope.includesPosition(position, retained[sequence - 1]!.recordSequence),
  };
  let state = emptyInventoryProjectionState();
  for (const [index, fact] of retained.entries()) {
    // The retained facts form a contiguous private reducer input.
    const event = { ...fact, recordSequence: index + 1 };
    state = applyInventoryCommittedEventInternal(
      { catalog, state, event, deficitPolicy }, true, false, true, "occurrence-cut", replayScope
    ).state;
  }
  /** Seed one worklist with all roots and traverse children once with a shared observed set. */
  const observed = new Set<string>();
  const pending: string[] = [];
  for (const root of placement.roots) {
    assertInventoryIdentity(root, "placement rootNodeId");
    if (observed.has(root)) continue;
    observed.add(root);
    pending.push(root);
  }
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    const children =
      inventorySparseRecordValue(
        state.placement.childNodeIdsByParentNodeId,
        current
      ) ?? [];
    for (const child of children) {
      if (child === undefined || observed.has(child)) continue;
      observed.add(child);
      pending.push(child);
    }
  }
  return observed;
}

/** Select the placement and carrier facts with the correction evidence they need. */
function countPlacementReplayEvents(
  events: readonly InventoryCommittedEvent[],
  { placementNodeIds, placementEventIds, transferIds, includesPosition }: InventoryCountProjectionScope,
  hasCarriers: boolean,
): readonly InventoryCommittedEvent[] {
  /** Selected placement, carrier and correction event identities. */
  const retainedIds = new Set<string>();
  for (const event of events) {
    const correction = event.correction;
    // A correction can remove a definition without carrying any replacement placement fields.
    const correctsRetainedPlacement = correction !== undefined && (retainedIds.has(correction.correctsEventId) ||
      (correction.supersedesCorrectionEventId !== undefined && retainedIds.has(correction.supersedesCorrectionEventId)));
    const transferId = event.transferLifecycle?.transferId;
    if (correctsRetainedPlacement || (transferId !== undefined && transferIds.has(transferId)) ||
        (placementEventIds !== undefined && placementEventIds.has(event.eventId)) ||
        (placementEventIds === undefined && event.placementChanges?.some(
          /** Keep changes to the historical topology component. */
          ({ nodeId }) => placementNodeIds.has(nodeId)
        )) ||
        event.placementNodeDefinitions?.some(
          /** Keep definitions used by placement and embodiment checks. */
          ({ nodeId }) => placementNodeIds.has(nodeId)
        ) ||
        (hasCarriers && event.stockEffects.some(
          /** Keep stock effects supplying a carrier or its structured movement. */
          ({ position }) => includesPosition(position, event.recordSequence)
        ))) {
      retainedIds.add(event.eventId);
    }
  }
  const retained: InventoryCommittedEvent[] = [];
  // A correction's root and predecessor occur earlier in the retained cut.
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (!retainedIds.has(event.eventId)) continue;
    retained.push(event);
    const correction = event.correction;
    if (correction === undefined) continue;
    retainedIds.add(correction.correctsEventId);
    if (correction.supersedesCorrectionEventId !== undefined) retainedIds.add(correction.supersedesCorrectionEventId);
  }
  return retained.reverse();
}

/** Follow exact rows through transfer stages and follow serialized rows along their entire route. */
function countTransferPositionIdentity(position: InventoryStockPositionKey): string {
  return position.serialId === undefined
    ? inventoryStockPositionIdentity(position)
    : inventorySerialIdentity(position.itemId, position.serialId);
}

/** One recorded route that can supply a counted position. */
type InventoryCountStockRoute =
  | {
    /** Sequence at which the destination needs the source balance. */
    readonly sequence: number;
    /** Ordinary movement's source position or serial. */
    readonly source: string;
  }
  | {
    /** Sequence at which the structured lifecycle touches a needed position. */
    readonly sequence: number;
    /** Structured lifecycle to replay as a complete unit. */
    readonly transferId: string;
  };

/** Keep supplying rows through the use that needs them and preserve complete structured transfers. */
function countStockDependencies(
  events: readonly InventoryCommittedEvent[],
  matchesPosition: InventoryCountProjectionScope["includesPosition"]
): Pick<InventoryCountProjectionScope, "transferIds" | "includesPosition"> {
  const transferIds = new Set<string>();
  if (!events.some(
    /** A count without stock routes has no additional funding dependencies. */
    (event) => event.transferLifecycle !== undefined || (event.positiveLayerProvenanceTransfers?.length ?? 0) > 0
  )) return { transferIds, includesPosition: matchesPosition };
  /** Last stage that needs each stock row in a structured lifecycle. */
  const positionsByTransfer = new Map<string, Map<string, number>>();
  /** Incoming dependencies per row, in increasing cut sequence. */
  const routesByDestination = new Map<string, InventoryCountStockRoute[]>();
  /** Latest sequence at which a needed stock row still contributes. */
  const neededThrough = new Map<string, number>();
  /** Visit a row again only when a longer required prefix exposes another route. */
  const pending = new Set<string>();
  /** Extend the part of a row's history that can contribute to the count. */
  function need(identity: string, through: number): void {
    if (through <= (neededThrough.get(identity) ?? 0)) return;
    neededThrough.set(identity, through);
    pending.add(identity);
  }
  /** Record each incoming dependency once where it can be traversed in sequence. */
  function addRoute(destination: string, route: InventoryCountStockRoute): void {
    const routes = routesByDestination.get(destination);
    if (routes === undefined) routesByDestination.set(destination, [route]);
    else routes.push(route);
  }
  for (const event of events) {
    const sequence = event.recordSequence;
    const transferId = event.transferLifecycle?.transferId;
    if (transferId === undefined) {
      for (const { from, to } of event.positiveLayerProvenanceTransfers ?? []) {
        addRoute(countTransferPositionIdentity(to), { sequence, source: countTransferPositionIdentity(from) });
      }
    }
    for (const { position } of event.stockEffects) {
      const identity = countTransferPositionIdentity(position);
      if (matchesPosition(position, sequence)) need(identity, sequence);
      if (transferId !== undefined) {
        const positions = positionsByTransfer.get(transferId) ?? new Map<string, number>();
        positions.set(identity, sequence);
        positionsByTransfer.set(transferId, positions);
        addRoute(identity, { sequence, transferId });
      }
    }
  }
  /** Each incoming route is examined at most once below its row's advancing bound. */
  const nextRouteByPosition = new Map<string, number>();
  for (const identity of pending) {
    pending.delete(identity);
    const routes = routesByDestination.get(identity);
    if (routes === undefined) continue;
    let index = nextRouteByPosition.get(identity) ?? 0;
    const through = neededThrough.get(identity)!;
    for (; index < routes.length; index += 1) {
      const route = routes[index]!;
      if (route.sequence > through) break;
      if ("source" in route) {
        need(route.source, route.sequence);
      } else if (!transferIds.has(route.transferId)) {
        // Keep the whole lifecycle and fund each line through its last retained stock effect.
        transferIds.add(route.transferId);
        for (const [position, lastStage] of positionsByTransfer.get(route.transferId) ?? []) need(position, lastStage);
      }
    }
    nextRouteByPosition.set(identity, index);
  }
  return {
    transferIds,
    /** Retain the counted row or the prefix required by a downstream movement. */
    includesPosition: (position, sequence) => matchesPosition(position, sequence) ||
      (neededThrough.size !== 0 && sequence <= (neededThrough.get(countTransferPositionIdentity(position)) ?? 0)),
  };
}

/** Nodes and embodied stock needed to evaluate the ancestry of a count. */
interface InventoryCountPlacementDependencies {
  /** Subtree roots named by the count selector. */
  readonly roots: readonly string[];
  /** Nodes connected to a selected root by time-relevant retained placement evidence. */
  readonly nodeIds: ReadonlySet<string>;
  /** Placement-changing events that affect membership or ancestry in the counted subtrees. */
  readonly placementEventIds: ReadonlySet<string>;
  /** Exact (eventId, nodeId) transitions authorized inside the counted placement subgraph. */
  readonly retainedPlacementEdgeKeys: ReadonlySet<string>;
  /** Event/node pairs leaving the tracked subgraph that must replay as unplacements. */
  readonly detachedPlacementEdgeKeys: ReadonlySet<string>;
  /** Descendant links restored together when their parent enters the counted subgraph. */
  readonly returningPlacementChanges: ReadonlyMap<string, ReadonlyMap<string, InventoryPlacementChange>>;
  /** Last cut sequence needing each serial for a retained definition or movement. */
  readonly embodiedSerialThrough: ReadonlyMap<string, number>;
}

/** Working primary balance and current placement of one embodied serial position. */
interface InventoryEmbodiedPositionBalance {
  /** Direct parent placement node, or undefined when in-transit, detached, or missing. */
  readonly placementNodeId: string | undefined;
  /** Exact working primary digits across applied stock effects. */
  readonly primary: ExactQuantityDigits;
}

/** Find possible dependencies in cut order so former descendants and former ancestors cannot pull outside cycles. */
function countPlacementDependencies(
  events: readonly InventoryCommittedEvent[],
  roots: readonly string[]
): InventoryCountPlacementDependencies {
  /** Serials that become embodied by some placement node at some point in the cut. */
  const futureEmbodiedSerials = new Set<string>();
  for (const event of events) {
    for (const { embodiedBy } of event.placementNodeDefinitions ?? []) {
      if (embodiedBy === undefined) continue;
      futureEmbodiedSerials.add(inventorySerialIdentity(embodiedBy.itemId, embodiedBy.serialId));
    }
  }
  /** Active embodied node identities keyed by serial only after their definition event replays. */
  const nodesBySerial = new Map<string, Set<string>>();
  /** Current serial binding per node identity so updates never leak stale carrier bindings. */
  const serialByNodeId = new Map<string, string>();
  /** Last retained topology or definition fact needing each current carrier binding. */
  const bindingRequiredThroughByNode = new Map<string, number>();
  /** Earlier carrier bindings needed only through the correction that removes them. */
  const releasedBindingsByNode = new Map<string, Map<string, number>>();
  /** The first defining root remains the owner even when a correction omits the node. */
  const definitionRootByNodeId = new Map<string, string>();
  /** Nodes an owning metadata event bound to a serial, for later omission corrections. */
  const embodiedNodesByEventId = new Map<string, readonly string[]>();
  /** Counted roots remain fixed while membership changes at successive history cuts. */
  const rootsSet = new Set(roots);
  /** Nodes needed at any retained cut, including nodes no longer under a root. */
  const nodeIds = new Set(roots);
  /** Events containing at least one placement transition needed by the scoped replay. */
  const placementEventIds = new Set<string>();
  /** Event/node pairs whose placement transitions must survive the history projection. */
  const retainedPlacementEdgeKeys = new Set<string>();
  /** Retained departures represented as detachments without importing outside subtrees. */
  const detachedPlacementEdgeKeys = new Set<string>();
  /** Entry facts restore outside descendant and ancestor links at that exact cut. */
  const returningPlacementChanges = new Map<string, Map<string, InventoryPlacementChange>>();
  /** Nodes currently attached to a retained parent inside the scoped subgraph. */
  const retainedAttachedNodes = new Set<string>();
  /** Subtrees whose current child links are all already represented in the retained graph. */
  const retainedDescendantSubtrees = new Set<string>();
  /** Lightweight parent pointers in cut order so moves out of roots stop pulling later outside moves. */
  const parentByNode = new Map<string, string>();
  /** Child links at the current cut, used to invalidate only the moved subtree's cached paths. */
  const childrenByParent = new Map<string, Set<string>>();
  /** Root membership of previously examined parent chains. */
  const rootMembershipByNode = new Map<string, boolean>();
  /** Active paths already retained all the way to an ancestor without a parent. */
  const retainedAncestorPaths = new Set<string>();
  /** Per-serial position primary balances so embodied moves derive from the whole-event ending position. */
  const serialBalances = new Map<string, Map<string, InventoryEmbodiedPositionBalance>>();

  /** True when a node currently resides inside any counted root subtree. */
  function isUnderRoot(nodeId: string): boolean {
    const seen = new Set<string>();
    let current: string | undefined = nodeId;
    let underRoot = false;
    while (current !== undefined && !seen.has(current)) {
      if (rootsSet.has(current)) {
        underRoot = true;
        break;
      }
      const cached = rootMembershipByNode.get(current);
      if (cached !== undefined) {
        underRoot = cached;
        break;
      }
      seen.add(current);
      current = parentByNode.get(current);
    }
    for (const node of seen) rootMembershipByNode.set(node, underRoot);
    return underRoot;
  }

  /** Number of selected roots whose current upward paths include each node. */
  const liveRootUses = new Map<string, number>();
  for (const root of rootsSet) liveRootUses.set(root, 1);

  /** List each ancestor once, or report when the suffix loops through the moving node. */
  function rootAncestorSuffix(parentId: string | undefined, movedNodeId?: string): Set<string> | undefined {
    const suffix = new Set<string>();
    for (let nodeId = parentId; nodeId !== undefined && !suffix.has(nodeId); nodeId = parentByNode.get(nodeId)) {
      if (nodeId === movedNodeId) return undefined;
      suffix.add(nodeId);
    }
    return suffix;
  }

  /** Adjust just the shared suffixes of the selected roots that follow this edge. */
  function updateLiveRootUses(
    nodeId: string, previousParent: string | undefined, nextParent: string | undefined, uses: number,
  ): void {
    const previous = rootAncestorSuffix(previousParent, nodeId);
    const next = rootAncestorSuffix(nextParent, nodeId);
    if (previous === undefined || next === undefined) {
      // A relevant cyclic path can enter from several points during historical replay.
      // Recount those paths exactly and leave retained-edge cycle validation to the projector.
      liveRootUses.clear();
      for (const root of rootsSet) {
        for (const ancestor of rootAncestorSuffix(root)!) {
          liveRootUses.set(ancestor, (liveRootUses.get(ancestor) ?? 0) + 1);
        }
      }
      return;
    }
    for (const ancestor of previous) {
      if (next.has(ancestor)) continue;
      const remaining = liveRootUses.get(ancestor)! - uses;
      if (remaining === 0) liveRootUses.delete(ancestor);
      else liveRootUses.set(ancestor, remaining);
    }
    for (const ancestor of next) {
      if (!previous.has(ancestor)) liveRootUses.set(ancestor, (liveRootUses.get(ancestor) ?? 0) + uses);
    }
  }

  /** Bound carrier replay to the fact that actually needs its placement. */
  function needCurrentBinding(nodeId: string, sequence: number): void {
    if (serialByNodeId.has(nodeId)) bindingRequiredThroughByNode.set(nodeId, sequence);
  }

  /** Bring an outside link into the retained graph at the event that needs it. */
  function restorePlacementLink(eventId: string, nodeId: string, parentId: string, sequence: number): void {
    needCurrentBinding(nodeId, sequence);
    if (retainedAttachedNodes.has(nodeId)) return;
    let returning = returningPlacementChanges.get(eventId);
    if (returning === undefined) returningPlacementChanges.set(eventId, returning = new Map());
    returning.set(nodeId, { nodeId, toParentNodeId: parentId });
    retainedAttachedNodes.add(nodeId);
  }

  /** Restore missing outside child links at entry, reusing subtrees whose internal links remain retained. */
  function retainDescendants(eventId: string, startNodeId: string, sequence: number): void {
    const pending = [startNodeId];
    const seen = new Set<string>([startNodeId]);
    for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
      nodeIds.add(current);
      needCurrentBinding(current, sequence);
      if (retainedDescendantSubtrees.has(current)) continue;
      retainedDescendantSubtrees.add(current);
      for (const childId of childrenByParent.get(current) ?? []) {
        if (seen.has(childId)) continue;
        restorePlacementLink(eventId, childId, current, sequence);
        seen.add(childId);
        pending.push(childId);
      }
    }
  }

  /** Restore the active upward chain without replaying transitions that happened outside the scope. */
  function retainAncestors(eventId: string, startNodeId: string, sequence: number): void {
    let current: string | undefined = startNodeId;
    while (current !== undefined && !retainedAncestorPaths.has(current)) {
      retainedAncestorPaths.add(current);
      nodeIds.add(current);
      needCurrentBinding(current, sequence);
      const parent = parentByNode.get(current);
      if (parent !== undefined) restorePlacementLink(eventId, current, parent, sequence);
      current = parent;
    }
  }

  /** Process one topological edge change (explicit or embodied serial stock move) in cut order. */
  function applyEdge(eventId: string, nodeId: string, toParentNodeId: string | undefined, sequence: number): void {
    const wasUnderRoot = isUnderRoot(nodeId);
    const toUnderRoot = toParentNodeId !== undefined && isUnderRoot(toParentNodeId);
    const rootUses = liveRootUses.get(nodeId);
    const touchesAncestor = rootUses !== undefined;
    if (wasUnderRoot || toUnderRoot || touchesAncestor || retainedAttachedNodes.has(nodeId)) {
      const edgeKey = placementScopedEdgeKey(eventId, nodeId);
      placementEventIds.add(eventId);
      retainedPlacementEdgeKeys.add(edgeKey);
      nodeIds.add(nodeId);
      needCurrentBinding(nodeId, sequence);
      // A direct change later in the event supersedes a link pulled by an earlier entry in that event.
      returningPlacementChanges.get(eventId)?.delete(nodeId);
      if (!wasUnderRoot && toUnderRoot) retainDescendants(eventId, nodeId, sequence);
      if (toParentNodeId !== undefined && (toUnderRoot || touchesAncestor)) {
        retainAncestors(eventId, toParentNodeId, sequence);
        retainedAttachedNodes.add(nodeId);
      } else {
        // Leaving a retained parent for outside/unplaced detaches in the scoped graph without linking outside subtrees.
        if (toParentNodeId !== undefined) {
          detachedPlacementEdgeKeys.add(edgeKey);
        }
        retainedAttachedNodes.delete(nodeId);
      }
    }
    const previousParent = parentByNode.get(nodeId);
    const membershipChanged = wasUnderRoot !== (rootsSet.has(nodeId) || toUnderRoot);
    // A cached ancestor path includes its parents; an uncached branch has no dependants to invalidate.
    // Membership stays valid for moves within the same scope, including wholly outside subtrees.
    if (previousParent !== toParentNodeId && (membershipChanged || retainedAncestorPaths.has(nodeId))) {
      const pending = [nodeId];
      /** Stop cycles in historical cuts while retaining every disjoint cached path. */
      const invalidated = new Set<string>();
      for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
        if (invalidated.has(current)) continue;
        invalidated.add(current);
        const pathChanged = retainedAncestorPaths.delete(current);
        const membershipInvalidated = membershipChanged && rootMembershipByNode.delete(current);
        if (!pathChanged && !membershipInvalidated) continue;
        for (const child of childrenByParent.get(current) ?? []) pending.push(child);
      }
    }
    if (previousParent !== undefined) {
      childrenByParent.get(previousParent)?.delete(nodeId);
    }
    if (toParentNodeId === undefined) {
      parentByNode.delete(nodeId);
    } else {
      parentByNode.set(nodeId, toParentNodeId);
      const children = childrenByParent.get(toParentNodeId) ?? new Set<string>();
      children.add(nodeId);
      childrenByParent.set(toParentNodeId, children);
    }
    // A complete parent needs both the incoming child edge and all of that child's internal links.
    // An intact returning subtree retains both; stop once an ancestor is already incomplete.
    if (toParentNodeId !== undefined &&
        (!retainedAttachedNodes.has(nodeId) || !retainedDescendantSubtrees.has(nodeId))) {
      let ancestor: string | undefined = toParentNodeId;
      while (ancestor !== undefined && retainedDescendantSubtrees.delete(ancestor)) {
        ancestor = parentByNode.get(ancestor);
      }
    }
    if (rootUses !== undefined && previousParent !== toParentNodeId) {
      updateLiveRootUses(nodeId, previousParent, toParentNodeId, rootUses);
    }
  }

  /** Resolve the post-event live parent placement from the one positive position of an embodied serial. */
  function desiredEmbodiedParent(serialId: string): string | undefined {
    const positions = serialBalances.get(serialId);
    if (positions === undefined) return undefined;
    for (const entry of positions.values()) {
      if (entry.primary.minor > 0n) return entry.placementNodeId;
    }
    return undefined;
  }

  /** End one carrier binding and preserve the prefix that validates the previous definition. */
  function releaseBinding(nodeId: string, serialId: string, through: number): void {
    nodesBySerial.get(serialId)?.delete(nodeId);
    serialByNodeId.delete(nodeId);
    bindingRequiredThroughByNode.delete(nodeId);
    const previous = releasedBindingsByNode.get(nodeId);
    if (previous === undefined) releasedBindingsByNode.set(nodeId, new Map([[serialId, through]]));
    else previous.set(serialId, through);
  }

  for (const event of events) {
    for (const { nodeId, toParentNodeId } of event.placementChanges ?? []) {
      applyEdge(event.eventId, nodeId, toParentNodeId, event.recordSequence);
    }
    if (futureEmbodiedSerials.size > 0) {
      const touchedSerials = new Set<string>();
      const definitions = event.placementNodeDefinitions ?? [];
      const correction = event.correction;
      if (correction !== undefined) {
        /** Every explicit replacement keeps its binding until the ordered definition pass. */
        const replacementNodeIds = new Set<string>();
        for (const { nodeId } of definitions) replacementNodeIds.add(nodeId);
        const prior = correction.supersedesCorrectionEventId ?? correction.correctsEventId;
        for (const nodeId of embodiedNodesByEventId.get(prior) ?? []) {
          const previousSerial = serialByNodeId.get(nodeId);
          // Explicit replacements update their binding in the ordered pass below.
          if (previousSerial === undefined || replacementNodeIds.has(nodeId)) continue;
          releaseBinding(nodeId, previousSerial, event.recordSequence);
        }
      }
      /** Only definitions that bind a serial can need an implicit release later. */
      const embodiedNodeIds: string[] = [];
      for (const definition of definitions) {
        const previousSerial = serialByNodeId.get(definition.nodeId);
        const owningRoot = definitionRootByNodeId.get(definition.nodeId);
        const assertedRoot = correction?.correctsEventId ?? event.eventId;
        if (owningRoot === undefined) {
          definitionRootByNodeId.set(definition.nodeId, assertedRoot);
        } else if (owningRoot !== assertedRoot) {
          // An equal definition from another root can reconcile the active binding but cannot replace it.
          // Equal metadata has no new placement requirement; an actual derived edge below still extends its prefix.
          if (previousSerial !== undefined) touchedSerials.add(previousSerial);
          continue;
        }
        if (definition.embodiedBy === undefined) {
          // Generic definitions leave subsequent serial movements independent of this node.
          if (previousSerial !== undefined) {
            releaseBinding(definition.nodeId, previousSerial, event.recordSequence);
          }
          continue;
        }
        const serialId = inventorySerialIdentity(
          definition.embodiedBy.itemId,
          definition.embodiedBy.serialId
        );
        if (previousSerial !== undefined && previousSerial !== serialId) {
          releaseBinding(definition.nodeId, previousSerial, event.recordSequence);
        }
        serialByNodeId.set(definition.nodeId, serialId);
        bindingRequiredThroughByNode.set(definition.nodeId, event.recordSequence);
        embodiedNodeIds.push(definition.nodeId);
        const nodes = nodesBySerial.get(serialId) ?? new Set<string>();
        nodes.add(definition.nodeId);
        nodesBySerial.set(serialId, nodes);
        touchedSerials.add(serialId);
      }
      if (embodiedNodeIds.length > 0) embodiedNodesByEventId.set(event.eventId, embodiedNodeIds);
      for (const { position, measurementsDelta } of event.stockEffects) {
        if (position.serialId === undefined) continue;
        const serialId = inventorySerialIdentity(position.itemId, position.serialId);
        if (!futureEmbodiedSerials.has(serialId)) continue;
        // Derive carrier edges only after the embodiment definition has taken effect.
        if (nodesBySerial.has(serialId)) touchedSerials.add(serialId);
        let positions = serialBalances.get(serialId);
        if (positions === undefined) {
          positions = new Map<string, InventoryEmbodiedPositionBalance>();
          serialBalances.set(serialId, positions);
        }
        const posId = inventoryStockPositionIdentity(position);
        const existing = positions.get(posId);
        const delta = measurementsDelta.primary.quantity;
        if (existing === undefined) {
          const minor = BigInt(delta.amountMinor);
          if (minor !== 0n) {
            positions.set(posId, {
              placementNodeId: position.placementNodeId,
              primary: { minor, decimals: delta.decimals },
            });
          }
        } else {
          addExactQuantityDigits(existing.primary, BigInt(delta.amountMinor), delta.decimals);
          if (existing.primary.minor === 0n) positions.delete(posId);
        }
      }
      for (const serialId of touchedSerials) {
        const desiredParent = desiredEmbodiedParent(serialId);
        for (const nodeId of nodesBySerial.get(serialId) ?? []) {
          if (parentByNode.get(nodeId) !== desiredParent) {
            applyEdge(event.eventId, nodeId, desiredParent, event.recordSequence);
          }
        }
      }
    }
  }
  const embodiedSerialThrough = new Map<string, number>();
  for (const nodeId of nodeIds) {
    for (const [identity, sequence] of releasedBindingsByNode.get(nodeId) ?? []) {
      if (sequence > (embodiedSerialThrough.get(identity) ?? 0)) embodiedSerialThrough.set(identity, sequence);
    }
    const current = serialByNodeId.get(nodeId);
    if (current !== undefined) {
      const through = bindingRequiredThroughByNode.get(nodeId)!;
      if (through > (embodiedSerialThrough.get(current) ?? 0)) embodiedSerialThrough.set(current, through);
    }
  }
  return {
    roots,
    nodeIds,
    placementEventIds,
    retainedPlacementEdgeKeys,
    detachedPlacementEdgeKeys,
    returningPlacementChanges,
    embodiedSerialThrough,
  };
}

/** Replay committed history through the same reducer used for live commits. */
export function projectInventoryEvents(input: ProjectInventoryEventsInput): InventoryProjectionState {
  const { catalog, events, deficitPolicy, throughRecordSequence } = input;
  const stockAge = replayEffectiveStockAge in input ? input[replayEffectiveStockAge] : undefined;
  const replayStockAge = stockAge === "effective-history" || stockAge === "occurrence-cut" ? stockAge : undefined;
  if (
    throughRecordSequence !== undefined &&
    (!Number.isSafeInteger(throughRecordSequence) || throughRecordSequence < 0)
  ) {
    throw new Error("throughRecordSequence must be a non-negative safe integer.");
  }
  const ordered = inventoryEventsInRecordSequence(events);
  const countScope = prepareCountProjectionScope(input, ordered);
  let state = emptyInventoryProjectionState();
  /** Number of ordered events actually replayed into this requested historical cut. */
  let appliedEventCount = 0;
  for (const event of ordered) {
    if (
      throughRecordSequence !== undefined &&
      event.recordSequence > throughRecordSequence
    )
      break;
    state = applyInventoryCommittedEventInternal(
      { catalog, state, event, deficitPolicy },
      true,
      false,
      true,
      replayStockAge,
      countScope
    ).state;
    appliedEventCount += 1;
  }
  // The count only needs stock and, for subtree selectors, the placement forest.
  if (countScope !== undefined) return state;
  /** Reuse the exact replayed prefix so post-cut graph changes can never leak into the historical state. */
  const traceabilityEvents =
    throughRecordSequence === undefined
      ? ordered
      : ordered.slice(0, appliedEventCount);
  return {
    ...state,
    traceability: projectInventoryTraceabilityEvents(traceabilityEvents),
  };
}

/** Reuse already ordered streams and sort only callers that supplied arbitrary order. */
export function inventoryEventsInRecordSequence(
  events: readonly InventoryCommittedEvent[]
): readonly InventoryCommittedEvent[] {
  let previous = 0;
  for (const event of events) {
    if (event.recordSequence <= previous) {
      const ordered = [...events];
      ordered.sort(compareCommittedEventSequence);
      return ordered;
    }
    previous = event.recordSequence;
  }
  return events;
}

/** Return current stock positions eligible under one broad selector. */
export function findInventoryPositions(
  state: InventoryProjectionState,
  selector: InventoryStockSelector
): readonly InventoryStockPosition[] {
  const normalizedSelector = normalizeInventoryStockSelector(selector);
  const result: InventoryStockPosition[] = [];
  // The retained membership arrays and multi-index unions are already ordered
  // by canonical position identity. Do not allocate pairs and sort again.
  for (const identity of candidatePositionIds(state, normalizedSelector)) {
    const position = inventorySparseRecordValue(state.positions, identity);
    if (position === undefined) {
      throw new Error(
        `Inventory stock index references missing position ${identity}.`
      );
    }
    if (
      inventoryStockPositionMatchesNormalizedSelector(
        position.key,
        normalizedSelector,
        state.placement
      )
    ) {
      result.push(position);
    }
  }
  return result;
}

/** Select the smallest indexed candidate set without scanning unrelated stock. */
function candidatePositionIds(
  state: InventoryProjectionState,
  selector: InventoryStockSelector
): readonly string[] {
  const revisionIds = selector.itemRevisionIds;
  let itemCandidates: readonly string[] | undefined;
  let itemCandidateCount = 0;
  if (revisionIds === undefined) {
    itemCandidates =
      inventorySparseRecordValue(state.positionIdsByItemId, selector.itemId) ??
      [];
    itemCandidateCount = itemCandidates.length;
  } else if (revisionIds.length === 1) {
    itemCandidates =
      inventorySparseRecordValue(
        state.positionIdsByItemRevisionId,
        revisionIds[0] ?? ""
      ) ?? [];
    itemCandidateCount = itemCandidates.length;
  } else {
    // Count only first. Building a multi-revision union can be much more
    // expensive than one selective direct-placement index.
    for (const revisionId of revisionIds) {
      itemCandidateCount +=
        inventorySparseRecordValue(
          state.positionIdsByItemRevisionId,
          revisionId
        )?.length ?? 0;
    }
  }

  // Exact direct placement is independent of item, but may be much narrower
  // than an item spanning thousands of bins. Subtree predicates are applied
  // later by the full selector matcher; the direct-placement index remains exact.
  const directPlacementIds =
    selector.placement?.kind === InventoryOptionalIdentityConstraintKind.Allowed
      ? selector.placement.valueIds
      : undefined;
  if (directPlacementIds !== undefined) {
    let placementCandidateCount = 0;
    for (const nodeId of directPlacementIds) {
      placementCandidateCount +=
        inventorySparseRecordValue(
          state.positionIdsByPlacementNodeId,
          nodeId
        )?.length ?? 0;
    }
    if (placementCandidateCount < itemCandidateCount) {
      if (directPlacementIds.length === 1) {
        return inventorySparseRecordValue(
          state.positionIdsByPlacementNodeId,
          directPlacementIds[0] ?? ""
        ) ?? [];
      }
      const placements: string[] = [];
      for (const nodeId of directPlacementIds) {
        const positionIds = inventorySparseRecordValue(
          state.positionIdsByPlacementNodeId,
          nodeId
        ) ?? [];
        for (const positionId of positionIds) placements.push(positionId);
      }
      // A position can have only one direct placement, so these lists are
      // disjoint; preserve canonical ordering across the selected nodes.
      placements.sort(compareInventoryIdentityText);
      return placements;
    }
  }

  // For a large item inventory, a small room/cabinet subtree may provide
  // a much narrower candidate list. Its direct-node rows are disjoint; the
  // full selector matcher still verifies each position's current ancestry.
  if (selector.withinPlacementNodeIds !== undefined) {
    const subtreeCandidates = candidateSubtreePositionIds(
      {
        /** Read exact position postings for one anchored node. */
        positionIds: (nodeId) => {
          const ids = inventorySparseRecordValue(state.positionIdsByPlacementNodeId, nodeId) ?? [];
          return { size: ids.length, ids };
        },
        /** Read immediate child postings without copying the published array. */
        childNodeIds: (nodeId) => {
          const ids = inventorySparseRecordValue(state.placement.childNodeIdsByParentNodeId, nodeId) ?? [];
          return { size: ids.length, ids };
        },
      },
      selector.withinPlacementNodeIds,
      itemCandidateCount
    );
    if (subtreeCandidates !== undefined) return subtreeCandidates;
  }

  if (itemCandidates !== undefined) return itemCandidates;
  const candidates: string[] = [];
  for (const revisionId of revisionIds ?? []) {
    for (const positionId of
      inventorySparseRecordValue(
        state.positionIdsByItemRevisionId,
        revisionId
      ) ?? []) {
      candidates.push(positionId);
    }
  }
  // A position has exactly one item revision; no deduplication is necessary.
  candidates.sort(compareInventoryIdentityText);
  return candidates;
}

/** Record one exact final identity membership for a touched grouping row. */
function recordIndexedIdentityMutation(
  mutations: Map<string, Map<string, boolean>>,
  groupId: string,
  identity: string,
  present: boolean
): void {
  const group = mutations.get(groupId) ?? new Map<string, boolean>();
  group.set(identity, present);
  mutations.set(groupId, group);
}

/** Apply all touched identity changes once, avoiding quadratic copy/sort per event line. */
function applyIndexedIdentityMutations(
  index: Record<string, readonly string[]>,
  mutations: ReadonlyMap<string, ReadonlyMap<string, boolean>>
): void {
  for (const [groupId, desiredMembership] of mutations) {
    const current = inventorySparseRecordValue(index, groupId) ?? [];
    const ordered = updateInventorySortedIdentitySet(
      current,
      desiredMembership
    );
    if (ordered.length === 0) {
      deleteInventorySparseRecordValue(index, groupId);
      continue;
    }
    if (ordered !== current) {
      setInventorySparseRecordValue(index, groupId, ordered);
    }
  }
}

/** Return whether one exact quantity is strictly positive. */
function quantityIsPositive(value: Quantity): boolean {
  return compareQuantity(value, zeroQuantity(value.unit, value.decimals)) > 0;
}

/** Register every possibly affected position for one item-scoped serial. */
function registerTouchedSerialPosition(
  touched: Map<string, Set<string>>,
  serialIndex: Readonly<Record<string, string>>,
  position: InventoryStockPositionKey,
  positionId: string
): void {
  const serialId = position.serialId;
  if (serialId === undefined) return;
  const serialIdentity = inventorySerialIdentity(position.itemId, serialId);
  const positionIds = touched.get(serialIdentity) ?? new Set<string>();
  const earlierPositionId = serialIndex[serialIdentity];
  if (earlierPositionId !== undefined) positionIds.add(earlierPositionId);
  positionIds.add(positionId);
  touched.set(serialIdentity, positionIds);
}

/** Inputs for rebuilding only serial-index rows touched by one atomic event. */
interface RefreshTouchedSerialIndexesInput {
  /** Complete next stock projection. */
  readonly positions: Readonly<Record<string, InventoryStockPosition>>;
  /** Candidate position identities for every affected serial. */
  readonly touchedPositionIdsBySerialIdentity: ReadonlyMap<
    string,
    ReadonlySet<string>
  >;
  /** Mutable copy-on-write serial index. */
  readonly positivePositionIdBySerialIdentity: Record<string, string>;
}

/** Rebuild affected serial rows after every leg has reached its atomic next state. */
function refreshTouchedSerialIndexes({
  positions,
  touchedPositionIdsBySerialIdentity,
  positivePositionIdBySerialIdentity,
}: RefreshTouchedSerialIndexesInput): void {
  for (const [
    serialIdentity,
    positionIds,
  ] of touchedPositionIdsBySerialIdentity) {
    deleteInventorySparseRecordValue(
      positivePositionIdBySerialIdentity,
      serialIdentity
    );
    let positivePositionId: string | undefined;
    for (const positionId of positionIds) {
      const position = positions[positionId];
      if (position === undefined) continue;
      const primary = position.measurements.primary.quantity;
      if (!quantityIsPositive(primary)) continue;
      assertInventoryActiveSerialQuantity(serialIdentity, primary);
      if (
        positivePositionId !== undefined &&
        positivePositionId !== positionId
      ) {
        throw new Error(
          `Active serial ${serialIdentity} appears in more than one stock position.`
        );
      }
      positivePositionId = positionId;
    }
    if (positivePositionId !== undefined) {
      setInventorySparseRecordValue(
        positivePositionIdBySerialIdentity,
        serialIdentity,
        positivePositionId
      );
    }
  }
}

/** Sort committed events by durable sequence and reject ties during apply. */
export function compareCommittedEventSequence(
  left: InventoryCommittedEvent,
  right: InventoryCommittedEvent
): number {
  return left.recordSequence - right.recordSequence;
}
