import type { InventoryOnceReadApi } from "./facade.js";
import type { InventoryCatalog, InventoryItemDefinitionRevision } from "./catalog.js";
import { prepareInventoryCatalogLookup, type InventoryCatalogLookup } from "./catalog-lookup.js";
import { inventoryPositionIsDeficit } from "./deficits.js";
import { assertInventoryEpochMilliseconds } from "./events.js";
import { InventoryCatalogRecordKind, type InventoryCatalogKey } from "./keyed-catalog-contract.js";
import type { InventoryStockPosition } from "./model.js";
import { inventoryStockPoolRowsFromProjection } from "./picking.js";
import { inventoryStockRevisionTotals } from "./read-model.js";
import { inventoryCatalogBootstrapIsAvailable } from "./scoped-catalog-context.js";
import type { InventoryStockReportRow } from "./stock-scope.js";
import type { InventoryProjectedPlacementNodeDefinition } from "./projection.js";
import type { InventoryPlacementNodeListOptions, InventoryOnceItemWork, InventoryOnceReadSnapshot, InventorySegmentedStockHead } from "./storage.js";
import type { InventoryWorldState } from "./world.js";

/** Match the same predicates when the whole topology is already resident. */
export function matchesInventoryPlacementNode(
  { definition, retiredByEventId }: InventoryProjectedPlacementNodeDefinition,
  { activeHoldersOnly, embodiedBy }: InventoryPlacementNodeListOptions
): boolean {
  if (activeHoldersOnly && (retiredByEventId || definition.acceptsPlacement === false || !definition.embodiedBy)) return false;
  return !embodiedBy || (definition.embodiedBy?.itemId === embodiedBy.itemId &&
    (embodiedBy.serialId === undefined || embodiedBy.serialId === definition.embodiedBy.serialId));
}

