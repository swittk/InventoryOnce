import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import { inventoryCatalogBootstrapIsAvailable } from "./scoped-catalog-context.js";
import type { InventoryReservationStockSource } from "./reservation-stock.js";
import { inventoryCatalogRootFromSnapshot } from "./keyed-catalog-store.js";
import { stampInventoryOperationReplay } from "./operation-replay.js";
import {
  inventoryIntentFingerprint,
  inventoryMetadataFingerprint,
} from "./canonical.js";
import {
  assertInventoryCatalogRetainsSnapshot,
  inventoryCatalogSnapshot,
  type InventoryCatalog,
} from "./catalog.js";
import type { InventoryCountBookResult } from "./counts.js";
import {
  createInventoryCountBookDelta,
  createInventoryReservationBookDelta,
  inventoryDurablePlanDigest,
  inventoryWorldContentRoots,
  type InventoryReservationBookDelta,
} from "./integrity.js";
import {
  assertInventoryEpochMilliseconds,
  commitInventoryEvent,
  InventoryEventKind,
  InventoryTransferLifecycleAction,
  type InventoryCommittedEvent,
  type InventoryEventDraft,
} from "./events.js";
import {
  InventoryDeficitPolicy,
  applyInventoryCommittedEvent,
} from "./projection.js";
import {
  assertInventoryReservationsFeasible,
  assertInventoryAffectedReservationsFeasible,
  inventoryReservationCompetitionBookForPositions,
  inspectWorkingInventoryReservationFeasibility,
  InventoryReservationFeasibilityStatus,
  InventoryReservationOperationKind,
  InventoryReservationStatus,
  type InventoryReservation,
  type InventoryReservationBook,
  type InventoryWorkingReservationFeasibilityGroup,
  type InventoryReservationBookResult,
} from "./reservations.js";
import { inventoryMeasurementAt } from "./measurements.js";
import { inventoryStockPositionIdentity } from "./model.js";
import { compareWorkingQuantities } from "./quantity-storage.js";
import { negateQuantity, quantityEq } from "./quantity.js";
import { inventoryStockSelectorIdentity } from "./selectors.js";
import { inventorySparseRecordValue } from "./sparse-record.js";
import {
  InventoryApplyingOperationConflictError,
  InventoryDurableOperationState,
  InventoryWorldRevisionConflictError,
  type InventoryDurableOperation,
  type InventoryDurableOperationPlan,
  type InventoryDurableStorage,
  type InventoryOperationReceipt,
} from "./storage.js";
import type { InventoryWorldState } from "./world.js";

/** Clock used only for durable record time; real event time comes from command input. */
export interface InventoryClock {
  /** Return one safe-integer epoch millisecond instant for durable recording. */
  nowEpochMs(): number;
}

/** Inputs passed to one pure operation planner before anything is frozen. */
export interface InventoryOperationPlanningContext {
  /** Current fully published world snapshot. */
  readonly world: InventoryWorldState;
  /** Durable record time chosen for this planning attempt. */
  readonly recordedAtEpochMs: number;
}

/** How one operation treats active claims after physical stock changes. */
export enum InventoryReservationProtection {
  /** Keep the complete affected claim component fulfillable; operations without a component proof check all active claims. */
  ProtectClaims = "protect-claims",
  /** Record explicit physical truth even when outstanding claims become short. */
  RecordPhysicalTruth = "record-physical-truth",
}

/** Pure next-world plan produced from one published revision. */
export interface InventoryOperationPlan {
  /** Optional immutable event draft changing stock/traceability truth. */
  readonly event?: InventoryEventDraft;
  /** Result returned by one reservation state-machine action. */
  readonly reservationResult?: InventoryReservationBookResult;
  /** Result returned by one count state-machine action. */
  readonly countResult?: InventoryCountBookResult;
  /** Reservation identity changed by this operation. */
  readonly reservationId?: string;
  /** Count identity changed by this operation. */
  readonly countId?: string;
  /** Override claim protection for a deliberate coordinator operation. Ordinary recording leaves claims intact. */
  readonly reservationProtection?: InventoryReservationProtection;
}

