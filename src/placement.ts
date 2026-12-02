import { compareInventoryIdentityText } from "./ordering.js";
import {
  assertInventoryIdentity,
  type PlacementNodeId,
} from "./model.js";
import {
  cloneInventorySparseRecord,
  createInventorySparseRecord,
  deleteInventorySparseRecordValue,
  inventorySparseRecordValue,
  setInventorySparseRecordValue,
} from "./sparse-record.js";

/** One immutable direct-parent transition carried by an inventory event. */
export interface InventoryPlacementChange {
  /** Physical/logical node whose direct placement changes. */
  readonly nodeId: PlacementNodeId;
  /** Exact earlier direct parent, or omission when the node was unplaced. */
  readonly fromParentNodeId?: PlacementNodeId;
  /** Exact new direct parent, or omission when the node becomes unplaced. */
  readonly toParentNodeId?: PlacementNodeId;
}

/** One currently effective direct placement edge plus the event that established it. */
export interface InventoryPlacementRelation {
  /** Physical/logical child node. */
  readonly nodeId: PlacementNodeId;
  /** Direct parent accepting this node. */
  readonly parentNodeId: PlacementNodeId;
  /** Event that established this current edge. */
  readonly createdByEventId: string;
}

/** Current generic placement forest and its rebuildable child index. */
export interface InventoryPlacementState {
  /** Current direct-parent edge keyed by exact child node identity. */
  readonly relationByNodeId: Readonly<
    Record<PlacementNodeId, InventoryPlacementRelation>
  >;
  /** Direct child node identities grouped by exact parent node identity. */
  readonly childNodeIdsByParentNodeId: Readonly<
    Record<PlacementNodeId, readonly PlacementNodeId[]>
  >;
}

/** Inputs for applying one event's placement changes atomically. */
export interface ApplyInventoryPlacementChangesInput {
  /** Current placement forest. */
  readonly state: InventoryPlacementState;
  /** Event establishing every resulting edge. */
  readonly eventId: string;
  /** Already-normalized direct-parent changes. */
  readonly changes: readonly InventoryPlacementChange[];
  /** Return whether one target node currently accepts direct placement. */
  readonly acceptsPlacement: (nodeId: PlacementNodeId) => boolean;
  /** Mutate only a private batch/cold-replay forest; single-event callers keep copy-on-write. */
  readonly mutatePrivateBatch?: boolean;
}

/** Create an empty placement forest with no hidden roots. */
export function emptyInventoryPlacementState(): InventoryPlacementState {
  return {
    relationByNodeId: createInventorySparseRecord(),
    childNodeIdsByParentNodeId: createInventorySparseRecord(),
  };
}

/** Normalize and detach one placement transition from caller-owned objects. */
export function normalizeInventoryPlacementChange(
  change: InventoryPlacementChange
): InventoryPlacementChange {
  if (change === null || typeof change !== "object" || Array.isArray(change)) {
    throw new Error("Placement change must be an object.");
  }
  assertInventoryIdentity(change.nodeId, "placement nodeId");
  if (change.fromParentNodeId !== undefined) {
    assertInventoryIdentity(
      change.fromParentNodeId,
      "placement fromParentNodeId"
    );
  }
  if (change.toParentNodeId !== undefined) {
    assertInventoryIdentity(change.toParentNodeId, "placement toParentNodeId");
  }
  if (change.fromParentNodeId === change.toParentNodeId) {
    throw new Error("Placement change must alter the node's direct parent.");
  }
  if (change.toParentNodeId === change.nodeId) {
    throw new Error("A placement node cannot be its own direct parent.");
  }
  return {
    nodeId: change.nodeId,
    ...(change.fromParentNodeId === undefined
      ? {}
      : { fromParentNodeId: change.fromParentNodeId }),
    ...(change.toParentNodeId === undefined
      ? {}
      : { toParentNodeId: change.toParentNodeId }),
  };
}

/** Selected parent facts and destination policy required to validate one placement batch. */
export interface PlanInventoryPlacementChangesInput {
  /** Event establishing every resulting direct edge. */
  readonly eventId: string;
  /** Requested direct-parent transitions, normalized together before validation. */
  readonly changes: readonly InventoryPlacementChange[];
  /** Read the exact captured parent for selected nodes and their ancestors; undefined means truly unplaced. */
  readonly parentNodeId: (nodeId: PlacementNodeId) => PlacementNodeId | undefined;
  /** Return whether one destination accepts direct placement under event-final metadata. */
  readonly acceptsPlacement: (nodeId: PlacementNodeId) => boolean;
}

