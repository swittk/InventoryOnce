import { inventoryRecordedDeficitPoolSelector } from "./deficits.js";
import { inventoryStockPositionIdentity, type InventoryStockPosition, type InventoryStockPositionKey } from "./model.js";
import { inventoryReservationIsActiveAt, InventoryReservationStatus, type InventoryReservation, type InventoryReservationAllocation, type InventoryReservationBook, type InventoryReservationOperation } from "./reservations.js";
import { InventoryReservationQuerySelection, type InventorySegmentedReservationQueryResult, type InventoryReservationPositionQuery, type QueryInventorySegmentedReservationsInput } from "./reservation-storage.js";
import { inventoryScopedReservationEvidence, type InventoryScopedReservationEvidence } from "./stock-scope.js";
import { inventoryPostingKeysIntersect, inventoryStockPositionMatchesSelector, normalizeInventoryStockSelector, InventoryOptionalIdentityConstraintKind, type InventoryOptionalIdentityConstraint } from "./selectors.js";

/** Alternative physical posting keys for one conjunctive reservation index condition. */
export interface InventoryReservationIndexKeyGroup {
  /** Any one of these posting keys satisfies this condition. */
  readonly keys: readonly string[];
}

/** Active alternatives and reusable candidate metadata at one fixed occurrence cut. */
interface InventoryReservationPreparedKeyGroup extends InventoryReservationIndexKeyGroup {
  /** Match long shared groups by probing the smaller retained interval key set. */
  readonly membership: ReadonlySet<string>;
  /** Sum of retained posting sizes bounds the active candidate count without another key walk. */
  readonly retainedCount: number;
  /** Query-local identity of the exact ordered active keys keeps intersection encoding independent of path depth. */
  readonly identity: number;
  /** Known active intervals across the completed prefix and the current partially counted posting. */
  activeCount: number;
  /** Exact active count contributed only by postings before the current count cursor. */
  completedActiveCount: number;
  /** First alternative whose active posting count has not been fully consumed. */
  nextCountKey: number;
}

/** One candidate branch; every group must match before the semantic selector check. */
export interface InventoryReservationIndexClause {
  /** Conjunctive groups of alternative posting keys. */
  readonly groups: readonly InventoryReservationIndexKeyGroup[];
  /** Exact originating position and ancestry for this branch; absent for revision-wide queries. */
  readonly positionQuery?: InventoryReservationPositionQuery;
}

/** Exact immutable item dimensions used to complete wildcard and absent-value posting groups. */
export type InventoryReservationQualifiedDimensionsForRevision = (itemRevisionId: string) => readonly string[];

/** Build core-owned physical posting keys for one retained active lifecycle row. */
export function inventoryReservationIndexKeys(reservation: InventoryReservation, qualifiedDimensionIds: readonly string[]): readonly string[] {
  if (reservation.status !== InventoryReservationStatus.Active) return [];
  // An item can have unbacked claims on retired revisions with no remaining positions.
  const keys = [reservationIndexKey("active"), reservationIndexKey("item", reservation.selector.itemId),
    reservationIndexKey("revision", reservation.itemRevisionId)];
  if (reservation.allocations.length > 0) {
    for (const allocation of reservation.allocations) {
      keys.push(reservationIndexKey("exact", inventoryStockPositionIdentity(allocation.position)));
      if (allocation.position.placementNodeId !== undefined) keys.push(reservationIndexKey("exact-pool", reservation.itemRevisionId, allocation.position.placementNodeId));
    }
    return keys;
  }
  const selector = normalizeInventoryStockSelector(reservation.selector);
  const revisionId = reservation.itemRevisionId;
  keys.push(reservationIndexKey("broad-revision", revisionId));
  const constraints: readonly (readonly [string, InventoryOptionalIdentityConstraint | undefined])[] = [
    ["placement", selector.placement], ["whereabouts", selector.whereabouts], ["lot", selector.lot],
    ["serial", selector.serial], ["packaging", selector.packagingRevision], ["status", selector.status],
    ["owner", selector.owner], ["custodian", selector.custodian], ["authority", selector.dispositionAuthority],
  ];
  for (const [dimension, constraint] of constraints) {
    if (constraint === undefined) keys.push(reservationIndexKey("broad", revisionId, dimension, "any"));
    else if (constraint.kind === InventoryOptionalIdentityConstraintKind.Allowed) {
      for (const value of constraint.valueIds ?? []) keys.push(reservationIndexKey("broad", revisionId, dimension, "value", value));
    } else keys.push(reservationIndexKey("broad", revisionId, dimension, constraint.kind));
  }
  /** Every declared dimension needs an explicit wildcard when this selector leaves it unconstrained. */
  const qualified = new Map((selector.qualifiedDimensions ?? []).map(
    /** Resolve the selector's normalized constraint once for each declared dimension. */
    (constraint) => [constraint.dimensionId, constraint],
  ));
  for (const dimensionId of qualifiedDimensionIds) {
    const constraint = qualified.get(dimensionId);
    if (constraint === undefined) keys.push(reservationIndexKey("broad", revisionId, "qualified", dimensionId, "any"));
    else if ((constraint.kind ?? InventoryOptionalIdentityConstraintKind.Allowed) === InventoryOptionalIdentityConstraintKind.Allowed) {
      for (const value of constraint.valueIds ?? []) keys.push(reservationIndexKey("broad", revisionId, "qualified", dimensionId, "value", value));
    } else keys.push(reservationIndexKey("broad", revisionId, "qualified", dimensionId, constraint.kind ?? InventoryOptionalIdentityConstraintKind.Allowed));
  }
  if (selector.withinPlacementNodeIds === undefined) keys.push(reservationIndexKey("broad", revisionId, "within", "any"));
  else for (const root of selector.withinPlacementNodeIds) keys.push(reservationIndexKey("broad", revisionId, "within", "value", root));
  if (selector.whereaboutsStates === undefined) keys.push(reservationIndexKey("broad", revisionId, "whereabouts-state", "any"));
  else for (const state of selector.whereaboutsStates) keys.push(reservationIndexKey("broad", revisionId, "whereabouts-state", "value", state));
  return keys;
}

