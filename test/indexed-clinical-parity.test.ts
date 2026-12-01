import { describe, expect, it, vi } from "vitest";
import { parseQuantity, stockAmount } from "../src/index.js";
import { InMemoryInventoryDurableStorage } from "../src/storage-api.js";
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
  const matching = await inventory.counts.replaceAbsolute({ operationId: "matching", countId: "matching", occurredAtEpochMs: time3,
    selector: { itemId: "item-a", placementNodeIds: ["store"], lotIds: ["lot-b"] }, observedMeasurements: observed("4") });
  const surplus = await inventory.counts.replaceAbsolute({ operationId: "surplus", countId: "surplus", occurredAtEpochMs: time3,
    selector: { itemId: "item-a", placementNodeIds: ["store"], lotIds: ["lot-a"] }, observedMeasurements: observed("11"),
    metadata: { declaredAdditionalStockCost: { total: 12, currency: "THB" } } });
  const retry = await createTestInventory(storage).counts.replaceAbsolute({ operationId: "surplus", countId: "surplus", occurredAtEpochMs: time3,
    selector: { itemId: "item-a", placementNodeIds: ["store"], lotIds: ["lot-a"] }, observedMeasurements: observed("11"),
    metadata: { declaredAdditionalStockCost: { total: 12, currency: "THB" } } });
  return {
    receipt, start, observe, returned, reconcile,
    /** Matching stock completes its count lifecycle without a physical event. */
    matching,
    /** Surplus stock publishes the positive discrepancy and its retained metadata. */
    surplus,
    /** A reopened facade must return the same surplus result as an exact replay. */
    retry,
  };
}

describe("indexed clinical publication parity", () => {
  it("matches canonical quantities, lot ownership, FIFO, count rows, journal and receipts exactly", async () => {
    const canonical = new CanonicalPublicationStorage();
    const indexed = new InMemoryInventoryDurableStorage();
    const expected = await clinicalWorkflow(canonical);
    const world = vi.spyOn(indexed, "readWorld").mockRejectedValue(new Error("Indexed clinical workflow requested the world."));
    const actual = await clinicalWorkflow(indexed);
    expect(actual).toEqual(expected);
    expect(world).not.toHaveBeenCalled();
    world.mockRestore();
    expect(await indexed.readWorld()).toEqual(await canonical.readWorld());
  });
});
