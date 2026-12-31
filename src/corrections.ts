import { compareInventoryIdentityText } from "./ordering.js";
import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import { inventoryIntentFingerprint } from "./canonical.js";
import {
  inventoryEventIdForOperation,
  type InventoryCommandHeader,
} from "./commands.js";
import {
  InventoryEventKind,
  InventoryTraceabilityRelationAction,
  defineInventoryEvent,
  type InventoryEventDraft,
  type InventoryPositiveLayerProvenanceOverride,
  type InventoryStockEffect,
  type InventoryTraceabilityRelationChange,
} from "./events.js";
import {
  inventoryMeasurementsAreZero,
  inventoryMeasurementsFingerprint,
  subtractInventoryMeasurements,
  zeroInventoryMeasurements,
} from "./measurements.js";
import {
  inventoryStockPositionIdentity,
  type InventoryStockPosition,
} from "./model.js";
import {
  InventoryDeficitPolicy,
  type InventoryProjectionState,
} from "./projection.js";
import type {
  InventoryPlacementChange,
  InventoryPlacementRelation,
} from "./placement.js";
import {
  inventoryTraceabilityRelationIdentity,
  type InventoryTraceabilityRelation,
  type InventoryTraceabilityState,
} from "./traceability.js";
import { inventorySparseRecordValue } from "./sparse-record.js";
import {
  InventoryHistoricalReplayConflictError,
  replayInventoryHistoricalScenario,
  type InventoryHistoricalSource,
} from "./historical-replay.js";

/** Inputs for replacing one retained event assertion without deleting/revising history. */
export type CreateInventoryCorrectionInput = InventoryCommandHeader & InventoryHistoricalSource & {
  /** Frozen catalogue used to validate original replacement semantics. */
  readonly catalog: InventoryCatalogLookup;
  /** Earlier committed event whose current meaning is wrong/incomplete. */
  readonly correctsEventId: string;
  /** Fully declarative replacement event, or omission when the root assertion never happened. */
  readonly replacement?: InventoryEventDraft;
};

/**
 * Create one append-only correction delta.
 * Original history remains; current stock/reversible relations move from original result to replacement result.
 */
