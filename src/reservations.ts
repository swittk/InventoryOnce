import { createInventoryReservationIndexClauseBuilder, inventoryReservationIndexKeys, type InventoryReservationIndexKeyGroup } from "./reservation-index.js";
import { inventoryPlacementAncestry } from "./placement.js";
import type { InventoryReservationPositionQuery } from "./reservation-storage.js";
import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import { compareInventoryIdentityText } from "./ordering.js";
import {
  cloneInventoryRetainedData,
  cloneInventorySparseRecord,
  setInventorySparseRecordValue,
  createInventorySparseRecord,
  inventorySparseRecordValue,
} from "./sparse-record.js";
import {
  inventoryIntentFingerprint,
  inventoryMetadataFingerprint,
} from "./canonical.js";

import {
  applyInventoryRecordedDeficitBurden,
  inventoryRecordedDeficitPoolSelector,
} from "./deficits.js";
import { assertInventoryEpochMilliseconds } from "./events.js";
import { inventoryMeasurementAt, type InventoryMeasurementVector } from "./measurements.js";
import {
  inventoryStockPositionIdentity,
  type InventoryMetadata,
  type InventoryStockPosition,
  type InventoryStockPositionKey,
  type ItemId,
  type PartyId,
} from "./model.js";
import { inventoryReservationStockContext, selectInventoryReservationStockContext, type InventoryReservationStockContext, type InventoryReservationStockSource } from "./reservation-stock.js";
import { InventoryReservationFeasibilityLimitError } from "./reservation-feasibility-limit.js";
import {
  MAXIMUM_STORED_QUANTITY_MINOR,
  addExactQuantityDigits,
  compareWorkingQuantities,
  inventoryQuantityChangeFitsStorage,
  materializeInventoryWorkingQuantity,
  quantityGreatestCommonDivisor,
  workingQuantityAtDecimals,
  type ExactQuantityDigits,
  type InventoryWorkingQuantity,
} from "./quantity-storage.js";
import {
  assertPositionInsideSelector,
  inventoryPostingKeysIntersect,
  inventoryStockPositionMatchesNormalizedSelector,
  inventoryStockPositionMatchesSelector,
  inventoryStockSelectorIdentity,
  inventoryStockSelectorIsSubset,
  normalizeInventoryStockSelector,
  type InventoryStockSelector,
} from "./selectors.js";
import {
  compareQuantity,
  positiveQuantity,
  quantityEq,
  quantityIsWholeMultipleOf,
  zeroQuantity,
  type Quantity,
} from "./quantity.js";

/** Durable lifecycle of one claim against eligible inventory. */
export enum InventoryReservationStatus {
  /** Claim still reduces global available stock and may be refined/allocated/released/consumed. */
  Active = "active",
  /** Caller explicitly released the claim without consuming stock. */
  Released = "released",
  /** Claim was converted into one committed issue event. */
  Consumed = "consumed",
  /** Claim passed its explicit expiry and was closed without consumption. */
  Expired = "expired",
}

/** Whether current physical stock can still satisfy every active claim together. */
export enum InventoryReservationFeasibilityStatus {
  /** A simultaneous non-overlapping assignment exists for every active claim. */
  Feasible = "feasible",
  /** Physical stock cannot currently cover at least one competing claim group. */
  Shortage = "shortage",
}

/** Exact feasibility result for claims competing on one item measurement axis. */
export interface InventoryReservationFeasibilityGroup {
  /** Stable item whose positions back this claim group. */
  readonly itemId: ItemId;
  /** Item measurement axis used by every claim in this group. */
  readonly axisId: string;
  /** Active reservations competing in this group, sorted by identity. */
  readonly reservationIds: readonly string[];
  /** Exact total quantity requested by the active claims. */
  readonly requested: Quantity;
  /** Exact maximum quantity current eligible stock can assign simultaneously. */
  readonly fulfillable: Quantity;
  /** Exact requested minus fulfillable quantity; zero means this group is feasible. */
  readonly shortage: Quantity;
}

/** Read-side explanation of active-claim feasibility after ordinary or physical-truth changes. */
export interface InventoryReservationFeasibilityReport {
  /** Time used to decide which active reservations have expired logically. */
  readonly atEpochMs: number;
  /** Feasible only when every competing group has zero shortage. */
  readonly status: InventoryReservationFeasibilityStatus;
  /** Exact results for every active competing claim group. */
  readonly groups: readonly InventoryReservationFeasibilityGroup[];
}

/** One exact position/quantity binding for an otherwise broad reservation. */
export interface InventoryReservationAllocation {
  /** Exact stock position assigned to this claim. */
  readonly position: InventoryStockPositionKey;
  /** Positive amount on the reservation axis assigned at this position. */
  readonly quantity: Quantity;
}

/** Creation facts for one broad or exact reservation. */
export interface NewInventoryReservation {
  /** Stable identity for this claim. */
  readonly reservationId: string;
  /** Stable creation retry identity. */
  readonly operationId: string;
  /** Frozen item definition used for selector/axis validation. */
  readonly itemRevisionId: string;
  /** Eligible-stock scope; omitted dimensions remain broad. */
  readonly selector: InventoryStockSelector;
  /** Positive requested quantity on the item's configured reservation axis. */
  readonly requested: Quantity;
  /** Time the claim was created. */
  readonly createdAtEpochMs: number;
  /** Optional time after which the claim stops reducing availability. */
  readonly expiresAtEpochMs?: number;
  /** Explicitly permit stock past its lot/placement-ancestry use-by to back this claim. */
  readonly allowExpiredStock?: boolean;
  /** Application/source row that requested this claim. */
  readonly sourceReference?: string;
  /** Actor who requested this claim when known. */
  readonly actorId?: PartyId;
  /** Extra application facts that do not change claim math. */
  readonly metadata?: InventoryMetadata;
}

/** Current reservation row including optional exact allocation and terminal lifecycle facts. */
export interface InventoryReservation extends NewInventoryReservation {
  /** Current lifecycle status. */
  readonly status: InventoryReservationStatus;
  /** Exact position bindings when picking/allocation has happened. */
  readonly allocations: readonly InventoryReservationAllocation[];
  /** Time the current terminal status was set. */
  readonly statusAtEpochMs?: number;
  /** Latest causally ordered lifecycle change, including refinement/allocation. */
  readonly lastChangedAtEpochMs: number;
  /** Committed issue event that consumed this reservation. */
  readonly consumptionEventId?: string;
}

/** Kind of durable reservation operation retained for exact retry comparison. */
export enum InventoryReservationOperationKind {
  /** Create one new claim. */
  Create = "create",
  /** Narrow one claim's eligible selector. */
  Refine = "refine",
  /** Bind one claim to exact positions. */
  Allocate = "allocate",
  /** Release one active claim. */
  Release = "release",
  /** Expire one active claim. */
  Expire = "expire",
  /** Mark one claim consumed by a committed issue event. */
  Consume = "consume",
}

/** Immutable reservation-operation evidence used for idempotent lifecycle retries. */
export interface InventoryReservationOperation {
  /** Stable retry identity. */
  readonly operationId: string;
  /** Reservation affected. */
  readonly reservationId: string;
  /** Lifecycle action performed. */
  readonly kind: InventoryReservationOperationKind;
  /** Stable normalized intent fingerprint. */
  readonly intentFingerprint: string;
  /** Monotonic order of this lifecycle change inside the reservation book. */
  readonly lifecycleSequence: number;
  /** Exact reservation row after this lifecycle change, used for honest `at` reconstruction. */
  readonly reservationAfter: InventoryReservation;
}

/** New lifecycle evidence before the book assigns order and freezes the resulting row. */
type NewInventoryReservationOperation = Pick<
  InventoryReservationOperation,
  "operationId" | "reservationId" | "kind" | "intentFingerprint"
>;

/** Current reservation rows plus append-only operation/idempotency evidence. */
export interface InventoryReservationBook {
  /** Reservations keyed by stable claim identity. */
  readonly reservations: Readonly<Record<string, InventoryReservation>>;
  /** Lifecycle operations keyed by operation id. */
  readonly operations: Readonly<Record<string, InventoryReservationOperation>>;
}

/** Result after applying/replaying one reservation lifecycle operation. */
export interface InventoryReservationBookResult {
  /** Next book; unchanged on exact replay. */
  readonly book: InventoryReservationBook;
  /** Current reservation after the operation. */
  readonly reservation: InventoryReservation;
  /** True when this exact operation was already recorded. */
  readonly replayed: boolean;
}

/** Explicit publication order for a coordinated action; standalone reducers derive order from their complete book. */
export interface InventoryReservationLifecycleOrder {
  /** Accepted shared world revision of this new lifecycle fact. */
  readonly lifecycleSequence?: number;
}

/** Inputs for creating one claim without overcommitting its affected competition component. */
export interface CreateInventoryReservationInput extends InventoryReservationLifecycleOrder {
  /** Frozen catalogue. */
  readonly catalog: InventoryCatalogLookup;
  /** Current on-hand projection. */
  readonly projection: InventoryReservationStockSource;
  /** Existing active/terminal claims. */
  readonly book: InventoryReservationBook;
  /** New claim intent. */
  readonly reservation: NewInventoryReservation;
  /** Current time used for expiry and feasibility. */
  readonly nowEpochMs: number;
}

/** Create an empty reservation book. */
export function emptyInventoryReservationBook(): InventoryReservationBook {
  return {
    reservations: createInventorySparseRecord(),
    operations: createInventorySparseRecord(),
  };
}

/** Create one broad/exact claim only when its complete competition component remains feasible. */
export function createInventoryReservation({
  catalog,
  projection: stockSource,
  book,
  reservation,
  nowEpochMs,
  lifecycleSequence,
}: CreateInventoryReservationInput): InventoryReservationBookResult {
  const projection = inventoryReservationStockContext(stockSource);
  assertInventoryEpochMilliseconds(nowEpochMs, "reservation now");
  assertInventoryEpochMilliseconds(reservation.createdAtEpochMs, "reservation createdAtEpochMs");
  if (reservation.createdAtEpochMs > nowEpochMs) {
    throw new Error(
      "Reservation createdAtEpochMs cannot be after its durable record time."
    );
  }
  if (reservation.expiresAtEpochMs !== undefined) {
    assertInventoryEpochMilliseconds(
      reservation.expiresAtEpochMs,
      "reservation expiresAtEpochMs"
    );
    if (
      reservation.expiresAtEpochMs <= reservation.createdAtEpochMs ||
      reservation.expiresAtEpochMs <= nowEpochMs
    ) {
      throw new Error(
        "Cannot create an already-expired inventory reservation."
      );
    }
  }
  const item = catalog.itemRevision(reservation.itemRevisionId);
  const selector = freezeReservationEligibleItemRevisions(
    catalog,
    item.revisionId,
    reservation.selector
  );
  if (selector.itemId !== item.itemId) {
    throw new Error(
      "Reservation selector item differs from frozen item revision."
    );
  }
  const reservationAxis = catalog.measurementAxis(item, item.reservationAxisId);
  positiveQuantity(reservation.requested, "Reservation requested quantity");
  if (reservation.requested.unit !== reservationAxis.unit) {
    throw new Error(
      `Reservation quantity must use '${reservationAxis.unit}', not '${reservation.requested.unit}'.`
    );
  }
  const normalizedCreation: NewInventoryReservation = cloneInventoryRetainedData({
    ...reservation,
    selector,
  });
  const fingerprint = newReservationFingerprint(normalizedCreation);
  const replay = findReservationOperationReplay(
    book,
    reservation.operationId,
    InventoryReservationOperationKind.Create,
    reservation.reservationId,
    fingerprint
  );
  if (replay !== undefined) return replay;
  if (inventorySparseRecordValue(book.reservations, reservation.reservationId) !== undefined) {
    throw new Error(
      `Inventory reservation '${reservation.reservationId}' already exists.`
    );
  }
  const value: InventoryReservation = {
    ...normalizedCreation,
    status: InventoryReservationStatus.Active,
    allocations: [],
    lastChangedAtEpochMs: reservation.createdAtEpochMs,
  };
  const reservations = cloneInventorySparseRecord(book.reservations);
  setInventorySparseRecordValue(reservations, value.reservationId, value);
  const nextBook = addReservationOperation(
    { reservations, operations: book.operations },
    value,
    {
      operationId: value.operationId,
      reservationId: value.reservationId,
      kind: InventoryReservationOperationKind.Create,
      intentFingerprint: fingerprint,
    },
    lifecycleSequence,
  );
  assertInventoryAffectedReservationsFeasible({
    catalog, projection, book: nextBook, atEpochMs: nowEpochMs, reservationId: value.reservationId,
  });
  return { book: nextBook, reservation: value, replayed: false };
}

/** Inputs for checking the global non-overlapping assignment invariant. */
export interface AssertInventoryReservationsFeasibleInput {
  /** Frozen catalogue. */
  readonly catalog: InventoryCatalogLookup;
  /** Current on-hand projection. */
  readonly projection: InventoryReservationStockSource;
  /** Reservation book to test. */
  readonly book: InventoryReservationBook;
  /** Time determining which active claims have expired logically. */
  readonly atEpochMs: number;
}

/** Require a simultaneous assignment in working precision without materializing a public report. */
export function assertInventoryReservationsFeasible({
  catalog,
  projection,
  book,
  atEpochMs,
}: AssertInventoryReservationsFeasibleInput): void {
  const report = inspectWorkingInventoryReservationFeasibility({
    catalog,
    projection,
    book,
    atEpochMs,
  });
  if (report.status === InventoryReservationFeasibilityStatus.Feasible) return;
  const shortReservationIds: string[] = [];
  for (const group of report.groups) {
    if (BigInt(group.shortage.amountMinor) === 0n) continue;
    for (const reservationId of group.reservationIds) shortReservationIds.push(reservationId);
  }
  shortReservationIds.sort();
  throw new Error(
    `Inventory reservations cannot all be fulfilled simultaneously: ${shortReservationIds.join(
      ", "
    )}.`
  );
}

/** One changed claim and its prior scope used to select the complete competing component. */
export interface InventoryAffectedReservationsInput extends AssertInventoryReservationsFeasibleInput {
  /** Claim whose new scope or allocation must remain feasible. */
  readonly reservationId: string;
  /** Prior row keeps former dependencies in scope when a refinement or allocation changes edges. */
  readonly previousReservation?: InventoryReservation;
}

/** Reject overcommitment only in the changed claim's complete competition component. */
export function assertInventoryAffectedReservationsFeasible(input: InventoryAffectedReservationsInput): void {
  assertInventoryReservationsFeasible({ ...input, book: inventoryReservationCompetitionBook(input) });
}

/** Exact pre-event resources whose complete claim competition component must remain feasible. */
export interface InventoryPhysicalReservationCompetitionInput extends AssertInventoryReservationsFeasibleInput {
  /** Physical source and target identities affected by the protected operation. */
  readonly positions: readonly InventoryStockPositionKey[];
  /** A form rewrite also protects real target capacity introduced by its resulting projection. */
  readonly resultingProjection?: InventoryReservationStockSource;
}

/** Retain the complete pre-event claim component of a protected physical partition. */
export function inventoryReservationCompetitionBookForPositions(input: InventoryPhysicalReservationCompetitionInput): InventoryReservationBook {
  return reservationCompetitionBookFromSeeds(input);
}

/** Retain all transitively competing claims, including shared recorded-deficit backing dependencies. */
export function inventoryReservationCompetitionBook(input: InventoryAffectedReservationsInput): InventoryReservationBook {
  return reservationCompetitionBookFromSeeds(input);
}

/** Claim changes and physical source resources seed the same capacity graph. */
interface InventoryReservationCompetitionSeedsInput extends AssertInventoryReservationsFeasibleInput {
  /** Changed claim identity, when admission changes one logical claim. */
  readonly reservationId?: string;
  /** Prior scope keeps dependencies removed by refinement in the admission component. */
  readonly previousReservation?: InventoryReservation;
  /** Exact pre-event resources affected by physical preparation. */
  readonly positions?: readonly InventoryStockPositionKey[];
  /** Optional real result rows connect newly funded targets without replacing pre-event source edges. */
  readonly resultingProjection?: InventoryReservationStockSource;
  /** Global diagnostics retain every active component and its exact signed backing once. */
  readonly allActiveClaims?: boolean;
}

/** One disjoint claim component, joined only by actual eligible stock or negative backing pools. */
interface ReservationCompetitionComponent {
  /** Parent component after a capacity joins previously separate claims. */
  parent?: ReservationCompetitionComponent;
  /** Number of distinct claim identities used for shallow union trees. */
  size: number;
  /** Active claim counts under the existing exact competing-axis group identity. */
  readonly groups: Map<string, number>;
  /** Eligible positive rows and complete genuine debt pools retained only for global partitioning. */
  readonly positionIds: Set<string>;
  /** Whether a changed claim or pre-event physical resource reaches this component. */
  seeded: boolean;
  /** Diagnostic-only potential eligibility; solver edge limits apply after shared deficit attribution. */
  readonly claimsByPosition?: Map<string, ReadonlySet<InventoryReservation>>;
}

/** A current or prior scope fragment sharing one logical claim component. */
interface ReservationCompetitionScope {
  /** Real retained claim whose selector and expiry rules govern this fragment. */
  readonly claim: InventoryReservation;
  /** Positive posting keys produced by the shared reservation index owner. */
  readonly keys: ReadonlySet<string>;
  /** Exact allocation identities, prepared once rather than scanned for every physical row. */
  readonly allocationPositions: ReadonlySet<string>;
  /** Exact direct placement pools retained even when an allocated positive row is absent. */
  readonly allocationPlacementNodes: ReadonlySet<string>;
  /** Prior and current scope fragments point to the same distinct claim identity. */
  readonly component: ReservationCompetitionComponent;
}

/** One genuine negative pool whose complete signed backing belongs to a diagnostic component. */
interface ReservationCompetitionDebtPool {
  /** Claim component reached by this pool before final graph compression. */
  readonly component: ReservationCompetitionComponent;
  /** Exact retained item revision that owns this signed pool. */
  readonly revisionId: string;
  /** Direct placement whose complete backing must survive component selection. */
  readonly placementNodeId: string;
}

