import { describe, expect, it, vi } from "vitest";
import {
  InventoryAllocationMethod, InventoryDeficitPolicy, defineInventoryCatalog, createInventoryOnce, defineScalarInventoryItem, defineScalarInventoryPackaging, inventoryCatalogFromSnapshot,
  publishInventoryCatalogExtension, publishInventoryCatalogIfChanged, parseQuantity, scalarInventoryMeasurements, stockAmount,
  InventoryCollectionMemberKind, InventoryCompositionOutputAmountKind, InventoryCompositionOutputLotPolicy,
  defineInventoryComposition, defineInventoryTransformation, defineScalarInventoryFungibilityPool, extendInventoryCatalog,
  type InventoryCollectionDefinitionRevision, type InventoryTransformationDefinitionRevision,
} from "../src/index.js";
import {
  createInMemoryInventoryDurableStorage, InMemoryInventoryDurableStorage,
  InventoryCatalogQueryIndex, InventoryCatalogRecordKind, InventoryCatalogRevisionConflictError,
  inventoryStorageSupportsSegmentedCatalog, inventoryCatalogRootFromSnapshot, InventoryDurableOperationState, InventoryStorageWriteStage, repairInventoryDurableOperations,
  type CommitInventorySegmentedCatalogOperationInput, type InventoryDurableStorage, type InventoryCatalogKeyedReader,
} from "../src/storage-api.js";
import { canonicalForwardingStorage, clockAt, createTabletCatalog, createTestInventory, loosePosition, time0, time1, time2 } from "./test-fixtures.js";
import type { InventoryCatalogExtension, InventoryCatalogKey } from "../src/keyed-catalog-contract.js";

/** One immutable additional item with an explicit activation, matching first-use application declarations. */
function itemExtension(itemId: string): {
  /** The fixture always declares exactly one immutable item revision. */
  readonly itemRevisions: readonly [ReturnType<typeof defineScalarInventoryItem>];
  /** Explicitly activate that one item revision for later public operations. */
  readonly activeItemRevisionIds: Readonly<Record<string, string>>;
} {
  const item = defineScalarInventoryItem({ itemId, revisionId: itemId + "-v1", axisId: "pieces", unit: "piece" });
  return {
    /** Retain the immutable definition; this alone does not select it for new stock. */
    itemRevisions: [item],
    /** Explicitly activate it; other fixtures retain inactive revisions before a later activation. */
    activeItemRevisionIds: { [itemId]: item.revisionId },
  };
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
  it("preserves catalogue admission failure when the diagnostic operation read fails", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      /** Seed a published catalogue before a valid extension. */
      operationId: "diagnostic-catalogue-stock",
      /** Stock precedes the declaration. */
      occurredAtEpochMs: time0,
      /** Ordinary direct stock row. */
      to: loosePosition("store"),
      /** Positive supply establishes the existing catalogue. */
      amount: stockAmount("1", "piece"),
    });
    const before = storage.readSegmentedStockHead();
    const planningError = new Error("Catalogue admission dependency failed.");
    const lookupError = new Error("Diagnostic operation lookup failed.");
    /** Fail the secondary lookup only after the real keyed reader has failed. */
    let dependencyFailed = false;
    let diagnosticReads = 0;
    const readOperation = storage.readOperation.bind(storage);
    const operationRead = vi.spyOn(storage, "readOperation").mockImplementation((operationId) => {
      if (dependencyFailed) { diagnosticReads += 1; throw lookupError; }
      return readOperation(operationId);
    });
    const dependency = vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation(() => {
      dependencyFailed = true;
      throw planningError;
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Diagnostic recovery requested a world."));
    try {
      await expect(inventory.catalog.extend({
        /** New operation with no prior durable receipt. */
        operationId: "diagnostic-catalogue",
        /** Extension occurs after the retained seed. */
        occurredAtEpochMs: time1,
        /** Valid immutable item and its active pointer. */
        extension: itemExtension("diagnostic-item"),
      })).rejects.toBe(planningError);
      expect(dependency).toHaveBeenCalledTimes(1);
      expect(diagnosticReads).toBe(1);
      expect(world).not.toHaveBeenCalled();
    } finally {
      world.mockRestore(); dependency.mockRestore(); operationRead.mockRestore();
    }
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(await storage.readOperation("diagnostic-catalogue")).toBeUndefined();
  });

  it.each(["catalogue", "count", "reservation"])("rejects exhausted eventless %s admission without retaining Applying", async (family) => {
    const seeded = createInMemoryInventoryDurableStorage();
    await createTestInventory(seeded).stock.receive({
      /** Seed real stock and catalogue facts before constructing a supported imported revision boundary. */
      operationId: "revision-boundary-seed",
      /** The physical receipt precedes every tested eventless operation. */
      occurredAtEpochMs: time0,
      /** One exact row can support either the count or reservation command. */
      to: loosePosition("revision-boundary-bin"),
      /** Avoid any shortage or feasibility failure before shared native admission. */
      amount: stockAmount("2", "piece"),
    });
    const storage = createInMemoryInventoryDurableStorage({
      /** A new immutable imported world uses the last representable predecessor accepted by the adapter. */
      initialWorld: { ...(await seeded.readWorld()), revision: Number.MAX_SAFE_INTEGER - 1 },
    });
    const inventory = createTestInventory(storage);
    /** Each fresh operation has independent domain identity but shares native eventless admission. */
    const apply = (operationId: string) => {
      if (family === "catalogue") return inventory.catalog.extend({
        /** Freeze each unchanged declaration under its own durable identity. */
        operationId,
        /** The declaration is later than the seed. */
        occurredAtEpochMs: time1,
        /** A supported unchanged extension still publishes an eventless receipt. */
        extension: {},
      });
      if (family === "count") return inventory.counts.start({
        /** Keep exact retries distinct from a fresh count attempt. */
        operationId,
        /** Every new attempt addresses a new valid count. */
        countId: operationId,
        /** Count the seed's ordinary stock scope. */
        selector: { itemId: "item-a" },
        /** The count begins at one stable authority cut. */
        startedAtEpochMs: time1,
      });
      return inventory.reservations.reserve({
        /** Keep exact retries distinct from a fresh reservation attempt. */
        operationId,
        /** Every new attempt addresses an independent claim. */
        reservationId: operationId,
        /** Use the seed's exact active item form. */
        itemRevisionId: "item-a-v2",
        /** Reserve only the seeded item. */
        selector: { itemId: "item-a" },
        /** The two-piece seed can satisfy both independently valid one-piece requests. */
        requested: parseQuantity("1", "piece"),
        /** Both requests use the same valid planning time. */
        createdAtEpochMs: time1,
      });
    };
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Eventless admission read the world."));
    try {
      const committed = await apply("last-safe-operation");
      expect(committed.receipt.worldRevision).toBe(Number.MAX_SAFE_INTEGER);
      expect(await storage.readOperation("last-safe-operation")).toMatchObject({
        state: InventoryDurableOperationState.Completed, receipt: committed.receipt,
      });
      expect((await storage.readOperation("last-safe-operation"))?.event).toBeUndefined();
      const published = storage.readSegmentedStockHead();
      expect(await apply("last-safe-operation")).toEqual({ ...committed, replayed: true });
      await expect(apply("exhausted-operation")).rejects.toThrow("nextRevision");
      expect(await storage.readOperation("exhausted-operation")).toBeUndefined();
      expect(await storage.listApplyingOperations({ limit: 10 })).toEqual([]);
      expect(storage.readSegmentedStockHead()).toEqual(published);
      expect(world).not.toHaveBeenCalled();
    } finally {
      world.mockRestore();
    }
  });

  it("publishes first-use items and additional packages without rebuilding stock or history", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    expect(inventoryStorageSupportsSegmentedCatalog(storage)).toBe(true);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Catalogue requested the complete world."));
    const inventory = createInventoryOnce({ storage });
    expect(await inventory.catalog.inspectItem({ itemId: "first-use" })).toMatchObject({
      itemId: "first-use", itemRevisions: [], packagingRevisions: [], compositions: [], compositionOutputItemRevisions: [],
    });
    const extension = itemExtension("first-use");
    const item = extension.itemRevisions[0];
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
    expect((await createInventoryOnce({ storage }).catalog.activeItem("item-a")).revisionId).toBe(revision.revisionId);
    const snapshot = storage.readSegmentedStockHead();
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => { throw new Error("Replay attempted a rebase."); });
    expect(await publishInventoryCatalogExtension(command)).toEqual({ ...first, replayed: true });
    expect(head).not.toHaveBeenCalled();
    head.mockRestore();
    expect(storage.readSegmentedStockHead()).toEqual(snapshot);
    expect((await createInventoryOnce({ storage }).catalog.activeItem("item-a")).revisionId).toBe(revision.revisionId);
  });

  it("uses canonical extension fingerprints independent of object and revision order", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const a = itemExtension("a"), b = itemExtension("b");
    /** Freeze identity, occurrence and semantic intent while the retry reorders revisions and object fields. */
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
    expect(calls).toHaveBeenCalledTimes(1);
    /** Retain the actual native publication input before a later head makes its fence stale. */
    const frozen = calls.mock.calls[0]?.[0];
    calls.mockRestore();
    expect(frozen).toBeDefined();
    if (frozen === undefined) throw new Error("The native catalogue publication input was not captured.");
    await publishInventoryCatalogExtension({ storage, operationId: "later", occurredAtEpochMs: time1, extension: itemExtension("later") });
    expect(await storage.commitSegmentedCatalogOperation(frozen)).toEqual({ ...first, replayed: true });
    expect(storage.readSegmentedStockHead().worldRevision).toBe(2);
  });

  it("does not fall back to whole-world work after sustained head contention", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const commit = storage.commitSegmentedCatalogOperation.bind(storage);
    /** Each contended attempt loses its actual captured fence to a different accepted declaration. */
    const peerRevisions: number[] = [];
    const publish = vi.fn(async (input: CommitInventorySegmentedCatalogOperationInput) => {
      const before = storage.readSegmentedStockHead();
      const peerId = "contention-peer-" + (peerRevisions.length + 1);
      await publishInventoryCatalogExtension({
        storage, operationId: peerId, occurredAtEpochMs: time0, extension: itemExtension(peerId),
      });
      const after = storage.readSegmentedStockHead();
      expect(input.expectedWorldRevision).toBe(before.worldRevision);
      expect(after.worldRevision).toBe(before.worldRevision + 1);
      expect(after.catalogRoot).not.toBe(before.catalogRoot);
      peerRevisions.push(after.worldRevision);
      return commit(input);
    });
    vi.spyOn(storage, "commitSegmentedCatalogOperation").mockImplementation(
      /** Peers publish normally; only the deliberately contended identity enters the racing callback. */
      (input) => input.operationId === "contended" ? publish(input) : commit(input)
    );
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Contention fell through to world."));
    await expect(publishInventoryCatalogExtension({
      storage, operationId: "contended", occurredAtEpochMs: time0, extension: itemExtension("pending"), maxRevisionRetries: 2,
    })).rejects.toThrow("could not rebase after 2 attempts");
    expect(publish).toHaveBeenCalledTimes(2);
    expect(world).not.toHaveBeenCalled();
    expect(await storage.readOperation("contended")).toBeUndefined();
    expect(peerRevisions).toEqual([1, 2]);
    expect(storage.readSegmentedStockHead().worldRevision).toBe(2);
    const inventory = createInventoryOnce({ storage });
    for (const index of [1, 2]) {
      const peerId = "contention-peer-" + index;
      expect((await storage.readOperation(peerId))?.receipt.worldRevision).toBe(index);
      expect((await inventory.catalog.activeItem(peerId)).revisionId).toBe(peerId + "-v1");
    }
    await expect(inventory.catalog.activeItem("pending")).rejects.toThrow("Unknown active inventory item 'pending'");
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
    if (!noOp) {
      const activeItem = createInventoryOnce({ storage }).catalog.activeItem("new");
      if (published) expect((await activeItem).revisionId).toBe("new-v1");
      else await expect(activeItem).rejects.toThrow("Unknown active inventory item 'new'");
    }
    const applying = await storage.readOperation("repair");
    const targetRoot = applying?.segmentedPlan?.catalogRoot;
    const frozenEvent = applying?.event ?? applying?.segmentedPlan?.event;
    const frozenReceipt = applying?.receipt;
    expect(targetRoot).toBeDefined();
    expect(frozenReceipt).toBeDefined();
    if (noOp) expect(frozenEvent).toBeUndefined();
    else expect(frozenEvent).toBeDefined();
    await repairInventoryDurableOperations({ storage });
    const completed = await storage.readOperation("repair");
    expect(completed?.state).toBe(InventoryDurableOperationState.Completed);
    expect(completed?.event).toEqual(frozenEvent);
    expect(completed?.receipt).toEqual(frozenReceipt);
    const repairedHead = storage.readSegmentedStockHead();
    expect(repairedHead).toEqual({
      worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + (noOp ? 0 : 1), catalogRoot: targetRoot,
    });
    if (noOp) expect(repairedHead.catalogRoot).toBe(before.catalogRoot);
    else {
      expect(repairedHead.catalogRoot).not.toBe(before.catalogRoot);
      expect((await createInventoryOnce({ storage }).catalog.activeItem("new")).revisionId).toBe("new-v1");
    }
    const result = await publishInventoryCatalogExtension(command);
    expect(storage.readSegmentedStockHead()).toEqual(repairedHead);
    expect(result).toEqual({
      replayed: true, published: !noOp, receipt: frozenReceipt,
      ...(noOp ? {} : { event: frozenEvent }),
    });
    expect(storage.readSegmentedStockHead()).toMatchObject({
      worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + (noOp ? 0 : 1),
    });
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
      expect(left).toMatchObject({ state: InventoryDurableOperationState.Completed });
      expect(right).toMatchObject({ state: InventoryDurableOperationState.Completed });
      expect(left?.receipt).toEqual(right?.receipt);
      expect(left?.event).toEqual(right?.event);
      expect(left?.intentFingerprint).toEqual(right?.intentFingerprint);
    }
  });
});


