import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InventoryDeficitPolicy,
  createInventoryOnce,
  defineInventoryCatalog,
  defineScalarInventoryItem,
  parseQuantity,
  scalarInventoryMeasurements,
  stockAmount,
  type InventoryTransformationDefinitionRevision,
} from "../src/index.js";
import { createInMemoryInventoryDurableStorage } from "../src/storage-api.js";
import type { InventoryDurableStorage, InventorySegmentedStockPlanningCapability } from "../src/storage.js";
import { canonicalForwardingStorage, clockAt, time0, time1, time2, time3 } from "./test-fixtures.js";

afterEach(() => vi.restoreAllMocks());

/** Seed exact signed forms in a movable hierarchy before publishing the transformation definition. */
async function transformationPreviewFixture() {
  const a = defineScalarInventoryItem({ itemId: "selected-a", revisionId: "a-v1", axisId: "pieces", unit: "piece" });
  const b = defineScalarInventoryItem({ itemId: "selected-b", revisionId: "b-v1", axisId: "pieces", unit: "piece" });
  const output = defineScalarInventoryItem({ itemId: "selected-output", revisionId: "output-v1", axisId: "pieces", unit: "piece" });
  const unrelated = [];
  for (let index = 0; index < 16; index += 1) {
    unrelated.push(defineScalarInventoryItem({
      itemId: "unrelated-" + index,
      revisionId: "unrelated-v1-" + index,
      axisId: "pieces",
      unit: "piece",
    }));
  }
  const activeItemRevisionIds: Record<string, string> = {
    [a.itemId]: a.revisionId,
    [b.itemId]: b.revisionId,
    [output.itemId]: output.revisionId,
  };
  for (const item of unrelated) activeItemRevisionIds[item.itemId] = item.revisionId;
  const catalog = defineInventoryCatalog({
    itemRevisions: [a, b, output, ...unrelated],
    activeItemRevisionIds,
  });
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({ catalog, storage, clock: clockAt(time3), deficitPolicy: InventoryDeficitPolicy.Record });
  for (const nodeId of ["room", "shelf", "outside"]) {
    await inventory.placement.define({
      operationId: "define-" + nodeId,
      occurredAtEpochMs: time0,
      nodeId,
      placementNode: { acceptsPlacement: true },
    });
  }
  await inventory.placement.move({ operationId: "place-shelf", occurredAtEpochMs: time0, nodeId: "shelf", into: "room" });
  await inventory.stock.receive({
    operationId: "receive-a",
    occurredAtEpochMs: time1,
    to: { itemId: a.itemId, placementNodeId: "shelf", lotId: "a-positive" },
    amount: stockAmount("5", "piece"),
  });
  await inventory.stock.receive({
    operationId: "receive-b",
    occurredAtEpochMs: time1,
    to: { itemId: b.itemId, placementNodeId: "shelf", lotId: "b-positive" },
    amount: stockAmount("3", "piece"),
  });
  await inventory.stock.receive({
    operationId: "receive-outside",
    occurredAtEpochMs: time1,
    to: { itemId: a.itemId, placementNodeId: "outside" },
    amount: stockAmount("100", "piece"),
  });
  await inventory.stock.issue({
    operationId: "record-a-deficit",
    occurredAtEpochMs: time2,
    from: { itemId: a.itemId, placementNodeId: "shelf", lotId: "a-deficit" },
    amount: stockAmount("2", "piece"),
  });
  const definition: InventoryTransformationDefinitionRevision = {
    /** Stable transformation identity whose active definition is published below. */
    transformationId: "combine",
    /** Exact immutable definition revision selected by the preview. */
    revisionId: "combine-v1",
    /** Required input quantities for one execution of this definition. */
    inputs: [
      {
        /** Identity of the first input line within this definition. */
        lineId: "a",
        /** Frozen item revision that gives this input its measurement schema. */
        itemRevisionId: a.revisionId,
        /** Exactly four pieces of the first item are required. */
        amount: scalarInventoryMeasurements("pieces", parseQuantity("4", "piece")),
      },
      {
        /** Distinct identity of the second required input line. */
        lineId: "b",
        /** Frozen revision of the second input item. */
        itemRevisionId: b.revisionId,
        /** Exactly four pieces of the second item are required. */
        amount: scalarInventoryMeasurements("pieces", parseQuantity("4", "piece")),
      },
    ],
    /** Produced quantities for the same single execution. */
    outputs: [
      {
        /** Stable output-line identity used by the published definition. */
        lineId: "out",
        /** Frozen item revision that defines the output's measurement schema. */
        itemRevisionId: output.revisionId,
        /** The two inputs produce exactly one piece of this item. */
        amount: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")),
      },
    ],
  };
  await inventory.catalog.extend({
    operationId: "publish-transformation",
    occurredAtEpochMs: time2,
    extension: { transformationRevisions: [definition], activeTransformationRevisionIds: { [definition.transformationId]: definition.revisionId } },
  });
  return {
    /** Shared durable facts used by the indexed facade and canonical control. */
    storage,
    /** Configured writer used to publish an interleaved topology change. */
    inventory,
    /** Cold facade must discover the published definition without configured catalogue state. */
    cold: createInventoryOnce({ storage, clock: clockAt(time3), deficitPolicy: InventoryDeficitPolicy.Record }),
    /** Canonical planner over the same published facts for semantic comparison. */
    canonical: createInventoryOnce({
      storage: canonicalForwardingStorage(storage),
      clock: clockAt(time3),
      deficitPolicy: InventoryDeficitPolicy.Record,
    }),
    /** One exact definition and input scope shared by all preview comparisons. */
    input: {
      /** Published transformation revision resolved by the cold reader. */
      transformationRevisionId: definition.revisionId,
      /** Input membership changes when the selected shelf leaves this room. */
      selectorsByInputLine: {
        /** First input whose indexed read triggers the interleaved publication. */
        a: { itemId: a.itemId, withinPlacementNodeIds: ["room"] },
        /** Second input must be captured from the same accepted head. */
        b: { itemId: b.itemId, withinPlacementNodeIds: ["room"] },
      },
    },
  };
}

