import { inventoryMetadataFingerprint } from "./canonical.js";
import type { InventoryCommittedEvent, InventoryEventDraft } from "./events.js";
import {
  inventorySerialIdentity,
  type InventoryPlacementNodeDefinition,
  type InventoryPlacementNodeEmbodiment,
  type InventoryStockPosition,
  type InventoryStockPositionKey,
} from "./model.js";
import type { InventoryPlacementChange } from "./placement.js";
import type { InventoryProjectedPlacementNodeDefinition } from "./projection.js";

/** One changed node assertion retained after restoration or retirement. */
export interface InventoryPlacementNodeUpdate {
  /** Exact node whose lifetime metadata changes. */
  readonly nodeId: string;
  /** Required next assertion; lifetime transitions never erase a definition. */
  readonly projectedNode: InventoryProjectedPlacementNodeDefinition;
}

/** One changed placement-node definition or an authorized removal of its current assertion. */
export interface InventoryPlacementNodeChange {
  /** Exact node whose metadata changes. */
  readonly nodeId: string;
  /** Next assertion, omitted when a correction removes the current definition. */
  readonly projectedNode?: InventoryProjectedPlacementNodeDefinition;
}

/** One newly established placement-node metadata owner. */
export interface InventoryPlacementNodeRootChange {
  /** Exact node whose original owner is retained. */
  readonly nodeId: string;
  /** Non-correction root that owns this node's definition. */
  readonly rootEventId: string;
}

/** One changed historical serial-to-node binding. */
export interface InventoryPlacementEmbodimentBindingChange {
  /** Item-qualified serial identity, including bindings retained after retirement. */
  readonly serialIdentity: string;
  /** Next bound node, omitted when an authorized definition change releases the binding. */
  readonly nodeId?: string;
}

/** Exact metadata and binding changes produced by the shared node-definition owner. */
export interface InventoryPlacementNodeDefinitionPlan {
  /** Current definitions changed or removed by this event. */
  readonly nodeChanges: readonly InventoryPlacementNodeChange[];
  /** Original ownership established only for previously unseen nodes. */
  readonly rootChanges: readonly InventoryPlacementNodeRootChange[];
  /** Old binding removals and next binding assignments after the complete definition batch. */
  readonly bindingChanges: readonly InventoryPlacementEmbodimentBindingChange[];
  /** Nodes whose previous or next embodiment needs event-final lifetime reconciliation. */
  readonly touchedEmbodiedNodeIds: readonly string[];
}

/** Selected facts required to apply the current placement-node assertion rules. */
export interface PlanInventoryPlacementNodeDefinitionsInput {
  /** Full validated event, preserving its correction identity. */
  readonly event: InventoryCommittedEvent;
  /** Node definitions selected by the caller's real replay scope. */
  readonly definitions: readonly InventoryPlacementNodeDefinition[];
  /** Exact retained root and latest superseded assertion for a correction; empty for ordinary events. */
  readonly correctedMetadataSources: readonly InventoryCommittedEvent[];
  /** Read one pre-event current node assertion. */
  readonly node: (nodeId: string) => InventoryProjectedPlacementNodeDefinition | undefined;
  /** Read the original owner retained even when a correction removed the current assertion. */
  readonly rootEventId: (nodeId: string) => string | undefined;
  /** Read a historical/current item-qualified serial binding. */
  readonly boundNodeId: (serialIdentity: string) => string | undefined;
  /** Read an exact retiring envelope when a correction replaces its own embodied assertion. */
  readonly retainedEvent: (eventId: string) => InventoryCommittedEvent | undefined;
}

