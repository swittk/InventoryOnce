import { describe, expect, it } from "vitest";
import {
  defineScalarInventoryItem,
  defineScalarInventoryPackaging,
  extendInventoryCatalog,
  publishInventoryCatalogExtension,
  publishInventoryCatalogIfChanged,
  readPublishedInventoryCatalog,
  inventoryStockSelector,
  InventoryOptionalIdentityConstraintKind,
} from "../src/index.js";
import { inventoryCatalogFromSnapshot } from "../src/catalog.js";
import {
  createInMemoryInventoryDurableStorage,
  inventoryCatalogKeysForSelector,
  prepareInventoryCatalogLookup,
  InventoryCatalogRecordKind,
} from "../src/storage-api.js";
import { canonicalForwardingStorage, createTabletCatalog, time0, time1 } from "./test-fixtures.js";

describe("append-only native catalogue publication", () => {
  it("reads a catalogue only from the exact published world snapshot", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    await publishInventoryCatalogIfChanged({
      storage,
      catalog,
      operationId: "publish-read-catalog",
      occurredAtEpochMs: time0,
    });
    const read = await readPublishedInventoryCatalog(storage);
    expect(read.world.revision).toBe(1);
    expect(read.catalog.digest).toBe(catalog.digest);
    expect(() => inventoryCatalogFromSnapshot({
      ...read.world.catalog, digest: "mismatched-durable-digest",
    })).toThrow("Durable inventory catalogue snapshot digest does not match its definitions.");

    const reopened = await readPublishedInventoryCatalog(
      createInMemoryInventoryDurableStorage({ initialWorld: structuredClone(read.world) })
    );
    expect(reopened.world.revision).toBe(read.world.revision);
    expect(reopened.catalog.digest).toBe(catalog.digest);
    expect(reopened.catalog.activeItem("item-a").revisionId).toBe("item-a-v2");
  });

  it("publishes one complete catalogue, then retains an eventless no-op receipt", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    const first = await publishInventoryCatalogIfChanged({
      storage,
      catalog,
      operationId: "publish-base-catalog",
      occurredAtEpochMs: time0,
    });
    expect(first).toMatchObject({ published: true, replayed: false });
    expect(first.receipt.worldRevision).toBe(1);
    /** Capture every physical and catalogue field before the initial eventless publication. */
    const beforeNoOpWorld = await storage.readWorld();
    /** Capture the durable journal boundary before the eventless publication. */
    const beforeNoOp = storage.readSegmentedStockHead();
    const noOp = await publishInventoryCatalogIfChanged({
      storage,
      catalog,
      operationId: "unused-no-op-identity",
      occurredAtEpochMs: time1,
    });
    expect(noOp).toMatchObject({ published: false, replayed: false });
    expect(noOp.receipt.worldRevision).toBe(2);
    expect(noOp.event).toBeUndefined();
    /** An eventless receipt advances the world without appending a journal record. */
    const afterNoOp = storage.readSegmentedStockHead();
    expect(afterNoOp.worldRevision).toBe(beforeNoOp.worldRevision + 1);
    expect(afterNoOp.recordSequence).toBe(beforeNoOp.recordSequence);
    expect(afterNoOp.catalogRoot).toBe(beforeNoOp.catalogRoot);
    /** The eventless receipt leaves the full captured state unchanged except for its publication revision. */
    const afterNoOpWorld = await storage.readWorld();
    expect(afterNoOpWorld).toEqual({
      ...beforeNoOpWorld,
      /** Only the receipt publication advances this captured world's revision. */
      revision: beforeNoOpWorld.revision + 1,
    });
    expect(afterNoOpWorld.catalog.digest).toBe(catalog.digest);
    expect((await storage.readOperation("unused-no-op-identity"))?.receipt).toEqual(noOp.receipt);
    const beforeRetry = await storage.readWorld();
    const replayed = await publishInventoryCatalogIfChanged({
      storage,
      catalog,
      operationId: "unused-no-op-identity",
      occurredAtEpochMs: time1,
    });
    expect(replayed).toEqual({ ...noOp, replayed: true });
    expect(await storage.readWorld()).toEqual(beforeRetry);
    /** An eventless receipt still freezes the original declaration and command metadata. */
    const retainedNoOp = await storage.readOperation("unused-no-op-identity");
    await expect(publishInventoryCatalogIfChanged({
      storage, catalog, operationId: "unused-no-op-identity", occurredAtEpochMs: time1,
      reason: "Different approval for an unchanged catalogue.",
    })).rejects.toThrow("changed intent");
    expect(storage.readSegmentedStockHead()).toEqual(afterNoOp);
    expect(await storage.readOperation("unused-no-op-identity")).toEqual(retainedNoOp);
  });

  it("rebases compatible concurrent extensions so neither publisher erases the other", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    await publishInventoryCatalogIfChanged({
      storage,
      catalog,
      operationId: "publish-concurrent-base",
      occurredAtEpochMs: time0,
    });
    const itemB = defineScalarInventoryItem({
      itemId: "item-b",
      revisionId: "item-b-v1",
      axisId: "pieces",
      unit: "piece",
    });
    const itemC = defineScalarInventoryItem({
      itemId: "item-c",
      revisionId: "item-c-v1",
      axisId: "pieces",
      unit: "piece",
    });
    await Promise.all([
      publishInventoryCatalogExtension({
        storage,
        operationId: "publish-item-b",
        occurredAtEpochMs: time1,
        extension: {
          itemRevisions: [itemB],
          activeItemRevisionIds: { "item-b": itemB.revisionId },
        },
      }),
      publishInventoryCatalogExtension({
        storage,
        operationId: "publish-item-c",
        occurredAtEpochMs: time1,
        extension: {
          itemRevisions: [itemC],
          activeItemRevisionIds: { "item-c": itemC.revisionId },
        },
      }),
    ]);
    // Snapshot after both concurrent extensions, before the no-op publication below.
    const world = await storage.readWorld();
    const noOp = await publishInventoryCatalogExtension({
      storage,
      operationId: "catalog-concurrent-no-op",
      occurredAtEpochMs: time1,
      extension: {},
    });
    const finalCatalog = inventoryCatalogFromSnapshot((await storage.readWorld()).catalog);
    expect(world.revision).toBe(3);
    expect(noOp.published).toBe(false);
    expect(noOp.receipt.worldRevision).toBe(4);
    expect((await storage.readWorld()).revision).toBe(4);
    expect(finalCatalog.activeItem("item-b").revisionId).toBe("item-b-v1");
    expect(finalCatalog.activeItem("item-c").revisionId).toBe("item-c-v1");
  });

  it("retains application publication reason and metadata without exposing catalogue plumbing", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    await publishInventoryCatalogIfChanged({
      storage,
      catalog: createTabletCatalog(),
      operationId: "publish-provenance-base",
      occurredAtEpochMs: time0,
    });
    const itemB = defineScalarInventoryItem({
      itemId: "item-provenance",
      revisionId: "item-provenance-v1",
      axisId: "pieces",
      unit: "piece",
    });
    await publishInventoryCatalogExtension({
      storage,
      operationId: "publish-provenance-extension",
      occurredAtEpochMs: time1,
      reason: "Staff saved a transformation definition.",
      metadata: { sourceComponent: "InventoryTransformationConfig" },
      extension: {
        itemRevisions: [itemB],
        activeItemRevisionIds: { [itemB.itemId]: itemB.revisionId },
      },
    });
    const operation = await storage.readOperation(
      "publish-provenance-extension"
    );
    expect(operation?.event).toMatchObject({
      reason: "Staff saved a transformation definition.",
      metadata: { sourceComponent: "InventoryTransformationConfig" },
    });
  });

  it("extends and publishes immutable revisions through one native operation", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    await publishInventoryCatalogIfChanged({
      storage,
      catalog,
      operationId: "publish-extension-base",
      occurredAtEpochMs: time0,
    });
    const itemV3 = defineScalarInventoryItem({
      itemId: "item-a",
      revisionId: "item-a-v3",
      axisId: "pieces",
      unit: "piece",
    });
    const box30 = defineScalarInventoryPackaging({
      revisionId: "item-a-box-30-v1",
      item: itemV3,
      packageUnit: "box",
      contains: "30",
    });
    const extended = await publishInventoryCatalogExtension({
      storage,
      operationId: "publish-extension-v3",
      occurredAtEpochMs: time1,
      extension: {
        itemRevisions: [itemV3],
        activeItemRevisionIds: { "item-a": itemV3.revisionId },
        packagingRevisions: [box30],
      },
    });
    expect(extended).toMatchObject({ published: true, replayed: false });
    expect(extended.receipt.worldRevision).toBe(2);
    const extendedCatalog = inventoryCatalogFromSnapshot((await storage.readWorld()).catalog);
    expect(extendedCatalog.activeItem("item-a").revisionId).toBe("item-a-v3");
    expect(extendedCatalog.packagingRevision(box30.revisionId)).toEqual(box30);
    expect(
      extendInventoryCatalog({
        catalog: extendedCatalog,
        itemRevisions: [itemV3],
        packagingRevisions: [box30],
      })
    ).toBe(extendedCatalog);
  });
});

