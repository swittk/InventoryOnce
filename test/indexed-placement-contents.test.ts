import { describe, expect, it, vi } from "vitest";
import { createInventoryOnce, InventoryEventKind, negateInventoryMeasurements, packageAmount, parseQuantity, scalarInventoryMeasurements, stockAmount } from "../src/index.js";
import { createInMemoryInventoryDurableStorage } from "../src/storage-api.js";
import { createTabletCatalog, createTestInventory, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

describe("indexed placement subtree contents", () => {
  it("records all four subtree dispositions without world reads or catalogue enumeration", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const clock = { /** Record all physical actions at one known authority time. */ nowEpochMs: vi.fn(() => time3) };
    const configured = createTestInventory(storage, undefined, clock);
    const dimensions = { ownerId: "owner", custodianId: "custodian" };
    await configured.stock.receiveMany({
      operationId: "subtree-stock", occurredAtEpochMs: time0,
      lines: [
        { to: loosePosition("TRAY", { ...dimensions, lotId: "ROOT" }), amount: stockAmount("2", "piece") },
        { to: loosePosition("INNER", { ...dimensions, lotId: "CHILD", packagingRevisionId: "item-a-box-20-v1" }), amount: packageAmount(1, "item-a-box-20-v1") },
        { to: loosePosition("SCRAP", { ...dimensions, lotId: "DESTROYED", statusId: "damaged" }), amount: stockAmount("3", "piece") },
        { to: loosePosition("ELSEWHERE", { ownerId: "outside-owner", custodianId: "outside-custodian", lotId: "OUTSIDE" }), amount: stockAmount("7", "piece") },
      ],
    });
    await configured.placement.move({ operationId: "inner-in-middle", occurredAtEpochMs: time0, nodeId: "INNER", into: "MIDDLE" });
    await configured.placement.move({ operationId: "middle-in-tray", occurredAtEpochMs: time0, nodeId: "MIDDLE", into: "TRAY" });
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
    const scrapSelector = { itemId: "item-a", placementNodeIds: ["SCRAP"] };
    const scrapRows = await configured.read.positions(scrapSelector);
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
    expect(issued.event.stockEffects).toHaveLength(2);
    for (const position of selected) {
      const effect = issued.event.stockEffects.find(/** Match the full row consumed at this unique selected node. */ (candidate) => candidate.position.placementNodeId === position.key.placementNodeId);
      expect(effect?.position).toEqual(position.key);
      expect(effect?.measurementsDelta.primary.quantity).toEqual({
        ...position.measurements.primary.quantity, amountMinor: -position.measurements.primary.quantity.amountMinor,
      });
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
    expect(scrapped.event.stockEffects).toHaveLength(1);
    expect(scrapped.event.stockEffects[0]?.position).toEqual(scrapRows[0]?.key);
    expect(scrapped.event.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-3", "piece"));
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
});
