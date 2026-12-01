import { describe, expect, it, vi } from "vitest";
import {
  InventoryAllocationMethod, InventoryDeficitPolicy, InventoryFungibilityReservationEffectKind,
  createInventoryOnce, defineInventoryCatalog, defineScalarInventoryFungibilityPool,
  defineScalarInventoryItem, parseQuantity, planInventoryFungibilityAllocation, stockAmount,
} from "../src/index.js";
import { inventorySerialIdentity } from "../src/model.js";
import { readInventoryScopedFungibilityPlan } from "../src/scoped-fungibility.js";
import { createInMemoryInventoryDurableStorage } from "../src/storage-api.js";
import { clockAt, time0, time1, time2, time3 } from "./test-fixtures.js";

/** A tiny substitution pool with separate cargo and unrelated warehouse definitions. */
function definitions() {
  const first = defineScalarInventoryItem({ itemId: "first", revisionId: "first-v1", axisId: "pieces", unit: "piece" });
  const second = defineScalarInventoryItem({ itemId: "second", revisionId: "second-v1", axisId: "pieces", unit: "piece" });
  const cargo = defineScalarInventoryItem({ itemId: "cargo", revisionId: "cargo-v1", axisId: "pieces", unit: "piece" });
  const unrelated = defineScalarInventoryItem({ itemId: "unrelated", revisionId: "unrelated-v1", axisId: "pieces", unit: "piece" });
  const pool = defineScalarInventoryFungibilityPool({ poolId: "pool", revisionId: "pool-v1", basisAxisId: "equivalent", basisUnit: "equivalent", members: [{ item: first }, { item: second }] });
  return defineInventoryCatalog({ itemRevisions: [first, second, cargo, unrelated],
    activeItemRevisionIds: { first: first.revisionId, second: second.revisionId, cargo: cargo.revisionId, unrelated: unrelated.revisionId },
    fungibilityRevisions: [pool], activeFungibilityRevisionIds: { pool: pool.revisionId } });
}

/** Supply one exact retained binding reader from the frozen fixture, independently of native publication. */
async function retainedBindingReader(storage: ReturnType<typeof createInMemoryInventoryDurableStorage>) {
  const world = await storage.readWorld();
  return Object.assign(storage, {
    /** Read only the selected binding at the captured fixture head. */
    readSegmentedEmbodimentNodeId: ({ itemId, serialId }: { readonly itemId: string; readonly serialId: string }) =>
      world.projection.placementNodeIdByEmbodiedSerialIdentity[inventorySerialIdentity(itemId, serialId)],
  });
}