/** Describe indexed candidate intersections; adapters still use the shared exact semantic matcher. */
export function inventoryReservationIndexClauses(input: QueryInventorySegmentedReservationsInput, qualifiedDimensionIdsForRevision: InventoryReservationQualifiedDimensionsForRevision): readonly InventoryReservationIndexClause[] {
  return buildInventoryReservationIndexClauses(input, qualifiedDimensionIdsForRevision);
}

/** Shared clause inputs are valid only within one immutable stock and catalogue capture. */
interface InventoryReservationIndexClauseCapture {
  /** Resolve each retained revision's complete qualified-dimension universe once. */
  readonly dimensionsByRevision: Map<string, readonly string[]>;
  /** Reuse ordered subtree alternatives only for the same retained revision and captured ancestry. */
  readonly subtreeGroupsByRevision: Map<string, Map<readonly string[], InventoryReservationIndexKeyGroup>>;
}

/** Reuse clause preparation across a streamed calculation bound to one accepted stock capture. */
export function createInventoryReservationIndexClauseBuilder(
  qualifiedDimensionIdsForRevision: InventoryReservationQualifiedDimensionsForRevision,
): (input: QueryInventorySegmentedReservationsInput) => readonly InventoryReservationIndexClause[] {
  /** One caller-owned calculation retains these immutable revision/path preparations. */
  const capture: InventoryReservationIndexClauseCapture = {
    /** Definitions stay fixed throughout the accepted calculation. */
    dimensionsByRevision: new Map(),
    /** Different stock captures receive different path-group owners. */
    subtreeGroupsByRevision: new Map(),
  };
  /** The shared key owner preserves each row's exact residual query and clause order. */
  return (input) => buildInventoryReservationIndexClauses(input, qualifiedDimensionIdsForRevision, capture);
}

/** Build one indexed query while optionally retaining preparations across the same accepted capture. */
function buildInventoryReservationIndexClauses(
  input: QueryInventorySegmentedReservationsInput,
  qualifiedDimensionIdsForRevision: InventoryReservationQualifiedDimensionsForRevision,
  capture?: InventoryReservationIndexClauseCapture,
): readonly InventoryReservationIndexClause[] {
  if (input.selection === InventoryReservationQuerySelection.BroadRepresentatives) return [{
    groups: [{ keys: [reservationIndexKey("broad-revision", input.itemRevisionId)] }],
  }];
  if (input.selection === InventoryReservationQuerySelection.ExactAllocations) {
    const clauses: InventoryReservationIndexClause[] = [];
    for (const positionQuery of input.positions) {
      if (input.itemRevisionId !== undefined && positionQuery.position.itemRevisionId !== input.itemRevisionId) continue;
      clauses.push({
        /** Exact bindings need only this selected physical posting. */
        groups: [{ keys: [reservationIndexKey("exact", inventoryStockPositionIdentity(positionQuery.position))] }],
        /** Preserve the captured row for the existing semantic matcher. */
        positionQuery,
      });
    }
    return clauses;
  }
  if (input.positions === undefined) {
    const key = input.itemRevisionId !== undefined ? reservationIndexKey("revision", input.itemRevisionId)
      : input.itemId !== undefined ? reservationIndexKey("item", input.itemId) : reservationIndexKey("active");
    return [{ groups: [{ keys: [key] }] }];
  }
  /** Exact and broad alternatives retain the originating position for residual matching. */
  const clauses: InventoryReservationIndexClause[] = [];
  /** Immutable definitions are read once per revision, even when many frontier rows share it. */
  const dimensionsByRevision = capture?.dimensionsByRevision ?? new Map<string, readonly string[]>();
  /** Lots at one accepted placement share the same immutable ancestry and subtree alternatives. */
  const subtreeGroupsByRevision = capture?.subtreeGroupsByRevision ?? new Map<string, Map<readonly string[], InventoryReservationIndexKeyGroup>>();
  for (const positionQuery of input.positions) {
    const { position, ancestry, deficitPool } = positionQuery;
    const revisionId = position.itemRevisionId;
    if (input.itemRevisionId !== undefined && revisionId !== input.itemRevisionId) continue;
    /** Intersect dimension postings for broad claims competing for this position. */
    const groups: InventoryReservationIndexKeyGroup[] = [];
    /** Optional physical identities select wildcard, presence and exact-value postings. */
    const values: readonly (readonly [string, string | undefined])[] = [
      ["placement", position.placementNodeId], ["whereabouts", position.whereaboutsId], ["lot", position.lotId],
      ["serial", position.serialId], ["packaging", position.packagingRevisionId], ["status", position.statusId],
      ["owner", position.ownerId], ["custodian", position.custodianId], ["authority", position.dispositionAuthorityId],
    ];
    for (const [dimension, value] of values) {
      // Recorded debt shares backing across lots, packages and owners, but placement and whereabouts remain distinct.
      if (deficitPool && dimension !== "placement" && dimension !== "whereabouts") continue;
      groups.push({
        keys: value === undefined
          ? [reservationIndexKey("broad", revisionId, dimension, "any"), reservationIndexKey("broad", revisionId, dimension, "absent")]
          : [reservationIndexKey("broad", revisionId, dimension, "any"), reservationIndexKey("broad", revisionId, dimension, "present"), reservationIndexKey("broad", revisionId, dimension, "value", value)],
      });
    }
    if (!deficitPool) {
      let dimensionIds = dimensionsByRevision.get(revisionId);
      if (dimensionIds === undefined) {
        dimensionIds = qualifiedDimensionIdsForRevision(revisionId);
        dimensionsByRevision.set(revisionId, dimensionIds);
      }
      /** Missing declared dimensions are meaningful absence, not omitted query conditions. */
      const valuesByDimension = new Map((position.qualifiedDimensions ?? []).map(
        /** Share each position's exact value across all qualified groups. */
        (dimension) => [dimension.dimensionId, dimension.valueId],
      ));
      for (const dimensionId of dimensionIds) {
        const value = valuesByDimension.get(dimensionId);
        groups.push({ keys: value === undefined
          ? [reservationIndexKey("broad", revisionId, "qualified", dimensionId, "any"), reservationIndexKey("broad", revisionId, "qualified", dimensionId, "absent")]
          : [reservationIndexKey("broad", revisionId, "qualified", dimensionId, "any"), reservationIndexKey("broad", revisionId, "qualified", dimensionId, "present"), reservationIndexKey("broad", revisionId, "qualified", dimensionId, "value", value)] });
      }
    }
    let subtreeGroups = subtreeGroupsByRevision.get(revisionId);
    if (subtreeGroups === undefined) {
      subtreeGroups = new Map();
      subtreeGroupsByRevision.set(revisionId, subtreeGroups);
    }
    let subtreeGroup = subtreeGroups.get(ancestry);
    if (subtreeGroup === undefined) {
      const keys = [reservationIndexKey("broad", revisionId, "within", "any")];
      for (const nodeId of ancestry) keys.push(reservationIndexKey("broad", revisionId, "within", "value", nodeId));
      subtreeGroup = {
        /** One complete wildcard/ancestor union shared by rows at this accepted path. */
        keys,
      };
      subtreeGroups.set(ancestry, subtreeGroup);
    }
    groups.push(subtreeGroup);
    groups.push({ keys: [
      reservationIndexKey("broad", revisionId, "whereabouts-state", "any"),
      ...(position.whereaboutsState === undefined ? [] : [reservationIndexKey("broad", revisionId, "whereabouts-state", "value", position.whereaboutsState)]),
    ] });
    clauses.push(
      { groups: [{ keys: [deficitPool && position.placementNodeId !== undefined ? reservationIndexKey("exact-pool", revisionId, position.placementNodeId) : reservationIndexKey("exact", inventoryStockPositionIdentity(position))] }], positionQuery },
      { groups, positionQuery },
    );
  }
  return clauses;
}

