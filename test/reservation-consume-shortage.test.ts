import { describe, expect, it, vi } from "vitest";
import * as reservationSemantics from "../src/reservations.js";

import {
  InventoryEventKind,
  InventoryDeficitPolicy,
  InventoryMeasurementAxisRole,
  InventoryMeasurementRequirement,
  InventoryReservationFeasibilityStatus,
  InventoryReservationStatus,
  InventoryTrackingRequirement,
  defineInventoryCatalog,
  defineInventoryItem,
  defineInventoryPackaging,
  inventoryMeasurementVector,
  measuredStockAmount,
  packageAmount,
  parseQuantity,
  stockAmount,
  unitCode,
  type InventoryCatalog,
  type InventoryOnce,
} from "../src/index.js";
import {
  createInventoryIssueEvent,
  inventoryEventIdForOperation,
  markInventoryReservationConsumed,
} from "../src/kernel.js";
import {
  commitInventoryOperation,
  createInMemoryInventoryDurableStorage,
  type InMemoryInventoryDurableStorage,
} from "../src/storage-api.js";
import {
  canonicalForwardingStorage,
  createTabletCatalog,
  createTestInventory,
  loosePosition,
  time0,
  time1,
  time2,
  time3,
} from "./test-fixtures.js";

/** Original ReservationScope survivor shapes represented by the Consume32 red. */
type ConsumeShortageShape =
  | "allocated-lost-token"
  | "unallocated-out-of-scope"
  | "unallocated-contending";

/** Real public runtime after one physical loss makes c1 short and leaves c2 allocated. */
interface ConsumeShortageFixture {
  /** Application-facing authority used for the real Consume call. */
  readonly inventory: InventoryOnce;
  /** Reference durable adapter used to inspect atomic publication and replay. */
  readonly storage: InMemoryInventoryDurableStorage;
  /** Frozen catalogue also used by low-level mutation controls. */
  readonly catalog: InventoryCatalog;
}

/** Reproduce one distinct Consume32 survivor shape entirely through public TypeScript. */
async function createConsumeShortageFixture(
  shape: ConsumeShortageShape,
  secondClaimExpiresAtEpochMs?: number
): Promise<ConsumeShortageFixture> {
  const catalog = createTabletCatalog();
  const storage = createInMemoryInventoryDurableStorage();
  let recordedAtEpochMs = time1;
  const inventory = createTestInventory(storage, catalog, {
    /** Expose a mutable durable clock for the recorded-time expiry control. */
    nowEpochMs: () => recordedAtEpochMs,
  });
  await inventory.stock.receiveMany({
    operationId: `consume-shortage:${shape}:receive`,
    occurredAtEpochMs: time0,
    lines: [
      { to: loosePosition("u1"), amount: stockAmount("1", "piece") },
      { to: loosePosition("u2"), amount: stockAmount("1", "piece") },
    ],
  });
  const firstLocations =
    shape === "unallocated-contending" ? ["u1", "u2"] : ["u1"];
  await inventory.reservations.reserve({
    reservationId: "c1",
    operationId: `consume-shortage:${shape}:reserve:c1`,
    itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: firstLocations },
    requested: parseQuantity("1", "piece"),
    createdAtEpochMs: time1,
  });
  await inventory.reservations.reserve({
    reservationId: "c2",
    operationId: `consume-shortage:${shape}:reserve:c2`,
    itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["u2"] },
    requested: parseQuantity("1", "piece"),
    createdAtEpochMs: time1,
    ...(secondClaimExpiresAtEpochMs === undefined
      ? {}
      : { expiresAtEpochMs: secondClaimExpiresAtEpochMs }),
  });
  if (shape === "allocated-lost-token") {
    await inventory.reservations.allocate({
      reservationId: "c1",
      operationId: `consume-shortage:${shape}:allocate:c1`,
      occurredAtEpochMs: time1,
      allocations: [
        {
          position: { ...loosePosition("u1"), itemRevisionId: "item-a-v2" },
          quantity: parseQuantity("1", "piece"),
        },
      ],
    });
  }
  await inventory.reservations.allocate({
    reservationId: "c2",
    operationId: `consume-shortage:${shape}:allocate:c2`,
    occurredAtEpochMs: time1,
    allocations: [
      {
        position: { ...loosePosition("u2"), itemRevisionId: "item-a-v2" },
        quantity: parseQuantity("1", "piece"),
      },
    ],
  });
  await inventory.stock.scrap({
    operationId: `consume-shortage:${shape}:loss:u1`,
    occurredAtEpochMs: time1,
    from: loosePosition("u1"),
    amount: stockAmount("1", "piece"),
    reason: "The formal u1 token was physically lost.",
  });
  if (secondClaimExpiresAtEpochMs === undefined) {
    expect(
      (await inventory.read.reservationFeasibility(time1)).status
    ).toBe(InventoryReservationFeasibilityStatus.Shortage);
  }
  recordedAtEpochMs = time3;
  return { inventory, storage, catalog };
}

