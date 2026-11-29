import { inventoryStockPositionIdentity, type InventoryStockPosition } from "./model.js";
import {
  InventoryReservationStatus,
  type InventoryReservation,
  type InventoryReservationAllocation,
  type InventoryReservationBook,
  type InventoryReservationOperation,
} from "./reservations.js";
import type { InventoryScopedReservationEvidence } from "./stock-scope.js";

/** Claim evidence requested for one signed stock pool. */
interface InventoryStockClaimsForPoolInput {
  /** Exact item revision whose lifecycle evidence is relevant. */
  readonly revisionId: string;
  /** Current signed positions whose exact holds are needed. */
  readonly positions: readonly InventoryStockPosition[];
  /** Authority time used to select the applicable lifecycle state. */
  readonly atEpochMs: number;
  /** Exclude broad claims when only position-bound hold evidence is needed. */
  readonly exactHoldsOnly: boolean;
}

/** One exact binding retained at its position posting. */
interface InventoryExactClaimPosting {
  /** Immutable full lifecycle row; complete claim authority stays in the reservation book. */
  readonly reservation: InventoryReservation;
  /** The single normalized allocation belonging to this position. */
  readonly allocation: InventoryReservationAllocation;
}

/** Matching postings collected once for one scoped claim result. */
interface InventorySelectedClaimPostings {
  /** Immutable lifecycle facts shared by this claim's postings. */
  readonly reservation: InventoryReservation;
  /** Only allocations encountered through the requested position indexes. */
  readonly allocations: InventoryReservationAllocation[];
}

/** Exact position claims grouped by expiry, with a sorted key list for authority-time reads. */
interface InventoryExactClaimPostings {
  /** Increasing expiry instants; non-expiring claims use the final Infinity bucket. */
  readonly expiries: number[];
  /** Claims sharing one expiry, keyed by their durable reservation identity. */
  readonly byExpiry: Map<number, Map<string, InventoryExactClaimPosting>>;
}

/** Index current exact bindings for stock picking while retaining scoped historical claim lookup. */
export class InventoryStockClaimIndex {
  /** Current exact bindings grouped by position and expiry without discarding past authority-time evidence. */
  private readonly exact = new Map<string, InventoryExactClaimPostings>();
  /** Current broad claims grouped by their frozen revision. */
  private readonly broad = new Map<string, Map<string, InventoryReservation>>();
  /** Two longest-lived current broad claims per revision, enough to exclude one own claim. */
  private readonly broadLeaders = new Map<string, readonly InventoryReservation[]>();
  /** Newest lifecycle occurrence in each revision, used only for time-travel reads. */
  private readonly latestByRevision = new Map<string, number>();
  /** Retained lifecycle history indexed by revision for an explicitly earlier claim time. */
  private readonly historyByRevision = new Map<string, InventoryReservationOperation[]>();

  /** Seed the index when opening a canonical snapshot or publishing an explicit migration. */
  constructor(book: InventoryReservationBook) {
    for (const reservation of Object.values(book.reservations)) this.indexCurrent(reservation, true);
    for (const revisionId of this.broad.keys()) this.refreshBroadLeaders(revisionId);
    for (const operation of Object.values(book.operations)) this.retainHistory(operation);
  }

  /** Change only the affected claim postings at the published world revision. */
  publish(operation: InventoryReservationOperation, previous: InventoryReservation | undefined): void {
    if (previous !== undefined) this.indexCurrent(previous, false);
    this.indexCurrent(operation.reservationAfter, true);
    this.retainHistory(operation);
    const next = operation.reservationAfter;
    if (previous?.allocations.length === 0 || next.allocations.length === 0) {
      // Only an explicit claim action changes these representatives. Stock writes never scan this book.
      this.refreshBroadLeaders(next.itemRevisionId);
    }
  }

