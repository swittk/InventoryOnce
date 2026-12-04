import { inventoryEventWhereaboutsItemMembership } from "./whereabouts-membership.js";
import { compareInventoryIdentityText } from "./ordering.js";
import {
  InventoryEventKind,
  type InventoryCommittedEvent,
  type InventoryEventDraft,
} from "./events.js";
import {
  InventoryStockWhereaboutsState,
  inventoryStockPositionIdentity,
  type InventoryStockPosition,
} from "./model.js";
import type { InventoryProjectionState } from "./projection.js";
import { inventorySparseRecordValue } from "./sparse-record.js";

/** Actual current-position indexes needed by the shared unresolved stock filters. */
export type InventoryWhereaboutsPositionReadState = Pick<InventoryProjectionState,
  "positions" | "positionIdsByWhereaboutsId" | "positionIdsByItemId"
>;

/** Actual event and position indexes needed to interpret complete selected whereabouts cohorts. */
export type InventoryWhereaboutsReadState = InventoryWhereaboutsPositionReadState & Pick<InventoryProjectionState,
  "events" | "eventIdsBySequence" | "eventSequencesByWhereaboutsId"
>;

/** Physical/lifecycle meaning one retained event has for a whereabouts cohort. */
export enum InventoryWhereaboutsAction {
  /** Stock intentionally ceased to have a direct placement while remaining inventory. */
  Detached = "detached",
  /** Stock became genuinely missing while remaining accounted-for inventory. */
  MarkedMissing = "marked-missing",
  /** Detached or missing stock regained one known direct placement. */
  Placed = "placed",
  /** Stock in this cohort left the inventory world through issue/dispense/use. */
  Issued = "issued",
  /** Stock in this cohort was explicitly destroyed/discarded. */
  Scrapped = "scrapped",
  /** A physical count changed the accounted quantity in this cohort. */
  CountAdjusted = "count-adjusted",
  /** An append-only correction changed the retained interpretation of this cohort. */
  Corrected = "corrected",
  /** One late historical-repair envelope changed this cohort's retained lifecycle evidence. */
  HistoricallyRepaired = "historically-repaired",
  /** Another conserved dimension change affected this cohort without resolving it. */
  Reclassified = "reclassified",
}

/** One retained event and its exact physical meaning for a single whereabouts cohort. */
export interface InventoryWhereaboutsHistoryEvent {
  /** Complete immutable event retaining actor, source reference, reason, and exact effects. */
  readonly event: InventoryCommittedEvent;
  /** Cohort-specific meanings derived from the event's exact conserved movement. */
  readonly actions: readonly InventoryWhereaboutsAction[];
}

/** Complete append-only history plus any current stock for one whereabouts cohort. */
export interface InventoryWhereaboutsLifecycle {
  /** Stable kernel-owned identity shared by every unresolved split of this cohort. */
  readonly whereaboutsId: string;
  /** Item identities that have participated in this cohort's retained history. */
  readonly itemIds: readonly string[];
  /** Current unresolved stock rows; empty means the cohort is fully resolved. */
  readonly currentPositions: readonly InventoryStockPosition[];
  /** First retained event that introduced this lifecycle identity. */
  readonly originEvent: InventoryCommittedEvent;
  /** Every retained event touching/correcting this cohort in durable sequence order. */
  readonly history: readonly InventoryWhereaboutsHistoryEvent[];
  /** Whether no current detached/missing stock remains for this cohort. */
  readonly resolved: boolean;
}

/** Filters for append-only whereabouts lifecycle/history reads. */
export interface InventoryWhereaboutsHistoryQuery {
  /** Optional exact lifecycle identities. */
  readonly whereaboutsIds?: readonly string[];
  /** Optional item identities that must occur in the lifecycle. */
  readonly itemIds?: readonly string[];
  /** Optional physical outcomes/actions that must occur in retained history. */
  readonly actions?: readonly InventoryWhereaboutsAction[];
  /** Optional resolution state; omission returns current and resolved lifecycles. */
  readonly resolved?: boolean;
}

/** Reuse a shared event only until its last selected cohort consumes it. */
interface InventoryWhereaboutsSharedItemMembership {
  /** Exact selected item sets derived once from the retained event and its correction root. */
  readonly itemsByCohort: ReadonlyMap<string, ReadonlySet<string>>;
  /** Selected cohorts, including history-only impacts, that occur later in the lifecycle traversal. */
  remainingConsumers: number;
  /** Actual Set members retained until the last selected cohort releases this entry. */
  readonly itemMembershipCount: number;
}

