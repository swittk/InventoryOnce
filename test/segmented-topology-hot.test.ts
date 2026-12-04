import { performance } from "node:perf_hooks";
import { describe, expect, it, vi } from "vitest";
import { InventoryDeficitPolicy, InventoryEventKind, InventoryReservationFeasibilityStatus, parseQuantity, stockAmount } from "../src/index.js";
import { createInMemoryInventoryDurableStorage } from "../src/storage-api.js";
import { inventoryStockPositionMatchesSelector, inventoryStockSelectorIsSubset } from "../src/kernel.js";
import {
  canonicalForwardingStorage,
  clockAt,
  createTestInventory,
  loosePosition,
  time0,
  time1,
  time2,
} from "./test-fixtures.js";

/** Define an existing standalone node with explicit placement capability. */
async function defineStandaloneNode(
  inventory: ReturnType<typeof createTestInventory>,
  nodeId: string
): Promise<void> {
  await inventory.placement.define({
    operationId: "topology-hot-define-" + nodeId,
    occurredAtEpochMs: time0,
    nodeId,
    placementNode: {
      category: "warehouse-location",
      acceptsPlacement: true,
    },
  });
}

describe("adapter-native standalone topology events", () => {

  it("scans each captured ancestry once across disjoint requested roots", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    /** A real public topology produces the conformant inclusive captured path. */
    for (let depth = 1; depth < 32; depth += 1) {
      await inventory.placement.move({
        /** Every edge has its own ordinary durable identity. */
        operationId: "selector-path-" + depth, occurredAtEpochMs: time0,
        /** The selected leaf descends from all preceding chain nodes. */
        nodeId: "SELECTOR-PATH-" + depth, into: "SELECTOR-PATH-" + (depth - 1),
      });
    }
    /** Many valid root identities are disjoint from the one selected path. */
    const roots = Array.from({ length: 32 }, (_, index) => "SELECTOR-OTHER-" + index);
    const leaf = "SELECTOR-PATH-31";
    const ancestry = await storage.readPlacementSegment().ancestry(leaf);
    expect(ancestry).toHaveLength(32);
    /** Use the current exact public stock-key contract at the captured leaf. */
    const position = { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: leaf };
    let elementReads = 0;
    let pathReads = 0;
    /** Observe numeric reads from this one immutable path without patching Array behavior. */
    const observedAncestry = new Proxy(ancestry, {
      /** Each numeric access represents a real examined ancestor entry. */
      get: (target, property, receiver) => {
        if (typeof property === "string" && /^(0|[1-9]\d*)$/.test(property)) elementReads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    /** The captured reader has the same exact node-first ancestry contract as native read scopes. */
    const placement = (nodeId: string): readonly string[] => {
      expect(nodeId).toBe(leaf);
      pathReads += 1;
      return observedAncestry;
    };
    const broader = { itemId: "item-a", withinPlacementNodeIds: roots };
    expect(inventoryStockPositionMatchesSelector(position, broader, placement)).toBe(false);
    const filterElementReads = elementReads;
    expect(pathReads).toBe(1);
    elementReads = 0;
    pathReads = 0;
    const narrower = { itemId: "item-a", placementNodeIds: [leaf] };
    expect(inventoryStockSelectorIsSubset(narrower, broader, placement)).toBe(false);
    const containmentElementReads = elementReads;
    expect(pathReads).toBe(1);
    /** A real ancestor remains a positive match for both reader-backed selector authorities. */
    const matching = { itemId: "item-a", withinPlacementNodeIds: ["SELECTOR-PATH-0"] };
    expect(inventoryStockPositionMatchesSelector(position, matching, placement)).toBe(true);
    expect(inventoryStockSelectorIsSubset(narrower, matching, placement)).toBe(true);
    /** Containment can prove exact-root equality even when topology is not available. */
    const exact = { itemId: "item-a", withinPlacementNodeIds: [leaf] };
    expect(inventoryStockSelectorIsSubset(narrower, exact)).toBe(true);
    expect(inventoryStockSelectorIsSubset(narrower, broader)).toBe(false);
    /** Filtering still requires topology, including when the direct node text equals a root. */
    expect(() => inventoryStockPositionMatchesSelector(position, exact)).toThrow("requires current placement topology");
    const { placementNodeId: _placementNodeId, ...unplaced } = position;
    expect(inventoryStockPositionMatchesSelector(unplaced, exact)).toBe(false);
    console.log("captured ancestry probes", { filterElementReads, containmentElementReads, pathLength: ancestry.length, roots: roots.length });
    expect(Math.max(filterElementReads, containmentElementReads)).toBeLessThanOrEqual(ancestry.length);
  });



  it.each([false, true])("admits standalone placement before the stock revision limit and preserves failed edges (count=%s)", async (startCount) => {
    const seeded = createInMemoryInventoryDurableStorage();
    const seedInventory = createTestInventory(seeded);
    for (const nodeId of ["boundary-A", "boundary-B", "boundary-CART"]) await defineStandaloneNode(seedInventory, nodeId);
    await seedInventory.placement.move({
      operationId: "boundary-initial-parent", occurredAtEpochMs: time0, nodeId: "boundary-CART", into: "boundary-A",
    });
    await seedInventory.stock.receive({
      operationId: "boundary-stock", occurredAtEpochMs: time0,
      to: loosePosition("boundary-CART"), amount: stockAmount("1", "piece"),
    });
    /** Import an otherwise ordinary published world at the final representable predecessor. */
    const storage = createInMemoryInventoryDurableStorage({
      initialWorld: { ...(await seeded.readWorld()), revision: Number.MAX_SAFE_INTEGER - 1 },
    });
    const inventory = createTestInventory(storage);
    if (startCount) {
      const counted = await inventory.counts.start({
        operationId: "boundary-count", countId: "boundary-count",
        selector: { itemId: "item-a" }, startedAtEpochMs: time1,
      });
      expect(counted.receipt.worldRevision).toBe(Number.MAX_SAFE_INTEGER);
      expect((await storage.readOperation("boundary-count"))?.event).toBeUndefined();
    }
    const placementRevision = storage.readPlacementSegment().revision();
    expect(placementRevision).toBe(Number.MAX_SAFE_INTEGER - 1);
    const before = storage.readSegmentedStockHead();
    const move = {
      operationId: "boundary-move", occurredAtEpochMs: time2,
      nodeId: "boundary-CART", into: "boundary-B", expectedParent: "boundary-A",
    };
    const native = vi.spyOn(storage, "commitSegmentedPlacementChange");
    try {
      if (startCount) {
        await expect(inventory.placement.move(move)).rejects.toThrow("nextRevision");
        expect(native).toHaveBeenCalled();
        expect(await inventory.read.placementParent("boundary-CART")).toBe("boundary-A");
        expect(storage.readPlacementSegment().revision()).toBe(placementRevision);
        expect(storage.readSegmentedStockHead()).toEqual(before);
        expect(await storage.readOperation(move.operationId)).toBeUndefined();
        expect(await storage.listApplyingOperations({ limit: 10 })).toEqual([]);
      } else {
        const completed = await inventory.placement.move(move);
        expect(native).toHaveBeenCalled();
        expect(completed.receipt.worldRevision).toBe(Number.MAX_SAFE_INTEGER);
        expect(await inventory.read.placementParent("boundary-CART")).toBe("boundary-B");
        const published = storage.readSegmentedStockHead();
        expect(await inventory.placement.move(move)).toEqual({ ...completed, replayed: true });
        await expect(inventory.placement.move({ ...move, reason: "changed" })).rejects.toThrow("changed intent");
        expect(await storage.readOperation(move.operationId)).toMatchObject({ receipt: completed.receipt, event: completed.event });
        expect(storage.readSegmentedStockHead()).toEqual(published);
      }
    } finally {
      native.mockRestore();
    }
  });

  it.each([false, true].flatMap((canonical) =>
    [undefined, null, "<unspecified>", "<unplaced>"].map((expectedParent) => ({ canonical, expectedParent }))))(
    "keeps tagged placement expectations distinct across exact and changed retries (canonical=$canonical, parent=$expectedParent)",
    async ({ canonical, expectedParent }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      for (const nodeId of ["child", "destination", "A", "<unspecified>", "<unplaced>"]) {
        await defineStandaloneNode(inventory, nodeId);
      }
      const originalParent = expectedParent === null ? undefined : expectedParent ?? "A";
      if (originalParent !== undefined) await inventory.placement.move({
        operationId: "parent-retry-initial", occurredAtEpochMs: time0, nodeId: "child", into: originalParent,
      });
      const input = { operationId: "parent-retry-move", occurredAtEpochMs: time1, nodeId: "child", into: "destination",
        ...(expectedParent === undefined ? {} : { expectedParent }),
      };
      /** Every old sentinel spelling is also a valid literal placement node identity. */
      const changedExpectedParent = expectedParent === undefined ? "<unspecified>"
        : expectedParent === null ? "<unplaced>" : expectedParent === "<unspecified>" ? undefined : null;
      const changed = { operationId: input.operationId, occurredAtEpochMs: input.occurredAtEpochMs,
        nodeId: input.nodeId, into: input.into,
        ...(changedExpectedParent === undefined ? {} : { expectedParent: changedExpectedParent }),
      };
      const completed = await inventory.placement.move(input);
      const published = await backing.readWorld();
      expect(await inventory.placement.move(input)).toEqual({ ...completed, replayed: true });
      await expect(inventory.placement.move(changed)).rejects.toThrow("changed intent");
      expect(await backing.readWorld()).toEqual(published);
      const reopenedBacking = createInMemoryInventoryDurableStorage({ initialWorld: published });
      const reopened = createTestInventory(canonical ? canonicalForwardingStorage(reopenedBacking) : reopenedBacking);
      expect(await reopened.placement.move(input)).toEqual({ ...completed, replayed: true });
      await expect(reopened.placement.move(changed)).rejects.toThrow("changed intent");
      expect(await reopened.read.placementParent("child")).toBe("destination");
      expect(await reopenedBacking.readWorld()).toEqual(published);
    },
  );
  it("records a loaded cart move out of a reserved subtree without a world read", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
    for (const nodeId of ["STORE", "ROOM", "CART"]) await defineStandaloneNode(inventory, nodeId);
    await inventory.placement.move({
      operationId: "claim-cart-park", occurredAtEpochMs: time0, nodeId: "CART", into: "STORE",
    });
    await inventory.stock.receive({
      operationId: "claim-cart-receive", occurredAtEpochMs: time0,
      to: loosePosition("CART"), amount: stockAmount("2", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "cart-store-claim", operationId: "claim-cart-reserve",
      itemRevisionId: "item-a-v2", requested: parseQuantity("2", "piece"),
      selector: { itemId: "item-a", withinPlacementNodeIds: ["STORE"] },
      createdAtEpochMs: time1,
    });
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(
      new Error("A loaded cart move invoked whole-world fallback."),
    );
    try {
      const moved = await inventory.placement.move({
        operationId: "claim-cart-move", occurredAtEpochMs: time2,
        nodeId: "CART", into: "ROOM", expectedParent: "STORE",
      });
      expect(moved.event.stockEffects).toEqual([]);
      expect(storage.readPlacementSegment().parentNodeId("CART")).toBe("ROOM");
      expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["CART"] }))[0]?.measurements.primary.quantity)
        .toEqual(parseQuantity("2", "piece"));
      expect(readWorld).not.toHaveBeenCalled();
    } finally {
      readWorld.mockRestore();
    }
    const report = await inventory.read.reservationFeasibility(time2);
    expect(report.status).toBe(InventoryReservationFeasibilityStatus.Shortage);
    expect(report.groups[0]).toMatchObject({
      reservationIds: ["cart-store-claim"], shortage: parseQuantity("2", "piece"),
    });
  });

  it("moves and unplaces a standalone node without materializing the canonical world", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await defineStandaloneNode(inventory, "ROOM");
    await defineStandaloneNode(inventory, "TRAY");

    const beforeRevision = storage.readPositionSegment().revision();
    const readWorld = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
      throw new Error("Standalone topology command touched whole-world path.");
    });
    const move = {
      operationId: "topology-hot-move-tray",
      occurredAtEpochMs: time1,
      nodeId: "TRAY",
      into: "ROOM",
      expectedParent: null,
    } as const;
    try {
      const first = await inventory.placement.move(move);
      expect(first.event.kind).toBe(InventoryEventKind.Placement);
      expect(first.event.stockEffects).toEqual([]);
      expect(first.event.placementChanges).toEqual([
        { nodeId: "TRAY", toParentNodeId: "ROOM" },
      ]);
      expect(first.replayed).toBe(false);
      expect(storage.readPositionSegment().revision()).toBe(beforeRevision + 1);
      expect(await inventory.read.placementParent("TRAY")).toBe("ROOM");
      expect(await inventory.read.placementChildren("ROOM")).toEqual(["TRAY"]);
      expect(await inventory.read.placementAncestry("TRAY")).toEqual([
        "TRAY", "ROOM",
      ]);
      const earlierClock = createTestInventory(storage, undefined, clockAt(time0));
      const replay = await earlierClock.placement.move(move);
      expect(replay.replayed).toBe(true);
      expect(replay.event).toEqual(first.event);
      expect(replay.receipt).toEqual(first.receipt);

      await expect(
        earlierClock.placement.move({
          ...move,
          into: "OTHER",
        })
      ).rejects.toThrow("changed intent");
      expect(storage.readPositionSegment().revision()).toBe(beforeRevision + 1);

      const unplace = {
        operationId: "topology-hot-unplace-tray",
        occurredAtEpochMs: time2,
        nodeId: "TRAY",
        expectedParent: "ROOM",
      } as const;
      const unplaced = await inventory.placement.unplace(unplace);
      expect(unplaced.event.kind).toBe(InventoryEventKind.Placement);
      expect(unplaced.event.placementChanges).toEqual([
        { nodeId: "TRAY", fromParentNodeId: "ROOM" },
      ]);
      expect(await inventory.read.placementParent("TRAY")).toBeUndefined();
      expect(await inventory.read.placementChildren("ROOM")).toEqual([]);
      expect(await inventory.read.placementAncestry("TRAY")).toEqual(["TRAY"]);
      const unplaceReplay = await earlierClock.placement.unplace(unplace);
      expect(unplaceReplay).toEqual({ ...unplaced, replayed: true });
      await expect(earlierClock.placement.move({
        ...move, operationId: "topology-hot-future-move",
      })).rejects.toThrow("cannot occur after its durable record time");
      expect(await storage.readOperation("topology-hot-future-move")).toBeUndefined();
      expect(storage.readPositionSegment().revision()).toBe(beforeRevision + 2);
      expect(readWorld).not.toHaveBeenCalled();
    } finally {
      readWorld.mockRestore();
    }

    const world = await inventory.read.world();
    expect(world.revision).toBe(beforeRevision + 2);
    expect(world.projection.placement).toEqual(
      storage.readPlacementSegment().materialize()
    );
    expect(world.projection.lastRecordSequence).toBe(
      storage.readPositionSegment().revision()
    );
  });

  it("does not expose a mutable placement-store authority through its read capability", () => {
    const storage = createInMemoryInventoryDurableStorage();
    const segment = storage.readPlacementSegment();
    expect(Object.isFrozen(segment)).toBe(true);
    expect(Reflect.get(segment, "applyChange")).toBeUndefined();
    expect(segment.parentNodeId("unknown-node")).toBeUndefined();
  });

  /** A metadata-root correction must be committed through the canonical world. */
  it("publishes a metadata-root correction through canonical storage", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.placement.define({
      operationId: "corrected-placement-destination",
      occurredAtEpochMs: time0,
      nodeId: "KEPT-ROOM",
      placementNode: { category: "room", acceptsPlacement: true },
    });
    const defined = await inventory.placement.define({
      operationId: "corrected-placement-source",
      occurredAtEpochMs: time0,
      nodeId: "REMOVED-SHELF",
      placementNode: { category: "shelf", acceptsPlacement: true },
    });
    const canonical = vi.spyOn(storage, "begin");
    const native = vi.spyOn(storage, "commitSegmentedStockEvent");
    const correction = await inventory.stock.correct({
      operationId: "corrected-placement-omit-root",
      occurredAtEpochMs: time1,
      correctsEventId: defined.event.eventId,
      reason: "This shelf definition referred to a nonexistent shelf.",
      replaceWith: (plans) => plans.omit(),
    });
    expect(correction.event.stockEffects).toEqual([]);
    expect(correction.event.placementChanges).toEqual([]);
    expect(correction.event.placementNodeDefinitions).toEqual([]);
    expect(native).toHaveBeenCalledTimes(1);
    const attempted = native.mock.results[0];
    if (attempted === undefined || attempted.type !== "return") {
      throw new Error("Native correction admission was not attempted.");
    }
    expect(await attempted.value).toBeUndefined();
    expect(canonical).toHaveBeenCalled();
    native.mockRestore();
    canonical.mockRestore();
    const world = await inventory.read.world();
    expect(world.projection.placementNodes["REMOVED-SHELF"]).toBeUndefined();
    expect(world.projection.lastRecordSequence).toBe(correction.event.recordSequence);
  });

  /** A lot-master omission has no stock delta but still requires canonical publication. */
  it("declines segmented stock publication when a correction removes a lot metadata root", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const defined = await inventory.lots.define({
      operationId: "corrected-lot-source",
      occurredAtEpochMs: time0,
      itemId: "item-a",
      lotId: "REMOVED-LOT",
      lot: { manufacturedAtEpochMs: time0 },
    });
    expect(defined.event.lotDefinitions).toHaveLength(1);
    const canonical = vi.spyOn(storage, "begin");
    const native = vi.spyOn(storage, "commitSegmentedStockEvent");
    const correction = await inventory.stock.correct({
      operationId: "corrected-lot-omit-root",
      occurredAtEpochMs: time1,
      correctsEventId: defined.event.eventId,
      reason: "The lot was entered against the wrong item.",
      replaceWith: (plans) => plans.omit(),
    });
    expect(correction.event.stockEffects).toEqual([]);
    expect(correction.event.lotDefinitions).toEqual([]);
    const attempted = native.mock.results[0];
    if (attempted === undefined || attempted.type !== "return") {
      throw new Error("Expected native stock publication admission to be attempted.");
    }
    expect(await attempted.value).toBeUndefined();
    expect(canonical).toHaveBeenCalled();
    native.mockRestore();
    canonical.mockRestore();
    const world = await inventory.read.world();
    expect(Object.values(world.projection.lots)).toEqual([]);
    expect(world.projection.lastRecordSequence).toBe(correction.event.recordSequence);
  });

  it("preserves one journal sequence and canonical snapshot across interleaved stock and topology commits", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await defineStandaloneNode(inventory, "A");
    await defineStandaloneNode(inventory, "B");
    await defineStandaloneNode(inventory, "CART");

    const before = storage.readPositionSegment().revision();
    const readWorld = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
      throw new Error("Mixed segmented commits unexpectedly materialized the warehouse.");
    });
    const receipt = await inventory.stock.receive({
      operationId: "topology-mixed-stock-in",
      occurredAtEpochMs: time1,
      to: loosePosition("CART"),
      amount: stockAmount("3", "piece"),
    });
    const moved = await inventory.placement.move({
      operationId: "topology-mixed-parent",
      occurredAtEpochMs: time1,
      nodeId: "CART",
      into: "A",
      expectedParent: null,
    });
    const transferred = await inventory.stock.transfer({
      operationId: "topology-mixed-stock-out",
      occurredAtEpochMs: time2,
      from: loosePosition("CART"),
      toPlacementNodeId: "B",
      amount: stockAmount("1", "piece"),
    });
    try {
      expect(receipt.event.recordSequence + 1).toBe(moved.event.recordSequence);
      expect(moved.event.recordSequence + 1).toBe(transferred.event.recordSequence);
      expect(storage.readPositionSegment().revision()).toBe(before + 3);
      expect(storage.readPlacementSegment().parentNodeId("CART")).toBe("A");
      expect((await inventory.placement.move({
        operationId: "topology-mixed-parent",
        occurredAtEpochMs: time1,
        nodeId: "CART",
        into: "A",
        expectedParent: null,
      })).replayed).toBe(true);
      expect(storage.readPositionSegment().revision()).toBe(before + 3);
      expect(readWorld).not.toHaveBeenCalled();
    } finally {
      readWorld.mockRestore();
    }

    const world = await inventory.read.world();
    expect(world.revision).toBe(before + 3);
    expect(world.projection.lastRecordSequence).toBe(transferred.event.recordSequence);
    expect(world.projection.placement).toEqual(
      storage.readPlacementSegment().materialize()
    );
    expect((await inventory.read.positions({
      itemId: "item-a",
      placementNodeIds: ["CART"],
    }))[0]?.measurements.primary.quantity.amountMinor).toBe(2);
    expect((await inventory.read.positions({
      itemId: "item-a",
      placementNodeIds: ["B"],
    }))[0]?.measurements.primary.quantity.amountMinor).toBe(1);
  });

  it("rejects a topology cycle without publishing a partial edge or changing roots", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await defineStandaloneNode(inventory, "A");
    await defineStandaloneNode(inventory, "B");
    await inventory.placement.move({
      operationId: "topology-hot-acyclic",
      occurredAtEpochMs: time1,
      nodeId: "A",
      into: "B",
    });
    const segment = storage.readPlacementSegment();
    const positionRevision = storage.readPositionSegment().revision();
    const placementRevision = segment.revision();
    const root = segment.contentRoot();
    await expect(
      inventory.placement.move({
        operationId: "topology-hot-cycle",
        occurredAtEpochMs: time2,
        nodeId: "B",
        into: "A",
      })
    ).rejects.toThrow("cycle");
    expect(segment.contentRoot()).toBe(root);
    expect(segment.revision()).toBe(placementRevision);
    expect(storage.readPositionSegment().revision()).toBe(positionRevision);
    expect(await storage.readOperation("topology-hot-cycle")).toBeUndefined();
    expect(await inventory.read.placementParent("A")).toBe("B");
    expect(await inventory.read.placementParent("B")).toBeUndefined();
    expect((await inventory.read.world()).projection.placement).toEqual(
      segment.materialize()
    );
  });

  it("moves an embodied node and its serial through native publication", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "topology-hot-embodied-stock",
      occurredAtEpochMs: time0,
      to: loosePosition("STORE"),
      amount: stockAmount("2", "piece"),
    });
    await inventory.stock.individualize({
      operationId: "topology-hot-embody-cabinet",
      occurredAtEpochMs: time1,
      from: loosePosition("STORE"),
      amount: stockAmount("1", "piece"),
      serialId: "TOP-CAB",
      asPlacementNode: {
        category: "cabinet",
        acceptsPlacement: true,
      },
    });
    const before = storage.readSegmentedStockHead();
    const command = {
      operationId: "topology-hot-embodied-move",
      occurredAtEpochMs: time2,
      nodeId: "TOP-CAB",
      into: "ROOM",
    };
    const readWorld = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
      throw new Error("Embodied topology requested the whole world.");
    });
    try {
      const moved = await inventory.placement.move(command);
      expect(moved.event.kind).toBe(InventoryEventKind.Transfer);
      expect(moved.event.stockEffects).toHaveLength(2);
      expect(moved.event.stockEffects.every((effect) => effect.position.serialId === "TOP-CAB")).toBe(true);
      expect(await inventory.read.placementParent("TOP-CAB")).toBe("ROOM");
      expect(storage.readPlacementSegment().parentNodeId("TOP-CAB")).toBe("ROOM");
      expect(storage.readPositionSegment().positivePositionBySerial("item-a", "TOP-CAB")).toMatchObject({
        key: { serialId: "TOP-CAB", placementNodeId: "ROOM" },
        measurements: { primary: { quantity: parseQuantity("1", "piece") } },
      });
      expect(storage.readSegmentedStockHead()).toEqual({
        ...before, worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1,
      });
      const published = storage.readSegmentedStockHead();
      expect(await inventory.placement.move(command)).toEqual({ ...moved, replayed: true });
      await expect(inventory.placement.move({ ...command, into: "OTHER-ROOM" })).rejects.toThrow("changed intent");
      expect(storage.readSegmentedStockHead()).toEqual(published);
      expect(readWorld).not.toHaveBeenCalled();
    } finally {
      readWorld.mockRestore();
    }
    expect((await storage.readWorld()).projection.placement).toEqual(storage.readPlacementSegment().materialize());
  });

  it.each([false, true])("retries an async ancestry read across an interleaved publication (canonical=%s)", async (canonical) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    /** Canonical replacement is an explicit adapter contract, independent of command metadata. */
    const publisher = canonical ? createTestInventory(canonicalForwardingStorage(storage)) : inventory;
    await defineStandaloneNode(inventory, "A");
    await defineStandaloneNode(inventory, "B");
    await defineStandaloneNode(inventory, "TRAY");
    await inventory.placement.move({
      operationId: "topology-hot-reader-before",
      occurredAtEpochMs: time1,
      nodeId: "TRAY",
      into: "A",
    });

    const capturedReader = storage.readPlacementSegment();
    const beforeHead = storage.readSegmentedStockHead();
    let injected = false;
    const fakeReader: typeof capturedReader = {
      revision: () => capturedReader.revision(),
      contentRoot: () => capturedReader.contentRoot(),
      parentNodeId: (nodeId) => capturedReader.parentNodeId(nodeId),
      childNodeIds: (nodeId) => capturedReader.childNodeIds(nodeId),
      subtreeNodeIds: (nodeId) => capturedReader.subtreeNodeIds(nodeId),
      materialize: () => capturedReader.materialize(),
      ancestry: async (nodeId) => {
        const before = await capturedReader.ancestry(nodeId);
        if (!injected) {
          injected = true;
          await publisher.placement.move({
            operationId: "topology-hot-reader-interleaved",
            occurredAtEpochMs: time2,
            nodeId: "TRAY",
            into: "B",
            expectedParent: "A",
          });
        }
        return before;
      },
    };
    const realRead = storage.readPlacementSegment.bind(storage);
    const intercepted = vi
      .spyOn(storage, "readPlacementSegment")
      .mockImplementation(() => (injected ? realRead() : fakeReader));
    const readWorld = canonical ? undefined : vi.spyOn(storage, "readWorld").mockImplementation(async () => {
      throw new Error("Native ancestry retry requested the whole world.");
    });
    try {
      expect(await inventory.read.placementAncestry("TRAY")).toEqual([
        "TRAY",
        "B",
      ]);
      expect(injected).toBe(true);
      expect(storage.readSegmentedStockHead()).toEqual({
        ...beforeHead, worldRevision: beforeHead.worldRevision + 1, recordSequence: beforeHead.recordSequence + 1,
      });
      if (canonical) expect(storage.readPlacementSegment()).not.toBe(capturedReader);
      else expect(readWorld).not.toHaveBeenCalled();
    } finally {
      intercepted.mockRestore();
      readWorld?.mockRestore();
    }
    expect((await inventory.read.world()).projection.placement).toEqual(
      storage.readPlacementSegment().materialize()
    );
  });

  it("keeps a public standalone-carrier move independent of indirectly anchored stock cardinality", async () => {
    /** Benchmark one public move after loading actual stock beneath the same child node. */
    async function moveWithStock(descendantRows: number): Promise<number> {
      const storage = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(storage);
      for (const nodeId of ["A", "B", "CART", "INNER"]) {
        await defineStandaloneNode(inventory, nodeId);
      }
      await inventory.placement.move({
        operationId: "topology-scale-cart-under-a",
        occurredAtEpochMs: time0,
        nodeId: "CART",
        into: "A",
      });
      await inventory.placement.move({
        operationId: "topology-scale-inner-under-cart",
        occurredAtEpochMs: time0,
        nodeId: "INNER",
        into: "CART",
      });
      await inventory.stock.receiveMany({
        operationId: "topology-scale-stock-" + descendantRows,
        occurredAtEpochMs: time0,
        lines: Array.from({ length: descendantRows }, (_, index) => ({
          to: loosePosition("INNER", {
            lotId: "CART-LOT-" + String(index).padStart(7, "0"),
          }),
          amount: stockAmount("1", "piece"),
        })),
      });
      const beforeRevision = storage.readPositionSegment().revision();
      const readWorld = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
        throw new Error("Warehouse ancestor move materialized unrelated positions.");
      });
      let elapsedMs = 0;
      try {
        const started = performance.now();
        const moved = await inventory.placement.move({
          operationId: "topology-scale-cart-under-b-" + descendantRows,
          occurredAtEpochMs: time1,
          nodeId: "CART",
          into: "B",
          expectedParent: "A",
        });
        elapsedMs = performance.now() - started;
        expect(moved.event.kind).toBe(InventoryEventKind.Placement);
        expect(moved.event.stockEffects).toHaveLength(0);
        expect(moved.event.placementChanges).toHaveLength(1);
        expect(storage.readPositionSegment().revision()).toBe(beforeRevision + 1);
        expect(await inventory.read.placementAncestry("INNER")).toEqual([
          "INNER", "CART", "B",
        ]);
        expect(readWorld).not.toHaveBeenCalled();
      } finally {
        readWorld.mockRestore();
      }
      const world = await inventory.read.world();
      expect(world.revision).toBe(beforeRevision + 1);
      expect(world.projection.placement).toEqual(
        storage.readPlacementSegment().materialize()
      );
      return elapsedMs;
    }

    const baselineMs = await moveWithStock(1_000);
    const scaledMs = await moveWithStock(10_000);
    // Structural assertions above prove one-edge/zero-stock work. Timings are
    // retained only as diagnostic output because single runs are CI-noisy.
    console.log(JSON.stringify({
      operation: "native-standalone-carrier-move",
      baselineIndirectPositions: 1_000,
      scaledIndirectPositions: 10_000,
      baselineMs,
      scaledMs,
      changedStockEffects: 0,
      changedPlacementEdges: 1,
    }));
  }, 30_000);

  it("moves stock covered by a broad claim and keeps the claim feasible", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await defineStandaloneNode(inventory, "ROOM");
    await defineStandaloneNode(inventory, "CART");
    await inventory.stock.receive({
      operationId: "topology-hot-claim-stock",
      occurredAtEpochMs: time0,
      to: loosePosition("CART"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "topology-hot-claim",
      operationId: "topology-hot-reserve",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(
      new Error("A broad claim triggered whole-world validation."),
    );
    try {
      await inventory.placement.move({
        operationId: "topology-hot-reserved-move",
        occurredAtEpochMs: time2,
        nodeId: "CART",
        into: "ROOM",
      });
      expect(readWorld).not.toHaveBeenCalled();
    } finally {
      readWorld.mockRestore();
    }
    expect(await inventory.read.placementParent("CART")).toBe("ROOM");
    expect(await inventory.read.reservationFeasibility(time2)).toMatchObject({
      status: InventoryReservationFeasibilityStatus.Feasible,
      groups: [{
        reservationIds: ["topology-hot-claim"],
        requested: parseQuantity("1", "piece"),
        shortage: parseQuantity("0", "piece"),
      }],
    });
  });
});
