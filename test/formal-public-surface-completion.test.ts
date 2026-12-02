import { projectInventoryEvents } from "../src/projection.js";
import { describe, expect, it } from "vitest";
import {
  InventoryAllocationMethod,
  InventoryAuthorityMode,
  InventoryCompatibilityProjectionStatus,
  InventoryEventKind,
  InventoryDeficitPolicy,
  InventoryTraceabilityNodeKind,
  InventoryStockWhereaboutsState,
  createInventoryAuthorityControl,
  everythingInInventoryStockSelector,
  inventoryMeasuredAmountFromVector,
  inventoryMeasurement,
  inventoryMeasurementVector,
  inventoryPositionEffectiveUseByEpochMs,
  inventoryPositionIsExpiredAt,
  parseQuantity,
  readPublishedInventorySnapshot,
  stockAmount,
  subtractInventoryMeasurements,
} from "../src/index.js";
import {
  abandonInventoryCount,
  commitInventoryEvent,
  createInventoryReceiptEvent,
  createInventoryPackEvent,
  createInventoryUnpackEvent,
  createInventoryIndividualizeEvent,
  createInventoryDeindividualizeEvent,
  createInventoryReclassificationEvent,
  createInventoryReclassificationManyEvent,
  createInventoryDetachEvent,
  createInventoryPlaceEvent,
  createInventoryMarkMissingEvent,
  createInventoryScrapEvent,
  allocateInventoryReservation,
  emptyInventoryReservationBook,
  completeInventoryCount,
  createInventoryCompositionOpenEvent,
  createInventoryCorrectionEvent,
  createInventoryCountReconciliationPlan,
  createInventoryIssueManyEvent,
  createInventoryPlacementEvent,
  createInventoryLotMetadataEvent,
  inventoryPlacementNodesChildrenFirst,
  inventoryPlacementNodesChildrenFirstFromParents,
  createInventoryReservation,
  createInventoryScrapManyEvent,
  createInventoryTransferManyEvent,
  expireInventoryReservation,
  markInventoryReservationConsumed,
  observeInventoryCount,
  releaseInventoryReservation,
  startInventoryCount,
} from "../src/kernel.js";
import { inventoryMigrationProblem } from "../src/migrations-api.js";
import { createInMemoryInventoryDurableStorage } from "../src/storage-api.js";
import {
  createTestInventory,
  createTabletCatalog,
  loosePosition,
  TestInventoryAuthorityStore,
  time0,
  time1,
  time2,
  time3,
} from "./test-fixtures.js";

/** Machine-discovered direct/call-chain completion witness for every formerly unresolved API. */
export const FORMAL_IMPLEMENTATION_TRACE_IDS = [
  "TRACE-PUBLIC-SURFACE-CALLGRAPH-COMPLETION",
] as const;

