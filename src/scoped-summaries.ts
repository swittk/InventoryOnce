import type { InventoryCatalog } from "./catalog.js";
import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import {
  inventoryCollectionMemberSelector,
  normalizeInventoryCollectionScope,
  summarizeInventoryCollectionFromPositions,
  type InventoryCollectionSummary,
  type SummarizeInventoryCollectionInput,
} from "./collections.js";
import {
  normalizeInventoryFungibilityScope,
  inventoryFungibilityMemberSelector,
  summarizeInventoryFungibilityFromPositions,
  type InventoryFungibilitySummary,
  type SummarizeInventoryFungibilityInput,
} from "./fungibility.js";
import {
  InventoryCatalogRecordKind,
  InventoryCatalogRevisionConflictError,
  type InventoryCatalogKey,
} from "./keyed-catalog-contract.js";
import { inventoryStockPositionIdentity, type InventoryStockPosition } from "./model.js";
import { compareInventoryIdentityText } from "./ordering.js";
import { summarizeInventoryStockPositions, type InventoryStockSummary } from "./read-model.js";
import {
  inventoryPublicationHeadsMatch,
  inventoryCatalogKeysForSelector,
  inventoryCatalogKeysForStockLines,
  inventoryStorageSupportsKeyedCatalog,
  prepareInventoryScopedCatalog,
} from "./scoped-catalog-context.js";
import { inventoryStorageSupportsSegmentedPositions } from "./segmented-state.js";
import { inventoryStockSelectorIdentity, normalizeInventoryStockSelector, type InventoryStockSelector } from "./selectors.js";
import type { InventoryDurableStorage } from "./storage.js";

/** Adapter and optional explicit bootstrap definitions shared by selected physical summaries. */
interface InventoryScopedSummaryStorageInput {
  /** Durable adapter whose catalogue and position reads share one publication fence. */
  readonly storage: InventoryDurableStorage;
  /** Deliberate genesis catalogue; published keyed definitions remain authoritative after bootstrap. */
  readonly configuredCatalog?: InventoryCatalog;
}

/** Exact collection revision and common physical scope to capture through native indexes. */
export interface ReadInventoryScopedCollectionSummaryInput
  extends InventoryScopedSummaryStorageInput,
    Omit<SummarizeInventoryCollectionInput, "catalog" | "projection"> {}

/** Exact fungibility revision and common physical scope to capture through native indexes. */
export interface ReadInventoryScopedFungibilitySummaryInput
  extends InventoryScopedSummaryStorageInput,
    Omit<SummarizeInventoryFungibilityInput, "catalog" | "projection"> {}

/** One ordinary physical summary over an explicit selector. */
export interface ReadInventoryScopedStockSummaryInput extends InventoryScopedSummaryStorageInput {
  /** Exact selected stock dimensions, including any hierarchy roots or retained revisions. */
  readonly selector: InventoryStockSelector;
}

/** Complete signed rows belonging to a selector in one accepted publication. */
export type InventorySelectedPositionsForSelector =
  (selector: InventoryStockSelector) => readonly InventoryStockPosition[];

/** Shared acquisition contract; semantic owners plan selectors and interpret the captured physical rows. */
export interface ReadInventoryScopedPositionSelectionInput<Result> extends InventoryScopedSummaryStorageInput {
  /** Root definitions whose existing keyed closure includes exact member revisions. */
  readonly catalogKeys: readonly InventoryCatalogKey[];
  /** Resolve all member selectors from those captured definitions without simulating stock. */
  readonly selectorsForCatalog: (catalog: InventoryCatalogLookup) => readonly InventoryStockSelector[];
  /** Run the existing semantic owner with the selected rows, definitions, and their accepted world revision. */
  readonly read: (catalog: InventoryCatalogLookup, positionsForSelector: InventorySelectedPositionsForSelector, worldRevision: number) => Result;
}