/** Result returned by one committed or exactly replayed operation. */
export interface CommitInventoryOperationResult {
  /** Frozen replay receipt. */
  readonly receipt: InventoryOperationReceipt;
  /**
   * Latest published world observed after this operation completed.
   * Use `receipt.worldRevision` for this operation's exact published revision.
   */
  readonly world: InventoryWorldState;
  /** Committed event when the operation has one. */
  readonly event?: InventoryCommittedEvent;
  /** True when this operation identity already existed before this call completed. */
  readonly replayed: boolean;
}

/** Inputs for planning/freezing/publishing one inventory operation. */
export interface CommitInventoryOperationInput {
  /** Catalogue coherent with the produced logical plan, or definitions resolved from each captured planning world. */
  readonly catalog: InventoryCatalog | ((world: InventoryWorldState) => InventoryCatalog);
  /** Durable adapter. */
  readonly storage: InventoryDurableStorage;
  /** Stable operation/idempotency identity. */
  readonly operationId: string;
  /** Stable command-intent fingerprint. */
  readonly intentFingerprint: string;
  /** Optional reject-only check of frozen evidence after fingerprint equality, before any retained operation resumes. */
  readonly assertRetainedIntent?: (operation: InventoryDurableOperation) => void;
  /** Durable record-time clock. */
  readonly clock: InventoryClock;
  /** Whether explicit negative physical stock is permitted. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Pure planner converting the current world into one complete logical operation. */
  readonly plan: (
    context: InventoryOperationPlanningContext
  ) => InventoryOperationPlan | Promise<InventoryOperationPlan>;
  /** Bounded retries for races with another completed world revision. */
  readonly maxRevisionRetries?: number;
}

/**
 * Plan against one published snapshot, freeze the complete next world, then publish/repair it.
 * A crash after begin no longer needs the original planner because the durable plan is complete.
 */
export async function commitInventoryOperation({
  catalog,
  storage,
  operationId,
  intentFingerprint,
  assertRetainedIntent,
  clock,
  deficitPolicy,
  plan,
  maxRevisionRetries = 8,
}: CommitInventoryOperationInput): Promise<CommitInventoryOperationResult> {
  assertOperationIdentity(operationId, intentFingerprint);
  assertPositiveSafeInteger(maxRevisionRetries, "maxRevisionRetries");

  /** Replay an already frozen operation before consulting mutable physical stock. */
  const readReplay = async (): Promise<CommitInventoryOperationResult | undefined> => {
    const existing = await storage.readOperation(operationId);
    if (existing === undefined) return undefined;
    assertSameIntent(existing, intentFingerprint);
    assertRetainedIntent?.(existing);
    const receipt = existing.state === InventoryDurableOperationState.Completed
      ? existing.receipt : await resumeInventoryDurableOperation(storage, operationId);
    const completedWorld = await storage.readWorld();
    const event = completedInventoryOperationEvent(receipt, completedWorld);
    return {
      receipt,
      world: completedWorld,
      ...(event === undefined ? {} : { event }),
      replayed: true,
    };
  };
  const replay = await readReplay();
  if (replay !== undefined) return replay;

  for (let attempt = 0; attempt < maxRevisionRetries; attempt += 1) {
    const world = await storage.readWorld();
    const recordedAtEpochMs = clock.nowEpochMs();
    assertInventoryEpochMilliseconds(recordedAtEpochMs, "inventory durable record time");
    let durablePlan: InventoryDurableOperationPlan;
    try {
      /** Ordinary canonical commands follow the current world after each publication conflict. */
      const planningCatalog = typeof catalog === "function" ? catalog(world) : catalog;
      assertInventoryCatalogRetainsSnapshot(planningCatalog, world.catalog);
      const logicalPlan = await plan({ world, recordedAtEpochMs });
      durablePlan = createDurableOperationPlan({ catalog: planningCatalog, world, recordedAtEpochMs, operationId, intentFingerprint, deficitPolicy, logicalPlan });
    } catch (error) {
      // A matching caller may have published before this attempt read its planning world.
      const concurrent = await readReplay();
      if (concurrent !== undefined) return concurrent;
      throw error;
    }
    try {
      const beginResult = await storage.begin({
        operationId,
        intentFingerprint,
        baseRevision: world.revision,
        /** A retained kernel fact keeps its original record time when a durable receipt is first bound. */
        recordedAtEpochMs: durablePlan.receipt.recordedAtEpochMs,
        plan: durablePlan,
      });
      const begun = beginResult.operation;
      assertSameIntent(begun, intentFingerprint);
      if (!beginResult.created) assertRetainedIntent?.(begun);
      const receipt = await resumeInventoryDurableOperation(
        storage,
        operationId
      );
      const completedWorld = await storage.readWorld();
      const event = completedInventoryOperationEvent(receipt, completedWorld);
      return {
        receipt,
        world: completedWorld,
        ...(event === undefined ? {} : { event }),
        replayed: !beginResult.created,
      };
    } catch (error) {
      if (error instanceof InventoryWorldRevisionConflictError) continue;
      if (error instanceof InventoryApplyingOperationConflictError) {
        await resumeInventoryDurableOperation(
          storage,
          error.applyingOperationId
        );
        continue;
      }
      throw error;
    }
  }
  // A winner may have begun while the final revision conflict was returned.
  const concurrent = await readReplay();
  if (concurrent !== undefined) return concurrent;
  throw new Error(
    `Inventory operation '${operationId}' could not freeze a current world revision after ${maxRevisionRetries} attempts.`
  );
}

