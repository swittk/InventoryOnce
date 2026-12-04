import { describe, expect, it, vi } from "vitest";
import { createInventoryOnce, InventoryDeficitPolicy, InventoryEventKind, negateInventoryMeasurements, packageAmount, parseQuantity, scalarInventoryMeasurements, stockAmount } from "../src/index.js";
import { createInMemoryInventoryDurableStorage, InMemoryInventorySegmentedPlacementStore, InventoryDurableOperationState } from "../src/storage-api.js";
import { canonicalForwardingStorage, createTabletCatalog, createTestInventory, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

describe("indexed placement subtree contents", () => {
  it.each([1, 32])("keeps staged independent contents moves outside source ancestry at depth %s", async (depth) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    for (let index = 1; index <= depth; index += 1) {
      await inventory.placement.move({
        /** Each real source ancestor has its own public placement fact. */
        operationId: "source-path-" + index,
        /** Build the existing forest before moving its contents. */
        occurredAtEpochMs: time0,
        /** The last node becomes the deeply nested contents source. */
        nodeId: "source-node-" + index,
        /** Preserve the earlier source ancestry throughout the tested move. */
        into: "source-node-" + (index - 1),
      });
    }
    const source = "source-node-" + depth;
    for (const child of ["child-a", "child-b"]) await inventory.placement.move({
      /** Seed two independent siblings without embodied stock. */
      operationId: "seed-" + child,
      /** Both direct edges precede the composite move. */
      occurredAtEpochMs: time0,
      /** The child is selected only through its exact source edge. */
      nodeId: child,
      /** Its former source may have any allowed ancestry depth. */
      into: source,
    });
    await inventory.placement.move({
      /** A genuine descendant verifies that contents movement changes only direct sibling edges. */
      operationId: "seed-grandchild",
      /** Create the descendant before capturing the move. */
      occurredAtEpochMs: time0,
      /** This descendant must remain attached to child-a. */
      nodeId: "grandchild",
      /** Preserve the child's own subtree. */
      into: "child-a",
    });
    const command = {
      /** Retain one native staged operation through interruption and exact replay. */
      operationId: "move-independent-contents",
      /** The move follows every seeded edge. */
      occurredAtEpochMs: time1,
      /** Select only this node's immediate contents. */
      nodeId: source,
      /** The destination is a separate root, outside all source ancestry. */
      into: "destination",
    };
    const before = storage.readSegmentedStockHead();
    const parents = vi.spyOn(InMemoryInventorySegmentedPlacementStore.prototype, "parentNodeId");
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Independent contents move read the world."));
    const complete = vi.spyOn(storage, "complete").mockRejectedValueOnce(new Error("interrupt frozen contents publication"));
    try {
      await expect(inventory.placement.moveContents(command)).rejects.toThrow("interrupt frozen contents publication");
      const applying = await storage.readOperation(command.operationId);
      expect(applying?.state).toBe(InventoryDurableOperationState.Applying);
      expect(applying?.segmentedPlan?.embodiment?.placementChanges).toEqual([
        { nodeId: "child-a", fromParentNodeId: source, toParentNodeId: "destination" },
        { nodeId: "child-b", fromParentNodeId: source, toParentNodeId: "destination" },
      ]);
      expect(storage.readSegmentedStockHead()).toEqual(before);
      /** Preserve planning work before the independent publication diagnostics, then measure retry separately. */
      const planningParentReads = parents.mock.calls.slice();
      const unpublishedPlacement = storage.readPlacementSegment();
      expect(await unpublishedPlacement.parentNodeId("child-a")).toBe(source);
      expect(await unpublishedPlacement.parentNodeId("child-b")).toBe(source);
      parents.mockClear();
      const moved = await inventory.placement.moveContents(command);
      expect(moved.replayed).toBe(true);
      expect(moved.receipt.worldRevision).toBe(before.worldRevision + 1);
      expect(moved.event.placementChanges).toEqual(applying?.segmentedPlan?.embodiment?.placementChanges);
      expect(storage.readSegmentedStockHead()).toEqual({
        ...before, worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1,
      });
      for (const [nodeId] of [...planningParentReads, ...parents.mock.calls]) expect(nodeId.startsWith("source-node-")).toBe(false);
      const placement = storage.readPlacementSegment();
      expect(await placement.parentNodeId("child-a")).toBe("destination");
      expect(await placement.parentNodeId("child-b")).toBe("destination");
      expect(await placement.parentNodeId("grandchild")).toBe("child-a");
      expect(await placement.parentNodeId(source)).toBe("source-node-" + (depth - 1));
      expect(world).not.toHaveBeenCalled();
    } finally {
      complete.mockRestore();
      parents.mockRestore();
      world.mockRestore();
    }
  });

  it.each([false, true])("rejects Record-policy shortages at a retired carrier (canonical=%s)", /** Ordinary retirement must also exclude a newly recorded negative stock row. */ async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, undefined, undefined, InventoryDeficitPolicy.Record);
    await inventory.stock.receive({
      /** Establish the actual serialized resource before defining its storage role. */
      operationId: "retired-shortage-carrier",
      /** The resource arrives before its declaration and retirement. */
      occurredAtEpochMs: time0,
      /** Keep the embodied resource outside its own empty node. */
      to: loosePosition("store", { serialId: "RETIRED-CARRIER" }),
      /** Exactly one serialized piece owns this carrier. */
      amount: stockAmount("1", "piece"),
    });
    await inventory.placement.define({
      /** Declare the carrier through the ordinary public producer. */
      operationId: "retired-shortage-definition",
      /** The declaration follows the physical receipt. */
      occurredAtEpochMs: time1,
      /** Later debt must not create contents at this retired node. */
      nodeId: "RETIRED-NODE",
      /** A live accepting carrier is retired by consuming its genuine resource. */
      placementNode: {
        /** Stock would have been admissible before retirement. */
        acceptsPlacement: true,
        /** Bind the real serialized resource without fabricating projection metadata. */
        embodiedBy: { itemId: "item-a", serialId: "RETIRED-CARRIER" },
      },
    });
    const retired = await inventory.stock.issue({
      /** This successful public issue owns the actual retirement fact. */
      operationId: "retire-shortage-carrier",
      /** Retirement follows declaration while the carrier remains empty. */
      occurredAtEpochMs: time2,
      /** Consume the serialized carrier from its real parent location. */
      from: loosePosition("store", { serialId: "RETIRED-CARRIER" }),
      /** Remove the entire one-piece resource. */
      amount: stockAmount("1", "piece"),
    });
    const beforeNode = await inventory.read.placementNode("RETIRED-NODE");
    expect(beforeNode?.retiredByEventId).toBe(retired.event.eventId);
    const beforeRows = await inventory.read.positions({ itemId: "item-a" });
    expect(beforeRows).toEqual([]);
    const beforeHead = backing.readSegmentedStockHead();
    /** Observe the indexed rejection before a world read could rebuild a partial stock publication. */
    const world = vi.spyOn(backing, "readWorld");
    if (!canonical) world.mockRejectedValue(new Error("Retired-node issue requested the complete world."));
    try {
      await expect(inventory.stock.issue({
        /** This fresh command must fail without retaining an operation or stock debit. */
        operationId: "retired-shortage-debit",
        /** The attempted shortage occurs after genuine public retirement. */
        occurredAtEpochMs: time3,
        /** No serial is supplied: Record would otherwise create a fresh loose debt bucket. */
        from: loosePosition("RETIRED-NODE"),
        /** An empty source would become minus one piece if admitted. */
        amount: stockAmount("1", "piece"),
      })).rejects.toThrow("Retired placement node 'RETIRED-NODE' cannot receive stock.");
      expect(backing.readSegmentedStockHead()).toEqual(beforeHead);
      expect(await inventory.read.positions({ itemId: "item-a" })).toEqual(beforeRows);
      expect(await inventory.read.placementNode("RETIRED-NODE")).toEqual(beforeNode);
      expect(await backing.readOperation("retired-shortage-debit")).toBeUndefined();
      if (canonical) expect(world).toHaveBeenCalled();
      else expect(world).not.toHaveBeenCalled();
    } finally {
      world.mockRestore();
    }
  });

  it("records all four subtree dispositions without world reads or catalogue enumeration", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const clock = { /** Record all physical actions at one known authority time. */ nowEpochMs: vi.fn(() => time3) };
    const configured = createTestInventory(storage, undefined, clock);
    /** Status reclassification must preserve both independent ownership and custody identities. */
    const dimensions = {
      /** Party that owns the selected stock before and after its status changes. */
      ownerId: "owner",
      /** Party that holds the stock physically, independently of its owner and status. */
      custodianId: "custodian",
    };
    await configured.stock.receiveMany({
      operationId: "subtree-stock", occurredAtEpochMs: time0,
      lines: [
        { to: loosePosition("TRAY", { ...dimensions, lotId: "ROOT" }), amount: stockAmount("2", "piece") },
        { to: loosePosition("INNER", { ...dimensions, lotId: "CHILD", packagingRevisionId: "item-a-box-20-v1" }), amount: packageAmount(1, "item-a-box-20-v1") },
        { to: loosePosition("SCRAP", { ...dimensions, lotId: "DESTROYED", statusId: "damaged" }), amount: stockAmount("3", "piece") },
        {
          /** A distinct stocked descendant must be destroyed by the same subtree operation. */
          to: loosePosition("SCRAP-INNER", { ...dimensions, lotId: "DESTROYED-CHILD", statusId: "damaged" }),
          /** Its different exact quantity detects a direct-only or duplicated-root debit. */
          amount: stockAmount("5", "piece"),
        },
        { to: loosePosition("ELSEWHERE", { ownerId: "outside-owner", custodianId: "outside-custodian", lotId: "OUTSIDE" }), amount: stockAmount("7", "piece") },
      ],
    });
    await configured.placement.move({ operationId: "inner-in-middle", occurredAtEpochMs: time0, nodeId: "INNER", into: "MIDDLE" });
    await configured.placement.move({ operationId: "middle-in-tray", occurredAtEpochMs: time0, nodeId: "MIDDLE", into: "TRAY" });
    await configured.placement.move({
      /** Seed a real descendant edge for the scrap subtree. */
      operationId: "inner-in-scrap",
      /** Place the stocked descendant before the disposition cut. */
      occurredAtEpochMs: time0,
      /** This child holds a separate physical lot and amount. */
      nodeId: "SCRAP-INNER",
      /** The scrap command addresses this parent, not the child directly. */
      into: "SCRAP",
    });
    const selector = { itemId: "item-a", withinPlacementNodeIds: ["TRAY"] };
    const selected = await configured.read.positions(selector);
    expect(selected).toHaveLength(2);
    const rootPosition = selected.find(/** Keep an exact claim on the ordinary loose row. */ (position) => position.key.placementNodeId === "TRAY");
    if (rootPosition === undefined) throw new Error("Subtree fixture lost its root stock row.");
    await configured.reservations.reserve({
      operationId: "subtree-reserve", reservationId: "retained-claim", itemRevisionId: rootPosition.key.itemRevisionId,
      selector: { itemId: "item-a", placementNodeIds: ["TRAY"] }, requested: parseQuantity("2", "piece"), createdAtEpochMs: time1,
    });
    await configured.reservations.allocate({
      operationId: "subtree-allocate", reservationId: "retained-claim", occurredAtEpochMs: time1,
      allocations: [{ position: rootPosition.key, quantity: parseQuantity("2", "piece") }],
    });
    const claim = await configured.read.reservation("retained-claim");
    expect(claim?.allocations).toHaveLength(1);
    const outsideSelector = { itemId: "item-a", placementNodeIds: ["ELSEWHERE"] };
    const outside = await configured.read.positions(outsideSelector);
    expect(outside).toEqual([{
      key: { ...loosePosition("ELSEWHERE", { ownerId: "outside-owner", custodianId: "outside-custodian", lotId: "OUTSIDE" }), itemRevisionId: "item-a-v2" },
      measurements: scalarInventoryMeasurements("pieces", parseQuantity("7", "piece")),
    }]);
    const scrapSelector = {
      /** Select the same item in both independently stocked nodes. */
      itemId: "item-a",
      /** Inspect the complete physical subtree after scrap, including its descendant. */
      withinPlacementNodeIds: ["SCRAP"],
    };
    const scrapRows = await configured.read.positions(scrapSelector);
    expect(scrapRows).toHaveLength(2);
    /** Pin the independently authored seed balances before later debit expectations reuse these rows. */
    expect(scrapRows).toEqual(expect.arrayContaining([
      {
        key: { ...loosePosition("SCRAP", { ...dimensions, lotId: "DESTROYED", statusId: "damaged" }), itemRevisionId: "item-a-v2" },
        measurements: scalarInventoryMeasurements("pieces", parseQuantity("3", "piece")),
      },
      {
        key: { ...loosePosition("SCRAP-INNER", { ...dimensions, lotId: "DESTROYED-CHILD", statusId: "damaged" }), itemRevisionId: "item-a-v2" },
        measurements: scalarInventoryMeasurements("pieces", parseQuantity("5", "piece")),
      },
    ]));
    const before = storage.readSegmentedStockHead();
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Subtree disposition read the complete world."));
    const catalogue = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(() => { throw new Error("Subtree disposition enumerated catalogue definitions."); });
    const inventory = createInventoryOnce({ storage, clock });
    const statusCommand = {
      /** Durable identity shared by the original status change and its exact retry. */
      operationId: "subtree-status",
      /** Physical time at which the selected contents changed status. */
      occurredAtEpochMs: time2,
      /** Include direct and nested contents of this placement subtree. */
      nodeId: "TRAY",
      /** Apply this status while preserving every other stock dimension. */
      toStatusId: "quarantine",
      /** Retain the domain reason for the physical disposition. */
      reason: "Physical inspection.",
    };
    const changed = await inventory.placement.changeContentsStatus(statusCommand);
    expect(changed.event.kind).toBe(InventoryEventKind.Reclassification);
    expect(changed.event.stockEffects).toHaveLength(selected.length * 2);
    for (const position of selected) {
      /** Both recorded legs preserve exact measurements and the retained one-package evidence. */
      const evidence = {
        /** The status change does not change any physical quantity axis. */
        transactedMeasurements: position.measurements,
        ...(position.key.packagingRevisionId === undefined ? {} : {
          /** Preserve the exact package identity of the selected stock row. */
          packagingRevisionId: position.key.packagingRevisionId,
          /** The nested fixture carries one complete package. */
          packageCount: "1",
        }),
      };
      expect(changed.event.stockEffects).toContainEqual({
        /** Debit the original frozen item form. */
        itemRevisionId: position.key.itemRevisionId,
        /** Remove the complete original status-free physical identity. */
        position: position.key,
        /** Debit every measured axis of this exact row. */
        measurementsDelta: negateInventoryMeasurements(position.measurements),
        /** Retain exact transaction and package evidence on the debit. */
        evidence,
      });
      expect(changed.event.stockEffects).toContainEqual({
        /** Credit the same immutable item form. */
        itemRevisionId: position.key.itemRevisionId,
        /** Add only the requested status to the original physical identity. */
        position: { ...position.key, statusId: "quarantine" },
        /** Preserve every measured axis on the status-bearing row. */
        measurementsDelta: position.measurements,
        /** Retain the same transaction and package evidence on the credit. */
        evidence,
      });
    }
    const quarantined = await inventory.read.positions(selector);
    expect(quarantined.map(/** Compare every preserved physical dimension after adding status. */ (position) => position.key)).toEqual(
      selected.map(/** Only status changes on each exact retained row. */ (position) => ({ ...position.key, statusId: "quarantine" })),
    );
    expect(quarantined.map(/** Exact measured stock remains conserved. */ (position) => position.measurements)).toEqual(
      selected.map(/** Retain original package and loose measurement vectors. */ (position) => position.measurements),
    );
    expect(await inventory.read.reservation("retained-claim")).toEqual(claim);
    const clearCommand = {
      /** Durable identity of the status-clearing publication and its retry. */
      operationId: "subtree-clear",
      /** Physical time at which the retained status is removed. */
      occurredAtEpochMs: time2,
      /** Clear status throughout the same selected placement subtree. */
      nodeId: "TRAY",
    };
    const cleared = await inventory.placement.clearContentsStatus(clearCommand);
    expect(cleared.event.kind).toBe(InventoryEventKind.Reclassification);
    expect(cleared.event.stockEffects).toHaveLength(selected.length * 2);
    for (const position of selected) {
      /** Both legs retain the exact measured amount and the fixture's one-package evidence. */
      const evidence = {
        /** Original positive amount used by this disposition. */
        transactedMeasurements: position.measurements,
        /** Loose stock carries only transaction measurements; packaged stock also carries its revision and count. */
        ...(position.key.packagingRevisionId === undefined ? {} : {
          /** Retain the exact package definition carried by this row. */
          packagingRevisionId: position.key.packagingRevisionId,
          /** The nested fixture contains one complete package. */
          packageCount: "1",
        }),
      };
      expect(cleared.event.stockEffects).toContainEqual({
        /** Interpret the source using its frozen item revision. */
        itemRevisionId: position.key.itemRevisionId,
        /** Consume the complete quarantined form of this exact retained row. */
        position: { ...position.key, statusId: "quarantine" },
        /** Reverse every measurement axis on the status-bearing source. */
        measurementsDelta: negateInventoryMeasurements(position.measurements),
        /** Preserve the amount evidence on the consumed status-bearing row. */
        evidence,
      });
      expect(cleared.event.stockEffects).toContainEqual({
        /** Keep the destination on the same frozen item revision. */
        itemRevisionId: position.key.itemRevisionId,
        /** Restore the original status-free key without changing other dimensions. */
        position: position.key,
        /** Preserve the complete measured amount on the restored row. */
        measurementsDelta: position.measurements,
        /** Preserve the same evidence on the restored stock. */
        evidence,
      });
    }
    expect(await inventory.read.positions(selector)).toEqual(selected);
    const issueCommand = {
      /** Durable identity of the issue and its retained retry. */
      operationId: "subtree-issue",
      /** Physical time at which the selected contents leave inventory. */
      occurredAtEpochMs: time2,
      /** Issue the current direct and nested contents of this subtree. */
      nodeId: "TRAY",
      /** Retain the recipient of the issued stock. */
      destinationPartyId: "patient",
    };
    const issued = await inventory.placement.issueContents(issueCommand);
    expect(issued.event.kind).toBe(InventoryEventKind.Issue);
    expect(issued.event.destinationPartyId).toBe("patient");
    expect(issued.event.stockEffects).toHaveLength(2);
    for (const position of selected) {
      const effect = issued.event.stockEffects.find(/** Match the full row consumed at this unique selected node. */ (candidate) => candidate.position.placementNodeId === position.key.placementNodeId);
      expect(effect?.position).toEqual(position.key);
      expect(effect?.measurementsDelta).toEqual(negateInventoryMeasurements(position.measurements));
    }
    expect(await inventory.read.positions(selector)).toEqual([]);
    const scrapCommand = {
      /** Durable identity of the scrap and its retained retry. */
      operationId: "subtree-scrap",
      /** Physical time at which these contents are destroyed. */
      occurredAtEpochMs: time2,
      /** Limit destruction to this separate placement subtree. */
      nodeId: "SCRAP",
      /** Retain why the physical stock was destroyed. */
      reason: "Physical contents destroyed.",
    };
    const scrapped = await inventory.placement.scrapContents(scrapCommand);
    expect(scrapped.event.kind).toBe(InventoryEventKind.Scrap);
    expect(scrapped.event.stockEffects).toHaveLength(2);
    expect(scrapped.event.stockEffects).toEqual(expect.arrayContaining(scrapRows.map(
      /** Each exact physical row contributes its own complete negative measurement vector. */
      (position) => expect.objectContaining({
        /** Preserve the direct node, lot, status and independent ownership dimensions. */
        position: position.key,
        /** Destroy exactly the known pre-scrap quantity at this node. */
        measurementsDelta: negateInventoryMeasurements(position.measurements),
      }),
    )));
    expect(await inventory.read.positions(scrapSelector)).toEqual([]);
    expect(await inventory.read.positions(outsideSelector)).toEqual(outside);
    expect(await inventory.read.reservation("retained-claim")).toEqual(claim);
    for (const [index, result] of [changed, cleared, issued, scrapped].entries()) {
      expect(result.receipt.worldRevision).toBe(before.worldRevision + index + 1);
      expect(result.event.recordSequence).toBe(before.recordSequence + index + 1);
    }
    const completed = storage.readSegmentedStockHead();
    expect(completed).toMatchObject({ worldRevision: before.worldRevision + 4, recordSequence: before.recordSequence + 4 });
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => { throw new Error("Subtree retry read a mutable head."); });
    clock.nowEpochMs.mockClear();
    const fresh = createInventoryOnce({ storage, clock });
    expect(await fresh.placement.changeContentsStatus(statusCommand)).toEqual({ ...changed, replayed: true });
    expect(await fresh.placement.clearContentsStatus(clearCommand)).toEqual({ ...cleared, replayed: true });
    expect(await fresh.placement.issueContents(issueCommand)).toEqual({ ...issued, replayed: true });
    expect(await fresh.placement.scrapContents(scrapCommand)).toEqual({ ...scrapped, replayed: true });
    await expect(fresh.placement.changeContentsStatus({ ...statusCommand, toStatusId: "different" })).rejects.toThrow("changed intent");
    expect(head).not.toHaveBeenCalled();
    expect(clock.nowEpochMs).not.toHaveBeenCalled();
    head.mockRestore();
    expect(storage.readSegmentedStockHead()).toEqual(completed);
    expect(world).not.toHaveBeenCalled();
    expect(catalogue).not.toHaveBeenCalled();
  });

  it("replans complete current contents after a real selected-stock publication wins the first head", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const clock = { /** Keep competing publications at the same valid record cut. */ nowEpochMs: vi.fn(() => time3) };
    const catalog = createTabletCatalog();
    const configured = createTestInventory(storage, catalog, clock);
    const from = loosePosition("CHILD", { lotId: "CONTENDED", ownerId: "owner", custodianId: "custodian" });
    await configured.stock.receiveMany({ operationId: "race-stock", occurredAtEpochMs: time0, lines: [
      { to: from, amount: stockAmount("2", "piece") },
      { to: loosePosition("OUTSIDE"), amount: stockAmount("4", "piece") },
    ] });
    await configured.placement.move({ operationId: "race-child", occurredAtEpochMs: time0, nodeId: "CHILD", into: "TRAY" });
    const outsideSelector = { itemId: "item-a", placementNodeIds: ["OUTSIDE"] };
    const outside = await configured.read.positions(outsideSelector);
    expect(outside).toEqual([{
      key: { ...loosePosition("OUTSIDE"), itemRevisionId: "item-a-v2" },
      measurements: scalarInventoryMeasurements("pieces", parseQuantity("4", "piece")),
    }]);
    const before = storage.readSegmentedStockHead();
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Contended subtree read the complete world."));
    const catalogue = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(() => { throw new Error("Contended subtree enumerated catalogue definitions."); });
    const publish = storage.commitSegmentedStockEvent.bind(storage);
    const competitor = createInventoryOnce({ storage, clock });
    const commits = vi.spyOn(storage, "commitSegmentedStockEvent").mockImplementationOnce(async (attempt) => {
      expect(attempt.operationId).toBe("issue-current-subtree");
      await competitor.stock.receive({ operationId: "race-arrival", occurredAtEpochMs: time1, to: from, amount: stockAmount("3", "piece") });
      return publish(attempt);
    });
    const inventory = createInventoryOnce({ storage, catalog, clock });
    const command = {
      /** Keep the same public operation identity across the raced planning attempts. */
      operationId: "issue-current-subtree",
      /** Retain one physical issue time while the selected stock changes. */
      occurredAtEpochMs: time2,
      /** Re-read the complete current contents under this placement subtree. */
      nodeId: "TRAY",
    };
    const issued = await inventory.placement.issueContents(command);
    expect(issued.event.stockEffects).toHaveLength(1);
    expect(issued.event.stockEffects[0]?.position).toEqual({ ...from, itemRevisionId: "item-a-v2" });
    expect(issued.event.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-5", "piece"));
    const attempts = commits.mock.calls.filter(/** Retain only the raced public issue attempts. */ ([attempt]) => attempt.operationId === command.operationId);
    expect(attempts.map(/** Each trial carries its real captured revision, sequence and full selected quantity. */ ([attempt]) => [
      attempt.expectedWorldRevision, attempt.expectedRecordSequence, attempt.event.stockEffects[0]?.measurementsDelta.primary.quantity,
    ])).toEqual([
      [before.worldRevision, before.recordSequence, parseQuantity("-2", "piece")],
      [before.worldRevision + 1, before.recordSequence + 1, parseQuantity("-5", "piece")],
    ]);
    expect(await inventory.read.positions({ itemId: "item-a", withinPlacementNodeIds: ["TRAY"] })).toEqual([]);
    expect(await inventory.read.positions(outsideSelector)).toEqual(outside);
    const completed = storage.readSegmentedStockHead();
    expect(completed).toMatchObject({ worldRevision: before.worldRevision + 2, recordSequence: before.recordSequence + 2 });
    expect(issued.receipt.worldRevision).toBe(completed.worldRevision);
    expect(issued.event.recordSequence).toBe(completed.recordSequence);
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => { throw new Error("Contended subtree retry read a mutable head."); });
    const replayClock = { /** Exact replay cannot choose another record time after the subtree has emptied. */ nowEpochMs: vi.fn(() => { throw new Error("Contended subtree retry read the clock."); }) };
    const fresh = createInventoryOnce({ storage, clock: replayClock });
    expect(await fresh.placement.issueContents(command)).toEqual({ ...issued, replayed: true });
    expect(head).not.toHaveBeenCalled();
    expect(replayClock.nowEpochMs).not.toHaveBeenCalled();
    head.mockRestore();
    expect(storage.readSegmentedStockHead()).toEqual(completed);
    expect(world).not.toHaveBeenCalled();
    expect(catalogue).not.toHaveBeenCalled();
  });

  it("replans subtree membership after a child moves out before the first publication", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receiveMany({
      /** Publish distinct root, child and outside rows before racing their membership. */
      operationId: "membership-stock",
      /** All seed stock physically exists before the child moves. */
      occurredAtEpochMs: time0,
      /** Only the root row should remain eligible after the competing move. */
      lines: [
        {
          /** This stock remains directly inside the issued subtree. */
          to: loosePosition("TRAY"),
          /** Exact quantity the successful retry must issue. */
          amount: stockAmount("3", "piece"),
        },
        {
          /** This stock follows CHILD's membership without changing its own row. */
          to: loosePosition("CHILD"),
          /** Quantity included only by the stale first attempt. */
          amount: stockAmount("2", "piece"),
        },
        {
          /** Existing destination stock is outside both issue attempts. */
          to: loosePosition("OUTSIDE"),
          /** Unrelated quantity that the move and issue must preserve. */
          amount: stockAmount("4", "piece"),
        },
      ],
    });
    await inventory.placement.move({
      /** Establish the initial child membership before the race. */
      operationId: "membership-child",
      /** The child belongs to TRAY at the initial occurrence cut. */
      occurredAtEpochMs: time0,
      /** Placement whose stock will leave the selected subtree. */
      nodeId: "CHILD",
      /** Original parent included by the first issue plan. */
      into: "TRAY",
    });
    /** The move changes membership, while the child's exact physical stock row stays intact. */
    const childRows = storage.readPositionSegment().positionsByPlacement("CHILD");
    /** Stock already at the destination must remain outside the selected subtree. */
    const outsideRows = storage.readPositionSegment().positionsByPlacement("OUTSIDE");
    expect(childRows.map((row) => row.measurements.primary.quantity)).toEqual([parseQuantity("2", "piece")]);
    expect(outsideRows.map((row) => row.measurements.primary.quantity)).toEqual([parseQuantity("4", "piece")]);
    /** Both issue attempts must identify the actual publication cut used by their plans. */
    const before = storage.readSegmentedStockHead();
    /** Neither the issue nor its competitor may fall back to the complete world. */
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Subtree membership race read the complete world."));
    /** Both plans must retain exact catalogue lookup instead of enumerating definitions. */
    const catalogue = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(() => {
      throw new Error("Subtree membership race enumerated catalogue definitions.");
    });
    /** Run the real adapter CAS after the competing move invalidates the first plan. */
    const publish = storage.commitSegmentedStockEvent.bind(storage);
    /** A second facade publishes the parent-edge winner through the same durable owner. */
    const competitor = createTestInventory(storage);
    /** Publish the membership change after the first plan captured its rows and before its CAS. */
    const commits = vi.spyOn(storage, "commitSegmentedStockEvent").mockImplementationOnce(async (attempt) => {
      expect(attempt.operationId).toBe("issue-membership-subtree");
      await competitor.placement.move({
        /** Competing parent-edge publication that invalidates the captured issue plan. */
        operationId: "membership-departure",
        /** The child leaves before the requested physical issue time. */
        occurredAtEpochMs: time1,
        /** Move the stocked child without rewriting its contents. */
        nodeId: "CHILD",
        /** New parent outside the selected subtree. */
        into: "OUTSIDE",
        /** Require the original membership that the first plan observed. */
        expectedParent: "TRAY",
      });
      return publish(attempt);
    });
    /** Public issue intent remains fixed while the captured subtree membership changes. */
    const command = {
      /** Keep one public issue identity across both planning attempts. */
      operationId: "issue-membership-subtree",
      /** Issue the membership current after the earlier child departure. */
      occurredAtEpochMs: time2,
      /** Only descendants still under TRAY may contribute stock effects. */
      nodeId: "TRAY",
    };
    /** Retain the successful public result for comparison with the accepted retry plan. */
    const issued = await inventory.placement.issueContents(command);
    /** Keep both issue candidates while excluding the competing topology publication. */
    const attempts = commits.mock.calls.filter(
      /** Separate the two issue plans from the competing topology publication. */
      ([attempt]) => attempt.operationId === command.operationId,
    );
    expect(attempts).toHaveLength(2);
    expect(attempts.map(([attempt]) => [attempt.expectedWorldRevision, attempt.expectedRecordSequence])).toEqual([
      [before.worldRevision, before.recordSequence],
      [before.worldRevision + 1, before.recordSequence + 1],
    ]);
    expect(attempts[0]?.[0].event.stockEffects).toHaveLength(2);
    expect(attempts[0]?.[0].event.stockEffects.map((effect) => [
      effect.position.placementNodeId, effect.measurementsDelta.primary.quantity,
    ])).toEqual(expect.arrayContaining([
      ["TRAY", parseQuantity("-3", "piece")],
      ["CHILD", parseQuantity("-2", "piece")],
    ]));
    expect(attempts[1]?.[0].event.stockEffects).toEqual(issued.event.stockEffects);
    expect(issued.event.stockEffects).toHaveLength(1);
    expect(issued.event.stockEffects[0]?.position).toEqual({
      ...loosePosition("TRAY"),
      /** The remaining root stock retains its published item definition. */
      itemRevisionId: "item-a-v2",
    });
    expect(issued.event.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-3", "piece"));
    expect(storage.readPositionSegment().positionsByPlacement("TRAY")).toEqual([]);
    expect(storage.readPositionSegment().positionsByPlacement("CHILD")).toEqual(childRows);
    expect(storage.readPositionSegment().positionsByPlacement("OUTSIDE")).toEqual(outsideRows);
    expect(await inventory.read.placementAncestry("CHILD")).toEqual(["CHILD", "OUTSIDE"]);
    /** Only the child move and accepted issue may advance the final publication cut. */
    const completed = storage.readSegmentedStockHead();
    expect(completed.worldRevision).toBe(before.worldRevision + 2);
    expect(completed.recordSequence).toBe(before.recordSequence + 2);
    expect(issued.receipt.worldRevision).toBe(completed.worldRevision);
    expect(issued.event.recordSequence).toBe(completed.recordSequence);
    expect(world).not.toHaveBeenCalled();
    expect(catalogue).not.toHaveBeenCalled();
  });
});