/** Plan the same node ownership, immutable metadata and simultaneous binding rules on selected facts. */
export function planInventoryPlacementNodeDefinitions(
  input: PlanInventoryPlacementNodeDefinitionsInput,
): InventoryPlacementNodeDefinitionPlan {
  // Ordinary stock events without declarations do not need a metadata overlay.
  if (input.definitions.length === 0 && input.event.correction === undefined) {
    return { nodeChanges: [], rootChanges: [], bindingChanges: [], touchedEmbodiedNodeIds: [] };
  }
  /** Only selected node assertions are overlaid during this event. */
  const nextNodes = new Map<string, InventoryProjectedPlacementNodeDefinition | undefined>();
  /** New root ownership is independent of temporary current-definition removal. */
  const nextRoots = new Map<string, string>();
  /** Binding removals must all precede new assignments in this private overlay. */
  const nextBindings = new Map<string, string | undefined>();
  /** Definitions supplied by this event replace only their own current assertions. */
  const replacementNodeIds = new Set<string>();
  for (const definition of input.definitions) replacementNodeIds.add(definition.nodeId);
  /** Only definitions reasserted or removed by this event can change a binding. */
  const changedNodeIds = new Set(replacementNodeIds);
  /** Previous and next embodiments both require event-final lifetime reconciliation. */
  const touchedEmbodiedNodeIds = new Set<string>();
  /** A correction can replace only definitions owned by this retained root. */
  const correctedRootEventId = input.event.correction?.correctsEventId;

  /** Read a selected next assertion without changing the caller's captured facts. */
  function node(nodeId: string): InventoryProjectedPlacementNodeDefinition | undefined {
    return nextNodes.has(nodeId) ? nextNodes.get(nodeId) : input.node(nodeId);
  }
  /** Resolve an overlaid binding, preserving explicit removals. */
  function boundNodeId(serialIdentity: string): string | undefined {
    return nextBindings.has(serialIdentity) ? nextBindings.get(serialIdentity) : input.boundNodeId(serialIdentity);
  }

  if (correctedRootEventId !== undefined) {
    /** Only nodes declared by this exact root or its latest correction can be removed. */
    const previouslyOwnedNodeIds = new Set<string>();
    for (const sourceEvent of input.correctedMetadataSources) {
      for (const definition of sourceEvent.placementNodeDefinitions ?? []) previouslyOwnedNodeIds.add(definition.nodeId);
    }
    for (const nodeId of previouslyOwnedNodeIds) {
      const projected = node(nodeId);
      if (projected?.rootEventId !== correctedRootEventId || replacementNodeIds.has(nodeId)) continue;
      if (projected.retiredByEventId !== undefined) {
        throw new Error("Retired embodied placement node '" + nodeId + "' cannot be erased by correction.");
      }
      if (projected.definition.embodiedBy !== undefined) touchedEmbodiedNodeIds.add(nodeId);
      changedNodeIds.add(nodeId);
      nextNodes.set(nodeId, undefined);
    }
  }
  for (const definition of input.definitions) {
    const nodeId = definition.nodeId;
    const rootEventId = correctedRootEventId ?? input.event.eventId;
    const existingRootEventId = nextRoots.get(nodeId) ?? input.rootEventId(nodeId);
    const current = node(nodeId);
    /** A correction may replace the incarnation retired by its own retained metadata root. */
    const embodimentChanged = current?.definition.embodiedBy?.itemId !== definition.embodiedBy?.itemId ||
      current?.definition.embodiedBy?.serialId !== definition.embodiedBy?.serialId;
    /** Clear an obsolete incarnation only when both metadata and retirement belong to this correction root. */
    const replacesRetiredEmbodiment = current?.retiredByEventId !== undefined &&
      current.rootEventId === correctedRootEventId && embodimentChanged &&
      inventoryCorrectionOwnsPlacementRetirement(input.event, current.retiredByEventId, input.retainedEvent);
    if (current?.retiredByEventId !== undefined && embodimentChanged && !replacesRetiredEmbodiment) {
      throw new Error("Retired embodied placement node '" + nodeId + "' cannot change its physical embodiment.");
    }
    if (current?.definition.embodiedBy !== undefined || definition.embodiedBy !== undefined) {
      touchedEmbodiedNodeIds.add(nodeId);
    }
    if (existingRootEventId === undefined) {
      nextRoots.set(nodeId, rootEventId);
      nextNodes.set(nodeId, { definition, rootEventId, assertedByEventId: input.event.eventId });
      continue;
    }
    const sameDefinition = current !== undefined &&
      inventoryPlacementNodeDefinitionFingerprint(current.definition) === inventoryPlacementNodeDefinitionFingerprint(definition);
    if (correctedRootEventId === undefined) {
      if (current === undefined) {
        throw new Error("Inventory placement node '" + nodeId + "' was removed by correction; correct its retained root to restore it.");
      }
      if (!sameDefinition) {
        throw new Error("Inventory placement node '" + nodeId + "' already has different metadata; correct retained root '" + existingRootEventId + "'.");
      }
      continue;
    }
    if (existingRootEventId !== correctedRootEventId) {
      if (!sameDefinition) {
        throw new Error("Inventory placement node '" + nodeId + "' belongs to retained root '" + existingRootEventId + "', not '" + correctedRootEventId + "'.");
      }
      continue;
    }
    nextNodes.set(nodeId, {
      definition,
      rootEventId: existingRootEventId,
      assertedByEventId: input.event.eventId,
      ...(current?.retiredByEventId === undefined || replacesRetiredEmbodiment ? {} : { retiredByEventId: current.retiredByEventId }),
    });
  }

  /** Delay next bindings until every changed node has released its old serial. */
  const nextSerialByChangedNodeId = new Map<string, string>();
  for (const nodeId of changedNodeIds) {
    const before = input.node(nodeId)?.definition.embodiedBy;
    const after = node(nodeId)?.definition.embodiedBy;
    const previousSerialIdentity = before === undefined ? undefined : inventorySerialIdentity(before.itemId, before.serialId);
    const nextSerialIdentity = after === undefined ? undefined : inventorySerialIdentity(after.itemId, after.serialId);
    // Stable bindings survive retirement and redundant identical assertions.
    if (previousSerialIdentity === nextSerialIdentity) continue;
    if (previousSerialIdentity !== undefined && boundNodeId(previousSerialIdentity) === nodeId) {
      nextBindings.set(previousSerialIdentity, undefined);
    }
    if (nextSerialIdentity !== undefined) nextSerialByChangedNodeId.set(nodeId, nextSerialIdentity);
  }
  for (const [nodeId, serialIdentity] of nextSerialByChangedNodeId) {
    const existingNodeId = boundNodeId(serialIdentity);
    if (existingNodeId !== undefined && existingNodeId !== nodeId) {
      throw new Error("Embodied serial " + serialIdentity + " is already bound to placement node '" + existingNodeId + "'.");
    }
    nextBindings.set(serialIdentity, nodeId);
  }

  /** Compact changed assertions; no untouched node is copied into the result. */
  const nodeChanges: InventoryPlacementNodeChange[] = [];
  for (const [nodeId, projectedNode] of nextNodes) {
    nodeChanges.push({ nodeId, ...(projectedNode === undefined ? {} : { projectedNode }) });
  }
  /** Compact newly established original owners. */
  const rootChanges: InventoryPlacementNodeRootChange[] = [];
  for (const [nodeId, rootEventId] of nextRoots) rootChanges.push({ nodeId, rootEventId });
  /** Compact final serial-binding assignments or removals. */
  const bindingChanges: InventoryPlacementEmbodimentBindingChange[] = [];
  for (const [serialIdentity, nodeId] of nextBindings) {
    bindingChanges.push({ serialIdentity, ...(nodeId === undefined ? {} : { nodeId }) });
  }
  return { nodeChanges, rootChanges, bindingChanges, touchedEmbodiedNodeIds: [...touchedEmbodiedNodeIds] };
}

