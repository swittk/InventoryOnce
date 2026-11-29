import type { InventoryEventDraft } from "./events.js";
import type { InventoryOperationReceipt } from "./storage.js";

/** Retain the frozen command intent and receipt fields not already present on its event. */
export function stampInventoryOperationReplay(
  event: InventoryEventDraft,
  intentFingerprint: string,
  receipt: InventoryOperationReceipt,
): InventoryEventDraft {
  return {
    ...event,
    operationReplay: {
      intentFingerprint,
      worldRevision: receipt.worldRevision,
      ...(receipt.reservationId === undefined ? {} : { reservationId: receipt.reservationId }),
      ...(receipt.countId === undefined ? {} : { countId: receipt.countId }),
    },
  };
}
