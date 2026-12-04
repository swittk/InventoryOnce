import {
  InventoryEventKind,
  InventoryTraceabilityRelationAction,
  InventoryTraceabilityRelationKind,
  type InventoryEventDraft,
} from "./events.js";
import {
  InventoryTraceabilityNodeKind,
  inventoryTraceabilityNodeIdentity,
  type InventoryTraceabilityNodeRef,
} from "./model.js";
import type { InventorySegmentedPlacementReader } from "./segmented-placement.js";
import type { InventorySegmentedResult } from "./segmented-state.js";
import {
  applyInventoryTraceabilityChanges,
  inventoryTraceabilityRelationIdentity,
  type InventoryTraceabilityRelation,
} from "./traceability.js";

/** Relevant effective facts read under the caller's shared publication fence. */
export interface InventoryScopedTransformationAdmissionReader {
  /** Direct topology for the consumed placement nodes. */
  readonly placement: Pick<
    InventorySegmentedPlacementReader,
    "parentNodeId" | "childNodeIds"
  >;
  /** Read one effective relation by its complete stable identity. */
  relation(
    identity: string
  ): InventorySegmentedResult<InventoryTraceabilityRelation | undefined>;
  /**
   * Read effective outgoing genealogy candidates from this node's indexed bucket.
   * A coarse bucket may include another item with the same lot ID; admission filters exact identity.
   */
  outgoingGenealogy(
    node: InventoryTraceabilityNodeRef
  ): InventorySegmentedResult<readonly InventoryTraceabilityRelation[]>;
}

/** One validated effective relation replacement or deletion for durable publication. */
export interface InventoryScopedTransformationRelationDelta {
  /** Complete stable identity of the relation touched by the event. */
  readonly identity: string;
  /** Final effective relation; omission removes the prior relation. */
  readonly relation?: InventoryTraceabilityRelation;
}

/** Whether placement genealogy names a consumed transformation input or a composition's source location. */
export enum InventoryPlacementGenealogyRole {
  /** Ordinary transformations consume their placement-node inputs after detached-topology admission. */
  ConsumedInput = "consumed-input",
  /** Composition opening uses the direct source location only as genealogy context. */
  SourceContext = "source-context",
}

/** Admission inputs for one already-built graph-bearing inventory event. */
export interface AssertInventoryScopedTransformationAdmissionInput {
  /** Actual event kind and normalized graph changes from the existing event builder. */
  readonly event: Pick<InventoryEventDraft, "eventId" | "kind" | "traceabilityChanges">;
  /** Effective relation and topology reads from one accepted published revision. */
  readonly reader: InventoryScopedTransformationAdmissionReader;
  /** Planner-owned placement role; omission preserves ordinary consumed-input admission. */
  readonly placementGenealogyRole?: InventoryPlacementGenealogyRole;
}

/**
 * Check graph changes and consumed transformation topology without materializing unrelated inventory.
 * The caller owns the shared head checks around these reads and subsequent publication.
 */
export async function assertInventoryScopedTransformationAdmission({
  event,
  reader,
  placementGenealogyRole = InventoryPlacementGenealogyRole.ConsumedInput,
}: AssertInventoryScopedTransformationAdmissionInput): Promise<readonly InventoryScopedTransformationRelationDelta[]> {
  if (event.traceabilityChanges.length === 0) return [];

  /** Only actual transformations consume placement identities and require detached input topology. */
  const consumedPlacementNodeIds = new Set<string>();
  /** Every proposed genealogy output can lead back to an input through retained edges. */
  const pendingGenealogyNodes: InventoryTraceabilityNodeRef[] = [];
  for (const change of event.traceabilityChanges) {
    if (
      change.action !== InventoryTraceabilityRelationAction.Add ||
      change.kind !== InventoryTraceabilityRelationKind.Genealogy
    ) {
      continue;
    }
    pendingGenealogyNodes.push(change.to);
    if (placementGenealogyRole === InventoryPlacementGenealogyRole.ConsumedInput && event.kind === InventoryEventKind.Transformation &&
        change.from.kind === InventoryTraceabilityNodeKind.PlacementNode) {
      consumedPlacementNodeIds.add(change.from.id);
    }
  }

  for (const nodeId of consumedPlacementNodeIds) {
    const parentNodeId = await reader.placement.parentNodeId(nodeId);
    const childNodeIds = await reader.placement.childNodeIds(nodeId);
    if (parentNodeId !== undefined || childNodeIds.length > 0) {
      throw new Error(
        "Transformation placement-node input must be unplaced and have no child nodes before it can be consumed."
      );
    }
  }

  /** Exact changed relations plus retained paths that can participate in a newly introduced cycle. */
  const relations: Record<string, InventoryTraceabilityRelation> = {};
  /** A relation changed repeatedly within one event still needs only its original retained value. */
  const readRelationIdentities = new Set<string>();
  for (const change of event.traceabilityChanges) {
    const identity = inventoryTraceabilityRelationIdentity(
      change.kind,
      change.from,
      change.to
    );
    if (readRelationIdentities.has(identity)) continue;
    readRelationIdentities.add(identity);
    const relation = await reader.relation(identity);
    if (relation !== undefined) relations[identity] = relation;
  }

  /** Shared retained paths are fetched once using complete node identities, including a lot's item. */
  const visitedGenealogyNodes = new Set<string>();
  while (pendingGenealogyNodes.length > 0) {
    const node = pendingGenealogyNodes.pop();
    if (node === undefined) break;
    const nodeIdentity = inventoryTraceabilityNodeIdentity(node);
    if (visitedGenealogyNodes.has(nodeIdentity)) continue;
    visitedGenealogyNodes.add(nodeIdentity);
    const outgoing = await reader.outgoingGenealogy(node);
    for (const relation of outgoing) {
      if (
        relation.kind !== InventoryTraceabilityRelationKind.Genealogy ||
        inventoryTraceabilityNodeIdentity(relation.from) !== nodeIdentity
      ) {
        continue;
      }
      const identity = inventoryTraceabilityRelationIdentity(
        relation.kind,
        relation.from,
        relation.to
      );
      relations[identity] = relation;
      if (!visitedGenealogyNodes.has(inventoryTraceabilityNodeIdentity(relation.to))) {
        pendingGenealogyNodes.push(relation.to);
      }
    }
  }

  // A valid retained graph can gain a cycle only through a new edge. The closure above
  // includes every retained path from its outputs, and all exact changed relations.
  // Reuse the graph owner for duplicate, invalidation and event-final cycle semantics.
  const validated = applyInventoryTraceabilityChanges({
    state: { relations },
    eventId: event.eventId,
    changes: event.traceabilityChanges,
  });
  /** Publish only touched relation identities, retaining event-final replacements and deletions. */
  const deltas: InventoryScopedTransformationRelationDelta[] = [];
  for (const identity of readRelationIdentities) {
    const relation = validated.relations[identity];
    deltas.push({ identity, ...(relation === undefined ? {} : { relation }) });
  }
  return deltas;
}
