import type { InventoryCount, InventoryReservation } from '../index.js';
import type { InventoryOncePhysicalStock } from './indexed-state-readers.js';
import type {
  InventoryDurableStorage,
  InventorySegmentedStockPlanningCapability,
} from '../storage-api.js';
import { inventoryStorageSupportsSegmentedStockPlanning } from '../storage-api.js';

/** Read-only capabilities; only a native snapshot scope fences them together at one revision. */
export type InventoryOnceReadSnapshot = Pick<InventoryDurableStorage, 'guarantee'> &
  Omit<InventorySegmentedStockPlanningCapability, 'commitSegmentedStockEvent'>;

/** Additional rollups available inside an atomic document publication. */
export interface InventoryOnceDocumentReadSnapshot extends InventoryOnceReadSnapshot {
  /** Whole-catalogue report over current positions. Use a scoped stock pool for individual items. */
  readStockOverview(itemIds: readonly string[], atEpochMs: number): Promise<ReadonlyMap<string, InventoryOncePhysicalStock>>;
  /** All retained lifecycle rows for one item, including completed work. */
  readItemWork(itemId: string): Promise<{
    /** Count sheets, including observations not yet reconciled. */
    readonly counts: readonly InventoryCount[];
    /** Active and closed reservations. */
    readonly reservations: readonly InventoryReservation[];
  }>;
}

/** Storage that can fence multiple native reads against one publication revision. */
export interface InventoryOnceReadSnapshotStorage {
  /** Await all reads inside the callback and return materialized values, not the live snapshot or readers. */
  withInventoryReadSnapshot<T>(
    read: (snapshot: InventoryOnceReadSnapshot) => Promise<T>
  ): Promise<T>;
}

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
  const scoped = storage as InventoryDurableStorage & Partial<InventoryOnceReadSnapshotStorage>;
  if (typeof scoped.withInventoryReadSnapshot === 'function') return scoped.withInventoryReadSnapshot(read);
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
