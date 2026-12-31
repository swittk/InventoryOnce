import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import {
  inventoryIntentFingerprint,
  inventoryMetadataFingerprint,
} from "./canonical.js";
import { inventoryEventIdForOperation, type InventoryCommandHeader } from "./commands.js";
import { createInventoryProjectionDelta } from "./corrections.js";
import { inventoryLotDefinitionFingerprint } from "./historical-balance.js";
import {
  InventoryEventKind,
  defineInventoryEvent,
  type InventoryEventDraft,
  type InventoryHistoricalAssertion,
  type InventoryHistoricalEmbodimentRetirement,
} from "./events.js";
import {
  InventoryHistoricalReplayConflictError,
  replayInventoryHistoricalScenario,
  type InventoryHistoricalOutcome,
  type InventoryHistoricalSource,
} from "./historical-replay.js";
import {
  inventorySerialIdentity,
  type InventoryPlacementNodeDefinition,
} from "./model.js";
import { InventoryDeficitPolicy, type InventoryProjectionState } from "./projection.js";
import { inventorySparseRecordValue } from "./sparse-record.js";

/** Inputs for one append-only atomic late-history repair envelope. */
export type CreateInventoryHistoricalRepairInput = InventoryCommandHeader & InventoryHistoricalSource & {
  /** Frozen catalogue used to validate every embedded ordinary assertion. */
  readonly catalog: InventoryCatalogLookup;
  /** Durable time this system learns the embedded earlier assertions. */
  readonly recordedAtEpochMs: number;
  /** New ordinary historical assertions with stable identities and optional anchors. */
  readonly assertions: readonly InventoryHistoricalAssertion[];
  /** Earlier embedded assertion identities removed from latest effective history. */
  readonly omittedAssertionIds?: readonly string[];
};

/** Complete uncommitted repair event. */
export interface InventoryHistoricalRepairEventPlan {
  /** Exact event draft ready for the ordinary durable coordinator. */
  readonly event: InventoryEventDraft;
}

/** Typed planning error for v1 historical assertions that would mutate metadata masters. */
export class InventoryHistoricalRepairMetadataError extends Error {
  /** Preserve one stable error identity for side-effect-free plan conversion. */
  constructor() {
    super(
      "Historical repair cannot create/change lot or placement-node metadata; assert metadata through existing lots/placement APIs first."
    );
    this.name = "InventoryHistoricalRepairMetadataError";
  }
}

/** Derive one historical-repair envelope without mutating current inventory. */
export function createInventoryHistoricalRepairEvent(
  input: CreateInventoryHistoricalRepairInput,
  deficitPolicy: InventoryDeficitPolicy
): InventoryHistoricalRepairEventPlan {
  const reason = input.reason?.trim();
  if (reason === undefined || reason.length === 0) {
    throw new Error("Historical repair needs an explicit reason.");
  }
  if (
    input.assertions.length === 0 &&
    (input.omittedAssertionIds?.length ?? 0) === 0
  ) {
    throw new Error("Historical repair must add or omit at least one assertion.");
  }
  if (input.replayed instanceof InventoryHistoricalReplayConflictError) throw input.replayed;
  const { delta, impact, embodimentRetirements } = input.replayed === undefined
    ? replayHistoricalRepair(input, deficitPolicy) : { ...input.replayed, embodimentRetirements: [] };
  const event = defineInventoryEvent({
    catalog: input.catalog,
    event: {
      eventId: inventoryEventIdForOperation(input.operationId),
      operationId: input.operationId,
      kind: InventoryEventKind.HistoricalRepair,
      occurredAtEpochMs: input.occurredAtEpochMs,
      stockEffects: delta.stockEffects,
      positiveLayerProvenanceOverrides:
        delta.positiveLayerProvenanceOverrides,
      lotDefinitions: [],
      placementNodeDefinitions: [],
      placementChanges: delta.placementChanges,
      traceabilityChanges: delta.traceabilityChanges,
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
      reason,
      historicalRepair: {
        assertions: input.assertions,
        omittedAssertionIds: input.omittedAssertionIds ?? [],
        ...(embodimentRetirements.length === 0 ? {} : { embodimentRetirements }),
      },
      historicalImpact: delta.restatedPositions.length
        ? { ...impact, restatedPositions: delta.restatedPositions }
        : impact,
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    },
  });
  return { event };
}

