import { compareInventoryIdentityText } from "./ordering.js";
import {
  InventoryEventKind,
  InventoryTraceabilityRelationAction,
  commitInventoryEvent,
  inventoryEventIntentFingerprint,
  type InventoryCommittedEvent,
  type InventoryEventDraft,
  type InventoryHistoricalAssertion,
  type InventoryHistoricalDeficitInterval,
  type InventoryHistoricalImpact,
} from "./events.js";
import {
  addInventoryMeasurements,
  inventoryMeasurementAt,
  inventoryMeasurementVector,
  inventoryMeasurementsAreZero,
  negateInventoryMeasurements,
  zeroInventoryMeasurements,
  type InventoryMeasurement,
  type InventoryMeasurementVector,
} from "./measurements.js";
import {
  inventorySerialIdentity,
  inventoryStockPositionIdentity,
} from "./model.js";
import {
  InventoryDeficitPolicy,
  projectInventoryEvents,
  type InventoryProjectionState,
} from "./projection.js";
import { inventoryTraceabilityRelationIdentity } from "./traceability.js";
import { compareQuantity, zeroQuantity } from "./quantity.js";
import type { InventoryCatalog } from "./catalog.js";
import { inventoryEventDependencyKeys } from "./event-query.js";
import { inventorySparseRecordValue } from "./sparse-record.js";
import { replayEffectiveStockAge } from "./stock-age.js";
import {
  addInventoryMeasurementTotals,
  inventoryMeasurementTotalsAreZero,
  materializeInventoryMeasurementTotals,
  type InventoryMeasurementTotals,
} from "./measurement-totals.js";

/** Machine-readable reason one proposed historical scenario cannot become inventory truth. */
export type InventoryHistoricalReplayConflictCode =
  | "invalid-history"
  | "negative-stock"
  | "serialized-deficit"
  | "missing-anchor"
  | "duplicate-assertion";

/** Structured historical planning failure retained by side-effect-free public plans. */
export interface InventoryHistoricalReplayConflict {
  /** Stable broad conflict category for applications that do not parse messages. */
  readonly code: InventoryHistoricalReplayConflictCode;
  /** Human-readable exact kernel diagnostic. */
  readonly message: string;
  /** Effective event being processed when known. */
  readonly eventId?: string;
}

/** Error used internally so commit APIs retain ordinary throwing behavior. */
export class InventoryHistoricalReplayConflictError extends Error {
  /** Structured planning conflict. */
  readonly conflict: InventoryHistoricalReplayConflict;

  /** Wrap one deterministic historical-replay failure. */
  constructor(conflict: InventoryHistoricalReplayConflict) {
    super(conflict.message);
    this.name = "InventoryHistoricalReplayConflictError";
    this.conflict = conflict;
  }
}

/** One late assertion together with its retained repair-envelope ordering. */
export interface InventoryPendingHistoricalAssertion {
  /** Stable assertion/evidence shape. */
  readonly assertion: InventoryHistoricalAssertion;
  /** Time the system learned this assertion. */
  readonly recordedAtEpochMs: number;
  /** Durable envelope order; proposed assertions use the next unpublished sequence. */
  readonly durableOrder: number;
  /** Exact assertion order inside its atomic repair bundle. */
  readonly assertionOrder: number;
}

/** Optional replacement of one retained root while deriving corrected effective history. */
export interface InventoryHistoricalRootReplacement {
  /** Retained non-correction root event being reinterpreted. */
  readonly rootEventId: string;
  /** Replacement assertion, or omission when it never happened. */
  readonly replacement?: InventoryEventDraft;
}

/** Inputs for deriving one effective historical scenario without mutating published state. */
export interface ReplayInventoryHistoricalScenarioInput {
  /** Frozen catalogue validating all retained and embedded assertions. */
  readonly catalog: InventoryCatalog;
  /** Current published projection/event authority. */
  readonly projection: InventoryProjectionState;
  /** Configured policy governing whether fungible deficits may become current truth. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Optional current root replacement used by correction planning. */
  readonly rootReplacement?: InventoryHistoricalRootReplacement;
  /** Optional resource-scoped retained event component; omission uses the complete projection. */
  readonly sourceEvents?: readonly InventoryCommittedEvent[];
  /** New late assertions introduced by a proposed historical repair. */
  readonly assertions?: readonly InventoryPendingHistoricalAssertion[];
  /** Earlier embedded assertion identities removed by a proposed repair. */
  readonly omittedAssertionIds?: readonly string[];
}

/** Complete result of one deterministic corrected/late historical replay. */
export interface InventoryHistoricalReplayResult {
  /** Effective current projection for this complete/resource-scoped history component. */
  readonly actualProjection: InventoryProjectionState;
  /** Rebuilt desired projection after the proposed historical truth. */
  readonly projection: InventoryProjectionState;
  /** Contiguous effective event sequence used by the replay. */
  readonly effectiveEvents: readonly InventoryCommittedEvent[];
  /** Consequences newly introduced relative to currently effective history. */
  readonly impact: InventoryHistoricalImpact;
}

/** Project effective history after separately checking the newly exposed deficits. */
function projectEffectiveInventoryEvents(
  catalog: InventoryCatalog,
  events: readonly InventoryCommittedEvent[]
): InventoryProjectionState {
  const effectiveHistory = {
    catalog,
    events,
    deficitPolicy: InventoryDeficitPolicy.Record,
    [replayEffectiveStockAge]: "effective-history",
  };
  return projectInventoryEvents(effectiveHistory);
}

/** Build and validate one proposed effective history, preserving published history unchanged. */
export function replayInventoryHistoricalScenario({
  catalog,
  projection,
  deficitPolicy,
  rootReplacement,
  sourceEvents,
  assertions = [],
  omittedAssertionIds = [],
}: ReplayInventoryHistoricalScenarioInput): InventoryHistoricalReplayResult {
  const ordered = sourceEvents === undefined
    ? orderedProjectionEvents(projection)
    : [...sourceEvents].sort(
        /** Replay one indexed component in exact durable order. */
        (left, right) => left.recordSequence - right.recordSequence
      );
  /** Original operation identities for embedded events aliased in the actual replay. */
  const actualOperationIds = new Map<string, string>();
  /** Original operation identities for embedded events aliased in the proposed replay. */
  const proposedOperationIds = new Map<string, string>();
  /** Anchor-constrained occurrence boundaries, kept separate from retained authored timestamps. */
  const actualOccurrenceByEventId = new Map<string, number>();
  /** Proposed boundaries from the same ordering authority used for funding eligibility. */
  const proposedOccurrenceByEventId = new Map<string, number>();
  const actualEvents = reconcileInventoryHistoricalGraphEvents(
    effectiveInventoryHistoryEvents({
      ordered, originalOperationIds: actualOperationIds, occurrenceByEventId: actualOccurrenceByEventId,
    })
  );
  const effectiveEvents = reconcileInventoryHistoricalGraphEvents(
    effectiveInventoryHistoryEvents({
      ordered,
      assertions,
      omittedAssertionIds,
      originalOperationIds: proposedOperationIds,
      occurrenceByEventId: proposedOccurrenceByEventId,
      ...(rootReplacement === undefined ? {} : { rootReplacement }),
    })
  );
  const actualDeficits = inventoryHistoricalDeficitIntervals(actualEvents, actualOccurrenceByEventId);
  const proposedDeficits = inventoryHistoricalDeficitIntervals(effectiveEvents, proposedOccurrenceByEventId);
  const actualDeficitsByIdentity = new Map(
    actualDeficits.map(
      /** Key existing shortages independently of their severity and eventual resolution. */
      (deficit) => [inventoryHistoricalDeficitIdentity(deficit), deficit]
    )
  );
  const deficits = proposedDeficits.filter(
    /** Report a genuinely new or longer/deeper interval, not an improvement. */
    (deficit) => {
      const previous = actualDeficitsByIdentity.get(
        inventoryHistoricalDeficitIdentity(deficit)
      );
      if (previous === undefined) return true;
      if (
        historicalDeficitMagnitudeIncreased(
          previous.maximumDeficit,
          deficit.maximumDeficit
        ) ||
        deficit.startedAtEpochMs < previous.startedAtEpochMs
      ) {
        return true;
      }
      if (deficit.endedAtEpochMs === undefined) {
        return previous.endedAtEpochMs !== undefined;
      }
      return (
        previous.endedAtEpochMs !== undefined &&
        deficit.endedAtEpochMs > previous.endedAtEpochMs
      );
    }
  );
  // An existing recorded serialized shortage is retained historical truth;
  // only a newly exposed negative serialized interval is a new identity error.
  for (const deficit of deficits) {
    if (deficit.position.serialId !== undefined) {
      throw new InventoryHistoricalReplayConflictError({
        code: "serialized-deficit",
        message:
          "Historical replay cannot represent a negative serialized resource; add/correct the missing identity event instead.",
        eventId: deficit.startedByEventId,
      });
    }
  }
  if (deficitPolicy === InventoryDeficitPolicy.Reject && deficits.length !== 0) {
    // A pre-existing recorded interval is historical truth, not a new
    // Reject-policy failure; only a newly exposed interval is forbidden.
    throw new InventoryHistoricalReplayConflictError({
      code: "negative-stock",
      message: "Historical replay would expose a new negative stock interval.",
      eventId: deficits[0]!.startedByEventId,
    });
  }
  let actualProjection: InventoryProjectionState;
  let desired: InventoryProjectionState;
  try {
    actualProjection = projectEffectiveInventoryEvents(catalog, actualEvents);
    desired = projectEffectiveInventoryEvents(catalog, effectiveEvents);
  } catch (error) {
    if (error instanceof InventoryHistoricalReplayConflictError) throw error;
    throw new InventoryHistoricalReplayConflictError({
      code: "invalid-history",
      message: error instanceof Error ? error.message : String(error),
    });
  }
  if (deficitPolicy === InventoryDeficitPolicy.Reject) {
    // An already-open interval may retain its historical peak while a changed
    // receipt deepens the current shortage. Reject this new burden using only
    // indexed positions for open intervals, not a second full-history replay.
    for (const interval of proposedDeficits) {
      if (interval.endedByEventId !== undefined) continue;
      const positionId = inventoryStockPositionIdentity(interval.position);
      const before = inventorySparseRecordValue(
        actualProjection.positions,
        positionId
      )?.measurements;
      const after = inventorySparseRecordValue(
        desired.positions,
        positionId
      )?.measurements;
      if (
        after !== undefined &&
        (before === undefined ||
          historicalSignedBalanceDecreased(before, after))
      ) {
        throw new InventoryHistoricalReplayConflictError({
          code: "negative-stock",
          message: "Historical replay would deepen an existing recorded shortage.",
          ...(rootReplacement === undefined ? {} : { eventId: rootReplacement.rootEventId }),
        });
      }
    }
  }
  /** Compare retained intent and effective occurrence without exposing private reducer aliases. */
  const sameIntent = (before: InventoryCommittedEvent, after: InventoryCommittedEvent): boolean =>
    inventoryHistoricalIntentFingerprint(before, actualOperationIds) ===
      inventoryHistoricalIntentFingerprint(after, proposedOperationIds) &&
    (actualOccurrenceByEventId.get(before.eventId) ?? before.occurredAtEpochMs) ===
      (proposedOccurrenceByEventId.get(after.eventId) ?? after.occurredAtEpochMs);
  return {
    actualProjection,
    projection: desired,
    effectiveEvents,
    impact: {
      affectedEventIds: inventoryAffectedHistoricalEventIds(
        actualEvents,
        effectiveEvents,
        sameIntent
      ),
      whereaboutsIds: inventoryChangedHistoricalWhereaboutsIds(
        actualEvents,
        effectiveEvents,
        sameIntent
      ),
      deficits,
    },
  };
}

