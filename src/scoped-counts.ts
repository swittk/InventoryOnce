import type { InventoryOperationRead } from "./storage.js";
import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import { inventoryCatalogBootstrapIsAvailable, prepareInventoryScopedCatalog, inventoryCatalogKeysForStockLines, inventoryCatalogKeysForEvents, type InventoryScopedCatalogContext } from "./scoped-catalog-context.js";
import { InventoryCatalogRecordKind, InventoryCatalogRevisionConflictError, type InventoryCatalogKey } from "./keyed-catalog-contract.js";
import { inventoryCatalogFromSnapshot, type InventoryCatalog } from "./catalog.js";
import { commitInventoryOperation, replayInventoryOperation, resumeInventoryDurableOperation, type InventoryClock } from "./coordinator.js";
import { directCountBalances, emptyInventoryCountBook, independentCountMovements, type InventoryCountEvidence, type InventoryCount, type InventoryCountBook, type InventoryCountBookResult, type InventoryCountOperation } from "./counts.js";
import { assertInventoryEpochMilliseconds, InventoryEventKind, InventoryTraceabilityRelationAction, InventoryTraceabilityRelationKind, type InventoryCommittedEvent, type InventoryEventDraft } from "./events.js";
import { loadInventoryHistoricalDependencies } from "./historical-dependencies.js";
import {
  inventoryPlacementContentsKey, inventoryRevisionEventKey, inventoryRewrittenRevisionEventKey, inventorySerialEventKey,
  inventoryTransferEventKey, type InventoryEventQuery,
} from "./event-query.js";
import { inventoryPositionHistoryKeys, inventoryPositionHistoryKey } from "./position-history.js";
import { createInventoryCountBookDelta, type InventoryCountBookDelta } from "./integrity.js";
import { inventorySerialIdentity, inventoryStockPositionIdentity, type InventoryMetadata, type InventoryStockPosition, type InventoryStockPositionKey } from "./model.js";
import { inventoryPlacementAncestry } from "./placement.js";
import type { InventorySegmentedPlacementReader } from "./segmented-placement.js";
import { findInventoryPositions, type InventoryDeficitPolicy, type InventoryProjectionState } from "./projection.js";
import { InventoryOptionalIdentityConstraintKind, inventoryStockPositionMatchesNormalizedSelector, type InventoryStockSelector } from "./selectors.js";
import { inventorySparseRecordValue, setInventorySparseRecordValue } from "./sparse-record.js";
import { InventoryApplyingOperationConflictError, inventoryStorageSupportsEventQuery, inventoryStorageSupportsSegmentedStockPlanning, type InventoryDurableOperation, type InventoryDurableStorage, type InventoryOperationReceipt, type InventorySegmentedStockPlanningCapability, type InventoryEventQueryStorageCapability } from "./storage.js";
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
export interface ReadInventorySegmentedCountStateInput extends InventoryOperationRead {
  /** Count whose current row is required. */
  readonly countId: string;
  /** Lifecycle operation whose immutable intent is required. */
  readonly operationId?: string;
}

/** One head-bound count lifecycle publication, optionally changing stock. */
export interface CommitInventorySegmentedCountOperationInput extends InventoryOperationRead {
  /** Captured versioned catalogue commitment used by the semantic count planner. */
  readonly catalogRoot: string;
  /** Configured genesis definitions while the catalogue root is empty and no journal record exists; eventless world revisions may already exist. */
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
   * Price and exact signed effects publish in one frozen plan. Repair never reprices it.
   * This side-effect-free preparation does not promise at-most-once invocation across overlapping callers.
   */
  prepareSegmentedCountStart?(input: PrepareInventorySegmentedCountStartInput): InventorySegmentedResult<InventoryMetadata | undefined>;
  /** Upper bound for all effective physical times through this published sequence. Omit when unindexed. */
  readInventoryOccurrenceBound?(sequence: number): InventorySegmentedResult<number | undefined>;
  /** Read only one count row and one lifecycle operation, never all counts. */
  readSegmentedCountState(input: ReadInventorySegmentedCountStateInput): InventorySegmentedResult<InventorySegmentedCountState>;
  /**
   * Freeze and publish one count delta, optional stock event and receipt under the shared head.
   * Retain an immutable repair plan before any staged component becomes visible.
   * Exact retries resume that plan; changed intent fails. A stale head declines without writing.
   * Absolute counts already include any derived cost in the completed row.
   */
  commitSegmentedCountOperation(input: CommitInventorySegmentedCountOperationInput): InventorySegmentedResult<CommitInventoryCountOperationResult | undefined>;
}

/** Discover the complete scoped count protocol on an ordinary durable adapter. */
export function inventoryStorageSupportsSegmentedCounts(storage: InventoryDurableStorage): storage is InventoryDurableStorage & InventorySegmentedCountStorageCapability {
  return inventoryStorageSupportsSegmentedStockPlanning(storage) && inventoryStorageSupportsEventQuery(storage) &&
    typeof Reflect.get(storage, "readPlacementSegment") === "function" &&
    typeof Reflect.get(storage, "readPositionSegment") === "function" &&
    typeof Reflect.get(storage, "readSegmentedCountState") === "function" &&
    typeof Reflect.get(storage, "commitSegmentedCountOperation") === "function";
}

/** Scoped facts consumed by the same public count state-machine planners on either storage route. */
export interface InventoryCountOperationPlanningContext {
  /** Exact definition closure required by the declaration and retained count row. */
  readonly catalog: InventoryCatalogLookup;
  /** Add immutable definitions discovered in selected physical positions. */
  readonly catalogForPositions: (positions: readonly InventoryStockPositionKey[]) => Promise<InventoryCatalogLookup>;
  /** Durable record time for this planning attempt. */
  readonly recordedAtEpochMs: number;
  /** Published sequence used by count start and observation. */
  readonly recordSequence: number;
  /** Relevant count row and lifecycle operation; canonical adapters may supply the complete book. */
  readonly book: InventoryCountBook;
  /** Read one placement and its ancestors under this planning attempt's shared head. */
  readonly placementAncestry: (nodeId: string) => Promise<readonly string[]>;
  /**
   * Derive adapter-owned metadata before an absolute-count start is frozen.
   * The planner binds defined metadata to the exact signed preflight discrepancy and event presence.
   */
  readonly prepareStartMetadata: (count: InventoryCount, preflightEvent?: InventoryEventDraft) => Promise<InventoryMetadata | undefined>;
  /** Read current exact stock matching the supplied selector. */
  readonly positions: (selector: InventoryStockSelector) => Promise<readonly InventoryStockPosition[]>;
  /** Select the direct baseline or replay evidence and all its definitions at this publication. */
  readonly reconciliationEvidence: (count: InventoryCount) => Promise<InventoryCountEvidence>;
}

