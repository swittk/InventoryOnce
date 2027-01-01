import { describe, expect, it, vi } from "vitest";
import { createInventoryOnce, defineInventoryCatalog, defineScalarInventoryItem, defineScalarInventoryPackaging, packageAmount, InventoryAllocationMethod, InventoryDeficitPolicy, InventoryReservationFeasibilityStatus, InventoryReservationStatus, parseQuantity, scalarInventoryMeasurements, stockAmount } from "../src/index.js";
import { createInMemoryInventoryDurableStorage, InventoryDurableOperationState, InventoryReservationQuerySelection,
  inventoryReservationExactEvidencePostings, inventoryReservationExactEvidenceForPool,
  type InventorySegmentedStockPlanningCapability } from "../src/storage-api.js";
import { InMemoryInventoryReservationIndex } from "../src/reservation-index.js";
import { inventoryReservationCompetitionBookForPositions, inventoryReservationsAt } from "../src/reservations.js";
import * as availabilityRules from "../src/availability.js";
import * as measurementRules from "../src/measurements.js";
import * as canonicalRules from "../src/canonical.js";
import * as selectorRules from "../src/selectors.js";
import * as stockScopeRules from "../src/stock-scope.js";
import { InventoryReservationFeasibilityLimitError } from "../src/reservation-feasibility-limit.js";
import { planInventoryReservationBindingInPool, resolveAllocationItemAndSelector } from "../src/picking.js";
import { inventoryStorageSupportsSegmentedReservations, type InventorySegmentedReservationStorageCapability } from "../src/reservation-storage.js";
import { canonicalForwardingStorage, createTabletCatalog, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

/** Count advances of the real cut-count iterators without counting the separate candidate traversals. */
function observeReservationPostingCounts<Result>({ query }: {
  /** Execute one synchronous query against the genuine native reservation index. */
  readonly query: () => Result;
}): { result: Result; advances: number } {
  const countIterators = new WeakSet<object>();
  let advances = 0;
  const nativeSet = Map.prototype.set;
  /** Unknown is confined to observation of heterogeneous native Map values. */
  const retain = vi.spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
    if (typeof value === "object" && value !== null && "count" in value && typeof value.count === "number" &&
        "intervals" in value && typeof value.intervals === "object" && value.intervals !== null && "next" in value.intervals) {
      countIterators.add(value.intervals);
    }
    return nativeSet.call(this, key, value);
  });
  /** The common native generator prototype is used only to observe next calls on captured count iterators. */
  const generatorPrototype: Generator<unknown, unknown, unknown> = Object.getPrototypeOf(Object.getPrototypeOf((function* () { yield undefined; })()));
  const nativeNext = generatorPrototype.next;
  const next = vi.spyOn(generatorPrototype, "next").mockImplementation(function (this: Generator<unknown, unknown, unknown>, ...args: [] | [unknown]) {
    const result = nativeNext.apply(this, args);
    if (countIterators.has(this) && !result.done) advances += 1;
    return result;
  });
  try { return { result: query(), advances }; }
  finally { next.mockRestore(); retain.mockRestore(); }
}

