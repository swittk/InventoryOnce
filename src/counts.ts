import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import { compareInventoryIdentityText } from "./ordering.js";
import {
  cloneInventoryRetainedData,
  cloneInventorySparseRecord,
  setInventorySparseRecordValue,
  createInventorySparseRecord,
  inventorySparseRecordValue,
} from "./sparse-record.js";
import {
  assertMeasurementsMatchItem,
  assertPositionMatchesItem,
  } from "./catalog.js";
import {
  inventoryIntentFingerprint,
  inventoryMetadataFingerprint,
} from "./canonical.js";
import { inventoryEventIdForOperation } from "./commands.js";
import { expandInventoryCountHistory, reconcileInventoryHistoricalGraphEvents } from "./historical-replay.js";
import {
  InventoryEventKind,
  assertInventoryEpochMilliseconds,
  defineInventoryEvent,
  type InventoryCommittedEvent,
  type InventoryEventDraft,
  type InventoryStockEffect,
} from "./events.js";
import {
  addInventoryMeasurements,
  inventoryMeasurementsAreZero,
  inventoryMeasurementsFingerprint,
  nonNegativeInventoryMeasurements,
  subtractInventoryMeasurements,
  zeroInventoryMeasurements,
  type InventoryMeasurementVector,
} from "./measurements.js";
import {
  inventoryStockPositionIdentity,
  type InventoryMetadata,
  type InventoryStockPosition,
  type InventoryStockPositionKey,
  type PartyId,
} from "./model.js";
import {
  findInventoryPositions,
  inventoryEventsInRecordSequence,
  projectInventoryEvents,
  type InventoryDeficitPolicy,
  type InventoryProjectionState,
} from "./projection.js";
import {
  assertPositionInsideSelector,
  inventoryStockPositionMatchesNormalizedSelector,
  inventoryStockSelectorIdentity,
  normalizeInventoryStockSelector,
  type InventoryStockSelector,
} from "./selectors.js";
import { replayCountScope, replayEffectiveStockAge } from "./stock-age.js";

/** Durable lifecycle of one physical/cycle count. */
export enum InventoryCountStatus {
  /** Snapshot scope was opened but no complete observation has been recorded. */
  Started = "started",
  /** Complete observation was recorded against one durable event-stream position. */
  Observed = "observed",
  /** Discrepancy was reconciled while preserving later legitimate movements. */
  Completed = "completed",
  /** Operator explicitly abandoned this count without changing stock. */
  Abandoned = "abandoned",
}

/** One exact observed position and measurement vector. */
export interface InventoryCountObservationLine {
  /** Exact position physically counted. */
  readonly position: InventoryStockPositionKey;
  /** Exact observed primary plus independently measured quantities. */
  readonly measurements: InventoryMeasurementVector;
}

/** Current physical-count row including snapshot, observation, and completion evidence. */
export interface InventoryCount {
  /** Stable identity for this count. */
  readonly countId: string;
  /** Stable creation retry identity. */
  readonly operationId: string;
  /** Frozen item definition used for observations/reconciliation. */
  readonly itemRevisionId: string;
  /** Complete scope the observation promises to cover. */
  readonly selector: InventoryStockSelector;
  /** Exact kernel-selected bucket for an absolute count; ordinary counts cover the complete selector. */
  readonly absolutePosition?: InventoryStockPositionKey;
  /** Time count work started. */
  readonly startedAtEpochMs: number;
  /** Durable event-stream sequence visible when count work started. */
  readonly snapshotRecordSequence: number;
  /** Current lifecycle state. */
  readonly status: InventoryCountStatus;
  /** Time the physical observation was completed. */
  readonly observedAtEpochMs?: number;
  /** Durable sequence visible when observation was saved; later pre-observation records still join the occurrence cut. */
  readonly observedThroughRecordSequence?: number;
  /** Exact observed rows; omitted eligible rows mean observed zero. */
  readonly observations: readonly InventoryCountObservationLine[];
  /** Time the count became terminal. */
  readonly statusAtEpochMs?: number;
  /** Reconciliation event, absent when no discrepancy existed. */
  readonly reconciliationEventId?: string;
  /** Actor responsible for the count when known. */
  readonly actorId?: PartyId;
  /** Application/source row requesting the count. */
  readonly sourceReference?: string;
  /** Extra application facts that do not change count math. */
  readonly metadata?: InventoryMetadata;
  /** Kernel-frozen discrepancy described by adapter-prepared start metadata, when preparation occurred. */
  readonly preparedDiscrepancyFingerprint?: string;
}

