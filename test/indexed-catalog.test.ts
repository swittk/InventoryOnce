import { describe, expect, it, vi } from "vitest";
import {
  createInventoryOnce, defineScalarInventoryItem, defineScalarInventoryPackaging, inventoryCatalogFromSnapshot,
  publishInventoryCatalogExtension, publishInventoryCatalogIfChanged, stockAmount,
} from "../src/index.js";
import {
  createInMemoryInventoryDurableStorage, InMemoryInventoryDurableStorage,
  inventoryStorageSupportsSegmentedCatalog, InventoryStorageWriteStage, repairInventoryDurableOperations,
  type CommitInventorySegmentedCatalogOperationInput, type InventoryDurableStorage,
} from "../src/storage-api.js";
import { createTabletCatalog, time0, time1, time2 } from "./test-fixtures.js";

/** One immutable additional item with an explicit activation, matching first-use application declarations. */
function itemExtension(itemId: string) {
  const item = defineScalarInventoryItem({ itemId, revisionId: itemId + "-v1", axisId: "pieces", unit: "piece" });
  return { itemRevisions: [item], activeItemRevisionIds: { [itemId]: item.revisionId } };
}

/** Keep the ordinary durable protocol while deliberately omitting the optional catalogue publisher. */
function canonicalCatalogStorage(storage: InMemoryInventoryDurableStorage): InventoryDurableStorage {
  return new Proxy(storage, {
    /** Bind ordinary adapter methods and hide only the optional catalogue capability. */
    get(target, property) {
      if (property === "commitSegmentedCatalogOperation") return undefined;
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("indexed catalogue declarations", () => {
  it("publishes first-use items and additional packages without rebuilding stock or history", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    expect(inventoryStorageSupportsSegmentedCatalog(storage)).toBe(true);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Catalogue requested the complete world."));
    const inventory = createInventoryOnce({ storage });
    expect(await inventory.catalog.inspectItem({ itemId: "first-use" })).toMatchObject({
      itemId: "first-use", itemRevisions: [], packagingRevisions: [], compositions: [], compositionOutputItemRevisions: [],
    });
    const extension = itemExtension("first-use");
    const item = extension.itemRevisions[0]!;
    const first = await inventory.catalog.extend({ extension, operationId: "first", occurredAtEpochMs: time0 });
    expect(first).toMatchObject({ published: true, replayed: false, receipt: { worldRevision: 1 } });
    const packaging = defineScalarInventoryPackaging({ item, revisionId: "box-10", packageUnit: "box", contains: "10" });
    await publishInventoryCatalogExtension({
      storage, operationId: "add-package", occurredAtEpochMs: time1, extension: { packagingRevisions: [packaging] },
    });
    const inspection = await inventory.catalog.inspectItem({ itemId: "first-use" });
    expect(inspection.activeItem?.revisionId).toBe(item.revisionId);
    expect(inspection.itemRevisions).toHaveLength(1);
    expect(await inventory.catalog.packagingRevision("box-10")).toEqual(packaging);
    await inventory.stock.receive({
      operationId: "first-receipt", occurredAtEpochMs: time1,
      to: { itemId: item.itemId, placementNodeId: "store" }, amount: stockAmount("5", "piece"),
    });
    expect(storage.readSegmentedStockHead()).toMatchObject({ worldRevision: 3, recordSequence: 3 });
    expect(world).not.toHaveBeenCalled();
  });

  it("retries an omitted-revision receipt before reading later active definitions or time", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const clock = { nowEpochMs: vi.fn(() => time2) };
    const inventory = createInventoryOnce({ storage, clock });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Routine receipt requested a complete world."));
    await inventory.catalog.extend({ operationId: "define", occurredAtEpochMs: time0, extension: itemExtension("retained-receipt") });
    const command = { operationId: "receive-original", occurredAtEpochMs: time1,
      to: { itemId: "retained-receipt", placementNodeId: "store" }, amount: stockAmount("5", "piece") };
    const received = await inventory.stock.receive(command);
    const newer = defineScalarInventoryItem({ itemId: "retained-receipt", revisionId: "retained-receipt-v2", axisId: "pieces", unit: "box" });
    await inventory.catalog.extend({ operationId: "activate", occurredAtEpochMs: time2,
      extension: { itemRevisions: [newer], activeItemRevisionIds: { [newer.itemId]: newer.revisionId } } });
    const fresh = createInventoryOnce({ storage, clock });
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => { throw new Error("Retry read a mutable definition head."); });
    clock.nowEpochMs.mockClear();
    expect(await fresh.stock.receive(command)).toEqual({ ...received, replayed: true });
    await expect(fresh.stock.receive({ ...command, amount: stockAmount("6", "piece") })).rejects.toThrow("changed intent");
    expect(head).not.toHaveBeenCalled();
    expect(clock.nowEpochMs).not.toHaveBeenCalled();
    expect(world).not.toHaveBeenCalled();
  });

  it("reads published item definitions through the catalogue head without reconstructing stock", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const configured = createTabletCatalog();
    await publishInventoryCatalogIfChanged({ storage, catalog: configured, operationId: "base", occurredAtEpochMs: time0 });
    await publishInventoryCatalogExtension({ storage, operationId: "new-item", occurredAtEpochMs: time1, extension: itemExtension("new") });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Item read reconstructed the whole world."));
    const inventory = createInventoryOnce({ storage, catalog: configured });
    expect((await inventory.catalog.activeItem("new")).revisionId).toBe("new-v1");
    expect((await inventory.catalog.itemRevision("new-v1")).itemId).toBe("new");
    expect((await inventory.catalog.itemRevisionsForItem("new"))).toHaveLength(1);
    expect(world).not.toHaveBeenCalled();
  });

  it("retains an eventless no-op receipt and rejects changed intent even when the resulting catalogue is equal", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    await publishInventoryCatalogIfChanged({ storage, catalog, operationId: "base", occurredAtEpochMs: time0 });
    const clock = { nowEpochMs: vi.fn(() => time1) };
    const input = { storage, operationId: "no-op", occurredAtEpochMs: time1, extension: {}, clock, metadata: { source: "setup" } };
    const first = await publishInventoryCatalogExtension(input);
    expect(first).toEqual({ receipt: { operationId: "no-op", recordedAtEpochMs: time1, worldRevision: 2 }, published: false, replayed: false });
    expect(storage.readSegmentedStockHead().recordSequence).toBe(1);
    expect(await storage.readOperation("no-op")).toMatchObject({ receipt: first.receipt });
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => { throw new Error("Retry read the mutable catalogue."); });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Retry read the complete world."));
    clock.nowEpochMs.mockClear();
    expect(await publishInventoryCatalogExtension(input)).toEqual({ ...first, replayed: true });
    await expect(publishInventoryCatalogExtension({ ...input, occurredAtEpochMs: time2 })).rejects.toThrow("changed intent");
    await expect(publishInventoryCatalogExtension({ ...input, metadata: { source: "other" } })).rejects.toThrow("changed intent");
    await expect(publishInventoryCatalogExtension({ ...input, extension: { itemRevisions: [catalog.itemRevision("item-a-v2")] } })).rejects.toThrow("changed intent");
    expect(head).not.toHaveBeenCalled();
    expect(world).not.toHaveBeenCalled();
    expect(clock.nowEpochMs).not.toHaveBeenCalled();
  });

  it("replays the original extension after later activation without reverting current definitions", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    await publishInventoryCatalogIfChanged({ storage, catalog: createTabletCatalog(), operationId: "base", occurredAtEpochMs: time0 });
    const revision = defineScalarInventoryItem({ itemId: "item-a", revisionId: "historical-unit", axisId: "pieces", unit: "piece" });
    const command = { storage, operationId: "retain-history", occurredAtEpochMs: time1, extension: { itemRevisions: [revision] } };
    const first = await publishInventoryCatalogExtension(command);
    expect((await createInventoryOnce({ storage }).catalog.activeItem("item-a")).revisionId).toBe("item-a-v2");
    await publishInventoryCatalogExtension({
      storage, operationId: "activate-history", occurredAtEpochMs: time2, extension: { activeItemRevisionIds: { "item-a": revision.revisionId } },
    });
    const snapshot = storage.readSegmentedStockHead();
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => { throw new Error("Replay attempted a rebase."); });
    expect(await publishInventoryCatalogExtension(command)).toEqual({ ...first, replayed: true });
    expect(head).not.toHaveBeenCalled();
    head.mockRestore();
    expect(storage.readSegmentedStockHead()).toEqual(snapshot);
  });

  it("uses canonical extension fingerprints independent of object and revision order", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const a = itemExtension("a"), b = itemExtension("b");
    const input = {
      storage, operationId: "ordered", occurredAtEpochMs: time0,
      extension: { itemRevisions: [...a.itemRevisions, ...b.itemRevisions], activeItemRevisionIds: { ...a.activeItemRevisionIds, ...b.activeItemRevisionIds } },
      metadata: { source: "catalog", actor: "worker" },
    };
    const first = await publishInventoryCatalogExtension(input);
    const retry = await publishInventoryCatalogExtension({
      ...input, extension: { activeItemRevisionIds: { ...b.activeItemRevisionIds, ...a.activeItemRevisionIds }, itemRevisions: [...b.itemRevisions, ...a.itemRevisions] },
      metadata: { actor: "worker", source: "catalog" },
    });
    expect(retry).toEqual({ ...first, replayed: true });
  });

  it("rebases a losing head without losing the competing publisher's definitions", async () => {
    class RacingStorage extends InMemoryInventoryDurableStorage {
      /** Number of attempted publications of the declaration deliberately raced below. */
      attempts = 0;
      /** Publish one competing extension immediately before the first compare-and-swap. */
      override async commitSegmentedCatalogOperation(input: CommitInventorySegmentedCatalogOperationInput) {
        if (input.operationId === "raced" && ++this.attempts === 1) {
          await publishInventoryCatalogExtension({ storage: this, operationId: "competitor", occurredAtEpochMs: time0, extension: itemExtension("competitor") });
        }
        return super.commitSegmentedCatalogOperation(input);
      }
    }
    const storage = new RacingStorage();
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Rebase read the whole world."));
    const result = await publishInventoryCatalogExtension({ storage, operationId: "raced", occurredAtEpochMs: time0, extension: itemExtension("raced") });
    const inventory = createInventoryOnce({ storage });
    expect((await inventory.catalog.activeItem("raced")).revisionId).toBe("raced-v1");
    expect((await inventory.catalog.activeItem("competitor")).revisionId).toBe("competitor-v1");
    expect(result.receipt.worldRevision).toBe(2);
    expect(storage.attempts).toBe(2);
    expect(world).not.toHaveBeenCalled();
  });

  it("replays the adapter's frozen catalogue operation before checking its now-stale head", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const calls = vi.spyOn(storage, "commitSegmentedCatalogOperation");
    const first = await publishInventoryCatalogExtension({ storage, operationId: "first", occurredAtEpochMs: time0, extension: itemExtension("first") });
    const frozen = calls.mock.calls[0]![0];
    calls.mockRestore();
    await publishInventoryCatalogExtension({ storage, operationId: "later", occurredAtEpochMs: time1, extension: itemExtension("later") });
    expect(await storage.commitSegmentedCatalogOperation(frozen)).toEqual({ ...first, replayed: true });
    expect(storage.readSegmentedStockHead().worldRevision).toBe(2);
  });

  it("does not fall back to whole-world work after sustained head contention", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const publish = vi.spyOn(storage, "commitSegmentedCatalogOperation").mockResolvedValue(undefined);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Contention fell through to world."));
    await expect(publishInventoryCatalogExtension({
      storage, operationId: "contended", occurredAtEpochMs: time0, extension: itemExtension("pending"), maxRevisionRetries: 2,
    })).rejects.toThrow("could not rebase after 2 attempts");
    expect(publish).toHaveBeenCalledTimes(2);
    expect(world).not.toHaveBeenCalled();
    expect(await storage.readOperation("contended")).toBeUndefined();
  });

  it.each([
    [InventoryStorageWriteStage.Begin, "after", false, false],
    [InventoryStorageWriteStage.Event, "after", false, false],
    [InventoryStorageWriteStage.Projection, "after", false, false],
    [InventoryStorageWriteStage.PublishWorld, "before", false, false],
    [InventoryStorageWriteStage.PublishWorld, "after", true, false],
    [InventoryStorageWriteStage.CompactOperation, "before", true, false],
    [InventoryStorageWriteStage.Receipt, "after", false, true],
    [InventoryStorageWriteStage.PublishWorld, "after", true, true],
  ] as const)("repairs %s/%s with one catalogue/receipt publication (visible=%s, no-op=%s)", async (stage, timing, published, noOp) => {
    let interrupted = false;
    const storage = createInMemoryInventoryDurableStorage({
      /** Interrupt exactly one boundary of the operation being qualified. */
      failpoint: (point) => {
        if (!interrupted && point.operationId === "repair" && point.stage === stage && point.timing === timing) {
          interrupted = true;
          throw new Error("Interrupted catalogue.");
        }
      },
    });
    await publishInventoryCatalogIfChanged({ storage, catalog: createTabletCatalog(), operationId: "base", occurredAtEpochMs: time0 });
    const before = storage.readSegmentedStockHead();
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Catalogue repair read the complete world."));
    const command = { storage, operationId: "repair", occurredAtEpochMs: time1, extension: noOp ? {} : itemExtension("new"), clock: { nowEpochMs: () => time1 } };
    await expect(publishInventoryCatalogExtension(command)).rejects.toThrow("Interrupted catalogue.");
    expect(storage.readSegmentedStockHead().worldRevision).toBe(published ? before.worldRevision + 1 : before.worldRevision);
    expect(storage.readSegmentedStockHead().recordSequence).toBe(before.recordSequence + (published && !noOp ? 1 : 0));
    expect(storage.readSegmentedStockHead().catalogRoot === before.catalogRoot).toBe(noOp || !published);
    await repairInventoryDurableOperations({ storage });
    const result = await publishInventoryCatalogExtension(command);
    expect(result).toMatchObject({ replayed: true, published: !noOp, receipt: { recordedAtEpochMs: time1, worldRevision: before.worldRevision + 1 } });
    expect(world).not.toHaveBeenCalled();
  });

  it("rebases a canonical extension when a compatible publisher wins before its planner", async () => {
    const backing = createInMemoryInventoryDurableStorage();
    await publishInventoryCatalogIfChanged({ storage: backing, catalog: createTabletCatalog(), operationId: "base", occurredAtEpochMs: time0 });
    let reads = 0;
    const storage = new Proxy(backing, {
      /** A real canonical read races after the declaration captured its base but before Begin. */
      get(target, property) {
        if (property === "commitSegmentedCatalogOperation") return undefined;
        if (property === "readWorld") return async () => {
          if (++reads === 2) await createInventoryOnce({ storage: backing }).catalog.extend({
            operationId: "canonical-peer", occurredAtEpochMs: time1, extension: itemExtension("canonical-peer"),
          });
          return target.readWorld();
        };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const command = { storage, operationId: "canonical-raced", occurredAtEpochMs: time1, extension: itemExtension("canonical-raced") };
    const result = await publishInventoryCatalogExtension(command);
    expect(result.receipt.worldRevision).toBe(3);
    const facade = createInventoryOnce({ storage: backing });
    expect((await facade.catalog.activeItem("canonical-peer")).revisionId).toBe("canonical-peer-v1");
    expect((await facade.catalog.activeItem("canonical-raced")).revisionId).toBe("canonical-raced-v1");
    expect(await publishInventoryCatalogExtension(command)).toEqual({ ...result, replayed: true });
  });

  it("preserves canonical catalogue, journal, no-op receipt and activation meaning", async () => {
    const native = createInMemoryInventoryDurableStorage();
    const canonical = createInMemoryInventoryDurableStorage();
    for (const storage of [native, canonicalCatalogStorage(canonical)]) {
      const clock = { nowEpochMs: () => time2 };
      await publishInventoryCatalogIfChanged({ storage, catalog: createTabletCatalog(), operationId: "base", occurredAtEpochMs: time0, clock });
      await publishInventoryCatalogExtension({ storage, operationId: "append", occurredAtEpochMs: time1, extension: itemExtension("other"), clock });
      await publishInventoryCatalogExtension({ storage, operationId: "no-op", occurredAtEpochMs: time1, extension: {}, clock });
      await publishInventoryCatalogExtension({ storage, operationId: "activate", occurredAtEpochMs: time2, extension: { activeItemRevisionIds: { "item-a": "item-a-v1" } }, clock });
    }
    expect(await native.readWorld()).toEqual(await canonical.readWorld());
    for (const operationId of ["base", "append", "no-op", "activate"]) {
      const left = await native.readOperation(operationId), right = await canonical.readOperation(operationId);
      expect(left?.receipt).toEqual(right?.receipt);
      expect(left?.event).toEqual(right?.event);
      expect(left?.intentFingerprint).toEqual(right?.intentFingerprint);
    }
  });
});
