import { InventoryQuantityRepresentationError } from "../src/quantity-storage.js";
import { describe, expect, it, vi } from "vitest";
import {
  InventoryAllocationMethod,
  resolveInventoryAmount,
  InventoryMeasurementAxisRole,
  InventoryMeasurementRequirement,
  InventoryReservationFeasibilityStatus,
  InventoryTrackingRequirement,
  createInventoryOnce,
  defineInventoryCatalog,
  packageAmount,
  parseQuantity,
  stockAmount,
  subtractQuantity,
  unitCode,
  type InventoryMetadataValue,
} from "../src/index.js";
import {
  defineInventoryEvent,
  commitInventoryEvent,
  inventoryEventIntentFingerprint,
  InventoryEventKind,
  InventoryTransferLifecycleAction,
  type InventoryEventDraft,
  InventoryCountOperationKind,
  InventoryCountStatus,
  InventoryDeficitPolicy,
  allocateInventoryReservation,
  createInventoryReservation,
  defineScalarInventoryItem,
  inventoryIntentFingerprint,
  inventoryStockPositionIdentity,
  normalizeInventoryStockPositionKey,
  projectInventoryEvents,
  refineInventoryReservation,
  markInventoryReservationConsumed,
  assertInventoryEpochMilliseconds,
} from "../src/kernel.js";
import type { InventoryIntentFingerprintValue } from "../src/canonical.js";
import type { InventoryCatalogKeyedReader } from "../src/keyed-catalog-contract.js";
import { applyInventoryRecordedDeficitBurden } from "../src/deficits.js";
import {
  applyInventoryCountBookDelta,
  applyInventoryReservationBookDelta,
  createInventoryReservationBookDelta,
  inventoryCountBookDigest,
  inventoryProjectionDigest,
  inventoryReservationBookDigest,
  inventoryWorldContentRoots,
} from "../src/integrity.js";
import {
  InventoryDurableOperationState,
  InventoryStorageWriteStage,
  createInMemoryInventoryDurableStorage,
  type InventoryDurableStorage,
} from "../src/storage-api.js";
import {
  canonicalForwardingStorage,
  createTabletCatalog,
  createTestInventory,
  clockAt,
  loosePosition,
  time0,
  time1,
  time2,
  time3,
} from "./test-fixtures.js";

/** Choose the current publication route for the shared retained-deficit fixture. */
interface CreatePolicyDeficitReplayFixtureInput {
  /** Exercise canonical forwarding when true, or native segmented storage otherwise. */
  readonly canonical: boolean;
}

/** Seed one exact three-piece witness for the shared five-piece deficit request. */
async function createPolicyDeficitReplayFixture({ canonical }: CreatePolicyDeficitReplayFixtureInput) {
  /** The reference adapter retains genuine producer-authored deficit evidence. */
  const storage = createInMemoryInventoryDurableStorage();
  /** Record policy admits the actual two-piece shortage on either storage route. */
  const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage,
    undefined, undefined, InventoryDeficitPolicy.Record);
  /** Reuse the positive source as the exact settlement identity. */
  const source = loosePosition("policy-store");
  await inventory.stock.receive({
    /** Seed a real positive witness before admitting debt. */
    operationId: "policy-replay-deficit-seed",
    /** Stock arrives before the shortage-producing issue. */
    occurredAtEpochMs: time0,
    /** Witness and deficit share this exact source. */
    to: source,
    /** Three witnessed pieces leave a two-piece shortfall. */
    amount: stockAmount("3", "piece"),
  });
  /** The full original request is replayed without editing durable evidence. */
  const command = {
    /** Stable operation identity names the committed shortage. */
    operationId: "policy-replay-deficit",
    /** Original physical occurrence remains fixed. */
    occurredAtEpochMs: time1,
    /** Match the one real source pool. */
    selector: {
      /** Read this exact item. */
      itemId: "item-a",
      /** Scope witnesses to the settlement placement. */
      placementNodeIds: ["policy-store"],
    },
    /** Five requested pieces exceed the genuine three-piece witness. */
    amount: stockAmount("5", "piece"),
    /** Stable FIFO semantics participate in retry intent. */
    method: InventoryAllocationMethod.Fifo,
    /** Attribute the genuine shortage to the exact witnessed source. */
    deficitPosition: source,
  };
  return {
    /** Reference adapter retains the real publication and replay evidence. */
    storage,
    /** Public stock API authors both the original request and its retries. */
    inventory,
    /** Exact witnessed source also owns the recorded two-piece shortage. */
    source,
    /** The unchanged five-piece request participates in stable retry intent. */
    command,
  };
}

describe("quantity storage bounds", () => {
  it("rejects oversized significant digit text while preserving leading zeros", () => {
    expect(parseQuantity("0000000000000000000000001", "piece")).toMatchObject({
      amountMinor: 1,
      decimals: 0,
    });
    expect(() => parseQuantity(`1${"0".repeat(10_000)}`, "piece")).toThrow(
      "Quantity text exceeds the safe integer storage range."
    );
  });

  it("narrows an exact public subtraction and rejects a nonzero digit that cannot fit", () => {
    const largest = parseQuantity("9007199254740991", "kg");
    expect(subtractQuantity(largest, parseQuantity("1.0", "kg"))).toEqual(parseQuantity("9007199254740990", "kg"));
    expect(() => subtractQuantity(largest, parseQuantity("0.1", "kg"))).toThrow("safe integer storage range");
    expect(() => subtractQuantity(largest, parseQuantity("0.1", "kg"))).toThrow(InventoryQuantityRepresentationError);
  });
});

describe("collision-free retry identity", () => {
  it("stores and replays exact signed epoch instants without text conversion or secondary clocks", async () => {
    for (const instant of [Number.MIN_SAFE_INTEGER, -11, -2, -1, 0, 2, 10, Number.MAX_SAFE_INTEGER]) {
      const storage = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(storage, createTabletCatalog(), clockAt(instant));
      const command = { operationId: "epoch-receive", occurredAtEpochMs: instant, to: loosePosition("store"), amount: stockAmount("1", "piece") };
      const first = await inventory.stock.receive(command);
      expect(first.event.occurredAtEpochMs).toBe(instant);
      expect(first.event.recordedAtEpochMs).toBe(instant);
      expect(Object.hasOwn(first.event, "occurredAt")).toBe(false);
      expect(Object.hasOwn(first.event, "recordedAt")).toBe(false);
      const replay = await inventory.stock.receive(command);
      expect(replay.replayed).toBe(true);
      expect(replay.event.recordedAtEpochMs).toBe(instant);
      expect((await storage.readWorld()).revision).toBe(1);
    }
  });

  it("rejects invalid epoch values before any durable stock operation is admitted", async () => {
    for (const instant of ["2026-08-24T00:00:00.000Z", undefined, null, NaN, Infinity, 0.25, Number.MAX_SAFE_INTEGER + 1]) {
      const storage = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(storage, createTabletCatalog(), clockAt(0));
      const command = { operationId: "invalid-epoch", occurredAtEpochMs: instant, to: loosePosition("store"), amount: stockAmount("1", "piece") };
      // Deliberately untyped input models a storage/import boundary without adding a compatibility union to the API.
      await expect(Reflect.apply(inventory.stock.receive, inventory.stock, [command])).rejects.toThrow("safe-integer epoch milliseconds");
      expect((await storage.readWorld()).revision).toBe(0);
    }
  });

  it("canonicalizes an empty qualified-dimension set to the same position identity as omission", () => {
    const base = {
      itemId: "item-a",
      itemRevisionId: "item-a-v2",
      placementNodeId: "store",
    };
    const withEmptyDimensions = { ...base, qualifiedDimensions: [] };
    expect(normalizeInventoryStockPositionKey(withEmptyDimensions)).toEqual(base);
    expect(inventoryStockPositionIdentity(withEmptyDimensions)).toBe(
      inventoryStockPositionIdentity(base)
    );
  });

  it("copies a dimensionless caller-owned key so later mutation cannot rewrite retained position identity", () => {
    const callerKey = {
      itemId: "item-a",
      itemRevisionId: "item-a-v2",
      placementNodeId: "store",
    };
    const normalized = normalizeInventoryStockPositionKey(callerKey);
    const retainedIdentity = inventoryStockPositionIdentity(normalized);

    callerKey.placementNodeId = "other-store";

    expect(normalized.placementNodeId).toBe("store");
    expect(inventoryStockPositionIdentity(normalized)).toBe(retainedIdentity);
  });

  it("copies qualified-dimension elements so caller mutation cannot rewrite retained position identity", () => {
    const callerDimension = { dimensionId: "grade", valueId: "red" };
    const normalized = normalizeInventoryStockPositionKey({
      itemId: "item-a",
      itemRevisionId: "item-a-v2",
      placementNodeId: "store",
      qualifiedDimensions: [callerDimension],
    });
    const retainedIdentity = inventoryStockPositionIdentity(normalized);

    callerDimension.valueId = "blue";

    expect(normalized.qualifiedDimensions).toEqual([
      { dimensionId: "grade", valueId: "red" },
    ]);
    expect(inventoryStockPositionIdentity(normalized)).toBe(retainedIdentity);
  });

  it("treats an empty recorded-deficit location selection as all locations", async () => {
    const inventory = createTestInventory(
      undefined,
      undefined,
      undefined,
      InventoryDeficitPolicy.Record
    );
    await inventory.stock.issue({
      operationId: "all-location-deficit-a",
      occurredAtEpochMs: time0,
      from: loosePosition("store-a"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.stock.issue({
      operationId: "all-location-deficit-b",
      occurredAtEpochMs: time1,
      from: loosePosition("store-b"),
      amount: stockAmount("2", "piece"),
    });
    await inventory.stock.issue({
      operationId: "all-location-deficit-c",
      occurredAtEpochMs: time2,
      from: loosePosition("store-c"),
      amount: stockAmount("3", "piece"),
    });
    const positionA = {
      ...loosePosition("store-a", { lotId: "ALL-LOCATION-A" }),
      itemRevisionId: "item-a-v2",
    };
    const positionB = {
      ...loosePosition("store-b", { lotId: "ALL-LOCATION-B" }),
      itemRevisionId: "item-a-v2",
    };
    const world = await inventory.read.world();
    const allLocations = applyInventoryRecordedDeficitBurden({
      projection: world.projection,
      itemRevisionId: "item-a-v2",
      axisId: "pieces",
      unit: unitCode("piece"),
      placementNodeIds: [],
      lines: [
        { position: positionA, capacity: parseQuantity("3", "piece") },
        { position: positionB, capacity: parseQuantity("4", "piece") },
      ],
    });
    expect(allLocations.recordedDeficit).toEqual({ amountMinor: 6n, decimals: 0, unit: "piece" });
    expect(allLocations.uncoveredDeficit).toEqual({ amountMinor: 3n, decimals: 0, unit: "piece" });
    expect(
      allLocations.capacityByPositionIdentity.get(
        inventoryStockPositionIdentity(positionA)
      )
    ).toEqual({ amountMinor: 2n, decimals: 0, unit: "piece" });
    expect(
      allLocations.capacityByPositionIdentity.get(
        inventoryStockPositionIdentity(positionB)
      )
    ).toEqual({ amountMinor: 2n, decimals: 0, unit: "piece" });

    const storeAOnly = applyInventoryRecordedDeficitBurden({
      projection: world.projection,
      itemRevisionId: "item-a-v2",
      axisId: "pieces",
      unit: unitCode("piece"),
      placementNodeIds: ["store-a"],
      lines: [{ position: positionA, capacity: parseQuantity("3", "piece") }],
    });
    expect(storeAOnly.recordedDeficit).toEqual({ amountMinor: 1n, decimals: 0, unit: "piece" });
    expect(storeAOnly.uncoveredDeficit).toEqual({ amountMinor: 0n, decimals: 0, unit: "piece" });
    expect(() =>
      applyInventoryRecordedDeficitBurden({
        projection: world.projection,
        itemRevisionId: "item-a-v2",
        axisId: "pieces",
        unit: unitCode("piece"),
        placementNodeIds: ["store-a"],
        lines: [{ position: positionB, capacity: parseQuantity("4", "piece") }],
      })
    ).toThrow("unselected direct placement");
  });

  it("floors recorded-deficit capacity to exact BigInt allocation increments", async () => {
    const inventory = createTestInventory(
      undefined,
      undefined,
      undefined,
      InventoryDeficitPolicy.Record
    );
    await inventory.stock.issue({
      operationId: "bigint-deficit-floor",
      occurredAtEpochMs: time0,
      from: loosePosition("store"),
      amount: stockAmount("1", "piece"),
    });
    const position = {
      ...loosePosition("store", { lotId: "BIGINT-FLOOR" }),
      itemRevisionId: "item-a-v2",
    };
    const adjusted = applyInventoryRecordedDeficitBurden({
      projection: (await inventory.read.world()).projection,
      itemRevisionId: "item-a-v2",
      axisId: "pieces",
      unit: unitCode("piece"),
      placementNodeIds: ["store"],
      lines: [
        {
          position,
          capacity: parseQuantity("6", "piece"),
          allocationIncrement: parseQuantity("2", "piece"),
        },
      ],
    });
    expect(
      adjusted.capacityByPositionIdentity.get(
        inventoryStockPositionIdentity(position)
      )
    ).toEqual({ amountMinor: 4n, decimals: 0, unit: "piece" });
    expect(adjusted.uncoveredDeficit).toEqual({ amountMinor: 0n, decimals: 0, unit: "piece" });
  });
  it("rejects storage mutation re-entry from an async failpoint instead of deadlocking", async () => {
    let storage: InventoryDurableStorage | undefined;
    let attemptedReentry = false;
    storage = createInMemoryInventoryDurableStorage({
      failpoint: async ({ stage, timing }) => {
        if (
          attemptedReentry ||
          stage !== InventoryStorageWriteStage.Begin ||
          timing !== "before"
        ) {
          return;
        }
        attemptedReentry = true;
        await Promise.resolve();
        if (storage === undefined) throw new Error("Missing failpoint storage.");
        await storage.abort("nested-failpoint-mutation");
      },
    });
    const inventory = createTestInventory(storage);
    await expect(
      inventory.stock.receive({
        operationId: "failpoint-reentry",
        occurredAtEpochMs: time0,
        to: loosePosition("store"),
        amount: stockAmount("1", "piece"),
      })
    ).rejects.toThrow(
      "Inventory storage failpoint callbacks must not invoke storage mutations."
    );
    expect(attemptedReentry).toBe(true);
    expect((await storage.readWorld()).revision).toBe(0);
  });

  it("keeps delimiter, empty, and null field boundaries distinct", () => {
    expect(inventoryIntentFingerprint(["actor|", "source"]))
      .not.toBe(inventoryIntentFingerprint(["actor", "|source"]));
    expect(inventoryIntentFingerprint(["axis:", "unit"]))
      .not.toBe(inventoryIntentFingerprint(["axis", ":unit"]));
    expect(inventoryIntentFingerprint(["reason", ""]))
      .not.toBe(inventoryIntentFingerprint(["reason", null]));
    // Deliberately escape the static contract so the public runtime guard is exercised.
    expect(() =>
      inventoryIntentFingerprint(
        ["reason", undefined] as unknown as readonly InventoryIntentFingerprintValue[]
      )
    ).toThrow("must not be undefined");
    // Nested undefined must fail at the same runtime boundary rather than canonicalizing away.
    expect(() =>
      inventoryIntentFingerprint(
        [["nested", undefined]] as unknown as readonly InventoryIntentFingerprintValue[]
      )
    ).toThrow("must not be undefined");
    for (const invalid of [{ nested: "object" }, 1n, () => "function"]) {
      expect(() =>
        inventoryIntentFingerprint(
          [invalid] as unknown as readonly InventoryIntentFingerprintValue[]
        )
      ).toThrow("only null, booleans, finite numbers, strings, and arrays");
    }
  });

  it("admits all exact epoch milliseconds and rejects every nonnumeric or inexact instant", () => {
    for (const epochMs of [Number.MIN_SAFE_INTEGER, -1, 0, 1, time0, Number.MAX_SAFE_INTEGER]) {
      expect(() => assertInventoryEpochMilliseconds(epochMs, "instant")).not.toThrow();
    }
    for (const invalid of ["2026-08-24T00:00:00.000Z", "+275760-09-13T00:00:00.000Z", null, undefined, NaN, Infinity, -Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      // Deliberate untyped adapter input exercises the public runtime numeric boundary.
      expect(() => Reflect.apply(assertInventoryEpochMilliseconds, undefined, [invalid, "instant"]))
        .toThrow("must be safe-integer epoch milliseconds");
    }
  });

  it("rejects delimiter-shifted header identities before another world revision is planned", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "delimiter-retry",
      occurredAtEpochMs: time0,
      actorId: "actor|",
      sourcePartyId: "source",
      destinationPartyId: "destination",
      sourceReference: "fixed-source",
      reason: "fixed-reason",
      to: loosePosition("store"),
      amount: stockAmount("1", "piece"),
    });

    await expect(inventory.stock.receive({
      operationId: "delimiter-retry",
      occurredAtEpochMs: time0,
      actorId: "actor",
      sourcePartyId: "|source",
      destinationPartyId: "destination",
      sourceReference: "fixed-source",
      reason: "fixed-reason",
      to: loosePosition("store"),
      amount: stockAmount("1", "piece"),
    })).rejects.toThrow("changed intent");
    expect((await storage.readWorld()).revision).toBe(1);
  });

  it("rejects delimiter-shifted reservation source and actor identities", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "retry-reservation-stock",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "claim|one",
      operationId: "delimiter-reservation",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
      sourceReference: "source|",
      actorId: "actor",
    });
    await expect(inventory.reservations.reserve({
      reservationId: "claim|one",
      operationId: "delimiter-reservation",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
      sourceReference: "source",
      actorId: "|actor",
    })).rejects.toThrow("changed intent");
    expect((await storage.readWorld()).revision).toBe(2);
  });
});

