import { assertInventoryEpochMilliseconds } from "./events.js";
import { compareInventoryIdentityText } from "./ordering.js";
import { inventoryLotIdentity, inventorySerialIdentity, type InventoryStockPosition, type InventoryStockPositionKey } from "./model.js";
import type { InventoryProjectedLotDefinition, InventoryProjectionState } from "./projection.js";
import type { InventoryReservation, InventoryReservationAllocation } from "./reservations.js";
import { inventorySparseRecordValue } from "./sparse-record.js";
import { inventoryLotAndPlacementUseBy } from "./usability.js";
import {
  inventoryStockPositionMatchesNormalizedSelector,
  type InventoryStockSelector,
} from "./selectors.js";

/** One exact signed position and its current policy evidence. */
export interface InventoryScopedStockPosition {
  /** Published exact key and signed measurement vector. */
  readonly position: InventoryStockPosition;
  /** Direct placement and its ancestors, empty for unresolved stock. */
  readonly ancestry: readonly string[];
  /** Current positive layer origin, absent for signed deficit rows. */
  readonly layerStartedAtEpochMs?: number;
  /** Earliest use-by from the lot and current placement ancestry. */
  readonly effectiveUseByEpochMs?: number;
  /** Live placement node embodied by this exact serial; absent when its node is retired or no embodiment exists. */
  readonly embodiedPlacementNodeId?: string;
}

/** Signed balance for physical reports, which do not look up serial embodiment. */
export type InventoryStockReportRow = Omit<InventoryScopedStockPosition, "embodiedPlacementNodeId">;

/**
 * Lifecycle and exact-hold evidence for a scoped stock read, not a complete reservation.
 * Allocations may include only positions in the pool. An empty list denotes a genuine
 * broad claim; an exact claim with no matching allocation must be omitted.
 * Full retained reservations also satisfy this read contract.
 */
export interface InventoryScopedReservationEvidence extends Pick<InventoryReservation,
  "reservationId" | "itemRevisionId" | "status" | "createdAtEpochMs" | "lastChangedAtEpochMs"> {
  /** Configured expiry deadline, at or after which an active claim no longer holds stock. */
  readonly expiresAtEpochMs?: number;
  /** Occurrence time when the retained terminal lifecycle status was set, when present. */
  readonly statusAtEpochMs?: number;
  /** Retained exact holds relevant to this pool, or an empty list for a broad claim. */
  readonly allocations: readonly InventoryReservationAllocation[];
}

/** Retain lifecycle evidence and selected exact holds; an empty exact trim is never a broad claim. */
export function inventoryScopedReservationEvidence(
  reservation: InventoryReservation,
  allocations: readonly InventoryReservationAllocation[],
): InventoryScopedReservationEvidence | undefined {
  if (reservation.allocations.length === 0) return reservation;
  if (allocations.length === 0) return undefined;
  return {
    /** Stable claim identity whose lifecycle owns these selected holds. */
    reservationId: reservation.reservationId,
    /** Frozen item revision shared by the retained allocations. */
    itemRevisionId: reservation.itemRevisionId,
    /** Retained lifecycle status at the requested cut. */
    status: reservation.status,
    /** Original claim occurrence time. */
    createdAtEpochMs: reservation.createdAtEpochMs,
    /** Latest lifecycle occurrence included in this evidence. */
    lastChangedAtEpochMs: reservation.lastChangedAtEpochMs,
    ...(reservation.expiresAtEpochMs === undefined ? {} : { expiresAtEpochMs: reservation.expiresAtEpochMs }),
    ...(reservation.statusAtEpochMs === undefined ? {} : { statusAtEpochMs: reservation.statusAtEpochMs }),
    /** Only selected nonempty exact holds, preserving their immutable retained values. */
    allocations,
  };
}

/** Signed stock and claim evidence for one selected revision's physical pools. */
export interface InventoryScopedStockPool {
  /** Exact rows in deterministic position-identity order. */
  readonly positions: readonly InventoryScopedStockPosition[];
  /** Exact holds and up to two distinct active broad representatives per revision at the requested time.
   * Physical-only reads return no claim evidence. */
  readonly reservations: readonly InventoryScopedReservationEvidence[];
}

