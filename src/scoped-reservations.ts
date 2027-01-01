import type { InventoryOperationRead } from "./storage.js";
import type { InventoryCommittedEvent } from "./events.js";
import { inventoryPlacementAncestry } from "./placement.js";
import { inventoryAvailabilityReservationsByRevision, inventoryAvailabilityRevisionIds, summarizeInventoryAvailabilityRevisionFromPool, summarizeInventoryAvailability, type InventoryAvailabilitySummary } from "./availability.js";
import { inventoryNarrowAvailabilityRevisions } from "./scoped-availability.js";
import { inventoryScopedStockMatches, inventoryStockRowsByRevision } from "./stock-scope.js";
import type { InventoryCatalog } from "./catalog.js";
import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import { InventoryCatalogRecordKind, InventoryCatalogRevisionConflictError, type InventoryCatalogKey } from "./keyed-catalog-contract.js";
import { inventoryCatalogForCapturedWorld, inventoryPublicationHeadsMatch, prepareInventoryScopedCatalog, inventoryCatalogKeysForSelector, inventoryCatalogKeysForStockLines, type InventoryScopedCatalogContext } from "./scoped-catalog-context.js";
import { commitInventoryOperation, replayInventoryOperation, resumeInventoryDurableOperation, assertReservationConsumptionMatchesIssue, inventoryReservationConsumptionDoesNotIncreaseShortage, type InventoryClock } from "./coordinator.js";
import { assertInventoryEpochMilliseconds, commitInventoryEvent, type InventoryEventDraft } from "./events.js";
import { createInventoryReservationBookDelta } from "./integrity.js";
import { inventoryStockPositionIdentity, type InventoryStockPosition, type InventoryStockPositionKey } from "./model.js";
import { inventoryMeasurementAt } from "./measurements.js";
import { compareInventoryIdentityText } from "./ordering.js";
import { InventoryDeficitPolicy } from "./projection.js";
import { inventoryRecordedDeficitPoolSelector } from "./deficits.js";
import { inventoryLotAndPlacementUseBy } from "./usability.js";
import { InventoryOptionalIdentityConstraintKind, normalizeInventoryStockSelector, inventoryStockSelectorIdentity, type InventoryStockSelector } from "./selectors.js";
import { createInventorySparseRecord, inventorySparseRecordValue, setInventorySparseRecordValue } from "./sparse-record.js";
import { inventoryReservationStockContext, createInventoryReservationStockContext, type InventoryReservationStockContext } from "./reservation-stock.js";
import { emptyInventoryReservationBook, inspectInventoryReservationFeasibility, type InventoryReservationFeasibilityReport, assertInventoryReservationsFeasible, assertInventoryAffectedReservationsFeasible, InventoryReservationOperationKind, type InventoryReservation, type InventoryReservationBook, type InventoryReservationBookResult, type InventoryReservationOperation } from "./reservations.js";
import { inventoryStorageSupportsSegmentedReservations, type InventorySegmentedReservationStorageCapability, type InventorySegmentedReservationState, type CommitInventoryReservationOperationResult, type InventoryReservationPositionQuery } from "./reservation-storage.js";
import { inventoryStorageSupportsSegmentedMetadata, type InventorySegmentedMetadataStorageCapability } from "./segmented-metadata.js";
import { createInMemoryInventorySegmentedPositionStore } from "./segmented-state.js";
import type { InventoryScopedStockPosition } from "./stock-scope.js";
import { planInventoryReservationBinding, planInventoryReservationBindingInPool, resolveAllocationItemAndSelector, type PlanInventoryAllocationInput, type InventoryPolicyAllocationPlan } from "./picking.js";
import { InventoryApplyingOperationConflictError, type InventoryDurableOperation, type InventoryDurableStorage } from "./storage.js";
import type { InventoryWorldState } from "./world.js";

/** One ordinary reservation planner's exact stock and lifecycle authority. */
export interface InventoryReservationOperationPlanningContext {
  /** Retained definitions of selected claims, positions and requested forms. */
  readonly catalog: InventoryCatalogLookup;
  /** Complete physical competition component, with real ancestry and expiry. */
  readonly stock: InventoryReservationStockContext;
  /** Current selected claims and lifecycle facts needed at the requested authority cuts. */
  readonly book: InventoryReservationBook;
  /** Durable record time chosen after the opening publication fence. */
  readonly recordedAtEpochMs: number;
  /** Globally monotonic causal order from the accepted shared publication revision. */
  readonly lifecycleSequence: number;
  /** Existing FIFO/FEFO binding owner on this captured stock and both claim cuts. */
  readonly binding: (input: Omit<PlanInventoryAllocationInput, "world" | "catalog">) => InventoryPolicyAllocationPlan;
}

/** Logical claim transition and its optional exact consumption issue. */
export interface InventoryReservationOperationPlan {
  /** Shared reservation reducer result retaining the immutable lifecycle operation. */
  readonly reservationResult: InventoryReservationBookResult;
  /** Physical Issue coupled atomically with Consume. */
  readonly event?: InventoryEventDraft;
}

/** Ordinary reservation coordination using complete selected dependency components. */
export interface CommitInventoryReservationOperationInput {
  /** Durable adapter supplying the current indexed or canonical protocol. */
  readonly storage: InventoryDurableStorage;
  /** Complete definitions only when deliberately configuring canonical genesis. */
  readonly catalog?: InventoryCatalog;
  /** Stable claim identity, independent of operation retries. */
  readonly reservationId: string;
  /** Stable public operation identity. */
  readonly operationId: string;
  /** Frozen original public intent. */
  readonly intentFingerprint: string;
  /** Lifecycle occurrence cut, used alongside publication time. */
  readonly atEpochMs: number;
  /** New or refined selector; existing claim scope still supplies its competition dependencies. */
  readonly selector?: InventoryStockSelector;
  /** Exact immutable item revision for a new claim. */
  readonly itemRevisionId?: string;
  /** False for Release and Expire, which need no physical feasibility calculation. */
  readonly needsStock?: boolean;
  /** Policy reallocation also needs every candidate in the retained declared scope, beyond its old binding. */
  readonly needsBindingPool?: boolean;
  /** Exact replacement bindings whose stock and competitors may lie outside the retained old allocation. */
  readonly allocationPositions?: readonly InventoryStockPositionKey[];
  /** Durable record clock. */
  readonly clock: InventoryClock;
  /** Existing physical signed-stock policy for exact consumption. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Shared logical planner independent of world materialization. */
  readonly plan: (context: InventoryReservationOperationPlanningContext) => InventoryReservationOperationPlan | Promise<InventoryReservationOperationPlan>;
}

