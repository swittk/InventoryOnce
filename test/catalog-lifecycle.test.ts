import { describe, expect, it, vi } from "vitest";
import * as coordinator from "../src/coordinator.js";
import {
  createInventoryOnce,
  InventoryCompositionOutputAmountKind,
  InventoryCompositionOutputLotPolicy,
  InventoryScalarCatalogPublicationKind,
  InventoryTrackingRequirement,
  defineInventoryCatalog,
  defineScalarInventoryItem,
  defineScalarInventoryPackaging,
  ensureInventoryScalarCatalogRevision,
  inventoryMeasurement,
  inventoryMeasurementVector,
  parseQuantity,
  stockAmount,
  type EnsureInventoryScalarCatalogRevisionResult,
  type InventoryCompositionDefinitionRevision,
  type InventoryScalarCatalogDeclaration,
  type InventoryScalarPackageLevel,
} from "../src/index.js";
import {
  createInMemoryInventoryDurableStorage,
  InventoryCatalogQueryIndex,
  InventoryCatalogRecordKind,
  type InventoryCatalogKeyedReader,
  InventoryDurableOperationState,
  InventoryStorageWriteStage,
  type InventoryDurableStorage,
  type InventorySegmentedStockHead,
} from "../src/storage-api.js";
import { canonicalForwardingStorage, time0, time1, time2 } from "./test-fixtures.js";

/** Build deterministic item/package revisions from one scalar catalogue declaration. */
function defineRevision(declaration: InventoryScalarCatalogDeclaration): {
  /** Deterministic item revision derived from the scalar declaration. */
  readonly item: ReturnType<typeof defineScalarInventoryItem>;
  /** One deterministic packaging revision per declared package level. */
  readonly packaging: readonly ReturnType<typeof defineScalarInventoryPackaging>[];
} {
  const suffix = [
    declaration.primaryUnit,
    ...declaration.packageLevels.map(
      (level) => `${level.unit}-${level.primaryQuantity}`
    ),
  ].join(":");
  const item = defineScalarInventoryItem({
    itemId: declaration.itemId,
    revisionId: `${declaration.itemId}:${suffix}`,
    axisId: "stock",
    unit: declaration.primaryUnit,
  });
  return {
    item,
    packaging: declaration.packageLevels.map((level) =>
      defineScalarInventoryPackaging({
        revisionId: `${item.revisionId}:package:${level.unit}`,
        item,
        packageUnit: level.unit,
        contains: level.primaryQuantity,
      })
    ),
  };
}

/** One real publisher and operation identity held while its peer crosses the same durable fence. */
interface ScalarCatalogPublicationGateInput {
  /** Publication surface used by the held scalar command. */
  readonly storage: InventoryDurableStorage;
  /** Real adapter that commits the native path and exposes the peer's published head. */
  readonly backing: ReturnType<typeof createInMemoryInventoryDurableStorage>;
  /** Select canonical Begin instead of the native catalogue commit boundary. */
  readonly canonical: boolean;
  /** Hold only the first attempt belonging to this operation. */
  readonly operationId: string;
}

/** Install one publication gate and leave the real peer command and its assertions with the caller. */
function holdScalarCatalogPublication({
  storage, backing, canonical, operationId,
}: ScalarCatalogPublicationGateInput) {
  /** Always release the held operation after peer work or an earlier failure. */
  let release = (): void => {};
  /** Hold the publisher until peer work finishes and the finally block releases it. */
  const gate = new Promise<void>((resolve) => { release = resolve; });
  /** The peer starts only after the held operation reaches the actual publication boundary. */
  let entered = (): void => {};
  /** Start peer work only when the held operation has reached its real publication fence. */
  const atPublication = new Promise<void>((resolve) => { entered = resolve; });
  /** Shared publication retries and the peer remain real, unblocked adapter calls. */
  let held = false;
  /** Restore the intercepted method once the one-shot gate has completed. */
  let restore = (): void => {};
  if (canonical) {
    const begin = storage.begin.bind(storage);
    const intercept = vi.spyOn(storage, "begin").mockImplementation(async (input) => {
      if (input.operationId === operationId && !held) {
        held = true; entered(); await gate;
      }
      return begin(input);
    });
    restore = () => { intercept.mockRestore(); };
  } else {
    const commit = backing.commitSegmentedCatalogOperation.bind(backing);
    const intercept = vi.spyOn(backing, "commitSegmentedCatalogOperation").mockImplementation(async (input) => {
      if (input.operationId === operationId && !held) {
        held = true; entered(); await gate;
      }
      return commit(input);
    });
    restore = () => { intercept.mockRestore(); };
  }

  /** Observe early settlement and capture the peer's head before releasing the held publisher. */
  return async (
    pending: Promise<EnsureInventoryScalarCatalogRevisionResult>,
    publishPeer: () => Promise<void>,
  ): Promise<InventorySegmentedStockHead> => {
    try {
      await Promise.race([
        atPublication,
        pending.then(
          /** Early success did not exercise the intended publication race; rejection also reaches this race. */
          () => { throw new Error("Scalar catalogue publication settled before its publication fence."); },
        ),
      ]);
      await publishPeer();
      return backing.readSegmentedStockHead();
    } catch (error) {
      // Peer failure must not leave the released real publisher writing after this test finishes.
      release();
      await Promise.allSettled([pending]);
      throw error;
    } finally {
      release();
      restore();
    }
  };
}

describe("native scalar catalogue lifecycle", () => {
  it("selects and publishes only one retained item family without materializing the world", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ storage });
    const unrelated = defineRevision({ itemId: "unrelated", primaryUnit: "piece", packageLevels: [] });
    await inventory.catalog.extend({ operationId: "publish-unrelated", occurredAtEpochMs: time0,
      extension: { itemRevisions: [unrelated.item], activeItemRevisionIds: { unrelated: unrelated.item.revisionId } } });
    const initialHead = storage.readSegmentedStockHead();
    const readWorld = vi.spyOn(storage, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    const query = storage.queryInventoryCatalogRecords.bind(storage);
    const selectedQueries = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation((input) => {
      expect(input.id).toMatch(/^item-a(?::|$)/);
      return query(input);
    });
    const first = await ensureInventoryScalarCatalogRevision({
      storage, itemId: "item-a", requestedUnit: "box", allowCreate: true,
      seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] },
      operationId: "scoped-first", occurredAtEpochMs: time0, defineRevision,
    });
    expect(first).toMatchObject({ itemRevisionId: "item-a:piece:box-10", published: true, replayed: false });
    expect(first.catalog.itemRevisionsForItem("item-a").map(({ revisionId }) => revisionId)).toEqual([first.itemRevisionId]);
    expect(first.catalog.packagingRevisionsForItemRevision(first.itemRevisionId).map(({ packageUnit }) => packageUnit)).toEqual(["box"]);
    expect(() => first.catalog.activeItem("unrelated")).toThrow("was not prepared");
    const historical = await ensureInventoryScalarCatalogRevision({
      storage, itemId: "item-a", requestedUnit: "carton", allowCreate: true,
      seed: { packageLevels: [{ unit: "carton", primaryQuantity: "24" }] },
      operationId: "scoped-historical", occurredAtEpochMs: time1, defineRevision,
    });
    expect(historical).toMatchObject({ itemRevisionId: "item-a:piece:carton-24", published: true, replayed: false });
    expect(historical.catalog.activeItem("item-a").revisionId).toBe(first.itemRevisionId);
    const activated = await ensureInventoryScalarCatalogRevision({
      storage, itemId: "item-a", requestedUnit: "carton", allowCreate: false, activateRevision: true,
      seed: { packageLevels: [{ unit: "carton", primaryQuantity: "24" }] },
      operationId: "scoped-activate", occurredAtEpochMs: time2,
    });
    expect(activated).toMatchObject({ itemRevisionId: historical.itemRevisionId, published: true, replayed: false });
    expect(activated.catalog.activeItem("item-a").revisionId).toBe(historical.itemRevisionId);
    expect(first.catalog.activeItem("item-a").revisionId).toBe(first.itemRevisionId);
    const publishedHead = storage.readSegmentedStockHead();
    expect(publishedHead.worldRevision).toBe(initialHead.worldRevision + 3);
    const unchanged = await ensureInventoryScalarCatalogRevision({
      storage, itemId: "item-a", requestedUnit: "carton", allowCreate: false,
      operationId: "scoped-read-only", occurredAtEpochMs: time2,
    });
    expect(unchanged).toMatchObject({ itemRevisionId: historical.itemRevisionId, published: false, replayed: false });
    expect(storage.readSegmentedStockHead()).toEqual(publishedHead);
    expect(await storage.readOperation("scoped-read-only")).toBeUndefined();
    expect(selectedQueries).toHaveBeenCalled();
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("publishes, reuses, appends historically, and activates an existing revision", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const first = await ensureInventoryScalarCatalogRevision({
      storage,
      itemId: "item-a",
      requestedUnit: "box",
      seed: {
        primaryUnit: "piece",
        packageLevels: [{ unit: "box", primaryQuantity: "10.0" }],
      },
      allowCreate: true,
      operationId: "catalog-first",
      occurredAtEpochMs: time0,
      defineRevision,
    });
    expect(first).toMatchObject({ published: true, replayed: false });
    expect(first.catalog.activeItem("item-a").revisionId).toBe(
      "item-a:piece:box-10"
    );

    const reused = await ensureInventoryScalarCatalogRevision({
      storage,
      itemId: "item-a",
      requestedUnit: "box",
      allowCreate: false,
      operationId: "catalog-unused-read-id",
      occurredAtEpochMs: time1,
      defineRevision,
    });
    expect(reused).toMatchObject({
      itemRevisionId: "item-a:piece:box-10",
      published: false,
    });

    const historical = await ensureInventoryScalarCatalogRevision({
      storage,
      itemId: "item-a",
      requestedUnit: "carton",
      seed: {
        packageLevels: [{ unit: "carton", primaryQuantity: "24" }],
      },
      allowCreate: true,
      operationId: "catalog-historical",
      occurredAtEpochMs: time1,
      defineRevision,
    });
    expect(historical.itemRevisionId).toBe("item-a:piece:carton-24");
    expect(historical.catalog.activeItem("item-a").revisionId).toBe(
      "item-a:piece:box-10"
    );

    const activated = await ensureInventoryScalarCatalogRevision({
      storage,
      itemId: "item-a",
      requestedUnit: "carton",
      seed: {
        packageLevels: [{ unit: "carton", primaryQuantity: "24" }],
      },
      allowCreate: false,
      activateRevision: true,
      operationId: "catalog-activate-existing",
      occurredAtEpochMs: time2,
      defineRevision,
    });
    expect(activated.catalog.activeItem("item-a").revisionId).toBe(
      historical.itemRevisionId
    );

    await expect(
      ensureInventoryScalarCatalogRevision({
        storage,
        itemId: "item-a",
        requestedUnit: "pallet",
        seed: {
          packageLevels: [{ unit: "pallet", primaryQuantity: "100" }],
        },
        allowCreate: false,
        activateRevision: true,
        operationId: "catalog-cannot-create-via-activation",
        occurredAtEpochMs: time2,
        defineRevision,
      })
    ).rejects.toThrow(
      "Inventory command for 'item-a' references an unretained unit/package revision."
    );
  });

  it("ignores a retained one-to-one primary-unit package alias when matching physical meaning", async () => {
    const item = defineScalarInventoryItem({
      itemId: "alias-item",
      revisionId: "alias-item-v1",
      axisId: "stock",
      unit: "piece",
    });
    const storage = createInMemoryInventoryDurableStorage();
    await createInventoryOnce({
      catalog: defineInventoryCatalog({
        itemRevisions: [item],
        activeItemRevisionIds: { "alias-item": item.revisionId },
        packagingRevisions: [
          defineScalarInventoryPackaging({
            revisionId: "alias-item-primary",
            item,
            packageUnit: "piece",
            contains: "1",
          }),
          defineScalarInventoryPackaging({
            revisionId: "alias-item-box",
            item,
            packageUnit: "box",
            contains: "10",
          }),
        ],
      }),
      storage,
    }).catalog.publish({
      operationId: "publish-alias-item",
      occurredAtEpochMs: time0,
    });

    const selected = await ensureInventoryScalarCatalogRevision({
      storage,
      itemId: "alias-item",
      requestedUnit: "box",
      seed: {
        primaryUnit: "piece",
        packageLevels: [{ unit: "box", primaryQuantity: "10" }],
      },
      allowCreate: false,
      operationId: "reuse-alias-item",
      occurredAtEpochMs: time1,
      defineRevision,
    });
    expect(selected).toMatchObject({
      itemRevisionId: item.revisionId,
      published: false,
      replayed: false,
    });
  });

  it("rejects malformed package declarations and dishonest revision factories", async () => {
    const malformedStorage = createInMemoryInventoryDurableStorage();
    await expect(
      ensureInventoryScalarCatalogRevision({
        storage: malformedStorage,
        itemId: "item-a",
        requestedUnit: "box",
        seed: {
          primaryUnit: "piece",
          packageLevels: [
            { unit: "box", primaryQuantity: "10" },
            { unit: "box", primaryQuantity: "12" },
          ],
        },
        allowCreate: true,
        operationId: "catalog-conflict",
        occurredAtEpochMs: time0,
        defineRevision,
      })
    ).rejects.toThrow("conflicting primary quantities");
    expect((await malformedStorage.readWorld()).revision).toBe(0);

    const dishonestStorage = createInMemoryInventoryDurableStorage();
    await expect(
      ensureInventoryScalarCatalogRevision({
        storage: dishonestStorage,
        itemId: "item-a",
        requestedUnit: "box",
        seed: {
          primaryUnit: "piece",
          packageLevels: [{ unit: "box", primaryQuantity: "10" }],
        },
        allowCreate: true,
        operationId: "catalog-dishonest-factory",
        occurredAtEpochMs: time0,
        defineRevision: (declaration) => {
          const definitions = defineRevision(declaration);
          return {
            ...definitions,
            packaging: [
              defineScalarInventoryPackaging({
                revisionId: "dishonest-package",
                item: definitions.item,
                packageUnit: "box",
                contains: "11",
              }),
            ],
          };
        },
      })
    ).rejects.toThrow("different package declaration");
    expect((await dishonestStorage.readWorld()).revision).toBe(0);
  });

  it("rejects reused scalar item and package revision ids whose retained meaning differs", async () => {
    const itemConflict = defineScalarInventoryItem({
      itemId: "item-conflict",
      revisionId: "item-conflict-v1",
      axisId: "stock",
      unit: "piece",
    });
    const itemStorage = createInMemoryInventoryDurableStorage();
    await createInventoryOnce({
      catalog: defineInventoryCatalog({
        itemRevisions: [itemConflict],
        activeItemRevisionIds: { "item-conflict": itemConflict.revisionId },
      }),
      storage: itemStorage,
    }).catalog.publish({
      operationId: "publish-item-conflict-base",
      occurredAtEpochMs: time0,
    });
    await expect(
      ensureInventoryScalarCatalogRevision({
        storage: itemStorage,
        itemId: "item-conflict",
        requestedUnit: "carton",
        seed: {
          packageLevels: [{ unit: "carton", primaryQuantity: "24" }],
        },
        allowCreate: true,
        operationId: "redefine-item-conflict",
        occurredAtEpochMs: time1,
        defineRevision: (declaration) => ({
          item: defineScalarInventoryItem({
            itemId: declaration.itemId,
            revisionId: itemConflict.revisionId,
            axisId: "different-stock-axis",
            unit: declaration.primaryUnit,
          }),
          packaging: [
            defineScalarInventoryPackaging({
              revisionId: "item-conflict-carton-v1",
              item: defineScalarInventoryItem({
                itemId: declaration.itemId,
                revisionId: itemConflict.revisionId,
                axisId: "different-stock-axis",
                unit: declaration.primaryUnit,
              }),
              packageUnit: "carton",
              contains: "24",
            }),
          ],
        }),
      })
    ).rejects.toThrow("cannot be redefined");
    expect((await itemStorage.readWorld()).revision).toBe(1);

    const packageItem = defineScalarInventoryItem({
      itemId: "package-conflict",
      revisionId: "package-conflict-item-v1",
      axisId: "stock",
      unit: "piece",
    });
    const retainedPackage = defineScalarInventoryPackaging({
      revisionId: "package-conflict-box-v1",
      item: packageItem,
      packageUnit: "box",
      contains: "10",
    });
    const packageStorage = createInMemoryInventoryDurableStorage();
    await createInventoryOnce({
      catalog: defineInventoryCatalog({
        itemRevisions: [packageItem],
        activeItemRevisionIds: { "package-conflict": packageItem.revisionId },
        packagingRevisions: [retainedPackage],
      }),
      storage: packageStorage,
    }).catalog.publish({
      operationId: "publish-package-conflict-base",
      occurredAtEpochMs: time0,
    });
    await expect(
      ensureInventoryScalarCatalogRevision({
        storage: packageStorage,
        itemId: "package-conflict",
        requestedUnit: "box",
        seed: {
          packageLevels: [{ unit: "box", primaryQuantity: "12" }],
        },
        allowCreate: true,
        operationId: "redefine-package-conflict",
        occurredAtEpochMs: time1,
        defineRevision: (declaration) => ({
          item: packageItem,
          packaging: [
            defineScalarInventoryPackaging({
              revisionId: retainedPackage.revisionId,
              item: packageItem,
              packageUnit: "box",
              contains: declaration.packageLevels[0]?.primaryQuantity ?? "12",
            }),
          ],
        }),
      })
    ).rejects.toThrow("cannot be redefined");
    expect((await packageStorage.readWorld()).revision).toBe(1);
  });

  it("fails closed when several historical revisions share one physical declaration", async () => {
    const itemA = defineScalarInventoryItem({
      itemId: "item-a",
      revisionId: "item-a-a",
      axisId: "stock",
      unit: "piece",
    });
    const itemB = defineScalarInventoryItem({
      itemId: "item-a",
      revisionId: "item-a-b",
      axisId: "stock",
      unit: "piece",
    });
    const active = defineScalarInventoryItem({
      itemId: "item-a",
      revisionId: "item-a-active",
      axisId: "stock",
      unit: "piece",
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [itemA, itemB, active],
      activeItemRevisionIds: { "item-a": active.revisionId },
      packagingRevisions: [
        defineScalarInventoryPackaging({
          revisionId: "box-a",
          item: itemA,
          packageUnit: "box",
          contains: "10",
        }),
        defineScalarInventoryPackaging({
          revisionId: "box-b",
          item: itemB,
          packageUnit: "box",
          contains: "10",
        }),
        defineScalarInventoryPackaging({
          revisionId: "carton-active",
          item: active,
          packageUnit: "carton",
          contains: "20",
        }),
      ],
    });
    const storage = createInMemoryInventoryDurableStorage();
    await createInventoryOnce({ catalog, storage }).catalog.publish({
      operationId: "publish-ambiguous-catalog",
      occurredAtEpochMs: time0,
    });

    await expect(
      ensureInventoryScalarCatalogRevision({
        storage,
        itemId: "item-a",
        requestedUnit: "box",
        seed: {
          packageLevels: [{ unit: "box", primaryQuantity: "10" }],
        },
        allowCreate: false,
        activateRevision: true,
        operationId: "select-ambiguous",
        occurredAtEpochMs: time1,
        defineRevision,
      })
    ).rejects.toThrow("matches 2 retained revisions");
  });
});


