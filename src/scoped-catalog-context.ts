import { readAfterInventoryFailure } from "./read-after-failure.js";
import type { InventoryOperationRead } from "./storage.js";
import { extendInventoryCatalog, inventoryCatalogFromSnapshot, inventoryCatalogSnapshot, type InventoryCatalog, type InventoryCatalogSnapshot, type InventoryCompositionDefinitionRevision } from "./catalog.js";
import { prepareInventoryExtensibleCatalogLookup, type InventoryCatalogLookup } from "./catalog-lookup.js";
import { INVENTORY_EMPTY_CATALOG_ROOT, prepareInventoryCatalogDelta } from "./keyed-catalog-admission.js";
import {
  InventoryCatalogQueryIndex,
  InventoryCatalogRecordKind,
  InventoryCatalogRevisionConflictError,
  type InventoryCatalogExtension,
  type InventoryCatalogKey,
  type InventoryCatalogKeyedReader,
  type QueryInventoryCatalogRecordsInput,
} from "./keyed-catalog-contract.js";
import { InventoryAmountKind, type InventoryAmount } from "./amounts.js";
import type { InventoryEventDraft } from "./events.js";
import type { InventoryStockPositionInput, InventoryStockPositionKey } from "./model.js";
import { InventoryOptionalIdentityConstraintKind, normalizeInventoryStockSelector, type InventoryStockSelector } from "./selectors.js";
import type { InventoryDurableStorage, InventorySegmentedStockHead } from "./storage.js";
import type { InventorySegmentedResult } from "./segmented-state.js";
import type { InventoryWorldState } from "./world.js";
import { compareCompositionRevision } from "./ordering.js";

/** Exact catalogue reads and their constant-size publication head. */
export interface InventoryKeyedCatalogStorageCapability extends InventoryCatalogKeyedReader {
  /** Read the current shared revision, journal sequence and catalogue commitment. */
  readSegmentedStockHead(capture?: InventoryOperationRead): InventorySegmentedResult<InventorySegmentedStockHead>;
}

/** Discover the complete current keyed catalogue reader without materializing any state. */
export function inventoryStorageSupportsKeyedCatalog(storage: InventoryDurableStorage): storage is InventoryDurableStorage & InventoryKeyedCatalogStorageCapability {
  return typeof Reflect.get(storage, "readSegmentedStockHead") === "function" &&
    typeof Reflect.get(storage, "readInventoryCatalogRecords") === "function" &&
    typeof Reflect.get(storage, "queryInventoryCatalogRecords") === "function";
}

/** Definition requirements for one public command or selected read. */
export interface PrepareInventoryScopedCatalogInput extends InventoryOperationRead {
  /** Durable adapter supplying keyed catalogue reads or an explicitly configured canonical context. */
  readonly storage: InventoryDurableStorage;
  /** Deliberate complete bootstrap/canonical catalogue, never synthesized for a keyed runtime. */
  readonly configuredCatalog?: InventoryCatalog;
  /** Validate proposed definitions for a read-only preview at this head. */
  readonly proposedExtension?: InventoryCatalogExtension;
  /** Exact requested definitions, active pointers or source-package owners. */
  readonly keys: readonly InventoryCatalogKey[];
  /** Complete selected relationship buckets needed by this operation. */
  readonly indexes?: readonly Pick<QueryInventoryCatalogRecordsInput, "index" | "id">[];
}

/** Distinct semantic lookup and the coherent head that supplied its definitions. */
export interface InventoryScopedCatalogContext {
  /** Only the exact lookup methods consumed by pure semantic owners. */
  readonly catalog: InventoryCatalogLookup;
  /** Extend this captured lookup with only newly discovered exact dependencies. */
  readonly catalogForKeys: (keys: readonly InventoryCatalogKey[]) => Promise<InventoryCatalogLookup>;
  /** Accepted shared publication fence. */
  readonly head: InventorySegmentedStockHead;
  /** Complete definitions only when the caller deliberately establishes genesis. */
  readonly initialCatalog?: InventoryCatalogSnapshot;
}

/** Configured definitions may establish the first catalogue after eventless receipts advance the world. */
export function inventoryCatalogBootstrapIsAvailable(catalogRoot: string, recordSequence: number): boolean {
  return catalogRoot === INVENTORY_EMPTY_CATALOG_ROOT && recordSequence === 0;
}

