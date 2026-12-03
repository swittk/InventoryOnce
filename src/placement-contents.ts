import type { InventoryMeasurementVector } from "./measurements.js";
import type { InventoryPlacementState } from "./placement.js";
import type { InventoryProjectionState } from "./projection.js";
import { inventorySparseRecordValue } from "./sparse-record.js";

/** Require an accepting live node for direct stock additions, while permitting a nonpositive removal delta. */
export function assertInventoryStockPlacementAcceptsStock(
  placementNodes: InventoryProjectionState["placementNodes"],
  nodeId: string,
  /** A signed event delta may remove stock; an omitted delta keeps unconditional destination validation. */
  measurements?: InventoryMeasurementVector,
): void {
  if (measurements !== undefined && measurements.primary.quantity.amountMinor <= 0 &&
      measurements.independent.every(/** No positive independent axis may enter a closed node. */ (measured) => measured.quantity.amountMinor <= 0)) return;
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