describe("indexed ordinary reservation lifecycle", () => {
  it.each([["reserve", "head"], ["feasibility", "head"], ["availability", "head"], ["reserve", "operation"]] as const)("preserves %s failure when the diagnostic %s read fails", async (operation, probe) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({
      /** Established receipt and claim schema. */
      catalog: createTabletCatalog(),
      /** Native dependency reads are independently fallible. */
      storage,
      /** Claim and current reads share one cut. */
      clock: {
        /** Deterministic durable observation time. */
        nowEpochMs: () => time3,
      },
    });
    await inventory.stock.receive({
      /** Establish genuine backing for the selected claim. */
      operationId: "diagnostic-reservation-stock",
      /** Supply precedes admission. */
      occurredAtEpochMs: time0,
      /** Ordinary physical row in the fixture item namespace. */
      to: loosePosition("store"),
      /** The one-piece claim is otherwise feasible. */
      amount: stockAmount("2", "piece"),
    });

    /** Retain the accepted publication before a dependency read fails. */
    const before = storage.readSegmentedStockHead();
    const planningError = new Error("Selected dependency read failed.");
    const probeError = new Error("Diagnostic publication head failed.");
    /** Only the selected diagnostic after dependency failure rejects. */
    let dependencyFailed = false;
    let diagnosticReads = 0;
    const readHead = storage.readSegmentedStockHead.bind(storage);
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => {
      if (dependencyFailed && probe === "head") { diagnosticReads += 1; throw probeError; }
      return readHead();
    });

    const readOperation = storage.readOperation.bind(storage);
    const operationRead = vi.spyOn(storage, "readOperation").mockImplementation((operationId) => {
      if (dependencyFailed && probe === "operation") { diagnosticReads += 1; throw probeError; }
      return readOperation(operationId);
    });
    const dependency = vi.spyOn(storage, "querySegmentedReservations").mockImplementation(() => {
      dependencyFailed = true;
      throw planningError;
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Diagnostic recovery requested a world."));
    try {
      await expect(operation === "reserve" ? inventory.reservations.reserve({
        /** Failed planning must not retain this operation. */
        operationId: "diagnostic-reservation",
        /** Stable identity of the otherwise valid claim. */
        reservationId: "diagnostic-claim",
        /** Exact schema of the received supply. */
        itemRevisionId: "item-a-v2",
        /** Keep admission within the supplied placement. */
        selector: {
          /** Actual received item. */
          itemId: "item-a",
          /** Ordinary direct stock scope. */
          placementNodeIds: ["store"],
        },
        /** Exact demand covered by the real stock. */
        requested: parseQuantity("1", "piece"),
        /** Admit at the current reader cut. */
        createdAtEpochMs: time3,
      }) : operation === "feasibility" ? inventory.read.reservationFeasibility()
        : inventory.read.availability({
          /** Current selected item. */
          itemId: "item-a",
          /** Same placement as the mutation control. */
          placementNodeIds: ["store"],
        })).rejects.toBe(planningError);
      expect(dependency).toHaveBeenCalledTimes(1);
      expect(diagnosticReads).toBe(1);
      expect(world).not.toHaveBeenCalled();
    } finally {
      world.mockRestore(); dependency.mockRestore(); head.mockRestore(); operationRead.mockRestore();
    }
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(await storage.readOperation("diagnostic-reservation")).toBeUndefined();
  });


  it("reads exact holds across rebind, equal-time, expiry and release cuts", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    /** Keep actual publication time aligned with each lifecycle occurrence. */
    let now = time0;
    const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage,
      clock: { nowEpochMs: () => now }, deficitPolicy: InventoryDeficitPolicy.Record });
    await inventory.stock.receiveMany({ operationId: "rebind-stock", occurredAtEpochMs: time0, lines: [
      { to: loosePosition("a"), amount: stockAmount("4", "piece") },
      { to: loosePosition("b"), amount: stockAmount("4", "piece") },
    ] });
    /** Both reads must keep exact binding history while ordinary native work stays bounded. */
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Exact rebind queried the complete world."));
    /** Publish an exact binding through the public lifecycle owner. */
    const bind = ({ reservationId, placementNodeId, operationId }: {
      /** Existing logical claim being rebound. */
      readonly reservationId: string;
      /** Physical destination of this exact allocation. */
      readonly placementNodeId: string;
      /** Immutable lifecycle operation identity, including equal-time replacements. */
      readonly operationId: string;
    }) =>
      inventory.reservations.allocate({
        /** Distinguish each immutable allocation fact, including equal-time replacements. */
        operationId,
        /** Existing claim whose binding changes. */
        reservationId,
        /** Real allocation occurrence; equal instants still retain publication order. */
        occurredAtEpochMs: now,
        /** Bind one piece at the exact selected position. */
        allocations: [{
          /** Complete immutable stock identity for this allocation. */
          position: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId },
          /** Exact reserved quantity. */
          quantity: parseQuantity("1", "piece"),
        }],
      });
    /** Compare complete holds on both readers and the exact temporal index's winning operation identities. */
    const expectHolds = ({
      placementNodeId, atEpochMs, reservationIds, operationIds,
    }: {
      /** Complete direct placement whose exact holds are inspected. */
      readonly placementNodeId: string;
      /** Historical or current occurrence cut of the same retained lifecycle. */
      readonly atEpochMs: number;
      /** Expected claim identities, distinct from their immutable allocation operations. */
      readonly reservationIds: readonly string[];
      /** Expected winning immutable allocation facts at this exact cut. */
      readonly operationIds: readonly string[];
    }) => {
      /** Both read routes inspect this complete exact stock identity. */
      const position = {
        /** Keep the originally received item. */
        itemId: "item-a",
        /** Exact allocations cannot reinterpret the retained item revision. */
        itemRevisionId: "item-a-v2",
        /** Select the direct placement named by this assertion. */
        placementNodeId,
      };
      /** The interval index returns immutable winning operations at the requested cut. */
      const exact = storage.querySegmentedReservations({
        /** Query exact binding facts rather than broad representatives. */
        selection: InventoryReservationQuerySelection.ExactAllocations,
        /** Keep the complete selected physical identity and direct ancestry together. */
        positions: [{
          /** The allocation must address this complete stock key. */
          position,
          /** The direct placement is its own selected ancestry root. */
          ancestry: [placementNodeId],
        }],
        /** Resolve the latest eligible lifecycle row at the requested cut. */
        atEpochMs,
      });
      expect(exact.operations.map(
        /** Equal allocation quantities cannot substitute for the latest eligible immutable binding fact. */
        (operation) => operation.operationId,
      ).sort()).toEqual([...operationIds].sort());
      /** Keep exact allocation quantities alongside their stable claim identities. */
      const expectedHolds = reservationIds.map(
        /** Every retained exact hold must preserve both its selected identity and one-piece amount. */
        (reservationId) => ({
          /** Stable claim identity expected to hold this exact row. */
          reservationId,
          /** Complete expected binding keeps quantity and physical identity inseparable. */
          allocations: [{
            /** Use the actual selected immutable stock key. */
            position,
            /** Every admitted claim in this fixture binds exactly one piece. */
            quantity: parseQuantity("1", "piece"),
          }],
        }));
      expect(exact.operations.map(
        /** Inspect the actual latest eligible allocation, including equal-time replacement quantities. */
        ({ operationId, reservationId, reservationAfter }) => ({
          /** Bind the winning immutable operation to its own claim and allocations. */
          operationId,
          /** Compare the winning immutable fact's stable claim identity. */
          reservationId,
          /** Inspect its actual complete allocation vector. */
          allocations: reservationAfter.allocations,
        }))
        .sort(
          /** Stable claim order permits direct comparison of both complete hold vectors. */
          (left, right) => left.reservationId.localeCompare(right.reservationId))).toEqual(expectedHolds.map(
            /** Each fixture pair names the exact immutable operation that owns this hold. */
            (hold, index) => ({
              /** Preserve the complete expected claim and allocation vector. */
              ...hold,
              /** Reject swapped operation identities even when both quantities are equal. */
              operationId: operationIds[index],
            }),
          ));
      /** Compact pool reads must agree with full temporal allocation queries. */
      const pool = storage.readSegmentedStockPool({
        /** Select the same direct physical pool used by the full interval query. */
        selector: {
          /** Keep the original received item. */
          itemId: "item-a",
          /** Preserve the exact direct placement requested by this assertion. */
          placementNodeIds: [placementNodeId],
        },
        /** Bind the compact read to the same immutable item schema. */
        itemRevisionId: "item-a-v2",
        /** Match the full temporal query's occurrence cut. */
        reservationAtEpochMs: atEpochMs,
      });
      expect(pool.reservations.filter(
        /** Broad representatives do not contribute exact physical holds. */
        ({ allocations }) => allocations.length > 0).map(
        /** The compact physical-pool route must retain the same complete exact allocations. */
        ({ reservationId, allocations }) => ({
          /** Keep the stable claim identity from compact evidence. */
          reservationId,
          /** Compare its full physical binding and quantity. */
          allocations,
        }))
        .sort(
          /** Stable claim order permits direct comparison of both complete hold vectors. */
          (left, right) => left.reservationId.localeCompare(right.reservationId))).toEqual(expectedHolds);
    };
    now = time1;
    for (const reservationId of ["expires", "releases"]) {
      await inventory.reservations.reserve({
        operationId: "reserve-" + reservationId, reservationId, itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a", placementNodeIds: ["a", "b"] }, requested: parseQuantity("1", "piece"),
        createdAtEpochMs: now, ...(reservationId === "expires" ? { expiresAtEpochMs: time3 } : {}),
      });
      await bind({ reservationId, placementNodeId: "a", operationId: "first-" + reservationId });
    }
    now = time2;
    await bind({ reservationId: "expires", placementNodeId: "b", operationId: "rebind-expires" });
    await bind({ reservationId: "releases", placementNodeId: "b", operationId: "rebind-releases" });
    expectHolds({
      /** Direct placement whose complete holds are compared. */
      placementNodeId: "a",
      /** Occurrence cut selecting the winning retained lifecycle fact. */
      atEpochMs: time2 - 1,
      /** Expected claim identities in the exact hold set. */
      reservationIds: ["expires", "releases"],
      /** Exact immutable allocation operations responsible for those claims. */
      operationIds: ["first-expires", "first-releases"],
    });
    expectHolds({
      /** Direct placement whose complete holds are compared. */
      placementNodeId: "b",
      /** Occurrence cut selecting the winning retained lifecycle fact. */
      atEpochMs: time2 - 1,
      /** Expected claim identities in the exact hold set. */
      reservationIds: [],
      /** Exact immutable allocation operations responsible for those claims. */
      operationIds: [],
    });
    expectHolds({
      /** Direct placement whose complete holds are compared. */
      placementNodeId: "a",
      /** Occurrence cut selecting the winning retained lifecycle fact. */
      atEpochMs: time2,
      /** Expected claim identities in the exact hold set. */
      reservationIds: [],
      /** Exact immutable allocation operations responsible for those claims. */
      operationIds: [],
    });
    expectHolds({
      /** Direct placement whose complete holds are compared. */
      placementNodeId: "b",
      /** Occurrence cut selecting the winning retained lifecycle fact. */
      atEpochMs: time2,
      /** Expected claim identities in the exact hold set. */
      reservationIds: ["expires", "releases"],
      /** Exact immutable allocation operations responsible for those claims. */
      operationIds: ["rebind-expires", "rebind-releases"],
    });
    await bind({ reservationId: "releases", placementNodeId: "a", operationId: "equal-time-rebind" });
    expectHolds({
      /** Direct placement whose complete holds are compared. */
      placementNodeId: "a",
      /** Occurrence cut selecting the winning retained lifecycle fact. */
      atEpochMs: time2,
      /** Expected claim identities in the exact hold set. */
      reservationIds: ["releases"],
      /** Exact immutable allocation operations responsible for those claims. */
      operationIds: ["equal-time-rebind"],
    });
    expectHolds({
      /** Direct placement whose complete holds are compared. */
      placementNodeId: "b",
      /** Occurrence cut selecting the winning retained lifecycle fact. */
      atEpochMs: time2,
      /** Expected claim identities in the exact hold set. */
      reservationIds: ["expires"],
      /** Exact immutable allocation operations responsible for those claims. */
      operationIds: ["rebind-expires"],
    });
    now = time3;
    expect((await inventory.read.reservation("expires"))?.status).toBe(InventoryReservationStatus.Active);
    expectHolds({
      /** Direct placement whose complete holds are compared. */
      placementNodeId: "b",
      /** Occurrence cut selecting the winning retained lifecycle fact. */
      atEpochMs: time3 - 1,
      /** Expected claim identities in the exact hold set. */
      reservationIds: ["expires"],
      /** Exact immutable allocation operations responsible for those claims. */
      operationIds: ["rebind-expires"],
    });
    expectHolds({
      /** Direct placement whose complete holds are compared. */
      placementNodeId: "b",
      /** Occurrence cut selecting the winning retained lifecycle fact. */
      atEpochMs: time3,
      /** Expected claim identities in the exact hold set. */
      reservationIds: [],
      /** Exact immutable allocation operations responsible for those claims. */
      operationIds: [],
    });
    await inventory.reservations.release({ operationId: "terminal-release", reservationId: "releases", occurredAtEpochMs: now });
    expectHolds({
      /** Direct placement whose complete holds are compared. */
      placementNodeId: "a",
      /** Occurrence cut selecting the winning retained lifecycle fact. */
      atEpochMs: time3 - 1,
      /** Expected claim identities in the exact hold set. */
      reservationIds: ["releases"],
      /** Exact immutable allocation operations responsible for those claims. */
      operationIds: ["equal-time-rebind"],
    });
    expectHolds({
      /** Direct placement whose complete holds are compared. */
      placementNodeId: "a",
      /** Occurrence cut selecting the winning retained lifecycle fact. */
      atEpochMs: time3,
      /** Expected claim identities in the exact hold set. */
      reservationIds: [],
      /** Exact immutable allocation operations responsible for those claims. */
      operationIds: [],
    });
    expectHolds({
      /** Direct placement whose complete holds are compared. */
      placementNodeId: "a",
      /** Occurrence cut selecting the winning retained lifecycle fact. */
      atEpochMs: time1,
      /** Expected claim identities in the exact hold set. */
      reservationIds: ["expires", "releases"],
      /** Exact immutable allocation operations responsible for those claims. */
      operationIds: ["first-expires", "first-releases"],
    });
    expectHolds({
      /** Direct placement whose complete holds are compared. */
      placementNodeId: "b",
      /** Occurrence cut selecting the winning retained lifecycle fact. */
      atEpochMs: time1,
      /** Expected claim identities in the exact hold set. */
      reservationIds: [],
      /** Exact immutable allocation operations responsible for those claims. */
      operationIds: [],
    });
    expect(world).not.toHaveBeenCalled();
  });

  it("publishes, consumes and exactly replays without materializing a world", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    /** Control recording time separately from the consume command's earlier physical occurrence. */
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
    const consumeInput = { operationId: "consume", reservationId: "claim", occurredAtEpochMs: time2 };
    const consumed = await inventory.reservations.consumeAllocated(consumeInput);
    const consumedHead = storage.readSegmentedStockHead();
    /** Observe both the consumed row and its untouched peer before any exact retry can run. */
    const consumedPositions = await inventory.read.positions({ itemId: "item-a" });
    expect(consumedPositions).toEqual([
      { key: { ...loosePosition("a"), itemRevisionId: "item-a-v2" }, measurements: scalarInventoryMeasurements("pieces", parseQuantity("3", "piece")) },
      { key: { ...loosePosition("b"), itemRevisionId: "item-a-v2" }, measurements: scalarInventoryMeasurements("pieces", parseQuantity("5", "piece")) },
    ]);
    expect(consumed.reservation.status).toBe(InventoryReservationStatus.Consumed);
    expect(await inventory.read.reservation("claim")).toEqual(consumed.reservation);
    const replayedConsumption = await inventory.reservations.consumeAllocated(consumeInput);
    expect(replayedConsumption).toMatchObject({ replayed: true, receipt: consumed.receipt, reservation: consumed.reservation });
    expect(consumed.event).toBeDefined();
    expect(replayedConsumption.event).toEqual(consumed.event);
    expect(storage.readSegmentedStockHead()).toEqual(consumedHead);
    expect(await inventory.read.positions({ itemId: "item-a" })).toEqual(consumedPositions);
    expect(await inventory.read.reservation("claim")).toEqual(consumed.reservation);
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
    /** Count competing writes published after a pool read so each captured fence becomes stale. */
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

  it("reads availability of one lot without loading pools of other revisions", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const options = { catalog: createTabletCatalog(), clock: { nowEpochMs: () => time2 }, deficitPolicy: InventoryDeficitPolicy.Record };
    const inventory = createInventoryOnce({ ...options, storage });
    await inventory.stock.receive({ operationId: "other-revision", occurredAtEpochMs: time0,
      to: loosePosition("a"), itemRevisionId: "item-a-v1", amount: stockAmount("20", "piece") });
    await inventory.stock.receive({ operationId: "selected-lot", occurredAtEpochMs: time0,
      to: loosePosition("a", { lotId: "selected" }), amount: stockAmount("3", "piece") });
    await inventory.stock.issue({ operationId: "sibling-debt", occurredAtEpochMs: time1, from: loosePosition("a"), amount: stockAmount("1", "piece") });
    const selector = { itemId: "item-a", lotIds: ["selected"] };
    const expected = await createInventoryOnce({ ...options, storage: canonicalForwardingStorage(storage) }).read.availability(selector);
    const readPool = vi.spyOn(storage, "readSegmentedStockPool");
    expect(await inventory.read.availability(selector)).toEqual(expected);
    expect(readPool.mock.calls.map(([input]) => input.selector.itemRevisionIds ?? input.itemRevisionId)).toEqual([["item-a-v2"]]);
    readPool.mockRestore();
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
    /** Named occurrence and selection for one real broad lifecycle claim. */
    interface ReservationLifecycleSeed {
      /** Stable claim identity, also used to derive its distinct reserve operation. */
      readonly reservationId: string;
      /** Physical occurrence followed by the fixture's durable clock. */
      readonly createdAtEpochMs: number;
      /** Optional direct placement; absence keeps the claim broad across both bins. */
      readonly placementNodeId?: string;
      /** Optional inclusive expiry boundary independent of placement selection. */
      readonly expiresAtEpochMs?: number;
    }
    /** Publish real broad claims, with the clock following each occurrence. */
    const reserve = async ({ reservationId, createdAtEpochMs, placementNodeId, expiresAtEpochMs }: ReservationLifecycleSeed) => {
      now = createdAtEpochMs;
      return inventory.reservations.reserve({
        /** Keep each public reserve call independently replayable. */
        operationId: "reserve-" + reservationId,
        /** Retain the requested lifecycle identity. */
        reservationId,
        /** Every fixture claim uses the same exact immutable item definition. */
        itemRevisionId: "item-a-v2",
        /** Select the named direct bin only when the fixture asks for one. */
        selector: {
          /** The current revision belongs to this fixture item. */
          itemId: "item-a",
          ...(placementNodeId === undefined ? {} : {
            /** A named placement narrows the broad claim to one real bin. */
            placementNodeIds: [placementNodeId],
          }),
        },
        /** One piece makes every selected lifecycle contribution independently visible. */
        requested: parseQuantity("1", "piece"),
        /** Preserve the supplied physical creation cut. */
        createdAtEpochMs,
        ...(expiresAtEpochMs === undefined ? {} : {
          /** Expiry may be supplied without a placement restriction. */
          expiresAtEpochMs,
        }),
      });
    };
    now = time1;
    await inventory.reservations.reserve({ operationId: "reserve-other-revision", reservationId: "other-revision", itemRevisionId: "item-a-v1",
      selector: { itemId: "item-a", itemRevisionIds: ["item-a-v1"] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
    await reserve({
      /** Identify the first broad claim. */
      reservationId: "a",
      /** Create both initial broad claims at the same cut. */
      createdAtEpochMs: time1,
    });
    await inventory.reservations.refine({ operationId: "refine-a-once", reservationId: "a",
      selector: { itemId: "item-a", placementNodeIds: ["a", "b"] }, occurredAtEpochMs: time1 });
    await inventory.reservations.refine({ operationId: "refine-a-twice", reservationId: "a",
      selector: { itemId: "item-a", placementNodeIds: ["a"] }, occurredAtEpochMs: time1 });
    await reserve({
      /** Identify the second broad claim. */
      reservationId: "b",
      /** Share the initial lifecycle cut with claim a. */
      createdAtEpochMs: time1,
    });
    now = time1 + 1;
    await inventory.reservations.allocateByPolicy({ operationId: "allocate-a", reservationId: "a",
      method: InventoryAllocationMethod.Fifo, occurredAtEpochMs: now });
    await inventory.reservations.refine({ operationId: "refine-b", reservationId: "b",
      selector: { itemId: "item-a", placementNodeIds: ["b"] }, occurredAtEpochMs: now });
    await reserve({
      /** Identify the claim whose inclusive expiry is queried. */
      reservationId: "c",
      /** Start after a has received its exact hold. */
      createdAtEpochMs: time1 + 2,
      /** Keep this broad claim in the second real bin. */
      placementNodeId: "b",
      /** Expire exactly at the later query boundary. */
      expiresAtEpochMs: time1 + 4,
    });
    await reserve({
      /** Retain a nonexpiring broad peer beside c. */
      reservationId: "e",
      /** Publish the peer at the same physical cut. */
      createdAtEpochMs: time1 + 2,
      /** Share the second real bin with c. */
      placementNodeId: "b",
    });
    now = time1 + 3;
    await inventory.reservations.release({ operationId: "release-a", reservationId: "a", occurredAtEpochMs: now });
    await inventory.reservations.release({ operationId: "release-b", reservationId: "b", occurredAtEpochMs: now });
    expect((await inventory.read.reservation("c"))?.status).toBe(InventoryReservationStatus.Active);
    expect(storage.querySegmentedReservations({ itemRevisionId: "item-a-v2", atEpochMs: time1 + 3 }).operations.map(({ reservationId }) => reservationId)).toContain("c");
    expect(storage.querySegmentedReservations({ itemRevisionId: "item-a-v2", atEpochMs: time1 + 4 }).operations.map(({ reservationId }) => reservationId)).not.toContain("c");
    now = time1 + 4;
    await inventory.reservations.expire({ operationId: "expire-c", reservationId: "c", occurredAtEpochMs: now });
    await reserve({
      /** Add the final broad claim after c expires. */
      reservationId: "d",
      /** Keep the final query cut distinct. */
      createdAtEpochMs: time1 + 5,
      /** Select the second real bin. */
      placementNodeId: "b",
    });
    /** Read the bounded diagnostic after all later lifecycle changes are already published. */
    const broadAt = (atEpochMs: number) => storage.querySegmentedReservations({
      selection: InventoryReservationQuerySelection.BroadRepresentatives, itemRevisionId: "item-a-v2", atEpochMs,
    }).operations;
    expect(broadAt(time1).map(({ operationId }) => operationId)).toEqual(["refine-a-twice", "reserve-b"]);
    expect(broadAt(time1 + 1).map(({ reservationId }) => reservationId)).toEqual(["b"]);
    const representatives = broadAt(time1 + 2);
    expect(representatives).toHaveLength(2);
    for (const { reservationId } of representatives) expect(["b", "c", "e"]).toContain(reservationId);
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
    /** The exact query must expose its one required allocation operation. */
    const operation = exact.operations[0];
    if (operation === undefined) throw new Error("Missing exact allocation operation.");
    /** Compact evidence must retain the operation's one selected position. */
    const postings = inventoryReservationExactEvidencePostings(operation);
    expect(postings).toHaveLength(1);
    /** Narrow the required posting before reading its exact allocation payload. */
    const posting = postings[0];
    if (posting === undefined) throw new Error("Missing exact allocation posting.");
    /** Duplicate input evidence must still collapse to the same exact hold. */
    const evidence = posting.evidence;
    const compact = inventoryReservationExactEvidenceForPool({ evidence: [evidence, evidence], positions: [position],
      itemRevisionId: "item-a-v2", atEpochMs: time1 + 2 });
    expect(compact).toHaveLength(1);
    expect(compact[0]?.allocations).toEqual(operation.reservationAfter.allocations);
    expect(inventoryReservationExactEvidenceForPool({ evidence: [evidence], positions: [{ ...position, placementNodeId: "b" }],
      itemRevisionId: "item-a-v2", atEpochMs: time1 + 2 })).toEqual([]);
    const pool = storage.readSegmentedStockPool({ selector: { itemId: "item-a", placementNodeIds: ["a"] },
      itemRevisionId: "item-a-v2", reservationAtEpochMs: time1 + 2 });
    expect(pool.reservations.filter(({ allocations }) => allocations.length > 0)).toEqual(compact);
    /** Compact broad evidence must retain two different eligible claims, not duplicate one claim. */
    const broadIds = pool.reservations.filter(
      /** Separate active broad claims from the exact allocation evidence checked above. */
      ({ allocations }) => allocations.length === 0,
    ).map(
      /** Compare durable claim identities independently of their equivalent pool shape. */
      ({ reservationId }) => reservationId,
    );
    expect(broadIds).toHaveLength(2);
    expect(new Set(broadIds).size).toBe(2);
    for (const reservationId of broadIds) expect(["b", "c", "e"]).toContain(reservationId);
  });

  it.each([false, true])("keeps subtree policy binding inside its claim while following broad competitors (canonical=%s)", async (canonical) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog: createTabletCatalog(),
      storage: canonical ? canonicalForwardingStorage(storage) : storage,
      clock: { nowEpochMs: () => time3 }, deficitPolicy: InventoryDeficitPolicy.Record });
    for (const nodeId of ["a", "b", "inside-a", "inside-b"]) {
      await inventory.placement.define({ operationId: "define-" + nodeId, nodeId, occurredAtEpochMs: time0,
        placementNode: { acceptsPlacement: true } });
    }
    await inventory.placement.move({ operationId: "place-a", nodeId: "inside-a", into: "a", occurredAtEpochMs: time0 });
    await inventory.placement.move({ operationId: "place-b", nodeId: "inside-b", into: "b", occurredAtEpochMs: time0 });
    await inventory.stock.receive({ operationId: "older-b", to: loosePosition("inside-b"), amount: stockAmount("3", "piece"), occurredAtEpochMs: time0 });
    await inventory.stock.receive({ operationId: "newer-a", to: loosePosition("inside-a"), amount: stockAmount("3", "piece"), occurredAtEpochMs: time1 });
    await inventory.reservations.reserve({ operationId: "broad", reservationId: "broad", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
    await inventory.reservations.reserve({ operationId: "narrow", reservationId: "narrow", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", withinPlacementNodeIds: ["a"] }, requested: parseQuantity("2", "piece"), createdAtEpochMs: time1 });
    const world = canonical ? undefined : vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Subtree binding materialized the world."));
    try {
      const input = { operationId: "bind-narrow", reservationId: "narrow", method: InventoryAllocationMethod.Fifo, occurredAtEpochMs: time2 };
      const bound = await inventory.reservations.allocateByPolicy(input);
      expect(bound.reservation.allocations).toEqual([{
        position: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "inside-a" },
        quantity: parseQuantity("2", "piece"),
      }]);
      expect((await inventory.read.reservationFeasibility(time2)).status).toBe(InventoryReservationFeasibilityStatus.Feasible);
      expect(await inventory.reservations.allocateByPolicy(input)).toMatchObject({ receipt: bound.receipt, replayed: true });
      if (world !== undefined) expect(world).not.toHaveBeenCalled();
    } finally {
      world?.mockRestore();
    }
  });

  it.each([false, true].flatMap(
    /** Compare both supported storage routes with and without the competing claim's outside capacity. */
    (canonical) => [false, true].map((outsideAvailable) => ({ canonical, outsideAvailable }))))(
    "requires outside backing when a subtree binding consumes its full capacity (canonical=$canonical, outside=$outsideAvailable)",
    /** Use only public stock, placement and reservation producers at real record-clock cuts. */
    async ({ canonical, outsideAvailable }) => {
      const storage = createInMemoryInventoryDurableStorage();
      /** Advance publication authority together with each supported physical or lifecycle occurrence. */
      let now = time0;
      const inventory = createInventoryOnce({
        catalog: createTabletCatalog(), storage: canonical ? canonicalForwardingStorage(storage) : storage,
        clock: { nowEpochMs: () => now }, deficitPolicy: InventoryDeficitPolicy.Record,
      });
      for (const nodeId of ["a", "b", "inside-a", "inside-b"]) {
        await inventory.placement.define({ operationId: "outside-define-" + nodeId, nodeId, occurredAtEpochMs: now,
          placementNode: { acceptsPlacement: true } });
      }
      await inventory.placement.move({ operationId: "outside-place-a", nodeId: "inside-a", into: "a", occurredAtEpochMs: now });
      await inventory.placement.move({ operationId: "outside-place-b", nodeId: "inside-b", into: "b", occurredAtEpochMs: now });
      await inventory.stock.receiveMany({ operationId: "outside-stock", occurredAtEpochMs: now, lines: [
        { to: loosePosition("inside-a"), amount: stockAmount("3", "piece") },
        { to: loosePosition("inside-b"), amount: stockAmount("1", "piece") },
      ] });
      now = time1;
      const broad = await inventory.reservations.reserve({
        operationId: "outside-broad", reservationId: "outside-broad", itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a" }, requested: parseQuantity("1", "piece"), createdAtEpochMs: now,
      });
      const narrow = await inventory.reservations.reserve({
        operationId: "outside-narrow", reservationId: "outside-narrow", itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a", withinPlacementNodeIds: ["a"] }, requested: parseQuantity("3", "piece"), createdAtEpochMs: now,
      });
      expect((await inventory.read.reservationFeasibility(now)).status).toBe(InventoryReservationFeasibilityStatus.Feasible);
      now = time2;
      if (!outsideAvailable) {
        // Record mode records the real lost outside supply without inventing a different reservation book.
        await inventory.stock.issue({ operationId: "remove-outside-backing", occurredAtEpochMs: now,
          from: loosePosition("inside-b"), amount: stockAmount("1", "piece") });
      }
      /** All three inside pieces are needed by the narrow claim, so only the outside piece can back its peer. */
      const beforeRows = await inventory.read.positions({ itemId: "item-a" });
      expect(beforeRows.map(
        /** Preserve every physical row and its complete identity in the independent capacity oracle. */
        ({ key, measurements }) => ({ key, quantity: measurements.primary.quantity }))).toEqual([
        { key: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "inside-a" }, quantity: parseQuantity("3", "piece") },
        ...(outsideAvailable ? [{ key: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "inside-b" }, quantity: parseQuantity("1", "piece") }] : []),
      ]);
      const before = storage.readSegmentedStockHead();
      const world = canonical ? undefined : vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Outside-backed subtree binding materialized the world."));
      now = time3;
      const command = { operationId: "bind-outside-narrow", reservationId: "outside-narrow", method: InventoryAllocationMethod.Fifo, occurredAtEpochMs: now };
      try {
        if (outsideAvailable) {
          const bound = await inventory.reservations.allocateByPolicy(command);
          expect(bound.reservation.allocations).toEqual([{
            position: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "inside-a" },
            quantity: parseQuantity("3", "piece"),
          }]);
          expect((await inventory.read.reservationFeasibility(now)).status).toBe(InventoryReservationFeasibilityStatus.Feasible);
          const accepted = storage.readSegmentedStockHead();
          expect(accepted).toEqual({ ...before, worldRevision: before.worldRevision + 1 });
          expect(await inventory.reservations.allocateByPolicy(command)).toEqual({ ...bound, replayed: true });
          expect(storage.readSegmentedStockHead()).toEqual(accepted);
        } else {
          expect((await inventory.read.reservationFeasibility(now)).status).toBe(InventoryReservationFeasibilityStatus.Shortage);
          await expect(inventory.reservations.allocateByPolicy(command)).rejects.toThrow("cannot all be fulfilled simultaneously");
          expect(await storage.readOperation(command.operationId)).toBeUndefined();
          expect(storage.readSegmentedStockHead()).toEqual(before);
          expect(await inventory.read.reservation("outside-narrow")).toEqual(narrow.reservation);
        }
        expect(await inventory.read.reservation("outside-broad")).toEqual(broad.reservation);
        expect(await inventory.read.positions({ itemId: "item-a" })).toEqual(beforeRows);
        if (world !== undefined) expect(world).not.toHaveBeenCalled();
      } finally {
        world?.mockRestore();
      }
    },
  );

  it.each([false, true])("captures empty placement ancestry when refining a subtree (canonical=%s)", async (canonical) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog: createTabletCatalog(),
      storage: canonical ? canonicalForwardingStorage(storage) : storage,
      clock: { nowEpochMs: () => time3 }, deficitPolicy: InventoryDeficitPolicy.Record });
    for (const nodeId of ["a", "b", "stocked", "empty", "outside"]) {
      await inventory.placement.define({ operationId: "define-" + nodeId, nodeId, occurredAtEpochMs: time0,
        placementNode: { acceptsPlacement: true } });
    }
    for (const nodeId of ["stocked", "empty"]) {
      await inventory.placement.move({ operationId: "place-" + nodeId, nodeId, into: "a", occurredAtEpochMs: time0 });
    }
    await inventory.placement.move({ operationId: "place-outside", nodeId: "outside", into: "b", occurredAtEpochMs: time0 });
    await inventory.stock.receive({ operationId: "stock", to: loosePosition("stocked"), amount: stockAmount("3", "piece"), occurredAtEpochMs: time0 });
    await inventory.reservations.reserve({ operationId: "reserve", reservationId: "claim", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", withinPlacementNodeIds: ["a"] }, requested: parseQuantity("2", "piece"), createdAtEpochMs: time1 });
    const world = canonical ? undefined : vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Refinement materialized the world."));
    try {
      const before = storage.readSegmentedStockHead();
      await expect(inventory.reservations.refine({ operationId: "invalid-refine", reservationId: "claim", occurredAtEpochMs: time2,
        selector: { itemId: "item-a", placementNodeIds: ["stocked", "outside"] } })).rejects.toThrow("must narrow");
      expect(storage.readSegmentedStockHead()).toEqual(before);
      const command = { operationId: "refine", reservationId: "claim", occurredAtEpochMs: time2,
        selector: { itemId: "item-a", placementNodeIds: ["stocked", "empty"] } };
      const refined = await inventory.reservations.refine(command);
      expect(refined.reservation.selector.placementNodeIds).toEqual(["empty", "stocked"]);
      expect(refined.reservation.requested).toEqual(parseQuantity("2", "piece"));
      expect(await inventory.reservations.refine(command)).toMatchObject({ receipt: refined.receipt, replayed: true });
      if (world !== undefined) expect(world).not.toHaveBeenCalled();
    } finally {
      world?.mockRestore();
    }
  });

  it("does not read lazy ancestry when binding without a subtree selector", async () => {
    const catalog = createTabletCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => time3 } });
    await inventory.stock.receive({ operationId: "stock", occurredAtEpochMs: time0,
      to: loosePosition("selected"), amount: stockAmount("2", "piece") });
    const selector = { itemId: "item-a", placementNodeIds: ["selected"] };
    const amount = stockAmount("1", "piece");
    const pool = storage.readSegmentedStockPool({ selector, itemRevisionId: "item-a-v2", reservationAtEpochMs: time2 });
    /** Observe only ancestry access; all stock, signed-pool and policy facts remain the real captured values. */
    let ancestryReads = 0;
    const positions = pool.positions.map(
      /** Preserve the captured row while making its optional lazy ancestry access observable. */
      (row) => ({
        /** Retain the actual signed stock and policy evidence without reading the lazy ancestry property. */
        position: row.position,
        ...(row.layerStartedAtEpochMs === undefined ? {} : { layerStartedAtEpochMs: row.layerStartedAtEpochMs }),
        ...(row.effectiveUseByEpochMs === undefined ? {} : { effectiveUseByEpochMs: row.effectiveUseByEpochMs }),
        ...(row.embodiedPlacementNodeId === undefined ? {} : { embodiedPlacementNodeId: row.embodiedPlacementNodeId }),
        /** A direct-placement selector needs no ancestry materialization. */
        get ancestry() { ancestryReads += 1; return row.ancestry; },
      }));
    const planned = planInventoryReservationBindingInPool({ catalog, amount, atEpochMs: time2,
      method: InventoryAllocationMethod.Fifo, selection: resolveAllocationItemAndSelector(catalog, selector, amount, "item-a-v2"),
      pool: { ...pool, positions } });
    expect(planned.shortfall).toEqual(parseQuantity("0", "piece"));
    expect(planned.lines).toHaveLength(1);
    expect(planned.lines[0]?.position.placementNodeId).toBe("selected");
    expect(ancestryReads).toBe(0);
  });

  it.each([false, true])("reallocates FIFO over the declared scope instead of the old binding (canonical=%s)", async (canonical) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog: createTabletCatalog(),
      storage: canonical ? canonicalForwardingStorage(storage) : storage,
      clock: { nowEpochMs: () => time3 }, deficitPolicy: InventoryDeficitPolicy.Record });
    // The oldest stock sorts after the newer stock, so identity order cannot satisfy FIFO.
    await inventory.stock.receive({ operationId: "older-b", to: loosePosition("b"), amount: stockAmount("3", "piece"), occurredAtEpochMs: time0 });
    await inventory.stock.receive({ operationId: "newer-a", to: loosePosition("a"), amount: stockAmount("3", "piece"), occurredAtEpochMs: time1 });
    await inventory.reservations.reserve({ operationId: "reserve", reservationId: "claim", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" }, requested: parseQuantity("2", "piece"), createdAtEpochMs: time1 });
    await inventory.reservations.allocate({ operationId: "bind-a", reservationId: "claim", occurredAtEpochMs: time1,
      allocations: [{ position: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "a" }, quantity: parseQuantity("2", "piece") }] });
    const world = canonical ? undefined : vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Policy reallocation materialized the world."));
    try {
      const input = { operationId: "rebind", reservationId: "claim", method: InventoryAllocationMethod.Fifo, occurredAtEpochMs: time2 };
      const rebound = await inventory.reservations.allocateByPolicy(input);
      expect(rebound.reservation.allocations).toEqual([{
        position: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "b" }, quantity: parseQuantity("2", "piece"),
      }]);
      expect(await inventory.reservations.allocateByPolicy(input)).toMatchObject({ receipt: rebound.receipt, replayed: true });
      if (world !== undefined) expect(world).not.toHaveBeenCalled();
    } finally {
      world?.mockRestore();
    }
  });

  it.each([16, 64])("reuses empty posting intersections across %i selected positions", /** Exercise repeated empty intersections through public history and adjacent semantic controls. */ async (size) => {
    /** Retained item and dimension definitions shared by producers and index adoption. */
    const catalog = createTabletCatalog();
    /** Publish actual physical stock and claim history before reference-index adoption. */
    const storage = createInMemoryInventoryDurableStorage();
    /** Public producer facade for the actual stock and reservation fixture. */
    const inventory = createInventoryOnce({
      /** Retained definitions shared by public publication and explicit index adoption. */
      catalog,
      /** Durable authority holding the real fixture stock and claim history. */
      storage,
      /** Deterministic recording time later than the fixture occurrences. */
      clock: {
        /** Return the fixed accepted recording instant. */
        nowEpochMs: /** Return the fixed later recording instant for the public fixture. */ () => time2 },
        /** Keep the ordinary physical-truth deficit policy for these public producers. */
        deficitPolicy: InventoryDeficitPolicy.Record });
    await inventory.stock.receiveMany({
      /** Stable identity of this fixture's public command. */
      operationId: "intersection-stock",
      /** Physical occurrence time declared by this public command. */
      occurredAtEpochMs: time0,
      /** Selected cross-family rows plus independent backing for both claim families. */
      lines: [
        ...Array.from({
          /** Number of distinct selected physical positions at this scale. */
          length: size },
          /** Different placements are unconstrained by either family of broad claims. */
          (_, index) => ({
            /** Physical destination and dimension combination produced by the public receipt. */
            to: loosePosition("selected-" + index, {
              /** Exact lot identity selected for this physical publication. */
              lotId: "L",
              /** Exact owner identity distinguishing the claim intersections. */
              ownerId: "O" }),
            /** Exact stock amount backing this public fixture position. */
            amount: stockAmount("1", "piece") })),
        {
          /** Physical destination and dimension combination produced by the public receipt. */
          to: loosePosition("positive-lot", {
            /** Exact lot identity selected for this physical publication. */
            lotId: "L",
            /** Exact owner identity distinguishing the claim intersections. */
            ownerId: "X" }),
          /** Exact stock amount backing this public fixture position. */
          amount: stockAmount(String(size), "piece") },
        {
          /** Physical destination and dimension combination produced by the public receipt. */
          to: loosePosition("positive-owner", {
            /** Exact lot identity selected for this physical publication. */
            lotId: "M",
            /** Exact owner identity distinguishing the claim intersections. */
            ownerId: "O" }),
          /** Exact stock amount backing this public fixture position. */
          amount: stockAmount(String(size), "piece") },
      ] });
    /** Exact distinct claim identities expected from the adjacent positive-owner control. */
    const expectedLotClaims: string[] = [];
    for (let index = 0; index < size / 2; index += 1) {
      for (const [lotId, ownerId] of [["L", "X"], ["M", "O"]] as const) {
        /** Stable identity for this claim family and publication index. */
        const reservationId = lotId + "-" + index;
        await inventory.reservations.reserve({
          /** Stable identity of this fixture's public command. */
          operationId: "reserve-" + reservationId,
          /** Published claim identity retained throughout the lifecycle query. */
          reservationId,
          /** Exact retained item revision required by this request. */
          itemRevisionId: "item-a-v2",
          /** Physical scope that distinguishes this claim from the opposite family. */
          selector: {
            /** Stable item identity owning the selected physical stock or claim. */
            itemId: "item-a",
            /** Constrain the claim to its family's retained lot. */
            lotIds: [lotId],
            /** Constrain the claim to its family's owner. */
            ownerIds: [ownerId] },
          /** Exact one-piece demand admitted from the family's independent backing. */
          requested: parseQuantity("1", "piece"),
          /** Shared reservation occurrence cut after the stock receipt. */
          createdAtEpochMs: time1 });
        if (lotId === "L") expectedLotClaims.push(reservationId);
      }
    }
    expectedLotClaims.sort();
    /** Capture the actual retained rows and lifecycle history once for index adoption. */
    const world = await storage.readWorld();
    /** Adopt real public lifecycle history while counting candidate identity reads transparently. */
    let candidateVisits = 0;
    /** Observe identity access while preserving every published operation payload. */
    const observedOperations = Object.fromEntries(Object.entries(world.reservations.operations).map(
      /** Preserve every published operation field and its ordinary identity value. */
      ([operationId, operation]) => [operationId, {
        ...operation,
        /** The index reads this identity once for every candidate before intersection matching. */
        get reservationId() { candidateVisits += 1; return operation.reservationId; },
      }],
    ));
    /** Ordinary reference index over real publicly produced lifecycle history. */
    const index = new InMemoryInventoryReservationIndex({ ...world.reservations,
      /** Actual public operation payloads with transparent identity-read observation. */
      operations: observedOperations },
      /** Use the actual retained revision's declared dimensions during ordinary snapshot adoption. */
      (revisionId) => catalog.itemRevision(revisionId).qualifiedDimensions.map(/** Extract each immutable qualified-dimension identity for posting construction. */ ({ dimensionId }) => dimensionId));
    /** Exact physical keys published by the ordinary receive command. */
    const stock = Object.values(world.projection.positions);
    /** Cross-family rows whose eligible lot and owner postings never intersect. */
    const selected = stock.filter(/** Select the cross-family lot and owner from actual published rows. */ ({ key }) => key.lotId === "L" && key.ownerId === "O").map(
      /** Query the exact stock keys produced by the public receive command. */
      ({ key }) => ({
        /** Complete accepted stock key whose publication is being checked. */
        position: key,
        /** Accepted direct placement path belonging to this exact stock position. */
        ancestry: key.placementNodeId === undefined ? [] : [key.placementNodeId] }));
    /** Nearby supported owner alternative whose matching claims must remain visible. */
    const positive = stock.filter(/** Select the nearby owner alternative with genuine matching capacity. */ ({ key }) => key.lotId === "L" && key.ownerId === "X").map(
      /** The adjacent owner alternative must still reach the matching broad claims. */
      ({ key }) => ({
        /** Complete accepted stock key whose publication is being checked. */
        position: key,
        /** Accepted direct placement path belonging to this exact stock position. */
        ancestry: key.placementNodeId === undefined ? [] : [key.placementNodeId] }));
    expect(selected).toHaveLength(size);
    expect(positive).toHaveLength(1);
    candidateVisits = 0;
    expect(index.query({
      /** Actual selected position queries supplied to the lifecycle index. */
      positions: selected,
      /** Occurrence cut selecting the relevant active reservation lifecycle rows. */
      atEpochMs: time1 }).operations).toEqual([]);
    /** Freeze empty-query visits before later semantic controls inspect the same index. */
    const emptyIntersectionVisits = candidateVisits;
    expect(index.query({
      /** Actual selected position queries supplied to the lifecycle index. */
      positions: [...selected, ...positive],
      /** Occurrence cut selecting the relevant active reservation lifecycle rows. */
      atEpochMs: time1 }).operations.map(
      /** Compare complete distinct identity membership after the repeated empty alternatives. */
      ({ reservationId }) => reservationId)).toEqual(expectedLotClaims);
    // A nonempty physical intersection must still honor the separate semantic revision restriction.
    expect(index.query({
      /** Exact retained item revision required by this request. */
      itemRevisionId: "item-a-v1",
      /** Actual selected position queries supplied to the lifecycle index. */
      positions: positive,
      /** Occurrence cut selecting the relevant active reservation lifecycle rows. */
      atEpochMs: time1 }).operations).toEqual([]);
    expect(index.query({
      /** Actual selected position queries supplied to the lifecycle index. */
      positions: positive,
      /** Occurrence cut selecting the relevant active reservation lifecycle rows. */
      atEpochMs: time0 }).operations).toEqual([]);
    expect(index.query({
      /** Actual selected position queries supplied to the lifecycle index. */
      positions: positive,
      /** Occurrence cut selecting the relevant active reservation lifecycle rows. */
      atEpochMs: time1 }).operations.map(
      /** Neither a prior residual rejection nor a different time cut may poison a later query. */
      ({ reservationId }) => reservationId)).toEqual(expectedLotClaims);
    expect(emptyIntersectionVisits).toBeLessThanOrEqual(size);
  });

  it.each([16, 64])("reuses exhausted broad intersections across %i published lot positions",
    /** Count actual index candidates over publicly produced broad claims and distinct stock lots. */
    async (size) => {
      /** The public producer and adopted index share the same immutable item definitions. */
      const catalog = createTabletCatalog();
      /** Retain ordinary physical receipts and reservation operations before measuring queries. */
      const storage = createInMemoryInventoryDurableStorage();
      /** Public commands create every position and active claim in this fixture. */
      const inventory = createInventoryOnce({
        /** Publish the real fixture catalogue with the first receipt. */
        catalog,
        /** Retain the complete public history used by the index adoption boundary. */
        storage,
        /** All claims are active at this deterministic later record time. */
        clock: {
          /** Return the shared durable time without changing occurrence eligibility. */
          nowEpochMs: () => time2,
        },
        /** Preserve the ordinary physical-truth policy used by the adjacent intersection test. */
        deficitPolicy: InventoryDeficitPolicy.Record,
      });
      await inventory.stock.receiveMany({
        /** One real public receipt establishes every distinct lot position. */
        operationId: "broad-intersection-stock",
        /** Supply precedes every reservation's occurrence cut. */
        occurredAtEpochMs: time0,
        /** Stock rows differ only by lot and share the broad claims' direct placement. */
        lines: Array.from({
          /** Increase real selected rows and broad claims together. */
          length: size,
        },
        /** Give each public stock row its own retained lot identity. */
        (_, index) => ({
          /** The shared placement keeps all broad eligibility postings identical. */
          to: loosePosition("store", {
            /** An actual lot variant prevents duplicate query rows from substituting for the workload. */
            lotId: "lot-" + index,
          }),
          /** Each distinct lot backs exactly one piece of the total admitted demand. */
          amount: stockAmount("1", "piece"),
        })),
      });
      /** Exact union membership expected from every matching position query. */
      const expectedIds: string[] = [];
      const normalize = vi.spyOn(selectorRules, "normalizeInventoryStockSelector");
      /** Count selector normalizations performed by the measured query. */
      let normalized = 0;
      try {
        for (let index = 0; index < size; index += 1) {
          /** Preserve each distinct claim identity across the query's overlapping clauses. */
          const reservationId = "broad-" + index;
          expectedIds.push(reservationId);
          await inventory.reservations.reserve({
            /** Every broad claim is admitted through an ordinary public lifecycle operation. */
            operationId: "reserve-" + reservationId,
            /** Keep this claim distinct from all other one-piece demands. */
            reservationId,
            /** The fixture's active scalar definition owns every received lot. */
            itemRevisionId: "item-a-v2",
            /** No lot constraint means each claim matches all real selected lot variants. */
            selector: {
              /** All claims belong to the publicly received item. */
              itemId: "item-a",
              /** Keep the shared direct-placement eligibility constant across positions. */
              placementNodeIds: ["store"],
            },
            /** Total admitted demand equals the real N-piece supply. */
            requested: parseQuantity("1", "piece"),
            /** All retained intervals start at this one public occurrence cut. */
            createdAtEpochMs: time1,
          });
        }
        normalized = normalize.mock.calls.length;
      } finally { normalize.mockRestore(); }
      // Eligibility preparation depends on the claims in each admission, not all claim/lot pairs.
      expect(normalized).toBeGreaterThan(0);
      expect(normalized).toBeLessThanOrEqual(5 * size * size);
      expectedIds.sort();
      /** Explicit snapshot adoption reads actual public history once outside the measured query. */
      const world = await storage.readWorld();
      /** Observe identity reads without changing any retained lifecycle field or matcher result. */
      let candidateVisits = 0;
      /** Transparent copied payloads expose how often the adopted index revisits candidates. */
      const operations = Object.fromEntries(Object.entries(world.reservations.operations).map(
        /** Keep every public operation field and its ordinary reservation identity. */
        ([operationId, operation]) => [operationId, {
          ...operation,
          /** Candidate selection and deterministic result ordering both read this real identity. */
          get reservationId() { candidateVisits += 1; return operation.reservationId; },
        }],
      ));
      /** The normal reference index owns posting construction and all residual selection. */
      const index = new InMemoryInventoryReservationIndex({ ...world.reservations,
        /** Adopt the genuine operation values with transparent visit observation. */
        operations,
      },
      /** Use the actual retained revision's declared qualified dimensions. */
      (revisionId) => catalog.itemRevision(revisionId).qualifiedDimensions.map(
        /** Extract each declared identity for ordinary wildcard posting construction. */
        ({ dimensionId }) => dimensionId,
      ));
      /** Query the complete physical identities actually published by the receipt. */
      const positions = Object.values(world.projection.positions).map(
        /** All selected rows share the real direct ancestry at store. */
        ({ key }) => ({
          /** Preserve every item, revision, placement and lot dimension. */
          position: key,
          /** The fixture has no parent above the one direct placement. */
          ancestry: ["store"],
        }),
      );
      expect(positions).toHaveLength(size);
      candidateVisits = 0;
      /** One position already reaches the complete broad-claim union. */
      const one = index.query({
        /** Establish the candidate and sorting work required by one real lot. */
        positions: positions.slice(0, 1),
        /** Select the active cut after every claim was created. */
        atEpochMs: time1,
      });
      /** Freeze the ordinary one-position cost before test assertions inspect result identities. */
      const singleVisits = candidateVisits;
      expect(one.operations.map(
        /** Every broad claim must be present before testing reuse over more positions. */
        ({ reservationId }) => reservationId,
      )).toEqual(expectedIds);
      candidateVisits = 0;
      /** N lot variants must preserve that union without revisiting N candidates for each clause. */
      const many = index.query({
        /** Keep all distinct publicly produced lot positions in the same query. */
        positions,
        /** Reuse is local to this fixed active occurrence cut. */
        atEpochMs: time1,
      });
      /** Freeze actual repeated-query work before result assertions access the same identities. */
      const repeatedVisits = candidateVisits;
      expect(many).toEqual(one);
      // Residual revision rejection and historical absence must not poison a later valid query.
      expect(index.query({
        /** Deliberately select a different valid retained revision as the semantic residual. */
        itemRevisionId: "item-a-v1",
        /** Physical candidate postings still refer to the actual v2 lot rows. */
        positions,
        /** Keep the same occurrence cut so only the semantic revision filter changes. */
        atEpochMs: time1,
      }).operations).toEqual([]);
      expect(index.query({
        /** The same physical rows cannot reveal claims before their lifecycle starts. */
        positions,
        /** This cut precedes the real public reservation operations. */
        atEpochMs: time0,
      }).operations).toEqual([]);
      expect(index.query({
        /** A new query must recover the full union after both negative controls. */
        positions,
        /** Restore the active cut used by the first successful query. */
        atEpochMs: time1,
      })).toEqual(one);
      expect(repeatedVisits).toBeLessThanOrEqual(singleVisits + size);
    },
  );

  it.each([InventoryReservationQuerySelection.Matching, InventoryReservationQuerySelection.ExactAllocations] as const)(
    "bounds selected-position property reads in indexed reservation queries (%s)", async (selection) => {
      const storage = createInMemoryInventoryDurableStorage();
      const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage,
        clock: { nowEpochMs: () => time2 }, deficitPolicy: InventoryDeficitPolicy.Record });
      const positions = Array.from({ length: 32 },
        /** Each selected identity has one independent exact claim. */
        (_, index) => ({ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "position-" + index }));
      await inventory.stock.receiveMany({ operationId: "stock", occurredAtEpochMs: time0,
        lines: positions.map(/** Seed the selected positions through ordinary publication. */ (to) => ({ to, amount: stockAmount("2", "piece") })) });
      for (const position of positions) {
        const reservationId = position.placementNodeId;
        await inventory.reservations.reserve({ operationId: "reserve-" + reservationId, reservationId, itemRevisionId: "item-a-v2",
          selector: { itemId: "item-a", placementNodeIds: [position.placementNodeId] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
        await inventory.reservations.allocate({ operationId: "allocate-" + reservationId, reservationId, occurredAtEpochMs: time1,
          allocations: [{ position, quantity: parseQuantity("1", "piece") }] });
      }
      /** Count protocol property reads; this does not measure the number of semantic residual comparisons. */
      let positionReads = 0;
      const selected = positions.map(
        /** Count protocol input visits without replacing either postings or semantic matching. */
        (position) => ({
          /** This is the exact selected stock key supplied by the caller. */
          get position() { positionReads += 1; return position; },
          ancestry: [position.placementNodeId],
        }));
      const result = storage.querySegmentedReservations({ selection, positions: selected, atEpochMs: time1 });
      expect(result.operations.map(({ reservationId }) => reservationId)).toEqual(positions.map(({ placementNodeId }) => placementNodeId).sort());
      expect(positionReads).toBeLessThanOrEqual(4 * positions.length);
    });

  it("falls back when independent optional readers do not include placement", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const setup = createInventoryOnce({ catalog: createTabletCatalog(), storage,
      clock: { nowEpochMs: () => time2 }, deficitPolicy: InventoryDeficitPolicy.Record });
    await setup.stock.receive({ operationId: "stock", to: loosePosition("a"), amount: stockAmount("3", "piece"), occurredAtEpochMs: time0 });
    // A canonical adapter may expose independent indexed capabilities without claiming the placement bundle.
    const adapter = {
      /** Required canonical protocol remains available when the optional native bundle is incomplete. */
      ...canonicalForwardingStorage(storage),
      /** Shared publication fence used by the optional indexed readers. */
      readSegmentedStockHead: storage.readSegmentedStockHead.bind(storage),
      /** Exact keyed catalogue definitions for selected commands. */
      readInventoryCatalogRecords: storage.readInventoryCatalogRecords.bind(storage),
      /** Selected catalogue relationship queries. */
      queryInventoryCatalogRecords: storage.queryInventoryCatalogRecords.bind(storage),
      /** Selected physical positions remain available independently of missing placement topology. */
      readPositionSegment: storage.readPositionSegment.bind(storage),
      /** Complete signed stock pools without the placement-reader capability. */
      readSegmentedStockPool: storage.readSegmentedStockPool.bind(storage),
      /** Exact current reservation and lifecycle evidence. */
      readSegmentedReservationState: storage.readSegmentedReservationState.bind(storage),
      /** Selected temporal claim dependencies. */
      querySegmentedReservations: storage.querySegmentedReservations.bind(storage),
      /** Native reservation publication cannot be selected without its complete capability group. */
      commitSegmentedReservationOperation: storage.commitSegmentedReservationOperation.bind(storage),
      /** Exact lot metadata from the optional metadata capability. */
      readSegmentedLotDefinition: storage.readSegmentedLotDefinition.bind(storage),
      /** Exact placement-node metadata, distinct from the missing topology reader. */
      readSegmentedPlacementNode: storage.readSegmentedPlacementNode.bind(storage),
      /** Exact serial-to-node binding metadata. */
      readSegmentedEmbodimentNodeId: storage.readSegmentedEmbodimentNodeId.bind(storage),
      /** Selected placement definition records. */
      listSegmentedPlacementNodes: storage.listSegmentedPlacementNodes.bind(storage),
      /** Selected lot definition records. */
      listSegmentedLots: storage.listSegmentedLots.bind(storage),
      /** Exact transfer lifecycle evidence. */
      readSegmentedTransfer: storage.readSegmentedTransfer.bind(storage),
      /** Selected retained revision dependencies. */
      readSegmentedRevisionDependencies: storage.readSegmentedRevisionDependencies.bind(storage),
      /** Exact event facts for dependency reads. */
      readSegmentedEvent: storage.readSegmentedEvent.bind(storage),
    };
    const world = vi.spyOn(adapter, "readWorld");
    const publication = vi.spyOn(adapter, "commitSegmentedReservationOperation");
    const inventory = createInventoryOnce({ storage: adapter, clock: { nowEpochMs: () => time2 }, deficitPolicy: InventoryDeficitPolicy.Record });
    expect.soft(inventoryStorageSupportsSegmentedReservations(adapter)).toBe(false);
    /** Retain the complete inferred adapter shape for the positive capability control. */
    const completeAdapter: InventorySegmentedReservationStorageCapability & typeof adapter = {
      ...adapter,
      /** Adding only the missing topology reader completes the native capability group. */
      readPlacementSegment: storage.readPlacementSegment.bind(storage),
    };
    expect(inventoryStorageSupportsSegmentedReservations(completeAdapter)).toBe(true);
    const reserved = await inventory.reservations.reserve({ operationId: "reserve", reservationId: "claim", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["a"] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
    expect(reserved.reservation.status).toBe(InventoryReservationStatus.Active);
    expect(world).toHaveBeenCalled();
    expect(publication).not.toHaveBeenCalled();
    world.mockClear();
    world.mockRejectedValue(new Error("Complete native reservation adapter requested the whole world."));
    /** A fresh public claim must use the completed capability group and its real native publisher. */
    const nativeInventory = createInventoryOnce({ storage: completeAdapter, clock: { nowEpochMs: () => time2 },
      deficitPolicy: InventoryDeficitPolicy.Record });
    const nativeReserved = await nativeInventory.reservations.reserve({
      operationId: "reserve-complete", reservationId: "claim-complete", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["a"] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
    });
    expect(nativeReserved.reservation.status).toBe(InventoryReservationStatus.Active);
    expect(nativeReserved.replayed).toBe(false);
    expect(publication).toHaveBeenCalledTimes(1);
    expect(world).not.toHaveBeenCalled();
  });

  it.each([false, true])("bounds native reservation contention and checks final replay (concurrent receipt=%s)", async (completeAtLimit) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage,
      clock: { nowEpochMs: () => time3 }, deficitPolicy: InventoryDeficitPolicy.Record });
    await inventory.stock.receive({ operationId: "initial", to: loosePosition("selected"), amount: stockAmount("10", "piece"), occurredAtEpochMs: time0 });
    const input = { operationId: "contended", reservationId: "claim", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["selected"] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time2 };
    const reader: InventorySegmentedStockPlanningCapability = storage;
    const originalRead = storage.readSegmentedStockPool.bind(storage);
    /** Count outer scoped reads that each encounter a competing publication. */
    let attempts = 0;
    /** A nested same-identity publication must not inject another outer race. */
    let publishingSameOperation = false;
    const pool = vi.spyOn(reader, "readSegmentedStockPool").mockImplementation(async (request) => {
      const captured = originalRead(request);
      if (publishingSameOperation) return captured;
      attempts += 1;
      if (completeAtLimit && attempts === 8) {
        publishingSameOperation = true;
        await inventory.reservations.reserve(input);
        publishingSameOperation = false;
      } else {
        await inventory.stock.receive({ operationId: "race-" + attempts, to: loosePosition("unrelated"),
          amount: stockAmount("1", "piece"), occurredAtEpochMs: time1 });
      }
      return captured;
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Reservation contention materialized the world."));
    try {
      if (completeAtLimit) {
        const replayed = await inventory.reservations.reserve(input);
        expect(replayed.replayed).toBe(true);
        expect(replayed.reservation.status).toBe(InventoryReservationStatus.Active);
        expect(replayed.receipt).toEqual((await storage.readOperation(input.operationId))?.receipt);
      } else {
        await expect(inventory.reservations.reserve(input))
          .rejects.toThrow("Inventory reservation 'contended' could not freeze a current revision after 8 attempts.");
        expect(await storage.readOperation(input.operationId)).toBeUndefined();
        expect((await storage.readSegmentedReservationState({ reservationId: input.reservationId })).reservation).toBeUndefined();
      }
      expect(attempts).toBe(8);
      expect(world).not.toHaveBeenCalled();
    } finally {
      pool.mockRestore();
      world.mockRestore();
    }
    if (!completeAtLimit) {
      const reserved = await inventory.reservations.reserve(input);
      expect(reserved.replayed).toBe(false);
      expect(reserved.reservation.status).toBe(InventoryReservationStatus.Active);
    }
  });

  it("retains canonical publication after a stable native capability decline", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage,
      clock: { nowEpochMs: () => time2 }, deficitPolicy: InventoryDeficitPolicy.Record });
    await inventory.stock.receive({ operationId: "stock", to: loosePosition("a"), amount: stockAmount("3", "piece"), occurredAtEpochMs: time0 });
    const native: InventorySegmentedReservationStorageCapability = storage;
    const publication = vi.spyOn(native, "commitSegmentedReservationOperation").mockResolvedValue(undefined);
    const world = vi.spyOn(storage, "readWorld");
    try {
      const reserved = await inventory.reservations.reserve({ operationId: "reserve", reservationId: "claim", itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a", placementNodeIds: ["a"] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
      expect(reserved.reservation.status).toBe(InventoryReservationStatus.Active);
      expect((await storage.readOperation("reserve"))?.state).toBe(InventoryDurableOperationState.Completed);
      expect(await inventory.read.reservation("claim")).toEqual(reserved.reservation);
      expect(publication).toHaveBeenCalledTimes(1);
      expect(world).toHaveBeenCalled();
    } finally {
      publication.mockRestore();
      world.mockRestore();
    }
  });

  it.each([false, true])("keeps signed deficit backing across owners within the binding subtree (canonical=%s)", async (canonical) => {
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    const inventory = createInventoryOnce({ catalog, storage: canonical ? canonicalForwardingStorage(storage) : storage,
      clock: { nowEpochMs: () => time3 }, deficitPolicy: InventoryDeficitPolicy.Record });
    await inventory.stock.receiveMany({ operationId: "backing", occurredAtEpochMs: time0, lines: [
      { to: loosePosition("a", { ownerId: "other" }), amount: stockAmount("2", "piece") },
      { to: loosePosition("b"), amount: stockAmount("10", "piece") },
    ] });
    await inventory.stock.receive({ operationId: "eligible", to: loosePosition("a", { ownerId: "selected" }),
      amount: stockAmount("3", "piece"), occurredAtEpochMs: time1 });
    await inventory.stock.issue({ operationId: "selected-pool-debt", from: loosePosition("a", { ownerId: "debt" }),
      amount: stockAmount("2", "piece"), occurredAtEpochMs: time1, reason: "Observed shortage." });
    await inventory.stock.issue({ operationId: "other-pool-debt", from: loosePosition("b", { ownerId: "debt" }),
      amount: stockAmount("7", "piece"), occurredAtEpochMs: time1, reason: "Observed shortage." });
    await inventory.reservations.reserve({ operationId: "broad", reservationId: "broad", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
    const selector = { itemId: "item-a", withinPlacementNodeIds: ["a"], ownerIds: ["selected"] };
    await inventory.reservations.reserve({ operationId: "narrow", reservationId: "narrow", itemRevisionId: "item-a-v2",
      selector, requested: parseQuantity("3", "piece"), createdAtEpochMs: time1 });
    const world = canonical ? undefined : vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Signed binding materialized the world."));
    try {
      const bound = await inventory.reservations.allocateByPolicy({ operationId: "bind", reservationId: "narrow",
        method: InventoryAllocationMethod.Fifo, occurredAtEpochMs: time2 });
      expect(bound.reservation.allocations).toEqual([{
        position: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "a", ownerId: "selected" },
        quantity: parseQuantity("3", "piece"),
      }]);
      const amount = stockAmount("3", "piece");
      // The shared binding owner also receives complete captured competition components directly.
      const plan = planInventoryReservationBindingInPool({
        catalog, selection: resolveAllocationItemAndSelector(catalog, selector, amount, "item-a-v2"),
        amount, method: InventoryAllocationMethod.Fifo, atEpochMs: time3, reservationId: "narrow",
        pool: storage.readSegmentedStockPool({ selector: { itemId: "item-a" }, itemRevisionId: "item-a-v2", reservationAtEpochMs: time3 }),
      });
      expect(plan.recordedDeficit).toEqual(parseQuantity("2", "piece"));
      expect(plan.shortfall).toEqual(parseQuantity("0", "piece"));
      expect(plan.lines.map(({ position }) => position)).toEqual(bound.reservation.allocations.map(({ position }) => position));
      if (world !== undefined) expect(world).not.toHaveBeenCalled();
    } finally {
      world?.mockRestore();
    }
  });

});