/** Build lifecycles from current stock and complete retained history for each selected cohort, including correction roots. */
export function inventoryWhereaboutsLifecycles(
  projection: InventoryWhereaboutsReadState,
  onlyWhereaboutsIds?: ReadonlySet<string>
): readonly InventoryWhereaboutsLifecycle[] {
  /** Cohort ids selected directly from the rebuildable projection index. */
  const lifecycleIds =
    onlyWhereaboutsIds === undefined
      ? Object.keys(projection.eventSequencesByWhereaboutsId)
      : [...onlyWhereaboutsIds];
  lifecycleIds.sort(compareInventoryIdentityText);
  /** Mutable history/item accumulator keyed by exact lifecycle identity. */
  const builders = new Map<
    string,
    {
      /** Retained event records in durable sequence order. */
      readonly history: InventoryWhereaboutsHistoryEvent[];
      /** Every item identity named by those retained events. */
      readonly itemIds: Set<string>;
      /** Current unresolved rows added after indexed history replay. */
      readonly currentPositions: InventoryStockPosition[];
    }
  >();
  /** Multiple selected cohorts can reuse one event derivation; an exact single cohort cannot. */
  const itemMembershipByEventId = lifecycleIds.length > 1
    ? new Map<string, InventoryWhereaboutsSharedItemMembership>()
    : undefined;
  /** Positive membership charges bound both retained items and shared entries by the selected cohort count. */
  const membershipCacheBudget = lifecycleIds.length;
  /** Count live retained Set members independently of the number of shared history events. */
  let cachedItemMembershipCount = 0;
  /** Determine future consumers without retaining a counter for every disjoint event. */
  const remainingCohorts = itemMembershipByEventId === undefined ? undefined : new Set(lifecycleIds);
  /** Bound membership collection before allocation for both exact and multi-cohort reads. */
  const selectedCohorts = onlyWhereaboutsIds ?? new Set(lifecycleIds);
  /** Retain at most one identity per failed shared-map attempt among events encountered in selected histories. */
  const nonretainedMembershipEvents = new Set<string>();
  for (const whereaboutsId of lifecycleIds) {
    remainingCohorts?.delete(whereaboutsId);
    /** Uncached histories need item sets only for the cohort currently being reduced. */
    const currentCohort = new Set([whereaboutsId]);
    const sequences =
      inventorySparseRecordValue(
        projection.eventSequencesByWhereaboutsId,
        whereaboutsId
      ) ?? [];
    if (sequences.length === 0) continue;
    const builder = {
      history: [] as InventoryWhereaboutsHistoryEvent[],
      itemIds: new Set<string>(),
      currentPositions: [] as InventoryStockPosition[],
    };
    for (const sequence of sequences) {
      const eventId = projection.eventIdsBySequence[String(sequence)];
      if (eventId === undefined) {
        throw new Error(
          "Whereabouts history is missing indexed event sequence " +
            String(sequence) +
            "."
        );
      }
      const event = inventorySparseRecordValue(projection.events, eventId);
      if (event === undefined || event.recordSequence !== sequence) {
        throw new Error(
          "Whereabouts history index disagrees at event sequence " +
            String(sequence) +
            "."
        );
      }
      builder.history.push({
        event,
        actions: inventoryWhereaboutsActionsForEvent(event, whereaboutsId),
      });
      /** A retained entry always has another selected history consumer. */
      const cachedMembership = itemMembershipByEventId?.get(eventId);
      /** A disjoint event's map remains local to this one event iteration. */
      let itemMembership = cachedMembership?.itemsByCohort;
      if (itemMembership === undefined) {
        /** Corrections retain the physical membership of their original committed event. */
        const rootId = event.correction?.correctsEventId;
        /** Resolve the retained root from the same immutable history cut. */
        const root = rootId === undefined ? undefined : inventorySparseRecordValue(projection.events, rootId);
        /** Attempt a shared map only while positive retention capacity remains. */
        const canShare = itemMembershipByEventId !== undefined && remainingCohorts !== undefined && remainingCohorts.size > 0 &&
          cachedItemMembershipCount < membershipCacheBudget && !nonretainedMembershipEvents.has(eventId);
        itemMembership = inventoryEventWhereaboutsItemMembership(event, root, canShare ? selectedCohorts : currentCohort);
        if (canShare && itemMembershipByEventId !== undefined && itemMembership.size > 0 &&
            itemMembership.size + (event.historicalImpact?.whereaboutsIds.length ?? 0) > 1) {
          /** Filter before retention so unrelated impact cohorts never enter the cache bookkeeping set. */
          const futureConsumers = new Set<string>();
          for (const cohortId of itemMembership.keys()) {
            if (remainingCohorts?.has(cohortId)) futureConsumers.add(cohortId);
          }
          for (const cohortId of event.historicalImpact?.whereaboutsIds ?? []) {
            if (remainingCohorts?.has(cohortId)) futureConsumers.add(cohortId);
          }
          /** A future cohort named by both physical items and repair impact consumes one cache visit. */
          const remainingConsumers = futureConsumers.size;
          if (remainingConsumers > 0) {
            /** Set sizes measure retention without walking the individual item identities again. */
            let itemMembershipCount = 0;
            for (const itemIds of itemMembership.values()) itemMembershipCount += itemIds.size;
            // Empty history-only maps stay local; every shared entry must consume positive capacity.
            if (itemMembershipCount > 0 && itemMembershipCount <= membershipCacheBudget - cachedItemMembershipCount) {
              itemMembershipByEventId.set(eventId, {
                /** Reuse the existing immutable result without copying its maps or sets. */
                itemsByCohort: itemMembership,
                /** Release the entry immediately after these remaining consumers have used it. */
                remainingConsumers,
                /** Return this exact retention capacity when the last consumer releases the entry. */
                itemMembershipCount,
              });
              cachedItemMembershipCount += itemMembershipCount;
            } else if (itemMembershipCount > 0) nonretainedMembershipEvents.add(eventId);
          }
        }
      } else if (cachedMembership !== undefined) {
        cachedMembership.remainingConsumers -= 1;
        if (cachedMembership.remainingConsumers === 0) {
          itemMembershipByEventId?.delete(eventId);
          cachedItemMembershipCount -= cachedMembership.itemMembershipCount;
        }
      }
      for (const itemId of itemMembership.get(whereaboutsId) ?? []) {
        builder.itemIds.add(itemId);
      }
    }
    builders.set(whereaboutsId, builder);
  }
  /** Only unresolved cohorts have live positions; history includes resolved cohorts. */
  const cohortIds =
    onlyWhereaboutsIds === undefined
      ? Object.keys(projection.positionIdsByWhereaboutsId)
      : onlyWhereaboutsIds;
  for (const whereaboutsId of cohortIds) {
    const positionIds =
      inventorySparseRecordValue(
        projection.positionIdsByWhereaboutsId,
        whereaboutsId
      ) ?? [];
    for (const positionId of positionIds) {
      const position = inventorySparseRecordValue(
        projection.positions,
        positionId
      );
      if (
        position === undefined ||
        position.key.whereaboutsId !== whereaboutsId
      ) {
        throw new Error(
          "Whereabouts cohort-position index disagrees with current stock."
        );
      }
      const builder = builders.get(whereaboutsId);
      if (builder === undefined) {
        throw new Error(
          "Current whereabouts '" +
            whereaboutsId +
            "' has no retained originating event."
        );
      }
      builder.itemIds.add(position.key.itemId);
      builder.currentPositions.push(position);
    }
  }
  const result: InventoryWhereaboutsLifecycle[] = [];
  for (const [whereaboutsId, builder] of builders) {
    const origin = builder.history[0]?.event;
    if (origin === undefined) {
      throw new Error(
        "Whereabouts '" + whereaboutsId + "' has no retained origin event."
      );
    }
    builder.currentPositions.sort(compareInventoryWhereaboutsPosition);
    const itemIds = [...builder.itemIds];
    itemIds.sort(compareInventoryIdentityText);
    result.push({
      whereaboutsId,
      itemIds,
      currentPositions: builder.currentPositions,
      originEvent: origin,
      history: builder.history,
      resolved: builder.currentPositions.length === 0,
    });
  }
  result.sort(compareInventoryWhereaboutsLifecycle);
  return result;
}

