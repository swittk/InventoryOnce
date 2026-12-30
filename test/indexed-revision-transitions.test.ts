import { describe, expect, it, vi } from "vitest";
import {
  InventoryEventKind, createInventoryOnce, defineInventoryCatalog, defineInventoryItem, defineScalarInventoryItem,
  extendInventoryCatalog, parseQuantity, stockAmount, unitCode,
} from "../src/index.js";
import { planInventoryRevisionTransition } from "../src/revision-transitions.js";
import { inventoryEventIntentFingerprint } from "../src/events.js";
import { createInventoryRevisionTransitionEvent } from "../src/kernel.js";
import type { InventoryCatalogKeyedReader } from "../src/keyed-catalog-contract.js";
import * as embodimentPlanner from "../src/segmented-embodiment.js";
import {
  InventoryDurableOperationState, InventoryStorageGuarantee, InventoryStorageWriteStage, createInMemoryInventoryDurableStorage,
  type InventoryDurableStorage, type InventorySegmentedStockPlanningCapability,
} from "../src/storage-api.js";
import { canonicalForwardingStorage, clockAt, time0, time1, time2, time3 } from "./test-fixtures.js";

/** Publish only the source catalogue on either route; callers must publish the locally configured target before a published-root preview or transition. */
async function revisionFixture(canonical = false, storage = createInMemoryInventoryDurableStorage()) {
  const source = defineScalarInventoryItem({ itemId: "subject", revisionId: "subject-v1", axisId: "count", unit: "piece" });
  const target = defineInventoryItem({ ...source, revisionId: "subject-v2",
    primaryAxis: { ...source.primaryAxis, unit: unitCode("box") } });
  const unrelated = defineScalarInventoryItem({ itemId: "unrelated", revisionId: "unrelated-v1", axisId: "count", unit: "piece" });
  const firstCatalog = defineInventoryCatalog({ itemRevisions: [source, unrelated],
    activeItemRevisionIds: { subject: source.revisionId, unrelated: unrelated.revisionId } });
  const secondCatalog = extendInventoryCatalog({ catalog: firstCatalog, itemRevisions: [target],
    activeItemRevisionIds: { subject: target.revisionId } });
  const route = canonical ? canonicalForwardingStorage(storage) : storage;
  const oldInventory = createInventoryOnce({ catalog: firstCatalog, storage: route, clock: clockAt(time1) });
  await oldInventory.catalog.publish({ operationId: "publish-source", occurredAtEpochMs: time0 });
  const inventory = createInventoryOnce({ catalog: secondCatalog, storage: route, clock: clockAt(time3) });
  return {
    /** Facade configured with the source revision and the earlier durable clock. */
    oldInventory,
    /** Facade configured with the target revision over the same storage. */
    inventory,
    /** Shared reference adapter used to inspect published state and native reads. */
    storage,
    /** Shared adapter route, with native capabilities hidden for the canonical control. */
    route,
    /** Catalogue retaining the source revision for an earlier-clock facade. */
    firstCatalog,
    /** Complete configured catalogue required by the direct admitted kernel constructor. */
    secondCatalog,
  };
}

/** Stable source-to-target intent shared by exact scoped fixtures. */
const request = {
  /** Item identity preserved when its physical stock changes revision. */
  itemId: "subject",
  /** Frozen source definition measures the selected stock in pieces. */
  fromRevisionId: "subject-v1",
  /** Published target definition measures the converted stock in boxes. */
  toRevisionId: "subject-v2",
  /** Ten source-revision pieces are exactly equivalent to one target-revision box. */
  conversion: {
    /** Quantity in the primary unit of fromRevisionId. */
    sourceAmount: "10",
    /** Equivalent quantity in the primary unit of toRevisionId. */
    targetAmount: "1",
  },
};

