import { inventoryEventWhereaboutsDiscoveryMembership } from "./whereabouts-membership.js";
import { inventoryIntentFingerprint } from "./canonical.js";
import { compareInventoryIdentityText } from "./ordering.js";
import {
  assertInventoryEpochMilliseconds,
  InventoryEventKind,
  InventoryTraceabilityRelationKind,
  type InventoryCommittedEvent,
  type InventoryEventDraft,
  type InventoryTraceabilityRelationChange,
} from "./events.js";
import {
  InventoryTraceabilityNodeKind,
  assertInventoryIdentity,
  inventoryLotIdentity,
  inventorySerialIdentity,
  inventoryStockPositionIdentity,
  inventoryTraceabilityNodeIdentity,
  type InventoryStockPositionKey,
  type InventoryTraceabilityNodeRef,
} from "./model.js";
import type { InventoryMeasurementVector } from "./measurements.js";
import { inventoryPositionHistoryKeys, inventoryPositionHistoryKey } from "./position-history.js";
import { inventoryTraceabilityRelationIdentity } from "./traceability.js";
import type { InventoryProjectionState } from "./projection.js";

/** Item-scoped serial filter for retained event history. */
export interface InventoryEventSerialRef {
  /** Stable item identity owning this serial namespace. */
  readonly itemId: string;
  /** Exact serial identity. */
  readonly serialId: string;
}

/** Item-scoped lot filter for retained event history. */
export interface InventoryEventLotRef {
  /** Stable item identity owning this lot namespace. */
  readonly itemId: string;
  /** Exact lot identity. */
  readonly lotId: string;
}

/** Durable ordering for retained-event pages. */
export enum InventoryEventQueryDirection {
  /** Oldest retained record first. */
  Ascending = "ascending",
  /** Newest retained record first. */
  Descending = "descending",
}

/** Indexed retained-event query in durable order. */
export interface InventoryEventQuery {
  /** Events touching any of these stable items. */
  readonly itemIds?: readonly string[];
  /** Events touching any of these immutable item revisions. */
  readonly itemRevisionIds?: readonly string[];
  /** Events touching any of these item-scoped serial identities. */
  readonly serials?: readonly InventoryEventSerialRef[];
  /** Events touching any of these item-scoped lot identities. */
  readonly lots?: readonly InventoryEventLotRef[];
  /** Events touching any of these placement nodes. */
  readonly placementNodeIds?: readonly string[];
  /** Direct-parent changes an event itself published for these nodes, excluding stock, child moves and moves embedded in a repair or correction. */
  readonly movedPlacementNodeIds?: readonly string[];
  /** Events touching any of these unresolved whereabouts cohorts. */
  readonly whereaboutsIds?: readonly string[];
  /** Top-level or embedded historical assertion kinds. */
  readonly kinds?: readonly InventoryEventKind[];
  /** Correction events whose retained root is in this set. */
  readonly correctsEventIds?: readonly string[];
  /** Match event/assertion occurrence at or after this physical time. */
  readonly occurredFromEpochMs?: number;
  /** Match event/assertion occurrence at or before this physical time. */
  readonly occurredThroughEpochMs?: number;
  /** Match durable records learned at or after this time. */
  readonly recordedFromEpochMs?: number;
  /** Match durable records learned at or before this time. */
  readonly recordedThroughEpochMs?: number;
  /** Inclusive durable sequence lower bound. */
  readonly recordSequenceFrom?: number;
  /** Inclusive durable sequence upper bound. */
  readonly recordSequenceThrough?: number;
  /** Durable traversal direction; defaults to ascending. */
  readonly direction?: InventoryEventQueryDirection;
  /** Opaque continuation cursor binding filters, direction, and the first page's journal head. */
  readonly cursor?: string;
  /** Maximum events returned; defaults to 100 and is capped at 1,000. */
  readonly limit?: number;
}

/** One durable-order retained-event page. */
export interface InventoryEventPage {
  /** Published/event-journal sequence visible to this query. */
  readonly throughRecordSequence: number;
  /** Exact retained events in the requested durable direction. */
  readonly events: readonly InventoryCommittedEvent[];
  /** Opaque stable-snapshot continuation cursor. */
  readonly nextCursor?: string;
}

/** Normalized query plus sets used by index-backed and fallback implementations. */
export interface NormalizedInventoryEventQuery {
  /** Validated stable item identities. */
  readonly itemIds: ReadonlySet<string> | undefined;
  /** Validated immutable item-revision identities. */
  readonly itemRevisionIds: ReadonlySet<string> | undefined;
  /** Validated collision-free item-scoped serial identities. */
  readonly serialIdentities: ReadonlySet<string> | undefined;
  /** Validated collision-free item-scoped lot identities. */
  readonly lotIdentities: ReadonlySet<string> | undefined;
  /** Validated placement-node identities. */
  readonly placementNodeIds: ReadonlySet<string> | undefined;
  /** Child nodes whose own placement edge changed. */
  readonly movedPlacementNodeIds: ReadonlySet<string> | undefined;
  /** Validated whereabouts cohort identities. */
  readonly whereaboutsIds: ReadonlySet<string> | undefined;
  /** Validated retained or embedded event kinds. */
  readonly kinds: ReadonlySet<InventoryEventKind> | undefined;
  /** Validated retained roots whose correction envelopes are requested. */
  readonly correctsEventIds: ReadonlySet<string> | undefined;
  /** Inclusive physical occurrence lower bound. */
  readonly occurredFromEpochMs?: number;
  /** Inclusive physical occurrence upper bound. */
  readonly occurredThroughEpochMs?: number;
  /** Inclusive durable record-time lower bound. */
  readonly recordedFromEpochMs?: number;
  /** Inclusive durable record-time upper bound. */
  readonly recordedThroughEpochMs?: number;
  /** Inclusive durable sequence lower bound before page-cursor application. */
  readonly recordSequenceFrom: number;
  /** Inclusive durable sequence upper bound before journal-head fencing. */
  readonly recordSequenceThrough?: number;
  /** Durable traversal direction. */
  readonly direction: InventoryEventQueryDirection;
  /** Exclusive prior-page sequence boundary decoded from one stable cursor. */
  readonly cursorBoundary?: number;
  /** Journal head frozen by the first page's cursor. */
  readonly cursorThroughRecordSequence?: number;
  /** Stable normalized filter fingerprint bound into every cursor. */
  readonly cursorFingerprint: string;
  /** Validated maximum page size. */
  readonly limit: number;
}