/** Expand repairs and retain anchor-constrained occurrence boundaries for the count cut. */
export function expandInventoryCountRepairAssertions(
  ordered: readonly InventoryCommittedEvent[],
  occurrenceByEventId: Map<string, number>,
): readonly InventoryCommittedEvent[] {
  if (!ordered.some(
    /** Skip assertion expansion for histories without a repair envelope. */
    (event) => event.kind === InventoryEventKind.HistoricalRepair
  )) return ordered;
  // Corrections retain their own observation rule and predecessor evidence.
  return effectiveInventoryHistoryEvents({
    ordered,
    retainCorrections: true,
    occurrenceByEventId,
  });
}

/** Collect current active embedded assertions, merge new evidence, then replay in deterministic order. */
function effectiveInventoryHistoryEvents({
  ordered,
  assertions = [],
  omittedAssertionIds = [],
  rootReplacement,
  retainCorrections = false,
  originalOperationIds,
  occurrenceByEventId,
}: {
  /** Retained event component in durable order. */
  readonly ordered: readonly InventoryCommittedEvent[];
  /** New late assertions to merge into effective history. */
  readonly assertions?: readonly InventoryPendingHistoricalAssertion[];
  /** Active embedded assertions to remove from effective history. */
  readonly omittedAssertionIds?: readonly string[];
  /** Optional retained root replacement used by correction planning. */
  readonly rootReplacement?: InventoryHistoricalRootReplacement;
  /** Count cuts apply committed corrections rather than rewriting their root events. */
  readonly retainCorrections?: boolean;
  /** Capture original operation identities only when the reducer needs a private alias. */
  readonly originalOperationIds?: Map<string, string>;
  /** Capture only anchor-delayed occurrence boundaries needed by occurrence-time readers. */
  readonly occurrenceByEventId?: Map<string, number>;
}): readonly InventoryCommittedEvent[] {
  const active = new Map<string, InventoryPendingHistoricalAssertion>();
  const ordinary: InventoryCommittedEvent[] = [];
  /** Last current-format replacement (including explicit omitted-root null) by root event. */
  const correctionByRoot = new Map<string, InventoryEventDraft | null>();
  for (const event of ordered) {
    if (event.kind === InventoryEventKind.Correction) {
      const rootId = event.correction?.correctsEventId;
      if (rootId === undefined) {
        throw new InventoryHistoricalReplayConflictError({
          code: "invalid-history",
          message: `Correction event '${event.eventId}' lost its root reference.`,
          eventId: event.eventId,
        });
      }
      if (event.correctionReplacement === undefined) {
        throw new InventoryHistoricalReplayConflictError({
          code: "invalid-history",
          message: `Correction event '${event.eventId}' has no retained replacement evidence.`,
          eventId: event.eventId,
        });
      }
      correctionByRoot.set(rootId, event.correctionReplacement);
      if (!retainCorrections) continue;
    }
    if (event.kind !== InventoryEventKind.HistoricalRepair) {
      ordinary.push(event);
      continue;
    }
    const repair = event.historicalRepair;
    if (repair === undefined) {
      throw new InventoryHistoricalReplayConflictError({
        code: "invalid-history",
        message: `Historical repair event '${event.eventId}' lost its evidence.`,
        eventId: event.eventId,
      });
    }
    for (const assertionId of repair.omittedAssertionIds) {
      if (!active.delete(assertionId)) {
        throw new InventoryHistoricalReplayConflictError({
          code: "invalid-history",
          message: `Historical repair omits unknown assertion '${assertionId}'.`,
          eventId: event.eventId,
        });
      }
    }
    for (
      let assertionOrder = 0;
      assertionOrder < repair.assertions.length;
      assertionOrder += 1
    ) {
      const assertion = repair.assertions[assertionOrder]!;
      if (active.has(assertion.assertionId)) {
        throw new InventoryHistoricalReplayConflictError({
          code: "duplicate-assertion",
          message: `Historical assertion '${assertion.assertionId}' already exists.`,
          eventId: event.eventId,
        });
      }
      active.set(assertion.assertionId, {
        assertion,
        recordedAtEpochMs: event.recordedAtEpochMs,
        durableOrder: event.recordSequence,
        assertionOrder,
      });
    }
  }
  // The proposed correction replaces the same root meaning used by both replay and anchor resolution.
  if (rootReplacement !== undefined) {
    correctionByRoot.set(rootReplacement.rootEventId, rootReplacement.replacement ?? null);
  }
  const base: InventoryCommittedEvent[] = [];
  let replacedRootFound = rootReplacement === undefined;
  for (const event of ordinary) {
    if (rootReplacement?.rootEventId === event.eventId) replacedRootFound = true;
    const replacement = retainCorrections ? undefined : correctionByRoot.get(event.eventId);
    if (replacement === undefined) {
      base.push(event);
      continue;
    }
    if (replacement === null) continue;
    base.push({
      ...replacement,
      eventId: event.eventId,
      operationId: event.operationId,
      recordedAtEpochMs: event.recordedAtEpochMs,
      recordSequence: event.recordSequence,
    });
  }
  if (!replacedRootFound) {
    throw new InventoryHistoricalReplayConflictError({
      code: "invalid-history",
      message: `Correction root event '${rootReplacement!.rootEventId}' does not exist.`,
      eventId: rootReplacement!.rootEventId,
    });
  }
  for (const assertionId of omittedAssertionIds) {
    if (!active.delete(assertionId)) {
      throw new InventoryHistoricalReplayConflictError({
        code: "invalid-history",
        message: `Historical repair omits unknown assertion '${assertionId}'.`,
      });
    }
  }
  for (const pending of assertions) {
    const id = pending.assertion.assertionId;
    if (active.has(id)) {
      throw new InventoryHistoricalReplayConflictError({
        code: "duplicate-assertion",
        message: `Historical assertion '${id}' already exists.`,
        eventId: pending.assertion.event.eventId,
      });
    }
    active.set(id, pending);
  }
  const pending = [...active.values()];
  pending.sort(comparePendingHistoricalAssertion);
  /** Greatest effective occurrence already merged, including corrected anchors. */
  let latestMergedOccurrenceAt = -Infinity;
  const merged: InventoryHistoricalReplayEntry[] = base.map(
    /** Preserve each retained assertion's durable evidence time. */
    (event) => {
      latestMergedOccurrenceAt = Math.max(latestMergedOccurrenceAt, event.occurredAtEpochMs);
      return { event, recordedAtEpochMs: event.recordedAtEpochMs, effectiveOccurredAtEpochMs: event.occurredAtEpochMs };
    }
  );
  const embeddedEvents = new Set(
    pending.map(
      /** Identify embedded repair assertions before anchor insertion completes. */
      (entry) => entry.assertion.event
    )
  );
  for (const entry of pending) {
    const { assertion, recordedAtEpochMs } = entry;
    // Pending assertions are sorted by authored occurrence. A later unanchored assertion
    // can append only past every effective time already merged.
    if (assertion.afterEventId === undefined &&
        assertion.event.occurredAtEpochMs >= latestMergedOccurrenceAt &&
        merged.at(-1)?.event.kind !== InventoryEventKind.Correction) {
      merged.push({ event: assertion.event, recordedAtEpochMs, effectiveOccurredAtEpochMs: assertion.event.occurredAtEpochMs });
      latestMergedOccurrenceAt = assertion.event.occurredAtEpochMs;
      continue;
    }
    latestMergedOccurrenceAt = Math.max(latestMergedOccurrenceAt,
      insertHistoricalAssertion({ target: merged, pending: entry, embeddedEvents, correctionByRoot }));
  }
  const usedOperationIds = new Set<string>();
  for (const entry of merged) {
    if (embeddedEvents.has(entry.event)) continue;
    usedOperationIds.add(entry.event.operationId);
  }
  let embeddedCounter = 0;
  return merged.map(
    /** Isolate embedded operationIds from ordinary operations inside reducer receipts while keeping disjoint eventIds intact. */
    (entry, index) => {
      if (entry.effectiveOccurredAtEpochMs !== entry.event.occurredAtEpochMs) {
        occurrenceByEventId?.set(entry.event.eventId, entry.effectiveOccurredAtEpochMs);
      }
      if (!embeddedEvents.has(entry.event)) {
        return commitInventoryEvent(entry.event, entry.recordedAtEpochMs, index + 1);
      }
      let operationId = entry.event.operationId;
      if (usedOperationIds.has(operationId)) {
        originalOperationIds?.set(entry.event.eventId, operationId);
        embeddedCounter += 1;
        operationId = `inventory:historical-assertion-op:${embeddedCounter}`;
        while (usedOperationIds.has(operationId)) {
          embeddedCounter += 1;
          operationId = `inventory:historical-assertion-op:${embeddedCounter}`;
        }
      }
      usedOperationIds.add(operationId);
      return commitInventoryEvent(
        operationId === entry.event.operationId
          ? entry.event
          : { ...entry.event, operationId },
        entry.recordedAtEpochMs,
        index + 1
      );
    }
  );
}

