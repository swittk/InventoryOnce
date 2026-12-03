import { describe, expect, it, vi } from "vitest";
import {
  InventoryAllocationMethod,
  InventoryDeficitPolicy,
  InventoryOptionalIdentityConstraintKind,
  InventoryReservationFeasibilityStatus,
  InventoryStockWhereaboutsState,
  inventoryStockSelector,
  parseQuantity,
  stockAmount,
} from "../src/index.js";
import { createInMemoryInventoryDurableStorage } from "../src/storage-api.js";
import {
  createTestInventory,
  loosePosition,
  time0,
  time1,
  time2,
  time3,
} from "./test-fixtures.js";

/** Use-by between the allocation time and the availability-read time. */
const useByBetweenTime1AndTime2 = 1787563800000;
/** Lot expiry safely after every test time. */
const farFutureExpiry = 1819065600000;

/** Read one revision summary or fail instead of hiding a test setup error. */
async function currentAvailability(
  inventory: ReturnType<typeof createTestInventory>,
  atEpochMs: number
) {
  const summary = await inventory.read.availability(
    inventoryStockSelector("item-a", {
      itemRevisionIds: ["item-a-v2"],
      withinPlacementNodeIds: ["store"],
    }),
    atEpochMs
  );
  const revision = summary.revisions[0];
  if (revision === undefined) {
    throw new Error(
      "Availability test lost its current item revision summary."
    );
  }
  return { summary, revision };
}

