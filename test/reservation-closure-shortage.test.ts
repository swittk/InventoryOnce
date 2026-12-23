import { describe, expect, it, vi } from "vitest";
import * as selectorRules from "../src/selectors.js";
import * as stockScope from "../src/stock-scope.js";
import * as reservationStock from "../src/reservation-stock.js";

import {
  InventoryDeficitPolicy,
  InventoryMeasurementAxisRole,
  InventoryMeasurementRequirement,
  InventoryTrackingRequirement,
  InventoryOptionalIdentityConstraintKind,
  InventoryReservationFeasibilityStatus,
  InventoryReservationStatus,
  defineInventoryCatalog,
  defineInventoryItem,
  defineInventoryPackaging,
  defineScalarInventoryItem,
  defineScalarInventoryPackaging,
  inventoryMeasurementVector,
  measuredStockAmount,
  packageAmount,
  parseQuantity,
  stockAmount,
  unitCode,
  type InventoryOnce,
} from "../src/index.js";
import {
  createInventoryTransferEvent,
  releaseInventoryReservation,
} from "../src/kernel.js";
import {
  commitInventoryOperation,
  createInMemoryInventoryDurableStorage,
  InventoryWorldRevisionConflictError,
  type InMemoryInventoryDurableStorage,
} from "../src/storage-api.js";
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

/** Optional missing weight supplies no bridge; real shared weight must still protect competing claims. */
it.each([
  [false, undefined, "1"], [true, undefined, "1"],
  [false, "1", "2"], [true, "1", "2"],
] as const)("uses positive reservation-axis capacity for competition (canonical=%s, shared kg=%s)", async (canonical, sharedWeight, requestedB) => {
  const item = defineInventoryItem({
    itemId: "optional-weight", revisionId: "optional-weight-v1",
    primaryAxis: {
      axisId: "pieces", role: InventoryMeasurementAxisRole.Primary,
      unit: unitCode("piece"), requirement: InventoryMeasurementRequirement.Required,
    },
    independentAxes: [{
      axisId: "weight", role: InventoryMeasurementAxisRole.Independent,
      unit: unitCode("kg"), requirement: InventoryMeasurementRequirement.Optional,
    }],
    reservationAxisId: "weight",
    tracking: { lot: InventoryTrackingRequirement.Optional, serial: InventoryTrackingRequirement.Optional },
    qualifiedDimensions: [],
  });
  const catalog = defineInventoryCatalog({
    itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
  });
  const storage = createInMemoryInventoryDurableStorage();
  /** The real reservation clock crosses the first lot's expiry before B is admitted. */
  let recordedAtEpochMs = time1;
  const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage, catalog, {
    /** Match publication and eligibility time on both supported storage routes. */
    nowEpochMs: () => recordedAtEpochMs,
  });
  const store = { itemId: item.itemId, placementNodeId: "store" };
  const measured = measuredStockAmount("1", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]);
  await inventory.stock.receive({ operationId: "weight-a", occurredAtEpochMs: time0,
    to: { ...store, lotId: "a" }, amount: measured, lot: { expiresAtEpochMs: time2 } });
  await inventory.stock.receive({ operationId: "weight-b", occurredAtEpochMs: time0,
    to: { ...store, lotId: "b" }, amount: measured });
  await inventory.stock.receive({ operationId: "weight-shared", occurredAtEpochMs: time0,
    to: { ...store, lotId: "shared" }, amount: sharedWeight === undefined ? stockAmount("1", "piece") : measured });
  const first = await inventory.reservations.reserve({
    operationId: "weight-reserve-a", reservationId: "A", itemRevisionId: item.revisionId,
    selector: { itemId: item.itemId, placementNodeIds: ["store"], lotIds: ["a", "shared"] },
    requested: parseQuantity("1", "kg"), createdAtEpochMs: time1,
  });
  recordedAtEpochMs = time3;
  const physical = await inventory.read.positions({ itemId: item.itemId });
  expect(physical).toHaveLength(3);
  const before = storage.readSegmentedStockHead();
  /** Reuse exactly this public intent for the failed admission and its later retry. */
  const command = {
    /** The same operation identity proves failure atomicity before a retry. */
    operationId: "weight-reserve-b",
    /** Distinguish B from the already short active claim A. */
    reservationId: "B",
    /** Keep the exact schema whose reservation axis is weight. */
    itemRevisionId: item.revisionId,
    /** B may select only its own lot and the genuinely shared row. */
    selector: {
      /** Select the measured item produced above. */
      itemId: item.itemId,
      /** Keep the real common direct stock pool. */
      placementNodeIds: ["store"],
      /** Exclude A's expired physical lot. */
      lotIds: ["b", "shared"],
    },
    /** Retain the exact requested weight for both attempts. */
    requested: parseQuantity(requestedB, "kg"),
    /** Evaluate the second claim after A's physical lot has expired. */
    createdAtEpochMs: time3,
  };
  const world = vi.spyOn(storage, "readWorld");
  if (!canonical) world.mockRejectedValue(new Error("Native weight admission requested the complete world."));
  if (sharedWeight === undefined) {
    const accepted = await inventory.reservations.reserve(command);
    expect(accepted.reservation.requested).toEqual(parseQuantity("1", "kg"));
    expect(storage.readSegmentedStockHead()).toEqual({ ...before, worldRevision: before.worldRevision + 1 });
    const completedHead = storage.readSegmentedStockHead();
    expect(await inventory.reservations.reserve(command)).toEqual({ ...accepted, replayed: true });
    expect(storage.readSegmentedStockHead()).toEqual(completedHead);
  } else {
    await expect(inventory.reservations.reserve(command)).rejects.toThrow("cannot all be fulfilled");
    expect(await storage.readOperation(command.operationId)).toBeUndefined();
    expect(await inventory.read.reservation("B")).toBeUndefined();
    expect(storage.readSegmentedStockHead()).toEqual(before);
  }
  expect(await inventory.read.reservation("A")).toEqual(first.reservation);
  expect(await inventory.read.positions({ itemId: item.itemId })).toEqual(physical);
  if (sharedWeight !== undefined) {
    await inventory.reservations.release({
      /** Release only the competing one-kilogram demand after its unchanged-state check. */
      operationId: "weight-release-a",
      /** A is the claim that made the original two-kilogram B request infeasible. */
      reservationId: "A",
      /** Keep the expired lot unavailable at the same captured physical cut. */
      occurredAtEpochMs: time3,
    });
    /** The exact formerly rejected command must now admit its full two-kilogram demand. */
    const accepted = await inventory.reservations.reserve(command);
    expect(accepted.reservation.requested).toEqual(parseQuantity("2", "kg"));
    /** Exact independent-axis allocation verifies both one-kilogram backing lots through the public planner. */
    const bound = await inventory.reservations.allocate({
      /** Freeze one explicit allocation after B's successful admission. */
      operationId: "weight-bind-b",
      /** Bind the same two-kilogram claim that was originally rejected. */
      reservationId: "B",
      /** Independent weight uses exact allocation, selecting only the two eligible public stock rows. */
      allocations: physical.filter(
        /** Exclude the expired A lot and retain B's own lot plus the uncontested shared lot. */
        ({ key }) => key.lotId === "b" || key.lotId === "shared",
      ).map(
        /** Bind one kilogram at each genuine received stock identity. */
        ({ key }) => ({
          /** Use the full published item, revision, placement and lot identity. */
          position: key,
          /** Each received position has exactly this much independent weight. */
          quantity: parseQuantity("1", "kg"),
        }),
      ),
      /** The original A lot remains expired during binding. */
      occurredAtEpochMs: time3,
    });
    expect(bound.reservation.allocations).toHaveLength(2);
    expect(bound.reservation.allocations).toEqual(["b", "shared"].map(
      /** Each exact physical lot supplies one kilogram of B's admitted demand. */
      (lotId) => ({
        /** Bind only the original stock identity in the fixed direct placement. */
        position: {
          /** Both eligible lots belong to the measured item. */
          itemId: item.itemId,
          /** The reservation retains the original measurement definition. */
          itemRevisionId: item.revisionId,
          /** No stock outside store may satisfy this control. */
          placementNodeId: "store",
          /** Distinguish B's private lot from the now-uncontested shared lot. */
          lotId,
        },
        /** The optional weight axis supplies exactly half of the request at each lot. */
        quantity: parseQuantity("1", "kg"),
      }),
    ));
    expect(await inventory.read.positions({
      /** Reservation release, admission and binding must leave all physical stock untouched. */
      itemId: item.itemId,
    })).toEqual(physical);
  }
  if (!canonical) expect(world).not.toHaveBeenCalled();
  world.mockRestore();
});

/** Primary-only negative rows do not join weight claims; actual weight debt connects either row order. */
it.each([
  [false, undefined, undefined], [true, undefined, undefined],
  [false, "0", undefined], [true, "0", undefined],
  [false, undefined, false], [true, undefined, false],
  [false, undefined, true], [true, undefined, true],
  [false, "0", false], [true, "0", false],
  [false, "0", true], [true, "0", true],
] as const)("uses signed reservation-axis debt before joining a pool (canonical=%s, neutral kg=%s, real debt first=%s)",
  async (canonical, neutralWeight, realDebtFirst) => {
    const item = defineInventoryItem({
      ...defineScalarInventoryItem({ itemId: "signed-weight", revisionId: "signed-weight-v1", axisId: "pieces", unit: "piece" }),
      reservationAxisId: "weight",
      independentAxes: [{
        axisId: "weight", role: InventoryMeasurementAxisRole.Independent,
        unit: unitCode("kg"), requirement: InventoryMeasurementRequirement.Optional,
      }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
    });
    const storage = createInMemoryInventoryDurableStorage();
    /** Both publication and authored claim cuts cross the first lot's real expiry. */
    let recordedAtEpochMs = time1;
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage, catalog, {
      /** Use one controlled durable clock on both supported routes. */
      nowEpochMs: () => recordedAtEpochMs,
    }, InventoryDeficitPolicy.Record);
    const store = { itemId: item.itemId, placementNodeId: "store" };
    /** Zero reservation-axis capacity must not consume the later real debt bridge. */
    const neutralLot = "m-neutral-debt";
    /** Move the genuine negative reservation-axis row before or after the neutral control. */
    const realLot = realDebtFirst ? "a-real-debt" : "z-real-debt";
    const hasRealDebt = realDebtFirst !== undefined;
    await inventory.stock.issue({
      operationId: "axis-neutral-debt", occurredAtEpochMs: time0, from: { ...store, lotId: neutralLot },
      amount: neutralWeight === undefined ? stockAmount("1", "piece")
        : measuredStockAmount("1", "piece", [{ axisId: "weight", value: neutralWeight, unit: "kg" }]),
    });
    if (hasRealDebt) await inventory.stock.issue({
      operationId: "axis-real-debt", occurredAtEpochMs: time0, from: { ...store, lotId: realLot },
      amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]),
    });
    await inventory.stock.receiveMany({
      operationId: "axis-stock", occurredAtEpochMs: time0, lines: [
        { to: { ...store, lotId: "claim-a" },
          amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]),
          lot: { expiresAtEpochMs: time2 } },
        { to: { ...store, lotId: "claim-b" },
          amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "2", unit: "kg" }]) },
      ],
    });
    const first = await inventory.reservations.reserve({
      operationId: "axis-reserve-a", reservationId: "A", itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: ["store"], lotIds: ["claim-a"] },
      requested: parseQuantity("1", "kg"), createdAtEpochMs: time1,
    });
    recordedAtEpochMs = time3;
    const physical = await inventory.read.positions({ itemId: item.itemId });
    /** The actual canonical and captured native stock contexts both traverse sorted exact identities. */
    const published = await storage.readWorld();
    const negativeLots: (string | undefined)[] = [];
    for (const identity of published.projection.positionIdsByItemRevisionId[item.revisionId] ?? []) {
      const row = published.projection.positions[identity];
      if (row !== undefined && row.measurements.primary.quantity.amountMinor < 0n) negativeLots.push(row.key.lotId);
    }
    expect(negativeLots).toEqual(hasRealDebt
      ? realDebtFirst ? [realLot, neutralLot] : [neutralLot, realLot]
      : [neutralLot]);
    expect(physical.find((row) => row.key.lotId === neutralLot)?.measurements).toEqual({
      primary: { axisId: "pieces", quantity: parseQuantity("-1", "piece") },
      independent: neutralWeight === undefined ? [] : [{ axisId: "weight", quantity: parseQuantity("0", "kg") }],
    });
    if (hasRealDebt) expect(physical.find((row) => row.key.lotId === realLot)?.measurements).toEqual({
      primary: { axisId: "pieces", quantity: parseQuantity("-1", "piece") },
      independent: [{ axisId: "weight", quantity: parseQuantity("-1", "kg") }],
    });
    const command = {
      /** Retry the same authored admission after the conflicting hold is released. */
      operationId: "axis-reserve-b",
      /** The second claim competes through shared signed backing. */
      reservationId: "B",
      /** Retain the exact weight-reservation schema. */
      itemRevisionId: item.revisionId,
      /** Limit prospective positive stock to B's own real lot. */
      selector: { itemId: item.itemId, placementNodeIds: ["store"], lotIds: ["claim-b"] },
      /** The claim needs one exact kilogram on its independent reservation axis. */
      requested: parseQuantity("1", "kg"),
      /** Preserve admission chronology through rejection, release and exact replay. */
      createdAtEpochMs: time3,
    };
    const before = storage.readSegmentedStockHead();
    /** Observe actual native query results so zero-axis rows cannot silently hydrate unrelated claims. */
    const discoveredClaims = new Set<string>();
    const queryReservations = storage.querySegmentedReservations.bind(storage);
    const discovery = vi.spyOn(storage, "querySegmentedReservations").mockImplementation((input) => {
      const result = queryReservations(input);
      for (const operation of result.operations) discoveredClaims.add(operation.reservationId);
      return result;
    });
    /** Guard the ordinary native command; the full-world inspection above is an explicit oracle. */
    const world = vi.spyOn(storage, "readWorld");
    if (!canonical) world.mockRejectedValue(new Error("Native signed-axis admission requested the complete world."));
    try {
      if (hasRealDebt) {
        await expect(inventory.reservations.reserve(command)).rejects.toThrow("cannot all be fulfilled");
        if (!canonical) expect(discoveredClaims.has("A")).toBe(true);
        expect(await storage.readOperation(command.operationId)).toBeUndefined();
        expect(await inventory.read.reservation("B")).toBeUndefined();
        expect(storage.readSegmentedStockHead()).toEqual(before);
        expect(await inventory.read.reservation("A")).toEqual(first.reservation);
        expect(await inventory.read.positions({ itemId: item.itemId })).toEqual(physical);
        await inventory.reservations.release({ operationId: "axis-release-a", reservationId: "A", occurredAtEpochMs: time3 });
      }
      const beforeAccepted = storage.readSegmentedStockHead();
      const accepted = await inventory.reservations.reserve(command);
      if (!canonical && !hasRealDebt) expect(discoveredClaims.has("A")).toBe(false);
      expect(accepted.reservation.requested).toEqual(parseQuantity("1", "kg"));
      expect(storage.readSegmentedStockHead()).toEqual({ ...beforeAccepted, worldRevision: beforeAccepted.worldRevision + 1 });
      const acceptedHead = storage.readSegmentedStockHead();
      await expect(inventory.reservations.reserve({
        ...command, operationId: "axis-competing-b", reservationId: "competing-B",
        /** Expired A still absorbs signed debt, so two kilograms fit alone but not beside B. */
        requested: parseQuantity("2", "kg"),
      })).rejects.toThrow("cannot all be fulfilled");
      expect(await storage.readOperation("axis-competing-b")).toBeUndefined();
      expect(await inventory.read.reservation("competing-B")).toBeUndefined();
      expect(storage.readSegmentedStockHead()).toEqual(acceptedHead);
      expect(await inventory.reservations.reserve(command)).toEqual({ ...accepted, replayed: true });
      expect(storage.readSegmentedStockHead()).toEqual(acceptedHead);
      expect(await inventory.read.positions({ itemId: item.itemId })).toEqual(physical);
      expect((await inventory.read.reservation("A"))?.status)
        .toBe(hasRealDebt ? InventoryReservationStatus.Released : InventoryReservationStatus.Active);
      if (!canonical) expect(world).not.toHaveBeenCalled();
    } finally {
      discovery.mockRestore();
      world.mockRestore();
    }
    /** A global report still includes the unrelated expired claim when it has not been released. */
    const report = await inventory.read.reservationFeasibility(time3);
    expect(report.groups).toEqual([{
      itemId: item.itemId, axisId: "weight", reservationIds: hasRealDebt ? ["B"] : ["A", "B"],
      requested: parseQuantity(hasRealDebt ? "1" : "2", "kg"),
      fulfillable: parseQuantity("1", "kg"), shortage: parseQuantity(hasRealDebt ? "0" : "1", "kg"),
    }]);
    /** Prove the rejected two-kilogram request fits when B's competing demand is absent. */
    await inventory.reservations.release({ operationId: "axis-release-b-control", reservationId: "B", occurredAtEpochMs: time3 });
    const unopposed = await inventory.reservations.reserve({
      ...command, operationId: "axis-competing-b", reservationId: "competing-B",
      /** Retain exactly the quantity rejected while B was active. */
      requested: parseQuantity("2", "kg"),
    });
    expect(unopposed.reservation.requested).toEqual(parseQuantity("2", "kg"));
    expect(await inventory.read.positions({ itemId: item.itemId })).toEqual(physical);
  });

