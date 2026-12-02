import { inventoryRecordedDeficitPoolSelector, inventorySelectedDeficitPlacementNodeIds } from "./deficits.js";
import { assertInventoryEpochMilliseconds } from "./events.js";
import { inventoryStockPositionIdentity, type InventoryStockPosition, type InventoryStockPositionKey } from "./model.js";
import { candidatePlacementPositionIds, type InventoryProjectionState } from "./projection.js";
import { inventoryStockPositionMatchesSelector, type InventoryPlacementScope, type InventoryStockSelector } from "./selectors.js";
import { createInventorySparseRecord, setInventorySparseRecordValue } from "./sparse-record.js";
import type { InventoryScopedStockPosition, InventorySubtreeStockPostings } from "./stock-scope.js";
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

/** Captured signed indexes and metadata readers for a reservation calculation or private stock trial. */
export interface CreateIndexedInventoryReservationStockContextInput
  extends Omit<CreateInventoryReservationStockContextInput, "rows"> {
  /** Complete exact signed rows of the selected physical dependency component. */
  readonly positions: Readonly<Record<string, InventoryStockPosition>>;
  /** Complete selected identities in deterministic order for each retained item revision. */
  readonly positionIdsByItemRevisionId: Readonly<Record<string, readonly string[]>>;
  /** Complete selected identities in deterministic order for each direct signed-stock pool. */
  readonly positionIdsByPlacementNodeId: Readonly<Record<string, readonly string[]>>;
  /** Optional complete child postings retain bounded selection when revision indexes include unrelated rows. */
  readonly childNodeIds?: (nodeId: string) => InventorySubtreeStockPostings;
}

/** Exact signed rows and sorted postings shared by every selected reservation context. */
type InventoryReservationStockIndexes = Pick<InventoryReservationStockContext,
  "positions" | "positionIdsByItemRevisionId" | "positionIdsByPlacementNodeId">;

/** Build the common deterministic indexes once for any accepted selected row stream. */
function indexInventoryReservationStockPositions(
  physicalPositions: Iterable<InventoryStockPosition>,
): InventoryReservationStockIndexes {
  /** Deduplicate the component's exact signed positions before indexing them. */
  const positions = createInventorySparseRecord<InventoryStockPosition>();
  /** Retain complete selected positions for each revision feasibility group. */
  const positionIdsByItemRevisionId = createInventorySparseRecord<string[]>();
  /** Retain complete selected signed backing at each direct placement. */
  const positionIdsByPlacementNodeId = createInventorySparseRecord<string[]>();
  for (const position of physicalPositions) {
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
    /** Retain each accepted signed row under its exact physical identity. */
    positions,
    /** Reuse deterministic membership for each exact revision. */
    positionIdsByItemRevisionId,
    /** Reuse deterministic membership for each direct signed pool. */
    positionIdsByPlacementNodeId,
  };
}

/** Index one selected stock component while preserving the shared feasibility and expiry semantics. */
export function createInventoryReservationStockContext(input: CreateInventoryReservationStockContextInput): InventoryReservationStockContext {
  /** Stream the already accepted rows without allocating a second position collection. */
  function* positions(): IterableIterator<InventoryStockPosition> {
    for (const row of input.rows) yield row.position;
  }
  return createIndexedInventoryReservationStockContext({
    ...indexInventoryReservationStockPositions(positions()),
    /** Selectors and expiry read this captured physical path. */
    ancestry: input.ancestry,
    /** Empty exact allocations retain the same accepted metadata reader. */
    effectiveUseByEpochMs: input.effectiveUseByEpochMs,
  });
}

/** Retain a competition component's accepted rows with the original placement and expiry authority. */
export function selectInventoryReservationStockContext(
  source: InventoryReservationStockContext,
  positionIds: ReadonlySet<string>,
): InventoryReservationStockContext {
  /** The competition graph selects identities from this same accepted physical context. */
  function* positions(): IterableIterator<InventoryStockPosition> {
    for (const identity of positionIds) yield source.positions[identity]!;
  }
  return bindInventoryReservationStockContext({
    ...indexInventoryReservationStockPositions(positions()),
    /** Component selection preserves the captured physical ancestry. */
    placement: source.placement,
    /** Empty exact allocations retain their original accepted expiry metadata. */
    isExpiredAt: source.isExpiredAt,
  });
}

