import type { InventoryCommittedEvent } from "./events.js";
import { inventoryWhereaboutsEventKey, inventoryWhereaboutsItemEventKey, inventoryWhereaboutsLastPlacementEventKey } from "./event-query.js";
import { InventoryStockWhereaboutsState, inventoryStockPositionIdentity, type InventoryStockPosition } from "./model.js";
import { compareInventoryIdentityText } from "./ordering.js";
import { inventoryStorageSupportsSegmentedPositions, type InventorySegmentedPositionReader } from "./segmented-state.js";
import { createInventorySparseRecord, inventorySparseRecordValue, setInventorySparseRecordValue } from "./sparse-record.js";
import {
  inventoryStorageSupportsEventQuery,
  inventoryStorageSupportsSegmentedStockPlanning,
  type InventoryDurableStorage,
  type InventoryEventQueryStorageCapability,
} from "./storage.js";
import { inventoryEventWhereaboutsItemMembership, inventoryEventWhereaboutsLastPlacementMembership, inventoryEventWhereaboutsMembershipFromItems } from "./whereabouts-membership.js";
import type { InventoryWhereaboutsReadState, InventoryWhereaboutsPositionReadState } from "./whereabouts.js";

/** Selected cohort acquisition for the existing current/history semantic owners. */
export interface ReadInventoryScopedWhereaboutsInput<Result> {
  /** Native journal and current-position authority sharing one publication fence. */
  readonly storage: InventoryDurableStorage;
  /** Exact requested cohorts, when the caller already knows their identities. */
  readonly whereaboutsIds?: readonly string[];
  /** Item identities whose current rows or retained cohort membership is requested. */
  readonly itemIds?: readonly string[];
  /** Last-known placements used only by the public current whereabouts query. */
  readonly lastPlacementNodeIds?: readonly string[];
  /** Use the existing current-position filters to discover matching cohorts before reading their histories. */
  readonly currentPositions?: (state: InventoryWhereaboutsPositionReadState) => readonly InventoryStockPosition[];
  /** Interpret the complete captured cohorts through the existing filters and lifecycle reducer. */
  readonly read: (state: InventoryWhereaboutsReadState) => Result;
}