/** Physical signed stock with inherited expiry, independent of reservation feasibility. */
export interface InventoryOncePhysicalStock {
  /** Revision totals include the active revision even with no current balance. */
  readonly revisionTotals: readonly {
    /** Exact retained revision of these quantities. */
    readonly itemRevisionId: string;
    /** Signed net quantities in the revision's units. */
    readonly measurements: InventoryStockPosition["measurements"];
  }[];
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

/** One current physical position with a known lot or inherited placement cutoff. */
export interface InventoryOnceDatedPosition {
  /** Exact item, revision and physical location. */
  readonly key: InventoryStockPosition["key"];
  /** Earliest applicable use-by instant. */
  readonly effectiveUseByEpochMs: number;
  /** Deficits never represent expired physical stock. */
  readonly expired: boolean;
}

/** Reports available together on one published revision. */
export interface InventoryOnceReports {
  /** Revision backing this attempt, including any other façade reads made during it. */
  readonly worldRevision: number;
  /** Last journal record included in this publication. */
  readonly recordSequence: number;
  /** Exact retained item or the active revision when no revision was selected. */
  itemDefinition(itemId: string, revisionId?: string): Promise<InventoryItemDefinitionRevision>;
  /** Positions selected from this same cut. */
  readonly positions: InventoryOnceReadApi["positions"];
  /** Quantity and reservation evidence from the same selected rows. */
  readonly summaryAndAvailability: InventoryOnceReadApi["summaryAndAvailability"];
  /** One placement definition, coalesced with other selected nodes at this revision. */
  readonly placementNode: InventoryOnceReadApi["placementNode"];
  /** Child identities in the same tree as the definitions. */
  readonly placementChildren: InventoryOnceReadApi["placementChildren"];
  /** This node followed by its parents, sharing ancestors with other paths. */
  readonly placementAncestry: InventoryOnceReadApi["placementAncestry"];
  /** Current direct placement links for a selected batch. */
  readonly placementParents: InventoryOnceReadApi["placementParents"];
  /** Select all placement masters or only live embodied holders. */
  readonly placementNodes: InventoryOnceReadApi["placementNodes"];
  /** Retained lot definitions for a single item. */
  lots(itemId: string, lotIds?: readonly string[]): ReturnType<InventoryOnceReadApi["lots"]>;
  /** One count sheet and optional retry evidence. */
  readonly countState: InventoryOnceReadApi["countState"];
  /** Items to refresh for an unchanged selection and time, or undefined if coverage is incomplete. */
  stockChangesSince(revision: number): ReadonlySet<string> | undefined;
  /** Dated balances only, without revision totals or catalogue hydration. */
  datedPositions(itemIds: readonly string[], atEpochMs?: number): Promise<readonly InventoryOnceDatedPosition[]>;
  /** Physical totals and inherited expiry without reservation or journal replay. */
  stockOverview(itemIds: readonly string[], atEpochMs?: number): Promise<InventoryOnceStockOverview>;
  /** All item reservations and the count sheets matching an optional exact source. */
  itemWork(itemId: string, countSourceReference?: string): Promise<InventoryOnceItemWork>;
}

/** The effective date includes all placement ancestors. Only physical stock can expire. */
function expiredAt(position: InventoryStockPosition, useBy: number | undefined, at: number): boolean {
  return useBy !== undefined && useBy <= at && !inventoryPositionIsDeficit(position);
}

/** Select dated rows without loading revision definitions or computing stock totals. */
export function inventoryDatedPositions(rows: Iterable<InventoryStockReportRow>, atEpochMs: number): readonly InventoryOnceDatedPosition[] {
  assertInventoryEpochMilliseconds(atEpochMs, "atEpochMs");
  const result: InventoryOnceDatedPosition[] = [];
  for (const { position, effectiveUseByEpochMs } of rows) {
    if (effectiveUseByEpochMs !== undefined) result.push({
      key: position.key, effectiveUseByEpochMs, expired: expiredAt(position, effectiveUseByEpochMs, atEpochMs),
    });
  }
  return result;
}

/** Use one expiry and quantity calculation for indexed readers and frozen worlds. */
function summarizeStockOverview(
  catalog: InventoryCatalogLookup, itemIds: ReadonlySet<string>, rows: Iterable<InventoryStockReportRow>, atEpochMs: number,
): InventoryOnceStockOverview {
  const byItem = new Map<string, InventoryOncePhysicalStock["positions"][number][]>();
  for (const itemId of itemIds) byItem.set(itemId, []);
  for (const { position, effectiveUseByEpochMs } of rows) {
    byItem.get(position.key.itemId)!.push({
      position,
      ...(effectiveUseByEpochMs === undefined ? {} : { effectiveUseByEpochMs }),
      expired: expiredAt(position, effectiveUseByEpochMs, atEpochMs),
    });
  }
  const result = new Map<string, InventoryOncePhysicalStock>();
  for (const [itemId, positions] of byItem) {
    const revisionTotals = inventoryStockRevisionTotals({
      catalog, selector: { itemId },
      positions: positions.map(/** Use the signed rows for revision totals. */ (row) => row.position),
    });
    result.set(itemId, { revisionTotals, positions });
  }
  return result;
}

/** Stream just the requested projection buckets without replaying the journal. */
export function* inventoryWorldStockRows(world: InventoryWorldState, ids: ReadonlySet<string>): Iterable<InventoryStockReportRow> {
  for (const itemId of ids) yield* inventoryStockPoolRowsFromProjection(world.projection, { itemId });
}

/** Read exact item buckets from a canonical projection without revisiting the journal. */
export function inventoryWorldStockOverview(
  world: InventoryWorldState, catalog: InventoryCatalog, itemIds: readonly string[], atEpochMs: number,
): InventoryOnceStockOverview {
  assertInventoryEpochMilliseconds(atEpochMs, "atEpochMs");
  const ids = new Set(itemIds);
  const rows = inventoryWorldStockRows(world, ids);
  return summarizeStockOverview(catalog, ids, rows, atEpochMs);
}

/** Load just the active pointers and signed balance revisions under the captured catalogue root. */
export async function inventoryIndexedStockOverview(
  snapshot: InventoryOnceReadSnapshot, head: InventorySegmentedStockHead, rows: readonly InventoryStockReportRow[],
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
