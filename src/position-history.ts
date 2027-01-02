import { InventoryEventKind, type InventoryCommittedEvent } from "./events.js";
import type { InventoryMeasurementVector } from "./measurements.js";
import { inventoryStockPositionIdentity } from "./model.js";
import type { InventorySegmentedResult } from "./segmented-state.js";

/** Select only movements that can introduce extra digits or measured axes. */
export const inventoryMeasuredPositionKey = (positionId: string): string => "position:m:" + positionId;

/** Partition the existing posting instead of writing a second index row for measured stock. */
export function inventoryPositionHistoryKey(positionId: string, delta?: InventoryMeasurementVector): string {
  return delta && (delta.primary.quantity.decimals !== 0 || delta.independent.length !== 0)
    ? inventoryMeasuredPositionKey(positionId) : "position:" + positionId;
}

/** Exact balance reads merge both kinds of movement in durable order. */
export function inventoryPositionHistoryKeys(positionId: string): readonly string[] {
  return [inventoryPositionHistoryKey(positionId), inventoryMeasuredPositionKey(positionId)];
}

/** Keep a single posting when a replacement and its original use different scales. */
export function combinePositionHistoryKeys(keys: Set<string>): void {
  for (const key of keys) {
    if (key.startsWith("position:m:")) keys.delete(inventoryPositionHistoryKey(key.slice("position:m:".length)));
  }
}

/** The part of one ordinary event which can change one exact stock balance. */
export interface InventoryPositionMovement {
  /** Retained event identity used by corrections, anchors and shortage evidence. */
  readonly eventId: string;
  /** Physical meaning, needed when stock arrives against a shortage. */
  readonly kind: InventoryEventKind;
  /** Physical occurrence time. */
  readonly occurredAtEpochMs: number;
  /** Signed change at the selected position. */
  readonly measurementsDelta: InventoryMeasurementVector;
  /** Complete identities of positions supplying conserved stock age to this one. */
  readonly ageFrom?: readonly string[];
  /** Complete identities of positions receiving this position's stock age. */
  readonly ageTo?: readonly string[];
  /** Present for a staged transfer, whose stock must be physically available. */
  readonly transfer?: true;
}

/** One movement in durable order. Corrections and repairs always carry their complete event. */
export type InventoryPositionHistoryEntry = {
  /** Durable sequence of the retained event. */
  readonly recordSequence: number;
} & ({
  /** Compact stock change of an ordinary event. */
  readonly movement: InventoryPositionMovement;
  /** Absent because the movement is sufficient. */
  readonly event?: undefined;
} | {
  /** Complete envelope when one effect cannot describe its meaning. */
  readonly event: InventoryCommittedEvent;
  /** Absent because the complete event was read. */
  readonly movement?: undefined;
});

/** Exact position and durable window to page. */
export interface InventoryPositionHistoryQuery {
  /** Complete stock-position identity. */
  readonly positionId: string;
  /** Exclusive lower durable sequence. */
  readonly afterRecordSequence: number;
  /** Inclusive upper durable sequence; the published head when omitted. */
  readonly throughRecordSequence?: number;
}

/** One bounded page of a position's movements. */
export interface InventoryPositionHistoryPage {
  /** Published journal head observed by this page. */
  readonly publishedRecordSequence: number;
  /** Movements in ascending durable order. */
  readonly entries: readonly InventoryPositionHistoryEntry[];
  /** Exclusive lower bound for the next page when more movements remain. */
  readonly nextAfterRecordSequence?: number;
}

/**
 * Optional adapter capability for reading one balance without hydrating its events.
 * The journal also posts inventoryDisplacedEventKeys for each event, which late-history planning reads by resource key.
 */
export interface InventoryPositionHistoryStorageCapability {
  /** Read one ordered page of movements at an exact stock position. */
  queryInventoryPositionHistory(input: InventoryPositionHistoryQuery): InventorySegmentedResult<InventoryPositionHistoryPage>;
  /** Read the greatest physical time retained through one durable sequence. */
  readInventoryOccurrenceBound(sequence: number): InventorySegmentedResult<number | undefined>;
}

/** Detect compact position history without changing the base adapter contract. */
export function inventoryStorageSupportsPositionHistory(
  value: unknown
): value is InventoryPositionHistoryStorageCapability {
  return value !== null && typeof value === "object" &&
    typeof Reflect.get(value, "queryInventoryPositionHistory") === "function" &&
    typeof Reflect.get(value, "readInventoryOccurrenceBound") === "function";
}

/** Movements an ordinary event contributes to its exact stock positions, keyed by complete identity. */
export function inventoryEventPositionMovements(
  event: InventoryCommittedEvent
): ReadonlyMap<string, InventoryPositionMovement> {
  const movements = new Map<string, InventoryPositionMovement>();
  // Edits change earlier movements, so their readers need the complete assertion.
  if (event.kind === InventoryEventKind.Correction || event.kind === InventoryEventKind.HistoricalRepair) return movements;
  const suppliers = new Map<string, string[]>();
  const receivers = new Map<string, string[]>();
  for (const { from, to } of event.positiveLayerProvenanceTransfers ?? []) {
    const fromId = inventoryStockPositionIdentity(from);
    const toId = inventoryStockPositionIdentity(to);
    suppliers.set(toId, [...suppliers.get(toId) ?? [], fromId]);
    receivers.set(fromId, [...receivers.get(fromId) ?? [], toId]);
  }
  for (const { position, measurementsDelta } of event.stockEffects) {
    const positionId = inventoryStockPositionIdentity(position);
    const ageFrom = suppliers.get(positionId);
    const ageTo = receivers.get(positionId);
    movements.set(positionId, {
      eventId: event.eventId,
      kind: event.kind,
      occurredAtEpochMs: event.occurredAtEpochMs,
      measurementsDelta,
      ...(ageFrom === undefined ? {} : { ageFrom }),
      ...(ageTo === undefined ? {} : { ageTo }),
      ...(event.transferLifecycle === undefined ? {} : { transfer: true as const }),
    });
  }
  return movements;
}