/** Seed real expiring loose stock beside a shared intact ten-piece package on either supported route. */
async function createExpiryPackageCompetitionFixture(canonical: boolean) {
  const item = defineScalarInventoryItem({
    itemId: "expiry-package", revisionId: "expiry-package-v1", axisId: "pieces", unit: "piece",
  });
  const packaging = defineScalarInventoryPackaging({
    revisionId: "expiry-package-ten", item, packageUnit: "box", contains: "10",
  });
  const catalog = defineInventoryCatalog({
    itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId }, packagingRevisions: [packaging],
  });
  const storage = createInMemoryInventoryDurableStorage();
  /** Advance actual durable record time as well as the reservation's authored occurrence time. */
  let recordedAtEpochMs = time1;
  const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage, catalog, {
    /** The same public clock determines both publication cuts in this fixture. */
    nowEpochMs: () => recordedAtEpochMs,
  });
  const store = { itemId: item.itemId, placementNodeId: "store" };
  await inventory.stock.receive({
    operationId: "expiry-package-a", occurredAtEpochMs: time0,
    to: { ...store, lotId: "a" }, amount: stockAmount("1", "piece"), lot: { expiresAtEpochMs: time2 },
  });
  await inventory.stock.receive({
    operationId: "expiry-package-b", occurredAtEpochMs: time0,
    to: { ...store, lotId: "b" }, amount: stockAmount("1", "piece"),
  });
  await inventory.stock.receive({
    operationId: "expiry-package-pack", occurredAtEpochMs: time0,
    to: { ...store, lotId: "pack" }, amount: packageAmount(1, packaging.revisionId),
  });
  /** All three physical rows remain after expiry; only loose lot a becomes unusable. */
  const physical = await inventory.read.positions({ itemId: item.itemId });
  expect(physical).toHaveLength(3);
  expect(physical.map((row) => [row.key.lotId, row.key.packagingRevisionId, row.measurements.primary.quantity]))
    .toEqual(expect.arrayContaining([
      ["a", undefined, parseQuantity("1", "piece")],
      ["b", undefined, parseQuantity("1", "piece")],
      ["pack", packaging.revisionId, parseQuantity("10", "piece")],
    ]));
  return {
    /** Backing adapter exposes the exact publication head independently of the selected route. */
    storage,
    /** Public command/read surface for native or canonical publication. */
    inventory,
    /** Exact physical revision shared by both claims. */
    itemRevisionId: item.revisionId,
    /** First claim may use expiring loose a or the intact package. */
    selectorA: { itemId: item.itemId, placementNodeIds: ["store"], lotIds: ["a", "pack"] },
    /** Second claim may use usable loose b or the same intact package. */
    selectorB: { itemId: item.itemId, placementNodeIds: ["store"], lotIds: ["b", "pack"] },
    /** Move the public record clock beyond the real lot expiry. */
    advancePastExpiry: () => { recordedAtEpochMs = time3; },
  };
}

/** A shared package neither one-piece claim can draw must not connect their independent loose stock. */
it.each([false, true])("admits disjoint one-piece package selectors after expiry (canonical: %s)", async (canonical) => {
  const { storage, inventory, itemRevisionId, selectorA, selectorB, advancePastExpiry } =
    await createExpiryPackageCompetitionFixture(canonical);
  const first = await inventory.reservations.reserve({
    operationId: "expiry-package-reserve-a", reservationId: "A", itemRevisionId,
    selector: selectorA, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  expect(first.receipt.recordedAtEpochMs).toBe(time1);
  advancePastExpiry();
  expect((await inventory.read.reservationFeasibility()).status).toBe(InventoryReservationFeasibilityStatus.Shortage);
  const before = storage.readSegmentedStockHead();
  const physical = await inventory.read.positions({ itemId: selectorA.itemId });
  const second = await inventory.reservations.reserve({
    operationId: "expiry-package-reserve-b", reservationId: "B", itemRevisionId,
    selector: selectorB, requested: parseQuantity("1", "piece"), createdAtEpochMs: time3,
  });
  expect(second.receipt.recordedAtEpochMs).toBe(time3);
  expect(second.reservation).toMatchObject({
    reservationId: "B", status: InventoryReservationStatus.Active, requested: parseQuantity("1", "piece"),
  });
  expect(await inventory.read.reservation("A")).toEqual(first.reservation);
  expect(await inventory.read.reservation("B")).toEqual(second.reservation);
  const report = await inventory.read.reservationFeasibility();
  expect(report.status).toBe(InventoryReservationFeasibilityStatus.Shortage);
  /** Admission of B must retain A's shortage and both claims in the complete public report. */
  expect(report.groups).toEqual([{
    itemId: selectorA.itemId, axisId: "pieces", reservationIds: ["A", "B"],
    requested: parseQuantity("2", "piece"), fulfillable: parseQuantity("1", "piece"), shortage: parseQuantity("1", "piece"),
  }]);
  expect(storage.readSegmentedStockHead()).toEqual({ ...before, worldRevision: before.worldRevision + 1 });
  expect(await inventory.read.positions({ itemId: selectorA.itemId })).toEqual(physical);
});

/** Both ten-piece claims can draw the same whole package, so its genuine competition edge must remain. */
it.each([false, true])("rejects actual whole-package competition after expiry (canonical: %s)", async (canonical) => {
  const { storage, inventory, itemRevisionId, selectorA, selectorB, advancePastExpiry } =
    await createExpiryPackageCompetitionFixture(canonical);
  const first = await inventory.reservations.reserve({
    operationId: "expiry-package-reserve-a", reservationId: "A", itemRevisionId,
    selector: selectorA, requested: parseQuantity("10", "piece"), createdAtEpochMs: time1,
  });
  expect(first.receipt.recordedAtEpochMs).toBe(time1);
  advancePastExpiry();
  expect((await inventory.read.reservationFeasibility()).status).toBe(InventoryReservationFeasibilityStatus.Feasible);
  const before = storage.readSegmentedStockHead();
  const physical = await inventory.read.positions({ itemId: selectorA.itemId });
  await expect(inventory.reservations.reserve({
    operationId: "expiry-package-reserve-b", reservationId: "B", itemRevisionId,
    selector: selectorB, requested: parseQuantity("10", "piece"), createdAtEpochMs: time3,
  })).rejects.toThrow("cannot all be fulfilled");
  expect(await inventory.read.reservation("A")).toEqual(first.reservation);
  expect(await inventory.read.reservation("B")).toBeUndefined();
  expect(await storage.readOperation("expiry-package-reserve-b")).toBeUndefined();
  expect(storage.readSegmentedStockHead()).toEqual(before);
  expect(await inventory.read.positions({ itemId: selectorA.itemId })).toEqual(physical);
});

it.each([
  { requested: 400001, triples: 1, fulfillable: 400000 },
  { requested: 400002, triples: 2, fulfillable: 400002 },
])("prunes smaller single-claim picks only when later packs cannot improve $requested", async ({
  requested, triples, fulfillable,
}) => {
  const item = defineScalarInventoryItem({ itemId: "packed", revisionId: "packed-v1", axisId: "pieces", unit: "piece" });
  const quad = defineScalarInventoryPackaging({ revisionId: "quad", item, packageUnit: "box", contains: "4" });
  const triple = defineScalarInventoryPackaging({ revisionId: "triple", item, packageUnit: "box", contains: "3" });
  const catalog = defineInventoryCatalog({
    itemRevisions: [item], activeItemRevisionIds: { packed: item.revisionId }, packagingRevisions: [quad, triple],
  });
  const inventory = createTestInventory(undefined, catalog);
  const position = { itemId: item.itemId, placementNodeId: "store" };
  const loose = { ...position, lotId: "loose" };
  await inventory.stock.receiveMany({ operationId: "single-claim-stock", occurredAtEpochMs: time0, lines: [
    { to: { ...position, lotId: "quad" }, amount: packageAmount(100001, quad.revisionId) },
    { to: { ...position, lotId: "triple" }, amount: packageAmount(triples, triple.revisionId) },
    { to: loose, amount: stockAmount("1", "piece") },
  ] });
  await inventory.reservations.reserve({
    reservationId: "single-claim", operationId: "single-claim-reserve", itemRevisionId: item.revisionId,
    selector: { itemId: item.itemId, placementNodeIds: ["store"] },
    requested: parseQuantity(String(requested), "piece"), createdAtEpochMs: time1,
  });
  await inventory.stock.issue({
    operationId: "single-claim-issue", occurredAtEpochMs: time2, from: loose, amount: stockAmount("1", "piece"),
  });
  expect((await inventory.read.reservationFeasibility()).groups).toMatchObject([{
    fulfillable: parseQuantity(String(fulfillable), "piece"),
    shortage: parseQuantity(String(requested - fulfillable), "piece"),
  }]);
});

it("keeps a large supported whole-stock assignment within the runtime stack", async () => {
  const item = defineScalarInventoryItem({ itemId: "packed", revisionId: "packed-v1", axisId: "pieces", unit: "piece" });
  const pack = defineScalarInventoryPackaging({ revisionId: "single", item, packageUnit: "box", contains: "1" });
  const catalog = defineInventoryCatalog({
    itemRevisions: [item], activeItemRevisionIds: { packed: item.revisionId }, packagingRevisions: [pack],
  });
  const inventory = createTestInventory(undefined, catalog);
  const position = { itemId: item.itemId, placementNodeId: "store" };
  const selector = { itemId: item.itemId, placementNodeIds: ["store"] };
  await inventory.stock.receive({ operationId: "loose", occurredAtEpochMs: time0, to: position, amount: stockAmount("64", "piece") });
  for (let index = 0; index < 64; index += 1) {
    const reservationId = `claim-${index}`;
    await inventory.reservations.reserve({
      operationId: reservationId, reservationId, itemRevisionId: item.revisionId, selector,
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
    });
  }
  await inventory.stock.receiveMany({
    operationId: "whole-stock", occurredAtEpochMs: time1,
    lines: Array.from({ length: 120 }, (_, index) => ({
      to: { ...position, lotId: `pack-${index}` }, amount: packageAmount(1, pack.revisionId),
    })),
  });
  await inventory.stock.issue({ operationId: "issue-loose", occurredAtEpochMs: time2, from: position, amount: stockAmount("64", "piece") });
  const report = await inventory.read.reservationFeasibility();
  expect(report.groups[0]?.fulfillable).toEqual(parseQuantity("64", "piece"));
  expect(report.groups[0]?.shortage).toEqual(parseQuantity("0", "piece"));
});

it.each([false, true])("reports each broad claim's whole-piece shortfall after loose stock is issued (canonical: %s)", async (canonical) => {
  const item = defineScalarInventoryItem({ itemId: "paired", revisionId: "paired-v1", axisId: "pieces", unit: "piece" });
  const pair = defineScalarInventoryPackaging({ revisionId: "pair", item, packageUnit: "box", contains: "2" });
  const triple = defineScalarInventoryPackaging({ revisionId: "triple", item, packageUnit: "box", contains: "3" });
  const catalog = defineInventoryCatalog({
    itemRevisions: [item], activeItemRevisionIds: { paired: item.revisionId }, packagingRevisions: [pair, triple],
  });
  const store = { itemId: item.itemId, placementNodeId: "store" };
  for (const { rows, claims, losses } of [
    { rows: [{ lot: "even", packaging: pair, packs: 4, loose: "2" }], claims: [["even", 3], ["even", 3]], losses: [["even", 1], ["even", 2]] },
    { rows: [{ lot: "even", packaging: pair, packs: 100_004, loose: "2" }], claims: [["even", 100_003], ["even", 100_003]],
      losses: [["even", 1], ["even", 2]] },
    { rows: [{ lot: "even", packaging: pair, packs: 50_002, loose: "1" }, { lot: "three", packaging: triple, packs: 50_002, loose: "1" }],
      claims: [["even", 100_003], ["three", 150_004]], losses: [["even", 1], ["three", 2]] },
    { rows: [{ lot: "even", packaging: pair, packs: 100_004, loose: "1" }, { lot: "spare", packaging: pair, packs: 0, loose: "2" }],
      claims: [["even", 100_003], ["spare", 1]], losses: [["even", 1]] },
  ] as const) {
    // A failpoint routes reference writes through the canonical staged coordinator.
    const storage = createInMemoryInventoryDurableStorage(canonical ? { failpoint: () => undefined } : {});
    const inventory = createTestInventory(storage, catalog);
    await inventory.stock.receiveMany({
      operationId: "receive-pairs-and-loose", occurredAtEpochMs: time0,
      lines: rows.flatMap(({ lot, packaging, packs, loose }) => [
        ...(packs > 0 ? [{ to: { ...store, lotId: lot }, amount: packageAmount(packs, packaging.revisionId) }] : []),
        { to: { ...store, lotId: `${lot}-loose` }, amount: stockAmount(loose, "piece") },
      ]),
    });
    let totalRequested = 0;
    for (const [index, [lot, demand]] of claims.entries()) {
      totalRequested += demand;
      const selector = { itemId: item.itemId, placementNodeIds: ["store"], lotIds: [lot, `${lot}-loose`] };
      await inventory.reservations.reserve({
        operationId: `reserve-${index}`, reservationId: `hold-${index}`, itemRevisionId: item.revisionId,
        selector, requested: parseQuantity(String(demand), "piece"), createdAtEpochMs: time1,
      });
    }
    expect((await inventory.read.reservationFeasibility()).status).toBe(InventoryReservationFeasibilityStatus.Feasible);
    for (const [lot, shortage] of losses) {
      await inventory.stock.issue({
        operationId: `issue-loose-${shortage}`, occurredAtEpochMs: time2,
        from: { ...store, lotId: `${lot}-loose` }, amount: stockAmount("1", "piece"),
      });
      expect(await inventory.read.reservationFeasibility()).toMatchObject({
        status: InventoryReservationFeasibilityStatus.Shortage,
        groups: [{
          requested: parseQuantity(String(totalRequested), "piece"),
          fulfillable: parseQuantity(String(totalRequested - shortage), "piece"),
          shortage: parseQuantity(String(shortage), "piece"),
        }],
      });
    }
  }
});

it.each([false, true])("bounds mixed whole increments after loose stock is issued (canonical: %s)", async (canonical) => {
  const item = defineScalarInventoryItem({ itemId: "mixed", revisionId: "mixed-v1", axisId: "pieces", unit: "piece" });
  const four = defineScalarInventoryPackaging({ revisionId: "four", item, packageUnit: "box", contains: "4" });
  const seven = defineScalarInventoryPackaging({ revisionId: "seven", item, packageUnit: "box", contains: "7" });
  const catalog = defineInventoryCatalog({
    itemRevisions: [item], activeItemRevisionIds: { mixed: item.revisionId }, packagingRevisions: [four, seven],
  });
  const storage = createInMemoryInventoryDurableStorage(canonical ? { failpoint: () => undefined } : {});
  const inventory = createTestInventory(storage, catalog);
  const store = { itemId: item.itemId, placementNodeId: "store" };
  const loose = { ...store, lotId: "loose" };
  await inventory.stock.receiveMany({
    operationId: "receive-mixed-increments", occurredAtEpochMs: time0,
    lines: [
      { to: { ...store, lotId: "four" }, amount: packageAmount(200_000, four.revisionId) },
      { to: { ...store, lotId: "seven" }, amount: packageAmount(1, seven.revisionId) },
      { to: loose, amount: stockAmount("3", "piece") },
    ],
  });
  const requested = parseQuantity("800002", "piece");
  await inventory.reservations.reserve({
    operationId: "reserve-mixed-increments", reservationId: "hold", itemRevisionId: item.revisionId,
    selector: { itemId: item.itemId, placementNodeIds: ["store"] }, requested, createdAtEpochMs: time1,
  });
  expect((await inventory.read.reservationFeasibility()).status).toBe(InventoryReservationFeasibilityStatus.Feasible);

  // Taking the seven-piece package leaves a worse remainder than skipping it.
  for (const shortage of [0, 1, 2]) {
    await inventory.stock.issue({
      operationId: `issue-mixed-loose-${shortage}`, occurredAtEpochMs: time2,
      from: loose, amount: stockAmount("1", "piece"),
    });
    expect((await inventory.read.reservationFeasibility()).groups).toMatchObject([{
      requested, fulfillable: parseQuantity(String(800_002 - shortage), "piece"),
      shortage: parseQuantity(String(shortage), "piece"),
    }]);
  }
  expect(await inventory.read.reservation("hold")).toMatchObject({ requested, status: InventoryReservationStatus.Active });
});

/** Runtime and durable adapter after physical loss leaves only claim c1 short. */
interface ReservationShortageFixture {
  /** Real application-facing InventoryOnce facade. */
  readonly inventory: InventoryOnce;
  /** Reference durable adapter used to inspect frozen operation and event truth. */
  readonly storage: InMemoryInventoryDurableStorage;
}

it("replays the matching operation after the last canonical revision conflict", async () => {
  const catalog = createTabletCatalog();
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createTestInventory(storage, catalog);
  const amount = stockAmount("1", "piece");
  await inventory.stock.receive({ operationId: "canonical-race-stock", occurredAtEpochMs: time0,
    to: loosePosition("store"), amount });
  const operationId = "canonical-final-replay";
  const event = createInventoryTransferEvent({
    catalog, operationId, occurredAtEpochMs: time1, from: loosePosition("store"), toPlacementNodeId: "destination", amount,
  });
  const input = { catalog, storage, operationId, intentFingerprint: "same-transfer", clock: clockAt(time3),
    deficitPolicy: InventoryDeficitPolicy.Reject, maxRevisionRetries: 1,
    /** Plan the same physical operation in both contenders. */
    plan: () => ({ event }) };
  const begin = storage.begin.bind(storage);
  const before = (await storage.readWorld()).revision;
  let won: Awaited<ReturnType<typeof commitInventoryOperation>> | undefined;
  vi.spyOn(storage, "begin").mockImplementationOnce(async (request) => {
    await inventory.stock.receive({ operationId: "canonical-intervening-stock", occurredAtEpochMs: time1,
      to: loosePosition("elsewhere"), amount });
    try {
      return await begin(request);
    } catch (error) {
      if (!(error instanceof InventoryWorldRevisionConflictError)) throw error;
      won = await commitInventoryOperation(input);
      throw error;
    }
  });
  const replay = await commitInventoryOperation(input);
  expect(won?.replayed).toBe(false);
  expect(replay).toEqual({ ...won, replayed: true });
  expect(replay.world.revision).toBe(before + 2);
});

/** Build the exact ReservationScope release counterexample through public calls. */
async function createReservationShortageFixture(
  secondClaimExpiresAtEpochMs?: number
): Promise<ReservationShortageFixture> {
  const storage = createInMemoryInventoryDurableStorage();
  let recordedAtEpochMs = time1;
  const inventory = createTestInventory(
    storage,
    createTabletCatalog(),
    {
      /** Let the fixture cross the optional c2 expiry before recording physical loss. */
      nowEpochMs: () => recordedAtEpochMs,
    }
  );
  await inventory.stock.receiveMany({
    operationId: "closure:init:receive",
    occurredAtEpochMs: time0,
    lines: [
      { to: loosePosition("u1"), amount: stockAmount("1", "piece") },
      { to: loosePosition("u2"), amount: stockAmount("1", "piece") },
    ],
  });
  await inventory.reservations.reserve({
    reservationId: "c1",
    operationId: "closure:reserve:c1",
    itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["u1"] },
    requested: parseQuantity("1", "piece"),
    createdAtEpochMs: time1,
  });
  await inventory.reservations.reserve({
    reservationId: "c2",
    operationId: "closure:reserve:c2",
    itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["u2"] },
    requested: parseQuantity("1", "piece"),
    createdAtEpochMs: time1,
    ...(secondClaimExpiresAtEpochMs === undefined
      ? {}
      : { expiresAtEpochMs: secondClaimExpiresAtEpochMs }),
  });
  recordedAtEpochMs = time3;
  await inventory.stock.scrap({
    operationId: "closure:physical-loss:u1",
    occurredAtEpochMs: time2,
    from: loosePosition("u1"),
    amount: stockAmount("1", "piece"),
    reason: "The u1 token was physically lost.",
  });
  expect(
    (await inventory.read.reservationFeasibility(time2)).status
  ).toBe(InventoryReservationFeasibilityStatus.Shortage);
  return { inventory, storage };
}

