import { describe, expect, it } from "vitest";
import {
  defineScalarInventoryItem,
  defineScalarInventoryPackaging,
  extendInventoryCatalog,
  publishInventoryCatalogExtension,
  publishInventoryCatalogIfChanged,
  readPublishedInventoryCatalog,
} from "../src/index.js";
import { inventoryCatalogFromSnapshot } from "../src/catalog.js";
import { createInMemoryInventoryDurableStorage } from "../src/storage-api.js";
import { createTabletCatalog, time0, time1 } from "./test-fixtures.js";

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
    expect((await storage.readWorld()).catalog.digest).toBe(catalog.digest);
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
