import { describe, expect, it, vi } from "vitest";
import {
  inventoryEventDependencyIndexKeys,
  inventoryEventDependencyKeys,
  inventoryEventMatchesQuery,
  inventoryEventResourceKeys,
  normalizeInventoryEventQuery,
} from "../src/event-query.js";
import * as eventWhereaboutsMembership from "../src/whereabouts-membership.js";
import * as eventPositionIdentity from "../src/model.js";
import { loadInventoryHistoricalDependencies } from "../src/historical-dependencies.js";
import { inventoryLotIdentity, inventoryStockPositionIdentity } from "../src/model.js";
import { projectInventoryEvents } from "../src/projection.js";
import {
  InventoryDeficitPolicy,
  InventoryEventKind,
  InventoryEventQueryDirection,
  stockAmount,
} from "../src/index.js";
import { createInMemoryInventoryDurableStorage } from "../src/storage-api.js";
import {
  createTabletCatalog,
  createTestInventory,
  loosePosition,
  time0,
  time1,
  time2,
  time3,
} from "./test-fixtures.js";

describe("indexed retained event history", () => {

  /** One genuine wide placed receipt exercises writer discovery without manufacturing cohort evidence. */
  it("collects writer whereabouts dimensions within two effect visits per placed row", async () => {
    const inventory = createTestInventory();
    const rowCount = 32;
    const received = await inventory.stock.receiveMany({
      operationId: "writer-membership-wide", occurredAtEpochMs: time0,
      lines: Array.from({ length: rowCount }, /** Keep every receipt row physically distinct. */ (_, index) => ({
        to: loosePosition("writer-membership-" + index), amount: stockAmount("1", "piece"),
      })),
    });
    expect(received.event.stockEffects).toHaveLength(rowCount);
    const nativeIterator = Array.prototype[Symbol.iterator];
    let effectVisits = 0;
    /** Unknown is confined to a behavior-preserving observer of the heterogeneous Array intrinsic. */
    Array.prototype[Symbol.iterator] = function (this: readonly unknown[]) {
      const iterator = nativeIterator.call(this);
      if (this === received.event.stockEffects) {
        const next = iterator.next.bind(iterator);
        /** Count actual yielded effects only from this immutable public event's source array. */
        iterator.next = () => {
          const entry = next();
          if (!entry.done) effectVisits += 1;
          return entry;
        };
      }
      return iterator;
    };
    let keys: readonly string[];
    try { keys = inventoryEventResourceKeys(received.event); }
    finally { Array.prototype[Symbol.iterator] = nativeIterator; }
    /** Every exact physical key must survive whether the writer combines discovery with its ordinary resource pass. */
    expect(keys).toEqual([
      "event:" + received.event.eventId, "item:item-a", "revision:item-a-v2",
      ...received.event.stockEffects.flatMap(/** Name both ordinary postings for each real receipt row. */ (effect) => [
        "placement:" + effect.position.placementNodeId,
        "position:" + inventoryStockPositionIdentity(effect.position),
      ]),
    ].sort());
    expect(keys.some(/** Placed receipts cannot discover a detached or missing cohort. */ (key) => key.startsWith("whereabouts"))).toBe(false);
    expect(effectVisits).toBeGreaterThan(0);
    expect(effectVisits).toBeLessThanOrEqual(rowCount * 2);
  });

  it("matches selected event dimensions without constructing journal discovery postings", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const from = loosePosition("query-work-store", { serialId: "query-work-serial", lotId: "query-work-lot" });
    await inventory.stock.receive({ operationId: "query-work-receive", occurredAtEpochMs: time0,
      to: from, amount: stockAmount("1", "piece") });
    const missing = await inventory.stock.markMissing({ operationId: "query-work-missing", occurredAtEpochMs: time1,
      from, amount: stockAmount("1", "piece") });
    const whereaboutsId = missing.event.stockEffects.find((effect) => effect.position.whereaboutsId !== undefined)?.position.whereaboutsId;
    if (whereaboutsId === undefined) throw new Error("Expected the public missing operation to retain its cohort.");
    const discoveryMembership = vi.spyOn(eventWhereaboutsMembership, "inventoryEventWhereaboutsDiscoveryMembership");
    const itemMembership = vi.spyOn(eventWhereaboutsMembership, "inventoryEventWhereaboutsItemMembership");
    const lastPlacementMembership = vi.spyOn(eventWhereaboutsMembership, "inventoryEventWhereaboutsLastPlacementMembership");
    const positionIdentity = vi.spyOn(eventPositionIdentity, "inventoryStockPositionIdentity");
    const serialIdentity = vi.spyOn(eventPositionIdentity, "inventorySerialIdentity");
    const lotIdentity = vi.spyOn(eventPositionIdentity, "inventoryLotIdentity");
    try {
      /** The full journal index still produces and exercises both discovery dimensions. */
      const indexedKeys = inventoryEventResourceKeys(missing.event);
      expect(indexedKeys).toContain("whereabouts-item:item-a");
      expect(indexedKeys).toContain("whereabouts-last-placement:query-work-store");
      expect(indexedKeys).toContain("whereabouts:" + whereaboutsId);
      expect(discoveryMembership).toHaveBeenCalledTimes(1);
      expect(itemMembership).not.toHaveBeenCalled();
      expect(lastPlacementMembership).not.toHaveBeenCalled();
      expect(positionIdentity).toHaveBeenCalled();
      expect(serialIdentity).toHaveBeenCalled();
      expect(lotIdentity).toHaveBeenCalled();
      for (const { query, expected } of [
        { query: { kinds: [missing.event.kind] }, expected: true },
        { query: { itemIds: ["item-a"] }, expected: true },
        { query: { whereaboutsIds: [whereaboutsId] }, expected: true },
        { query: { kinds: [InventoryEventKind.Receipt] }, expected: false },
        { query: { itemIds: ["item-b"] }, expected: false },
        { query: { whereaboutsIds: ["unrelated-cohort"] }, expected: false },
      ]) {
        discoveryMembership.mockClear();
        itemMembership.mockClear();
        lastPlacementMembership.mockClear();
        positionIdentity.mockClear();
        serialIdentity.mockClear();
        lotIdentity.mockClear();
        expect(inventoryEventMatchesQuery(missing.event, normalizeInventoryEventQuery(query))).toBe(expected);
        /** Matching and rejecting these dimensions need neither discovery maps nor unrelated position/serial/lot keys. */
        expect(discoveryMembership).not.toHaveBeenCalled();
        expect(itemMembership).not.toHaveBeenCalled();
        expect(lastPlacementMembership).not.toHaveBeenCalled();
        expect(positionIdentity).not.toHaveBeenCalled();
        expect(serialIdentity).not.toHaveBeenCalled();
        expect(lotIdentity).not.toHaveBeenCalled();
      }
    } finally {
      discoveryMembership.mockRestore();
      itemMembership.mockRestore();
      lastPlacementMembership.mockRestore();
      positionIdentity.mockRestore();
      serialIdentity.mockRestore();
      lotIdentity.mockRestore();
    }
  });

  it("matches omission-only whereabouts impact independently of stock effects", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receiveMany({ operationId: "impact-seed", occurredAtEpochMs: time0,
      lines: [
        { to: loosePosition("impact-store"), amount: stockAmount("1", "piece") },
        { to: loosePosition("unaffected-store"), amount: stockAmount("1", "piece") },
      ] });
    const unaffected = await inventory.stock.markMissing({ operationId: "unaffected-missing", occurredAtEpochMs: time1,
      from: loosePosition("unaffected-store"), amount: stockAmount("1", "piece") });
    const unaffectedId = unaffected.event.stockEffects.find((effect) => effect.position.whereaboutsId !== undefined)?.position.whereaboutsId;
    const added = await inventory.stock.recordHistorical({
      operationId: "impact-add", occurredAtEpochMs: time3, reason: "Retain one recovered missing interval.",
      assertions: [{
        assertionId: "impact-missing",
        assert: (plans) => plans.markMissing({ occurredAtEpochMs: time1,
          from: loosePosition("impact-store"), amount: stockAmount("1", "piece") }),
      }, {
        assertionId: "impact-return",
        assert: (plans) => plans.place({ occurredAtEpochMs: time2, from: plans.outputOf("impact-missing"),
          into: "impact-store", amount: stockAmount("1", "piece") }),
      }],
    });
    const affectedId = added.event.historicalRepair?.assertions.find(
      (assertion) => assertion.assertionId === "impact-missing",
    )?.event.stockEffects.find((effect) => effect.position.whereaboutsId !== undefined)?.position.whereaboutsId;
    if (affectedId === undefined || unaffectedId === undefined) throw new Error("Expected two real public missing cohorts.");
    const omitted = await inventory.stock.recordHistorical({
      operationId: "impact-omit", occurredAtEpochMs: time3, reason: "Omit only the recovered interval.",
      assertions: [], omittedAssertionIds: ["impact-missing", "impact-return"],
    });
    expect(omitted.event.stockEffects).toEqual([]);
    expect(omitted.event.historicalRepair?.assertions).toEqual([]);
    expect(eventWhereaboutsMembership.inventoryEventWhereaboutsItemMembership(omitted.event).size).toBe(0);
    expect(omitted.event.historicalImpact?.whereaboutsIds).toEqual([affectedId]);
    const keys = inventoryEventResourceKeys(omitted.event);
    expect(keys).toContain("whereabouts:" + affectedId);
    expect(keys).not.toContain("whereabouts:" + unaffectedId);
    expect(inventoryEventMatchesQuery(omitted.event, normalizeInventoryEventQuery({ whereaboutsIds: [affectedId] }))).toBe(true);
    expect(inventoryEventMatchesQuery(omitted.event, normalizeInventoryEventQuery({ whereaboutsIds: [unaffectedId] }))).toBe(false);
  });

  it("queries serial/resource history, embedded historical assertions, and stable pages", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "event-query-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store", {
        serialId: "SERIAL-Q",
        lotId: "LOT-Q",
      }),
      amount: stockAmount("1", "piece"),
    });
    await inventory.stock.transfer({
      operationId: "event-query-transfer",
      occurredAtEpochMs: time3,
      from: loosePosition("store", {
        serialId: "SERIAL-Q",
        lotId: "LOT-Q",
      }),
      toPlacementNodeId: "room",
      amount: stockAmount("1", "piece"),
    });
    const repair = await inventory.stock.recordHistorical({
      operationId: "event-query-repair",
      occurredAtEpochMs: time3,
      reason: "The serial was briefly missing and recovered before transfer.",
      assertions: [
        {
          assertionId: "query-missing",
          assert: (plans) =>
            plans.markMissing({
              occurredAtEpochMs: time1,
              from: loosePosition("store", {
                serialId: "SERIAL-Q",
                lotId: "LOT-Q",
              }),
              amount: stockAmount("1", "piece"),
            }),
        },
        {
          assertionId: "query-found",
          assert: (plans) =>
            plans.place({
              occurredAtEpochMs: time2,
              from: plans.outputOf("query-missing"),
              into: "store",
              amount: stockAmount("1", "piece"),
            }),
        },
      ],
    });
    const whereaboutsId = repair.event.historicalRepair?.assertions[0]?.event
      .stockEffects.find((effect) => effect.position.whereaboutsId !== undefined)
      ?.position.whereaboutsId;
    if (whereaboutsId === undefined) {
      throw new Error("Historical missing assertion lost its cohort identity.");
    }

    const worldRead = vi.spyOn(storage, "readWorld").mockRejectedValue(
      new Error("Indexed read.events unexpectedly materialized the canonical world.")
    );
    try {
      const serialPage = await inventory.read.events({
        serials: [{ itemId: "item-a", serialId: "SERIAL-Q" }],
      });
      expect(serialPage.events.map((event) => event.operationId)).toEqual([
        "event-query-receive",
        "event-query-transfer",
        "event-query-repair",
      ]);

      const embeddedKind = await inventory.read.events({
        kinds: [InventoryEventKind.Reclassification],
        occurredFromEpochMs: time1,
        occurredThroughEpochMs: time2,
      });
      expect(embeddedKind.events.map((event) => event.operationId)).toEqual([
        "event-query-repair",
      ]);

      const cohortPage = await inventory.read.events({
        whereaboutsIds: [whereaboutsId],
      });
      expect(cohortPage.events.map((event) => event.operationId)).toEqual([
        "event-query-repair",
      ]);

      const first = await inventory.read.events({
        itemIds: ["item-a"],
        limit: 1,
      });
      expect(first.events).toHaveLength(1);
      expect(first.nextCursor).toBeDefined();
      if (first.nextCursor === undefined) {
        throw new Error("Expected another item-history cursor.");
      }
      const second = await inventory.read.events({
        itemIds: ["item-a"],
        limit: 1,
        cursor: first.nextCursor,
      });
      expect(second.events[0]?.recordSequence).toBeGreaterThan(
        first.events[0]?.recordSequence ?? 0
      );
    } finally {
      worldRead.mockRestore();
    }

    const snapshot = await inventory.read.snapshot();
    expect(
      snapshot
        .events({ lots: [{ itemId: "item-a", lotId: "LOT-Q" }] })
        .events.map((event) => event.operationId)
    ).toEqual([
      "event-query-receive",
      "event-query-transfer",
      "event-query-repair",
    ]);
  });

  it("indexes correction envelopes through their replacement kind in segmented and canonical reads", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "replacement-kind-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    const detached = await inventory.stock.detach({
      operationId: "replacement-kind-detach",
      occurredAtEpochMs: time1,
      from: loosePosition("store"),
      amount: stockAmount("1", "piece"),
    });
    const correction = await inventory.stock.correct({
      operationId: "replacement-kind-correction",
      occurredAtEpochMs: time2,
      correctsEventId: detached.event.eventId,
      reason: "Audit showed the unit was issued rather than detached.",
      replaceWith: (plans) =>
        plans.issue({
          occurredAtEpochMs: time1,
          from: loosePosition("store"),
          amount: stockAmount("1", "piece"),
        }),
    });

    const worldRead = vi.spyOn(storage, "readWorld").mockRejectedValue(
      new Error("Replacement-kind query unexpectedly materialized the world.")
    );
    try {
      const segmented = await inventory.read.events({
        kinds: [InventoryEventKind.Issue],
      });
      expect(segmented.events.map((event) => event.eventId)).toEqual([
        correction.event.eventId,
      ]);
    } finally {
      worldRead.mockRestore();
    }

    const snapshot = await inventory.read.snapshot();
    expect(
      snapshot
        .events({ kinds: [InventoryEventKind.Issue] })
        .events.map((event) => event.eventId)
    ).toEqual([correction.event.eventId]);
  });

  it("queries correction lineage without scanning caller-visible projection maps", async () => {
    const inventory = createTestInventory();
    const root = await inventory.stock.receive({
      operationId: "event-query-correction-root",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    const correction = await inventory.stock.correct({
      operationId: "event-query-correction",
      occurredAtEpochMs: time1,
      correctsEventId: root.event.eventId,
      reason: "The receipt contained one piece.",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: time0,
          to: loosePosition("store"),
          amount: stockAmount("1", "piece"),
        }),
    });
    const page = await inventory.read.events({
      correctsEventIds: [root.event.eventId],
    });
    expect(page.events.map((event) => event.eventId)).toEqual([
      correction.event.eventId,
    ]);
  });

  it("keeps cursor pages on one journal head and supports newest-first traversal", async () => {
    const inventory = createTestInventory();
    for (const [index, placementNodeId] of ["a", "b", "c"].entries()) {
      await inventory.stock.receive({
        operationId: `stable-page-${index + 1}`,
        occurredAtEpochMs: time0 + index,
        to: loosePosition(placementNodeId),
        amount: stockAmount("1", "piece"),
      });
    }

    const first = await inventory.read.events({ limit: 1 });
    expect(first.throughRecordSequence).toBe(3);
    expect(first.nextCursor).toBeDefined();
    await inventory.stock.receive({
      operationId: "stable-page-4",
      occurredAtEpochMs: time3,
      to: loosePosition("d"),
      amount: stockAmount("1", "piece"),
    });

    const frozenIds = [...first.events.map((event) => event.operationId)];
    let cursor = first.nextCursor;
    while (cursor !== undefined) {
      const page = await inventory.read.events({ cursor, limit: 1 });
      expect(page.throughRecordSequence).toBe(3);
      frozenIds.push(...page.events.map((event) => event.operationId));
      cursor = page.nextCursor;
    }
    expect(frozenIds).toEqual([
      "stable-page-1",
      "stable-page-2",
      "stable-page-3",
    ]);

    const newest = await inventory.read.events({
      direction: InventoryEventQueryDirection.Descending,
      limit: 2,
    });
    expect(newest.events.map((event) => event.operationId)).toEqual([
      "stable-page-4",
      "stable-page-3",
    ]);
    expect(newest.nextCursor).toBeDefined();
    if (newest.nextCursor === undefined) {
      throw new Error("Expected a newest-first continuation cursor.");
    }
    const older = await inventory.read.events({
      direction: InventoryEventQueryDirection.Descending,
      cursor: newest.nextCursor,
      limit: 2,
    });
    expect(older.events.map((event) => event.operationId)).toEqual([
      "stable-page-2",
      "stable-page-1",
    ]);
    expect(older.nextCursor).toBeUndefined();
  });

  /** Sequence zero is a valid inclusive lower bound, never an indexed event. */
  it("keeps descending zero-bound pages empty or complete across indexed and snapshot reads", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const fromZero = {
      direction: InventoryEventQueryDirection.Descending,
      recordSequenceFrom: 0,
    } as const;
    const zeroOnly = { ...fromZero, recordSequenceThrough: 0 };

    const empty = await inventory.read.snapshot();
    expect(empty.events(fromZero).events).toEqual([]);
    expect(empty.events(zeroOnly).events).toEqual([]);
    expect((await inventory.read.events(fromZero)).events).toEqual([]);
    expect((await inventory.read.events(zeroOnly)).events).toEqual([]);

    for (const [index, placementNodeId] of ["a", "b"].entries()) {
      await inventory.stock.receive({
        operationId: `zero-bound-receive-${index + 1}`,
        occurredAtEpochMs: time0 + index,
        to: loosePosition(placementNodeId),
        amount: stockAmount("1", "piece"),
      });
    }

    const snapshot = await inventory.read.snapshot();
    const expected = snapshot.events({ direction: InventoryEventQueryDirection.Descending });
    expect(expected.events.map((event) => event.operationId)).toEqual([
      "zero-bound-receive-2",
      "zero-bound-receive-1",
    ]);
    expect(snapshot.events(fromZero)).toEqual(expected);
    expect(await inventory.read.events(fromZero)).toEqual(expected);
    expect(snapshot.events(zeroOnly).events).toEqual([]);
    expect((await inventory.read.events(zeroOnly)).events).toEqual([]);

    const first = await inventory.read.events({ ...fromZero, limit: 1 });
    expect(first.events.map((event) => event.recordSequence)).toEqual([2]);
    if (first.nextCursor === undefined) {
      throw new Error("Expected descending continuation before sequence one.");
    }
    const second = await inventory.read.events({
      ...fromZero,
      limit: 1,
      cursor: first.nextCursor,
    });
    expect(second.events.map((event) => event.recordSequence)).toEqual([1]);
    expect(second.nextCursor).toBeUndefined();
    expect(
      snapshot.events({ ...fromZero, recordSequenceThrough: 1 }).events.map(
        (event) => event.recordSequence
      )
    ).toEqual([1]);
  });

  it("rejects malformed or query-mismatched continuation cursors", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "cursor-guard-1",
      occurredAtEpochMs: time0,
      to: loosePosition("a"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.stock.receive({
      operationId: "cursor-guard-2",
      occurredAtEpochMs: time1,
      to: loosePosition("b"),
      amount: stockAmount("1", "piece"),
    });
    const first = await inventory.read.events({
      itemIds: ["item-a"],
      limit: 1,
    });
    if (first.nextCursor === undefined) {
      throw new Error("Expected one guarded continuation cursor.");
    }

    await expect(
      inventory.read.events({ cursor: "broken" })
    ).rejects.toThrow("cursor is invalid");
    await expect(
      inventory.read.events({
        cursor: first.nextCursor,
        itemIds: ["another-item"],
      })
    ).rejects.toThrow("does not match");
    await expect(
      inventory.read.events({
        cursor: first.nextCursor,
        itemIds: ["item-a"],
        direction: InventoryEventQueryDirection.Descending,
      })
    ).rejects.toThrow("does not match");
    await expect(
      inventory.read.events({
        occurredFromEpochMs: time2,
        occurredThroughEpochMs: time0,
      })
    ).rejects.toThrow("range is reversed");
  });

  it("indexes and queries dependency keys for positive-layer provenance override positions with zero stock delta", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(storage, catalog);
    const to = loosePosition("store", { lotId: "LOT-OVERRIDE" });
    const transferredTo = loosePosition("override-other", { lotId: "LOT-OVERRIDE" });
    const receipt = await inventory.stock.receive({
      operationId: "override-key-receipt-1",
      occurredAtEpochMs: time0,
      to,
      amount: stockAmount("2", "piece"),
    });
    await inventory.stock.receive({
      operationId: "override-key-receipt-2",
      occurredAtEpochMs: time1,
      to,
      amount: stockAmount("2", "piece"),
    });
    await inventory.stock.issue({
      operationId: "override-key-issue",
      occurredAtEpochMs: time2 + 1,
      from: to,
      amount: stockAmount("2", "piece"),
    });
    await inventory.stock.transfer({
      operationId: "override-key-transfer",
      occurredAtEpochMs: time2 + 2,
      from: to,
      toPlacementNodeId: "override-other",
      amount: stockAmount("2", "piece"),
    });
    const correction = await inventory.stock.correct({
      operationId: "override-key-correct",
      occurredAtEpochMs: time3,
      correctsEventId: receipt.event.eventId,
      reason: "Move initial receipt occurrence without changing ending stock quantity.",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: time2,
          to,
          amount: stockAmount("2", "piece"),
        }),
    });
    expect(correction.event.stockEffects).toEqual([]);
    expect(correction.event.positiveLayerProvenanceOverrides).toHaveLength(1);
    const override = correction.event.positiveLayerProvenanceOverrides?.[0];
    if (override === undefined) throw new Error("Expected one retained provenance override.");
    const overridePosition = override.position;
    expect(overridePosition.placementNodeId).toBe("override-other");
    const keys = new Set(inventoryEventDependencyKeys(correction.event));
    const indexKeys = new Set(inventoryEventDependencyIndexKeys(correction.event));
    const positionDep = "dep:position:" + inventoryStockPositionIdentity(overridePosition);
    const lotDep = "dep:lot-stock:" + inventoryLotIdentity(to.itemId, "LOT-OVERRIDE");
    expect(keys.has(positionDep)).toBe(true);
    expect(keys.has(lotDep)).toBe(true);
    expect(keys.has("dep:lot-definition:" + inventoryLotIdentity(to.itemId, "LOT-OVERRIDE"))).toBe(true);
    expect(keys.has("dep:placement-definition:store")).toBe(true);
    expect(keys.has("dep:placement-definition:override-other")).toBe(true);
    expect(indexKeys.has(positionDep)).toBe(true);
    expect(indexKeys.has(lotDep)).toBe(true);
    const exactPositionPosting = await storage.queryInventoryEventsByResourceKeys({
      resourceKeys: [positionDep], limit: 100,
    });
    expect(exactPositionPosting.events.map(({ eventId }) => eventId)).toContain(correction.event.eventId);

    const laterIssue = await inventory.stock.issue({
      operationId: "override-key-later-issue",
      occurredAtEpochMs: time3,
      from: transferredTo,
      amount: stockAmount("1", "piece"),
    });
    const retained = await inventory.read.events({ limit: 100 });
    const projection = projectInventoryEvents({
      catalog,
      events: retained.events,
      deficitPolicy: InventoryDeficitPolicy.Reject,
    });
    const loaded = await loadInventoryHistoricalDependencies({
      storage,
      projection,
      seedEvents: [laterIssue.event],
    });
    if (loaded === undefined) throw new Error("Expected historical dependencies for the later issue.");
    expect(
      loaded.some(
        /** Confirm the zero-delta age override participates in the issue's dependency closure. */
        (event) => event.eventId === correction.event.eventId,
      ),
    ).toBe(true);

    const byPlacement = await inventory.read.events({
      placementNodeIds: ["override-other"],
      limit: 100,
    });
    expect(
      byPlacement.events.some(
        /** Confirm placement-filtered queries include zero-delta provenance overrides at the destination bin. */
        (event) => event.eventId === correction.event.eventId,
      ),
    ).toBe(true);
  });

});