/** Select complete definitions from an already captured world, using configured genesis only before published facts. */
export function inventoryCatalogForCapturedWorld(
  world: InventoryWorldState,
  configuredCatalog?: InventoryCatalog,
): InventoryCatalog {
  return inventoryCatalogBootstrapIsAvailable(world.catalogCommitment, world.projection.lastRecordSequence) && configuredCatalog !== undefined
    ? configuredCatalog
    : inventoryCatalogFromSnapshot(world.catalog);
}

/** Keep the publication fence explicit while sharing catalogue capture and conflict handling. */
export interface CaptureInventoryScopedCatalogInput extends PrepareInventoryScopedCatalogInput {
  /** Stock planners require the entire head; catalogue-only readers require its catalogue commitment. */
  readonly requireStockFence: boolean;
}

/** Resolve requested definitions and dependencies at one published stock head. */
export function prepareInventoryScopedCatalog(input: PrepareInventoryScopedCatalogInput): Promise<InventoryScopedCatalogContext> {
  return captureInventoryScopedCatalog({ ...input, requireStockFence: true });
}

/** Read immutable definitions and current pointers without waiting for unrelated stock publications. */
export async function readInventoryScopedCatalog(input: PrepareInventoryScopedCatalogInput): Promise<InventoryCatalogLookup> {
  const captured = await captureInventoryScopedCatalog({ ...input, requireStockFence: false });
  return captured.catalog;
}

/** Capture the selected catalogue once per attempt, retaining real catalogue conflicts and read errors. */
export async function captureInventoryScopedCatalog(input: CaptureInventoryScopedCatalogInput): Promise<InventoryScopedCatalogContext> {
  const { storage } = input;
  if (!inventoryStorageSupportsKeyedCatalog(storage)) {
    // A caller that deliberately binds a complete canonical adapter supplies its real world.
    const world = await storage.readWorld();
    const current = inventoryCatalogForCapturedWorld(world, input.configuredCatalog);
    const catalog = input.proposedExtension ? extendInventoryCatalog({ ...input.proposedExtension, catalog: current }) : current;
    return {
      catalog,
      /** Keep canonical lookup requests on this captured complete catalogue. */
      catalogForKeys: async () => catalog,
      head: { worldRevision: world.revision, recordSequence: world.projection.lastRecordSequence, catalogRoot: world.catalogCommitment },
      ...(inventoryCatalogBootstrapIsAvailable(world.catalogCommitment, world.projection.lastRecordSequence) ? { initialCatalog: inventoryCatalogSnapshot(catalog) } : {}),
    };
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    // Reuse the opening command cut for all closure batches. A retry must open a new cut.
    const capture: InventoryOperationRead = attempt === 0 && input.snapshot ? { snapshot: input.snapshot } : {};
    const head = capture.snapshot
      ? await capture.snapshot.readSegmentedStockHead()
      : await storage.readSegmentedStockHead(input.requireStockFence ? undefined : capture);
    const reader: InventoryKeyedCatalogStorageCapability = capture.snapshot ?? storage;
    try {
      if (inventoryCatalogBootstrapIsAvailable(head.catalogRoot, head.recordSequence) && input.configuredCatalog !== undefined) {
        const after = input.snapshot && attempt === 0 ? head : await storage.readSegmentedStockHead();
        // Eventless stock revisions may advance while the same configured genesis remains available.
        if (!inventoryCatalogBootstrapIsAvailable(after.catalogRoot, after.recordSequence) ||
            (input.requireStockFence && !inventoryPublicationHeadsMatch(head, after))) continue;
        const catalog = input.proposedExtension
          ? extendInventoryCatalog({ ...input.proposedExtension, catalog: input.configuredCatalog })
          : input.configuredCatalog;
        return {
          catalog,
          /** Reuse the configured catalogue throughout this captured genesis attempt. */
          catalogForKeys: async () => catalog,
          head,
          initialCatalog: inventoryCatalogSnapshot(catalog),
        };
      }
      // Apply the same admission rules as catalog.extend without advancing the published root.
      const delta = input.proposedExtension && await prepareInventoryCatalogDelta({
        reader, catalogRoot: head.catalogRoot, extension: input.proposedExtension,
      });
      const prepared = await prepareInventoryExtensibleCatalogLookup({
        ...(delta && { admittedRecords: delta.records }),
        reader, catalogRoot: head.catalogRoot, keys: input.keys,
        ...(input.indexes === undefined ? {} : { indexes: input.indexes }),
      });
      const after = input.snapshot && attempt === 0 ? head : await storage.readSegmentedStockHead();
      // Immutable catalogue rows remain valid through a stock-only publication at the same root.
      if (after.catalogRoot !== head.catalogRoot ||
          (input.requireStockFence && !inventoryPublicationHeadsMatch(head, after))) continue;
      return { catalog: prepared.catalog, catalogForKeys: prepared.catalogForKeys, head };
    } catch (error) {
      if (input.snapshot) throw error;
      if (error instanceof InventoryCatalogRevisionConflictError) continue;
      if (reader !== storage) {
        const current = await readAfterInventoryFailure(error, /** Recheck the publication that supplied this lookup. */
          async () => storage.readSegmentedStockHead());
        if (current.worldRevision !== head.worldRevision) continue;
      }
      throw error;
    }
  }
  throw new Error("Inventory catalogue lookup could not capture one published revision after 8 attempts.");
}