/** Return every current primary stock quantity in deterministic world-row order. */
function primaryStockAmounts(inventory: InventoryOnce): Promise<readonly number[]> {
  return inventory.read.world().then((world) =>
    Object.values(world.projection.positions).map(
      (position) => position.measurements.primary.quantity.amountMinor
    )
  );
}

describe("reservation closure through an existing shortage", () => {
  it("releases one claim while an unrelated claim remains short and freezes retries", async () => {
    const { inventory, storage } = await createReservationShortageFixture();
    const before = await inventory.read.world();
    const operationCountBefore = Object.keys(before.projection.events).length;
    const command = {
      reservationId: "c2",
      operationId: "closure:release:c2",
      occurredAtEpochMs: time2,
    };

    const released = await inventory.reservations.release(command);
    const frozenRelease = structuredClone(released);
    const after = await inventory.read.world();
    expect(released).toMatchObject({
      replayed: false,
      reservation: { reservationId: "c2", status: InventoryReservationStatus.Released },
    });
    expect(after.projection).toEqual(before.projection);
    expect(Object.keys(after.projection.events)).toHaveLength(
      operationCountBefore
    );
    expect(
      (await inventory.read.reservationFeasibility(time2)).groups[0]
    ).toMatchObject({
      reservationIds: ["c1"],
      requested: { amountMinor: 1 },
      fulfillable: { amountMinor: 0 },
      shortage: { amountMinor: 1 },
    });
    expect(await primaryStockAmounts(inventory)).toEqual([1]);
    expect((await primaryStockAmounts(inventory)).every((amount) => amount >= 0)).toBe(
      true
    );

    const replayed = await inventory.reservations.release(command);
    expect(replayed).toMatchObject({
      replayed: true,
      reservation: { reservationId: "c2", status: InventoryReservationStatus.Released },
    });
    expect(replayed.receipt).toEqual(frozenRelease.receipt);
    expect(replayed.reservation).toEqual(frozenRelease.reservation);
    expect(await inventory.read.world()).toEqual(after);
    await expect(
      inventory.reservations.release({ ...command, occurredAtEpochMs: time3 })
    ).rejects.toThrow("retried with changed intent");
    const durableOperation = await storage.readOperation(command.operationId);
    expect(durableOperation).toMatchObject({
      receipt: { reservationId: "c2" },
    });
    expect(durableOperation).not.toHaveProperty("event");
    expect(durableOperation?.receipt).not.toHaveProperty("eventId");
  });

  it("expires one claim at its canonical boundary while the other claim stays short", async () => {
    const { inventory } = await createReservationShortageFixture(time2);
    const before = await inventory.read.world();

    await expect(inventory.reservations.expire({
      reservationId: "c2",
      operationId: "closure:premature-expire:c2",
      occurredAtEpochMs: time1,
    })).rejects.toThrow("has not reached its expiry time");
    expect(await inventory.read.world()).toEqual(before);
    const command = {
      reservationId: "c2",
      operationId: "closure:expire:c2",
      occurredAtEpochMs: time2,
    };
    const expired = await inventory.reservations.expire(command);
    const frozenExpiry = structuredClone(expired);

    expect(expired).toMatchObject({
      replayed: false,
      reservation: { reservationId: "c2", status: InventoryReservationStatus.Expired },
    });
    expect((await inventory.read.world()).projection).toEqual(before.projection);
    expect(
      (await inventory.read.reservationFeasibility(time2)).status
    ).toBe(InventoryReservationFeasibilityStatus.Shortage);
    const after = await inventory.read.world();
    const replayed = await inventory.reservations.expire(command);
    expect(replayed.replayed).toBe(true);
    expect(replayed.receipt).toEqual(frozenExpiry.receipt);
    expect(replayed.reservation).toEqual(frozenExpiry.reservation);
    expect(await inventory.read.world()).toEqual(after);
    await expect(inventory.reservations.expire({ ...command, occurredAtEpochMs: time3 }))
      .rejects.toThrow("retried with changed intent");
  });

  it("retains the original release receipt after a later claim closure advances the world", async () => {
    const { inventory } = await createReservationShortageFixture();
    const command = { reservationId: "c2", operationId: "closure:old-receipt:c2", occurredAtEpochMs: time2 };
    const frozenRelease = structuredClone(await inventory.reservations.release(command));
    await inventory.reservations.release({ reservationId: "c1", operationId: "closure:later-release:c1", occurredAtEpochMs: time3 });
    const latestWorld = await inventory.read.world();
    expect(latestWorld.revision).toBeGreaterThan(frozenRelease.receipt.worldRevision);
    const replayed = await inventory.reservations.release(command);
    expect(replayed.replayed).toBe(true);
    expect(replayed.receipt).toEqual(frozenRelease.receipt);
    expect(replayed.reservation).toEqual(frozenRelease.reservation);
    expect(await inventory.read.world()).toEqual(latestWorld);
  });

  it("admits disjoint claims during shortage while rejecting overcommitment of their shared stock", async () => {
    const { inventory } = await createReservationShortageFixture();
    const before = await inventory.read.world();

    await inventory.stock.receive({
      operationId: "closure:unrelated-receive",
      occurredAtEpochMs: time2,
      to: loosePosition("u2"),
      amount: stockAmount("1", "piece"),
    });
    const selector = { itemId: "item-a", placementNodeIds: ["u2"] };
    expect(await inventory.read.positions(selector)).toMatchObject([{ measurements: { primary: { quantity: parseQuantity("2", "piece") } } }]);
    await expect(
      inventory.reservations.reserve({
        reservationId: "c3",
        operationId: "closure:unrelated-reserve",
        itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a", placementNodeIds: ["u2"] },
        requested: parseQuantity("1", "piece"),
        createdAtEpochMs: time2,
      })
    ).resolves.toMatchObject({ reservation: { status: InventoryReservationStatus.Active } });
    await expect(
      inventory.reservations.refine({
        reservationId: "c2",
        operationId: "closure:unrelated-refine",
        selector: {
          itemId: "item-a", placementNodeIds: ["u2"],
          /** This is a genuine refinement of c2's previous placement-only scope. */
          lot: { kind: InventoryOptionalIdentityConstraintKind.Absent },
        },
        occurredAtEpochMs: time2,
      })
    ).resolves.toMatchObject({ reservation: {
      status: InventoryReservationStatus.Active,
      selector: { lot: { kind: InventoryOptionalIdentityConstraintKind.Absent } },
    } });
    await expect(inventory.reservations.reserve({
      reservationId: "c4", operationId: "closure:overcommit:u2", itemRevisionId: "item-a-v2",
      selector, requested: parseQuantity("1", "piece"), createdAtEpochMs: time2,
    })).rejects.toThrow("cannot all be fulfilled");
    await inventory.stock.issue({
      operationId: "closure:unrelated-issue",
      occurredAtEpochMs: time2,
      from: loosePosition("u2"),
      amount: stockAmount("1", "piece"),
    });
    expect(await inventory.read.positions(selector)).toMatchObject([{ measurements: { primary: { quantity: parseQuantity("1", "piece") } } }]);
    const after = await inventory.read.world();
    expect(after.revision).toBe(before.revision + 4);
    expect(after.reservations.reservations.c1).toEqual(before.reservations.reservations.c1);
    expect(after.reservations.reservations.c3?.status).toBe(InventoryReservationStatus.Active);
    expect((await inventory.read.reservationFeasibility(time2)).groups[0]?.shortage).toEqual(parseQuantity("2", "piece"));
  });

  it("reports a disjoint placement shortfall without adding deficits outside either filter", async () => {
    const inventory = createTestInventory(undefined, undefined, undefined, InventoryDeficitPolicy.Record);
    await inventory.stock.receive({ operationId: "intersection-receipt", occurredAtEpochMs: time0,
      to: loosePosition("bin"), amount: stockAmount("1", "piece") });
    await inventory.placement.move({ operationId: "place-bin-in-scope", occurredAtEpochMs: time0, nodeId: "bin", into: "scope" });
    await inventory.reservations.reserve({
      operationId: "reserve-intersection", reservationId: "intersection", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["bin"], withinPlacementNodeIds: ["scope"] },
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
    });
    await inventory.placement.move({ operationId: "place-bin-elsewhere", occurredAtEpochMs: time2, nodeId: "bin", into: "outside" });
    for (const nodeId of ["unrelated-a", "unrelated-b"]) {
      await inventory.stock.issue({ operationId: `deficit-${nodeId}`, occurredAtEpochMs: time2,
        from: loosePosition(nodeId), amount: stockAmount(String(Number.MAX_SAFE_INTEGER), "piece") });
      expect(await inventory.read.positions({ itemId: "item-a", placementNodeIds: [nodeId] })).toMatchObject([{
        key: { placementNodeId: nodeId },
        measurements: { primary: { quantity: parseQuantity(String(-Number.MAX_SAFE_INTEGER), "piece") } },
      }]);
    }
    expect((await inventory.read.reservationFeasibility(time2)).groups).toMatchObject([{
      reservationIds: ["intersection"], shortage: parseQuantity("1", "piece"),
    }]);
  });

  it("rejects a forged release plan that changes an unrelated reservation row", async () => {
    const { inventory, storage } = await createReservationShortageFixture();
    const before = await inventory.read.world();

    await expect(
      commitInventoryOperation({
        catalog: createTabletCatalog(),
        storage,
        operationId: "closure:forged-release",
        intentFingerprint: "closure:forged-release:v1",
        clock: clockAt(time3),
        deficitPolicy: InventoryDeficitPolicy.Reject,
        /** Start from a real release, then forge an unrelated c1 terminal row. */
        plan: ({ world }) => {
          const valid = releaseInventoryReservation({
            book: world.reservations,
            operationId: "closure:forged-release",
            reservationId: "c2",
            occurredAtEpochMs: time2,
          });
          const first = valid.book.reservations.c1;
          if (first === undefined) throw new Error("Forged-plan fixture lost c1.");
          return {
            reservationId: "c2",
            reservationResult: {
              ...valid,
              book: {
                ...valid.book,
                reservations: {
                  ...valid.book.reservations,
                  c1: {
                    ...first,
                    status: InventoryReservationStatus.Released,
                    statusAtEpochMs: time2,
                    lastChangedAtEpochMs: time2,
                  },
                },
              },
            },
          };
        },
      })
    ).rejects.toThrow("changed or deleted an unrelated row");
    expect(await inventory.read.world()).toEqual(before);
    expect(await storage.readOperation("closure:forged-release")).toBeUndefined();
  });

  it("does not exempt a validated release bundled with a conserved physical event", async () => {
    const { inventory, storage } = await createReservationShortageFixture();
    const catalog = createTabletCatalog();
    const before = await inventory.read.world();

    await expect(
      commitInventoryOperation({
        catalog,
        storage,
        operationId: "closure:release-with-transfer",
        intentFingerprint: "closure:release-with-transfer:v1",
        clock: clockAt(time3),
        deficitPolicy: InventoryDeficitPolicy.Reject,
        /** Pair a valid close with a quantity-conserving event to prove event absence is required. */
        plan: ({ world }) => ({
          event: createInventoryTransferEvent({
            catalog,
            operationId: "closure:release-with-transfer",
            occurredAtEpochMs: time2,
            from: loosePosition("u2"),
            toPlacementNodeId: "u3",
            amount: stockAmount("1", "piece"),
          }),
          reservationResult: releaseInventoryReservation({
            book: world.reservations,
            operationId: "closure:release-with-transfer",
            reservationId: "c2",
            occurredAtEpochMs: time2,
          }),
          reservationId: "c2",
        }),
      })
    ).rejects.toThrow("cannot all be fulfilled");
    expect(await inventory.read.world()).toEqual(before);
    expect(
      await storage.readOperation("closure:release-with-transfer")
    ).toBeUndefined();
  });

  it("caps fulfillableBound per shared indivisible row so exact shortages do not exhaust the state limit", async () => {
    const item = defineScalarInventoryItem({ itemId: "shared-pack", revisionId: "shared-pack-v1", axisId: "pieces", unit: "piece" });
    const pair = defineScalarInventoryPackaging({ revisionId: "shared-pair", item, packageUnit: "box", contains: "2" });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { "shared-pack": item.revisionId }, packagingRevisions: [pair],
    });
    const inventory = createTestInventory(undefined, catalog);
    const store = { itemId: item.itemId, placementNodeId: "store" };
    await inventory.stock.receiveMany({
      operationId: "shared-row-receive",
      occurredAtEpochMs: time0,
      lines: [
        { to: { ...store, lotId: "shared-a" }, amount: packageAmount(25, pair.revisionId) },
        { to: { ...store, lotId: "shared-b" }, amount: packageAmount(25, pair.revisionId) },
        { to: { ...store, lotId: "spare" }, amount: packageAmount(100, pair.revisionId) },
        { to: { ...store, lotId: "loose" }, amount: stockAmount("1", "piece") },
      ],
    });
    // Start feasible with 50 pieces in each shared lot, while 5 broad claims each request 10.
    for (const lotId of ["shared-a", "shared-b"]) {
      for (let index = 0; index < 5; index += 1) {
        const reservationId = `${lotId}-claim-${index}`;
        await inventory.reservations.reserve({
          operationId: `reserve-${reservationId}`,
          reservationId,
          itemRevisionId: item.revisionId,
          selector: { itemId: item.itemId, placementNodeIds: ["store"], lotIds: [lotId] },
          requested: parseQuantity("10", "piece"),
          createdAtEpochMs: time1,
        });
      }
    }
    await inventory.reservations.reserve({
      operationId: "reserve-spare-claim",
      reservationId: "spare-claim",
      itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: ["store"], lotIds: ["spare", "loose"] },
      requested: parseQuantity("21", "piece"),
      createdAtEpochMs: time1,
    });
    // Reduce shared-a to 18 pieces and shared-b to 20 pieces so both shared rows enter an exact shortage.
    await inventory.stock.issue({
      operationId: "issue-shared-a-packs",
      occurredAtEpochMs: time2,
      from: { ...store, lotId: "shared-a", packagingRevisionId: pair.revisionId },
      amount: packageAmount(16, pair.revisionId),
    });
    await inventory.stock.issue({
      operationId: "issue-shared-b-packs",
      occurredAtEpochMs: time2,
      from: { ...store, lotId: "shared-b", packagingRevisionId: pair.revisionId },
      amount: packageAmount(15, pair.revisionId),
    });

    const report = await inventory.read.reservationFeasibility(time2);
    expect(report.status).toBe(InventoryReservationFeasibilityStatus.Shortage);
    expect(report.groups).toMatchObject([{
      requested: parseQuantity("121", "piece"),
      fulfillable: parseQuantity("59", "piece"),
      shortage: parseQuantity("62", "piece"),
    }]);
  });

  it("caps simultaneous indivisible shortage across disconnected claim components", async () => {
    const item = defineScalarInventoryItem({ itemId: "flow-pack", revisionId: "flow-pack-v1", axisId: "pieces", unit: "piece" });
    const pair = defineScalarInventoryPackaging({ revisionId: "flow-pair", item, packageUnit: "box", contains: "2" });
    const quad = defineScalarInventoryPackaging({ revisionId: "flow-quad", item, packageUnit: "case", contains: "4" });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { "flow-pack": item.revisionId }, packagingRevisions: [pair, quad],
    });
    const inventory = createTestInventory(undefined, catalog);
    const store = { itemId: item.itemId, placementNodeId: "store" };
    await inventory.stock.receiveMany({
      operationId: "flow-bound-receive",
      occurredAtEpochMs: time0,
      lines: [
        { to: { ...store, lotId: "X1" }, amount: packageAmount(1, pair.revisionId) },
        { to: { ...store, lotId: "X2" }, amount: packageAmount(1, pair.revisionId) },
        { to: { ...store, lotId: "Z" }, amount: packageAmount(2, pair.revisionId) },
        { to: { ...store, lotId: "Y" }, amount: packageAmount(100001, quad.revisionId) },
      ],
    });
    await inventory.reservations.reserve({
      operationId: "flow-reserve-a",
      reservationId: "claim-a",
      itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: ["store"], lotIds: ["X1", "X2"] },
      requested: parseQuantity("2", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.reserve({
      operationId: "flow-reserve-b",
      reservationId: "claim-b",
      itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: ["store"], lotIds: ["Z"] },
      requested: parseQuantity("2", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.reserve({
      operationId: "flow-reserve-c",
      reservationId: "claim-c",
      itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: ["store"], lotIds: ["Z"] },
      requested: parseQuantity("2", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.reserve({
      operationId: "flow-reserve-d",
      reservationId: "claim-d",
      itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: ["store"], lotIds: ["Y"] },
      requested: parseQuantity("400004", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.stock.issue({
      operationId: "flow-bound-issue-z",
      occurredAtEpochMs: time2,
      from: { ...store, lotId: "Z", packagingRevisionId: pair.revisionId },
      amount: packageAmount(1, pair.revisionId),
    });

    const report = await inventory.read.reservationFeasibility(time2);
    expect(report.status).toBe(InventoryReservationFeasibilityStatus.Shortage);
    expect(report.groups).toMatchObject([{
      requested: parseQuantity("400010", "piece"),
      fulfillable: parseQuantity("400008", "piece"),
      shortage: parseQuantity("2", "piece"),
    }]);
  });

  it("prunes competing large single-claim indivisible choices across shared positions", async () => {
    const item = defineScalarInventoryItem({ itemId: "prune-pack", revisionId: "prune-pack-v1", axisId: "pieces", unit: "piece" });
    const tri = defineScalarInventoryPackaging({ revisionId: "prune-tri", item, packageUnit: "tri", contains: "3" });
    const quad = defineScalarInventoryPackaging({ revisionId: "prune-quad", item, packageUnit: "quad", contains: "4" });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { "prune-pack": item.revisionId }, packagingRevisions: [tri, quad],
    });
    const inventory = createTestInventory(undefined, catalog);
    const store = { itemId: item.itemId, placementNodeId: "store" };
    await inventory.stock.receiveMany({
      operationId: "prune-receive",
      occurredAtEpochMs: time0,
      lines: [
        { to: { ...store, lotId: "X" }, amount: packageAmount(1, tri.revisionId) },
        { to: { ...store, lotId: "Y" }, amount: packageAmount(200000, quad.revisionId) },
        { to: { ...store, lotId: "Z" }, amount: stockAmount("2", "piece") },
      ],
    });
    await inventory.reservations.reserve({
      operationId: "prune-c1",
      reservationId: "claim-1",
      itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: ["store"] },
      requested: parseQuantity("400001", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.reserve({
      operationId: "prune-c2",
      reservationId: "claim-2",
      itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: ["store"] },
      requested: parseQuantity("400001", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.stock.issue({
      operationId: "prune-issue-z",
      occurredAtEpochMs: time2,
      from: { ...store, lotId: "Z" },
      amount: stockAmount("2", "piece"),
    });

    const report = await inventory.read.reservationFeasibility(time2);
    expect(report.status).toBe(InventoryReservationFeasibilityStatus.Shortage);
    expect(report.groups).toMatchObject([{
      requested: parseQuantity("800002", "piece"),
      fulfillable: parseQuantity("800000", "piece"),
      shortage: parseQuantity("2", "piece"),
    }]);
  });

  it("tightens indivisible bound by minimum unused pack when whole capacity narrowly exceeds demand", async () => {
    const item = defineScalarInventoryItem({ itemId: "min-unused-pack", revisionId: "min-unused-pack-v1", axisId: "pieces", unit: "piece" });
    const six = defineScalarInventoryPackaging({ revisionId: "min-six", item, packageUnit: "six", contains: "6" });
    const four = defineScalarInventoryPackaging({ revisionId: "min-four", item, packageUnit: "four", contains: "4" });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { "min-unused-pack": item.revisionId }, packagingRevisions: [six, four],
    });
    const inventory = createTestInventory(undefined, catalog);
    const store = { itemId: item.itemId, placementNodeId: "store" };
    await inventory.stock.receiveMany({
      operationId: "min-unused-receive",
      occurredAtEpochMs: time0,
      lines: [
        { to: { ...store, lotId: "S" }, amount: packageAmount(266667, six.revisionId) },
        { to: { ...store, lotId: "F" }, amount: packageAmount(200000, four.revisionId) },
        { to: { ...store, lotId: "L" }, amount: stockAmount("2", "piece") },
      ],
    });
    await inventory.reservations.reserve({
      operationId: "min-unused-c1",
      reservationId: "claim-1",
      itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: ["store"] },
      requested: parseQuantity("1200000", "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.reserve({
      operationId: "min-unused-c2",
      reservationId: "claim-2",
      itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: ["store"] },
      requested: parseQuantity("1200000", "piece"),
      createdAtEpochMs: time1,
    });
    const fullReport = await inventory.read.reservationFeasibility(time1);
    expect(fullReport.status).toBe(InventoryReservationFeasibilityStatus.Feasible);

    await inventory.stock.issue({
      operationId: "min-unused-issue-l",
      occurredAtEpochMs: time2,
      from: { ...store, lotId: "L" },
      amount: stockAmount("2", "piece"),
    });
    const shortReport = await inventory.read.reservationFeasibility(time2);
    expect(shortReport.status).toBe(InventoryReservationFeasibilityStatus.Shortage);
    expect(shortReport.groups).toMatchObject([{
      requested: parseQuantity("2400000", "piece"),
      fulfillable: parseQuantity("2399998", "piece"),
      shortage: parseQuantity("2", "piece"),
    }]);
  });
});


/** Global diagnostics keep independently admitted claim components separate at the solver boundary. */
it.each([false, true])("reports more than128 disjoint admitted claims at current and historical cuts (canonical=%s)", async (canonical) => {
  const catalog = createTabletCatalog();
  const storage = createInMemoryInventoryDurableStorage();
  /** A later public read observes an actual expiry without rewriting claim history. */
  let now = time1;
  const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage, catalog,
    { nowEpochMs: () => now }, InventoryDeficitPolicy.Record);
  const ids = Array.from({ length: 129 }, (_, index) => `component-${String(index).padStart(3, "0")}`);
  await inventory.stock.receiveMany({ operationId: "independent-report-stock", occurredAtEpochMs: time0,
    lines: ids.map((id, index) => ({
      to: { ...loosePosition("store"), lotId: id }, amount: stockAmount("1", "piece"),
      ...(index === 0 ? { lot: { expiresAtEpochMs: time2 } } : {}),
    })),
  });
  for (const id of ids) await inventory.reservations.reserve({
    operationId: `reserve-${id}`, reservationId: id, itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["store"], lotIds: [id] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  const before = storage.readSegmentedStockHead();
  const world = vi.spyOn(storage, "readWorld");
  if (!canonical) world.mockRejectedValue(new Error("Global native report requested the complete world."));
  try {
    const first = await inventory.read.reservationFeasibility(time1);
    expect(first.status).toBe(InventoryReservationFeasibilityStatus.Feasible);
    expect(first.groups).toHaveLength(1);
    expect(first.groups[0]).toMatchObject({ reservationIds: ids,
      requested: parseQuantity("129", "piece"), fulfillable: parseQuantity("129", "piece"), shortage: parseQuantity("0", "piece") });
    now = time3;
    const later = await inventory.read.reservationFeasibility();
    expect(later.status).toBe(InventoryReservationFeasibilityStatus.Shortage);
    expect(later.groups[0]).toMatchObject({ reservationIds: ids,
      requested: parseQuantity("129", "piece"), fulfillable: parseQuantity("128", "piece"), shortage: parseQuantity("1", "piece") });
    expect(await inventory.read.reservationFeasibility(time1)).toEqual(first);
    expect(storage.readSegmentedStockHead()).toEqual(before);
    if (!canonical) expect(world).not.toHaveBeenCalled();
  } finally { world.mockRestore(); }
});


/** A genuine shared debt pool retains backing excluded by both claims when global reporting partitions. */
it.each(["2", "5"])("retains unselected debt backing and exact allocations in a partitioned global report (debt=%s)",
  /** Retain the original feasible case and expose a real one-piece shortage after accepted claims. */
  async (debt) => {
  const item = defineScalarInventoryItem({ itemId: "report-debt", revisionId: "report-debt-v1", axisId: "pieces", unit: "piece" });
  const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } });
  const storage = createInMemoryInventoryDurableStorage();
  /** Advance accepted time only when new physical loss is published after all claims are admitted. */
  let now = time1;
  /** Use the real public producer with explicit Record policy for physical loss. */
  const inventory = createTestInventory(storage, catalog, {
    /** The stronger scenario publishes loss after the original admission cut. */
    nowEpochMs: () => now,
  }, InventoryDeficitPolicy.Record);
  const pool = { itemId: item.itemId, placementNodeId: "debt-pool" };
  /** These unrelated scopes force the same axis group past 128 independently admitted claims. */
  const peers = Array.from({ length: 127 }, (_, index) => `debt-peer-${String(index).padStart(3, "0")}`);
  await inventory.stock.receiveMany({
    operationId: "report-debt-receive", occurredAtEpochMs: time0,
    lines: [
      { to: { ...pool, lotId: "selected-a" }, amount: stockAmount("5", "piece") },
      { to: { ...pool, lotId: "selected-b" }, amount: stockAmount("3", "piece") },
      { to: { ...pool, lotId: "unselected-backing" }, amount: stockAmount("4", "piece") },
      ...peers.map((placementNodeId) => ({ to: { itemId: item.itemId, placementNodeId }, amount: stockAmount("1", "piece") })),
    ],
  });
  await inventory.stock.issue({
    operationId: "report-debt-physical-loss", occurredAtEpochMs: time0,
    from: { ...pool, lotId: "recorded-debt" }, amount: stockAmount("2", "piece"),
  });
  for (const [reservationId, lotId, requested] of [["debt-a", "selected-a", "5"], ["debt-b", "selected-b", "3"]] as const) {
    await inventory.reservations.reserve({
      operationId: `reserve-${reservationId}`, reservationId, itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: [pool.placementNodeId], lotIds: [lotId] },
      requested: parseQuantity(requested, "piece"), createdAtEpochMs: time1,
    });
  }
  const selected = await inventory.read.positions({ itemId: item.itemId, placementNodeIds: [pool.placementNodeId], lotIds: ["selected-b"] });
  expect(selected).toHaveLength(1);
  const selectedPosition = selected[0];
  if (selectedPosition === undefined) throw new Error("Expected the selected debt-pool allocation row.");
  const bound = await inventory.reservations.allocate({
    operationId: "bind-debt-b", reservationId: "debt-b", occurredAtEpochMs: time1,
    allocations: [{ position: selectedPosition.key, quantity: parseQuantity("3", "piece") }],
  });
  for (const reservationId of peers) {
    await inventory.reservations.reserve({
      operationId: `reserve-${reservationId}`, reservationId, itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: [reservationId] },
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
    });
  }
  if (debt === "5") {
    now = time2;
    await inventory.stock.scrap({
      /** One accepted physical-truth event deepens the existing debt after every admission. */
      operationId: "report-debt-later-loss",
      /** Preserve the original feasible historical cut. */
      occurredAtEpochMs: time2,
      /** Add real loss to the same unbacked lot in the shared direct-placement pool. */
      from: {
        /** Retain the item and direct placement whose positive backing is excluded by both claims. */
        ...pool,
        /** Keep the extra physical loss in the existing debt row. */
        lotId: "recorded-debt",
      },
      /** Five units of debt exceed four units of unselected backing by exactly one piece. */
      amount: stockAmount("3", "piece"),
      /** Explain this accepted physical loss without disguising it as a new admission. */
      reason: "Additional physical loss after accepted claims.",
    });
  }
  /** The public physical projection retains both real debt and its noneligible positive backing. */
  const poolRows = await inventory.read.positions({ itemId: item.itemId, placementNodeIds: [pool.placementNodeId] });
  expect(poolRows.find(({ key }) => key.lotId === "recorded-debt")?.measurements.primary.quantity).toEqual(parseQuantity("-" + debt, "piece"));
  expect(poolRows.find(({ key }) => key.lotId === "unselected-backing")?.measurements.primary.quantity).toEqual(parseQuantity("4", "piece"));
  expect(bound.reservation.allocations).toEqual([{ position: selectedPosition.key, quantity: parseQuantity("3", "piece") }]);
  const head = storage.readSegmentedStockHead();
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Partitioned debt reporting requested the complete world."));
  try {
    expect(await inventory.read.reservationFeasibility(now)).toEqual({
      /** Inspect the accepted physical-loss cut for the shortage variant. */
      atEpochMs: now,
      /** Ignoring the shared debt would incorrectly report the stronger case feasible. */
      status: debt === "5" ? InventoryReservationFeasibilityStatus.Shortage : InventoryReservationFeasibilityStatus.Feasible,
      /** Preserve all claims in the same global reservation-axis report. */
      groups: [{
        /** Keep the complete item identity. */
        itemId: item.itemId,
        /** All claims conserve the scalar piece axis. */
        axisId: "pieces",
        /** Every independent peer and both debt-connected claims must remain represented. */
        reservationIds: ["debt-a", "debt-b", ...peers].sort(),
        /** All 129 admitted claims retain their full exact demand. */
        requested: parseQuantity("135", "piece"),
        /** Unselected backing funds four of the five debt units before affecting selected capacity. */
        fulfillable: parseQuantity(debt === "5" ? "134" : "135", "piece"),
        /** The stronger case distinguishes retained debt from a debt-free mistaken report. */
        shortage: parseQuantity(debt === "5" ? "1" : "0", "piece"),
      }],
    });
    expect(await inventory.read.reservation("debt-b")).toEqual(bound.reservation);
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(world).not.toHaveBeenCalled();
  } finally {
    world.mockRestore();
  }
});