/** Kind of immutable count lifecycle operation. */
export enum InventoryCountOperationKind {
  /** Open one count snapshot. */
  Start = "start",
  /** Record one complete physical observation. */
  Observe = "observe",
  /** Finalize reconciliation. */
  Complete = "complete",
  /** Abandon without stock adjustment. */
  Abandon = "abandon",
}

/** Immutable count-operation evidence used for retry comparison. */
export interface InventoryCountOperation {
  /** Stable retry identity. */
  readonly operationId: string;
  /** Count affected. */
  readonly countId: string;
  /** Lifecycle action. */
  readonly kind: InventoryCountOperationKind;
  /** Stable normalized intent fingerprint. */
  readonly intentFingerprint: string;
}

/** Current count rows plus append-only lifecycle operation evidence. */
export interface InventoryCountBook {
  /** Count rows keyed by stable count identity. */
  readonly counts: Readonly<Record<string, InventoryCount>>;
  /** Lifecycle operations keyed by operation identity. */
  readonly operations: Readonly<Record<string, InventoryCountOperation>>;
}

/** Result after applying/replaying one count lifecycle operation. */
export interface InventoryCountBookResult {
  /** Next book; unchanged on exact replay. */
  readonly book: InventoryCountBook;
  /** Current count row. */
  readonly count: InventoryCount;
  /** True when this exact lifecycle intent already exists. */
  readonly replayed: boolean;
}

/** Create an empty physical-count book. */
export function emptyInventoryCountBook(): InventoryCountBook {
  return {
    counts: createInventorySparseRecord(),
    operations: createInventorySparseRecord(),
  };
}

/** Inputs for opening one physical-count snapshot. */
export interface StartInventoryCountInput {
  /** Frozen catalogue. */
  readonly catalog: InventoryCatalogLookup;
  /** Current projection whose durable sequence becomes the snapshot. */
  readonly projection: Pick<InventoryProjectionState, "lastRecordSequence">;
  /** Current count book. */
  readonly book: InventoryCountBook;
  /** Stable count identity. */
  readonly countId: string;
  /** Stable creation retry identity. */
  readonly operationId: string;
  /** Frozen item revision; defaults to selector item's active revision. */
  readonly itemRevisionId?: string;
  /** Complete scope that staff promise to observe. */
  readonly selector: InventoryStockSelector;
  /** Exact bucket selected by the absolute-count planner, independent of application metadata. */
  readonly absolutePosition?: InventoryStockPositionKey;
  /** Time count work started. */
  readonly startedAtEpochMs: number;
  /** Actor responsible for this count. */
  readonly actorId?: PartyId;
  /** Application/source row requesting this count. */
  readonly sourceReference?: string;
  /** Extra application facts. */
  readonly metadata?: InventoryMetadata;
  /** Kernel-owned binding between prepared start metadata and exact discrepancy effects. */
  readonly preparedDiscrepancyFingerprint?: string;
}