/** Resolve the committed event named by a completed receipt from the freshly published world. */
function completedInventoryOperationEvent(
  receipt: InventoryOperationReceipt,
  world: InventoryWorldState
): InventoryCommittedEvent | undefined {
  if (receipt.eventId === undefined) return undefined;
  const event = inventorySparseRecordValue(
    world.projection.events,
    receipt.eventId
  );
  if (event === undefined) {
    throw new Error(
      `Completed inventory operation receipt references missing event '${receipt.eventId}'.`
    );
  }
  return event;
}

/** Inputs for converting one logical plan into a complete semantically checked durable plan. */
interface CreateDurableOperationPlanInput {
  /** Frozen catalogue. */
  readonly catalog: InventoryCatalog;
  /** Published base world. */
  readonly world: InventoryWorldState;
  /** Frozen durable record time. */
  readonly recordedAtEpochMs: number;
  /** Stable operation identity. */
  readonly operationId: string;
  /** Negative physical stock rule. */
  readonly deficitPolicy: InventoryDeficitPolicy;
  /** Frozen public command identity, before planning changes its event. */
  readonly intentFingerprint: string;
  /** Pure logical plan. */
  readonly logicalPlan: InventoryOperationPlan;
}

/** Build a checked next-world manifest and bind its receipt to the committed fact's record time. */
function createDurableOperationPlan({
  catalog,
  world,
  recordedAtEpochMs,
  operationId,
  intentFingerprint,
  deficitPolicy,
  logicalPlan,
}: CreateDurableOperationPlanInput): InventoryDurableOperationPlan {
  // Once a catalogue exists in durable truth, normal commands cannot smuggle newer definitions
  // into the next world. Publish that complete retained catalogue as its own event first.
  if (
    !inventoryCatalogBootstrapIsAvailable(world.catalogCommitment, world.projection.lastRecordSequence) &&
    world.catalog.digest !== catalog.digest &&
    logicalPlan.event?.kind !== InventoryEventKind.CatalogPublication
  ) {
    throw new Error(
      "Inventory command uses unpublished catalogue revisions; publish the retained inventory catalogue first."
    );
  }
  if (
    logicalPlan.event?.kind === InventoryEventKind.CatalogPublication &&
    logicalPlan.event.catalogDelta === undefined &&
    logicalPlan.event.catalogDigest !== catalog.digest
  ) {
    throw new Error(
      "Inventory catalogue-publication event must publish the complete catalogue used by this operation."
    );
  }
  const receipt: InventoryOperationReceipt = {
    operationId,
    recordedAtEpochMs,
    worldRevision: world.revision + 1,
    ...(logicalPlan.event === undefined
      ? {}
      : { eventId: logicalPlan.event.eventId }),
    ...(logicalPlan.reservationId === undefined
      ? {}
      : { reservationId: logicalPlan.reservationId }),
    ...(logicalPlan.countId === undefined
      ? {}
      : { countId: logicalPlan.countId }),
  };
  const firstCommittedEvent =
    logicalPlan.event === undefined
      ? undefined
      : commitInventoryEvent(
          // An existing kernel fact has no originating durable receipt. Leave its
          // intent intact for the reducer's comparison; stamp only a new fact.
          inventorySparseRecordValue(
            world.projection.eventIdByOperationId,
            logicalPlan.event.operationId
          ) === undefined
            ? stampInventoryOperationReplay(logicalPlan.event, intentFingerprint, receipt)
            : logicalPlan.event,
          recordedAtEpochMs,
          world.projection.lastRecordSequence + 1
        );
  const appliedEvent =
    firstCommittedEvent === undefined
      ? undefined
      : applyInventoryCommittedEvent({
          catalog,
          state: world.projection,
          event: firstCommittedEvent,
          deficitPolicy,
        });
  const committedEvent = appliedEvent?.event;
  const projection = appliedEvent?.state ?? world.projection;
  const reservations =
    logicalPlan.reservationResult?.book ?? world.reservations;
  const counts = logicalPlan.countResult?.book ?? world.counts;
  const reservationDelta = createInventoryReservationBookDelta(
    world.reservations,
    reservations,
    operationId,
    logicalPlan.reservationId,
    world.projection.placement
  );
  const countDelta = createInventoryCountBookDelta(
    world.counts,
    counts,
    operationId,
    logicalPlan.countId
  );
  // A validated release or expiry only removes one active claim. With no event,
  // it cannot reduce the stock available to any reservation that remains active.
  const closesReservationWithoutPhysicalEvent =
    committedEvent === undefined &&
    reservationDelta !== undefined &&
    ((reservationDelta.operation.kind ===
      InventoryReservationOperationKind.Release &&
      reservationDelta.reservation.status ===
        InventoryReservationStatus.Released) ||
      (reservationDelta.operation.kind ===
        InventoryReservationOperationKind.Expire &&
        reservationDelta.reservation.status ===
          InventoryReservationStatus.Expired));
  let consumptionDoesNotIncreaseShortage = false;
  if (
    reservationDelta?.operation.kind ===
    InventoryReservationOperationKind.Consume
  ) {
    assertReservationConsumptionMatchesIssue({
      catalog,
      baseBook: world.reservations,
      reservationDelta,
      committedEvent,
      operationId,
    });
    consumptionDoesNotIncreaseShortage =
      countDelta === undefined &&
      inventoryReservationConsumptionDoesNotIncreaseShortage({
        catalog,
        baseProjection: world.projection,
        baseReservations: world.reservations,
        projection,
        reservations,
        recordedAtEpochMs,
        consumedReservationId: reservationDelta.reservation.reservationId,
      });
  }
  if (
    (logicalPlan.reservationProtection === InventoryReservationProtection.ProtectClaims ||
      (logicalPlan.reservationProtection === undefined && reservationDelta !== undefined)) &&
    !closesReservationWithoutPhysicalEvent &&
    !consumptionDoesNotIncreaseShortage
  ) {
    // Explicit claims use the durable record time, even when their action is backdated.
    // Physical-only recording leaves retained claims and their derived shortages intact.
    // A physical event can remove the very resource that connected surviving claims.
    // Keep its pre-event competition proof; do not rediscover membership from depleted stock.
    if (reservationDelta === undefined && committedEvent?.transferLifecycle?.action === InventoryTransferLifecycleAction.Prepare) {
      // Preparation protects its original source competition component; unrelated existing shortages do not block it.
      const competition = inventoryReservationCompetitionBookForPositions({
        catalog, projection: world.projection, book: world.reservations, atEpochMs: recordedAtEpochMs,
        positions: committedEvent.transferLifecycle.lines.map(
          /** Retain the physical sources before preparation removes their available capacity. */
          (line) => line.sourcePosition),
      });
      assertInventoryReservationsFeasible({ catalog, projection, book: competition, atEpochMs: recordedAtEpochMs });
    } else if (reservationDelta === undefined && committedEvent?.kind === InventoryEventKind.RevisionTransition) {
      // Keep pre-event source edges and real target capacity introduced by the reviewed form rewrite.
      const competition = inventoryReservationCompetitionBookForPositions({
        catalog, projection: world.projection, book: world.reservations, atEpochMs: recordedAtEpochMs,
        positions: committedEvent.stockEffects.map(
          /** Capture both sides before the rewrite changes their exact form capacity. */
          (effect) => effect.position),
        /** Existing or newly funded targets retain their own active claim competition. */
        resultingProjection: projection,
      });
      assertInventoryReservationsFeasible({ catalog, projection, book: competition, atEpochMs: recordedAtEpochMs });
    } else if (reservationDelta === undefined || committedEvent !== undefined) {
      assertInventoryReservationsFeasible({ catalog, projection, book: reservations, atEpochMs: recordedAtEpochMs });
    } else {
      const previousReservation = inventorySparseRecordValue(world.reservations.reservations, reservationDelta.reservation.reservationId);
      assertInventoryAffectedReservationsFeasible({
        catalog, projection, book: reservations, atEpochMs: recordedAtEpochMs,
        reservationId: reservationDelta.reservation.reservationId,
        ...(previousReservation === undefined ? {} : { previousReservation }),
      });
    }
  }
  const catalogSnapshot = inventoryCatalogSnapshot(catalog);
  const catalogCommitment = committedEvent?.catalogDelta?.catalogRoot ?? (world.catalog.digest === catalogSnapshot.digest
    ? world.catalogCommitment : inventoryCatalogRootFromSnapshot(catalogSnapshot));
  const nextWorld: InventoryWorldState = {
    revision: world.revision + 1,
    catalog: catalogSnapshot,
    catalogCommitment,
    projection,
    reservations,
    counts,
  };
  const baseWorldRoot = inventoryWorldContentRoots(world).world;
  const nextRoots = inventoryWorldContentRoots(nextWorld);
  const planWithoutDigest: Omit<InventoryDurableOperationPlan, "planDigest"> = {
    format: "inventoryonce-compact-plan-v1",
    baseWorldRoot,
    catalog: catalogSnapshot,
    catalogRoot: catalog.digest,
    catalogCommitment,
    deficitPolicy,
    ...(committedEvent === undefined ? {} : { event: committedEvent }),
    ...(reservationDelta === undefined ? {} : { reservationDelta }),
    ...(countDelta === undefined ? {} : { countDelta }),
    /** The reducer can return an existing kernel fact recorded before this binding attempt. */
    receipt: committedEvent === undefined || committedEvent.recordedAtEpochMs === receipt.recordedAtEpochMs
      ? receipt
      : {
          ...receipt,
          /** Retain the fact's time without changing present-time reservation checks. */
          recordedAtEpochMs: committedEvent.recordedAtEpochMs,
        },
    nextRoots,
  };
  return {
    ...planWithoutDigest,
    planDigest: inventoryDurablePlanDigest(planWithoutDigest),
  };
}

