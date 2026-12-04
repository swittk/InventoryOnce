import type { InventoryCommittedEvent } from "./events.js";
import { inventorySerialIdentity, inventoryStockPositionIdentity, type InventoryStockPosition } from "./model.js";
import {
  inventoryPlacementNodesChildrenFirstFromParents,
  planInventoryPlacementChanges,
  type InventoryPlacementChange,
} from "./placement.js";
import { assertInventoryStockPlacementAcceptsStock } from "./placement-contents.js";
import type { InventoryProjectedPlacementNodeDefinition } from "./projection.js";
import {
  assertInventoryExplicitPlacementChanges,
  assertInventoryPlacementDefinitionsAcceptContents,
  inventoryHistoricalReplacementRetirementSerials,
  planInventoryPlacementNodeDefinitions,
  reconcileInventoryPlacementEmbodiments,
  restoreAuthorizedInventoryPlacementEmbodiments,
  type InventoryEmbodimentPlacementBatch,
  type InventoryPlacementEmbodimentBindingChange,
  type InventoryPlacementNodeChange,
  type InventoryPlacementNodeRootChange,
} from "./scoped-embodiment.js";
import type { InventorySegmentedResult } from "./segmented-state.js";
import { createInventorySparseRecord, setInventorySparseRecordValue } from "./sparse-record.js";

/** Exact item-qualified serial needed by an indexed metadata lookup. */
export interface InventorySegmentedEmbodiedSerial {
  /** Item owning the serial namespace. */
  readonly itemId: string;
  /** Exact retained serial identity within that item. */
  readonly serialId: string;
}

/** Selected current metadata, topology and validated event-final stock under one publication fence. */
export interface InventorySegmentedEmbodimentReader {
  /** Current node assertion, including a retained retired assertion. */
  node(nodeId: string): InventorySegmentedResult<InventoryProjectedPlacementNodeDefinition | undefined>;
  /** Original metadata owner, retained even when its current assertion was removed. */
  rootEventId(nodeId: string): InventorySegmentedResult<string | undefined>;
  /** Historical/current serial binding, including bindings retained after retirement. */
  boundNodeId(serial: InventorySegmentedEmbodiedSerial): InventorySegmentedResult<string | undefined>;
  /** Exact final positive serial row from the same already-validated stock plan. */
  finalPositivePosition(serial: InventorySegmentedEmbodiedSerial): InventorySegmentedResult<InventoryStockPosition | undefined>;
  /** Exact final stock row from the same already-validated stock plan. */
  finalPosition(positionId: string): InventorySegmentedResult<InventoryStockPosition | undefined>;
  /** Current signed direct-stock rows selected through the direct-placement index. */
  positionsByPlacement(nodeId: string): InventorySegmentedResult<readonly InventoryStockPosition[]>;
  /** Current exact direct-parent edge. */
  parentNodeId(nodeId: string): InventorySegmentedResult<string | undefined>;
  /** Current direct child identities, selected without descendants or unrelated topology. */
  childNodeIds(nodeId: string): InventorySegmentedResult<readonly string[]>;
  /** Exact retained correction or retirement envelope when its authority is needed. */
  retainedEvent(eventId: string): InventorySegmentedResult<InventoryCommittedEvent | undefined>;
}

/** Compact metadata and topology rows frozen with the event's existing stock plan. */
export interface InventorySegmentedEmbodimentPlan {
  /** Current node replacements/removals, including restorations and retirements. */
  readonly nodeChanges: readonly InventoryPlacementNodeChange[];
  /** Newly established original metadata owners. */
  readonly rootChanges: readonly InventoryPlacementNodeRootChange[];
  /** Changed retained serial bindings. */
  readonly bindingChanges: readonly InventoryPlacementEmbodimentBindingChange[];
  /** Event-final direct-edge changes, validated together by the shared placement owner. */
  readonly placementChanges: readonly InventoryPlacementChange[];
}

/** One ordinary event and selected reads needed to complete its metadata/topology delta. */
export interface PlanInventorySegmentedEmbodimentInput {
  /** Validated committed event whose stock effects already have an event-final plan. */
  readonly event: InventoryCommittedEvent;
  /** Exact readers held under the same captured publication fence as that stock plan. */
  readonly reader: InventorySegmentedEmbodimentReader;
}

