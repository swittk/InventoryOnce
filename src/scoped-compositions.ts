import type { InventoryOperationRead } from "./storage.js";
import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import { inventoryCatalogBootstrapIsAvailable, prepareInventoryScopedCatalog, inventoryStorageSupportsKeyedCatalog, type InventoryKeyedCatalogStorageCapability } from "./scoped-catalog-context.js";
import { InventoryCatalogRecordKind, InventoryCatalogRevisionConflictError, type InventoryCatalogKey } from "./keyed-catalog-contract.js";
import { InventoryCompositionOutputLotPolicy, inventoryCatalogFromSnapshot, type InventoryCatalog, type InventoryCatalogSnapshot } from "./catalog.js";
import { createInventoryCompositionOpenEvent, type CreateInventoryCompositionOpenEventInput } from "./composition.js";
import type { InventoryEventDraft } from "./events.js";
import { inventoryLotIdentity, type ItemId, type LotId } from "./model.js";
import type { InventoryProjectedLotDefinition } from "./projection.js";
import { createInventorySparseRecord, setInventorySparseRecordValue } from "./sparse-record.js";
import type { InventorySegmentedResult, InventorySegmentedStockEventCommitCapability } from "./segmented-state.js";
import type { InventoryDurableStorage } from "./storage.js";

/** Exact item-scoped lot identity required by a composition's immutable output policy. */
export interface ReadInventorySegmentedLotDefinitionInput {
  /** Stable item owning the lot namespace. */
  readonly itemId: ItemId;
  /** Exact lot whose currently published metadata is required. */
  readonly lotId: LotId;
}

/** Exact published definitions and source-lot facts required by side-effect-free composition planning. */
interface InventorySegmentedCompositionReadCapability extends InventoryKeyedCatalogStorageCapability {
  /** Read the current lot assertion; absence does not restore a previously removed assertion. */
  readSegmentedLotDefinition(input: ReadInventorySegmentedLotDefinitionInput): InventorySegmentedResult<InventoryProjectedLotDefinition | undefined>;
}

/** Existing stock publisher with the exact read dependencies needed to prepare its composition draft. */
export interface InventorySegmentedCompositionStorageCapability
  extends InventorySegmentedStockEventCommitCapability, InventorySegmentedCompositionReadCapability {}

/** A side-effect-free composition draft and the publication fence that supplied its derived facts. */
export interface InventoryCompositionOpenPreview {
  /** Core-built draft preserving exact source/output revisions, quantities and lot policy. */
  readonly event: InventoryEventDraft;
  /** Published revision accepted by this preview; a costing reader must use the same fence. */
  readonly worldRevision: number;
  /** Last committed event sequence at that revision. */
  readonly recordSequence: number;
}

/** Internal complete planning result retaining the semantic catalogue for native publication. */
export interface PreparedInventoryCompositionOpen extends InventoryCompositionOpenPreview {
  /** Exact immutable catalogue used to build the event. */
  readonly catalog: InventoryCatalogLookup;
  /** Versioned catalogue commitment captured by this plan. */
  readonly catalogRoot: string;
  /** Explicit complete bootstrap, present only before the first publication. */
  readonly initialCatalog?: InventoryCatalogSnapshot;
}

/** Inputs for the shared composition preview and commit planner. */
export interface PrepareInventoryCompositionOpenInput extends InventoryOperationRead {
  /** Durable storage optionally exposing the exact metadata read. */
  readonly storage: InventoryDurableStorage;
  /** Configured catalogue allowed at genesis before any publication. */
  readonly catalog?: InventoryCatalog;
  /** Original public declaration without projection or derived catalogue plumbing. */
  readonly command: Omit<CreateInventoryCompositionOpenEventInput, "catalog" | "projection">;
}

/** Discover the complete scoped composition planning/publication capability. */
export function inventoryStorageSupportsSegmentedComposition(storage: InventoryDurableStorage): storage is InventoryDurableStorage & InventorySegmentedCompositionStorageCapability {
  return inventoryStorageSupportsSegmentedCompositionReads(storage) &&
    typeof Reflect.get(storage, "commitSegmentedStockEvent") === "function";
}