export function createInventoryCorrectionEvent(
  input: CreateInventoryCorrectionInput,
  deficitPolicy: InventoryDeficitPolicy = InventoryDeficitPolicy.Record
): InventoryEventDraft {
  const correctionReason = input.reason;
  if (correctionReason === undefined || correctionReason.trim().length === 0) {
    throw new Error("Inventory correction needs an explicit reason.");
  }
  const original = input.historyEvents !== undefined
    ? input.historyEvents.find(
        /** Embedded assertion identities are never independent correction roots. */
        (event) => event.eventId === input.correctsEventId
      )
    : inventorySparseRecordValue(input.projection.events, input.correctsEventId);
  if (original === undefined) {
    throw new Error(
      `Correction target event '${input.correctsEventId}' does not exist.`
    );
  }
  if (original.kind === InventoryEventKind.Correction) {
    throw new Error(
      "Correction must name the retained root event, not a correction event."
    );
  }
  if (original.kind === InventoryEventKind.CatalogPublication) {
    throw new Error(
      "Catalogue publication is append-only definition history; publish a later retained catalogue instead of correcting it."
    );
  }
  if (original.kind === InventoryEventKind.HistoricalRepair) {
    throw new Error(
      "Historical-repair envelopes are superseded through recordHistorical assertion omission/replacement, not generic correction."
    );
  }
  if (original.transferLifecycle !== undefined) {
    throw new Error(
      "Physical transfer lifecycle events cannot be corrected through generic event replacement; use transfer lifecycle commands instead."
    );
  }
  if (input.occurredAtEpochMs < original.occurredAtEpochMs) {
    throw new Error(
      "Inventory correction cannot occur before the retained root event."
    );
  }
  /** Every correction is indexed under its root, including zero-delta supersessions. */
  let currentCorrectionEventId: string | undefined;
  if (input.historyEvents !== undefined) {
    let latestSequence = 0;
    for (const event of input.historyEvents) {
      if (event.correction?.correctsEventId === input.correctsEventId && event.recordSequence > latestSequence) {
        latestSequence = event.recordSequence;
        currentCorrectionEventId = event.eventId;
      }
    }
  } else {
    currentCorrectionEventId = inventorySparseRecordValue(
      input.projection.correctionEventIdByCorrectedEventId, input.correctsEventId
    );
  }
  if (input.replacement?.kind === InventoryEventKind.Correction) {
    throw new Error(
      "Correction replacement must be a normal event assertion, not another correction."
    );
  }
  if (input.replacement?.kind === InventoryEventKind.CatalogPublication) {
    throw new Error(
      "Correction replacement cannot be a catalogue publication; publish retained definitions separately."
    );
  }
  if (input.replacement?.kind === InventoryEventKind.HistoricalRepair) {
    throw new Error(
      "Correction replacement cannot be a historical-repair envelope."
    );
  }
  if (input.replacement?.transferLifecycle !== undefined) {
    throw new Error(
      "Generic correction replacement cannot introduce physical transfer lifecycle truth."
    );
  }
  const replacement =
    input.replacement === undefined
      ? undefined
      : defineInventoryEvent({
          catalog: input.catalog,
          event: input.replacement,
        });
  if (replacement !== undefined && replacement.occurredAtEpochMs > original.recordedAtEpochMs) {
    throw new Error(
      "Inventory correction replacement cannot occur after the retained root event was durably recorded."
    );
  }
  if (input.replayed instanceof InventoryHistoricalReplayConflictError) throw input.replayed;
  let outcome = input.replayed;
  if (outcome === undefined) {
    const replay = replayInventoryHistoricalScenario({
      catalog: input.catalog,
      deficitPolicy,
      rootReplacement: {
        rootEventId: original.eventId,
        ...(replacement === undefined ? {} : { replacement }),
      },
      ...(input.historyEvents !== undefined
        ? { projection: input.projection, sourceEvents: input.historyEvents }
        : { projection: input.projection }),
    });
    outcome = {
      delta: createInventoryProjectionDelta(replay.actualProjection, replay.projection, replay.actualTraceability),
      impact: replay.impact,
    };
  }
  const { delta, impact } = outcome;
  const sourcePartyId = input.sourcePartyId ?? replacement?.sourcePartyId;
  const destinationPartyId =
    input.destinationPartyId ?? replacement?.destinationPartyId;
  return defineInventoryEvent({
    catalog: input.catalog,
    event: {
      eventId: inventoryEventIdForOperation(input.operationId),
      operationId: input.operationId,
      kind: InventoryEventKind.Correction,
      occurredAtEpochMs: input.occurredAtEpochMs,
      stockEffects: delta.stockEffects,
      positiveLayerProvenanceOverrides:
        delta.positiveLayerProvenanceOverrides,
      lotDefinitions: replacement?.lotDefinitions ?? [],
      placementNodeDefinitions: replacement?.placementNodeDefinitions ?? [],
      placementChanges: delta.placementChanges,
      traceabilityChanges: delta.traceabilityChanges,
      ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
      ...(sourcePartyId === undefined ? {} : { sourcePartyId }),
      ...(destinationPartyId === undefined ? {} : { destinationPartyId }),
      ...(input.sourceReference === undefined
        ? {}
        : { sourceReference: input.sourceReference }),
      reason: correctionReason,
      correction: {
        correctsEventId: input.correctsEventId,
        reason: correctionReason,
        ...(currentCorrectionEventId === undefined
          ? {}
          : { supersedesCorrectionEventId: currentCorrectionEventId }),
      },
      correctionReplacement: replacement ?? null,
      historicalImpact: delta.restatedPositions.length
        ? { ...impact, restatedPositions: delta.restatedPositions }
        : impact,
      metadata: {
        ...(input.metadata ?? {}),
        correctedKind: original.kind,
        replacementKind: replacement?.kind ?? "omit",
        ...(replacement === undefined
          ? {}
          : {
              replacementOccurredAtEpochMs: replacement.occurredAtEpochMs,
              replacementEventIntentId: replacement.eventId,
              replacementOperationIntentId: replacement.operationId,
            }),
      },
    },
  });
}

/** Complete current-projection delta shared by correction and historical-repair envelopes. */
export interface InventoryProjectionDelta {
  /** Selected balances whose decimal precision the signed delta cannot reproduce. */
  readonly restatedPositions: readonly InventoryStockPosition[];
  /** Signed current stock delta from actual to desired projection. */
  readonly stockEffects: readonly InventoryStockEffect[];
  /** Exact FIFO layer provenance replacements for touched current positions. */
  readonly positiveLayerProvenanceOverrides: readonly InventoryPositiveLayerProvenanceOverride[];
  /** Current topology changes not already derived from embodied stock movement. */
  readonly placementChanges: readonly InventoryPlacementChange[];
  /** Current reversible relation changes from actual to desired graph. */
  readonly traceabilityChanges: readonly InventoryTraceabilityRelationChange[];
}

/** Current state compared by one historical edit. Selected balances have no topology or graph of their own. */
export type InventoryProjectionDeltaState = Pick<InventoryProjectionState,
  "positions" | "positiveLayerStartedAtEpochMsByPositionId" | "placement" | "placementNodes" | "traceability">;