describe("durable planner output guards", () => {
  it("rejects a lifecycle planner that changes the frozen expired-stock rule", async () => {
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(undefined, catalog);
    await inventory.stock.receive({
      operationId: "receive-for-planner-guard",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "planner-guard-claim",
      operationId: "create-planner-guard-claim",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    const world = await inventory.read.world();
    const refined = refineInventoryReservation({
      catalog,
      projection: world.projection,
      book: world.reservations,
      operationId: "malicious-refine-output",
      reservationId: "planner-guard-claim",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      occurredAtEpochMs: time2,
    });
    /** Fake planner row that changes a creation-time rule during a later lifecycle action. */
    const changedReservation = {
      ...refined.reservation,
      allowExpiredStock: true,
    };
    /** Fake planner book retaining the real operation evidence but swapping its current row. */
    const changedBook = {
      reservations: {
        ...refined.book.reservations,
        [changedReservation.reservationId]: changedReservation,
      },
      operations: refined.book.operations,
    };
    expect(() => createInventoryReservationBookDelta(
      world.reservations,
      changedBook,
      "malicious-refine-output",
      "planner-guard-claim",
    )).toThrow("changed frozen creation facts");
  });

  it("rejects a direct refine delta that widens the frozen selector", async () => {
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(undefined, catalog);
    await inventory.stock.receive({
      operationId: "receive-for-selector-guard",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "selector-guard-claim",
      operationId: "create-selector-guard-claim",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    const world = await inventory.read.world();
    const refined = refineInventoryReservation({
      catalog,
      projection: world.projection,
      book: world.reservations,
      operationId: "widened-refine-output",
      reservationId: "selector-guard-claim",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      occurredAtEpochMs: time2,
    });
    const widenedReservation = {
      ...refined.reservation,
      selector: { itemId: "item-a" },
    };
    const widenedBook = {
      reservations: {
        ...refined.book.reservations,
        [widenedReservation.reservationId]: widenedReservation,
      },
      operations: refined.book.operations,
    };
    expect(() => createInventoryReservationBookDelta(
      world.reservations,
      widenedBook,
      "widened-refine-output",
      "selector-guard-claim",
    )).toThrow("may only narrow its selector");
  });

  it("requires consumption evidence exactly on consumed reservation deltas", async () => {
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(undefined, catalog);
    await inventory.stock.receive({
      operationId: "receive-for-consumption-evidence-guard",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    const base = await inventory.read.world();
    const reservationId = "consumption-evidence-claim";
    const created = createInventoryReservation({
      catalog,
      projection: base.projection,
      book: base.reservations,
      reservation: {
        reservationId,
        operationId: "consumption-evidence-create",
        itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a", placementNodeIds: ["store"] },
        requested: parseQuantity("1", "piece"),
        createdAtEpochMs: time1,
      },
      nowEpochMs: time1,
    });
    const createDelta = createInventoryReservationBookDelta(
      base.reservations,
      created.book,
      "consumption-evidence-create",
      reservationId
    );
    if (createDelta === undefined) throw new Error("Expected reservation create delta.");
    expect(() =>
      applyInventoryReservationBookDelta(base.reservations, {
        ...createDelta,
        reservation: {
          ...createDelta.reservation,
          consumptionEventId: "forged-create-event",
        },
      })
    ).toThrow("Only reservation consumption may attach a consumption event");

    const refined = refineInventoryReservation({
      catalog,
      projection: base.projection,
      book: created.book,
      operationId: "consumption-evidence-refine",
      reservationId,
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      occurredAtEpochMs: time2,
    });
    const refineDelta = createInventoryReservationBookDelta(
      created.book,
      refined.book,
      "consumption-evidence-refine",
      reservationId
    );
    if (refineDelta === undefined) throw new Error("Expected reservation refine delta.");
    expect(() =>
      applyInventoryReservationBookDelta(created.book, {
        ...refineDelta,
        reservation: {
          ...refineDelta.reservation,
          consumptionEventId: "forged-refine-event",
        },
      })
    ).toThrow("Only reservation consumption may attach a consumption event");

    const position = Object.values(base.projection.positions)[0];
    if (position === undefined) throw new Error("Expected stock position.");
    const allocated = allocateInventoryReservation({
      catalog,
      projection: base.projection,
      book: refined.book,
      operationId: "consumption-evidence-allocate",
      reservationId,
      allocations: [
        { position: position.key, quantity: parseQuantity("1", "piece") },
      ],
      occurredAtEpochMs: time2,
    });
    const allocateDelta = createInventoryReservationBookDelta(
      refined.book,
      allocated.book,
      "consumption-evidence-allocate",
      reservationId
    );
    if (allocateDelta === undefined) throw new Error("Expected reservation allocation delta.");
    expect(() =>
      applyInventoryReservationBookDelta(refined.book, {
        ...allocateDelta,
        reservation: {
          ...allocateDelta.reservation,
          consumptionEventId: "forged-allocate-event",
        },
      })
    ).toThrow("Only reservation consumption may attach a consumption event");

    const consumed = markInventoryReservationConsumed({
      book: allocated.book,
      operationId: "consumption-evidence-consume",
      reservationId,
      consumptionEventId: "real-consumption-event",
      occurredAtEpochMs: time3,
    });
    const consumeDelta = createInventoryReservationBookDelta(
      allocated.book,
      consumed.book,
      "consumption-evidence-consume",
      reservationId
    );
    if (consumeDelta === undefined) throw new Error("Expected reservation consume delta.");
    const forgedActiveBook = {
      ...allocated.book,
      reservations: {
        ...allocated.book.reservations,
        [reservationId]: {
          ...allocateDelta.reservation,
          consumptionEventId: "forged-pre-consume-event",
        },
      },
    };
    expect(() =>
      createInventoryReservationBookDelta(
        forgedActiveBook,
        consumed.book,
        "consumption-evidence-consume",
        reservationId
      )
    ).toThrow("Non-consumed reservation state cannot retain a consumption event");
    const {
      consumptionEventId: _consumptionEventId,
      ...missingConsumptionEvidence
    } = consumeDelta.reservation;
    expect(() =>
      applyInventoryReservationBookDelta(allocated.book, {
        ...consumeDelta,
        reservation: missingConsumptionEvidence,
      })
    ).toThrow("Consumed reservation must attach a consumption event");
  });
});

describe("package and serial reservation granularity", () => {
  it("does not call one loose piece feasible when only one intact box-20 exists", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "receive-intact-box",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: packageAmount(1, "item-a-box-20-v1"),
    });
    await expect(inventory.reservations.reserve({
      reservationId: "claim-one-from-box",
      operationId: "reserve-one-from-box",
      itemRevisionId: "item-a-v1",
      selector: { itemId: "item-a" },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    })).rejects.toThrow("cannot all be fulfilled");
    expect((await inventory.read.reservationFeasibility()).status).toBe(
      InventoryReservationFeasibilityStatus.Feasible,
    );
  });

  it("accepts and consumes one whole package allocation but rejects a partial package binding", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "receive-whole-box",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: packageAmount(1, "item-a-box-20-v1"),
    });
    await inventory.stock.receive({
      operationId: "receive-one-loose-beside-box",
      occurredAtEpochMs: time0,
      to: loosePosition("loose-store"),
      itemRevisionId: "item-a-v1",
      amount: stockAmount("1", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "claim-whole-box",
      operationId: "reserve-whole-box",
      itemRevisionId: "item-a-v1",
      selector: { itemId: "item-a" },
      requested: parseQuantity("20", "piece"),
      createdAtEpochMs: time1,
    });
    const position = (await inventory.read.positions({
      itemId: "item-a",
      packagingRevisionIds: ["item-a-box-20-v1"],
    }))[0];
    const loose = (await inventory.read.positions({
      itemId: "item-a",
      placementNodeIds: ["loose-store"],
    }))[0];
    if (position === undefined || loose === undefined) {
      throw new Error("Expected intact and loose package-allocation stock.");
    }
    await expect(inventory.reservations.allocate({
      operationId: "allocate-part-box",
      reservationId: "claim-whole-box",
      occurredAtEpochMs: time1,
      allocations: [
        { position: position.key, quantity: parseQuantity("19", "piece") },
        { position: loose.key, quantity: parseQuantity("1", "piece") },
      ],
    })).rejects.toThrow("whole number of exact packages");
    await inventory.reservations.allocate({
      operationId: "allocate-whole-box",
      reservationId: "claim-whole-box",
      occurredAtEpochMs: time1,
      allocations: [{ position: position.key, quantity: parseQuantity("20", "piece") }],
    });
    await inventory.reservations.consume({
      operationId: "consume-whole-box",
      reservationId: "claim-whole-box",
      occurredAtEpochMs: time2,
      fulfillment: [{
        from: position.key,
        amount: packageAmount(1, "item-a-box-20-v1"),
      }],
    });
    expect(await inventory.read.positions({
      itemId: "item-a",
      packagingRevisionIds: ["item-a-box-20-v1"],
    })).toEqual([]);
  });

  it("rejects a competing package claim and retains the exact hold after unpacking", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "receive-competing-box",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: packageAmount(1, "item-a-box-20-v1"),
    });
    await inventory.reservations.reserve({
      reservationId: "first-box-claim",
      operationId: "reserve-first-box",
      itemRevisionId: "item-a-v1",
      selector: { itemId: "item-a" },
      requested: parseQuantity("20", "piece"),
      createdAtEpochMs: time1,
    });
    await expect(inventory.reservations.reserve({
      reservationId: "second-box-claim",
      operationId: "reserve-second-box",
      itemRevisionId: "item-a-v1",
      selector: { itemId: "item-a" },
      requested: parseQuantity("20", "piece"),
      createdAtEpochMs: time1,
    })).rejects.toThrow("cannot all be fulfilled");
    const position = (await inventory.read.positions({
      itemId: "item-a",
      packagingRevisionIds: ["item-a-box-20-v1"],
    }))[0];
    if (position === undefined) throw new Error("Expected competing package stock.");
    await inventory.reservations.allocate({
      operationId: "allocate-first-box",
      reservationId: "first-box-claim",
      occurredAtEpochMs: time2,
      allocations: [{ position: position.key, quantity: parseQuantity("20", "piece") }],
    });
    const hold = (await inventory.read.reservation("first-box-claim"))?.allocations;
    expect(hold).toEqual([{ position: position.key, quantity: parseQuantity("20", "piece") }]);
    await inventory.stock.unpack({
      operationId: "unpack-allocated-box",
      occurredAtEpochMs: time2,
      from: position.key,
      packageCount: 1,
    });
    const unpacked = (await inventory.read.positions({ itemId: "item-a" }))
      .find(({ key }) => key.packagingRevisionId === undefined);
    const { packagingRevisionId: _packaging, ...looseKey } = position.key;
    expect(unpacked?.key).toEqual(looseKey);
    expect(unpacked?.measurements.primary.quantity).toEqual(parseQuantity("20", "piece"));
    expect((await inventory.read.reservationFeasibility(time2)).groups[0]).toMatchObject({
      reservationIds: ["first-box-claim"], shortage: parseQuantity("20", "piece"),
    });
    expect((await inventory.read.reservation("first-box-claim"))?.allocations).toEqual(hold);
  });

  it("defines one serial identity as exactly one primary resource", async () => {
    const inventory = createTestInventory();
    await expect(inventory.stock.receive({
      operationId: "receive-bad-serial",
      occurredAtEpochMs: time0,
      to: loosePosition("store", { serialId: "serial-one" }),
      amount: stockAmount("2", "piece"),
    })).rejects.toThrow("exactly one primary resource");
    await inventory.stock.receive({
      operationId: "receive-one-serial",
      occurredAtEpochMs: time0,
      to: loosePosition("store", { serialId: "serial-one" }),
      amount: stockAmount("1", "piece"),
    });
    await expect(inventory.reservations.reserve({
      reservationId: "half-serial",
      operationId: "reserve-half-serial",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", serialIds: ["serial-one"] },
      requested: parseQuantity("0.5", "piece"),
      createdAtEpochMs: time1,
    })).rejects.toThrow("cannot all be fulfilled");
    await inventory.reservations.reserve({
      reservationId: "whole-serial",
      operationId: "reserve-whole-serial",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", serialIds: ["serial-one"] },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    const serialPosition = (await inventory.read.positions({
      itemId: "item-a",
      serialIds: ["serial-one"],
    }))[0];
    if (serialPosition === undefined) throw new Error("Expected whole serial stock.");
    await inventory.reservations.allocate({
      operationId: "allocate-whole-serial",
      reservationId: "whole-serial",
      occurredAtEpochMs: time1,
      allocations: [{ position: serialPosition.key, quantity: parseQuantity("1", "piece") }],
    });
    await inventory.reservations.consume({
      operationId: "consume-whole-serial",
      reservationId: "whole-serial",
      occurredAtEpochMs: time2,
      fulfillment: [{ from: serialPosition.key, amount: stockAmount("1", "piece") }],
    });
    expect(await inventory.read.positions({ itemId: "item-a" })).toEqual([]);
  });

  it("handles an exact row containing well over twenty intact packages without expanding slots", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "receive-many-boxes",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: packageAmount(50_000, "item-a-box-20-v1"),
    });
    await inventory.reservations.reserve({
      reservationId: "many-box-scope",
      operationId: "reserve-many-box-scope",
      itemRevisionId: "item-a-v1",
      selector: {
        itemId: "item-a",
        itemRevisionIds: ["item-a-v1"],
        placementNodeIds: ["store"],
        packagingRevisionIds: ["item-a-box-20-v1"],
      },
      requested: parseQuantity("1000", "piece"),
      createdAtEpochMs: time1,
    });
    const availability = await inventory.read.availability({
      itemId: "item-a",
      itemRevisionIds: ["item-a-v1"],
      placementNodeIds: ["store"],
      packagingRevisionIds: ["item-a-box-20-v1"],
    });
    expect(availability.reservationFeasibility.status).toBe(
      InventoryReservationFeasibilityStatus.Feasible,
    );
    expect(availability.reservationFeasibility.groups[0]?.fulfillable.amountMinor)
      .toBe(1000);
  });

  it("solves competing broad package claims well above twenty pieces exactly", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receiveMany({
      operationId: "receive-competing-many-boxes",
      occurredAtEpochMs: time0,
      lines: [
        {
          to: loosePosition("store-a"),
          amount: packageAmount(40, "item-a-box-20-v1"),
        },
        {
          to: loosePosition("store-b"),
          amount: packageAmount(35, "item-a-box-20-v1"),
        },
      ],
    });
    await inventory.reservations.reserve({
      reservationId: "store-a-package-claim",
      operationId: "reserve-store-a-packages",
      itemRevisionId: "item-a-v1",
      selector: { itemId: "item-a", placementNodeIds: ["store-a"] },
      requested: parseQuantity("600", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.reserve({
      reservationId: "broad-package-claim",
      operationId: "reserve-broad-packages",
      itemRevisionId: "item-a-v1",
      selector: { itemId: "item-a" },
      requested: parseQuantity("900", "piece"),
      createdAtEpochMs: time1,
    });
    const feasible = await inventory.read.reservationFeasibility();
    expect(feasible.status).toBe(InventoryReservationFeasibilityStatus.Feasible);
    expect(feasible.groups[0]).toMatchObject({
      reservationIds: ["broad-package-claim", "store-a-package-claim"],
      requested: { amountMinor: 1500, unit: "piece" },
      fulfillable: { amountMinor: 1500, unit: "piece" },
      shortage: { amountMinor: 0, unit: "piece" },
    });
    await expect(inventory.reservations.reserve({
      reservationId: "one-package-too-many",
      operationId: "reserve-one-package-too-many",
      itemRevisionId: "item-a-v1",
      selector: { itemId: "item-a" },
      requested: parseQuantity("20", "piece"),
      createdAtEpochMs: time1,
    })).rejects.toThrow("cannot all be fulfilled");
  });
});

