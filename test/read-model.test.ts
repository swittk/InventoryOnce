import { describe, expect, it, vi } from "vitest";
import {
  findInventoryEventByOperationId,
  InventoryCollectionMemberKind,
  createInventoryOnce,
  defineInventoryCatalog,
  defineScalarInventoryFungibilityPool,
  defineScalarInventoryItem,
  parseQuantity,
  unitCode,
  InventoryDeficitPolicy,
  inventoryStockSelector,
  packageAmount,
  stockAmount,
} from "../src/index.js";
import { createInMemoryInventoryDurableStorage } from "../src/storage-api.js";
import { summarizeInventoryStock } from "../src/kernel.js";
import { InventoryCatalogRecordKind } from "../src/keyed-catalog-contract.js";
import { readInventoryScopedPositionSelection } from "../src/scoped-summaries.js";
import {
  canonicalForwardingStorage,
  clockAt,
  createTabletCatalog,
  createTestInventory,
  time0,
  time1,
  time2,
} from "./test-fixtures.js";

/** Read one scalar primary amount from a summary vector used by these tablet fixtures. */
function primaryMinor(measurements: {
  /** Primary scalar quantity carried by the test summary. */
  readonly primary: {
    /** Exact scaled integer amount. */
    readonly quantity: { readonly amountMinor: number };
  };
}): number {
  return measurements.primary.quantity.amountMinor;
}

