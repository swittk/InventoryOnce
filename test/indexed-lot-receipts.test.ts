import { describe, expect, it, vi } from "vitest";
import { stockAmount } from "../src/index.js";
import { createInMemoryInventoryDurableStorage, InventoryStorageWriteStage, repairInventoryDurableOperations } from "../src/storage-api.js";
import { createTestInventory, loosePosition, time0, time1, time2 } from "./test-fixtures.js";

describe("indexed receipts with lot definitions", () => {
  it("publishes a new expiry, repeated assertion and exact retry without reading the world", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Lot receipt requested the complete world."));
    const command = { operationId: "receipt", occurredAtEpochMs: time0, to: loosePosition("store", { lotId: "original-lot" }), amount: stockAmount("2", "piece"), lot: { expiresAtEpochMs: time2 } };
    const first = await inventory.stock.receive(command);
    expect(first.event.lotDefinitions?.[0]).toMatchObject({ itemId: "item-a", lotId: "original-lot", expiresAtEpochMs: time2 });
    expect((await inventory.stock.receive(command)).replayed).toBe(true);
    await inventory.stock.receive({ ...command, operationId: "second", amount: stockAmount("3", "piece") });
    const pool = await storage.readSegmentedStockPool({ selector: { itemId: "item-a", placementNodeIds: ["store"] }, itemRevisionId: "item-a-v2", reservationAtEpochMs: time1 });
    expect(pool.positions[0]?.effectiveUseByEpochMs).toBe(time2);
    expect(pool.positions[0]?.position.measurements.primary.quantity.amountMinor).toBe(5);
    await expect(inventory.stock.receive({ ...command, operationId: "conflict", lot: { expiresAtEpochMs: time2 + 1 } })).rejects.toThrow("different metadata");
    expect(await storage.readOperation("conflict")).toBeUndefined();
    expect(world).not.toHaveBeenCalled();
    world.mockRestore();
    const materialized = await storage.readWorld();
    expect(materialized.projection.lots[JSON.stringify(["item-a", "original-lot"])]?.rootEventId).toBe(first.event.eventId);
  });
  it.each([
    [InventoryStorageWriteStage.Begin, "after", false],
    [InventoryStorageWriteStage.Projection, "after", false],
    [InventoryStorageWriteStage.Receipt, "after", false],
    [InventoryStorageWriteStage.PublishWorld, "before", false],
    [InventoryStorageWriteStage.PublishWorld, "after", true],
    [InventoryStorageWriteStage.CompactOperation, "before", true],
  ] as const)("repairs lot and stock publication at %s/%s", async (stage, timing, published) => {
    let interrupted = false;
    const storage = createInMemoryInventoryDurableStorage({
      failpoint: (point) => {
        if (!interrupted && point.operationId === "receipt" && point.stage === stage && point.timing === timing) {
          interrupted = true;
          throw new Error("Interrupted lot receipt.");
        }
      },
    });
    const inventory = createTestInventory(storage);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Receipt repair requested the world."));
    const command = {
      operationId: "receipt", occurredAtEpochMs: time0,
      to: loosePosition("store", { lotId: "original-lot" }), amount: stockAmount("2", "piece"),
      lot: { expiresAtEpochMs: time2 },
    };
    await expect(inventory.stock.receive(command)).rejects.toThrow("Interrupted lot receipt.");
    const before = storage.readSegmentedStockPool({ selector: { itemId: "item-a" }, itemRevisionId: "item-a-v2", reservationAtEpochMs: time1 });
    expect(before.positions).toHaveLength(published ? 1 : 0);
    if (published) expect(before.positions[0]?.effectiveUseByEpochMs).toBe(time2);
    expect(storage.readSegmentedStockHead().worldRevision).toBe(published ? 1 : 0);
    await repairInventoryDurableOperations({ storage });
    const result = await createTestInventory(storage).stock.receive(command);
    expect(result.replayed).toBe(true);
    expect(result.receipt.worldRevision).toBe(1);
    const after = storage.readSegmentedStockPool({ selector: { itemId: "item-a" }, itemRevisionId: "item-a-v2", reservationAtEpochMs: time1 });
    expect(after.positions[0]?.position.measurements.primary.quantity.amountMinor).toBe(2);
    expect(after.positions[0]?.effectiveUseByEpochMs).toBe(time2);
    expect(storage.readSegmentedStockHead().recordSequence).toBe(1);
    expect(world).not.toHaveBeenCalled();
  });

  it("validates every lot before publishing a multi-line receipt", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Batch receipt requested the world."));
    await inventory.stock.receive({
      operationId: "first", occurredAtEpochMs: time0,
      to: loosePosition("store", { lotId: "existing" }), amount: stockAmount("2", "piece"), lot: { expiresAtEpochMs: time2 },
    });
    const lines = [
      { to: loosePosition("store", { lotId: "new" }), amount: stockAmount("3", "piece"), lot: { expiresAtEpochMs: time2 } },
      { to: loosePosition("store", { lotId: "existing" }), amount: stockAmount("4", "piece"), lot: { expiresAtEpochMs: time2 + 1 } },
    ];
    await expect(inventory.stock.receiveMany({ operationId: "batch", occurredAtEpochMs: time1, lines })).rejects.toThrow("different metadata");
    expect(await storage.readOperation("batch")).toBeUndefined();
    expect(storage.readSegmentedStockHead().recordSequence).toBe(1);
    expect((await inventory.read.positions({ itemId: "item-a" })).map((row) => row.key.lotId)).toEqual(["existing"]);
    const second = lines[1]!;
    await inventory.stock.receiveMany({ operationId: "batch", occurredAtEpochMs: time1, lines: [lines[0]!, { ...second, lot: { expiresAtEpochMs: time2 } }] });
    const pool = storage.readSegmentedStockPool({ selector: { itemId: "item-a" }, itemRevisionId: "item-a-v2", reservationAtEpochMs: time1 });
    expect(pool.positions.map((row) => [row.position.key.lotId, row.position.measurements.primary.quantity.amountMinor, row.effectiveUseByEpochMs])).toEqual([
      ["existing", 6, time2], ["new", 3, time2],
    ]);
    expect(world).not.toHaveBeenCalled();
  });

  it("retains one lot owner through competing receipts, exact retries and a returned physical identity", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Concurrent receipt requested the world."));
    const command = {
      operationId: "receipt", occurredAtEpochMs: time0,
      to: loosePosition("store", { lotId: "original-lot" }), amount: stockAmount("2", "piece"), lot: { expiresAtEpochMs: time2 },
    };
    const [first, retry] = await Promise.all([inventory.stock.receive(command), inventory.stock.receive(command)]);
    expect(retry.receipt).toEqual(first.receipt);
    await inventory.stock.issue({ operationId: "issue", occurredAtEpochMs: time1, from: command.to, amount: stockAmount("1", "piece") });
    await inventory.stock.receive({ ...command, operationId: "return", occurredAtEpochMs: time1, amount: stockAmount("1", "piece") });
    expect(storage.readSegmentedStockPool({ selector: { itemId: "item-a" }, itemRevisionId: "item-a-v2", reservationAtEpochMs: time1 }).positions[0]?.position.measurements.primary.quantity.amountMinor).toBe(2);
    expect(world).not.toHaveBeenCalled();
    world.mockRestore();
    const materialized = await storage.readWorld();
    expect(materialized.projection.lots[JSON.stringify(["item-a", "original-lot"])]?.rootEventId).toBe(first.event.eventId);
    expect(materialized.projection.lastRecordSequence).toBe(3);
  });

});
