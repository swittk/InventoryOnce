import { inventoryCatalogRootFromSnapshot } from "../src/storage-api.js";
import { performance } from "node:perf_hooks";

import { describe, expect, it, vi } from "vitest";

import {
  createInMemoryInventorySegmentedPositionStore,
  InventorySegmentRevisionConflictError,
} from "../src/segmented-state.js";
import { createInMemoryInventorySegmentedPlacementStore } from "../src/segmented-placement.js";
import {
  createInMemoryInventoryDurableStorage,
  InventoryDurableOperationState,
  InventoryStorageWriteStage,
} from "../src/storage.js";
import {
  canonicalForwardingStorage,
  clockAt,
  createTabletCatalog,
  createTestInventory,
  loosePosition,
  time0,
  time1,
  time2,
  time3,
} from "./test-fixtures.js";
import { stockAmount } from "../src/amounts.js";
import {
  inventoryStockPositionIdentity,
  InventoryStockWhereaboutsState,
  type InventoryStockPosition,
} from "../src/model.js";
import { parseQuantity } from "../src/quantity.js";
import { InventoryOptionalIdentityConstraintKind } from "../src/selectors.js";
import { InventoryDeficitPolicy, projectInventoryEvents } from "../src/projection.js";
import { defineScalarInventoryItem, inventoryCatalogSnapshot } from "../src/catalog.js";
import { commitInventoryEvent } from "../src/events.js";
import {
  createInventoryReceiptEvent,
  createInventoryReceiptManyEvent,
  createInventoryIssueEvent,
  createInventoryTransferEvent,
  createInventoryTransferManyEvent,
} from "../src/kernel.js";
import { emptyInventoryWorldState } from "../src/world.js";

/** Build one exact positive stock row for segmented-store tests. */
function segmentedPosition(input: {
  readonly lotId?: string;
  readonly placementNodeId: string;
  readonly serialId?: string;
}): InventoryStockPosition {
  return {
    key: {
      itemId: "item-a",
      itemRevisionId: "item-a-v2",
      placementNodeId: input.placementNodeId,
      ...(input.lotId === undefined ? {} : { lotId: input.lotId }),
      ...(input.serialId === undefined ? {} : { serialId: input.serialId }),
    },
    measurements: {
      primary: {
        axisId: "pieces",
        quantity: parseQuantity("1", "piece"),
      },
      independent: [],
    },
  };
}

/** Build one warehouse-scale segment with one movable unique carrier. */
function warehouseSegment(positionCount: number) {
  const positions: InventoryStockPosition[] = [];
  for (let index = 0; index < positionCount; index += 1) {
    positions.push(
      segmentedPosition({
        placementNodeId: "warehouse-bin",
        lotId: "LOT-" + String(index).padStart(8, "0"),
      })
    );
  }
  positions.push(
    segmentedPosition({
      placementNodeId: "zone-a",
      serialId: "WAREHOUSE-CARRIER",
    })
  );
  return createInMemoryInventorySegmentedPositionStore({
    positions,
    revision: 1,
  });
}

/** Repeatedly move one exact unique row so timer noise is averaged across many commits. */
function benchmarkCarrierMoves(
  positionCount: number,
  iterations: number
): number {
  const store = warehouseSegment(positionCount);
  let current = store.positivePositionBySerial(
    "item-a",
    "WAREHOUSE-CARRIER"
  );
  if (current === undefined) throw new Error("Missing benchmark carrier.");
  let currentId = inventoryStockPositionIdentity(current.key);
  const started = performance.now();
  for (let index = 0; index < iterations; index += 1) {
    const toPlacementNodeId = index % 2 === 0 ? "zone-b" : "zone-a";
    const next: InventoryStockPosition = {
      ...current,
      key: {
        ...current.key,
        placementNodeId: toPlacementNodeId,
      },
    };
    const result = store.replaceExactPosition({
      expectedRevision: store.revision(),
      fromPositionId: currentId,
      to: next,
    });
    currentId = result.toPositionId;
    current = next;
  }
  return (performance.now() - started) / iterations;
}

/** Assert the reference adapter's segmented mirror equals canonical published position truth. */
async function expectSegmentMatchesPublishedWorld(
  storage: ReturnType<typeof createInMemoryInventoryDurableStorage>
): Promise<void> {
  const world = await storage.readWorld();
  const segment = storage.readPositionSegment().materialize();
  expect(segment.positions).toEqual(world.projection.positions);
  expect(segment.positionIdsByItemId).toEqual(
    world.projection.positionIdsByItemId
  );
  expect(segment.positionIdsByItemRevisionId).toEqual(
    world.projection.positionIdsByItemRevisionId
  );
  expect(segment.positionIdsByPlacementNodeId).toEqual(
    world.projection.positionIdsByPlacementNodeId
  );
  expect(segment.positivePositionIdBySerialIdentity).toEqual(
    world.projection.positivePositionIdBySerialIdentity
  );
  expect(storage.readPositionSegment().revision()).toBe(world.revision);
}

