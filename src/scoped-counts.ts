import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import { prepareInventoryScopedCatalog, inventoryCatalogKeysForStockLines, inventoryCatalogKeysForEvent } from "./scoped-catalog-context.js";
import { InventoryCatalogRecordKind, InventoryCatalogRevisionConflictError, type InventoryCatalogKey } from "./keyed-catalog-contract.js";
import { inventoryCatalogFromSnapshot, type InventoryCatalog } from "./catalog.js";
import { commitInventoryOperation, resumeInventoryDurableOperation, type InventoryClock } from "./coordinator.js";
import { emptyInventoryCountBook, type InventoryCount, type InventoryCountBook, type InventoryCountBookResult, type InventoryCountOperation } from "./counts.js";
import { assertInventoryEpochMilliseconds, InventoryEventKind, InventoryTraceabilityRelationAction, InventoryTraceabilityRelationKind, type InventoryCommittedEvent, type InventoryEventDraft } from "./events.js";
import type { InventoryEventQuery } from "./event-query.js";
import { createInventoryCountBookDelta, type InventoryCountBookDelta } from "./integrity.js";
import { inventoryStockPositionIdentity, type InventoryMetadata, type InventoryStockPosition, type InventoryStockPositionKey } from "./model.js";
import { inventoryPlacementAncestry } from "./placement.js";
import type { InventorySegmentedPlacementReader } from "./segmented-placement.js";
import { findInventoryPositions, type InventoryDeficitPolicy, type InventoryProjectionState } from "./projection.js";
import { InventoryOptionalIdentityConstraintKind, inventoryStockPositionMatchesNormalizedSelector, type InventoryStockSelector } from "./selectors.js";
import { inventorySparseRecordValue, setInventorySparseRecordValue } from "./sparse-record.js";
import { InventoryApplyingOperationConflictError, inventoryStorageSupportsEventQuery, inventoryStorageSupportsSegmentedStockPlanning, type InventoryDurableStorage, type InventoryOperationReceipt, type InventorySegmentedStockPlanningCapability, type InventoryEventQueryStorageCapability } from "./storage.js";
import type { InventoryCatalogSnapshot } from "./catalog.js";
import type { InventorySegmentedResult } from "./segmented-state.js";
import type { InventoryWorldState } from "./world.js";

/** Exact count row and lifecycle identity read under the shared publication fence. */
export interface InventorySegmentedCountState {
  /** Latest published row for the requested count, absent before its start. */
  readonly count?: InventoryCount;
  /** Retained operation for the requested lifecycle retry identity. */
  readonly operation?: InventoryCountOperation;
}

/** Identities for one indexed count-state read. */
export interface ReadInventorySegmentedCountStateInput {
  /** Count whose current row is required. */
  readonly countId: string;
  /** Lifecycle operation whose immutable intent is required. */
  readonly operationId?: string;
}

/** One head-bound count lifecycle publication, optionally changing stock. */
export interface CommitInventorySegmentedCountOperationInput {
  /** Captured versioned catalogue commitment used by the semantic count planner. */
  readonly catalogRoot: string;
  /** Complete definitions only for an explicitly configured revision-zero bootstrap. */
  readonly initialCatalog?: InventoryCatalogSnapshot;
  /** Stable public lifecycle retry identity. */
  readonly operationId: string;
  /** Frozen public command intent. */
  readonly intentFingerprint: string;
  /** Durable clock instant for this attempt. */
  readonly recordedAtEpochMs: number;
  /** Shared stock, count, claim and catalogue revision used by planning. */
  readonly expectedWorldRevision: number;
  /** Journal sequence used by the count snapshot or observation. */
  readonly expectedRecordSequence: number;
  /** Existing signed-stock admission policy. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Semantically validated next count row and append-only lifecycle operation. */
  readonly countDelta: InventoryCountBookDelta;
  /** Optional discrepancy event publishing together with count completion. */
  readonly event?: InventoryEventDraft;
  /** Exact proposed discrepancy at absolute-count start, for adapter-owned cost preflight. */
  readonly preflightEvent?: InventoryEventDraft;
}