/** Inputs for checking that one Consume delta is exactly the Issue fact it claims. */
interface AssertReservationConsumptionMatchesIssueInput {
  /** Frozen catalogue used to resolve the reservation measurement axis. */
  readonly catalog: InventoryCatalogLookup;
  /** Published reservation book before the Consume transition. */
  readonly baseBook: InventoryReservationBook;
  /** Validated one-row Consume transition produced by the planner. */
  readonly reservationDelta: InventoryReservationBookDelta;
  /** Committed physical event paired with the Consume transition. */
  readonly committedEvent: InventoryCommittedEvent | undefined;
  /** Stable outer durable operation identity. */
  readonly operationId: string;
}

/** Stable field-complete fingerprint for one normalized reservation lifecycle snapshot. */
function reservationLifecycleEvidenceFingerprint(
  reservation: InventoryReservation
): string {
  return inventoryIntentFingerprint([
    reservation.reservationId,
    reservation.operationId,
    reservation.itemRevisionId,
    inventoryStockSelectorIdentity(reservation.selector),
    inventoryIntentFingerprint([
      reservation.requested.amountMinor,
      reservation.requested.decimals,
      reservation.requested.unit,
    ]),
    reservation.createdAtEpochMs,
    reservation.expiresAtEpochMs ?? null,
    reservation.allowExpiredStock ?? false,
    reservation.sourceReference ?? null,
    reservation.actorId ?? null,
    inventoryMetadataFingerprint(reservation.metadata),
    reservation.status,
    reservation.allocations.map(
      /** Fingerprint one exact retained allocation without changing allocation order. */
      (allocation) => inventoryIntentFingerprint([
        inventoryStockPositionIdentity(allocation.position),
        inventoryIntentFingerprint([
          allocation.quantity.amountMinor,
          allocation.quantity.decimals,
          allocation.quantity.unit,
        ]),
      ])
    ),
    reservation.statusAtEpochMs ?? null,
    reservation.lastChangedAtEpochMs,
    reservation.consumptionEventId ?? null,
  ]);
}

