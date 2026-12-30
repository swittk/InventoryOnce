import { extendInventoryCatalog, type InventoryCatalog } from "./catalog.js";
import { commitInventoryEvent, type InventoryEventDraft } from "./events.js";
import { InventoryCatalogRecordKind, InventoryCatalogRevisionConflictError, type InventoryCatalogKey, type InventoryCatalogExtension } from "./keyed-catalog-contract.js";
import { inventoryStockPositionIdentity } from "./model.js";
import { compareInventoryIdentityText } from "./ordering.js";
import type { InventoryDeficitPolicy } from "./projection.js";
import { inventoryStorageSupportsSegmentedReservations, type InventorySegmentedReservationStorageCapability } from "./reservation-storage.js";
import { assertInventoryReservationsFeasible, inventoryReservationCompetitionBookForPositions } from "./reservations.js";
import {
  inventoryRevisionTransitionContextFromWorld,
  inventoryRevisionTransitionSelector,
  planInventoryRevisionTransitionInContext,
  type InventoryRevisionTransitionContext,
  type InventoryRevisionTransitionPlan,
  type InventoryRevisionTransitionRequest,
} from "./revision-transitions.js";
import { inventoryCatalogForCapturedWorld, inventoryPublicationHeadsMatch, prepareInventoryScopedCatalog, type InventoryScopedCatalogContext } from "./scoped-catalog-context.js";
import { applyInventoryReservationStockEvent, readInventoryReservationDependencies } from "./scoped-reservations.js";
import { inventoryStorageSupportsSegmentedMetadata, type InventorySegmentedMetadataStorageCapability } from "./segmented-metadata.js";
import {
  type InventoryDurableStorage,
  type InventorySegmentedStockPlanningCapability,
} from "./storage.js";

/** Existing native stock, catalogue and current lifecycle-dependency capabilities used by a transition. */
export type InventoryScopedRevisionTransitionStorage = InventoryDurableStorage &
  InventorySegmentedStockPlanningCapability & InventorySegmentedMetadataStorageCapability & InventorySegmentedReservationStorageCapability;

/** Select the complete native protocol before any transition dependency reads. */
export function inventoryStorageSupportsScopedRevisionTransitions(
  storage: InventoryDurableStorage,
): storage is InventoryScopedRevisionTransitionStorage {
  return inventoryStorageSupportsSegmentedReservations(storage) && inventoryStorageSupportsSegmentedMetadata(storage);
}

/** Exact immutable definitions and current target pointer used by both preview and recording. */
export function inventoryRevisionTransitionCatalogKeys(
  request: InventoryRevisionTransitionRequest,
): readonly InventoryCatalogKey[] {
  return [
    { kind: InventoryCatalogRecordKind.ItemRevision, id: request.fromRevisionId },
    { kind: InventoryCatalogRecordKind.ItemRevision, id: request.toRevisionId },
    { kind: InventoryCatalogRecordKind.ActiveItem, id: request.itemId },
  ];
}

/** Selected physical rows and revision-wide current lifecycle rows captured within an existing fence. */
export interface ReadInventoryScopedRevisionTransitionContextInput {
  /** Native reader whose stock and lifecycle indexes share the accepted publication revision. */
  readonly storage: InventoryScopedRevisionTransitionStorage;
  /** Captured catalogue owner supplied by the surrounding preview or mutation attempt. */
  readonly catalogContext: InventoryScopedCatalogContext;
  /** Authored source revision and optional narrower physical selector. */
  readonly request: InventoryRevisionTransitionRequest;
}

/** Supply complete selected facts to the existing transition owner without constructing a world. */
export async function readInventoryScopedRevisionTransitionContext({
  storage, catalogContext, request,
}: ReadInventoryScopedRevisionTransitionContextInput): Promise<InventoryRevisionTransitionContext> {
  const selector = inventoryRevisionTransitionSelector(request);
  const [pool, dependencies] = await Promise.all([
    storage.readSegmentedStockPool({
      selector, itemRevisionId: request.fromRevisionId, physicalOnly: true,
      // Physical-only reads do not inspect a reservation occurrence cut.
      reservationAtEpochMs: 0,
    }),
    storage.readSegmentedRevisionDependencies(request.fromRevisionId),
  ]);
  /** Match the canonical exact-position order independently of an adapter's posting order. */
  const positions = pool.positions.map(
    /** Keep the complete signed measurement vector owned by each selected stock row. */
    (row) => row.position,
  );
  positions.sort(
    /** A reviewed plan freezes exact row order as well as exact measurement semantics. */
    (left, right) => compareInventoryIdentityText(inventoryStockPositionIdentity(left.key), inventoryStockPositionIdentity(right.key)),
  );
  return { catalog: catalogContext.catalog, worldRevision: catalogContext.head.worldRevision, positions, ...dependencies };
}