/** Native readers required to capture real stock, claim and metadata dependencies. */
export type InventoryReservationDependencyStorage = InventoryDurableStorage & InventorySegmentedReservationStorageCapability & InventorySegmentedMetadataStorageCapability;

/** A coherent complete selected claim component and its exact physical evidence. */
export interface InventoryReservationDependencies {
  /** Current selected rows and retained lifecycle evidence for reducers and current publication. */
  readonly book: InventoryReservationBook;
  /** Read authoritative active selected claims at one of the two captured lifecycle cuts. */
  readonly reservationsAt: (atEpochMs: number) => readonly InventoryReservation[];
  /** Exact signed rows used by both feasibility and policy binding. */
  readonly rows: readonly InventoryScopedStockPosition[];
  /** Shared stock context indexing the captured dependency component. */
  readonly stock: InventoryReservationStockContext;
}

/** Commit ordinary claim changes with exact replay before mutable reads and one shared publication fence. */
export async function commitInventoryReservationOperation(input: CommitInventoryReservationOperationInput): Promise<CommitInventoryReservationOperationResult> {
  const { storage, operationId, reservationId, intentFingerprint } = input;
  if (inventoryStorageSupportsSegmentedReservations(storage) && inventoryStorageSupportsSegmentedMetadata(storage)) {
    /** Retained replay repairs the same plan and returns the current claim row. */
    const replay = async (retained: InventoryDurableOperation | undefined): Promise<CommitInventoryReservationOperationResult | undefined> => {
      if (retained === undefined) return undefined;
      if (retained.intentFingerprint !== intentFingerprint) throw new Error("Inventory operationId was retried with changed intent.");
      const { receipt, event } = await replayInventoryOperation(storage, retained);
      const state = await storage.readSegmentedReservationState({ reservationId, operationId });
      if (state.reservation === undefined) throw new Error("Inventory reservation receipt references missing reservation.");
      return { receipt, reservation: state.reservation, ...(event === undefined ? {} : { event }), replayed: true };
    };
    let attempt = 0;
    for (; attempt < 8; attempt += 1) {
      const capture: InventoryOperationRead = {};
      const retained = await replay(await storage.readOperation(operationId, capture));
      if (retained !== undefined) return retained;
      const head = await (capture.snapshot ?? storage).readSegmentedStockHead();
      /** Storage failures after plan publication stay visible for explicit repair. */
      let publicationAttempted = false;
      try {
        const state = await storage.readSegmentedReservationState({ ...capture, reservationId, operationId });
        const keys: InventoryCatalogKey[] = [];
        if (input.itemRevisionId !== undefined) keys.push({ kind: InventoryCatalogRecordKind.ItemRevision, id: input.itemRevisionId });
        if (state.reservation !== undefined) keys.push({ kind: InventoryCatalogRecordKind.ItemRevision, id: state.reservation.itemRevisionId });
        const context = await prepareInventoryScopedCatalog({ ...capture, storage, keys,
          ...(input.catalog === undefined ? {} : { configuredCatalog: input.catalog }) });
        if (!inventoryPublicationHeadsMatch(head, context.head)) continue;
        const recordedAtEpochMs = input.clock.nowEpochMs();
        assertInventoryEpochMilliseconds(recordedAtEpochMs, "inventory durable record time");
        const dependencies = await readInventoryReservationDependencies({
          ...capture, storage, context, state, atEpochMs: input.atEpochMs, recordedAtEpochMs,
          ...(input.selector === undefined ? {} : { selector: input.selector }),
          ...(input.itemRevisionId === undefined ? {} : { itemRevisionId: input.itemRevisionId }),
          needsStock: input.needsStock !== false,
          ...(input.allocationPositions === undefined ? {} : { initialPositions: input.allocationPositions }),
          ...(input.needsBindingPool === true && state.reservation !== undefined ? {
            additionalScopes: [{ selector: state.reservation.selector, itemRevisionId: state.reservation.itemRevisionId }],
          } : {}),
        });
        const { stock, book, rows } = dependencies;
        // Occurrence reducers retain every relevant operation from the same two-cut frontier.
        // Publication checks below use exact rows because hydration may contain later wall-clock facts.
        const logical = await input.plan({
          catalog: context.catalog, stock, book, recordedAtEpochMs, lifecycleSequence: head.worldRevision + 1,
          /** Bind through the same policy owner using complete selected claims at both cuts. */
          binding: (request) => {
            const publicationTime = request.reservationAtEpochMs ?? request.atEpochMs;
            return planInventoryReservationBindingInPool({ ...request, catalog: context.catalog,
              selection: resolveAllocationItemAndSelector(context.catalog, request.selector, request.amount, request.itemRevisionId),
              pool: { positions: rows, reservations: dependencies.reservationsAt(publicationTime),
                ...(request.atEpochMs >= publicationTime ? {} : {
                  stockAtPublicationEpochMs: publicationTime,
                  reservationsAtOccurrence: dependencies.reservationsAt(request.atEpochMs),
                }),
              },
            });
          },
        });
        const delta = createInventoryReservationBookDelta(book, logical.reservationResult.book, operationId, reservationId, stock.placement);
        if (delta === undefined) throw new Error("A reservation lifecycle operation must retain its reservation delta.");
        const closes = delta.operation.kind === InventoryReservationOperationKind.Release || delta.operation.kind === InventoryReservationOperationKind.Expire;
        /** The lifecycle union retains replay metadata; feasibility requires authoritative rows at this exact cut. */
        const publicationClaims = closes ? undefined : dependencies.reservationsAt(recordedAtEpochMs);
        const beforePublication = publicationClaims === undefined ? book
          : reservationBookFromCapturedRows(publicationClaims, state.reservation);
        const afterPublication = publicationClaims === undefined ? logical.reservationResult.book
          : reservationBookFromCapturedRows(publicationClaims, delta.reservation);
        /** Captured stock after a coupled Issue; unchanged for claim-only operations. */
        let afterStock = stock;
        /** Exact consumption can skip feasibility only when it cannot increase shortage. */
        let consumedWithoutMoreShortage = false;
        if (logical.event !== undefined) {
          const event = commitInventoryEvent(logical.event, recordedAtEpochMs, head.recordSequence + 1);
          assertReservationConsumptionMatchesIssue({ catalog: context.catalog, baseBook: book, reservationDelta: delta, committedEvent: event, operationId });
          afterStock = applyInventoryReservationStockEvent({ rows, stock, event, expectedRevision: head.worldRevision, nextRevision: head.worldRevision + 1, deficitPolicy: input.deficitPolicy });
          consumedWithoutMoreShortage = inventoryReservationConsumptionDoesNotIncreaseShortage({
            catalog: context.catalog, baseProjection: stock, baseReservations: beforePublication,
            projection: afterStock, reservations: afterPublication, recordedAtEpochMs, consumedReservationId: reservationId,
          });
        }
        if (!closes && !consumedWithoutMoreShortage) {
          if (logical.event !== undefined) {
            // Depletion can disconnect the after-state graph; this book retains the complete pre-event component.
            assertInventoryReservationsFeasible({ catalog: context.catalog, projection: afterStock, book: afterPublication, atEpochMs: recordedAtEpochMs });
          } else assertInventoryAffectedReservationsFeasible({
            catalog: context.catalog, projection: afterStock, book: afterPublication, atEpochMs: recordedAtEpochMs, reservationId,
            ...(state.reservation === undefined ? {} : { previousReservation: state.reservation }),
          });
        }
        if (!capture.snapshot && !inventoryPublicationHeadsMatch(head, await storage.readSegmentedStockHead())) continue;
        publicationAttempted = true;
        const committed = await storage.commitSegmentedReservationOperation({
          ...capture,
          operationId, intentFingerprint, recordedAtEpochMs, expectedWorldRevision: head.worldRevision,
          expectedRecordSequence: head.recordSequence, catalogRoot: head.catalogRoot,
          ...(context.initialCatalog === undefined ? {} : { initialCatalog: context.initialCatalog }),
          deficitPolicy: input.deficitPolicy, reservationDelta: delta,
          ...(logical.event === undefined ? {} : { event: logical.event }),
        });
        if (committed !== undefined) return committed;
        if (!inventoryPublicationHeadsMatch(head, await storage.readSegmentedStockHead())) continue;
        break;
      } catch (error) {
        if (publicationAttempted && !(error instanceof InventoryApplyingOperationConflictError) && !(error instanceof InventoryCatalogRevisionConflictError)) throw error;
        /** A failed lookup cannot replace the original failure; retained intent and repair remain authoritative. */
        let concurrent: InventoryDurableOperation | undefined;
        try {
          concurrent = await storage.readOperation(operationId);
        } catch {
          throw error;
        }
        const retained = await replay(concurrent);
        if (retained !== undefined) return retained;
        if (error instanceof InventoryApplyingOperationConflictError) { await resumeInventoryDurableOperation(storage, error.applyingOperationId); continue; }
        if (error instanceof InventoryCatalogRevisionConflictError) continue;
        try {
          if (!inventoryPublicationHeadsMatch(head, await storage.readSegmentedStockHead())) continue;
        } catch {
          // A failed diagnostic read cannot establish a conflict or replace the planning failure.
          throw error;
        }
        throw error;
      }
    }
    if (attempt === 8) {
      const concurrent = await replay(await storage.readOperation(operationId));
      if (concurrent !== undefined) return concurrent;
      throw new Error("Inventory reservation '" + operationId + "' could not freeze a current revision after 8 attempts.");
    }
  }
  /** Explicit canonical adapters retain their real complete world and the same semantic owners. */
  const catalogForWorld = (world: InventoryWorldState): InventoryCatalog => inventoryCatalogForCapturedWorld(world, input.catalog);
  const result = await commitInventoryOperation({
    catalog: catalogForWorld, storage, operationId, intentFingerprint, clock: input.clock, deficitPolicy: input.deficitPolicy,
    /** Plan against this attempt's accepted world and record time. */
    plan: ({ world, recordedAtEpochMs }) => canonicalReservationPlan(input, world, recordedAtEpochMs, catalogForWorld(world)),
  });
  const reservation = inventorySparseRecordValue(result.world.reservations.reservations, reservationId);
  if (reservation === undefined) throw new Error("Inventory reservation receipt references missing reservation.");
  return { receipt: result.receipt, reservation, ...(result.event === undefined ? {} : { event: result.event }), replayed: result.replayed };
}

