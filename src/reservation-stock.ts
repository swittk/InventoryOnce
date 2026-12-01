import { inventoryRecordedDeficitPoolSelector, inventorySelectedDeficitPlacementNodeIds } from "./deficits.js";
import { assertInventoryEpochMilliseconds } from "./events.js";
import { inventoryStockPositionIdentity, type InventoryStockPosition, type InventoryStockPositionKey } from "./model.js";
import type { InventoryProjectionState } from "./projection.js";
import { inventoryStockPositionMatchesSelector, type InventoryPlacementScope, type InventoryStockSelector } from "./selectors.js";
import { createInventorySparseRecord, setInventorySparseRecordValue } from "./sparse-record.js";
import type { InventoryScopedStockPosition } from "./stock-scope.js";
import { inventoryPositionIsExpiredAt } from "./usability.js";

/** Physical dependencies of a complete reservation competition component, without unrelated world state. */
export interface InventoryReservationStockContext {
  /** Exact signed positions in the component's complete deficit pools. */
  readonly positions: Readonly<Record<string, InventoryStockPosition>>;
  /** Exact position identities grouped by their retained item revision. */
  readonly positionIdsByItemRevisionId: Readonly<Record<string, readonly string[]>>;
  /** Exact position identities grouped by their direct signed-stock pool. */
  readonly positionIdsByPlacementNodeId: Readonly<Record<string, readonly string[]>>;
  /** Accepted ancestry for the requested selectors and exact physical dependencies. */
  readonly placement: InventoryPlacementScope;
  /** Decide expiry from the accepted lot and placement metadata, including empty allocated positions. */
  readonly isExpiredAt: (position: InventoryStockPositionKey, atEpochMs: number) => boolean;
  /** Resolve direct signed-stock pools selected by one claim without traversing unrelated topology. */
  readonly deficitPlacementNodeIds: (selector: InventoryStockSelector, itemRevisionId: string) => readonly string[];
}

/** A real canonical projection or an explicit selected competition component. */
export type InventoryReservationStockSource = InventoryProjectionState | InventoryReservationStockContext;

/** Reuse canonical indexes or the already captured scoped stock owner for the same reservation reducers. */
export function inventoryReservationStockContext(source: InventoryReservationStockSource): InventoryReservationStockContext {
  if ("isExpiredAt" in source) return source;
  return {
    positions: source.positions,
    positionIdsByItemRevisionId: source.positionIdsByItemRevisionId,
    positionIdsByPlacementNodeId: source.positionIdsByPlacementNodeId,
    placement: source.placement,
    /** Canonical callers retain their exact lot and ancestor metadata. */
    isExpiredAt: (position, atEpochMs) => inventoryPositionIsExpiredAt(source, position, atEpochMs),
    /** Reuse the canonical selective position index for hierarchy scopes. */
    deficitPlacementNodeIds: (selector, itemRevisionId) => inventorySelectedDeficitPlacementNodeIds(source, selector, itemRevisionId),
  };
}

/** Accepted physical rows and metadata for one scoped reservation calculation. */
export interface CreateInventoryReservationStockContextInput {
  /** Complete selected signed pools, including recorded deficit burden. */
  readonly rows: readonly InventoryScopedStockPosition[];
  /** Captured direct-to-root paths for every requested selector and physical dependency. */
  readonly ancestry: (nodeId: string) => readonly string[];
  /** Captured use-by evidence for present and empty exact allocations. */
  readonly effectiveUseByEpochMs: (position: InventoryStockPositionKey) => number | undefined;
}

/** Index one selected stock component while preserving the shared feasibility and expiry semantics. */
export function createInventoryReservationStockContext(input: CreateInventoryReservationStockContextInput): InventoryReservationStockContext {
  const positions = createInventorySparseRecord<InventoryStockPosition>();
  const positionIdsByItemRevisionId = createInventorySparseRecord<string[]>();
  const positionIdsByPlacementNodeId = createInventorySparseRecord<string[]>();
  for (const row of input.rows) {
    const position = row.position;
    const identity = inventoryStockPositionIdentity(position.key);
    if (positions[identity] !== undefined) continue;
    setInventorySparseRecordValue(positions, identity, position);
    const ids = positionIdsByItemRevisionId[position.key.itemRevisionId];
    if (ids === undefined) setInventorySparseRecordValue(positionIdsByItemRevisionId, position.key.itemRevisionId, [identity]);
    else ids.push(identity);
    const nodeId = position.key.placementNodeId;
    if (nodeId !== undefined) {
      const directIds = positionIdsByPlacementNodeId[nodeId];
      if (directIds === undefined) setInventorySparseRecordValue(positionIdsByPlacementNodeId, nodeId, [identity]);
      else directIds.push(identity);
    }
  }
  // The shared deficit index uses binary membership tests over exact identity order.
  for (const ids of Object.values(positionIdsByItemRevisionId)) ids.sort();
  for (const ids of Object.values(positionIdsByPlacementNodeId)) ids.sort();
  return {
    positions,
    positionIdsByItemRevisionId,
    positionIdsByPlacementNodeId,
    placement: input.ancestry,
    /** Expiry is inclusive and uses the same accepted metadata for every authority cut. */
    isExpiredAt: (position, atEpochMs) => {
      assertInventoryEpochMilliseconds(atEpochMs, "position query atEpochMs");
      const useBy = input.effectiveUseByEpochMs(position);
      return useBy !== undefined && useBy <= atEpochMs;
    },
    /** A hierarchy contributes only occupied signed pools plus its explicit roots. */
    deficitPlacementNodeIds: (selector, itemRevisionId) => {
      if (selector.withinPlacementNodeIds === undefined) return selector.placementNodeIds ?? [];
      const selected = new Set<string>(selector.placementNodeIds === undefined ? selector.withinPlacementNodeIds : []);
      const poolSelector = inventoryRecordedDeficitPoolSelector(selector, itemRevisionId);
      for (const identity of positionIdsByItemRevisionId[itemRevisionId] ?? []) {
        const position = positions[identity]!;
        const nodeId = position.key.placementNodeId;
        if (nodeId !== undefined && inventoryStockPositionMatchesSelector(position.key, poolSelector, input.ancestry)) selected.add(nodeId);
      }
      return [...selected].sort();
    },
  };
}
