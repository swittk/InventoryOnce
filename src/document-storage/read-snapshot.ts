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
  /** Await all reads inside the callback and return materialized values, not the live snapshot or readers. */
  withInventoryReadSnapshot<T>(
    read: (snapshot: InventoryOnceReadSnapshot) => Promise<T>
  ): Promise<T>;
}

/** Other adapters retain their existing individually fenced read primitives. */
export async function withInventoryReadSnapshot<T>(
  storage: InventoryDurableStorage,
  read: (snapshot: InventoryOnceReadSnapshot) => Promise<T>
): Promise<T> {
  if (!inventoryStorageSupportsSegmentedStockPlanning(storage)) {
    throw new Error('Inventory read snapshot requires indexed stock planning.');
  }
  const scoped = storage as InventoryDurableStorage & Partial<InventoryOnceReadSnapshotStorage>;
  return scoped.withInventoryReadSnapshot ? scoped.withInventoryReadSnapshot(read) : read(storage);
}

/** Prevent materialization from escaping the publication window, including nested readers. */
export function leaseInventorySnapshotReader<Reader extends object>(
  reader: Reader,
  assertOpen: () => void,
): Reader {
  const scoped = { ...reader };
  for (const key of Object.keys(reader) as (keyof Reader)[]) {
    const method = reader[key];
    if (typeof method !== 'function') continue;
    scoped[key] = (/** Guard this original reader call without changing its receiver. */ (...args: unknown[]) => {
      assertOpen();
      return Reflect.apply(method, reader, args);
    }) as Reader[typeof key];
  }
  return scoped;
}