describe("segmented inventory position store", () => {

  it.each([false, true])("rejects catalogue event-ID collisions before retaining an operation (canonical=%s)", async (canonical) => {
    const catalog = createTabletCatalog();
    /** A supported kernel fact may use an explicit event ID independently of its operation ID. */
    const retained = commitInventoryEvent({
      ...createInventoryReceiptEvent({
        catalog, operationId: "kernel-receipt", occurredAtEpochMs: time0,
        to: loosePosition("store"), amount: stockAmount("1", "piece"),
      }),
      eventId: "inventory:event:add-catalog",
    }, time1, 1);
    const snapshot = inventoryCatalogSnapshot(catalog);
    const initialWorld = {
      ...emptyInventoryWorldState(), revision: 1, catalog: snapshot,
      catalogCommitment: inventoryCatalogRootFromSnapshot(snapshot),
      projection: projectInventoryEvents({ catalog, events: [retained], deficitPolicy: InventoryDeficitPolicy.Reject }),
    };
    const backing = createInMemoryInventoryDurableStorage({ initialWorld });
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog);
    const item = defineScalarInventoryItem({ itemId: "added-item", revisionId: "added-item-v1", axisId: "pieces", unit: "piece" });
    /** One valid append whose generated event ID collides with the retained kernel fact. */
    const declaration = {
      operationId: "add-catalog", occurredAtEpochMs: time2,
      extension: { itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } },
    };
    const before = backing.readSegmentedStockHead();
    await expect(inventory.catalog.extend(declaration)).rejects.toThrow("eventId");
    expect(await backing.readOperation(declaration.operationId)).toBeUndefined();
    expect(await backing.listApplyingOperations({ limit: 10 })).toEqual([]);
    expect(backing.readSegmentedStockHead()).toEqual(before);
    expect(await backing.readWorld()).toEqual(initialWorld);

    /** Rejection leaves the shared writer available for a different valid publication. */
    const validDeclaration = { ...declaration, operationId: "after-collision" };
    const published = await inventory.catalog.extend(validDeclaration);
    expect(published.published).toBe(true);
    expect((await backing.readOperation(validDeclaration.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
    const accepted = backing.readSegmentedStockHead();
    expect(await inventory.catalog.extend(validDeclaration)).toEqual({ ...published, replayed: true });
    expect(backing.readSegmentedStockHead()).toEqual(accepted);
  });

  it.each([false, true])("rejects eventless catalogue reuse of a kernel operation identity (canonical=%s)", async (canonical) => {
    const catalog = createTabletCatalog();
    /** The retained fact has current kernel semantics but no originating durable replay receipt. */
    const receiptCommand = {
      catalog, operationId: "kernel-receive", occurredAtEpochMs: time0,
      to: loosePosition("store"), amount: stockAmount("1", "piece"),
    };
    const retained = commitInventoryEvent(createInventoryReceiptEvent(receiptCommand), time1, 1);
    const snapshot = inventoryCatalogSnapshot(catalog);
    const initialWorld = {
      ...emptyInventoryWorldState(), revision: 1, catalog: snapshot,
      catalogCommitment: inventoryCatalogRootFromSnapshot(snapshot),
      projection: projectInventoryEvents({ catalog, events: [retained], deficitPolicy: InventoryDeficitPolicy.Reject }),
    };
    const backing = createInMemoryInventoryDurableStorage({ initialWorld });
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog);
    const before = backing.readSegmentedStockHead();
    await expect(inventory.catalog.extend({
      operationId: receiptCommand.operationId, occurredAtEpochMs: time2, extension: {},
    })).rejects.toThrow("changed intent");
    expect(await backing.readOperation(receiptCommand.operationId)).toBeUndefined();
    expect(await backing.listApplyingOperations({ limit: 10 })).toEqual([]);
    expect(backing.readSegmentedStockHead()).toEqual(before);
    expect(await backing.readWorld()).toEqual(initialWorld);

    const fresh = { operationId: "fresh-noop", occurredAtEpochMs: time2, extension: {} };
    const noop = await inventory.catalog.extend(fresh);
    expect(noop).toEqual({
      receipt: { operationId: fresh.operationId, recordedAtEpochMs: time3, worldRevision: 2 },
      published: false, replayed: false,
    });
    expect((await backing.readOperation(fresh.operationId))?.receipt).toEqual(noop.receipt);
    const accepted = backing.readSegmentedStockHead();
    expect(await inventory.catalog.extend(fresh)).toEqual({ ...noop, replayed: true });
    await expect(inventory.catalog.extend({ ...fresh, metadata: { reason: "changed" } })).rejects.toThrow("changed intent");
    expect(backing.readSegmentedStockHead()).toEqual(accepted);

    /** The original physical command still binds the retained fact through the existing canonical owner. */
    const bound = await inventory.stock.receive(receiptCommand);
    expect(bound.event).toEqual(retained);
    expect(bound.receipt.eventId).toBe(retained.eventId);
    expect((await backing.readWorld()).projection).toEqual(initialWorld.projection);
  });



  for (const kind of ["count", "reservation"]) {
    it.each([false, true])("rejects eventless " + kind + " reuse of a kernel operation identity (canonical=%s)", async (canonical) => {
      const catalog = createTabletCatalog();
      /** Current kernel publication owns this identity before a durable receipt exists. */
      const receiptCommand = {
        catalog, operationId: "kernel-lifecycle-receive", occurredAtEpochMs: time0,
        to: loosePosition("store"), amount: stockAmount("5", "piece"),
      };
      const retained = commitInventoryEvent(createInventoryReceiptEvent(receiptCommand), time1, 1);
      const snapshot = inventoryCatalogSnapshot(catalog);
      const initialWorld = {
        ...emptyInventoryWorldState(), revision: 1, catalog: snapshot,
        catalogCommitment: inventoryCatalogRootFromSnapshot(snapshot),
        projection: projectInventoryEvents({ catalog, events: [retained], deficitPolicy: InventoryDeficitPolicy.Reject }),
      };
      const backing = createInMemoryInventoryDurableStorage({ initialWorld });
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog);
      /** Both commands are eventless and carry a different intent from the retained receipt. */
      const publish = (operationId: string, changed = false) => kind === "count"
        ? inventory.counts.start({
          operationId, countId: "identity-count", startedAtEpochMs: time2,
          selector: { itemId: "item-a", placementNodeIds: ["store"] },
          ...(changed ? { metadata: { reason: "changed" } } : {}),
        })
        : inventory.reservations.reserve({
          operationId, reservationId: "identity-claim", itemRevisionId: "item-a-v2",
          selector: { itemId: "item-a", placementNodeIds: ["store"] },
          requested: parseQuantity("1", "piece"), createdAtEpochMs: time2,
          ...(changed ? { metadata: { reason: "changed" } } : {}),
        });
      const before = backing.readSegmentedStockHead();
      /** Separate public planning reads from the explicit world comparisons below. */
      const world = vi.spyOn(backing, "readWorld");
      await expect(publish(receiptCommand.operationId)).rejects.toThrow("changed intent");
      if (!canonical) expect(world).not.toHaveBeenCalled();
      expect(await backing.readOperation(receiptCommand.operationId)).toBeUndefined();
      expect(await backing.listApplyingOperations({ limit: 10 })).toEqual([]);
      expect(backing.readSegmentedStockHead()).toEqual(before);
      expect(backing.readSegmentedCountState({ countId: "identity-count" })).toEqual({});
      expect(backing.readSegmentedReservationState({ reservationId: "identity-claim" })).toEqual({});
      expect(await backing.readWorld()).toEqual(initialWorld);
      world.mockClear();

      /** A fresh identity publishes its own eventless receipt and replays before mutable lifecycle checks. */
      const fresh = await publish("fresh-lifecycle");
      expect(fresh.replayed).toBe(false);
      expect(fresh.event).toBeUndefined();
      expect(fresh.receipt.eventId).toBeUndefined();
      expect(fresh.receipt.worldRevision).toBe(2);
      expect((await backing.readOperation("fresh-lifecycle"))?.state).toBe(InventoryDurableOperationState.Completed);
      if (kind === "count") {
        /** Inspect the fresh public count before replay could conceal an incorrect snapshot cut. */
        const count = await inventory.read.count("identity-count");
        expect(count?.snapshotRecordSequence).toBe(before.recordSequence);
      } else {
        /** Inspect the fresh public claim before comparing it with its own replay result. */
        const reservation = await inventory.read.reservation("identity-claim");
        expect(reservation?.requested).toEqual(parseQuantity("1", "piece"));
        expect(reservation?.selector).toEqual({
          /** The one-piece claim belongs only to the received item. */
          itemId: "item-a",
          /** Freeze eligibility to the exact scalar revision requested by this reservation. */
          itemRevisionIds: ["item-a-v2"],
          /** The canonical selector must retain only the requested direct placement. */
          placement: {
            /** Permit the explicit direct node rather than all placed stock. */
            kind: InventoryOptionalIdentityConstraintKind.Allowed,
            /** Store is the sole direct placement admitted by the public declaration. */
            valueIds: ["store"],
          },
          /** Preserve the canonical allowed-placement shorthand for the same exact scope. */
          placementNodeIds: ["store"],
        });
      }
      const accepted = backing.readSegmentedStockHead();
      expect(await publish("fresh-lifecycle")).toEqual({ ...fresh, replayed: true });
      await expect(publish("fresh-lifecycle", true)).rejects.toThrow("changed intent");
      expect(backing.readSegmentedStockHead()).toEqual(accepted);
      expect(backing.readSegmentedEvent(retained.eventId)).toEqual(retained);
      if (!canonical) expect(world).not.toHaveBeenCalled();
      world.mockRestore();
      expect((await backing.readWorld()).projection).toEqual(initialWorld.projection);
    });
  }

  it("captures historical deficit revisions for an omission with no current stock delta", /** Preserve the exact historical shortage interval and its independently known one-piece peak. */ async () => {
    const catalog = createTabletCatalog();
    const canonicalStorage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonicalForwardingStorage(canonicalStorage), catalog, undefined, InventoryDeficitPolicy.Record);
    const position = loosePosition("historical-interval");
    const amount = stockAmount("1", "piece");
    await inventory.stock.recordHistorical({
      operationId: "retained-pair", occurredAtEpochMs: time2,
      reason: "Record the earlier opening and closing movements.",
      assertions: [
        { assertionId: "retained-open", assert: (plans) => plans.receive({ occurredAtEpochMs: time0, to: position, amount }) },
        { assertionId: "retained-close", assert: (plans) => plans.issue({ occurredAtEpochMs: time0 + 40, from: position, amount }) },
      ],
    });
    const issue = await inventory.stock.issue({ operationId: "interval-issue", occurredAtEpochMs: time0 + 10, from: position, amount });
    const receipt = await inventory.stock.receive({ operationId: "interval-receipt", occurredAtEpochMs: time0 + 30, to: position, amount });
    const before = await canonicalStorage.readWorld();
    const omitted = await inventory.stock.recordHistorical({
      operationId: "omit-retained-pair", occurredAtEpochMs: time3,
      reason: "Both retained assertions duplicate external records.",
      assertions: [], omittedAssertionIds: ["retained-open", "retained-close"],
    });
    expect(omitted.event.stockEffects).toEqual([]);
    expect(omitted.event.positiveLayerProvenanceOverrides).toEqual([]);
    expect(omitted.event.historicalRepair?.assertions).toEqual([]);
    expect(omitted.event.historicalImpact?.deficits).toMatchObject([{
      itemRevisionId: "item-a-v2", position: { ...position, itemRevisionId: "item-a-v2" },
      startedByEventId: issue.event.eventId, startedAtEpochMs: time0 + 10,
      endedByEventId: receipt.event.eventId, endedAtEpochMs: time0 + 30,
      // Omitting the retained pair leaves exactly the intervening one-piece issue unbacked.
      maximumDeficit: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
    }]);
    const operation = await canonicalStorage.readOperation("omit-retained-pair");
    if (operation === undefined) throw new Error("Missing the admitted historical operation.");
    const native = createInMemoryInventoryDurableStorage({ initialWorld: before });
    const head = native.readSegmentedStockHead();
    /** Exercise the optional native publisher with the canonical builder's real event and intent. */
    const input = {
      catalogRoot: head.catalogRoot, operationId: operation.operationId,
      intentFingerprint: operation.intentFingerprint, recordedAtEpochMs: operation.recordedAtEpochMs,
      expectedWorldRevision: head.worldRevision, expectedRecordSequence: head.recordSequence,
      deficitPolicy: InventoryDeficitPolicy.Record, event: omitted.event,
    };
    const world = vi.spyOn(native, "readWorld");
    const published = await native.commitSegmentedStockEvent(input);
    expect(published).toMatchObject({ worldRevision: before.revision + 1, replayed: false, event: omitted.event });
    expect(world).not.toHaveBeenCalled();
    world.mockRestore();
    expect(await native.readWorld()).toEqual(await canonicalStorage.readWorld());
    const accepted = native.readSegmentedStockHead();
    expect(await native.commitSegmentedStockEvent(input)).toEqual({ ...published, replayed: true });
    expect(native.readSegmentedStockHead()).toEqual(accepted);
  });

  it.each(["correction", "historical repair"])("resumes an unrelated Applying receipt before replanning %s", async (kind) => {
    let interrupted = false;
    const storage = createInMemoryInventoryDurableStorage({
      /** Keep one valid unrelated receipt frozen but unpublished at the shared head. */
      failpoint: (point) => {
        if (!interrupted && point.operationId === "history-peer" && point.stage === InventoryStorageWriteStage.Begin && point.timing === "after") {
          interrupted = true;
          throw new Error("Interrupted unrelated receipt.");
        }
      },
    });
    const inventory = createTestInventory(storage);
    const original = await inventory.stock.receive({ operationId: "history-original", occurredAtEpochMs: time0,
      to: loosePosition("selected"), amount: stockAmount("2", "piece") });
    const before = storage.readSegmentedStockHead();
    await expect(inventory.stock.receive({ operationId: "history-peer", occurredAtEpochMs: time1,
      to: loosePosition("unrelated"), amount: stockAmount("1", "piece") })).rejects.toThrow("Interrupted unrelated receipt.");
    expect((await storage.readOperation("history-peer"))?.state).toBe(InventoryDurableOperationState.Applying);
    expect(storage.readSegmentedStockHead()).toEqual(before);
    /** Both historical envelopes must rebuild after recovery advances the accepted head. */
    const record = () => kind === "correction"
      ? inventory.stock.correct({ operationId: "history-change", occurredAtEpochMs: time2,
        correctsEventId: original.event.eventId, reason: "The selected receipt contained one piece.",
        replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0, to: loosePosition("selected"), amount: stockAmount("1", "piece") }) })
      : inventory.stock.recordHistorical({ operationId: "history-change", occurredAtEpochMs: time2,
        reason: "One earlier selected receipt was omitted.",
        assertions: [{ assertionId: "history-omitted-receipt", assert: (plans) => plans.receive({
          occurredAtEpochMs: time0 + 1, to: loosePosition("selected"), amount: stockAmount("1", "piece") }) }] });
    const result = await record();
    expect(result.receipt.worldRevision).toBe(before.worldRevision + 2);
    expect((await storage.readOperation("history-peer"))?.state).toBe(InventoryDurableOperationState.Completed);
    expect((await storage.readOperation("history-change"))?.baseRevision).toBe(before.worldRevision + 1);
    expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["unrelated"] }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
    expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["selected"] }))[0]?.measurements.primary.quantity).toEqual(parseQuantity(kind === "correction" ? "1" : "3", "piece"));
    const published = storage.readSegmentedStockHead();
    expect(await record()).toEqual({ ...result, replayed: true });
    expect(storage.readSegmentedStockHead()).toEqual(published);
    await expectSegmentMatchesPublishedWorld(storage);
  });


  it.each(["completed-changed", "completed-exact", "applying-exact"])(
    "reads one exact retained operation before comparing original retry intent (%s)",
    async (retry) => {
      /** A real interrupted facade command supplies the Applying record without hand-built storage state. */
      let interrupt = retry === "applying-exact";
      const storage = createInMemoryInventoryDurableStorage({
        failpoint: ({ operationId, stage, timing }) => {
          if (interrupt && operationId === "large-retry" && stage === InventoryStorageWriteStage.Event && timing === "after") {
            interrupt = false;
            throw new Error("interrupt after retained event");
          }
        },
      });
      const catalog = createTabletCatalog();
      const inventory = createTestInventory(storage, catalog);
      const command = {
        operationId: "large-retry", occurredAtEpochMs: time0,
        lines: Array.from({ length: 32 }, (_, index) => ({
          to: loosePosition("retry-bin-" + index), amount: stockAmount("1", "piece"),
        })),
      };
      if (retry === "applying-exact") {
        await expect(inventory.stock.receiveMany(command)).rejects.toThrow("interrupt after retained event");
      } else {
        await inventory.stock.receiveMany(command);
      }
      const operation = await storage.readOperation(command.operationId);
      if (operation?.event === undefined) throw new Error("Expected the retained public receipt event.");
      expect(operation.state).toBe(retry === "applying-exact"
        ? InventoryDurableOperationState.Applying : InventoryDurableOperationState.Completed);
      const before = await storage.readWorld();
      /** Count copies of the real retained event both directly and inside its operation record. */
      const copies = vi.spyOn(globalThis, "structuredClone");
      let retainedEventCopies = 0;
      try {
        if (retry === "completed-changed") {
          await expect(inventory.stock.receiveMany({
            ...command,
            lines: command.lines.map((line, index) => index === 0 ? { ...line, amount: stockAmount("2", "piece") } : line),
          })).rejects.toThrow();
        } else if (retry === "completed-exact") {
          const result = await inventory.stock.receiveMany(command);
          expect(result.replayed).toBe(true);
          expect(result.event).toEqual(operation.event);
        } else {
          // Exercise the native decline with the facade's own admitted event and frozen intent.
          expect(await storage.commitSegmentedStockEvent({
            catalogRoot: storage.readSegmentedStockHead().catalogRoot, operationId: operation.operationId,
            intentFingerprint: operation.intentFingerprint, recordedAtEpochMs: operation.recordedAtEpochMs,
            deficitPolicy: InventoryDeficitPolicy.Reject, event: operation.event,
          })).toBeUndefined();
        }
        retainedEventCopies = copies.mock.calls.filter(([value]) => {
          const event = typeof value === "object" && value !== null && "event" in value ? value.event : value;
          return typeof event === "object" && event !== null && "eventId" in event && event.eventId === operation.event?.eventId &&
            "recordSequence" in event && event.recordSequence === operation.event?.recordSequence;
        }).length;
      } finally {
        copies.mockRestore();
      }
      expect(await storage.readWorld()).toEqual(before);
      console.log(JSON.stringify({ retry, retainedEventCopies, retainedEffects: operation.event.stockEffects.length }));
      if (retry === "applying-exact") expect(retainedEventCopies).toBe(0);
      else expect(retainedEventCopies).toBe(1);
      if (retry === "applying-exact") {
        expect((await storage.readOperation(command.operationId))?.state).toBe(InventoryDurableOperationState.Applying);
        await inventory.stock.receiveMany(command);
        expect((await storage.readOperation(command.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
      }
      const after = await storage.readWorld();
      expect(after.revision).toBe(before.revision + (retry === "applying-exact" ? 1 : 0));
      expect(await inventory.stock.receiveMany(command)).toMatchObject({ replayed: true });
      expect(await storage.readWorld()).toEqual(after);
      const rows = await inventory.read.positions({ itemId: "item-a" });
      expect(rows).toHaveLength(32);
      for (const row of rows) expect(row.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
    },
  );

  it("reports a stale stock-effects revision before evaluating its old placement witness", async () => {
    const planner = createTestInventory(undefined, undefined, undefined, InventoryDeficitPolicy.Record);
    const concurrent = createTestInventory(undefined, undefined, undefined, InventoryDeficitPolicy.Record);
    const amount = stockAmount("1", "piece");
    const to = loosePosition("source");
    for (const inventory of [planner, concurrent]) {
      await inventory.stock.receive({ operationId: "stale-stock-receive", occurredAtEpochMs: time0, to, amount });
    }
    const positions = await planner.read.positions({ itemId: "item-a" });
    const segment = createInMemoryInventorySegmentedPositionStore({
      revision: 1, positions,
      positiveLayerStarts: Object.fromEntries(positions.map((position) => [inventoryStockPositionIdentity(position.key), time0])),
    });
    const { event: planned } = await planner.placement.moveContents({
      operationId: "stale-stock-plan", occurredAtEpochMs: time2, nodeId: "source", into: "destination",
    });
    const { event: issue } = await concurrent.stock.issue({
      operationId: "stale-stock-concurrent", occurredAtEpochMs: time1, from: loosePosition("source"), amount,
    });
    segment.applyStockEffects({ expectedRevision: 1, nextRevision: 2, event: issue, deficitPolicy: InventoryDeficitPolicy.Record });
    expect(() => segment.applyStockEffects({
      expectedRevision: 1, nextRevision: 2, event: planned, deficitPolicy: InventoryDeficitPolicy.Record,
    })).toThrow(InventorySegmentRevisionConflictError);
    expect(segment.revision()).toBe(2);
  });

  it.each(["unknown", "known-earlier", "known-later", "empty", "source-unknown"])(
    "preserves seeded destination FIFO evidence during a conserved arrival (%s)",
    async (kind) => {
      const inventory = createTestInventory();
      const source = loosePosition("age-source");
      const destination = loosePosition("age-destination");
      await inventory.stock.receive({
        operationId: "age-source", occurredAtEpochMs: time0 + 20, to: source, amount: stockAmount("2", "piece"),
      });
      if (kind !== "empty") await inventory.stock.receive({
        operationId: "age-destination", occurredAtEpochMs: kind === "known-later" ? time0 + 25 : time0 + 10,
        to: destination, amount: stockAmount("1", "piece"),
      });
      const world = await inventory.read.world();
      const sourceId = inventoryStockPositionIdentity({ ...source, itemRevisionId: "item-a-v2" });
      const destinationId = inventoryStockPositionIdentity({ ...destination, itemRevisionId: "item-a-v2" });
      const positiveLayerStarts = { ...world.projection.positiveLayerStartedAtEpochMsByPositionId };
      if (kind === "unknown") delete positiveLayerStarts[destinationId];
      if (kind === "source-unknown") delete positiveLayerStarts[sourceId];
      const seed = {
        revision: world.revision, positions: Object.values(world.projection.positions), positiveLayerStarts,
      };
      const before = structuredClone(seed);
      const segment = createInMemoryInventorySegmentedPositionStore(seed);
      const { event } = await inventory.stock.transfer({
        operationId: "age-transfer", occurredAtEpochMs: time1,
        from: source, toPlacementNodeId: "age-destination", amount: stockAmount("1", "piece"),
      });
      const input = {
        expectedRevision: world.revision, nextRevision: world.revision + 1, event,
        deficitPolicy: InventoryDeficitPolicy.Reject,
      };
      if (kind === "source-unknown") {
        expect(() => segment.applyStockEffects(input)).toThrow(/Conserved FIFO provenance source/);
        expect(segment.revision()).toBe(world.revision);
        expect(segment.position(sourceId)?.measurements.primary.quantity).toEqual(parseQuantity("2", "piece"));
        expect(segment.position(destinationId)?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));
      } else {
        segment.applyStockEffects(input);
        expect(segment.position(destinationId)?.measurements.primary.quantity)
          .toEqual(parseQuantity(kind === "empty" ? "1" : "2", "piece"));
        expect(segment.positiveLayerStart(destinationId))
          .toBe(kind === "unknown" ? undefined : kind === "known-earlier" ? time0 + 10 : time0 + 20);
        expect(segment.positiveLayerStart(sourceId)).toBe(time0 + 20);
      }
      expect(seed).toEqual(before);
    },
  );

  it("keeps the FIFO start unknown when a receipt tops up an already-positive seeded row", async () => {
    const inventory = createTestInventory();
    const to = loosePosition("seeded-age");
    const amount = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "seeded-age-open", occurredAtEpochMs: time0, to, amount });
    const [position] = await inventory.read.positions({ itemId: "item-a" });
    if (position === undefined) throw new Error("Missing the seeded row.");
    const id = inventoryStockPositionIdentity(position.key);
    const seeded = createInMemoryInventorySegmentedPositionStore({ revision: 1, positions: [position] });
    const empty = createInMemoryInventorySegmentedPositionStore({ revision: 1 });
    const { event } = await inventory.stock.receive({ operationId: "seeded-age-topup", occurredAtEpochMs: time1, to, amount });
    const effect = { expectedRevision: 1, nextRevision: 2, event, deficitPolicy: InventoryDeficitPolicy.Reject };

    seeded.applyStockEffects(effect);
    empty.applyStockEffects(effect);

    expect(seeded.position(id)?.measurements.primary.quantity).toEqual(parseQuantity("2", "piece"));
    expect(seeded.positiveLayerStart(id)).toBeUndefined();
    expect(empty.positiveLayerStart(id)).toBe(time1);
  });

  it("publishes a validated age-only correction with its exact segment revision", async () => {
    const inventory = createTestInventory();
    const to = loosePosition("age-only", { lotId: "age-only-lot" });
    const amount = stockAmount("1", "piece");
    const receipt = await inventory.stock.receive({ operationId: "age-only-open", occurredAtEpochMs: time1, to, amount });
    const position = (await inventory.read.positions({ itemId: "item-a" }))[0];
    if (position === undefined) throw new Error("Expected the opened position.");
    const id = inventoryStockPositionIdentity(position.key);
    const segment = createInMemoryInventorySegmentedPositionStore({
      revision: 1, positions: [position], positiveLayerStarts: { [id]: time1 },
    });
    const correction = await inventory.stock.correct({
      operationId: "age-only-correction", occurredAtEpochMs: time2,
      correctsEventId: receipt.event.eventId, reason: "The receipt occurred earlier.",
      replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0, to, amount }),
    });
    expect(correction.event.stockEffects).toEqual([]);
    expect(correction.event.positiveLayerProvenanceOverrides).toEqual([{ position: position.key, startedAtEpochMs: time0 }]);
    segment.applyStockEffects({
      expectedRevision: 1, nextRevision: 2, event: correction.event, deficitPolicy: InventoryDeficitPolicy.Reject,
    });
    expect(segment.revision()).toBe(2);
    expect(segment.position(id)).toEqual(position);
    expect(segment.positiveLayerStart(id)).toBe(time0);
  });

  it("returns a frozen reader capability without writable segment methods or stock aliases", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "reader-capability-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("a"),
      amount: stockAmount("2", "piece"),
    });
    const reader = storage.readPositionSegment();
    expect(Object.isFrozen(reader)).toBe(true);
    for (const mutationName of [
      "applyDelta",
      "applyStockEffects",
      "replaceExactPosition",
    ]) {
      expect(Reflect.get(reader, mutationName)).toBeUndefined();
    }

    const result = reader.positionsByPlacement("a")[0];
    if (result === undefined) throw new Error("Missing reader test row.");
    Reflect.set(result.key, "placementNodeId", "caller-mutated");
    expect(reader.positionsByPlacement("a")[0]?.key.placementNodeId).toBe("a");

    const initialRevision = reader.revision();
    await inventory.stock.transfer({
      operationId: "reader-capability-move",
      occurredAtEpochMs: time1,
      from: loosePosition("a"),
      toPlacementNodeId: "b",
      amount: stockAmount("1", "piece"),
    });
    // The reader tracks the currently published segment, not a frozen snapshot.
    expect(reader.revision()).toBe(initialRevision + 1);
    expect(reader.positionsByPlacement("a")).toHaveLength(1);
    expect(reader.positionsByPlacement("b")).toHaveLength(1);
    expect((await inventory.read.world()).revision).toBe(initialRevision + 1);
  });

  it("keeps a previously issued reader bound to the current backing segment", () => {
    const storage = createInMemoryInventoryDurableStorage();
    const reader = storage.readPositionSegment();
    const replacement = createInMemoryInventorySegmentedPositionStore({
      revision: 17,
      positions: [segmentedPosition({
        lotId: "REBUILT-LOT",
        placementNodeId: "rebuilt-room",
      })],
    });
    // Migration publication replaces this private store. Simulate only that
    // backing-store swap to verify the read capability doesn't retain an old
    // store reference; publication/repair semantics have separate tests.
    Reflect.set(storage, "positionSegment", replacement);
    expect(reader.revision()).toBe(17);
    expect(reader.contentRoot()).toBe(replacement.contentRoot());
    expect(reader.positionsByPlacement("rebuilt-room")).toEqual(
      replacement.positionsByPlacement("rebuilt-room")
    );
    expect(reader.positionsByPlacement("unplaced")).toEqual([]);
    expect(Reflect.get(reader, "applyStockEffects")).toBeUndefined();
  });

  it("does not expose archived event aliases when replay switches from the canonical path", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    // Serialized receipt uses canonical validation; its exact retry reaches the
    // common idempotency lookup before the segmented eligibility filter.
    const command = {
      operationId: "replay-canonical-alias",
      occurredAtEpochMs: time0,
      to: loosePosition("a", { serialId: "SERIAL-REPLAY" }),
      amount: stockAmount("1", "piece"),
    } as const;
    const first = await inventory.stock.receive(command);
    const replay = await inventory.stock.receive(command);
    const position = replay.event.stockEffects[0]?.position;
    if (position === undefined) throw new Error("Expected serialized receipt effect.");
    // JavaScript callers may mutate a defensive result even though the TS view
    // is readonly; the archived event must remain the original fact either way.
    Reflect.set(position, "placementNodeId", "caller-mutated");
    expect((await storage.readOperation(command.operationId))?.event)
      .toEqual(first.event);
    expect((await inventory.stock.receive(command)).event).toEqual(first.event);
  });

  it("never enumerates completed operation history when committing or listing work to repair", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    for (let index = 0; index < 2_000; index += 1) {
      await inventory.stock.receive({
        operationId: "history-seed-" + index,
        occurredAtEpochMs: time0,
        to: loosePosition("a"),
        amount: stockAmount("1", "piece"),
      });
    }
    // Observe traversal only. All records are produced by public commands and
    // retain their real values; the spy does not replace or forge adapter state.
    const archive = Reflect.get(storage, "operations");
    const migrationArchive = Reflect.get(storage, "migrationManifests");
    const values = vi.spyOn(Map.prototype, "values");
    try {
      for (let index = 0; index < 10; index += 1) {
        await inventory.stock.transfer({
          operationId: "history-tail-" + index,
          occurredAtEpochMs: time1,
          from: loosePosition(index % 2 === 0 ? "a" : "b"),
          toPlacementNodeId: index % 2 === 0 ? "b" : "a",
          amount: stockAmount("1", "piece"),
        });
      }
      expect(await storage.listApplyingOperations({ limit: 10 })).toEqual([]);
      expect(await storage.listApplyingMigrationManifests({ limit: 10 })).toEqual([]);
      expect(values.mock.contexts.filter((context) =>
        context === archive || context === migrationArchive
      )).toHaveLength(0);
    } finally {
      values.mockRestore();
    }
    expect(storage.readPositionSegment().positionsByPlacement("a")[0]
      ?.measurements.primary.quantity.amountMinor).toBe(2_000);
  }, 20_000);

  it("rejects a changed receipt retry after snapshot restore without changing stock or revision", async () => {
    const original = createTestInventory();
    const command = {
      operationId: "restored-receipt-retry",
      occurredAtEpochMs: time0,
      to: loosePosition("a"),
      amount: stockAmount("3", "piece"),
    } as const;
    await original.stock.receive(command);
    const exported = await original.read.world();
    const storage = createInMemoryInventoryDurableStorage({ initialWorld: exported });
    const restored = createTestInventory(storage);
    const before = storage.readPositionSegment().materialize();
    const beforeRevision = storage.readPositionSegment().revision();
    await expect(restored.stock.receive({
      ...command,
      amount: stockAmount("4", "piece"),
    })).rejects.toThrow();
    expect(storage.readPositionSegment().revision()).toBe(beforeRevision);
    expect(storage.readPositionSegment().materialize()).toEqual(before);
    expect(await storage.readWorld()).toEqual(exported);
  });

  it("allows exact event replay after snapshot restore without applying stock twice", async () => {
    const original = createTestInventory();
    const command = {
      operationId: "restored-exact-receipt",
      occurredAtEpochMs: time0,
      to: loosePosition("a"),
      amount: stockAmount("3", "piece"),
    } as const;
    await original.stock.receive(command);
    const exported = await original.read.world();
    const storage = createInMemoryInventoryDurableStorage({ initialWorld: exported });
    const restored = createTestInventory(storage);
    const before = storage.readPositionSegment().materialize();
    await restored.stock.receive(command);
    expect(storage.readPositionSegment().materialize()).toEqual(before);
    await expectSegmentMatchesPublishedWorld(storage);
  });

  /** Exact current-kernel facts include completed lot/serial transfers with no remaining source. */
  const kernelRetryCases = [
    { kind: "receive", tracking: "plain" },
    { kind: "issue", tracking: "plain" },
    { kind: "transfer", tracking: "lot" },
    { kind: "transfer", tracking: "serial" },
    { kind: "transferMany", tracking: "lot" },
    { kind: "transferMany", tracking: "serial" },
  ] as const;
  for (const canonical of [false, true]) {
    for (const policy of [InventoryDeficitPolicy.Reject, InventoryDeficitPolicy.Record]) {
      for (const { kind, tracking } of kernelRetryCases) {
        it("records a present receipt for an unchanged kernel fact: " + kind + "/" + tracking + ", policy=" + policy + ", canonical=" + canonical, async () => {
          const catalog = createTabletCatalog();
          const position = {
            itemId: "item-a",
            itemRevisionId: catalog.activeItem("item-a").revisionId,
            placementNodeId: "kernel-source",
            ...(tracking === "serial" ? { serialId: "KERNEL-S" } : tracking === "lot" ? { lotId: "KERNEL-L" } : {}),
          };
          const sources = kind === "transferMany" ? [
            position,
            { ...position, placementNodeId: "kernel-other-source", ...(tracking === "serial" ? { serialId: "KERNEL-T" } : {}) },
          ] : [position];
          /** Keep the batch's exact routes disjoint. */
          const destination = (index: number) => index === 0 ? "kernel-destination" : "kernel-other-destination";
          const target = {
            catalog, operationId: "kernel-target", occurredAtEpochMs: time1, amount: stockAmount("1", "piece"),
          };
          const targetDraft = kind === "receive"
            ? createInventoryReceiptEvent({ ...target, to: position })
            : kind === "issue"
              ? createInventoryIssueEvent({ ...target, from: position })
              : kind === "transfer"
                ? createInventoryTransferEvent({ ...target, from: position, toPlacementNodeId: destination(0) })
                : createInventoryTransferManyEvent({
                  catalog, operationId: target.operationId, occurredAtEpochMs: time1,
                  lines: sources.map((from, index) => ({ from, toPlacementNodeId: destination(index), amount: target.amount })),
                });
          const seed = kind === "transferMany"
            ? createInventoryReceiptManyEvent({
              catalog, operationId: "kernel-seed", occurredAtEpochMs: time0,
              lines: sources.map((to) => ({ to, amount: stockAmount("1", "piece") })),
            })
            : createInventoryReceiptEvent({
              catalog, operationId: "kernel-seed", occurredAtEpochMs: time0, to: position, amount: stockAmount("1", "piece"),
            });
          const events = [
            seed,
            targetDraft,
            createInventoryReceiptEvent({
              catalog, operationId: "kernel-later", occurredAtEpochMs: time2,
              to: { itemId: position.itemId, placementNodeId: "unrelated" },
              itemRevisionId: position.itemRevisionId,
              amount: stockAmount("1", "piece"),
            }),
          ].map((event, index) => commitInventoryEvent(event, time3, index + 1));
          const initialWorld = {
            ...emptyInventoryWorldState(), revision: 3, catalog: inventoryCatalogSnapshot(catalog), catalogCommitment: inventoryCatalogRootFromSnapshot(inventoryCatalogSnapshot(catalog)),
            projection: projectInventoryEvents({ catalog, events, deficitPolicy: policy }),
          };
          const backing = createInMemoryInventoryDurableStorage({ initialWorld });
          // Binding a retained fact must not require the retry clock to match its original record time.
          const inventory = createTestInventory(
            canonical ? canonicalForwardingStorage(backing) : backing, catalog, clockAt(time3 + 1), policy
          );
          /** Retry with the same intent or a valid changed amount/destination. */
          const retry = (changed: boolean) => {
            const command = { operationId: target.operationId, occurredAtEpochMs: time1 };
            if (kind === "receive") return inventory.stock.receive({ ...command, to: position, amount: stockAmount(changed ? "2" : "1", "piece") });
            if (kind === "issue") return inventory.stock.issue({ ...command, from: position, amount: stockAmount(changed ? "2" : "1", "piece") });
            if (kind === "transfer") return inventory.stock.transfer({
              ...command, from: position, toPlacementNodeId: changed ? "changed-destination" : destination(0), amount: target.amount,
            });
            return inventory.stock.transferMany({
              ...command,
              lines: sources.map((from, index) => ({
                from, toPlacementNodeId: changed && index === 0 ? "changed-destination" : destination(index), amount: target.amount,
              })),
            });
          };
          await expect(retry(true)).rejects.toThrow("changed intent");
          expect(await backing.readWorld()).toEqual(initialWorld);
          expect(await backing.readOperation(target.operationId)).toBeUndefined();

          const first = await retry(false);
          expect(first.replayed).toBe(false);
          expect(first.receipt).toEqual({
            operationId: target.operationId, eventId: targetDraft.eventId, recordedAtEpochMs: time3, worldRevision: 4,
          });
          expect(first.event).toEqual(events[1]);
          const published = await backing.readWorld();
          expect(published.revision).toBe(4);
          expect(published.projection).toEqual(initialWorld.projection);
          await expectSegmentMatchesPublishedWorld(backing);

          const repeated = await retry(false);
          expect(repeated.replayed).toBe(true);
          expect(repeated.receipt).toEqual(first.receipt);
          expect(repeated.event).toEqual(first.event);
          expect(await backing.readWorld()).toEqual(published);
          await expect(retry(true)).rejects.toThrow("changed intent");
          expect(await backing.readWorld()).toEqual(published);
          if (tracking === "serial" && policy === InventoryDeficitPolicy.Record) {
            await expect(inventory.stock.transfer({
              operationId: "new-unbacked-serial", occurredAtEpochMs: time2,
              from: position, toPlacementNodeId: "changed-destination", amount: target.amount,
            })).rejects.toThrow("Unwitnessed transfer cannot claim a serial identity");
            expect(await backing.readWorld()).toEqual(published);
            expect(await backing.readOperation("new-unbacked-serial")).toBeUndefined();
          }
        });
      }
    }
  }

  it("keeps the adapter segmented mirror exact across normal stock lifecycle publication", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receiveMany({
      operationId: "segmented-mirror-receive",
      occurredAtEpochMs: time0,
      lines: [
        {
          to: loosePosition("store", { lotId: "SEG-A" }),
          amount: stockAmount("2", "piece"),
        },
        {
          to: loosePosition("store", { lotId: "SEG-B" }),
          amount: stockAmount("1", "piece"),
        },
      ],
    });
    await expectSegmentMatchesPublishedWorld(storage);

    await inventory.stock.transfer({
      operationId: "segmented-mirror-transfer",
      occurredAtEpochMs: time1,
      from: loosePosition("store", { lotId: "SEG-A" }),
      toPlacementNodeId: "room",
      amount: stockAmount("1", "piece"),
    });
    await expectSegmentMatchesPublishedWorld(storage);

    const roomRow = (
      await inventory.read.positions({
        itemId: "item-a",
        placementNodeIds: ["room"],
        lotIds: ["SEG-A"],
      })
    )[0];
    if (roomRow === undefined) throw new Error("Expected transferred row.");
    await inventory.stock.detach({
      operationId: "segmented-mirror-detach",
      occurredAtEpochMs: time2,
      from: roomRow.key,
      amount: stockAmount("1", "piece"),
    });
    await expectSegmentMatchesPublishedWorld(storage);

    const detached = (await inventory.read.whereabouts())[0]?.currentPositions[0];
    if (detached === undefined) throw new Error("Expected detached row.");
    await inventory.stock.markMissing({
      operationId: "segmented-mirror-missing",
      occurredAtEpochMs: time2,
      from: detached.key,
      amount: stockAmount("1", "piece"),
    });
    await expectSegmentMatchesPublishedWorld(storage);

    const missing = (await inventory.read.whereabouts())[0]?.currentPositions[0];
    if (missing === undefined) throw new Error("Expected missing row.");
    await inventory.stock.place({
      operationId: "segmented-mirror-place",
      occurredAtEpochMs: time3,
      from: missing.key,
      into: "room",
      amount: stockAmount("1", "piece"),
    });
    await expectSegmentMatchesPublishedWorld(storage);

    await inventory.stock.issue({
      operationId: "segmented-mirror-issue",
      occurredAtEpochMs: time3,
      from: {
        itemId: "item-a",
        placementNodeId: "room",
        lotId: "SEG-A",
      },
      amount: stockAmount("1", "piece"),
    });
    await expectSegmentMatchesPublishedWorld(storage);
  });

  it("serves exact and subtree positions without materializing the world", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receiveMany({
      operationId: "segmented-read-receive",
      occurredAtEpochMs: time0,
      lines: [
        {
          to: loosePosition("store", { lotId: "READ-A" }),
          amount: stockAmount("1", "piece"),
        },
        {
          to: loosePosition("room", { lotId: "READ-B" }),
          amount: stockAmount("1", "piece"),
        },
      ],
    });

    Object.defineProperty(storage, "readWorld", {
      configurable: true,
      value: async () => {
        throw new Error("canonical whole-world fallback was touched");
      },
    });

    const direct = await inventory.read.positions({
      itemId: "item-a",
      placementNodeIds: ["store"],
    });
    expect(direct).toHaveLength(1);
    expect(direct[0]?.key.lotId).toBe("READ-A");

    const byRevision = await inventory.read.positions({
      itemId: "item-a",
      itemRevisionIds: ["item-a-v2"],
      lotIds: ["READ-B"],
    });
    expect(byRevision).toHaveLength(1);
    expect(byRevision[0]?.key.placementNodeId).toBe("room");

    const subtree = await inventory.read.positions({
      itemId: "item-a",
      withinPlacementNodeIds: ["store"],
    });
    expect(subtree).toMatchObject([{ key: { lotId: "READ-A", placementNodeId: "store" } }]);
  });


  it("publishes a prototype-free current catalog after its first segmented event", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const segmentedCommit = vi.spyOn(storage, "commitSegmentedStockEvent");
    await inventory.stock.receive({
      operationId: "segmented-first-catalog",
      occurredAtEpochMs: time0,
      to: loosePosition("a"),
      amount: stockAmount("1", "piece"),
    });
    expect(segmentedCommit).toHaveBeenCalledOnce();
    const world = await storage.readWorld();
    for (const activeByIdentity of [
      world.catalog.activeItemRevisionIds,
      world.catalog.activeCompositionRevisionIds,
      world.catalog.activeTransformationRevisionIds,
      world.catalog.activeCollectionRevisionIds,
      world.catalog.activeFungibilityRevisionIds,
    ]) {
      expect(Object.getPrototypeOf(activeByIdentity)).toBe(null);
      expect(Object.hasOwn(activeByIdentity, "constructor")).toBe(false);
    }
  });

  it.each([InventoryDeficitPolicy.Reject, InventoryDeficitPolicy.Record])(
    "commits exact transfer without whole-world planning and lazily catches canonical world up (policy=%s)", async (policy) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, undefined, undefined, policy);
    await inventory.stock.receive({
      operationId: "segmented-fast-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("a"),
      amount: stockAmount("3", "piece"),
    });

    const eventQuery = vi.spyOn(storage, "queryInventoryEventsByResourceKeys");
    const realReadWorld = storage.readWorld.bind(storage);
    Object.defineProperty(storage, "readWorld", {
      configurable: true,
      value: async () => {
        throw new Error("whole-world fallback touched during segmented transfer");
      },
    });

    const move = {
      operationId: "segmented-fast-transfer",
      occurredAtEpochMs: time1,
      from: loosePosition("a"),
      toPlacementNodeId: "b",
      amount: stockAmount("1", "piece"),
    } as const;
    const first = await inventory.stock.transfer(move);
    expect(first.replayed).toBe(false);
    expect(storage.readPositionSegment().positionsByPlacement("a")[0]?.measurements.primary.quantity).toEqual(parseQuantity("2", "piece"));
    expect(storage.readPositionSegment().positionsByPlacement("b")[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));

    const replay = await inventory.stock.transfer(move);
    expect(replay.replayed).toBe(true);
    expect(storage.readPositionSegment().positionsByPlacement("a")[0]?.measurements.primary.quantity).toEqual(parseQuantity("2", "piece"));
    expect(storage.readPositionSegment().positionsByPlacement("b")[0]?.measurements.primary.quantity).toEqual(parseQuantity("1", "piece"));

    await expect(
      inventory.stock.transfer({
        ...move,
        toPlacementNodeId: "c",
      })
    ).rejects.toThrow("changed intent");

    expect(eventQuery).toHaveBeenCalledTimes(policy === InventoryDeficitPolicy.Record ? 1 : 0);
    if (policy === InventoryDeficitPolicy.Record) {
      expect(eventQuery).toHaveBeenCalledWith({ resourceKeys: ["event:" + first.event.eventId], limit: 1 });
    }
    Object.defineProperty(storage, "readWorld", {
      configurable: true,
      value: realReadWorld,
    });
    await expectSegmentMatchesPublishedWorld(storage);
    const operation = await storage.readOperation(move.operationId);
    expect(operation?.state).toBe(InventoryDurableOperationState.Completed);
    expect(operation?.event?.eventId).toBe(first.event.eventId);
  });

  it("replays exactly once when the caller loses the result after one atomic segmented commit", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "segmented-fast-uncertain-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("a"),
      amount: stockAmount("2", "piece"),
    });
    const realCommit = storage.commitSegmentedStockEvent.bind(storage);
    let loseFirstResult = true;
    storage.commitSegmentedStockEvent = async (input) => {
      const result = await realCommit(input);
      if (loseFirstResult && input.operationId === "segmented-fast-uncertain") {
        loseFirstResult = false;
        throw new Error("segmented publication uncertainty");
      }
      return result;
    };
    const move = {
      operationId: "segmented-fast-uncertain",
      occurredAtEpochMs: time1,
      from: loosePosition("a"),
      toPlacementNodeId: "b",
      amount: stockAmount("1", "piece"),
    } as const;

    await expect(inventory.stock.transfer(move)).rejects.toThrow(
      "segmented publication uncertainty"
    );
    expect(storage.readPositionSegment().positionsByPlacement("a")[0]?.measurements.primary.quantity.amountMinor).toBe(1);
    expect(storage.readPositionSegment().positionsByPlacement("b")[0]?.measurements.primary.quantity.amountMinor).toBe(1);

    const replay = await inventory.stock.transfer(move);
    expect(replay.replayed).toBe(true);
    expect(storage.readPositionSegment().positionsByPlacement("a")[0]?.measurements.primary.quantity.amountMinor).toBe(1);
    expect(storage.readPositionSegment().positionsByPlacement("b")[0]?.measurements.primary.quantity.amountMinor).toBe(1);
    await expectSegmentMatchesPublishedWorld(storage);
  });

  it("falls back to the full coordinator when reservation truth exists", async () => {
    const stages: string[] = [];
    const storage = createInMemoryInventoryDurableStorage({
      failpoint: ({ operationId, stage, timing }) => {
        if (operationId === "segmented-reservation-transfer") {
          stages.push(stage + ":" + timing);
        }
      },
    });
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "segmented-reservation-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("a"),
      amount: stockAmount("2", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "segmented-reservation",
      operationId: "segmented-reservation-create",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });

    await inventory.stock.transfer({
      operationId: "segmented-reservation-transfer",
      occurredAtEpochMs: time2,
      from: loosePosition("a"),
      toPlacementNodeId: "b",
      amount: stockAmount("1", "piece"),
    });
    expect(stages).toContain(InventoryStorageWriteStage.Begin + ":before");
    await expectSegmentMatchesPublishedWorld(storage);
  });

  it("keeps ordinary issue and whereabouts reclassification on segmented state", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "segmented-lifecycle-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("a"),
      amount: stockAmount("3", "piece"),
    });

    const realReadWorld = storage.readWorld.bind(storage);
    Object.defineProperty(storage, "readWorld", {
      configurable: true,
      value: async () => {
        throw new Error("ordinary stock lifecycle touched canonical whole-world fallback");
      },
    });

    const issued = await inventory.stock.issue({
      operationId: "segmented-lifecycle-issue",
      occurredAtEpochMs: time1,
      from: loosePosition("a"),
      amount: stockAmount("1", "piece"),
    });
    expect(issued.replayed).toBe(false);
    expect(
      storage.readPositionSegment().positionsByPlacement("a")[0]?.measurements
        .primary.quantity.amountMinor
    ).toBe(2);

    await inventory.stock.detach({
      operationId: "segmented-lifecycle-detach",
      occurredAtEpochMs: time2,
      from: loosePosition("a"),
      amount: stockAmount("1", "piece"),
    });
    const detached = await inventory.read.positions({
      itemId: "item-a",
      whereaboutsStates: [InventoryStockWhereaboutsState.Detached],
    });
    expect(detached).toHaveLength(1);
    expect(
      storage.readPositionSegment().positionsByPlacement("a")[0]?.measurements
        .primary.quantity.amountMinor
    ).toBe(1);

    await inventory.stock.markMissing({
      operationId: "segmented-lifecycle-missing",
      occurredAtEpochMs: time3,
      from: detached[0]?.key ?? (() => {
        throw new Error("Expected one detached position.");
      })(),
      amount: stockAmount("1", "piece"),
    });
    const missing = await inventory.read.positions({
      itemId: "item-a",
      whereaboutsStates: [InventoryStockWhereaboutsState.Missing],
    });
    expect(missing).toHaveLength(1);

    await inventory.stock.place({
      operationId: "segmented-lifecycle-place",
      occurredAtEpochMs: time3,
      from: missing[0]?.key ?? (() => {
        throw new Error("Expected one missing position.");
      })(),
      into: "b",
      amount: stockAmount("1", "piece"),
    });
    const placed = await inventory.read.positions({
      itemId: "item-a",
      placementNodeIds: ["b"],
    });
    expect(placed).toHaveLength(1);

    Object.defineProperty(storage, "readWorld", {
      configurable: true,
      value: realReadWorld,
    });
    await expectSegmentMatchesPublishedWorld(storage);
  });

  it("commits transferMany as one segmented event without whole-world fallback", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const routeCount = 1_000;
    const totalPositions = routeCount + 1;
    await inventory.stock.receiveMany({
      operationId: "segmented-transfer-many-receive",
      occurredAtEpochMs: time0,
      lines: Array.from({ length: totalPositions }, (_, index) => ({
        to: loosePosition("warehouse", {
          lotId: "BULK-" + String(index).padStart(5, "0"),
        }),
        amount: stockAmount("1", "piece"),
      })),
    });

    const lines = Array.from({ length: routeCount }, (_, index) => ({
      from: loosePosition("warehouse", {
        lotId: "BULK-" + String(index).padStart(5, "0"),
      }),
      toPlacementNodeId: "moved",
      amount: stockAmount("1", "piece"),
    }));
    const beforeRevision = storage.readPositionSegment().revision();
    Object.defineProperty(storage, "readWorld", {
      configurable: true,
      value: async () => {
        throw new Error("transferMany touched canonical whole-world fallback");
      },
    });

    const input = {
      operationId: "segmented-transfer-many",
      occurredAtEpochMs: time1,
      lines,
    } as const;
    const first = await inventory.stock.transferMany(input);
    expect(first.replayed).toBe(false);
    expect(first.event.stockEffects).toHaveLength(routeCount * 2);
    expect(storage.readPositionSegment().revision()).toBe(beforeRevision + 1);

    const moved = await inventory.read.positions({
      itemId: "item-a",
      placementNodeIds: ["moved"],
    });
    expect(moved).toHaveLength(routeCount);
    const untouched = await inventory.read.positions({
      itemId: "item-a",
      lotIds: ["BULK-" + String(routeCount).padStart(5, "0")],
    });
    expect(untouched).toHaveLength(1);
    expect(untouched[0]?.key.placementNodeId).toBe("warehouse");

    const replay = await inventory.stock.transferMany(input);
    expect(replay.replayed).toBe(true);
    expect(replay.event.eventId).toBe(first.event.eventId);
    expect(storage.readPositionSegment().revision()).toBe(beforeRevision + 1);
  });

  it("resolves a shared bin's subtree membership once across all stock rows", () => {
    const placement = createInMemoryInventorySegmentedPlacementStore();
    placement.applyChange({
      expectedRevision: 0, nextRevision: 1, eventId: "bin-placed",
      nodeId: "bin", toParentNodeId: "root", targetAcceptsPlacement: true,
    });
    const positions = Array.from({ length: 200 }, (_, index) =>
      segmentedPosition({ placementNodeId: "bin", lotId: `LOT-${index}` })
    );
    const store = createInMemoryInventorySegmentedPositionStore({ positions });
    const parent = vi.spyOn(placement, "parentNodeId");
    expect(store.queryPositions({ itemId: "item-a", withinPlacementNodeIds: ["root"] }, placement)).toHaveLength(200);
    expect(parent).toHaveBeenCalledExactlyOnceWith("bin");
  });

  it("shares fallback subtree membership across a deep chain of distinct stock nodes", () => {
    const placement = createInMemoryInventorySegmentedPlacementStore();
    const positions: InventoryStockPosition[] = [];
    const depth = 180;
    for (let index = 0; index < depth; index += 1) {
      const nodeId = `chain-${index}`;
      placement.applyChange({
        expectedRevision: index, nextRevision: index + 1, eventId: `place-${nodeId}`,
        nodeId, toParentNodeId: index === 0 ? "root" : `chain-${index - 1}`, targetAcceptsPlacement: true,
      });
      positions.push(segmentedPosition({ placementNodeId: nodeId, lotId: "stock" }));
    }
    positions.push(segmentedPosition({ placementNodeId: "outside", lotId: "stock" }));
    const store = createInMemoryInventorySegmentedPositionStore({ positions });
    const parent = vi.spyOn(placement, "parentNodeId");
    const selected = store.queryPositions({
      itemId: "item-a", withinPlacementNodeIds: ["root", "chain-40"], lotIds: ["stock"],
    }, placement);
    const chainNodes = Array.from({ length: depth }, (_, index) => `chain-${index}`);
    expect(selected?.map((row) => row.key.placementNodeId).sort()).toEqual([...chainNodes].sort());
    expect(parent.mock.calls.map(([node]) => node).sort())
      .toEqual([...chainNodes.filter((node) => node !== "chain-40"), "outside"].sort());
  });

  it("trusts indexed subtree membership and still applies direct stock filters", () => {
    const placement = createInMemoryInventorySegmentedPlacementStore();
    const positions: InventoryStockPosition[] = [];
    for (let index = 0; index < 20; index += 1) {
      const nodeId = `child-${index}`;
      const parentId = index === 0 ? "root" : `child-${index - 1}`;
      placement.applyChange({
        expectedRevision: index, nextRevision: index + 1, eventId: `place-${nodeId}`,
        nodeId, toParentNodeId: parentId, targetAcceptsPlacement: true,
      });
      positions.push(segmentedPosition({ placementNodeId: nodeId, lotId: "selected" }));
      positions.push(segmentedPosition({ placementNodeId: nodeId, lotId: "other" }));
    }
    for (let index = 0; index < 200; index += 1) {
      positions.push(segmentedPosition({ placementNodeId: `outside-${index}`, lotId: "selected" }));
    }
    const store = createInMemoryInventorySegmentedPositionStore({ positions });
    const parent = vi.spyOn(placement, "parentNodeId");
    const selected = store.queryPositions({
      itemId: "item-a", withinPlacementNodeIds: ["root", "child-4"], lotIds: ["selected"],
    }, placement);
    expect(selected?.map((row) => row.key.lotId)).toEqual(Array(20).fill("selected"));
    expect(selected?.map((row) => row.key.placementNodeId).sort())
      .toEqual(Array.from({ length: 20 }, (_, index) => `child-${index}`).sort());
    expect(parent).not.toHaveBeenCalled();
  });

  it("preserves the FIFO origin of a same-position positive replacement", () => {
    const stock = segmentedPosition({ placementNodeId: "store", lotId: "aged" });
    const id = inventoryStockPositionIdentity(stock.key);
    const store = createInMemoryInventorySegmentedPositionStore({
      positions: [stock], positiveLayerStarts: { [id]: time0 }, revision: 1,
    });
    store.replaceExactPosition({
      expectedRevision: 1,
      fromPositionId: id,
      to: {
        ...stock,
        measurements: {
          ...stock.measurements,
          primary: { ...stock.measurements.primary, quantity: parseQuantity("2", "piece") },
        },
      },
    });
    expect(store.positiveLayerStart(id)).toBe(time0);
    expect(store.position(id)?.measurements.primary.quantity).toEqual(parseQuantity("2", "piece"));
    store.applyDelta({ expectedRevision: 2, nextRevision: 3, removePositionIds: [id] });
    expect(store.positiveLayerStart(id)).toBeUndefined();
  });

  it("updates one exact row and all indexes without materializing a whole world", () => {
    const stock = segmentedPosition({
      placementNodeId: "store",
      lotId: "LOT-1",
    });
    const carrier = segmentedPosition({
      placementNodeId: "store",
      serialId: "CARRIER-1",
    });
    const store = createInMemoryInventorySegmentedPositionStore({
      positions: [stock, carrier],
      revision: 7,
    });
    const carrierId = inventoryStockPositionIdentity(carrier.key);
    const rootBeforeMove = store.contentRoot();

    const movedCarrier: InventoryStockPosition = {
      ...carrier,
      key: { ...carrier.key, placementNodeId: "room" },
    };
    const result = store.replaceExactPosition({
      expectedRevision: 7,
      fromPositionId: carrierId,
      to: movedCarrier,
    });

    expect(result.revision).toBe(8);
    expect(store.revision()).toBe(8);
    expect(store.position(carrierId)).toBeUndefined();
    expect(
      store.positivePositionBySerial("item-a", "CARRIER-1")?.key
        .placementNodeId
    ).toBe("room");
    expect(store.positionsByPlacement("store")).toHaveLength(1);
    expect(store.positionsByPlacement("room")).toHaveLength(1);
    expect(store.positionsByItem("item-a")).toHaveLength(2);
    expect(store.positionsByItemRevision("item-a-v2")).toHaveLength(2);

    const rootAfterMove = store.contentRoot();
    expect(rootAfterMove).not.toBe(rootBeforeMove);

    const materialized = store.materialize();
    expect(Object.keys(materialized.positions)).toHaveLength(2);
    expect(materialized.positionIdsByPlacementNodeId.store).toHaveLength(1);
    expect(materialized.positionIdsByPlacementNodeId.room).toHaveLength(1);
    expect(materialized.positionIdsByWhereaboutsId).toEqual({});
    const rebuilt = createInMemoryInventorySegmentedPositionStore({
      positions: Object.values(materialized.positions),
      revision: store.revision(),
    });
    expect(rebuilt.contentRoot()).toBe(rootAfterMove);

    expect(() =>
      store.replaceExactPosition({
        expectedRevision: 7,
        fromPositionId: result.toPositionId,
        to: carrier,
      })
    ).toThrow(InventorySegmentRevisionConflictError);
    expect(() =>
      store.replaceExactPosition({
        expectedRevision: 7,
        fromPositionId: result.fromPositionId,
        to: carrier,
      })
    ).toThrow(InventorySegmentRevisionConflictError);
  });

  it(
    "keeps one exact carrier move effectively independent of 10k vs 100k unrelated positions",
    () => {
      const baselineMs = benchmarkCarrierMoves(10_000, 200);
      const warehouseMs = benchmarkCarrierMoves(100_000, 200);
      expect(warehouseMs).toBeLessThan(baselineMs * 5 + 0.5);
      console.log(
        JSON.stringify({
          adapter: "segmented-position-store",
          baselinePositions: 10_000,
          warehousePositions: 100_000,
          baselineAverageMoveMs: baselineMs,
          warehouseAverageMoveMs: warehouseMs,
        })
      );
    },
    30_000
  );
});