/** Select exact replay-proven serialized retirements that replace explicitly omitted history. */
export function inventoryHistoricalReplacementRetirementSerials(
  event: InventoryEventDraft,
  /** Reuse an existing private count cut's physical selection when provided. */
  includesPosition?: (position: InventoryStockPositionKey) => boolean,
): ReadonlyMap<string, InventoryPlacementNodeEmbodiment> {
  /** Only authored replacement serials are retained; unrelated history and metadata are never scanned. */
  const serials = new Map<string, InventoryPlacementNodeEmbodiment>();
  if ((event.historicalRepair?.omittedAssertionIds?.length ?? 0) === 0) return serials;
  /** The planner's final lifetime owner distinguishes movement legs and debt-settling transformations. */
  const retirementAssertionBySerial = new Map<string, string>();
  for (const retirement of event.historicalRepair?.embodimentRetirements ?? []) {
    retirementAssertionBySerial.set(inventorySerialIdentity(retirement.itemId, retirement.serialId), retirement.assertionId);
  }
  if (retirementAssertionBySerial.size === 0) return serials;
  for (const assertion of event.historicalRepair?.assertions ?? []) {
    for (const effect of assertion.event.stockEffects) {
      const { itemId, serialId } = effect.position;
      if (serialId === undefined || effect.measurementsDelta.primary.quantity.amountMinor >= 0 ||
          includesPosition?.(effect.position) === false) continue;
      const identity = inventorySerialIdentity(itemId, serialId);
      if (retirementAssertionBySerial.get(identity) !== assertion.assertionId) continue;
      serials.set(identity, { itemId, serialId });
    }
  }
  return serials;
}

