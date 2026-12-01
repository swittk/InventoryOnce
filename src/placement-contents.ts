import type { InventoryPlacementState } from "./placement.js";
import type { InventoryProjectionState } from "./projection.js";
import { inventorySparseRecordValue } from "./sparse-record.js";

/** Require a placement node to allow direct stock in a plan or stock event. */
export function assertInventoryStockPlacementAcceptsStock(
  placementNodes: InventoryProjectionState["placementNodes"],
  nodeId: string
): void {
  const node = inventorySparseRecordValue(placementNodes, nodeId);
  if (node?.retiredByEventId !== undefined) {
    throw new Error(`Retired placement node '${nodeId}' cannot receive stock.`);
  }
  if (node?.definition.acceptsPlacement === false) {
    throw new Error(`Placement node '${nodeId}' does not accept stock.`);
  }
}

/** Check both direct stock, including deficits, and child nodes before depleting a carrier. */
export function inventoryPlacementHasContents(
  placement: InventoryPlacementState,
  positionIdsByPlacementNodeId: Readonly<Record<string, readonly string[]>>,
  nodeId: string
): boolean {
  return (inventorySparseRecordValue(positionIdsByPlacementNodeId, nodeId)?.length ?? 0) > 0 ||
    (inventorySparseRecordValue(placement.childNodeIdsByParentNodeId, nodeId)?.length ?? 0) > 0;
}