it.each([false, true])("fences an implicit first-revision activation after a competing publication (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  /** Preserve the native selected-read boundary during both publishers and the retry. */
  const readWorld = canonical ? undefined : vi.spyOn(backing, "readWorld").mockImplementation(() => {
    throw new Error("Scalar catalogue race read the complete world.");
  });
  const publishAfterPeer = holdScalarCatalogPublication({
    storage, backing, canonical, operationId: "scalar-race-loser",
  });
  /** This complete physical seed stays authored even if a peer selects another active revision. */
  const command = {
    storage, itemId: "scalar-race", requestedUnit: "box", allowCreate: true,
    seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] },
    operationId: "scalar-race-loser", occurredAtEpochMs: time1, defineRevision,
  };
  const pending = ensureInventoryScalarCatalogRevision(command);
  const peerHead = await publishAfterPeer(pending, async () => {
    const peer = await ensureInventoryScalarCatalogRevision({
      ...command, operationId: "scalar-race-peer", occurredAtEpochMs: time0,
      seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] },
    });
    expect(peer.itemRevisionId).toBe("scalar-race:piece:box-10");
  });
  await expect(pending).rejects.toThrow("already has an active definition revision");
  expect(backing.readSegmentedStockHead()).toEqual(peerHead);
  expect(peerHead.worldRevision).toBe(1);
  expect(peerHead.recordSequence).toBe(1);
  expect(await backing.readOperation(command.operationId)).toBeUndefined();
  const inventory = createInventoryOnce({ storage });
  expect((await inventory.catalog.activeItem(command.itemId)).revisionId).toBe("scalar-race:piece:box-10");
  expect((await inventory.catalog.itemRevisionsForItem(command.itemId)).map(({ revisionId }) => revisionId))
    .toEqual(["scalar-race:piece:box-10"]);

  /** Selecting again after rejection appends historically without activating the new definition. */
  const historical = await ensureInventoryScalarCatalogRevision(command);
  expect(historical).toMatchObject({ itemRevisionId: "scalar-race:piece:box-20", published: true, replayed: false });
  expect(historical.catalog.activeItem(command.itemId).revisionId).toBe("scalar-race:piece:box-10");
  expect(backing.readSegmentedStockHead().worldRevision).toBe(peerHead.worldRevision + 1);
  const activated = await ensureInventoryScalarCatalogRevision({
    ...command, operationId: "scalar-race-activate", activateRevision: true,
  });
  expect(activated.catalog.activeItem(command.itemId).revisionId).toBe(historical.itemRevisionId);
  expect(activated.published).toBe(true);
  expect(backing.readSegmentedStockHead().worldRevision).toBe(peerHead.worldRevision + 2);
  expect(readWorld?.mock.calls ?? []).toHaveLength(0);
  readWorld?.mockRestore();
});

it.each([false, true])("fences a partial explicit first activation and inherits the peer packages on a fresh retry (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  /** Native inspection and both publishers must retain the selected-read boundary. */
  const readWorld = canonical ? undefined : vi.spyOn(backing, "readWorld").mockImplementation(() => {
    throw new Error("Partial scalar activation read the complete world.");
  });
  const publishAfterPeer = holdScalarCatalogPublication({
    storage, backing, canonical, operationId: "scalar-partial-loser",
  });
  /** Omitted package levels deliberately inherit the active family, unlike the complete seed above. */
  const command = {
    storage, itemId: "scalar-partial", requestedUnit: "piece", allowCreate: true, activateRevision: true,
    seed: { primaryUnit: "piece" },
    operationId: "scalar-partial-loser", occurredAtEpochMs: time1, defineRevision,
  };
  const pending = ensureInventoryScalarCatalogRevision(command);
  const peerHead = await publishAfterPeer(pending, async () => {
    const peer = await ensureInventoryScalarCatalogRevision({
      ...command, operationId: "scalar-partial-peer", occurredAtEpochMs: time0,
      seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] },
    });
    expect(peer.itemRevisionId).toBe("scalar-partial:piece:box-10");
  });
  await expect(pending).rejects.toThrow("already has an active definition revision");
  expect(backing.readSegmentedStockHead()).toEqual(peerHead);
  expect(peerHead.worldRevision).toBe(1);
  expect(peerHead.recordSequence).toBe(1);
  expect(await backing.readOperation(command.operationId)).toBeUndefined();
  const inspection = await createInventoryOnce({ storage }).catalog.inspectItem({ itemId: command.itemId });
  expect(inspection.activeItem?.revisionId).toBe("scalar-partial:piece:box-10");
  expect(inspection.itemRevisions.map(({ revisionId }) => revisionId)).toEqual(["scalar-partial:piece:box-10"]);
  expect(inspection.packagingRevisions).toHaveLength(1);
  expect(inspection.packagingRevisions[0]?.packageUnit).toBe("box");
  expect(inspection.packagingRevisions[0]?.fixedContents.primary.quantity).toEqual(parseQuantity("10", "piece"));
  const retried = await ensureInventoryScalarCatalogRevision(command);
  expect(retried).toMatchObject({ itemRevisionId: "scalar-partial:piece:box-10", published: false, replayed: false });
  expect(retried.catalog.packagingRevisionsForItemRevision(retried.itemRevisionId)).toEqual(inspection.packagingRevisions);
  expect(backing.readSegmentedStockHead()).toEqual(peerHead);
  expect(await backing.readOperation(command.operationId)).toBeUndefined();
  expect(readWorld?.mock.calls ?? []).toHaveLength(0);
  readWorld?.mockRestore();
});

it.each([false, true])("publishes a partial explicit first activation while the item remains absent (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const result = await ensureInventoryScalarCatalogRevision({
    storage, itemId: "scalar-still-absent", requestedUnit: "piece", allowCreate: true, activateRevision: true,
    seed: { primaryUnit: "piece" }, operationId: "scalar-still-absent", occurredAtEpochMs: time0, defineRevision,
  });
  expect(result).toMatchObject({ itemRevisionId: "scalar-still-absent:piece", published: true, replayed: false });
  expect(result.catalog.activeItem("scalar-still-absent").revisionId).toBe(result.itemRevisionId);
  expect(result.catalog.packagingRevisionsForItemRevision(result.itemRevisionId)).toEqual([]);
  expect(backing.readSegmentedStockHead().worldRevision).toBe(1);
  expect((await backing.readOperation("scalar-still-absent"))?.state).toBe(InventoryDurableOperationState.Completed);
});

