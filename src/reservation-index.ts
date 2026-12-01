import { inventoryRecordedDeficitPoolSelector } from "./deficits.js";
import { inventoryStockPositionIdentity } from "./model.js";
import { inventoryReservationIsActiveAt, InventoryReservationStatus, type InventoryReservation, type InventoryReservationBook, type InventoryReservationOperation } from "./reservations.js";
import type { InventorySegmentedReservationQueryResult, QueryInventorySegmentedReservationsInput } from "./reservation-storage.js";
import { inventoryStockPositionMatchesSelector, normalizeInventoryStockSelector, InventoryOptionalIdentityConstraintKind, type InventoryOptionalIdentityConstraint } from "./selectors.js";

/** Alternative physical posting keys for one conjunctive reservation index condition. */
export interface InventoryReservationIndexKeyGroup {
  /** Any one of these posting keys satisfies this condition. */
  readonly keys: readonly string[];
}

/** One candidate branch; every group must match before the semantic selector check. */
export interface InventoryReservationIndexClause {
  /** Conjunctive groups of alternative posting keys. */
  readonly groups: readonly InventoryReservationIndexKeyGroup[];
}

/** Build core-owned physical posting keys for one retained active lifecycle row. */
export function inventoryReservationIndexKeys(reservation: InventoryReservation): readonly string[] {
  if (reservation.status !== InventoryReservationStatus.Active) return [];
  const keys = [reservationIndexKey("active"), reservationIndexKey("revision", reservation.itemRevisionId)];
  if (reservation.allocations.length > 0) {
    for (const allocation of reservation.allocations) {
      keys.push(reservationIndexKey("exact", inventoryStockPositionIdentity(allocation.position)));
      if (allocation.position.placementNodeId !== undefined) keys.push(reservationIndexKey("exact-pool", reservation.itemRevisionId, allocation.position.placementNodeId));
    }
    return keys;
  }
  const selector = normalizeInventoryStockSelector(reservation.selector);
  const revisionId = reservation.itemRevisionId;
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
  if (selector.withinPlacementNodeIds === undefined) keys.push(reservationIndexKey("broad", revisionId, "within", "any"));
  else for (const root of selector.withinPlacementNodeIds) keys.push(reservationIndexKey("broad", revisionId, "within", "value", root));
  if (selector.whereaboutsStates === undefined) keys.push(reservationIndexKey("broad", revisionId, "whereabouts-state", "any"));
  else for (const state of selector.whereaboutsStates) keys.push(reservationIndexKey("broad", revisionId, "whereabouts-state", "value", state));
  return keys;
}

/** Describe indexed candidate intersections; adapters still use the shared exact semantic matcher. */
export function inventoryReservationIndexClauses(input: QueryInventorySegmentedReservationsInput): readonly InventoryReservationIndexClause[] {
  if (input.positions === undefined) return [{
    groups: [{ keys: [input.itemRevisionId === undefined ? reservationIndexKey("active") : reservationIndexKey("revision", input.itemRevisionId)] }],
  }];
  const clauses: InventoryReservationIndexClause[] = [];
  for (const { position, ancestry, deficitPool } of input.positions) {
  const revisionId = position.itemRevisionId;
  const groups: InventoryReservationIndexKeyGroup[] = [];
  const values: readonly (readonly [string, string | undefined])[] = [
    ["placement", position.placementNodeId], ["whereabouts", position.whereaboutsId], ["lot", position.lotId],
    ["serial", position.serialId], ["packaging", position.packagingRevisionId], ["status", position.statusId],
    ["owner", position.ownerId], ["custodian", position.custodianId], ["authority", position.dispositionAuthorityId],
  ];
  for (const [dimension, value] of values) {
    if (deficitPool && dimension !== "placement" && dimension !== "whereabouts") continue;
    groups.push({
    keys: value === undefined
      ? [reservationIndexKey("broad", revisionId, dimension, "any"), reservationIndexKey("broad", revisionId, dimension, "absent")]
      : [reservationIndexKey("broad", revisionId, dimension, "any"), reservationIndexKey("broad", revisionId, dimension, "present"), reservationIndexKey("broad", revisionId, dimension, "value", value)],
  });
  }
  groups.push({ keys: [
    reservationIndexKey("broad", revisionId, "within", "any"),
    ...ancestry.map(
      /** Every accepted ancestor can own a broad subtree claim. */
      (nodeId) => reservationIndexKey("broad", revisionId, "within", "value", nodeId)),
  ] });
  groups.push({ keys: [
    reservationIndexKey("broad", revisionId, "whereabouts-state", "any"),
    ...(position.whereaboutsState === undefined ? [] : [reservationIndexKey("broad", revisionId, "whereabouts-state", "value", position.whereaboutsState)]),
  ] });
  clauses.push(
    { groups: [{ keys: [deficitPool && position.placementNodeId !== undefined ? reservationIndexKey("exact-pool", revisionId, position.placementNodeId) : reservationIndexKey("exact", inventoryStockPositionIdentity(position))] }] },
    { groups },
  );
  }
  return clauses;
}