/** Published count result without a materialized inventory world. */
export interface CommitInventoryCountOperationResult {
  /** Exact operation receipt, including eventless lifecycle revisions. */
  readonly receipt: InventoryOperationReceipt;
  /** Latest published count row after completing this operation. */
  readonly count: InventoryCount;
  /** Retained discrepancy event when this operation has one. */
  readonly event?: InventoryCommittedEvent;
  /** Whether an already frozen operation supplied this result. */
  readonly replayed: boolean;
}

/** Side-effect-free start-stage discrepancy supplied to an adapter-owned costing policy. */
export interface PrepareInventorySegmentedCountStartInput {
  /** Proposed count row retaining the original explicit caller declaration. */
  readonly count: InventoryCount;
  /** Exact core-owned discrepancy, absent when the observation already matches. */
  readonly preflightEvent?: InventoryEventDraft;
  /** Shared publication revision accepted by this planning attempt. */
  readonly expectedWorldRevision: number;
  /** Journal sequence accepted by this planning attempt. */
  readonly expectedRecordSequence: number;
  /** Durable record time selected for this attempt. */
  readonly recordedAtEpochMs: number;
}

/** Optional indexed count capability behind the existing public count facade. */
export interface InventorySegmentedCountStorageCapability extends InventorySegmentedStockPlanningCapability, InventoryEventQueryStorageCapability {
  /**
   * Derive additional count metadata from this exact preflight without writing any durable state.
   * Returned fields belong to the adapter and must not replace the original declaration or core evidence.
   * The core freezes them in the start row; a completed or applying retry never invokes this hook.
   */
  prepareSegmentedCountStart?(input: PrepareInventorySegmentedCountStartInput): InventorySegmentedResult<InventoryMetadata | undefined>;
  /** Read only one count row and one lifecycle operation, never all counts. */
  readSegmentedCountState(input: ReadInventorySegmentedCountStateInput): InventorySegmentedResult<InventorySegmentedCountState>;
  /**
   * Freeze and publish one count delta, optional stock event and receipt under the shared head.
   * Retain an immutable repair plan before any staged component becomes visible.
   * Exact retries resume that plan; changed intent fails. A stale head declines without writing.
   * Adapter costing may inspect preflightEvent before freezing an absolute-count start.
   */
  commitSegmentedCountOperation(input: CommitInventorySegmentedCountOperationInput): InventorySegmentedResult<CommitInventoryCountOperationResult | undefined>;
}

/** Discover the complete scoped count protocol on an ordinary durable adapter. */
export function inventoryStorageSupportsSegmentedCounts(storage: InventoryDurableStorage): storage is InventoryDurableStorage & InventorySegmentedCountStorageCapability {
  return inventoryStorageSupportsSegmentedStockPlanning(storage) && inventoryStorageSupportsEventQuery(storage) &&
    typeof Reflect.get(storage, "readSegmentedCountState") === "function" &&
    typeof Reflect.get(storage, "commitSegmentedCountOperation") === "function";
}