/** Capture exact collection member rows while leaving zero members and roll-ups to the shared owner. */
export function readInventoryScopedCollectionSummary(
  input: ReadInventoryScopedCollectionSummaryInput
): Promise<InventoryCollectionSummary | undefined> {
  return readInventoryScopedPositionSelection({
    ...input,
    catalogKeys: [{ kind: InventoryCatalogRecordKind.CollectionRevision, id: input.collectionRevisionId }],
    /** Reuse the collection's exact member scope rules before reading any physical rows. */
    selectorsForCatalog: (catalog) => {
      const scope = normalizeInventoryCollectionScope(input.scope ?? {});
      return catalog.collectionItemRevisionIds(input.collectionRevisionId).map(
        /** Nested membership is resolved by the same retained catalogue closure as canonical summaries. */
        (revisionId) => inventoryCollectionMemberSelector(catalog.itemRevision(revisionId), scope));
    },
    /** Aggregate only the actual accepted rows; absent stock remains an explicit member zero. */
    read: (catalog, positionsForSelector) => summarizeInventoryCollectionFromPositions({
      catalog, positionsForSelector, collectionRevisionId: input.collectionRevisionId,
      ...(input.scope === undefined ? {} : { scope: input.scope }),
    }),
  });
}

/** Capture exact pool member rows without duplicating the member-axis conversion and signed totals. */
export function readInventoryScopedFungibilitySummary(
  input: ReadInventoryScopedFungibilitySummaryInput
): Promise<InventoryFungibilitySummary | undefined> {
  return readInventoryScopedPositionSelection({
    ...input,
    catalogKeys: [{ kind: InventoryCatalogRecordKind.FungibilityRevision, id: input.fungibilityRevisionId }],
    /** Share the same exact member selector used by the canonical summary and pool planner. */
    selectorsForCatalog: (catalog) => {
      const scope = normalizeInventoryFungibilityScope(input.scope ?? {});
      return catalog.fungibilityRevision(input.fungibilityRevisionId).members.map(
        /** Keep each immutable member revision separate even when a newer active item exists. */
        (member) => inventoryFungibilityMemberSelector(catalog.itemRevision(member.itemRevisionId), scope));
    },
    /** Preserve the existing wide exact member-axis aggregation over the captured signed rows. */
    read: (catalog, positionsForSelector) => summarizeInventoryFungibilityFromPositions({
      catalog, positionsForSelector, fungibilityRevisionId: input.fungibilityRevisionId,
      ...(input.scope === undefined ? {} : { scope: input.scope }),
    }),
  });
}

/** Capture one revision-safe stock summary through the same fenced native row acquisition. */
export function readInventoryScopedStockSummary(
  input: ReadInventoryScopedStockSummaryInput
): Promise<InventoryStockSummary | undefined> {
  const selector = normalizeInventoryStockSelector(input.selector);
  return readInventoryScopedPositionSelection({
    ...input,
    catalogKeys: inventoryCatalogKeysForSelector(selector),
    /** The ordinary summary has exactly the caller's normalized selector. */
    selectorsForCatalog: () => [selector],
    /** Reuse ordinary physical summary semantics and deterministic position ordering. */
    read: (catalog, positionsForSelector) => summarizeInventoryStockPositions({
      catalog, selector, positions: positionsForSelector(selector),
    }),
  });
}