/** Selected event-final facts needed to authorize retirement replacement or revival before placement admission. */
export interface RestoreAuthorizedInventoryPlacementEmbodimentsInput {
  /** Current next assertion after this event's declared metadata changes. */
  readonly node: (nodeId: string) => InventoryProjectedPlacementNodeDefinition | undefined;
  /** Exact event-final positive stock identity for one item-qualified serial. */
  readonly positivePositionId: (serialIdentity: string) => string | undefined;
  /** Only definitions, stock effects and exact historical replacement serials changed by this event. */
  readonly touchedEmbodiedNodeIds: ReadonlySet<string>;
  /** Replay-proven serialized retirements replacing omitted history, selected once by the shared owner. */
  readonly replacementRetirementSerials: ReadonlyMap<string, InventoryPlacementNodeEmbodiment>;
  /** Full event carrying exact correction or historical omission authority. */
  readonly event: InventoryCommittedEvent;
  /** Read one exact retirement envelope to establish correction-chain or historical omission authority. */
  readonly retainedEvent: (eventId: string) => InventoryCommittedEvent | undefined;
}

/** Exact source authority for omitting a serialized retirement from an earlier repair envelope. */
interface HistoricalRepairOmitsEmbodiedRetirementInput {
  /** Explicit omitted assertions prepared once for the current restoration attempt. */
  readonly omittedAssertionIds: ReadonlySet<string>;
  /** Read the one retained envelope that retired this serial. */
  readonly retainedEvent: (eventId: string) => InventoryCommittedEvent | undefined;
  /** Selected envelopes already indexed by item-qualified serial with exact omitted retirement authority. */
  readonly omittedRetirementSerialsByEvent: Map<string, ReadonlySet<string>>;
  /** Envelope that owns the retirement. */
  readonly retirementEventId: string;
  /** Item-qualified serial whose exact retirement assertion must be explicitly omitted. */
  readonly serialIdentity: string;
}

/** Allow revival only when the exact retained repair's serialized retirement is omitted. */
function historicalRepairOmitsEmbodiedRetirement({
  omittedAssertionIds, retainedEvent, omittedRetirementSerialsByEvent, retirementEventId, serialIdentity,
}: HistoricalRepairOmitsEmbodiedRetirementInput): boolean {
  /** Index an exact selected envelope only when one of its retired nodes needs omission authority. */
  let omittedSerials = omittedRetirementSerialsByEvent.get(retirementEventId);
  if (omittedSerials === undefined) {
    const retiredBy = retainedEvent(retirementEventId);
    /** Only exact retirement assertions included in this repair authorize these item-qualified serials. */
    const selected = new Set<string>();
    for (const retirement of retiredBy?.historicalRepair?.embodimentRetirements ?? []) {
      if (omittedAssertionIds.has(retirement.assertionId)) {
        selected.add(inventorySerialIdentity(retirement.itemId, retirement.serialId));
      }
    }
    omittedSerials = selected;
    omittedRetirementSerialsByEvent.set(retirementEventId, selected);
  }
  return omittedSerials.has(serialIdentity);
}

/** Authenticate retirement ownership through the already-admitted correction chain and its exact retiring envelope. */
function inventoryCorrectionOwnsPlacementRetirement(
  event: InventoryCommittedEvent,
  retirementEventId: string,
  retainedEvent: (eventId: string) => InventoryCommittedEvent | undefined,
): boolean {
  const correction = event.correction;
  return correction !== undefined && (
    correction.correctsEventId === retirementEventId ||
    correction.supersedesCorrectionEventId === retirementEventId ||
    retainedEvent(retirementEventId)?.correction?.correctsEventId === correction.correctsEventId
  );
}

