import { describe, expect, it, vi } from "vitest";
import {
  defineScalarInventoryItem,
  extendInventoryCatalog,
  InventoryDeficitPolicy,
  InventoryReservationFeasibilityStatus,
  parseQuantity,
  stockAmount,
} from "../src/index.js";
import { createInMemoryInventoryDurableStorage } from "../src/storage.js";
import {
  createTabletCatalog,
  createTestInventory,
  loosePosition,
  time0,
  time1,
  time2,
  time3,
} from "./test-fixtures.js";

/** Build two disjoint physical item families under the same warehouse catalogue. */
function twoItemCatalog() {
  return extendInventoryCatalog({
    catalog: createTabletCatalog(),
    itemRevisions: [
      defineScalarInventoryItem({
        itemId: "item-b",
        revisionId: "item-b-v1",
        unit: "piece",
        axisId: "pieces",
      }),
    ],
    activeItemRevisionIds: { "item-b": "item-b-v1" },
  });
}

/** Separate item B from normal item A commands without aliasing catalogue revisions. */
const itemBPosition = {
  itemId: "item-b",
  placementNodeId: "b-source",
} as const;

describe("segmented writes with unrelated reservation/count scopes", () => {
  it.each([InventoryDeficitPolicy.Reject, InventoryDeficitPolicy.Record])(
    "publishes affected and unrelated transfers with live claims under %s",
    async (deficitPolicy) => {
      const storage = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(storage, twoItemCatalog(), undefined, deficitPolicy);
      const sourceA = loosePosition("a-source");
      for (const [operationId, to] of [["receive-a", sourceA], ["receive-b", itemBPosition]] as const) {
        await inventory.stock.receive({
          operationId, to, occurredAtEpochMs: time0, amount: stockAmount("2", "piece"),
        });
      }
      await inventory.reservations.reserve({
        reservationId: "claim-b", operationId: "create-claim-b",
        itemRevisionId: "item-b-v1",
        selector: { itemId: "item-b", placementNodeIds: ["b-source"] },
        requested: parseQuantity("2", "piece"), createdAtEpochMs: time1,
      });
      const before = storage.readPositionSegment().revision();
      const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(
        new Error("Physical movement invoked whole-world fallback."),
      );
      /** The command moves both items atomically while making only B's claim short. */
      const command = {
        operationId: "two-item-transfer",
        occurredAtEpochMs: time2,
        lines: [
          {
            from: sourceA, toPlacementNodeId: "a-destination",
            amount: stockAmount("1", "piece"),
          },
          {
            from: itemBPosition, toPlacementNodeId: "b-destination",
            amount: stockAmount("1", "piece"),
          },
        ],
      };
      try {
        /** Read every row at each placement to verify the exact routes on publication and replay. */
        const rows = () => {
          const segment = storage.readPositionSegment();
          return ["a-source", "b-source", "a-destination", "b-destination"].map(
            (nodeId) => segment.positionsByPlacement(nodeId).map(({ key, measurements }) => [
              key, measurements.primary.quantity,
            ])
          );
        };
        const segment = storage.readPositionSegment();
        const keyA = segment.positionsByPlacement("a-source")[0]?.key;
        const keyB = segment.positionsByPlacement("b-source")[0]?.key;
        if (keyA === undefined || keyB === undefined) throw new Error("Expected both original transfer identities.");
        const moved = await inventory.stock.transferMany(command);
        expect(moved.replayed).toBe(false);
        expect(storage.readPositionSegment().revision()).toBe(before + 1);
        const one = parseQuantity("1", "piece");
        const expected = [
          [[keyA, one]], [[keyB, one]],
          [[{ ...keyA, placementNodeId: "a-destination" }, one]],
          [[{ ...keyB, placementNodeId: "b-destination" }, one]],
        ];
        expect(rows()).toEqual(expected);
        expect(await inventory.stock.transferMany(command)).toEqual({ ...moved, replayed: true });
        expect(rows()).toEqual(expected);
        expect(readWorld).not.toHaveBeenCalled();
        expect(storage.readPositionSegment().revision()).toBe(before + 1);
      } finally {
        readWorld.mockRestore();
      }

      const report = await inventory.read.reservationFeasibility();
      expect(report.status).toBe(InventoryReservationFeasibilityStatus.Shortage);
      expect(report.groups[0]).toMatchObject({
        reservationIds: ["claim-b"], shortage: parseQuantity("1", "piece"),
      });
    },
  );

  it("keeps an unrelated item B count snapshot from forcing item A through whole-world publication", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, twoItemCatalog());
    await inventory.stock.receive({
      operationId: "unrelated-count-a-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("a-source"),
      amount: stockAmount("2", "piece"),
    });
    await inventory.stock.receive({
      operationId: "unrelated-count-b-receive",
      occurredAtEpochMs: time0,
      to: itemBPosition,
      amount: stockAmount("2", "piece"),
    });
    await inventory.counts.start({
      countId: "item-b-cycle-count",
      operationId: "item-b-cycle-count-start",
      selector: { itemId: "item-b" },
      startedAtEpochMs: time1,
    });
    const before = storage.readPositionSegment().revision();
    const readWorld = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
      throw new Error("Unrelated item A transfer invoked whole-world count fallback.");
    });
    try {
      const moved = await inventory.stock.transfer({
        operationId: "unrelated-count-a-move",
        occurredAtEpochMs: time2,
        from: loosePosition("a-source"),
        toPlacementNodeId: "a-destination",
        amount: stockAmount("1", "piece"),
      });
      expect(moved.replayed).toBe(false);
      expect(readWorld).not.toHaveBeenCalled();
      expect(storage.readPositionSegment().revision()).toBe(before + 1);
    } finally {
      readWorld.mockRestore();
    }
    const canonical = await storage.readWorld();
    expect(canonical.revision).toBe(before + 1);
  });
  /** A stock-only canonical publication must not reread unchanged archived claim/count books. */
  it("does not rescan retained claim and count books for canonical stock-only publication", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "scope-archive-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("3", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "scope-archive-reservation",
      operationId: "scope-archive-reserve",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.release({
      operationId: "scope-archive-release",
      reservationId: "scope-archive-reservation",
      occurredAtEpochMs: time2,
    });
    await inventory.counts.start({
      operationId: "scope-archive-count-start",
      countId: "scope-archive-count",
      selector: { itemId: "item-a" },
      startedAtEpochMs: time1,
    });
    await inventory.counts.abandon({
      operationId: "scope-archive-count-abandon",
      countId: "scope-archive-count",
      occurredAtEpochMs: time2,
      reason: "Physical count discontinued.",
    });

    const before = await storage.readWorld();
    const reservationRows = before.reservations.reservations;
    const countRows = before.counts.counts;
    let reservationScans = 0;
    let countScans = 0;
    const originalValues = Object.values;
    const spy = vi.spyOn(Object, "values").mockImplementation((record) => {
      if (record === reservationRows) reservationScans += 1;
      if (record === countRows) countScans += 1;
      return originalValues(record);
    });
    try {
      // Scrap is a canonical command, but it changes no reservation/count row.
      await inventory.stock.scrap({
        operationId: "scope-archive-canonical-scrap",
        occurredAtEpochMs: time3,
        from: loosePosition("store"),
        amount: stockAmount("1", "piece"),
        reason: "Damaged item.",
      });
    } finally {
      spy.mockRestore();
    }
    expect({ reservationScans, countScans }).toEqual({
      reservationScans: 0,
      countScans: 0,
    });
    expect((await inventory.read.positions({ itemId: "item-a" }))[0]
      ?.measurements.primary.quantity.amountMinor).toBe(2);
  });

  it("keeps signed Record effects visible in indexed and materialized reads", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(
      new Error("A signed exact issue invoked whole-world fallback."),
    );
    /** The signed stock read must succeed through the segmented index. */
    let indexed: Awaited<ReturnType<typeof inventory.read.positions>>;
    try {
      await inventory.stock.issue({
        operationId: "exact-short-issue", occurredAtEpochMs: time0,
        from: loosePosition("store"), amount: stockAmount("2", "piece"),
      });
      indexed = await inventory.read.positions({ itemId: "item-a" });
      expect(readWorld).not.toHaveBeenCalled();
    } finally {
      readWorld.mockRestore();
    }
    expect(indexed).toHaveLength(1);
    expect(indexed[0]?.key).toEqual({ ...loosePosition("store"), itemRevisionId: "item-a-v2" });
    expect(indexed[0]?.measurements.primary.quantity).toEqual(parseQuantity("-2", "piece"));
    const world = await storage.readWorld();
    expect(Object.values(world.projection.positions)).toEqual(indexed);
  });

  it("does not let a released historical reservation permanently disable the item fast path", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "released-claim-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "released-claim",
      operationId: "released-claim-create",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.release({
      operationId: "released-claim-close",
      reservationId: "released-claim",
      occurredAtEpochMs: time2,
    });
    const readWorld = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
      throw new Error("Released historical claim forced whole-world publication.");
    });
    try {
      const moved = await inventory.stock.transfer({
        operationId: "released-claim-post-close-move",
        occurredAtEpochMs: time3,
        from: loosePosition("store"),
        toPlacementNodeId: "room",
        amount: stockAmount("1", "piece"),
      });
      expect(moved.replayed).toBe(false);
      expect(readWorld).not.toHaveBeenCalled();
    } finally {
      readWorld.mockRestore();
    }
    expect(
      (await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["room"] }))[0]
        ?.measurements.primary.quantity.amountMinor
    ).toBe(1);
  });

  it("does not let an abandoned historical count permanently disable the item fast path", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "abandoned-count-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    await inventory.counts.start({
      operationId: "abandoned-count-create",
      countId: "abandoned-count",
      selector: { itemId: "item-a" },
      startedAtEpochMs: time1,
    });
    await inventory.counts.abandon({
      operationId: "abandoned-count-close",
      countId: "abandoned-count",
      occurredAtEpochMs: time2,
      reason: "The physical count was abandoned.",
    });
    const readWorld = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
      throw new Error("Abandoned historical count forced whole-world publication.");
    });
    try {
      const moved = await inventory.stock.transfer({
        operationId: "abandoned-count-post-close-move",
        occurredAtEpochMs: time3,
        from: loosePosition("store"),
        toPlacementNodeId: "room",
        amount: stockAmount("1", "piece"),
      });
      expect(moved.replayed).toBe(false);
      expect(readWorld).not.toHaveBeenCalled();
    } finally {
      readWorld.mockRestore();
    }
  });

});