/** Return undefined for absent capabilities or a coherently declined selector; exhausted publication contention rejects. */
export async function readInventoryScopedPositionSelection<Result>(
  input: ReadInventoryScopedPositionSelectionInput<Result>
): Promise<Result | undefined> {
  const { storage } = input;
  if (!inventoryStorageSupportsKeyedCatalog(storage) || !inventoryStorageSupportsSegmentedPositions(storage)) return undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const context = await prepareInventoryScopedCatalog({
      storage, keys: input.catalogKeys,
      ...(input.configuredCatalog === undefined ? {} : { configuredCatalog: input.configuredCatalog }),
    });
    try {
      const selectors = input.selectorsForCatalog(context.catalog);
      const segment = await storage.readPositionSegment();
      if (await segment.revision() !== context.head.worldRevision) continue;
      /** Every entry contains real signed rows returned for one planned exact selector. */
      const selectedRows = new Map<string, readonly InventoryStockPosition[]>();
      /** Position dependencies extend only this captured catalogue closure. */
      const positions: InventoryStockPosition[] = [];
      /** A declined selector still requires an unchanged fence before canonical acquisition can begin. */
      let unsupportedSelector = false;
      for (const selector of selectors) {
        const identity = inventoryStockSelectorIdentity(selector);
        // Distinct input lines can share one normalized selection while keeping independent calculations.
        if (selectedRows.has(identity)) continue;
        const rows = await segment.queryPositions(selector);
        if (rows === undefined) {
          unsupportedSelector = true;
          break;
        }
        /** Adapter index order must not change physical member order in any summary. */
        const ordered = orderedSummaryPositions(rows);
        selectedRows.set(identity, ordered);
        for (const position of ordered) positions.push(position);
      }
      const catalog = unsupportedSelector ? context.catalog : await context.catalogForKeys(
        inventoryCatalogKeysForStockLines(positions.map(
          /** Resolve only definitions used by these exact physical rows. */
          (position) => ({ position: position.key, itemRevisionId: position.key.itemRevisionId }))));
      const afterRevision = await segment.revision();
      const latest = await storage.readPositionSegment();
      const latestRevision = await latest.revision();
      const after = await storage.readSegmentedStockHead();
      if (afterRevision !== context.head.worldRevision || latestRevision !== context.head.worldRevision ||
          !inventoryPublicationHeadsMatch(context.head, after)) continue;
      if (unsupportedSelector) return undefined;
      return input.read(catalog,
        /** Only selectors planned by the same semantic owner can consume captured rows. */
        (selector) => {
          const rows = selectedRows.get(inventoryStockSelectorIdentity(selector));
          if (rows === undefined) throw new Error("Inventory summary requested a selector outside its captured member plan.");
          return rows;
        }, context.head.worldRevision);
    } catch (error) {
      if (error instanceof InventoryCatalogRevisionConflictError) continue;
      throw error;
    }
  }
  throw new Error("Inventory summary read could not capture one published revision after 3 attempts.");
}

/** Retain already ordered rows directly and allocate cached sort keys only after finding an inversion. */
function orderedSummaryPositions(rows: readonly InventoryStockPosition[]): readonly InventoryStockPosition[] {
  /** Canonical adapters can retain their immutable rows without per-row wrappers or an intermediate array. */
  let ordered = true;
  /** The adjacent comparison needs only the preceding physical row's canonical identity. */
  let previous: string | undefined;
  for (const position of rows) {
    /** Normalize the current row without retaining a wrapper on the already ordered path. */
    const identity = inventoryStockPositionIdentity(position.key);
    if (previous !== undefined && compareInventoryIdentityText(previous, identity) > 0) {
      ordered = false;
      break;
    }
    previous = identity;
  }
  if (ordered) return rows;
  /** Unordered adapters pay for one cached identity per physical row before sorting. */
  const identified = rows.map(
    /** Keep exact row references while computing the shared identity once per selected row. */
    (position) => ({
      /** Canonical comparison key independent of the adapter's index order. */
      identity: inventoryStockPositionIdentity(position.key),
      /** Complete signed physical row retained for the semantic summary owner. */
      position,
    }),
  );
  identified.sort(
    /** Compare cached canonical identities while retaining the existing ordering owner. */
    (left, right) => compareInventoryIdentityText(left.identity, right.identity),
  );
  return identified.map(
    /** Restore the complete physical rows after ordering their cached keys. */
    ({ position }) => position,
  );
}