/** Require a synchronous low-level validator to reject malformed public input with a deliberate Error. */
function expectMalformedInputRejected(action: () => unknown): void {
  let failure: unknown;
  try {
    action();
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  if (!(failure instanceof Error)) {
    throw new Error("Malformed-input validator did not throw an Error.");
  }
  expect(failure).not.toBeInstanceOf(TypeError);
  expect(failure.message.length).toBeGreaterThan(0);
}

/** Require an asynchronous façade validator to reject malformed input with a deliberate Error. */
async function expectMalformedAsyncInputRejected(
  action: () => Promise<unknown>
): Promise<void> {
  let failure: unknown;
  try {
    await action();
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  if (!(failure instanceof Error)) {
    throw new Error("Malformed-input façade did not reject with an Error.");
  }
  expect(failure).not.toBeInstanceOf(TypeError);
  expect(failure.message.length).toBeGreaterThan(0);
}

describe("remaining public implementation surfaces", () => {
  it("executes every previously indirect pure and low-level kernel entry", () => {
    const left = inventoryMeasurementVector(
      inventoryMeasurement("pieces", parseQuantity("4", "piece")),
      []
    );
    const right = inventoryMeasurementVector(
      inventoryMeasurement("pieces", parseQuantity("1", "piece")),
      []
    );
    expect(
      subtractInventoryMeasurements(left, right).primary.quantity.amountMinor
    ).toBe(3);
    expect(inventoryMeasuredAmountFromVector(left)).toEqual({
      kind: "measured",
      primaryValue: "4",
      primaryUnit: "piece",
      independent: [],
    });
    expect(everythingInInventoryStockSelector("item-a")).toEqual({
      itemId: "item-a",
    });
    expect(
      inventoryMigrationProblem(
        "Ambiguous row",
        { sourceType: "legacy", sourceId: "row-1" },
        "Resolve the unit"
      )
    ).toEqual(
      expect.objectContaining({
        message: "Ambiguous row",
        resolution: "Resolve the unit",
      })
    );

    // Exercise allocation with real physical stock and a typed retained claim.
    const allocationCatalog = createTabletCatalog();
    const allocationReceipt = createInventoryReceiptEvent({
      catalog: allocationCatalog,
      operationId: "surface-allocation-stock",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    const allocationProjection = projectInventoryEvents({
      catalog: allocationCatalog,
      deficitPolicy: InventoryDeficitPolicy.Reject,
      events: [commitInventoryEvent(allocationReceipt, time0, 1)],
    });
    const allocationEffect = allocationReceipt.stockEffects[0];
    if (allocationEffect === undefined) throw new Error("Receipt fixture lost its stock effect.");
    const allocationReservationId = "surface-allocation-claim";
    const createdAllocationClaim = createInventoryReservation({
      catalog: allocationCatalog,
      projection: allocationProjection,
      book: emptyInventoryReservationBook(),
      nowEpochMs: time1,
      reservation: {
        /** Durable identity of this real claim-creation operation. */
        operationId: "surface-allocation-reserve",
        /** Stable claim that the allocation helper will bind. */
        reservationId: allocationReservationId,
        /** Interpret the claim using the exact revision of the received store row. */
        itemRevisionId: allocationEffect.position.itemRevisionId,
        /** Limit the claim to that received item in its store placement. */
        selector: { itemId: allocationEffect.position.itemId, placementNodeIds: ["store"] },
        /** Reserve one of the two received pieces, leaving one piece unclaimed. */
        requested: parseQuantity("1", "piece"),
        /** Create the claim after the physical receipt. */
        createdAtEpochMs: time1,
      },
    });
    const allocationInput = {
      /** Frozen definitions governing the stock and its reservation axis. */
      catalog: allocationCatalog,
      /** Physical stock available to the first allocation. */
      projection: allocationProjection,
      /** Claim-creation book before any exact allocation has been recorded. */
      book: createdAllocationClaim.book,
      /** New durable identity for the binding operation, separate from claim creation. */
      operationId: "surface-allocation-bind",
      /** Existing claim whose physical binding is being assigned. */
      reservationId: allocationReservationId,
      /** Physical time of the allocation operation. */
      occurredAtEpochMs: time2,
      /** One exact position and quantity to bind to the claim. */
      allocations: [{ position: allocationEffect.position, quantity: parseQuantity("1", "piece") }],
    };
    const allocatedClaim = allocateInventoryReservation(allocationInput);
    // Replay describes the operation receipt; the following assertion checks the claim's allocation separately.
    expect(allocatedClaim.replayed).toBe(false);
    expect(allocatedClaim.reservation.allocations).toEqual(allocationInput.allocations);
    expect(allocatedClaim.book.operations[allocationInput.operationId]?.reservationId)
      .toBe(allocationReservationId);
    expect(createdAllocationClaim.reservation.allocations).toEqual([]);
    // The retry reads the allocation result's book, which now retains the binding operation.
    expect(allocateInventoryReservation({ ...allocationInput, book: allocatedClaim.book }))
      .toEqual({ ...allocatedClaim, replayed: true });

    // `as never` deliberately bypasses typed inputs to exercise runtime validators; this applies to the malformed-input blocks below.
    expectMalformedInputRejected(() => abandonInventoryCount({} as never));
    expectMalformedInputRejected(() => completeInventoryCount({} as never));
    expectMalformedInputRejected(() =>
      createInventoryCompositionOpenEvent({} as never)
    );
    expectMalformedInputRejected(() =>
      createInventoryCorrectionEvent({} as never)
    );
    expectMalformedInputRejected(() =>
      createInventoryCountReconciliationPlan({} as never)
    );
    expectMalformedInputRejected(() =>
      createInventoryIssueManyEvent({} as never)
    );
    expectMalformedInputRejected(() =>
      createInventoryPlacementEvent({} as never)
    );
    expectMalformedInputRejected(() =>
      createInventoryScrapManyEvent({} as never)
    );
    expectMalformedInputRejected(() =>
      createInventoryTransferManyEvent({} as never)
    );
    expectMalformedInputRejected(() => expireInventoryReservation({} as never));
    expectMalformedInputRejected(() =>
      markInventoryReservationConsumed({} as never)
    );
    expectMalformedInputRejected(() => observeInventoryCount({} as never));
    expectMalformedInputRejected(() =>
      releaseInventoryReservation({} as never)
    );
    expectMalformedInputRejected(() => startInventoryCount({} as never));
  });

  it("executes the remaining authority release and projection-status transitions", async () => {
    const authority = createInventoryAuthorityControl({
      store: new TestInventoryAuthorityStore(),
      namespaceId: "surface-completion:primary",
    });
    await authority.certifyAdapter({
      certificationDigest: "surface-completion-certification",
      certifiedAtEpochMs: time0,
    });
    const admitted = await authority.admitLegacyWriter({
      writerToken: "surface-writer",
      attemptToken: "surface-attempt",
    });
    expect(admitted.admittedLegacyWriter).toBe(true);
    const released = await authority.releaseLegacyWriter({
      writerToken: "surface-writer",
      attemptToken: "surface-attempt",
    });
    expect(released.activeLegacyWriters).toEqual([]);

    const activated = await authority.activateGreenfield({
      authorizationId: "surface-greenfield-authorization",
      certificationDigest: "surface-completion-certification",
      targetWorldRoot: "surface-empty-world-root",
      targetWorldRevision: 0,
      activatedAtEpochMs: time1,
    });
    expect(activated.mode).toBe(InventoryAuthorityMode.Authoritative);
    const failed = await authority.markCompatibilityProjectionFailed({
      worldRevision: 0,
      error: "Synthetic projection failure for direct public execution.",
    });
    expect(failed.compatibilityProjectionStatus).toBe(
      InventoryCompatibilityProjectionStatus.Failed,
    );
    const applied = await authority.markCompatibilityProjectionApplied({
      worldRevision: 0,
    });
    expect(applied.compatibilityProjectionStatus).toBe(
      InventoryCompatibilityProjectionStatus.Current,
    );
    expect(applied.compatibilityProjectionError).toBe("");
  });

  it("executes every remaining snapshot and point-read implementation", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const received = await inventory.stock.receive({
      operationId: "surface-snapshot-receipt",
      occurredAtEpochMs: time0,
      to: loosePosition("SURFACE-CONTAINER", {
        lotId: "SURFACE-LOT",
      }),
      amount: stockAmount("2", "piece"),
      lot: { expiresAtEpochMs: time3 },
      placementNode: { category: "tray" },
    });
    const snapshot = await readPublishedInventorySnapshot(storage, time2);
    expect(snapshot.positions({ itemId: "item-a" })).toHaveLength(1);
    expect(snapshot.whereabouts()).toEqual([]);
    expect(snapshot.whereaboutsHistory()).toEqual([]);
    expect(
      snapshot.availability(
        { itemId: "item-a", placementNodeIds: ["SURFACE-CONTAINER"] },
        time2
      ).revisions[0]?.onHand.primary.quantity.amountMinor
    ).toBe(2);
    expect(
      snapshot.planAllocation({
        selector: { itemId: "item-a", placementNodeIds: ["SURFACE-CONTAINER"] },
        amount: stockAmount("1", "piece"),
        method: InventoryAllocationMethod.Fifo,
        atEpochMs: time2,
      }).lines[0]?.allocatedPrimary.amountMinor
    ).toBe(1);
    expect(
      snapshot.placementNode("SURFACE-CONTAINER")?.definition.nodeId
    ).toBe("SURFACE-CONTAINER");
    expect(snapshot.placementNodes().map((row) => row.definition.nodeId)).toContain(
      "SURFACE-CONTAINER"
    );
    expect(snapshot.placementParent("SURFACE-CONTAINER")).toBeUndefined();
    expect(snapshot.placementChildren("SURFACE-CONTAINER")).toEqual([]);
    expect(snapshot.placementAncestry("SURFACE-CONTAINER")).toEqual([
      "SURFACE-CONTAINER",
    ]);
    expect(snapshot.lot("item-a", "SURFACE-LOT")?.definition.lotId).toBe(
      "SURFACE-LOT"
    );
    expect(snapshot.compositionRevisionsForItem("item-a")).toEqual([]);
    expect(snapshot.event(received.event.eventId)?.eventId).toBe(
      received.event.eventId
    );
    expect(snapshot.reservation("missing-reservation")).toBeUndefined();
    expect(snapshot.count("missing-count")).toBeUndefined();
    expect(snapshot.reservationFeasibility(time2).groups).toEqual([]);
    expectMalformedInputRejected(() => snapshot.collectionSummary({} as never));
    expectMalformedInputRejected(() => snapshot.fungibilitySummary({} as never));

    expect((await inventory.read.event(received.event.eventId))?.eventId).toBe(
      received.event.eventId
    );
    expect(
      await inventory.read.reservation("missing-reservation")
    ).toBeUndefined();
  });

  it("rebuilds typed package, serial and whereabouts facts from the public pure builders", () => {
    const catalog = createTabletCatalog();
    const source = loosePosition("store");
    const amount = stockAmount("1", "piece");
    const common = { catalog, occurredAtEpochMs: time1 };
    const events = [
      createInventoryReceiptEvent({ ...common, operationId: "pure-receive", to: source, amount: stockAmount("48", "piece") }),
      createInventoryPackEvent({ ...common, operationId: "pure-pack", from: source, packagingRevisionId: "item-a-box-24-v1", packageCount: 1 }),
      createInventoryUnpackEvent({ ...common, operationId: "pure-unpack", from: { ...source, packagingRevisionId: "item-a-box-24-v1" }, packageCount: 1 }),
      createInventoryIndividualizeEvent({ ...common, operationId: "pure-individualize", from: source, serialId: "one", amount }),
      createInventoryDeindividualizeEvent({ ...common, operationId: "pure-deindividualize", from: { ...source, serialId: "one" }, amount }),
      createInventoryReclassificationEvent({ ...common, operationId: "pure-own", from: source, to: { ...source, ownerId: "owner" }, amount }),
      createInventoryReclassificationManyEvent({ ...common, operationId: "pure-unown",
        consume: [{ from: { ...source, ownerId: "owner" }, amount }], produce: [{ to: source, amount }] }),
    ];
    const detached = createInventoryDetachEvent({ ...common, operationId: "pure-detach", from: source, amount: stockAmount("2", "piece") });
    const detachedPosition = detached.stockEffects.find((effect) => effect.measurementsDelta.primary.quantity.amountMinor > 0)?.position;
    if (detachedPosition === undefined) throw new Error("Missing detached stock position.");
    events.push(detached, createInventoryPlaceEvent({ ...common, operationId: "pure-place", from: detachedPosition, into: "room", amount: stockAmount("2", "piece") }));
    const missing = createInventoryMarkMissingEvent({ ...common, operationId: "pure-missing", from: loosePosition("room"), amount });
    const missingPosition = missing.stockEffects.find((effect) => effect.measurementsDelta.primary.quantity.amountMinor > 0)?.position;
    if (missingPosition === undefined) throw new Error("Missing unresolved stock position.");
    events.push(missing, createInventoryScrapEvent({ ...common, operationId: "pure-scrap", from: missingPosition, amount, reason: "Confirmed destruction" }));
    const committed = events.map((event, index) => commitInventoryEvent(event, time2, index + 1));
    /** Inspect the detached publication before Place can erase its whereabouts evidence. */
    const beforePlace = projectInventoryEvents({ catalog, deficitPolicy: InventoryDeficitPolicy.Reject, events: committed.slice(0, 8) });
    /** Keep only live detached stock so stale zero balances cannot satisfy the state assertion. */
    const detachedStock = Object.values(beforePlace.positions).filter((position) =>
      position.key.whereaboutsState === InventoryStockWhereaboutsState.Detached &&
      position.measurements.primary.quantity.amountMinor !== 0);
    expect(detachedStock).toHaveLength(1);
    expect(detachedStock[0]?.key).toEqual({
      itemId: "item-a", itemRevisionId: "item-a-v2",
      whereaboutsId: "inventory:whereabouts:pure-detach",
      whereaboutsState: InventoryStockWhereaboutsState.Detached, lastPlacementNodeId: "store",
      detachedAtEpochMs: time1,
    });
    expect(detachedStock[0]?.key.placementNodeId).toBeUndefined();
    expect(detachedStock[0]?.measurements.primary.quantity).toEqual(parseQuantity("2", "piece"));
    /** Inspect the published Missing state before the following scrap can consume it. */
    const beforeScrap = projectInventoryEvents({ catalog, deficitPolicy: InventoryDeficitPolicy.Reject, events: committed.slice(0, -1) });
    /** Select the unresolved live row before Scrap can remove the lifecycle evidence. */
    const missingStock = Object.values(beforeScrap.positions).filter((position) =>
      position.key.whereaboutsState === InventoryStockWhereaboutsState.Missing &&
      position.measurements.primary.quantity.amountMinor !== 0);
    expect(missingStock).toHaveLength(1);
    expect(missingStock[0]?.key).toEqual({
      /** Stable item carried through the authored whereabouts transition. */
      itemId: "item-a",
      /** Exact active revision used by the fixture's physical events. */
      itemRevisionId: "item-a-v2",
      /** Cohort created by the authored MarkMissing operation. */
      whereaboutsId: "inventory:whereabouts:pure-missing",
      /** The row is unresolved Missing stock before Scrap. */
      whereaboutsState: InventoryStockWhereaboutsState.Missing,
      /** MarkMissing loses track of stock placed in the room. */
      lastPlacementNodeId: "room",
      /** Leaving known placement establishes the departure time. */
      detachedAtEpochMs: time1,
      /** The same authored operation records when stock became missing. */
      missingAtEpochMs: time1,
    });
    expect(missingStock[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
    /** Exact source identity stays independent of the builders whose reversible effects are under test. */
    const sourceKey = { ...source, itemRevisionId: "item-a-v2" };
    /** Check exact units and decimal scales on both sides so paired effects cannot cancel in the final balance. */
    const intermediatePositions = [
      [2, [[sourceKey, parseQuantity("24", "piece")], [{ ...sourceKey, packagingRevisionId: "item-a-box-24-v1" }, parseQuantity("24", "piece")]]],
      [3, [[sourceKey, parseQuantity("48", "piece")]]],
      [4, [[sourceKey, parseQuantity("47", "piece")], [{ ...sourceKey, serialId: "one" }, parseQuantity("1", "piece")]]],
      [5, [[sourceKey, parseQuantity("48", "piece")]]],
      [6, [[sourceKey, parseQuantity("47", "piece")], [{ ...sourceKey, ownerId: "owner" }, parseQuantity("1", "piece")]]],
      [7, [[sourceKey, parseQuantity("48", "piece")]]],
    ] as const;
    for (const [length, expected] of intermediatePositions) {
      const intermediate = projectInventoryEvents({ catalog, deficitPolicy: InventoryDeficitPolicy.Reject, events: committed.slice(0, length) });
      const positions = Object.values(intermediate.positions).filter((position) => position.measurements.primary.quantity.amountMinor !== 0);
      expect(positions).toHaveLength(expected.length);
      expect(positions.map((position) => [position.key, position.measurements.primary.quantity]))
        .toEqual(expect.arrayContaining([...expected]));
    }
    const projection = projectInventoryEvents({ catalog, deficitPolicy: InventoryDeficitPolicy.Reject, events: committed });
    /** Final live balances must retain every stock identity dimension after Place and Scrap. */
    const livePositions = Object.values(projection.positions)
      .filter((position) => position.measurements.primary.quantity.amountMinor !== 0);
    expect(livePositions).toHaveLength(2);
    expect(livePositions.map((position) => [position.key, position.measurements.primary.quantity]))
      .toEqual(expect.arrayContaining([
        [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "room" }, parseQuantity("1", "piece")],
        [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "store" }, parseQuantity("46", "piece")],
      ]));
    expect(projection.lastRecordSequence).toBe(events.length);
  });

  it("retains zero-stock lot metadata and the earliest inclusive position expiry", () => {
    const catalog = createTabletCatalog();
    const common = { catalog, occurredAtEpochMs: time0 };
    const laterLot = createInventoryLotMetadataEvent({
      ...common, operationId: "surface-later-lot", itemId: "item-a", lotId: "later",
      lot: { expiresAtEpochMs: time3 },
    });
    const earlierLot = createInventoryLotMetadataEvent({
      ...common, operationId: "surface-earlier-lot", itemId: "item-a", lotId: "earlier",
      lot: { expiresAtEpochMs: time0 + 1 },
    });
    expect(laterLot.kind).toBe(InventoryEventKind.LotMetadata);
    expect(laterLot.stockEffects).toEqual([]);
    expect(laterLot.lotDefinitions).toEqual([
      { itemId: "item-a", lotId: "later", expiresAtEpochMs: time3 },
    ]);
    const placement = createInventoryPlacementEvent({
      ...common, operationId: "surface-expiry-parent", nodeId: "carrier", toParentNodeId: "room",
      node: { useByEpochMs: time2 }, parent: { useByEpochMs: time1 },
    });
    const laterReceipt = createInventoryReceiptEvent({
      ...common, operationId: "surface-later-receipt",
      to: loosePosition("carrier", { lotId: "later" }), amount: stockAmount("1", "piece"),
    });
    const earlierReceipt = createInventoryReceiptEvent({
      ...common, operationId: "surface-earlier-receipt",
      to: loosePosition("carrier", { lotId: "earlier" }), amount: stockAmount("1", "piece"),
    });
    /** Rebuild a real retained projection; metadata assertions contribute no physical stock. */
    const events = [laterLot, earlierLot, placement, laterReceipt, earlierReceipt];
    const projection = projectInventoryEvents({
      catalog, deficitPolicy: InventoryDeficitPolicy.Reject,
      events: events.map((event, index) => commitInventoryEvent(event, time3, index + 1)),
    });
    const laterPosition = laterReceipt.stockEffects[0]?.position;
    const earlierPosition = earlierReceipt.stockEffects[0]?.position;
    if (laterPosition === undefined || earlierPosition === undefined) throw new Error("Expiry fixture lost its receipt positions.");
    const before = structuredClone(projection);
    expect(inventoryPositionEffectiveUseByEpochMs(projection, laterPosition)).toBe(time1);
    expect(inventoryPositionEffectiveUseByEpochMs(projection, earlierPosition)).toBe(time0 + 1);
    expect(inventoryPositionIsExpiredAt(projection, laterPosition, time1 - 1)).toBe(false);
    expect(inventoryPositionIsExpiredAt(projection, laterPosition, time1)).toBe(true);
    expect(inventoryPositionIsExpiredAt(projection, earlierPosition, time0 + 1)).toBe(true);
    /** Both retained receipt rows contain one whole piece, including unit and decimal scale. */
    expect(Object.values(projection.positions).map((position) => position.measurements.primary.quantity))
      .toEqual([parseQuantity("1", "piece"), parseQuantity("1", "piece")]);
    expect(projection).toEqual(before);
  });

  it("orders selected nodes child-first through canonical and exact-parent readers", () => {
    const catalog = createTabletCatalog();
    const common = { catalog, occurredAtEpochMs: time0 };
    const events = [
      createInventoryPlacementEvent({ ...common, operationId: "surface-order-child",
        nodeId: "child", toParentNodeId: "parent", node: {}, parent: {} }),
      createInventoryPlacementEvent({ ...common, operationId: "surface-order-grandchild",
        nodeId: "grandchild", toParentNodeId: "child", node: {} }),
      createInventoryPlacementEvent({ ...common, operationId: "surface-order-unrelated",
        nodeId: "unrelated", toParentNodeId: "standalone", node: {}, parent: {} }),
    ];
    const projection = projectInventoryEvents({
      catalog, deficitPolicy: InventoryDeficitPolicy.Reject,
      events: events.map((event, index) => commitInventoryEvent(event, time1, index + 1)),
    });
    const nodeIds = ["parent", "grandchild", "standalone", "child"];
    const originalNodeIds = [...nodeIds];
    const before = structuredClone(projection.placement);
    const expected = ["grandchild", "child", "parent", "standalone"];
    expect(inventoryPlacementNodesChildrenFirst({ state: projection.placement, nodeIds })).toEqual(expected);
    /** Only selected direct parents may be read; unrelated topology is outside the ordering input. */
    const parentReads: string[] = [];
    expect(inventoryPlacementNodesChildrenFirstFromParents({
      nodeIds,
      /** Supply the same retained direct edges without handing over the complete forest. */
      parentNodeId: (nodeId) => {
        parentReads.push(nodeId);
        return projection.placement.relationByNodeId[nodeId]?.parentNodeId;
      },
    })).toEqual(expected);
    expect(parentReads.sort()).toEqual([...nodeIds].sort());
    expect(nodeIds).toEqual(originalNodeIds);
    expect(projection.placement).toEqual(before);
  });

  it("rejects empty physical batch declarations without publishing a fact", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const before = storage.readSegmentedStockHead();
    await expect(inventory.stock.issueMany({ operationId: "empty-issue", occurredAtEpochMs: time0, lines: [] }))
      .rejects.toThrow("Inventory issue needs at least one physical line.");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(await storage.readOperation("empty-issue")).toBeUndefined();
    await expect(inventory.stock.transferMany({ operationId: "empty-transfer", occurredAtEpochMs: time0, lines: [] }))
      .rejects.toThrow("Inventory transfer needs at least one physical line.");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(await storage.readOperation("empty-transfer")).toBeUndefined();
    await expect(inventory.stock.scrapMany({ operationId: "empty-scrap", occurredAtEpochMs: time0, reason: "Empty destruction report", lines: [] }))
      .rejects.toThrow("Inventory scrap needs at least one physical line.");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(await storage.readOperation("empty-scrap")).toBeUndefined();
    expect((await inventory.read.world()).revision).toBe(0);
  });
});