/** Follow shared capacity once per physical row for admission seeds or a complete diagnostic. */
function reservationCompetitionComponents(
  input: InventoryReservationCompetitionSeedsInput,
  /** A diagnostic already captured these active historical rows at the requested cut. */
  capturedClaims?: readonly InventoryReservation[],
): ReadonlyMap<string, ReservationCompetitionComponent> {
  const projection = inventoryReservationStockContext(input.projection);
  const changed = input.reservationId === undefined ? undefined : inventorySparseRecordValue(input.book.reservations, input.reservationId);
  /** Only retained revisions touched by this admission can connect its claim graph. */
  const revisionIds = new Set<string>();
  if (changed !== undefined) revisionIds.add(changed.itemRevisionId);
  if (input.previousReservation !== undefined) revisionIds.add(input.previousReservation.itemRevisionId);
  for (const position of input.positions ?? []) revisionIds.add(position.itemRevisionId);
  /** Current authority rows supply distinct claim identities and the final selected book. */
  const claims = new Map<string, InventoryReservation>();
  for (const claim of capturedClaims ?? inventoryReservationsAt(input.book, input.atEpochMs)) {
    if (!inventoryReservationIsActiveAt(claim, input.atEpochMs)) continue;
    if (input.allActiveClaims) revisionIds.add(claim.itemRevisionId);
    if (revisionIds.has(claim.itemRevisionId)) claims.set(claim.reservationId, claim);
  }
  if (changed !== undefined) claims.set(changed.reservationId, changed);
  /** Prior and current fragments share this identity map and are never counted twice. */
  const components = new Map<string, ReservationCompetitionComponent>();
  /** Resolve one claim's component before any resource traversal begins. */
  function componentFor(id: string): ReservationCompetitionComponent {
    let component = components.get(id);
    if (component === undefined) {
      component = {
        /** One logical claim starts this component. */
        size: 1,
        /** Competing-axis counts bound explicit admission before broad expansion. */
        groups: new Map(),
        /** Signed backing is retained only for diagnostic partitioning. */
        positionIds: new Set(),
        /** Reports select every active component; admissions select their changed claim. */
        seeded: input.allActiveClaims === true || id === input.reservationId,
        ...(input.allActiveClaims ? {
          /** Reuse indexed eligibility instead of rebuilding a claim-by-stock matrix. */
          claimsByPosition: new Map<string, ReadonlySet<InventoryReservation>>(),
        } : {}),
      };
      components.set(id, component);
    }
    return component;
  }
  /** Compress joined paths without materializing per-resource claim adjacency. */
  function rootOf(component: ReservationCompetitionComponent): ReservationCompetitionComponent {
    let root = component;
    while (root.parent !== undefined) root = root.parent;
    let current = component;
    while (current.parent !== undefined) {
      const parent = current.parent;
      current.parent = root;
      current = parent;
    }
    return root;
  }
  /** Bound changed-claim admission; physical seeds retain dependencies for the later post-event solver. */
  function checkReachedLimit(component: ReservationCompetitionComponent): void {
    if (!component.seeded || input.allActiveClaims || input.reservationId === undefined) return;
    for (const count of component.groups.values()) {
      if (count > MAXIMUM_RESERVATION_FEASIBILITY_RESERVATIONS) {
        throw new InventoryReservationFeasibilityLimitError("Reservation feasibility group has too many claims; narrow or partition the scope.");
      }
    }
  }
  /** Join a real capacity edge and enforce the existing group bound for changed-claim admission. */
  function join(left: ReservationCompetitionComponent, right: ReservationCompetitionComponent): ReservationCompetitionComponent {
    let first = rootOf(left);
    let second = rootOf(right);
    if (first === second) return first;
    if (first.size < second.size) [first, second] = [second, first];
    second.parent = first;
    first.size += second.size;
    first.seeded ||= second.seeded;
    for (const identity of second.positionIds) first.positionIds.add(identity);
    if (first.claimsByPosition !== undefined && second.claimsByPosition !== undefined) {
      for (const [identity, claims] of second.claimsByPosition) first.claimsByPosition.set(identity, claims);
    }
    for (const [group, count] of second.groups) first.groups.set(group, (first.groups.get(group) ?? 0) + count);
    checkReachedLimit(first);
    return first;
  }
  /** Use the same grouping as the downstream solver, including exact eligible revision sets and units. */
  const active = [...claims.values()].filter(
    /** Expired or terminal current rows contribute prior edges but no active claim to the bound. */
    (claim) => inventoryReservationIsActiveAt(claim, input.atEpochMs),
  );
  for (const [group, rows] of groupReservationsByCompetingAxis(input.catalog, active)) {
    for (const claim of rows) componentFor(claim.reservationId).groups.set(group, 1);
  }
  /** Read declared dimensions once for each exact immutable revision in this calculation. */
  const dimensionsByRevision = new Map<string, readonly string[]>();
  /** Shared posting helpers need the complete declared universe, including absent dimensions. */
  function qualifiedDimensions(revisionId: string): readonly string[] {
    let ids = dimensionsByRevision.get(revisionId);
    if (ids === undefined) {
      ids = input.catalog.itemRevision(revisionId).qualifiedDimensions.map(
        /** Preserve the immutable declaration's exact dimension identities. */
        (dimension) => dimension.dimensionId,
      );
      dimensionsByRevision.set(revisionId, ids);
    }
    return ids;
  }
  /** Narrow physical candidate postings refer to scope fragments, never invented lifecycle rows. */
  const postings = new Map<string, Set<ReservationCompetitionScope>>();
  /** A physical seed without a current or prior claim needs no revision-stock walk. */
  const postedRevisionIds = new Set<string>();
  /** Ancestry is needed only if an actual broad claim constrains a subtree. */
  let needsAncestry = false;
  /** Index a real current or prior fragment under its shared logical claim identity. */
  function addScope(claim: InventoryReservation): void {
    const keys = new Set(inventoryReservationIndexKeys(claim, claim.allocations.length > 0 ? [] : qualifiedDimensions(claim.itemRevisionId)));
    if (keys.size === 0) return;
    postedRevisionIds.add(claim.itemRevisionId);
    const scope: ReservationCompetitionScope = {
      claim, keys, component: componentFor(claim.reservationId),
      allocationPositions: new Set(claim.allocations.map(
        /** Exact capacity membership is reused for every streamed physical row. */
        (allocation) => inventoryStockPositionIdentity(allocation.position))),
      allocationPlacementNodes: new Set(claim.allocations.flatMap(
        /** A missing positive row does not erase its negative direct-pool dependency. */
        ({ position }) => position.placementNodeId === undefined ? [] : [position.placementNodeId])),
    };
    needsAncestry ||= claim.allocations.length === 0 && claim.selector.withinPlacementNodeIds !== undefined;
    for (const key of keys) {
      let bucket = postings.get(key);
      if (bucket === undefined) { bucket = new Set(); postings.set(key, bucket); }
      bucket.add(scope);
    }
  }
  for (const claim of claims.values()) addScope(claim);
  if (input.previousReservation !== undefined) addScope(input.previousReservation);
  // A changed claim already owns its entire component when there is no peer.
  // The solver still checks its backing. Reports and physical seeds need the edges.
  if (!input.allActiveClaims && input.reservationId !== undefined && input.positions === undefined &&
      components.size === 1 && components.has(input.reservationId)) return components;

  /** Prepared key alternatives and their immutable physical-posting cardinality. */
  interface PreparedCompetitionKeyGroup {
    /** Original ordered alternatives still determine which postings are traversed. */
    readonly keys: readonly string[];
    /** Reuse the same pure membership operation as the retained lifecycle index. */
    readonly membership: ReadonlySet<string>;
    /** Every scope fragment was indexed before this invocation begins connecting resources. */
    readonly postingCount: number;
  }
  /** Equal key groups share one local identity across different physical rows. */
  const preparedGroups = new Map<string, PreparedCompetitionKeyGroup>();
  /** Reused source groups skip serialization without retaining ephemeral row-specific groups. */
  const preparedGroupSources = new WeakMap<InventoryReservationIndexKeyGroup, PreparedCompetitionKeyGroup>();
  /** Singleton exclusions retain indexed lookup across distinct physical row groups. */
  const excludedPostingGroups = new Map<string, Set<PreparedCompetitionKeyGroup>>();
  /** Mixed rejections retain their separate complete-posting conjunctions. */
  const excludedPostingConjunctions = new Map<string, ReadonlySet<PreparedCompetitionKeyGroup>[]>();
  /** One lazy group projection per selected posting reuses a shared part of mixed rejections. */
  const projectedPostingKeys = new Map<string, {
    /** The immutable prepared group must still be required by the current physical clause. */
    readonly group: PreparedCompetitionKeyGroup;
    /** Union of keys on every base scope passing that group; only absent keys prove exclusion. */
    readonly keys: ReadonlySet<string>;
  }>();
  /** Prepare one immutable group without changing its ordered posting alternatives. */
  function prepareGroup(source: InventoryReservationIndexKeyGroup): PreparedCompetitionKeyGroup {
    const prepared = preparedGroupSources.get(source);
    if (prepared !== undefined) return prepared;
    const keys = source.keys;
    const identity = JSON.stringify(keys);
    let group = preparedGroups.get(identity);
    if (group === undefined) {
      let postingCount = 0;
      for (const key of keys) postingCount += postings.get(key)?.size ?? 0;
      group = { keys, membership: new Set(keys), postingCount };
      preparedGroups.set(identity, group);
    }
    preparedGroupSources.set(source, group);
    return group;
  }
  /** A before/after stock capture owns its own accepted paths and shared clause groups. */
  interface CompetitionIndexContext {
    /** Resolve one direct placement path once for this immutable stock capture. */
    readonly ancestryByPlacement: Map<string, readonly string[]>;
    /** The common index helper retains revision/path groups while rows remain separate residual queries. */
    readonly clauses: ReturnType<typeof createInventoryReservationIndexClauseBuilder>;
  }
  /** Resulting physical stock can have different topology at the same placement identity. */
  const indexContexts = new Map<InventoryReservationStockContext, CompetitionIndexContext>();
  /** Unconstrained claims never need to resolve or allocate placement paths. */
  const emptyAncestry: readonly string[] = [];
  /** Keep immutable group preparation separate for each accepted stock owner. */
  function indexContext(stock: InventoryReservationStockContext): CompetitionIndexContext {
    let context = indexContexts.get(stock);
    if (context === undefined) {
      context = {
        /** A direct node has one accepted ancestry within this capture. */
        ancestryByPlacement: new Map(),
        /** Retain the existing shared encoding and ordered alternatives. */
        clauses: createInventoryReservationIndexClauseBuilder(qualifiedDimensions),
      };
      indexContexts.set(stock, context);
    }
    return context;
  }
  /** Capture a needed direct-to-root path once before any row expands its subtree keys. */
  function ancestryFor(stock: InventoryReservationStockContext, placementNodeId: string): readonly string[] {
    if (!needsAncestry) return emptyAncestry;
    const paths = indexContext(stock).ancestryByPlacement;
    let ancestry = paths.get(placementNodeId);
    if (ancestry === undefined) {
      ancestry = typeof stock.placement === "function"
        ? stock.placement(placementNodeId) : inventoryPlacementAncestry(stock.placement, placementNodeId);
      paths.set(placementNodeId, ancestry);
    }
    return ancestry;
  }
  /** Exact pre-event resources remain seeds even if their present stock row has disappeared. */
  const positionSeeds = new Set((input.positions ?? []).map(inventoryStockPositionIdentity));
  /** A real negative pool can connect pre-event seeds across nonspatial dimensions. */
  const poolSeeds = new Set((input.positions ?? []).flatMap(
    /** Transfer-bound and detached rows do not back ordinary claims. */
    (position) => position.transferId !== undefined || position.placementNodeId === undefined ? [] : [JSON.stringify([position.itemRevisionId, position.placementNodeId])],
  ));
  /** Base and resulting stock may have different expiry and ancestry for the same exact key. */
  const eligibilityByStock = new Map<InventoryReservationStockContext, ReturnType<typeof reservationEligibilityAt>>();
  /** Join the residual-matched owners of one actual capacity or negative backing pool. */
  function connectResource(
    query: InventoryReservationPositionQuery,
    seed: boolean,
    /** Positive capacity uses the solver's exact issue restrictions; debt bridges have no draw constraint. */
    issue?: {
      /** Actual unburdened physical quantity whose debit and remainder must both fit storage. */
      readonly capacity: Quantity;
      /** Package or serial restrictions already resolved for this exact physical row. */
      readonly restrictions: ReservationPositionIssueRestrictions;
      /** Newly created target rows use metadata from the same accepted result projection. */
      readonly stock?: InventoryReservationStockContext;
    },
  ): ReservationCompetitionComponent | undefined {
    let connected: ReservationCompetitionComponent | undefined;
    /** Ordinary edges use pre-event metadata; additional target edges retain their actual result context. */
    const stock = issue?.stock ?? projection;
    let matchesPosition = eligibilityByStock.get(stock);
    if (matchesPosition === undefined) {
      matchesPosition = reservationEligibilityAt(stock, input.atEpochMs);
      eligibilityByStock.set(stock, matchesPosition);
    }
    const identity = inventoryStockPositionIdentity(query.position);
    /** Only reports retain positive eligibility; admissions keep their original streaming graph. */
    const eligibleClaims = input.allActiveClaims && !query.deficitPool ? new Set<InventoryReservation>() : undefined;
    /** A fragment may occur in several alternative postings but contributes one edge here. */
    const seen = new Set<ReservationCompetitionScope>();
    for (const clause of indexContext(stock).clauses({ positions: [query], atEpochMs: input.atEpochMs })) {
      const groups: PreparedCompetitionKeyGroup[] = [];
      let smallest: PreparedCompetitionKeyGroup | undefined;
      let smallestCount = Infinity;
      for (const source of clause.groups) {
        const group = prepareGroup(source);
        groups.push(group);
        if (group.postingCount < smallestCount) { smallest = group; smallestCount = group.postingCount; }
      }
      if (smallest === undefined || smallestCount === 0) continue;
      for (const key of smallest.keys) {
        const excludedGroups = excludedPostingGroups.get(key);
        let excluded = false;
        if (excludedGroups !== undefined) for (const group of groups) {
          if (excludedGroups.has(group)) { excluded = true; break; }
        }
        if (excluded) continue;
        /** Every group of a retained conjunction must remain in this physical clause. */
        const excludedConjunctions = excludedPostingConjunctions.get(key);
        /** Changing one filter can still reuse another necessary group from a prior mixed proof. */
        let sharedGroup: PreparedCompetitionKeyGroup | undefined;
        if (excludedConjunctions !== undefined) for (const proof of excludedConjunctions) {
          let applies = true;
          for (const group of proof) if (!groups.includes(group)) { applies = false; break; }
          if (applies) { excluded = true; break; }
          if (sharedGroup === undefined) for (const group of groups) {
            if (proof.has(group)) { sharedGroup = group; break; }
          }
        }
        if (excluded) continue;
        /** All scope postings were completed before resource traversal, so this projection stays valid. */
        let projected = projectedPostingKeys.get(key);
        if (projected === undefined && sharedGroup !== undefined) {
          /** Retain only physical keys from this posting's filter-passing scope fragments. */
          const keys = new Set<string>();
          for (const scope of postings.get(key) ?? []) {
            if (!inventoryPostingKeysIntersect(sharedGroup.membership, scope.keys)) continue;
            for (const candidateKey of scope.keys) keys.add(candidateKey);
          }
          projected = {
            /** Keep the exact canonical prepared group identity. */
            group: sharedGroup,
            /** Preserve all base scopes; a positive union still needs the existing exact eligibility check. */
            keys,
          };
          projectedPostingKeys.set(key, projected);
        }
        if (projected !== undefined && groups.includes(projected.group)) {
          for (const group of groups) {
            if (!inventoryPostingKeysIntersect(group.membership, projected.keys)) { excluded = true; break; }
          }
        }
        if (excluded) continue;
        /** Retain each first-failed group only after the full posting proves their combined exclusion. */
        const rejectedGroups = new Set<PreparedCompetitionKeyGroup>();
        /** A group-passing or already inspected fragment prevents a complete posting proof. */
        let allCandidatesRejected = true;
        for (const scope of postings.get(key) ?? []) {
          if (seen.has(scope)) { allCandidatesRejected = false; continue; }
          seen.add(scope);
          let failedGroup: PreparedCompetitionKeyGroup | undefined;
          for (const group of groups) {
            if (!inventoryPostingKeysIntersect(group.membership, scope.keys)) { failedGroup = group; break; }
          }
          if (failedGroup !== undefined) { rejectedGroups.add(failedGroup); continue; }
          allCandidatesRejected = false;
          const claim = scope.claim;
          const eligible = query.deficitPool
            ? claim.allocations.length > 0
              ? scope.allocationPlacementNodes.has(query.position.placementNodeId ?? "")
              : inventoryStockPositionMatchesSelector(query.position, inventoryRecordedDeficitPoolSelector(claim.selector, claim.itemRevisionId), stock.placement)
            : (claim.allocations.length === 0 || scope.allocationPositions.has(identity)) &&
              matchesPosition(claim, query.position);
          if (!eligible) continue;
          // Broad claims compete only when an exact storable draw fits within their request.
          // Exact measured bindings and direct-pool debt retain their existing capacity edges.
          if (!query.deficitPool && claim.allocations.length === 0 && issue !== undefined &&
              !reservationClaimCanUseStockIncrement(claim.requested, issue.capacity, issue.restrictions)) continue;
          if (eligibleClaims !== undefined) {
            eligibleClaims.add(claim);
          }
          const component = rootOf(scope.component);
          if (seed) { component.seeded = true; checkReachedLimit(component); }
          connected = connected === undefined ? component : join(connected, component);
        }
        // Keep every base scope: a later owner, lot, ancestry or residual may still need its positive edge.
        if (allCandidatesRejected && rejectedGroups.size > 0) {
          if (rejectedGroups.size === 1) {
            let excluded = excludedPostingGroups.get(key);
            if (excluded === undefined) { excluded = new Set(); excludedPostingGroups.set(key, excluded); }
            for (const group of rejectedGroups) excluded.add(group);
          } else {
            let excluded = excludedPostingConjunctions.get(key);
            if (excluded === undefined) { excluded = []; excludedPostingConjunctions.set(key, excluded); }
            excluded.push(rejectedGroups);
          }
        }
      }
    }
    if (connected?.claimsByPosition !== undefined && eligibleClaims !== undefined) {
      connected.claimsByPosition.set(identity, eligibleClaims);
    }
    return connected;
  }
  /** Each negative direct-placement pool contributes its bridge once, independent of its number of deficit rows. */
  const visitedDebtPools = new Set<string>();
  /** Global components retain every signed backing row when a real negative pool joins their claims. */
  const debtPools: ReservationCompetitionDebtPool[] = [];
  for (const revisionId of revisionIds) {
    // A protected physical row cannot reach a claim when this revision has no posted scope.
    if (!postedRevisionIds.has(revisionId)) continue;
    const item = input.catalog.itemRevision(revisionId);
    const axis = input.catalog.measurementAxis(item, item.reservationAxisId);
    for (const identity of projection.positionIdsByItemRevisionId[revisionId] ?? []) {
      const position = projection.positions[identity];
      if (position === undefined || position.key.transferId !== undefined || position.key.placementNodeId === undefined) continue;
      // Capacity and debt use the same selected-axis sign as the feasibility solver.
      // Missing or zero measurements cannot consume the pool's later genuine debt bridge.
      const capacity = inventoryMeasurementAt(position.measurements, axis.axisId, axis.unit);
      if (capacity.amountMinor === 0) continue;
      const ancestry = ancestryFor(projection, position.key.placementNodeId);
      if (capacity.amountMinor > 0) {
        /** Reuse one exact split description for every prospective claim on this accepted row. */
        const issueRestrictions = createIndivisibleReservationIncrement(input.catalog, position, axis.axisId, capacity, true);
        /** Connect only claims able to make a storable positive draw from this real capacity. */
        const connected = connectResource({
          /** Preserve the complete physical identity used by all selector predicates. */
          position: position.key,
          /** Preserve the captured placement ancestry. */
          ancestry,
        }, positionSeeds.has(identity), {
          /** Loose-stock precision depends on the full physical balance. */
          capacity,
          /** Reuse package and serial restrictions already computed for this row. */
          restrictions: issueRestrictions,
        });
        if (input.allActiveClaims) connected?.positionIds.add(identity);
      } else {
        const pool = JSON.stringify([revisionId, position.key.placementNodeId]);
        if (visitedDebtPools.has(pool)) continue;
        visitedDebtPools.add(pool);
        const connected = connectResource({ position: position.key, ancestry, deficitPool: true }, poolSeeds.has(pool));
        if (input.allActiveClaims && connected !== undefined) debtPools.push({ component: connected, revisionId, placementNodeId: position.key.placementNodeId });
      }
    }
  }
  for (const pool of debtPools) {
    const component = rootOf(pool.component);
    for (const identity of projection.positionIdsByPlacementNodeId[pool.placementNodeId] ?? []) {
      const position = projection.positions[identity];
      if (position !== undefined && position.key.itemRevisionId === pool.revisionId && position.key.transferId === undefined) {
        component.positionIds.add(identity);
      }
    }
  }
  if (input.resultingProjection !== undefined) {
    /** Reuse the actual result indexes; only affected identities can add new protected capacity. */
    const resulting = inventoryReservationStockContext(input.resultingProjection);
    for (const key of input.positions ?? []) {
      if (!postedRevisionIds.has(key.itemRevisionId)) continue;
      const position = resulting.positions[inventoryStockPositionIdentity(key)];
      if (position === undefined || position.key.transferId !== undefined || position.key.placementNodeId === undefined) continue;
      const item = input.catalog.itemRevision(position.key.itemRevisionId);
      const axis = input.catalog.measurementAxis(item, item.reservationAxisId);
      const capacity = inventoryMeasurementAt(position.measurements, axis.axisId, axis.unit);
      // A zero or negative result adds no positive target resource; original debt edges remain above.
      if (capacity.amountMinor <= 0) continue;
      const ancestry = ancestryFor(resulting, position.key.placementNodeId);
      connectResource({
        /** The protected target is an actual row from the projected event. */
        position: position.key,
        /** Retain the target's accepted physical path. */
        ancestry,
      }, true, {
        /** Only genuine positive result capacity creates this target edge. */
        capacity,
        /** Preserve exact package, serial and loose-stock draw restrictions. */
        restrictions: createIndivisibleReservationIncrement(input.catalog, position, axis.axisId, capacity, true),
        /** Eligibility uses the same accepted result metadata. */
        stock: resulting,
      });
    }
  }
  /** Resolve every reached identity once after all real capacity and debt edges have joined. */
  const selected = new Map<string, ReservationCompetitionComponent>();
  for (const [id, component] of components) {
    const root = rootOf(component);
    if (root.seeded) selected.set(id, root);
  }
  return selected;
}

/** Keep the existing admission book shape while sharing its physical component authority with reports. */
function reservationCompetitionBookFromSeeds(input: InventoryReservationCompetitionSeedsInput): InventoryReservationBook {
  const current = currentInventoryReservationsAt(input.book, input.atEpochMs);
  const selected = reservationCompetitionComponents(input, current);
  const reservations = createInventorySparseRecord<InventoryReservation>();
  const operations = createInventorySparseRecord<InventoryReservationOperation>();
  for (const id of selected.keys()) {
    const row = inventorySparseRecordValue(input.book.reservations, id);
    if (row !== undefined) setInventorySparseRecordValue(reservations, id, row);
  }
  if (current === undefined) for (const operation of Object.values(input.book.operations)) {
    if (selected.has(operation.reservationId)) setInventorySparseRecordValue(operations, operation.operationId, operation);
  }
  return { reservations, operations };
}

