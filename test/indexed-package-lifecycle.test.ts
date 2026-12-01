import { describe, expect, it, vi } from "vitest";
import { createInventoryOnce, InventoryEventKind, packageAmount, parseQuantity, stockAmount } from "../src/index.js";
import { createInMemoryInventoryDurableStorage, InventoryStorageWriteStage } from "../src/storage-api.js";
import { InventoryDurableOperationState } from "../src/storage.js";
import { clockAt, createTestInventory, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

describe("indexed package lifecycle", () => {
  it("packs and unpacks an exact retained revision without world reads or losing physical provenance", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const clock = { /** Keep the retained record time fixed and observe retry clock reads. */ nowEpochMs: vi.fn(() => time3) };
    const configured = createTestInventory(storage, undefined, clock);
    const from = loosePosition("store", { lotId: "LOT", ownerId: "owner", custodianId: "custodian" });
    await configured.stock.receive({
      operationId: "package-loose", occurredAtEpochMs: time0, to: from,
      itemRevisionId: "item-a-v1", amount: stockAmount("40", "piece"),
    });
    const sourcePool = storage.readSegmentedStockPool({
      selector: { itemId: "item-a", itemRevisionIds: ["item-a-v1"], placementNodeIds: ["store"] },
      itemRevisionId: "item-a-v1", reservationAtEpochMs: time3, physicalOnly: true,
    });
    const sourceAge = sourcePool.positions[0]?.layerStartedAtEpochMs;
    if (sourceAge === undefined) throw new Error("Receipt fixture lost its positive layer origin.");
    expect(sourcePool.positions).toHaveLength(1);
    const before = storage.readSegmentedStockHead();
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Package command read the complete world."));
    const inventory = createInventoryOnce({ storage, clock });
    const packCommand = { operationId: "package-pack", occurredAtEpochMs: time1, from, packagingRevisionId: "item-a-box-20-v1", packageCount: 1 };
    const packed = await inventory.stock.pack(packCommand);
    expect(packed.event.kind).toBe(InventoryEventKind.Pack);
    const packaged = { ...from, packagingRevisionId: "item-a-box-20-v1" };
    const packedPool = storage.readSegmentedStockPool({
      /** Select the live package at its retained revision and exact source bin. */
      selector: {
        /** Keep the selected physical item. */
        itemId: "item-a",
        /** Read the retained v1 stock rather than the newer active revision. */
        itemRevisionIds: ["item-a-v1"],
        /** Inspect the package before it leaves its original bin. */
        placementNodeIds: ["store"],
        /** Exclude the loose remainder from the layer-age observation. */
        packagingRevisionIds: ["item-a-box-20-v1"],
      },
      /** Use the package's retained stock-pool revision. */
      itemRevisionId: "item-a-v1",
      /** Capture policy evidence at the same known record cut. */
      reservationAtEpochMs: time3,
      /** This provenance check needs physical rows only. */
      physicalOnly: true,
    });
    expect(packedPool.positions).toHaveLength(1);
    expect(packedPool.positions[0]?.position.key).toEqual({ ...packaged, itemRevisionId: "item-a-v1" });
    expect(packedPool.positions[0]?.layerStartedAtEpochMs).toBe(sourceAge);
    const unpackCommand = {
      /** Durable identity reused by the exact unpack retry. */
      operationId: "package-unpack",
      /** Physical time at which the retained package is opened. */
      occurredAtEpochMs: time2,
      /** Exact package position carrying its retained packaging revision. */
      from: packaged,
      /** Open one complete retained package. */
      packageCount: 1,
      /** Move the unpacked loose stock into this newly defined bin. */
      toPlacementNodeId: "unpacked-bin",
      /** Publish the destination definition with the same physical event. */
      placementNode: {
        /** The destination is an ordinary physical bin. */
        category: "bin",
        /** Retain the metadata supplied by this unpack operation. */
        metadata: {
          /** Human label attached to the new bin. */
          label: "opened stock",
        },
      },
    };
    const unpacked = await inventory.stock.unpack(unpackCommand);
    expect(unpacked.event.kind).toBe(InventoryEventKind.Unpack);
    const rows = await inventory.read.positions({ itemId: "item-a", itemRevisionIds: ["item-a-v1"] });
    expect(rows).toHaveLength(2);
    const original = rows.find(/** Select the untouched loose remainder. */ (row) => row.key.placementNodeId === "store");
    const arrival = rows.find(/** Select only the loose stock moved by unpacking. */ (row) => row.key.placementNodeId === "unpacked-bin");
    expect(original?.key).toEqual({ ...from, itemRevisionId: "item-a-v1" });
    expect(arrival?.key).toEqual({ ...from, itemRevisionId: "item-a-v1", placementNodeId: "unpacked-bin" });
    expect(original?.measurements.primary.quantity).toEqual(parseQuantity("20", "piece"));
    expect(arrival?.measurements.primary.quantity).toEqual(parseQuantity("20", "piece"));
    expect(await inventory.read.positions({ itemId: "item-a", packagingRevisionIds: ["item-a-box-20-v1"] })).toEqual([]);
    const finalPool = storage.readSegmentedStockPool({
      selector: { itemId: "item-a", itemRevisionIds: ["item-a-v1"] }, itemRevisionId: "item-a-v1",
      reservationAtEpochMs: time3, physicalOnly: true,
    });
    expect(finalPool.positions).toHaveLength(2);
    for (const row of finalPool.positions) expect(row.layerStartedAtEpochMs).toBe(sourceAge);
    expect(await inventory.read.placementNode("unpacked-bin")).toMatchObject({
      definition: { nodeId: "unpacked-bin", ...unpackCommand.placementNode }, rootEventId: unpacked.event.eventId,
    });
    const completed = storage.readSegmentedStockHead();
    expect(completed).toMatchObject({ worldRevision: before.worldRevision + 2, recordSequence: before.recordSequence + 2 });
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => { throw new Error("Package retry read a mutable head."); });
    clock.nowEpochMs.mockClear();
    const fresh = createInventoryOnce({ storage, clock });
    expect(await fresh.stock.pack(packCommand)).toEqual({ ...packed, replayed: true });
    expect(await fresh.stock.unpack(unpackCommand)).toEqual({ ...unpacked, replayed: true });
    await expect(fresh.stock.unpack({ ...unpackCommand, toPlacementNodeId: "changed-bin" })).rejects.toThrow("changed intent");
    expect(head).not.toHaveBeenCalled();
    expect(clock.nowEpochMs).not.toHaveBeenCalled();
    head.mockRestore();
    expect(storage.readSegmentedStockHead()).toEqual(completed);
    expect(world).not.toHaveBeenCalled();
  });

  it("cold-retries a published metadata-bearing unpack with its original stock, node and receipt", async () => {
    /** Keep the one-shot interruption consumed so the cold retry can finish retained work. */
    let interrupted = false;
    const storage = createInMemoryInventoryDurableStorage({
      /** Interrupt once after this unpack's stock and placement metadata become visible together. */
      failpoint: (point) => {
        if (!interrupted && point.operationId === "unpack-interrupted" && point.stage === InventoryStorageWriteStage.PublishWorld && point.timing === "after") {
          interrupted = true;
          throw new Error("Interrupted metadata-bearing unpack.");
        }
      },
    });
    const from = loosePosition("store", { packagingRevisionId: "item-a-box-20-v1" });
    await createTestInventory(storage).stock.receive({
      operationId: "package-intact", occurredAtEpochMs: time0, to: from,
      amount: packageAmount(1, "item-a-box-20-v1"),
    });
    const before = storage.readSegmentedStockHead();
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Package repair read the complete world."));
    const inventory = createInventoryOnce({ storage, clock: clockAt() });
    const command = {
      /** Durable identity shared by the interrupted publication and cold retry. */
      operationId: "unpack-interrupted",
      /** Retain the original physical opening time during repair. */
      occurredAtEpochMs: time1,
      /** Name the intact source package and its retained packaging revision. */
      from,
      /** Open exactly one complete package. */
      packageCount: 1,
      /** Retain the destination chosen before publication was interrupted. */
      toPlacementNodeId: "repaired-bin",
      /** Recover this destination definition together with the unpacked stock. */
      placementNode: {
        /** The opened stock belongs to an ordinary bin. */
        category: "bin",
        /** Preserve the metadata frozen in the original operation. */
        metadata: {
          /** Human label that must survive the interrupted publication. */
          label: "opened package",
        },
      },
    };
    await expect(inventory.stock.unpack(command)).rejects.toThrow("Interrupted metadata-bearing unpack.");
    const frozen = await storage.readOperation(command.operationId);
    expect(frozen).toMatchObject({ state: InventoryDurableOperationState.Applying, worldPublished: true });
    const published = storage.readSegmentedStockHead();
    expect(published).toMatchObject({ worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
    const visibleRows = await inventory.read.positions({ itemId: "item-a", itemRevisionIds: ["item-a-v1"] });
    expect(visibleRows).toHaveLength(1);
    expect(visibleRows[0]?.key).toEqual({ itemId: "item-a", itemRevisionId: "item-a-v1", placementNodeId: "repaired-bin" });
    expect(visibleRows[0]?.measurements.primary.quantity).toEqual(parseQuantity("20", "piece"));
    const visibleNode = storage.readSegmentedPlacementNode("repaired-bin");
    expect(visibleNode).toMatchObject({ definition: { nodeId: "repaired-bin", ...command.placementNode }, rootEventId: frozen?.event?.eventId });
    expect(storage.listSegmentedPlacementNodes()).toEqual([visibleNode]);
    const clock = { /** A cold retry must resume retained work without choosing another record time. */ nowEpochMs: vi.fn(() => { throw new Error("Cold unpack retry read the clock."); }) };
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => { throw new Error("Cold unpack retry read a mutable head."); });
    const cold = createInventoryOnce({ storage, clock });
    const replay = await cold.stock.unpack(command);
    expect(replay.replayed).toBe(true);
    expect(replay.event).toEqual(frozen?.event);
    expect(replay.receipt).toEqual(frozen?.receipt);
    expect(clock.nowEpochMs).not.toHaveBeenCalled();
    expect(head).not.toHaveBeenCalled();
    head.mockRestore();
    expect(storage.readSegmentedStockHead()).toEqual(published);
    expect(await storage.readOperation(command.operationId)).toMatchObject({ state: InventoryDurableOperationState.Completed, worldPublished: true });
    expect(await cold.read.positions({ itemId: "item-a", itemRevisionIds: ["item-a-v1"] })).toEqual(visibleRows);
    expect(storage.listSegmentedPlacementNodes()).toEqual([visibleNode]);
    expect(world).not.toHaveBeenCalled();
  });
});
