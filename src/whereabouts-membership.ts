import type { InventoryEventDraft } from "./events.js";
import type { InventoryStockPositionKey } from "./model.js";
import { compareInventoryIdentityText } from "./ordering.js";

/** Derive the cohort lifecycle membership of a committed event and its retained correction root. */
export function inventoryEventWhereaboutsMembership(
  event: InventoryEventDraft,
  correctedRoot?: InventoryEventDraft
): readonly string[] {
  /** Journal lifecycle postings need cohort identities without item/cohort discovery maps. */
  const result = new Set<string>();
  visitInventoryWhereaboutsPositions(event, correctedRoot,
    /** Physical membership is independent of effect sign and current row existence. */
    (position) => { if (position.whereaboutsId !== undefined) result.add(position.whereaboutsId); });
  for (const whereaboutsId of event.historicalImpact?.whereaboutsIds ?? []) result.add(whereaboutsId);
  return [...result].sort(compareInventoryIdentityText);
}

/** Combine selected item membership with selected history-only impacts in insertion order. */
export function inventoryEventWhereaboutsMembershipFromItems(
  event: InventoryEventDraft,
  itemMembership: ReadonlyMap<string, ReadonlySet<string>>,
  /** Exact requested cohorts bound retention even when one repair names many unrelated impacts. */
  onlyWhereaboutsIds: ReadonlySet<string>
): readonly string[] {
  /** The caller already derived item membership for this same selected cohort set. */
  const result = new Set(itemMembership.keys());
  for (const whereaboutsId of event.historicalImpact?.whereaboutsIds ?? []) {
    if (onlyWhereaboutsIds.has(whereaboutsId)) result.add(whereaboutsId);
  }
  return [...result];
}

/** Collect both journal discovery dimensions in one pass over retained whereabouts evidence. */
export function inventoryEventWhereaboutsDiscoveryMembership(
  event: InventoryEventDraft
): {
  /** Items named by each retained cohort, including provenance-only positions. */
  readonly itemIdsByWhereaboutsId: ReadonlyMap<string, ReadonlySet<string>>;
  /** Last-known placements named by the same retained cohorts. */
  readonly lastPlacementNodeIdsByWhereaboutsId: ReadonlyMap<string, ReadonlySet<string>>;
} {
  /** Retained item/cohort discovery is independent of whether a last placement is known. */
  const itemIdsByWhereaboutsId = new Map<string, Set<string>>();
  /** Only positions with a last-known node contribute to this separate discovery dimension. */
  const lastPlacementNodeIdsByWhereaboutsId = new Map<string, Set<string>>();
  visitInventoryWhereaboutsPositions(event, undefined,
    /** Both discovery dimensions belong to this exact retained position's cohort. */
    (position) => {
      const whereaboutsId = position.whereaboutsId;
      if (whereaboutsId === undefined) return;
      /** Reuse this call-local item set across every retained position in the cohort. */
      let itemIds = itemIdsByWhereaboutsId.get(whereaboutsId);
      if (itemIds === undefined) itemIdsByWhereaboutsId.set(whereaboutsId, itemIds = new Set());
      itemIds.add(position.itemId);
      const lastPlacementNodeId = position.lastPlacementNodeId;
      if (lastPlacementNodeId === undefined) return;
      /** Reuse this cohort's last-placement set without changing its independent item membership. */
      let nodeIds = lastPlacementNodeIdsByWhereaboutsId.get(whereaboutsId);
      if (nodeIds === undefined) lastPlacementNodeIdsByWhereaboutsId.set(whereaboutsId, nodeIds = new Set());
      nodeIds.add(lastPlacementNodeId);
    });
  return { itemIdsByWhereaboutsId, lastPlacementNodeIdsByWhereaboutsId };
}

/** Item/cohort pairs named by retained stock/provenance evidence, including historical assertions and correction roots. */
export function inventoryEventWhereaboutsItemMembership(
  event: InventoryEventDraft,
  correctedRoot?: InventoryEventDraft,
  /** Exact readers exclude unrelated cohorts before allocating membership sets. */
  onlyWhereaboutsIds?: ReadonlySet<string>
): ReadonlyMap<string, ReadonlySet<string>> {
  return inventoryEventWhereaboutsPositionMembership(event, "itemId", correctedRoot, onlyWhereaboutsIds);
}

/** Last-placement/cohort pairs from the same retained position evidence as item membership. */
export function inventoryEventWhereaboutsLastPlacementMembership(
  event: InventoryEventDraft,
  correctedRoot?: InventoryEventDraft
): ReadonlyMap<string, ReadonlySet<string>> {
  return inventoryEventWhereaboutsPositionMembership(event, "lastPlacementNodeId", correctedRoot);
}

/** Share retained assertion/root traversal for the exact position identity used by cohort discovery. */
function inventoryEventWhereaboutsPositionMembership(
  event: InventoryEventDraft,
  field: "itemId" | "lastPlacementNodeId",
  correctedRoot?: InventoryEventDraft,
  /** An absent selector keeps complete discovery; a selected set bounds collected membership. */
  onlyWhereaboutsIds?: ReadonlySet<string>
): ReadonlyMap<string, ReadonlySet<string>> {
  /** Allocate identity sets only for cohorts accepted by the caller's current selection. */
  const result = new Map<string, Set<string>>();
  /** The queried identity belongs only to the cohort named by this exact position. */
  const addPosition = (position: InventoryStockPositionKey): void => {
    /** Physical membership remains independent of effect sign and current row existence. */
    const whereaboutsId = position.whereaboutsId;
    if (whereaboutsId === undefined || (onlyWhereaboutsIds !== undefined && !onlyWhereaboutsIds.has(whereaboutsId))) return;
    /** Read the requested identity only after its cohort belongs to this collection. */
    const identity = position[field];
    if (identity === undefined) return;
    /** Reuse the selected cohort's set across direct, historical and correction-root evidence. */
    let identities = result.get(whereaboutsId);
    if (identities === undefined) result.set(whereaboutsId, identities = new Set());
    identities.add(identity);
  };
  visitInventoryWhereaboutsPositions(event, correctedRoot, addPosition);
  return result;
}

/** Visit the same retained evidence for cohort-only postings and exact discovery memberships. */
function visitInventoryWhereaboutsPositions(
  event: InventoryEventDraft,
  correctedRoot: InventoryEventDraft | undefined,
  visit: (position: InventoryStockPositionKey) => void,
): void {
  /** Replacement-only evidence is deliberately excluded from retained lifecycle membership. */
  const visitDirect = (retained: InventoryEventDraft): void => {
    for (const effect of retained.stockEffects) visit(effect.position);
    for (const transfer of retained.positiveLayerProvenanceTransfers ?? []) {
      visit(transfer.from);
      visit(transfer.to);
    }
    for (const override of retained.positiveLayerProvenanceOverrides ?? []) visit(override.position);
    for (const { key } of retained.historicalImpact?.restatedPositions ?? []) visit(key);
  };
  visitDirect(event);
  for (const assertion of event.historicalRepair?.assertions ?? []) visitDirect(assertion.event);
  if (correctedRoot !== undefined) visitDirect(correctedRoot);
}