/** Partition an already captured physical pool without a second position query. */
export function inventoryStockRowsByRevision(rows: readonly InventoryScopedStockPosition[]): Map<string, InventoryScopedStockPosition[]> {
  const result = new Map<string, InventoryScopedStockPosition[]>();
  for (const row of rows) {
    const id = row.position.key.itemRevisionId;
    let group = result.get(id);
    if (!group) result.set(id, group = []);
    group.push(row);
  }
  return result;
}

/** One captured placement path node shared by all stock below it. */
interface StockPoolPlacementPath {
  /** Identity of this placement in the retained path. */
  readonly nodeId: string;
  /** The shared remainder of the path toward the root. */
  readonly parent: StockPoolPlacementPath | undefined;
  /** Earliest placement use-by, if any. */
  readonly useByEpochMs: number | undefined;
  /** Lazily materialized immutable path shared by rows at this captured placement. */
  ancestry?: readonly string[];
}

/** Create pool rows that share captured parent paths and inherited expiry evidence. */
export function inventoryStockPoolRowReader(
  metadata: Pick<InventoryProjectionState, "lots" | "placementNodes" | "placementNodeIdByEmbodiedSerialIdentity">,
  parentNodeId: (nodeId: string) => string | undefined,
  /** Optional indexed lot reader captured under the same published head as these positions. */
  lotByIdentity: (identity: string) => InventoryProjectedLotDefinition | undefined =
    /** Canonical readers resolve the lot directly from their captured metadata. */
    (identity) => inventorySparseRecordValue(metadata.lots, identity),
): (position: InventoryStockPosition, layerStartedAtEpochMs: number | undefined) => InventoryScopedStockPosition {
  /** Capture each related direct edge and its inherited cutoff once per read. */
  const byNode = new Map<string, StockPoolPlacementPath>();
  /** Build one stock row using path and expiry evidence shared with the rest of the pool. */
  function readRow(
    position: InventoryStockPosition,
    layerStartedAtEpochMs: number | undefined,
  ): InventoryScopedStockPosition {
    const { placementNodeId, lotId, itemId } = position.key;
    /** New ancestors are filled from the first retained parent back toward this row. */
    const missing: string[] = [];
    /** The retained parent path, ending at the row's direct node once filled. */
    let placement: StockPoolPlacementPath | undefined;
    let nodeId = placementNodeId;
    while (nodeId !== undefined) {
      placement = byNode.get(nodeId);
      if (placement !== undefined) break;
      missing.push(nodeId);
      nodeId = parentNodeId(nodeId);
    }
    missing.reverse();
    for (const id of missing) {
      const directUseBy = inventorySparseRecordValue(metadata.placementNodes, id)?.definition.useByEpochMs;
      let useByEpochMs = placement?.useByEpochMs;
      if (directUseBy !== undefined) {
        assertInventoryEpochMilliseconds(directUseBy, "placement-node useByEpochMs");
        if (useByEpochMs === undefined || directUseBy < useByEpochMs) useByEpochMs = directUseBy;
      }
      placement = {
        /** Direct node represented by this link. */
        nodeId: id,
        /** Previously captured path above this link. */
        parent: placement,
        /** Earliest cutoff from this link through the root. */
        useByEpochMs,
      };
      byNode.set(id, placement);
    }
    const lotExpires = lotId === undefined
      ? undefined
      : lotByIdentity(inventoryLotIdentity(itemId, lotId))?.definition.expiresAtEpochMs;
    const effectiveUseByEpochMs = inventoryLotAndPlacementUseBy(lotExpires, placement?.useByEpochMs);
    const serialId = position.key.serialId;
    const embodiedNodeId = serialId === undefined ? undefined : inventorySparseRecordValue(
      metadata.placementNodeIdByEmbodiedSerialIdentity, inventorySerialIdentity(itemId, serialId),
    );
    // Serial bindings survive retirement, but only a live node can constrain current physical movement.
    const embodiedNode = embodiedNodeId === undefined ? undefined : inventorySparseRecordValue(metadata.placementNodes, embodiedNodeId);
    const embodiedPlacementNodeId = embodiedNode !== undefined && embodiedNode.retiredByEventId === undefined ? embodiedNodeId : undefined;
    return stockPoolRow(position, placement, layerStartedAtEpochMs, effectiveUseByEpochMs, embodiedPlacementNodeId);
  }
  return readRow;
}