it.each([false, true])("allows an explicit first-revision activation to rebase after a competing publication (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const publishAfterPeer = holdScalarCatalogPublication({
    storage, backing, canonical, operationId: "scalar-explicit",
  });
  const command = {
    storage, itemId: "scalar-explicit", requestedUnit: "box", allowCreate: true, activateRevision: true,
    seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] },
    operationId: "scalar-explicit", occurredAtEpochMs: time1, defineRevision,
  };
  const pending = ensureInventoryScalarCatalogRevision(command);
  await publishAfterPeer(pending, async () => {
    await ensureInventoryScalarCatalogRevision({
      ...command, activateRevision: false, operationId: "scalar-explicit-peer", occurredAtEpochMs: time0,
      seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] },
    });
    // The first revision activates even when the peer did not request replacement of an existing active revision.
    expect((await createInventoryOnce({ storage }).catalog.activeItem(command.itemId)).revisionId)
      .toBe("scalar-explicit:piece:box-10");
  });
  const activated = await pending;
  expect(activated).toMatchObject({ itemRevisionId: "scalar-explicit:piece:box-20", published: true, replayed: false });
  expect(activated.catalog.activeItem(command.itemId).revisionId).toBe(activated.itemRevisionId);
  expect(activated.catalog.itemRevisionsForItem(command.itemId).map((item) => item.revisionId))
    .toEqual(["scalar-explicit:piece:box-10", "scalar-explicit:piece:box-20"]);
  expect(activated.catalog.packagingRevisionsForItemRevision("scalar-explicit:piece:box-10").map((packaging) => packaging.revisionId))
    .toEqual(["scalar-explicit:piece:box-10:package:box"]);
  expect(activated.catalog.packagingRevisionsForItemRevision(activated.itemRevisionId).map((packaging) => packaging.revisionId))
    .toEqual(["scalar-explicit:piece:box-20:package:box"]);
  expect(backing.readSegmentedStockHead().worldRevision).toBe(2);
});


it.each([
  ["inherited-race", false, false], ["inherited-race", true, false],
  ["inherited-race", false, true], ["inherited-race", true, true],
  ["explicit-race", false, false], ["explicit-race", true, false],
  ["explicit-race", false, true], ["explicit-race", true, true],
  ["unchanged", false, false], ["unchanged", true, false],
  ["unchanged", false, true], ["unchanged", true, true],
] as const)("keeps scalar inherited-field publication bound to its active revision (%s, canonical=%s, retained=%s)", async (scenario, canonical, retained) => {
  const itemId = "scalar-inherited";
  const first = defineRevision({
    itemId, primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }],
  });
  const selected = defineRevision({
    itemId, primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }],
  });
  /** A rejected losing declaration must never complete even its first durable write stage. */
  const losingWrites: string[] = [];
  const backing = createInMemoryInventoryDurableStorage({ failpoint: (point) => {
    if (point.operationId === "scalar-inherited-loser" && point.timing === "after") losingWrites.push(point.stage);
  } });
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const catalog = defineInventoryCatalog({
    itemRevisions: retained ? [first.item, selected.item] : [first.item],
    packagingRevisions: retained ? [...first.packaging, ...selected.packaging] : first.packaging,
    activeItemRevisionIds: { [itemId]: first.item.revisionId },
  });
  const inventory = createInventoryOnce({ storage, catalog });
  await inventory.catalog.publish({ operationId: "scalar-inherited-base", occurredAtEpochMs: time0 });
  const readWorld = canonical ? undefined : vi.spyOn(backing, "readWorld").mockImplementation(() => {
    throw new Error("Scalar inherited-field publication read the complete world.");
  });
  const publishAfterPeer = scenario === "unchanged" ? undefined : holdScalarCatalogPublication({
    storage, backing, canonical, operationId: "scalar-inherited-loser",
  });
  /** Only the complete declaration asserts piece independently of the captured active definition. */
  const seed = scenario === "explicit-race"
    ? { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] }
    : { packageLevels: [{ unit: "box", primaryQuantity: "20" }] };
  const pending = ensureInventoryScalarCatalogRevision({
    storage, itemId, requestedUnit: "box", seed, allowCreate: true, activateRevision: true,
    operationId: "scalar-inherited-loser", occurredAtEpochMs: time2, defineRevision,
  });
  try {
    const beforeOutcome = publishAfterPeer === undefined
      ? backing.readSegmentedStockHead()
      : await publishAfterPeer(pending, async () => {
        const peer = await ensureInventoryScalarCatalogRevision({
          storage, itemId, requestedUnit: "box", allowCreate: true, activateRevision: true,
          seed: { primaryUnit: "kg", packageLevels: [{ unit: "box", primaryQuantity: "30" }] },
          operationId: "scalar-inherited-peer", occurredAtEpochMs: time1, defineRevision,
        });
        expect(peer.itemRevisionId).toBe("scalar-inherited:kg:box-30");
      });
    if (scenario === "inherited-race") {
      await expect(pending).rejects.toThrow("active definition revision changed");
      expect(backing.readSegmentedStockHead()).toEqual(beforeOutcome);
      expect(await backing.readOperation("scalar-inherited-loser")).toBeUndefined();
      expect(losingWrites).toEqual([]);
      expect((await inventory.catalog.activeItem(itemId)).revisionId).toBe("scalar-inherited:kg:box-30");
      const revisions = await inventory.catalog.itemRevisionsForItem(itemId);
      expect(revisions.some((revision) => revision.revisionId === selected.item.revisionId)).toBe(retained);
    } else {
      const published = await pending;
      expect(published).toMatchObject({
        itemRevisionId: selected.item.revisionId, published: true, replayed: false,
      });
      expect((await inventory.catalog.activeItem(itemId)).revisionId).toBe(selected.item.revisionId);
      const completed = backing.readSegmentedStockHead();
      expect(completed.worldRevision).toBe(beforeOutcome.worldRevision + 1);
      expect(completed.recordSequence).toBe(beforeOutcome.recordSequence + 1);
      expect(completed.catalogRoot).not.toBe(beforeOutcome.catalogRoot);
      expect(losingWrites.length).toBeGreaterThan(0);
    }
    expect(readWorld?.mock.calls ?? []).toHaveLength(0);
  } finally {
    readWorld?.mockRestore();
  }
});


it("reuses completed same-root item and package buckets while inspecting composition bindings", async () => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage });
  /** The first retained revision owns a package on the first item-history page. */
  const firstRevision = defineScalarInventoryItem({
    itemId: "inspection-family", revisionId: "inspection-family-v000", unit: "piece",
  });
  /** The active last revision and its composition source package lie beyond the first page. */
  const lastRevision = defineScalarInventoryItem({
    itemId: "inspection-family", revisionId: "inspection-family-v256", unit: "piece",
  });
  /** Preserve all 257 ordered revisions so repeated family reads remain visible without timing the process. */
  const items = [firstRevision, ...Array.from({ length: 255 }, (_, index) => defineScalarInventoryItem({
    itemId: "inspection-family", revisionId: "inspection-family-v" + String(index + 1).padStart(3, "0"), unit: "piece",
  })), lastRevision];
  /** The first-page package remains a complete bucket without a composition binding. */
  const firstPackage = defineScalarInventoryPackaging({
    revisionId: firstRevision.revisionId + "-box", item: firstRevision, packageUnit: "box", contains: "10",
  });
  /** This second-page package owns the composition requested by the inspection. */
  const lastPackage = defineScalarInventoryPackaging({
    revisionId: lastRevision.revisionId + "-box", item: lastRevision, packageUnit: "box", contains: "10",
  });
  /** Only the boundary revisions have packages; all other complete empty buckets must stay cached. */
  const packaging = [firstPackage, lastPackage];
  const output = defineScalarInventoryItem({ itemId: "inspection-output", revisionId: "inspection-output-v1", unit: "piece" });
  const unrelated = defineScalarInventoryItem({ itemId: "inspection-unrelated", revisionId: "inspection-unrelated-v1", unit: "piece" });
  const composition: InventoryCompositionDefinitionRevision = {
    compositionId: "inspection-composition", revisionId: "inspection-composition-v1",
    sourcePackagingRevisionId: lastPackage.revisionId,
    outputs: [{
      outputId: "component", itemRevisionId: output.revisionId, lotPolicy: InventoryCompositionOutputLotPolicy.InheritSource,
      amount: { kind: InventoryCompositionOutputAmountKind.Measured,
        measurements: inventoryMeasurementVector(inventoryMeasurement("primary", parseQuantity("1", "piece"))) },
    }],
  };
  await inventory.catalog.extend({
    operationId: "inspection-family-publish", occurredAtEpochMs: time0,
    extension: { itemRevisions: [...items, output, unrelated], packagingRevisions: packaging,
      activeItemRevisionIds: { "inspection-family": lastRevision.revisionId,
        [output.itemId]: output.revisionId, [unrelated.itemId]: unrelated.revisionId },
      compositionRevisions: [composition],
      activeCompositionRevisionIds: { [composition.compositionId]: composition.revisionId } },
  });
  const head = storage.readSegmentedStockHead();
  const readWorld = vi.spyOn(storage, "readWorld").mockImplementation(() => { throw new Error("Item inspection materialized the world."); });
  const queries = vi.spyOn(storage, "queryInventoryCatalogRecords");
  const result = await inventory.catalog.inspectItem({ itemId: "inspection-family", includeCompositions: true });
  expect(result.itemRevisions.map(({ revisionId }) => revisionId)).toEqual(items.map(({ revisionId }) => revisionId));
  expect(result.activeItem?.revisionId).toBe(lastRevision.revisionId);
  expect(result.packagingRevisions).toEqual(packaging);
  expect(result.compositions).toEqual([composition]);
  expect(result.compositionOutputItemRevisions).toEqual([output]);
  /** Count item-history pages, including every continuation cursor. */
  let itemPages = 0;
  /** Count package-bucket pages, including complete empty buckets. */
  let packagePages = 0;
  /** Detect repeated package-bucket reads for any selected item revision. */
  const packageReadsByRevision = new Map<string, number>();
  /** Preserve the order of item-history cursors actually sent to the reader. */
  const itemPageCursors: (string | undefined)[] = [];
  for (const [input] of queries.mock.calls) {
    expect(input.catalogRoot).toBe(head.catalogRoot);
    if (input.index === InventoryCatalogQueryIndex.ItemRevisionsByItem) {
      expect(input.id).toBe("inspection-family");
      itemPages += 1;
      itemPageCursors.push(input.afterRevisionId);
    } else {
      expect(input.index).toBe(InventoryCatalogQueryIndex.PackagingByItemRevision);
      packagePages += 1;
      packageReadsByRevision.set(input.id, (packageReadsByRevision.get(input.id) ?? 0) + 1);
    }
  }
  expect({ itemPages, packagePages }).toEqual({ itemPages: 2, packagePages: 257 });
  expect(itemPageCursors).toEqual([undefined, "inspection-family-v255"]);
  expect([...packageReadsByRevision.keys()].sort()).toEqual(items.map(({ revisionId }) => revisionId));
  expect([...packageReadsByRevision.values()].every((count) => count === 1)).toBe(true);
  expect(readWorld).not.toHaveBeenCalled();
  readWorld.mockRestore();
});