/** Open one count at the exact current durable event-stream sequence. */
export function startInventoryCount(
  input: StartInventoryCountInput
): InventoryCountBookResult {
  assertInventoryEpochMilliseconds(input.startedAtEpochMs, "count startedAtEpochMs");
  const requestedSelector = normalizeInventoryStockSelector(input.selector);
  const item =
    input.itemRevisionId === undefined
      ? input.catalog.activeItem(requestedSelector.itemId)
      : input.catalog.itemRevision(input.itemRevisionId);
  if (item.itemId !== requestedSelector.itemId) {
    throw new Error("Count selector item differs from frozen item revision.");
  }
  if (
    requestedSelector.itemRevisionIds !== undefined &&
    !requestedSelector.itemRevisionIds.includes(item.revisionId)
  ) {
    throw new Error("Count selector excludes the frozen item revision.");
  }
  // One count uses one measurement schema. Narrow an item-wide selector now so old revisions cannot enter later.
  const selector = normalizeInventoryStockSelector({
    ...requestedSelector,
    itemRevisionIds: [item.revisionId],
  });
  const fingerprint = inventoryIntentFingerprint([
    input.countId,
    input.operationId,
    item.revisionId,
    inventoryStockSelectorIdentity(selector),
    input.absolutePosition === undefined ? null : inventoryStockPositionIdentity(input.absolutePosition),
    input.startedAtEpochMs,
    String(input.projection.lastRecordSequence),
    input.actorId ?? null,
    input.sourceReference ?? null,
    inventoryMetadataFingerprint(input.metadata),
    input.preparedDiscrepancyFingerprint ?? null,
  ]);
  const replay = findCountOperationReplay(
    input.book,
    input.operationId,
    InventoryCountOperationKind.Start,
    input.countId,
    fingerprint
  );
  if (replay !== undefined) return replay;
  if (inventorySparseRecordValue(input.book.counts, input.countId) !== undefined) {
    throw new Error(`Inventory count '${input.countId}' already exists.`);
  }
  const count: InventoryCount = {
    countId: input.countId,
    operationId: input.operationId,
    itemRevisionId: item.revisionId,
    selector,
    ...(input.absolutePosition === undefined ? {} : {
      /** Retain the planner-owned exact bucket through materialization and every later lifecycle state. */
      absolutePosition: input.absolutePosition,
    }),
    startedAtEpochMs: input.startedAtEpochMs,
    snapshotRecordSequence: input.projection.lastRecordSequence,
    status: InventoryCountStatus.Started,
    observations: [],
    ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
    ...(input.sourceReference === undefined
      ? {}
      : { sourceReference: input.sourceReference }),
    ...(input.metadata === undefined ? {} : { metadata: cloneInventoryRetainedData(input.metadata) }),
    ...(input.preparedDiscrepancyFingerprint === undefined ? {} : {
      /** Retain the kernel preparation binding through every later count lifecycle state. */
      preparedDiscrepancyFingerprint: input.preparedDiscrepancyFingerprint,
    }),
  };
  const book = replaceCountWithOperation(input.book, count, {
    operationId: input.operationId,
    countId: input.countId,
    kind: InventoryCountOperationKind.Start,
    intentFingerprint: fingerprint,
  });
  return { book, count, replayed: false };
}

/** Inputs for recording one complete observation at the current durable sequence. */
export interface ObserveInventoryCountInput {
  /** Frozen catalogue. */
  readonly catalog: InventoryCatalogLookup;
  /** Current projection whose sequence is frozen with this observation. */
  readonly projection: Pick<InventoryProjectionState, "lastRecordSequence">;
  /** Current count book. */
  readonly book: InventoryCountBook;
  /** Stable lifecycle retry identity. */
  readonly operationId: string;
  /** Started count being observed. */
  readonly countId: string;
  /** Time staff completed the physical observation. */
  readonly observedAtEpochMs: number;
  /** Complete observed rows; eligible positions omitted here mean physically observed zero. */
  readonly observations: readonly InventoryCountObservationLine[];
}

/** Record exact count rows for reconciliation against the physical observation cut. */
export function observeInventoryCount(
  input: ObserveInventoryCountInput
): InventoryCountBookResult {
  assertInventoryEpochMilliseconds(input.observedAtEpochMs, "count observedAtEpochMs");
  const count = inventorySparseRecordValue(input.book.counts, input.countId);
  if (count === undefined) throw new Error("Unknown inventory count.");
  const observations = normalizeCountObservations(
    input.catalog,
    count,
    input.observations
  );
  const normalizedInput: ObserveInventoryCountInput = {
    ...input,
    observations,
  };
  const fingerprint = observationFingerprint(normalizedInput, count);
  const replay = findCountOperationReplay(
    input.book,
    input.operationId,
    InventoryCountOperationKind.Observe,
    input.countId,
    fingerprint
  );
  if (replay !== undefined) return replay;
  if (count.status !== InventoryCountStatus.Started) {
    throw new Error("Only a started inventory count can be observed.");
  }
  if (input.observedAtEpochMs < count.startedAtEpochMs) {
    throw new Error(
      "Count observation cannot happen before the count started."
    );
  }
  // The operation planner owns this cut. Staff code never guesses or races a journal sequence.
  const observedThroughRecordSequence = input.projection.lastRecordSequence;
  if (observedThroughRecordSequence < count.snapshotRecordSequence) {
    throw new Error(
      "Count observation projection is older than the frozen count snapshot."
    );
  }
  const value: InventoryCount = {
    ...count,
    status: InventoryCountStatus.Observed,
    observedAtEpochMs: input.observedAtEpochMs,
    observedThroughRecordSequence,
    observations,
  };
  const book = replaceCountWithOperation(input.book, value, {
    operationId: input.operationId,
    countId: input.countId,
    kind: InventoryCountOperationKind.Observe,
    intentFingerprint: fingerprint,
  });
  return { book, count: value, replayed: false };
}