/** Materialize exact group feasibility for reads using the public stored-quantity contract. */
export function inspectInventoryReservationFeasibility({
  catalog,
  projection,
  book,
  atEpochMs,
}: AssertInventoryReservationsFeasibleInput): InventoryReservationFeasibilityReport {
  const working = inspectWorkingInventoryReservationFeasibility({ catalog, projection, book, atEpochMs });
  const groups: InventoryReservationFeasibilityGroup[] = [];
  for (const group of working.groups) {
    const shortage = materializeInventoryWorkingQuantity(group.shortage, "Reservation feasibility shortage");
    groups.push({
      itemId: group.itemId,
      axisId: group.axisId,
      reservationIds: group.reservationIds,
      requested: materializeInventoryWorkingQuantity(group.requested, "Reservation feasibility requested quantity"),
      fulfillable: materializeInventoryWorkingQuantity(group.fulfillable, "Reservation feasibility fulfillable quantity"),
      shortage,
    });
  }
  return { atEpochMs, status: working.status, groups };
}

/** Feasibility group used for exact internal comparisons before public quantity materialization. */
export interface InventoryWorkingReservationFeasibilityGroup extends Omit<
  InventoryReservationFeasibilityGroup, "requested" | "fulfillable" | "shortage"
> {
  /** Exact total claim demand. */
  readonly requested: InventoryWorkingQuantity;
  /** Exact simultaneous fulfillment capacity. */
  readonly fulfillable: InventoryWorkingQuantity;
  /** Exact unmet demand used by operation planners. */
  readonly shortage: InventoryWorkingQuantity;
}

/** Evaluate claim feasibility in working digits even when a group total cannot fit a public quantity. */
export function inspectWorkingInventoryReservationFeasibility({
  catalog,
  projection: stockSource,
  book,
  atEpochMs,
}: AssertInventoryReservationsFeasibleInput): {
  /** Whether every competing group is fully covered. */
  readonly status: InventoryReservationFeasibilityStatus;
  /** Exact groups before conversion for read-side callers. */
  readonly groups: readonly InventoryWorkingReservationFeasibilityGroup[];
} {
  const projection = inventoryReservationStockContext(stockSource);
  assertInventoryEpochMilliseconds(atEpochMs, "reservation feasibility time");
  const activeReservations: InventoryReservation[] = [];
  for (const reservation of inventoryReservationsAt(book, atEpochMs)) {
    if (inventoryReservationIsActiveAt(reservation, atEpochMs)) {
      activeReservations.push(reservation);
    }
  }
  const groups = groupReservationsByCompetingAxis(catalog, activeReservations);
  const results: InventoryWorkingReservationFeasibilityGroup[] = [];
  let status = InventoryReservationFeasibilityStatus.Feasible;
  for (const reservations of groups.values()) {
    const first = reservations[0];
    if (first === undefined) continue;
    const item = catalog.itemRevision(first.itemRevisionId);
    const axis = catalog.measurementAxis(item, item.reservationAxisId);
    /** Capture each list once for routing and the existing exact-allocation solver. */
    const allocationsByReservation = reservations.map(
      /** Retain the same immutable list that the selected solver will consume. */
      (reservation) => reservation.allocations
    );
    /** Exact-only groups return before constructing the bounded broad-claim edge graph. */
    const allClaimsExactlyAllocated = allocationsByReservation.every(
      /** A nonempty retained allocation list selects the existing exact-claim path. */
      (allocations) => allocations.length > 0
    );
    // Exact bindings use their existing stock preparation and linear solver without broad graph limits.
    // Other groups use index lengths to select the bounded single solver or component discovery.
    const rowCount = projection.positionIdsByItemRevisionId[first.itemRevisionId]?.length ?? 0;
    const fitsSingleSolver = allClaimsExactlyAllocated ||
      (reservations.length <= MAXIMUM_RESERVATION_FEASIBILITY_RESERVATIONS &&
        (reservations.length === 1 || (rowCount <= MAXIMUM_RESERVATION_FEASIBILITY_POSITIONS &&
          reservations.length * rowCount <= MAXIMUM_RESERVATION_FEASIBILITY_EDGES)));
    const feasibility = fitsSingleSolver
      ? reservationGroupFeasibility({
          /** Preserve the selected immutable catalogue and captured physical authority. */
          catalog, projection,
          /** Evaluate the same ordered claims at the accepted occurrence cut. */
          reservations, atEpochMs,
          /** Reuse allocation lists already inspected for route selection. */
          capturedAllocations: allocationsByReservation,
        })
      : partitionedReservationGroupFeasibility({ catalog, projection, book, atEpochMs }, reservations);
    const shortage = {
      amountMinor: feasibility.requestedMinor - feasibility.fulfillableMinor,
      decimals: feasibility.decimals,
      unit: axis.unit,
    };
    if (shortage.amountMinor > 0n) {
      status = InventoryReservationFeasibilityStatus.Shortage;
    }
    const reservationIds: string[] = [];
    for (const reservation of reservations) {
      reservationIds.push(reservation.reservationId);
    }
    results.push({
      itemId: item.itemId,
      axisId: axis.axisId,
      reservationIds,
      requested: {
        amountMinor: feasibility.requestedMinor,
        decimals: feasibility.decimals,
        unit: axis.unit,
      },
      fulfillable: {
        amountMinor: feasibility.fulfillableMinor,
        decimals: feasibility.decimals,
        unit: axis.unit,
      },
      shortage,
    });
  }
  results.sort(compareReservationFeasibilityGroup);
  return { status, groups: results };
}

/** Sum independently admitted components without replacing the original public axis-group identity. */
function partitionedReservationGroupFeasibility(
  input: AssertInventoryReservationsFeasibleInput,
  reservations: readonly InventoryReservation[],
): ReservationGroupFeasibility {
  const projection = inventoryReservationStockContext(input.projection);
  const components = reservationCompetitionComponents({ ...input, projection, allActiveClaims: true }, reservations);
  /** One real component has one bounded solver invocation, never one graph traversal per claim. */
  const partitions = new Map<ReservationCompetitionComponent, InventoryReservation[]>();
  for (const reservation of reservations) {
    // Every supplied active claim was entered into the shared all-active graph above.
    const component = components.get(reservation.reservationId)!;
    const claims = partitions.get(component);
    if (claims === undefined) partitions.set(component, [reservation]);
    else claims.push(reservation);
  }
  /** Exact working totals remain unrestricted until the public report materializes quantities. */
  const requested: ExactQuantityDigits = { minor: 0n, decimals: 0 };
  const fulfillable: ExactQuantityDigits = { minor: 0n, decimals: 0 };
  /** Every partition belongs to this one original competing group and spends from its existing state budget. */
  const visitAssignmentState = reservationAssignmentStateVisitor();
  for (const [component, claims] of partitions) {
    const result = reservationGroupFeasibility({
      /** Preserve the exact catalogue used by indexed component discovery. */
      catalog: input.catalog,
      /** Retain complete signed backing and the accepted ancestry/expiry readers. */
      projection: selectInventoryReservationStockContext(projection, component.positionIds),
      /** Preserve every admitted claim in this connected component. */
      reservations: claims,
      /** Eligibility and fulfillment share the same occurrence cut. */
      atEpochMs: input.atEpochMs,
      /** Preserve one original-group counter across otherwise independent component searches. */
      visitAssignmentState,
      ...(component.claimsByPosition === undefined ? {} : {
        /** Reuse indexed positive eligibility instead of repeating all claim/row comparisons. */
        capturedEligibility: component.claimsByPosition,
      }),
    });
    addExactQuantityDigits(requested, result.requestedMinor, result.decimals);
    addExactQuantityDigits(fulfillable, result.fulfillableMinor, result.decimals);
  }
  return { decimals: requested.decimals, requestedMinor: requested.minor, fulfillableMinor: fulfillable.minor };
}

/** Rebuild every reservation row as it existed at one lifecycle occurrence time. */
export function inventoryReservationsAt(
  book: InventoryReservationBook,
  atEpochMs: number
): readonly InventoryReservation[] {
  assertInventoryEpochMilliseconds(atEpochMs, "reservation query atEpochMs");
  const current = currentInventoryReservationsAt(book, atEpochMs);
  if (current !== undefined) return current;
  const latestByReservationId = new Map<
    string,
    InventoryReservationOperation
  >();
  for (const operation of Object.values(book.operations)) {
    if (operation.reservationAfter.lastChangedAtEpochMs > atEpochMs) continue;
    const earlier = latestByReservationId.get(operation.reservationId);
    if (
      earlier === undefined ||
      operation.lifecycleSequence > earlier.lifecycleSequence
    ) {
      latestByReservationId.set(operation.reservationId, operation);
    }
  }
  const reservations: InventoryReservation[] = [];
  for (const operation of latestByReservationId.values()) {
    reservations.push(operation.reservationAfter);
  }
  reservations.sort(compareReservationIdentity);
  return reservations;
}

/**
 * Return the current claim rows when the requested authority time is at or after every
 * retained current lifecycle fact. Current availability/allocation reads therefore scale
 * with current claims rather than replaying an ever-growing operation history.
 */
function currentInventoryReservationsAt(
  book: InventoryReservationBook,
  atEpochMs: number
): readonly InventoryReservation[] | undefined {
  const reservations = Object.values(book.reservations);
  for (const reservation of reservations) {
    if (reservation.lastChangedAtEpochMs > atEpochMs) return undefined;
  }
  reservations.sort(compareReservationIdentity);
  return reservations;
}

/** Return whether this retained reservation row reduced availability at this authority time. */
export function inventoryReservationIsActiveAt(
  reservation: Pick<InventoryReservation, "status" | "createdAtEpochMs" | "expiresAtEpochMs" | "statusAtEpochMs">,
  atEpochMs: number
): boolean {
  assertInventoryEpochMilliseconds(atEpochMs, "reservation query atEpochMs");
  assertInventoryEpochMilliseconds(reservation.createdAtEpochMs, "reservation createdAtEpochMs");
  if (reservation.expiresAtEpochMs !== undefined) assertInventoryEpochMilliseconds(reservation.expiresAtEpochMs, "reservation expiresAtEpochMs");
  if (reservation.statusAtEpochMs !== undefined) assertInventoryEpochMilliseconds(reservation.statusAtEpochMs, "reservation statusAtEpochMs");
  if (atEpochMs < reservation.createdAtEpochMs) return false;
  if (reservation.expiresAtEpochMs !== undefined && atEpochMs >= reservation.expiresAtEpochMs)
    return false;
  if (reservation.status === InventoryReservationStatus.Active) return true;
  // A released, expired, or consumed row still protected stock before that terminal fact happened.
  return reservation.statusAtEpochMs !== undefined && atEpochMs < reservation.statusAtEpochMs;
}

/** Inputs for narrowing one active reservation selector. */
export interface RefineInventoryReservationInput extends InventoryReservationLifecycleOrder {
  /** Frozen catalogue. */
  readonly catalog: InventoryCatalogLookup;
  /** Current on-hand projection. */
  readonly projection: InventoryReservationStockSource;
  /** Current reservation book. */
  readonly book: InventoryReservationBook;
  /** Stable lifecycle retry identity. */
  readonly operationId: string;
  /** Reservation being narrowed. */
  readonly reservationId: string;
  /** New selector that must be a structural subset of the existing selector. */
  readonly selector: InventoryStockSelector;
  /** Lifecycle operation occurrence time. */
  readonly occurredAtEpochMs: number;
}

/** Narrow one claim without overcommitting its affected competition component. */
export function refineInventoryReservation(
  input: RefineInventoryReservationInput
): InventoryReservationBookResult {
  const projection = inventoryReservationStockContext(input.projection);
  assertInventoryEpochMilliseconds(
    input.occurredAtEpochMs,
    "reservation refine occurredAtEpochMs"
  );
  const reservation = requireActiveReservation(
    input.book,
    input.reservationId,
    input.occurredAtEpochMs
  );
  const selector = freezeReservationEligibleItemRevisions(
    input.catalog,
    reservation.itemRevisionId,
    input.selector
  );
  if (
    !inventoryStockSelectorIsSubset(
      selector,
      reservation.selector,
      projection.placement
    )
  ) {
    throw new Error(
      "Reservation refinement must narrow, not broaden, the eligible stock scope."
    );
  }
  for (const allocation of reservation.allocations) {
    assertPositionInsideSelector(
      allocation.position,
      selector,
      projection.placement
    );
  }
  const fingerprint = inventoryIntentFingerprint([
    input.reservationId,
    input.occurredAtEpochMs,
    inventoryStockSelectorIdentity(selector),
  ]);
  const replay = findReservationOperationReplay(
    input.book,
    input.operationId,
    InventoryReservationOperationKind.Refine,
    input.reservationId,
    fingerprint
  );
  if (replay !== undefined) return replay;
  const value: InventoryReservation = {
    ...reservation,
    selector,
    lastChangedAtEpochMs: input.occurredAtEpochMs,
  };
  const nextBook = replaceReservationWithOperation(input.book, value, {
    operationId: input.operationId,
    reservationId: input.reservationId,
    kind: InventoryReservationOperationKind.Refine,
    intentFingerprint: fingerprint,
  }, input.lifecycleSequence);
  assertInventoryAffectedReservationsFeasible({
    catalog: input.catalog, projection, book: nextBook, atEpochMs: input.occurredAtEpochMs,
    reservationId: input.reservationId, previousReservation: reservation,
  });
  return { book: nextBook, reservation: value, replayed: false };
}

/** Inputs for binding one active claim to exact stock positions. */
export interface AllocateInventoryReservationInput extends InventoryReservationLifecycleOrder {
  /** Frozen catalogue. */
  readonly catalog: InventoryCatalogLookup;
  /** Current on-hand projection. */
  readonly projection: InventoryReservationStockSource;
  /** Current reservation book. */
  readonly book: InventoryReservationBook;
  /** Stable lifecycle retry identity. */
  readonly operationId: string;
  /** Reservation being allocated/reallocated. */
  readonly reservationId: string;
  /** Exact position quantities whose total must equal the request. */
  readonly allocations: readonly InventoryReservationAllocation[];
  /** Lifecycle operation occurrence time. */
  readonly occurredAtEpochMs: number;
}

/** Bind one broad claim to exact positions while preserving affected-component feasibility. */
export function allocateInventoryReservation(
  input: AllocateInventoryReservationInput
): InventoryReservationBookResult {
  const projection = inventoryReservationStockContext(input.projection);
  assertInventoryEpochMilliseconds(
    input.occurredAtEpochMs,
    "reservation allocation occurredAtEpochMs"
  );
  const reservation = requireReservation(input.book, input.reservationId);
  const item = input.catalog.itemRevision(reservation.itemRevisionId);
  const axis = input.catalog.measurementAxis(item, item.reservationAxisId);
  const allocations = normalizeReservationAllocations(input.allocations);
  const fingerprint = inventoryIntentFingerprint([
    input.reservationId,
    input.occurredAtEpochMs,
    allocations.map(allocationFingerprint),
  ]);
  const replay = findReservationOperationReplay(
    input.book,
    input.operationId,
    InventoryReservationOperationKind.Allocate,
    input.reservationId,
    fingerprint
  );
  if (replay !== undefined) return replay;
  assertReservationActive(reservation, input.occurredAtEpochMs);
  const total: ExactQuantityDigits = { minor: 0n, decimals: 0 };
  for (const allocation of allocations) {
    if (allocation.quantity.unit !== axis.unit) throw new Error(`Reservation allocation must use '${axis.unit}'.`);
    addExactQuantityDigits(total, BigInt(allocation.quantity.amountMinor), allocation.quantity.decimals);
  }
  if (compareWorkingQuantities(
    { amountMinor: total.minor, decimals: total.decimals, unit: axis.unit }, reservation.requested
  ) !== 0) {
    throw new Error("Reservation allocation total must exactly equal requested quantity.");
  }
  for (const allocation of allocations) {
    assertPositionInsideSelector(allocation.position, reservation.selector, projection.placement);
    assertReservationAllocationCanBecomeLegalIssue(
      input.catalog, projection, allocation, reservation, axis.axisId, axis.unit, input.occurredAtEpochMs
    );
  }
  const value: InventoryReservation = {
    ...reservation,
    allocations: cloneInventoryRetainedData(allocations),
    lastChangedAtEpochMs: input.occurredAtEpochMs,
  };
  const nextBook = replaceReservationWithOperation(input.book, value, {
    operationId: input.operationId,
    reservationId: input.reservationId,
    kind: InventoryReservationOperationKind.Allocate,
    intentFingerprint: fingerprint,
  }, input.lifecycleSequence);
  assertInventoryAffectedReservationsFeasible({
    catalog: input.catalog, projection, book: nextBook, atEpochMs: input.occurredAtEpochMs,
    reservationId: input.reservationId, previousReservation: reservation,
  });
  return { book: nextBook, reservation: value, replayed: false };
}

/** Inputs shared by release/expiry lifecycle commands. */
export interface CloseInventoryReservationInput extends InventoryReservationLifecycleOrder {
  /** Current reservation book. */
  readonly book: InventoryReservationBook;
  /** Stable lifecycle retry identity. */
  readonly operationId: string;
  /** Reservation being closed. */
  readonly reservationId: string;
  /** Lifecycle operation occurrence time. */
  readonly occurredAtEpochMs: number;
}

/** Release one active claim without changing physical stock. */
export function releaseInventoryReservation(
  input: CloseInventoryReservationInput
): InventoryReservationBookResult {
  assertInventoryEpochMilliseconds(
    input.occurredAtEpochMs,
    "reservation release occurredAtEpochMs"
  );
  const fingerprint = inventoryIntentFingerprint([
    input.reservationId,
    input.occurredAtEpochMs,
  ]);
  const replay = findReservationOperationReplay(
    input.book,
    input.operationId,
    InventoryReservationOperationKind.Release,
    input.reservationId,
    fingerprint
  );
  if (replay !== undefined) return replay;
  const reservation = requireActiveReservation(
    input.book,
    input.reservationId,
    input.occurredAtEpochMs
  );
  const value: InventoryReservation = {
    ...reservation,
    status: InventoryReservationStatus.Released,
    statusAtEpochMs: input.occurredAtEpochMs,
    lastChangedAtEpochMs: input.occurredAtEpochMs,
  };
  const book = replaceReservationWithOperation(input.book, value, {
    operationId: input.operationId,
    reservationId: input.reservationId,
    kind: InventoryReservationOperationKind.Release,
    intentFingerprint: fingerprint,
  }, input.lifecycleSequence);
  return { book, reservation: value, replayed: false };
}

/** Mark one active claim durably expired after its configured expiry time. */
export function expireInventoryReservation(
  input: CloseInventoryReservationInput
): InventoryReservationBookResult {
  assertInventoryEpochMilliseconds(
    input.occurredAtEpochMs,
    "reservation expiry occurredAtEpochMs"
  );
  const fingerprint = inventoryIntentFingerprint([
    input.reservationId,
    input.occurredAtEpochMs,
  ]);
  const replay = findReservationOperationReplay(
    input.book,
    input.operationId,
    InventoryReservationOperationKind.Expire,
    input.reservationId,
    fingerprint
  );
  if (replay !== undefined) return replay;
  const reservation = inventorySparseRecordValue(input.book.reservations, input.reservationId);
  if (reservation === undefined)
    throw new Error("Unknown inventory reservation.");
  if (reservation.status !== InventoryReservationStatus.Active) {
    throw new Error("Only an active inventory reservation can expire.");
  }
  assertReservationLifecycleTime(reservation, input.occurredAtEpochMs);
  if (
    reservation.expiresAtEpochMs === undefined ||
    reservation.expiresAtEpochMs > input.occurredAtEpochMs
  ) {
    throw new Error("Inventory reservation has not reached its expiry time.");
  }
  const value: InventoryReservation = {
    ...reservation,
    status: InventoryReservationStatus.Expired,
    statusAtEpochMs: input.occurredAtEpochMs,
    lastChangedAtEpochMs: input.occurredAtEpochMs,
  };
  const book = replaceReservationWithOperation(input.book, value, {
    operationId: input.operationId,
    reservationId: input.reservationId,
    kind: InventoryReservationOperationKind.Expire,
    intentFingerprint: fingerprint,
  }, input.lifecycleSequence);
  return { book, reservation: value, replayed: false };
}

/** Inputs for marking a claim consumed after its issue event committed atomically. */
export interface MarkInventoryReservationConsumedInput extends InventoryReservationLifecycleOrder {
  /** Current reservation book. */
  readonly book: InventoryReservationBook;
  /** Stable lifecycle retry identity (normally the consuming inventory operation id). */
  readonly operationId: string;
  /** Reservation being consumed. */
  readonly reservationId: string;
  /** Committed issue event that consumed the exact allocation. */
  readonly consumptionEventId: string;
  /** Physical issue occurrence time. */
  readonly occurredAtEpochMs: number;
}

