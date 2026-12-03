import { describe, expect, it, vi } from "vitest";
import {
  InventoryAllocationMethod,
  InventoryDeficitPolicy,
  InventoryEventKind,
  InventoryReservationFeasibilityStatus,
  InventoryReservationStatus,
  createInventoryOnce,
  defineScalarInventoryItem,
  extendInventoryCatalog,
  packageAmount,
  parseQuantity,
  stockAmount,
} from "../src/index.js";
import {
  applyInventoryMigrationPlan,
  defineInventoryMigration,
  dryRunInventoryMigration,
} from "../src/migrations-api.js";
import {
  createInventoryPlacementEvent,
  defineInventoryEvent,
  inventoryCatalogSnapshot,
  inventoryEventIntentFingerprint,
} from "../src/kernel.js";
import { createInMemoryInventoryDurableStorage, InventoryDurableOperationState, type InventoryDurableStorage, type InventorySegmentedStockPlanningCapability, type InventorySegmentedPositionReader } from "../src/storage-api.js";
import {
  canonicalForwardingStorage,
  clockAt,
  createTabletCatalog,
  createTestInventory,
  loosePosition,
  time0,
  time1,
  time2,
  time3,
} from "./test-fixtures.js";

/** Machine-audited bounded operation-family trace identities. */
export const FORMAL_IMPLEMENTATION_TRACE_IDS = [
  "TRACE-PLACEMENT-COMMAND-ATOMIC",
] as const;

it.each(["unplacement", "independent routes"])("publishes %s through the native stock commit hook", /** The first commit must complete its durable operation before replay. */ async (route) => {
  const storage = createInMemoryInventoryDurableStorage();
  const catalog = createTabletCatalog();
  const inventory = createTestInventory(storage, catalog);
  await inventory.placement.move({
    operationId: "place-before-unplace", occurredAtEpochMs: time0,
    nodeId: "child", into: "parent",
  });
  await inventory.placement.move({
    operationId: "place-independent-child", occurredAtEpochMs: time0,
    nodeId: "other-child", into: "other-parent",
  });
  const before = storage.readSegmentedStockHead();
  const beforePositions = storage.readPositionSegment().materialize();
  const unplacement = createInventoryPlacementEvent({
    catalog, operationId: "unplace-child", occurredAtEpochMs: time1,
    nodeId: "child", fromParentNodeId: "parent",
  });
  const event = route === "unplacement" ? unplacement : defineInventoryEvent({
    catalog,
    event: {
      ...unplacement, eventId: "independent-moves", operationId: "independent-moves",
      placementChanges: [
        { nodeId: "child", fromParentNodeId: "parent", toParentNodeId: "next-parent" },
        { nodeId: "other-child", fromParentNodeId: "other-parent", toParentNodeId: "next-other-parent" },
      ],
    },
  });
  const command = {
    /** Definitions captured with the placement facts; all three fences must still agree at publication. */
    catalogRoot: before.catalogRoot,
    /** Durable identity and semantic fingerprint distinguish replay from changed intent. */
    operationId: event.operationId,
    intentFingerprint: inventoryEventIntentFingerprint(event),
    /** Durable record time is independent of the event's physical occurrence time. */
    recordedAtEpochMs: time2,
    /** Publication and journal fences reject a plan made from an older placement cut. */
    expectedWorldRevision: before.worldRevision,
    expectedRecordSequence: before.recordSequence,
    /** Preserve normal stock admission even though this event only changes placement. */
    deficitPolicy: InventoryDeficitPolicy.Reject,
    /** Complete semantic placement change retained for staged publication and repair. */
    event,
  };
  const readWorld = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
    throw new Error("Native placement publication requested the whole world.");
  });
  try {
    const committed = await storage.commitSegmentedStockEvent(command);
    expect(committed).toMatchObject({
      replayed: false, worldRevision: before.worldRevision + 1,
      event: { placementChanges: event.placementChanges, recordSequence: before.recordSequence + 1 },
    });
    expect(storage.readSegmentedStockHead()).toEqual({
      ...before, worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1,
    });
    expect(storage.readPositionSegment().materialize()).toEqual(beforePositions);
    expect(storage.readPlacementSegment().parentNodeId("child")).toBe(
      route === "unplacement" ? undefined : "next-parent",
    );
    expect(storage.readPlacementSegment().parentNodeId("other-child")).toBe(
      route === "unplacement" ? "other-parent" : "next-other-parent",
    );
    expect(await storage.readOperation(event.operationId)).toMatchObject({
      state: InventoryDurableOperationState.Completed,
      event: committed?.event, receipt: { worldRevision: before.worldRevision + 1 },
    });
    const published = storage.readSegmentedStockHead();
    expect(await storage.commitSegmentedStockEvent(command)).toEqual({ ...committed, replayed: true });
    const changed = defineInventoryEvent({ catalog, event: { ...event, reason: "Changed retained placement." } });
    await expect(storage.commitSegmentedStockEvent({
      ...command, event: changed, intentFingerprint: inventoryEventIntentFingerprint(changed),
    })).rejects.toThrow("changed intent");
    expect(storage.readSegmentedStockHead()).toEqual(published);
    expect(readWorld).not.toHaveBeenCalled();
  } finally {
    readWorld.mockRestore();
  }
  expect((await storage.readWorld()).projection.placement).toEqual(storage.readPlacementSegment().materialize());
});

it("nests one sibling through native publication without moving the other edge", /** Require the first sibling commit to finish topology and its durable operation. */ async () => {
  const storage = createInMemoryInventoryDurableStorage();
  const catalog = createTabletCatalog();
  const inventory = createTestInventory(storage, catalog);
  for (const nodeId of ["child", "sibling"]) {
    await inventory.placement.move({
      operationId: "place-" + nodeId, occurredAtEpochMs: time0, nodeId, into: "parent",
    });
  }
  /** Direct stock remains owned by the child while only its parent edge changes. */
  await inventory.stock.receive({
    operationId: "seed-nested-child", occurredAtEpochMs: time0,
    to: loosePosition("child"), amount: stockAmount("3", "piece"),
  });
  const before = storage.readSegmentedStockHead();
  const beforePositions = storage.readPositionSegment().materialize();
  const event = createInventoryPlacementEvent({
    catalog, operationId: "nest-child", occurredAtEpochMs: time1,
    nodeId: "child", fromParentNodeId: "parent", toParentNodeId: "sibling",
  });
  const command = {
    /** Definitions captured with the placement facts; all three fences must still agree at publication. */
    catalogRoot: before.catalogRoot,
    /** Durable identity and semantic fingerprint distinguish replay from changed intent. */
    operationId: event.operationId,
    intentFingerprint: inventoryEventIntentFingerprint(event),
    /** Durable record time is independent of the event's physical occurrence time. */
    recordedAtEpochMs: time2,
    /** Publication and journal fences reject a plan made from an older placement cut. */
    expectedWorldRevision: before.worldRevision,
    expectedRecordSequence: before.recordSequence,
    /** Preserve normal stock admission even though this event only changes placement. */
    deficitPolicy: InventoryDeficitPolicy.Reject,
    /** Complete semantic placement change retained for staged publication and repair. */
    event,
  };
  const readWorld = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
    throw new Error("Native sibling publication requested the whole world.");
  });
  try {
    const committed = await storage.commitSegmentedStockEvent(command);
    expect(committed).toMatchObject({
      replayed: false, worldRevision: before.worldRevision + 1,
      event: { placementChanges: event.placementChanges, recordSequence: before.recordSequence + 1 },
    });
    expect(await inventory.read.placementAncestry("child")).toEqual(["child", "sibling", "parent"]);
    expect(storage.readPlacementSegment().parentNodeId("sibling")).toBe("parent");
    expect(storage.readSegmentedStockHead()).toEqual({
      ...before, worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1,
    });
    expect(storage.readPositionSegment().materialize()).toEqual(beforePositions);
    expect((await inventory.read.positions({ itemId: "item-a" }))
      .map((row) => [row.key, row.measurements.primary.quantity])).toEqual([
      [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "child" }, parseQuantity("3", "piece")],
    ]);
    expect(await storage.readOperation(event.operationId)).toMatchObject({
      state: InventoryDurableOperationState.Completed,
      event: committed?.event, receipt: { worldRevision: before.worldRevision + 1 },
    });
    const published = storage.readSegmentedStockHead();
    expect(await storage.commitSegmentedStockEvent(command)).toEqual({ ...committed, replayed: true });
    expect(storage.readSegmentedStockHead()).toEqual(published);
    expect(readWorld).not.toHaveBeenCalled();
  } finally {
    readWorld.mockRestore();
  }
  expect((await storage.readWorld()).projection.placement).toEqual(storage.readPlacementSegment().materialize());
});

it("replays a contents move published between the operation lookup and head read", async () => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createTestInventory(storage);
  await inventory.stock.receive({
    operationId: "receive-contents-race", occurredAtEpochMs: time0,
    to: loosePosition("source"), amount: stockAmount("1", "piece"),
  });
  const command = {
    operationId: "contents-race", occurredAtEpochMs: time1, nodeId: "source", into: "destination",
  };
  const baseline = storage.readSegmentedStockHead();
  const readOperation = storage.readOperation.bind(storage);
  vi.spyOn(storage, "readOperation").mockImplementationOnce(async (operationId) => {
    const prior = await readOperation(operationId);
    // The one-shot mock is already consumed, so the nested move uses the real lookup.
    await inventory.placement.moveContents(command);
    // Return the captured miss so the outer call must discover the winner after this lookup.
    return prior;
  });
  const readWorld = vi.spyOn(storage, "readWorld");
  const replay = await inventory.placement.moveContents(command);
  expect(replay.replayed).toBe(true);
  expect(replay.receipt.worldRevision).toBe(baseline.worldRevision + 1);
  expect(storage.readSegmentedStockHead().worldRevision).toBe(baseline.worldRevision + 1);
  expect(readWorld).not.toHaveBeenCalled();
});

