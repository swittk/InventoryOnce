import type { InventorySegmentedEmbodimentPlan } from "./segmented-embodiment.js";
import type { InventoryTransfer } from "./transfers.js";
import type { InventoryCatalogDelta } from "./keyed-catalog-contract.js";
import type { InventoryScopedTransformationRelationDelta } from "./scoped-transformation-admission.js";
import type { InventoryCatalogSnapshot } from "./catalog.js";
import type { InventoryCommittedEvent, InventoryEventDraft } from "./events.js";
import type { InventoryCountBookDelta, InventoryReservationBookDelta } from "./integrity.js";
import type { InventoryDeficitPolicy, InventoryProjectedLotDefinition } from "./projection.js";
import type { InventoryOperationReceipt } from "./storage.js";

/** Compact immutable indexed operation plan retained while normal staged repair is incomplete. */
export interface InventorySegmentedOperationPlan {
  /** Current indexed operation plan discriminator. */
  readonly format: "inventoryonce-segmented-plan-v1";
  /** Captured predecessor commitment retained for publication and planner-free repair. */
  readonly baseCatalogRoot: string;
  /** Versioned catalogue commitment exposed with this frozen operation. */
  readonly catalogRoot: string;
  /** Touched catalogue definitions/pointers; an unchanged declaration can retain an empty delta, so presence alone does not imply writes. */
  readonly catalogDelta?: InventoryCatalogDelta;
  /** Complete catalogue only when this operation establishes genesis. */
  readonly initialCatalog?: InventoryCatalogSnapshot;
  /** Journal sequence frozen before staging. */
  readonly baseRecordSequence: number;
  /** Existing signed-stock admission policy. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Exact next count row and immutable lifecycle operation. */
  readonly countDelta?: InventoryCountBookDelta;
  /** Exact reservation row and immutable lifecycle evidence, atomically paired with any consumption. */
  readonly reservationDelta?: InventoryReservationBookDelta;
  /** Exact next transfer lifecycle row validated against pre-event selected stock. */
  readonly transfer?: InventoryTransfer;
  /** Touched metadata, serial bindings and final topology, frozen for planner-free repair. */
  readonly embodiment?: InventorySegmentedEmbodimentPlan;
  /** Touched lot assertions validated by the shared metadata owner. */
  readonly lots?: readonly InventoryProjectedLotDefinition[];
  /** Validated touched genealogy replacements/deletions published with the stock event. */
  readonly traceability?: readonly InventoryScopedTransformationRelationDelta[];
  /** Committed physical or catalogue fact, absent for eventless lifecycle/declaration receipts. */
  readonly event?: InventoryCommittedEvent;
  /** Frozen result published with the indexed facts and optional event. */
  readonly receipt: InventoryOperationReceipt;
  /** Start-stage discrepancy evidence available to the adapter's costing owner. */
  readonly preflightEvent?: InventoryEventDraft;
}
