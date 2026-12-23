import { describe, expect, it, vi } from "vitest";
import {
  createInventoryOnce,
  defineInventoryCatalog,
  defineInventoryItem,
  defineInventoryPackaging,
  defineScalarInventoryItem,
  InventoryCountStatus,
  InventoryDeficitPolicy,
  InventoryMeasurementAxisRole,
  InventoryMeasurementRequirement,
  InventoryOptionalIdentityConstraintKind,
  InventoryReservationFeasibilityStatus,
  InventoryReservationStatus,
  InventoryTrackingRequirement,
  inventoryMeasurementVector,
  measuredStockAmount,
  packageAmount,
  parseQuantity,
  stockAmount,
  unitCode,
} from "../src/index.js";
import {
  createInMemoryInventoryDurableStorage,
  InventoryStorageWriteStage,
} from "../src/storage-api.js";
import * as placementDigest from "../src/digest.js";
import { createInMemoryInventorySegmentedPlacementStore } from "../src/segmented-placement.js";
import { inventoryReservationsAt } from "../src/reservations.js";
import { allocateInventoryReservation } from "../src/kernel.js";
import { inventoryStockPositionIdentity } from "../src/model.js";
import { projectInventoryEvents } from "../src/projection.js";
import { replayEffectiveStockAge } from "../src/stock-age.js";
import {
  canonicalForwardingStorage,
  createTabletCatalog,
  createTestInventory,
  loosePosition,
  time0,
  time1,
  time2,
  time3,
} from "./test-fixtures.js";

/** Machine-audited bounded operation-family trace identities. */
export const FORMAL_IMPLEMENTATION_TRACE_IDS = [
  "TRACE-RESERVATION-EXACT-ISSUE-SCRAP",
] as const;

/** Create inventory where four intact boxes can split into two and two, but not one and three. */
function createExactPackageReservationFixture(canonical: boolean) {
  const item = defineInventoryItem({
    ...defineScalarInventoryItem({ itemId: "precision", revisionId: "precision-v1", axisId: "pieces", unit: "piece" }),
    reservationAxisId: "weight",
    independentAxes: [
      {
        axisId: "weight", role: InventoryMeasurementAxisRole.Independent,
        unit: unitCode("kg"), requirement: InventoryMeasurementRequirement.Required,
      },
      {
        axisId: "volume", role: InventoryMeasurementAxisRole.Independent,
        unit: unitCode("L"), requirement: InventoryMeasurementRequirement.Required,
      },
    ],
  });
  const packaging = defineInventoryPackaging({
    itemId: item.itemId, itemRevisionId: item.revisionId, revisionId: "precision-box",
    packageUnit: unitCode("box"),
    fixedContents: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("1", "piece") }, [
      { axisId: "weight", quantity: parseQuantity("3", "kg") },
      { axisId: "volume", quantity: parseQuantity("4.000000000000005", "L") },
    ]),
  }, item);
  const catalog = defineInventoryCatalog({
    itemRevisions: [item],
    activeItemRevisionIds: { [item.itemId]: item.revisionId },
    packagingRevisions: [packaging],
  });
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const inventory = createInventoryOnce({
    catalog, storage, clock: { nowEpochMs: () => time3 }, deficitPolicy: InventoryDeficitPolicy.Record,
  });
  const loosePosition = { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "store" };
  const boxPosition = { ...loosePosition, packagingRevisionId: packaging.revisionId };
  const selector = { itemId: item.itemId, placementNodeIds: ["store"] };
  return { inventory, item, packaging, boxPosition, loosePosition, selector };
}

/** Define a catch-weight box whose package count is fixed and whose weight is measured. */
function createCatchWeightBox() {
  const item = defineInventoryItem({
    ...defineScalarInventoryItem({ itemId: "catch-weight", revisionId: "catch-weight-v1", axisId: "pieces", unit: "piece" }),
    reservationAxisId: "weight",
    independentAxes: [{
      axisId: "weight", role: InventoryMeasurementAxisRole.Independent,
      unit: unitCode("kg"), requirement: InventoryMeasurementRequirement.Required,
    }],
  });
  const box = defineInventoryPackaging({
    itemId: item.itemId, itemRevisionId: item.revisionId, revisionId: "catch-box", packageUnit: unitCode("box"),
    fixedContents: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("1", "piece") }),
  }, item);
  return { item, box };
}

