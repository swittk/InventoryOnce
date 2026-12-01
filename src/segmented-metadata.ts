import type { InventoryCommittedEvent } from "./events.js";
import type { InventoryProjectedLotDefinition, InventoryProjectedPlacementNodeDefinition } from "./projection.js";
import type { InventorySegmentedCompositionStorageCapability } from "./scoped-compositions.js";
import type { InventorySegmentedResult } from "./segmented-state.js";
import type { InventoryDurableStorage } from "./storage.js";
import type { InventoryTransfer } from "./transfers.js";

/** Exact item-qualified serial whose retained placement-node binding is requested. */
export interface ReadInventorySegmentedEmbodimentNodeInput {
  /** Item owning the retained serial namespace. */
  readonly itemId: string;
  /** Exact serial whose current or retired binding remains authoritative. */
  readonly serialId: string;
}

/** Exact metadata and explicitly requested master lists, independent of complete stock or journal state. */
export interface InventorySegmentedMetadataStorageCapability extends Pick<InventorySegmentedCompositionStorageCapability, "readSegmentedLotDefinition"> {
  /** Read one current placement definition and retained lifetime state by identity. */
  readSegmentedPlacementNode(nodeId: string): InventorySegmentedResult<InventoryProjectedPlacementNodeDefinition | undefined>;
  /** Read the exact retained serial binding, including a retired node identity. */
  readSegmentedEmbodimentNodeId(input: ReadInventorySegmentedEmbodimentNodeInput): InventorySegmentedResult<string | undefined>;
  /** List only the requested placement metadata masters in increasing node identity order. */
  listSegmentedPlacementNodes(): InventorySegmentedResult<readonly InventoryProjectedPlacementNodeDefinition[]>;
  /** List lot masters for one item, or explicitly all lot masters, in increasing item/lot order. */
  listSegmentedLots(itemId?: string): InventorySegmentedResult<readonly InventoryProjectedLotDefinition[]>;
  /** Read one current first-class transfer lifecycle row. */
  readSegmentedTransfer(transferId: string): InventorySegmentedResult<InventoryTransfer | undefined>;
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
    typeof Reflect.get(storage, "readSegmentedEvent") === "function";
}