describe("indexed transformation previews", () => {
  it("uses published exact forms and selected positive stock without unrelated definitions, claims or whole-world reads", async () => {
    const { storage, cold, canonical, input } = await transformationPreviewFixture();
    const expected = await canonical.transformations.plan(input);
    const readCatalog = storage.readInventoryCatalogRecords.bind(storage);
    const catalogReads = vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation((request) => {
      for (const key of request.keys) expect(key.id.startsWith("unrelated-")).toBe(false);
      return readCatalog(request);
    });
    const catalogQueries = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(
      /** Reject paged catalogue traversal throughout the indexed preview. */
      () => { throw new Error("Physical previews must not enumerate catalogue records."); });
    vi.spyOn(storage, "readWorld").mockImplementation(() => { throw new Error("Unexpected whole-world read"); });
    vi.spyOn(storage, "readSegmentedStockPool").mockImplementation(() => { throw new Error("Physical previews do not need claim side results"); });
    const actual = await cold.transformations.plan(input);
    expect(actual).toEqual(expected);
    expect(catalogReads).toHaveBeenCalled();
    expect(actual.applicable).toBe(false);
    expect(actual.inputs[0]?.available.primary.quantity).toEqual(parseQuantity("5", "piece"));
    expect(actual.inputs[0]?.sufficient).toBe(true);
    expect(actual.inputs[1]?.sufficient).toBe(false);
    await expect(cold.transformations.plan({
      ...input,
      selectorsByInputLine: { a: { itemId: "selected-b" } },
    })).rejects.toThrow("selector belongs to another item");
    expect(catalogQueries).not.toHaveBeenCalled();
  });

  it("retries a topology publication between exact input reads instead of returning a mixed plan", async () => {
    const { storage, inventory, cold, canonical, input } = await transformationPreviewFixture();
    const before = storage.readSegmentedStockHead();
    const segment = storage.readPositionSegment();
    /** Publish one parent move after the first input read, then allow capture to settle. */
    let moved = false;
    /** Count reads of the first input across discarded and accepted attempts. */
    let firstInputReads = 0;
    const indexedStorage: InventoryDurableStorage & InventorySegmentedStockPlanningCapability = storage;
    vi.spyOn(indexedStorage, "readPositionSegment").mockReturnValue({
      ...segment,
      /** Interleave one real parent-edge publication between exact transformation input reads. */
      queryPositions: async (selector) => {
        const positions = await segment.queryPositions(selector);
        if (selector.itemRevisionIds?.[0] === "a-v1") {
          firstInputReads += 1;
          if (!moved) {
            moved = true;
            await inventory.placement.move({
              operationId: "move-selected-shelf",
              occurredAtEpochMs: time3,
              nodeId: "shelf",
              into: "outside",
            });
          }
        }
        return positions;
      },
    });
    const worldTrap = vi.spyOn(storage, "readWorld").mockImplementation(() => { throw new Error("Unexpected whole-world read"); });
    const actual = await cold.transformations.plan(input);
    expect(moved).toBe(true);
    expect(firstInputReads).toBe(2);
    expect(actual.worldRevision).toBe(before.worldRevision + 1);
    for (const line of actual.inputs) expect(line.positions).toEqual([]);
    worldTrap.mockRestore();
    expect(actual).toEqual(await canonical.transformations.plan(input));
  });
});