/** Indexed physical memberships captured from the same immutable reservation lifecycle row. */
interface InventoryReservationAllocationMembership {
  /** Exact position identities avoid visiting unrelated allocations. */
  readonly allocationsByPosition?: Pick<ReadonlySet<string>, "has">;
  /** Direct-placement identities support shared deficit-pool queries. */
  readonly allocationPlacementNodes?: Pick<ReadonlySet<string | undefined>, "has">;
}

/** Apply the current selector and lifecycle semantics to an indexed candidate at the requested cut. */
export function inventoryReservationMatchesQuery(
  operation: InventoryReservationOperation,
  input: QueryInventorySegmentedReservationsInput,
  /** Name the two physical index domains at each optimized call site. */
  { allocationsByPosition: allocationPositions, allocationPlacementNodes }: InventoryReservationAllocationMembership = {},
): boolean {
  const reservation = operation.reservationAfter;
  if (reservation.lastChangedAtEpochMs > input.atEpochMs || !inventoryReservationIsActiveAt(reservation, input.atEpochMs)) return false;
  if ("itemId" in input && reservation.selector.itemId !== input.itemId) return false;
  if (input.itemRevisionId !== undefined && reservation.itemRevisionId !== input.itemRevisionId) return false;
  if (input.selection === InventoryReservationQuerySelection.BroadRepresentatives) return reservation.allocations.length === 0;
  if (input.selection === InventoryReservationQuerySelection.ExactAllocations && reservation.allocations.length === 0) return false;
  if (input.positions === undefined) return true;
  for (const { position, ancestry, deficitPool } of input.positions) {
    if (reservation.itemRevisionId !== position.itemRevisionId) continue;
    if (reservation.allocations.length > 0) {
      const identity = inventoryStockPositionIdentity(position);
      if (deficitPool && input.selection !== InventoryReservationQuerySelection.ExactAllocations && allocationPlacementNodes !== undefined) {
        if (allocationPlacementNodes.has(position.placementNodeId)) return true;
        continue;
      }
      if ((!deficitPool || input.selection === InventoryReservationQuerySelection.ExactAllocations) && allocationPositions !== undefined) {
        if (allocationPositions.has(identity)) return true;
        continue;
      }
      for (const allocation of reservation.allocations) {
        if (deficitPool && input.selection !== InventoryReservationQuerySelection.ExactAllocations
          ? allocation.position.placementNodeId === position.placementNodeId
          : inventoryStockPositionIdentity(allocation.position) === identity) return true;
      }
    } else if (inventoryStockPositionMatchesSelector(position, deficitPool ? inventoryRecordedDeficitPoolSelector(reservation.selector, reservation.itemRevisionId) : reservation.selector,
      /** The candidate carries the accepted path belonging to this exact position. */
      () => ancestry)) return true;
  }
  return false;
}

/** Collision-free physical posting key, independent of caller identity punctuation. */
function reservationIndexKey(...parts: readonly string[]): string {
  return JSON.stringify(parts);
}

/** Selected claim evidence for one revision's signed physical rows. */
interface InventoryReservationPoolEvidenceInput {
  /** Exact retained revision addressed by this pool. */
  readonly revisionId: string;
  /** Distinct published signed positions whose exact holds are needed. */
  readonly positions: readonly InventoryStockPosition[];
  /** Lifecycle occurrence cut shared by exact and broad evidence. */
  readonly atEpochMs: number;
  /** Omit the revision-wide broad diagnostic when only exact holds are needed. */
  readonly exactHoldsOnly: boolean;
}