/** Derive one exact current-state delta without mutating either projection. */
export function createInventoryProjectionDelta(
  actual: InventoryProjectionDeltaState,
  desired: InventoryProjectionDeltaState,
  /** Published presence and durable creators apply only to edges changed between these replay projections. */
  actualTraceability: InventoryTraceabilityState = actual.traceability
): InventoryProjectionDelta {
  return {
    ...createCorrectionStockEffects(actual.positions, desired.positions),
    positiveLayerProvenanceOverrides:
      createCorrectionPositiveLayerProvenanceOverrides(actual, desired),
    placementChanges: createCorrectionPlacementChanges(
      actual.placement.relationByNodeId,
      desired.placement.relationByNodeId,
      /** Derive a parent from stock only while the corrected node remains embodied. */
      (nodeId) =>
        inventorySparseRecordValue(desired.placementNodes, nodeId)?.definition
          .embodiedBy !== undefined
    ),
    traceabilityChanges: createCorrectionTraceabilityChanges(
      actual.traceability.relations,
      desired.traceability.relations,
      actualTraceability.relations
    ),
  };
}

/** Replace FIFO positive-layer provenance so correction equals hypothetical retained-history replay. */
function createCorrectionPositiveLayerProvenanceOverrides(
  actual: InventoryProjectionDeltaState,
  desired: InventoryProjectionDeltaState
): readonly InventoryPositiveLayerProvenanceOverride[] {
  const identities = new Set<string>([
    ...Object.keys(actual.positiveLayerStartedAtEpochMsByPositionId),
    ...Object.keys(desired.positiveLayerStartedAtEpochMsByPositionId),
  ]);
  const orderedIdentities = [...identities];
  orderedIdentities.sort();
  const overrides: InventoryPositiveLayerProvenanceOverride[] = [];
  for (const identity of orderedIdentities) {
    const actualStartedAtEpochMs = actual.positiveLayerStartedAtEpochMsByPositionId[identity];
    const desiredStartedAtEpochMs =
      desired.positiveLayerStartedAtEpochMsByPositionId[identity];
    if (actualStartedAtEpochMs === desiredStartedAtEpochMs) continue;
    const position =
      desired.positions[identity]?.key ?? actual.positions[identity]?.key;
    if (position === undefined) {
      throw new Error(
        `Correction provenance position '${identity}' is missing from both projections.`
      );
    }
    overrides.push({
      position,
      ...(desiredStartedAtEpochMs === undefined
        ? {}
        : { startedAtEpochMs: desiredStartedAtEpochMs }),
    });
  }
  return overrides;
}

/** Create exact desired-current minus actual-current stock deltas. */
function createCorrectionStockEffects(
  actual: Readonly<Record<string, InventoryStockPosition>>,
  desired: Readonly<Record<string, InventoryStockPosition>>
): Pick<InventoryProjectionDelta, "stockEffects" | "restatedPositions"> {
  const restatedPositions: InventoryStockPosition[] = [];
  const positionIds = new Set<string>();
  for (const identity of Object.keys(actual)) positionIds.add(identity);
  for (const identity of Object.keys(desired)) positionIds.add(identity);
  const orderedPositionIds = [...positionIds];
  orderedPositionIds.sort();
  const effects: InventoryStockEffect[] = [];
  for (const identity of orderedPositionIds) {
    const actualPosition = actual[identity];
    const desiredPosition = desired[identity];
    const schema =
      desiredPosition?.measurements ?? actualPosition?.measurements;
    if (schema === undefined) continue;
    const actualMeasurements =
      actualPosition?.measurements ?? zeroInventoryMeasurements(schema);
    const desiredMeasurements =
      desiredPosition?.measurements ?? zeroInventoryMeasurements(schema);
    const delta = subtractInventoryMeasurements(
      desiredMeasurements,
      actualMeasurements
    );
    const unchanged = inventoryMeasurementsAreZero(delta);
    // Adding a signed delta preserves the greater scale. A zero delta is omitted entirely.
    if (actualPosition && desiredPosition) {
      const before = actualMeasurements.primary.quantity.decimals;
      const after = desiredMeasurements.primary.quantity.decimals;
      if (before > after || (unchanged && before < after) || desiredMeasurements.independent.some(
        /** Independent axes have their own precision. */
        (axis, index) => {
          const prior = actualMeasurements.independent[index]!.quantity.decimals;
          return prior > axis.quantity.decimals || (unchanged && prior < axis.quantity.decimals);
        }
      )) restatedPositions.push(desiredPosition);
    }
    if (unchanged) continue;
    if (delta.primary.quantity.amountMinor === 0) {
      throw new Error(
        "Inventory correction cannot change independent measurements without changing primary stock."
      );
    }
    const position = desiredPosition?.key ?? actualPosition?.key;
    if (position === undefined) continue;
    effects.push({
      itemRevisionId: position.itemRevisionId,
      position,
      measurementsDelta: delta,
      metadata: {
        correctionActual: inventoryMeasurementsFingerprint(actualMeasurements),
        correctionDesired:
          inventoryMeasurementsFingerprint(desiredMeasurements),
      },
    });
  }
  effects.sort(compareCorrectionStockEffect);
  return { stockEffects: effects, restatedPositions };
}