describe("generic InventoryOnce read model", () => {
  it("rejects padded selector identities before they can broaden or miss stock", () => {
    expect(() => inventoryStockSelector(" item-a ")).toThrow(
      "surrounding whitespace"
    );
    expect(() =>
      inventoryStockSelector("item-a", { placementNodeIds: [" store "] })
    ).toThrow("surrounding whitespace");
    expect(() =>
      inventoryStockSelector("item-a", { lotIds: [" LOT-A "] })
    ).toThrow("surrounding whitespace");
  });

  it("keeps old/new package revisions and item revisions separate while aggregating common UI dimensions", async () => {
    const catalog = createTabletCatalog();
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(backing, catalog);

    await inventory.stock.receive({
      operationId: "receive-old-boxes",
      occurredAtEpochMs: time0,
      to: { itemId: "item-a", placementNodeId: "store", lotId: "old-lot" },
      amount: packageAmount(2, "item-a-box-20-v1"),
      itemRevisionId: "item-a-v1",
    });
    await inventory.stock.receive({
      operationId: "receive-new-box",
      occurredAtEpochMs: time1,
      to: {
        itemId: "item-a",
        placementNodeId: "store",
        lotId: "new-lot",
        statusId: "usable",
      },
      amount: packageAmount(1, "item-a-box-24-v1"),
      itemRevisionId: "item-a-v2",
    });
    await inventory.stock.receive({
      operationId: "receive-new-loose",
      occurredAtEpochMs: time2,
      to: {
        itemId: "item-a",
        placementNodeId: "store",
        lotId: "new-lot",
        statusId: "usable",
      },
      amount: stockAmount("3", "piece"),
      itemRevisionId: "item-a-v2",
    });

    const summary = await inventory.read.summary(
      inventoryStockSelector("item-a", { placementNodeIds: ["store"] })
    );
    expect(
      summary.revisions.map((revision) => revision.itemRevisionId)
    ).toEqual(["item-a-v1", "item-a-v2"]);
    expect(
      summary.revisions.map((revision) => primaryMinor(revision.total))
    ).toEqual([40, 27]);

    const current = summary.revisions[1];
    if (current === undefined)
      throw new Error("Current item revision summary disappeared.");
    expect(
      current.byLot.map((bucket) => [
        bucket.valueId,
        primaryMinor(bucket.measurements),
      ])
    ).toEqual([["new-lot", 27]]);
    expect(
      current.byPackagingRevision.map((bucket) => [
        bucket.valueId ?? "loose",
        primaryMinor(bucket.measurements),
      ])
    ).toEqual([
      ["item-a-box-24-v1", 24],
      ["loose", 3],
    ]);
    expect(
      current.byStatus.map((bucket) => [
        bucket.valueId,
        primaryMinor(bucket.measurements),
      ])
    ).toEqual([["usable", 27]]);
    expect(
      current.byPlacementNode.map((bucket) => [
        bucket.valueId,
        primaryMinor(bucket.measurements),
      ])
    ).toEqual([["store", 27]]);
    /** A native index may return the same selected rows in a different physical order. */
    const selector = inventoryStockSelector("item-a", { placementNodeIds: ["store"] });
    const world = await backing.readWorld();
    const canonical = summarizeInventoryStock({ catalog, projection: world.projection, selector });
    const segment = await backing.readPositionSegment();
    const rows = await segment.queryPositions(selector);
    if (rows === undefined || rows.length !== 3) throw new Error("Expected all three summary positions.");
    const reversedRows = [...rows].reverse();
    const query = vi.fn(segment.queryPositions).mockReturnValue(reversedRows);
    const readSegment = vi.spyOn(backing, "readPositionSegment").mockReturnValue({
      ...segment,
      /** Preserve every published reader capability while changing only valid selected-row order. */
      queryPositions: query,
    });
    const readWorld = vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("Unexpected whole-world summary read."));
    try {
      expect(await inventory.read.summary(selector)).toEqual(canonical);
      expect(query).toHaveBeenCalledTimes(1);
      expect(readWorld).not.toHaveBeenCalled();
      expect(reversedRows).toEqual([...rows].reverse());
    } finally {
      readSegment.mockRestore();
      readWorld.mockRestore();
    }
  });

  it("reports signed net, positive physical stock, and deficit separately", async () => {
    const inventory = createTestInventory(
      undefined,
      undefined,
      undefined,
      InventoryDeficitPolicy.Record
    );
    await inventory.stock.issue({
      operationId: "read-model-record-deficit",
      occurredAtEpochMs: time0,
      from: {
        itemId: "item-a",
        placementNodeId: "store",
        lotId: "__untracked__",
      },
      amount: stockAmount("5", "piece"),
    });
    await inventory.stock.receive({
      operationId: "read-model-positive-lot",
      occurredAtEpochMs: time1,
      to: { itemId: "item-a", placementNodeId: "store", lotId: "POSITIVE" },
      amount: stockAmount("10", "piece"),
    });

    const summary = await inventory.read.summary(
      inventoryStockSelector("item-a", { placementNodeIds: ["store"] })
    );
    const revision = summary.revisions[0];
    if (revision === undefined) throw new Error("Missing deficit revision.");
    expect(primaryMinor(revision.total)).toBe(5);
    expect(primaryMinor(revision.physicalOnHand)).toBe(10);
    expect(primaryMinor(revision.deficit)).toBe(5);
    expect(
      revision.byLot.map((bucket) => [
        bucket.valueId,
        primaryMinor(bucket.measurements),
      ])
    ).toEqual([
      // Read-model output uses locale-independent UTF-16 code-unit identity ordering.
      ["POSITIVE", 10],
      ["__untracked__", -5],
    ]);
  });

  it("finds committed events by operation identity without application-side index traversal", async () => {
    const inventory = createTestInventory();
    const received = await inventory.stock.receive({
      operationId: "read-event-by-operation",
      occurredAtEpochMs: time0,
      to: { itemId: "item-a", placementNodeId: "store" },
      amount: stockAmount("1", "piece"),
    });
    const world = await inventory.read.world();
    expect(
      findInventoryEventByOperationId(
        world.projection,
        "read-event-by-operation"
      )
    ).toEqual(received.event);
    expect(
      findInventoryEventByOperationId(world.projection, "missing-operation")
    ).toBeUndefined();
    expect(() =>
      findInventoryEventByOperationId(
        {
          ...world.projection,
          eventIdByOperationId: {
            ...world.projection.eventIdByOperationId,
            broken: "missing-event",
          },
        },
        "broken"
      )
    ).toThrow("references missing event");
    expect(() =>
      findInventoryEventByOperationId(
        {
          ...world.projection,
          eventIdByOperationId: {
            ...world.projection.eventIdByOperationId,
            mismatched: received.event.eventId,
          },
        },
        "mismatched"
      )
    ).toThrow("points to event for");
  });

  it("lists exact retained package revisions instead of treating a human unit word as identity", async () => {
    const inventory = createTestInventory();
    const all = await inventory.read.packagingRevisions({ itemId: "item-a" });
    expect(
      all.map((packaging) => [packaging.packageUnit, packaging.revisionId])
    ).toEqual([
      ["box", "item-a-box-20-v1"],
      ["box", "item-a-box-24-v1"],
    ]);

    const current = await inventory.read.packagingRevisions({
      itemId: "item-a",
      itemRevisionId: "item-a-v2",
    });
    expect(current.map((packaging) => packaging.revisionId)).toEqual([
      "item-a-box-24-v1",
    ]);
  });

  it("returns a schema-correct zero summary for an active revision with no matching physical stock", async () => {
    const inventory = createTestInventory();
    const summary = await inventory.read.summary(
      inventoryStockSelector("item-a", { placementNodeIds: ["empty-store"] })
    );
    expect(summary.revisions).toHaveLength(1);
    const revision = summary.revisions[0];
    if (revision === undefined) throw new Error("Missing zero-stock revision.");
    expect(revision.itemRevisionId).toBe("item-a-v2");
    expect(primaryMinor(revision.total)).toBe(0);
    expect(revision.positions).toEqual([]);
  });
});


/** Summary and topology reads whose supported native route must never exhaust into a full world. */
type NativeSummaryReadKind = "collection" | "fungibility" | "summary" | "positions" | "parent" | "children" | "ancestry";

