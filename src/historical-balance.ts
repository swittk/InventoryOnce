import { inventoryIntentFingerprint, inventoryMetadataFingerprint } from "./canonical.js";
import { createInventoryProjectionDelta, type InventoryProjectionDeltaState } from "./corrections.js";
import {
  InventoryEventKind,
  type InventoryCommittedEvent,
  type InventoryEventDraft,
  type InventoryStockEffect,
} from "./events.js";
import {
  inventoryAssertionEventKey, inventoryDisplacedDependencyKey, inventoryEventDependencyKeys, inventoryRelatedEventKey,
} from "./event-query.js";
import {
  InventoryHistoricalReplayConflictError,
  effectiveInventoryHistoryEvents,
  inventoryHistoricalConsequences,
  materializeInventoryHistoricalImpact,
  type InventoryHistoricalChange,
  type InventoryHistoricalOutcome,
  type InventoryPendingHistoricalAssertion,
} from "./historical-replay.js";
import {
  addInventoryMeasurements,
  inventoryMeasurementsAreZero,
  type InventoryMeasurementVector,
} from "./measurements.js";
import {
  addInventoryMeasurementTotals,
  inventoryMeasurementTotalsAreZero,
  inventoryMeasurementTotalsFromVector,
  materializeInventoryMeasurementTotals,
  type InventoryMeasurementTotals,
} from "./measurement-totals.js";
import { inventoryMeasurementsConflictingAxis } from "./measurement-balance.js";
import {
  inventoryStockPositionIdentity,
  type InventoryLotDefinition,
  type InventoryStockPosition,
  type InventoryStockPositionKey,
} from "./model.js";
import { emptyInventoryPlacementState } from "./placement.js";
import {
  inventoryMeasuredPositionKey, inventoryPositionHistoryKey, inventoryPositionHistoryKeys,
  inventoryStorageSupportsPositionHistory,
  type InventoryPositionHistoryEntry,
  type InventoryPositionHistoryStorageCapability,
  type InventoryPositionMovement,
} from "./position-history.js";
import type { InventoryDeficitPolicy } from "./projection.js";
import { InventoryQuantityRepresentationError } from "./quantity-storage.js";
import { inventoryPublicationHeadsMatch, inventoryStorageSupportsKeyedCatalog } from "./scoped-catalog-context.js";
import { inventoryStorageSupportsSegmentedMetadata } from "./segmented-metadata.js";
import { inventoryStorageSupportsSegmentedPositions } from "./segmented-state.js";
import { inventoryConservedArrivalCanSettleDeficit, inventoryReplayCanOmitConservedSourceAge } from "./stock-age.js";
import {
  inventoryStorageSupportsEventQuery,
  type InventoryDurableStorage,
  type InventoryEventQueryStorageCapability,
  type InventorySegmentedStockHead,
} from "./storage.js";
import type { InventorySegmentedResourceEventPage } from "./segmented-journal.js";
import { emptyInventoryTraceabilityState } from "./traceability.js";

/** One proposed edit and the exact publication it will be fenced against. */
export interface ReplayInventoryHistoricalBalancesInput {
  /** Durable adapter, optionally exposing compact position history. */
  readonly storage: InventoryDurableStorage;
  /** Publication every selected read must match. */
  readonly head: InventorySegmentedStockHead;
  /** Correction or late-history bundle being compared. */
  readonly change: InventoryHistoricalChange;
  /** Whether newly exposed fungible shortage may become current truth. */
  readonly deficitPolicy: InventoryDeficitPolicy;
}

/** A finished comparison and the retained events naming the edited assertions. */
export interface InventoryHistoricalBalanceReplay {
  /** Last publication that precedes the compared movements. */
  readonly afterRecordSequence: number;
  /** Corrected root and its earlier corrections, or the envelopes whose assertions are omitted. */
  readonly historyEvents: readonly InventoryCommittedEvent[];
  /** Current-state result, or the conflict which event creation must report. */
  readonly replayed: InventoryHistoricalOutcome | InventoryHistoricalReplayConflictError;
}

/**
 * Compare a plain quantity edit using only the balances it changes.
 * Other stock can depend on an edited balance only through conserved stock age, placement admission or an
 * explicit anchor. Undefined means one of those may apply, so the caller must replay connected history.
 */
export async function replayInventoryHistoricalBalances({
  storage, head, change, deficitPolicy,
}: ReplayInventoryHistoricalBalancesInput): Promise<InventoryHistoricalBalanceReplay | undefined> {
  if (!inventoryStorageSupportsPositionHistory(storage) || !inventoryStorageSupportsEventQuery(storage) ||
      !inventoryStorageSupportsSegmentedPositions(storage) || !inventoryStorageSupportsSegmentedMetadata(storage) ||
      !inventoryStorageSupportsKeyedCatalog(storage)) return undefined;
  const evidence = await readChangedAssertions(storage, change, head.recordSequence);
  if (evidence === undefined) return undefined;
  /** Every balance the edit can change, including one it stops using. */
  const positions = new Map<string, InventoryStockPositionKey>();
  /** Earliest physical time at which the two histories can differ. */
  let changesFromEpochMs = Infinity;
  for (const event of [...evidence.before, ...evidence.after]) {
    changesFromEpochMs = Math.min(changesFromEpochMs, event.occurredAtEpochMs);
    for (const { position } of event.stockEffects) positions.set(inventoryStockPositionIdentity(position), position);
  }
  if (positions.size === 0) return undefined;
  // Admission and retirement depend on stock elsewhere only when a node is closed or itself a stocked resource.
  for (const nodeId of new Set([...positions.values()].map(/** Read each shared placement once. */ (key) => key.placementNodeId))) {
    if (nodeId === undefined) continue;
    const node = await storage.readSegmentedPlacementNode(nodeId);
    if (node !== undefined && (node.retiredByEventId !== undefined || node.definition.embodiedBy !== undefined ||
        node.definition.acceptsPlacement === false)) return undefined;
  }
  const published = new Map<string, InventoryStockPosition | undefined>();
  const segment = await storage.readPositionSegment();
  for (const positionId of positions.keys()) published.set(positionId, await segment.position(positionId));

  const { rootReplacement } = change;
  const root = rootReplacement === undefined ? undefined : evidence.events.find(
    /** Corrections of this root follow it in durable order. */
    (event) => event.eventId === rootReplacement.rootEventId
  );
  const { settled, tied } = await settledSequence(storage, changesFromEpochMs,
    root === undefined ? head.recordSequence : root.recordSequence - 1);
  /** Later movements are kept when an ambiguous opening needs the earlier ones too. */
  const entries = new Map<string, readonly InventoryPositionHistoryEntry[]>();
  for (const positionId of positions.keys()) {
    const later = await readPositionEntries(storage, positionId, { after: settled, through: head.recordSequence }, head.recordSequence);
    if (later === undefined) return undefined;
    entries.set(positionId, later);
  }
  if (await lateAssertionMovesConnectedFacts({
    storage, entries, evidence, root, changesFromEpochMs, settledThroughSequence: settled,
  })) return undefined;
  for (const complete of settled === 0 ? [true] : [false, true]) {
    const opening: BalanceLayers | undefined = complete && settled && positions.size === 1 ? new Map() : undefined;
    if (complete && settled) {
      for (const [positionId, later] of entries) {
        // A shared transfer can carry an age from another selected position across a local empty point.
        const earlier = opening
          ? await readBackToOpening(storage, positionId, later, published.get(positionId), settled, changesFromEpochMs, head.recordSequence, opening)
          : await readPositionEntries(storage, positionId, { after: 0, through: settled }, head.recordSequence);
        if (earlier === undefined) return undefined;
        entries.set(positionId, [...earlier, ...later]);
      }
    }
    const ordered = await orderBalanceHistory({
      storage, entries, positions, settledThroughSequence: complete ? 0 : settled, changesFromEpochMs,
      events: evidence.events, head,
    });
    if (ordered === "connected") return undefined;
    if (ordered === undefined) continue;
    const replayed = await compareBalanceHistories({
      ...ordered, storage, change, positions, published, evidence, changesFromEpochMs, deficitPolicy,
      complete, opening, tied: !complete && tied, nextRecordSequence: head.recordSequence + 1,
    });
    if (replayed === undefined) continue;
    // A concurrent publication may have separated the rows from their movements.
    if (!inventoryPublicationHeadsMatch(head, await storage.readSegmentedStockHead())) return undefined;
    return { historyEvents: evidence.events, replayed, afterRecordSequence: settled };
  }
  return undefined;
}

