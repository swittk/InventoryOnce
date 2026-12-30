import { describe, expect, it, vi } from "vitest";
import * as selectors from "../src/selectors.js";
import { defineInventoryCatalog, defineScalarInventoryItem, InventoryCountStatus, InventoryTrackingRequirement, parseQuantity, scalarInventoryMeasurements, stockAmount, type InventoryOnceHistoricalAssertionPlans } from "../src/index.js";
import { inventorySerialIdentity, inventoryStockPositionIdentity } from "../src/kernel.js";
import { createInMemoryInventoryDurableStorage, InMemoryInventoryDurableStorage, InventoryDurableOperationState, InventoryStorageWriteStage, repairInventoryDurableOperations, type BeginInventoryDurableOperationInput, type BeginInventoryDurableOperationResult, type PrepareInventorySegmentedCountStartInput, type CommitInventorySegmentedCountOperationInput, type CommitInventoryCountOperationResult, type InventorySegmentedCountStorageCapability } from "../src/storage-api.js";
import { canonicalForwardingStorage, createTestInventory, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

/** One exact physical observation in the retained scalar measurement schema. */
function observed(quantity: string) {
  return {
    /** Exact primary quantity physically observed in pieces. */
    primary: {
      /** Retained scalar axis used by the fixture catalogue. */
      axisId: "pieces",
      /** Exact observed magnitude, including zero. */
      quantity: parseQuantity(quantity, "piece"),
    },
    /** This scalar fixture has no independently measured axes. */
    independent: [],
  };
}

describe("indexed physical count lifecycle", () => {
  it.each([["position", "head"], ["position", "operation"], ["catalogue", "operation"]] as const)("preserves count %s failure when the diagnostic %s read fails", async (dependencyKind, probe) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      /** Establish actual supply before observation. */
      operationId: "diagnostic-count-stock",
      /** Receipt precedes physical observation. */
      occurredAtEpochMs: time0,
      /** Standard item at its direct placement. */
      to: loosePosition("store"),
      /** The count will observe a one-piece discrepancy. */
      amount: stockAmount("2", "piece"),
    });

    /** Retain the accepted publication before a dependency read fails. */
    const before = storage.readSegmentedStockHead();
    const planningError = new Error("Selected dependency read failed.");
    const probeError = new Error("Diagnostic publication head failed.");
    /** Only the selected diagnostic after dependency failure rejects. */
    let dependencyFailed = false;
    let diagnosticReads = 0;
    const readHead = storage.readSegmentedStockHead.bind(storage);
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => {
      if (dependencyFailed && probe === "head") { diagnosticReads += 1; throw probeError; }
      return readHead();
    });

    const readOperation = storage.readOperation.bind(storage);
    const operationRead = vi.spyOn(storage, "readOperation").mockImplementation((operationId) => {
      if (dependencyFailed && probe === "operation") { diagnosticReads += 1; throw probeError; }
      return readOperation(operationId);
    });

    /** Wait until the count owner enters its captured catalogue preparation. */
    let countCaptured = false;
    const readState = storage.readSegmentedCountState.bind(storage);
    const countState = vi.spyOn(storage, "readSegmentedCountState").mockImplementation((input) => {
      countCaptured = true;
      return readState(input);
    });
    const readCatalog = storage.readInventoryCatalogRecords.bind(storage);
    const dependency = dependencyKind === "catalogue"
      ? vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation((input) => {
        if (!countCaptured) return readCatalog(input);
        dependencyFailed = true;
        throw planningError;
      })
      : vi.spyOn(storage, "readPositionSegment").mockImplementation(() => {
        dependencyFailed = true;
        throw planningError;
      });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Diagnostic recovery requested a world."));
    try {
      await expect(inventory.counts.replaceAbsolute({
        /** Failed planning must not retain an operation. */
        operationId: "diagnostic-count",
        /** One logical count identity. */
        countId: "diagnostic-count",
        /** Exact received item and placement. */
        selector: {
          /** Standard scalar item. */
          itemId: "item-a",
          /** Direct physical count scope. */
          placementNodeIds: ["store"],
        },
        /** One piece differs from the two-piece projection. */
        observedMeasurements: observed("1"),
        /** Observation follows receipt. */
        occurredAtEpochMs: time1,
      })).rejects.toBe(planningError);
      expect(dependency).toHaveBeenCalledTimes(1);
      expect(diagnosticReads).toBe(1);
      expect(world).not.toHaveBeenCalled();
    } finally {
      world.mockRestore(); dependency.mockRestore(); head.mockRestore(); operationRead.mockRestore(); countState.mockRestore();
    }
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(await storage.readOperation("diagnostic-count")).toBeUndefined();
  });

  it.each(["readPlacementSegment", "readPositionSegment"])("uses canonical counts when %s is unavailable", async (missingReader) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "partial-count-seed", occurredAtEpochMs: time0,
      to: loosePosition("store"), amount: stockAmount("3", "piece") });
    // Optional capability discovery must reject a partial protocol before any native planning.
    Reflect.defineProperty(storage, missingReader, { value: undefined });
    const native = vi.spyOn(storage, "commitSegmentedCountOperation");
    const world = vi.spyOn(storage, "readWorld");
    const result = await inventory.counts.replaceAbsolute({ operationId: "partial-count", countId: "partial-count",
      selector: { itemId: "item-a", placementNodeIds: ["store"] }, observedMeasurements: observed("2"), occurredAtEpochMs: time1 });
    expect(result.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-1", "piece"));
    expect(result.count.status).toBe(InventoryCountStatus.Completed);
    expect(native).not.toHaveBeenCalled();
    expect(world).toHaveBeenCalled();
  });

  it.each([false, true])("rejects a mismatched absolute observation before it becomes durable (canonical=%s)", async (canonical) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
    await inventory.stock.receive({
      /** Public receipt owning the future transfer bucket. */
      operationId: "observed-bucket-stock",
      /** Record stock before preparing its real transfer. */
      occurredAtEpochMs: time0,
      /** The ordinary source position has no transfer identity. */
      to: loosePosition("A"),
      /** One piece becomes the exact counted transit bucket. */
      amount: stockAmount("1", "piece"),
    });
    await inventory.transfers.prepare({
      /** Retain the real transfer preparation independently of the count. */
      operationId: "observed-bucket-prepare",
      /** Public transfer identity absent from the ordinary selector. */
      transferId: "OBSERVED-BUCKET",
      /** Preparation precedes dispatch and observation. */
      occurredAtEpochMs: time1,
      /** The selected count location holds transit stock. */
      transitPlacementNodeId: "B",
      /** Eventual destination remains outside the observation. */
      destinationPlacementNodeId: "C",
      /** Select the genuine public source row. */
      lines: [{
        /** Stable selected transfer line. */
        lineId: "stock",
        /** The received ordinary source position. */
        from: loosePosition("A"),
        /** Dispatch the complete single-piece bucket. */
        amount: stockAmount("1", "piece"),
      }],
    });
    await inventory.transfers.dispatch({
      /** Publish the transfer-bound stock before starting the count. */
      operationId: "observed-bucket-dispatch",
      /** Dispatch the preparation above. */
      transferId: "OBSERVED-BUCKET",
      /** Physical dispatch precedes the count. */
      occurredAtEpochMs: time2,
    });
    /** The supported absolute producer freezes the sole real B position. */
    const command = {
      /** The original command will resume after observation admission fails. */
      operationId: "absolute-observation-admission",
      /** Keep one retained count throughout interruption and retry. */
      countId: "absolute-observation-admission",
      /** The selector alone cannot distinguish transit from ordinary B stock. */
      selector: {
        /** Exact item whose two physical partitions are compared. */
        itemId: "item-a",
        /** The common placement for both real stock rows. */
        placementNodeIds: ["B"],
      },
      /** The physical observation agrees with the genuine transfer bucket. */
      observedMeasurements: observed("1"),
      /** The observation follows dispatch. */
      occurredAtEpochMs: time2 + 1,
    };
    /** Capture the genuine public observation after the absolute producer publishes Started. */
    let observation: Parameters<typeof inventory.counts.observe>[0] | undefined;
    const interruption = vi.spyOn(inventory.counts, "observe").mockImplementationOnce(async () => {
      throw new Error("Stopped before the absolute observation.");
    });
    try {
      await expect(inventory.counts.replaceAbsolute(command)).rejects.toThrow("Stopped before the absolute observation.");
      observation = interruption.mock.calls[0]?.[0];
    } finally {
      interruption.mockRestore();
    }
    if (observation === undefined) throw new Error("Expected the actual public absolute observation.");
    const started = await inventory.read.count(command.countId);
    expect(started?.status).toBe(InventoryCountStatus.Started);
    expect(started?.absolutePosition).toEqual(observation.observations[0]?.position);
    await inventory.stock.receive({
      /** A second real row now matches the ordinary selector. */
      operationId: "observed-bucket-ordinary-stock",
      /** Keep this receipt in the physical observation cut. */
      occurredAtEpochMs: time1 + 1,
      /** This public receipt creates ordinary B stock, without transfer ownership. */
      to: loosePosition("B"),
      /** Keep both physical rows at one piece. */
      amount: stockAmount("1", "piece"),
    });
    const beforeRows = await inventory.read.positions(command.selector);
    expect(beforeRows).toHaveLength(2);
    const ordinary = beforeRows.find((position) => position.key.transferId === undefined);
    if (ordinary === undefined) throw new Error("Expected the publicly received ordinary B row.");
    const beforeHead = storage.readSegmentedStockHead();
    await expect(inventory.counts.observe({
      ...observation,
      /** A typed public observation names a real selector-matching, but unfrozen, bucket. */
      observations: [{
        /** Use the adapter's actual published key, without fabricating count state. */
        position: ordinary.key,
        /** The complete physical measurement is otherwise valid. */
        measurements: observed("1"),
      }],
    })).rejects.toThrow("Inventory count observation differs from its frozen exact bucket.");
    expect(await inventory.read.count(command.countId)).toEqual(started);
    expect(storage.readSegmentedStockHead()).toEqual(beforeHead);
    expect(await storage.readOperation(observation.operationId)).toBeUndefined();
    const completed = await inventory.counts.replaceAbsolute(command);
    expect(completed.count.status).toBe(InventoryCountStatus.Completed);
    expect(completed.event).toBeUndefined();
    expect(await inventory.read.positions(command.selector)).toEqual(beforeRows);
  });

  it.each([false, true].flatMap(
    /** Exercise discrepancy, eventless, zero-observation and retained direct lifecycle behavior on both routes. */
    (canonical) => [
      { canonical, quantity: "8", direct: false },
      { canonical, quantity: "10", direct: false },
      { canonical, quantity: undefined, direct: false },
      { canonical, quantity: "8", direct: true },
    ]))(
    "keeps an absolute count in its retained exact bucket beside historical transit stock (canonical=$canonical, quantity=$quantity, direct=$direct)",
    async ({ canonical, quantity, direct }) => {
      const storage = createInMemoryInventoryDurableStorage();
      const route = canonical ? canonicalForwardingStorage(storage) : storage;
      const inventory = createTestInventory(route);
      await inventory.stock.receiveMany({ operationId: "transit-count-stock", occurredAtEpochMs: time0, lines: [
        { to: loosePosition("A"), amount: stockAmount("5", "piece") },
        { to: loosePosition("B"), amount: stockAmount("10", "piece") },
      ] });
      await inventory.transfers.prepare({ operationId: "transit-count-prepare", transferId: "TRANSIT-COUNT",
        occurredAtEpochMs: time1, transitPlacementNodeId: "B", destinationPlacementNodeId: "C",
        lines: [{ lineId: "stock", from: loosePosition("A"), amount: stockAmount("5", "piece") }] });
      await inventory.transfers.dispatch({ operationId: "transit-count-dispatch", transferId: "TRANSIT-COUNT", occurredAtEpochMs: time2 });
      /** At the physical observation cut, only transfer identity separates these two real B rows. */
      const inTransit = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["B"] });
      expect(inTransit).toHaveLength(2);
      expect(inTransit.map(({ key, measurements }) => ({ key, measurements }))).toEqual(expect.arrayContaining([
        { key: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "B" }, measurements: observed("10") },
        { key: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "B", transferId: "TRANSIT-COUNT" }, measurements: observed("5") },
      ]));
      await inventory.transfers.receive({ operationId: "transit-count-receive", transferId: "TRANSIT-COUNT", occurredAtEpochMs: time3 });
      const command = { operationId: "absolute-transit", countId: "absolute-transit",
        selector: { itemId: "item-a", placementNodeIds: ["B"] }, occurredAtEpochMs: time2 + 1,
        ...(quantity === undefined ? {} : { observedMeasurements: observed(quantity) }) };
      const before = storage.readSegmentedStockHead();
      const broad = vi.spyOn(storage, "queryInventoryEvents");
      const world = canonical ? undefined : vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Exact count requested a complete world."));
      try {
        /** A supported public-method interruption retains the genuine start and observation before cold direct reconciliation. */
        let directInput: Parameters<typeof inventory.counts.reconcile>[0] | undefined;
        if (direct) {
          const interruption = vi.spyOn(inventory.counts, "reconcile").mockImplementationOnce(async () => {
            throw new Error("Interrupted before exact count reconciliation.");
          });
          try {
            await expect(inventory.counts.replaceAbsolute(command)).rejects.toThrow("Interrupted before exact count reconciliation.");
            directInput = interruption.mock.calls[0]?.[0];
            if (directInput === undefined) throw new Error("Expected the actual public reconciliation input.");
          } finally {
            interruption.mockRestore();
          }
          expect((await inventory.read.count(command.countId))?.status).toBe(InventoryCountStatus.Observed);
          expect(storage.readSegmentedStockHead()).toEqual({ ...before, worldRevision: before.worldRevision + 2 });
          expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["B"] }))[0]?.measurements).toEqual(observed("10"));
        }
        const reopened = createTestInventory(route);
        const first = directInput === undefined
          ? await reopened.counts.replaceAbsolute(command)
          : await reopened.counts.reconcile(directInput);
        expect(first.count.status).toBe(InventoryCountStatus.Completed);
        expect((await storage.readOperation(first.receipt.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
        if (quantity === "10") {
          expect(first.event).toBeUndefined();
        } else {
          expect(first.event?.stockEffects.map(({ itemRevisionId, position, measurementsDelta }) => ({ itemRevisionId, position, measurementsDelta }))).toEqual([{
            itemRevisionId: "item-a-v2",
            position: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "B" },
            measurementsDelta: observed(quantity === undefined ? "-10" : "-2"),
          }]);
        }
        const rows = await reopened.read.positions({ itemId: "item-a" });
        expect(rows).toHaveLength(quantity === undefined ? 1 : 2);
        expect(rows.map(({ key, measurements }) => ({ key, measurements }))).toEqual(expect.arrayContaining([
          { key: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "C" }, measurements: observed("5") },
          ...(quantity === undefined ? [] : [{ key: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "B" }, measurements: observed(quantity) }]),
        ]));
        const accepted = storage.readSegmentedStockHead();
        expect(accepted).toEqual({ ...before, worldRevision: before.worldRevision + 3,
          recordSequence: before.recordSequence + (quantity === "10" ? 0 : 1) });
        expect(await createTestInventory(route).counts.replaceAbsolute(command)).toEqual({ ...first, replayed: true });
        expect(storage.readSegmentedStockHead()).toEqual(accepted);
        expect(await reopened.read.positions({ itemId: "item-a" })).toEqual(rows);
        if (!canonical) {
          expect(broad).not.toHaveBeenCalled();
          expect(world).not.toHaveBeenCalled();
        }
      } finally {
        broad.mockRestore();
        world?.mockRestore();
      }
    },
  );

  it.each([false, true])("retains transfer identity for an unchanged absolute transit observation (canonical=%s)", async (canonical) => {
    const storage = createInMemoryInventoryDurableStorage();
    const route = canonical ? canonicalForwardingStorage(storage) : storage;
    const inventory = createTestInventory(route);
    await inventory.stock.receive({ operationId: "sole-transit-stock", occurredAtEpochMs: time0,
      to: loosePosition("A"), amount: stockAmount("5", "piece") });
    await inventory.transfers.prepare({ operationId: "sole-transit-prepare", transferId: "SOLE-TRANSIT",
      occurredAtEpochMs: time1, transitPlacementNodeId: "B", destinationPlacementNodeId: "C",
      lines: [{ lineId: "stock", from: loosePosition("A"), amount: stockAmount("5", "piece") }] });
    await inventory.transfers.dispatch({ operationId: "sole-transit-dispatch", transferId: "SOLE-TRANSIT", occurredAtEpochMs: time2 });
    const position = { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "B", transferId: "SOLE-TRANSIT" };
    const beforeRows = await inventory.read.positions({ itemId: "item-a" });
    expect(beforeRows.map(({ key, measurements }) => ({ key, measurements }))).toEqual([{ key: position, measurements: observed("5") }]);
    const before = storage.readSegmentedStockHead();
    const command = { operationId: "sole-transit-count", countId: "sole-transit-count",
      selector: { itemId: "item-a", placementNodeIds: ["B"] }, observedMeasurements: observed("5"), occurredAtEpochMs: time2 + 1 };
    const world = canonical ? undefined : vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Unchanged transit count requested the complete world."));
    try {
      /** A real discrepancy remains prohibited and must fail before any lifecycle state is published. */
      await expect(inventory.counts.replaceAbsolute({ ...command, operationId: "changed-transit-count", countId: "changed-transit-count",
        observedMeasurements: observed("4") })).rejects.toThrow("Transfer-bound stock can only change through a structured transfer lifecycle event");
      expect(await storage.readOperation("changed-transit-count")).toBeUndefined();
      expect(await inventory.read.count("changed-transit-count")).toBeUndefined();
      expect(storage.readSegmentedStockHead()).toEqual(before);
      expect(await inventory.read.positions({ itemId: "item-a" })).toEqual(beforeRows);
      /** An unchanged observation is eventless and must retain the transfer-bound bucket through replay decoding. */
      const completed = await inventory.counts.replaceAbsolute(command);
      expect(completed.count.status).toBe(InventoryCountStatus.Completed);
      expect(completed.count.observations).toEqual([{ position, measurements: observed("5") }]);
      expect(completed.event).toBeUndefined();
      const accepted = storage.readSegmentedStockHead();
      expect(accepted).toEqual({ ...before, worldRevision: before.worldRevision + 3 });
      expect(await inventory.read.positions({ itemId: "item-a" })).toEqual(beforeRows);
      expect(await createTestInventory(route).counts.replaceAbsolute(command)).toEqual({ ...completed, replayed: true });
      expect(storage.readSegmentedStockHead()).toEqual(accepted);
      if (world !== undefined) expect(world).not.toHaveBeenCalled();
    } finally {
      world?.mockRestore();
    }
  });

  it.each([false, true].flatMap(
    /** Keep canonical and indexed reopening on the same supported physical history. */
    (canonical) => [false, true].map(
      /** Compare the retained adapter with a fresh adapter over its published world. */
      (reopen) => ({ canonical, reopen })
    )
  ))("preserves an absolute bucket after reopening its published count world (canonical=$canonical, reopen=$reopen)", async ({ canonical, reopen }) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
    await inventory.stock.receive({ operationId: "reopened-count-stock", occurredAtEpochMs: time0,
      to: loosePosition("A"), amount: stockAmount("1", "piece") });
    await inventory.transfers.prepare({ operationId: "reopened-count-prepare", transferId: "REOPENED-COUNT",
      occurredAtEpochMs: time1, transitPlacementNodeId: "B", destinationPlacementNodeId: "C",
      lines: [{ lineId: "stock", from: loosePosition("A"), amount: stockAmount("1", "piece") }] });
    await inventory.transfers.dispatch({ operationId: "reopened-count-dispatch", transferId: "REOPENED-COUNT", occurredAtEpochMs: time2 });
    /** The observation covers the sole current B bucket, which still belongs to the real transfer. */
    const command = { operationId: "reopened-absolute-count", countId: "reopened-absolute-count",
      selector: { itemId: "item-a", placementNodeIds: ["B"] }, observedMeasurements: observed("1"), occurredAtEpochMs: time2 + 1 };
    /** Preserve the actual public reconcile request when the caller stops after durable observation. */
    let reconcileInput: Parameters<typeof inventory.counts.reconcile>[0] | undefined;
    const interruption = vi.spyOn(inventory.counts, "reconcile").mockImplementationOnce(async () => {
      throw new Error("Stopped after the absolute observation.");
    });
    try {
      await expect(inventory.counts.replaceAbsolute(command)).rejects.toThrow("Stopped after the absolute observation.");
      reconcileInput = interruption.mock.calls[0]?.[0];
    } finally {
      interruption.mockRestore();
    }
    if (reconcileInput === undefined) throw new Error("Expected the actual absolute reconciliation request.");
    expect((await inventory.read.count(command.countId))?.status).toBe(InventoryCountStatus.Observed);
    // This later recorded receipt belongs to the observation-time cut, but its ordinary bucket was never counted.
    await inventory.stock.receive({ operationId: "reopened-count-backdated-stock", occurredAtEpochMs: time1 + 1,
      to: loosePosition("B"), amount: stockAmount("1", "piece") });
    const beforeRows = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["B"] });
    expect(beforeRows).toHaveLength(2);
    /** Reopen only the adapter's legitimate fully published world, without fabricating any count or event. */
    const resumedStorage = reopen
      ? createInMemoryInventoryDurableStorage({ initialWorld: await storage.readWorld() })
      : storage;
    const resumed = createTestInventory(canonical ? canonicalForwardingStorage(resumedStorage) : resumedStorage);
    expect(await resumed.read.count(command.countId)).toEqual(await inventory.read.count(command.countId));
    const world = canonical ? undefined : vi.spyOn(resumedStorage, "readWorld").mockRejectedValue(new Error("Reopened exact count requested a whole world."));
    const broad = vi.spyOn(resumedStorage, "queryInventoryEvents");
    try {
      const result = await resumed.counts.reconcile(reconcileInput);
      const afterRows = await resumed.read.positions({ itemId: "item-a", placementNodeIds: ["B"] });
      expect(result.count.status).toBe(InventoryCountStatus.Completed);
      expect({ event: result.event, rows: afterRows }).toEqual({ event: undefined, rows: beforeRows });
      if (!canonical) {
        expect(world).not.toHaveBeenCalled();
        expect(broad).not.toHaveBeenCalled();
      }
    } finally {
      world?.mockRestore();
      broad.mockRestore();
    }
  });

  it.each([false, true])("keeps ordinary count application metadata opaque during reconciliation (reopen=%s)", async (reopen) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "ordinary-receive", occurredAtEpochMs: time0, to: loosePosition("store"), amount: stockAmount("10", "piece") });
    await inventory.stock.receive({ operationId: "other-count-receive", occurredAtEpochMs: time0,
      to: loosePosition("other-store"), amount: stockAmount("4", "piece") });
    const other = await inventory.counts.replaceAbsolute({
      operationId: "other-absolute-count", countId: "other-absolute-count", occurredAtEpochMs: time0 + 1,
      selector: { itemId: "item-a", placementNodeIds: ["other-store"] }, observedMeasurements: observed("4"),
    });
    /** Even well-formed replay evidence belongs to its real absolute-count start, not this ordinary declaration. */
    const metadata = other.count.metadata;
    expect(metadata?.inventoryOnceAbsoluteCount).toBeDefined();
    if (metadata === undefined) throw new Error("Expected retained absolute-count replay evidence.");
    await inventory.counts.start({
      operationId: "ordinary-start", countId: "ordinary-count", startedAtEpochMs: time0 + 1,
      selector: { itemId: "item-a", placementNodeIds: ["store"] }, metadata,
    });
    await inventory.counts.observe({
      operationId: "ordinary-observe", countId: "ordinary-count", observedAtEpochMs: time1,
      observations: [{ position: { ...loosePosition("store"), itemRevisionId: "item-a-v2" }, measurements: observed("9") }],
    });
    /** Ordinary selector scope also survives reopening; copied application metadata never grants absolute ownership. */
    const resumedStorage = reopen
      ? createInMemoryInventoryDurableStorage({ initialWorld: await storage.readWorld() })
      : storage;
    const resumed = createTestInventory(resumedStorage);
    const world = vi.spyOn(resumedStorage, "readWorld").mockRejectedValue(new Error("Ordinary count requested the complete world."));
    try {
      const result = await resumed.counts.reconcile({ operationId: "ordinary-reconcile", countId: "ordinary-count", completedAtEpochMs: time2 });
      expect(result.count.status).toBe(InventoryCountStatus.Completed);
      expect(result.count.metadata).toEqual(metadata);
      expect(result.event?.stockEffects).toHaveLength(1);
      expect(result.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-1", "piece"));
      expect((await resumed.read.positions({ itemId: "item-a", placementNodeIds: ["store"] }))[0]?.measurements).toEqual(observed("9"));
      expect((await resumed.read.positions({ itemId: "item-a", placementNodeIds: ["other-store"] }))[0]?.measurements).toEqual(observed("4"));
      expect(result.event?.stockEffects[0]?.position.placementNodeId).toBe("store");
      expect(world).not.toHaveBeenCalled();
    } finally {
      world.mockRestore();
    }
  });

  it("uses published definitions for canonical count start and absolute surplus", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonicalForwardingStorage(storage));
    await inventory.stock.receive({ operationId: "configured-receipt", occurredAtEpochMs: time0, to: loosePosition("store"), amount: stockAmount("1", "piece") });
    /** The facade keeps its original bootstrap catalogue while durable truth gains another item. */
    const item = defineScalarInventoryItem({ itemId: "count-published", revisionId: "count-published-v1", axisId: "pieces", unit: "piece" });
    await inventory.catalog.extend({ operationId: "publish-count-item", occurredAtEpochMs: time1, extension: { itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } } });
    const start = { operationId: "published-start", countId: "published-start", selector: { itemId: item.itemId }, startedAtEpochMs: time1 };
    const started = await inventory.counts.start(start);
    expect(started.count.itemRevisionId).toBe(item.revisionId);
    expect(await inventory.counts.start(start)).toEqual({ ...started, replayed: true });
    await inventory.counts.abandon({ operationId: "published-abandon", countId: start.countId, occurredAtEpochMs: time1, reason: "Replace the open count with a complete physical observation." });
    /** A surplus requires the planner's catalogue too, after the coordinator accepted published truth. */
    const absolute = {
      operationId: "published-absolute", countId: "published-absolute", itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: ["ward"] }, observedMeasurements: observed("2"),
      positionWhenEmpty: { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "ward", qualifiedDimensions: [] },
      occurredAtEpochMs: time2,
    };
    const result = await inventory.counts.replaceAbsolute(absolute);
    expect(result.event?.stockEffects[0]?.position.itemRevisionId).toBe(item.revisionId);
    expect(result.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("2", "piece"));
    expect((await inventory.read.positions({ itemId: item.itemId }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("2", "piece"));
    expect(await inventory.counts.replaceAbsolute(absolute)).toEqual({ ...result, replayed: true });
  });

  it("reconciles ordinary serials using prior transfers recorded after observation", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const one = stockAmount("1", "piece");
    const firstAtStore = { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "store", serialId: "S1" };
    const secondAtStore = { ...firstAtStore, serialId: "S2" };
    const firstReceipt = await inventory.stock.receive({
      operationId: "receive-S1", occurredAtEpochMs: time0, to: loosePosition("origin", { serialId: "S1" }), amount: one,
    });
    const secondReceipt = await inventory.stock.receive({
      operationId: "receive-S2", occurredAtEpochMs: time0, to: loosePosition("origin", { serialId: "S2" }), amount: one,
    });
    const unrelated = await inventory.stock.receive({
      operationId: "receive-unrelated", occurredAtEpochMs: time0, to: loosePosition("store", { serialId: "OTHER" }), amount: one,
    });
    const lifecycleWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Serial count lifecycle requested the whole world."));
    await inventory.counts.start({
      operationId: "start", countId: "serial-count", startedAtEpochMs: time0 + 1,
      selector: { itemId: "item-a", placementNodeIds: ["store"], serialIds: ["S1", "S2"] },
    });
    await inventory.counts.observe({
      operationId: "observe", countId: "serial-count", observedAtEpochMs: time1,
      observations: [{ position: firstAtStore, measurements: observed("1") }],
    });
    expect(lifecycleWorld).not.toHaveBeenCalled();
    lifecycleWorld.mockRestore();

    // Both arrivals happened before the count, but were entered after its observation.
    for (const serialId of ["S1", "S2"]) {
      await inventory.stock.transfer({
        operationId: "late-arrival-" + serialId, occurredAtEpochMs: time0 + 2,
        from: loosePosition("origin", { serialId }), toPlacementNodeId: "store", amount: one,
      });
    }
    // The observed serial subsequently left; reconciling the earlier count must preserve that move.
    await inventory.stock.transfer({
      operationId: "later-departure", occurredAtEpochMs: time2,
      from: loosePosition("store", { serialId: "S1" }), toPlacementNodeId: "later", amount: one,
    });

    /** Selected dependency keys actually queried during reconciliation. */
    const selectedKeys = new Set<string>();
    /** Facts returned by the filtered event reader, independently of resource postings. */
    const filteredEvents = new Set<string>();
    /** Funding facts actually returned by the serial resource postings. */
    const resourceEvents = new Set<string>();
    /** Preserve the real filtered reader while observing its returned identities. */
    const query = storage.queryInventoryEvents.bind(storage);
    /** Keep filtered results separate so they cannot satisfy resource-reader assertions. */
    const filtered = vi.spyOn(storage, "queryInventoryEvents").mockImplementation(
      /** Observe the real filtered page without replacing its contents. */
      async (input) => {
        const page = await query(input);
        for (const event of page.events) filteredEvents.add(event.eventId);
        return page;
      },
    );
    /** Preserve the real resource reader and its dependency expansion. */
    const read = storage.queryInventoryEventsByResourceKeys.bind(storage);
    /** Observe both requested serial keys and their actual returned funding facts. */
    const resources = vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation(
      /** Retain exact resource-query semantics while recording the returned identities. */
      async (input) => {
        for (const key of input.resourceKeys) selectedKeys.add(key);
        const page = await read(input);
        for (const event of page.events) resourceEvents.add(event.eventId);
        return page;
      },
    );
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Serial count reconciliation requested the whole world."));
    try {
      const command = { operationId: "reconcile", countId: "serial-count", completedAtEpochMs: time3 };
      const result = await inventory.counts.reconcile(command);
      expect(result.count.status).toBe(InventoryCountStatus.Completed);
      expect(result.event?.stockEffects).toMatchObject([{ position: secondAtStore, measurementsDelta: observed("-1") }]);
      expect(await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["store"], serialIds: ["S1", "S2"] })).toEqual([]);
      expect((await inventory.read.positions({ itemId: "item-a", serialIds: ["OTHER"] }))[0]?.measurements).toEqual(observed("1"));
      expect(await inventory.read.positions({ itemId: "item-a", serialIds: ["S1"] })).toEqual([
        { key: { ...firstAtStore, placementNodeId: "later" }, measurements: observed("1") },
      ]);
      expect(await inventory.read.positions({ itemId: "item-a", serialIds: ["S2"] })).toEqual([]);
      expect(selectedKeys.has("dep:serial:" + inventorySerialIdentity("item-a", "S1"))).toBe(true);
      expect(selectedKeys.has("dep:serial:" + inventorySerialIdentity("item-a", "S2"))).toBe(true);
      expect(resourceEvents.has(firstReceipt.event.eventId)).toBe(true);
      expect(resourceEvents.has(secondReceipt.event.eventId)).toBe(true);
      expect(resourceEvents.has(unrelated.event.eventId)).toBe(false);
      expect(filteredEvents.has(unrelated.event.eventId)).toBe(false);
      const head = storage.readSegmentedStockHead();
      expect(await createTestInventory(storage).counts.reconcile(command)).toEqual({ ...result, replayed: true });
      expect(storage.readSegmentedStockHead()).toEqual(head);
      expect(world).not.toHaveBeenCalled();
    } finally {
      resources.mockRestore();
      filtered.mockRestore();
      world.mockRestore();
    }
  });

  it.each(["populated", "empty"] as const)("replaces a %s subtree bucket through selected ancestry", async (scope) => {
    const storage = createInMemoryInventoryDurableStorage();
    // Exercise the dependency reader on an indexed store without a physical time bound.
    vi.spyOn(storage, "readInventoryOccurrenceBound").mockReturnValue(undefined);
    const inventory = createTestInventory(storage);
    await inventory.placement.move({ operationId: "place-branch", occurredAtEpochMs: time0, nodeId: "branch", into: "root" });
    await inventory.placement.move({ operationId: "place-child", occurredAtEpochMs: time0, nodeId: "child", into: "branch" });
    const position = { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "child" };
    if (scope === "populated") {
      await inventory.stock.receive({ operationId: "receive", occurredAtEpochMs: time0, to: position, amount: stockAmount("3", "piece") });
    }
    const unrelated = await inventory.stock.receive({
      operationId: "receive-unrelated", occurredAtEpochMs: time0, to: loosePosition("unrelated"), amount: stockAmount("7", "piece"),
    });
    /** Exact history dependencies queried after the subtree has selected its bucket. */
    const selectedKeys = new Set<string>();
    /** Facts returned by those selected postings, excluding the disconnected position. */
    const selectedEvents = new Set<string>();
    const read = storage.queryInventoryEventsByResourceKeys.bind(storage);
    vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation(async (input) => {
      for (const key of input.resourceKeys) selectedKeys.add(key);
      const page = await read(input);
      for (const event of page.events) selectedEvents.add(event.eventId);
      return page;
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Subtree absolute count requested the whole world."));
    const quantity = scope === "populated" ? "2" : "1";
    const command = {
      operationId: "count", countId: "subtree-count", occurredAtEpochMs: time1,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["root"] },
      positionWhenEmpty: position, observedMeasurements: observed(quantity),
    };
    const result = await inventory.counts.replaceAbsolute(command);
    expect(result.count.status).toBe(InventoryCountStatus.Completed);
    expect(result.event?.stockEffects).toMatchObject([
      { position, measurementsDelta: observed(scope === "populated" ? "-1" : "1") },
    ]);
    expect(await inventory.read.positions({ itemId: "item-a", withinPlacementNodeIds: ["root"] })).toEqual([
      { key: position, measurements: observed(quantity) },
    ]);
    expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["unrelated"] }))[0]?.measurements).toEqual(observed("7"));
    expect(selectedKeys.has("dep:position:" + inventoryStockPositionIdentity(position))).toBe(true);
    expect(selectedEvents.has(unrelated.event.eventId)).toBe(false);
    const head = storage.readSegmentedStockHead();
    expect(await createTestInventory(storage).counts.replaceAbsolute(command)).toEqual({ ...result, replayed: true });
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(world).not.toHaveBeenCalled();
  });

  it("retains observed cargo membership when its carrier leaves, loses a child and returns", async () => {
    const carrier = defineScalarInventoryItem({
      itemId: "carrier", revisionId: "carrier-v1", axisId: "pieces", unit: "piece",
      tracking: { lot: InventoryTrackingRequirement.Forbidden, serial: InventoryTrackingRequirement.Optional },
    });
    const payload = defineScalarInventoryItem({ itemId: "payload", revisionId: "payload-v1", axisId: "pieces", unit: "piece" });
    const catalog = defineInventoryCatalog({
      itemRevisions: [carrier, payload], activeItemRevisionIds: { carrier: carrier.revisionId, payload: payload.revisionId },
    });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog);
    const one = stockAmount("1", "piece");
    const carrierAtRoot = { itemId: carrier.itemId, placementNodeId: "root" };
    const carrierReceipt = await inventory.stock.receive({
      operationId: "receive-carrier", occurredAtEpochMs: time0, to: carrierAtRoot, amount: one,
    });
    await inventory.stock.individualize({
      operationId: "individualize", occurredAtEpochMs: time0, from: carrierAtRoot, amount: one,
      serialId: "cart", asPlacementNode: { category: "cart", acceptsPlacement: true },
    });
    await inventory.placement.move({ operationId: "place-bin", occurredAtEpochMs: time0 + 1, nodeId: "bin", into: "cart" });
    const position = { itemId: payload.itemId, itemRevisionId: payload.revisionId, placementNodeId: "bin" };
    const payloadReceipt = await inventory.stock.receive({
      operationId: "receive-payload", occurredAtEpochMs: time0 + 2, to: position, amount: stockAmount("2", "piece"),
    });
    const unrelated = await inventory.stock.receive({
      operationId: "receive-unrelated", occurredAtEpochMs: time0 + 2,
      to: { itemId: payload.itemId, placementNodeId: "unrelated" }, amount: stockAmount("7", "piece"),
    });
    const selector = { itemId: payload.itemId, withinPlacementNodeIds: ["root"] };
    const lifecycleWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Cargo count lifecycle requested the whole world."));
    await inventory.counts.start({ operationId: "start", countId: "cargo-count", selector, startedAtEpochMs: time1 });
    await inventory.counts.observe({
      operationId: "observe", countId: "cargo-count", observedAtEpochMs: time1,
      observations: [{ position, measurements: observed("1") }],
    });
    expect(lifecycleWorld).not.toHaveBeenCalled();
    lifecycleWorld.mockRestore();

    await inventory.stock.transfer({
      operationId: "leave", occurredAtEpochMs: time1 + 1,
      from: { ...carrierAtRoot, serialId: "cart" }, toPlacementNodeId: "outside", amount: one,
    });
    // The former child stays outside when the now-empty carrier returns.
    await inventory.placement.unplace({ operationId: "unplace-bin", occurredAtEpochMs: time1 + 2, nodeId: "bin" });
    await inventory.stock.transfer({
      operationId: "return", occurredAtEpochMs: time2,
      from: { ...carrierAtRoot, placementNodeId: "outside", serialId: "cart" }, toPlacementNodeId: "root", amount: one,
    });

    /** Selected topology and carrier identities used by the occurrence-cut reader. */
    const selectedKeys = new Set<string>();
    /** Actual retained facts returned for those dependency keys. */
    const selectedEvents = new Set<string>();
    const read = storage.queryInventoryEventsByResourceKeys.bind(storage);
    vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation(async (input) => {
      for (const key of input.resourceKeys) selectedKeys.add(key);
      const page = await read(input);
      for (const event of page.events) selectedEvents.add(event.eventId);
      return page;
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Cargo count reconciliation requested the whole world."));
    const command = { operationId: "reconcile", countId: "cargo-count", completedAtEpochMs: time3 };
    const result = await inventory.counts.reconcile(command);
    expect(result.count.status).toBe(InventoryCountStatus.Completed);
    expect(result.event?.stockEffects).toMatchObject([{ position, measurementsDelta: observed("-1") }]);
    expect(await inventory.read.positions({ itemId: payload.itemId, placementNodeIds: ["bin"] })).toEqual([
      { key: position, measurements: observed("1") },
    ]);
    expect(await inventory.read.positions(selector)).toEqual([]);
    expect(await inventory.read.placementAncestry("bin")).toEqual(["bin"]);
    expect(await inventory.read.placementAncestry("cart")).toEqual(["cart", "root"]);
    expect((await inventory.read.positions({ itemId: carrier.itemId, serialIds: ["cart"] }))[0]?.measurements).toEqual(observed("1"));
    expect(selectedKeys.has("dep:placement-contents:root")).toBe(true);
    expect(selectedKeys.has("dep:placement-edge:bin")).toBe(true);
    expect(selectedKeys.has("dep:serial:" + inventorySerialIdentity(carrier.itemId, "cart"))).toBe(true);
    expect(selectedEvents.has(carrierReceipt.event.eventId)).toBe(true);
    expect(selectedEvents.has(payloadReceipt.event.eventId)).toBe(true);
    expect(selectedEvents.has(unrelated.event.eventId)).toBe(false);
    const head = storage.readSegmentedStockHead();
    expect(await createTestInventory(storage, catalog).counts.reconcile(command)).toEqual({ ...result, replayed: true });
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(world).not.toHaveBeenCalled();
  });

  it("reconciles an unpacked row through the retained package and loose funding history", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    // Exercise the dependency reader on an indexed store without a physical time bound.
    vi.spyOn(storage, "readInventoryOccurrenceBound").mockReturnValue(undefined);
    const inventory = createTestInventory(storage);
    // Reuse the ordinary immutable-package fixture from catalog-stock.test.ts.
    const receipt = await inventory.stock.receive({
      operationId: "package-funding", occurredAtEpochMs: time0,
      to: loosePosition("origin"), itemRevisionId: "item-a-v1", amount: stockAmount("40", "piece"),
    });
    await inventory.stock.pack({
      operationId: "pack-one", occurredAtEpochMs: time1, from: loosePosition("origin"),
      packagingRevisionId: "item-a-box-20-v1", packageCount: 1,
    });
    await inventory.stock.unpack({
      operationId: "unpack-to-count", occurredAtEpochMs: time2,
      from: loosePosition("origin", { packagingRevisionId: "item-a-box-20-v1" }),
      toPlacementNodeId: "counted", packageCount: 1,
    });
    /** Funding facts reached outside the counted destination. */
    const dependencyEvents = new Set<string>();
    const query = storage.queryInventoryEventsByResourceKeys.bind(storage);
    vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation(async (input) => {
      const page = await query(input);
      for (const event of page.events) dependencyEvents.add(event.eventId);
      return page;
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Package count requested the whole world."));
    const command = {
      operationId: "package-count", countId: "package-count", itemRevisionId: "item-a-v1",
      selector: { itemId: "item-a", itemRevisionIds: ["item-a-v1"], placementNodeIds: ["counted"] },
      observedMeasurements: observed("18"), occurredAtEpochMs: time3,
    };
    const result = await inventory.counts.replaceAbsolute(command);
    expect(result.event?.stockEffects).toMatchObject([{
      itemRevisionId: "item-a-v1", position: { placementNodeId: "counted" }, measurementsDelta: observed("-2"),
    }]);
    expect(dependencyEvents.has(receipt.event.eventId)).toBe(true);
    expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["origin"] }))[0]?.measurements).toEqual(observed("20"));
    expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["counted"] }))[0]?.measurements).toEqual(observed("18"));
    expect(await inventory.counts.replaceAbsolute(command)).toEqual({ ...result, replayed: true });
    expect(world).not.toHaveBeenCalled();
  });

  it("reconciles the new unit after a public revision transition using its old funding history", async () => {
    /** Retained source schema from the existing prospective-transition fixture. */
    const first = defineScalarInventoryItem({ itemId: "box", revisionId: "box-count-v1", axisId: "count", unit: "piece" });
    /** New schema representing ten physical pieces as one box. */
    const second = defineScalarInventoryItem({ itemId: "box", revisionId: "box-count-v2", axisId: "count", unit: "box" });
    const storage = createInMemoryInventoryDurableStorage();
    // Exercise the dependency reader on an indexed store without a physical time bound.
    vi.spyOn(storage, "readInventoryOccurrenceBound").mockReturnValue(undefined);
    const inventory = createTestInventory(storage, defineInventoryCatalog({
      itemRevisions: [first], activeItemRevisionIds: { box: first.revisionId },
    }));
    const receipt = await inventory.stock.receive({
      operationId: "transition-funding", occurredAtEpochMs: time0,
      to: { itemId: "box", placementNodeId: "store" }, amount: stockAmount("20", "piece"),
    });
    await inventory.catalog.extend({
      operationId: "publish-new-unit", occurredAtEpochMs: time1,
      extension: { itemRevisions: [second], activeItemRevisionIds: { box: second.revisionId } },
    });
    const plan = await inventory.stock.planRevisionTransition({
      itemId: "box", fromRevisionId: first.revisionId, toRevisionId: second.revisionId,
      conversion: { sourceAmount: "10", targetAmount: "1" },
    });
    await inventory.stock.transitionRevision({
      operationId: "transition-unit", occurredAtEpochMs: time2, plan,
      reason: "Count the same physical stock in its published unit.",
    });
    /** The old-revision receipt must be found even though the selector names only the new revision. */
    const dependencyEvents = new Set<string>();
    const query = storage.queryInventoryEventsByResourceKeys.bind(storage);
    vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation(async (input) => {
      const page = await query(input);
      for (const event of page.events) dependencyEvents.add(event.eventId);
      return page;
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Revision count requested the whole world."));
    const command = {
      operationId: "new-unit-count", countId: "new-unit-count", itemRevisionId: second.revisionId,
      selector: { itemId: "box", itemRevisionIds: [second.revisionId], placementNodeIds: ["store"] },
      observedMeasurements: { primary: { axisId: "count", quantity: parseQuantity("1", "box") }, independent: [] },
      occurredAtEpochMs: time3,
    };
    const result = await inventory.counts.replaceAbsolute(command);
    expect(result.event?.stockEffects).toMatchObject([{
      itemRevisionId: second.revisionId, position: { itemRevisionId: second.revisionId, placementNodeId: "store" },
      measurementsDelta: { primary: { axisId: "count", quantity: parseQuantity("-1", "box") }, independent: [] },
    }]);
    expect(dependencyEvents.has(receipt.event.eventId)).toBe(true);
    expect((await inventory.read.positions({ itemId: "box", itemRevisionIds: [second.revisionId] }))[0]?.measurements).toEqual(command.observedMeasurements);
    expect(await inventory.counts.replaceAbsolute(command)).toEqual({ ...result, replayed: true });
    expect(world).not.toHaveBeenCalled();
  });

  it("moves an ordinary cart while an unrelated direct count remains open", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    for (const nodeId of ["room-a", "room-b", "cart"]) {
      await inventory.placement.define({
        operationId: "define-" + nodeId, occurredAtEpochMs: time0, nodeId,
        placementNode: { acceptsPlacement: true },
      });
    }
    await inventory.placement.move({ operationId: "place-cart", occurredAtEpochMs: time0, nodeId: "cart", into: "room-a" });
    await inventory.stock.receive({ operationId: "cart-stock", occurredAtEpochMs: time0, to: loosePosition("cart"), amount: stockAmount("2", "piece") });
    await inventory.stock.receive({ operationId: "count-stock", occurredAtEpochMs: time0, to: loosePosition("store"), amount: stockAmount("5", "piece") });
    await inventory.counts.start({ operationId: "start", countId: "count", selector: { itemId: "item-a", placementNodeIds: ["store"] }, startedAtEpochMs: time1 });
    const count = await inventory.read.count("count");
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("An unrelated open count forced a cart world read."));
    const command = { operationId: "move-cart", occurredAtEpochMs: time2, nodeId: "cart", into: "room-b", expectedParent: "room-a" };
    const moved = await inventory.placement.move(command);
    expect(moved.event.placementChanges).toEqual([{ nodeId: "cart", fromParentNodeId: "room-a", toParentNodeId: "room-b" }]);
    expect(await inventory.read.count("count")).toEqual(count);
    expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["cart"] }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("2", "piece"));
    expect((await inventory.placement.move(command)).replayed).toBe(true);
    /** The open count must still select the received store row after the unrelated cart moves. */
    const storePosition = (await inventory.read.positions({
      /** Count the same item that was received at store. */
      itemId: "item-a",
      /** Keep the cart's independent stock outside this observation. */
      placementNodeIds: ["store"],
    }))[0];
    if (storePosition === undefined) throw new Error("Missing received store position for the open count after moving the cart.");
    /** Observe the complete published key rather than reconstructing its optional dimensions. */
    const position = storePosition.key;
    await inventory.counts.observe({ operationId: "observe", countId: "count", observedAtEpochMs: time1, observations: [{ position, measurements: observed("5") }] });
    const reconciled = await inventory.counts.reconcile({ operationId: "reconcile", countId: "count", completedAtEpochMs: time3 });
    expect(reconciled.event).toBeUndefined();
    expect(reconciled.count.status).toBe(InventoryCountStatus.Completed);
    expect(world).not.toHaveBeenCalled();
  });

  it("reconciles and exactly retries one bucket without materializing the world", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "receive", occurredAtEpochMs: time0, to: loosePosition("store"), amount: stockAmount("10", "piece") });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Count requested the complete world."));
    const command = {
      operationId: "count", countId: "count", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      observedMeasurements: observed("8"), occurredAtEpochMs: time1,
    };
    const result = await inventory.counts.replaceAbsolute(command);
    expect(result.count.status).toBe(InventoryCountStatus.Completed);
    expect(result.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-2", "piece"));
    expect(result.receipt.worldRevision).toBe(4);
    /** The original completion must publish the live count, complete stock row and head before any retry. */
    const completedCount = await inventory.read.count("count");
    expect(completedCount).toEqual(result.count);
    const completedRows = await inventory.read.positions({ itemId: "item-a" });
    expect(completedRows).toEqual([{
      key: { ...loosePosition("store"), itemRevisionId: "item-a-v2" },
      measurements: scalarInventoryMeasurements("pieces", parseQuantity("8", "piece")),
    }]);
    const completedHead = storage.readSegmentedStockHead();
    expect(completedHead.worldRevision).toBe(4);
    const reopened = createTestInventory(storage);
    expect((await reopened.counts.replaceAbsolute(command)).replayed).toBe(true);
    expect((await reopened.read.count("count"))?.status).toBe(InventoryCountStatus.Completed);
    expect((await reopened.read.positions({ itemId: "item-a" }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("8", "piece"));
    expect(await reopened.read.count("count")).toEqual(completedCount);
    expect(await reopened.read.positions({ itemId: "item-a" })).toEqual(completedRows);
    expect(storage.readSegmentedStockHead()).toEqual(completedHead);
    expect(world).not.toHaveBeenCalled();
  });

  it("preserves both later movements and physically earlier facts recorded after observation", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "receive", occurredAtEpochMs: time0, to: loosePosition("store"), amount: stockAmount("10", "piece") });
    await inventory.counts.start({ operationId: "start", countId: "count", selector: { itemId: "item-a", placementNodeIds: ["store"] }, startedAtEpochMs: time1 });
    /** Retain the actual seeded row for a fixture-specific missing-position diagnostic. */
    const receivedPosition = (await inventory.read.positions({
      /** Stable item identity owning the selected physical stock or claim. */
      itemId: "item-a" }))[0];
    if (receivedPosition === undefined) throw new Error("Missing received store position for movement reconciliation.");
    /** Pass the exact published stock key to observation without reconstructing it. */
    const position = receivedPosition.key;
    await inventory.counts.observe({ operationId: "observe", countId: "count", observedAtEpochMs: time1, observations: [{ position, measurements: observed("8") }] });
    await inventory.stock.issue({ operationId: "later", occurredAtEpochMs: time2, from: loosePosition("store"), amount: stockAmount("3", "piece") });
    await inventory.stock.issue({ operationId: "late-record", occurredAtEpochMs: time1, from: loosePosition("store"), amount: stockAmount("1", "piece") });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Reconciliation requested the complete world."));
    const command = { operationId: "reconcile", countId: "count", completedAtEpochMs: time3 };
    const head = storage.readSegmentedStockHead();
    const preview = await inventory.counts.planReconciliation(command);
    expect(preview.basedOnWorldRevision).toBe(head.worldRevision);
    expect(preview.count.status).toBe(InventoryCountStatus.Observed);
    expect(preview.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-1", "piece"));
    expect(await storage.readOperation(command.operationId)).toBeUndefined();
    expect(storage.readSegmentedStockHead()).toEqual(head);
    const result = await inventory.counts.reconcile(command);
    expect(result.event?.stockEffects).toEqual(preview.event?.stockEffects);
    expect(result.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-1", "piece"));
    expect((await inventory.read.positions({ itemId: "item-a" }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("5", "piece"));
    expect(world).not.toHaveBeenCalled();
  });

  it.each([
    ["3", "2.50", "-2"],
    ["3.00", "-3", "-2.00"],
  ] as const)("retains the original digits when %s is followed by %s", async (received, movement, expected) => {
    const inventory = createTestInventory();
    const to = loosePosition("store");
    await inventory.stock.receive({ operationId: "in", occurredAtEpochMs: time0, to, amount: stockAmount(received, "piece") });
    await inventory.counts.start({ countId: "sheet", operationId: "open", selector: { itemId: "item-a" }, startedAtEpochMs: time1 });
    await inventory.counts.observe({ countId: "sheet", operationId: "observe", observedAtEpochMs: time1,
      observations: [{ position: { ...to, itemRevisionId: "item-a-v2" }, measurements: observed("1") }] });
    if (movement.startsWith("-")) {
      await inventory.stock.issue({ operationId: "later", occurredAtEpochMs: time2, from: to, amount: stockAmount(movement.slice(1), "piece") });
    } else {
      await inventory.stock.receive({ operationId: "later", occurredAtEpochMs: time2, to, amount: stockAmount(movement, "piece") });
    }
    const preview = await inventory.counts.planReconciliation({ countId: "sheet", operationId: "close", completedAtEpochMs: time3 });
    expect(preview.event?.stockEffects[0]?.measurementsDelta).toEqual(observed(expected));
  });

  it.each([["3.00", "3"], ["3", "3.00"]].flatMap(([received, corrected]) => ["correction", "repair"].flatMap((edit) =>
    [false, true].map((later) => ({ received, corrected, edit, later })))))(
    "takes the digits of rewritten history from its replacement ($received to $corrected, $edit, later=$later)",
    async ({ received, corrected, edit, later }) => {
      const to = loosePosition("store");
      /** Only the storage route differs, so both previews must return the same evidence. */
      const review = async (canonical: boolean) => {
        const storage = createInMemoryInventoryDurableStorage();
        const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
        /** An embedded assertion can be replaced without any ordinary root event. */
        const assertion = (assertionId: string, quantity: string) => ({ assertionId,
          assert: (plan: InventoryOnceHistoricalAssertionPlans) => plan.receive({ occurredAtEpochMs: time0, to, amount: stockAmount(quantity, "piece") }) });
        if (edit === "correction") {
          const root = await inventory.stock.receive({ operationId: "in", occurredAtEpochMs: time0, to, amount: stockAmount(received!, "piece") });
          await inventory.stock.correct({ operationId: "edit", occurredAtEpochMs: time1, correctsEventId: root.event.eventId, reason: "Restate digits.",
            replaceWith: (plan) => plan.receive({ occurredAtEpochMs: time0, to, amount: stockAmount(corrected!, "piece") }) });
        } else {
          await inventory.stock.recordHistorical({ operationId: "in", occurredAtEpochMs: time1, reason: "Record a delivery.",
            assertions: [assertion("first", received!)] });
          await inventory.stock.recordHistorical({ operationId: "edit", occurredAtEpochMs: time1, reason: "Restate digits.",
            omittedAssertionIds: ["first"], assertions: [assertion("second", corrected!)] });
        }
        await inventory.counts.start({ countId: "sheet", operationId: "open", selector: { itemId: "item-a" }, startedAtEpochMs: time1 });
        await inventory.counts.observe({ countId: "sheet", operationId: "observe", observedAtEpochMs: time1,
          observations: [{ position: { ...to, itemRevisionId: "item-a-v2" }, measurements: observed("1") }] });
        if (!canonical) vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("A rewritten direct count loaded unrelated history."));
        // A later movement selects the reversible suffix instead of the current balance.
        if (later) await inventory.stock.receive({ operationId: "later", occurredAtEpochMs: time2, to, amount: stockAmount("2", "piece") });
        const command = { countId: "sheet", operationId: "close", completedAtEpochMs: time3 };
        const preview = await inventory.counts.planReconciliation(command);
        expect((await inventory.counts.reconcile(command)).event?.stockEffects).toEqual(preview.event?.stockEffects);
        return preview.event?.stockEffects;
      };
      const indexed = await review(false);
      expect(indexed?.[0]?.measurementsDelta).toEqual(observed(corrected === "3" ? "-2" : "-2.00"));
      expect(indexed).toEqual(await review(true));
    });

  it("keeps the direct balance when only another item has corrected history", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    /** Both items share one journal while each keeps its own revision index. */
    const inventory = createTestInventory(storage, defineInventoryCatalog({
      itemRevisions: [
        defineScalarInventoryItem({ itemId: "item-a", revisionId: "item-a-v2", axisId: "pieces", unit: "piece" }),
        defineScalarInventoryItem({ itemId: "bottle", revisionId: "bottle-v1", axisId: "count", unit: "bottle" }),
      ],
      activeItemRevisionIds: { "item-a": "item-a-v2", bottle: "bottle-v1" },
    }));
    const to = loosePosition("store");
    const other = { itemId: "bottle", placementNodeId: "store" };
    await inventory.stock.receive({ operationId: "in", occurredAtEpochMs: time0, to, amount: stockAmount("3", "piece") });
    const root = await inventory.stock.receive({ operationId: "other", occurredAtEpochMs: time0, to: other, amount: stockAmount("4", "bottle") });
    await inventory.stock.correct({ operationId: "edit", occurredAtEpochMs: time1, correctsEventId: root.event.eventId, reason: "Restate digits.",
      replaceWith: (plan) => plan.receive({ occurredAtEpochMs: time0, to: other, amount: stockAmount("4.0", "bottle") }) });
    await inventory.counts.start({ countId: "sheet", operationId: "open", selector: { itemId: "item-a" }, startedAtEpochMs: time1 });
    await inventory.counts.observe({ countId: "sheet", operationId: "observe", observedAtEpochMs: time1, observations: [] });
    const world = vi.spyOn(storage, "readWorld");
    const history = vi.spyOn(storage, "queryInventoryEvents");
    const preview = await inventory.counts.planReconciliation({ countId: "sheet", operationId: "close", completedAtEpochMs: time3 });
    expect(preview.event?.stockEffects[0]?.measurementsDelta).toEqual(observed("-3"));
    expect(world).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
  });

  it("avoids an unrepresentable intermediate balance when later movements cancel before a late receipt", async () => {
    const inventory = createTestInventory();
    const to = loosePosition("store");
    const amount = stockAmount(String(Number.MAX_SAFE_INTEGER), "piece");
    await inventory.counts.start({ countId: "sheet", operationId: "open", selector: { itemId: "item-a" }, startedAtEpochMs: time1 });
    await inventory.counts.observe({ countId: "sheet", operationId: "observe", observedAtEpochMs: time1, observations: [] });
    await inventory.stock.receive({ operationId: "in", occurredAtEpochMs: time2, to, amount });
    await inventory.stock.issue({ operationId: "out", occurredAtEpochMs: time2, from: to, amount });
    await inventory.stock.receive({ operationId: "late", occurredAtEpochMs: time1, to, amount });
    const command = { countId: "sheet", operationId: "close", completedAtEpochMs: time3 };
    const preview = await inventory.counts.planReconciliation(command);
    expect(preview.event?.stockEffects[0]?.measurementsDelta).toEqual(observed(String(-Number.MAX_SAFE_INTEGER)));
    expect((await inventory.counts.reconcile(command)).event?.stockEffects).toEqual(preview.event?.stockEffects);
  });

  it("matches subtree replay for dense direct receipts, zero balances and unobserved lots", async () => {
    const inventory = createTestInventory();
    const store = loosePosition("store");
    for (let index = 0; index < 48; index += 1) {
      await inventory.stock.receive({ operationId: "receipt-" + index, occurredAtEpochMs: time0,
        to: { ...store, lotId: "lot-" + (index % 8) }, amount: stockAmount("2", "piece") });
    }
    await inventory.stock.issue({ operationId: "empty", occurredAtEpochMs: time1,
      from: { ...store, lotId: "lot-0" }, amount: stockAmount("12", "piece") });
    const [position] = await inventory.read.positions({ itemId: "item-a", lotIds: ["lot-1"] });
    if (!position) throw new Error("Expected an observed lot.");
    const results = [];
    for (const countId of ["direct", "subtree"]) {
      const selector = countId === "direct" ? { itemId: "item-a", placementNodeIds: ["store"] }
        : { itemId: "item-a", withinPlacementNodeIds: ["store"] };
      await inventory.counts.start({ countId, operationId: countId + "-open", selector, startedAtEpochMs: time1 });
      await inventory.counts.observe({ countId, operationId: countId + "-observe", observedAtEpochMs: time2,
        observations: [{ position: position.key, measurements: observed("13") }] });
      const preview = await inventory.counts.planReconciliation({ countId, operationId: countId + "-plan", completedAtEpochMs: time3 });
      results.push(preview.event?.stockEffects.map(({ position, measurementsDelta }) => [position.lotId, measurementsDelta.primary.quantity.amountMinor]));
    }
    expect(results[0]).toEqual(results[1]);
    expect(results[0]).toEqual([["lot-1", 1], ["lot-2", -12], ["lot-3", -12], ["lot-4", -12],
      ["lot-5", -12], ["lot-6", -12], ["lot-7", -12]]);
  });

  it.each(["indexed", "canonical"] as const)("previews a matching %s count without issuing a receipt or consuming an identity", async route => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(route === "indexed" ? storage : canonicalForwardingStorage(storage));
    const countId = "match";
    const command = { operationId: "finish", countId, completedAtEpochMs: time3 };
    await inventory.stock.receive({ operationId: "supply", occurredAtEpochMs: time0, to: loosePosition("store"), amount: stockAmount("4", "piece") });
    await inventory.counts.start({ operationId: "start", countId, selector: { itemId: "item-a", placementNodeIds: ["store"] }, startedAtEpochMs: time1 });
    await expect(inventory.counts.planReconciliation(command)).rejects.toThrow(/observed/i);
    const [row] = await inventory.read.positions({ itemId: "item-a" });
    if (!row) throw new Error("Missing count fixture.");
    await inventory.counts.observe({ operationId: "observe", countId, observedAtEpochMs: time2,
      observations: [{ position: row.key, measurements: observed("4") }] });
    const before = storage.readSegmentedStockHead();
    const preview = await inventory.counts.planReconciliation(command);
    expect(preview.event).toBeUndefined();
    expect(await inventory.counts.planReconciliation(command)).toEqual(preview);
    expect(await storage.readOperation(command.operationId)).toBeUndefined();
    expect(storage.readSegmentedStockHead()).toEqual(before);
    const result = await inventory.counts.reconcile(command);
    expect(result.count.status).toBe(InventoryCountStatus.Completed);
    expect(result.event).toBeUndefined();
    await expect(inventory.counts.planReconciliation(command)).rejects.toThrow(/unused operationId/);
    expect((await inventory.counts.reconcile(command)).replayed).toBe(true);
  });

  it.each([
    ["indexed", "reconciliation"], ["indexed", "receipt"], ["canonical", "reconciliation"], ["canonical", "receipt"],
  ] as const)("rejects a %s preview when a peer %s uses its operation after the first lookup", async (route, work) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(route === "indexed" ? storage : canonicalForwardingStorage(storage));
    const peer = createTestInventory(storage);
    const command = { operationId: "finish", countId: "sheet", completedAtEpochMs: time3 };
    const position = { ...loosePosition("store"), itemRevisionId: "item-a-v2" };
    await inventory.stock.receive({ operationId: "supply", occurredAtEpochMs: time0, to: loosePosition("store"), amount: stockAmount("4", "piece") });
    await inventory.counts.start({ operationId: "start", countId: "sheet", selector: { itemId: "item-a" }, startedAtEpochMs: time1 });
    await inventory.counts.observe({ operationId: "observe", countId: "sheet", observedAtEpochMs: time2,
      observations: [{ position, measurements: observed("3") }] });
    vi.spyOn(storage, "readOperation").mockImplementationOnce(async () => {
      if (work === "reconciliation") await peer.counts.reconcile(command);
      else await peer.stock.receive({ operationId: command.operationId, occurredAtEpochMs: time3, to: loosePosition("store"), amount: stockAmount("1", "piece") });
      return undefined;
    });
    await expect(inventory.counts.planReconciliation(command)).rejects.toThrow(/unused operationId/);
    if (work === "receipt") return;
    expect((await inventory.counts.reconcile(command)).replayed).toBe(true);
    const [row] = await inventory.read.positions({ itemId: "item-a" });
    expect(row?.measurements).toEqual(observed("3"));
  });

  it("publishes a matching count as three eventless lifecycle receipts", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "receive", occurredAtEpochMs: time0, to: loosePosition("store"), amount: stockAmount("10", "piece") });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Matching count requested the complete world."));
    const command = { operationId: "same", countId: "same", selector: { itemId: "item-a", placementNodeIds: ["store"] }, observedMeasurements: observed("10"), occurredAtEpochMs: time1 };
    const result = await inventory.counts.replaceAbsolute(command);
    expect(result.event).toBeUndefined();
    expect(result.receipt.worldRevision).toBe(4);
    expect(storage.readSegmentedStockHead().recordSequence).toBe(1);
    expect((await inventory.counts.replaceAbsolute(command)).replayed).toBe(true);
    expect(world).not.toHaveBeenCalled();
  });

  /** One original interruption cut and whether its atomic publication is already visible. */
  interface CountPublicationCut {
    /** Durable write stage interrupted by the one-shot failure. */
    readonly stage: InventoryStorageWriteStage;
    /** Observe the write immediately before or after that stage. */
    readonly timing: "before" | "after";
    /** True only for cuts at or after the shared publication pointer changes. */
    readonly published: boolean;
  }
  /** Preserve every original pre-publication and post-publication cut. */
  const publicationCuts: readonly CountPublicationCut[] = [
    { stage: InventoryStorageWriteStage.Counts, timing: "after", published: false },
    { stage: InventoryStorageWriteStage.PublishWorld, timing: "before", published: false },
    { stage: InventoryStorageWriteStage.PublishWorld, timing: "after", published: true },
    { stage: InventoryStorageWriteStage.CompactOperation, timing: "before", published: true },
  ];
  it.each(publicationCuts)("repairs interruption at $stage/$timing without exposing partial count truth", async ({ stage, timing, published }) => {
    /** Keep receipt, count-start and observation setup outside the injected failure. */
    let armed = false;
    /** Fail only once so generic repair and exact retry can complete normally. */
    let interrupted = false;
    const storage = createInMemoryInventoryDurableStorage({
      failpoint: (point) => {
        if (armed && !interrupted && point.operationId === "reconcile" && point.stage === stage && point.timing === timing) {
          interrupted = true;
          throw new Error("Interrupted count.");
        }
      },
    });
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "receive", occurredAtEpochMs: time0, to: loosePosition("store"), amount: stockAmount("10", "piece") });
    await inventory.counts.start({ operationId: "start", countId: "count", selector: { itemId: "item-a", placementNodeIds: ["store"] }, startedAtEpochMs: time1 });
    /** Retain the actual seeded row for a fixture-specific missing-position diagnostic. */
    const receivedPosition = (await inventory.read.positions({
      /** Stable item identity owning the selected physical stock or claim. */
      itemId: "item-a" }))[0];
    if (receivedPosition === undefined) throw new Error("Missing received store position for interrupted reconciliation.");
    /** Pass the exact published stock key to observation without reconstructing it. */
    const position = receivedPosition.key;
    await inventory.counts.observe({ operationId: "observe", countId: "count", observedAtEpochMs: time1, observations: [{ position, measurements: observed("8") }] });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Repair requested the complete world."));
    const before = storage.readSegmentedStockHead();
    armed = true;
    const command = { operationId: "reconcile", countId: "count", completedAtEpochMs: time2 };
    await expect(inventory.counts.reconcile(command)).rejects.toThrow("Interrupted count.");
    // A read-only preview must not resume a command left applying at any publication cut.
    await expect(inventory.counts.planReconciliation(command)).rejects.toThrow(/unused operationId/);
    const applying = await storage.readOperation(command.operationId);
    expect(applying?.state).toBe(InventoryDurableOperationState.Applying);
    /** The retained native plan owns the complete event before any repair can publish it. */
    const frozenEvent = applying?.segmentedPlan?.event;
    /** The operation's exact receipt must survive plan compaction and command replay. */
    const frozenReceipt = applying?.receipt;
    expect(frozenEvent).toBeDefined();
    expect(frozenReceipt).toBeDefined();
    expect((await inventory.read.count("count"))?.status).toBe(published ? InventoryCountStatus.Completed : InventoryCountStatus.Observed);
    expect((await inventory.read.positions({ itemId: "item-a" })).map(
      /** Inspect the complete item partition at the interruption cut. */
      ({ key, measurements }) => ({ key, measurements }),
    )).toEqual([{
      /** The exact public receipt key must remain the only row. */
      key: position,
      /** Publication changes the entire measurement vector atomically. */
      measurements: observed(published ? "8" : "10"),
    }]);
    expect(storage.readSegmentedStockHead()).toEqual(published
      ? { ...before, worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 }
      : before);
    await repairInventoryDurableOperations({ storage });
    const completed = await storage.readOperation(command.operationId);
    expect(completed?.state).toBe(InventoryDurableOperationState.Completed);
    expect(completed?.event).toEqual(frozenEvent);
    expect(completed?.receipt).toEqual(frozenReceipt);
    const reopened = createTestInventory(storage);
    expect((await reopened.read.count("count"))?.status).toBe(InventoryCountStatus.Completed);
    expect((await reopened.read.positions({ itemId: "item-a" })).map(
      /** Generic repair must publish the complete result before a reconcile retry can run. */
      ({ key, measurements }) => ({ key, measurements }),
    )).toEqual([{
      /** Repair retains the same sole physical identity. */
      key: position,
      /** The repaired count publishes exactly the observed eight pieces. */
      measurements: observed("8"),
    }]);
    const repairedHead = storage.readSegmentedStockHead();
    expect(repairedHead).toEqual({ ...before, worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
    const repaired = await reopened.counts.reconcile(command);
    expect(storage.readSegmentedStockHead()).toEqual(repairedHead);
    expect(repaired.replayed).toBe(true);
    expect(repaired.event).toEqual(frozenEvent);
    expect(repaired.receipt).toEqual(frozenReceipt);
    expect(repaired.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-2", "piece"));
    expect((await reopened.read.count("count"))?.status).toBe(InventoryCountStatus.Completed);
    expect(world).not.toHaveBeenCalled();
  });

  it.each([{
    /** Original whole-piece pricing control. */
    observedText: "12",
    /** Whole surplus shares minor digits with the decimal case. */
    surplusText: "2",
  }, {
    /** Decimal observation distinguishes scale while preserving all retry controls. */
    observedText: "10.2",
    /** This has the same minor digit as two pieces but a different exact quantity. */
    surplusText: "0.2",
  }])("freezes derived pricing for $surplusText pieces before an interrupted start and does not price the retry again",
    /** Price each exact discrepancy once and retain it through repair and changed-intent rejection. */
    async ({ observedText, surplusText }) => {
    /** Stop once while freezing the start so generic recovery can finish without another interruption. */
    let interrupted = false;
    /** Real storage derives metadata through its supported count preparation hook. */
    class CostedStorage extends InMemoryInventoryDurableStorage {
      /** Number of side-effect-free pricing attempts before a start is frozen. */
      preparations = 0;
      /** Freeze the exact core discrepancy in adapter-owned metadata. */
      prepareSegmentedCountStart(input: PrepareInventorySegmentedCountStartInput) {
        this.preparations += 1;
        const effect = input.preflightEvent?.stockEffects[0];
        if (effect === undefined) throw new Error("Expected positive surplus.");
        return {
          /** Application cost facts derived once from the original positive discrepancy. */
          frozenCost: {
            /** Exact quantity priced by this preparation. */
            quantity: {
              /** Preserve magnitude, decimal scale and unit together in retained metadata. */
              ...effect.measurementsDelta.primary.quantity,
            },
            /** Total cost retained through repair and retry. */
            total: 12,
            /** Currency associated with the retained total. */
            currency: "THB",
          },
        };
      }
    }
    const storage = new CostedStorage({
      failpoint: (point) => {
        if (!interrupted && point.operationId === "costed" && point.stage === InventoryStorageWriteStage.Counts && point.timing === "after") {
          interrupted = true;
          throw new Error("Interrupted start.");
        }
      },
    });
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "receive", occurredAtEpochMs: time0, to: loosePosition("store"), amount: stockAmount("10", "piece") });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Costed count requested the complete world."));
    const command = {
      /** The start operation retains the caller's intent before deriving cost. */
      operationId: "costed",
      /** Stable count lifecycle resumed after repair. */
      countId: "costed",
      /** Only the received item at store is counted. */
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      /** The exact observation implies the selected whole or fractional surplus. */
      observedMeasurements: observed(observedText),
      /** Physical observation cut, distinct from durable write time. */
      occurredAtEpochMs: time1,
      /** Caller-authored total participates in intent before adapter-derived frozenCost. */
      metadata: { declaredTotal: 12 },
    };
    /** Starting the count may publish lifecycle state but must not append a stock discrepancy. */
    const before = storage.readSegmentedStockHead();
    await expect(inventory.counts.replaceAbsolute(command)).rejects.toThrow("Interrupted start.");
    /** Repair must publish the exact cost already retained by the interrupted start. */
    const frozenCost = (await storage.readOperation("costed"))?.segmentedPlan?.countDelta?.count.metadata?.frozenCost;
    expect(frozenCost).toEqual({
      /** Preserve complete original magnitude, scale and unit. */
      quantity: parseQuantity(surplusText, "piece"),
      /** Retain the adapter-authored total through repair. */
      total: 12,
      /** Preserve its exact currency alongside quantity. */
      currency: "THB",
    });
    expect(await inventory.read.count("costed")).toBeUndefined();
    await repairInventoryDurableOperations({ storage });
    expect((await storage.readOperation("costed"))?.state).toBe(InventoryDurableOperationState.Completed);
    const started = await inventory.read.count("costed");
    expect(started?.status).toBe(InventoryCountStatus.Started);
    expect(started?.metadata?.frozenCost).toEqual(frozenCost);
    expect(storage.readSegmentedStockHead().recordSequence).toBe(before.recordSequence);
    const result = await createTestInventory(storage).counts.replaceAbsolute(command);
    expect(result.count.status).toBe(InventoryCountStatus.Completed);
    expect(result.event?.stockEffects.map(
      /** The retry must publish exactly the originally priced surplus at its complete stock identity. */
      ({ position, measurementsDelta }) => [position, measurementsDelta],
    )).toEqual([[
      {
        /** The surplus belongs to the received item. */
        itemId: "item-a",
        /** Keep the exact scalar revision frozen by the count. */
        itemRevisionId: "item-a-v2",
        /** The counted bucket is store, with no other stock dimensions. */
        placementNodeId: "store",
      },
      observed(surplusText),
    ]]);
    expect((await inventory.read.positions(command.selector)).map(
      /** Check the live bucket and full vector before a later retry could repair missing stock. */
      ({ key, measurements }) => [key, measurements],
    )).toEqual([[
      {
        /** The resulting stock still belongs to the received item. */
        itemId: "item-a",
        /** Reconciliation cannot reinterpret the retained item revision. */
        itemRevisionId: "item-a-v2",
        /** The surplus must be visible at the original counted placement. */
        placementNodeId: "store",
      },
      observed(observedText),
    ]]);
    expect(result.count.metadata?.frozenCost).toEqual({
      /** Preserve complete original magnitude, scale and unit. */
      quantity: parseQuantity(surplusText, "piece"),
      /** Retain the adapter-authored total through repair. */
      total: 12,
      /** Preserve its exact currency alongside quantity. */
      currency: "THB",
    });
    expect(storage.preparations).toBe(1);
    await expect(inventory.counts.replaceAbsolute({ ...command, metadata: { declaredTotal: 13 } })).rejects.toThrow("changed intent");
    expect(world).not.toHaveBeenCalled();
  });

  /** A late physical receipt may change the retained observation's original discrepancy. */
  interface RetainedCountRaceCase {
    /** Physical relationship exercised by this case. */
    readonly scenario: string;
    /** Exact quantity observed at the fixed count occurrence time. */
    readonly observedQuantity: string;
    /** Exact quantity of a receipt recorded after the count start. */
    readonly lateReceiptQuantity: string;
    /** Receipt occurrence determines whether it changes the original observation cut. */
    readonly receiptOccurredAtEpochMs: number;
    /** An equal earlier issue preserves the signed discrepancy while changing its computed scale. */
    readonly cancellingIssueQuantity?: string;
    /** A changed original discrepancy must reject retained derived metadata. */
    readonly expectRejection: boolean;
  }
  /** Keep before-observation changes separate from later movements that preserve the discrepancy. */
  const retainedCountRaceCases: readonly RetainedCountRaceCase[] = [
    { scenario: "signed discrepancy changes", observedQuantity: "11", lateReceiptQuantity: "2", receiptOccurredAtEpochMs: time1, expectRejection: true },
    { scenario: "a discrepancy appears", observedQuantity: "10", lateReceiptQuantity: "1", receiptOccurredAtEpochMs: time1, expectRejection: true },
    { scenario: "the discrepancy disappears", observedQuantity: "11", lateReceiptQuantity: "1", receiptOccurredAtEpochMs: time1, expectRejection: true },
    { scenario: "later movement preserves the discrepancy", observedQuantity: "8", lateReceiptQuantity: "1", receiptOccurredAtEpochMs: time2, expectRejection: false },
    { scenario: "cancelling earlier movements change only scale", observedQuantity: "9", lateReceiptQuantity: "1.0",
      cancellingIssueQuantity: "1.0", receiptOccurredAtEpochMs: time1, expectRejection: false },
  ];
  it.each(retainedCountRaceCases)("binds retained derived metadata when $scenario", async ({
    observedQuantity: quantity, lateReceiptQuantity: lateQuantity,
    receiptOccurredAtEpochMs: lateOccurredAtEpochMs, expectRejection: reject, cancellingIssueQuantity,
  }) => {
    /** Lose one response after the first stage has durably retained its prepared metadata. */
    let interrupted = false;
    /** Derive application metadata from the core preflight without an adapter-specific discrepancy guard. */
    class DerivedMetadataStorage extends InMemoryInventoryDurableStorage {
      /** Preparation must happen once even when the lifecycle is resumed through another facade. */
      preparations = 0;
      /** Stop the caller before observation while preserving the real published count start. */
      override async commitSegmentedCountOperation(input: CommitInventorySegmentedCountOperationInput): Promise<CommitInventoryCountOperationResult | undefined> {
        const committed = await super.commitSegmentedCountOperation(input);
        if (!interrupted && input.operationId === "derived-start" && committed !== undefined) {
          interrupted = true;
          throw new Error("Interrupted derived start.");
        }
        return committed;
      }
      /** Keep both event presence and its signed quantity observable in retained metadata. */
      prepareSegmentedCountStart(input: PrepareInventorySegmentedCountStartInput) {
        this.preparations += 1;
        return {
          /** Application facts prepared from the original discrepancy only. */
          derivedDiscrepancy: {
            /** Eventless and eventful preflights remain different observations. */
            eventPresent: input.preflightEvent !== undefined,
            /** Preserve the sign so equal-magnitude opposite effects are distinguishable. */
            quantity: {
              /** Keep exact zero quantity separately from whether the preflight contains an event. */
              ...(input.preflightEvent?.stockEffects[0]?.measurementsDelta.primary.quantity ?? parseQuantity("0", "piece")),
            },
          },
        };
      }
    }
    const storage = new DerivedMetadataStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "derived-receive", occurredAtEpochMs: time0, to: loosePosition("store"), amount: stockAmount("10", "piece") });
    /** All count and recovery work must stay on the supported native route. */
    const world = vi.spyOn(storage, "readWorld").mockImplementation(async () => { throw new Error("Derived count requested the complete world."); });
    const command = {
      /** Stable start identity whose prepared metadata is retained before interruption. */
      operationId: "derived-start",
      /** One count shared by the one-call and direct lifecycle entry points. */
      countId: "derived-count",
      /** Select the one physical bucket used by both receipts. */
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      /** Fixed observation whose discrepancy can change when an earlier fact arrives. */
      observedMeasurements: observed(quantity),
      /** The physical observation cut stays fixed across every retry. */
      occurredAtEpochMs: time1,
    };
    await expect(inventory.counts.replaceAbsolute(command)).rejects.toThrow("Interrupted derived start.");
    /** Capture the exact published start before any receipt can change its preflight discrepancy. */
    const frozenMetadata = (await inventory.read.count(command.countId))?.metadata;
    expect(frozenMetadata?.derivedDiscrepancy).toEqual({
      /** Eventless preflight remains distinct from a present zero-valued observation. */
      eventPresent: quantity !== "10",
      /** Assert the complete signed quantity, including scale and unit. */
      quantity: parseQuantity(String(Number(quantity) - 10), "piece"),
    });
    await inventory.stock.receive({ operationId: "derived-late-receive", occurredAtEpochMs: lateOccurredAtEpochMs, to: loosePosition("store"), amount: stockAmount(lateQuantity, "piece") });
    if (cancellingIssueQuantity !== undefined) {
      await inventory.stock.issue({ operationId: "derived-late-issue", occurredAtEpochMs: lateOccurredAtEpochMs,
        from: loosePosition("store"), amount: stockAmount(cancellingIssueQuantity, "piece") });
    }
    /** Reopening must use the retained start instead of preparing metadata from the new head. */
    const reopened = createTestInventory(storage);
    const beforePositions = await reopened.read.positions({ itemId: "item-a" });
    const directReconcile = {
      /** Direct lifecycle completion must use the same discrepancy check as replaceAbsolute. */
      operationId: "derived-direct-reconcile",
      /** Resume the count whose metadata was already durably prepared. */
      countId: command.countId,
      /** A legitimate later completion time is not part of the discrepancy fingerprint. */
      completedAtEpochMs: time3,
    };
    if (reject) {
      /** The rejected one-call retry may retain only its eventless observation. */
      const beforeAbsoluteRetry = storage.readSegmentedStockHead();
      await expect(reopened.counts.replaceAbsolute(command)).rejects.toThrow("discrepancy changed after start metadata was prepared");
      expect(storage.readSegmentedStockHead()).toEqual({ ...beforeAbsoluteRetry, worldRevision: beforeAbsoluteRetry.worldRevision + 1 });
      const observedCount = await reopened.read.count(command.countId);
      expect(observedCount?.status).toBe(InventoryCountStatus.Observed);
      expect(observedCount?.metadata).toEqual(frozenMetadata);
      expect(observedCount?.observations).toEqual([{
        /** The rejected retry must retain the complete original counted bucket. */
        position: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "store" },
        /** Preserve the exact authored observation, not a replacement that hides the changed discrepancy. */
        measurements: observed(quantity),
      }]);
      expect(await reopened.read.positions({ itemId: "item-a" })).toEqual(beforePositions);
      /** Only the observation is retained; neither completion path may publish the changed discrepancy. */
      const beforeDirectReconcile = storage.readSegmentedStockHead();
      await expect(reopened.counts.reconcile(directReconcile)).rejects.toThrow("discrepancy changed after start metadata was prepared");
      expect(storage.readSegmentedStockHead()).toEqual(beforeDirectReconcile);
      expect(await storage.readOperation(directReconcile.operationId)).toBeUndefined();
      expect(await reopened.read.count(command.countId)).toEqual(observedCount);
      expect(await reopened.read.positions({ itemId: "item-a" })).toEqual(beforePositions);
    } else {
      const position = beforePositions[0]?.key;
      if (position === undefined) throw new Error("Expected the retained count position.");
      await reopened.counts.observe({ operationId: "derived-direct-observe", countId: command.countId, observedAtEpochMs: time1, observations: [{ position, measurements: observed(quantity) }] });
      const completed = await reopened.counts.reconcile(directReconcile);
      expect(completed.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(
        parseQuantity(cancellingIssueQuantity === undefined ? "-2" : "-1.0", "piece"));
      expect(completed.count.metadata).toEqual(frozenMetadata);
      expect(completed.count.status).toBe(InventoryCountStatus.Completed);
      expect((await reopened.read.positions({ itemId: "item-a" }))[0]?.measurements.primary.quantity).toEqual(
        parseQuantity(cancellingIssueQuantity === undefined ? "9" : "9.0", "piece"));
      /** Changed observation-through sequence and completion time still allow an exact semantic discrepancy. */
      const completedHead = storage.readSegmentedStockHead();
      expect(await reopened.counts.reconcile(directReconcile)).toEqual({ ...completed, replayed: true });
      expect(storage.readSegmentedStockHead()).toEqual(completedHead);
    }
    expect(storage.preparations).toBe(1);
    expect(world).not.toHaveBeenCalled();
  });

  it("traverses branching provenance once as unrelated positions and history grow", async () => {
    /** Compare selected storage work and route matching with and without unrelated history. */
    const rowCounts: number[] = [];
    /** Include the shared count reducers when measuring selected provenance work. */
    const routeChecks: number[] = [];
    /** Doubling a modest chain distinguishes repeated traversal from selected linear work. */
    for (const [chainLength, unrelated] of [[12, 0], [24, 0], [24, 200]] as const) {
      const storage = createInMemoryInventoryDurableStorage();
      // Exercise the dependency reader on an indexed store without a physical time bound.
      vi.spyOn(storage, "readInventoryOccurrenceBound").mockReturnValue(undefined);
      const inventory = createTestInventory(storage);
      await inventory.stock.receive({ operationId: "source-a", occurredAtEpochMs: time0, to: loosePosition("a0"), amount: stockAmount("4", "piece") });
      await inventory.stock.receive({ operationId: "source-b", occurredAtEpochMs: time0, to: loosePosition("b0"), amount: stockAmount("6", "piece") });
      await inventory.stock.transferMany({
        operationId: "branch", occurredAtEpochMs: time0,
        lines: [
          { from: loosePosition("a0"), toPlacementNodeId: "a1", amount: stockAmount("4", "piece") },
          { from: loosePosition("b0"), toPlacementNodeId: "a2", amount: stockAmount("6", "piece") },
        ],
      });
      await inventory.stock.transfer({ operationId: "merge", occurredAtEpochMs: time0, from: loosePosition("a1"), toPlacementNodeId: "a2", amount: stockAmount("4", "piece") });
      await inventory.stock.transfer({ operationId: "chain-start", occurredAtEpochMs: time0, from: loosePosition("a2"), toPlacementNodeId: "chain-0", amount: stockAmount("10", "piece") });
      for (let index = 1; index < chainLength; index += 1) {
        await inventory.stock.transfer({ operationId: "chain-" + index, occurredAtEpochMs: time0, from: loosePosition("chain-" + (index - 1)), toPlacementNodeId: "chain-" + index, amount: stockAmount("10", "piece") });
      }
      await inventory.stock.transfer({ operationId: "selected", occurredAtEpochMs: time0, from: loosePosition("chain-" + (chainLength - 1)), toPlacementNodeId: "store", amount: stockAmount("10", "piece") });
      for (let index = 0; index < unrelated; index += 1) {
        await inventory.stock.receive({ operationId: "other-" + index, occurredAtEpochMs: time0, to: loosePosition("other-" + index), amount: stockAmount("1", "piece") });
      }
      /** Count rows read through exact position postings, including overlapping facts. */
      let returnedRows = 0;
      const read = storage.queryInventoryEventsByResourceKeys.bind(storage);
      vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation(async (input) => {
        expect(input.resourceKeys).not.toHaveLength(0);
        for (const key of input.resourceKeys) expect(key).toContain("dep:position:");
        const page = await read(input);
        returnedRows += page.events.length;
        return page;
      });
      const broad = vi.spyOn(storage, "queryInventoryEvents");
      const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Count requested unrelated stock/history."));
      /** Observe selector calls without replacing the selector or altering retained records. */
      const matches = vi.spyOn(selectors, "inventoryStockPositionMatchesNormalizedSelector");
      /** Exact retry retains the discrepancy from the complete incoming provenance closure. */
      const command = { operationId: "count", countId: "count", selector: { itemId: "item-a", placementNodeIds: ["store"] }, observedMeasurements: observed("8"), occurredAtEpochMs: time1 };
      try {
        const result = await inventory.counts.replaceAbsolute(command);
        routeChecks.push(matches.mock.calls.length);
        expect(result.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-2", "piece"));
        expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["store"] }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("8", "piece"));
        expect(await inventory.counts.replaceAbsolute(command)).toEqual({ ...result, replayed: true });
        expect(world).not.toHaveBeenCalled();
        expect(broad).not.toHaveBeenCalled();
        rowCounts.push(returnedRows);
      } finally {
        matches.mockRestore();
      }
    }
    const shorterChainRows = rowCounts[0];
    if (shorterChainRows === undefined) throw new Error("Missing shorter-chain returned-row observation.");
    expect(shorterChainRows).toBeGreaterThan(2);
    expect(rowCounts[1]).toBeLessThanOrEqual(shorterChainRows * 2);
    expect(rowCounts[2]).toBe(rowCounts[1]);
    expect(routeChecks[2]).toBe(routeChecks[1]);
    // The branch route to a1 arrives before a1 is relevant and must still be available when a1 is discovered.
    // Doubling the chain must not more than double selected work, including the unchanged count reducers.
    const shorterChainChecks = routeChecks[0];
    if (shorterChainChecks === undefined) throw new Error("Missing shorter-chain work observation.");
    expect(shorterChainChecks).toBeGreaterThan(0);
    expect(routeChecks[1]).toBeLessThanOrEqual(shorterChainChecks * 2);
  });
  it("drains remembered carrier parents once across repeated public embodiment assertions", async () => {
    /** Quadruple both the genuine carrier history and the number of identical public assertions. */
    const positionReads: number[] = [];
    for (const width of [8, 32]) {
      const storage = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(storage);
      await inventory.stock.receive({
        /** The real serialized carrier begins inside the counted subtree. */
        operationId: "carrier-parent-seed",
        /** Record the carrier before its embodiment declaration. */
        occurredAtEpochMs: time0,
        /** This serial's public movement history supplies the remembered parents. */
        to: loosePosition("root", { serialId: "PARENT-CARRIER" }),
        /** A serialized carrier owns one piece throughout the fixture. */
        amount: stockAmount("1", "piece"),
      });
      /** Reassert the same supported definition without changing the serial's identity or metadata. */
      const placementNode = {
        /** Ordinary public metadata links the node to the actual received carrier. */
        embodiedBy: {
          /** The serial belongs to the counted fixture item. */
          itemId: "item-a",
          /** Exact immutable serial identity received above. */
          serialId: "PARENT-CARRIER",
        },
      };
      await inventory.placement.define({
        /** Establish the carrier's ordinary placement-node lifetime. */
        operationId: "carrier-parent-define",
        /** Its definition precedes movement and repeated assertions. */
        occurredAtEpochMs: time0 + 1,
        /** This actual node carries the counted cargo. */
        nodeId: "PARENT-NODE",
        /** Publish the same definition later reasserted through the public API. */
        placementNode,
      });
      await inventory.stock.receive({
        /** Cargo makes the embodied subtree relevant to the count. */
        operationId: "carrier-parent-cargo",
        /** Receive cargo before any carrier movement. */
        occurredAtEpochMs: time0 + 2,
        /** Cargo remains directly inside the real embodied node. */
        to: loosePosition("PARENT-NODE"),
        /** The independent loose cargo remains two pieces. */
        amount: stockAmount("2", "piece"),
      });
      /** Each movement introduces one real historical parent for the same serialized carrier. */
      let previous = "root";
      for (let index = 0; index < width; index += 1) {
        const destination = "carrier-stop-" + index;
        await inventory.stock.transfer({
          /** Retain every movement as a distinct physical event. */
          operationId: "carrier-parent-move-" + index,
          /** All earlier moves precede the repeated metadata assertions. */
          occurredAtEpochMs: time1,
          /** Move the genuine complete carrier row from its current parent. */
          from: loosePosition(previous, { serialId: "PARENT-CARRIER" }),
          /** This parent adds one entry to the serial's real history. */
          toPlacementNodeId: destination,
          /** Movement conserves the one serialized piece. */
          amount: stockAmount("1", "piece"),
        });
        previous = destination;
      }
      for (let index = 0; index < width; index += 1) {
        await inventory.placement.define({
          /** A new operation may legitimately reassert identical node metadata. */
          operationId: "carrier-parent-reassert-" + index,
          /** Reassertions are ordered after the remembered movements. */
          occurredAtEpochMs: time1 + 1,
          /** Reassert only the same real embodied node. */
          nodeId: "PARENT-NODE",
          /** No fabricated count state or adapter record enters this history. */
          placementNode,
        });
      }
      for (const destination of ["late-parent", "root"]) {
        await inventory.stock.transfer({
          /** These later positions must still add their own ancestry dependencies. */
          operationId: "carrier-parent-later-" + destination,
          /** Later discovery must not require redraining the complete earlier history. */
          occurredAtEpochMs: time1 + 2,
          /** Continue from the carrier's actual current row. */
          from: loosePosition(previous, { serialId: "PARENT-CARRIER" }),
          /** Finally return both carrier and nested cargo to the counted subtree. */
          toPlacementNodeId: destination,
          /** Preserve the complete serialized carrier. */
          amount: stockAmount("1", "piece"),
        });
        previous = destination;
      }
      const selector = {
        /** Count carrier and cargo under their actual common item definition. */
        itemId: "item-a",
        /** Historical parent facts establish physical membership in this subtree. */
        withinPlacementNodeIds: ["root"],
      };
      const before = await inventory.read.positions(selector);
      expect(before).toHaveLength(2);
      await inventory.counts.start({
        /** Retain one ordinary subtree count. */
        operationId: "carrier-parent-start",
        /** Observe and reconcile that same public count. */
        countId: "carrier-parent-count",
        /** Count after every valid movement and metadata assertion. */
        startedAtEpochMs: time2,
        /** Ordinary selector counts retain their complete subtree semantics. */
        selector,
      });
      await inventory.counts.observe({
        /** Observe actual published rows without constructing count internals. */
        operationId: "carrier-parent-observe",
        /** Match the genuine started count. */
        countId: "carrier-parent-count",
        /** Observation is at the completed physical history cut. */
        observedAtEpochMs: time2,
        /** Preserve both complete measurement vectors and real physical keys. */
        observations: before.map(({ key, measurements }) => ({ position: key, measurements })),
      });
      /** Count real parent-field accesses while forwarding every immutable adapter value unchanged. */
      let reads = 0;
      const keys = new Set<string>();
      const read = storage.queryInventoryEventsByResourceKeys.bind(storage);
      const resources = vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation(async (input) => {
        for (const key of input.resourceKeys) keys.add(key);
        const page = await read(input);
        return {
          ...page,
          /** Observe the returned genuine history, including later-discovered serial positions. */
          events: page.events.map((event) => ({
            ...event,
            /** Every physical effect retains exactly its original facts. */
            stockEffects: event.stockEffects.map((effect) => ({
              ...effect,
              /** Property access observation adds no fake stock, metadata or ordering. */
              position: new Proxy(effect.position, {
                /** Forward all fields while measuring actual work on this real serial's parent history. */
                get(target, property, receiver) {
                  if (property === "placementNodeId" && target.serialId === "PARENT-CARRIER") reads += 1;
                  return Reflect.get(target, property, receiver);
                },
              }),
            })),
          })),
        };
      });
      const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Carrier count requested a complete world."));
      const broad = vi.spyOn(storage, "queryInventoryEvents").mockRejectedValue(new Error("Carrier count requested broad history."));
      try {
        const result = await inventory.counts.reconcile({
          /** Reconcile the observed public subtree without changing physical stock. */
          operationId: "carrier-parent-reconcile",
          /** Retain the same count throughout the measurement. */
          countId: "carrier-parent-count",
          /** Completion follows the physical observation. */
          completedAtEpochMs: time3,
        });
        positionReads.push(reads);
        expect(result.event).toBeUndefined();
        expect(result.count.status).toBe(InventoryCountStatus.Completed);
        expect(await inventory.read.positions(selector)).toEqual(before);
        expect(keys).toContain("dep:placement-definition:late-parent");
        expect(keys).toContain("dep:placement-edge:late-parent");
        expect(world).not.toHaveBeenCalled();
        expect(broad).not.toHaveBeenCalled();
      } finally {
        resources.mockRestore();
        world.mockRestore();
        broad.mockRestore();
      }
    }
    const [smaller, larger] = positionReads;
    if (smaller === undefined || larger === undefined) throw new Error("Missing carrier parent-work observations.");
    console.info("carrier parent position reads", positionReads);
    expect(smaller).toBeGreaterThan(0);
    // Quadrupling history and assertions may grow linear work, but must not multiply both dimensions.
    expect(larger).toBeLessThanOrEqual(smaller * 4 + 128);
  });

  it("activates a wide count receipt once as deeper descendants become relevant", async () => {
    /** Observe real selector work while doubling the public subtree depth and receipt width together. */
    const matchingCalls: number[] = [];
    for (const depth of [32, 64]) {
      const storage = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(storage);
      const lines = Array.from({ length: depth },
        /** One immutable public receipt spans every eventual descendant. */
        (_, index) => ({
          to: loosePosition("deep-" + index, { serialId: "DEEP-" + index }), amount: stockAmount("1", "piece"),
        }));
      const receipt = await inventory.stock.receiveMany({ operationId: "wide-deep-receipt", occurredAtEpochMs: time0, lines });
      expect(receipt.event.stockEffects).toHaveLength(depth);
      for (let index = 0; index < depth; index += 1) {
        await inventory.placement.move({
          operationId: "deep-parent-" + index, occurredAtEpochMs: time0,
          nodeId: "deep-" + index, into: index === 0 ? "root" : "deep-" + (index - 1),
        });
      }
      const selector = { itemId: "item-a", withinPlacementNodeIds: ["root"] };
      const beforeRows = await inventory.read.positions(selector);
      expect(beforeRows).toHaveLength(depth);
      await inventory.counts.start({ operationId: "deep-start", countId: "deep-count", startedAtEpochMs: time1, selector });
      await inventory.counts.observe({
        operationId: "deep-observe", countId: "deep-count", observedAtEpochMs: time1,
        observations: beforeRows.map(
          /** Preserve every exact observed serial and its complete measurement vector. */
          ({ key, measurements }) => ({ position: key, measurements })),
      });
      /** Replay must avoid new posting reads; fresh planning may retain a previously fetched wide receipt. */
      const resourceRead = vi.spyOn(storage, "queryInventoryEventsByResourceKeys");
      const broad = vi.spyOn(storage, "queryInventoryEvents");
      const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Deep subtree count requested the whole world."));
      const matches = vi.spyOn(selectors, "inventoryStockPositionMatchesNormalizedSelector");
      try {
        const command = { operationId: "deep-reconcile", countId: "deep-count", completedAtEpochMs: time2 };
        const completed = await inventory.counts.reconcile(command);
        matchingCalls.push(matches.mock.calls.length);
        expect(completed.count.status).toBe(InventoryCountStatus.Completed);
        expect(completed.event).toBeUndefined();
        expect(await inventory.read.positions(selector)).toEqual(beforeRows);
        const head = storage.readSegmentedStockHead();
        const reads = resourceRead.mock.calls.length;
        expect(await createTestInventory(storage).counts.reconcile(command)).toEqual({ ...completed, replayed: true });
        expect(storage.readSegmentedStockHead()).toEqual(head);
        expect(resourceRead.mock.calls).toHaveLength(reads);
        expect(broad).not.toHaveBeenCalled();
        expect(world).not.toHaveBeenCalled();
      } finally {
        matches.mockRestore();
        resourceRead.mockRestore();
        broad.mockRestore();
        world.mockRestore();
      }
    }
    const smaller = matchingCalls[0];
    const larger = matchingCalls[1];
    if (smaller === undefined || larger === undefined) throw new Error("Missing subtree work observations.");
    expect(smaller).toBeGreaterThan(0);
    expect(larger).toBeLessThanOrEqual(smaller * 2 + 16);
  });

  it("reads a wide transfer funding frontier with bounded returned stock payload", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const sourceCount = 12;
    for (let index = 0; index < sourceCount; index += 1) {
      await inventory.stock.receive({
        operationId: "source-" + index, occurredAtEpochMs: time0,
        to: loosePosition("source-" + index), amount: stockAmount("1", "piece"),
      });
    }
    await inventory.stock.transferMany({
      operationId: "gather", occurredAtEpochMs: time1,
      lines: Array.from({ length: sourceCount }, /** The public batch retains disjoint exact source and destination routes. */ (_, index) => ({
        from: loosePosition("source-" + index), toPlacementNodeId: "branch-" + index, amount: stockAmount("1", "piece"),
      })),
    });
    for (let index = 0; index < sourceCount; index += 1) {
      await inventory.stock.transfer({
        operationId: "merge-" + index, occurredAtEpochMs: time1,
        from: loosePosition("branch-" + index), toPlacementNodeId: "counted", amount: stockAmount("1", "piece"),
      });
    }
    /** Measure real returned payload so duplicate wide facts cannot hide behind a linear row count. */
    let returnedEffects = 0;
    const query = storage.queryInventoryEvents.bind(storage);
    vi.spyOn(storage, "queryInventoryEvents").mockImplementation(async (input) => {
      const page = await query(input);
      for (const event of page.events) returnedEffects += event.stockEffects.length;
      return page;
    });
    const read = storage.queryInventoryEventsByResourceKeys.bind(storage);
    vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation(async (input) => {
      const page = await read(input);
      for (const event of page.events) returnedEffects += event.stockEffects.length;
      return page;
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Wide transfer count requested the whole world."));
    const command = {
      operationId: "count", countId: "wide-count", itemRevisionId: "item-a-v2", occurredAtEpochMs: time2,
      selector: { itemId: "item-a", placementNodeIds: ["counted"] }, observedMeasurements: observed(String(sourceCount - 1)),
    };
    const result = await inventory.counts.replaceAbsolute(command);
    expect(result.event?.stockEffects).toMatchObject([{
      position: { itemRevisionId: "item-a-v2", placementNodeId: "counted" }, measurementsDelta: observed("-1"),
    }]);
    expect((await inventory.read.positions(command.selector))[0]?.measurements).toEqual(command.observedMeasurements);
    expect(await createTestInventory(storage).counts.replaceAbsolute(command)).toEqual({ ...result, replayed: true });
    // Two planning stages may reread their selected frontier; each source must not return the entire batch separately.
    expect(returnedEffects).toBeLessThanOrEqual(20 * sourceCount);
    expect(world).not.toHaveBeenCalled();
  });

  it("keeps ordinary receive, issue, transfer and scrap indexed while a count is open", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Open count movement requested the world."));
    const position = loosePosition("store", { lotId: "physical-lot" });
    await inventory.stock.receive({ operationId: "receive", occurredAtEpochMs: time0, to: position, amount: stockAmount("10", "piece"), lot: { expiresAtEpochMs: time3 } });
    await inventory.counts.start({ operationId: "start", countId: "count", selector: { itemId: "item-a", placementNodeIds: ["store"] }, startedAtEpochMs: time1 });
    /** Retain the actual seeded row for a fixture-specific missing-position diagnostic. */
    const receivedPosition = (await inventory.read.positions({
      /** Stable item identity owning the selected physical stock or claim. */
      itemId: "item-a" }))[0];
    if (receivedPosition === undefined) throw new Error("Missing received physical-lot position for open-count movements.");
    /** Keep the published lot-qualified key throughout the open-count movement fixture. */
    const key = receivedPosition.key;
    await inventory.counts.observe({ operationId: "observe", countId: "count", observedAtEpochMs: time1, observations: [{ position: key, measurements: observed("8") }] });
    await inventory.stock.receive({ operationId: "later-receipt", occurredAtEpochMs: time2, to: position, amount: stockAmount("3", "piece"), lot: { expiresAtEpochMs: time3 } });
    await inventory.stock.issue({ operationId: "later-issue", occurredAtEpochMs: time2, from: position, amount: stockAmount("1", "piece") });
    await inventory.stock.transfer({ operationId: "later-transfer", occurredAtEpochMs: time2, from: position, toPlacementNodeId: "ward", amount: stockAmount("2", "piece") });
    await inventory.stock.scrap({ operationId: "later-scrap", reason: "Damaged", occurredAtEpochMs: time2, from: position, amount: stockAmount("1", "piece") });
    await inventory.stock.issue({ operationId: "late-record", occurredAtEpochMs: time0 + 1, from: position, amount: stockAmount("1", "piece") });
    const result = await inventory.counts.reconcile({ operationId: "reconcile", countId: "count", completedAtEpochMs: time3 });
    expect(result.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-1", "piece"));
    expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["store"] }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("7", "piece"));
    expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["ward"] }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("2", "piece"));
    expect(world).not.toHaveBeenCalled();
  });

  it("rejects sustained head races without switching to whole-world planning", async () => {
    class RacingStorage extends InMemoryInventoryDurableStorage {
      /** Number of genuine competing publications before a count can freeze. */
      races = 0;
      /** Publish another position between the count read and its attempted freeze. */
      override async commitSegmentedCountOperation(input: CommitInventorySegmentedCountOperationInput): Promise<CommitInventoryCountOperationResult | undefined> {
        this.races += 1;
        await createTestInventory(this).stock.receive({ operationId: "competitor-" + this.races, occurredAtEpochMs: time0, to: loosePosition("other"), amount: stockAmount("1", "piece") });
        return super.commitSegmentedCountOperation(input);
      }
    }
    const storage = new RacingStorage();
    const inventory = createTestInventory(storage);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Head races requested the world."));
    await expect(inventory.counts.start({ operationId: "start", countId: "count", selector: { itemId: "item-a", placementNodeIds: ["store"] }, startedAtEpochMs: time1 })).rejects.toThrow("could not freeze a current count revision");
    expect(storage.races).toBe(8);
    expect(await inventory.read.count("count")).toBeUndefined();
    expect(await storage.readOperation("start")).toBeUndefined();
    expect(world).not.toHaveBeenCalled();
  });

  it.each([false, true])("recovers a count start after eight catalogue capture races only when retained (retained=%s)",
    /** Publish real competing stock while the waiting count captures its catalogue. */
    async (retained) => {
      /** Shared durable authority for the waiting caller and all competing public commands. */
      const storage = createInMemoryInventoryDurableStorage();
      /** Native count protocol permits the asynchronous head read used to schedule the public peer. */
      const indexed: InventorySegmentedCountStorageCapability = storage;
      /** Count caller whose initial replay lookup must miss before the peer begins. */
      const inventory = createTestInventory(storage);
      await inventory.stock.receive({
        /** Establish published catalogue definitions before capture contention begins. */
        operationId: "catalogue-race-stock",
        /** Seed physical stock before the count starts. */
        occurredAtEpochMs: time0,
        /** Keep the count's stock separate from every competing receipt. */
        to: loosePosition("store"),
        /** The eventless count start must leave these ten pieces unchanged. */
        amount: stockAmount("10", "piece"),
      });
      /** Same authored start declaration is used by the waiting caller and optional peer. */
      const command = {
        /** Stable identity must recover the peer's receipt after capture fails. */
        operationId: "catalogue-race-count",
        /** One eventless count lifecycle selected by both callers. */
        countId: "catalogue-race-count",
        /** Only the original store stock belongs to this count. */
        selector: {
          /** Keep the count on the seeded scalar item. */
          itemId: "item-a",
          /** Competing stock at other never changes this selected bucket. */
          placementNodeIds: ["store"],
        },
        /** Public occurrence cut shared by both exact start declarations. */
        startedAtEpochMs: time1,
      };
      /** Actual head reader remains the sole source of publication revisions. */
      const readHead = storage.readSegmentedStockHead.bind(storage);
      /** Complete-world access is forbidden throughout the native recovery path. */
      const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Catalogue count recovery requested the complete world."));
      /** Pause only the waiting caller's first post-replay head read. */
      let firstRead = true;
      /** Release the waiting caller during normal progress and failure cleanup. */
      let releaseRead = (): void => undefined;
      /** Notify the test at the genuine replay-to-head boundary. */
      let markReadEntered = (): void => undefined;
      /** Wait for that boundary without depending on scheduler timing. */
      const readEntered = new Promise<void>(
        /** Retain the first-read notifier until the native call arrives. */
        (resolve) => { markReadEntered = resolve; },
      );
      /** Hold the initial head while the optional public peer completes. */
      const readGate = new Promise<void>(
        /** Retain the release callback for the test and its cleanup. */
        (resolve) => { releaseRead = resolve; },
      );
      /** Enable contention only after the optional peer has retained its receipt. */
      let racing = false;
      /** Competing public writes must not recursively schedule another competing write. */
      let publishingCompetitor = false;
      /** Each catalogue attempt has an opening and closing shared-head read. */
      let captureHeadReads = 0;
      /** Exact number of genuinely invalidated catalogue attempts. */
      let invalidatedCaptures = 0;
      /** Schedule one public receipt immediately before each closing catalogue fence. */
      const headRead = vi.spyOn(indexed, "readSegmentedStockHead").mockImplementation(
        /** Return only actual published heads, including the competing receipt just committed. */
        async () => {
          if (firstRead) {
            firstRead = false;
            markReadEntered();
            await readGate;
            return readHead();
          }
          if (racing && !publishingCompetitor) {
            captureHeadReads += 1;
            if (captureHeadReads % 2 === 0 && invalidatedCaptures < 8) {
              invalidatedCaptures += 1;
              publishingCompetitor = true;
              try {
                await createTestInventory(storage).stock.receive({
                  /** Each invalidation is a distinct ordinary public receipt. */
                  operationId: "catalogue-race-peer-" + invalidatedCaptures,
                  /** Keep unrelated stock outside the count's occurrence interval. */
                  occurredAtEpochMs: time2,
                  /** Use a disjoint direct placement with the same published catalogue. */
                  to: loosePosition("other"),
                  /** Every race advances the real journal by exactly one piece. */
                  amount: stockAmount("1", "piece"),
                });
              } finally {
                publishingCompetitor = false;
              }
            }
          }
          return readHead();
        },
      );
      /** Begin before the optional exact peer so its replay check necessarily misses. */
      const first = inventory.counts.start(command);
      try {
        await Promise.race([readEntered, first.then(
          /** Early settlement means the intended replay-to-capture window was not reached. */
          () => { throw new Error("Count settled before its gated catalogue capture."); },
        )]);
        /** The adjacent control leaves the same operation genuinely absent. */
        const peerStart = retained ? await createTestInventory(storage).counts.start(command) : undefined;
        /** Competing receipts may advance this cut, but replay must add no extra count publication. */
        const beforeCapture = readHead();
        racing = true;
        releaseRead();
        if (peerStart === undefined) {
          await expect(first).rejects.toThrow("Inventory catalogue lookup could not capture one published revision after 8 attempts.");
          expect(await storage.readOperation(command.operationId)).toBeUndefined();
          expect(await inventory.read.count(command.countId)).toBeUndefined();
        } else {
          expect(await first).toEqual({ ...peerStart,
            /** Recovery reports the peer's exact retained result rather than a fresh start. */
            replayed: true,
          });
          expect(await inventory.read.count(command.countId)).toEqual(peerStart.count);
        }
        racing = false;
        expect(invalidatedCaptures).toBe(8);
        expect(readHead()).toEqual({ ...beforeCapture,
          /** Only the eight unrelated stock publications advance the shared revision. */
          worldRevision: beforeCapture.worldRevision + 8,
          /** The count start remains eventless throughout recovery. */
          recordSequence: beforeCapture.recordSequence + 8,
        });
        expect(world).not.toHaveBeenCalled();
      } finally {
        racing = false;
        releaseRead();
        await Promise.allSettled([first]);
        headRead.mockRestore();
        world.mockRestore();
      }
    },
  );

  it.each([true, false])("reuses a retained peer start before replanning an absolute count (matchingIntent=%s)", async (matchingIntent) => {
    /** Let the first fresh preparation hold while another public facade freezes its start. */
    let releaseFirstPreparation = (): void => undefined;
    /** Notify the test after the losing caller reaches its side-effect-free hook. */
    let markFirstPreparation = (): void => undefined;
    const firstPreparationEntered = new Promise<void>((resolve) => { markFirstPreparation = resolve; });
    const firstPreparationGate = new Promise<void>((resolve) => { releaseFirstPreparation = resolve; });
    /** Real adapter publications race while preparation itself remains side-effect-free. */
    class CompetingStartStorage extends InMemoryInventoryDurableStorage {
      /** Fresh attempts may prepare; a retained start must skip the hook. */
      preparations = 0;
      /** Lose only the peer's response after its real eventless start becomes durable. */
      lostStartResponse = false;
      /** Pause one fresh attempt without adding optional adapter-owned metadata. */
      async prepareSegmentedCountStart(_input: PrepareInventorySegmentedCountStartInput) {
        const preparation = ++this.preparations;
        if (preparation === 1) {
          markFirstPreparation();
          await firstPreparationGate;
        }
        return undefined;
      }
      /** A lost completed-start response leaves the public peer retryable before observation. */
      override async commitSegmentedCountOperation(input: CommitInventorySegmentedCountOperationInput): Promise<CommitInventoryCountOperationResult | undefined> {
        const committed = await super.commitSegmentedCountOperation(input);
        if (!this.lostStartResponse && input.operationId === "peer-count" && committed !== undefined) {
          this.lostStartResponse = true;
          throw new Error("Lost peer count-start response.");
        }
        return committed;
      }
    }
    const storage = new CompetingStartStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "peer-count-stock", occurredAtEpochMs: time0,
      to: loosePosition("store"), amount: stockAmount("10", "piece") });
    const before = storage.readSegmentedStockHead();
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Count-start race requested the whole world."));
    /** The original and competing caller share the lifecycle identity; only the control changes intent. */
    const command = { operationId: "peer-count", countId: "peer-count",
      selector: { itemId: "item-a", placementNodeIds: ["store"] }, observedMeasurements: observed("10"), occurredAtEpochMs: time1 };
    const peerCommand = matchingIntent ? command : { ...command, observedMeasurements: observed("9") };
    const first = inventory.counts.replaceAbsolute(command);
    try {
      /** Observe preparation entry or early caller settlement before starting the peer. */
      await Promise.race([
        firstPreparationEntered,
        first.then(
          /** A settled caller cannot participate in the intended paused-preparation race. */
          () => { throw new Error("First count completed before reaching preparation."); },
        ),
      ]);
      await expect(createTestInventory(storage).counts.replaceAbsolute(peerCommand)).rejects.toThrow("Lost peer count-start response.");
      const peerHead = storage.readSegmentedStockHead();
      const peerCount = await inventory.read.count(command.countId);
      expect(peerHead.worldRevision).toBe(before.worldRevision + 1);
      expect(peerHead.recordSequence).toBe(before.recordSequence);
      expect(peerCount?.status).toBe(InventoryCountStatus.Started);
      expect(peerCount?.observations).toEqual([]);
      expect((await storage.readOperation(command.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
      releaseFirstPreparation();
      if (matchingIntent) {
        const completed = await first;
        expect(completed.count.status).toBe(InventoryCountStatus.Completed);
        expect(completed.count.metadata).toEqual(peerCount?.metadata);
        expect(completed.event).toBeUndefined();
        expect(storage.readSegmentedStockHead().recordSequence).toBe(before.recordSequence);
        const completedHead = storage.readSegmentedStockHead();
        expect(await createTestInventory(storage).counts.replaceAbsolute(command)).toEqual({ ...completed, replayed: true });
        expect(storage.readSegmentedStockHead()).toEqual(completedHead);
      } else {
        await expect(first).rejects.toThrow("changed intent");
        expect(storage.readSegmentedStockHead()).toEqual(peerHead);
        expect(await inventory.read.count(command.countId)).toEqual(peerCount);
        const completedPeer = await createTestInventory(storage).counts.replaceAbsolute(peerCommand);
        expect(completedPeer.count.status).toBe(InventoryCountStatus.Completed);
        expect(completedPeer.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-1", "piece"));
      }
      expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["store"] }))[0]?.measurements.primary.quantity)
        .toEqual(parseQuantity(matchingIntent ? "10" : "9", "piece"));
      expect(world).not.toHaveBeenCalled();
      expect(storage.preparations).toBe(2);
    } finally {
      releaseFirstPreparation();
      await Promise.allSettled([first]);
      world.mockRestore();
    }
  });

  it.each([false, true].flatMap(
    /** Exercise both accepted start routes with unpriced replay, frozen pricing and changed-intent controls. */
    (canonical) => [
      {
        /** Canonical start fallback uses the same public count planner. */
        canonical,
        /** No derived metadata means the count reducer can recognize the retained start directly. */
        preparedMetadata: false,
        /** Both callers declare the same physical observation. */
        matchingIntent: true,
      },
      {
        /** Keep the priced control on each supported start route. */
        canonical,
        /** Prepared pricing must remain frozen while the outer coordinator resolves the retained start. */
        preparedMetadata: true,
        /** The retry repeats the peer's original public declaration. */
        matchingIntent: true,
      },
      {
        /** Retain changed-intent rejection on each supported start route. */
        canonical,
        /** Keep pricing absent so only the authored observation distinguishes the callers. */
        preparedMetadata: false,
        /** The peer observes eleven pieces while the waiting caller declares twelve. */
        matchingIntent: false,
      },
    ],
  ).flatMap(
    /** Keep the published-start controls and add a real unpublished Applying-plan cut. */
    (scenario) => [false, true].map(
      /** Exercise each public declaration at both durable start cuts. */
      (retainedApplying) => ({
        ...scenario,
        /** Stop after staging the count instead of exposing it in the published count book. */
        retainedApplying,
      }),
    ),
  ))(
    "skips pricing after a peer retains between replay and head reads (canonical=$canonical, preparedMetadata=$preparedMetadata, matchingIntent=$matchingIntent, retainedApplying=$retainedApplying)",
    /** Retain a genuine public start while a second caller waits before its real snapshot read. */
    async ({ canonical, preparedMetadata, matchingIntent, retainedApplying }) => {
      /** A successful fresh preparation may return no metadata or freeze the exact discrepancy price. */
      class RetainedHeadCountStorage extends InMemoryInventoryDurableStorage {
        /** Count pure pricing calls without changing durable stock or lifecycle records. */
        preparations = 0;
        /** Count successful fresh native publications of the peer's exact start operation. */
        acceptedNativeStarts = 0;
        /** Count successful fresh canonical admissions of the peer's exact start operation. */
        acceptedCanonicalStarts = 0;

        /** Observe accepted native publication without counting declines, interruptions or replays. */
        override async commitSegmentedCountOperation(input: CommitInventorySegmentedCountOperationInput): Promise<CommitInventoryCountOperationResult | undefined> {
          const result = await super.commitSegmentedCountOperation(input);
          if (input.operationId === "lookup-race-count" && result !== undefined && !result.replayed) {
            this.acceptedNativeStarts += 1;
          }
          return result;
        }

        /** Observe canonical Begin only when it actually creates the retained peer operation. */
        override async begin(input: BeginInventoryDurableOperationInput): Promise<BeginInventoryDurableOperationResult> {
          const result = await super.begin(input);
          if (input.operationId === "lookup-race-count" && result.created) this.acceptedCanonicalStarts += 1;
          return result;
        }

        /** Derive optional price facts solely from the original core-owned preflight. */
        prepareSegmentedCountStart(input: PrepareInventorySegmentedCountStartInput) {
          this.preparations += 1;
          if (!preparedMetadata) return undefined;
          /** The priced control must retain its actual two-piece positive discrepancy. */
          const effect = input.preflightEvent?.stockEffects[0];
          if (effect === undefined) throw new Error("Expected the priced peer's surplus preflight.");
          return {
            /** Retained price evidence must not be recomputed by the waiting caller. */
            frozenCost: {
              /** Exact primary quantity accepted by the first fresh preparation. */
              quantity: {
              /** Preserve magnitude, decimal scale and unit together in retained metadata. */
              ...effect.measurementsDelta.primary.quantity,
            },
              /** Adapter-authored total frozen with that discrepancy. */
              total: 12,
              /** Currency used by the fixture's retained price. */
              currency: "THB",
            },
          };
        }
      }
      /** Interrupt only the peer's initial start; recovery must finish its actual retained plan. */
      let interruptedStart = false;
      /** Both facades share the real reference adapter and its publication coordinator. */
      const storage = new RetainedHeadCountStorage({
        /** Leave the public peer's plan Applying after count staging and before publication. */
        failpoint: (point) => {
          if (retainedApplying && !interruptedStart && point.operationId === "lookup-race-count" &&
              point.stage === InventoryStorageWriteStage.Counts && point.timing === "after") {
            interruptedStart = true;
            throw new Error("Peer stopped with an Applying count start.");
          }
        },
      });
      /** The protocol permits an asynchronous head read even though the reference implementation is synchronous. */
      const indexed: InventorySegmentedCountStorageCapability = storage;
      /** The first caller will pause only after its operation replay lookup has missed. */
      const inventory = createTestInventory(storage);
      await inventory.placement.move({
        /** Establish a real subtree so an ancestry-free reader may legitimately decline it. */
        operationId: "lookup-race-place",
        /** Publish the parent before the physical count time. */
        occurredAtEpochMs: time0,
        /** The received stock remains directly anchored at store. */
        nodeId: "store",
        /** Both native and canonical starts select this same enclosing root. */
        into: "count-root",
      });
      await inventory.stock.receive({
        /** Seed one real receipt without editing retained operation state. */
        operationId: "lookup-race-stock",
        /** The receipt belongs to the count's physical history. */
        occurredAtEpochMs: time0,
        /** Keep all ten pieces at the one selected placement. */
        to: loosePosition("store"),
        /** Twelve observed pieces will later require an exact two-piece surplus. */
        amount: stockAmount("10", "piece"),
      });
      /** Original public declaration shared by the matching peer. */
      const command = {
        /** Stable start identity held across the replay-to-head race. */
        operationId: "lookup-race-count",
        /** One count lifecycle must be completed by either matching caller. */
        countId: "lookup-race-count",
        /** Select the real subtree; canonical fallback is legitimate only when ancestry is unavailable. */
        selector: {
          /** Retain the received scalar item. */
          itemId: "item-a",
          /** Store is the sole stocked descendant of this public placement root. */
          withinPlacementNodeIds: ["count-root"],
        },
        /** The waiting caller declares twelve pieces at the observation cut. */
        observedMeasurements: observed("12"),
        /** All lifecycle stages retain this physical observation time. */
        occurredAtEpochMs: time1,
      };
      /** The negative control changes only the peer's original observed quantity. */
      const peerCommand = matchingIntent ? command : {
        ...command,
        /** A different observation must not be accepted as an exact retry. */
        observedMeasurements: observed("11"),
      };
      /** Preserve the actual publication cut before either count caller starts. */
      const readHead = storage.readSegmentedStockHead.bind(storage);
      /** Canonical planning must still read the real published world after the peer commits. */
      const readWorld = storage.readWorld.bind(storage);
      /** Exact initial stock is compared before and after the rejected changed-intent caller. */
      const beforePositions = await inventory.read.positions(command.selector);
      expect(beforePositions).toHaveLength(1);
      /** Use the complete received identity for later exact effect and live-stock assertions. */
      const position = beforePositions[0];
      if (position === undefined) throw new Error("Missing received store position for the count-start race.");
      expect(position.key).toEqual({
        /** The authored receipt belongs to this item. */
        itemId: "item-a",
        /** The fixture's active scalar definition is pinned by the received row. */
        itemRevisionId: "item-a-v2",
        /** No cart, transit or other placement may substitute for store. */
        placementNodeId: "store",
      });
      /** Eventless start publication must advance only the shared revision. */
      const before = readHead();
      /** A segment can serve direct selectors while lacking the ancestry needed by this subtree query. */
      const positionReader = storage.readPositionSegment();
      /** Preserve its original direct-position implementation for every supported selector. */
      const queryPositions = positionReader.queryPositions.bind(positionReader);
      /** Expose an adapter-owned ancestry-free view without mutating the frozen reference reader. */
      const declinedReader = canonical ? vi.spyOn(storage, "readPositionSegment").mockReturnValue({
        ...positionReader,
        /** An unavailable placement index may decline subtree selectors while direct queries still delegate. */
        queryPositions: (selector) => selector.withinPlacementNodeIds === undefined ? queryPositions(selector) : undefined,
      }) : undefined;
      /** Release the waiting caller even when an earlier assertion fails. */
      let releaseRead = (): void => undefined;
      /** Signal that the first caller has passed replay lookup and reached its snapshot read. */
      let markReadEntered = (): void => undefined;
      /** Wait for actual snapshot-read entry instead of relying on scheduler timing. */
      const readEntered = new Promise<void>(
        /** Retain the entry notifier until the adapter call arrives. */
        (resolve) => { markReadEntered = resolve; },
      );
      /** The peer publishes while this first snapshot read is still pending. */
      const readGate = new Promise<void>(
        /** Retain the release callback for normal progress and failure cleanup. */
        (resolve) => { releaseRead = resolve; },
      );
      /** Pause before taking the snapshot; the returned data is the real post-peer state. */
      async function waitForPeer(): Promise<void> {
        markReadEntered();
        await readGate;
      }
      /** Native planning must avoid complete-world reads; canonical fallback pauses its first real world read. */
      const world = vi.spyOn(storage, "readWorld");
      if (canonical) world.mockImplementationOnce(
        /** Capture the peer's actual published count in the canonical planner's accepted world. */
        async () => { await waitForPeer(); return readWorld(); },
      );
      else world.mockRejectedValue(new Error("Native count-start replay requested the complete world."));
      /** Pause only the first native snapshot after its replay miss. */
      const headRead = canonical ? undefined : vi.spyOn(indexed, "readSegmentedStockHead").mockImplementationOnce(
        /** Read the true shared head after the peer publishes its eventless start. */
        async () => { await waitForPeer(); return readHead(); },
      );
      /** A second public facade publishes a valid start before observation is interrupted. */
      const peer = createTestInventory(storage);
      /** Stop at the next public lifecycle call without constructing or changing retained records. */
      const peerObserve = vi.spyOn(peer.counts, "observe").mockRejectedValueOnce(new Error("Peer stopped after publishing count start."));
      /** Begin the original caller before the peer can publish. */
      const first = inventory.counts.replaceAbsolute(command);
      try {
        await Promise.race([
          readEntered,
          first.then(
            /** An early settlement means the intended replay-to-head race never happened. */
            () => { throw new Error("Count settled before reaching its gated snapshot read."); },
          ),
        ]);
        await expect(peer.counts.replaceAbsolute(peerCommand)).rejects.toThrow(retainedApplying
          ? "Peer stopped with an Applying count start." : "Peer stopped after publishing count start.");
        /** The published count remains absent while the peer's complete plan is only Applying. */
        const publishedPeerCount = await inventory.read.count(command.countId);
        /** Read the genuine operation retained by the public peer, without constructing its plan. */
        const peerOperation = await storage.readOperation(command.operationId);
        /** Each route must retain the plan shape owned by its actual accepted publisher. */
        const retainedPlan = canonical ? peerOperation?.plan : peerOperation?.segmentedPlan;
        const otherPlan = canonical ? peerOperation?.segmentedPlan : peerOperation?.plan;
        if (retainedApplying) {
          expect(retainedPlan).toBeDefined();
          expect(otherPlan).toBeUndefined();
        }
        const peerCount = retainedApplying ? retainedPlan?.countDelta?.count : publishedPeerCount;
        if (peerCount === undefined) throw new Error("Missing the peer's retained count start.");
        if (retainedApplying) expect(publishedPeerCount).toBeUndefined();
        /** Capture the complete eventless publication cut for the changed-intent rejection control. */
        const peerHead = readHead();
        expect(peerHead).toEqual({ ...before,
          /** Only a published start advances the shared revision; staging stays invisible. */
          worldRevision: before.worldRevision + (retainedApplying ? 0 : 1),
        });
        expect(peerCount.status).toBe(InventoryCountStatus.Started);
        expect(peerCount.observations).toEqual([]);
        expect(peerOperation?.state).toBe(retainedApplying
          ? InventoryDurableOperationState.Applying : InventoryDurableOperationState.Completed);
        if (!retainedApplying) {
          expect(storage.acceptedNativeStarts).toBe(canonical ? 0 : 1);
          expect(storage.acceptedCanonicalStarts).toBe(canonical ? 1 : 0);
        }
        expect(await inventory.read.positions(command.selector)).toEqual(beforePositions);
        expect(storage.preparations).toBe(1);
        if (preparedMetadata) expect(peerCount.metadata?.frozenCost).toEqual({
          /** The peer freezes the actual two-piece surplus before the waiting caller continues. */
          quantity: parseQuantity("2", "piece"),
          /** The application price is retained with that exact discrepancy. */
          total: 12,
          /** The frozen amount retains its authored currency. */
          currency: "THB",
        });
        releaseRead();
        if (!matchingIntent) {
          await expect(first).rejects.toThrow("changed intent");
          expect(readHead()).toEqual(peerHead);
          expect(await inventory.read.count(command.countId)).toEqual(publishedPeerCount);
          expect(await storage.readOperation(command.operationId)).toEqual(peerOperation);
          expect(await inventory.read.positions(command.selector)).toEqual(beforePositions);
        }
        /** The matching caller or an exact peer retry must finish the retained lifecycle. */
        const completed = matchingIntent ? await first : await createTestInventory(storage).counts.replaceAbsolute(peerCommand);
        expect(completed.count.status).toBe(InventoryCountStatus.Completed);
        expect(completed.count.metadata).toEqual(peerCount.metadata);
        expect(completed.event?.stockEffects.map(
          /** Compare the complete selected identity and exact signed vector, independent of pricing calls. */
          ({ position: effectPosition, measurementsDelta }) => [effectPosition, measurementsDelta],
        )).toEqual([[position.key, observed(matchingIntent ? "2" : "1")]]);
        expect(await inventory.read.positions(command.selector)).toEqual([{
          ...position,
          /** Only the authored observation changes the live stock vector. */
          measurements: observed(matchingIntent ? "12" : "11"),
        }]);
        /** Exact replay after completion must leave both physical publication counters unchanged. */
        const completedHead = readHead();
        expect(completedHead).toEqual({ ...before,
          /** Start, observation and reconciliation publish exactly once each. */
          worldRevision: before.worldRevision + 3,
          /** Only the final positive discrepancy appends a physical event. */
          recordSequence: before.recordSequence + 1,
        });
        expect(await createTestInventory(storage).counts.replaceAbsolute(peerCommand)).toEqual({ ...completed,
          /** Every lifecycle stage is already retained by this final exact retry. */
          replayed: true,
        });
        expect(readHead()).toEqual(completedHead);
        expect(storage.preparations).toBe(1);
        if (canonical) expect(world).toHaveBeenCalled();
        else expect(world).not.toHaveBeenCalled();
      } finally {
        releaseRead();
        await Promise.allSettled([first]);
        peerObserve.mockRestore();
        headRead?.mockRestore();
        world.mockRestore();
        declinedReader?.mockRestore();
      }
    },
  );

  it("keeps pure fresh count preparation safe when its replay read overlaps a retained peer", async () => {
    /** Observe pure preparation and distinct external quotes without adding durable writes. */
    class OverlappingCountStorage extends InMemoryInventoryDurableStorage {
      /** Actual preflights supplied to the adapter policy, retained only for test observation. */
      readonly preparations: PrepareInventorySegmentedCountStartInput[] = [];

      /** Current external policy quote visible to a pure preparation. */
      pricingQuote = "unchanged-preflight";

      /** Return the current side-effect-free quote for this captured physical discrepancy. */
      prepareSegmentedCountStart(input: PrepareInventorySegmentedCountStartInput) {
        this.preparations.push(input);
        return {
          /** Stable policy output reused by the winning retained start. */
          pricingQuote: this.pricingQuote,
        };
      }
    }
    /** Both public callers share the same ordinary native adapter. */
    const storage = new OverlappingCountStorage();
    /** The first caller begins while no start operation has been retained. */
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      /** Establish one real receipt before either count caller starts. */
      operationId: "overlap-count-stock",
      /** The physical receipt precedes the observation. */
      occurredAtEpochMs: time0,
      /** One exact direct bucket keeps the preflight independent of topology. */
      to: loosePosition("store"),
      /** Both preparations derive the same two-piece discrepancy. */
      amount: stockAmount("10", "piece"),
    });
    /** Both callers author the same immutable count declaration. */
    const command = {
      /** This identity is retained by the peer while the first read is still pending. */
      operationId: "overlap-count",
      /** One physical count spans start, observation and reconciliation. */
      countId: "overlap-count",
      /** Select the same exact item and direct bucket for both callers. */
      selector: {
        /** Match the genuine receipt's item. */
        itemId: "item-a",
        /** Count only the receipt's physical placement. */
        placementNodeIds: ["store"],
      },
      /** Observe the exact remaining quantity independently of either preparation. */
      observedMeasurements: observed("8"),
      /** The shared physical observation follows the receipt. */
      occurredAtEpochMs: time1,
    };
    /** Delegate every operation read to the original durable adapter. */
    const readOperation = storage.readOperation.bind(storage);
    /** Observe the actual physical-time check used by start-stage preflight. */
    const readBound = storage.readInventoryOccurrenceBound.bind(storage);
    /** The next operation read after real history selection is the preparation admission read. */
    let preflightReached = false;
    /** Pause only the first caller; the peer must retain through the same public protocol. */
    let readPaused = false;
    /** Release the captured read result during normal progress and failure cleanup. */
    let releaseRead = (): void => undefined;
    /** Notify the test after the adapter has captured a genuine absent operation. */
    let signalRead = (): void => undefined;
    /** Wait for the intended admission boundary without scheduling guesses. */
    const readEntered = new Promise<void>(
      /** Retain the notification callback until the real operation read arrives. */
      (resolve) => { signalRead = resolve; },
    );
    /** Hold the already linearized read result while the peer completes its start. */
    const readGate = new Promise<void>(
      /** Retain a release callback that also prevents a stranded caller on failure. */
      (resolve) => { releaseRead = resolve; },
    );
    /** Arm the next operation read only after preflight checks the real prefix. */
    const bounds = vi.spyOn(storage, "readInventoryOccurrenceBound").mockImplementation((sequence) => {
      preflightReached = true;
      return readBound(sequence);
    });
    /** A conforming asynchronous read may return its captured value after a concurrent publication. */
    const operations = vi.spyOn(storage, "readOperation").mockImplementation(
      /** Preserve the actual read's linearization point and immutable result. */
      async (operationId) => {
        const retained = await readOperation(operationId);
        if (operationId === command.operationId && preflightReached && !readPaused && retained === undefined) {
          readPaused = true;
          signalRead();
          await readGate;
        }
        return retained;
      },
    );
    /** The peer independently executes the same public declaration. */
    const peer = createTestInventory(storage);
    /** Interrupt after the peer's real start, without constructing or editing any retained record. */
    const peerObserve = vi.spyOn(peer.counts, "observe").mockRejectedValueOnce(new Error("Peer stopped after retaining start."));
    /** Native preparation and replay must retain the original indexed route. */
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Fresh count overlap requested the complete world."));
    /** Start the losing caller before allowing the peer to publish. */
    const first = inventory.counts.replaceAbsolute(command);
    try {
      await Promise.race([
        readEntered,
        first.then(
          /** An early completion would mean this test missed its intended read boundary. */
          () => { throw new Error("Count completed before its gated preparation read."); },
        ),
      ]);
      expect(storage.preparations).toHaveLength(0);
      await expect(peer.counts.replaceAbsolute(command)).rejects.toThrow("Peer stopped after retaining start.");
      /** Freeze the actual winner before releasing the already captured absent read. */
      const retainedStart = await readOperation(command.operationId);
      expect(retainedStart?.state).toBe(InventoryDurableOperationState.Completed);
      /** The winner has published only its Started count and original policy quote. */
      const retainedCount = await inventory.read.count(command.countId);
      expect(retainedCount?.status).toBe(InventoryCountStatus.Started);
      expect(retainedCount?.metadata?.pricingQuote).toBe("unchanged-preflight");
      expect(storage.preparations).toHaveLength(1);
      // A real policy change distinguishes the losing preparation from the retained winner.
      storage.pricingQuote = "unused-loser-preflight";
      releaseRead();
      /** The fresh loser may finish pure preparation, but must reuse the winner's retained start. */
      const result = await first;
      /** Rechecking the completed peer may skip the loser's otherwise valid pure preparation. */
      const preparationCount = storage.preparations.length;
      expect(preparationCount).toBeGreaterThanOrEqual(1);
      expect(preparationCount).toBeLessThanOrEqual(2);
      expect(result.count.metadata?.pricingQuote).toBe("unchanged-preflight");
      expect(result.count.metadata).toEqual(retainedCount?.metadata);
      expect(result.count.status).toBe(InventoryCountStatus.Completed);
      expect(result.event?.stockEffects.map(
        /** Compare the entire retained physical discrepancy independently of the returned receipt. */
        ({ position, measurementsDelta }) => ({ position, measurementsDelta }),
      )).toEqual([{
        /** The public receipt and observation identify this exact immutable bucket. */
        position: {
          /** Retain the fixture's physical item and direct placement. */
          ...loosePosition("store"),
          /** The receipt selected this exact immutable revision. */
          itemRevisionId: "item-a-v2",
        },
        /** Exactly two pieces reconcile the observed eight against received ten. */
        measurementsDelta: observed("-2"),
      }]);
      expect((await inventory.read.positions(command.selector))[0]?.measurements).toEqual(observed("8"));
      expect(storage.readSegmentedStockHead()).toMatchObject({
        /** Receipt, start, observation and reconciliation each publish once. */
        worldRevision: 4,
        /** Only the receipt and physical discrepancy append journal events. */
        recordSequence: 2,
      });
      expect(await readOperation(command.operationId)).toEqual(retainedStart);
      /** Completed replay must add neither another preparation nor a publication. */
      const acceptedHead = storage.readSegmentedStockHead();
      expect(await createTestInventory(storage).counts.replaceAbsolute(command)).toEqual({
        /** Reuse every retained result field from the completed lifecycle. */
        ...result,
        /** Attribute only the final call as a completed replay. */
        replayed: true,
      });
      expect(storage.preparations).toHaveLength(preparationCount);
      expect(storage.readSegmentedStockHead()).toEqual(acceptedHead);
      expect(world).not.toHaveBeenCalled();
    } finally {
      releaseRead();
      await first.catch(
        /** Drain an interrupted losing caller before restoring the adapter observations. */
        () => undefined,
      );
      world.mockRestore();
      peerObserve.mockRestore();
      operations.mockRestore();
      bounds.mockRestore();
    }
  });

  it("converges concurrent absolute retries on one retained discrepancy", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "receive", occurredAtEpochMs: time0, to: loosePosition("store"), amount: stockAmount("10", "piece") });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Concurrent count requested the world."));
    const command = { operationId: "count", countId: "count", selector: { itemId: "item-a", placementNodeIds: ["store"] }, observedMeasurements: observed("8"), occurredAtEpochMs: time1 };
    const [first, retry] = await Promise.all([inventory.counts.replaceAbsolute(command), inventory.counts.replaceAbsolute(command)]);
    expect(retry.receipt).toEqual(first.receipt);
    expect(first.event?.eventId).toBe("inventory:event:count%3Areconcile");
    expect(retry.event).toEqual(first.event);
    expect(first.event?.stockEffects.map(
      /** Compare every physical effect without deriving expectations from a replayed result. */
      ({ position, measurementsDelta }) => ({ position, measurementsDelta })
    )).toEqual([{ position: { ...loosePosition("store"), itemRevisionId: "item-a-v2" }, measurementsDelta: observed("-2") }]);
    expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["store"] })).map(
      /** Live indexed quantities must agree with the one retained discrepancy. */
      (row) => row.measurements.primary.quantity
    )).toEqual([parseQuantity("8", "piece")]);
    expect(storage.readSegmentedStockHead()).toMatchObject({ worldRevision: 4, recordSequence: 2 });
    expect(world).not.toHaveBeenCalled();
  });

  it("replays a planner-produced count commit before checking a newer head", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    /** Retain the real facade-produced adapter input for an exact adapter retry. */
    let planned: CommitInventorySegmentedCountOperationInput | undefined;
    const commit = storage.commitSegmentedCountOperation.bind(storage);
    const capture = vi.spyOn(storage, "commitSegmentedCountOperation").mockImplementation(async (input) => {
      planned = input;
      return commit(input);
    });
    const first = await inventory.counts.start({ operationId: "start", countId: "count", selector: { itemId: "item-a" }, startedAtEpochMs: time1 });
    capture.mockRestore();
    if (planned === undefined) throw new Error("The count facade did not produce its publication input.");
    await inventory.stock.receive({ operationId: "later", occurredAtEpochMs: time2, to: loosePosition("store"), amount: stockAmount("1", "piece") });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Count adapter replay requested the world."));
    const result = await storage.commitSegmentedCountOperation(planned);
    expect(result?.replayed).toBe(true);
    expect(result?.receipt).toEqual(first.receipt);
    expect(storage.readSegmentedCountState({ countId: "count", operationId: "start" }).count).toEqual(first.count);
    expect(storage.readSegmentedStockHead().worldRevision).toBe(2);
    expect(world).not.toHaveBeenCalled();
  });

  it.each([1_000, 4_000])("pages %i publicly received count events with bounded numeric posting admissions",
    /** Exercise actual paginated item counts at two retained-history sizes. */
    async (eventCount) => {
    /** Public durable storage owns the ordinary receipt history and its real journal index. */
    const storage = createInMemoryInventoryDurableStorage();
    /** All history is produced by the same supported stock facade used by applications. */
    const inventory = createTestInventory(storage);
    for (let index = 0; index < eventCount; index += 1) {
      await inventory.stock.receive({
        /** Each ordinary receipt contributes one distinct durable event. */
        operationId: "paged-count-receipt-" + index,
        /** The first receipt is physically later than the count. Checking only the newest row would miss it. */
        occurredAtEpochMs: index === 0 ? time2 : time0,
        /** Repeated receipts accumulate in the same physical bucket. */
        to: loosePosition("paged-count-store"),
        /** One piece per event gives an exact independently known final quantity. */
        amount: stockAmount("1", "piece"),
      });
    }
    /** An item-wide start deliberately exercises the public seed query rather than exact resource replay. */
    const selector = {
      /** The public count selects every physical row of this one retained item. */
      itemId: "item-a",
    };
    await inventory.counts.start({
      /** Retain the public eventless start before measuring reconciliation. */
      operationId: "paged-count-start",
      /** Stable lifecycle identity shared by the observation and reconciliation. */
      countId: "paged-count",
      /** Count the ordinary item history selected above. */
      selector,
      /** Observe after all receipts have physically occurred. */
      startedAtEpochMs: time1,
    });
    await inventory.counts.observe({
      /** Publish one immutable physical observation. */
      operationId: "paged-count-observe",
      /** Associate the observation with the genuine public count start. */
      countId: "paged-count",
      /** The observation includes every receipt except the first. */
      observedAtEpochMs: time1,
      /** Match the independently known accumulated stock exactly. */
      observations: [{
        /** Publicly authored receipt bucket, including its retained revision. */
        position: {
          /** The item selected by the public count. */
          itemId: "item-a",
          /** Exact immutable schema used by every receipt. */
          itemRevisionId: "item-a-v2",
          /** Physical bucket receiving every piece. */
          placementNodeId: "paged-count-store",
        },
        /** Full exact quantity expected from the public receipt count. */
        measurements: observed(String(eventCount - 1)),
      }],
    });
    /** Eventless count state changes must not change the selected journal cut. */
    const before = storage.readSegmentedStockHead();
    /** Observe only returned immutable page identities; never substitute event or adapter data. */
    const returnedSequences: number[] = [];
    /** Every seed page must retain the same accepted journal head. */
    const cuts: number[] = [];
    /** Delegate every query to the unmodified reference storage implementation. */
    const query = storage.queryInventoryEvents.bind(storage);
    /** Capture real public seed pages without changing their filters or results. */
    const pages = vi.spyOn(storage, "queryInventoryEvents").mockImplementation(async (input) => {
      /** This exact page was returned by the real journal query. */
      const page = await query(input);
      cuts.push(page.throughRecordSequence);
      for (const event of page.events) returnedSequences.push(event.recordSequence);
      return page;
    });
    /** Whole-world fallback must not conceal the direct indexed history path. */
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Paged count requested the complete world."));
    /** Numeric Set additions measure posting-union materialization, not every private array read. */
    let postingAdmissions = 0;
    /** Preserve the intrinsic behavior while observing numeric sequence membership work. */
    const add = Set.prototype.add;
    /** This observer changes no input, stored row, posting array or returned result. */
    const admissions = vi.spyOn(Set.prototype, "add").mockImplementation(
      /** Count real sequence admissions while retaining ordinary Set semantics for every value. */
      function <Value>(this: Set<Value>, value: Value): Set<Value> {
        if (typeof value === "number") postingAdmissions += 1;
        return add.call(this, value);
      },
    );
    try {
      /** Reconciliation reads all item history but should publish no physical discrepancy. */
      const command = {
        /** Freeze one reconciliation identity for the subsequent cold retry. */
        operationId: "paged-count-reconcile",
        /** Complete the genuinely observed lifecycle. */
        countId: "paged-count",
        /** Complete after the physical observation cut. */
        completedAtEpochMs: time2,
      };
      /** Run the actual public count planner while the posting observer is installed. */
      const result = await inventory.counts.reconcile(command);
      admissions.mockRestore();
      expect(result.count.status).toBe(InventoryCountStatus.Completed);
      expect(result.event).toBeUndefined();
      expect(returnedSequences).toEqual(Array.from({
        /** Every published receipt must occur exactly once in the paged seed. */
        length: eventCount,
      }, /** Durable sequences start at one and retain public publication order. */ (_, index) => index + 1));
      expect(cuts).toEqual(Array.from({
        /** The unchanged public page limit determines the exact number of captures. */
        length: Math.ceil(eventCount / 1_000),
      }, /** Every page must retain the same real journal head. */ () => before.recordSequence));
      for (const [input] of pages.mock.calls) {
        expect(input.itemIds).toEqual(["item-a"]);
        expect(input.limit).toBe(1_000);
      }
      expect((await inventory.read.positions(selector))[0]?.measurements).toEqual(observed(String(eventCount)));
      /** A retained retry must neither re-read the history nor publish another revision. */
      const accepted = storage.readSegmentedStockHead();
      /** Page count before cold-facade replay. */
      const pageCount = pages.mock.calls.length;
      expect(await createTestInventory(storage).counts.reconcile(command)).toEqual({
        /** A retry returns the frozen original result. */
        ...result,
        /** Only replay attribution changes. */
        replayed: true,
      });
      expect(storage.readSegmentedStockHead()).toEqual(accepted);
      expect(pages.mock.calls).toHaveLength(pageCount);
      expect(world).not.toHaveBeenCalled();
      console.info("count history posting admissions", JSON.stringify({
        /** Real ordinary receipt population in this fixture. */
        eventCount,
        /** Observed numeric sequence admissions during the public reconciliation. */
        postingAdmissions,
        /** Actual public seed pages, excluding publication-free retry. */
        pageCount,
      }));
      // Bound repeated numeric union materialization; binary seeks and private array traversal remain source-reviewed.
      expect(postingAdmissions).toBeLessThanOrEqual(eventCount * 3);
    } finally {
      admissions.mockRestore();
      pages.mockRestore();
      world.mockRestore();
    }
  }, 30_000);

});