/** Common physical dimensions shared by all members in the native summary fixture. */
const nativeSummaryScope = {
  /** Include the room and its descendants, excluding otherwise matching stock outside it. */
  withinPlacementNodeIds: ["native-room"],
  /** Keep ownership independent of placement and retained item-revision membership. */
  ownerIds: ["clinic"],
};

/** Exercise the existing public read contract without replacing its semantic aggregation. */
function readNativeSummaryFixture(kind: NativeSummaryReadKind, inventory: ReturnType<typeof createInventoryOnce>) {
  switch (kind) {
    case "collection": return inventory.collections.summary({ collectionRevisionId: "native-collection-v1", scope: nativeSummaryScope });
    case "fungibility": return inventory.fungibility.summary({ fungibilityRevisionId: "native-pool-v1", scope: nativeSummaryScope });
    case "summary": return inventory.read.summary(inventoryStockSelector("native-shared", { ...nativeSummaryScope, itemRevisionIds: ["native-shared-v1"] }));
    case "positions": return inventory.read.positions(inventoryStockSelector("native-shared", { ...nativeSummaryScope, itemRevisionIds: ["native-shared-v1"] }));
    case "parent": return inventory.read.placementParent("native-alpha");
    case "children": return inventory.read.placementChildren("native-room");
    case "ancestry": return inventory.read.placementAncestry("native-alpha");
  }
}

/** Publish nested exact membership, a newer active revision, a zero member, and signed scoped stock. */
async function nativeSummaryFixture() {
  const old = defineScalarInventoryItem({ itemId: "native-shared", revisionId: "native-shared-v1", axisId: "pieces", unit: "piece" });
  const active = defineScalarInventoryItem({ itemId: "native-shared", revisionId: "native-shared-v2", axisId: "pieces", unit: "piece" });
  const member = defineScalarInventoryItem({ itemId: "native-member", revisionId: "native-member-v1", axisId: "pieces", unit: "piece" });
  const zero = defineScalarInventoryItem({ itemId: "native-zero", revisionId: "native-zero-v1", axisId: "pieces", unit: "piece" });
  const cold = defineScalarInventoryItem({ itemId: "native-cold", revisionId: "native-cold-v1", axisId: "pieces", unit: "piece" });
  const catalog = defineInventoryCatalog({
    /** Retain both generations and the independent nonmember alongside the exact members. */
    itemRevisions: [old, active, member, zero, cold],
    /** Current item activation must not replace the nested collection's historical membership. */
    activeItemRevisionIds: { [old.itemId]: active.revisionId, [member.itemId]: member.revisionId, [zero.itemId]: zero.revisionId, [cold.itemId]: cold.revisionId },
    /** Freeze nested exact membership and the scalar conversion used by the read model. */
    collectionRevisions: [{
      /** Stable top-level collection requested by the public reader. */
      collectionId: "native-collection",
      /** Exact retained collection whose membership supplies the expected totals. */
      revisionId: "native-collection-v1",
      /** Include the historical nested member, an independent member, and a zero-balance member. */
      members: [
        { kind: InventoryCollectionMemberKind.CollectionRevision, revisionId: "native-nested-v1" },
        { kind: InventoryCollectionMemberKind.ItemRevision, revisionId: member.revisionId },
        { kind: InventoryCollectionMemberKind.ItemRevision, revisionId: zero.revisionId },
      ],
      /** The collection's one-to-one rollup distinguishes it from the pool's member conversion below. */
      rollups: [{
        /** Exact scalar rollup selected in the returned collection summary. */
        rollupId: "pieces",
        /** Shared counting axis across all retained members. */
        basisAxisId: "pieces",
        /** Keep quantities in pieces without introducing a different unit conversion. */
        basisUnit: unitCode("piece"),
        /** Preserve signed and zero contributions for all three exact member revisions. */
        members: [old, member, zero].map(
          /** Each retained item contributes one piece for each physical piece. */
          (item) => ({
            /** Resolve the exact retained revision, including native-shared-v1. */
            itemRevisionId: item.revisionId,
            /** Read the declared primary counting axis. */
            measurementAxisId: "pieces",
            /** One physical member piece is the conversion denominator. */
            memberQuantity: parseQuantity("1", "piece"),
            /** The collection numerator stays one, unlike the fungibility member's two below. */
            rollupQuantity: parseQuantity("1", "piece"),
          })),
      }],
    }, {
      /** Stable nested collection containing the shared item's historical form. */
      collectionId: "native-nested",
      /** Parent membership names this exact collection revision. */
      revisionId: "native-nested-v1",
      /** Select retained native-shared-v1 even while native-shared-v2 is active. */
      members: [{ kind: InventoryCollectionMemberKind.ItemRevision, revisionId: old.revisionId }],
    }],
    /** Active pointers select each declared collection without rewriting their exact members. */
    activeCollectionRevisionIds: { "native-collection": "native-collection-v1", "native-nested": "native-nested-v1" },
    /** Mutual fungibility reuses the same exact members with a distinct contribution for member. */
    fungibilityRevisions: [defineScalarInventoryFungibilityPool({
      /** Stable pool requested by the public reader. */
      poolId: "native-pool",
      /** Exact retained pool defining these conversion ratios. */
      revisionId: "native-pool-v1",
      /** Pool equivalence is separate from each item's physical counting axis. */
      basisAxisId: "equivalent",
      /** Report the converted aggregate in piece-equivalents. */
      basisUnit: "piece",
      /** The independent member contributes two pool pieces per physical piece; old and zero remain one-to-one. */
      members: [{ item: old }, { item: member, poolQuantity: "2" }, { item: zero }],
    })],
    /** Select this exact pool for active-pool reads. */
    activeFungibilityRevisionIds: { "native-pool": "native-pool-v1" },
  });
  const backing = createInMemoryInventoryDurableStorage();
  const writer = createInventoryOnce({ catalog, storage: backing, clock: clockAt(time2), deficitPolicy: InventoryDeficitPolicy.Record });
  for (const nodeId of ["native-alpha", "native-zeta", "native-debt"]) {
    await writer.placement.move({ operationId: `place-${nodeId}`, nodeId, into: "native-room", occurredAtEpochMs: time0 });
  }
  /** Vary exact revision, physical placement, and owner independently; quantity is the authored piece count. */
  const receipts = [
    {
      /** Exact retained item revision selected for this receipt. */
      item: old,
      /** Physical placement tested against the shared ancestry scope. */
      node: "native-alpha",
      /** Ownership tested independently of placement and revision. */
      owner: "clinic",
      /** Authored decimal count in the common piece unit. */
      quantity: "3",
    },
    { item: old, node: "native-zeta", owner: "clinic", quantity: "2" },
    { item: old, node: "native-alpha", owner: "elsewhere", quantity: "70" },
    { item: active, node: "native-alpha", owner: "clinic", quantity: "50" },
    { item: member, node: "native-zeta", owner: "clinic", quantity: "4" },
    { item: member, node: "native-outside", owner: "clinic", quantity: "80" },
    { item: cold, node: "native-room", owner: "clinic", quantity: "100" },
  ];
  for (const [index, row] of receipts.entries()) {
    await writer.stock.receive({ operationId: `native-receipt-${index}`, occurredAtEpochMs: time0,
      to: { itemId: row.item.itemId, placementNodeId: row.node, ownerId: row.owner }, itemRevisionId: row.item.revisionId,
      amount: stockAmount(row.quantity, "piece") });
  }
  await writer.stock.issue({ operationId: "native-deficit", occurredAtEpochMs: time1,
    from: { itemId: member.itemId, placementNodeId: "native-debt", ownerId: "clinic" }, amount: stockAmount("1", "piece") });
  return {
    /** Real published storage reused by native and capability-absent readers. */
    backing,
    /** Deliberate writer used to interleave actual accepted publications in race controls. */
    writer,
    /** Reopened reader proves that configured full catalogue objects are unnecessary. */
    native: createInventoryOnce({ storage: backing, clock: clockAt(time2) }),
    /** Current canonical fallback reads the same accepted physical and catalogue truth. */
    canonical: createInventoryOnce({ storage: canonicalForwardingStorage(backing), clock: clockAt(time2) }),
  };
}