/** Discover only the indexed facts needed by a read-only preview. */
function inventoryStorageSupportsSegmentedCompositionReads(storage: InventoryDurableStorage): storage is InventoryDurableStorage & InventorySegmentedCompositionReadCapability {
  return inventoryStorageSupportsKeyedCatalog(storage) &&
    typeof Reflect.get(storage, "readSegmentedLotDefinition") === "function";
}

/** Build the same composition event from exact source metadata at one accepted publication head. */
export async function prepareInventoryCompositionOpen(input: PrepareInventoryCompositionOpenInput): Promise<PreparedInventoryCompositionOpen> {
  const { storage, command } = input;
  if (!inventoryStorageSupportsSegmentedCompositionReads(storage)) {
    // Canonical adapters supply their real published world; callers never synthesize one.
    const world = await storage.readWorld();
    const catalog = inventoryCatalogBootstrapIsAvailable(world.catalogCommitment, world.projection.lastRecordSequence) && input.catalog !== undefined ? input.catalog : inventoryCatalogFromSnapshot(world.catalog);
    return {
      catalog, catalogRoot: world.catalogCommitment, event: createInventoryCompositionOpenEvent({ ...command, catalog, projection: world.projection }),
      worldRevision: world.revision, recordSequence: world.projection.lastRecordSequence,
    };
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const context = await prepareInventoryScopedCatalog({
      ...(attempt === 0 && input.snapshot && { snapshot: input.snapshot }),
      storage, ...(input.catalog === undefined ? {} : { configuredCatalog: input.catalog }),
      keys: [
        { kind: InventoryCatalogRecordKind.PackagingRevision, id: command.from.packagingRevisionId },
        { kind: InventoryCatalogRecordKind.SourceComposition, id: command.from.packagingRevisionId },
      ],
    });
    const { head } = context;
    try {
      /** Output lot assertions also validate their owning item's published tracking definition. */
      let catalog = context.catalog;
      const composition = catalog.compositionForSourcePackagingRevision(command.from.packagingRevisionId);
      if (context.initialCatalog === undefined) {
        /** Only output item pointers remain outside the already captured source dependency closure. */
        const keys: InventoryCatalogKey[] = [];
        for (const output of composition.outputs) {
          keys.push({ kind: InventoryCatalogRecordKind.ActiveItem, id: catalog.itemRevision(output.itemRevisionId).itemId });
        }
        catalog = await context.catalogForKeys(keys);
      }
      /** Only inheriting output policies consume the exact source lot's metadata. */
      const inheritsSourceLot = composition.outputs.some(
        /** Explicit or lot-free outputs cannot depend on the source lot assertion. */
        (output) => output.lotPolicy === InventoryCompositionOutputLotPolicy.InheritSource ||
          output.lotPolicy === InventoryCompositionOutputLotPolicy.InheritSourceWhenPresent,
      );
      /** The builder consumes only its required source lot, without a stock/history projection. */
      const lots = createInventorySparseRecord<InventoryProjectedLotDefinition>();
      if (command.from.lotId !== undefined && inheritsSourceLot) {
        const lot = await storage.readSegmentedLotDefinition({ itemId: command.from.itemId, lotId: command.from.lotId });
        if (lot !== undefined) setInventorySparseRecordValue(lots, inventoryLotIdentity(command.from.itemId, command.from.lotId), lot);
      }
      const event = createInventoryCompositionOpenEvent({ ...command, catalog, projection: { lots } });
      const after = await storage.readSegmentedStockHead();
      if (after.worldRevision !== head.worldRevision || after.recordSequence !== head.recordSequence) continue;
      return { catalog, event, catalogRoot: head.catalogRoot, worldRevision: head.worldRevision, recordSequence: head.recordSequence,
        ...(context.initialCatalog === undefined ? {} : { initialCatalog: context.initialCatalog }) };
    } catch (error) {
      if (error instanceof InventoryCatalogRevisionConflictError) continue;
      try {
        if ((await storage.readSegmentedStockHead()).worldRevision !== head.worldRevision) continue;
      } catch {
        // A failed diagnostic probe cannot establish a revision conflict or replace the original read error.
      }
      throw error;
    }
  }
  throw new Error("Inventory composition preview could not read one published revision after 8 attempts.");
}