/** Current and proposed meanings selected by the edit. */
interface InventoryChangedAssertions {
  /** Retained envelopes naming the edited assertions, in durable order. */
  readonly events: readonly InventoryCommittedEvent[];
  /** Currently effective assertions being replaced or omitted. */
  readonly before: readonly InventoryEventDraft[];
  /** Assertions becoming effective. */
  readonly after: readonly InventoryEventDraft[];
}

/** Read the edited assertions, or decline when their meaning reaches beyond their own balances. */
async function readChangedAssertions(
  storage: InventoryEventQueryStorageCapability,
  change: InventoryHistoricalChange,
  publishedRecordSequence: number,
): Promise<InventoryChangedAssertions | undefined> {
  /** One bounded page is ample for one root or a caller-sized bundle. */
  const read = async (keys: readonly string[]): Promise<readonly InventoryCommittedEvent[] | undefined> => {
    const page = await storage.queryInventoryEventsByResourceKeys({ resourceKeys: keys, limit: 1_000 });
    return page.nextAfterRecordSequence !== undefined || page.throughRecordSequence !== publishedRecordSequence
      ? undefined : page.events;
  };
  if (change.rootReplacement !== undefined) {
    const { rootEventId, replacement } = change.rootReplacement;
    const events = await read([inventoryRelatedEventKey(rootEventId), "dep:anchored-to:" + rootEventId]);
    const root = events?.[0];
    if (events === undefined || root?.eventId !== rootEventId || root.kind === InventoryEventKind.Correction ||
        root.kind === InventoryEventKind.HistoricalRepair) return undefined;
    let current: InventoryEventDraft | null = root;
    for (const event of events) {
      if (event === root) continue;
      // Any other hit is an anchored assertion or an identity collision.
      if (event.correction?.correctsEventId !== rootEventId || event.correctionReplacement === undefined) return undefined;
      current = event.correctionReplacement;
    }
    const before = current === null ? [] : [current];
    const after = replacement === undefined ? [] : [replacement];
    if (![...before, ...after].every(isPlainStockAssertion)) return undefined;
    const lots = new Set(current?.lotDefinitions?.map(inventoryLotDefinitionFingerprint));
    // A changed lot master is shared by every receipt of that lot.
    for (const lot of replacement?.lotDefinitions ?? []) if (!lots.has(inventoryLotDefinitionFingerprint(lot))) return undefined;
    return { events, before, after };
  }
  const { assertions, omittedAssertionIds } = change;
  const omitted = new Set(omittedAssertionIds);
  const proposedIds = new Set<string>();
  const proposedEventIds = new Set<string>();
  const keys: string[] = [];
  for (const assertionId of omitted) keys.push(inventoryAssertionEventKey(assertionId));
  for (const { assertionId, afterEventId, event } of assertions) {
    if (afterEventId !== undefined || event.lotDefinitions?.length || !isPlainStockAssertion(event) ||
        proposedIds.has(assertionId) || proposedEventIds.has(event.eventId)) return undefined;
    proposedIds.add(assertionId);
    proposedEventIds.add(event.eventId);
    keys.push(inventoryAssertionEventKey(assertionId), inventoryRelatedEventKey(event.eventId));
  }
  const events = await read(keys);
  if (events === undefined) return undefined;
  /** Latest retained meaning of each assertion this bundle omits. */
  const active = new Map<string, InventoryEventDraft>();
  const anchors: string[] = [];
  for (const event of events) {
    const repair = event.historicalRepair;
    if (repair === undefined) return undefined;
    for (const assertionId of repair.omittedAssertionIds) active.delete(assertionId);
    for (const { assertionId, afterEventId, event: asserted } of repair.assertions) {
      if (omitted.has(assertionId)) {
        if (afterEventId !== undefined || !isPlainStockAssertion(asserted)) return undefined;
        active.set(assertionId, asserted);
        anchors.push("dep:anchored-to:" + asserted.eventId);
      } else if (proposedIds.has(assertionId) || proposedEventIds.has(asserted.eventId)) return undefined;
    }
  }
  if (active.size !== omitted.size) return undefined;
  if (anchors.length !== 0) {
    const dependents = await read(anchors);
    if (dependents === undefined || dependents.length !== 0) return undefined;
  }
  return { events, before: [...active.values()], after: assertions.map(/** Expose each new ordinary assertion. */ ({ event }) => event) };
}