/** Validate one complete final forest and return only its normalized direct-edge changes. */
export function planInventoryPlacementChanges({
  eventId,
  changes,
  parentNodeId,
  acceptsPlacement,
}: PlanInventoryPlacementChangesInput): readonly InventoryPlacementChange[] {
  if (changes.length === 0) return [];
  assertInventoryIdentity(eventId, "placement eventId");
  /** Detached transitions retain caller order through validation and publication. */
  const normalizedChanges = changes.map(normalizeInventoryPlacementChange);
  /** Only changed edges are overlaid; an explicit undefined value makes that node a root. */
  const nextParentByNodeId = new Map<PlacementNodeId, PlacementNodeId | undefined>();
  for (const change of normalizedChanges) {
    if (nextParentByNodeId.has(change.nodeId)) {
      throw new Error("Placement event changes node '" + change.nodeId + "' more than once.");
    }
    const currentParentNodeId = parentNodeId(change.nodeId);
    if (currentParentNodeId !== change.fromParentNodeId) {
      throw new Error(
        "Placement node '" + change.nodeId + "' expected parent '" +
        (change.fromParentNodeId ?? "<unplaced>") + "', not '" +
        (currentParentNodeId ?? "<unplaced>") + "'.",
      );
    }
    nextParentByNodeId.set(change.nodeId, change.toParentNodeId);
  }
  /** Cycle checks see every final edge, including explicit removal of a current parent. */
  const finalParentNodeId = (nodeId: PlacementNodeId): PlacementNodeId | undefined =>
    nextParentByNodeId.has(nodeId) ? nextParentByNodeId.get(nodeId) : parentNodeId(nodeId);
  /** Only multi-change batches can reuse acyclic suffixes under this fixed final-edge overlay. */
  const completedFinalPaths = normalizedChanges.length > 1 ? new Set<PlacementNodeId>() : undefined;
  for (const change of normalizedChanges) {
    const destinationNodeId = change.toParentNodeId;
    if (destinationNodeId === undefined) continue;
    if (!acceptsPlacement(destinationNodeId)) {
      throw new Error("Placement node '" + destinationNodeId + "' does not accept direct placement.");
    }
    assertPlacementChangeHasNoCycle(finalParentNodeId, change.nodeId, completedFinalPaths);
  }
  return normalizedChanges;
}

/** Apply validated direct-parent changes and update only their touched child-index rows. */
export function applyInventoryPlacementChanges({
  state,
  eventId,
  changes,
  acceptsPlacement,
  mutatePrivateBatch = false,
}: ApplyInventoryPlacementChangesInput): InventoryPlacementState {
  if (changes.length === 0) return state;
  /** Use the same semantic plan as selected native publication. */
  const normalizedChanges = planInventoryPlacementChanges({
    eventId,
    changes,
    acceptsPlacement,
    /** Canonical and selected native plans share the same current-parent semantic boundary. */
    parentNodeId: (nodeId) => inventorySparseRecordValue(state.relationByNodeId, nodeId)?.parentNodeId,
  });
  // A batch already owns its detached maps. Clone only for public single-event replay.
  const relations: Record<PlacementNodeId, InventoryPlacementRelation> = mutatePrivateBatch
    ? (state.relationByNodeId as Record<PlacementNodeId, InventoryPlacementRelation>)
    : cloneInventorySparseRecord(state.relationByNodeId);
  for (const change of normalizedChanges) {
    if (change.toParentNodeId === undefined) {
      deleteInventorySparseRecordValue(relations, change.nodeId);
    } else {
      setInventorySparseRecordValue(relations, change.nodeId, {
        nodeId: change.nodeId,
        parentNodeId: change.toParentNodeId,
        createdByEventId: eventId,
      });
    }
  }
  /** Own or copy retained child postings before updating the touched parent buckets. */
  const childrenByParent: Record<PlacementNodeId, readonly PlacementNodeId[]> = mutatePrivateBatch
    ? (state.childNodeIdsByParentNodeId as Record<PlacementNodeId, readonly PlacementNodeId[]>)
    : cloneInventorySparseRecord(state.childNodeIdsByParentNodeId);
  /** Mutable child sets only for parents touched by this event. */
  const touchedChildren = new Map<PlacementNodeId, Set<PlacementNodeId>>();
  /** Return the mutable child set for one parent touched by this event. */
  const mutableChildren = (parentNodeId: PlacementNodeId): Set<PlacementNodeId> => {
    const existing = touchedChildren.get(parentNodeId);
    if (existing !== undefined) return existing;
    const created = new Set(inventorySparseRecordValue(childrenByParent, parentNodeId) ?? []);
    touchedChildren.set(parentNodeId, created);
    return created;
  };
  for (const change of normalizedChanges) {
    if (change.fromParentNodeId !== undefined) mutableChildren(change.fromParentNodeId).delete(change.nodeId);
    if (change.toParentNodeId !== undefined) mutableChildren(change.toParentNodeId).add(change.nodeId);
  }
  for (const [parentNodeId, childNodeIds] of touchedChildren) {
    if (childNodeIds.size === 0) {
      deleteInventorySparseRecordValue(childrenByParent, parentNodeId);
    } else {
      const ordered = [...childNodeIds];
      ordered.sort(compareInventoryIdentityText);
      setInventorySparseRecordValue(childrenByParent, parentNodeId, ordered);
    }
  }
  return { relationByNodeId: relations, childNodeIdsByParentNodeId: childrenByParent };
}

