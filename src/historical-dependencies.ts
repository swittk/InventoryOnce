import type { InventoryCatalog } from "./catalog.js";
import { InventoryCatalogRevisionConflictError, type InventoryCatalogKey } from "./keyed-catalog-contract.js";
import {
  inventoryCatalogKeysForEvents,
  captureInventoryScopedCatalog,
  type InventoryScopedCatalogContext,
  inventoryCatalogForCapturedWorld,
  inventoryPublicationHeadsMatch,
  inventoryStorageSupportsKeyedCatalog,
} from "./scoped-catalog-context.js";
import { hasRepairBetween, replayInventoryHistoricalBalances } from "./historical-balance.js";
import type { InventoryHistoricalChange, InventoryHistoricalSource } from "./historical-replay.js";
import type { InventoryWorldState } from "./world.js";
import type { InventoryEventDraft, InventoryCommittedEvent } from "./events.js";
import {
  inventoryAssertionEventKey,
  inventoryDefinitionUsersKey,
  inventoryDisplacedDependencyKey,
  inventoryEventDependencyKeys,
  inventoryRelatedEventKey,
} from "./event-query.js";
import type { InventoryDeficitPolicy, InventoryProjectionState } from "./projection.js";
import type { InventorySegmentedResourceEventPage } from "./segmented-journal.js";
import {
  inventoryStorageSupportsEventQuery,
  type InventoryDurableStorage,
  type InventoryEventQueryStorageCapability,
  type InventoryOnceReadSnapshot,
} from "./storage.js";

/** The same application configuration supplies both indexed and complete history. */
interface InventoryHistoricalReader {
  /** Publication and immutable journal owner. */
  readonly storage: InventoryDurableStorage;
  /** Only an empty publication may use application-provided bootstrap definitions. */
  readonly configuredCatalog?: InventoryCatalog;
  /** Whether a newly exposed shortage may become current truth. */
  readonly deficitPolicy: InventoryDeficitPolicy;
}

/** Exact authoring definitions bound to one publication. */
interface InventoryHistoricalContext extends InventoryScopedCatalogContext {
  /** Present when a coordinator or a canonical adapter already supplied the complete world. */
  readonly projection?: InventoryProjectionState;
}

/** History and definitions that may be used together for one preview or fenced publication. */
export interface InventoryHistoricalPlanningContext extends Omit<InventoryHistoricalContext, "projection"> {
  /** Complete published history, its transitive indexed component, or an already compared plain edit. */
  readonly history: InventoryHistoricalSource;
  /** Present only when the planner compared compact balance movements after this sequence. */
  readonly afterRecordSequence?: number;
}

/** Journal keys for the same declaration on preview, native commit and coordinator retry. */
export type InventoryHistoricalDependencies = Omit<LoadInventoryHistoricalDependenciesInput, "storage" | "projection"> & {
  /** Active defaults and package owners selected by the author's typed plans. */
  readonly catalogKeys: readonly InventoryCatalogKey[];
  /** Exact proposal, compared through its own balances whenever nothing else can depend on it. */
  readonly change: InventoryHistoricalChange;
  /** Reuse the initial lookup until the published head changes. */
  readonly authored?: InventoryScopedCatalogContext;
};

/** Preserve the coordinator's exact world through every step of a canonical planning attempt. */
export function inventoryHistoricalContextFromWorld(
  reader: Pick<InventoryHistoricalReader, "configuredCatalog">,
  world: InventoryWorldState
): InventoryHistoricalContext {
  const catalog = inventoryCatalogForCapturedWorld(world, reader.configuredCatalog);
  return {
    head: { worldRevision: world.revision, recordSequence: world.projection.lastRecordSequence, catalogRoot: world.catalogCommitment },
    catalog,
    /** The coordinator already captured the complete definitions. */
    catalogForKeys: async () => catalog,
    projection: world.projection,
  };
}

/** Resolve synchronous callback definitions without replaying unrelated journal or stock rows. */
export async function captureInventoryHistoricalContext(
  reader: Pick<InventoryHistoricalReader, "storage" | "configuredCatalog">,
  snapshot?: InventoryOnceReadSnapshot,
): Promise<InventoryHistoricalContext> {
  const { storage, configuredCatalog } = reader;
  if (inventoryStorageSupportsKeyedCatalog(storage) && inventoryStorageSupportsEventQuery(storage))
    return captureInventoryScopedCatalog({
      storage, keys: [], requireStockFence: false, ...(snapshot && { snapshot }),
      ...(configuredCatalog === undefined ? {} : { configuredCatalog }),
    });
  return inventoryHistoricalContextFromWorld(reader, await storage.readWorld());
}

