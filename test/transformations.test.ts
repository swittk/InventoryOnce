import { describe, expect, it, vi } from "vitest";
import {
  createInventoryOnce,
  defineInventoryCatalog,
  defineInventoryItem,
  defineScalarInventoryItem,
  extendInventoryCatalog,
  InventoryMeasurementAxisRole,
  InventoryMeasurementRequirement,
  inventoryMeasurementVector,
  measuredStockAmount,
  parseQuantity,
  scalarInventoryMeasurements,
  stockAmount,
  unitCode,
  type InventoryTransformationDefinitionRevision,
  type InventoryItemDefinitionRevision,
} from "../src/index.js";
import { inventoryCatalogSnapshot, normalizeInventoryCatalogAdmission } from "../src/catalog.js";
import { createInMemoryInventoryDurableStorage } from "../src/storage-api.js";
import { canonicalForwardingStorage, clockAt, time0 } from "./test-fixtures.js";

/** Machine-audited trace for retained transformation reads and one-world planning. */
export const FORMAL_IMPLEMENTATION_TRACE_IDS = [
  "TRACE-TRANSFORMATION-DEFINITION-READ-PLAN",
] as const;

void FORMAL_IMPLEMENTATION_TRACE_IDS;

/** Build one scalar physical form revision for the same stable medication identity. */
function form(revisionId: string, unit: string) {
  return defineScalarInventoryItem({
    itemId: "med-a",
    revisionId,
    axisId: "stock",
    unit,
  });
}

/** Named inputs for one exact measured transformation line. */
interface TransformationLineInput {
  /** Stable line identity. */
  readonly lineId: string;
  /** Exact immutable item revision consumed or produced. */
  readonly itemRevisionId: string;
  /** Exact scalar amount text. */
  readonly amount: string;
  /** Exact scalar unit. */
  readonly unit: string;
}

/** Build one exact measured transformation line. */
function line({
  lineId,
  itemRevisionId,
  amount,
  unit,
}: TransformationLineInput) {
  return {
    lineId,
    itemRevisionId,
    amount: scalarInventoryMeasurements("stock", parseQuantity(amount, unit)),
  };
}

/** Named inputs for one immutable reusable transformation definition. */
interface TransformationDefinitionInput {
  /** Stable transformation identity. */
  readonly transformationId: string;
  /** Exact immutable transformation revision identity. */
  readonly revisionId: string;
  /** Exact input line for this test recipe. */
  readonly input: ReturnType<typeof line>;
  /** Exact output line for this test recipe. */
  readonly output: ReturnType<typeof line>;
}

/** Build one immutable reusable transformation definition. */
function transformation({
  transformationId,
  revisionId,
  input,
  output,
}: TransformationDefinitionInput): InventoryTransformationDefinitionRevision {
  return { transformationId, revisionId, inputs: [input], outputs: [output] };
}