describe("indexed revision transition", () => {
  it.each([false, true])("previews a proposed active unit without publishing it (canonical=%s)", async canonical => {
    const { oldInventory, storage, secondCatalog } = await revisionFixture(canonical);
    await oldInventory.stock.receive({ operationId: "pieces", occurredAtEpochMs: time1,
      to: { itemId: "subject", placementNodeId: "room" }, amount: stockAmount("20", "piece") });
    const before = await storage.readSegmentedStockHead();
    const worlds = vi.spyOn(storage, "readWorld");
    const extension = {
      /** New definition for this preview only. */
      itemRevisions: [secondCatalog.itemRevision(request.toRevisionId)],
      /** Switch the selected pointer in the preview. */
      activeItemRevisionIds: { subject: request.toRevisionId },
    };
    const preview = await oldInventory.stock.planRevisionTransition(request, extension);
    expect(preview.applicable).toBe(true);
    expect(preview.lines).toHaveLength(1);
    if (!canonical) expect(worlds).not.toHaveBeenCalled();
    expect(await storage.readSegmentedStockHead()).toEqual(before);
    expect((await oldInventory.catalog.activeItem("subject")).revisionId).toBe(request.fromRevisionId);
    await oldInventory.catalog.extend({ operationId: "publish-boxes", occurredAtEpochMs: time1, extension });
    expect((await oldInventory.stock.planRevisionTransition(request)).lines).toEqual(preview.lines);
  });

  it("preserves revision preview failure when the diagnostic head read fails", async () => {
    const { inventory, storage } = await revisionFixture();
    await inventory.catalog.publish({
      /** Publish the actual target before its read-only preview. */
      operationId: "diagnostic-transition-target",
      /** Admission precedes the preview cut. */
      occurredAtEpochMs: time2,
    });

    /** Retain the accepted publication before a dependency read fails. */
    const before = storage.readSegmentedStockHead();
    const planningError = new Error("Selected dependency read failed.");
    const probeError = new Error("Diagnostic publication head failed.");
    /** Only the head probe after dependency failure rejects. */
    let dependencyFailed = false;
    let diagnosticReads = 0;
    const readHead = storage.readSegmentedStockHead.bind(storage);
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => {
      if (dependencyFailed) { diagnosticReads += 1; throw probeError; }
      return readHead();
    });
    const dependency = vi.spyOn(storage, "readSegmentedRevisionDependencies").mockImplementation(() => {
      dependencyFailed = true;
      throw planningError;
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Diagnostic recovery requested a world."));
    try {
      await expect(inventory.stock.planRevisionTransition(request)).rejects.toBe(planningError);
      expect(dependency).toHaveBeenCalledTimes(1);
      expect(diagnosticReads).toBe(1);
      expect(world).not.toHaveBeenCalled();
    } finally {
      world.mockRestore(); dependency.mockRestore(); head.mockRestore();
    }
    expect(storage.readSegmentedStockHead()).toEqual(before);
  });


  it("retains public kernel transition admission and exact paired quantities", async () => {
    const { oldInventory, inventory, storage, firstCatalog, secondCatalog } = await revisionFixture();
    await oldInventory.stock.receive({ operationId: "kernel-transition-source", occurredAtEpochMs: time1,
      to: { itemId: "subject", placementNodeId: "store" }, amount: stockAmount("20", "piece") });
    await inventory.catalog.publish({ operationId: "kernel-transition-target", occurredAtEpochMs: time2 });
    const plan = await inventory.stock.planRevisionTransition(request);
    expect(plan.applicable).toBe(true);
    const before = await storage.readWorld();
    const command = { operationId: "kernel-transition", occurredAtEpochMs: time3,
      transition: plan.evidence, lines: plan.lines };
    const event = createInventoryRevisionTransitionEvent({ ...command, catalog: secondCatalog });
    expect(event.kind).toBe(InventoryEventKind.RevisionTransition);
    expect(event.operationId).toBe(command.operationId);
    expect(event.revisionTransition).toEqual(plan.evidence);
    expect(event.stockEffects.map(({ itemRevisionId, measurementsDelta }) => ({
      itemRevisionId, quantity: measurementsDelta.primary.quantity,
    }))).toEqual([
      { itemRevisionId: "subject-v1", quantity: parseQuantity("-20", "piece") },
      { itemRevisionId: "subject-v2", quantity: parseQuantity("2", "box") },
    ]);
    expect(event.positiveLayerProvenanceTransfers?.map(({ from, to }) => ({
      fromRevision: from.itemRevisionId, toRevision: to.itemRevisionId,
      fromPlacement: from.placementNodeId, toPlacement: to.placementNodeId,
    }))).toEqual([{ fromRevision: "subject-v1", toRevision: "subject-v2",
      fromPlacement: "store", toPlacement: "store" }]);
    // The public admitted constructor still rejects a catalogue missing the target.
    expect(() => createInventoryRevisionTransitionEvent({ ...command, catalog: firstCatalog }))
      .toThrow("subject-v2");
    expect(await storage.readWorld()).toEqual(before);
    expect(await storage.readOperation(command.operationId)).toBeUndefined();
  });

  it("replays a completed transition before current catalogue reads after unrelated physical writes", async () => {
    const { oldInventory, inventory, storage } = await revisionFixture();
    await oldInventory.stock.receive({ operationId: "replay-source", occurredAtEpochMs: time1,
      to: { itemId: "subject", placementNodeId: "store" }, amount: stockAmount("20", "piece") });
    await inventory.catalog.publish({ operationId: "replay-target", occurredAtEpochMs: time2 });
    const plan = await inventory.stock.planRevisionTransition(request);
    const changedPlan = await inventory.stock.planRevisionTransition({
      ...request, conversion: { sourceAmount: "2", targetAmount: "1" },
    });
    const command = { operationId: "replay-transition", occurredAtEpochMs: time3, plan };
    const first = await inventory.stock.transitionRevision(command);
    const retained = await storage.readOperation(command.operationId);
    /** A real canonical publisher advances stock without entering the reader under observation. */
    const peer = createInventoryOnce({ storage: {
      ...canonicalForwardingStorage(storage),
      /** Keep the legitimate canonical peer independent of the replay route's whole-world guard. */
      readWorld: storage.readWorld.bind(storage),
    }, clock: clockAt(time3) });
    const readRecords = storage.readInventoryCatalogRecords.bind(storage);
    /** Every captured definition read is followed by an ordinary unrelated stock publication. */
    let publications = 1;
    await peer.stock.receive({ operationId: "transition-replay-peer-1", occurredAtEpochMs: time3,
      to: { itemId: "unrelated", placementNodeId: "elsewhere" }, amount: stockAmount("1", "piece") });
    /** The adapter protocol permits asynchronous keyed reads even though this reference reader is synchronous. */
    const reader: InventoryCatalogKeyedReader = storage;
    const definitions = vi.spyOn(reader, "readInventoryCatalogRecords").mockImplementation(async (input) => {
      const rows = await readRecords(input);
      publications += 1;
      await peer.stock.receive({ operationId: `transition-replay-peer-${publications}`, occurredAtEpochMs: time3,
        to: { itemId: "unrelated", placementNodeId: "elsewhere" }, amount: stockAmount("1", "piece") });
      return rows;
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Transition replay used the canonical world route."));
    const relationships = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(() => {
      throw new Error("Transition replay queried current catalogue relationships.");
    });
    try {
      expect(await inventory.stock.transitionRevision(command)).toEqual({ ...first, replayed: true });
      expect(publications).toBe(1);
      await expect(inventory.stock.transitionRevision({ ...command, plan: changedPlan })).rejects.toThrow("changed intent");
      expect(await storage.readOperation(command.operationId)).toEqual(retained);
      expect(definitions).not.toHaveBeenCalled();
      expect(relationships).not.toHaveBeenCalled();
      expect(world).not.toHaveBeenCalled();
    } finally {
      definitions.mockRestore(); relationships.mockRestore(); world.mockRestore();
    }
    expect(storage.readPositionSegment().positionsByItemRevision("subject-v2").map(({ measurements }) => measurements.primary.quantity))
      .toEqual([parseQuantity("2", "box")]);
    expect(storage.readPositionSegment().positionsByItemRevision("unrelated-v1").map(({ measurements }) => measurements.primary.quantity))
      .toEqual([parseQuantity(String(publications), "piece")]);
  });
  it.each([false, true])("uses the configured genesis catalogue for an empty revision preview (canonical=%s)", async (canonical) => {
    const source = defineScalarInventoryItem({ itemId: "subject", revisionId: "subject-v1", axisId: "count", unit: "piece" });
    const target = defineInventoryItem({ ...source, revisionId: "subject-v2",
      primaryAxis: { ...source.primaryAxis, unit: unitCode("box") } });
    const catalog = defineInventoryCatalog({ itemRevisions: [source, target],
      activeItemRevisionIds: { subject: target.revisionId } });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage: canonical ? canonicalForwardingStorage(storage) : storage, clock: clockAt(time3) });
    const before = await storage.readWorld();
    const world = vi.spyOn(storage, "readWorld");
    try {
      const plan = await inventory.stock.planRevisionTransition(request);
      expect(plan.applicable).toBe(false);
      expect(plan.blockers.map(({ code }) => code)).toEqual(["no-stock"]);
      expect(plan.worldRevision).toBe(before.revision);
      expect(world).toHaveBeenCalledTimes(canonical ? 1 : 0);
    } finally {
      world.mockRestore();
    }
    expect(await storage.readWorld()).toEqual(before);
  });

  it.each([false, true])("keeps the published catalogue after genesis despite stale configuration (canonical=%s)", async (canonical) => {
    const { oldInventory, inventory, storage } = await revisionFixture(canonical);
    await inventory.catalog.publish({ operationId: "publish-target-preview", occurredAtEpochMs: time1 });
    const before = await storage.readWorld();
    const expected = planInventoryRevisionTransition(before, request);
    const world = vi.spyOn(storage, "readWorld");
    try {
      const plan = await oldInventory.stock.planRevisionTransition(request);
      expect(plan).toEqual(expected);
      expect(plan.blockers.map(({ code }) => code)).toEqual(["no-stock"]);
      expect(world).toHaveBeenCalledTimes(canonical ? 1 : 0);
    } finally {
      world.mockRestore();
    }
    expect(await storage.readWorld()).toEqual(before);
  });

  it.each([false, true])("protects source claims at an earlier durable cut after a later recorded release (canonical=%s)", async (canonical) => {
    const { oldInventory, inventory, storage, route, firstCatalog } = await revisionFixture(canonical);
    await oldInventory.stock.receive({ operationId: "receive-source", occurredAtEpochMs: time1,
      to: { itemId: "subject", placementNodeId: "store" }, amount: stockAmount("20", "piece") });
    await oldInventory.reservations.reserve({ operationId: "reserve-source", reservationId: "source-claim",
      itemRevisionId: "subject-v1", selector: { itemId: "subject", placementNodeIds: ["store"] },
      requested: parseQuantity("10", "piece"), createdAtEpochMs: time1 });
    const later = createInventoryOnce({ catalog: firstCatalog, storage: route, clock: clockAt(time3 + 1_000) });
    await later.reservations.release({ operationId: "future-release-source", reservationId: "source-claim",
      occurredAtEpochMs: time3 + 1_000 });
    await inventory.catalog.publish({ operationId: "publish-target", occurredAtEpochMs: time2 });
    expect(storage.readSegmentedReservationState({ reservationId: "source-claim" }).reservation?.status).toBe("released");
    const readWorld = canonical ? undefined : vi.spyOn(storage, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    const plan = await inventory.stock.planRevisionTransition(request);
    expect(plan.applicable).toBe(true);
    const before = storage.readSegmentedStockHead();
    await expect(inventory.stock.transitionRevision({ operationId: "transition-before-release", occurredAtEpochMs: time3, plan }))
      .rejects.toThrow("Inventory reservations cannot all be fulfilled simultaneously: source-claim.");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(await storage.readOperation("transition-before-release")).toBeUndefined();
    expect(storage.readPositionSegment().positionsByItemRevision("subject-v1").map(
      /** Rejection preserves every source key and its complete exact quantity. */
      ({ key, measurements }) => [key, measurements.primary.quantity],
    )).toEqual([[
      {
        /** The rejected operation leaves the original item in stock. */
        itemId: "subject",
        /** No source stock has transitioned to v2. */
        itemRevisionId: "subject-v1",
        /** The claimed stock remains at the original store. */
        placementNodeId: "store",
      },
      parseQuantity("20", "piece"),
    ]]);
    expect(storage.readPositionSegment().positionsByItemRevision("subject-v2")).toEqual([]);
    if (readWorld !== undefined) expect(readWorld).not.toHaveBeenCalled();
  });

  /** A release before the transition cut frees its stock even when the release is recorded later. */
  it.each([false, true])("uses a backdated source release at an earlier durable cut (canonical=%s)", async (canonical) => {
    const { oldInventory, inventory, storage, route, firstCatalog } = await revisionFixture(canonical);
    await oldInventory.stock.receive({ operationId: "backdated-source-stock", occurredAtEpochMs: time1,
      to: { itemId: "subject", placementNodeId: "store" }, amount: stockAmount("20", "piece") });
    await oldInventory.reservations.reserve({ operationId: "backdated-source-reserve", reservationId: "source-claim",
      itemRevisionId: "subject-v1", selector: { itemId: "subject", placementNodeIds: ["store"] },
      requested: parseQuantity("10", "piece"), createdAtEpochMs: time1 });
    /** Recording occurs after the transition cut, while the actual release happened before that cut. */
    const later = createInventoryOnce({ catalog: firstCatalog, storage: route, clock: clockAt(time3 + 1_000) });
    await later.reservations.release({ operationId: "backdated-release-source", reservationId: "source-claim",
      occurredAtEpochMs: time2 });
    await inventory.catalog.publish({ operationId: "backdated-publish-target", occurredAtEpochMs: time2 });
    expect(storage.readSegmentedReservationState({ reservationId: "source-claim" }).reservation?.lastChangedAtEpochMs).toBe(time2);
    /** Only the scoped route forbids canonical materialization; both routes must honor occurrence-time release. */
    const readWorld = canonical ? undefined : vi.spyOn(storage, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    const plan = await inventory.stock.planRevisionTransition(request);
    expect(plan.applicable).toBe(true);
    /** The accepted transition must publish both revision legs exactly once at the earlier record clock. */
    const before = storage.readSegmentedStockHead();
    const transitioned = await inventory.stock.transitionRevision({
      operationId: "transition-after-backdated-release", occurredAtEpochMs: time3, plan,
    });
    expect(transitioned.replayed).toBe(false);
    expect(transitioned.event.kind).toBe(InventoryEventKind.RevisionTransition);
    expect(storage.readSegmentedStockHead()).toEqual({
      ...before, worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1,
    });
    expect(storage.readPositionSegment().positionsByItemRevision("subject-v1")).toEqual([]);
    expect(storage.readPositionSegment().positionsByItemRevision("subject-v2").map(({ key, measurements }) => [key, measurements.primary.quantity]))
      .toEqual([[{ itemId: "subject", itemRevisionId: "subject-v2", placementNodeId: "store" }, parseQuantity("2", "box")]]);
    if (readWorld !== undefined) expect(readWorld).not.toHaveBeenCalled();
  });

  /** A protected form rewrite retains target claims after their original stock was lost. */
  it.each([false, true])("protects target claims when transition capacity has no pre-event row (canonical=%s)", async (canonical) => {
    const { oldInventory, inventory, storage } = await revisionFixture(canonical);
    await oldInventory.stock.receive({
      /** Seed source stock for a real conversion. */
      operationId: "missing-target-source",
      /** Source stock predates target publication. */
      occurredAtEpochMs: time1,
      /** Both forms occupy the same physical pool. */
      to: { itemId: "subject", placementNodeId: "store" },
      /** Twenty pieces convert into two boxes. */
      amount: stockAmount("20", "piece"),
    });
    await inventory.catalog.publish({
      /** Activate the target before its claim is admitted. */
      operationId: "missing-target-publish",
      /** Retain the old physical rows under their immutable form. */
      occurredAtEpochMs: time2,
    });
    await inventory.stock.receive({
      /** Real stock supplies the original target claim. */
      operationId: "missing-target-stock",
      /** Receive before reserving the target quantity. */
      occurredAtEpochMs: time2,
      /** The rewrite will recreate this same target position. */
      to: { itemId: "subject", placementNodeId: "store" },
      /** Fully cover admission before the later loss. */
      amount: stockAmount("3", "box"),
    });
    const admitted = await inventory.reservations.reserve({
      /** Establish the claim through supported admission. */
      operationId: "missing-target-reserve",
      /** Retain this claim through the physical loss. */
      reservationId: "missing-target-claim",
      /** Demand belongs to the new immutable form. */
      itemRevisionId: "subject-v2",
      /** Only the recreated target pool can fund the claim. */
      selector: { itemId: "subject", placementNodeIds: ["store"] },
      /** Two converted boxes alone cannot cover three. */
      requested: parseQuantity("3", "box"),
      /** Admission has genuine original backing. */
      createdAtEpochMs: time2,
    });
    await inventory.stock.issue({
      /** Physical loss must not be vetoed by the active claim. */
      operationId: "missing-target-loss",
      /** Remove stock after the supported admission. */
      occurredAtEpochMs: time2,
      /** No target row remains for pre-event discovery. */
      from: { itemId: "subject", placementNodeId: "store" },
      /** Preserve the active three-box demand without backing. */
      amount: stockAmount("3", "box"),
    });
    expect(storage.readPositionSegment().positionsByItemRevision("subject-v2")).toEqual([]);
    expect((await inventory.read.reservationFeasibility(time3)).groups.map(
      /** Observe the actual shortage before the rewrite. */
      ({ shortage }) => shortage,
    )).toEqual([parseQuantity("3", "box")]);
    const world = vi.spyOn(storage, "readWorld");
    if (!canonical) world.mockRejectedValue(new Error("Native transition requested the complete world."));
    try {
      const plan = await inventory.stock.planRevisionTransition(request);
      expect(plan.applicable).toBe(true);
      const before = storage.readSegmentedStockHead();
      /** Rejection must preserve every source key and measurement, not only its total quantity. */
      const sourceBefore = storage.readPositionSegment().positionsByItemRevision("subject-v1");
      await expect(inventory.stock.transitionRevision({
        /** This explicit form rewrite must protect its target component. */
        operationId: "missing-target-transition",
        /** Test both legs against the still-active target demand. */
        occurredAtEpochMs: time3,
        /** Use the actual public preview. */
        plan,
      })).rejects.toThrow("Inventory reservations cannot all be fulfilled simultaneously: missing-target-claim.");
      expect(storage.readSegmentedStockHead()).toEqual(before);
      expect(await storage.readOperation("missing-target-transition")).toBeUndefined();
      expect(await inventory.read.reservation("missing-target-claim")).toEqual(admitted.reservation);
      const sourceAfter = storage.readPositionSegment().positionsByItemRevision("subject-v1");
      expect(sourceAfter).toEqual(sourceBefore);
      expect(sourceAfter.map(
        /** Rejection preserves the original physical source quantity. */
        ({ measurements }) => measurements.primary.quantity,
      )).toEqual([parseQuantity("20", "piece")]);
      expect(storage.readPositionSegment().positionsByItemRevision("subject-v2")).toEqual([]);
      await inventory.stock.receive({
        /** Ordinary receipt may partially fund a shortage without a veto. */
        operationId: "missing-target-top-up",
        /** Preserve the active claim at the same cut. */
        occurredAtEpochMs: time3,
        /** One box makes the two-box rewrite fully funded. */
        to: { itemId: "subject", placementNodeId: "store" },
        /** An existing shortage does not block physical receive. */
        amount: stockAmount("1", "box"),
      });
      const fundedPlan = await inventory.stock.planRevisionTransition(request);
      expect(fundedPlan.applicable).toBe(true);
      const applied = await inventory.stock.transitionRevision({
        /** Reuse the identity rejected before any operation was retained. */
        operationId: "missing-target-transition",
        /** Apply the newly funded form rewrite. */
        occurredAtEpochMs: time3,
        /** This fresh preview includes the ordinary top-up. */
        plan: fundedPlan,
      });
      expect(applied.replayed).toBe(false);
      expect(storage.readPositionSegment().positionsByItemRevision("subject-v1")).toEqual([]);
      expect(storage.readPositionSegment().positionsByItemRevision("subject-v2").map(
        /** Exact target capacity now covers all retained demand. */
        ({ measurements }) => measurements.primary.quantity,
      )).toEqual([parseQuantity("3", "box")]);
      expect(await inventory.read.reservation("missing-target-claim")).toEqual(admitted.reservation);
      if (!canonical) expect(world).not.toHaveBeenCalled();
    } finally {
      world.mockRestore();
    }
  });

  it.each([false, true])("transitions selected stock despite a disconnected target-revision shortage and replays exactly (canonical=%s)", async (canonical) => {
    const { oldInventory, inventory, storage } = await revisionFixture(canonical);
    for (const [lotId, quantity] of [["A", "20"], ["B", "10"]] as const) {
      await oldInventory.stock.receive({ operationId: `receive-source-${lotId}`, occurredAtEpochMs: time1,
        to: { itemId: "subject", placementNodeId: "store", lotId }, amount: stockAmount(quantity, "piece") });
    }
    await oldInventory.stock.receive({ operationId: "receive-unrelated", occurredAtEpochMs: time1,
      to: { itemId: "unrelated", placementNodeId: "elsewhere" }, amount: stockAmount("1", "piece") });
    await inventory.catalog.publish({ operationId: "publish-target", occurredAtEpochMs: time2 });
    await inventory.stock.receive({ operationId: "receive-target-B", occurredAtEpochMs: time2,
      to: { itemId: "subject", placementNodeId: "store", lotId: "B" }, amount: stockAmount("2", "box") });
    await inventory.reservations.reserve({ operationId: "reserve-target-B", reservationId: "disconnected-claim",
      itemRevisionId: "subject-v2", selector: { itemId: "subject", placementNodeIds: ["store"], lotIds: ["B"] },
      requested: parseQuantity("2", "box"), createdAtEpochMs: time2 });
    await inventory.stock.issue({ operationId: "shorten-target-B", occurredAtEpochMs: time2,
      from: { itemId: "subject", placementNodeId: "store", lotId: "B" }, amount: stockAmount("1", "box") });
    /** Retain the complete disconnected shortage claim before preview or publication can affect it. */
    const disconnectedClaim = storage.readSegmentedReservationState({
      /** The lot B claim must survive a transition confined to lot A. */
      reservationId: "disconnected-claim",
    }).reservation;
    if (disconnectedClaim === undefined) throw new Error("Missing the disconnected target-revision claim.");
    expect(disconnectedClaim.requested).toEqual(parseQuantity("2", "box"));
    const selectedRequest = { ...request, selector: { itemId: "subject", placementNodeIds: ["store"], lotIds: ["A"] } };
    const expected = planInventoryRevisionTransition(await storage.readWorld(), selectedRequest);
    const readPool = storage.readSegmentedStockPool.bind(storage);
    const pools = vi.spyOn(storage, "readSegmentedStockPool").mockImplementation((input) => {
      expect(["subject-v1", "subject-v2"]).toContain(input.itemRevisionId);
      expect(input.physicalOnly).toBe(true);
      return readPool(input);
    });
    const readWorld = canonical ? undefined : vi.spyOn(storage, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    const before = storage.readSegmentedStockHead();
    const plan = await inventory.stock.planRevisionTransition(selectedRequest);
    expect(plan).toEqual(expected);
    if (!canonical) expect(pools.mock.calls.map(
      /** This observation ends before mutation may legitimately acquire reservation backing from lot B. */
      ([input]) => input,
    )).toEqual([{
      selector: { itemId: "subject", placementNodeIds: ["store"], lotIds: ["A"], itemRevisionIds: ["subject-v1"] },
      itemRevisionId: "subject-v1", physicalOnly: true, reservationAtEpochMs: 0,
    }]);
    // A second real preview supplies coherent request, evidence and lines for the changed-intent retry.
    const changedPlan = await inventory.stock.planRevisionTransition({
      ...selectedRequest, conversion: { sourceAmount: "2", targetAmount: "1" },
    });
    expect(changedPlan.applicable).toBe(true);
    expect(changedPlan.worldRevision).toBe(plan.worldRevision);
    expect(changedPlan.evidence).not.toEqual(plan.evidence);
    expect(changedPlan.lines).not.toEqual(plan.lines);
    expect(storage.readSegmentedStockHead()).toEqual(before);
    const command = { operationId: "transition-selected", occurredAtEpochMs: time3, plan };
    const result = await inventory.stock.transitionRevision(command);
    expect(storage.readSegmentedReservationState({
      /** Compare the full retained claim, including status and allocation state, immediately after transition. */
      reservationId: "disconnected-claim",
    }).reservation).toEqual(disconnectedClaim);
    expect(result.event.kind).toBe(InventoryEventKind.RevisionTransition);
    expect(result.event.stockEffects.map(({ position, measurementsDelta }) => [position.itemRevisionId, position.lotId, measurementsDelta.primary.quantity]))
      .toEqual([["subject-v1", "A", parseQuantity("-20", "piece")], ["subject-v2", "A", parseQuantity("2", "box")]]);
    expect(storage.readSegmentedStockHead().worldRevision).toBe(before.worldRevision + 1);
    expect(storage.readPositionSegment().positionsByItemRevision("subject-v1").map(({ key, measurements }) => [key.lotId, measurements.primary.quantity]))
      .toEqual([["B", parseQuantity("10", "piece")]]);
    expect(storage.readPositionSegment().positionsByItemRevision("subject-v2").map(({ key, measurements }) => [key.lotId, measurements.primary.quantity]))
      .toEqual([["A", parseQuantity("2", "box")], ["B", parseQuantity("1", "box")]]);
    if (!canonical) expect(pools).toHaveBeenCalled();
    pools.mockRestore();
    await inventory.stock.receive({ operationId: "later-unrelated-receipt", occurredAtEpochMs: time3,
      to: { itemId: "unrelated", placementNodeId: "elsewhere" }, amount: stockAmount("1", "piece") });
    const replayHead = storage.readSegmentedStockHead();
    const dependencies = vi.spyOn(storage, "readSegmentedRevisionDependencies").mockImplementation(() => { throw new Error("Replay must not replan current dependencies"); });
    expect(await inventory.stock.transitionRevision(command)).toEqual({ ...result, replayed: true });
    expect(storage.readSegmentedStockHead()).toEqual(replayHead);
    await expect(inventory.stock.transitionRevision({ ...command, plan: changedPlan }))
      .rejects.toThrow("Inventory operationId was retried with changed intent.");
    expect(storage.readSegmentedStockHead()).toEqual(replayHead);
    expect(dependencies).not.toHaveBeenCalled();
    if (!canonical) expect(readWorld).not.toHaveBeenCalled();
  });

  it("keeps expired current claims, open counts and unfinished transfers as revision-wide blockers outside the selected lot", async () => {
    const { oldInventory, inventory, storage } = await revisionFixture();
    for (const lotId of ["A", "B"]) {
      await oldInventory.stock.receive({ operationId: `receive-${lotId}`, occurredAtEpochMs: time1,
        to: { itemId: "subject", placementNodeId: "store", lotId }, amount: stockAmount("20", "piece") });
    }
    for (const prefix of ["z", "a"]) {
      await oldInventory.reservations.reserve({ operationId: `${prefix}-reserve-B`, reservationId: `${prefix}-expired-current-B`,
        itemRevisionId: "subject-v1", selector: { itemId: "subject", placementNodeIds: ["store"], lotIds: ["B"] },
        requested: parseQuantity("1", "piece"), createdAtEpochMs: time1, expiresAtEpochMs: time2 });
      await oldInventory.counts.start({ operationId: `${prefix}-start-count-B`, countId: `${prefix}-count-B`, itemRevisionId: "subject-v1",
        selector: { itemId: "subject", placementNodeIds: ["store"], lotIds: ["B"] }, startedAtEpochMs: time1 });
      await oldInventory.transfers.prepare({ operationId: `${prefix}-prepare-B`, transferId: `${prefix}-transfer-B`, occurredAtEpochMs: time1,
        transitPlacementNodeId: "transit", destinationPlacementNodeId: "destination",
        lines: [{ lineId: "line-B", itemRevisionId: "subject-v1",
          from: { itemId: "subject", placementNodeId: "store", lotId: "B" }, amount: stockAmount("2", "piece") }] });
    }
    await inventory.catalog.publish({ operationId: "publish-target", occurredAtEpochMs: time2 });
    const selected = { ...request, selector: { itemId: "subject", placementNodeIds: ["store"], lotIds: ["A"] } };
    const expected = planInventoryRevisionTransition(await storage.readWorld(), selected);
    const readDependencies = storage.readSegmentedRevisionDependencies.bind(storage);
    const dependencies = vi.spyOn(storage, "readSegmentedRevisionDependencies").mockImplementation((revisionId) => {
      expect(revisionId).toBe("subject-v1");
      return readDependencies(revisionId);
    });
    const readWorld = vi.spyOn(storage, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    const plan = await inventory.stock.planRevisionTransition(selected);
    expect(plan).toEqual(expected);
    expect(plan.blockers.map(({ code, message }) => [code, message.split("'")[1]])).toEqual([
      ["active-reservation", "a-expired-current-B"], ["active-reservation", "z-expired-current-B"],
      ["active-count", "a-count-B"], ["active-count", "z-count-B"],
      ["active-transfer", "a-transfer-B"], ["active-transfer", "z-transfer-B"],
    ]);
    expect(plan.lines.map(({ from }) => from.lotId)).toEqual(["A"]);
    await expect(inventory.stock.transitionRevision({ operationId: "blocked-transition", occurredAtEpochMs: time3, plan }))
      .rejects.toThrow("Revision-transition preview is blocked");
    expect(await storage.readOperation("blocked-transition")).toBeUndefined();
    expect(dependencies).toHaveBeenCalledTimes(1);
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("rejects stale approvals and retries a preview whose selected reads cross a publication", async () => {
    const { oldInventory, inventory, storage } = await revisionFixture();
    await oldInventory.stock.receive({ operationId: "receive-source", occurredAtEpochMs: time1,
      to: { itemId: "subject", placementNodeId: "store" }, amount: stockAmount("20", "piece") });
    await inventory.catalog.publish({ operationId: "publish-target", occurredAtEpochMs: time2 });
    const readWorld = vi.spyOn(storage, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    const stale = await inventory.stock.planRevisionTransition(request);
    await inventory.stock.receive({ operationId: "change-before-approval", occurredAtEpochMs: time3,
      to: { itemId: "unrelated", placementNodeId: "elsewhere" }, amount: stockAmount("1", "piece") });
    /** Accepted publication cut after the real competing change and before stale approval. */
    const headBeforeApproval = storage.readSegmentedStockHead();
    /** Complete source partition that stale approval must leave unchanged. */
    const sourceBeforeApproval = await inventory.read.positions({
      /** Stable item identity owning the selected physical stock or claim. */
      itemId: "subject",
      /** Exact retained revision partition compared at the rejected approval cut. */
      itemRevisionIds: [request.fromRevisionId] });
    /** Complete target partition that stale approval must not populate or change. */
    const targetBeforeApproval = await inventory.read.positions({
      /** Stable item identity owning the selected physical stock or claim. */
      itemId: "subject",
      /** Exact retained revision partition compared at the rejected approval cut. */
      itemRevisionIds: [request.toRevisionId] });
    await expect(inventory.stock.transitionRevision({
      /** Stable identity of this fixture's public command. */
      operationId: "stale-transition",
      /** Physical occurrence time declared by this public command. */
      occurredAtEpochMs: time3,
      /** Previously accepted preview that the stale approval must reject. */
      plan: stale }))
      .rejects.toThrow("Revision-transition preview is stale");
    expect(storage.readSegmentedStockHead()).toEqual(headBeforeApproval);
    expect(await inventory.read.positions({
      /** Stable item identity owning the selected physical stock or claim. */
      itemId: "subject",
      /** Exact retained revision partition compared at the rejected approval cut. */
      itemRevisionIds: [request.fromRevisionId] })).toEqual(sourceBeforeApproval);
    expect(await inventory.read.positions({
      /** Stable item identity owning the selected physical stock or claim. */
      itemId: "subject",
      /** Exact retained revision partition compared at the rejected approval cut. */
      itemRevisionIds: [request.toRevisionId] })).toEqual(targetBeforeApproval);
    expect(await storage.readOperation("stale-transition")).toBeUndefined();
    const planningStorage: InventoryDurableStorage & InventorySegmentedStockPlanningCapability = storage;
    const readPool = planningStorage.readSegmentedStockPool.bind(planningStorage);
    /** Change the selected source quantity after the first pool read so the retry must replace its old rows. */
    let interleave = true;
    const pools = vi.spyOn(planningStorage, "readSegmentedStockPool").mockImplementation(async (input) => {
      const selected = await readPool(input);
      if (interleave) {
        interleave = false;
        await inventory.stock.receive({ operationId: "change-during-preview", occurredAtEpochMs: time3,
          to: { itemId: "subject", placementNodeId: "store" },
          itemRevisionId: "subject-v1", amount: stockAmount("10", "piece") });
      }
      return selected;
    });
    const fresh = await inventory.stock.planRevisionTransition(request);
    expect(fresh.applicable).toBe(true);
    /** The replacement pool has thirty source pieces, converted by the unchanged ten-to-one rule. */
    expect(fresh.lines).toHaveLength(1);
    expect(fresh.lines[0]?.from).toEqual({ itemId: "subject", itemRevisionId: "subject-v1", placementNodeId: "store" });
    expect(fresh.lines[0]?.sourceMeasurements.primary.quantity).toEqual(parseQuantity("30", "piece"));
    expect(fresh.lines[0]?.targetMeasurements.primary.quantity).toEqual(parseQuantity("3", "box"));
    expect(fresh.worldRevision).toBe(storage.readSegmentedStockHead().worldRevision);
    expect(pools).toHaveBeenCalledTimes(2);
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("preserves a serialized carrier and its cargo while changing the frozen revision", async () => {
    const { oldInventory, inventory, storage } = await revisionFixture();
    await oldInventory.stock.receive({ operationId: "receive-carrier", occurredAtEpochMs: time1,
      to: { itemId: "subject", placementNodeId: "store", serialId: "serial" }, amount: stockAmount("1", "piece") });
    await oldInventory.placement.define({ operationId: "define-carrier", occurredAtEpochMs: time1, nodeId: "carrier",
      placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "subject", serialId: "serial" } } });
    await oldInventory.stock.receive({ operationId: "receive-cargo", occurredAtEpochMs: time1,
      to: { itemId: "unrelated", placementNodeId: "carrier" }, amount: stockAmount("2", "piece") });
    await inventory.catalog.publish({ operationId: "publish-target", occurredAtEpochMs: time2 });
    const cargo = storage.readPositionSegment().positionsByPlacement("carrier");
    /** Read the current published placement generation on every call, including after transition. */
    const readPlacement = storage.readPlacementSegment.bind(storage);
    const children = vi.fn(() => { throw new Error("Unrelated child enumeration"); });
    const placement = vi.spyOn(storage, "readPlacementSegment").mockImplementation(() => ({
      ...readPlacement(),
      /** Keep the enumeration trap while forwarding parent reads to the current generation. */
      childNodeIds: children,
    }));
    /** Record the actual adapter-owned planner reader, not only the facade's separate placement reader. */
    const plannerChildReads: string[] = [];
    const planEmbodiment = embodimentPlanner.planInventorySegmentedEmbodiment;
    const planner = vi.spyOn(embodimentPlanner, "planInventorySegmentedEmbodiment").mockImplementation(
      /** The public transition supplies the real committed event and validated final-stock reader; only observe child reads. */
      (input) => planEmbodiment({
        ...input,
        /** Preserve every captured reader and forward child enumeration to the same real adapter generation. */
        reader: {
          ...input.reader,
          /** Count this exact planner callback while preserving its normal result. */
          childNodeIds: (nodeId) => {
            plannerChildReads.push(nodeId);
            return input.reader.childNodeIds(nodeId);
          },
        },
      }));
    const readWorld = vi.spyOn(storage, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    try {
      const plan = await inventory.stock.planRevisionTransition({ ...request, conversion: { sourceAmount: "1", targetAmount: "1" } });
      expect(plan.applicable).toBe(true);
      const result = await inventory.stock.transitionRevision({ operationId: "transition-carrier", occurredAtEpochMs: time3, plan });
      expect(result.event.stockEffects).toHaveLength(2);
      expect(storage.readPositionSegment().positivePositionBySerial("subject", "serial")?.key.itemRevisionId).toBe("subject-v2");
      expect(storage.readSegmentedEmbodimentNodeId({ itemId: "subject", serialId: "serial" })).toBe("carrier");
      expect(storage.readPlacementSegment().parentNodeId("carrier")).toBe("store");
      expect(storage.readPositionSegment().positionsByPlacement("carrier")).toEqual(cargo);
      expect(planner.mock.calls.some(([input]) => input.event.operationId === "transition-carrier")).toBe(true);
      expect(plannerChildReads).toEqual([]);
      expect(children).not.toHaveBeenCalled();
      expect(readWorld).not.toHaveBeenCalled();
    } finally {
      planner.mockRestore(); placement.mockRestore(); readWorld.mockRestore();
    }
  });

  it("repairs the frozen transition atomically after interruption before publication", /** Check physical replacement, durable completion and the complete shared head before further retry. */ async () => {
    /** Arm one failure immediately before the transition publishes, then permit repair. */
    let interrupt = false;
    const storage = createInMemoryInventoryDurableStorage({
      guarantee: InventoryStorageGuarantee.OptimisticRepairable,
      failpoint: ({ operationId, stage, timing }) => {
        if (interrupt && operationId === "transition-repair" && stage === InventoryStorageWriteStage.PublishWorld && timing === "before") {
          interrupt = false;
          throw new Error("Interrupted transition publication");
        }
      },
    });
    const { oldInventory, inventory } = await revisionFixture(false, storage);
    await oldInventory.stock.receive({ operationId: "receive-source", occurredAtEpochMs: time1,
      to: { itemId: "subject", placementNodeId: "store" }, amount: stockAmount("20", "piece") });
    await inventory.catalog.publish({ operationId: "publish-target", occurredAtEpochMs: time2 });
    const readWorld = vi.spyOn(storage, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    const plan = await inventory.stock.planRevisionTransition(request);
    const before = storage.readSegmentedStockHead();
    const source = storage.readPositionSegment().positionsByItemRevision("subject-v1");
    const command = { operationId: "transition-repair", occurredAtEpochMs: time3, plan };
    interrupt = true;
    await expect(inventory.stock.transitionRevision(command)).rejects.toThrow("Interrupted transition publication");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(storage.readPositionSegment().positionsByItemRevision("subject-v1")).toEqual(source);
    expect(storage.readPositionSegment().positionsByItemRevision("subject-v2")).toEqual([]);
    /** Capture the native event before repair so a regenerated event cannot pass the same transition evidence. */
    const applying = await storage.readOperation(command.operationId);
    expect(applying?.state).toBe(InventoryDurableOperationState.Applying);
    if (applying === undefined) throw new Error("Missing the retained Applying transition.");
    /** The native Applying plan retains the complete original event, including provenance. */
    const frozenEvent = applying.segmentedPlan?.event;
    if (frozenEvent === undefined) throw new Error("Missing the frozen transition event.");
    /** The retained row fixes the complete receipt before repair publishes anything. */
    const frozenReceipt = applying.receipt;
    const repaired = await inventory.stock.transitionRevision(command);
    const completed = await storage.readOperation(command.operationId);
    expect(completed?.state).toBe(InventoryDurableOperationState.Completed);
    expect(completed?.event).toEqual(frozenEvent);
    expect(completed?.receipt).toEqual(frozenReceipt);
    expect(repaired.replayed).toBe(true);
    expect(repaired.event).toEqual(frozenEvent);
    expect(repaired.receipt).toEqual(frozenReceipt);
    expect(repaired.event.revisionTransition).toEqual(plan.evidence);
    expect(repaired.event.eventId).toBe(frozenEvent?.eventId);
    expect(repaired.receipt.eventId).toBe(frozenEvent?.eventId);
    expect(storage.readSegmentedStockHead().worldRevision).toBe(before.worldRevision + 1);
    expect(storage.readSegmentedStockHead().recordSequence).toBe(before.recordSequence + 1);
    expect(storage.readSegmentedStockHead().catalogRoot).toBe(before.catalogRoot);
    expect(storage.readPositionSegment().positionsByItemRevision("subject-v1")).toEqual([]);
    expect(storage.readPositionSegment().positionsByItemRevision("subject-v2")
      .map((row) => [row.key, row.measurements.primary.quantity])).toEqual([
      [{ itemId: "subject", itemRevisionId: "subject-v2", placementNodeId: "store" }, parseQuantity("2", "box")],
    ]);
    expect(readWorld).not.toHaveBeenCalled();
  });
});


it("resolves a completed transition before unrelated catalogue-root captures", async () => {
  const { oldInventory, inventory, storage } = await revisionFixture();
  await oldInventory.stock.receive({ operationId: "catalogue-replay-source", occurredAtEpochMs: time1,
    to: { itemId: "subject", placementNodeId: "store-a" }, amount: stockAmount("20", "piece") });
  await oldInventory.stock.receive({ operationId: "catalogue-replay-second-source", occurredAtEpochMs: time1,
    to: { itemId: "subject", placementNodeId: "store-b" }, amount: stockAmount("10", "piece") });
  await inventory.catalog.publish({ operationId: "catalogue-replay-target", occurredAtEpochMs: time2 });
  const plan = await inventory.stock.planRevisionTransition(request);
  const changedPlan = await inventory.stock.planRevisionTransition({
    ...request, conversion: { sourceAmount: "2", targetAmount: "1" },
  });
  const command = { operationId: "catalogue-replay-transition", occurredAtEpochMs: time3, plan };
  const first = await inventory.stock.transitionRevision(command);
  const retained = await storage.readOperation(command.operationId);
  expect(retained?.state).toBe(InventoryDurableOperationState.Completed);
  /** Publisher receipt evidence carries the intent; it is not part of the caller's physical event fingerprint. */
  const { operationReplay: receiptEvidence, ...physicalIntent } = first.event;
  expect(retained?.intentFingerprint).toBe(inventoryEventIntentFingerprint(physicalIntent));
  expect(receiptEvidence?.intentFingerprint).toBe(retained?.intentFingerprint);
  const peer = createInventoryOnce({ storage: {
    ...canonicalForwardingStorage(storage),
    /** The legitimate canonical publisher has its own reader, independent of the replay route's guard. */
    readWorld: storage.readWorld.bind(storage),
  }, clock: clockAt(time3) });
  /** Add one ordinary unrelated definition without mutating a retained item or manufacturing a head. */
  const publishPeer = async (index: number) => {
    const item = defineScalarInventoryItem({ itemId: "catalogue-replay-peer-" + index,
      revisionId: "catalogue-replay-peer-" + index + "-v1", axisId: "count", unit: "piece" });
    await peer.catalog.extend({ operationId: "catalogue-replay-peer-" + index, occurredAtEpochMs: time3,
      extension: { itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } } });
  };
  await publishPeer(0);
  const beforeReplay = storage.readSegmentedStockHead();
  const reader: InventoryCatalogKeyedReader = storage;
  const readRecords = reader.readInventoryCatalogRecords.bind(reader);
  /** The finite peer window can exhaust all eight captures if replay asks for current definitions. */
  let captures = 0;
  const definitions = vi.spyOn(reader, "readInventoryCatalogRecords").mockImplementation(
    /** Each rejected capture overlaps a real catalogue-root publication through the canonical peer. */
    async (input) => {
      const rows = await readRecords(input);
      if (captures < 8) await publishPeer(++captures);
      return rows;
    },
  );
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Transition replay requested the current world."));
  const relationships = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(() => {
    throw new Error("Transition replay queried current catalogue relationships.");
  });
  try {
    expect(await inventory.stock.transitionRevision(command)).toEqual({ ...first, replayed: true });
    expect(await inventory.stock.transitionRevision({ ...command, plan: {
      ...plan,
      /** Equivalent decimal spelling and an explicit source selector preserve the approved request meaning. */
      request: { ...plan.request, conversion: { sourceAmount: "10.0", targetAmount: "1.00" },
        selector: { itemId: "subject", itemRevisionIds: ["subject-v1"] } },
    } })).toEqual({ ...first, replayed: true });
    await expect(inventory.stock.transitionRevision({ ...command, plan: changedPlan })).rejects.toThrow("changed intent");
    await expect(inventory.stock.transitionRevision({ ...command, sourceReference: "different-authored-reference" }))
      .rejects.toThrow("changed intent");
    expect(await storage.readOperation(command.operationId)).toEqual(retained);
    expect(storage.readSegmentedStockHead()).toEqual(beforeReplay);
    expect(storage.readPositionSegment().positionsByItem("subject").map(
      /** The exact completed physical conversion remains unchanged before and after replay. */
      (position) => ({ key: position.key, quantity: position.measurements.primary.quantity }),
    )).toEqual([
      { key: { itemId: "subject", itemRevisionId: "subject-v2", placementNodeId: "store-a" }, quantity: parseQuantity("2", "box") },
      { key: { itemId: "subject", itemRevisionId: "subject-v2", placementNodeId: "store-b" }, quantity: parseQuantity("1", "box") },
    ]);
    expect(captures).toBe(0);
    expect(definitions).not.toHaveBeenCalled();
    expect(relationships).not.toHaveBeenCalled();
    expect(world).not.toHaveBeenCalled();
  } finally {
    definitions.mockRestore(); relationships.mockRestore(); world.mockRestore();
  }
});