/** Read retained events in exact durable sequence without broad object-order assumptions. */
function orderedProjectionEvents(
  projection: InventoryProjectionState
): readonly InventoryCommittedEvent[] {
  const result: InventoryCommittedEvent[] = [];
  for (let sequence = 1; sequence <= projection.lastRecordSequence; sequence += 1) {
    const eventId = projection.eventIdsBySequence[String(sequence)];
    const event = eventId === undefined ? undefined : projection.events[eventId];
    if (event === undefined || event.recordSequence !== sequence) {
      throw new InventoryHistoricalReplayConflictError({
        code: "invalid-history",
        message: `Historical event index disagrees at recordSequence ${sequence}.`,
        ...(eventId === undefined ? {} : { eventId }),
      });
    }
    result.push(event);
  }
  return result;
}

/** Keep caller assertion order stable while sorting independent repairs by physical time/identity. */
function comparePendingHistoricalAssertion(
  left: InventoryPendingHistoricalAssertion,
  right: InventoryPendingHistoricalAssertion
): number {
  const time =
    left.assertion.event.occurredAtEpochMs -
    right.assertion.event.occurredAtEpochMs;
  if (time !== 0) return time;
  const durableOrder = left.durableOrder - right.durableOrder;
  if (durableOrder !== 0) return durableOrder;
  const assertionOrder = left.assertionOrder - right.assertionOrder;
  if (assertionOrder !== 0) return assertionOrder;
  return compareInventoryIdentityText(
    left.assertion.assertionId,
    right.assertion.assertionId
  );
}

/** A retained fact in the temporary effective history. */
interface InventoryHistoricalReplayEntry {
  /** Effective event replayed into this temporary history. */
  readonly event: InventoryEventDraft | InventoryCommittedEvent;
  /** Durable time when the system learned this event. */
  readonly recordedAtEpochMs: number;
  /** An explicit ordering constraint on a previously inserted assertion. */
  readonly afterEventId?: string;
  /** Earliest occurrence consistent with the authored time and every explicit anchor. */
  readonly effectiveOccurredAtEpochMs: number;
}

/** True when a retained correction edits a placement edge touched by these dependencies. */
function isSharedPlacementCorrection(
  event: InventoryEventDraft | InventoryCommittedEvent,
  dependencies: ReadonlySet<string>
): boolean {
  if (event.kind !== InventoryEventKind.Correction) return false;
  return (event.placementChanges ?? []).some(
    /** Match only corrections modifying the same placement edge. */
    (change) => dependencies.has("dep:placement-edge:" + change.nodeId)
  );
}

/** Match a stock correction that adds capacity at one exact source of an assertion. */
function isHistoricalStockSupplyCorrection(
  event: InventoryEventDraft | InventoryCommittedEvent,
  sourcePositionIds: ReadonlySet<string>
): boolean {
  return event.kind === InventoryEventKind.Correction && sourcePositionIds.size > 0 &&
    event.stockEffects.some(
      /** A correction must add primary stock to the same exact position that is debited. */
      (effect) => effect.measurementsDelta.primary.quantity.amountMinor > 0 &&
        sourcePositionIds.has(inventoryStockPositionIdentity(effect.position))
    );
}

/** Match a stock correction that removes positive stock for a serial received by an assertion. */
function isHistoricalSerialRemovalCorrection(
  event: InventoryEventDraft | InventoryCommittedEvent,
  destinationSerialIds: ReadonlySet<string>
): boolean {
  return event.kind === InventoryEventKind.Correction && destinationSerialIds.size > 0 &&
    event.stockEffects.some(
      /** A correction must remove positive stock on a serial the assertion receives. */
      (effect) => effect.position.serialId !== undefined &&
        effect.measurementsDelta.primary.quantity.amountMinor < 0 &&
        destinationSerialIds.has(inventorySerialIdentity(effect.position.itemId, effect.position.serialId))
    );
}

/** Collect exact debited source positions and received serials for historical replay dependency matching. */
function collectHistoricalAssertionStockBounds(
  event: InventoryEventDraft
): {
  /** Exact stock positions this assertion debits. */
  readonly sourcePositionIds: ReadonlySet<string>;
  /** Item-scoped serials this assertion receives. */
  readonly destinationSerialIds: ReadonlySet<string>;
} {
  const sourcePositionIds = new Set<string>();
  const destinationSerialIds = new Set<string>();
  for (const effect of event.stockEffects) {
    if (effect.measurementsDelta.primary.quantity.amountMinor < 0) {
      sourcePositionIds.add(inventoryStockPositionIdentity(effect.position));
    } else if (effect.position.serialId !== undefined && effect.measurementsDelta.primary.quantity.amountMinor > 0) {
      destinationSerialIds.add(inventorySerialIdentity(effect.position.itemId, effect.position.serialId));
    }
  }
  return { sourcePositionIds, destinationSerialIds };
}

/** True when a candidate replay entry shares at least one dependency key with the target assertion. */
function eventSharesHistoricalDependency(
  event: InventoryEventDraft | InventoryCommittedEvent,
  dependencies: ReadonlySet<string>
): boolean {
  for (const key of inventoryEventDependencyKeys(event)) {
    if (dependencies.has(key)) return true;
  }
  return false;
}

/** Check whether both an entry and every explicit prerequisite occurred by the physical cut. */
function historicalEntryOccurredBy(entry: InventoryHistoricalReplayEntry, occurredAt: number): boolean {
  return entry.effectiveOccurredAtEpochMs <= occurredAt;
}

/** Identify an ordinary fact whose position around the explicit anchor controls a physical tie. */
function isOrdinaryHistoricalTie(
  entry: InventoryHistoricalReplayEntry,
  occurredAt: number,
  embeddedEvents: ReadonlySet<InventoryEventDraft | InventoryCommittedEvent>
): boolean {
  return entry.event.occurredAtEpochMs === occurredAt &&
    entry.event.kind !== InventoryEventKind.Correction &&
    !embeddedEvents.has(entry.event);
}

/** True when an entry sharing stock or topology is blocked by a later physical fact. */
function isLaterConflictingHistoricalEntry(
  entry: InventoryHistoricalReplayEntry,
  occurredAt: number,
  dependencies: ReadonlySet<string>
): boolean {
  return !historicalEntryOccurredBy(entry, occurredAt) &&
    (entry.event.kind !== InventoryEventKind.Correction || isSharedPlacementCorrection(entry.event, dependencies)) &&
    eventSharesHistoricalDependency(entry.event, dependencies);
}