/** Prefix/version for opaque stable event-page cursors. */
const inventoryEventCursorPrefix = "inventory:event-query:v1:";

/** Decoded stable-page cursor payload. */
interface InventoryEventCursorPayload {
  /** Cursor schema version. */
  readonly version: 1;
  /** Durable traversal direction. */
  readonly direction: InventoryEventQueryDirection;
  /** Exclusive last sequence returned by the prior page. */
  readonly boundary: number;
  /** Journal head frozen by the first page. */
  readonly throughRecordSequence: number;
  /** Fingerprint of every filter/range/direction except page size. */
  readonly fingerprint: string;
}

/** Validate one public event query without performing storage work. */
export function normalizeInventoryEventQuery(
  query: InventoryEventQuery
): NormalizedInventoryEventQuery {
  const occurredFromEpochMs = normalizeOptionalEventEpoch(
    query.occurredFromEpochMs,
    "event query occurredFromEpochMs"
  );
  const occurredThroughEpochMs = normalizeOptionalEventEpoch(
    query.occurredThroughEpochMs,
    "event query occurredThroughEpochMs"
  );
  const recordedFromEpochMs = normalizeOptionalEventEpoch(
    query.recordedFromEpochMs,
    "event query recordedFromEpochMs"
  );
  const recordedThroughEpochMs = normalizeOptionalEventEpoch(
    query.recordedThroughEpochMs,
    "event query recordedThroughEpochMs"
  );
  if (
    occurredFromEpochMs !== undefined &&
    occurredThroughEpochMs !== undefined &&
    occurredFromEpochMs > occurredThroughEpochMs
  ) throw new Error("Event query occurrence-time range is reversed.");
  if (
    recordedFromEpochMs !== undefined &&
    recordedThroughEpochMs !== undefined &&
    recordedFromEpochMs > recordedThroughEpochMs
  ) throw new Error("Event query recorded-time range is reversed.");

  const direction = normalizeEventQueryDirection(query.direction);
  const recordSequenceFrom =
    normalizeOptionalEventSequence(
      query.recordSequenceFrom,
      "event query recordSequenceFrom"
    ) ?? 1;
  const recordSequenceThrough = normalizeOptionalEventSequence(
    query.recordSequenceThrough,
    "event query recordSequenceThrough"
  );
  if (
    recordSequenceThrough !== undefined &&
    recordSequenceFrom > recordSequenceThrough
  ) throw new Error("Event query durable-sequence range is reversed.");
  const limit = query.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 1_000) {
    throw new Error("Event query limit must be a positive safe integer at most 1,000.");
  }

  const itemIds = normalizeIdentitySet(query.itemIds, "event query itemId");
  const itemRevisionIds = normalizeIdentitySet(
    query.itemRevisionIds,
    "event query itemRevisionId"
  );
  const serialIdentities = normalizeSerialRefs(query.serials);
  const lotIdentities = normalizeLotRefs(query.lots);
  const placementNodeIds = normalizeIdentitySet(
    query.placementNodeIds,
    "event query placementNodeId"
  );
  const movedPlacementNodeIds = normalizeIdentitySet(
    query.movedPlacementNodeIds,
    "event query movedPlacementNodeId"
  );
  const whereaboutsIds = normalizeIdentitySet(
    query.whereaboutsIds,
    "event query whereaboutsId"
  );
  const kinds = normalizeEventKinds(query.kinds);
  const correctsEventIds = normalizeIdentitySet(
    query.correctsEventIds,
    "event query correctsEventId"
  );
  const cursorFingerprint = inventoryEventQueryFingerprint({
    itemIds,
    itemRevisionIds,
    serialIdentities,
    lotIdentities,
    placementNodeIds,
    movedPlacementNodeIds,
    whereaboutsIds,
    kinds,
    correctsEventIds,
    occurredFromEpochMs,
    occurredThroughEpochMs,
    recordedFromEpochMs,
    recordedThroughEpochMs,
    recordSequenceFrom,
    recordSequenceThrough,
    direction,
  });
  const cursor =
    query.cursor === undefined
      ? undefined
      : decodeInventoryEventCursor(query.cursor);
  const cursorBoundary = cursor?.boundary;
  if (
    cursor !== undefined &&
    (cursor.direction !== direction || cursor.fingerprint !== cursorFingerprint)
  ) {
    throw new Error(
      "Event query cursor does not match the query filters or direction."
    );
  }

  return {
    itemIds,
    itemRevisionIds,
    serialIdentities,
    lotIdentities,
    placementNodeIds,
    movedPlacementNodeIds,
    whereaboutsIds,
    kinds,
    correctsEventIds,
    ...(occurredFromEpochMs === undefined ? {} : { occurredFromEpochMs }),
    ...(occurredThroughEpochMs === undefined
      ? {}
      : { occurredThroughEpochMs }),
    ...(recordedFromEpochMs === undefined ? {} : { recordedFromEpochMs }),
    ...(recordedThroughEpochMs === undefined
      ? {}
      : { recordedThroughEpochMs }),
    recordSequenceFrom,
    ...(recordSequenceThrough === undefined
      ? {}
      : { recordSequenceThrough }),
    direction,
    ...(cursorBoundary === undefined ? {} : { cursorBoundary }),
    ...(cursor === undefined
      ? {}
      : { cursorThroughRecordSequence: cursor.throughRecordSequence }),
    cursorFingerprint,
    limit,
  };
}

/** Exact sequence iteration window for one page against a current append-only head. */
export interface InventoryEventQuerySequenceWindow {
  /** Journal head frozen by the first page. */
  readonly throughRecordSequence: number;
  /** First durable sequence probed in this page. */
  readonly firstRecordSequence: number;
  /** Inclusive terminal sequence in this direction. */
  readonly lastRecordSequence: number;
  /** Positive or negative one. */
  readonly step: 1 | -1;
}

