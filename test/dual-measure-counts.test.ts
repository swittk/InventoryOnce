import { assertAbstractInventoryInvariants } from "./formal-implementation-abstraction.js";
import { describe, expect, it } from "vitest";

import {
  InventoryDeficitPolicy,
  InventoryReservationStatus,
  InventoryEventKind,
  InventoryMeasurementAxisRole,
  InventoryMeasurementRequirement,
  InventoryTrackingRequirement,
  compareQuantity,
  createInventoryOnce,
  defineInventoryCatalog,
  defineInventoryItem,
  defineInventoryPackaging,
  inventoryMeasurement,
  inventoryMeasurementAt,
  inventoryMeasurementVector,
  measuredStockAmount,
  packageAmount,
  parseQuantity,
  unitCode,
} from "../src/index.js";
import { createInMemoryInventoryDurableStorage } from "../src/storage-api.js";
import { canonicalForwardingStorage } from "./test-fixtures.js";

const occurredAtEpochMs = 1893456000000;
const itemId = "measured-count-item";
const itemRevisionId = "measured-count-item-v1";

/** Define the shared item with primary piece count and independent weight axes. */
function measuredItem() {
  return defineInventoryItem({
    itemId,
    revisionId: itemRevisionId,
    primaryAxis: {
      axisId: "pieces",
      role: InventoryMeasurementAxisRole.Primary,
      unit: unitCode("piece"),
      requirement: InventoryMeasurementRequirement.Required,
    },
    independentAxes: [{
      axisId: "weight",
      role: InventoryMeasurementAxisRole.Independent,
      unit: unitCode("kg"),
      requirement: InventoryMeasurementRequirement.Optional,
    }],
    reservationAxisId: "pieces",
    tracking: {
      lot: InventoryTrackingRequirement.Forbidden,
      serial: InventoryTrackingRequirement.Forbidden,
    },
    qualifiedDimensions: [],
  });
}

/** Build one normalized piece/weight measurement vector for count fixtures. */
function measuredVector(pieces: string, weight: string) {
  return inventoryMeasurementVector(
    { axisId: "pieces", quantity: parseQuantity(pieces, "piece") },
    [{ axisId: "weight", quantity: parseQuantity(weight, "kg") }],
  );
}

/** Create one in-memory InventoryOnce instance with the measured item and optional packaging. */
function inventoryFor(packagingRevisions: ReturnType<typeof defineInventoryPackaging>[] = []) {
  const item = measuredItem();
  const catalog = defineInventoryCatalog({
    itemRevisions: [item],
    activeItemRevisionIds: { [itemId]: itemRevisionId },
    packagingRevisions,
  });
  return createInventoryOnce({
    catalog,
    storage: createInMemoryInventoryDurableStorage(),
    clock: { nowEpochMs: () => occurredAtEpochMs },
  });
}

/** Create two public facades sharing current measured-item truth under different deficit policies. */
function measuredShortageFacades() {
  const catalog = defineInventoryCatalog({
    itemRevisions: [measuredItem()],
    activeItemRevisionIds: { [itemId]: itemRevisionId },
  });
  const storage = createInMemoryInventoryDurableStorage();
  const clock = { nowEpochMs: () => occurredAtEpochMs + 10_000 };
  return {
    recorder: createInventoryOnce({
      catalog, storage, clock, deficitPolicy: InventoryDeficitPolicy.Record,
    }),
    strict: createInventoryOnce({
      catalog, storage, clock, deficitPolicy: InventoryDeficitPolicy.Reject,
    }),
  };
}

/** One positive transaction amount with exact piece and independently measured weight. */
function measuredShortageAmount(pieces: string, weight: string) {
  return measuredStockAmount(pieces, "piece", [
    { axisId: "weight", value: weight, unit: "kg" },
  ]);
}

