import { describe, expect, it, vi } from "vitest";
import { publishInventoryCatalogExtension } from "../src/index.js";
import { InventoryCatalogRecordKind, InventoryCatalogRevisionConflictError, InventoryDurableOperationState, InventoryStorageWriteStage, type CommitInventorySegmentedStockEventInput, type InventorySegmentedCompositionStorageCapability } from "../src/storage-api.js";
import {
  InventoryCompositionOutputAmountKind,
  InventoryCompositionOutputLotPolicy,
  InventoryEventKind,
  InventoryTraceabilityNodeKind,
  InventoryWhereaboutsAction,
  createInventoryOnce,
  defineInventoryComposition,
  defineInventoryCatalog,
  defineScalarInventoryItem,
  defineScalarInventoryPackaging,
  inventoryMeasurement,
  inventoryMeasurementVector,
  packageAmount,
  stockAmount,
  parseQuantity,
  type InventoryCatalog,
  type InventoryCompositionDefinitionRevision,
  type InventoryItemDefinitionRevision,
  type InventoryMetadata,
  type InventoryPackagingDefinitionRevision,
} from "../src/index.js";
import { createInMemoryInventoryDurableStorage } from "../src/storage-api.js";
import { canonicalForwardingStorage, clockAt, time0, time1, time2, time3 } from "./test-fixtures.js";

/** Machine-audited bounded operation-family trace identities. */
export const FORMAL_IMPLEMENTATION_TRACE_IDS = [
  "TRACE-COMPOSITION-OPEN-REVISION",
  "TRACE-STOCK-EXACT-TRANSFER",
] as const;

/** Exact retained pieces of the realistic calendar-pack catalogue fixture. */
interface OcpCatalogFixture {
  /** Complete immutable catalogue. */
  readonly catalog: InventoryCatalog;
  /** Old calendar-pack item revision. */
  readonly oldPackItem: InventoryItemDefinitionRevision;
  /** New calendar-pack item revision. */
  readonly newPackItem: InventoryItemDefinitionRevision;
  /** Exact old source package revision. */
  readonly oldPack: InventoryPackagingDefinitionRevision;
  /** Exact new source package revision. */
  readonly newPack: InventoryPackagingDefinitionRevision;
}

/** Build one scalar measurement-vector component amount. */
function tablets(value: string) {
  return inventoryMeasurementVector(
    inventoryMeasurement("tablets", parseQuantity(value, "tablet"))
  );
}

/** Build the two exact heterogeneous OCP generations from the formal model. */
function ocpCatalog(
  activeCompositionRevisionId = "brand-x-composition-v2"
): OcpCatalogFixture {
  const oldPackItem = defineScalarInventoryItem({
    itemId: "brand-x-pack",
    revisionId: "brand-x-pack-v1",
    unit: "pack",
    axisId: "packs",
  });
  const newPackItem = defineScalarInventoryItem({
    itemId: "brand-x-pack",
    revisionId: "brand-x-pack-v2",
    unit: "pack",
    axisId: "packs",
  });
  const activeA = defineScalarInventoryItem({
    itemId: "active-a",
    revisionId: "active-a-v1",
    unit: "tablet",
    axisId: "tablets",
  });
  const activeB = defineScalarInventoryItem({
    itemId: "active-b",
    revisionId: "active-b-v1",
    unit: "tablet",
    axisId: "tablets",
  });
  const placeboA = defineScalarInventoryItem({
    itemId: "placebo-a",
    revisionId: "placebo-a-v1",
    unit: "tablet",
    axisId: "tablets",
  });
  const placeboB = defineScalarInventoryItem({
    itemId: "placebo-b",
    revisionId: "placebo-b-v1",
    unit: "tablet",
    axisId: "tablets",
  });
  const oldPack = defineScalarInventoryPackaging({
    revisionId: "brand-x-calendar-pack-v1",
    item: oldPackItem,
    packageUnit: "calendar-pack",
    contains: "1",
  });
  const newPack = defineScalarInventoryPackaging({
    revisionId: "brand-x-calendar-pack-v2",
    item: newPackItem,
    packageUnit: "calendar-pack",
    contains: "1",
  });
  const v1: InventoryCompositionDefinitionRevision = {
    compositionId: "brand-x-composition",
    revisionId: "brand-x-composition-v1",
    sourcePackagingRevisionId: oldPack.revisionId,
    outputs: [
      {
        outputId: "active-a",
        itemRevisionId: activeA.revisionId,
        lotPolicy: InventoryCompositionOutputLotPolicy.InheritSource,
        amount: {
          kind: InventoryCompositionOutputAmountKind.Measured,
          measurements: tablets("21"),
        },
      },
      {
        outputId: "placebo-a",
        itemRevisionId: placeboA.revisionId,
        lotPolicy: InventoryCompositionOutputLotPolicy.InheritSource,
        amount: {
          kind: InventoryCompositionOutputAmountKind.Measured,
          measurements: tablets("7"),
        },
      },
    ],
  };
  const v2: InventoryCompositionDefinitionRevision = {
    compositionId: "brand-x-composition",
    revisionId: "brand-x-composition-v2",
    sourcePackagingRevisionId: newPack.revisionId,
    outputs: [
      {
        outputId: "active-a",
        itemRevisionId: activeA.revisionId,
        lotPolicy: InventoryCompositionOutputLotPolicy.InheritSource,
        amount: {
          kind: InventoryCompositionOutputAmountKind.Measured,
          measurements: tablets("20"),
        },
      },
      {
        outputId: "active-b",
        itemRevisionId: activeB.revisionId,
        lotPolicy: InventoryCompositionOutputLotPolicy.InheritSource,
        amount: {
          kind: InventoryCompositionOutputAmountKind.Measured,
          measurements: tablets("5"),
        },
      },
      {
        outputId: "placebo-b",
        itemRevisionId: placeboB.revisionId,
        lotPolicy: InventoryCompositionOutputLotPolicy.InheritSource,
        amount: {
          kind: InventoryCompositionOutputAmountKind.Measured,
          measurements: tablets("3"),
        },
      },
    ],
  };
  const catalog = defineInventoryCatalog({
    itemRevisions: [
      oldPackItem,
      newPackItem,
      activeA,
      activeB,
      placeboA,
      placeboB,
    ],
    activeItemRevisionIds: {
      "brand-x-pack": newPackItem.revisionId,
      "active-a": activeA.revisionId,
      "active-b": activeB.revisionId,
      "placebo-a": placeboA.revisionId,
      "placebo-b": placeboB.revisionId,
    },
    packagingRevisions: [oldPack, newPack],
    compositionRevisions: [v1, v2],
    activeCompositionRevisionIds: {
      "brand-x-composition": activeCompositionRevisionId,
    },
  });
  return { catalog, oldPackItem, newPackItem, oldPack, newPack };
}

/** Named lookup for one exact item revision/location/lot quantity fixture. */
interface ItemQuantityQuery {
  /** Inventory facade queried by the fixture. */
  readonly inventory: ReturnType<typeof createInventoryOnce>;
  /** Stable catalog item identity. */
  readonly itemId: string;
  /** Exact item revision identity. */
  readonly itemRevisionId: string;
  /** Exact stock location identity. */
  readonly placementNodeId: string;
  /** Exact lot identity. */
  readonly lotId: string;
}

/** Read one exact item revision/location/lot primary tablet amount. */
async function itemQuantity({
  inventory,
  itemId,
  itemRevisionId,
  placementNodeId,
  lotId,
}: ItemQuantityQuery): Promise<number> {
  const positions = await inventory.read.positions({
    itemId,
    itemRevisionIds: [itemRevisionId],
    placementNodeIds: [placementNodeId],
    lotIds: [lotId],
  });
  let total = 0;
  for (const position of positions) {
    total += position.measurements.primary.quantity.amountMinor;
  }
  return total;
}