/** Retained item/form/package definition read and publication surface. */
/** Select one item's retained definitions and optional package-opening relationships. */
export interface InventoryOnceInspectItemCatalogInput {
  /** Stable item identity, including an item not yet declared on first use. */
  readonly itemId: string;
  /** Include exact source-package compositions and their output item definitions. */
  readonly includeCompositions?: boolean;
}

/** Selected catalogue facts and their named publication fence for one inspection result. */
export interface InventoryItemCatalogInspectionInput {
  /** Stable item and requested relationship scope. */
  readonly input: InventoryOnceInspectItemCatalogInput;
  /** Immutable definitions captured for the selected item and relationships. */
  readonly catalog: InventoryCatalogLookup;
  /** Published cut that gives the returned metadata its inspection identity. */
  readonly fence: {
    /** Shared world publication revision, including eventless operations. */
    readonly worldRevision: number;
    /** Last journal record included in this captured publication. */
    readonly recordSequence: number;
  };
  /** Exact source-owned compositions already resolved at the same cut. */
  readonly compositions: readonly InventoryCompositionDefinitionRevision[];
}

/** Capture one item family at a catalogue root, requiring the stock fence only for world-labelled inspection. */
export async function captureInventoryItemCatalog(
  internals: Pick<PrepareInventoryScopedCatalogInput, "storage" | "configuredCatalog">,
  input: InventoryOnceInspectItemCatalogInput,
  requireStockFence: boolean,
): Promise<InventoryItemCatalogInspectionInput> {
  const { storage } = internals;
  if (!inventoryStorageSupportsKeyedCatalog(storage)) {
    const world = await storage.readWorld();
    const catalog = inventoryCatalogForCapturedWorld(world, internals.configuredCatalog);
    /** Package membership is needed only when the caller requests source-owned compositions. */
    const packageIds = input.includeCompositions === true ? new Set<string>() : undefined;
    if (packageIds !== undefined) {
      for (const item of catalog.itemRevisionsForItem(input.itemId)) for (const packaging of catalog.packagingRevisionsForItemRevision(item.revisionId)) packageIds.add(packaging.revisionId);
    }
    return {
      input, catalog,
      /** Canonical inspection uses the exact world and journal cut already captured. */
      fence: {
        /** Eventless publications are included in this world revision. */
        worldRevision: world.revision,
        /** Recorded events are bounded independently by their sequence. */
        recordSequence: world.projection.lastRecordSequence,
      },
      /** Include only compositions owned by this item's exact package family. */
      compositions: packageIds === undefined ? [] : catalog.compositionRevisions.filter(
        /** Retain canonical compositions whose source package belongs to this item. */
        (composition) => packageIds.has(composition.sourcePackagingRevisionId)),
    };
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const head = await storage.readSegmentedStockHead();
    try {
      if (inventoryCatalogBootstrapIsAvailable(head.catalogRoot, head.recordSequence) && internals.configuredCatalog !== undefined) {
        const catalog = internals.configuredCatalog;
        /** Bootstrap package-only reads do not need the source-composition membership set. */
        const packageIds = input.includeCompositions === true ? new Set<string>() : undefined;
        if (packageIds !== undefined) {
          for (const item of catalog.itemRevisionsForItem(input.itemId)) for (const packaging of catalog.packagingRevisionsForItemRevision(item.revisionId)) packageIds.add(packaging.revisionId);
        }
        const result = {
          input, catalog, fence: head,
          /** Genesis uses the same selected family from the configured complete catalogue. */
          compositions: packageIds === undefined ? [] : catalog.compositionRevisions.filter(
            /** Select the same item-owned package family from the bootstrap catalogue. */
            (composition) => packageIds.has(composition.sourcePackagingRevisionId)),
        };
        const after = await storage.readSegmentedStockHead();
        if (!inventoryCatalogBootstrapIsAvailable(after.catalogRoot, after.recordSequence) ||
            (requireStockFence && (after.worldRevision !== head.worldRevision || after.recordSequence !== head.recordSequence))) continue;
        return result;
      }
      const keys: InventoryCatalogKey[] = [{ kind: InventoryCatalogRecordKind.ActiveItem, id: input.itemId }];
      const indexes: Pick<QueryInventoryCatalogRecordsInput, "index" | "id">[] = [{ index: InventoryCatalogQueryIndex.ItemRevisionsByItem, id: input.itemId }];
      /** Keep completed item and package buckets while later inspection stages add their exact dependencies. */
      const prepared = await prepareInventoryExtensibleCatalogLookup({ reader: storage, catalogRoot: head.catalogRoot, keys, indexes });
      let catalog = prepared.catalog;
      for (const item of catalog.itemRevisionsForItem(input.itemId)) indexes.push({ index: InventoryCatalogQueryIndex.PackagingByItemRevision, id: item.revisionId });
      catalog = await prepared.catalogForIndexes(indexes);
      /** Source package revision identities resolve their uniquely bound compositions below. */
      const compositionSources: string[] = [];
      if (input.includeCompositions === true) {
        const sourceKeys: InventoryCatalogKey[] = [];
        for (const item of catalog.itemRevisionsForItem(input.itemId)) for (const packaging of catalog.packagingRevisionsForItemRevision(item.revisionId)) {
          sourceKeys.push({ kind: InventoryCatalogRecordKind.SourceComposition, id: packaging.revisionId });
        }
        catalog = await prepared.catalogForKeys(sourceKeys);
        for (const key of sourceKeys) {
          if (prepared.recordForKey(key) !== undefined) compositionSources.push(key.id);
        }
      }
      const compositions = compositionSources.map(/** Resolve each selected package’s unique immutable composition. */ (id) => catalog.compositionForSourcePackagingRevision(id));
      compositions.sort(compareCompositionRevision);
      const after = await storage.readSegmentedStockHead();
      if (after.catalogRoot !== head.catalogRoot ||
          (requireStockFence && (after.worldRevision !== head.worldRevision || after.recordSequence !== head.recordSequence))) continue;
      return { input, catalog, fence: head, compositions };
    } catch (error) {
      if (error instanceof InventoryCatalogRevisionConflictError) continue;
      throw error;
    }
  }
  throw new Error("Inventory item catalogue inspection could not read one published revision after 8 attempts.");
}

