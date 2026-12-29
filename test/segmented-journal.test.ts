import { performance } from "node:perf_hooks";

import { describe, expect, it, vi } from "vitest";

import {
  createInMemoryInventorySegmentedEventJournal,
} from "../src/segmented-journal.js";
import {
  InventoryEventKind,
  type InventoryCommittedEvent,
} from "../src/events.js";
import {
  createInMemoryInventoryDurableStorage,
  inventoryEventDependencyIndexKeys,
  inventoryEventResourceKeys,
} from "../src/storage-api.js";
import {
  InventoryStockWhereaboutsState,
} from "../src/model.js";
import {
  InventoryDeficitPolicy,
  projectInventoryEvents,
} from "../src/projection.js";
import {
  inventoryMeasurement,
  inventoryMeasurementVector,
} from "../src/measurements.js";
import { parseQuantity } from "../src/quantity.js";
import { stockAmount } from "../src/amounts.js";
import { defineInventoryCatalog, defineScalarInventoryItem, InventoryEventQueryDirection } from "../src/index.js";
import {
  createTabletCatalog,
  createTestInventory,
  loosePosition,
  time0,
  time1,
  time2,
} from "./test-fixtures.js";

/** Build one already-committed event fact for journal/index tests. */
function committedEvent(
  sequence: number,
  input: {
    readonly whereaboutsId?: string;
    readonly correction?: InventoryCommittedEvent["correction"];
  } = {}
): InventoryCommittedEvent {
  return {
    eventId: "event-" + sequence,
    operationId: "operation-" + sequence,
    kind:
      input.correction === undefined
        ? InventoryEventKind.Placement
        : InventoryEventKind.Correction,
    occurredAtEpochMs: sequence,
    recordedAtEpochMs: sequence + 1_000_000,
    recordSequence: sequence,
    stockEffects:
      input.whereaboutsId === undefined
        ? []
        : [
            {
              itemRevisionId: "item-a-v2",
              position: {
                itemId: "item-a",
                itemRevisionId: "item-a-v2",
                whereaboutsId: input.whereaboutsId,
                whereaboutsState: InventoryStockWhereaboutsState.Detached,
                lastPlacementNodeId: "store",
                detachedAtEpochMs: sequence,
              },
              measurementsDelta: inventoryMeasurementVector(
                inventoryMeasurement(
                  "pieces",
                  parseQuantity("1", "piece")
                )
              ),
            },
          ],
    traceabilityChanges: [],
    ...(input.correction === undefined
      ? {}
      : { correction: input.correction }),
  };
}

/** Append many tiny events and return average hot append time over the tail. */
function benchmarkJournalAppend(
  eventCount: number,
  measuredTail: number
): number {
  const journal = createInMemoryInventorySegmentedEventJournal();
  const started = performance.now();
  let tailStarted = started;
  for (let sequence = 1; sequence <= eventCount; sequence += 1) {
    if (sequence === eventCount - measuredTail + 1) {
      tailStarted = performance.now();
    }
    journal.append(committedEvent(sequence));
  }
  return (performance.now() - tailStarted) / measuredTail;
}