it.each([false, true])("orders compositions by stable identity on both item inspection routes (canonical=%s)", async (canonical) => {
  const source = defineScalarInventoryItem({
    itemId: "order-source", revisionId: "order-source-v1", axisId: "pieces", unit: "piece",
  });
  const output = defineScalarInventoryItem({
    itemId: "order-output", revisionId: "order-output-v1", axisId: "pieces", unit: "piece",
  });
  const firstPackage = defineScalarInventoryPackaging({
    revisionId: "order-package-a", item: source, packageUnit: "kit-a", contains: "1",
  });
  const secondPackage = defineScalarInventoryPackaging({
    revisionId: "order-package-b", item: source, packageUnit: "kit-b", contains: "1",
  });
  /** Stable composition order disagrees with both exact revision and source-package order. */
  const compositions = [
    { compositionId: "order-a", revisionId: "order-z-v1", sourcePackagingRevisionId: secondPackage.revisionId },
    { compositionId: "order-b", revisionId: "order-a-v1", sourcePackagingRevisionId: firstPackage.revisionId },
  ].map((identity): InventoryCompositionDefinitionRevision => ({
    ...identity,
    outputs: [{
      outputId: "component", itemRevisionId: output.revisionId, lotPolicy: InventoryCompositionOutputLotPolicy.None,
      amount: { kind: InventoryCompositionOutputAmountKind.Measured,
        measurements: inventoryMeasurementVector(inventoryMeasurement("pieces", parseQuantity("1", "piece"))) },
    }],
  }));
  const catalog = defineInventoryCatalog({
    itemRevisions: [source, output],
    activeItemRevisionIds: { [source.itemId]: source.revisionId, [output.itemId]: output.revisionId },
    packagingRevisions: [firstPackage, secondPackage],
    compositionRevisions: compositions,
    activeCompositionRevisionIds: Object.fromEntries(compositions.map((composition) =>
      [composition.compositionId, composition.revisionId])),
  });
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const inventory = createInventoryOnce({ storage, catalog });
  await inventory.catalog.publish({ operationId: "order-catalog", occurredAtEpochMs: time0 });
  /** The native control must use its keyed relationships rather than falling back to canonical materialization. */
  const world = canonical ? undefined : vi.spyOn(backing, "readWorld").mockRejectedValue(
    new Error("Keyed composition inspection materialized the world."),
  );
  try {
    const inspection = await inventory.catalog.inspectItem({ itemId: source.itemId, includeCompositions: true });
    expect(inspection.compositions.map((composition) => composition.revisionId))
      .toEqual(["order-z-v1", "order-a-v1"]);
    expect(inspection.compositions).toEqual(catalog.compositionRevisions);
    expect(inspection.compositionOutputItemRevisions).toEqual([output]);
    expect(world?.mock.calls ?? []).toHaveLength(0);
  } finally {
    world?.mockRestore();
  }
});

it.each([false, true])("returns the prepared scalar catalogue after fresh publication without another acquisition (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const operationId = "scalar-completed-result";
  const initialHead = backing.readSegmentedStockHead();
  /** Fail only catalogue acquisition after the real shared publication has completed. */
  let publicationCompleted = false;
  /** Reject world acquisition only after the real coordinator or native publisher has returned. */
  let completedWorldReads = 0;
  /** Count actual attempts to reacquire catalogue rows after native publication succeeds. */
  let completedCatalogueReads = 0;
  const readWorld = storage.readWorld.bind(storage);
  const world = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
    if (publicationCompleted) {
      completedWorldReads += 1;
      throw new Error("Catalogue acquisition after completed scalar publication failed.");
    }
    return readWorld();
  });
  /** The coordinator may read its result world before returning; scalar result acquisition starts afterward. */
  const coordinate = coordinator.commitInventoryOperation;
  const canonicalPublication = vi.spyOn(coordinator, "commitInventoryOperation").mockImplementation(async (input) => {
    const result = await coordinate(input);
    if (input.operationId === operationId) publicationCompleted = true;
    return result;
  });
  const queryCatalog = backing.queryInventoryCatalogRecords.bind(backing);
  const query = vi.spyOn(backing, "queryInventoryCatalogRecords").mockImplementation((input) => {
    if (publicationCompleted) {
      completedCatalogueReads += 1;
      throw new Error("Catalogue acquisition after completed scalar publication failed.");
    }
    return queryCatalog(input);
  });
  /** Preserve real exact-key acquisition while the scalar result is being prepared before publication. */
  const readCatalogRecords = backing.readInventoryCatalogRecords.bind(backing);
  /** Reject any exact-key catalogue reacquisition after the native publisher has completed. */
  const exactCatalogRead = vi.spyOn(backing, "readInventoryCatalogRecords").mockImplementation(
    /** Keep the accepted-root exact reader until the real publication closes its result boundary. */
    (input) => {
      if (publicationCompleted) {
        completedCatalogueReads += 1;
        throw new Error("Catalogue acquisition after completed scalar publication failed.");
      }
      return readCatalogRecords(input);
    }
  );
  const commit = backing.commitSegmentedCatalogOperation.bind(backing);
  const publication = vi.spyOn(backing, "commitSegmentedCatalogOperation").mockImplementation(async (input) => {
    const result = await commit(input);
    if (result !== undefined && input.operationId === operationId) publicationCompleted = true;
    return result;
  });
  try {
    const [result] = await Promise.allSettled([ensureInventoryScalarCatalogRevision({
      storage, itemId: "result-item", requestedUnit: "box", allowCreate: true,
      seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] },
      operationId, occurredAtEpochMs: time0, defineRevision,
    })]);
    const retained = await backing.readOperation(operationId);
    expect(retained?.state).toBe(InventoryDurableOperationState.Completed);
    expect(retained?.receipt).toBeDefined();
    expect(backing.readSegmentedStockHead().worldRevision).toBe(initialHead.worldRevision + 1);
    expect(result).toMatchObject({
      status: "fulfilled",
      value: { itemRevisionId: "result-item:piece:box-10", published: true, replayed: false },
    });
    if (result?.status === "fulfilled") {
      expect(result.value.catalog.activeItem("result-item").revisionId).toBe(result.value.itemRevisionId);
      expect(result.value.catalog.itemRevisionsForItem("result-item").map((item) => item.revisionId))
        .toEqual([result.value.itemRevisionId]);
      expect(result.value.catalog.packagingRevisionsForItemRevision(result.value.itemRevisionId).map((packaging) => packaging.packageUnit))
        .toEqual(["box"]);
    }
    expect(publicationCompleted).toBe(true);
    expect(completedWorldReads).toBe(0);
    expect(completedCatalogueReads).toBe(0);
  } finally {
    publication.mockRestore();
    canonicalPublication.mockRestore();
    exactCatalogRead.mockRestore();
    query.mockRestore();
    world.mockRestore();
  }
});

it("does not begin scalar publication when preparing its selected result fails", async () => {
  const storage = createInMemoryInventoryDurableStorage();
  const before = storage.readSegmentedStockHead();
  /** The first bucket read selects the declaration; the second prepares its admitted result before commit. */
  let selectedFamilyReads = 0;
  const queryCatalog = storage.queryInventoryCatalogRecords.bind(storage);
  const query = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation((input) => {
    if (input.index === InventoryCatalogQueryIndex.ItemRevisionsByItem && input.id === "prepare-result") {
      selectedFamilyReads += 1;
      if (selectedFamilyReads === 2) throw new Error("Selected catalogue result is temporarily unreadable.");
    }
    return queryCatalog(input);
  });
  const commit = vi.spyOn(storage, "commitSegmentedCatalogOperation");
  const command = {
    storage, itemId: "prepare-result", requestedUnit: "box", allowCreate: true,
    seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] },
    operationId: "prepare-result", occurredAtEpochMs: time0, defineRevision,
  };
  try {
    await expect(ensureInventoryScalarCatalogRevision(command)).rejects.toThrow("Selected catalogue result is temporarily unreadable.");
    expect(selectedFamilyReads).toBe(2);
    expect(commit).not.toHaveBeenCalled();
    expect(await storage.readOperation(command.operationId)).toBeUndefined();
    expect(storage.readSegmentedStockHead()).toEqual(before);
    const retried = await ensureInventoryScalarCatalogRevision(command);
    expect(retried).toMatchObject({ published: true, replayed: false });
    expect(retried.catalog.activeItem(command.itemId).revisionId).toBe("prepare-result:piece:box-10");
    expect(storage.readSegmentedStockHead().worldRevision).toBe(before.worldRevision + 1);
  } finally {
    query.mockRestore();
    commit.mockRestore();
  }
});

it.each([false, true])("keeps unchanged scalar selection distinct from retained activation replay and current peer selection (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const first = defineRevision({ itemId: "scalar-replay", primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] });
  const selected = defineRevision({ itemId: first.item.itemId, primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] });
  const inventory = createInventoryOnce({ storage });
  await inventory.catalog.extend({
    operationId: "scalar-replay-base", occurredAtEpochMs: time0,
    extension: {
      itemRevisions: [first.item, selected.item], packagingRevisions: [...first.packaging, ...selected.packaging],
      activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId },
    },
  });
  const command = {
    storage, itemId: first.item.itemId, requestedUnit: "box", allowCreate: false, activateRevision: true,
    seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] },
    operationId: "scalar-replay-activate", occurredAtEpochMs: time1,
  };
  const published = await ensureInventoryScalarCatalogRevision(command);
  expect(published).toMatchObject({ published: true, replayed: false, itemRevisionId: selected.item.revisionId });
  const activeHead = backing.readSegmentedStockHead();
  const unchanged = await ensureInventoryScalarCatalogRevision(command);
  expect(unchanged).toMatchObject({ published: false, replayed: false, itemRevisionId: selected.item.revisionId });
  expect(backing.readSegmentedStockHead()).toEqual(activeHead);
  await inventory.catalog.extend({
    operationId: "scalar-replay-peer", occurredAtEpochMs: time2,
    extension: { activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId } },
  });
  const peerHead = backing.readSegmentedStockHead();
  const retained = await backing.readOperation(command.operationId);
  const replayed = await ensureInventoryScalarCatalogRevision(command);
  expect(replayed).toMatchObject({ published: false, replayed: true, itemRevisionId: selected.item.revisionId });
  expect(replayed.catalog.activeItem(first.item.itemId)).toEqual(first.item);
  expect(replayed.catalog.itemRevisionsForItem(first.item.itemId)).toEqual([first.item, selected.item]);
  expect(replayed.catalog.packagingRevisionsForItemRevision(selected.item.revisionId)).toEqual(selected.packaging);
  expect(published.catalog.activeItem(first.item.itemId)).toEqual(selected.item);
  expect(backing.readSegmentedStockHead()).toEqual(peerHead);
  expect(await backing.readOperation(command.operationId)).toEqual(retained);
});

it.each([false, true])("discards a prepared scalar result when its publication fence finds a retained activation (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const first = defineRevision({ itemId: "scalar-retained-fence", primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] });
  const selected = defineRevision({ itemId: first.item.itemId, primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] });
  const inventory = createInventoryOnce({ storage });
  await inventory.catalog.extend({
    operationId: "scalar-retained-base", occurredAtEpochMs: time0,
    extension: {
      itemRevisions: [first.item, selected.item], packagingRevisions: [...first.packaging, ...selected.packaging],
      activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId },
    },
  });
  const command = {
    storage, itemId: first.item.itemId, requestedUnit: "box", allowCreate: false, activateRevision: true,
    seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] },
    operationId: "scalar-retained-activate", occurredAtEpochMs: time1,
  };
  const publishAfterPeer = holdScalarCatalogPublication({
    storage, backing, canonical, operationId: command.operationId,
  });
  const pending = ensureInventoryScalarCatalogRevision(command);
  const peerHead = await publishAfterPeer(pending, async () => {
    const winner = await ensureInventoryScalarCatalogRevision(command);
    expect(winner).toMatchObject({ published: true, replayed: false });
    expect(winner.catalog.activeItem(first.item.itemId)).toEqual(selected.item);
    await inventory.catalog.extend({
      operationId: "scalar-retained-peer", occurredAtEpochMs: time2,
      extension: { activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId } },
    });
  });
  const replayed = await pending;
  expect(replayed).toMatchObject({ published: false, replayed: true, itemRevisionId: selected.item.revisionId });
  expect(replayed.catalog.activeItem(first.item.itemId)).toEqual(first.item);
  expect(replayed.catalog.itemRevisionsForItem(first.item.itemId)).toEqual([first.item, selected.item]);
  expect(replayed.catalog.packagingRevisionsForItemRevision(selected.item.revisionId)).toEqual(selected.packaging);
  expect(backing.readSegmentedStockHead()).toEqual(peerHead);
  expect(peerHead.worldRevision).toBe(3);
});