it.each([12, 24])("chooses active posting counts across %i distinct retained lot histories",
  /** Create every claim interval with ordinary public reservation and release commands. */
  async (size) => {
    /** Public storage owns all real claim intervals and stock positions measured below. */
    const storage = createInMemoryInventoryDurableStorage();
    /** A fixed later recording clock admits the explicitly ordered historical intervals. */
    const inventory = createInventoryOnce({
      /** Reuse the ordinary tablet item and its retained current revision. */
      catalog: createTabletCatalog(),
      /** Native publication builds the unmodified reference reservation index. */
      storage,
      /** Every occurrence in the fixture precedes this accepted publication instant. */
      clock: {
        /** Return the same deterministic later recording time. */
        nowEpochMs: () => time3,
      },
      /** Retain the ordinary physical-truth policy used by adjacent index witnesses. */
      deficitPolicy: InventoryDeficitPolicy.Record,
    });
    /** Real lot identities distinguish every selected posting intersection. */
    const lotIds = Array.from({
      /** Scale independent lot histories and live placement claims together. */
      length: size,
    }, /** Keep lexical identity order deterministic at both fixture sizes. */ (_, index) => "posting-lot-" + String(index).padStart(2, "0"));
    for (const placementNodeId of ["posting-P", "posting-Q"]) {
      await inventory.stock.receiveMany({
        /** Each real shelf has its own public stock receipt. */
        operationId: "posting-stock-" + placementNodeId,
        /** Stock predates every claim's occurrence interval. */
        occurredAtEpochMs: time0,
        /** Both shelves retain the selected lots plus independent peer backing. */
        lines: [
          ...lotIds.map(
            /** Keep each selected lot physically available without any synthesized index rows. */
            (lotId) => ({
              /** An ordinary loose row at the current shelf. */
              to: loosePosition(placementNodeId, {
                /** Exact lot identity shared only across the two real shelves. */
                lotId,
              }),
              /** One piece backs each independently admitted Q claim. */
              amount: stockAmount("1", "piece"),
            }),
          ),
          {
            /** Live P peers select an unrelated physical lot. */
            to: loosePosition(placementNodeId, {
              /** This lot never matches the selected P lot alternatives. */
              lotId: "posting-peer-lot",
            }),
            /** Give every P peer its own fully funded piece. */
            amount: stockAmount(String(size), "piece"),
          },
        ],
      });
    }
    /** Each old interval ends before the next begins and before the live claims. */
    const firstHistoricalCut = time1 - 2 * (size + 1);
    for (const lotId of lotIds) {
      for (let prior = 0; prior <= size; prior += 1) {
        /** This public claim has one independently retained, nonoverlapping lifecycle interval. */
        const reservationId = "ended-" + lotId + "-" + prior;
        await inventory.reservations.reserve({
          /** Preserve the exact reserve operation for historical assertions. */
          operationId: "reserve-" + reservationId,
          /** Keep every ended interval on its own stable claim identity. */
          reservationId,
          /** Use the published current measurement schema. */
          itemRevisionId: "item-a-v2",
          /** These claims belong only to Q and this one selected lot. */
          selector: {
            /** Retain the ordinary item identity. */
            itemId: "item-a",
            /** Exclude the P shelf queried by the empty-result witness. */
            placementNodeIds: ["posting-Q"],
            /** Each lot retains more ended rows than P has live peers. */
            lotIds: [lotId],
          },
          /** The stock row can fund this claim independently. */
          requested: parseQuantity("1", "piece"),
          /** Never overlap successive historical claims on the same one-piece stock. */
          createdAtEpochMs: firstHistoricalCut + 2 * prior,
        });
        await inventory.reservations.release({
          /** A distinct public lifecycle fact closes the interval. */
          operationId: "release-" + reservationId,
          /** Close exactly the claim just admitted above. */
          reservationId,
          /** The interval ends before its successor starts. */
          occurredAtEpochMs: firstHistoricalCut + 2 * prior + 1,
        });
      }
      await inventory.reservations.reserve({
        /** One live Q claim makes this lot posting nonempty at the current cut. */
        operationId: "reserve-live-" + lotId,
        /** Retain a distinct live identity beside the ended history. */
        reservationId: "live-" + lotId,
        /** Use the same physical measurement schema. */
        itemRevisionId: "item-a-v2",
        /** Q's live claim remains disjoint from every selected P row. */
        selector: {
          /** Select the actual receipt item. */
          itemId: "item-a",
          /** Only the other shelf is eligible. */
          placementNodeIds: ["posting-Q"],
          /** Keep the lot posting active without broadening the selector. */
          lotIds: [lotId],
        },
        /** One real piece remains reserved after all old claims ended. */
        requested: parseQuantity("1", "piece"),
        /** Publish the live interval after the retained historical sequence. */
        createdAtEpochMs: time1,
      });
    }
    /** Complete identity membership for the adjacent positive P query. */
    const peerIds: string[] = [];
    for (let index = 0; index < size; index += 1) {
      /** This prefix also identifies actual candidate checks without changing any stored field. */
      const reservationId = "placement-live-" + String(index).padStart(2, "0");
      peerIds.push(reservationId);
      await inventory.reservations.reserve({
        /** Freeze one ordinary P admission. */
        operationId: "reserve-" + reservationId,
        /** Retain the exact public identity counted by the observer. */
        reservationId,
        /** Keep the published item revision. */
        itemRevisionId: "item-a-v2",
        /** P peers are funded by their own unrelated lot. */
        selector: {
          /** Select the same item whose lot postings are queried. */
          itemId: "item-a",
          /** These are the live placement candidates the old chooser repeatedly scanned. */
          placementNodeIds: ["posting-P"],
          /** None of the selected lots can satisfy this selector. */
          lotIds: ["posting-peer-lot"],
        },
        /** Preserve one-piece demand for each independently funded peer. */
        requested: parseQuantity("1", "piece"),
        /** All peers are live at the later current query cut. */
        createdAtEpochMs: time1,
      });
    }
    /** Read real public P positions to build the conforming adapter query. */
    const selected = await inventory.read.positions({
      /** Select the actual stock item. */
      itemId: "item-a",
      /** Query only P while each selected lot's live claim belongs to Q. */
      placementNodeIds: ["posting-P"],
      /** Distinct lot alternatives prevent reuse of an identical intersection identity. */
      lotIds,
    });
    /** Capture the complete direct-to-root path before installing work observers. */
    const ancestry = await storage.readPlacementSegment().ancestry("posting-P");
    expect(selected).toHaveLength(size);
    /** Only actual candidate identity checks for P peers count toward this witness. */
    let peerVisits = 0;
    /** Preserve intrinsic membership behavior for every Set in the real query. */
    const has = Set.prototype.has;
    /** Observe real internal candidate identities without getters, proxies or edited adapter records. */
    const visits = vi.spyOn(Set.prototype, "has").mockImplementation(
      /** Count the P peer identity checks and otherwise delegate exactly. */
      function <Value>(this: Set<Value>, value: Value): boolean {
        if (typeof value === "string" && value.startsWith("placement-live-")) peerVisits += 1;
        return has.call(this, value);
      },
    );
    let countingAdvances = 0;
    try {
      const counted = observeReservationPostingCounts({ query: () => storage.querySegmentedReservations({
        /** Every query row is copied from actual publicly received stock. */
        positions: selected.map(
          /** Reuse the accepted direct-to-root path for this shelf. */
          ({ key }) => ({
            /** Retain the complete public stock key. */
            position: key,
            /** Retain the captured root itself in this placement path. */
            ancestry,
          }),
        ),
        /** All ended Q intervals are excluded at this current cut. */
        atEpochMs: time2,
      }) });
      expect(counted.result.operations).toEqual([]);
      countingAdvances = counted.advances;
    } finally {
      visits.mockRestore();
    }
    /** A real matching P row must still return every live peer. */
    const positive = await inventory.read.positions({
      /** Use the same public item and direct shelf. */
      itemId: "item-a",
      /** Keep the positive control in P. */
      placementNodeIds: ["posting-P"],
      /** This is the actual peer backing lot. */
      lotIds: ["posting-peer-lot"],
    });
    const positiveCounted = observeReservationPostingCounts({ query: () => storage.querySegmentedReservations({
      /** Query genuine matching physical rows. */
      positions: positive.map(
        /** Preserve the direct position and accepted ancestry. */
        ({ key }) => ({
          /** Preserve the complete publicly produced stock key. */
          position: key,
          /** Reuse the accepted direct-to-root path for this shelf. */
          ancestry,
        }),
      ),
      /** Current active peers are eligible at this cut. */
      atEpochMs: time2,
    }) });
    expect(positiveCounted.advances).toBeGreaterThan(0);
    expect(positiveCounted.result.operations.map(
      /** Compare the complete distinct result membership. */
      ({ reservationId }) => reservationId,
    )).toEqual(peerIds);
    expect(storage.querySegmentedReservations({
      /** Exact revision remains a separate residual condition. */
      itemRevisionId: "item-a-v1",
      /** These actual positions belong to v2, so the query must decline them. */
      positions: positive.map(
        /** Keep the same conforming physical query rows. */
        ({ key }) => ({
          /** Preserve the complete publicly produced stock key. */
          position: key,
          /** Reuse the accepted direct-to-root path for this shelf. */
          ancestry,
        }),
      ),
      /** A residual mismatch must not poison a subsequent query at this cut. */
      atEpochMs: time2,
    }).operations).toEqual([]);
    /** Retained ended intervals remain queryable at their genuine earlier occurrence. */
    const historical = storage.querySegmentedReservations({
      /** Query all claims in the same retained item revision at the first old cut. */
      itemRevisionId: "item-a-v2",
      /** Exactly the first historical interval for every Q lot is active. */
      atEpochMs: firstHistoricalCut,
    });
    expect(historical.operations.map(
      /** Preserve exact operation identities, not only a row count. */
      ({ operationId }) => operationId,
    ).sort()).toEqual(lotIds.map(
      /** Every first historical reserve is independently retained. */
      (lotId) => "reserve-ended-" + lotId + "-0",
    ).sort());
    console.info("active posting candidate visits", JSON.stringify({
      /** Number of real selected lots and live P peers. */
      size,
      /** Actual live P candidate identity checks in the empty-result query. */
      peerVisits,
      /** Advances of only the captured posting-count iterators in the empty-result query. */
      countingAdvances,
    }));
    expect(peerVisits).toBeLessThanOrEqual(size * 2);
    expect(countingAdvances).toBeGreaterThan(0);
    expect(countingAdvances).toBeLessThanOrEqual(size * 8);
  },
  30_000,
);

