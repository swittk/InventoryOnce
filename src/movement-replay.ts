import type { InventoryEventDraft } from "./events.js";

/** Retain the original movement intent and exact publication revision on its planned event. */
export function stampInventoryMovementReplay(
  event: InventoryEventDraft,
  intentFingerprint: string,
  worldRevision: number,
): InventoryEventDraft {
  return {
    ...event,
    movementReplay: { intentFingerprint, worldRevision },
  };
}
