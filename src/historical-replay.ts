import { compareInventoryIdentityText } from "./ordering.js";
import {
  InventoryEventKind,
  InventoryTraceabilityRelationAction,
  inventoryEventIntentFingerprint,
  type InventoryCommittedEvent,
  type InventoryEventDraft,
  type InventoryHistoricalAssertion,
  type InventoryHistoricalDeficitInterval,
  type InventoryHistoricalImpact,
} from "./events.js";
import {
  addInventoryMeasurements,
  inventoryMeasurementsAreZero,
  negateInventoryMeasurements,
  zeroInventoryMeasurements,
  type InventoryMeasurementVector,
} from "./measurements.js";
import {
  inventoryLotIdentity,
  inventorySerialIdentity,
  inventoryStockPositionIdentity,
  type InventoryStockPosition,
} from "./model.js";
import {
  InventoryDeficitPolicy,
  projectInventoryEvents,
  type InventoryProjectionState,
} from "./projection.js";
import { inventoryTraceabilityRelationIdentity, type InventoryTraceabilityState } from "./traceability.js";
import { projectInventoryTraceabilityEvents } from "./traceability-replay.js";
import { addExactQuantityDigits } from "./quantity-storage.js";
import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import { inventoryEventDependencyKeys } from "./event-query.js";
import { inventorySparseRecordValue } from "./sparse-record.js";
import { replayEffectiveStockAge } from "./stock-age.js";
import type { InventoryProjectionDelta } from "./corrections.js";
import {
  addInventoryMeasurementTotals,
  inventoryMeasurementTotalsAreZero,
  inventoryMeasurementTotalsFromVector,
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

/** Proposed change to one retained root, or to the late assertions embedded in repairs. */
export type InventoryHistoricalChange = {
  /** Retained root and its new meaning. */
  readonly rootReplacement: InventoryHistoricalRootReplacement;
  /** Absent because a correction does not add late assertions. */
  readonly assertions?: undefined;
} | {
  /** Absent because a repair does not replace a retained root. */
  readonly rootReplacement?: undefined;
  /** New ordinary assertions in caller order. */
  readonly assertions: readonly InventoryHistoricalAssertion[];
  /** Active assertion identities removed by the repair. */
  readonly omittedAssertionIds: readonly string[];
};

/** Current-state difference and evidence already derived for one exact change. */
export interface InventoryHistoricalOutcome {
  /** Published stock, age and topology difference. */
  readonly delta: InventoryProjectionDelta;
  /** Newly introduced consequences. */
  readonly impact: InventoryHistoricalImpact;
}

/** A complete projection supplies its own history. A sparse cut must supply its entire dependency closure. */
export type InventoryHistoricalSource = {
  /** Published current state and its event indexes. */
  readonly projection: InventoryProjectionState;
  /** Absent because the projection already retains every event. */
  readonly historyEvents?: undefined;
  /** Absent because a complete projection is replayed when the event is created. */
  readonly replayed?: undefined;
} | {
  /** Global durable order remains authoritative even for a sparse component. */
  readonly projection: Pick<InventoryProjectionState, "lastRecordSequence">;
  /** All transitive dependencies, or only the edited assertions' envelopes once `replayed` is present. */
  readonly historyEvents: readonly InventoryCommittedEvent[];
  /** Result of the selected balances, or the conflict the same event creation must report. */
  readonly replayed?: InventoryHistoricalOutcome | InventoryHistoricalReplayConflictError;
};

/** Inputs for deriving one effective historical scenario without mutating published state. */
export type ReplayInventoryHistoricalScenarioInput = {
  /** Frozen catalogue validating all retained and embedded assertions. */
  readonly catalog: InventoryCatalogLookup;
  /** Configured policy governing whether fungible deficits may become current truth. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Optional current root replacement used by correction planning. */
  readonly rootReplacement?: InventoryHistoricalRootReplacement;
  /** New late assertions introduced by a proposed historical repair. */
  readonly assertions?: readonly InventoryPendingHistoricalAssertion[];
  /** Earlier embedded assertion identities removed by a proposed repair. */
  readonly omittedAssertionIds?: readonly string[];
} & ({
  /** Complete event and traceability authority when no component was selected. */
  readonly projection: InventoryProjectionState;
  /** Absent because the projection already retains every event. */
  readonly sourceEvents?: undefined;
} | {
  /** Head captured before loading the indexed closure. */
  readonly projection: Pick<InventoryProjectionState, "lastRecordSequence">;
  /** Durable closure supplying both replay facts and original graph creators. */
  readonly sourceEvents: readonly InventoryCommittedEvent[];
});

/** Complete result of one deterministic corrected/late historical replay. */
export interface InventoryHistoricalReplayResult {
  /** Effective current projection for this complete/resource-scoped history component. */
  readonly actualProjection: InventoryProjectionState;
  /** Published relation membership and creators used as the durable baseline for correction and historical-repair graph deltas. */
  readonly actualTraceability: InventoryTraceabilityState;
  /** Rebuilt desired projection after the proposed historical truth. */
  readonly projection: InventoryProjectionState;
  /** Contiguous effective event sequence used by the replay. */
  readonly effectiveEvents: readonly InventoryCommittedEvent[];
  /** Consequences newly introduced relative to currently effective history. */
  readonly impact: InventoryHistoricalImpact;
}

/** Project effective history after separately checking the newly exposed deficits. */
function projectEffectiveInventoryEvents(
  catalog: InventoryCatalogLookup,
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
export function replayInventoryHistoricalScenario(
  input: ReplayInventoryHistoricalScenarioInput
): InventoryHistoricalReplayResult {
  const { catalog, deficitPolicy, rootReplacement, assertions = [], omittedAssertionIds = [] } = input;
  const ordered = input.sourceEvents !== undefined
    ? [...input.sourceEvents].sort(
        /** Replay one indexed component in exact durable order. */
        (left, right) => left.recordSequence - right.recordSequence
      )
    : orderedProjectionEvents(input.projection);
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
  const consequences = inventoryHistoricalConsequences({
    actual: { events: actualEvents, occurrenceByEventId: actualOccurrenceByEventId, operationIds: actualOperationIds },
    proposed: { events: effectiveEvents, occurrenceByEventId: proposedOccurrenceByEventId, operationIds: proposedOperationIds },
    deficitPolicy,
  });
  let impact: InventoryHistoricalImpact;
  let actualProjection: InventoryProjectionState;
  /** Durable envelope creators remain separate from the effective replay event index. */
  let actualTraceability: InventoryTraceabilityState;
  let desired: InventoryProjectionState;
  try {
    impact = materializeInventoryHistoricalImpact(consequences);
    actualProjection = projectEffectiveInventoryEvents(catalog, actualEvents);
    // Reuse complete published authority; selected components reconstruct only their durable graph.
    actualTraceability = input.sourceEvents !== undefined
      ? projectInventoryTraceabilityEvents(ordered) : input.projection.traceability;
    desired = projectEffectiveInventoryEvents(catalog, effectiveEvents);
  } catch (error) {
    if (error instanceof InventoryHistoricalReplayConflictError) throw error;
    throw new InventoryHistoricalReplayConflictError({
      code: "invalid-history",
      message: error instanceof Error ? error.message : String(error),
    });
  }
  return { actualProjection, actualTraceability, projection: desired, effectiveEvents, impact };
}

/** One effective history with the identities that differ from its private replay aliases. */
export interface InventoryHistoricalSequence {
  /** Effective events in replay order. */
  readonly events: readonly InventoryCommittedEvent[];
  /** Anchor-delayed occurrence boundaries. */
  readonly occurrenceByEventId: ReadonlyMap<string, number>;
  /** Original operation identities hidden behind replay aliases. */
  readonly operationIds: ReadonlyMap<string, string>;
}

/** Selected balances which are already settled before the first proposed change. */
export interface InventoryHistoricalOpenings {
  /** Balance carried into the supplied events by complete position identity. */
  readonly balances: ReadonlyMap<string, InventoryMeasurementVector | undefined>;
  /** First occurrence at which the two histories may differ. */
  readonly changesFromEpochMs: number;
}

/** Actual and proposed histories compared for one correction or historical insertion. */
interface InventoryHistoricalConsequencesInput {
  /** Currently effective retained history. */
  readonly actual: InventoryHistoricalSequence;
  /** History after the proposed assertion change. */
  readonly proposed: InventoryHistoricalSequence;
  /** Whether newly exposed fungible shortage may become current truth. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Restrict the comparison to these balances instead of deriving every balance from zero. */
  readonly openings?: InventoryHistoricalOpenings;
}

/** Accepted differences before private shortage totals are narrowed for storage. */
export interface InventoryHistoricalConsequences {
  /** Changed assertions followed by movements whose stock coverage changed. */
  readonly affectedEventIds: readonly string[];
  /** Cohorts named by a changed assertion. */
  readonly whereaboutsIds: readonly string[];
  /** Newly exposed shortage at private working precision. */
  readonly deficits: readonly InventoryWorkingHistoricalDeficitInterval[];
}

/** Compare two effective histories once for changed facts, changed coverage and new shortage. */
export function inventoryHistoricalConsequences({
  actual, proposed, deficitPolicy, openings,
}: InventoryHistoricalConsequencesInput): InventoryHistoricalConsequences {
  const changed = inventoryChangedHistoricalEvents(actual, proposed);
  /** Unchanged positions carry the same balance through both histories. */
  const watched = new Set<string>();
  for (const versions of changed.values()) {
    for (const event of versions) {
      for (const effect of event?.stockEffects ?? []) watched.add(inventoryStockPositionIdentity(effect.position));
    }
  }
  const actualBalances = inventoryHistoricalDeficitIntervals(actual, watched, openings);
  const proposedBalances = inventoryHistoricalDeficitIntervals(proposed, watched, openings);
  const deficits = newHistoricalDeficitIntervals({ actual: actualBalances, proposed: proposedBalances });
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
  const affected = new Set(changed.keys());
  for (const [key, coverage] of proposedBalances.coverageByMovement) {
    const before = actualBalances.coverageByMovement.get(key);
    if (before !== undefined && before.coverage !== coverage.coverage) affected.add(coverage.eventId);
  }
  for (const deficit of deficits) {
    affected.add(deficit.startedByEventId);
    if (deficit.endedByEventId !== undefined) affected.add(deficit.endedByEventId);
  }
  return {
    affectedEventIds: [...affected].sort(compareInventoryIdentityText),
    whereaboutsIds: inventoryChangedHistoricalWhereaboutsIds(changed),
    deficits,
  };
}

/** Narrow accepted shortage evidence to the public quantity range. */
export function materializeInventoryHistoricalImpact(
  { affectedEventIds, whereaboutsIds, deficits }: InventoryHistoricalConsequences
): InventoryHistoricalImpact {
  const publicDeficits: InventoryHistoricalDeficitInterval[] = [];
  for (const { primaryAxisId, maximumDeficit, ...evidence } of deficits) {
    publicDeficits.push({
      ...evidence,
      maximumDeficit: materializeInventoryMeasurementTotals(maximumDeficit, primaryAxisId),
    });
  }
  return { affectedEventIds, whereaboutsIds, deficits: publicDeficits };
}

/** Reuse corrected root meanings and explicit-anchor occurrence boundaries for count cuts. */
export function expandInventoryCountHistory(
  ordered: readonly InventoryCommittedEvent[],
  occurrenceByEventId: Map<string, number>,
): readonly InventoryCommittedEvent[] {
  if (!ordered.some(
    /** Ordinary histories need no corrected-root or embedded-assertion expansion. */
    (event) => event.kind === InventoryEventKind.HistoricalRepair || event.kind === InventoryEventKind.Correction
  )) return ordered;
  return effectiveInventoryHistoryEvents({
    ordered,
    occurrenceByEventId,
  });
}

/** Collect current active embedded assertions, merge new evidence, then replay in deterministic order. */
export function effectiveInventoryHistoryEvents({
  ordered,
  assertions = [],
  omittedAssertionIds = [],
  rootReplacement,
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
  /** Capture original operation identities only when the reducer needs a private alias. */
  readonly originalOperationIds?: Map<string, string>;
  /** Capture only anchor-delayed occurrence boundaries needed by occurrence-time readers. */
  readonly occurrenceByEventId?: Map<string, number>;
}): readonly InventoryCommittedEvent[] {
  const active = new Map<string, InventoryPendingHistoricalAssertion>();
  const ordinary: InventoryCommittedEvent[] = [];
  /** Last current-format replacement (including explicit omitted-root null) by root event. */
  const correctionByRoot = new Map<string, InventoryEventDraft | null>();
  /** First durable metadata owners remain authoritative even when their current definitions are omitted. */
  const placementOwnerByNodeId = new Map<string, string>();
  /** Lot masters use the same retained-root rule, independently of physical receipt order. */
  const lotOwnerByIdentity = new Map<string, string>();
  for (const event of ordered) {
    const rootEventId = event.correction?.correctsEventId ?? event.eventId;
    for (const { nodeId } of event.placementNodeDefinitions ?? []) {
      if (!placementOwnerByNodeId.has(nodeId)) placementOwnerByNodeId.set(nodeId, rootEventId);
    }
    for (const { itemId, lotId } of event.lotDefinitions ?? []) {
      const identity = inventoryLotIdentity(itemId, lotId);
      if (!lotOwnerByIdentity.has(identity)) lotOwnerByIdentity.set(identity, rootEventId);
    }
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
      continue;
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
  /** Remove non-owning metadata repeats only from contributions already admitted to durable history. */
  function retainedMetadataContribution(event: InventoryEventDraft, rootEventId: string): InventoryEventDraft {
    const placementNodeDefinitions = event.placementNodeDefinitions?.filter(
      /** The first durable root keeps ownership through replacement and omission. */
      ({ nodeId }) => {
        const owner = placementOwnerByNodeId.get(nodeId);
        return owner === undefined || owner === rootEventId;
      }
    );
    const lotDefinitions = event.lotDefinitions?.filter(
      /** Physical receipts cannot retake an existing lot master during effective replay. */
      ({ itemId, lotId }) => {
        const owner = lotOwnerByIdentity.get(inventoryLotIdentity(itemId, lotId));
        return owner === undefined || owner === rootEventId;
      }
    );
    if (placementNodeDefinitions?.length === event.placementNodeDefinitions?.length &&
        lotDefinitions?.length === event.lotDefinitions?.length) return event;
    return {
      ...event,
      ...(placementNodeDefinitions === undefined ? {} : { placementNodeDefinitions }),
      ...(lotDefinitions === undefined ? {} : { lotDefinitions }),
    };
  }
  // The proposed correction replaces the same root meaning used by both replay and anchor resolution.
  if (rootReplacement !== undefined) {
    correctionByRoot.set(rootReplacement.rootEventId, rootReplacement.replacement ?? null);
  }
  const base: InventoryCommittedEvent[] = [];
  let replacedRootFound = rootReplacement === undefined;
  for (const event of ordinary) {
    if (rootReplacement?.rootEventId === event.eventId) replacedRootFound = true;
    const replacement = correctionByRoot.get(event.eventId);
    if (replacement === null) continue;
    // New proposals retain all metadata so ordinary ownership validation still rejects changed intent.
    const contribution = replacement ?? event;
    const effective = rootReplacement?.rootEventId === event.eventId
      ? contribution
      : retainedMetadataContribution(contribution, event.eventId);
    base.push(effective === event ? event : {
      ...effective,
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
  for (const [id, pending] of active) {
    const event = retainedMetadataContribution(pending.assertion.event, pending.assertion.event.eventId);
    if (event !== pending.assertion.event) {
      active.set(id, { ...pending, assertion: { ...pending.assertion, event } });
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
  const pending = orderPendingHistoricalAssertions([...active.values()]);
  /** Greatest effective occurrence already merged, including corrected anchors. */
  let latestMergedOccurrenceAt = -Infinity;
  const merged: InventoryHistoricalReplayEntry[] = base.map(
    /** Preserve each retained assertion's durable evidence time. */
    (event) => {
      latestMergedOccurrenceAt = Math.max(latestMergedOccurrenceAt, event.occurredAtEpochMs);
      return { event, recordedAtEpochMs: event.recordedAtEpochMs, effectiveOccurredAtEpochMs: event.occurredAtEpochMs };
    }
  );
  /** Identify embedded assertions and retain their authored priority after prerequisite ordering. */
  const pendingByEvent = new Map<InventoryEventDraft | InventoryCommittedEvent, InventoryPendingHistoricalAssertion>();
  for (const entry of pending) pendingByEvent.set(entry.assertion.event, entry);
  const embeddedEvents = new Set(pendingByEvent.keys());
  for (const entry of pending) {
    const { assertion, recordedAtEpochMs } = entry;
    // Explicit embedded prerequisites may precede authored order. An unanchored assertion
    // can append only past every effective time already merged.
    if (assertion.afterEventId === undefined &&
        (base.at(-1)?.recordSequence ?? 0) < entry.durableOrder &&
        assertion.event.occurredAtEpochMs >= latestMergedOccurrenceAt) {
      merged.push({ event: assertion.event, recordedAtEpochMs, effectiveOccurredAtEpochMs: assertion.event.occurredAtEpochMs });
      latestMergedOccurrenceAt = assertion.event.occurredAtEpochMs;
      continue;
    }
    latestMergedOccurrenceAt = Math.max(latestMergedOccurrenceAt,
      insertHistoricalAssertion({ target: merged, pending: entry, embeddedEvents, pendingByEvent, latestMergedOccurrenceAt }));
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
        return { ...entry.event, recordedAtEpochMs: entry.recordedAtEpochMs, recordSequence: index + 1 };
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
      return { ...entry.event, operationId, recordedAtEpochMs: entry.recordedAtEpochMs, recordSequence: index + 1 };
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

/** Keep authored/durable order unless an embedded anchor must be inserted before its dependent. */
function orderPendingHistoricalAssertions(
  pending: InventoryPendingHistoricalAssertion[],
): readonly InventoryPendingHistoricalAssertion[] {
  pending.sort(comparePendingHistoricalAssertion);
  if (pending.length < 2) return pending;
  /** Locate embedded prerequisites without searching the retained ordinary event sequence. */
  const indexByEventId = new Map<string, number>();
  for (let index = 0; index < pending.length; index += 1) {
    indexByEventId.set(pending[index]!.assertion.event.eventId, index);
  }
  /** Most histories already insert every embedded prerequisite first and need no ordering graph. */
  let needsAnchorOrdering = false;
  for (let index = 0; index < pending.length; index += 1) {
    const anchorId = pending[index]!.assertion.afterEventId;
    const anchorIndex = anchorId === undefined ? undefined : indexByEventId.get(anchorId);
    if (anchorIndex !== undefined && anchorIndex > index) {
      needsAnchorOrdering = true;
      break;
    }
  }
  if (!needsAnchorOrdering) return pending;
  // A forward prerequisite may move across disjoint callers, but cannot reverse
  // unanchored stock facts sharing a position or one item-scoped serial.
  /** Previous unanchored stock fact at each position within the current physical-time group. */
  const previousUnanchoredByPosition = new Map<string, number>();
  /** Serial movements retain caller order across different positions and item revisions. */
  const previousUnanchoredBySerial = new Map<string, number>();
  /** Stock-resource predecessors that must accompany an unanchored forward prerequisite. */
  const unanchoredPredecessorsByIndex = new Map<number, readonly number[]>();
  /** Resource precedence is local to equal authored timestamps. */
  let previousOccurredAt: number | undefined;
  for (let index = 0; index < pending.length; index += 1) {
    const { assertion } = pending[index]!;
    if (assertion.event.occurredAtEpochMs !== previousOccurredAt) {
      previousUnanchoredByPosition.clear();
      previousUnanchoredBySerial.clear();
      previousOccurredAt = assertion.event.occurredAtEpochMs;
    }
    if (assertion.afterEventId !== undefined) continue;
    const predecessors = new Set<number>();
    for (const effect of assertion.event.stockEffects) {
      const positionId = inventoryStockPositionIdentity(effect.position);
      const previous = previousUnanchoredByPosition.get(positionId);
      // Multiple legs of one atomic fact never create a self-prerequisite.
      if (previous !== undefined && previous !== index) predecessors.add(previous);
      previousUnanchoredByPosition.set(positionId, index);
      if (effect.position.serialId !== undefined) {
        const serialIdentity = inventorySerialIdentity(effect.position.itemId, effect.position.serialId);
        const previousSerial = previousUnanchoredBySerial.get(serialIdentity);
        if (previousSerial !== undefined && previousSerial !== index) predecessors.add(previousSerial);
        previousUnanchoredBySerial.set(serialIdentity, index);
      }
    }
    if (predecessors.size !== 0) unanchoredPredecessorsByIndex.set(index, [...predecessors].sort(
      /** Visit independent prerequisites in their established caller order. */
      (left, right) => left - right
    ));
  }
  /** Zero is unseen, one is on the current prerequisite path, and two is already ordered. */
  const stateByIndex = new Uint8Array(pending.length);
  /** Pull only a caller's unmet explicit and stock-resource prerequisites ahead of it. */
  const ordered: InventoryPendingHistoricalAssertion[] = [];
  for (let index = 0; index < pending.length; index += 1) {
    if (stateByIndex[index] === 2) continue;
    /** Iterative prerequisite stack preserves caller priority without recursive anchor depth. */
    const chain: number[] = [index];
    while (chain.length !== 0) {
      const current = chain[chain.length - 1]!;
      if (stateByIndex[current] === 0) {
        stateByIndex[current] = 1;
        const anchorId = pending[current]!.assertion.afterEventId;
        const anchorIndex = anchorId === undefined ? undefined : indexByEventId.get(anchorId);
        const prerequisites = anchorIndex === undefined
          ? unanchoredPredecessorsByIndex.get(current) ?? [] : [anchorIndex];
        for (let prerequisite = prerequisites.length - 1; prerequisite >= 0; prerequisite -= 1) {
          const required = prerequisites[prerequisite]!;
          if (stateByIndex[required] === 1) {
            // Keep unresolved cycles in authored order; insertion remains the missing-anchor authority.
            return pending;
          }
          if (stateByIndex[required] === 0) chain.push(required);
        }
        continue;
      }
      chain.pop();
      if (stateByIndex[current] === 2) continue;
      stateByIndex[current] = 2;
      ordered.push(pending[current]!);
    }
  }
  return ordered;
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
  /** Dependency keys cached only on this temporary entry for the current history expansion. */
  dependencyKeys?: readonly string[];
}

/** Derive an immutable event's resource keys at most once during this temporary expansion. */
function historicalEntryDependencyKeys(entry: InventoryHistoricalReplayEntry): readonly string[] {
  return entry.dependencyKeys ??= inventoryEventDependencyKeys(entry.event);
}

/** True when a candidate replay entry shares at least one dependency key with the target assertion. */
function historicalEntrySharesDependency(
  entry: InventoryHistoricalReplayEntry,
  dependencies: ReadonlySet<string>
): boolean {
  for (const key of historicalEntryDependencyKeys(entry)) {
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
    !embeddedEvents.has(entry.event);
}

/** True when an entry sharing stock or topology is blocked by a later physical fact. */
function isLaterConflictingHistoricalEntry(
  entry: InventoryHistoricalReplayEntry,
  occurredAt: number,
  dependencies: ReadonlySet<string>
): boolean {
  return !historicalEntryOccurredBy(entry, occurredAt) &&
    historicalEntrySharesDependency(entry, dependencies);
}

/** One assertion and the retained evidence used to establish its replay boundary. */
interface InsertHistoricalAssertionInput {
  /** Mutable effective sequence receiving the assertion. */
  readonly target: InventoryHistoricalReplayEntry[];
  /** Authored assertion with its durable evidence time. */
  readonly pending: InventoryPendingHistoricalAssertion;
  /** Embedded assertions whose durable order controls ordinary-event ties. */
  readonly embeddedEvents: ReadonlySet<InventoryEventDraft | InventoryCommittedEvent>;
  /** Original authored priority for embedded facts that explicit prerequisites may have moved ahead. */
  readonly pendingByEvent: ReadonlyMap<InventoryEventDraft | InventoryCommittedEvent, InventoryPendingHistoricalAssertion>;
  /** Greatest effective occurrence among all current entries, unchanged by predecessor relocation. */
  readonly latestMergedOccurrenceAt: number;
}

/** Insert after required earlier facts and return its effective occurrence for the shared tail bound. */
function insertHistoricalAssertion({
  target, pending, embeddedEvents, pendingByEvent, latestMergedOccurrenceAt,
}: InsertHistoricalAssertionInput): number {
  const assertion = pending.assertion;
  /** Reuse the assertion's own derived keys after it joins the temporary replay sequence. */
  const dependencyKeys = inventoryEventDependencyKeys(assertion.event);
  /** Resource membership used by both sides of the same physical insertion boundary. */
  const dependencies = new Set(dependencyKeys);
  const occurredAt = assertion.event.occurredAtEpochMs;
  /** Last retained predecessor that must remain before this assertion. */
  let insertionIndex = -1;
  /** Explicit anchors can delay the assertion without rewriting its authored timestamp. */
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
    const anchorOccurredAt = anchor.effectiveOccurredAtEpochMs;
    effectiveOccurredAtEpochMs = Math.max(occurredAt, anchorOccurredAt);
    // The anchor and assertion precede later shared facts even when the anchor delays
    // the authored assertion. Both sides of insertion use that same effective boundary.
    // If every merged fact already occurred, no prefix entry can be a later conflict.
    if (effectiveOccurredAtEpochMs < latestMergedOccurrenceAt) {
      for (let index = 0; index < insertionIndex; index += 1) {
        const candidate = target[index]!;
        if (isLaterConflictingHistoricalEntry(candidate, effectiveOccurredAtEpochMs, dependencies)) {
          bringForwardHistoricalPredecessors({
            durableOrder: pending.durableOrder,
            target,
            firstLater: index,
            occurredAt: effectiveOccurredAtEpochMs,
            dependencies,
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
    // Prerequisite ordering can pull a later caller ahead. Beyond this actual anchor,
    // preserve same-time resource priority instead of borrowing that caller's later supply.
    // Strictly later conflicts still use the existing predecessor relocation.
    for (let scanIndex = insertionIndex + 1; scanIndex < target.length; scanIndex += 1) {
      const nextEntry = target[scanIndex]!;
      if ("recordSequence" in nextEntry.event && nextEntry.event.recordSequence > pending.durableOrder) break;
      if (embeddedEvents.has(nextEntry.event) && historicalEntryOccurredBy(nextEntry, effectiveOccurredAtEpochMs)) {
        const nextPending = pendingByEvent.get(nextEntry.event);
        if (nextPending !== undefined && nextEntry.event.occurredAtEpochMs === occurredAt &&
            nextEntry.effectiveOccurredAtEpochMs === effectiveOccurredAtEpochMs &&
            comparePendingHistoricalAssertion(pending, nextPending) < 0 &&
            historicalEntrySharesDependency(nextEntry, dependencies)) {
          const predecessors = bringForwardHistoricalPredecessors({
            durableOrder: pending.durableOrder,
            target, firstLater: scanIndex, occurredAt: effectiveOccurredAtEpochMs, dependencies,
            anchoredTieAssertions: embeddedEvents, callerBoundary: { pending, pendingByEvent },
          });
          if (predecessors > 0) insertionIndex = scanIndex + predecessors - 1;
          break;
        }
        insertionIndex = scanIndex;
        continue;
      }
      const ordinaryTieBlocksInsertion = isOrdinaryHistoricalTie(nextEntry, effectiveOccurredAtEpochMs, embeddedEvents) &&
        historicalEntrySharesDependency(nextEntry, dependencies);
      // An explicit anchor orders the tie. Stock recorded later can still have arrived earlier.
      if (
        nextEntry.effectiveOccurredAtEpochMs < effectiveOccurredAtEpochMs &&
        historicalEntrySharesDependency(nextEntry, dependencies)
      ) {
        insertionIndex = scanIndex;
        continue;
      }
      if (ordinaryTieBlocksInsertion || isLaterConflictingHistoricalEntry(nextEntry, effectiveOccurredAtEpochMs, dependencies)) {
        // Pull strictly earlier facts ahead of this boundary instead of carrying the tied fact across it.
        const predecessors = bringForwardHistoricalPredecessors({
          durableOrder: pending.durableOrder,
          target,
          firstLater: scanIndex,
          occurredAt: effectiveOccurredAtEpochMs,
          dependencies,
          anchoredTieAssertions: embeddedEvents,
        });
        if (predecessors > 0) insertionIndex = scanIndex + predecessors - 1;
        break;
      }
    }
  } else {
    for (let index = 0; index < target.length; index += 1) {
      const entry = target[index]!;
      if ("recordSequence" in entry.event && entry.event.recordSequence > pending.durableOrder) break;
      if (historicalEntryOccurredBy(entry, occurredAt)) {
        insertionIndex = index;
      } else if (isLaterConflictingHistoricalEntry(entry, occurredAt, dependencies)) {
        // First put any backdated predecessors ahead of this later fact.
        const predecessors = bringForwardHistoricalPredecessors({
          durableOrder: pending.durableOrder,
          target,
          firstLater: index,
          occurredAt,
          dependencies,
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
    dependencyKeys,
  });
  return effectiveOccurredAtEpochMs;
}

/** Authored priority to preserve while moving funding across an embedded same-time boundary. */
interface InventoryHistoricalCallerBoundary {
  /** Assertion whose earlier funding must remain before it. */
  readonly pending: InventoryPendingHistoricalAssertion;
  /** Original priority of every embedded fact, independent of prerequisite insertion order. */
  readonly pendingByEvent: ReadonlyMap<InventoryEventDraft | InventoryCommittedEvent, InventoryPendingHistoricalAssertion>;
}

/** Inputs for moving eligible earlier related facts ahead of a later resource conflict. */
interface BringForwardHistoricalPredecessorsInput {
   /** Only facts already recorded at this repair can be its displaced predecessors. */
   readonly durableOrder: number;
  /** Mutable replay entry sequence ordered up to the current effective point. */
  readonly target: InventoryHistoricalReplayEntry[];
  /** First later resource conflict or ordinary tie blocking direct insertion. */
  readonly firstLater: number;
  /** Effective physical cutoff for facts and their explicit-anchor tie rule. */
  readonly occurredAt: number;
  /** Normalized resource dependency keys shared with the assertion being inserted. */
  readonly dependencies: ReadonlySet<string>;
  /** Pending assertions eligible at an explicit tie where ordinary peers remain after the anchor. */
  readonly anchoredTieAssertions?: ReadonlySet<InventoryEventDraft | InventoryCommittedEvent>;
  /** Explicit anchor event identity that must be included when moving left-side conflicts. */
  readonly requiredAnchorEventId?: string;
  /** Original anchor index, before which relevant ordinary ties retain their precedence. */
  readonly ordinaryTieBeforeIndex?: number;
  /** Restrict equal-time funding seeds to earlier authored priority while retaining required anchors. */
  readonly callerBoundary?: InventoryHistoricalCallerBoundary;
}

/** Move earlier related facts and their earlier predecessors ahead of the first later dependency. */
function bringForwardHistoricalPredecessors({
  durableOrder,
  target,
  firstLater,
  occurredAt,
  dependencies,
  anchoredTieAssertions,
  requiredAnchorEventId,
  ordinaryTieBeforeIndex,
  callerBoundary,
}: BringForwardHistoricalPredecessorsInput): number {
  /** Events already ordered before the insertion slice satisfy anchor prerequisites immediately. */
  const priorEventIds = new Set<string>();
  for (let index = 0; index < firstLater; index += 1) {
    priorEventIds.add(target[index]!.event.eventId);
  }
  /** Equal-time retained facts stay behind an ordinary tie that can already fund them. */
  const ordinaryTieBoundary = anchoredTieAssertions !== undefined &&
    isOrdinaryHistoricalTie(target[firstLater]!, occurredAt, anchoredTieAssertions);
  /** Earlier facts can be connected through ordinary keys or already-selected anchors. */
  const keysByIndex = new Map<number, readonly string[]>();
  /** Eligible earlier facts indexed by dependency key, including explicitly anchored supplies. */
  const indexesByKey = new Map<string, number[]>();
  /** Disjoint ordinary ties available only as prerequisites of a moved entry's own anchor. */
  const ordinaryTieIndexesByKey = new Map<string, number[]>();
  /** Each ordinary tie is considered once per resource as selected anchor boundaries advance. */
  const nextOrdinaryTieByKey = new Map<string, number>();
  /** Eligible in-slice positions by event id so anchored supplies can pull their anchor chain. */
  const eligibleIndexByEventId = new Map<string, number>();
  for (let index = firstLater; index < target.length; index += 1) {
    const entry = target[index]!;
    const { event } = entry;
     // A subsequent ordinary command was applied to the repaired state. Moving it before
     // the conflict would retroactively change that command's published result on rebuild.
     if ("recordSequence" in event && event.recordSequence > durableOrder) continue;
     if (!historicalEntryOccurredBy(entry, occurredAt)) continue;
    // Only strictly earlier facts may cross an ordinary tie fixed by the requested anchor.
    if (ordinaryTieBoundary && entry.effectiveOccurredAtEpochMs === occurredAt) continue;
    // An embedded tie may be required by an earlier caller's own anchor chain.
    if (index === firstLater && callerBoundary === undefined) continue;
    const keys = historicalEntryDependencyKeys(entry);
    // An ordinary tie after the requested anchor cannot fund the assertion through another fact's anchor chain.
    const ordinaryTieAfterAnchor = anchoredTieAssertions !== undefined &&
      (ordinaryTieBeforeIndex === undefined || index >= ordinaryTieBeforeIndex) &&
      isOrdinaryHistoricalTie(entry, occurredAt, anchoredTieAssertions);
    if (ordinaryTieAfterAnchor && event.eventId !== requiredAnchorEventId &&
        keys.some(
          /** Check whether this tied fact can change the requested assertion's stock or placement. */
          (key) => dependencies.has(key)
        )) {
      continue;
    }
    keysByIndex.set(index, keys);
    eligibleIndexByEventId.set(event.eventId, index);
    if (callerBoundary !== undefined && !ordinaryTieAfterAnchor && entry.effectiveOccurredAtEpochMs === occurredAt) {
      const sourcePending = callerBoundary.pendingByEvent.get(event);
      // Later callers cannot seed funding, but remain available as explicit prerequisites.
      if (sourcePending === undefined || comparePendingHistoricalAssertion(sourcePending, callerBoundary.pending) >= 0) continue;
    }
    // Ties after the requested anchor enter only through a selected predecessor's earlier funding.
    const resourceIndexes = ordinaryTieAfterAnchor ? ordinaryTieIndexesByKey : indexesByKey;
    for (const key of keys) {
      const indexes = resourceIndexes.get(key);
      if (indexes === undefined) resourceIndexes.set(key, [index]);
      else indexes.push(index);
    }
  }
  /** Expand reached dependency keys while keeping anchored supplies contingent on eligible anchors. */
  const reached = new Set(dependencies);
  const pendingKeys = [...reached];
  /** Eligible suffix entries, including their anchors, selected to move before the blocking fact. */
  const predecessors = new Set<number>();
  /** Failed chains remain blocked within this fixed insertion boundary and eligibility map. */
  const blockedIndexes = new Set<number>();
  /** Resolve an eligible anchor prerequisite chain, returning in-slice anchors or undefined if blocked. */
  function resolveAnchorChain(startIndex: number): number[] | undefined {
    const chain: number[] = [];
    const seen = new Set<number>([startIndex]);
    let anchorId = target[startIndex]!.afterEventId;
    while (anchorId !== undefined) {
      if (priorEventIds.has(anchorId)) break;
      const anchorIndex = eligibleIndexByEventId.get(anchorId);
      if (anchorIndex === undefined || seen.has(anchorIndex) || blockedIndexes.has(anchorIndex)) {
        for (const blockedIndex of seen) blockedIndexes.add(blockedIndex);
        return undefined;
      }
      // Selected predecessors already admitted the entire required chain.
      if (predecessors.has(anchorIndex)) break;
      seen.add(anchorIndex);
      chain.push(anchorIndex);
      anchorId = target[anchorIndex]!.afterEventId;
    }
    return chain;
  }
  /** Select one predecessor and its anchor prerequisites, enqueueing newly reached resource keys. */
  function selectPredecessor(index: number): void {
    if (predecessors.has(index) || blockedIndexes.has(index)) return;
    const anchorChain = resolveAnchorChain(index);
    if (anchorChain === undefined) return;
    const batch = [index, ...anchorChain];
    for (const selectedIndex of batch) {
      if (predecessors.has(selectedIndex)) continue;
      predecessors.add(selectedIndex);
      for (const dependency of keysByIndex.get(selectedIndex) ?? []) {
        if (reached.has(dependency)) continue;
        reached.add(dependency);
        pendingKeys.push(dependency);
      }
      const ownAnchorId = target[selectedIndex]!.afterEventId;
      const ownAnchorIndex = ownAnchorId === undefined ? undefined : eligibleIndexByEventId.get(ownAnchorId);
      if (ownAnchorIndex === undefined) continue;
      for (const dependency of keysByIndex.get(selectedIndex) ?? []) {
        const tiedIndexes = ordinaryTieIndexesByKey.get(dependency);
        if (tiedIndexes === undefined) continue;
        let next = nextOrdinaryTieByKey.get(dependency) ?? 0;
        while (next < tiedIndexes.length && tiedIndexes[next]! < ownAnchorIndex) {
          const tiedIndex = tiedIndexes[next++]!;
          nextOrdinaryTieByKey.set(dependency, next);
          // Ordinary retained facts have no embedded anchor, so this selection cannot recurse into another chain.
          selectPredecessor(tiedIndex);
        }
      }
    }
  }
  if (requiredAnchorEventId !== undefined) {
    const requiredAnchorIndex = eligibleIndexByEventId.get(requiredAnchorEventId);
    if (requiredAnchorIndex !== undefined) selectPredecessor(requiredAnchorIndex);
  }
  while (pendingKeys.length > 0) {
    const key = pendingKeys.pop()!;
    for (const index of indexesByKey.get(key) ?? []) selectPredecessor(index);
  }
  if (predecessors.size === 0) return 0;

  /** Selected entries collected in their retained order before prerequisite ordering. */
  const earlier: InventoryHistoricalReplayEntry[] = [];
  /** Unselected suffix entries that stay after the inserted assertion. */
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
    earlier[left]!.effectiveOccurredAtEpochMs -
    earlier[right]!.effectiveOccurredAtEpochMs;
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

/** Replay entries and additional ordinary prerequisites that constrain their order. */
interface OrderHistoricalPredecessorsInput {
  /** Replay entries whose in-slice anchors must precede their dependents. */
  readonly selectedEntries: readonly InventoryHistoricalReplayEntry[];
  /** Explicit anchor being moved when the assertion names one. */
  readonly requiredAnchorEventId: string | undefined;
  /** Ordinary same-time facts that must still precede the explicit anchor. */
  readonly ordinaryTiesBeforeAnchor: readonly string[];
}

/** Order replay entries by occurrence time while retaining in-slice anchor dependencies. */
function orderHistoricalPredecessors({
  selectedEntries: earlier, requiredAnchorEventId, ordinaryTiesBeforeAnchor,
}: OrderHistoricalPredecessorsInput): readonly InventoryHistoricalReplayEntry[] {
  /** Resolve explicit anchor identities to indexes within the selected slice. */
  const indexByEventId = new Map<string, number>();
  for (let index = 0; index < earlier.length; index += 1) {
    indexByEventId.set(earlier[index]!.event.eventId, index);
  }
  /** Direct prerequisite edges between the selected physical facts. */
  const dependentsByIndex = new Map<number, number[]>();
  /** Unemitted prerequisite counts that determine when each selected entry becomes ready. */
  const inDegree = new Array<number>(earlier.length).fill(0);
  /** Add one explicit prerequisite edge among selected facts. */
  function addDependency(predecessorIndex: number, dependentIndex: number): void {
    inDegree[dependentIndex] = inDegree[dependentIndex]! + 1;
    const dependents = dependentsByIndex.get(predecessorIndex);
    if (dependents === undefined) dependentsByIndex.set(predecessorIndex, [dependentIndex]);
    else dependents.push(dependentIndex);
  }
  for (let index = 0; index < earlier.length; index += 1) {
    const { afterEventId } = earlier[index]!;
    if (afterEventId === undefined) continue;
    const predecessorIndex = indexByEventId.get(afterEventId);
    if (predecessorIndex !== undefined && predecessorIndex !== index) addDependency(predecessorIndex, index);
  }
  const anchorIndex = requiredAnchorEventId === undefined ? undefined : indexByEventId.get(requiredAnchorEventId);
  if (anchorIndex !== undefined) {
    for (const eventId of ordinaryTiesBeforeAnchor) addDependency(indexByEventId.get(eventId)!, anchorIndex);
  }
  if (dependentsByIndex.size === 0) {
    const sorted = [...earlier];
    sorted.sort(
      /** Keep the collected durable/anchor order for equal occurrences. */
      (left, right) => left.effectiveOccurredAtEpochMs - right.effectiveOccurredAtEpochMs
    );
    return sorted;
  }
  /** Ready selected indexes ordered by physical time and retained tie order. */
  const readyHeap: number[] = [];
  for (let index = 0; index < earlier.length; index += 1) {
    if (inDegree[index] === 0) pushHistoricalReadyIndex(readyHeap, earlier, index);
  }
  const ordered: InventoryHistoricalReplayEntry[] = [];
  for (
    let chosenIndex = popHistoricalReadyIndex(readyHeap, earlier);
    chosenIndex !== undefined;
    chosenIndex = popHistoricalReadyIndex(readyHeap, earlier)
  ) {
    ordered.push(earlier[chosenIndex]!);
    for (const dependentIndex of dependentsByIndex.get(chosenIndex) ?? []) {
      const nextDegree = inDegree[dependentIndex]! - 1;
      inDegree[dependentIndex] = nextDegree;
      if (nextDegree === 0) pushHistoricalReadyIndex(readyHeap, earlier, dependentIndex);
    }
  }
  if (ordered.length < earlier.length) {
    for (let index = 0; index < earlier.length; index += 1) {
      if ((inDegree[index] ?? 0) > 0) ordered.push(earlier[index]!);
    }
  }
  return ordered;
}

/** Stock-only facts share this value so unchanged replay views stay recognizably unchanged. */
const noPlacementChanges: readonly import("./placement.js").InventoryPlacementChange[] = [];

/** Reconcile graph-only later intents after corrected/late earlier history changes. */
export function reconcileInventoryHistoricalGraphEvents(
  effectiveEvents: readonly InventoryCommittedEvent[]
): readonly InventoryCommittedEvent[] {
  const reconciled: InventoryCommittedEvent[] = [];
  const parentByNodeId = new Map<string, string>();
  const relationCreatorById = new Map<string, string>();
  let nextSequence = 1;
  for (const event of effectiveEvents) {
    const placementChanges = reconcileHistoricalPlacementChanges(
      event.placementChanges ?? noPlacementChanges,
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
        traceabilityChanges.length === 0) ||
      (event.kind === InventoryEventKind.PlacementNodeMetadata &&
        (event.placementNodeDefinitions?.length ?? 0) === 0) ||
      (event.kind === InventoryEventKind.LotMetadata &&
        (event.lotDefinitions?.length ?? 0) === 0)
    ) {
      // Empty metadata repeats remain available as anchors until insertion has resolved their boundaries.
      continue;
    }
    // A redundant move may still establish durable placement-node metadata.
    const kind = redundantPlacement
      ? InventoryEventKind.PlacementNodeMetadata
      : event.kind;
    // Replay views share immutable payloads; the projection owns validation and durable copies.
    reconciled.push({
      ...event,
      kind,
      placementChanges,
      traceabilityChanges,
      recordSequence: nextSequence,
    });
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

/** True when any same-schema axis reaches a deeper shortage, without narrowing private totals. */
function historicalDeficitMagnitudeIncreased(
  earlier: InventoryMeasurementTotals,
  proposed: InventoryMeasurementTotals
): boolean {
  for (const [axisId, total] of proposed) {
    const previous = earlier.get(axisId);
    const difference = { minor: total.minor, decimals: total.decimals };
    if (previous !== undefined) addExactQuantityDigits(difference, -previous.minor, previous.decimals);
    if (difference.minor > 0n) return true;
  }
  return false;
}

/** Keep exact per-axis peaks while sharing unchanged private shortage values. */
function historicalMaximumDeficitMeasurements(
  earlier: InventoryMeasurementTotals,
  proposed: InventoryMeasurementTotals
): InventoryMeasurementTotals {
  /** Allocate another axis map only when a later effect increases a peak or introduces an axis. */
  let maximum: InventoryMeasurementTotals | undefined;
  for (const [axisId, total] of proposed) {
    const previous = earlier.get(axisId);
    if (previous !== undefined) {
      const difference = { minor: total.minor, decimals: total.decimals };
      addExactQuantityDigits(difference, -previous.minor, previous.decimals);
      if (difference.minor <= 0n) continue;
    }
    maximum ??= new Map(earlier);
    maximum.set(axisId, total);
  }
  return maximum ?? earlier;
}

/** Private interval evidence whose peak may exceed the public quantity storage range. */
interface InventoryWorkingHistoricalDeficitInterval extends Omit<InventoryHistoricalDeficitInterval, "maximumDeficit"> {
  /** Exact per-axis peak, narrowed only when newly exposed shortage must be returned. */
  maximumDeficit: InventoryMeasurementTotals;
  /** Frozen primary axis needed when materializing the public measurement vector. */
  readonly primaryAxisId: string;
}

/** One exact negative balance and the proposed interval to which it belongs. */
interface InventoryHistoricalDeficitCoverage {
  /** Positive missing working digits for each measured axis at this point. */
  readonly measurements: InventoryMeasurementTotals;
  /** Opening identity used only to report the interval containing new exposure. */
  readonly startedByEventId: string;
}

/** A shortage change at an effective occurrence boundary; absence means the shortage closed. */
interface InventoryHistoricalDeficitCoverageStep {
  /** Effective physical time of this balance change. */
  readonly occurredAtEpochMs: number;
  /** Exact shortage after this effect, absent when every axis is nonnegative. */
  readonly deficit?: InventoryHistoricalDeficitCoverage;
}

/** Private intervals and shortage changes derived by the same exact balance walk. */
interface InventoryHistoricalDeficitAnalysis {
  /** Working summaries retaining their actual opening and closing event identities. */
  readonly intervals: readonly InventoryWorkingHistoricalDeficitInterval[];
  /** Chronological shortage changes grouped by complete stock position, including item revision. */
  readonly coverageByPosition: ReadonlyMap<string, readonly InventoryHistoricalDeficitCoverageStep[]>;
  /** Stock coverage around each movement of a balance changed by the proposal. */
  readonly coverageByMovement: ReadonlyMap<string, InventoryHistoricalMovementCoverage>;
}

/** Whether stock or shortage surrounded one movement, independent of the exact surplus. */
interface InventoryHistoricalMovementCoverage {
  /** Movement whose coverage is described. */
  readonly eventId: string;
  /** Comparable coverage immediately before and after the movement. */
  readonly coverage: string;
}

/** Reduce an exact balance to the facts that can change what a later movement meant. */
function inventoryBalanceCoverage(balance: InventoryMeasurementTotals | undefined, primaryAxisId: string): string {
  if (balance === undefined) return "";
  /** One entry per short axis. */
  const shortages: string[] = [];
  for (const [axisId, { minor, decimals }] of balance) {
    if (minor >= 0n) continue;
    /** Shortage has one spelling regardless of trailing decimal zeros. */
    let digits = minor;
    let scale = decimals;
    while (scale > 0 && digits % 10n === 0n) {
      digits /= 10n;
      scale--;
    }
    shortages.push(JSON.stringify([axisId, String(digits), scale]));
  }
  // Totals keep axes in first-use order, which can differ between two histories with the same balance.
  if (shortages.length > 1) shortages.sort();
  return ((balance.get(primaryAxisId)?.minor ?? 0n) > 0n ? "+" : "") + shortages.join("");
}

/** Actual and proposed shortage walks for one correction or historical insertion. */
interface NewHistoricalDeficitIntervalsInput {
  /** Retained historical shortage coverage before the proposal. */
  readonly actual: InventoryHistoricalDeficitAnalysis;
  /** Proposed shortage coverage and the intervals whose exposure must be classified. */
  readonly proposed: InventoryHistoricalDeficitAnalysis;
}

/** Find newly exposed intervals at working precision before checking policy or narrowing public evidence. */
function newHistoricalDeficitIntervals({ actual, proposed }: NewHistoricalDeficitIntervalsInput): readonly InventoryWorkingHistoricalDeficitInterval[] {
  /** Proposed opening identities with a deeper or newly extended shortage, grouped by position. */
  const exposedByPosition = new Map<string, Set<string>>();
  for (const [positionId, proposedSteps] of proposed.coverageByPosition) {
    /** Retained changes for this same complete position; an absent history offers no shortage coverage. */
    const actualSteps = actual.coverageByPosition.get(positionId) ?? [];
    /** Each actual change is consumed once while the proposed changes advance in time. */
    let actualIndex = 0;
    /** Actual coverage continuing between occurrence boundaries. */
    let actualCurrent: InventoryHistoricalDeficitCoverage | undefined;
    /** Proposed coverage continuing between occurrence boundaries. */
    let proposedCurrent: InventoryHistoricalDeficitCoverage | undefined;
    /** Opening identities local to this position that contain newly exposed shortage. */
    const exposedStarts = new Set<string>();
    /** Mark an actual proposed shortage only when retained coverage cannot contain every axis. */
    function compareCoverage(deficit: InventoryHistoricalDeficitCoverage | undefined, available: InventoryMeasurementTotals | undefined): void {
      if (deficit !== undefined && (available === undefined || historicalDeficitMagnitudeIncreased(available, deficit.measurements))) {
        exposedStarts.add(deficit.startedByEventId);
      }
    }
    /** Consume one actual time boundary, retaining its intra-boundary peak and its ending balance separately. */
    function takeActualTime(): InventoryMeasurementTotals | undefined {
      const first = actualSteps[actualIndex];
      // At the end of the recorded changes, the last balance continues without a new boundary.
      if (first === undefined) return actualCurrent?.measurements;
      /** Largest deficit touched within this occurrence boundary, including its entering balance. */
      let peak = actualCurrent?.measurements;
      /** Next retained change within the same occurrence boundary. */
      let step: InventoryHistoricalDeficitCoverageStep | undefined = first;
      while (step !== undefined && step.occurredAtEpochMs === first.occurredAtEpochMs) {
        actualCurrent = step.deficit;
        if (actualCurrent !== undefined) peak = peak === undefined ? actualCurrent.measurements
          : historicalMaximumDeficitMeasurements(peak, actualCurrent.measurements);
        actualIndex += 1;
        step = actualSteps[actualIndex];
      }
      return peak;
    }
    /** Proposed changes are already chronological; equal-time effects retain their established order. */
    let proposedIndex = 0;
    /** Next proposed change, advanced once after its coverage comparison. */
    let proposedStep = proposedSteps[proposedIndex];
    while (proposedStep !== undefined) {
      const occurredAt = proposedStep.occurredAtEpochMs;
      /** Next retained change that may tighten coverage before the proposal changes again. */
      let actualStep = actualSteps[actualIndex];
      while (actualStep !== undefined && actualStep.occurredAtEpochMs < occurredAt) {
        takeActualTime();
        compareCoverage(proposedCurrent, actualCurrent?.measurements);
        actualStep = actualSteps[actualIndex];
      }
      // A transient shortage at a tied occurrence is bounded by that time's actual peak;
      // a shortage continuing beyond the tie must also fit the actual ending balance.
      const availableAtTime = actualStep?.occurredAtEpochMs === occurredAt
        ? takeActualTime() : actualCurrent?.measurements;
      while (proposedStep !== undefined && proposedStep.occurredAtEpochMs === occurredAt) {
        proposedCurrent = proposedStep.deficit;
        compareCoverage(proposedCurrent, availableAtTime);
        proposedIndex += 1;
        proposedStep = proposedSteps[proposedIndex];
      }
      compareCoverage(proposedCurrent, actualCurrent?.measurements);
    }
    // An open proposed interval cannot outlive an actual closure or deepen after a later actual receipt.
    while (proposedCurrent !== undefined && actualIndex < actualSteps.length) {
      takeActualTime();
      compareCoverage(proposedCurrent, actualCurrent?.measurements);
    }
    if (exposedStarts.size !== 0) exposedByPosition.set(positionId, exposedStarts);
  }
  /** Policy needs opening identities and exact exposure, even when a rejected peak cannot be stored. */
  const intervals: InventoryWorkingHistoricalDeficitInterval[] = [];
  for (const interval of proposed.intervals) {
    if (exposedByPosition.get(inventoryStockPositionIdentity(interval.position))?.has(interval.startedByEventId) !== true) continue;
    intervals.push(interval);
  }
  return intervals;
}

/** Derive exact working intervals and coverage changes without manufacturing missing stock. */
function inventoryHistoricalDeficitIntervals(
  { events, occurrenceByEventId }: InventoryHistoricalSequence,
  /** Balances touched by a changed assertion. */
  watched: ReadonlySet<string>,
  openings: InventoryHistoricalOpenings | undefined,
): InventoryHistoricalDeficitAnalysis {
  /** Private chronological prefixes can be wider than any retained or final stock balance. */
  const balances = new Map<string, InventoryMeasurementTotals>();
  for (const [identity, opening] of openings?.balances ?? []) {
    if (opening !== undefined) balances.set(identity, inventoryMeasurementTotalsFromVector(opening));
  }
  /** Compare only movements of changed balances; every other balance is identical. */
  const coverageByMovement = new Map<string, InventoryHistoricalMovementCoverage>();
  /** One private interval per position, retaining its original opening evidence. */
  const open = new Map<string, InventoryWorkingHistoricalDeficitInterval>();
  /** Closed intervals followed by still-open intervals before stable ordering. */
  const result: InventoryWorkingHistoricalDeficitInterval[] = [];
  /** Retain only shortage changes, reusing the magnitudes already needed by interval summaries. */
  const coverageByPosition = new Map<string, InventoryHistoricalDeficitCoverageStep[]>();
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
      // A selected history omits the other legs' balances, which this proposal cannot change.
      if (openings !== undefined && !openings.balances.has(identity)) continue;
      const primaryAxisId = effect.measurementsDelta.primary.axisId;
      const compared = watched.has(identity);
      const previous = compared ? inventoryBalanceCoverage(balances.get(identity), primaryAxisId) : "";
      const next: InventoryMeasurementTotals = balances.get(identity) ?? new Map();
      addInventoryMeasurementTotals(next, effect.measurementsDelta);
      const empty = inventoryMeasurementTotalsAreZero(next);
      if (empty) balances.delete(identity);
      else balances.set(identity, next);
      // Both histories share this occurrence prefix, so only its closing balance matters.
      if (openings !== undefined && occurredAtEpochMs < openings.changesFromEpochMs) continue;
      if (compared) coverageByMovement.set(event.eventId + "\n" + identity, {
        eventId: event.eventId, coverage: previous + "\n" + inventoryBalanceCoverage(empty ? undefined : next, primaryAxisId),
      });
      // A shortage opens or remains open while any accumulated axis is negative.
      let negative = false;
      for (const { minor } of next.values()) {
        if (minor < 0n) {
          negative = true;
          break;
        }
      }
      const current = open.get(identity);
      /** Exact coverage after this effect, absent when the open shortage closes. */
      let coverage: InventoryHistoricalDeficitCoverage | undefined;
      if (negative) {
        /** Shortage evidence records only each axis's missing magnitude, never a positive surplus. */
        const shortage: InventoryMeasurementTotals = new Map();
        for (const [axisId, total] of next) {
          shortage.set(axisId, { ...total, minor: total.minor < 0n ? -total.minor : 0n });
        }
        coverage = { measurements: shortage, startedByEventId: current?.startedByEventId ?? event.eventId };
        if (current === undefined) {
          open.set(identity, {
            itemRevisionId: effect.itemRevisionId,
            position: effect.position,
            maximumDeficit: shortage,
            primaryAxisId: effect.measurementsDelta.primary.axisId,
            startedByEventId: event.eventId,
            startedAtEpochMs: occurredAtEpochMs,
          });
        } else {
          current.maximumDeficit = historicalMaximumDeficitMeasurements(
            current.maximumDeficit,
            shortage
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
      if (negative || current !== undefined) {
        let steps = coverageByPosition.get(identity);
        if (steps === undefined) coverageByPosition.set(identity, steps = []);
        steps.push({ occurredAtEpochMs, ...(coverage === undefined ? {} : { deficit: coverage }) });
      }
    }
  }
  for (const interval of open.values()) result.push(interval);
  result.sort(compareHistoricalDeficitInterval);
  return { intervals: result, coverageByPosition, coverageByMovement };
}

/** Stable historical-deficit ordering. */
function compareHistoricalDeficitInterval(
  left: InventoryWorkingHistoricalDeficitInterval,
  right: InventoryWorkingHistoricalDeficitInterval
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

/** Old and new meaning of one changed effective assertion; an absent side was added or omitted. */
type InventoryChangedHistoricalEvent = readonly [InventoryCommittedEvent | undefined, InventoryCommittedEvent | undefined];

/** Pair every added, omitted, re-timed or rewritten assertion by its stable event identity. */
function inventoryChangedHistoricalEvents(
  actual: InventoryHistoricalSequence,
  proposed: InventoryHistoricalSequence,
): ReadonlyMap<string, InventoryChangedHistoricalEvent> {
  const changed = new Map<string, InventoryChangedHistoricalEvent>();
  const actualById = new Map<string, InventoryCommittedEvent>();
  for (const event of actual.events) actualById.set(event.eventId, event);
  for (const after of proposed.events) {
    const before = actualById.get(after.eventId);
    actualById.delete(after.eventId);
    if (before === undefined || !inventoryHistoricalEventsMatch(before, after, actual, proposed)) {
      changed.set(after.eventId, [before, after]);
    }
  }
  for (const [eventId, before] of actualById) changed.set(eventId, [before, undefined]);
  return changed;
}

/** Compare intent and effective occurrence, using shared retained payloads before hashing them. */
function inventoryHistoricalEventsMatch(
  before: InventoryCommittedEvent,
  after: InventoryCommittedEvent,
  actual: InventoryHistoricalSequence,
  proposed: InventoryHistoricalSequence,
): boolean {
  if ((actual.occurrenceByEventId.get(before.eventId) ?? before.occurredAtEpochMs) !==
      (proposed.occurrenceByEventId.get(after.eventId) ?? after.occurredAtEpochMs)) return false;
  /** Both views spread the same immutable event unless an assertion or its graph edges changed. */
  let shared = true;
  for (const key of Object.keys(after) as (keyof InventoryCommittedEvent)[]) {
    if (before[key] !== after[key] && key !== "recordSequence" && key !== "operationId") {
      shared = false;
      break;
    }
  }
  const beforeOperationId = actual.operationIds.get(before.eventId) ?? before.operationId;
  const afterOperationId = proposed.operationIds.get(after.eventId) ?? after.operationId;
  if (shared && beforeOperationId === afterOperationId &&
      Object.keys(before).length === Object.keys(after).length) return true;
  return inventoryHistoricalIntentFingerprint(before, actual.operationIds) ===
    inventoryHistoricalIntentFingerprint(after, proposed.operationIds);
}

/** Cohort identities named by changed effective assertions before or after repair. */
function inventoryChangedHistoricalWhereaboutsIds(
  changed: ReadonlyMap<string, readonly (InventoryEventDraft | undefined)[]>
): readonly string[] {
  const result = new Set<string>();
  for (const versions of changed.values()) {
    for (const event of versions) {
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

/** Compare physical intent without publisher receipts or temporary reducer operation aliases. */
function inventoryHistoricalIntentFingerprint(
  event: InventoryCommittedEvent,
  originalOperationIds: ReadonlyMap<string, string>,
): string {
  const { operationReplay: _operationReplay, ...intent } = event;
  const operationId = originalOperationIds.get(event.eventId);
  if (operationId !== undefined) intent.operationId = operationId;
  return inventoryEventIntentFingerprint(intent);
}


/** A definition-only edit has identical physical effects, order, shortage coverage and opening layers. */
export function inventoryDefinitionCorrectionOutcome(
  rootId: string, active: InventoryEventDraft, replacement: InventoryEventDraft,
): InventoryHistoricalOutcome {
  const changed = inventoryEventIntentFingerprint(active) !== inventoryEventIntentFingerprint(replacement);
  return {
    delta: { stockEffects: [], restatedPositions: [], positiveLayerProvenanceOverrides: [], placementChanges: [], traceabilityChanges: [] },
    impact: { affectedEventIds: changed ? [rootId] : [], deficits: [],
      whereaboutsIds: changed ? inventoryChangedHistoricalWhereaboutsIds(new Map([[rootId, [active]]])) : [] },
  };
}