/** Stable lot master identity and values, including canonical nested metadata. */
export function inventoryLotDefinitionFingerprint(
  definition: InventoryLotDefinition
): string {
  return inventoryIntentFingerprint([
    definition.itemId,
    definition.lotId,
    definition.manufacturedAtEpochMs ?? null,
    definition.expiresAtEpochMs ?? null,
    inventoryMetadataFingerprint(definition.metadata),
  ]);
}

/** True for a fact which only moves fungible quantities between ordinary placements. */
function isPlainStockAssertion(event: InventoryEventDraft): boolean {
  if (event.transferLifecycle !== undefined || event.revisionTransition !== undefined || event.catalogDigest !== undefined ||
      event.traceabilityChanges.length !== 0 || event.placementChanges?.length || event.placementNodeDefinitions?.length ||
      event.unwitnessedStockMovements?.length || event.positiveLayerProvenanceOverrides?.length) return false;
  for (const { position } of event.stockEffects) {
    if (position.serialId !== undefined || position.transferId !== undefined || position.whereaboutsId !== undefined) return false;
  }
  return true;
}

/** Ordinary facts at the same instant precede the edit. Keep the tie for the shortage comparison. */
async function settledSequence(
  storage: InventoryPositionHistoryStorageCapability,
  changesFromEpochMs: number,
  limit: number,
) {
  let tied = false;
  /** The bound includes every replacement and late assertion retained in the prefix. */
  const isSettled = async (sequence: number): Promise<boolean> => {
    const latest = await storage.readInventoryOccurrenceBound(sequence);
    if (latest === undefined || latest > changesFromEpochMs) return false;
    tied = latest === changesFromEpochMs;
    return true;
  };
  if (limit === 0 || await isSettled(limit)) return { settled: limit, tied };
  let low = 0;
  let high = limit;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (await isSettled(middle)) low = middle;
    else high = middle;
  }
  return { settled: low, tied };
}

/** Read one position's movements in a durable window, or undefined after a concurrent publication. */
async function readPositionEntries(
  storage: InventoryPositionHistoryStorageCapability,
  positionId: string,
  window: {
    /** Exclusive first sequence. */
    readonly after: number;
    /** Inclusive last sequence. */
    readonly through: number;
  },
  publishedRecordSequence: number,
): Promise<InventoryPositionHistoryEntry[] | undefined> {
  const entries: InventoryPositionHistoryEntry[] = [];
  let after: number | undefined = window.after;
  while (after !== undefined) {
    const page = await storage.queryInventoryPositionHistory({
      positionId, afterRecordSequence: after, throughRecordSequence: window.through,
    });
    if (page.publishedRecordSequence !== publishedRecordSequence) return undefined;
    for (const entry of page.entries) entries.push(entry);
    after = page.nextAfterRecordSequence;
  }
  return entries;
}

/**
 * An empty balance clears its shortage, age and precision. Rewind disjoint ranges until this
 * happens. A strict time boundary also excludes an older shortage at the same instant.
 * A retained edit can cross the boundary, so let the ordinary history planner resolve it.
 */
async function readBackToOpening(
  storage: InventoryPositionHistoryStorageCapability & InventoryEventQueryStorageCapability,
  positionId: string,
  later: readonly InventoryPositionHistoryEntry[],
  published: InventoryStockPosition | undefined,
  settled: number,
  changesFromEpochMs: number,
  head: number,
  opening: BalanceLayers,
): Promise<InventoryPositionHistoryEntry[] | undefined> {
  const balance = rewindFrom(published);
  let earliest = changesFromEpochMs;
  /** Remove one ordinary movement from the running balance. */
  function rewind(entry: InventoryPositionHistoryEntry): boolean {
    if (!entry.movement) return false;
    earliest = Math.min(earliest, entry.movement.occurredAtEpochMs);
    addInventoryMeasurementTotals(balance, entry.movement.measurementsDelta, -1n);
    return true;
  }
  const earlier: InventoryPositionHistoryEntry[] = [];
  let ordinary = later.every(rewind);
  if (ordinary && inventoryMeasurementTotalsAreZero(balance)) {
    const bound = await storage.readInventoryOccurrenceBound(settled);
    if (bound !== undefined && bound < earliest) return earlier;
  }
  // Before the first non-receipt, the rewind gives an exact whole quantity and the
  // first receipt gives its age. Even thousands of top-ups add no further information.
  const exception = ordinary ? (await storage.queryInventoryEventsByResourceKeys({
    resourceKeys: inventoryPositionHistoryKeys(positionId).slice(1), limit: 1,
  })).events[0] : undefined;
  let receiptsThrough = ordinary ? Math.min(settled, (exception?.recordSequence ?? head + 1) - 1) : 0;
  let through = settled;
  for (let width = 8; through > 0; width *= 4) {
    if (ordinary && through === receiptsThrough) {
      const bound = await storage.readInventoryOccurrenceBound(through);
      if (bound !== undefined && bound <= earliest) {
        if (inventoryMeasurementTotalsAreZero(balance)) return earlier.reverse();
        const layer = await receiptOpening(storage, positionId, through, balance);
        if (layer) {
          opening.set(positionId, layer);
          return earlier.reverse();
        }
      }
      receiptsThrough = 0;
    }
    const after = ordinary ? Math.max(receiptsThrough, through - width) : 0;
    const page = await readPositionEntries(storage, positionId, { after, through }, head);
    if (page === undefined) return undefined;
    for (let index = page.length - 1; index >= 0; index--) {
      const entry = page[index]!;
      if (ordinary && inventoryMeasurementTotalsAreZero(balance)) {
        const bound = await storage.readInventoryOccurrenceBound(entry.recordSequence);
        if (bound !== undefined && bound < earliest) return earlier.reverse();
      }
      earlier.push(entry);
      ordinary = ordinary && rewind(entry);
    }
    through = after;
  }
  return earlier.reverse();
}

/** A positive balance made entirely of whole receipts has its first receipt's age and no fractional axes. */
async function receiptOpening(
  storage: InventoryEventQueryStorageCapability,
  positionId: string,
  through: number,
  balance: InventoryMeasurementTotals,
): Promise<BalanceLayer | undefined> {
  const first = (await storage.queryInventoryEventsByResourceKeys({
    resourceKeys: [inventoryPositionHistoryKey(positionId, undefined, InventoryEventKind.Receipt)], limit: 1,
  })).events[0];
  if (!first || first.recordSequence > through) return undefined;
  const axis = first.stockEffects.find(
    /** Select the matching line of a batch receipt. */
    effect => inventoryStockPositionIdentity(effect.position) === positionId
  )?.measurementsDelta.primary.axisId;
  if (axis === undefined) return undefined;
  const total = balance.get(axis);
  if (!total) return undefined;
  const units = 10n ** BigInt(total.decimals);
  if (total.minor <= 0n || total.minor % units !== 0n) return undefined;
  const whole = new Map([[axis, { ...total, minor: total.minor / units, decimals: 0 }]]);
  return { balance: materializeInventoryMeasurementTotals(whole, axis), start: first.occurredAtEpochMs };
}