/**
 * Check that one paired Issue removes every frozen allocation of an already-validated Consume delta.
 * Callers must validate the delta's lifecycle transition and the paired Issue event before this cross-check.
 */
export function assertReservationConsumptionMatchesIssue({
  catalog,
  baseBook,
  reservationDelta,
  committedEvent,
  operationId,
}: AssertReservationConsumptionMatchesIssueInput): void {
  const consumed = reservationDelta.reservation;
  const baseReservation = inventorySparseRecordValue(
    baseBook.reservations,
    consumed.reservationId
  );
  if (
    baseReservation === undefined ||
    baseReservation.allocations.length === 0 ||
    reservationLifecycleEvidenceFingerprint(
      reservationDelta.operation.reservationAfter
    ) !== reservationLifecycleEvidenceFingerprint(consumed)
  ) {
    throw new Error(
      "Reservation consumption must issue one previously allocated claim with exact lifecycle evidence."
    );
  }
  if (
    committedEvent === undefined ||
    committedEvent.kind !== InventoryEventKind.Issue ||
    committedEvent.operationId !== operationId ||
    committedEvent.eventId !== consumed.consumptionEventId ||
    committedEvent.occurredAtEpochMs !== consumed.statusAtEpochMs ||
    committedEvent.metadata?.reservationId !== consumed.reservationId
  ) {
    throw new Error(
      "Reservation consumption must name its exact same-operation Issue event."
    );
  }
  if (
    committedEvent.traceabilityChanges.length !== 0 ||
    (committedEvent.positiveLayerProvenanceTransfers?.length ?? 0) !== 0 ||
    (committedEvent.positiveLayerProvenanceOverrides?.length ?? 0) !== 0 ||
    (committedEvent.lotDefinitions?.length ?? 0) !== 0 ||
    (committedEvent.placementNodeDefinitions?.length ?? 0) !== 0 ||
    (committedEvent.placementChanges?.length ?? 0) !== 0 ||
    committedEvent.transferLifecycle !== undefined ||
    committedEvent.catalogDigest !== undefined ||
    committedEvent.catalogSnapshot !== undefined ||
    committedEvent.correction !== undefined
  ) {
    throw new Error(
      "Reservation consumption Issue cannot carry unrelated inventory changes."
    );
  }
  if (committedEvent.stockEffects.length !== baseReservation.allocations.length) {
    throw new Error(
      "Reservation consumption Issue must have exactly one stock effect per allocation."
    );
  }
  const item = catalog.itemRevision(baseReservation.itemRevisionId);
  const axis = catalog.measurementAxis(item, item.reservationAxisId);
  const allocationByPosition = new Map<
    string,
    (typeof baseReservation.allocations)[number]
  >();
  for (const allocation of baseReservation.allocations) {
    allocationByPosition.set(
      inventoryStockPositionIdentity(allocation.position),
      allocation
    );
  }
  for (const effect of committedEvent.stockEffects) {
    const positionIdentity = inventoryStockPositionIdentity(effect.position);
    const allocation = allocationByPosition.get(positionIdentity);
    if (
      allocation === undefined ||
      effect.itemRevisionId !== baseReservation.itemRevisionId ||
      effect.metadata?.reservationId !== consumed.reservationId
    ) {
      throw new Error(
        "Reservation consumption Issue stock effects must name only exact allocated positions."
      );
    }
    const issued = inventoryMeasurementAt(
      effect.measurementsDelta,
      axis.axisId,
      axis.unit
    );
    if (!quantityEq(issued, negateQuantity(allocation.quantity))) {
      throw new Error(
        "Reservation consumption Issue must remove each exact allocated quantity."
      );
    }
    allocationByPosition.delete(positionIdentity);
  }
  if (allocationByPosition.size !== 0) {
    throw new Error(
      "Reservation consumption Issue did not remove every exact allocation."
    );
  }
}