/** Apply the current selector and lifecycle semantics to an indexed candidate at the requested cut. */
export function inventoryReservationMatchesQuery(operation: InventoryReservationOperation, input: QueryInventorySegmentedReservationsInput): boolean {
  const reservation = operation.reservationAfter;
  if (reservation.lastChangedAtEpochMs > input.atEpochMs || !inventoryReservationIsActiveAt(reservation, input.atEpochMs)) return false;
  if (input.itemRevisionId !== undefined && reservation.itemRevisionId !== input.itemRevisionId) return false;
  if (input.positions === undefined) return true;
  for (const { position, ancestry, deficitPool } of input.positions) {
    if (reservation.itemRevisionId !== position.itemRevisionId) continue;
    if (reservation.allocations.length > 0) {
      const identity = inventoryStockPositionIdentity(position);
      for (const allocation of reservation.allocations) {
        if (deficitPool ? allocation.position.placementNodeId === position.placementNodeId : inventoryStockPositionIdentity(allocation.position) === identity) return true;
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
  /** Retained interval count used to choose the narrowest physical posting. */
  size: number;
}

/** Reference interval postings updated only for one published reservation transition. */
export class InMemoryInventoryReservationIndex {
  /** Last lifecycle operation per claim, needed to close its previous active interval. */
  private readonly current = new Map<string, InventoryReservationOperation>();
  /** Retained active intervals addressed directly for a one-row end-boundary update. */
  private readonly intervals = new Map<string, InventoryReservationInterval>();
  /** Physical selector postings with indexed occurrence/expiry windows. */
  private readonly postings = new Map<string, InventoryReservationIntervalNode>();

  /** Build physical/time indexes during explicit snapshot adoption. */
  constructor(book: InventoryReservationBook) {
    const operations = Object.values(book.operations).sort(
      /** Durable lifecycle order determines equal-time transition ownership. */
      (left, right) => left.lifecycleSequence - right.lifecycleSequence);
    for (const operation of operations) this.publish(operation);
  }

  /** Publish one transition, closing the previous row before indexing the new active interval. */
  publish(operation: InventoryReservationOperation): void {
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
    this.indexInterval({
      operation,
      from: row.lastChangedAtEpochMs,
      until: row.expiresAtEpochMs ?? Infinity,
      keys: new Set(inventoryReservationIndexKeys(row)),
    });
  }

  /** Query only candidate intervals containing the requested lifecycle time. */
  /** Exact latest operation retained even when its active interval has ended. */
  currentOperation(reservationId: string): InventoryReservationOperation | undefined {
    return this.current.get(reservationId);
  }

  query(input: QueryInventorySegmentedReservationsInput): InventorySegmentedReservationQueryResult {
    const candidates = new Map<string, InventoryReservationInterval>();
    for (const clause of inventoryReservationIndexClauses(input)) {
      let smallest: InventoryReservationIndexKeyGroup | undefined;
      let smallestCount = Infinity;
      for (const group of clause.groups) {
        let count = 0;
        for (const key of group.keys) count += this.postings.get(key)?.size ?? 0;
        if (count < smallestCount) { smallest = group; smallestCount = count; }
      }
      if (smallest === undefined || smallestCount === 0) continue;
      for (const key of smallest.keys) {
        for (const interval of reservationIntervalsAt(this.postings.get(key), input.atEpochMs)) {
          let matches = true;
          for (const group of clause.groups) {
            let matchedGroup = false;
            for (const otherKey of group.keys) {
              if (interval.keys.has(otherKey)) { matchedGroup = true; break; }
            }
            if (!matchedGroup) { matches = false; break; }
          }
          if (matches) candidates.set(interval.operation.reservationId, interval);
        }
      }
    }
    const operations: InventoryReservationOperation[] = [];
    for (const { operation } of candidates.values()) {
      if (inventoryReservationMatchesQuery(operation, input)) operations.push(operation);
    }
    operations.sort(
      /** One accepted active interval per claim supplies deterministic query order. */
      (left, right) => left.reservationId < right.reservationId ? -1 : left.reservationId > right.reservationId ? 1 : 0);
    return { operations };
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
    const left = node.left!;
    if ((left.right?.height ?? 0) > (left.left?.height ?? 0)) node.left = rotateReservationIntervalLeft(left);
    return rotateReservationIntervalRight(node);
  }
  if (balance < -1) {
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