/** One edit and the movements already read for its balances. */
interface LateAssertionMovesConnectedFactsInput {
  /** Finds displaced facts sharing stock, a lot or a placement with the edit. */
  readonly storage: InventoryEventQueryStorageCapability & InventoryPositionHistoryStorageCapability;
  /** Loaded movements by selected position. */
  readonly entries: ReadonlyMap<string, readonly InventoryPositionHistoryEntry[]>;
  /** Old and new edited assertions. */
  readonly evidence: InventoryChangedAssertions;
  /** Corrected fact; absent when the edit adds or omits late assertions. */
  readonly root: InventoryCommittedEvent | undefined;
  /** First occurrence at which the histories can differ. */
  readonly changesFromEpochMs: number;
  /** Every fact through this sequence occurred before the edit. */
  readonly settledThroughSequence: number;
}

/**
 * Whether the edit may change which facts a late assertion puts in physical order.
 * Replay can only move a fact recorded behind a physically later one. Such a fact may belong to another lot,
 * balance or placement, so it needs connected history. Late assertions already precede their own later facts.
 */
async function lateAssertionMovesConnectedFacts({
  storage, entries, evidence, root, changesFromEpochMs, settledThroughSequence,
}: LateAssertionMovesConnectedFactsInput): Promise<boolean> {
  const changed = [...evidence.before, ...evidence.after];
  let editedThroughEpochMs = -Infinity;
  for (const { occurredAtEpochMs } of changed) editedThroughEpochMs = Math.max(editedThroughEpochMs, occurredAtEpochMs);
  if (root !== undefined) {
    // A repair can only reorder facts that were already present when it was recorded.
    if (!await hasRepairBetween(storage, -Infinity, Infinity, root.recordSequence + 1)) return false;
    // It may have pulled the edited fact over an earlier record, or may now be replayed ahead of its later time.
    let latest = root.recordSequence === 1 ? -Infinity : await storage.readInventoryOccurrenceBound(root.recordSequence - 1) ?? -Infinity;
    for (const { occurredAtEpochMs } of evidence.after) latest = Math.max(latest, occurredAtEpochMs);
    if (latest > changesFromEpochMs &&
        await hasRepairBetween(storage, changesFromEpochMs, latest - 1, root.recordSequence + 1)) return true;
  }
  /** Retained place of the edited fact; undefined when the edit only adds late assertions. */
  const editedSequence = root?.recordSequence ?? evidence.events[0]?.recordSequence;
  const after = root?.recordSequence ?? settledThroughSequence;
  /** Latest assertion whose place can change. A corrected root has none until a later repair is found. */
  let throughEpochMs = root === undefined ? editedThroughEpochMs : -Infinity;
  const resourceKeys = new Set<string>();
  /** Displaced postings not read yet. */
  const pendingKeys = new Set<string>();
  /** Include everything replay orders together with one assertion. */
  const include = (event: InventoryEventDraft): void => {
    for (const key of inventoryEventDependencyKeys(event)) {
      if (resourceKeys.has(key)) continue;
      resourceKeys.add(key);
      if (!key.startsWith("position:m:") && !key.startsWith("position:r:")) pendingKeys.add(inventoryDisplacedDependencyKey(key));
    }
  };
  for (const event of changed) include(event);
  const known = new Set<number>();
  const repairs = new Set<InventoryCommittedEvent>();
  /** Related ordinary facts behind a later one. */
  const displaced: InventoryCommittedEvent[] = [];
  for (const timeline of entries.values()) {
    for (const { recordSequence, event } of timeline) {
      if (event?.historicalRepair === undefined || recordSequence <= after) continue;
      known.add(recordSequence);
      repairs.add(event);
    }
  }
  while (pendingKeys.size !== 0) {
    const keys = [...pendingKeys];
    pendingKeys.clear();
    let afterRecordSequence: number | undefined = after;
    while (afterRecordSequence !== undefined) {
      const page: InventorySegmentedResourceEventPage = await storage.queryInventoryEventsByResourceKeys({
        resourceKeys: keys, afterRecordSequence, limit: 1_000, knownRecordSequences: known,
      });
      for (const event of page.events) {
        known.add(event.recordSequence);
        if (event.historicalRepair === undefined) displaced.push(event);
        else repairs.add(event);
      }
      afterRecordSequence = page.nextAfterRecordSequence;
    }
    /** A wider time or resource can reach an assertion already visited. */
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const { recordSequence, historicalRepair } of repairs) {
        for (const { event, afterEventId } of historicalRepair!.assertions) {
          const { occurredAtEpochMs } = event;
          // A later repair chose its place by the edited fact.
          const choosesPlace = editedSequence !== undefined && recordSequence > editedSequence &&
            (root === undefined || occurredAtEpochMs < editedThroughEpochMs);
          if (!choosesPlace && occurredAtEpochMs > throughEpochMs && afterEventId === undefined) continue;
          const dependencyKeys = inventoryEventDependencyKeys(event);
          if (!dependencyKeys.some(/** One shared resource is enough. */ (key) => resourceKeys.has(key))) continue;
          if (afterEventId !== undefined) return true;
          const size = resourceKeys.size;
          include(event);
          if (resourceKeys.size !== size || occurredAtEpochMs > throughEpochMs) expanded = true;
          throughEpochMs = Math.max(throughEpochMs, occurredAtEpochMs);
        }
      }
    }
    if (throughEpochMs === -Infinity) return false;
    for (const { correction, occurredAtEpochMs } of displaced) {
      // A correction can displace facts on either side of its new time.
      if (correction !== undefined || occurredAtEpochMs <= throughEpochMs) return true;
    }
  }
  return false;
}

/** Age and availability facts of a movement read without its event body. */
type InventoryCompactMovement = Pick<InventoryPositionMovement, "transfer"> & {
  /** Conserved routes touching the selected balances. */
  readonly routes: {
    /** Supplying position identity. */
    readonly from: string;
    /** Receiving position identity. */
    readonly to: string;
  }[];
};