/** Return one node's current direct parent, or undefined when it is a root/unplaced node. */
export function inventoryPlacementParentNodeId(
  state: InventoryPlacementState,
  nodeId: PlacementNodeId
): PlacementNodeId | undefined {
  assertInventoryIdentity(nodeId, "placement nodeId");
  return inventorySparseRecordValue(state.relationByNodeId, nodeId)?.parentNodeId;
}

/** Inputs for ordering selected embodied nodes without visiting unrelated placement rows. */
export interface InventoryPlacementNodesChildrenFirstInput {
  /** Validated current placement forest used only for selected direct-parent lookups. */
  readonly state: InventoryPlacementState;
  /** Already selected node identities; this function never changes the caller's list. */
  readonly nodeIds: readonly PlacementNodeId[];
}

/** Selected direct parents needed to order touched embodied nodes for retirement. */
export interface InventoryPlacementNodesChildrenFirstFromParentsInput {
  /** Already selected node identities; the caller's list is never changed. */
  readonly nodeIds: readonly PlacementNodeId[];
  /** Read only one selected node's current direct parent. */
  readonly parentNodeId: (nodeId: PlacementNodeId) => PlacementNodeId | undefined;
}

/** Read canonical direct parents through the same selected child-before-parent owner. */
export function inventoryPlacementNodesChildrenFirst({
  state,
  nodeIds,
}: InventoryPlacementNodesChildrenFirstInput): readonly PlacementNodeId[] {
  return inventoryPlacementNodesChildrenFirstFromParents({
    nodeIds,
    /** Only selected direct edges are needed by the ordering algorithm. */
    parentNodeId: (nodeId) => inventorySparseRecordValue(state.relationByNodeId, nodeId)?.parentNodeId,
  });
}

/** Order selected children before parents, preserving identity order between selected components. */
export function inventoryPlacementNodesChildrenFirstFromParents({
  parentNodeId,
  nodeIds,
}: InventoryPlacementNodesChildrenFirstFromParentsInput): readonly PlacementNodeId[] {
  if (nodeIds.length < 2) return nodeIds;
  /** Membership limits every ordering edge to the selected component. */
  const selectedNodeIds = new Set(nodeIds);
  /** Ascending roots and siblings make the selected traversal deterministic. */
  const sortedNodeIds = [...selectedNodeIds].sort(compareInventoryIdentityText);
  /** Selected children grouped only under a selected current direct parent. */
  const childrenBySelectedParent = new Map<PlacementNodeId, PlacementNodeId[]>();
  /** Selected roots become a private LIFO work list for the iterative traversal. */
  const pendingNodeIds: PlacementNodeId[] = [];
  for (const nodeId of sortedNodeIds) {
    const selectedParentNodeId = parentNodeId(nodeId);
    if (selectedParentNodeId === undefined || !selectedNodeIds.has(selectedParentNodeId)) {
      pendingNodeIds.push(nodeId);
      continue;
    }
    const children = childrenBySelectedParent.get(selectedParentNodeId);
    if (children === undefined) {
      childrenBySelectedParent.set(selectedParentNodeId, [nodeId]);
    } else {
      children.push(nodeId);
    }
  }
  /** Reverse preorder visits parents first and reverses independent identity order. */
  const parentsBeforeChildren: PlacementNodeId[] = [];
  while (pendingNodeIds.length > 0) {
    const nodeId = pendingNodeIds.pop();
    if (nodeId === undefined) break;
    parentsBeforeChildren.push(nodeId);
    for (const childNodeId of childrenBySelectedParent.get(nodeId) ?? []) {
      pendingNodeIds.push(childNodeId);
    }
  }
  // LIFO visited ascending roots and siblings in reverse. Reversing that private
  // sequence puts children first and restores ascending independent components.
  return parentsBeforeChildren.reverse();
}