/** Read selected current/history cohorts; explicit global reads and nonnative adapters retain their complete-world route. */
export async function readInventoryScopedWhereabouts<Result>(
  input: ReadInventoryScopedWhereaboutsInput<Result>
): Promise<Result | undefined> {
  const { storage } = input;
  if ((input.whereaboutsIds === undefined && input.itemIds === undefined && input.lastPlacementNodeIds === undefined) ||
      !inventoryStorageSupportsSegmentedStockPlanning(storage) || !inventoryStorageSupportsSegmentedPositions(storage) ||
      !inventoryStorageSupportsEventQuery(storage)) return undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const head = await storage.readSegmentedStockHead();
    const segment = await storage.readPositionSegment();
    if (await segment.revision() !== head.worldRevision) continue;
    /** Deduplicate item filters used to discover only their retained cohorts. */
    const selectedItems = new Set(input.itemIds);
    /** Accumulate exact requested or discovered cohorts for complete history hydration. */
    const selectedCohorts = new Set(input.whereaboutsIds);
    /** Preserve a native reader's explicit selector decline until the closing publication fence. */
    let unsupportedSelector = false;
    if (input.whereaboutsIds === undefined) {
      if (input.currentPositions !== undefined && input.itemIds !== undefined) {
        const currentPositions: InventoryStockPosition[] = [];
        for (const itemId of selectedItems) {
          const positions = await segment.queryPositions({
            itemId, whereaboutsStates: [InventoryStockWhereaboutsState.Detached, InventoryStockWhereaboutsState.Missing],
          });
          if (positions === undefined) { unsupportedSelector = true; break; }
          for (const position of positions) currentPositions.push(position);
        }
        if (!unsupportedSelector) for (const position of input.currentPositions(indexScopedWhereaboutsPositions(currentPositions))) {
          if (position.key.whereaboutsId !== undefined) selectedCohorts.add(position.key.whereaboutsId);
        }
      } else {
        // Cross-item last-placement discovery needs retained postings because current rows alone do not name resolved cohorts.
        /** Choose retained placement evidence when no item posting can bound discovery. */
        const lastPlacementDiscovery = input.itemIds === undefined;
        /** Exact item or last-placement identities accepted by the same discovery pass. */
        const selectedIdentities = lastPlacementDiscovery ? new Set(input.lastPlacementNodeIds) : selectedItems;
        /** Build public resource keys for that one discovery identity domain. */
        const eventKey = lastPlacementDiscovery ? inventoryWhereaboutsLastPlacementEventKey : inventoryWhereaboutsItemEventKey;
        /** Interpret the matching identity domain through the shared retained membership owner. */
        const membership = lastPlacementDiscovery ? inventoryEventWhereaboutsLastPlacementMembership : inventoryEventWhereaboutsItemMembership;
        const membershipEvents = await readScopedWhereaboutsEvents(storage,
          [...selectedIdentities].map(eventKey), head.recordSequence);
        if (membershipEvents === undefined) continue;
        /** Correction roots can supply membership even when their correction has no physical effects. */
        const byId = new Map<string, InventoryCommittedEvent>();
        for (const event of membershipEvents) byId.set(event.eventId, event);
        for (const event of membershipEvents) {
          const rootId = event.correction?.correctsEventId;
          const root = rootId === undefined ? undefined : byId.get(rootId);
          for (const [whereaboutsId, identities] of membership(event, root)) {
            for (const identity of identities) {
              if (selectedIdentities.has(identity)) { selectedCohorts.add(whereaboutsId); break; }
            }
          }
        }
        if (lastPlacementDiscovery && input.currentPositions !== undefined) {
          /** Exact item/cohort pairs let cross-item discovery query current rows without scanning any item. */
          const cohortsByItemId = new Map<string, Set<string>>();
          for (const event of membershipEvents) {
            const rootId = event.correction?.correctsEventId;
            const root = rootId === undefined ? undefined : byId.get(rootId);
            for (const [whereaboutsId, itemIds] of inventoryEventWhereaboutsItemMembership(event, root)) {
              if (!selectedCohorts.has(whereaboutsId)) continue;
              for (const itemId of itemIds) {
                let cohorts = cohortsByItemId.get(itemId);
                if (cohorts === undefined) cohortsByItemId.set(itemId, cohorts = new Set());
                cohorts.add(whereaboutsId);
              }
            }
          }
          const current = await readScopedWhereaboutsPositions(segment, cohortsByItemId, selectedCohorts);
          if (current === undefined) unsupportedSelector = true;
          else {
            selectedCohorts.clear();
            for (const position of input.currentPositions(indexScopedWhereaboutsPositions(current))) {
              if (position.key.whereaboutsId !== undefined) selectedCohorts.add(position.key.whereaboutsId);
            }
          }
        }
      }
    }
    if (await segment.revision() !== head.worldRevision) continue;
    /** Exact cohort postings retain complete history without scanning unrelated item events. */
    const resourceKeys: string[] = [];
    for (const whereaboutsId of [...selectedCohorts].sort(compareInventoryIdentityText)) {
      resourceKeys.push(inventoryWhereaboutsEventKey(whereaboutsId));
    }
    const events = await readScopedWhereaboutsEvents(storage, resourceKeys, head.recordSequence);
    if (events === undefined) continue;
    /** Retain event indexes and their exact hydration pairs without constructing unused current-position indexes. */
    const history = buildIndexedWhereaboutsReadState(events, selectedCohorts);
    /** Current item filters discard unrelated physical rows; history still needs every item's rows to determine resolution. */
    const currentItemIds = input.currentPositions !== undefined && input.itemIds !== undefined ? selectedItems : undefined;
    /** Keep complete event membership while hydrating only the current query's needed physical pairs. */
    const positions = unsupportedSelector ? undefined : await readScopedWhereaboutsPositions(segment, history.cohortsByItemId, selectedCohorts, currentItemIds);
    const afterRevision = await segment.revision();
    const latestRevision = await (await storage.readPositionSegment()).revision();
    const after = await storage.readSegmentedStockHead();
    if (afterRevision !== head.worldRevision || latestRevision !== head.worldRevision ||
        after.worldRevision !== head.worldRevision || after.recordSequence !== head.recordSequence ||
        after.catalogRoot !== head.catalogRoot) continue;
    if (positions === undefined) return undefined;
    return input.read({ ...history.state, ...indexScopedWhereaboutsPositions(positions) });
  }
  throw new Error("Inventory whereabouts read could not capture one published revision after 3 attempts.");
}

