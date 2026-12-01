import { describe, expect, it, vi } from "vitest";
import { createInventoryOnce, InventoryAllocationMethod, InventoryDeficitPolicy, InventoryReservationFeasibilityStatus, InventoryReservationStatus, parseQuantity, stockAmount } from "../src/index.js";
import { createInMemoryInventoryDurableStorage, InventoryReservationQuerySelection,
  inventoryReservationExactEvidencePostings, inventoryReservationExactEvidenceForPool,
  type InventorySegmentedStockPlanningCapability } from "../src/storage-api.js";
import { InMemoryInventoryReservationIndex } from "../src/reservation-index.js";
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

  it("reports native availability contention without materializing a world", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage,
      clock: { nowEpochMs: () => time3 }, deficitPolicy: InventoryDeficitPolicy.Record });
    await inventory.stock.receive({ operationId: "availability-initial", occurredAtEpochMs: time0,
      to: loosePosition("selected"), amount: stockAmount("10", "piece") });
    const selector = { itemId: "item-a", itemRevisionIds: ["item-a-v2"], placementNodeIds: ["selected"] };
    /** The protocol permits asynchronous reads, so each captured pool can race a real publication. */
    const poolReader: InventorySegmentedStockPlanningCapability = storage;
    const originalRead = storage.readSegmentedStockPool.bind(storage);
    let publications = 0;
    const pool = vi.spyOn(poolReader, "readSegmentedStockPool").mockImplementation(async (input) => {
      const selected = originalRead(input);
      publications += 1;
      await inventory.stock.receive({ operationId: "availability-race-" + publications, occurredAtEpochMs: time1,
        to: loosePosition("unrelated"), amount: stockAmount("1", "piece") });
      return selected;
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Availability materialized the whole world."));
    try {
      await expect(inventory.read.availability(selector, time2))
        .rejects.toThrow("Inventory availability could not read one current publication fence.");
      expect(publications).toBe(8);
      expect(world).not.toHaveBeenCalled();
    } finally {
      pool.mockRestore();
      world.mockRestore();
    }
    const stable = await inventory.read.availability(selector, time2);
    expect(stable.revisions[0]?.physicalOnHand.primary.quantity).toEqual(parseQuantity("10", "piece"));
    expect(stable.reservationFeasibility.status).toBe(InventoryReservationFeasibilityStatus.Feasible);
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
  it("reads the same physical cut without resolving discarded claim evidence", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage,
      clock: { nowEpochMs: () => time2 }, deficitPolicy: InventoryDeficitPolicy.Record });
    await inventory.stock.receive({ operationId: "physical-stock", occurredAtEpochMs: time0,
      to: loosePosition("a"), amount: stockAmount("10", "piece") });
    await inventory.reservations.reserve({ operationId: "physical-exact", reservationId: "exact", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
    await inventory.reservations.allocateByPolicy({ operationId: "physical-allocate", reservationId: "exact",
      method: InventoryAllocationMethod.Fifo, occurredAtEpochMs: time1 });
    await inventory.reservations.reserve({ operationId: "physical-broad", reservationId: "broad", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
    const request = { selector: { itemId: "item-a", placementNodeIds: ["a"] }, itemRevisionId: "item-a-v2", reservationAtEpochMs: time1 };
    const before = storage.readSegmentedStockPool(request);
    const head = await storage.readSegmentedStockHead();
    expect(before.reservations.map(({ reservationId }) => reservationId)).toEqual(["broad", "exact"]);
    const claimRead = vi.spyOn(InMemoryInventoryReservationIndex.prototype, "forPool").mockImplementation(() => {
      throw new Error("physical-only pool queried claim evidence");
    });
    const readPool = vi.spyOn(storage, "readSegmentedStockPool");
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("physical-only pool materialized world"));
    try {
      expect(storage.readSegmentedStockPool({ ...request, physicalOnly: true }))
        .toEqual({ positions: before.positions, reservations: [] });
      expect(await storage.readSegmentedStockHead()).toEqual(head);
      readPool.mockClear();
      await inventory.reservations.reserve({ operationId: "physical-new", reservationId: "new", itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a" }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time2 });
      expect(readPool.mock.calls.length).toBeGreaterThan(0);
      expect(readPool.mock.calls.every(([input]) => input.physicalOnly === true)).toBe(true);
      expect(claimRead).not.toHaveBeenCalled();
      expect(world).not.toHaveBeenCalled();
    } finally {
      world.mockRestore();
      readPool.mockRestore();
      claimRead.mockRestore();
    }
  });

  it("selects latest exact holds and two distinct active broad identities at every lifecycle cut", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    let now = time0;
    const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage,
      clock: { nowEpochMs: () => now }, deficitPolicy: InventoryDeficitPolicy.Record });
    await inventory.stock.receiveMany({ operationId: "temporal-stock", occurredAtEpochMs: time0, lines: [
      { to: loosePosition("a"), amount: stockAmount("20", "piece") },
      { to: loosePosition("b"), amount: stockAmount("20", "piece") },
    ] });
    await inventory.stock.receive({ operationId: "other-revision-stock", occurredAtEpochMs: time0,
      to: loosePosition("a"), itemRevisionId: "item-a-v1", amount: stockAmount("20", "piece") });
    /** Publish real broad claims, with the clock following each occurrence. */
    const reserve = async (reservationId: string, createdAtEpochMs: number, placementNodeId?: string, expiresAtEpochMs?: number) => {
      now = createdAtEpochMs;
      return inventory.reservations.reserve({ operationId: `reserve-${reservationId}`, reservationId, itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a", ...(placementNodeId === undefined ? {} : { placementNodeIds: [placementNodeId] }) },
        requested: parseQuantity("1", "piece"), createdAtEpochMs,
        ...(expiresAtEpochMs === undefined ? {} : { expiresAtEpochMs }) });
    };
    now = time1;
    await inventory.reservations.reserve({ operationId: "reserve-other-revision", reservationId: "other-revision", itemRevisionId: "item-a-v1",
      selector: { itemId: "item-a", itemRevisionIds: ["item-a-v1"] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
    await reserve("a", time1);
    await inventory.reservations.refine({ operationId: "refine-a-once", reservationId: "a",
      selector: { itemId: "item-a", placementNodeIds: ["a", "b"] }, occurredAtEpochMs: time1 });
    await inventory.reservations.refine({ operationId: "refine-a-twice", reservationId: "a",
      selector: { itemId: "item-a", placementNodeIds: ["a"] }, occurredAtEpochMs: time1 });
    await reserve("b", time1);
    now = time1 + 1;
    await inventory.reservations.allocateByPolicy({ operationId: "allocate-a", reservationId: "a",
      method: InventoryAllocationMethod.Fifo, occurredAtEpochMs: now });
    await inventory.reservations.refine({ operationId: "refine-b", reservationId: "b",
      selector: { itemId: "item-a", placementNodeIds: ["b"] }, occurredAtEpochMs: now });
    await reserve("c", time1 + 2, "b", time1 + 4);
    await reserve("e", time1 + 2, "b");
    now = time1 + 3;
    await inventory.reservations.release({ operationId: "release-a", reservationId: "a", occurredAtEpochMs: now });
    await inventory.reservations.release({ operationId: "release-b", reservationId: "b", occurredAtEpochMs: now });
    now = time1 + 4;
    await inventory.reservations.expire({ operationId: "expire-c", reservationId: "c", occurredAtEpochMs: now });
    await reserve("d", time1 + 5, "b");
    /** Read the bounded diagnostic after all later lifecycle changes are already published. */
    const broadAt = (atEpochMs: number) => storage.querySegmentedReservations({
      selection: InventoryReservationQuerySelection.BroadRepresentatives, itemRevisionId: "item-a-v2", atEpochMs,
    }).operations;
    expect(broadAt(time1).map(({ operationId }) => operationId)).toEqual(["refine-a-twice", "reserve-b"]);
    expect(broadAt(time1 + 1).map(({ reservationId }) => reservationId)).toEqual(["b"]);
    const representatives = broadAt(time1 + 2);
    expect(representatives).toHaveLength(2);
    expect(new Set(representatives.map(({ reservationId }) => reservationId)).size).toBe(2);
    expect(representatives.every(({ reservationAfter }) => reservationAfter.allocations.length === 0)).toBe(true);
    expect(representatives.map(({ reservationId }) => reservationId)).toEqual(
      representatives.map(({ reservationId }) => reservationId).sort());
    expect(broadAt(time1 + 2)).toEqual(representatives);
    expect(broadAt(time1 + 3).map(({ reservationId }) => reservationId)).toEqual(["c", "e"]);
    expect(broadAt(time1 + 4).map(({ reservationId }) => reservationId)).toEqual(["e"]);
    expect(broadAt(time1 + 5).map(({ reservationId }) => reservationId)).toEqual(["d", "e"]);
    const position = { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "a" };
    const exact = storage.querySegmentedReservations({ selection: InventoryReservationQuerySelection.ExactAllocations,
      positions: [{ position, ancestry: ["a"] }, { position, ancestry: ["a"] }], atEpochMs: time1 + 2 });
    expect(exact.operations.map(({ operationId }) => operationId)).toEqual(["allocate-a"]);
    const ordinary = storage.querySegmentedReservations({ itemRevisionId: "item-a-v2", atEpochMs: time1 + 2 });
    expect(ordinary.operations.map(({ reservationId }) => reservationId)).toEqual(["a", "b", "c", "e"]);
    expect(storage.querySegmentedReservations({ selection: InventoryReservationQuerySelection.Matching,
      itemRevisionId: "item-a-v2", atEpochMs: time1 + 2 })).toEqual(ordinary);
    const matching = storage.querySegmentedReservations({ positions: [{ position, ancestry: ["a"] }], atEpochMs: time1 + 2 });
    expect(matching.operations.map(({ reservationId }) => reservationId)).toEqual(["a"]);
    const operation = exact.operations[0]!;
    const postings = inventoryReservationExactEvidencePostings(operation);
    expect(postings).toHaveLength(1);
    const evidence = postings[0]!.evidence;
    const compact = inventoryReservationExactEvidenceForPool({ evidence: [evidence, evidence], positions: [position],
      itemRevisionId: "item-a-v2", atEpochMs: time1 + 2 });
    expect(compact).toHaveLength(1);
    expect(compact[0]?.allocations).toEqual(operation.reservationAfter.allocations);
    expect(inventoryReservationExactEvidenceForPool({ evidence: [evidence], positions: [{ ...position, placementNodeId: "b" }],
      itemRevisionId: "item-a-v2", atEpochMs: time1 + 2 })).toEqual([]);
    const pool = storage.readSegmentedStockPool({ selector: { itemId: "item-a", placementNodeIds: ["a"] },
      itemRevisionId: "item-a-v2", reservationAtEpochMs: time1 + 2 });
    expect(pool.reservations.filter(({ allocations }) => allocations.length > 0)).toEqual(compact);
    expect(pool.reservations.filter(({ allocations }) => allocations.length === 0)).toHaveLength(2);
  });

});