/** Result of one pure count lifecycle planner. */
export interface InventoryCountOperationPlan {
  /** Result from the existing count state machine. */
  readonly countResult: InventoryCountBookResult;
  /** Count identity carried into the published receipt. */
  readonly countId: string;
  /** Optional exact discrepancy produced by the existing count reducer. */
  readonly event?: InventoryEventDraft;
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

/** Signal evidence outside the supported scoped replay closure to the canonical count coordinator. */
class InventoryCountScopeUnavailableError extends Error {}

/** Signal that another publication or retained operation superseded this count attempt. */
class InventoryCountScopeChangedError extends Error {}

/** Assemble a state-machine book from only the requested count and operation. */
export function inventorySegmentedCountBook(state: InventorySegmentedCountState): InventoryCountBook {
  const book = emptyInventoryCountBook();
  if (state.count !== undefined) setInventorySparseRecordValue(book.counts, state.count.countId, state.count);
  if (state.operation !== undefined) setInventorySparseRecordValue(book.operations, state.operation.operationId, state.operation);
  return book;
}

/** The observed sheet and proposed adjustment at one accepted publication. */
export interface InventoryCountReconciliationPreview {
  /** Compare this revision with the approval revision before publishing. */
  readonly basedOnWorldRevision: number;
  /** Sheet as observed, before any proposed completion. */
  readonly count: InventoryCount;
  /** Proposed signed effects, absent when the sheet already matches. */
  readonly event?: InventoryEventDraft;
}

/** A preview never resumes or reports work that already owns its operation identity. */
const COUNT_PREVIEW_USED_OPERATION_MESSAGE = "Count preview requires an unused operationId.";

/** Return the original observed count without publishing the proposed terminal row. */
async function reconciliationPreview(
  storage: InventoryDurableStorage,
  operationId: string,
  book: InventoryCountBook,
  logical: InventoryCountOperationPlan,
  basedOnWorldRevision: number
): Promise<InventoryCountReconciliationPreview> {
  // A peer can use this identity for any command after the first lookup but before the revision is captured.
  if (await storage.readOperation(operationId) !== undefined) throw new Error(COUNT_PREVIEW_USED_OPERATION_MESSAGE);
  const count = inventorySparseRecordValue(book.counts, logical.countId);
  if (count === undefined) throw new Error("Unknown inventory count.");
  return { basedOnWorldRevision, count, ...(logical.event === undefined ? {} : { event: logical.event }) };
}

/** Plan a new reconciliation without claiming a retry identity or resuming an existing write. */
export function runInventoryCountOperation(input: CommitInventoryCountOperationInput, mode: "preview"): Promise<InventoryCountReconciliationPreview>;
/** Publish a count command, including ordinary replay and repair of retained intent. */
export function runInventoryCountOperation(input: CommitInventoryCountOperationInput, mode?: "commit"): Promise<CommitInventoryCountOperationResult>;
/** Capture the same definitions and occurrence-time evidence for review and publication. */
export async function runInventoryCountOperation(
  input: CommitInventoryCountOperationInput,
  mode: "preview" | "commit" = "commit"
): Promise<CommitInventoryCountOperationResult | InventoryCountReconciliationPreview> {
  const { storage, operationId, countId, intentFingerprint, clock, deficitPolicy, plan } = input;
  /** Stop stale native or canonical preparation before repricing an already frozen start. */
  const prepareStartMetadata = async (preparation: PrepareInventorySegmentedCountStartInput, capture?: InventoryOperationRead): Promise<InventoryMetadata | undefined> => {
    if (!inventoryStorageSupportsSegmentedCounts(storage) || storage.prepareSegmentedCountStart === undefined) return undefined;
    // The existing recovery handler checks exact intent and resumes the retained plan on either route.
    if (await storage.readOperation(operationId, capture) !== undefined) throw new InventoryCountScopeChangedError();
    return storage.prepareSegmentedCountStart(preparation);
  };
  if (inventoryStorageSupportsSegmentedCounts(storage)) {
    /** Resolve exact retries before consulting current physical quantities or the clock. */
    const replay = async (retained: InventoryDurableOperation | undefined): Promise<CommitInventoryCountOperationResult | undefined> => {
      if (retained === undefined) return undefined;
      if (mode === "preview") throw new Error(COUNT_PREVIEW_USED_OPERATION_MESSAGE);
      if (retained.intentFingerprint !== intentFingerprint) throw new Error("Inventory operationId was retried with changed intent.");
      const { receipt, event } = await replayInventoryOperation(storage, retained);
      const state = await storage.readSegmentedCountState({ countId, operationId });
      if (state.count === undefined) throw new Error("Inventory count receipt references missing count.");
      return { receipt, count: state.count, ...(event === undefined ? {} : { event }), replayed: true };
    };
    let attempt = 0;
    for (; attempt < 8; attempt += 1) {
      // A peer may retain an eventless start between attempts without advancing the journal.
      const capture: InventoryOperationRead = {};
      const retained = await replay(await storage.readOperation(operationId, capture));
      if (retained !== undefined) return retained;
      const reader = capture.snapshot ?? storage;
      const head = await reader.readSegmentedStockHead();
      const state = await storage.readSegmentedCountState({ ...capture, countId, operationId });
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
      /** Capture may race with a peer retaining this operation before any planning begins. */
      let context: InventoryScopedCatalogContext;
      try {
        context = await prepareInventoryScopedCatalog({
          ...capture,
          /** Resolve only definitions from this adapter's captured publication. */
          storage,
          /** Requested and retained count identities bound the catalogue closure. */
          keys: [...keys.values()],
          /** Explicit configured definitions are available only for legitimate genesis. */
          ...(input.catalog === undefined ? {} : { configuredCatalog: input.catalog }),
        });
      } catch (error) {
        /** Lookup failure preserves the capture error; a found operation keeps intent and repair authoritative. */
        let concurrent: InventoryDurableOperation | undefined;
        try {
          concurrent = await storage.readOperation(operationId);
        } catch {
          throw error;
        }
        const winner = await replay(concurrent);
        if (winner !== undefined) return winner;
        // The attempt's own reader may refuse a root that a peer has just replaced. Plan again from a fresh read.
        if (error instanceof InventoryCatalogRevisionConflictError) continue;
        // Without a retained operation, preserve any other capture failure.
        throw error;
      }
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
          recordedAtEpochMs, recordSequence: head.recordSequence, book,
          /** Exact ancestry also validates an empty fallback position without materializing the forest. */
          placementAncestry: async (nodeId) => {
            placementReader ??= Promise.resolve(reader.readPlacementSegment());
            return (await placementReader).ancestry(nodeId);
          },
          /** Freeze adapter-owned pricing from this exact accepted preflight. */
          prepareStartMetadata: (count, preflightEvent) => prepareStartMetadata({
            /** Price only the count proposed by this accepted native attempt. */
            count,
            /** Omit discrepancy evidence when the physical observation already matches. */
            ...(preflightEvent === undefined ? {} : { preflightEvent }),
            /** Bind preparation to the exact native publication revision. */
            expectedWorldRevision: head.worldRevision,
            /** Bind occurrence evidence to the same captured journal cut. */
            expectedRecordSequence: head.recordSequence,
            /** Retain the durable time selected for this attempt. */
            recordedAtEpochMs,
          }, capture),
          /** Count selection uses indexed signed positions and existing subtree postings. */
          positions: async (selector) => {
            const segment = await reader.readPositionSegment();
            const positions = await segment.queryPositions(selector);
            if (positions === undefined) throw new InventoryCountScopeUnavailableError();
            return positions;
          },
          /** Reconciliation and absolute preflight use the same revision and sequence fences. */
          reconciliationEvidence: (count) => readCountEvidence(storage, context, count, reader),
        });
        // Native writes check the captured head in readClaim and CAS. A preview has no write fence.
        if (!capture.snapshot || mode === "preview") {
          const currentHead = await storage.readSegmentedStockHead();
          if (currentHead.worldRevision !== head.worldRevision || currentHead.recordSequence !== head.recordSequence) continue;
        }
        // A preview stops after the same closing head check as a real write.
        if (mode === "preview") return await reconciliationPreview(storage, operationId, book, logical, head.worldRevision);
        const delta = createInventoryCountBookDelta(book, logical.countResult.book, operationId, countId);
        if (delta === undefined) throw new Error("A count lifecycle operation must retain its count delta.");
        publicationAttempted = true;
        const committed = await storage.commitSegmentedCountOperation({
          ...capture,
          catalogRoot: head.catalogRoot, ...(context.initialCatalog === undefined ? {} : { initialCatalog: context.initialCatalog }), operationId, intentFingerprint, recordedAtEpochMs,
          expectedWorldRevision: head.worldRevision, expectedRecordSequence: head.recordSequence,
          deficitPolicy, countDelta: delta,
          ...(logical.event === undefined ? {} : { event: logical.event }),
        });
        if (committed !== undefined) return committed;
        const afterDecline = await storage.readSegmentedStockHead();
        if (afterDecline.worldRevision !== head.worldRevision || afterDecline.recordSequence !== head.recordSequence) continue;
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
        const winner = await replay(concurrent);
        if (winner !== undefined) return winner;
        if (mode === "commit" && error instanceof InventoryApplyingOperationConflictError) {
          await resumeInventoryDurableOperation(storage, error.applyingOperationId);
          continue;
        }
        if (error instanceof InventoryCountScopeChangedError || error instanceof InventoryCatalogRevisionConflictError) continue;
        try {
          const currentHead = await storage.readSegmentedStockHead();
          if (currentHead.worldRevision !== head.worldRevision) continue;
        } catch {
          // A failed probe cannot prove a stable unsupported scope or replace the original planning failure.
          throw error;
        }
        if (error instanceof InventoryCountScopeUnavailableError) break;
        throw error;
      }
    }
    if (attempt === 8) {
      const winner = await replay(await storage.readOperation(operationId));
      if (winner !== undefined) return winner;
      throw new Error(`Inventory operation '${operationId}' could not freeze a current count revision.`);
    }
  }
  /** Resolve definitions from each accepted world, retaining explicit genesis configuration. */
  const catalogForWorld = (world: InventoryWorldState): InventoryCatalog =>
    inventoryCatalogBootstrapIsAvailable(world.catalogCommitment, world.projection.lastRecordSequence) && input.catalog !== undefined ? input.catalog : inventoryCatalogFromSnapshot(world.catalog);
  /** Unsupported indexed scopes and canonical-only stores share one complete, coherent input. */
  const planFromWorld = (world: InventoryWorldState, recordedAtEpochMs: number) => {
    const catalog = catalogForWorld(world);
    return plan({
      catalog,
      /** Canonical planning already owns every published definition. */
      catalogForPositions: async () => catalog,
      recordedAtEpochMs, recordSequence: world.projection.lastRecordSequence, book: world.counts,
      /** Canonical ancestry uses the same accepted world as its selected positions. */
      placementAncestry: async (nodeId) => inventoryPlacementAncestry(world.projection.placement, nodeId),
      /** Canonical fallback uses the same pure pricing hook before retaining the start. */
      prepareStartMetadata: (count, preflightEvent) => prepareStartMetadata({
        /** Price only the count proposed from this accepted canonical world. */
        count,
        /** Eventless matches carry no discrepancy into adapter preparation. */
        ...(preflightEvent === undefined ? {} : { preflightEvent }),
        /** Keep canonical preparation on the same captured publication revision. */
        expectedWorldRevision: world.revision,
        /** Preserve the accepted canonical journal cut. */
        expectedRecordSequence: world.projection.lastRecordSequence,
        /** Retain the same durable time as the surrounding canonical plan. */
        recordedAtEpochMs,
      }),
      /** Select real canonical positions for unsupported indexed scopes. */
      positions: async (selector) => findInventoryPositions(world.projection, selector),
      /** Read complete canonical evidence through its durable sequence index. */
      reconciliationEvidence: async () => ({ catalog, events: inventoryCommittedEventsInSequence(world.projection) }),
    });
  };
  if (mode === "preview") {
    if (await storage.readOperation(operationId) !== undefined) throw new Error(COUNT_PREVIEW_USED_OPERATION_MESSAGE);
    const world = await storage.readWorld();
    const recordedAtEpochMs = clock.nowEpochMs();
    assertInventoryEpochMilliseconds(recordedAtEpochMs, "inventory durable record time");
    return reconciliationPreview(storage, operationId, world.counts, await planFromWorld(world, recordedAtEpochMs), world.revision);
  }
  const result = await commitInventoryOperation({
    catalog: catalogForWorld, storage, operationId, intentFingerprint, clock, deficitPolicy,
    /** Commit against the coordinator's accepted world and clock. */
    plan: ({ world, recordedAtEpochMs }) => planFromWorld(world, recordedAtEpochMs),
  });
  const count = inventorySparseRecordValue(result.world.counts.counts, countId);
  if (count === undefined) throw new Error("Inventory count receipt references missing count.");
  return { receipt: result.receipt, count, ...(result.event === undefined ? {} : { event: result.event }), replayed: result.replayed };
}