/** Inputs for deriving one movement-safe count reconciliation plan. */
export interface CreateInventoryCountReconciliationPlanInput {
  /** Frozen catalogue. */
  readonly catalog: InventoryCatalogLookup;
  /** Full committed event history needed to project the physical observation-time cut. */
  readonly events: readonly InventoryCommittedEvent[];
  /** Projection deficit rule used for historical replay. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Current count book. */
  readonly book: InventoryCountBook;
  /** Stable completion retry identity. */
  readonly operationId: string;
  /** Observed count to reconcile. */
  readonly countId: string;
  /** Time the reconciliation operation was requested/approved. */
  readonly completedAtEpochMs: number;
  /** Optional actor overriding the count starter. */
  readonly actorId?: PartyId;
  /** Optional human reconciliation reason. */
  readonly reason?: string;
}

/** Side-effect-free count completion plan; event is absent when observation already matched truth. */
export interface InventoryCountReconciliationPlan {
  /** Count being completed. */
  readonly count: InventoryCount;
  /** Stable normalized completion intent fingerprint. */
  readonly intentFingerprint: string;
  /** Exact discrepancy event to commit before/with count completion. */
  readonly event?: InventoryEventDraft;
  /** True when this exact completion operation already exists. */
  readonly replayed: boolean;
}

/** Derive observed-minus-expected-at-observation within the count's frozen physical scope. */
export function createInventoryCountReconciliationPlan(
  input: CreateInventoryCountReconciliationPlanInput
): InventoryCountReconciliationPlan {
  return planInventoryCountReconciliation(input);
}

/** Only an indexed planner can establish a direct balance and the complete suffix at one head. */
export type InventoryCountEvidence = Pick<CreateInventoryCountReconciliationPlanInput, "catalog" | "events"> | {
  /** Definitions needed by the observed and current positions. */
  readonly catalog: InventoryCatalogLookup;
  /** Every eligible direct balance at the physical cut, including rows omitted by the operator. */
  readonly expectedByPosition: ReadonlyMap<string, InventoryStockPosition>;
};

/** Both evidence sources use identical lifecycle, discrepancy and idempotency semantics. */
export function planInventoryCountReconciliation(
  input: Omit<CreateInventoryCountReconciliationPlanInput, "events"> & InventoryCountEvidence
): InventoryCountReconciliationPlan {
  assertInventoryEpochMilliseconds(input.completedAtEpochMs, "count completedAtEpochMs");
  const count = inventorySparseRecordValue(input.book.counts, input.countId);
  if (count === undefined) throw new Error("Unknown inventory count.");
  const fingerprint = countCompletionFingerprint(input, count);
  const replay = findCountOperationReplay(
    input.book,
    input.operationId,
    InventoryCountOperationKind.Complete,
    input.countId,
    fingerprint
  );
  if (replay !== undefined) {
    return {
      count: replay.count,
      intentFingerprint: fingerprint,
      replayed: true,
    };
  }
  if (
    count.status !== InventoryCountStatus.Observed ||
    count.observedAtEpochMs === undefined ||
    count.observedThroughRecordSequence === undefined
  ) {
    throw new Error("Only a fully observed inventory count can be reconciled.");
  }
  if (input.completedAtEpochMs < count.observedAtEpochMs) {
    throw new Error(
      "Count reconciliation cannot happen before the observation."
    );
  }
  // Late records still participate when the physical movement preceded the observation.
  const { expectedByPosition, placement }: InventoryCountBalances = "events" in input
    ? countBalancesAtObservation(input, count, count.observedAtEpochMs)
    : input;
  if (count.absolutePosition !== undefined) {
    assertPositionInsideSelector(count.absolutePosition, count.selector, placement);
  }
  const observedByPosition = new Map<string, InventoryCountObservationLine>();
  for (const observation of count.observations) {
    // Placement can change after the count, and a movement can be durably recorded later.
    if (count.selector.withinPlacementNodeIds !== undefined) {
      assertPositionInsideSelector(observation.position, count.selector, placement);
    }
    observedByPosition.set(
      inventoryStockPositionIdentity(observation.position),
      observation
    );
  }
  const positionIds = new Set<string>();
  for (const identity of expectedByPosition.keys()) positionIds.add(identity);
  for (const identity of observedByPosition.keys()) positionIds.add(identity);
  const orderedPositionIds = [...positionIds];
  orderedPositionIds.sort();

  const stockEffects: InventoryStockEffect[] = [];
  for (const positionId of orderedPositionIds) {
    const observation = observedByPosition.get(positionId);
    const row = expectedByPosition.get(positionId);
    const expected = row?.measurements;
    const position = observation?.position ?? row?.key;
    if (position === undefined) continue;
    const schema = observation?.measurements ?? expected;
    if (schema === undefined) continue;
    const observed =
      observation?.measurements ?? zeroInventoryMeasurements(schema);
    const expectedAtObservation = expected ?? zeroInventoryMeasurements(schema);
    const delta = subtractInventoryMeasurements(
      observed,
      expectedAtObservation
    );
    if (inventoryMeasurementsAreZero(delta)) continue;
    stockEffects.push({
      itemRevisionId: count.itemRevisionId,
      position,
      measurementsDelta: delta,
      metadata: {
        countId: count.countId,
        expectedAtObservation: inventoryMeasurementsFingerprint(
          expectedAtObservation
        ),
        observed: inventoryMeasurementsFingerprint(observed),
      },
    });
  }
  const event =
    stockEffects.length === 0
      ? undefined
      : defineInventoryEvent({
          catalog: input.catalog,
          event: {
            eventId: inventoryEventIdForOperation(input.operationId),
            operationId: input.operationId,
            kind: InventoryEventKind.CountAdjustment,
            occurredAtEpochMs: count.observedAtEpochMs,
            stockEffects,
            traceabilityChanges: [],
            ...((input.actorId ?? count.actorId) === undefined
              ? {}
              : { actorId: input.actorId ?? count.actorId }),
            ...(count.sourceReference === undefined
              ? {}
              : { sourceReference: count.sourceReference }),
            ...(input.reason === undefined ? {} : { reason: input.reason }),
            metadata: {
              countId: count.countId,
              snapshotRecordSequence: count.snapshotRecordSequence,
              observedThroughRecordSequence:
                count.observedThroughRecordSequence,
              completedAtEpochMs: input.completedAtEpochMs,
            },
          },
        });
  return {
    count,
    intentFingerprint: fingerprint,
    ...(event === undefined ? {} : { event }),
    replayed: false,
  };
}