describe("historical reservation authority and one-revision counts", () => {
  it("rejects a physical event dated after its durable record time", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({
      catalog: createTabletCatalog(),
      storage,
      clock: clockAt(time1),
    });
    await expect(inventory.stock.receive({
      operationId: "future-physical-receipt",
      occurredAtEpochMs: time2,
      to: loosePosition("store"),
      amount: stockAmount("1", "piece"),
    })).rejects.toThrow("after its durable recordedAtEpochMs time");
    expect(await storage.readOperation("future-physical-receipt")).toBeUndefined();
  });

  it("rejects a reservation created after its durable record time", async () => {
    const inventory = createInventoryOnce({
      catalog: createTabletCatalog(),
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time1),
    });
    await expect(inventory.reservations.reserve({
      reservationId: "future-created-claim",
      operationId: "future-created-reserve",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time2,
    })).rejects.toThrow("after its durable record time");
  });

  it("rejects out-of-order lifecycle facts and uses creation/terminal intervals", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "historical-stock",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "historical-claim",
      operationId: "historical-reserve",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    await expect(inventory.reservations.refine({
      operationId: "refine-before-create",
      reservationId: "historical-claim",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      occurredAtEpochMs: time0,
    })).rejects.toThrow("before creation");
    await inventory.reservations.release({
      operationId: "historical-release",
      reservationId: "historical-claim",
      occurredAtEpochMs: time2,
    });
    expect((await inventory.read.reservationFeasibility(time0)).groups).toEqual([]);
    expect((await inventory.read.reservationFeasibility(time1)).groups[0]?.reservationIds)
      .toEqual(["historical-claim"]);
    expect((await inventory.read.reservationFeasibility(time2)).groups).toEqual([]);
    expect((await inventory.read.reservationFeasibility()).groups).toEqual([]);
    await expect(inventory.reservations.refine({
      operationId: "backdated-refine",
      reservationId: "historical-claim",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      occurredAtEpochMs: time1,
    })).rejects.toThrow("no longer active");
  });

  it("stops an otherwise active claim at its declared expiry boundary", async () => {
    const inventory = createTestInventory(
      undefined,
      undefined,
      clockAt(time1),
    );
    await inventory.stock.receive({
      operationId: "expiry-stock",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "expiring-claim",
      operationId: "expiring-reserve",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
      expiresAtEpochMs: time2,
    });
    expect((await inventory.read.reservationFeasibility(time1)).groups[0]?.reservationIds)
      .toEqual(["expiring-claim"]);
    expect((await inventory.read.reservationFeasibility(time2)).groups).toEqual([]);
  });

  it("narrows item-wide counts to one frozen revision and rejects earlier lifecycle times", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "count-old-revision",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      itemRevisionId: "item-a-v1",
      amount: stockAmount("1", "piece"),
    });
    await inventory.stock.receive({
      operationId: "count-current-revision",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      itemRevisionId: "item-a-v2",
      amount: stockAmount("1", "piece"),
    });
    const started = await inventory.counts.start({
      countId: "one-revision-count",
      operationId: "one-revision-count-start",
      selector: { itemId: "item-a" },
      startedAtEpochMs: time1,
    });
    expect(started.count.selector.itemRevisionIds).toEqual(["item-a-v2"]);
    const oldPosition = (await inventory.read.positions({
      itemId: "item-a",
      itemRevisionIds: ["item-a-v1"],
    }))[0];
    if (oldPosition === undefined) throw new Error("Expected old revision stock.");
    await expect(inventory.counts.observe({
      operationId: "observe-old-row",
      countId: "one-revision-count",
      observedAtEpochMs: time2,
      observations: [{ position: oldPosition.key, measurements: oldPosition.measurements }],
    })).rejects.toThrow("outside the declared selector");
    await expect(inventory.counts.observe({
      operationId: "observe-before-start",
      countId: "one-revision-count",
      observedAtEpochMs: time0,
      observations: [],
    })).rejects.toThrow("before the count started");
    await inventory.counts.observe({
      operationId: "observe-current-revision",
      countId: "one-revision-count",
      observedAtEpochMs: time2,
      observations: [],
    });
    await expect(inventory.counts.reconcile({
      operationId: "complete-before-observation",
      countId: "one-revision-count",
      completedAtEpochMs: time1,
      reason: "Invalid earlier completion.",
    })).rejects.toThrow("before the observation");
  });

  it("does not mix retained revisions with different measurement schemas in one count", async () => {
    const pieceV1 = defineScalarInventoryItem({
      itemId: "mixed-item",
      revisionId: "mixed-item-piece-v1",
      axisId: "pieces",
      unit: "piece",
    });
    const volumeV2 = defineScalarInventoryItem({
      itemId: "mixed-item",
      revisionId: "mixed-item-volume-v2",
      axisId: "volume",
      unit: "mL",
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [pieceV1, volumeV2],
      activeItemRevisionIds: { "mixed-item": volumeV2.revisionId },
      packagingRevisions: [],
    });
    const inventory = createTestInventory(undefined, catalog);
    await inventory.stock.receive({
      operationId: "receive-mixed-old-piece",
      occurredAtEpochMs: time0,
      to: { itemId: "mixed-item", placementNodeId: "store" },
      itemRevisionId: pieceV1.revisionId,
      amount: stockAmount("1", "piece"),
    });
    await inventory.stock.receive({
      operationId: "receive-mixed-current-volume",
      occurredAtEpochMs: time0,
      to: { itemId: "mixed-item", placementNodeId: "store" },
      itemRevisionId: volumeV2.revisionId,
      amount: stockAmount("10", "mL"),
    });
    const started = await inventory.counts.start({
      countId: "mixed-schema-count",
      operationId: "mixed-schema-count-start",
      selector: { itemId: "mixed-item" },
      startedAtEpochMs: time1,
    });
    expect(started.count.selector.itemRevisionIds).toEqual([volumeV2.revisionId]);
    const oldPosition = (await inventory.read.positions({
      itemId: "mixed-item",
      itemRevisionIds: [pieceV1.revisionId],
    }))[0];
    if (oldPosition === undefined) throw new Error("Expected retained piece revision stock.");
    await expect(inventory.counts.observe({
      operationId: "observe-mixed-old-piece",
      countId: "mixed-schema-count",
      observedAtEpochMs: time2,
      observations: [{ position: oldPosition.key, measurements: oldPosition.measurements }],
    })).rejects.toThrow("outside the declared selector");
  });
});