/** Independently scaled components must retain exact report digits when fractional stock expires. */
it("sums mixed decimal components exactly across expiry in a partitioned global report", async () => {
  const item = defineScalarInventoryItem({ itemId: "report-decimals", revisionId: "report-decimals-v1", axisId: "volume", unit: "ml" });
  const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } });
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createTestInventory(storage, catalog, clockAt(time1));
  /** Distinct placement pools create 129 components at three actual decimal scales. */
  const components = [
    ...Array.from({ length: 127 }, (_, index) => ({ id: `decimal-${String(index).padStart(3, "0")}`, amount: "1", expiring: false })),
    { id: "decimal-tenth", amount: "0.1", expiring: true },
    { id: "decimal-hundredth", amount: "0.01", expiring: true },
  ];
  await inventory.stock.receiveMany({
    operationId: "report-decimals-receive", occurredAtEpochMs: time0,
    lines: components.map(({ id, amount, expiring }) => ({
      to: { itemId: item.itemId, placementNodeId: id, lotId: id }, amount: stockAmount(amount, "ml"),
      ...(expiring ? { lot: { expiresAtEpochMs: time2 } } : {}),
    })),
  });
  for (const { id, amount } of components) {
    await inventory.reservations.reserve({
      operationId: `reserve-${id}`, reservationId: id, itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: [id] },
      requested: parseQuantity(amount, "ml"), createdAtEpochMs: time1,
    });
  }
  const reservationIds = components.map(({ id }) => id).sort();
  const head = storage.readSegmentedStockHead();
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Partitioned decimal reporting requested the complete world."));
  try {
    expect(await inventory.read.reservationFeasibility(time1)).toEqual({
      atEpochMs: time1, status: InventoryReservationFeasibilityStatus.Feasible,
      groups: [{ itemId: item.itemId, axisId: "volume", reservationIds,
        requested: parseQuantity("127.11", "ml"), fulfillable: parseQuantity("127.11", "ml"), shortage: parseQuantity("0.00", "ml") }],
    });
    expect(await inventory.read.reservationFeasibility(time2)).toEqual({
      atEpochMs: time2, status: InventoryReservationFeasibilityStatus.Shortage,
      groups: [{ itemId: item.itemId, axisId: "volume", reservationIds,
        requested: parseQuantity("127.11", "ml"), fulfillable: parseQuantity("127.00", "ml"), shortage: parseQuantity("0.11", "ml") }],
    });
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(world).not.toHaveBeenCalled();
  } finally {
    world.mockRestore();
  }
});