/** Resolve stable page bounds without allowing later appends into a continuation. */
export function inventoryEventQuerySequenceWindow(
  query: NormalizedInventoryEventQuery,
  currentRecordSequence: number
): InventoryEventQuerySequenceWindow {
  if (!Number.isSafeInteger(currentRecordSequence) || currentRecordSequence < 0) {
    throw new Error("Event query journal head must be a non-negative safe integer.");
  }
  const frozenHead = query.cursorThroughRecordSequence ?? currentRecordSequence;
  if (frozenHead > currentRecordSequence) {
    throw new Error("Event query cursor is ahead of the current journal head.");
  }
  const upper = Math.min(
    query.recordSequenceThrough ?? frozenHead,
    frozenHead
  );
  if (query.direction === InventoryEventQueryDirection.Ascending) {
    return {
      throughRecordSequence: frozenHead,
      firstRecordSequence: Math.max(
        query.recordSequenceFrom,
        (query.cursorBoundary ?? 0) + 1
      ),
      lastRecordSequence: upper,
      step: 1,
    };
  }
  return {
    throughRecordSequence: frozenHead,
    firstRecordSequence: Math.min(
      upper,
      (query.cursorBoundary ?? upper + 1) - 1
    ),
    // Zero is a valid filter boundary, but persisted sequences start at one.
    lastRecordSequence: Math.max(1, query.recordSequenceFrom),
    step: -1,
  };
}

/** Borrow the selected immutable facts and bind the continuation to this publication. */
export function createInventoryEventPage(
  query: NormalizedInventoryEventQuery,
  currentRecordSequence: number,
  events: readonly InventoryCommittedEvent[],
  hasMore: boolean
): InventoryEventPage {
  const window = inventoryEventQuerySequenceWindow(query, currentRecordSequence);
  const last = events[events.length - 1];
  return {
    throughRecordSequence: window.throughRecordSequence,
    events,
    ...(hasMore && last !== undefined
      ? {
          nextCursor: encodeInventoryEventCursor({
            version: 1,
            direction: query.direction,
            boundary: last.recordSequence,
            throughRecordSequence: window.throughRecordSequence,
            fingerprint: query.cursorFingerprint,
          }),
        }
      : {}),
  };
}

/** Query one canonical projection without depending on object insertion order. */
export function queryInventoryProjectionEvents(
  projection: InventoryProjectionState,
  query: InventoryEventQuery
): InventoryEventPage {
  const normalized = normalizeInventoryEventQuery(query);
  const window = inventoryEventQuerySequenceWindow(
    normalized,
    projection.lastRecordSequence
  );
  const events: InventoryCommittedEvent[] = [];
  let hasMore = false;
  for (
    let sequence = window.firstRecordSequence;
    window.step === 1
      ? sequence <= window.lastRecordSequence
      : sequence >= window.lastRecordSequence;
    sequence += window.step
  ) {
    const eventId = projection.eventIdsBySequence[String(sequence)];
    const event = eventId === undefined ? undefined : projection.events[eventId];
    if (event === undefined || event.recordSequence !== sequence) {
      throw new Error(`Event query index disagrees at recordSequence ${sequence}.`);
    }
    if (!inventoryEventMatchesQuery(event, normalized)) continue;
    if (events.length === normalized.limit) {
      hasMore = true;
      break;
    }
    events.push(event);
  }
  return createInventoryEventPage(
    normalized,
    projection.lastRecordSequence,
    events,
    hasMore
  );
}

/** Return whether one retained envelope/event matches every normalized filter. */
export function inventoryEventMatchesQuery(
  event: InventoryCommittedEvent,
  query: NormalizedInventoryEventQuery
): boolean {
  if (event.recordSequence < query.recordSequenceFrom) return false;
  if (
    query.recordSequenceThrough !== undefined &&
    event.recordSequence > query.recordSequenceThrough
  ) return false;
  if (
    query.recordedFromEpochMs !== undefined &&
    event.recordedAtEpochMs < query.recordedFromEpochMs
  ) return false;
  if (
    query.recordedThroughEpochMs !== undefined &&
    event.recordedAtEpochMs > query.recordedThroughEpochMs
  ) return false;
  if (
    query.correctsEventIds !== undefined &&
    (event.correction === undefined ||
      !query.correctsEventIds.has(event.correction.correctsEventId))
  ) return false;
  const assertions = inventoryEventEffectiveAssertions(event);
  if (
    query.kinds !== undefined &&
    !inventoryEventEffectiveKinds(event).some(
      /** Match one top-level or embedded assertion kind. */
      (kind) => query.kinds!.has(kind)
    )
  ) return false;
  if (
    (query.occurredFromEpochMs !== undefined ||
      query.occurredThroughEpochMs !== undefined) &&
    !assertions.some(
      /** Match one top-level or embedded assertion occurrence interval. */
      (assertion) =>
        (query.occurredFromEpochMs === undefined ||
          assertion.occurredAtEpochMs >= query.occurredFromEpochMs) &&
        (query.occurredThroughEpochMs === undefined ||
          assertion.occurredAtEpochMs <= query.occurredThroughEpochMs)
    )
  ) return false;
  if (query.movedPlacementNodeIds !== undefined) {
    let moved = false;
    for (const change of event.placementChanges ?? []) {
      if (query.movedPlacementNodeIds.has(change.nodeId)) {
        moved = true;
        break;
      }
    }
    if (!moved) return false;
  }
  if (query.itemIds === undefined && query.itemRevisionIds === undefined &&
      query.serialIdentities === undefined && query.lotIdentities === undefined &&
      query.placementNodeIds === undefined && query.whereaboutsIds === undefined) return true;
  const keys = new Set<string>();
  if (query.whereaboutsIds !== undefined) {
    for (const whereaboutsId of event.historicalImpact?.whereaboutsIds ?? []) {
      keys.add(inventoryWhereaboutsEventKey(whereaboutsId));
    }
  }
  // Admitted provenance transfers name the same endpoints already present in stock effects.
  for (const assertion of assertions) collectOneEventResourceKeys(assertion, keys, query);
  if (!matchesResourceGroup(keys, query.itemIds, inventoryItemEventKey)) return false;
  if (!matchesResourceGroup(keys, query.itemRevisionIds, inventoryRevisionEventKey)) return false;
  if (!matchesResourceGroup(keys, query.serialIdentities, inventorySerialEventKey)) return false;
  if (!matchesResourceGroup(keys, query.lotIdentities, inventoryLotEventKey)) return false;
  if (!matchesResourceGroup(keys, query.placementNodeIds, inventoryPlacementEventKey)) return false;
  if (!matchesResourceGroup(keys, query.whereaboutsIds, inventoryWhereaboutsEventKey)) return false;
  return true;
}

