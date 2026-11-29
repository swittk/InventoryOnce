import type { InventoryEventDraft } from "./events.js";

/** Reserved journal metadata carrying a planned movement's original intent and receipt revision. */
export const inventoryMovementReplayMetadataKey = "inventoryOnceMovementReplay";

/** Retain the original movement intent and exact publication revision on its planned event. */
export function stampInventoryMovementReplay(
  event: InventoryEventDraft,
  intentFingerprint: string,
  worldRevision: number,
): InventoryEventDraft {
  return {
    ...event,
    metadata: {
      ...event.metadata,
      [inventoryMovementReplayMetadataKey]: {
        /** Original operation input identity used to reject changed retries. */
        intentFingerprint,
        /** Published world revision restored in the durable receipt. */
        worldRevision,
      },
    },
  };
}