/** Close one active allocated claim against one committed issue event exactly once. */
export function markInventoryReservationConsumed(
  input: MarkInventoryReservationConsumedInput
): InventoryReservationBookResult {
  assertInventoryEpochMilliseconds(
    input.occurredAtEpochMs,
    "reservation consume occurredAtEpochMs"
  );
  const fingerprint = inventoryIntentFingerprint([
    input.reservationId,
    input.consumptionEventId,
    input.occurredAtEpochMs,
  ]);
  const replay = findReservationOperationReplay(
    input.book,
    input.operationId,
    InventoryReservationOperationKind.Consume,
    input.reservationId,
    fingerprint
  );
  if (replay !== undefined) return replay;
  const reservation = requireActiveReservation(
    input.book,
    input.reservationId,
    input.occurredAtEpochMs
  );
  if (reservation.allocations.length === 0) {
    throw new Error("Reservation must be allocated before it can be consumed.");
  }
  const value: InventoryReservation = {
    ...reservation,
    status: InventoryReservationStatus.Consumed,
    statusAtEpochMs: input.occurredAtEpochMs,
    lastChangedAtEpochMs: input.occurredAtEpochMs,
    consumptionEventId: input.consumptionEventId,
  };
  const book = replaceReservationWithOperation(input.book, value, {
    operationId: input.operationId,
    reservationId: input.reservationId,
    kind: InventoryReservationOperationKind.Consume,
    intentFingerprint: fingerprint,
  }, input.lifecycleSequence);
  return { book, reservation: value, replayed: false };
}

/** Combine lines for one position without narrowing its quantity until all lines have been read. */
interface GroupedReservationAllocation {
  /** First line and retained position key. */
  readonly allocation: InventoryReservationAllocation;
  /** Wider sum only when the input contains duplicate lines for the position. */
  total?: ExactQuantityDigits;
}

/** Normalize allocation intent for the facade and kernel without reading any live state. */
export function normalizeReservationAllocations(
  allocations: readonly InventoryReservationAllocation[]
): readonly InventoryReservationAllocation[] {
  if (allocations.length === 0) {
    throw new Error(
      "Reservation allocation needs at least one exact position."
    );
  }
  const grouped = new Map<string, GroupedReservationAllocation>();
  for (const allocation of allocations) {
    positiveQuantity(allocation.quantity, "Reservation allocation quantity");
    const identity = inventoryStockPositionIdentity(allocation.position);
    const earlier = grouped.get(identity);
    if (earlier === undefined) {
      grouped.set(identity, { allocation });
    } else {
      if (allocation.quantity.unit !== earlier.allocation.quantity.unit) throw new Error("Quantity units must match.");
      const total = earlier.total ??= {
        minor: BigInt(earlier.allocation.quantity.amountMinor), decimals: earlier.allocation.quantity.decimals,
      };
      addExactQuantityDigits(total, BigInt(allocation.quantity.amountMinor), allocation.quantity.decimals);
    }
  }
  const normalized: InventoryReservationAllocation[] = [];
  for (const { allocation, total } of grouped.values()) {
    normalized.push(total === undefined ? allocation : {
      position: allocation.position,
      quantity: materializeInventoryWorkingQuantity(
        { amountMinor: total.minor, decimals: total.decimals, unit: allocation.quantity.unit }, "Reservation allocation quantity"
      ),
    });
  }
  normalized.sort(compareReservationAllocation);
  return normalized;
}

/** Reject an exact allocation that no legal issue amount can consume from that stock row. */
function assertReservationAllocationCanBecomeLegalIssue(
  catalog: InventoryCatalogLookup,
  projection: InventoryReservationStockContext,
  allocation: InventoryReservationAllocation,
  reservation: InventoryReservation,
  axisId: string,
  unit: Quantity["unit"],
  atEpochMs: number
): void {
  if (allocation.position.transferId !== undefined) {
    throw new Error("Reservation allocation cannot bind prepared or in-transit transfer stock.");
  }
  if (allocation.position.placementNodeId === undefined) {
    throw new Error(
      "Reservation allocation cannot bind detached or missing stock; place it explicitly first."
    );
  }
  const identity = inventoryStockPositionIdentity(allocation.position);
  const projected = projection.positions[identity];
  if (projected === undefined) {
    throw new Error(
      `Reservation allocation position ${identity} has no positive stock.`
    );
  }
  if (
    reservation.allowExpiredStock !== true &&
    projection.isExpiredAt(projected.key, atEpochMs)
  ) {
    throw new Error(
      "Reservation allocation cannot use stock past its lot/placement-ancestry use-by unless the claim explicitly permits it."
    );
  }
  const capacity = inventoryMeasurementAt(projected.measurements, axisId, unit);
  if (compareQuantity(allocation.quantity, capacity) > 0) {
    throw new Error(
      "Reservation allocation exceeds current stock at its exact position."
    );
  }
  if (
    allocation.position.serialId !== undefined &&
    !quantityEq(allocation.quantity, capacity)
  ) {
    throw new Error(
      "A serial allocation must reserve the complete one-serial stock row."
    );
  }
  const packagingRevisionId = allocation.position.packagingRevisionId;
  if (packagingRevisionId === undefined) {
    // Fulfillment fixes this axis even when the caller measures other axes at issue.
    if (!inventoryQuantityChangeFitsStorage(capacity, allocation.quantity, -1)) {
      throw new Error("Reservation allocation cannot store the exact remaining balance on its claim axis.");
    }
    return;
  }
  const item = catalog.itemRevision(allocation.position.itemRevisionId);
  const packaging = catalog.packagingRevision(packagingRevisionId);
  const onePackage = inventoryMeasurementAt(
    packaging.fixedContents,
    axisId,
    unit
  );
  if (axisId !== item.primaryAxis.axisId && onePackage.amountMinor <= 0) {
    if (!quantityEq(allocation.quantity, capacity)) {
      throw new Error(
        "A package allocation on an independently measured reservation axis must reserve the whole stock row."
      );
    }
    return;
  }
  if (!quantityIsWholeMultipleOf(allocation.quantity, onePackage)) {
    throw new Error(
      "Intact package allocation must equal a whole number of exact packages."
    );
  }
  const split = inventoryReservationPackageSplit(projected, packaging.fixedContents);
  if (split !== undefined) {
    const decimals = Math.max(allocation.quantity.decimals, onePackage.decimals);
    const count = quantityAtDecimals(allocation.quantity, decimals) / quantityAtDecimals(onePackage, decimals);
    if (greatestStorableReservationStockSplit(split, count) !== count) {
      throw new Error("Intact package allocation cannot store its exact movement and remaining balance.");
    }
  }
}

/** Keep lifecycle writes in causal order even when callers submit backdated commands. */
function assertReservationLifecycleTime(
  reservation: InventoryReservation,
  occurredAtEpochMs: number
): void {
  if (occurredAtEpochMs < reservation.createdAtEpochMs) {
    throw new Error(
      "Reservation lifecycle change cannot happen before creation."
    );
  }
  if (occurredAtEpochMs < reservation.lastChangedAtEpochMs) {
    throw new Error(
      "Reservation lifecycle change cannot predate the latest change."
    );
  }
}

/** Group claims that compete for the same item/axis/unit resource pool. */
function groupReservationsByCompetingAxis(
  catalog: InventoryCatalogLookup,
  reservations: readonly InventoryReservation[]
): ReadonlyMap<string, InventoryReservation[]> {
  const groups = new Map<string, InventoryReservation[]>();
  for (const reservation of reservations) {
    const item = catalog.itemRevision(reservation.itemRevisionId);
    const axis = catalog.measurementAxis(item, item.reservationAxisId);
    // Separate revision pools unless their exact frozen eligible revision set is identical.
    const key = JSON.stringify([
      item.itemId,
      reservation.selector.itemRevisionIds ?? [],
      axis.axisId,
      axis.unit,
    ]);
    const group = groups.get(key) ?? [];
    group.push(reservation);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    group.sort(compareReservationIdentity);
  }
  return groups;
}

/** One positive on-hand position exposed to the reservation max-flow check. */
interface ReservationFeasibilityPosition {
  /** Exact position identity. */
  readonly identity: string;
  /** Exact position key. */
  readonly position: InventoryStockPositionKey;
  /** Exact positive capacity on the competing axis after any deficit burden. */
  readonly capacity: InventoryWorkingQuantity;
  /** Nominal whole increment; omitted means the row is divisible on this axis. */
  readonly indivisibleIncrement?: Quantity;
  /** Exact split restriction if some otherwise valid shares cannot be issued. */
  readonly stockSplit?: ReservationStockSplit;
  /** Only a retained measured binding can use a split from this live row. */
  readonly frozenWeightOnly?: true;
  /** Retained measured bindings that can use the row when no prospective claim takes it whole. */
  readonly frozenWeightClaims?: readonly number[];
}

/** Capacity prepared for aligning the reservation group's decimal scale. */
interface ReservationPreparedFeasibilityPosition extends ReservationFeasibilityPosition {
  /** Original exact axis quantity when a deficit reduced the available capacity. */
  readonly beforeBurden?: Quantity;
}

/** One positive position participating in deterministic deficit burden before feasibility. */
interface ReservationDeficitBurdenPosition
  extends ReservationFeasibilityPosition {
  /** Exact measured stock before any deficit burden. */
  readonly capacity: Quantity;
  /** True when at least one real reservation can use this exact position. */
  readonly reservationCandidate: boolean;
  /** Number of real reservations eligible for this position; lower means more constrained. */
  readonly eligibleReservationCount: number;
}

/** Exact integer capacity from one package, serial or precision-constrained loose row. */
interface ReservationIndivisibleGroup {
  /** Position index these equal legal issue pieces come from. */
  readonly positionIndex: number;
  /** Exact shared-scale size of one legal issue piece. */
  readonly capacityMinor: bigint;
  /** Number of equal pieces in this projected position. */
  readonly count: bigint;
  /** Claims that can take at least one whole piece from this position. */
  readonly eligibleReservationCount: number;
  /** Row capacity capped by the sum of exact legal whole-claim ceilings. */
  readonly eligibleCapacityMinor: bigint;
  /** Exact split restriction before any deficit burden. */
  readonly stockSplit?: ReservationStockSplit;
  /** Claim indexes for measured bindings that can use this row instead of a whole pick. */
  readonly frozenWeightClaims?: readonly number[];
}

/** A physical row for which not every stock increment makes a storable split. */
interface ReservationStockSplit {
  /** Physical stock increments before any deficit burden. */
  readonly stockCount: bigint;
  /** Trailing-zero-free digits per increment of axes that can exceed storage. */
  readonly limitedAxisDigits: readonly bigint[];
  /** Maximum number accepted by the public movement when the count names packages. */
  readonly maximumTake?: bigint;
}

/** Keep only fixed axes for which a subcount may need additional decimal cancellation. */
function inventoryReservationPackageSplit(
  stock: InventoryStockPosition,
  fixedContents: InventoryMeasurementVector
): ReservationStockSplit | undefined {
  const primary = stock.measurements.primary.quantity;
  const unit = fixedContents.primary.quantity;
  if (primary.decimals === unit.decimals) {
    // This is an exact whole count in a conforming package row. Safe integer
    // products already fit at the authored scales, without bigint work.
    const count = primary.amountMinor / unit.amountMinor;
    let needsDecimalCancellation = false;
    for (const { quantity } of fixedContents.independent) {
      if (!Number.isSafeInteger(quantity.amountMinor * count)) {
        needsDecimalCancellation = true;
        break;
      }
    }
    if (!needsDecimalCancellation) return undefined;
  }
  const decimals = Math.max(primary.decimals, unit.decimals);
  const stockCount = quantityAtDecimals(primary, decimals) / quantityAtDecimals(unit, decimals);
  /** The typical row fits at its authored scale and needs no split predicate in the search. */
  let limitedAxisDigits: bigint[] | undefined;
  for (const { quantity } of [fixedContents.primary, ...fixedContents.independent]) {
    if (quantity.amountMinor === 0) continue;
    let digits = BigInt(quantity.amountMinor);
    if (digits * stockCount <= MAXIMUM_STORED_QUANTITY_MINOR) continue;
    // Removing authored trailing zeros here still leaves every original value exact.
    let scale = quantity.decimals;
    while (scale > 0 && digits % 10n === 0n) {
      digits /= 10n;
      scale -= 1;
    }
    if (digits * stockCount > MAXIMUM_STORED_QUANTITY_MINOR) {
      (limitedAxisDigits ??= []).push(digits);
    }
  }
  if (limitedAxisDigits === undefined && stockCount <= MAXIMUM_STORED_QUANTITY_MINOR) return undefined;
  return { stockCount, limitedAxisDigits: limitedAxisDigits ?? [], maximumTake: MAXIMUM_STORED_QUANTITY_MINOR };
}

/** Exact count divisibility at one axis's current digit-storage scale. */
interface StockAxisCountBand {
  /** Largest count one less decimal cancellation could store. */
  readonly previousCeiling: bigint;
  /** Required divisor of the stock count at the current scale. */
  readonly stride: bigint;
}

/** Invert the exact storage digit limit for one axis's per-increment quantity. */
function stockAxisCountBand(digits: bigint, count: bigint): StockAxisCountBand {
  let divisor = 1n;
  let ceiling = MAXIMUM_STORED_QUANTITY_MINOR / digits;
  let previousCeiling = 0n;
  while (count > ceiling) {
    previousCeiling = ceiling;
    divisor *= 10n;
    ceiling = MAXIMUM_STORED_QUANTITY_MINOR * divisor / digits;
  }
  return { previousCeiling, stride: divisor / quantityGreatestCommonDivisor(divisor, digits) };
}

/** Cap the total that separately legal issues could remove within the available count. */
function boundRestrictedStockAssignment(
  { stockCount, limitedAxisDigits }: ReservationStockSplit,
  availableCount: bigint
): bigint {
  const midpoint = (stockCount + 1n) / 2n;
  const minRemainingCount = stockCount - availableCount;
  const smallestLargerSide = midpoint > minRemainingCount ? midpoint : minRemainingCount;
  let stride = 1n;
  for (const digits of limitedAxisDigits) {
    const { stride: axisStride } = stockAxisCountBand(digits, smallestLargerSide);
    stride = (stride / quantityGreatestCommonDivisor(stride, axisStride)) * axisStride;
  }
  // All individual takes are multiples of this divisor, so their sum is as well.
  return availableCount - availableCount % stride;
}

/** Find the largest count under the limit with storable axes on both sides of the split. */
function greatestStorableReservationStockSplit(
  { stockCount, limitedAxisDigits, maximumTake }: ReservationStockSplit,
  limit: bigint
): bigint {
  /** Candidate debit from the original physical count; the remainder always uses that same count. */
  let take = limit < stockCount ? limit : stockCount;
  if (maximumTake !== undefined && take > maximumTake) take = maximumTake;
  while (take > 0n) {
    const remaining = stockCount - take;
    const larger = take > remaining ? take : remaining;
    /** Shared movement multiple that keeps both split sides storable on every limited axis. */
    let stride = 1n;
    /** Highest lower count band that the downward jump must examine with its looser stride. */
    let looserCeiling = 0n;
    for (const digits of limitedAxisDigits) {
      const { previousCeiling, stride: axisStride } = stockAxisCountBand(digits, larger);
      // The original stored count is divisible by the required stride for both smaller counts.
      // Thus a single congruence on the movement also protects the remainder.
      stride = (stride / quantityGreatestCommonDivisor(stride, axisStride)) * axisStride;
      // Stop a jump where both sides can use fewer decimal cancellations.
      if (take > remaining && stockCount - previousCeiling <= previousCeiling &&
          previousCeiling > looserCeiling) {
        looserCeiling = previousCeiling;
      }
    }
    const aligned = take - take % stride;
    if (aligned === take) return take;
    take = aligned > looserCeiling ? aligned : looserCeiling;
  }
  return 0n;
}

/** Exact scaled max-flow result for one competing claim group. */
interface ReservationGroupFeasibility {
  /** Shared decimal scale used by every flow edge. */
  readonly decimals: number;
  /** Total active claim demand at the shared scale. */
  readonly requestedMinor: bigint;
  /** Maximum assignable demand at the shared scale. */
  readonly fulfillableMinor: bigint;
}

/** Maximum claims admitted together or evaluated by one whole-stock assignment search. */
export const MAXIMUM_RESERVATION_FEASIBILITY_RESERVATIONS = 128;
/** Maximum positive stock rows evaluated by one whole-stock assignment search. */
export const MAXIMUM_RESERVATION_FEASIBILITY_POSITIONS = 512;
/** Maximum usable post-deficit claim-to-position edges accepted by one flow or assignment search. */
export const MAXIMUM_RESERVATION_FEASIBILITY_EDGES = 8_192;
/** Maximum real integer-assignment states explored before asking the caller to narrow scope. */
export const MAXIMUM_RESERVATION_FEASIBILITY_STATES = 100_000;

/** Bound usable post-deficit edges after any exact split restrictions. */
function assertReservationFeasibilityEdgeCount(edgeCount: number): void {
  if (edgeCount > MAXIMUM_RESERVATION_FEASIBILITY_EDGES) {
    throw new InventoryReservationFeasibilityLimitError(
      "Reservation feasibility graph has too many eligible claim/stock pairs; narrow the selectors."
    );
  }
}

/** Prepare claim-only selectors and position-only expiry once for one authority cut. */
function reservationEligibilityAt(projection: InventoryReservationStockContext, atEpochMs: number) {
  const selectors = new WeakMap<InventoryReservation, InventoryStockSelector>();
  const expiry = new WeakMap<InventoryStockPositionKey, boolean>();
  /** Keep only real matched stock; each overlay obtains its own independent eligibility reader. */
  return (reservation: InventoryReservation, position: InventoryStockPositionKey): boolean => {
    if (position.transferId !== undefined || position.placementNodeId === undefined) return false;
    let selector = selectors.get(reservation);
    if (selector === undefined) {
      selector = normalizeInventoryStockSelector(reservation.selector);
      selectors.set(reservation, selector);
    }
    if (!inventoryStockPositionMatchesNormalizedSelector(position, selector, projection.placement)) return false;
    if (reservation.allowExpiredStock === true) return true;
    let expired = expiry.get(position);
    if (expired === undefined) {
      expired = projection.isExpiredAt(position, atEpochMs);
      expiry.set(position, expired);
    }
    return !expired;
  };
}

/** Captured physical authority and optional indexed eligibility for one competing group. */
interface ReservationGroupFeasibilityInput {
  /** Immutable item, measurement and package definitions. */
  readonly catalog: InventoryCatalogLookup;
  /** Complete signed backing of the selected claims. */
  readonly projection: InventoryReservationStockContext;
  /** Distinct active claims in deterministic group order. */
  readonly reservations: readonly InventoryReservation[];
  /** Shared occurrence cut for eligibility and expiry. */
  readonly atEpochMs: number;
  /** Allocation lists already captured for routing in this same claim order. */
  readonly capturedAllocations?: readonly (readonly InventoryReservationAllocation[])[];
  /** Real positive edges retained by indexed diagnostic component discovery. */
  readonly capturedEligibility?: ReadonlyMap<string, ReadonlySet<InventoryReservation>>;
  /** Reuse the original competing group's budget when this call evaluates only one partition. */
  readonly visitAssignmentState?: () => void;
}