describe("reusable physical transformation definitions", () => {
  it("keeps chains and alternate recipes first-class without parent/child identities", async () => {
    const bottle = form("med-a:bottle", "bottle");
    const openedMl = form("med-a:opened-ml", "mL");
    const syringe = form("med-a:syringe", "syringe");
    const bottleToMlV1 = transformation({
      transformationId: "open-bottle",
      revisionId: "open-bottle:v1",
      input: line({ lineId: "bottle-in", itemRevisionId: bottle.revisionId, amount: "1", unit: "bottle" }),
      output: line({ lineId: "ml-out", itemRevisionId: openedMl.revisionId, amount: "100", unit: "mL" }),
    });
    const bottleToMlV2 = transformation({
      transformationId: "open-bottle",
      revisionId: "open-bottle:v2",
      input: line({
        lineId: "bottle-in",
        itemRevisionId: bottle.revisionId,
        amount: "1",
        unit: "bottle",
      }),
      output: line({ lineId: "ml-out", itemRevisionId: openedMl.revisionId, amount: "95", unit: "mL" }),
    });
    const mlToSyringe = transformation({
      transformationId: "fill-syringe",
      revisionId: "fill-syringe:v1",
      input: line({ lineId: "ml-in", itemRevisionId: openedMl.revisionId, amount: "5", unit: "mL" }),
      output: line({ lineId: "syringe-out", itemRevisionId: syringe.revisionId, amount: "1", unit: "syringe" }),
    });
    const bottleToSyringe = transformation({
      transformationId: "direct-fill",
      revisionId: "direct-fill:v1",
      input: line({
        lineId: "bottle-in",
        itemRevisionId: bottle.revisionId,
        amount: "1",
        unit: "bottle",
      }),
      output: line({ lineId: "syringe-out", itemRevisionId: syringe.revisionId, amount: "20", unit: "syringe" }),
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [bottle, openedMl, syringe],
      activeItemRevisionIds: { "med-a": bottle.revisionId },
      transformationRevisions: [
        bottleToMlV1,
        bottleToMlV2,
        mlToSyringe,
        bottleToSyringe,
      ],
      activeTransformationRevisionIds: {
        "open-bottle": bottleToMlV2.revisionId,
        "fill-syringe": mlToSyringe.revisionId,
        "direct-fill": bottleToSyringe.revisionId,
      },
    });
    const inventory = createInventoryOnce({
      catalog,
      storage: createInMemoryInventoryDurableStorage(),
    });

    expect((await inventory.catalog.activeItem("med-a")).revisionId).toBe(
      bottle.revisionId
    );
    expect(
      (await inventory.catalog.itemRevisionsForItem("med-a")).map(
        /** Project one retained form to its exact immutable revision identity. */
        (row) => row.revisionId
      )
    ).toEqual([bottle.revisionId, openedMl.revisionId, syringe.revisionId]);
    expect(
      (await inventory.catalog.itemRevision(openedMl.revisionId)).primaryAxis
        .unit
    ).toBe("mL");
    expect(
      (await inventory.transformations.activeDefinition("open-bottle"))
        .revisionId
    ).toBe("open-bottle:v2");
    expect(
      (await inventory.transformations.definition(bottleToMlV1.revisionId))
        .revisionId
    ).toBe("open-bottle:v1");
    expect(
      (await inventory.transformations.definitionsForItem("med-a")).map(
        (row) => row.revisionId
      )
    ).toEqual([
      "direct-fill:v1",
      "fill-syringe:v1",
      "open-bottle:v1",
      "open-bottle:v2",
    ]);
    expect(
      (await inventory.transformations.fromRevision(bottle.revisionId)).map(
        (row) => row.revisionId
      )
    ).toEqual(["direct-fill:v1", "open-bottle:v2"]);
    expect(
      (await inventory.transformations.toRevision(syringe.revisionId)).map(
        (row) => row.transformationId
      )
    ).toEqual(["direct-fill", "fill-syringe"]);
    expect(
      (
        await inventory.transformations.betweenRevisions(
          openedMl.revisionId,
          syringe.revisionId
        )
      ).map((row) => row.transformationId)
    ).toEqual(["fill-syringe"]);
  });

  it("uses canonical transformation facts after a coherent unsupported selector decline", /** Prove a declined hierarchy read falls back while a supported empty direct selection stays native. */ async () => {
    const bottle = form("decline:bottle", "bottle");
    const openedMl = form("decline:opened-ml", "mL");
    const definition = transformation({
      transformationId: "decline-open",
      revisionId: "decline-open:v1",
      input: line({ lineId: "bottle-in", itemRevisionId: bottle.revisionId, amount: "2", unit: "bottle" }),
      output: line({ lineId: "ml-out", itemRevisionId: openedMl.revisionId, amount: "200", unit: "mL" }),
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [bottle, openedMl],
      activeItemRevisionIds: { "med-a": bottle.revisionId },
      transformationRevisions: [definition],
      activeTransformationRevisionIds: { "decline-open": definition.revisionId },
    });
    const backing = createInMemoryInventoryDurableStorage();
    const writer = createInventoryOnce({
      catalog, storage: backing,
      /** Both fixture facts occur at time0 regardless of the host's current date. */
      clock: clockAt(time0),
    });
    await writer.placement.move({ operationId: "decline-place", occurredAtEpochMs: time0,
      nodeId: "decline-bin", into: "decline-room" });
    await writer.stock.receive({ operationId: "decline-receive", occurredAtEpochMs: time0,
      to: { itemId: "med-a", placementNodeId: "decline-bin" }, itemRevisionId: bottle.revisionId,
      amount: stockAmount("3", "bottle") });
    const input = {
      /** Keep the same immutable conversion in both selector-capability cases. */
      transformationRevisionId: definition.revisionId,
      /** This hierarchy selector requires ancestry support, which the direct index explicitly declines. */
      selectorsByInputLine: { "bottle-in": { itemId: "med-a", withinPlacementNodeIds: ["decline-room"] } },
    };
    const canonical = createInventoryOnce({ storage: canonicalForwardingStorage(backing) });
    const expected = await canonical.transformations.plan(input);
    expect(expected.applicable).toBe(true);
    /** Capture the fixed stock segment used by both supported and unsupported selector checks. */
    const segment = backing.readPositionSegment();
    /** A real direct index explicitly declines the hierarchy dimension it cannot resolve. */
    const query = vi.fn((selector: Parameters<typeof segment.queryPositions>[0]) =>
      selector.withinPlacementNodeIds === undefined ? segment.queryPositions(selector) : undefined);
    /** Observe the canonical fallback only when the direct stock index declines a hierarchy query. */
    const world = vi.fn(backing.readWorld.bind(backing));
    const storage = {
      ...canonicalForwardingStorage(backing),
      /** Forward real fallback reads while distinguishing them from supported empty selections. */
      readWorld: world,
      /** Keep catalogue and stock reads bound to the real published head. */
      readSegmentedStockHead: backing.readSegmentedStockHead.bind(backing),
      /** Resolve exact catalogue records from that same backing adapter. */
      readInventoryCatalogRecords: backing.readInventoryCatalogRecords.bind(backing),
      /** Forward selected catalogue relationship queries without materializing a world. */
      queryInventoryCatalogRecords: backing.queryInventoryCatalogRecords.bind(backing),
      /** Reuse the captured stock segment and replace only its selector capability. */
      readPositionSegment: () => ({
        ...segment,
        /** Preserve the explicit unsupported-versus-empty result of the direct index. */
        queryPositions: query,
      }),
    };
    const reader = createInventoryOnce({ storage });
    expect(await reader.transformations.plan(input)).toEqual(expected);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.objectContaining({
      itemId: "med-a", withinPlacementNodeIds: ["decline-room"],
    }));
    expect(world).toHaveBeenCalledTimes(1);

    query.mockClear();
    world.mockClear();
    world.mockRejectedValue(new Error("An empty supported transformation selection requested the whole world."));
    const emptyInput = { ...input,
      /** Direct placement is supported; its empty result must not trigger canonical fallback. */
      selectorsByInputLine: { "bottle-in": { itemId: "med-a", placementNodeIds: ["empty-room"] } } };
    const empty = await reader.transformations.plan(emptyInput);
    expect(empty).toEqual(await canonical.transformations.plan(emptyInput));
    expect(empty.applicable).toBe(false);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.objectContaining({
      itemId: "med-a", placementNodeIds: ["empty-room"],
    }));
    expect(world).not.toHaveBeenCalled();
  });

  it("previews exact source quantity from one coherent world without writing", async () => {
    const bottle = form("med-a:bottle", "bottle");
    const openedMl = form("med-a:opened-ml", "mL");
    const definition = transformation({
      transformationId: "open-bottle",
      revisionId: "open-bottle:v1",
      input: line({ lineId: "bottle-in", itemRevisionId: bottle.revisionId, amount: "2", unit: "bottle" }),
      output: line({ lineId: "ml-out", itemRevisionId: openedMl.revisionId, amount: "200", unit: "mL" }),
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [bottle, openedMl],
      activeItemRevisionIds: { "med-a": bottle.revisionId },
      transformationRevisions: [definition],
      activeTransformationRevisionIds: { "open-bottle": definition.revisionId },
    });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage });
    await inventory.stock.receive({
      operationId: "receive-bottles",
      occurredAtEpochMs: time0,
      to: { itemId: "med-a", placementNodeId: "room-a" },
      itemRevisionId: bottle.revisionId,
      amount: stockAmount("3", "bottle"),
    });

    const before = (await storage.readWorld()).revision;
    const plan = await inventory.transformations.plan({
      transformationRevisionId: definition.revisionId,
      selectorsByInputLine: {
        "bottle-in": { itemId: "med-a", placementNodeIds: ["room-a"] },
      },
    });
    expect(plan).toMatchObject({ worldRevision: before, applicable: true });
    expect(plan.inputs[0]).toMatchObject({
      itemRevisionId: bottle.revisionId,
      sufficient: true,
    });
    expect(plan.inputs[0]?.positions).toHaveLength(1);
    expect(plan.inputs[0]?.required).toEqual(
      scalarInventoryMeasurements("stock", parseQuantity("2", "bottle"))
    );
    expect(plan.inputs[0]?.available).toEqual(
      scalarInventoryMeasurements("stock", parseQuantity("3", "bottle"))
    );
    expect((await storage.readWorld()).revision).toBe(before);

    const unavailable = await inventory.transformations.plan({
      transformationRevisionId: definition.revisionId,
      selectorsByInputLine: {
        "bottle-in": { itemId: "med-a", placementNodeIds: ["room-b"] },
      },
    });
    expect(unavailable.applicable).toBe(false);
    expect(unavailable.inputs[0]?.positions).toHaveLength(0);
  });

  it("previews admitted recipe measurements independently of authored axis order", async () => {
    /** This item admits independent observations while retaining the same piece stock axis. */
    const material = defineInventoryItem({
      ...form("med-a:measured", "piece"),
      /** Optional observed axes let the missing-volume control remain a valid stock receipt. */
      independentAxes: [
        {
          /** Independently observed volume. */
          axisId: "volume",
          /** Volume does not control primary piece availability. */
          role: InventoryMeasurementAxisRole.Independent,
          /** Frozen physical volume unit. */
          unit: unitCode("mL"),
          /** A stock receipt may omit an unobserved volume. */
          requirement: InventoryMeasurementRequirement.Optional,
        },
        {
          /** Independently observed weight. */
          axisId: "weight",
          /** Weight is measured separately from piece stock. */
          role: InventoryMeasurementAxisRole.Independent,
          /** Frozen physical weight unit. */
          unit: unitCode("g"),
          /** A stock receipt may omit an unobserved weight. */
          requirement: InventoryMeasurementRequirement.Optional,
        },
      ],
    });
    /** The output has ordinary single-axis piece semantics. */
    const product = form("med-a:product", "piece");
    /** Public catalogue admission retains these exact positive recipe measurements. */
    const required = {
      /** Two pieces are needed for one execution. */
      primary: { axisId: "stock", quantity: parseQuantity("2", "piece") },
      /** Authored recipe order differs from the available vector's normalized order. */
      independent: [
        { axisId: "weight", quantity: parseQuantity("4", "g") },
        { axisId: "volume", quantity: parseQuantity("6", "mL") },
      ],
    };
    /** One declared input is shared by the two physically identical recipes. */
    const input = { lineId: "measured-in", itemRevisionId: material.revisionId, amount: required };
    /** Both recipes produce the same exact output. */
    const output = line({ lineId: "product-out", itemRevisionId: product.revisionId, amount: "1", unit: "piece" });
    /** The sorted recipe is the positive control for the same stock and quantities. */
    const ordered = transformation({
      transformationId: "ordered-measurements", revisionId: "ordered-measurements:v1",
      input: { ...input, amount: inventoryMeasurementVector(required.primary, required.independent) }, output,
    });
    /** This ordinary recipe keeps the authored weight-then-volume order. */
    const authored = transformation({
      transformationId: "authored-measurements", revisionId: "authored-measurements:v1", input, output,
    });
    /** The public catalogue owns admission of both recipe declarations. */
    const catalog = defineInventoryCatalog({
      itemRevisions: [material, product], activeItemRevisionIds: { "med-a": material.revisionId },
      transformationRevisions: [ordered, authored],
      activeTransformationRevisionIds: {
        "ordered-measurements": ordered.revisionId, "authored-measurements": authored.revisionId,
      },
    });
    /** Real stock publication establishes preview supply without fabricated projection rows. */
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage });
    await inventory.stock.receive({
      operationId: "measured-full", occurredAtEpochMs: time0,
      to: { itemId: material.itemId, placementNodeId: "full" },
      amount: measuredStockAmount("2", "piece", [
        { axisId: "weight", value: "4", unit: "g" },
        { axisId: "volume", value: "6", unit: "mL" },
      ]),
    });
    await inventory.stock.receive({
      operationId: "measured-missing-volume", occurredAtEpochMs: time0,
      to: { itemId: material.itemId, placementNodeId: "missing-volume" },
      amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "4", unit: "g" }]),
    });
    /** Every preview must leave the published physical state unchanged. */
    const before = await storage.readWorld();
    const sortedPlan = await inventory.transformations.plan({
      transformationRevisionId: ordered.revisionId,
      selectorsByInputLine: { "measured-in": { itemId: material.itemId, placementNodeIds: ["full"] } },
    });
    expect(sortedPlan.applicable).toBe(true);
    expect(sortedPlan.inputs[0]?.sufficient).toBe(true);
    expect(sortedPlan.inputs[0]?.available).toEqual(inventoryMeasurementVector(required.primary, required.independent));
    const missing = await inventory.transformations.plan({
      transformationRevisionId: ordered.revisionId,
      selectorsByInputLine: { "measured-in": { itemId: material.itemId, placementNodeIds: ["missing-volume"] } },
    });
    expect(missing.applicable).toBe(false);
    expect(missing.inputs[0]?.sufficient).toBe(false);
    const plan = await inventory.transformations.plan({
      transformationRevisionId: authored.revisionId,
      selectorsByInputLine: { "measured-in": { itemId: material.itemId, placementNodeIds: ["full"] } },
    });
    expect(plan.inputs[0]?.available).toEqual(sortedPlan.inputs[0]?.available);
    expect(plan.inputs[0]?.positions).toEqual(sortedPlan.inputs[0]?.positions);
    expect(await storage.readWorld()).toEqual(before);
    expect(plan.inputs[0]?.sufficient).toBe(true);
    expect(plan.applicable).toBe(true);
  });

  it("retains immutable historical recipes and keeps old empty-catalog digests stable", () => {
    const bottle = form("med-a:bottle", "bottle");
    const openedMl = form("med-a:opened-ml", "mL");
    const base = defineInventoryCatalog({
      itemRevisions: [bottle, openedMl],
      activeItemRevisionIds: { "med-a": bottle.revisionId },
    });
    const explicitEmpty = defineInventoryCatalog({
      itemRevisions: [bottle, openedMl],
      activeItemRevisionIds: { "med-a": bottle.revisionId },
      transformationRevisions: [],
      activeTransformationRevisionIds: {},
    });
    expect(explicitEmpty.digest).toBe(base.digest);

    const first = transformation({
      transformationId: "open-bottle",
      revisionId: "open-bottle:v1",
      input: line({ lineId: "in", itemRevisionId: bottle.revisionId, amount: "1", unit: "bottle" }),
      output: line({ lineId: "out", itemRevisionId: openedMl.revisionId, amount: "100", unit: "mL" }),
    });
    const extended = extendInventoryCatalog({
      catalog: base,
      transformationRevisions: [first],
      activeTransformationRevisionIds: { "open-bottle": first.revisionId },
    });
    expect(extended.transformationRevision(first.revisionId)).toEqual(first);
    expect(() =>
      extendInventoryCatalog({
        catalog: extended,
        transformationRevisions: [
          { ...first, outputs: [line({ lineId: "out", itemRevisionId: openedMl.revisionId, amount: "99", unit: "mL" })] },
        ],
      })
    ).toThrow("cannot be redefined");
  });
});