/** Return whether a node is equal to or descends from one candidate ancestor. */
export function inventoryPlacementNodeIsWithin(
  state: InventoryPlacementState,
  nodeId: PlacementNodeId,
  ancestorNodeId: PlacementNodeId
): boolean {
  assertInventoryIdentity(nodeId, "placement nodeId");
  assertInventoryIdentity(ancestorNodeId, "placement ancestorNodeId");
  let current: PlacementNodeId | undefined = nodeId;
  const visited = new Set<PlacementNodeId>();
  while (current !== undefined) {
    if (current === ancestorNodeId) return true;
    if (visited.has(current)) {
      throw new Error(`Placement graph contains a cycle at '${current}'.`);
    }
    visited.add(current);
    current = inventorySparseRecordValue(
      state.relationByNodeId,
      current
    )?.parentNodeId;
  }
  return false;
}

/** Return a node followed by each direct ancestor up to its unplaced root. */
export function inventoryPlacementAncestry(
  state: InventoryPlacementState,
  nodeId: PlacementNodeId
): readonly PlacementNodeId[] {
  assertInventoryIdentity(nodeId, "placement nodeId");
  const ancestry: PlacementNodeId[] = [];
  const visited = new Set<PlacementNodeId>();
  let current: PlacementNodeId | undefined = nodeId;
  while (current !== undefined) {
    if (visited.has(current)) {
      throw new Error(`Placement graph contains a cycle at '${current}'.`);
    }
    visited.add(current);
    ancestry.push(current);
    current = inventorySparseRecordValue(
      state.relationByNodeId,
      current
    )?.parentNodeId;
  }
  return ancestry;
}

/** Return one node and every current descendant in deterministic traversal order. */
export function inventoryPlacementSubtreeNodeIds(
  state: InventoryPlacementState,
  rootNodeId: PlacementNodeId
): readonly PlacementNodeId[] {
  assertInventoryIdentity(rootNodeId, "placement rootNodeId");
  const result: PlacementNodeId[] = [];
  const pending: PlacementNodeId[] = [rootNodeId];
  const visited = new Set<PlacementNodeId>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) break;
    if (visited.has(current)) {
      throw new Error(`Placement graph contains a cycle at '${current}'.`);
    }
    visited.add(current);
    result.push(current);
    const children =
      inventorySparseRecordValue(
        state.childNodeIdsByParentNodeId,
        current
      ) ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child !== undefined) pending.push(child);
    }
  }
  return result;
}

/** Require the final parent chain for one changed node to remain acyclic. */
function assertPlacementChangeHasNoCycle(
  parentNodeId: (nodeId: PlacementNodeId) => PlacementNodeId | undefined,
  changedNodeId: PlacementNodeId,
  /** Multi-change batches retain nodes proven acyclic under this same final-edge overlay. */
  completedFinalPaths: Set<PlacementNodeId> | undefined,
): void {
  /** Only this changed node and its final ancestor path participate in the cycle check. */
  const visited = new Set<PlacementNodeId>();
  let current: PlacementNodeId | undefined = changedNodeId;
  while (current !== undefined && !completedFinalPaths?.has(current)) {
    if (visited.has(current)) {
      throw new Error(`Placement graph contains a cycle at '${current}'.`);
    }
    visited.add(current);
    current = parentNodeId(current);
  }
  if (completedFinalPaths !== undefined) {
    for (const nodeId of visited) completedFinalPaths.add(nodeId);
  }
}