/** Build a feasibility-only book from one authoritative cut and overlay the target's validated before/after row. */
function reservationBookFromCapturedRows(
  reservations: readonly InventoryReservation[],
  target: InventoryReservation | undefined
): InventoryReservationBook {
  /** No partial lifecycle history is attached to a book already resolved at its checked time. */
  const book = emptyInventoryReservationBook();
  for (const reservation of reservations) {
    setInventorySparseRecordValue(book.reservations, reservation.reservationId, reservation);
  }
  if (target !== undefined) setInventorySparseRecordValue(book.reservations, target.reservationId, target);
  return book;
}

/** Resolve one canonical logical result while retaining the outer claim identity. */
async function canonicalReservationPlan(input: CommitInventoryReservationOperationInput, world: InventoryWorldState, recordedAtEpochMs: number, catalog: InventoryCatalog): Promise<InventoryReservationOperationPlan & {
  /** Outer claim identity retained with this operation result. */
  readonly reservationId: string;
}> {
  const logical = await input.plan({ catalog, stock: inventoryReservationStockContext(world.projection), book: world.reservations,
    recordedAtEpochMs, lifecycleSequence: world.revision + 1,
    /** Resolve binding with the same accepted complete world. */
    binding: (request) => planInventoryReservationBinding({ ...request, catalog, world }),
  });
  return { ...logical, reservationId: input.reservationId };
}

/** Capture the exact claim cuts and complete signed pools used by one dependency closure. */
export interface ReadInventoryReservationDependenciesInput extends InventoryOperationRead {
  /** Native indexed readers sharing one accepted publication fence. */
  readonly storage: InventoryReservationDependencyStorage;
  /** Extensible keyed catalogue context bound to that fence. */
  readonly context: InventoryScopedCatalogContext;
  /** Exact requested current claim and its retained lifecycle evidence. */
  readonly state: InventorySegmentedReservationState;
  /** Physical/lifecycle occurrence authority. */
  readonly atEpochMs: number;
  /** Later claim admission authority. */
  readonly recordedAtEpochMs: number;
  /** New or refined declaration whose named placements need captured ancestry. */
  readonly selector?: InventoryStockSelector;
  /** The new claim's exact retained revision. */
  readonly itemRevisionId?: string;
  /** Whether this action reads physical competition dependencies. */
  readonly needsStock: boolean;
  /** Explicit global reports seed every active operation before following their physical dependencies. */
  readonly activeOperations?: readonly InventoryReservationOperation[];
  /** Complete physical scopes required by a command or report in addition to active claim dependencies. */
  readonly additionalScopes?: readonly InventoryReservationPoolScope[];
  /** Complete physical backing captured while discovering the requested item's retained revisions. */
  readonly discoveredPools?: ReadonlyMap<string, readonly InventoryScopedStockPosition[]>;
  /** Exact pre-event resources whose competing claims remain relevant after physical depletion. */
  readonly initialPositions?: readonly InventoryStockPositionKey[];
  /** Current or prospective paths of physical resources whose affected claims must be captured together. */
  readonly initialQueries?: readonly InventoryReservationPositionQuery[];
}