it.each([
  { canonical: false, reasonKind: "default" }, { canonical: true, reasonKind: "default" },
  { canonical: false, reasonKind: "constant" }, { canonical: true, reasonKind: "constant" },
  { canonical: false, reasonKind: "callback" }, { canonical: true, reasonKind: "callback" },
])("replays a scalar append after selection becomes activation (canonical=$canonical, reason=$reasonKind)", async ({ canonical, reasonKind }) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const first = defineRevision({ itemId: "scalar-append-replay", primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] });
  const inventory = createInventoryOnce({ storage });
  await inventory.catalog.extend({
    operationId: "scalar-append-replay-base", occurredAtEpochMs: time0,
    extension: { itemRevisions: [first.item], packagingRevisions: first.packaging,
      activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId } },
  });
  /** Audit callbacks describe the selected publication path, including a retained replay. */
  const reason = vi.fn((kind: InventoryScalarCatalogPublicationKind) => "Scalar audit: " + kind);
  const command = {
    storage, itemId: first.item.itemId, requestedUnit: "box", allowCreate: true, activateRevision: true,
    seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] },
    operationId: "scalar-append-replay-command", occurredAtEpochMs: time1, defineRevision,
    ...(reasonKind === "constant" ? { reason: "Authored scalar approval." } : reasonKind === "callback" ? { reason } : {}),
  };
  const published = await ensureInventoryScalarCatalogRevision(command);
  expect(published).toMatchObject({ itemRevisionId: "scalar-append-replay:piece:box-20", published: true, replayed: false });
  const retained = await backing.readOperation(command.operationId);
  const activeHead = backing.readSegmentedStockHead();
  /** Already active selection must not acquire the retained operation or invoke the audit callback. */
  const operationReads = vi.spyOn(storage, "readOperation");
  try {
    const unchanged = await ensureInventoryScalarCatalogRevision(command);
    expect(unchanged).toMatchObject({ itemRevisionId: published.itemRevisionId, published: false, replayed: false });
    expect(operationReads).not.toHaveBeenCalled();
    expect(backing.readSegmentedStockHead()).toEqual(activeHead);
    expect(reason).toHaveBeenCalledTimes(reasonKind === "callback" ? 1 : 0);
  } finally {
    operationReads.mockRestore();
  }
  await inventory.catalog.extend({
    operationId: "scalar-append-replay-peer", occurredAtEpochMs: time2,
    extension: { activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId } },
  });
  const peerHead = backing.readSegmentedStockHead();
  const replayed = await ensureInventoryScalarCatalogRevision(command);
  expect(replayed).toMatchObject({ itemRevisionId: published.itemRevisionId, published: false, replayed: true });
  expect(replayed.catalog.activeItem(first.item.itemId)).toEqual(first.item);
  expect(replayed.catalog.packagingRevisionsForItemRevision(published.itemRevisionId))
    .toEqual(published.catalog.packagingRevisionsForItemRevision(published.itemRevisionId));
  expect(backing.readSegmentedStockHead()).toEqual(peerHead);
  expect(await backing.readOperation(command.operationId)).toEqual(retained);
  if (reasonKind === "callback") {
    expect(reason.mock.calls).toEqual([
      [InventoryScalarCatalogPublicationKind.AppendAndActivate],
      [InventoryScalarCatalogPublicationKind.ActivateExisting],
    ]);
    expect(retained?.event?.reason).toBe("Scalar audit: append-and-activate");
  }
  /** Authored physical meaning and an authored constant reason remain part of retained intent. */
  await expect(ensureInventoryScalarCatalogRevision({
    ...command, seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "30" }] },
  })).rejects.toThrow("changed intent");
  await expect(ensureInventoryScalarCatalogRevision({ ...command, reason: "Changed scalar approval." }))
    .rejects.toThrow("changed intent");
  expect(backing.readSegmentedStockHead()).toEqual(peerHead);
  expect(await backing.readOperation(command.operationId)).toEqual(retained);
});

it.each([
  { canonical: false, extendSelected: true }, { canonical: true, extendSelected: true },
  { canonical: false, extendSelected: false }, { canonical: true, extendSelected: false },
])("revalidates the complete scalar package declaration after a peer extension (canonical=$canonical, selected=$extendSelected)", async ({ canonical, extendSelected }) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const first = defineRevision({ itemId: "scalar-package-race", primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] });
  const selected = defineRevision({ itemId: first.item.itemId, primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] });
  const inventory = createInventoryOnce({ storage });
  await inventory.catalog.extend({
    operationId: "scalar-package-race-base", occurredAtEpochMs: time0,
    extension: { itemRevisions: [first.item, selected.item], packagingRevisions: [...first.packaging, ...selected.packaging],
      activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId } },
  });
  const command = {
    storage, itemId: first.item.itemId, requestedUnit: "box", allowCreate: false, activateRevision: true,
    seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] },
    operationId: "scalar-package-race-activate", occurredAtEpochMs: time1,
  };
  /** Only the selected revision's complete package declaration constrains this activation. */
  const peerPackage = defineScalarInventoryPackaging({
    revisionId: "scalar-package-race-carton", item: extendSelected ? selected.item : first.item,
    packageUnit: "carton", contains: "24",
  });
  const publishAfterPeer = holdScalarCatalogPublication({ storage, backing, canonical, operationId: command.operationId });
  const pending = ensureInventoryScalarCatalogRevision(command);
  const peerHead = await publishAfterPeer(pending, async () => {
    await inventory.catalog.extend({
      operationId: "scalar-package-race-peer", occurredAtEpochMs: time2,
      extension: { packagingRevisions: [peerPackage] },
    });
  });
  if (extendSelected) {
    await expect(pending).rejects.toThrow("complete scalar declaration");
    expect(await backing.readOperation(command.operationId)).toBeUndefined();
    expect(backing.readSegmentedStockHead()).toEqual(peerHead);
  } else {
    const published = await pending;
    expect(published).toMatchObject({ itemRevisionId: selected.item.revisionId, published: true, replayed: false });
    expect(published.catalog.activeItem(first.item.itemId)).toEqual(selected.item);
    expect(published.catalog.packagingRevisionsForItemRevision(selected.item.revisionId)).toEqual(selected.packaging);
    expect(backing.readSegmentedStockHead().worldRevision).toBe(peerHead.worldRevision + 1);
  }
  const current = await inventory.catalog.inspectItem({ itemId: first.item.itemId });
  expect(current.activeItem).toEqual(extendSelected ? first.item : selected.item);
  expect(current.lookup.packagingRevision(peerPackage.revisionId)).toEqual(peerPackage);
  expect(current.lookup.packagingRevision(peerPackage.revisionId).fixedContents.primary.quantity).toEqual(parseQuantity("24", "piece"));
});

it.each([
  { canonical: false, activateRevision: false }, { canonical: true, activateRevision: false },
  { canonical: false, activateRevision: true }, { canonical: true, activateRevision: true },
])("rechecks scalar exact-match selection after a competing retained match (canonical=$canonical, activate=$activateRevision)", async ({ canonical, activateRevision }) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const first = defineRevision({ itemId: "scalar-matching-race", primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] });
  const peerItem = defineScalarInventoryItem({ itemId: first.item.itemId, revisionId: "scalar-peer-match", axisId: "stock", unit: "piece" });
  const peerPackage = defineScalarInventoryPackaging({ revisionId: "scalar-peer-box", item: peerItem, packageUnit: "box", contains: "20" });
  const inventory = createInventoryOnce({ storage });
  await inventory.catalog.extend({
    operationId: "scalar-matching-race-base", occurredAtEpochMs: time0,
    extension: { itemRevisions: [first.item], packagingRevisions: first.packaging,
      activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId } },
  });
  const command = {
    storage, itemId: first.item.itemId, requestedUnit: "box", allowCreate: true, activateRevision,
    seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] },
    operationId: "scalar-matching-race-append", occurredAtEpochMs: time1, defineRevision,
  };
  const publishAfterPeer = holdScalarCatalogPublication({ storage, backing, canonical, operationId: command.operationId });
  const pending = ensureInventoryScalarCatalogRevision(command);
  const peerHead = await publishAfterPeer(pending, async () => {
    await inventory.catalog.extend({
      operationId: "scalar-matching-race-peer", occurredAtEpochMs: time2,
      extension: { itemRevisions: [peerItem], packagingRevisions: [peerPackage] },
    });
  });
  await expect(pending).rejects.toThrow("matches 2 retained revisions");
  expect(await backing.readOperation(command.operationId)).toBeUndefined();
  expect(backing.readSegmentedStockHead()).toEqual(peerHead);
  /** A fresh selection sees only the peer's retained match after the ambiguous candidate was rejected. */
  const selected = await ensureInventoryScalarCatalogRevision(command);
  expect(selected).toMatchObject({ itemRevisionId: peerItem.revisionId, published: activateRevision, replayed: false });
  expect(selected.catalog.activeItem(first.item.itemId)).toEqual(activateRevision ? peerItem : first.item);
  expect(selected.catalog.itemRevisionsForItem(first.item.itemId)).toHaveLength(2);
  expect(selected.catalog.packagingRevisionsForItemRevision(peerItem.revisionId)).toEqual([peerPackage]);
  expect(() => selected.catalog.itemRevision("scalar-matching-race:piece:box-20")).toThrow();
  expect((await backing.readOperation(command.operationId))?.state)
    .toBe(activateRevision ? InventoryDurableOperationState.Completed : undefined);
  if (activateRevision) {
    expect(backing.readSegmentedStockHead()).toMatchObject({
      worldRevision: peerHead.worldRevision + 1, recordSequence: peerHead.recordSequence + 1,
    });
    expect(backing.readSegmentedStockHead().catalogRoot).not.toBe(peerHead.catalogRoot);
  } else expect(backing.readSegmentedStockHead()).toEqual(peerHead);
});


it.each([
  { canonical: false, competingMatch: true }, { canonical: true, competingMatch: true },
  { canonical: false, competingMatch: false }, { canonical: true, competingMatch: false },
])("rechecks retained scalar activation using the published active pointer (canonical=$canonical, competing=$competingMatch)", async ({ canonical, competingMatch }) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const first = defineRevision({ itemId: "scalar-retained-match-race", primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] });
  const selected = defineRevision({ itemId: first.item.itemId, primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] });
  const peerItem = defineScalarInventoryItem({ itemId: first.item.itemId, revisionId: "scalar-retained-peer", axisId: "stock", unit: "piece" });
  const peerPackage = defineScalarInventoryPackaging({
    revisionId: "scalar-retained-peer-box", item: peerItem, packageUnit: "box", contains: competingMatch ? "20" : "30",
  });
  const inventory = createInventoryOnce({ storage });
  await inventory.catalog.extend({
    operationId: "scalar-retained-match-base", occurredAtEpochMs: time0,
    extension: { itemRevisions: [first.item, selected.item], packagingRevisions: [...first.packaging, ...selected.packaging],
      activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId } },
  });
  /** Selecting an already retained revision must never call the application definition factory. */
  const factory = vi.fn(defineRevision);
  const command = {
    storage, itemId: first.item.itemId, requestedUnit: "box", allowCreate: false, activateRevision: true,
    seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] },
    operationId: "scalar-retained-match-activate", occurredAtEpochMs: time1, defineRevision: factory,
  };
  const publishAfterPeer = holdScalarCatalogPublication({ storage, backing, canonical, operationId: command.operationId });
  const pending = ensureInventoryScalarCatalogRevision(command);
  const peerHead = await publishAfterPeer(pending, async () => {
    await inventory.catalog.extend({
      operationId: "scalar-retained-match-peer", occurredAtEpochMs: time2,
      extension: { itemRevisions: [peerItem], packagingRevisions: [peerPackage] },
    });
  });
  if (competingMatch) {
    await expect(pending).rejects.toThrow("matches 2 retained revisions");
    expect(await backing.readOperation(command.operationId)).toBeUndefined();
    expect(backing.readSegmentedStockHead()).toEqual(peerHead);
    expect((await inventory.catalog.activeItem(first.item.itemId)).revisionId).toBe(first.item.revisionId);
  } else {
    const published = await pending;
    expect(published).toMatchObject({ itemRevisionId: selected.item.revisionId, published: true, replayed: false });
    expect(published.catalog.activeItem(first.item.itemId)).toEqual(selected.item);
    expect(published.catalog.packagingRevisionsForItemRevision(selected.item.revisionId)).toEqual(selected.packaging);
    expect(backing.readSegmentedStockHead()).toMatchObject({
      worldRevision: peerHead.worldRevision + 1, recordSequence: peerHead.recordSequence + 1,
    });
    expect((await backing.readOperation(command.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
  }
  expect(factory).not.toHaveBeenCalled();
});

it.each([
  { canonical: false, changed: "none" }, { canonical: true, changed: "none" },
  { canonical: false, changed: "item" }, { canonical: true, changed: "item" },
  { canonical: false, changed: "package" }, { canonical: true, changed: "package" },
])("binds overlapping first scalar publications to immutable selected meaning (canonical=$canonical, changed=$changed)", async ({ canonical, changed }) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const itemId = "scalar-first-meaning";
  const operationId = "scalar-first-meaning-operation";
  const winnerItem = defineScalarInventoryItem({
    itemId, revisionId: "scalar-first-meaning-v1", unit: "piece",
    tracking: { lot: InventoryTrackingRequirement.Required },
  });
  /** The peer's exact package differs from a changed factory even when its physical quantity is equal. */
  const winnerPackage = defineScalarInventoryPackaging({
    /** Exact immutable identity of the peer's ten-piece box. */
    revisionId: "scalar-first-box-a",
    /** Both package candidates belong to the same item revision. */
    item: winnerItem,
    /** Human units alone cannot identify this package. */
    packageUnit: "box",
    /** Physical contents stay equal in every package-identity case. */
    contains: "10",
  });
  /** The held call fixes item and package meaning before either publication completes. */
  const pendingFactory = vi.fn((declaration: InventoryScalarCatalogDeclaration) => ({
    /** Change only the lot rule in the existing item-meaning opposition. */
    item: defineScalarInventoryItem({
      /** Preserve the declared stable item identity. */
      itemId: declaration.itemId,
      /** The item revision identity itself stays equal in every case. */
      revisionId: winnerItem.revisionId,
      /** Preserve the declared scalar unit. */
      unit: declaration.primaryUnit,
      /** Equal revision IDs cannot replay a different immutable lot rule. */
      tracking: { lot: changed === "item" ? InventoryTrackingRequirement.Optional : InventoryTrackingRequirement.Required },
    }),
    /** Exact package identity is independent of the identical unit and quantity. */
    packaging: [defineScalarInventoryPackaging({
      /** Select the alternative identity only for the package-meaning opposition. */
      revisionId: changed === "package" ? "scalar-first-box-b" : winnerPackage.revisionId,
      /** Both candidates retain the same exact item ownership. */
      item: winnerItem,
      /** The package unit is unchanged between peers. */
      packageUnit: "box",
      /** The package contents are unchanged between peers. */
      contains: "10",
    })],
  }));
  /** The peer is a real first publication with the same operation and exact item identity. */
  const winnerFactory = vi.fn(() => ({
    /** Original immutable lot rule. */
    item: winnerItem,
    /** Original exact ten-piece package. */
    packaging: [winnerPackage],
  }));
  const command = {
    /** Exercise the selected native or canonical publication path. */
    storage,
    /** Both calls publish the same stable item. */
    itemId,
    /** Require their package choice to resolve in the returned catalogue. */
    requestedUnit: "box",
    /** Both calls may publish this first revision. */
    allowCreate: true,
    /** Both calls select this revision as active. */
    activateRevision: true,
    /** Package identities may differ despite this equal physical declaration. */
    seed: {
      /** Scalar stock axis. */
      primaryUnit: "piece",
      /** Complete equal package meaning for both factories. */
      packageLevels: [{ unit: "box", primaryQuantity: "10" }],
    },
    /** Compete for one durable retry identity. */
    operationId,
    /** Both authored occurrences are identical. */
    occurredAtEpochMs: time0,
  };
  /** Preserve the peer's completed operation before the held publisher is released. */
  let winnerOperation: Awaited<ReturnType<typeof backing.readOperation>>;
  const readWorld = canonical ? undefined : vi.spyOn(backing, "readWorld").mockRejectedValue(
    new Error("First scalar publication read the complete world."),
  );
  try {
    const publishAfterPeer = holdScalarCatalogPublication({ storage, backing, canonical, operationId });
    const pending = ensureInventoryScalarCatalogRevision({ ...command, defineRevision: pendingFactory });
    const peerHead = await publishAfterPeer(pending, async () => {
      const winner = await ensureInventoryScalarCatalogRevision({ ...command, defineRevision: winnerFactory });
      expect(winner).toMatchObject({ itemRevisionId: winnerItem.revisionId, published: true, replayed: false });
      expect(winner.catalog.activeItem(itemId)).toEqual(winnerItem);
      winnerOperation = await backing.readOperation(operationId);
      expect(winnerOperation?.state).toBe(InventoryDurableOperationState.Completed);
    });
    if (changed !== "none") {
      await expect(pending).rejects.toThrow("changed intent");
    } else {
      const replayed = await pending;
      expect(replayed).toMatchObject({ itemRevisionId: winnerItem.revisionId, published: false, replayed: true });
      expect(replayed.catalog.itemRevision(winnerItem.revisionId)).toEqual(winnerItem);
      expect(replayed.catalog.packagingRevisionsForItemRevision(winnerItem.revisionId)).toEqual([winnerPackage]);
    }
    expect(pendingFactory).toHaveBeenCalledTimes(1);
    expect(winnerFactory).toHaveBeenCalledTimes(1);
    expect(backing.readSegmentedStockHead()).toEqual(peerHead);
    expect(peerHead.worldRevision).toBe(1);
    expect(peerHead.recordSequence).toBe(1);
    expect(await backing.readOperation(operationId)).toEqual(winnerOperation);
    expect((await createInventoryOnce({ storage }).catalog.activeItem(itemId)).tracking.lot)
      .toBe(InventoryTrackingRequirement.Required);
    expect(readWorld?.mock.calls ?? []).toHaveLength(0);
  } finally {
    readWorld?.mockRestore();
  }
});