/** One command line's exact catalogue identities before its stock event is built. */
export interface InventoryCatalogStockLine {
  /** Declared stock dimensions, including stable item and optional exact package. */
  readonly position: InventoryStockPositionInput;
  /** Explicit item revision when the command fixes one instead of selecting its active definition. */
  readonly itemRevisionId?: string;
  /** Exact amount may name a different explicit package form. */
  readonly amount?: InventoryAmount;
  /** Lot metadata validation also needs the stable item's current active tracking definition. */
  readonly requiresActiveItem?: boolean;
}

/** Collect only item/package identities required by exact public stock lines. */
export function inventoryCatalogKeysForStockLines(lines: readonly InventoryCatalogStockLine[]): readonly InventoryCatalogKey[] {
  const keys = new Map<string, InventoryCatalogKey>();
  for (const line of lines) {
    if ((line.itemRevisionId === undefined && line.amount?.kind !== InventoryAmountKind.Package) || line.requiresActiveItem) addCatalogKey(keys, InventoryCatalogRecordKind.ActiveItem, line.position.itemId);
    if (line.itemRevisionId !== undefined) addCatalogKey(keys, InventoryCatalogRecordKind.ItemRevision, line.itemRevisionId);
    if (line.position.packagingRevisionId !== undefined) addCatalogKey(keys, InventoryCatalogRecordKind.PackagingRevision, line.position.packagingRevisionId);
    if (line.amount?.kind === InventoryAmountKind.Package) addCatalogKey(keys, InventoryCatalogRecordKind.PackagingRevision, line.amount.packagingRevisionId);
  }
  return [...keys.values()];
}

/** Collect immutable references needed to validate a built physical event at the current catalogue root. */
export function inventoryCatalogKeysForEvent(event: InventoryEventDraft): readonly InventoryCatalogKey[] {
  return inventoryCatalogKeysForEvents([event]);
}