/** One complete signed pool selector waiting to be read once. */
export interface InventoryReservationPoolScope {
  /** Exact retained revision whose signed stock is needed. */
  readonly itemRevisionId: string;
  /** Spatial/whereabouts scope with lot, package and ownership restrictions removed. */
  readonly selector: InventoryStockSelector;
}

/** Follow active claim/stock competition to closure without making a partial world. */
export async function readInventoryReservationDependencies(input: ReadInventoryReservationDependenciesInput): Promise<InventoryReservationDependencies> {
  const { storage } = input;
  const book = emptyInventoryReservationBook();
  /** Empty selected evidence at either cut remains authoritative even when another cut finds a claim. */
  const cuts = input.atEpochMs === input.recordedAtEpochMs ? [input.atEpochMs] : [input.atEpochMs, input.recordedAtEpochMs];
  /** Lifecycle sequences are compared only within one authoritative selected cut. */
  const operationsByCut = new Map<number, Map<string, InventoryReservationOperation>>();
  for (const cut of cuts) operationsByCut.set(cut, new Map());
  /** Each exact current row is read once even when many physical dependencies reach it. */
  const currentClaimIds = new Set<string>();
  /** Each immutable active lifecycle scope contributes dependencies once. */
  const expandedOperations = new Set<string>();
  /** One narrow competition scope and the complete signed pool backing it. */
  interface PendingReservationScope extends InventoryReservationPoolScope {
    /** Stable identity shared by declarations with the same physical backing. */
    readonly poolIdentity: string;
    /** Eligible selector to discover, absent when exact positions already seed the frontier. */
    readonly competitionSelector?: InventoryStockSelector;
  }
  /** Distinct competition scopes waiting to inspect their captured backing rows. */
  const scopes: PendingReservationScope[] = [];
  /** Repeated declarations need no second competition traversal. */
  const scopeIdentities = new Set<string>();
  /** Private unsubmitted row queries and optional exact-lot postings for one captured backing pool. */
  interface CapturedReservationPool {
    /** Rows not yet covered by the shared query frontier. */
    readonly rows: Set<InventoryScopedStockPosition>;
    /** Built once when a finite lot selector needs it, then pruned with the same private row set. */
    rowsByLotId?: Map<string, Set<InventoryScopedStockPosition>>;
  }
  /** Equivalent physical pools share their remaining query candidates. */
  const capturedPools = new Map<string, CapturedReservationPool>();
  /** Selected signed stock and policy metadata deduplicated by exact position identity. */
  const rows = new Map<string, InventoryScopedStockPosition>();
  /** Accepted direct-to-root paths, including paths of empty allocated positions. */
  const paths = new Map<string, readonly string[]>();
  /** Effective expiry includes absent allocated stock and therefore cannot come only from pool rows. */
  const expiry = new Map<string, number | undefined>();
  /** Selected exact positions whose competing claims have not yet been queried. */
  const frontier = new Map<string, InventoryReservationPositionQuery>();
  /** Dependencies already submitted to both authority-cut queries. */
  const queried = new Set<string>();
  /** Immutable definition references discovered from retained claim and stock evidence. */
  const catalogKeys = new Map<string, InventoryCatalogKey>();
  /** Shared node use-by reads avoid repeating ancestor metadata across allocations. */
  const nodeUseBy = new Map<string, Promise<number | undefined>>();
  /** Shared lot-only expiry reads retain the item-qualified lot identity. */
  const lotExpiry = new Map<string, Promise<number | undefined>>();
  const reader = input.snapshot ?? storage;
  const placement = input.needsStock ? await reader.readPlacementSegment() : undefined;

  /** Capture one real ancestry, never an invented detached path. */
  async function ancestry(nodeId: string): Promise<readonly string[]> {
    const retained = paths.get(nodeId);
    if (retained !== undefined) return retained;
    const path = placement === undefined ? [] : await placement.ancestry(nodeId);
    paths.set(nodeId, path);
    return path;
  }
  /** Capture declared placement paths even when an empty node contributes no stock row. */
  async function captureSelectorAncestry(selector: InventoryStockSelector): Promise<void> {
    for (const nodeId of selector.withinPlacementNodeIds ?? []) await ancestry(nodeId);
    for (const nodeId of selector.placementNodeIds ?? []) await ancestry(nodeId);
  }
  /** Retain an exact definition key without repeatedly expanding prior catalogue requirements. */
  function addCatalogKey(key: InventoryCatalogKey): void {
    catalogKeys.set(JSON.stringify([key.kind, key.id]), key);
  }
  /** Keep original/prospective ancestry and negative-pool dependencies as distinct query obligations. */
  function queryIdentity(query: InventoryReservationPositionQuery): string {
    return query.deficitPool
      ? JSON.stringify(["pool", query.position.itemRevisionId, query.position.placementNodeId, query.ancestry])
      : JSON.stringify(["position", inventoryStockPositionIdentity(query.position), query.ancestry]);
  }
  /** Add one new physical or negative-pool dependency for batched indexed claim discovery. */
  function addQuery(query: InventoryReservationPositionQuery): void {
    const identity = queryIdentity(query);
    if (!queried.has(identity)) frontier.set(identity, query);
  }
  /** Capture expiry for an empty exact allocation from its actual lot and ancestors. */
  async function capturePosition(position: InventoryStockPositionKey): Promise<void> {
    const identity = inventoryStockPositionIdentity(position);
    const path = position.placementNodeId === undefined ? [] : await ancestry(position.placementNodeId);
    addQuery({ position, ancestry: path });
    for (const key of inventoryCatalogKeysForStockLines([{ position, itemRevisionId: position.itemRevisionId }])) addCatalogKey(key);
    if (expiry.has(identity)) return;
    let placementUseBy: number | undefined;
    for (const nodeId of path) {
      let pending = nodeUseBy.get(nodeId);
      if (pending === undefined) {
        pending = Promise.resolve(input.snapshot?.placementNode ? input.snapshot.placementNode(nodeId) : storage.readSegmentedPlacementNode(nodeId)).then(/** Retain this captured node's own cutoff. */ (node) => node?.definition.useByEpochMs);
        nodeUseBy.set(nodeId, pending);
      }
      const value = await pending;
      if (value !== undefined && (placementUseBy === undefined || value < placementUseBy)) placementUseBy = value;
    }
    let lotExpires: number | undefined;
    if (position.lotId !== undefined) {
      const lotIdentity = JSON.stringify([position.itemId, position.lotId]);
      let pending = lotExpiry.get(lotIdentity);
      if (pending === undefined) {
        pending = Promise.resolve((input.snapshot?.lots
        ? input.snapshot.lots(position.itemId, [position.lotId]).then(/** One item-qualified lot. */ rows => rows[0])
        : storage.readSegmentedLotDefinition({ itemId: position.itemId, lotId: position.lotId }))).then(/** Retain the captured lot-only expiry. */ (lot) => lot?.definition.expiresAtEpochMs);
        lotExpiry.set(lotIdentity, pending);
      }
      lotExpires = await pending;
    }
    expiry.set(identity, inventoryLotAndPlacementUseBy(lotExpires, placementUseBy));
  }
  /** Retain signed backing; only partial claim selections need narrow competition rediscovery. */
  async function addScope(selector: InventoryStockSelector, itemRevisionId: string, discoverPositions = input.activeOperations === undefined): Promise<void> {
    addCatalogKey({ kind: InventoryCatalogRecordKind.ItemRevision, id: itemRevisionId });
    if (!input.needsStock) return;
    const poolSelector = inventoryRecordedDeficitPoolSelector(selector, itemRevisionId);
    const poolIdentity = inventoryStockSelectorIdentity(poolSelector);
    const competitionSelector = discoverPositions
      ? normalizeInventoryStockSelector({ ...selector, itemRevisionIds: [itemRevisionId] })
      : undefined;
    const identity = JSON.stringify([poolIdentity,
      competitionSelector === undefined ? null : inventoryStockSelectorIdentity(competitionSelector)]);
    if (scopeIdentities.has(identity)) return;
    scopeIdentities.add(identity);
    await captureSelectorAncestry(selector);
    scopes.push({ selector: poolSelector, itemRevisionId, poolIdentity,
      ...(competitionSelector === undefined ? {} : { competitionSelector }) });
  }
  /** Exact holds require their full direct signed pool even if their original selector was broad. */
  async function addClaimScope(claim: InventoryReservation): Promise<void> {
    addCatalogKey({ kind: InventoryCatalogRecordKind.ItemRevision, id: claim.itemRevisionId });
    if (!input.needsStock) return;
    if (claim.allocations.length === 0) {
      await addScope(claim.selector, claim.itemRevisionId);
      return;
    }
    for (const allocation of claim.allocations) await addPositionScope(allocation.position);
  }
  /** Keep each selected resource and its complete direct signed-stock backing pool. */
  async function addPositionScope(position: InventoryStockPositionKey): Promise<void> {
    await capturePosition(position);
    await addScope({ itemId: position.itemId, itemRevisionIds: [position.itemRevisionId],
      ...(position.placementNodeId === undefined
        ? { placement: { kind: InventoryOptionalIdentityConstraintKind.Absent },
            whereabouts: position.whereaboutsId === undefined ? { kind: InventoryOptionalIdentityConstraintKind.Absent } : { kind: InventoryOptionalIdentityConstraintKind.Allowed, valueIds: [position.whereaboutsId] },
            ...(position.whereaboutsState === undefined ? {} : { whereaboutsStates: [position.whereaboutsState] }) }
        : { placementNodeIds: [position.placementNodeId] }),
    }, position.itemRevisionId, false);
  }
  /** Preserve current terminal rows and operation evidence before historical reconstruction. */
  function retainState(state: InventorySegmentedReservationState): void {
    if (state.reservation !== undefined) {
      setInventorySparseRecordValue(book.reservations, state.reservation.reservationId, state.reservation);
      currentClaimIds.add(state.reservation.reservationId);
      addCatalogKey({ kind: InventoryCatalogRecordKind.ItemRevision, id: state.reservation.itemRevisionId });
    }
    if (state.currentOperation !== undefined) setInventorySparseRecordValue(book.operations, state.currentOperation.operationId, state.currentOperation);
    if (state.operation !== undefined) setInventorySparseRecordValue(book.operations, state.operation.operationId, state.operation);
  }
  /** Add the latest eligible operation at an authority cut and follow its true scope once. */
  async function retainActiveOperation(operation: InventoryReservationOperation, atEpochMs: number): Promise<void> {
    const selected = operationsByCut.get(atEpochMs);
    if (selected === undefined) throw new Error("Reservation dependency operation is outside the captured lifecycle cuts.");
    const previous = selected.get(operation.reservationId);
    if (previous === undefined || previous.lifecycleSequence < operation.lifecycleSequence) selected.set(operation.reservationId, operation);
    // The union retains recovery metadata only; historical absence belongs to the separate cut maps.
    setInventorySparseRecordValue(book.operations, operation.operationId, operation);
    if (input.activeOperations !== undefined) {
      // An explicit report already owns every active row at its one requested cut.
      setInventorySparseRecordValue(book.reservations, operation.reservationId, operation.reservationAfter);
      currentClaimIds.add(operation.reservationId);
    } else if (!currentClaimIds.has(operation.reservationId)) retainState(await storage.readSegmentedReservationState({ ...(input.snapshot && { snapshot: input.snapshot }), reservationId: operation.reservationId }));
    if (expandedOperations.has(operation.operationId)) return;
    expandedOperations.add(operation.operationId);
    await addClaimScope(operation.reservationAfter);
  }

  /** Select only remaining lot candidates when the normalized competition scope has a finite allowlist. */
  function* candidatePoolRows({ pool, selector }: {
    /** One captured pool's private unsubmitted candidates. */
    readonly pool: CapturedReservationPool;
    /** Full normalized predicate still applied to every returned candidate. */
    readonly selector: InventoryStockSelector;
  }): IterableIterator<InventoryScopedStockPosition> {
    /** Shorthand and explicit Allowed selectors denote the same finite lot set. */
    const lotIds = selector.lotIds ??
      (selector.lot?.kind === InventoryOptionalIdentityConstraintKind.Allowed ? selector.lot.valueIds : undefined);
    if (lotIds === undefined) {
      yield* pool.rows;
      return;
    }
    if (pool.rowsByLotId === undefined) {
      /** Only finite lot scopes pay for these exact postings. */
      const rowsByLotId = new Map<string, Set<InventoryScopedStockPosition>>();
      for (const row of pool.rows) {
        const lotId = row.position.key.lotId;
        if (lotId === undefined) continue;
        let lotRows = rowsByLotId.get(lotId);
        if (lotRows === undefined) {
          lotRows = new Set();
          rowsByLotId.set(lotId, lotRows);
        }
        lotRows.add(row);
      }
      pool.rowsByLotId = rowsByLotId;
    }
    for (const lotId of lotIds) {
      const lotRows = pool.rowsByLotId.get(lotId);
      if (lotRows !== undefined) yield* lotRows;
    }
  }
  /** Consume a query candidate in both private indexes without changing its captured stock row. */
  function discardPoolRow({ pool, row }: {
    /** Complete remaining rows and any already-created lot postings. */
    readonly pool: CapturedReservationPool;
    /** Covered or ineligible row that cannot add another original query. */
    readonly row: InventoryScopedStockPosition;
  }): void {
    pool.rows.delete(row);
    const lotId = row.position.key.lotId;
    if (lotId !== undefined) pool.rowsByLotId?.get(lotId)?.delete(row);
  }

  retainState(input.state);
  if (input.needsStock && input.selector !== undefined) await captureSelectorAncestry(input.selector);
  if (input.needsStock) for (const position of input.initialPositions ?? []) await addPositionScope(position);
  if (input.needsStock) for (const query of input.initialQueries ?? []) {
    await addPositionScope(query.position);
    addQuery(query);
  }
  if (input.state.reservation !== undefined) await addClaimScope(input.state.reservation);
  if (input.selector !== undefined && input.itemRevisionId !== undefined) await addScope(input.selector, input.itemRevisionId);
  for (const scope of input.additionalScopes ?? []) await addScope(scope.selector, scope.itemRevisionId);
  for (const operation of input.activeOperations ?? []) await retainActiveOperation(operation, input.atEpochMs);
  /** Carry progress through the dense append-only scope queue across dependency frontiers. */
  let nextScope = 0;
  while (nextScope < scopes.length || frontier.size > 0) {
    // Reading the next available scope narrows it directly and includes scopes appended during traversal.
    for (let scope = scopes[nextScope]; scope !== undefined; scope = scopes[++nextScope]) {
      // Classify discovered resources using this captured revision's configured reservation axis.
      const catalog = await input.context.catalogForKeys([{ kind: InventoryCatalogRecordKind.ItemRevision, id: scope.itemRevisionId }]);
      const item = catalog.itemRevision(scope.itemRevisionId);
      const axis = catalog.measurementAxis(item, item.reservationAxisId);
      let pool = capturedPools.get(scope.poolIdentity);
      if (pool === undefined) {
        const positions = input.discoveredPools?.get(scope.poolIdentity) ??
          (await reader.readSegmentedStockPool({ selector: scope.selector, itemRevisionId: scope.itemRevisionId,
            reservationAtEpochMs: input.recordedAtEpochMs, physicalOnly: true })).positions;
        pool = {
          /** Candidate ownership is private; the physical rows retain their captured values. */
          rows: new Set(positions),
        };
        capturedPools.set(scope.poolIdentity, pool);
        for (const row of pool.rows) {
          const position = row.position;
          const identity = inventoryStockPositionIdentity(position.key);
          if (rows.has(identity)) continue;
          rows.set(identity, row);
          expiry.set(identity, row.effectiveUseByEpochMs);
          if (position.key.placementNodeId !== undefined) paths.set(position.key.placementNodeId, row.ancestry);
          // Only real debt on the reservation axis couples claims across disjoint lots or packages.
          if (position.key.placementNodeId !== undefined && position.key.transferId === undefined &&
              inventoryMeasurementAt(position.measurements, axis.axisId, axis.unit).amountMinor < 0) {
            addQuery({ position: position.key, ancestry: row.ancestry, deficitPool: true });
          }
          for (const key of inventoryCatalogKeysForStockLines([{ position: position.key, itemRevisionId: position.key.itemRevisionId }])) addCatalogKey(key);
        }
      }
      if (scope.competitionSelector === undefined) continue;
      // Only an unsubmitted original query can add work; a failed residual remains for later scopes.
      for (const row of candidatePoolRows({ pool, selector: scope.competitionSelector })) {
        const position = row.position;
        if (inventoryMeasurementAt(position.measurements, axis.axisId, axis.unit).amountMinor <= 0 ||
            position.key.placementNodeId === undefined || position.key.transferId !== undefined) {
          discardPoolRow({ pool, row });
          continue;
        }
        const query = { position: position.key, ancestry: row.ancestry };
        const identity = queryIdentity(query);
        if (frontier.has(identity) || queried.has(identity)) {
          discardPoolRow({ pool, row });
          continue;
        }
        if (inventoryScopedStockMatches(position.key, scope.competitionSelector, row.ancestry)) {
          addQuery(query);
          // The shared frontier must still submit this exact position and ancestry at every captured cut.
          discardPoolRow({ pool, row });
        }
      }
    }
    if (frontier.size === 0 || input.activeOperations !== undefined) break;
    const positions = [...frontier.values()];
    for (const identity of frontier.keys()) queried.add(identity);
    frontier.clear();
    for (const atEpochMs of cuts) {
      const selected = await storage.querySegmentedReservations({ ...(input.snapshot && { snapshot: input.snapshot }), positions, atEpochMs });
      for (const operation of selected.operations) await retainActiveOperation(operation, atEpochMs);
    }
  }
  await input.context.catalogForKeys([...catalogKeys.values()]);
  const selectedRows = [...rows.values()];
  const stock = createInventoryReservationStockContext({ rows: selectedRows,
    /** Read the accepted direct-to-root path for this selected row. */
    ancestry: (nodeId) => paths.get(nodeId) ?? [],
    /** Read the cutoff captured for this exact position. */
    effectiveUseByEpochMs: (position) => expiry.get(inventoryStockPositionIdentity(position)),
  });
  return { book, rows: selectedRows, stock,
    /** Resolve one captured cut directly; a partial lifecycle union cannot reconstruct another time. */
    reservationsAt: (atEpochMs) => {
      const selected = operationsByCut.get(atEpochMs);
      if (selected === undefined) throw new Error("Reservation dependency read is outside the captured lifecycle cuts.");
      const reservations: InventoryReservation[] = [];
      for (const operation of selected.values()) reservations.push(operation.reservationAfter);
      reservations.sort(/** Match canonical reservation identity ordering. */
        (left, right) => compareInventoryIdentityText(left.reservationId, right.reservationId));
      return reservations;
    },
  };
}