it("normalizes disjoint transformation admissions with exact recipe dependencies", () => {
  /** Each recipe owns two item definitions, making unrelated retained definitions unnecessary. */
  const itemRevisions: InventoryItemDefinitionRevision[] = [];
  /** All recipe values must survive admission through the shared transformation validator. */
  const definitions: InventoryTransformationDefinitionRevision[] = [];
  /** Retained items are already authoritative before recipe admission begins. */
  const activeItemRevisionIds: Record<string, string> = {};
  /** Every new recipe is explicitly activated without changing another recipe's definition. */
  const activeTransformationRevisionIds: Record<string, string> = {};
  for (let index = 0; index < 8; index += 1) {
    const input = defineScalarInventoryItem({
      itemId: "recipe-" + index + "-input", revisionId: "recipe-" + index + "-input-v1", axisId: "stock", unit: "piece",
    });
    const output = defineScalarInventoryItem({
      itemId: "recipe-" + index + "-output", revisionId: "recipe-" + index + "-output-v1", axisId: "stock", unit: "piece",
    });
    itemRevisions.push(input, output);
    activeItemRevisionIds[input.itemId] = input.revisionId;
    activeItemRevisionIds[output.itemId] = output.revisionId;
    const definition = transformation({
      transformationId: "recipe-" + index, revisionId: "recipe-" + index + "-v1",
      input: line({ lineId: "input", itemRevisionId: input.revisionId, amount: "2", unit: "piece" }),
      output: line({ lineId: "output", itemRevisionId: output.revisionId, amount: "1", unit: "piece" }),
    });
    definitions.push(definition);
    activeTransformationRevisionIds[definition.transformationId] = definition.revisionId;
  }
  const catalog = defineInventoryCatalog({ itemRevisions, activeItemRevisionIds });
  const admitted = normalizeInventoryCatalogAdmission({
    context: { ...inventoryCatalogSnapshot(catalog), sourceCompositionRevisionIds: {} },
    extension: { transformationRevisions: definitions, activeTransformationRevisionIds },
  });
  expect(admitted.transformationRevisions).toEqual(definitions);
  expect(admitted.activeTransformationRevisionIds).toEqual(activeTransformationRevisionIds);
  expect(admitted.itemRevisions).toEqual([]);
});

it.each(["input", "output"] as const)("keeps shared transformation admission rejection for a missing %s revision", (missing) => {
  const input = form("missing-recipe-input", "piece");
  const output = form("missing-recipe-output", "piece");
  const retained = missing === "input" ? output : input;
  const absent = missing === "input" ? input : output;
  const catalog = defineInventoryCatalog({
    itemRevisions: [retained], activeItemRevisionIds: { [retained.itemId]: retained.revisionId },
  });
  const definition = transformation({
    transformationId: "missing-recipe", revisionId: "missing-recipe-v1",
    input: line({ lineId: "input", itemRevisionId: input.revisionId, amount: "2", unit: "piece" }),
    output: line({ lineId: "output", itemRevisionId: output.revisionId, amount: "1", unit: "piece" }),
  });
  expect(() => normalizeInventoryCatalogAdmission({
    context: { ...inventoryCatalogSnapshot(catalog), sourceCompositionRevisionIds: {} },
    extension: {
      transformationRevisions: [definition],
      activeTransformationRevisionIds: { [definition.transformationId]: definition.revisionId },
    },
  })).toThrow("Inventory transformation 'missing-recipe-v1' " + missing + " '" + missing + "' references unknown item revision '" + absent.revisionId + "'.");
});