/** Compact lifecycle evidence carried by one exact-position temporal posting. */
export interface InventoryReservationExactAllocationEvidence extends Omit<InventoryScopedReservationEvidence, "allocations"> {
  /** The single retained allocation belonging to this exact posting. */
  readonly allocation: InventoryReservationAllocation;
}

/** One core-owned exact posting and its compact lifecycle payload. */
export interface InventoryReservationExactEvidencePosting {
  /** Same exact-position key used by the shared reservation interval index. */
  readonly key: string;
  /** Selected allocation and lifecycle fields, without other allocation keys or a complete operation. */
  readonly evidence: InventoryReservationExactAllocationEvidence;
}

/** Selected compact interval payloads and the physical cut for a stock-pool evidence read. */
export interface InventoryReservationExactEvidenceForPoolInput {
  /** Exact node payloads whose closed [change, next-change/expiry) intervals contain this cut. */
  readonly evidence: readonly InventoryReservationExactAllocationEvidence[];
  /** Exact published stock identities selected by the physical pool read. */
  readonly positions: readonly InventoryStockPositionKey[];
  /** Exact retained revision whose holds are requested. */
  readonly itemRevisionId: string;
  /** Shared lifecycle occurrence cut used for residual activity checks. */
  readonly atEpochMs: number;
}

/** Generate compact exact payloads once per lifecycle publication on the existing temporal postings. */
export function inventoryReservationExactEvidencePostings(operation: InventoryReservationOperation): readonly InventoryReservationExactEvidencePosting[] {
  const reservation = operation.reservationAfter;
  if (reservation.status !== InventoryReservationStatus.Active || reservation.allocations.length === 0) return [];
  // The nonempty exact row guarantees evidence; only lifecycle fields are shared across its postings.
  const { allocations, ...lifecycle } = inventoryScopedReservationEvidence(reservation, reservation.allocations)!;
  const postings: InventoryReservationExactEvidencePosting[] = [];
  for (const allocation of allocations) postings.push({
    /** Use the same core-owned key as ordinary exact-claim discovery. */
    key: reservationIndexKey("exact", inventoryStockPositionIdentity(allocation.position)),
    /** Keep one exact allocation, never the claim's unrelated allocation list. */
    evidence: { ...lifecycle, allocation },
  });
  return postings;
}

/** Group selected exact holds without hydrating complete lifecycle operations or unrelated allocations. */
export function inventoryReservationExactEvidenceForPool(input: InventoryReservationExactEvidenceForPoolInput): readonly InventoryScopedReservationEvidence[] {
  /** Exact selected positions restrict the compact payloads returned by the physical adapter. */
  const positionIds = new Set<string>();
  for (const position of input.positions) positionIds.add(inventoryStockPositionIdentity(position));
  /** One selected lifecycle result and de-duplicated exact holds per claim. */
  const selected = new Map<string, {
    /** Compact fields from the sole eligible lifecycle at the requested cut. */
    readonly evidence: InventoryReservationExactAllocationEvidence;
    /** Exact positions already retained through alternative query clauses. */
    readonly positions: Set<string>;
    /** Selected immutable allocation values in encountered position order. */
    readonly allocations: InventoryReservationAllocation[];
  }>();
  for (const evidence of input.evidence) {
    if (evidence.itemRevisionId !== input.itemRevisionId || evidence.lastChangedAtEpochMs > input.atEpochMs ||
      !inventoryReservationIsActiveAt(evidence, input.atEpochMs)) continue;
    const identity = inventoryStockPositionIdentity(evidence.allocation.position);
    if (!positionIds.has(identity)) continue;
    const prior = selected.get(evidence.reservationId);
    if (prior === undefined) selected.set(evidence.reservationId, {
      evidence, positions: new Set([identity]), allocations: [evidence.allocation],
    });
    else if (!prior.positions.has(identity)) {
      prior.positions.add(identity);
      prior.allocations.push(evidence.allocation);
    }
  }
  const reservations: InventoryScopedReservationEvidence[] = [];
  for (const { evidence, allocations } of selected.values()) {
    const { allocation, ...lifecycle } = evidence;
    reservations.push({ ...lifecycle, allocations });
  }
  reservations.sort(
    /** Compact exact results retain the same deterministic identity ordering as full claim queries. */
    (left, right) => left.reservationId < right.reservationId ? -1 : left.reservationId > right.reservationId ? 1 : 0);
  return reservations;
}

/** One retained active lifecycle interval, closed by expiry or the next transition. */
interface InventoryReservationInterval {
  /** Exact immutable lifecycle operation for this interval. */
  readonly operation: InventoryReservationOperation;
  /** Inclusive occurrence boundary of this lifecycle row. */
  readonly from: number;
  /** Exclusive next-transition or expiry boundary; Infinity denotes no known end. */
  readonly until: number;
  /** Physical postings supplied by the shared selector owner. */
  readonly keys: ReadonlySet<string>;
  /** Compact exact payloads addressed by position within this same lifecycle interval. */
  readonly allocationsByPosition: ReadonlyMap<string, InventoryReservationExactAllocationEvidence>;
  /** Direct placement membership of those exact allocations in this same immutable lifecycle row. */
  readonly allocationPlacementNodes: ReadonlySet<string | undefined>;
}

/** Augmented AVL posting node for output-sensitive lifecycle time queries. */
interface InventoryReservationIntervalNode {
  /** One lifecycle interval ordered by its start and operation identity. */
  value: InventoryReservationInterval;
  /** Earlier occurrence/identity subtree. */
  left?: InventoryReservationIntervalNode;
  /** Later occurrence/identity subtree. */
  right?: InventoryReservationIntervalNode;
  /** Balanced-tree height maintained after one touched update. */
  height: number;
  /** Greatest interval end in this subtree; expired branches can be skipped. */
  latestUntil: number;
  /** Retained interval count supplying a cheap upper bound before cut-specific counting. */
  size: number;
}