it("publishes direct stock, standalone children, and embodied children at one native fence", async () => {
  const storage = createInMemoryInventoryDurableStorage();
  // A failpoint routes reference writes through the canonical staged coordinator.
  const canonicalStorage = createInMemoryInventoryDurableStorage({ failpoint: () => undefined });
  const catalog = createHeterogeneousPlacementCatalog();
  const native = createTestInventory(storage, catalog);
  const canonical = createTestInventory(canonicalStorage, catalog);
  for (const inventory of [native, canonical]) {
    await inventory.stock.receive({
      operationId: "receive-composite", occurredAtEpochMs: time0,
      to: loosePosition("source"), amount: stockAmount("3", "piece"),
    });
    await inventory.stock.individualize({
      operationId: "individualize-composite", occurredAtEpochMs: time1,
      from: loosePosition("source"), amount: stockAmount("1", "piece"),
      serialId: "case", asPlacementNode: { acceptsPlacement: true },
    });
    await inventory.stock.receive({
      operationId: "stock-below-composite", occurredAtEpochMs: time1,
      to: { itemId: "item-b", placementNodeId: "case" }, amount: stockAmount("1", "piece"),
    });
    await inventory.placement.move({
      operationId: "independent-composite-child", occurredAtEpochMs: time1, nodeId: "standalone", into: "source",
    });
  }
  const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
  const before = storage.readSegmentedStockHead();
  const direct = storage.readSegmentedDirectContents({
    sourceNodeId: "source", destinationNodeId: "destination",
  });
  expect(direct.positions).toHaveLength(2);
  expect(direct.children).toMatchObject([{ nodeId: "case", embodiedPosition: { key: { serialId: "case" } } }, { nodeId: "standalone" }]);
  const metadata = { placementAuditReference: "placement audit reference" };
  const input = {
    operationId: "empty-composite", occurredAtEpochMs: time2, nodeId: "source", into: "destination", metadata,
  };
  await expect(native.placement.moveContents({ ...input, into: "case" })).rejects.toThrow("descendants");
  const publish = storage.commitSegmentedStockEvent.bind(storage);
  const write = vi.spyOn(storage, "commitSegmentedStockEvent");
  write.mockRejectedValueOnce(new Error("before composite publish"));
  await expect(native.placement.moveContents(input)).rejects.toThrow("before composite publish");
  expect(storage.readSegmentedStockHead()).toEqual(before);
  expect(await native.read.placementAncestry("case")).toEqual(["case", "source"]);
  expect(await native.read.placementAncestry("standalone")).toEqual(["standalone", "source"]);
  expect(await native.read.positions({ itemId: "item-a", placementNodeIds: ["source"] }))
    .toEqual(direct.positions);
  expect(await native.read.positions({ itemId: "item-a", placementNodeIds: ["destination"] })).toEqual([]);
  write.mockImplementationOnce(async (plan) => {
    await publish(plan);
    throw new Error("after composite publish");
  });
  await expect(native.placement.moveContents(input)).rejects.toThrow("after composite publish");
  const result = await createTestInventory(storage, catalog).placement.moveContents(input);
  expect(result).toEqual({ ...await canonical.placement.moveContents(input), replayed: true });
  expect(result.event.metadata).toMatchObject(metadata);
  expect(result.receipt.worldRevision).toBe(before.worldRevision + 1);
  expect(await native.read.placementAncestry("case")).toEqual(["case", "destination"]);
  expect(await native.read.placementAncestry("standalone")).toEqual(["standalone", "destination"]);
  const nativePlacement = storage.readPlacementSegment();
  const canonicalPlacement = canonicalStorage.readPlacementSegment();
  expect(await nativePlacement.childNodeIds("source")).toEqual(await canonicalPlacement.childNodeIds("source"));
  expect(await nativePlacement.childNodeIds("destination")).toEqual(await canonicalPlacement.childNodeIds("destination"));
  expect(await nativePlacement.contentRoot()).toEqual(await canonicalPlacement.contentRoot());
  expect(await native.read.positions({ itemId: "item-b", placementNodeIds: ["case"] })).toHaveLength(1);
  expect(await native.read.positions({ itemId: "item-a", placementNodeIds: ["source"] })).toEqual([]);
  const destinationRows = await native.read.positions({ itemId: "item-a", placementNodeIds: ["destination"] });
  expect(destinationRows).toHaveLength(2);
  expect(destinationRows.find((row) => row.key.serialId === undefined)?.measurements.primary.quantity)
    .toEqual(parseQuantity("2", "piece"));
  expect(destinationRows.find((row) => row.key.serialId === "case")?.measurements.primary.quantity)
    .toEqual(parseQuantity("1", "piece"));
  expect(readWorld).not.toHaveBeenCalled();
  readWorld.mockRestore();
  expect(await native.read.world()).toEqual(await canonical.read.world());
});

it("reconciles a subtree count after an edge-only contents move on both storage paths", async () => {
  const catalog = createTabletCatalog();
  const storage = createInMemoryInventoryDurableStorage();
  const canonicalStorage = createInMemoryInventoryDurableStorage({ failpoint: () => undefined });
  const native = createTestInventory(storage, catalog);
  const canonical = createTestInventory(canonicalStorage, catalog);
  for (const inventory of [native, canonical]) {
    await inventory.stock.receive({
      operationId: "receive-beneath-count-cart", occurredAtEpochMs: time0,
      to: loosePosition("child"), amount: stockAmount("2", "piece"),
    });
    await inventory.placement.move({
      operationId: "park-count-cart-child", occurredAtEpochMs: time0, nodeId: "child", into: "source",
    });
    await inventory.counts.start({
      operationId: "start-source-subtree-count", countId: "source-count", startedAtEpochMs: time1,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["source"] },
    });
  }

  const command = { operationId: "move-after-count-start", occurredAtEpochMs: time2, nodeId: "source", into: "destination" };
  const readWorld = vi.spyOn(storage, "readWorld");
  const moved = await native.placement.moveContents(command);
  expect(moved).toEqual(await canonical.placement.moveContents(command));
  expect(moved.event.stockEffects).toEqual([]);
  expect(readWorld).not.toHaveBeenCalled();
  readWorld.mockRestore();

  for (const inventory of [native, canonical]) {
    await inventory.counts.observe({
      operationId: "observe-empty-source-subtree", countId: "source-count", observedAtEpochMs: time2,
      observations: [],
    });
    const reconciled = await inventory.counts.reconcile({
      operationId: "reconcile-empty-source-subtree", countId: "source-count", completedAtEpochMs: time3,
    });
    expect(reconciled.event).toBeUndefined();
    expect(await inventory.read.placementAncestry("child")).toEqual(["child", "destination"]);
    const childPositions = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["child"] });
    expect(childPositions.map((position) => position.measurements.primary.quantity)).toEqual([parseQuantity("2", "piece")]);
  }
  expect(await native.read.world()).toEqual(await canonical.read.world());
});

it.each([
  { move: "node", deficit: "1", error: "is not positive after its event" },
  { move: "contents", deficit: "1", error: "is not positive after its event" },
  { move: "node", deficit: "0.5", error: "must represent exactly one primary resource" },
  { move: "contents", deficit: "0.5", error: "must represent exactly one primary resource" },
])("keeps an embodied edge and serial unchanged after a $move move into a $deficit deficit", async ({ move, deficit, error }) => {
  const catalog = createTabletCatalog();
  for (const storage of [
    createInMemoryInventoryDurableStorage(),
    createInMemoryInventoryDurableStorage({ failpoint: () => undefined }),
  ]) {
    const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
    const amount = stockAmount("1", "piece");
    await inventory.stock.issue({
      operationId: "serial-destination-deficit", occurredAtEpochMs: time0,
      from: loosePosition("destination", { serialId: "deficit-case" }), amount: stockAmount(deficit, "piece"),
    });
    await inventory.stock.receive({
      operationId: "receive-deficit-case", occurredAtEpochMs: time0,
      to: loosePosition("source"), amount,
    });
    await inventory.stock.individualize({
      operationId: "embody-deficit-case", occurredAtEpochMs: time1,
      from: loosePosition("source"), amount, serialId: "deficit-case",
      asPlacementNode: { acceptsPlacement: true },
    });
    if (move === "contents") {
      await inventory.stock.receive({
        operationId: "receive-mixed-loose", occurredAtEpochMs: time1, to: loosePosition("source"),
        amount: stockAmount("2", "piece"),
      });
      await inventory.placement.move({
        operationId: "attach-mixed-sibling", occurredAtEpochMs: time1, nodeId: "standalone-sibling", into: "source",
      });
    }
    const before = await inventory.read.world();
    const beforeStock = storage.readSegmentedStockHead();
    const beforeRows = storage.readPositionSegment().materialize();
    const command = {
      operationId: "move-into-serial-deficit", occurredAtEpochMs: time2,
      nodeId: move === "node" ? "deficit-case" : "source", into: "destination",
    };
    await expect(move === "node" ? inventory.placement.move(command) : inventory.placement.moveContents(command))
      .rejects.toThrow(error);
    expect(await inventory.read.placementAncestry("deficit-case")).toEqual(["deficit-case", "source"]);
    if (move === "contents") {
      expect(await inventory.read.placementAncestry("standalone-sibling")).toEqual(["standalone-sibling", "source"]);
      const looseRows = (await inventory.read.positions({ itemId: "item-a" })).filter(({ key }) => key.serialId === undefined);
      expect(looseRows.map(({ key }) => key.placementNodeId)).toEqual(["source"]);
      expect(looseRows.map(({ measurements }) => measurements.primary.quantity)).toEqual([parseQuantity("2", "piece")]);
    }
    expect(await storage.readOperation(command.operationId)).toBeUndefined();
    expect(await inventory.read.world()).toEqual(before);
    expect(storage.readSegmentedStockHead()).toEqual(beforeStock);
    expect(storage.readPositionSegment().materialize()).toEqual(beforeRows);
  }
});

/** Node use-by after opening but before the later test authority time. */
const shortUseBy = 1787563800000;
/** Corrected node use-by later than all test authority times. */
const longUseBy = 1798761600000;
/** Source lot expiry later than the short placement-specific use-by. */
const lotExpiryEpochMs = 1830297600000;

/** Add a second item so subtree tests prove heterogeneous stock remains exact. */
function createHeterogeneousPlacementCatalog() {
  const catalog = createTabletCatalog();
  const instrument = defineScalarInventoryItem({
    itemId: "item-b",
    revisionId: "item-b-v1",
    unit: "piece",
    axisId: "pieces",
  });
  return extendInventoryCatalog({
    catalog,
    itemRevisions: [instrument],
    activeItemRevisionIds: { "item-b": instrument.revisionId },
  });
}

/** Return current scalar item-a stock anchored directly at one exact node. */
async function quantityAtNode(
  inventory: ReturnType<typeof createTestInventory>,
  nodeId: string
): Promise<number> {
  const positions = await inventory.read.positions({
    itemId: "item-a",
    placementNodeIds: [nodeId],
  });
  let total = 0;
  for (const position of positions) {
    total += position.measurements.primary.quantity.amountMinor;
  }
  return total;
}

