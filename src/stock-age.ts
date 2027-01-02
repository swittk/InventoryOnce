import { InventoryEventKind, InventoryTransferLifecycleAction, type InventoryCommittedEvent } from "./events.js";
import { inventoryStockPositionIdentity } from "./model.js";

/**
 * Extend a journal prefix's physical time bound without assuming record order is physical order.
 * An anchor can delay an assertion only as far as another occurrence in this same prefix.
 * Retaining the maximum across superseded facts can cost a replay but can never hide a later fact.
 */
export function extendInventoryOccurrenceBound(previous: number, event: InventoryCommittedEvent): number {
  let latest = Math.max(previous, event.occurredAtEpochMs);
  if (event.correctionReplacement) latest = Math.max(latest, event.correctionReplacement.occurredAtEpochMs);
  for (const assertion of event.historicalRepair?.assertions ?? []) {
    latest = Math.max(latest, assertion.event.occurredAtEpochMs);
  }
  return latest;
}

/** Internal replay marker for histories that can omit source age or the stock behind a count debit. */
export const replayEffectiveStockAge = Symbol("replayEffectiveStockAge");

/** Internal scope for reconstructing a count baseline from committed history. */
export const replayCountScope = Symbol("replayCountScope");

/** Internal cohort-identity override separating historical detach/missing assertions from ordinary operations. */
export const historicalWhereaboutsId = Symbol("historicalWhereaboutsId");

/** The filtered view that owns the age reconstruction. */
export type InventoryStockAgeReplay = "effective-history" | "occurrence-cut";

/** Preserve FIFO provenance only for the final positive stock row of a correction. */
export function assertInventoryStockAgeOverride(start: number | undefined, positive: boolean, positionId: string): void {
  if ((start !== undefined) === positive) return;
  throw new Error(positive
    ? `Correction cannot remove positive-layer provenance from positive position ${positionId}.`
    : `Correction cannot assign positive-layer provenance to non-positive position ${positionId}.`);
}

/** Published position evidence needed to preserve conserved FIFO starts. */
interface CaptureConservedPositiveLayerStartsInput {
  /** Validated movement whose exact routes conserve source age. */
  readonly event: InventoryCommittedEvent;
  /** Read a retained positive layer start before the event changes any position. */
  readonly positiveLayerStart: (positionId: string) => number | undefined;
  /** Distinguish an unknown positive destination from an empty or signed-debt destination. */
  readonly positionIsPositive: (positionId: string) => boolean;
  /** Filtered replay policy, absent for an ordinary live commit. */
  readonly replay?: InventoryStockAgeReplay;
}

/** Capture FIFO age before a conserved movement changes source/destination positions. */
export function captureConservedPositiveLayerStarts({
  event, positiveLayerStart, positionIsPositive, replay,
}: CaptureConservedPositiveLayerStartsInput): Map<string, number> {
  /** Candidate arrival ages include deficit settlements; publishers retain layers only for final positive rows. */
  const result = new Map<string, number>();
  for (const transfer of event.positiveLayerProvenanceTransfers ?? []) {
    const sourceId = inventoryStockPositionIdentity(transfer.from);
    const destinationId = inventoryStockPositionIdentity(transfer.to);
    const sourceStartedAtEpochMs = positiveLayerStart(sourceId);
    if (sourceStartedAtEpochMs === undefined) {
      // The retained route still records the movement when filtered history has no earlier age to carry.
      if (inventoryReplayCanOmitConservedSourceAge(event, replay, transfer.from.serialId)) continue;
      throw new Error(
        `Conserved FIFO provenance source ${sourceId} is not currently positive.`
      );
    }
    const destinationStartedAtEpochMs = positiveLayerStart(destinationId);
    // A top-up cannot establish the earlier start of already-positive stock with unknown age.
    if (destinationStartedAtEpochMs === undefined && positionIsPositive(destinationId)) continue;
    result.set(
      destinationId,
      destinationStartedAtEpochMs === undefined ||
        sourceStartedAtEpochMs < destinationStartedAtEpochMs
        ? sourceStartedAtEpochMs
        : destinationStartedAtEpochMs
    );
  }
  return result;
}

/** A conserved arrival can settle signed debt without leaving a positive FIFO layer. */
export function inventoryConservedArrivalCanSettleDeficit(
  event: Pick<InventoryCommittedEvent, "kind" | "transferLifecycle">,
  serialId: string | undefined,
  embodied = false,
): boolean {
  if (embodied) return false;
  switch (event.kind) {
    case InventoryEventKind.Transfer:
      return event.transferLifecycle === undefined ||
        event.transferLifecycle.action === InventoryTransferLifecycleAction.Receive;
    case InventoryEventKind.Reclassification:
      return event.transferLifecycle === undefined ||
        event.transferLifecycle.action === InventoryTransferLifecycleAction.Release;
    case InventoryEventKind.RevisionTransition:
    case InventoryEventKind.Pack:
    case InventoryEventKind.Unpack:
      return true;
    case InventoryEventKind.Placement:
      // Intentional live and replay rule: loose contents moves may settle destination debt with zero remaining age,
      // whereas serialized placement still requires a live positive destination for both stock and edge.
      return serialId === undefined;
    default:
      return false;
  }
}

/** Decide when a filtered history can retain the conserved route without its source FIFO age. */
export function inventoryReplayCanOmitConservedSourceAge(
  event: Pick<InventoryCommittedEvent, "kind" | "transferLifecycle">,
  replay: InventoryStockAgeReplay | undefined,
  serialId: string | undefined,
): boolean {
  if (replay === undefined || serialId !== undefined || event.transferLifecycle !== undefined) return false;
  return event.kind === InventoryEventKind.Transfer ||
    event.kind === InventoryEventKind.Reclassification ||
    event.kind === InventoryEventKind.Pack ||
    event.kind === InventoryEventKind.Unpack ||
    event.kind === InventoryEventKind.RevisionTransition ||
    event.kind === InventoryEventKind.Placement;
}