/** Real lots at one accepted path must share subtree-key preparation and active alternative reads. */
it.each([false, true])("reuses a captured subtree path and excludes other revisions before posting work (activeAncestors=%s)", async (activeAncestors) => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage, clock: { nowEpochMs: () => time3 } });
  const depth = 24;
  const lotCount = 32;
  /** Publish the actual ancestry before receiving stock at its deepest bin. */
  for (let index = 0; index < depth; index += 1) {
    await inventory.placement.define({
      /** Give each current path node its own immutable setup operation. */
      operationId: "shared-path-define-" + index,
      /** The path exists before stock and claims. */
      occurredAtEpochMs: time0,
      /** This is an ordinary placement node, not a fixture-only graph record. */
      nodeId: "shared-path-" + index,
      /** Every published node can accept the next bin or actual stock. */
      placementNode: { acceptsPlacement: true },
    });
    if (index > 0) await inventory.placement.move({
      /** Each real parent edge is published through the normal facade. */
      operationId: "shared-path-move-" + index,
      /** Keep the complete path at the original setup occurrence. */
      occurredAtEpochMs: time0,
      /** Move the newly defined child under its predecessor. */
      nodeId: "shared-path-" + index,
      /** Retain one shared accepted rootward path for every received lot. */
      into: "shared-path-" + (index - 1),
    });
  }
  const bin = "shared-path-" + (depth - 1);
  await inventory.stock.receiveMany({
    /** One actual receipt creates all selected lots. */
    operationId: "shared-path-stock",
    /** Stock predates the claim. */
    occurredAtEpochMs: time0,
    /** Distinct lots share their immutable revision and captured placement path. */
    lines: Array.from({ length: lotCount }, (_, index) => ({
      /** Preserve the unique lot while keeping the common physical bin. */
      to: loosePosition(bin, { lotId: "shared-path-lot-" + index }),
      /** One real loose piece exists at each position. */
      amount: stockAmount("1", "piece"),
    })),
  });
  await inventory.reservations.reserve({
    /** One genuine broad claim keeps matching intervals present. */
    operationId: "shared-path-reserve",
    /** The query returns this exact single claim. */
    reservationId: "shared-path-claim",
    /** Keep the exact current stock schema. */
    itemRevisionId: "item-a-v2",
    /** No subtree predicate exists, so ancestor alternatives should resolve once to empty. */
    selector: { itemId: "item-a", placementNodeIds: [bin] },
    /** The first real piece can satisfy the claim. */
    requested: parseQuantity("1", "piece"),
    /** All queried rows and claims exist at this cut. */
    createdAtEpochMs: time1,
  });
  /** Active ancestor alternatives exercise retained-size and intersection-identity reuse after the first result. */
  const ancestorClaims: string[] = [];
  if (activeAncestors) for (let index = 0; index < depth; index += 1) {
    const reservationId = "shared-path-ancestor-" + String(index).padStart(2, "0");
    ancestorClaims.push(reservationId);
    await inventory.reservations.reserve({
      /** Publish each genuine ancestral scope independently. */
      operationId: "reserve-" + reservationId,
      /** Every active scope must survive the repeated physical queries. */
      reservationId,
      /** Match the current physical rows. */
      itemRevisionId: "item-a-v2",
      /** All ancestor claims share the same received leaf capacity. */
      selector: { itemId: "item-a", withinPlacementNodeIds: ["shared-path-" + index] },
      /** Twenty-five total claims fit in the thirty-two genuine pieces. */
      requested: parseQuantity("1", "piece"),
      /** Each ancestor posting is active at the measured cut. */
      createdAtEpochMs: time1,
    });
  }
  const pool = storage.readSegmentedStockPool({
    /** Capture real current stock at the selected bin. */
    selector: { itemId: "item-a", placementNodeIds: [bin] },
    /** The pool and query use the same immutable revision. */
    itemRevisionId: "item-a-v2",
    /** Preserve the accepted claim cut even though this physical-only recipe omits payloads. */
    reservationAtEpochMs: time1,
    /** Ignore claim payload acquisition while obtaining actual shared ancestry rows. */
    physicalOnly: true,
  });
  const positions = pool.positions.map(
    /** Preserve each accepted physical row and its actual shared ancestry. */
    (row) => ({ position: row.position.key, ancestry: row.ancestry }),
  );
  expect(positions).toHaveLength(lotCount);
  expect(positions[0]?.ancestry).toHaveLength(depth);
  expect(new Set(positions.map(({ ancestry }) => ancestry)).size).toBe(1);
  const stringify = vi.spyOn(JSON, "stringify");
  /** Count reads of the real subtree posting keys without replacing any returned value. */
  let subtreeReads = 0;
  const get = Map.prototype.get;
  const reads = vi.spyOn(Map.prototype, "get").mockImplementation(
    /** Delegate intrinsic membership exactly while observing only subtree-key traffic. */
    function <Key, Value>(this: Map<Key, Value>, key: Key): Value | undefined {
      if (typeof key === "string" && key.startsWith('["broad","item-a-v2","within",')) subtreeReads += 1;
      return get.call(this, key);
    },
  );
  try {
    expect(storage.querySegmentedReservations({ positions, atEpochMs: time1 }).operations.map(
      /** Compare complete selected claim membership. */
      ({ reservationId }) => reservationId,
    )).toEqual([...ancestorClaims, "shared-path-claim"]);
    /** Observe key construction directly, including inactive ancestor alternatives. */
    const subtreeSerializations = stringify.mock.calls.filter(
      /** Distinguish actual posting-key creation from ordinary result/intersection serialization. */
      ([value]) => Array.isArray(value) && value[0] === "broad" && value[2] === "within",
    ).length;
    expect(subtreeSerializations).toBeLessThanOrEqual(depth + 1);
    expect(subtreeReads).toBeLessThanOrEqual(depth * 3 + lotCount * 4);
    stringify.mockClear();
    subtreeReads = 0;
    expect(storage.querySegmentedReservations({
      /** No selected physical row belongs to this requested retained revision. */
      itemRevisionId: "item-a-v1",
      /** Keep the genuine current-revision rows unchanged. */
      positions,
      /** Preserve the same active claim cut. */
      atEpochMs: time1,
    }).operations).toEqual([]);
    expect(stringify).not.toHaveBeenCalled();
    expect(subtreeReads).toBe(0);
  } finally {
    reads.mockRestore();
    stringify.mockRestore();
  }
});