/** Construct one row whose ancestry holds only its captured path. */
function stockPoolRow(
  position: InventoryStockPosition,
  placement: StockPoolPlacementPath | undefined,
  layerStartedAtEpochMs: number | undefined,
  effectiveUseByEpochMs: number | undefined,
  embodiedPlacementNodeId: string | undefined,
): InventoryScopedStockPosition {
  return {
    /** Published signed stock row. */
    position,
    ...(embodiedPlacementNodeId === undefined ? {} : { embodiedPlacementNodeId }),
    /** Materialize one immutable ancestry array per captured placement, only on request. */
    get ancestry(): readonly string[] {
      if (placement?.ancestry !== undefined) return placement.ancestry;
      const ancestry: string[] = [];
      for (let current = placement; current !== undefined; current = current.parent) ancestry.push(current.nodeId);
      if (placement !== undefined) placement.ancestry = ancestry;
      return ancestry;
    },
    ...(layerStartedAtEpochMs === undefined ? {} : { layerStartedAtEpochMs }),
    ...(effectiveUseByEpochMs === undefined ? {} : { effectiveUseByEpochMs }),
  };
}

/** Apply a normalized stock selector with this position's real ancestry. */
export function inventoryScopedStockMatches(
  position: InventoryStockPositionKey,
  selector: InventoryStockSelector,
  ancestry: readonly string[]
): boolean {
  if (selector.withinPlacementNodeIds === undefined) {
    return inventoryStockPositionMatchesNormalizedSelector(position, selector);
  }
  const { withinPlacementNodeIds, ...directSelector } = selector;
  for (const nodeId of ancestry) {
    if (withinPlacementNodeIds.includes(nodeId)) {
      return inventoryStockPositionMatchesNormalizedSelector(position, directSelector);
    }
  }
  return false;
}

/** Exact posting identities and their count, available before traversal. */
export interface InventorySubtreeStockPostings {
  /** Number of direct posts at this node. */
  readonly size: number;
  /** Exact posting identities in adapter order. */
  readonly ids: Iterable<string>;
}

/** Exact direct stock postings and direct-child indexes used by a bounded subtree query. */
interface InventorySubtreeStockIndexes {
  /** Read direct stock identities without materializing positions. */
  positionIds(nodeId: string): InventorySubtreeStockPostings;
  /** Read immediate child postings without copying or sorting them. */
  childNodeIds(nodeId: string): InventorySubtreeStockPostings;
}

/**
 * Enumerate selective subtree stock without traversing an arbitrarily large
 * mostly empty topology. Once the graph/index search would cost as much as
 * the item/revision candidates, return undefined to use that existing index.
 */
export function candidateSubtreePositionIds(
  indexes: InventorySubtreeStockIndexes,
  rootNodeIds: readonly string[],
  itemCandidateCount: number
): readonly string[] | undefined {
  // With small item scopes, filtering a few rows is cheaper than graph work.
  if (itemCandidateCount < 128) return undefined;
  /** Placement nodes already inspected, counted once even when roots overlap. */
  const visitedNodes = new Set<string>();
  /** Exact stock postings collected across the visited subtree. */
  const candidates: string[] = [];
  for (const rootNodeId of rootNodeIds) {
    /** Children still to inspect in the published placement graph. */
    const pending = [rootNodeId];
    while (pending.length > 0) {
      const nodeId = pending.pop();
      if (nodeId === undefined) break;
      // Several selected roots can overlap. A direct-stock identity must be
      // considered exactly once, regardless of the number of matching roots.
      if (visitedNodes.has(nodeId)) continue;
      if (visitedNodes.size + 1 >= itemCandidateCount) {
        return undefined;
      }
      visitedNodes.add(nodeId);
      const directPositions = indexes.positionIds(nodeId);
      if (candidates.length + directPositions.size >= itemCandidateCount) return undefined;
      for (const positionId of directPositions.ids) candidates.push(positionId);
      const children = indexes.childNodeIds(nodeId);
      // Check the complete worklist before iterating the child postings.
      if (
        children.size + pending.length + visitedNodes.size >=
        itemCandidateCount
      ) {
        return undefined;
      }
      for (const child of children.ids) {
        pending.push(child);
      }
    }
  }
  candidates.sort(compareInventoryIdentityText);
  return candidates;
}
