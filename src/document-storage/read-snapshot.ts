import type { InventoryDurableStorage, InventoryOnceReadSnapshot } from '../storage.js';
import { inventoryStorageSupportsSegmentedStockPlanning } from '../storage-api.js';
export type { InventoryOnceReadSnapshot } from '../storage.js';

/** Document snapshots always supply both indexed report readers. */
export type InventoryOnceDocumentReadSnapshot = InventoryOnceReadSnapshot &
  Required<Pick<InventoryOnceReadSnapshot, 'readStockOverviewRows' | 'readItemWork'>>;

/** Storage that can fence multiple native reads against one publication revision. */
export type InventoryOnceReadSnapshotStorage = Required<Pick<InventoryDurableStorage, 'withInventoryReadSnapshot'>>;

/** Discover the complete advertised read subset; stock-pool support alone does not imply it. */
function supportsSnapshotReads(storage: InventoryDurableStorage): storage is InventoryDurableStorage & InventoryOnceReadSnapshot {
  return inventoryStorageSupportsSegmentedStockPlanning(storage) &&
    typeof storage.readPositionSegment === 'function' &&
    typeof storage.readPlacementSegment === 'function' &&
    typeof storage.readSegmentedDirectContents === 'function';
}

/** Use one native scope when available. The fallback checks individual reads, not their combined revision. */
export async function withInventoryReadSnapshot<T>(
  storage: InventoryDurableStorage,
  read: (snapshot: InventoryOnceReadSnapshot) => Promise<T>
): Promise<T> {
  // The optional native scope supplies its own complete reader, not necessarily methods on its host.
  if (storage.withInventoryReadSnapshot) return storage.withInventoryReadSnapshot(read);
  if (!supportsSnapshotReads(storage)) {
    throw new Error('Inventory read snapshot requires all indexed stock planning reads.');
  }
  return read(storage);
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