/** A real protected source needs no capacity graph when its revision has no current or prior claim scope. */
it("skips revision stock capacities for an empty claim component", async () => {
  const catalog = createTabletCatalog();
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => time3 } });
  await inventory.stock.receiveMany({
    /** One real operation creates a large revision with no reservations. */
    operationId: "empty-claim-stock",
    /** All physical source rows are present before preparation. */
    occurredAtEpochMs: time0,
    /** Different lots make the avoided revision scan measurable. */
    lines: Array.from({ length: 1024 }, (_, index) => ({
      /** Distinct real capacities share the same direct signed pool. */
      to: loosePosition("empty-claim-store", { lotId: "empty-claim-lot-" + index }),
      /** Every row is valid positive loose stock. */
      amount: stockAmount("1", "piece"),
    })),
  });
  /** Use the actual canonical published projection and empty book as the planner's supported input. */
  const world = await storage.readWorld();
  const rows = await inventory.read.positions({ itemId: "item-a", lotIds: ["empty-claim-lot-0"] });
  const source = rows[0];
  if (source === undefined) throw new Error("Missing publicly received protected source.");
  const capacity = vi.spyOn(measurementRules, "inventoryMeasurementAt");
  try {
    expect(inventoryReservationCompetitionBookForPositions({
      /** Resolve the exact current item schema. */
      catalog,
      /** Preserve genuine committed stock rather than fabricated reducer input. */
      projection: world.projection,
      /** The public producer has created no reservation scope. */
      book: world.reservations,
      /** Select the real source capacity affected by protection. */
      positions: [source.key],
      /** Inspect current claim state at the preparation occurrence. */
      atEpochMs: time1,
    })).toEqual(world.reservations);
    expect(capacity).not.toHaveBeenCalled();
  } finally {
    capacity.mockRestore();
  }
});

/** Current physical competition needs retained claim rows; only a historical cut needs lifecycle replay. */
it("skips lifecycle history for current competition and retains historical cuts", async () => {
  const catalog = createTabletCatalog();
  const storage = createInMemoryInventoryDurableStorage();
  let now = time0;
  const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => now } });
  await inventory.stock.receiveMany({ operationId: "current-history-stock", occurredAtEpochMs: time0, lines: [
    { to: loosePosition("history-A"), amount: stockAmount("2", "piece") },
    { to: loosePosition("history-B"), amount: stockAmount("2", "piece") },
  ] });
  now = time1;
  await inventory.reservations.reserve({ operationId: "current-history-reserve", reservationId: "history-claim", itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["history-A"] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: now });
  for (let index = 0; index < 32; index += 1) {
    now += 1;
    await inventory.reservations.refine({ operationId: `current-history-refine-${index}`, reservationId: "history-claim",
      selector: { itemId: "item-a", placementNodeIds: ["history-A"] }, occurredAtEpochMs: now });
  }
  const world = await storage.readWorld();
  const rows = await inventory.read.positions({ itemId: "item-a" });
  const values = vi.spyOn(Object, "values");
  try {
    const current = inventoryReservationCompetitionBookForPositions({ catalog, projection: world.projection, book: world.reservations,
      positions: rows.filter(({ key }) => key.placementNodeId === "history-A").map(({ key }) => key), atEpochMs: now });
    const unrelated = inventoryReservationCompetitionBookForPositions({ catalog, projection: world.projection, book: world.reservations,
      positions: rows.filter(({ key }) => key.placementNodeId === "history-B").map(({ key }) => key), atEpochMs: now });
    const currentHistoryEnumerations = values.mock.calls.filter(([value]) => value === world.reservations.operations).length;
    expect(inventoryReservationsAt(current, now).map(({ reservationId }) => reservationId)).toEqual(["history-claim"]);
    expect(inventoryReservationsAt(unrelated, now)).toEqual([]);
    values.mockClear();
    const historical = inventoryReservationCompetitionBookForPositions({ catalog, projection: world.projection, book: world.reservations,
      positions: rows.filter(({ key }) => key.placementNodeId === "history-A").map(({ key }) => key), atEpochMs: time1 });
    expect(inventoryReservationsAt(historical, time1).map(({ lastChangedAtEpochMs }) => lastChangedAtEpochMs)).toEqual([time1]);
    expect(values.mock.calls.filter(([value]) => value === world.reservations.operations).length).toBeGreaterThan(0);
    expect(currentHistoryEnumerations).toBe(0);
  } finally { values.mockRestore(); }
});

/** Distinct live lot alternatives must not restart a fully returned placement posting. */
it("does not revisit returned claims across distinct live lot intersections", async () => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage, clock: { nowEpochMs: () => time1 } });
  const peerIds = Array.from({ length: 12 }, (_, index) => `shared-posting-${String(index).padStart(2, "0")}`);
  const lotIds = Array.from({ length: 24 }, (_, index) => `shared-lot-${index}`);
  await inventory.stock.receiveMany({ operationId: "shared-posting-stock", occurredAtEpochMs: time0,
    lines: ["P", "Q"].flatMap((placementNodeId) => lotIds.map((lotId) => ({
      to: { ...loosePosition(placementNodeId), lotId }, amount: stockAmount("12", "piece"),
    }))),
  });
  for (const reservationId of peerIds) await inventory.reservations.reserve({
    operationId: "reserve-" + reservationId, reservationId, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["P"] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  for (const lotId of lotIds) await inventory.reservations.reserve({
    operationId: "reserve-" + lotId, reservationId: lotId, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["Q"], lotIds: [lotId] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  const rows = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["P"] });
  /** Capture the complete direct-to-root path before installing work observers. */
  const ancestry = await storage.readPlacementSegment().ancestry("P");
  let peerVisits = 0;
  const nativeHas = Set.prototype.has;
  /** Observe distinct claim candidate checks while delegating the native membership operation unchanged. */
  const visits = vi.spyOn(Set.prototype, "has").mockImplementation(function (this: Set<unknown>, value: unknown) {
    if (typeof value === "string" && value.startsWith("shared-posting-")) peerVisits += 1;
    return nativeHas.call(this, value);
  });
  try {
    expect(storage.querySegmentedReservations({ positions: rows.map(({ key }) => ({ position: key, ancestry })), atEpochMs: time1 })
      .operations.map(({ reservationId }) => reservationId)).toEqual(peerIds);
  } finally { visits.mockRestore(); }
  console.info("shared posting candidate checks", peerVisits);
  expect(peerVisits).toBeGreaterThan(0);
  expect(peerVisits).toBeLessThanOrEqual(peerIds.length * 2);
});

/** Include the whole item in feasibility, even its empty revisions, without visiting other items. */
it("groups active availability claims once across retained item revisions", async () => {
  const items = Array.from({ length: 12 }, (_, index) => defineScalarInventoryItem({
    itemId: "availability-item", revisionId: "availability-revision-" + index, axisId: "pieces", unit: "piece",
  }));
  const all = [...items, defineScalarInventoryItem({
    itemId: "other-item", revisionId: "other-revision", axisId: "pieces", unit: "piece",
  })];
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage, clock: { nowEpochMs: () => time1 }, catalog: defineInventoryCatalog({
    itemRevisions: all, activeItemRevisionIds: Object.fromEntries(all.map(({ itemId, revisionId }) => [itemId, revisionId])),
  }) });
  await inventory.stock.receiveMany({ operationId: "availability-groups-stock", occurredAtEpochMs: time0,
    lines: all.map(({ itemId, revisionId }) => ({ to: { itemId, placementNodeId: "A" }, itemRevisionId: revisionId, amount: stockAmount("5", "piece") })),
  });
  for (const { itemId, revisionId } of all) await inventory.reservations.reserve({
    operationId: "reserve-" + revisionId, reservationId: "claim-" + revisionId, itemRevisionId: revisionId,
    selector: { itemId, itemRevisionIds: [revisionId], placementNodeIds: ["A"] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  const canonical = createInventoryOnce({ storage: canonicalForwardingStorage(storage), clock: { nowEpochMs: () => time1 } });
  expect((await inventory.read.reservationFeasibility()).groups).toHaveLength(all.length);
  const expected = await canonical.read.availability({ itemId: "availability-item" });
  expect(expected.reservationFeasibility.groups).toHaveLength(items.length);
  expect(expected.reservationFeasibility.status).toBe(InventoryReservationFeasibilityStatus.Feasible);
  const summary = vi.spyOn(availabilityRules, "summarizeInventoryAvailabilityRevisionFromPool");
  try {
    expect(await inventory.read.availability({ itemId: "availability-item" })).toEqual(expected);
    expect(summary).toHaveBeenCalledTimes(items.length);
    const claimVisits = summary.mock.calls.reduce((count, [input]) => count + input.activeReservations.length, 0);
    expect(claimVisits).toBe(items.length);
    for (const [input] of summary.mock.calls) expect(input.activeReservations.map(({ itemRevisionId }) => itemRevisionId)).toEqual([input.revisionId]);
  } finally { summary.mockRestore(); }
  await inventory.stock.issue({ operationId: "lose-retired-stock", occurredAtEpochMs: time1,
    itemRevisionId: "availability-revision-0", from: { itemId: "availability-item", placementNodeId: "A" },
    amount: stockAmount("5", "piece") });
  const after = await inventory.read.summaryAndAvailability({ itemId: "availability-item" });
  expect(after.availability).toEqual(await canonical.read.availability({ itemId: "availability-item" }));
  expect(after.availability.revisions).toHaveLength(items.length - 1);
  expect(after.availability.reservationFeasibility.groups).toHaveLength(items.length);
  expect(after.availability.reservationFeasibility.status).toBe(InventoryReservationFeasibilityStatus.Shortage);
});

/** Distinct lots share one rejected placement/owner intersection without consuming its base posting. */
it.each([12, 24])("reuses rejected owner intersections across %i distinct lot clauses", async (size) => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage, clock: { nowEpochMs: () => time1 } });
  const lotIds = Array.from({ length: size }, (_, index) => `owner-query-lot-${String(index).padStart(2, "0")}`);
  const peerIds = Array.from({ length: size }, (_, index) => `rejected-owner-${String(index).padStart(2, "0")}`);
  await inventory.stock.receiveMany({ operationId: "owner-intersection-stock", occurredAtEpochMs: time0, lines: [
    { to: loosePosition("owner-P", { ownerId: "X", lotId: "owner-backing" }), amount: stockAmount(String(size), "piece") },
    ...lotIds.flatMap((lotId) => [
      { to: loosePosition("owner-P", { ownerId: "Y", lotId }), amount: stockAmount("1", "piece") },
      { to: loosePosition("owner-Q", { ownerId: "Y", lotId }), amount: stockAmount(String(size + 2), "piece") },
    ]),
  ] });
  for (const reservationId of peerIds) await inventory.reservations.reserve({
    operationId: "reserve-" + reservationId, reservationId, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["owner-P"], ownerIds: ["X"] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  for (let index = 0; index <= size; index += 1) await inventory.reservations.reserve({
    operationId: "reserve-owner-wide-" + index, reservationId: "owner-wide-" + index, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["owner-Q"], ownerIds: ["Y"] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  for (const lotId of lotIds) await inventory.reservations.reserve({
    operationId: "reserve-owner-lot-" + lotId, reservationId: "owner-lot-" + lotId, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["owner-Q"], ownerIds: ["Y"], lotIds: [lotId] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  const selected = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["owner-P"], ownerIds: ["Y"] });
  const positive = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["owner-P"], ownerIds: ["X"] });
  /** Capture the complete direct-to-root path before installing work observers. */
  const ancestry = await storage.readPlacementSegment().ancestry("owner-P");
  expect(selected).toHaveLength(size);
  expect(positive).toHaveLength(1);
  /** Real returned position keys make each adapter query a supported physical selection. */
  const positions = selected.map(({ key }) => ({ position: key, ancestry }));
  /** Observe owner membership separately, including filtering done before reservation-ID deduplication. */
  const selectedOwnerPosting = JSON.stringify(["broad", "item-a-v2", "owner", "value", "Y"]);
  let candidateVisits = 0;
  let ownerMembershipProbes = 0;
  const nativeHas = Set.prototype.has;
  /** Keep native Set semantics and stored immutable records intact while counting real membership work. */
  const visits = vi.spyOn(Set.prototype, "has").mockImplementation(function <Value>(this: Set<Value>, value: Value): boolean {
    if (typeof value === "string" && value.startsWith("rejected-owner-")) candidateVisits += 1;
    if (value === selectedOwnerPosting) ownerMembershipProbes += 1;
    return nativeHas.call(this, value);
  });
  let countingAdvances = 0;
  try {
    const counted = observeReservationPostingCounts({ query: () => storage.querySegmentedReservations({ positions, atEpochMs: time1 }) });
    expect(counted.result.operations).toEqual([]);
    countingAdvances = counted.advances;
  } finally { visits.mockRestore(); }
  /** A later owner-X clause in this same query still needs all rejected placement candidates. */
  expect(storage.querySegmentedReservations({
    positions: [...positions, ...positive.map(({ key }) => ({ position: key, ancestry }))], atEpochMs: time1,
  }).operations.map(({ reservationId }) => reservationId)).toEqual(peerIds);
  /** A separate positive query also preserves the exact immutable reserve operation identities. */
  expect(storage.querySegmentedReservations({
    positions: positive.map(({ key }) => ({ position: key, ancestry })), atEpochMs: time1,
  }).operations.map(({ operationId }) => operationId)).toEqual(peerIds.map((id) => "reserve-" + id));
  console.info("rejected owner intersection work", JSON.stringify({ size, candidateVisits, ownerMembershipProbes, countingAdvances }));
  expect(ownerMembershipProbes).toBeGreaterThan(0);
  expect(countingAdvances).toBeGreaterThan(0);
  /** This scalar fixture permits one bounded posting-count sweep, independent of its lot-clause count. */
  expect(countingAdvances).toBeLessThanOrEqual(size * 14);
  expect(ownerMembershipProbes).toBeLessThanOrEqual(size * 2);
  expect(candidateVisits).toBeLessThanOrEqual(size * 2);

  /** A later real owner-X row must still seed the same claims after rejected Y lots were inspected. */
  await inventory.stock.receive({
    operationId: "owner-graph-positive-stock-" + size, occurredAtEpochMs: time1,
    to: loosePosition("owner-P", { ownerId: "X", lotId: "owner-graph-positive" }), amount: stockAmount("1", "piece"),
  });
  const graphWorld = await storage.readWorld();
  const graphHead = storage.readSegmentedStockHead();
  const peerOwnerPosting = JSON.stringify(["broad", "item-a-v2", "owner", "value", "X"]);
  let graphOwnerMembershipProbes = 0;
  /** Observe the component owner's actual rejected intersection without changing its immutable scope fragments. */
  const graphVisits = vi.spyOn(Set.prototype, "has").mockImplementation(function <Value>(this: Set<Value>, value: Value): boolean {
    if (value === selectedOwnerPosting && nativeHas.call(this, peerOwnerPosting)) graphOwnerMembershipProbes += 1;
    return nativeHas.call(this, value);
  });
  try {
    const unrelated = inventoryReservationCompetitionBookForPositions({
      catalog: createTabletCatalog(), projection: graphWorld.projection, book: graphWorld.reservations,
      positions: selected.map(({ key }) => key), atEpochMs: time1,
    });
    expect(inventoryReservationsAt(unrelated, time1)).toEqual([]);
  } finally { graphVisits.mockRestore(); }
  const laterPositive = await inventory.read.positions({
    itemId: "item-a", placementNodeIds: ["owner-P"], ownerIds: ["X"], lotIds: ["owner-graph-positive"],
  });
  expect(laterPositive).toHaveLength(1);
  const connected = inventoryReservationCompetitionBookForPositions({
    catalog: createTabletCatalog(), projection: graphWorld.projection, book: graphWorld.reservations,
    positions: laterPositive.map(({ key }) => key), atEpochMs: time1,
  });
  expect(inventoryReservationsAt(connected, time1).map(({ reservationId }) => reservationId)).toEqual(peerIds);
  expect(storage.readSegmentedStockHead()).toEqual(graphHead);
  console.info("component graph rejected owner work", JSON.stringify({ size, graphOwnerMembershipProbes }));
  expect(graphOwnerMembershipProbes).toBeGreaterThan(0);
  /** One complete negative posting proof covers these immutable owner alternatives across all selected lots. */
  expect(graphOwnerMembershipProbes).toBeLessThanOrEqual(size * 2);
}, 30_000);