describe("broad reservations and physical truth", () => {
  it.each([false, true])("keeps lot ownership out of topology-only count replay (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    const lot = { expiresAtEpochMs: time3 + 1 };
    const placementNode = { category: "shelf", acceptsPlacement: true };
    const to = loosePosition("R", { lotId: "L" });
    const amount = stockAmount("1", "piece");
    await inventory.lots.define({ operationId: "lot-owner", occurredAtEpochMs: time0, itemId: "item-a", lotId: "L", lot });
    const receipt = await inventory.stock.receive({ operationId: "receipt", occurredAtEpochMs: time0 + 1, to, amount, lot, placementNode });
    await inventory.stock.correct({ operationId: "correct", occurredAtEpochMs: time0 + 2,
      correctsEventId: receipt.event.eventId, reason: "Remove redundant lot metadata only.",
      replaceWith: (plan) => plan.receive({ occurredAtEpochMs: time0 + 1, to, amount, placementNode }) });
    await inventory.stock.receive({ operationId: "repeat", occurredAtEpochMs: time0 + 3, to, amount, lot, placementNode });
    const selector = { itemId: "item-a", withinPlacementNodeIds: ["R"] };
    const [row] = await inventory.read.positions(selector);
    if (row === undefined) throw new Error("Expected the two receipts at R.");
    expect(row.measurements.primary.quantity).toEqual(parseQuantity("2", "piece"));
    await inventory.counts.start({ operationId: "start", countId: "cut", selector, startedAtEpochMs: time1 });
    await inventory.counts.observe({ operationId: "observe", countId: "cut", observedAtEpochMs: time1,
      observations: [{ position: row.key, measurements: row.measurements }] });
    const result = await inventory.counts.reconcile({ operationId: "reconcile", countId: "cut", completedAtEpochMs: time2 });
    expect(result.event).toBeUndefined();
    expect(result.count.status).toBe(InventoryCountStatus.Completed);
  });

  it.each([false, true])("counts only usable catch-weight claim edges when attributing debt (canonical=%s)", async (canonical) => {
    const { item, box } = createCatchWeightBox();
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId }, packagingRevisions: [box] });
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog, undefined, InventoryDeficitPolicy.Record);
    const position = { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "store", lotId: "a", packagingRevisionId: box.revisionId };
    const three = parseQuantity("3", "kg");
    const amount = packageAmount(1, box.revisionId, [{ axisId: "weight", value: "3", unit: "kg" }]);
    const scope = { itemId: item.itemId, placementNodeIds: ["store"] };
    await inventory.stock.receive({ operationId: "a", occurredAtEpochMs: time0, to: position, amount });
    await inventory.reservations.reserve({ operationId: "hold-a", reservationId: "a", itemRevisionId: item.revisionId,
      createdAtEpochMs: time1, requested: three, selector: { ...scope, lotIds: ["a"] } });
    await inventory.reservations.allocate({ operationId: "bind-a", reservationId: "a", occurredAtEpochMs: time1,
      allocations: [{ position, quantity: three }] });
    await inventory.stock.receive({ operationId: "replenish-a", occurredAtEpochMs: time2, to: position, amount });
    await inventory.stock.receive({ operationId: "b", occurredAtEpochMs: time2,
      to: { itemId: item.itemId, placementNodeId: "store", lotId: "b" },
      amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: "3", unit: "kg" }]) });
    await inventory.reservations.reserve({ operationId: "broad", reservationId: "broad", itemRevisionId: item.revisionId,
      createdAtEpochMs: time2, requested: three, selector: { ...scope, lotIds: ["a", "b"] } });
    await inventory.stock.issue({ operationId: "debt", occurredAtEpochMs: time3,
      from: { itemId: item.itemId, placementNodeId: "store", lotId: "c" },
      amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]) });
    expect((await inventory.read.reservationFeasibility()).groups[0]).toMatchObject({
      requested: parseQuantity("6", "kg"), fulfillable: parseQuantity("6", "kg"), shortage: parseQuantity("0", "kg"),
    });
  });

  it.each([false, true].flatMap((canonical) =>
    (["single", "multiple", "fixed", "serial"] as const).flatMap((shape) =>
      ["3", "6"].map((requested) => ({ canonical, shape, requested }))))) (
    "attributes debt using whole claim increments ($canonical, $shape, $requested kg)", async ({ canonical, shape, requested }) => {
      const { item, box } = createCatchWeightBox();
      const packaging = shape === "fixed" ? defineInventoryPackaging({
        ...box, fixedContents: inventoryMeasurementVector(box.fixedContents.primary, [
          { axisId: "weight", quantity: parseQuantity("6", "kg") },
        ]),
      }, item) : box;
      const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId }, packagingRevisions: [packaging] });
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog, undefined, InventoryDeficitPolicy.Record);
      const common = { itemId: item.itemId, placementNodeId: "store" };
      await inventory.stock.receive({ operationId: "whole", occurredAtEpochMs: time0,
        to: { ...common, lotId: "z", ...(shape === "serial" ? { serialId: "S" } : { packagingRevisionId: packaging.revisionId }) },
        amount: shape === "serial" ? measuredStockAmount("1", "piece", [{ axisId: "weight", value: "6", unit: "kg" }])
          : packageAmount(shape === "multiple" ? 2 : 1, packaging.revisionId,
            shape === "fixed" ? [] : [{ axisId: "weight", value: "6", unit: "kg" }]),
      });
      await inventory.stock.receive({ operationId: "loose", occurredAtEpochMs: time0,
        to: { ...common, lotId: "a" }, amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: "3", unit: "kg" }]) });
      await inventory.reservations.reserve({ operationId: "claim", reservationId: "claim", itemRevisionId: item.revisionId,
        createdAtEpochMs: time1, requested: parseQuantity(requested, "kg"),
        selector: { itemId: item.itemId, placementNodeIds: ["store"], lotIds: ["a", "z"] } });
      await inventory.stock.issue({ operationId: "debt", occurredAtEpochMs: time2,
        from: { ...common, lotId: "debt" }, amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]) });
      expect((await inventory.read.reservationFeasibility()).groups[0]).toMatchObject({
        requested: parseQuantity(requested, "kg"), fulfillable: parseQuantity(requested, "kg"), shortage: parseQuantity("0", "kg"),
      });
    });

  it.each([false, true].flatMap((canonical) => [20, 30].flatMap((cut) =>
    [false, true].map((earlier) => ({ canonical, cut, earlier }))))) (
    "uses a corrected root's occurrence for anchored count assertions (canonical=$canonical, cut=$cut, earlier=$earlier)", async ({ canonical, cut, earlier }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const one = stockAmount("1", "piece");
      const root = await inventory.stock.receive({ operationId: "root", occurredAtEpochMs: time0 + (earlier ? 30 : 10), to: loosePosition("a"), amount: one });
      await inventory.stock.correct({ operationId: "correct", occurredAtEpochMs: time1, correctsEventId: root.event.eventId,
        reason: "Correct the receipt occurrence boundary.",
        replaceWith: (plan) => plan.receive({ occurredAtEpochMs: time0 + (earlier ? 10 : 30), to: loosePosition("a"), amount: one }) });
      const repair = await inventory.stock.recordHistorical({ operationId: "late", occurredAtEpochMs: time2,
        reason: "Other receipt followed the corrected root.", assertions: [{ assertionId: "arrival", afterEventId: root.event.eventId,
          assert: (plan) => plan.receive({ occurredAtEpochMs: time0 + 15, to: loosePosition("b"), amount: one }) }] });
      const selector = { itemId: "item-a", placementNodeIds: ["b"] };
      const [row] = await inventory.read.positions(selector);
      if (row === undefined) throw new Error("Expected the historical receipt at B.");
      const measurements = { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] };
      expect(row.measurements).toEqual(measurements);
      await inventory.counts.start({ operationId: "start", countId: "cut", selector, startedAtEpochMs: time0 + cut });
      await inventory.counts.observe({ operationId: "observe", countId: "cut", observedAtEpochMs: time0 + cut,
        observations: !earlier && cut === 20 ? [] : [{ position: row.key, measurements }] });
      expect((await inventory.counts.reconcile({ operationId: "reconcile", countId: "cut", completedAtEpochMs: time3 })).event).toBeUndefined();
      expect(root.event.occurredAtEpochMs).toBe(time0 + (earlier ? 30 : 10));
      expect(repair.event.historicalRepair?.assertions[0]?.event.occurredAtEpochMs).toBe(time0 + 15);
    });

  it.each([false, true].flatMap((canonical) => [false, true].flatMap((barrier) =>
    [29, 30].map((cut) => ({ canonical, barrier, cut })))))(
    "orders retained funding corrections by an assertion's effective anchor (canonical=$canonical, barrier=$barrier, cut=$cut)", async ({ canonical, barrier, cut }) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    const one = stockAmount("1", "piece");
    const root = await inventory.stock.receive({ operationId: "root", occurredAtEpochMs: time0,
      to: loosePosition("a", { serialId: "S" }), amount: one });
    const anchor = await inventory.stock.receive({ operationId: "anchor", occurredAtEpochMs: time0 + 30,
      to: loosePosition("outside", { serialId: "T" }), amount: one });
    if (barrier) await inventory.stock.receive({ operationId: "barrier", occurredAtEpochMs: time0 + 25,
      to: loosePosition("b", { serialId: "U" }), amount: one });
    await inventory.stock.correct({ operationId: "correct", occurredAtEpochMs: time0 + 20,
      correctsEventId: root.event.eventId, reason: "Receipt belonged to B.",
      replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0, to: loosePosition("b", { serialId: "S" }), amount: one }) });
    const moved = await inventory.stock.recordHistorical({ operationId: "repair", occurredAtEpochMs: time2,
      reason: "Movement is after its retained anchor.", assertions: [{ assertionId: "move", afterEventId: anchor.event.eventId,
        assert: (plans) => plans.transfer({ occurredAtEpochMs: time0 + 10, from: loosePosition("b", { serialId: "S" }),
          toPlacementNodeId: "c", amount: one }) }] });
    const selector = { itemId: "item-a", placementNodeIds: ["c"] };
    /** The corrected serial must reach C with exactly the quantity stated by the fixture. */
    const expectedPosition = { ...loosePosition("c", { serialId: "S" }), itemRevisionId: "item-a-v2" };
    const expectedMeasurements = inventoryMeasurementVector({
      axisId: "pieces", quantity: parseQuantity("1", "piece"),
    });
    const rows = await inventory.read.positions(selector);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key).toEqual(expectedPosition);
    expect(rows[0]?.measurements).toEqual(expectedMeasurements);
    await inventory.counts.start({ operationId: "start", countId: "cut", selector, startedAtEpochMs: time0 + cut });
    await inventory.counts.observe({ operationId: "observe", countId: "cut", observedAtEpochMs: time0 + cut,
      observations: cut < 30 ? [] : [{ position: expectedPosition, measurements: expectedMeasurements }] });
    const result = await inventory.counts.reconcile({ operationId: "reconcile", countId: "cut", completedAtEpochMs: time3 });
    expect(result.event).toBeUndefined();
    expect(moved.event.historicalRepair?.assertions[0]?.event.occurredAtEpochMs).toBe(time0 + 10);
  });

  it.each([
    { canonical: false, scenario: "replenished" }, { canonical: true, scenario: "replenished" },
    { canonical: false, scenario: "heavier-only" }, { canonical: true, scenario: "heavier-only" },
    { canonical: false, scenario: "disjoint-claim" }, { canonical: true, scenario: "disjoint-claim" },
    { canonical: false, scenario: "overlapping-claim" }, { canonical: true, scenario: "overlapping-claim" },
    { canonical: false, scenario: "alternate-lost" }, { canonical: true, scenario: "alternate-lost" },
    { canonical: false, scenario: "whole-row-choice" }, { canonical: true, scenario: "whole-row-choice" },
    { canonical: false, scenario: "whole-row-conflict" }, { canonical: true, scenario: "whole-row-conflict" },
  ])("retains the original catch-weight bound through same-row receipts ($canonical, $scenario)", async ({ canonical, scenario }) => {
    const { item, box } = createCatchWeightBox();
    const other = defineScalarInventoryItem({ itemId: "other", revisionId: "other-v1", axisId: "pieces", unit: "piece" });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item, other], activeItemRevisionIds: { [item.itemId]: item.revisionId, other: other.revisionId },
      packagingRevisions: [box],
    });
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog);
    const to = { itemId: item.itemId, placementNodeId: "store", lotId: "same" };
    const selector = { itemId: item.itemId, placementNodeIds: ["store"] };
    const three = parseQuantity("3", "kg");
    const amount = packageAmount(1, box.revisionId, [{ axisId: "weight", value: "3", unit: "kg" }]);
    await inventory.stock.receive({ operationId: "receive-first", occurredAtEpochMs: time0, to, amount });
    const [row] = await inventory.read.positions(selector);
    if (row === undefined) throw new Error("Expected the first catch-weight box.");
    await inventory.reservations.reserve({
      operationId: "reserve", reservationId: "claim", itemRevisionId: item.revisionId,
      createdAtEpochMs: time1, requested: three, selector,
    });
    await inventory.reservations.allocate({
      operationId: "bind", reservationId: "claim", occurredAtEpochMs: time1, allocations: [{ position: row.key, quantity: three }],
    });
    const wholeRowClaim = scenario === "whole-row-choice" || scenario === "whole-row-conflict";
    const overlappingClaim = scenario === "overlapping-claim" || scenario === "alternate-lost" || wholeRowClaim;
    const secondClaim = scenario === "disjoint-claim" || overlappingClaim;
    const alternateLost = scenario === "alternate-lost" || scenario === "whole-row-conflict";
    const alternateWeight = parseQuantity(wholeRowClaim ? "6" : "3", "kg");
    const alternateAmount = wholeRowClaim
      ? packageAmount(2, box.revisionId, [{ axisId: "weight", value: "6", unit: "kg" }])
      : amount;
    if (secondClaim) {
      const separate = { ...to, placementNodeId: "separate", lotId: "other" };
      await inventory.stock.receive({ operationId: "receive-separate", occurredAtEpochMs: time1, to: separate, amount: alternateAmount });
      const separateSelector = overlappingClaim
        ? { itemId: item.itemId, placementNodeIds: ["store", "separate"], lotIds: ["same", "other"] }
        : { itemId: item.itemId, placementNodeIds: ["separate"], lotIds: ["other"] };
      await inventory.reservations.reserve({
        operationId: "reserve-separate", reservationId: "separate", itemRevisionId: item.revisionId,
        createdAtEpochMs: time1, requested: alternateWeight, selector: separateSelector,
      });
      if (alternateLost) {
        await inventory.stock.issue({
          operationId: "issue-alternate", occurredAtEpochMs: time2,
          from: { ...separate, packagingRevisionId: box.revisionId }, amount: alternateAmount,
        });
      }
    }
    const heavierOnly = scenario === "heavier-only";
    await inventory.stock.receive({
      operationId: "receive-second", occurredAtEpochMs: time2, to,
      amount: heavierOnly ? packageAmount(1, box.revisionId, [{ axisId: "weight", value: "4", unit: "kg" }]) : amount,
    });
    if (heavierOnly) {
      await inventory.stock.issue({ operationId: "issue-first", occurredAtEpochMs: time2, from: row.key, amount });
    }
    const fulfilledWeight = heavierOnly ? "0" : wholeRowClaim ? (alternateLost ? "6" : "9")
      : secondClaim && !alternateLost ? "6" : "3";
    expect((await inventory.read.reservationFeasibility()).groups[0]).toMatchObject({
      fulfillable: parseQuantity(fulfilledWeight, "kg"),
      shortage: parseQuantity(heavierOnly || alternateLost ? "3" : "0", "kg"),
    });
    const consumption = {
      operationId: "consume", reservationId: "claim", occurredAtEpochMs: time3, fulfillment: [{ from: row.key, amount }],
    };
    if (heavierOnly) {
      const { revision } = await backing.readWorld();
      await expect(inventory.reservations.consume(consumption)).rejects.toThrow();
      expect(await backing.readOperation("consume")).toBeUndefined();
      expect((await backing.readWorld()).revision).toBe(revision);
      const [remaining] = await inventory.read.positions(selector);
      expect(remaining?.measurements.independent[0]?.quantity).toEqual(parseQuantity("4", "kg"));
      return;
    }
    if (!alternateLost) {
      const otherSelector = { itemId: other.itemId, placementNodeIds: ["other-store"] };
      await inventory.stock.receive({
        operationId: "receive-other", occurredAtEpochMs: time2, to: { itemId: other.itemId, placementNodeId: "other-store" },
        amount: stockAmount("1", "piece"),
      });
      await inventory.reservations.reserve({
        operationId: "reserve-other", reservationId: "other-claim", itemRevisionId: other.revisionId,
        createdAtEpochMs: time2, requested: parseQuantity("1", "piece"), selector: otherSelector,
      });
    }
    const consumed = await inventory.reservations.consume(consumption);
    expect(consumed.reservation.status).toBe(InventoryReservationStatus.Consumed);
    const [remaining] = await inventory.read.positions(selector);
    expect(remaining?.measurements).toEqual(row.measurements);
    if (overlappingClaim && !alternateLost) {
      const [alternate] = await inventory.read.positions({ itemId: item.itemId, placementNodeIds: ["separate"] });
      if (alternate === undefined) throw new Error("Expected the separately stocked catch-weight box.");
      await inventory.reservations.allocate({
        operationId: "bind-alternate", reservationId: "separate", occurredAtEpochMs: time3,
        allocations: [{ position: alternate.key, quantity: alternateWeight }],
      });
      const broad = await inventory.reservations.consume({
        operationId: "consume-alternate", reservationId: "separate", occurredAtEpochMs: time3,
        fulfillment: [{ from: alternate.key, amount: alternateAmount }],
      });
      expect(broad.reservation.status).toBe(InventoryReservationStatus.Consumed);
    }
  });

  it.each([
    { canonical: false, loose: false, mixed: false, demand: "59", requested: "119", fulfillable: "87", shortage: "32" },
    { canonical: true, loose: false, mixed: false, demand: "59", requested: "119", fulfillable: "87", shortage: "32" },
    { canonical: false, loose: false, mixed: false, demand: "60", requested: "120", fulfillable: "90", shortage: "30" },
    { canonical: true, loose: false, mixed: false, demand: "60", requested: "120", fulfillable: "90", shortage: "30" },
    { canonical: false, loose: true, mixed: false, demand: "59", requested: "119", fulfillable: "88", shortage: "31" },
    { canonical: true, loose: true, mixed: false, demand: "59", requested: "119", fulfillable: "88", shortage: "31" },
    { canonical: false, loose: true, mixed: false, demand: "60", requested: "120", fulfillable: "90", shortage: "30" },
    { canonical: true, loose: true, mixed: false, demand: "60", requested: "120", fulfillable: "90", shortage: "30" },
    { canonical: false, loose: false, mixed: true, demand: "59", requested: "119", fulfillable: "88", shortage: "31" },
    { canonical: true, loose: false, mixed: true, demand: "59", requested: "119", fulfillable: "88", shortage: "31" },
  ])("bounds overlapping catch-weight draws after an alternate lot is issued ($canonical, $demand kg, loose=$loose, mixed=$mixed)", async ({ canonical, loose, mixed, demand, requested, fulfillable, shortage }) => {
    const { item, box } = createCatchWeightBox();
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId }, packagingRevisions: [box],
    });
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog);
    const scope = { itemId: item.itemId, placementNodeIds: ["store"] };
    const storedBox = { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "store", packagingRevisionId: box.revisionId };
    const measured = packageAmount(1, box.revisionId, [{ axisId: "weight", value: "3", unit: "kg" }]);
    const firstWeight = parseQuantity("3", "kg");
    const lots = Array.from({ length: 20 }, (_, index) => `lot-${index}`);
    for (const lotId of lots) {
      const position = { ...storedBox, lotId };
      await inventory.stock.receive({ operationId: `receive-${lotId}`, occurredAtEpochMs: time0, to: position, amount: measured });
      await inventory.reservations.reserve({
        operationId: `reserve-${lotId}`, reservationId: lotId, itemRevisionId: item.revisionId,
        createdAtEpochMs: time1, requested: firstWeight, selector: { ...scope, lotIds: [lotId] },
      });
      await inventory.reservations.allocate({
        operationId: `bind-${lotId}`, reservationId: lotId, occurredAtEpochMs: time1,
        allocations: [{ position, quantity: firstWeight }],
      });
    }
    const alternate = { ...storedBox, lotId: "alternate" };
    const alternateAmount = packageAmount(1, box.revisionId, [{ axisId: "weight", value: demand, unit: "kg" }]);
    await inventory.stock.receive({ operationId: "receive-alternate", occurredAtEpochMs: time1, to: alternate, amount: alternateAmount });
    await inventory.reservations.reserve({
      operationId: "reserve-broad", reservationId: "broad", itemRevisionId: item.revisionId,
      createdAtEpochMs: time1, requested: parseQuantity(demand, "kg"), selector: scope,
    });
    for (const lotId of lots) {
      await inventory.stock.receive({
        operationId: `replenish-${lotId}`, occurredAtEpochMs: time2, to: { ...storedBox, lotId },
        amount: mixed && lotId === lots[0] ? packageAmount(1, box.revisionId, [{ axisId: "weight", value: "4", unit: "kg" }]) : measured,
      });
    }
    if (loose) {
      await inventory.stock.receive({
        operationId: "receive-loose", occurredAtEpochMs: time2,
        to: { itemId: item.itemId, placementNodeId: "store", lotId: "loose" },
        amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]),
      });
    }
    expect((await inventory.read.reservationFeasibility()).status).toBe(InventoryReservationFeasibilityStatus.Feasible);
    await inventory.stock.issue({ operationId: "issue-alternate", occurredAtEpochMs: time3, from: alternate, amount: alternateAmount });
    // Whole draws replace frozen 3 kg claims; loose capacity and the one heavier row have authored exact expectations.
    expect((await inventory.read.reservationFeasibility()).groups[0]).toMatchObject({
      requested: parseQuantity(requested, "kg"), fulfillable: parseQuantity(fulfillable, "kg"), shortage: parseQuantity(shortage, "kg"),
    });
  });

  it.each([
    [false, "frozen"], [true, "frozen"],
    [false, "whole-conflict"], [true, "whole-conflict"],
    [false, "separate-whole"], [true, "separate-whole"],
    [false, "full-deficit"], [true, "full-deficit"],
  ] as const)("charges catch-weight debt before selecting whole or measured draws (%s, %s)", async (canonical, scenario) => {
    const { item, box } = createCatchWeightBox();
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId }, packagingRevisions: [box],
    });
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(
      canonical ? canonicalForwardingStorage(backing) : backing, catalog, undefined, InventoryDeficitPolicy.Record
    );
    const position = {
      itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "store", lotId: "held", packagingRevisionId: box.revisionId,
    };
    const boundWeight = parseQuantity("3", "kg");
    const heldBox = packageAmount(1, box.revisionId, [{ axisId: "weight", value: "3", unit: "kg" }]);
    await inventory.stock.receive({ operationId: "receive", occurredAtEpochMs: time0, to: position, amount: heldBox });
    await inventory.reservations.reserve({
      operationId: "reserve-held", reservationId: "held", itemRevisionId: item.revisionId,
      createdAtEpochMs: time1, requested: boundWeight, selector: { itemId: item.itemId, lotIds: ["held"] },
    });
    await inventory.reservations.allocate({
      operationId: "bind", reservationId: "held", occurredAtEpochMs: time1, allocations: [{ position, quantity: boundWeight }],
    });

    const hasBroad = scenario === "whole-conflict" || scenario === "separate-whole";
    if (hasBroad) {
      const separate = { ...position, placementNodeId: "separate", lotId: "alternate" };
      const wholeBox = packageAmount(1, box.revisionId, [{ axisId: "weight", value: "7", unit: "kg" }]);
      await inventory.stock.receive({ operationId: "receive-alternate", occurredAtEpochMs: time1, to: separate, amount: wholeBox });
      await inventory.reservations.reserve({
        operationId: "reserve-broad", reservationId: "broad", itemRevisionId: item.revisionId,
        createdAtEpochMs: time1, requested: parseQuantity("7", "kg"),
        selector: { itemId: item.itemId, placementNodeIds: ["store", "separate"] },
      });
      if (scenario === "whole-conflict") {
        await inventory.stock.issue({ operationId: "issue-alternate", occurredAtEpochMs: time2, from: separate, amount: wholeBox });
      }
    }
    await inventory.stock.receive({
      operationId: "replenish", occurredAtEpochMs: time2, to: position,
      amount: packageAmount(1, box.revisionId, [{ axisId: "weight", value: "4", unit: "kg" }]),
    });
    const fullDeficit = scenario === "full-deficit";
    await inventory.stock.issue({
      operationId: "record-debt", occurredAtEpochMs: time3,
      from: { itemId: item.itemId, placementNodeId: "store", lotId: "missing" },
      amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: fullDeficit ? "7" : "1", unit: "kg" }]),
    });
    expect((await inventory.read.reservationFeasibility()).groups[0]).toMatchObject({
      fulfillable: parseQuantity(fullDeficit ? "0" : scenario === "separate-whole" ? "10" : "3", "kg"),
      shortage: parseQuantity(fullDeficit ? "3" : scenario === "whole-conflict" ? "7" : "0", "kg"),
    });
    const consumed = await inventory.reservations.consume({
      operationId: "consume", reservationId: "held", occurredAtEpochMs: time3, fulfillment: [{ from: position, amount: heldBox }],
    });
    expect(consumed.reservation.status).toBe(InventoryReservationStatus.Consumed);
    const [remaining] = await inventory.read.positions({ itemId: item.itemId, lotIds: ["held"] });
    expect(remaining?.measurements.independent[0]?.quantity).toEqual(parseQuantity("4", "kg"));
  });

  it.each([false, true])("admits separately storable claims with a wider feasibility total (canonical: %s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    for (const [bin, value] of [["large", "9007199254740991"], ["fraction", "0.1"]] as const) {
      await inventory.stock.receive({
        operationId: `supply-${bin}`, occurredAtEpochMs: time0, to: loosePosition(bin), amount: stockAmount(value, "piece"),
      });
    }
    /** Reserve only one bin so each exact quantity has independent backing. */
    function reserve(id: string, bin: string, value: string) {
      return inventory.reservations.reserve({
        operationId: `reserve-${id}`, reservationId: id, itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a", placementNodeIds: [bin] }, requested: parseQuantity(value, "piece"), createdAtEpochMs: time1,
      });
    }
    await reserve("large", "large", "9007199254740991");
    const small = await reserve("fraction", "fraction", "0.1");
    expect(small.reservation.status).toBe(InventoryReservationStatus.Active);
    const allocations = [{ position: { ...loosePosition("fraction"), itemRevisionId: "item-a-v2" }, quantity: parseQuantity("0.1", "piece") }];
    const allocated = await inventory.reservations.allocate({
      operationId: "bind-fraction", reservationId: "fraction", occurredAtEpochMs: time1, allocations,
    });
    expect(allocated.reservation.allocations).toEqual(allocations);
    await expect(reserve("overbooked", "fraction", "0.1")).rejects.toThrow("cannot all be fulfilled simultaneously");
    await expect(inventory.read.reservationFeasibility()).rejects.toThrow("requested quantity exceeds the safe integer storage range");
  });

  it.each([
    { canonical: false, splitPosition: false }, { canonical: true, splitPosition: false },
    { canonical: false, splitPosition: true }, { canonical: true, splitPosition: true },
  ])("binds an exact final total with a wider intermediate sum ($canonical, $splitPosition)", async ({ canonical, splitPosition }) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    const firstPosition = { ...loosePosition("A"), itemRevisionId: "item-a-v2" };
    const rows = [
      { position: firstPosition, quantity: "9007199254740990" },
      { position: { ...loosePosition("B"), itemRevisionId: "item-a-v2" }, quantity: "0.1" },
      { position: { ...loosePosition("C"), itemRevisionId: "item-a-v2" }, quantity: "0.9" },
    ];
    if (splitPosition) {
      await inventory.stock.receive({
        operationId: "stock", occurredAtEpochMs: time0,
        to: firstPosition, amount: stockAmount("9007199254740991", "piece"),
      });
    } else {
      for (const [index, { position, quantity }] of rows.entries()) {
        await inventory.stock.receive({
          operationId: `stock-${index}`, occurredAtEpochMs: time0,
          to: position, amount: stockAmount(quantity, "piece"),
        });
      }
    }
    await inventory.reservations.reserve({
      operationId: "reserve-sum", reservationId: "sum", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" }, requested: parseQuantity("9007199254740991", "piece"), createdAtEpochMs: time1,
    });
    const allocations = rows.map(
      /** Bind every row completely without narrowing their temporary sum. */
      ({ position, quantity }) => ({ position: splitPosition ? firstPosition : position, quantity: parseQuantity(quantity, "piece") })
    );
    const bound = await inventory.reservations.allocate({
      operationId: "allocate-sum", reservationId: "sum", occurredAtEpochMs: time1, allocations,
    });
    expect(bound.reservation.allocations).toEqual(splitPosition
      ? [{ position: firstPosition, quantity: parseQuantity("9007199254740991", "piece") }]
      : allocations);
    expect((await inventory.read.reservationFeasibility()).status).toBe(InventoryReservationFeasibilityStatus.Feasible);
  });

  it("replays a kernel allocation after a later receipt changes its exact remainder", async () => {
    const backing = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(backing, catalog);
    const position = { ...loosePosition("store"), itemRevisionId: "item-a-v2" };
    await inventory.stock.receive({ operationId: "supply", occurredAtEpochMs: time0, to: position, amount: stockAmount("1", "piece") });
    await inventory.reservations.reserve({
      operationId: "reserve-fraction", reservationId: "fraction", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" }, requested: parseQuantity("0.1", "piece"), createdAtEpochMs: time1,
    });
    const command = {
      operationId: "allocate-fraction", reservationId: "fraction", occurredAtEpochMs: time1,
      allocations: [{ position, quantity: parseQuantity("0.1", "piece") }],
    };
    const first = await inventory.reservations.allocate(command);
    await inventory.stock.receive({
      operationId: "top-up", occurredAtEpochMs: time2, to: position,
      amount: stockAmount("9007199254740989", "piece"),
    });
    const { projection, reservations: book } = await backing.readWorld();
    expect(allocateInventoryReservation({ ...command, catalog, projection, book })).toEqual({
      book, reservation: first.reservation, replayed: true,
    });
    expect(() => allocateInventoryReservation({ ...command, catalog, projection, book, occurredAtEpochMs: time2 }))
      .toThrow("changed intent");
    expect(() => allocateInventoryReservation({ ...command, catalog, projection, book, operationId: "new-bind" }))
      .toThrow("exact remaining balance");
  });

  it.each([false, true])("consumes an exact claim with an unchanged wide group shortage (canonical: %s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    const large = loosePosition("base");
    const fraction = loosePosition("fraction");
    const source = { ...loosePosition("consume"), itemRevisionId: "item-a-v2" };
    const one = stockAmount("1", "piece");
    await inventory.stock.receive({
      operationId: "large-supply", occurredAtEpochMs: time0, to: large, amount: stockAmount("900719925474100", "piece"),
    });
    await inventory.stock.receive({ operationId: "fraction-supply", occurredAtEpochMs: time0, to: fraction, amount: one });
    await inventory.stock.receive({ operationId: "consume-supply", occurredAtEpochMs: time0, to: source, amount: one });
    await inventory.reservations.reserve({
      operationId: "reserve-survivor", reservationId: "survivor", itemRevisionId: "item-a-v2", createdAtEpochMs: time1,
      selector: { itemId: "item-a", placementNodeIds: ["base", "fraction"] }, requested: parseQuantity("900719925474101", "piece"),
    });
    await inventory.reservations.reserve({
      operationId: "reserve-consume", reservationId: "consume", itemRevisionId: "item-a-v2", createdAtEpochMs: time1,
      selector: { itemId: "item-a", placementNodeIds: ["consume"] }, requested: parseQuantity("1", "piece"),
    });
    await inventory.reservations.allocate({
      operationId: "bind-consume", reservationId: "consume", occurredAtEpochMs: time1,
      allocations: [{ position: source, quantity: parseQuantity("1", "piece") }],
    });
    await inventory.stock.issue({
      operationId: "physical-loss", occurredAtEpochMs: time2, from: fraction, amount: stockAmount("0.9", "piece"),
    });
    const consume = {
      operationId: "consume-now", reservationId: "consume", occurredAtEpochMs: time2,
      fulfillment: [{ from: source, amount: one }],
    };
    const result = await inventory.reservations.consume(consume);
    expect(result.reservation.status).toBe(InventoryReservationStatus.Consumed);
    expect(await inventory.reservations.consume(consume)).toEqual({ ...result, replayed: true });
    expect(await inventory.read.reservation("survivor")).toMatchObject({ status: InventoryReservationStatus.Active });
    expect(await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["fraction"] })).toMatchObject([
      { measurements: { primary: { quantity: parseQuantity("0.1", "piece") } } },
    ]);
  });

  it.each([
    { canonical: false, primaryClaim: false },
    { canonical: false, primaryClaim: true },
    { canonical: true, primaryClaim: false },
    { canonical: true, primaryClaim: true },
  ])("checks the exact claim axis on loose measured stock ($canonical, $primaryClaim)", async ({
    canonical, primaryClaim,
  }) => {
    const item = defineInventoryItem({
      ...defineScalarInventoryItem({
        itemId: "measured", revisionId: "measured-v1",
        axisId: primaryClaim ? "volume" : "pieces", unit: primaryClaim ? "L" : "piece",
      }),
      reservationAxisId: "volume",
      independentAxes: [{
        axisId: primaryClaim ? "pieces" : "volume", role: InventoryMeasurementAxisRole.Independent,
        requirement: InventoryMeasurementRequirement.Required, unit: unitCode(primaryClaim ? "piece" : "L"),
      }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { measured: item.revisionId },
    });
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => time3 } });
    const source = { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "store", lotId: "source" };
    const alternate = { ...source, lotId: "alternate" };
    const selector = { itemId: item.itemId, placementNodeIds: ["store"] };
    /** Build the actual issue with the same claimed volume on either axis. */
    const amount = (pieces: string, volume: string) => primaryClaim
      ? measuredStockAmount(volume, "L", [{ axisId: "pieces", unit: "piece", value: pieces }])
      : measuredStockAmount(pieces, "piece", [{ axisId: "volume", unit: "L", value: volume }]);
    const requested = parseQuantity("1.500000000000005", "L");
    await inventory.stock.receive({
      operationId: "receive", occurredAtEpochMs: time0, to: source, amount: amount("2", "15.00000000000005"),
    });
    const reserve = {
      operationId: "reserve", reservationId: "claim", createdAtEpochMs: time1,
      itemRevisionId: item.revisionId, selector, requested,
    };
    await expect(inventory.reservations.reserve(reserve)).rejects.toThrow("cannot all be fulfilled simultaneously");
    expect(await backing.readOperation(reserve.operationId)).toBeUndefined();
    await inventory.stock.receive({
      operationId: "receive-alternate", occurredAtEpochMs: time1, to: alternate, amount: amount("1", "1.500000000000005"),
    });
    await inventory.reservations.reserve(reserve);
    const allocate = {
      operationId: "allocate", reservationId: "claim", occurredAtEpochMs: time2,
      allocations: [{ position: source, quantity: requested }],
    };
    await expect(inventory.reservations.allocate(allocate)).rejects.toThrow("exact remaining balance");
    expect(await backing.readOperation(allocate.operationId)).toBeUndefined();
    await inventory.reservations.allocate({ ...allocate, allocations: [{ position: alternate, quantity: requested }] });
    const consume = { operationId: "consume", reservationId: "claim", occurredAtEpochMs: time2,
      fulfillment: [{ from: alternate, amount: amount("1", "1.500000000000005") }] };
    const consumed = await inventory.reservations.consume(consume);
    expect(consumed.reservation.status).toBe(InventoryReservationStatus.Consumed);
    expect(await inventory.reservations.consume(consume)).toEqual({ ...consumed, replayed: true });

    const legal = parseQuantity("3.00000000000001", "L");
    await inventory.reservations.reserve({
      ...reserve, operationId: "reserve-legal", reservationId: "legal", createdAtEpochMs: time2, requested: legal,
    });
    await inventory.reservations.allocate({
      ...allocate, operationId: "allocate-legal", reservationId: "legal",
      allocations: [{ position: source, quantity: legal }],
    });
    expect((await inventory.reservations.consume({
      ...consume, operationId: "consume-legal", reservationId: "legal",
      fulfillment: [{ from: source, amount: amount("1", "3.00000000000001") }],
    })).reservation.status).toBe(InventoryReservationStatus.Consumed);
  });

  it.each([false, true])("checks exact scalar remainder before admitting and binding a claim (canonical: %s)", async (canonical) => {
    const item = defineScalarInventoryItem({ itemId: "liquid", revisionId: "liquid-v1", axisId: "volume", unit: "L" });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { liquid: item.revisionId } });
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const inventory = createInventoryOnce({ catalog, storage, clock: { nowEpochMs: () => time3 } });
    const source = { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "store", lotId: "source" };
    const extra = { ...source, lotId: "extra" };
    const requested = parseQuantity("1.500000000000005", "L");
    const selector = { itemId: item.itemId, placementNodeIds: ["store"] };
    const reserve = {
      operationId: "reserve", reservationId: "claim", createdAtEpochMs: time1,
      itemRevisionId: item.revisionId, selector, requested,
    };
    const allocate = { operationId: "allocate", reservationId: "claim", occurredAtEpochMs: time2,
      allocations: [{ position: source, quantity: requested }] };
    await inventory.stock.receive({
      operationId: "receipt", occurredAtEpochMs: time0, to: source, amount: stockAmount("15.00000000000005", "L"),
    });
    const beforeReserve = (await inventory.read.world()).revision;
    await expect(inventory.reservations.reserve(reserve)).rejects.toThrow("cannot all be fulfilled simultaneously");
    expect((await inventory.read.world()).revision).toBe(beforeReserve);
    await inventory.stock.receive({
      operationId: "extra", occurredAtEpochMs: time1, to: extra, amount: stockAmount("0.000000000000005", "L"),
    });
    await inventory.reservations.reserve(reserve);
    const beforeBind = (await inventory.read.world()).revision;
    await expect(inventory.reservations.allocate(allocate)).rejects.toThrow("exact remaining balance");
    expect((await inventory.read.world()).revision).toBe(beforeBind);
    await inventory.reservations.allocate({
      ...allocate, allocations: [
        { position: source, quantity: parseQuantity("1.5", "L") },
        { position: extra, quantity: parseQuantity("0.000000000000005", "L") },
      ],
    });
    const consume = { operationId: "consume", reservationId: "claim", occurredAtEpochMs: time2,
      fulfillment: [
        { from: source, amount: stockAmount("1.5", "L") },
        { from: extra, amount: stockAmount("0.000000000000005", "L") },
      ] };
    const result = await inventory.reservations.consume(consume);
    expect(result.reservation.status).toBe(InventoryReservationStatus.Consumed);
    expect(await inventory.reservations.consume(consume)).toEqual({ ...result, replayed: true });

    // A hold made against a smaller balance can become short after a truthful receipt.
    const other = { ...source, placementNodeId: "other-store" };
    await inventory.stock.receive({
      operationId: "smaller", occurredAtEpochMs: time2, to: other, amount: stockAmount("3.00000000000001", "L"),
    });
    await inventory.reservations.reserve({
      ...reserve, operationId: "reserve-other", reservationId: "other", createdAtEpochMs: time2,
      selector: { itemId: item.itemId, placementNodeIds: ["other-store"] },
    });
    await inventory.reservations.allocate({
      ...allocate, operationId: "allocate-other", reservationId: "other",
      allocations: [{ position: other, quantity: requested }],
    });
    await inventory.stock.receive({
      operationId: "more", occurredAtEpochMs: time2 + 1, to: other, amount: stockAmount("12.00000000000004", "L"),
    });
    expect((await inventory.read.reservationFeasibility()).groups[0]).toMatchObject({
      fulfillable: parseQuantity("1.500000000000000", "L"),
      shortage: parseQuantity("0.000000000000005", "L"),
    });
    await inventory.stock.issue({
      operationId: "remove", occurredAtEpochMs: time2 + 2, from: other, amount: stockAmount("12.00000000000004", "L"),
    });
    expect((await inventory.read.reservationFeasibility()).status).toBe(InventoryReservationFeasibilityStatus.Feasible);
    expect((await inventory.reservations.consume({
      ...consume, operationId: "consume-other", reservationId: "other", occurredAtEpochMs: time3,
      fulfillment: [{ from: other, amount: stockAmount("1.500000000000005", "L") }],
    })).reservation.status).toBe(InventoryReservationStatus.Consumed);
  });

  it.each([false, true])("requires storable package movement and remainder across claim operations (canonical: %s)", async (canonical) => {
    for (const boxes of [1, 2, 3, 4]) {
      const { inventory, item, packaging, boxPosition, loosePosition, selector } =
        createExactPackageReservationFixture(canonical);
      await inventory.stock.receive({
        operationId: "receive-boxes", occurredAtEpochMs: time0, to: boxPosition,
        amount: packageAmount(4, packaging.revisionId),
      });
      const requested = parseQuantity(String(boxes * 3), "kg");
      const reserve = {
        operationId: "reserve", reservationId: "claim", itemRevisionId: item.revisionId,
        selector, requested, createdAtEpochMs: time1,
      };
      const allocate = {
        operationId: "allocate", reservationId: "claim", occurredAtEpochMs: time2,
        allocations: [{ position: boxPosition, quantity: requested }],
      };
      const fulfillment = [{ from: boxPosition, amount: packageAmount(boxes, packaging.revisionId) }];
      if (boxes % 2 !== 0) {
        const before = (await inventory.read.world()).revision;
        await expect(inventory.reservations.reserve(reserve)).rejects.toThrow("cannot all be fulfilled simultaneously");
        expect((await inventory.read.world()).revision).toBe(before);
        // Loose stock admitting the broad claim still cannot make an invalid exact package line legal.
        const loose = measuredStockAmount("1", "piece", [
          { axisId: "weight", unit: "kg", value: "3" },
          { axisId: "volume", unit: "L", value: "1" },
        ]);
        await inventory.stock.receive({
          operationId: "receive-loose", occurredAtEpochMs: time0 + 1, to: loosePosition, amount: loose,
        });
        await inventory.reservations.reserve(reserve);
        const beforeBind = (await inventory.read.world()).revision;
        await expect(inventory.reservations.allocate(allocate)).rejects.toThrow("exact movement and remaining balance");
        expect((await inventory.read.world()).revision).toBe(beforeBind);
        const looseAllocation = { position: loosePosition, quantity: parseQuantity("3", "kg") };
        const looseFulfillment = { from: loosePosition, amount: loose };
        const allocations = [looseAllocation];
        const alternative = [looseFulfillment];
        if (boxes === 3) {
          allocations.push({ position: boxPosition, quantity: parseQuantity("6", "kg") });
        }
        await inventory.reservations.allocate({ ...allocate, allocations });
        const result = await inventory.reservations.consume({
          operationId: "consume", reservationId: "claim", occurredAtEpochMs: time3,
          fulfillment: boxes === 3
            ? [...alternative, { from: boxPosition, amount: packageAmount(2, packaging.revisionId) }]
            : alternative,
        });
        expect(result.reservation.status).toBe(InventoryReservationStatus.Consumed);
        continue;
      }
      await inventory.reservations.reserve(reserve);
      await inventory.reservations.allocate(allocate);
      const consume = { operationId: "consume", reservationId: "claim", occurredAtEpochMs: time3, fulfillment };
      expect((await inventory.reservations.consume(consume)).reservation.status).toBe(InventoryReservationStatus.Consumed);
      expect((await inventory.reservations.consume(consume)).replayed).toBe(true);
    }
  });

  it.each([false, true])("reassesses frozen package claims after a lawful receipt (canonical: %s)", async (canonical) => {
    const { inventory, item, packaging, boxPosition, selector } = createExactPackageReservationFixture(canonical);
    await inventory.stock.receive({
      operationId: "initial-boxes", occurredAtEpochMs: time0, to: boxPosition,
      amount: packageAmount(2, packaging.revisionId),
    });
    const requested = parseQuantity("3", "kg");
    await inventory.reservations.reserve({
      operationId: "reserve", reservationId: "claim", itemRevisionId: item.revisionId,
      selector, requested, createdAtEpochMs: time1,
    });
    await inventory.reservations.allocate({
      operationId: "allocate", reservationId: "claim", occurredAtEpochMs: time1 + 1,
      allocations: [{ position: boxPosition, quantity: requested }],
    });
    await inventory.stock.receive({
      operationId: "more-boxes", occurredAtEpochMs: time2, to: boxPosition,
      amount: packageAmount(2, packaging.revisionId),
    });
    const shortages = await inventory.read.reservationFeasibility();
    expect(shortages.status).toBe(InventoryReservationFeasibilityStatus.Shortage);
    expect(shortages.groups[0]?.shortage).toEqual(requested);
    expect((await inventory.read.reservation("claim"))?.allocations).toHaveLength(1);
    await inventory.stock.issue({
      operationId: "remove-two-boxes", occurredAtEpochMs: time2 + 1, from: boxPosition,
      amount: packageAmount(2, packaging.revisionId),
    });
    expect((await inventory.read.reservationFeasibility()).status).toBe(InventoryReservationFeasibilityStatus.Feasible);
    const consumed = await inventory.reservations.consume({
      operationId: "consume", reservationId: "claim", occurredAtEpochMs: time3,
      fulfillment: [{ from: boxPosition, amount: packageAmount(1, packaging.revisionId) }],
    });
    expect(consumed.reservation.status).toBe(InventoryReservationStatus.Consumed);
  });

  it.each([false, true])("keeps competing storable package claims consumable (canonical: %s)", async (canonical) => {
    const { inventory, item, packaging, boxPosition, loosePosition, selector } = createExactPackageReservationFixture(canonical);
    const amount = packageAmount(2, packaging.revisionId);
    const requested = parseQuantity("6", "kg");
    await inventory.stock.receive({
      operationId: "receive", occurredAtEpochMs: time0, to: boxPosition,
      amount: packageAmount(4, packaging.revisionId),
    });
    for (const id of ["earlier", "later"]) {
      await inventory.reservations.reserve({
        operationId: `reserve-${id}`, reservationId: id, itemRevisionId: item.revisionId,
        selector, requested, createdAtEpochMs: time1,
      });
      await inventory.reservations.allocate({
        operationId: `allocate-${id}`, reservationId: id, occurredAtEpochMs: time2,
        allocations: [{ position: boxPosition, quantity: requested }],
      });
    }
    const deficitPosition = { ...loosePosition, lotId: "MISSING" };
    const deficit = measuredStockAmount("1", "piece", [
      { axisId: "weight", unit: "kg", value: "3" },
      { axisId: "volume", unit: "L", value: "1" },
    ]);
    // Debt reserves one nominal box's capacity, leaving room for only one legal two-box issue.
    await inventory.stock.issue({
      operationId: "record-deficit", occurredAtEpochMs: time2 + 1, from: deficitPosition, amount: deficit,
    });
    expect((await inventory.read.reservationFeasibility()).groups[0]).toMatchObject({
      fulfillable: requested,
      shortage: requested,
    });
    await inventory.stock.receive({
      operationId: "settle-deficit", occurredAtEpochMs: time2 + 2, to: deficitPosition, amount: deficit,
    });
    // Reverse the binding order and check that consuming one claim leaves the other fulfillable.
    for (const id of ["later", "earlier"]) {
      expect((await inventory.read.reservationFeasibility()).status).toBe(InventoryReservationFeasibilityStatus.Feasible);
      expect((await inventory.reservations.consume({
        operationId: `consume-${id}`, reservationId: id, occurredAtEpochMs: time3,
        fulfillment: [{ from: boxPosition, amount }],
      })).reservation.status).toBe(InventoryReservationStatus.Consumed);
    }
  });

  it("uses current claim rows without replaying lifecycle history", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "current-reservation-stock",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "current-reservation",
      operationId: "current-reservation-create",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.release({
      reservationId: "current-reservation",
      operationId: "current-reservation-release",
      occurredAtEpochMs: time2,
    });
    const book = (await inventory.read.world()).reservations;
    const guardedOperations = new Proxy(book.operations, {
      /** Fail if the current-state fast path touches retained lifecycle history. */
      ownKeys(): never {
        throw new Error("Current reservation read replayed operation history.");
      },
    });

    expect(
      inventoryReservationsAt({ ...book, operations: guardedOperations }, time3)
    ).toEqual([
      expect.objectContaining({
        reservationId: "current-reservation",
        status: InventoryReservationStatus.Released,
      }),
    ]);
    expect(inventoryReservationsAt(book, time1)).toEqual([
      expect.objectContaining({
        reservationId: "current-reservation",
        status: InventoryReservationStatus.Active,
      }),
    ]);
  });
  it("keeps a globally feasible broad/exact claim set and blocks the allocated-u2/refine-to-u1 bug", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "receive-u1",
      occurredAtEpochMs: time0,
      to: loosePosition("u1"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.stock.receive({
      operationId: "receive-u2",
      occurredAtEpochMs: time0,
      to: loosePosition("u2"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "claim-broad",
      operationId: "reserve-broad",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.reserve({
      reservationId: "claim-u1",
      operationId: "reserve-u1",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["u1"] },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    const u2 = (
      await inventory.read.positions({
        itemId: "item-a",
        placementNodeIds: ["u2"],
      })
    )[0];
    if (u2 === undefined) throw new Error("Test stock u2 disappeared.");
    await inventory.reservations.allocate({
      operationId: "allocate-broad-u2",
      reservationId: "claim-broad",
      occurredAtEpochMs: time2,
      allocations: [
        { position: u2.key, quantity: parseQuantity("1", "piece") },
      ],
    });

    await expect(
      inventory.reservations.refine({
        operationId: "refine-bound-claim",
        reservationId: "claim-broad",
        selector: { itemId: "item-a", placementNodeIds: ["u1"] },
        occurredAtEpochMs: time3,
      })
    ).rejects.toThrow("outside the declared selector");
    const report = await inventory.read.reservationFeasibility();
    expect(report.status).toBe(InventoryReservationFeasibilityStatus.Feasible);
    expect(report.groups[0]).toMatchObject({
      reservationIds: ["claim-broad", "claim-u1"],
      requested: { amountMinor: 2, unit: "piece" },
      fulfillable: { amountMinor: 2, unit: "piece" },
      shortage: { amountMinor: 0, unit: "piece" },
    });
  });

  it("persists subtree-to-descendant reservation refinement through the durable plan", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "receive-subtree-refine-stock",
      occurredAtEpochMs: time0,
      to: loosePosition("child-node"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.placement.move({
      operationId: "place-child-under-root",
      occurredAtEpochMs: time0,
      nodeId: "child-node",
      into: "root-node",
    });
    await inventory.reservations.reserve({
      reservationId: "subtree-refine-claim",
      operationId: "reserve-subtree-refine",
      itemRevisionId: "item-a-v2",
      selector: {
        itemId: "item-a",
        withinPlacementNodeIds: ["root-node"],
      },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });

    await expect(
      inventory.reservations.refine({
        operationId: "refine-subtree-to-child",
        reservationId: "subtree-refine-claim",
        selector: {
          itemId: "item-a",
          placementNodeIds: ["child-node"],
        },
        occurredAtEpochMs: time2,
      })
    ).resolves.toBeDefined();

    expect(await inventory.read.reservation("subtree-refine-claim")).toMatchObject({
      selector: {
        itemId: "item-a",
        placementNodeIds: ["child-node"],
      },
    });
  });

  it("backs recorded deficit before exact claims without crossing locations", async () => {
    const inventory = createTestInventory(
      undefined,
      undefined,
      undefined,
      InventoryDeficitPolicy.Record
    );
    await inventory.stock.issue({
      operationId: "reservation-record-deficit",
      occurredAtEpochMs: time0,
      from: loosePosition("store", { lotId: "__untracked__" }),
      amount: stockAmount("5", "piece"),
    });
    await inventory.stock.receiveMany({
      operationId: "reservation-receive-after-deficit",
      occurredAtEpochMs: time1,
      lines: [
        {
          to: loosePosition("store", { lotId: "SUPPORT" }),
          amount: stockAmount("3", "piece"),
        },
        {
          to: loosePosition("store", { lotId: "EXACT" }),
          amount: stockAmount("7", "piece"),
        },
        {
          to: loosePosition("room", { lotId: "ROOM" }),
          amount: stockAmount("4", "piece"),
        },
      ],
    });

    await expect(
      inventory.reservations.reserve({
        reservationId: "too-much-exact",
        operationId: "reserve-too-much-exact",
        itemRevisionId: "item-a-v2",
        selector: {
          itemId: "item-a",
          placementNodeIds: ["store"],
          lotIds: ["EXACT"],
        },
        requested: parseQuantity("6", "piece"),
        createdAtEpochMs: time2,
      })
    ).rejects.toThrow("cannot all be fulfilled");

    await inventory.reservations.reserve({
      reservationId: "store-five",
      operationId: "reserve-store-five",
      itemRevisionId: "item-a-v2",
      selector: {
        itemId: "item-a",
        placementNodeIds: ["store"],
        lotIds: ["EXACT"],
      },
      requested: parseQuantity("5", "piece"),
      createdAtEpochMs: time2,
    });
    await inventory.reservations.reserve({
      reservationId: "room-four",
      operationId: "reserve-room-four",
      itemRevisionId: "item-a-v2",
      selector: {
        itemId: "item-a",
        placementNodeIds: ["room"],
        lotIds: ["ROOM"],
      },
      requested: parseQuantity("4", "piece"),
      createdAtEpochMs: time2,
    });

    const report = await inventory.read.reservationFeasibility();
    expect(report.status).toBe(InventoryReservationFeasibilityStatus.Feasible);
    expect(report.groups[0]).toMatchObject({
      requested: { amountMinor: 9 },
      fulfillable: { amountMinor: 9 },
      shortage: { amountMinor: 0 },
    });
  });

  it("records ordinary issue and unrelated receipt while retaining a short claim", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "receive-three",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("3", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "claim-two",
      operationId: "reserve-two",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      requested: parseQuantity("2", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.stock.issue({
      operationId: "ordinary-issue-two",
      occurredAtEpochMs: time2,
      from: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    await inventory.stock.receive({
      operationId: "unrelated-receipt-during-shortage",
      occurredAtEpochMs: time3,
      to: loosePosition("other-store"),
      amount: stockAmount("2", "piece"),
    });

    const report = await inventory.read.reservationFeasibility();
    expect(report.status).toBe(InventoryReservationFeasibilityStatus.Shortage);
    expect(report.groups[0]).toMatchObject({
      reservationIds: ["claim-two"],
      requested: { amountMinor: 2 },
      fulfillable: { amountMinor: 1 },
      shortage: { amountMinor: 1 },
    });
  });

  it("recovers a staged issue with a short claim as one exact physical fact", async () => {
    /** Trigger one interruption after the issue receipt was staged and before publication. */
    let interrupted = false;
    const storage = createInMemoryInventoryDurableStorage({
      failpoint: ({ stage, timing, operationId }) => {
        if (operationId === "record-held-issue" &&
            stage === InventoryStorageWriteStage.Receipt &&
            timing === "after" && !interrupted) {
          interrupted = true;
          throw new Error("issue publication interrupted");
        }
      },
    });
    const inventory = createTestInventory(storage);
    const position = loosePosition("store");
    await inventory.stock.receive({
      operationId: "receive-before-interrupted-issue", occurredAtEpochMs: time0,
      to: position, amount: stockAmount("2", "piece"),
    });
    await inventory.reservations.reserve({
      operationId: "reserve-before-interrupted-issue", reservationId: "held",
      itemRevisionId: "item-a-v2", selector: { itemId: "item-a" },
      requested: parseQuantity("2", "piece"), createdAtEpochMs: time1,
    });
    const before = await inventory.read.world();
    /** Retry this exact physical issue through a new facade over the retained staged adapter. */
    const issue = {
      operationId: "record-held-issue", occurredAtEpochMs: time2,
      from: position, amount: stockAmount("1", "piece"),
    };
    await expect(inventory.stock.issue(issue)).rejects.toThrow("issue publication interrupted");
    expect(await inventory.read.world()).toEqual(before);

    const restarted = createTestInventory(storage);
    const recovered = await restarted.stock.issue(issue);
    expect(recovered.replayed).toBe(true);
    expect(await restarted.stock.issue(issue)).toEqual(recovered);
    expect(recovered.receipt.worldRevision).toBe(before.revision + 1);
    expect((await restarted.read.world()).reservations).toEqual(before.reservations);
    expect((await restarted.read.reservationFeasibility(time2)).groups[0]?.shortage)
      .toEqual(parseQuantity("1", "piece"));
    await expect(restarted.stock.issue({ ...issue, amount: stockAmount("2", "piece") }))
      .rejects.toThrow("changed intent");
    expect((await restarted.read.world()).revision).toBe(before.revision + 1);
  });

  it("keeps count lifecycle usable through an existing shortage and records further physical loss", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "count-shortage-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "count-shortage-claim",
      operationId: "count-shortage-reserve",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      requested: parseQuantity("2", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.stock.scrap({
      operationId: "count-shortage-scrap",
      occurredAtEpochMs: time2,
      from: loosePosition("store"),
      amount: stockAmount("1", "piece"),
      reason: "Observed physical loss creates an existing shortage.",
    });
    expect((await inventory.read.reservationFeasibility()).status).toBe(
      InventoryReservationFeasibilityStatus.Shortage
    );

    await inventory.counts.start({
      countId: "count-during-shortage",
      operationId: "count-during-shortage:start",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      startedAtEpochMs: time2,
    });
    const position = (
      await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["store"] })
    )[0];
    if (position === undefined) throw new Error("Expected remaining shortage stock.");
    await inventory.counts.observe({
      operationId: "count-during-shortage:observe",
      countId: "count-during-shortage",
      observedAtEpochMs: time2,
      observations: [
        {
          position: position.key,
          measurements: {
            primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
            independent: [],
          },
        },
      ],
    });
    const abandoned = await inventory.counts.abandon({
      operationId: "count-during-shortage:abandon",
      countId: "count-during-shortage",
      occurredAtEpochMs: time2,
      reason: "Metadata-only count lifecycle remains usable during shortage.",
    });
    expect(abandoned.count.status).toBe(InventoryCountStatus.Abandoned);

    const replaced = await inventory.counts.replaceAbsolute({
      countId: "absolute-loss-during-shortage",
      operationId: "absolute-loss-during-shortage",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      occurredAtEpochMs: time2,
      reason: "The remaining piece was also physically absent.",
    });
    expect(
      replaced.event?.stockEffects[0]?.measurementsDelta.primary.quantity.amountMinor
    ).toBe(-1);
    const report = await inventory.read.reservationFeasibility();
    expect(report.status).toBe(InventoryReservationFeasibilityStatus.Shortage);
    expect(report.groups[0]).toMatchObject({
      reservationIds: ["count-shortage-claim"],
      requested: { amountMinor: 2 },
      fulfillable: { amountMinor: 0 },
      shortage: { amountMinor: 2 },
    });
  });

  it("consumes one exact allocated claim and physical issue together exactly once", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "receive-for-consume",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "claim-consume",
      operationId: "reserve-consume",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    const position = (await inventory.read.positions({ itemId: "item-a" }))[0];
    if (position === undefined)
      throw new Error("Expected reservation stock disappeared.");
    await inventory.reservations.allocate({
      operationId: "allocate-consume",
      reservationId: "claim-consume",
      allocations: [
        { position: position.key, quantity: parseQuantity("1", "piece") },
      ],
      occurredAtEpochMs: time1,
    });
    const consumeCommand = {
      operationId: "consume-claim",
      reservationId: "claim-consume",
      occurredAtEpochMs: time2,
      reason: "The reserved piece was used.",
      fulfillment: [{ from: position.key, amount: stockAmount("1", "piece") }],
    };
    const consumed = await inventory.reservations.consume(consumeCommand);
    const replayed = await inventory.reservations.consume(consumeCommand);
    expect(consumed.reservation.status).toBe(
      InventoryReservationStatus.Consumed
    );
    expect(consumed.event?.kind).toBe("issue");
    expect(replayed.replayed).toBe(true);
    await expect(
      inventory.reservations.consume({
        ...consumeCommand,
        reason: "Changed retry reason.",
      })
    ).rejects.toThrow("changed intent");
    const remaining = await inventory.read.positions({ itemId: "item-a" });
    expect(remaining[0]?.measurements.primary.quantity.amountMinor).toBe(1);
  });
});

describe("snapshot, observation, and movement-safe count reconciliation", () => {

  it.each([false, true].flatMap((canonical) => ["lot", "placement"].flatMap((kind) =>
    ["repair", "replacement"].flatMap((producer) => [false, true].map((repeat) => ({ canonical, kind, producer, repeat }))))))(
    "preserves metadata owners across retained physical contributions (canonical=$canonical, kind=$kind, producer=$producer, repeat=$repeat)",
    async ({ canonical, kind, producer, repeat }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const position = loosePosition("P", { lotId: "L" });
      const one = stockAmount("1", "piece");
      await inventory.placement.move({ operationId: "place", occurredAtEpochMs: time0, nodeId: "P", into: "R" });
      const master = kind === "lot"
        ? await inventory.lots.define({ operationId: "owner", occurredAtEpochMs: time0 + 1,
          itemId: "item-a", lotId: "L", lot: { expiresAtEpochMs: time3 + 500 } })
        : await inventory.placement.define({ operationId: "owner", occurredAtEpochMs: time0 + 1,
          nodeId: "P", placementNode: { category: "shelf" } });
      const definitions = kind === "lot" ? { lot: { expiresAtEpochMs: time3 + 500 } } : { placementNode: { category: "shelf" } };
      const conflicting = kind === "lot" ? { lot: { expiresAtEpochMs: time3 + 700 } } : { placementNode: { category: "other-shelf" } };
      const receipt = { occurredAtEpochMs: time0 + 3, to: position, amount: one, ...(repeat ? definitions : {}) };
      if (producer === "repair") {
        await inventory.stock.recordHistorical({ operationId: "retained", occurredAtEpochMs: time1, reason: "Record the earlier delivery.",
          assertions: [{ assertionId: "receipt", assert: (plans) => plans.receive(receipt) }] });
        const before = await inventory.read.world();
        await expect(inventory.stock.recordHistorical({ operationId: "wrong-owner", occurredAtEpochMs: time1,
          reason: "A physical receipt cannot change the existing metadata owner.",
          assertions: [{ assertionId: "wrong-owner", assert: (plans) => plans.receive({ ...receipt, ...conflicting }) }],
        })).rejects.toThrow();
        expect(await inventory.read.world()).toEqual(before);
      } else {
        const original = await inventory.stock.receive({ operationId: "receipt", ...receipt });
        await inventory.stock.correct({ operationId: "retained", occurredAtEpochMs: time1,
          correctsEventId: original.event.eventId, reason: "Two pieces arrived.",
          replaceWith: (plans) => plans.receive({ ...receipt, amount: stockAmount("2", "piece") }) });
        const before = await inventory.read.world();
        await expect(inventory.stock.correct({ operationId: "wrong-owner", occurredAtEpochMs: time1,
          correctsEventId: original.event.eventId, reason: "A physical receipt cannot change the existing metadata owner.",
          replaceWith: (plans) => plans.receive({ ...receipt, ...conflicting, amount: stockAmount("2", "piece") }),
        })).rejects.toThrow();
        expect(await inventory.read.world()).toEqual(before);
      }
      if (kind === "lot") {
        await inventory.lots.correct({ operationId: "correct-owner", occurredAtEpochMs: time2,
          itemId: "item-a", lotId: "L", lot: { expiresAtEpochMs: time3 + 600 }, reason: "Correct the retained expiry." });
        expect(await inventory.read.lot("item-a", "L")).toMatchObject({
          rootEventId: master.event.eventId, definition: { expiresAtEpochMs: time3 + 600 },
        });
      } else {
        await inventory.placement.correct({ operationId: "correct-owner", occurredAtEpochMs: time2,
          nodeId: "P", placementNode: { category: "corrected-shelf" }, reason: "Correct the retained category." });
        expect(await inventory.read.placementNode("P")).toMatchObject({
          rootEventId: master.event.eventId, definition: { category: "corrected-shelf" },
        });
      }
      const selector = { itemId: "item-a", withinPlacementNodeIds: ["R"] };
      const rows = await inventory.read.positions(selector);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.measurements.primary.quantity).toEqual(parseQuantity(producer === "repair" ? "1" : "2", "piece"));
      await inventory.counts.start({ operationId: "start", countId: "retained-metadata", selector, startedAtEpochMs: time2 });
      await inventory.counts.observe({ operationId: "observe", countId: "retained-metadata", observedAtEpochMs: time2,
        observations: rows.map(({ key, measurements }) => ({ position: key, measurements })) });
      expect((await inventory.counts.reconcile({ operationId: "reconcile", countId: "retained-metadata", completedAtEpochMs: time3 })).event).toBeUndefined();
    }
  );


  it.each([false, true])("retains lot metadata ownership through replacement and restoration (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    const original = await inventory.lots.define({ operationId: "lot-owner", occurredAtEpochMs: time0,
      itemId: "item-a", lotId: "L", lot: { expiresAtEpochMs: time2 } });
    await inventory.lots.define({ operationId: "lot-duplicate", occurredAtEpochMs: time0 + 1,
      itemId: "item-a", lotId: "L", lot: { expiresAtEpochMs: time2 } });
    await inventory.lots.correct({ operationId: "lot-replacement", occurredAtEpochMs: time1,
      itemId: "item-a", lotId: "L", lot: { expiresAtEpochMs: time3 }, reason: "The original expiry was mistaken." });
    expect(await inventory.read.lot("item-a", "L")).toMatchObject({
      rootEventId: original.event.eventId, definition: { expiresAtEpochMs: time3 },
    });
    const omission = { operationId: "lot-omission", occurredAtEpochMs: time1 + 1,
      itemId: "item-a", lotId: "L", reason: "Remove the metadata temporarily." };
    const omitted = await inventory.lots.correct(omission);
    expect(await inventory.read.lot("item-a", "L")).toBeUndefined();
    expect(await inventory.lots.correct(omission)).toEqual({ ...omitted, replayed: true });
    const afterOmission = await backing.readWorld();
    await expect(inventory.lots.correct({ ...omission, lot: {} })).rejects.toThrow("Inventory operationId was retried with changed intent.");
    expect(await backing.readWorld()).toEqual(afterOmission);

    const emptyIntent = { ...omission, operationId: "lot-empty", occurredAtEpochMs: time1 + 2 };
    const emptyReplacement = { ...emptyIntent, lot: {} };
    const empty = await inventory.lots.correct(emptyReplacement);
    const identityOnlyLot = await inventory.read.lot("item-a", "L");
    expect(identityOnlyLot?.rootEventId).toBe(original.event.eventId);
    expect(identityOnlyLot?.definition).toEqual({ itemId: "item-a", lotId: "L" });
    expect(await inventory.lots.correct(emptyReplacement)).toEqual({ ...empty, replayed: true });
    const afterReplacement = await backing.readWorld();
    await expect(inventory.lots.correct(emptyIntent)).rejects.toThrow("Inventory operationId was retried with changed intent.");
    expect(await backing.readWorld()).toEqual(afterReplacement);

    await inventory.lots.correct({ operationId: "lot-restoration", occurredAtEpochMs: time1 + 3,
      itemId: "item-a", lotId: "L", lot: { expiresAtEpochMs: time3 }, reason: "The expiry was confirmed." });
    expect(await inventory.read.lot("item-a", "L")).toMatchObject({
      rootEventId: original.event.eventId, definition: { expiresAtEpochMs: time3 },
    });
  });


  it.each([false, true].flatMap((canonical) => ["omitted", "replaced", "unchanged"].map((mode) => ({ canonical, mode }))))(
    "preserves the retained placement metadata owner during count replay (canonical=$canonical, mode=$mode)",
    async ({ canonical, mode }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      await inventory.placement.move({ operationId: "place", occurredAtEpochMs: time0, nodeId: "P", into: "R" });
      const owner = await inventory.placement.define({ operationId: "owner", occurredAtEpochMs: time0 + 1,
        nodeId: "P", placementNode: { acceptsPlacement: false } });
      const duplicate = await inventory.placement.define({ operationId: "duplicate", occurredAtEpochMs: time0 + 2,
        nodeId: "P", placementNode: { acceptsPlacement: false } });
      expect((await inventory.read.placementNode("P"))?.rootEventId).toBe(owner.event.eventId);
      if (mode !== "unchanged") await inventory.placement.correct({
        operationId: "correct-owner", occurredAtEpochMs: time1, nodeId: "P", reason: "Correct the original placement restriction.",
        ...(mode === "replaced" ? { placementNode: { acceptsPlacement: true } } : {}),
      });
      const receive = { operationId: "receipt", occurredAtEpochMs: time2, to: loosePosition("P"), amount: stockAmount("1", "piece") };
      if (mode === "unchanged") await expect(inventory.stock.receive(receive)).rejects.toThrow();
      else {
        await inventory.stock.receive(receive);
        // A redundant metadata fact remains a valid anchor even though its replay contribution is empty.
        expect(await inventory.stock.planHistorical({
          operationId: "metadata-anchor-preview", occurredAtEpochMs: time2, reason: "Check the retained metadata anchor.",
          assertions: [{ assertionId: "anchored", afterEventId: duplicate.event.eventId,
            assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 1, to: loosePosition("P"), amount: stockAmount("1", "piece") }) }],
        })).toMatchObject({ valid: true });
      }
      const current = await inventory.read.placementNode("P");
      if (mode === "omitted") expect(current).toBeUndefined();
      else expect(current).toMatchObject({ rootEventId: owner.event.eventId, definition: { acceptsPlacement: mode === "replaced" } });
      const selector = { itemId: "item-a", withinPlacementNodeIds: ["R"] };
      const rows = await inventory.read.positions(selector);
      expect(rows).toHaveLength(mode === "unchanged" ? 0 : 1);
      await inventory.counts.start({ operationId: "start", countId: "metadata-count", selector, startedAtEpochMs: time2 });
      await inventory.counts.observe({ operationId: "observe", countId: "metadata-count", observedAtEpochMs: time2,
        observations: rows.map(({ key, measurements }) => ({ position: key, measurements })) });
      const command = { operationId: "reconcile", countId: "metadata-count", completedAtEpochMs: time3 };
      expect((await inventory.counts.reconcile(command)).event).toBeUndefined();
      expect((await inventory.counts.reconcile(command)).replayed).toBe(true);
      expect(await inventory.read.positions(selector)).toEqual(rows);
    }
  );

  it.each([false, true])("leaves a subtree count open after a detached observation (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    const from = loosePosition("count-root");
    const amount = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "receive", occurredAtEpochMs: time0, to: from, amount });
    const [placed] = await inventory.read.positions({ itemId: "item-a" });
    if (placed === undefined) throw new Error("Expected the placed stock row.");
    await inventory.counts.start({
      countId: "subtree", operationId: "start", itemRevisionId: placed.key.itemRevisionId,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["count-root"] }, startedAtEpochMs: time0 + 1,
    });
    const detached = await inventory.stock.detach({ operationId: "detach", occurredAtEpochMs: time1, from, amount });
    const detachedPosition = detached.event.stockEffects.find(
      /** Select the positive arrival in the new whereabouts cohort. */
      ({ position }) => position.whereaboutsId !== undefined
    )?.position;
    if (detachedPosition === undefined) throw new Error("Expected a detached arrival.");
    await expect(inventory.counts.observe({
      operationId: "bad-observation", countId: "subtree", observedAtEpochMs: time1 + 1,
      observations: [{ position: detachedPosition, measurements: placed.measurements }],
    })).rejects.toThrow("outside the declared selector");
    expect(await backing.readOperation("bad-observation")).toBeUndefined();
    expect((await inventory.read.count("subtree"))?.status).toBe(InventoryCountStatus.Started);
    await inventory.counts.observe({
      operationId: "observe", countId: "subtree", observedAtEpochMs: time0 + 2,
      observations: [{ position: placed.key, measurements: placed.measurements }],
    });
    const reconciled = await inventory.counts.reconcile({ operationId: "reconcile", countId: "subtree", completedAtEpochMs: time2 });
    expect(reconciled.event).toBeUndefined();
    expect(reconciled.count.status).toBe(InventoryCountStatus.Completed);
  });

  it("validates subtree-scoped observation and absolute count positions through placement ancestry", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "subtree-count-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("count-child"),
      amount: stockAmount("2", "piece"),
    });
    await inventory.placement.move({
      operationId: "subtree-count-place-child",
      occurredAtEpochMs: time0,
      nodeId: "count-child",
      into: "count-root",
    });
    const position = (
      await inventory.read.positions({
        itemId: "item-a",
        placementNodeIds: ["count-child"],
      })
    )[0];
    if (position === undefined) throw new Error("Expected subtree count stock.");

    await inventory.counts.start({
      countId: "subtree-observation-count",
      operationId: "subtree-observation-count:start",
      itemRevisionId: "item-a-v2",
      selector: {
        itemId: "item-a",
        withinPlacementNodeIds: ["count-root"],
      },
      startedAtEpochMs: time1,
    });
    const observed = await inventory.counts.observe({
      operationId: "subtree-observation-count:observe",
      countId: "subtree-observation-count",
      observedAtEpochMs: time1,
      observations: [
        {
          position: position.key,
          measurements: position.measurements,
        },
      ],
    });
    expect(observed.count.status).toBe(InventoryCountStatus.Observed);
    await inventory.counts.abandon({
      operationId: "subtree-observation-count:abandon",
      countId: "subtree-observation-count",
      occurredAtEpochMs: time2,
      reason: "Close subtree validation count.",
    });

    const absolute = await inventory.counts.replaceAbsolute({
      countId: "subtree-absolute-count",
      operationId: "subtree-absolute-count",
      itemRevisionId: "item-a-v2",
      selector: {
        itemId: "item-a",
        withinPlacementNodeIds: ["count-root"],
      },
      observedMeasurements: position.measurements,
      occurredAtEpochMs: time2,
    });
    expect(absolute.count.status).toBe(InventoryCountStatus.Completed);
  });

  it("applies observed-minus-expected discrepancy without erasing later movement", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "count-receive-ten",
      occurredAtEpochMs: time0,
      to: loosePosition("a"),
      amount: stockAmount("10", "piece"),
    });
    await inventory.counts.start({
      countId: "count-a",
      operationId: "count-start",
      selector: { itemId: "item-a", placementNodeIds: ["a"] },
      startedAtEpochMs: time0,
    });
    await inventory.stock.transfer({
      operationId: "move-before-observation",
      occurredAtEpochMs: time1,
      from: loosePosition("a"),
      toPlacementNodeId: "b",
      amount: stockAmount("2", "piece"),
    });
    const aAtObservation = (
      await inventory.read.positions({
        itemId: "item-a",
        placementNodeIds: ["a"],
      })
    )[0];
    if (aAtObservation === undefined)
      throw new Error("Expected count position disappeared.");
    await inventory.counts.observe({
      operationId: "count-observe",
      countId: "count-a",
      observedAtEpochMs: time1,
      observations: [
        {
          position: aAtObservation.key,
          measurements: {
            primary: {
              axisId: "pieces",
              quantity: parseQuantity("7", "piece"),
            },
            independent: [],
          },
        },
      ],
    });
    await inventory.stock.transfer({
      operationId: "move-after-observation",
      occurredAtEpochMs: time2,
      from: loosePosition("a"),
      toPlacementNodeId: "b",
      amount: stockAmount("1", "piece"),
    });
    const reconciled = await inventory.counts.reconcile({
      operationId: "count-reconcile",
      countId: "count-a",
      completedAtEpochMs: time3,
      reason: "One piece was missing at observation.",
    });

    expect(reconciled.count.status).toBe(InventoryCountStatus.Completed);
    expect(
      reconciled.event?.stockEffects[0]?.measurementsDelta.primary.quantity
        .amountMinor
    ).toBe(-1);
    const positions = await inventory.read.positions({ itemId: "item-a" });
    expect(
      positions.map((row) => [
        row.key.placementNodeId,
        row.measurements.primary.quantity.amountMinor,
      ])
    ).toEqual([
      ["a", 6],
      ["b", 3],
    ]);
  });

  it.each([InventoryDeficitPolicy.Record, InventoryDeficitPolicy.Reject])("reconciles when a backdated contents move precedes its source receipt (%s)", async (policy) => {
    const inventory = createTestInventory(undefined, undefined, undefined, policy);
    const selector = { itemId: "item-a", placementNodeIds: ["destination"] };
    const countId = "contents-count";
    await inventory.counts.start({ countId, operationId: "start-contents-count", selector, startedAtEpochMs: time0 });
    await inventory.stock.receive({
      operationId: "receive-contents", occurredAtEpochMs: time2,
      to: loosePosition("source"), amount: stockAmount("2", "piece"),
    });
    const move = await inventory.placement.moveContents({
      operationId: "move-contents-before-receipt", occurredAtEpochMs: time1, nodeId: "source", into: "destination",
    });
    expect(move.event.positiveLayerProvenanceTransfers).toHaveLength(1);
    const [arrival] = await inventory.read.positions(selector);
    if (arrival === undefined) throw new Error("Expected the contents arrival.");
    await inventory.counts.observe({
      countId, operationId: "observe-contents-count", observedAtEpochMs: time1,
      observations: [{
        position: arrival.key,
        measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
      }],
    });
    const result = await inventory.counts.reconcile({
      countId, operationId: "reconcile-contents-count", completedAtEpochMs: time3, reason: "One piece was missing.",
    });
    expect(result.count.status).toBe(InventoryCountStatus.Completed);
    expect(result.event?.stockEffects).toMatchObject([
      { position: arrival.key, measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } } },
    ]);
  });

  it.each([
    { earlierParent: undefined, countLocation: "destination" },
    { earlierParent: "older-bin", countLocation: "destination" },
    { earlierParent: "destination", countLocation: "destination" },
    { earlierParent: undefined, countLocation: "unrelated" },
  ])("reconciles a retained child move from $earlierParent while counting $countLocation", async ({ earlierParent, countLocation }) => {
    for (const policy of [InventoryDeficitPolicy.Record, InventoryDeficitPolicy.Reject]) {
      for (const canonical of [false, true]) {
        const backing = createInMemoryInventoryDurableStorage();
        const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, undefined, undefined, policy);
        for (const location of ["child", "unrelated"]) await inventory.stock.receive({
          operationId: `receive-${location}`, occurredAtEpochMs: time0,
          to: loosePosition(location), amount: stockAmount("2", "piece"),
        });
        if (earlierParent !== undefined) await inventory.placement.move({
          operationId: "place-early", occurredAtEpochMs: time0, nodeId: "child", into: earlierParent,
        });
        const selector = { itemId: "item-a", withinPlacementNodeIds: [countLocation] };
        const countId = "child-count";
        await inventory.counts.start({ countId, operationId: "start-child-count", selector, startedAtEpochMs: time0 });
        await inventory.placement.move({ operationId: "place-late", occurredAtEpochMs: time2, nodeId: "child", into: "source" });
        const moved = await inventory.placement.moveContents({
          operationId: "move-child-contents", occurredAtEpochMs: time1, nodeId: "source", into: "destination",
        });
        expect(moved.event.placementChanges).toEqual([{ nodeId: "child", fromParentNodeId: "source", toParentNodeId: "destination" }]);
        const [position] = await inventory.read.positions(selector);
        if (position === undefined) throw new Error("Expected stock in the counted subtree.");
        await inventory.counts.observe({
          countId, operationId: "observe-child-count", observedAtEpochMs: time1,
          observations: [{
            position: position.key,
            measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
          }],
        });
        const command = { countId, operationId: "reconcile-child-count", completedAtEpochMs: time3, reason: "One piece was missing." };
        const result = await inventory.counts.reconcile(command);
        expect(result.count.status).toBe(InventoryCountStatus.Completed);
        expect(result.event?.stockEffects).toMatchObject([
          { position: position.key, measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } } },
        ]);
        expect(await inventory.counts.reconcile(command)).toMatchObject({ replayed: true });
        expect(await inventory.read.placementAncestry("child")).toEqual(["child", "destination"]);
      }
    }
  });

  it("reconciles a mixed transfer when the occurrence cut excludes its source receipt", async () => {
    const inventory = createTestInventory(undefined, undefined, undefined, InventoryDeficitPolicy.Record);
    const selector = { itemId: "item-a", placementNodeIds: ["destination"] };
    await inventory.counts.start({
      countId: "mixed-transfer-count", operationId: "start-mixed-transfer-count", selector,
      startedAtEpochMs: time0,
    });
    await inventory.stock.receive({
      operationId: "later-source-receipt", occurredAtEpochMs: time2,
      to: loosePosition("source"), amount: stockAmount("1", "piece"),
    });
    const moved = await inventory.stock.transfer({
      operationId: "backdated-mixed-transfer", occurredAtEpochMs: time1,
      from: loosePosition("source"), toPlacementNodeId: "destination", amount: stockAmount("2", "piece"),
    });
    expect(moved.event.positiveLayerProvenanceTransfers).toHaveLength(1);
    expect(moved.event.unwitnessedStockMovements).toMatchObject([
      { measurements: { primary: { quantity: parseQuantity("1", "piece") } } },
    ]);
    const [arrival] = await inventory.read.positions(selector);
    if (arrival === undefined) throw new Error("Expected the mixed transfer arrival.");
    await inventory.counts.observe({
      countId: "mixed-transfer-count", operationId: "observe-mixed-transfer-count", observedAtEpochMs: time1,
      observations: [{
        position: arrival.key,
        measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
      }],
    });
    await inventory.stock.receive({
      operationId: "post-observation-arrival", occurredAtEpochMs: time2,
      to: loosePosition("destination"), amount: stockAmount("3", "piece"),
    });
    const result = await inventory.counts.reconcile({
      countId: "mixed-transfer-count", operationId: "reconcile-mixed-transfer-count", completedAtEpochMs: time3,
      reason: "One transferred piece was missing at observation.",
    });
    expect(result.count.status).toBe(InventoryCountStatus.Completed);
    expect(result.event?.stockEffects).toMatchObject([
      { position: arrival.key, measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } } },
    ]);
    expect((await inventory.read.positions(selector)).map(({ measurements }) => measurements.primary.quantity))
      .toEqual([parseQuantity("4", "piece")]);
  });

  it.each([
    { includeReceipt: false, debt: 1 },
    { includeReceipt: false, debt: 2 },
    { includeReceipt: true, debt: 1 },
  ])("replays a loose arrival across a signed deficit ($includeReceipt, $debt)", async ({ includeReceipt, debt }) => {
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    const from = loosePosition("source");
    const to = loosePosition("destination");
    const selector = { itemId: "item-a", placementNodeIds: ["destination"] };
    const amount = stockAmount("1", "piece");
    const countId = "arrival-count";
    const receipt = await inventory.stock.receive({ operationId: "receive-source", occurredAtEpochMs: time0, to: from, amount });
    const debtAmount = stockAmount(String(debt), "piece");
    const deficit = await inventory.stock.issue({ operationId: "record-destination-deficit", occurredAtEpochMs: time0, from: to, amount: debtAmount });
    await inventory.counts.start({ countId, operationId: "start-arrival-count", selector, startedAtEpochMs: time0 });
    const settled = await inventory.stock.receive({ operationId: "settle-destination", occurredAtEpochMs: time2, to, amount: debtAmount });
    const move = await inventory.placement.moveContents({
      operationId: "backdated-arrival", occurredAtEpochMs: time1, nodeId: "source", into: "destination",
    });
    expect(move.event.positiveLayerProvenanceTransfers).toMatchObject([{ from, to }]);
    const [arrival] = await inventory.read.positions(selector);
    if (arrival === undefined) throw new Error("Expected the contents arrival.");
    const world = await inventory.read.world();
    const arrivalAges = { [inventoryStockPositionIdentity(arrival.key)]: time0 };
    expect(world.projection.positiveLayerStartedAtEpochMsByPositionId).toEqual(arrivalAges);
    /** Replay the same committed contents route with or without the later receipt. */
    const retained = includeReceipt
      ? [receipt.event, deficit.event, settled.event, move.event]
      : [receipt.event, deficit.event, { ...move.event, recordSequence: 3 }];
    const cut = { catalog, events: retained, deficitPolicy: InventoryDeficitPolicy.Record, [replayEffectiveStockAge]: "occurrence-cut" };
    const projected = projectInventoryEvents(cut);
    const cutPieces = includeReceipt ? 1 : 1 - debt;
    expect(Object.values(projected.positions).map(({ key, measurements }) => [key, measurements.primary.quantity]))
      .toEqual(cutPieces === 0 ? [] : [[arrival.key, parseQuantity(String(cutPieces), "piece")]]);
    expect(projected.positiveLayerStartedAtEpochMsByPositionId).toEqual(includeReceipt ? arrivalAges : {});
    await inventory.counts.observe({
      countId, operationId: "observe-arrival-count", observedAtEpochMs: includeReceipt ? time2 : time1,
      observations: [{ position: arrival.key, measurements: arrival.measurements }],
    });
    const result = await inventory.counts.reconcile({
      countId, operationId: "reconcile-arrival-count", completedAtEpochMs: time3, reason: "Observed one piece.",
    });
    expect(result.count.status).toBe(InventoryCountStatus.Completed);
    if (includeReceipt) {
      expect(result.event).toBeUndefined();
    } else {
      expect(result.event?.stockEffects).toMatchObject([
        { position: arrival.key, measurementsDelta: { primary: { quantity: parseQuantity(String(debt), "piece") } } },
      ]);
    }
    expect((await inventory.read.positions(selector))[0]?.measurements.primary.quantity)
      .toEqual(parseQuantity(String(includeReceipt ? 1 : 1 + debt), "piece"));
  });

  it.each(["direct", "disjoint-subtree", "related-subtree"] as const)("checks topology only for the required placement history (%s)", async (scope) => {
    const inventory = createTestInventory();
    const position = { ...loosePosition(scope === "related-subtree" ? "node-a" : "store"), itemRevisionId: "item-a-v2" };
    await inventory.stock.receive({
      operationId: "receive-count-stock", occurredAtEpochMs: time0, to: position, amount: stockAmount("2", "piece"),
    });
    await inventory.placement.move({ operationId: "nest-b", occurredAtEpochMs: time0, nodeId: "node-b", into: "node-a" });
    await inventory.placement.move({ operationId: "nest-a", occurredAtEpochMs: time0, nodeId: "node-a", into: "source" });
    await inventory.placement.unplace({
      operationId: "later-unplace-b", occurredAtEpochMs: time2, nodeId: "node-b", expectedParent: "node-a",
    });
    await inventory.placement.moveContents({
      operationId: "backdated-contents", occurredAtEpochMs: time1, nodeId: "source", into: "node-b",
    });
    const selector = scope === "direct"
      ? { itemId: position.itemId, placementNodeIds: ["store"] }
      : { itemId: position.itemId, withinPlacementNodeIds: [scope === "related-subtree" ? "node-b" : "store"] };
    await inventory.counts.start({ operationId: "start", countId: "count", selector, startedAtEpochMs: time0 });
    await inventory.counts.observe({
      operationId: "observe", countId: "count", observedAtEpochMs: time1,
      observations: [{ position, measurements: {
        primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [],
      } }],
    });
    const reconcile = { operationId: "reconcile", countId: "count", completedAtEpochMs: time3 };
    if (scope === "related-subtree") {
      await expect(inventory.counts.reconcile(reconcile)).rejects.toThrow("Placement graph contains a cycle");
    } else {
      const result = await inventory.counts.reconcile(reconcile);
      expect(result.event?.stockEffects).toMatchObject([
        { position, measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } } },
      ]);
      expect((await inventory.counts.reconcile(reconcile)).replayed).toBe(true);
    }
    expect(await inventory.read.placementAncestry("node-a")).toEqual(["node-a", "node-b"]);
  });

  it.each(["other-item", "same-item", "missing-source", "valid-source"] as const)("checks backdated serial source age only for stock a count depends on (%s)", async (scope) => {
    const item = defineScalarInventoryItem({ itemId: "ordinary", revisionId: "ordinary-v1", axisId: "pieces", unit: "piece" });
    const serial = defineScalarInventoryItem({
      itemId: "serialized", revisionId: "serialized-v1", axisId: "pieces", unit: "piece",
      tracking: { lot: InventoryTrackingRequirement.Forbidden, serial: InventoryTrackingRequirement.Required },
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item, serial], activeItemRevisionIds: { ordinary: item.revisionId, serialized: serial.revisionId },
    });
    const inventory = createInventoryOnce({
      catalog, storage: createInMemoryInventoryDurableStorage(), clock: { nowEpochMs: () => time3 },
    });
    const from = { itemId: serial.itemId, placementNodeId: "origin", serialId: "serial-1" };
    await inventory.stock.receive({
      operationId: "source-receipt", occurredAtEpochMs: scope === "valid-source" ? time0 : time2, to: from, amount: stockAmount("1", "piece"),
    });
    await inventory.stock.transfer({
      operationId: "backdated-serial-move", occurredAtEpochMs: time1, from, toPlacementNodeId: "destination", amount: stockAmount("1", "piece"),
    });
    const position = scope === "other-item"
      ? { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "store" }
      : scope === "same-item"
        ? { itemId: serial.itemId, itemRevisionId: serial.revisionId, placementNodeId: "store", serialId: "serial-2" }
        : { ...from, itemRevisionId: serial.revisionId, placementNodeId: "destination" };
    if (scope === "other-item" || scope === "same-item") {
      await inventory.stock.receive({
        operationId: "receive-counted", occurredAtEpochMs: time0, to: position,
        amount: stockAmount(scope === "other-item" ? "2" : "1", "piece"),
      });
    }
    const selector = { itemId: position.itemId, placementNodeIds: [position.placementNodeId] };
    await inventory.counts.start({ operationId: "start", countId: "count", selector, startedAtEpochMs: time0 });
    await inventory.counts.observe({
      operationId: "observe", countId: "count", observedAtEpochMs: time1,
      observations: [{ position, measurements: {
        primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [],
      } }],
    });
    const reconcile = { operationId: "reconcile", countId: "count", completedAtEpochMs: time3 };
    if (scope === "missing-source") {
      await expect(inventory.counts.reconcile(reconcile)).rejects.toThrow("is not currently positive");
    } else {
      const result = await inventory.counts.reconcile(reconcile);
      if (scope === "other-item") {
        expect(result.event?.stockEffects).toMatchObject([
          { position, measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } } },
        ]);
      } else {
        expect(result.event).toBeUndefined();
      }
      expect((await inventory.counts.reconcile(reconcile)).replayed).toBe(true);
    }
    expect(await inventory.read.positions({ itemId: serial.itemId, placementNodeIds: ["destination"] })).toHaveLength(1);
  });

  it.each([false, true].flatMap(
    /** Exercise the three timing cases with both storage routes. */
    (canonical) => ["left after count", "entered after count", "entered before count and recorded later"].map(
      /** Retain the topology timing case alongside the adapter. */
      (scenario) => ({ canonical, scenario }),
    ),
  ))("checks count membership at observation time ($scenario, canonical=$canonical)", async ({ canonical, scenario }) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const inventory = createTestInventory(storage);
    const position = { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "cart", lotId: "observed" };
    const amount = parseQuantity("1", "piece");
    const leaves = scenario === "left after count";
    const recordLate = scenario === "entered before count and recorded later";
    await inventory.placement.move({
      operationId: "initial-parent", occurredAtEpochMs: time0, nodeId: "cart", into: leaves ? "ward" : "store",
    });
    await inventory.stock.receive({
      operationId: "stock", occurredAtEpochMs: time0, to: position, amount: stockAmount("1", "piece"),
    });
    await inventory.counts.start({
      operationId: "start", countId: "count", startedAtEpochMs: time1,
      selector: { itemId: position.itemId, withinPlacementNodeIds: ["ward"] },
    });
    const move = {
      operationId: "move-cart", nodeId: "cart", into: leaves ? "store" : "ward",
      occurredAtEpochMs: recordLate ? time2 - 1 : time2 + 1,
    };
    if (!recordLate) await inventory.placement.move(move);
    const observation = {
      operationId: "observe", countId: "count", observedAtEpochMs: time2,
      observations: [{ position, measurements: inventoryMeasurementVector({ axisId: "pieces", quantity: amount }) }],
    };
    expect((await inventory.counts.observe(observation)).count.status).toBe(InventoryCountStatus.Observed);
    if (recordLate) await inventory.placement.move(move);
    expect((await inventory.counts.observe(observation)).replayed).toBe(true);

    const reconcile = { operationId: "reconcile", countId: "count", completedAtEpochMs: time3 };
    const revision = (await backing.readWorld()).revision;
    if (scenario === "entered after count") {
      await expect(inventory.counts.reconcile(reconcile)).rejects.toThrow("outside the declared selector");
      expect(await backing.readOperation(reconcile.operationId)).toBeUndefined();
      expect((await backing.readWorld()).revision).toBe(revision);
    } else {
      expect((await inventory.counts.reconcile(reconcile)).event).toBeUndefined();
      expect((await inventory.counts.reconcile(reconcile)).replayed).toBe(true);
    }
    expect(await inventory.read.positions({ itemId: position.itemId, placementNodeIds: ["cart"] })).toMatchObject([
      { measurements: { primary: { quantity: amount } } },
    ]);
  });

  it.each([false, true].flatMap((canonical) => [
    { canonical, name: "departed-root", binding: true, initial: "R", tailAt: 25, cut: 28, direct: false, duplicateAt: undefined },
    { canonical, name: "never-in-root", binding: true, initial: "outside", tailAt: 25, cut: 28, direct: false, duplicateAt: undefined },
    { canonical, name: "unbound", binding: false, initial: "R", tailAt: 25, cut: 28, direct: false, duplicateAt: undefined },
    { canonical, name: "chronological-tail", binding: true, initial: "R", tailAt: 35, cut: 28, direct: false, duplicateAt: undefined },
    { canonical, name: "complete-cut", binding: true, initial: "R", tailAt: 25, cut: 40, direct: false, duplicateAt: undefined },
    { canonical, name: "direct-scope", binding: true, initial: "R", tailAt: 25, cut: 28, direct: true, duplicateAt: undefined },
    { canonical, name: "equal-outside", binding: true, initial: "R", tailAt: 25, cut: 28, direct: false, duplicateAt: 26 },
    { canonical, name: "equal-after-cut", binding: true, initial: "R", tailAt: 25, cut: 28, direct: false, duplicateAt: 40 },
    { canonical, name: "equal-before-tail", binding: true, initial: "R", tailAt: 25, cut: 28, direct: false, duplicateAt: 24 },
    { canonical, name: "equal-chronological-tail", binding: true, initial: "R", tailAt: 35, cut: 28, direct: false, duplicateAt: 26 },
  ]))(
    "keeps a departed carrier's outside tail out of an unrelated count (canonical=$canonical, $name)",
    async ({ canonical, binding, initial, tailAt, cut, direct, duplicateAt }) => {
      const carrier = defineScalarInventoryItem({
        itemId: "carrier", revisionId: "carrier-v1", axisId: "pieces", unit: "piece",
      });
      const other = defineScalarInventoryItem({
        itemId: "other", revisionId: "other-v1", axisId: "pieces", unit: "piece",
      });
      const catalog = defineInventoryCatalog({
        itemRevisions: [carrier, other], activeItemRevisionIds: { carrier: carrier.revisionId, other: other.revisionId },
      });
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
      const one = stockAmount("1", "piece");
      const two = parseQuantity("2", "piece");
      const otherPosition = { itemId: "other", itemRevisionId: "other-v1", placementNodeId: "R" };
      const carrierPosition = { itemId: "carrier", placementNodeId: initial, serialId: "S" };
      await inventory.stock.receive({
        operationId: "other-receipt", occurredAtEpochMs: time0 + 5, to: otherPosition, amount: stockAmount("2", "piece"),
      });
      await inventory.stock.receive({
        operationId: "carrier-receipt", occurredAtEpochMs: time0 + 10, to: carrierPosition, amount: one,
      });
      if (binding) await inventory.placement.define({
        operationId: "embody", occurredAtEpochMs: time0 + 12, nodeId: "carrier-node",
        placementNode: { embodiedBy: { itemId: "carrier", serialId: "S" } },
      });
      await inventory.stock.transfer({
        operationId: "carrier-leave", occurredAtEpochMs: time0 + 20,
        from: carrierPosition, toPlacementNodeId: "A", amount: one,
      });
      await inventory.stock.transfer({
        operationId: "carrier-funding", occurredAtEpochMs: time0 + 30,
        from: { ...carrierPosition, placementNodeId: "A" }, toPlacementNodeId: "B", amount: one,
      });
      await inventory.stock.transfer({
        operationId: "carrier-tail", occurredAtEpochMs: time0 + tailAt,
        from: { ...carrierPosition, placementNodeId: "B" }, toPlacementNodeId: "C", amount: one,
      });
      if (duplicateAt !== undefined) {
        const duplicate = await inventory.placement.define({
          operationId: "equal-embodiment", occurredAtEpochMs: time0 + duplicateAt, nodeId: "carrier-node",
          placementNode: { embodiedBy: { itemId: "carrier", serialId: "S" } },
        });
        expect(duplicate.event.stockEffects).toEqual([]);
        expect(duplicate.event.placementChanges ?? []).toEqual([]);
      }
      const beforeCarrier = await inventory.read.positions({ itemId: "carrier", serialIds: ["S"] });
      const beforeOther = await inventory.read.positions({ itemId: "other" });
      expect(beforeCarrier).toHaveLength(1);
      expect(beforeCarrier[0]?.key.placementNodeId).toBe("C");
      await inventory.counts.start({
        operationId: "other-count-start", countId: "other-count", itemRevisionId: "other-v1",
        selector: { itemId: "other", ...(direct ? { placementNodeIds: ["R"] } : { withinPlacementNodeIds: ["R"] }) },
        startedAtEpochMs: time0 + cut,
      });
      await inventory.counts.observe({
        operationId: "other-count-observe", countId: "other-count", observedAtEpochMs: time0 + cut,
        observations: [{
          position: otherPosition, measurements: { primary: { axisId: "pieces", quantity: two }, independent: [] },
        }],
      });
      const command = { operationId: "other-count-complete", countId: "other-count", completedAtEpochMs: time1 };
      const result = await inventory.counts.reconcile(command);
      expect(result.count.status).toBe(InventoryCountStatus.Completed);
      expect(result.event).toBeUndefined();
      expect(await inventory.read.positions({ itemId: "carrier", serialIds: ["S"] })).toEqual(beforeCarrier);
      expect(await inventory.read.positions({ itemId: "other" })).toEqual(beforeOther);
      expect((await inventory.counts.reconcile(command)).replayed).toBe(true);
    },
  );

  it("uses an embodied carrier's route to reconstruct the observed subtree", async () => {
    const carrier = defineScalarInventoryItem({
      itemId: "carrier", revisionId: "carrier-v1", axisId: "pieces", unit: "piece",
      tracking: { lot: InventoryTrackingRequirement.Forbidden, serial: InventoryTrackingRequirement.Optional },
    });
    const payload = defineScalarInventoryItem({ itemId: "payload", revisionId: "payload-v1", axisId: "pieces", unit: "piece" });
    const catalog = defineInventoryCatalog({
      itemRevisions: [carrier, payload], activeItemRevisionIds: { carrier: carrier.revisionId, payload: payload.revisionId },
    });
    const inventory = createTestInventory(undefined, catalog);
    const amount = stockAmount("1", "piece");
    const carrierOrigin = { itemId: carrier.itemId, placementNodeId: "origin" };
    await inventory.stock.receive({ operationId: "receive-carrier", occurredAtEpochMs: time0, to: carrierOrigin, amount });
    await inventory.stock.individualize({
      operationId: "individualize", occurredAtEpochMs: time0, from: carrierOrigin, amount,
      serialId: "cart", asPlacementNode: { category: "cart", acceptsPlacement: true },
    });
    const position = { itemId: payload.itemId, itemRevisionId: payload.revisionId, placementNodeId: "cart" };
    await inventory.stock.receive({
      operationId: "receive-payload", occurredAtEpochMs: time0, to: position, amount: stockAmount("2", "piece"),
    });
    const selector = { itemId: payload.itemId, withinPlacementNodeIds: ["count-root"] };
    await inventory.counts.start({ operationId: "start", countId: "count", selector, startedAtEpochMs: time0 });
    await inventory.stock.transfer({
      operationId: "bring-cart", occurredAtEpochMs: time1, from: { ...carrierOrigin, serialId: "cart" },
      toPlacementNodeId: "count-root", amount,
    });
    await inventory.counts.observe({
      operationId: "observe", countId: "count", observedAtEpochMs: time1,
      observations: [{ position, measurements: {
        primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [],
      } }],
    });
    await inventory.stock.transfer({
      operationId: "take-cart", occurredAtEpochMs: time2, from: { ...carrierOrigin, placementNodeId: "count-root", serialId: "cart" },
      toPlacementNodeId: "later-room", amount,
    });
    const reconcile = { operationId: "reconcile", countId: "count", completedAtEpochMs: time3 };
    const result = await inventory.counts.reconcile(reconcile);
    expect(result.event?.stockEffects).toMatchObject([
      { position, measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } } },
    ]);
    expect(await inventory.read.placementAncestry("cart")).toEqual(["cart", "later-room"]);
    expect((await inventory.counts.reconcile(reconcile)).replayed).toBe(true);
  });

  it.each(["standalone", "embodied"] as const)("excludes a former %s node's payload from a subtree count", async (shape) => {
    const carrier = defineScalarInventoryItem({
      itemId: "carrier", revisionId: "carrier-v1", axisId: "pieces", unit: "piece",
      tracking: { lot: InventoryTrackingRequirement.Forbidden, serial: InventoryTrackingRequirement.Optional },
    });
    const payload = defineScalarInventoryItem({ itemId: "payload", revisionId: "payload-v1", axisId: "pieces", unit: "piece" });
    const catalog = defineInventoryCatalog({
      itemRevisions: [carrier, payload], activeItemRevisionIds: { carrier: carrier.revisionId, payload: payload.revisionId },
    });
    const inventory = createTestInventory(undefined, catalog);
    const one = stockAmount("1", "piece");
    const full = stockAmount(String(Number.MAX_SAFE_INTEGER), "piece");
    const former = { itemId: payload.itemId, placementNodeId: "child", lotId: "former" };
    if (shape === "standalone") {
      await inventory.placement.move({ operationId: "move-in", occurredAtEpochMs: time0, nodeId: "child", into: "root" });
    } else {
      const origin = { itemId: carrier.itemId, placementNodeId: "root" };
      await inventory.stock.receive({ operationId: "receive-carrier", occurredAtEpochMs: time0, to: origin, amount: one });
      await inventory.stock.individualize({
        operationId: "individualize", occurredAtEpochMs: time0, from: origin, amount: one,
        serialId: "child", asPlacementNode: { category: "cart" },
      });
    }
    await inventory.stock.receive({ operationId: "receive-former", occurredAtEpochMs: time0, to: former, amount: full });
    if (shape === "standalone") {
      await inventory.placement.move({ operationId: "move-out", occurredAtEpochMs: time1, nodeId: "child", into: "outside" });
    } else {
      await inventory.stock.transfer({
        operationId: "move-out", occurredAtEpochMs: time1,
        from: { itemId: carrier.itemId, placementNodeId: "root", serialId: "child" }, toPlacementNodeId: "outside", amount: one,
      });
    }
    await inventory.stock.issue({ operationId: "issue-former", occurredAtEpochMs: time3, from: former, amount: full });
    await inventory.stock.receive({ operationId: "late-former", occurredAtEpochMs: time2, to: former, amount: full });
    await inventory.stock.receive({
      operationId: "receive-counted", occurredAtEpochMs: time0,
      to: { itemId: payload.itemId, placementNodeId: "root", lotId: "counted" }, amount: one,
    });
    const selector = { itemId: payload.itemId, withinPlacementNodeIds: ["root"] };
    const [position] = await inventory.read.positions(selector);
    if (position === undefined) throw new Error("Expected stock at the counted root.");
    expect(position.key.lotId).toBe("counted");
    await inventory.counts.start({ operationId: "start", countId: "count", selector, startedAtEpochMs: time1 });
    await inventory.counts.observe({
      operationId: "observe", countId: "count", observedAtEpochMs: time2,
      observations: [{ position: position.key, measurements: position.measurements }],
    });
    const reconcile = { operationId: "reconcile", countId: "count", completedAtEpochMs: time3 };
    expect((await inventory.counts.reconcile(reconcile)).event).toBeUndefined();
    expect((await inventory.counts.reconcile(reconcile)).replayed).toBe(true);
    expect(await inventory.read.placementAncestry("child")).toEqual(["child", "outside"]);
  });

  it("keeps a superseded correction with no placement effects in a subtree count", async () => {
    const inventory = createTestInventory();
    const original = await inventory.placement.move({
      operationId: "original-parent", occurredAtEpochMs: time0, nodeId: "child", into: "outside",
    });
    await inventory.stock.receive({
      operationId: "child-stock", occurredAtEpochMs: time0,
      to: loosePosition("child"), amount: stockAmount("2", "piece"),
    });
    const earlier = await inventory.stock.correct({
      operationId: "first-correction", occurredAtEpochMs: time3, correctsEventId: original.event.eventId,
      reason: "Confirm the recorded destination.",
      replaceWith: (plans) => plans.placement({ occurredAtEpochMs: time0, nodeId: "child", toParentNodeId: "outside" }),
    });
    expect(earlier.event.placementChanges ?? []).toEqual([]);
    const correction = await inventory.stock.correct({
      operationId: "supersede-correction", occurredAtEpochMs: time1, correctsEventId: original.event.eventId,
      reason: "Correct the recorded destination.",
      replaceWith: (plans) => plans.placement({ occurredAtEpochMs: time0, nodeId: "child", toParentNodeId: "root" }),
    });
    expect(correction.event.correction?.supersedesCorrectionEventId).toBe(earlier.event.eventId);
    const selector = { itemId: "item-a", withinPlacementNodeIds: ["root"] };
    await inventory.counts.start({
      countId: "count",
      operationId: "count-start",
      startedAtEpochMs: time2,
      selector,
    });
    await inventory.counts.observe({
      countId: "count",
      operationId: "count-observe",
      observedAtEpochMs: time2,
      observations: [
        {
          position: { ...loosePosition("child"), itemRevisionId: "item-a-v2" },
          measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
        },
      ],
    });
    const result = await inventory.counts.reconcile({
      countId: "count",
      operationId: "count",
      completedAtEpochMs: time2,
    });
    expect(result.event?.stockEffects).toMatchObject([
      { position: loosePosition("child"), measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } } },
    ]);
  });

  it.each(["receipt", "issue"] as const)("reconciles a backdated correction when a later %s changes the live FIFO layer", async (later) => {
    const inventory = createTestInventory();
    const from = loosePosition("store");
    const position = { ...from, itemRevisionId: "item-a-v2" };
    const selector = { itemId: position.itemId, placementNodeIds: ["store"] };
    const receipt = await inventory.stock.receive({
      operationId: "original-receipt", occurredAtEpochMs: time0, to: from, amount: stockAmount("3", "piece"),
    });
    await inventory.counts.start({
      countId: "corrected-cut", operationId: "start-corrected-cut", selector, startedAtEpochMs: time0,
    });
    if (later === "receipt") {
      await inventory.stock.receive({
        operationId: "later-receipt", occurredAtEpochMs: time2, to: from, amount: stockAmount("3", "piece"),
      });
    } else {
      await inventory.stock.issue({
        operationId: "later-issue", occurredAtEpochMs: time2, from, amount: stockAmount("2", "piece"),
      });
    }
    const correction = await inventory.stock.correct({
      operationId: "correct-original-receipt", occurredAtEpochMs: time1, correctsEventId: receipt.event.eventId,
      reason: "Correct the original physical receipt.",
      replaceWith: (plans) => later === "receipt"
        ? plans.omit()
        : plans.receive({ occurredAtEpochMs: time0, to: from, amount: stockAmount("2", "piece") }),
    });
    expect(correction.event.positiveLayerProvenanceOverrides).toHaveLength(1);
    expect(correction.event.positiveLayerProvenanceOverrides?.[0]?.startedAtEpochMs)
      .toBe(later === "receipt" ? time2 : undefined);
    await inventory.counts.observe({
      countId: "corrected-cut", operationId: "observe-corrected-cut", observedAtEpochMs: time1,
      observations: [{ position, measurements: {
        primary: { axisId: "pieces", quantity: parseQuantity(later === "receipt" ? "1" : "3", "piece") },
        independent: [],
      } }],
    });
    const reconciled = await inventory.counts.reconcile({
      countId: "corrected-cut", operationId: "reconcile-corrected-cut", completedAtEpochMs: time3,
    });
    expect(reconciled.count.status).toBe(InventoryCountStatus.Completed);
    expect(reconciled.event?.stockEffects).toMatchObject([
      { position, measurementsDelta: { primary: { quantity: parseQuantity("1", "piece") } } },
    ]);
    expect((await inventory.read.positions(selector)).map(({ measurements }) => measurements.primary.quantity))
      .toEqual([parseQuantity(later === "receipt" ? "4" : "1", "piece")]);
  });

  it.each(["correction", "receipt"] as const)("places a late historical move before a later physical move despite an unrelated %s", async (intervening) => {
    const item = defineScalarInventoryItem({ itemId: "counted", revisionId: "counted-v1", axisId: "pieces", unit: "piece" });
    const other = defineScalarInventoryItem({ itemId: "other", revisionId: "other-v1", axisId: "pieces", unit: "piece" });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item, other], activeItemRevisionIds: { counted: item.revisionId, other: other.revisionId },
    });
    const inventory = createTestInventory(undefined, catalog);
    const position = { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "child" };
    const from = { itemId: other.itemId, placementNodeId: "store" };
    const one = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "receive-counted", occurredAtEpochMs: time0, to: position, amount: one });
    const receipt = await inventory.stock.receive({
      operationId: "receive-other", occurredAtEpochMs: time0, to: from, amount: stockAmount("2", "piece"),
    });
    await inventory.placement.move({ operationId: "first-parent", occurredAtEpochMs: time0, nodeId: "child", into: "A" });
    await inventory.placement.move({ operationId: "last-parent", occurredAtEpochMs: time2, nodeId: "child", into: "B" });
    if (intervening === "correction") {
      await inventory.stock.correct({
        operationId: "other-correction", occurredAtEpochMs: time1, correctsEventId: receipt.event.eventId,
        reason: "Correct the unrelated receipt.",
        replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0, to: from, amount: one }),
      });
    } else {
      await inventory.stock.receive({ operationId: "other-receipt", occurredAtEpochMs: time1, to: from, amount: one });
    }
    await inventory.stock.recordHistorical({
      operationId: "historical-move", occurredAtEpochMs: time3, reason: "Record earlier movement.",
      assertions: [{ assertionId: "move-C", assert: (plans) => plans.placement({
        occurredAtEpochMs: time1, nodeId: "child", fromParentNodeId: "A", toParentNodeId: "C",
      }) }],
    });
    await inventory.counts.start({
      operationId: "start-earlier", countId: "earlier",
      selector: { itemId: item.itemId, withinPlacementNodeIds: ["A", "B"] }, startedAtEpochMs: time0,
    });
    await inventory.counts.observe({
      operationId: "observe-earlier", countId: "earlier", observedAtEpochMs: time1, observations: [],
    });
    const earlier = await inventory.counts.reconcile({
      operationId: "reconcile-earlier", countId: "earlier", completedAtEpochMs: time3,
    });
    expect(earlier.event).toBeUndefined();
    const selector = { itemId: item.itemId, withinPlacementNodeIds: ["B"] };
    await inventory.counts.start({ operationId: "start", countId: "count", selector, startedAtEpochMs: time0 });
    await inventory.counts.observe({
      operationId: "observe", countId: "count", observedAtEpochMs: time3,
      observations: [{ position, measurements: {
        primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [],
      } }],
    });
    const result = await inventory.counts.reconcile({ operationId: "reconcile", countId: "count", completedAtEpochMs: time3 });
    expect(result.event).toBeUndefined();
    expect(await inventory.read.placementAncestry("child")).toEqual(["child", "B"]);
  });

  it.each([false, true])("keeps unrelated loose quantities outside a count cut (same bin: %s)", async (sameBin) => {
    const inventory = createTestInventory();
    const position = loosePosition("counted", { lotId: "counted" });
    const unrelated = loosePosition(sameBin ? "counted" : "elsewhere", { lotId: "unrelated" });
    const one = stockAmount("1", "piece");
    const full = stockAmount(String(Number.MAX_SAFE_INTEGER), "piece");
    await inventory.stock.receive({ operationId: "counted", occurredAtEpochMs: time0, to: position, amount: one });
    await inventory.stock.receive({ operationId: "unrelated-first", occurredAtEpochMs: time0, to: unrelated, amount: full });
    await inventory.stock.issue({ operationId: "unrelated-issue", occurredAtEpochMs: time3, from: unrelated, amount: full });
    await inventory.stock.receive({ operationId: "unrelated-late", occurredAtEpochMs: time1, to: unrelated, amount: full });
    const command = {
      countId: "scope-count", operationId: "scope-count", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["counted"], ...(sameBin ? { lotIds: ["counted"] } : {}) },
      observedMeasurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
      occurredAtEpochMs: time2,
    };
    expect((await inventory.counts.replaceAbsolute(command)).event).toBeUndefined();
    expect((await inventory.counts.replaceAbsolute(command)).replayed).toBe(true);
  });

  it.each([
    { canonicalPublication: false, structured: false }, { canonicalPublication: true, structured: false },
    { canonicalPublication: false, structured: true }, { canonicalPublication: true, structured: true },
  ])("bounds transfer funding to the last route that needs it (canonicalPublication: $canonicalPublication, structured: $structured)", async ({ canonicalPublication, structured }) => {
    for (const policy of [InventoryDeficitPolicy.Record, InventoryDeficitPolicy.Reject]) {
      // The failpoint selects canonical publication while retaining segmented read capabilities.
      const storage = createInMemoryInventoryDurableStorage(canonicalPublication ? { failpoint: () => undefined } : {});
      const inventory = createTestInventory(storage, undefined, undefined, policy);
      const source = loosePosition("funding-source", { lotId: "FUNDING" });
      const relay = loosePosition("funding-relay", { lotId: "FUNDING" });
      const maximum = Number.MAX_SAFE_INTEGER;
      const full = stockAmount(String(maximum), "piece");
      const one = stockAmount("1", "piece");
      await inventory.stock.receive({ operationId: "funding-seed", occurredAtEpochMs: time0, to: source, amount: full });
      if (structured) {
        await inventory.transfers.prepare({
          operationId: "funding-prepare", occurredAtEpochMs: time0 + 1, transferId: "funding-transfer",
          transitPlacementNodeId: "funding-transit", destinationPlacementNodeId: "funding-counted",
          lines: [{ lineId: "one", from: source, amount: one }],
        });
        await inventory.transfers.dispatch({
          operationId: "funding-dispatch", occurredAtEpochMs: time0 + 2, transferId: "funding-transfer",
        });
        await inventory.transfers.receive({
          operationId: "funding-receive", occurredAtEpochMs: time0 + 3, transferId: "funding-transfer",
        });
      } else {
        await inventory.stock.transfer({
          operationId: "funding-first", occurredAtEpochMs: time0 + 1,
          from: source, toPlacementNodeId: "funding-relay", amount: one,
        });
        await inventory.stock.transfer({
          operationId: "funding-second", occurredAtEpochMs: time0 + 2,
          from: relay, toPlacementNodeId: "funding-counted", amount: one,
        });
      }
      await inventory.stock.issue({
        operationId: "funding-clear", occurredAtEpochMs: time3,
        from: source, amount: stockAmount(String(maximum - 1), "piece"),
      });
      await inventory.stock.receive({ operationId: "funding-late", occurredAtEpochMs: time1, to: source, amount: full });
      const result = await inventory.counts.replaceAbsolute({
        countId: "funding-count", operationId: "funding-count", itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a", placementNodeIds: ["funding-counted"] },
        observedMeasurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
        occurredAtEpochMs: time2,
      });
      expect(result.event).toBeUndefined();
      expect(await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["funding-source"] }))
        .toMatchObject([{ measurements: { primary: { quantity: parseQuantity(String(maximum), "piece") } } }]);
    }
  });

  it.each([false, true])("counts the links restored when a subtree returns after outside moves (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    for (const [operationId, offset, nodeId, into] of [
      ["place-tray", 0, "tray", "root"], ["place-holder", 1, "holder", "tray"], ["place-bin", 2, "bin", "holder"],
    ] as const) {
      await inventory.placement.move({ operationId, occurredAtEpochMs: time0 + offset, nodeId, into });
    }
    await inventory.stock.receive({
      operationId: "receive", occurredAtEpochMs: time0 + 3, to: loosePosition("holder"), amount: stockAmount("1", "piece"),
    });
    await inventory.placement.move({ operationId: "leave", occurredAtEpochMs: time1, nodeId: "tray", into: "outside" });
    // Detach while outside before reversing holder/bin ancestry; both roots see a valid physical sequence.
    await inventory.placement.unplace({ operationId: "detach", occurredAtEpochMs: time1, nodeId: "bin" });
    await inventory.placement.move({ operationId: "move-holder", occurredAtEpochMs: time1 + 1, nodeId: "holder", into: "bin" });
    await inventory.placement.move({ operationId: "move-bin", occurredAtEpochMs: time1 + 2, nodeId: "bin", into: "tray" });
    await inventory.placement.move({ operationId: "return", occurredAtEpochMs: time2, nodeId: "tray", into: "root" });
    const selector = { itemId: "item-a", withinPlacementNodeIds: ["root"] };
    const [position] = await inventory.read.positions(selector);
    if (position === undefined) throw new Error("Expected the returned stock inside the count root.");
    await inventory.counts.start({ operationId: "start", countId: "cut", startedAtEpochMs: time2, selector });
    await inventory.counts.observe({
      operationId: "observe", countId: "cut", observedAtEpochMs: time2,
      observations: [{ position: position.key, measurements: position.measurements }],
    });
    const result = await inventory.counts.reconcile({ operationId: "reconcile", countId: "cut", completedAtEpochMs: time3 });
    expect(result.event).toBeUndefined();
    expect((await inventory.read.count("cut"))?.status).toBe(InventoryCountStatus.Completed);
    // The inner root distinguishes restored holder -> bin ancestry from any root-level shortcut.
    await inventory.counts.start({ operationId: "bin-start", countId: "bin-cut", startedAtEpochMs: time2,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["bin"] } });
    await inventory.counts.observe({ operationId: "bin-observe", countId: "bin-cut", observedAtEpochMs: time2,
      observations: [{ position: position.key, measurements: position.measurements }] });
    expect((await inventory.counts.reconcile({ operationId: "bin-reconcile", countId: "bin-cut",
      completedAtEpochMs: time3 })).event).toBeUndefined();
    expect((await inventory.read.count("bin-cut"))?.status).toBe(InventoryCountStatus.Completed);
  });

  it.each([
    [false, "receive"], [true, "receive"], [false, "issue"], [true, "issue"],
    [false, "transfer"], [true, "transfer"], [false, "placement"], [true, "placement"],
  ] as const)("uses anchor-constrained occurrence for a count cut (canonical=%s, movement=%s)", async (canonical, movement) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    const source = loosePosition("count-anchor-source");
    const destination = loosePosition("count-anchor-destination");
    const one = stockAmount("1", "piece");
    if (movement !== "receive") {
      await inventory.stock.receive({ operationId: "seed", occurredAtEpochMs: time0 + 10, to: source, amount: one });
    }
    if (movement === "placement") {
      await inventory.placement.move({
        operationId: "initial-place", occurredAtEpochMs: time0 + 10, nodeId: "count-anchor-source", into: "inside",
      });
    }
    const root = await inventory.stock.receive({
      operationId: "anchor", occurredAtEpochMs: time0 + 40, to: loosePosition("count-anchor-root"), amount: one,
    });
    const bridge = await inventory.stock.recordHistorical({
      operationId: "bridge", occurredAtEpochMs: time2, reason: "Retain the first explicit prerequisite.",
      assertions: [{ assertionId: "bridge", afterEventId: root.event.eventId,
        assert: (plans) => plans.receive({ occurredAtEpochMs: time0 + 20, to: loosePosition("count-anchor-bridge"), amount: one }) }],
    });
    const bridgeEventId = bridge.event.historicalRepair?.assertions[0]?.event.eventId;
    if (bridgeEventId === undefined) throw new Error("Expected the retained bridge assertion.");
    const repaired = await inventory.stock.recordHistorical({
      operationId: "movement", occurredAtEpochMs: time2, reason: "Retain the movement after both prerequisites.",
      assertions: [{ assertionId: "movement", afterEventId: bridgeEventId, assert: (plans) => {
        if (movement === "receive") return plans.receive({ occurredAtEpochMs: time0 + 25, to: source, amount: one });
        if (movement === "issue") return plans.issue({ occurredAtEpochMs: time0 + 25, from: source, amount: one });
        if (movement === "transfer") {
          return plans.transfer({ occurredAtEpochMs: time0 + 25, from: source, toPlacementNodeId: "count-anchor-destination", amount: one });
        }
        return plans.placement({ occurredAtEpochMs: time0 + 25, nodeId: "count-anchor-source", toParentNodeId: "outside" });
      } }],
    });
    const projection = (await inventory.read.world()).projection;
    for (const cut of [30, 40]) {
      const countId = `count-${cut}`;
      const occurredAtEpochMs = time0 + cut;
      const afterMovement = cut >= 40;
      const observedPosition = movement === "receive" ? (afterMovement ? source : undefined)
        : movement === "transfer" ? (afterMovement ? destination : source)
        : afterMovement ? undefined : source;
      await inventory.counts.start({
        countId, operationId: `${countId}:start`, startedAtEpochMs: occurredAtEpochMs,
        selector: { itemId: "item-a", ...(movement === "placement"
          ? { withinPlacementNodeIds: ["inside"] }
          : { placementNodeIds: ["count-anchor-source", "count-anchor-destination"] }) },
      });
      await inventory.counts.observe({
        countId, operationId: `${countId}:observe`, observedAtEpochMs: occurredAtEpochMs,
        observations: observedPosition === undefined ? [] : [{
          position: { ...observedPosition, itemRevisionId: "item-a-v2" },
          measurements: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("1", "piece") }),
        }],
      });
      const input = { countId, operationId: `${countId}:reconcile`, completedAtEpochMs: time3 };
      const result = await inventory.counts.reconcile(input);
      expect(result.event).toBeUndefined();
      expect(result.count.status).toBe(InventoryCountStatus.Completed);
      expect((await inventory.counts.reconcile(input)).replayed).toBe(true);
    }
    expect((await inventory.read.world()).projection).toEqual(projection);
    expect(repaired.event.historicalRepair?.assertions[0]?.event.occurredAtEpochMs).toBe(time0 + 25);
  });

  it.each([false, true])("replays an anchored serial repair after the corrected receipt (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    const to = { ...loosePosition("store"), serialId: "S" };
    const one = stockAmount("1", "piece");
    const anchor = await inventory.stock.receive({
      operationId: "anchor", occurredAtEpochMs: time1, to: { ...to, placementNodeId: "outside", serialId: "T" }, amount: one,
    });
    const root = await inventory.stock.receive({ operationId: "root", occurredAtEpochMs: time1, to, amount: one });
    await inventory.stock.correct({
      operationId: "omit-root", occurredAtEpochMs: time1, correctsEventId: root.event.eventId,
      reason: "The original serial receipt did not occur.", replaceWith: (plans) => plans.omit(),
    });
    await inventory.stock.recordHistorical({
      operationId: "repair", occurredAtEpochMs: time2, reason: "Record the actual same-time receipt.",
      assertions: [{
        assertionId: "receive-serial", afterEventId: anchor.event.eventId,
        assert: (plans) => plans.receive({ occurredAtEpochMs: time1, to, amount: one }),
      }],
    });
    const selector = { itemId: to.itemId, placementNodeIds: ["store"] };
    const [position] = await inventory.read.positions(selector);
    if (position === undefined) throw new Error("Expected the repaired serial position.");
    await inventory.counts.start({ operationId: "start", countId: "cut", startedAtEpochMs: time1, selector });
    await inventory.counts.observe({
      operationId: "observe", countId: "cut", observedAtEpochMs: time1,
      observations: [{ position: position.key, measurements: position.measurements }],
    });
    const result = await inventory.counts.reconcile({ operationId: "reconcile", countId: "cut", completedAtEpochMs: time2 });
    expect(result.event).toBeUndefined();
    expect((await inventory.read.count("cut"))?.status).toBe(InventoryCountStatus.Completed);
  });

  it("retains correction supersession predecessors in occurrence-time count replay", async () => {
    const inventory = createTestInventory();
    const original = await inventory.stock.receive({
      operationId: "count-correction-root",
      occurredAtEpochMs: time0,
      to: loosePosition("a"),
      amount: stockAmount("10", "piece"),
    });
    await inventory.counts.start({
      countId: "count-correction-cut",
      operationId: "count-correction-cut-start",
      selector: { itemId: "item-a", placementNodeIds: ["a"] },
      startedAtEpochMs: time0,
    });
    await inventory.stock.correct({
      operationId: "count-correction-later-occurrence",
      occurredAtEpochMs: time3,
      correctsEventId: original.event.eventId,
      reason: "First retained correction was recorded with a later occurrence time.",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: time0,
          to: loosePosition("a"),
          amount: stockAmount("7", "piece"),
        }),
    });
    await inventory.stock.correct({
      operationId: "count-correction-earlier-occurrence",
      occurredAtEpochMs: time1,
      correctsEventId: original.event.eventId,
      reason: "Later correction is the final retained meaning at observation time.",
      replaceWith: (plans) =>
        plans.receive({
          occurredAtEpochMs: time0,
          to: loosePosition("a"),
          amount: stockAmount("8", "piece"),
        }),
    });
    const position = (
      await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["a"] })
    )[0];
    if (position === undefined) throw new Error("Expected corrected count position.");
    expect(position.measurements.primary.quantity).toEqual(parseQuantity("8", "piece"));
    await inventory.counts.observe({
      operationId: "count-correction-cut-observe",
      countId: "count-correction-cut",
      observedAtEpochMs: time2,
      observations: [
        { position: position.key, measurements: position.measurements },
      ],
    });

    const reconciled = await inventory.counts.reconcile({
      operationId: "count-correction-cut-reconcile",
      countId: "count-correction-cut",
      completedAtEpochMs: time3,
      reason: "Observed quantity already matches the final correction meaning.",
    });

    expect(reconciled.count.status).toBe(InventoryCountStatus.Completed);
    expect(reconciled.event).toBeUndefined();
  });

  it("replaces one exact bucket through the native lifecycle and replays the complete intent", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "absolute-count-receive-ten",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("10", "piece"),
    });
    const command = {
      countId: "absolute-count-seven",
      operationId: "absolute-count-seven",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      observedMeasurements: {
        primary: {
          axisId: "pieces",
          quantity: parseQuantity("7", "piece"),
        },
        independent: [],
      },
      positionWhenEmpty: {
        itemId: "item-a",
        itemRevisionId: "item-a-v2",
        placementNodeId: "store",
        qualifiedDimensions: [],
      },
      occurredAtEpochMs: time1,
      reason: "Seven pieces were physically present.",
    };

    const replaced = await inventory.counts.replaceAbsolute(command);
    const replayed = await inventory.counts.replaceAbsolute(command);

    expect(replaced.count.status).toBe(InventoryCountStatus.Completed);
    expect(
      replaced.event?.stockEffects[0]?.measurementsDelta.primary.quantity
    ).toEqual(parseQuantity("-3", "piece"));
    expect(replaced.count.selector.lot?.kind).toBe(
      InventoryOptionalIdentityConstraintKind.Absent
    );
    expect(replaced.count.selector.packagingRevision?.kind).toBe(
      InventoryOptionalIdentityConstraintKind.Absent
    );
    expect(replaced.count.selector.qualifiedDimensions).toEqual([
      {
        dimensionId: "grade",
        kind: InventoryOptionalIdentityConstraintKind.Absent,
      },
    ]);
    expect(replayed.replayed).toBe(true);
    await expect(
      inventory.counts.replaceAbsolute({
        ...command,
        observedMeasurements: {
          ...command.observedMeasurements,
          primary: {
            axisId: "pieces",
            quantity: parseQuantity("8", "piece"),
          },
        },
      })
    ).rejects.toThrow("changed intent");
    await expect(
      inventory.stock.receive({
        operationId: command.operationId,
        occurredAtEpochMs: time2,
        to: loosePosition("store"),
        amount: stockAmount("1", "piece"),
      })
    ).rejects.toThrow("changed intent");
    const positions = await inventory.read.positions({
      itemId: "item-a",
      placementNodeIds: ["store"],
    });
    expect(positions[0]?.measurements.primary.quantity.amountMinor).toBe(7);
  });

  it("replays an absolute zero count after the exact bucket disappears", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "absolute-zero-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store", { lotId: "LOT-ZERO" }),
      amount: stockAmount("2", "piece"),
    });
    const command = {
      countId: "absolute-zero",
      operationId: "absolute-zero",
      itemRevisionId: "item-a-v2",
      selector: {
        itemId: "item-a",
        placementNodeIds: ["store"],
        lotIds: ["LOT-ZERO"],
      },
      occurredAtEpochMs: time1,
      reason: "The lot bucket was physically empty.",
    };

    const replaced = await inventory.counts.replaceAbsolute(command);
    const replayed = await inventory.counts.replaceAbsolute(command);

    expect(
      replaced.event?.stockEffects[0]?.measurementsDelta.primary.quantity
        .amountMinor
    ).toBe(-2);
    expect(replayed.replayed).toBe(true);
    expect(
      await inventory.read.positions({
        itemId: "item-a",
        placementNodeIds: ["store"],
        lotIds: ["LOT-ZERO"],
      })
    ).toEqual([]);
  });

  it("resumes the native lifecycle after failure between start and observation", async () => {
    // One-shot flag controlling the simulated crash before the first observation write.
    let shouldFailObservation = true;
    const storage = createInMemoryInventoryDurableStorage({
      // Inject the one-shot observation failure while allowing the resumed attempt through.
      failpoint: ({ stage, timing, operationId }) => {
        if (
          shouldFailObservation &&
          operationId === "absolute-resume:observe" &&
          stage === InventoryStorageWriteStage.Begin &&
          timing === "before"
        ) {
          shouldFailObservation = false;
          throw new Error("simulated observation-stage crash");
        }
      },
    });
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "absolute-resume-receive",
      occurredAtEpochMs: time0,
      to: loosePosition("store"),
      amount: stockAmount("5", "piece"),
    });
    const command = {
      countId: "absolute-resume",
      operationId: "absolute-resume",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["store"] },
      observedMeasurements: {
        primary: {
          axisId: "pieces",
          quantity: parseQuantity("3", "piece"),
        },
        independent: [],
      },
      occurredAtEpochMs: time2,
      reason: "Three pieces were physically present.",
    };

    await expect(inventory.counts.replaceAbsolute(command)).rejects.toThrow(
      "simulated observation-stage crash"
    );
    expect((await inventory.read.count(command.countId))?.status).toBe(
      InventoryCountStatus.Started
    );
    await inventory.stock.issue({
      operationId: "absolute-resume-remove-current-row",
      occurredAtEpochMs: time2,
      from: loosePosition("store"),
      amount: stockAmount("5", "piece"),
    });

    const resumed = await inventory.counts.replaceAbsolute(command);
    const replayed = await inventory.counts.replaceAbsolute(command);
    expect(resumed.count.status).toBe(InventoryCountStatus.Completed);
    expect(resumed.replayed).toBe(false);
    expect(replayed.replayed).toBe(true);
    expect(
      (
        await inventory.read.positions({
          itemId: "item-a",
          placementNodeIds: ["store"],
        })
      )[0]?.measurements.primary.quantity.amountMinor
    ).toBe(3);
  });

  it("rejects an ambiguous absolute-count scope before starting any count", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receiveMany({
      operationId: "absolute-ambiguous-receive",
      occurredAtEpochMs: time0,
      lines: [
        {
          to: loosePosition("store", { lotId: "LOT-A" }),
          amount: stockAmount("1", "piece"),
        },
        {
          to: loosePosition("store", { lotId: "LOT-B" }),
          amount: stockAmount("1", "piece"),
        },
      ],
    });
    const revisionBefore = (await inventory.read.world()).revision;

    await expect(
      inventory.counts.replaceAbsolute({
        countId: "absolute-ambiguous",
        operationId: "absolute-ambiguous",
        itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a", placementNodeIds: ["store"] },
        observedMeasurements: {
          primary: {
            axisId: "pieces",
            quantity: parseQuantity("1", "piece"),
          },
          independent: [],
        },
        positionWhenEmpty: {
          itemId: "item-a",
          itemRevisionId: "item-a-v2",
          placementNodeId: "store",
          qualifiedDimensions: [],
        },
        occurredAtEpochMs: time1,
      })
    ).rejects.toThrow("more than one current stock position");
    expect(await inventory.read.count("absolute-ambiguous")).toBeUndefined();
    expect((await inventory.read.world()).revision).toBe(revisionBefore);
  });

  it("preflights invalid observations before publishing the start stage", async () => {
    const inventory = createTestInventory();
    const revisionBefore = (await inventory.read.world()).revision;

    await expect(
      inventory.counts.replaceAbsolute({
        countId: "absolute-invalid-observation",
        operationId: "absolute-invalid-observation",
        itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a", placementNodeIds: ["empty-store"] },
        observedMeasurements: {
          primary: {
            axisId: "pieces",
            quantity: parseQuantity("0", "piece"),
          },
          independent: [],
        },
        positionWhenEmpty: {
          itemId: "item-a",
          itemRevisionId: "item-a-v2",
          placementNodeId: "empty-store",
          qualifiedDimensions: [],
        },
        occurredAtEpochMs: time1,
      })
    ).rejects.toThrow("Omit zero count observation rows");
    expect(
      await inventory.read.count("absolute-invalid-observation")
    ).toBeUndefined();
    expect((await inventory.read.world()).revision).toBe(revisionBefore);
  });

  it("reconciles counts with overlapping and disjoint subtree roots in one prepass", async () => {
    const inventory = createTestInventory();
    const depth = 600;
    const roots: string[] = [];
    for (let index = 0; index < depth; index += 1) {
      const nodeId = `chain-${index}`;
      roots.push(nodeId);
      if (index > 0) {
        await inventory.placement.move({
          operationId: `link-chain-${index}`,
          occurredAtEpochMs: time0,
          nodeId,
          into: `chain-${index - 1}`,
        });
      }
    }
    await inventory.placement.move({
      operationId: "link-disjoint",
      occurredAtEpochMs: time0,
      nodeId: "disjoint-child",
      into: "disjoint-root",
    });
    await inventory.stock.receiveMany({
      operationId: "receive-overlapping-subtrees",
      occurredAtEpochMs: time0,
      lines: [
        { to: loosePosition(`chain-${depth - 1}`), amount: stockAmount("2", "piece") },
        { to: loosePosition("disjoint-child"), amount: stockAmount("3", "piece") },
        { to: loosePosition("outside"), amount: stockAmount("5", "piece") },
      ],
    });
    const selector = {
      itemId: "item-a",
      withinPlacementNodeIds: [...roots, "disjoint-root", "chain-0"],
    };
    const count = await inventory.counts.start({
      countId: "overlapping-roots-count",
      operationId: "start-overlapping-roots-count",
      selector,
      startedAtEpochMs: time1,
    });
    await inventory.counts.observe({
      countId: count.count.countId,
      operationId: "observe-overlapping-roots-count",
      observedAtEpochMs: time1,
      observations: [
        {
          position: { ...loosePosition(`chain-${depth - 1}`), itemRevisionId: "item-a-v2" },
          measurements: { primary: { axisId: "pieces", quantity: parseQuantity("2", "piece") }, independent: [] },
        },
        {
          position: { ...loosePosition("disjoint-child"), itemRevisionId: "item-a-v2" },
          measurements: { primary: { axisId: "pieces", quantity: parseQuantity("2", "piece") }, independent: [] },
        },
      ],
    });
    const reconciled = await inventory.counts.reconcile({
      countId: count.count.countId,
      operationId: "reconcile-overlapping-roots-count",
      completedAtEpochMs: time2,
    });
    expect(reconciled.event?.stockEffects).toMatchObject([
      {
        position: loosePosition("disjoint-child"),
        measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } },
      },
    ]);
  }, 15_000);

  it("excludes unrelated sibling-subtree placement cycles during scoped count prepass", async () => {
    const inventory = createTestInventory();
    await inventory.placement.move({
      operationId: "sibling-move-a-w",
      occurredAtEpochMs: time0,
      nodeId: "A",
      into: "W",
    });
    await inventory.placement.move({
      operationId: "sibling-move-s-w",
      occurredAtEpochMs: time0,
      nodeId: "S",
      into: "W",
    });
    await inventory.placement.move({
      operationId: "sibling-move-x-s",
      occurredAtEpochMs: time0,
      nodeId: "X",
      into: "S",
    });
    await inventory.placement.move({
      operationId: "sibling-move-b-x",
      occurredAtEpochMs: time0,
      nodeId: "B",
      into: "X",
    });
    await inventory.stock.receive({
      operationId: "sibling-stock-a",
      occurredAtEpochMs: time0,
      to: loosePosition("A"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.placement.unplace({
      operationId: "sibling-unplace-b",
      occurredAtEpochMs: time2,
      nodeId: "B",
    });
    await inventory.placement.moveContents({
      operationId: "sibling-move-contents-s-b",
      occurredAtEpochMs: time1,
      nodeId: "S",
      into: "B",
    });
    await inventory.counts.start({
      countId: "sibling-scoped-count",
      operationId: "sibling-scoped-count-start",
      startedAtEpochMs: time1,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["A"] },
    });
    await inventory.counts.observe({
      countId: "sibling-scoped-count",
      operationId: "sibling-scoped-count-observe",
      observedAtEpochMs: time1,
      observations: [
        {
          position: { ...loosePosition("A"), itemRevisionId: "item-a-v2" },
          measurements: {
            primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
            independent: [],
          },
        },
      ],
    });
    const reconciled = await inventory.counts.reconcile({
      countId: "sibling-scoped-count",
      operationId: "sibling-scoped-count-reconcile",
      completedAtEpochMs: time1 + 1,
    });
    expect(reconciled.event).toBeUndefined();
  });

  it("excludes former-descendant cycles entered after stock moves out of the counted root", async () => {
    const inventory = createTestInventory();
    await inventory.placement.move({
      operationId: "former-move-x-r",
      occurredAtEpochMs: time0,
      nodeId: "X",
      into: "R",
    });
    await inventory.placement.move({
      operationId: "former-move-x-s",
      occurredAtEpochMs: time0 + 1,
      nodeId: "X",
      into: "S",
    });
    await inventory.placement.move({
      operationId: "former-move-b-x",
      occurredAtEpochMs: time0 + 2,
      nodeId: "B",
      into: "X",
    });
    await inventory.stock.receive({
      operationId: "former-stock-r",
      occurredAtEpochMs: time0,
      to: loosePosition("R"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.placement.unplace({
      operationId: "former-unplace-b",
      occurredAtEpochMs: time3,
      nodeId: "B",
    });
    await inventory.placement.moveContents({
      operationId: "former-move-contents-s-b",
      occurredAtEpochMs: time1,
      nodeId: "S",
      into: "B",
    });
    await inventory.counts.start({
      countId: "former-descendant-count",
      operationId: "former-descendant-count-start",
      startedAtEpochMs: time1,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["R"] },
    });
    await inventory.counts.observe({
      countId: "former-descendant-count",
      operationId: "former-descendant-count-observe",
      observedAtEpochMs: time1,
      observations: [
        {
          position: { ...loosePosition("R"), itemRevisionId: "item-a-v2" },
          measurements: {
            primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
            independent: [],
          },
        },
      ],
    });
    const reconciled = await inventory.counts.reconcile({
      countId: "former-descendant-count",
      operationId: "former-descendant-count-reconcile",
      completedAtEpochMs: time1 + 1,
    });
    expect(reconciled.event).toBeUndefined();
  });

  it("excludes cycles involving destinations entered only when leaving a counted root", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "fd-dest-stock-r",
      occurredAtEpochMs: time0,
      to: loosePosition("R"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.placement.move({
      operationId: "fd-dest-x-r",
      occurredAtEpochMs: time0 + 1,
      nodeId: "X",
      into: "R",
    });
    await inventory.placement.move({
      operationId: "fd-dest-x-s",
      occurredAtEpochMs: time0 + 2,
      nodeId: "X",
      into: "S",
    });
    await inventory.placement.unplace({
      operationId: "fd-dest-unplace-x",
      occurredAtEpochMs: time3,
      nodeId: "X",
    });
    await inventory.placement.move({
      operationId: "fd-dest-s-x-backdated",
      occurredAtEpochMs: time1,
      nodeId: "S",
      into: "X",
    });
    await inventory.counts.start({
      countId: "fd-dest-count",
      operationId: "fd-dest-start",
      startedAtEpochMs: time1,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["R"] },
    });
    await inventory.counts.observe({
      countId: "fd-dest-count",
      operationId: "fd-dest-observe",
      observedAtEpochMs: time1,
      observations: [
        {
          position: { ...loosePosition("R"), itemRevisionId: "item-a-v2" },
          measurements: {
            primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
            independent: [],
          },
        },
      ],
    });
    const reconciled = await inventory.counts.reconcile({
      countId: "fd-dest-count",
      operationId: "fd-dest-reconcile",
      completedAtEpochMs: time1 + 1,
    });
    expect(reconciled.event).toBeUndefined();
  });

  it.each([false, true])("excludes former ancestor cycles but retains current ones (shared roots=%s)", async (sharedRoots) => {
    /** The rejection control keeps at least one selected root beneath S and therefore inside its ancestor cycle. */
    const runScenario = async (retainRootUnderS: boolean) => {
      const inventory = createTestInventory();
      await inventory.stock.receive({
        operationId: "fra-stock-r",
        occurredAtEpochMs: time0,
        to: loosePosition("R"),
        amount: stockAmount("1", "piece"),
      });
      await inventory.placement.move({
        operationId: "fra-r-s",
        occurredAtEpochMs: time0 + 1,
        nodeId: "R",
        into: "S",
      });
      if (sharedRoots) {
        await inventory.placement.move({
          operationId: "fra-nested-root", occurredAtEpochMs: time0 + 1, nodeId: "R-child", into: "R",
        });
        await inventory.placement.move({
          operationId: "fra-other-root", occurredAtEpochMs: time0 + 1, nodeId: "R2", into: "S",
        });
      }
      if (!retainRootUnderS || sharedRoots) {
        await inventory.placement.move({
          operationId: "fra-r-t",
          occurredAtEpochMs: time0 + 2,
          nodeId: "R",
          into: "T",
        });
      }
      if (sharedRoots && !retainRootUnderS) {
        await inventory.placement.move({
          operationId: "fra-last-root-leaves", occurredAtEpochMs: time0 + 2, nodeId: "R2", into: "T",
        });
      }
      await inventory.placement.move({
        operationId: "fra-x-s",
        occurredAtEpochMs: time0 + 3,
        nodeId: "X",
        into: "S",
      });
      await inventory.placement.unplace({
        operationId: "fra-unplace-x",
        occurredAtEpochMs: time3,
        nodeId: "X",
      });
      await inventory.placement.move({
        operationId: "fra-s-x-backdated",
        occurredAtEpochMs: time1,
        nodeId: "S",
        into: "X",
      });
      await inventory.counts.start({
        countId: "fra-count",
        operationId: "fra-start",
        startedAtEpochMs: time1,
        selector: { itemId: "item-a", withinPlacementNodeIds: sharedRoots ? ["R", "R-child", "R2"] : ["R"] },
      });
      await inventory.counts.observe({
        countId: "fra-count",
        operationId: "fra-observe",
        observedAtEpochMs: time1,
        observations: [
          {
            position: { ...loosePosition("R"), itemRevisionId: "item-a-v2" },
            measurements: {
              primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
              independent: [],
            },
          },
        ],
      });
      return inventory.counts.reconcile({
        countId: "fra-count",
        operationId: "fra-reconcile",
        completedAtEpochMs: time1 + 1,
      });
    };

    expect((await runScenario(false)).event).toBeUndefined();
    await expect(runScenario(true)).rejects.toThrow(/cycle/iu);
  });

  it.each([false, true])("restores outside ancestor links when a count root returns (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    for (const [operationId, offset, nodeId, into] of [
      ["initial-Y", 10, "Y", "X"], ["initial-R", 11, "R", "Y"],
      ["leave-R", 20, "R", undefined], ["detach-Y", 50, "Y", undefined],
      ["outside-X", 30, "X", "Y"], ["outside-Y", 40, "Y", "Z"], ["return-R", 45, "R", "X"],
    ] as const) {
      const move = { operationId, occurredAtEpochMs: time0 + offset, nodeId };
      if (into === undefined) await inventory.placement.unplace(move);
      else await inventory.placement.move({ ...move, into });
    }
    const position = { ...loosePosition("R"), itemRevisionId: "item-a-v2" };
    const one = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "root-stock", occurredAtEpochMs: time0 + 44, to: position, amount: one });
    await inventory.counts.start({
      countId: "return-count", operationId: "start-return-count", startedAtEpochMs: time0 + 44,
      selector: { itemId: position.itemId, withinPlacementNodeIds: ["Z"] },
    });
    await inventory.counts.observe({
      countId: "return-count", operationId: "observe-return-count", observedAtEpochMs: time0 + 45,
      observations: [{
        position, measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
      }],
    });
    await inventory.placement.move({
      operationId: "leave-after-count-cut", occurredAtEpochMs: time0 + 46, nodeId: "R", into: "T",
    });
    expect(await inventory.read.placementAncestry("R")).toEqual(["R", "T"]);
    const result = await inventory.counts.reconcile({
      countId: "return-count", operationId: "reconcile-return-count", completedAtEpochMs: time0 + 47,
    });
    expect(result.event).toBeUndefined();
    expect(result.count.status).toBe(InventoryCountStatus.Completed);
    expect(await inventory.read.placementAncestry("R")).toEqual(["R", "T"]);
  });

  it("preserves exact embodied carrier counts across direct, structured, and detach/reattach routes", async () => {
    const cartItem = defineScalarInventoryItem({
      itemId: "carrier-item",
      revisionId: "carrier-item-v1",
      unit: "piece",
      axisId: "pieces",
      tracking: {
        lot: InventoryTrackingRequirement.Optional,
        serial: InventoryTrackingRequirement.Optional,
      },
    });
    const payloadItem = defineScalarInventoryItem({
      itemId: "payload-item",
      revisionId: "payload-item-v1",
      unit: "piece",
      axisId: "pieces",
      tracking: {
        lot: InventoryTrackingRequirement.Optional,
        serial: InventoryTrackingRequirement.Forbidden,
      },
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [cartItem, payloadItem],
      activeItemRevisionIds: {
        [cartItem.itemId]: cartItem.revisionId,
        [payloadItem.itemId]: payloadItem.revisionId,
      },
    });
    const modes = ["direct", "structured", "detach-reattach"] as const;
    const directions = [["A", "Z"], ["Z", "A"]] as const;
    for (const canonical of [false, true]) {
      for (const mode of modes) {
        for (const [origin, dest] of directions) {
          for (const childBefore of [true, false]) {
            const backing = createInMemoryInventoryDurableStorage();
            const storage = canonical
              ? canonicalForwardingStorage(backing)
              : backing;
            const inventory = createInventoryOnce({
              catalog,
              storage,
              deficitPolicy: InventoryDeficitPolicy.Reject,
              clock: { nowEpochMs: () => time3 },
            });
            const cartId = "CART";
            const destPos = { itemId: payloadItem.itemId, placementNodeId: dest };
            const cartChildPos = { itemId: payloadItem.itemId, placementNodeId: cartId };
            await inventory.stock.receive({
              operationId: "matrix-root-stock",
              occurredAtEpochMs: time0,
              to: destPos,
              amount: stockAmount("1", "piece"),
            });
            await inventory.stock.receive({
              operationId: "matrix-cart-stock",
              occurredAtEpochMs: time0,
              to: { itemId: cartItem.itemId, placementNodeId: origin },
              amount: stockAmount("1", "piece"),
            });
            await inventory.stock.individualize({
              operationId: "matrix-cart-embody",
              occurredAtEpochMs: time0 + 1,
              from: { itemId: cartItem.itemId, placementNodeId: origin },
              amount: stockAmount("1", "piece"),
              serialId: cartId,
              asPlacementNode: { category: "cart", acceptsPlacement: true },
            });
            const cartPos = { itemId: cartItem.itemId, placementNodeId: origin, serialId: cartId };
            if (childBefore) {
              await inventory.stock.receive({
                operationId: "matrix-child-before",
                occurredAtEpochMs: time0 + 2,
                to: cartChildPos,
                amount: stockAmount("1", "piece"),
              });
            }
            if (mode === "direct") {
              await inventory.stock.transfer({
                operationId: "matrix-direct-move",
                occurredAtEpochMs: time1,
                from: cartPos,
                toPlacementNodeId: dest,
                amount: stockAmount("1", "piece"),
              });
            } else if (mode === "structured") {
              await inventory.transfers.prepare({
                operationId: "matrix-structured-prepare",
                occurredAtEpochMs: time1,
                transferId: "matrix-tx",
                transitPlacementNodeId: "transit",
                destinationPlacementNodeId: dest,
                lines: [{ lineId: "cart", from: cartPos, amount: stockAmount("1", "piece") }],
              });
              await inventory.transfers.dispatch({
                operationId: "matrix-structured-dispatch",
                occurredAtEpochMs: time1 + 1,
                transferId: "matrix-tx",
              });
              await inventory.transfers.receive({
                operationId: "matrix-structured-receive",
                occurredAtEpochMs: time1 + 2,
                transferId: "matrix-tx",
              });
            } else {
              const detached = await inventory.stock.detach({
                operationId: "matrix-detach",
                occurredAtEpochMs: time1,
                from: cartPos,
                amount: stockAmount("1", "piece"),
              });
              const detachedCartPos = detached.event.stockEffects.find(
                /** Locate the detached carrier position. */
                (effect) => effect.position.whereaboutsId !== undefined,
              )?.position;
              if (detachedCartPos === undefined) throw new Error("Expected detached carrier position.");
              await inventory.stock.place({
                operationId: "matrix-reattach",
                occurredAtEpochMs: time1 + 1,
                from: detachedCartPos,
                into: dest,
                amount: stockAmount("1", "piece"),
              });
            }
            if (!childBefore) {
              await inventory.stock.receive({
                operationId: "matrix-child-after",
                occurredAtEpochMs: time1 + 3,
                to: cartChildPos,
                amount: stockAmount("1", "piece"),
              });
            }
            await inventory.counts.start({
              countId: "matrix-count",
              operationId: "matrix-count-start",
              startedAtEpochMs: time2,
              selector: { itemId: payloadItem.itemId, withinPlacementNodeIds: [dest] },
            });
            await inventory.counts.observe({
              countId: "matrix-count",
              operationId: "matrix-count-observe",
              observedAtEpochMs: time2,
              observations: [
                {
                  position: { ...destPos, itemRevisionId: payloadItem.revisionId },
                  measurements: {
                    primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
                    independent: [],
                  },
                },
                {
                  position: { ...cartChildPos, itemRevisionId: payloadItem.revisionId },
                  measurements: {
                    primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
                    independent: [],
                  },
                },
              ],
            });
            const reconciled = await inventory.counts.reconcile({
              countId: "matrix-count",
              operationId: "matrix-count-reconcile",
              completedAtEpochMs: time2 + 1,
            });
            expect(reconciled.event).toBeUndefined();
            const livePayload = await inventory.read.positions({
              itemId: payloadItem.itemId,
              withinPlacementNodeIds: [dest],
            });
            expect(livePayload).toHaveLength(2);
          }
        }
      }
    }
  });

  it.each([false, true].flatMap((canonical) => [false, true].map((nestedRoot) => ({ canonical, nestedRoot }))))(
    "restores missing descendants of a retained incoming child (canonical=$canonical, nestedRoot=$nestedRoot)", async ({ canonical, nestedRoot }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const catalog = createTabletCatalog();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog);
      await inventory.stock.receive({ operationId: "seed-child", occurredAtEpochMs: time0,
        to: loosePosition("Y"), amount: stockAmount("1", "piece") });
      const moves = [{ nodeId: "V", into: "R" }, { nodeId: "V", into: "outside" }, { nodeId: "Y", into: "U" },
        ...(nestedRoot ? [{ nodeId: "K", into: "U" }] : []), { nodeId: "U", into: "V" }, { nodeId: "V", into: "R" }];
      for (const [index, move] of moves.entries()) await inventory.placement.move({
        operationId: `move-${index}`, occurredAtEpochMs: time0 + index + 1, ...move });
      const selector = { itemId: "item-a", withinPlacementNodeIds: nestedRoot ? ["R", "K"] : ["R"] };
      const measurements = { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] };
      expect((await inventory.read.positions(selector)).map(({ key, measurements: actual }) => ({ node: key.placementNodeId, measurements: actual })))
        .toEqual([{ node: "Y", measurements }]);
      await inventory.counts.start({ operationId: "start", countId: "nested-root", selector, startedAtEpochMs: time1 });
      await inventory.counts.observe({ operationId: "observe", countId: "nested-root", observedAtEpochMs: time1,
        observations: [{ position: { ...loosePosition("Y"), itemRevisionId: catalog.activeItem("item-a").revisionId }, measurements }] });
      const command = { operationId: "reconcile", countId: "nested-root", completedAtEpochMs: time2 };
      const result = await inventory.counts.reconcile(command);
      expect(result.event).toBeUndefined();
      expect((await inventory.counts.reconcile(command)).receipt).toEqual(result.receipt);
    });

  it.each([false, true].flatMap((canonical) => [false, true].map((changedOutside) => ({ canonical, changedOutside }))))(
    "reuses retained subtree links while preserving outside changes (canonical=$canonical, changed=$changedOutside)", async ({ canonical, changedOutside }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const catalog = createTabletCatalog();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog);
      const crate = "return-crate", root = "return-root";
      for (let index = 0; index < 120; index += 1) await inventory.placement.move({
        operationId: `child-${index}`, occurredAtEpochMs: time0, nodeId: `return-child-${index}`, into: crate,
      });
      await inventory.stock.receive({ operationId: "seed", occurredAtEpochMs: time0,
        to: loosePosition("return-child-0"), amount: stockAmount("1", "piece") });
      for (let index = 0; index <= 30; index += 1) {
        await inventory.placement.move({ operationId: `cross-${index}`, occurredAtEpochMs: time0 + index + 1,
          nodeId: crate, into: index % 2 === 0 ? root : "return-outside" });
        if (changedOutside && index === 1) await inventory.placement.move({ operationId: "child-away", occurredAtEpochMs: time0 + 2,
          nodeId: "return-child-0", into: "return-other" });
        if (changedOutside && index === 3) {
          await inventory.placement.move({ operationId: "child-back", occurredAtEpochMs: time0 + 4,
            nodeId: "return-child-0", into: crate });
          await inventory.placement.move({ operationId: "new-descendant", occurredAtEpochMs: time0 + 4,
            nodeId: "return-new", into: "return-child-10" });
          await inventory.stock.receive({ operationId: "new-stock", occurredAtEpochMs: time0 + 4,
            to: loosePosition("return-new"), amount: stockAmount("2", "piece") });
        }
      }
      const selector = { itemId: "item-a", withinPlacementNodeIds: [root] };
      const rows = await inventory.read.positions(selector);
      const expected = [
        { placementNodeId: "return-child-0", amount: "1" },
        ...(changedOutside ? [{ placementNodeId: "return-new", amount: "2" }] : []),
      ].map(({ placementNodeId, amount }) => ({
        position: { itemId: "item-a", itemRevisionId: catalog.activeItem("item-a").revisionId, placementNodeId },
        measurements: inventoryMeasurementVector({
          axisId: "pieces", quantity: parseQuantity(amount, "piece"),
        }),
      }));
      expect(rows).toHaveLength(expected.length);
      expect(rows.map(({ key, measurements }) => ({ position: key, measurements })))
        .toEqual(expect.arrayContaining(expected));
      await inventory.counts.start({ operationId: "start", countId: "cut", selector, startedAtEpochMs: time1 });
      await inventory.counts.observe({ operationId: "observe", countId: "cut", observedAtEpochMs: time1,
        observations: expected });
      expect((await inventory.counts.reconcile({ operationId: "reconcile", countId: "cut", completedAtEpochMs: time2 })).event).toBeUndefined();
    });

  it.each([false, true])("preserves counted path caches across disjoint subtree moves (canonical=%s)", async (canonical) => {
    const root = "cache-counted-root";
    const chainPrefix = "cache-counted-chain-";
    // The control exercises counted paths; native selected history must omit disconnected branches.
    const controlBacking = createInMemoryInventoryDurableStorage();
    const control = createTestInventory(canonical ? canonicalForwardingStorage(controlBacking) : controlBacking);
    const controlChild = chainPrefix + "control";
    await control.placement.move({ operationId: "probe-inside", occurredAtEpochMs: time0, nodeId: controlChild, into: root });
    await control.placement.move({ operationId: "probe-outside", occurredAtEpochMs: time0,
      nodeId: "cache-outside-control", into: "cache-outside-home" });
    await control.stock.receive({ operationId: "probe-stock", occurredAtEpochMs: time0,
      to: loosePosition(controlChild), amount: stockAmount("1", "piece") });
    await control.counts.start({ operationId: "probe-start", countId: "probe-count", startedAtEpochMs: time1,
      selector: { itemId: "item-a", withinPlacementNodeIds: [root] } });
    await control.counts.observe({ operationId: "probe-observe", countId: "probe-count", observedAtEpochMs: time1,
      observations: [{ position: { ...loosePosition(controlChild), itemRevisionId: "item-a-v2" },
        measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] } }] });
    for (const movingInside of [false, true]) {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const depth = 160;
      const moveCount = 81;
      const chain = Array.from({ length: depth }, (_, index) => chainPrefix + index);
      for (const [index, nodeId] of chain.entries()) {
        await inventory.placement.move({
          operationId: "cache-chain-" + index, occurredAtEpochMs: time0 + index,
          nodeId, into: index === 0 ? root : chainPrefix + (index - 1),
        });
      }
      const deep = chainPrefix + (depth - 1);
      await inventory.stock.receiveMany({
        operationId: "cache-seed", occurredAtEpochMs: time0 + depth,
        lines: [root, deep].map((nodeId) => ({ to: loosePosition(nodeId), amount: stockAmount("1", "piece") })),
      });
      for (let index = 0; index < (movingInside ? 1 : depth); index += 1) {
        await inventory.placement.move({
          operationId: "cache-outside-child-" + index, occurredAtEpochMs: time0 + depth + 1,
          nodeId: "cache-outside-child-" + index,
          into: index === 0 ? "cache-outside" : "cache-outside-child-" + (index - 1),
        });
      }
      for (let index = 0; index < moveCount; index += 1) {
        await inventory.placement.move({
          operationId: "cache-move-" + index, occurredAtEpochMs: time0 + depth + 2 + index * 2,
          nodeId: movingInside ? chainPrefix + "0" : "cache-outside",
          into: movingInside ? (index % 2 === 0 ? "cache-away" : root) : (index % 2 === 0 ? "cache-away-a" : "cache-away-b"),
        });
        await inventory.placement.move({
          operationId: "cache-leaf-" + index, occurredAtEpochMs: time0 + depth + 3 + index * 2,
          nodeId: "cache-leaf-" + index, into: deep,
        });
      }
      await inventory.counts.start({
        countId: "cache-count", operationId: "cache-start", startedAtEpochMs: time1,
        selector: { itemId: "item-a", withinPlacementNodeIds: [root] },
      });
      await inventory.counts.observe({
        countId: "cache-count", operationId: "cache-observe", observedAtEpochMs: time1,
        observations: (movingInside ? [root] : [root, deep]).map((nodeId) => ({
          position: { ...loosePosition(nodeId), itemRevisionId: "item-a-v2" },
          measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
        })),
      });
      // Isolate lookups in the single counted-root set from the projector's separate graph validation.
      let rootPathChecks = 0;
      let outsideBranchChecks = 0;
      const originalHas = Set.prototype.has;
      const membershipProbe = vi.spyOn(Set.prototype, "has").mockImplementation(
        function<T>(this: Set<T>, key: T): boolean {
          if (typeof key === "string" && key.startsWith(chainPrefix) && this.size === 1 && originalHas.call(this, root)) rootPathChecks += 1;
          if (typeof key === "string" && key.startsWith("cache-outside")) outsideBranchChecks += 1;
          return originalHas.call(this, key);
        }
      );
      try {
        if (!movingInside) {
          const positiveControl = await control.counts.reconcile({
            countId: "probe-count", operationId: "probe-reconcile", completedAtEpochMs: time2,
          });
          expect(positiveControl.event).toBeUndefined();
          expect(rootPathChecks).toBeGreaterThan(0);
          if (canonical) expect(outsideBranchChecks).toBeGreaterThan(0);
          else expect(outsideBranchChecks).toBe(0);
          rootPathChecks = 0;
          outsideBranchChecks = 0;
        }
        const result = await inventory.counts.reconcile({
          countId: "cache-count", operationId: "cache-reconcile", completedAtEpochMs: time2,
        });
        expect(result.event).toBeUndefined();
      } finally {
        membershipProbe.mockRestore();
      }
      if (!movingInside) {
        expect(rootPathChecks).toBeLessThan((depth + moveCount) * 12);
        if (canonical) expect(outsideBranchChecks).toBeLessThan((depth + moveCount) * 12);
        else expect(outsideBranchChecks).toBe(0);
      }
    }
  });

  it.each([false, true])("reconciles many counted roots across placement moves (moving roots=%s)", async (movingRoots) => {
    const inventory = createTestInventory();
    const rootPrefix = "scale-root-";
    const roots = Array.from({ length: 2401 }, (_, index) => `${rootPrefix}${index}`);
    const moveCount = 600;
    await inventory.stock.receive({
      operationId: "scale-roots-seed",
      occurredAtEpochMs: time0,
      to: loosePosition(rootPrefix + "0"),
      amount: stockAmount("1", "piece"),
    });
    for (const [index, rootId] of roots.slice(0, moveCount).entries()) {
      await inventory.placement.move({
        operationId: `scale-disjoint-move-${index}`,
        occurredAtEpochMs: time0 + index + 1,
        nodeId: movingRoots ? rootId : `disjoint-node-${index}`,
        into: `disjoint-parent-${index}`,
      });
    }
    await inventory.counts.start({
      countId: "scale-roots-count",
      operationId: "scale-roots-start",
      startedAtEpochMs: time1,
      selector: { itemId: "item-a", withinPlacementNodeIds: roots },
    });
    await inventory.counts.observe({
      countId: "scale-roots-count",
      operationId: "scale-roots-observe",
      observedAtEpochMs: time1,
      observations: [
        {
          position: { ...loosePosition(rootPrefix + "0"), itemRevisionId: "item-a-v2" },
          measurements: {
            primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
            independent: [],
          },
        },
      ],
    });
    // Measure selected-root membership work during real reconciliation, independently of wall time.
    // Rebuilding all root paths after each selected-root move exceeds this linear work bound.
    let rootMembershipChecks = 0;
    let rootMapReads = 0;
    const originalGet = Map.prototype.get;
    // Include parent-edge lookups: an ancestry walk can repeat without visiting a root Set.
    const parentReadProbe = vi.spyOn(Map.prototype, "get").mockImplementation(
      function<K, V>(this: Map<K, V>, key: K): V | undefined {
        if (typeof key === "string" && key.startsWith(rootPrefix)) rootMapReads += 1;
        return originalGet.call(this, key);
      }
    );
    const originalHas = Set.prototype.has;
    const membershipProbe = vi.spyOn(Set.prototype, "has").mockImplementation(
      function<T>(this: Set<T>, key: T): boolean {
        if (typeof key === "string" && key.startsWith(rootPrefix)) rootMembershipChecks += 1;
        return originalHas.call(this, key);
      }
    );
    try {
      const reconciled = await inventory.counts.reconcile({
        countId: "scale-roots-count",
        operationId: "scale-roots-reconcile",
        completedAtEpochMs: time1 + 1,
      });
      expect(reconciled.event).toBeUndefined();
    } finally {
      membershipProbe.mockRestore();
      parentReadProbe.mockRestore();
    }
    expect(rootMembershipChecks).toBeGreaterThan(0);
    expect(rootMembershipChecks).toBeLessThan(roots.length * 4 + moveCount * 12);
    expect(rootMapReads).toBeGreaterThan(0);
    expect(rootMapReads).toBeLessThan(roots.length * 12 + moveCount * 20);
  });

  it("retains unplacement of a node whose former parent later re-enters the counted subtree", async () => {
    const inventory = createTestInventory();
    await inventory.placement.move({
      operationId: "reenter-x-r-1",
      occurredAtEpochMs: time0,
      nodeId: "X",
      into: "R",
    });
    await inventory.placement.move({
      operationId: "reenter-y-x",
      occurredAtEpochMs: time0 + 1,
      nodeId: "Y",
      into: "X",
    });
    await inventory.stock.receive({
      operationId: "reenter-stock-y",
      occurredAtEpochMs: time0 + 2,
      to: loosePosition("Y"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.placement.move({
      operationId: "reenter-x-outside",
      occurredAtEpochMs: time0 + 3,
      nodeId: "X",
      into: "OUTSIDE",
    });
    await inventory.placement.unplace({
      operationId: "reenter-unplace-y",
      occurredAtEpochMs: time0 + 4,
      nodeId: "Y",
    });
    await inventory.placement.move({
      operationId: "reenter-x-r-2",
      occurredAtEpochMs: time0 + 5,
      nodeId: "X",
      into: "R",
    });

    await inventory.counts.start({
      countId: "reenter-count",
      operationId: "reenter-start",
      startedAtEpochMs: time1,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["R"] },
    });
    await inventory.counts.observe({
      countId: "reenter-count",
      operationId: "reenter-observe",
      observedAtEpochMs: time1,
      observations: [],
    });
    const reconciled = await inventory.counts.reconcile({
      countId: "reenter-count",
      operationId: "reenter-reconcile",
      completedAtEpochMs: time1 + 1,
    });
    expect(reconciled.event).toBeUndefined();
  });

  it("detaches a child reparented to an outside node before its former parent returns without pulling outside cycles", async () => {
    // Reparenting Y outside to OUTSIDE_2 before X returns to R must keep Y outside R.
    const inventory = createTestInventory();
    await inventory.placement.move({
      operationId: "reparent-x-r-1",
      occurredAtEpochMs: time0,
      nodeId: "X",
      into: "R",
    });
    await inventory.placement.move({
      operationId: "reparent-y-x",
      occurredAtEpochMs: time0 + 1,
      nodeId: "Y",
      into: "X",
    });
    await inventory.stock.receive({
      operationId: "reparent-stock-y",
      occurredAtEpochMs: time0 + 2,
      to: loosePosition("Y"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.placement.move({
      operationId: "reparent-x-out1",
      occurredAtEpochMs: time0 + 3,
      nodeId: "X",
      into: "OUTSIDE_1",
    });
    await inventory.placement.move({
      operationId: "reparent-y-out2",
      occurredAtEpochMs: time0 + 4,
      nodeId: "Y",
      into: "OUTSIDE_2",
    });
    await inventory.placement.move({
      operationId: "reparent-x-r-2",
      occurredAtEpochMs: time0 + 5,
      nodeId: "X",
      into: "R",
    });

    await inventory.counts.start({
      countId: "reparent-empty-count",
      operationId: "reparent-empty-start",
      startedAtEpochMs: time1,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["R"] },
    });
    await inventory.counts.observe({
      countId: "reparent-empty-count",
      operationId: "reparent-empty-observe",
      observedAtEpochMs: time1,
      observations: [],
    });
    const emptyCount = await inventory.counts.reconcile({
      countId: "reparent-empty-count",
      operationId: "reparent-empty-reconcile",
      completedAtEpochMs: time1 + 1,
    });
    expect(emptyCount.event).toBeUndefined();
    const liveAtY = await inventory.read.positions({
      itemId: "item-a",
      withinPlacementNodeIds: ["OUTSIDE_2"],
    });
    expect(liveAtY).toHaveLength(1);

    // Moving OUTSIDE_2 itself into R later must still bring Y under R.
    await inventory.placement.move({
      operationId: "reparent-out2-r",
      occurredAtEpochMs: time2,
      nodeId: "OUTSIDE_2",
      into: "R",
    });
    await inventory.counts.start({
      countId: "reparent-entered-count",
      operationId: "reparent-entered-start",
      startedAtEpochMs: time2 + 1,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["R"] },
    });
    await inventory.counts.observe({
      countId: "reparent-entered-count",
      operationId: "reparent-entered-observe",
      observedAtEpochMs: time2 + 1,
      observations: [
        {
          position: { ...loosePosition("Y"), itemRevisionId: "item-a-v2" },
          measurements: {
            primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
            independent: [],
          },
        },
      ],
    });
    const enteredCount = await inventory.counts.reconcile({
      countId: "reparent-entered-count",
      operationId: "reparent-entered-reconcile",
      completedAtEpochMs: time2 + 2,
    });
    expect(enteredCount.event).toBeUndefined();

    // Two nodes that both left R cannot introduce an outside backdated cycle into a count under R.
    const cycleInventory = createTestInventory();
    await cycleInventory.placement.move({
      operationId: "leaving-x-r",
      occurredAtEpochMs: time0,
      nodeId: "X",
      into: "R",
    });
    await cycleInventory.placement.move({
      operationId: "leaving-y-r",
      occurredAtEpochMs: time0 + 1,
      nodeId: "Y",
      into: "R",
    });
    await cycleInventory.placement.move({
      operationId: "leaving-x-o1",
      occurredAtEpochMs: time0 + 2,
      nodeId: "X",
      into: "OUTSIDE_1",
    });
    await cycleInventory.placement.move({
      operationId: "leaving-y-o2",
      occurredAtEpochMs: time0 + 3,
      nodeId: "Y",
      into: "OUTSIDE_2",
    });
    await cycleInventory.placement.move({
      operationId: "leaving-y-x-back",
      occurredAtEpochMs: time1,
      nodeId: "Y",
      into: "X",
    });
    await cycleInventory.placement.unplace({
      operationId: "leaving-unplace-y",
      occurredAtEpochMs: time3,
      nodeId: "Y",
    });
    await cycleInventory.placement.move({
      operationId: "leaving-x-y-back",
      occurredAtEpochMs: time1 + 1,
      nodeId: "X",
      into: "Y",
    });
    await cycleInventory.counts.start({
      countId: "leaving-cycle-count",
      operationId: "leaving-cycle-start",
      startedAtEpochMs: time2,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["R"] },
    });
    await cycleInventory.counts.observe({
      countId: "leaving-cycle-count",
      operationId: "leaving-cycle-observe",
      observedAtEpochMs: time2,
      observations: [],
    });
    const leavingCount = await cycleInventory.counts.reconcile({
      countId: "leaving-cycle-count",
      operationId: "leaving-cycle-reconcile",
      completedAtEpochMs: time2 + 1,
    });
    expect(leavingCount.event).toBeUndefined();
  });

  it.each([false, true])("retains descendants when a backdated subtree enters a count root (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
    const position = loosePosition("B");
    await inventory.placement.move({ operationId: "entry-old-child", occurredAtEpochMs: time0, nodeId: "B", into: "X" });
    await inventory.stock.receive({
      operationId: "entry-stock", occurredAtEpochMs: time0 + 1, to: position, amount: stockAmount("1", "piece"),
    });
    await inventory.placement.unplace({ operationId: "entry-unplace-child", occurredAtEpochMs: time2 + 20, nodeId: "B" });
    await inventory.placement.move({ operationId: "entry-outside-edge", occurredAtEpochMs: time1, nodeId: "X", into: "B" });
    await inventory.placement.move({ operationId: "entry-into-root", occurredAtEpochMs: time1 + 1, nodeId: "X", into: "R" });
    // Live membership must differ from the observation cut, where B was beneath X and R.
    await inventory.placement.move({ operationId: "entry-final-outside", occurredAtEpochMs: time3, nodeId: "B", into: "outside" });
    await inventory.counts.start({
      countId: "entry-count", operationId: "entry-start", startedAtEpochMs: time2,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["R"] },
    });
    await inventory.counts.observe({
      countId: "entry-count", operationId: "entry-observe", observedAtEpochMs: time2,
      observations: [{
        position: { ...position, itemRevisionId: "item-a-v2" },
        measurements: {
          primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
          independent: [],
        },
      }],
    });
    const reconciled = await inventory.counts.reconcile({
      countId: "entry-count", operationId: "entry-reconcile", completedAtEpochMs: time2 + 1,
    });
    expect(reconciled.event).toBeUndefined();
  });

  it("excludes out-of-scope embodied carrier moves when an unrelated backdated transfer moves X into former child B", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "carrier-cycle-rx",
      occurredAtEpochMs: time0,
      to: loosePosition("R"),
      amount: stockAmount("1", "piece"),
    });
    await inventory.stock.individualize({
      operationId: "carrier-cycle-embody",
      occurredAtEpochMs: time0,
      from: loosePosition("R"),
      amount: stockAmount("1", "piece"),
      serialId: "X-CARRIER",
      asPlacementNode: { acceptsPlacement: true },
    });
    await inventory.placement.move({
      operationId: "carrier-cycle-place-b",
      occurredAtEpochMs: time0,
      nodeId: "B",
      into: "X-CARRIER",
    });
    await inventory.stock.transfer({
      operationId: "carrier-cycle-leave-r",
      occurredAtEpochMs: time1,
      from: loosePosition("R", { serialId: "X-CARRIER" }),
      toPlacementNodeId: "OUTSIDE",
      amount: stockAmount("1", "piece"),
    });
    await inventory.placement.unplace({
      operationId: "carrier-cycle-unplace-b",
      occurredAtEpochMs: time3,
      nodeId: "B",
    });
    await inventory.stock.transfer({
      operationId: "carrier-cycle-backdated-reparent",
      occurredAtEpochMs: time2,
      from: loosePosition("OUTSIDE", { serialId: "X-CARRIER" }),
      toPlacementNodeId: "B",
      amount: stockAmount("1", "piece"),
    });
    await inventory.counts.start({
      countId: "carrier-cycle-count",
      operationId: "carrier-cycle-start",
      startedAtEpochMs: time2 + 10,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["R"] },
    });
    await inventory.counts.observe({
      countId: "carrier-cycle-count",
      operationId: "carrier-cycle-observe",
      observedAtEpochMs: time2 + 10,
      observations: [],
    });
    const reconciled = await inventory.counts.reconcile({
      countId: "carrier-cycle-count",
      operationId: "carrier-cycle-reconcile",
      completedAtEpochMs: time2 + 20,
    });
    expect(reconciled.event).toBeUndefined();
  });

  it("retains derived carrier edges both on standalone embodiment definitions and atomic individualizations", async () => {
    const standaloneInventory = createTestInventory();
    await standaloneInventory.stock.receive({
      operationId: "standalone-rx-cab",
      occurredAtEpochMs: time0,
      to: loosePosition("R", { serialId: "CAB-STANDALONE" }),
      amount: stockAmount("1", "piece"),
    });
    await standaloneInventory.placement.define({
      operationId: "standalone-embody-cab",
      occurredAtEpochMs: time0 + 1,
      nodeId: "X-STANDALONE",
      placementNode: {
        category: "cabinet",
        acceptsPlacement: true,
        embodiedBy: { itemId: "item-a", serialId: "CAB-STANDALONE" },
      },
    });
    await standaloneInventory.stock.receive({
      operationId: "standalone-rx-contents",
      occurredAtEpochMs: time0 + 2,
      to: loosePosition("X-STANDALONE"),
      amount: stockAmount("2", "piece"),
    });
    await standaloneInventory.counts.start({
      countId: "standalone-cab-count",
      operationId: "standalone-cab-start",
      startedAtEpochMs: time1,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["R"] },
    });
    await standaloneInventory.counts.observe({
      countId: "standalone-cab-count",
      operationId: "standalone-cab-observe",
      observedAtEpochMs: time1,
      observations: [
        {
          position: {
            ...loosePosition("R", { serialId: "CAB-STANDALONE" }),
            itemRevisionId: "item-a-v2",
          },
          measurements: {
            primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
            independent: [],
          },
        },
        {
          position: { ...loosePosition("X-STANDALONE"), itemRevisionId: "item-a-v2" },
          measurements: {
            primary: { axisId: "pieces", quantity: parseQuantity("2", "piece") },
            independent: [],
          },
        },
      ],
    });
    const standaloneReconciled = await standaloneInventory.counts.reconcile({
      countId: "standalone-cab-count",
      operationId: "standalone-cab-reconcile",
      completedAtEpochMs: time1 + 1,
    });
    expect(standaloneReconciled.event).toBeUndefined();

    const atomicInventory = createTestInventory();
    await atomicInventory.stock.receive({
      operationId: "atomic-rx-seed",
      occurredAtEpochMs: time0,
      to: loosePosition("R"),
      amount: stockAmount("1", "piece"),
    });
    await atomicInventory.stock.individualize({
      operationId: "atomic-embody-cab",
      occurredAtEpochMs: time0 + 1,
      from: loosePosition("R"),
      amount: stockAmount("1", "piece"),
      serialId: "X-ATOMIC",
      asPlacementNode: { category: "cabinet", acceptsPlacement: true },
    });
    await atomicInventory.stock.receive({
      operationId: "atomic-rx-contents",
      occurredAtEpochMs: time0 + 2,
      to: loosePosition("X-ATOMIC"),
      amount: stockAmount("2", "piece"),
    });
    await atomicInventory.counts.start({
      countId: "atomic-cab-count",
      operationId: "atomic-cab-start",
      startedAtEpochMs: time1,
      selector: { itemId: "item-a", withinPlacementNodeIds: ["R"] },
    });
    await atomicInventory.counts.observe({
      countId: "atomic-cab-count",
      operationId: "atomic-cab-observe",
      observedAtEpochMs: time1,
      observations: [
        {
          position: {
            ...loosePosition("R", { serialId: "X-ATOMIC" }),
            itemRevisionId: "item-a-v2",
          },
          measurements: {
            primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
            independent: [],
          },
        },
        {
          position: { ...loosePosition("X-ATOMIC"), itemRevisionId: "item-a-v2" },
          measurements: {
            primary: { axisId: "pieces", quantity: parseQuantity("2", "piece") },
            independent: [],
          },
        },
      ],
    });
    const atomicReconciled = await atomicInventory.counts.reconcile({
      countId: "atomic-cab-count",
      operationId: "atomic-cab-reconcile",
      completedAtEpochMs: time1 + 1,
    });
    expect(atomicReconciled.event).toBeUndefined();
  });

  it("excludes prepared and in-transit transfer stock from backing debt inside reservation feasibility", async () => {
    const inventory = createTestInventory(
      undefined,
      undefined,
      undefined,
      InventoryDeficitPolicy.Record
    );
    const sourceLotP = loosePosition("transfer-debt-src", { lotId: "LOT-P" });
    const sourceLotO = loosePosition("transfer-debt-src", { lotId: "LOT-O" });
    const sourceLotD = loosePosition("transfer-debt-src", { lotId: "LOT-D" });
    await inventory.stock.receive({
      operationId: "td-rx-p",
      occurredAtEpochMs: time0,
      to: sourceLotP,
      amount: stockAmount("10", "piece"),
    });
    await inventory.stock.receive({
      operationId: "td-rx-o",
      occurredAtEpochMs: time0,
      to: sourceLotO,
      amount: stockAmount("5", "piece"),
    });
    await inventory.transfers.prepare({
      operationId: "td-prepare",
      occurredAtEpochMs: time1,
      transferId: "td-transfer-1",
      transitPlacementNodeId: "transfer-debt-transit",
      destinationPlacementNodeId: "transfer-debt-dst",
      lines: [{ lineId: "p10", from: sourceLotP, amount: stockAmount("10", "piece") }],
    });
    // Record an exact 5-piece deficit in another lot at the same placement node, consuming LOT-O capacity.
    await inventory.stock.issue({
      operationId: "td-record-deficit",
      occurredAtEpochMs: time1 + 1,
      from: sourceLotD,
      amount: stockAmount("5", "piece"),
    });

    const avail = await inventory.read.availability({
      itemId: "item-a",
      placementNodeIds: ["transfer-debt-src"],
    });
    expect(avail.revisions[0]?.unallocatedUsablePhysical).toEqual(parseQuantity("0", "piece"));

    await expect(
      inventory.reservations.reserve({
        reservationId: "td-reserve-5",
        operationId: "td-reserve-op",
        itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a", placementNodeIds: ["transfer-debt-src"] },
        requested: parseQuantity("5", "piece"),
        createdAtEpochMs: time2,
      })
    ).rejects.toThrow("Inventory reservations cannot all be fulfilled simultaneously");

    await inventory.transfers.dispatch({
      operationId: "td-dispatch",
      transferId: "td-transfer-1",
      occurredAtEpochMs: time1 + 2,
    });
    // Transit debt must consume ordinary stock, never the separately dispatched transfer stock.
    await inventory.stock.receive({
      operationId: "td-transit-ordinary", occurredAtEpochMs: time1 + 3,
      to: loosePosition("transfer-debt-transit", { lotId: "TRANSIT-ORDINARY" }), amount: stockAmount("5", "piece"),
    });
    await inventory.stock.issue({
      operationId: "td-transit-deficit", occurredAtEpochMs: time1 + 4,
      from: loosePosition("transfer-debt-transit", { lotId: "TRANSIT-DEBT" }), amount: stockAmount("5", "piece"),
    });
    await expect(
      inventory.reservations.reserve({
        reservationId: "td-reserve-5-in-transit",
        operationId: "td-reserve-op-in-transit",
        itemRevisionId: "item-a-v2",
        selector: {
          itemId: "item-a",
          placementNodeIds: ["transfer-debt-src", "transfer-debt-transit"],
        },
        requested: parseQuantity("5", "piece"),
        createdAtEpochMs: time2,
      })
    ).rejects.toThrow("Inventory reservations cannot all be fulfilled simultaneously");
  });

  it.each(["none", "feasible", "short", "whole-native", "whole-canonical", "frozen-native", "frozen-canonical"] as const)("reports unreachable whole-pack slack with %s disjoint claims", async (disjoint) => {
    const heavyItem = defineInventoryItem({
      itemId: "heavy-slab",
      revisionId: "heavy-slab-v1",
      primaryAxis: {
        axisId: "pieces",
        role: InventoryMeasurementAxisRole.Primary,
        unit: unitCode("piece"),
        requirement: InventoryMeasurementRequirement.Required,
      },
      independentAxes: [
        {
          axisId: "weight",
          role: InventoryMeasurementAxisRole.Independent,
          unit: unitCode("kg"),
          requirement: InventoryMeasurementRequirement.Required,
        },
      ],
      reservationAxisId: "weight",
      tracking: {
        lot: InventoryTrackingRequirement.Optional,
        serial: InventoryTrackingRequirement.Optional,
      },
      qualifiedDimensions: [],
    });
    const tenKgPack = defineInventoryPackaging(
      {
        revisionId: "heavy-slab-10kg",
        itemId: heavyItem.itemId,
        itemRevisionId: heavyItem.revisionId,
        packageUnit: unitCode("pallet"),
        fixedContents: inventoryMeasurementVector(
          { axisId: "pieces", quantity: parseQuantity("1", "piece") },
          [{ axisId: "weight", quantity: parseQuantity("10", "kg") }]
        ),
      },
      heavyItem
    );
    const fourKgPack = defineInventoryPackaging(
      {
        revisionId: "heavy-slab-4kg",
        itemId: heavyItem.itemId,
        itemRevisionId: heavyItem.revisionId,
        packageUnit: unitCode("crate"),
        fixedContents: inventoryMeasurementVector(
          { axisId: "pieces", quantity: parseQuantity("1", "piece") },
          [{ axisId: "weight", quantity: parseQuantity("4", "kg") }]
        ),
      },
      heavyItem
    );
    const twoKgPack = defineInventoryPackaging({
      revisionId: "heavy-slab-2kg", itemId: heavyItem.itemId, itemRevisionId: heavyItem.revisionId,
      packageUnit: unitCode("box"),
      fixedContents: inventoryMeasurementVector(
        { axisId: "pieces", quantity: parseQuantity("1", "piece") },
        [{ axisId: "weight", quantity: parseQuantity("2", "kg") }],
      ),
    }, heavyItem);
    const catchWeightPack = defineInventoryPackaging({
      revisionId: "heavy-slab-catch", itemId: heavyItem.itemId, itemRevisionId: heavyItem.revisionId,
      packageUnit: unitCode("box"),
      fixedContents: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("1", "piece") }),
    }, heavyItem);
    const catalog = defineInventoryCatalog({
      itemRevisions: [heavyItem],
      activeItemRevisionIds: { [heavyItem.itemId]: heavyItem.revisionId },
      packagingRevisions: [tenKgPack, fourKgPack, twoKgPack, catchWeightPack],
    });
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({
      catalog,
      storage: disjoint.endsWith("canonical") ? canonicalForwardingStorage(backing) : backing,
      clock: { nowEpochMs: () => time3 },
    });
    await inventory.stock.receive({
      operationId: "slab-rx-10",
      occurredAtEpochMs: time0,
      to: {
        itemId: heavyItem.itemId,
        lotId: "SLAB-10KG",
        placementNodeId: "slab-store",
        packagingRevisionId: tenKgPack.revisionId,
      },
      amount: packageAmount(600_001, tenKgPack.revisionId),
    });
    await inventory.stock.receive({
      operationId: "slab-rx-4",
      occurredAtEpochMs: time0,
      to: {
        itemId: heavyItem.itemId,
        lotId: "SLAB-4KG",
        placementNodeId: "slab-store",
        packagingRevisionId: fourKgPack.revisionId,
      },
      amount: packageAmount(499_999, fourKgPack.revisionId),
    });
    await inventory.stock.receive({
      operationId: "slab-rx-loose-2kg",
      occurredAtEpochMs: time0,
      to: {
        itemId: heavyItem.itemId,
        lotId: "SLAB-LOOSE",
        placementNodeId: "slab-store",
      },
      amount: measuredStockAmount("1", "piece", [
        { axisId: "weight", value: "2", unit: "kg" },
      ]),
    });
    const otherWhole = disjoint === "whole-native" || disjoint === "whole-canonical";
    const frozen = disjoint === "frozen-native" || disjoint === "frozen-canonical";
    const extra = disjoint === "none" ? 0 : frozen ? 6 : otherWhole ? 2 : 1;
    const otherDemand = frozen ? 9 : disjoint === "short" ? 5 : extra;
    const otherPosition = { itemId: heavyItem.itemId, placementNodeId: "other-store" };
    if (frozen) {
      const boxPosition = { ...otherPosition, lotId: "FROZEN" };
      const three = parseQuantity("3", "kg");
      const boxAmount = packageAmount(1, catchWeightPack.revisionId, [{ axisId: "weight", value: "3", unit: "kg" }]);
      await inventory.stock.receive({ operationId: "frozen-first", occurredAtEpochMs: time0, to: boxPosition, amount: boxAmount });
      const [row] = await inventory.read.positions({ itemId: heavyItem.itemId, lotIds: ["FROZEN"] });
      if (row === undefined) throw new Error("Expected the first measured box.");
      await inventory.reservations.reserve({
        operationId: "frozen-reserve", reservationId: "frozen-claim", itemRevisionId: heavyItem.revisionId,
        selector: { itemId: heavyItem.itemId, placementNodeIds: ["other-store"] },
        requested: three, createdAtEpochMs: time1,
      });
      await inventory.reservations.allocate({
        operationId: "frozen-bind", reservationId: "frozen-claim", occurredAtEpochMs: time1,
        allocations: [{ position: row.key, quantity: three }],
      });
      await inventory.stock.receive({ operationId: "frozen-second", occurredAtEpochMs: time1, to: boxPosition, amount: boxAmount });
      await inventory.stock.receive({
        operationId: "frozen-loose", occurredAtEpochMs: time1,
        to: { ...otherPosition, lotId: "SLAB-LOOSE" },
        amount: measuredStockAmount("6", "piece", [{ axisId: "weight", value: "6", unit: "kg" }]),
      });
      await inventory.reservations.reserve({
        operationId: "frozen-broad-reserve", reservationId: "frozen-broad", itemRevisionId: heavyItem.revisionId,
        selector: { itemId: heavyItem.itemId, placementNodeIds: ["other-store"] },
        requested: parseQuantity("6", "kg"), createdAtEpochMs: time1,
      });
    } else if (otherDemand > 0) {
      await inventory.stock.receive({
        operationId: "slab-other-loose", occurredAtEpochMs: time0,
        to: otherWhole ? { ...otherPosition, packagingRevisionId: twoKgPack.revisionId } : otherPosition,
        amount: otherWhole ? packageAmount(1, twoKgPack.revisionId) :
          measuredStockAmount(String(otherDemand), "piece", [{ axisId: "weight", value: String(otherDemand), unit: "kg" }]),
      });
      await inventory.reservations.reserve({
        reservationId: "slab-other-claim", operationId: "slab-other-reserve", itemRevisionId: heavyItem.revisionId,
        selector: { itemId: heavyItem.itemId, placementNodeIds: ["other-store"] },
        requested: parseQuantity(String(otherDemand), "kg"), createdAtEpochMs: time1,
      });
    }
    const claimWeight = parseQuantity("4000000", "kg");
    await inventory.reservations.reserve({
      reservationId: "slab-claim-1",
      operationId: "slab-claim-op-1",
      itemRevisionId: heavyItem.revisionId,
      selector: { itemId: heavyItem.itemId, placementNodeIds: ["slab-store"] },
      requested: claimWeight,
      createdAtEpochMs: time1,
    });
    await inventory.reservations.reserve({
      reservationId: "slab-claim-2",
      operationId: "slab-claim-op-2",
      itemRevisionId: heavyItem.revisionId,
      selector: { itemId: heavyItem.itemId, placementNodeIds: ["slab-store"] },
      requested: claimWeight,
      createdAtEpochMs: time1,
    });

    // Divisible loose control: 2 kg loose stock closes the shortage completely.
    const looseFeasibility = await inventory.read.reservationFeasibility();
    expect(looseFeasibility.groups[0]).toMatchObject({
      fulfillable: parseQuantity(String(8_000_000 + otherDemand), "kg"),
      shortage: parseQuantity("0", "kg"),
    });

    // One remaining loose kilogram narrows the whole-pack shortage without exhausting the search.
    await inventory.stock.issue({
      operationId: "slab-issue-one-loose", occurredAtEpochMs: time2,
      from: { itemId: heavyItem.itemId, lotId: "SLAB-LOOSE", placementNodeId: "slab-store" },
      amount: measuredStockAmount("0.5", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]),
    });
    const mixedFeasibility = await inventory.read.reservationFeasibility();
    expect(mixedFeasibility.groups[0]).toMatchObject({
      fulfillable: parseQuantity(String(7_999_999 + otherDemand), "kg"),
      shortage: parseQuantity("1", "kg"),
    });

    if (frozen) {
      await inventory.stock.issue({
        operationId: "frozen-loose-loss", occurredAtEpochMs: time2,
        from: { ...otherPosition, lotId: "SLAB-LOOSE" },
        amount: measuredStockAmount("6", "piece", [{ axisId: "weight", value: "6", unit: "kg" }]),
      });
    }
    // After a count removes the loose stock, only 10 kg and 4 kg whole packs remain; 6 kg unused is unreachable (nearest >= 6 is 8 kg), reporting a 2 kg shortage.
    await inventory.counts.replaceAbsolute({
      countId: "slab-remove-loose-count",
      operationId: "slab-remove-loose-op",
      itemRevisionId: heavyItem.revisionId,
      selector: { itemId: heavyItem.itemId, lotIds: ["SLAB-LOOSE"], placementNodeIds: ["slab-store"] },
      occurredAtEpochMs: time2,
    });
    if (disjoint === "short") {
      // Ordinary stock movement can leave an unrelated loose claim short.
      await inventory.stock.issue({
        operationId: "slab-other-issue", occurredAtEpochMs: time2 + 1,
        from: otherPosition,
        amount: measuredStockAmount("4", "piece", [{ axisId: "weight", value: "4", unit: "kg" }]),
      });
    }
    const wholeFeasibility = await inventory.read.reservationFeasibility();
    expect(wholeFeasibility.groups[0]).toMatchObject({
      fulfillable: parseQuantity(String(7_999_998 + extra), "kg"),
      shortage: parseQuantity(String(2 + otherDemand - extra), "kg"),
    });
  });

  it("retains earlier reservation holds when reopening a published world", async () => {
    const seeded = createTestInventory();
    await seeded.stock.receive({
      operationId: "seed-rx",
      occurredAtEpochMs: time0,
      to: loosePosition("seed-bin"),
      amount: stockAmount("2", "piece"),
    });
    await seeded.reservations.reserve({
      reservationId: "seed-claim",
      operationId: "seed-claim-op",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["seed-bin"] },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    const world = await seeded.read.world();
    const reopenedStorage = createInMemoryInventoryDurableStorage({ initialWorld: world });
    const reopened = createInventoryOnce({
      catalog: createTabletCatalog(),
      storage: reopenedStorage,
      clock: { nowEpochMs: () => time3 },
    });
    await reopened.reservations.reserve({
      reservationId: "later-claim",
      operationId: "later-claim-op",
      itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["seed-bin"] },
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time2,
    });
    const asOfPool = reopenedStorage.readSegmentedStockPool({
      selector: { itemId: "item-a", placementNodeIds: ["seed-bin"] },
      itemRevisionId: "item-a-v2",
      reservationAtEpochMs: time1,
    });
    expect(asOfPool.reservations.map((row) => row.reservationId)).toEqual(["seed-claim"]);
  });
  it.each(["rebound", "released", "omitted"])("counts cargo after a carrier binding is %s", async (fixture) => {
    const cargo = defineScalarInventoryItem({ itemId: "cargo", revisionId: "cargo-v1", axisId: "pieces", unit: "piece" });
    const carrier = defineScalarInventoryItem({ itemId: "carrier", revisionId: "carrier-v1", axisId: "pieces", unit: "piece" });
    const catalog = defineInventoryCatalog({
      itemRevisions: [cargo, carrier],
      activeItemRevisionIds: { cargo: cargo.revisionId, carrier: carrier.revisionId },
    });
    const inventory = createTestInventory(undefined, catalog);
    const one = stockAmount("1", "piece");
    for (const serialId of ["S", "T"]) {
      await inventory.stock.receive({
        operationId: "binding-receive-" + serialId, occurredAtEpochMs: time0,
        to: { itemId: carrier.itemId, placementNodeId: "R", serialId }, amount: one,
      });
    }
    await inventory.placement.define({
      operationId: "binding-define", occurredAtEpochMs: time0 + 1, nodeId: "X",
      placementNode: { acceptsPlacement: true, embodiedBy: { itemId: carrier.itemId, serialId: "S" } },
    });
    await inventory.placement.correct({
      operationId: "binding-correct", occurredAtEpochMs: time0 + 2, nodeId: "X", reason: "Match the physical holder.",
      ...(fixture === "omitted" ? {} : {
        placementNode: {
          acceptsPlacement: true,
          ...(fixture === "rebound" ? { embodiedBy: { itemId: carrier.itemId, serialId: "T" } } : {}),
        },
      }),
    });
    if (fixture !== "rebound") {
      await inventory.placement.move({ operationId: "binding-A", occurredAtEpochMs: time0 + 3, nodeId: "A", into: "R" });
      await inventory.placement.move({ operationId: "binding-X", occurredAtEpochMs: time0 + 4, nodeId: "X", into: "A" });
    }
    await inventory.stock.transfer({
      operationId: "binding-move-S", occurredAtEpochMs: time0 + 5,
      from: { itemId: carrier.itemId, placementNodeId: "R", serialId: "S" }, toPlacementNodeId: "outside", amount: one,
    });
    await inventory.placement.move({ operationId: "binding-Y", occurredAtEpochMs: time0 + 6, nodeId: "Y", into: "X" });
    const observed = { itemId: cargo.itemId, itemRevisionId: cargo.revisionId, placementNodeId: "Y" };
    await inventory.stock.receive({ operationId: "binding-cargo", occurredAtEpochMs: time0 + 7, to: observed, amount: one });
    expect(await inventory.read.placementAncestry("Y")).toContain("R");
    await inventory.counts.start({
      countId: "binding-count", operationId: "binding-start", startedAtEpochMs: time1,
      selector: { itemId: cargo.itemId, withinPlacementNodeIds: ["R"] },
    });
    await inventory.counts.observe({
      countId: "binding-count", operationId: "binding-observe", observedAtEpochMs: time1,
      observations: [{
        position: observed,
        measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
      }],
    });
    const result = await inventory.counts.reconcile({
      countId: "binding-count", operationId: "binding-reconcile", completedAtEpochMs: time1 + 1,
    });
    expect(result.event).toBeUndefined();
  });

  it.each([false, true])("counts a carrier after a redundant definition is omitted (canonical=%s)", async (canonical) => {
    const cargo = defineScalarInventoryItem({ itemId: "cargo", revisionId: "cargo-v1", axisId: "pieces", unit: "piece" });
    const carrier = defineScalarInventoryItem({ itemId: "carrier", revisionId: "carrier-v1", axisId: "pieces", unit: "piece" });
    const catalog = defineInventoryCatalog({
      itemRevisions: [cargo, carrier],
      activeItemRevisionIds: { cargo: cargo.revisionId, carrier: carrier.revisionId },
    });
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog);
    const one = stockAmount("1", "piece");
    const carrierPosition = { itemId: carrier.itemId, placementNodeId: "outside", serialId: "S" };
    await inventory.stock.receive({ operationId: "receive-S", occurredAtEpochMs: time0, to: carrierPosition, amount: one });
    const define = {
      nodeId: "X", placementNode: { acceptsPlacement: true, embodiedBy: { itemId: carrier.itemId, serialId: "S" } },
    };
    await inventory.placement.define({ ...define, operationId: "first-definition", occurredAtEpochMs: time0 + 1 });
    const redundant = await inventory.placement.define({
      ...define, operationId: "redundant-definition", occurredAtEpochMs: time0 + 2,
    });
    await inventory.stock.correct({
      operationId: "omit-redundant", occurredAtEpochMs: time0 + 3, correctsEventId: redundant.event.eventId,
      reason: "Remove the duplicate entry.", replaceWith: (plans) => plans.omit(),
    });
    const position = { itemId: cargo.itemId, itemRevisionId: cargo.revisionId, placementNodeId: "X" };
    await inventory.stock.receive({ operationId: "receive-cargo", occurredAtEpochMs: time0 + 4, to: position, amount: one });
    await inventory.stock.transfer({
      operationId: "move-carrier-in", occurredAtEpochMs: time0 + 5, from: carrierPosition, toPlacementNodeId: "R", amount: one,
    });
    expect(await inventory.read.placementAncestry("X")).toEqual(["X", "R"]);
    await inventory.counts.start({
      countId: "cargo-count", operationId: "start-cargo-count", startedAtEpochMs: time1,
      selector: { itemId: cargo.itemId, withinPlacementNodeIds: ["R"] },
    });
    await inventory.counts.observe({
      countId: "cargo-count", operationId: "observe-cargo-count", observedAtEpochMs: time1,
      observations: [{
        position, measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
      }],
    });
    const result = await inventory.counts.reconcile({
      countId: "cargo-count", operationId: "reconcile-cargo-count", completedAtEpochMs: time1 + 1,
    });
    expect(result.event).toBeUndefined();
    expect(result.count.status).toBe(InventoryCountStatus.Completed);
  });

});