/** Return the exact maximum simultaneous assignment for one competing group. */
function reservationGroupFeasibility({
  catalog, projection, reservations, atEpochMs, capturedAllocations, capturedEligibility,
  visitAssignmentState: sharedVisitAssignmentState,
}: ReservationGroupFeasibilityInput): ReservationGroupFeasibility {
  const first = reservations[0];
  if (first === undefined) {
    return { decimals: 0, requestedMinor: 0n, fulfillableMinor: 0n };
  }
  const matchesPosition = reservationEligibilityAt(projection, atEpochMs);
  const item = catalog.itemRevision(first.itemRevisionId);
  const axis = catalog.measurementAxis(item, item.reservationAxisId);
  // Freeze each allocation list once. Exact claims do not need broad selector × position scans.
  const allocationsByReservation = capturedAllocations ?? reservations.map(
    /** Freeze one reservation's exact allocation list before graph construction. */
    (reservation) => reservation.allocations
  );
  /** Broad claims need selector and exact-split checks unless component discovery already captured them. */
  let hasBroadReservations = false;
  /** Retain eligible exact claim references while their allocation positions are already being resolved. */
  const exactEligibility = new Map<string, Set<InventoryReservation>>();
  /** Resolve indexed claim references to their original allocation and graph slots. */
  const indexByReservation = new Map<InventoryReservation, number>();
  /** Common scale includes requested, allocated and remaining stock quantities. */
  let decimals = 0;
  for (
    let reservationIndex = 0;
    reservationIndex < reservations.length;
    reservationIndex += 1
  ) {
    const reservation = reservations[reservationIndex];
    const allocations = allocationsByReservation[reservationIndex];
    if (reservation === undefined || allocations === undefined) continue;
    indexByReservation.set(reservation, reservationIndex);
    decimals = Math.max(decimals, reservation.requested.decimals);
    if (allocations.length === 0) {
      hasBroadReservations = true;
      continue;
    }
    for (const allocation of allocations) {
      decimals = Math.max(decimals, allocation.quantity.decimals);
      const identity = inventoryStockPositionIdentity(allocation.position);
      const position = projection.positions[identity];
      if (
        capturedEligibility === undefined && position !== undefined &&
        matchesPosition(reservation, position.key)
      ) {
        let claims = exactEligibility.get(identity);
        if (claims === undefined) exactEligibility.set(identity, claims = new Set());
        claims.add(reservation);
      }
    }
  }
  /** Pure exact groups reuse resolved bindings instead of searching every allocation for every row. */
  const preparedEligibility = capturedEligibility ?? (hasBroadReservations ? undefined : exactEligibility);
  const placementNodeIds = reservationFeasibilityPlacementNodeIds(
    projection,
    reservations,
    allocationsByReservation,
    first.itemRevisionId
  );
  const selectedLocations = new Set(placementNodeIds);
  const burdenPositions: ReservationDeficitBurdenPosition[] = [];
  for (const identity of projection.positionIdsByItemRevisionId[
    first.itemRevisionId
  ] ?? []) {
    const position = projection.positions[identity];
    if (position === undefined) {
      throw new Error(
        `Reservation item-revision index references missing position ${identity}.`
      );
    }
    if (
      position.key.transferId !== undefined ||
      position.key.placementNodeId === undefined ||
      !selectedLocations.has(position.key.placementNodeId)
    ) continue;
    const capacity = inventoryMeasurementAt(
      position.measurements,
      axis.axisId,
      axis.unit
    );
    if (capacity.amountMinor <= 0n) {
      continue;
    }
    /** A row bears candidate-priority debt only when a retained claim can make a legal positive draw. */
    let reservationCandidate = false;
    /** Resolve exact split restrictions once, only after a claim matches this physical row. */
    let issueRestrictions: ReservationPositionIssueRestrictions | undefined;
    let eligibleReservationCount = 0;
    /** Claims carrying a measured binding for this row. Only unfixed multi-package rows need this list. */
    let frozenWeightClaims: number[] | undefined;
    /** Whether an eligible prospective claim could draw the whole unfixed row. */
    let broadCanUseWholeRow = false;
    /** Diagnostic edges have already passed the same selector, expiry and legal-increment checks. */
    const eligibleClaims = preparedEligibility === undefined ? reservations : preparedEligibility.get(identity) ?? [];
    for (const reservation of eligibleClaims) {
      // Discovery and this group share the same immutable claim objects.
      const reservationIndex = indexByReservation.get(reservation)!;
      const allocations = allocationsByReservation[reservationIndex];
      if (allocations === undefined) continue;
      if (preparedEligibility !== undefined || (
        allocations.length === 0
          ? matchesPosition(reservation, position.key)
          : allocations.some(
              /** Exact claims can use only their retained allocation positions. */
              (allocation) =>
                inventoryStockPositionIdentity(allocation.position) ===
                  identity &&
                matchesPosition(reservation, position.key)
            )
      )) {
        issueRestrictions ??= createIndivisibleReservationIncrement(catalog, position, axis.axisId, capacity, true);
        // The single and component routes share exact two-sided split admission before attributing debt.
        // Retained measured bindings preserve their evidence; captured broad edges already passed this owner.
        if (allocations.length === 0 && preparedEligibility === undefined &&
            !reservationClaimCanUseStockIncrement(reservation.requested, capacity, issueRestrictions)) continue;
        reservationCandidate = true;
        eligibleReservationCount += 1;
        if (issueRestrictions.frozenWeightSplit === true) {
          if (allocations.length > 0) (frozenWeightClaims ??= []).push(reservationIndex);
          else broadCanUseWholeRow = true;
        }
      }
    }
    /** Noncandidate backing retains its nominal debt increment without imposing an unneeded physical split. */
    const { indivisibleIncrement, stockSplit } = issueRestrictions ?? createIndivisibleReservationIncrement(
      catalog, position, axis.axisId, capacity, false
    );
    // A selector match without a storable positive draw remains backing, never a prospective claim edge.
    burdenPositions.push({
      identity,
      position: position.key,
      capacity,
      reservationCandidate,
      eligibleReservationCount,
      ...(indivisibleIncrement === undefined ? {} : { indivisibleIncrement }),
      ...(!reservationCandidate || stockSplit === undefined ? {} : { stockSplit }),
      ...(frozenWeightClaims === undefined ? {} : broadCanUseWholeRow ? { frozenWeightClaims } : { frozenWeightOnly: true }),
    });
  }
  burdenPositions.sort(compareReservationDeficitBurdenPosition);
  // An empty resolved placement set has no candidate capacity or deficit to attribute.
  const burden = placementNodeIds.length === 0 ? undefined : applyInventoryRecordedDeficitBurden({
    projection,
    itemRevisionId: first.itemRevisionId,
    axisId: axis.axisId,
    unit: axis.unit,
    placementNodeIds,
    lines: burdenPositions.map(
      /** Attribute debt exactly when a measured binding can use part of the remaining weight. */
      (position) => ({
        position: position.position,
        capacity: position.capacity,
        ...(position.indivisibleIncrement === undefined ||
          position.frozenWeightOnly === true || position.frozenWeightClaims !== undefined
          ? {}
          : { allocationIncrement: position.indivisibleIncrement }),
      })
    ),
  });
  /** Keep the original axis only when deficit attribution replaced its balance. */
  const positions: ReservationPreparedFeasibilityPosition[] = [];
  /** Track whether the broad solver will need a whole-stock bound. */
  let hasWholeStock = false;
  for (const position of burdenPositions) {
    if (!position.reservationCandidate) continue;
    const capacity = burden?.capacityByPositionIdentity.get(position.identity);
    if (capacity === undefined) {
      throw new Error(
        `Reservation deficit burden lost position '${position.identity}'.`
      );
    }
    if (capacity.amountMinor <= 0n) {
      continue;
    }
    const burdened = capacity !== position.capacity;
    // Debt can leave weight for a frozen split while preventing a prospective draw of the intact row.
    const frozenWeightOnly = position.frozenWeightOnly === true || (burdened && position.frozenWeightClaims !== undefined);
    const increment = frozenWeightOnly ? undefined : position.indivisibleIncrement;
    // A fixed package increment can have more decimals than the materialized balance.
    decimals = Math.max(decimals, capacity.decimals, increment?.decimals ?? 0);
    hasWholeStock ||= increment !== undefined;
    positions.push({
      identity: position.identity,
      position: position.position,
      capacity,
      ...(frozenWeightOnly ? { frozenWeightOnly: true }
        : position.frozenWeightClaims === undefined ? {} : { frozenWeightClaims: position.frozenWeightClaims }),
      ...(burdened ? { beforeBurden: position.capacity } : {}),
      ...(increment === undefined ? {} : { indivisibleIncrement: increment }),
      ...(position.stockSplit === undefined
        ? {}
        : { stockSplit: position.stockSplit }),
    });
  }
  if (decimals > 0) {
    for (const [index, position] of positions.entries()) {
      if (position.indivisibleIncrement !== undefined) continue;
      /** Debt never changes the physical debit/remainder precision required by the real row. */
      const physical = position.beforeBurden ?? position.capacity;
      /** Share the same exact loose-stock grid with prospective component admission. */
      const looseSplit = reservationLooseStockSplit(physical, decimals);
      if (looseSplit === undefined) continue;
      positions[index] = {
        /** Retain capacity, exact bindings and any debt or frozen-measure evidence. */
        ...position,
        /** Add only the shared storage precision restriction. */
        ...looseSplit,
      };
      hasWholeStock = true;
    }
  }
  positions.sort(compareFeasibilityPosition);

  if (!hasBroadReservations) {
    return exactReservationGroupFeasibility({
      reservations,
      allocationsByReservation,
      positions,
      projection,
      atEpochMs,
      decimals,
      ...(sharedVisitAssignmentState === undefined ? {} : {
        /** Only precision-restricted exact rows charge states; ordinary exact sums remain direct. */
        visitAssignmentState: sharedVisitAssignmentState,
      }),
    });
  }

  /** A large mixed report may remain fully backed by legal loose stock without any whole-stock search. */
  const requiresLooseProof = hasWholeStock && (
    reservations.length > MAXIMUM_RESERVATION_FEASIBILITY_RESERVATIONS ||
    positions.length > MAXIMUM_RESERVATION_FEASIBILITY_POSITIONS
  );
  let totalRequested = 0n;
  /** Exact demand at the single scale shared by this component. */
  const requestedByReservation: bigint[] = [];
  /** Whole-stock searches keep dense rows; divisible flow retains only actual positive cells. */
  const edgeCapacityByReservation: bigint[][] = [];
  /** Exact allocations are keyed once, not rescanned for each capacity row. */
  const allocatedByPositionByReservation: (ReadonlyMap<string, bigint> | undefined)[] = [];
  /** Loose flow visits its actual edges instead of every possible claim/position pair. */
  const positivePositionsByReservation: number[][] | undefined = hasWholeStock && !requiresLooseProof ? undefined : [];
  /** Reuse scaled divisible capacities across eligible edges and the total capacity bound. */
  const divisibleCapacityByPosition: bigint[] = [];
  /** Upper limit on divisible stock each claim can draw through its own edges. */
  const divisibleCapacityByReservation: bigint[] = [];
  for (let reservationIndex = 0; reservationIndex < reservations.length; reservationIndex += 1) {
    const reservation = reservations[reservationIndex];
    const allocations = allocationsByReservation[reservationIndex];
    if (reservation === undefined || allocations === undefined) continue;
    const requested = quantityAtDecimals(reservation.requested, decimals);
    totalRequested += requested;
    requestedByReservation.push(requested);
    edgeCapacityByReservation.push(hasWholeStock && !requiresLooseProof ? new Array<bigint>(positions.length).fill(0n) : []);
    positivePositionsByReservation?.push([]);
    divisibleCapacityByReservation.push(0n);
    if (allocations.length === 0) {
      allocatedByPositionByReservation.push(undefined);
      continue;
    }
    const allocatedByPosition = new Map<string, bigint>();
    for (const allocation of allocations) {
      allocatedByPosition.set(inventoryStockPositionIdentity(allocation.position), quantityAtDecimals(allocation.quantity, decimals));
    }
    allocatedByPositionByReservation.push(allocatedByPosition);
  }
  let edgeCount = 0;
  for (let positionIndex = 0; positionIndex < positions.length; positionIndex += 1) {
    const candidate = positions[positionIndex];
    if (candidate === undefined) continue;
    // The proof uses only rows still divisible after debt and precision preparation.
    if (requiresLooseProof && candidate.indivisibleIncrement !== undefined) continue;
    /** Large diagnostic components reuse the indexed eligible owners of this exact physical row. */
    const eligibleClaims = capturedEligibility === undefined ? reservations : capturedEligibility.get(candidate.identity) ?? [];
    for (const reservation of eligibleClaims) {
      // Every captured claim belongs to this same immutable group.
      const reservationIndex = indexByReservation.get(reservation)!;
      const allocated = allocatedByPositionByReservation[reservationIndex];
      const requested = requestedByReservation[reservationIndex] ?? 0n;
      const eligible = capturedEligibility !== undefined ||
        matchesPosition(reservation, candidate.position);
      const edgeCapacity = !eligible ? 0n : allocated === undefined
        ? candidate.frozenWeightOnly === true ? 0n : requested
        : allocated.get(candidate.identity) ?? 0n;
      if (edgeCapacity <= 0n) continue;
      // Precision-restricted whole edges are counted only after their exact post-deficit ceiling below.
      // Loose capacity and retained measured bindings keep their existing edge accounting.
      if (candidate.indivisibleIncrement === undefined || candidate.stockSplit === undefined) {
        edgeCount += 1;
        assertReservationFeasibilityEdgeCount(edgeCount);
      }
      edgeCapacityByReservation[reservationIndex]![positionIndex] = edgeCapacity;
      positivePositionsByReservation?.[reservationIndex]!.push(positionIndex);
      if (hasWholeStock && !requiresLooseProof && candidate.indivisibleIncrement === undefined) {
        const capacity = divisibleCapacityByPosition[positionIndex] ??= quantityAtDecimals(candidate.capacity, decimals);
        divisibleCapacityByReservation[reservationIndex]! += edgeCapacity < capacity ? edgeCapacity : capacity;
      }
    }
  }
  if (!hasWholeStock || requiresLooseProof) {
    /** Reuse exact max-flow with only the captured legal loose-stock edges. */
    const fulfillableMinor = maximumContinuousReservationFlow({
      /** Loose capacities were prepared with the same debt and precision rules as whole-stock search. */
      positions,
      /** No whole-stock branch has consumed any original claim demand. */
      remainingDemand: requestedByReservation,
      /** Sparse positive capacity cells are indexed by their original claim and position slots. */
      edgeCapacityByReservation,
      /** All demand and capacity values share this exact scale. */
      decimals,
      ...(positivePositionsByReservation === undefined ? {} : {
        /** Visit only actual positive edges in the existing flow network. */
        positivePositionsByReservation,
      }),
    });
    // A partial loose proof cannot decide a mixed component that still needs whole-stock assignments.
    if (!hasWholeStock || fulfillableMinor === totalRequested) return {
      /** Preserve the common exact scale used by every demand and stock edge. */
      decimals,
      /** Include every admitted claim even when it currently has no eligible stock. */
      requestedMinor: totalRequested,
      /** Mixed components return only when loose stock proves all demand; loose-only groups retain exact shortage. */
      fulfillableMinor,
    };
  }
  if (hasWholeStock && reservations.length > MAXIMUM_RESERVATION_FEASIBILITY_RESERVATIONS) {
    throw new InventoryReservationFeasibilityLimitError(
      "Reservation feasibility group has too many claims; narrow or partition the scope."
    );
  }
  if (hasWholeStock && positions.length > MAXIMUM_RESERVATION_FEASIBILITY_POSITIONS) {
    throw new InventoryReservationFeasibilityLimitError(
      "Reservation feasibility group has too many stock rows; narrow or partition the scope."
    );
  }

  /** Merged package/serial capacities; ordinary package count does not create search nodes. */
  const indivisibleGroups: ReservationIndivisibleGroup[] = [];
  /** Whole picks on each claim use a multiple of its eligible stock increments. */
  const wholeIncrementByReservation = new Array<bigint>(requestedByReservation.length).fill(0n);
  for (
    let positionIndex = 0;
    positionIndex < positions.length;
    positionIndex += 1
  ) {
    const candidate = positions[positionIndex];
    if (candidate === undefined) continue;
    const capacityMinor = divisibleCapacityByPosition[positionIndex] ?? quantityAtDecimals(candidate.capacity, decimals);
    const increment = candidate.indivisibleIncrement;
    if (increment === undefined) continue;
    const incrementMinor = quantityAtDecimals(increment, decimals);
    let slotCount = capacityMinor / incrementMinor;
    if (capacityMinor % incrementMinor !== 0n) {
      throw new Error(
        "Indivisible reservation stock is not a whole number of legal issue increments."
      );
    }
    let rowCapacity = capacityMinor;
    if (candidate.stockSplit !== undefined) {
      slotCount = boundRestrictedStockAssignment(candidate.stockSplit, slotCount);
      if (slotCount === 0n) continue;
      rowCapacity = slotCount * incrementMinor;
    }
    let eligibleReservationCount = 0;
    let rowEligibleDemand = 0n;
    for (let reservationIndex = 0; reservationIndex < edgeCapacityByReservation.length; reservationIndex += 1) {
      const edgeCapacity = edgeCapacityByReservation[reservationIndex]?.[positionIndex] ?? 0n;
      if (edgeCapacity < incrementMinor) continue;
      const requested = requestedByReservation[reservationIndex] ?? 0n;
      const claimEdgeCeiling = edgeCapacity < requested ? edgeCapacity : requested;
      if (claimEdgeCeiling < incrementMinor) continue;
      let eligibleCount = claimEdgeCeiling / incrementMinor;
      if (candidate.stockSplit !== undefined) {
        const upper = eligibleCount < slotCount ? eligibleCount : slotCount;
        eligibleCount = greatestStorableReservationStockSplit(candidate.stockSplit, upper);
        const edges = edgeCapacityByReservation[reservationIndex];
        if (edges !== undefined) edges[positionIndex] = eligibleCount * incrementMinor;
        if (eligibleCount === 0n) continue;
        // Only a positive legal split spends the graph's unchanged edge budget.
        edgeCount += 1;
        assertReservationFeasibilityEdgeCount(edgeCount);
      }
      eligibleReservationCount += 1;
      rowEligibleDemand += eligibleCount * incrementMinor;
      const previous = wholeIncrementByReservation[reservationIndex] ?? 0n;
      if (previous !== 1n && previous !== incrementMinor) {
        wholeIncrementByReservation[reservationIndex] = quantityGreatestCommonDivisor(previous, incrementMinor);
      }
    }
    if (eligibleReservationCount === 0) continue;
    indivisibleGroups.push({
      positionIndex,
      capacityMinor: incrementMinor,
      count: slotCount,
      eligibleReservationCount,
      eligibleCapacityMinor: rowEligibleDemand < rowCapacity ? rowEligibleDemand : rowCapacity,
      ...(candidate.stockSplit === undefined ? {} : { stockSplit: candidate.stockSplit }),
      ...(candidate.frozenWeightClaims === undefined ? {} : { frozenWeightClaims: candidate.frozenWeightClaims }),
    });
    if (indivisibleGroups.length > MAXIMUM_RESERVATION_FEASIBILITY_POSITIONS) {
      throw new InventoryReservationFeasibilityLimitError(
        "Reservation feasibility has too many indivisible stock groups; narrow the selectors."
      );
    }
  }
  indivisibleGroups.sort(compareReservationIndivisibleGroup);
  /** The prepared graph retains deficit attribution and legal edge ceilings before partitioning. */
  const graph: ReservationFeasibilityGraph = {
    positions, indivisibleGroups, requestedByReservation, edgeCapacityByReservation,
    divisibleCapacityByPosition, divisibleCapacityByReservation, wholeIncrementByReservation,
    allocatedByReservation: allocationsByReservation.map(
      /** Exact bindings retain their own measured ceilings in the mixed bound. */
      (allocations) => allocations.length > 0
    ),
    decimals,
  };
  /** Every independent component spends from this same original assignment budget. */
  const visitAssignmentState = sharedVisitAssignmentState ?? reservationAssignmentStateVisitor();
  /** Loose-only graphs keep the ordinary single-flow route without component discovery. */
  const components = indivisibleGroups.length > 0 && requestedByReservation.length > 1
    ? independentReservationStockGraphs(graph) : [graph];
  let fulfillableMinor = 0n;
  for (const component of components) {
    fulfillableMinor += maximumReservationGraphFulfillment({ graph: component, visitAssignmentState });
  }
  return { decimals, requestedMinor: totalRequested, fulfillableMinor };
}

/** Prepared capacities and legal claim edges for one independent feasibility search. */
interface ReservationFeasibilityGraph {
  /** Positive physical rows after shared deficit attribution. */
  readonly positions: readonly ReservationFeasibilityPosition[];
  /** Whole-stock groups in the existing constrained-first search order. */
  readonly indivisibleGroups: readonly ReservationIndivisibleGroup[];
  /** Exact outstanding demand in local claim order. */
  readonly requestedByReservation: readonly bigint[];
  /** Legal claim-to-position capacities in local graph coordinates. */
  readonly edgeCapacityByReservation: bigint[][];
  /** Scaled loose capacities; whole-stock positions have no entry. */
  readonly divisibleCapacityByPosition: readonly bigint[];
  /** Eligible loose capacity available to each claim. */
  readonly divisibleCapacityByReservation: readonly bigint[];
  /** Common legal whole increment for each claim. */
  readonly wholeIncrementByReservation: readonly bigint[];
  /** Whether each claim has retained exact allocations. */
  readonly allocatedByReservation: readonly boolean[];
  /** Shared decimal scale retained across independent components. */
  readonly decimals: number;
}

/** One prepared component and the unchanged query-wide assignment budget. */
interface ReservationGraphFulfillmentInput {
  /** Deficit-adjusted physical capacities and eligible claim edges. */
  readonly graph: ReservationFeasibilityGraph;
  /** Charge every search branch to the original feasibility query. */
  readonly visitAssignmentState: () => void;
}