/** Stock and, for subtree counts, the forest in which the observation was made. */
interface InventoryCountBalances {
  /** Index by full identity so unobserved positions also produce discrepancies in constant time per row. */
  readonly expectedByPosition: ReadonlyMap<string, InventoryStockPosition>;
  /** Only subtree selectors need topology to validate observation membership. */
  readonly placement?: InventoryProjectionState["placement"];
}

/** Direct non-serialized flows have no carrier, transfer or FIFO edges to resolve at the cut. */
export function independentCountMovements(event: InventoryCommittedEvent): boolean {
  if (event.kind !== InventoryEventKind.Opening && event.kind !== InventoryEventKind.Receipt &&
      event.kind !== InventoryEventKind.Issue && event.kind !== InventoryEventKind.Scrap &&
      event.kind !== InventoryEventKind.CountAdjustment) return false;
  if (event.transferLifecycle !== undefined || event.traceabilityChanges.length !== 0 ||
      (event.placementChanges?.length ?? 0) !== 0 || (event.placementNodeDefinitions?.length ?? 0) !== 0 ||
      (event.lotDefinitions?.length ?? 0) !== 0 || (event.positiveLayerProvenanceOverrides?.length ?? 0) !== 0 ||
      (event.positiveLayerProvenanceTransfers?.length ?? 0) !== 0) return false;
  for (const effect of event.stockEffects) if (effect.position.serialId !== undefined) return false;
  return true;
}

/**
 * Read a certified direct balance backwards through a short, independent journal suffix.
 * A zero crossing can discard the old scale. A large balance can shed a trailing decimal
 * place to fit in storage. In either case only forward replay knows the exact original digits.
 */