/** Prefer the existing position index only when every fact in the observed prefix was already physical. */
async function readCountEvidence(
  storage: InventoryDurableStorage & InventorySegmentedCountStorageCapability,
  context: InventoryScopedCatalogContext,
  count: InventoryCount,
  reader: Pick<InventorySegmentedStockPlanningCapability, "readPositionSegment" | "readPlacementSegment">
): Promise<InventoryCountEvidence> {
  const { selector, absolutePosition: exactPosition } = count;
  const { recordSequence } = context.head;
  const suffix = await independentCountSuffix(storage, count, recordSequence);
  if (suffix !== undefined) {
    const segment = await reader.readPositionSegment();
    let positions: readonly InventoryStockPosition[] | undefined;
    if (exactPosition === undefined) {
      positions = await segment.queryPositions(selector);
    } else {
      const row = await segment.position(inventoryStockPositionIdentity(exactPosition));
      positions = row === undefined ? [] : [row];
    }
    if (positions !== undefined) {
      const expectedByPosition = directCountBalances(count, positions, suffix);
      if (expectedByPosition !== undefined) {
        const keys = inventoryCatalogKeysForStockLines(positions.map(
          /** Retain the exact schema of every signed position, including unobserved lots. */
          ({ key }) => ({ position: key, itemRevisionId: key.itemRevisionId })
        ));
        const catalog = await context.catalogForKeys(keys);
        if (selector.withinPlacementNodeIds === undefined) return { catalog, expectedByPosition };
        // Current rows are already subtree-filtered. An observed zero-stock position
        // can be absent from those rows, so validate every declared location as well.
        const paths = new Map<string, readonly string[]>();
        const placement = await reader.readPlacementSegment();
        const nodes = new Set(count.observations.map(/** One ancestry read per observed node. */ ({ position }) => position.placementNodeId));
        if (exactPosition) nodes.add(exactPosition.placementNodeId);
        for (const id of nodes) if (id !== undefined) paths.set(id, await placement.ancestry(id));
        return { catalog, expectedByPosition,
          /** Only declared positions need an ancestry lookup during reconciliation. */
          placement: (nodeId) => paths.get(nodeId)! };

      }
    }
  }
  let events: readonly InventoryCommittedEvent[];
  try {
    events = await readScopedCountEvents({ storage, selector, recordSequence, exactPosition });
  } catch (error) {
    // An edit can erase its entire delta or replace the original precision. Load the
    // connected envelopes, including removed assertions, before applying the observation cut.
    if (!(error instanceof InventoryCountScopeUnavailableError)) throw error;
    // A child may have no declaration of its own. The revision postings also find
    // erased and reparented stock before the historical forest is reconstructed.
    const resourceKeys = [inventoryRevisionEventKey(count.itemRevisionId), inventoryRewrittenRevisionEventKey(count.itemRevisionId)];
    for (const id of selector.withinPlacementNodeIds ?? [])
      resourceKeys.push("dep:placement-definition:" + id, "dep:placement-edge:" + id);
    const component = await loadInventoryHistoricalDependencies({
      storage, projection: { lastRecordSequence: recordSequence }, seedEvents: [],
      resourceKeys,
    });
    if (component === undefined) throw new InventoryCountScopeChangedError();
    events = component;
  }
  return { catalog: await context.catalogForKeys(inventoryCatalogKeysForEvents(events)), events };
}