/** UTC days are independent of host timezone, including times before the epoch. */
const dayMs = 86_400_000;

/** Complete blocks let very long intervals stay indexed without one key per day. */
const blockDays = 1024;

/** Post a timestamp under its UTC day and its containing block. */
export function inventoryEventTimeKeys(epochMs: number, recorded = false): readonly string[] {
  const day = Math.floor(epochMs / dayMs);
  const prefix = recorded ? "recorded-" : "occurred-";
  return [prefix + "day:" + day, prefix + "block:" + Math.floor(day / blockDays)];
}

/** Cover the inclusive interval exactly in days, using blocks only for complete interior spans. */
export function inventoryEventDayKeys(from: number, through: number, recorded = false): string[] {
  const last = Math.floor(through / dayMs);
  const prefix = recorded ? "recorded-" : "occurred-";
  const keys: string[] = [];
  for (let day = Math.floor(from / dayMs); day <= last;) {
    if (day % blockDays === 0 && last - day >= blockDays - 1) {
      keys.push(prefix + "block:" + day / blockDays);
      day += blockDays;
    } else keys.push(prefix + "day:" + day++);
  }
  return keys;
}

/** Index keys grouped by independently intersected public query dimensions. */
export function inventoryEventQueryResourceKeyGroups(
  query: NormalizedInventoryEventQuery
): readonly ReadonlySet<string>[] {
  const groups: ReadonlySet<string>[] = [];
  pushResourceGroup(groups, query.itemIds, inventoryItemEventKey);
  pushResourceGroup(groups, query.itemRevisionIds, inventoryRevisionEventKey);
  pushResourceGroup(groups, query.serialIdentities, inventorySerialEventKey);
  pushResourceGroup(groups, query.lotIdentities, inventoryLotEventKey);
  pushResourceGroup(groups, query.placementNodeIds, inventoryPlacementEventKey);
  pushResourceGroup(groups, query.movedPlacementNodeIds, inventoryPlacementEdgeKey);
  pushResourceGroup(groups, query.whereaboutsIds, inventoryWhereaboutsEventKey);
  return groups;
}

/** Generic journal posting for retained whereabouts evidence belonging to one item. */
export function inventoryWhereaboutsItemEventKey(itemId: string): string {
  return "whereabouts-item:" + itemId;
}

/** Generic journal posting for whereabouts evidence with one exact last-known placement. */
export function inventoryWhereaboutsLastPlacementEventKey(nodeId: string): string {
  return "whereabouts-last-placement:" + nodeId;
}

/** Journal posting for genealogy leaving one fully qualified traceability node. */
export function inventoryOutgoingGenealogyEventKey(node: InventoryTraceabilityNodeRef): string {
  return "genealogy-outgoing:" + inventoryTraceabilityNodeIdentity(node);
}

/** Exact stable resource keys touched by an event or embedded historical assertions. */
export function inventoryEventResourceKeys(
  event: InventoryEventDraft
): readonly string[] {
  const keys = new Set<string>([inventoryRelatedEventKey(event.eventId)]);
  // Cohort discovery excludes ordinary item stock history and unrelated cohorts in a wide event.
  /** Writer postings need both discovery dimensions from the same retained evidence. */
  const membership = inventoryEventWhereaboutsDiscoveryMembership(event);
  if (membership.itemIdsByWhereaboutsId.size || event.historicalImpact?.whereaboutsIds.length)
    keys.add("whereabouts-history");
  for (const [whereaboutsId, itemIds] of membership.itemIdsByWhereaboutsId) {
    // The same public posting covers stock and provenance-only evidence for the exact cohort.
    keys.add(inventoryWhereaboutsEventKey(whereaboutsId));
    for (const itemId of itemIds) keys.add(inventoryWhereaboutsItemEventKey(itemId));
  }
  for (const nodeIds of membership.lastPlacementNodeIdsByWhereaboutsId.values()) {
    for (const nodeId of nodeIds) keys.add(inventoryWhereaboutsLastPlacementEventKey(nodeId));
  }
  for (const assertion of event.historicalRepair?.assertions ?? []) {
    keys.add(inventoryAssertionEventKey(assertion.assertionId));
  }
  for (const assertionId of event.historicalRepair?.omittedAssertionIds ?? []) {
    keys.add(inventoryAssertionEventKey(assertionId));
  }
  for (const whereaboutsId of event.historicalImpact?.whereaboutsIds ?? []) {
    keys.add(inventoryWhereaboutsEventKey(whereaboutsId));
  }
  for (const assertion of inventoryEventEffectiveAssertions(event)) {
    for (const key of inventoryEventTimeKeys(assertion.occurredAtEpochMs)) keys.add(key);
    collectOneEventResourceKeys(assertion, keys);
  }
  const result = [...keys];
  result.sort(compareInventoryIdentityText);
  return result;
}

/** Exact event kinds visible through public retained-history matching. */
export function inventoryEventEffectiveKinds(
  event: InventoryEventDraft
): readonly InventoryEventKind[] {
  const kinds = new Set<InventoryEventKind>();
  for (const assertion of inventoryEventEffectiveAssertions(event)) {
    kinds.add(assertion.kind);
  }
  return [...kinds].sort(compareInventoryIdentityText);
}

/** Envelope plus embedded ordinary assertions relevant to kind/time/resource matching. */
function inventoryEventEffectiveAssertions(
  event: InventoryEventDraft
): readonly InventoryEventDraft[] {
  return [
    event,
    ...(event.correctionReplacement === undefined ||
    event.correctionReplacement === null
      ? []
      : [event.correctionReplacement]),
    ...(event.historicalRepair?.assertions.map(
      /** Expose one embedded ordinary assertion to query matching. */
      (assertion) => assertion.event
    ) ?? []),
  ];
}