/** Apply the existing whole or mixed bound only to stock sharing actual claim edges. */
function maximumReservationGraphFulfillment({ graph, visitAssignmentState }: ReservationGraphFulfillmentInput): bigint {
  const {
    positions, indivisibleGroups, requestedByReservation, edgeCapacityByReservation,
    divisibleCapacityByPosition, divisibleCapacityByReservation, wholeIncrementByReservation,
    allocatedByReservation, decimals,
  } = graph;
  /** Demand and physical capacity are upper bounds independent of search choices. */
  let totalRequested = 0n;
  let totalCapacity = 0n;
  /** Loose stock can fill remainders below a whole-stock increment. */
  let divisibleCapacity = 0n;
  for (const requested of requestedByReservation) totalRequested += requested;
  for (const [index, position] of positions.entries()) {
    const capacity = position.indivisibleIncrement === undefined
      ? divisibleCapacityByPosition[index] ?? quantityAtDecimals(position.capacity, decimals)
      : quantityAtDecimals(position.capacity, decimals);
    totalCapacity += capacity;
    if (position.indivisibleIncrement === undefined) divisibleCapacity += capacity;
  }
  /** Whole-row capacity is also capped by exact legal demand on its own edges. */
  let sharedIndivisibleCapacityBound = 0n;
  /** Stock and increments determine the existing whole-stock slack bound. */
  let eligibleIndivisibleCapacity = 0n;
  let smallestEligiblePack = 0n;
  let stockIncrement = 0n;
  /** A measured binding adds an alternative to the whole-row choice only in this component. */
  let hasCompetingFrozenWeights = false;
  for (const group of indivisibleGroups) {
    sharedIndivisibleCapacityBound += group.eligibleCapacityMinor;
    eligibleIndivisibleCapacity += group.count * group.capacityMinor;
    if (smallestEligiblePack === 0n || group.capacityMinor < smallestEligiblePack) {
      smallestEligiblePack = group.capacityMinor;
    }
    if (stockIncrement !== 1n) stockIncrement = quantityGreatestCommonDivisor(stockIncrement, group.capacityMinor);
    hasCompetingFrozenWeights ||= group.frozenWeightClaims !== undefined;
  }
  /** No assignment can exceed either total demand or available stock. */
  let fulfillableBound = totalRequested < totalCapacity ? totalRequested : totalCapacity;
  // Whole-only bounds round each row to its stock increment, which would omit a frozen-weight alternative.
  if (indivisibleGroups.length > 0 && !hasCompetingFrozenWeights) {
    // Only a claim's eligible loose stock can cover its remainder below the
    // next whole pick. Shared loose capacity still caps all claims together.
    let totalWholeDemand = 0n;
    let scopedDemandBound = 0n;
    for (let index = 0; index < requestedByReservation.length; index += 1) {
      const increment = wholeIncrementByReservation[index] ?? 0n;
      const requested = requestedByReservation[index] ?? 0n;
      const wholeDemand = increment === 0n ? 0n : requested - requested % increment;
      const scopedDemand = wholeDemand + (divisibleCapacityByReservation[index] ?? 0n);
      totalWholeDemand += wholeDemand;
      scopedDemandBound += scopedDemand < requested ? scopedDemand : requested;
    }
    const sharedDemandBound = totalWholeDemand + divisibleCapacity;
    const sharedRowBound = sharedIndivisibleCapacityBound + divisibleCapacity;
    if (scopedDemandBound < fulfillableBound) fulfillableBound = scopedDemandBound;
    if (sharedDemandBound < fulfillableBound) fulfillableBound = sharedDemandBound;
    if (sharedRowBound < fulfillableBound) fulfillableBound = sharedRowBound;
    if (fulfillableBound > 0n) {
      const flowBound = maximumBoundedReservationFulfillmentFlow({
        positions, requestedByReservation, edgeCapacityByReservation, wholeIncrementByReservation,
        decimals, target: fulfillableBound,
      });
      if (flowBound < fulfillableBound) fulfillableBound = flowBound;
    }
    // Whole picks cannot exceed the existing bound; loose stock may add to that whole maximum.
    const wholeAndLooseBound = wholeStockFulfillmentBound({
      indivisibleGroups,
      eligibleIndivisibleCapacity,
      demandBound: fulfillableBound,
      stockIncrement,
      smallestEligiblePack,
    }) + divisibleCapacity;
    if (wholeAndLooseBound < fulfillableBound) fulfillableBound = wholeAndLooseBound;
  } else if (hasCompetingFrozenWeights && fulfillableBound > 0n) {
    let prospectiveDemand = 0n;
    let prospectiveWholeDemand = 0n;
    // Loose capacity beyond every allocated edge must share prospective demand with whole draws.
    let prospectiveLooseCapacity = divisibleCapacity;
    for (const [index, allocated] of allocatedByReservation.entries()) {
      if (allocated) {
        prospectiveLooseCapacity -= divisibleCapacityByReservation[index] ?? 0n;
        continue;
      }
      const demand = requestedByReservation[index] ?? 0n;
      const increment = wholeIncrementByReservation[index] ?? 0n;
      prospectiveDemand += demand;
      // The gain above frozen ceilings can spend only legal whole-row increments.
      prospectiveWholeDemand += increment === 0n ? 0n : demand - demand % increment;
    }
    if (prospectiveLooseCapacity < 0n) prospectiveLooseCapacity = 0n;
    const sharedDemand = prospectiveDemand > prospectiveLooseCapacity
      ? prospectiveDemand - prospectiveLooseCapacity : 0n;
    const wholeGainBudget = prospectiveWholeDemand < sharedDemand ? prospectiveWholeDemand : sharedDemand;
    const mixedBound = mixedWeightFulfillmentBound(
      indivisibleGroups, edgeCapacityByReservation, totalCapacity, wholeGainBudget
    );
    if (mixedBound < fulfillableBound) fulfillableBound = mixedBound;
    // The flow can relax the two choices while keeping both behind one physical row capacity.
    fulfillableBound = maximumBoundedReservationFulfillmentFlow({
      positions, requestedByReservation, edgeCapacityByReservation, wholeIncrementByReservation,
      decimals, target: fulfillableBound,
    });
  }
  return maximumReservationAssignmentWithIndivisibleGroups({
    graph, divisibleCapacity, fulfillableUpperBound: fulfillableBound, visitAssignmentState,
  });
}

/** Bound the extra fulfillment possible when whole draws replace frozen weights. */
function mixedWeightFulfillmentBound(
  groups: readonly ReservationIndivisibleGroup[],
  edges: readonly (readonly bigint[])[],
  totalCapacity: bigint,
  wholeGainBudget: bigint
): bigint {
  /** Count every other row in full, but only the frozen ceilings on each competing row. */
  let capacityWithoutWholeDraws = totalCapacity;
  /** Best extra fulfillment per unit of whole draw, kept as an exact fraction. */
  let bestGain = 0n;
  let bestWholeWeight = 1n;
  for (const group of groups) {
    if (group.frozenWeightClaims === undefined) continue;
    const weight = group.capacityMinor * group.count;
    let frozenWeight = 0n;
    for (const claimIndex of group.frozenWeightClaims) {
      frozenWeight += edges[claimIndex]?.[group.positionIndex] ?? 0n;
    }
    if (frozenWeight >= weight) continue;
    const gain = weight - frozenWeight;
    capacityWithoutWholeDraws -= gain;
    if (gain * bestWholeWeight > bestGain * weight) {
      bestGain = gain;
      bestWholeWeight = weight;
    }
  }
  // A frozen claim taking the whole row offers no gain over its own ceiling.
  // The caller bounds that whole-row budget by legal increments and demand shared with loose stock.
  return capacityWithoutWholeDraws + wholeGainBudget * bestGain / bestWholeWeight;
}

/** Original graph coordinates collected before independent searches are materialized. */
interface ReservationStockComponent {
  /** Claim indexes that share positive legal stock edges. */
  readonly reservationIndices: number[];
  /** Original position indexes belonging to those claims. */
  readonly positionIndices: number[];
  /** Whole groups retained in their existing search order. */
  readonly groups: ReservationIndivisibleGroup[];
}

/** Reuse claim connectivity to separate searches after physical deficit attribution. */
function independentReservationStockGraphs(graph: ReservationFeasibilityGraph): readonly ReservationFeasibilityGraph[] {
  const { positions, requestedByReservation, edgeCapacityByReservation, divisibleCapacityByPosition, indivisibleGroups } = graph;
  /** Path-compressed roots connect claims that can draw from the same stock position. */
  const parents = new Map<number, number>();
  /** Return the current component representative of a claim. */
  function root(claim: number): number {
    const parent = parents.get(claim);
    if (parent === undefined) return claim;
    const representative = root(parent);
    parents.set(claim, representative);
    return representative;
  }
  /** Resolve each usable position's component after every eligible edge is connected. */
  const firstClaimByPosition = new Map<number, number>();
  /** Whole, loose and sub-increment frozen bindings all share their row's capacity. */
  function connect(position: number, minimum: bigint, frozenClaims?: readonly number[]): void {
    const frozen = frozenClaims === undefined ? undefined : new Set(frozenClaims);
    let first: number | undefined;
    for (const [claim, edges] of edgeCapacityByReservation.entries()) {
      const capacity = edges[position] ?? 0n;
      if (capacity <= 0n || (capacity < minimum && frozen?.has(claim) !== true)) continue;
      if (first === undefined) {
        first = claim;
        firstClaimByPosition.set(position, claim);
      } else {
        const parent = root(first);
        const other = root(claim);
        if (other !== parent) parents.set(other, parent);
      }
    }
  }
  for (const [position, capacity] of divisibleCapacityByPosition.entries()) {
    if (capacity > 0n) connect(position, 1n);
  }
  for (const group of indivisibleGroups) connect(group.positionIndex, group.capacityMinor, group.frozenWeightClaims);
  /** Collect independent graph coordinates without revisiting projection or reservation state. */
  const components = new Map<number, ReservationStockComponent>();
  for (const [index] of requestedByReservation.entries()) {
    const representative = root(index);
    const component = components.get(representative);
    if (component === undefined) {
      components.set(representative, { reservationIndices: [index], positionIndices: [], groups: [] });
    } else {
      component.reservationIndices.push(index);
    }
  }
  if (components.size === 1 && firstClaimByPosition.size === positions.length) return [graph];
  for (const [index] of positions.entries()) {
    const claim = firstClaimByPosition.get(index);
    if (claim !== undefined) components.get(root(claim))?.positionIndices.push(index);
  }
  for (const group of indivisibleGroups) {
    const claim = firstClaimByPosition.get(group.positionIndex);
    if (claim !== undefined) components.get(root(claim))?.groups.push(group);
  }
  /** Only disconnected searches need compact local claim and position coordinates. */
  const result: ReservationFeasibilityGraph[] = [];
  for (const component of components.values()) {
    // A claim without an eligible row contributes its full demand to shortage without search.
    if (component.positionIndices.length === 0) continue;
    /** Compact coordinates preserve every frozen binding and whole-group reference. */
    const localClaim = new Map(component.reservationIndices.map(
      /** Translate an original claim index to its component coordinate. */
      (original, local) => [original, local]
    ));
    const localPosition = new Map(component.positionIndices.map(
      /** Translate an original stock position to its component coordinate. */
      (original, local) => [original, local]
    ));
    /** Preserve the measured binding order while replacing original claim indexes. */
    function remapFrozenClaims(claims: readonly number[]): readonly number[] {
      const mapped: number[] = [];
      for (const claim of claims) {
        const local = localClaim.get(claim);
        if (local !== undefined) mapped.push(local);
      }
      return mapped;
    }
    const localPositions = component.positionIndices.map(
      /** Every retained position was selected from the prepared graph above. */
      (index) => {
        const position = positions[index];
        if (position === undefined) throw new Error("Reservation component lost a prepared stock position.");
        return position.frozenWeightClaims === undefined ? position
          : { ...position, frozenWeightClaims: remapFrozenClaims(position.frozenWeightClaims) };
      }
    );
    const localGroups = component.groups.map(
      /** Groups and their frozen alternatives use the same local stock and claim coordinates. */
      (group) => {
        const positionIndex = localPosition.get(group.positionIndex);
        if (positionIndex === undefined) throw new Error("Reservation component lost a whole-stock position.");
        return { ...group, positionIndex, ...(group.frozenWeightClaims === undefined ? {}
          : { frozenWeightClaims: remapFrozenClaims(group.frozenWeightClaims) }) };
      }
    );
    result.push({
      positions: localPositions,
      indivisibleGroups: localGroups,
      requestedByReservation: component.reservationIndices.map(
        /** Retain this component's exact claim demand. */
        (index) => requestedByReservation[index] ?? 0n
      ),
      edgeCapacityByReservation: component.reservationIndices.map(
        /** Each original edge remains exact while unrelated components are omitted. */
        (claim) => component.positionIndices.map(
          /** Preserve the prepared legal capacity on this local claim/stock edge. */
          (position) => edgeCapacityByReservation[claim]?.[position] ?? 0n
        )
      ),
      divisibleCapacityByPosition: component.positionIndices.map(
        /** Retain each local stock row's prepared loose capacity. */
        (index) => divisibleCapacityByPosition[index] ?? 0n
      ),
      divisibleCapacityByReservation: component.reservationIndices.map(
        /** Retain the loose capacity reachable by each local claim. */
        (index) => graph.divisibleCapacityByReservation[index] ?? 0n
      ),
      wholeIncrementByReservation: component.reservationIndices.map(
        /** Retain the common whole-stock increment for each local claim. */
        (index) => graph.wholeIncrementByReservation[index] ?? 0n
      ),
      allocatedByReservation: component.reservationIndices.map(
        /** Preserve which local claims already carry exact allocations. */
        (index) => graph.allocatedByReservation[index] ?? false
      ),
      decimals: graph.decimals,
    });
  }
  return result;
}

/** Apply whole-stock slack to a ceiling after rounding down to the available stock increment. */
function wholeStockFulfillmentBound({
  indivisibleGroups, eligibleIndivisibleCapacity, demandBound, stockIncrement, smallestEligiblePack,
}: Omit<MinimumReachableIndivisibleSlackInput, "minimumUnused"> & {
  /** Highest plausible assigned amount before checking unused stock. */
  readonly demandBound: bigint;
}): bigint {
  const bound = stockIncrement > 1n ? demandBound - demandBound % stockIncrement : demandBound;
  const minimumUnused = eligibleIndivisibleCapacity - bound;
  if (minimumUnused <= 0n) return bound;
  return eligibleIndivisibleCapacity - minimumReachableIndivisibleSlack({
    indivisibleGroups, eligibleIndivisibleCapacity, minimumUnused, stockIncrement, smallestEligiblePack,
  });
}

/** Maximum increment units checked for exact indivisible slack reachability before keeping coarse bounds. */
const MAXIMUM_INDIVISIBLE_SLACK_DP_UNITS = 8_192n;

/** Inputs for tightening the whole-pack bound when the required unused gap is unreachable. */
interface MinimumReachableIndivisibleSlackInput {
  /** Eligible whole-pack and serial groups available on this reservation axis. */
  readonly indivisibleGroups: readonly ReservationIndivisibleGroup[];
  /** Total stock capacity across eligible indivisible groups. */
  readonly eligibleIndivisibleCapacity: bigint;
  /** Minimum capacity that any bound-achieving whole assignment must leave unused. */
  readonly minimumUnused: bigint;
  /** Greatest common divisor of eligible indivisible increments. */
  readonly stockIncrement: bigint;
  /** Smallest single indivisible pack size among eligible groups. */
  readonly smallestEligiblePack: bigint;
}

/** Return the smallest slack >= minimumUnused formable from eligible whole packs, or a safe lower bound. */
function minimumReachableIndivisibleSlack({
  indivisibleGroups,
  eligibleIndivisibleCapacity,
  minimumUnused,
  stockIncrement,
  smallestEligiblePack,
}: MinimumReachableIndivisibleSlackInput): bigint {
  if (minimumUnused <= 0n || stockIncrement <= 0n) return minimumUnused;
  // One smallest pack is the optimum when the gap does not exceed its increment.
  if (minimumUnused <= smallestEligiblePack) return smallestEligiblePack;
  const minimumUnits = (minimumUnused + stockIncrement - 1n) / stockIncrement;
  if (minimumUnits > MAXIMUM_INDIVISIBLE_SLACK_DP_UNITS) return minimumUnused;
  const minimumUnitsNumber = Number(minimumUnits);
  /** Best reachable unused unit count >= minimumUnits found so far. */
  let bestUnits = eligibleIndivisibleCapacity / stockIncrement;
  /** Aggregate bounded pack counts by increment multiple below minimumUnits. */
  const countsBySmallWeight = new Map<number, number>();
  for (const group of indivisibleGroups) {
    if (group.count <= 0n) continue;
    const weight = group.capacityMinor / stockIncrement;
    // An exact multiple needs no combinations or allocation-specific eligibility assumptions.
    if (minimumUnits % weight === 0n && group.count >= minimumUnits / weight) {
      return minimumUnits * stockIncrement;
    }
    if (weight >= minimumUnits) {
      if (weight < bestUnits) bestUnits = weight;
      continue;
    }
    const weightNumber = Number(weight);
    const prior = countsBySmallWeight.get(weightNumber) ?? 0;
    const add = group.count > minimumUnits ? minimumUnitsNumber : Number(group.count);
    const combined = prior + add;
    countsBySmallWeight.set(
      weightNumber,
      combined > minimumUnitsNumber ? minimumUnitsNumber : combined
    );
  }
  if (countsBySmallWeight.size === 0) return bestUnits * stockIncrement;
  /** Sums carried from previous weights need none of the current weight. */
  const reachable = new Uint8Array(minimumUnitsNumber);
  reachable[0] = 1;
  /** Packs of only the current weight; both lookup indexes stay inside the current pass. */
  const used = new Int32Array(minimumUnitsNumber);
  for (const [weightNumber, availableCount] of countsBySmallWeight) {
    used.fill(0);
    for (let sum = 0; sum < minimumUnitsNumber; sum += 1) {
      if (reachable[sum] === 1) {
        used[sum] = 0;
      } else if (
        sum >= weightNumber &&
        reachable[sum - weightNumber] === 1 &&
        used[sum - weightNumber]! < availableCount
      ) {
        reachable[sum] = 1;
        used[sum] = used[sum - weightNumber]! + 1;
      }
      if (reachable[sum] === 1 && used[sum]! < availableCount) {
        const nextSum = BigInt(sum + weightNumber);
        if (nextSum === minimumUnits) return nextSum * stockIncrement;
        if (nextSum >= minimumUnits && nextSum < bestUnits) bestUnits = nextSum;
      }
    }
  }
  return bestUnits * stockIncrement;
}

/** Inputs for the sparse exact-allocation feasibility fast path. */
interface ExactReservationGroupFeasibilityInput {
  /** Exact claims competing on one revision/axis. */
  readonly reservations: readonly InventoryReservation[];
  /** Allocation lists frozen once by reservation index. */
  readonly allocationsByReservation: readonly (readonly InventoryReservationAllocation[])[];
  /** Positive eligible positions retained by at least one exact claim. */
  readonly positions: readonly ReservationFeasibilityPosition[];
  /** Current published projection used for expiry/selector checks. */
  readonly projection: InventoryReservationStockContext;
  /** Authority time for eligibility. */
  readonly atEpochMs: number;
  /** Shared exact decimal scale. */
  readonly decimals: number;
  /** Reuse the original group counter only if a precision-constrained row needs assignment search. */
  readonly visitAssignmentState?: () => void;
}

/**
 * Solve an exact-only claim group without materializing a dense claim × position graph.
 * Each claim freezes its position ceilings. Ordinary positions use additive
 * capacity, and only precision-constrained positions need a bounded distribution.
 */