/** Inputs for an explicitly global claim report with selected physical dependencies. */
export interface ReadInventoryScopedReservationFeasibilityInput extends InventoryOperationRead {
  /** Durable indexed or canonical adapter. */
  readonly storage: InventoryDurableStorage;
  /** Complete catalogue only for deliberate canonical genesis. */
  readonly catalog?: InventoryCatalog;
  /** Authority clock sampled after the opening published head. */
  readonly clock: InventoryClock;
  /** Optional exact lifecycle occurrence cut. */
  readonly atEpochMs?: number;
}

/** Report all active claims while reading only stock, definitions and metadata they actually depend on. */
export async function readInventoryScopedReservationFeasibility(input: ReadInventoryScopedReservationFeasibilityInput): Promise<InventoryReservationFeasibilityReport> {
  const { storage, snapshot } = input;
  if (!snapshot && storage.withInventoryReadSnapshot && inventoryStorageSupportsSegmentedReservations(storage) &&
      inventoryStorageSupportsSegmentedMetadata(storage)) return storage.withInventoryReadSnapshot(
    /** Select active operations and their backing pools under a single retry boundary. */
    captured => readInventoryScopedReservationFeasibility({ ...input, snapshot: captured }));
  const capture = snapshot ? { snapshot } : {};
  if (inventoryStorageSupportsSegmentedReservations(storage) && inventoryStorageSupportsSegmentedMetadata(storage)) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const context = await prepareInventoryScopedCatalog({ storage, ...capture, keys: [], ...(input.catalog === undefined ? {} : { configuredCatalog: input.catalog }) });
      const atEpochMs = input.atEpochMs ?? input.clock.nowEpochMs();
      try {
        const active = await storage.querySegmentedReservations({ ...capture, atEpochMs });
        const dependencies = await readInventoryReservationDependencies({ storage, ...capture, context, state: {}, atEpochMs, recordedAtEpochMs: atEpochMs, needsStock: true, activeOperations: active.operations });
        if (!snapshot && !inventoryPublicationHeadsMatch(context.head, await storage.readSegmentedStockHead())) continue;
        return inspectInventoryReservationFeasibility({ catalog: context.catalog, projection: dependencies.stock, book: dependencies.book, atEpochMs });
      } catch (error) {
        if (snapshot) throw error;
        if (error instanceof InventoryCatalogRevisionConflictError) continue;
        try {
          if (!snapshot && !inventoryPublicationHeadsMatch(context.head, await storage.readSegmentedStockHead())) continue;
        } catch {
          // A failed diagnostic read cannot establish a conflict or replace the planning failure.
          throw error;
        }
        throw error;
      }
    }
    throw new Error("Inventory reservation feasibility could not read one current publication fence.");
  }
  const world = await storage.readWorld();
  /** Resolve definitions from this captured world using the shared explicit-genesis rule. */
  const catalog = inventoryCatalogForCapturedWorld(world, input.catalog);
  return inspectInventoryReservationFeasibility({ catalog, projection: world.projection, book: world.reservations, atEpochMs: input.atEpochMs ?? input.clock.nowEpochMs() });
}