describe("revision-frozen heterogeneous package composition", () => {
  it("transfers an old pack and opens its own 21+7 revision after v2 is active", async () => {
    const fixture = ocpCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({
      catalog: fixture.catalog,
      storage,
      clock: clockAt(time3),
    });
    expect(
      (await inventory.compositions.activeDefinition("brand-x-composition"))
        .revisionId
    ).toBe("brand-x-composition-v2");
    expect(
      (
        await inventory.compositions.forSourcePackagingRevision(
          fixture.oldPack.revisionId
        )
      ).revisionId
    ).toBe("brand-x-composition-v1");

    await inventory.stock.receive({
      operationId: "receive-old-ocp-pack",
      occurredAtEpochMs: time0,
      to: {
        itemId: fixture.oldPackItem.itemId,
        placementNodeId: "OLD-OCP-CARTON",
        lotId: "OLD-OCP-LOT",
      },
      amount: packageAmount(1, fixture.oldPack.revisionId),
      lot: { expiresAtEpochMs: 1830297600000 },
      placementNode: { category: "calendar-pack-carton" },
    });
    await inventory.stock.receive({
      operationId: "receive-new-ocp-pack",
      occurredAtEpochMs: time0,
      to: {
        itemId: fixture.newPackItem.itemId,
        placementNodeId: "store",
        lotId: "NEW-OCP-LOT",
      },
      amount: packageAmount(1, fixture.newPack.revisionId),
      lot: { expiresAtEpochMs: 1861920000000 },
    });
    await inventory.stock.transfer({
      operationId: "transfer-old-ocp-pack",
      occurredAtEpochMs: time1,
      from: {
        itemId: fixture.oldPackItem.itemId,
        placementNodeId: "OLD-OCP-CARTON",
        lotId: "OLD-OCP-LOT",
        packagingRevisionId: fixture.oldPack.revisionId,
      },
      toPlacementNodeId: "room",
      amount: packageAmount(1, fixture.oldPack.revisionId),
    });

    const command = {
      operationId: "open-old-ocp-pack",
      occurredAtEpochMs: time2,
      from: {
        itemId: fixture.oldPackItem.itemId,
        placementNodeId: "room",
        lotId: "OLD-OCP-LOT",
        packagingRevisionId: fixture.oldPack.revisionId,
      },
      packageCount: 1,
      reason: "The calendar pack was opened for loose dispensing.",
    };
    const opened = await inventory.compositions.open(command);
    const replayed = await inventory.compositions.open(command);
    expect(opened.event.kind).toBe(InventoryEventKind.Transformation);
    expect(opened.event.metadata?.inventoryOnceComposition).toMatchObject({
      compositionId: "brand-x-composition",
      revisionId: "brand-x-composition-v1",
      sourcePackagingRevisionId: fixture.oldPack.revisionId,
      sourcePackageCount: 1,
    });
    expect(opened.event.traceabilityChanges).toHaveLength(2);
    expect(
      opened.event.traceabilityChanges.every(
        /** Direct placement is topology; source genealogy follows the exact source lot. */
        (change) => change.from.kind === InventoryTraceabilityNodeKind.Lot
      )
    ).toBe(true);
    expect(replayed.replayed).toBe(true);

    expect(
      await itemQuantity({
        inventory: inventory,
        itemId: "active-a",
        itemRevisionId: "active-a-v1",
        placementNodeId: "room",
        lotId: "OLD-OCP-LOT",
      })
    ).toBe(21);
    expect(
      await itemQuantity({
        inventory: inventory,
        itemId: "placebo-a",
        itemRevisionId: "placebo-a-v1",
        placementNodeId: "room",
        lotId: "OLD-OCP-LOT",
      })
    ).toBe(7);
    expect(
      await itemQuantity({
        inventory: inventory,
        itemId: "active-b",
        itemRevisionId: "active-b-v1",
        placementNodeId: "room",
        lotId: "OLD-OCP-LOT",
      })
    ).toBe(0);
    expect(
      (await inventory.read.lot("active-a", "OLD-OCP-LOT"))?.definition
        .expiresAtEpochMs
    ).toBe(1830297600000);
    const newPackRows = await inventory.read.positions({
      itemId: fixture.newPackItem.itemId,
      itemRevisionIds: [fixture.newPackItem.revisionId],
      placementNodeIds: ["store"],
      packagingRevisionIds: [fixture.newPack.revisionId],
    });
    expect(newPackRows[0]?.measurements.primary.quantity.amountMinor).toBe(1);

    await expect(
      inventory.compositions.open({
        ...command,
        packageCount: 2,
      })
    ).rejects.toThrow("changed intent");
  });

  it("scales the new 20+5+3 vector exactly for several whole packs", async () => {
    const fixture = ocpCatalog();
    const inventory = createInventoryOnce({
      catalog: fixture.catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await inventory.stock.receive({
      operationId: "receive-two-new-ocp-packs",
      occurredAtEpochMs: time0,
      to: {
        itemId: fixture.newPackItem.itemId,
        placementNodeId: "store",
        lotId: "NEW-TWO",
      },
      amount: packageAmount(2, fixture.newPack.revisionId),
    });
    await inventory.compositions.open({
      operationId: "open-two-new-ocp-packs",
      occurredAtEpochMs: time1,
      from: {
        itemId: fixture.newPackItem.itemId,
        placementNodeId: "store",
        lotId: "NEW-TWO",
        packagingRevisionId: fixture.newPack.revisionId,
      },
      packageCount: 2,
    });
    expect(
      await itemQuantity({
        inventory: inventory,
        itemId: "active-a",
        itemRevisionId: "active-a-v1",
        placementNodeId: "store",
        lotId: "NEW-TWO",
      })
    ).toBe(40);
    expect(
      await itemQuantity({
        inventory: inventory,
        itemId: "active-b",
        itemRevisionId: "active-b-v1",
        placementNodeId: "store",
        lotId: "NEW-TWO",
      })
    ).toBe(10);
    expect(
      await itemQuantity({
        inventory: inventory,
        itemId: "placebo-b",
        itemRevisionId: "placebo-b-v1",
        placementNodeId: "store",
        lotId: "NEW-TWO",
      })
    ).toBe(6);
  });

  it("rejects multiple compositions for one source package and recursive package graphs", () => {
    const fixture = ocpCatalog();
    expect(() =>
      defineInventoryComposition({
        definition: fixture.catalog.compositionRevision(
          "brand-x-composition-v1"
        ),
        itemRevisions: [...fixture.catalog.itemRevisions, fixture.oldPackItem],
        packagingRevisions: fixture.catalog.packagingRevisions,
      })
    ).toThrow("Duplicate inventory item revision");
    expect(() =>
      defineInventoryComposition({
        definition: fixture.catalog.compositionRevision(
          "brand-x-composition-v1"
        ),
        itemRevisions: fixture.catalog.itemRevisions,
        packagingRevisions: [
          ...fixture.catalog.packagingRevisions,
          fixture.oldPack,
        ],
      })
    ).toThrow("Duplicate inventory packaging revision");
    const disguisedUnpack: InventoryCompositionDefinitionRevision = {
      compositionId: "disguised-unpack",
      revisionId: "disguised-unpack-v1",
      sourcePackagingRevisionId: fixture.oldPack.revisionId,
      outputs: [
        {
          outputId: "same-item",
          itemRevisionId: fixture.oldPackItem.revisionId,
          lotPolicy: InventoryCompositionOutputLotPolicy.None,
          amount: {
            kind: InventoryCompositionOutputAmountKind.Measured,
            measurements: inventoryMeasurementVector(
              inventoryMeasurement("packs", parseQuantity("1", "pack"))
            ),
          },
        },
      ],
    };
    expect(() =>
      defineInventoryCatalog({
        itemRevisions: fixture.catalog.itemRevisions,
        activeItemRevisionIds: fixture.catalog.activeItemRevisionIds,
        packagingRevisions: fixture.catalog.packagingRevisions,
        compositionRevisions: [disguisedUnpack],
        activeCompositionRevisionIds: {
          [disguisedUnpack.compositionId]: disguisedUnpack.revisionId,
        },
      })
    ).toThrow("use homogeneous pack/unpack");
    const duplicate: InventoryCompositionDefinitionRevision = {
      compositionId: "duplicate-old-composition",
      revisionId: "duplicate-old-composition-v1",
      sourcePackagingRevisionId: fixture.oldPack.revisionId,
      outputs: [
        {
          outputId: "duplicate-active",
          itemRevisionId: "active-a-v1",
          lotPolicy: InventoryCompositionOutputLotPolicy.None,
          amount: {
            kind: InventoryCompositionOutputAmountKind.Measured,
            measurements: tablets("1"),
          },
        },
      ],
    };
    expect(() =>
      defineInventoryCatalog({
        itemRevisions: fixture.catalog.itemRevisions,
        activeItemRevisionIds: fixture.catalog.activeItemRevisionIds,
        packagingRevisions: fixture.catalog.packagingRevisions,
        compositionRevisions: [
          ...fixture.catalog.compositionRevisions,
          duplicate,
        ],
        activeCompositionRevisionIds: {
          ...fixture.catalog.activeCompositionRevisionIds,
          "duplicate-old-composition": duplicate.revisionId,
        },
      })
    ).toThrow("more than one heterogeneous composition");

    const kitA = defineScalarInventoryItem({
      itemId: "kit-a",
      revisionId: "kit-a-v1",
      unit: "pack",
      axisId: "packs",
    });
    const kitB = defineScalarInventoryItem({
      itemId: "kit-b",
      revisionId: "kit-b-v1",
      unit: "pack",
      axisId: "packs",
    });
    const packageA = defineScalarInventoryPackaging({
      revisionId: "kit-a-package-v1",
      item: kitA,
      packageUnit: "pack",
      contains: "1",
    });
    const packageB = defineScalarInventoryPackaging({
      revisionId: "kit-b-package-v1",
      item: kitB,
      packageUnit: "pack",
      contains: "1",
    });
    const compositionA: InventoryCompositionDefinitionRevision = {
      compositionId: "kit-a-composition",
      revisionId: "kit-a-composition-v1",
      sourcePackagingRevisionId: packageA.revisionId,
      outputs: [
        {
          outputId: "kit-b",
          itemRevisionId: kitB.revisionId,
          lotPolicy: InventoryCompositionOutputLotPolicy.None,
          amount: {
            kind: InventoryCompositionOutputAmountKind.Package,
            packagingRevisionId: packageB.revisionId,
            packageCount: 1,
          },
        },
      ],
    };
    const compositionB: InventoryCompositionDefinitionRevision = {
      compositionId: "kit-b-composition",
      revisionId: "kit-b-composition-v1",
      sourcePackagingRevisionId: packageB.revisionId,
      outputs: [
        {
          outputId: "kit-a",
          itemRevisionId: kitA.revisionId,
          lotPolicy: InventoryCompositionOutputLotPolicy.None,
          amount: {
            kind: InventoryCompositionOutputAmountKind.Package,
            packagingRevisionId: packageA.revisionId,
            packageCount: 1,
          },
        },
      ],
    };
    expect(() =>
      defineInventoryCatalog({
        itemRevisions: [kitA, kitB],
        activeItemRevisionIds: {
          [kitA.itemId]: kitA.revisionId,
          [kitB.itemId]: kitB.revisionId,
        },
        packagingRevisions: [packageA, packageB],
        compositionRevisions: [compositionA, compositionB],
        activeCompositionRevisionIds: {
          [compositionA.compositionId]: compositionA.revisionId,
          [compositionB.compositionId]: compositionB.revisionId,
        },
      })
    ).toThrow("composition graph contains a cycle");
  });

  it("clones composition output arrays so caller mutation cannot reinterpret retained stock", () => {
    const fixture = ocpCatalog();
    const retained = fixture.catalog.compositionRevision(
      "brand-x-composition-v1"
    );
    const callerOutputs = [...retained.outputs];
    const copied: InventoryCompositionDefinitionRevision = {
      compositionId: "copied-composition",
      revisionId: "copied-composition-v1",
      sourcePackagingRevisionId: fixture.oldPack.revisionId,
      outputs: callerOutputs,
    };
    const catalog = defineInventoryCatalog({
      itemRevisions: fixture.catalog.itemRevisions,
      activeItemRevisionIds: fixture.catalog.activeItemRevisionIds,
      packagingRevisions: fixture.catalog.packagingRevisions,
      compositionRevisions: [copied],
      activeCompositionRevisionIds: {
        [copied.compositionId]: copied.revisionId,
      },
    });
    const originalOutput = callerOutputs[0];
    if (originalOutput === undefined) {
      throw new Error("Composition output fixture disappeared.");
    }
    // Mutate the exact object handed to the catalogue before replacing the array slot.
    Reflect.set(originalOutput, "outputId", "mutated-in-place");
    callerOutputs[0] = {
      outputId: "mutated",
      itemRevisionId: "active-a-v1",
      lotPolicy: InventoryCompositionOutputLotPolicy.None,
      amount: {
        kind: InventoryCompositionOutputAmountKind.Measured,
        measurements: tablets("999"),
      },
    };
    expect(
      catalog.compositionRevision(copied.revisionId).outputs.map(
        /** Read retained output ids after caller-owned array mutation. */
        (output) => output.outputId
      )
    ).toEqual(["active-a", "placebo-a"]);
  });

  it("keeps every output at the source location and rejects undeclared placement fields", async () => {
    const fixture = ocpCatalog();
    const inventory = createInventoryOnce({
      catalog: fixture.catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await inventory.stock.receive({
      operationId: "receive-placement-guard-pack",
      occurredAtEpochMs: time0,
      to: {
        itemId: fixture.oldPackItem.itemId,
        placementNodeId: "store",
        lotId: "PLACEMENT-GUARD-LOT",
        statusId: "usable",
        ownerId: "clinic-owner",
        custodianId: "clinic-custodian",
        dispositionAuthorityId: "clinic-authority",
      },
      amount: packageAmount(1, fixture.oldPack.revisionId),
    });
    const hiddenRelocation = {
      metadata: { attemptedRelocation: true },
      placementNodeId: "room",
    };
    await expect(
      inventory.compositions.open({
        operationId: "reject-hidden-composition-transfer",
        occurredAtEpochMs: time1,
        from: {
          itemId: fixture.oldPackItem.itemId,
          placementNodeId: "store",
          lotId: "PLACEMENT-GUARD-LOT",
          packagingRevisionId: fixture.oldPack.revisionId,
          statusId: "usable",
          ownerId: "clinic-owner",
          custodianId: "clinic-custodian",
          dispositionAuthorityId: "clinic-authority",
        },
        packageCount: 1,
        outputPlacements: { "active-a": hiddenRelocation },
      })
    ).rejects.toThrow("unsupported field 'placementNodeId'");

    // Put active-a on the prototype so compositions.open proves it reads only own placement properties.
    const inheritedPlacements = Object.create({
      "active-a": hiddenRelocation,
    }) as Record<string, { readonly metadata?: InventoryMetadata }>;
    await inventory.compositions.open({
      operationId: "open-placement-guard-pack",
      occurredAtEpochMs: time2,
      from: {
        itemId: fixture.oldPackItem.itemId,
        placementNodeId: "store",
        lotId: "PLACEMENT-GUARD-LOT",
        packagingRevisionId: fixture.oldPack.revisionId,
        statusId: "usable",
        ownerId: "clinic-owner",
        custodianId: "clinic-custodian",
        dispositionAuthorityId: "clinic-authority",
      },
      packageCount: 1,
      outputPlacements: inheritedPlacements,
    });
    const outputs = await inventory.read.positions({
      itemId: "active-a",
      placementNodeIds: ["store"],
      lotIds: ["PLACEMENT-GUARD-LOT"],
    });
    expect(outputs[0]?.key).toMatchObject({
      placementNodeId: "store",
      statusId: "usable",
      ownerId: "clinic-owner",
      custodianId: "clinic-custodian",
      dispositionAuthorityId: "clinic-authority",
    });
    expect(
      await inventory.read.positions({
        itemId: "active-a",
        placementNodeIds: ["room"],
      })
    ).toEqual([]);
  });

  it("requires an explicit genealogy choice when an output has several physical identities", async () => {
    const fixture = ocpCatalog();
    const inventory = createInventoryOnce({
      catalog: fixture.catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await inventory.stock.receive({
      operationId: "receive-ambiguous-output-pack",
      occurredAtEpochMs: time0,
      to: {
        itemId: fixture.newPackItem.itemId,
        placementNodeId: "store",
        lotId: "AMBIGUOUS-SOURCE-LOT",
      },
      amount: packageAmount(1, fixture.newPack.revisionId),
      lot: { expiresAtEpochMs: 1861920000000 },
    });
    await expect(
      inventory.compositions.open({
        operationId: "open-ambiguous-output-pack",
        occurredAtEpochMs: time1,
        from: {
          itemId: fixture.newPackItem.itemId,
          placementNodeId: "store",
          lotId: "AMBIGUOUS-SOURCE-LOT",
          packagingRevisionId: fixture.newPack.revisionId,
        },
        packageCount: 1,
        outputPlacements: {
          "active-a": {
            serialId: "AMBIGUOUS-SERIAL",
          },
        },
      })
    ).rejects.toThrow(/both serial and lot identities/i);
  });

  it("prefers source serial identity when a package also has a lot", async () => {
    const fixture = ocpCatalog();
    const inventory = createInventoryOnce({
      catalog: fixture.catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await inventory.stock.receive({
      operationId: "receive-serial-lot-source-pack",
      occurredAtEpochMs: time0,
      to: {
        itemId: fixture.newPackItem.itemId,
        placementNodeId: "SERIAL-LOT-SOURCE-CONTAINER",
        lotId: "SERIAL-LOT-SOURCE-LOT",
        serialId: "SERIAL-LOT-SOURCE-SERIAL",
      },
      amount: packageAmount(1, fixture.newPack.revisionId),
      lot: { expiresAtEpochMs: 1861920000000 },
      placementNode: { category: "calendar-pack" },
    });

    const opened = await inventory.compositions.open({
      operationId: "open-serial-lot-source-pack",
      occurredAtEpochMs: time1,
      from: {
        itemId: fixture.newPackItem.itemId,
        placementNodeId: "SERIAL-LOT-SOURCE-CONTAINER",
        lotId: "SERIAL-LOT-SOURCE-LOT",
        serialId: "SERIAL-LOT-SOURCE-SERIAL",
        packagingRevisionId: fixture.newPack.revisionId,
      },
      packageCount: 1,
    });
    const sources = opened.event.traceabilityChanges.map(
      /** Inspect the genealogy source identity, not just successful opening. */
      (change) => change.from
    );
    expect(sources).toContainEqual({
      kind: InventoryTraceabilityNodeKind.Serial,
      id: "SERIAL-LOT-SOURCE-SERIAL",
    });
    expect(sources.some(
      /** Source lot must not compete with the preferred serialized identity. */
      (source) => source.kind === InventoryTraceabilityNodeKind.Lot
    )).toBe(false);
  });

  it("keeps opening detached stock as reclassification instead of a second detach", async () => {
    const fixture = ocpCatalog();
    const inventory = createInventoryOnce({
      catalog: fixture.catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await inventory.stock.receive({
      operationId: "receive-detached-composition-source",
      occurredAtEpochMs: time0,
      to: {
        itemId: fixture.oldPackItem.itemId,
        placementNodeId: "DETACHED-COMPOSITION-SOURCE",
        lotId: "DETACHED-COMPOSITION-LOT",
      },
      amount: packageAmount(1, fixture.oldPack.revisionId),
      lot: { expiresAtEpochMs: 1830297600000 },
    });
    await inventory.stock.detach({
      operationId: "detach-composition-source",
      occurredAtEpochMs: time1,
      from: {
        itemId: fixture.oldPackItem.itemId,
        placementNodeId: "DETACHED-COMPOSITION-SOURCE",
        lotId: "DETACHED-COMPOSITION-LOT",
        packagingRevisionId: fixture.oldPack.revisionId,
      },
      amount: packageAmount(1, fixture.oldPack.revisionId),
    });
    const lifecycle = (await inventory.read.whereabouts())[0];
    const source = lifecycle?.currentPositions[0];
    if (lifecycle === undefined || source === undefined) {
      throw new Error("Expected detached composition source.");
    }

    await inventory.compositions.open({
      operationId: "open-detached-composition-source",
      occurredAtEpochMs: time2,
      from: {
        ...source.key,
        packagingRevisionId: fixture.oldPack.revisionId,
      },
      packageCount: 1,
    });

    const history = (
      await inventory.read.whereaboutsHistory({
        whereaboutsIds: [lifecycle.whereaboutsId],
      })
    )[0];
    if (history === undefined) {
      throw new Error("Expected detached composition lifecycle history.");
    }
    const actions = history.history.flatMap((entry) => entry.actions);
    expect(
      actions.filter((action) => action === InventoryWhereaboutsAction.Detached)
    ).toHaveLength(1);
    expect(
      history.history.find(
        (entry) => entry.event.operationId === "open-detached-composition-source"
      )?.actions
    ).toEqual([InventoryWhereaboutsAction.Reclassified]);
  });

  it("enforces strict, optional, and explicit lot policies without guessing", async () => {
    const fixture = ocpCatalog();
    const strictInventory = createInventoryOnce({
      catalog: fixture.catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await strictInventory.stock.receive({
      operationId: "receive-strict-no-lot-pack",
      occurredAtEpochMs: time0,
      to: {
        itemId: fixture.oldPackItem.itemId,
        placementNodeId: "store",
      },
      amount: packageAmount(1, fixture.oldPack.revisionId),
    });
    await expect(
      strictInventory.compositions.open({
        operationId: "reject-strict-no-lot-open",
        occurredAtEpochMs: time1,
        from: {
          itemId: fixture.oldPackItem.itemId,
          placementNodeId: "store",
          packagingRevisionId: fixture.oldPack.revisionId,
        },
        packageCount: 1,
      })
    ).rejects.toThrow("requires the source package to have a lotId");

    const optionalCompositions = fixture.catalog.compositionRevisions.map(
      /** Copy the fixture with an explicit optional source-lot preservation policy. */
      (definition) => ({
        ...definition,
        outputs: definition.outputs.map(
          /** Preserve source lot when present while allowing current aggregate packs without one. */
          (output) => ({
            ...output,
            lotPolicy:
              InventoryCompositionOutputLotPolicy.InheritSourceWhenPresent,
          })
        ),
      })
    );
    const optionalCatalog = defineInventoryCatalog({
      itemRevisions: fixture.catalog.itemRevisions,
      activeItemRevisionIds: fixture.catalog.activeItemRevisionIds,
      packagingRevisions: fixture.catalog.packagingRevisions,
      compositionRevisions: optionalCompositions,
      activeCompositionRevisionIds:
        fixture.catalog.activeCompositionRevisionIds,
    });
    const optionalInventory = createInventoryOnce({
      catalog: optionalCatalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await optionalInventory.stock.receive({
      operationId: "receive-optional-no-lot-pack",
      occurredAtEpochMs: time0,
      to: {
        itemId: fixture.oldPackItem.itemId,
        placementNodeId: "store",
      },
      amount: packageAmount(1, fixture.oldPack.revisionId),
    });
    await optionalInventory.compositions.open({
      operationId: "open-optional-no-lot-pack",
      occurredAtEpochMs: time1,
      from: {
        itemId: fixture.oldPackItem.itemId,
        placementNodeId: "store",
        packagingRevisionId: fixture.oldPack.revisionId,
      },
      packageCount: 1,
    });
    const unqualifiedOutputs = await optionalInventory.read.positions({
      itemId: "active-a",
      placementNodeIds: ["store"],
    });
    expect(unqualifiedOutputs[0]?.key.lotId).toBeUndefined();
    expect(
      unqualifiedOutputs[0]?.measurements.primary.quantity.amountMinor
    ).toBe(21);

    const strictV1 = fixture.catalog.compositionRevision(
      "brand-x-composition-v1"
    );
    const explicitV1 = {
      ...strictV1,
      revisionId: "brand-x-composition-explicit-v1",
      outputs: strictV1.outputs.map(
        /** Require a separately named output lot for each produced item. */
        (output) => ({
          ...output,
          lotPolicy: InventoryCompositionOutputLotPolicy.Explicit,
        })
      ),
    };
    const explicitCatalog = defineInventoryCatalog({
      itemRevisions: fixture.catalog.itemRevisions,
      activeItemRevisionIds: fixture.catalog.activeItemRevisionIds,
      packagingRevisions: fixture.catalog.packagingRevisions,
      compositionRevisions: [explicitV1],
      activeCompositionRevisionIds: {
        [explicitV1.compositionId]: explicitV1.revisionId,
      },
    });
    const explicitInventory = createInventoryOnce({
      catalog: explicitCatalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await explicitInventory.stock.receive({
      operationId: "receive-explicit-lot-pack",
      occurredAtEpochMs: time0,
      to: {
        itemId: fixture.oldPackItem.itemId,
        placementNodeId: "store",
      },
      amount: packageAmount(1, fixture.oldPack.revisionId),
    });
    const explicitOpen = {
      operationId: "open-explicit-lot-pack",
      occurredAtEpochMs: time1,
      from: {
        itemId: fixture.oldPackItem.itemId,
        placementNodeId: "store",
        packagingRevisionId: fixture.oldPack.revisionId,
      },
      packageCount: 1,
    };
    await expect(
      explicitInventory.compositions.open(explicitOpen)
    ).rejects.toThrow("requires an explicit lotId");
    await explicitInventory.compositions.open({
      ...explicitOpen,
      outputPlacements: {
        "active-a": {
          lotId: "ACTIVE-OUTPUT-LOT",
          lot: { expiresAtEpochMs: 1830297600000 },
        },
        "placebo-a": { lotId: "PLACEBO-OUTPUT-LOT" },
      },
    });
    expect(
      await itemQuantity({
        inventory: explicitInventory,
        itemId: "active-a",
        itemRevisionId: "active-a-v1",
        placementNodeId: "store",
        lotId: "ACTIVE-OUTPUT-LOT",
      })
    ).toBe(21);
    expect(
      await itemQuantity({
        inventory: explicitInventory,
        itemId: "placebo-a",
        itemRevisionId: "placebo-a-v1",
        placementNodeId: "store",
        lotId: "PLACEBO-OUTPUT-LOT",
      })
    ).toBe(7);
  });
});


describe("composition amount discriminator admission", () => {
  it("rejects unknown amount kinds before catalog normalization can reinterpret them as packages", () => {
    const fixture = ocpCatalog();
    const outputItem = fixture.catalog.itemRevision("active-a-v1");
    const outputPackaging = defineScalarInventoryPackaging({ revisionId: "boundary-output-package", item: outputItem, packageUnit: "blister", contains: "1" });
    const amount: InventoryCompositionDefinitionRevision["outputs"][number]["amount"] = { kind: InventoryCompositionOutputAmountKind.Package, packagingRevisionId: outputPackaging.revisionId, packageCount: 1 };
    const definition: InventoryCompositionDefinitionRevision = {
      compositionId: "boundary-composition", revisionId: "boundary-composition-v1", sourcePackagingRevisionId: fixture.oldPack.revisionId,
      outputs: [{ outputId: "boundary-output", itemRevisionId: outputItem.revisionId, lotPolicy: InventoryCompositionOutputLotPolicy.InheritSource, amount }],
    };
    /** Recompile the shared definition so each mutated amount kind is re-validated. */
    const create = () => defineInventoryComposition({ definition, itemRevisions: fixture.catalog.itemRevisions, packagingRevisions: [...fixture.catalog.packagingRevisions, outputPackaging] });
    expect(create().outputs[0]?.amount.kind).toBe(InventoryCompositionOutputAmountKind.Package);
    for (const kind of ["future-composition-kind", "", undefined, null, 0]) {
      Reflect.set(amount, "kind", kind);
      expect(create).toThrow("Inventory composition output amount kind is invalid");
    }
  });
});

describe("indexed composition preview and opening", () => {
  /** Keep the output location fixed while proving that an authored node assertion belongs to retry intent. */
  it.each([false, true])("freezes explicit output placement assertion presence (present=%s)", async (assertNode) => {
    const fixture = ocpCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog: fixture.catalog, storage, clock: clockAt(time3) });
    /** Both retries open the same exact package, independently of the output node assertion. */
    const from = {
      /** Select the package item whose composition supplies the output vector. */
      itemId: fixture.oldPackItem.itemId,
      /** Opening retains this source location for the output in both variants. */
      placementNodeId: "store",
      /** Isolate the funded source lot from any other package stock. */
      lotId: "SOURCE",
      /** The exact package revision fixes which physical package is opened. */
      packagingRevisionId: fixture.oldPack.revisionId,
    };
    await inventory.stock.receive({ operationId: "node-assertion-seed", occurredAtEpochMs: time0,
      to: from, amount: packageAmount(1, fixture.oldPack.revisionId), lot: { expiresAtEpochMs: time3 } });
    /** Toggle assertion presence without changing the package, amount, physical time or output location. */
    const command = {
      /** The original opening and changed retry share one durable identity. */
      operationId: "open-node-assertion",
      /** Keep the physical opening time identical between attempts. */
      occurredAtEpochMs: time1,
      /** Reuse the complete source package selection above. */
      from,
      /** Open one package under either authored assertion choice. */
      packageCount: 1,
      /** An empty node assertion is intent even when the default output location is unchanged. */
      outputPlacements: {
        /** The active output stays at the source store in both variants. */
        "active-a": assertNode ? {
          /** Assert the output node explicitly without adding location metadata. */
          placementNode: {},
        } : {},
      },
    };
    const first = await inventory.compositions.open(command);
    const head = storage.readSegmentedStockHead();
    expect(await inventory.compositions.open(command)).toEqual({ ...first, replayed: true });
    await expect(inventory.compositions.open({ ...command,
      outputPlacements: { "active-a": assertNode ? {} : { placementNode: {} } } })).rejects.toThrow("changed intent");
    expect(storage.readSegmentedStockHead()).toEqual(head);
  });
  it.each([false, true])("freezes whether an explicit output lot was asserted (lot present=%s)", async (assertLot) => {
    const fixture = ocpCatalog();
    const composition = fixture.catalog.compositionRevision("brand-x-composition-v1");
    const catalog = defineInventoryCatalog({
      itemRevisions: fixture.catalog.itemRevisions,
      activeItemRevisionIds: fixture.catalog.activeItemRevisionIds,
      packagingRevisions: fixture.catalog.packagingRevisions,
      compositionRevisions: [{ ...composition, outputs: composition.outputs.map(
        /** Explicit output identities allow lot assertion to differ from a bare lot reference. */
        (output) => ({ ...output, lotPolicy: InventoryCompositionOutputLotPolicy.Explicit })) }],
      activeCompositionRevisionIds: { [composition.compositionId]: composition.revisionId },
    });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage, clock: clockAt(time3) });
    const from = { itemId: fixture.oldPackItem.itemId, placementNodeId: "store", packagingRevisionId: fixture.oldPack.revisionId };
    await inventory.stock.receive({ operationId: "receive-explicit", occurredAtEpochMs: time0,
      to: from, amount: packageAmount(1, fixture.oldPack.revisionId) });
    const command = {
      /** One durable identity must freeze the lot assertion as part of its caller intent. */
      operationId: "open-explicit",
      /** Physical opening time retained on exact replay. */
      occurredAtEpochMs: time1,
      /** The retained source package fixes the composition outputs. */
      from,
      /** Produce one complete output vector. */
      packageCount: 1,
      /** A bare reference and an empty master assertion have different event meaning. */
      outputPlacements: {
        "active-a": { lotId: "ACTIVE", ...(assertLot ? { lot: {} } : {}) },
        "placebo-a": { lotId: "PLACEBO" },
      },
    };
    const opened = await inventory.compositions.open(command);
    expect(opened.event.lotDefinitions?.some((lot) => lot.itemId === "active-a") ?? false).toBe(assertLot);
    /** Both the exact retry and changed-intent rejection must preserve this already-published head. */
    const before = storage.readSegmentedStockHead();
    expect(await inventory.compositions.open(command)).toEqual({ ...opened, replayed: true });
    expect(storage.readSegmentedStockHead()).toEqual(before);
    await expect(inventory.compositions.open({ ...command, outputPlacements: {
      ...command.outputPlacements,
      "active-a": { lotId: "ACTIVE", ...(assertLot ? {} : { lot: {} }) },
    } })).rejects.toThrow("changed intent");
    expect(storage.readSegmentedStockHead()).toEqual(before);
  });

  it("previews and opens the frozen 21+7 package with inherited source expiry and no whole-world read", async () => {
    const fixture = ocpCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ storage, catalog: fixture.catalog, clock: clockAt(time3) });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Composition requested the complete world."));
    /** Select the retained package whose immutable recipe produces 21 active and 7 placebo tablets. */
    const from = {
      /** The package item keeps its earlier exact composition binding. */
      itemId: fixture.oldPackItem.itemId,
      /** Opening leaves both component outputs in the source room. */
      placementNodeId: "room",
      /** Outputs inherit this exact source lot and its expiry. */
      lotId: "PACK-LOT",
      /** Freeze the earlier package recipe independently of the current active composition. */
      packagingRevisionId: fixture.oldPack.revisionId,
    };
    await inventory.stock.receive({
      operationId: "receive-pack", occurredAtEpochMs: time0, to: from, amount: packageAmount(1, fixture.oldPack.revisionId),
      lot: { manufacturedAtEpochMs: time0, expiresAtEpochMs: time3, metadata: { source: "clinical-receipt" } },
    });
    /** Preview and publication interpret the same retained package opening. */
    const command = {
      /** The opening identity is reused by completed-operation replay. */
      operationId: "open-pack",
      /** Record the physical opening after its source receipt. */
      occurredAtEpochMs: time1,
      /** Preserve the exact source package, placement and lot. */
      from,
      /** Open one package under its immutable 21+7 recipe. */
      packageCount: 1,
    };
    expect((await inventory.compositions.forSourcePackagingRevision(fixture.oldPack.revisionId)).revisionId).toBe("brand-x-composition-v1");
    const before = storage.readSegmentedStockHead();
    const preview = await inventory.compositions.previewOpen(command);
    /** A read-only native capability supplies exact definitions and lot facts without a stock publisher. */
    const readOnlyAdapter = {
      /** Preserve the ordinary durable protocol for other commands. */
      ...canonicalForwardingStorage(storage),
      /** Fence the published definitions and lot evidence. */
      readSegmentedStockHead: storage.readSegmentedStockHead.bind(storage),
      /** Read selected immutable definitions. */
      readInventoryCatalogRecords: storage.readInventoryCatalogRecords.bind(storage),
      /** Resolve selected relationship buckets. */
      queryInventoryCatalogRecords: storage.queryInventoryCatalogRecords.bind(storage),
      /** Read the source lot required by this composition. */
      readSegmentedLotDefinition: storage.readSegmentedLotDefinition.bind(storage),
    };
    const readOnly = createInventoryOnce({ storage: readOnlyAdapter, clock: clockAt(time3) });
    expect(await readOnly.compositions.previewOpen(command)).toEqual(preview);
    expect(preview).toMatchObject({ worldRevision: before.worldRevision, recordSequence: before.recordSequence });
    expect(preview.event.stockEffects.map(
      /** Preserve each complete position so additional effects cannot be hidden by item-key deduplication. */
      (effect) => ({ position: effect.position, quantity: effect.measurementsDelta.primary.quantity }))
      .sort((left, right) => left.position.itemId.localeCompare(right.position.itemId))).toEqual([
      { position: { itemId: "active-a", itemRevisionId: "active-a-v1", placementNodeId: "room", lotId: "PACK-LOT" }, quantity: parseQuantity("21", "tablet") },
      { position: { ...from, itemRevisionId: fixture.oldPackItem.revisionId }, quantity: parseQuantity("-1", "pack") },
      { position: { itemId: "placebo-a", itemRevisionId: "placebo-a-v1", placementNodeId: "room", lotId: "PACK-LOT" }, quantity: parseQuantity("7", "tablet") },
    ]);
    expect(preview.event.lotDefinitions).toHaveLength(2);
    expect(preview.event.lotDefinitions).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId: "active-a", lotId: "PACK-LOT", expiresAtEpochMs: time3, manufacturedAtEpochMs: time0 }),
      expect.objectContaining({ itemId: "placebo-a", lotId: "PACK-LOT", expiresAtEpochMs: time3, manufacturedAtEpochMs: time0 }),
    ]));
    expect(await storage.readOperation("open-pack")).toBeUndefined();
    expect(storage.readSegmentedStockHead()).toEqual(before);
    const result = await inventory.compositions.open(command);
    expect((await storage.readOperation(command.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
    expect(storage.readPositionSegment().positionsByItem(fixture.oldPackItem.itemId)).toEqual([]);
    expect(storage.readPositionSegment().positionsByItem("active-a")).toEqual([{
      /** The original native publication credits the exact inherited-lot component position. */
      key: { itemId: "active-a", itemRevisionId: "active-a-v1", placementNodeId: "room", lotId: "PACK-LOT" },
      /** Observe all 21 tablets before replay could complete any missing leg. */
      measurements: tablets("21"),
    }]);
    expect(storage.readPositionSegment().positionsByItem("placebo-a")).toEqual([{
      /** The second output remains a separate exact physical component. */
      key: { itemId: "placebo-a", itemRevisionId: "placebo-a-v1", placementNodeId: "room", lotId: "PACK-LOT" },
      /** Require all seven placebo tablets in the same completed publication. */
      measurements: tablets("7"),
    }]);
    expect(result.event.stockEffects).toEqual(preview.event.stockEffects);
    expect(result.event.lotDefinitions).toEqual(preview.event.lotDefinitions);
    expect(result.receipt.worldRevision).toBe(before.worldRevision + 1);
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => { throw new Error("Completed opening consulted mutable head."); });
    const lot = vi.spyOn(storage, "readSegmentedLotDefinition").mockImplementation(() => { throw new Error("Completed opening consulted source lot."); });
    expect((await inventory.compositions.open(command)).replayed).toBe(true);
    expect(head).not.toHaveBeenCalled();
    expect(lot).not.toHaveBeenCalled();
    expect(world).not.toHaveBeenCalled();
  });

  it("resumes a frozen opening without re-reading source metadata or repricing time", /** Separate frozen intent from published stock, then prove retry completes the same opening once. */ async () => {
    const fixture = ocpCatalog();
    /** Arm one Begin interruption; the retained opening must be allowed to finish on retry. */
    let interrupted = false;
    const storage = createInMemoryInventoryDurableStorage({
      /** Stop after the derived lot and genealogy facts are frozen but before publication. */
      failpoint: (point) => {
        if (!interrupted && point.operationId === "open-pack" && point.stage === InventoryStorageWriteStage.Begin && point.timing === "after") {
          interrupted = true;
          throw new Error("Interrupted opening.");
        }
      },
    });
    const clock = { nowEpochMs: vi.fn(() => time3) };
    const inventory = createInventoryOnce({ storage, catalog: fixture.catalog, clock });
    const from = { itemId: fixture.oldPackItem.itemId, placementNodeId: "room", lotId: "PACK-LOT", packagingRevisionId: fixture.oldPack.revisionId };
    await inventory.stock.receive({ operationId: "receive-pack", occurredAtEpochMs: time0, to: from, amount: packageAmount(1, fixture.oldPack.revisionId), lot: { expiresAtEpochMs: time3 } });
    /** The interrupted opening must publish exactly one successor to this durable head. */
    const beforeOpening = storage.readSegmentedStockHead();
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Opening repair read the complete world."));
    const command = { operationId: "open-pack", occurredAtEpochMs: time1, from, packageCount: 1 };
    await expect(inventory.compositions.open(command)).rejects.toThrow("Interrupted opening.");
    /** The original Begin must retain the opening before a later caller can rebuild anything. */
    const retainedOpening = await storage.readOperation(command.operationId);
    /** Complete committed event frozen with the indexed opening plan. */
    const retainedOpeningEvent = retainedOpening?.segmentedPlan?.event;
    if (retainedOpening === undefined || retainedOpeningEvent === undefined) throw new Error("Missing retained opening at Begin.");
    expect(retainedOpening.state).toBe(InventoryDurableOperationState.Applying);
    expect(storage.readSegmentedStockHead()).toEqual(beforeOpening);
    /** The Begin interruption freezes intent without debiting the source or exposing either output. */
    const sourceRows = await inventory.read.positions({ itemId: fixture.oldPackItem.itemId });
    expect(sourceRows).toHaveLength(1);
    expect(sourceRows[0]?.key).toEqual({ ...from, itemRevisionId: fixture.oldPackItem.revisionId });
    expect(sourceRows[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "pack"));
    expect(await inventory.read.positions({ itemId: "active-a" })).toEqual([]);
    expect(await inventory.read.positions({ itemId: "placebo-a" })).toEqual([]);
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => { throw new Error("Opening repair consulted current head."); });
    const lot = vi.spyOn(storage, "readSegmentedLotDefinition").mockImplementation(() => { throw new Error("Opening repair consulted current lot."); });
    clock.nowEpochMs.mockClear();
    const replay = await createInventoryOnce({ storage, catalog: fixture.catalog, clock }).compositions.open(command);
    expect(replay).toMatchObject({ replayed: true, receipt: { worldRevision: 2 } });
    expect(replay.event).toEqual(retainedOpeningEvent);
    expect(replay.receipt).toEqual(retainedOpening.receipt);
    expect((await storage.readOperation(command.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
    expect(replay.event.lotDefinitions).toHaveLength(2);
    expect(replay.event.lotDefinitions).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId: "active-a", lotId: "PACK-LOT", expiresAtEpochMs: time3 }),
      expect.objectContaining({ itemId: "placebo-a", lotId: "PACK-LOT", expiresAtEpochMs: time3 }),
    ]));
    expect(head).not.toHaveBeenCalled();
    expect(lot).not.toHaveBeenCalled();
    expect(clock.nowEpochMs).not.toHaveBeenCalled();
    expect(world).not.toHaveBeenCalled();
    head.mockRestore();
    lot.mockRestore();
    expect(storage.readSegmentedStockHead()).toEqual({
      ...beforeOpening, worldRevision: beforeOpening.worldRevision + 1, recordSequence: beforeOpening.recordSequence + 1,
    });
    // Inspect the published legs after the frozen retry has completed, keeping the no-world guard active.
    expect(await inventory.read.positions({ itemId: fixture.oldPackItem.itemId })).toEqual([]);
    expect((await inventory.read.positions({ itemId: "active-a" })).map(({ key, measurements }) => [key, measurements.primary.quantity]))
      .toEqual([[{ itemId: "active-a", itemRevisionId: "active-a-v1", placementNodeId: "room", lotId: "PACK-LOT" }, parseQuantity("21", "tablet")]]);
    expect((await inventory.read.positions({ itemId: "placebo-a" })).map(({ key, measurements }) => [key, measurements.primary.quantity]))
      .toEqual([[{ itemId: "placebo-a", itemRevisionId: "placebo-a-v1", placementNodeId: "room", lotId: "PACK-LOT" }, parseQuantity("7", "tablet")]]);
    expect(world).not.toHaveBeenCalled();
  });

  /** A supported catalogue-first publisher must replan a real root conflict without changing the opening intent. */
  it("retries a catalogue-only publication between opening preparation and commit", async () => {
    const fixture = ocpCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ storage, catalog: fixture.catalog, clock: clockAt(time3) });
    const from = { itemId: fixture.oldPackItem.itemId, placementNodeId: "room", lotId: "PACK-LOT", packagingRevisionId: fixture.oldPack.revisionId };
    await inventory.stock.receive({ operationId: "opening-race-seed", occurredAtEpochMs: time0,
      to: from, amount: packageAmount(1, fixture.oldPack.revisionId), lot: { expiresAtEpochMs: time3 } });
    const before = storage.readSegmentedStockHead();
    const command = { operationId: "opening-catalog-race", occurredAtEpochMs: time1, from, packageCount: 1 };
    /** Retain the real planner-produced inputs to compare the two publication attempts. */
    const attempts: CommitInventorySegmentedStockEventInput[] = [];
    /** Every recorded rejection comes from the real keyed catalogue root check. */
    const rejectedCatalogRoots: string[] = [];
    /** Only the first prepared opening encounters a genuine competing catalogue publication. */
    let competingPublications = 0;
    const commit = storage.commitSegmentedStockEvent.bind(storage);
    const publication = vi.spyOn(storage, "commitSegmentedStockEvent").mockImplementation(
      /** A conforming publisher may check required catalogue definitions before world/journal fences; delegate unchanged after that real check succeeds. */
      async (input) => {
        if (input.operationId !== command.operationId) return commit(input);
        attempts.push(input);
        if (attempts.length === 1) {
          const peer = defineScalarInventoryItem({ itemId: "opening-peer", revisionId: "opening-peer-v1", axisId: "pieces", unit: "piece" });
          await publishInventoryCatalogExtension({ storage, operationId: "opening-catalog-peer", occurredAtEpochMs: time0,
            extension: { itemRevisions: [peer], activeItemRevisionIds: { [peer.itemId]: peer.revisionId } } });
          competingPublications += 1;
          expect(storage.readSegmentedStockHead()).toMatchObject({
            worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1,
          });
          expect(await storage.readOperation(command.operationId)).toBeUndefined();
        }
        try {
          await storage.readInventoryCatalogRecords({
            /** Check the exact root captured by the public opening planner. */
            catalogRoot: input.catalogRoot,
            /** These immutable definitions are genuinely required by the frozen source package. */
            keys: [
              { kind: InventoryCatalogRecordKind.ItemRevision, id: fixture.oldPackItem.revisionId },
              { kind: InventoryCatalogRecordKind.PackagingRevision, id: fixture.oldPack.revisionId },
              { kind: InventoryCatalogRecordKind.CompositionRevision, id: "brand-x-composition-v1" },
            ],
          });
        } catch (error) {
          expect(error).toBeInstanceOf(InventoryCatalogRevisionConflictError);
          expect(error).toMatchObject({
            expectedCatalogRoot: input.catalogRoot, actualCatalogRoot: storage.readSegmentedStockHead().catalogRoot,
          });
          expect(input.catalogRoot).toBe(before.catalogRoot);
          rejectedCatalogRoots.push(input.catalogRoot);
          throw error;
        }
        return commit(input);
      });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Opening catalogue retry requested the whole world."));
    try {
      const result = await inventory.compositions.open(command);
      expect(competingPublications).toBe(1);
      expect(rejectedCatalogRoots).toEqual([before.catalogRoot]);
      expect(attempts).toHaveLength(2);
      expect(attempts[0]?.catalogRoot).toBe(before.catalogRoot);
      expect(attempts[1]?.catalogRoot).not.toBe(before.catalogRoot);
      expect(attempts[1]?.intentFingerprint).toBe(attempts[0]?.intentFingerprint);
      expect(attempts[1]?.event).toEqual(attempts[0]?.event);
      expect(result.event.stockEffects).toHaveLength(3);
      expect(result.event.stockEffects).toEqual(attempts[0]?.event.stockEffects);
      expect(await storage.readOperation(command.operationId)).toMatchObject({
        state: InventoryDurableOperationState.Completed, receipt: result.receipt, event: result.event,
      });
      expect((await storage.readOperation("opening-catalog-peer"))?.state).toBe(InventoryDurableOperationState.Completed);
      const after = storage.readSegmentedStockHead();
      expect(after.worldRevision).toBe(before.worldRevision + 2);
      expect(after.recordSequence).toBe(before.recordSequence + 2);
      expect(after.catalogRoot).toBe(attempts[1]?.catalogRoot);
      expect(await inventory.read.positions({ itemId: fixture.oldPackItem.itemId })).toEqual([]);
      /** Both output rows and their quantities must be published exactly once. */
      const activeRows = await inventory.read.positions({ itemId: "active-a" });
      const placeboRows = await inventory.read.positions({ itemId: "placebo-a" });
      expect(activeRows).toHaveLength(1);
      expect(placeboRows).toHaveLength(1);
      expect(activeRows[0]?.key).toEqual({ itemId: "active-a", itemRevisionId: "active-a-v1", placementNodeId: "room", lotId: "PACK-LOT" });
      expect(placeboRows[0]?.key).toEqual({ itemId: "placebo-a", itemRevisionId: "placebo-a-v1", placementNodeId: "room", lotId: "PACK-LOT" });
      expect(activeRows[0]?.measurements.primary.quantity).toEqual(parseQuantity("21", "tablet"));
      expect(placeboRows[0]?.measurements.primary.quantity).toEqual(parseQuantity("7", "tablet"));
      expect(await inventory.compositions.open(command)).toEqual({ ...result, replayed: true });
      expect(storage.readSegmentedStockHead()).toEqual(after);
      expect(attempts).toHaveLength(2);
      expect(competingPublications).toBe(1);
      expect(world).not.toHaveBeenCalled();
    } finally {
      publication.mockRestore(); world.mockRestore();
    }
  });

  it.each([
    { publish: false, probeFails: false }, { publish: false, probeFails: true },
    { publish: true, probeFails: false }, { publish: true, probeFails: true },
  ])("preserves the original lot error without proven revision conflict (publish=$publish, probe fails=$probeFails)", /** Diagnostic reads cannot replace the failure that stopped composition planning. */ async ({ publish, probeFails }) => {
    const fixture = ocpCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ storage, catalog: fixture.catalog, clock: clockAt(time3) });
    /** A real published package and lot make the preview reach its exact metadata read. */
    const from = {
      /** Select the package's retained item identity. */
      itemId: fixture.oldPackItem.itemId,
      /** Keep the source package in its original room. */
      placementNodeId: "room",
      /** Require the exact published lot metadata. */
      lotId: "PACK-LOT",
      /** Retain the composition's immutable package definition. */
      packagingRevisionId: fixture.oldPack.revisionId,
    };
    await inventory.stock.receive({ operationId: "preview-error-seed", occurredAtEpochMs: time0,
      to: from, amount: packageAmount(1, fixture.oldPack.revisionId), lot: { expiresAtEpochMs: time3 } });
    const readHead = storage.readSegmentedStockHead.bind(storage);
    const before = readHead();
    /** The public adapter contract permits both metadata and head reads to reject asynchronously. */
    const reader: Pick<InventorySegmentedCompositionStorageCapability, "readSegmentedLotDefinition" | "readSegmentedStockHead"> = storage;
    const readOperation = storage.readOperation.bind(storage);
    const lotError = new Error("Exact source lot read failed.");
    const replayError = new Error("Diagnostic operation read failed.");
    const probeError = new Error("Diagnostic head read failed.");
    /** Fail only the diagnostic head probe after the original lot read has rejected. */
    let lotFailed = false;
    /** Count diagnostic probes independently of normal catalogue capture reads. */
    let probeReads = 0;
    const lot = vi.spyOn(reader, "readSegmentedLotDefinition").mockImplementation(
      /** Preserve one exact error object from the initiating adapter read. */
      async () => { lotFailed = true; throw lotError; });
    const head = vi.spyOn(reader, "readSegmentedStockHead").mockImplementation(
      /** Neither a stable head nor a failed probe establishes a retryable revision conflict. */
      async () => {
        if (lotFailed) {
          probeReads += 1;
          if (probeFails) throw probeError;
        }
        return readHead();
      });
    /** Count only recovery lookups after planning has already failed. */
    let replayProbeReads = 0;
    const operation = vi.spyOn(storage, "readOperation").mockImplementation(async (operationId) => {
      if (lotFailed) {
        replayProbeReads += 1;
        if (probeFails) throw replayError;
      }
      return readOperation(operationId);
    });
    const publication = vi.spyOn(storage, "commitSegmentedStockEvent");
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Preview error fell back to a whole world."));
    try {
      const command = { operationId: "preview-error", occurredAtEpochMs: time1, from, packageCount: 1 };
      await expect(publish ? inventory.compositions.open(command) : inventory.compositions.previewOpen(command)).rejects.toBe(lotError);
      expect(replayProbeReads).toBe(publish ? 1 : 0);
      expect(publication).not.toHaveBeenCalled();
      expect(lot).toHaveBeenCalledTimes(1);
      expect(probeReads).toBe(1);
      expect(readHead()).toEqual(before);
      expect(await readOperation("preview-error")).toBeUndefined();
      expect(world).not.toHaveBeenCalled();
    } finally {
      lot.mockRestore(); head.mockRestore(); operation.mockRestore(); publication.mockRestore(); world.mockRestore();
    }
  });

  it.each([[true, false], [true, true], [false, false]] as const)("retries a preview whose exact lot read spans a genuine publication (catalogue=%s, lot fails=%s)", /** Catalogue and stock-only publications independently invalidate an old lot read. */ async (publishCatalog, failLotRead) => {
    const fixture = ocpCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const initial = createInventoryOnce({ storage, catalog: fixture.catalog, clock: clockAt(time3) });
    const from = { itemId: fixture.oldPackItem.itemId, placementNodeId: "room", lotId: "PACK-LOT", packagingRevisionId: fixture.oldPack.revisionId };
    const root = await initial.stock.receive({ operationId: "receive-pack", occurredAtEpochMs: time0, to: from, amount: packageAmount(1, fixture.oldPack.revisionId), lot: { expiresAtEpochMs: time3 } });
    const peer = createInventoryOnce({ storage: {
      ...canonicalForwardingStorage(storage),
      /** The authorized metadata correction uses its own canonical reader outside the native preview guard. */
      readWorld: storage.readWorld.bind(storage),
    }, clock: clockAt(time3) });
    const before = storage.readSegmentedStockHead();
    /** Publish the peer on the first lot read and prove the preview reads again after rebasing. */
    let lotReads = 0;
    /** Intercept only the async-capable lot method declared by the supported adapter contract. */
    const lotReader: Pick<InventorySegmentedCompositionStorageCapability, "readSegmentedLotDefinition"> = storage;
    /** Capture the real metadata read before installing the one-method race. */
    const readLot = storage.readSegmentedLotDefinition.bind(storage);
    /** Retain the one-method interception so it can be restored after every assertion outcome. */
    const lot = vi.spyOn(lotReader, "readSegmentedLotDefinition").mockImplementation(
      /** Publish the selected real peer changes after reading the first lot, before returning it. */
      async (input) => {
        /** Capture the lot from the preview's original cut before the competing publication. */
        const current = readLot(input);
        lotReads += 1;
        if (lotReads === 1) {
          if (publishCatalog) {
            /** The independent peer definition changes only catalogue publication authority. */
            const other = defineScalarInventoryItem({ itemId: "preview-peer", revisionId: "preview-peer-v1", axisId: "pieces", unit: "piece" });
            await publishInventoryCatalogExtension({
              /** Use the same real publisher whose head the preview captured. */
              storage,
              /** This independent operation wins only during the first lot read. */
              operationId: "catalog-peer",
              /** Retain the original peer occurrence time. */
              occurredAtEpochMs: time0,
              /** Append one compatible item without altering the preview's definitions. */
              extension: {
                /** Retain the peer's exact immutable item definition. */
                itemRevisions: [other],
                /** Activate the new peer through ordinary catalogue admission. */
                activeItemRevisionIds: { [other.itemId]: other.revisionId },
              },
            });
          }
          await peer.stock.correct({
            operationId: "correct-preview-source-lot", occurredAtEpochMs: time2,
            correctsEventId: root.event.eventId, reason: "Correct the retained receipt's expiry.",
            /** Only the original metadata root may legitimately change this lot assertion. */
            replaceWith: (plans) => plans.receive({
              occurredAtEpochMs: time0, to: from, amount: packageAmount(1, fixture.oldPack.revisionId),
              lot: { expiresAtEpochMs: time2 },
            }),
          });
          if (failLotRead) throw new Error("Lot read rejected after a genuine publication.");
        }
        return current;
      },
    );
    /** The native preview must retry its captured head without a complete-world fallback. */
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Preview race fell back to a whole world."));
    try {
      /** Exercise the native facade through the supported asynchronous metadata method. */
      const inventory = createInventoryOnce({ storage, catalog: fixture.catalog, clock: clockAt(time3) });
      /** The preview must retry after detecting the peer's changed captured head. */
      const preview = await inventory.compositions.previewOpen({ operationId: "preview", occurredAtEpochMs: time1, from, packageCount: 1 });
      /** Compare the returned preview with the actual head published by the peer. */
      const published = storage.readSegmentedStockHead();
      const publications = publishCatalog ? 2 : 1;
      expect(published).toMatchObject({ worldRevision: before.worldRevision + publications, recordSequence: before.recordSequence + publications });
      if (publishCatalog) expect(published.catalogRoot).not.toBe(before.catalogRoot);
      else expect(published.catalogRoot).toBe(before.catalogRoot);
      expect(preview).toMatchObject({ worldRevision: published.worldRevision, recordSequence: published.recordSequence });
      expect(lotReads).toBe(2);
      expect(preview.event.lotDefinitions).toEqual([
        { itemId: "active-a", lotId: "PACK-LOT", expiresAtEpochMs: time2 },
        { itemId: "placebo-a", lotId: "PACK-LOT", expiresAtEpochMs: time2 },
      ]);
      expect(world).not.toHaveBeenCalled();
    } finally {
      lot.mockRestore();
      world.mockRestore();
    }
  });

  it("keeps a routine absolute count of transformed outputs indexed", /** Require exactly one complete active-tablet debit without disturbing the placebo output. */ async () => {
    const fixture = ocpCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ storage, catalog: fixture.catalog, clock: clockAt(time3) });
    const from = { itemId: fixture.oldPackItem.itemId, placementNodeId: "room", lotId: "PACK-LOT", packagingRevisionId: fixture.oldPack.revisionId };
    await inventory.stock.receive({ operationId: "receive-pack", occurredAtEpochMs: time0, to: from, amount: packageAmount(1, fixture.oldPack.revisionId), lot: { expiresAtEpochMs: time3 } });
    await inventory.compositions.open({ operationId: "open-pack", occurredAtEpochMs: time1, from, packageCount: 1 });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Count of composition output requested the complete world."));
    const result = await inventory.counts.replaceAbsolute({
      operationId: "count-active", countId: "count-active", occurredAtEpochMs: time2, itemRevisionId: "active-a-v1",
      selector: { itemId: "active-a", placementNodeIds: ["room"], lotIds: ["PACK-LOT"] }, observedMeasurements: tablets("20"),
    });
    expect(result.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-1", "tablet"));
    expect(result.event?.stockEffects.map(
      /** Compare every physical effect, preserving cardinality and complete identities and measurement vectors. */
      ({ itemRevisionId, position, measurementsDelta }) => ({ itemRevisionId, position, measurementsDelta })))
      .toEqual([{
        itemRevisionId: "active-a-v1",
        position: { itemId: "active-a", itemRevisionId: "active-a-v1", placementNodeId: "room", lotId: "PACK-LOT" },
        measurementsDelta: tablets("-1"),
      }]);
    /** Observe the full active item partition so an extra placement, lot or revision cannot be filtered out. */
    const countedRows = await inventory.read.positions({
      /** Select every transformed active row in this isolated fixture. */
      itemId: "active-a",
    });
    expect(countedRows).toEqual([{
      /** The count must preserve every physical dimension of the sole active output. */
      key: {
        /** Active output belongs to this exact item. */
        itemId: "active-a",
        /** Retain the original output schema. */
        itemRevisionId: "active-a-v1",
        /** Counted stock remains at its actual direct room. */
        placementNodeId: "room",
        /** The output retains the opened package's lot. */
        lotId: "PACK-LOT",
      },
      /** Compare the complete observed vector, not only its primary magnitude. */
      measurements: tablets("20"),
    }]);
    /** Verify the unrelated output survives the active-item count while the whole-world guard remains active. */
    const placeboRows = await inventory.read.positions({
      /** Select every row of the other output from the opened package. */
      itemId: "placebo-a",
    });
    expect(placeboRows).toEqual([{
      /** Unrelated placebo output must preserve its complete physical identity. */
      key: {
        /** The unchanged output belongs to this item. */
        itemId: "placebo-a",
        /** Retain its immutable output schema. */
        itemRevisionId: "placebo-a-v1",
        /** Placebo stock stays beside the counted active tablets. */
        placementNodeId: "room",
        /** Preserve the same original package lot. */
        lotId: "PACK-LOT",
      },
      /** The active-item count leaves all seven placebo tablets intact. */
      measurements: tablets("7"),
    }]);
    expect(world).not.toHaveBeenCalled();
  });
});