/** Advance exact historical retirement ownership or activate authorized live embodiments before placement admission. */
export function restoreAuthorizedInventoryPlacementEmbodiments(
  input: RestoreAuthorizedInventoryPlacementEmbodimentsInput,
): readonly InventoryPlacementNodeUpdate[] {
  /** Only a changed retirement owner or a restored node needs metadata publication. */
  const nodeChanges: InventoryPlacementNodeUpdate[] = [];
  /** Omission authority is needed only when a selected retired node can be restored. */
  const omitted = input.event.historicalRepair?.omittedAssertionIds;
  /** Build omission membership once, when the first selected retired node needs it. */
  let omittedAssertionIds: ReadonlySet<string> | undefined;
  /** Index selected retiring envelopes only for an actual omission-authority check. */
  let omittedRetirementSerialsByEvent: Map<string, ReadonlySet<string>> | undefined;
  for (const nodeId of input.touchedEmbodiedNodeIds) {
    const projected = input.node(nodeId);
    const embodiment = projected?.definition.embodiedBy;
    if (projected === undefined || projected.retiredByEventId === undefined || embodiment === undefined) continue;
    const serialIdentity = inventorySerialIdentity(embodiment.itemId, embodiment.serialId);
    /** The same exact omission proof owns both retirement replacement and later restoration. */
    const omitsRetirement = omitted !== undefined && omitted.length > 0 &&
      historicalRepairOmitsEmbodiedRetirement({
        omittedAssertionIds: omittedAssertionIds ??= new Set(omitted),
        omittedRetirementSerialsByEvent: omittedRetirementSerialsByEvent ??= new Map(),
        retainedEvent: input.retainedEvent, retirementEventId: projected.retiredByEventId,
        serialIdentity,
      });
    if (input.positivePositionId(serialIdentity) === undefined) {
      // A net-zero replacement still changes which retained assertion must be omitted to restore this serial.
      if (omitsRetirement && input.replacementRetirementSerials.has(serialIdentity)) {
        nodeChanges.push({ nodeId, projectedNode: { ...projected, retiredByEventId: input.event.eventId } });
      }
      continue;
    }
    /** The shared authority also covers earlier same-root retirements across intervening corrections. */
    const correctsRetirement = inventoryCorrectionOwnsPlacementRetirement(
      input.event, projected.retiredByEventId, input.retainedEvent,
    );
    if (!correctsRetirement && !omitsRetirement) {
      throw new Error("Retired embodied serial " + serialIdentity + " cannot become current stock again without correcting its retirement event.");
    }
    const { retiredByEventId: _retiredByEventId, ...restoredProjection } = projected;
    nodeChanges.push({ nodeId, projectedNode: { ...restoredProjection, assertedByEventId: input.event.eventId } });
  }
  return nodeChanges;
}

/** One derived batch sent to the existing placement semantic owner. */
export interface InventoryEmbodimentPlacementBatch {
  /** Event establishing all resulting edges. */
  readonly eventId: string;
  /** Changes validated together against their final parent forest. */
  readonly changes: readonly InventoryPlacementChange[];
  /** Destination policy from event-final node metadata. */
  readonly acceptsPlacement: (nodeId: string) => boolean;
}

/** Selected topology access owned by one private planning or replay attempt. */
export interface InventoryEmbodimentPlacementContext {
  /** Read the selected node's current parent after earlier batches in this attempt. */
  readonly parentNodeId: (nodeId: string) => string | undefined;
  /** Order only selected nodes using the existing deterministic child-before-parent owner. */
  readonly childrenFirst: (nodeIds: readonly string[]) => readonly string[];
  /** Include both current signed direct-stock rows and immediate child nodes. */
  readonly hasDirectContents: (nodeId: string) => boolean;
  /** Apply one batch with the existing placement semantic owner and update this private context. */
  readonly applyChanges: (input: InventoryEmbodimentPlacementBatch) => void;
}

/** Selected metadata, stock and topology required to synchronize embodied lifetimes. */
export interface ReconcileInventoryPlacementEmbodimentsInput {
  /** Pre-event assertion, captured before any private batch metadata mutation. */
  readonly previousNode: (nodeId: string) => InventoryProjectedPlacementNodeDefinition | undefined;
  /** Event-final assertion with authorized restorations already active. */
  readonly node: (nodeId: string) => InventoryProjectedPlacementNodeDefinition | undefined;
  /** Historical/current serial binding after this event's declared metadata changes. */
  readonly boundNodeId: (serialIdentity: string) => string | undefined;
  /** Validated event-final positive position identity for one serial. */
  readonly positivePositionId: (serialIdentity: string) => string | undefined;
  /** Read one selected event-final exact stock row. */
  readonly position: (positionId: string) => InventoryStockPosition | undefined;
  /** Only definitions and serial stock changed by this event. */
  readonly touchedEmbodiedNodeIds: ReadonlySet<string>;
  /** Real selected topology and direct contents, including changes already applied in this event. */
  readonly placement: InventoryEmbodimentPlacementContext;
  /** Event responsible for derived edges and retirement metadata. */
  readonly eventId: string;
  /** Retained metadata root whose replacement has already passed corrected-history replay. */
  readonly correctedRootEventId?: string;
  /** Existing occurrence-cut edge selection; omitted for ordinary complete events. */
  readonly selectPlacementChanges?: (changes: readonly InventoryPlacementChange[]) => readonly InventoryPlacementChange[];
}