/** Filter cohort lifecycles; scoped callers must supply each selected cohort's complete retained history, including correction roots. */
export function findInventoryWhereaboutsHistory(
  projection: InventoryWhereaboutsReadState,
  query: InventoryWhereaboutsHistoryQuery = {}
): readonly InventoryWhereaboutsLifecycle[] {
  const whereaboutsIds = normalizeOptionalWhereaboutsFilter(
    query.whereaboutsIds,
    "whereaboutsIds"
  );
  const itemIds = normalizeOptionalWhereaboutsFilter(query.itemIds, "itemIds");
  const actions =
    query.actions === undefined
      ? undefined
      : normalizeWhereaboutsActions(query.actions);
  // Unresolved cohorts necessarily own current positions; avoid replaying
  // the entire resolved-history index before applying this cheap state filter.
  const candidateWhereaboutsIds =
    query.resolved === false
      ? new Set(
          (
            whereaboutsIds === undefined
              ? Object.keys(projection.positionIdsByWhereaboutsId)
              : [...whereaboutsIds]
          ).filter(
            /** Only live cohorts need their indexed history materialized. */
            (whereaboutsId) =>
              (inventorySparseRecordValue(
                projection.positionIdsByWhereaboutsId,
                whereaboutsId
              )?.length ?? 0) > 0
          )
        )
      : whereaboutsIds;
  const result: InventoryWhereaboutsLifecycle[] = [];
  for (const lifecycle of inventoryWhereaboutsLifecycles(
    projection,
    candidateWhereaboutsIds
  )) {
    if (
      whereaboutsIds !== undefined &&
      !whereaboutsIds.has(lifecycle.whereaboutsId)
    ) {
      continue;
    }
    if (
      itemIds !== undefined &&
      !lifecycle.itemIds.some(
        /** Match one lifecycle item against the requested identity set. */
        (itemId) => itemIds.has(itemId)
      )
    ) {
      continue;
    }
    if (query.resolved !== undefined && lifecycle.resolved !== query.resolved) {
      continue;
    }
    if (
      actions !== undefined &&
      !lifecycle.history.some(
        /** Match at least one retained event action against the requested outcomes. */
        (entry) =>
          entry.actions.some(
            /** Match one retained action against the requested action filter. */
            (action) => actions.has(action)
          )
      )
    ) {
      continue;
    }
    result.push(lifecycle);
  }
  return result;
}