/** Match an earlier correction that supplies stock, clears a serial or changes needed topology. */
function isEarlierHistoricalCorrection(
  event: InventoryEventDraft | InventoryCommittedEvent,
  { occurredAt, dependencies, sourcePositionIds, destinationSerialIds, requiredAnchorEventId }: Pick<
    BringForwardHistoricalPredecessorsInput,
    "occurredAt" | "dependencies" | "sourcePositionIds" | "destinationSerialIds" | "requiredAnchorEventId"
  >
): boolean {
  return event.kind === InventoryEventKind.Correction &&
    event.occurredAtEpochMs <= occurredAt &&
    ((requiredAnchorEventId !== undefined && event.correction?.correctsEventId === requiredAnchorEventId) ||
      isSharedPlacementCorrection(event, dependencies) ||
      isHistoricalStockSupplyCorrection(event, sourcePositionIds) ||
      isHistoricalSerialRemovalCorrection(event, destinationSerialIds));
}

/** One assertion and the retained evidence used to establish its replay boundary. */
interface InsertHistoricalAssertionInput {
  /** Mutable effective sequence receiving the assertion. */
  readonly target: InventoryHistoricalReplayEntry[];
  /** Authored assertion with its durable evidence time. */
  readonly pending: InventoryPendingHistoricalAssertion;
  /** Embedded assertions whose durable order controls ordinary-event ties. */
  readonly embeddedEvents: ReadonlySet<InventoryEventDraft | InventoryCommittedEvent>;
  /** Current root meanings, also available when count replay retains correction deltas. */
  readonly correctionByRoot: ReadonlyMap<string, InventoryEventDraft | null>;
}

/** Insert after required earlier facts and return its effective occurrence for the shared tail bound. */
function insertHistoricalAssertion({
  target, pending, embeddedEvents, correctionByRoot,
}: InsertHistoricalAssertionInput): number {
  const assertion = pending.assertion;
  const dependencies = new Set(inventoryEventDependencyKeys(assertion.event));
  const { sourcePositionIds, destinationSerialIds } =
    collectHistoricalAssertionStockBounds(assertion.event);
  const occurredAt = assertion.event.occurredAtEpochMs;
  /** Apply the same correction history rules whether the assertion has an explicit anchor or not. */
  const correctionBounds = {
    occurredAt, dependencies, sourcePositionIds, destinationSerialIds,
    ...(assertion.afterEventId === undefined ? {} : { requiredAnchorEventId: assertion.afterEventId }),
  };
  let insertionIndex = -1;
  let effectiveOccurredAtEpochMs = occurredAt;
  if (assertion.afterEventId !== undefined) {
    insertionIndex = target.findIndex(
      /** Find the exact retained/effective anchor requested by the assertion. */
      (entry) => entry.event.eventId === assertion.afterEventId
    );
    if (insertionIndex < 0) {
      throw new InventoryHistoricalReplayConflictError({
        code: "missing-anchor",
        message: `Historical assertion '${assertion.assertionId}' names missing afterEventId '${assertion.afterEventId}'.`,
        eventId: assertion.event.eventId,
      });
    }
    const anchor = target[insertionIndex]!;
    // Count replay keeps raw roots and correction deltas, but an anchor names the current root meaning.
    const anchorOccurredAt = correctionByRoot.get(anchor.event.eventId)?.occurredAtEpochMs ?? anchor.effectiveOccurredAtEpochMs;
    effectiveOccurredAtEpochMs = Math.max(occurredAt, anchorOccurredAt);
    // Retained corrections can supply this assertion through its effective anchor boundary.
    correctionBounds.occurredAt = effectiveOccurredAtEpochMs;
    // An eligible anchor and its assertion precede every later shared dependency, including
    // positive receipts whose order establishes the start of the surviving stock layer.
    if (anchorOccurredAt <= occurredAt) {
      for (let index = 0; index < insertionIndex; index += 1) {
        const candidate = target[index]!;
        if (
          isLaterConflictingHistoricalEntry(
            candidate,
            occurredAt,
            dependencies
          )
        ) {
          bringForwardHistoricalPredecessors({
            target,
            firstLater: index,
            occurredAt,
            correctionOccurredAt: effectiveOccurredAtEpochMs,
            dependencies,
            sourcePositionIds,
            destinationSerialIds,
            anchoredTieAssertions: embeddedEvents,
            requiredAnchorEventId: assertion.afterEventId,
            ordinaryTieBeforeIndex: insertionIndex,
          });
          insertionIndex = target.findIndex(
            /** Re-locate the anchor after bringing it ahead of the strictly later resource conflict. */
            (entry) => entry.event.eventId === assertion.afterEventId
          );
          break;
        }
      }
    }
    // Same-time assertions in pending are already sorted by comparePendingHistoricalAssertion.
    // Advance past any earlier-or-equal inserted assertion after the anchor; if blocked by a strictly
    // later conflicting base event, pull eligible right-side predecessors and their anchors ahead of it.
    for (let scanIndex = insertionIndex + 1; scanIndex < target.length; scanIndex += 1) {
      const nextEntry = target[scanIndex]!;
      if (embeddedEvents.has(nextEntry.event) && historicalEntryOccurredBy(nextEntry, occurredAt)) {
        insertionIndex = scanIndex;
        continue;
      }
      // Occurrence-cut replay retains corrections as separate executable facts.
      if (isEarlierHistoricalCorrection(nextEntry.event, correctionBounds)) {
        insertionIndex = scanIndex;
        continue;
      }
      const ordinaryTieBlocksInsertion = isOrdinaryHistoricalTie(nextEntry, occurredAt, embeddedEvents) &&
        eventSharesHistoricalDependency(nextEntry.event, dependencies);
      // An explicit anchor orders the tie. Stock recorded later can still have arrived earlier.
      if (
        nextEntry.event.kind !== InventoryEventKind.Correction &&
        nextEntry.event.occurredAtEpochMs < occurredAt &&
        historicalEntryOccurredBy(nextEntry, occurredAt) &&
        eventSharesHistoricalDependency(nextEntry.event, dependencies)
      ) {
        insertionIndex = scanIndex;
        continue;
      }
      if (ordinaryTieBlocksInsertion || isLaterConflictingHistoricalEntry(nextEntry, occurredAt, dependencies)) {
        // Pull strictly earlier facts ahead of this boundary instead of carrying the tied fact across it.
        const predecessors = bringForwardHistoricalPredecessors({
          target,
          firstLater: scanIndex,
          occurredAt,
          correctionOccurredAt: effectiveOccurredAtEpochMs,
          dependencies,
          sourcePositionIds,
          destinationSerialIds,
          anchoredTieAssertions: embeddedEvents,
        });
        if (predecessors > 0) insertionIndex = scanIndex + predecessors - 1;
        break;
      }
    }
  } else {
    for (let index = 0; index < target.length; index += 1) {
      const entry = target[index]!;
      const { event } = entry;
      // Keep shared topology corrections and earlier corrections that supply stock or clear a received serial.
      if (historicalEntryOccurredBy(entry, occurredAt)) {
        if (event.kind !== InventoryEventKind.Correction || isEarlierHistoricalCorrection(event, correctionBounds)) {
          insertionIndex = index;
        }
      } else if (isLaterConflictingHistoricalEntry(entry, occurredAt, dependencies)) {
        // First put any backdated predecessors ahead of this later fact.
        const predecessors = bringForwardHistoricalPredecessors({
          target,
          firstLater: index,
          occurredAt,
          correctionOccurredAt: effectiveOccurredAtEpochMs,
          dependencies,
          sourcePositionIds,
          destinationSerialIds,
        });
        if (predecessors > 0) insertionIndex = index + predecessors - 1;
        break;
      }
    }
  }
  target.splice(insertionIndex + 1, 0, {
    event: assertion.event,
    recordedAtEpochMs: pending.recordedAtEpochMs,
    ...(assertion.afterEventId === undefined ? {} : { afterEventId: assertion.afterEventId }),
    effectiveOccurredAtEpochMs,
  });
  return effectiveOccurredAtEpochMs;
}

/** Pending exact position supply request for pulling earlier funding corrections. */
interface HistoricalSupplyDemand {
  /** Exact normalized position identity needing stock before the consumer executes. */
  readonly positionId: string;
  /** Latest consumer occurrence time that can still be funded by an earlier correction. */
  readonly neededAtEpochMs: number;
  /** In-slice consumer index waiting on this supply, when triggered by a moved predecessor. */
  readonly dependentIndex?: number;
}

/** Pending exact serial removal request for pulling earlier serial-clearing corrections. */
interface HistoricalSerialRemovalDemand {
  /** Exact serial identity whose earlier clearing correction must precede arrival. */
  readonly serialId: string;
  /** Consumer occurrence time that must follow the clearing correction. */
  readonly neededAtEpochMs: number;
  /** In-slice consumer index waiting on the serial to be cleared. */
  readonly dependentIndex?: number;
}