/** Total eligible rows can cross the single-solver limit even when just two claims are disconnected. */
it("partitions two disconnected claims with 514 eligible rows in a global report", async () => {
  const item = defineScalarInventoryItem({ itemId: "report-rows", revisionId: "report-rows-v1", axisId: "pieces", unit: "piece" });
  const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } });
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createTestInventory(storage, catalog, clockAt(time1));
  const scopes = ["row-left", "row-right"];
  /** Each independent admission needs all 257 distinct lot rows inside its own direct placement scope. */
  const lines = scopes.flatMap((placementNodeId) => Array.from({ length: 257 }, (_, index) => ({
    to: { itemId: item.itemId, placementNodeId, lotId: `${placementNodeId}-${index}` }, amount: stockAmount("1", "piece"),
  })));
  await inventory.stock.receiveMany({ operationId: "report-rows-receive", occurredAtEpochMs: time0, lines });
  for (const reservationId of scopes) {
    expect(await inventory.read.positions({ itemId: item.itemId, placementNodeIds: [reservationId] })).toHaveLength(257);
    await inventory.reservations.reserve({
      operationId: `reserve-${reservationId}`, reservationId, itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: [reservationId] },
      requested: parseQuantity("257", "piece"), createdAtEpochMs: time1,
    });
  }
  const head = storage.readSegmentedStockHead();
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Partitioned row reporting requested the complete world."));
  try {
    expect(await inventory.read.reservationFeasibility(time1)).toEqual({
      atEpochMs: time1, status: InventoryReservationFeasibilityStatus.Feasible,
      groups: [{ itemId: item.itemId, axisId: "pieces", reservationIds: scopes,
        requested: parseQuantity("514", "piece"), fulfillable: parseQuantity("514", "piece"), shortage: parseQuantity("0", "piece") }],
    });
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(world).not.toHaveBeenCalled();
  } finally {
    world.mockRestore();
  }
});


/** Only a storable package take may connect otherwise independent reservation claims. */
it.each([[false, "1"], [true, "1"], [false, "11"], [true, "11"]] as const)("uses exact package split capacity for competition (canonical=%s, requested=%s)",
/** Exercise both supported publication routes with the same exact stock restrictions. */
async (canonical, requestedText) => {
  /** Require an independent volume whose exact split restricts whole-package issue counts. */
  const item = defineInventoryItem({
    ...defineScalarInventoryItem({
      /** Select the retained item identity supplied by this fixture. */
      itemId: "split-component",
      /** Give this immutable definition its exact retained identity. */
      revisionId: "split-component-v1",
      /** Select the conserved measurement axis for this exact quantity. */
      axisId: "pieces",
      /** Name the physical unit for this measurement axis. */
      unit: "piece"
    }),
    /** Retain the measured volume that constrains exact package splits. */
    independentAxes: [{
        /** Select the conserved measurement axis for this exact quantity. */
        axisId: "volume",
        /** Conserve this measured axis independently of the primary piece count. */
        role: InventoryMeasurementAxisRole.Independent,
        /** Name the physical unit for this measurement axis. */
        unit: unitCode("L"),
        /** Require this independent measurement on every public stock receipt. */
        requirement: InventoryMeasurementRequirement.Required,
      }],
  });
  /** Twenty packages and the 1.000000000000001 L one-package debit are storable; the 19.000000000000019 L remainder is not. */
  const packaging = defineInventoryPackaging({
    /** Select the retained item identity supplied by this fixture. */
    itemId: item.itemId,
    /** Bind this definition, row or command to its exact immutable item revision. */
    itemRevisionId: item.revisionId,
    /** Give this immutable definition its exact retained identity. */
    revisionId: "split-component-box",
    /** Name the package count unit while retaining exact revision identity. */
    packageUnit: unitCode("box"),
    /** Freeze the per-package quantities on both measurement axes. */
    fixedContents: inventoryMeasurementVector({
      /** Select the conserved measurement axis for this exact quantity. */
      axisId: "pieces",
      /** Retain the complete exact amount, decimal scale and unit. */
      quantity: parseQuantity("1", "piece")
    }, [{
        /** Select the conserved measurement axis for this exact quantity. */
        axisId: "volume",
        /** Retain the complete exact amount, decimal scale and unit. */
        quantity: parseQuantity("1.000000000000001", "L"),
      }]),
  }, item);
  /** One current item and package definition serves both publication routes. */
  const catalog = defineInventoryCatalog({
    /** Supply the fixture's immutable item definition. */
    itemRevisions: [item],
    /** Choose the same current item definition on both publication routes. */
    activeItemRevisionIds: {
      /** Select this item's one active immutable revision. */
      [item.itemId]: item.revisionId
    },
    /** Supply the exact package definition used by the shared stock. */
    packagingRevisions: [packaging],
  });
  /** Retain the same durable publisher for public operations and atomicity observations. */
  const storage = createInMemoryInventoryDurableStorage();
  /** Cross the accepted expiry with the real durable publication clock. */
  let recordedAtEpochMs = time1;
  /** Advance only the accepted publication clock after the first claim is admitted. */
  const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage, catalog, {
    /** Read the accepted durable clock for this operation. */
    nowEpochMs: () => recordedAtEpochMs,
  });
  /** All rows share one pool while their lots keep the loose claims disjoint. */
  const store = {
    /** Select the retained item identity supplied by this fixture. */
    itemId: item.itemId,
    /** Place this exact row in the named physical stock pool. */
    placementNodeId: "store"
  };
  /** Each loose row satisfies one piece without drawing from the shared package row. */
  const loose = measuredStockAmount("1", "piece", [{
      /** Select the conserved measurement axis for this exact quantity. */
      axisId: "volume",
      /** Supply the exact authored decimal value for this independent measurement. */
      value: "1",
      /** Name the physical unit for this measurement axis. */
      unit: "L"
    }]);
  await inventory.stock.receive({
    /** Give this authored operation its stable retry identity. */
    operationId: "split-a",
    /** Retain the physical occurrence cut independently of publication time. */
    occurredAtEpochMs: time0,
    /** Credit this exact physical row through the public receipt API. */
    to: { ...store,
      /** Keep this loose or packaged supply in its own retained lot. */
      lotId: "a" },
    /** Supply the exact measured amount or package count. */
    amount: loose,
    /** Retain the accepted lot metadata that determines expiry. */
    lot: {
      /** Expire the selected lot at this inclusive boundary. */
      expiresAtEpochMs: time2
    }
  });
  await inventory.stock.receive({
    /** Give this authored operation its stable retry identity. */
    operationId: "split-b",
    /** Retain the physical occurrence cut independently of publication time. */
    occurredAtEpochMs: time0,
    /** Credit this exact physical row through the public receipt API. */
    to: { ...store,
      /** Keep this loose or packaged supply in its own retained lot. */
      lotId: "b" },
    /** Supply the exact measured amount or package count. */
    amount: loose
  });
  await inventory.stock.receive({
    /** Give this authored operation its stable retry identity. */
    operationId: "split-pack",
    /** Retain the physical occurrence cut independently of publication time. */
    occurredAtEpochMs: time0,
    /** Credit this exact physical row through the public receipt API. */
    to: { ...store,
      /** Keep this loose or packaged supply in its own retained lot. */
      lotId: "pack" },
    /** Supply the exact measured amount or package count. */
    amount: packageAmount(20, packaging.revisionId)
  });
  /** The larger control genuinely requires the legal ten-package debit. */
  const requested = parseQuantity(requestedText, "piece");
  /** This accepted claim becomes short after its own loose lot expires. */
  const first = await inventory.reservations.reserve({
    /** Give this authored operation its stable retry identity. */
    operationId: "split-reserve-a",
    /** Identify the same retained claim across lifecycle changes. */
    reservationId: "A",
    /** Bind this definition, row or command to its exact immutable item revision. */
    itemRevisionId: item.revisionId,
    /** Limit the claim to its stated item, lot and placement scope. */
    selector: {
      /** Select the retained item identity supplied by this fixture. */
      itemId: item.itemId,
      /** Constrain eligibility to these direct physical stock pools. */
      placementNodeIds: ["store"],
      /** Keep the loose claims disjoint while allowing the shared package lot. */
      lotIds: ["a", "pack"]
    },
    /** Retain the exact reservation-axis quantity authored by the caller. */
    requested,
    /** Make this claim active at its authored occurrence cut. */
    createdAtEpochMs: time1,
  });
  expect(first.receipt.recordedAtEpochMs).toBe(time1);
  recordedAtEpochMs = time3;
  expect((await inventory.read.reservationFeasibility(time3)).status).toBe(InventoryReservationFeasibilityStatus.Shortage);
  /** Rejected admission must leave the exact accepted authority unchanged. */
  const before = storage.readSegmentedStockHead();
  /** Reservation admission leaves stock and its exact independent measure unchanged. */
  const physical = await inventory.read.positions({
    /** Select the retained item identity supplied by this fixture. */
    itemId: item.itemId
  });
  expect(physical).toHaveLength(3);
  expect(physical.find(({ key }) => key.lotId === "pack")?.measurements.independent).toEqual([{
      /** Select the conserved measurement axis for this exact quantity. */
      axisId: "volume",
      /** Retain the complete exact amount, decimal scale and unit. */
      quantity: parseQuantity("20.00000000000002", "L"),
    }]);
  /** The second claim selects its own usable loose lot and the shared package row. */
  const command = {
    /** Give this authored operation its stable retry identity. */
    operationId: "split-reserve-b",
    /** Identify the same retained claim across lifecycle changes. */
    reservationId: "B",
    /** Bind this definition, row or command to its exact immutable item revision. */
    itemRevisionId: item.revisionId,
    /** Limit the claim to its stated item, lot and placement scope. */
    selector: {
      /** Select the retained item identity supplied by this fixture. */
      itemId: item.itemId,
      /** Constrain eligibility to these direct physical stock pools. */
      placementNodeIds: ["store"],
      /** Keep the loose claims disjoint while allowing the shared package lot. */
      lotIds: ["b", "pack"]
    },
    /** Retain the exact reservation-axis quantity authored by the caller. */
    requested,
    /** Make this claim active at its authored occurrence cut. */
    createdAtEpochMs: time3,
  };
  /** Native admission and retries must retain the bounded captured component. */
  const world = vi.spyOn(storage, "readWorld");
  if (!canonical)
    world.mockRejectedValue(new Error("Native exact-split admission requested the complete world."));
  try {
    if (requestedText === "1") {
      /** Exact split restrictions keep this claim independent of the expired claim. */
      const accepted = await inventory.reservations.reserve(command);
      expect(accepted.reservation.requested).toEqual(requested);
      expect(accepted.receipt.recordedAtEpochMs).toBe(time3);
      expect(await inventory.read.reservation("B")).toEqual(accepted.reservation);
      expect(storage.readSegmentedStockHead()).toEqual({ ...before,
        /** Advance the accepted world exactly once for this new publication. */
        worldRevision: before.worldRevision + 1 });
      /** An unchanged retry retains the receipt without advancing publication. */
      const completed = storage.readSegmentedStockHead();
      expect(await inventory.reservations.reserve(command)).toEqual({ ...accepted,
        /** Report reuse of the completed operation's original receipt. */
        replayed: true });
      expect(storage.readSegmentedStockHead()).toEqual(completed);
    }
    else {
      await expect(inventory.reservations.reserve(command)).rejects.toThrow("cannot all be fulfilled");
      expect(await storage.readOperation(command.operationId)).toBeUndefined();
      expect(await inventory.read.reservation("B")).toBeUndefined();
      expect(storage.readSegmentedStockHead()).toEqual(before);
    }
    expect(await inventory.read.reservation("A")).toEqual(first.reservation);
    expect(await inventory.read.positions({
      /** Select the retained item identity supplied by this fixture. */
      itemId: item.itemId
    })).toEqual(physical);
    if (!canonical)
      expect(world).not.toHaveBeenCalled();
  }
  finally {
    world.mockRestore();
  }
});


