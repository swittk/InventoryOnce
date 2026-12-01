import type { InventoryEventDraft } from "./events.js";
import type { InventoryStockPositionKey } from "./model.js";
import { compareInventoryIdentityText } from "./ordering.js";

/** Derive the cohort lifecycle membership of a committed event and its retained correction root. */
export function inventoryEventWhereaboutsMembership(
  event: InventoryEventDraft,
  correctedRoot?: InventoryEventDraft
): readonly string[] {
  /** Replacement-only query matches do not add retained lifecycle membership. */
  const result = new Set(inventoryEventWhereaboutsItemMembership(event, correctedRoot).keys());
  for (const whereaboutsId of event.historicalImpact?.whereaboutsIds ?? []) result.add(whereaboutsId);
  return [...result].sort(compareInventoryIdentityText);
}

/** Item/cohort pairs named by retained stock/provenance evidence, including historical assertions and correction roots. */
export function inventoryEventWhereaboutsItemMembership(
  event: InventoryEventDraft,
  correctedRoot?: InventoryEventDraft
): ReadonlyMap<string, ReadonlySet<string>> {
  const result = new Map<string, Set<string>>();
  addDirectInventoryWhereaboutsItems(result, event);
  for (const assertion of event.historicalRepair?.assertions ?? []) {
    addDirectInventoryWhereaboutsItems(result, assertion.event);
  }
  if (correctedRoot !== undefined) addDirectInventoryWhereaboutsItems(result, correctedRoot);
  return result;
}

/** Add the same direct position evidence used by lifecycle membership and item filtering. */
function addDirectInventoryWhereaboutsItems(
  result: Map<string, Set<string>>,
  event: InventoryEventDraft
): void {
  /** A complete cohort identity belongs only to the item named by this exact position. */
  const addPosition = (position: InventoryStockPositionKey): void => {
    const whereaboutsId = position.whereaboutsId;
    if (whereaboutsId === undefined) return;
    let items = result.get(whereaboutsId);
    if (items === undefined) result.set(whereaboutsId, items = new Set());
    items.add(position.itemId);
  };
  for (const effect of event.stockEffects) addPosition(effect.position);
  for (const transfer of event.positiveLayerProvenanceTransfers ?? []) {
    addPosition(transfer.from);
    addPosition(transfer.to);
  }
  for (const override of event.positiveLayerProvenanceOverrides ?? []) addPosition(override.position);
}