/** Inputs for moving eligible earlier related facts ahead of a later resource conflict. */
interface BringForwardHistoricalPredecessorsInput {
  /** Mutable replay entry sequence ordered up to the current effective point. */
  readonly target: InventoryHistoricalReplayEntry[];
  /** Index of the first strictly later conflicting event blocking direct insertion. */
  readonly firstLater: number;
  /** Authored occurrence cutoff for ordinary facts and their explicit-anchor tie rule. */
  readonly occurredAt: number;
  /** Effective anchor boundary through which retained corrections may supply the assertion. */
  readonly correctionOccurredAt: number;
  /** Normalized resource dependency keys shared with the assertion being inserted. */
  readonly dependencies: ReadonlySet<string>;
  /** Exact debited source position identities requiring earlier stock-supply corrections. */
  readonly sourcePositionIds: ReadonlySet<string>;
  /** Exact received serial identities requiring earlier serial-removal corrections. */
  readonly destinationSerialIds: ReadonlySet<string>;
  /** Pending assertions eligible at an explicit tie where ordinary peers remain after the anchor. */
  readonly anchoredTieAssertions?: ReadonlySet<InventoryEventDraft | InventoryCommittedEvent>;
  /** Explicit anchor event identity that must be included when moving left-side conflicts. */
  readonly requiredAnchorEventId?: string;
  /** Original anchor index, before which relevant ordinary ties retain their precedence. */
  readonly ordinaryTieBeforeIndex?: number;
}

/** The selected correction prefix required by one concrete dependent. */
interface HistoricalFundingDemand {
  /** In-slice event waiting for this funding. */
  readonly dependentEventId: string;
  /** Number of corrections needed from the group's time-ordered eligible prefix. */
  readonly prefixLength: number;
}

/** Corrections supplying one exact position or clearing one exact serial identity. */
interface HistoricalFundingGroup {
  /** Physical-time order, with original index breaking ties. */
  readonly candidates: readonly number[];
  /** Selected eligible corrections in that same order. */
  readonly selected: number[];
  /** Non-correction dependents and their required prefix lengths. */
  readonly demands: HistoricalFundingDemand[];
  /** First candidate this group's demands have yet to examine. */
  nextCandidate: number;
}

/** Move earlier related facts and their earlier predecessors ahead of the first later dependency. */
function bringForwardHistoricalPredecessors({
  target,
  firstLater,
  occurredAt,
  correctionOccurredAt,
  dependencies,
  sourcePositionIds,
  destinationSerialIds,
  anchoredTieAssertions,
  requiredAnchorEventId,
  ordinaryTieBeforeIndex,
}: BringForwardHistoricalPredecessorsInput): number {
  /** Events already ordered before the insertion slice satisfy anchor prerequisites immediately. */
  const priorEventIds = new Set<string>();
  for (let index = 0; index < firstLater; index += 1) {
    priorEventIds.add(target[index]!.event.eventId);
  }
  /** Earlier facts can be connected through ordinary keys or already-selected anchors. */
  const keysByIndex = new Map<number, readonly string[]>();
  /** Eligible earlier facts indexed by dependency key, including explicitly anchored supplies. */
  const indexesByKey = new Map<string, number[]>();
  /** Zero-placement corrections indexed by exact position supplied, queried only on debit demand. */
  const supplyCorrectionIndexesByPosition = new Map<string, number[]>();
  /** Zero-placement corrections indexed by exact serial removed, queried only on serial receipt demand. */
  const removalCorrectionIndexesBySerial = new Map<string, number[]>();
  /** Eligible in-slice positions by event id so anchored supplies can pull their anchor chain. */
  const eligibleIndexByEventId = new Map<string, number>();
  /** Tied roots can accompany a retained correction without independently funding the assertion. */
  const excludedCorrectionRootsById = new Map<string, number>();
  /** Superseded corrections can be required even when they changed no stock or placement. */
  const correctionIndexesById = new Map<string, number>();
  for (let index = firstLater; index < target.length; index += 1) {
    const entry = target[index]!;
    const { event } = entry;
    if (event.kind === InventoryEventKind.Correction) correctionIndexesById.set(event.eventId, index);
    if (!historicalEntryOccurredBy(entry, event.kind === InventoryEventKind.Correction ? correctionOccurredAt : occurredAt)) continue;
    if (index === firstLater) {
      excludedCorrectionRootsById.set(event.eventId, index);
      continue;
    }
    const keys = inventoryEventDependencyKeys(event);
    // An ordinary tie after the requested anchor cannot fund the assertion through another fact's anchor chain.
    const ordinaryTieAfterAnchor = anchoredTieAssertions !== undefined &&
      (ordinaryTieBeforeIndex === undefined || index >= ordinaryTieBeforeIndex) &&
      isOrdinaryHistoricalTie(entry, occurredAt, anchoredTieAssertions);
    if (ordinaryTieAfterAnchor && event.eventId !== requiredAnchorEventId &&
        keys.some(
          /** Check whether this tied fact can change the requested assertion's stock or placement. */
          (key) => dependencies.has(key)
        )) {
      excludedCorrectionRootsById.set(event.eventId, index);
      continue;
    }
    keysByIndex.set(index, keys);
    eligibleIndexByEventId.set(event.eventId, index);
    if (event.kind === InventoryEventKind.Correction && (event.placementChanges ?? []).length === 0) {
      for (const effect of event.stockEffects) {
        if (effect.measurementsDelta.primary.quantity.amountMinor > 0) {
          const positionId = inventoryStockPositionIdentity(effect.position);
          const indexes = supplyCorrectionIndexesByPosition.get(positionId);
          if (indexes === undefined) supplyCorrectionIndexesByPosition.set(positionId, [index]);
          else if (indexes.at(-1) !== index) indexes.push(index);
        } else if (effect.position.serialId !== undefined && effect.measurementsDelta.primary.quantity.amountMinor < 0) {
          const serialId = inventorySerialIdentity(effect.position.itemId, effect.position.serialId);
          const indexes = removalCorrectionIndexesBySerial.get(serialId);
          if (indexes === undefined) removalCorrectionIndexesBySerial.set(serialId, [index]);
          else if (indexes.at(-1) !== index) indexes.push(index);
        }
      }
      continue;
    }
    // Disjoint ordinary ties can be explicit prerequisites, but do not enter through dependency keys.
    if (ordinaryTieAfterAnchor) continue;
    for (const key of keys) {
      const indexes = indexesByKey.get(key);
      if (indexes === undefined) indexesByKey.set(key, [index]);
      else indexes.push(index);
    }
  }
  /** Expand reached dependency keys while keeping anchored supplies contingent on eligible anchors. */
  const reached = new Set(dependencies);
  const pendingKeys = [...reached];
  /** Exact source debits whose funding corrections must also enter the moved slice. */
  const pendingSupplyDemand: HistoricalSupplyDemand[] = [];
  for (const positionId of sourcePositionIds) {
    pendingSupplyDemand.push({ positionId, neededAtEpochMs: correctionOccurredAt });
  }
  /** Exact serial arrivals whose prior clearing corrections must also enter the moved slice. */
  const pendingRemovalDemand: HistoricalSerialRemovalDemand[] = [];
  for (const serialId of destinationSerialIds) {
    pendingRemovalDemand.push({ serialId, neededAtEpochMs: correctionOccurredAt });
  }
  /** Build funding groups only for keys actually encountered during the closure. */
  const supplyFunding = new Map<string, HistoricalFundingGroup>();
  const removalFunding = new Map<string, HistoricalFundingGroup>();
  const predecessors = new Set<number>();
  /** Resolve an eligible anchor prerequisite chain, returning in-slice anchors or undefined if blocked. */
  function resolveAnchorChain(startIndex: number): number[] | undefined {
    const chain: number[] = [];
    const seen = new Set<number>([startIndex]);
    let anchorId = target[startIndex]!.afterEventId;
    while (anchorId !== undefined) {
      if (priorEventIds.has(anchorId)) break;
      const anchorIndex = eligibleIndexByEventId.get(anchorId);
      if (anchorIndex === undefined || seen.has(anchorIndex)) return undefined;
      // Selected predecessors already admitted the entire required chain.
      if (predecessors.has(anchorIndex)) break;
      seen.add(anchorIndex);
      chain.push(anchorIndex);
      anchorId = target[anchorIndex]!.afterEventId;
    }
    return chain;
  }
  /** Select one predecessor and its anchor prerequisites, enqueueing newly reached resource keys and funding demands. */
  function selectPredecessor(index: number): void {
    if (predecessors.has(index)) return;
    const anchorChain = resolveAnchorChain(index);
    if (anchorChain === undefined) return;
    const batch = [index, ...anchorChain];
    for (const selectedIndex of batch) {
      if (predecessors.has(selectedIndex)) continue;
      predecessors.add(selectedIndex);
      const selectedEntry = target[selectedIndex]!;
      const selectedEvent = selectedEntry.event;
      for (const effect of selectedEvent.stockEffects) {
        if (effect.measurementsDelta.primary.quantity.amountMinor < 0) {
          pendingSupplyDemand.push({
            positionId: inventoryStockPositionIdentity(effect.position),
            neededAtEpochMs: selectedEntry.effectiveOccurredAtEpochMs,
            dependentIndex: selectedIndex,
          });
        } else if (effect.position.serialId !== undefined && effect.measurementsDelta.primary.quantity.amountMinor > 0) {
          pendingRemovalDemand.push({
            serialId: inventorySerialIdentity(effect.position.itemId, effect.position.serialId),
            neededAtEpochMs: selectedEntry.effectiveOccurredAtEpochMs,
            dependentIndex: selectedIndex,
          });
        }
      }
      for (const dependency of keysByIndex.get(selectedIndex) ?? []) {
        if (reached.has(dependency)) continue;
        reached.add(dependency);
        pendingKeys.push(dependency);
      }
    }
  }
  /** Visit each candidate once per exact key and reuse its selected prefix for earlier cuts. */
  function selectFunding(
    groups: Map<string, HistoricalFundingGroup>,
    key: string,
    candidates: number[] | undefined,
    neededAtEpochMs: number,
    dependentIndex: number | undefined
  ): void {
    if (candidates === undefined) return;
    let group = groups.get(key);
    if (group === undefined) {
      candidates.sort(
        /** Compare physical time without changing the ready heap's stable event order. */
        (left, right) => target[left]!.event.occurredAtEpochMs - target[right]!.event.occurredAtEpochMs || left - right
      );
      group = { candidates, selected: [], demands: [], nextCandidate: 0 };
      groups.set(key, group);
    }
    /** Honor the existing order at a tie for a fact already in the replay sequence. */
    function canFund(index: number): boolean {
      const at = target[index]!.event.occurredAtEpochMs;
      return at < neededAtEpochMs || (at === neededAtEpochMs &&
        (dependentIndex === undefined || index < dependentIndex));
    }
    while (group.nextCandidate < group.candidates.length) {
      const index = group.candidates[group.nextCandidate]!;
      if (!canFund(index)) break;
      group.nextCandidate += 1;
      selectPredecessor(index);
      if (predecessors.has(index)) group.selected.push(index);
    }
    const dependent = dependentIndex === undefined ? undefined : target[dependentIndex]!.event;
    if (dependent === undefined || dependent.kind === InventoryEventKind.Correction) return;
    let low = 0;
    let high = group.selected.length;
    // A same-time omission follows its own receipt, so it cannot also fund that receipt.
    while (low < high) {
      const middle = low + ((high - low) >> 1);
      if (canFund(group.selected[middle]!)) low = middle + 1;
      else high = middle;
    }
    if (low > 0) group.demands.push({ dependentEventId: dependent.eventId, prefixLength: low });
  }
  if (requiredAnchorEventId !== undefined) {
    const requiredAnchorIndex = eligibleIndexByEventId.get(requiredAnchorEventId);
    if (requiredAnchorIndex !== undefined) selectPredecessor(requiredAnchorIndex);
  }
  while (pendingKeys.length > 0 || pendingSupplyDemand.length > 0 || pendingRemovalDemand.length > 0) {
    while (pendingKeys.length > 0) {
      const key = pendingKeys.pop()!;
      for (const index of indexesByKey.get(key) ?? []) {
        selectPredecessor(index);
      }
    }
    while (pendingSupplyDemand.length > 0) {
      const demand = pendingSupplyDemand.pop()!;
      selectFunding(supplyFunding, demand.positionId, supplyCorrectionIndexesByPosition.get(demand.positionId),
        demand.neededAtEpochMs, demand.dependentIndex);
    }
    while (pendingRemovalDemand.length > 0) {
      const demand = pendingRemovalDemand.pop()!;
      selectFunding(removalFunding, demand.serialId, removalCorrectionIndexesBySerial.get(demand.serialId),
        demand.neededAtEpochMs, demand.dependentIndex);
    }
  }
  if (predecessors.size === 0) return 0;

  // A selected correction's deltas require its durable predecessors, even when their effects
  // did not seed the closure. A predecessor already in the prefix stays where it is.
  for (const index of predecessors) {
    const correction = target[index]!.event.correction;
    if (correction === undefined) continue;
    // Effective history can omit the root already. Occurrence replay retains it as a real fact.
    const rootIndex = eligibleIndexByEventId.get(correction.correctsEventId) ??
      excludedCorrectionRootsById.get(correction.correctsEventId);
    if (rootIndex !== undefined) predecessors.add(rootIndex);
    const supersededId = correction.supersedesCorrectionEventId;
    if (supersededId === undefined) continue;
    const supersededIndex = correctionIndexesById.get(supersededId);
    if (supersededIndex !== undefined) predecessors.add(supersededIndex);
  }
  const earlier: InventoryHistoricalReplayEntry[] = [];
  const remaining: InventoryHistoricalReplayEntry[] = [];
  /** Selected ordinary facts that must still precede the moved explicit anchor. */
  const ordinaryTiesBeforeAnchor: string[] = [];
  for (let index = firstLater; index < target.length; index += 1) {
    const entry = target[index]!;
    if (!predecessors.has(index)) {
      remaining.push(entry);
      continue;
    }
    earlier.push(entry);
    if (ordinaryTieBeforeIndex !== undefined && index < ordinaryTieBeforeIndex &&
        anchoredTieAssertions !== undefined && isOrdinaryHistoricalTie(entry, occurredAt, anchoredTieAssertions)) {
      ordinaryTiesBeforeAnchor.push(entry.event.eventId);
    }
  }
  // Keep unrelated facts in their original order and avoid a variable-size splice argument list.
  const ordered = orderHistoricalPredecessors({
    selectedEntries: earlier,
    originalTarget: target,
    fundingGroups: [...supplyFunding.values(), ...removalFunding.values()],
    requiredAnchorEventId,
    ordinaryTiesBeforeAnchor,
  });
  let index = firstLater;
  for (const entry of ordered) target[index++] = entry;
  for (const entry of remaining) target[index++] = entry;
  return ordered.length;
}