/** Retry indexed closure acquisition against a fresh head without invoking application code twice. */
export async function prepareInventoryHistoricalReplay(
  reader: InventoryHistoricalReader,
  dependencies: InventoryHistoricalDependencies,
  captured?: InventoryHistoricalContext
): Promise<InventoryHistoricalPlanningContext> {
  const { storage } = reader;
  for (let attempt = 0; attempt < 8; attempt++) {
    const context: InventoryHistoricalContext = (attempt === 0 ? captured ?? dependencies.authored : undefined) ??
      await captureInventoryHistoricalContext(reader);
    const { head, projection } = context;
    const balances = await replayInventoryHistoricalBalances({
      storage, head, change: dependencies.change, deficitPolicy: reader.deficitPolicy,
    });
    const retainedEvents = balances?.historyEvents ?? await loadInventoryHistoricalDependencies({
      storage, projection: { lastRecordSequence: head.recordSequence }, ...dependencies,
    });
    if (retainedEvents === undefined) {
      if (projection) return { ...context, history: { projection } };
      continue;
    }
    try {
      const catalog = await context.catalogForKeys([
        ...dependencies.catalogKeys,
        ...inventoryCatalogKeysForEvents([...dependencies.seedEvents, ...retainedEvents]),
      ]);
      if (!projection && (!inventoryStorageSupportsKeyedCatalog(storage) ||
          !inventoryPublicationHeadsMatch(head, await storage.readSegmentedStockHead()))) continue;
      return { ...context, catalog, ...(balances && { afterRecordSequence: balances.afterRecordSequence }), history: {
        projection: { lastRecordSequence: head.recordSequence }, historyEvents: retainedEvents,
        ...(balances === undefined ? {} : { replayed: balances.replayed }),
      } };
    } catch (error) {
      if (!(error instanceof InventoryCatalogRevisionConflictError)) throw error;
    }
  }
  throw new Error("Historical inventory planning could not capture one published revision.");
}

/** Inputs for loading one transitive event/resource component from an indexed adapter. */
export interface LoadInventoryHistoricalDependenciesInput {
  /** Durable adapter, optionally exposing internal resource event indexes. */
  readonly storage: InventoryDurableStorage;
  /** Published projection/head the returned component must match. */
  readonly projection: Pick<InventoryProjectionState, "lastRecordSequence">;
  /** Proposed/root assertions whose touched resources seed the closure. */
  readonly seedEvents: readonly InventoryEventDraft[];
  /** Known retained posting lists when a reader starts from a scope instead of a proposed event. */
  readonly resourceKeys?: readonly string[];
  /** Omitted assertion identities whose envelopes and reverse anchors seed the closure. */
  readonly assertionIds?: readonly string[];
  /** Proposed assertion identities whose active use must be checked across stock pools. */
  readonly proposedAssertionIds?: readonly string[];
  /** Explicit anchor event identities whose containing envelopes seed the closure. */
  readonly afterEventIds?: readonly string[];
  /** Removed or corrected event identities whose reverse anchored dependents must also be loaded. */
  readonly reverseAnchorEventIds?: readonly string[];
  /** Edit to replay in physical order. Absent when the caller only needs the retained facts. */
  readonly change?: InventoryHistoricalChange;
}

/** Definitions reached by one closure step, and the late entries already read. */
interface FindReorderedDefinitionUsersInput {
  /** Finds facts by the definitions replay orders them with. */
  readonly storage: InventoryEventQueryStorageCapability;
  /** Dependency keys reached by this step. */
  readonly dependencyKeys: readonly string[];
  /** Late entries never decide the answer, so each is read once. */
  readonly repairSequences: Set<number>;
}

