import { InventoryCountStatus, type InventoryCount } from "./counts.js";
import { InventoryReservationStatus, type InventoryReservation } from "./reservations.js";
import type { InventoryCommittedEvent } from "./events.js";
import type { InventoryProjectedLotDefinition, InventoryProjectedPlacementNodeDefinition } from "./projection.js";
import type { InventorySegmentedCompositionStorageCapability } from "./scoped-compositions.js";
import type { InventorySegmentedResult } from "./segmented-state.js";
import type { InventoryDurableStorage } from "./storage.js";
import { InventoryTransferStatus, type InventoryTransfer } from "./transfers.js";

/** Exact item-qualified serial whose retained placement-node binding is requested. */
export interface ReadInventorySegmentedEmbodimentNodeInput {
  /** Item owning the retained serial namespace. */
  readonly itemId: string;
  /** Exact serial whose current or retired binding remains authoritative. */
  readonly serialId: string;
}

/** Unordered exact memberships of current nonterminal lifecycle rows retaining one item revision. */
export interface InventoryRevisionDependencies {
  /** Raw Active reservations, including claims whose expiry time elapsed without a terminal operation. */
  readonly reservations: readonly InventoryReservation[];
  /** Counts whose current state is Started or Observed. */
  readonly counts: readonly InventoryCount[];
  /** Unfinished transfers with at least one source line retaining this item revision. */
  readonly transfers: readonly InventoryTransfer[];
}

/** Raw Active claims retain their revision until a terminal operation, regardless of elapsed expiry. */
export function inventoryReservationRevisionDependencyKeys(reservation: InventoryReservation): readonly string[] {
  return reservation.status === InventoryReservationStatus.Active ? [reservation.itemRevisionId] : [];
}

/** Started and Observed counts retain their frozen item revision. */
export function inventoryCountRevisionDependencyKeys(count: InventoryCount): readonly string[] {
  return count.status === InventoryCountStatus.Started || count.status === InventoryCountStatus.Observed
    ? [count.itemRevisionId] : [];
}

/** Unfinished transfers retain every distinct source revision, including already received lines. */
export function inventoryTransferRevisionDependencyKeys(transfer: InventoryTransfer): readonly string[] {
  if (transfer.status === InventoryTransferStatus.Received || transfer.status === InventoryTransferStatus.Released) return [];
  /** One transfer contributes once to each exact source revision posting. */
  const revisions = new Set<string>();
  for (const line of transfer.lines) revisions.add(line.sourcePosition.itemRevisionId);
  return [...revisions];
}

/** Exact metadata and explicitly requested master lists, independent of complete stock or journal state. */
export interface InventorySegmentedMetadataStorageCapability extends Pick<InventorySegmentedCompositionStorageCapability, "readSegmentedLotDefinition"> {
  /** Resolve a retained definition owner even when the latest correction removed its row. */
  readSegmentedMetadataRoot?(kind: "lot" | "placement", identity: string): InventorySegmentedResult<string | undefined>;
  /** Read one current placement definition and retained lifetime state by identity. */
  readSegmentedPlacementNode(nodeId: string): InventorySegmentedResult<InventoryProjectedPlacementNodeDefinition | undefined>;
  /** Read the exact retained serial binding, including a retired node identity. */
  readSegmentedEmbodimentNodeId(input: ReadInventorySegmentedEmbodimentNodeInput): InventorySegmentedResult<string | undefined>;
  /** List only the requested placement metadata masters in increasing node identity order. */
  listSegmentedPlacementNodes(): InventorySegmentedResult<readonly InventoryProjectedPlacementNodeDefinition[]>;
  /** List lot masters for one item, or explicitly all lot masters, in increasing item/lot order. */
  listSegmentedLots(itemId?: string, lotIds?: readonly string[]): InventorySegmentedResult<readonly InventoryProjectedLotDefinition[]>;
  /** Read one current first-class transfer lifecycle row. */
  readSegmentedTransfer(transferId: string): InventorySegmentedResult<InventoryTransfer | undefined>;
  /** Read unordered current revision memberships from exact postings; the shared planner orders its results. */
  readSegmentedRevisionDependencies(itemRevisionId: string): InventorySegmentedResult<InventoryRevisionDependencies>;
  /** Read one immutable committed physical fact by exact event identity. */
  readSegmentedEvent(eventId: string): InventorySegmentedResult<InventoryCommittedEvent | undefined>;
}

/** Discover indexed metadata reads without loading any catalogue, stock or history. */
export function inventoryStorageSupportsSegmentedMetadata(storage: InventoryDurableStorage): storage is InventoryDurableStorage & InventorySegmentedMetadataStorageCapability {
  return typeof Reflect.get(storage, "readSegmentedLotDefinition") === "function" &&
    typeof Reflect.get(storage, "readSegmentedPlacementNode") === "function" &&
    typeof Reflect.get(storage, "readSegmentedEmbodimentNodeId") === "function" &&
    typeof Reflect.get(storage, "listSegmentedPlacementNodes") === "function" &&
    typeof Reflect.get(storage, "listSegmentedLots") === "function" &&
    typeof Reflect.get(storage, "readSegmentedTransfer") === "function" &&
    typeof Reflect.get(storage, "readSegmentedRevisionDependencies") === "function" &&
    typeof Reflect.get(storage, "readSegmentedEvent") === "function";
}

