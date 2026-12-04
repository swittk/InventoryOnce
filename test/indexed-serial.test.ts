import { describe, expect, it, vi } from "vitest";
import { stockAmount } from "../src/index.js";
import { createInMemoryInventoryDurableStorage, InventoryStorageWriteStage, repairInventoryDurableOperations } from "../src/storage-api.js";
import { createTestInventory, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

describe("indexed ordinary serialized devices", () => {
  it("receives, transfers, issues and returns the exact serial without reading the world", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Device command requested the complete world."));
    const first = loosePosition("store", { serialId: "DEVICE-1", lotId: "LOT-1" });
    const receipt = { operationId: "receive-device", occurredAtEpochMs: time0, to: first, amount: stockAmount("1", "piece"), lot: { expiresAtEpochMs: time3 } };
    await inventory.stock.receive(receipt);
    await inventory.stock.transfer({ operationId: "move-device", occurredAtEpochMs: time1, from: first, toPlacementNodeId: "room", amount: stockAmount("1", "piece") });
    await inventory.stock.issue({ operationId: "issue-device", occurredAtEpochMs: time2, from: loosePosition("room", { serialId: "DEVICE-1", lotId: "LOT-1" }), amount: stockAmount("1", "piece") });
    expect((await inventory.read.positions({ itemId: "item-a" }))).toHaveLength(0);
    await inventory.stock.receive({ ...receipt, operationId: "return-device", occurredAtEpochMs: time3 });
    expect((await inventory.read.positions({ itemId: "item-a" }))[0]?.key).toMatchObject({ serialId: "DEVICE-1", lotId: "LOT-1", placementNodeId: "store" });
    expect((await inventory.stock.receive(receipt)).replayed).toBe(true);
    expect(storage.readSegmentedStockHead()).toMatchObject({ worldRevision: 4, recordSequence: 4 });
    expect(world).not.toHaveBeenCalled();
  });

  it("rejects a duplicate serial at another lot and placement before freezing either lot or stock", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "original", occurredAtEpochMs: time0, to: loosePosition("store", { serialId: "DEVICE-1" }), amount: stockAmount("1", "piece") });
    const head = storage.readSegmentedStockHead();
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Serial uniqueness requested the complete world."));
    await expect(inventory.stock.receive({
      operationId: "duplicate", occurredAtEpochMs: time1,
      to: loosePosition("other-room", { serialId: "DEVICE-1", lotId: "NEW-LOT" }), amount: stockAmount("1", "piece"),
      lot: { expiresAtEpochMs: time3 },
    })).rejects.toThrow("Active serial");
    expect(await storage.readOperation("duplicate")).toBeUndefined();
    expect(storage.readSegmentedLotDefinition({ itemId: "item-a", lotId: "NEW-LOT" })).toBeUndefined();
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(world).not.toHaveBeenCalled();
  });

  it.each(["0.5", "2"])("rejects a receipt leaving %s units of one active serial", async (quantity) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Serial quantity requested the complete world."));
    await expect(inventory.stock.receive({
      operationId: "invalid-quantity", occurredAtEpochMs: time0,
      to: loosePosition("store", { serialId: "DEVICE-1", lotId: "LOT-1" }), amount: stockAmount(quantity, "piece"), lot: { expiresAtEpochMs: time3 },
    })).rejects.toThrow("Active serial");
    expect(await storage.readOperation("invalid-quantity")).toBeUndefined();
    expect(storage.readSegmentedStockHead().worldRevision).toBe(0);
    expect(world).not.toHaveBeenCalled();
  });

  it("rejects a fractional issue without changing the retained device position", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const position = loosePosition("store", { serialId: "DEVICE-1" });
    await inventory.stock.receive({ operationId: "receive", occurredAtEpochMs: time0, to: position, amount: stockAmount("1", "piece") });
    const head = storage.readSegmentedStockHead();
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Serial issue requested the complete world."));
    await expect(inventory.stock.issue({ operationId: "partial", occurredAtEpochMs: time1, from: position, amount: stockAmount("0.5", "piece") })).rejects.toThrow("Active serial");
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(world).not.toHaveBeenCalled();
  });

  it("repairs an expiry-bearing device receipt with its original lot owner and exact event", async () => {
    let interrupted = false;
    const storage = createInMemoryInventoryDurableStorage({
      /** Interrupt after the device, lot and receipt have become visible together. */
      failpoint: (point) => {
        if (!interrupted && point.operationId === "device" && point.stage === InventoryStorageWriteStage.PublishWorld && point.timing === "after") {
          interrupted = true;
          throw new Error("Interrupted device receipt.");
        }
      },
    });
    const inventory = createTestInventory(storage);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Device repair requested the complete world."));
    const command = { operationId: "device", occurredAtEpochMs: time0, to: loosePosition("store", { serialId: "DEVICE-1", lotId: "LOT-1" }), amount: stockAmount("1", "piece"), lot: { expiresAtEpochMs: time3 } };
    await expect(inventory.stock.receive(command)).rejects.toThrow("Interrupted device receipt.");
    await repairInventoryDurableOperations({ storage });
    const result = await createTestInventory(storage).stock.receive(command);
    expect(result.replayed).toBe(true);
    expect(result.receipt.worldRevision).toBe(1);
    expect(storage.readSegmentedLotDefinition({ itemId: "item-a", lotId: "LOT-1" })?.rootEventId).toBe(result.event.eventId);
    expect(world).not.toHaveBeenCalled();
  });
});