describe("truthful native availability read model", () => {
  it("separates physical, expired, exact-allocation, and broad-claim facts", async () => {
    // Mutable instant driving the injected clock across this availability scenario.
    let recordedAtEpochMs = time1;
    const inventory = createTestInventory(undefined, undefined, {
      nowEpochMs: () => recordedAtEpochMs,
    });
    await inventory.stock.receiveMany({
      operationId: "availability-receive-lots",
      occurredAtEpochMs: time0,
      lines: [
        {
          to: loosePosition("store", { lotId: "USABLE" }),
          amount: stockAmount("5", "piece"),
          lot: { expiresAtEpochMs: farFutureExpiry },
        },
        {
          to: loosePosition("OPENED", {
            lotId: "EXPIRED",
          }),
          amount: stockAmount("3", "piece"),
          lot: { expiresAtEpochMs: farFutureExpiry },
          placementNode: {
            category: "opened-vial",
            openedAtEpochMs: time0,
            useByEpochMs: useByBetweenTime1AndTime2,
          },
        },
      ],
    });
    await inventory.placement.move({
      operationId: "place-opened-vial-in-store",
      occurredAtEpochMs: time0,
      nodeId: "OPENED",
      into: "store",
    });
    await inventory.reservations.reserve({
      reservationId: "usable-exact",
      operationId: "reserve-usable-exact",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", lotIds: ["USABLE"] },
      requested: parseQuantity("2", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.allocateByPolicy({
      operationId: "allocate-usable-exact",
      reservationId: "usable-exact",
      occurredAtEpochMs: time1,
      method: InventoryAllocationMethod.Fifo,
    });
    await inventory.reservations.reserve({
      reservationId: "expired-exact",
      operationId: "reserve-expired-exact",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", lotIds: ["EXPIRED"] },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.allocateByPolicy({
      operationId: "allocate-expired-exact",
      reservationId: "expired-exact",
      occurredAtEpochMs: time1,
      method: InventoryAllocationMethod.Fifo,
    });
    await inventory.reservations.reserve({
      reservationId: "broad-claim",
      operationId: "reserve-broad",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", withinPlacementNodeIds: ["store"] },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    recordedAtEpochMs = time3;

    const { summary, revision } = await currentAvailability(inventory, time2);
    expect(revision.onHand.primary.quantity.amountMinor).toBe(8);
    expect(revision.usableOnHand.primary.quantity.amountMinor).toBe(5);
    expect(revision.expiredOnHand.primary.quantity.amountMinor).toBe(3);
    expect(revision.exactlyAllocatedUsable.amountMinor).toBe(2);
    expect(revision.exactlyAllocatedExpired.amountMinor).toBe(1);
    expect(revision.unallocatedUsablePhysical.amountMinor).toBe(3);
    expect(revision.broadRequested.amountMinor).toBe(1);
    expect(revision.broadReservationIds).toEqual(["broad-claim"]);
    expect(revision.unbackedExactlyAllocated.amountMinor).toBe(0);
    expect(summary.reservationFeasibility.status).toBe(
      InventoryReservationFeasibilityStatus.Shortage
    );

    const byLot = new Map(
      revision.positions.map(
        /** Key exact position availability by lot for focused assertions. */
        (position) => [position.position.key.lotId, position]
      )
    );
    expect(byLot.get("USABLE")).toMatchObject({
      expired: false,
      exactlyAllocated: { amountMinor: 2, unit: "piece" },
      exactAllocationReservationIds: ["usable-exact"],
      unallocatedUsablePhysical: { amountMinor: 3, unit: "piece" },
    });
    expect(byLot.get("EXPIRED")).toMatchObject({
      expired: true,
      effectiveUseByEpochMs: useByBetweenTime1AndTime2,
      exactlyAllocated: { amountMinor: 1, unit: "piece" },
      exactAllocationReservationIds: ["expired-exact"],
      unallocatedUsablePhysical: { amountMinor: 0, unit: "piece" },
    });
  });

  it("separates recorded deficit from physical and burdens exact-lot availability", async () => {
    const inventory = createTestInventory(
      undefined,
      undefined,
      undefined,
      InventoryDeficitPolicy.Record
    );
    await inventory.stock.issue({
      operationId: "availability-record-deficit",
      occurredAtEpochMs: time0,
      from: loosePosition("store", { lotId: "__untracked__" }),
      amount: stockAmount("5", "piece"),
    });
    await inventory.stock.receive({
      operationId: "availability-receive-positive",
      occurredAtEpochMs: time1,
      to: loosePosition("store", { lotId: "POSITIVE" }),
      amount: stockAmount("10", "piece"),
    });

    const exact = await inventory.read.availability(
      inventoryStockSelector("item-a", {
        itemRevisionIds: ["item-a-v2"],
        placementNodeIds: ["store"],
        lotIds: ["POSITIVE"],
      }),
      time2
    );
    const exactRevision = exact.revisions[0];
    if (exactRevision === undefined) throw new Error("Missing exact revision.");
    expect(exactRevision.onHand.primary.quantity.amountMinor).toBe(5);
    expect(exactRevision.physicalOnHand.primary.quantity.amountMinor).toBe(10);
    expect(exactRevision.deficit.primary.quantity.amountMinor).toBe(5);
    expect(
      exactRevision.usablePhysicalOnHand.primary.quantity.amountMinor
    ).toBe(10);
    expect(exactRevision.usableOnHand.primary.quantity.amountMinor).toBe(5);
    expect(exactRevision.unallocatedUsablePhysical.amountMinor).toBe(5);
    expect(exactRevision.positions).toMatchObject([
      {
        isDeficit: false,
        unallocatedUsablePhysical: { amountMinor: 5 },
      },
    ]);

    const broad = await currentAvailability(inventory, time2);
    const deficitPosition = broad.revision.positions.find(
      /** Select the explicit recorded-deficit row from broad availability. */
      (position) => position.isDeficit
    );
    expect(deficitPosition).toMatchObject({
      position: { key: { lotId: "__untracked__" } },
      deficitMeasurements: { primary: { quantity: { amountMinor: 5 } } },
      unallocatedUsablePhysical: { amountMinor: 0 },
    });
  });

  it("keeps detached recorded deficit separate from unrelated placed deficit", async () => {
    const inventory = createTestInventory(undefined, undefined, undefined, InventoryDeficitPolicy.Record);
    await inventory.stock.receive({
      operationId: "avail-absent-receive", occurredAtEpochMs: time0,
      to: loosePosition("store-a"), amount: stockAmount("2", "piece"),
    });
    await inventory.stock.detach({
      operationId: "avail-absent-detach", occurredAtEpochMs: time1,
      from: loosePosition("store-a"), amount: stockAmount("2", "piece"),
    });
    const detached = (await inventory.read.whereabouts())[0]?.currentPositions[0];
    if (detached === undefined) throw new Error("Expected detached position.");
    await inventory.stock.issue({
      operationId: "avail-absent-overissue", occurredAtEpochMs: time2,
      from: detached.key, amount: stockAmount("5", "piece"),
    });
    await inventory.stock.issue({
      operationId: "avail-placed-shortage", occurredAtEpochMs: time3,
      from: loosePosition("store-b"), amount: stockAmount("7", "piece"),
    });
    /** Read one revision under exact placement-presence or wildcard selection. */
    const read = async (kind?: InventoryOptionalIdentityConstraintKind) =>
      inventory.read.availability(
        inventoryStockSelector("item-a", {
          itemRevisionIds: ["item-a-v2"],
          ...(kind === undefined ? {} : { placement: { kind } }),
        }),
        time3
      );
    const absent = (await read(InventoryOptionalIdentityConstraintKind.Absent)).revisions[0];
    const present = (await read(InventoryOptionalIdentityConstraintKind.Present)).revisions[0];
    const broad = (await read()).revisions[0];
    expect(absent?.deficit.primary.quantity.amountMinor).toBe(3);
    expect(absent?.onHand.primary.quantity.amountMinor).toBe(-3);
    expect(present?.deficit.primary.quantity.amountMinor).toBe(7);
    expect(broad?.deficit.primary.quantity.amountMinor).toBe(10);
  });

  it("scopes recorded deficit to the selected whereabouts identities and states", async () => {
    const inventory = createTestInventory(
      undefined,
      undefined,
      undefined,
      InventoryDeficitPolicy.Record
    );
    await inventory.stock.receive({
      operationId: "whereabouts-deficit-receive-a",
      occurredAtEpochMs: time0,
      to: loosePosition("cohort-a-source"),
      amount: stockAmount("2", "piece"),
    });
    await inventory.stock.detach({
      operationId: "whereabouts-deficit-detach-a",
      occurredAtEpochMs: time1,
      from: loosePosition("cohort-a-source"),
      amount: stockAmount("2", "piece"),
    });
    const detached = (await inventory.read.whereabouts())[0]?.currentPositions[0];
    const detachedId = detached?.key.whereaboutsId;
    if (detached === undefined || detachedId === undefined) {
      throw new Error("Expected first detached whereabouts cohort.");
    }
    await inventory.stock.issue({
      operationId: "whereabouts-deficit-overissue-a",
      occurredAtEpochMs: time2,
      from: detached.key,
      amount: stockAmount("5", "piece"),
    });

    await inventory.stock.receive({
      operationId: "whereabouts-deficit-receive-b",
      occurredAtEpochMs: time0,
      to: loosePosition("cohort-b-source"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.stock.detach({
      operationId: "whereabouts-deficit-detach-b",
      occurredAtEpochMs: time1,
      from: loosePosition("cohort-b-source"),
      amount: stockAmount("1", "piece"),
    });
    const second = (await inventory.read.whereabouts()).flatMap(
      /** Locate the newly detached cohort without assuming read order. */
      (cohort) => cohort.currentPositions
    ).find(
      (position) =>
        position.key.whereaboutsId !== detachedId &&
        position.key.whereaboutsState === InventoryStockWhereaboutsState.Detached
    );
    const missingId = second?.key.whereaboutsId;
    if (second === undefined || missingId === undefined) {
      throw new Error("Expected second detached whereabouts cohort.");
    }
    await inventory.stock.markMissing({
      operationId: "whereabouts-deficit-mark-missing-b",
      occurredAtEpochMs: time2,
      from: second.key,
      amount: stockAmount("1", "piece"),
    });
    const missing = (await inventory.read.whereabouts({
      whereaboutsIds: [missingId],
    }))[0]?.currentPositions[0];
    if (missing === undefined) {
      throw new Error("Expected second missing whereabouts cohort.");
    }
    await inventory.stock.issue({
      operationId: "whereabouts-deficit-overissue-b",
      occurredAtEpochMs: time3,
      from: missing.key,
      amount: stockAmount("8", "piece"),
    });
    await inventory.stock.issue({
      operationId: "whereabouts-deficit-placed-shortage",
      occurredAtEpochMs: time3,
      from: loosePosition("other-placed-stock"),
      amount: stockAmount("11", "piece"),
    });

    /** Read only the recorded deficit on the active item revision for one selector. */
    const deficitFor = async (
      constraints: Parameters<typeof inventoryStockSelector>[1]
    ): Promise<number | undefined> => {
      const result = await inventory.read.availability(
        inventoryStockSelector("item-a", {
          itemRevisionIds: ["item-a-v2"],
          ...constraints,
        }),
        time3
      );
      return result.revisions[0]?.deficit.primary.quantity.amountMinor;
    };
    expect(await deficitFor({ whereaboutsIds: [detachedId] })).toBe(3);
    expect(await deficitFor({ whereaboutsIds: [missingId] })).toBe(7);
    expect(await deficitFor({
      whereaboutsIds: [detachedId, missingId],
    })).toBe(10);
    expect(await deficitFor({
      whereaboutsStates: [InventoryStockWhereaboutsState.Detached],
    })).toBe(3);
    expect(await deficitFor({
      whereaboutsStates: [InventoryStockWhereaboutsState.Missing],
    })).toBe(7);
    expect(await deficitFor({
      whereaboutsIds: [detachedId, missingId],
      whereaboutsStates: [InventoryStockWhereaboutsState.Missing],
    })).toBe(7);
    expect(await deficitFor({
      whereabouts: { kind: InventoryOptionalIdentityConstraintKind.Present },
    })).toBe(10);
    expect(await deficitFor({
      whereabouts: { kind: InventoryOptionalIdentityConstraintKind.Absent },
    })).toBe(11);
    expect(await deficitFor({})).toBe(21);
  });

  it("attributes one location deficit once across exact-lot availability rows", async () => {
    const inventory = createTestInventory(
      undefined,
      undefined,
      undefined,
      InventoryDeficitPolicy.Record
    );
    await inventory.stock.issue({
      operationId: "availability-record-multilot-deficit",
      occurredAtEpochMs: time0,
      from: loosePosition("store", { lotId: "__untracked__" }),
      amount: stockAmount("5", "piece"),
    });
    await inventory.stock.receiveMany({
      operationId: "availability-receive-multilot-positive",
      occurredAtEpochMs: time1,
      lines: [
        {
          to: loosePosition("store", { lotId: "A-FIRST" }),
          amount: stockAmount("4", "piece"),
        },
        {
          to: loosePosition("store", { lotId: "B-SECOND" }),
          amount: stockAmount("6", "piece"),
        },
      ],
    });

    const first = await inventory.read.availability(
      inventoryStockSelector("item-a", {
        itemRevisionIds: ["item-a-v2"],
        placementNodeIds: ["store"],
        lotIds: ["A-FIRST"],
      }),
      time2
    );
    const firstRevision = first.revisions[0];
    if (firstRevision === undefined)
      throw new Error("Missing first lot revision.");
    expect(firstRevision.physicalOnHand.primary.quantity.amountMinor).toBe(4);
    expect(firstRevision.deficit.primary.quantity.amountMinor).toBe(4);
    expect(firstRevision.usableDeficit.primary.quantity.amountMinor).toBe(4);
    expect(firstRevision.onHand.primary.quantity.amountMinor).toBe(0);
    expect(firstRevision.usableOnHand.primary.quantity.amountMinor).toBe(0);
    expect(firstRevision.unallocatedUsablePhysical.amountMinor).toBe(0);

    const second = await inventory.read.availability(
      inventoryStockSelector("item-a", {
        itemRevisionIds: ["item-a-v2"],
        placementNodeIds: ["store"],
        lotIds: ["B-SECOND"],
      }),
      time2
    );
    const secondRevision = second.revisions[0];
    if (secondRevision === undefined)
      throw new Error("Missing second lot revision.");
    expect(secondRevision.physicalOnHand.primary.quantity.amountMinor).toBe(6);
    expect(secondRevision.deficit.primary.quantity.amountMinor).toBe(1);
    expect(secondRevision.usableDeficit.primary.quantity.amountMinor).toBe(1);
    expect(secondRevision.onHand.primary.quantity.amountMinor).toBe(5);
    expect(secondRevision.usableOnHand.primary.quantity.amountMinor).toBe(5);
    expect(secondRevision.unallocatedUsablePhysical.amountMinor).toBe(5);

    const broad = await currentAvailability(inventory, time2);
    expect(broad.revision.physicalOnHand.primary.quantity.amountMinor).toBe(10);
    expect(broad.revision.deficit.primary.quantity.amountMinor).toBe(5);
    expect(broad.revision.onHand.primary.quantity.amountMinor).toBe(5);
  });

  it("reports exact allocations whose physical positions disappeared", async () => {
    const inventory = createTestInventory(undefined, undefined, {
      nowEpochMs: () => time3,
    });
    await inventory.stock.receive({
      operationId: "receive-unbacked-position",
      occurredAtEpochMs: time0,
      to: loosePosition("store", { lotId: "MISSING" }),
      amount: stockAmount("1", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "unbacked-claim",
      operationId: "reserve-unbacked",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", lotIds: ["MISSING"] },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.allocateByPolicy({
      operationId: "allocate-unbacked",
      reservationId: "unbacked-claim",
      occurredAtEpochMs: time1,
      method: InventoryAllocationMethod.Fifo,
    });
    await inventory.stock.scrap({
      operationId: "physically-destroy-unbacked",
      occurredAtEpochMs: time2,
      from: loosePosition("store", { lotId: "MISSING" }),
      amount: stockAmount("1", "piece"),
      reason: "The allocated piece was physically destroyed.",
    });

    const { summary, revision } = await currentAvailability(inventory, time3);
    expect(revision.onHand.primary.quantity.amountMinor).toBe(0);
    expect(revision.positions).toEqual([]);
    expect(revision.unbackedExactlyAllocated.amountMinor).toBe(1);
    expect(revision.unbackedReservationIds).toEqual(["unbacked-claim"]);
    expect(summary.reservationFeasibility.status).toBe(
      InventoryReservationFeasibilityStatus.Shortage
    );
  });

  it("adds exact allocations across several usable positions once each", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receiveMany({
      operationId: "receive-several-allocation-rows",
      occurredAtEpochMs: time0,
      lines: [
        {
          to: loosePosition("store", { lotId: "ALLOC-A" }),
          amount: stockAmount("4", "piece"),
        },
        {
          to: loosePosition("store", { lotId: "ALLOC-B" }),
          amount: stockAmount("5", "piece"),
        },
      ],
    });
    await inventory.reservations.reserve({
      reservationId: "allocation-a",
      operationId: "reserve-allocation-a",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", lotIds: ["ALLOC-A"] },
      requested: parseQuantity("2", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.allocateByPolicy({
      operationId: "allocate-allocation-a",
      reservationId: "allocation-a",
      occurredAtEpochMs: time1,
      method: InventoryAllocationMethod.Fifo,
    });
    await inventory.reservations.reserve({
      reservationId: "allocation-b",
      operationId: "reserve-allocation-b",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", lotIds: ["ALLOC-B"] },
      requested: parseQuantity("3", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.allocateByPolicy({
      operationId: "allocate-allocation-b",
      reservationId: "allocation-b",
      occurredAtEpochMs: time1,
      method: InventoryAllocationMethod.Fifo,
    });

    const { revision } = await currentAvailability(inventory, time2);
    expect(revision.exactlyAllocatedUsable.amountMinor).toBe(5);
    expect(revision.unallocatedUsablePhysical.amountMinor).toBe(4);
  });
});

/** A diagnostic head failure must preserve the original public scoped-read failure. */
it("preserves the availability pool error when its head probe also fails", async () => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createTestInventory(storage);
  await inventory.stock.receive({ operationId: "availability-error-stock", to: loosePosition("availability-error"),
    amount: stockAmount("3", "piece"), occurredAtEpochMs: time0 });
  const input = { selector: { itemId: "item-a", itemRevisionIds: ["item-a-v2"], placementNodeIds: ["availability-error"] }, atEpochMs: time1 };
  /** The same ordinary public read succeeds before adapter failures are introduced. */
  const before = await inventory.read.scoped(input);
  expect(before.revisions).toHaveLength(1);
  const poolError = new Error("Availability pool read failed.");
  const diagnosticError = new Error("Availability diagnostic head read failed.");
  const nativeHead = storage.readSegmentedStockHead.bind(storage);
  let headReads = 0;
  /** The opening head is genuine; only the later diagnostic read fails. */
  const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => {
    headReads += 1;
    if (headReads === 1) return nativeHead();
    throw diagnosticError;
  });
  const pool = vi.spyOn(storage, "readSegmentedStockPool").mockRejectedValue(poolError);
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Availability failure requested the whole world."));
  try {
    await expect(inventory.read.scoped(input)).rejects.toBe(poolError);
    expect(pool).toHaveBeenCalledTimes(1);
    expect(head).toHaveBeenCalledTimes(2);
    expect(world).not.toHaveBeenCalled();
  } finally { world.mockRestore(); pool.mockRestore(); head.mockRestore(); }
  expect(await inventory.read.scoped(input)).toEqual(before);
});