/** Native claim protection over all source and credited identities of the reviewed transition. */
export interface AssertInventoryScopedRevisionTransitionClaimsInput {
  /** Existing indexed stock, claim and metadata readers at the surrounding publication fence. */
  readonly storage: InventoryScopedRevisionTransitionStorage;
  /** Same extensible catalogue owner used to build and validate the reviewed event. */
  readonly catalogContext: InventoryScopedCatalogContext;
  /** Exact normalized transition event built by the existing command owner. */
  readonly event: InventoryEventDraft;
  /** Durable lifecycle authority, which may precede a retained terminal claim occurrence. */
  readonly recordedAtEpochMs: number;
  /** Existing physical signed-stock admission policy. */
  readonly deficitPolicy: InventoryDeficitPolicy;
}

/** Protect the complete affected pre-event claim component using the existing stock and feasibility owners. */
export async function assertInventoryScopedRevisionTransitionClaims({
  storage, catalogContext, event, recordedAtEpochMs, deficitPolicy,
}: AssertInventoryScopedRevisionTransitionClaimsInput): Promise<void> {
  const positions = event.stockEffects.map(
    /** Both removed source keys and credited target keys seed the protected component. */
    (effect) => effect.position,
  );
  const dependencies = await readInventoryReservationDependencies({
    storage, context: catalogContext, state: {}, needsStock: true, initialPositions: positions,
    atEpochMs: recordedAtEpochMs, recordedAtEpochMs,
  });
  const committed = commitInventoryEvent(event, recordedAtEpochMs, catalogContext.head.recordSequence + 1);
  const afterStock = applyInventoryReservationStockEvent({
    rows: dependencies.rows, stock: dependencies.stock, event: committed,
    expectedRevision: catalogContext.head.worldRevision, nextRevision: catalogContext.head.worldRevision + 1,
    deficitPolicy,
  });
  // Preserve pre-event source edges and newly funded targets from the actual result stock.
  const book = inventoryReservationCompetitionBookForPositions({
    catalog: catalogContext.catalog, projection: dependencies.stock, book: dependencies.book,
    atEpochMs: recordedAtEpochMs, positions,
    /** Newly introduced target rows retain their active claim competition. */
    resultingProjection: afterStock,
  });
  assertInventoryReservationsFeasible({
    catalog: catalogContext.catalog, projection: afterStock, book, atEpochMs: recordedAtEpochMs,
  });
}

/** Read-only public preview request with optional deliberate genesis catalogue configuration. */
export interface ReadInventoryScopedRevisionTransitionPlanInput {
  /** Durable adapter; canonical adapters supply one coherent world for the same planner. */
  readonly storage: InventoryDurableStorage;
  /** Complete definitions only for an intentionally configured revision-zero bootstrap. */
  readonly configuredCatalog?: InventoryCatalog;
  /** Proposed definitions visible only to this preview. */
  readonly proposedExtension?: InventoryCatalogExtension;
  /** Exact item revisions, equivalence and physical scope chosen by the caller. */
  readonly request: InventoryRevisionTransitionRequest;
}

/** Reuse the shared transition planner over one canonical world or one accepted native head. */
export async function readInventoryScopedRevisionTransitionPlan(
  input: ReadInventoryScopedRevisionTransitionPlanInput,
): Promise<InventoryRevisionTransitionPlan> {
  const { storage, request } = input;
  if (!inventoryStorageSupportsScopedRevisionTransitions(storage)) {
    // The shared bootstrap owner chooses definitions from this same captured canonical world.
    const world = await storage.readWorld();
    const current = inventoryCatalogForCapturedWorld(world, input.configuredCatalog);
    const catalog = input.proposedExtension ? extendInventoryCatalog({ ...input.proposedExtension, catalog: current }) : current;
    return planInventoryRevisionTransitionInContext({
      request, context: inventoryRevisionTransitionContextFromWorld(world, request, catalog),
    });
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const catalogContext = await prepareInventoryScopedCatalog({
      storage,
      ...(input.configuredCatalog === undefined ? {} : { configuredCatalog: input.configuredCatalog }),
      keys: inventoryRevisionTransitionCatalogKeys(request),
      ...(input.proposedExtension && { proposedExtension: input.proposedExtension }),
    });
    try {
      const context = await readInventoryScopedRevisionTransitionContext({ storage, catalogContext, request });
      const plan = planInventoryRevisionTransitionInContext({ context, request });
      if (!inventoryPublicationHeadsMatch(catalogContext.head, await storage.readSegmentedStockHead())) continue;
      return plan;
    } catch (error) {
      if (error instanceof InventoryCatalogRevisionConflictError) continue;
      try {
        if (!inventoryPublicationHeadsMatch(catalogContext.head, await storage.readSegmentedStockHead())) continue;
      } catch {
        // A failed diagnostic read cannot establish a conflict or replace the dependency failure.
        throw error;
      }
      throw error;
    }
  }
  throw new Error("Inventory revision-transition preview could not capture one published revision after 8 attempts.");
}