export function directCountBalances(
  count: InventoryCount,
  positions: readonly InventoryStockPosition[],
  suffix: readonly InventoryCommittedEvent[]
): ReadonlyMap<string, InventoryStockPosition> | undefined {
  const balances = new Map<string, InventoryStockPosition>();
  for (const row of positions) balances.set(inventoryStockPositionIdentity(row.key), row);
  if (!suffix.length) return balances;
  if (count.observedAtEpochMs === undefined) return undefined;

  const exact = count.absolutePosition && inventoryStockPositionIdentity(count.absolutePosition);
  /** Bound every ordering of late and later movements, including intermediate balances. */
  const remaining = new Map<string, number>();
  for (const event of suffix) {
    for (const { position, measurementsDelta } of event.stockEffects) {
      if (!inventoryStockPositionMatchesNormalizedSelector(position, count.selector)) continue;
      const id = inventoryStockPositionIdentity(position);
      if (exact !== undefined && exact !== id) continue;
      const row = balances.get(id);
      if (!row || row.measurements.independent.length || measurementsDelta.independent.length) return undefined;
      const current = row.measurements.primary.quantity;
      const change = measurementsDelta.primary.quantity;
      if (current.decimals !== 0 || change.decimals !== 0) return undefined;
      // Leave space for one more decimal digit. Otherwise the previous balance might have been rescaled.
      const magnitude = Math.abs(current.amountMinor);
      const room = remaining.get(id) ?? Math.min(magnitude - 1, Math.floor(Number.MAX_SAFE_INTEGER / 10) - magnitude);
      if (Math.abs(change.amountMinor) > room) return undefined;
      remaining.set(id, room - Math.abs(change.amountMinor));
      // Earlier physical movements recorded late already belong in the expected balance.
      if (event.occurredAtEpochMs > count.observedAtEpochMs) {
        balances.set(id, { key: row.key, measurements: subtractInventoryMeasurements(row.measurements, measurementsDelta) });
      }
    }
  }
  return balances;
}

/** Reconstruct only what a physical count consumes at the same effective occurrence boundary. */
function countBalancesAtObservation(
  { catalog, events, deficitPolicy }: CreateInventoryCountReconciliationPlanInput,
  { selector, absolutePosition }: InventoryCount,
  observedAtEpochMs: number
): InventoryCountBalances {
  const expectedByPosition = new Map<string, InventoryStockPosition>();
  const exactId = absolutePosition === undefined ? undefined : inventoryStockPositionIdentity(absolutePosition);
  /** Reuse the replay owner's explicit-anchor boundaries without rewriting retained timestamps. */
  const occurrenceByEventId = new Map<string, number>();
  const retained = inventoryEventsInRecordSequence(events);
  const ordered = expandInventoryCountHistory(retained, occurrenceByEventId);
  const occurrenceCut = ordered.filter(
    /** Corrected roots and their dependents share the same effective physical boundary. */
    (event) => (occurrenceByEventId.get(event.eventId) ?? event.occurredAtEpochMs) <= observedAtEpochMs
  );
  if (selector.withinPlacementNodeIds === undefined && ordered === retained && occurrenceCut.every(independentCountMovements)) {
    for (const event of occurrenceCut) {
      for (const { position, measurementsDelta } of event.stockEffects) {
        if (!inventoryStockPositionMatchesNormalizedSelector(position, selector)) continue;
        const identity = inventoryStockPositionIdentity(position);
        if (exactId !== undefined && exactId !== identity) continue;
        const current = expectedByPosition.get(identity)?.measurements ?? zeroInventoryMeasurements(measurementsDelta);
        const measurements = addInventoryMeasurements(current, measurementsDelta);
        if (inventoryMeasurementsAreZero(measurements)) expectedByPosition.delete(identity);
        else expectedByPosition.set(identity, { key: position, measurements });
      }
    }
    return { expectedByPosition };
  }
  // The cut can retain a movement while excluding the receipt that gave its source a FIFO age.
  const replay = {
    /** Frozen item schemas for the retained count facts. */
    catalog,
    /** Rebase included graph facts without letting future edges set earlier parents. */
    events: reconcileInventoryHistoricalGraphEvents(occurrenceCut),
    /** Apply the caller's policy to signed historical rows. */
    deficitPolicy,
    /** Select private occurrence-cut replay for stock age. */
    [replayEffectiveStockAge]: "occurrence-cut",
    /** Limit replay dependencies to this count's stock scope. */
    [replayCountScope]: selector,
  };
  const projection = projectInventoryEvents(replay);
  if (exactId !== undefined) {
    const row = inventorySparseRecordValue(projection.positions, exactId);
    if (row !== undefined) expectedByPosition.set(exactId, row);
  } else {
    for (const row of findInventoryPositions(projection, selector)) {
      expectedByPosition.set(inventoryStockPositionIdentity(row.key), row);
    }
  }
  return { expectedByPosition, placement: projection.placement };
}

/** Inputs for atomically marking one reconciliation plan completed. */
export interface CompleteInventoryCountInput {
  /** Current count book. */
  readonly book: InventoryCountBook;
  /** Stable completion retry identity. */
  readonly operationId: string;
  /** Count being completed. */
  readonly countId: string;
  /** Stable fingerprint returned by the reconciliation plan. */
  readonly intentFingerprint: string;
  /** Completion time. */
  readonly completedAtEpochMs: number;
  /** Committed discrepancy event; absent when no discrepancy existed. */
  readonly reconciliationEventId?: string;
}

