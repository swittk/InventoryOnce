import { inventoryCatalogFromSnapshot, type InventoryCatalog } from "./catalog.js";
import { InventoryCatalogRevisionConflictError } from "./keyed-catalog-contract.js";
import {
  inventoryCatalogBootstrapIsAvailable,
  inventoryCatalogForCapturedWorld,
  inventoryPublicationHeadsMatch,
  inventoryStorageSupportsKeyedCatalog,
} from "./scoped-catalog-context.js";
import type { InventoryHistoricalSource } from "./historical-replay.js";
import type { InventoryWorldState } from "./world.js";
import type { InventoryEventDraft, InventoryCommittedEvent } from "./events.js";
import {
  inventoryEventDependencyKeys,
} from "./event-query.js";
import type { InventoryProjectionState } from "./projection.js";
import {
  inventoryStorageSupportsEventQuery,
  type InventoryDurableStorage,
  type InventorySegmentedStockHead,
} from "./storage.js";

/** The same application configuration supplies both indexed and complete history. */
interface InventoryHistoricalReader {
  /** Publication and immutable journal owner. */
  readonly storage: InventoryDurableStorage;
  /** Only an empty publication may use application-provided bootstrap definitions. */
  readonly configuredCatalog?: InventoryCatalog;
}

/** Definitions used by the synchronous authoring callback and their exact publication. */
interface InventoryHistoricalContext {
  /** Stock revision, journal sequence and catalogue root captured together. */
  readonly head: InventorySegmentedStockHead;
  /** Complete definitions permit arbitrary typed authoring choices in one callback. */
  readonly catalog: InventoryCatalog;
  /** Present when a coordinator or a canonical adapter already supplied the complete world. */
  readonly projection?: InventoryProjectionState;
}

/** History and definitions that may be used together for one preview or fenced publication. */
export interface InventoryHistoricalPlanningContext extends Omit<InventoryHistoricalContext, "projection"> {
  /** Either the complete published history or its transitive indexed component. */
  readonly history: InventoryHistoricalSource;
}

/** Journal keys for the same declaration on preview, native commit and coordinator retry. */
export type InventoryHistoricalDependencies = Omit<LoadInventoryHistoricalDependenciesInput, "storage" | "projection">;

/** Retain at most one complete immutable catalogue per adapter across stock-only revisions. */
const historicalCatalogs = new WeakMap<InventoryDurableStorage, Pick<InventoryHistoricalContext, "head" | "catalog">>();

/** Preserve the coordinator's exact world through every step of a canonical planning attempt. */
export function inventoryHistoricalContextFromWorld(
  reader: InventoryHistoricalReader,
  world: InventoryWorldState
): InventoryHistoricalContext {
  return {
    head: { worldRevision: world.revision, recordSequence: world.projection.lastRecordSequence, catalogRoot: world.catalogCommitment },
    catalog: inventoryCatalogForCapturedWorld(world, reader.configuredCatalog),
    projection: world.projection,
  };
}

/** Resolve synchronous callback definitions without replaying unrelated journal or stock rows. */
export async function captureInventoryHistoricalContext(reader: InventoryHistoricalReader): Promise<InventoryHistoricalContext> {
  const { storage, configuredCatalog } = reader;
  if (storage.readInventoryCatalogSnapshot !== undefined && inventoryStorageSupportsKeyedCatalog(storage) &&
      inventoryStorageSupportsEventQuery(storage)) {
    const head = await storage.readSegmentedStockHead();
    if (configuredCatalog !== undefined && inventoryCatalogBootstrapIsAvailable(head.catalogRoot, head.recordSequence)) {
      return { head, catalog: configuredCatalog };
    }
    const cached = historicalCatalogs.get(storage);
    if (cached?.head.catalogRoot === head.catalogRoot) return { head, catalog: cached.catalog };
    try {
      const catalog = inventoryCatalogFromSnapshot(await storage.readInventoryCatalogSnapshot(head.catalogRoot));
      historicalCatalogs.set(storage, { head, catalog });
      return { head, catalog };
    } catch (error) {
      // Resolve a racing publication once through the complete reader before invoking application code.
      if (!(error instanceof InventoryCatalogRevisionConflictError)) throw error;
    }
  }
  return inventoryHistoricalContextFromWorld(reader, await storage.readWorld());
}

/** Fetch the connected journal component, falling back to one real snapshot on a publication race. */
export async function prepareInventoryHistoricalReplay(
  reader: InventoryHistoricalReader,
  dependencies: InventoryHistoricalDependencies,
  captured?: InventoryHistoricalContext
): Promise<InventoryHistoricalPlanningContext> {
  const { storage } = reader;
  const { head, catalog, projection } = captured ?? await captureInventoryHistoricalContext(reader);
  const retainedEvents = await loadInventoryHistoricalDependencies({
    storage, projection: { lastRecordSequence: head.recordSequence }, ...dependencies,
  });
  // An already captured canonical world remains authoritative even if the adapter has moved on.
  if (retainedEvents !== undefined && (projection !== undefined ||
      (inventoryStorageSupportsKeyedCatalog(storage) && inventoryPublicationHeadsMatch(head, await storage.readSegmentedStockHead())))) {
    return { head, catalog, history: { projection: { lastRecordSequence: head.recordSequence }, historyEvents: retainedEvents } };
  }
  if (projection !== undefined) return { head, catalog, history: { projection } };
  const world = await storage.readWorld();
  const current = inventoryHistoricalContextFromWorld(reader, world);
  return { head: current.head, catalog: current.catalog, history: { projection: world.projection } };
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
    pendingKeys.add("dep:assertion:" + assertionId);
  }
  for (const assertionId of proposedAssertionIds) {
    pendingKeys.add("dep:assertion:" + assertionId);
  }
  for (const afterEventId of afterEventIds) {
    pendingKeys.add("dep:event:" + afterEventId);
  }
  for (const eventId of reverseAnchorEventIds) {
    // Read the retained root and all corrections even when the replacement moves to another pool.
    pendingKeys.add("dep:event:" + eventId);
    pendingKeys.add("dep:anchored-to:" + eventId);
  }
  if (pendingKeys.size === 0) return [];
  /** Keys already queried so each dependency posting list is read once. */
  const queriedKeys = new Set<string>();
  /** Retained events deduplicated across overlapping dependency posting lists. */
  const events = new Map<string, InventoryCommittedEvent>();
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
    let afterRecordSequence: number | undefined;
    do {
      const page = await storage.queryInventoryEventsByResourceKeys({
        resourceKeys: batch,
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
          for (const key of inventoryEventDependencyKeys(event)) {
            enqueueKey(key);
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