/** Two broad claims share real loose rows, so the admitted edge-limit fixture must build and run a flow network. */
it("bounds sparse flow adjacency work at the admitted loose edge limit", async () => {
  const rows = 4_096;
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage, clock: { nowEpochMs: () => time1 } });
  await inventory.stock.receiveMany({ operationId: "flow-adjacency-stock", occurredAtEpochMs: time0,
    lines: Array.from({ length: rows }, (_, index) => ({
      to: loosePosition("flow-adjacency-store", { lotId: "flow-lot-" + index }), amount: stockAmount("1", "piece"),
    })) });
  for (const reservationId of ["flow-claim-a", "flow-claim-b"]) await inventory.reservations.reserve({
    operationId: "reserve-" + reservationId, reservationId, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["flow-adjacency-store"] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  const head = storage.readSegmentedStockHead();
  /** Only the actual flow owner uses numeric adjacency maps during this native read. */
  const adjacencyArrays = new WeakSet<object>();
  let flowCapacityWrites = 0;
  let arrayNeighborMembershipCells = 0;
  const nativeSet = Map.prototype.set;
  /** Unknown is limited to observing heterogeneous native Map values without changing their semantics. */
  const retain = vi.spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
    if (typeof key === "number" && Array.isArray(value)) adjacencyArrays.add(value);
    if (typeof key === "string" && /^\d+:\d+$/.test(key) && typeof value === "bigint") flowCapacityWrites += 1;
    return nativeSet.call(this, key, value);
  });
  const nativeIncludes = Array.prototype.includes;
  /** A missing neighbor makes native includes inspect the complete retained adjacency array. */
  const includes = vi.spyOn(Array.prototype, "includes").mockImplementation(function <Value>(this: Value[], value: Value, fromIndex?: number) {
    const found = nativeIncludes.call(this, value, fromIndex);
    if (adjacencyArrays.has(this) && typeof value === "number" && !found) arrayNeighborMembershipCells += this.length;
    return found;
  });
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Loose flow report requested the complete world."));
  try {
    const report = await inventory.read.reservationFeasibility(time1);
    expect(report.status).toBe(InventoryReservationFeasibilityStatus.Feasible);
    expect(report.groups).toEqual([{ itemId: "item-a", axisId: "pieces", reservationIds: ["flow-claim-a", "flow-claim-b"],
      requested: parseQuantity("2", "piece"), fulfillable: parseQuantity("2", "piece"), shortage: parseQuantity("0", "piece") }]);
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(world).not.toHaveBeenCalled();
  } finally {
    world.mockRestore(); includes.mockRestore(); retain.mockRestore();
  }
  console.info("loose flow adjacency", { rows, eligibleEdges: rows * 2, flowCapacityWrites, arrayNeighborMembershipCells });
  /** Actual residual publication is the positive control that rules out a shortcut bypassing flow. */
  expect(flowCapacityWrites).toBeGreaterThan(rows * 2);
  expect(arrayNeighborMembershipCells).toBeLessThanOrEqual(rows * 8);
}, 30_000);


it.each([{ depth: 32, lotCount: 8 }, { depth: 64, lotCount: 16 }])(
  "bounds ancestry intersection work across $lotCount lots below $depth active ancestors",
  /** Publish distinct lot claims whose only matching subtree key is the shared outer root. */
  async ({ depth, lotCount }) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage, clock: { nowEpochMs: () => time3 } });
    /** Every node and edge belongs to the ordinary public placement graph. */
    const nodes = Array.from({ length: depth }, (_, index) => "lot-ancestry-" + index);
    for (const [index, nodeId] of nodes.entries()) {
      await inventory.placement.define({ operationId: "define-" + nodeId, occurredAtEpochMs: time0,
        nodeId, placementNode: { acceptsPlacement: true } });
      if (index > 0) await inventory.placement.move({ operationId: "move-" + nodeId, occurredAtEpochMs: time0,
        nodeId, into: nodes[index - 1]! });
    }
    const root = nodes[0]!;
    const bin = nodes[depth - 1]!;
    const lots = Array.from({ length: lotCount }, (_, index) => "ancestry-selected-" + String(index).padStart(2, "0"));
    await inventory.stock.receiveMany({ operationId: "ancestry-lot-stock", occurredAtEpochMs: time0, lines: [
      ...lots.map((lotId) => ({ to: loosePosition(bin, { lotId }), amount: stockAmount("1", "piece") })),
      { to: loosePosition(bin, { lotId: "ancestry-peer" }), amount: stockAmount(String(depth), "piece") },
    ] });
    /** These genuine peer claims keep every earlier ancestry alternative active without matching a selected lot. */
    const peerIds: string[] = [];
    for (const [index, nodeId] of nodes.entries()) {
      const reservationId = "ancestry-peer-" + String(index).padStart(2, "0");
      peerIds.push(reservationId);
      await inventory.reservations.reserve({ operationId: "reserve-" + reservationId, reservationId,
        itemRevisionId: "item-a-v2", selector: { itemId: "item-a", lotIds: ["ancestry-peer"], withinPlacementNodeIds: [nodeId] },
        requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
    }
    const selectedIds: string[] = [];
    for (const lotId of lots) {
      const reservationId = "claim-" + lotId;
      selectedIds.push(reservationId);
      await inventory.reservations.reserve({ operationId: "reserve-" + reservationId, reservationId,
        itemRevisionId: "item-a-v2", selector: { itemId: "item-a", lotIds: [lotId], withinPlacementNodeIds: [root] },
        requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
    }
    const pool = storage.readSegmentedStockPool({
      selector: { itemId: "item-a", placementNodeIds: [bin] }, itemRevisionId: "item-a-v2",
      reservationAtEpochMs: time1, physicalOnly: true,
    });
    const selected = pool.positions.filter((row) => row.position.key.lotId !== "ancestry-peer")
      .map((row) => ({ position: row.position.key, ancestry: row.ancestry }));
    const peer = pool.positions.find((row) => row.position.key.lotId === "ancestry-peer");
    if (peer === undefined) throw new Error("Expected the public peer lot.");
    expect(selected).toHaveLength(lotCount);
    expect(selected[0]?.ancestry).toHaveLength(depth);
    expect(selected[0]?.ancestry[depth - 1]).toBe(root);
    const before = storage.readSegmentedStockHead();
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Ancestry intersection requested the complete world."));
    /** Count real subtree-key membership checks while preserving every intrinsic Set result. */
    let ancestryMembershipChecks = 0;
    const has = Set.prototype.has;
    const membership = vi.spyOn(Set.prototype, "has").mockImplementation(function <Value>(this: Set<Value>, key: Value): boolean {
      if (typeof key === "string" && key.startsWith('["broad","item-a-v2","within",')) ancestryMembershipChecks += 1;
      return has.call(this, key);
    });
    let operations: ReturnType<typeof storage.querySegmentedReservations>["operations"];
    try {
      operations = storage.querySegmentedReservations({ positions: selected, atEpochMs: time1 }).operations;
    } finally {
      membership.mockRestore();
    }
    try {
      expect(operations.map(({ reservationId }) => reservationId)).toEqual(selectedIds);
      expect(storage.querySegmentedReservations({ positions: [{ position: peer.position.key, ancestry: peer.ancestry }], atEpochMs: time1 })
        .operations.map(({ reservationId }) => reservationId)).toEqual(peerIds);
      expect(storage.readSegmentedStockHead()).toEqual(before);
      expect(world).not.toHaveBeenCalled();
      console.info(JSON.stringify({ depth, lotCount, ancestryMembershipChecks }));
      expect(ancestryMembershipChecks).toBeGreaterThan(0);
      expect(ancestryMembershipChecks).toBeLessThanOrEqual(lotCount * 2);
    } finally {
      world.mockRestore();
    }
  },
);


it.each([
  { groupCount: 1, componentCount: 64, exceedsGroupBudget: true },
  { groupCount: 3, componentCount: 18, exceedsGroupBudget: false },
])("keeps independent assignment budgets for $groupCount groups with $componentCount partitions each",
  /** Real receipts and claims admit each small connected component before its loose backing is issued. */
  async ({ groupCount, componentCount, exceedsGroupBudget }) => {
    const weights = [486965, 899129, 412179, 901103, 633847, 850937, 391793, 728743, 964213, 523109, 610057, 312839, 795727, 436891];
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const items = Array.from({ length: groupCount }, (_, group) => defineScalarInventoryItem({
      itemId: "budget-packs-" + group, revisionId: "budget-packs-" + group + "-v1", axisId: "pieces", unit: "piece",
    }));
    const packsByGroup = items.map((item, group) => weights.map((weight, index) => defineScalarInventoryPackaging({
      revisionId: "budget-pack-" + group + "-" + index, item, packageUnit: "box", contains: String(weight),
    })));
    const catalog = defineInventoryCatalog({ itemRevisions: items,
      activeItemRevisionIds: Object.fromEntries(items.map((item) => [item.itemId, item.revisionId])),
      packagingRevisions: packsByGroup.flat() });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => time3 } });
    for (const [group, item] of items.entries()) for (let component = 0; component < componentCount; component += 1) {
      const placementNodeId = "budget-store-" + group + "-" + component;
      await inventory.stock.receiveMany({ operationId: "budget-stock-" + group + "-" + component, occurredAtEpochMs: time0, lines: [
        { to: { itemId: item.itemId, placementNodeId }, amount: stockAmount(String(total), "piece") },
        ...packsByGroup[group]!.map((pack) => ({ to: { itemId: item.itemId, placementNodeId }, amount: packageAmount(1, pack.revisionId) })),
      ] });
      for (let claim = 0; claim < 2; claim += 1) {
        const reservationId = "budget-claim-" + group + "-" + String(component).padStart(2, "0") + "-" + claim;
        await inventory.reservations.reserve({ operationId: "reserve-" + reservationId, reservationId,
          itemRevisionId: item.revisionId, selector: { itemId: item.itemId, placementNodeIds: [placementNodeId] },
          requested: parseQuantity(String(total / 2), "piece"), createdAtEpochMs: group === 0 && component === 0 ? time1 : time2 });
      }
      await inventory.stock.issue({ operationId: "budget-loose-loss-" + group + "-" + component, occurredAtEpochMs: time2,
        from: { itemId: item.itemId, placementNodeId }, amount: stockAmount(String(total), "piece") });
    }
    const before = storage.readSegmentedStockHead();
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Partitioned budget report requested the complete world."));
    /** Each retained assignment-state fingerprint follows a genuine charged search visit. */
    let stateFingerprints = 0;
    const fingerprint = canonicalRules.inventoryIntentFingerprint;
    const states = vi.spyOn(canonicalRules, "inventoryIntentFingerprint").mockImplementation((value) => {
      if (Array.isArray(value) && typeof value[0] === "number" && Array.isArray(value[1])) stateFingerprints += 1;
      return fingerprint(value);
    });
    try {
      /** Only the first pair is active at this cut; its exact shortage is independent of the other groups. */
      const single = await inventory.read.reservationFeasibility(time1);
      expect(single).toEqual({ atEpochMs: time1, status: InventoryReservationFeasibilityStatus.Shortage, groups: [{
        itemId: items[0]!.itemId, axisId: "pieces", reservationIds: ["budget-claim-0-00-0", "budget-claim-0-00-1"],
        requested: parseQuantity(String(total), "piece"), fulfillable: parseQuantity("8634693", "piece"),
        shortage: parseQuantity("312839", "piece"),
      }] });
      const singleStateFingerprints = stateFingerprints;
      expect(singleStateFingerprints).toBeGreaterThan(0);
      stateFingerprints = 0;
      let bounded = false;
      let complete: Awaited<ReturnType<typeof inventory.read.reservationFeasibility>> | undefined;
      try {
        complete = await inventory.read.reservationFeasibility(time2);
      } catch (error) {
        if (!(error instanceof InventoryReservationFeasibilityLimitError)) throw error;
        expect(error.message).toBe("Reservation indivisible assignment exceeded its safe search bound; narrow the selectors.");
        bounded = true;
      }
      console.info("partitioned assignment budget", JSON.stringify({ groupCount, componentCount, singleStateFingerprints, stateFingerprints, bounded }));
      expect(storage.readSegmentedStockHead()).toEqual(before);
      expect(world).not.toHaveBeenCalled();
      expect(stateFingerprints).toBeGreaterThan(0);
      expect(bounded).toBe(exceedsGroupBudget);
      if (exceedsGroupBudget) {
        expect(complete).toBeUndefined();
        expect(stateFingerprints).toBeLessThanOrEqual(100_000);
      } else {
        /** Combined work may exceed one budget when every distinct competing group stays within its own limit. */
        expect(stateFingerprints).toBeGreaterThan(100_000);
        expect(complete).toEqual({ atEpochMs: time2, status: InventoryReservationFeasibilityStatus.Shortage,
          groups: items.map((item, group) => ({
            itemId: item.itemId, axisId: "pieces",
            reservationIds: Array.from({ length: componentCount }, (_, component) => [0, 1].map(
              (claim) => "budget-claim-" + group + "-" + String(component).padStart(2, "0") + "-" + claim,
            )).flat(),
            requested: parseQuantity(String(total * componentCount), "piece"),
            fulfillable: parseQuantity(String(8634693 * componentCount), "piece"),
            shortage: parseQuantity(String(312839 * componentCount), "piece"),
          })),
        });
      }
    } finally {
      states.mockRestore();
      world.mockRestore();
    }
  }, 30_000);

/** A broad public reserve covers the original rows before reached narrow claim scopes are expanded. */
it.each([12, 24])("does not refilter covered pool rows across %i reached lot scopes", async (size) => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage, clock: { nowEpochMs: () => time2 } });
  const lotIds = Array.from({ length: size }, (_, index) => `covered-pool-lot-${String(index).padStart(2, "0")}`);
  const peerIds = lotIds.map((lotId) => "claim-" + lotId);
  await inventory.stock.receiveMany({
    operationId: "covered-pool-stock", occurredAtEpochMs: time0,
    lines: lotIds.map((lotId) => ({ to: loosePosition("covered-pool", { lotId }), amount: stockAmount("2", "piece") })),
  });
  for (const lotId of lotIds) await inventory.reservations.reserve({
    operationId: "reserve-" + lotId, reservationId: "claim-" + lotId, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["covered-pool"], lotIds: [lotId] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  const matches = vi.spyOn(stockScopeRules, "inventoryScopedStockMatches");
  const queries = vi.spyOn(storage, "querySegmentedReservations");
  const pools = vi.spyOn(storage, "readSegmentedStockPool");
  const worlds = vi.spyOn(storage, "readWorld");
  let broadFilteringVisits = 0;
  let narrowFilteringVisits = 0;
  try {
    const result = await inventory.reservations.reserve({
      operationId: "reserve-covered-pool-wide", reservationId: "covered-pool-wide", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["covered-pool"] },
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
    });
    expect(result.reservation.status).toBe(InventoryReservationStatus.Active);
    expect(worlds).not.toHaveBeenCalled();
    expect(pools).toHaveBeenCalledTimes(1);
    expect(queries.mock.calls.map(([query]) => query.atEpochMs)).toEqual([time1, time2]);
    for (const [query] of queries.mock.calls) {
      expect(query.positions?.map(({ position }) => position.lotId).sort()).toEqual(lotIds);
      expect(query.positions?.every(({ deficitPool }) => deficitPool !== true)).toBe(true);
    }
    for (const result of queries.mock.results) {
      if (result.type !== "return") throw new Error("The native dependency query did not return its actual selection.");
      const selected = await result.value;
      expect(selected.operations.map(({ reservationId }) => reservationId)).toEqual(peerIds);
      expect(selected.operations.map(({ operationId }) => operationId)).toEqual(lotIds.map((lotId) => "reserve-" + lotId));
    }
    for (const [, selector] of matches.mock.calls) {
      if (selector.placementNodeIds?.includes("covered-pool") !== true) continue;
      /** Retained claim selectors carry normalized Allowed constraints rather than the authored shorthand. */
      const selectedLots = selector.lotIds ?? selector.lot?.valueIds;
      if (selectedLots === undefined) broadFilteringVisits += 1;
      else if (selectedLots.every((lotId) => lotIds.includes(lotId))) narrowFilteringVisits += 1;
    }
  } finally {
    worlds.mockRestore(); pools.mockRestore(); queries.mockRestore(); matches.mockRestore();
  }
  console.info("covered reservation pool filtering", JSON.stringify({ size, broadFilteringVisits, narrowFilteringVisits }));
  expect(broadFilteringVisits).toBeGreaterThan(0);
  /** Every original position/ancestry query was submitted at both cuts before these narrow scopes were reached. */
  expect(narrowFilteringVisits).toBe(0);
}, 30_000);