it.each(["raw", "normalized"])("prepares package keys from a public %s selector", async (form) => {
  const storage = createInMemoryInventoryDurableStorage();
  const item = defineScalarInventoryItem({ itemId: "selector-item", revisionId: "selector-item-v1", unit: "piece" });
  const box = defineScalarInventoryPackaging({ revisionId: "selector-box", item, packageUnit: "box", contains: "10" });
  const carton = defineScalarInventoryPackaging({ revisionId: "selector-carton", item, packageUnit: "carton", contains: "20" });
  await publishInventoryCatalogExtension({
    storage, operationId: "selector-catalogue", occurredAtEpochMs: time0,
    extension: {
      itemRevisions: [item], packagingRevisions: [box, carton],
      activeItemRevisionIds: { [item.itemId]: item.revisionId },
    },
  });
  const constraints = { itemRevisionIds: [item.revisionId], packagingRevisionIds: [box.revisionId, carton.revisionId] };
  const selector = form === "raw" ? { itemId: item.itemId, ...constraints } : inventoryStockSelector(item.itemId, constraints);
  const keys = inventoryCatalogKeysForSelector(selector);
  const catalog = await prepareInventoryCatalogLookup({
    reader: storage, catalogRoot: storage.readSegmentedStockHead().catalogRoot, keys,
  });
  expect(catalog.activeItem(item.itemId)).toEqual(item);
  expect(catalog.itemRevision(item.revisionId)).toEqual(item);
  expect(catalog.packagingRevision(box.revisionId)).toEqual(box);
  expect(catalog.packagingRevision(carton.revisionId)).toEqual(carton);
  expect(keys).toEqual([
    { kind: InventoryCatalogRecordKind.ActiveItem, id: item.itemId },
    { kind: InventoryCatalogRecordKind.ItemRevision, id: item.revisionId },
    { kind: InventoryCatalogRecordKind.PackagingRevision, id: box.revisionId },
    { kind: InventoryCatalogRecordKind.PackagingRevision, id: carton.revisionId },
  ]);
});

