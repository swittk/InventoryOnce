import type { InventoryCompositionDefinitionRevision } from "./catalog.js";

/** Locale-independent UTF-16 code-unit ordering for durable/canonical identity text. */
export function compareInventoryIdentityText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Sort composition revisions by stable composition then exact revision identity. */
export function compareCompositionRevision(
  left: InventoryCompositionDefinitionRevision,
  right: InventoryCompositionDefinitionRevision
): number {
  const compositionOrder = compareInventoryIdentityText(left.compositionId, right.compositionId);
  return compositionOrder === 0
    ? compareInventoryIdentityText(left.revisionId, right.revisionId)
    : compositionOrder;
}
