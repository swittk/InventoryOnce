import type { InventoryCatalogSnapshot } from "./catalog.js";
import type { InventoryCommittedEvent, InventoryEventDraft } from "./events.js";
import type { InventoryReservationBookDelta } from "./integrity.js";
import type { InventoryStockPositionKey } from "./model.js";
import type { InventoryDeficitPolicy } from "./projection.js";
import type { InventoryReservation, InventoryReservationOperation } from "./reservations.js";
import type { InventorySegmentedResult } from "./segmented-state.js";
import { inventoryStorageSupportsSegmentedStockPlanning, type InventoryDurableStorage, type InventoryOperationReceipt, type InventorySegmentedStockPlanningCapability } from "./storage.js";

/** Exact reservation state requested without reading another claim or the world. */
export interface ReadInventorySegmentedReservationStateInput {
  /** Stable reservation identity. */
  readonly reservationId: string;
  /** Optional exact lifecycle operation identity. */
  readonly operationId?: string;
}

/** Current claim and exact lifecycle evidence at the accepted publication fence. */
export interface InventorySegmentedReservationState {
  /** Latest published row, including a terminal row. */
  readonly reservation?: InventoryReservation;
  /** Latest immutable lifecycle operation, including terminal evidence needed for historical cuts. */
  readonly currentOperation?: InventoryReservationOperation;
  /** Exact immutable lifecycle operation when requested and present. */
  readonly operation?: InventoryReservationOperation;
}

/** One physical position and its accepted path used to discover competing claims. */
export interface InventoryReservationPositionQuery {
  /** Exact position whose broad or allocated claims are relevant. */
  readonly position: InventoryStockPositionKey;
  /** Captured direct-to-root path, empty for detached stock. */
  readonly ancestry: readonly string[];
  /** Select every claim sharing this negative direct-placement pool, independent of lot or package restrictions. */
  readonly deficitPool?: boolean;
}

/** One indexed active-claim query at a lifecycle occurrence cut. */
export interface QueryInventorySegmentedReservationsInput {
  /** Requested lifecycle occurrence time, reconstructed by latest eligible lifecycle sequence. */
  readonly atEpochMs: number;
  /** Restrict an explicit report to one exact retained item revision. */
  readonly itemRevisionId?: string;
  /** Union of selected position dependencies; an empty array selects no claims, omission explicitly selects all active claims. */
  readonly positions?: readonly InventoryReservationPositionQuery[];
}

/** Complete selected active-claim result, without unrelated stock or journal materialization. */
export interface InventorySegmentedReservationQueryResult {
  /** Latest eligible operations in increasing reservation identity order, one per claim. */
  readonly operations: readonly InventoryReservationOperation[];
}

/** Frozen publication of one reservation action, optionally paired with its exact physical issue. */
export interface CommitInventorySegmentedReservationOperationInput {
  /** Accepted predecessor catalogue commitment. */
  readonly catalogRoot: string;
  /** Complete definitions only for an explicitly configured empty-world bootstrap. */
  readonly initialCatalog?: InventoryCatalogSnapshot;
  /** Stable outer retry identity. */
  readonly operationId: string;
  /** Complete original public intent. */
  readonly intentFingerprint: string;
  /** Durable record time selected after reading the opening head. */
  readonly recordedAtEpochMs: number;
  /** Accepted shared publication revision. */
  readonly expectedWorldRevision: number;
  /** Accepted journal sequence, unchanged for eventless claim actions. */
  readonly expectedRecordSequence: number;
  /** Existing physical signed-stock policy. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Core-validated one-row lifecycle delta with immutable operation evidence. */
  readonly reservationDelta: InventoryReservationBookDelta;
  /** Exact Issue fact for Consume, absent for every other lifecycle action. */
  readonly event?: InventoryEventDraft;
}

/** Published claim result with the retained receipt/event and current reservation row. */
export interface CommitInventoryReservationOperationResult {
  /** Immutable receipt from this exact operation. */
  readonly receipt: InventoryOperationReceipt;
  /** Current published claim row after completion or repair. */
  readonly reservation: InventoryReservation;
  /** Retained committed physical fact for consumption. */
  readonly event?: InventoryCommittedEvent;
  /** Whether an already frozen operation supplied the receipt. */
  readonly replayed: boolean;
}

/** Indexed reservation facts and publication sharing the existing stock/catalogue mutation fence. */
export interface InventorySegmentedReservationStorageCapability extends InventorySegmentedStockPlanningCapability {
  /** Read one current claim and one exact lifecycle operation without a book scan. */
  readSegmentedReservationState(input: ReadInventorySegmentedReservationStateInput): InventorySegmentedResult<InventorySegmentedReservationState>;
  /**
   * Read active rows at the requested lifecycle cut through current/history claim indexes.
   * A position query returns only exact holds or broad selectors matching a selected position.
   * Without positions the caller explicitly requests every active claim, optionally by revision.
   * Historical reconstruction uses the latest eligible lifecycle sequence for each claim.
   * Never load unrelated stock, catalogue definitions or physical journal history.
   */
  querySegmentedReservations(input: QueryInventorySegmentedReservationsInput): InventorySegmentedResult<InventorySegmentedReservationQueryResult>;
  /**
   * Retain a compact immutable repair plan before publishing the delta, optional issue and receipt.
   * Use the existing shared CAS and staged repair owner. A stale head declines without writing.
   * Exact retries repair the retained plan; changed intent fails before reading mutable stock.
   */
  commitSegmentedReservationOperation(input: CommitInventorySegmentedReservationOperationInput): InventorySegmentedResult<CommitInventoryReservationOperationResult | undefined>;
}

/** Discover the complete reservation protocol on an ordinary durable adapter. */
export function inventoryStorageSupportsSegmentedReservations(storage: InventoryDurableStorage): storage is InventoryDurableStorage & InventorySegmentedReservationStorageCapability {
  return inventoryStorageSupportsSegmentedStockPlanning(storage) &&
    typeof Reflect.get(storage, "readSegmentedReservationState") === "function" &&
    typeof Reflect.get(storage, "querySegmentedReservations") === "function" &&
    typeof Reflect.get(storage, "commitSegmentedReservationOperation") === "function";
}