/** Scoped facts consumed by the same public count state-machine planners on either storage route. */
export interface InventoryCountOperationPlanningContext {
  /** Exact definition closure required by the declaration and retained count row. */
  readonly catalog: InventoryCatalogLookup;
  /** Add immutable definitions discovered in selected physical positions. */
  readonly catalogForPositions: (positions: readonly InventoryStockPositionKey[]) => Promise<InventoryCatalogLookup>;
  /** Add exact definitions required to replay selected occurrence-cut evidence. */
  readonly catalogForEvents: (events: readonly InventoryCommittedEvent[]) => Promise<InventoryCatalogLookup>;
  /** Durable record time for this planning attempt. */
  readonly recordedAtEpochMs: number;
  /** Published sequence used by count start and observation. */
  readonly recordSequence: number;
  /** Relevant count row and lifecycle operation; canonical adapters may supply the complete book. */
  readonly book: InventoryCountBook;
  /** Read one placement and its ancestors under this planning attempt's shared head. */
  readonly placementAncestry: (nodeId: string) => Promise<readonly string[]>;
  /** Derive additional adapter-owned start metadata before any lifecycle stage is frozen. */
  readonly prepareStartMetadata: (count: InventoryCount, preflightEvent?: InventoryEventDraft) => Promise<InventoryMetadata | undefined>;
  /** Read current exact stock matching the supplied selector. */
  readonly positions: (selector: InventoryStockSelector) => Promise<readonly InventoryStockPosition[]>;
  /** Read complete relevant occurrence-cut evidence, including later-recorded physical facts. */
  readonly events: (selector: InventoryStockSelector, exactPosition?: InventoryStockPositionKey) => Promise<readonly InventoryCommittedEvent[]>;
}

/** Result of one pure count lifecycle planner. */
export interface InventoryCountOperationPlan {
  /** Result from the existing count state machine. */
  readonly countResult: InventoryCountBookResult;
  /** Count identity carried into the published receipt. */
  readonly countId: string;
  /** Optional exact discrepancy produced by the existing count reducer. */
  readonly event?: InventoryEventDraft;
  /** Optional absolute-start discrepancy for scoped costing preflight. */
  readonly preflightEvent?: InventoryEventDraft;
}

/** Inputs for committing one existing count operation through optional indexed storage. */
export interface CommitInventoryCountOperationInput {
  /** Explicit complete bootstrap/canonical catalogue; native runtimes resolve their own definitions. */
  readonly catalog?: InventoryCatalog;
  /** Exact definition dependencies named in the original public declaration. */
  readonly catalogKeys?: readonly InventoryCatalogKey[];
  /** Existing durable adapter, optionally implementing scoped counts. */
  readonly storage: InventoryDurableStorage;
  /** Stable lifecycle retry identity. */
  readonly operationId: string;
  /** Exact count identity. */
  readonly countId: string;
  /** Complete public command fingerprint. */
  readonly intentFingerprint: string;
  /** Durable record clock. */
  readonly clock: InventoryClock;
  /** Current signed-stock policy. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Shared count planner independent of whole-world storage. */
  readonly plan: (context: InventoryCountOperationPlanningContext) => InventoryCountOperationPlan | Promise<InventoryCountOperationPlan>;
}

/** Signal a genuine unsupported historical/topology scope to the canonical count coordinator. */
class InventoryCountScopeUnavailableError extends Error {}

/** Signal that indexed evidence belongs to a different publication attempt. */
class InventoryCountScopeChangedError extends Error {}

/** Assemble a state-machine book from only the requested count and operation. */
export function inventorySegmentedCountBook(state: InventorySegmentedCountState): InventoryCountBook {
  const book = emptyInventoryCountBook();
  if (state.count !== undefined) setInventorySparseRecordValue(book.counts, state.count.countId, state.count);
  if (state.operation !== undefined) setInventorySparseRecordValue(book.operations, state.operation.operationId, state.operation);
  return book;
}