/** Add the requested public resource dimensions, or every journal key when no query is supplied. */
function collectPositionResourceKeys(
  position: InventoryStockPositionKey,
  itemRevisionId: string,
  keys: Set<string>,
  query?: NormalizedInventoryEventQuery,
  delta?: InventoryMeasurementVector,
  kind?: InventoryEventKind,
): void {
  if (query === undefined || query.itemIds !== undefined) keys.add(inventoryItemEventKey(position.itemId));
  if (query === undefined || query.itemRevisionIds !== undefined) keys.add(inventoryRevisionEventKey(itemRevisionId));
  if (query === undefined) keys.add(inventoryPositionHistoryKey(inventoryStockPositionIdentity(position), delta, kind));
  if ((query === undefined || query.serialIdentities !== undefined) && position.serialId !== undefined) {
    keys.add(inventorySerialEventKey(inventorySerialIdentity(position.itemId, position.serialId)));
  }
  if ((query === undefined || query.lotIdentities !== undefined) && position.lotId !== undefined) {
    keys.add(inventoryLotEventKey(inventoryLotIdentity(position.itemId, position.lotId)));
  }
  if (query === undefined || query.placementNodeIds !== undefined) {
    if (position.placementNodeId !== undefined) keys.add(inventoryPlacementEventKey(position.placementNodeId));
    if (position.lastPlacementNodeId !== undefined) keys.add(inventoryPlacementEventKey(position.lastPlacementNodeId));
  }
  if ((query === undefined || query.whereaboutsIds !== undefined) && position.whereaboutsId !== undefined) {
    keys.add(inventoryWhereaboutsEventKey(position.whereaboutsId));
  }
  if (query === undefined && position.transferId !== undefined) keys.add(inventoryTransferEventKey(position.transferId));
}

/** Collect directly named resources, restricting query work to dimensions used by the matcher. */
function collectOneEventResourceKeys(
  event: InventoryEventDraft,
  keys: Set<string>,
  query?: NormalizedInventoryEventQuery,
): void {
  for (const effect of event.stockEffects) {
    collectPositionResourceKeys(effect.position, effect.itemRevisionId, keys, query, effect.measurementsDelta, event.kind);
  }
  for (const override of event.positiveLayerProvenanceOverrides ?? []) {
    collectPositionResourceKeys(override.position, override.position.itemRevisionId, keys, query);
  }
  // An edit can change only the scale of a balance, leaving no stock effect to name it.
  for (const { key } of event.historicalImpact?.restatedPositions ?? []) {
    collectPositionResourceKeys(key, key.itemRevisionId, keys, query);
  }
  if (query === undefined && event.transferLifecycle !== undefined) {
    keys.add(inventoryTransferEventKey(event.transferLifecycle.transferId));
  }
  if (query === undefined || query.placementNodeIds !== undefined) {
    for (const change of event.placementChanges ?? []) {
      keys.add(inventoryPlacementEventKey(change.nodeId));
      if (change.fromParentNodeId !== undefined) keys.add(inventoryPlacementEventKey(change.fromParentNodeId));
      if (change.toParentNodeId !== undefined) keys.add(inventoryPlacementEventKey(change.toParentNodeId));
    }
  }
  if (query === undefined || query.placementNodeIds !== undefined || query.itemIds !== undefined || query.serialIdentities !== undefined) {
    for (const definition of event.placementNodeDefinitions ?? []) {
      if (query === undefined || query.placementNodeIds !== undefined) keys.add(inventoryPlacementEventKey(definition.nodeId));
      if (definition.embodiedBy !== undefined) {
        if (query === undefined || query.itemIds !== undefined) keys.add(inventoryItemEventKey(definition.embodiedBy.itemId));
        if (query === undefined || query.serialIdentities !== undefined) {
          keys.add(inventorySerialEventKey(inventorySerialIdentity(definition.embodiedBy.itemId, definition.embodiedBy.serialId)));
        }
      }
    }
  }
  if (query === undefined || query.itemIds !== undefined || query.lotIdentities !== undefined) {
    for (const definition of event.lotDefinitions ?? []) {
      if (query === undefined || query.itemIds !== undefined) keys.add(inventoryItemEventKey(definition.itemId));
      if (query === undefined || query.lotIdentities !== undefined) keys.add(inventoryLotEventKey(inventoryLotIdentity(definition.itemId, definition.lotId)));
    }
  }
  if (query === undefined) {
    for (const change of event.traceabilityChanges) {
      keys.add(inventoryTraceabilityRelationEventKey(change));
      keys.add(inventoryTraceabilityNodeEventKey(change.from));
      keys.add(inventoryTraceabilityNodeEventKey(change.to));
      if (change.from.kind === InventoryTraceabilityNodeKind.Lot && change.from.itemId !== undefined) keys.add(inventoryOutgoingLotEventKey(change.from.itemId));
      if (change.kind === InventoryTraceabilityRelationKind.Genealogy) keys.add(inventoryOutgoingGenealogyEventKey(change.from));
    }
    if (event.correction !== undefined) keys.add(inventoryRelatedEventKey(event.correction.correctsEventId));
  }
}

/** Retained outgoing links for all lots of one item, including removed links. */
export const inventoryOutgoingLotEventKey = (itemId: string): string => "trace-lot-item:" + itemId;

/** Index only the corrections and repairs that rewrite facts of one immutable item revision. */
export function inventoryRewrittenRevisionEventKey(itemRevisionId: string): string {
  return "dep:rewritten-revision:" + itemRevisionId;
}

/** Narrow keys requested while expanding one historical dependency closure. */
export function inventoryEventDependencyKeys(
  event: InventoryEventDraft
): readonly string[] {
  return inventoryEventDependencyKeysForMode(event, "query");
}

/** Keys one retained event provides to the dependency index. */
export function inventoryEventDependencyIndexKeys(
  event: InventoryEventDraft
): readonly string[] {
  return inventoryEventDependencyKeysForMode(event, "index");
}

/** One retained fact and the latest physical time recorded before it. */
interface InventoryEventAfterPrefix {
  /** Retained event. */
  readonly event: InventoryCommittedEvent;
  /** Greatest physical time in the journal before this event. */
  readonly occurrenceBound: number;
}

/** One appended event, with the fact it corrects. */
export interface InventoryDisplacedEventKeysInput extends InventoryEventAfterPrefix {
  /** Corrected root, required for a correction. */
  readonly root?: InventoryEventAfterPrefix;
}

/** Posting key for displaced facts using one replay resource. */
export const inventoryDisplacedDependencyKey = (dependencyKey: string): string => "displaced:" + dependencyKey;

/** Posting key for every fact replay orders by one shared definition. Undefined means the dependency key already finds them. */
export function inventoryDefinitionUsersKey(dependencyKey: string): string | undefined {
  const placement = "dep:placement-definition:";
  if (dependencyKey.startsWith(placement)) return inventoryPlacementEventKey(dependencyKey.slice(placement.length));
  const lot = "dep:lot-definition:";
  if (dependencyKey.startsWith(lot)) return inventoryLotEventKey(dependencyKey.slice(lot.length));
  return undefined;
}