/** Compact derived edges and retirement metadata produced by the same embodiment owner. */
export interface InventoryPlacementEmbodimentResult {
  /** Nodes retired only after their final direct contents have been checked. */
  readonly nodeChanges: readonly InventoryPlacementNodeUpdate[];
  /** Derived live-parent batch followed by permitted child-first retirement removals. */
  readonly placementChanges: readonly InventoryPlacementChange[];
}

/** Apply live embodied edges together, then retire depleted carriers in selected child-first order. */
export function reconcileInventoryPlacementEmbodiments(
  input: ReconcileInventoryPlacementEmbodimentsInput,
): InventoryPlacementEmbodimentResult {
  /** Preserve the existing selected retirement order before any live-parent batch. */
  const nodeIds = input.placement.childrenFirst([...input.touchedEmbodiedNodeIds]);
  /** Every live parent change must be validated as one final forest. */
  const liveParentChanges: InventoryPlacementChange[] = [];
  /** Depleted carriers retain the selected child-before-parent order. */
  const retiringNodes = new Map<string, InventoryProjectedPlacementNodeDefinition>();
  /** Only actual derived changes are retained for native publication. */
  const placementChanges: InventoryPlacementChange[] = [];
  /** Retirement changes are applied by the caller to its node workspace after successful reconciliation. */
  const nodeChanges: InventoryPlacementNodeUpdate[] = [];
  for (const nodeId of nodeIds) {
    const projected = input.node(nodeId);
    const embodiment = projected?.definition.embodiedBy;
    if (projected === undefined || embodiment === undefined) continue;
    const serialIdentity = inventorySerialIdentity(embodiment.itemId, embodiment.serialId);
    if (input.boundNodeId(serialIdentity) !== nodeId) {
      throw new Error("Embodied serial " + serialIdentity + " is not bound to placement node '" + nodeId + "'.");
    }
    const positivePositionId = input.positivePositionId(serialIdentity);
    // Authorized restorations were activated before stock and placement admission.
    if (projected.retiredByEventId !== undefined) continue;
    if (positivePositionId === undefined) {
      retiringNodes.set(nodeId, projected);
      continue;
    }
    const position = input.position(positivePositionId);
    if (position === undefined) throw new Error("Embodied serial index " + serialIdentity + " references missing stock.");
    const currentParentNodeId = input.placement.parentNodeId(nodeId);
    const rawChange: InventoryPlacementChange = {
      nodeId,
      ...(currentParentNodeId === undefined ? {} : { fromParentNodeId: currentParentNodeId }),
      ...(position.key.placementNodeId === undefined ? {} : { toParentNodeId: position.key.placementNodeId }),
    };
    const scopedChanges = input.selectPlacementChanges === undefined ? [rawChange] : input.selectPlacementChanges([rawChange]);
    const scopedChange = scopedChanges[0];
    if (scopedChange === undefined || scopedChange.fromParentNodeId === scopedChange.toParentNodeId) continue;
    const desiredParentNodeId = scopedChange.toParentNodeId;
    if (desiredParentNodeId !== undefined && input.node(desiredParentNodeId)?.retiredByEventId !== undefined) {
      throw new Error("Embodied placement node '" + nodeId + "' cannot move into retired node '" + desiredParentNodeId + "'.");
    }
    liveParentChanges.push(scopedChange);
  }
  if (liveParentChanges.length > 0) {
    input.placement.applyChanges({
      eventId: input.eventId, changes: liveParentChanges,
      /** Resolve each destination from the same event-final metadata used by stock admission. */
      acceptsPlacement: (parentNodeId) => {
        const parent = input.node(parentNodeId);
        return parent?.retiredByEventId === undefined && parent?.definition.acceptsPlacement !== false;
      },
    });
    for (const change of liveParentChanges) placementChanges.push(change);
  }
  for (const [nodeId, projected] of retiringNodes) {
    const previous = input.previousNode(nodeId);
    const previousEmbodiment = previous?.definition.embodiedBy;
    const currentEmbodiment = projected.definition.embodiedBy;
    /** Corrected replay may introduce or replace an embodiment that was depleted later in that history. */
    const correctedIncarnation = input.correctedRootEventId !== undefined &&
      (previous === undefined || previous.rootEventId === input.correctedRootEventId) &&
      projected.rootEventId === input.correctedRootEventId &&
      projected.assertedByEventId === input.eventId;
    // Ordinary depletion still requires the same established resource. A correction must own
    // this exact retained node; its existing historical planner has checked the embodiment's live cut.
    if (currentEmbodiment === undefined ||
        (!correctedIncarnation &&
          (previousEmbodiment === undefined || previous?.retiredByEventId !== undefined ||
           inventorySerialIdentity(previousEmbodiment.itemId, previousEmbodiment.serialId) !==
             inventorySerialIdentity(currentEmbodiment.itemId, currentEmbodiment.serialId)))) {
      throw new Error("Placement node '" + nodeId + "' cannot be embodied without one live serialized resource.");
    }
    if (input.placement.hasDirectContents(nodeId)) {
      throw new Error("Embodied placement node '" + nodeId + "' must be empty before its unique resource can leave or become generic.");
    }
    const currentParentNodeId = input.placement.parentNodeId(nodeId);
    if (currentParentNodeId !== undefined) {
      const retireChange: InventoryPlacementChange = { nodeId, fromParentNodeId: currentParentNodeId };
      const scopedRetire = input.selectPlacementChanges === undefined ? [retireChange] : input.selectPlacementChanges([retireChange]);
      if (scopedRetire.length > 0) {
        input.placement.applyChanges({
          eventId: input.eventId, changes: scopedRetire,
          /** Retiring a node only removes its parent edge. */
          acceptsPlacement: () => true,
        });
        for (const change of scopedRetire) placementChanges.push(change);
      }
    }
    nodeChanges.push({ nodeId, projectedNode: { ...projected, retiredByEventId: input.eventId } });
  }
  return { nodeChanges, placementChanges };
}