/** Commit the existing count state machine using indexed facts, with an explicit canonical fallback. */
export async function commitInventoryCountOperation(input: CommitInventoryCountOperationInput): Promise<CommitInventoryCountOperationResult> {
  const { storage, operationId, countId, intentFingerprint, clock, deficitPolicy, plan } = input;
  if (inventoryStorageSupportsSegmentedCounts(storage)) {
    /** Resolve exact retries before consulting current physical quantities or the clock. */
    const replay = async (): Promise<CommitInventoryCountOperationResult | undefined> => {
      const retained = await storage.readOperation(operationId);
      if (retained === undefined) return undefined;
      if (retained.intentFingerprint !== intentFingerprint) throw new Error("Inventory operationId was retried with changed intent.");
      const receipt = await resumeInventoryDurableOperation(storage, operationId);
      const state = await storage.readSegmentedCountState({ countId, operationId });
      if (state.count === undefined) throw new Error("Inventory count receipt references missing count.");
      const completed = await storage.readOperation(operationId);
      const event = completed?.event;
      return { receipt, count: state.count, ...(event === undefined ? {} : { event }), replayed: true };
    };
    const retained = await replay();
    if (retained !== undefined) return retained;
    let attempt = 0;
    for (; attempt < 8; attempt += 1) {
      const head = await storage.readSegmentedStockHead();
      const state = await storage.readSegmentedCountState({ countId, operationId });
      const book = inventorySegmentedCountBook(state);
      /** Only this declaration, count row and selected evidence contribute catalogue keys. */
      const keys = new Map<string, InventoryCatalogKey>();
      for (const key of input.catalogKeys ?? []) keys.set(JSON.stringify([key.kind, key.id]), key);
      if (state.count !== undefined) {
        const key = { kind: InventoryCatalogRecordKind.ItemRevision, id: state.count.itemRevisionId };
        keys.set(JSON.stringify([key.kind, key.id]), key);
        for (const reference of inventoryCatalogKeysForStockLines(state.count.observations.map(/** Retain the item definition frozen by each observation. */ ({ position }) => ({ position, itemRevisionId: position.itemRevisionId })))) {
          keys.set(JSON.stringify([reference.kind, reference.id]), reference);
        }
      }
      const context = await prepareInventoryScopedCatalog({ storage, keys: [...keys.values()],
        ...(input.catalog === undefined ? {} : { configuredCatalog: input.catalog }) });
      if (context.head.worldRevision !== head.worldRevision || context.head.recordSequence !== head.recordSequence) continue;
      const recordedAtEpochMs = clock.nowEpochMs();
      assertInventoryEpochMilliseconds(recordedAtEpochMs, "inventory durable record time");
      /** Open one lazy placement reader for exact ancestry; the final shared-head check fences its reads. */
      let placementReader: Promise<InventorySegmentedPlacementReader> | undefined;
      /** Once publication is attempted, real storage failures remain visible for explicit retry or repair. */
      let publicationAttempted = false;
      try {
        const logical = await plan({
          catalog: context.catalog,
          /** Extend the lookup with newly discovered exact stock positions. */
          catalogForPositions: (positions) => context.catalogForKeys(inventoryCatalogKeysForStockLines(positions.map(/** Load exact definitions used by these counted positions. */ (position) => ({ position, itemRevisionId: position.itemRevisionId })))),
          /** Include retained history dependencies needed by reconciliation. */
          catalogForEvents: (events) => context.catalogForKeys(events.flatMap(inventoryCatalogKeysForEvent)),
          recordedAtEpochMs, recordSequence: head.recordSequence, book,
          /** Exact ancestry also validates an empty fallback position without materializing the forest. */
          placementAncestry: async (nodeId) => {
            placementReader ??= Promise.resolve(storage.readPlacementSegment());
            return (await placementReader).ancestry(nodeId);
          },
          /** Freeze adapter-owned pricing from this exact accepted preflight. */
          prepareStartMetadata: async (count, preflightEvent) => storage.prepareSegmentedCountStart?.({
            count, ...(preflightEvent === undefined ? {} : { preflightEvent }),
            expectedWorldRevision: head.worldRevision, expectedRecordSequence: head.recordSequence, recordedAtEpochMs,
          }),
          /** Count selection uses indexed signed positions and existing subtree postings. */
          positions: async (selector) => {
            const segment = await storage.readPositionSegment();
            const positions = await segment.queryPositions(selector);
            if (positions === undefined) throw new InventoryCountScopeUnavailableError();
            return positions;
          },
          /** Reuse the count reducer with only its indexed stock and provenance dependencies. */
          events: (selector, exactPosition) => readScopedCountEvents(storage, selector, head.recordSequence, exactPosition),
        });
        const currentHead = await storage.readSegmentedStockHead();
        if (currentHead.worldRevision !== head.worldRevision || currentHead.recordSequence !== head.recordSequence) continue;
        const delta = createInventoryCountBookDelta(book, logical.countResult.book, operationId, countId);
        if (delta === undefined) throw new Error("A count lifecycle operation must retain its count delta.");
        publicationAttempted = true;
        const committed = await storage.commitSegmentedCountOperation({
          catalogRoot: head.catalogRoot, ...(context.initialCatalog === undefined ? {} : { initialCatalog: context.initialCatalog }), operationId, intentFingerprint, recordedAtEpochMs,
          expectedWorldRevision: head.worldRevision, expectedRecordSequence: head.recordSequence,
          deficitPolicy, countDelta: delta,
          ...(logical.event === undefined ? {} : { event: logical.event }),
          ...(logical.preflightEvent === undefined ? {} : { preflightEvent: logical.preflightEvent }),
        });
        if (committed !== undefined) return committed;
        const afterDecline = await storage.readSegmentedStockHead();
        if (afterDecline.worldRevision !== head.worldRevision || afterDecline.recordSequence !== head.recordSequence) continue;
        break;
      } catch (error) {
        if (publicationAttempted && !(error instanceof InventoryApplyingOperationConflictError) && !(error instanceof InventoryCatalogRevisionConflictError)) throw error;
        const winner = await replay();
        if (winner !== undefined) return winner;
        if (error instanceof InventoryApplyingOperationConflictError) {
          await resumeInventoryDurableOperation(storage, error.applyingOperationId);
          continue;
        }
        const currentHead = await storage.readSegmentedStockHead();
        if (error instanceof InventoryCountScopeChangedError || error instanceof InventoryCatalogRevisionConflictError || currentHead.worldRevision !== head.worldRevision) continue;
        if (error instanceof InventoryCountScopeUnavailableError) break;
        throw error;
      }
    }
    if (attempt === 8) {
      const winner = await replay();
      if (winner !== undefined) return winner;
      throw new Error(`Inventory operation '${operationId}' could not freeze a current count revision.`);
    }
  }
  /** Resolve definitions from each accepted world, retaining explicit genesis configuration. */
  const catalogForWorld = (world: InventoryWorldState): InventoryCatalog =>
    world.revision === 0 && input.catalog !== undefined ? input.catalog : inventoryCatalogFromSnapshot(world.catalog);
  const result = await commitInventoryOperation({
    catalog: catalogForWorld, storage, operationId, intentFingerprint, clock, deficitPolicy,
    /** Canonical storage supplies its real published world to the same count planner. */
    plan: ({ world, recordedAtEpochMs }) => {
      const catalog = catalogForWorld(world);
      return plan({
        catalog,
        /** Canonical planning already owns every published definition. */
        catalogForPositions: async () => catalog,
        /** Historical events share the same complete canonical catalogue. */
        catalogForEvents: async () => catalog,
        recordedAtEpochMs, recordSequence: world.projection.lastRecordSequence, book: world.counts,
        /** Canonical ancestry uses the same accepted world as its selected positions. */
        placementAncestry: async (nodeId) => inventoryPlacementAncestry(world.projection.placement, nodeId),
        /** Canonical fallback uses the same pure pricing hook before retaining the start. */
        prepareStartMetadata: async (count, preflightEvent) => inventoryStorageSupportsSegmentedCounts(storage)
          ? storage.prepareSegmentedCountStart?.({ count, ...(preflightEvent === undefined ? {} : { preflightEvent }),
              expectedWorldRevision: world.revision, expectedRecordSequence: world.projection.lastRecordSequence, recordedAtEpochMs })
          : undefined,
        /** Select real canonical positions for unsupported indexed scopes. */
        positions: async (selector) => findInventoryPositions(world.projection, selector),
        /** Read complete canonical evidence through its durable sequence index. */
        events: async () => inventoryCommittedEventsInSequence(world.projection),
      });
    },
  });
  const count = inventorySparseRecordValue(result.world.counts.counts, countId);
  if (count === undefined) throw new Error("Inventory count receipt references missing count.");
  return { receipt: result.receipt, count, ...(result.event === undefined ? {} : { event: result.event }), replayed: result.replayed };
}