function exactReservationGroupFeasibility({
  reservations,
  allocationsByReservation,
  positions,
  projection,
  atEpochMs,
  decimals,
  visitAssignmentState,
}: ExactReservationGroupFeasibilityInput): ReservationGroupFeasibility {
  const matchesPosition = reservationEligibilityAt(projection, atEpochMs);
  const stockByIdentity = new Map<string, {
    /** Available shared-scale quantity after deficit burden. */
    readonly capacity: bigint;
    /** Shared-scale size of one current whole pick, when the position is indivisible. */
    readonly increment: bigint | undefined;
    /** Exact split restriction before any deficit burden. */
    readonly stockSplit: ReservationStockSplit | undefined;
  }>();
  for (const position of positions) {
    stockByIdentity.set(position.identity, {
      capacity: quantityAtDecimals(position.capacity, decimals),
      increment: position.indivisibleIncrement === undefined
        ? undefined
        : quantityAtDecimals(position.indivisibleIncrement, decimals),
      stockSplit: position.stockSplit,
    });
  }
  /** Sum only legal portions of the frozen claims competing for each row. */
  const allocatedByPositionIdentity = new Map<string, bigint>();
  /** Exact claim ceilings are independent across restricted stock rows. */
  const restrictedCountsByPosition = new Map<string, bigint[]>();
  let totalRequested = 0n;
  for (
    let reservationIndex = 0;
    reservationIndex < reservations.length;
    reservationIndex += 1
  ) {
    const reservation = reservations[reservationIndex];
    const allocations = allocationsByReservation[reservationIndex];
    if (reservation === undefined || allocations === undefined) continue;
    const requested = quantityAtDecimals(reservation.requested, decimals);
    totalRequested += requested;
    let allocationTotal = 0n;
    for (const allocation of allocations) {
      const allocationMinor = quantityAtDecimals(allocation.quantity, decimals);
      allocationTotal += allocationMinor;
      const identity = inventoryStockPositionIdentity(allocation.position);
      const stock = stockByIdentity.get(identity);
      if (
        stock === undefined ||
        !matchesPosition(reservation, allocation.position)
      ) {
        continue;
      }
      if (stock.stockSplit !== undefined && stock.increment !== undefined) {
        const available = allocationMinor < stock.capacity ? allocationMinor : stock.capacity;
        const count = greatestStorableReservationStockSplit(stock.stockSplit, available / stock.increment);
        if (count > 0n) {
          let counts = restrictedCountsByPosition.get(identity);
          if (counts === undefined) restrictedCountsByPosition.set(identity, counts = []);
          counts.push(count);
        }
        continue;
      }
      // Round each claim before summing so two partial claims cannot share a whole unit.
      const legalAllocation = stock.increment === undefined
        ? allocationMinor
        : allocationMinor - allocationMinor % stock.increment;
      allocatedByPositionIdentity.set(
        identity,
        (allocatedByPositionIdentity.get(identity) ?? 0n) + legalAllocation
      );
    }
    if (allocationTotal !== requested) {
      throw new Error(
        `Exact reservation '${reservation.reservationId}' allocations no longer equal its requested quantity.`
      );
    }
  }

  let fulfillable = 0n;
  /** Share the original group budget across constrained rows, creating a local counter only when needed. */
  let visitRestrictedAssignment = visitAssignmentState;
  for (const [identity, { capacity, increment, stockSplit }] of stockByIdentity) {
    const counts = restrictedCountsByPosition.get(identity);
    if (counts !== undefined && increment !== undefined && stockSplit !== undefined) {
      const availableCount = capacity / increment;
      let requestedCount = 0n;
      for (const count of counts) requestedCount += count;
      if (requestedCount <= availableCount) {
        // Each claim can take its maximum and the row has room for all of them.
        fulfillable += requestedCount * increment;
      } else {
        visitRestrictedAssignment ??= reservationAssignmentStateVisitor();
        fulfillable += maximumExactRestrictedStockCount({
          split: stockSplit, availableCount, counts, visitAssignmentState: visitRestrictedAssignment,
        }) * increment;
      }
      continue;
    }
    const allocated = allocatedByPositionIdentity.get(identity) ?? 0n;
    fulfillable += allocated < capacity ? allocated : capacity;
  }
  return {
    decimals,
    requestedMinor: totalRequested,
    fulfillableMinor:
      fulfillable < totalRequested ? fulfillable : totalRequested,
  };
}

/** The competing exact claims and shared search limit for one precision-constrained row. */
interface MaximumExactRestrictedStockCountInput {
  /** Exact movement and balance restriction for this physical row. */
  readonly split: ReservationStockSplit;
  /** Number of stock increments available after any deficit burden. */
  readonly availableCount: bigint;
  /** Largest legal take for each exact claim. */
  readonly counts: readonly bigint[];
  /** Shared state-budget charge for the whole feasibility query. */
  readonly visitAssignmentState: () => void;
}

/** Find the maximum non-overlapping distribution proved by the existing whole-stock search. */
function maximumExactRestrictedStockCount({
  split, availableCount, counts, visitAssignmentState,
}: MaximumExactRestrictedStockCountInput): bigint {
  const countCeiling = boundRestrictedStockAssignment(split, availableCount);
  let best = 0n;
  for (const assignment of assignIndivisibleGroupCounts(
    { capacityMinor: 1n, count: countCeiling, stockSplit: split },
    counts,
    0n,
    /** Give the search its best known result for pruning. */
    () => best,
    visitAssignmentState,
  )) {
    let assigned = 0n;
    for (const count of assignment) assigned += count;
    if (assigned > best) best = assigned;
    if (best === countCeiling) break;
  }
  return best;
}

/** Freeze one reservation to the exact item revision that defines its requested axis. */
function freezeReservationEligibleItemRevisions(
  catalog: InventoryCatalogLookup,
  itemRevisionId: string,
  rawSelector: InventoryStockSelector
): InventoryStockSelector {
  const item = catalog.itemRevision(itemRevisionId);
  const selector = normalizeInventoryStockSelector(rawSelector);
  if (selector.itemId !== item.itemId) {
    throw new Error(
      "Reservation selector item differs from frozen item revision."
    );
  }
  for (const eligibleRevisionId of selector.itemRevisionIds ?? [
    itemRevisionId,
  ]) {
    const eligible = catalog.itemRevision(eligibleRevisionId);
    if (eligible.itemId !== item.itemId) {
      throw new Error(
        "Reservation selector item revision belongs to a different item."
      );
    }
    // The catalogue has no immutable cross-revision interchangeability declaration, so fail closed.
    if (eligible.revisionId !== itemRevisionId) {
      throw new Error(
        "Reservation selector cannot span item revisions without a declared compatibility relation."
      );
    }
  }
  return normalizeInventoryStockSelector({
    ...selector,
    itemRevisionIds: [itemRevisionId],
  });
}

/** Resolve direct-placement pools whose positive stock can back this competing claim group. */
function reservationFeasibilityPlacementNodeIds(
  projection: InventoryReservationStockContext,
  reservations: readonly InventoryReservation[],
  allocationsByReservation: readonly (readonly InventoryReservationAllocation[])[],
  revisionId: string
): readonly string[] {
  const placementNodeIds = new Set<string>();
  let includeEveryPlacementNode = false;
  for (
    let reservationIndex = 0;
    reservationIndex < reservations.length;
    reservationIndex += 1
  ) {
    const reservation = reservations[reservationIndex];
    const allocations = allocationsByReservation[reservationIndex];
    if (reservation === undefined || allocations === undefined) continue;
    if (allocations.length > 0) {
      for (const allocation of allocations) {
        if (allocation.position.placementNodeId !== undefined) {
          placementNodeIds.add(allocation.position.placementNodeId);
        }
      }
      continue;
    }
    const exactPlacementNodeIds = reservation.selector.placementNodeIds;
    const subtreeRootNodeIds = reservation.selector.withinPlacementNodeIds;
    if (
      exactPlacementNodeIds === undefined &&
      subtreeRootNodeIds === undefined
    ) {
      includeEveryPlacementNode = true;
      continue;
    }
    // Resolve only relevant direct deficit pools; large empty subtrees do not
    // contribute capacity and must not trigger a descendant graph walk.
    for (const placementNodeId of projection.deficitPlacementNodeIds(reservation.selector, revisionId)) {
      placementNodeIds.add(placementNodeId);
    }
  }
  if (includeEveryPlacementNode) {
    for (const positionIdentity of inventorySparseRecordValue(
      projection.positionIdsByItemRevisionId,
      revisionId
    ) ?? []) {
      const position = projection.positions[positionIdentity];
      if (position === undefined) {
        throw new Error(
          `Reservation item-revision index references missing position ${positionIdentity}.`
        );
      }
      if (position.key.placementNodeId !== undefined) {
        placementNodeIds.add(position.key.placementNodeId);
      }
    }
  }
  const ordered = [...placementNodeIds];
  ordered.sort();
  return ordered;
}

/** Nominal stock increment and conditions that further restrict splits. */
interface ReservationPositionIssueRestrictions extends Pick<ReservationFeasibilityPosition, "indivisibleIncrement" | "stockSplit"> {
  /** A multi-package row can have a frozen claim on less than its current unfixed weight. */
  readonly frozenWeightSplit?: true;
}

/** Keep a prospective capacity edge only when the row can supply a positive exact draw within the request. */
function reservationClaimCanUseStockIncrement(
  requested: Quantity,
  physicalCapacity: Quantity,
  restrictions: ReservationPositionIssueRestrictions,
): boolean {
  /** Loose stock may also require an exact split grid at the claim's requested scale. */
  const { indivisibleIncrement, stockSplit } = restrictions.indivisibleIncrement === undefined
    ? reservationLooseStockSplit(physicalCapacity, requested.decimals) ?? restrictions
    : restrictions;
  if (indivisibleIncrement === undefined) return true;
  if (compareQuantity(requested, indivisibleIncrement) < 0) return false;
  if (stockSplit === undefined) return true;
  /** Shared decimal scale preserves the exact whole-package count without floating-point division. */
  const decimals = Math.max(requested.decimals, indivisibleIncrement.decimals);
  /** A claim may use no more whole increments than its requested reservation-axis quantity. */
  const requestedCount = quantityAtDecimals(requested, decimals) / quantityAtDecimals(indivisibleIncrement, decimals);
  return greatestStorableReservationStockSplit(stockSplit, requestedCount) > 0n;
}

/** Reuse the solver's exact loose-stock debit/remainder grid at a finer requested scale. */
function reservationLooseStockSplit(
  physical: Quantity | InventoryWorkingQuantity,
  decimals: number,
): ReservationPositionIssueRestrictions | undefined {
  if (physical.decimals >= decimals) return undefined;
  // An aligned integer within the safe digit range remains exactly divisible.
  if (Number.isSafeInteger(Number(physical.amountMinor) * 10 ** (decimals - physical.decimals))) return undefined;
  // At a finer scale both sides must cancel extra digits to fit, so both stay on this exact grid.
  return {
    /** One unit of the common decimal grid is the nominal prospective draw. */
    indivisibleIncrement: {
      /** Express a single grid unit without rounding. */
      amountMinor: 1,
      /** Preserve the finer scale required by the claim or complete feasibility group. */
      decimals,
      /** Keep the original physical measurement unit. */
      unit: physical.unit,
    },
    /** Require both the removed quantity and retained balance to fit stored exact digits. */
    stockSplit: {
      /** Complete unburdened physical balance expressed on the same grid. */
      stockCount: quantityAtDecimals(physical, decimals),
      /** This loose quantity has one stored digit constraint per grid unit. */
      limitedAxisDigits: [1n],
    },
  };
}

/** Determine nominal indivisibility and any additional package issue count restrictions. */
function createIndivisibleReservationIncrement(
  catalog: InventoryCatalogLookup,
  stock: InventoryStockPosition,
  axisId: string,
  capacity: Quantity,
  reservationCandidate: boolean
): ReservationPositionIssueRestrictions {
  const position = stock.key;
  if (position.serialId !== undefined) {
    return { indivisibleIncrement: capacity };
  }
  const packagingRevisionId = position.packagingRevisionId;
  if (packagingRevisionId === undefined) return {};
  const packaging = catalog.packagingRevision(packagingRevisionId);
  const fixed = inventoryMeasurementAt(packaging.fixedContents, axisId, capacity.unit);
  if (fixed.amountMinor === 0) {
    // An unfixed independent measure is only known for the intact row in a prospective pick.
    const frozenWeightSplit = reservationCandidate &&
      compareQuantity(stock.measurements.primary.quantity, packaging.fixedContents.primary.quantity) > 0;
    return { indivisibleIncrement: capacity, ...(frozenWeightSplit ? { frozenWeightSplit: true } : {}) };
  }
  const stockSplit = reservationCandidate ? inventoryReservationPackageSplit(stock, packaging.fixedContents) : undefined;
  return {
    indivisibleIncrement: fixed,
    ...(stockSplit === undefined ? {} : { stockSplit }),
  };
}

/** Bound the whole stock still available after earlier groups have been assigned. */
interface ReservationWholeStockBound {
  /** Total shared-scale quantity in the remaining whole groups. */
  readonly capacityMinor: bigint;
  /** Greatest common divisor of those groups' shared-scale increments. */
  readonly incrementMinor: bigint;
}

/** Bound how much of the remaining claims this branch could still fill. */
function remainingReservationAssignmentCeiling(
  remainingDemand: readonly bigint[],
  wholeStock: ReservationWholeStockBound | undefined,
  divisibleCapacity: bigint
): bigint {
  const increment = wholeStock?.incrementMinor ?? 0n;
  let totalDemand = 0n;
  let wholeDemand = 0n;
  // A claim's whole assignment is a multiple of the remaining increments' GCD.
  for (const demand of remainingDemand) {
    totalDemand += demand;
    if (increment > 1n) wholeDemand += demand - demand % increment;
  }
  if (increment === 1n) wholeDemand = totalDemand;
  const wholeCapacity = wholeStock?.capacityMinor ?? 0n;
  const boundedWhole = wholeDemand < wholeCapacity ? wholeDemand : wholeCapacity;
  const remainingCapacity = boundedWhole + divisibleCapacity;
  return totalDemand < remainingCapacity ? totalDemand : remainingCapacity;
}

/** Stock and claim capacities after assigning one prefix of the stock groups. */
interface ReservationAssignmentBranch {
  /** First unassigned stock group. */
  readonly groupIndex: number;
  /** Exact unfilled demand by claim. */
  readonly remainingDemand: readonly bigint[];
  /** Original legal capacity between each claim and each stock position; child branches never modify it because each group owns one distinct position column and the leaf flow skips indivisible columns. */
  readonly edgeCapacityByReservation: readonly (readonly bigint[])[];
  /** Exact quantity assigned by the prefix. */
  readonly assignedMinor: bigint;
}

/** Count every visit against the shared work limit for a feasibility query. */
function reservationAssignmentStateVisitor(): () => void {
  let exploredStates = 0;
  /** Charge one explored branch before allowing the search to continue. */
  function visitAssignmentState(): void {
    exploredStates += 1;
    if (exploredStates > MAXIMUM_RESERVATION_FEASIBILITY_STATES) {
      throw new InventoryReservationFeasibilityLimitError(
        "Reservation indivisible assignment exceeded its safe search bound; narrow the selectors."
      );
    }
  }
  return visitAssignmentState;
}

/** Existing assignment search with component-local bounds and a shared query budget. */
interface ReservationAssignmentInput extends ReservationGraphFulfillmentInput {
  /** Loose capacity available at the terminal continuous flow. */
  readonly divisibleCapacity: bigint;
  /** Proven ceiling for this independent component's complete fulfillment. */
  readonly fulfillableUpperBound: bigint;
}

/** Assign whole packages and serials exactly, pruning branches that cannot improve the witness. */
function maximumReservationAssignmentWithIndivisibleGroups({
  graph, divisibleCapacity, fulfillableUpperBound, visitAssignmentState,
}: ReservationAssignmentInput): bigint {
  const { positions, indivisibleGroups: groups, requestedByReservation, edgeCapacityByReservation, decimals } = graph;
  /** Precompute stock and increments for each suffix of the existing search order. */
  const wholeStockByGroup: ReservationWholeStockBound[] = [];
  let suffixCapacity = 0n;
  let suffixIncrement = 0n;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index];
    if (group === undefined) continue;
    suffixCapacity += group.count * group.capacityMinor;
    if (group.frozenWeightClaims !== undefined) {
      // The alternative is a measured split. Allow all quantities in the suffix bound.
      suffixIncrement = 1n;
    } else if (suffixIncrement !== 1n) {
      suffixIncrement = quantityGreatestCommonDivisor(suffixIncrement, group.capacityMinor);
    }
    wholeStockByGroup[index] = { capacityMinor: suffixCapacity, incrementMinor: suffixIncrement };
  }
  /** Last group that can serve each claim; divisible edges remain available at the leaf flow. */
  const lastGroupByReservation: number[] = [];
  for (let claimIndex = 0; claimIndex < requestedByReservation.length; claimIndex += 1) {
    let lastGroup = -1;
    const edges = edgeCapacityByReservation[claimIndex];
    for (let positionIndex = 0; positionIndex < positions.length; positionIndex += 1) {
      if (positions[positionIndex]?.indivisibleIncrement === undefined && (edges?.[positionIndex] ?? 0n) > 0n) {
        lastGroup = groups.length;
        break;
      }
    }
    if (lastGroup < 0) {
      for (let groupIndex = groups.length - 1; groupIndex >= 0; groupIndex -= 1) {
        if ((edges?.[groups[groupIndex]!.positionIndex] ?? 0n) > 0n) {
          lastGroup = groupIndex;
          break;
        }
      }
    }
    lastGroupByReservation.push(lastGroup);
  }
  let best = 0n;
  /** Equivalent suffix choices retain the greatest fulfillment already earned by their prefix. */
  const seen = new Map<string, bigint>();
  /** Yield one branch at a time in the original large-assignment-first order. */
  function* assignGroup({
    groupIndex, remainingDemand, edgeCapacityByReservation: edgeMatrix, assignedMinor,
  }: ReservationAssignmentBranch): Generator<ReservationAssignmentBranch> {
    if (best === fulfillableUpperBound) return;
    // Count even pruned visits so enumerating distributions remains bounded.
    visitAssignmentState();
    const branchCeiling = groupIndex === 0
      ? fulfillableUpperBound
      : assignedMinor + remainingReservationAssignmentCeiling(
          remainingDemand, wholeStockByGroup[groupIndex], divisibleCapacity
        );
    if (best >= branchCeiling) return;
    // Earlier-only claims cannot alter any suffix choice; retain every claim with a remaining edge.
    const futureDemand: string[] = [];
    for (let claimIndex = 0; claimIndex < remainingDemand.length; claimIndex += 1) {
      if (lastGroupByReservation[claimIndex]! >= groupIndex) futureDemand.push(String(remainingDemand[claimIndex]));
    }
    const stateIdentity = inventoryIntentFingerprint([groupIndex, futureDemand]);
    const previousPrefix = seen.get(stateIdentity);
    if (previousPrefix !== undefined && previousPrefix >= assignedMinor) return;
    seen.set(stateIdentity, assignedMinor);
    if (groupIndex === groups.length) {
      const continuous = maximumContinuousReservationFlow({
        /** Whole-stock choices leave the same accepted physical rows available to the leaf. */
        positions,
        /** Only demand not yet satisfied by whole picks reaches the continuous flow. */
        remainingDemand,
        /** Preserve the original bounded matrix with all branch-specific exact ceilings. */
        edgeCapacityByReservation: edgeMatrix,
        /** Reuse the common scale of the full assignment problem. */
        decimals,
      });
      const fulfillable = assignedMinor + continuous;
      if (fulfillable > best) best = fulfillable;
      return;
    }
    const group = groups[groupIndex];
    if (group === undefined) return;
    const laterCapacity = (wholeStockByGroup[groupIndex + 1]?.capacityMinor ?? 0n) + divisibleCapacity;
    if (group.frozenWeightClaims !== undefined) {
      const nextDemand = [...remainingDemand];
      let rowRemaining = group.capacityMinor;
      for (const index of group.frozenWeightClaims) {
        const demand = nextDemand[index] ?? 0n;
        const edge = edgeMatrix[index]?.[group.positionIndex] ?? 0n;
        const wanted = demand < edge ? demand : edge;
        const credited = wanted < rowRemaining ? wanted : rowRemaining;
        nextDemand[index] = demand - credited;
        rowRemaining -= credited;
      }
      // Each frozen edge has its own ceiling. With no whole draw, leaving its capacity idle cannot improve another row.
      const assignedWithFrozen = assignedMinor + group.capacityMinor - rowRemaining;
      if (assignedWithFrozen + laterCapacity > best) {
        yield {
          groupIndex: groupIndex + 1,
          remainingDemand: nextDemand,
          edgeCapacityByReservation: edgeMatrix,
          assignedMinor: assignedWithFrozen,
        };
        if (best >= branchCeiling) return;
      }
    }
    const maxPiecesByReservation = remainingDemand.map(
      /** A claim cannot exceed its remaining demand or its edge capacity. */
      (demand, reservationIndex) => {
        const edgeCapacity = edgeMatrix[reservationIndex]?.[group.positionIndex] ?? 0n;
        const limit = demand < edgeCapacity ? demand : edgeCapacity;
        return limit / group.capacityMinor;
      }
    );
    for (const assignedCounts of assignIndivisibleGroupCounts(
      group,
      maxPiecesByReservation,
      assignedMinor + laterCapacity,
      /** Read the best total found so far so deeper group recursion can prune against it. */
      () => best,
      visitAssignmentState
    )) {
      if (best === fulfillableUpperBound) return;
      const nextDemand = [...remainingDemand];
      let groupAssignedMinor = 0n;
      for (
        let reservationIndex = 0;
        reservationIndex < assignedCounts.length;
        reservationIndex += 1
      ) {
        const assignedCount = assignedCounts[reservationIndex] ?? 0n;
        if (assignedCount === 0n) continue;
        const assignedForReservation = assignedCount * group.capacityMinor;
        const demand = nextDemand[reservationIndex];
        const edgeCapacity = edgeMatrix[reservationIndex]?.[group.positionIndex];
        if (demand === undefined || edgeCapacity === undefined) {
          throw new Error(
            "Reservation grouped assignment lost one claim/position capacity."
          );
        }
        nextDemand[reservationIndex] = demand - assignedForReservation;
        groupAssignedMinor += assignedForReservation;
      }
      // The frozen branch already represents leaving this row unassigned to every whole-row claim.
      if (group.frozenWeightClaims !== undefined && groupAssignedMinor === 0n) return;
      if (assignedMinor + groupAssignedMinor + laterCapacity <= best) return;
      yield {
        groupIndex: groupIndex + 1,
        remainingDemand: nextDemand,
        edgeCapacityByReservation: edgeMatrix,
        assignedMinor: assignedMinor + groupAssignedMinor,
      };
      if (best >= branchCeiling || best === fulfillableUpperBound) return;
    }
  }
  /** Suspend each group distribution while its child runs without nesting the runtime stack. */
  const branches = [assignGroup({
    groupIndex: 0, remainingDemand: requestedByReservation,
    edgeCapacityByReservation, assignedMinor: 0n,
  })];
  for (let branch = branches.at(-1); branch !== undefined; branch = branches.at(-1)) {
    const next = branch.next();
    if (next.done) branches.pop();
    else branches.push(assignGroup(next.value));
  }
  return best;
}

