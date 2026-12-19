import type {
  InventoryDurableStorage,
  InventorySegmentedStockPlanningCapability,
} from '../storage-api.js';
import { inventoryStorageSupportsSegmentedStockPlanning } from '../storage-api.js';

/** Pure read capabilities; the enclosing snapshot checks one real publication fence. */
export type InventoryOnceReadSnapshot = Pick<InventoryDurableStorage, 'guarantee'> &
  Omit<InventorySegmentedStockPlanningCapability, 'commitSegmentedStockEvent'>;

/** Storage that can fence multiple native reads against one publication revision. */
export interface InventoryOnceReadSnapshotStorage {
  /** Run the caller read against the selected repaired head. */
  withInventoryReadSnapshot<T>(
    read: (snapshot: InventoryOnceReadSnapshot) => Promise<T>
  ): Promise<T>;
}

/** Other adapters retain their existing individually fenced read primitives. */
export function withInventoryReadSnapshot<T>(
  storage: InventoryDurableStorage,
  read: (snapshot: InventoryOnceReadSnapshot) => Promise<T>
): Promise<T> {
  if (!inventoryStorageSupportsSegmentedStockPlanning(storage)) {
    throw new Error('Inventory read snapshot requires indexed stock planning.');
  }
  const scoped = storage as InventoryDurableStorage & Partial<InventoryOnceReadSnapshotStorage>;
  return scoped.withInventoryReadSnapshot ? scoped.withInventoryReadSnapshot(read) : read(storage);
}
