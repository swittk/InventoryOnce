import type { InventoryCatalog } from "./catalog.js";
import { prepareInventoryCatalogLookup, type InventoryCatalogLookup } from "./catalog-lookup.js";
import { inventoryPositionIsDeficit } from "./deficits.js";
import { assertInventoryEpochMilliseconds } from "./events.js";
import { InventoryCatalogRecordKind, type InventoryCatalogKey } from "./keyed-catalog-contract.js";
import type { InventoryStockPosition } from "./model.js";
import { inventoryStockPoolRowsFromProjection } from "./picking.js";
import { summarizeInventoryStockPositions, type InventoryStockSummary } from "./read-model.js";
import { inventoryCatalogBootstrapIsAvailable } from "./scoped-catalog-context.js";
import type { InventoryScopedStockPosition } from "./stock-scope.js";
import type { InventoryOnceItemWork, InventoryOnceReadSnapshot, InventorySegmentedStockHead } from "./storage.js";
import type { InventoryWorldState } from "./world.js";

/** Physical signed stock with inherited expiry, independent of reservation feasibility. */
export interface InventoryOncePhysicalStock {
  /** Revision totals include the active revision even with no current balance. */
  readonly summary: InventoryStockSummary;
  /** Current rows with their physical expiry at the requested time. */
  readonly positions: readonly {
    /** Signed balance at one exact position. */
    readonly position: InventoryStockPosition;
    /** Earliest expiry inherited from the lot and containing placements. */
    readonly effectiveUseByEpochMs?: number;
    /** Deficits never represent expired physical stock. */
    readonly expired: boolean;
  }[];
}

/** Current physical balances grouped by item, including requested items with no stock. */
export type InventoryOnceStockOverview = ReadonlyMap<string, InventoryOncePhysicalStock>;

/** Reports available together on one published revision. */
export interface InventoryOnceReports {
  /** Revision backing this attempt, including any other façade reads made during it. */
  readonly worldRevision: number;
  /** Last journal record included in this publication. */
  readonly recordSequence: number;
  /** Physical totals and inherited expiry without reservation or journal replay. */
  stockOverview(itemIds: readonly string[], atEpochMs?: number): Promise<InventoryOnceStockOverview>;
  /** All retained count sheets and reservations for one item. */
  itemWork(itemId: string): Promise<InventoryOnceItemWork>;
}

/** Use one expiry and quantity calculation for indexed readers and frozen worlds. */
function summarizeStockOverview(
  catalog: InventoryCatalogLookup, itemIds: ReadonlySet<string>, rows: readonly InventoryScopedStockPosition[], atEpochMs: number,
): InventoryOnceStockOverview {
  const byItem = new Map<string, InventoryOncePhysicalStock["positions"][number][]>();
  for (const itemId of itemIds) byItem.set(itemId, []);
  for (const { position, effectiveUseByEpochMs } of rows) {
    byItem.get(position.key.itemId)!.push({
      position,
      ...(effectiveUseByEpochMs === undefined ? {} : { effectiveUseByEpochMs }),
      expired: !inventoryPositionIsDeficit(position) && effectiveUseByEpochMs !== undefined && effectiveUseByEpochMs <= atEpochMs,
    });
  }
  const result = new Map<string, InventoryOncePhysicalStock>();
  for (const [itemId, positions] of byItem) {
    const summary = summarizeInventoryStockPositions({
      catalog, selector: { itemId },
      positions: positions.map(/** Use the signed rows for revision totals. */ (row) => row.position),
    });
    result.set(itemId, { summary, positions });
  }
  return result;
}

/** Read exact item buckets from a canonical projection without revisiting the journal. */
export function inventoryWorldStockOverview(
  world: InventoryWorldState, catalog: InventoryCatalog, itemIds: readonly string[], atEpochMs: number,
): InventoryOnceStockOverview {
  assertInventoryEpochMilliseconds(atEpochMs, "atEpochMs");
  const ids = new Set(itemIds);
  const rows: InventoryScopedStockPosition[] = [];
  for (const itemId of ids) {
    for (const row of inventoryStockPoolRowsFromProjection(world.projection, { itemId })) rows.push(row);
  }
  return summarizeStockOverview(catalog, ids, rows, atEpochMs);
}

/** Load just the active pointers and signed balance revisions under the captured catalogue root. */
export async function inventoryIndexedStockOverview(
  snapshot: InventoryOnceReadSnapshot, head: InventorySegmentedStockHead, rows: readonly InventoryScopedStockPosition[],
  itemIds: ReadonlySet<string>, atEpochMs: number, configuredCatalog?: InventoryCatalog,
): Promise<InventoryOnceStockOverview> {
  if (configuredCatalog && inventoryCatalogBootstrapIsAvailable(head.catalogRoot, head.recordSequence)) {
    return summarizeStockOverview(configuredCatalog, itemIds, rows, atEpochMs);
  }
  const keys: InventoryCatalogKey[] = [];
  for (const id of itemIds) keys.push({ kind: InventoryCatalogRecordKind.ActiveItem, id });
  const revisions = new Set<string>();
  for (const { position } of rows) revisions.add(position.key.itemRevisionId);
  for (const id of revisions) keys.push({ kind: InventoryCatalogRecordKind.ItemRevision, id });
  const catalog = await prepareInventoryCatalogLookup({ reader: snapshot, catalogRoot: head.catalogRoot, keys });
  return summarizeStockOverview(catalog, itemIds, rows, atEpochMs);
}