/** Inputs for proving a Consume transition does not worsen any surviving claim group. */
interface InventoryReservationConsumptionShortageInput {
  /** Frozen catalogue used by both exact feasibility calculations. */
  readonly catalog: InventoryCatalogLookup;
  /** Captured physical dependencies before the atomic Issue and Consume transition. */
  readonly baseProjection: InventoryReservationStockSource;
  /** Captured complete competing claim component before consumption. */
  readonly baseReservations: InventoryReservationBook;
  /** Projection after applying the paired Issue event. */
  readonly projection: InventoryReservationStockSource;
  /** Reservation book after closing the consumed reservation. */
  readonly reservations: InventoryReservationBook;
  /** Same durable time used to interpret both reservation books. */
  readonly recordedAtEpochMs: number;
  /** Only reservation identity removed from active competition. */
  readonly consumedReservationId: string;
}

/**
 * Return true only when every surviving exact claim group keeps or reduces its shortage.
 * Callers supply comparable before/after stock and claim views at the same durable record-time cut,
 * after validating the paired Consume/Issue transition; this does not validate arbitrary deltas.
 */
export function inventoryReservationConsumptionDoesNotIncreaseShortage({
  catalog,
  baseProjection,
  baseReservations,
  projection,
  reservations,
  recordedAtEpochMs,
  consumedReservationId,
}: InventoryReservationConsumptionShortageInput): boolean {
  // Most consumes leave every group feasible; calculate the prior max-flow only
  // when an existing shortage actually needs the non-worsening exception.
  const after = inspectWorkingInventoryReservationFeasibility({
    catalog,
    projection,
    book: reservations,
    atEpochMs: recordedAtEpochMs,
  });
  if (after.status === InventoryReservationFeasibilityStatus.Feasible) return true;
  const before = inspectWorkingInventoryReservationFeasibility({
    catalog,
    projection: baseProjection,
    book: baseReservations,
    atEpochMs: recordedAtEpochMs,
  });
  // Revision-scoped groups may share item/axis/unit. A surviving reservation
  // identity locates its one prior group without a quadratic cross-group scan.
  const beforeByReservationId = new Map<
    string,
    InventoryWorkingReservationFeasibilityGroup
  >();
  for (const group of before.groups) {
    for (const reservationId of group.reservationIds) {
      beforeByReservationId.set(reservationId, group);
    }
  }
  for (const afterGroup of after.groups) {
    if (afterGroup.shortage.amountMinor === 0n) continue;
    const survivor = afterGroup.reservationIds[0];
    const beforeGroup = survivor === undefined
      ? undefined
      : beforeByReservationId.get(survivor);
    if (
      beforeGroup === undefined ||
      !reservationFeasibilityGroupsMatchAfterConsumption(
        beforeGroup,
        afterGroup,
        consumedReservationId
      ) ||
      compareWorkingQuantities(afterGroup.shortage, beforeGroup.shortage) > 0
    ) {
      return false;
    }
  }
  return true;
}