describe("generic placement topology", () => {
  it("keeps stock-bearing placement moveContents during correction history replay", async () => {
    const inventory = createTestInventory();
    const receipt = await inventory.stock.receive({
      operationId: "correction-move-contents-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("CART"),
      amount: stockAmount("2", "piece"),
      placementNode: { category: "cart", acceptsPlacement: true },
    });
    const moved = await inventory.placement.moveContents({
      operationId: "correction-move-contents-empty-cart",
      occurredAtEpochMs: time1,
      nodeId: "CART",
      into: "ROOM",
    });
    expect(moved.event.kind).toBe(InventoryEventKind.Placement);
    expect(moved.event.stockEffects).toHaveLength(2);
    expect(moved.event.placementChanges).toEqual([]);

    const corrected = await inventory.stock.correct({
      operationId: "correction-move-contents-recount",
      occurredAtEpochMs: time2,
      correctsEventId: receipt.event.eventId,
      reason: "The initial cart receipt had three pieces, not two.",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: time0,
          to: loosePosition("CART"),
          amount: stockAmount("3", "piece"),
        }),
    });
    expect(corrected.event.kind).toBe(InventoryEventKind.Correction);
    expect(await quantityAtNode(inventory, "CART")).toBe(1);
    expect(await quantityAtNode(inventory, "ROOM")).toBe(2);
    expect((await inventory.read.world()).projection.lastRecordSequence).toBe(3);
  });

  /** Live carrier edges in one ordinary transfer must be checked against its completed forest. */
  it.each([false, true])("reconciles live carrier parents as one final forest (generic middle=%s)", async (genericMiddle) => {
    const inventory = createTestInventory(undefined, createHeterogeneousPlacementCatalog());
    const one = stockAmount("1", "piece");
    const outer = { itemId: "item-a", serialId: "outer", placementNodeId: "bay" };
    await inventory.stock.receive({
      operationId: "receive-outer-carrier", occurredAtEpochMs: time0, to: outer, amount: one,
    });
    await inventory.placement.define({
      operationId: "define-outer-carrier", occurredAtEpochMs: time0, nodeId: "0-outer",
      placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "outer" } },
    });
    if (genericMiddle) {
      await inventory.placement.move({
        operationId: "place-generic-middle", occurredAtEpochMs: time0, nodeId: "middle", into: "0-outer",
      });
    }
    const inner = {
      itemId: "item-a", serialId: "inner", placementNodeId: genericMiddle ? "middle" : "0-outer",
    };
    await inventory.stock.receive({
      operationId: "receive-inner-carrier", occurredAtEpochMs: time0, to: inner, amount: one,
    });
    await inventory.placement.define({
      operationId: "define-inner-carrier", occurredAtEpochMs: time0, nodeId: "z-inner",
      placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "inner" } },
    });

    const before = await inventory.read.world();
    const command = {
      operationId: "reorient-live-carriers", occurredAtEpochMs: time1,
      lines: [
        { from: inner, toPlacementNodeId: "bay", amount: one },
        { from: outer, toPlacementNodeId: "z-inner", amount: one },
      ],
    };
    const moved = await inventory.stock.transferMany(command);
    expect(moved.event.kind).toBe(InventoryEventKind.Transfer);
    expect(await inventory.read.placementAncestry("z-inner")).toEqual(["z-inner", "bay"]);
    expect(await inventory.read.placementAncestry("0-outer")).toEqual(["0-outer", "z-inner", "bay"]);
    if (genericMiddle) {
      expect(await inventory.read.placementAncestry("middle")).toEqual(["middle", "0-outer", "z-inner", "bay"]);
    }
    const positions = await inventory.read.positions({ itemId: "item-a" });
    expect(positions.find((row) => row.key.serialId === "inner")?.key.placementNodeId).toBe("bay");
    expect(positions.find((row) => row.key.serialId === "outer")?.key.placementNodeId).toBe("z-inner");
    expect(positions.map((row) => row.measurements.primary.quantity)).toEqual([
      parseQuantity("1", "piece"), parseQuantity("1", "piece"),
    ]);
    const after = await inventory.read.world();
    expect(after.revision).toBe(before.revision + 1);
    const retry = await inventory.stock.transferMany(command);
    expect(retry.replayed).toBe(true);
    expect(retry.event).toEqual(moved.event);
    expect(await inventory.read.world()).toEqual(after);
  });

  it.each([false, true])("restores the original embodiment after a corrected replacement retired (canonical=%s)", /** The same metadata root may supersede its own retirement without reviving the depleted replacement. */ async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    await inventory.stock.receiveMany({
      operationId: "rebind-receive", occurredAtEpochMs: time0,
      lines: [
        { to: loosePosition("original-store", { serialId: "ORIGINAL" }), amount: stockAmount("1", "piece") },
        { to: loosePosition("replacement-store", { serialId: "REPLACEMENT" }), amount: stockAmount("1", "piece") },
      ],
    });
    const root = await inventory.placement.define({
      operationId: "rebind-root", occurredAtEpochMs: time0 + 1, nodeId: "REBIND-NODE",
      placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "ORIGINAL" } },
    });
    await inventory.stock.issue({
      operationId: "rebind-deplete", occurredAtEpochMs: time1,
      from: loosePosition("replacement-store", { serialId: "REPLACEMENT" }), amount: stockAmount("1", "piece"),
    });
    const retired = await inventory.placement.correct({
      operationId: "rebind-retire", occurredAtEpochMs: time2, nodeId: "REBIND-NODE",
      placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "REPLACEMENT" } },
      reason: "Correct the recorded serial to the resource depleted later.",
    });
    expect(retired.event.placementChanges).toEqual([]);
    expect((await inventory.read.placementNode("REBIND-NODE"))?.retiredByEventId).toBe(retired.event.eventId);
    expect(await inventory.read.placementAncestry("REBIND-NODE")).toEqual(["REBIND-NODE"]);
    const input = {
      operationId: "rebind-restore", occurredAtEpochMs: time3, nodeId: "REBIND-NODE",
      placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "ORIGINAL" } },
      reason: "Restore the verified original serial on the same retained root.",
    };
    const restored = await inventory.placement.correct(input);
    expect(restored.event.correction).toMatchObject({
      correctsEventId: root.event.eventId, supersedesCorrectionEventId: retired.event.eventId,
    });
    expect(await inventory.read.placementNode("REBIND-NODE")).toEqual({
      rootEventId: root.event.eventId, assertedByEventId: restored.event.eventId,
      definition: { nodeId: "REBIND-NODE", ...input.placementNode },
    });
    expect(await inventory.read.placementAncestry("REBIND-NODE")).toEqual(["REBIND-NODE", "original-store"]);
    expect(await backing.readSegmentedEmbodimentNodeId({ itemId: "item-a", serialId: "ORIGINAL" })).toBe("REBIND-NODE");
    expect(await backing.readSegmentedEmbodimentNodeId({ itemId: "item-a", serialId: "REPLACEMENT" })).toBeUndefined();
    const rows = await inventory.read.positions({ itemId: "item-a" });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key).toEqual({ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "original-store", serialId: "ORIGINAL" });
    expect(rows[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
    const completed = backing.readSegmentedStockHead();
    expect(await inventory.placement.correct(input)).toEqual({ ...restored, replayed: true });
    expect(backing.readSegmentedStockHead()).toEqual(completed);
  });

  it.each([false, true])("replaces an earlier correction-owned retired incarnation through the same metadata root (canonical=%s)", /** Later same-root replacements release obsolete bindings and independently determine their next lifetime. */ async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, undefined, clockAt(time3 + 3));
    await inventory.stock.receiveMany({
      operationId: "retired-chain-receive", occurredAtEpochMs: time0,
      lines: [
        { to: loosePosition("chain-live", { serialId: "CHAIN-LIVE" }), amount: stockAmount("1", "piece") },
        { to: loosePosition("chain-first", { serialId: "CHAIN-FIRST" }), amount: stockAmount("1", "piece") },
        { to: loosePosition("chain-next", { serialId: "CHAIN-NEXT" }), amount: stockAmount("1", "piece") },
      ],
    });
    const root = await inventory.placement.define({
      operationId: "retired-chain-root", occurredAtEpochMs: time0 + 1, nodeId: "CHAIN-NODE",
      placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "CHAIN-LIVE" } },
    });
    for (const [serialId, placementNodeId] of [["CHAIN-FIRST", "chain-first"], ["CHAIN-NEXT", "chain-next"]]) {
      if (serialId === undefined || placementNodeId === undefined) throw new Error("The retired-incarnation fixture needs both serial and placement.");
      await inventory.stock.issue({ operationId: `retired-chain-issue-${serialId}`, occurredAtEpochMs: time1,
        from: loosePosition(placementNodeId, { serialId }), amount: stockAmount("1", "piece") });
    }
    const first = await inventory.placement.correct({
      operationId: "retired-chain-first", occurredAtEpochMs: time2, nodeId: "CHAIN-NODE",
      placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "CHAIN-FIRST" } },
      reason: "The first recorded replacement was depleted later.",
    });
    const intermediate = await inventory.placement.correct({
      operationId: "retired-chain-intermediate", occurredAtEpochMs: time3, nodeId: "CHAIN-NODE",
      placementNode: { acceptsPlacement: false, embodiedBy: { itemId: "item-a", serialId: "CHAIN-FIRST" } },
      reason: "Correct admission metadata while preserving the retired serial.",
    });
    expect((await inventory.read.placementNode("CHAIN-NODE"))?.retiredByEventId).toBe(first.event.eventId);
    const replacement = await inventory.placement.correct({
      operationId: "retired-chain-next", occurredAtEpochMs: time3 + 1, nodeId: "CHAIN-NODE",
      placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "CHAIN-NEXT" } },
      reason: "Replace the earlier retired assertion with another historically live resource.",
    });
    expect(replacement.event.correction).toMatchObject({ correctsEventId: root.event.eventId, supersedesCorrectionEventId: intermediate.event.eventId });
    expect((await inventory.read.placementNode("CHAIN-NODE"))?.retiredByEventId).toBe(replacement.event.eventId);
    expect(await inventory.read.placementAncestry("CHAIN-NODE")).toEqual(["CHAIN-NODE"]);
    expect(await backing.readSegmentedEmbodimentNodeId({ itemId: "item-a", serialId: "CHAIN-FIRST" })).toBeUndefined();
    expect(await backing.readSegmentedEmbodimentNodeId({ itemId: "item-a", serialId: "CHAIN-NEXT" })).toBe("CHAIN-NODE");
    const generic = await inventory.placement.correct({
      operationId: "retired-chain-generic", occurredAtEpochMs: time3 + 2, nodeId: "CHAIN-NODE",
      placementNode: { acceptsPlacement: true }, reason: "Correct the root to an ordinary generic node.",
    });
    expect(await inventory.read.placementNode("CHAIN-NODE")).toEqual({
      rootEventId: root.event.eventId, assertedByEventId: generic.event.eventId,
      definition: { nodeId: "CHAIN-NODE", acceptsPlacement: true },
    });
    expect(await backing.readSegmentedEmbodimentNodeId({ itemId: "item-a", serialId: "CHAIN-NEXT" })).toBeUndefined();
    const rows = await inventory.read.positions({ itemId: "item-a" });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key).toEqual({ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "chain-live", serialId: "CHAIN-LIVE" });
    expect(rows[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
  });

  it.each([false, true].flatMap(
    /** Cover both publication routes with both supported prior metadata states. */
    (canonical) => ["new", "generic"].map(
      /** A corrected node may be absent or previously lack an embodiment. */
      (priorNode) => ({ canonical, priorNode }),
    ),
  ))("retires an embodiment first introduced by its historical correction (canonical=$canonical, prior=$priorNode)",
    /** Replay proves that the physical serial was live at the corrected cut and depleted later. */
    async ({ canonical, priorNode }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const nodeId = "CORRECTION-INTRODUCED";
      const originalNodeId = priorNode === "new" ? "ORIGINAL-GENERIC" : nodeId;
      await inventory.stock.receive({
        /** Establish a real serialized resource before the original metadata assertion. */
        operationId: "introduced-serial", occurredAtEpochMs: time0,
        to: loosePosition("introduced-origin", { serialId: "INTRODUCED-SERIAL" }), amount: stockAmount("1", "piece"),
      });
      const root = await inventory.placement.define({
        /** The retained root initially defines only ordinary generic metadata. */
        operationId: "introduced-root", occurredAtEpochMs: time0 + 1, nodeId: originalNodeId,
        placementNode: { acceptsPlacement: true },
      });
      await inventory.stock.issue({
        /** Real later depletion remains effective after correcting the earlier metadata. */
        operationId: "introduced-depletion", occurredAtEpochMs: time1,
        from: loosePosition("introduced-origin", { serialId: "INTRODUCED-SERIAL" }), amount: stockAmount("1", "piece"),
      });
      const before = backing.readSegmentedStockHead();
      await expect(inventory.placement.define({
        /** An ordinary current-time declaration still cannot embody the depleted resource. */
        operationId: "introduced-invalid-ordinary", occurredAtEpochMs: time2, nodeId: "INVALID-CURRENT-NODE",
        placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "INTRODUCED-SERIAL" } },
      })).rejects.toThrow("cannot be embodied");
      expect(backing.readSegmentedStockHead()).toEqual(before);
      expect(await backing.readOperation("introduced-invalid-ordinary")).toBeUndefined();
      expect(await inventory.read.placementNode("INVALID-CURRENT-NODE")).toBeUndefined();
      /** Planning reads alone cannot identify which publisher accepts the correction. */
      const world = vi.spyOn(backing, "readWorld");
      /** Observe the actual canonical admission after all setup and rejected declarations. */
      const canonicalBegin = vi.spyOn(backing, "begin");
      /** A native attempt may decline, but must not accept this historical correction. */
      const nativePublication = vi.spyOn(backing, "commitSegmentedStockEvent");
      try {
        const command: Parameters<typeof inventory.stock.correct>[0] = {
          /** Keep exact correction identity for the later retained replay. */
          operationId: "introduced-correction", occurredAtEpochMs: time2,
          correctsEventId: root.event.eventId, reason: "The earlier metadata described the physical serial.",
          /** Introduce the embodiment at its live historical cut with the existing public planner. */
          replaceWith: (plans) => plans.placementNodeMetadata({
            occurredAtEpochMs: time0 + 1, nodeId,
            placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "INTRODUCED-SERIAL" } },
          }),
        };
        const corrected = await inventory.stock.correct(command);
        /** Match the accepted canonical plan before any public follow-up reads can obscure attribution. */
        const acceptedIndex = canonicalBegin.mock.calls.findIndex(
          /** Ignore no other identity when selecting the correction's Begin result. */
          ([input]) => input.operationId === command.operationId,
        );
        const accepted = canonicalBegin.mock.results[acceptedIndex];
        expect(accepted?.type).toBe("return");
        if (accepted?.type !== "return") throw new Error("Expected canonical correction admission.");
        expect(await accepted.value).toMatchObject({
          /** This original correction creates its own retained plan. */
          created: true,
          /** The accepted plan belongs to this exact public correction. */
          operation: {
            /** Match the same durable identity returned by the public command. */
            operationId: command.operationId,
          },
        });
        for (const [index, [input]] of nativePublication.mock.calls.entries()) {
          if (input.operationId !== command.operationId) continue;
          const attempted = nativePublication.mock.results[index];
          expect(attempted?.type).toBe("return");
          if (attempted?.type === "return") expect(await attempted.value).toBeUndefined();
        }
        expect(world).toHaveBeenCalled();
        expect(corrected.event.correction?.correctsEventId).toBe(root.event.eventId);
        expect(await inventory.read.placementNode(nodeId)).toEqual({
          /** The original metadata root owns the assertion and the exact correction owns its retirement. */
          rootEventId: root.event.eventId, assertedByEventId: corrected.event.eventId, retiredByEventId: corrected.event.eventId,
          definition: { nodeId, acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "INTRODUCED-SERIAL" } },
        });
        expect(await backing.readSegmentedEmbodimentNodeId({ itemId: "item-a", serialId: "INTRODUCED-SERIAL" })).toBe(nodeId);
        expect(await inventory.read.placementAncestry(nodeId)).toEqual([nodeId]);
        expect(await inventory.read.positions({ itemId: "item-a" })).toEqual([]);
        if (priorNode === "new") expect(await inventory.read.placementNode(originalNodeId)).toBeUndefined();
        expect(await backing.readOperation(command.operationId)).toMatchObject({
          state: InventoryDurableOperationState.Completed, event: corrected.event,
          receipt: { worldRevision: before.worldRevision + 1 },
        });
        const completed = backing.readSegmentedStockHead();
        expect(completed).toEqual({ ...before, worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
        expect(await inventory.stock.correct(command)).toEqual({ ...corrected, replayed: true });
        expect(backing.readSegmentedStockHead()).toEqual(completed);
      } finally {
        nativePublication.mockRestore();
        canonicalBegin.mockRestore();
        world.mockRestore();
      }
    });

  it.each([false, true])("omits an empty embodied metadata assertion through its retained root (canonical=%s)", /** Metadata removal precedes explicit parent removal while the physical serial remains live. */ async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    await inventory.stock.receive({
      operationId: "omit-node-serial", occurredAtEpochMs: time0,
      to: loosePosition("omit-node-parent", { serialId: "OMIT-NODE" }), amount: stockAmount("1", "piece"),
    });
    const root = await inventory.placement.define({
      operationId: "omit-node-root", occurredAtEpochMs: time1, nodeId: "OMIT-NODE",
      placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "OMIT-NODE" } },
    });
    const corrected = await inventory.stock.correct({
      operationId: "omit-node-correction", occurredAtEpochMs: time2,
      correctsEventId: root.event.eventId, reason: "The physical resource was never an asserted storage node.",
      replaceWith: (plans) => plans.omit(),
    });
    expect(corrected.event.placementChanges).toEqual([{ nodeId: "OMIT-NODE", fromParentNodeId: "omit-node-parent" }]);
    expect(await inventory.read.placementNode("OMIT-NODE")).toBeUndefined();
    expect(await inventory.read.placementAncestry("OMIT-NODE")).toEqual(["OMIT-NODE"]);
    expect(await backing.readSegmentedEmbodimentNodeId({ itemId: "item-a", serialId: "OMIT-NODE" })).toBeUndefined();
    const rows = await inventory.read.positions({ itemId: "item-a" });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key.serialId).toBe("OMIT-NODE");
    expect(rows[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
  });

  it.each([false, true])("records a signed shortage at a closed node consistently (canonical=%s)", /** Record-policy debits share signed admission while a positive receipt still fails. */ async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, undefined, undefined, InventoryDeficitPolicy.Record);
    await inventory.placement.define({
      operationId: "closed-shortage-node", occurredAtEpochMs: time0, nodeId: "CLOSED-SHORTAGE",
      placementNode: { acceptsPlacement: false },
    });
    const nativeCommit = vi.spyOn(backing, "commitSegmentedStockEvent");
    const input = {
      operationId: "closed-shortage-debit", occurredAtEpochMs: time1,
      from: loosePosition("CLOSED-SHORTAGE"), amount: stockAmount("1", "piece"),
    };
    const issued = await inventory.stock.issue(input);
    expect(issued.event.kind).toBe(InventoryEventKind.Issue);
    expect(issued.event.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-1", "piece"));
    if (canonical) expect(nativeCommit).not.toHaveBeenCalled();
    else {
      expect(nativeCommit).toHaveBeenCalledTimes(1);
      expect(await nativeCommit.mock.results[0]?.value).toBeDefined();
    }
    const rows = await inventory.read.positions({ itemId: "item-a" });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.measurements.primary.quantity).toEqual(parseQuantity("-1", "piece"));
    const beforePositive = backing.readSegmentedStockHead();
    await expect(inventory.stock.receive({
      operationId: "closed-shortage-positive", occurredAtEpochMs: time2,
      to: loosePosition("CLOSED-SHORTAGE"), amount: stockAmount("1", "piece"),
    })).rejects.toThrow("does not accept stock");
    expect(backing.readSegmentedStockHead()).toEqual(beforePositive);
    expect(await backing.readOperation("closed-shortage-positive")).toBeUndefined();
    expect(await inventory.stock.issue(input)).toEqual({ ...issued, replayed: true });
    expect(backing.readSegmentedStockHead()).toEqual(beforePositive);
    nativeCommit.mockRestore();
  });

  it.each([false, true])("removes the parent when a corrected embodied node becomes generic (canonical=%s)", /** The replacement must remove the derived edge while preserving later contents. */ async (canonical) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage, createHeterogeneousPlacementCatalog());
    await inventory.stock.receive({
      operationId: "generic-serial", occurredAtEpochMs: time0,
      to: loosePosition("origin", { serialId: "generic-serial" }), amount: stockAmount("1", "piece"),
    });
    await inventory.placement.define({
      operationId: "generic-node", occurredAtEpochMs: time1, nodeId: "generic-node",
      placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "generic-serial" } },
    });
    expect(await inventory.read.placementAncestry("generic-node")).toEqual(["generic-node", "origin"]);
    await inventory.stock.receive({
      operationId: "generic-content", occurredAtEpochMs: time2,
      to: { itemId: "item-b", placementNodeId: "generic-node" }, amount: stockAmount("1", "piece"),
    });
    const corrected = await inventory.placement.correct({
      operationId: "generic-replace", occurredAtEpochMs: time3, nodeId: "generic-node",
      placementNode: { acceptsPlacement: true }, reason: "The node was generic.",
    });
    expect(corrected.event.placementChanges).toEqual([{ nodeId: "generic-node", fromParentNodeId: "origin" }]);
    expect(await inventory.read.placementAncestry("generic-node")).toEqual(["generic-node"]);
    expect(await inventory.read.positions({ itemId: "item-b", withinPlacementNodeIds: ["origin"] })).toEqual([]);
    const payload = await inventory.read.positions({ itemId: "item-b", placementNodeIds: ["generic-node"] });
    expect(payload).toHaveLength(1);
    expect(payload[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
    expect((await inventory.read.placementNode("generic-node"))?.definition.embodiedBy).toBeUndefined();
  });

  it.each([false, true])("allows a correction to empty and close its stock node (canonical=%s)", /** Negative correction effects may empty a closed node; later positive intake must still fail atomically. */ async (canonical) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
    const original = await inventory.stock.receive({
      operationId: "close-original", occurredAtEpochMs: time0,
      to: loosePosition("closed-node"), amount: stockAmount("1", "piece"),
      placementNode: { acceptsPlacement: true },
    });
    const corrected = await inventory.stock.correct({
      operationId: "close-replace", occurredAtEpochMs: time1,
      correctsEventId: original.event.eventId, reason: "The node was empty and closed.",
      /** Use the existing public replacement planner and original occurrence cut. */
      replaceWith: (plans) => plans.placementNodeMetadata({
        occurredAtEpochMs: time0, nodeId: "closed-node",
        placementNode: { acceptsPlacement: false },
      }),
    });
    expect(corrected.event.kind).toBe(InventoryEventKind.Correction);
    expect(await inventory.read.positions({ itemId: "item-a" })).toEqual([]);
    expect((await inventory.read.placementNode("closed-node"))?.definition.acceptsPlacement).toBe(false);
    const beforeRejectedIntake = await storage.readSegmentedStockHead();
    await expect(inventory.stock.receive({
      operationId: "close-rejected-intake", occurredAtEpochMs: time2,
      to: loosePosition("closed-node"), amount: stockAmount("1", "piece"),
    })).rejects.toThrow("accept");
    expect(await storage.readSegmentedStockHead()).toEqual(beforeRejectedIntake);
    expect(await storage.readOperation("close-rejected-intake")).toBeUndefined();
    expect(await inventory.read.positions({ itemId: "item-a" })).toEqual([]);
  });

  it("corrects an embodied serial transfer using its stock-derived placement parent", async () => {
    const inventory = createTestInventory(undefined, createHeterogeneousPlacementCatalog());
    await inventory.stock.receive({
      operationId: "embodied-correction-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("origin"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.stock.individualize({
      operationId: "embodied-correction-individualize",
      occurredAtEpochMs: time1,
      from: loosePosition("origin"),
      amount: stockAmount("1", "piece"),
      serialId: "CAB-CORRECT",
      asPlacementNode: { category: "cabinet", acceptsPlacement: true },
    });
    const source = {
      itemId: "item-a",
      serialId: "CAB-CORRECT",
      placementNodeId: "origin",
    };
    const root = await inventory.stock.transfer({
      operationId: "embodied-correction-wrong-room",
      occurredAtEpochMs: time2,
      from: source,
      toPlacementNodeId: "wrong-room",
      amount: stockAmount("1", "piece"),
    });
    expect(await inventory.read.placementAncestry("CAB-CORRECT")).toEqual([
      "CAB-CORRECT",
      "wrong-room",
    ]);

    // Later contents must remain anchored directly inside the cabinet even
    // when the cabinet's earlier movement is corrected.
    await inventory.stock.receive({
      operationId: "embodied-correction-receive-content",
      occurredAtEpochMs: time3,
      to: { itemId: "item-b", placementNodeId: "CAB-CORRECT" },
      amount: stockAmount("1", "piece"),
    });

    const correction = await inventory.stock.correct({
      operationId: "embodied-correction-actual-room",
      occurredAtEpochMs: time3,
      correctsEventId: root.event.eventId,
      reason: "The recorded room was not where the cabinet was moved.",
      replaceWith: (plans) =>
        plans.transfer({
          occurredAtEpochMs: time2,
          from: source,
          toPlacementNodeId: "actual-room",
          amount: stockAmount("1", "piece"),
        }),
    });
    expect(correction.event.kind).toBe(InventoryEventKind.Correction);
    expect(correction.event.placementChanges).toEqual([]);
    expect(
      (
        await inventory.read.positions({
          itemId: "item-a",
          serialIds: ["CAB-CORRECT"],
        })
      )[0]?.key.placementNodeId
    ).toBe("actual-room");
    expect(await inventory.read.placementAncestry("CAB-CORRECT")).toEqual([
      "CAB-CORRECT",
      "actual-room",
    ]);
    expect(
      (
        await inventory.read.positions({
          itemId: "item-b",
          placementNodeIds: ["CAB-CORRECT"],
        })
      )[0]?.measurements.primary.quantity.amountMinor
    ).toBe(1);
    expect((await inventory.read.world()).projection.lastRecordSequence).toBe(5);
  });

  it("individualizes, embodies, moves, empties, retires, and re-individualizes a physical cabinet", async () => {
    const catalog = createHeterogeneousPlacementCatalog();
    const inventory = createTestInventory(undefined, catalog);
    await inventory.stock.receiveMany({
      operationId: "receive-generic-cabinets-and-content",
      occurredAtEpochMs: time0,
      lines: [
        {
          to: loosePosition("store"),
          amount: stockAmount("20", "piece"),
        },
        {
          to: { itemId: "item-b", placementNodeId: "store" },
          amount: stockAmount("1", "piece"),
        },
      ],
    });
    await inventory.stock.individualize({
      operationId: "individualize-cabinet-17",
      occurredAtEpochMs: time1,
      from: loosePosition("store"),
      amount: stockAmount("1", "piece"),
      serialId: "CAB-17",
      asPlacementNode: {
        category: "cabinet",
        acceptsPlacement: true,
      },
    });
    expect(await quantityAtNode(inventory, "store")).toBe(20);
    const cabinet = (
      await inventory.read.positions({
        itemId: "item-a",
        serialIds: ["CAB-17"],
      })
    )[0];
    expect(cabinet?.key.placementNodeId).toBe("store");
    expect(await inventory.read.placementAncestry("CAB-17")).toEqual([
      "CAB-17",
      "store",
    ]);
    expect(
      (await inventory.read.placementNode("CAB-17"))?.definition.embodiedBy
    ).toEqual({ itemId: "item-a", serialId: "CAB-17" });

    await inventory.stock.transfer({
      operationId: "put-content-in-cabinet-17",
      occurredAtEpochMs: time1,
      from: { itemId: "item-b", placementNodeId: "store" },
      toPlacementNodeId: "CAB-17",
      amount: stockAmount("1", "piece"),
    });
    await inventory.placement.move({
      operationId: "put-shelf-in-cabinet-17",
      occurredAtEpochMs: time1,
      nodeId: "INNER-SHELF",
      into: "CAB-17",
    });
    await inventory.placement.move({
      operationId: "move-cabinet-17-to-room",
      occurredAtEpochMs: time2,
      nodeId: "CAB-17",
      into: "room",
      expectedParent: "store",
    });
    expect(
      (
        await inventory.read.positions({
          itemId: "item-a",
          serialIds: ["CAB-17"],
        })
      )[0]?.key.placementNodeId
    ).toBe("room");
    expect(
      (
        await inventory.read.positions({
          itemId: "item-b",
          placementNodeIds: ["CAB-17"],
        })
      )[0]?.key.placementNodeId
    ).toBe("CAB-17");
    expect(await inventory.read.placementAncestry("CAB-17")).toEqual([
      "CAB-17",
      "room",
    ]);

    await expect(
      inventory.stock.scrap({
        operationId: "reject-scrap-nonempty-cabinet-17",
        occurredAtEpochMs: time2,
        from: {
          itemId: "item-a",
          placementNodeId: "room",
          serialId: "CAB-17",
        },
        amount: stockAmount("1", "piece"),
        reason: "Broken cabinet",
      })
    ).rejects.toThrow("must be empty");
    const emptied = await inventory.placement.moveContents({
      operationId: "empty-cabinet-17",
      occurredAtEpochMs: time2,
      nodeId: "CAB-17",
      into: "room",
    });
    expect(emptied.event.kind).toBe(InventoryEventKind.Placement);
    expect(emptied.event.stockEffects).toHaveLength(2);
    expect(emptied.event.placementChanges).toEqual([
      {
        nodeId: "INNER-SHELF",
        fromParentNodeId: "CAB-17",
        toParentNodeId: "room",
      },
    ]);
    expect(
      (
        await inventory.read.positions({
          itemId: "item-b",
          placementNodeIds: ["room"],
        })
      )[0]?.key.placementNodeId
    ).toBe("room");
    expect(await inventory.read.placementAncestry("INNER-SHELF")).toEqual([
      "INNER-SHELF",
      "room",
    ]);
    await inventory.stock.scrap({
      operationId: "scrap-empty-cabinet-17",
      occurredAtEpochMs: time2,
      from: {
        itemId: "item-a",
        placementNodeId: "room",
        serialId: "CAB-17",
      },
      amount: stockAmount("1", "piece"),
      reason: "Broken cabinet",
    });
    expect(
      (await inventory.read.placementNode("CAB-17"))?.retiredByEventId
    ).toBeDefined();
    await expect(
      inventory.stock.transfer({
        operationId: "reject-stock-into-retired-cabinet-17",
        occurredAtEpochMs: time3,
        from: { itemId: "item-b", placementNodeId: "room" },
        toPlacementNodeId: "CAB-17",
        amount: stockAmount("1", "piece"),
      })
    ).rejects.toThrow("Retired placement node");

    await inventory.stock.individualize({
      operationId: "individualize-cabinet-18",
      occurredAtEpochMs: time2,
      from: loosePosition("store"),
      amount: stockAmount("1", "piece"),
      serialId: "CAB-18",
      asPlacementNode: { category: "cabinet" },
    });
    await inventory.stock.deindividualize({
      operationId: "deindividualize-cabinet-18",
      occurredAtEpochMs: time3,
      from: {
        itemId: "item-a",
        placementNodeId: "store",
        serialId: "CAB-18",
      },
      amount: stockAmount("1", "piece"),
    });
    expect(
      (await inventory.read.placementNode("CAB-18"))?.retiredByEventId
    ).toBeDefined();
    await inventory.stock.individualize({
      operationId: "reindividualize-cabinet-19",
      occurredAtEpochMs: time3,
      from: loosePosition("store"),
      amount: stockAmount("1", "piece"),
      serialId: "CAB-19",
      asPlacementNode: { category: "cabinet" },
    });
    expect(
      (
        await inventory.read.positions({
          itemId: "item-a",
          serialIds: ["CAB-19"],
        })
      )[0]?.key.placementNodeId
    ).toBe("store");
  });

  /** Keep a Record-policy deficit repairable while the embodied container exists. */
  it("blocks retirement of an embodied container with recorded direct deficit", async () => {
    const inventory = createTestInventory(
      undefined, createHeterogeneousPlacementCatalog(), undefined, InventoryDeficitPolicy.Record
    );
    await inventory.stock.receive({
      operationId: "deficit-cabinet-receive", occurredAtEpochMs: time0,
      to: loosePosition("store"), amount: stockAmount("1", "piece"),
    });
    await inventory.stock.individualize({
      operationId: "deficit-cabinet-individualize", occurredAtEpochMs: time1,
      from: loosePosition("store"), amount: stockAmount("1", "piece"),
      serialId: "CAB-DEFICIT",
      asPlacementNode: { category: "cabinet", acceptsPlacement: true },
    });
    await inventory.stock.issue({
      operationId: "deficit-cabinet-overissue", occurredAtEpochMs: time2,
      from: { itemId: "item-b", placementNodeId: "CAB-DEFICIT" },
      amount: stockAmount("3", "piece"),
    });
    const before = await inventory.read.positions({
      itemId: "item-b", placementNodeIds: ["CAB-DEFICIT"],
    });
    expect(before).toHaveLength(1);
    expect(before[0]?.measurements.primary.quantity.amountMinor).toBe(-3);

    await expect(inventory.stock.scrap({
      operationId: "deficit-cabinet-premature-scrap", occurredAtEpochMs: time2,
      from: loosePosition("store", { serialId: "CAB-DEFICIT" }),
      amount: stockAmount("1", "piece"), reason: "Remove occupied container",
    })).rejects.toThrow("must be empty");
    expect((await inventory.read.placementNode("CAB-DEFICIT"))?.retiredByEventId).toBeUndefined();

    await inventory.stock.receive({
      operationId: "deficit-cabinet-settle", occurredAtEpochMs: time3,
      to: { itemId: "item-b", placementNodeId: "CAB-DEFICIT" },
      amount: stockAmount("3", "piece"),
    });
    expect(await inventory.read.positions({
      itemId: "item-b", placementNodeIds: ["CAB-DEFICIT"],
    })).toEqual([]);
    await inventory.stock.scrap({
      operationId: "deficit-cabinet-retire-after-settlement",
      occurredAtEpochMs: time3,
      from: loosePosition("store", { serialId: "CAB-DEFICIT" }),
      amount: stockAmount("1", "piece"),
      reason: "Container emptied",
    });
    expect((await inventory.read.placementNode("CAB-DEFICIT"))?.retiredByEventId).toBeDefined();
  });

  it("revives one retired embodiment only by correcting its exact retirement event", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "receive-correction-cabinet",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.stock.individualize({
      operationId: "individualize-correction-cabinet",
      occurredAtEpochMs: time1,
      from: loosePosition("store"),
      amount: stockAmount("1", "piece"),
      serialId: "CAB-CORRECT",
      asPlacementNode: { category: "cabinet" },
    });
    const mistaken = await inventory.stock.scrap({
      operationId: "mistaken-scrap-correction-cabinet",
      occurredAtEpochMs: time2,
      from: {
        itemId: "item-a",
        placementNodeId: "store",
        serialId: "CAB-CORRECT",
      },
      amount: stockAmount("1", "piece"),
      reason: "Mistaken destruction assertion.",
    });
    expect(
      (await inventory.read.placementNode("CAB-CORRECT"))?.retiredByEventId
    ).toBe(mistaken.event.eventId);

    await inventory.stock.correct({
      operationId: "correct-mistaken-cabinet-scrap",
      occurredAtEpochMs: time3,
      correctsEventId: mistaken.event.eventId,
      reason: "Inspection proved the cabinet still exists.",
      replaceWith: (plans) => plans.omit(),
    });
    expect(
      (await inventory.read.placementNode("CAB-CORRECT"))?.retiredByEventId
    ).toBeUndefined();
    expect(
      (
        await inventory.read.positions({
          itemId: "item-a",
          serialIds: ["CAB-CORRECT"],
        })
      )[0]?.key.placementNodeId
    ).toBe("store");
    expect(await inventory.read.placementAncestry("CAB-CORRECT")).toEqual([
      "CAB-CORRECT",
      "store",
    ]);
  });

  /** Direct and later corrections use the same retained retirement authority in both storage modes. */
  it.each([
    { canonical: false, intermediateCorrections: 0 },
    { canonical: false, intermediateCorrections: 2 },
    { canonical: true, intermediateCorrections: 0 },
    { canonical: true, intermediateCorrections: 2 },
  ])("restores an embodied node after its retiring correction is superseded (canonical=$canonical, intermediateCorrections=$intermediateCorrections)", async ({ canonical, intermediateCorrections }) => {
    /** Preserve native receipts and exact publication observations for both public routes. */
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    await inventory.stock.receive({
      operationId: "superseded-retirement-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store", { serialId: "SUPERSEDED-CAB" }),
      amount: stockAmount("1", "piece"),
    });
    await inventory.placement.define({
      operationId: "superseded-retirement-embody",
      occurredAtEpochMs: time1,
      nodeId: "SUPERSEDED-CAB-NODE",
      placementNode: {
        category: "cabinet",
        embodiedBy: { itemId: "item-a", serialId: "SUPERSEDED-CAB" },
      },
    });
    const root = await inventory.stock.transfer({
      operationId: "superseded-retirement-original-movement",
      occurredAtEpochMs: time2,
      from: loosePosition("store", { serialId: "SUPERSEDED-CAB" }),
      toPlacementNodeId: "original-room",
      amount: stockAmount("1", "piece"),
    });
    const first = await inventory.stock.correct({
      operationId: "superseded-retirement-incorrect-issue",
      occurredAtEpochMs: time3,
      correctsEventId: root.event.eventId,
      reason: "An earlier audit mistakenly said the moved cabinet was issued.",
      replaceWith: (plans) => plans.issue({
        occurredAtEpochMs: time2,
        from: loosePosition("store", { serialId: "SUPERSEDED-CAB" }),
        amount: stockAmount("1", "piece"),
      }),
    });
    expect((await inventory.read.placementNode("SUPERSEDED-CAB-NODE"))?.retiredByEventId)
      .toBe(first.event.eventId);
    /** Repeated supported corrections can retain absence without moving its original retirement marker. */
    let previousCorrection = first;
    for (let index = 0; index < intermediateCorrections; index += 1) {
      const absent = await inventory.stock.correct({
        operationId: "superseded-retirement-still-absent-" + index,
        occurredAtEpochMs: time3,
        correctsEventId: root.event.eventId,
        reason: "The next audit still reports the cabinet as issued.",
        replaceWith: (plans) => plans.issue({
          occurredAtEpochMs: time2,
          from: loosePosition("store", { serialId: "SUPERSEDED-CAB" }),
          amount: stockAmount("1", "piece"),
        }),
      });
      expect(absent.event.correction?.supersedesCorrectionEventId).toBe(previousCorrection.event.eventId);
      expect(absent.event.stockEffects).toEqual([]);
      expect((await inventory.read.placementNode("SUPERSEDED-CAB-NODE"))?.retiredByEventId)
        .toBe(first.event.eventId);
      previousCorrection = absent;
    }
    /** A normal receipt cannot revive a retired embodied serial without correcting its history. */
    const beforeUnauthorized = backing.readSegmentedStockHead();
    await expect(inventory.stock.receive({
      operationId: "superseded-retirement-unauthorized-receipt", occurredAtEpochMs: time3,
      to: loosePosition("store", { serialId: "SUPERSEDED-CAB" }), amount: stockAmount("1", "piece"),
    })).rejects.toThrow("cannot become current stock again without correcting its retirement event");
    expect(backing.readSegmentedStockHead()).toEqual(beforeUnauthorized);
    expect(await backing.readOperation("superseded-retirement-unauthorized-receipt")).toBeUndefined();
    const correctionInput = {
      operationId: "superseded-retirement-confirmed-transfer",
      occurredAtEpochMs: time3,
      correctsEventId: root.event.eventId,
      reason: "Subsequent evidence confirmed the cabinet was moved, not issued.",
      replaceWith: (plans: Parameters<typeof inventory.stock.correct>[0]["replaceWith"] extends
        (plans: infer Plans) => unknown ? Plans : never) => plans.transfer({
          occurredAtEpochMs: time2,
          from: loosePosition("store", { serialId: "SUPERSEDED-CAB" }),
          toPlacementNodeId: "original-room",
          amount: stockAmount("1", "piece"),
        }),
    };
    const second = await inventory.stock.correct(correctionInput);
    expect(second.event.correction?.supersedesCorrectionEventId).toBe(previousCorrection.event.eventId);
    expect((await inventory.read.placementNode("SUPERSEDED-CAB-NODE"))?.retiredByEventId)
      .toBeUndefined();
    expect((await inventory.read.positions({
      itemId: "item-a", serialIds: ["SUPERSEDED-CAB"],
    }))).toHaveLength(1);
    expect(await inventory.read.placementAncestry("SUPERSEDED-CAB-NODE"))
      .toEqual(["SUPERSEDED-CAB-NODE", "original-room"]);
    /** Exact retry preserves the full event, receipt and publication identity. */
    const completed = backing.readSegmentedStockHead();
    expect(await inventory.stock.correct(correctionInput)).toEqual({ ...second, replayed: true });
    expect(backing.readSegmentedStockHead()).toEqual(completed);
  });

  it("can embody an already-unique resource but rejects missing or duplicate embodiments", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "receive-existing-unique-cabinet",
      occurredAtEpochMs: time0,
      to: loosePosition("store", { serialId: "CAB-EXISTING" }),
      amount: stockAmount("1", "piece"),
    });
    await inventory.placement.define({
      operationId: "embody-existing-unique-cabinet",
      occurredAtEpochMs: time1,
      nodeId: "CAB-EXISTING-NODE",
      placementNode: {
        category: "cabinet",
        embodiedBy: {
          itemId: "item-a",
          serialId: "CAB-EXISTING",
        },
      },
    });
    expect(await inventory.read.placementAncestry("CAB-EXISTING-NODE")).toEqual([
      "CAB-EXISTING-NODE",
      "store",
    ]);

    await expect(
      inventory.placement.define({
        operationId: "reject-missing-embodied-resource",
        occurredAtEpochMs: time1,
        nodeId: "MISSING-CABINET-NODE",
        placementNode: {
          embodiedBy: { itemId: "item-a", serialId: "MISSING-CABINET" },
        },
      })
    ).rejects.toThrow("without one live serialized resource");
    await expect(
      inventory.placement.define({
        operationId: "reject-duplicate-embodied-resource",
        occurredAtEpochMs: time1,
        nodeId: "CAB-EXISTING-ALIAS",
        placementNode: {
          embodiedBy: {
            itemId: "item-a",
            serialId: "CAB-EXISTING",
          },
        },
      })
    ).rejects.toThrow("already bound to placement node");
  });

  it("moves one ancestor without rewriting heterogeneous descendant stock rows", async () => {
    const catalog = createHeterogeneousPlacementCatalog();
    const inventory = createTestInventory(undefined, catalog);
    await inventory.stock.receiveMany({
      operationId: "receive-placement-subtree",
      occurredAtEpochMs: time0,
      lines: [
        {
          to: loosePosition("PALLET-1", {
            lotId: "OUTER-LOT",
            ownerId: "clinic",
          }),
          amount: stockAmount("3", "piece"),
          lot: { expiresAtEpochMs: lotExpiryEpochMs },
          placementNode: { category: "pallet" },
        },
        {
          to: loosePosition("CARTON-1", {
            lotId: "INNER-LOT",
            ownerId: "clinic",
          }),
          amount: packageAmount(30, "item-a-box-20-v1"),
          lot: { expiresAtEpochMs: lotExpiryEpochMs },
          placementNode: { category: "carton" },
        },
        {
          to: {
            itemId: "item-b",
            placementNodeId: "CARTON-1",
            lotId: "INSTRUMENT-LOT",
            serialId: "INSTRUMENT-001",
            ownerId: "clinic",
          },
          amount: stockAmount("1", "piece"),
          lot: { expiresAtEpochMs: lotExpiryEpochMs },
        },
      ],
    });
    await inventory.placement.move({
      operationId: "place-pallet-in-store",
      occurredAtEpochMs: time1,
      nodeId: "PALLET-1",
      into: "store",
    });
    await inventory.placement.move({
      operationId: "place-carton-on-pallet",
      occurredAtEpochMs: time1,
      nodeId: "CARTON-1",
      into: "PALLET-1",
    });

    const packagedPosition = (
      await inventory.read.positions({
        itemId: "item-a",
        placementNodeIds: ["CARTON-1"],
        packagingRevisionIds: ["item-a-box-20-v1"],
      })
    )[0];
    if (packagedPosition === undefined) {
      throw new Error("Expected nested package stock.");
    }
    await inventory.reservations.reserve({
      reservationId: "exact-carton-packages",
      operationId: "reserve-carton-packages",
      itemRevisionId: "item-a-v1",
      selector: {
        itemId: "item-a",
        placementNodeIds: ["CARTON-1"],
        packagingRevisionIds: ["item-a-box-20-v1"],
      },
      requested: parseQuantity("600", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.allocate({
      operationId: "allocate-carton-packages",
      reservationId: "exact-carton-packages",
      occurredAtEpochMs: time1,
      allocations: [
        {
          position: packagedPosition.key,
          quantity: parseQuantity("600", "piece"),
        },
      ],
    });

    const beforeKeys = [
      ...(await inventory.read.positions({ itemId: "item-a" })),
      ...(await inventory.read.positions({ itemId: "item-b" })),
    ].map((position) => position.key);
    const moved = await inventory.placement.move({
      operationId: "move-pallet-to-room",
      occurredAtEpochMs: time2,
      nodeId: "PALLET-1",
      into: "room",
      expectedParent: "store",
    });
    expect(moved.event.kind).toBe(InventoryEventKind.Placement);
    expect(moved.event.stockEffects).toEqual([]);
    expect(moved.event.placementChanges).toEqual([
      {
        nodeId: "PALLET-1",
        fromParentNodeId: "store",
        toParentNodeId: "room",
      },
    ]);
    const afterPositions = [
      ...(await inventory.read.positions({ itemId: "item-a" })),
      ...(await inventory.read.positions({ itemId: "item-b" })),
    ];
    expect(afterPositions.map((position) => position.key)).toEqual(beforeKeys);
    expect(await inventory.read.placementAncestry("CARTON-1")).toEqual([
      "CARTON-1",
      "PALLET-1",
      "room",
    ]);
    expect(
      await inventory.read.positions({
        itemId: "item-a",
        withinPlacementNodeIds: ["room"],
      })
    ).toHaveLength(2);
    expect(
      await inventory.read.positions({
        itemId: "item-b",
        withinPlacementNodeIds: ["room"],
      })
    ).toHaveLength(1);

    const claim = await inventory.read.reservation("exact-carton-packages");
    expect(claim?.allocations).toEqual([{ position: packagedPosition.key, quantity: parseQuantity("600", "piece") }]);
    const quarantined = await inventory.placement.changeContentsStatus({
      operationId: "quarantine-subtree",
      occurredAtEpochMs: time2,
      nodeId: "PALLET-1",
      toStatusId: "quarantine",
    });
    expect(quarantined.event.kind).toBe(InventoryEventKind.Reclassification);
    expect(await inventory.read.reservation("exact-carton-packages")).toEqual(claim);
    expect(await inventory.read.reservationFeasibility()).toMatchObject({
      status: InventoryReservationFeasibilityStatus.Shortage,
      groups: [{ reservationIds: ["exact-carton-packages"], shortage: parseQuantity("600", "piece") }],
    });
    expect(
      [
        ...(await inventory.read.positions({ itemId: "item-a" })),
        ...(await inventory.read.positions({ itemId: "item-b" })),
      ].every((position) => position.key.statusId === "quarantine")
    ).toBe(true);
    await inventory.placement.clearContentsStatus({
      operationId: "clear-subtree-status",
      occurredAtEpochMs: time3,
      nodeId: "PALLET-1",
    });
    expect(
      [
        ...(await inventory.read.positions({ itemId: "item-a" })),
        ...(await inventory.read.positions({ itemId: "item-b" })),
      ].every((position) => position.key.statusId === undefined)
    ).toBe(true);
    expect(await inventory.read.reservation("exact-carton-packages")).toEqual(claim);
    expect((await inventory.read.reservationFeasibility()).status).toBe(InventoryReservationFeasibilityStatus.Feasible);
  });

  it("enforces optimistic parents, one parent, target policy, and acyclic topology", async () => {
    const inventory = createTestInventory();
    await inventory.placement.move({
      operationId: "place-a-in-b",
      occurredAtEpochMs: time0,
      nodeId: "A",
      into: "B",
      expectedParent: null,
    });
    await inventory.placement.move({
      operationId: "place-b-in-c",
      occurredAtEpochMs: time0,
      nodeId: "B",
      into: "C",
    });
    await expect(
      inventory.placement.move({
        operationId: "cycle-c-in-a",
        occurredAtEpochMs: time1,
        nodeId: "C",
        into: "A",
      })
    ).rejects.toThrow("cycle");
    await expect(
      inventory.placement.move({
        operationId: "wrong-parent-a",
        occurredAtEpochMs: time1,
        nodeId: "A",
        into: "D",
        expectedParent: "C",
      })
    ).rejects.toThrow("expected parent");
    await inventory.placement.define({
      operationId: "define-closed-node",
      occurredAtEpochMs: time1,
      nodeId: "CLOSED",
      placementNode: { category: "sealed", acceptsPlacement: false },
    });
    await expect(
      inventory.placement.move({
        operationId: "place-into-closed",
        occurredAtEpochMs: time1,
        nodeId: "A",
        into: "CLOSED",
      })
    ).rejects.toThrow("does not accept direct placement");
    await inventory.placement.unplace({
      operationId: "unplace-a",
      occurredAtEpochMs: time2,
      nodeId: "A",
      expectedParent: "B",
    });
    expect(await inventory.read.placementParent("A")).toBeUndefined();
    expect(await inventory.read.placementChildren("B")).toEqual([]);
  });

  it("issues and scraps all positive stock in one placement subtree", async () => {
    const issuedInventory = createTestInventory();
    await issuedInventory.stock.receiveMany({
      operationId: "receive-subtree-to-issue",
      occurredAtEpochMs: time0,
      lines: [
        {
          to: loosePosition("TRAY", { lotId: "ISSUE-A" }),
          amount: stockAmount("2", "piece"),
        },
        {
          to: loosePosition("CHILD", { lotId: "ISSUE-B" }),
          amount: stockAmount("1", "piece"),
        },
      ],
    });
    await issuedInventory.placement.move({
      operationId: "child-in-tray",
      occurredAtEpochMs: time0,
      nodeId: "CHILD",
      into: "TRAY",
    });
    const issued = await issuedInventory.placement.issueContents({
      operationId: "issue-tray-contents",
      occurredAtEpochMs: time1,
      nodeId: "TRAY",
      destinationPartyId: "patient",
    });
    expect(issued.event.kind).toBe(InventoryEventKind.Issue);
    expect(await issuedInventory.read.positions({ itemId: "item-a" })).toEqual(
      []
    );

    const scrappedInventory = createTestInventory();
    await scrappedInventory.stock.receive({
      operationId: "receive-subtree-to-scrap",
      occurredAtEpochMs: time0,
      to: loosePosition("SCRAP-NODE"),
      amount: stockAmount("2", "piece"),
    });
    await scrappedInventory.reservations.reserve({
      reservationId: "broad-scrap-claim",
      operationId: "reserve-before-subtree-scrap",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    const scrapped = await scrappedInventory.placement.scrapContents({
      operationId: "scrap-node-contents",
      occurredAtEpochMs: time2,
      nodeId: "SCRAP-NODE",
      reason: "The physical contents were destroyed.",
    });
    expect(scrapped.event.kind).toBe(InventoryEventKind.Scrap);
    expect((await scrappedInventory.read.reservationFeasibility()).status).toBe(
      InventoryReservationFeasibilityStatus.Shortage
    );
  });

  it.each([
    [InventoryDeficitPolicy.Record, false],
    [InventoryDeficitPolicy.Record, true],
    [InventoryDeficitPolicy.Reject, false],
    [InventoryDeficitPolicy.Reject, true],
  ] as const)("records reserved subtree contents like exact stock (policy: %s, staged fixture: %s)", async (policy, stagedFixture) => {
    for (const [verb, kind] of [
      ["issue", InventoryEventKind.Issue],
      ["scrap", InventoryEventKind.Scrap],
      ["changeStatus", InventoryEventKind.Reclassification],
      ["clearStatus", InventoryEventKind.Reclassification],
    ] as const) {
      /** Run an equivalent physical action with either an exact position or its ancestor. */
      async function recordContents(subtree: boolean) {
        // Subtree verbs always use the coordinator; this failpoint also routes exact writes through its staged path.
        const storage = createInMemoryInventoryDurableStorage(stagedFixture ? { failpoint: () => undefined } : {});
        const inventory = createTestInventory(storage, undefined, clockAt(time3), policy);
        const amount = stockAmount("2", "piece");
        const quantity = parseQuantity("2", "piece");
        const selector = { itemId: "item-a", placementNodeIds: ["child"] };
        const to = loosePosition("child", verb === "clearStatus" ? { statusId: "quarantine" } : {});
        await inventory.stock.receive({ operationId: "receive-contents", occurredAtEpochMs: time0, to, amount });
        await inventory.placement.move({ operationId: "place-child", occurredAtEpochMs: time0, nodeId: "child", into: "tray" });
        const [position] = await inventory.read.positions(selector);
        if (position === undefined) throw new Error("Expected nested stock to allocate.");
        const allocations = [{ position: position.key, quantity }];
        const reservationId = "exact-child-claim";
        await inventory.reservations.reserve({
          operationId: "reserve-contents", reservationId, itemRevisionId: position.key.itemRevisionId,
          selector, requested: quantity, createdAtEpochMs: time1,
        });
        await inventory.reservations.allocate({
          operationId: "allocate-contents", reservationId, allocations, occurredAtEpochMs: time1,
        });
        expect((await inventory.read.reservationFeasibility()).status).toBe(InventoryReservationFeasibilityStatus.Feasible);
        const header = { operationId: "record-contents", occurredAtEpochMs: time2, reason: "Physical stock disposition." };
        const contents = { ...header, nodeId: "tray" };
        const exact = { ...header, from: position.key, amount };
        /** Use the same physical verb for either form of the stock target. */
        function record() {
          switch (verb) {
            case "issue": return subtree ? inventory.placement.issueContents(contents) : inventory.stock.issue(exact);
            case "scrap": return subtree ? inventory.placement.scrapContents(contents) : inventory.stock.scrap(exact);
            case "changeStatus": return subtree
              ? inventory.placement.changeContentsStatus({ ...contents, toStatusId: "quarantine" })
              : inventory.stock.changeStatus({ ...exact, toStatusId: "quarantine" });
            case "clearStatus": return subtree ? inventory.placement.clearContentsStatus(contents) : inventory.stock.clearStatus(exact);
          }
        }
        const committed = await record();
        expect(committed.event.kind).toBe(kind);
        expect(await record()).toEqual({ ...committed, replayed: true });
        expect(await inventory.read.reservation(reservationId)).toMatchObject({ status: InventoryReservationStatus.Active, allocations });
        expect(await inventory.read.reservationFeasibility()).toMatchObject({
          status: InventoryReservationFeasibilityStatus.Shortage,
          groups: [{ reservationIds: [reservationId], requested: quantity, fulfillable: parseQuantity("0", "piece"), shortage: quantity }],
        });
        expect(await inventory.read.placementAncestry("child")).toEqual(["child", "tray"]);
        return { effects: committed.event.stockEffects, positions: await inventory.read.positions(selector) };
      }
      const exact = await recordContents(false);
      expect(await recordContents(true)).toEqual(exact);
    }
  });

  it("inherits the earliest use-by from placement ancestry", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "receive-in-child-node",
      occurredAtEpochMs: time0,
      to: loosePosition("OPEN-VIAL", { lotId: "LOT-ANCESTRY" }),
      amount: stockAmount("5", "piece"),
      lot: { expiresAtEpochMs: lotExpiryEpochMs },
      placementNode: { category: "opened-vial" },
    });
    await inventory.placement.define({
      operationId: "define-short-fridge",
      occurredAtEpochMs: time0,
      nodeId: "FRIDGE",
      placementNode: { category: "cold-storage", useByEpochMs: shortUseBy },
    });
    await inventory.placement.move({
      operationId: "vial-in-fridge",
      occurredAtEpochMs: time0,
      nodeId: "OPEN-VIAL",
      into: "FRIDGE",
    });
    const preview = await inventory.read.planAllocation({
      selector: {
        itemId: "item-a",
        withinPlacementNodeIds: ["FRIDGE"],
      },
      amount: stockAmount("1", "piece"),
      method: InventoryAllocationMethod.Fefo,
      atEpochMs: time2,
    });
    expect(preview.expiredStockWasExcluded).toBe(true);
    expect(preview.lines).toEqual([]);
    expect(preview.shortfall.amountMinor).toBe(1);
  });

  it("corrects, omits, restores, and orders generic node metadata append-only", async () => {
    const inventory = createTestInventory();
    const identifiers = JSON.parse(
      '{"__proto__":"NODE-PROTO","barcode":"NODE-001"}'
    ) as Record<string, string>;
    const defined = await inventory.placement.define({
      operationId: "define-node-z",
      occurredAtEpochMs: time0,
      nodeId: "Z-NODE",
      placementNode: {
        category: "prepared",
        identifiers,
        openedAtEpochMs: time0,
        useByEpochMs: shortUseBy,
      },
    });
    await inventory.placement.define({
      operationId: "define-node-a",
      occurredAtEpochMs: time0,
      nodeId: "A-NODE",
      placementNode: { category: "ordinary" },
    });
    const projectedIdentifiers = (
      await inventory.read.placementNode("Z-NODE")
    )?.definition.identifiers;
    expect(Object.prototype.hasOwnProperty.call(projectedIdentifiers, "__proto__"))
      .toBe(true);
    expect(projectedIdentifiers?.["__proto__"]).toBe("NODE-PROTO");
    await inventory.placement.correct({
      operationId: "correct-node-z-use-by",
      occurredAtEpochMs: time1,
      nodeId: "Z-NODE",
      placementNode: {
        category: "prepared",
        identifiers,
        openedAtEpochMs: time0,
        useByEpochMs: longUseBy,
      },
      reason: "The protocol supplied the wrong use-by.",
    });
    expect(
      (await inventory.read.placementNode("Z-NODE"))?.definition.useByEpochMs
    ).toBe(longUseBy);
    await inventory.placement.correct({
      operationId: "omit-node-z-metadata",
      occurredAtEpochMs: time2,
      nodeId: "Z-NODE",
      reason: "The node metadata assertion was wrong.",
    });
    expect(await inventory.read.placementNode("Z-NODE")).toBeUndefined();
    await expect(
      inventory.placement.define({
        operationId: "cannot-redefine-removed-node",
        occurredAtEpochMs: time2,
        nodeId: "Z-NODE",
        placementNode: { useByEpochMs: longUseBy },
      })
    ).rejects.toThrow("removed by correction");
    await inventory.placement.correct({
      operationId: "restore-node-z-metadata",
      occurredAtEpochMs: time3,
      nodeId: "Z-NODE",
      placementNode: {
        category: "prepared",
        openedAtEpochMs: time0,
        useByEpochMs: longUseBy,
      },
      reason: "The physical node was confirmed.",
    });
    expect(
      (await inventory.read.placementNodes()).map(
        (projected) => projected.definition.nodeId
      )
    ).toEqual(["A-NODE", "Z-NODE"]);
    expect(defined.event.kind).toBe(InventoryEventKind.PlacementNodeMetadata);
  });

  it("carries placement-node masters through reviewed migration opening facts", async () => {
    const catalog = createTabletCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const plan = defineInventoryMigration({
      catalog,
      declaration: {
        migrationId: "legacy-placement-opening",
        sourceSystem: "legacy-inventory",
        cutoverAtEpochMs: time0,
        openingStock: [
          {
            openingId: "legacy-opened-vial",
            position: loosePosition("LEGACY-VIAL", {
              lotId: "LEGACY-LOT",
            }),
            amount: stockAmount("4", "piece"),
            itemRevisionId: "item-a-v2",
            lot: { expiresAtEpochMs: lotExpiryEpochMs },
            placementNode: {
              category: "opened-vial",
              openedAtEpochMs: time0,
              useByEpochMs: longUseBy,
            },
            source: {
              sourceType: "InventoryStockSubstock",
              sourceId: "legacy-child-1",
            },
          },
        ],
      },
    });
    const dryRun = dryRunInventoryMigration({
      catalog,
      plan,
      targetWorld: await storage.readWorld(),
    });
    await applyInventoryMigrationPlan({
      catalog,
      storage,
      plan,
      dryRun,
      clock: clockAt(time3),
    });
    const inventory = createTestInventory(storage, catalog);
    expect(
      (await inventory.read.placementNode("LEGACY-VIAL"))?.definition
    ).toMatchObject({
      category: "opened-vial",
      openedAtEpochMs: time0,
      useByEpochMs: longUseBy,
    });
    expect(await quantityAtNode(inventory, "LEGACY-VIAL")).toBe(4);
  });
});