it.each([false, true].flatMap(
  /** Keep the same plain-data producer on native and canonical storage routes. */
  (canonical) => [false, true].map(
    /** A small shared row is a genuine competing control beside the precision-restricted row. */
    (usableShared) => ({
      /** Select the supported publication route. */
      canonical,
      /** Keep real competition when a positive exact shared draw is possible. */
      usableShared,
    }),
  ),
))("uses exact loose split capacity for competition (canonical=$canonical, usableShared=$usableShared)",
  /** Publish all stock and claims through public operations before crossing the lot expiry. */
  async ({ canonical, usableShared }) => {
    /** One scalar loose-stock item retains the exact decimal quantities in this fixture. */
    const item = defineScalarInventoryItem({
      /** Stable item owning all three lots. */
      itemId: "loose-split",
      /** One retained schema removes catalogue selection from the witness. */
      revisionId: "loose-split-v1",
      /** Claims and physical rows compete on this conserved scalar axis. */
      axisId: "pieces",
      /** The supported scalar unit permits exact fractional quantities. */
      unit: "piece",
    });
    /** Both public routes use the same immutable item definition. */
    const catalog = defineInventoryCatalog({
      /** Retain the sole item schema. */
      itemRevisions: [item],
      /** Select that exact schema for ordinary receipt defaults. */
      activeItemRevisionIds: {
        /** This fixture has one current revision for its item. */
        [item.itemId]: item.revisionId,
      },
    });
    /** Actual durable storage retains the public producer history and atomicity cuts. */
    const storage = createInMemoryInventoryDurableStorage();
    /** Accepted publication time advances past A's expiry after its real admission. */
    let now = time1;
    /** Select only a supported facade route; no adapter rows are manufactured. */
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage, catalog, {
      /** Return the accepted clock shared by occurrence-sensitive admission. */
      nowEpochMs: () => now,
    });
    /** A and B can each draw their own tenth without touching the common row. */
    const localQuantity = "0.1";
    for (const lotId of ["a", "b", "shared"]) {
      await inventory.stock.receive({
        /** Every retained stock event has its own public command identity. */
        operationId: "loose-receive-" + lotId,
        /** All stock exists before the first claim is admitted. */
        occurredAtEpochMs: time0,
        /** One shelf is the genuine physical competition pool. */
        to: {
          /** Retain the same scalar item for every lot. */
          itemId: item.itemId,
          /** Share only the direct placement, while preserving the different lots. */
          placementNodeId: "loose-store",
          /** The two independent lots and common row remain distinguishable. */
          lotId,
        },
        /** The large row stores exactly but cannot leave a storable remainder after a tenth-unit debit. */
        amount: stockAmount(lotId === "shared" && !usableShared ? "9007199254740991" : localQuantity, "piece"),
        /** Only A expires; B and the common row retain their ordinary eligibility. */
        ...(lotId === "a" ? { lot: {
          /** Cross this accepted expiry before the second admission. */
          expiresAtEpochMs: time2,
        } } : {}),
      });
    }
    /** The control genuinely needs the small common row in addition to its local tenth. */
    const requested = parseQuantity(usableShared ? "0.2" : "0.1", "piece");
    /** Admit A while its own physical lot remains eligible. */
    const first = await inventory.reservations.reserve({
      /** Freeze the first real claim's public admission. */
      operationId: "loose-reserve-a",
      /** Keep the first claim identity unchanged after expiry. */
      reservationId: "loose-a",
      /** Bind both claims to the same immutable measurement schema. */
      itemRevisionId: item.revisionId,
      /** A can use only its own lot and the actual common stock. */
      selector: {
        /** Select the fixture item. */
        itemId: item.itemId,
        /** Select its genuine shared shelf. */
        placementNodeIds: ["loose-store"],
        /** Retain both physical alternatives before checking exact draw eligibility. */
        lotIds: ["a", "shared"],
      },
      /** Preserve the exact prospective demand. */
      requested,
      /** The first admission occurs before A expires. */
      createdAtEpochMs: time1,
    });
    expect(first.receipt.recordedAtEpochMs).toBe(time1);
    now = time3;
    /** The first claim is genuinely short at this later cut in both scenarios. */
    const shortage = await inventory.read.reservationFeasibility(time3);
    expect(shortage.status).toBe(InventoryReservationFeasibilityStatus.Shortage);
    expect(shortage.groups[0]?.shortage).toEqual(parseQuantity("0.1", "piece"));
    /** Admission must not change any real physical row. */
    const physical = await inventory.read.positions({
      /** Include the exact large row and both local lots. */
      itemId: item.itemId,
    });
    expect(physical.find(({ key }) => key.lotId === "shared")?.measurements.primary.quantity)
      .toEqual(parseQuantity(usableShared ? "0.1" : "9007199254740991", "piece"));
    /** Capture complete publication authority before the second admission. */
    const before = storage.readSegmentedStockHead();
    /** B remains physically independent only when neither claim can draw the common row. */
    const command = {
      /** Retain this exact intent for successful retries or failed-attempt atomicity. */
      operationId: "loose-reserve-b",
      /** A different stable claim selects B's own local stock. */
      reservationId: "loose-b",
      /** Use the same already retained scalar schema. */
      itemRevisionId: item.revisionId,
      /** Preserve B and the common row as the original caller's exact alternatives. */
      selector: {
        /** Select the item whose physical lots were published above. */
        itemId: item.itemId,
        /** Keep both claims in the same real placement pool. */
        placementNodeIds: ["loose-store"],
        /** Exclude A while retaining the alleged common stock edge. */
        lotIds: ["b", "shared"],
      },
      /** No precision, unit or magnitude is weakened for the second claim. */
      requested,
      /** The new claim must be evaluated after A's lot expires. */
      createdAtEpochMs: time3,
    };
    /** Preserve the existing native bounded-read contract alongside canonical parity. */
    const world = vi.spyOn(storage, "readWorld");
    if (!canonical) world.mockRejectedValue(new Error("Loose split admission requested the complete world."));
    try {
      if (usableShared) {
        await expect(inventory.reservations.reserve(command)).rejects.toThrow("cannot all be fulfilled");
        expect(await storage.readOperation(command.operationId)).toBeUndefined();
        expect(await inventory.read.reservation(command.reservationId)).toBeUndefined();
        expect(storage.readSegmentedStockHead()).toEqual(before);
      } else {
        /** B's own exact tenth is available even though the unrelated A claim remains short. */
        const accepted = await inventory.reservations.reserve(command);
        expect(accepted.reservation.requested).toEqual(requested);
        expect(accepted.reservation.selector).toEqual({
          /** Admission retains the exact item authority. */
          itemId: item.itemId,
          /** The public reservation binds its selected immutable item revision. */
          itemRevisionIds: [item.revisionId],
          /** Preserve the canonical direct-placement convenience field. */
          placementNodeIds: ["loose-store"],
          /** Normalize the caller's placement syntax without broadening its scope. */
          placement: {
            /** Select only the explicitly allowed direct placement. */
            kind: InventoryOptionalIdentityConstraintKind.Allowed,
            /** No other shelf can fund this claim. */
            valueIds: ["loose-store"],
          },
          /** Normalize both genuine physical alternatives into the retained selector. */
          lot: {
            /** Preserve exactly the caller's allowed lots. */
            kind: InventoryOptionalIdentityConstraintKind.Allowed,
            /** Keep B and the precision-restricted shared row as authored. */
            valueIds: ["b", "shared"],
          },
        });
        expect(await inventory.read.reservation(command.reservationId)).toEqual(accepted.reservation);
        /** Retained replay must preserve the exact accepted authority. */
        const head = storage.readSegmentedStockHead();
        expect(head.worldRevision).toBe(before.worldRevision + 1);
        expect(await inventory.reservations.reserve(command)).toEqual({
          /** Keep the frozen successful result. */
          ...accepted,
          /** Attribute only reuse of the same operation identity. */
          replayed: true,
        });
        expect(storage.readSegmentedStockHead()).toEqual(head);
      }
      expect(await inventory.read.reservation("loose-a")).toEqual(first.reservation);
      expect(await inventory.read.positions({
        /** Admission and rejection both leave the complete physical item unchanged. */
        itemId: item.itemId,
      })).toEqual(physical);
      if (!canonical) expect(world).not.toHaveBeenCalled();
    } finally {
      world.mockRestore();
    }
  },
);

/** Receiving shared loose stock may connect previously independent admitted claims without changing their fulfillment. */
it.each([
  { canonical: false, perClaimRows: 1 }, { canonical: true, perClaimRows: 1 },
  { canonical: false, perClaimRows: 4 }, { canonical: true, perClaimRows: 4 },
])("reports admitted divisible claims after a receipt joins their components (canonical=$canonical, rowsPerClaim=$perClaimRows)", async ({ canonical, perClaimRows }) => {
  const storage = createInMemoryInventoryDurableStorage();
  /** Advance the report cut only after the claims have all been admitted independently. */
  let now = time1;
  const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage, createTabletCatalog(), {
    /** Read the same occurrence cut for the report and rich availability. */
    nowEpochMs: () => now,
  }, InventoryDeficitPolicy.Record);
  /** Each claim owns an eligible lot before the empty common lot receives capacity. */
  const ids = Array.from({ length: 129 }, (_, index) => `joined-${String(index).padStart(3, "0")}`);
  /** The larger case has 516 real rows before the common receipt, beyond the whole-stock row bound. */
  const placementNodeIds = Array.from({ length: perClaimRows }, (_, index) => "joined-store-" + index);
  const totalRequested = String(ids.length * perClaimRows);
  await inventory.stock.receiveMany({
    /** One supported receipt seeds the independent physical resources. */
    operationId: "joined-report-initial",
    /** All original stock predates claim admission. */
    occurredAtEpochMs: time0,
    /** Every claim initially has separate, exactly sufficient private capacity. */
    lines: ids.flatMap(
      /** A claim retains its distinct lot while its ordinary stock spans several bins. */
      (lotId) => placementNodeIds.map(
        /** Every row is a separate publicly received physical position. */
        (placementNodeId) => ({
          /** Exact item, lot and direct placement for this capacity. */
          to: loosePosition(placementNodeId, { lotId }),
          /** One divisible piece funds this part of the claim. */
          amount: stockAmount("1", "piece"),
        }),
      ),
    ),
  });
  for (const id of ids) await inventory.reservations.reserve({
    /** Freeze one ordinary admission identity per claim. */
    operationId: "reserve-" + id,
    /** Keep all admitted identities visible in the resulting report. */
    reservationId: id,
    /** The original claims and the later receipt use the same immutable revision. */
    itemRevisionId: "item-a-v2",
    /** The shared lot is eligible but has no capacity during admission. */
    selector: { itemId: "item-a", placementNodeIds, lotIds: [id, "shared"] },
    /** Each admitted claim continues to require its full original private capacity. */
    requested: parseQuantity(String(perClaimRows), "piece"),
    /** All claims are admitted before the ordinary receive joins their scopes. */
    createdAtEpochMs: time1,
  });
  const before = await inventory.read.reservationFeasibility(time1);
  expect(before.status).toBe(InventoryReservationFeasibilityStatus.Feasible);
  expect(before.groups).toEqual([{
    /** Every independently admitted claim belongs to the same public item report. */
    itemId: "item-a",
    /** Loose scalar pieces use this shared reservation axis. */
    axisId: "pieces",
    /** No claim can disappear when the component graph changes. */
    reservationIds: ids,
    /** Preserve the complete admitted demand. */
    requested: parseQuantity(totalRequested, "piece"),
    /** Existing private lots fully satisfy every claim. */
    fulfillable: parseQuantity(totalRequested, "piece"),
    /** There is no original shortage. */
    shortage: parseQuantity("0", "piece"),
  }]);
  now = time2;
  const world = vi.spyOn(storage, "readWorld");
  if (!canonical) world.mockRejectedValue(new Error("Connected native report requested the complete world."));
  /** Observe actual selector work without replacing the shared matcher or its return values. */
  const matches = vi.spyOn(selectorRules, "inventoryStockPositionMatchesNormalizedSelector");
  try {
    await inventory.stock.receive({
      /** This is physical work, not a new admission or claim mutation. */
      operationId: "joined-report-shared-receipt",
      /** The common capacity appears only after all independent admissions. */
      occurredAtEpochMs: time2,
      /** One eligible lot connects all existing claims. */
      to: loosePosition("joined-store-0", { lotId: "shared" }),
      /** Additional loose supply cannot reduce feasible fulfillment. */
      amount: stockAmount("1", "piece"),
    });
    const head = storage.readSegmentedStockHead();
    matches.mockClear();
    const after = await inventory.read.reservationFeasibility(time2);
    /** Each claim has its private rows and one common capacity edge, not a full claim-by-row product. */
    const eligibleEdges = ids.length * (perClaimRows + 1);
    expect(matches.mock.calls.length).toBeGreaterThan(0);
    expect(matches.mock.calls.length).toBeLessThanOrEqual(eligibleEdges * 8);
    expect(after.status).toBe(InventoryReservationFeasibilityStatus.Feasible);
    expect(after.groups).toEqual(before.groups);
    const availability = await inventory.read.availability({ itemId: "item-a", placementNodeIds }, time2);
    expect(availability.revisions[0]?.physicalOnHand.primary.quantity).toEqual(parseQuantity(String(ids.length * perClaimRows + 1), "piece"));
    expect(availability.reservationFeasibility).toEqual(after);
    expect(storage.readSegmentedStockHead()).toEqual(head);
    /** The shared receipt is surplus: private rows alone still cover every admitted claim. */
    const prepare = {
      /** Retain one exact physical preparation across retries. */
      operationId: "joined-surplus-prepare",
      /** Prepare only after the shared stock has physically arrived. */
      occurredAtEpochMs: time2,
      /** Keep its reservation-owned stock separate from ordinary private capacity. */
      transferId: "joined-surplus-transfer",
      /** Give the later dispatch a real transit identity. */
      transitPlacementNodeId: "joined-transit",
      /** Keep the physical destination outside every claim's private source. */
      destinationPlacementNodeId: "joined-destination",
      /** Debit only the common surplus, preserving every original private assignment. */
      lines: [{
        /** Retain the authored line identity. */
        lineId: "shared-surplus",
        /** Select exactly the subsequently received common piece. */
        from: loosePosition("joined-store-0", { lotId: "shared" }),
        /** Removing this one piece leaves all private backing intact. */
        amount: stockAmount("1", "piece"),
      }],
    };
    const prepared = await inventory.transfers.prepare(prepare);
    const preparedHead = storage.readSegmentedStockHead();
    expect(await inventory.transfers.prepare(prepare)).toEqual({ ...prepared, replayed: true });
    expect(storage.readSegmentedStockHead()).toEqual(preparedHead);
    expect((await inventory.read.reservationFeasibility(time2)).groups).toEqual(before.groups);
    await expect(inventory.transfers.prepare({
      ...prepare,
      /** A distinct operation must still protect genuinely needed private capacity. */
      operationId: "joined-private-prepare",
      /** No retained transfer may survive this infeasible preparation. */
      transferId: "joined-private-transfer",
      /** The common surplus is already held, so this private piece is now indispensable. */
      lines: [{
        /** Identify the independently rejected physical line. */
        lineId: "private-needed",
        /** This lot is the first claim's original backing. */
        from: loosePosition("joined-store-0", { lotId: ids[0]! }),
        /** Removing the piece would create a real claim shortage. */
        amount: stockAmount("1", "piece"),
      }],
    })).rejects.toThrow("cannot all be fulfilled");
    expect(await storage.readOperation("joined-private-prepare")).toBeUndefined();
    expect(storage.readSegmentedStockHead()).toEqual(preparedHead);
    if (!canonical) expect(world).not.toHaveBeenCalled();
  } finally {
    matches.mockRestore();
    world.mockRestore();
  }
}, 30_000);