/** Reached finite lot clauses select only their remaining lot postings inside one captured backing pool. */
it.each([12, 24])("indexes uncovered lot candidates across %i reached claim scopes", async (size) => {
  /** Real stock and peer claims precede the one observed public command. */
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({
    /** Established exact item and packaging definitions. */
    catalog: createTabletCatalog(),
    /** Ordinary native publication and reads. */
    storage,
    /** Keep occurrence and record authority cuts distinct. */
    clock: { nowEpochMs: () => time2 },
  });
  /** Each peer accepts the shared lot and one distinct alternative. */
  const lotIds = Array.from({ length: size }, (_, index) => "uncovered-lot-" + String(index).padStart(2, "0"));
  const peerIds = lotIds.map(/** One exact claim per alternative. */ (lotId) => "claim-" + lotId);
  await inventory.stock.receiveMany({
    /** One genuine seed receipt. */
    operationId: "uncovered-pool-stock",
    /** Stock exists before the claims. */
    occurredAtEpochMs: time0,
    /** One common piece and one alternative piece per peer. */
    lines: ["uncovered-shared", ...lotIds].map(/** Retain one common physical pool. */ (lotId) => ({
      /** Exact physical destination and lot. */
      to: loosePosition("uncovered-pool", { lotId }),
      /** Exact one-piece stock. */
      amount: stockAmount("1", "piece"),
    })),
  });
  for (const lotId of lotIds) await inventory.reservations.reserve({
    /** Stable command identity. */
    operationId: "reserve-" + lotId,
    /** Exact peer claim identity. */
    reservationId: "claim-" + lotId,
    /** Shared retained active revision. */
    itemRevisionId: "item-a-v2",
    /** The common lot discovers each peer's distinct alternative. */
    selector: { itemId: "item-a", placementNodeIds: ["uncovered-pool"], lotIds: ["uncovered-shared", lotId] },
    /** Each peer needs one of its two eligible pieces. */
    requested: parseQuantity("1", "piece"),
    /** Every peer is active at both checked cuts. */
    createdAtEpochMs: time1,
  });
  /** Observe real predicate work without changing its input or return value. */
  const matches = vi.spyOn(stockScopeRules, "inventoryScopedStockMatches");
  const queries = vi.spyOn(storage, "querySegmentedReservations");
  const pools = vi.spyOn(storage, "readSegmentedStockPool");
  const worlds = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Finite-lot reserve requested the complete world."));
  /** Count only reached two-lot clauses, excluding the initial one-lot request. */
  let reachedLotVisits = 0;
  try {
    const result = await inventory.reservations.reserve({
      /** This is the one measured command. */
      operationId: "reserve-uncovered-shared",
      /** Reserve the common piece while all peers retain their alternatives. */
      reservationId: "uncovered-shared",
      /** Preserve the same retained item revision. */
      itemRevisionId: "item-a-v2",
      /** Reach the entire component through its common lot. */
      selector: { itemId: "item-a", placementNodeIds: ["uncovered-pool"], lotIds: ["uncovered-shared"] },
      /** Exact one-piece demand. */
      requested: parseQuantity("1", "piece"),
      /** Retain both authority cuts. */
      createdAtEpochMs: time1,
    });
    expect(result.reservation.status).toBe(InventoryReservationStatus.Active);
    expect(worlds).not.toHaveBeenCalled();
    expect(pools).toHaveBeenCalledTimes(1);
    expect(queries.mock.calls.map(/** Submit each frontier at both cuts. */ ([query]) => query.atEpochMs))
      .toEqual([time1, time2, time1, time2]);
    for (const selected of queries.mock.results) {
      if (selected.type !== "return") throw new Error("The native query did not return its actual selection.");
      expect((await selected.value).operations.map(/** Compare every captured peer. */ ({ reservationId }) => reservationId).sort())
        .toEqual([...peerIds].sort());
    }
    for (const [, selector] of matches.mock.calls) {
      if (selector.placementNodeIds?.includes("uncovered-pool") !== true) continue;
      const selectedLots = selector.lotIds ?? selector.lot?.valueIds;
      if (selectedLots?.length === 2 && selectedLots.includes("uncovered-shared")) reachedLotVisits += 1;
    }
  } finally {
    worlds.mockRestore(); pools.mockRestore(); queries.mockRestore(); matches.mockRestore();
  }
  console.info("uncovered finite-lot filtering", JSON.stringify({ size, reachedLotVisits }));
  expect(reachedLotVisits).toBeGreaterThan(0);
  /** At most two lot postings per clause; covered rows cannot be searched again. */
  expect(reachedLotVisits).toBeLessThanOrEqual(size * 2);
}, 30_000);

/** Rejection by an earlier narrow scope cannot consume the later broad peer's real row dependency. */
it("retains uncovered pool rows for later matching claim scopes", async () => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage, clock: { nowEpochMs: () => time2 } });
  await inventory.stock.receiveMany({
    operationId: "later-pool-stock", occurredAtEpochMs: time0,
    lines: ["later-A", "later-B"].map((lotId) => ({ to: loosePosition("later-pool", { lotId }), amount: stockAmount("1", "piece") })),
  });
  await inventory.reservations.reserve({
    operationId: "reserve-later-wide", reservationId: "later-wide", itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["later-pool"], lotIds: ["later-A", "later-B"] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  await inventory.reservations.reserve({
    operationId: "reserve-later-B", reservationId: "later-B", itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["later-pool"], lotIds: ["later-B"] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  const head = storage.readSegmentedStockHead();
  const queries = vi.spyOn(storage, "querySegmentedReservations");
  try {
    await expect(inventory.reservations.reserve({
      operationId: "reserve-later-A", reservationId: "later-A", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["later-pool"], lotIds: ["later-A"] },
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
    })).rejects.toThrow("cannot all be fulfilled simultaneously");
    expect(queries.mock.calls.map(([query]) => ({
      atEpochMs: query.atEpochMs, lots: query.positions?.map(({ position }) => position.lotId),
    }))).toEqual([
      { atEpochMs: time1, lots: ["later-A"] }, { atEpochMs: time2, lots: ["later-A"] },
      { atEpochMs: time1, lots: ["later-B"] }, { atEpochMs: time2, lots: ["later-B"] },
    ]);
    const selections: string[][] = [];
    for (const result of queries.mock.results) {
      if (result.type !== "return") throw new Error("The native dependency query did not return its actual selection.");
      selections.push((await result.value).operations.map(({ reservationId }) => reservationId));
    }
    expect(selections).toEqual([["later-wide"], ["later-wide"], ["later-B", "later-wide"], ["later-B", "later-wide"]]);
  } finally { queries.mockRestore(); }
  expect(storage.readSegmentedStockHead()).toEqual(head);
  expect((await storage.readSegmentedReservationState({ reservationId: "later-A" })).reservation).toBeUndefined();
});


/** A public feasibility read prepares one full subtree group for lots sharing a captured placement. */
it("reuses complete ancestry posting groups across public feasibility stock rows", async () => {
  const depth = 12;
  /** A real large group selects component discovery; each lot remains independently feasible. */
  const lotCount = 129;
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({
    /** Use the real current native adapter throughout graph and claim publication. */
    storage,
    /** Keep immutable revision, qualified dimensions and units from the ordinary fixture. */
    catalog: createTabletCatalog(),
    /** The report observes all claims at one deterministic authority cut. */
    clock: { nowEpochMs: () => time1 },
  });
  const nodes = Array.from({ length: depth }, (_, index) => "competition-path-" + index);
  for (const [index, nodeId] of nodes.entries()) {
    await inventory.placement.define({
      operationId: "define-" + nodeId, occurredAtEpochMs: time0, nodeId, placementNode: { acceptsPlacement: true },
    });
    if (index > 0) await inventory.placement.move({
      operationId: "move-" + nodeId, occurredAtEpochMs: time0, nodeId, into: nodes[index - 1]!,
    });
  }
  const root = nodes[0]!;
  const bin = nodes[depth - 1]!;
  const lots = Array.from({ length: lotCount }, (_, index) => "competition-lot-" + String(index).padStart(3, "0"));
  await inventory.stock.receiveMany({
    operationId: "competition-lot-stock", occurredAtEpochMs: time0,
    lines: lots.map((lotId) => ({ to: loosePosition(bin, { lotId }), amount: stockAmount("2", "piece") })),
  });
  for (const lotId of lots) await inventory.reservations.reserve({
    operationId: "reserve-" + lotId, reservationId: "claim-" + lotId, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", lotIds: [lotId], withinPlacementNodeIds: [root] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  /** Canonical parity is captured before the indexed read's whole-world trap is installed. */
  const canonical = createInventoryOnce({ storage: canonicalForwardingStorage(storage), clock: { nowEpochMs: () => time1 } });
  const expected = await canonical.read.reservationFeasibility(time1);
  expect(expected.status).toBe(InventoryReservationFeasibilityStatus.Feasible);
  expect(expected.groups).toEqual([{
    itemId: "item-a", axisId: "pieces", reservationIds: lots.map((lotId) => "claim-" + lotId),
    requested: parseQuantity(String(lotCount), "piece"), fulfillable: parseQuantity(String(lotCount), "piece"),
    shortage: parseQuantity("0", "piece"),
  }]);
  const before = storage.readSegmentedStockHead();
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Feasibility ancestry preparation requested the whole world."));
  /** The intrinsic spy delegates every call and observes only complete subtree-key arrays. */
  const stringify = vi.spyOn(JSON, "stringify");
  let completeGroupSerializations = 0;
  let subtreeKeySerializations = 0;
  try {
    expect(await inventory.read.reservationFeasibility(time1)).toEqual(expected);
    for (const [value] of stringify.mock.calls) {
      if (!Array.isArray(value)) continue;
      if (value[0] === "broad" && value[2] === "within") subtreeKeySerializations += 1;
      if (value.length === depth + 1 && value[0] === '["broad","item-a-v2","within","any"]') completeGroupSerializations += 1;
    }
    expect(world).not.toHaveBeenCalled();
    expect(storage.readSegmentedStockHead()).toEqual(before);
  } finally {
    stringify.mockRestore();
    world.mockRestore();
  }
  console.info("feasibility subtree preparation", { depth, lotCount, completeGroupSerializations, subtreeKeySerializations });
  expect(completeGroupSerializations).toBeGreaterThan(0);
  expect(completeGroupSerializations).toBeLessThanOrEqual(1);
  // Each claim contributes its one root key; the shared physical path is expanded only once.
  expect(subtreeKeySerializations).toBeLessThanOrEqual(lotCount + depth + 1);
});

/** Mixed owner and custodian rejections share one complete posting proof without consuming its candidates. */
it.each([12, 24])("reuses mixed rejected filters across %i distinct lot clauses", async (size) => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage, clock: { nowEpochMs: () => time1 } });
  const lotIds = Array.from({ length: size }, (_, index) => `mixed-query-lot-${String(index).padStart(2, "0")}`);
  const peerIds = Array.from({ length: size }, (_, index) => `mixed-rejected-${String(index).padStart(2, "0")}`);
  await inventory.stock.receiveMany({ operationId: "mixed-filter-stock", occurredAtEpochMs: time0, lines: [
    { to: loosePosition("mixed-P", { ownerId: "X", custodianId: "Y", lotId: "owner-backing" }), amount: stockAmount(String(size), "piece") },
    { to: loosePosition("mixed-P", { ownerId: "Y", custodianId: "X", lotId: "custodian-backing" }), amount: stockAmount(String(size), "piece") },
    ...lotIds.flatMap((lotId) => [
      { to: loosePosition("mixed-P", { ownerId: "Y", custodianId: "Y", lotId }), amount: stockAmount("1", "piece") },
      { to: loosePosition("mixed-Q", { ownerId: "Y", custodianId: "Y", lotId }), amount: stockAmount(String(size + 2), "piece") },
    ]),
  ] });
  for (const [index, reservationId] of peerIds.entries()) await inventory.reservations.reserve({
    operationId: "reserve-" + reservationId, reservationId, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["mixed-P"],
      ...(index < size / 2 ? { ownerIds: ["X"] } : { ownerIds: ["Y"], custodianIds: ["X"] }) },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  for (let index = 0; index <= size; index += 1) await inventory.reservations.reserve({
    operationId: "reserve-mixed-wide-" + index, reservationId: "mixed-wide-" + index, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["mixed-Q"], ownerIds: ["Y"], custodianIds: ["Y"] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  for (const lotId of lotIds) await inventory.reservations.reserve({
    operationId: "reserve-mixed-lot-" + lotId, reservationId: "mixed-lot-" + lotId, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["mixed-Q"], ownerIds: ["Y"], custodianIds: ["Y"], lotIds: [lotId] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  const selected = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["mixed-P"], ownerIds: ["Y"], custodianIds: ["Y"] });
  const ownerPositive = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["mixed-P"], ownerIds: ["X"] });
  const custodianPositive = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["mixed-P"], custodianIds: ["X"] });
  /** Capture the complete direct-to-root path before installing work observers. */
  const ancestry = await storage.readPlacementSegment().ancestry("mixed-P");
  expect(selected).toHaveLength(size);
  expect(ownerPositive).toHaveLength(1);
  expect(custodianPositive).toHaveLength(1);
  const positions = selected.map(({ key }) => ({ position: key, ancestry }));
  const positives = [...ownerPositive, ...custodianPositive].map(({ key }) => ({ position: key, ancestry }));
  const ownerY = JSON.stringify(["broad", "item-a-v2", "owner", "value", "Y"]);
  const ownerX = JSON.stringify(["broad", "item-a-v2", "owner", "value", "X"]);
  const custodianY = JSON.stringify(["broad", "item-a-v2", "custodian", "value", "Y"]);
  const custodianX = JSON.stringify(["broad", "item-a-v2", "custodian", "value", "X"]);
  let candidateVisits = 0;
  let countingAdvances = 0;
  const nativeHas = Set.prototype.has;
  /** Observe native membership work without changing stored intervals or public query inputs. */
  const visits = vi.spyOn(Set.prototype, "has").mockImplementation(function <Value>(this: Set<Value>, value: Value): boolean {
    if (typeof value === "string" && value.startsWith("mixed-rejected-")) candidateVisits += 1;
    return nativeHas.call(this, value);
  });
  try {
    const counted = observeReservationPostingCounts({ query: () => storage.querySegmentedReservations({ positions, atEpochMs: time1 }) });
    expect(counted.result.operations).toEqual([]);
    countingAdvances = counted.advances;
  } finally { visits.mockRestore(); }
  /** Both later alternatives must retain their complete immutable claims in this same multi-position query. */
  expect(storage.querySegmentedReservations({ positions: [...positions, ...positives], atEpochMs: time1 })
    .operations.map(({ operationId }) => operationId)).toEqual(peerIds.map((id) => "reserve-" + id));

  const world = await storage.readWorld();
  const head = storage.readSegmentedStockHead();
  let graphRejectionProbes = 0;
  /** The component graph must reuse the same mixed proof before any reservation-ID deduplication. */
  const graphVisits = vi.spyOn(Set.prototype, "has").mockImplementation(function <Value>(this: Set<Value>, value: Value): boolean {
    if ((value === ownerY && nativeHas.call(this, ownerX)) ||
        (value === custodianY && nativeHas.call(this, custodianX))) graphRejectionProbes += 1;
    return nativeHas.call(this, value);
  });
  try {
    const unrelated = inventoryReservationCompetitionBookForPositions({
      catalog: createTabletCatalog(), projection: world.projection, book: world.reservations,
      positions: selected.map(({ key }) => key), atEpochMs: time1,
    });
    expect(inventoryReservationsAt(unrelated, time1)).toEqual([]);
  } finally { graphVisits.mockRestore(); }
  const connected = inventoryReservationCompetitionBookForPositions({
    catalog: createTabletCatalog(), projection: world.projection, book: world.reservations,
    positions: [...selected, ...ownerPositive, ...custodianPositive].map(({ key }) => key), atEpochMs: time1,
  });
  expect(inventoryReservationsAt(connected, time1).map(({ reservationId }) => reservationId)).toEqual(peerIds);
  expect(storage.readSegmentedStockHead()).toEqual(head);
  console.info("mixed rejection work", JSON.stringify({ size, candidateVisits, countingAdvances, graphRejectionProbes }));
  expect(candidateVisits).toBeGreaterThan(0);
  expect(graphRejectionProbes).toBeGreaterThan(0);
  expect(candidateVisits).toBeLessThanOrEqual(size * 2);
  expect(graphRejectionProbes).toBeLessThanOrEqual(size * 2);
}, 30_000);

/** Distinct rejecting lots must keep singleton-proof lookup independent of earlier unrelated proofs. */
it.each([12, 24])("indexes singleton rejection proofs across %i distinct backed lot queries", async (size) => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage, clock: { nowEpochMs: () => time1 } });
  const lotIds = Array.from({ length: size }, (_, index) => `singleton-lot-${String(index).padStart(2, "0")}`);
  const pClaimId = "singleton-P-claim";
  await inventory.stock.receiveMany({
    operationId: "singleton-proof-stock", occurredAtEpochMs: time0,
    lines: [
      { to: loosePosition("singleton-P", { lotId: "Z" }), amount: stockAmount("1", "piece") },
      ...lotIds.flatMap((lotId) => [
        { to: loosePosition("singleton-P", { lotId }), amount: stockAmount("1", "piece") },
        { to: loosePosition("singleton-Q", { lotId }), amount: stockAmount("2", "piece") },
      ]),
    ],
  });
  await inventory.reservations.reserve({
    operationId: "reserve-singleton-P", reservationId: pClaimId, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["singleton-P"], lotIds: ["Z"] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  await inventory.reservations.reserve({
    operationId: "reserve-singleton-Q-wide", reservationId: "singleton-Q-wide", itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["singleton-Q"] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  for (const lotId of lotIds) await inventory.reservations.reserve({
    operationId: "reserve-" + lotId, reservationId: "claim-" + lotId, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["singleton-Q"], lotIds: [lotId] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  const selected = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["singleton-P"], lotIds });
  const positive = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["singleton-P"], lotIds: ["Z"] });
  /** Capture the complete direct-to-root path before installing work observers. */
  const ancestry = await storage.readPlacementSegment().ancestry("singleton-P");
  expect(selected).toHaveLength(size);
  expect(positive).toHaveLength(1);
  const positions = selected.map(({ key }) => ({ position: key, ancestry }));
  const positivePositions = positive.map(({ key }) => ({ position: key, ancestry }));
  /** Each prepared lot group contains the real Q-wide wildcard posting and one distinct lot posting. */
  const encodedLotWildcard = JSON.stringify(JSON.stringify(["broad", "item-a-v2", "lot", "any"])).slice(1, -1);
  /** Count both linear and indexed membership probes against actual prepared lot-group identities. */
  function observeLookup<Result>(read: () => Result): { result: Result; proofLookups: number; candidateVisits: number } {
    const numericGroups = new Set<number>();
    const objectGroups = new WeakSet<object>();
    let proofLookups = 0;
    let candidateVisits = 0;
    const nativeHas = Set.prototype.has;
    const nativeIncludes = Array.prototype.includes;
    const nativeSet = Map.prototype.set;
    /** Unknown is confined to observing heterogeneous native collection arguments. */
    function isLotGroup(value: unknown): boolean {
      return typeof value === "number" ? nativeHas.call(numericGroups, value)
        : typeof value === "object" && value !== null && objectGroups.has(value);
    }
    /** Observe original group construction without changing the immutable prepared values. */
    const retain = vi.spyOn(Map.prototype, "set").mockImplementation(function <Key, Value>(this: Map<Key, Value>, key: Key, value: Value) {
      if (typeof key === "string" && key.includes(encodedLotWildcard)) {
        if (typeof value === "number") numericGroups.add(value);
        else if (typeof value === "object" && value !== null && "membership" in value && "postingCount" in value) objectGroups.add(value);
      }
      return nativeSet.call(this, key, value);
    });
    /** Include array scans so reducing candidate visits cannot hide growing cached-proof lookup work. */
    const includes = vi.spyOn(Array.prototype, "includes").mockImplementation(function <Value>(this: Value[], value: Value, fromIndex?: number): boolean {
      if (isLotGroup(value)) proofLookups += 1;
      return nativeIncludes.call(this, value, fromIndex);
    });
    /** Count indexed proof probes on the same footing while observing the one real P candidate separately. */
    const has = vi.spyOn(Set.prototype, "has").mockImplementation(function <Value>(this: Set<Value>, value: Value): boolean {
      if (isLotGroup(value)) proofLookups += 1;
      if (value === pClaimId) candidateVisits += 1;
      return nativeHas.call(this, value);
    });
    try { return { result: read(), proofLookups, candidateVisits }; }
    finally { has.mockRestore(); includes.mockRestore(); retain.mockRestore(); }
  }
  const indexed = observeLookup(() => storage.querySegmentedReservations({ positions, atEpochMs: time1 }));
  expect(indexed.result.operations).toEqual([]);
  expect(indexed.candidateVisits).toBe(size);
  /** An appended positive clause must still reach the retained P/Z claim after every rejected lot. */
  expect(storage.querySegmentedReservations({ positions: [...positions, ...positivePositions], atEpochMs: time1 })
    .operations.map(({ operationId }) => operationId)).toEqual(["reserve-singleton-P"]);
  const world = await storage.readWorld();
  const head = storage.readSegmentedStockHead();
  const graph = observeLookup(() => inventoryReservationCompetitionBookForPositions({
    catalog: createTabletCatalog(), projection: world.projection, book: world.reservations,
    positions: selected.map(({ key }) => key), atEpochMs: time1,
  }));
  expect(inventoryReservationsAt(graph.result, time1)).toEqual([]);
  const connected = inventoryReservationCompetitionBookForPositions({
    catalog: createTabletCatalog(), projection: world.projection, book: world.reservations,
    positions: [...selected, ...positive].map(({ key }) => key), atEpochMs: time1,
  });
  expect(inventoryReservationsAt(connected, time1).map(({ reservationId }) => reservationId)).toEqual([pClaimId]);
  expect(storage.readSegmentedStockHead()).toEqual(head);
  console.info("singleton rejection lookup work", {
    size, intervalCandidateVisits: indexed.candidateVisits, intervalProofLookups: indexed.proofLookups, graphProofLookups: graph.proofLookups,
  });
  expect(indexed.proofLookups).toBeGreaterThan(0);
  expect(graph.proofLookups).toBeGreaterThan(0);
  expect.soft(indexed.proofLookups).toBeLessThanOrEqual(size * 2);
  expect.soft(graph.proofLookups).toBeLessThanOrEqual(size * 3);
}, 30_000);