it.each([undefined, InventoryOptionalIdentityConstraintKind.Present, InventoryOptionalIdentityConstraintKind.Absent])(
  "does not invent exact package keys for a %s package constraint",
  (kind) => {
    const selector = inventoryStockSelector("selector-item", {
      itemRevisionIds: ["selector-item-v1"],
      ...(kind === undefined ? {} : { packagingRevision: { kind } }),
    });
    expect(inventoryCatalogKeysForSelector(selector)).toEqual([
      { kind: InventoryCatalogRecordKind.ActiveItem, id: "selector-item" },
      { kind: InventoryCatalogRecordKind.ItemRevision, id: "selector-item-v1" },
    ]);
  },
);

it.each([false, true])("retains complete catalogue command headers through standalone publication (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const catalog = createTabletCatalog();
  /** The complete shared command header must retain its attribution and exact retry identity. */
  const header = {
    operationId: "complete-command-header", occurredAtEpochMs: time0,
    actorId: "catalogue-author", sourcePartyId: "catalogue-source", destinationPartyId: "catalogue-destination",
    sourceReference: "catalogue:reviewed", reason: "Approve these retained definitions.",
    metadata: { approvalId: "catalogue-approval" },
  };
  const command = { storage, catalog, ...header };
  const published = await publishInventoryCatalogIfChanged(command);
  expect(published.event).toMatchObject(header);
  const head = backing.readSegmentedStockHead();
  const retained = await storage.readOperation(header.operationId);
  expect(await publishInventoryCatalogIfChanged(command)).toEqual({ ...published, replayed: true });
  const changedActor = { ...command, actorId: "another-author" };
  await expect(publishInventoryCatalogIfChanged(changedActor)).rejects.toThrow("changed intent");
  expect(backing.readSegmentedStockHead()).toEqual(head);
  expect(await storage.readOperation(header.operationId)).toEqual(retained);
});