/** Create an item whose independently measured weight is its reservation axis. */
function createWeightReservationCatalog(): InventoryCatalog {
  const item = defineInventoryItem({
    itemId: "weight-item",
    revisionId: "weight-item-v1",
    primaryAxis: {
      axisId: "pieces",
      role: InventoryMeasurementAxisRole.Primary,
      unit: unitCode("piece"),
      requirement: InventoryMeasurementRequirement.Required,
    },
    independentAxes: [
      {
        axisId: "weight",
        role: InventoryMeasurementAxisRole.Independent,
        unit: unitCode("kg"),
        requirement: InventoryMeasurementRequirement.Required,
      },
    ],
    reservationAxisId: "weight",
    tracking: {
      lot: InventoryTrackingRequirement.Forbidden,
      serial: InventoryTrackingRequirement.Forbidden,
    },
    qualifiedDimensions: [],
  });
  return defineInventoryCatalog({
    itemRevisions: [item],
    activeItemRevisionIds: { "weight-item": "weight-item-v1" },
    packagingRevisions: [],
  });
}

describe("reservation consumption through an existing shortage", () => {
  it.each([false, true])("records exact known frozen amounts when allocated stock is short (canonical=%s)", async (canonical) => {
    const item = defineInventoryItem({
      ...createWeightReservationCatalog().activeItem("weight-item"),
      reservationAxisId: "pieces",
    });
    const packaging = defineInventoryPackaging({
      revisionId: "fixed-measured-box", itemId: item.itemId, itemRevisionId: item.revisionId, packageUnit: unitCode("box"),
      fixedContents: inventoryMeasurementVector(
        { axisId: "pieces", quantity: parseQuantity("5", "piece") },
        [{ axisId: "weight", quantity: parseQuantity("1.25", "kg") }],
      ),
    }, item);
    const measuredCatalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId }, packagingRevisions: [packaging],
    });
    for (const [shape, remaining] of [["scalar", -1], ["scalar", 0], ["scalar", 1], ["scalar", 2],
      ["fixed", -1], ["fixed", 0], ["fixed", 1], ["fixed", 2], ["unfixed", 1]] as const) {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const catalog = shape === "scalar" ? createTabletCatalog() : measuredCatalog;
      const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
      const sourceNodeId = "source";
      const source = shape === "scalar"
        ? { ...loosePosition(sourceNodeId), itemRevisionId: "item-a-v2" }
        : { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: sourceNodeId,
          ...(shape === "fixed" ? { packagingRevisionId: packaging.revisionId } : {}) };
      /** Build the reported amount using the scenario's physical unit. */
      const amount = (count: number) => {
        if (shape === "fixed") return packageAmount(count, packaging.revisionId);
        if (shape === "scalar") return stockAmount(String(count), "piece");
        return measuredStockAmount(String(count), "piece", [{ axisId: "weight", value: String(count), unit: "kg" }]);
      };
      const pieces = shape === "fixed" ? 5 : 1;
      await inventory.stock.receive({ operationId: "receive", occurredAtEpochMs: time0, to: source, amount: amount(3) });
      const reservationId = "frozen";
      const requested = parseQuantity(String(2 * pieces), "piece");
      await inventory.reservations.reserve({
        reservationId, operationId: "reserve", itemRevisionId: source.itemRevisionId,
        selector: { itemId: source.itemId, placementNodeIds: [sourceNodeId] }, requested, createdAtEpochMs: time1,
      });
      await inventory.reservations.allocate({
        reservationId, operationId: "allocate", occurredAtEpochMs: time1,
        allocations: [{ position: source, quantity: requested }],
      });
      await inventory.stock.issue({
        operationId: "prior-issue", occurredAtEpochMs: time2, from: source, amount: amount(3 - remaining),
      });
      const before = (await inventory.read.world()).revision;
      const command = { reservationId, operationId: "consume", occurredAtEpochMs: time2 + 1 };
      if (remaining < 2) {
        const strict = createTestInventory(storage, catalog);
        const rejected = shape === "unfixed"
          ? strict.reservations.consume({ ...command, fulfillment: [{ from: source, amount: amount(2) }] })
          : strict.reservations.consumeAllocated(command);
        await expect(rejected).rejects.toThrow();
        expect(await backing.readOperation(command.operationId)).toBeUndefined();
        expect((await strict.read.world()).revision).toBe(before);
      }
      if (shape === "unfixed") {
        await expect(inventory.reservations.consumeAllocated(command)).rejects.toThrow("exceeds current stock");
        expect(await backing.readOperation(command.operationId)).toBeUndefined();
        expect((await inventory.read.world()).revision).toBe(before);
      }
      /** Use explicit measurement only for the row whose shortage has an unfixed axis. */
      const consume = () => shape === "unfixed"
        ? inventory.reservations.consume({ ...command, fulfillment: [{ from: source, amount: amount(2) }] })
        : inventory.reservations.consumeAllocated(command);
      const consumed = await consume();
      expect(consumed.reservation.status).toBe(InventoryReservationStatus.Consumed);
      expect(consumed.event?.stockEffects).toHaveLength(1);
      expect(consumed.event?.stockEffects[0]?.position).toEqual(source);
      const delta = consumed.event?.stockEffects[0]?.measurementsDelta;
      expect(delta?.primary.quantity).toEqual(parseQuantity(String(-2 * pieces), "piece"));
      if (shape !== "scalar") {
        expect(delta?.independent[0]?.quantity).toEqual(parseQuantity(shape === "fixed" ? "-2.50" : "-2", "kg"));
      }
      const [signed] = await inventory.read.positions({ itemId: source.itemId, placementNodeIds: [sourceNodeId] });
      if (remaining === 2) expect(signed).toBeUndefined();
      else {
        expect(signed?.measurements.primary.quantity).toEqual(parseQuantity(String((remaining - 2) * pieces), "piece"));
        if (shape !== "scalar") {
          expect(signed?.measurements.independent[0]?.quantity).toEqual(parseQuantity(
            shape === "fixed" ? ((remaining - 2) * 1.25).toFixed(2) : String(remaining - 2), "kg"
          ));
        }
      }
      expect(await consume()).toEqual({ ...consumed, replayed: true });
      expect((await inventory.read.world()).revision).toBe(before + 1);
    }
  });

  it("uses only one feasibility calculation for an ordinary feasible consume", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "consume-feasible:receive", occurredAtEpochMs: time0,
      to: loosePosition("u1"), amount: stockAmount("1", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "c1", operationId: "consume-feasible:reserve",
      itemRevisionId: "item-a-v2", selector: { itemId: "item-a" },
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
    });
    await inventory.reservations.allocate({
      reservationId: "c1", operationId: "consume-feasible:allocate", occurredAtEpochMs: time1,
      allocations: [{ position: { ...loosePosition("u1"), itemRevisionId: "item-a-v2" },
        quantity: parseQuantity("1", "piece") }],
    });
    // Count the exact solver calls without substituting a fake result.
    const inspector = vi.spyOn(reservationSemantics, "inspectWorkingInventoryReservationFeasibility");
    const publicInspector = vi.spyOn(reservationSemantics, "inspectInventoryReservationFeasibility");
    const assertion = vi.spyOn(reservationSemantics, "assertInventoryReservationsFeasible");
    try {
      await inventory.reservations.consumeAllocated({
        reservationId: "c1", operationId: "consume-feasible:consume", occurredAtEpochMs: time2,
      });
      expect(inspector).toHaveBeenCalledTimes(1);
      expect(publicInspector).not.toHaveBeenCalled();
      expect(assertion).not.toHaveBeenCalled();
    } finally {
      inspector.mockRestore();
      publicInspector.mockRestore();
      assertion.mockRestore();
    }
  });

  it("keeps distinct revision-scoped shortages separate for the same item and axis", async () => {
    const inventory = createTestInventory();
    // Each receipt must select its exact revision at the public command boundary.
    const revisions = ["item-a-v1", "item-a-v2"];
    for (const [index, revision] of revisions.entries()) {
      const location = `lost-${index}`;
      await inventory.stock.receive({
        operationId: `revision-group:receive:${index}`, occurredAtEpochMs: time0,
        to: loosePosition(location), amount: stockAmount("1", "piece"),
        itemRevisionId: revision,
      });
      await inventory.reservations.reserve({
        reservationId: `short-${index}`, operationId: `revision-group:reserve:${index}`,
        itemRevisionId: revision,
        selector: { itemId: "item-a", itemRevisionIds: [revision], placementNodeIds: [location] },
        requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
      });
    }
    await inventory.stock.receive({
      operationId: "revision-group:receive:consume", occurredAtEpochMs: time1,
      to: loosePosition("u2"), amount: stockAmount("1", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "consume", operationId: "revision-group:reserve:consume",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", itemRevisionIds: ["item-a-v2"], placementNodeIds: ["u2"] },
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
    });
    await inventory.reservations.allocate({
      reservationId: "consume", operationId: "revision-group:allocate", occurredAtEpochMs: time1,
      allocations: [{ position: { ...loosePosition("u2"), itemRevisionId: "item-a-v2" },
        quantity: parseQuantity("1", "piece") }],
    });
    for (const [index, revision] of revisions.entries()) {
      await inventory.stock.scrap({
        operationId: `revision-group:loss:${index}`, occurredAtEpochMs: time2,
        from: loosePosition(`lost-${index}`), itemRevisionId: revision,
        amount: stockAmount("1", "piece"), reason: "Physical loss in this revision scope.",
      });
    }
    await inventory.reservations.consumeAllocated({
      reservationId: "consume", operationId: "revision-group:consume", occurredAtEpochMs: time2,
    });
    const report = await inventory.read.reservationFeasibility(time2);
    expect(report.groups).toHaveLength(2);
    expect(report.groups.map((group) => ({ ids: group.reservationIds, shortage: group.shortage })))
      .toEqual([
        { ids: ["short-0"], shortage: parseQuantity("1", "piece") },
        { ids: ["short-1"], shortage: parseQuantity("1", "piece") },
      ]);
  });

  it("accepts all three distinct Consume32 survivor shapes and freezes retry intent", async () => {
    const shapes: readonly ConsumeShortageShape[] = [
      "allocated-lost-token",
      "unallocated-out-of-scope",
      "unallocated-contending",
    ];
    for (const shape of shapes) {
      const { inventory } = await createConsumeShortageFixture(shape);
      const command = {
        reservationId: "c2",
        operationId: `consume-shortage:${shape}:consume:c2`,
        occurredAtEpochMs: time1,
      };
      const consumed = await inventory.reservations.consumeAllocated(command);
      const after = await inventory.read.world();

      expect(consumed).toMatchObject({
        replayed: false,
        reservation: {
          reservationId: "c2",
          status: InventoryReservationStatus.Consumed,
        },
        event: { kind: InventoryEventKind.Issue },
      });
      expect(consumed.event?.stockEffects).toHaveLength(1);
      expect(consumed.event?.stockEffects[0]).toMatchObject({
        measurementsDelta: { primary: { quantity: { amountMinor: -1 } } },
        metadata: { reservationId: "c2" },
      });
      expect(
        (await inventory.read.reservationFeasibility(time1)).groups[0]
      ).toMatchObject({
        reservationIds: ["c1"],
        shortage: { amountMinor: 1, unit: "piece" },
      });

      const replayed = await inventory.reservations.consumeAllocated(command);
      expect(replayed).toEqual({ ...consumed, replayed: true });
      expect(await inventory.read.world()).toEqual(after);
      await expect(
        inventory.reservations.consumeAllocated({
          ...command,
          occurredAtEpochMs: time2,
        })
      ).rejects.toThrow("retried with changed intent");
    }
  });

  it("atomically consumes every line of a multi-position allocation without worsening shortage", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receiveMany({
      operationId: "consume-shortage:many:receive",
      occurredAtEpochMs: time0,
      lines: ["u1", "u2", "u3"].map(
        /** Give every formal token one exact piece. */
        (placementNodeId) => ({
          to: loosePosition(placementNodeId),
          amount: stockAmount("1", "piece"),
        })
      ),
    });
    await inventory.reservations.reserve({
      reservationId: "c1",
      operationId: "consume-shortage:many:reserve:c1",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["u1"] },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.reserve({
      reservationId: "c2",
      operationId: "consume-shortage:many:reserve:c2",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["u2", "u3"] },
      requested: parseQuantity("2", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.allocate({
      reservationId: "c2",
      operationId: "consume-shortage:many:allocate:c2",
      occurredAtEpochMs: time1,
      allocations: ["u2", "u3"].map(
        /** Bind each half of c2's exact request to one token. */
        (placementNodeId) => ({
          position: {
            ...loosePosition(placementNodeId),
            itemRevisionId: "item-a-v2",
          },
          quantity: parseQuantity("1", "piece"),
        })
      ),
    });
    await inventory.stock.scrap({
      operationId: "consume-shortage:many:loss:u1",
      occurredAtEpochMs: time2,
      from: loosePosition("u1"),
      amount: stockAmount("1", "piece"),
      reason: "The only stock eligible for c1 was lost.",
    });

    const consumed = await inventory.reservations.consumeAllocated({
      reservationId: "c2",
      operationId: "consume-shortage:many:consume:c2",
      occurredAtEpochMs: time2,
    });

    expect(consumed.event?.stockEffects).toHaveLength(2);
    expect(
      (await inventory.read.reservationFeasibility(time2)).groups[0]
    ).toMatchObject({ reservationIds: ["c1"], shortage: { amountMinor: 1 } });
  });

  it("uses exact independent reservation-axis quantities in the same closure rule", async () => {
    const catalog = createWeightReservationCatalog();
    const inventory = createTestInventory(undefined, catalog);
    /** Build one exact loose position for the independent-axis fixture. */
    const position = (placementNodeId: string) => ({
      itemId: "weight-item",
      itemRevisionId: "weight-item-v1",
      placementNodeId,
    });
    const amount = measuredStockAmount("1", "piece", [
      { axisId: "weight", value: "1.25", unit: "kg" },
    ]);
    await inventory.stock.receiveMany({
      operationId: "consume-shortage:weight:receive",
      occurredAtEpochMs: time0,
      lines: [
        { to: position("u1"), amount },
        { to: position("u2"), amount },
      ],
    });
    const claims: readonly ("c1" | "c2")[] = ["c1", "c2"];
    for (const claim of claims) {
      const placementNodeId = claim === "c1" ? "u1" : "u2";
      await inventory.reservations.reserve({
        reservationId: claim,
        operationId: `consume-shortage:weight:reserve:${claim}`,
        itemRevisionId: "weight-item-v1",
        selector: { itemId: "weight-item", placementNodeIds: [placementNodeId] },
        requested: parseQuantity("1.25", "kg"),
        createdAtEpochMs: time1,
      });
      await inventory.reservations.allocate({
        reservationId: claim,
        operationId: `consume-shortage:weight:allocate:${claim}`,
        occurredAtEpochMs: time1,
        allocations: [
          { position: position(placementNodeId), quantity: parseQuantity("1.25", "kg") },
        ],
      });
    }
    await inventory.stock.scrap({
      operationId: "consume-shortage:weight:loss:u1",
      occurredAtEpochMs: time2,
      from: position("u1"),
      amount,
      reason: "The independently measured u1 stock was lost.",
    });

    const consumed = await inventory.reservations.consume({
      reservationId: "c2",
      operationId: "consume-shortage:weight:consume:c2",
      occurredAtEpochMs: time2,
      fulfillment: [{ from: position("u2"), amount }],
    });

    expect(consumed.event?.stockEffects[0]?.measurementsDelta.independent[0])
      .toMatchObject({
        axisId: "weight",
        quantity: { amountMinor: -125, decimals: 2, unit: "kg" },
      });
    expect(
      (await inventory.read.reservationFeasibility(time2)).groups[0]?.shortage
    ).toMatchObject({ amountMinor: 125, decimals: 2, unit: "kg" });
  });

  it("rejects backdated consumption when record-time expiry makes surviving shortage worse", async () => {
    const { inventory, storage } = await createConsumeShortageFixture(
      "unallocated-contending",
      time2
    );
    const before = await inventory.read.world();
    expect(
      (await inventory.read.reservationFeasibility(time3)).status
    ).toBe(InventoryReservationFeasibilityStatus.Feasible);

    await expect(
      inventory.reservations.consumeAllocated({
        reservationId: "c2",
        operationId: "consume-shortage:expired-at-record-time",
        occurredAtEpochMs: time1,
      })
    ).rejects.toThrow("cannot all be fulfilled simultaneously");

    expect(await inventory.read.world()).toEqual(before);
    expect(
      await storage.readOperation("consume-shortage:expired-at-record-time")
    ).toBeUndefined();
  });

  it("rejects a Consume delta whose claimed event is not its same-operation Issue", async () => {
    const { inventory, storage, catalog } =
      await createConsumeShortageFixture("unallocated-out-of-scope");
    const before = await inventory.read.world();
    const operationId = "consume-shortage:forged-event-link";

    await expect(
      commitInventoryOperation({
        catalog,
        storage,
        operationId,
        intentFingerprint: "consume-shortage:forged-event-link:v1",
        clock: { nowEpochMs: () => time3 },
        deficitPolicy: InventoryDeficitPolicy.Reject,
        /** Pair one real Issue with a Consume row that names another event. */
        plan: ({ world }) => ({
          event: createInventoryIssueEvent({
            catalog,
            operationId,
            occurredAtEpochMs: time2,
            from: loosePosition("u2"),
            amount: stockAmount("1", "piece"),
            metadata: { reservationId: "c2" },
          }),
          reservationResult: markInventoryReservationConsumed({
            book: world.reservations,
            operationId,
            reservationId: "c2",
            consumptionEventId: "different-consumption-event",
            occurredAtEpochMs: time2,
          }),
          reservationId: "c2",
        }),
      })
    ).rejects.toThrow("exact same-operation Issue event");

    expect(await inventory.read.world()).toEqual(before);
    expect(await storage.readOperation(operationId)).toBeUndefined();
  });

  it("accepts a Consume lifecycle snapshot with equivalent reservation key order", async () => {
    const { storage, catalog } =
      await createConsumeShortageFixture("unallocated-out-of-scope");
    const operationId = "consume-shortage:reordered-reservation-after";

    await expect(
      commitInventoryOperation({
        catalog,
        storage,
        operationId,
        intentFingerprint: "consume-shortage:reordered-reservation-after:v1",
        clock: { nowEpochMs: () => time3 },
        deficitPolicy: InventoryDeficitPolicy.Reject,
        /** Materialize the retained lifecycle snapshot independently with reversed field insertion order. */
        plan: ({ world }) => {
          const allocated = world.reservations.reservations.c2?.allocations[0];
          if (allocated === undefined) {
            throw new Error("Reordered lifecycle fixture lost its frozen allocation.");
          }
          const issue = createInventoryIssueEvent({
            catalog,
            operationId,
            occurredAtEpochMs: time2,
            from: allocated.position,
            amount: stockAmount("1", "piece"),
            metadata: { reservationId: "c2" },
          });
          const event = {
            ...issue,
            stockEffects: issue.stockEffects.map((effect) => ({
              ...effect,
              metadata: { reservationId: "c2" },
            })),
          };
          const consumed = markInventoryReservationConsumed({
            book: world.reservations,
            operationId,
            reservationId: "c2",
            consumptionEventId: inventoryEventIdForOperation(operationId),
            occurredAtEpochMs: time2,
          });
          const operation = consumed.book.operations[operationId];
          if (operation === undefined) {
            throw new Error("Reordered lifecycle fixture lost its Consume operation.");
          }
          const retained = operation.reservationAfter;
          const reservationAfter = {
            ...(retained.consumptionEventId === undefined
              ? {}
              : { consumptionEventId: retained.consumptionEventId }),
            lastChangedAtEpochMs: retained.lastChangedAtEpochMs,
            ...(retained.statusAtEpochMs === undefined ? {} : { statusAtEpochMs: retained.statusAtEpochMs }),
            allocations: retained.allocations,
            status: retained.status,
            ...(retained.metadata === undefined ? {} : { metadata: retained.metadata }),
            ...(retained.actorId === undefined ? {} : { actorId: retained.actorId }),
            ...(retained.sourceReference === undefined
              ? {}
              : { sourceReference: retained.sourceReference }),
            ...(retained.allowExpiredStock === undefined
              ? {}
              : { allowExpiredStock: retained.allowExpiredStock }),
            ...(retained.expiresAtEpochMs === undefined ? {} : { expiresAtEpochMs: retained.expiresAtEpochMs }),
            createdAtEpochMs: retained.createdAtEpochMs,
            requested: retained.requested,
            selector: retained.selector,
            itemRevisionId: retained.itemRevisionId,
            operationId: retained.operationId,
            reservationId: retained.reservationId,
          };
          return {
            event,
            reservationResult: {
              ...consumed,
              book: {
                ...consumed.book,
                operations: {
                  ...consumed.book.operations,
                  [operationId]: { ...operation, reservationAfter },
                },
              },
            },
            reservationId: "c2",
          };
        },
      })
    ).resolves.toMatchObject({ replayed: false });
  });

  it("rejects a Consume operation whose retained reservationAfter differs from its row", async () => {
    const { inventory, storage, catalog } =
      await createConsumeShortageFixture("unallocated-out-of-scope");
    const before = await inventory.read.world();
    const operationId = "consume-shortage:forged-reservation-after";

    await expect(
      commitInventoryOperation({
        catalog,
        storage,
        operationId,
        intentFingerprint: "consume-shortage:forged-reservation-after:v1",
        clock: { nowEpochMs: () => time3 },
        deficitPolicy: InventoryDeficitPolicy.Reject,
        /** Preserve the visible row while corrupting its append-only lifecycle snapshot. */
        plan: ({ world }) => {
          const event = createInventoryIssueEvent({
            catalog,
            operationId,
            occurredAtEpochMs: time2,
            from: loosePosition("u2"),
            amount: stockAmount("1", "piece"),
            metadata: { reservationId: "c2" },
          });
          const consumed = markInventoryReservationConsumed({
            book: world.reservations,
            operationId,
            reservationId: "c2",
            consumptionEventId: inventoryEventIdForOperation(operationId),
            occurredAtEpochMs: time2,
          });
          const operation = consumed.book.operations[operationId];
          if (operation === undefined) {
            throw new Error("Forged lifecycle fixture lost its Consume operation.");
          }
          return {
            event,
            reservationResult: {
              ...consumed,
              book: {
                ...consumed.book,
                operations: {
                  ...consumed.book.operations,
                  [operationId]: {
                    ...operation,
                    reservationAfter: {
                      ...operation.reservationAfter,
                      lastChangedAtEpochMs: time1,
                    },
                  },
                },
              },
            },
            reservationId: "c2",
          };
        },
      })
    ).rejects.toThrow("exact lifecycle evidence");

    expect(await inventory.read.world()).toEqual(before);
    expect(await storage.readOperation(operationId)).toBeUndefined();
  });
});
