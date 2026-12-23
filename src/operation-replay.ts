import type { InventoryCommittedEvent, InventoryEventDraft } from "./events.js";
import { InventoryDurableOperationState, type InventoryDurableOperation, type InventoryOperationReceipt } from "./storage.js";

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

/** Restore the exact original receipt from the journal when reopening a published world. */
export function retainedInventoryOperation(
  event: InventoryCommittedEvent | undefined
): InventoryDurableOperation | undefined {
  if (event?.operationReplay === undefined) return undefined;
  const { intentFingerprint, worldRevision, reservationId, countId } = event.operationReplay;
  const { operationId, eventId, recordedAtEpochMs } = event;
  return {
    operationId,
    intentFingerprint,
    baseRevision: worldRevision - 1,
    recordedAtEpochMs,
    state: InventoryDurableOperationState.Completed,
    receipt: {
      operationId, eventId, recordedAtEpochMs, worldRevision,
      ...(reservationId === undefined ? {} : { reservationId }),
      ...(countId === undefined ? {} : { countId }),
    },
    event,
    eventWritten: true,
    projectionWritten: true,
    reservationsWritten: true,
    countsWritten: true,
    receiptWritten: true,
    worldPublished: true,
  };
}