/** Retained facts of the selected balances in durable order. */
interface InventoryBalanceHistory {
  /** Ordinary movements, roots, corrections and the repair assertions touching a selected balance. */
  readonly ordered: readonly InventoryCommittedEvent[];
  /** Compact movements by their effects, which every effective view of the same event shares. */
  readonly compact: ReadonlyMap<readonly InventoryStockEffect[], InventoryCompactMovement>;
}

/** Selected movements and the window they cover. */
interface OrderBalanceHistoryInput {
  /** Resolves roots whose own stock lies outside the window. */
  readonly storage: InventoryEventQueryStorageCapability;
  /** Movements by selected position. */
  readonly entries: ReadonlyMap<string, readonly InventoryPositionHistoryEntry[]>;
  /** Selected position keys by identity. */
  readonly positions: ReadonlyMap<string, InventoryStockPositionKey>;
  /** Exclusive lower sequence of the loaded movements. */
  readonly settledThroughSequence: number;
  /** First occurrence at which the histories can differ. */
  readonly changesFromEpochMs: number;
  /** Complete envelopes of the edited assertions. */
  readonly events: readonly InventoryCommittedEvent[];
  /** Expected publication. */
  readonly head: InventorySegmentedStockHead;
}

/** Merge position movements into events. Undefined needs earlier movements; "connected" needs other balances. */
async function orderBalanceHistory({
  storage, entries, positions, settledThroughSequence, changesFromEpochMs, events, head,
}: OrderBalanceHistoryInput): Promise<InventoryBalanceHistory | undefined | "connected"> {
  const bySequence = new Map<number, InventoryCommittedEvent>();
  const compact = new Map<readonly InventoryStockEffect[], InventoryCompactMovement>();
  for (const event of events) bySequence.set(event.recordSequence, event);
  for (const [positionId, timeline] of entries) {
    const position = positions.get(positionId)!;
    for (const { recordSequence, movement, event } of timeline) {
      const current = bySequence.get(recordSequence);
      if (event !== undefined) {
        bySequence.set(recordSequence, event);
        continue;
      }
      const effect = { itemRevisionId: position.itemRevisionId, position, measurementsDelta: movement.measurementsDelta };
      const known = current === undefined ? undefined : compact.get(current.stockEffects);
      // The edited root was already read completely.
      if (current !== undefined && known === undefined) continue;
      const routes = known?.routes ?? [];
      for (const from of movement.ageFrom ?? []) routes.push({ from, to: positionId });
      for (const to of movement.ageTo ?? []) if (!positions.has(to)) routes.push({ from: positionId, to });
      const stockEffects = [...current?.stockEffects ?? [], effect];
      if (current !== undefined) compact.delete(current.stockEffects);
      compact.set(stockEffects, { routes, ...(movement.transfer === undefined ? {} : { transfer: true }) });
      bySequence.set(recordSequence, {
        eventId: movement.eventId, operationId: movement.eventId, kind: movement.kind,
        occurredAtEpochMs: movement.occurredAtEpochMs, recordedAtEpochMs: movement.occurredAtEpochMs,
        recordSequence, stockEffects, traceabilityChanges: [],
      });
    }
  }
  const eventIds = new Set<string>();
  for (const { eventId } of bySequence.values()) eventIds.add(eventId);
  /** Corrections may move an earlier or unrelated root onto a selected balance. */
  const missingRoots = new Set<string>();
  for (const { correction } of bySequence.values()) {
    if (correction !== undefined && !eventIds.has(correction.correctsEventId)) missingRoots.add(correction.correctsEventId);
  }
  const settledRoots = new Set<string>();
  if (missingRoots.size !== 0) {
    let afterRecordSequence: number | undefined;
    do {
      const page = await storage.queryInventoryEventsByResourceKeys({
        resourceKeys: [...missingRoots].map(/** Read the exact root identity. */ (eventId) => inventoryRelatedEventKey(eventId)), limit: 1_000,
        ...(afterRecordSequence === undefined ? {} : { afterRecordSequence }),
      });
      if (page.throughRecordSequence !== head.recordSequence) return "connected";
      for (const event of page.events) {
        if (!missingRoots.has(event.eventId)) continue;
        if (event.recordSequence <= settledThroughSequence) settledRoots.add(event.eventId);
        else bySequence.set(event.recordSequence, event);
      }
      afterRecordSequence = page.nextAfterRecordSequence;
    } while (afterRecordSequence !== undefined);
  }
  const sequences = [...bySequence.keys()].sort(/** Restore durable order. */ (left, right) => left - right);
  /** Latest meaning of each root whose own movement is part of the opening balance. */
  const settledMeanings = new Map<string, InventoryEventDraft | null | undefined>();
  /** Assertions a later envelope in this window may omit. */
  const known = new Set<string>();
  const ordered: InventoryCommittedEvent[] = [];
  for (const sequence of sequences) {
    const event = bySequence.get(sequence)!;
    if (event.correction !== undefined && settledRoots.has(event.correction.correctsEventId)) {
      settledMeanings.set(event.correction.correctsEventId, event.correctionReplacement);
      continue;
    }
    const repair = event.historicalRepair;
    if (repair === undefined) {
      ordered.push(event);
      continue;
    }
    // An omitted settled assertion is already absent from the opening balance. Omissions precede additions.
    const omittedAssertionIds: string[] = [];
    for (const assertionId of repair.omittedAssertionIds) if (known.delete(assertionId)) omittedAssertionIds.push(assertionId);
    const assertions = [];
    for (const assertion of repair.assertions) {
      if (!assertion.event.stockEffects.some(
        /** Unrelated siblings cannot change a selected balance. */
        ({ position }) => positions.has(inventoryStockPositionIdentity(position))
      )) continue;
      // An anchor can carry another resource's order into this balance.
      if (assertion.afterEventId !== undefined) return "connected";
      assertions.push(assertion);
      known.add(assertion.assertionId);
    }
    ordered.push({ ...event, historicalRepair: { ...repair, assertions, omittedAssertionIds } });
  }
  for (const meaning of settledMeanings.values()) {
    if (meaning && meaning.occurredAtEpochMs >= changesFromEpochMs) return undefined;
  }
  return { ordered, compact };
}