/** Exact bindings retain their linear solver above the broad graph's edge limit. */
it.each([false, true])("reports independently admitted exact claims beyond the broad edge limit (canonical=%s)", async (canonical) => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage, createTabletCatalog(), clockAt(time3), InventoryDeficitPolicy.Record);
  await inventory.stock.receive({
    /** Seed one real row before the large claim is admitted. */
    operationId: "exact-large-initial",
    /** Stock precedes the claim. */
    occurredAtEpochMs: time0,
    /** The later exact allocation uses this same shelf. */
    to: loosePosition("exact-large", { lotId: "initial" }),
    /** One row fully funds the prospective demand. */
    amount: stockAmount("8193", "piece"),
  });
  await inventory.reservations.reserve({
    /** Admit while one row covers the complete demand. */
    operationId: "exact-large-reserve",
    /** Retain this claim during physical replacement. */
    reservationId: "large-exact",
    /** Both claims share one immutable report group. */
    itemRevisionId: "item-a-v2",
    /** Replacement lots remain within this declared shelf. */
    selector: { itemId: "item-a", placementNodeIds: ["exact-large"] },
    /** Demand does not change when backing becomes many rows. */
    requested: parseQuantity("8193", "piece"),
    /** The claim predates the recorded loss. */
    createdAtEpochMs: time1,
  });
  await inventory.stock.issue({
    /** Physical loss must remain recordable with an active claim. */
    operationId: "exact-large-loss",
    /** Lose the original backing before replacement arrives. */
    occurredAtEpochMs: time1,
    /** Remove only the original large row. */
    from: loosePosition("exact-large", { lotId: "initial" }),
    /** Leave the original claim wholly short without cancelling it. */
    amount: stockAmount("8193", "piece"),
  });
  await inventory.stock.receiveMany({
    /** Create genuine replacement rows through one public batch. */
    operationId: "exact-large-replacement",
    /** All replacement stock precedes exact binding. */
    occurredAtEpochMs: time2,
    /** Distinct lots require 8,193 exact allocation entries. */
    lines: Array.from({ length: 8193 },
      /** Every generated line is ordinary physical stock. */
      (_, index) => ({
        /** Distinct lot identity preserves each physical row. */
        to: loosePosition("exact-large", { lotId: "replacement-" + String(index).padStart(4, "0") }),
        /** Each divisible row holds exactly one piece. */
        amount: stockAmount("1", "piece"),
      })),
  });
  /** Real published keys become the exact binding input. */
  const largeRows = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["exact-large"] });
  expect(largeRows).toHaveLength(8193);
  const large = await inventory.reservations.allocate({
    /** Freeze the replacement stock without a new claim. */
    operationId: "exact-large-bind",
    /** Preserve the independently admitted demand. */
    reservationId: "large-exact",
    /** Each public row contributes its full unit. */
    allocations: largeRows.map(
      /** Retain every complete current physical identity. */
      ({ key }) => ({
        /** Preserve item, revision, shelf and lot. */
        position: key,
        /** Bind the exact single-piece row. */
        quantity: parseQuantity("1", "piece"),
      })),
    /** Bind after every replacement receipt. */
    occurredAtEpochMs: time2,
  });
  expect(large.reservation.allocations).toHaveLength(8193);
  await inventory.stock.receive({
    /** Fund a disconnected second claim. */
    operationId: "exact-small-stock",
    /** The large claim is already exactly allocated. */
    occurredAtEpochMs: time2,
    /** Separate shelves prevent admission competition. */
    to: loosePosition("exact-small"),
    /** Fully cover the second demand. */
    amount: stockAmount("1", "piece"),
  });
  await inventory.reservations.reserve({
    /** Admit independently from the large bound claim. */
    operationId: "exact-small-reserve",
    /** Both retained identities must appear in the report. */
    reservationId: "small-exact",
    /** Use the same immutable reservation axis. */
    itemRevisionId: "item-a-v2",
    /** This shelf is disjoint from the large allocation. */
    selector: { itemId: "item-a", placementNodeIds: ["exact-small"] },
    /** Its real received piece fully funds admission. */
    requested: parseQuantity("1", "piece"),
    /** Retain the same report cut. */
    createdAtEpochMs: time2,
  });
  const smallRow = (await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["exact-small"] }))[0];
  if (smallRow === undefined) throw new Error("Expected the independently received small row.");
  await inventory.reservations.allocate({
    /** Make the shared report group entirely exact. */
    operationId: "exact-small-bind",
    /** Bind only the independent small demand. */
    reservationId: "small-exact",
    /** Use its genuine complete published key. */
    allocations: [{ position: smallRow.key, quantity: parseQuantity("1", "piece") }],
    /** Both bindings precede the report. */
    occurredAtEpochMs: time2,
  });
  const before = storage.readSegmentedStockHead();
  const world = vi.spyOn(storage, "readWorld");
  if (!canonical) world.mockRejectedValue(new Error("Native exact-only report requested the complete world."));
  try {
    const report = await inventory.read.reservationFeasibility(time3);
    expect(report.status).toBe(InventoryReservationFeasibilityStatus.Feasible);
    expect(report.groups).toEqual([{
      /** Both claims retain their common public item group. */
      itemId: "item-a",
      /** Their original revision reserves pieces. */
      axisId: "pieces",
      /** Neither independently admitted claim may disappear. */
      reservationIds: ["large-exact", "small-exact"],
      /** Demand includes every exact allocated row. */
      requested: parseQuantity("8194", "piece"),
      /** Existing exact accounting fully covers both claims. */
      fulfillable: parseQuantity("8194", "piece"),
      /** No broad assignment search is required. */
      shortage: parseQuantity("0", "piece"),
    }]);
    const availability = await inventory.read.availability({ itemId: "item-a" }, time3);
    expect(availability.reservationFeasibility).toEqual(report);
    expect(availability.revisions[0]?.physicalOnHand.primary.quantity).toEqual(parseQuantity("8194", "piece"));
    expect(storage.readSegmentedStockHead()).toEqual(before);
    if (!canonical) expect(world).not.toHaveBeenCalled();
  } finally {
    world.mockRestore();
  }
}, 180_000);


/** Exact split eligibility must assign physical debt identically before and after component routing. */
it.each([
  { canonical: false, unrelatedRows: 0 }, { canonical: true, unrelatedRows: 0 },
  { canonical: false, unrelatedRows: 510 }, { canonical: true, unrelatedRows: 510 },
])("keeps split-ineligible debt backing independent of unrelated row counts (canonical=$canonical, unrelated=$unrelatedRows)",
/** Two disjoint broad claims exercise the real public routing threshold without forcing an internal solver. */
async ({ canonical, unrelatedRows }) => {
  /** Loose stock may omit the independent axis; packaged stock retains its exact measured split constraint. */
  const item = defineInventoryItem({
    ...defineScalarInventoryItem({ itemId: "split-debt", revisionId: "split-debt-v1", axisId: "pieces", unit: "piece" }),
    /** Optional volume is present on the package and absent on ordinary loose receipts. */
    independentAxes: [{
      /** Preserve the separate physical volume axis. */
      axisId: "volume",
      /** Volume is conserved independently of piece count. */
      role: InventoryMeasurementAxisRole.Independent,
      /** Use the exact package's volume unit. */
      unit: unitCode("L"),
      /** Omitted volume on loose pieces is a supported current item contract. */
      requirement: InventoryMeasurementRequirement.Optional,
    }],
  });
  /** Twenty packages fit exact storage, whereas a one-package take leaves an unstorable nineteen-package remainder. */
  const packaging = defineInventoryPackaging({
    /** Keep the current item identity. */
    itemId: item.itemId,
    /** Bind the physical package to the selected immutable revision. */
    itemRevisionId: item.revisionId,
    /** Give this package its exact immutable identity. */
    revisionId: "split-debt-box",
    /** Count whole boxes independently of their primary pieces. */
    packageUnit: unitCode("box"),
    /** Freeze the exact quantity of both physical axes in each whole box. */
    fixedContents: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("1", "piece") }, [
      { axisId: "volume", quantity: parseQuantity("1.000000000000001", "L") },
    ]),
  }, item);
  const catalog = defineInventoryCatalog({
    /** Both routes resolve the same single current item. */
    itemRevisions: [item],
    /** Omitted public revision choices select the fixture's immutable revision. */
    activeItemRevisionIds: { [item.itemId]: item.revisionId },
    /** The received boxes retain their exact per-package measurements. */
    packagingRevisions: [packaging],
  });
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage, catalog, clockAt(time3), InventoryDeficitPolicy.Record);
  await inventory.stock.receiveMany({
    /** Publish genuine physical stock before admitting either claim. */
    operationId: "split-debt-stock",
    /** All supply predates the claims and later loss. */
    occurredAtEpochMs: time0,
    /** Only ineligible B lot rows differ between the small and partitioned captured pools. */
    lines: [
      { to: { itemId: item.itemId, placementNodeId: "A", lotId: "a-loose" }, amount: stockAmount("1", "piece") },
      { to: { itemId: item.itemId, placementNodeId: "A", lotId: "b-pack" }, amount: packageAmount(20, packaging.revisionId) },
      { to: { itemId: item.itemId, placementNodeId: "B", lotId: "b-loose" }, amount: stockAmount("1", "piece") },
      ...Array.from({ length: unrelatedRows },
        /** Every padding lot belongs to B signed backing but lies outside both claims' eligible stock. */
        (_, index) => ({ to: { itemId: item.itemId, placementNodeId: "B", lotId: "unrelated-" + index }, amount: stockAmount("1", "piece") })),
    ],
  });
  for (const reservationId of ["A", "B"]) await inventory.reservations.reserve({
    /** Use distinct ordinary public admission identities. */
    operationId: "split-debt-reserve-" + reservationId,
    /** Keep both broad claims visible in one public competing-axis group. */
    reservationId,
    /** Both claims use the actual received stock revision. */
    itemRevisionId: item.revisionId,
    /** Separate direct pools ensure the second claim is independently satisfiable. */
    selector: { itemId: item.itemId, placementNodeIds: [reservationId], ...(reservationId === "B" ? { lotIds: ["b-loose"] } : {}) },
    /** Neither broad claim can take the precision-restricted package row. */
    requested: parseQuantity("1", "piece"),
    /** Both claims begin while ordinary loose capacity is sufficient. */
    createdAtEpochMs: time1,
  });
  await inventory.stock.issue({
    /** Record a genuine physical deficit without silently cancelling either claim. */
    operationId: "split-debt-loss",
    /** The loss follows both successful admissions. */
    occurredAtEpochMs: time2,
    /** A distinct lot retains signed debt instead of netting the selected loose row. */
    from: { itemId: item.itemId, placementNodeId: "A", lotId: "z-debt" },
    /** The noncandidate packaged backing can absorb this one-piece pool debt. */
    amount: stockAmount("1", "piece"),
  });
  const head = storage.readSegmentedStockHead();
  const capturedStock = vi.spyOn(reservationStock, "inventoryReservationStockContext");
  const partitions = vi.spyOn(reservationStock, "selectInventoryReservationStockContext");
  const world = vi.spyOn(storage, "readWorld");
  if (!canonical) world.mockRejectedValue(new Error("Native split-debt reporting requested the complete world."));
  try {
    expect((await inventory.read.reservationFeasibility(time2)).groups).toEqual([{
      /** Both disjoint pools retain their one shared public item grouping. */
      itemId: item.itemId,
      /** Piece count is the configured reservation axis. */
      axisId: "pieces",
      /** Adding unrelated rows cannot drop either real claim. */
      reservationIds: ["A", "B"],
      /** Both one-piece claims remain fully backed by their private loose stock. */
      requested: parseQuantity("2", "piece"),
      /** Debt is attributed to ineligible packaged backing before either claim's loose piece. */
      fulfillable: parseQuantity("2", "piece"),
      /** Component selection must not invent a one-piece shortage. */
      shortage: parseQuantity("0", "piece"),
    }]);
    const capturedRowCounts = capturedStock.mock.results.flatMap((result) => result.type === "return" ? [result.value.positionIdsByItemRevisionId[item.revisionId]?.length ?? 0] : []);
    expect(capturedRowCounts).toContain(4 + unrelatedRows);
    if (unrelatedRows > 0) expect(partitions).toHaveBeenCalled();
    else expect(partitions).not.toHaveBeenCalled();
    expect(storage.readSegmentedStockHead()).toEqual(head);
    if (!canonical) expect(world).not.toHaveBeenCalled();
  } finally {
    world.mockRestore();
    capturedStock.mockRestore();
    partitions.mockRestore();
  }
});