it.each([false, true])("resolves a canonical stock command from published definitions with configured catalogue %s", async (configured) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonicalForwardingStorage(backing);
  const catalog = createTabletCatalog();
  await publishInventoryCatalogIfChanged({ storage, catalog, operationId: "canonical-base", occurredAtEpochMs: time0 });
  const inventory = createInventoryOnce({ storage, clock: clockAt(time2), ...(configured ? { catalog } : {}) });
  const extension = itemExtension("canonical-new");
  await inventory.catalog.extend({ operationId: "canonical-append", occurredAtEpochMs: time0, extension });
  const command = { operationId: "canonical-receipt", occurredAtEpochMs: time1,
    to: { itemId: "canonical-new", placementNodeId: "store" }, itemRevisionId: "canonical-new-v1", amount: stockAmount("5", "piece") };
  const received = await inventory.stock.receive(command);
  expect((await inventory.stock.receive(command)).receipt).toEqual(received.receipt);
  expect((await inventory.read.positions({ itemId: "canonical-new" }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("5", "piece"));
});

it.each([false, true])("builds a snapshot from published definitions with configured catalogue %s", async (configured) => {
  const storage = createInMemoryInventoryDurableStorage();
  const catalog = createTabletCatalog();
  await publishInventoryCatalogIfChanged({ storage, catalog, operationId: "snapshot-base", occurredAtEpochMs: time0 });
  const inventory = createInventoryOnce({ storage, clock: clockAt(time2), ...(configured ? { catalog } : {}) });
  await inventory.catalog.extend({ operationId: "snapshot-append", occurredAtEpochMs: time0, extension: itemExtension("snapshot-new") });
  await inventory.stock.receive({ operationId: "snapshot-receipt", occurredAtEpochMs: time1,
    to: { itemId: "snapshot-new", placementNodeId: "store" }, amount: stockAmount("7", "piece") });
  const snapshot = await inventory.read.snapshot();
  expect((await snapshot.positions({ itemId: "snapshot-new" }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("7", "piece"));
  /** Summary resolution must use the captured published definition absent from the configured catalogue. */
  const summary = snapshot.summary({ itemId: "snapshot-new" });
  expect(summary.revisions.map((revision) => [revision.itemRevisionId, revision.total.primary.quantity]))
    .toEqual([["snapshot-new-v1", parseQuantity("7", "piece")]]);
});


it("rebases a canonical stock command after another declaration wins its first publication fence", async () => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonicalForwardingStorage(backing);
  const catalog = createTabletCatalog();
  await publishInventoryCatalogIfChanged({ storage, catalog, operationId: "canonical-race-base", occurredAtEpochMs: time0 });
  const inventory = createInventoryOnce({ storage, clock: clockAt(time2) });
  const begin = storage.begin.bind(storage);
  vi.spyOn(storage, "begin").mockImplementationOnce(async (input) => {
    await inventory.catalog.extend({ operationId: "canonical-race-peer", occurredAtEpochMs: time0, extension: itemExtension("canonical-race-new") });
    return begin(input);
  });
  const received = await inventory.stock.receive({ operationId: "canonical-race-receive", occurredAtEpochMs: time1,
    to: { itemId: "item-a", placementNodeId: "store" }, amount: stockAmount("3", "piece") });
  expect(received.receipt.worldRevision).toBe(3);
  expect((await inventory.read.positions({ itemId: "item-a" }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("3", "piece"));
  expect((await inventory.catalog.activeItem("canonical-race-new")).revisionId).toBe("canonical-race-new-v1");
});


it("reads a policy batch catalogue in proportion to its distinct requested definitions", async () => {
  const items = Array.from({ length: 16 }, (_, index) => defineScalarInventoryItem({
    itemId: `batch-${index}`, revisionId: `batch-${index}-v1`, axisId: "pieces", unit: "piece",
  }));
  /** Unrequested definitions must not enlarge the sixteen-item batch's keyed read closure. */
  const unrelated = Array.from({ length: 128 }, (_, index) => defineScalarInventoryItem({
    itemId: `unrelated-${index}`, revisionId: `unrelated-${index}-v1`, axisId: "pieces", unit: "piece",
  }));
  const catalog = defineInventoryCatalog({ itemRevisions: [...items, ...unrelated],
    activeItemRevisionIds: Object.fromEntries([...items, ...unrelated].map((item) => [item.itemId, item.revisionId])) });
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage, catalog, clock: clockAt(time2) });
  await inventory.stock.receiveMany({ operationId: "batch-seed", occurredAtEpochMs: time0,
    lines: items.map((item) => ({ to: { itemId: item.itemId, placementNodeId: "store" }, amount: stockAmount("2", "piece") })) });
  const read = storage.readInventoryCatalogRecords.bind(storage);
  /** Count all requested keys, including repeated reads; readIds separately tracks distinct identities. */
  let keyReads = 0;
  /** Retain the exact identities read so a whole-catalogue lookup cannot hide under the count bound. */
  const readIds = new Set<string>();
  vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation((input) => {
    keyReads += input.keys.length;
    for (const key of input.keys) readIds.add(key.id);
    return read(input);
  });
  /** Exact requested definitions must not be enlarged through a separate catalogue bucket query. */
  const buckets = vi.spyOn(storage, "queryInventoryCatalogRecords");
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Batch requested the complete world."));
  const result = await inventory.stock.issueManyByPolicy({ operationId: "batch-issue", occurredAtEpochMs: time1,
    requests: items.map((item) => ({ requestId: item.itemId, selector: { itemId: item.itemId, placementNodeIds: ["store"] },
      amount: stockAmount("1", "piece"), method: InventoryAllocationMethod.Fifo })) });
  expect(result.allocations).toHaveLength(items.length);
  expect(result.event.stockEffects).toHaveLength(items.length);
  expect(keyReads).toBeLessThanOrEqual(items.length * 8);
  expect([...readIds].sort()).toEqual(items.flatMap((item) => [item.itemId, item.revisionId]).sort());
  expect(buckets).not.toHaveBeenCalled();
  expect(world).not.toHaveBeenCalled();
});

it.each(["single", "batch"] as const)("decodes a %s policy winner from its retained event after active definitions change", async (mode) => {
  const first = itemExtension("policy-replay");
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage, clock: clockAt(time2), deficitPolicy: InventoryDeficitPolicy.Record });
  await inventory.catalog.extend({ operationId: "policy-replay-base", occurredAtEpochMs: time0, extension: first });
  await inventory.stock.receive({ operationId: "policy-replay-seed-v1", occurredAtEpochMs: time0,
    to: { itemId: "policy-replay", placementNodeId: "store" }, amount: stockAmount("2", "piece") });
  const request = { selector: { itemId: "policy-replay", placementNodeIds: ["store"] }, amount: stockAmount("3", "piece"),
    method: InventoryAllocationMethod.Fifo, deficitPosition: { itemId: "policy-replay", placementNodeId: "store" } };
  const header = { operationId: "policy-replay-issue", occurredAtEpochMs: time1 };
  const execute = () => mode === "batch" ? inventory.stock.issueManyByPolicy({ ...header, requests: [{ ...request, requestId: "take" }] })
    : inventory.stock.issueByPolicy({ ...header, ...request });
  const commit = storage.commitSegmentedStockEvent.bind(storage);
  /** Retain the actual winning call's full allocation/deficit result, not a second decoder's reconstruction. */
  const winners: Awaited<ReturnType<typeof execute>>[] = [];
  vi.spyOn(storage, "commitSegmentedStockEvent").mockImplementationOnce(async (input) => {
    const second = defineScalarInventoryItem({ itemId: "policy-replay", revisionId: "policy-replay-v2", axisId: "pieces", unit: "piece" });
    await inventory.catalog.extend({ operationId: "policy-replay-activate", occurredAtEpochMs: time0,
      extension: { itemRevisions: [second], activeItemRevisionIds: { [second.itemId]: second.revisionId } } });
    await inventory.stock.receive({ operationId: "policy-replay-seed-v2", occurredAtEpochMs: time0,
      to: { itemId: second.itemId, placementNodeId: "store" }, itemRevisionId: second.revisionId, amount: stockAmount("2", "piece") });
    winners.push(await execute());
    return commit(input);
  });
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Policy replay requested the complete world."));
  const result = await execute();
  expect(winners).toHaveLength(1);
  const winner = winners[0];
  expect(winner?.replayed).toBe(false);
  expect(result).toEqual({ ...winner, replayed: true });
  if (mode === "batch") {
    /** Independent requested/available arithmetic must not share the winner/replay result decoder. */
    expect(result).toMatchObject({ allocations: [{
      requestId: "take",
      lines: [{
        position: { itemId: "policy-replay", itemRevisionId: "policy-replay-v2", placementNodeId: "store" },
        amount: stockAmount("2", "piece"), allocatedPrimary: parseQuantity("2", "piece"),
      }],
      deficit: {
        position: { itemId: "policy-replay", itemRevisionId: "policy-replay-v2", placementNodeId: "store" },
        amount: stockAmount("1", "piece"), primary: parseQuantity("1", "piece"),
      },
    }] });
  } else {
    /** The single-policy result exposes physical effects and deficit, whose difference is the two-piece allocation. */
    expect(result.event.stockEffects.map(
      /** Keep every exact position and signed amount so omitted or duplicate debits cannot hide. */
      (effect) => [effect.position, effect.measurementsDelta.primary.quantity],
    )).toEqual([[
      { itemId: "policy-replay", itemRevisionId: "policy-replay-v2", placementNodeId: "store" },
      parseQuantity("-3", "piece"),
    ]]);
    expect(result).toMatchObject({ deficit: {
      position: { itemId: "policy-replay", itemRevisionId: "policy-replay-v2", placementNodeId: "store" },
      amount: stockAmount("1", "piece"), primary: parseQuantity("1", "piece"),
    } });
  }
  expect(result.replayed).toBe(true);
  expect(result.event.stockEffects.length).toBeGreaterThan(0);
  expect(result.event.stockEffects.every((effect) => effect.position.itemRevisionId === "policy-replay-v2")).toBe(true);
  /** A distinct later active revision cannot reinterpret the retained v2 allocation or its deficit. */
  const third = defineScalarInventoryItem({ itemId: "policy-replay", revisionId: "policy-replay-v3", axisId: "pieces", unit: "piece" });
  await inventory.catalog.extend({ operationId: "policy-replay-activate-v3", occurredAtEpochMs: time0,
    extension: { itemRevisions: [third], activeItemRevisionIds: { [third.itemId]: third.revisionId } } });
  const afterActivation = storage.readSegmentedStockHead();
  const readCatalog = storage.readInventoryCatalogRecords.bind(storage);
  /** A completed policy retry must not acquire the later active pointer or its definition. */
  let currentDefinitionReads = 0;
  const currentDefinition = vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation((input) => {
    if (input.keys.some((key) =>
      (key.kind === InventoryCatalogRecordKind.ActiveItem && key.id === third.itemId) ||
      (key.kind === InventoryCatalogRecordKind.ItemRevision && key.id === third.revisionId))) {
      currentDefinitionReads += 1;
      throw new Error("Policy replay acquired a later active definition.");
    }
    return readCatalog(input);
  });
  try {
    expect(await execute()).toEqual(result);
    expect(storage.readSegmentedStockHead()).toEqual(afterActivation);
    expect(currentDefinitionReads).toBe(0);
    expect(world).not.toHaveBeenCalled();
  } finally { currentDefinition.mockRestore(); }
});