/** Query-local progress counting eligible intervals without repeating an already visited prefix. */
interface InventoryReservationPostingCount {
  /** One cut-bound traversal over the existing augmented interval tree. */
  readonly intervals: Iterator<InventoryReservationInterval>;
  /** Eligible intervals already observed; a lower bound until traversal completes. */
  count: number;
  /** Whether count is exact because the posting's eligible traversal ended. */
  complete: boolean;
}

/** Reference interval postings updated only for one published reservation transition. */
export class InMemoryInventoryReservationIndex {
  /** Last lifecycle operation per claim, needed to close its previous active interval. */
  private readonly current = new Map<string, InventoryReservationOperation>();
  /** Retained active intervals addressed directly for a one-row end-boundary update. */
  private readonly intervals = new Map<string, InventoryReservationInterval>();
  /** Physical selector postings with indexed occurrence/expiry windows. */
  private readonly postings = new Map<string, InventoryReservationIntervalNode>();

  /** Read only the immutable dimensions of the exact revision addressed by a publication or query. */
  private readonly qualifiedDimensionIdsForRevision: InventoryReservationQualifiedDimensionsForRevision;

  /** Build physical/time indexes during explicit snapshot adoption. */
  constructor(book: InventoryReservationBook, qualifiedDimensionIdsForRevision: InventoryReservationQualifiedDimensionsForRevision) {
    this.qualifiedDimensionIdsForRevision = qualifiedDimensionIdsForRevision;
    /** Snapshot adoption shares each immutable revision lookup across its retained lifecycle rows. */
    const dimensionsByRevision = new Map<string, readonly string[]>();
    const operations = Object.values(book.operations).sort(
      /** Durable lifecycle order determines equal-time transition ownership. */
      (left, right) => left.lifecycleSequence - right.lifecycleSequence);
    for (const operation of operations) {
      const row = operation.reservationAfter;
      let dimensions = dimensionsByRevision.get(row.itemRevisionId);
      if (dimensions === undefined && row.status === InventoryReservationStatus.Active && row.allocations.length === 0) {
        dimensions = qualifiedDimensionIdsForRevision(row.itemRevisionId);
        dimensionsByRevision.set(row.itemRevisionId, dimensions);
      }
      this.publish(operation, dimensions ?? []);
    }
  }

  /** Publish one transition, closing the previous row before indexing the new active interval. */
  publish(operation: InventoryReservationOperation, qualifiedDimensionIds?: readonly string[]): void {
    const previous = this.current.get(operation.reservationId);
    if (previous?.operationId === operation.operationId) return;
    if (previous !== undefined) {
      const interval = this.intervals.get(previous.operationId);
      if (interval !== undefined) this.indexInterval({
        ...interval,
        until: Math.min(interval.until, operation.reservationAfter.lastChangedAtEpochMs),
      });
    }
    this.current.set(operation.reservationId, operation);
    const row = operation.reservationAfter;
    if (row.status !== InventoryReservationStatus.Active) return;
    /** Build compact exact access once with the same retained lifecycle postings. */
    const allocationsByPosition = new Map<string, InventoryReservationExactAllocationEvidence>();
    /** Prepare direct-pool membership once instead of rescanning allocations for every queried debt row. */
    const allocationPlacementNodes = new Set<string | undefined>();
    for (const { evidence } of inventoryReservationExactEvidencePostings(operation)) {
      allocationsByPosition.set(inventoryStockPositionIdentity(evidence.allocation.position), evidence);
      allocationPlacementNodes.add(evidence.allocation.position.placementNodeId);
    }
    this.indexInterval({
      operation,
      from: row.lastChangedAtEpochMs,
      until: row.expiresAtEpochMs ?? Infinity,
      keys: new Set(inventoryReservationIndexKeys(row, row.allocations.length > 0 ? [] : qualifiedDimensionIds ?? this.qualifiedDimensionIdsForRevision(row.itemRevisionId))),
      allocationsByPosition,
      allocationPlacementNodes,
    });
  }

  /** Exact latest operation retained even when its active interval has ended. */
  currentOperation(reservationId: string): InventoryReservationOperation | undefined {
    return this.current.get(reservationId);
  }

  /** Read selected active lifecycle rows, bounding only the explicit broad-presence diagnostic. */
  query(input: QueryInventorySegmentedReservationsInput): InventorySegmentedReservationQueryResult {
    const operations: InventoryReservationOperation[] = [];
    for (const { operation } of this.matchingIntervals(input)) {
      operations.push(operation);
      // Closed predecessor intervals establish the latest eligible lifecycle before this distinct-ID bound.
      if (input.selection === InventoryReservationQuerySelection.BroadRepresentatives && operations.length === 2) break;
    }
    operations.sort(
      /** The diagnostic may choose any deterministic pair; returned identities remain sorted. */
      (left, right) => left.reservationId < right.reservationId ? -1 : left.reservationId > right.reservationId ? 1 : 0);
    return { operations };
  }