/** True when ready entry `left` precedes `right` by physical time, then original slice order. */
function isEarlierHistoricalReadyIndex(
  earlier: readonly InventoryHistoricalReplayEntry[],
  left: number,
  right: number
): boolean {
  const timeDelta =
    earlier[left]!.event.occurredAtEpochMs -
    earlier[right]!.event.occurredAtEpochMs;
  return timeDelta < 0 || (timeDelta === 0 && left < right);
}

/** Insert one unblocked predecessor index into the min-heap. */
function pushHistoricalReadyIndex(
  heap: number[],
  earlier: readonly InventoryHistoricalReplayEntry[],
  index: number
): void {
  heap.push(index);
  let child = heap.length - 1;
  while (child > 0) {
    const parent = (child - 1) >> 1;
    if (isEarlierHistoricalReadyIndex(earlier, heap[parent]!, heap[child]!)) break;
    const swap = heap[parent]!;
    heap[parent] = heap[child]!;
    heap[child] = swap;
    child = parent;
  }
}

/** Pop the earliest unblocked predecessor index from the min-heap. */
function popHistoricalReadyIndex(
  heap: number[],
  earlier: readonly InventoryHistoricalReplayEntry[]
): number | undefined {
  if (heap.length === 0) return undefined;
  const root = heap[0]!;
  const last = heap.pop()!;
  if (heap.length > 0) {
    heap[0] = last;
    let parent = 0;
    while (true) {
      const left = parent * 2 + 1;
      if (left >= heap.length) break;
      const right = left + 1;
      const smaller =
        right < heap.length &&
        isEarlierHistoricalReadyIndex(earlier, heap[right]!, heap[left]!)
          ? right
          : left;
      if (isEarlierHistoricalReadyIndex(earlier, heap[parent]!, heap[smaller]!)) break;
      const swap = heap[parent]!;
      heap[parent] = heap[smaller]!;
      heap[smaller] = swap;
      parent = smaller;
    }
  }
  return root;
}

/** The selected slice and the original replay sequence used by its funding indexes. */
interface OrderHistoricalPredecessorsInput {
  /** Entries moving ahead of the blocking fact. */
  readonly selectedEntries: readonly InventoryHistoricalReplayEntry[];
  /** Entire original sequence indexed by each funding group's correction selections. */
  readonly originalTarget: readonly InventoryHistoricalReplayEntry[];
  /** Existing exact source and serial prerequisites for selected entries. */
  readonly fundingGroups: readonly HistoricalFundingGroup[];
  /** Explicit anchor being moved when the assertion names one. */
  readonly requiredAnchorEventId: string | undefined;
  /** Ordinary same-time facts that must still precede the explicit anchor. */
  readonly ordinaryTiesBeforeAnchor: readonly string[];
}