/** Whether an assertion directly references this exact whereabouts cohort. */
function inventoryEventDirectlyTouchesWhereabouts(
  event: InventoryEventDraft,
  whereaboutsId: string
): boolean {
  for (const effect of event.stockEffects) {
    if (effect.position.whereaboutsId === whereaboutsId) return true;
  }
  for (const transfer of event.positiveLayerProvenanceTransfers ?? []) {
    if (
      transfer.from.whereaboutsId === whereaboutsId ||
      transfer.to.whereaboutsId === whereaboutsId
    ) return true;
  }
  for (const override of event.positiveLayerProvenanceOverrides ?? []) {
    if (override.position.whereaboutsId === whereaboutsId) return true;
  }
  return false;
}

/** Derive one event's physical meaning for an exact whereabouts lifecycle identity. */
function inventoryWhereaboutsActionsForEvent(
  event: InventoryEventDraft,
  whereaboutsId: string
): readonly InventoryWhereaboutsAction[] {
  const actions = new Set<InventoryWhereaboutsAction>();
  if (event.kind === InventoryEventKind.HistoricalRepair) {
    actions.add(InventoryWhereaboutsAction.HistoricallyRepaired);
    for (const assertion of event.historicalRepair?.assertions ?? []) {
      if (!inventoryEventDirectlyTouchesWhereabouts(
        assertion.event,
        whereaboutsId
      )) {
        continue;
      }
      for (const action of inventoryWhereaboutsActionsForEvent(
        assertion.event,
        whereaboutsId
      )) {
        actions.add(action);
      }
    }
    const ordered = [...actions];
    ordered.sort(compareInventoryIdentityText);
    return ordered;
  }
  if (event.kind === InventoryEventKind.Correction) {
    actions.add(InventoryWhereaboutsAction.Corrected);
    return [...actions];
  }
  const hasNegativeEffect = event.stockEffects.some(
    /** Match one outbound effect from this exact unresolved cohort. */
    (effect) =>
      effect.position.whereaboutsId === whereaboutsId &&
      effect.measurementsDelta.primary.quantity.amountMinor < 0
  );
  if (event.kind === InventoryEventKind.Issue && hasNegativeEffect) {
    actions.add(InventoryWhereaboutsAction.Issued);
  }
  if (event.kind === InventoryEventKind.Scrap && hasNegativeEffect) {
    actions.add(InventoryWhereaboutsAction.Scrapped);
  }
  if (
    event.kind === InventoryEventKind.CountAdjustment &&
    event.stockEffects.some(
      /** Match one counted row in this exact unresolved cohort. */
      (effect) => effect.position.whereaboutsId === whereaboutsId
    )
  ) {
    actions.add(InventoryWhereaboutsAction.CountAdjusted);
  }
  for (const transfer of event.positiveLayerProvenanceTransfers ?? []) {
    const fromId = transfer.from.whereaboutsId;
    const toId = transfer.to.whereaboutsId;
    if (toId === whereaboutsId && fromId !== whereaboutsId) {
      if (
        transfer.to.whereaboutsState ===
        InventoryStockWhereaboutsState.Detached
      ) {
        actions.add(InventoryWhereaboutsAction.Detached);
      } else if (
        transfer.to.whereaboutsState === InventoryStockWhereaboutsState.Missing
      ) {
        actions.add(InventoryWhereaboutsAction.MarkedMissing);
      }
    } else if (fromId === whereaboutsId && toId === whereaboutsId) {
      if (
        transfer.to.whereaboutsState === InventoryStockWhereaboutsState.Missing &&
        transfer.from.whereaboutsState !== InventoryStockWhereaboutsState.Missing
      ) {
        actions.add(InventoryWhereaboutsAction.MarkedMissing);
      } else {
        actions.add(InventoryWhereaboutsAction.Reclassified);
      }
    } else if (fromId === whereaboutsId && toId !== whereaboutsId) {
      if (transfer.to.placementNodeId !== undefined) {
        actions.add(InventoryWhereaboutsAction.Placed);
      } else {
        actions.add(InventoryWhereaboutsAction.Reclassified);
      }
    }
  }
  if (actions.size === 0) {
    const createsCohortDirectly =
      event.kind === InventoryEventKind.Opening ||
      event.kind === InventoryEventKind.Receipt;
    const positiveUnresolved = createsCohortDirectly
      ? event.stockEffects.find(
          /** Find an unresolved destination when an opening/import created the cohort directly. */
          (effect) =>
            effect.position.whereaboutsId === whereaboutsId &&
            effect.measurementsDelta.primary.quantity.amountMinor > 0
        )?.position
      : undefined;
    if (
      positiveUnresolved?.whereaboutsState ===
      InventoryStockWhereaboutsState.Detached
    ) {
      actions.add(InventoryWhereaboutsAction.Detached);
    } else if (
      positiveUnresolved?.whereaboutsState ===
      InventoryStockWhereaboutsState.Missing
    ) {
      actions.add(InventoryWhereaboutsAction.MarkedMissing);
    } else {
      actions.add(InventoryWhereaboutsAction.Reclassified);
    }
  }
  const ordered = [...actions];
  ordered.sort(compareInventoryIdentityText);
  return ordered;
}