describe("count delta integrity", () => {
  it("accepts semantically identical count selector keys in a different insertion order", () => {
    const observedCount = {
      countId: "reordered-count-selector",
      operationId: "reordered-count-selector-start",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", itemRevisionIds: ["item-a-v2"] },
      startedAtEpochMs: time0,
      snapshotRecordSequence: 1,
      status: InventoryCountStatus.Observed,
      observedAtEpochMs: time1,
      observedThroughRecordSequence: 1,
      observations: [],
    };
    const base = {
      counts: { [observedCount.countId]: observedCount },
      operations: {},
    };
    expect(() =>
      applyInventoryCountBookDelta(base, {
        count: {
          ...observedCount,
          selector: { itemRevisionIds: ["item-a-v2"], itemId: "item-a" },
          status: InventoryCountStatus.Abandoned,
          statusAtEpochMs: time2,
        },
        operation: {
          operationId: "reordered-count-selector-abandon",
          countId: observedCount.countId,
          kind: InventoryCountOperationKind.Abandon,
          intentFingerprint: "reordered-count-selector-abandon",
        },
      })
    ).not.toThrow();
  });
  it("rejects reconciliation events on non-complete count deltas", () => {
    const startedCount = {
      countId: "forged-reconciliation-count",
      operationId: "forged-reconciliation-count-start",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", itemRevisionIds: ["item-a-v2"] },
      startedAtEpochMs: time0,
      snapshotRecordSequence: 1,
      status: InventoryCountStatus.Started,
      observations: [],
    };
    const startedBase = {
      counts: { [startedCount.countId]: startedCount },
      operations: {},
    };
    expect(() =>
      applyInventoryCountBookDelta({ counts: {}, operations: {} }, {
        count: {
          ...startedCount,
          reconciliationEventId: "forged-start-reconciliation",
        },
        operation: {
          operationId: startedCount.operationId,
          countId: startedCount.countId,
          kind: InventoryCountOperationKind.Start,
          intentFingerprint: "forged-reconciliation-start",
        },
      })
    ).toThrow("Only count completion may attach a reconciliation event.");
    expect(() =>
      applyInventoryCountBookDelta(startedBase, {
        count: {
          ...startedCount,
          status: InventoryCountStatus.Observed,
          observedAtEpochMs: time1,
          observedThroughRecordSequence: 1,
          reconciliationEventId: "forged-observe-reconciliation",
        },
        operation: {
          operationId: "forged-reconciliation-observe",
          countId: startedCount.countId,
          kind: InventoryCountOperationKind.Observe,
          intentFingerprint: "forged-reconciliation-observe",
        },
      })
    ).toThrow("Only count completion may attach a reconciliation event.");

    const observedCount = {
      ...startedCount,
      status: InventoryCountStatus.Observed,
      observedAtEpochMs: time1,
      observedThroughRecordSequence: 1,
    };
    const observedBase = {
      counts: { [observedCount.countId]: observedCount },
      operations: {},
    };
    expect(() =>
      applyInventoryCountBookDelta(observedBase, {
        count: {
          ...observedCount,
          status: InventoryCountStatus.Abandoned,
          statusAtEpochMs: time2,
          reconciliationEventId: "forged-abandon-reconciliation",
        },
        operation: {
          operationId: "forged-reconciliation-abandon",
          countId: observedCount.countId,
          kind: InventoryCountOperationKind.Abandon,
          intentFingerprint: "forged-reconciliation-abandon",
        },
      })
    ).toThrow("Only count completion may attach a reconciliation event.");
  });

  it("rejects forged completion and abandonment deltas that rewrite observation evidence", () => {
    const observedCount = {
      countId: "forged-observation-count",
      operationId: "forged-observation-count-start",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", itemRevisionIds: ["item-a-v2"] },
      startedAtEpochMs: time0,
      snapshotRecordSequence: 1,
      status: InventoryCountStatus.Observed,
      observedAtEpochMs: time1,
      observedThroughRecordSequence: 2,
      observations: [],
    };
    const base = {
      counts: { [observedCount.countId]: observedCount },
      operations: {},
    };

    expect(() =>
      applyInventoryCountBookDelta(base, {
        count: {
          ...observedCount,
          status: InventoryCountStatus.Completed,
          statusAtEpochMs: time2,
          observedThroughRecordSequence: 3,
        },
        operation: {
          operationId: "forged-observation-complete",
          countId: observedCount.countId,
          kind: InventoryCountOperationKind.Complete,
          intentFingerprint: "forged-observation-complete",
        },
      })
    ).toThrow("Count completion cannot replace the physical observation.");

    expect(() =>
      applyInventoryCountBookDelta(base, {
        count: {
          ...observedCount,
          status: InventoryCountStatus.Abandoned,
          statusAtEpochMs: time2,
          observedAtEpochMs: time0,
        },
        operation: {
          operationId: "forged-observation-abandon",
          countId: observedCount.countId,
          kind: InventoryCountOperationKind.Abandon,
          intentFingerprint: "forged-observation-abandon",
        },
      })
    ).toThrow("Count abandonment cannot replace the physical observation.");
  });
});

describe("prototype-safe retained catalogue records", () => {
  it("preserves own __proto__ item keys and recursive metadata fields", () => {
    const activeItemRevisionIds = JSON.parse(
      '{"__proto__":"proto-item-v1"}'
    ) as Record<string, string>;
    const metadata = JSON.parse(
      '{"__proto__":{"__proto__":"nested-value"},"ordinary":"kept"}'
    ) as Record<string, InventoryMetadataValue>;
    const catalog = defineInventoryCatalog({
      itemRevisions: [{
        itemId: "__proto__",
        revisionId: "proto-item-v1",
        primaryAxis: {
          axisId: "pieces",
          role: InventoryMeasurementAxisRole.Primary,
          unit: unitCode("piece"),
          requirement: InventoryMeasurementRequirement.Required,
        },
        independentAxes: [],
        reservationAxisId: "pieces",
        tracking: {
          lot: InventoryTrackingRequirement.Forbidden,
          serial: InventoryTrackingRequirement.Forbidden,
        },
        qualifiedDimensions: [],
        metadata,
      }],
      activeItemRevisionIds,
      packagingRevisions: [],
    });
    expect(Object.prototype.hasOwnProperty.call(catalog.activeItemRevisionIds, "__proto__"))
      .toBe(true);
    expect(catalog.activeItemRevisionIds["__proto__"]).toBe("proto-item-v1");
    expect(catalog.activeItem("__proto__").revisionId).toBe("proto-item-v1");
    const retained = catalog.itemRevision("proto-item-v1").metadata;
    expect(Object.prototype.hasOwnProperty.call(retained, "__proto__")).toBe(true);
    const nested = retained?.["__proto__"];
    expect(typeof nested).toBe("object");
    expect(nested).not.toBeNull();
    expect(Object.prototype.hasOwnProperty.call(nested, "__proto__")).toBe(true);
    expect((nested as Readonly<Record<string, InventoryMetadataValue>>)["__proto__"])
      .toBe("nested-value");
    expect(retained?.ordinary).toBe("kept");
  });
});

describe("retained catalogue alias safety", () => {
  it("deep-copies and freezes caller-owned revision/package values before event replay", async () => {
    const primaryAxis = {
      axisId: "pieces",
      role: InventoryMeasurementAxisRole.Primary,
      unit: unitCode("piece"),
      requirement: InventoryMeasurementRequirement.Required,
    };
    const independentAxes: {
      axisId: string;
      role: InventoryMeasurementAxisRole;
      unit: ReturnType<typeof unitCode>;
      requirement: InventoryMeasurementRequirement;
    }[] = [];
    const tracking = {
      lot: InventoryTrackingRequirement.Optional,
      serial: InventoryTrackingRequirement.Optional,
    };
    const qualifiedDimensions = [{ dimensionId: "grade", description: "Grade." }];
    const itemIdentifiers: Record<string, string> = { sku: "sku-one" };
    const itemMetadataTags: InventoryMetadataValue[] = ["original"];
    const itemMetadata = { tags: itemMetadataTags };
    const fixedPrimaryQuantity = {
      amountMinor: 20,
      decimals: 0,
      unit: unitCode("piece"),
    };
    const fixedIndependent: never[] = [];
    const innerPackage = { packagingRevisionId: "inner-one", count: 2 };
    const packageIdentifiers: Record<string, string> = { gtin: "gtin-one" };
    const packageMetadataTags: InventoryMetadataValue[] = ["sealed"];
    const catalog = defineInventoryCatalog({
      itemRevisions: [{
        itemId: "alias-item",
        revisionId: "alias-item-v1",
        primaryAxis,
        independentAxes,
        reservationAxisId: "pieces",
        tracking,
        qualifiedDimensions,
        identifiers: itemIdentifiers,
        metadata: itemMetadata,
      }],
      activeItemRevisionIds: { "alias-item": "alias-item-v1" },
      packagingRevisions: [{
        revisionId: "alias-box-v1",
        itemId: "alias-item",
        itemRevisionId: "alias-item-v1",
        packageUnit: unitCode("box"),
        fixedContents: {
          primary: { axisId: "pieces", quantity: fixedPrimaryQuantity },
          independent: fixedIndependent,
        },
        innerPackage,
        identifiers: packageIdentifiers,
        metadata: { tags: packageMetadataTags },
      }, {
        revisionId: "inner-one",
        itemId: "alias-item",
        itemRevisionId: "alias-item-v1",
        packageUnit: unitCode("inner"),
        fixedContents: {
          primary: {
            axisId: "pieces",
            quantity: { amountMinor: 10, decimals: 0, unit: unitCode("piece") },
          },
          independent: [],
        },
      }],
    });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog);
    const received = await inventory.stock.receive({
      operationId: "alias-receipt",
      occurredAtEpochMs: time0,
      to: { itemId: "alias-item", placementNodeId: "store" },
      amount: packageAmount(1, "alias-box-v1"),
    });

    primaryAxis.unit = unitCode("poison-piece");
    independentAxes.push({
      axisId: "poison-axis",
      role: InventoryMeasurementAxisRole.Independent,
      unit: unitCode("poison-unit"),
      requirement: InventoryMeasurementRequirement.Optional,
    });
    tracking.serial = InventoryTrackingRequirement.Required;
    const originalQualifiedDimension = qualifiedDimensions[0];
    if (originalQualifiedDimension === undefined) {
      throw new Error("Qualified dimension fixture disappeared.");
    }
    originalQualifiedDimension.description = "Poison.";
    qualifiedDimensions[0] = { dimensionId: "poison", description: "Poison." };
    itemIdentifiers.sku = "poison-sku";
    itemMetadataTags.push("poison");
    fixedPrimaryQuantity.amountMinor = 999;
    innerPackage.count = 99;
    packageIdentifiers.gtin = "poison-gtin";
    packageMetadataTags.push("poison");

    expect(catalog.itemRevision("alias-item-v1").primaryAxis.unit).toBe("piece");
    expect(catalog.itemRevision("alias-item-v1").independentAxes).toEqual([]);
    expect(catalog.itemRevision("alias-item-v1").metadata).toEqual({ tags: ["original"] });
    expect(catalog.itemRevision("alias-item-v1").tracking.serial).toBe(
      InventoryTrackingRequirement.Optional
    );
    expect(catalog.itemRevision("alias-item-v1").qualifiedDimensions).toEqual([
      { dimensionId: "grade", description: "Grade." },
    ]);
    expect(catalog.itemRevision("alias-item-v1").identifiers).toEqual({
      sku: "sku-one",
    });
    expect(catalog.packagingRevision("alias-box-v1").identifiers).toEqual({
      gtin: "gtin-one",
    });
    expect(catalog.packagingRevision("alias-box-v1").metadata).toEqual({
      tags: ["sealed"],
    });
    expect(catalog.packagingRevision("alias-box-v1").fixedContents.primary.quantity.amountMinor)
      .toBe(20);
    expect(catalog.packagingRevision("alias-box-v1").innerPackage?.count).toBe(2);
    expect(Object.isFrozen(catalog.packagingRevision("alias-box-v1").fixedContents.primary.quantity))
      .toBe(true);
    expect(Reflect.set(
      catalog.itemRevision("alias-item-v1").primaryAxis,
      "unit",
      unitCode("poison-piece"),
    )).toBe(false);
    expect(Reflect.set(
      catalog.packagingRevision("alias-box-v1").fixedContents.primary.quantity,
      "amountMinor",
      999,
    )).toBe(false);
    const replayed = projectInventoryEvents({
      catalog,
      events: [received.event],
      deficitPolicy: InventoryDeficitPolicy.Reject,
    });
    expect(Object.values(replayed.positions)[0]?.measurements.primary.quantity.amountMinor)
      .toBe(20);
  });
});


describe("runtime amount discriminator family", () => {
  it("rejects malformed amount kinds through resolution and every ordinary planning boundary", async () => {
    const catalog = createTabletCatalog();
    const item = catalog.activeItem("item-a");
    expect(resolveInventoryAmount(catalog, item, packageAmount(1, "item-a-box-24-v1")).packageCount).toBe(1);
    for (const kind of ["future-amount-kind", "", undefined, null, 0]) {
      const storage = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(storage, catalog);
      const amount = { ...packageAmount(1, "item-a-box-24-v1") };
      // Reflect models an untyped wire input without weakening the typed public API for applications.
      Reflect.set(amount, "kind", kind);
      expect(() => resolveInventoryAmount(catalog, item, amount)).toThrow("Inventory amount kind is invalid");
      const before = await storage.readWorld();
      for (const run of [
        () => inventory.stock.receive({ operationId: "bad-amount", occurredAtEpochMs: time0, to: loosePosition("store"), amount }),
        () => inventory.stock.issue({ operationId: "bad-amount", occurredAtEpochMs: time0, from: loosePosition("store"), amount }),
        () => inventory.stock.transfer({ operationId: "bad-amount", occurredAtEpochMs: time0, from: loosePosition("store"), toPlacementNodeId: "other", amount }),
        () => inventory.read.planAllocation({ selector: { itemId: "item-a", placementNodeIds: ["store"] }, amount, method: InventoryAllocationMethod.Fifo, atEpochMs: time0 }),
        () => inventory.stock.issueByPolicy({ operationId: "bad-amount", occurredAtEpochMs: time0, selector: { itemId: "item-a", placementNodeIds: ["store"] }, amount, method: InventoryAllocationMethod.Fifo }),
        () => inventory.stock.transferByPolicy({ operationId: "bad-amount", occurredAtEpochMs: time0, selector: { itemId: "item-a", placementNodeIds: ["store"] }, toPlacementNodeId: "other", amount, method: InventoryAllocationMethod.Fifo }),
      ]) {
        await expect(run()).rejects.toThrow("Inventory amount kind is invalid");
        expect(await storage.readWorld()).toEqual(before);
        expect(await storage.readOperation("bad-amount")).toBeUndefined();
      }
    }
  });
});