/** Bind shared feasibility callbacks to these exact indexes and metadata readers, including trial overlays. */
export function createIndexedInventoryReservationStockContext({
  positions,
  positionIdsByItemRevisionId,
  positionIdsByPlacementNodeId,
  ancestry,
  effectiveUseByEpochMs,
  childNodeIds,
}: CreateIndexedInventoryReservationStockContextInput): InventoryReservationStockContext {
  return bindInventoryReservationStockContext({
    /** Read these exact immutable or privately overlaid balances. */
    positions,
    /** Keep the matching selected revision postings. */
    positionIdsByItemRevisionId,
    /** Keep the matching direct signed-stock postings. */
    positionIdsByPlacementNodeId,
    /** Re-evaluate selector membership against these accepted paths. */
    placement: ancestry,
    /** Expiry is inclusive and uses the same accepted metadata for every authority cut. */
    isExpiredAt: (position, atEpochMs) => {
      assertInventoryEpochMilliseconds(atEpochMs, "position query atEpochMs");
      const useBy = effectiveUseByEpochMs(position);
      return useBy !== undefined && useBy <= atEpochMs;
    },
  }, childNodeIds);
}

/** Resolve signed pools with one shared predicate over the context's exact retained indexes. */
function bindInventoryReservationStockContext({
  positions,
  positionIdsByItemRevisionId,
  positionIdsByPlacementNodeId,
  placement,
  isExpiredAt,
}: Omit<InventoryReservationStockContext, "deficitPlacementNodeIds">,
  childNodeIds?: (nodeId: string) => InventorySubtreeStockPostings,
): InventoryReservationStockContext {
  return {
    /** Keep the exact accepted signed positions, including all selected debt backing. */
    positions,
    /** Select only this context's sorted retained revision memberships. */
    positionIdsByItemRevisionId,
    /** Preserve complete direct-pool membership for shared deficit attribution. */
    positionIdsByPlacementNodeId,
    /** Match selectors against the accepted physical paths. */
    placement,
    /** Preserve the accepted expiry authority for present and empty allocations. */
    isExpiredAt,
    /** A hierarchy contributes only occupied signed pools plus its explicit roots. */
    deficitPlacementNodeIds: (selector, itemRevisionId) => {
      if (selector.withinPlacementNodeIds === undefined) return selector.placementNodeIds ?? [];
      const selected = new Set<string>(selector.placementNodeIds === undefined ? selector.withinPlacementNodeIds : []);
      const poolSelector = inventoryRecordedDeficitPoolSelector(selector, itemRevisionId);
      /** Preserve the complete selected revision as the bounded chooser's fallback. */
      const revisionPositionIds = positionIdsByItemRevisionId[itemRevisionId] ?? [];
      /** Canonical-sized trial indexes reuse the same direct/subtree choice as normal projection reads. */
      const candidates = childNodeIds === undefined ? revisionPositionIds : candidatePlacementPositionIds({
        /** Deficit backing keeps the normalized direct and subtree predicates. */
        selector: poolSelector,
        /** Count the fallback without visiting unrelated revision rows. */
        itemCandidateCount: revisionPositionIds.length,
        /** Read final direct postings, including trial source removals and destination credits. */
        positionIds: (nodeId) => positionIdsByPlacementNodeId[nodeId] ?? [],
        /** Traverse final accepted children only when the shared chooser finds that cheaper. */
        childNodeIds,
      }) ?? revisionPositionIds;
      for (const identity of candidates) {
        // Shared postings were built from these exact accepted rows.
        const position = positions[identity]!;
        const nodeId = position.key.placementNodeId;
        if (nodeId !== undefined && inventoryStockPositionMatchesSelector(position.key, poolSelector, placement)) selected.add(nodeId);
      }
      return [...selected].sort();
    },
  };
}