/** Published rows and both histories of the selected balances. */
interface CompareBalanceHistoriesInput extends InventoryBalanceHistory {
  /** Finds late assertions about other balances which can still reorder these movements. */
  readonly storage: InventoryEventQueryStorageCapability;
  /** Proposed edit. */
  readonly change: InventoryHistoricalChange;
  /** Selected position keys by identity. */
  readonly positions: ReadonlyMap<string, InventoryStockPositionKey>;
  /** Current rows; undefined is a published zero. */
  readonly published: ReadonlyMap<string, InventoryStockPosition | undefined>;
  /** Old and new edited assertions. */
  readonly evidence: InventoryChangedAssertions;
  /** First occurrence at which the histories can differ. */
  readonly changesFromEpochMs: number;
  /** Whether newly exposed fungible shortage may become current truth. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Exact opening after an uninterrupted run of whole receipts. Otherwise a complete walk starts empty. */
  readonly opening: BalanceLayers | undefined;
  /** True when the opening is known, including its age and scale. */
  readonly complete: boolean;
  /** Earlier movements at the same instant may hide an existing temporary shortage. */
  readonly tied: boolean;
  /** Durable order the proposed envelope will receive. */
  readonly nextRecordSequence: number;
}

/** Replay both histories. Undefined means the loaded movements cannot prove one exact result. */
async function compareBalanceHistories(
  input: CompareBalanceHistoriesInput
): Promise<InventoryHistoricalOutcome | InventoryHistoricalReplayConflictError | undefined> {
  try {
    return await replayBalanceHistories(input);
  } catch (error) {
    if (error instanceof InventoryHistoricalReplayConflictError) {
      // A shortage during a tie must also be compared with the earlier peak at that instant.
      if (input.tied && error.conflict.code === "negative-stock") return undefined;
      return error;
    }
    // Only connected replay can decide whether an unstorable intermediate balance is invalid history.
    if (error instanceof InventoryQuantityRepresentationError) return undefined;
    throw error;
  }
}

/** Derive the exact current difference and consequences, throwing a genuine history conflict. */
async function replayBalanceHistories({
  storage, change, ordered, compact, positions, published, evidence, changesFromEpochMs, deficitPolicy, complete, opening: knownOpening, tied, nextRecordSequence,
}: CompareBalanceHistoriesInput): Promise<InventoryHistoricalOutcome | undefined> {
  const { rootReplacement } = change;
  const assertions = change.assertions?.map(
    /** Match the envelope order used by connected replay. Recording time does not affect it. */
    (assertion, assertionOrder): InventoryPendingHistoricalAssertion => ({
      assertion, assertionOrder, durableOrder: nextRecordSequence, recordedAtEpochMs: assertion.event.occurredAtEpochMs,
    })
  ) ?? [];
  /** Authored operation identities of late assertions renamed in either replay. */
  const actualOperationIds = new Map<string, string>();
  const proposedOperationIds = new Map<string, string>();
  const actual = effectiveInventoryHistoryEvents({ ordered, originalOperationIds: actualOperationIds });
  const proposed = effectiveInventoryHistoryEvents({
    ordered, assertions, originalOperationIds: proposedOperationIds, omittedAssertionIds: change.rootReplacement === undefined ? change.omittedAssertionIds : [],
    ...(rootReplacement === undefined ? {} : { rootReplacement }),
  });
  // A late assertion puts connected movements in physical order, even when it names only other balances.
  const misplacedFrom = Math.min(earliestMisplacedOccurrence(actual), earliestMisplacedOccurrence(proposed));
  if (misplacedFrom !== Infinity && (assertions.length !== 0 ||
      ordered.some(/** Look for a retained late assertion. */ ({ historicalRepair }) => historicalRepair !== undefined) ||
      await hasRepairBetween(storage, misplacedFrom, Infinity))) return undefined;
  let shared = 0;
  while (shared < actual.length && shared < proposed.length && actual[shared]!.eventId === proposed[shared]!.eventId &&
      actual[shared]!.stockEffects === proposed[shared]!.stockEffects &&
      actual[shared]!.occurredAtEpochMs === proposed[shared]!.occurredAtEpochMs) shared += 1;

  /** Balance immediately before the loaded movements, in either order. */
  const openings = new Map<string, InventoryMeasurementVector | undefined>();
  /** Balance immediately before the first event which differs. */
  const start: BalanceLayers = new Map();
  if (complete) {
    for (const positionId of positions.keys()) {
      const layer = knownOpening?.get(positionId) ?? {};
      openings.set(positionId, layer.balance);
      start.set(positionId, layer);
    }
  } else {
    /** Published balances rewound past every loaded movement, past the edit's time, and past the first difference. */
    const rewound = new Map<string, RewoundBalance>();
    for (const [positionId, row] of published) rewound.set(positionId, {
      opening: rewindFrom(row), beforeEditTime: rewindFrom(row), beforeDifference: rewindFrom(row),
      primaryAxisId: row?.measurements.primary.axisId,
    });
    for (let index = 0; index < actual.length; index += 1) {
      const event = actual[index]!;
      for (const { position, measurementsDelta } of event.stockEffects) {
        const balance = rewound.get(inventoryStockPositionIdentity(position));
        if (balance === undefined) continue;
        balance.primaryAxisId ??= measurementsDelta.primary.axisId;
        addInventoryMeasurementTotals(balance.opening, measurementsDelta, -1n);
        if (event.occurredAtEpochMs >= changesFromEpochMs) addInventoryMeasurementTotals(balance.beforeEditTime, measurementsDelta, -1n);
        if (index >= shared) addInventoryMeasurementTotals(balance.beforeDifference, measurementsDelta, -1n);
      }
    }
    for (const [positionId, { opening, beforeEditTime, beforeDifference, primaryAxisId }] of rewound) {
      // Shortage evidence names the event which opened it, so an entering shortage needs earlier history.
      for (const { minor } of beforeEditTime.values()) if (minor < 0n) return undefined;
      openings.set(positionId, rewoundMeasurements(opening, primaryAxisId));
      const balance = rewoundMeasurements(beforeDifference, primaryAxisId);
      start.set(positionId, balance === undefined ? {} : { balance });
    }
    for (const [positionId, { balance }] of start) {
      if (balance === undefined) continue;
      if (hasShortage(balance)) return undefined;
      if (!inventoryMeasurementsAreZero(balance)) start.set(positionId, { balance, start: "opening:" + positionId });
      else start.set(positionId, {});
    }
  }
  const walk = new BalanceWalk(compact);
  if (complete) {
    for (let index = 0; index < shared; index += 1) if (!walk.apply(start, actual[index]!)) return undefined;
  }
  const actualLayers = new Map(start);
  const proposedLayers = new Map(start);
  const actualDepartures = new Map<string, LayerStart>();
  const proposedDepartures = new Map<string, LayerStart>();
  for (let index = shared; index < actual.length; index += 1) if (!walk.apply(actualLayers, actual[index]!, actualDepartures)) return undefined;
  for (let index = shared; index < proposed.length; index += 1) if (!walk.apply(proposedLayers, proposed[index]!, proposedDepartures)) return undefined;
  // A changed age travels with conserved stock into balances this edit did not select.
  if (actualDepartures.size !== proposedDepartures.size) return undefined;
  for (const [route, age] of actualDepartures) if (!proposedDepartures.has(route) || proposedDepartures.get(route) !== age) return undefined;

  const consequences = inventoryHistoricalConsequences({
    actual: { events: actual, occurrenceByEventId: noDelays, operationIds: actualOperationIds },
    proposed: { events: proposed, occurrenceByEventId: noDelays, operationIds: proposedOperationIds },
    deficitPolicy,
    openings: { balances: openings, changesFromEpochMs: complete ? -Infinity : changesFromEpochMs },
  });
  if (!complete && scaleNeedsEarlierHistory({ evidence, start, actual: actualLayers, proposed: proposedLayers })) return undefined;
  if (!complete && consequences.deficits.length) {
    // Earlier peaks sharing the edit time and explicitly measured quantities can affect shortage evidence.
    // A whole-unit position has no earlier digits or secondary axes to reconstruct.
    if (tied) return undefined;
    const measured = await storage.queryInventoryEventsByResourceKeys({
      resourceKeys: [...positions.keys()].map(inventoryMeasuredPositionKey), limit: 1,
    });
    if (measured.events.length) return undefined;
  }
  const actualState = balanceProjection();
  const proposedState = balanceProjection();
  for (const [positionId, key] of positions) {
    const before = actualLayers.get(positionId)!;
    const after = proposedLayers.get(positionId)!;
    if (before.balance !== undefined) actualState.positions[positionId] = { key, measurements: before.balance };
    if (after.balance !== undefined) proposedState.positions[positionId] = { key, measurements: after.balance };
    if (before.start === after.start) continue;
    if (typeof before.start === "string" || typeof after.start === "string") return undefined;
    if (before.start !== undefined) actualState.positiveLayerStartedAtEpochMsByPositionId[positionId] = before.start;
    if (after.start !== undefined) proposedState.positiveLayerStartedAtEpochMsByPositionId[positionId] = after.start;
  }
  return { delta: createInventoryProjectionDelta(actualState, proposedState), impact: materializeInventoryHistoricalImpact(consequences) };
}