/** All-active reporting captures signed backing once without rediscovering its complete claim selection. */
it("retains native report backing without rescanning each broad claim's competition selector", async () => {
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createTestInventory(storage, createTabletCatalog(), clockAt(time3));
  await inventory.stock.receiveMany({
    /** Supply both disjoint lots before either claim is admitted. */
    operationId: "report-capture-stock",
    /** The physical stock predates every report claim. */
    occurredAtEpochMs: time0,
    /** Distinct narrow claim scopes share one signed direct-placement pool. */
    lines: [
      { to: loosePosition("report-capture", { lotId: "a" }), amount: stockAmount("1", "piece") },
      { to: loosePosition("report-capture", { lotId: "b" }), amount: stockAmount("1", "piece") },
    ],
  });
  /** Observe only the dependency reader's existing narrow competition-matching boundary. */
  const discovery = vi.spyOn(stockScope, "inventoryScopedStockMatches");
  /** Observe signed backing independently of the selector-matching work. */
  const pools = vi.spyOn(storage, "readSegmentedStockPool");
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Native report capture requested the complete world."));
  try {
    for (const lotId of ["a", "b"]) await inventory.reservations.reserve({
      /** Separate public admissions exercise required competitor discovery. */
      operationId: "report-capture-reserve-" + lotId,
      /** Retain both active identities in the later complete report. */
      reservationId: lotId,
      /** Resolve the genuine received item revision. */
      itemRevisionId: "item-a-v2",
      /** Each broad claim selects its own lot inside the same signed backing pool. */
      selector: { itemId: "item-a", placementNodeIds: ["report-capture"], lotIds: [lotId] },
      /** One real received piece fully backs each claim. */
      requested: parseQuantity("1", "piece"),
      /** Both claims predate the report's authority cut. */
      createdAtEpochMs: time1,
    });
    expect(discovery).toHaveBeenCalled();
    discovery.mockClear();
    pools.mockClear();
    const head = storage.readSegmentedStockHead();
    expect((await inventory.read.reservationFeasibility(time2)).groups).toEqual([{
      /** Both independently admitted claims concern one item. */
      itemId: "item-a",
      /** Piece count remains the original reservation axis. */
      axisId: "pieces",
      /** The complete active query supplies these claims before stock acquisition begins. */
      reservationIds: ["a", "b"],
      /** Retain the full original demand. */
      requested: parseQuantity("2", "piece"),
      /** Signed backing capture must still fund both claims. */
      fulfillable: parseQuantity("2", "piece"),
      /** No shortage is introduced by omitting redundant discovery. */
      shortage: parseQuantity("0", "piece"),
    }]);
    expect(discovery).not.toHaveBeenCalled();
    expect(pools.mock.calls.length).toBeLessThanOrEqual(1);
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(world).not.toHaveBeenCalled();
  } finally {
    discovery.mockRestore();
    pools.mockRestore();
    world.mockRestore();
  }
});

/** Exact-only components retain their linear solver when an unrelated broad claim shares the revision. */
it.each([false, true])("reports disconnected exact bindings beyond the broad edge limit (canonical=%s)", async (canonical) => {
  const item = defineScalarInventoryItem({ itemId: "exact-edge", revisionId: "exact-edge-v1", axisId: "pieces", unit: "piece" });
  const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } });
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage, catalog, clockAt(time1));
  await inventory.stock.receiveMany({
    operationId: "exact-edge-stock", occurredAtEpochMs: time0,
    lines: [
      { to: { itemId: item.itemId, placementNodeId: "A", lotId: "exact-0" }, amount: stockAmount("8194", "piece") },
      { to: { itemId: item.itemId, placementNodeId: "B" }, amount: stockAmount("1", "piece") },
    ],
  });
  await inventory.reservations.reserve({
    operationId: "exact-edge-reserve", reservationId: "exact", itemRevisionId: item.revisionId,
    selector: { itemId: item.itemId, placementNodeIds: ["A"] }, requested: parseQuantity("8193", "piece"), createdAtEpochMs: time1,
  });
  // Increasing physical stock after a valid single-row admission creates the later exact allocation rows.
  await inventory.stock.receiveMany({
    operationId: "exact-edge-expand", occurredAtEpochMs: time1,
    lines: Array.from({ length: 8192 }, (_, index) => ({
      to: { itemId: item.itemId, placementNodeId: "A", lotId: `exact-${index + 1}` }, amount: stockAmount("2", "piece"),
    })),
  });
  const exactRows = await inventory.read.positions({ itemId: item.itemId, placementNodeIds: ["A"] });
  expect(exactRows).toHaveLength(8193);
  await inventory.reservations.allocate({
    operationId: "exact-edge-bind", reservationId: "exact", occurredAtEpochMs: time1,
    allocations: exactRows.map(({ key }) => ({ position: key, quantity: parseQuantity("1", "piece") })),
  });
  await inventory.reservations.reserve({
    operationId: "exact-edge-broad", reservationId: "broad", itemRevisionId: item.revisionId,
    selector: { itemId: item.itemId, placementNodeIds: ["B"] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  });
  const expected = {
    atEpochMs: time1, status: InventoryReservationFeasibilityStatus.Feasible,
    groups: [{ itemId: item.itemId, axisId: "pieces", reservationIds: ["broad", "exact"],
      requested: parseQuantity("8194", "piece"), fulfillable: parseQuantity("8194", "piece"), shortage: parseQuantity("0", "piece") }],
  };
  expect(await inventory.read.reservationFeasibility(time1)).toEqual(expected);
  expect((await inventory.read.availability({ itemId: item.itemId })).reservationFeasibility).toEqual(expected);
  // A real broad competitor still reaches every exact binding and remains subject to the unchanged edge limit.
  await expect(inventory.reservations.reserve({
    operationId: "exact-edge-connected", reservationId: "connected", itemRevisionId: item.revisionId,
    selector: { itemId: item.itemId, placementNodeIds: ["A"] }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  })).rejects.toThrow("too many eligible claim/stock pairs");
}, 30_000);

/** Component discovery retains signed backing; only post-deficit positive rows consume solver edges. */
it.each([false, true])("reports separately admitted broad claims after debt removes excess discovery edges (canonical=%s)", async (canonical) => {
  const item = defineScalarInventoryItem({ itemId: "post-debt-edge", revisionId: "post-debt-edge-v1", axisId: "pieces", unit: "piece" });
  const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } });
  const storage = createInMemoryInventoryDurableStorage();
  let now = time1;
  const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage, catalog,
    { nowEpochMs: () => now }, InventoryDeficitPolicy.Record);
  const rowCount = 8_193;
  const debtPosition = { itemId: item.itemId, placementNodeId: "debt-X", lotId: "recorded-debt" };
  await inventory.stock.receiveMany({
    operationId: "post-debt-edge-stock", occurredAtEpochMs: time0,
    lines: [
      ...Array.from({ length: rowCount }, (_, index) => ({
        to: { itemId: item.itemId, placementNodeId: "debt-X", lotId: `stock-${String(index).padStart(5, "0")}` },
        amount: stockAmount("1", "piece"),
      })),
      { to: { itemId: item.itemId, placementNodeId: "debt-Y" }, amount: stockAmount("1", "piece") },
    ],
  });
  await inventory.stock.issue({
    operationId: "post-debt-edge-loss", occurredAtEpochMs: time0,
    from: debtPosition, amount: stockAmount("8192", "piece"),
  });
  const admitted = [];
  for (const placementNodeId of ["debt-X", "debt-Y"]) admitted.push((await inventory.reservations.reserve({
    operationId: "reserve-" + placementNodeId, reservationId: placementNodeId, itemRevisionId: item.revisionId,
    selector: { itemId: item.itemId, placementNodeIds: [placementNodeId] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
  })).reservation);
  expect(admitted.map(({ status }) => status)).toEqual([InventoryReservationStatus.Active, InventoryReservationStatus.Active]);
  const signedRows = await inventory.read.positions({ itemId: item.itemId, placementNodeIds: ["debt-X"] });
  expect(signedRows).toHaveLength(rowCount + 1);
  expect(signedRows.find(({ key }) => key.lotId === "recorded-debt")?.measurements.primary.quantity).toEqual(parseQuantity("-8192", "piece"));
  const head = storage.readSegmentedStockHead();
  const world = canonical ? undefined : vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Post-deficit reporting requested the complete world."));
  console.info("post-deficit admitted report", { canonical, positiveRows: rowCount, recordedDebt: 8192, admittedClaims: admitted.length });
  try {
    expect(await inventory.read.reservationFeasibility(time1)).toEqual({
      atEpochMs: time1, status: InventoryReservationFeasibilityStatus.Feasible,
      groups: [{ itemId: item.itemId, axisId: "pieces", reservationIds: ["debt-X", "debt-Y"],
        requested: parseQuantity("2", "piece"), fulfillable: parseQuantity("2", "piece"), shortage: parseQuantity("0", "piece") }],
    });
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(world?.mock.calls ?? []).toEqual([]);
  } finally { world?.mockRestore(); }
  for (const reservation of admitted) expect(await inventory.read.reservation(reservation.reservationId)).toEqual(reservation);

  /** A further accepted physical loss leaves the same claims short by exactly one piece. */
  now = time2;
  await inventory.stock.issue({
    operationId: "post-debt-edge-later-loss", occurredAtEpochMs: time2,
    from: debtPosition, amount: stockAmount("1", "piece"),
  });
  expect(await inventory.read.reservationFeasibility(time2)).toEqual({
    atEpochMs: time2, status: InventoryReservationFeasibilityStatus.Shortage,
    groups: [{ itemId: item.itemId, axisId: "pieces", reservationIds: ["debt-X", "debt-Y"],
      requested: parseQuantity("2", "piece"), fulfillable: parseQuantity("1", "piece"), shortage: parseQuantity("1", "piece") }],
  });
  /** Repaid debt restores all 8,193 usable edges, which still exceed the existing solver limit. */
  now = time3;
  await inventory.stock.receive({
    operationId: "post-debt-edge-repayment", occurredAtEpochMs: time3,
    to: debtPosition, amount: stockAmount("8193", "piece"),
  });
  await expect(inventory.read.reservationFeasibility(time3)).rejects.toThrow("too many eligible claim/stock pairs");
}, 30_000);

/** Post-debt package edges consume the graph budget only when an exact issue remains possible. */
it.each([false, true])("excludes post-debt package edges with no storable split (canonical=%s)", async (canonical) => {
  /** Loose pieces may omit volume; fixed packages retain the exact independent split constraint. */
  const item = defineInventoryItem({
    ...defineScalarInventoryItem({ itemId: "legal-edge", revisionId: "legal-edge-v1", axisId: "pieces", unit: "piece" }),
    /** Keep the optional independent axis separate from the reservation's piece count. */
    independentAxes: [{
      axisId: "volume", role: InventoryMeasurementAxisRole.Independent,
      unit: unitCode("L"), requirement: InventoryMeasurementRequirement.Optional,
    }],
  });
  /** Twenty packages store exactly, but every positive take below ten leaves an unstorable remainder. */
  const packaging = defineInventoryPackaging({
    itemId: item.itemId, itemRevisionId: item.revisionId, revisionId: "legal-edge-box",
    packageUnit: unitCode("box"),
    fixedContents: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("1", "piece") }, [
      { axisId: "volume", quantity: parseQuantity("1.000000000000001", "L") },
    ]),
  }, item);
  /** Use the same immutable definitions for both supported publication routes. */
  const catalog = defineInventoryCatalog({
    itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId }, packagingRevisions: [packaging],
  });
  const storage = createInMemoryInventoryDurableStorage();
  /** Advance the public observation cut with each physical publication. */
  let now = time1;
  const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage, catalog,
    { nowEpochMs: () => now }, InventoryDeficitPolicy.Record);
  /** 91 private edges and 8,190 package edges exceed the existing 8,192-edge limit before debt. */
  const claimIds = Array.from({ length: 91 }, (_, index) => "claim-" + String(index).padStart(3, "0"));
  const packageShelves = Array.from({ length: 90 }, (_, index) => "package-shelf-" + index);
  await inventory.stock.receiveMany({
    operationId: "legal-edge-private-stock", occurredAtEpochMs: time0,
    lines: claimIds.map((lotId) => ({
      to: { itemId: item.itemId, placementNodeId: "private-store", lotId }, amount: stockAmount("10", "piece"),
    })),
  });
  for (const reservationId of claimIds) await inventory.reservations.reserve({
    operationId: "legal-edge-reserve-" + reservationId, reservationId, itemRevisionId: item.revisionId,
    /** The absent shared lot is a genuine later receipt, not a forged reservation binding. */
    selector: { itemId: item.itemId, lotIds: [reservationId, "shared-packages"] },
    requested: parseQuantity("10", "piece"), createdAtEpochMs: time1,
  });
  /** Every claim is initially and finally backed by its own ten loose pieces. */
  const expectedGroup = {
    itemId: item.itemId, axisId: "pieces", reservationIds: claimIds,
    requested: parseQuantity("910", "piece"), fulfillable: parseQuantity("910", "piece"), shortage: parseQuantity("0", "piece"),
  };
  expect((await inventory.read.reservationFeasibility(time1)).groups).toEqual([expectedGroup]);

  now = time2;
  await inventory.stock.receiveMany({
    operationId: "legal-edge-packages", occurredAtEpochMs: time2,
    lines: packageShelves.map((placementNodeId) => ({
      to: { itemId: item.itemId, placementNodeId, lotId: "shared-packages" }, amount: packageAmount(20, packaging.revisionId),
    })),
  });
  /** Ten-package takes are legal before debt, so the real edge limit must still refuse this graph. */
  await expect(inventory.read.reservationFeasibility(time2)).rejects.toThrow("too many eligible claim/stock pairs");
  await inventory.stock.issueMany({
    operationId: "legal-edge-debt", occurredAtEpochMs: time2,
    lines: packageShelves.map((placementNodeId) => ({
      from: { itemId: item.itemId, placementNodeId, lotId: "recorded-debt" }, amount: stockAmount("11", "piece"),
    })),
  });
  /** Physical history retains twenty packages and separate debt; only read-side capacity becomes nine. */
  const signedRows = await inventory.read.positions({ itemId: item.itemId });
  expect(signedRows).toHaveLength(271);
  expect(signedRows.filter(({ key }) => key.lotId === "shared-packages")).toHaveLength(90);
  expect(signedRows.filter(({ key }) => key.lotId === "recorded-debt")).toHaveLength(90);
  for (const row of signedRows) {
    expect(row.measurements.primary.quantity).toEqual(parseQuantity(
      row.key.lotId === "recorded-debt" ? "-11" : row.key.lotId === "shared-packages" ? "20" : "10", "piece"));
  }
  const head = storage.readSegmentedStockHead();
  const world = canonical ? undefined : vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Native legal-edge report requested the complete world."));
  try {
    expect(await inventory.read.reservationFeasibility(time2)).toEqual({
      atEpochMs: time2, status: InventoryReservationFeasibilityStatus.Feasible, groups: [expectedGroup],
    });
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(world?.mock.calls ?? []).toEqual([]);
  } finally { world?.mockRestore(); }

  /** Repaying one piece per shelf restores ten-package draws and the unchanged real-edge refusal. */
  now = time3;
  await inventory.stock.receiveMany({
    operationId: "legal-edge-repayment", occurredAtEpochMs: time3,
    lines: packageShelves.map((placementNodeId) => ({
      to: { itemId: item.itemId, placementNodeId, lotId: "recorded-debt" }, amount: stockAmount("1", "piece"),
    })),
  });
  await expect(inventory.read.reservationFeasibility(time3)).rejects.toThrow("too many eligible claim/stock pairs");
}, 30_000);