/** Read actual current rows through exact item/cohort indexes for discovery and complete hydration. */
async function readScopedWhereaboutsPositions(
  segment: InventorySegmentedPositionReader,
  cohortsByItemId: ReadonlyMap<string, ReadonlySet<string>>,
  selectedCohorts: ReadonlySet<string>,
  /** Only public current item filters may narrow hydration; history and last-placement discovery stay complete. */
  onlyItemIds?: ReadonlySet<string>
): Promise<readonly InventoryStockPosition[] | undefined> {
  /** Retain only current rows for the selected item/cohort pairs under this publication fence. */
  const positions: InventoryStockPosition[] = [];
  for (const [itemId, cohortIds] of cohortsByItemId) {
    if (onlyItemIds !== undefined && !onlyItemIds.has(itemId)) continue;
    const selected = await segment.queryPositions({ itemId, whereaboutsIds: [...cohortIds] });
    if (selected === undefined) return undefined;
    for (const position of selected) {
      const whereaboutsId = position.key.whereaboutsId;
      if (whereaboutsId !== undefined && selectedCohorts.has(whereaboutsId)) positions.push(position);
    }
  }
  return positions;
}

/** Query only selected generic postings, retaining one immutable event and rejecting a mixed journal cut. */
async function readScopedWhereaboutsEvents(
  storage: InventoryEventQueryStorageCapability,
  resourceKeys: readonly string[],
  recordSequence: number
): Promise<readonly InventoryCommittedEvent[] | undefined> {
  if (resourceKeys.length === 0) return [];
  /** Deduplicate envelopes returned through overlapping selected resource postings. */
  const events = new Map<string, InventoryCommittedEvent>();
  /** Resume only after the final durable sequence of the preceding selected page. */
  let afterRecordSequence: number | undefined;
  do {
    const page = await storage.queryInventoryEventsByResourceKeys({
      resourceKeys, ...(afterRecordSequence === undefined ? {} : { afterRecordSequence }), limit: 1_000,
    });
    if (page.throughRecordSequence !== recordSequence) return undefined;
    for (const event of page.events) events.set(event.eventId, event);
    afterRecordSequence = page.nextAfterRecordSequence;
  } while (afterRecordSequence !== undefined);
  return [...events.values()].sort(compareWhereaboutsEventSequence);
}