describe("historical shortages on independently measured stock", () => {
  it.each([false, true])("requires a recount when a late weight observation would make live axes disagree (canonical: %s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({
      catalog: defineInventoryCatalog({ itemRevisions: [measuredItem()], activeItemRevisionIds: { [itemId]: itemRevisionId } }),
      storage: canonical ? canonicalForwardingStorage(backing) : backing,
      clock: { nowEpochMs: () => occurredAtEpochMs + 10 }, deficitPolicy: InventoryDeficitPolicy.Record,
    });
    const position = { itemId, itemRevisionId, placementNodeId: "store" };
    const selector = { itemId, placementNodeIds: ["store"] };
    await inventory.stock.receive({ operationId: "received", occurredAtEpochMs, to: position, amount: measuredShortageAmount("2", "2") });
    await inventory.counts.start({ operationId: "start", countId: "count", startedAtEpochMs: occurredAtEpochMs, selector });
    await inventory.counts.observe({ operationId: "observe", countId: "count", observedAtEpochMs: occurredAtEpochMs + 1,
      observations: [{ position, measurements: measuredVector("2", "1") }], });
    await inventory.stock.issue({ operationId: "later", occurredAtEpochMs: occurredAtEpochMs + 2,
      from: position, amount: measuredShortageAmount("1", "1.5"), });
    const before = await backing.readWorld();
    await expect(inventory.counts.reconcile({ operationId: "reconcile", countId: "count", completedAtEpochMs: occurredAtEpochMs + 3 }))
      .rejects.toThrow(/requires a recount.*axis 'weight'/);
    expect(await backing.readOperation("reconcile")).toBeUndefined();
    expect(await backing.readWorld()).toEqual(before);
    await inventory.counts.replaceAbsolute({ operationId: "recount", countId: "recount", itemRevisionId,
      selector, observedMeasurements: measuredVector("1", "0.75"), occurredAtEpochMs: occurredAtEpochMs + 3, });
    expect(await inventory.read.positions(selector)).toEqual([{ key: position, measurements: measuredVector("1", "0.75") }]);
  });

  it("keeps an exact fixed-weight box claim fulfillable after identical stock merges", async () => {
    const item = defineInventoryItem({ ...measuredItem(), reservationAxisId: "weight" });
    const box = defineInventoryPackaging({
      revisionId: "fixed-weight-box", itemId, itemRevisionId, packageUnit: unitCode("box"),
      fixedContents: measuredVector("1", "3"),
    }, item);
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [itemId]: itemRevisionId }, packagingRevisions: [box],
    });
    const inventory = createInventoryOnce({
      catalog, storage: createInMemoryInventoryDurableStorage(), clock: { nowEpochMs: () => occurredAtEpochMs + 10 },
    });
    const position = { itemId, itemRevisionId, placementNodeId: "store", packagingRevisionId: box.revisionId };
    const selector = { itemId, placementNodeIds: ["store"] };
    const three = parseQuantity("3", "kg");
    await inventory.stock.receive({ operationId: "first-box", occurredAtEpochMs, to: position, amount: packageAmount(1, box.revisionId) });
    await inventory.reservations.reserve({
      operationId: "reserve", reservationId: "held", itemRevisionId, selector, requested: three, createdAtEpochMs: occurredAtEpochMs + 1,
    });
    await inventory.reservations.allocate({
      operationId: "allocate", reservationId: "held", occurredAtEpochMs: occurredAtEpochMs + 1,
      allocations: [{ position, quantity: three }],
    });
    const claimBeforeMerge = await inventory.read.reservation("held");
    expect(claimBeforeMerge?.allocations).toEqual([{ position, quantity: three }]);
    await inventory.stock.receive({
      operationId: "second-box", occurredAtEpochMs: occurredAtEpochMs + 2, to: position, amount: packageAmount(1, box.revisionId),
    });
    const positions = await inventory.read.positions(selector);
    expect(positions).toHaveLength(1);
    expect(positions[0]?.key).toEqual(position);
    expect(positions[0]?.measurements).toEqual(measuredVector("2", "6"));
    expect(await inventory.read.reservation("held")).toEqual(claimBeforeMerge);
    expect((await inventory.read.reservationFeasibility()).groups[0]).toMatchObject({
      fulfillable: three, shortage: parseQuantity("0", "kg"),
    });
  });

  it("reserves, allocates, and consumes a single fixed-weight box when multiple boxes sit in the row first", async () => {
    const item = defineInventoryItem({ ...measuredItem(), reservationAxisId: "weight" });
    const box = defineInventoryPackaging({
      revisionId: "fixed-weight-box-2x", itemId, itemRevisionId, packageUnit: unitCode("box"),
      fixedContents: measuredVector("1", "3"),
    }, item);
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [itemId]: itemRevisionId }, packagingRevisions: [box],
    });
    const inventory = createInventoryOnce({
      catalog, storage: createInMemoryInventoryDurableStorage(), clock: { nowEpochMs: () => occurredAtEpochMs + 10 },
    });
    const position = { itemId, itemRevisionId, placementNodeId: "store", packagingRevisionId: box.revisionId };
    const selector = { itemId, placementNodeIds: ["store"] };
    const three = parseQuantity("3", "kg");
    await inventory.stock.receive({
      operationId: "two-boxes-first", occurredAtEpochMs, to: position, amount: packageAmount(2, box.revisionId),
    });
    await inventory.reservations.reserve({
      operationId: "reserve-one-box", reservationId: "one-box", itemRevisionId, selector, requested: three, createdAtEpochMs: occurredAtEpochMs + 1,
    });
    expect((await inventory.read.reservationFeasibility()).groups[0]).toMatchObject({
      fulfillable: three, shortage: parseQuantity("0", "kg"),
    });
    await inventory.reservations.allocate({
      operationId: "allocate-one-box", reservationId: "one-box", occurredAtEpochMs: occurredAtEpochMs + 1,
      allocations: [{ position, quantity: three }],
    });
    await inventory.reservations.consume({
      operationId: "consume-one-box", reservationId: "one-box", occurredAtEpochMs: occurredAtEpochMs + 2,
      fulfillment: [{ from: position, amount: packageAmount(1, box.revisionId) }],
    });
    expect((await inventory.read.reservation("one-box"))?.status).toBe(InventoryReservationStatus.Consumed);
    const remaining = await inventory.read.positions(selector);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.measurements).toEqual(measuredVector("1", "3"));
  });

  it.each([
    ["before", 2, 3, "2", "34"],
    ["straddling", 2, 5, "1", "10"],
    ["after", 5, 6, "3", "33"],
    ["omitted", 2, 3, "3", "33"],
  ] as const)("counts only active repair assertions at the observation (%s)", async (mode, issueOffset, receiveOffset, pieces, weight) => {
    const { strict: inventory } = measuredShortageFacades();
    const position = { itemId, itemRevisionId, placementNodeId: "store" };
    const selector = { itemId, placementNodeIds: ["store"] };
    await inventory.stock.receive({
      operationId: "receive", occurredAtEpochMs, to: position, amount: measuredShortageAmount("3", "33"),
    });
    await inventory.counts.start({ operationId: "start", countId: "count", selector, startedAtEpochMs: occurredAtEpochMs });
    await inventory.counts.observe({
      operationId: "observe", countId: "count", observedAtEpochMs: occurredAtEpochMs + 4,
      observations: [{ position, measurements: measuredVector(pieces, weight) }],
    });
    await inventory.stock.recordHistorical({
      operationId: "late-repair", occurredAtEpochMs: occurredAtEpochMs + 7, reason: "Record late issue and receipt.",
      assertions: [
        { assertionId: "late-issue", assert: (plans) => plans.issue({
          occurredAtEpochMs: occurredAtEpochMs + issueOffset, from: position, amount: measuredShortageAmount("2", "23"),
        }) },
        { assertionId: "late-receipt", assert: (plans) => plans.receive({
          occurredAtEpochMs: occurredAtEpochMs + receiveOffset, to: position, amount: measuredShortageAmount("1", "24"),
        }) },
      ],
    });
    if (mode === "omitted") {
      await inventory.stock.recordHistorical({
        operationId: "omit-repair", occurredAtEpochMs: occurredAtEpochMs + 8, reason: "Remove both superseded assertions.",
        assertions: [], omittedAssertionIds: ["late-issue", "late-receipt"],
      });
    }
    const command = { operationId: "reconcile", countId: "count", completedAtEpochMs: occurredAtEpochMs + 9 };
    const result = await inventory.counts.reconcile(command);
    expect(result.event).toBeUndefined();
    expect((await inventory.counts.reconcile(command)).replayed).toBe(true);
    expect((await inventory.read.positions(selector)).map(({ measurements }) => measurements))
      .toEqual([mode === "omitted" ? measuredVector("3", "33") : measuredVector("2", "34")]);
  });

  it.each([false, true].flatMap((canonical) => ["10", "1"].map((weight) => ({ canonical, weight }))))(
    "reports only negative historical axes as shortage magnitudes (canonical=$canonical, weight=$weight)",
    async ({ canonical, weight }) => {
      const catalog = defineInventoryCatalog({
        itemRevisions: [measuredItem()], activeItemRevisionIds: { [itemId]: itemRevisionId },
      });
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const clock = { nowEpochMs: () => occurredAtEpochMs + 100 };
      const recorder = createInventoryOnce({ catalog, storage, clock, deficitPolicy: InventoryDeficitPolicy.Record });
      const strict = createInventoryOnce({ catalog, storage, clock, deficitPolicy: InventoryDeficitPolicy.Reject });
      const position = { itemId, placementNodeId: "chronological-measured" };
      const first = await recorder.stock.receive({ operationId: "early", occurredAtEpochMs: occurredAtEpochMs + 10,
        to: position, amount: measuredShortageAmount("3", "10") });
      await recorder.stock.receive({ operationId: "later", occurredAtEpochMs: occurredAtEpochMs + 30,
        to: position, amount: measuredShortageAmount("2", "2") });
      await recorder.stock.issue({ operationId: "backdated", occurredAtEpochMs: occurredAtEpochMs + 20,
        from: position, amount: measuredShortageAmount("2", "2") });
      const correction: Parameters<typeof recorder.stock.correct>[0] = {
        operationId: "correct-early", correctsEventId: first.event.eventId,
        occurredAtEpochMs: occurredAtEpochMs + 40, reason: "Correct the measured receipt.",
        replaceWith: (plans) => plans.receive({ occurredAtEpochMs: occurredAtEpochMs + 10,
          to: position, amount: measuredShortageAmount("1", weight) }),
      };
      expect(await strict.stock.planCorrection(correction)).toMatchObject({
        valid: false, conflict: { code: "negative-stock" },
      });
      await expect(strict.stock.correct(correction)).rejects.toThrow("negative stock interval");
      const plan = await recorder.stock.planCorrection(correction);
      expect(plan.valid).toBe(true);
      if (!plan.valid) throw new Error(plan.conflict.message);
      const expected = measuredVector("1", weight === "10" ? "0" : "1");
      expect(plan.impact.deficits).toMatchObject([{
        maximumDeficit: expected, startedAtEpochMs: occurredAtEpochMs + 20, endedAtEpochMs: occurredAtEpochMs + 30,
      }]);
      const committed = await recorder.stock.correct(correction);
      expect(committed.event.historicalImpact?.deficits).toEqual(plan.impact.deficits);
      expect((await recorder.read.positions({ itemId })).map(({ measurements }) => measurements))
        .toEqual([measuredVector("1", weight)]);
      expect(await recorder.stock.correct(correction)).toEqual({ ...committed, replayed: true });
    }
  );

  it.each([false, true].flatMap((canonical) =>
    [InventoryDeficitPolicy.Record, InventoryDeficitPolicy.Reject].flatMap((deficitPolicy) =>
      [false, true].map((deficient) => ({ canonical, deficitPolicy, deficient })))))(
    "tracks secondary-only historical deficits (canonical=$canonical, policy=$deficitPolicy, deficient=$deficient)",
    async ({ canonical, deficitPolicy, deficient }) => {
      const catalog = defineInventoryCatalog({
        itemRevisions: [measuredItem()], activeItemRevisionIds: { [itemId]: itemRevisionId },
      });
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const clock = { nowEpochMs: () => occurredAtEpochMs + 100 };
      /** Reopen the same durable world under the tested deficit policy. */
      const reopen = () => createInventoryOnce({ catalog, storage, clock, deficitPolicy });
      const inventory = reopen();
      const position = { itemId, placementNodeId: "secondary-historical" };
      const early = await inventory.stock.receive({ operationId: "early", occurredAtEpochMs: occurredAtEpochMs + 10,
        to: position, amount: measuredShortageAmount("5", "10") });
      const later = await inventory.stock.receive({ operationId: "later", occurredAtEpochMs: occurredAtEpochMs + 30,
        to: position, amount: measuredShortageAmount("2", "10") });
      const debit = await inventory.stock.issue({ operationId: "backdated", occurredAtEpochMs: occurredAtEpochMs + 20,
        from: position, amount: measuredShortageAmount("2", "5") });
      const correction: Parameters<typeof inventory.stock.correct>[0] = {
        operationId: "correct-early", correctsEventId: early.event.eventId,
        occurredAtEpochMs: occurredAtEpochMs + 40, reason: "Correct the measured receipt.",
        replaceWith: (plans) => plans.receive({ occurredAtEpochMs: occurredAtEpochMs + 10,
          to: position, amount: measuredShortageAmount("3", deficient ? "1" : "6") }),
      };
      const before = await inventory.read.world();
      const plan = await inventory.stock.planCorrection(correction);
      expect(await inventory.read.world()).toEqual(before);
      if (deficient && deficitPolicy === InventoryDeficitPolicy.Reject) {
        expect(plan).toMatchObject({ valid: false, conflict: { code: "negative-stock" } });
        await expect(inventory.stock.correct(correction)).rejects.toThrow("negative stock interval");
        expect(await inventory.read.world()).toEqual(before);
        expect(await backing.readOperation(correction.operationId)).toBeUndefined();
        return;
      }
      expect(plan.valid).toBe(true);
      if (!plan.valid) throw new Error(plan.conflict.message);
      const key = { ...position, itemRevisionId };
      expect(debit.event.stockEffects.map((effect) => effect.position)).toEqual([key]);
      expect(plan.impact.deficits).toEqual(deficient ? [{
        itemRevisionId, position: key, maximumDeficit: measuredVector("0", "4"),
        startedByEventId: debit.event.eventId, startedAtEpochMs: occurredAtEpochMs + 20,
        endedByEventId: later.event.eventId, endedAtEpochMs: occurredAtEpochMs + 30,
      }] : []);
      const committed = await inventory.stock.correct(correction);
      expect(committed.event.historicalImpact?.deficits).toEqual(plan.impact.deficits);
      expect((await inventory.read.positions({ itemId })).map(({ key, measurements }) => ({ key, measurements })))
        .toEqual([{ key, measurements: measuredVector("3", deficient ? "6" : "11") }]);
      const after = await inventory.read.world();
      expect(await reopen().stock.correct(correction)).toEqual({ ...committed, replayed: true });
      expect(await inventory.read.world()).toEqual(after);
    }
  );

  it.each([false, true].flatMap((canonical) => [false, true].map((deficient) => ({ canonical, deficient }))))(
    "keeps historical intervals open while weight remains negative (canonical=$canonical, deficient=$deficient)",
    async ({ canonical, deficient }) => {
      const catalog = defineInventoryCatalog({
        itemRevisions: [measuredItem()], activeItemRevisionIds: { [itemId]: itemRevisionId },
      });
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const inventory = createInventoryOnce({ catalog, storage,
        clock: { nowEpochMs: () => occurredAtEpochMs + 100 }, deficitPolicy: InventoryDeficitPolicy.Record });
      const position = { itemId, placementNodeId: "secondary-close" };
      const early = await inventory.stock.receive({ operationId: "early", occurredAtEpochMs: occurredAtEpochMs + 10,
        to: position, amount: measuredShortageAmount("5", "10") });
      const later = await inventory.stock.receive({ operationId: "later", occurredAtEpochMs: occurredAtEpochMs + 30,
        to: position, amount: measuredShortageAmount("2", "10") });
      const piecesRecovered = await inventory.stock.receive({ operationId: "pieces-recovered", occurredAtEpochMs: occurredAtEpochMs + 25,
        to: position, amount: measuredShortageAmount("3", "1") });
      const debit = await inventory.stock.issue({ operationId: "backdated", occurredAtEpochMs: occurredAtEpochMs + 20,
        from: position, amount: measuredShortageAmount("2", "5") });
      await inventory.stock.issue({ operationId: "later-debit", occurredAtEpochMs: occurredAtEpochMs + 27,
        from: position, amount: measuredShortageAmount("1", "3") });
      const correction: Parameters<typeof inventory.stock.correct>[0] = {
        operationId: "correct-early", correctsEventId: early.event.eventId,
        occurredAtEpochMs: occurredAtEpochMs + 40, reason: "Correct the measured receipt.",
        replaceWith: (plans) => plans.receive({ occurredAtEpochMs: occurredAtEpochMs + 10,
          to: position, amount: measuredShortageAmount("1", deficient ? "1" : "7") }),
      };
      const before = await inventory.read.world();
      const plan = await inventory.stock.planCorrection(correction);
      expect(await inventory.read.world()).toEqual(before);
      expect(plan.valid).toBe(true);
      if (!plan.valid) throw new Error(plan.conflict.message);
      // Pieces recover at t25; a later outflow deepens only weight before the t30 receipt.
      expect(plan.impact.deficits).toEqual([{
        itemRevisionId, position: debit.event.stockEffects[0]!.position,
        maximumDeficit: measuredVector("1", deficient ? "6" : "0"),
        startedByEventId: debit.event.eventId, startedAtEpochMs: occurredAtEpochMs + 20,
        endedByEventId: (deficient ? later : piecesRecovered).event.eventId,
        endedAtEpochMs: occurredAtEpochMs + (deficient ? 30 : 25),
      }]);
      const committed = await inventory.stock.correct(correction);
      expect(committed.event.historicalImpact?.deficits).toEqual(plan.impact.deficits);
      expect((await inventory.read.positions({ itemId })).map(({ measurements }) => measurements))
        .toEqual([measuredVector("3", deficient ? "4" : "10")]);
      const after = await inventory.read.world();
      expect(await inventory.stock.correct(correction)).toEqual({ ...committed, replayed: true });
      expect(await inventory.read.world()).toEqual(after);
    }
  );

  it("rejects a historical correction deepening weight despite an unchanged piece peak", async () => {
    const { recorder, strict } = measuredShortageFacades();
    const position = { itemId, placementNodeId: "measured-historical-bin" };
    await recorder.stock.issue({
      operationId: "measured-old-issue",
      occurredAtEpochMs,
      from: position,
      amount: measuredShortageAmount("5", "5"),
    });
    const originalReceipt = await recorder.stock.receive({
      operationId: "measured-old-receipt",
      occurredAtEpochMs: occurredAtEpochMs + 1_000,
      to: position,
      amount: measuredShortageAmount("4", "4"),
    });
    await recorder.stock.issue({
      operationId: "measured-later-issue",
      occurredAtEpochMs: occurredAtEpochMs + 2_000,
      from: position,
      amount: measuredShortageAmount("2", "8.25"),
    });
    await recorder.stock.receive({
      operationId: "measured-settling-receipt",
      occurredAtEpochMs: occurredAtEpochMs + 3_000,
      to: position,
      amount: measuredShortageAmount("5", "10.25"),
    });

    const correction = {
      operationId: "measured-reduce-earlier-receipt",
      correctsEventId: originalReceipt.event.eventId,
      occurredAtEpochMs: occurredAtEpochMs + 4_000,
      reason: "Only three pieces and three kilograms were delivered.",
      replaceWith: (plans: Parameters<typeof strict.stock.planCorrection>[0]["replaceWith"] extends
        (plans: infer Plans) => unknown ? Plans : never) =>
        plans.receive({
          occurredAtEpochMs: occurredAtEpochMs + 1_000,
          to: position,
          amount: measuredShortageAmount("3", "3"),
        }),
    };
    // The old primary peak remains five pieces, but weight worsens from 9.25 to 10.25 kg.
    expect(await strict.stock.planCorrection(correction)).toMatchObject({
      valid: false,
      conflict: { code: "negative-stock" },
    });
    await expect(strict.stock.correct(correction)).rejects.toThrow("negative");

    const recordPlan = await recorder.stock.planCorrection({
      ...correction,
      operationId: "measured-record-worsened-weight",
    });
    expect(recordPlan.valid).toBe(true);
    if (!recordPlan.valid) throw new Error(recordPlan.conflict.message);
    expect(recordPlan.impact.deficits).toHaveLength(1);
    expect(recordPlan.impact.deficits[0]?.maximumDeficit.primary.quantity.amountMinor).toBe(5);
    expect(
      inventoryMeasurementAt(
        recordPlan.impact.deficits[0]!.maximumDeficit,
        "weight",
        unitCode("kg"),
      ).amountMinor,
    ).toBe(1025);

    const before = await strict.read.world();
    // The piece peak stays five, but debt after the receipt grows from one piece to two.
    const deeperPrimary: Parameters<typeof strict.stock.correct>[0] = {
      ...correction,
      operationId: "measured-correction-deepens-intermediate-pieces",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: occurredAtEpochMs + 1_000,
          to: position,
          amount: measuredShortageAmount("3", "4"),
        }),
    };
    expect(await strict.stock.planCorrection(deeperPrimary)).toMatchObject({
      valid: false, conflict: { code: "negative-stock" },
    });
    await expect(strict.stock.correct(deeperPrimary)).rejects.toThrow("negative");
    expect(await strict.read.world()).toEqual(before);

    // Increasing the receipt reduces primary debt and leaves every weight balance unchanged.
    const improving: Parameters<typeof strict.stock.correct>[0] = {
      ...correction,
      operationId: "measured-correction-reduces-intermediate-pieces",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: occurredAtEpochMs + 1_000,
          to: position,
          amount: measuredShortageAmount("4.5", "4"),
        }),
    };
    const safe = await strict.stock.planCorrection(improving);
    expect(safe.valid).toBe(true);
    if (!safe.valid) throw new Error(safe.conflict.message);
    expect(safe.impact.deficits).toEqual([]);
    expect(await strict.read.world()).toEqual(before);
    const committed = await strict.stock.correct(improving);
    const positions = await strict.read.positions({ itemId });
    expect(positions).toHaveLength(1);
    const current = positions[0];
    if (current === undefined) throw new Error("Expected the improved measured position.");
    expect(current.key).toMatchObject({ ...position, itemRevisionId });
    // The retained weight scale is evidence; compare exact values instead of decimal formatting.
    expect(compareQuantity(current.measurements.primary.quantity, parseQuantity("2.5", "piece"))).toBe(0);
    expect(compareQuantity(
      inventoryMeasurementAt(current.measurements, "weight", unitCode("kg")),
      parseQuantity("1", "kg"),
    )).toBe(0);
    const after = await strict.read.world();
    expect(await strict.stock.correct(improving)).toEqual({ ...committed, replayed: true });
    expect(await strict.read.world()).toEqual(after);
  });
});