/** Match one surviving group to its unique pre-Consume membership and measurement identity. */
function reservationFeasibilityGroupsMatchAfterConsumption(
  before: InventoryWorkingReservationFeasibilityGroup,
  after: InventoryWorkingReservationFeasibilityGroup,
  consumedReservationId: string
): boolean {
  if (
    before.itemId !== after.itemId ||
    before.axisId !== after.axisId ||
    before.shortage.unit !== after.shortage.unit
  ) {
    return false;
  }
  // Feasibility reports sort membership by reservation identity. Removing the
  // consumed identity must leave the exact same order, with no extra members.
  let survivorIndex = 0;
  for (const reservationId of before.reservationIds) {
    if (reservationId === consumedReservationId) continue;
    if (after.reservationIds[survivorIndex] !== reservationId) return false;
    survivorIndex += 1;
  }
  return survivorIndex === after.reservationIds.length;
}

/** Reuse the exact completed receipt and event. Only a pending plan needs repair and a fresh read. */
export async function replayInventoryOperation(
  storage: InventoryDurableStorage,
  retained: InventoryDurableOperation
): Promise<InventoryDurableOperation> {
  if (retained.state === InventoryDurableOperationState.Completed) return retained;
  await resumeInventoryDurableOperation(storage, retained.operationId);
  return requireDurableOperation(storage, retained.operationId);
}