describe("segmented inventory event journal", () => {
  it("uses one retained event for lookups, public pages and dependency pages", () => {
    const journal = createInMemoryInventorySegmentedEventJournal();
    const fact = committedEvent(1, { whereaboutsId: "batch" });
    journal.append(fact);
    const retained = journal.event(fact.eventId);
    expect(retained).toEqual(fact);
    expect(journal.queryEvents({}).events[0]).toBe(retained);
    expect(journal.queryEventsByResourceKeys({ resourceKeys: ["event:" + fact.eventId] }).events[0]).toBe(retained);
    expect(journal.materialize().events[fact.eventId]).toBe(retained);
  });

  it("retains the maximum physical time at each prefix across late receipts", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const journal = createInMemoryInventorySegmentedEventJournal();
    for (const occurredAtEpochMs of [time0, time2, time1]) {
      const result = await inventory.stock.receive({
        operationId: "prefix-" + occurredAtEpochMs, occurredAtEpochMs,
        to: loosePosition("store"), amount: stockAmount("1", "piece"),
      });
      journal.append(result.event);
    }
    const bounds = [Number.MIN_SAFE_INTEGER, time0, time2, time2, undefined];
    for (const [sequence, expected] of bounds.entries()) {
      expect(journal.occurrenceBoundThrough(sequence)).toBe(expected);
      expect(storage.readInventoryOccurrenceBound(sequence)).toBe(expected);
    }
  });

  it("shares the committed stock event across a fresh receipt, its retry and a journal read", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const receipt = {
      operationId: "reuse-committed-event", occurredAtEpochMs: time0,
      to: loosePosition("store"), amount: stockAmount("3", "piece"),
    };
    const first = await inventory.stock.receive(receipt);
    const again = await inventory.stock.receive(receipt);
    expect(again.replayed).toBe(true);
    expect(again.event).toBe(first.event);
    expect((await storage.queryInventoryEvents({})).events[0]).toBe(first.event);
  });

  /** Intersect selected resource dimensions before loading their retained event bodies. */
  it("rejects disjoint posting groups without hydrating events and preserves matching pages", async () => {
    /** Two real item namespaces make each filter common while their conjunction is empty. */
    const itemRevisions = ["query-a", "query-b"].map(
      /** Every public receipt names one exact scalar item revision. */
      (itemId) => defineScalarInventoryItem({
        /** Stable item namespace used by its lot posting. */
        itemId,
        /** Immutable definition retained by every receipt. */
        revisionId: itemId + "-v1",
        /** Both fixtures use the ordinary piece stock axis. */
        axisId: "pieces",
        /** Physical pieces need no conversion. */
        unit: "piece",
      }),
    );
    const catalog = defineInventoryCatalog({
      /** Supply both definitions before the first stock operation. */
      itemRevisions,
      /** Public receipt input resolves each stable item to its explicit revision. */
      activeItemRevisionIds: { "query-a": "query-a-v1", "query-b": "query-b-v1" },
    });
    const inventory = createTestInventory(undefined, catalog);
    const journal = createInMemoryInventorySegmentedEventJournal();
    /** Retain the public receipt order independently of either query's cursor and page-window logic. */
    const receiptEventIds: string[] = [];
    for (let round = 0; round < 16; round += 1) {
      for (const itemId of ["query-a", "query-b"]) {
        const receipt = await inventory.stock.receiveMany({
          /** Independent real deliveries populate both retained posting groups. */
          operationId: itemId + "-receipt-" + round,
          /** Keep receipt occurrence within the fixed test clock. */
          occurredAtEpochMs: time0 + round,
          /** Each envelope contains several stock effects, so body hydration does real work. */
          lines: Array.from({ length: 8 },
            /** Distinct direct bins keep the receipt effects physically independent. */
            (_, bin) => ({
              /** The lot remains item-qualified across all bins. */
              to: {
                /** Select the current real item's scalar definition. */
                itemId,
                /** Preserve one exact lot posting for all this item's deliveries. */
                lotId: itemId + "-lot",
                /** Multiple physical rows make each retained receipt wider than one fact. */
                placementNodeId: "query-bin-" + bin,
              },
              /** Every delivery adds exactly one physical piece to this bin. */
              amount: stockAmount("1", "piece"),
            }),
          ),
        });
        journal.append(receipt.event);
        receiptEventIds.push(receipt.event.eventId);
        if (itemId === "query-a" && (round === 0 || round === 15)) {
          /** Put an included item with an excluded lot inside each direction's first page window. */
          const otherLot = await inventory.stock.receive({
            operationId: "query-unselected-lot-" + round, occurredAtEpochMs: time0 + round,
            to: { itemId, lotId: "unselected-lot", placementNodeId: "query-bin-0" },
            amount: stockAmount("1", "piece"),
          });
          journal.append(otherLot.event);
        }
        /** A real issue shares the selected lot but must be rejected by the receipt-kind posting. */
        const issue = await inventory.stock.issue({
          /** Each issue is an independent public operation following its matching receipt. */
          operationId: itemId + "-issue-" + round,
          /** Keep both kinds within the fixed test clock. */
          occurredAtEpochMs: time0 + round,
          /** Debit one of the physical rows just received for the same exact lot. */
          from: {
            /** Retain the receipt's item namespace. */
            itemId,
            /** Retain the receipt's exact item-qualified lot. */
            lotId: itemId + "-lot",
            /** This bin was credited in the preceding receipt. */
            placementNodeId: "query-bin-0",
          },
          /** Every issue removes one of the just-received physical pieces. */
          amount: stockAmount("1", "piece"),
        });
        journal.append(issue.event);
      }
    }
    /** Compare full-state results separately from the authored receipt-order oracle below. */
    const snapshot = await inventory.read.snapshot();
    /** Observe actual retained body acquisitions while preserving the private Map's declared type. */
    const eventReads = vi.spyOn(journal["eventsById"], "get");
    try {
      for (const direction of [InventoryEventQueryDirection.Ascending, InventoryEventQueryDirection.Descending]) {
        /** Direction changes only the independently retained publication order, never its cursor boundary. */
        const expectedReceiptIds = direction === InventoryEventQueryDirection.Ascending
          ? receiptEventIds
          : [...receiptEventIds].reverse();
        /** Both posting groups are populated, but no event can touch these different item namespaces. */
        const disjoint = {
          /** Select all query-a receipt sequences. */
          itemIds: ["query-a"],
          /** Select all query-b lot sequences as a conjunctive filter. */
          lots: [{ itemId: "query-b", lotId: "query-b-lot" }],
          /** Exercise both cursor traversal directions. */
          direction,
          /** Bounded page size cannot justify hydrating rejected candidates. */
          limit: 3,
        };
        eventReads.mockClear();
        expect(journal.queryEvents(disjoint)).toEqual(snapshot.events(disjoint));
        expect(eventReads).not.toHaveBeenCalled();
        /** The item alternatives overlap the selected lot posting and must retain every real match. */
        const matching = {
          /** Alternatives within a dimension remain a union. */
          itemIds: ["query-a", "query-b"],
          /** Both exact lots must survive the alternatives within the item and lot dimensions. */
          lots: ["query-a", "query-b"].map(
            /** Bind each lot to its own real item namespace. */
            (itemId) => ({
              /** Item identity is part of the lot identity. */
              itemId,
              /** Each item has its own retained lot. */
              lotId: itemId + "-lot",
            }),
          ),
          /** Kind is another indexed conjunction that must retain all receipts. */
          kinds: [InventoryEventKind.Receipt],
          /** Preserve ascending and descending page semantics. */
          direction,
          /** The fourth matching event establishes continuation. */
          limit: 3,
        };
        eventReads.mockClear();
        const first = journal.queryEvents(matching);
        expect(first).toEqual(snapshot.events(matching));
        expect(first.events.map(/** Compare exactly the first three authored matching receipts. */ (event) => event.eventId))
          .toEqual(expectedReceiptIds.slice(0, 3));
        expect(new Set(first.events.flatMap(
          /** Every returned receipt contributes its actual item-qualified stock effects. */
          (event) => event.stockEffects.map(
            /** The first page must include both alternatives rather than silently losing one. */
            (effect) => effect.position.itemId,
          ),
        ))).toEqual(new Set(["query-a", "query-b"]));
        expect(eventReads).toHaveBeenCalledTimes(4);
        /** The extra matching row must expose an actual continuation, not an optional empty value. */
        const cursor = first.nextCursor;
        if (cursor === undefined) throw new Error("Expected a matching posting continuation.");
        eventReads.mockClear();
        const next = {
          ...matching,
          /** Continue from the exact captured journal window. */
          cursor,
        };
        const second = journal.queryEvents(next);
        expect(second).toEqual(snapshot.events(next));
        expect(second.events.map(/** The fourth authored receipt starts page two in either direction. */ (event) => event.eventId))
          .toEqual(expectedReceiptIds.slice(3, 6));
        expect(eventReads).toHaveBeenCalledTimes(4);
      }
    } finally {
      eventReads.mockRestore();
    }
  });

  /** More placement alternatives must not multiply every rejected candidate's index work. */
  it.each([InventoryEventQueryDirection.Ascending, InventoryEventQueryDirection.Descending])(
    "intersects alternative posting unions with bounded indexed work (%s)",
    async (direction) => {
      /** Keep candidate population fixed while increasing the number of alternative placement postings. */
      const postingReads: number[] = [];
      /** Two dense disjoint postings should advance beside each other without a binary search per sequence. */
      const adjacentPostingReads: number[] = [];
      /** Sparse opposing postings still need direct seeks across long retained gaps. */
      const gapPostingReads: number[] = [];
      for (const alternativeCount of [16, 64]) {
        /** Each public item has its own exact scalar revision. */
        const itemRevisions = ["intersection-a", "intersection-b", "intersection-other"].map(
          /** Equal stock axes let the query difference come only from item and placement identities. */
          (itemId) => defineScalarInventoryItem({
            /** Stable item namespace used by the public receipt. */
            itemId,
            /** Exact revision retained in the event's stock effects. */
            revisionId: itemId + "-v1",
            /** Both items count physical pieces. */
            axisId: "pieces",
            /** No conversion is needed for one physical piece. */
            unit: "piece",
          }),
        );
        /** Supply both definitions before any real stock is received. */
        const catalog = defineInventoryCatalog({
          /** Retain both immutable scalar definitions. */
          itemRevisions,
          /** Resolve each public item to its own exact revision. */
          activeItemRevisionIds: {
            /** First namespace supplies candidate sequences. */
            "intersection-a": "intersection-a-v1",
            /** Second namespace supplies disjoint placement alternatives. */
            "intersection-b": "intersection-b-v1",
            /** Unrelated receipts separate adjacent selected postings in durable order. */
            "intersection-other": "intersection-other-v1",
          },
        });
        /** Real facade operations populate the index under measurement. */
        const inventory = createTestInventory(undefined, catalog);
        /** Reuse the exact events produced by those public operations. */
        const journal = createInMemoryInventorySegmentedEventJournal();
        /** Placement alternatives partition the second item's 128 receipts. */
        const placementNodeIds = Array.from({ length: alternativeCount },
          /** Every alternative has a stable physical placement identity. */
          (_, index) => "intersection-b-bin-" + index,
        );
        for (let round = 0; round < 128; round += 1) {
          for (const itemId of ["intersection-a", "intersection-b"]) {
            /** Interleaved receipts force a real empty intersection throughout the durable order. */
            const receipt = await inventory.stock.receive({
              /** Freeze one independent physical delivery. */
              operationId: itemId + "-receipt-" + round,
              /** Keep all deliveries within the fixed test clock. */
              occurredAtEpochMs: time0 + round,
              /** The item-a placement never occurs in the item-b alternatives. */
              to: {
                /** Select the current item's exact active revision. */
                itemId,
                /** One item-qualified lot supplies a single dense posting for the adjacent-sequence check. */
                lotId: itemId + "-lot",
                /** Each item-b receipt belongs to exactly one alternative placement. */
                placementNodeId: itemId === "intersection-a"
                  ? "intersection-a-bin"
                  : "intersection-b-bin-" + (round % alternativeCount),
              },
              /** Each event adds one real physical piece. */
              amount: stockAmount("1", "piece"),
            });
            journal.append(receipt.event);
            /** An ordinary unrelated delivery leaves a sequence gap between the two selected dimensions. */
            const unrelated = await inventory.stock.receive({
              operationId: itemId + "-unrelated-" + round, occurredAtEpochMs: time0 + round,
              to: { itemId: "intersection-other", placementNodeId: "intersection-other-bin" },
              amount: stockAmount("1", "piece"),
            });
            journal.append(unrelated.event);
          }
        }
        /** Count reads of real numeric posting elements, including binary seeks and heap comparisons. */
        let visitedPostings = 0;
        /** Preserve exact original list references for restoration after the observation. */
        const retainedPostings = [...journal["sequencesByResourceKey"]];
        /** Body reads remain separately observable from private posting-element reads. */
        const eventReads = vi.spyOn(journal["eventsById"], "get");
        try {
          for (const [key, rows] of retainedPostings) {
            journal["sequencesByResourceKey"].set(key, new Proxy(rows, {
              /** Observe only dense sequence-element access and forward the unmodified list behavior. */
              get(target, property, receiver) {
                if (typeof property === "string" && /^\d+$/.test(property)) visitedPostings += 1;
                return Reflect.get(target, property, receiver);
              },
            }));
          }
          /** Equal-size groups have no common event despite both dimensions being populated. */
          const page = journal.queryEvents({
            /** This item supplies exactly 128 real receipt sequences. */
            itemIds: ["intersection-a"],
            /** These alternatives collectively supply the other 128 receipt sequences. */
            placementNodeIds,
            /** Both directions must seek and stop under the same intersection rule. */
            direction,
            /** Empty results cannot justify scanning every alternative for every candidate. */
            limit: 3,
          });
          expect(page.events).toEqual([]);
          expect(page.nextCursor).toBeUndefined();
          expect(eventReads).not.toHaveBeenCalled();
          postingReads.push(visitedPostings);
          /** The same real receipts form two alternating single-posting groups. */
          visitedPostings = 0;
          const adjacent = journal.queryEvents({
            itemIds: ["intersection-a"], lots: [{ itemId: "intersection-b", lotId: "intersection-b-lot" }],
            direction, limit: 3,
          });
          expect(adjacent.events).toEqual([]);
          expect(adjacent.nextCursor).toBeUndefined();
          expect(eventReads).not.toHaveBeenCalled();
          adjacentPostingReads.push(visitedPostings);
          /** Matching pages retain the authored item-b receipt sequences in either direction. */
          const matching = journal.queryEvents({
            itemIds: ["intersection-b"], lots: [{ itemId: "intersection-b", lotId: "intersection-b-lot" }],
            direction, limit: 3,
          });
          expect(matching.events.map(/** Compare independently authored durable receipt order. */ (event) => event.recordSequence))
            .toEqual(direction === InventoryEventQueryDirection.Ascending ? [3, 7, 11] : [511, 507, 503]);
          expect(matching.nextCursor).toBeDefined();
          /** Selecting one alternative leaves widely separated targets inside the dense item posting. */
          visitedPostings = 0;
          eventReads.mockClear();
          const gaps = journal.queryEvents({
            itemIds: ["intersection-a"], placementNodeIds: ["intersection-b-bin-0"], direction, limit: 3,
          });
          expect(gaps.events).toEqual([]);
          expect(gaps.nextCursor).toBeUndefined();
          expect(eventReads).not.toHaveBeenCalled();
          gapPostingReads.push(visitedPostings);
        } finally {
          for (const [key, rows] of retainedPostings) journal["sequencesByResourceKey"].set(key, rows);
          eventReads.mockRestore();
        }
      }
      /** Retain exact observed work in the baseline and fixed test logs. */
      console.info("journal alternative posting reads", direction, postingReads);
      console.info("journal adjacent posting reads", direction, adjacentPostingReads);
      console.info("journal gap posting reads", direction, gapPostingReads);
      // Quadrupling alternatives with the same 256 selected receipts should grow merge work, not multiply every candidate probe.
      const [fewerAlternatives, moreAlternatives] = postingReads;
      if (fewerAlternatives === undefined || moreAlternatives === undefined) {
        throw new Error("Missing posting-read measurements for both alternative counts.");
      }
      expect(moreAlternatives).toBeLessThan(fewerAlternatives * 2);
      // The two-target gap case must seek rather than enumerate the dense posting between its targets.
      expect(gapPostingReads[1]).toBeLessThan(128);
      // Each of the 256 alternating events needs bounded adjacent work, not a full binary seek.
      for (const reads of adjacentPostingReads) expect(reads).toBeLessThanOrEqual(256 * 6);
    },
  );

  it("indexes operation, sequence, whereabouts, and current correction without flat-world scans", () => {
    const journal = createInMemoryInventorySegmentedEventJournal();
    const root = committedEvent(1, { whereaboutsId: "W-1" });
    const firstCorrection = committedEvent(2, {
      correction: {
        correctsEventId: root.eventId,
        reason: "first correction",
      },
    });
    const secondCorrection = committedEvent(3, {
      correction: {
        correctsEventId: root.eventId,
        supersedesCorrectionEventId: firstCorrection.eventId,
        reason: "second correction",
      },
    });

    journal.append(root);
    const rootBeforeCorrection = journal.contentRoot();
    journal.append(firstCorrection);
    journal.append(secondCorrection);

    expect(journal.lastRecordSequence()).toBe(3);
    expect(journal.event(root.eventId)).toEqual(root);
    expect(journal.eventByOperation("operation-1")).toEqual(root);
    expect(journal.eventBySequence(1)).toEqual(root);
    expect(journal.sequencesForWhereabouts("W-1")).toEqual([1, 2, 3]);
    expect(journal.currentCorrectionFor(root.eventId)).toEqual(
      secondCorrection
    );
    expect(journal.contentRoot()).not.toBe(rootBeforeCorrection);

    const materialized = journal.materialize();
    expect(materialized.events[root.eventId]).toEqual(root);
    expect(materialized.eventIdsBySequence["3"]).toBe(
      secondCorrection.eventId
    );
    expect(materialized.eventIdByOperationId["operation-2"]).toBe(
      firstCorrection.eventId
    );
    expect(materialized.eventSequencesByWhereaboutsId["W-1"]).toEqual([
      1, 2, 3,
    ]);
    expect(
      materialized.correctionEventIdByCorrectedEventId[root.eventId]
    ).toBe(secondCorrection.eventId);

    const rebuilt = createInMemoryInventorySegmentedEventJournal({
      events: Object.values(materialized.events),
    });
    expect(rebuilt.contentRoot()).toBe(journal.contentRoot());
    expect(rebuilt.materialize()).toEqual(materialized);
  });

  it("indexes both root and direct correction cohorts without duplicate sequences", () => {
    const journal = createInMemoryInventorySegmentedEventJournal();
    const root = committedEvent(1, { whereaboutsId: "W-1" });
    const firstCorrection = committedEvent(2, {
      whereaboutsId: "W-2",
      correction: {
        correctsEventId: root.eventId,
        reason: "Correction touches another cohort",
      },
    });
    const secondCorrection = committedEvent(3, {
      whereaboutsId: "W-1",
      correction: {
        correctsEventId: root.eventId,
        supersedesCorrectionEventId: firstCorrection.eventId,
        reason: "Correction also touches its root cohort directly",
      },
    });

    journal.append(root);
    journal.append(firstCorrection);
    journal.append(secondCorrection);

    expect(journal.sequencesForWhereabouts("W-1")).toEqual([1, 2, 3]);
    expect(journal.sequencesForWhereabouts("W-2")).toEqual([2]);
    const materialized = journal.materialize();
    expect(materialized.eventSequencesByWhereaboutsId["W-1"]).toEqual([1, 2, 3]);
    expect(materialized.eventSequencesByWhereaboutsId["W-2"]).toEqual([2]);
  });

  it("materializes the same cohort history as the canonical projection after correcting a detach", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "journal-parity-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("5", "piece"),
    });
    const detached = await inventory.stock.detach({
      operationId: "journal-parity-detach",
      occurredAtEpochMs: time1,
      from: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    await inventory.stock.correct({
      operationId: "journal-parity-correct",
      correctsEventId: detached.event.eventId,
      occurredAtEpochMs: time2,
      reason: "Audit shows these units were issued, not detached.",
      replaceWith: (plans) =>
        plans.issue({
          occurredAtEpochMs: time1,
          from: loosePosition("store"),
          amount: stockAmount("2", "piece"),
        }),
    });
    const projection = (await inventory.read.world()).projection;
    const journal = createInMemoryInventorySegmentedEventJournal({
      events: Object.values(projection.events).reverse(),
    });
    const materialized = journal.materialize();
    expect(materialized.eventSequencesByWhereaboutsId).toEqual(
      projection.eventSequencesByWhereaboutsId
    );
    expect(materialized.correctionEventIdByCorrectedEventId).toEqual(
      projection.correctionEventIdByCorrectedEventId
    );
    const whereaboutsId = detached.event.stockEffects.find(
      (effect) => effect.position.whereaboutsId !== undefined
    )?.position.whereaboutsId;
    if (whereaboutsId === undefined) {
      throw new Error("Detached source did not establish a cohort.");
    }
    expect(journal.sequencesForWhereabouts(whereaboutsId)).toEqual([2, 3]);
  });

  it("retrieves historical assertion envelopes through both public storage posting families before omission", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const assertionId = "journal-posting-scrap";
    await inventory.stock.receive({
      operationId: "journal-posting-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("3", "piece"),
    });
    const asserted = await inventory.stock.recordHistorical({
      operationId: "journal-posting-assert",
      occurredAtEpochMs: time2,
      reason: "One piece was initially reported as scrapped.",
      assertions: [{
        assertionId,
        assert: (plans) => plans.scrap({
          occurredAtEpochMs: time1,
          reason: "The original report said one piece was damaged.",
          from: loosePosition("store"),
          amount: stockAmount("1", "piece"),
        }),
      }],
    });
    expect(inventoryEventResourceKeys(asserted.event)).toContain("assertion:" + assertionId);
    expect(inventoryEventDependencyIndexKeys(asserted.event)).toContain("dep:assertion:" + assertionId);
    expect((await inventory.read.positions({ itemId: "item-a" }))[0]?.measurements.primary.quantity.amountMinor).toBe(2);
    for (const resourceKey of ["assertion:" + assertionId, "dep:assertion:" + assertionId]) {
      const page = await storage.queryInventoryEventsByResourceKeys({ resourceKeys: [resourceKey] });
      expect(page.events).toEqual([asserted.event]);
      expect(page.throughRecordSequence).toBe(asserted.event.recordSequence);
    }

    const omitted = await inventory.stock.recordHistorical({
      operationId: "journal-posting-omit",
      occurredAtEpochMs: time2,
      reason: "The scrap report belonged to another item.",
      assertions: [],
      omittedAssertionIds: [assertionId],
    });
    expect(omitted.event.historicalRepair?.omittedAssertionIds).toEqual([assertionId]);
    expect((await inventory.read.positions({ itemId: "item-a" }))[0]?.measurements.primary.quantity.amountMinor).toBe(3);
    const page = await storage.queryInventoryEventsByResourceKeys({ resourceKeys: ["dep:assertion:" + assertionId] });
    expect(page.events).toEqual([asserted.event, omitted.event]);
    expect(page.throughRecordSequence).toBe(omitted.event.recordSequence);
  });

  it("indexes historical-impact-only cohorts exactly like the canonical projection", async () => {
    const inventory = createTestInventory();
    const root = await inventory.stock.receive({
      operationId: "impact-only-root",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("1", "piece"),
    });
    const correction = await inventory.stock.correct({
      operationId: "impact-only-correction",
      occurredAtEpochMs: time1,
      correctsEventId: root.event.eventId,
      reason: "Keep current stock unchanged while retaining impacted cohort evidence.",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: time0,
          to: loosePosition("store"),
          amount: stockAmount("1", "piece"),
        }),
    });
    const impactedWhereaboutsId = "IMPACT-ONLY-COHORT";
    const impactedCorrection = {
      ...correction.event,
      historicalImpact: {
        affectedEventIds:
          correction.event.historicalImpact?.affectedEventIds ?? [
            root.event.eventId,
          ],
        whereaboutsIds: [impactedWhereaboutsId],
        deficits: correction.event.historicalImpact?.deficits ?? [],
      },
    };
    const events = [root.event, impactedCorrection];
    const projection = projectInventoryEvents({
      catalog: createTabletCatalog(),
      events,
      deficitPolicy: InventoryDeficitPolicy.Reject,
    });
    const journal = createInMemoryInventorySegmentedEventJournal({ events });

    expect(journal.sequencesForWhereabouts(impactedWhereaboutsId)).toEqual(
      projection.eventSequencesByWhereaboutsId[impactedWhereaboutsId]
    );
    expect(journal.materialize().eventSequencesByWhereaboutsId).toEqual(
      projection.eventSequencesByWhereaboutsId
    );
  });

  it("leaves assertion indexes unchanged when one repair append is rejected", async () => {
    const inventory = createTestInventory();
    const root = await inventory.stock.receive({
      operationId: "journal-atomic-root",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    const repair = await inventory.stock.recordHistorical({
      operationId: "journal-atomic-repair",
      occurredAtEpochMs: time2,
      reason: "One piece was historically discarded.",
      assertions: [
        {
          assertionId: "journal-atomic-scrap",
          assert: (plans) =>
            plans.scrap({
              occurredAtEpochMs: time1,
              from: loosePosition("store"),
              amount: stockAmount("1", "piece"),
              reason: "Historical disposal.",
            }),
        },
      ],
    });
    const journal = createInMemoryInventorySegmentedEventJournal({
      events: [root.event, repair.event],
    });
    const beforeRoot = journal.contentRoot();
    const beforeMaterialized = journal.materialize();
    const rejected = {
      ...repair.event,
      eventId: "journal-atomic-rejected",
      operationId: "journal-atomic-rejected",
      recordedAtEpochMs: time2 + 1,
      recordSequence: 3,
      historicalRepair: {
        assertions: [],
        omittedAssertionIds: [
          "journal-atomic-scrap",
          "journal-atomic-missing",
        ],
      },
    };

    expect(() => journal.append(rejected)).toThrow("omits unknown assertion");
    expect(journal.lastRecordSequence()).toBe(2);
    expect(journal.contentRoot()).toBe(beforeRoot);
    expect(journal.materialize()).toEqual(beforeMaterialized);

    journal.append({
      ...rejected,
      eventId: "journal-atomic-valid",
      operationId: "journal-atomic-valid",
      historicalRepair: {
        assertions: [],
        omittedAssertionIds: ["journal-atomic-scrap"],
      },
    });
    expect(journal.lastRecordSequence()).toBe(3);
    expect(journal.eventBySequence(3)?.eventId).toBe("journal-atomic-valid");
  });

  it("fails closed on sequence, operation, and correction ownership conflicts", () => {
    const journal = createInMemoryInventorySegmentedEventJournal();
    const root = committedEvent(1);
    journal.append(root);

    expect(() => journal.append(committedEvent(3))).toThrow(
      "recordSequence 2"
    );
    expect(() =>
      journal.append({
        ...committedEvent(2),
        operationId: root.operationId,
      })
    ).toThrow("operationId");

    journal.append(
      committedEvent(2, {
        correction: {
          correctsEventId: root.eventId,
          reason: "first",
        },
      })
    );
    expect(() =>
      journal.append(
        committedEvent(3, {
          correction: {
            correctsEventId: root.eventId,
            reason: "missing supersession",
          },
        })
      )
    ).toThrow("must supersede");
  });

  /** Bounded pages must not enumerate all prior indexed postings on each request. */
  it("pages overlapping resource postings without scanning retained history", () => {
    const journal = createInMemoryInventorySegmentedEventJournal();
    const root = committedEvent(1, { whereaboutsId: "HOT-COHORT" });
    const second = committedEvent(2, { whereaboutsId: "HOT-COHORT" });
    const secondKeys = new Set([
      ...inventoryEventDependencyIndexKeys(second),
      ...inventoryEventResourceKeys(second),
    ]);
    const commonKeys = [
      ...inventoryEventDependencyIndexKeys(root),
      ...inventoryEventResourceKeys(root),
    ].filter((key) => secondKeys.has(key));
    expect(commonKeys.length).toBeGreaterThanOrEqual(2);
    const selectedKeys = [...new Set(commonKeys)].slice(0, 2);
    for (let sequence = 1; sequence <= 1_200; sequence += 1) {
      journal.append(committedEvent(sequence, { whereaboutsId: "HOT-COHORT" }));
    }

    // A read-only proxy on the real posting index witnesses work, not wall-clock noise.
    const storedIndex: unknown = Reflect.get(journal, "sequencesByResourceKey");
    if (!(storedIndex instanceof Map)) {
      throw new Error("Expected an indexed segmented journal.");
    }
    let visitedPostings = 0;
    for (const key of selectedKeys) {
      const rows: readonly number[] | undefined = storedIndex.get(key);
      if (rows === undefined) throw new Error("Missing retained resource posting.");
      storedIndex.set(
        key,
        new Proxy(rows, {
          get(target, property, receiver) {
            if (typeof property === "string" && /^\d+$/.test(property)) {
              visitedPostings += 1;
            }
            return Reflect.get(target, property, receiver);
          },
        })
      );
    }
    const first = journal.queryEventsByResourceKeys({
      resourceKeys: [...selectedKeys, selectedKeys[0]!],
      afterRecordSequence: 600,
      limit: 7,
    });
    expect(first.events.map((event) => event.recordSequence)).toEqual([
      601, 602, 603, 604, 605, 606, 607,
    ]);
    expect(first.nextAfterRecordSequence).toBe(607);
    const firstCursor = first.nextAfterRecordSequence;
    if (firstCursor === undefined) throw new Error("Expected a resource continuation cursor.");
    const secondPage = journal.queryEventsByResourceKeys({
      resourceKeys: selectedKeys,
      afterRecordSequence: firstCursor,
      limit: 7,
    });
    expect(secondPage.events.map((event) => event.recordSequence)).toEqual([
      608, 609, 610, 611, 612, 613, 614,
    ]);
    expect(secondPage.nextAfterRecordSequence).toBe(614);
    // A bounded 14-result query may probe the two lists ~O(log N + limit);
    // the old path touches all 4,800 postings for these two pages.
    expect(visitedPostings).toBeLessThan(200);
  });

  /** Union pages preserve ordering, de-duplication, gaps and terminal cursors. */
  it("merges sparse resource keys across multiple cursor pages", () => {
    const journal = createInMemoryInventorySegmentedEventJournal();
    for (let sequence = 1; sequence <= 29; sequence += 1) {
      journal.append(committedEvent(sequence, {
        whereaboutsId: sequence % 2 === 1 ? "ODD-COHORT" : "EVEN-COHORT",
      }));
    }
    const oddKey = inventoryEventDependencyIndexKeys(
      committedEvent(1, { whereaboutsId: "ODD-COHORT" })
    ).find((key) => key.startsWith("dep:pool:"));
    const evenKey = inventoryEventDependencyIndexKeys(
      committedEvent(2, { whereaboutsId: "EVEN-COHORT" })
    ).find((key) => key.startsWith("dep:pool:"));
    if (oddKey === undefined || evenKey === undefined) {
      throw new Error("Expected stable resource-pool index keys.");
    }

    const odd = journal.queryEventsByResourceKeys({
      resourceKeys: [oddKey],
      afterRecordSequence: 15,
      limit: 3,
    });
    expect(odd.events.map((event) => event.recordSequence)).toEqual([17, 19, 21]);
    expect(odd.nextAfterRecordSequence).toBe(21);

    const union = journal.queryEventsByResourceKeys({
      resourceKeys: [evenKey, oddKey, oddKey],
      afterRecordSequence: 24,
      limit: 4,
    });
    expect(union.events.map((event) => event.recordSequence)).toEqual([25, 26, 27, 28]);
    expect(union.nextAfterRecordSequence).toBe(28);
    const unionCursor = union.nextAfterRecordSequence;
    if (unionCursor === undefined) throw new Error("Expected a union continuation cursor.");
    const final = journal.queryEventsByResourceKeys({
      resourceKeys: [oddKey, evenKey],
      afterRecordSequence: unionCursor,
      limit: 4,
    });
    expect(final.events.map((event) => event.recordSequence)).toEqual([29]);
    expect(final.nextAfterRecordSequence).toBeUndefined();

    const empty = journal.queryEventsByResourceKeys({
      resourceKeys: [oddKey],
      afterRecordSequence: 29,
    });
    expect(empty.events).toEqual([]);
    expect(empty.nextAfterRecordSequence).toBeUndefined();
  });

  it(
    "keeps append cost effectively independent of 10k vs 100k retained events",
    () => {
      const baselineMs = benchmarkJournalAppend(10_000, 1_000);
      const warehouseMs = benchmarkJournalAppend(100_000, 1_000);
      expect(warehouseMs).toBeLessThan(baselineMs * 5 + 0.1);
      console.log(
        JSON.stringify({
          adapter: "segmented-event-journal",
          baselineEvents: 10_000,
          warehouseEvents: 100_000,
          baselineTailAverageAppendMs: baselineMs,
          warehouseTailAverageAppendMs: warehouseMs,
        })
      );
    },
    30_000
  );
});