  /** Resolve the relevant exact holds and revision-wide broad indicator at the queried time. */
  forPool({
    revisionId, positions, atEpochMs, exactHoldsOnly,
  }: InventoryStockClaimsForPoolInput): readonly InventoryScopedReservationEvidence[] {
    // Without positions, no exact hold can match. Broad claims can still matter in an empty pool.
    if (exactHoldsOnly && positions.length === 0) return [];
    if (atEpochMs < (this.latestByRevision.get(revisionId) ?? -Infinity)) {
      // Historical replay is confined to the requested revision and uses the retained lifecycle order.
      const latest = new Map<string, InventoryReservationOperation>();
      for (const operation of this.historyByRevision.get(revisionId) ?? []) {
        if (operation.reservationAfter.lastChangedAtEpochMs > atEpochMs) continue;
        const prior = latest.get(operation.reservationId);
        if (prior === undefined || prior.lifecycleSequence < operation.lifecycleSequence) {
          latest.set(operation.reservationId, operation);
        }
      }
      const positionIds = new Set<string>();
      for (const position of positions) {
        positionIds.add(inventoryStockPositionIdentity(position.key));
      }
      const reservations: InventoryScopedReservationEvidence[] = [];
      for (const { reservationAfter: reservation } of latest.values()) {
        if (reservation.status !== InventoryReservationStatus.Active) continue;
        if (reservation.allocations.length === 0) {
          if (!exactHoldsOnly) reservations.push(reservation);
          continue;
        }
        if (reservation.expiresAtEpochMs !== undefined && reservation.expiresAtEpochMs <= atEpochMs) continue;
        const allocations: InventoryReservationAllocation[] = [];
        for (const allocation of reservation.allocations) {
          if (positionIds.has(inventoryStockPositionIdentity(allocation.position))) allocations.push(allocation);
        }
        if (allocations.length > 0) reservations.push(scopedReservationEvidence(reservation, allocations));
      }
      return reservations;
    }
    const reservations: InventoryScopedReservationEvidence[] = exactHoldsOnly
      ? [] : [...(this.broadLeaders.get(revisionId) ?? [])];
    /** Aggregate matching bindings once per claim without revisiting its other allocations. */
    const selected = new Map<string, InventorySelectedClaimPostings>();
    for (const position of positions) {
      // The selector can reach several revisions, but this claim read addresses one exact revision.
      if (position.key.itemRevisionId !== revisionId) continue;
      const postings = this.exact.get(inventoryStockPositionIdentity(position.key));
      if (postings === undefined) continue;
      for (let index = firstInventoryClaimExpiryAfter(postings.expiries, atEpochMs); index < postings.expiries.length; index += 1) {
        // Index writes keep each sorted expiry key and its nonempty bucket together.
        for (const [id, { reservation, allocation }] of postings.byExpiry.get(postings.expiries[index]!)!) {
          const claim = selected.get(id);
          if (claim === undefined) selected.set(id, { reservation, allocations: [allocation] });
          else claim.allocations.push(allocation);
        }
      }
    }
    for (const { reservation, allocations } of selected.values()) {
      reservations.push(scopedReservationEvidence(reservation, allocations));
    }
    return reservations;
  }

  /** Retain the two furthest expiries to answer a broad-presence query without unrelated claim reads. */
  private refreshBroadLeaders(revisionId: string): void {
    const leaders: InventoryReservation[] = [];
    for (const reservation of this.broad.get(revisionId)?.values() ?? []) {
      const expiry = reservation.expiresAtEpochMs ?? Infinity;
      const first = leaders[0];
      if (first === undefined || expiry > (first.expiresAtEpochMs ?? Infinity)) {
        leaders.unshift(reservation);
        if (leaders.length > 2) leaders.pop();
      } else {
        const second = leaders[1];
        if (second === undefined || expiry > (second.expiresAtEpochMs ?? Infinity)) leaders[1] = reservation;
      }
    }
    if (leaders.length > 0) this.broadLeaders.set(revisionId, leaders);
    else this.broadLeaders.delete(revisionId);
  }

