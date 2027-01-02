import { readAfterInventoryFailure } from "./read-after-failure.js";
import { prepareInventoryCatalogLookup, prepareInventoryExtensibleCatalogLookup, type InventoryCatalogLookup } from "./catalog-lookup.js";
import { inventoryCatalogBootstrapIsAvailable, inventoryCatalogKeysForSelector } from "./scoped-catalog-context.js";
import { InventoryCatalogRecordKind, InventoryCatalogQueryIndex, InventoryCatalogRevisionConflictError, type InventoryCatalogKey, type QueryInventoryCatalogRecordsInput } from "./keyed-catalog-contract.js";
import { inventoryAvailabilityRevisionIds, summarizeInventoryPhysicalAvailability } from "./availability.js";
import type { InventoryPhysicalAvailabilityRevisionSummary, InventoryPositionAvailability } from "./availability.js";
import { inventoryCatalogFromSnapshot, type InventoryCatalog, type InventoryItemDefinitionRevision, type InventoryPackagingDefinitionRevision } from "./catalog.js";
import { inventoryRecordedDeficitPoolSelector } from "./deficits.js";
import { assertInventoryEpochMilliseconds } from "./events.js";
import { inventoryStorageSupportsSegmentedPositions } from "./segmented-state.js";
import { inventoryStockSelectorIdentity, normalizeInventoryStockSelector, type InventoryStockSelector } from "./selectors.js";
import { inventoryStorageSupportsSegmentedStockPlanning, type InventoryDurableStorage, type InventorySegmentedStockHead, type InventorySegmentedStockPlanningCapability } from "./storage.js";
import type { InventoryClock } from "./coordinator.js";
import { inventoryStockPositionIdentity } from "./model.js";
import { compareInventoryIdentityText } from "./ordering.js";
import { findInventoryPositions } from "./projection.js";
import { inventoryStockPoolRowsFromProjection } from "./picking.js";
import { listInventoryPackagingRevisions } from "./read-model.js";
import { inventoryReservationsAt } from "./reservations.js";
import { inventoryScopedStockMatches, inventoryStockRowsByRevision, type InventoryScopedReservationEvidence, type InventoryScopedStockPool, type InventoryScopedStockPosition } from "./stock-scope.js";

/** Only the published catalogue and physical pools are needed for a quote. */
type AvailabilityReader = Omit<InventorySegmentedStockPlanningCapability, "commitSegmentedStockEvent">;

/** Native snapshots already fence the entire quote. Partial ports must confirm their own revision. */
async function readPublishedAvailability<Result>(
  storage: InventorySegmentedStockPlanningCapability & Pick<InventoryDurableStorage, "withInventoryReadSnapshot">,
  read: (reader: AvailabilityReader, head: InventorySegmentedStockHead) => Promise<Result>,
): Promise<Result> {
  if (storage.withInventoryReadSnapshot) return storage.withInventoryReadSnapshot(
    /** Share one revision and its selected rows across all catalogue and pool reads. */
    async snapshot => read(snapshot, await snapshot.readSegmentedStockHead())
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    const head = await storage.readSegmentedStockHead();
    try {
      const result = await read(storage, head);
      if ((await storage.readSegmentedStockHead()).worldRevision === head.worldRevision) return result;
    } catch (error) {
      if (error instanceof InventoryCatalogRevisionConflictError) continue;
      const current = await readAfterInventoryFailure(error, /** Preserve the planning error if the diagnostic fails. */
        async () => storage.readSegmentedStockHead());
      if (current.worldRevision === head.worldRevision) throw error;
    }
  }
  throw new Error("Inventory availability could not read a current stock revision.");
}

/** Input to a physical availability read over one revision and its affected pools. */
export interface ReadInventoryScopedStockAvailabilityInput {
  /** Existing native storage publication and indexed stock read capability. */
  readonly storage: InventorySegmentedStockPlanningCapability;
  /** Configured catalogue, used at genesis before a catalogue is published. */
  readonly catalog?: InventoryCatalog;
  /** Physical selection, including direct placement, subtree, lot, or package constraints. */
  readonly selector: InventoryStockSelector;
  /** Exact item revision whose quantities and reservation axis are reported. */
  readonly itemRevisionId: string;
  /** Authority time for lot/ancestor expiry and exact holds. */
  readonly atEpochMs: number;
}