/** Retained cohort history and the exact current rows needed to complete it under one publication fence. */
interface IndexedWhereaboutsHistory {
  /** Event-only indexes consumed by the shared lifecycle reducer after current positions are captured. */
  readonly state: Pick<InventoryWhereaboutsReadState,
    "events" | "eventIdsBySequence" | "eventSequencesByWhereaboutsId"
  >;
  /** Exact item/cohort pairs include membership inherited from retained correction roots. */
  readonly cohortsByItemId: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Index retained cohort events and return their current-position hydration pairs together. */
function buildIndexedWhereaboutsReadState(
  orderedEvents: readonly InventoryCommittedEvent[],
  whereaboutsIds: ReadonlySet<string>,
): IndexedWhereaboutsHistory {
  /** Own the exact hydration pairs derived during this event-indexing pass. */
  const cohortsByItemId = new Map<string, Set<string>>();
  /** Retain exact journal envelopes so corrections can resolve their original roots. */
  const events = createInventorySparseRecord<InventoryCommittedEvent>();
  /** Preserve durable sequence lookup for the shared lifecycle reducer. */
  const eventIdsBySequence = createInventorySparseRecord<string>();
  /** Index only the requested cohort histories, including history-only impacts. */
  const eventSequencesByWhereaboutsId = createInventorySparseRecord<readonly number[]>();
  /** Group durable event sequences by inherited cohort membership for the shared lifecycle reducer. */
  const sequencesByCohort = new Map<string, number[]>();
  for (const event of orderedEvents) {
    setInventorySparseRecordValue(events, event.eventId, event);
    setInventorySparseRecordValue(eventIdsBySequence, String(event.recordSequence), event.eventId);
    /** Corrections with no physical delta inherit their retained root's cohort membership. */
    const rootId = event.correction?.correctsEventId;
    /** Journal order makes the original committed root available before its correction. */
    const root = rootId === undefined ? undefined : inventorySparseRecordValue(events, rootId);
    /** Derive selected position evidence once for both lifecycle indexing and current hydration. */
    const itemMembership = inventoryEventWhereaboutsItemMembership(event, root, whereaboutsIds);
    for (const whereaboutsId of inventoryEventWhereaboutsMembershipFromItems(event, itemMembership)) {
      if (!whereaboutsIds.has(whereaboutsId)) continue;
      /** Keep every retained envelope in the selected cohort's durable sequence order. */
      const sequences = sequencesByCohort.get(whereaboutsId);
      if (sequences === undefined) sequencesByCohort.set(whereaboutsId, [event.recordSequence]);
      else sequences.push(event.recordSequence);
    }
    for (const [whereaboutsId, itemIds] of itemMembership) {
      for (const itemId of itemIds) {
        /** Hydrate only exact item/cohort pairs retained by the selected history. */
        let cohorts = cohortsByItemId.get(itemId);
        if (cohorts === undefined) cohortsByItemId.set(itemId, cohorts = new Set());
        cohorts.add(whereaboutsId);
      }
    }
  }
  for (const [id, sequences] of sequencesByCohort) setInventorySparseRecordValue(eventSequencesByWhereaboutsId, id, sequences);
  return {
    /** Event indexes remain independent of the current positions captured by the caller. */
    state: {
      /** Retained envelopes include the original roots needed by correction history. */
      events,
      /** Resolve durable journal sequence to the exact retained envelope. */
      eventIdsBySequence,
      /** Preserve history-only cohorts even when no hydration pair was collected. */
      eventSequencesByWhereaboutsId,
    },
    /** Pass exact hydration membership as a result rather than mutating a caller-owned map. */
    cohortsByItemId,
  };
}

/** Build only the current indexes needed by the existing cohort and item filters. */
function indexScopedWhereaboutsPositions(rows: readonly InventoryStockPosition[]): InventoryWhereaboutsPositionReadState {
  /** Keep the actual captured current rows, independent of temporary history candidates. */
  const positions = createInventorySparseRecord<InventoryStockPosition>();
  /** Resolve current cohort filters to those captured row identities. */
  const positionIdsByWhereaboutsId = createInventorySparseRecord<readonly string[]>();
  /** Resolve current item filters without adding unrelated item rows. */
  const positionIdsByItemId = createInventorySparseRecord<readonly string[]>();
  /** Index each captured position under its unresolved cohort for exact-cohort filters. */
  const cohortPositionIds = new Map<string, string[]>();
  /** Index the same captured positions by item for the shared item filter. */
  const itemPositionIds = new Map<string, string[]>();
  for (const position of rows) {
    const positionId = inventoryStockPositionIdentity(position.key);
    if (inventorySparseRecordValue(positions, positionId) !== undefined) continue;
    setInventorySparseRecordValue(positions, positionId, position);
    if (position.key.whereaboutsId !== undefined) appendScopedPositionId(cohortPositionIds, position.key.whereaboutsId, positionId);
    appendScopedPositionId(itemPositionIds, position.key.itemId, positionId);
  }
  for (const [id, ids] of cohortPositionIds) setInventorySparseRecordValue(positionIdsByWhereaboutsId, id, ids);
  for (const [id, ids] of itemPositionIds) setInventorySparseRecordValue(positionIdsByItemId, id, ids);
  return { positions, positionIdsByWhereaboutsId, positionIdsByItemId };
}

/** Append each captured position to the exact item and cohort indexes consumed by existing filters. */
function appendScopedPositionId(buckets: Map<string, string[]>, key: string, positionId: string): void {
  const values = buckets.get(key);
  if (values === undefined) buckets.set(key, [positionId]);
  else values.push(positionId);
}

/** Keep cohort reduction in the journal's durable order. */
function compareWhereaboutsEventSequence(left: InventoryCommittedEvent, right: InventoryCommittedEvent): number {
  return left.recordSequence - right.recordSequence;
}