/** Canonical opening replays the exact retained event and receipt without configured definitions. */
it("opens a retained composition through a canonical facade without configured definitions", async () => {
  const fixture = ocpCatalog();
  const backing = createInMemoryInventoryDurableStorage();
  const configured = createInventoryOnce({ storage: backing, catalog: fixture.catalog, clock: clockAt(time3) });
  await configured.stock.receive({ operationId: "canonical-composition-seed", occurredAtEpochMs: time0,
    to: { itemId: fixture.oldPackItem.itemId, placementNodeId: "store", lotId: "retained-lot" },
    amount: packageAmount(1, fixture.oldPack.revisionId) });
  const inventory = createInventoryOnce({ storage: canonicalForwardingStorage(backing), clock: clockAt(time3) });
  const command = { operationId: "canonical-composition-open", occurredAtEpochMs: time1,
    from: { itemId: fixture.oldPackItem.itemId, placementNodeId: "store", lotId: "retained-lot", packagingRevisionId: fixture.oldPack.revisionId },
    packageCount: 1 };
  const opened = await inventory.compositions.open(command);
  expect((await backing.readOperation(command.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
  expect(await inventory.read.positions({
    /** The first opening must consume every seeded source-package row before replay. */
    itemId: fixture.oldPackItem.itemId,
  })).toEqual([]);
  /** Keep the retained active output distinct from the placebo output. */
  const activeRows = await inventory.read.positions({
    /** Select the complete active item partition before comparing every physical key. */
    itemId: "active-a",
  });
  /** Check the complete placebo quantity independently of the active output. */
  const placeboRows = await inventory.read.positions({
    /** Select the complete placebo item partition before comparing every physical key. */
    itemId: "placebo-a",
  });
  expect(activeRows).toHaveLength(1);
  expect(placeboRows).toHaveLength(1);
  expect(activeRows[0]?.key).toEqual({
    /** The retained composition produces the active component. */
    itemId: "active-a",
    /** Retain its exact immutable definition. */
    itemRevisionId: "active-a-v1",
    /** Opening keeps the source placement. */
    placementNodeId: "store",
    /** Opening keeps the source lot. */
    lotId: "retained-lot",
  });
  expect(placeboRows[0]?.key).toEqual({
    /** The other retained output is the placebo component. */
    itemId: "placebo-a",
    /** Retain its own exact immutable definition. */
    itemRevisionId: "placebo-a-v1",
    /** Both outputs remain at the source placement. */
    placementNodeId: "store",
    /** Both outputs retain the same source lot. */
    lotId: "retained-lot",
  });
  expect(activeRows[0]?.measurements).toEqual(tablets("21"));
  expect(placeboRows[0]?.measurements).toEqual(tablets("7"));
  expect(await inventory.compositions.open(command)).toEqual({
    ...opened,
    /** An exact retry reports replay while retaining the complete first result. */
    replayed: true,
  });
});

it.each([false, true].flatMap(
  /** Both adapter routes enforce each ordinary restriction independently. */
  (canonical) => [
    {
      /** Current route under observation. */
      canonical,
      /** Only the attached-source restriction can reject this case. */
      attached: true,
      /** No child restriction can mask removal of the parent check. */
      child: false,
    },
    {
      /** Current route under observation. */
      canonical,
      /** The source is unplaced, leaving only the child restriction. */
      attached: false,
      /** A genuine child independently prevents ordinary consumption. */
      child: true,
    },
    {
      /** Retain the original case on this route. */
      canonical,
      /** Composition must preserve this existing parent. */
      attached: true,
      /** Composition must also preserve the existing child. */
      child: true,
    },
  ],
))("opens composition at a retained source without consuming its placement (canonical=$canonical, attached=$attached, child=$child)", async ({ canonical, attached, child }) => {
  const fixture = ocpCatalog();
  const backing = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ catalog: fixture.catalog,
    storage: canonical ? canonicalForwardingStorage(backing) : backing, clock: clockAt(time3) });
  const from = { itemId: fixture.oldPackItem.itemId, placementNodeId: "S", lotId: "SOURCE",
    packagingRevisionId: fixture.oldPack.revisionId };
  await inventory.stock.receive({ operationId: "source-context-receive", occurredAtEpochMs: time0,
    to: from, amount: packageAmount(2, fixture.oldPack.revisionId) });
  if (attached) await inventory.placement.move({ operationId: "source-context-parent", occurredAtEpochMs: time0, nodeId: "S", into: "W" });
  if (child) await inventory.placement.move({ operationId: "source-context-child", occurredAtEpochMs: time0, nodeId: "CHILD", into: "S" });
  const worldRead = canonical ? undefined : vi.spyOn(backing, "readWorld")
    .mockRejectedValue(new Error("Source-context composition materialized the world."));
  /** Application metadata cannot opt an ordinary transformation out of consumed-placement admission. */
  const beforeRejected = backing.readSegmentedStockHead();
  await expect(inventory.stock.transform({
    operationId: "ordinary-attached-input", occurredAtEpochMs: time1,
    metadata: { inventoryOnceComposition: { revisionId: "application-metadata" } },
    consume: [{ position: from, amount: packageAmount(1, fixture.oldPack.revisionId),
      traceabilityNode: { kind: InventoryTraceabilityNodeKind.PlacementNode, id: "S" } }],
    produce: [{ position: { itemId: fixture.oldPackItem.itemId, placementNodeId: "OUT", lotId: "ORDINARY-OUT" },
      itemRevisionId: fixture.oldPackItem.revisionId, amount: stockAmount("1", "pack"),
      traceabilityNode: { kind: InventoryTraceabilityNodeKind.Lot, itemId: fixture.oldPackItem.itemId, id: "ORDINARY-OUT" } }],
  })).rejects.toThrow(attached && child ? /unplaced|child nodes/i : attached ? /unplaced/i : /child nodes/i);
  expect(await backing.readOperation("ordinary-attached-input")).toBeUndefined();
  expect(backing.readSegmentedStockHead()).toEqual(beforeRejected);
  /** The composition's exact package is consumed while its direct location is genealogy context. */
  const command = { operationId: "open-attached-source", occurredAtEpochMs: time1, from, packageCount: 1,
    sourceTraceabilityNode: { kind: InventoryTraceabilityNodeKind.PlacementNode, id: "S" } };
  const opened = await inventory.compositions.open(command);
  expect(opened.event.stockEffects.map((effect) => ({
    position: effect.position, quantity: effect.measurementsDelta.primary.quantity,
  })).sort((left, right) => left.position.itemId.localeCompare(right.position.itemId))).toEqual([
    { position: { itemId: "active-a", itemRevisionId: "active-a-v1", placementNodeId: "S", lotId: "SOURCE" }, quantity: parseQuantity("21", "tablet") },
    { position: { ...from, itemRevisionId: fixture.oldPackItem.revisionId }, quantity: parseQuantity("-1", "pack") },
    { position: { itemId: "placebo-a", itemRevisionId: "placebo-a-v1", placementNodeId: "S", lotId: "SOURCE" }, quantity: parseQuantity("7", "tablet") },
  ]);
  expect(opened.event.traceabilityChanges).toHaveLength(2);
  expect(opened.event.traceabilityChanges.map((change) => ({ from: change.from, to: change.to }))).toEqual([
    { from: command.sourceTraceabilityNode, to: { kind: InventoryTraceabilityNodeKind.Lot, itemId: "active-a", id: "SOURCE" } },
    { from: command.sourceTraceabilityNode, to: { kind: InventoryTraceabilityNodeKind.Lot, itemId: "placebo-a", id: "SOURCE" } },
  ]);
  expect(await inventory.read.placementParent("S")).toBe(attached ? "W" : undefined);
  expect(await inventory.read.placementChildren("S")).toEqual(child ? ["CHILD"] : []);
  /** Read each entire item partition before replay can restore a missing debit or credit. */
  const publishedForItem = async (itemId: string) => (await inventory.read.positions({
    /** Compare every row of this package or output item, without hiding an unexpected dimension. */
    itemId,
  })).map(
    /** Compare complete physical keys and exact quantities, including unit and decimal scale. */
    ({ key, measurements }) => [key, measurements.primary.quantity],
  );
  expect(await publishedForItem(fixture.oldPackItem.itemId)).toEqual([[
    {
      ...from,
      /** The unopened remainder retains its original item revision. */
      itemRevisionId: fixture.oldPackItem.revisionId,
    },
    parseQuantity("1", "pack"),
  ]]);
  expect(await publishedForItem("active-a")).toEqual([[
    {
      /** The retained recipe produces the active component. */
      itemId: "active-a",
      /** Its immutable output revision comes from the original recipe. */
      itemRevisionId: "active-a-v1",
      /** Opening leaves the output at its attached source. */
      placementNodeId: "S",
      /** The output inherits the physical source lot. */
      lotId: "SOURCE",
    },
    parseQuantity("21", "tablet"),
  ]]);
  expect(await publishedForItem("placebo-a")).toEqual([[
    {
      /** The other retained output is the placebo item. */
      itemId: "placebo-a",
      /** The original recipe also fixes this output revision. */
      itemRevisionId: "placebo-a-v1",
      /** Both outputs share the source location. */
      placementNodeId: "S",
      /** Both outputs retain the same source lot. */
      lotId: "SOURCE",
    },
    parseQuantity("7", "tablet"),
  ]]);
  const published = backing.readSegmentedStockHead();
  expect(await inventory.compositions.open(command)).toEqual({ ...opened, replayed: true });
  expect(backing.readSegmentedStockHead()).toEqual(published);
  if (worldRead !== undefined) {
    expect(worldRead).not.toHaveBeenCalled();
    worldRead.mockRestore();
  }
});


it("previews and opens lot-free outputs without reading unused source-lot metadata", async () => {
  const fixture = ocpCatalog();
  const retained = fixture.catalog.compositionRevision("brand-x-composition-v1");
  const catalog = defineInventoryCatalog({
    itemRevisions: fixture.catalog.itemRevisions,
    activeItemRevisionIds: fixture.catalog.activeItemRevisionIds,
    packagingRevisions: fixture.catalog.packagingRevisions,
    compositionRevisions: [{ ...retained, outputs: retained.outputs.map(
      /** The immutable output policies deliberately discard source-lot identity and metadata. */
      (output) => ({ ...output, lotPolicy: InventoryCompositionOutputLotPolicy.None }),
    ) }],
    activeCompositionRevisionIds: { [retained.compositionId]: retained.revisionId },
  });
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ storage, catalog, clock: clockAt(time3) });
  const from = { itemId: fixture.oldPackItem.itemId, placementNodeId: "room",
    lotId: "PACK-LOT", packagingRevisionId: fixture.oldPack.revisionId };
  await inventory.stock.receive({ operationId: "receive-lot-free-output-pack", occurredAtEpochMs: time0,
    to: from, amount: packageAmount(1, fixture.oldPack.revisionId),
    lot: { manufacturedAtEpochMs: time0, expiresAtEpochMs: time3 } });
  const before = storage.readSegmentedStockHead();
  const lot = vi.spyOn(storage, "readSegmentedLotDefinition").mockImplementation(
    /** An unrelated unavailable metadata dependency must not block outputs that cannot inherit it. */
    () => { throw new Error("Unused source-lot metadata was requested."); },
  );
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Lot-free opening materialized the complete world."));
  try {
    const command = { operationId: "open-lot-free-outputs", occurredAtEpochMs: time1, from, packageCount: 1 };
    const preview = await inventory.compositions.previewOpen(command);
    expect(preview).toMatchObject({ worldRevision: before.worldRevision, recordSequence: before.recordSequence });
    expect(preview.event.lotDefinitions ?? []).toEqual([]);
    expect(preview.event.stockEffects.map(
      /** Keep all exact debit and credit positions, including the source package's retained lot. */
      (effect) => ({ position: effect.position, quantity: effect.measurementsDelta.primary.quantity }),
    ).sort((left, right) => left.position.itemId.localeCompare(right.position.itemId))).toEqual([
      { position: { itemId: "active-a", itemRevisionId: "active-a-v1", placementNodeId: "room" }, quantity: parseQuantity("21", "tablet") },
      { position: { ...from, itemRevisionId: fixture.oldPackItem.revisionId }, quantity: parseQuantity("-1", "pack") },
      { position: { itemId: "placebo-a", itemRevisionId: "placebo-a-v1", placementNodeId: "room" }, quantity: parseQuantity("7", "tablet") },
    ]);
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(await storage.readOperation(command.operationId)).toBeUndefined();
    const opened = await inventory.compositions.open(command);
    expect(opened.event.stockEffects).toEqual(preview.event.stockEffects);
    expect(opened.event.lotDefinitions ?? []).toEqual([]);
    expect(storage.readPositionSegment().positionsByItem(fixture.oldPackItem.itemId)).toEqual([]);
    expect(storage.readPositionSegment().positionsByItemRevision("active-a-v1").map(
      /** Observe the complete published output row independently of the returned event. */
      (position) => ({ key: position.key, quantity: position.measurements.primary.quantity }),
    )).toEqual([{ key: { itemId: "active-a", itemRevisionId: "active-a-v1", placementNodeId: "room" }, quantity: parseQuantity("21", "tablet") }]);
    expect(storage.readPositionSegment().positionsByItemRevision("placebo-a-v1").map(
      /** Preserve the second component's exact lot-free physical row. */
      (position) => ({ key: position.key, quantity: position.measurements.primary.quantity }),
    )).toEqual([{ key: { itemId: "placebo-a", itemRevisionId: "placebo-a-v1", placementNodeId: "room" }, quantity: parseQuantity("7", "tablet") }]);
    expect(lot).not.toHaveBeenCalled();
    expect(world).not.toHaveBeenCalled();
  } finally {
    lot.mockRestore(); world.mockRestore();
  }
});