it.each([false, true])("keeps normalized factory item and package meaning stable through scalar append activation (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const first = defineRevision({
    itemId: "scalar-normalized-meaning", primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }],
  });
  const inventory = createInventoryOnce({ storage });
  await inventory.catalog.extend({
    operationId: "scalar-normalized-base", occurredAtEpochMs: time0,
    extension: { itemRevisions: [first.item], packagingRevisions: first.packaging,
      activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId } },
  });
  /** Plain typed factory definitions may leave qualified dimensions for the shared admission normalizer to order. */
  const factory = vi.fn((declaration: InventoryScalarCatalogDeclaration) => {
    const definitions = defineRevision(declaration);
    return {
      item: { ...definitions.item, qualifiedDimensions: [
        { dimensionId: "z", description: "Later normalized dimension." },
        { dimensionId: "a", description: "Earlier normalized dimension." },
      ] },
      /** Factory ordering differs from the retained catalogue's canonical package bucket. */
      packaging: [...definitions.packaging].reverse(),
    };
  });
  const command = {
    storage, itemId: first.item.itemId, requestedUnit: "box", allowCreate: true, activateRevision: true,
    seed: {
      /** Keep the existing primary axis. */
      primaryUnit: "piece",
      /** Two levels expose the factory-versus-retained package ordering difference. */
      packageLevels: [{ unit: "box", primaryQuantity: "20" }, { unit: "carton", primaryQuantity: "100" }],
    },
    operationId: "scalar-normalized-append", occurredAtEpochMs: time1, defineRevision: factory,
  };
  const published = await ensureInventoryScalarCatalogRevision(command);
  expect(published).toMatchObject({ published: true, replayed: false });
  expect(published.catalog.itemRevision(published.itemRevisionId).qualifiedDimensions).toEqual([
    { dimensionId: "a", description: "Earlier normalized dimension." },
    { dimensionId: "z", description: "Later normalized dimension." },
  ]);
  /** The fixture declares these exact revisions in canonical box-then-carton order. */
  const expectedPackageIds = [
    "scalar-normalized-meaning:piece:box-20:carton-100:package:box",
    "scalar-normalized-meaning:piece:box-20:carton-100:package:carton",
  ];
  expect(published.catalog.packagingRevisionsForItemRevision(published.itemRevisionId)
    .map((packaging) => packaging.revisionId)).toEqual(expectedPackageIds);
  const retained = await backing.readOperation(command.operationId);
  await inventory.catalog.extend({
    operationId: "scalar-normalized-peer", occurredAtEpochMs: time2,
    extension: { activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId } },
  });
  const peerHead = backing.readSegmentedStockHead();
  const replayed = await ensureInventoryScalarCatalogRevision(command);
  expect(replayed).toMatchObject({ itemRevisionId: published.itemRevisionId, published: false, replayed: true });
  expect(replayed.catalog.itemRevision(published.itemRevisionId)).toEqual(published.catalog.itemRevision(published.itemRevisionId));
  expect(replayed.catalog.packagingRevisionsForItemRevision(published.itemRevisionId)
    .map((packaging) => packaging.revisionId)).toEqual(expectedPackageIds);
  expect(replayed.catalog.packagingRevisionsForItemRevision(published.itemRevisionId))
    .toEqual(published.catalog.packagingRevisionsForItemRevision(published.itemRevisionId));
  expect(replayed.catalog.activeItem(first.item.itemId)).toEqual(first.item);
  expect(factory).toHaveBeenCalledTimes(1);
  expect(await backing.readOperation(command.operationId)).toEqual(retained);
  expect(backing.readSegmentedStockHead()).toEqual(peerHead);
});

it.each(["resume", "abort"] as const)("keeps a detached immutable reference operation through %s", async (outcome) => {
  const operationId = "immutable-operation";
  const failure = new Error("pause at the retained receipt");
  /** Fail the receipt stage until the retained plan has been inspected. */
  let paused = true;
  const storage = createInMemoryInventoryDurableStorage({
    /** Stop after durable event/projection/other stage writes have retained the original plan. */
    failpoint({ stage, timing, operationId: id }) {
      if (paused && stage === InventoryStorageWriteStage.Receipt && timing === "before" && id === operationId)
        throw failure;
    },
  });
  const original = storage.commitSegmentedCatalogOperation.bind(storage);
  /** Caller-side copy of the admitted input, mutated later to prove detachment. */
  let source: Parameters<typeof original>[0] | undefined;
  vi.spyOn(storage, "commitSegmentedCatalogOperation").mockImplementation(input => {
    source = structuredClone(input);
    return original(source);
  });
  const template = defineRevision({ itemId: "owned", primaryUnit: "piece",
    packageLevels: [{ unit: "box", primaryQuantity: "20" }] });
  const inventory = createInventoryOnce({ storage, clock: { nowEpochMs: () => time2 } });
  const command = { operationId, occurredAtEpochMs: time1, extension: {
    itemRevisions: [template.item], packagingRevisions: template.packaging,
    activeItemRevisionIds: { owned: template.item.revisionId },
  } };
  await expect(inventory.catalog.extend(command)).rejects.toBe(failure);
  const first = await storage.readOperation(operationId);
  if (first === undefined) throw new Error("Expected the applying operation.");
  expect(first.state).toBe(InventoryDurableOperationState.Applying);
  const retained = first.segmentedPlan;
  const catalog = retained?.catalogDelta;
  const sourceRecord = source?.catalogDelta.records[0];
  const retainedRecord = catalog?.records[0];
  if (retained === undefined || sourceRecord === undefined || retainedRecord === undefined)
    throw new Error("Expected the retained catalogue plan and its source record.");
  expect(Reflect.set(sourceRecord, "id", "mutated-after-admission")).toBe(true);
  expect(retainedRecord.id).not.toBe(sourceRecord.id);
  expect(Reflect.set(retainedRecord, "id", "mutated-through-a-read")).toBe(false);
  expect(Reflect.set(first.receipt, "worldRevision", 99)).toBe(false);
  expect((await storage.writeEvent(operationId)).segmentedPlan).toBe(retained);
  expect((await storage.writeProjection(operationId)).segmentedPlan).toBe(retained);
  expect((await storage.writeReservations(operationId)).segmentedPlan).toBe(retained);
  expect((await storage.writeCounts(operationId)).segmentedPlan).toBe(retained);
  expect((await storage.listApplyingOperations({ limit: 1 }))[0]?.segmentedPlan).toBe(retained);
  paused = false;
  if (outcome === "abort") {
    expect((await storage.abort(operationId)).state).toBe(InventoryDurableOperationState.Aborted);
    expect(storage.readSegmentedStockHead().worldRevision).toBe(0);
    expect(await inventory.read.packagingRevisions({ itemId: "owned" })).toEqual([]);
    await expect(inventory.catalog.extend(command)).rejects.toThrow("Aborted");
  } else {
    expect((await inventory.catalog.extend(command)).replayed).toBe(true);
    expect((await storage.readOperation(operationId))?.segmentedPlan).toBeUndefined();
    expect(storage.readSegmentedStockHead().worldRevision).toBe(1);
    expect(await inventory.read.packagingRevisions({ itemId: "owned" })).toEqual(template.packaging);
  }
  expect(first.state).toBe(InventoryDurableOperationState.Applying);
  expect(first.receipt.worldRevision).toBe(1);
});