  /** Read exact holds and broad presence from the same lifecycle intervals at current or historical cuts. */
  forPool(input: InventoryReservationPoolEvidenceInput): readonly InventoryScopedReservationEvidence[] {
    /** Read only compact payloads reached through the requested exact position postings. */
    const evidence: InventoryReservationExactAllocationEvidence[] = [];
    const positions: InventoryStockPositionKey[] = [];
    for (const position of input.positions) {
      if (position.key.itemRevisionId !== input.revisionId) continue;
      positions.push(position.key);
      const identity = inventoryStockPositionIdentity(position.key);
      for (const interval of this.matchingIntervals({
        selection: InventoryReservationQuerySelection.ExactAllocations,
        itemRevisionId: input.revisionId,
        positions: [{ position: position.key, ancestry: [] }],
        atEpochMs: input.atEpochMs,
      })) {
        // The exact posting and shared matcher established this allocation in the same lifecycle row.
        evidence.push(interval.allocationsByPosition.get(identity)!);
      }
    }
    const reservations = [...inventoryReservationExactEvidenceForPool({
      evidence, positions, itemRevisionId: input.revisionId, atEpochMs: input.atEpochMs,
    })];
    if (!input.exactHoldsOnly) {
      for (const operation of this.query({
        selection: InventoryReservationQuerySelection.BroadRepresentatives,
        itemRevisionId: input.revisionId,
        atEpochMs: input.atEpochMs,
      }).operations) reservations.push(operation.reservationAfter);
    }
    reservations.sort(
      /** Stable identity order is independent of the exact/broad evidence recipes. */
      (left, right) => left.reservationId < right.reservationId ? -1 : left.reservationId > right.reservationId ? 1 : 0);
    return reservations;
  }