/** Posting keys for all users of each placement or lot where an ordinary fact was recorded after a physically later one. */
async function findReorderedDefinitionUsers({
  storage, dependencyKeys, repairSequences,
}: FindReorderedDefinitionUsersInput): Promise<readonly string[]> {
  /** Definitions without an out-of-order fact so far. */
  const unmatched = new Map<string, string>();
  for (const key of dependencyKeys) {
    const usersKey = inventoryDefinitionUsersKey(key);
    if (usersKey !== undefined) unmatched.set(key, usersKey);
  }
  const matched: string[] = [];
  let afterRecordSequence: number | undefined = 0;
  while (unmatched.size !== 0 && afterRecordSequence !== undefined) {
    const resourceKeys: string[] = [];
    for (const key of unmatched.keys()) resourceKeys.push(inventoryDisplacedDependencyKey(key));
    const page: InventorySegmentedResourceEventPage = await storage.queryInventoryEventsByResourceKeys({
      resourceKeys, afterRecordSequence, limit: 32, knownRecordSequences: repairSequences,
    });
    for (const event of page.events) {
      if (event.historicalRepair !== undefined) {
        // Late assertions already precede their own later facts.
        repairSequences.add(event.recordSequence);
        continue;
      }
      // A correction is also posted under its root's definitions, which its own body does not name.
      for (const key of event.correction === undefined ? inventoryEventDependencyKeys(event) : [...unmatched.keys()]) {
        const usersKey = unmatched.get(key);
        if (usersKey !== undefined) matched.push(usersKey);
        unmatched.delete(key);
      }
    }
    afterRecordSequence = page.nextAfterRecordSequence;
  }
  return matched;
}

/** Posting keys beside which a correction newly puts its own fact behind a later one. */
function correctedDefinitionUsers(root: InventoryEventDraft, replacement: InventoryEventDraft): readonly string[] {
  // An unchanged time and resource already has its posting.
  const retained = new Set(root.occurredAtEpochMs === replacement.occurredAtEpochMs ? inventoryEventDependencyKeys(root) : []);
  const users: string[] = [];
  for (const key of inventoryEventDependencyKeys(replacement)) {
    const usersKey = inventoryDefinitionUsersKey(key);
    if (usersKey !== undefined && !retained.has(key)) users.push(usersKey);
  }
  return users;
}

/**
 * Load every retained event transitively sharing one touched resource.
 * Undefined means the adapter lacks the optional capability or raced the supplied head;
 * callers then use the canonical complete-history fallback.
 */
export async function loadInventoryHistoricalDependencies({
  storage,
  projection,
  seedEvents,
  resourceKeys,
  assertionIds = [],
  proposedAssertionIds = [],
  afterEventIds = [],
  reverseAnchorEventIds = [],
  change,
}: LoadInventoryHistoricalDependenciesInput): Promise<
  readonly InventoryCommittedEvent[] | undefined