/** Mark one observed count complete after its optional discrepancy event committed. */
export function completeInventoryCount(
  input: CompleteInventoryCountInput
): InventoryCountBookResult {
  assertInventoryEpochMilliseconds(input.completedAtEpochMs, "count completion time");
  const replay = findCountOperationReplay(
    input.book,
    input.operationId,
    InventoryCountOperationKind.Complete,
    input.countId,
    input.intentFingerprint
  );
  if (replay !== undefined) return replay;
  const count = inventorySparseRecordValue(input.book.counts, input.countId);
  if (count === undefined) throw new Error("Unknown inventory count.");
  if (count.status !== InventoryCountStatus.Observed) {
    throw new Error("Only an observed inventory count can complete.");
  }
  if (count.observedAtEpochMs === undefined || input.completedAtEpochMs < count.observedAtEpochMs) {
    throw new Error("Count completion cannot happen before the observation.");
  }
  const value: InventoryCount = {
    ...count,
    status: InventoryCountStatus.Completed,
    statusAtEpochMs: input.completedAtEpochMs,
    ...(input.reconciliationEventId === undefined
      ? {}
      : { reconciliationEventId: input.reconciliationEventId }),
  };
  const book = replaceCountWithOperation(input.book, value, {
    operationId: input.operationId,
    countId: input.countId,
    kind: InventoryCountOperationKind.Complete,
    intentFingerprint: input.intentFingerprint,
  });
  return { book, count: value, replayed: false };
}

/** Inputs for abandoning one started/observed count without stock adjustment. */
export interface AbandonInventoryCountInput {
  /** Current count book. */
  readonly book: InventoryCountBook;
  /** Stable lifecycle retry identity. */
  readonly operationId: string;
  /** Count being abandoned. */
  readonly countId: string;
  /** Abandonment occurrence time. */
  readonly occurredAtEpochMs: number;
  /** Required plain reason for abandoning work. */
  readonly reason: string;
}

/** Abandon one non-terminal count without changing inventory truth. */
export function abandonInventoryCount(
  input: AbandonInventoryCountInput
): InventoryCountBookResult {
  assertInventoryEpochMilliseconds(input.occurredAtEpochMs, "count abandon occurredAtEpochMs");
  if (input.reason.trim().length === 0)
    throw new Error("Abandoned count needs reason.");
  const fingerprint = inventoryIntentFingerprint([
    input.countId,
    input.occurredAtEpochMs,
    input.reason,
  ]);
  const replay = findCountOperationReplay(
    input.book,
    input.operationId,
    InventoryCountOperationKind.Abandon,
    input.countId,
    fingerprint
  );
  if (replay !== undefined) return replay;
  const count = inventorySparseRecordValue(input.book.counts, input.countId);
  if (count === undefined) throw new Error("Unknown inventory count.");
  if (
    count.status === InventoryCountStatus.Completed ||
    count.status === InventoryCountStatus.Abandoned
  ) {
    throw new Error("Terminal inventory count cannot be abandoned again.");
  }
  const lastCountWorkAtEpochMs = count.observedAtEpochMs ?? count.startedAtEpochMs;
  if (input.occurredAtEpochMs < lastCountWorkAtEpochMs) {
    throw new Error(
      "Count abandonment cannot happen before the latest count work."
    );
  }
  const value: InventoryCount = {
    ...count,
    status: InventoryCountStatus.Abandoned,
    statusAtEpochMs: input.occurredAtEpochMs,
    metadata: {
      ...(count.metadata ?? {}),
      abandonmentReason: input.reason,
    },
  };
  const book = replaceCountWithOperation(input.book, value, {
    operationId: input.operationId,
    countId: input.countId,
    kind: InventoryCountOperationKind.Abandon,
    intentFingerprint: fingerprint,
  });
  return { book, count: value, replayed: false };
}