/** Order moved predecessors by occurrence time while retaining in-slice anchor and correction dependencies. */
function orderHistoricalPredecessors({
  selectedEntries: earlier, originalTarget, fundingGroups, requiredAnchorEventId, ordinaryTiesBeforeAnchor,
}: OrderHistoricalPredecessorsInput): readonly InventoryHistoricalReplayEntry[] {
  const indexByEventId = new Map<string, number>();
  for (let index = 0; index < earlier.length; index += 1) {
    indexByEventId.set(earlier[index]!.event.eventId, index);
  }
  /** Real event indexes precede the internal prefix slots. */
  const dependentsByIndex = new Map<number, number[]>();
  const inDegree = new Array<number>(earlier.length).fill(0);
  /** Add one prerequisite edge among real events or internal funding prefixes. */
  function addDependency(predecessorIndex: number, dependentIndex: number): void {
    inDegree[dependentIndex] = inDegree[dependentIndex]! + 1;
    const dependents = dependentsByIndex.get(predecessorIndex);
    if (dependents === undefined) dependentsByIndex.set(predecessorIndex, [dependentIndex]);
    else dependents.push(dependentIndex);
  }
  for (let index = 0; index < earlier.length; index += 1) {
    const { afterEventId, event } = earlier[index]!;
    for (const predecessorId of [afterEventId, event.correction?.correctsEventId, event.correction?.supersedesCorrectionEventId]) {
      if (predecessorId === undefined) continue;
      const predecessorIndex = indexByEventId.get(predecessorId);
      if (predecessorIndex === undefined || predecessorIndex === index) continue;
      addDependency(predecessorIndex, index);
    }
  }
  const anchorIndex = requiredAnchorEventId === undefined ? undefined : indexByEventId.get(requiredAnchorEventId);
  if (anchorIndex !== undefined) {
    for (const eventId of ordinaryTiesBeforeAnchor) addDependency(indexByEventId.get(eventId)!, anchorIndex);
  }
  for (const group of fundingGroups) {
    let neededCorrections = 0;
    for (const { prefixLength } of group.demands) neededCorrections = Math.max(neededCorrections, prefixLength);
    const firstPrefix = inDegree.length;
    for (let index = 0; index < neededCorrections; index += 1) {
      const correction = originalTarget[group.selected[index]!]!.event;
      const correctionIndex = indexByEventId.get(correction.eventId)!;
      const prefix = firstPrefix + index;
      inDegree.push(0);
      // This prefix becomes ready once the preceding prefix and this correction finish.
      if (index > 0) addDependency(prefix - 1, prefix);
      addDependency(correctionIndex, prefix);
    }
    for (const { dependentEventId, prefixLength } of group.demands) {
      addDependency(firstPrefix + prefixLength - 1, indexByEventId.get(dependentEventId)!);
    }
  }
  if (dependentsByIndex.size === 0) {
    const sorted = [...earlier];
    sorted.sort(
      /** Keep the collected durable/anchor order for equal occurrences. */
      (left, right) => left.event.occurredAtEpochMs - right.event.occurredAtEpochMs
    );
    return sorted;
  }
  const readyHeap: number[] = [];
  for (let index = 0; index < earlier.length; index += 1) {
    if (inDegree[index] === 0) pushHistoricalReadyIndex(readyHeap, earlier, index);
  }
  const ordered: InventoryHistoricalReplayEntry[] = [];
  /** Funding prefixes complete immediately. Only real events enter the physical-time heap. */
  const settled: number[] = [];
  for (
    let chosenIndex = popHistoricalReadyIndex(readyHeap, earlier);
    chosenIndex !== undefined;
    chosenIndex = popHistoricalReadyIndex(readyHeap, earlier)
  ) {
    ordered.push(earlier[chosenIndex]!);
    settled.push(chosenIndex);
    for (let index = settled.pop(); index !== undefined; index = settled.pop()) {
      for (const dependentIndex of dependentsByIndex.get(index) ?? []) {
        const nextDegree = inDegree[dependentIndex]! - 1;
        inDegree[dependentIndex] = nextDegree;
        if (nextDegree !== 0) continue;
        if (dependentIndex < earlier.length) pushHistoricalReadyIndex(readyHeap, earlier, dependentIndex);
        else settled.push(dependentIndex);
      }
    }
  }
  if (ordered.length < earlier.length) {
    for (let index = 0; index < earlier.length; index += 1) {
      if ((inDegree[index] ?? 0) > 0) ordered.push(earlier[index]!);
    }
  }
  return ordered;
}

/** Reconcile graph-only later intents after corrected/late earlier history changes. */
function reconcileInventoryHistoricalGraphEvents(
  effectiveEvents: readonly InventoryCommittedEvent[]
): readonly InventoryCommittedEvent[] {
  const reconciled: InventoryCommittedEvent[] = [];
  const parentByNodeId = new Map<string, string>();
  const relationCreatorById = new Map<string, string>();
  const droppedGraphEventIds = new Set<string>();
  let nextSequence = 1;
  for (const event of effectiveEvents) {
    if (
      event.correction !== undefined &&
      droppedGraphEventIds.has(event.correction.correctsEventId)
    ) {
      continue;
    }
    const placementChanges = reconcileHistoricalPlacementChanges(
      event.placementChanges ?? [],
      parentByNodeId
    );
    const traceabilityChanges = reconcileHistoricalTraceabilityChanges(
      event.traceabilityChanges,
      event.eventId,
      relationCreatorById
    );
    const redundantPlacement =
      event.kind === InventoryEventKind.Placement &&
      placementChanges.length === 0 &&
      event.stockEffects.length === 0;
    if (
      (redundantPlacement &&
        (event.placementNodeDefinitions?.length ?? 0) === 0) ||
      (event.kind === InventoryEventKind.Traceability &&
        traceabilityChanges.length === 0)
    ) {
      droppedGraphEventIds.add(event.eventId);
      continue;
    }
    // A redundant move may still establish durable placement-node metadata.
    const kind = redundantPlacement
      ? InventoryEventKind.PlacementNodeMetadata
      : event.kind;
    reconciled.push(
      commitInventoryEvent(
        {
          ...event,
          kind,
          placementChanges,
          traceabilityChanges,
        },
        event.recordedAtEpochMs,
        nextSequence
      )
    );
    nextSequence += 1;
  }
  return reconciled;
}

/** Rebase topology source edges exactly as the existing correction planner does. */
function reconcileHistoricalPlacementChanges(
  changes: readonly import("./placement.js").InventoryPlacementChange[],
  parentByNodeId: Map<string, string>
): readonly import("./placement.js").InventoryPlacementChange[] {
  if (changes.length === 0) return changes;
  const result: import("./placement.js").InventoryPlacementChange[] = [];
  for (const change of changes) {
    const currentParentNodeId = parentByNodeId.get(change.nodeId);
    if (currentParentNodeId === change.toParentNodeId) continue;
    result.push({
      nodeId: change.nodeId,
      ...(currentParentNodeId === undefined
        ? {}
        : { fromParentNodeId: currentParentNodeId }),
      ...(change.toParentNodeId === undefined
        ? {}
        : { toParentNodeId: change.toParentNodeId }),
    });
    if (change.toParentNodeId === undefined) parentByNodeId.delete(change.nodeId);
    else parentByNodeId.set(change.nodeId, change.toParentNodeId);
  }
  return result;
}

/** Drop only reversible relation removals made redundant by changed earlier history. */
function reconcileHistoricalTraceabilityChanges(
  changes: readonly import("./events.js").InventoryTraceabilityRelationChange[],
  eventId: string,
  creatorById: Map<string, string>
): readonly import("./events.js").InventoryTraceabilityRelationChange[] {
  let filtered: import("./events.js").InventoryTraceabilityRelationChange[] | undefined;
  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index]!;
    const relationId = inventoryTraceabilityRelationIdentity(change.kind, change.from, change.to);
    if (
      change.action === InventoryTraceabilityRelationAction.Remove &&
      !creatorById.has(relationId)
    ) {
      filtered ??= changes.slice(0, index);
      continue;
    }
    filtered?.push(change);
    if (change.action === InventoryTraceabilityRelationAction.Add) {
      creatorById.set(relationId, eventId);
    } else {
      creatorById.delete(relationId);
    }
  }
  return filtered ?? changes;
}

/** True when any measured axis reaches a deeper shortage, including optional axes. */
function historicalDeficitMagnitudeIncreased(
  earlier: InventoryMeasurementVector,
  proposed: InventoryMeasurementVector
): boolean {
  if (compareQuantity(proposed.primary.quantity, earlier.primary.quantity) > 0) {
    return true;
  }
  for (const measured of proposed.independent) {
    const previous = inventoryMeasurementAt(
      earlier,
      measured.axisId,
      measured.quantity.unit
    );
    if (compareQuantity(measured.quantity, previous) > 0) return true;
  }
  return false;
}

/** Keep each axis's largest historical deficit even when the axes peak at different times. */
function historicalMaximumDeficitMeasurements(
  earlier: InventoryMeasurementVector,
  proposed: InventoryMeasurementVector
): InventoryMeasurementVector {
  const primaryIncreased =
    compareQuantity(proposed.primary.quantity, earlier.primary.quantity) > 0;
  const primary = primaryIncreased ? proposed.primary : earlier.primary;
  // Most stocked items have only the primary axis; don't allocate a map for those.
  if (earlier.independent.length === 0 && proposed.independent.length === 0) {
    return primaryIncreased ? proposed : earlier;
  }
  const maximumByAxis = new Map<string, InventoryMeasurement>();
  for (const measured of earlier.independent) {
    maximumByAxis.set(measured.axisId, measured);
  }
  let changed = primaryIncreased;
  for (const measured of proposed.independent) {
    const previous = maximumByAxis.get(measured.axisId);
    if (
      previous === undefined ||
      compareQuantity(measured.quantity, previous.quantity) > 0
    ) {
      maximumByAxis.set(measured.axisId, measured);
      changed = true;
    }
  }
  return changed
    ? inventoryMeasurementVector(primary, [...maximumByAxis.values()])
    : earlier;
}