/** Report physical availability and exact holds without enumerating the global claim book. */
export async function readInventoryScopedStockAvailability({
  storage,
  catalog: configuredCatalog,
  selector: rawSelector,
  itemRevisionId,
  atEpochMs,
}: ReadInventoryScopedStockAvailabilityInput): Promise<InventoryPhysicalAvailabilityRevisionSummary> {
  assertInventoryEpochMilliseconds(atEpochMs, "inventory availability authority time");
  const selector = normalizeInventoryStockSelector(rawSelector);
  return readPublishedAvailability(storage, /** Resolve the requested retained revision and exact holds. */ async (storage, head) => {
    /** Exact selector definitions use this published root; configured definitions are valid only at genesis. */
    const catalog = inventoryCatalogBootstrapIsAvailable(head.catalogRoot, head.recordSequence) && configuredCatalog !== undefined ? configuredCatalog : await prepareInventoryCatalogLookup({
      /** Read exact definitions through the same accepted durable adapter. */
      reader: storage,
      /** Bind every selected definition to the opening publication. */
      catalogRoot: head.catalogRoot,
      /** Include normalized selector dependencies and the separately requested retained revision. */
      keys: [...inventoryCatalogKeysForSelector(selector), {
        /** This summary always validates one exact retained item definition. */
        kind: InventoryCatalogRecordKind.ItemRevision,
        /** Preserve the caller's requested revision rather than inferring the active one. */
        id: itemRevisionId,
      }],
    });
    const item = catalog.itemRevision(itemRevisionId);
    if (item.itemId !== selector.itemId || (selector.itemRevisionIds !== undefined &&
        !selector.itemRevisionIds.includes(itemRevisionId))) {
      throw new Error("Inventory availability item revision is outside the selector.");
    }
    const pool = await storage.readSegmentedStockPool({
      selector: inventoryRecordedDeficitPoolSelector(selector, itemRevisionId),
      itemRevisionId,
      reservationAtEpochMs: atEpochMs,
      exactHoldsOnly: true,
    });
    return summarizeInventoryPhysicalAvailability({ catalog, selector, item, pool, atEpochMs });
  });
}

/** Application selection for one coherent physical availability read. */
export interface InventoryOnceScopedReadInput {
  /** Physical selection, optionally restricted to exact retained item revisions. */
  readonly selector: InventoryStockSelector;
  /** Authority time for expiry and exact holds; omission samples the authority clock after reading the head. */
  readonly atEpochMs?: number;
}

/** Physical availability and the same published direct-to-root placement path. */
export interface InventoryScopedPositionAvailability extends InventoryPositionAvailability {
  /** Current direct placement followed by its ancestors, empty for unresolved stock. */
  readonly ancestry: readonly string[];
}

/** One exact revision's physical availability with coherent position ancestry. */
export interface InventoryScopedAvailabilityRevisionSummary extends InventoryPhysicalAvailabilityRevisionSummary {
  /** Selected signed positions and their exact holds, expiry and placement paths. */
  readonly positions: readonly InventoryScopedPositionAvailability[];
}

/** Scoped physical facts and retained definitions from one published world at one authority time. */
export interface InventoryOnceScopedReadResult {
  /** Exact published revision backing every quantity, definition and placement path. */
  readonly worldRevision: number;
  /** Normalized physical selection used by this read. */
  readonly selector: InventoryStockSelector;
  /** One authority time used for expiry and exact-hold lifecycle throughout the result. */
  readonly atEpochMs: number;
  /** Published active revision of the selected stable item, even when its stock is empty. */
  readonly activeItemRevisionId: string;
  /** All retained definitions for the selected item, ordered by revision identity for local unit resolution. */
  readonly itemRevisions: readonly InventoryItemDefinitionRevision[];
  /** All retained package definitions for the selected item, including currently unused revisions. */
  readonly packagingRevisions: readonly InventoryPackagingDefinitionRevision[];
  /** Requested revisions, or selected signed-position revisions plus the active revision when unrestricted. */
  readonly revisions: readonly InventoryScopedAvailabilityRevisionSummary[];
}

/** Existing authority dependencies hidden behind the grouped scoped read. */
interface ReadInventoryScopedAvailabilityInput extends InventoryOnceScopedReadInput {
  /** Durable adapter, with indexed physical pools when supported. */
  readonly storage: InventoryDurableStorage;
  /** Configured catalogue used as truth only at genesis before durable publication. */
  readonly catalog?: InventoryCatalog;
  /** Authority clock sampled after the opening publication read. */
  readonly clock: InventoryClock;
}