/** Replay connected history and prove that the repair leaves metadata masters unchanged. */
function replayHistoricalRepair(
  input: CreateInventoryHistoricalRepairInput,
  deficitPolicy: InventoryDeficitPolicy,
): InventoryHistoricalOutcome & {
  /** Final lifetime owners, which may differ from the signs or net of an assertion. */
  readonly embodimentRetirements: readonly InventoryHistoricalEmbodimentRetirement[];
} {
  const replay = replayInventoryHistoricalScenario({
    catalog: input.catalog,
    deficitPolicy,
    assertions: input.assertions.map(
      /** Bind assertion order and the proposed next durable envelope sequence. */
      (assertion, assertionOrder) => ({
        assertion,
        recordedAtEpochMs: input.recordedAtEpochMs,
        durableOrder: input.projection.lastRecordSequence + 1,
        assertionOrder,
      })
    ),
    omittedAssertionIds: input.omittedAssertionIds ?? [],
    ...(input.historyEvents !== undefined
      ? { projection: input.projection, sourceEvents: input.historyEvents }
      : { projection: input.projection }),
  });
  assertHistoricalRepairMetadataIsAdditive(replay.actualProjection, replay.projection);
  return {
    delta: createInventoryProjectionDelta(replay.actualProjection, replay.projection, replay.actualTraceability),
    impact: replay.impact,
    embodimentRetirements: historicalRepairEmbodimentRetirements(input.assertions, replay.projection),
  };
}

/** Read exact final retirement owners from the already-accepted replay using only authored serial keys. */
function historicalRepairEmbodimentRetirements(
  assertions: readonly InventoryHistoricalAssertion[],
  projection: InventoryProjectionState,
): readonly InventoryHistoricalEmbodimentRetirement[] {
  /** Several negative legs can name the same resource, but only its actual retiring assertion owns it. */
  const retirements = new Map<string, InventoryHistoricalEmbodimentRetirement>();
  for (const assertion of assertions) {
    for (const effect of assertion.event.stockEffects) {
      const { itemId, serialId } = effect.position;
      if (serialId === undefined || effect.measurementsDelta.primary.quantity.amountMinor >= 0) continue;
      const identity = inventorySerialIdentity(itemId, serialId);
      const nodeId = inventorySparseRecordValue(projection.placementNodeIdByEmbodiedSerialIdentity, identity);
      const node = nodeId === undefined ? undefined : inventorySparseRecordValue(projection.placementNodes, nodeId);
      if (node?.retiredByEventId !== assertion.event.eventId) continue;
      retirements.set(identity, {
        /** Preserve the exact assertion whose omission can later authorize restoration. */
        assertionId: assertion.assertionId,
        /** Item namespaces the retained serial binding. */
        itemId,
        /** The same immutable resource remains bound to its original placement node. */
        serialId,
      });
    }
  }
  return [...retirements.values()];
}

/** Historical repairs preserve metadata masters, not derived embodiment lifecycle state. */
function assertHistoricalRepairMetadataIsAdditive(
  actual: InventoryProjectionState,
  desired: InventoryProjectionState
): void {
  if (
    !historicalRepairMetadataRowsMatch(
      actual.lots,
      desired.lots,
      inventoryLotDefinitionFingerprint
    ) ||
    !historicalRepairMetadataRowsMatch(
      actual.placementNodes,
      desired.placementNodes,
      historicalRepairPlacementDefinitionFingerprint
    )
  ) {
    throw new InventoryHistoricalRepairMetadataError();
  }
}

/** Compare exact asserted keys/roots/definitions while ignoring projected lifecycle fields. */
function historicalRepairMetadataRowsMatch<
  TDefinition,
  TRow extends {
    /** Metadata master asserted by one root. */
    readonly definition: TDefinition;
    /** Original retained metadata authority. */
    readonly rootEventId: string;
  },
>(
  actual: Readonly<Record<string, TRow>>,
  desired: Readonly<Record<string, TRow>>,
  definitionFingerprint: (definition: TDefinition) => string
): boolean {
  const actualKeys = Object.keys(actual);
  if (actualKeys.length !== Object.keys(desired).length) return false;
  for (const key of actualKeys) {
    const before = inventorySparseRecordValue(actual, key);
    const after = inventorySparseRecordValue(desired, key);
    if (
      before === undefined ||
      after === undefined ||
      before.rootEventId !== after.rootEventId ||
      definitionFingerprint(before.definition) !==
        definitionFingerprint(after.definition)
    ) {
      return false;
    }
  }
  return true;
}

/** Stable node master identity, policy, embodiment and nested metadata. */
function historicalRepairPlacementDefinitionFingerprint(
  definition: InventoryPlacementNodeDefinition
): string {
  return inventoryIntentFingerprint([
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
