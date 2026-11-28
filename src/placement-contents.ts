import type { InventoryPlacementState } from "./placement.js";
import { inventorySparseRecordValue } from "./sparse-record.js";

/** Check both direct stock, including deficits, and child nodes before depleting a carrier. */
export function inventoryPlacementHasContents(
  placement: InventoryPlacementState,
  positionIdsByPlacementNodeId: Readonly<Record<string, readonly string[]>>,
  nodeId: string
): boolean {
  return (inventorySparseRecordValue(positionIdsByPlacementNodeId, nodeId)?.length ?? 0) > 0 ||
    (inventorySparseRecordValue(placement.childNodeIdsByParentNodeId, nodeId)?.length ?? 0) > 0;
}