/** Validate frozen row scope and measurements before retaining a complete observation. */
function normalizeCountObservations(
  catalog: InventoryCatalogLookup,
  count: InventoryCount,
  observations: readonly InventoryCountObservationLine[]
): readonly InventoryCountObservationLine[] {
  /** Subtree membership is checked at reconciliation using the same cut as the expected stock. */
  const { withinPlacementNodeIds: _within, ...directSelector } = count.selector;
  /** Absolute observation admission owns the exact bucket before the count can become Observed. */
  const exactPositionId = count.absolutePosition === undefined
    ? undefined : inventoryStockPositionIdentity(count.absolutePosition);
  const normalized: InventoryCountObservationLine[] = [];
  const seenPositions = new Set<string>();
  for (const observation of observations) {
    // A key without a direct placement cannot belong to any subtree at any cut.
    assertPositionInsideSelector(observation.position,
      observation.position.placementNodeId === undefined ? count.selector : directSelector);
    const item = catalog.itemRevision(observation.position.itemRevisionId);
    if (item.revisionId !== count.itemRevisionId) {
      throw new Error(
        "Count observation position differs from the frozen count revision."
      );
    }
    assertPositionMatchesItem(item, observation.position);
    assertMeasurementsMatchItem(item, observation.measurements, true);
    nonNegativeInventoryMeasurements(
      observation.measurements,
      "Count observation"
    );
    if (inventoryMeasurementsAreZero(observation.measurements)) {
      throw new Error(
        "Omit zero count observation rows; omission already means observed zero."
      );
    }
    const identity = inventoryStockPositionIdentity(observation.position);
    if (exactPositionId !== undefined && identity !== exactPositionId) {
      throw new Error("Inventory count observation differs from its frozen exact bucket.");
    }
    if (seenPositions.has(identity)) {
      throw new Error(`Count observation repeats position ${identity}.`);
    }
    seenPositions.add(identity);
    normalized.push(observation);
  }
  normalized.sort(compareObservationLine);
  return cloneInventoryRetainedData(normalized);
}

/** Stable observation intent fingerprint. */
function observationFingerprint(
  input: ObserveInventoryCountInput,
  count: InventoryCount
): string {
  return inventoryIntentFingerprint([
    input.countId,
    input.observedAtEpochMs,
    input.projection.lastRecordSequence,
    count.snapshotRecordSequence,
    input.observations.map(
      /** Turn one observation row into collision-free fingerprint parts. */
      (observation) => [
        inventoryStockPositionIdentity(observation.position),
        inventoryMeasurementsFingerprint(observation.measurements),
      ]
    ),
  ]);
}

/** Stable completion intent fingerprint independent of the derived discrepancy event. */
function countCompletionFingerprint(
  input: Omit<CreateInventoryCountReconciliationPlanInput, "events">,
  count: InventoryCount
): string {
  return inventoryIntentFingerprint([
    input.countId,
    input.completedAtEpochMs,
    count.observedAtEpochMs ?? null,
    count.observedThroughRecordSequence ?? null,
    input.actorId ?? null,
    input.reason ?? null,
    ...(count.absolutePosition === undefined ? [] : [inventoryStockPositionIdentity(count.absolutePosition)]),
  ]);
}

/** Return an exact operation replay or reject changed count intent. */
function findCountOperationReplay(
  book: InventoryCountBook,
  operationId: string,
  kind: InventoryCountOperationKind,
  countId: string,
  fingerprint: string
): InventoryCountBookResult | undefined {
  const earlier = inventorySparseRecordValue(book.operations, operationId);
  if (earlier === undefined) return undefined;
  if (
    earlier.kind !== kind ||
    earlier.countId !== countId ||
    earlier.intentFingerprint !== fingerprint
  ) {
    throw new Error("Count operationId was retried with changed intent.");
  }
  const count = inventorySparseRecordValue(book.counts, countId);
  if (count === undefined)
    throw new Error("Count operation references a missing count.");
  return { book, count, replayed: true };
}

/** Replace one count row and append one immutable lifecycle operation together. */
function replaceCountWithOperation(
  book: InventoryCountBook,
  count: InventoryCount,
  operation: InventoryCountOperation
): InventoryCountBook {
  if (inventorySparseRecordValue(book.operations, operation.operationId) !== undefined) {
    throw new Error(
      `Count operation '${operation.operationId}' already exists.`
    );
  }
  const counts = cloneInventorySparseRecord(book.counts);
  setInventorySparseRecordValue(counts, count.countId, count);
  const operations = cloneInventorySparseRecord(book.operations);
  setInventorySparseRecordValue(operations, operation.operationId, operation);
  return { counts, operations };
}

/** Sort observation rows by exact position identity. */
function compareObservationLine(
  left: InventoryCountObservationLine,
  right: InventoryCountObservationLine
): number {
  return compareInventoryIdentityText(inventoryStockPositionIdentity(left.position), inventoryStockPositionIdentity(right.position));
}