/** An intact receipt can join independently admitted loose-backed claims without removing their legal backing. */
it.each([
  { canonical: false, claimCount: 129, rowsPerClaim: 1 },
  { canonical: true, claimCount: 129, rowsPerClaim: 1 },
  { canonical: false, claimCount: 128, rowsPerClaim: 5 },
  { canonical: true, claimCount: 128, rowsPerClaim: 5 },
])("keeps loose-backed claims readable after an intact receipt joins them (canonical=$canonical, claims=$claimCount, rows=$rowsPerClaim)", async ({ canonical, claimCount, rowsPerClaim }) => {
  /** Ordinary scalar stock and the later one-piece intact package share one immutable revision. */
  const item = defineScalarInventoryItem({
    itemId: "whole-bridge-item", revisionId: "whole-bridge-v1", axisId: "pieces", unit: "piece",
  });
  const pack = defineScalarInventoryPackaging({
    revisionId: "whole-bridge-pack", item, packageUnit: "box", contains: "1",
  });
  const storage = createInMemoryInventoryDurableStorage();
  /** Keep public occurrence cuts aligned with genuine stock and claim publication. */
  let now = time1;
  const inventory = createInventoryOnce({
    /** Both routes use the same current, correctly typed reference adapter. */
    storage: canonical ? canonicalForwardingStorage(storage) : storage,
    /** Publish the real scalar/package definitions before ordinary stock work. */
    catalog: defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { "whole-bridge-item": item.revisionId }, packagingRevisions: [pack],
    }),
    /** No report may acquire a later clock value than its selected cut. */
    clock: { nowEpochMs: () => now },
    /** Physical writes continue to record truth independently of reservation diagnostics. */
    deficitPolicy: InventoryDeficitPolicy.Record,
  });
  /** Private lots keep each initial admission in its own feasible component. */
  const lotIds = Array.from({ length: claimCount }, (_, index) => "whole-bridge-" + String(index).padStart(3, "0"));
  /** Several real bins reach the row cap without exceeding the claim cap. */
  const placements = Array.from({ length: rowsPerClaim }, (_, index) => "whole-bridge-store-" + index);
  await inventory.stock.receiveMany({
    operationId: "whole-bridge-private-stock", occurredAtEpochMs: time0,
    lines: lotIds.flatMap((lotId) => placements.map((placementNodeId) => ({
      to: { itemId: item.itemId, lotId, placementNodeId }, amount: stockAmount("1", "piece"),
    }))),
  });
  for (const lotId of lotIds) await inventory.reservations.reserve({
    operationId: "reserve-" + lotId, reservationId: lotId, itemRevisionId: item.revisionId,
    /** The common lot is selected but has no stock during each independent admission. */
    selector: { itemId: item.itemId, lotIds: [lotId, "whole-bridge-common"] },
    requested: parseQuantity(String(rowsPerClaim), "piece"), createdAtEpochMs: time1,
  });
  /** The independent pre-receipt report is an exact positive control for every admitted claim. */
  const before = await inventory.read.reservationFeasibility(time1);
  expect(before.status).toBe(InventoryReservationFeasibilityStatus.Feasible);
  expect(before.groups).toEqual([{
    itemId: item.itemId, axisId: "pieces", reservationIds: lotIds,
    requested: parseQuantity(String(claimCount * rowsPerClaim), "piece"),
    fulfillable: parseQuantity(String(claimCount * rowsPerClaim), "piece"),
    shortage: parseQuantity("0", "piece"),
  }]);
  now = time2;
  await inventory.stock.receive({
    operationId: "whole-bridge-common-receipt", occurredAtEpochMs: time2,
    to: { itemId: item.itemId, lotId: "whole-bridge-common", placementNodeId: "whole-bridge-store-0" },
    /** An ordinary intact package adds capacity; it does not remove any original loose assignment. */
    amount: packageAmount(1, pack.revisionId),
  });
  /** Materialized truth and the publication head must remain unchanged by both rejected admission and reporting. */
  const acceptedWorld = await storage.readWorld();
  const acceptedHead = storage.readSegmentedStockHead();
  await expect(inventory.reservations.reserve({
    operationId: "whole-bridge-extra-admission", reservationId: "whole-bridge-extra", itemRevisionId: item.revisionId,
    selector: { itemId: item.itemId, lotIds: ["whole-bridge-common"] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time2,
  })).rejects.toThrow("Reservation feasibility group has too many claims");
  expect(await storage.readOperation("whole-bridge-extra-admission")).toBeUndefined();
  expect(storage.readSegmentedStockHead()).toEqual(acceptedHead);
  expect(await storage.readWorld()).toEqual(acceptedWorld);
  console.info("intact bridge positive controls", { canonical, claimCount, rowsPerClaim, privateRows: claimCount * rowsPerClaim });
  /** The native report must retain its indexed route; canonical forwarding is the real full-world positive control. */
  const world = vi.spyOn(storage, "readWorld");
  if (!canonical) world.mockRejectedValue(new Error("Intact bridge feasibility requested the complete world."));
  try {
    const after = await inventory.read.reservationFeasibility(time2);
    expect(after.status).toBe(InventoryReservationFeasibilityStatus.Feasible);
    expect(after.groups).toEqual(before.groups);
  } finally {
    const worldReads = world.mock.calls.length;
    world.mockRestore();
    if (canonical) expect(worldReads).toBeGreaterThan(0);
    else expect(worldReads).toBe(0);
    expect(storage.readSegmentedStockHead()).toEqual(acceptedHead);
    expect(await storage.readWorld()).toEqual(acceptedWorld);
  }
  now = time3;
  await inventory.stock.issue({
    operationId: "whole-bridge-private-issue", occurredAtEpochMs: time3,
    from: { itemId: item.itemId, lotId: "whole-bridge-000", placementNodeId: "whole-bridge-store-0" },
    amount: stockAmount("1", "piece"),
  });
  /** Once any claim needs whole stock, a partial loose proof must retain the original assignment bound. */
  const afterIssueWorld = await storage.readWorld();
  const afterIssueHead = storage.readSegmentedStockHead();
  const boundedWorld = vi.spyOn(storage, "readWorld");
  if (!canonical) boundedWorld.mockRejectedValue(new Error("Intact bridge limit check requested the complete world."));
  try {
    await expect(inventory.read.reservationFeasibility(time3)).rejects.toThrow(
      claimCount > 128 ? "Reservation feasibility group has too many claims" : "Reservation feasibility group has too many stock rows",
    );
  } finally {
    const worldReads = boundedWorld.mock.calls.length;
    boundedWorld.mockRestore();
    if (canonical) expect(worldReads).toBeGreaterThan(0);
    else expect(worldReads).toBe(0);
    expect(storage.readSegmentedStockHead()).toEqual(afterIssueHead);
    expect(await storage.readWorld()).toEqual(afterIssueWorld);
  }
}, 30_000);


/** Distinct active lot clauses reuse one bounded ancestry count at the same captured cut. */
it.each([8, 16])("reuses bounded ancestry key counts across %i distinct active lot groups", async (lotCount) => {
  const depth = lotCount * 2;
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ catalog: createTabletCatalog(), storage, clock: { nowEpochMs: () => time1 } });
  /** Every ancestor belongs to the public placement graph and owns a genuinely funded claim. */
  const nodes = Array.from({ length: depth }, (_, index) => "count-ancestry-" + index);
  for (const [index, nodeId] of nodes.entries()) {
    await inventory.placement.define({
      operationId: "define-" + nodeId, occurredAtEpochMs: time0, nodeId, placementNode: { acceptsPlacement: true },
    });
    if (index > 0) await inventory.placement.move({
      operationId: "move-" + nodeId, occurredAtEpochMs: time0, nodeId, into: nodes[index - 1]!,
    });
  }
  const bin = nodes[depth - 1]!;
  const peerBin = "count-other-bin";
  await inventory.placement.define({
    operationId: "define-count-other-bin", occurredAtEpochMs: time0, nodeId: peerBin, placementNode: { acceptsPlacement: true },
  });
  const lots = Array.from({ length: lotCount }, (_, index) => "count-lot-" + String(index).padStart(2, "0"));
  await inventory.stock.receiveMany({
    operationId: "count-funded-stock", occurredAtEpochMs: time0,
    lines: lots.flatMap((lotId) => [
      { to: loosePosition(bin, { lotId }), amount: stockAmount("2", "piece") },
      { to: loosePosition(peerBin, { lotId }), amount: stockAmount("1", "piece") },
    ]),
  });
  const ancestorIds: string[] = [];
  for (const [index, nodeId] of nodes.entries()) {
    const reservationId = "count-ancestor-" + String(index).padStart(2, "0");
    ancestorIds.push(reservationId);
    await inventory.reservations.reserve({
      operationId: "reserve-" + reservationId, reservationId, itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", withinPlacementNodeIds: [nodeId] },
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
    });
  }
  const peerIds: string[] = [];
  for (const lotId of lots) {
    const reservationId = "claim-" + lotId;
    peerIds.push(reservationId);
    await inventory.reservations.reserve({
      operationId: "reserve-" + reservationId, reservationId, itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: [peerBin], lotIds: [lotId] },
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
    });
  }
  /** Canonical feasibility proves all public claims are funded before the indexed work observation. */
  const canonical = createInventoryOnce({ storage: canonicalForwardingStorage(storage), clock: { nowEpochMs: () => time1 } });
  const expected = await canonical.read.reservationFeasibility(time1);
  expect(expected.status).toBe(InventoryReservationFeasibilityStatus.Feasible);
  expect(expected.groups).toEqual([{
    itemId: "item-a", axisId: "pieces", reservationIds: [...peerIds, ...ancestorIds],
    requested: parseQuantity(String(depth + lotCount), "piece"),
    fulfillable: parseQuantity(String(depth + lotCount), "piece"), shortage: parseQuantity("0", "piece"),
  }]);
  const pool = storage.readSegmentedStockPool({
    selector: { itemId: "item-a", placementNodeIds: [bin] }, itemRevisionId: "item-a-v2",
    reservationAtEpochMs: time1, physicalOnly: true,
  });
  const selected = pool.positions.map(({ position, ancestry }) => ({ position: position.key, ancestry }));
  expect(selected).toHaveLength(lotCount);
  expect(selected[0]?.ancestry).toHaveLength(depth);
  for (const position of selected) expect(position.ancestry).toBe(selected[0]?.ancestry);
  const peerPool = storage.readSegmentedStockPool({
    selector: { itemId: "item-a", placementNodeIds: [peerBin] }, itemRevisionId: "item-a-v2",
    reservationAtEpochMs: time1, physicalOnly: true,
  });
  const before = await storage.readWorld();
  const head = storage.readSegmentedStockHead();
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Ancestry count query requested the complete world."));
  /** Observe every real subtree-key Map lookup, including cached count lookups that do not advance an iterator. */
  let subtreeKeyLookups = 0;
  const nativeGet = Map.prototype.get;
  const lookup = vi.spyOn(Map.prototype, "get").mockImplementation(function <Key, Value>(this: Map<Key, Value>, key: Key): Value | undefined {
    if (typeof key === "string" && key.startsWith('["broad","item-a-v2","within",')) subtreeKeyLookups += 1;
    return nativeGet.call(this, key);
  });
  let operations: ReturnType<typeof storage.querySegmentedReservations>["operations"];
  try {
    operations = storage.querySegmentedReservations({ positions: selected, atEpochMs: time1 }).operations;
  } finally { lookup.mockRestore(); }
  try {
    expect(operations.map(({ operationId }) => operationId)).toEqual(ancestorIds.map((id) => "reserve-" + id));
    /** The distinct lot-specific claims remain discoverable at their actual placement after rejection at the selected bin. */
    expect(storage.querySegmentedReservations({
      positions: peerPool.positions.map(({ position, ancestry }) => ({ position: position.key, ancestry })), atEpochMs: time1,
    }).operations.map(({ reservationId }) => reservationId)).toEqual(peerIds);
    expect(await inventory.read.reservationFeasibility(time1)).toEqual(expected);
    expect(world).not.toHaveBeenCalled();
    expect(storage.readSegmentedStockHead()).toEqual(head);
  } finally { world.mockRestore(); }
  expect(await storage.readWorld()).toEqual(before);
  console.info("bounded ancestry key work", { lotCount, depth, subtreeKeyLookups });
  expect(subtreeKeyLookups).toBeGreaterThan(0);
  /** One preparation and one bounded group walk may scale with ancestry and lots, never their product. */
  expect(subtreeKeyLookups).toBeLessThanOrEqual(depth * 4 + lotCount * 2 + 8);
}, 30_000);


/** Shared owner rejections remain reusable when each selected position names a different lot. */
it.each([12, 24])("reuses shared owner filtering across %i changing lot rejections", async (size) => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({
    /** Use the same public item and reservation axis as ordinary clinical calls. */
    catalog: createTabletCatalog(),
    /** All claims and physical rows are published through the native reference adapter. */
    storage,
    /** Keep the complete query at the accepted claim cut. */
    clock: { nowEpochMs: () => time1 },
  });
  /** Distinct lots keep the full intersection identity different in every negative clause. */
  const lotIds = Array.from({ length: size }, (_, index) => `owner-lot-${String(index).padStart(2, "0")}`);
  /** Exact identities measure real candidate work without changing stored records. */
  const peerIds = Array.from({ length: size }, (_, index) => `owner-lot-peer-${String(index).padStart(2, "0")}`);
  await inventory.stock.receiveMany({
    /** Publish all backing before the ordinary reservation admissions. */
    operationId: "owner-lot-stock",
    /** Physical stock precedes the claim cut. */
    occurredAtEpochMs: time0,
    /** Both P partitions and the Q claims have independent sufficient backing. */
    lines: [
      { to: loosePosition("owner-lot-P", { ownerId: "Y", lotId: "Z" }), amount: stockAmount(String(size), "piece") },
      { to: loosePosition("owner-lot-P", { ownerId: "X", lotId: "X-backing" }), amount: stockAmount(String(size), "piece") },
      ...lotIds.flatMap((lotId) => [
        { to: loosePosition("owner-lot-P", { ownerId: "Y", lotId }), amount: stockAmount("1", "piece") },
        { to: loosePosition("owner-lot-Q", { ownerId: "Y", lotId }), amount: stockAmount(String(size + 2), "piece") },
      ]),
    ],
  });
  for (const [index, reservationId] of peerIds.entries()) await inventory.reservations.reserve({
    operationId: "reserve-" + reservationId, reservationId, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["owner-lot-P"],
      ...(index < size / 2 ? { ownerIds: ["Y"], lotIds: ["Z"] } : { ownerIds: ["X"] }) },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  for (let index = 0; index <= size; index += 1) await inventory.reservations.reserve({
    operationId: "reserve-owner-lot-wide-" + index, reservationId: "owner-lot-wide-" + index, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["owner-lot-Q"], ownerIds: ["Y"] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  for (const lotId of lotIds) await inventory.reservations.reserve({
    operationId: "reserve-owner-lot-" + lotId, reservationId: "owner-lot-claim-" + lotId, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["owner-lot-Q"], ownerIds: ["Y"], lotIds: [lotId] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  const selected = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["owner-lot-P"], ownerIds: ["Y"], lotIds });
  const positive = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["owner-lot-P"], lotIds: ["Z", "X-backing"] });
  expect(selected).toHaveLength(size);
  expect(positive).toHaveLength(2);
  /** Capture the complete direct-root path before installing either work observer. */
  const ancestry = await storage.readPlacementSegment().ancestry("owner-lot-P");
  const positions = selected.map(({ key }) => ({ position: key, ancestry }));
  const positivePositions = positive.map(({ key }) => ({ position: key, ancestry }));
  const world = await storage.readWorld();
  const head = storage.readSegmentedStockHead();
  /** Include actual group membership probes so moving the repeated filtering cannot hide its work. */
  const lotKeyPrefix = JSON.stringify(["broad", "item-a-v2", "lot"]).slice(0, -1) + ",";
  const ownerKeyPrefix = JSON.stringify(["broad", "item-a-v2", "owner"]).slice(0, -1) + ",";
  /** Restrict work observations to P; Q has real broad positive edges for every lot. */
  const placementKey = JSON.stringify(["broad", "item-a-v2", "placement", "value", "owner-lot-P"]);
  let candidateVisits = 0;
  let postingGroupProbes = 0;
  let graphGroupProbes = 0;
  let countingAdvances = 0;
  const nativeHas = Set.prototype.has;
  const visits = vi.spyOn(Set.prototype, "has").mockImplementation(function <Value>(this: Set<Value>, value: Value): boolean {
    if (typeof value === "string" && value.startsWith("owner-lot-peer-")) candidateVisits += 1;
    if (typeof value === "string" && (value.startsWith(lotKeyPrefix) || value.startsWith(ownerKeyPrefix)) && nativeHas.call(this, placementKey)) postingGroupProbes += 1;
    return nativeHas.call(this, value);
  });
  try {
    const counted = observeReservationPostingCounts({ query: () => storage.querySegmentedReservations({ positions, atEpochMs: time1 }) });
    expect(counted.result.operations).toEqual([]);
    countingAdvances = counted.advances;
  } finally { visits.mockRestore(); }
  /** The same mixed rejection must stay bounded in the existing competition-graph owner. */
  const graphVisits = vi.spyOn(Set.prototype, "has").mockImplementation(function <Value>(this: Set<Value>, value: Value): boolean {
    if (typeof value === "string" && (value.startsWith(lotKeyPrefix) || value.startsWith(ownerKeyPrefix)) && nativeHas.call(this, placementKey)) graphGroupProbes += 1;
    return nativeHas.call(this, value);
  });
  try {
    const unrelated = inventoryReservationCompetitionBookForPositions({
      catalog: createTabletCatalog(), projection: world.projection, book: world.reservations,
      positions: selected.map(({ key }) => key), atEpochMs: time1,
    });
    expect(inventoryReservationsAt(unrelated, time1)).toEqual([]);
  } finally { graphVisits.mockRestore(); }
  /** Later other-owner and Z-lot queries must retain the complete P claims within the same calculation. */
  expect(storage.querySegmentedReservations({ positions: [...positions, ...positivePositions], atEpochMs: time1 })
    .operations.map(({ operationId }) => operationId)).toEqual(peerIds.map((id) => "reserve-" + id));
  const connected = inventoryReservationCompetitionBookForPositions({
    catalog: createTabletCatalog(), projection: world.projection, book: world.reservations,
    positions: [...selected, ...positive].map(({ key }) => key), atEpochMs: time1,
  });
  expect(inventoryReservationsAt(connected, time1).map(({ reservationId }) => reservationId)).toEqual(peerIds);
  expect(storage.readSegmentedStockHead()).toEqual(head);
  console.info("shared owner changing lot work", JSON.stringify({ size, candidateVisits, postingGroupProbes, graphGroupProbes, countingAdvances }));
  expect(candidateVisits).toBeGreaterThan(0);
  expect(candidateVisits).toBeLessThanOrEqual(size * 2);
  expect(postingGroupProbes).toBeLessThanOrEqual(size * 24);
  expect(graphGroupProbes).toBeLessThanOrEqual(size * 24);
}, 30_000);