/** Load only selected direct-stock history and incoming stock-age prerequisites. */
async function readScopedCountEvents(
  storage: InventorySegmentedCountStorageCapability,
  selector: InventoryStockSelector,
  recordSequence: number,
  exactPosition?: InventoryStockPositionKey,
): Promise<readonly InventoryCommittedEvent[]> {
  if (selector.withinPlacementNodeIds !== undefined || exactPosition?.serialId !== undefined) throw new InventoryCountScopeUnavailableError();
  /** Deduplicate complete retained facts reached through overlapping position indexes. */
  const events = new Map<string, InventoryCommittedEvent>();
  /** Incoming provenance can need an earlier source prefix even when its source is outside the count. */
  const sourcePositions = new Map<string, InventoryStockPositionKey>();
  /** Newly required source prefixes form an append-only queue. */
  const pendingSourcePositions: InventoryStockPositionKey[] = [];
  /** Incoming routes retained before their destination becomes part of the required source prefix. */
  const waitingSourcesByDestination = new Map<string, InventoryStockPositionKey[]>();
  /** Exact source postings already loaded. */
  const queriedPositions = new Set<string>();
  /** Queue each newly required source once, including sources discovered through already loaded routes. */
  const enqueueSourcePosition = (position: InventoryStockPositionKey): void => {
    const identity = inventoryStockPositionIdentity(position);
    if (sourcePositions.has(identity)) return;
    sourcePositions.set(identity, position);
    pendingSourcePositions.push(position);
  };
  /** Accept only ordinary additive stock histories; complex historical scopes retain their canonical owner. */
  const addEvents = (values: readonly InventoryCommittedEvent[]): void => {
    for (const event of values) {
      // Overlapping position indexes return the same immutable fact; admit its routes only once.
      if (events.has(event.eventId)) continue;
      if (event.stockEffects.length === 0 && event.correction === undefined && event.historicalRepair === undefined) continue;
      // An edge subset of retained additive genealogy remains acyclic. The count reducer
      // can replay these ordinary transformation facts without unrelated graph history.
      const additiveGenealogy = event.kind === InventoryEventKind.Transformation && event.traceabilityChanges.every(
        /** Invalidation and non-genealogy graph changes still need their canonical retained context. */
        (change) => change.action === InventoryTraceabilityRelationAction.Add && change.kind === InventoryTraceabilityRelationKind.Genealogy,
      );
      if (event.correction !== undefined || event.historicalRepair !== undefined || event.transferLifecycle !== undefined ||
          (event.traceabilityChanges.length !== 0 && !additiveGenealogy) || (event.placementChanges?.length ?? 0) !== 0 ||
          (event.positiveLayerProvenanceOverrides?.length ?? 0) !== 0 ||
          event.stockEffects.some(
            /** Serial lifetimes retain their canonical historical validation. */
            (effect) => effect.position.serialId !== undefined) ||
          (event.kind !== InventoryEventKind.Receipt && event.kind !== InventoryEventKind.Issue &&
           event.kind !== InventoryEventKind.Transfer && event.kind !== InventoryEventKind.Reclassification &&
           event.kind !== InventoryEventKind.Scrap && event.kind !== InventoryEventKind.CountAdjustment &&
           event.kind !== InventoryEventKind.Transformation)) {
        throw new InventoryCountScopeUnavailableError();
      }
      events.set(event.eventId, event);
      for (const route of event.positiveLayerProvenanceTransfers ?? []) {
        const destinationId = inventoryStockPositionIdentity(route.to);
        if (inventoryStockPositionMatchesNormalizedSelector(route.to, selector) || sourcePositions.has(destinationId)) {
          enqueueSourcePosition(route.from);
          continue;
        }
        // Another route can make this destination relevant after this event has already been read.
        let waitingSources = waitingSourcesByDestination.get(destinationId);
        if (waitingSources === undefined) {
          waitingSources = [];
          waitingSourcesByDestination.set(destinationId, waitingSources);
        }
        waitingSources.push(route.from);
      }
    }
  };
  /** Read one exact position's retained postings at the expected journal head. */
  const readPosition = async (position: InventoryStockPositionKey): Promise<void> => {
    const identity = inventoryStockPositionIdentity(position);
    if (queriedPositions.has(identity)) return;
    queriedPositions.add(identity);
    let afterRecordSequence: number | undefined;
    do {
      const page = await storage.queryInventoryEventsByResourceKeys({
        resourceKeys: ["dep:position:" + identity],
        ...(afterRecordSequence === undefined ? {} : { afterRecordSequence }), limit: 1_000,
      });
      if (page.throughRecordSequence !== recordSequence) throw new InventoryCountScopeChangedError();
      addEvents(page.events);
      afterRecordSequence = page.nextAfterRecordSequence;
    } while (afterRecordSequence !== undefined);
  };
  if (exactPosition !== undefined) {
    await readPosition(exactPosition);
  } else {
    const placements = selector.placementNodeIds ??
      (selector.placement?.kind === InventoryOptionalIdentityConstraintKind.Allowed ? selector.placement.valueIds : undefined);
    const lots = selector.lotIds ??
      (selector.lot?.kind === InventoryOptionalIdentityConstraintKind.Allowed ? selector.lot.valueIds : undefined);
    const query: InventoryEventQuery = {
      itemIds: [selector.itemId],
      ...(selector.itemRevisionIds === undefined ? {} : { itemRevisionIds: selector.itemRevisionIds }),
      ...(placements === undefined ? {} : { placementNodeIds: placements }),
      ...(lots === undefined ? {} : { lots: lots.map(
        /** Qualify each requested lot by its stable item identity. */
        (lotId) => ({ itemId: selector.itemId, lotId })) }),
      limit: 1_000,
    };
    let cursor: string | undefined;
    do {
      const page = await storage.queryInventoryEvents({ ...query, ...(cursor === undefined ? {} : { cursor }) });
      if (page.throughRecordSequence !== recordSequence) throw new InventoryCountScopeChangedError();
      addEvents(page.events);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
  }
  // Array iteration includes sources appended by each read without revisiting earlier queue entries.
  for (const position of pendingSourcePositions) {
    const identity = inventoryStockPositionIdentity(position);
    const waitingSources = waitingSourcesByDestination.get(identity);
    waitingSourcesByDestination.delete(identity);
    for (const source of waitingSources ?? []) enqueueSourcePosition(source);
    await readPosition(position);
  }
  const ordered = [...events.values()];
  ordered.sort(
    /** Present retained facts to the shared reducer in durable sequence order. */
    (left, right) => left.recordSequence - right.recordSequence);
  return ordered;
}

/** Read retained event history through the rebuildable durable-sequence index. */
function inventoryCommittedEventsInSequence(
  projection: InventoryProjectionState
): readonly InventoryCommittedEvent[] {
  const events: InventoryCommittedEvent[] = [];
  for (
    let sequence = 1;
    sequence <= projection.lastRecordSequence;
    sequence += 1
  ) {
    const eventId = projection.eventIdsBySequence[String(sequence)];
    if (eventId === undefined) {
      throw new Error(
        `Inventory event sequence index is missing recordSequence ${sequence}.`
      );
    }
    const event = inventorySparseRecordValue(projection.events, eventId);
    if (event === undefined || event.recordSequence !== sequence) {
      throw new Error(
        `Inventory event sequence index disagrees at recordSequence ${sequence}.`
      );
    }
    events.push(event);
  }
  return events;
}
