import { describe, expect, it, vi } from "vitest";
import { parseQuantity, stockAmount } from "../src/index.js";
import { InMemoryInventoryDurableStorage, InventoryDurableOperationState } from "../src/storage-api.js";
import { createTestInventory, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

/** A conforming adapter that deliberately requests the canonical publication owner. */
class CanonicalPublicationStorage extends InMemoryInventoryDurableStorage {
  /** Decline indexed stock publication without writing any state. */
  override async commitSegmentedStockEvent(): Promise<undefined> { return undefined; }
  /** Decline indexed count publication without writing any state. */
  override async commitSegmentedCountOperation(): Promise<undefined> { return undefined; }
}

/** Exact piece observation used by both publication routes. */
function observed(quantity: string) {
  return {
    /** Count exactly this many pieces on the fixture's primary axis. */
    primary: { axisId: "pieces", quantity: parseQuantity(quantity, "piece") },
    /** This scalar item has no independently measured axes to observe. */
    independent: [],
  };
}

/** Exercise one real receipt/return/count history through the unchanged facade. */
async function clinicalWorkflow(storage: InMemoryInventoryDurableStorage) {
  const inventory = createTestInventory(storage);
  const firstPosition = loosePosition("store", { lotId: "lot-a" });
  const secondPosition = loosePosition("store", { lotId: "lot-b" });
  const receipt = await inventory.stock.receiveMany({ operationId: "receive", occurredAtEpochMs: time0, lines: [
    { to: firstPosition, amount: stockAmount("10", "piece"), lot: { expiresAtEpochMs: time3 } },
    { to: secondPosition, amount: stockAmount("4", "piece"), lot: { expiresAtEpochMs: time3 + 1 } },
  ] });
  const start = await inventory.counts.start({ operationId: "start", countId: "count", startedAtEpochMs: time1,
    selector: { itemId: "item-a", placementNodeIds: ["store"], lotIds: ["lot-a"] } });
  const key = (await inventory.read.positions({ itemId: "item-a", lotIds: ["lot-a"] }))[0]!.key;
  const observe = await inventory.counts.observe({ operationId: "observe", countId: "count", observedAtEpochMs: time1,
    observations: [{ position: key, measurements: observed("8") }] });
  await inventory.stock.issue({ operationId: "later-issue", occurredAtEpochMs: time2, from: firstPosition, amount: stockAmount("1", "piece") });
  await inventory.stock.issue({ operationId: "late-record", occurredAtEpochMs: time1, from: firstPosition, amount: stockAmount("1", "piece") });
  const returned = await inventory.stock.receive({ operationId: "return", occurredAtEpochMs: time2, to: firstPosition,
    amount: stockAmount("2", "piece"), lot: { expiresAtEpochMs: time3 }, metadata: { receiptCostEvidence: "original-return-source" } });
  const reconcile = await inventory.counts.reconcile({ operationId: "reconcile", countId: "count", completedAtEpochMs: time3 });
  expect(reconcile.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-1", "piece"));
  expect((await inventory.read.positions({ itemId: "item-a", lotIds: ["lot-a"] }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("9", "piece"));
  const matching = await inventory.counts.replaceAbsolute({ operationId: "matching", countId: "matching", occurredAtEpochMs: time3,
    selector: { itemId: "item-a", placementNodeIds: ["store"], lotIds: ["lot-b"] }, observedMeasurements: observed("4") });
  const surplus = await inventory.counts.replaceAbsolute({ operationId: "surplus", countId: "surplus", occurredAtEpochMs: time3,
    selector: { itemId: "item-a", placementNodeIds: ["store"], lotIds: ["lot-a"] }, observedMeasurements: observed("11"),
    metadata: { declaredAdditionalStockCost: { total: 12, currency: "THB" } } });
  const retry = await createTestInventory(storage).counts.replaceAbsolute({ operationId: "surplus", countId: "surplus", occurredAtEpochMs: time3,
    selector: { itemId: "item-a", placementNodeIds: ["store"], lotIds: ["lot-a"] }, observedMeasurements: observed("11"),
    metadata: { declaredAdditionalStockCost: { total: 12, currency: "THB" } } });
  return {
    /** Atomic receipt of both lots and their retained expiry definitions. */
    receipt,
    /** Frozen expected stock for the first lot at the count start. */
    start,
    /** Exact observed measurements retained for the count. */
    observe,
    /** Returned stock with its original receipt-cost evidence. */
    returned,
    /** Count discrepancy committed against the observed occurrence-time stock. */
    reconcile,
    /** Matching stock completes its count lifecycle without a physical event. */
    matching,
    /** Surplus stock publishes the positive discrepancy and its retained metadata. */
    surplus,
    /** A reopened facade must return the same surplus result as an exact replay. */
    retry,
  };
}

describe("indexed clinical publication parity", () => {
  it.each([false, true])("replays equivalent parsed receipt quantities (canonical=%s)", async (canonical) => {
    const storage = canonical ? new CanonicalPublicationStorage() : new InMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const command = { operationId: "normalized-receive", occurredAtEpochMs: time0,
      to: loosePosition("store"), amount: stockAmount("2", "piece") };
    const first = await inventory.stock.receive(command);
    const head = storage.readSegmentedStockHead();
    expect(await inventory.stock.receive({ ...command, amount: stockAmount("+02", "piece") })).toEqual({ ...first, replayed: true });
    await expect(inventory.stock.receive({ ...command, amount: stockAmount("3", "piece") })).rejects.toThrow("changed intent");
    expect(storage.readSegmentedStockHead()).toEqual(head);
  });

  it.each([false, true])("replays the normalized placement destination (canonical=%s)", async (canonical) => {
    const storage = canonical ? new CanonicalPublicationStorage() : new InMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const amount = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "place-seed", occurredAtEpochMs: time0, to: loosePosition("store"), amount });
    await inventory.stock.detach({ operationId: "place-detach", occurredAtEpochMs: time1, from: loosePosition("store"), amount });
    const from = (await inventory.read.positions({ itemId: "item-a" }))[0]?.key;
    if (from === undefined) throw new Error("Detached stock was not published.");
    const command = { operationId: "normalized-place", occurredAtEpochMs: time2, from, amount, into: " store-b " };
    const first = await inventory.stock.place(command);
    const head = storage.readSegmentedStockHead();
    expect(await inventory.stock.place({ ...command, into: "store-b" })).toEqual({ ...first, replayed: true });
    await expect(inventory.stock.place({ ...command, into: "store-c" })).rejects.toThrow("changed intent");
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect((await inventory.read.positions({ itemId: "item-a" }))[0]?.key.placementNodeId).toBe("store-b");
  });

  it.each([false, true])("replays the default embodiment identity and retains its presence (canonical=%s)", async (canonical) => {
    const storage = canonical ? new CanonicalPublicationStorage() : new InMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const amount = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "individualize-seed", occurredAtEpochMs: time0, to: loosePosition("store"), amount });
    const command = { operationId: "normalized-individualize", occurredAtEpochMs: time1, from: loosePosition("store"), amount,
      serialId: "SERIAL", asPlacementNode: {} };
    const first = await inventory.stock.individualize(command);
    const head = storage.readSegmentedStockHead();
    expect(await inventory.stock.individualize({ ...command, asPlacementNode: { nodeId: "SERIAL" } })).toEqual({ ...first, replayed: true });
    await expect(inventory.stock.individualize({ ...command, asPlacementNode: { nodeId: "OTHER" } })).rejects.toThrow("changed intent");
    await expect(inventory.stock.individualize({ operationId: command.operationId, occurredAtEpochMs: command.occurredAtEpochMs,
      from: command.from, amount, serialId: command.serialId })).rejects.toThrow("changed intent");
    expect(storage.readSegmentedStockHead()).toEqual(head);
  });
  it("matches canonical quantities, lot ownership, count rows, journal and receipts exactly", async () => {
    const canonical = new CanonicalPublicationStorage();
    const indexed = new InMemoryInventoryDurableStorage();
    /** Completed base-protocol writes identify the canonical publication owner. */
    const canonicalCompletions = vi.spyOn(canonical, "complete");
    /** Any base-protocol Begin would show an unintended indexed fallback. */
    const indexedBegins = vi.spyOn(indexed, "begin");
    /** Returned stock receipts establish native acceptance, beyond merely calling the optional method. */
    const indexedStock = vi.spyOn(indexed, "commitSegmentedStockEvent");
    /** Returned count receipts establish native acceptance for eventless lifecycle writes. */
    const indexedCounts = vi.spyOn(indexed, "commitSegmentedCountOperation");
    const expected = await clinicalWorkflow(canonical);
    const world = vi.spyOn(indexed, "readWorld").mockRejectedValue(new Error("Indexed clinical workflow requested the world."));
    const actual = await clinicalWorkflow(indexed);
    expect(actual).toEqual(expected);
    expect(indexedBegins).not.toHaveBeenCalled();
    const received = indexedStock.mock.calls.findIndex(([input]) => input.operationId === "receive");
    const receivedResult = indexedStock.mock.results[received];
    if (receivedResult?.type !== "return") throw new Error("Native receipt did not return a publication result.");
    expect(await receivedResult.value).toMatchObject({ event: { operationId: "receive" } });
    const started = indexedCounts.mock.calls.findIndex(([input]) => input.operationId === "start");
    const startedResult = indexedCounts.mock.results[started];
    if (startedResult?.type !== "return") throw new Error("Native count start did not return a publication result.");
    expect(await startedResult.value).toMatchObject({ receipt: { operationId: "start" } });
    for (const operationId of ["receive", "start"]) {
      const completion = canonicalCompletions.mock.calls.findIndex(([id]) => id === operationId);
      const completed = canonicalCompletions.mock.results[completion];
      if (completed?.type !== "return") throw new Error("Canonical operation did not finish through the base protocol.");
      expect(await completed.value).toMatchObject({ operationId });
      expect((await canonical.readOperation(operationId))?.state).toBe(InventoryDurableOperationState.Completed);
    }
    expect(world).not.toHaveBeenCalled();
    world.mockRestore();
    expect(await indexed.readWorld()).toEqual(await canonical.readWorld());
  });
});
