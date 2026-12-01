import type { InventoryEventDraft, InventoryCommittedEvent } from "./events.js";
import {
  inventoryEventDependencyKeys,
} from "./event-query.js";
import type { InventoryProjectionState } from "./projection.js";
import {
  inventoryStorageSupportsEventQuery,
  type InventoryDurableStorage,
} from "./storage.js";

/** Inputs for loading one transitive event/resource component from an indexed adapter. */
export interface LoadInventoryHistoricalDependenciesInput {
  /** Durable adapter, optionally exposing internal resource event indexes. */
  readonly storage: InventoryDurableStorage;
  /** Published projection/head the returned component must match. */
  readonly projection: InventoryProjectionState;
  /** Proposed/root assertions whose touched resources seed the closure. */
  readonly seedEvents: readonly InventoryEventDraft[];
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
  assertionIds = [],
  proposedAssertionIds = [],
  afterEventIds = [],
  reverseAnchorEventIds = [],
}: LoadInventoryHistoricalDependenciesInput): Promise<
  readonly InventoryCommittedEvent[] | undefined
> {
  if (!inventoryStorageSupportsEventQuery(storage)) return undefined;
  /** Dependency keys waiting for a scoped journal query. */
  const pendingKeys = new Set<string>();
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