/** Create exact direct-parent transitions that make current placement equal hypothetical replay. */
function createCorrectionPlacementChanges(
  actual: Readonly<Record<string, InventoryPlacementRelation>>,
  desired: Readonly<Record<string, InventoryPlacementRelation>>,
  parentIsDerived: (nodeId: string) => boolean
): readonly InventoryPlacementChange[] {
  const nodeIds = new Set<string>([
    ...Object.keys(actual),
    ...Object.keys(desired),
  ]);
  const orderedNodeIds = [...nodeIds];
  orderedNodeIds.sort(compareInventoryIdentityText);
  const changes: InventoryPlacementChange[] = [];
  for (const nodeId of orderedNodeIds) {
    const actualParentNodeId = actual[nodeId]?.parentNodeId;
    const desiredParentNodeId = desired[nodeId]?.parentNodeId;
    if (actualParentNodeId === desiredParentNodeId) continue;
    // An embodied node's parent is derived from its unique stock position.
    // Explicit placement changes would violate the same invariant the projection enforces.
    if (parentIsDerived(nodeId)) continue;
    changes.push({
      nodeId,
      ...(actualParentNodeId === undefined
        ? {}
        : { fromParentNodeId: actualParentNodeId }),
      ...(desiredParentNodeId === undefined
        ? {}
        : { toParentNodeId: desiredParentNodeId }),
    });
  }
  return changes;
}

/** Publish only effective relation changes caused by this repair, using the actual durable creator for invalidation. */
function createCorrectionTraceabilityChanges(
  actual: Readonly<Record<string, InventoryTraceabilityRelation>>,
  desired: Readonly<Record<string, InventoryTraceabilityRelation>>,
  published: Readonly<Record<string, InventoryTraceabilityRelation>>
): readonly InventoryTraceabilityRelationChange[] {
  const relationIds = new Set<string>();
  for (const identity of Object.keys(actual)) relationIds.add(identity);
  for (const identity of Object.keys(desired)) relationIds.add(identity);
  const orderedRelationIds = [...relationIds];
  orderedRelationIds.sort();
  const changes: InventoryTraceabilityRelationChange[] = [];
  for (const identity of orderedRelationIds) {
    const desiredRelation = desired[identity];
    // Occurrence replay may already differ from publication order outside this repair.
    // Preserve those unrelated published edges instead of globally reconciling both histories.
    if ((actual[identity] !== undefined) === (desiredRelation !== undefined)) continue;
    const actualRelation = published[identity];
    if (actualRelation !== undefined && desiredRelation === undefined) {
      changes.push({
        action: InventoryTraceabilityRelationAction.Invalidate,
        kind: actualRelation.kind,
        from: actualRelation.from,
        to: actualRelation.to,
        invalidatesCreatedByEventId: actualRelation.createdByEventId,
      });
      continue;
    }
    if (actualRelation === undefined && desiredRelation !== undefined) {
      changes.push({
        action: InventoryTraceabilityRelationAction.Add,
        kind: desiredRelation.kind,
        from: desiredRelation.from,
        to: desiredRelation.to,
      });
    }
  }
  changes.sort(compareCorrectionTraceabilityChange);
  return changes;
}

/** Sort correction stock deltas by exact position identity. */
function compareCorrectionStockEffect(
  left: InventoryStockEffect,
  right: InventoryStockEffect
): number {
  return compareInventoryIdentityText(inventoryStockPositionIdentity(left.position), inventoryStockPositionIdentity(right.position));
}

/** Sort correction relation changes by stable edge plus exact invalidated creator. */
function compareCorrectionTraceabilityChange(
  left: InventoryTraceabilityRelationChange,
  right: InventoryTraceabilityRelationChange
): number {
  const leftIdentity = inventoryIntentFingerprint([
    inventoryTraceabilityRelationIdentity(left.kind, left.from, left.to),
    left.action,
    left.invalidatesCreatedByEventId ?? null,
  ]);
  const rightIdentity = inventoryIntentFingerprint([
    inventoryTraceabilityRelationIdentity(right.kind, right.from, right.to),
    right.action,
    right.invalidatesCreatedByEventId ?? null,
  ]);
  return compareInventoryIdentityText(leftIdentity, rightIdentity);
}