/** Selected histories contain no anchor-delayed time. */
const noDelays: ReadonlyMap<string, never> = new Map<string, never>();

/** Mutable selected rows accepted by the shared current-difference builder. */
interface InventoryBalanceProjection extends InventoryProjectionDeltaState {
  /** Nonzero selected rows. */
  readonly positions: Record<string, InventoryStockPosition>;
  /** Starts which differ between the two histories. */
  readonly positiveLayerStartedAtEpochMsByPositionId: Record<string, number>;
}

/** Start one selected state. The edit changes no topology or graph. */
function balanceProjection(): InventoryBalanceProjection {
  return {
    positions: {}, positiveLayerStartedAtEpochMsByPositionId: {}, placementNodes: {},
    placement: emptyInventoryPlacementState(), traceability: emptyInventoryTraceabilityState(),
  };
}

/** Earliest time of a movement replayed after a physically later one; Infinity when all follow physical time. */
function earliestMisplacedOccurrence(events: readonly InventoryCommittedEvent[]): number {
  let earliest = Infinity;
  let latest = -Infinity;
  for (const { occurredAtEpochMs } of events) {
    if (occurredAtEpochMs < latest) earliest = Math.min(earliest, occurredAtEpochMs);
    else latest = occurredAtEpochMs;
  }
  return earliest;
}

/** Whether a repair was made, or asserts a fact, within these inclusive times. */
export async function hasRepairBetween(
  storage: InventoryEventQueryStorageCapability,
  fromEpochMs: number,
  throughEpochMs: number,
  recordSequenceFrom = 1,
): Promise<boolean> {
  const { events } = await storage.queryInventoryEvents({
    kinds: [InventoryEventKind.HistoricalRepair], recordSequenceFrom, limit: 1,
    ...(fromEpochMs === -Infinity ? {} : { occurredFromEpochMs: fromEpochMs }),
    ...(throughEpochMs === Infinity ? {} : { occurredThroughEpochMs: throughEpochMs }),
  });
  return events.length !== 0;
}

/** One published balance rewound to the three points the comparison needs. */
interface RewoundBalance {
  /** Before every loaded movement. */
  readonly opening: InventoryMeasurementTotals;
  /** Before the first physical time at which the histories can differ. */
  readonly beforeEditTime: InventoryMeasurementTotals;
  /** Before the first movement which differs in replay order. */
  readonly beforeDifference: InventoryMeasurementTotals;
  /** Schema of a balance published as zero, learned from its first movement. */
  primaryAxisId: string | undefined;
}

/** Start rewinding one published row; an absent row is zero. */
function rewindFrom(row: InventoryStockPosition | undefined): InventoryMeasurementTotals {
  return row === undefined ? new Map() : inventoryMeasurementTotalsFromVector(row.measurements);
}

/** Store one rewound balance, or undefined when it was zero and nothing touched it. */
function rewoundMeasurements(totals: InventoryMeasurementTotals, primaryAxisId: string | undefined): InventoryMeasurementVector | undefined {
  return primaryAxisId === undefined || totals.size === 0 ? undefined : materializeInventoryMeasurementTotals(totals, primaryAxisId);
}

/** True when any measured axis is below zero. */
function hasShortage({ primary, independent }: InventoryMeasurementVector): boolean {
  return primary.quantity.amountMinor < 0 ||
    independent.some(/** Each measured axis can be short. */ ({ quantity }) => quantity.amountMinor < 0);
}

/** Inputs whose decimal scales may depend on movements before the loaded window. */
interface ScaleNeedsEarlierHistoryInput {
  /** Old and new edited assertions. */
  readonly evidence: InventoryChangedAssertions;
  /** Rows before the first difference, derived from published scale. */
  readonly start: BalanceLayers;
  /** Final current rows. */
  readonly actual: BalanceLayers;
  /** Final proposed rows. */
  readonly proposed: BalanceLayers;
}

