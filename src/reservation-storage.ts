import type { InventoryOperationRead } from "./storage.js";
import type { InventoryCatalogSnapshot } from "./catalog.js";
import type { InventoryCommittedEvent, InventoryEventDraft } from "./events.js";
import type { InventoryReservationBookDelta } from "./integrity.js";
import type { InventoryStockPositionKey } from "./model.js";
import type { InventoryDeficitPolicy } from "./projection.js";
import type { InventoryReservation, InventoryReservationOperation } from "./reservations.js";
import type { InventorySegmentedResult } from "./segmented-state.js";
import { inventoryStorageSupportsSegmentedStockPlanning, type InventoryDurableStorage, type InventoryOperationReceipt, type InventorySegmentedStockPlanningCapability } from "./storage.js";

/** Exact reservation state requested without reading another claim or the world. */
export interface ReadInventorySegmentedReservationStateInput extends InventoryOperationRead {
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

/** Selected evidence recipe on the existing reservation lifecycle index. */
export enum InventoryReservationQuerySelection {
  /** Existing complete active-claim query, optionally restricted by matching positions or revision. */
  Matching = "matching",
  /** Exact holds on the supplied position identities, without broad or deficit-pool expansion. */
  ExactAllocations = "exact-allocations",
  /** At most two distinct active broad identities in one revision, for excluding one own claim. */
  BroadRepresentatives = "broad-representatives",
}

/** Shared occurrence cut and optional revision restriction for claim evidence. */
interface InventoryReservationQueryCut extends InventoryOperationRead {
  /** Requested lifecycle occurrence time, reconstructed by latest eligible lifecycle sequence. */
  readonly atEpochMs: number;
  /** Restrict the result to one exact retained item revision when supplied. */
  readonly itemRevisionId?: string;
}

/** One indexed active-claim query; omitted selection preserves the complete matching result. */
export type QueryInventorySegmentedReservationsInput = InventoryReservationQueryCut & (
  | {
    /** Complete matching query; this is the default when selection is omitted. */
    readonly selection?: InventoryReservationQuerySelection.Matching;
    /** One stable item across all retained revisions, including claims without stock. */
    readonly itemId?: string;
    /** Union of selected dependencies; an empty array selects no claims, omission selects all active claims. */
    readonly positions?: readonly InventoryReservationPositionQuery[];
  }
  | {
    /** Select only exact allocations on the supplied position identities. */
    readonly selection: InventoryReservationQuerySelection.ExactAllocations;
    /** Exact position identities; ancestry and deficitPool do not broaden this evidence recipe. */
    readonly positions: readonly InventoryReservationPositionQuery[];
  }
  | {
    /** Select any two deterministic distinct active broad identities, not a paginated claim list. */
    readonly selection: InventoryReservationQuerySelection.BroadRepresentatives;
    /** Broad presence is revision-wide, regardless of overlap with a selected physical pool. */
    readonly itemRevisionId: string;
    /** This diagnostic never narrows broad claims to matching positions. */
    readonly positions?: never;
  }
);

/** Selected active-claim evidence, complete except for the explicitly bounded broad diagnostic. */
export interface InventorySegmentedReservationQueryResult {
  /** Latest eligible operations in increasing reservation identity order, one per claim. */
  readonly operations: readonly InventoryReservationOperation[];
}

/** Frozen publication of one reservation action, optionally paired with its exact physical issue. */
export interface CommitInventorySegmentedReservationOperationInput extends InventoryOperationRead {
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

/** Indexed reservation facts and their publisher; standalone stock publication and direct-contents reads remain separate capabilities. */
export interface InventorySegmentedReservationStorageCapability extends Omit<
  InventorySegmentedStockPlanningCapability, "readSegmentedDirectContents" | "commitSegmentedStockEvent"
> {
  /** Read one current claim and one exact lifecycle operation without a book scan. */
  readSegmentedReservationState(input: ReadInventorySegmentedReservationStateInput): InventorySegmentedResult<InventorySegmentedReservationState>;
  /**
   * Read active rows at the requested lifecycle cut through current/history claim indexes.
   * A Matching position query returns exact holds or broad selectors matching a selected position.
   * With deficitPool enabled, Matching also includes claims on other lots sharing that direct placement's debt.
   * Without positions the caller explicitly requests every active claim, optionally by revision.
   * ExactAllocations returns only claims holding a supplied exact position, without broad selectors.
   * BroadRepresentatives returns at most two distinct active broad identities for the one revision.
   * Close each previous interval at the next lifecycle change or expiry before filtering by kind:
   * [change, next-change/expiry) establishes the latest eligible lifecycle, including equal-time changes.
   * Only then apply the core residual matcher and count distinct identities toward the broad bound.
   * Sort returned operations by reservationId; the broad diagnostic is not public pagination.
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
    typeof Reflect.get(storage, "readPlacementSegment") === "function" &&
    typeof Reflect.get(storage, "readPositionSegment") === "function" &&
    typeof Reflect.get(storage, "readSegmentedReservationState") === "function" &&
    typeof Reflect.get(storage, "querySegmentedReservations") === "function" &&
    typeof Reflect.get(storage, "commitSegmentedReservationOperation") === "function";
}