it("moves an embodied node with move metadata and no configured catalogue", async () => {
  const storage = createInMemoryInventoryDurableStorage();
  const setup = createTestInventory(storage);
  await setup.stock.receive({ operationId: "metadata-node-receive", occurredAtEpochMs: time0,
    to: loosePosition("store"), amount: stockAmount("1", "piece") });
  await setup.stock.individualize({ operationId: "metadata-node-individualize", occurredAtEpochMs: time0,
    from: loosePosition("store"), amount: stockAmount("1", "piece"), serialId: "metadata-node", asPlacementNode: { acceptsPlacement: true } });
  const inventory = createInventoryOnce({ storage, clock: clockAt(time3) });
  const command = { operationId: "metadata-node-move", occurredAtEpochMs: time1,
    nodeId: "metadata-node", into: "room",
    /** Audit metadata belongs to this move; it does not redefine the retained node. */
    metadata: { reason: "relocation" } };
  const moved = await inventory.placement.move(command);
  const published = storage.readSegmentedStockHead();
  expect((await storage.readOperation(command.operationId))?.event?.metadata).toEqual(command.metadata);
  /** The original move must publish both physical projections before a retained retry can repair anything. */
  expect(storage.readPlacementSegment().parentNodeId("metadata-node")).toBe("room");
  expect((await inventory.read.positions({ itemId: "item-a", serialIds: ["metadata-node"] }))[0]?.key.placementNodeId).toBe("room");
  const replay = await inventory.placement.move(command);
  expect(replay.replayed).toBe(true);
  expect(replay.receipt).toEqual(moved.receipt);
  expect(storage.readSegmentedStockHead()).toEqual(published);
  expect(storage.readPlacementSegment().parentNodeId("metadata-node")).toBe("room");
  expect((await inventory.read.positions({ itemId: "item-a", serialIds: ["metadata-node"] }))[0]?.key.placementNodeId).toBe("room");
});