/**
 * Resources of each fact retained behind a physically later one.
 * Only these can change place when a late assertion is replayed, so its planner need not read the facts in order.
 */
export function inventoryDisplacedEventKeys({ event, occurrenceBound, root }: InventoryDisplacedEventKeysInput): ReadonlySet<string> {
  const keys = new Set<string>();
  /** Post one displaced assertion with exactly the keys replay orders by. */
  const add = (asserted: InventoryEventDraft): void => {
    // Reordering depends on the position, regardless of measurement scale.
    for (const key of inventoryEventDependencyKeys(asserted))
      if (!key.startsWith("position:m:") && !key.startsWith("position:r:")) keys.add(inventoryDisplacedDependencyKey(key));
  };
  if (event.historicalRepair !== undefined) {
    for (const assertion of event.historicalRepair.assertions) {
      // An anchor chooses a place regardless of time.
      if (assertion.afterEventId !== undefined || assertion.event.occurredAtEpochMs < occurrenceBound) add(assertion.event);
    }
  } else if (root !== undefined) {
    const replacement = event.correctionReplacement;
    // The replacement keeps its root's place. Moving it later can displace the ordinary facts behind it.
    if (replacement && (replacement.occurredAtEpochMs < root.occurrenceBound ||
        replacement.occurredAtEpochMs > root.event.occurredAtEpochMs)) {
      add(root.event);
      add(replacement);
    }
  } else if (event.occurredAtEpochMs < occurrenceBound) add(event);
  return keys;
}

/** Keep stock-resource coupling narrow while joining referenced metadata/topology providers. */
function inventoryEventDependencyKeysForMode(
  event: InventoryEventDraft,
  mode: "query" | "index"
): readonly string[] {
  const keys = new Set<string>([inventoryRelatedEventKey(event.eventId)]);
  if (
    mode === "index" &&
    event.correctionReplacement !== undefined &&
    event.correctionReplacement !== null
  ) {
    keys.add(inventoryRelatedEventKey(event.correctionReplacement.eventId));
  }
  for (const assertion of event.historicalRepair?.assertions ?? []) {
    keys.add(inventoryAssertionEventKey(assertion.assertionId));
    if (mode === "index") {
      keys.add(inventoryRelatedEventKey(assertion.event.eventId));
    }
    if (assertion.afterEventId !== undefined) {
      // Consumers query the provider directly without indexing all siblings under dep:event:<anchor>,
      // while anchor deletions/omissions query dep:anchored-to:<anchor> explicitly.
      keys.add(mode === "index"
        ? "dep:anchored-to:" + assertion.afterEventId
        : inventoryRelatedEventKey(assertion.afterEventId));
    }
  }
  for (const assertionId of event.historicalRepair?.omittedAssertionIds ?? []) {
    keys.add(inventoryAssertionEventKey(assertionId));
  }
  if (mode === "index") {
    for (const whereaboutsId of event.historicalImpact?.whereaboutsIds ?? []) {
      keys.add("dep:whereabouts:" + whereaboutsId);
    }
  }
  /** Edits stay discoverable by revision even when their numeric stock effect is empty. */
  const rewritesHistory = mode === "index" && (event.correction !== undefined || event.historicalRepair !== undefined);
  for (const assertion of inventoryEventEffectiveAssertions(event)) {
    for (const effect of assertion.stockEffects) {
      if (rewritesHistory) keys.add(inventoryRewrittenRevisionEventKey(effect.itemRevisionId));
      addInventoryStockPositionDependencyKeys(
        keys,
        effect.itemRevisionId,
        effect.position,
        mode,
        effect.measurementsDelta,
        assertion.kind
      );
    }
    if (mode === "index") {
      for (const transfer of assertion.positiveLayerProvenanceTransfers ?? []) {
        if (transfer.from.whereaboutsId !== undefined) {
          keys.add("dep:whereabouts:" + transfer.from.whereaboutsId);
        }
        if (transfer.to.whereaboutsId !== undefined) {
          keys.add("dep:whereabouts:" + transfer.to.whereaboutsId);
        }
      }
    }
    for (const override of assertion.positiveLayerProvenanceOverrides ?? []) {
      addInventoryStockPositionDependencyKeys(
        keys,
        override.position.itemRevisionId,
        override.position,
        mode
      );
    }
    for (const { key } of assertion.historicalImpact?.restatedPositions ?? []) {
      addInventoryStockPositionDependencyKeys(keys, key.itemRevisionId, key, mode);
    }
    if (assertion.transferLifecycle !== undefined) {
      keys.add(inventoryTransferEventKey(assertion.transferLifecycle.transferId));
    }
    for (const change of assertion.placementChanges ?? []) {
      keys.add(inventoryPlacementEdgeKey(change.nodeId));
      keys.add("dep:placement-definition:" + change.nodeId);
      if (change.fromParentNodeId !== undefined) {
        keys.add("dep:placement-definition:" + change.fromParentNodeId);
        if (mode === "index") {
          keys.add(inventoryPlacementContentsKey(change.fromParentNodeId));
        }
      }
      if (change.toParentNodeId !== undefined) {
        keys.add("dep:placement-definition:" + change.toParentNodeId);
        if (mode === "index") {
          keys.add(inventoryPlacementContentsKey(change.toParentNodeId));
        }
      }
    }
    for (const definition of assertion.placementNodeDefinitions ?? []) {
      keys.add("dep:placement-definition:" + definition.nodeId);
      if (mode === "query") {
        keys.add(inventoryPlacementContentsKey(definition.nodeId));
      }
      if (definition.embodiedBy !== undefined) {
        keys.add(inventorySerialEventKey(inventorySerialIdentity(definition.embodiedBy.itemId, definition.embodiedBy.serialId)));
      }
    }
    for (const definition of assertion.lotDefinitions ?? []) {
      keys.add(
        "dep:lot-definition:" +
          inventoryLotIdentity(definition.itemId, definition.lotId)
      );
    }
    for (const change of assertion.traceabilityChanges) {
      keys.add(inventoryTraceabilityRelationEventKey(change));
      keys.add(inventoryTraceabilityNodeEventKey(change.from));
      keys.add(inventoryTraceabilityNodeEventKey(change.to));
    }
    if (assertion.correction !== undefined) {
      keys.add(inventoryRelatedEventKey(assertion.correction.correctsEventId));
    }
  }
  const result = [...keys];
  result.sort(compareInventoryIdentityText);
  return result;
}

