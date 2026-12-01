import { describe, expect, it, vi } from "vitest";
import * as selectors from "../src/selectors.js";
import { InventoryCountStatus, parseQuantity, stockAmount } from "../src/index.js";
import { createInMemoryInventoryDurableStorage, InMemoryInventoryDurableStorage, InventoryStorageWriteStage, repairInventoryDurableOperations, type PrepareInventorySegmentedCountStartInput, type CommitInventorySegmentedCountOperationInput, type CommitInventoryCountOperationResult } from "../src/storage-api.js";
import { createTestInventory, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

/** One exact physical observation in the retained scalar measurement schema. */
function observed(quantity: string) {
  return { primary: { axisId: "pieces", quantity: parseQuantity(quantity, "piece") }, independent: [] };
}

describe("indexed physical count lifecycle", () => {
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
    const position = (await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["store"] }))[0]!.key;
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
    const reopened = createTestInventory(storage);
    expect((await reopened.counts.replaceAbsolute(command)).replayed).toBe(true);
    expect((await reopened.read.count("count"))?.status).toBe(InventoryCountStatus.Completed);
    expect((await reopened.read.positions({ itemId: "item-a" }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("8", "piece"));
    expect(world).not.toHaveBeenCalled();
  });

  it("preserves both later movements and physically earlier facts recorded after observation", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "receive", occurredAtEpochMs: time0, to: loosePosition("store"), amount: stockAmount("10", "piece") });
    await inventory.counts.start({ operationId: "start", countId: "count", selector: { itemId: "item-a", placementNodeIds: ["store"] }, startedAtEpochMs: time1 });
    const position = (await inventory.read.positions({ itemId: "item-a" }))[0]!.key;
    await inventory.counts.observe({ operationId: "observe", countId: "count", observedAtEpochMs: time1, observations: [{ position, measurements: observed("8") }] });
    await inventory.stock.issue({ operationId: "later", occurredAtEpochMs: time2, from: loosePosition("store"), amount: stockAmount("3", "piece") });
    await inventory.stock.issue({ operationId: "late-record", occurredAtEpochMs: time1, from: loosePosition("store"), amount: stockAmount("1", "piece") });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Reconciliation requested the complete world."));
    const result = await inventory.counts.reconcile({ operationId: "reconcile", countId: "count", completedAtEpochMs: time3 });
    expect(result.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-1", "piece"));
    expect((await inventory.read.positions({ itemId: "item-a" }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("5", "piece"));
    expect(world).not.toHaveBeenCalled();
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

  it.each([
    [InventoryStorageWriteStage.Counts, "after", false],
    [InventoryStorageWriteStage.PublishWorld, "before", false],
    [InventoryStorageWriteStage.PublishWorld, "after", true],
    [InventoryStorageWriteStage.CompactOperation, "before", true],
  ] as const)("repairs interruption at %s/%s without exposing partial count truth", async (stage, timing, published) => {
    let armed = false;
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
    const position = (await inventory.read.positions({ itemId: "item-a" }))[0]!.key;
    await inventory.counts.observe({ operationId: "observe", countId: "count", observedAtEpochMs: time1, observations: [{ position, measurements: observed("8") }] });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Repair requested the complete world."));
    armed = true;
    const command = { operationId: "reconcile", countId: "count", completedAtEpochMs: time2 };
    await expect(inventory.counts.reconcile(command)).rejects.toThrow("Interrupted count.");
    expect((await inventory.read.count("count"))?.status).toBe(published ? InventoryCountStatus.Completed : InventoryCountStatus.Observed);
    expect((await inventory.read.positions({ itemId: "item-a" }))[0]?.measurements.primary.quantity).toEqual(parseQuantity(published ? "8" : "10", "piece"));
    await repairInventoryDurableOperations({ storage });
    const reopened = createTestInventory(storage);
    const repaired = await reopened.counts.reconcile(command);
    expect(repaired.replayed).toBe(true);
    expect(repaired.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-2", "piece"));
    expect((await reopened.read.count("count"))?.status).toBe(InventoryCountStatus.Completed);
    expect(world).not.toHaveBeenCalled();
  });

  it("freezes derived pricing before an interrupted start and does not price the retry again", async () => {
    let interrupted = false;
    class CostedStorage extends InMemoryInventoryDurableStorage {
      /** Number of side-effect-free pricing attempts before a start is frozen. */
      preparations = 0;
      /** Freeze the exact core discrepancy in adapter-owned metadata. */
      prepareSegmentedCountStart(input: PrepareInventorySegmentedCountStartInput) {
        this.preparations += 1;
        const effect = input.preflightEvent?.stockEffects[0];
        if (effect === undefined) throw new Error("Expected positive surplus.");
        return { frozenCost: { quantity: effect.measurementsDelta.primary.quantity.amountMinor, total: 12, currency: "THB" } };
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
    const command = { operationId: "costed", countId: "costed", selector: { itemId: "item-a", placementNodeIds: ["store"] }, observedMeasurements: observed("12"), occurredAtEpochMs: time1, metadata: { declaredTotal: 12 } };
    await expect(inventory.counts.replaceAbsolute(command)).rejects.toThrow("Interrupted start.");
    expect((await storage.readOperation("costed"))?.segmentedPlan?.countDelta?.count.metadata?.frozenCost).toEqual({ quantity: 2, total: 12, currency: "THB" });
    expect(await inventory.read.count("costed")).toBeUndefined();
    await repairInventoryDurableOperations({ storage });
    const result = await createTestInventory(storage).counts.replaceAbsolute(command);
    expect(result.count.metadata?.frozenCost).toEqual({ quantity: 2, total: 12, currency: "THB" });
    expect(storage.preparations).toBe(1);
    await expect(inventory.counts.replaceAbsolute({ ...command, metadata: { declaredTotal: 13 } })).rejects.toThrow("changed intent");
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
        expect(input.resourceKeys).toHaveLength(1);
        expect(input.resourceKeys[0]).toContain("dep:position:");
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
      const result = await inventory.counts.replaceAbsolute(command);
      routeChecks.push(matches.mock.calls.length);
      matches.mockRestore();
      expect(result.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-2", "piece"));
      expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["store"] }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("8", "piece"));
      expect(await inventory.counts.replaceAbsolute(command)).toEqual({ ...result, replayed: true });
      expect(world).not.toHaveBeenCalled();
      expect(broad).not.toHaveBeenCalled();
      rowCounts.push(returnedRows);
    }
    expect(rowCounts[0]).toBeGreaterThan(2);
    expect(rowCounts[2]).toBe(rowCounts[1]);
    expect(routeChecks[2]).toBe(routeChecks[1]);
    // The branch route to a1 arrives before a1 is relevant and must still be available when a1 is discovered.
    // Doubling the chain must not more than double selected work, including the unchanged count reducers.
    const shorterChainChecks = routeChecks[0];
    if (shorterChainChecks === undefined) throw new Error("Missing shorter-chain work observation.");
    expect(shorterChainChecks).toBeGreaterThan(0);
    expect(routeChecks[1]).toBeLessThan(shorterChainChecks * 2);
  });
  it("keeps ordinary receive, issue, transfer and scrap indexed while a count is open", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Open count movement requested the world."));
    const position = loosePosition("store", { lotId: "physical-lot" });
    await inventory.stock.receive({ operationId: "receive", occurredAtEpochMs: time0, to: position, amount: stockAmount("10", "piece"), lot: { expiresAtEpochMs: time3 } });
    await inventory.counts.start({ operationId: "start", countId: "count", selector: { itemId: "item-a", placementNodeIds: ["store"] }, startedAtEpochMs: time1 });
    const key = (await inventory.read.positions({ itemId: "item-a" }))[0]!.key;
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
      override async commitSegmentedCountOperation(_input: CommitInventorySegmentedCountOperationInput): Promise<CommitInventoryCountOperationResult | undefined> {
        this.races += 1;
        await createTestInventory(this).stock.receive({ operationId: "competitor-" + this.races, occurredAtEpochMs: time0, to: loosePosition("other"), amount: stockAmount("1", "piece") });
        return undefined;
      }
    }
    const storage = new RacingStorage();
    const inventory = createTestInventory(storage);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Head races requested the world."));
    await expect(inventory.counts.start({ operationId: "start", countId: "count", selector: { itemId: "item-a", placementNodeIds: ["store"] }, startedAtEpochMs: time1 })).rejects.toThrow("could not freeze a current count revision");
    expect(storage.races).toBe(8);
    expect(await inventory.read.count("count")).toBeUndefined();
    expect(world).not.toHaveBeenCalled();
  });

  it("converges concurrent absolute retries on one retained discrepancy", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "receive", occurredAtEpochMs: time0, to: loosePosition("store"), amount: stockAmount("10", "piece") });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Concurrent count requested the world."));
    const command = { operationId: "count", countId: "count", selector: { itemId: "item-a", placementNodeIds: ["store"] }, observedMeasurements: observed("8"), occurredAtEpochMs: time1 };
    const [first, retry] = await Promise.all([inventory.counts.replaceAbsolute(command), inventory.counts.replaceAbsolute(command)]);
    expect(retry.receipt).toEqual(first.receipt);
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

});