/** Discover revisions before widening a lot, serial, package or owner filter for sibling debt. */
export async function inventoryNarrowAvailabilityRevisions(
  storage: InventoryDurableStorage | AvailabilityReader, selector: InventoryStockSelector, poolSelector: InventoryStockSelector,
): Promise<Set<string> | undefined> {
  // Explicit revisions need no discovery. An undefined result requests one combined pool read.
  if (selector.itemRevisionIds !== undefined) return new Set(selector.itemRevisionIds);
  if (!inventoryStorageSupportsSegmentedPositions(storage) ||
      inventoryStockSelectorIdentity(poolSelector) === inventoryStockSelectorIdentity(selector)) return undefined;
  const positions = await (await storage.readPositionSegment()).queryPositions(selector);
  if (positions === undefined) return undefined;
  const revisions = new Set<string>();
  for (const { key } of positions) revisions.add(key.itemRevisionId);
  return revisions;
}

/** Read all selected revision pools and their context under one publication fence. */
export async function readInventoryScopedAvailability(
  input: ReadInventoryScopedAvailabilityInput,
): Promise<InventoryOnceScopedReadResult> {
  const { storage, catalog: configuredCatalog, clock, atEpochMs: requestedAt } = input;
  const selector = normalizeInventoryStockSelector(input.selector);
  if (!inventoryStorageSupportsSegmentedStockPlanning(storage))
    return readCanonicalScopedAvailability({ ...input, selector });
  return readPublishedAvailability(storage, /** Hydrate catalogue buckets and signed stock at the same cut. */ async (storage, head) => {
    const atEpochMs = requestedAt ?? clock.nowEpochMs();
    assertInventoryEpochMilliseconds(atEpochMs, "inventory availability authority time");
    /** Exact selector dependencies accompany the complete retained definitions for the selected item. */
    const keys: InventoryCatalogKey[] = [...inventoryCatalogKeysForSelector(selector)];
    /** Grouped results expose every retained revision of this item, including revisions with no selected stock. */
    const indexes: Pick<QueryInventoryCatalogRecordsInput, "index" | "id">[] = [{
      /** Read only the selected item's complete retained revision bucket. */
      index: InventoryCatalogQueryIndex.ItemRevisionsByItem,
      /** The normalized selector owns the stable item identity. */
      id: selector.itemId,
    }];
    /** Carry this root's selected item definitions and all their retained packages into the summary. */
    let catalog: InventoryCatalogLookup;
    if (inventoryCatalogBootstrapIsAvailable(head.catalogRoot, head.recordSequence) && configuredCatalog !== undefined) {
      catalog = configuredCatalog;
    } else {
      /** Retain this root's item bucket and exact dependencies while adding package buckets. */
      const prepared = await prepareInventoryExtensibleCatalogLookup({ reader: storage, catalogRoot: head.catalogRoot, keys, indexes });
      catalog = await prepared.catalogForIndexes(prepared.catalog.itemRevisionsForItem(selector.itemId).map(
        /** Complete each retained revision's package bucket without repeating the item bucket. */
        (item) => ({ index: InventoryCatalogQueryIndex.PackagingByItemRevision, id: item.revisionId })));
    }
    const pools = new Map<string, InventoryScopedStockPool>();
    const poolSelector = inventoryRecordedDeficitPoolSelector(selector);
    const narrowed = await inventoryNarrowAvailabilityRevisions(storage, selector, poolSelector);
    if (narrowed === undefined) {
      const captured = await storage.readSegmentedStockPool({
        selector: poolSelector, reservationAtEpochMs: atEpochMs, exactHoldsOnly: true,
      });
      const rows = inventoryStockRowsByRevision(captured.positions);
      const selected = new Set<string>();
      for (const row of captured.positions)
        if (inventoryScopedStockMatches(row.position.key, selector, row.ancestry)) selected.add(row.position.key.itemRevisionId);
      const holds = new Map<string, InventoryScopedReservationEvidence[]>();
      for (const hold of captured.reservations) {
        let group = holds.get(hold.itemRevisionId);
        if (!group) holds.set(hold.itemRevisionId, group = []);
        group.push(hold);
      }
      for (const id of inventoryAvailabilityRevisionIds(catalog, selector, selected))
        pools.set(id, { positions: rows.get(id) ?? [], reservations: holds.get(id) ?? [] });
    } else {
      for (const revisionId of inventoryAvailabilityRevisionIds(catalog, selector, narrowed)) {
        // The active revision remains in the result even when no selected position exists.
        pools.set(revisionId, !narrowed.has(revisionId) ? { positions: [], reservations: [] }
          : await storage.readSegmentedStockPool({
            selector: inventoryRecordedDeficitPoolSelector(selector, revisionId), itemRevisionId: revisionId,
            reservationAtEpochMs: atEpochMs, exactHoldsOnly: true,
          }));
      }
    }
    return summarizeScopedAvailability({ catalog, selector, atEpochMs, worldRevision: head.worldRevision, pools });
  });
}