/** Add dependency keys shared by stock effects, positive-layer provenance overrides and restated balances. */
function addInventoryStockPositionDependencyKeys(
  keys: Set<string>,
  itemRevisionId: string,
  position: InventoryStockPositionKey,
  mode: "query" | "index",
  delta?: InventoryMeasurementVector,
  kind?: InventoryEventKind,
): void {
  const identity = inventoryStockPositionIdentity(position);
  if (mode === "query") for (const key of inventoryPositionHistoryKeys(identity)) keys.add(key);
  else keys.add(inventoryPositionHistoryKey(identity, delta, kind));
  if (position.serialId !== undefined) {
    keys.add(inventorySerialEventKey(inventorySerialIdentity(position.itemId, position.serialId)));
  } else {
    keys.add(
      "dep:pool:" +
        JSON.stringify([
          itemRevisionId,
          position.placementNodeId ?? null,
          position.whereaboutsId ?? null,
        ])
    );
    if (position.lotId !== undefined) {
      keys.add(
        "dep:lot-stock:" +
          inventoryLotIdentity(position.itemId, position.lotId)
      );
    }
  }
  if (position.placementNodeId !== undefined && mode === "index") {
    keys.add(inventoryPlacementContentsKey(position.placementNodeId));
  }
  if (mode === "query") {
    if (position.lotId !== undefined) {
      keys.add(
        "dep:lot-definition:" +
          inventoryLotIdentity(position.itemId, position.lotId)
      );
    }
    if (position.placementNodeId !== undefined) {
      keys.add("dep:placement-definition:" + position.placementNodeId);
    }
    if (position.lastPlacementNodeId !== undefined) {
      keys.add("dep:placement-definition:" + position.lastPlacementNodeId);
    }
  }
  if (position.whereaboutsId !== undefined) {
    keys.add("dep:whereabouts:" + position.whereaboutsId);
  }
  if (position.transferId !== undefined) {
    keys.add(inventoryTransferEventKey(position.transferId));
  }
}

/*
 * Retained-event keys without a "dep:" prefix serve both direct reads and dependency replay, so each event is posted
 * once under them. A "dep:" key selects a different set of events from any direct key with a similar name: for example
 * "dep:whereabouts:" also finds a replacement's provenance, and "dep:lot-stock:" omits serialized stock.
 */
/** Find an event and every envelope that corrects, replaces or embeds it. */
export const inventoryRelatedEventKey = (eventId: string): string => "event:" + eventId;
/** Find every stage and stock effect of one transfer. */
export const inventoryTransferEventKey = (transferId: string): string => "transfer:" + transferId;
/** Find every addition and removal of one exact relation. */
const inventoryTraceabilityRelationEventKey = ({ kind, from, to }: InventoryTraceabilityRelationChange): string =>
  "relation:" + inventoryTraceabilityRelationIdentity(kind, from, to);
/** Find every relation change touching one node. */
const inventoryTraceabilityNodeEventKey = ({ kind, id }: InventoryTraceabilityNodeRef): string =>
  "trace-node:" + JSON.stringify([kind, id]);
/** Build one item resource-index key. */
export const inventoryItemEventKey = (value: string): string => "item:" + value;
/** Build one item-revision resource-index key. */
export const inventoryRevisionEventKey = (value: string): string => "revision:" + value;
/** Build one item-scoped serial resource-index key. */
export const inventorySerialEventKey = (value: string): string => "serial:" + value;
/** Build one item-scoped lot resource-index key. */
export const inventoryLotEventKey = (value: string): string => "lot:" + value;
/** Build the key of retained facts about stock or nodes directly inside one placement. */
export const inventoryPlacementContentsKey = (nodeId: string): string => "dep:placement-contents:" + nodeId;
/** Build one placement-node resource-index key. */
export const inventoryPlacementEventKey = (value: string): string => "placement:" + value;
/** Use the same direct edge posting for dependency replay and ordered move pages. */
function inventoryPlacementEdgeKey(nodeId: string): string {
  return "dep:placement-edge:" + nodeId;
}
/** Build one whereabouts-cohort resource-index key. */
export const inventoryWhereaboutsEventKey = (value: string): string => "whereabouts:" + value;
/** Build one embedded historical-assertion resource-index key. */
export const inventoryAssertionEventKey = (value: string): string => "assertion:" + value;

/** Inputs whose semantic identity is frozen into one continuation cursor. */
interface InventoryEventQueryFingerprintInput {
  /** Normalized stable item filters. */
  readonly itemIds: ReadonlySet<string> | undefined;
  /** Normalized immutable item-revision filters. */
  readonly itemRevisionIds: ReadonlySet<string> | undefined;
  /** Normalized item-scoped serial filters. */
  readonly serialIdentities: ReadonlySet<string> | undefined;
  /** Normalized item-scoped lot filters. */
  readonly lotIdentities: ReadonlySet<string> | undefined;
  /** Normalized placement-node filters. */
  readonly placementNodeIds: ReadonlySet<string> | undefined;
  /** Child nodes whose own placement edge changed. */
  readonly movedPlacementNodeIds: ReadonlySet<string> | undefined;
  /** Normalized whereabouts-cohort filters. */
  readonly whereaboutsIds: ReadonlySet<string> | undefined;
  /** Normalized retained or embedded event-kind filters. */
  readonly kinds: ReadonlySet<InventoryEventKind> | undefined;
  /** Normalized correction-root filters. */
  readonly correctsEventIds: ReadonlySet<string> | undefined;
  /** Inclusive physical-time lower bound. */
  readonly occurredFromEpochMs: number | undefined;
  /** Inclusive physical-time upper bound. */
  readonly occurredThroughEpochMs: number | undefined;
  /** Inclusive durable-record-time lower bound. */
  readonly recordedFromEpochMs: number | undefined;
  /** Inclusive durable-record-time upper bound. */
  readonly recordedThroughEpochMs: number | undefined;
  /** Inclusive durable-sequence lower bound. */
  readonly recordSequenceFrom: number;
  /** Inclusive durable-sequence upper bound. */
  readonly recordSequenceThrough: number | undefined;
  /** Durable traversal direction frozen into the cursor. */
  readonly direction: InventoryEventQueryDirection;
}