/** Final contents required when this event declares a placement node non-accepting. */
export interface AssertInventoryPlacementDefinitionsAcceptContentsInput {
  /** Node definitions actually asserted by this event. */
  readonly definitions: readonly InventoryPlacementNodeDefinition[];
  /** Current signed direct stock and child membership after all event-final edges. */
  readonly hasDirectContents: (nodeId: string) => boolean;
}

/** Keep non-accepting node declarations empty after all stock and topology changes. */
export function assertInventoryPlacementDefinitionsAcceptContents(
  input: AssertInventoryPlacementDefinitionsAcceptContentsInput,
): void {
  for (const definition of input.definitions) {
    if (definition.acceptsPlacement !== false || !input.hasDirectContents(definition.nodeId)) continue;
    throw new Error("Placement node '" + definition.nodeId + "' cannot reject placement while it still has direct contents.");
  }
}

/** Stable current placement-node comparison including policy, identifiers, and metadata. */
function inventoryPlacementNodeDefinitionFingerprint(
  definition: InventoryPlacementNodeDefinition,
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

/** Explicit topology changes and the metadata governing their physical ownership. */
export interface AssertInventoryExplicitPlacementChangesInput {
  /** Complete requested placement edges before embodiment-derived movement. */
  readonly changes: readonly InventoryPlacementChange[];
  /** Event-final metadata for each selected node. */
  readonly node: (nodeId: string) => InventoryProjectedPlacementNodeDefinition | undefined;
}

/** Preserve the same live embodiment and retirement rules for explicit canonical and native moves. */
export function assertInventoryExplicitPlacementChanges(input: AssertInventoryExplicitPlacementChangesInput): void {
  for (const change of input.changes) {
    const projected = input.node(change.nodeId);
    if (projected?.retiredByEventId === undefined && projected?.definition.embodiedBy !== undefined) {
      throw new Error(`Embodied placement node '${change.nodeId}' must move through its unique stock instance.`);
    }
    if (projected?.retiredByEventId !== undefined) {
      throw new Error(`Retired placement node '${change.nodeId}' cannot move.`);
    }
  }
}