/** Serialize one JSON-safe value with every object key deliberately reversed to model storage rematerialization. */
function reverseObjectInsertionJson(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (Array.isArray(value)) {
    return `[${value.map((child) => reverseObjectInsertionJson(child)).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value).filter(([, child]) => child !== undefined);
    entries.reverse();
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${reverseObjectInsertionJson(child)}`).join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Review fixture contains a non-JSON primitive.");
  return encoded;
}

describe("durable content-root representation independence", () => {
  it("keeps projection reservation count and world roots stable across recursive object-key rematerialization", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "digest-order-stock",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("3", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "digest-order-reservation",
      operationId: "digest-order-reserve",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.counts.start({
      countId: "digest-order-count",
      operationId: "digest-order-count-start",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      startedAtEpochMs: time2,
    });
    const original = await inventory.read.world();
    const reordered: typeof original = JSON.parse(reverseObjectInsertionJson(original));
    expect(inventoryProjectionDigest(reordered.projection)).toBe(inventoryProjectionDigest(original.projection));
    expect(inventoryReservationBookDigest(reordered.reservations)).toBe(inventoryReservationBookDigest(original.reservations));
    expect(inventoryCountBookDigest(reordered.counts)).toBe(inventoryCountBookDigest(original.counts));
    expect(inventoryWorldContentRoots(reordered)).toEqual(inventoryWorldContentRoots(original));
  });
});


describe("retained event ownership across every lifecycle branch", () => {
  it("detaches the full event graph, including optional metadata, measurements, and correction references", () => {
    const catalog = createTabletCatalog();
    const metadata = { nested: [{ note: "original" }] };
    const amount = { amountMinor: 2, decimals: 0, unit: unitCode("piece") };
    const measurements = { primary: { axisId: "pieces", quantity: amount }, independent: [] };
    const correction = { correctsEventId: "earlier", reason: "retain reason" };
    const raw: InventoryEventDraft = {
      eventId: "ownership-event", operationId: "ownership-event", kind: InventoryEventKind.Correction,
      occurredAtEpochMs: time0, metadata, correction,
      correctionReplacement: null,
      stockEffects: [{ itemRevisionId: "item-a-v2", position: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "A" },
        measurementsDelta: measurements, evidence: { transactedMeasurements: measurements }, metadata }],
      traceabilityChanges: [],
    };
    const retained = defineInventoryEvent({ catalog, event: raw });
    const fingerprint = inventoryEventIntentFingerprint(retained);
    amount.amountMinor = 3; metadata.nested[0]!.note = "changed"; correction.reason = "changed";
    expect(inventoryEventIntentFingerprint(retained)).toBe(fingerprint);
    expect(retained.stockEffects[0]?.measurementsDelta.primary.quantity.amountMinor).toBe(2);
  });

  it.each([
    InventoryTransferLifecycleAction.Prepare, InventoryTransferLifecycleAction.Dispatch,
    InventoryTransferLifecycleAction.Receive, InventoryTransferLifecycleAction.Release,
  ])("detaches %s lifecycle records including both measurement vectors", async action => {
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(undefined, catalog);
    await inventory.stock.receive({ operationId: "seed", occurredAtEpochMs: time0, to: loosePosition("A"), amount: stockAmount("2", "piece") });
    const prepared = await inventory.transfers.prepare({ operationId: "prepare", occurredAtEpochMs: time0, transferId: "ownership-transfer", transitPlacementNodeId: "T", destinationPlacementNodeId: "B",
      lines: [{ lineId: "line", from: loosePosition("A"), amount: stockAmount("2", "piece") }] });
    let event: InventoryEventDraft = prepared.event;
    if (action === InventoryTransferLifecycleAction.Dispatch || action === InventoryTransferLifecycleAction.Receive) {
      event = (await inventory.transfers.dispatch({ operationId: "dispatch", occurredAtEpochMs: time0, transferId: "ownership-transfer", carrierCustodianId: "carrier" })).event;
    }
    if (action === InventoryTransferLifecycleAction.Receive) {
      event = (await inventory.transfers.receive({ operationId: "receive", occurredAtEpochMs: time0, transferId: "ownership-transfer" })).event;
    }
    if (action === InventoryTransferLifecycleAction.Release) {
      event = (await inventory.transfers.release({ operationId: "release", occurredAtEpochMs: time0, transferId: "ownership-transfer" })).event;
    }
    const change = event.transferLifecycle;
    if (change === undefined) throw new Error("The real lifecycle operation must produce its lifecycle evidence.");
    const measurements = { primary: { axisId: "pieces", quantity: { amountMinor: 2, decimals: 0, unit: unitCode("piece") } }, independent: [] };
    const first = change.action === InventoryTransferLifecycleAction.Prepare || change.action === InventoryTransferLifecycleAction.Receive ? change.lines[0] : undefined;
    const line = { ...first, lineId: "line", sourcePosition: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "A" }, preparedMeasurements: measurements, receivedMeasurements: measurements };
    const lifecycle = { ...change, lines: [line] };
    const retained = defineInventoryEvent({ catalog, event: { ...event, transferLifecycle: lifecycle } });
    const fingerprint = inventoryEventIntentFingerprint(retained);
    lifecycle.transferId = "changed-transfer";
    line.lineId = "changed-line"; measurements.primary.quantity.amountMinor = 3;
    expect(inventoryEventIntentFingerprint(retained)).toBe(fingerprint);
    expect(retained.transferLifecycle?.transferId).toBe("ownership-transfer");
  });

  it("commits a detached record rather than retaining a caller-created draft graph", () => {
    const metadata = { list: ["before"] };
    const event: InventoryEventDraft = { eventId: "commit-copy", operationId: "commit-copy", kind: InventoryEventKind.Receipt,
      occurredAtEpochMs: time0, metadata, stockEffects: [{ itemRevisionId: "item-a-v2", position: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "A" }, measurementsDelta: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] } }], traceabilityChanges: [] };
    const committed = commitInventoryEvent(event, time1, 1);
    metadata.list[0] = "after";
    expect(committed.metadata).toEqual({ list: ["before"] });
  });
});

/** Unpack retries share the builder's exact placement identity on both supported routes. */
describe("unpack destination intent", () => {
  it.each([false, true])("rejects padded unpack destinations before retained replay (canonical=%s)", async (canonical) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
    const from = loosePosition("shelf", { packagingRevisionId: "item-a-box-24-v1" });
    await inventory.stock.receive({ operationId: "unpack-seed", occurredAtEpochMs: time0,
      to: from, amount: packageAmount(2, "item-a-box-24-v1") });
    /** Retry the original opening while changing only the destination spelling in the rejection control. */
    const command = {
      /** Retain the same durable opening identity on retry. */
      operationId: "unpack-one",
      /** Preserve the physical occurrence after the seed receipt. */
      occurredAtEpochMs: time1,
      /** Open the exact retained package at its original source. */
      from,
      /** Consume one of the two intact packages. */
      packageCount: 1,
      /** The valid explicit destination is the original shelf. */
      toPlacementNodeId: "shelf",
    };
    const first = await inventory.stock.unpack(command);
    const head = storage.readSegmentedStockHead();
    const physical = await inventory.read.positions({ itemId: "item-a" });
    const retained = await storage.readOperation(command.operationId);
    expect(retained?.state).toBe(InventoryDurableOperationState.Completed);
    await expect(inventory.stock.unpack({ ...command, toPlacementNodeId: " shelf " })).rejects.toThrow("surrounding whitespace");
    await expect(inventory.stock.unpack({ ...command, operationId: "fresh-padded", toPlacementNodeId: " shelf " })).rejects.toThrow("surrounding whitespace");
    expect(await storage.readOperation("fresh-padded")).toBeUndefined();
    expect(await storage.readOperation(command.operationId)).toEqual(retained);
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(await inventory.read.positions({ itemId: "item-a" })).toEqual(physical);
    expect(await inventory.stock.unpack(command)).toEqual({ ...first, replayed: true });
    expect(storage.readSegmentedStockHead()).toEqual(head);
  });

  it.each([[false, false], [false, true], [true, false], [true, true]] as const)(
    "replays equivalent correction unpack destinations (canonical=%s, explicit first=%s)", async (canonical, explicitFirst) => {
      const storage = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
      const from = loosePosition("shelf", { packagingRevisionId: "item-a-box-24-v1" });
      await inventory.stock.receive({ operationId: "correction-unpack-seed", occurredAtEpochMs: time0,
        to: from, amount: packageAmount(2, "item-a-box-24-v1") });
      const original = await inventory.stock.unpack({ operationId: "original-unpack", occurredAtEpochMs: time1, from, packageCount: 1 });
      const command = { operationId: "correct-unpack", occurredAtEpochMs: time2,
        correctsEventId: original.event.eventId, reason: "Retain the same unpack placement." };
      const replacement = { occurredAtEpochMs: time1, from, packageCount: 1 };
      const first = await inventory.stock.correct({ ...command,
        replaceWith: (plans) => plans.unpack({ ...replacement, ...(explicitFirst ? { toPlacementNodeId: "shelf" } : {}) }) });
      const head = storage.readSegmentedStockHead();
      const physical = await inventory.read.positions({ itemId: "item-a" });
      const retained = await storage.readOperation(command.operationId);
      expect(retained?.state).toBe(InventoryDurableOperationState.Completed);
      const retry = await inventory.stock.correct({ ...command,
        replaceWith: (plans) => plans.unpack({ ...replacement, ...(explicitFirst ? {} : { toPlacementNodeId: "shelf" }) }) });
      expect(retry).toEqual({ ...first, replayed: true });
      await expect(inventory.stock.correct({ ...command,
        replaceWith: (plans) => plans.unpack({ ...replacement, toPlacementNodeId: "other-shelf" }) })).rejects.toThrow("changed intent");
      expect(await storage.readOperation(command.operationId)).toEqual(retained);
      expect(storage.readSegmentedStockHead()).toEqual(head);
      expect(await inventory.read.positions({ itemId: "item-a" })).toEqual(physical);
    });
});