/** Normalize one optional traversal direction. */
function normalizeEventQueryDirection(
  value: InventoryEventQueryDirection | undefined
): InventoryEventQueryDirection {
  if (value === undefined) return InventoryEventQueryDirection.Ascending;
  if (
    value !== InventoryEventQueryDirection.Ascending &&
    value !== InventoryEventQueryDirection.Descending
  ) {
    throw new Error(`Event query contains unknown direction '${String(value)}'.`);
  }
  return value;
}

/** Freeze every filter/range/order field except page size into one stable digest. */
function inventoryEventQueryFingerprint(
  input: InventoryEventQueryFingerprintInput
): string {
  return inventoryIntentFingerprint([
    "inventory-event-query-cursor-v1",
    input.direction,
    sortedEventQueryValues(input.itemIds),
    sortedEventQueryValues(input.itemRevisionIds),
    sortedEventQueryValues(input.serialIdentities),
    sortedEventQueryValues(input.lotIdentities),
    sortedEventQueryValues(input.placementNodeIds),
    sortedEventQueryValues(input.movedPlacementNodeIds),
    sortedEventQueryValues(input.whereaboutsIds),
    sortedEventQueryValues(input.kinds),
    sortedEventQueryValues(input.correctsEventIds),
    input.occurredFromEpochMs ?? null,
    input.occurredThroughEpochMs ?? null,
    input.recordedFromEpochMs ?? null,
    input.recordedThroughEpochMs ?? null,
    input.recordSequenceFrom,
    input.recordSequenceThrough ?? null,
  ]);
}

/** Canonicalize one optional query set for cursor intent hashing. */
function sortedEventQueryValues<T extends string>(
  values: ReadonlySet<T> | undefined
): readonly string[] | null {
  if (values === undefined) return null;
  return [...values].sort(compareInventoryIdentityText);
}

/** Encode one validated stable page cursor without adapter-specific state. */
function encodeInventoryEventCursor(payload: InventoryEventCursorPayload): string {
  return inventoryEventCursorPrefix + encodeURIComponent(JSON.stringify(payload));
}

/** Decode and validate one opaque public continuation cursor. */
function decodeInventoryEventCursor(cursor: string): InventoryEventCursorPayload {
  if (!cursor.startsWith(inventoryEventCursorPrefix)) {
    throw new Error("Event query cursor is invalid.");
  }
  try {
    const value = JSON.parse(
      decodeURIComponent(cursor.slice(inventoryEventCursorPrefix.length))
    ) as Partial<InventoryEventCursorPayload>;
    if (
      value.version !== 1 ||
      (value.direction !== InventoryEventQueryDirection.Ascending &&
        value.direction !== InventoryEventQueryDirection.Descending) ||
      !Number.isSafeInteger(value.boundary) ||
      (value.boundary ?? -1) < 0 ||
      !Number.isSafeInteger(value.throughRecordSequence) ||
      (value.throughRecordSequence ?? -1) < 0 ||
      (value.boundary ?? 0) > (value.throughRecordSequence ?? -1) ||
      typeof value.fingerprint !== "string" ||
      value.fingerprint.length === 0
    ) {
      throw new Error("invalid cursor fields");
    }
    return value as InventoryEventCursorPayload;
  } catch {
    throw new Error("Event query cursor is invalid.");
  }
}

/** Validate one optional identity set. */
function normalizeIdentitySet(
  values: readonly string[] | undefined,
  label: string
): ReadonlySet<string> | undefined {
  if (values === undefined) return undefined;
  if (values.length === 0) throw new Error(label + " filter must be omitted instead of empty.");
  const result = new Set<string>();
  for (const value of values) {
    assertInventoryIdentity(value, label);
    result.add(value);
  }
  return result;
}

/** Normalize item-scoped serial references to collision-free identities. */
function normalizeSerialRefs(
  refs: readonly InventoryEventSerialRef[] | undefined
): ReadonlySet<string> | undefined {
  if (refs === undefined) return undefined;
  if (refs.length === 0) throw new Error("Event query serials must be omitted instead of empty.");
  const result = new Set<string>();
  for (const ref of refs) result.add(inventorySerialIdentity(ref.itemId, ref.serialId));
  return result;
}

/** Normalize item-scoped lot references to collision-free identities. */
function normalizeLotRefs(
  refs: readonly InventoryEventLotRef[] | undefined
): ReadonlySet<string> | undefined {
  if (refs === undefined) return undefined;
  if (refs.length === 0) throw new Error("Event query lots must be omitted instead of empty.");
  const result = new Set<string>();
  for (const ref of refs) result.add(inventoryLotIdentity(ref.itemId, ref.lotId));
  return result;
}

/** Normalize the closed event-kind set. */
function normalizeEventKinds(
  values: readonly InventoryEventKind[] | undefined
): ReadonlySet<InventoryEventKind> | undefined {
  if (values === undefined) return undefined;
  if (values.length === 0) throw new Error("Event query kinds must be omitted instead of empty.");
  const supported = new Set(Object.values(InventoryEventKind));
  const result = new Set<InventoryEventKind>();
  for (const value of values) {
    if (!supported.has(value)) throw new Error(`Event query contains unknown kind '${String(value)}'.`);
    result.add(value);
  }
  return result;
}

/** Validate one optional epoch. */
function normalizeOptionalEventEpoch(value: number | undefined, label: string): number | undefined {
  if (value !== undefined) assertInventoryEpochMilliseconds(value, label);
  return value;
}

/** Validate one optional non-negative durable sequence. */
function normalizeOptionalEventSequence(value: number | undefined, label: string): number | undefined {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new Error(label + " must be a non-negative safe integer.");
  }
  return value;
}

/** Check one optional indexed query group. */
function matchesResourceGroup(
  eventKeys: ReadonlySet<string>,
  values: ReadonlySet<string> | undefined,
  key: (value: string) => string
): boolean {
  if (values === undefined) return true;
  for (const value of values) if (eventKeys.has(key(value))) return true;
  return false;
}

/** Add one independently intersected key group. */
function pushResourceGroup(
  groups: ReadonlySet<string>[],
  values: ReadonlySet<string> | undefined,
  key: (value: string) => string
): void {
  if (values === undefined) return;
  groups.push(new Set([...values].map(key)));
}