  /** Yield distinct residual-matched claims from already closed lifecycle intervals at one occurrence cut. */
  private * matchingIntervals(input: QueryInventorySegmentedReservationsInput): Iterable<InventoryReservationInterval> {
    // An empty retained index has no candidates, including before the configured catalogue is first published.
    if (this.intervals.size === 0) return;
    /** A claim may be reached by several selected positions or alternative postings. */
    const seen = new Set<string>();
    /** Reuse bounded active counts across postings shared by distinct selected positions. */
    const countsAtCut = new Map<string, InventoryReservationPostingCount>();
    /** Keep only unreturned candidates from each lazily traversed posting at this fixed occurrence cut. */
    const candidatesAtCut = new Map<string, {
      /** Advance the posting once, preserving early termination for bounded representative queries. */
      readonly intervals: Iterator<InventoryReservationInterval>;
      /** Group or residual rejections remain eligible for later selected positions. */
      readonly remaining: Set<InventoryReservationInterval>;
      /** A completed posting never restarts its interval traversal. */
      complete: boolean;
    }>();
    /** Revisit only unreturned candidates, then continue the same posting's unvisited suffix. */
    const candidatesForPosting = function* (key: string, root: InventoryReservationIntervalNode | undefined): Iterable<InventoryReservationInterval> {
      let posting = candidatesAtCut.get(key);
      if (posting === undefined) {
        posting = { intervals: reservationIntervalsAt(root, input.atEpochMs)[Symbol.iterator](), remaining: new Set(), complete: false };
        candidatesAtCut.set(key, posting);
      }
      yield* posting.remaining;
      while (!posting.complete) {
        const next = posting.intervals.next();
        if (next.done) { posting.complete = true; break; }
        posting.remaining.add(next.value);
        yield next.value;
      }
    };
    /** Reuse intersections with no remaining unmatched candidates within this fixed-cut query. */
    const exhaustedIntersections = new Set<string>();
    /** Singleton exclusions retain indexed lookup by the current clause's group identities. */
    const exhaustedPostingGroups = new Map<string, Set<number>>();
    /** Mixed rejections require every group of a separate complete-posting conjunction. */
    const exhaustedPostingConjunctions = new Map<string, ReadonlySet<number>[]>();
    /** Retain at most one reusable group projection per selected posting at this immutable cut. */
    const projectedPostingKeys = new Map<string, {
      /** This necessary filter must still occur in a later clause before its projection applies. */
      readonly groupIdentity: number;
      /** Union of keys on all candidates passing that filter; absence proves exclusion only. */
      readonly keys: ReadonlySet<string>;
    }>();
    /** Shared subtree groups resolve their active alternatives only once at this occurrence cut. */
    const activeGroups = new Map<InventoryReservationIndexKeyGroup, InventoryReservationPreparedKeyGroup>();
    /** Equal active key arrays share a compact identity even when their small clause groups are distinct objects. */
    const groupIdentities = new Map<string, number>();
    /** Count only far enough to prove whether a posting can improve the current candidate bound. */
    const postingCountAtCut = (key: string, limit: number): InventoryReservationPostingCount => {
      /** Retain traversal progress when a later clause needs a larger bound for this posting. */
      let counted = countsAtCut.get(key);
      if (counted === undefined) {
        counted = {
          /** The existing tree skips ended and future intervals at this exact occurrence cut. */
          intervals: reservationIntervalsAt(this.postings.get(key), input.atEpochMs)[Symbol.iterator](),
          /** No eligible interval has been observed for this posting yet. */
          count: 0,
          /** An empty tree is established by the same iterator as every other posting. */
          complete: false,
        };
        countsAtCut.set(key, counted);
      }
      while (!counted.complete && counted.count < limit) {
        if (counted.intervals.next().done) counted.complete = true;
        else counted.count += 1;
      }
      return counted;
    };
    /** Resume one group's bounded count only when a later clause needs a larger active bound. */
    const groupCountAtCut = (group: InventoryReservationPreparedKeyGroup, limit: number): number => {
      while (group.activeCount < limit && group.nextCountKey < group.keys.length) {
        // The captured active keys stay fixed for this synchronous occurrence-cut query.
        const key = group.keys[group.nextCountKey]!;
        const counted = postingCountAtCut(key, Math.max(1, limit - group.completedActiveCount));
        group.activeCount = group.completedActiveCount + counted.count;
        // Keep a partial posting at the cursor so a higher bound can resume its remaining intervals.
        if (!counted.complete) break;
        group.completedActiveCount = group.activeCount;
        group.nextCountKey += 1;
      }
      return group.activeCount;
    };
    for (const clause of inventoryReservationIndexClauses(input, this.qualifiedDimensionIdsForRevision)) {
      const residualInput = input.selection === InventoryReservationQuerySelection.BroadRepresentatives || clause.positionQuery === undefined
        ? input : { ...input, positions: [clause.positionQuery] };
      /** Only alternatives active at this cut can affect membership or the intersection identity. */
      const groups: InventoryReservationPreparedKeyGroup[] = [];
      /** Compact group identities avoid repeatedly serializing a shared long ancestry. */
      const identities: number[] = [];
      /** An empty conjunctive group excludes the clause before candidate counting. */
      let empty = false;
      for (const group of clause.groups) {
        let active = activeGroups.get(group);
        if (active === undefined) {
          const keys: string[] = [];
          let retainedCount = 0;
          for (const key of group.keys) if (postingCountAtCut(key, 1).count > 0) {
            keys.push(key);
            retainedCount += this.postings.get(key)?.size ?? 0;
          }
          /** Serialize a shared group's ordered keys once, before its object is cached. */
          const keyIdentity = JSON.stringify(keys);
          let identity = groupIdentities.get(keyIdentity);
          if (identity === undefined) {
            identity = groupIdentities.size;
            groupIdentities.set(keyIdentity, identity);
          }
          active = {
            /** Omit ended or future subtree postings without rescanning the captured path. */
            keys,
            /** Retain active membership once for every clause sharing this prepared group. */
            membership: new Set(keys),
            /** Reuse the exact retained-size bound for this active key group. */
            retainedCount,
            /** Reuse the canonical compact key identity across repeated clauses. */
            identity,
            /** Presence preparation has not yet summed this group's posting counts. */
            activeCount: 0,
            /** No complete posting prefix has been consumed by the group counter. */
            completedActiveCount: 0,
            /** Begin at the first active alternative and retain partial posting progress. */
            nextCountKey: 0,
          };
          activeGroups.set(group, active);
        }
        groups.push(active);
        identities.push(active.identity);
        if (active.keys.length === 0) { empty = true; break; }
      }
      if (empty) continue;
      /** Group identity order preserves the original collision-free intersection definition. */
      const intersectionIdentity = JSON.stringify(identities);
      if (exhaustedIntersections.has(intersectionIdentity)) continue;
      /** Retained sizes provide a cheap initial upper bound, never the final active comparison. */
      let smallest: InventoryReservationPreparedKeyGroup | undefined;
      /** Every selected candidate group's actual active count is at most this current bound. */
      let smallestCount = Infinity;
      for (const group of groups) {
        if (group.retainedCount < smallestCount) { smallest = group; smallestCount = group.retainedCount; }
      }
      if (smallestCount === 0) continue;
      for (const group of groups) {
        /** Single-group queries need presence only, preserving early bounded representative reads. */
        const limit = clause.groups.length === 1 ? 1 : smallestCount;
        /** Exact when smaller than the current bound, otherwise sufficient to reject this candidate. */
        const count = groupCountAtCut(group, limit);
        if (count < smallestCount) { smallest = group; smallestCount = count; }
        if (count === 0) break;
      }
      if (smallest === undefined || smallestCount === 0) continue;
      /** Residual rejections may match another position, so only fully consumed intersections are reusable. */
      let intersectionIsExhausted = true;
      for (const key of smallest.keys) {
        /** Reuse a shared rejection even when another clause group, such as its lot, changes. */
        const exhaustedGroups = exhaustedPostingGroups.get(key);
        /** Test current groups against indexed singleton proofs without visiting unrelated earlier exclusions. */
        let excluded = false;
        if (exhaustedGroups !== undefined) for (const group of groups) {
          if (exhaustedGroups.has(group.identity)) { excluded = true; break; }
        }
        if (excluded) continue;
        /** A conjunction applies only when all of its rejecting groups remain present. */
        const exhaustedConjunctions = exhaustedPostingConjunctions.get(key);
        /** A repeated part of a mixed proof can narrow later clauses whose other filter changed. */
        let sharedGroup: InventoryReservationPreparedKeyGroup | undefined;
        if (exhaustedConjunctions !== undefined) for (const proof of exhaustedConjunctions) {
          let applies = true;
          for (const identity of proof) if (!identities.includes(identity)) { applies = false; break; }
          if (applies) { excluded = true; break; }
          if (sharedGroup === undefined) for (const group of groups) {
            if (proof.has(group.identity)) { sharedGroup = group; break; }
          }
        }
        if (excluded) continue;
        /** Build this small exclusion index only after a complete posting has a reused mixed filter. */
        let projected = projectedPostingKeys.get(key);
        if (projected === undefined && sharedGroup !== undefined) {
          /** Index only keys on the selected posting's filter-passing candidates. */
          const keys = new Set<string>();
          // The earlier complete-posting proof consumed the iterator; retain every unreturned base candidate.
          for (const interval of candidatesAtCut.get(key)?.remaining ?? []) {
            if (!inventoryPostingKeysIntersect(sharedGroup.membership, interval.keys)) continue;
            for (const candidateKey of interval.keys) keys.add(candidateKey);
          }
          projected = {
            /** Equal active group identities have equal immutable alternative keys. */
            groupIdentity: sharedGroup.identity,
            /** A union may overestimate matches, so positive queries still use the exact matcher below. */
            keys,
          };
          projectedPostingKeys.set(key, projected);
        }
        if (projected !== undefined && identities.includes(projected.groupIdentity)) {
          for (const group of groups) {
            if (!inventoryPostingKeysIntersect(group.membership, projected.keys)) { excluded = true; break; }
          }
        }
        if (excluded) continue;
        /** Different first-failed groups can together exclude the complete posting. */
        const rejectedGroupIdentities = new Set<number>();
        /** Any group-passing candidate prevents a reusable posting proof, even if its residual later fails. */
        let allCandidatesRejected = true;
        for (const interval of candidatesForPosting(key, this.postings.get(key))) {
          // Already returned claims cannot contribute another result from any remaining position.
          if (seen.has(interval.operation.reservationId)) { candidatesAtCut.get(key)?.remaining.delete(interval); continue; }
          /** A successful group intersection cannot prove a shared group exclusion. */
          let failedGroupIdentity: number | undefined;
          for (const group of groups) {
            if (!inventoryPostingKeysIntersect(group.membership, interval.keys)) { failedGroupIdentity = group.identity; break; }
          }
          if (failedGroupIdentity !== undefined) { rejectedGroupIdentities.add(failedGroupIdentity); continue; }
          allCandidatesRejected = false;
          // An unmatched residual still needs a later position even when its posting groups repeat.
          if (!inventoryReservationMatchesQuery(interval.operation, residualInput, interval)) {
            intersectionIsExhausted = false;
            continue;
          }
          seen.add(interval.operation.reservationId);
          candidatesAtCut.get(key)?.remaining.delete(interval);
          yield interval;
        }
        // Retain only the exclusion proof; the base candidates can still satisfy another owner or lot.
        if (allCandidatesRejected && rejectedGroupIdentities.size > 0) {
          if (rejectedGroupIdentities.size === 1) {
            let exhausted = exhaustedPostingGroups.get(key);
            if (exhausted === undefined) { exhausted = new Set(); exhaustedPostingGroups.set(key, exhausted); }
            for (const identity of rejectedGroupIdentities) exhausted.add(identity);
          } else {
            let exhausted = exhaustedPostingConjunctions.get(key);
            if (exhausted === undefined) { exhausted = []; exhaustedPostingConjunctions.set(key, exhausted); }
            exhausted.push(rejectedGroupIdentities);
          }
        }
      }
      if (intersectionIsExhausted) exhaustedIntersections.add(intersectionIdentity);
    }
  }