/** True when a currently open deficit loses stock on any measured axis. */
function historicalSignedBalanceDecreased(
  earlier: InventoryMeasurementVector,
  proposed: InventoryMeasurementVector
): boolean {
  if (compareQuantity(proposed.primary.quantity, earlier.primary.quantity) < 0) {
    return true;
  }
  for (const measured of proposed.independent) {
    const previous = inventoryMeasurementAt(
      earlier,
      measured.axisId,
      measured.quantity.unit
    );
    if (compareQuantity(measured.quantity, previous) < 0) return true;
  }
  return false;
}

/** Derive every negative-balance interval without manufacturing missing physical stock. */
function inventoryHistoricalDeficitIntervals(
  events: readonly InventoryCommittedEvent[],
  occurrenceByEventId: ReadonlyMap<string, number>
): readonly InventoryHistoricalDeficitInterval[] {
  /** Private chronological prefixes can be wider than any retained or final stock balance. */
  const balances = new Map<string, InventoryMeasurementTotals>();
  const open = new Map<
    string,
    {
      /** Item revision governing this deficit interval. */
      readonly itemRevisionId: string;
      /** Exact stock bucket that became negative. */
      readonly position: InventoryCommittedEvent["stockEffects"][number]["position"];
      /** Largest positive deficit magnitude reached while open. */
      maximumDeficit: InventoryMeasurementVector;
      /** Effective assertion that opened this interval. */
      readonly startedByEventId: string;
      /** Effective occurrence boundary when the interval opened. */
      readonly startedAtEpochMs: number;
    }
  >();
  const result: InventoryHistoricalDeficitInterval[] = [];
  // Stock/graph replay retains durable dependencies; temporal shortages follow effective occurrence.
  // Equal-time facts retain that replay's established order, including explicit anchors.
  const chronological = [...events].sort(
    /** Compare effective occurrence boundaries without rewriting retained event timestamps. */
    (left, right) =>
      (occurrenceByEventId.get(left.eventId) ?? left.occurredAtEpochMs) -
        (occurrenceByEventId.get(right.eventId) ?? right.occurredAtEpochMs) ||
      left.recordSequence - right.recordSequence
  );
  for (const event of chronological) {
    const occurredAtEpochMs = occurrenceByEventId.get(event.eventId) ?? event.occurredAtEpochMs;
    for (const effect of event.stockEffects) {
      const identity = inventoryStockPositionIdentity(effect.position);
      const next: InventoryMeasurementTotals = balances.get(identity) ?? new Map();
      addInventoryMeasurementTotals(next, effect.measurementsDelta);
      if (inventoryMeasurementTotalsAreZero(next)) balances.delete(identity);
      else balances.set(identity, next);
      // Accumulating this effect establishes the primary axis even when all balances cancel.
      const negative = next.get(effect.measurementsDelta.primary.axisId)!.minor < 0n;
      const current = open.get(identity);
      if (negative) {
        const magnitude = negateInventoryMeasurements(
          materializeInventoryMeasurementTotals(next, effect.measurementsDelta.primary.axisId)
        );
        if (current === undefined) {
          open.set(identity, {
            itemRevisionId: effect.itemRevisionId,
            position: effect.position,
            maximumDeficit: magnitude,
            startedByEventId: event.eventId,
            startedAtEpochMs: occurredAtEpochMs,
          });
        } else {
          current.maximumDeficit = historicalMaximumDeficitMeasurements(
            current.maximumDeficit,
            magnitude
          );
        }
      } else if (current !== undefined) {
        result.push({
          ...current,
          endedByEventId: event.eventId,
          endedAtEpochMs: occurredAtEpochMs,
        });
        open.delete(identity);
      }
    }
  }
  for (const interval of open.values()) result.push(interval);
  result.sort(compareHistoricalDeficitInterval);
  return result;
}

/** Stable historical-deficit ordering. */
function compareHistoricalDeficitInterval(
  left: InventoryHistoricalDeficitInterval,
  right: InventoryHistoricalDeficitInterval
): number {
  const time = left.startedAtEpochMs - right.startedAtEpochMs;
  if (time !== 0) return time;
  const event = compareInventoryIdentityText(
    left.startedByEventId,
    right.startedByEventId
  );
  return event !== 0
    ? event
    : compareInventoryIdentityText(
        inventoryStockPositionIdentity(left.position),
        inventoryStockPositionIdentity(right.position)
      );
}

/** Match one retained shortage by its opening assertion, regardless of later improvement. */
function inventoryHistoricalDeficitIdentity(
  deficit: InventoryHistoricalDeficitInterval
): string {
  return JSON.stringify([
    deficit.itemRevisionId,
    inventoryStockPositionIdentity(deficit.position),
    deficit.startedByEventId,
  ]);
}

/** Cohort identities named by changed effective assertions before or after repair. */
function inventoryChangedHistoricalWhereaboutsIds(
  actual: readonly InventoryCommittedEvent[],
  proposed: readonly InventoryCommittedEvent[],
  sameIntent: (before: InventoryCommittedEvent, after: InventoryCommittedEvent) => boolean,
): readonly string[] {
  const actualById = new Map(
    actual.map(
      /** Key one actual effective assertion by stable event identity. */
      (event) => [event.eventId, event]
    )
  );
  const proposedById = new Map(
    proposed.map(
      /** Key one proposed effective assertion by stable event identity. */
      (event) => [event.eventId, event]
    )
  );
  const result = new Set<string>();
  for (const eventId of new Set([...actualById.keys(), ...proposedById.keys()])) {
    const before = actualById.get(eventId);
    const after = proposedById.get(eventId);
    if (
      before !== undefined &&
      after !== undefined &&
      sameIntent(before, after)
    ) continue;
    for (const event of [before, after]) {
      if (event === undefined) continue;
      for (const effect of event.stockEffects) {
        if (effect.position.whereaboutsId !== undefined) {
          result.add(effect.position.whereaboutsId);
        }
      }
      for (const transfer of event.positiveLayerProvenanceTransfers ?? []) {
        if (transfer.from.whereaboutsId !== undefined) result.add(transfer.from.whereaboutsId);
        if (transfer.to.whereaboutsId !== undefined) result.add(transfer.to.whereaboutsId);
      }
    }
  }
  return [...result].sort(compareInventoryIdentityText);
}

/** Fingerprint durable intent after restoring any temporary reducer operation alias. */
function inventoryHistoricalIntentFingerprint(
  event: InventoryCommittedEvent,
  originalOperationIds: ReadonlyMap<string, string>,
): string {
  const operationId = originalOperationIds.get(event.eventId);
  return inventoryEventIntentFingerprint(operationId === undefined ? event : { ...event, operationId });
}

/** Find the transitive event cone connected to modified resource identities. */
function inventoryAffectedHistoricalEventIds(
  actual: readonly InventoryCommittedEvent[],
  proposed: readonly InventoryCommittedEvent[],
  sameIntent: (before: InventoryCommittedEvent, after: InventoryCommittedEvent) => boolean,
): readonly string[] {
  const actualById = new Map(
    actual.map(
      /** Key one actual assertion by stable event identity. */
      (event) => [event.eventId, event]
    )
  );
  const proposedById = new Map(
    proposed.map(
      /** Key one proposed assertion by stable event identity. */
      (event) => [event.eventId, event]
    )
  );
  const changed = new Set<string>();
  const resourceKeys = new Set<string>();
  for (const eventId of new Set([...actualById.keys(), ...proposedById.keys()])) {
    const before = actualById.get(eventId);
    const after = proposedById.get(eventId);
    if (
      before === undefined ||
      after === undefined ||
      !sameIntent(before, after)
    ) {
      changed.add(eventId);
      for (const variant of [before, after]) {
        if (variant === undefined) continue;
        for (const key of inventoryEventDependencyKeys(variant)) {
          resourceKeys.add(key);
        }
      }
    }
  }
  /** Retained event -> one already-computed set of resource dependencies. */
  const dependencyKeysByEventId = new Map<string, readonly string[]>();
  /** Resource dependency -> unchanged event identities that directly reference it. */
  const eventIdsByResourceKey = new Map<string, string[]>();
  for (const event of proposed) {
    if (changed.has(event.eventId)) continue;
    const keys = inventoryEventDependencyKeys(event);
    dependencyKeysByEventId.set(event.eventId, keys);
    for (const key of keys) {
      const eventIds = eventIdsByResourceKey.get(key);
      if (eventIds === undefined) eventIdsByResourceKey.set(key, [event.eventId]);
      else eventIds.push(event.eventId);
    }
  }
  /** Newly reached resource keys, each expanded exactly once. */
  const pendingKeys = [...resourceKeys];
  while (pendingKeys.length > 0) {
    const key = pendingKeys.pop()!;
    for (const eventId of eventIdsByResourceKey.get(key) ?? []) {
      if (changed.has(eventId)) continue;
      changed.add(eventId);
      // Expand only this event's new dependencies; rescanning every prior
      // event would become quadratic for chains linked in reverse history order.
      for (const nextKey of dependencyKeysByEventId.get(eventId) ?? []) {
        if (resourceKeys.has(nextKey)) continue;
        resourceKeys.add(nextKey);
        pendingKeys.push(nextKey);
      }
    }
  }
  const result = [...changed];
  result.sort(compareInventoryIdentityText);
  return result;
}