/** An empty suffix proves current stock is exact. Undefined requests the ordinary historical projection. */
async function independentCountSuffix(
  storage: InventorySegmentedCountStorageCapability,
  count: InventoryCount,
  recordSequence: number
): Promise<readonly InventoryCommittedEvent[] | undefined> {
  const { selector, itemRevisionId, observedAtEpochMs, observedThroughRecordSequence: through } = count;
  if (observedAtEpochMs === undefined || through === undefined ||
      storage.readInventoryOccurrenceBound === undefined) return undefined;
  const latest = await storage.readInventoryOccurrenceBound(recordSequence);
  /** Every retained fact already happened by the observation, so no suffix needs reversing. */
  const current = latest !== undefined && latest <= observedAtEpochMs;
  if (!current) {
    // Reversing a placement move requires the physical forest at observation time.
    if (selector.withinPlacementNodeIds !== undefined || through >= recordSequence) return undefined;
    // Only the indexed suffix can be reversed. An earlier out-of-order fact requires historical replay.
    const prefix = await storage.readInventoryOccurrenceBound(through);
    if (prefix === undefined || prefix > observedAtEpochMs) return undefined;
  }
  // Historical edits publish replay precision with the signed position, even for zero deltas.
  if (current) return [];
  // A correction in another item can move the time of an explicitly anchored assertion.
  const edits = await storage.queryInventoryEvents({
    recordSequenceFrom: through + 1, kinds: [InventoryEventKind.Correction, InventoryEventKind.HistoricalRepair], limit: 1,
  });
  if (edits.throughRecordSequence !== recordSequence) throw new InventoryCountScopeChangedError();
  if (edits.events.length) return undefined;
  const page = await storage.queryInventoryEventsByResourceKeys({
    resourceKeys: [inventoryRevisionEventKey(itemRevisionId)], afterRecordSequence: through, limit: 1_000,
  });
  if (page.throughRecordSequence !== recordSequence) throw new InventoryCountScopeChangedError();
  // Long or dependent histories keep the indexed occurrence replay instead of buffering a second journal.
  return page.nextAfterRecordSequence === undefined && page.events.every(independentCountMovements) ? page.events : undefined;
}