it.each(["stable", "peer", "failure"] as const)("reads subtree postings concurrently within a bounded publication fence (%s)", /** Compare the same bounded capture on stable, peer-publication and rejected-read paths. */ async (mode) => {
  const storage = createInMemoryInventoryDurableStorage();
  const setup = createTestInventory(storage);
  /** More direct postings than one read batch prove the operation does not fan out without a bound. */
  const nodes = ["subtree-root"];
  for (let index = 0; index < 17; index += 1) {
    const nodeId = "subtree-bin-" + String(index).padStart(2, "0");
    nodes.push(nodeId);
    await setup.placement.move({
      operationId: "async-subtree-place-" + index, occurredAtEpochMs: time0,
      nodeId, into: "subtree-root",
    });
  }
  await setup.stock.receiveMany({
    operationId: "async-subtree-receive", occurredAtEpochMs: time0,
    lines: [...nodes.map(
      /** Every selected direct posting contains one real physical row. */
      (nodeId) => ({ to: loosePosition(nodeId), amount: stockAmount("1", "piece") }),
    ), { to: loosePosition("unrelated"), amount: stockAmount("3", "piece") }],
  });
  /** Forward all actual direct indexes while making their round-trip boundary asynchronous. */
  const positions = storage.readPositionSegment();
  /** Count pending reads, independently of total subtree size and completion order. */
  let active = 0;
  /** Peak simultaneous direct reads proves the existing bounded fan-out. */
  let maximumActive = 0;
  /** A single peer changes the publication fence while the first posting batch is in flight. */
  let peerPublished = false;
  /** Retain the first failed-read condition until an explicit retry is started. */
  let failRead = mode === "failure";
  /** Exact direct-posting captures, including the published revision of each legitimate retry read. */
  const captures: {
    /** Selected subtree node whose direct rows were read. */
    readonly nodeId: string;
    /** Native stock revision at the synchronous posting capture before any asynchronous delay. */
    readonly revision: number;
  }[] = [];
  const reader: InventorySegmentedPositionReader = {
    ...positions,
    /** Delay the existing reader without manufacturing any rows or changing its ownership. */
    positionsByPlacement: async (nodeId) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      const captured = positions.positionsByPlacement(nodeId);
      captures.push({ nodeId, revision: positions.revision() });
      try {
        if (mode === "peer" && !peerPublished) {
          peerPublished = true;
          await setup.stock.receiveMany({
            operationId: "async-subtree-peer", occurredAtEpochMs: time1,
            lines: [
              { to: loosePosition("subtree-root"), amount: stockAmount("1", "piece") },
              /** A changed child distinguishes refreshed child rows from a refreshed root alone. */
              { to: loosePosition("subtree-bin-00"), amount: stockAmount("2", "piece") },
            ],
          });
        }
        await new Promise<void>(
          /** Let other legitimate posting reads start before completing this round trip. */
          (resolve) => setImmediate(resolve),
        );
        if (failRead && nodeId === "subtree-bin-00") throw new Error("Direct posting unavailable.");
        return captured;
      } finally {
        active -= 1;
      }
    },
  };
  const adapter: InventoryDurableStorage & InventorySegmentedStockPlanningCapability = {
    ...canonicalForwardingStorage(storage),
    /** Preserve exact catalogue ownership and its normal publication fence. */
    readSegmentedStockHead: storage.readSegmentedStockHead.bind(storage),
    /** Read only the captured catalogue's exact records. */
    readInventoryCatalogRecords: storage.readInventoryCatalogRecords.bind(storage),
    /** Preserve the existing relationship posting query. */
    queryInventoryCatalogRecords: storage.queryInventoryCatalogRecords.bind(storage),
    /** Forward the existing native physical planner. */
    readSegmentedStockPool: storage.readSegmentedStockPool.bind(storage),
    /** Forward current direct contents without a separate domain owner. */
    readSegmentedDirectContents: storage.readSegmentedDirectContents.bind(storage),
    /** Retain the actual atomic native publisher. */
    commitSegmentedStockEvent: (input) => storage.commitSegmentedStockEvent(input),
    /** The same real placement reader owns the descendant selection. */
    readPlacementSegment: storage.readPlacementSegment.bind(storage),
    /** Only direct-position round trips are asynchronous in this adapter. */
    readPositionSegment: () => reader,
  };
  const inventory = createTestInventory(adapter);
  /** The same authored subtree issue is retried after a failed direct-posting read. */
  const command = {
    /** Reuse this operation identity when the read becomes available. */
    operationId: "async-subtree-issue",
    /** Record when the physical subtree issue occurred. */
    occurredAtEpochMs: time2,
    /** Scope direct contents and descendants to this exact placement root. */
    nodeId: "subtree-root",
  };
  const initial = storage.readSegmentedStockHead();
  const native = vi.spyOn(storage, "commitSegmentedStockEvent");
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Subtree planning requested the world."));
  try {
    if (mode === "failure") {
      await expect(inventory.placement.issueContents(command)).rejects.toThrow("Direct posting unavailable.");
      // Observe the rejection boundary before another await can drain unfinished siblings.
      expect(active).toBe(0);
      expect(storage.readSegmentedStockHead()).toEqual(initial);
      expect(await storage.readOperation(command.operationId)).toBeUndefined();
      expect(positions.positionsByPlacement("subtree-root")[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
      expect(native).not.toHaveBeenCalled();
      // Retry immediately so unfinished reads from the failed attempt cannot hide outside the bound.
      failRead = false;
    }
    const issued = await inventory.placement.issueContents(command);
    expect(maximumActive).toBeGreaterThan(1);
    expect(maximumActive).toBeLessThanOrEqual(8);
    expect(active).toBe(0);
    expect(new Set(captures.map((capture) => capture.nodeId))).toEqual(new Set(nodes));
    /** Every selected posting must belong to the final planning cut after any peer publication. */
    const plannedRevision = issued.receipt.worldRevision - 1;
    expect(new Set(captures.filter(
      /** Earlier captured rows cannot stand in for a re-read after a conflicting publication. */
      (capture) => capture.revision === plannedRevision,
    ).map((capture) => capture.nodeId))).toEqual(new Set(nodes));
    expect(issued.event.stockEffects.map(
      /** Compare complete authored physical effects in the planner's deterministic order. */
      (effect) => [effect.position.placementNodeId, effect.measurementsDelta.primary.quantity],
    )).toEqual([...nodes].sort().map(
      /** The peer changes the root and one child; all other children remain one-piece controls. */
      (nodeId) => [nodeId, parseQuantity(mode !== "peer" ? "-1" : nodeId === "subtree-root" ? "-2" : nodeId === "subtree-bin-00" ? "-3" : "-1", "piece")],
    ));
    expect(storage.readSegmentedStockHead().worldRevision).toBe(initial.worldRevision + (mode === "peer" ? 2 : 1));
    expect(positions.positionsByItem("item-a").map((row) => [row.key.placementNodeId, row.measurements.primary.quantity]))
      .toEqual([["unrelated", parseQuantity("3", "piece")]]);
    expect(world).not.toHaveBeenCalled();
  } finally {
    native.mockRestore();
    world.mockRestore();
  }
});
