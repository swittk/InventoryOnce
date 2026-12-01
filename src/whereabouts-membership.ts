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
  return inventoryEventWhereaboutsPositionMembership(event, "itemId", correctedRoot);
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
  correctedRoot?: InventoryEventDraft
): ReadonlyMap<string, ReadonlySet<string>> {
  const result = new Map<string, Set<string>>();
  addDirectInventoryWhereaboutsPositionMembership(result, event, field);
  for (const assertion of event.historicalRepair?.assertions ?? []) {
    addDirectInventoryWhereaboutsPositionMembership(result, assertion.event, field);
  }
  if (correctedRoot !== undefined) addDirectInventoryWhereaboutsPositionMembership(result, correctedRoot, field);
  return result;
}

/** Add exact cohort/identity pairs without coupling unrelated positions in a wide event. */
function addDirectInventoryWhereaboutsPositionMembership(
  result: Map<string, Set<string>>,
  event: InventoryEventDraft,
  field: "itemId" | "lastPlacementNodeId"
): void {
  /** The queried identity belongs only to the cohort named by this exact position. */
  const addPosition = (position: InventoryStockPositionKey): void => {
    const whereaboutsId = position.whereaboutsId;
    const identity = position[field];
    if (whereaboutsId === undefined || identity === undefined) return;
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