describe("native selected summary acquisition and read contention", () => {
  it.each([false, true])("passes the accepted world revision with the captured rows after real publication contention (catalogue peer=%s)", async (cataloguePeer) => {
    const { backing, writer, canonical } = await nativeSummaryFixture();
    const selector = inventoryStockSelector("native-member", { ...nativeSummaryScope, itemRevisionIds: ["native-member-v1"] });
    /** This active pointer's value changes, so returning the discarded lookup is observable. */
    const replacement = defineScalarInventoryItem({
      /** Preserve the existing stable item. */
      itemId: "native-member",
      /** Publish a distinct immutable definition during the acquisition. */
      revisionId: "native-member-v2",
      /** Keep measurement semantics unchanged while testing catalogue selection. */
      axisId: "pieces",
      /** The historical selected rows remain measured in pieces. */
      unit: "piece",
    });
    const beforeHead = await backing.readSegmentedStockHead();
    const original = await writer.catalog.activeItem("native-member");
    expect(original.revisionId).toBe("native-member-v1");
    let changed = false;
    let callbackCalls = 0;
    const world = vi.fn(async () => { throw new Error("Shared selected acquisition requested the whole world."); });
    const reader = new Proxy(backing, {
      /** Publish stock, with or without a catalogue change, after the first captured rows. */
      get(target, property, receiver) {
        if (property === "readWorld") return world;
        if (property === "readPositionSegment") return () => {
          const segment = target.readPositionSegment();
          return { ...segment,
            /** Interleave one real publication before completing the first selector read. */
            queryPositions: async (selected: Parameters<typeof segment.queryPositions>[0]) => {
              const rows = await segment.queryPositions(selected);
              if (!changed) {
                changed = true;
                if (cataloguePeer) {
                  await writer.catalog.extend({
                    /** One real publication changes the prepared active pointer. */
                    operationId: "native-callback-catalogue",
                    /** Retain the fixture's ordinary publication time. */
                    occurredAtEpochMs: time2,
                    /** Keep historical v1 while selecting the newly published v2. */
                    extension: {
                      /** The new active pointer resolves this exact item definition. */
                      itemRevisions: [replacement],
                      /** Change the same stable item used by the callback. */
                      activeItemRevisionIds: { "native-member": replacement.revisionId },
                    },
                  });
                }
                await writer.stock.receive({
                  /** A distinct real receipt changes the selected historical rows too. */
                  operationId: "native-callback-revision",
                  /** Match the fixture's later physical occurrence. */
                  occurredAtEpochMs: time2,
                  /** Keep the receipt inside the selected hierarchy and owner. */
                  to: { itemId: "native-member", placementNodeId: "native-zeta", ownerId: "clinic" },
                  /** Exact historical stock remains v1 after the active pointer changes. */
                  itemRevisionId: "native-member-v1",
                  /** Add an independently visible physical change to the accepted rows. */
                  amount: stockAmount("3", "piece"),
                });
              }
              return rows;
            },
          };
        };
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const accepted = await readInventoryScopedPositionSelection({
      storage: reader,
      catalogKeys: [{ kind: InventoryCatalogRecordKind.ActiveItem, id: "native-member" }],
      /** This consumer requests one exact retained revision in the shared hierarchy scope. */
      selectorsForCatalog: () => [selector],
      /** Keep the accepted catalogue, physical rows, and publication revision together for the consumer. */
      read: (catalog, positionsForSelector, worldRevision) => {
        callbackCalls += 1;
        return {
          /** The accepted active definition must come from the same later catalogue capture. */
          item: catalog.activeItem("native-member"),
          /** Keep the independently selected historical rows from that accepted publication. */
          positions: positionsForSelector(selector),
          /** Tie the callback result to the shared accepted world cut. */
          worldRevision,
        };
      },
    });
    expect(changed).toBe(true);
    expect(callbackCalls).toBe(1);
    expect(accepted?.worldRevision).toBe((await backing.readSegmentedStockHead()).worldRevision);
    expect(accepted?.worldRevision).toBeGreaterThan(beforeHead.worldRevision);
    const afterHead = await backing.readSegmentedStockHead();
    if (cataloguePeer) expect(afterHead.catalogRoot).not.toBe(beforeHead.catalogRoot);
    else expect(afterHead.catalogRoot).toBe(beforeHead.catalogRoot);
    expect(accepted?.positions).toEqual(await canonical.read.positions(selector));
    expect(accepted?.item).toEqual(cataloguePeer ? replacement : original);
    expect(world).not.toHaveBeenCalled();
  });

  it("preserves an unplaced native parent result without a whole-world fallback", async () => {
    const { backing, native } = await nativeSummaryFixture();
    const world = vi.spyOn(backing, "readWorld").mockImplementation(async () => {
      throw new Error("An unplaced native parent requested the whole world.");
    });
    try {
      expect(await native.read.placementParent("native-room")).toBeUndefined();
      expect(world).not.toHaveBeenCalled();
    } finally {
      world.mockRestore();
    }
  });

  it.each(["collection", "fungibility"] as const)("matches signed hierarchical %s summaries with zero members and bounded catalogue reads", async (kind) => {
    const { backing, native, canonical } = await nativeSummaryFixture();
    const expected = await readNativeSummaryFixture(kind, canonical);
    const segment = backing.readPositionSegment();
    const query = vi.fn((selector: Parameters<typeof segment.queryPositions>[0]) => {
      const rows = segment.queryPositions(selector);
      return rows === undefined ? undefined : [...rows].reverse();
    });
    const readSegment = vi.spyOn(backing, "readPositionSegment").mockReturnValue({ ...segment, queryPositions: query });
    const world = vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("Native member summary reconstructed the whole world."));
    const keys = vi.spyOn(backing, "readInventoryCatalogRecords");
    const indexes = vi.spyOn(backing, "queryInventoryCatalogRecords");
    const claims = vi.spyOn(backing, "readSegmentedStockPool").mockImplementation(() => { throw new Error("Physical summaries must not read claim pools."); });
    try {
      if (kind === "collection") {
        /** Use this one typed collection result for both parity and exact-total assertions. */
        const summary = await native.collections.summary({ collectionRevisionId: "native-collection-v1", scope: nativeSummaryScope });
        expect(summary).toEqual(expected);
        expect(summary.rollups[0]?.total).toEqual(parseQuantity("8", "piece"));
        expect(summary.rollups[0]?.physicalTotal).toEqual(parseQuantity("9", "piece"));
        expect(summary.rollups[0]?.deficitTotal).toEqual(parseQuantity("1", "piece"));
        expect(summary.members.find((member) => member.itemRevisionId === "native-zero-v1")?.physical.positions).toEqual([]);
      } else {
        /** Use this one typed fungibility result for both parity and exact-total assertions. */
        const summary = await native.fungibility.summary({ fungibilityRevisionId: "native-pool-v1", scope: nativeSummaryScope });
        expect(summary).toEqual(expected);
        expect(summary.total).toEqual(parseQuantity("11", "piece"));
        expect(summary.physicalTotal).toEqual(parseQuantity("13", "piece"));
        expect(summary.deficitTotal).toEqual(parseQuantity("2", "piece"));
        expect(summary.members.find((member) => member.member.itemRevisionId === "native-zero-v1")?.memberQuantity)
          .toEqual(parseQuantity("0", "piece"));
      }
      expect(query).toHaveBeenCalledTimes(3);
      expect(query.mock.calls.map(
        /** Reject any extra inactive or unrelated revision after the expected first entry. */
        ([selector]) => selector.itemRevisionIds,
      ).sort()).toEqual([["native-member-v1"], ["native-shared-v1"], ["native-zero-v1"]]);
      expect(keys.mock.calls.flatMap(([input]) => input.keys).some((key) => key.id === "native-cold-v1" || key.id === "native-shared-v2")).toBe(false);
      expect(indexes).not.toHaveBeenCalled();
      expect(claims).not.toHaveBeenCalled();
      expect(world).not.toHaveBeenCalled();
    } finally {
      readSegment.mockRestore(); world.mockRestore(); keys.mockRestore(); indexes.mockRestore(); claims.mockRestore();
    }
  });

  it.each(["collection", "fungibility", "summary", "positions"] as const)("retries the complete %s read after actual catalogue, stock, and hierarchy publication", async (kind) => {
    const { backing, writer, canonical } = await nativeSummaryFixture();
    const before = await readNativeSummaryFixture(kind, canonical);
    const beforeHead = await backing.readSegmentedStockHead();
    const catalogReads = vi.fn(backing.readInventoryCatalogRecords.bind(backing));
    let changed = false;
    const world = vi.fn(async () => { throw new Error("A contended selected read fell through to the whole world."); });
    const reader = new Proxy(backing, {
      /** Preserve the real adapter while publishing after its first captured selector result. */
      get(target, property, receiver) {
        if (property === "readWorld") return world;
        if (property === "readInventoryCatalogRecords") return catalogReads;
        // The snapshot must use this same instrumented reader to race the real publication.
        if (property === "withInventoryReadSnapshot") return target.withInventoryReadSnapshot;
        if (property === "readPositionSegment") return () => {
          const segment = target.readPositionSegment();
          return { ...segment,
            /** Return real old rows once, then force catalogue and physical acquisition to restart together. */
            queryPositions: async (selector: Parameters<typeof segment.queryPositions>[0]) => {
              const rows = await segment.queryPositions(selector);
              if (!changed) {
                changed = true;
                const added = defineScalarInventoryItem({ itemId: "native-race-cold", revisionId: "native-race-cold-v1", axisId: "pieces", unit: "piece" });
                await writer.catalog.extend({ operationId: "native-race-definition", occurredAtEpochMs: time2,
                  extension: { itemRevisions: [added], activeItemRevisionIds: { [added.itemId]: added.revisionId } } });
                await writer.stock.receive({ operationId: "native-race-stock", occurredAtEpochMs: time2,
                  to: { itemId: "native-shared", placementNodeId: "native-zeta", ownerId: "clinic" },
                  itemRevisionId: "native-shared-v1", amount: stockAmount("3", "piece") });
                await writer.placement.move({ operationId: "native-race-topology", occurredAtEpochMs: time2,
                  nodeId: "native-alpha", into: "native-outside" });
              }
              return rows;
            },
          };
        };
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const result = await readNativeSummaryFixture(kind, createInventoryOnce({ storage: reader, clock: clockAt(time2) }));
    const afterHead = await backing.readSegmentedStockHead();
    expect(afterHead.catalogRoot).not.toBe(beforeHead.catalogRoot);
    if (kind !== "positions") {
      /** Every selected definition from the discarded attempt must be acquired under the accepted root. */
      const originalKeys = catalogReads.mock.calls.flatMap(
        /** Retain only exact keys requested before the genuine catalogue publication. */
        ([request]) => request.catalogRoot === beforeHead.catalogRoot ? request.keys : []);
      expect(originalKeys.length).toBeGreaterThan(0);
      for (const key of originalKeys) {
        expect(catalogReads).toHaveBeenCalledWith(expect.objectContaining({
          catalogRoot: afterHead.catalogRoot, keys: expect.arrayContaining([key]),
        }));
      }
    }
    expect(result).toEqual(await readNativeSummaryFixture(kind, canonical));
    expect(result).not.toEqual(before);
    expect(changed).toBe(true);
    expect(world).not.toHaveBeenCalled();
  });

  it.each([
    ...(["collection", "fungibility", "summary", "positions", "parent", "children", "ancestry"] as const).map(
      /** Exercise supported values across every read route. */
      (kind) => ({ kind, decline: false })),
    ...(["collection", "fungibility", "summary", "positions"] as const).map(
      /** An unstable decline must not masquerade as a coherent unsupported selector. */
      (kind) => ({ kind, decline: true })),
  ])("rejects exhausted $kind publication contention without a whole-world fallback (decline=$decline)", async ({ kind, decline }) => {
    const { backing, writer } = await nativeSummaryFixture();
    /** Count captured attempts independently of multiple member queries in one attempt. */
    let attempts = 0;
    let publications = 0;
    /** Change real topology after each queried value so every bounded attempt spans publications. */
    const publish = async () => {
      publications += 1;
      await writer.placement.move({ operationId: `native-contention-${publications}`, occurredAtEpochMs: time2,
        nodeId: "native-alpha", into: publications % 2 === 1 ? "native-outside" : "native-room" });
    };
    const world = vi.fn(async () => { throw new Error("Contention used a whole-world fallback."); });
    const reader = new Proxy(backing, {
      /** Return ordinary readers whose selected value races one genuine publication. */
      get(target, property, receiver) {
        // Exercise the individual segment retry owner, including its three-attempt limit.
        if (property === "withInventoryReadSnapshot") return undefined;
        if (property === "readWorld") return world;
        if (property === "readPositionSegment") return () => {
          const segment = target.readPositionSegment();
          /** A captured segment counts once even when its summary contains several member selectors. */
          let queried = false;
          return { ...segment,
            /** A supported selector keeps returning real signed rows while publication prevents a stable fence. */
            queryPositions: async (selector: Parameters<typeof segment.queryPositions>[0]) => {
              if (!queried) {
                queried = true;
                attempts += 1;
              }
              const rows = await segment.queryPositions(selector);
              await publish();
              return decline ? undefined : rows;
            },
          };
        };
        // Copy the frozen read surface before overriding its methods; preserve the real published readers.
        if (property === "readPlacementSegment") return () => new Proxy({ ...target.readPlacementSegment() }, {
          /** Interleave only the requested topology method and keep every other capability intact. */
          get(segment, method, segmentReceiver) {
            if (kind === "parent" && method === "parentNodeId") return async (nodeId: string) => {
              attempts += 1;
              const value = await segment.parentNodeId(nodeId); await publish(); return value;
            };
            if (kind === "children" && method === "childNodeIds") return async (nodeId: string) => {
              attempts += 1;
              const value = await segment.childNodeIds(nodeId); await publish(); return value;
            };
            if (kind === "ancestry" && method === "ancestry") return async (nodeId: string) => {
              attempts += 1;
              const value = await segment.ancestry(nodeId); await publish(); return value;
            };
            const value = Reflect.get(segment, method, segmentReceiver);
            return typeof value === "function" ? value.bind(segment) : value;
          },
        });
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await expect(readNativeSummaryFixture(kind, createInventoryOnce({ storage: reader, clock: clockAt(time2) })))
      .rejects.toThrow("could not capture one published revision after 3 attempts");
    expect(attempts).toBe(3);
    if (kind === "parent" || kind === "children" || kind === "ancestry") {
      expect(publications).toBe(3);
    } else {
      expect(publications).toBeGreaterThanOrEqual(attempts);
    }
    expect(world).not.toHaveBeenCalled();
  });

  it.each(["collection", "fungibility", "summary"] as const)("uses canonical %s facts after a coherent unsupported selector decline", async (kind) => {
    const { backing, canonical } = await nativeSummaryFixture();
    const expected = await readNativeSummaryFixture(kind, canonical);
    const segment = backing.readPositionSegment();
    /** This conforming direct-only index explicitly declines hierarchy selection. */
    const query = vi.fn((selector: Parameters<typeof segment.queryPositions>[0]) =>
      selector.withinPlacementNodeIds === undefined ? segment.queryPositions(selector) : undefined);
    const world = vi.fn(backing.readWorld.bind(backing));
    const storage = {
      ...canonicalForwardingStorage(backing),
      readWorld: world,
      readSegmentedStockHead: backing.readSegmentedStockHead.bind(backing),
      readInventoryCatalogRecords: backing.readInventoryCatalogRecords.bind(backing),
      queryInventoryCatalogRecords: backing.queryInventoryCatalogRecords.bind(backing),
      /** Keep a real direct index whose unsupported selector is distinct from an empty result. */
      readPositionSegment: () => ({ ...segment, queryPositions: query }),
    };
    const reader = createInventoryOnce({ storage, clock: clockAt(time2) });
    expect(await readNativeSummaryFixture(kind, reader)).toEqual(expected);
    expect(query).toHaveBeenCalledTimes(1);
    expect(world).toHaveBeenCalledTimes(1);

    query.mockClear();
    world.mockClear();
    world.mockRejectedValue(new Error("A supported empty summary requested the whole world."));
    const emptySelector = inventoryStockSelector("native-zero");
    expect(await reader.read.summary(emptySelector)).toEqual(await canonical.read.summary(emptySelector));
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(emptySelector);
    expect(world).not.toHaveBeenCalled();
  });

  it.each([false, true])("reads scoped availability with a pool-only adapter (explicit revisions: %s)", async (explicitRevisions) => {
    const { backing, canonical, writer } = await nativeSummaryFixture();
    await writer.stock.receive({ operationId: "pool-only-outside", occurredAtEpochMs: time1,
      to: { itemId: "native-shared", placementNodeId: "native-outside", ownerId: "clinic" },
      itemRevisionId: "native-shared-v1", amount: stockAmount("1", "piece") });
    const selector = inventoryStockSelector("native-shared", {
      ...nativeSummaryScope,
      ...(explicitRevisions ? { itemRevisionIds: ["native-shared-v1"] } : {}),
    });
    const expected = await canonical.read.scoped({ selector, atEpochMs: time2 });
    const world = vi.fn(backing.readWorld.bind(backing));
    const pool = vi.fn(backing.readSegmentedStockPool.bind(backing));
    const storage = {
      ...canonicalForwardingStorage(backing),
      readWorld: world,
      readSegmentedStockHead: backing.readSegmentedStockHead.bind(backing),
      readInventoryCatalogRecords: backing.readInventoryCatalogRecords.bind(backing),
      queryInventoryCatalogRecords: backing.queryInventoryCatalogRecords.bind(backing),
      readSegmentedStockPool: pool,
    };
    if (explicitRevisions) world.mockRejectedValue(new Error("An explicit revision required no position discovery."));
    const reader = createInventoryOnce({ storage, clock: clockAt(time2) });
    const actual = await reader.read.scoped({ selector, atEpochMs: time2 });
    expect(actual).toEqual(expected);
    expect(actual.revisions.flatMap((revision) => revision.positions.map(
      /** An otherwise matching owner/revision outside the selected room must remain excluded. */
      ({ position }) => position.key.placementNodeId,
    ))).not.toContain("native-outside");
    if (explicitRevisions) {
      expect(pool).toHaveBeenCalledTimes(1);
      expect(pool).toHaveBeenCalledWith(expect.objectContaining({
        itemRevisionId: "native-shared-v1",
        selector: expect.objectContaining({
          itemId: "native-shared", itemRevisionIds: ["native-shared-v1"], withinPlacementNodeIds: ["native-room"],
        }),
      }));
      expect(world).not.toHaveBeenCalled();
    } else {
      expect(pool).toHaveBeenCalledTimes(1);
      expect(world).not.toHaveBeenCalled();
    }
  });

  it("uses the canonical projection after a coherent native position selector decline", async () => {
    const { backing, canonical } = await nativeSummaryFixture();
    const expected = await readNativeSummaryFixture("positions", canonical);
    expect(expected).toHaveLength(2);
    const segment = backing.readPositionSegment();
    /** This direct-only reader supports exact selection and explicitly declines ancestry selection. */
    const query = vi.fn((selector: Parameters<typeof segment.queryPositions>[0]) =>
      selector.withinPlacementNodeIds === undefined ? segment.queryPositions(selector) : undefined);
    const world = vi.fn(backing.readWorld.bind(backing));
    const storage = {
      ...canonicalForwardingStorage(backing),
      /** Retain the base adapter's complete projection for a coherent selector decline. */
      readWorld: world,
      /** Expose the optional direct-position capability without placement ancestry. */
      readPositionSegment: () => ({
        ...segment,
        /** Preserve undefined for unsupported ancestry and [] for a supported empty selection. */
        queryPositions: query,
      }),
    };
    const reader = createInventoryOnce({ storage, clock: clockAt(time2) });
    expect(await readNativeSummaryFixture("positions", reader)).toEqual(expected);
    expect(query).toHaveBeenCalledTimes(1);
    expect(world).toHaveBeenCalledTimes(1);

    world.mockClear();
    query.mockClear();
    world.mockRejectedValue(new Error("A supported empty position selection requested the whole world."));
    expect(await reader.read.positions(inventoryStockSelector("native-zero"))).toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(inventoryStockSelector("native-zero"));
    expect(world).not.toHaveBeenCalled();
  });

  it.each(["collection", "fungibility", "summary", "positions", "parent", "children", "ancestry"] as const)("preserves canonical %s reads when optional capabilities are absent", async (kind) => {
    const { backing, native, canonical } = await nativeSummaryFixture();
    const readWorld = backing.readWorld.bind(backing);
    const world = vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("Native summary used the canonical world route."));
    try {
      const actual = await readNativeSummaryFixture(kind, native);
      expect(world).not.toHaveBeenCalled();
      world.mockImplementation(readWorld);
      expect(actual).toEqual(await readNativeSummaryFixture(kind, canonical));
      expect(world).toHaveBeenCalledTimes(1);
    } finally {
      world.mockRestore();
    }
  });
});