it("prepares one admitted scalar package bucket above the argument-count limit", async () => {
  const storage = createInMemoryInventoryDurableStorage();
  /** One legitimate item family exceeds the engine's function-argument limit without adding unrelated stock or history. */
  const packageCount = 200_000;
  const packageLevels: InventoryScalarPackageLevel[] = [];
  for (let index = packageCount - 1; index >= 0; index -= 1) {
    packageLevels.push({ unit: "package-" + String(index).padStart(6, "0"), primaryQuantity: "1" });
  }
  /** Keep each exact revision identity compact while publishing the complete large scalar declaration. */
  const factory = (declaration: InventoryScalarCatalogDeclaration) => {
    const item = defineScalarInventoryItem({
      itemId: declaration.itemId, revisionId: "scalar-large-v1", unit: declaration.primaryUnit,
    });
    return {
      item,
      packaging: declaration.packageLevels.map(
        /** Every independently identified package contains one exact primary unit. */
        (level) => defineScalarInventoryPackaging({
          revisionId: "large-" + level.unit, item, packageUnit: level.unit, contains: level.primaryQuantity,
        }),
      ).reverse(),
    };
  };
  const query = vi.spyOn(storage, "queryInventoryCatalogRecords");
  const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(
    new Error("Large scalar publication read the complete world."),
  );
  try {
    const result = await ensureInventoryScalarCatalogRevision({
      storage, itemId: "scalar-large", requestedUnit: "piece", allowCreate: true,
      seed: { primaryUnit: "piece", packageLevels },
      operationId: "scalar-large-publication", occurredAtEpochMs: time0, defineRevision: factory,
    });
    expect(result).toMatchObject({ itemRevisionId: "scalar-large-v1", published: true, replayed: false });
    const packages = result.catalog.packagingRevisionsForItemRevision(result.itemRevisionId);
    expect(packages).toHaveLength(packageCount);
    /** The authored numeric identities define the order independently of either catalogue reader. */
    const expectedPackageIds = Array.from({ length: packageCount },
      /** Ascending padded identities must survive the factory's reversed declaration order. */
      (_, index) => "large-package-" + String(index).padStart(6, "0"),
    );
    expect(packages.map(
      /** Observe every admitted package identity, including interior order. */
      (packaging) => packaging.revisionId,
    )).toEqual(expectedPackageIds);
    expect(result.catalog.packagingRevision("large-package-100000").fixedContents.primary.quantity)
      .toEqual(parseQuantity("1", "piece"));
    /** The public listing reacquires this whole valid family through bounded catalogue pages. */
    const listed = await createInventoryOnce({ storage }).read.packagingRevisions({
      /** Keep inspection and listing within the already-published large item family. */
      itemId: "scalar-large",
    });
    expect(listed).toHaveLength(packageCount);
    expect(listed.map(
      /** Observe the complete published listing order without expanding it into call arguments. */
      (packaging) => packaging.revisionId,
    )).toEqual(expectedPackageIds);
    expect(query).toHaveBeenCalled();
    for (const [input] of query.mock.calls) expect(input.limit).toBe(256);
    expect(storage.readSegmentedStockHead()).toMatchObject({ worldRevision: 1, recordSequence: 1 });
    expect((await storage.readOperation("scalar-large-publication"))?.state).toBe(InventoryDurableOperationState.Completed);
    expect(readWorld).not.toHaveBeenCalled();
  } finally {
    query.mockRestore();
    readWorld.mockRestore();
  }
}, 60_000);


it.each([false, true])("fences a scalar activation when a peer adds a valid primary-unit package alias (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const inventory = createInventoryOnce({ storage });
  const active = defineRevision({ itemId: "alias-race", primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] });
  const selected = defineRevision({ itemId: "alias-race", primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] });
  await inventory.catalog.extend({ operationId: "alias-race-base", occurredAtEpochMs: time0,
    extension: { itemRevisions: [active.item, selected.item], packagingRevisions: [...active.packaging, ...selected.packaging],
      activeItemRevisionIds: { "alias-race": active.item.revisionId } } });
  const readWorld = canonical ? undefined : vi.spyOn(backing, "readWorld").mockImplementation(() => {
    throw new Error("Scalar alias activation read the complete world.");
  });
  const publishAfterPeer = holdScalarCatalogPublication({ storage, backing, canonical, operationId: "alias-race-activation" });
  const command = { storage, itemId: "alias-race", requestedUnit: "box", allowCreate: false, activateRevision: true,
    seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] },
    operationId: "alias-race-activation", occurredAtEpochMs: time1 };
  /** The physical declaration remains equivalent, but exact immutable package membership changes. */
  const alias = defineScalarInventoryPackaging({ revisionId: "alias-race-piece", item: selected.item, packageUnit: "piece", contains: "1" });
  const pending = ensureInventoryScalarCatalogRevision(command);
  try {
    const peerHead = await publishAfterPeer(pending, async () => {
      await inventory.catalog.extend({ operationId: "alias-race-peer", occurredAtEpochMs: time0,
        extension: { packagingRevisions: [alias] } });
    });
    await expect(pending).rejects.toThrow("select the scalar declaration again");
    expect(backing.readSegmentedStockHead()).toEqual(peerHead);
    expect(await backing.readOperation(command.operationId)).toBeUndefined();
    expect((await inventory.catalog.activeItem(command.itemId)).revisionId).toBe(active.item.revisionId);
    const retried = await ensureInventoryScalarCatalogRevision(command);
    expect(retried).toMatchObject({ itemRevisionId: selected.item.revisionId, published: true, replayed: false });
    expect(retried.catalog.packagingRevisionsForItemRevision(selected.item.revisionId)).toContainEqual(alias);
    expect(readWorld?.mock.calls ?? []).toHaveLength(0);
  } finally {
    readWorld?.mockRestore();
  }
});

it("uses catalogue-only scalar selection while unrelated native receipts advance every capture", async () => {
  const storage = createInMemoryInventoryDurableStorage();
  const selected = defineRevision({ itemId: "scalar-stock-contention", primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] });
  const unrelated = defineScalarInventoryItem({ itemId: "scalar-stock-peer", revisionId: "scalar-stock-peer-v1", unit: "piece" });
  const inventory = createInventoryOnce({ storage });
  await inventory.catalog.extend({ operationId: "scalar-stock-base", occurredAtEpochMs: time0, extension: {
    itemRevisions: [selected.item, unrelated], packagingRevisions: selected.packaging,
    activeItemRevisionIds: { [selected.item.itemId]: selected.item.revisionId, [unrelated.itemId]: unrelated.revisionId },
  } });
  const before = storage.readSegmentedStockHead();
  const readRecords = storage.readInventoryCatalogRecords.bind(storage);
  /** Native peers change physical stock, while the selected immutable catalogue remains unchanged. */
  let publications = 0;
  /** The adapter protocol permits asynchronous reads around real concurrent publication. */
  const reader: InventoryCatalogKeyedReader = storage;
  const definitions = vi.spyOn(reader, "readInventoryCatalogRecords").mockImplementation(async (input) => {
    const rows = await readRecords(input);
    if (input.keys.some((key) => key.kind === InventoryCatalogRecordKind.ActiveItem && key.id === selected.item.itemId)) {
      publications += 1;
      await inventory.stock.receive({ operationId: "scalar-stock-peer-" + publications, occurredAtEpochMs: time1,
        to: { itemId: unrelated.itemId, placementNodeId: "elsewhere" }, amount: stockAmount("1", "piece") });
    }
    return rows;
  });
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Scalar selection materialized the world."));
  const commit = vi.spyOn(storage, "commitSegmentedStockEvent");
  try {
    const result = await ensureInventoryScalarCatalogRevision({ storage, itemId: selected.item.itemId, requestedUnit: "box",
      allowCreate: false, operationId: "scalar-stock-selection", occurredAtEpochMs: time2 });
    expect(result).toMatchObject({ itemRevisionId: selected.item.revisionId, published: false, replayed: false });
    expect(result.catalog.packagingRevisionsForItemRevision(selected.item.revisionId)).toEqual(selected.packaging);
    expect(publications).toBe(1);
    /** World-labelled public inspections still require their complete stock cut. */
    await expect(inventory.catalog.inspectItem({ itemId: selected.item.itemId })).rejects.toThrow("after 8 attempts");
    expect(publications).toBe(9);
    expect(commit.mock.calls.map(([input]) => input.operationId))
      .toEqual(Array.from({ length: publications }, (_, index) => "scalar-stock-peer-" + (index + 1)));
    expect(storage.readSegmentedStockHead()).toEqual({ ...before,
      worldRevision: before.worldRevision + publications, recordSequence: before.recordSequence + publications });
    expect(storage.readPositionSegment().positionsByItemRevision(unrelated.revisionId).map(({ measurements }) => measurements.primary.quantity))
      .toEqual([parseQuantity(String(publications), "piece")]);
    expect(await storage.readOperation("scalar-stock-selection")).toBeUndefined();
    expect(world).not.toHaveBeenCalled();
  } finally {
    definitions.mockRestore(); world.mockRestore(); commit.mockRestore();
  }
});

it.each(["stock", "catalog"] as const)("reuses the captured scalar family after retained replay despite unrelated %s writes", async (peerKind) => {
  const storage = createInMemoryInventoryDurableStorage();
  const first = defineRevision({ itemId: "scalar-replay-stock", primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] });
  const selected = defineRevision({ itemId: first.item.itemId, primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] });
  const unrelated = defineScalarInventoryItem({ itemId: "scalar-replay-peer", revisionId: "scalar-replay-peer-v1", unit: "piece" });
  const inventory = createInventoryOnce({ storage });
  await inventory.catalog.extend({ operationId: "scalar-replay-stock-base", occurredAtEpochMs: time0, extension: {
    itemRevisions: [first.item, selected.item, unrelated], packagingRevisions: [...first.packaging, ...selected.packaging],
    activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId, [unrelated.itemId]: unrelated.revisionId },
  } });
  const command = { storage, itemId: first.item.itemId, requestedUnit: "box", allowCreate: false, activateRevision: true,
    seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] },
    operationId: "scalar-replay-stock-activate", occurredAtEpochMs: time1 };
  const published = await ensureInventoryScalarCatalogRevision(command);
  await inventory.catalog.extend({ operationId: "scalar-replay-stock-restore", occurredAtEpochMs: time2,
    extension: { activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId } } });
  const before = storage.readSegmentedStockHead();
  const retained = await storage.readOperation(command.operationId);
  const readOperation = storage.readOperation.bind(storage);
  /** Publish exactly one real peer after the completed operation is read and before replay receives it. */
  let retainedReplay = false;
  let publications = 0;
  let peerHead: InventorySegmentedStockHead | undefined;
  const operations = vi.spyOn(storage, "readOperation").mockImplementation(async (operationId) => {
    const operation = await readOperation(operationId);
    if (operationId === command.operationId && operation?.state === InventoryDurableOperationState.Completed) {
      retainedReplay = true;
      if (publications === 0) {
        publications += 1;
        if (peerKind === "stock") {
          await inventory.stock.receive({ operationId: "scalar-replay-stock-peer", occurredAtEpochMs: time2,
            to: { itemId: unrelated.itemId, placementNodeId: "elsewhere" }, amount: stockAmount("1", "piece") });
        } else {
          const peerItem = defineScalarInventoryItem({
            itemId: unrelated.itemId, revisionId: unrelated.itemId + "-v2", unit: "piece",
          });
          await inventory.catalog.extend({
            operationId: "scalar-replay-catalog-peer", occurredAtEpochMs: time2,
            extension: { itemRevisions: [peerItem], activeItemRevisionIds: { [unrelated.itemId]: peerItem.revisionId } },
          });
        }
        peerHead = storage.readSegmentedStockHead();
      }
    }
    return operation;
  });
  const readRecords = storage.readInventoryCatalogRecords.bind(storage);
  /** Completed replay must keep its coherent family without another selected-family acquisition. */
  let replayFamilyReads = 0;
  const reader: InventoryCatalogKeyedReader = storage;
  const definitions = vi.spyOn(reader, "readInventoryCatalogRecords").mockImplementation(async (input) => {
    if (retainedReplay && input.keys.some((key) => key.kind === InventoryCatalogRecordKind.ActiveItem && key.id === first.item.itemId)) {
      replayFamilyReads += 1;
    }
    return readRecords(input);
  });
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Scalar replay materialized the world."));
  try {
    const replayed = await ensureInventoryScalarCatalogRevision(command);
    expect(replayed).toMatchObject({ itemRevisionId: published.itemRevisionId, published: false, replayed: true });
    expect(replayed.catalog.activeItem(first.item.itemId)).toEqual(first.item);
    expect(replayed.catalog.packagingRevisionsForItemRevision(selected.item.revisionId)).toEqual(selected.packaging);
    expect(retainedReplay).toBe(true);
    expect(publications).toBe(1);
    expect(replayFamilyReads).toBe(0);
    expect(peerHead).toMatchObject({ worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
    expect(storage.readSegmentedStockHead()).toEqual(peerHead);
    expect(await readOperation(command.operationId)).toEqual(retained);
    const peerPositions = storage.readPositionSegment().positionsByItemRevision(unrelated.revisionId);
    if (peerKind === "stock") {
      expect(peerPositions).toHaveLength(1);
      expect(peerPositions[0]?.measurements.primary.quantity.amountMinor).toBe(1);
    } else {
      expect(peerPositions).toEqual([]);
    }
    expect(world).not.toHaveBeenCalled();
  } finally {
    definitions.mockRestore(); operations.mockRestore(); world.mockRestore();
  }
});