> {
  if (!inventoryStorageSupportsEventQuery(storage)) return undefined;
  /** Dependency keys waiting for a scoped journal query. */
  const pendingKeys = new Set<string>(resourceKeys);
  /** Retained assertions being removed, whose anchored dependents also need replay. */
  const omittedAssertionIds = new Set<string>(assertionIds);
  /** Changed event identities whose reverse anchor edges extend the closure. */
  const reverseTargets = new Set<string>(reverseAnchorEventIds);
  /** Only removal or correction needs reverse dependents beyond the ordinary resource closure. */
  const followReverseAnchors = reverseAnchorEventIds.length !== 0 || assertionIds.length !== 0;
  /** Reverse anchor edges found while loading the current dependency closure. */
  const dependentEventIdsByAnchor = new Map<string, Set<string>>();
  for (const event of seedEvents) {
    for (const key of inventoryEventDependencyKeys(event)) pendingKeys.add(key);
  }
  for (const assertionId of assertionIds) {
    pendingKeys.add(inventoryAssertionEventKey(assertionId));
  }
  for (const assertionId of proposedAssertionIds) {
    pendingKeys.add(inventoryAssertionEventKey(assertionId));
  }
  for (const afterEventId of afterEventIds) {
    pendingKeys.add(inventoryRelatedEventKey(afterEventId));
  }
  for (const eventId of reverseAnchorEventIds) {
    // Read the retained root and all corrections even when the replacement moves to another pool.
    pendingKeys.add(inventoryRelatedEventKey(eventId));
    pendingKeys.add("dep:anchored-to:" + eventId);
  }
  if (pendingKeys.size === 0) return [];
  const rootReplacement = change?.rootReplacement;
  /** Without a late assertion, replay keeps the recorded order. */
  const reorders = change !== undefined &&
    (rootReplacement === undefined || await hasRepairBetween(storage, -Infinity, Infinity));
  /** Late entries read by this walk. */
  const repairSequences = new Set<number>();
  /** Keys already queried so each dependency posting list is read once. */
  const queriedKeys = new Set<string>();
  /** Retained events deduplicated across overlapping dependency posting lists. */
  const events = new Map<string, InventoryCommittedEvent>();
  /** An event may satisfy several generations of dependency keys. Hydrate it only once. */
  const loadedSequences = new Set<number>();
  /** Enqueue one dependency key unless it was already queried in this closure walk. */
  function enqueueKey(key: string): void {
    if (!queriedKeys.has(key)) pendingKeys.add(key);
  }
  /** Close already-loaded reverse edges while querying each reached target for other envelopes. */
  function includeReverseTarget(eventId: string): void {
    const pendingEventIds = [eventId];
    while (pendingEventIds.length !== 0) {
      const nextEventId = pendingEventIds.pop();
      if (nextEventId === undefined || reverseTargets.has(nextEventId)) continue;
      reverseTargets.add(nextEventId);
      enqueueKey("dep:anchored-to:" + nextEventId);
      for (const dependentEventId of dependentEventIdsByAnchor.get(nextEventId) ?? []) {
        pendingEventIds.push(dependentEventId);
      }
    }
  }
  /** Index an envelope edge once and immediately follow it if its anchor is already reached. */
  function indexReverseEdge(anchorEventId: string, dependentEventId: string): void {
    let dependents = dependentEventIdsByAnchor.get(anchorEventId);
    if (dependents === undefined) {
      dependents = new Set<string>();
      dependentEventIdsByAnchor.set(anchorEventId, dependents);
    }
    dependents.add(dependentEventId);
    if (reverseTargets.has(anchorEventId)) includeReverseTarget(dependentEventId);
  }
  while (pendingKeys.size !== 0) {
    const batch = [...pendingKeys].filter(
      /** Keep only resource keys not already expanded. */
      (key) => !queriedKeys.has(key)
    );
    pendingKeys.clear();
    if (batch.length === 0) break;
    for (const key of batch) queriedKeys.add(key);
    // Replay orders facts that only share a placement or lot. Load them where one may change place.
    if (reorders) for (const key of await findReorderedDefinitionUsers({ storage, dependencyKeys: batch, repairSequences })) enqueueKey(key);
    let afterRecordSequence: number | undefined;
    do {
      const page = await storage.queryInventoryEventsByResourceKeys({
        resourceKeys: batch,
        knownRecordSequences: loadedSequences,
        ...(afterRecordSequence === undefined
          ? {}
          : { afterRecordSequence }),
        limit: 1_000,
      });
      if (page.throughRecordSequence !== projection.lastRecordSequence) {
        return undefined;
      }
      for (const event of page.events) {
        if (!events.has(event.eventId)) {
          events.set(event.eventId, event);
          loadedSequences.add(event.recordSequence);
          if (event.historicalRepair !== undefined) repairSequences.add(event.recordSequence);
          if (reorders && rootReplacement?.replacement !== undefined && event.eventId === rootReplacement.rootEventId) {
            for (const key of correctedDefinitionUsers(event, rootReplacement.replacement)) enqueueKey(key);
          }
          for (const key of inventoryEventDependencyKeys(event)) {
            // Every correction inherits its root's dependency postings. A hit on any
            // such posting already includes its root and successors. Explicit anchors,
            // omissions and replacement-to-root edges must still follow their own keys.
            if (key !== inventoryRelatedEventKey(event.eventId)) enqueueKey(key);
          }
          if (followReverseAnchors) {
            for (const assertion of event.historicalRepair?.assertions ?? []) {
              if (assertion.afterEventId !== undefined) {
                indexReverseEdge(assertion.afterEventId, assertion.event.eventId);
              }
              if (omittedAssertionIds.has(assertion.assertionId)) {
                includeReverseTarget(assertion.event.eventId);
              }
            }
            if (event.correction !== undefined) {
              indexReverseEdge(event.correction.correctsEventId, event.eventId);
              if (event.correctionReplacement !== undefined && event.correctionReplacement !== null) {
                indexReverseEdge(event.correction.correctsEventId, event.correctionReplacement.eventId);
              }
            }
          }
        }
      }
      afterRecordSequence = page.nextAfterRecordSequence;
    } while (afterRecordSequence !== undefined);
  }
  const result = [...events.values()];
  result.sort(
    /** Restore exact durable event order after indexed union traversal. */
    (left, right) => left.recordSequence - right.recordSequence
  );
  return result;
}
