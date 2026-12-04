import { describe, expect, it, vi } from "vitest";
import {
  InventoryCountStatus, InventoryReservationStatus, InventoryTransferStatus, parseQuantity, stockAmount,
} from "../src/index.js";
import {
  createInMemoryInventoryDurableStorage, InventoryDurableOperationState, InventoryStorageWriteStage, repairInventoryDurableOperations,
  type InventoryRevisionDependencies,
} from "../src/storage-api.js";
import { canonicalForwardingStorage, createTestInventory, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

/** Preserve every row and duplicate while comparing unordered dependency memberships. */
function orderedDependencies(dependencies: InventoryRevisionDependencies): InventoryRevisionDependencies {
  return {
    /** Current reservation memberships ordered by reservation identity. */
    reservations: [...dependencies.reservations].sort((left, right) => left.reservationId.localeCompare(right.reservationId)),
    /** Unfinished count memberships ordered by count identity. */
    counts: [...dependencies.counts].sort((left, right) => left.countId.localeCompare(right.countId)),
    /** Unfinished transfer memberships ordered by transfer identity. */
    transfers: [...dependencies.transfers].sort((left, right) => left.transferId.localeCompare(right.transferId)),
  };
}

describe("indexed current revision dependencies", () => {

  it.each([false, true])("drops only empty revision dependency buckets after count closure (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    /** Observe exact private bucket lifetime without replacing any collection behavior. */
    const buckets: {
      /** Item revision used as the actual map key. */
      revision: string;
      /** Test whether the same map still retains this bucket. */
      retained: () => boolean;
      /** Observe the actual sparse row keys in the bucket. */
      rowIds: () => string[];
    }[] = [];
    const originalSet = Map.prototype.set;
    /** Forward the intrinsic set unchanged while recognizing the two null-prototype dependency buckets. */
    Map.prototype.set = function <Key, Value>(this: Map<Key, Value>, key: Key, value: Value): Map<Key, Value> {
      originalSet.call(this, key, value);
      if (typeof key === "string" && (key === "item-a-v1" || key === "item-a-v2") &&
          typeof value === "object" && value !== null && Object.getPrototypeOf(value) === null) {
        buckets.push({
          revision: key, retained: () => this.get(key) === value, rowIds: () => Object.keys(value),
        });
      }
      return this;
    };
    try {
      for (const [countId, itemRevisionId] of [
        ["bucket-first", "item-a-v1"], ["bucket-sibling", "item-a-v1"], ["bucket-other", "item-a-v2"],
      ] as const) {
        await inventory.counts.start({
          operationId: "start-" + countId, countId, itemRevisionId, startedAtEpochMs: time0,
          selector: { itemId: "item-a", itemRevisionIds: [itemRevisionId], placementNodeIds: ["empty-bucket-count"] },
        });
      }
      expect(buckets.map((bucket) => bucket.revision).sort()).toEqual(["item-a-v1", "item-a-v2"]);
      const oldBucket = buckets.find((bucket) => bucket.revision === "item-a-v1");
      const otherBucket = buckets.find((bucket) => bucket.revision === "item-a-v2");
      if (oldBucket === undefined || otherBucket === undefined) throw new Error("Both real revision buckets must be observed.");
      const captured = backing.readSegmentedRevisionDependencies("item-a-v1").counts;
      const otherCount = backing.readSegmentedRevisionDependencies("item-a-v2").counts;
      expect(otherCount).toMatchObject([{ countId: "bucket-other", status: InventoryCountStatus.Started }]);
      expect(oldBucket.rowIds().sort()).toEqual(["bucket-first", "bucket-sibling"]);
      /** Replacing a still-open row must not add a second membership to its retained bucket. */
      const observed = await inventory.counts.observe({
        operationId: "observe-bucket-first", countId: "bucket-first", observedAtEpochMs: time1, observations: [],
      });
      expect(oldBucket.rowIds().sort()).toEqual(["bucket-first", "bucket-sibling"]);
      expect(backing.readSegmentedRevisionDependencies("item-a-v1").counts.find(
        /** Compare the exact updated public count while its sibling remains open. */
        (count) => count.countId === "bucket-first",
      )).toEqual(observed.count);
      await inventory.counts.abandon({
        operationId: "abandon-bucket-first", countId: "bucket-first", occurredAtEpochMs: time1, reason: "Close one sibling.",
      });
      expect(oldBucket.retained()).toBe(true);
      expect(oldBucket.rowIds()).toEqual(["bucket-sibling"]);
      expect(backing.readSegmentedRevisionDependencies("item-a-v1").counts).toMatchObject([{ countId: "bucket-sibling" }]);
      expect(backing.readSegmentedRevisionDependencies("item-a-v2").counts).toEqual(otherCount);
      await inventory.counts.abandon({
        operationId: "abandon-bucket-other", countId: "bucket-other", occurredAtEpochMs: time1, reason: "Close the other revision.",
      });
      expect(otherBucket.retained()).toBe(false);
      expect(oldBucket.retained()).toBe(true);
      await inventory.counts.abandon({
        operationId: "abandon-bucket-sibling", countId: "bucket-sibling", occurredAtEpochMs: time2, reason: "Close the final sibling.",
      });
      expect(oldBucket.retained()).toBe(false);
      expect(backing.readSegmentedRevisionDependencies("item-a-v1").counts).toEqual([]);
      expect(backing.readSegmentedRevisionDependencies("item-a-v2").counts).toEqual([]);
      expect(captured.map((row) => ({ countId: row.countId, status: row.status })).sort((a, b) => a.countId.localeCompare(b.countId))).toEqual([
        { countId: "bucket-first", status: InventoryCountStatus.Started },
        { countId: "bucket-sibling", status: InventoryCountStatus.Started },
      ]);
    } finally { Map.prototype.set = originalSet; }
  });


  it.each([false, true])("keeps exact current lifecycle rows and bootstraps their retained state (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    /** Advance recording time past expiry without changing earlier occurrence times or explicitly expiring the Active row. */
    let now = time0;
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing,
      undefined, { nowEpochMs: () => now });
    const oldRevision = "item-a-v1";
    const newRevision = "item-a-v2";
    const source = loosePosition("source");
    const secondSource = loosePosition("source", { statusId: "separate" });
    await inventory.stock.receiveMany({
      operationId: "dependency-stock", occurredAtEpochMs: time0,
      lines: [
        { to: source, itemRevisionId: oldRevision, amount: stockAmount("20", "piece") },
        { to: secondSource, itemRevisionId: oldRevision, amount: stockAmount("20", "piece") },
        { to: source, itemRevisionId: newRevision, amount: stockAmount("20", "piece") },
      ],
    });
    const worldRead = canonical ? undefined : vi.spyOn(backing, "readWorld").mockImplementation(async () => {
      throw new Error("Current revision dependencies requested the whole world.");
    });
    try {
      for (const reservationId of ["z-active", "10", "2", "a-active"]) {
        await inventory.reservations.reserve({
          operationId: "reserve-" + reservationId, reservationId, itemRevisionId: oldRevision,
          selector: { itemId: "item-a", itemRevisionIds: [oldRevision] },
          requested: parseQuantity("1", "piece"), createdAtEpochMs: time0,
          ...(reservationId === "z-active" || reservationId === "2" ? { expiresAtEpochMs: time1 } : {}),
        });
      }
      await inventory.reservations.reserve({
        operationId: "reserve-other-revision", reservationId: "other-revision", itemRevisionId: newRevision,
        selector: { itemId: "item-a", itemRevisionIds: [newRevision] },
        requested: parseQuantity("1", "piece"), createdAtEpochMs: time0,
      });
      now = time3;
      /** Numeric and string identities belong to the exact revision regardless of storage iteration order. */
      const selected: InventoryRevisionDependencies = backing.readSegmentedRevisionDependencies(oldRevision);
      expect(selected.reservations.map((row) => row.reservationId).sort()).toEqual(["10", "2", "a-active", "z-active"]);
      expect(selected.reservations.find((row) => row.reservationId === "z-active")).toMatchObject({
        status: InventoryReservationStatus.Active, expiresAtEpochMs: time1,
      });
      /** Retain the complete other-revision bucket before closing either selected old-revision claim. */
      const otherRevisionReservations = backing.readSegmentedRevisionDependencies(newRevision).reservations;
      expect(otherRevisionReservations.map((row) => row.reservationId)).toEqual(["other-revision"]);
      expect(backing.readSegmentedRevisionDependencies("unused-revision")).toEqual({ reservations: [], counts: [], transfers: [] });

      await inventory.reservations.refine({
        operationId: "refine-current", reservationId: "a-active", occurredAtEpochMs: time1,
        selector: { itemId: "item-a", itemRevisionIds: [oldRevision], placementNodeIds: ["source"] },
      });
      expect(backing.readSegmentedRevisionDependencies(oldRevision).reservations.find((row) => row.reservationId === "a-active")?.selector.placementNodeIds).toEqual(["source"]);
      await inventory.reservations.release({ operationId: "release-current", reservationId: "10", occurredAtEpochMs: time2 });
      expect(backing.readSegmentedRevisionDependencies(newRevision).reservations).toEqual(otherRevisionReservations);
      await inventory.reservations.expire({ operationId: "expire-current", reservationId: "2", occurredAtEpochMs: time2 });
      expect(backing.readSegmentedRevisionDependencies(newRevision).reservations).toEqual(otherRevisionReservations);
      expect(backing.readSegmentedRevisionDependencies(oldRevision).reservations.map((row) => row.reservationId).sort())
        .toEqual(["a-active", "z-active"]);

      for (const [countId, itemRevisionId] of [["C-old", oldRevision], ["C-abandon", oldRevision], ["C-observe", newRevision]] as const) {
        await inventory.counts.start({
          operationId: "start-" + countId, countId, itemRevisionId, startedAtEpochMs: time0,
          selector: { itemId: "item-a", itemRevisionIds: [itemRevisionId], placementNodeIds: ["empty-count-scope"] },
        });
      }
      expect(backing.readSegmentedRevisionDependencies(oldRevision).counts.map((row) => row.countId).sort()).toEqual(["C-abandon", "C-old"]);
      await inventory.counts.observe({
        operationId: "observe-current", countId: "C-observe", observedAtEpochMs: time1, observations: [],
      });
      expect(backing.readSegmentedRevisionDependencies(newRevision).counts).toMatchObject([
        { countId: "C-observe", status: InventoryCountStatus.Observed },
      ]);
      await inventory.counts.reconcile({ operationId: "complete-current", countId: "C-observe", completedAtEpochMs: time2 });
      await inventory.counts.abandon({
        operationId: "abandon-current", countId: "C-abandon", occurredAtEpochMs: time2, reason: "Close this count scope.",
      });
      expect(backing.readSegmentedRevisionDependencies(newRevision).counts).toEqual([]);
      expect(backing.readSegmentedRevisionDependencies(oldRevision).counts).toMatchObject([
        { countId: "C-old", status: InventoryCountStatus.Started },
      ]);

      const mixed = await inventory.transfers.prepare({
        operationId: "prepare-mixed", transferId: "T-mixed", occurredAtEpochMs: time1,
        transitPlacementNodeId: "transit", destinationPlacementNodeId: "destination",
        lines: [
          { lineId: "old-first", from: source, itemRevisionId: oldRevision, amount: stockAmount("1", "piece") },
          { lineId: "old-second", from: secondSource, itemRevisionId: oldRevision, amount: stockAmount("1", "piece") },
          { lineId: "new", from: source, itemRevisionId: newRevision, amount: stockAmount("1", "piece") },
        ],
      });
      expect(backing.readSegmentedRevisionDependencies(oldRevision).transfers).toEqual([mixed.transfer]);
      expect(backing.readSegmentedRevisionDependencies(newRevision).transfers).toEqual([mixed.transfer]);
      const preparedRelease = await inventory.transfers.prepare({
        operationId: "prepare-release", transferId: "T-release", occurredAtEpochMs: time1,
        transitPlacementNodeId: "transit", destinationPlacementNodeId: "destination",
        lines: [{ lineId: "new", from: source, itemRevisionId: newRevision, amount: stockAmount("1", "piece") }],
      });
      expect(backing.readSegmentedRevisionDependencies(newRevision).transfers.map((row) => row.transferId).sort()).toEqual(["T-mixed", "T-release"]);
      const dispatched = await inventory.transfers.dispatch({
        operationId: "dispatch-mixed", transferId: "T-mixed", occurredAtEpochMs: time2,
      });
      expect(backing.readSegmentedRevisionDependencies(oldRevision).transfers).toEqual([dispatched.transfer]);
      /** Dispatch refreshes the same transfer in both revision buckets before any receipt can repair a stale row. */
      const dispatchedCurrentTransfers = backing.readSegmentedRevisionDependencies(newRevision).transfers;
      expect(dispatchedCurrentTransfers).toHaveLength(2);
      expect(dispatchedCurrentTransfers).toEqual(expect.arrayContaining([dispatched.transfer, preparedRelease.transfer]));
      const partial = await inventory.transfers.receive({
        operationId: "receive-old-lines", transferId: "T-mixed", occurredAtEpochMs: time2,
        lines: [
          { lineId: "old-first", amount: stockAmount("1", "piece") },
          { lineId: "old-second", amount: stockAmount("1", "piece") },
        ],
      });
      expect(partial.transfer.status).toBe(InventoryTransferStatus.PartiallyReceived);
      // An unfinished transfer still retains all its source revisions, even for received lines.
      expect(backing.readSegmentedRevisionDependencies(oldRevision).transfers).toEqual([partial.transfer]);
      /** The same partial transfer remains in its other revision bucket beside the independent prepared transfer. */
      const currentTransfers = backing.readSegmentedRevisionDependencies(newRevision).transfers;
      expect(currentTransfers).toHaveLength(2);
      expect(currentTransfers).toEqual(expect.arrayContaining([partial.transfer, preparedRelease.transfer]));
      await inventory.transfers.receive({ operationId: "receive-rest", transferId: "T-mixed", occurredAtEpochMs: time3 });
      expect(backing.readSegmentedRevisionDependencies(oldRevision).transfers).toEqual([]);
      expect(backing.readSegmentedRevisionDependencies(newRevision).transfers.map((row) => row.transferId)).toEqual(["T-release"]);
      await inventory.transfers.release({ operationId: "release-transfer", transferId: "T-release", occurredAtEpochMs: time3 });
      expect(backing.readSegmentedRevisionDependencies(newRevision).transfers).toEqual([]);
      await inventory.transfers.prepare({
        operationId: "prepare-retained", transferId: "T-retained", occurredAtEpochMs: time3,
        transitPlacementNodeId: "transit", destinationPlacementNodeId: "destination",
        lines: [{ lineId: "old", from: source, itemRevisionId: oldRevision, amount: stockAmount("1", "piece") }],
      });
      if (!canonical) expect(worldRead).not.toHaveBeenCalled();
    } finally {
      worldRead?.mockRestore();
    }
    /** Explicit export/import must preserve current rows while excluding all retained terminal history. */
    const beforeMaterialization = backing.readSegmentedRevisionDependencies(oldRevision);
    const world = await backing.readWorld();
    expect(orderedDependencies(backing.readSegmentedRevisionDependencies(oldRevision))).toEqual(orderedDependencies(beforeMaterialization));
    expect(orderedDependencies(beforeMaterialization)).toEqual({
      reservations: [world.reservations.reservations["a-active"], world.reservations.reservations["z-active"]],
      counts: [world.counts.counts["C-old"]],
      transfers: [world.projection.transfers["T-retained"]],
    });
    const imported = createInMemoryInventoryDurableStorage({ initialWorld: world });
    const importedRead = vi.spyOn(imported, "readWorld").mockImplementation(async () => {
      throw new Error("Imported dependency lookup requested the whole world.");
    });
    try {
      for (const revision of [oldRevision, newRevision]) {
        expect(orderedDependencies(imported.readSegmentedRevisionDependencies(revision)))
          .toEqual(orderedDependencies(backing.readSegmentedRevisionDependencies(revision)));
      }
      expect(importedRead).not.toHaveBeenCalled();
    } finally {
      importedRead.mockRestore();
    }
  });

  it.each(["before", "after"] as const)("repairs terminal transfer postings at the same publication cut (%s)", /** Generic repair must finish the operation before an explicit release retry can resume it. */ async (timing) => {
    /** Interrupt the original publication once so repair can pass the same stage. */
    let interrupted = false;
    const storage = createInMemoryInventoryDurableStorage({
      failpoint: (point) => {
        if (!interrupted && point.operationId === "release-dependency" &&
            point.stage === InventoryStorageWriteStage.PublishWorld && point.timing === timing) {
          interrupted = true;
          throw new Error("Interrupted dependency publication.");
        }
      },
    });
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "repair-dependency-stock", occurredAtEpochMs: time0,
      to: loosePosition("source"), amount: stockAmount("4", "piece"),
    });
    const prepared = await inventory.transfers.prepare({
      operationId: "repair-dependency-prepare", transferId: "T-repair", occurredAtEpochMs: time1,
      transitPlacementNodeId: "transit", destinationPlacementNodeId: "destination",
      lines: [{ lineId: "stock", from: loosePosition("source"), amount: stockAmount("2", "piece") }],
    });
    const before = storage.readSegmentedStockHead();
    expect(storage.readSegmentedRevisionDependencies("item-a-v2").transfers).toEqual([prepared.transfer]);
    const command = { operationId: "release-dependency", transferId: "T-repair", occurredAtEpochMs: time2 };
    const worldRead = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
      throw new Error("Dependency repair requested the whole world.");
    });
    try {
      await expect(inventory.transfers.release(command)).rejects.toThrow("Interrupted dependency publication.");
      /** Freeze the original Release evidence before generic repair can complete it. */
      const retainedOperation = await storage.readOperation(command.operationId);
      /** Native publication retains the complete Release event in its Applying plan. */
      const retainedEvent = retainedOperation?.segmentedPlan?.event;
      /** The frozen Release plan owns the complete lifecycle payload independently of its live index. */
      const retainedTransfer = retainedOperation?.segmentedPlan?.transfer;
      if (retainedOperation === undefined || retainedEvent === undefined || retainedTransfer === undefined) throw new Error("Missing retained Release event or transfer before repair.");
      expect(retainedTransfer.status).toBe(InventoryTransferStatus.Released);
      expect(retainedOperation.state).toBe(InventoryDurableOperationState.Applying);
      expect(storage.readSegmentedRevisionDependencies("item-a-v2").transfers)
        .toEqual(timing === "before" ? [prepared.transfer] : []);
      expect(storage.readSegmentedStockHead()).toEqual({
        ...before,
        worldRevision: before.worldRevision + (timing === "before" ? 0 : 1),
        recordSequence: before.recordSequence + (timing === "before" ? 0 : 1),
      });
      expect(storage.readSegmentedTransfer("T-repair")?.status)
        .toBe(timing === "before" ? InventoryTransferStatus.Prepared : InventoryTransferStatus.Released);
      expect(storage.readSegmentedTransfer("T-repair"))
        .toEqual(timing === "before" ? prepared.transfer : retainedTransfer);
      /** Every partition retains the same complete source identity except for shipment ownership. */
      const sourcePosition = {
        ...loosePosition("source"),
        /** The original public receipt selected this active immutable definition. */
        itemRevisionId: "item-a-v2",
      };
      /** Read all item placements so stale transit or destination partitions cannot escape the assertion. */
      const itemRows = await inventory.read.positions({
        /** Include every physical partition of the released item. */
        itemId: "item-a",
      });
      expect(itemRows).toHaveLength(timing === "before" ? 2 : 1);
      expect(itemRows.map(
        /** Compare complete identities and exact quantities at the interrupted publication cut. */
        (row) => [row.key, row.measurements.primary.quantity],
      )).toEqual(expect.arrayContaining(timing === "before" ? [
        [sourcePosition, parseQuantity("2", "piece")],
        [{
          ...sourcePosition,
          /** The prepared shipment still owns two source pieces before publication. */
          transferId: "T-repair",
        }, parseQuantity("2", "piece")],
      ] : [[sourcePosition, parseQuantity("4", "piece")]]));
      /** Repair must return the receipt frozen by the interrupted Release. */
      const repairReceipts = await repairInventoryDurableOperations({ storage });
      expect(repairReceipts).toEqual([retainedOperation.receipt]);
      /** The completed release, rather than the earlier Prepare, owns the receipt and event returned on retry. */
      const repairedOperation = await storage.readOperation(command.operationId);
      expect(repairedOperation?.state).toBe(InventoryDurableOperationState.Completed);
      expect(repairedOperation?.receipt).toEqual(retainedOperation.receipt);
      expect(repairedOperation?.event).toEqual(retainedEvent);
      /** Repair must leave exactly the original free partition across every item placement. */
      const repairedRows = await inventory.read.positions({
        /** Keep the same item-wide coverage after the generic repair owner completes. */
        itemId: "item-a",
      });
      expect(repairedRows.map(
        /** A single complete source row excludes every stale tagged or misplaced partition. */
        (row) => [row.key, row.measurements.primary.quantity],
      )).toEqual([[sourcePosition, parseQuantity("4", "piece")]]);
      expect(storage.readSegmentedRevisionDependencies("item-a-v2").transfers).toEqual([]);
      expect(storage.readSegmentedTransfer("T-repair")?.status).toBe(InventoryTransferStatus.Released);
      expect(storage.readSegmentedTransfer("T-repair")).toEqual(retainedTransfer);
      expect(storage.readSegmentedStockHead()).toEqual({
        ...before, worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1,
      });
      const repairedHead = storage.readSegmentedStockHead();
      const replayed = await inventory.transfers.release(command);
      expect(replayed.replayed).toBe(true);
      expect(replayed.receipt).toEqual(retainedOperation.receipt);
      expect(replayed.event).toEqual(retainedEvent);
      expect(storage.readSegmentedStockHead()).toEqual(repairedHead);
      expect(await inventory.read.positions({
        /** Replay must preserve all item partitions, including absence outside source. */
        itemId: "item-a",
      })).toEqual(repairedRows);
      expect(storage.readSegmentedRevisionDependencies("item-a-v2").transfers).toEqual([]);
      expect(worldRead).not.toHaveBeenCalled();
    } finally {
      worldRead.mockRestore();
    }
  });
});