it.each([false, true])("keeps a peer-completed scalar selection read-only before a later activation (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const first = defineRevision({ itemId: "scalar-peer-selection", primaryUnit: "piece",
    packageLevels: [{ unit: "box", primaryQuantity: "10" }] });
  const selected = defineRevision({ itemId: first.item.itemId, primaryUnit: "piece",
    packageLevels: [{ unit: "box", primaryQuantity: "20" }] });
  const inventory = createInventoryOnce({ storage });
  await inventory.catalog.extend({ operationId: "scalar-peer-base", occurredAtEpochMs: time0,
    extension: { itemRevisions: [first.item, selected.item],
      packagingRevisions: [...first.packaging, ...selected.packaging],
      activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId } } });
  const command = { storage, itemId: first.item.itemId, requestedUnit: "box",
    allowCreate: false, activateRevision: true,
    seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] },
    operationId: "scalar-peer-activation", occurredAtEpochMs: time1 };
  const publishAfterPeer = holdScalarCatalogPublication({ storage, backing, canonical, operationId: command.operationId });
  const pending = ensureInventoryScalarCatalogRevision(command);
  const peerHead = await publishAfterPeer(pending, async () => {
    await inventory.catalog.extend({ operationId: "scalar-peer-select", occurredAtEpochMs: time1,
      extension: { activeItemRevisionIds: { [first.item.itemId]: selected.item.revisionId } } });
  });
  const unchanged = await pending;
  expect(unchanged).toMatchObject({ published: false, replayed: false, itemRevisionId: selected.item.revisionId });
  expect(unchanged.catalog.activeItem(first.item.itemId)).toEqual(selected.item);
  expect(await backing.readOperation(command.operationId)).toBeUndefined();
  expect(backing.readSegmentedStockHead()).toEqual(peerHead);
  await inventory.catalog.extend({ operationId: "scalar-peer-restore", occurredAtEpochMs: time2,
    extension: { activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId } } });
  const restoredHead = backing.readSegmentedStockHead();
  const activated = await ensureInventoryScalarCatalogRevision(command);
  expect(activated).toMatchObject({ published: true, replayed: false, itemRevisionId: selected.item.revisionId });
  expect(activated.catalog.activeItem(first.item.itemId)).toEqual(selected.item);
  expect((await backing.readOperation(command.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
  expect(backing.readSegmentedStockHead().worldRevision).toBe(restoredHead.worldRevision + 1);
});


it.each([
  { canonical: false, callback: false }, { canonical: true, callback: false },
  { canonical: false, callback: true }, { canonical: true, callback: true },
])("records the accepted scalar publication kind after a peer creates the item (canonical=$canonical, callback=$callback)", async ({ canonical, callback }) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const inventory = createInventoryOnce({ storage });
  const peer = defineRevision({ itemId: "scalar-first-rebase", primaryUnit: "kg", packageLevels: [] });
  /** Observe generated audit text without making the selected kind part of authored retry identity. */
  const reason = vi.fn((kind: InventoryScalarCatalogPublicationKind) => "Accepted scalar path: " + kind);
  const command = {
    storage, itemId: peer.item.itemId, requestedUnit: "piece", allowCreate: true, activateRevision: true,
    seed: { primaryUnit: "piece", packageLevels: [] }, defineRevision,
    operationId: "scalar-first-rebase-command", occurredAtEpochMs: time1,
    ...(callback ? { reason } : {}),
  };
  const publishAfterPeer = holdScalarCatalogPublication({ storage, backing, canonical, operationId: command.operationId });
  const pending = ensureInventoryScalarCatalogRevision(command);
  await publishAfterPeer(pending, async () => {
    await inventory.catalog.extend({
      operationId: "scalar-first-rebase-peer", occurredAtEpochMs: time0,
      extension: { itemRevisions: [peer.item], activeItemRevisionIds: { [peer.item.itemId]: peer.item.revisionId } },
    });
  });
  const published = await pending;
  expect(published).toMatchObject({ itemRevisionId: "scalar-first-rebase:piece", published: true, replayed: false });
  expect(published.catalog.activeItem(peer.item.itemId).revisionId).toBe(published.itemRevisionId);
  const retained = await backing.readOperation(command.operationId);
  expect(retained?.event?.reason).toBe(callback
    ? "Accepted scalar path: append-and-activate"
    : "Append and activate an immutable scalar inventory definition revision.");
  expect(reason.mock.calls).toEqual(callback ? [
    [InventoryScalarCatalogPublicationKind.FirstRevision],
    [InventoryScalarCatalogPublicationKind.AppendAndActivate],
  ] : []);
  expect(backing.readSegmentedStockHead()).toMatchObject({ worldRevision: 2, recordSequence: 2 });
});


it.each([false, true])("retains append-only audit text when a peer publishes the candidate item before its packages (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const inventory = createInventoryOnce({ storage });
  const first = defineRevision({ itemId: "scalar-package-audit", primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] });
  const candidate = defineRevision({ itemId: first.item.itemId, primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] });
  await inventory.catalog.extend({
    operationId: "scalar-package-audit-base", occurredAtEpochMs: time0,
    extension: { itemRevisions: [first.item], packagingRevisions: first.packaging,
      activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId } },
  });
  /** Adding missing candidate packages remains append-only even when its immutable item row is already retained. */
  const reason = vi.fn((kind: InventoryScalarCatalogPublicationKind) => "Accepted package path: " + kind);
  const command = {
    storage, itemId: first.item.itemId, requestedUnit: "box", allowCreate: true, activateRevision: false,
    seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] }, defineRevision, reason,
    operationId: "scalar-package-audit-command", occurredAtEpochMs: time1,
  };
  const publishAfterPeer = holdScalarCatalogPublication({ storage, backing, canonical, operationId: command.operationId });
  const pending = ensureInventoryScalarCatalogRevision(command);
  await publishAfterPeer(pending, async () => {
    await inventory.catalog.extend({
      operationId: "scalar-package-audit-peer", occurredAtEpochMs: time1,
      extension: { itemRevisions: [candidate.item] },
    });
  });
  const published = await pending;
  expect(published).toMatchObject({ itemRevisionId: candidate.item.revisionId, published: true, replayed: false });
  expect(published.catalog.activeItem(first.item.itemId)).toEqual(first.item);
  expect(published.catalog.packagingRevisionsForItemRevision(candidate.item.revisionId)).toEqual(candidate.packaging);
  expect((await backing.readOperation(command.operationId))?.event?.reason).toBe("Accepted package path: append-only");
  expect(reason.mock.calls).toEqual([[InventoryScalarCatalogPublicationKind.AppendOnly]]);
  expect(backing.readSegmentedStockHead()).toMatchObject({ worldRevision: 3, recordSequence: 3 });
});

/** Repair must return the newly published active pointer even when both scalar families were retained before Begin. */
it.each([false, true])("repairs an interrupted activation of a retained scalar family (canonical=%s)", async (canonical) => {
  const operationId = "pending-retained-scalar-activation";
  let interrupted = false;
  const backing = createInMemoryInventoryDurableStorage({
    /** Retain the real activation plan without publishing its pointer change. */
    failpoint: (point) => {
      if (!interrupted && point.operationId === operationId &&
          point.stage === InventoryStorageWriteStage.Begin && point.timing === "after") {
        interrupted = true;
        throw new Error("Interrupted retained scalar activation.");
      }
    },
  });
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const first = defineRevision({ itemId: "pending-retained-scalar", primaryUnit: "piece",
    packageLevels: [{ unit: "box", primaryQuantity: "10" }] });
  const selected = defineRevision({ itemId: first.item.itemId, primaryUnit: "piece",
    packageLevels: [{ unit: "box", primaryQuantity: "20" }] });
  const inventory = createInventoryOnce({ storage });
  await inventory.catalog.extend({
    operationId: "pending-retained-scalar-base", occurredAtEpochMs: time0,
    extension: { itemRevisions: [first.item, selected.item], packagingRevisions: [...first.packaging, ...selected.packaging],
      activeItemRevisionIds: { [first.item.itemId]: first.item.revisionId } },
  });
  const command = {
    storage, operationId, occurredAtEpochMs: time1, itemId: first.item.itemId, requestedUnit: "box",
    allowCreate: false, activateRevision: true,
    seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] },
  };
  const before = backing.readSegmentedStockHead();
  await expect(ensureInventoryScalarCatalogRevision(command)).rejects.toThrow("Interrupted retained scalar activation.");
  const applying = await backing.readOperation(operationId);
  expect(applying?.state).toBe(InventoryDurableOperationState.Applying);
  expect(backing.readSegmentedStockHead()).toEqual(before);
  const repaired = await ensureInventoryScalarCatalogRevision(command);
  expect(repaired).toMatchObject({ itemRevisionId: selected.item.revisionId, published: false, replayed: true });
  expect(repaired.catalog.activeItem(first.item.itemId)).toEqual(selected.item);
  expect(repaired.catalog.packagingRevisionsForItemRevision(selected.item.revisionId)).toEqual(selected.packaging);
  expect(await backing.readOperation(operationId)).toMatchObject({
    state: InventoryDurableOperationState.Completed, receipt: applying?.receipt,
  });
  expect(backing.readSegmentedStockHead()).toMatchObject({
    worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1,
  });
});

/** A pending first publication still needs the newly retained family after its repair completes. */
it.each([false, true])("acquires a new scalar family after repairing its pending publication (canonical=%s)", async (canonical) => {
  const operationId = "pending-scalar-family";
  let interrupted = false;
  const backing = createInMemoryInventoryDurableStorage({
    /** Interrupt only after the real immutable plan is retained and before it becomes published truth. */
    failpoint: (point) => {
      if (!interrupted && point.operationId === operationId &&
          point.stage === InventoryStorageWriteStage.Begin && point.timing === "after") {
        interrupted = true;
        throw new Error("Interrupted new scalar family.");
      }
    },
  });
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const declaration = { itemId: "pending-scalar", primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] };
  const definitions = defineRevision(declaration);
  const command = {
    storage, operationId, occurredAtEpochMs: time0, itemId: declaration.itemId, requestedUnit: "box",
    allowCreate: true, seed: { primaryUnit: declaration.primaryUnit, packageLevels: declaration.packageLevels }, defineRevision,
  };
  const before = backing.readSegmentedStockHead();
  await expect(ensureInventoryScalarCatalogRevision(command)).rejects.toThrow("Interrupted new scalar family.");
  const applying = await backing.readOperation(operationId);
  expect(applying?.state).toBe(InventoryDurableOperationState.Applying);
  expect(backing.readSegmentedStockHead()).toEqual(before);
  const repaired = await ensureInventoryScalarCatalogRevision(command);
  expect(repaired).toMatchObject({ itemRevisionId: definitions.item.revisionId, published: false, replayed: true });
  expect(repaired.catalog.activeItem(declaration.itemId)).toEqual(definitions.item);
  expect(repaired.catalog.packagingRevisionsForItemRevision(definitions.item.revisionId)).toEqual(definitions.packaging);
  expect(await backing.readOperation(operationId)).toMatchObject({
    state: InventoryDurableOperationState.Completed, receipt: applying?.receipt,
  });
  expect(backing.readSegmentedStockHead()).toMatchObject({
    worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1,
  });
});

it.each([false, true])("replays an exact scalar activation after a peer adds a primary-unit alias (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const inventory = createInventoryOnce({ storage });
  const active = defineRevision({ itemId: "alias-replay", primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "10" }] });
  const selected = defineRevision({ itemId: active.item.itemId, primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] });
  await inventory.catalog.extend({ operationId: "alias-replay-base", occurredAtEpochMs: time0,
    extension: { itemRevisions: [active.item, selected.item], packagingRevisions: [...active.packaging, ...selected.packaging],
      activeItemRevisionIds: { [active.item.itemId]: active.item.revisionId } } });
  /** This immutable command selects an existing physical revision and retains its completed activation. */
  const command = { storage, itemId: active.item.itemId, requestedUnit: "box", allowCreate: false, activateRevision: true,
    seed: { primaryUnit: "piece", packageLevels: [{ unit: "box", primaryQuantity: "20" }] },
    operationId: "alias-replay-activation", occurredAtEpochMs: time1 };
  const published = await ensureInventoryScalarCatalogRevision(command);
  expect(published).toMatchObject({ itemRevisionId: selected.item.revisionId, published: true, replayed: false });
  const retained = await backing.readOperation(command.operationId);
  /** A public peer append adds a valid physical alias and restores the other active revision. */
  const alias = defineScalarInventoryPackaging({
    revisionId: "alias-replay-piece", item: selected.item, packageUnit: "piece", contains: "1",
  });
  await inventory.catalog.extend({ operationId: "alias-replay-peer", occurredAtEpochMs: time2,
    extension: { packagingRevisions: [alias], activeItemRevisionIds: { [active.item.itemId]: active.item.revisionId } } });
  const peerHead = backing.readSegmentedStockHead();
  const replayed = await ensureInventoryScalarCatalogRevision(command);
  expect(replayed).toMatchObject({ itemRevisionId: selected.item.revisionId, published: false, replayed: true });
  expect(replayed.catalog.activeItem(active.item.itemId)).toEqual(active.item);
  expect(replayed.catalog.packagingRevisionsForItemRevision(selected.item.revisionId)).toContainEqual(alias);
  expect(await backing.readOperation(command.operationId)).toEqual(retained);
  expect(backing.readSegmentedStockHead()).toEqual(peerHead);
});