/** Enumerate the real integer distributions for one merged package/serial stock group. */
function assignIndivisibleGroupCounts(
  group: Pick<ReservationIndivisibleGroup, "capacityMinor" | "count" | "stockSplit">,
  maxPiecesByReservation: readonly bigint[],
  basePlusLater: bigint,
  currentBest: () => bigint,
  visitAssignmentState: () => void
): Generator<readonly bigint[]> {
  const assignedCounts = maxPiecesByReservation.map(
    /** Start every claim at zero pieces from this one stock group. */
    () => 0n
  );
  /** Suffix sums of remaining claims' maximum pieces so monotonic pruning runs in O(1). */
  const maxFuturePieces = new Array<bigint>(maxPiecesByReservation.length).fill(0n);
  let suffix = 0n;
  for (let reservationIndex = maxPiecesByReservation.length - 1; reservationIndex >= 0; reservationIndex -= 1) {
    maxFuturePieces[reservationIndex] = suffix;
    suffix += maxPiecesByReservation[reservationIndex] ?? 0n;
  }
  /** Yield distributions over this group's bounded set of claims without recursing into other groups. */
  function* assignReservation(
    reservationIndex: number,
    remainingPieces: bigint,
    assignedPiecesSoFar: bigint
  ): Generator<readonly bigint[]> {
    if (reservationIndex === maxPiecesByReservation.length) {
      yield assignedCounts;
      return;
    }
    const maxForReservation = maxPiecesByReservation[reservationIndex] ?? 0n;
    const suffixMax = maxFuturePieces[reservationIndex] ?? 0n;
    let assignedPieces = remainingPieces < maxForReservation ? remainingPieces : maxForReservation;
    while (assignedPieces >= 0n) {
      if (group.stockSplit !== undefined && assignedPieces > 0n) {
        visitAssignmentState();
        // Test against the original row so every claim can issue independently. If a
        // later remainder still needs a divisor, each earlier debit had to preserve it.
        assignedPieces = greatestStorableReservationStockSplit(group.stockSplit, assignedPieces);
      }
      const future = remainingPieces - assignedPieces;
      const maxRemaining = assignedPieces + (future < suffixMax ? future : suffixMax);
      if (basePlusLater + (assignedPiecesSoFar + maxRemaining) * group.capacityMinor <= currentBest()) {
        break;
      }
      assignedCounts[reservationIndex] = assignedPieces;
      yield* assignReservation(
        reservationIndex + 1,
        future,
        assignedPiecesSoFar + assignedPieces
      );
      if (assignedPieces === 0n) break;
      assignedPieces -= 1n;
    }
    assignedCounts[reservationIndex] = 0n;
  }
  return assignReservation(0, group.count, 0n);
}

/** Inputs for relaxing the whole-package feasibility graph into a flow ceiling. */
interface MaximumBoundedReservationFulfillmentFlowInput {
  /** Eligible stock positions in matrix column order. */
  readonly positions: readonly ReservationFeasibilityPosition[];
  /** Total requested stock by reservation. */
  readonly requestedByReservation: readonly bigint[];
  /** Claim-to-position upper limits in matrix order. */
  readonly edgeCapacityByReservation: readonly (readonly bigint[])[];
  /** Smallest shared whole increment for each reservation. */
  readonly wholeIncrementByReservation: readonly bigint[];
  /** Shared decimal scale for claim and stock amounts. */
  readonly decimals: number;
  /** Highest fulfillment still worth proving with the relaxation. */
  readonly target: bigint;
}

/** Tight admissible fulfillment ceiling across all claims, whole increments, and capacities together. */
function maximumBoundedReservationFulfillmentFlow({
  positions, requestedByReservation, edgeCapacityByReservation, wholeIncrementByReservation, decimals, target,
}: MaximumBoundedReservationFulfillmentFlowInput): bigint {
  const source = 0;
  const reservationCount = requestedByReservation.length;
  const firstReservationNode = 1;
  const firstWholeNode = firstReservationNode + reservationCount;
  const firstPositionNode = firstWholeNode + reservationCount;
  const sink = firstPositionNode + positions.length;
  const network = new BigIntFlowNetwork();
  /** Total capacity of legal whole-stock edges for each claim. */
  const wholeCapacityByReservation = new Array<bigint>(reservationCount).fill(0n);
  /** Claim demand rounded down to its common whole-stock increment. */
  const wholeDemandByReservation = new Array<bigint>(reservationCount).fill(0n);
  for (let reservationIndex = 0; reservationIndex < reservationCount; reservationIndex += 1) {
    const requested = requestedByReservation[reservationIndex] ?? 0n;
    const increment = wholeIncrementByReservation[reservationIndex] ?? 0n;
    wholeDemandByReservation[reservationIndex] =
      increment === 0n ? 0n : requested - (requested % increment);
    network.addEdge(source, firstReservationNode + reservationIndex, requested);
  }
  for (let positionIndex = 0; positionIndex < positions.length; positionIndex += 1) {
    const candidate = positions[positionIndex];
    if (candidate === undefined) continue;
    const capacityMinor = quantityAtDecimals(candidate.capacity, decimals);
    const increment = candidate.indivisibleIncrement;
    const incrementMinor =
      increment === undefined ? undefined : quantityAtDecimals(increment, decimals);
    for (let reservationIndex = 0; reservationIndex < reservationCount; reservationIndex += 1) {
      const edgeCapacity = edgeCapacityByReservation[reservationIndex]?.[positionIndex] ?? 0n;
      if (edgeCapacity <= 0n) continue;
      const requested = requestedByReservation[reservationIndex] ?? 0n;
      const capped = edgeCapacity < requested ? edgeCapacity : requested;
      if (incrementMinor === undefined || candidate.frozenWeightClaims?.includes(reservationIndex) === true) {
        network.addEdge(
          firstReservationNode + reservationIndex,
          firstPositionNode + positionIndex,
          capped
        );
        continue;
      }
      const wholeEdge = capped - (capped % incrementMinor);
      if (wholeEdge <= 0n) continue;
      wholeCapacityByReservation[reservationIndex] =
        (wholeCapacityByReservation[reservationIndex] ?? 0n) + wholeEdge;
      network.addEdge(
        firstWholeNode + reservationIndex,
        firstPositionNode + positionIndex,
        wholeEdge
      );
    }
    network.addEdge(firstPositionNode + positionIndex, sink, capacityMinor);
  }
  for (let reservationIndex = 0; reservationIndex < reservationCount; reservationIndex += 1) {
    const wholeDemand = wholeDemandByReservation[reservationIndex] ?? 0n;
    const wholeAvailable = wholeCapacityByReservation[reservationIndex] ?? 0n;
    const wholeCap = wholeDemand < wholeAvailable ? wholeDemand : wholeAvailable;
    if (wholeCap > 0n) {
      network.addEdge(
        firstReservationNode + reservationIndex,
        firstWholeNode + reservationIndex,
        wholeCap
      );
    }
  }
  return network.maximumFlow(source, sink, target);
}

/** Exact loose-stock capacities and claim edges at one common decimal scale. */
interface ContinuousReservationFlowInput {
  /** Physical positions retaining their original divisible or whole-stock classification. */
  readonly positions: readonly ReservationFeasibilityPosition[];
  /** Demand remaining after any already selected whole-stock assignments. */
  readonly remainingDemand: readonly bigint[];
  /** Exact ceilings on each eligible claim-to-position edge. */
  readonly edgeCapacityByReservation: readonly (readonly bigint[])[];
  /** Shared scale used by the edge capacities and remaining demand. */
  readonly decimals: number;
  /** Divisible diagnostics enumerate actual positive edges; bounded whole-stock leaves retain their matrix. */
  readonly positivePositionsByReservation?: readonly (readonly number[])[];
}

/** Run ordinary exact max-flow only across stock rows legal to divide on the reservation axis. */
function maximumContinuousReservationFlow({
  positions, remainingDemand, edgeCapacityByReservation, decimals, positivePositionsByReservation,
}: ContinuousReservationFlowInput): bigint {
  const source = 0;
  const firstReservationNode = 1;
  const firstPositionNode = firstReservationNode + remainingDemand.length;
  const sink = firstPositionNode + positions.length;
  const network = new BigIntFlowNetwork();
  let target = 0n;
  for (
    let reservationIndex = 0;
    reservationIndex < remainingDemand.length;
    reservationIndex += 1
  ) {
    const demand = remainingDemand[reservationIndex] ?? 0n;
    target += demand;
    network.addEdge(source, firstReservationNode + reservationIndex, demand);
    /** Sparse positive membership is already complete for this claim at the accepted cut. */
    const positivePositions = positivePositionsByReservation?.[reservationIndex];
    const candidateCount = positivePositions?.length ?? positions.length;
    for (let index = 0; index < candidateCount; index += 1) {
      const positionIndex = positivePositions?.[index] ?? index;
      const position = positions[positionIndex];
      if (position === undefined || position.indivisibleIncrement !== undefined)
        continue;
      const edgeCapacity =
        edgeCapacityByReservation[reservationIndex]?.[positionIndex] ?? 0n;
      if (edgeCapacity > 0n) {
        network.addEdge(
          firstReservationNode + reservationIndex,
          firstPositionNode + positionIndex,
          edgeCapacity
        );
      }
    }
  }
  for (
    let positionIndex = 0;
    positionIndex < positions.length;
    positionIndex += 1
  ) {
    const position = positions[positionIndex];
    if (position === undefined || position.indivisibleIncrement !== undefined)
      continue;
    network.addEdge(
      firstPositionNode + positionIndex,
      sink,
      quantityAtDecimals(position.capacity, decimals)
    );
  }
  return network.maximumFlow(source, sink, target);
}

/** Put constrained groups first, then larger pieces, so exact searches finish sooner. */
function compareReservationIndivisibleGroup(
  left: ReservationIndivisibleGroup,
  right: ReservationIndivisibleGroup
): number {
  if (left.eligibleReservationCount !== right.eligibleReservationCount) {
    return left.eligibleReservationCount - right.eligibleReservationCount;
  }
  if (left.capacityMinor > right.capacityMinor) return -1;
  if (left.capacityMinor < right.capacityMinor) return 1;
  return left.positionIndex - right.positionIndex;
}

/** Small exact-capacity residual network used to prove all claims can coexist. */
class BigIntFlowNetwork {
  /** Directed residual capacities keyed by from/to node. */
  private readonly residual = new Map<string, bigint>();
  /** Unique bidirectional neighbors preserve insertion order for breadth-first augmenting-path search. */
  private readonly adjacency = new Map<number, Set<number>>();

  /** Add one directed capacity and its zero-capacity reverse edge. */
  addEdge(from: number, to: number, capacity: bigint): void {
    if (capacity < 0n)
      throw new Error("Flow edge capacity must not be negative.");
    this.setResidual(from, to, this.readResidual(from, to) + capacity);
    if (!this.residual.has(flowEdgeIdentity(to, from)))
      this.setResidual(to, from, 0n);
    this.addNeighbor(from, to);
    this.addNeighbor(to, from);
  }

  /** Return maximum source/sink flow, stopping early once the target demand is met. */
  maximumFlow(source: number, sink: number, target: bigint): bigint {
    let total = 0n;
    while (total < target) {
      const parents = this.findAugmentingPath(source, sink);
      if (parents === undefined) break;
      let pathCapacity = target - total;
      let current = sink;
      while (current !== source) {
        const parent = parents.get(current);
        if (parent === undefined)
          throw new Error("Flow path lost one parent node.");
        const residual = this.readResidual(parent, current);
        if (residual < pathCapacity) pathCapacity = residual;
        current = parent;
      }
      current = sink;
      while (current !== source) {
        const parent = parents.get(current);
        if (parent === undefined)
          throw new Error("Flow path lost one parent node.");
        this.setResidual(
          parent,
          current,
          this.readResidual(parent, current) - pathCapacity
        );
        this.setResidual(
          current,
          parent,
          this.readResidual(current, parent) + pathCapacity
        );
        current = parent;
      }
      total += pathCapacity;
    }
    return total;
  }

  /** Find one positive-residual path using deterministic breadth-first traversal. */
  private findAugmentingPath(
    source: number,
    sink: number
  ): ReadonlyMap<number, number> | undefined {
    const parents = new Map<number, number>();
    parents.set(source, source);
    const queue = [source];
    let queueIndex = 0;
    while (queueIndex < queue.length) {
      const current = queue[queueIndex];
      queueIndex += 1;
      if (current === undefined) continue;
      for (const next of this.adjacency.get(current) ?? []) {
        if (parents.has(next) || this.readResidual(current, next) <= 0n)
          continue;
        parents.set(next, current);
        if (next === sink) return parents;
        queue.push(next);
      }
    }
    return undefined;
  }

  /** Add one neighbor once while preserving deterministic insertion order. */
  private addNeighbor(node: number, neighbor: number): void {
    let neighbors = this.adjacency.get(node);
    if (neighbors === undefined) this.adjacency.set(node, neighbors = new Set());
    neighbors.add(neighbor);
  }

  /** Read one directed residual capacity, defaulting missing edges to zero. */
  private readResidual(from: number, to: number): bigint {
    return this.residual.get(flowEdgeIdentity(from, to)) ?? 0n;
  }

  /** Write one directed residual capacity. */
  private setResidual(from: number, to: number, value: bigint): void {
    this.residual.set(flowEdgeIdentity(from, to), value);
  }
}

/** Stable map key for one directed flow edge. */
function flowEdgeIdentity(from: number, to: number): string {
  return `${from}:${to}`;
}

/** Convert one exact quantity into a bigint at a shared decimal scale. */
function quantityAtDecimals(value: InventoryWorkingQuantity, decimals: number): bigint {
  if (decimals < value.decimals) {
    throw new Error("Reservation flow scale cannot discard exact digits.");
  }
  return workingQuantityAtDecimals(value, decimals);
}

/** Stable normalized creation fingerprint including selector, quantity, provenance, and metadata. */
function newReservationFingerprint(
  reservation: NewInventoryReservation
): string {
  return inventoryIntentFingerprint([
    reservation.reservationId,
    reservation.operationId,
    reservation.itemRevisionId,
    inventoryStockSelectorIdentity(reservation.selector),
    quantityFingerprint(reservation.requested),
    reservation.createdAtEpochMs,
    reservation.expiresAtEpochMs ?? null,
    reservation.allowExpiredStock ?? false,
    reservation.sourceReference ?? null,
    reservation.actorId ?? null,
    inventoryMetadataFingerprint(reservation.metadata),
  ]);
}

/** Return an exact operation replay or throw when the same operation id changed intent. */
function findReservationOperationReplay(
  book: InventoryReservationBook,
  operationId: string,
  kind: InventoryReservationOperationKind,
  reservationId: string,
  fingerprint: string
): InventoryReservationBookResult | undefined {
  const earlier = inventorySparseRecordValue(book.operations, operationId);
  if (earlier === undefined) return undefined;
  if (
    earlier.kind !== kind ||
    earlier.reservationId !== reservationId ||
    earlier.intentFingerprint !== fingerprint
  ) {
    throw new Error("Reservation operationId was retried with changed intent.");
  }
  if (inventorySparseRecordValue(book.reservations, reservationId) === undefined) {
    throw new Error("Reservation operation references a missing reservation.");
  }
  return { book, reservation: earlier.reservationAfter, replayed: true };
}

/** Add one immutable lifecycle operation, rejecting accidental operation-id replacement. */
function addReservationOperation(
  book: InventoryReservationBook,
  reservation: InventoryReservation,
  operation: NewInventoryReservationOperation,
  lifecycleSequence?: number,
): InventoryReservationBook {
  if (inventorySparseRecordValue(book.operations, operation.operationId) !== undefined) {
    throw new Error(
      `Reservation operation '${operation.operationId}' already exists.`
    );
  }
  if (lifecycleSequence === undefined) {
    lifecycleSequence = 1;
    for (const earlier of Object.values(book.operations)) lifecycleSequence = Math.max(lifecycleSequence, earlier.lifecycleSequence + 1);
  }
  const retainedOperation: InventoryReservationOperation = {
    ...operation,
    lifecycleSequence,
    reservationAfter: reservation,
  };
  const operations = cloneInventorySparseRecord(book.operations);
  setInventorySparseRecordValue(operations, operation.operationId, retainedOperation);
  return { reservations: book.reservations, operations };
}

/** Replace one current reservation row and append its immutable lifecycle operation together. */
function replaceReservationWithOperation(
  book: InventoryReservationBook,
  reservation: InventoryReservation,
  operation: NewInventoryReservationOperation,
  lifecycleSequence?: number,
): InventoryReservationBook {
  const reservations = cloneInventorySparseRecord(book.reservations);
  setInventorySparseRecordValue(reservations, reservation.reservationId, reservation);
  return addReservationOperation(
    { reservations, operations: book.operations },
    reservation,
    operation,
    lifecycleSequence,
  );
}

/** Load one reservation and require it still counts as active at this exact time. */
function requireActiveReservation(
  book: InventoryReservationBook,
  reservationId: string,
  atEpochMs: number
): InventoryReservation {
  const reservation = requireReservation(book, reservationId);
  assertReservationActive(reservation, atEpochMs);
  return reservation;
}

/** Load one retained reservation independently of its current lifecycle status. */
function requireReservation(book: InventoryReservationBook, reservationId: string): InventoryReservation {
  const reservation = inventorySparseRecordValue(book.reservations, reservationId);
  if (reservation === undefined)
    throw new Error("Unknown inventory reservation.");
  return reservation;
}

/** Validate the current lifecycle only for a new allocation or status change. */
function assertReservationActive(reservation: InventoryReservation, atEpochMs: number): void {
  if (reservation.status !== InventoryReservationStatus.Active) {
    throw new Error("Inventory reservation is no longer active.");
  }
  assertReservationLifecycleTime(reservation, atEpochMs);
  if (!inventoryReservationIsActiveAt(reservation, atEpochMs)) {
    throw new Error("Inventory reservation is no longer active.");
  }
}

/** Stable exact quantity fingerprint. */
function quantityFingerprint(value: Quantity): string {
  return inventoryIntentFingerprint([
    value.amountMinor,
    value.decimals,
    value.unit,
  ]);
}

/** Stable allocation-line fingerprint. */
function allocationFingerprint(
  allocation: InventoryReservationAllocation
): string {
  return inventoryIntentFingerprint([
    inventoryStockPositionIdentity(allocation.position),
    quantityFingerprint(allocation.quantity),
  ]);
}

/** Sort reservation allocations by exact position identity. */
function compareReservationAllocation(
  left: InventoryReservationAllocation,
  right: InventoryReservationAllocation
): number {
  return compareInventoryIdentityText(inventoryStockPositionIdentity(left.position), inventoryStockPositionIdentity(right.position));
}

/** Sort reservations by stable claim identity. */
function compareReservationIdentity(
  left: InventoryReservation,
  right: InventoryReservation
): number {
  return compareInventoryIdentityText(left.reservationId, right.reservationId);
}

/** Burden non-claimable stock first, then less-flexible reservation positions. */
function compareReservationDeficitBurdenPosition(
  left: ReservationDeficitBurdenPosition,
  right: ReservationDeficitBurdenPosition
): number {
  if (left.reservationCandidate !== right.reservationCandidate) {
    return left.reservationCandidate ? 1 : -1;
  }
  if (left.eligibleReservationCount !== right.eligibleReservationCount) {
    return left.eligibleReservationCount - right.eligibleReservationCount;
  }
  return compareInventoryIdentityText(left.identity, right.identity);
}

/** Sort feasibility positions by exact position identity. */
function compareFeasibilityPosition(
  left: ReservationFeasibilityPosition,
  right: ReservationFeasibilityPosition
): number {
  return compareInventoryIdentityText(left.identity, right.identity);
}

/** Sort feasibility groups by stable item/axis/unit identity. */
function compareReservationFeasibilityGroup(
  left: InventoryWorkingReservationFeasibilityGroup,
  right: InventoryWorkingReservationFeasibilityGroup
): number {
  return compareInventoryIdentityText([left.itemId, left.axisId, left.requested.unit]
    .join("|"), [right.itemId, right.axisId, right.requested.unit].join("|"));
}
