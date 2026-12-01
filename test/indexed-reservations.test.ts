import { describe, expect, it, vi } from "vitest";
import { createInventoryOnce, InventoryAllocationMethod, InventoryDeficitPolicy, InventoryReservationFeasibilityStatus, InventoryReservationStatus, parseQuantity, stockAmount } from "../src/index.js";
import { createInMemoryInventoryDurableStorage } from "../src/storage-api.js";
import { canonicalForwardingStorage, createTabletCatalog, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

describe("indexed ordinary reservation lifecycle", () => {
  it("publishes, consumes and exactly replays without materializing a world", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    let now = time1;
    const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage,
      clock: { nowEpochMs: () => now }, deficitPolicy: InventoryDeficitPolicy.Record });
    await inventory.stock.receiveMany({ operationId: "receive", occurredAtEpochMs: time0, lines: [
      { to: loosePosition("a"), amount: stockAmount("5", "piece") },
      { to: loosePosition("b"), amount: stockAmount("5", "piece") },
    ] });
    vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("ordinary reservation materialized world"));
    const input = { operationId: "reserve", reservationId: "claim", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["a", "b"] },
      requested: parseQuantity("2", "piece"), createdAtEpochMs: time1 };
    const reserved = await inventory.reservations.reserve(input);
    await inventory.reservations.refine({ operationId: "refine", reservationId: "claim",
      selector: { itemId: "item-a", placementNodeIds: ["a"] }, occurredAtEpochMs: time1 });
    await inventory.reservations.allocateByPolicy({ operationId: "allocate", reservationId: "claim",
      method: InventoryAllocationMethod.Fifo, occurredAtEpochMs: time1 });
    now = time3;
    const consumed = await inventory.reservations.consumeAllocated({ operationId: "consume", reservationId: "claim", occurredAtEpochMs: time2 });
    expect(consumed.reservation.status).toBe(InventoryReservationStatus.Consumed);
    expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["a"] }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("3", "piece"));
    const replayed = await inventory.reservations.reserve(input);
    expect(replayed).toMatchObject({ receipt: reserved.receipt, replayed: true, reservation: { status: InventoryReservationStatus.Consumed } });
    expect(await inventory.read.reservation("claim")).toEqual(consumed.reservation);
    await expect(inventory.reservations.reserve({ ...input, requested: parseQuantity("3", "piece") })).rejects.toThrow("changed intent");
    expect((await inventory.read.reservationFeasibility()).status).toBe(InventoryReservationFeasibilityStatus.Feasible);
    const availability = await inventory.read.availability({ itemId: "item-a", placementNodeIds: ["a"] });
    expect(availability.revisions[0]?.physicalOnHand.primary.quantity).toEqual(parseQuantity("3", "piece"));
    expect(availability.reservationFeasibility.status).toBe(InventoryReservationFeasibilityStatus.Feasible);
  });

  it.each([false, true])("admits a disjoint claim while reporting the existing shortage (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage,
      clock: { nowEpochMs: () => time3 }, deficitPolicy: InventoryDeficitPolicy.Record });
    await inventory.stock.receiveMany({ operationId: "receive", occurredAtEpochMs: time0, lines: [
      { to: loosePosition("a"), amount: stockAmount("1", "piece") },
      { to: loosePosition("b"), amount: stockAmount("2", "piece") },
    ] });
    await inventory.reservations.reserve({ operationId: "reserve-a", reservationId: "a", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["a"] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
    await inventory.stock.issue({ operationId: "loss", occurredAtEpochMs: time2, from: loosePosition("a"), amount: stockAmount("1", "piece") });
    const result = await inventory.reservations.reserve({ operationId: "reserve-b", reservationId: "b", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["b"] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time3 });
    expect(result.reservation.status).toBe(InventoryReservationStatus.Active);
    const report = await inventory.read.reservationFeasibility();
    expect(report.status).toBe(InventoryReservationFeasibilityStatus.Shortage);
    expect(report.groups[0]?.shortage).toEqual(parseQuantity("1", "piece"));
    if (!canonical) vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("rich availability materialized world"));
    const availability = await inventory.read.availability({ itemId: "item-a", placementNodeIds: ["b"] });
    expect(availability.revisions[0]?.physicalOnHand.primary.quantity).toEqual(parseQuantity("2", "piece"));
    expect(availability.reservationFeasibility).toEqual(report);
  });
});
