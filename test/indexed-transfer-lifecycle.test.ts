import { describe, expect, it, vi } from "vitest";
import {
  InventoryEventKind,
  InventoryTransferStatus,
  inventoryStockSelector,
  packageAmount,
  parseQuantity,
  stockAmount,
} from "../src/index.js";
import { inventoryStockPositionMatchesSelector } from "../src/kernel.js";
import { createInMemoryInventoryDurableStorage, InventoryDurableOperationState } from "../src/storage-api.js";
import { canonicalForwardingStorage, createTestInventory, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

describe("indexed first-class transfer lifecycle", () => {
  /** Equivalent authored source packaging must share the retained public Prepare intent on both routes. */
  it.each([
    [false, false], [false, true], [true, false], [true, true],
  ] as const)("replays equivalent source packaging in transfer prepare (canonical=%s, explicit first=%s)", async (canonical, explicitFirst) => {
    const storage = createInMemoryInventoryDurableStorage();
    const route = canonical ? canonicalForwardingStorage(storage) : storage;
    const inventory = createTestInventory(route);
    const packagingRevisionId = "item-a-box-24-v1";
    const omitted = loosePosition("package-source");
    const explicit = loosePosition("package-source", { packagingRevisionId });
    await inventory.stock.receive({
      operationId: "package-transfer-seed", occurredAtEpochMs: time0,
      to: explicit, amount: packageAmount(2, packagingRevisionId),
    });
    /** Keep the exact typed line available to the original command and both retry variants. */
    const line = {
      /** Stable line identity within the transfer. */
      lineId: "package",
      /** The amount can supply the omitted package identity. */
      from: explicitFirst ? explicit : omitted,
      /** Exact package revision and count, independent of source spelling. */
      amount: packageAmount(1, packagingRevisionId),
    };
    const command = {
      /** One public Prepare identity shared by redundant package spellings. */
      operationId: "package-transfer-prepare",
      /** Physical time the package is assigned to the transfer. */
      occurredAtEpochMs: time1,
      /** Stable transfer lifecycle whose retained state must replay unchanged. */
      transferId: "PACKAGE-TRANSFER",
      /** Real transit placement retained by the original command. */
      transitPlacementNodeId: "package-transit",
      /** Real destination placement retained by the original command. */
      destinationPlacementNodeId: "package-destination",
      /** One intact package is selected from the two stocked packages. */
      lines: [line],
    };
    const first = await inventory.transfers.prepare(command);
    expect(first.transfer.status).toBe(InventoryTransferStatus.Prepared);
    expect(first.transfer.lines).toHaveLength(1);
    expect(first.transfer.lines[0]?.sourcePosition).toEqual({ ...explicit, itemRevisionId: "item-a-v2" });
    expect(first.transfer.lines[0]?.preparedMeasurements.primary.quantity).toEqual(parseQuantity("24", "piece"));
    const retained = await storage.readOperation(command.operationId);
    expect(retained?.state).toBe(InventoryDurableOperationState.Completed);
    const head = storage.readSegmentedStockHead();
    const positions = await inventory.read.positions({ itemId: "item-a" });
    expect(positions).toHaveLength(2);
    expect(positions.map((row) => [row.key, row.measurements.primary.quantity])).toEqual(expect.arrayContaining([
      [{ ...explicit, itemRevisionId: "item-a-v2" }, parseQuantity("24", "piece")],
      [{ ...explicit, itemRevisionId: "item-a-v2", transferId: command.transferId }, parseQuantity("24", "piece")],
    ]));
    const reopened = createTestInventory(route);
    const definitions = vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation(() => { throw new Error("Completed Prepare read current catalogue definitions."); });
    const buckets = vi.spyOn(storage, "queryInventoryCatalogRecords").mockImplementation(() => { throw new Error("Completed Prepare queried catalogue buckets."); });
    /** Canonical replay acquires its completed result from the world after matching retained intent. */
    const readWorld = storage.readWorld.bind(storage);
    const world = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
      if (!canonical) throw new Error("Native completed Prepare requested a complete world.");
      return readWorld();
    });
    try {
      expect(await reopened.transfers.prepare({
        ...command,
        /** Only the redundant source declaration changes; the package amount still fixes the same identity. */
        lines: [{ ...line, from: explicitFirst ? omitted : explicit }],
      })).toEqual({ ...first, replayed: true });
      await expect(reopened.transfers.prepare({
        ...command,
        /** A different retained package definition is a real conflict, not an equivalent spelling. */
        lines: [{ ...line, from: loosePosition("package-source", { packagingRevisionId: "item-a-box-20-v1" }) }],
      })).rejects.toThrow(/changed intent|packaging revision/i);
      expect(await storage.readOperation(command.operationId)).toEqual(retained);
      expect(storage.readSegmentedStockHead()).toEqual(head);
      expect(definitions).not.toHaveBeenCalled();
      expect(buckets).not.toHaveBeenCalled();
      /** The conflicting retry must reject before acquiring even the canonical result world. */
      expect(world).toHaveBeenCalledTimes(canonical ? 1 : 0);
    } finally {
      definitions.mockRestore(); buckets.mockRestore(); world.mockRestore();
    }
    expect(await reopened.transfers.find({ transferId: command.transferId })).toEqual(first.transfer);
    expect(await reopened.read.positions({ itemId: "item-a" })).toEqual(positions);
    expect(storage.readSegmentedStockHead()).toEqual(head);
  });

  it("publishes prepare, dispatch and receive with exact partitions and replay", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const source = loosePosition("A", { ownerId: "clinic", custodianId: "source-custodian" });
    await inventory.stock.receive({
      operationId: "native-transfer-seed", occurredAtEpochMs: time0,
      to: source, amount: stockAmount("10", "piece"),
    });
    const before = await storage.readSegmentedStockHead();
    const prepare = {
      /** Stable Prepare identity also used for exact replay. */
      operationId: "native-transfer-prepare",
      /** Physical time the source stock is assigned to this transfer. */
      occurredAtEpochMs: time1,
      /** Lifecycle identity retained through Prepare, Dispatch and Receive. */
      transferId: "NATIVE-T",
      /** Placement partition occupied after Dispatch. */
      transitPlacementNodeId: "TRANSIT",
      /** Placement partition occupied after Receive. */
      destinationPlacementNodeId: "B",
      /** Custodian applied to the received destination partition. */
      destinationCustodianId: "destination-custodian",
      /** Exact source stock assigned to the transfer before it leaves the source. */
      lines: [{
        /** Stable line identity within this transfer. */
        lineId: "stock",
        /** Source placement, owner and custodian retained by the prepared partition. */
        from: source,
        /** Six of the ten source pieces enter the transfer. */
        amount: stockAmount("6", "piece"),
      }],
    };
    const receive = {
      /** Stable receipt identity reused by the exact retry. */
      operationId: "native-transfer-receive",
      /** Arrival time after Dispatch. */
      occurredAtEpochMs: time3,
      /** Prepared lifecycle whose complete remaining partition is received. */
      transferId: "NATIVE-T",
    };
    /** Public selected reads remain under the same no-materialization trap as lifecycle mutation. */
    const at = (placementNodeId: string) =>
      inventory.read.positions(inventoryStockSelector("item-a", { placementNodeIds: [placementNodeId] }));
    /** Setup has already established the published catalogue before the native-path assertion. */
    const materialization = vi.spyOn(storage, "readWorld").mockRejectedValue(
      new Error("Ordinary transfer lifecycle requested the whole world.")
    );
    try {
      const prepared = await inventory.transfers.prepare(prepare);
      expect(prepared.transfer.status).toBe(InventoryTransferStatus.Prepared);
      expect(prepared.event.kind).toBe(InventoryEventKind.Reclassification);
      expect(prepared.event.transferLifecycle?.action).toBe("prepare");
      expect(prepared.event.stockEffects).toHaveLength(2);
      const sourceRows = await at("A");
      expect(sourceRows).toHaveLength(2);
      expect(sourceRows.find(row => row.key.transferId === undefined)?.measurements.primary.quantity).toEqual(parseQuantity("4", "piece"));
      expect(sourceRows.find(row => row.key.transferId === "NATIVE-T")).toMatchObject({
        key: { ownerId: "clinic", custodianId: "source-custodian" },
      });
      expect(sourceRows.find(row => row.key.transferId === "NATIVE-T")?.measurements.primary.quantity).toEqual(parseQuantity("6", "piece"));
      const afterPrepare = await storage.readSegmentedStockHead();
      expect(afterPrepare.worldRevision).toBe(before.worldRevision + 1);
      const replayedPrepare = await inventory.transfers.prepare(prepare);
      expect(replayedPrepare.replayed).toBe(true);
      expect(replayedPrepare.receipt).toEqual(prepared.receipt);
      expect(replayedPrepare.event).toEqual(prepared.event);
      expect(await storage.readSegmentedStockHead()).toEqual(afterPrepare);

      const dispatched = await inventory.transfers.dispatch({
        operationId: "native-transfer-dispatch", occurredAtEpochMs: time2,
        transferId: "NATIVE-T", carrierCustodianId: "carrier",
      });
      expect(dispatched.transfer.status).toBe(InventoryTransferStatus.InTransit);
      expect(dispatched.event.kind).toBe(InventoryEventKind.Transfer);
      expect(dispatched.event.stockEffects).toHaveLength(2);
      expect(await inventory.transfers.find({ transferId: "NATIVE-T" })).toEqual(dispatched.transfer);
      const transitRows = await at("TRANSIT");
      expect(transitRows).toHaveLength(1);
      expect(transitRows[0]).toMatchObject({
        key: { transferId: "NATIVE-T", ownerId: "clinic", custodianId: "carrier" },
      });
      expect(transitRows[0]?.measurements.primary.quantity).toEqual(parseQuantity("6", "piece"));
      const sourceAfterDispatch = await at("A");
      expect(sourceAfterDispatch).toHaveLength(1);
      expect(sourceAfterDispatch[0]?.key.transferId).toBeUndefined();
      expect(sourceAfterDispatch[0]?.measurements.primary.quantity).toEqual(parseQuantity("4", "piece"));
      expect((await storage.readSegmentedStockHead()).worldRevision).toBe(before.worldRevision + 2);

      const received = await inventory.transfers.receive(receive);
      expect(received.transfer.status).toBe(InventoryTransferStatus.Received);
      expect(received.transfer.lines[0]?.receivedMeasurements.primary.quantity).toEqual(parseQuantity("6", "piece"));
      expect(received.event.transferLifecycle?.action).toBe("receive");
      expect(received.event.stockEffects).toHaveLength(2);
      expect(await inventory.transfers.find({ transferId: "NATIVE-T" })).toEqual(received.transfer);
      expect(await at("TRANSIT")).toEqual([]);
      const destination = await at("B");
      expect(destination).toHaveLength(1);
      expect(destination[0]).toMatchObject({
        key: { ownerId: "clinic", custodianId: "destination-custodian" },
      });
      expect(destination[0]?.measurements.primary.quantity).toEqual(parseQuantity("6", "piece"));
      expect(destination[0]?.key.transferId).toBeUndefined();
      const remaining = await at("A");
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.key.transferId).toBeUndefined();
      expect(remaining[0]?.measurements.primary.quantity).toEqual(parseQuantity("4", "piece"));
      const afterReceive = await storage.readSegmentedStockHead();
      expect(afterReceive.worldRevision).toBe(before.worldRevision + 3);
      expect(afterReceive.recordSequence).toBe(before.recordSequence + 3);
      const replayed = await inventory.transfers.receive(receive);
      expect(replayed.replayed).toBe(true);
      expect(replayed.receipt).toEqual(received.receipt);
      expect(replayed.event).toEqual(received.event);
      expect(await storage.readSegmentedStockHead()).toEqual(afterReceive);
      expect(materialization).not.toHaveBeenCalled();
    } finally {
      materialization.mockRestore();
    }
    const world = await storage.readWorld();
    expect(world.projection.transfers["NATIVE-T"]?.status).toBe(InventoryTransferStatus.Received);
    /** Journal materialization must retain only the exact free source and received destination partitions. */
    const materializedPositions = Object.values(world.projection.positions);
    expect(materializedPositions).toHaveLength(2);
    expect(materializedPositions.map(
      /** Compare every complete identity and quantity, so leftover transit stock cannot hide. */
      (row) => [row.key, row.measurements.primary.quantity])).toEqual(expect.arrayContaining([
      [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "A", ownerId: "clinic", custodianId: "source-custodian" }, parseQuantity("4", "piece")],
      [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "B", ownerId: "clinic", custodianId: "destination-custodian" }, parseQuantity("6", "piece")],
    ]));
    expect(world.revision).toBe(before.worldRevision + 3);
  });

  it("releases a prepared partition and rejects later dispatch without partial publication", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "native-release-seed", occurredAtEpochMs: time0,
      to: loosePosition("A"), amount: stockAmount("10", "piece"),
    });
    const before = await storage.readSegmentedStockHead();
    const release = {
      /** Stable Release identity reused by the exact retry. */
      operationId: "native-release",
      /** Time the prepared stock returns to its original partition. */
      occurredAtEpochMs: time2,
      /** Prepared lifecycle cancelled before Dispatch. */
      transferId: "NATIVE-REL",
    };
    /** All lifecycle mutations and selected observations must avoid complete-world reads. */
    const materialization = vi.spyOn(storage, "readWorld").mockRejectedValue(
      new Error("Ordinary transfer release requested the whole world.")
    );
    try {
      const prepared = await inventory.transfers.prepare({
        operationId: "native-release-prepare", occurredAtEpochMs: time1, transferId: "NATIVE-REL",
        transitPlacementNodeId: "TRANSIT", destinationPlacementNodeId: "B",
        lines: [{ lineId: "stock", from: loosePosition("A"), amount: stockAmount("6", "piece") }],
      });
      expect(prepared.transfer.status).toBe(InventoryTransferStatus.Prepared);
      const released = await inventory.transfers.release(release);
      expect(released.transfer.status).toBe(InventoryTransferStatus.Released);
      expect(released.event.kind).toBe(InventoryEventKind.Reclassification);
      expect(released.event.transferLifecycle?.action).toBe("release");
      expect(released.event.stockEffects).toHaveLength(2);
      expect(released.event.stockEffects.map(effect => effect.position.placementNodeId)).toEqual(["A", "A"]);
      expect(await inventory.transfers.find({ transferId: "NATIVE-REL" })).toEqual(released.transfer);
      const selector = inventoryStockSelector("item-a", { placementNodeIds: ["A"] });
      const sourceRows = await inventory.read.positions(selector);
      expect(sourceRows).toHaveLength(1);
      expect(sourceRows[0]?.measurements.primary.quantity).toEqual(parseQuantity("10", "piece"));
      expect(sourceRows[0]?.key.transferId).toBeUndefined();
      expect(await inventory.read.positions(inventoryStockSelector("item-a", { placementNodeIds: ["TRANSIT", "B"] }))).toEqual([]);
      const afterRelease = await storage.readSegmentedStockHead();
      expect(afterRelease.worldRevision).toBe(before.worldRevision + 2);
      expect(afterRelease.recordSequence).toBe(before.recordSequence + 2);
      const replayed = await inventory.transfers.release(release);
      expect(replayed.replayed).toBe(true);
      expect(replayed.receipt).toEqual(released.receipt);
      expect(replayed.event).toEqual(released.event);
      expect(await storage.readSegmentedStockHead()).toEqual(afterRelease);
      await expect(inventory.transfers.dispatch({
        operationId: "native-dispatch-released", occurredAtEpochMs: time3, transferId: "NATIVE-REL",
      })).rejects.toThrow("Only a prepared transfer can be dispatched.");
      expect(await storage.readSegmentedStockHead()).toEqual(afterRelease);
      expect(await inventory.transfers.find({ transferId: "NATIVE-REL" })).toEqual(released.transfer);
      expect(await inventory.read.positions(selector)).toEqual(sourceRows);
      expect(await inventory.read.positions(inventoryStockSelector("item-a", { placementNodeIds: ["TRANSIT", "B"] }))).toEqual([]);
      expect(materialization).not.toHaveBeenCalled();
    } finally {
      materialization.mockRestore();
    }
    const world = await storage.readWorld();
    expect(world.projection.transfers["NATIVE-REL"]?.status).toBe(InventoryTransferStatus.Released);
    expect(world.revision).toBe(before.worldRevision + 2);
  });

  it("protects only the complete pre-event claim component when preparing native stock", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const affected = loosePosition("A", { lotId: "affected" });
    const selected = loosePosition("A", { lotId: "selected" });
    await inventory.stock.receiveMany({
      operationId: "native-component-seed", occurredAtEpochMs: time0,
      lines: [
        { to: affected, amount: stockAmount("2", "piece") },
        { to: selected, amount: stockAmount("2", "piece") },
      ],
    });
    await inventory.reservations.reserve({
      operationId: "native-component-reserve", reservationId: "affected-claim",
      itemRevisionId: "item-a-v2",
      selector: inventoryStockSelector("item-a", { placementNodeIds: ["A"], lotIds: ["affected"] }),
      requested: parseQuantity("2", "piece"), createdAtEpochMs: time1,
    });
    await inventory.stock.issue({
      operationId: "native-component-loss", occurredAtEpochMs: time2,
      from: affected, amount: stockAmount("1", "piece"),
    });
    const reportBefore = await inventory.read.reservationFeasibility();
    expect(reportBefore.groups[0]?.shortage).toEqual(parseQuantity("1", "piece"));
    const before = await storage.readSegmentedStockHead();
    const prepare = {
      /** Stable Prepare identity for the component unaffected by the existing shortage. */
      operationId: "native-component-prepare",
      /** Command time after the unrelated component loses stock. */
      occurredAtEpochMs: time3,
      /** Lifecycle identity confined to the selected source component. */
      transferId: "DISJOINT-T",
      /** Planned placement partition after Dispatch. */
      transitPlacementNodeId: "TRANSIT",
      /** Planned placement partition after Receive. */
      destinationPlacementNodeId: "B",
      /** Exact stock that must not inherit the unrelated reservation shortage. */
      lines: [{
        /** Stable selected line identity. */
        lineId: "selected",
        /** Source partition outside the short reservation component. */
        from: selected,
        /** Physical quantity assigned only to this transfer. */
        amount: stockAmount("2", "piece"),
      }],
    };
    /** Both accepted and rejected Prepare paths must remain within indexed dependencies. */
    const materialization = vi.spyOn(storage, "readWorld").mockRejectedValue(
      new Error("Transfer Prepare protection requested the whole world.")
    );
    try {
      const prepared = await inventory.transfers.prepare(prepare);
      expect(prepared.transfer.status).toBe(InventoryTransferStatus.Prepared);
      const accepted = await storage.readSegmentedStockHead();
      expect(accepted.worldRevision).toBe(before.worldRevision + 1);
      expect(accepted.recordSequence).toBe(before.recordSequence + 1);
      const selector = inventoryStockSelector("item-a", { placementNodeIds: ["A"] });
      const positionsBeforeReject = await inventory.read.positions(selector);
      const preparedRow = positionsBeforeReject.find(row => row.key.transferId === "DISJOINT-T");
      expect(preparedRow?.key.lotId).toBe("selected");
      expect(preparedRow?.measurements.primary.quantity).toEqual(parseQuantity("2", "piece"));
      await expect(inventory.transfers.prepare({
        operationId: "native-component-rejected", occurredAtEpochMs: time3,
        transferId: "AFFECTED-T", transitPlacementNodeId: "TRANSIT", destinationPlacementNodeId: "B",
        lines: [{ lineId: "affected", from: affected, amount: stockAmount("1", "piece") }],
      })).rejects.toThrow("Inventory reservations cannot all be fulfilled simultaneously");
      expect(await storage.readSegmentedStockHead()).toEqual(accepted);
      expect(await inventory.read.positions(selector)).toEqual(positionsBeforeReject);
      expect(await inventory.transfers.find({ transferId: "AFFECTED-T" })).toBeUndefined();
      expect(await storage.readOperation("native-component-rejected")).toBeUndefined();
      const replayed = await inventory.transfers.prepare(prepare);
      expect(replayed.replayed).toBe(true);
      expect(replayed.receipt).toEqual(prepared.receipt);
      expect(replayed.event).toEqual(prepared.event);
      expect(await storage.readSegmentedStockHead()).toEqual(accepted);
      expect(materialization).not.toHaveBeenCalled();
    } finally {
      materialization.mockRestore();
    }
    expect(await inventory.read.reservationFeasibility()).toEqual(reportBefore);
  });

  it("keeps disjoint-lot Prepare dependencies inside the local signed pool", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const selected = loosePosition("P0", { lotId: "lot-a" });
    await inventory.stock.receiveMany({
      operationId: "locality-seed", occurredAtEpochMs: time0,
      lines: [
        { to: selected, amount: stockAmount("1", "piece") },
        { to: loosePosition("P0", { lotId: "lot-b" }), amount: stockAmount("1", "piece") },
        { to: loosePosition("P1", { lotId: "lot-b" }), amount: stockAmount("1", "piece") },
      ],
    });
    const claim = await inventory.reservations.reserve({
      operationId: "locality-reserve-b", reservationId: "global-lot-b",
      itemRevisionId: "item-a-v2", selector: inventoryStockSelector("item-a", { lotIds: ["lot-b"] }),
      requested: parseQuantity("2", "piece"), createdAtEpochMs: time1,
    });
    expect(claim.reservation.allocations).toEqual([]);
    const lotBSelector = inventoryStockSelector("item-a", { lotIds: ["lot-b"] });
    const claimedStockBefore = await inventory.read.positions(lotBSelector);
    expect(claimedStockBefore).toHaveLength(2);
    const remoteRows = claimedStockBefore.filter(row => row.key.placementNodeId === "P1");
    expect(remoteRows).toHaveLength(1);
    const placement = await storage.readPlacementSegment();
    const remoteAncestry = await placement.ancestry("P1");
    const before = await storage.readSegmentedStockHead();
    /** Reject attempted remote acquisition; permitted pool reads delegate unchanged. */
    let remotePoolAttempts = 0;
    const readPool = storage.readSegmentedStockPool.bind(storage);
    const pools = vi.spyOn(storage, "readSegmentedStockPool").mockImplementation(input => {
      /** The matcher sees only actual P1 rows and their captured real ancestry. */
      const reachesRemote = remoteRows.some(row =>
        inventoryStockPositionMatchesSelector(row.key, input.selector, () => remoteAncestry));
      if (reachesRemote) {
        remotePoolAttempts += 1;
        throw new Error("Disjoint Prepare requested a remote or revision-global pool: " + JSON.stringify(input.selector));
      }
      return readPool(input);
    });
    /** Only the ordinary Prepare operation is inside these read traps. */
    const materialization = vi.spyOn(storage, "readWorld").mockRejectedValue(
      new Error("Disjoint Prepare requested the whole world.")
    );
    try {
      const prepared = await inventory.transfers.prepare({
        operationId: "locality-prepare-a", occurredAtEpochMs: time2, transferId: "LOCAL-A-T",
        transitPlacementNodeId: "TRANSIT", destinationPlacementNodeId: "B",
        lines: [{ lineId: "selected-a", from: selected, amount: stockAmount("1", "piece") }],
      });
      expect(prepared.transfer.status).toBe(InventoryTransferStatus.Prepared);
      expect(prepared.event.stockEffects).toHaveLength(2);
      expect(prepared.transfer.lines[0]?.sourcePosition.lotId).toBe("lot-a");
      expect(remotePoolAttempts).toBe(0);
      expect(materialization).not.toHaveBeenCalled();
    } finally {
      pools.mockRestore();
      materialization.mockRestore();
    }
    const after = await storage.readSegmentedStockHead();
    expect(after.worldRevision).toBe(before.worldRevision + 1);
    expect(after.recordSequence).toBe(before.recordSequence + 1);
    expect(await inventory.read.positions(lotBSelector)).toEqual(claimedStockBefore);
    expect(await inventory.read.reservation("global-lot-b")).toEqual(claim.reservation);
    const rows = await inventory.read.positions(inventoryStockSelector("item-a", {
      placementNodeIds: ["P0"], lotIds: ["lot-a"],
    }));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key.transferId).toBe("LOCAL-A-T");
    expect(rows[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
  });
});