describe("measurement axis identity", () => {
  it("rejects surrounding whitespace instead of creating a second logical axis identity", () => {
    expect(() => inventoryMeasurement("weight ", parseQuantity("5", "kg"))).toThrow(
      "Measurement axisId must not contain surrounding whitespace",
    );
    expect(() => inventoryMeasurementVector(
      { axisId: "pieces", quantity: parseQuantity("1", "piece") },
      [{ axisId: " weight", quantity: parseQuantity("5", "kg") }],
    )).toThrow("Measurement axisId must not contain surrounding whitespace");
  });
});

describe("independent physical count reconciliation", () => {
  it.each([false, true])("reports only whole fulfillable claims after reweighing (canonical: %s)", async (canonical) => {
    const item = defineInventoryItem({
      ...measuredItem(),
      reservationAxisId: "weight",
      tracking: { lot: InventoryTrackingRequirement.Forbidden, serial: InventoryTrackingRequirement.Optional },
    });
    const packaging = defineInventoryPackaging({
      revisionId: "reweighed-box", itemId, itemRevisionId, packageUnit: unitCode("box"),
      fixedContents: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("24", "piece") }, []),
    }, item);
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [itemId]: itemRevisionId }, packagingRevisions: [packaging],
    });
    const selector = { itemId, placementNodeIds: ["held"] };
    for (const [shape, pieces, identity] of [
      ["serial", "1", { serialId: "held-serial" }],
      ["package", "24", { packagingRevisionId: packaging.revisionId }],
      ["loose", "2", {}],
    ] as const) {
      for (const [weight, heldFulfillable] of [["2.5", 2.5], ["3", 3], ["4.25", shape === "loose" ? 3 : 0]] as const) {
        for (const broad of [false, true]) {
          // A failpoint routes reference writes through the canonical staged coordinator.
          const storage = createInMemoryInventoryDurableStorage(canonical ? { failpoint: () => undefined } : {});
          const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => occurredAtEpochMs + 10 } });
          const quantity = parseQuantity("3", "kg");
          const amount = shape === "package"
            ? packageAmount(1, packaging.revisionId, [{ axisId: "weight", value: "3", unit: "kg" }])
            : measuredShortageAmount(pieces, "3");
          await inventory.stock.receive({
            operationId: "receive-held", occurredAtEpochMs, to: { itemId, placementNodeId: "held", ...identity }, amount,
          });
          const [position] = await inventory.read.positions(selector);
          if (position === undefined) throw new Error("Expected a measured stock row to allocate.");
          const allocations = [{ position: position.key, quantity }];
          await inventory.reservations.reserve({
            operationId: "reserve-held", reservationId: "held", itemRevisionId, selector, requested: quantity,
            createdAtEpochMs: occurredAtEpochMs + 1,
          });
          await inventory.reservations.allocate({
            operationId: "allocate-held", reservationId: "held", allocations, occurredAtEpochMs: occurredAtEpochMs + 1,
          });
          if (broad) {
            await inventory.stock.receive({
              operationId: "receive-spare", occurredAtEpochMs, to: { itemId, placementNodeId: "spare" },
              amount: measuredShortageAmount("1", "2"),
            });
            await inventory.reservations.reserve({
              operationId: "reserve-spare", reservationId: "spare", itemRevisionId, requested: parseQuantity("2", "kg"),
              selector: { itemId, placementNodeIds: ["spare"] }, createdAtEpochMs: occurredAtEpochMs + 1,
            });
          }
          const claim = await inventory.read.reservation("held");
          expect(claim?.allocations).toEqual(allocations);
          await inventory.counts.replaceAbsolute({
            countId: "reweigh", operationId: "reweigh", itemRevisionId, selector,
            observedMeasurements: measuredVector(pieces, weight), occurredAtEpochMs: occurredAtEpochMs + 2,
          });
          const [reweighed] = await inventory.read.positions(selector);
          expect(reweighed?.measurements).toEqual(measuredVector(pieces, weight));
          expect(await inventory.read.reservation("held")).toEqual(claim);
          const report = await inventory.read.reservationFeasibility();
          const [group] = report.groups;
          if (group === undefined) throw new Error("Expected the measured claim group.");
          expect(report.groups).toHaveLength(1);
          expect(compareQuantity(group.requested, parseQuantity(broad ? "5" : "3", "kg"))).toBe(0);
          expect(compareQuantity(group.fulfillable, parseQuantity(String(heldFulfillable + (broad ? 2 : 0)), "kg"))).toBe(0);
          expect(compareQuantity(group.shortage, parseQuantity(String(3 - heldFulfillable), "kg"))).toBe(0);
          if (!broad && heldFulfillable === 0) {
            await expect(inventory.reservations.consume({
              operationId: "consume-held", reservationId: "held", occurredAtEpochMs: occurredAtEpochMs + 3,
              fulfillment: [{ from: position.key, amount }],
            })).rejects.toThrow("cannot retain axis 'weight' when primary is zero");
          }
        }
      }
    }
  });

  it("adjusts measured weight while primary piece stock is unchanged", async () => {
    const inventory = inventoryFor();
    await inventory.stock.receive({
      operationId: "measured-loose-receive",
      occurredAtEpochMs,
      to: { itemId, placementNodeId: "loose" },
      amount: measuredStockAmount("2", "piece", [
        { axisId: "weight", value: "20", unit: "kg" },
      ]),
    });

    const adjusted = await inventory.counts.replaceAbsolute({
      countId: "measured-loose-count",
      operationId: "measured-loose-count",
      itemRevisionId,
      selector: { itemId, placementNodeIds: ["loose"] },
      observedMeasurements: measuredVector("2", "21"),
      occurredAtEpochMs,
      reason: "Reweighed unchanged piece stock.",
    });

    expect(adjusted.event?.kind).toBe(InventoryEventKind.CountAdjustment);
    expect(adjusted.event?.stockEffects[0]?.measurementsDelta.primary.quantity.amountMinor).toBe(0);
    expect(
      inventoryMeasurementAt(
        adjusted.event?.stockEffects[0]?.measurementsDelta ?? measuredVector("0", "0"),
        "weight",
        unitCode("kg"),
      ).amountMinor,
    ).toBe(1);
    const [position] = await inventory.read.positions({ itemId, placementNodeIds: ["loose"] });
    expect(position?.measurements.primary.quantity.amountMinor).toBe(2);
    expect(
      position === undefined
        ? undefined
        : inventoryMeasurementAt(position.measurements, "weight", unitCode("kg")).amountMinor,
    ).toBe(21);
  });

  it("allows dynamic package weight adjustment when weight is not fixed package contents", async () => {
    const item = measuredItem();
    const packaging = defineInventoryPackaging({
      revisionId: "dynamic-weight-box-v1",
      itemId,
      itemRevisionId,
      packageUnit: unitCode("box"),
      fixedContents: inventoryMeasurementVector(
        { axisId: "pieces", quantity: parseQuantity("24", "piece") },
        [],
      ),
    }, item);
    const inventory = inventoryFor([packaging]);
    await inventory.stock.receive({
      operationId: "dynamic-package-receive",
      occurredAtEpochMs,
      to: { itemId, placementNodeId: "dynamic-package" },
      amount: packageAmount(1, packaging.revisionId, [
        { axisId: "weight", value: "3", unit: "kg" },
      ]),
    });

    const adjusted = await inventory.counts.replaceAbsolute({
      countId: "dynamic-package-count",
      operationId: "dynamic-package-count",
      itemRevisionId,
      selector: { itemId, placementNodeIds: ["dynamic-package"] },
      observedMeasurements: measuredVector("24", "4"),
      occurredAtEpochMs,
    });

    expect(adjusted.event?.kind).toBe(InventoryEventKind.CountAdjustment);
    expect(
      inventoryMeasurementAt(
        adjusted.event?.stockEffects[0]?.measurementsDelta ?? measuredVector("0", "0"),
        "weight",
        unitCode("kg"),
      ).amountMinor,
    ).toBe(1);
    expect(adjusted.event?.stockEffects[0]?.measurementsDelta.primary.quantity.amountMinor).toBe(0);
  });

  it("rejects changing an independent axis that is part of fixed package contents", async () => {
    const item = measuredItem();
    const packaging = defineInventoryPackaging({
      revisionId: "fixed-weight-box-v1",
      itemId,
      itemRevisionId,
      packageUnit: unitCode("box"),
      fixedContents: measuredVector("24", "3"),
    }, item);
    const inventory = inventoryFor([packaging]);
    await inventory.stock.receive({
      operationId: "fixed-package-receive",
      occurredAtEpochMs,
      to: { itemId, placementNodeId: "fixed-package" },
      amount: packageAmount(1, packaging.revisionId),
    });
    const before = await inventory.read.world();

    await expect(inventory.counts.replaceAbsolute({
      countId: "fixed-package-count",
      operationId: "fixed-package-count",
      itemRevisionId,
      selector: { itemId, placementNodeIds: ["fixed-package"] },
      observedMeasurements: measuredVector("24", "4"),
      occurredAtEpochMs,
    })).rejects.toThrow("does not match the same whole package count");
    expect(await inventory.read.world()).toEqual(before);
  });
});