it.each(["grouped", "standalone"])("shares catalogue extension retry identity across public interfaces (%s first)", async (firstInterface) => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage });
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Catalogue retry requested the complete world."));
  /** The same declaration can be retried through either public catalogue entry point. */
  const command = {
    /** Durable identity shared by both public calls. */
    operationId: "cross-interface-extension",
    /** Authored declaration time, independent of the retry time. */
    occurredAtEpochMs: time0,
    /** Actor attribution must survive both public entry points. */
    actorId: "catalogue-author",
    /** Original source party remains part of the retained command intent. */
    sourcePartyId: "catalogue-source",
    /** Original destination party remains part of the retained command intent. */
    destinationPartyId: "catalogue-destination",
    /** External document attribution is shared by grouped and standalone calls. */
    sourceReference: "catalogue:cross-interface",
    /** The authored approval reason is identical through either entry point. */
    reason: "Approve the same retained catalogue.",
    /** Application audit facts remain part of the shared command header. */
    metadata: { approvalId: "cross-interface-approval" },
    /** One retained definition and its explicit active pointer. */
    extension: itemExtension("cross-interface"),
  };
  const first = firstInterface === "grouped"
    ? await inventory.catalog.extend(command)
    : await publishInventoryCatalogExtension({ storage, ...command });
  const { extension, ...header } = command;
  expect(first.event).toMatchObject(header);
  const head = storage.readSegmentedStockHead();
  const retained = await storage.readOperation(command.operationId);
  const retry = firstInterface === "grouped"
    ? await publishInventoryCatalogExtension({ storage, ...command })
    : await inventory.catalog.extend(command);
  expect(retry).toEqual({ ...first, replayed: true });
  const changedActor = { ...command, actorId: "different-actor" };
  await expect(inventory.catalog.extend(changedActor)).rejects.toThrow("changed intent");
  await expect(publishInventoryCatalogExtension({ storage, ...changedActor })).rejects.toThrow("changed intent");
  expect(storage.readSegmentedStockHead()).toEqual(head);
  expect(await storage.readOperation(command.operationId)).toEqual(retained);
  expect(world).not.toHaveBeenCalled();
});