it("reuses only unchanged immutable placement edges when rebuilding canonical stock snapshots", async () => {
  const backing = createInMemoryInventoryDurableStorage();
  const inventory = createTestInventory(canonicalForwardingStorage(backing));
  for (let index = 0; index < 16; index++) {
    await inventory.placement.move({ operationId: "unchanged-edge-" + index, occurredAtEpochMs: time0,
      nodeId: "child-" + index, into: "root" });
  }
  const previous = backing.readPlacementSegment();
  const digest = placementDigest.inventorySha256;
  /** Count placement leaf digests recomputed by the single edge move. */
  let leaves = 0;
  const spy = vi.spyOn(placementDigest, "inventorySha256").mockImplementation(value => {
    if (typeof value === "string" && value.includes("inventory-placement-segment-leaf-")) leaves++;
    return digest(value);
  });
  try {
    await inventory.placement.move({ operationId: "changed-edge", occurredAtEpochMs: time1, nodeId: "child-0", into: "other" });
  } finally { spy.mockRestore(); }
  expect(leaves).toBe(2);
  const latest = backing.readPlacementSegment(), world = await backing.readWorld();
  const fromDetached = createInMemoryInventorySegmentedPlacementStore({
    placement: structuredClone(world.projection.placement), revision: world.revision,
  });
  expect(await latest.contentRoot()).toBe(fromDetached.contentRoot());
  expect(await latest.parentNodeId("child-0")).toBe("other");
  expect(await previous.parentNodeId("child-0")).toBe("root");
});