  /** Change one retained interval in exactly its existing physical postings. */
  private indexInterval(interval: InventoryReservationInterval): void {
    this.intervals.set(interval.operation.operationId, interval);
    for (const key of interval.keys) this.postings.set(key, setReservationInterval(this.postings.get(key), interval));
  }
}

/** Compare start boundaries with a stable identity tie-break for simultaneous transitions. */
function compareReservationIntervals(left: InventoryReservationInterval, right: InventoryReservationInterval): number {
  if (left.from !== right.from) return left.from < right.from ? -1 : 1;
  return left.operation.operationId < right.operation.operationId ? -1 : left.operation.operationId > right.operation.operationId ? 1 : 0;
}

/** Refresh the three augmented fields after a touched child or interval-end change. */
function refreshReservationInterval(node: InventoryReservationIntervalNode): void {
  node.height = 1 + Math.max(node.left?.height ?? 0, node.right?.height ?? 0);
  node.size = 1 + (node.left?.size ?? 0) + (node.right?.size ?? 0);
  node.latestUntil = Math.max(node.value.until, node.left?.latestUntil ?? -Infinity, node.right?.latestUntil ?? -Infinity);
}

/** Rotate one right-heavy posting subtree while retaining exact interval membership. */
function rotateReservationIntervalLeft(node: InventoryReservationIntervalNode): InventoryReservationIntervalNode {
  /** The caller's right-heavy balance test proves that this rotation has a right child. */
  const root = node.right!;
  if (root.left === undefined) delete node.right;
  else node.right = root.left;
  root.left = node;
  refreshReservationInterval(node);
  refreshReservationInterval(root);
  return root;
}

/** Rotate one left-heavy posting subtree while retaining exact interval membership. */
function rotateReservationIntervalRight(node: InventoryReservationIntervalNode): InventoryReservationIntervalNode {
  /** The caller's left-heavy balance test proves that this rotation has a left child. */
  const root = node.left!;
  if (root.right === undefined) delete node.left;
  else node.left = root.right;
  root.right = node;
  refreshReservationInterval(node);
  refreshReservationInterval(root);
  return root;
}

/** Insert or replace one interval in logarithmic work independent of other claims. */
function setReservationInterval(node: InventoryReservationIntervalNode | undefined, value: InventoryReservationInterval): InventoryReservationIntervalNode {
  if (node === undefined) return { value, height: 1, size: 1, latestUntil: value.until };
  const order = compareReservationIntervals(value, node.value);
  if (order < 0) node.left = setReservationInterval(node.left, value);
  else if (order > 0) node.right = setReservationInterval(node.right, value);
  else node.value = value;
  refreshReservationInterval(node);
  const balance = (node.left?.height ?? 0) - (node.right?.height ?? 0);
  if (balance > 1) {
    /** A height excess above one requires a present left subtree. */
    const left = node.left!;
    if ((left.right?.height ?? 0) > (left.left?.height ?? 0)) node.left = rotateReservationIntervalLeft(left);
    return rotateReservationIntervalRight(node);
  }
  if (balance < -1) {
    /** A height excess below minus one requires a present right subtree. */
    const right = node.right!;
    if ((right.left?.height ?? 0) > (right.right?.height ?? 0)) node.right = rotateReservationIntervalRight(right);
    return rotateReservationIntervalLeft(node);
  }
  return node;
}

/** Traverse only intervals that can contain the supplied occurrence instant. */
function* reservationIntervalsAt(node: InventoryReservationIntervalNode | undefined, atEpochMs: number): Iterable<InventoryReservationInterval> {
  if (node === undefined || node.latestUntil <= atEpochMs) return;
  yield* reservationIntervalsAt(node.left, atEpochMs);
  if (node.value.from > atEpochMs) return;
  if (node.value.until > atEpochMs) yield node.value;
  yield* reservationIntervalsAt(node.right, atEpochMs);
}