/** Item availability includes every active claim on the item, even when its stock has disappeared. */
export interface ReadInventoryItemAvailabilityInput extends ReadInventoryScopedReservationFeasibilityInput {
  /** Selected physical item/scope whose detailed availability is requested. */
  readonly selector: InventoryStockSelector;
}

/** Use the item posting to cover its retained claims and selected stock at one fence. */
export async function readInventoryItemAvailability(input: ReadInventoryItemAvailabilityInput): Promise<{
  /** Exact definitions from the same publication as the rows. */
  readonly catalog: InventoryCatalogLookup;
  /** Physical and claim facts for the requested selector. */
  readonly availability: InventoryAvailabilitySummary;
}> {
  const { storage, snapshot } = input;
  if (!snapshot && storage.withInventoryReadSnapshot) return storage.withInventoryReadSnapshot(
    /** Hold stock, claim and catalogue reads on the same cut. */
    captured => readInventoryItemAvailability({ ...input, snapshot: captured }));

  const selector = normalizeInventoryStockSelector(input.selector);
  if (inventoryStorageSupportsSegmentedReservations(storage) && inventoryStorageSupportsSegmentedMetadata(storage)) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const context = await prepareInventoryScopedCatalog({ storage, ...(snapshot && { snapshot }), keys: inventoryCatalogKeysForSelector(selector), ...(input.catalog === undefined ? {} : { configuredCatalog: input.catalog }) });
      const atEpochMs = input.atEpochMs ?? input.clock.nowEpochMs();
      try {
        // Determine populated revisions and, unless the selector is narrower, capture their complete signed pools in one pass.
        const discoveredPools = new Map<string, InventoryScopedStockPosition[]>();
        const poolSelector = inventoryRecordedDeficitPoolSelector(selector);
        const narrowed = await inventoryNarrowAvailabilityRevisions(snapshot ?? storage, selector, poolSelector);
        const selectedRevisions = narrowed ?? new Set<string>();
        if (narrowed === undefined) {
          const physical = await (snapshot ?? storage).readSegmentedStockPool({
            selector: poolSelector, reservationAtEpochMs: atEpochMs, physicalOnly: true,
          });
          const byRevision = inventoryStockRowsByRevision(physical.positions);
          for (const row of physical.positions) {
            const key = row.position.key;
            if (inventoryScopedStockMatches(key, selector, row.ancestry)) selectedRevisions.add(key.itemRevisionId);
          }
          selectedRevisions.add(context.catalog.activeItem(selector.itemId).revisionId);
          for (const id of selectedRevisions)
            discoveredPools.set(inventoryStockSelectorIdentity(inventoryRecordedDeficitPoolSelector(selector, id)), byRevision.get(id) ?? []);
        }
        const revisionIds = inventoryAvailabilityRevisionIds(context.catalog, selector, selectedRevisions);
        const active = await storage.querySegmentedReservations({ ...(snapshot && { snapshot }), atEpochMs, itemId: selector.itemId });
        const dependencies = await readInventoryReservationDependencies({ storage, ...(snapshot && { snapshot }), context, state: {}, atEpochMs, recordedAtEpochMs: atEpochMs,
          needsStock: true, activeOperations: active.operations,
          discoveredPools,
          additionalScopes: revisionIds.map(/** Complete signed pools requested even when no active claim uses this stock. */ (itemRevisionId) => ({ selector, itemRevisionId })),
        });
        if (!snapshot && !inventoryPublicationHeadsMatch(context.head, await storage.readSegmentedStockHead())) continue;
        const activeReservations = active.operations.map(/** The interval index already selected the latest eligible active row at this cut. */ (operation) => operation.reservationAfter);
        const claimsByRevision = inventoryAvailabilityReservationsByRevision(activeReservations);
        /** Group captured rows once, retaining their order within each requested revision. */
        const rowsByRevision = new Map<string, InventoryScopedStockPosition[]>();
        for (const row of dependencies.rows) {
          const revisionId = row.position.key.itemRevisionId;
          let revisionRows = rowsByRevision.get(revisionId);
          if (revisionRows === undefined) { revisionRows = []; rowsByRevision.set(revisionId, revisionRows); }
          revisionRows.push(row);
        }
        return { catalog: context.catalog, availability: { selector, atEpochMs,
          revisions: revisionIds.map(/** Build this revision's availability from its captured signed pool. */ (revisionId) => {
            const poolSelector = inventoryRecordedDeficitPoolSelector(selector, revisionId);
            const signedRows: InventoryScopedStockPosition[] = [];
            /** Positive and signed rows inside the caller's exact selector for this revision. */
            const positions: InventoryStockPosition[] = [];
            for (const row of rowsByRevision.get(revisionId) ?? []) {
              if (inventoryScopedStockMatches(row.position.key, poolSelector, row.ancestry)) signedRows.push(row);
              if (inventoryScopedStockMatches(row.position.key, selector, row.ancestry)) positions.push(row.position);
            }
            return summarizeInventoryAvailabilityRevisionFromPool({ catalog: context.catalog, stock: dependencies.stock, selector, positions, signedRows, activeReservations: claimsByRevision.get(revisionId) ?? [], revisionId, atEpochMs });
          }),
          reservationFeasibility: inspectInventoryReservationFeasibility({ catalog: context.catalog, projection: dependencies.stock, book: dependencies.book, atEpochMs }),
        } };
      } catch (error) {
        if (snapshot) throw error;
        if (error instanceof InventoryCatalogRevisionConflictError) continue;
        try {
          if (!inventoryPublicationHeadsMatch(context.head, await storage.readSegmentedStockHead())) continue;
        } catch {
          // A failed diagnostic read cannot establish a conflict or replace the planning failure.
          throw error;
        }
        throw error;
      }
    }
    throw new Error("Inventory availability could not read one current publication fence.");
  }
  const world = await storage.readWorld();
  /** Resolve definitions from this captured world using the shared explicit-genesis rule. */
  const catalog = inventoryCatalogForCapturedWorld(world, input.catalog);
  return { catalog, availability: summarizeInventoryAvailability({ catalog, projection: world.projection, reservations: world.reservations, selector, atEpochMs: input.atEpochMs ?? input.clock.nowEpochMs() }) };
}