/** Equivalent destination spelling keeps the same public correction intent on both storage routes. */
describe("destination spelling in correction recipes", () => {
  it.each([[false, false], [false, true], [true, false], [true, true]] as const)(
    "normalizes transfer correction destinations without accepting another node (canonical=%s, padded first=%s)",
    /** Author a real transfer correction, retaining changed-destination opposition before the equivalent retry. */
    async (canonical, paddedFirst) => {
      /** Real durable adapter retains both the original movement and its correction. */
      const storage = createInMemoryInventoryDurableStorage();
      /** The forwarder deliberately exercises canonical publication without native capabilities. */
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
      /** One physical source supplies both the original and replacement transfer. */
      const from = loosePosition("bin-a");
      await inventory.stock.receive({
        /** Receipt identity is independent of the corrected movement. */
        operationId: "destination-transfer-seed",
        /** Stock predates both versions of the movement. */
        occurredAtEpochMs: time0,
        /** Seed the exact transfer source. */
        to: from,
        /** Leave three pieces after the two-piece movement. */
        amount: stockAmount("5", "piece"),
      });
      /** The retained event gives correction a genuine public movement to replace. */
      const original = await inventory.stock.transfer({
        /** Original movement identity remains immutable. */
        operationId: "destination-transfer-original",
        /** Both versions describe the same physical instant. */
        occurredAtEpochMs: time1,
        /** Transfer only changes direct placement. */
        from,
        /** The correction removes this mistaken destination. */
        toPlacementNodeId: "bin-old",
        /** Both versions conserve the same exact quantity. */
        amount: stockAmount("2", "piece"),
      });
      /** The correction header remains identical across every retry. */
      const command = {
        /** One durable identity freezes the correction intent. */
        operationId: "destination-transfer-correction",
        /** Correction publication follows the physical movement. */
        occurredAtEpochMs: time2,
        /** Replace the retained public transfer. */
        correctsEventId: original.event.eventId,
        /** Stable explanation participates in retry identity. */
        reason: "The two pieces went to bin-b.",
      };
      /** Only destination spelling varies between equivalent replacement declarations. */
      const replacement = {
        /** Preserve the original physical instant. */
        occurredAtEpochMs: time1,
        /** Preserve all source dimensions. */
        from,
        /** Preserve the two-piece physical movement. */
        amount: stockAmount("2", "piece"),
      };
      /** Build the public opaque recipe without constructing lifecycle or event records. */
      const correct = (destination: string) => inventory.stock.correct({
        ...command,
        /** The existing transfer builder owns destination normalization. */
        replaceWith: (plans) => plans.transfer({
          ...replacement,
          /** This is the only intentionally varied declaration field. */
          toPlacementNodeId: destination,
        }),
      });
      /** Either accepted builder spelling can be the first authored declaration. */
      const firstDestination = paddedFirst ? " bin-b " : "bin-b";
      /** One published correction supplies the immutable replay receipt. */
      const first = await correct(firstDestination);
      /** Publication and physical rows must remain unchanged by all retries. */
      const head = storage.readSegmentedStockHead();
      /** Capture the corrected partition before testing any replay. */
      const physical = await inventory.read.positions({
        /** Include every placement so the old destination cannot remain hidden. */
        itemId: "item-a",
      });
      expect(physical).toHaveLength(2);
      expect(physical.map(/** Compare complete source and destination quantities. */ (row) => [
        row.key.placementNodeId, row.measurements.primary.quantity,
      ])).toEqual(expect.arrayContaining([
        ["bin-a", parseQuantity("3", "piece")],
        ["bin-b", parseQuantity("2", "piece")],
      ]));
      /** Retained operation bytes also stay fixed across both replay outcomes. */
      const retained = await storage.readOperation(command.operationId);
      await expect(correct("bin-c")).rejects.toThrow("changed intent");
      expect(await correct(firstDestination)).toEqual({
        ...first,
        /** Identical spelling remains an ordinary completed replay. */
        replayed: true,
      });
      expect(await correct(paddedFirst ? "bin-b" : " bin-b ")).toEqual({
        ...first,
        /** Equivalent spelling must reuse the same completed correction. */
        replayed: true,
      });
      expect(await storage.readOperation(command.operationId)).toEqual(retained);
      expect(storage.readSegmentedStockHead()).toEqual(head);
      expect(await inventory.read.positions({
        /** Compare the same complete item partition after replay. */
        itemId: "item-a",
      })).toEqual(physical);
    },
  );

  it.each([[false, false], [false, true], [true, false], [true, true]] as const)(
    "normalizes place correction destinations without accepting another node (canonical=%s, padded first=%s)",
    /** Obtain unresolved stock through a public detach before authoring its placement correction. */
    async (canonical, paddedFirst) => {
      /** The adapter retains the real whereabouts history used by both routes. */
      const storage = createInMemoryInventoryDurableStorage();
      /** Canonical and native adapters share the same public correction recipe. */
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
      /** Initial stock has a known direct placement. */
      const source = loosePosition("bin-a");
      await inventory.stock.receive({
        /** Independent stock receipt precedes the whereabouts lifecycle. */
        operationId: "destination-place-seed",
        /** Stock exists before detachment. */
        occurredAtEpochMs: time0,
        /** Start with the same exact item at bin-a. */
        to: source,
        /** Three pieces stay placed while two become detached. */
        amount: stockAmount("5", "piece"),
      });
      await inventory.stock.detach({
        /** Public detachment creates all unresolved lifecycle metadata. */
        operationId: "destination-place-detach",
        /** Detachment precedes the corrected placement. */
        occurredAtEpochMs: time1,
        /** Detach from a real positive source. */
        from: source,
        /** The correction will place these exact two pieces. */
        amount: stockAmount("2", "piece"),
      });
      /** Read the producer's exact unresolved key instead of fabricating lifecycle fields. */
      const unresolved = (await inventory.read.positions({
        /** Select the item's placed and detached rows. */
        itemId: "item-a",
      })).find(/** The public detach produced the only unresolved cohort. */ (row) => row.key.whereaboutsId !== undefined);
      if (unresolved === undefined) throw new Error("The public detach did not retain its unresolved stock.");
      expect(unresolved.measurements.primary.quantity).toEqual(parseQuantity("2", "piece"));
      /** A real public placement supplies the correction's original event. */
      const original = await inventory.stock.place({
        /** Original placement is a distinct committed fact. */
        operationId: "destination-place-original",
        /** Physical placement follows detachment. */
        occurredAtEpochMs: time2,
        /** Use the exact public detached key. */
        from: unresolved.key,
        /** This mistaken destination will be replaced. */
        into: "bin-old",
        /** Place the entire detached cohort. */
        amount: stockAmount("2", "piece"),
      });
      /** Every retry targets the same retained placement. */
      const command = {
        /** Stable correction identity freezes its recipe. */
        operationId: "destination-place-correction",
        /** Correction is recorded after the physical placement. */
        occurredAtEpochMs: time3,
        /** Replace the real placement event. */
        correctsEventId: original.event.eventId,
        /** Keep the authored explanation fixed. */
        reason: "The detached pieces were placed in bin-b.",
      };
      /** Only the destination spelling may vary across equivalent retries. */
      const replacement = {
        /** The correction retains the physical placement instant. */
        occurredAtEpochMs: time2,
        /** Retain the public source cohort without constructing lifecycle metadata. */
        from: unresolved.key,
        /** Preserve its complete exact quantity. */
        amount: stockAmount("2", "piece"),
      };
      /** Author one public opaque placement recipe for each destination spelling. */
      const correct = (destination: string) => inventory.stock.correct({
        ...command,
        /** The normal placement builder owns recovery semantics and destination normalization. */
        replaceWith: (plans) => plans.place({
          ...replacement,
          /** This is the sole varied declaration field. */
          into: destination,
        }),
      });
      /** Both accepted builder spellings must work as the original declaration. */
      const firstDestination = paddedFirst ? " bin-b " : "bin-b";
      /** Capture the accepted correction before any retry. */
      const first = await correct(firstDestination);
      /** Completed retries must retain the whole publication head. */
      const head = storage.readSegmentedStockHead();
      /** Include every item row to expose leftover detached or old-destination stock. */
      const physical = await inventory.read.positions({
        /** Keep the complete item partition visible. */
        itemId: "item-a",
      });
      expect(physical).toHaveLength(2);
      expect(physical.map(/** Compare both real placed quantities after correction. */ (row) => [
        row.key.placementNodeId, row.measurements.primary.quantity,
      ])).toEqual(expect.arrayContaining([
        ["bin-a", parseQuantity("3", "piece")],
        ["bin-b", parseQuantity("2", "piece")],
      ]));
      /** The retained recipe and receipt must not change during replay. */
      const retained = await storage.readOperation(command.operationId);
      await expect(correct("bin-c")).rejects.toThrow("changed intent");
      expect(await correct(firstDestination)).toEqual({
        ...first,
        /** Exact spelling retains the ordinary replay behavior. */
        replayed: true,
      });
      expect(await correct(paddedFirst ? "bin-b" : " bin-b ")).toEqual({
        ...first,
        /** Equivalent destination spelling must resolve to the completed placement correction. */
        replayed: true,
      });
      expect(await storage.readOperation(command.operationId)).toEqual(retained);
      expect(storage.readSegmentedStockHead()).toEqual(head);
      expect(await inventory.read.positions({
        /** Recheck all physical partitions after both replay outcomes. */
        itemId: "item-a",
      })).toEqual(physical);
    },
  );
});

/** Completed policy issues need catalogue authority only when their retained event carries deficit evidence. */
describe("policy issue replay catalogue authority", () => {
  it.each([false, true])(
    "replays a completed issue without deficit despite a later catalogue outage (canonical=%s)",
    /** Fail actual adapter reads only after a successful public issue has committed. */
    async (canonical) => {
      /** Durable truth remains readable while catalogue lookup is fault-injected. */
      const storage = createInMemoryInventoryDurableStorage();
      /** Exercise both the keyed native lookup and complete canonical lookup boundaries. */
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
      await inventory.stock.receive({
        /** Seed enough real stock to avoid all deficit metadata. */
        operationId: "policy-replay-funded-seed",
        /** The receipt precedes issue. */
        occurredAtEpochMs: time0,
        /** Use one unambiguous policy source. */
        to: loosePosition("policy-store"),
        /** Three pieces suffice for the later two-piece issue. */
        amount: stockAmount("3", "piece"),
      });
      /** All issue intent fields stay fixed across the completed replay. */
      const command = {
        /** Durable issue identity is reused exactly. */
        operationId: "policy-replay-funded",
        /** Stable physical occurrence participates in intent. */
        occurredAtEpochMs: time1,
        /** Select the positive source without a synthetic settlement row. */
        selector: {
          /** The policy concerns this one item. */
          itemId: "item-a",
          /** The receipt is the only source at this placement. */
          placementNodeIds: ["policy-store"],
        },
        /** Entire debit is witnessed by positive stock. */
        amount: stockAmount("2", "piece"),
        /** Stable allocation method is part of retry intent. */
        method: InventoryAllocationMethod.Fifo,
      };
      /** Capture the normal successful result before fault injection. */
      const first = await inventory.stock.issueByPolicy(command);
      expect(first.deficit).toBeUndefined();
      expect(first.event.metadata?.inventoryOncePolicyDeficit).toBeUndefined();
      /** No completed replay may change publication state. */
      const head = storage.readSegmentedStockHead();
      /** Retain the exact committed operation for a later byte-shape comparison. */
      const retained = await storage.readOperation(command.operationId);
      /** Physical inventory after the real issue is the replay baseline. */
      const physical = await inventory.read.positions({
        /** Include all stock for the item. */
        itemId: "item-a",
      });
      /** A later real storage failure must be irrelevant when nothing needs catalogue decoding. */
      const unavailable = new Error("Catalogue lookup unavailable after completed policy issue.");
      /** Reject any keyed catalogue read on the native route. */
      const keyedRead = vi.spyOn(storage, "readInventoryCatalogRecords").mockRejectedValue(unavailable);
      /** Reject relationship-index access when the completed funded replay needs no catalogue facts. */
      const keyedQuery = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(
        /** Surface relationship reads through the same unavailable catalogue boundary. */
        () => { throw unavailable; },
      );
      /** Reject canonical catalogue fallback as well as accidental native world materialization. */
      const worldRead = vi.spyOn(storage, "readWorld").mockRejectedValue(unavailable);
      try {
        await expect(inventory.stock.issueByPolicy({
          ...command,
          /** A genuinely larger issue must still be rejected before any catalogue access. */
          amount: stockAmount("3", "piece"),
        })).rejects.toThrow("changed intent");
        expect(await inventory.stock.issueByPolicy(command)).toEqual({
          ...first,
          /** Completed evidence suffices for an issue without deficit metadata. */
          replayed: true,
        });
        expect(keyedRead).not.toHaveBeenCalled();
        expect(keyedQuery).not.toHaveBeenCalled();
        expect(worldRead).not.toHaveBeenCalled();
      } finally {
        keyedRead.mockRestore();
        keyedQuery.mockRestore();
        worldRead.mockRestore();
      }
      expect(await storage.readOperation(command.operationId)).toEqual(retained);
      expect(storage.readSegmentedStockHead()).toEqual(head);
      expect(await inventory.read.positions({
        /** Compare the unchanged complete physical partition after replay. */
        itemId: "item-a",
      })).toEqual(physical);
    },
  );

  it.each([false, true])(
    "keeps exact catalogue-backed deficit decoding on a completed issue (canonical=%s)",
    /** A real recorded shortage is the opposition to bypassing every replay catalogue read. */
    async (canonical) => {
      /** Both replay controls share the same genuine witness and shortage request. */
      const { storage, inventory, source, command } = await createPolicyDeficitReplayFixture({
        /** Preserve this case's native or canonical publication route. */
        canonical,
      });
      /** The public producer encodes the exact deficit before any read is faulted. */
      const first = await inventory.stock.issueByPolicy(command);
      expect(first.event.metadata?.inventoryOncePolicyDeficit).toBeDefined();
      expect(first.deficit).toEqual({
        /** The producer resolves and retains the exact item revision. */
        position: {
          ...source,
          /** Settlement belongs to the current published item revision. */
          itemRevisionId: "item-a-v2",
        },
        /** Evidence reports only the unwitnessed two-piece portion. */
        amount: stockAmount("2", "piece"),
        /** The primary quantity is compared in full, including scale and unit. */
        primary: parseQuantity("2", "piece"),
      });
      /** Failed decoding must not change the already committed publication. */
      const head = storage.readSegmentedStockHead();
      /** The original durable record is retained through both failing and healthy replay. */
      const retained = await storage.readOperation(command.operationId);
      /** Identify a native definition failure independently of a canonical world failure. */
      const keyedUnavailable = new Error("Keyed catalogue unavailable for retained deficit evidence.");
      /** A separate error proves which supported decoding route actually failed. */
      const worldUnavailable = new Error("Canonical world unavailable for retained deficit evidence.");
      /** Native replay needs exact keyed definitions. */
      const failedKeyedRead = vi.spyOn(storage, "readInventoryCatalogRecords").mockRejectedValue(keyedUnavailable);
      /** Canonical replay needs its declared complete catalogue reader. */
      const failedWorldRead = vi.spyOn(storage, "readWorld").mockRejectedValue(worldUnavailable);
      try {
        await expect(inventory.stock.issueByPolicy(command)).rejects.toThrow(canonical ? worldUnavailable.message : keyedUnavailable.message);
        expect(canonical ? failedWorldRead : failedKeyedRead).toHaveBeenCalled();
        expect(canonical ? failedKeyedRead : failedWorldRead).not.toHaveBeenCalled();
      } finally {
        failedKeyedRead.mockRestore();
        failedWorldRead.mockRestore();
      }
      expect(await storage.readOperation(command.operationId)).toEqual(retained);
      expect(storage.readSegmentedStockHead()).toEqual(head);
      /** A different current unit must not reinterpret the retained two-piece v2 deficit. */
      const third = defineScalarInventoryItem({
        itemId: "item-a", revisionId: "item-a-v3", axisId: "litres", unit: "litre",
      });
      await inventory.catalog.extend({
        operationId: "policy-replay-deficit-activate-v3", occurredAtEpochMs: time2,
        extension: { itemRevisions: [third], activeItemRevisionIds: { [third.itemId]: third.revisionId } },
      });
      const replayHead = storage.readSegmentedStockHead();
      expect(replayHead.catalogRoot).not.toBe(head.catalogRoot);
      /** A healthy replay must still perform the real evidence lookup, not return an unchecked payload. */
      const keyedRead = vi.spyOn(storage, "readInventoryCatalogRecords");
      /** Observe only the canonical route's supported full-world lookup. */
      const worldRead = vi.spyOn(storage, "readWorld");
      try {
        expect(await inventory.stock.issueByPolicy(command)).toEqual({
          ...first,
          /** All exact deficit fields must survive completed replay. */
          replayed: true,
        });
        if (canonical) {
          expect(worldRead).toHaveBeenCalled();
          expect(keyedRead).not.toHaveBeenCalled();
        } else {
          expect(worldRead).not.toHaveBeenCalled();
          expect(keyedRead).toHaveBeenCalledWith(expect.objectContaining({
            /** Decode the retained revision under the newer published catalogue root. */
            catalogRoot: replayHead.catalogRoot,
            /** The exact retained item revision is required, not merely an active-item lookup. */
            keys: expect.arrayContaining([expect.objectContaining({
              /** This immutable revision interprets the stored deficit amount. */
              id: "item-a-v2",
            })]),
          }));
        }
      } finally {
        keyedRead.mockRestore();
        worldRead.mockRestore();
      }
      expect(await storage.readOperation(command.operationId)).toEqual(retained);
      expect(storage.readSegmentedStockHead()).toEqual(replayHead);
    },
  );
});