describe("scoped fungibility dependency capture", () => {
  it("preserves complete local claim competition without reading unrelated warehouse pools or a world", async () => {
    const catalog = definitions();
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage: backing, clock: clockAt(time3) });
    for (const [itemId, amount] of [["first", "4"], ["second", "3"], ["unrelated", "1"]]) {
      await inventory.stock.receive({ operationId: `receive-${itemId}`, occurredAtEpochMs: itemId === "first" ? time0 : time1,
        to: { itemId: itemId!, placementNodeId: itemId === "unrelated" ? "elsewhere" : "store" }, amount: stockAmount(amount!, "piece") });
    }
    await inventory.reservations.reserve({ operationId: "hold-first", reservationId: "first-claim", itemRevisionId: "first-v1",
      createdAtEpochMs: time1, selector: { itemId: "first", placementNodeIds: ["store"] }, requested: parseQuantity("2", "piece") });
    await inventory.reservations.reserve({ operationId: "hold-unrelated", reservationId: "unrelated-claim", itemRevisionId: "unrelated-v1",
      createdAtEpochMs: time1, selector: { itemId: "unrelated", placementNodeIds: ["elsewhere"] }, requested: parseQuantity("1", "piece") });
    await inventory.stock.issue({ operationId: "unrelated-shortage", occurredAtEpochMs: time2,
      from: { itemId: "unrelated", placementNodeId: "elsewhere" }, amount: stockAmount("1", "piece") });
    const world = await backing.readWorld();
    const request = { fungibilityRevisionId: "pool-v1", requested: parseQuantity("3", "equivalent"), method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] }, atEpochMs: time3 };
    const expected = planInventoryFungibilityAllocation({ catalog, world, ...request });
    const storage = await retainedBindingReader(backing);
    const readPool = backing.readSegmentedStockPool.bind(backing);
    const poolReads = vi.spyOn(backing, "readSegmentedStockPool").mockImplementation((input) => {
      expect(input.itemRevisionId).not.toBe("unrelated-v1");
      return readPool(input);
    });
    const readWorld = vi.spyOn(backing, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    const result = await readInventoryScopedFungibilityPlan({ storage, ...request });
    expect(result).toEqual(expected);
    expect(result?.shortfall).toEqual(parseQuantity("0", "equivalent"));
    expect(readWorld).not.toHaveBeenCalled();
    expect(poolReads).toHaveBeenCalled();
  });

  it.each(["hierarchy", "expiry"])("retains %s cargo claims without reading unrelated carrier siblings", async (mode) => {
    const catalog = definitions();
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage: backing, clock: clockAt(time3) });
    await inventory.placement.define({ operationId: "define-destination", occurredAtEpochMs: time0, nodeId: "destination",
      placementNode: { acceptsPlacement: true, ...(mode === "expiry" ? { useByEpochMs: time1 } : {}) } });
    await inventory.stock.receive({ operationId: "receive-carrier", occurredAtEpochMs: time0, to: { itemId: "first", placementNodeId: "store" }, amount: stockAmount("1", "piece") });
    await inventory.stock.individualize({ operationId: "embody-carrier", occurredAtEpochMs: time0 + 1, from: { itemId: "first", placementNodeId: "store" },
      serialId: "carrier", amount: stockAmount("1", "piece"), asPlacementNode: { acceptsPlacement: true } });
    await inventory.stock.receive({ operationId: "receive-alternative", occurredAtEpochMs: time1, to: { itemId: "second", placementNodeId: "store" }, amount: stockAmount("1", "piece") });
    await inventory.stock.receive({ operationId: "receive-cargo", occurredAtEpochMs: time1, to: { itemId: "cargo", placementNodeId: "carrier" }, amount: stockAmount("1", "piece") });
    await inventory.reservations.reserve({ operationId: "hold-cargo", reservationId: "cargo-claim", itemRevisionId: "cargo-v1", createdAtEpochMs: time1,
      selector: { itemId: "cargo", ...(mode === "hierarchy" ? { withinPlacementNodeIds: ["store"] } : {}) }, requested: parseQuantity("1", "piece") });
    const world = await backing.readWorld();
    const request = { fungibilityRevisionId: "pool-v1", requested: parseQuantity("1", "equivalent"), method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] }, atEpochMs: time2,
      reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "destination" } };
    const expected = planInventoryFungibilityAllocation({ catalog, world, ...request });
    expect(expected.lines[0]?.position.itemId).toBe("second");
    const storage = await retainedBindingReader(backing);
    const placement = backing.readPlacementSegment();
    const readChildren = placement.childNodeIds.bind(placement);
    const children = vi.fn((nodeId: string) => {
      if (nodeId === "store" || nodeId === "destination") throw new Error("Unrelated sibling scan");
      return readChildren(nodeId);
    });
    vi.spyOn(backing, "readPlacementSegment").mockReturnValue({ ...placement, childNodeIds: children });
    const readWorld = vi.spyOn(backing, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    const result = await readInventoryScopedFungibilityPlan({ storage, ...request });
    expect(result).toEqual(expected);
    expect(children).toHaveBeenCalledWith("carrier");
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("keeps negative direct cargo visible before choosing a retirement candidate", async () => {
    const catalog = definitions();
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage: backing, clock: clockAt(time3), deficitPolicy: InventoryDeficitPolicy.Record });
    await inventory.stock.receive({ operationId: "receive-carrier", occurredAtEpochMs: time0, to: { itemId: "first", placementNodeId: "store" }, amount: stockAmount("1", "piece") });
    await inventory.stock.individualize({ operationId: "embody-carrier", occurredAtEpochMs: time0 + 1, from: { itemId: "first", placementNodeId: "store" },
      serialId: "carrier", amount: stockAmount("1", "piece"), asPlacementNode: { acceptsPlacement: true } });
    await inventory.stock.issue({ operationId: "record-cargo-deficit", occurredAtEpochMs: time1, from: { itemId: "cargo", placementNodeId: "carrier" }, amount: stockAmount("1", "piece") });
    await inventory.stock.receive({ operationId: "receive-alternative", occurredAtEpochMs: time1, to: { itemId: "second", placementNodeId: "store" }, amount: stockAmount("1", "piece") });
    const world = await backing.readWorld();
    const request = { fungibilityRevisionId: "pool-v1", requested: parseQuantity("1", "equivalent"), method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] }, atEpochMs: time2 };
    const expected = planInventoryFungibilityAllocation({ catalog, world, ...request });
    expect(expected.lines[0]?.position.itemId).toBe("second");
    const storage = await retainedBindingReader(backing);
    const readWorld = vi.spyOn(backing, "readWorld").mockImplementation(() => { throw new Error("Unexpected world read"); });
    expect(await readInventoryScopedFungibilityPlan({ storage, ...request })).toEqual(expected);
    expect(readWorld).not.toHaveBeenCalled();
  });
});