/** Collect one set of definition keys across a complete selected history, including embedded facts. */
export function inventoryCatalogKeysForEvents(events: readonly InventoryEventDraft[]): readonly InventoryCatalogKey[] {
  /** Deduplicate exact dependencies while preserving their original first-seen order. */
  const keys = new Map<string, InventoryCatalogKey>();
  /** Every retained physical position names its exact item and optional package definitions. */
  function addPositionKeys(position: InventoryStockPositionKey): void {
    addCatalogKey(keys, InventoryCatalogRecordKind.ItemRevision, position.itemRevisionId);
    if (position.packagingRevisionId !== undefined) addCatalogKey(keys, InventoryCatalogRecordKind.PackagingRevision, position.packagingRevisionId);
  }
  /** Embedded historical assertions carry the same exact dependencies as ordinary events. */
  const pending = [...events];
  for (const current of pending) {
    // Evidence package references precede physical keys in the existing first-seen dependency order.
    for (const effect of current.stockEffects) {
      if (effect.evidence?.packagingRevisionId !== undefined) addCatalogKey(keys, InventoryCatalogRecordKind.PackagingRevision, effect.evidence.packagingRevisionId);
    }
    for (const effect of current.stockEffects) addPositionKeys(effect.position);
    for (const movement of current.unwitnessedStockMovements ?? []) {
      addPositionKeys(movement.from);
      if (movement.to !== undefined) addPositionKeys(movement.to);
    }
    for (const transfer of current.positiveLayerProvenanceTransfers ?? []) {
      addPositionKeys(transfer.from);
      addPositionKeys(transfer.to);
    }
    for (const row of current.historicalImpact?.restatedPositions ?? []) addPositionKeys(row.key);
    for (const override of current.positiveLayerProvenanceOverrides ?? []) addPositionKeys(override.position);
    for (const lot of current.lotDefinitions ?? []) addCatalogKey(keys, InventoryCatalogRecordKind.ActiveItem, lot.itemId);
    for (const node of current.placementNodeDefinitions ?? []) {
      if (node.embodiedBy !== undefined) addCatalogKey(keys, InventoryCatalogRecordKind.ActiveItem, node.embodiedBy.itemId);
    }
    if (current.revisionTransition !== undefined) {
      addCatalogKey(keys, InventoryCatalogRecordKind.ItemRevision, current.revisionTransition.fromRevisionId);
      addCatalogKey(keys, InventoryCatalogRecordKind.ItemRevision, current.revisionTransition.toRevisionId);
    }
    for (const deficit of current.historicalImpact?.deficits ?? []) {
      addCatalogKey(keys, InventoryCatalogRecordKind.ItemRevision, deficit.itemRevisionId);
    }
    if (current.correctionReplacement != null) pending.push(current.correctionReplacement);
    for (const assertion of current.historicalRepair?.assertions ?? []) pending.push(assertion.event);
  }
  return [...keys.values()];
}

/** Collect selected item identities and exact Allowed package identities through the shared selector normalizer. */
export function inventoryCatalogKeysForSelector(selector: InventoryStockSelector): readonly InventoryCatalogKey[] {
  const normalized = normalizeInventoryStockSelector(selector);
  const keys = new Map<string, InventoryCatalogKey>();
  if (normalized.itemId !== undefined) addCatalogKey(keys, InventoryCatalogRecordKind.ActiveItem, normalized.itemId);
  for (const revisionId of normalized.itemRevisionIds ?? []) addCatalogKey(keys, InventoryCatalogRecordKind.ItemRevision, revisionId);
  if (normalized.packagingRevision?.kind === InventoryOptionalIdentityConstraintKind.Allowed) {
    for (const revisionId of normalized.packagingRevision.valueIds ?? []) addCatalogKey(keys, InventoryCatalogRecordKind.PackagingRevision, revisionId);
  }
  return [...keys.values()];
}

/** Retain one exact namespace-aware catalogue requirement once. */
function addCatalogKey(keys: Map<string, InventoryCatalogKey>, kind: InventoryCatalogRecordKind, id: string): void {
  const identity = JSON.stringify([kind, id]);
  if (!keys.has(identity)) keys.set(identity, { kind, id });
}

/** Compare every authority component before accepting reads from one published state. */
export function inventoryPublicationHeadsMatch(first: InventorySegmentedStockHead, second: InventorySegmentedStockHead): boolean {
  return first.worldRevision === second.worldRevision && first.recordSequence === second.recordSequence && first.catalogRoot === second.catalogRoot;
}