describe("retained policy catalogue-root reads", () => {
  for (const canonical of [false, true]) {
    for (const batch of [false, true]) {
      it(`decodes retained policy results across stock-only publications (canonical=${canonical}, batch=${batch})`, async () => {
        /** Both replay controls share the same genuine witness and shortage request. */
        const { storage, inventory, source, command } = await createPolicyDeficitReplayFixture({
          /** Preserve this case's native or canonical publication route. */
          canonical,
        });

        /** Both public policy APIs retain the same authored request. */
        const { operationId, occurredAtEpochMs, ...request } = command;
        /** Batch decoding and single-deficit decoding share the catalogue read owner. */
        const issue = () => batch ? inventory.stock.issueManyByPolicy({
          /** Reuse the original durable identity. */
          operationId,
          /** Preserve its original physical occurrence. */
          occurredAtEpochMs,
          /** One genuine shortage request supplies a retained allocation. */
          requests: [{
            ...request,
            /** Stable request identity is part of batch intent. */
            requestId: "retained-request",
          }],
        }) : inventory.stock.issueByPolicy(command);
        /** Capture the complete producer result before interleaving any reads. */
        const first = await issue();
        /** Require a real Completed operation rather than fabricated retained state. */
        const retained = await storage.readOperation(operationId);
        expect(retained).toMatchObject({
          /** This test exercises completed result decoding. */
          state: InventoryDurableOperationState.Completed,
        });
        /** Compare the exact stock partition before and after replay. */
        const physical = await inventory.read.positions(request.selector);
        /** Keep catalogue identity separate from subsequent stock sequence advances. */
        const initialHead = storage.readSegmentedStockHead();
        /** Independent public receipts change another physical partition. */
        const peer = createTestInventory(storage);
        /** Capture actual readers before installing transparent async interleaves. */
        const readRecords = storage.readInventoryCatalogRecords.bind(storage);
        /** Canonical controls still return a real coherent published world. */
        const readWorld = storage.readWorld.bind(storage);
        /** Avoid recursively publishing during the peer's own reads. */
        let publishingPeer = false;
        /** Count only completed ordinary public receipts. */
        let peerPublications = 0;
        /** The last peer head must survive replay without another publication. */
        let peerHead = initialHead;
        /** Advance stock after definitions were captured, without changing the catalogue. */
        const publishPeer = async () => {
          if (publishingPeer) return;
          publishingPeer = true;
          try {
            peerPublications += 1;
            await peer.stock.receive({
              /** Every interleave is a distinct ordinary operation. */
              operationId: `policy-root-peer-${peerPublications}`,
              /** Peer stock arrives after the retained policy operation. */
              occurredAtEpochMs: time2,
              /** Keep the peer outside the original policy selector. */
              to: loosePosition("policy-root-peer"),
              /** Each publication contributes one exact piece. */
              amount: stockAmount("1", "piece"),
            });
            peerHead = storage.readSegmentedStockHead();
          } finally {
            publishingPeer = false;
          }
        };
        /** The public adapter contract permits asynchronous keyed reads. */
        const keyedStorage: InventoryCatalogKeyedReader = storage;
        /** Return genuine keyed rows after allowing unrelated stock publication. */
        const keyedRead = vi.spyOn(keyedStorage, "readInventoryCatalogRecords").mockImplementation(async (input) => {
          const records = await readRecords(input);
          if (!canonical) await publishPeer();
          return records;
        });
        /** Canonical controls retain their captured world; native replay must use only keyed catalogue reads. */
        const worldRead = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
          if (!canonical) throw new Error("Native retained-policy replay requested the whole world.");
          const world = await readWorld();
          if (canonical) await publishPeer();
          return world;
        });
        try {
          expect(await issue()).toEqual({
            ...first,
            /** Exact committed effects decode to their original result. */
            replayed: true,
          });
          if (!canonical) expect(worldRead).not.toHaveBeenCalled();
        } finally {
          keyedRead.mockRestore();
          worldRead.mockRestore();
        }
        expect(peerPublications).toBeGreaterThan(0);
        expect(peerHead.catalogRoot).toBe(initialHead.catalogRoot);
        expect(peerHead.recordSequence).toBe(initialHead.recordSequence + peerPublications);
        expect(storage.readSegmentedStockHead()).toEqual(peerHead);
        expect(await storage.readOperation(operationId)).toEqual(retained);
        expect(await inventory.read.positions(request.selector)).toEqual(physical);
      });
    }
  }
});