/** Normalize one optional identity set and reject ambiguous empty filters. */
function normalizeOptionalWhereaboutsFilter(
  values: readonly string[] | undefined,
  label: string
): ReadonlySet<string> | undefined {
  if (values === undefined) return undefined;
  if (values.length === 0) {
    throw new Error(`Whereabouts history ${label} must be omitted instead of empty.`);
  }
  const result = new Set<string>();
  for (const value of values) {
    if (
      typeof value !== "string" ||
      value.trim().length === 0 ||
      value !== value.trim()
    ) {
      throw new Error(
        `Whereabouts history ${label} contains an invalid identity.`
      );
    }
    result.add(value);
  }
  return result;
}

/** Normalize one action filter and reject empty/unknown runtime values. */
function normalizeWhereaboutsActions(
  values: readonly InventoryWhereaboutsAction[]
): ReadonlySet<InventoryWhereaboutsAction> {
  if (values.length === 0) {
    throw new Error("Whereabouts history actions must be omitted instead of empty.");
  }
  const supported = new Set<InventoryWhereaboutsAction>(
    Object.values(InventoryWhereaboutsAction)
  );
  const result = new Set<InventoryWhereaboutsAction>();
  for (const value of values) {
    if (!supported.has(value)) {
      throw new Error(
        `Whereabouts history contains unknown action '${String(value)}'.`
      );
    }
    result.add(value);
  }
  return result;
}

/** Stable current-position ordering inside one lifecycle. */
function compareInventoryWhereaboutsPosition(
  left: InventoryStockPosition,
  right: InventoryStockPosition
): number {
  return compareInventoryIdentityText(
    inventoryStockPositionIdentity(left.key),
    inventoryStockPositionIdentity(right.key)
  );
}

/** Stable lifecycle ordering by first durable occurrence, then exact identity. */
function compareInventoryWhereaboutsLifecycle(
  left: InventoryWhereaboutsLifecycle,
  right: InventoryWhereaboutsLifecycle
): number {
  const bySequence =
    left.originEvent.recordSequence - right.originEvent.recordSequence;
  if (bySequence !== 0) return bySequence;
  return compareInventoryIdentityText(left.whereaboutsId, right.whereaboutsId);
}