/**
 * A row keeps the finest scale and every measured axis used since it was last empty.
 * The published row cannot say whether an edited or an earlier movement supplied them.
 */
function scaleNeedsEarlierHistory({ evidence, start, actual, proposed }: ScaleNeedsEarlierHistoryInput): boolean {
  for (const [positionId, { balance }] of start) {
    const emptied = actual.get(positionId)!.emptied === true;
    if (emptied !== (proposed.get(positionId)!.emptied === true) && balance !== undefined &&
        (finestScale(balance) > 0 || balance.independent.length !== 0)) return true;
  }
  /** Replacement movement by balance. */
  const kept = new Map<string, InventoryMeasurementVector>();
  for (const { stockEffects } of evidence.after) {
    for (const { position, measurementsDelta } of stockEffects) kept.set(inventoryStockPositionIdentity(position), measurementsDelta);
  }
  for (const { stockEffects } of evidence.before) {
    for (const { position, measurementsDelta } of stockEffects) {
      const replacement = kept.get(inventoryStockPositionIdentity(position));
      if (finestScale(measurementsDelta) > (replacement === undefined ? 0 : coarsestScale(replacement))) return true;
      for (const { axisId } of measurementsDelta.independent) {
        if (!replacement?.independent.some(/** The edit still measures this axis. */ (axis) => axis.axisId === axisId)) return true;
      }
    }
  }
  return false;
}

/** Greatest decimal scale on any axis. */
function finestScale({ primary, independent }: InventoryMeasurementVector): number {
  let scale = primary.quantity.decimals;
  for (const { quantity } of independent) scale = Math.max(scale, quantity.decimals);
  return scale;
}

/** Smallest decimal scale on any axis. */
function coarsestScale({ primary, independent }: InventoryMeasurementVector): number {
  let scale = primary.quantity.decimals;
  for (const { quantity } of independent) scale = Math.min(scale, quantity.decimals);
  return scale;
}

/** Known epoch, or a symbol naming an age both histories receive from the same unloaded facts. */
type LayerStart = number | string | undefined;

/** One selected balance during the walk. */
interface BalanceLayer {
  /** Current nonzero balance. */
  readonly balance?: InventoryMeasurementVector;
  /** Start of its uninterrupted positive stock. */
  readonly start?: LayerStart;
  /** Set once the row has been empty after the first difference. */
  readonly emptied?: true;
}

/** Selected balances by position identity. */
type BalanceLayers = Map<string, BalanceLayer>;

/** Apply movements with the projection's balance and conserved-age rules. */
class BalanceWalk {
  /** Compact names for derived unknown ages, shared so both histories spell the same derivation alike. */
  private readonly symbols = new Map<string, string>();

  /** Borrow the routes of movements whose bodies were not read. */
  constructor(private readonly compact: ReadonlyMap<readonly InventoryStockEffect[], InventoryCompactMovement>) {}

  /** Apply one event; false when connected history must judge it. */
  apply(layers: BalanceLayers, event: InventoryCommittedEvent, departures?: Map<string, LayerStart>): boolean {
    const compact = this.compact.get(event.stockEffects);
    const staged = compact?.transfer === true || event.transferLifecycle !== undefined;
    const arrivals = new Map<string, LayerStart>();
    for (const { from, to } of compact?.routes ?? eventRoutes(event)) {
      const source = layers.get(from);
      const destination = layers.get(to);
      if (destination === undefined) {
        if (source !== undefined) departures?.set(JSON.stringify([event.eventId, from, to]), source.start);
        continue;
      }
      if (source !== undefined && source.start === undefined) {
        if (staged || !inventoryReplayCanOmitConservedSourceAge(event, "effective-history", undefined)) return false;
        continue;
      }
      // A top-up cannot establish the start of positive stock with unknown age.
      if (destination.start === undefined && isPositive(destination.balance)) continue;
      if (source === undefined) {
        // An outside balance is identical in both histories, including whether it has an age to give.
        arrivals.set(to, this.symbol([event.eventId, from, destination.start ?? null, arrivals.get(to) ?? null]));
      } else arrivals.set(to, this.earliest(source.start, destination.start));
    }
    for (const { position, measurementsDelta } of event.stockEffects) {
      const positionId = inventoryStockPositionIdentity(position);
      const layer = layers.get(positionId);
      if (layer === undefined) continue;
      const balance = layer.balance === undefined ? measurementsDelta : addInventoryMeasurements(layer.balance, measurementsDelta);
      if (inventoryMeasurementsConflictingAxis(balance) !== undefined || (staged && hasShortage(balance))) return false;
      const positive = isPositive(balance);
      if (!positive && arrivals.has(positionId) &&
          (staged || !inventoryConservedArrivalCanSettleDeficit(event, undefined))) return false;
      const start = !positive ? undefined
        : arrivals.has(positionId) ? arrivals.get(positionId)
          : isPositive(layer.balance) ? layer.start : event.occurredAtEpochMs;
      const empty = inventoryMeasurementsAreZero(balance);
      layers.set(positionId, {
        ...(empty ? {} : { balance }), ...(start === undefined ? {} : { start }),
        ...(empty || layer.emptied ? { emptied: true as const } : {}),
      });
    }
    return true;
  }

  /** Combine two known or symbolic starts. */
  private earliest(left: LayerStart, right: LayerStart): LayerStart {
    if (right === undefined || left === right) return left;
    return typeof left === "number" && typeof right === "number" ? Math.min(left, right) : this.symbol([left ?? null, right]);
  }

  /** Name one derivation once; equal derivations have equal ages. */
  private symbol(parts: readonly (string | number | null)[]): string {
    const derivation = JSON.stringify(parts);
    let name = this.symbols.get(derivation);
    if (name === undefined) this.symbols.set(derivation, name = "age:" + this.symbols.size);
    return name;
  }
}

/** Positive primary stock owns an age. */
function isPositive(balance: InventoryMeasurementVector | undefined): boolean {
  return balance !== undefined && balance.primary.quantity.amountMinor > 0;
}

/** Complete identities of an event's conserved routes. */
function eventRoutes(event: InventoryCommittedEvent): InventoryCompactMovement["routes"] {
  const routes: InventoryCompactMovement["routes"] = [];
  for (const { from, to } of event.positiveLayerProvenanceTransfers ?? []) {
    routes.push({ from: inventoryStockPositionIdentity(from), to: inventoryStockPositionIdentity(to) });
  }
  return routes;
}