  /** Keep the exact historical operation, without constructing a second claim book. */
  private retainHistory(operation: InventoryReservationOperation): void {
    const { itemRevisionId, lastChangedAtEpochMs } = operation.reservationAfter;
    let operations = this.historyByRevision.get(itemRevisionId);
    if (operations === undefined) {
      operations = [];
      this.historyByRevision.set(itemRevisionId, operations);
    }
    operations.push(operation);
    if (lastChangedAtEpochMs > (this.latestByRevision.get(itemRevisionId) ?? -Infinity)) {
      this.latestByRevision.set(itemRevisionId, lastChangedAtEpochMs);
    }
  }

  /** Add or remove one active row from exactly its current postings. */
  private indexCurrent(reservation: InventoryReservation, add: boolean): void {
    if (reservation.status !== InventoryReservationStatus.Active) return;
    if (reservation.allocations.length === 0) {
      updateStockClaimMembership(this.broad, reservation.itemRevisionId, reservation, add);
      return;
    }
    const expiry = reservation.expiresAtEpochMs ?? Infinity;
    for (const allocation of reservation.allocations) {
      const positionId = inventoryStockPositionIdentity(allocation.position);
      let postings = this.exact.get(positionId);
      if (postings === undefined) {
        if (!add) continue;
        postings = { expiries: [], byExpiry: new Map() };
        this.exact.set(positionId, postings);
      }
      let bucket = postings.byExpiry.get(expiry);
      if (add) {
        if (bucket === undefined) {
          bucket = new Map();
          postings.byExpiry.set(expiry, bucket);
          postings.expiries.splice(firstInventoryClaimExpiryAfter(postings.expiries, expiry), 0, expiry);
        }
        bucket.set(reservation.reservationId, { reservation, allocation });
      } else if (bucket !== undefined) {
        bucket.delete(reservation.reservationId);
        if (bucket.size === 0) {
          postings.byExpiry.delete(expiry);
          postings.expiries.splice(firstInventoryClaimExpiryAfter(postings.expiries, expiry) - 1, 1);
          if (postings.expiries.length === 0) this.exact.delete(positionId);
        }
      }
    }
  }
}

/** Publish lifecycle evidence and matched immutable holds without claiming to be a full reservation. */
function scopedReservationEvidence(
  reservation: InventoryReservation,
  allocations: InventoryReservationAllocation[],
): InventoryScopedReservationEvidence {
  return {
    reservationId: reservation.reservationId,
    itemRevisionId: reservation.itemRevisionId,
    status: reservation.status,
    createdAtEpochMs: reservation.createdAtEpochMs,
    lastChangedAtEpochMs: reservation.lastChangedAtEpochMs,
    ...(reservation.expiresAtEpochMs === undefined ? {} : { expiresAtEpochMs: reservation.expiresAtEpochMs }),
    ...(reservation.statusAtEpochMs === undefined ? {} : { statusAtEpochMs: reservation.statusAtEpochMs }),
    allocations,
  };
}

/** Update one broad-claim posting and retire its empty revision key on closure. */
function updateStockClaimMembership(
  index: Map<string, Map<string, InventoryReservation>>,
  key: string,
  reservation: InventoryReservation,
  add: boolean
): void {
  const existing = index.get(key);
  if (add) {
    if (existing === undefined) index.set(key, new Map([[reservation.reservationId, reservation]]));
    else existing.set(reservation.reservationId, reservation);
  } else if (existing !== undefined) {
    existing.delete(reservation.reservationId);
    if (existing.size === 0) index.delete(key);
  }
}


/** Find the first expiry strictly after a query time, also the insertion boundary for a new expiry. */
function firstInventoryClaimExpiryAfter(expiries: readonly number[], atEpochMs: number): number {
  let low = 0;
  let high = expiries.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (expiries[middle]! <= atEpochMs) low = middle + 1;
    else high = middle;
  }
  return low;
}