/** Complete node metadata and embodied lifetimes using the same owners as canonical replay. */
export async function planInventorySegmentedEmbodiment({
  event, reader,
}: PlanInventorySegmentedEmbodimentInput): Promise<InventorySegmentedEmbodimentPlan> {
  /** Current assertions are captured once, preserving explicit absence. */
  const previousNodes = new Map<string, InventoryProjectedPlacementNodeDefinition | undefined>();
  /** Definitions need their original owners even after an earlier removal. */
  const roots = new Map<string, string | undefined>();
  /** Selected serial inputs and bindings remain independent of current positive stock. */
  const serials = new Map<string, InventorySegmentedEmbodiedSerial>();
  /** Retired bindings remain reserved until an authorized metadata change releases them. */
  const previousBindings = new Map<string, string | undefined>();
  /** Only nodes reached by declarations, touched serials or stock placement need metadata. */
  const nodeIds: string[] = [];
  /** Each queued metadata row is loaded at most once. */
  const selectedNodeIds = new Set<string>();
  /** Exact envelopes provide metadata-correction and retirement authority. */
  const retainedEvents = new Map<string, InventoryCommittedEvent | undefined>();

  /** Queue one exact metadata dependency without traversing a catalogue. */
  function includeNode(nodeId: string | undefined): void {
    if (nodeId === undefined || selectedNodeIds.has(nodeId)) return;
    selectedNodeIds.add(nodeId);
    nodeIds.push(nodeId);
  }
  /** Load one serial's retained binding and queue its exact node. */
  async function includeSerial(serial: InventorySegmentedEmbodiedSerial): Promise<void> {
    const identity = inventorySerialIdentity(serial.itemId, serial.serialId);
    if (serials.has(identity)) return;
    serials.set(identity, serial);
    const nodeId = await reader.boundNodeId(serial);
    previousBindings.set(identity, nodeId);
    includeNode(nodeId);
  }
  /** Read an exact authority envelope once in this planning attempt. */
  async function retainEvent(eventId: string): Promise<InventoryCommittedEvent | undefined> {
    if (!retainedEvents.has(eventId)) retainedEvents.set(eventId, await reader.retainedEvent(eventId));
    return retainedEvents.get(eventId);
  }

  /** A correction touches only metadata declared by its retained root/latest assertion. */
  const correctedMetadataSources: InventoryCommittedEvent[] = [];
  if (event.correction !== undefined) {
    const original = await retainEvent(event.correction.correctsEventId);
    if (original !== undefined) correctedMetadataSources.push(original);
    const supersededId = event.correction.supersedesCorrectionEventId;
    if (supersededId !== undefined) {
      const superseded = await retainEvent(supersededId);
      if (superseded !== undefined) correctedMetadataSources.push(superseded);
    }
  }
  for (const source of correctedMetadataSources) {
    for (const definition of source.placementNodeDefinitions ?? []) includeNode(definition.nodeId);
  }
  for (const definition of event.placementNodeDefinitions ?? []) {
    includeNode(definition.nodeId);
    if (definition.embodiedBy !== undefined) await includeSerial(definition.embodiedBy);
  }
  for (const effect of event.stockEffects) {
    includeNode(effect.position.placementNodeId);
    if (effect.position.serialId !== undefined) {
      await includeSerial({ itemId: effect.position.itemId, serialId: effect.position.serialId });
    }
  }
  /** Authored negative replacements retain exact metadata dependencies even with no current stock delta. */
  const replacementRetirementSerials = inventoryHistoricalReplacementRetirementSerials(event);
  for (const serial of replacementRetirementSerials.values()) await includeSerial(serial);
  for (const change of event.placementChanges ?? []) {
    includeNode(change.nodeId);
    includeNode(change.toParentNodeId);
  }
  // Array iteration also visits nodes that includeSerial appends while resolving this frontier.
  for (const nodeId of nodeIds) {
    const projected = await reader.node(nodeId);
    previousNodes.set(nodeId, projected);
    roots.set(nodeId, await reader.rootEventId(nodeId));
    if (event.correction !== undefined && projected?.retiredByEventId !== undefined) {
      await retainEvent(projected.retiredByEventId);
    }
    if (projected?.definition.embodiedBy !== undefined) await includeSerial(projected.definition.embodiedBy);
  }

  const definitions = event.placementNodeDefinitions ?? [];
  const definitionPlan = planInventoryPlacementNodeDefinitions({
    event, definitions, correctedMetadataSources,
    /** Resolve current selected assertions without canonical materialization. */
    node: (nodeId) => previousNodes.get(nodeId),
    /** Preserve a removed definition's original root ownership. */
    rootEventId: (nodeId) => roots.get(nodeId),
    /** The lookup includes current and retired serial reservations. */
    boundNodeId: (identity) => previousBindings.get(identity),
    /** Resolve only retirement envelopes reached by these selected metadata rows. */
    retainedEvent: (eventId) => retainedEvents.get(eventId),
  });
  /** Metadata changes are overlaid privately until every lifetime/topology check succeeds. */
  const nextNodes = new Map<string, InventoryProjectedPlacementNodeDefinition | undefined>();
  for (const change of definitionPlan.nodeChanges) nextNodes.set(change.nodeId, change.projectedNode);
  /** Changed bindings use explicit undefined to distinguish release from no change. */
  const nextBindings = new Map<string, string | undefined>();
  for (const change of definitionPlan.bindingChanges) nextBindings.set(change.serialIdentity, change.nodeId);
  /** Declarations, serial stock and exact historical retirement replacements can alter a node lifetime. */
  const touchedEmbodiedNodeIds = new Set(definitionPlan.touchedEmbodiedNodeIds);
  for (const identity of replacementRetirementSerials.keys()) {
    const nodeId = nextBindings.has(identity) ? nextBindings.get(identity) : previousBindings.get(identity);
    if (nodeId !== undefined) touchedEmbodiedNodeIds.add(nodeId);
  }
  for (const effect of event.stockEffects) {
    if (effect.position.serialId === undefined) continue;
    const identity = inventorySerialIdentity(effect.position.itemId, effect.position.serialId);
    const nodeId = nextBindings.has(identity) ? nextBindings.get(identity) : previousBindings.get(identity);
    if (nodeId !== undefined) touchedEmbodiedNodeIds.add(nodeId);
  }

  /** Final positive owners are exact selected stock facts, never a global serial scan. */
  const finalPositions = new Map<string, InventoryStockPosition>();
  /** One final positive position identity per selected item-qualified serial. */
  const positivePositionIds = new Map<string, string>();
  for (const [identity, serial] of serials) {
    const position = await reader.finalPositivePosition(serial);
    if (position === undefined) continue;
    const positionId = inventoryStockPositionIdentity(position.key);
    positivePositionIds.set(identity, positionId);
    finalPositions.set(positionId, position);
    includeNode(position.key.placementNodeId);
  }
  // Final serial placement may name a metadata row not reached by an authored stock effect.
  for (const nodeId of nodeIds) {
    if (previousNodes.has(nodeId)) continue;
    previousNodes.set(nodeId, await reader.node(nodeId));
  }
  /** Read current event-final assertions, retaining deliberate metadata removal. */
  function node(nodeId: string): InventoryProjectedPlacementNodeDefinition | undefined {
    return nextNodes.has(nodeId) ? nextNodes.get(nodeId) : previousNodes.get(nodeId);
  }

  for (const nodeId of touchedEmbodiedNodeIds) {
    const retiredBy = node(nodeId)?.retiredByEventId;
    // Exact retirement ownership remains authoritative across same-root correction supersession.
    if (retiredBy !== undefined && (event.correction !== undefined || event.historicalRepair !== undefined)) {
      await retainEvent(retiredBy);
    }
  }
  for (const restored of restoreAuthorizedInventoryPlacementEmbodiments({
    node,
    /** Read the selected final serial owner after the existing stock reducer. */
    positivePositionId: (identity) => positivePositionIds.get(identity),
    touchedEmbodiedNodeIds, replacementRetirementSerials, event,
    /** Exact retirement envelopes authenticate same-root corrections and historical omission. */
    retainedEvent: (eventId) => retainedEvents.get(eventId),
  })) nextNodes.set(restored.nodeId, restored.projectedNode);

  /** The existing stock placement owner consumes only metadata reached by these effects. */
  const selectedMetadata = createInventorySparseRecord<InventoryProjectedPlacementNodeDefinition>();
  for (const nodeId of nodeIds) {
    const projected = node(nodeId);
    if (projected !== undefined) setInventorySparseRecordValue(selectedMetadata, nodeId, projected);
  }
  for (const effect of event.stockEffects) {
    if (effect.position.placementNodeId !== undefined) {
      assertInventoryStockPlacementAcceptsStock(selectedMetadata, effect.position.placementNodeId, effect.measurementsDelta);
    }
  }

  /** Captured current parents plus private derived changes form the selected final forest. */
  const parents = new Map<string, string | undefined>();
  /** Capture only ancestors of selected/current/final destinations, once per edge. */
  async function includeAncestry(startNodeId: string): Promise<void> {
    let nodeId: string | undefined = startNodeId;
    while (nodeId !== undefined && !parents.has(nodeId)) {
      const parent = await reader.parentNodeId(nodeId);
      parents.set(nodeId, parent);
      nodeId = parent;
    }
  }
  /** Only explicit edges and touched embodiments can change the placement forest. */
  const explicitChanges = event.placementChanges ?? [];
  /** A sibling move needs the abandoned source edge, never the ancestry above that source. */
  const source = explicitChanges[0]?.fromParentNodeId;
  /** All selected siblings must move to the same destination outside their source subtree. */
  const destination = explicitChanges[0]?.toParentNodeId;
  /** Declarations, history changes and derived embodiment movement retain the general forest capture. */
  let independentSiblingMove = source !== undefined && destination !== undefined &&
    definitions.length === 0 && touchedEmbodiedNodeIds.size === 0 &&
    event.correction === undefined && event.historicalRepair === undefined;
  if (independentSiblingMove) {
    for (const change of explicitChanges) {
      if (change.fromParentNodeId !== source || change.toParentNodeId !== destination) {
        independentSiblingMove = false;
        break;
      }
    }
  }
  if (independentSiblingMove && source !== undefined && destination !== undefined) {
    await includeAncestry(destination);
    // This complete destination path proves the direct-contents topology contract.
    independentSiblingMove = !parents.has(source);
  }
  for (const change of explicitChanges) {
    if (independentSiblingMove) {
      // The shared final-forest owner below still validates every exact predecessor and node policy.
      parents.set(change.nodeId, await reader.parentNodeId(change.nodeId));
    } else {
      await includeAncestry(change.nodeId);
      if (change.toParentNodeId !== undefined) await includeAncestry(change.toParentNodeId);
    }
  }
  for (const nodeId of touchedEmbodiedNodeIds) {
    await includeAncestry(nodeId);
    /** Final live stock determines this embodied node's derived destination. */
    const embodiment = node(nodeId)?.definition.embodiedBy;
    if (embodiment === undefined) continue;
    /** Resolve only the already captured serial position; no new stock read is needed. */
    const positionId = positivePositionIds.get(inventorySerialIdentity(embodiment.itemId, embodiment.serialId));
    /** The final destination path is required for the shared cycle check. */
    const destination = positionId === undefined ? undefined : finalPositions.get(positionId)?.key.placementNodeId;
    if (destination !== undefined) await includeAncestry(destination);
  }
  /** Direct occupancy is needed only for potential retirements and changed accepting policies. */
  const occupancyNodeIds = new Set<string>();
  for (const nodeId of touchedEmbodiedNodeIds) {
    const projected = node(nodeId);
    const serial = projected?.definition.embodiedBy;
    if (serial !== undefined && projected?.retiredByEventId === undefined &&
        !positivePositionIds.has(inventorySerialIdentity(serial.itemId, serial.serialId))) occupancyNodeIds.add(nodeId);
  }
  for (const definition of definitions) if (definition.acceptsPlacement === false) occupancyNodeIds.add(definition.nodeId);
  /** Selected direct child sets are updated alongside each private edge batch. */
  const children = new Map<string, Set<string>>();
  /** Selected signed direct-stock identities include remaining deficits. */
  const directStock = new Map<string, Set<string>>();
  for (const nodeId of occupancyNodeIds) {
    children.set(nodeId, new Set(await reader.childNodeIds(nodeId)));
    const ids = new Set<string>();
    for (const position of await reader.positionsByPlacement(nodeId)) ids.add(inventoryStockPositionIdentity(position.key));
    directStock.set(nodeId, ids);
  }
  for (const effect of event.stockEffects) {
    const nodeId = effect.position.placementNodeId;
    const ids = nodeId === undefined ? undefined : directStock.get(nodeId);
    if (ids === undefined) continue;
    const positionId = inventoryStockPositionIdentity(effect.position);
    if (await reader.finalPosition(positionId) === undefined) ids.delete(positionId);
    else ids.add(positionId);
  }

  /** Collapse private batches into one touched final-edge delta for atomic publication. */
  const finalChanges = new Map<string, InventoryPlacementChange>();
  /** Read both signed current stock and event-final direct child membership. */
  function hasDirectContents(nodeId: string): boolean {
    return (directStock.get(nodeId)?.size ?? 0) > 0 || (children.get(nodeId)?.size ?? 0) > 0;
  }
  /** Use the existing final-forest owner before updating private selected edge/child maps. */
  function applyChanges(input: InventoryEmbodimentPlacementBatch): void {
    const changes = planInventoryPlacementChanges({
      ...input,
      /** Earlier private batches are visible to the shared batch planner. */
      parentNodeId: (nodeId) => parents.get(nodeId),
    });
    for (const change of changes) {
      const previous = finalChanges.get(change.nodeId);
      const fromParentNodeId = previous === undefined ? change.fromParentNodeId : previous.fromParentNodeId;
      if (fromParentNodeId === change.toParentNodeId) finalChanges.delete(change.nodeId);
      else finalChanges.set(change.nodeId, {
        nodeId: change.nodeId,
        ...(fromParentNodeId === undefined ? {} : { fromParentNodeId }),
        ...(change.toParentNodeId === undefined ? {} : { toParentNodeId: change.toParentNodeId }),
      });
      parents.set(change.nodeId, change.toParentNodeId);
      if (change.fromParentNodeId !== undefined) children.get(change.fromParentNodeId)?.delete(change.nodeId);
      if (change.toParentNodeId !== undefined) children.get(change.toParentNodeId)?.add(change.nodeId);
    }
  }
  assertInventoryExplicitPlacementChanges({ changes: explicitChanges, node });
  applyChanges({
    eventId: event.eventId, changes: explicitChanges,
    /** Event-final declarations and restorations own placement acceptance. */
    acceptsPlacement: (nodeId) => node(nodeId)?.retiredByEventId === undefined && node(nodeId)?.definition.acceptsPlacement !== false,
  });
  const reconciled = reconcileInventoryPlacementEmbodiments({
    /** Pre-event metadata distinguishes a valid retirement from a never-live declaration. */
    previousNode: (nodeId) => previousNodes.get(nodeId),
    node,
    /** Retained bindings include this event's simultaneous releases and assignments. */
    boundNodeId: (identity) => nextBindings.has(identity) ? nextBindings.get(identity) : previousBindings.get(identity),
    /** The stock owner already validated these unique final serial positions. */
    positivePositionId: (identity) => positivePositionIds.get(identity),
    /** Every live selected serial row was captured above. */
    position: (positionId) => finalPositions.get(positionId),
    touchedEmbodiedNodeIds,
    placement: {
      /** Read the current private final-forest edge. */
      parentNodeId: (nodeId) => parents.get(nodeId),
      /** Reuse the canonical deterministic selected child-before-parent order. */
      childrenFirst: (nodeIds) => inventoryPlacementNodesChildrenFirstFromParents({
        nodeIds,
        /** The shared ordering sees the same private forest as admission. */
        parentNodeId: (nodeId) => parents.get(nodeId),
      }),
      hasDirectContents, applyChanges,
    },
    eventId: event.eventId,
    ...(event.correction === undefined ? {} : {
      /** Preserve the exact metadata owner authenticated by corrected-history planning. */
      correctedRootEventId: event.correction.correctsEventId,
    }),
  });
  for (const change of reconciled.nodeChanges) nextNodes.set(change.nodeId, change.projectedNode);
  assertInventoryPlacementDefinitionsAcceptContents({ definitions, hasDirectContents });
  /** Only changed current assertions are carried into the frozen operation plan. */
  const nodeChanges: InventoryPlacementNodeChange[] = [];
  for (const [nodeId, projectedNode] of nextNodes) {
    nodeChanges.push({ nodeId, ...(projectedNode === undefined ? {} : { projectedNode }) });
  }
  return {
    nodeChanges, rootChanges: definitionPlan.rootChanges,
    bindingChanges: definitionPlan.bindingChanges, placementChanges: [...finalChanges.values()],
  };
}