/** Accepted count-history scope and journal boundary for one dependency traversal. */
interface ReadScopedCountEventsInput {
  /** Native adapter supplying filtered event pages and exact resource postings. */
  readonly storage: InventorySegmentedCountStorageCapability;
  /** Physical stock scope whose facts and dependencies the reducer needs. */
  readonly selector: InventoryStockSelector;
  /** Inclusive durable journal cut captured by the count planning attempt. */
  readonly recordSequence: number;
  /** Exact physical row when requested; undefined retains selector-wide history. */
  readonly exactPosition: InventoryStockPositionKey | undefined;
}

/** Load ordinary count facts with serial, transfer, provenance and historical placement dependencies. */
async function readScopedCountEvents({
  storage,
  selector,
  recordSequence,
  exactPosition,
}: ReadScopedCountEventsInput): Promise<readonly InventoryCommittedEvent[]> {
  /** Direct filters remain independent of the topology reconstructed by the count reducer. */
  const { withinPlacementNodeIds, ...directSelector } = selector;
  /** Deduplicate complete retained facts reached through overlapping resource indexes. */
  const events = new Map<string, InventoryCommittedEvent>();
  /** Each resource posting list enters the append-only work queue once. */
  const queuedKeys = new Set<string>();
  /** Dependencies discovered while reading a page extend this same queue. */
  const pendingKeys: string[] = [];
  /** Exact funding rows and complete serial routes needed by a retained arrival. */
  const requiredStockKeys = new Set<string>();
  /** Incoming routes can arrive before their destination becomes a required funding row. */
  const waitingSourcesByDestination = new Map<string, InventoryStockPositionKey[]>();
  /** Potential descendant destinations activate when their node joins the loaded component. */
  const waitingDestinationKeysByNode = new Map<string, Set<string>>();
  /** Each destination becomes active once, independently of overlapping event postings. */
  const activeDestinationKeys = new Set<string>();
  /** Activation drains earlier routes without revisiting their immutable events. */
  const pendingDestinationKeys: string[] = [];
  /** A relevant structured transfer replays all its retained lifecycle stages. */
  const requiredTransferIds = new Set<string>();
  /** Retained positions from a lifecycle can become funding dependencies after their events were read. */
  const positionsByTransfer = new Map<string, Map<string, InventoryStockPositionKey>>();
  /** Stock-key activation finds earlier lifecycle stages without rescanning their immutable effects. */
  const waitingTransfersByStockKey = new Map<string, Set<string>>();
  /** Each newly relevant lifecycle exposes its already retained positions once. */
  const pendingTransfers: string[] = [];
  /** Potential descendants need their retained contents, including links changed while outside a root. */
  const descendantNodeIds = new Set<string>();
  /** Ancestors need definitions and edges without importing all their sibling subtrees. */
  const ancestorNodeIds = new Set<string>();
  /** Newly assigned roles activate only the retained dependencies indexed for that node. */
  const pendingDescendantNodes: string[] = [];
  /** Upward role activation stays iterative even for a deep retained placement chain. */
  const pendingAncestorNodes: string[] = [];
  /** Earlier edge endpoints become relevant when their child gains an ancestor role. */
  const waitingParentNodesByNode = new Map<string, Set<string>>();
  /** Earlier children become relevant when their parent gains a descendant role. */
  const waitingChildNodesByParent = new Map<string, Set<string>>();
  /** Previously seen carrier positions activate only when their placement enters the subtree. */
  const waitingCarrierSerialsByNode = new Map<string, Set<string>>();
  /** A later descendant role can make an already retained lifecycle stage relevant to this count. */
  const waitingTransfersByNode = new Map<string, Set<string>>();
  /** Definitions can be discovered before their node becomes relevant. */
  const embodiedSerialsByNode = new Map<string, Set<string>>();
  /** A carrier entering a tracked parent can reveal its node through an earlier definition. */
  const embodiedNodesBySerial = new Map<string, Set<string>>();
  /** Serials seen at tracked parents may carry a node containing the counted item. */
  const descendantCarrierSerials = new Set<string>();
  /** Earlier serial positions supply ancestry when a later definition establishes an embodiment. */
  const serialPositions = new Map<string, Map<string, InventoryStockPositionKey>>();
  /** Drain earlier positions only on the serial's first ancestor activation. */
  const drainedSerialParents = new Set<string>();

  /** Queue a resource posting list without repeating earlier reads. */
  function enqueueKey(key: string): void {
    if (queuedKeys.has(key)) return;
    queuedKeys.add(key);
    pendingKeys.push(key);
  }
  /** Serial dependencies follow the whole resource; loose funding remains an exact row. */
  function stockKey(position: InventoryStockPositionKey): string {
    return position.serialId === undefined
      ? inventoryPositionHistoryKey(inventoryStockPositionIdentity(position))
      : inventorySerialEventKey(inventorySerialIdentity(position.itemId, position.serialId));
  }
  /** Activate a retained destination without recursively following its incoming routes. */
  function activateDestination(key: string): void {
    if (activeDestinationKeys.has(key)) return;
    activeDestinationKeys.add(key);
    pendingDestinationKeys.push(key);
  }
  /** Make incoming provenance discoverable even when its destination was read first. */
  function enqueueStockKey(key: string): void {
    if (requiredStockKeys.has(key)) return;
    requiredStockKeys.add(key);
    activateDestination(key);
    enqueueKey(key);
    if (key.startsWith("position:")) {
      for (const part of inventoryPositionHistoryKeys(key.slice("position:".length))) if (part !== key) enqueueKey(part);
    }
    const transfers = waitingTransfersByStockKey.get(key);
    waitingTransfersByStockKey.delete(key);
    for (const transferId of transfers ?? []) enqueueTransfer(transferId);
  }
  /** Retain an exact loose source or every position occupied by one serialized source. */
  function enqueueStockPosition(position: InventoryStockPositionKey): void {
    enqueueStockKey(stockKey(position));
  }
  /** Activate earlier carrier parents once; later rows activate in rememberPlacementDependencies. */
  function enqueueSerialParents(identity: string): void {
    if (drainedSerialParents.has(identity)) return;
    drainedSerialParents.add(identity);
    for (const position of serialPositions.get(identity)?.values() ?? []) {
      if (position.placementNodeId !== undefined) enqueueNode(position.placementNodeId, false);
    }
  }
  /** Promote one node to a potential descendant, or retain only its upward validation path. */
  function enqueueNode(nodeId: string, includeContents: boolean): void {
    if (includeContents && !descendantNodeIds.has(nodeId)) {
      descendantNodeIds.add(nodeId);
      pendingDescendantNodes.push(nodeId);
      enqueueKey(inventoryPlacementContentsKey(nodeId));
    }
    if (!ancestorNodeIds.has(nodeId)) {
      ancestorNodeIds.add(nodeId);
      pendingAncestorNodes.push(nodeId);
      enqueueKey("dep:placement-definition:" + nodeId);
      enqueueKey("dep:placement-edge:" + nodeId);
    }
  }
  /** A stock route through a tracked parent may move an embodied descendant without explicit edges. */
  function enqueueDescendantCarrier(identity: string): void {
    if (descendantCarrierSerials.has(identity)) return;
    descendantCarrierSerials.add(identity);
    enqueueStockKey(inventorySerialEventKey(identity));
    for (const nodeId of embodiedNodesBySerial.get(identity) ?? []) enqueueNode(nodeId, true);
  }
  /** The shared projector later decides exact membership at the physical observation cut. */
  function matchesPotentialCountPosition(position: InventoryStockPositionKey): boolean {
    return inventoryStockPositionMatchesNormalizedSelector(position, directSelector) &&
      (withinPlacementNodeIds === undefined ||
       (position.placementNodeId !== undefined && descendantNodeIds.has(position.placementNodeId)));
  }
  /** Keep a counted row or a row supplying its retained provenance. */
  function needsPosition(position: InventoryStockPositionKey): boolean {
    return requiredStockKeys.has(stockKey(position)) || matchesPotentialCountPosition(position);
  }
  /** Retain one structured lifecycle as a unit; its stages expose their own funding rows. */
  function enqueueTransfer(transferId: string): void {
    if (requiredTransferIds.has(transferId)) return;
    requiredTransferIds.add(transferId);
    pendingTransfers.push(transferId);
    enqueueKey(inventoryTransferEventKey(transferId));
  }
  /** Index each newly retained lifecycle stage so a later required row can activate the whole transfer. */
  function rememberTransfer(event: InventoryCommittedEvent): void {
    const transferId = event.transferLifecycle?.transferId;
    if (transferId === undefined) return;
    let positions = positionsByTransfer.get(transferId);
    if (positions === undefined) positionsByTransfer.set(transferId, positions = new Map());
    for (const { position } of event.stockEffects) {
      const key = stockKey(position);
      positions.set(key, position);
      if (requiredTransferIds.has(transferId)) {
        // New stages discovered after activation contribute any previously unseen funding rows.
        enqueueStockPosition(position);
      } else if (needsPosition(position)) {
        enqueueTransfer(transferId);
      } else {
        let transfers = waitingTransfersByStockKey.get(key);
        if (transfers === undefined) waitingTransfersByStockKey.set(key, transfers = new Set());
        transfers.add(transferId);
        const nodeId = position.placementNodeId;
        if (withinPlacementNodeIds !== undefined && nodeId !== undefined &&
            inventoryStockPositionMatchesNormalizedSelector(position, directSelector)) {
          let nodeTransfers = waitingTransfersByNode.get(nodeId);
          if (nodeTransfers === undefined) waitingTransfersByNode.set(nodeId, nodeTransfers = new Set());
          nodeTransfers.add(transferId);
        }
      }
    }
  }
  /** Cache ordinary embodiment evidence independently of discovery order. */
  function rememberEmbodiments(event: InventoryCommittedEvent): void {
    if (withinPlacementNodeIds === undefined) return;
    for (const definition of event.placementNodeDefinitions ?? []) {
      const embodiedBy = definition.embodiedBy;
      if (embodiedBy === undefined) continue;
      const identity = inventorySerialIdentity(embodiedBy.itemId, embodiedBy.serialId);
      let serials = embodiedSerialsByNode.get(definition.nodeId);
      if (serials === undefined) embodiedSerialsByNode.set(definition.nodeId, serials = new Set());
      serials.add(identity);
      let nodes = embodiedNodesBySerial.get(identity);
      if (nodes === undefined) embodiedNodesBySerial.set(identity, nodes = new Set());
      nodes.add(definition.nodeId);
      if (ancestorNodeIds.has(definition.nodeId)) {
        enqueueStockKey(inventorySerialEventKey(identity));
        enqueueSerialParents(identity);
      }
      if (descendantCarrierSerials.has(identity)) enqueueNode(definition.nodeId, true);
    }
  }
  /** Index each event's topology and serial positions once; later node roles activate only their own entries. */
  function rememberPlacementDependencies(event: InventoryCommittedEvent): void {
    if (withinPlacementNodeIds !== undefined) {
      for (const change of event.placementChanges ?? []) {
        for (const parentNodeId of [change.fromParentNodeId, change.toParentNodeId]) {
          if (parentNodeId === undefined) continue;
          if (descendantNodeIds.has(parentNodeId)) {
            enqueueNode(change.nodeId, true);
          } else {
            let children = waitingChildNodesByParent.get(parentNodeId);
            if (children === undefined) waitingChildNodesByParent.set(parentNodeId, children = new Set());
            children.add(change.nodeId);
          }
          if (ancestorNodeIds.has(change.nodeId)) {
            enqueueNode(parentNodeId, false);
          } else {
            let parents = waitingParentNodesByNode.get(change.nodeId);
            if (parents === undefined) waitingParentNodesByNode.set(change.nodeId, parents = new Set());
            parents.add(parentNodeId);
          }
        }
      }
    }
    for (const { position } of event.stockEffects) {
      if (position.serialId === undefined) continue;
      if (withinPlacementNodeIds === undefined) {
        if (matchesPotentialCountPosition(position)) enqueueStockPosition(position);
        continue;
      }
      const identity = inventorySerialIdentity(position.itemId, position.serialId);
      let positions = serialPositions.get(identity);
      if (positions === undefined) serialPositions.set(identity, positions = new Map());
      positions.set(inventoryStockPositionIdentity(position), position);
      const nodeId = position.placementNodeId;
      if (nodeId === undefined) continue;
      if (descendantNodeIds.has(nodeId)) {
        enqueueDescendantCarrier(identity);
      } else {
        let serials = waitingCarrierSerialsByNode.get(nodeId);
        if (serials === undefined) waitingCarrierSerialsByNode.set(nodeId, serials = new Set());
        serials.add(identity);
      }
      for (const embodiedNodeId of embodiedNodesBySerial.get(identity) ?? []) {
        if (ancestorNodeIds.has(embodiedNodeId)) {
          enqueueNode(nodeId, false);
          break;
        }
      }
    }
  }
  /** Index each immutable event's provenance routes once, then activate them by destination identity. */
  function admitProvenanceRoutes(event: InventoryCommittedEvent): void {
    for (const route of event.positiveLayerProvenanceTransfers ?? []) {
      const destinationKey = stockKey(route.to);
      if (inventoryStockPositionMatchesNormalizedSelector(route.to, directSelector)) {
        const nodeId = route.to.placementNodeId;
        if (withinPlacementNodeIds === undefined || (nodeId !== undefined && descendantNodeIds.has(nodeId))) {
          activateDestination(destinationKey);
        } else if (nodeId !== undefined) {
          // A later descendant promotion must discover routes admitted before that topology role existed.
          let destinations = waitingDestinationKeysByNode.get(nodeId);
          if (destinations === undefined) waitingDestinationKeysByNode.set(nodeId, destinations = new Set());
          destinations.add(destinationKey);
        }
      }
      if (activeDestinationKeys.has(destinationKey)) {
        enqueueStockPosition(route.from);
      } else {
        let waiting = waitingSourcesByDestination.get(destinationKey);
        if (waiting === undefined) waitingSourcesByDestination.set(destinationKey, waiting = []);
        waiting.push(route.from);
      }
    }
  }
  /** Admit ordinary facts once; indexed node and stock activation preserves later dependency discovery. */
  function addEvents(values: readonly InventoryCommittedEvent[]): void {
    for (const event of values) {
      if (events.has(event.eventId)) continue;
      if (event.stockEffects.length === 0 && event.correction === undefined && event.historicalRepair === undefined &&
          event.transferLifecycle === undefined && (event.placementChanges?.length ?? 0) === 0 &&
          (event.placementNodeDefinitions?.length ?? 0) === 0) continue;
      /** An edge subset of ordinary additive genealogy needs no unrelated graph history. */
      const additiveGenealogy = event.kind === InventoryEventKind.Transformation && event.traceabilityChanges.every(
        /** Non-genealogy changes retain their existing canonical history requirement. */
        (change) => change.action === InventoryTraceabilityRelationAction.Add && change.kind === InventoryTraceabilityRelationKind.Genealogy,
      );
      if (event.correction !== undefined || event.historicalRepair !== undefined ||
          (event.traceabilityChanges.length !== 0 && !additiveGenealogy) ||
          (event.positiveLayerProvenanceOverrides?.length ?? 0) !== 0 ||
          (event.kind !== InventoryEventKind.Opening && event.kind !== InventoryEventKind.Receipt &&
           event.kind !== InventoryEventKind.Issue && event.kind !== InventoryEventKind.Transfer &&
           event.kind !== InventoryEventKind.Reclassification && event.kind !== InventoryEventKind.RevisionTransition &&
           event.kind !== InventoryEventKind.Pack && event.kind !== InventoryEventKind.Unpack &&
           event.kind !== InventoryEventKind.Scrap && event.kind !== InventoryEventKind.CountAdjustment &&
           event.kind !== InventoryEventKind.Transformation && event.kind !== InventoryEventKind.Placement &&
           event.kind !== InventoryEventKind.PlacementNodeMetadata)) {
        throw new InventoryCountScopeUnavailableError();
      }
      events.set(event.eventId, event);
      rememberEmbodiments(event);
      rememberPlacementDependencies(event);
      rememberTransfer(event);
      admitProvenanceRoutes(event);
    }
  }

  for (const root of withinPlacementNodeIds ?? []) enqueueNode(root, true);
  if (exactPosition !== undefined) {
    enqueueStockPosition(exactPosition);
  } else if (withinPlacementNodeIds === undefined) {
    /** Preserve the existing indexed selector seed for direct count scopes. */
    const placements = selector.placementNodeIds ??
      (selector.placement?.kind === InventoryOptionalIdentityConstraintKind.Allowed ? selector.placement.valueIds : undefined);
    /** Public lot indexes retain the item-qualified identity. */
    const lots = selector.lotIds ??
      (selector.lot?.kind === InventoryOptionalIdentityConstraintKind.Allowed ? selector.lot.valueIds : undefined);
    /** Only finite serial identities map to the public serial index; None and Any keep their selector semantics. */
    const serials = selector.serialIds ??
      (selector.serial?.kind === InventoryOptionalIdentityConstraintKind.Allowed ? selector.serial.valueIds : undefined);
    /** Direct history uses all supported finite public resource filters. */
    const query: InventoryEventQuery = {
      /** Scope the seed to the declared item. */
      itemIds: [selector.itemId],
      /** Preserve any exact schema restriction from the declared selector. */
      ...(selector.itemRevisionIds === undefined ? {} : { itemRevisionIds: selector.itemRevisionIds }),
      /** Direct placements are indexable independently of hierarchy membership. */
      ...(placements === undefined ? {} : { placementNodeIds: placements }),
      /** Serial query identities retain their owning item. */
      ...(serials === undefined ? {} : { serials: serials.map(
        /** Qualify each requested serial by its stable item identity. */
        (serialId) => ({ itemId: selector.itemId, serialId })) }),
      /** Lot query identities retain their owning item. */
      ...(lots === undefined ? {} : { lots: lots.map(
        /** Qualify each requested lot by its stable item identity. */
        (lotId) => ({ itemId: selector.itemId, lotId })) }),
      /** Keep the existing page size for resource and public journal reads. */
      limit: 1_000,
    };
    /** Each public page remains bound to the captured journal head. */
    let cursor: string | undefined;
    do {
      const page = await storage.queryInventoryEvents({ ...query, ...(cursor === undefined ? {} : { cursor }) });
      if (page.throughRecordSequence !== recordSequence) throw new InventoryCountScopeChangedError();
      addEvents(page.events);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
  }
  /** Advance each resource and route-activation queue once as new dependencies append to them. */
  let nextResource = 0;
  /** Earlier destinations can activate after their event's posting list has finished. */
  let nextDestination = 0;
  /** Each activated transfer contributes its already retained row keys once. */
  let nextTransfer = 0;
  /** A descendant promotion activates earlier children, carriers, provenance and transfers once. */
  let nextDescendant = 0;
  /** An ancestor promotion activates earlier parent endpoints and embodied serial routes once. */
  let nextAncestor = 0;
  while (nextResource < pendingKeys.length || nextDestination < pendingDestinationKeys.length ||
         nextTransfer < pendingTransfers.length || nextDescendant < pendingDescendantNodes.length ||
         nextAncestor < pendingAncestorNodes.length) {
    // Close all known role, route and lifecycle activations before freezing the next resource frontier.
    // These internal push-only queues are dense; cursor reads narrow identities and still observe appended entries.
    while (nextDestination < pendingDestinationKeys.length || nextTransfer < pendingTransfers.length ||
           nextDescendant < pendingDescendantNodes.length || nextAncestor < pendingAncestorNodes.length) {
      /** Drain each ancestor while observing parents appended during activation. */
      for (let nodeId = pendingAncestorNodes[nextAncestor]; nodeId !== undefined; nodeId = pendingAncestorNodes[nextAncestor]) {
        nextAncestor += 1;
        const parents = waitingParentNodesByNode.get(nodeId);
        waitingParentNodesByNode.delete(nodeId);
        for (const parentNodeId of parents ?? []) enqueueNode(parentNodeId, false);
        for (const identity of embodiedSerialsByNode.get(nodeId) ?? []) {
          enqueueStockKey(inventorySerialEventKey(identity));
          enqueueSerialParents(identity);
        }
      }
      /** Drain each descendant promotion and its waiting physical dependencies once. */
      for (let nodeId = pendingDescendantNodes[nextDescendant]; nodeId !== undefined; nodeId = pendingDescendantNodes[nextDescendant]) {
        nextDescendant += 1;
        const children = waitingChildNodesByParent.get(nodeId);
        waitingChildNodesByParent.delete(nodeId);
        for (const childNodeId of children ?? []) enqueueNode(childNodeId, true);
        const serials = waitingCarrierSerialsByNode.get(nodeId);
        waitingCarrierSerialsByNode.delete(nodeId);
        for (const identity of serials ?? []) enqueueDescendantCarrier(identity);
        const destinations = waitingDestinationKeysByNode.get(nodeId);
        waitingDestinationKeysByNode.delete(nodeId);
        for (const key of destinations ?? []) activateDestination(key);
        const transfers = waitingTransfersByNode.get(nodeId);
        waitingTransfersByNode.delete(nodeId);
        for (const transferId of transfers ?? []) enqueueTransfer(transferId);
      }
      /** Resolve sources waiting on each newly activated destination. */
      for (let destinationKey = pendingDestinationKeys[nextDestination]; destinationKey !== undefined; destinationKey = pendingDestinationKeys[nextDestination]) {
        nextDestination += 1;
        const waiting = waitingSourcesByDestination.get(destinationKey);
        waitingSourcesByDestination.delete(destinationKey);
        for (const source of waiting ?? []) enqueueStockPosition(source);
      }
      /** Expand each newly activated transfer into its retained physical positions. */
      for (let transferId = pendingTransfers[nextTransfer]; transferId !== undefined; transferId = pendingTransfers[nextTransfer]) {
        nextTransfer += 1;
        for (const position of positionsByTransfer.get(transferId)?.values() ?? []) enqueueStockPosition(position);
      }
    }
    if (nextResource === pendingKeys.length) continue;
    /** Freeze this frontier for every page; dependencies found while reading enter the next frontier. */
    const resourceKeys = pendingKeys.slice(nextResource);
    nextResource = pendingKeys.length;
    /** Resource pagination preserves the same captured journal sequence across the complete closure. */
    let afterRecordSequence: number | undefined;
    do {
      const page = await storage.queryInventoryEventsByResourceKeys({
        /** Union postings return one immutable fact even when a wide operation touches many frontier keys. */
        resourceKeys,
        ...(afterRecordSequence === undefined ? {} : { afterRecordSequence }),
        /** Match the public seed page size. */
        limit: 1_000,
      });
      if (page.throughRecordSequence !== recordSequence) throw new InventoryCountScopeChangedError();
      addEvents(page.events);
      afterRecordSequence = page.nextAfterRecordSequence;
    } while (afterRecordSequence !== undefined);
  }
  /** Preserve physical timestamps and durable order for the shared occurrence-cut reducer. */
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