/** Both publication routes preserve complete sorted relationship buckets across bootstrap and later additions. */
it.each([false, true])("bootstraps transformation buckets and publishes single and bulk additions with stable pages (canonical=%s)", async (canonical) => {
  const from = defineScalarInventoryItem({
    itemId: "bootstrap-from", revisionId: "bootstrap-from-v1", axisId: "pieces", unit: "piece",
  });
  const to = defineScalarInventoryItem({
    itemId: "bootstrap-to", revisionId: "bootstrap-to-v1", axisId: "pieces", unit: "piece",
  });
  /** Every recipe has valid measured inputs/outputs and belongs to the same four relationship buckets. */
  const recipe = (transformationId: string, revisionId: string): InventoryTransformationDefinitionRevision => ({
    transformationId, revisionId,
    inputs: [{ lineId: "input", itemRevisionId: from.revisionId,
      amount: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")) }],
    outputs: [{ lineId: "output", itemRevisionId: to.revisionId,
      amount: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")) }],
  });
  /** Canonical stable-identity order deliberately presents decreasing exact revision IDs to bootstrap. */
  const transformations = Array.from({ length: 33 }, (_, index) => recipe(
    "bootstrap-recipe-" + String(index).padStart(3, "0"),
    "bootstrap-revision-" + String((32 - index) * 2).padStart(3, "0"),
  ));
  const catalog = defineInventoryCatalog({
    itemRevisions: [from, to],
    activeItemRevisionIds: { [from.itemId]: from.revisionId, [to.itemId]: to.revisionId },
    transformationRevisions: transformations,
    activeTransformationRevisionIds: Object.fromEntries(transformations.map((definition) =>
      [definition.transformationId, definition.revisionId])),
  });
  const original = createInMemoryInventoryDurableStorage();
  await createInventoryOnce({ storage: original, catalog }).catalog.publish({
    operationId: "bootstrap-source", occurredAtEpochMs: time0,
  });
  /** A second nonempty publication makes the durable commitment distinct from a one-step snapshot hash. */
  await createInventoryOnce({ storage: original }).catalog.extend({
    operationId: "bootstrap-unrelated-chain", occurredAtEpochMs: time1, extension: itemExtension("bootstrap-unrelated"),
  });
  /** Reopening a real published world exercises complete snapshot bootstrap with its retained chained commitment. */
  const publishedWorld = await original.readWorld();
  expect(inventoryCatalogRootFromSnapshot(publishedWorld.catalog)).not.toBe(publishedWorld.catalogCommitment);
  const storage = createInMemoryInventoryDurableStorage({ initialWorld: publishedWorld });
  const before = storage.readSegmentedStockHead();
  expect(before).toEqual(original.readSegmentedStockHead());
  expect(before.catalogRoot).toBe(publishedWorld.catalogCommitment);
  /** Input, output and both stable-item relationships must expose the same exact revision order. */
  const memberships = [
    { index: InventoryCatalogQueryIndex.TransformationsFromRevision, id: from.revisionId },
    { index: InventoryCatalogQueryIndex.TransformationsToRevision, id: to.revisionId },
    { index: InventoryCatalogQueryIndex.TransformationsForItem, id: from.itemId },
    { index: InventoryCatalogQueryIndex.TransformationsForItem, id: to.itemId },
  ];
  /** Independently enumerate the required ascending even identities; declaration order above is descending. */
  const expectedIds = Array.from({ length: 33 }, (_, index) =>
    "bootstrap-revision-" + String(index * 2).padStart(3, "0"));
  /** Check complete pages and their exclusive continuation cursor on the actual adapter buckets. */
  const expectPages = async (catalogRoot: string, ids: readonly string[], lastId: string): Promise<void> => {
    for (const membership of memberships) {
      /** Feed each returned cursor into the next page without reconstructing a cursor from its rows. */
      let cursor: string | undefined;
      for (let offset = 0; offset < ids.length; offset += 7) {
        const page = await storage.queryInventoryCatalogRecords({
          catalogRoot, ...membership, limit: 7,
          ...(cursor === undefined ? {} : { afterRevisionId: cursor }),
        });
        expect(page.records.map((record) => record.id)).toEqual(ids.slice(offset, offset + 7));
        expect(page.nextAfterRevisionId).toBe(offset + 7 < ids.length ? ids[offset + 6] : undefined);
        cursor = page.nextAfterRevisionId;
      }
      expect(await storage.queryInventoryCatalogRecords({
        /** Read the same accepted commitment that produced the preceding pages. */
        catalogRoot,
        ...membership,
        /** The caller supplies the actual last retained revision for this complete bucket. */
        afterRevisionId: lastId,
        /** A terminal page remains empty at the normal bounded page size. */
        limit: 7,
      })).toEqual({ records: [] });
    }
  };
  await expectPages(before.catalogRoot, expectedIds, "bootstrap-revision-064");
  for (const membership of memberships) {
    const page = await storage.queryInventoryCatalogRecords({
      catalogRoot: before.catalogRoot, ...membership, afterRevisionId: "bootstrap-revision-031", limit: 1,
    });
    expect(page.records.map((record) => record.id)).toEqual(["bootstrap-revision-032"]);
  }

  /** A real later append inserts an odd identity into the middle of each already sorted bootstrap bucket. */
  const inserted = recipe("bootstrap-recipe-later", "bootstrap-revision-031");
  /** Exercise the same public declarations through canonical and native admission. */
  const publisher = createInventoryOnce({
    /** Both routes share the same accepted catalogue and exact keyed store. */
    storage: canonical ? canonicalForwardingStorage(storage) : storage,
  });
  await publisher.catalog.extend({
    operationId: "bootstrap-later", occurredAtEpochMs: time1,
    extension: {
      transformationRevisions: [inserted],
      activeTransformationRevisionIds: { [inserted.transformationId]: inserted.revisionId },
    },
  });
  const after = storage.readSegmentedStockHead();
  expect(after.worldRevision).toBe(before.worldRevision + 1);
  expect(after.recordSequence).toBe(before.recordSequence + 1);
  expect(after.catalogRoot).not.toBe(before.catalogRoot);
  /** The one inserted odd identity belongs between its two retained even neighbors. */
  const singleIds = [...expectedIds.slice(0, 16), inserted.revisionId, ...expectedIds.slice(16)];
  await expectPages(after.catalogRoot, singleIds, "bootstrap-revision-064");
  const [exact] = await storage.readInventoryCatalogRecords({
    catalogRoot: after.catalogRoot,
    keys: [{ kind: InventoryCatalogRecordKind.TransformationRevision, id: inserted.revisionId }],
  });
  expect(exact).toMatchObject({
    kind: InventoryCatalogRecordKind.TransformationRevision, id: inserted.revisionId, definition: inserted,
  });

  /** One supported bulk declaration adds IDs before, within and after every retained relationship bucket. */
  const leadingIds = Array.from({
    /** Supply enough leading identities to exercise the merge threshold. */
    length: 17,
  }, /** Name each new leading revision independently of caller insertion order. */ (_, index) => "bootstrap-before-" + String(index).padStart(3, "0"));
  /** Interleave three new odd identities with existing even revisions. */
  const middleIds = ["bootstrap-revision-001", "bootstrap-revision-003", "bootstrap-revision-005"];
  /** Extend the sorted suffix beyond every retained revision. */
  const trailingIds = ["bootstrap-tail-000", "bootstrap-tail-001"];
  /** Submit the complete new definition set in reverse order to exercise the merge. */
  const additions = [...leadingIds, ...middleIds, ...trailingIds].reverse().map(
    /** Caller order is inverse to revision order; retained rows included below must not be indexed twice. */
    (revisionId) => recipe("bootstrap-recipe-" + revisionId, revisionId));
  /** Reuse one complete authored bulk declaration for exact replay and no-op controls. */
  const bulkCommand = {
    /** Retain the bulk publication under one stable retry identity. */
    operationId: "bootstrap-bulk",
    /** Publish after the earlier single-revision declaration. */
    occurredAtEpochMs: time2,
    /** Add immutable definitions and their matching active pointers together. */
    extension: {
      /** Include one retained definition to prove existing memberships are not duplicated. */
      transformationRevisions: [...additions, ...transformations.slice(0, 1)],
      /** Activate each new recipe under the exact revision supplied above. */
      activeTransformationRevisionIds: Object.fromEntries(additions.map(
        /** Activate each newly declared recipe while leaving retained active definitions untouched. */
        (definition) => [definition.transformationId, definition.revisionId])),
    },
  };
  /** Retain the successful result for receipt replay without another publication. */
  const bulk = await publisher.catalog.extend(bulkCommand);
  /** Bind every following page and exact read to the accepted bulk commitment. */
  const bulkHead = storage.readSegmentedStockHead();
  expect(bulkHead.worldRevision).toBe(after.worldRevision + 1);
  expect(bulkHead.recordSequence).toBe(after.recordSequence + 1);
  expect(bulkHead.catalogRoot).not.toBe(after.catalogRoot);
  /** Independently interleave the three new odd IDs with the original first three even IDs. */
  const bulkIds = [...leadingIds,
    "bootstrap-revision-000", "bootstrap-revision-001", "bootstrap-revision-002",
    "bootstrap-revision-003", "bootstrap-revision-004", "bootstrap-revision-005",
    ...singleIds.slice(3), ...trailingIds];
  await expectPages(bulkHead.catalogRoot, bulkIds, "bootstrap-tail-001");
  /** Compare all newly published immutable definitions independently of their index order. */
  const exactAdditions = await storage.readInventoryCatalogRecords({
    /** Read under the commitment that accepted the whole bulk declaration. */
    catalogRoot: bulkHead.catalogRoot,
    /** Address every new transformation revision by its exact retained key. */
    keys: additions.map(
      /** Read every exact revision introduced by the public bulk declaration. */
      (definition) => ({
        /** Query the immutable transformation-definition record family. */
        kind: InventoryCatalogRecordKind.TransformationRevision,
        /** Read the same exact identity declared by the public extension. */
        id: definition.revisionId,
      })),
  });
  expect(exactAdditions.map(
    /** Compare complete normalized recipe definitions, not only their bucket identities. */
    (record) => record?.kind === InventoryCatalogRecordKind.TransformationRevision ? record.definition : undefined))
    .toEqual(additions);
  for (const membership of memberships) {
    expect(() => storage.queryInventoryCatalogRecords({
      /** The earlier commitment no longer owns the updated relationship bucket. */
      catalogRoot: after.catalogRoot,
      ...membership,
      /** Retain the normal bounded page size while checking the stale fence. */
      limit: 7,
    }))
      .toThrow(InventoryCatalogRevisionConflictError);
    expect(storage.queryInventoryCatalogRecords({
      /** Query the accepted bulk commitment. */
      catalogRoot: bulkHead.catalogRoot,
      ...membership,
      /** Resume immediately after an inserted revision in the middle of the bucket. */
      afterRevisionId: "bootstrap-revision-001",
      /** Observe both the retained neighbor and next new identity. */
      limit: 2,
    }).records.map((record) => record.id)).toEqual(["bootstrap-revision-002", "bootstrap-revision-003"]);
  }
  expect(await publisher.catalog.extend(bulkCommand)).toEqual({
    ...bulk,
    /** Reuse the original completed publication and receipt. */
    replayed: true,
  });
  expect(storage.readSegmentedStockHead()).toEqual(bulkHead);

  /** A fresh identity with identical declarations advances only the receipt, leaving every bucket unchanged. */
  const noOp = await publisher.catalog.extend({
    ...bulkCommand,
    /** A fresh authored identity tests an unchanged declaration independently of replay. */
    operationId: "bootstrap-bulk-no-op",
  });
  /** A no-op declaration retains the catalogue root while recording its fresh receipt. */
  const noOpHead = storage.readSegmentedStockHead();
  expect(noOp.published).toBe(false);
  expect(noOpHead).toEqual({
    ...bulkHead,
    /** Record only the fresh operation receipt without changing catalogue membership. */
    worldRevision: bulkHead.worldRevision + 1,
  });
  await expectPages(noOpHead.catalogRoot, bulkIds, "bootstrap-tail-001");

  /** A valid recipe shape cannot replace the immutable meaning of an already published exact ID. */
  const collision = recipe("bootstrap-recipe-bootstrap-before-000", "bootstrap-before-000");
  await expect(publisher.catalog.extend({
    /** Attempt the conflicting immutable definition under a fresh operation identity. */
    operationId: "bootstrap-bulk-collision",
    /** Keep the occurrence valid while testing only definition collision. */
    occurredAtEpochMs: time2,
    /** Request the otherwise well-formed conflicting declaration through the public API. */
    extension: {
      /** Reuse a retained exact ID with different output meaning. */
      transformationRevisions: [{
        ...collision,
        /** A changed output quantity conflicts with the already retained recipe. */
        outputs: [{
          /** Preserve the recipe output line identity. */
          lineId: "output",
          /** Preserve its retained item definition while changing quantity. */
          itemRevisionId: to.revisionId,
          /** The complete exact amount differs from the original immutable recipe. */
          amount: scalarInventoryMeasurements("pieces", parseQuantity("2", "piece")),
        }],
      }],
    },
  })).rejects.toThrow("cannot be redefined");
  expect(storage.readSegmentedStockHead()).toEqual(noOpHead);
  expect(await storage.readOperation("bootstrap-bulk-collision")).toBeUndefined();
  await expectPages(noOpHead.catalogRoot, bulkIds, "bootstrap-tail-001");
});


it.each(["item", "revision", "inspection", "catalogue"])("keeps package reads on their required publication fence (%s)", async (mode) => {
  const storage = createInMemoryInventoryDurableStorage();
  const first = defineScalarInventoryItem({ itemId: "package-fence-tea", revisionId: "package-fence-tea-v1", unit: "piece" });
  const second = defineScalarInventoryItem({ itemId: first.itemId, revisionId: "package-fence-tea-v2", unit: "piece" });
  const unrelated = defineScalarInventoryItem({ itemId: "package-fence-peer", revisionId: "package-fence-peer-v1", unit: "piece" });
  const firstPackage = defineScalarInventoryPackaging({ item: first, revisionId: "package-fence-z", packageUnit: "box", contains: "10" });
  const secondPackage = defineScalarInventoryPackaging({ item: second, revisionId: "package-fence-a", packageUnit: "box", contains: "20" });
  const catalog = defineInventoryCatalog({
    itemRevisions: [first, second, unrelated], packagingRevisions: [firstPackage, secondPackage],
    activeItemRevisionIds: { [first.itemId]: second.revisionId, [unrelated.itemId]: unrelated.revisionId },
  });
  const inventory = createInventoryOnce({ storage, catalog, clock: clockAt(time1) });
  await inventory.catalog.publish({ operationId: "package-fence-base", occurredAtEpochMs: time0 });
  const before = storage.readSegmentedStockHead();
  /** A real catalogue publisher adds a third retained revision only in the catalogue-conflict control. */
  const addedItem = defineScalarInventoryItem({ itemId: first.itemId, revisionId: "package-fence-tea-v3", unit: "piece" });
  const addedPackage = defineScalarInventoryPackaging({ item: addedItem, revisionId: "package-fence-m", packageUnit: "box", contains: "30" });
  /** Count real peer publications while the selected catalogue pages are pending. */
  let peerPublications = 0;
  /** Async catalogue pages are part of the public storage reader contract. */
  const reader: InventoryCatalogKeyedReader = storage;
  const query = reader.queryInventoryCatalogRecords.bind(reader);
  const pages = vi.spyOn(reader, "queryInventoryCatalogRecords").mockImplementation(
    /** Return genuine retained records after an unrelated writer advances the stock head. */
    async (input) => {
      const page = await query(input);
      if (input.index === InventoryCatalogQueryIndex.PackagingByItemRevision && mode === "catalogue" && peerPublications === 0) {
        peerPublications += 1;
        await inventory.catalog.extend({
          operationId: "package-fence-peer-catalogue", occurredAtEpochMs: time1,
          extension: { itemRevisions: [addedItem], packagingRevisions: [addedPackage] },
        });
      } else if (input.index === InventoryCatalogQueryIndex.PackagingByItemRevision && mode !== "catalogue" &&
          (mode !== "inspection" || peerPublications === 0)) {
        peerPublications += 1;
        await inventory.stock.receive({
          operationId: "package-fence-peer-" + peerPublications, occurredAtEpochMs: time1,
          to: { itemId: unrelated.itemId, placementNodeId: "package-fence-peer-store" }, amount: stockAmount("1", "piece"),
        });
      }
      return page;
    },
  );
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Package family read materialized stock history."));
  try {
    if (mode === "inspection") {
      const inspection = await inventory.catalog.inspectItem({ itemId: first.itemId });
      expect(inspection.packagingRevisions).toEqual([secondPackage, firstPackage]);
      expect(inspection).toMatchObject({ worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
      expect(pages.mock.calls.filter(
        /** A world-fenced inspection must reacquire the selected family after the intervening receipt. */
        ([input]) => input.index === InventoryCatalogQueryIndex.ItemRevisionsByItem,
      )).toHaveLength(2);
    } else {
      const listed = await inventory.read.packagingRevisions({
        itemId: first.itemId, ...(mode === "revision" ? { itemRevisionId: first.revisionId } : {}),
      });
      expect(listed).toEqual(mode === "revision" ? [firstPackage]
        : mode === "catalogue" ? [secondPackage, addedPackage, firstPackage] : [secondPackage, firstPackage]);
      expect(peerPublications).toBe(mode === "item" ? 2 : 1);
    }
    const after = storage.readSegmentedStockHead();
    expect(after).toMatchObject({ worldRevision: before.worldRevision + peerPublications, recordSequence: before.recordSequence + peerPublications });
    if (mode === "catalogue") expect(after.catalogRoot).not.toBe(before.catalogRoot);
    else expect(after.catalogRoot).toBe(before.catalogRoot);
    expect(world).not.toHaveBeenCalled();
  } finally {
    pages.mockRestore();
    world.mockRestore();
  }
});

it.each([false, true])("lists configured packages only while bootstrap remains available (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const configuredItem = defineScalarInventoryItem({ itemId: "package-bootstrap", revisionId: "package-bootstrap-configured", unit: "piece" });
  const configuredPackage = defineScalarInventoryPackaging({ item: configuredItem, revisionId: "package-bootstrap-configured-box", packageUnit: "box", contains: "10" });
  const catalog = defineInventoryCatalog({
    itemRevisions: [configuredItem], packagingRevisions: [configuredPackage],
    activeItemRevisionIds: { [configuredItem.itemId]: configuredItem.revisionId },
  });
  const inventory = createInventoryOnce({ storage, catalog });
  expect(await inventory.read.packagingRevisions({ itemId: configuredItem.itemId })).toEqual([configuredPackage]);
  await createInventoryOnce({ storage }).catalog.extend({
    operationId: "package-bootstrap-eventless", occurredAtEpochMs: time0, extension: {},
  });
  expect(backing.readSegmentedStockHead()).toMatchObject({ worldRevision: 1, recordSequence: 0 });
  expect(await inventory.read.packagingRevisions({ itemId: configuredItem.itemId })).toEqual([configuredPackage]);
  const publishedItem = defineScalarInventoryItem({ itemId: configuredItem.itemId, revisionId: "package-bootstrap-published", unit: "piece" });
  const publishedPackage = defineScalarInventoryPackaging({ item: publishedItem, revisionId: "package-bootstrap-published-box", packageUnit: "box", contains: "20" });
  await createInventoryOnce({ storage }).catalog.extend({
    operationId: "package-bootstrap-published", occurredAtEpochMs: time1,
    extension: { itemRevisions: [publishedItem], packagingRevisions: [publishedPackage], activeItemRevisionIds: { [publishedItem.itemId]: publishedItem.revisionId } },
  });
  expect(await inventory.read.packagingRevisions({ itemId: configuredItem.itemId })).toEqual([publishedPackage]);
});

it("uses catalogue-only exact receipt capture while unrelated native receipts advance every capture", async () => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage, clock: clockAt(time2) });
  const selected = itemExtension("receipt-stock-contention").itemRevisions[0];
  const unrelated = itemExtension("receipt-stock-peer").itemRevisions[0];
  await inventory.catalog.extend({ operationId: "receipt-stock-base", occurredAtEpochMs: time0, extension: {
    itemRevisions: [selected, unrelated],
    activeItemRevisionIds: { [selected.itemId]: selected.revisionId, [unrelated.itemId]: unrelated.revisionId },
  } });
  const before = storage.readSegmentedStockHead();
  const readRecords = storage.readInventoryCatalogRecords.bind(storage);
  /** Each selected catalogue capture overlaps one real native publication in an unrelated physical pool. */
  let publications = 0;
  const reader: InventoryCatalogKeyedReader = storage;
  const definitions = vi.spyOn(reader, "readInventoryCatalogRecords").mockImplementation(async (input) => {
    const rows = await readRecords(input);
    if (input.keys.some((key) => key.kind === InventoryCatalogRecordKind.ActiveItem && key.id === selected.itemId)) {
      publications += 1;
      await inventory.stock.receive({ operationId: "receipt-stock-peer-" + publications, occurredAtEpochMs: time1,
        to: { itemId: unrelated.itemId, placementNodeId: "elsewhere" }, amount: stockAmount("1", "piece") });
    }
    return rows;
  });
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Exact receipt materialized the world."));
  const commit = vi.spyOn(storage, "commitSegmentedStockEvent");
  try {
    const command = { operationId: "receipt-stock-selected", occurredAtEpochMs: time1,
      to: { itemId: selected.itemId, placementNodeId: "store" }, amount: stockAmount("3", "piece") };
    const received = await inventory.stock.receive(command);
    expect(received.replayed).toBe(false);
    expect(publications).toBe(1);
    expect(commit.mock.calls.map(([input]) => input.operationId)).toEqual(["receipt-stock-peer-1", command.operationId]);
    expect(storage.readSegmentedStockHead()).toEqual({ ...before,
      worldRevision: before.worldRevision + 2, recordSequence: before.recordSequence + 2 });
    expect(storage.readPositionSegment().positionsByItemRevision(selected.revisionId).map(({ key, measurements }) => [key, measurements.primary.quantity]))
      .toEqual([[{ itemId: selected.itemId, itemRevisionId: selected.revisionId, placementNodeId: "store" }, parseQuantity("3", "piece")]]);
    expect(storage.readPositionSegment().positionsByItemRevision(unrelated.revisionId).map(({ measurements }) => measurements.primary.quantity))
      .toEqual([parseQuantity("1", "piece")]);
    expect(await inventory.stock.receive(command)).toEqual({ ...received, replayed: true });
    expect(publications).toBe(1);
    expect(world).not.toHaveBeenCalled();
  } finally {
    definitions.mockRestore(); world.mockRestore(); commit.mockRestore();
  }
});

it("returns the matching winner when exact receipt catalogue acquisition rejects", async () => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage, clock: clockAt(time2) });
  const item = itemExtension("receipt-read-failure").itemRevisions[0];
  await inventory.catalog.extend({ operationId: "receipt-read-base", occurredAtEpochMs: time0,
    extension: itemExtension(item.itemId) });
  const command = { operationId: "receipt-read-winner", occurredAtEpochMs: time1,
    to: { itemId: item.itemId, placementNodeId: "store" }, amount: stockAmount("3", "piece") };
  const before = storage.readSegmentedStockHead();
  const readRecords = storage.readInventoryCatalogRecords.bind(storage);
  /** Fail only the first contender's read after the second real command has published the same identity. */
  let pendingFailure = true;
  /** Preserve the actual peer result independently of the contender being asserted. */
  let winner: Awaited<ReturnType<typeof inventory.stock.receive>> | undefined;
  const reader: InventoryCatalogKeyedReader = storage;
  const definitions = vi.spyOn(reader, "readInventoryCatalogRecords").mockImplementation(async (input) => {
    if (pendingFailure && input.keys.some((key) => key.kind === InventoryCatalogRecordKind.ActiveItem && key.id === item.itemId)) {
      pendingFailure = false;
      winner = await inventory.stock.receive(command);
      throw new Error("Exact catalogue read failed after the matching peer completed.");
    }
    return readRecords(input);
  });
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Receipt read recovery materialized the world."));
  const commit = vi.spyOn(storage, "commitSegmentedStockEvent");
  try {
    const [settled] = await Promise.allSettled([inventory.stock.receive(command)]);
    expect(winner?.replayed).toBe(false);
    expect((await storage.readOperation(command.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
    expect(commit.mock.calls.map(([input]) => input.operationId)).toEqual([command.operationId]);
    expect(storage.readSegmentedStockHead()).toEqual({ ...before,
      worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
    expect(storage.readPositionSegment().positionsByItemRevision(item.revisionId).map(({ key, measurements }) => [key, measurements.primary.quantity]))
      .toEqual([[{ itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "store" }, parseQuantity("3", "piece")]]);
    expect(settled).toEqual({ status: "fulfilled", value: { ...winner, replayed: true } });
    expect(world).not.toHaveBeenCalled();
  } finally {
    definitions.mockRestore(); world.mockRestore(); commit.mockRestore();
  }
});

it.each([false, true])("replays interrupted catalogue extensions with normalized dimension order (canonical=%s)", async (canonical) => {
  const item = defineScalarInventoryItem({
    itemId: "ordered-extension", revisionId: "ordered-extension-v1", axisId: "pieces", unit: "piece",
    qualifiedDimensions: [
      { dimensionId: "a", description: "First dimension." },
      { dimensionId: "z", description: "Last dimension." },
    ],
  });
  const operationId = "ordered-extension-publish";
  /** Interrupt the actual publication once after its immutable plan has been retained. */
  let interrupted = false;
  const backing = createInMemoryInventoryDurableStorage({ failpoint: (point) => {
    if (!interrupted && point.operationId === operationId &&
        point.stage === InventoryStorageWriteStage.Begin && point.timing === "after") {
      interrupted = true;
      throw new Error("Interrupted ordered extension.");
    }
  } });
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const before = backing.readSegmentedStockHead();
  const command = { storage, operationId, occurredAtEpochMs: time0,
    extension: { itemRevisions: [{ ...item, qualifiedDimensions: [...item.qualifiedDimensions].reverse() }],
      activeItemRevisionIds: { [item.itemId]: item.revisionId } } };
  await expect(publishInventoryCatalogExtension(command)).rejects.toThrow("Interrupted ordered extension.");
  const applying = await backing.readOperation(operationId);
  expect(applying?.state).toBe(InventoryDurableOperationState.Applying);
  expect(backing.readSegmentedStockHead()).toEqual(before);
  const replayed = await publishInventoryCatalogExtension({ ...command,
    extension: { ...command.extension, itemRevisions: [item] } });
  expect(replayed).toMatchObject({ published: true, replayed: true, receipt: applying?.receipt });
  expect((await backing.readOperation(operationId))?.state).toBe(InventoryDurableOperationState.Completed);
  expect(backing.readSegmentedStockHead()).toMatchObject({
    worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1,
  });
  expect(await createInventoryOnce({ storage }).catalog.activeItem(item.itemId)).toEqual(item);
  await expect(publishInventoryCatalogExtension({ ...command,
    extension: { ...command.extension, itemRevisions: [{ ...item,
      qualifiedDimensions: [{ dimensionId: "a", description: "Changed dimension." }, ...item.qualifiedDimensions.slice(1)] }] },
  })).rejects.toThrow("changed intent");
});

it.each([false, true])("normalizes repeated item definitions before immutable extension admission (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const inventory = createInventoryOnce({ storage });
  /** Plain typed declarations may provide the unordered dimension set in any order. */
  const item = {
    ...defineScalarInventoryItem({
      itemId: "repeated-dimensions", revisionId: "repeated-dimensions-v1", axisId: "pieces", unit: "piece",
    }),
    qualifiedDimensions: [
      { dimensionId: "z", description: "Last dimension." },
      { dimensionId: "a", description: "First dimension." },
    ],
  };
  const world = canonical ? undefined : vi.spyOn(backing, "readWorld")
    .mockRejectedValue(new Error("Repeated catalogue admission materialized the world."));
  try {
    await inventory.catalog.extend({
      operationId: "repeated-dimensions-first", occurredAtEpochMs: time0,
      extension: { itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } },
    });
    const retained = await inventory.catalog.itemRevision(item.revisionId);
    expect(retained.qualifiedDimensions).toEqual([
      { dimensionId: "a", description: "First dimension." },
      { dimensionId: "z", description: "Last dimension." },
    ]);
    const packaging = defineScalarInventoryPackaging({
      item, revisionId: "repeated-dimensions-box", packageUnit: "box", contains: "10",
    });
    const before = backing.readSegmentedStockHead();
    const published = await inventory.catalog.extend({
      operationId: "repeated-dimensions-package", occurredAtEpochMs: time1,
      extension: { itemRevisions: [item], packagingRevisions: [packaging] },
    });
    expect(published).toMatchObject({ published: true, replayed: false });
    expect(await inventory.catalog.itemRevision(item.revisionId)).toEqual(retained);
    expect(await inventory.catalog.packagingRevision(packaging.revisionId)).toEqual(packaging);
    expect(backing.readSegmentedStockHead()).toMatchObject({
      worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1,
    });
    const publishedHead = backing.readSegmentedStockHead();
    for (const dimension of [
      { dimensionId: "a", description: "Changed description." },
      { dimensionId: "different", description: "First dimension." },
    ]) {
      await expect(inventory.catalog.extend({
        operationId: "repeated-dimensions-change-" + dimension.dimensionId, occurredAtEpochMs: time2,
        extension: { itemRevisions: [{ ...item, qualifiedDimensions: [
          { dimensionId: "z", description: "Last dimension." }, dimension,
        ] }] },
      })).rejects.toThrow("cannot be redefined");
    }
    expect(await inventory.catalog.itemRevision(item.revisionId)).toEqual(retained);
    expect(backing.readSegmentedStockHead()).toEqual(publishedHead);
    expect(world?.mock.calls ?? []).toHaveLength(0);
  } finally {
    world?.mockRestore();
  }
});

it.each([
  { canonical: false, maxRevisionRetries: 1 }, { canonical: true, maxRevisionRetries: 1 },
  { canonical: false, maxRevisionRetries: 2 }, { canonical: true, maxRevisionRetries: 2 },
])("bounds catalogue publication fences after a stock-only race (canonical=$canonical, attempts=$maxRevisionRetries)", async ({ canonical, maxRevisionRetries }) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const inventory = createInventoryOnce({ storage });
  const peer = createInventoryOnce({ storage: backing });
  await inventory.catalog.extend({ operationId: "bounded-catalog-base", occurredAtEpochMs: time0,
    extension: itemExtension("bounded-stock") });
  const before = backing.readSegmentedStockHead();
  const operationId = "bounded-catalog-publish";
  /** Count only this command's real publication fences, leaving the peer receipt unmodified. */
  let publicationAttempts = 0;
  /** Keep the actual peer publication head for the exhausted-budget assertion. */
  let peerHead = before;
  /** Advance stock without changing the catalogue before this command's first fence. */
  const publishPeer = async (): Promise<void> => {
    publicationAttempts += 1;
    if (publicationAttempts !== 1) return;
    await peer.stock.receive({ operationId: "bounded-catalog-peer", occurredAtEpochMs: time1,
      to: { itemId: "bounded-stock", placementNodeId: "store" }, amount: stockAmount("1", "piece") });
    peerHead = backing.readSegmentedStockHead();
    expect(peerHead).toEqual({ ...before, worldRevision: before.worldRevision + 1,
      recordSequence: before.recordSequence + 1 });
  };
  /** Restore the one route-specific fence interceptor after the public command settles. */
  let restore = (): void => {};
  if (canonical) {
    const begin = storage.begin.bind(storage);
    const intercepted = vi.spyOn(storage, "begin").mockImplementation(async (input) => {
      if (input.operationId === operationId) await publishPeer();
      return begin(input);
    });
    restore = () => { intercepted.mockRestore(); };
  } else {
    const commit = backing.commitSegmentedCatalogOperation.bind(backing);
    const intercepted = vi.spyOn(backing, "commitSegmentedCatalogOperation").mockImplementation(async (input) => {
      if (input.operationId === operationId) await publishPeer();
      return commit(input);
    });
    restore = () => { intercepted.mockRestore(); };
  }
  try {
    const pending = publishInventoryCatalogExtension({ storage, operationId, occurredAtEpochMs: time1,
      extension: itemExtension("bounded-pending"), maxRevisionRetries });
    if (maxRevisionRetries === 1) {
      await expect(pending).rejects.toThrow(/after 1 attempts/);
      expect(await backing.readOperation(operationId)).toBeUndefined();
      expect(backing.readSegmentedStockHead()).toEqual(peerHead);
    } else {
      const result = await pending;
      expect(result).toMatchObject({ published: true, replayed: false, receipt: { worldRevision: before.worldRevision + 2 } });
      expect(await inventory.catalog.activeItem("bounded-pending")).toEqual(itemExtension("bounded-pending").itemRevisions[0]);
      expect(backing.readSegmentedStockHead().recordSequence).toBe(before.recordSequence + 2);
    }
    expect(publicationAttempts).toBe(maxRevisionRetries);
    expect(await peer.read.positions({ itemId: "bounded-stock" })).toMatchObject([
      { key: { itemId: "bounded-stock", placementNodeId: "store" },
        measurements: { primary: { quantity: parseQuantity("1", "piece") } } },
    ]);
  } finally { restore(); }
});


for (const family of ["composition", "transformation", "collection", "fungibility"] as const) {
  it.each([false, true])("normalizes repeated " + family + " declarations before immutable extension admission (canonical=%s)", async (canonical) => {
    const a = itemExtension("family-a").itemRevisions[0];
    const b = itemExtension("family-b").itemRevisions[0];
    const tradePack = itemExtension("family-trade-pack").itemRevisions[0];
    const itemRevisions = [a, b, tradePack];
    const packaging = defineScalarInventoryPackaging({
      item: tradePack, revisionId: "family-pack", packageUnit: "pack", contains: "1",
    });
    const amount = scalarInventoryMeasurements("pieces", parseQuantity("1", "piece"));
    const composition = defineInventoryComposition({
      definition: {
        compositionId: "family-open", revisionId: "family-open-v1", sourcePackagingRevisionId: packaging.revisionId,
        outputs: [
          { outputId: "a", itemRevisionId: a.revisionId, lotPolicy: InventoryCompositionOutputLotPolicy.None,
            amount: { kind: InventoryCompositionOutputAmountKind.Measured, measurements: amount } },
          { outputId: "z", itemRevisionId: b.revisionId, lotPolicy: InventoryCompositionOutputLotPolicy.None,
            amount: { kind: InventoryCompositionOutputAmountKind.Measured, measurements: amount } },
        ],
      },
      itemRevisions, packagingRevisions: [packaging],
    });
    const transformation = defineInventoryTransformation({
      definition: {
        transformationId: "family-convert", revisionId: "family-convert-v1",
        inputs: [{ lineId: "input-a", itemRevisionId: a.revisionId, amount }, { lineId: "input-z", itemRevisionId: b.revisionId, amount }],
        outputs: [{ lineId: "output-a", itemRevisionId: a.revisionId, amount }, { lineId: "output-z", itemRevisionId: b.revisionId, amount }],
      },
      itemRevisions,
    });
    const collection: InventoryCollectionDefinitionRevision = {
      collectionId: "family-set", revisionId: "family-set-v1",
      members: [
        { kind: InventoryCollectionMemberKind.ItemRevision, revisionId: a.revisionId },
        { kind: InventoryCollectionMemberKind.ItemRevision, revisionId: b.revisionId },
      ],
    };
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "family-pool", revisionId: "family-pool-v1", basisAxisId: "equivalent", basisUnit: "equivalent",
      members: [{ item: a }, { item: b }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions, activeItemRevisionIds: { [a.itemId]: a.revisionId, [b.itemId]: b.revisionId, [tradePack.itemId]: tradePack.revisionId },
      packagingRevisions: [packaging],
      compositionRevisions: [composition], activeCompositionRevisionIds: { [composition.compositionId]: composition.revisionId },
      transformationRevisions: [transformation], activeTransformationRevisionIds: { [transformation.transformationId]: transformation.revisionId },
      collectionRevisions: [collection], activeCollectionRevisionIds: { [collection.collectionId]: collection.revisionId },
      fungibilityRevisions: [pool], activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    /** Each declaration repeats one retained unordered family without mutating the original definition. */
    const repeats: Record<typeof family, InventoryCatalogExtension> = {
      composition: { compositionRevisions: [{ ...composition, outputs: [...composition.outputs].reverse() }] },
      transformation: { transformationRevisions: [{ ...transformation, inputs: [...transformation.inputs].reverse(), outputs: [...transformation.outputs].reverse() }] },
      collection: { collectionRevisions: [{ ...collection, members: [...collection.members].reverse() }] },
      fungibility: { fungibilityRevisions: [{ ...pool, members: [...pool.members].reverse() }] },
    };
    /** A true quantity or membership change remains a redefinition for each retained family. */
    const changes: Record<typeof family, InventoryCatalogExtension> = {
      composition: { compositionRevisions: [{ ...composition, outputs: composition.outputs.map(/** Change a retained output amount without changing its identity. */ (output) => ({
        ...output, amount: { kind: InventoryCompositionOutputAmountKind.Measured,
          measurements: scalarInventoryMeasurements("pieces", parseQuantity("2", "piece")) },
      })) }] },
      transformation: { transformationRevisions: [{ ...transformation, outputs: transformation.outputs.map(/** Change a retained transformation output while keeping its exact identity. */ (output) => ({
        ...output, amount: scalarInventoryMeasurements("pieces", parseQuantity("2", "piece")),
      })) }] },
      collection: { collectionRevisions: [{ ...collection, members: collection.members.slice(0, 1) }] },
      fungibility: { fungibilityRevisions: [{ ...pool, members: pool.members.map(/** Change the conversion ratio of the retained pool member. */ (member) => ({
        ...member, poolQuantity: parseQuantity("2", pool.basisUnit),
      })) }] },
    };
    /** Exact retained record keys make the post-publication observation independent of family list ordering. */
    const keys: Record<typeof family, InventoryCatalogKey> = {
      composition: { kind: InventoryCatalogRecordKind.CompositionRevision, id: composition.revisionId },
      transformation: { kind: InventoryCatalogRecordKind.TransformationRevision, id: transformation.revisionId },
      collection: { kind: InventoryCatalogRecordKind.CollectionRevision, id: collection.revisionId },
      fungibility: { kind: InventoryCatalogRecordKind.FungibilityRevision, id: pool.revisionId },
    };
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    await publishInventoryCatalogIfChanged({ storage, catalog, operationId: "family-seed", occurredAtEpochMs: time0 });
    const inventory = createInventoryOnce({ storage, clock: clockAt(time2) });
    const before = backing.readSegmentedStockHead();
    const retained = await backing.readInventoryCatalogRecords({ catalogRoot: before.catalogRoot, keys: [keys[family]] });
    const world = canonical ? undefined : vi.spyOn(backing, "readWorld")
      .mockRejectedValue(new Error("Repeated family admission requested a complete world."));
    try {
      const unrelated = itemExtension("unrelated-family-item");
      const extension = { ...repeats[family], ...unrelated };
      const command = { operationId: "family-repeat", occurredAtEpochMs: time1, extension };
      const result = await inventory.catalog.extend(command);
      expect(result).toMatchObject({ published: true, replayed: false });
      expect(await inventory.catalog.activeItem("unrelated-family-item")).toEqual(unrelated.itemRevisions[0]);
      const after = backing.readSegmentedStockHead();
      expect(await backing.readInventoryCatalogRecords({ catalogRoot: after.catalogRoot, keys: [keys[family]] })).toEqual(retained);
      expect(after).toMatchObject({ worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
      expect(await inventory.catalog.extend(command)).toEqual({ ...result, replayed: true });
      await expect(inventory.catalog.extend({ operationId: "family-changed", occurredAtEpochMs: time2, extension: changes[family] }))
        .rejects.toThrow("cannot be redefined");
      expect(backing.readSegmentedStockHead()).toEqual(after);
      expect(extendInventoryCatalog({ catalog, ...repeats[family] })).toBe(catalog);
      expect(() => extendInventoryCatalog({ catalog, ...changes[family] })).toThrow("cannot be redefined");
      expect(world?.mock.calls ?? []).toHaveLength(0);
    } finally {
      world?.mockRestore();
    }
  });
}


it("reads each present or absent composition binding once during item inspection", async () => {
  const source = itemExtension("inspection-pack").itemRevisions[0];
  const output = itemExtension("inspection-output").itemRevisions[0];
  const bound = defineScalarInventoryPackaging({ item: source, revisionId: "inspection-bound", packageUnit: "pack", contains: "1" });
  const plain = defineScalarInventoryPackaging({ item: source, revisionId: "inspection-plain", packageUnit: "pack", contains: "2" });
  const composition = defineInventoryComposition({
    definition: {
      compositionId: "inspection-open", revisionId: "inspection-open-v1", sourcePackagingRevisionId: bound.revisionId,
      outputs: [{ outputId: "component", itemRevisionId: output.revisionId, lotPolicy: InventoryCompositionOutputLotPolicy.None,
        amount: { kind: InventoryCompositionOutputAmountKind.Measured,
          measurements: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")) } }],
    },
    itemRevisions: [source, output], packagingRevisions: [bound, plain],
  });
  const catalog = defineInventoryCatalog({
    itemRevisions: [source, output], activeItemRevisionIds: { [source.itemId]: source.revisionId, [output.itemId]: output.revisionId },
    packagingRevisions: [bound, plain], compositionRevisions: [composition],
    activeCompositionRevisionIds: { [composition.compositionId]: composition.revisionId },
  });
  const storage = createInMemoryInventoryDurableStorage();
  await publishInventoryCatalogIfChanged({ storage, catalog, operationId: "inspection-seed", occurredAtEpochMs: time0 });
  const inventory = createInventoryOnce({ storage });
  const before = storage.readSegmentedStockHead();
  const records = vi.spyOn(storage, "readInventoryCatalogRecords");
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Item inspection materialized the complete world."));
  try {
    const inspection = await inventory.catalog.inspectItem({ itemId: source.itemId, includeCompositions: true });
    expect(inspection).toMatchObject({ worldRevision: before.worldRevision, recordSequence: before.recordSequence });
    expect(inspection.packagingRevisions).toEqual([bound, plain]);
    expect(inspection.compositions).toEqual([composition]);
    expect(inspection.compositionOutputItemRevisions).toEqual([output]);
    expect(records.mock.calls.flatMap(
      /** Count exact binding keys submitted to the adapter, including the known absent plain package. */
      ([input]) => input.keys.filter((key) => key.kind === InventoryCatalogRecordKind.SourceComposition).map((key) => key.id),
    ).sort()).toEqual([bound.revisionId, plain.revisionId]);
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(world).not.toHaveBeenCalled();
  } finally {
    records.mockRestore(); world.mockRestore();
  }
});

it("starts allocation pool reads after catalogue-only capture during unrelated stock contention", async () => {
  const selected = itemExtension("allocation-selected").itemRevisions[0];
  const peer = itemExtension("allocation-peer").itemRevisions[0];
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage, clock: clockAt(time2) });
  await inventory.catalog.extend({ operationId: "allocation-base", occurredAtEpochMs: time0, extension: {
    itemRevisions: [selected, peer], activeItemRevisionIds: { [selected.itemId]: selected.revisionId, [peer.itemId]: peer.revisionId },
  } });
  await inventory.stock.receive({ operationId: "allocation-stock", occurredAtEpochMs: time0,
    to: { itemId: selected.itemId, placementNodeId: "store" }, amount: stockAmount("5", "piece") });
  const before = storage.readSegmentedStockHead();
  /** The peer remains active until the preview starts its first physical pool read. */
  let poolStarted = false;
  /** Every competing publication is a genuine unrelated receipt through the public facade. */
  let peerPublications = 0;
  const reader: InventoryCatalogKeyedReader = storage;
  const readRecords = reader.readInventoryCatalogRecords.bind(reader);
  const records = vi.spyOn(reader, "readInventoryCatalogRecords").mockImplementation(
    /** Interleave real stock only during opening definition reads, keeping the catalogue root unchanged. */
    async (input) => {
      const rows = await readRecords(input);
      if (!poolStarted && input.keys.some((key) => key.kind === InventoryCatalogRecordKind.ActiveItem && key.id === selected.itemId)) {
        peerPublications += 1;
        await inventory.stock.receive({ operationId: "allocation-peer-" + peerPublications, occurredAtEpochMs: time1,
          to: { itemId: peer.itemId, placementNodeId: "elsewhere" }, amount: stockAmount("1", "piece") });
      }
      return rows;
    },
  );
  const readPool = storage.readSegmentedStockPool.bind(storage);
  const pools = vi.spyOn(storage, "readSegmentedStockPool").mockImplementation(
    /** The first physical read ends the finite contention window without fabricating any head. */
    (input) => { poolStarted = true; return readPool(input); },
  );
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Allocation preview materialized the complete world."));
  try {
    const plan = await inventory.read.planAllocation({
      selector: { itemId: selected.itemId, placementNodeIds: ["store"] },
      amount: stockAmount("3", "piece"), method: InventoryAllocationMethod.Fifo, atEpochMs: time2,
    });
    expect(plan.shortfall).toEqual(parseQuantity("0", "piece"));
    expect(plan.lines.map(
      /** Observe the actual selected position and exact allocated quantity from the accepted pool. */
      (line) => ({ position: line.position, quantity: line.allocatedPrimary }),
    )).toEqual([{ position: { itemId: selected.itemId, itemRevisionId: selected.revisionId, placementNodeId: "store" },
      quantity: parseQuantity("3", "piece") }]);
    expect(peerPublications).toBe(1);
    expect(pools).toHaveBeenCalledTimes(2);
    expect(storage.readSegmentedStockHead()).toEqual({ ...before,
      worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
    expect(storage.readPositionSegment().positionsByItemRevision(selected.revisionId).map(
      /** Preview leaves the selected physical stock untouched. */
      (position) => position.measurements.primary.quantity,
    )).toEqual([parseQuantity("5", "piece")]);
    expect(world).not.toHaveBeenCalled();
  } finally {
    records.mockRestore(); pools.mockRestore(); world.mockRestore();
  }
});


it.each([8, 16])("activates a retained composition without traversing its %i-edge output graph", async (chainLength) => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage });
  const even = defineScalarInventoryItem({ itemId: "pointer-even", revisionId: "pointer-even-v1", axisId: "pieces", unit: "piece" });
  const odd = defineScalarInventoryItem({ itemId: "pointer-odd", revisionId: "pointer-odd-v1", axisId: "pieces", unit: "piece" });
  const itemRevisions = [even, odd];
  const packagingRevisions: ReturnType<typeof defineScalarInventoryPackaging>[] = [];
  const compositionRevisions: ReturnType<typeof defineInventoryComposition>[] = [];
  const activeCompositionRevisionIds: Record<string, string> = {};
  for (let index = 0; index <= chainLength + 1; index += 1) {
    packagingRevisions.push(defineScalarInventoryPackaging({
      revisionId: "pointer-package-" + index, item: index % 2 === 0 ? even : odd,
      packageUnit: "pack-" + index, contains: "1",
    }));
  }
  /** A leaf-directed immutable graph supplies real retained output dependencies. */
  for (let index = 1; index <= chainLength + 1; index += 1) {
    const source = packagingRevisions[index];
    const output = packagingRevisions[index === chainLength + 1 ? 0 : index - 1];
    if (source === undefined || output === undefined) throw new Error("Missing pointer activation fixture package.");
    /** The last independent source provides the current revision of the head's stable composition. */
    const compositionId = index >= chainLength - 1 ? "pointer-root" : "pointer-composition-" + index;
    const revisionId = "pointer-composition-v" + index;
    compositionRevisions.push(defineInventoryComposition({
      definition: {
        compositionId, revisionId, sourcePackagingRevisionId: source.revisionId,
        outputs: [{
          outputId: "output", itemRevisionId: output.itemRevisionId,
          lotPolicy: InventoryCompositionOutputLotPolicy.None,
          amount: { kind: InventoryCompositionOutputAmountKind.Package, packagingRevisionId: output.revisionId, packageCount: 1 },
        }],
      },
      itemRevisions, packagingRevisions: [source, output],
    }));
    activeCompositionRevisionIds[compositionId] = revisionId;
  }
  await inventory.catalog.extend({
    operationId: "pointer-chain-publish", occurredAtEpochMs: time0,
    extension: { itemRevisions, packagingRevisions, compositionRevisions, activeCompositionRevisionIds,
      activeItemRevisionIds: { [even.itemId]: even.revisionId, [odd.itemId]: odd.revisionId } },
  });
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Pointer activation requested the complete world."));
  const reads = vi.spyOn(storage, "readInventoryCatalogRecords");
  const result = await inventory.catalog.extend({
    operationId: "pointer-chain-activate", occurredAtEpochMs: time1,
    extension: { activeCompositionRevisionIds: { "pointer-root": "pointer-composition-v" + chainLength } },
  });
  /** Capture publication reads before the independent selected-pointer observation below. */
  const sourceReads = reads.mock.calls.flatMap(
    /** Count real exact-key requests, including any repeated binding request. */
    ([input]) => input.keys,
  ).filter(
    /** Only source ownership bindings can expand the retained output graph. */
    (key) => key.kind === InventoryCatalogRecordKind.SourceComposition,
  );
  expect(result).toMatchObject({ published: true, replayed: false });
  expect(await storage.readInventoryCatalogRecords({
    catalogRoot: storage.readSegmentedStockHead().catalogRoot,
    keys: [{ kind: InventoryCatalogRecordKind.ActiveComposition, id: "pointer-root" }],
  })).toMatchObject([{ kind: InventoryCatalogRecordKind.ActiveComposition, id: "pointer-root", revisionId: "pointer-composition-v" + chainLength }]);
  expect(sourceReads).toEqual([{ kind: InventoryCatalogRecordKind.SourceComposition, id: "pointer-package-" + chainLength }]);
  expect(world).not.toHaveBeenCalled();
  /** A measured-only new composition adds no path into the separately activated retained graph. */
  const independentPackage = defineScalarInventoryPackaging({
    revisionId: "pointer-independent-package", item: even, packageUnit: "independent-pack", contains: "1",
  });
  const independent = defineInventoryComposition({
    definition: {
      compositionId: "pointer-independent", revisionId: "pointer-independent-v1",
      sourcePackagingRevisionId: independentPackage.revisionId,
      outputs: [{
        outputId: "output", itemRevisionId: odd.revisionId, lotPolicy: InventoryCompositionOutputLotPolicy.None,
        amount: { kind: InventoryCompositionOutputAmountKind.Measured,
          measurements: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")) },
      }],
    },
    itemRevisions, packagingRevisions: [independentPackage],
  });
  const mixed = {
    operationId: "pointer-mixed-activate", occurredAtEpochMs: time2,
    extension: {
      packagingRevisions: [independentPackage], compositionRevisions: [independent],
      activeCompositionRevisionIds: {
        "pointer-root": "pointer-composition-v" + (chainLength - 1),
        [independent.compositionId]: independent.revisionId,
      },
    },
  };
  reads.mockClear();
  const mixedResult = await inventory.catalog.extend(mixed);
  const mixedSourceReads = reads.mock.calls.flatMap(([input]) => input.keys)
    .filter((key) => key.kind === InventoryCatalogRecordKind.SourceComposition);
  expect(mixedResult).toMatchObject({ published: true, replayed: false });
  expect(mixedSourceReads).toEqual(expect.arrayContaining([
    { kind: InventoryCatalogRecordKind.SourceComposition, id: independentPackage.revisionId },
    { kind: InventoryCatalogRecordKind.SourceComposition, id: "pointer-package-" + (chainLength - 1) },
  ]));
  expect(mixedSourceReads).toHaveLength(2);
  expect(await inventory.catalog.activeItem(even.itemId)).toEqual(even);
  expect(await storage.readInventoryCatalogRecords({
    catalogRoot: storage.readSegmentedStockHead().catalogRoot,
    keys: [
      { kind: InventoryCatalogRecordKind.ActiveComposition, id: "pointer-root" },
      { kind: InventoryCatalogRecordKind.CompositionRevision, id: independent.revisionId },
    ],
  })).toMatchObject([
    { kind: InventoryCatalogRecordKind.ActiveComposition, id: "pointer-root", revisionId: "pointer-composition-v" + (chainLength - 1) },
    { kind: InventoryCatalogRecordKind.CompositionRevision, id: independent.revisionId, definition: independent },
  ]);
  const publishedHead = storage.readSegmentedStockHead();
  reads.mockClear();
  expect(await inventory.catalog.extend(mixed)).toEqual({ ...mixedResult, replayed: true });
  expect(storage.readSegmentedStockHead()).toEqual(publishedHead);
  expect(reads).not.toHaveBeenCalled();
  expect(world).not.toHaveBeenCalled();

});

it.each([false, true])("reads a complete package family once when compositions are omitted (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const item = defineScalarInventoryItem({ itemId: "package-only", revisionId: "package-only-v1", axisId: "pieces", unit: "piece" });
  const packagingRevisions = Array.from({ length: 16 },
    /** Distinct ordinary package meanings remain in their public unit ordering. */
    (_, index) => defineScalarInventoryPackaging({
      revisionId: "package-only-" + String(index).padStart(2, "0"), item, packageUnit: "pack-" + String(index).padStart(2, "0"), contains: String(index + 1),
    }),
  );
  const catalog = defineInventoryCatalog({
    itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId }, packagingRevisions,
  });
  const readPackages = catalog.packagingRevisionsForItemRevision.bind(catalog);
  /** Count the actual retained rows returned to each family walk, without changing any definition or adapter result. */
  let visitedPackages = 0;
  const packages = vi.spyOn(catalog, "packagingRevisionsForItemRevision").mockImplementation((revisionId) => {
    const rows = readPackages(revisionId);
    visitedPackages += rows.length;
    return rows;
  });
  const inventory = createInventoryOnce({ storage, catalog });
  expect(await inventory.read.packagingRevisions({ itemId: item.itemId })).toEqual(packagingRevisions);
  expect(visitedPackages).toBe(packagingRevisions.length);
  expect(packages).toHaveBeenCalledTimes(1);
  expect(backing.readSegmentedStockHead()).toMatchObject({ worldRevision: 0, recordSequence: 0 });
});