describe("independent exact-axis assurance", () => {
  it("reconciles both primary and independent axes and rejects omitted or changed weight", async () => {
    const inventory = inventoryFor();
    await inventory.stock.receive({ operationId: "oracle-measured", occurredAtEpochMs, to: { itemId, placementNodeId: "store" }, amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "20.25", unit: "kg" }]) });
    await inventory.counts.replaceAbsolute({ countId: "oracle-reweigh", operationId: "oracle-reweigh", itemRevisionId, selector: { itemId, placementNodeIds: ["store"] }, observedMeasurements: measuredVector("2", "21.125"), occurredAtEpochMs, reason: "Physical reweigh." });
    const world = await inventory.read.world();
    expect(() => assertAbstractInventoryInvariants(world)).not.toThrow();
    const entry = Object.entries(world.projection.positions)[0];
    if (entry === undefined) throw new Error("Expected the independently measured producer position.");
    const [identity, position] = entry;
    for (const independent of [[], [{ axisId: "weight", quantity: parseQuantity("21.126", "kg") }]]) {
      expect(() => assertAbstractInventoryInvariants({ ...world, projection: { ...world.projection, positions: { ...world.projection.positions, [identity]: { ...position, measurements: { ...position.measurements, independent } } } } })).toThrow(/Published stock (?:omitted|quantity differs)/u);
    }
    // Numeric equivalence must not be mistaken for a corrupt representation of the same exact quantity.
    const equivalent = [{ axisId: "weight", quantity: parseQuantity("21.1250", "kg") }];
    expect(() => assertAbstractInventoryInvariants({ ...world, projection: { ...world.projection, positions: { ...world.projection.positions, [identity]: { ...position, measurements: { ...position.measurements, independent: equivalent } } } } })).not.toThrow();
  });
});
