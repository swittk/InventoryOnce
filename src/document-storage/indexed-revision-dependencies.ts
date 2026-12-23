import { InventoryOnceStateRecordKind as Kind } from './record-contract.js';
import type { InventoryRevisionDependencies } from '../storage-api.js';
import { InventoryOnceIndexedState } from './indexed-state.js';

/** Read current revision blockers through compact memberships and exact current rows; the caller fences the head. */
export class InventoryOnceIndexedRevisionDependencies {
  /** Use the same native current-row reader repaired by the owning adapter. */
  constructor(
    /** Exact state rows; this helper keeps no cross-attempt result cache. */
    private readonly state: InventoryOnceIndexedState
  ) {}

  /** Read the three raw-status dependency families for one frozen item revision, without a time cut. */
  async read(itemRevisionId: string): Promise<InventoryRevisionDependencies> {
    const [reservations, counts, transfers] = await Promise.all([
      this.currentRows<InventoryRevisionDependencies['reservations'][number]>(
        Kind.ReservationRevisionDependency,
        Kind.Reservation,
        itemRevisionId
      ),
      this.currentRows<InventoryRevisionDependencies['counts'][number]>(
        Kind.CountRevisionDependency,
        Kind.Count,
        itemRevisionId
      ),
      this.currentRows<InventoryRevisionDependencies['transfers'][number]>(
        Kind.TransferRevisionDependency,
        Kind.Transfer,
        itemRevisionId
      ),
    ]);
    return { reservations, counts, transfers };
  }

  /** Hydrate only current identities reached through the requested revision's membership bucket. */
  private async currentRows<T>(
    membershipKind: Kind,
    recordKind: Kind,
    itemRevisionId: string
  ): Promise<readonly T[]> {
    const memberships = await this.state.facts({
      recordKind: membershipKind,
      itemRevisionIds: [itemRevisionId],
    });
    // These JSON strings were written by the shared current-row publication helpers.
    const ids = memberships.map(/** Decode the exact selected payload before projecting it. */ (membership) => JSON.parse(membership.payloadJson) as string);
    const rows = await this.state.factsByKeys(recordKind, ids);
    return rows.map(/** Decode the exact selected payload before projecting it. */ (row, index) => {
      // A concurrent close can invalidate this read; the caller retries only after a changed head.
      if (row === undefined)
        throw new Error(
          'InventoryOnce revision dependency references a missing current row: ' +
            recordKind +
            ' ' +
            ids[index]
        );
      // The current core row is a serialized storage boundary, not a second app model.
      return JSON.parse(row.payloadJson) as T;
    });
  }
}