describe("physical package-owner retry equivalence", () => {
  for (const canonical of [false, true]) {
    for (const explicitFirst of [false, true]) {
      for (const applying of [false, true]) {
        it(`replays equivalent physical package owners (canonical=${canonical}, explicitFirst=${explicitFirst}, applying=${applying})`, async () => {
          /** Interrupt only the first genuine Begin when this case exercises repair. */
          let interrupted = false;
          /** The ordinary adapter retains the real plan at the public failure boundary. */
          const storage = createInMemoryInventoryDurableStorage({
            /** A rejected retry must leave this plan untouched until an equivalent request resumes it. */
            failpoint: (point) => {
              if (applying && !interrupted && point.operationId === "physical-package-owner" &&
                  point.stage === InventoryStorageWriteStage.Begin && point.timing === "after") {
                interrupted = true;
                throw new Error("Interrupted physical package receipt.");
              }
            },
          });
          /** Both current storage routes use the same public receipt builder. */
          const route = canonical ? canonicalForwardingStorage(storage) : storage;
          /** The configured catalogue gives the exact package its immutable v2 owner. */
          const inventory = createTestInventory(route);
          /** Vary only the redundant explicit owner assertion. */
          const command = (itemRevisionId?: string) => ({
            /** Reuse one durable identity for every retry. */
            operationId: "physical-package-owner",
            /** Preserve the original physical occurrence. */
            occurredAtEpochMs: time0,
            /** Receive into one exact package partition. */
            to: loosePosition("package-owner-shelf"),
            /** Author a real placement definition so native cases retain the staged receipt plan. */
            placementNode: {
              /** The newly authored shelf accepts this physical package. */
              acceptsPlacement: true,
            },
            /** This immutable package always belongs to item-a-v2. */
            amount: packageAmount(1, "item-a-box-24-v1"),
            ...(itemRevisionId === undefined ? {} : { itemRevisionId }),
          });
          /** The fresh conflicting assertion must be rejected before any publication. */
          const before = storage.readSegmentedStockHead();
          await expect(inventory.stock.receive({
            ...command("item-a-v1"),
            /** Keep fresh rejection distinct from the retained operation. */
            operationId: "physical-package-owner-wrong-new",
          })).rejects.toThrow("item revision differs from exact package revision");
          expect(await storage.readOperation("physical-package-owner-wrong-new")).toBeUndefined();
          expect(storage.readSegmentedStockHead()).toEqual(before);
          /** The first caller may omit or explicitly repeat the same immutable owner. */
          const initial = command(explicitFirst ? "item-a-v2" : undefined);
          /** Completed cases retain the complete public result as their replay oracle. */
          const first = applying ? undefined : await inventory.stock.receive(initial);
          if (applying) {
            await expect(inventory.stock.receive(initial)).rejects.toThrow("Interrupted physical package receipt.");
            expect(storage.readSegmentedStockHead()).toEqual(before);
            expect(await inventory.read.positions({ itemId: "item-a" })).toEqual([]);
            expect(await inventory.read.placementNode("package-owner-shelf")).toBeUndefined();
          }
          /** Capture the actual operation, including its original receipt and event evidence. */
          const retained = await storage.readOperation(initial.operationId);
          if (retained === undefined) throw new Error("Expected a public physical receipt operation.");
          expect(retained.state).toBe(applying ? InventoryDurableOperationState.Applying : InventoryDurableOperationState.Completed);
          if (applying) {
            // Positive retained-plan attribution prevents canonical repair from satisfying a native-labelled case.
            if (canonical) {
              expect(retained.plan).toBeDefined();
              expect(retained.segmentedPlan).toBeUndefined();
            } else {
              expect(retained.segmentedPlan).toBeDefined();
              expect(retained.plan).toBeUndefined();
            }
          }
          /** Applying and Completed store the same owner in their respective retained event slots. */
          const event = retained.event ?? retained.plan?.event ?? retained.segmentedPlan?.event;
          if (event === undefined) throw new Error("Expected retained physical receipt event.");
          /** The failed changed retry must not advance this exact published head. */
          const retainedHead = storage.readSegmentedStockHead();
          /** Preserve the complete physical rows at the rejection boundary. */
          const retainedRows = storage.readPositionSegment().positionsByItemRevision("item-a-v2");
          /** Reopening prevents a process-local command cache from supplying the owner. */
          const reopened = createTestInventory(route);
          /** Retained owner validation must not consult mutable catalogue definitions. */
          const definitions = vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation(
            () => { throw new Error("Package receipt replay read current definitions."); });
          /** Retained package ownership needs no relationship bucket discovery. */
          const buckets = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(
            () => { throw new Error("Package receipt replay queried catalogue buckets."); });
          /** Native and canonical physical replay both have the retained event directly. */
          const world = vi.spyOn(storage, "readWorld").mockImplementation(
            async () => { throw new Error("Package receipt replay read the current world."); });
          try {
            await expect(reopened.stock.receive(command("item-a-v1"))).rejects.toThrow("changed intent");
            expect(await storage.readOperation(initial.operationId)).toEqual(retained);
            expect(storage.readSegmentedStockHead()).toEqual(retainedHead);
            expect(storage.readPositionSegment().positionsByItemRevision("item-a-v2")).toEqual(retainedRows);
            expect(world).not.toHaveBeenCalled();
            /** The opposite accepted spelling must replay or repair the exact original operation. */
            const replayed = await reopened.stock.receive(command(explicitFirst ? undefined : "item-a-v2"));
            expect(replayed.replayed).toBe(true);
            expect(replayed.receipt).toEqual(retained.receipt);
            expect(replayed.event).toEqual(event);
            if (first !== undefined) expect(replayed).toEqual({ ...first, replayed: true });
            expect((await storage.readOperation(initial.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
            expect(definitions).not.toHaveBeenCalled();
            expect(buckets).not.toHaveBeenCalled();
            expect(world).not.toHaveBeenCalled();
          } finally {
            definitions.mockRestore();
            buckets.mockRestore();
            world.mockRestore();
          }
          expect(await inventory.read.placementNode("package-owner-shelf")).toMatchObject({
            definition: { nodeId: "package-owner-shelf", acceptsPlacement: true },
          });
          /** Exactly one real package is published, even after Applying repair. */
          const rows = storage.readPositionSegment().positionsByItemRevision("item-a-v2");
          expect(rows).toHaveLength(1);
          expect(rows[0]?.key).toEqual({
            /** Stable item is unchanged by the redundant assertion. */
            itemId: "item-a",
            /** Exact package ownership freezes this revision. */
            itemRevisionId: "item-a-v2",
            /** The requested destination remains the only stock partition. */
            placementNodeId: "package-owner-shelf",
            /** One intact package remains identified by its immutable revision. */
            packagingRevisionId: "item-a-box-24-v1",
          });
          expect(rows[0]?.measurements.primary.quantity).toEqual(parseQuantity("24", "piece"));
          expect(storage.readSegmentedStockHead()).toEqual({
            ...retainedHead,
            /** An Applying operation publishes once; Completed replay never publishes again. */
            worldRevision: before.worldRevision + 1,
            /** The single receipt contributes exactly one journal event. */
            recordSequence: before.recordSequence + 1,
            /** Genesis catalogue publication is retained in the original receipt plan. */
            catalogRoot: applying ? retained.segmentedPlan?.catalogRoot ?? retained.plan?.catalogCommitment : retainedHead.catalogRoot,
          });
        });
      }
    }
    it(`retains explicit measured revision intent (canonical=${canonical})`, async () => {
      /** Measured amounts still select active definitions when the caller omits a revision. */
      const storage = createInMemoryInventoryDurableStorage();
      /** Use the same route control as the package cases. */
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
      /** The absent revision is an authored selection policy for measured receipt. */
      const command = {
        /** Stable identity allows the changed policy to be checked. */
        operationId: "measured-revision-intent",
        /** Keep the physical occurrence fixed. */
        occurredAtEpochMs: time0,
        /** One loose partition avoids any exact package owner. */
        to: loosePosition("measured-owner-shelf"),
        /** Measured quantity does not itself freeze a revision identity. */
        amount: stockAmount("1", "piece"),
      };
      await inventory.stock.receive(command);
      /** Compare durable evidence immediately after changed-intent rejection. */
      const retained = await storage.readOperation(command.operationId);
      /** No second publication is permitted for the changed revision-selection policy. */
      const head = storage.readSegmentedStockHead();
      await expect(inventory.stock.receive({ ...command, itemRevisionId: "item-a-v2" })).rejects.toThrow("changed intent");
      expect(await storage.readOperation(command.operationId)).toEqual(retained);
      expect(storage.readSegmentedStockHead()).toEqual(head);
    });
  }
});

describe("physical package-owner Begin race", () => {
  it("replays the canonical Begin winner with an equivalent explicit package owner", async () => {
    /** Canonical publication exposes the existing shared coordinator's Begin race. */
    const storage = createInMemoryInventoryDurableStorage();
    /** Both competitors use public receipts against the same durable adapter. */
    const inventory = createTestInventory(canonicalForwardingStorage(storage));
    /** Stable package receipt used by the winner and the equivalent caller. */
    const command = {
      /** Both requests compete for this exact operation identity. */
      operationId: "physical-package-owner-begin",
      /** Preserve the common physical occurrence. */
      occurredAtEpochMs: time0,
      /** The immutable package is received into one partition. */
      to: loosePosition("package-owner-race"),
      /** Exact package identity freezes item-a-v2 independently of active pointers. */
      amount: packageAmount(1, "item-a-box-24-v1"),
    };
    /** Delegate each Begin to the real storage implementation. */
    const begin = storage.begin.bind(storage);
    /** Publish the peer only once, before delegating the original Begin. */
    let racing = false;
    /** Count actual existing-operation results instead of inferring them from replay. */
    let retainedBegins = 0;
    /** Preserve the peer's complete public result as the exact replay oracle. */
    const peers: Awaited<ReturnType<typeof inventory.stock.receive>>[] = [];
    /** Preserve the publication cut reached by the real winner. */
    let peerHead = storage.readSegmentedStockHead();
    /** A single event write proves the caller did not publish an additional receipt. */
    const writes = vi.spyOn(storage, "writeEvent");
    /** The outer Begin must encounter the genuine completed peer operation. */
    const publication = vi.spyOn(storage, "begin").mockImplementation(async (input) => {
      if (input.operationId === command.operationId && !racing) {
        racing = true;
        peers.push(await inventory.stock.receive(command));
        peerHead = storage.readSegmentedStockHead();
      }
      const result = await begin(input);
      if (input.operationId === command.operationId && !result.created) retainedBegins += 1;
      return result;
    });
    try {
      /** Repeat the package's exact owner while the peer omits the redundant assertion. */
      const result = await inventory.stock.receive({ ...command, itemRevisionId: "item-a-v2" });
      expect(peers).toHaveLength(1);
      expect(retainedBegins).toBe(1);
      expect(result).toEqual({ ...peers[0], replayed: true });
      expect(writes).toHaveBeenCalledTimes(1);
      expect((await storage.readOperation(command.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
      expect(storage.readSegmentedStockHead()).toEqual(peerHead);
    } finally {
      publication.mockRestore();
      writes.mockRestore();
    }
    /** Verify the published stock independently of the returned receipt. */
    const rows = storage.readPositionSegment().positionsByItemRevision("item-a-v2");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key).toEqual({
      itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "package-owner-race", packagingRevisionId: "item-a-box-24-v1",
    });
    expect(rows[0]?.measurements.primary.quantity).toEqual(parseQuantity("24", "piece"));
  });
});


describe("historical exact-package owner retry equivalence", () => {
  for (const canonical of [false, true]) {
    for (const applying of [false, true]) {
      for (const explicitFirst of [false, true]) {
        for (const correction of [false, true]) {
          it(`replays equivalent historical package owners (canonical=${canonical}, applying=${applying}, explicitFirst=${explicitFirst}, correction=${correction})`, async () => {
            /** Retain the real interrupted envelope, without manufacturing an operation record. */
            let interrupted = false;
            const backing = createInMemoryInventoryDurableStorage({
              /** Both historical entry points retain their immutable plan at Begin. */
              failpoint: ({ operationId, stage, timing }) => {
                if (applying && !interrupted && operationId === "historical-package-owner" &&
                    stage === InventoryStorageWriteStage.Begin && timing === "after") {
                  interrupted = true;
                  throw new Error("Interrupted historical package owner.");
                }
              },
            });
            const storage = canonical ? canonicalForwardingStorage(backing) : backing;
            const inventory = createTestInventory(storage);
            const root = await inventory.stock.receive({ operationId: "historical-package-root", occurredAtEpochMs: time0,
              to: loosePosition("historical-package-shelf"), amount: packageAmount(1, "item-a-box-24-v1") });
            /** Vary only the redundant owner assertion inside the same typed historical declaration. */
            const publish = (owner: typeof inventory, itemRevisionId?: string, operationId = "historical-package-owner") => {
              const receive = { occurredAtEpochMs: time0, to: loosePosition("historical-package-shelf"),
                amount: packageAmount(1, "item-a-box-24-v1"), ...(itemRevisionId === undefined ? {} : { itemRevisionId }) };
              return correction
                ? owner.stock.correct({ operationId, occurredAtEpochMs: time1, correctsEventId: root.event.eventId,
                  reason: "Confirm the exact received package.", replaceWith: (plans) => {
                    // An unused, valid different-package candidate must not replace the returned plan's owner authority.
                    plans.receive({ ...receive, amount: packageAmount(1, "item-a-box-20-v1"), itemRevisionId: "item-a-v1" });
                    return plans.receive(receive);
                  } })
                : owner.stock.recordHistorical({ operationId, occurredAtEpochMs: time1, reason: "Record an earlier received package.",
                  assertions: [{ assertionId: "received-package", assert: (plans) => {
                    // Historical callbacks may also build an unselected candidate from another immutable package owner.
                    plans.receive({ ...receive, amount: packageAmount(1, "item-a-box-20-v1"), itemRevisionId: "item-a-v1" });
                    return plans.receive(receive);
                  } }] });
            };
            const before = backing.readSegmentedStockHead();
            /** Preserve the complete item partition before any historical Begin or rejected owner assertion. */
            const beforeRows = backing.readPositionSegment().positionsByItem("item-a");
            await expect(publish(inventory, "item-a-v1", "historical-package-wrong-new"))
              .rejects.toThrow("item revision differs from exact package revision");
            expect(await backing.readOperation("historical-package-wrong-new")).toBeUndefined();
            expect(backing.readSegmentedStockHead()).toEqual(before);
            const first = applying ? undefined : await publish(inventory, explicitFirst ? "item-a-v2" : undefined);
            if (applying) {
              await expect(publish(inventory, explicitFirst ? "item-a-v2" : undefined))
                .rejects.toThrow("Interrupted historical package owner.");
              expect(backing.readPositionSegment().positionsByItem("item-a")).toEqual(beforeRows);
            }
            const retained = await backing.readOperation("historical-package-owner");
            if (retained === undefined) throw new Error("Expected the historical package envelope.");
            expect(retained.state).toBe(applying ? InventoryDurableOperationState.Applying : InventoryDurableOperationState.Completed);
            const event = retained.event ?? retained.plan?.event ?? retained.segmentedPlan?.event;
            if (event === undefined) throw new Error("Expected frozen historical event evidence.");
            const retainedHead = backing.readSegmentedStockHead();
            /** Wrong-owner replay must preserve every row before an equivalent retry may repair the operation. */
            const retainedRows = backing.readPositionSegment().positionsByItem("item-a");
            /** Both entry points publish exactly one historical envelope, including unchanged corrections. */
            const publishedHead = {
              ...before,
              /** The envelope changes the public world exactly once. */
              worldRevision: before.worldRevision + 1,
              /** The retained historical event occupies one journal position. */
              recordSequence: before.recordSequence + 1,
            };
            expect(retainedHead).toEqual(applying ? before : publishedHead);
            const reopened = createTestInventory(storage);
            /** A retained package owner must be checked from its frozen event, even after reopening. */
            const definitions = vi.spyOn(backing, "readInventoryCatalogRecords").mockImplementation(() => {
              throw new Error("Historical package replay read current definitions.");
            });
            const buckets = vi.spyOn(backing, "queryInventoryCatalogRecords").mockImplementation(() => {
              throw new Error("Historical package replay queried current packages.");
            });
            const world = vi.spyOn(backing, "readWorld").mockImplementation(async () => {
              throw new Error("Historical package replay read the world.");
            });
            try {
              await expect(publish(reopened, "item-a-v1")).rejects.toThrow("changed intent");
              expect(await backing.readOperation("historical-package-owner")).toEqual(retained);
              expect(backing.readSegmentedStockHead()).toEqual(retainedHead);
              expect(backing.readPositionSegment().positionsByItem("item-a")).toEqual(retainedRows);
              const replayed = await publish(reopened, explicitFirst ? undefined : "item-a-v2");
              expect(replayed).toEqual({ receipt: retained.receipt, event, replayed: true });
              if (first !== undefined) expect(replayed).toEqual({ ...first, replayed: true });
              expect((await backing.readOperation("historical-package-owner"))?.state).toBe(InventoryDurableOperationState.Completed);
              expect(backing.readSegmentedStockHead()).toEqual(publishedHead);
              /** Observe the physical package effect while all current-catalogue/world guards remain active. */
              const packageRows = backing.readPositionSegment().positionsByItem("item-a");
              expect(packageRows.map(
                /** One exact package row distinguishes correction from an additional historical receipt. */
                (row) => [row.key, row.measurements.primary.quantity],
              )).toEqual([[{
                ...loosePosition("historical-package-shelf"),
                /** The exact package belongs to the retained current item revision. */
                itemRevisionId: "item-a-v2",
                /** Preserve the explicitly selected 24-piece package definition. */
                packagingRevisionId: "item-a-box-24-v1",
              }, parseQuantity(correction ? "24" : "48", "piece")]]);
              expect(definitions).not.toHaveBeenCalled();
              expect(buckets).not.toHaveBeenCalled();
              expect(world).not.toHaveBeenCalled();
            } finally {
              definitions.mockRestore(); buckets.mockRestore(); world.mockRestore();
            }
          });
        }
      }
    }
  }

  for (const canonical of [false, true]) {
    for (const method of ["transfer", "transform", "reclassifyMany"] as const) {
      it(`normalizes package owners across historical movement builders (canonical=${canonical}, method=${method})`, async () => {
        const backing = createInMemoryInventoryDurableStorage();
        const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
        await inventory.stock.receive({ operationId: "historical-movement-supply", occurredAtEpochMs: time0,
          to: loosePosition("historical-movement-source"), amount: packageAmount(2, "item-a-box-24-v1") });
        /** The same source and output package declarations exercise each shared historical fingerprint owner. */
        const publish = (itemRevisionId?: string, produceRevisionId = itemRevisionId) => inventory.stock.recordHistorical({
          operationId: "historical-movement", occurredAtEpochMs: time2, reason: "Record the earlier package movement.",
          assertions: [{ assertionId: "movement", assert: (plans) => {
            const amount = packageAmount(1, "item-a-box-24-v1");
            const owner = itemRevisionId === undefined ? {} : { itemRevisionId };
            /** Output ownership varies independently from the consumed package owner. */
            const outputOwner = produceRevisionId === undefined ? {} : { itemRevisionId: produceRevisionId };
            const from = loosePosition("historical-movement-source");
            const to = loosePosition("historical-movement-destination");
            if (method === "transfer") return plans.transfer({ occurredAtEpochMs: time1, from, amount,
              toPlacementNodeId: "historical-movement-destination", ...owner });
            if (method === "transform") return plans.transform({ occurredAtEpochMs: time1,
              consume: [{ position: from, amount, ...owner }], produce: [{ position: to, amount, ...outputOwner }] });
            return plans.reclassifyMany({ occurredAtEpochMs: time1,
              consume: [{ from, amount, ...owner }], produce: [{ to, amount, ...outputOwner }] });
          } }],
        });
        const first = await publish();
        const publishedHead = backing.readSegmentedStockHead();
        await expect(publish("item-a-v1")).rejects.toThrow("changed intent");
        if (method !== "transfer") {
          /** Keep consume ownership omitted while independently testing only the output owner. */
          await expect(publish(undefined, "item-a-v1")).rejects.toThrow("changed intent");
          expect(await publish(undefined, "item-a-v2")).toEqual({ ...first, replayed: true });
        }
        expect(await publish("item-a-v2")).toEqual({ ...first, replayed: true });
        expect(backing.readSegmentedStockHead()).toEqual(publishedHead);
        expect(await backing.readOperation("historical-movement")).toMatchObject({
          state: InventoryDurableOperationState.Completed, event: first.event,
        });
      });
    }
  }
});