/** A balance-only physical event over a captured reservation competition component. */
export interface ApplyInventoryReservationStockEventInput {
  /** Complete signed stock rows in the selected competition pools. */
  readonly rows: readonly InventoryScopedStockPosition[];
  /** Accepted ancestry and expiry, captured for every pre-event and credited event identity. */
  readonly stock: InventoryReservationStockContext;
  /** Committed physical postings whose metadata and topology remain at the captured cut. */
  readonly event: InventoryCommittedEvent;
  /** Shared stock revision of the captured pre-event component. */
  readonly expectedRevision: number;
  /** Next shared revision used by the existing exact stock-effect owner. */
  readonly nextRevision: number;
  /** Existing signed physical-stock policy. */
  readonly deficitPolicy: InventoryDeficitPolicy;
}

/** Apply exact stock effects without losing the pre-event claim component or its captured metadata. */
export function applyInventoryReservationStockEvent(input: ApplyInventoryReservationStockEventInput): InventoryReservationStockContext {
  const { rows, stock, event, expectedRevision, nextRevision, deficitPolicy } = input;
  /** The same accepted ancestry serves both canonical and selected contexts. */
  const ancestry = (nodeId: string): readonly string[] => typeof stock.placement === "function"
    ? stock.placement(nodeId) : inventoryPlacementAncestry(stock.placement, nodeId);
  /** Preserve captured positive-layer occurrence ages in the private stock trial. */
  const starts = createInventorySparseRecord<number>();
  for (const row of rows) if (row.layerStartedAtEpochMs !== undefined) setInventorySparseRecordValue(starts, inventoryStockPositionIdentity(row.position.key), row.layerStartedAtEpochMs);
  /** Reuse the exact stock-effect owner before checking feasibility on the trial balances. */
  const trial = createInMemoryInventorySegmentedPositionStore({ positions: rows.map(/** Reuse captured exact stock without manufacturing a projection. */ (row) => row.position), positiveLayerStarts: starts, revision: expectedRevision });
  trial.applyStockEffects({ expectedRevision: expectedRevision, nextRevision: nextRevision, event, deficitPolicy: deficitPolicy });
  /** Retain only surviving or newly created signed rows in the post-event context. */
  const nextRows: InventoryScopedStockPosition[] = [];
  /** Recover pre-event ancestry, expiry and embodiment evidence for an existing position. */
  const byIdentity = new Map(rows.map(/** Retain exact pre-event metadata where a position already exists. */ (row) => [inventoryStockPositionIdentity(row.position.key), row]));
  /** Include captured and event-created positions once, including newly credited keys. */
  const keys = new Map(rows.map(/** Visit each surviving or changed exact position once. */ (row) => [inventoryStockPositionIdentity(row.position.key), row.position.key]));
  for (const effect of event.stockEffects) keys.set(inventoryStockPositionIdentity(effect.position), effect.position);
  for (const [identity, key] of keys) {
    const position = trial.position(identity);
    if (position === undefined) continue;
    const retainedRow = byIdentity.get(identity);
    nextRows.push(retainedRow === undefined
      ? { position, ancestry: key.placementNodeId === undefined ? [] : ancestry(key.placementNodeId) }
      : { ...retainedRow, position });
  }
  /** Index the trial rows once while preserving the accepted pre-event metadata predicates. */
  const indexedAfter = createInventoryReservationStockContext({ rows: nextRows,
    /** Reuse the captured paths for this balance-only consumption trial. */
    ancestry: ancestry,
    /** The trial retains the captured expiry predicate below instead of deriving another cutoff. */
    effectiveUseByEpochMs: () => undefined });
  return { ...indexedAfter, isExpiredAt: stock.isExpiredAt };
}
