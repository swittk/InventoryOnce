import { inventoryOutgoingGenealogyEventKey } from "../src/event-query.js";
import { describe, expect, it, vi } from "vitest";
import { InventoryTraceabilityNodeKind, InventoryTraceabilityRelationKind, defineInventoryCatalog, defineScalarInventoryItem, parseQuantity, scalarInventoryMeasurements, stockAmount, type InventoryTransformationDefinitionRevision, type InventoryOnceEventResult } from "../src/index.js";
import { createInMemoryInventoryDurableStorage, InventoryDurableOperationState, InventoryStorageWriteStage, repairInventoryDurableOperations } from "../src/storage-api.js";
import { canonicalForwardingStorage, createTestInventory, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

/** An exact same-item conversion line with unambiguous lot genealogy. */
function line(lotId: string, quantity = "1") {
  return {
    /** Exact physical stock consumed or produced at the fixed location. */
    position: loosePosition("store", { lotId }),
    /** Retained item definition used to interpret the conversion amount. */
    itemRevisionId: "item-a-v2",
    /** Exact quantity on this physical leg. */
    amount: stockAmount(quantity, "piece"),
    /** Lot genealogy identity corresponding to that same physical stock. */
    traceabilityNode: {
      /** Link a lot identity rather than a serial or container. */
      kind: InventoryTraceabilityNodeKind.Lot,
      /** Stable item that owns this genealogical lot. */
      itemId: "item-a",
      /** Exact source or output lot corresponding to this physical line. */
      id: lotId,
    },
  };
}

describe("indexed ordinary transformations", () => {
  it("publishes source debits, output expiry, genealogy and receipt without world or broad-history reads", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Transformation requested the complete world."));
    const broad = vi.spyOn(storage, "queryInventoryEvents").mockImplementation(() => { throw new Error("Transformation queried broad history."); });
    const resources = vi.spyOn(storage, "queryInventoryEventsByResourceKeys");
    await inventory.stock.receive({ operationId: "source", occurredAtEpochMs: time0, to: loosePosition("store", { lotId: "A" }), amount: stockAmount("5", "piece") });
    resources.mockClear();
    const command = {
      operationId: "convert", occurredAtEpochMs: time1, consume: [line("A", "3")],
      produce: [{ ...line("B", "3"), lot: { expiresAtEpochMs: time3 } }],
    };
    const result = await inventory.stock.transform(command);
    /** Freeze only the admission reads made by this original public transformation. */
    const admissionKeys = resources.mock.calls.flatMap(([query]) => query.resourceKeys);
    expect([...new Set(admissionKeys)]).toEqual([
      inventoryOutgoingGenealogyEventKey({ kind: InventoryTraceabilityNodeKind.Lot, itemId: "item-a", id: "B" }),
    ]);
    expect(result.receipt.worldRevision).toBe(2);
    /** Observe the whole item before replay so an unexpected third lot cannot hide behind exact-lot selectors. */
    expect(await inventory.read.positions({ itemId: "item-a" })).toEqual([
      {
        key: { ...loosePosition("store", { lotId: "A" }), itemRevisionId: "item-a-v2" },
        measurements: scalarInventoryMeasurements("pieces", parseQuantity("2", "piece")),
      },
      {
        key: { ...loosePosition("store", { lotId: "B" }), itemRevisionId: "item-a-v2" },
        measurements: scalarInventoryMeasurements("pieces", parseQuantity("3", "piece")),
      },
    ]);
    for (const [lotId, quantity] of [["A", "2"], ["B", "3"]] as const) {
      expect(await inventory.read.positions({
        /** Keep each complete lot partition within its owning item. */
        itemId: "item-a",
        /** Assert every retained row for this exact source or output lot. */
        lotIds: [lotId],
      })).toEqual([{
        /** No extra location, revision or dimension partition may survive the transformation. */
        key: {
          /** Source and product retain the same physical item. */
          itemId: "item-a",
          /** The conversion's selected immutable definition is explicit. */
          itemRevisionId: "item-a-v2",
          /** Both physical lots remain at the intended direct location. */
          placementNodeId: "store",
          /** Distinguish the remaining input from the newly produced output. */
          lotId,
        },
        /** Require the complete exact quantity vector of the one expected row. */
        measurements: scalarInventoryMeasurements("pieces", parseQuantity(quantity, "piece")),
      }]);
    }
    expect(storage.readSegmentedLotDefinition({ itemId: "item-a", lotId: "B" })).toMatchObject({
      /** The output lot belongs to this transformation, independently of the genealogy edge's creator. */
      rootEventId: result.event.eventId,
      /** Preserve the original independent expiry observation. */
      definition: { expiresAtEpochMs: time3 },
    });
    // Check the original publication before a retry could restore a missing source edge.
    expect(await storage["segmentedOutgoingGenealogy"]({
      kind: InventoryTraceabilityNodeKind.Lot, itemId: "item-a", id: "A",
    })).toEqual([{
      kind: InventoryTraceabilityRelationKind.Genealogy,
      from: { kind: InventoryTraceabilityNodeKind.Lot, itemId: "item-a", id: "A" },
      to: { kind: InventoryTraceabilityNodeKind.Lot, itemId: "item-a", id: "B" },
      createdByEventId: result.event.eventId,
    }]);
    expect((await inventory.stock.transform(command)).replayed).toBe(true);
    expect(world).not.toHaveBeenCalled();
    expect(broad).not.toHaveBeenCalled();
  });

  it("rejects a cycle closed through earlier native genealogy publications", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "source", occurredAtEpochMs: time0, to: loosePosition("store", { lotId: "A" }), amount: stockAmount("1", "piece") });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Cycle admission read the complete world."));
    await inventory.stock.transform({ operationId: "a-to-b", occurredAtEpochMs: time1, consume: [line("A")], produce: [line("B")] });
    await inventory.stock.transform({ operationId: "b-to-c", occurredAtEpochMs: time2, consume: [line("B")], produce: [line("C")] });
    const head = storage.readSegmentedStockHead();
    await expect(inventory.stock.transform({ operationId: "c-to-a", occurredAtEpochMs: time3, consume: [line("C")], produce: [line("A")] })).rejects.toThrow(/cycl/i);
    expect(await storage.readOperation("c-to-a")).toBeUndefined();
    expect(storage.readSegmentedStockHead()).toEqual(head);
    /** Rejection must preserve the entire item partition, including both would-be transformation legs. */
    expect(await inventory.read.positions({
      /** No placement, lot or revision filter can hide a stray rejected output. */
      itemId: "item-a",
    })).toEqual([{
      /** The two completed transformations leave exactly the real C row. */
      key: {
        /** The rejected source and destination share this item. */
        itemId: "item-a",
        /** Earlier transformations retained the current immutable revision. */
        itemRevisionId: "item-a-v2",
        /** The completed C stock remains at its actual direct placement. */
        placementNodeId: "store",
        /** No rejected A output may appear beside this lot. */
        lotId: "C",
      },
      /** All of the one-piece source remains unpublished by the rejected event. */
      measurements: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")),
    }]);
    expect(await storage["segmentedOutgoingGenealogy"]({
      /** Query C's native outgoing genealogy before another command can run. */
      kind: InventoryTraceabilityNodeKind.Lot,
      /** Qualify the selected lot by its actual item. */
      itemId: "item-a",
      /** C must not gain the cycle-closing A edge. */
      id: "C",
    })).toEqual([]);
    expect(world).not.toHaveBeenCalled();
  });

  it.each([
    [InventoryStorageWriteStage.Projection, "after", false],
    [InventoryStorageWriteStage.PublishWorld, "before", false],
    [InventoryStorageWriteStage.PublishWorld, "after", true],
    [InventoryStorageWriteStage.CompactOperation, "before", true],
  ] as const)("repairs a transformation interrupted at %s/%s with published=%s", async (stage, timing, published) => {
    /** Interrupt the first publication only; recovery must pass the same boundary. */
    let interrupted = false;
    const storage = createInMemoryInventoryDurableStorage({
      /** Break exactly one staged/publication boundary of the conversion under test. */
      failpoint: (point) => {
        if (!interrupted && point.operationId === "convert" && point.stage === stage && point.timing === timing) {
          interrupted = true;
          throw new Error("Interrupted transformation.");
        }
      },
    });
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "source", occurredAtEpochMs: time0, to: loosePosition("store", { lotId: "A" }), amount: stockAmount("1", "piece") });
    /** The seed publication supplies both revision and journal sequence for the interruption cut. */
    const seedHead = storage.readSegmentedStockHead();
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Transformation repair read the complete world."));
    const command = { operationId: "convert", occurredAtEpochMs: time1, consume: [line("A")], produce: [{ ...line("B"), lot: { expiresAtEpochMs: time3 } }] };
    await expect(inventory.stock.transform(command)).rejects.toThrow("Interrupted transformation.");
    /** Observe the original interrupted publication before any repair or public retry. */
    const interruptedHead = storage.readSegmentedStockHead();
    expect(interruptedHead.worldRevision).toBe(seedHead.worldRevision + (published ? 1 : 0));
    expect(interruptedHead.recordSequence).toBe(seedHead.recordSequence + (published ? 1 : 0));
    /** Output-lot metadata observed at the interruption cut before repair can alter it. */
    const outputLotBeforeRepair = storage.readSegmentedLotDefinition({
      /** Stable item identity owning the selected physical stock or claim. */
      itemId: "item-a",
      /** Exact lot identity selected for this physical publication. */
      lotId: "B" });
    if (published) expect(outputLotBeforeRepair?.definition.expiresAtEpochMs).toBe(time3);
    else expect(outputLotBeforeRepair).toBeUndefined();
    // The complete item partition must contain exactly one leg at this cut, with no extra lot or misplaced row.
    const interruptedRows = await inventory.read.positions({ itemId: "item-a" });
    expect(interruptedRows.map(
      /** Preserve every physical key and quantity before repair can conceal an extra publication. */
      (row) => [row.key, row.measurements.primary.quantity],
    )).toEqual([[{
      ...line(published ? "B" : "A").position,
      /** Both source and output use the retained item definition. */
      itemRevisionId: "item-a-v2",
    }, parseQuantity("1", "piece")]]);
    /** Genealogy must become visible at the same cut as both stock legs and the output lot. */
    const genealogyBeforeRepair = await storage["segmentedOutgoingGenealogy"]({
      kind: InventoryTraceabilityNodeKind.Lot, itemId: "item-a", id: "A",
    });
    /** Capture the original operation before repair can replace any event provenance or receipt field. */
    const retainedOperation = await storage.readOperation(command.operationId);
    /** The indexed Applying plan owns the complete committed transformation event. */
    const retainedEvent = retainedOperation?.segmentedPlan?.event;
    if (retainedOperation === undefined || retainedEvent === undefined) throw new Error("Missing retained transformation event before repair.");
    expect(retainedOperation.state).toBe(InventoryDurableOperationState.Applying);
    /** Use the frozen event identity for the independent native genealogy observation. */
    const retainedEventId = retainedEvent.eventId;
    if (published) expect(outputLotBeforeRepair?.rootEventId).toBe(retainedEventId);
    expect(genealogyBeforeRepair).toEqual(published ? [{
      /** The physical conversion creates a genealogy edge. */
      kind: InventoryTraceabilityRelationKind.Genealogy,
      /** The complete consumed-lot endpoint must already be published. */
      from: {
        /** Conversion consumes a lot rather than a serial or placement. */
        kind: InventoryTraceabilityNodeKind.Lot,
        /** The source lot belongs to the converted item. */
        itemId: "item-a",
        /** A is the physically consumed lot. */
        id: "A",
      },
      /** The produced-lot endpoint becomes visible at the same cut. */
      to: {
        /** Conversion produces a lot in the same traceability domain. */
        kind: InventoryTraceabilityNodeKind.Lot,
        /** The output remains within the converted item. */
        itemId: "item-a",
        /** B is the newly produced lot. */
        id: "B",
      },
      /** Before repair, the edge already belongs to this conversion rather than the seed receipt. */
      createdByEventId: retainedEventId,
    }] : []);
    /** Recovery publishes one conversion regardless of which original publication cut was interrupted. */
    const completedHead = {
      ...seedHead,
      /** Advance physical publication exactly once. */
      worldRevision: seedHead.worldRevision + 1,
      /** Append exactly the retained conversion event. */
      recordSequence: seedHead.recordSequence + 1,
    };
    const repairReceipts = await repairInventoryDurableOperations({ storage });
    expect(storage.readSegmentedStockHead()).toEqual(completedHead);
    expect(repairReceipts.map(({ operationId }) => operationId)).toContain(command.operationId);
    expect((await storage.readOperation(command.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
    /** Repair must leave exactly the complete output row across the whole item before public replay. */
    const repairedOutputs = await inventory.read.positions({ itemId: "item-a" });
    expect(repairedOutputs.map((row) => [row.key, row.measurements.primary.quantity])).toEqual([
      [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "store", lotId: "B" }, parseQuantity("1", "piece")],
    ]);
    expect(storage.readSegmentedLotDefinition({ itemId: "item-a", lotId: "B" })).toMatchObject({
      definition: { expiresAtEpochMs: time3 }, rootEventId: retainedEventId,
    });
    /** Repair must retain every receipt field before a public retry can supply or restore evidence. */
    const repairedReceipt = repairReceipts.find(
      /** Select the real interrupted transformation among all repaired operations. */
      (receipt) => receipt.operationId === command.operationId,
    );
    expect(repairedReceipt).toEqual(retainedOperation.receipt);
    expect((await storage.readOperation(command.operationId))?.event).toEqual(retainedEvent);
    /** The complete A-to-B edge must already belong to the repaired transformation. */
    const genealogyAfterRepair = await storage["segmentedOutgoingGenealogy"]({
      /** The consumed source is a lot rather than a serial or container. */
      kind: InventoryTraceabilityNodeKind.Lot,
      /** Genealogy remains within the converted item. */
      itemId: "item-a",
      /** Read the consumed source lot's outgoing edges. */
      id: "A",
    });
    expect(genealogyAfterRepair.map(
      /** Require both exact endpoints and the frozen event's creator identity before replay. */
      ({ kind, from, to, createdByEventId }) => [
        kind, from, to, createdByEventId,
      ],
    )).toEqual([[
      InventoryTraceabilityRelationKind.Genealogy,
      {
        /** The source endpoint is the consumed lot. */
        kind: InventoryTraceabilityNodeKind.Lot,
        /** Keep the source item's exact identity. */
        itemId: "item-a",
        /** The transformation consumes A. */
        id: "A",
      },
      {
        /** The output endpoint is the produced lot. */
        kind: InventoryTraceabilityNodeKind.Lot,
        /** Keep the output item's exact identity. */
        itemId: "item-a",
        /** The transformation produces B. */
        id: "B",
      },
      retainedEventId,
    ]]);
    const result = await createTestInventory(storage).stock.transform(command);
    expect(result).toMatchObject({ replayed: true, receipt: { worldRevision: 2 } });
    expect(result.receipt).toEqual(retainedOperation.receipt);
    expect(result.event).toEqual(retainedEvent);
    expect(storage.readSegmentedStockHead()).toEqual(completedHead);
    await expect(inventory.stock.transform({ operationId: "reverse-cycle", occurredAtEpochMs: time2, consume: [line("B")], produce: [line("A")] })).rejects.toThrow(/cycl/i);
    expect(storage.readSegmentedStockHead().worldRevision).toBe(2);
    expect(world).not.toHaveBeenCalled();
  });

  /** Compare original public conversion results across routes as well as each route's exact replay. */
  it("matches the canonical stock, lot, genealogy, journal and replay receipt", async () => {
    const native = createInMemoryInventoryDurableStorage(), canonical = createInMemoryInventoryDurableStorage();
    /** Retain each route's first public event and receipt before its own replay can become the oracle. */
    const firstResults: InventoryOnceEventResult[] = [];
    for (const backing of [native, canonical]) {
      const storage = backing === native ? backing : canonicalForwardingStorage(backing);
      const inventory = createTestInventory(storage);
      await inventory.stock.receive({ operationId: "source", occurredAtEpochMs: time0, to: loosePosition("store", { lotId: "A" }), amount: stockAmount("3", "piece") });
      /** Both routes must replay the same public intent after its original publication. */
      const command = {
        /** Stable conversion identity reused by the public retry. */
        operationId: "convert",
        /** Physical time shared by the original conversion and retry. */
        occurredAtEpochMs: time1,
        /** Exact source stock consumed by the conversion. */
        consume: [line("A", "2")],
        /** Exact output stock and its retained lot expiry. */
        produce: [{
          ...line("B", "2"),
          /** Lot facts published with the produced stock. */
          lot: {
            /** Expiry retained by the original output event. */
            expiresAtEpochMs: time3,
          },
        }],
      };
      /** Setup receipts cannot satisfy these first-transformation publication checks. */
      const nativePublication = vi.spyOn(backing, "commitSegmentedStockEvent");
      const canonicalBegin = vi.spyOn(backing, "begin");
      try {
        /** Retain the actual public event and receipt rather than relying on optional stored rows. */
        const first = await inventory.stock.transform(command);
        firstResults.push(first);
        if (backing === native) {
          expect(nativePublication).toHaveBeenCalledTimes(1);
          expect(await nativePublication.mock.results[0]?.value).toEqual({
            /** The native publication reports the revision used by the public receipt. */
            worldRevision: first.receipt.worldRevision,
            /** The original durable time is shared by the public receipt. */
            recordedAtEpochMs: first.receipt.recordedAtEpochMs,
            /** The native result retains the exact first public event. */
            event: first.event,
            /** This call publishes the original conversion before the explicit retry below. */
            replayed: false,
          });
          expect(canonicalBegin).not.toHaveBeenCalled();
        } else {
          expect(nativePublication).not.toHaveBeenCalled();
          expect(canonicalBegin).toHaveBeenCalledTimes(1);
          expect(canonicalBegin.mock.calls[0]?.[0].operationId).toBe(command.operationId);
        }
        /** An exact retry must leave the complete publication fence unchanged. */
        const beforeReplay = backing.readSegmentedStockHead();
        const replayed = await inventory.stock.transform(command);
        expect(replayed.replayed).toBe(true);
        expect(replayed.receipt).toEqual(first.receipt);
        expect(replayed.event).toEqual(first.event);
        expect(backing.readSegmentedStockHead()).toEqual(beforeReplay);
      } finally {
        nativePublication.mockRestore();
        canonicalBegin.mockRestore();
      }
    }
    expect(firstResults).toHaveLength(2);
    expect(firstResults[0]).toEqual(firstResults[1]);
    expect(await native.readWorld()).toEqual(await canonical.readWorld());
    expect((await native.readOperation("convert"))?.receipt).toEqual((await canonical.readOperation("convert"))?.receipt);
    expect((await native.readOperation("convert"))?.event).toEqual((await canonical.readOperation("convert"))?.event);
  });

  /** Overlapping lines are independent diagnostics over one physical pool, not a jointly allocated recipe. */
  it("previews two six-piece inputs against the same ten-piece position without publishing", async () => {
    const item = defineScalarInventoryItem({ itemId: "shared-input", revisionId: "shared-input-v1", axisId: "pieces", unit: "piece" });
    /** Distinct input identities intentionally select the same exact form and stock position. */
    const definition: InventoryTransformationDefinitionRevision = {
      /** Stable recipe identity used by discovery. */
      transformationId: "shared-input-recipe",
      /** Immutable recipe revision read by both preview routes. */
      revisionId: "shared-input-recipe-v1",
      /** Each six-piece requirement is checked independently against the same ten pieces. */
      inputs: [
        { lineId: "first-six", itemRevisionId: item.revisionId, amount: scalarInventoryMeasurements("pieces", parseQuantity("6", "piece")) },
        { lineId: "second-six", itemRevisionId: item.revisionId, amount: scalarInventoryMeasurements("pieces", parseQuantity("6", "piece")) },
      ],
      /** The preview reports this authored output without creating or allocating it. */
      outputs: [{ lineId: "output", itemRevisionId: item.revisionId, amount: scalarInventoryMeasurements("pieces", parseQuantity("12", "piece")) }],
    };
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
      transformationRevisions: [definition], activeTransformationRevisionIds: { [definition.transformationId]: definition.revisionId },
    });
    const storage = createInMemoryInventoryDurableStorage();
    const native = createTestInventory(storage, catalog);
    const canonical = createTestInventory(canonicalForwardingStorage(storage), catalog);
    await native.stock.receive({ operationId: "shared-input-stock", occurredAtEpochMs: time0,
      to: { itemId: item.itemId, placementNodeId: "shared-store" }, amount: stockAmount("10", "piece") });
    /** Both public routes must leave this complete publication fence and physical row unchanged. */
    const beforeHead = storage.readSegmentedStockHead();
    const beforeRows = await native.read.positions({ itemId: item.itemId });
    expect(beforeRows).toHaveLength(1);
    expect(beforeRows[0]?.measurements.primary.quantity).toEqual(parseQuantity("10", "piece"));
    const request = {
      /** Read the same immutable recipe on both routes. */
      transformationRevisionId: definition.revisionId,
      /** Deliberately overlap both independent input selections. */
      selectorsByInputLine: {
        "first-six": { itemId: item.itemId, placementNodeIds: ["empty-store", "shared-store"] },
        "second-six": { itemId: item.itemId, placementNodeIds: ["shared-store", "empty-store", "shared-store"] },
      },
    };
    /** An empty second selection remains insufficient even though the first line has ten pieces. */
    const unavailableRequest = { ...request, selectorsByInputLine: {
      ...request.selectorsByInputLine, "second-six": { itemId: item.itemId, placementNodeIds: ["empty-store"] },
    } };
    const nativePublication = vi.spyOn(storage, "commitSegmentedStockEvent");
    const canonicalBegin = vi.spyOn(storage, "begin");
    const expected = await canonical.transformations.plan(request);
    const expectedUnavailable = await canonical.transformations.plan(unavailableRequest);
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Native transformation preview requested the whole world."));
    /** Count actual backend queries over the same accepted physical reader. */
    const positionSegment = await storage.readPositionSegment();
    const queryPositions = vi.fn(positionSegment.queryPositions.bind(positionSegment));
    const positionReads = vi.spyOn(storage, "readPositionSegment").mockReturnValue({ ...positionSegment, queryPositions });
    try {
      const planned = await native.transformations.plan(request);
      expect(planned).toEqual(expected);
      expect(planned.worldRevision).toBe(beforeHead.worldRevision);
      expect(planned.applicable).toBe(true);
      expect(planned.inputs.map((input) => input.lineId)).toEqual(["first-six", "second-six"]);
      for (const input of planned.inputs) {
        expect(input.required).toEqual(scalarInventoryMeasurements("pieces", parseQuantity("6", "piece")));
        expect(input.available).toEqual(scalarInventoryMeasurements("pieces", parseQuantity("10", "piece")));
        expect(input.sufficient).toBe(true);
        expect(input.positions).toEqual(beforeRows);
      }
      expect(planned.outputs).toEqual(definition.outputs);
      /** Equivalent normalized selectors acquire their shared rows once. */
      const sharedSelectorQueries = queryPositions.mock.calls.map(([selector]) => selector);
      queryPositions.mockClear();
      const unavailable = await native.transformations.plan(unavailableRequest);
      /** A genuinely distinct empty selection still receives its own backend query. */
      const distinctSelectorQueries = queryPositions.mock.calls.map(([selector]) => selector);
      expect(unavailable).toEqual(expectedUnavailable);
      expect(unavailable.applicable).toBe(false);
      expect(unavailable.inputs[0]?.sufficient).toBe(true);
      expect(unavailable.inputs[1]?.sufficient).toBe(false);
      expect(unavailable.inputs[1]?.available).toEqual(scalarInventoryMeasurements("pieces", parseQuantity("0", "piece")));
      expect(unavailable.inputs[1]?.positions).toEqual([]);
      expect(storage.readSegmentedStockHead()).toEqual(beforeHead);
      expect(await native.read.positions({ itemId: item.itemId })).toEqual(beforeRows);
      expect(nativePublication).not.toHaveBeenCalled();
      expect(canonicalBegin).not.toHaveBeenCalled();
      expect(world).not.toHaveBeenCalled();
      /** Exact revision and placement constraints reach the backend in normalized form. */
      const sharedSelector = {
        itemId: item.itemId, itemRevisionIds: [item.revisionId],
        placementNodeIds: ["empty-store", "shared-store"],
        placement: { kind: "allowed", valueIds: ["empty-store", "shared-store"] },
      };
      expect(sharedSelectorQueries).toEqual([sharedSelector]);
      expect(distinctSelectorQueries).toHaveLength(2);
      expect(distinctSelectorQueries).toEqual(expect.arrayContaining([
        sharedSelector, {
          ...sharedSelector, placementNodeIds: ["empty-store"],
          placement: { kind: "allowed", valueIds: ["empty-store"] },
        },
      ]));
    } finally {
      positionReads.mockRestore();
      world.mockRestore(); nativePublication.mockRestore(); canonicalBegin.mockRestore();
    }
  });
});