/**
 * Finish one frozen plan without the original command/planner.
 * Every method is idempotent, so before/after failpoint retries converge exactly once.
 */
export async function resumeInventoryDurableOperation(
  storage: InventoryDurableStorage,
  operationId: string
): Promise<InventoryOperationReceipt> {
  const operation = await requireDurableOperation(storage, operationId);
  if (operation.state === InventoryDurableOperationState.Completed) {
    return operation.receipt;
  }
  if (operation.state === InventoryDurableOperationState.Aborted) {
    throw new Error("Aborted inventory operation cannot be resumed.");
  }
  const repairPlan = operation.plan ?? operation.segmentedPlan;
  if (repairPlan === undefined) {
    throw new Error("Applying inventory operation has no frozen repair plan.");
  }
  if (repairPlan.event !== undefined) {
    await storage.writeEvent(operationId);
    await storage.writeProjection(operationId);
  }
  await storage.writeReservations(operationId);
  await storage.writeCounts(operationId);
  await storage.writeReceipt(operationId);
  return storage.complete(operationId);
}

/** Inputs for one bounded generic repair pass. */
export interface RepairInventoryDurableOperationsInput {
  /** Durable adapter containing applying plans. */
  readonly storage: InventoryDurableStorage;
  /** Maximum applying operations to finish in this pass. */
  readonly limit?: number;
}

/** Finish every listed applying plan without any application-specific planner registry. */
export async function repairInventoryDurableOperations({
  storage,
  limit = 100,
}: RepairInventoryDurableOperationsInput): Promise<
  readonly InventoryOperationReceipt[]
> {
  assertPositiveSafeInteger(limit, "repair limit");
  const applying = await storage.listApplyingOperations({ limit });
  const receipts: InventoryOperationReceipt[] = [];
  for (const operation of applying) {
    receipts.push(
      await resumeInventoryDurableOperation(storage, operation.operationId)
    );
  }
  return receipts;
}

/** Load one durable row or fail because generic repair cannot invent a plan. */
async function requireDurableOperation(
  storage: InventoryDurableStorage,
  operationId: string
): Promise<InventoryDurableOperation> {
  const operation = await storage.readOperation(operationId);
  if (operation === undefined) {
    throw new Error(`Unknown inventory durable operation '${operationId}'.`);
  }
  return operation;
}

/** Reject empty operation/fingerprint identities before planning. */
function assertOperationIdentity(
  operationId: string,
  intentFingerprint: string
): void {
  if (operationId.trim().length === 0) {
    throw new Error("Inventory operationId must not be empty.");
  }
  if (intentFingerprint.trim().length === 0) {
    throw new Error(
      "Inventory operation intent fingerprint must not be empty."
    );
  }
}

/** Reject changed command intent under an existing operation identity. */
function assertSameIntent(
  operation: InventoryDurableOperation,
  intentFingerprint: string
): void {
  if (operation.intentFingerprint !== intentFingerprint) {
    throw new Error("Inventory operationId was retried with changed intent.");
  }
  if (operation.state === InventoryDurableOperationState.Aborted) {
    throw new Error("Aborted inventory operation identity cannot be reused.");
  }
}

/** Reject unsafe bounded retry/repair values. */
function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Inventory ${label} must be a positive safe integer.`);
  }
}