/** Use one real canonical world when indexed physical pools are unavailable. */
async function readCanonicalScopedAvailability({
  storage, catalog: configuredCatalog, clock, selector, atEpochMs: requestedAt,
}: ReadInventoryScopedAvailabilityInput): Promise<InventoryOnceScopedReadResult> {
  const world = await storage.readWorld();
  const atEpochMs = requestedAt ?? clock.nowEpochMs();
  assertInventoryEpochMilliseconds(atEpochMs, "inventory availability authority time");
  const catalog = inventoryCatalogBootstrapIsAvailable(world.catalogCommitment, world.projection.lastRecordSequence) && configuredCatalog !== undefined ? configuredCatalog : inventoryCatalogFromSnapshot(world.catalog);
  const revisionIds = inventoryAvailabilityRevisionIds(catalog, selector, findInventoryPositions(world.projection, selector).map(
    /** Discover only revisions with selected signed physical positions. */
    (position) => position.key.itemRevisionId,
  ));
  const reservations = inventoryReservationsAt(world.reservations, atEpochMs);
  const pools = new Map<string, InventoryScopedStockPool>();
  for (const revisionId of revisionIds) {
    pools.set(revisionId, {
      positions: inventoryStockPoolRowsFromProjection(world.projection, inventoryRecordedDeficitPoolSelector(selector, revisionId)),
      reservations,
    });
  }
  return summarizeScopedAvailability({ catalog, selector, atEpochMs, worldRevision: world.revision, pools });
}

/** Complete physical pools and retained definitions accepted by the same publication fence. */
interface SummarizeScopedAvailabilityInput {
  /** Catalogue from the accepted published head or canonical world. */
  readonly catalog: InventoryCatalogLookup;
  /** Normalized physical selection. */
  readonly selector: InventoryStockSelector;
  /** One authority time shared by every revision. */
  readonly atEpochMs: number;
  /** Accepted published world revision. */
  readonly worldRevision: number;
  /** Complete signed pools in deterministic item-revision order. */
  readonly pools: ReadonlyMap<string, InventoryScopedStockPool>;
}

/** Attach coherent definitions and ancestry to the existing physical availability reduction. */
function summarizeScopedAvailability({
  catalog, selector, atEpochMs, worldRevision, pools,
}: SummarizeScopedAvailabilityInput): InventoryOnceScopedReadResult {
  const revisions: InventoryScopedAvailabilityRevisionSummary[] = [];
  for (const [revisionId, pool] of pools) {
    const summary = summarizeInventoryPhysicalAvailability({ catalog, selector, atEpochMs, item: catalog.itemRevision(revisionId), pool });
    /** Preserve lazy ancestry for rows needed only by the full signed deficit pool. */
    const rowsByPositionId = new Map<string, InventoryScopedStockPosition>();
    for (const row of pool.positions) rowsByPositionId.set(inventoryStockPositionIdentity(row.position.key), row);
    revisions.push({
      ...summary,
      positions: summary.positions.map(
        /** The reducer selects positions from this exact pool, whose ancestry shares its publication fence. */
        (position) => ({ ...position, ancestry: rowsByPositionId.get(inventoryStockPositionIdentity(position.position.key))!.ancestry }),
      ),
    });
  }
  return {
    worldRevision,
    selector,
    atEpochMs,
    activeItemRevisionId: catalog.activeItem(selector.itemId).revisionId,
    itemRevisions: [...catalog.itemRevisionsForItem(selector.itemId)].sort(
      /** Keep retained definitions stable independently of catalogue insertion order. */
      (left, right) => compareInventoryIdentityText(left.revisionId, right.revisionId),
    ),
    packagingRevisions: listInventoryPackagingRevisions({ catalog, itemId: selector.itemId }),
    revisions,
  };
}
