import type { InventoryEventDraft } from "./events.js";
import type { InventoryStockPositionKey } from "./model.js";
import { compareInventoryIdentityText } from "./ordering.js";

/** Derive the cohort lifecycle membership of a committed event and its retained correction root. */
export function inventoryEventWhereaboutsMembership(
  event: InventoryEventDraft,
  correctedRoot?: InventoryEventDraft
): readonly string[] {
  return inventoryEventWhereaboutsMembershipFromItems(
    event, inventoryEventWhereaboutsItemMembership(event, correctedRoot),
  );
}

/** Reuse retained item membership while preserving history-only cohorts named by an omission or correction. */
export function inventoryEventWhereaboutsMembershipFromItems(
  event: InventoryEventDraft,
  itemMembership: ReadonlyMap<string, ReadonlySet<string>>
): readonly string[] {
  /** Replacement-only query matches do not add retained lifecycle membership. */
  const result = new Set(itemMembership.keys());
  for (const whereaboutsId of event.historicalImpact?.whereaboutsIds ?? []) result.add(whereaboutsId);
  return [...result].sort(compareInventoryIdentityText);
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
  addDirectInventoryWhereaboutsPositionMembership(result, event, field, onlyWhereaboutsIds);
  for (const assertion of event.historicalRepair?.assertions ?? []) {
    addDirectInventoryWhereaboutsPositionMembership(result, assertion.event, field, onlyWhereaboutsIds);
  }
  if (correctedRoot !== undefined) {
    addDirectInventoryWhereaboutsPositionMembership(result, correctedRoot, field, onlyWhereaboutsIds);
  }
  return result;
}

/** Add exact cohort/identity pairs without coupling unrelated positions in a wide event. */
function addDirectInventoryWhereaboutsPositionMembership(
  result: Map<string, Set<string>>,
  event: InventoryEventDraft,
  field: "itemId" | "lastPlacementNodeId",
  /** Filter before creating a map entry or set for an unrelated cohort in a wide event. */
  onlyWhereaboutsIds?: ReadonlySet<string>
): void {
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
  for (const effect of event.stockEffects) addPosition(effect.position);
  for (const transfer of event.positiveLayerProvenanceTransfers ?? []) {
    addPosition(transfer.from);
    addPosition(transfer.to);
  }
  for (const override of event.positiveLayerProvenanceOverrides ?? []) addPosition(override.position);
}
