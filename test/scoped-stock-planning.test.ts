import * as stockModel from "../src/model.js";
import * as selectorRules from "../src/selectors.js";
import { createInventoryReservation } from "../src/reservations.js";
import { describe, expect, it, vi } from "vitest";
import {
  compareQuantity,
  defineInventoryCatalog,
  defineInventoryItem,
  defineInventoryPackaging,
  defineScalarInventoryItem,
  defineScalarInventoryPackaging,
  extendInventoryCatalog,
  InventoryAllocationMethod,
  InventoryCollectionMemberKind,
  InventoryCountStatus,
  InventoryDeficitPolicy,
  InventoryMeasurementAxisRole,
  InventoryMeasurementRequirement,
  InventoryOptionalIdentityConstraintKind,
  type InventoryOncePolicyBatchRequest,
  InventoryReservationStatus,
  InventoryStockWhereaboutsState,
  InventoryTrackingRequirement,
  InventoryTransferStatus,
  inventoryCatalogSnapshot,
  inventoryMeasurementVector,
  inventoryStockSelector,
  measuredStockAmount,
  packageAmount,
  parseQuantity,
  stockAmount,
  unitCode,
} from "../src/index.js";
import {
  createInMemoryInventoryDurableStorage,
  readInventoryScopedStockAvailability,
  type InventoryDurableStorage,
  type InventoryKeyedCatalogStorageCapability,
  type InventorySegmentedStockEventCommitCapability,
  type InventorySegmentedStockPlanningCapability,
} from "../src/storage-api.js";
import { InventoryExactAllocationLimitError } from "../src/allocation.js";
import { applyInventoryRecordedDeficitBurden } from "../src/deficits.js";
import { createInventoryTransferManyEvent, defineInventoryEvent, planInventoryAllocation } from "../src/kernel.js";
import { inventoryStockPositionIdentity } from "../src/model.js";
import { InMemoryInventoryReservationIndex, inventoryReservationIndexClauses } from "../src/reservation-index.js";
import { projectInventoryEvents } from "../src/projection.js";
import { InMemoryInventorySegmentedPlacementStore } from "../src/segmented-placement.js";
import { replayEffectiveStockAge } from "../src/stock-age.js";
import * as stockScope from "../src/stock-scope.js";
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

/** Executable refinement for a single indexed read/plan/publication fence and exact replay. */
export const FORMAL_IMPLEMENTATION_TRACE_IDS = ["TRACE-SCOPED-STOCK-PLANNING"] as const;

/** Receive known lots of different ages at one direct location. */
async function receiveKnownLots(inventory: ReturnType<typeof createTestInventory>) {
  await inventory.stock.receive({
    operationId: "receive-old", occurredAtEpochMs: time0,
    to: loosePosition("store", { lotId: "old" }), amount: stockAmount("2", "piece"),
  });
  await inventory.stock.receive({
    operationId: "receive-young", occurredAtEpochMs: time1,
    to: loosePosition("store", { lotId: "young" }), amount: stockAmount("2", "piece"),
    lot: { expiresAtEpochMs: time3 + 1 },
  });
}

/** Exact revision and direct placement used by the batch scenarios. */
const selector = inventoryStockSelector("item-a", {
  itemRevisionIds: ["item-a-v2"],
  placementNodeIds: ["store"],
});

/** One FIFO batch that consumes three pieces in two ordered requests. */
function issueCommand() {
  return {
    operationId: "scoped-batch", occurredAtEpochMs: time2,
    requests: [
      { requestId: "first", selector, amount: stockAmount("2", "piece"), method: InventoryAllocationMethod.Fifo },
      { requestId: "second", selector, amount: stockAmount("1", "piece"), method: InventoryAllocationMethod.Fifo },
    ],
  };
}

/** One item with exact piece and weight evidence and a chosen claim axis. */
function measuredItemCatalog(
  reservationAxisId: "pieces" | "weight", weightRequirement = InventoryMeasurementRequirement.Required,
) {
  const item = defineInventoryItem({
    itemId: "measured", revisionId: "measured-v1",
    primaryAxis: {
      axisId: "pieces", role: InventoryMeasurementAxisRole.Primary,
      unit: unitCode("piece"), requirement: InventoryMeasurementRequirement.Required,
    },
    independentAxes: [{
      axisId: "weight", role: InventoryMeasurementAxisRole.Independent,
      unit: unitCode("kg"), requirement: weightRequirement,
    }],
    reservationAxisId,
    tracking: { lot: InventoryTrackingRequirement.Optional, serial: InventoryTrackingRequirement.Optional },
    qualifiedDimensions: [],
  });
  return defineInventoryCatalog({
    itemRevisions: [item], activeItemRevisionIds: { measured: item.revisionId },
  });
}

/** Prepare either segmented storage or a strongly typed canonical-only adapter. */
function policyPickingStorage(canonical: boolean): InventoryDurableStorage {
  const backing = createInMemoryInventoryDurableStorage();
  return canonical ? canonicalForwardingStorage(backing) : backing;
}

/** Prepare measured picking on either the segmented or canonical adapter. */
function threeAxisPickingFixture(canonical: boolean, policy: InventoryDeficitPolicy) {
  const base = measuredItemCatalog("weight").activeItem("measured");
  const item = defineInventoryItem({
    ...base, primaryAxis: { ...base.primaryAxis, axisId: "weight", unit: unitCode("kg") },
    independentAxes: [
      { axisId: "volume", role: InventoryMeasurementAxisRole.Independent, unit: unitCode("L"), requirement: InventoryMeasurementRequirement.Optional },
      { axisId: "length", role: InventoryMeasurementAxisRole.Independent, unit: unitCode("m"), requirement: InventoryMeasurementRequirement.Optional },
      { axisId: "width", role: InventoryMeasurementAxisRole.Independent, unit: unitCode("m"), requirement: InventoryMeasurementRequirement.Optional },
    ],
  });
  const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } });
  return { item, inventory: createTestInventory(policyPickingStorage(canonical), catalog, undefined, policy) };
}

describe("indexed stock planning and availability", () => {

  it.each(["single", "batch"] as const)("replays the normalized %s transfer destination", async (kind) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "destination-receive", occurredAtEpochMs: time0, to: loosePosition("store"), amount: stockAmount("2", "piece") });
    /** The same exact physical declaration uses either public transfer entry point. */
    const transfer = (toPlacementNodeId: string) => kind === "single"
      ? inventory.stock.transfer({
          /** Stable identity shared by normalized retries. */
          operationId: "destination-transfer",
          /** Physical movement time independent of destination spelling. */
          occurredAtEpochMs: time1,
          /** Exact source bucket. */
          from: loosePosition("store"),
          /** Destination normalized by the existing command builder. */
          toPlacementNodeId,
          /** Move one piece while retaining stock in the source. */
          amount: stockAmount("1", "piece"),
        })
      : inventory.stock.transferMany({
          /** Stable identity shared by normalized retries. */
          operationId: "destination-transfer",
          /** Physical movement time independent of destination spelling. */
          occurredAtEpochMs: time1,
          /** One conserved route exercises the batch builder's destination normalization. */
          lines: [{
            /** Exact source bucket. */
            from: loosePosition("store"),
            /** Destination normalized by the existing batch builder. */
            toPlacementNodeId,
            /** Move the same exact amount as the single command. */
            amount: stockAmount("1", "piece"),
          }],
        });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Normalized transfer requested the complete world."));
    const result = await transfer(" ward ");
    /** Both public verbs must move exactly one piece and leave the other piece in the source. */
    expect(result.event.stockEffects).toHaveLength(2);
    expect(result.event.stockEffects.map(
      /** Keep each full position and its signed primary amount without requiring a particular effect order. */
      (effect) => [effect.position, effect.measurementsDelta.primary.quantity],
    )).toEqual(expect.arrayContaining([
      [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "store" }, parseQuantity("-1", "piece")],
      [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "ward" }, parseQuantity("1", "piece")],
    ]));
    const head = storage.readSegmentedStockHead();
    expect(await transfer("ward")).toEqual({ ...result, replayed: true });
    await expect(transfer("elsewhere")).rejects.toThrow("changed intent");
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(world).not.toHaveBeenCalled();
  });

  it("retries a catalogue publication during the lean availability lookup", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({ operationId: "lean-seed", occurredAtEpochMs: time0,
      to: loosePosition("store"), amount: stockAmount("3", "piece") });
    const before = storage.readSegmentedStockHead();
    /** Preserve the order of opening heads and exact catalogue reads across the single publication race. */
    const reads: Array<readonly ["head" | "catalog", string]> = [];
    /** Publish once, clearing the flag before nested writes so retries cannot publish again. */
    let publish = true;
    /** Forward the real adapter while interleaving one catalogue and selected-stock publication. */
    const racing: InventorySegmentedStockPlanningCapability = {
      /** Record the actual catalogue root observed by each unchanged head read. */
      readSegmentedStockHead: () => {
        const head = storage.readSegmentedStockHead();
        reads.push(["head", head.catalogRoot]);
        return head;
      },
      /** Forward the published position reader without changing its rows. */
      readPositionSegment: () => storage.readPositionSegment(),
      /** Forward the current placement reader without changing its ancestry. */
      readPlacementSegment: () => storage.readPlacementSegment(),
      /** Preserve the real selected stock and reservation pool. */
      readSegmentedStockPool: (input) => storage.readSegmentedStockPool(input),
      /** Forward direct contents under the same storage authority. */
      readSegmentedDirectContents: (input) => storage.readSegmentedDirectContents(input),
      /** Preserve the actual native publication protocol. */
      commitSegmentedStockEvent: (input) => storage.commitSegmentedStockEvent(input),
      /** Forward relationship queries at the requested catalogue root. */
      queryInventoryCatalogRecords: (input) => storage.queryInventoryCatalogRecords(input),
      /** Record the requested root and publish real catalogue and stock changes before delegating once. */
      readInventoryCatalogRecords: async (input) => {
        reads.push(["catalog", input.catalogRoot]);
        if (publish) {
          publish = false;
          const other = defineScalarInventoryItem({ itemId: "lean-peer", revisionId: "lean-peer-v1", axisId: "pieces", unit: "piece" });
          await inventory.catalog.extend({ operationId: "lean-peer", occurredAtEpochMs: time1,
            extension: { itemRevisions: [other], activeItemRevisionIds: { [other.itemId]: other.revisionId } } });
          await inventory.stock.receive({
            /** Change real selected stock in the same discarded-read interleave. */
            operationId: "lean-peer-stock",
            /** The additional supply belongs to the requested physical cut. */
            occurredAtEpochMs: time1,
            /** Add to the exact item and placement selected by the interrupted read. */
            to: loosePosition("store"),
            /** Five pieces at the accepted cut distinguish it from the original three. */
            amount: stockAmount("2", "piece"),
          });
        }
        return storage.readInventoryCatalogRecords(input);
      },
    };
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Availability reconstructed the whole world."));
    const result = await readInventoryScopedStockAvailability({ storage: racing,
      selector: inventoryStockSelector("item-a", { placementNodeIds: ["store"] }), itemRevisionId: "item-a-v2", atEpochMs: time2 });
    const published = storage.readSegmentedStockHead();
    expect(published).toMatchObject({
      /** Both the catalogue extension and selected-stock receipt publish before acceptance. */
      worldRevision: before.worldRevision + 2,
      /** Each real publication advances the retained record sequence once. */
      recordSequence: before.recordSequence + 2,
    });
    expect(published.catalogRoot).not.toBe(before.catalogRoot);
    expect(reads.slice(0, 3)).toEqual([["head", before.catalogRoot], ["catalog", before.catalogRoot], ["head", published.catalogRoot]]);
    expect(reads).toContainEqual(["catalog", published.catalogRoot]);
    expect(reads.at(-1)).toEqual(["head", published.catalogRoot]);
    expect(result.unallocatedUsablePhysical).toEqual(parseQuantity("5", "piece"));
    expect(publish).toBe(false);
    expect(readWorld).not.toHaveBeenCalled();
  });


  it.each([false, true].flatMap((canonical) => [false, true].flatMap((batch) =>
    ["partial", "required-missing", "compatible-debt", "no-debt", "exact", "exact-shortfall", "reported", "no-witness"].map(
      (scenario) => ({ canonical, batch, scenario }),
    ))))(
    "retries a storable partial Record witness without weakening exact requests (canonical=$canonical, batch=$batch, scenario=$scenario)",
    async ({ canonical, batch, scenario }) => {
      const required = scenario === "required-missing" || scenario === "reported";
      const catalog = measuredItemCatalog("pieces",
        required ? InventoryMeasurementRequirement.Required : InventoryMeasurementRequirement.Optional);
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const recorder = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
      /** Fixture-derived complete position identity for every witnessed or unlabelled posting. */
      const position = (placementNodeId: string, lotId?: string) => ({
        itemId: "measured", itemRevisionId: "measured-v1", placementNodeId,
        ...(lotId === undefined ? {} : { lotId }),
      });
      /** Keep optional unobserved weight absent rather than inventing a per-piece conversion. */
      const amount = (pieces: number, weight?: number) => weight === undefined
        ? stockAmount(String(pieces), "piece")
        : measuredStockAmount(String(pieces), "piece", [{ axisId: "weight", value: String(weight), unit: "kg" }]);
      if (scenario !== "no-debt") {
        await recorder.stock.issue({ operationId: "debt-A", occurredAtEpochMs: time0,
          from: position("D", "A"), amount: amount(scenario === "compatible-debt" ? 2 : 1, 10) });
      }
      if (scenario === "no-witness") {
        await recorder.stock.issue({ operationId: "debt-B", occurredAtEpochMs: time0,
          from: position("D", "B"), amount: amount(1, 10) });
      }
      await recorder.stock.receive({ operationId: "source-A", occurredAtEpochMs: time0 + 1,
        to: position("S", "A"), amount: amount(1, 5) });
      await recorder.stock.receive({ operationId: "source-B", occurredAtEpochMs: time0 + 2,
        to: position("S", "B"), amount: amount(1, 5) });
      const policy = scenario === "exact" || scenario === "exact-shortfall"
        ? InventoryDeficitPolicy.Reject : InventoryDeficitPolicy.Record;
      const inventory = createTestInventory(storage, catalog, undefined, policy);
      const pieces = scenario === "exact" ? 1 : scenario === "exact-shortfall" ? 2 : 3;
      const weight = scenario === "reported" ? 15 : undefined;
      const request = { selector: { itemId: "measured", placementNodeIds: ["S"] },
        amount: amount(pieces, weight), method: InventoryAllocationMethod.Fifo };
      const header = { operationId: "partial-report", occurredAtEpochMs: time2, toPlacementNodeId: "D" };
      /** Exercise the same request through either public movement owner. */
      const execute = (owner = inventory) => batch
        ? owner.stock.transferManyByPolicy({ ...header, requests: [{ requestId: "one", ...request }] })
        : owner.stock.transferByPolicy({ ...header, ...request });
      const before = await backing.readWorld();
      if (scenario === "required-missing" || scenario === "no-witness" || scenario === "exact-shortfall") {
        await expect(execute()).rejects.toThrow(scenario === "required-missing"
          ? "Required item measurement axis" : "Accepted allocation cannot store its measured lines");
        expect(await backing.readWorld()).toEqual(before);
        expect(await backing.readOperation(header.operationId)).toBeUndefined();
        return;
      }
      const result = await execute();
      const lots = scenario === "compatible-debt" || scenario === "no-debt" ? ["A", "B"] : ["B"];
      const shortfall = pieces - lots.length;
      /** Compare complete signed evidence independently of journal array order. */
      const vector = (primary: number, independent?: number) => inventoryMeasurementVector(
        { axisId: "pieces", quantity: parseQuantity(String(primary), "piece") },
        independent === undefined ? [] : [{ axisId: "weight", quantity: parseQuantity(String(independent), "kg") }],
      );
      const expected = lots.flatMap((lotId) => [
        { position: position("S", lotId), measurementsDelta: vector(-1, -5) },
        { position: position("D", lotId), measurementsDelta: vector(1, 5) },
      ]);
      if (shortfall > 0) {
        const remainderWeight = weight === undefined ? undefined : weight - lots.length * 5;
        expected.push(
          { position: position("S"), measurementsDelta: vector(-shortfall, remainderWeight === undefined ? undefined : -remainderWeight) },
          { position: position("D"), measurementsDelta: vector(shortfall, remainderWeight) },
        );
      }
      expect(result.event.stockEffects).toHaveLength(expected.length);
      expect(result.event.stockEffects.map(({ position, measurementsDelta }) => ({ position, measurementsDelta })))
        .toEqual(expect.arrayContaining(expected));
      const after = await backing.readWorld();
      expect(after.revision).toBe(before.revision + 1);
      const reopenedBacking = createInMemoryInventoryDurableStorage({ initialWorld: after });
      const reopened = createTestInventory(
        canonical ? canonicalForwardingStorage(reopenedBacking) : reopenedBacking, catalog, clockAt(time3 + 1), policy,
      );
      const reopenedBefore = await reopenedBacking.readWorld();
      expect(await execute(reopened)).toEqual({ ...result, replayed: true });
      expect(await reopenedBacking.readWorld()).toEqual(reopenedBefore);
    },
  );

  it.each([false, true].flatMap((canonical) => [false, true].map((reverse) => ({ canonical, reverse }))))(
    "skips an unchangeable destination remainder during batch retry (canonical=$canonical, reverse=$reverse)", async ({ canonical, reverse }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing,
        measuredItemCatalog("pieces"), clockAt(time3), InventoryDeficitPolicy.Record);
      const amount = measuredStockAmount("2", "piece", [{ axisId: "weight", value: "2", unit: "kg" }]);
      await inventory.stock.issue({ operationId: "debt", occurredAtEpochMs: time0,
        from: { itemId: "measured", placementNodeId: "D" },
        amount: measuredStockAmount("3", "piece", [{ axisId: "weight", value: "6", unit: "kg" }]) });
      await inventory.stock.receive({ operationId: "old", occurredAtEpochMs: time0,
        to: { itemId: "measured", placementNodeId: "A" }, amount });
      await inventory.stock.receive({ operationId: "later", occurredAtEpochMs: time1,
        to: { itemId: "measured", placementNodeId: "A", lotId: "L" }, amount });
      const requests = ["A", "B"].map((node) => ({ requestId: node,
        selector: inventoryStockSelector("measured", { placementNodeIds: [node] }), amount,
        method: InventoryAllocationMethod.Fifo, deficitPosition: { itemId: "measured", placementNodeId: node } }));
      if (reverse) requests.reverse();
      const command = { operationId: "batch", occurredAtEpochMs: time2, toPlacementNodeId: "D", requests };
      const readWorld = vi.spyOn(backing, "readWorld");
      const before = backing.readSegmentedStockHead().worldRevision;
      const result = await inventory.stock.transferManyByPolicy(command);
      expect(result.allocations.find(({ requestId }) => requestId === "A")?.lines.map(({ position }) => position.lotId)).toEqual(["L"]);
      expect(result.allocations.find(({ requestId }) => requestId === "B")?.deficit?.primary).toEqual(parseQuantity("2", "piece"));
      expect(backing.readSegmentedStockHead().worldRevision).toBe(before + 1);
      expect(await inventory.stock.transferManyByPolicy(command)).toEqual({ ...result, replayed: true });
      if (!canonical) expect(readWorld).not.toHaveBeenCalled();
      const rows = await inventory.read.positions({ itemId: "measured", placementNodeIds: ["D"] });
      expect(rows.find(({ key }) => key.lotId === undefined)?.measurements).toEqual(
        inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("-1", "piece") },
          [{ axisId: "weight", quantity: parseQuantity("-4", "kg") }]));
      expect(rows.find(({ key }) => key.lotId === "L")?.measurements).toEqual(
        inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("2", "piece") },
          [{ axisId: "weight", quantity: parseQuantity("2", "kg") }]));
    });

  it.each([false, true])("publishes an exact Reject serial transfer canonically after one native decline (batch=%s)", async (batch) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const from = loosePosition("A", { serialId: "S" });
    const amount = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "serial", occurredAtEpochMs: time0, to: from, amount });
    const commit = storage.commitSegmentedStockEvent.bind(storage);
    let declined = 0;
    vi.spyOn(storage, "commitSegmentedStockEvent").mockImplementation(async (plan) => {
      if (plan.operationId !== "move") return commit(plan);
      declined += 1;
      await inventory.stock.receive({ operationId: `other-${declined}`, occurredAtEpochMs: time1,
        to: loosePosition("outside"), amount });
      return undefined;
    });
    const before = storage.readSegmentedStockHead().worldRevision;
    const result = batch
      ? await inventory.stock.transferMany({ operationId: "move", occurredAtEpochMs: time2, lines: [{ from, toPlacementNodeId: "B", amount }] })
      : await inventory.stock.transfer({ operationId: "move", occurredAtEpochMs: time2, from, toPlacementNodeId: "B", amount });
    expect(declined).toBe(1);
    expect(result.receipt.worldRevision).toBe(before + 2);
    expect(await inventory.read.positions({ itemId: "item-a", serialIds: ["S"] })).toMatchObject([
      { key: { placementNodeId: "B", serialId: "S" }, measurements: { primary: { quantity: parseQuantity("1", "piece") } } },
    ]);
  });

  it.each([false, true])("selects policy serial transfers by final physical balance (canonical=%s)", async (canonical) => {
    for (const embodied of [false, true]) {
      for (const batch of [false, true]) {
        for (const debt of ["0", "0.5", "1", "1.5"]) {
          const storage = policyPickingStorage(canonical);
          const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
          const one = stockAmount("1", "piece");
          if (debt !== "0") await inventory.stock.issue({
            operationId: "debt", occurredAtEpochMs: time0,
            from: loosePosition("destination", { serialId: "old" }), amount: stockAmount(debt, "piece"),
          });
          for (const [index, serialId] of ["old", "new", "last"].entries()) {
            await inventory.stock.receive({
              operationId: `receive-${serialId}`, occurredAtEpochMs: time0 + 1 + index * 2,
              to: loosePosition("store", embodied ? {} : { serialId }), amount: one,
            });
            if (embodied) await inventory.stock.individualize({
              operationId: `individualize-${serialId}`, occurredAtEpochMs: time0 + 2 + index * 2,
              from: loosePosition("store"), amount: one, serialId, asPlacementNode: { acceptsPlacement: true },
            });
          }
          const request = { selector, amount: one, method: InventoryAllocationMethod.Fifo };
          const command = { operationId: "move", occurredAtEpochMs: time2, toPlacementNodeId: "destination" };
          const result = batch
            ? await inventory.stock.transferManyByPolicy({ ...command, requests: [
              { ...request, requestId: "first" }, { ...request, requestId: "second" },
            ] })
            : await inventory.stock.transferByPolicy({ ...command, ...request });
          const firstIsLegal = debt === "0" || (!embodied && debt !== "0.5");
          const arrivals = result.event.stockEffects.filter((effect) => effect.position.placementNodeId === "destination")
            .map((effect) => effect.position.serialId).sort();
          expect(arrivals).toEqual((batch ? firstIsLegal ? ["old", "new"] : ["new", "last"]
            : [firstIsLegal ? "old" : "new"]).sort());
        }
      }
    }
  });

  it.each([false, true])("keeps destination constraints on requests after a batch retry (canonical=%s)", async (canonical) => {
    for (const count of [2, 3]) {
      const inventory = createTestInventory(policyPickingStorage(canonical), measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
      /** Exact source/destination identity, with an optional known lot. */
      const position = (placementNodeId: string, lotId?: string) => ({
        itemId: "measured", placementNodeId, ...(lotId === undefined ? {} : { lotId }),
      });
      const amount = measuredStockAmount("1", "piece", [{ axisId: "weight", value: "2", unit: "kg" }]);
      const lots = ["M", "N", "O"].slice(0, count);
      for (const [index, lotId] of [undefined, ...lots].entries()) {
        await inventory.stock.receive({ operationId: "seed-" + index, occurredAtEpochMs: time0 + index, to: position("source", lotId), amount });
      }
      await inventory.stock.issue({
        operationId: "destination-debt", occurredAtEpochMs: time1, from: position("destination"),
        amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]),
      });
      const result = await inventory.stock.transferManyByPolicy({
        operationId: "retry-suffix", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
        requests: lots.map((requestId) => ({
          requestId, selector: { itemId: "measured", placementNodeIds: ["source"] }, amount, method: InventoryAllocationMethod.Fifo,
        })),
      });
      expect(result.allocations.flatMap(({ lines }) => lines.map(({ position }) => position.lotId))).toEqual(lots);
      expect(result.event.unwitnessedStockMovements ?? []).toEqual([]);
      expect((await inventory.read.positions({ itemId: "measured", placementNodeIds: ["source"] }))[0]?.measurements)
        .toEqual(inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("1", "piece") }, [
          { axisId: "weight", quantity: parseQuantity("2", "kg") },
        ]));
    }
  });

  it.each([false, true].flatMap((canonical) => [false, true].flatMap((batch) =>
    [false, true].map((constrained) => ({ canonical, batch, constrained })))))(
    "checks the destination of a working measured remainder (canonical=$canonical, batch=$batch, constrained=$constrained)",
    async ({ canonical, batch, constrained }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const catalog = measuredItemCatalog("pieces");
      const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
      /** Exact physical measurements without assigning a weight to individual pieces. */
      const amount = (pieces: string, weight: string) => measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]);
      const sourceA = { itemId: "measured", placementNodeId: "source", ownerId: "owner-a" };
      const sourceB = { itemId: "measured", placementNodeId: "source", ownerId: "owner-b" };
      await inventory.stock.receive({ operationId: "prefix", occurredAtEpochMs: time0,
        to: { itemId: "measured", placementNodeId: "source", lotId: "prefix" }, amount: amount("2", "3") });
      await inventory.stock.receive({ operationId: "first", occurredAtEpochMs: time0 + 1, to: sourceB, amount: amount("2", "2") });
      await inventory.stock.receive({ operationId: "whole", occurredAtEpochMs: time0 + 2, to: sourceA, amount: amount("6", "6") });
      await inventory.stock.issue({ operationId: "first-debt", occurredAtEpochMs: time1,
        from: { ...sourceB, placementNodeId: "destination" }, amount: amount("3", "1") });
      if (constrained) await inventory.stock.issue({ operationId: "whole-debt", occurredAtEpochMs: time1,
        from: { ...sourceA, placementNodeId: "destination" }, amount: amount("4", "5") });
      const prefix = { selector: { itemId: "measured", placementNodeIds: ["source"], lotIds: ["not-in-stock"] },
        amount: amount("2", "2"), method: InventoryAllocationMethod.Fifo, deficitPosition: sourceA };
      const later = { selector: { itemId: "measured", placementNodeIds: ["source"] },
        amount: amount("4", "5"), method: InventoryAllocationMethod.Fifo,
        deficitPosition: { itemId: "measured", placementNodeId: "source" } };
      const header = { operationId: "physical-report", occurredAtEpochMs: time2, toPlacementNodeId: "destination" };
      if (!batch) await inventory.stock.transferByPolicy({ ...header, operationId: "earlier-report", ...prefix });
      /** The same reported movements either share one event or follow the already published prefix. */
      const execute = (owner = inventory) => batch
        ? owner.stock.transferManyByPolicy({ ...header, requests: [{ requestId: "earlier", ...prefix }, { requestId: "later", ...later }] })
        : owner.stock.transferByPolicy({ ...header, ...later });
      const before = await inventory.read.world();
      if (!constrained) {
        await expect(execute()).rejects.toThrow("increments cannot be split");
        expect(await inventory.read.world()).toEqual(before);
        return;
      }
      const result = await execute();
      const unwitnessed = result.event.unwitnessedStockMovements ?? [];
      expect(unwitnessed).toHaveLength(batch ? 2 : 1);
      for (const movement of unwitnessed) expect(movement.measurements).toEqual(inventoryMeasurementVector(
        { axisId: "pieces", quantity: parseQuantity("2", "piece") }, [{ axisId: "weight", quantity: parseQuantity("2", "kg") }],
      ));
      const rows = await inventory.read.positions({ itemId: "measured", placementNodeIds: ["source"], ownerIds: ["owner-a"] });
      expect(rows.map(({ measurements }) => measurements)).toEqual([inventoryMeasurementVector(
        { axisId: "pieces", quantity: parseQuantity("4", "piece") }, [{ axisId: "weight", quantity: parseQuantity("4", "kg") }],
      )]);
      const after = await inventory.read.world();
      expect(await execute(createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record)))
        .toEqual({ ...result, replayed: true });
      expect(await inventory.read.world()).toEqual(after);
    }
  );

  it.each([false, true])("diagnoses a measured split against its proposed destination credit (canonical=%s)", async (canonical) => {
    for (const constrained of [false, true]) {
      const inventory = createTestInventory(policyPickingStorage(canonical), measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
      /** Exact source lot retained across the transfer. */
      const source = (lotId: string) => ({ itemId: "measured", placementNodeId: "source", lotId });
      /** Independent physical measurements do not assign a weight to an individual piece. */
      const measured = (pieces: string, weight: string) => measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]);
      await inventory.stock.receive({ operationId: "retained-prefix", occurredAtEpochMs: time0, to: source("prefix"), amount: measured("2", "3") });
      await inventory.stock.receive({ operationId: "first-choice", occurredAtEpochMs: time0 + 1, to: source("first"), amount: measured("2", "2") });
      await inventory.stock.receive({ operationId: "whole-row", occurredAtEpochMs: time0 + 2, to: source("whole"), amount: measured("4", "4") });
      await inventory.stock.issue({
        operationId: "first-destination-debt", occurredAtEpochMs: time1,
        from: { ...source("first"), placementNodeId: "destination" }, amount: measured("3", "1"),
      });
      if (constrained) await inventory.stock.issue({
        operationId: "whole-destination-debt", occurredAtEpochMs: time1,
        from: { ...source("whole"), placementNodeId: "destination" }, amount: measured("2", "3"),
      });
      const command = {
        operationId: "report", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
        selector: { itemId: "measured", placementNodeIds: ["source"] },
        amount: measured("4", "5"), method: InventoryAllocationMethod.Fifo,
        deficitPosition: { itemId: "measured", placementNodeId: "source" },
      };
      if (!constrained) {
        await expect(inventory.stock.transferByPolicy(command)).rejects.toThrow("increments cannot be split");
      } else {
        const result = await inventory.stock.transferByPolicy(command);
        expect(result.event.unwitnessedStockMovements).toMatchObject([{
          from: { itemId: "measured", placementNodeId: "source" },
          to: { itemId: "measured", placementNodeId: "destination" },
          measurements: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("2", "piece") }, [
            { axisId: "weight", quantity: parseQuantity("2", "kg") },
          ]),
        }]);
      }
      const [retained] = await inventory.read.positions({ itemId: "measured", placementNodeIds: ["source"], lotIds: ["whole"] });
      expect(retained?.measurements.primary.quantity).toEqual(parseQuantity("4", "piece"));
    }
  });

  it.each([
    { canonical: false, grouped: false }, { canonical: true, grouped: false },
    { canonical: false, grouped: true }, { canonical: true, grouped: true },
  ])("finds a storable scalar batch lot (canonical=$canonical, grouped=$grouped)", async ({ canonical, grouped }) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const inventory = createTestInventory(storage);
    for (const [lotId, amount, placement] of [
      ["old", String(Number.MAX_SAFE_INTEGER - (grouped ? 1 : 0)), "destination"],
      ["old", grouped ? "2" : "1", "source"], ["new", "1", "source"], ["other", "1", "source"],
    ] as const) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}-${placement}`, occurredAtEpochMs: lotId === "old" ? time0 : time1,
        to: loosePosition(placement, { lotId }), amount: stockAmount(amount, "piece"),
      });
    }
    const broad = inventoryStockSelector("item-a", { placementNodeIds: ["source"], lotIds: ["old", "new"] });
    const command = {
      operationId: "scalar-batch", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      requests: [
        { requestId: "first", selector: broad, amount: stockAmount("1", "piece"), method: InventoryAllocationMethod.Fifo },
        {
          requestId: "second",
          selector: grouped ? broad : inventoryStockSelector("item-a", { placementNodeIds: ["source"], lotIds: ["other"] }),
          amount: stockAmount("1", "piece"), method: InventoryAllocationMethod.Fifo,
        },
      ],
    };
    const reader = backing.readPositionSegment();
    const readDestination = vi.fn(reader.position);
    const readWorld = vi.spyOn(backing, "readWorld");
    vi.spyOn(backing, "readPositionSegment").mockReturnValue({ ...reader, position: readDestination });
    const result = await inventory.stock.transferManyByPolicy(command);
    expect(result.allocations.map(({ lines }) => lines.map(({ position }) => position.lotId)))
      .toEqual(grouped ? [["old"], ["new"]] : [["new"], ["other"]]);
    expect(result.event.positiveLayerProvenanceTransfers).toHaveLength(2);
    expect(result.event.unwitnessedStockMovements).toBeUndefined();
    expect(await inventory.stock.transferManyByPolicy(command)).toEqual({ ...result, replayed: true });
    if (!canonical) {
      expect(readWorld).not.toHaveBeenCalled();
      expect(readDestination).toHaveBeenCalledTimes(grouped ? 2 : 3);
    }
  });

  it.each([false, true].flatMap(
    /** Exercise the same binding through both publication routes. */
    (canonical) => ["released", "expired", "later", "unchanged", "signed", "signed rebound", "signed partial", "signed with broad claim", "disjoint",
      "lot expired", "lot allowed", "lot usable"].map(
      /** Vary which exact holds apply at occurrence and publication. */
      (scenario) => ({ canonical, scenario })
    )
  ))("selects one allocation across both claim times ($scenario, canonical=$canonical)", async ({ canonical, scenario }) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    /** Record the original hold before its expiry, then advance to the later binding. */
    let recordedAt = time1 + 2;
    const inventory = createTestInventory(storage, undefined, { nowEpochMs: () => recordedAt }, InventoryDeficitPolicy.Record);
    const requested = parseQuantity("1", "piece");
    const place = "bind-bin";
    const selector = inventoryStockSelector("item-a", { placementNodeIds: [place] });
    const signed = scenario.startsWith("signed");
    /** Each lot is partly free at both cuts while the two holds cover different lots. */
    const partial = scenario === "signed partial";
    /** The original complete pick leaves the middle lot for a separate broad claim. */
    const retainBroad = scenario === "signed with broad claim";
    const lotUseBy = scenario.startsWith("lot ");
    if (signed) {
      await inventory.stock.issue({
        operationId: "prior-deficit", occurredAtEpochMs: time0 - 1, from: loosePosition(place), amount: stockAmount("1", "piece"),
      });
    }
    const lots = retainBroad ? ["old", "middle", "young", "last"] :
      signed && !partial ? ["old", "middle", "young"] : ["old", "young"];
    for (const [index, lotId] of lots.entries()) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}`, occurredAtEpochMs: time0 + index, to: loosePosition(place, { lotId }),
        amount: stockAmount(partial || (scenario === "unchanged" && lotId === "old") ? "2" : "1", "piece"),
        ...(lotUseBy && lotId === "old" ? { lot: { expiresAtEpochMs: time2 } } : {}),
      });
    }
    const positions = await inventory.read.positions(selector);
    /** Create a real claim, then bind any requested exact lot at the next time. */
    async function claim(id: string, atEpochMs: number, lotId?: string, expiresAtEpochMs?: number) {
      await inventory.reservations.reserve({
        operationId: `reserve-${id}`, reservationId: id, itemRevisionId: "item-a-v2", selector,
        requested: partial && id === "order" ? parseQuantity("2", "piece") : requested,
        createdAtEpochMs: atEpochMs, ...(expiresAtEpochMs === undefined ? {} : { expiresAtEpochMs }),
        ...(scenario === "lot allowed" ? { allowExpiredStock: true } : {}),
      });
      if (lotId === undefined) return;
      const position = positions.find(({ key }) => key.lotId === lotId);
      if (position === undefined) throw new Error(`Missing fixture lot ${lotId}.`);
      await inventory.reservations.allocate({
        operationId: `bind-${id}`, reservationId: id, occurredAtEpochMs: atEpochMs + 1,
        allocations: [{ position: position.key, quantity: requested }],
      });
    }
    const cutoff = time2 - 2;
    if (scenario !== "later" && !lotUseBy) {
      await claim("earlier", time1, scenario === "signed" ? "middle" : "old", scenario === "expired" ? time2 : undefined);
    }
    await claim("order", time1);
    if (retainBroad) {
      await inventory.reservations.reserve({
        operationId: "reserve-focus", reservationId: "focus", itemRevisionId: "item-a-v2", requested,
        selector: { ...selector, lotIds: ["middle"] }, createdAtEpochMs: time1 + 2,
      });
    }
    if (scenario === "unchanged") await claim("crossed", time1, "young");
    recordedAt = scenario === "lot usable" ? time2 - 1 : time3;
    if (scenario === "unchanged") {
      await inventory.reservations.release({ operationId: "release-crossed", reservationId: "crossed", occurredAtEpochMs: time2 });
    }
    if (scenario === "released" || signed || scenario === "disjoint") {
      await inventory.reservations.release({ operationId: "release-earlier", reservationId: "earlier", occurredAtEpochMs: time2 });
    }
    if (scenario === "later" || signed || scenario === "disjoint") {
      await claim("later", time2 + 1, scenario === "disjoint" || scenario === "signed rebound" || partial || retainBroad ? "young" : "old");
    }
    const command = {
      operationId: "bind-order", reservationId: "order", occurredAtEpochMs: cutoff,
      method: lotUseBy ? InventoryAllocationMethod.Fefo : InventoryAllocationMethod.Fifo,
      ...(scenario === "lot allowed" ? { allowExpiredLots: true } : {}),
    };
    if (scenario === "disjoint") {
      const before = (await backing.readWorld()).revision;
      await expect(inventory.reservations.allocateByPolicy(command)).rejects.toThrow("shortfall");
      expect(await backing.readOperation(command.operationId)).toBeUndefined();
      expect((await backing.readWorld()).revision).toBe(before);
      return;
    }
    const result = await inventory.reservations.allocateByPolicy(command);
    const expectedLots = partial ? ["old", "young"] : [retainBroad ? "last" : scenario === "signed rebound" ? "middle" :
      scenario === "unchanged" || scenario === "lot allowed" || scenario === "lot usable" ? "old" : "young"];
    expect(result.reservation.allocations).toMatchObject(expectedLots.map(
      /** Each expected lot contributes a single piece to the exact claim. */
      (lotId) => ({ position: { lotId }, quantity: requested })
    ));
    expect(result.reservation.lastChangedAtEpochMs).toBe(cutoff);
    expect(result.receipt.recordedAtEpochMs).toBe(recordedAt);
    expect(await inventory.reservations.allocateByPolicy(command)).toEqual({ ...result, replayed: true });
  });

  it.each([
    { canonical: false, debtPieces: "1", expectedLot: "new", otherRequest: "absent" },
    { canonical: true, debtPieces: "1", expectedLot: "new", otherRequest: "absent" },
    { canonical: false, debtPieces: "2", expectedLot: "old", otherRequest: "absent" },
    { canonical: true, debtPieces: "2", expectedLot: "old", otherRequest: "absent" },
    { canonical: false, debtPieces: "1", expectedLot: "new", otherRequest: "before" },
    { canonical: true, debtPieces: "1", expectedLot: "new", otherRequest: "before" },
    { canonical: false, debtPieces: "1", expectedLot: "new", otherRequest: "after" },
    { canonical: true, debtPieces: "1", expectedLot: "new", otherRequest: "after" },
  ])("chooses a lot that settles the destination for an isolated revision (canonical=$canonical, debt=$debtPieces, other=$otherRequest)", async ({
    canonical, debtPieces, expectedLot, otherRequest,
  }) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const measuredCatalog = measuredItemCatalog("pieces");
    const otherItem = defineScalarInventoryItem({ itemId: "other", revisionId: "other-v1", axisId: "pieces", unit: "piece" });
    const catalog = otherRequest === "absent" ? measuredCatalog : extendInventoryCatalog({
      catalog: measuredCatalog, itemRevisions: [otherItem], activeItemRevisionIds: { [otherItem.itemId]: otherItem.revisionId },
    });
    const inventory = createTestInventory(storage, catalog, clockAt(time3), InventoryDeficitPolicy.Record);
    /** Required weight posted with the reported number of pieces. */
    const measured = (pieces: string, weight: string) =>
      measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]);
    await inventory.stock.issue({
      operationId: "destination-debit", occurredAtEpochMs: time0,
      from: { itemId: "measured", placementNodeId: "destination", lotId: "old" }, amount: measured(debtPieces, "10"),
    });
    for (const [lotId, at] of [["old", time0], ["new", time1]] as const) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}`, occurredAtEpochMs: at, amount: measured("1", "5"),
        to: { itemId: "measured", placementNodeId: "source", lotId },
      });
    }
    const weighedRequest = {
      requestId: "pick", groupId: "shipment",
      selector: inventoryStockSelector("measured", { placementNodeIds: ["source"] }),
      method: InventoryAllocationMethod.Fifo, amount: measured("1", "5"),
    };
    const independentRequest = {
      requestId: "other", groupId: "shipment",
      selector: inventoryStockSelector(otherItem.itemId, { placementNodeIds: ["source"] }),
      method: InventoryAllocationMethod.Fifo, amount: stockAmount("1", "piece"),
    };
    const requests = [weighedRequest];
    if (otherRequest !== "absent") {
      await inventory.stock.receive({
        operationId: "receive-other", occurredAtEpochMs: time1, amount: independentRequest.amount,
        to: { itemId: otherItem.itemId, placementNodeId: "source" },
      });
      if (otherRequest === "before") requests.unshift(independentRequest);
      else requests.push(independentRequest);
    }
    const command = {
      operationId: "measured-batch", occurredAtEpochMs: time2, toPlacementNodeId: "destination", requests,
    };
    const readWorld = vi.spyOn(backing, "readWorld");
    const result = await inventory.stock.transferManyByPolicy(command);
    expect(result.allocations.map(({ requestId, groupId }) => ({ requestId, groupId }))).toEqual(
      requests.map(({ requestId, groupId }) => ({ requestId, groupId }))
    );
    expect(result.allocations.find(({ requestId }) => requestId === "pick")?.lines).toMatchObject(
      [{ position: { lotId: expectedLot }, allocatedPrimary: parseQuantity("1", "piece") }]
    );
    expect(result.event.positiveLayerProvenanceTransfers).toHaveLength(requests.length);
    expect(result.event.positiveLayerProvenanceTransfers?.find(({ from }) => from.itemId === "measured")?.from.lotId)
      .toBe(expectedLot);
    expect(result.event.unwitnessedStockMovements).toBeUndefined();
    expect(await inventory.stock.transferManyByPolicy(command)).toEqual({ ...result, replayed: true });
    if (!canonical) expect(readWorld).not.toHaveBeenCalled();
  });

  it.each([false, true].flatMap(
    /** Check the already final labelled credit under both publication paths. */
    (canonical) => ["invalid first", "coherent first", "both broad", "reversed", "optional source", "optional destination",
      "partial final", "partial reversed", "partial coherent"].map(
      /** Vary the request order and whether the oldest lot can land. */
      (scenario) => ({ canonical, scenario })
    )
  ))("selects legal final routes in a same-revision transfer ($scenario, canonical=$canonical)", async ({ canonical, scenario }) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    /** The partial witness and the second request use distinct direct source placements. */
    const partial = scenario.startsWith("partial ");
    const coherent = scenario === "coherent first" || scenario === "partial coherent";
    /** A primary-only report can transfer optional weight or encounter it only at the destination. */
    const optionalWeight = partial || scenario === "optional source" || scenario === "optional destination";
    const catalog = measuredItemCatalog("pieces", optionalWeight
      ? InventoryMeasurementRequirement.Optional : InventoryMeasurementRequirement.Required);
    const inventory = createTestInventory(storage, catalog, clockAt(time3), InventoryDeficitPolicy.Record);
    /** The recorded weight for a measured stock position. */
    const measured = (pieces: string, weight: string) =>
      measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]);
    await inventory.stock.issue({
      operationId: "old-arrival-debt", occurredAtEpochMs: time0,
      from: { itemId: "measured", placementNodeId: "destination", lotId: "old" },
      amount: measured(coherent ? "2" : "1", "10"),
    });
    for (const [index, lotId] of ["old", "clean", "other", "outside"].entries()) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}`, occurredAtEpochMs: time1 + index,
        to: { itemId: "measured", lotId,
          placementNodeId: lotId === "outside" ? "outside" : partial && lotId === "other" ? "second-source" : "source" },
        amount: lotId === "old" && (partial || scenario === "optional destination")
          ? stockAmount(partial ? "2" : "1", "piece") : measured("1", "5"),
      });
    }
    const placementNodeIds = ["source"];
    const bothBroad = scenario === "both broad";
    const first = {
      requestId: "first", groupId: "shipment",
      amount: optionalWeight ? stockAmount("1", "piece") : measured("1", "5"), method: InventoryAllocationMethod.Fifo,
      selector: inventoryStockSelector("measured", { placementNodeIds,
        ...(bothBroad ? {} : { lotIds: ["old", "clean"] }), }),
    };
    const second = {
      ...first, requestId: "second",
      selector: inventoryStockSelector("measured", {
        placementNodeIds: partial ? ["second-source"] : placementNodeIds,
        ...(bothBroad ? {} : { lotIds: ["other"] }),
      }),
    };
    const reversed = scenario === "reversed" || scenario === "partial reversed";
    const requests = reversed ? [second, first] : [first, second];
    const command = { operationId: "ship", occurredAtEpochMs: time2, toPlacementNodeId: "destination", requests };
    const reader = backing.readPositionSegment();
    const readDestination = vi.fn(reader.position);
    const readWorld = vi.spyOn(backing, "readWorld");
    vi.spyOn(backing, "readPositionSegment").mockReturnValue({ ...reader, position: readDestination });
    const result = await inventory.stock.transferManyByPolicy(command);
    const firstLot = coherent ? "old" : "clean";
    const expected = reversed ? ["other", firstLot] : [firstLot, "other"];
    expect(result.allocations.map(({ requestId, lines }) => [requestId, lines.map(({ position }) => position.lotId)]))
      .toEqual(requests.map(({ requestId }, index) => [requestId, [expected[index]]]));
    expect(result.event.positiveLayerProvenanceTransfers).toHaveLength(2);
    expect(result.event.unwitnessedStockMovements).toBeUndefined();
    expect(await inventory.stock.transferManyByPolicy(command)).toEqual({ ...result, replayed: true });
    if (!canonical) {
      expect(readWorld).not.toHaveBeenCalled();
      expect(new Set(readDestination.mock.calls.map(([id]) => id))).toEqual(new Set(
        (coherent ? ["old", "other"] : ["old", "clean", "other"]).map(
          /** Only exact destinations of admitted source lots can be read. */
          (lotId) => inventoryStockPositionIdentity({ itemId: "measured", itemRevisionId: "measured-v1", placementNodeId: "destination", lotId })
        )
      ));
    }
  });

  it.each([false, true])("settles two partial credits from the same direct source (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const measured = measuredItemCatalog("pieces").activeItem("measured");
    const box = defineInventoryPackaging({
      itemId: measured.itemId, itemRevisionId: measured.revisionId, revisionId: "precise-box", packageUnit: unitCode("box"),
      fixedContents: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("1", "piece") }, [
        { axisId: "weight", quantity: parseQuantity("1.500000000000005", "kg") },
      ]),
    }, measured);
    const catalog = defineInventoryCatalog({
      itemRevisions: [measured], activeItemRevisionIds: { measured: measured.revisionId }, packagingRevisions: [box],
    });
    const inventory = createTestInventory(storage, catalog, clockAt(time3), InventoryDeficitPolicy.Reject);
    const source = { itemId: measured.itemId, itemRevisionId: measured.revisionId, lotId: "shared",
      placementNodeId: "source", packagingRevisionId: box.revisionId };
    const destination = { ...source, placementNodeId: "destination" };
    await inventory.stock.receive({ operationId: "source", occurredAtEpochMs: time0, to: source, amount: packageAmount(2, box.revisionId) });
    await inventory.stock.receive({ operationId: "destination", occurredAtEpochMs: time0, to: destination, amount: packageAmount(10, box.revisionId) });
    await inventory.placement.move({ operationId: "place-source", occurredAtEpochMs: time1, nodeId: "source", into: "room" });
    const selector = { itemId: measured.itemId, placementNodeIds: ["source"] };
    const first = { requestId: "first", selector, amount: packageAmount(1, box.revisionId), method: InventoryAllocationMethod.Fifo };
    const command = {
      operationId: "transfer", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      requests: [
        first,
        { ...first, requestId: "second", selector: { ...selector, withinPlacementNodeIds: ["room"] } },
      ],
    };
    const result = await inventory.stock.transferManyByPolicy(command);
    expect(result.allocations.map(({ lines }) => lines.map(({ position }) => position.lotId))).toEqual([["shared"], ["shared"]]);
    expect(result.event.positiveLayerProvenanceTransfers).toHaveLength(1);
    expect(await inventory.read.positions({ itemId: measured.itemId, placementNodeIds: ["destination"] })).toMatchObject([
      { measurements: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("12", "piece") }, [
        { axisId: "weight", quantity: parseQuantity("18.00000000000006", "kg") },
      ]) },
    ]);
    expect(await inventory.stock.transferManyByPolicy(command)).toEqual({ ...result, replayed: true });
  });

  it.each([false, true].flatMap(
    /** Compare the final effect under both publication paths. */
    (canonical) => ["single", "batch", "retry", "first credit alone"].map(
      /** Keep the complete reports and genuinely invalid isolated credit distinct. */
      (report) => ({ canonical, report })
    )
  ))("checks the measured destination after the $report report (canonical=$canonical)", async ({ canonical, report }) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const inventory = createTestInventory(storage, measuredItemCatalog("pieces"), clockAt(time3), InventoryDeficitPolicy.Record);
    /** Required weight posted with the reported number of pieces. */
    const measured = (pieces: string, weight: string) =>
      measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]);
    await inventory.stock.issue({
      operationId: "prior-deficit", occurredAtEpochMs: time0,
      from: { itemId: "measured", placementNodeId: "destination" }, amount: measured("1", "10"),
    });
    await inventory.stock.receive({
      operationId: "receive-witness", occurredAtEpochMs: time1,
      to: { itemId: "measured", placementNodeId: "source" }, amount: measured("1", "5"),
    });
    if (report === "retry") {
      await inventory.stock.issue({
        operationId: "old-deficit", occurredAtEpochMs: time0, amount: measured("1", "10"),
        from: { itemId: "measured", placementNodeId: "destination", lotId: "old" },
      });
      for (const lotId of ["old", "new"]) {
        await inventory.stock.receive({
          operationId: `receive-${lotId}`, occurredAtEpochMs: time1 + (lotId === "old" ? 1 : 2),
          to: { itemId: "measured", placementNodeId: "source", lotId }, amount: measured("1", "5"),
        });
      }
    }
    const header = { operationId: "transfer-report", occurredAtEpochMs: time2, toPlacementNodeId: "destination" };
    const rule = {
      selector: inventoryStockSelector("measured", { placementNodeIds: ["source"] }),
      method: InventoryAllocationMethod.Fifo,
    };
    if (report === "first credit alone") {
      const before = backing.readSegmentedStockHead();
      await expect(inventory.stock.transferByPolicy({ ...header, ...rule, amount: measured("1", "5") }))
        .rejects.toThrow("cannot store its measured lines");
      expect(backing.readSegmentedStockHead()).toEqual(before);
      expect(await backing.readOperation(header.operationId)).toBeUndefined();
      return;
    }
    const result = report === "batch"
      ? await inventory.stock.transferManyByPolicy({
          ...header,
          requests: [
            { ...rule, requestId: "witness", amount: measured("1", "5") },
            { ...rule, requestId: "unwitnessed", amount: measured("1", "10") },
          ],
        })
      : await inventory.stock.transferByPolicy({
          ...header, ...rule, amount: report === "retry" ? measured("3", "25") : measured("2", "15"),
        });
    expect(new Set(result.event.positiveLayerProvenanceTransfers?.map(({ from }) => from.lotId)))
      .toEqual(new Set(report === "retry" ? [undefined, "new"] : [undefined]));
    expect(result.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity("1", "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity(report === "retry" ? "15" : "10", "kg") }],
      },
    }]);
    const destinations = await inventory.read.positions({ itemId: "measured", placementNodeIds: ["destination"] });
    const destination = destinations.find(({ key }) => key.lotId === undefined);
    expect(destination?.measurements).toMatchObject({
      primary: { quantity: parseQuantity("1", "piece") },
      independent: [{ axisId: "weight", quantity: parseQuantity(report === "retry" ? "10" : "5", "kg") }],
    });
  });

  it.each([false, true].flatMap(
    /** Exercise signed arrival selection through both storage routes. */
    (canonical) => ["shared-route", "held-alternative", "unlabelled", "shared-lot-owners", "earlier-contributor", "coherent-group"].map(
      /** Vary which exact dimensions distinguish the legal alternative. */
      (scenario) => ({ canonical, scenario })
    )
  ))("uses grouped destination credits before accepting measured batch picks ($scenario, canonical=$canonical)", async ({
    canonical, scenario,
  }) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const catalog = measuredItemCatalog("pieces", InventoryMeasurementRequirement.Optional);
    const inventory = createTestInventory(storage, catalog, clockAt(time3), InventoryDeficitPolicy.Record);
    const olderIdentity = scenario === "shared-lot-owners"
      ? { lotId: "shared", ownerId: "first-owner" }
      : scenario === "unlabelled" ? {} : { lotId: "older" };
    const cleanIdentity = scenario === "shared-lot-owners"
      ? { lotId: "shared", ownerId: "second-owner" } : { lotId: "clean" };
    const source = { itemId: "measured", placementNodeId: "source" };
    const destination = { itemId: "measured", placementNodeId: "destination" };
    await inventory.stock.issue({
      operationId: "destination-debt", occurredAtEpochMs: time0, from: { ...destination, ...olderIdentity },
      amount: measuredStockAmount(scenario === "coherent-group" ? "4" : "2", "piece", [{ axisId: "weight", value: "3", unit: "kg" }]),
    });
    await inventory.stock.receive({
      operationId: "receive-old", occurredAtEpochMs: time0, to: { ...source, ...olderIdentity }, amount: stockAmount("4", "piece"),
    });
    await inventory.stock.receive({
      operationId: "receive-clean", occurredAtEpochMs: time1, to: { ...source, ...cleanIdentity }, amount: stockAmount("4", "piece"),
    });
    if (scenario === "held-alternative") {
      const held = parseQuantity("4", "piece");
      await inventory.reservations.reserve({
        operationId: "reserve-clean", reservationId: "claim", createdAtEpochMs: time1 + 1, itemRevisionId: "measured-v1",
        selector: { itemId: source.itemId, placementNodeIds: ["source"], lotIds: ["clean"] }, requested: held,
      });
      await inventory.reservations.allocate({
        operationId: "bind-clean", reservationId: "claim", occurredAtEpochMs: time1 + 2,
        allocations: [{ position: { ...source, ...cleanIdentity, itemRevisionId: "measured-v1" }, quantity: held }],
      });
    }
    const splitRequests = scenario === "shared-route" || scenario === "held-alternative";
    const selector = inventoryStockSelector("measured", { placementNodeIds: ["source"] });
    const follower = scenario === "shared-lot-owners"
      ? { ...selector, owner: { kind: InventoryOptionalIdentityConstraintKind.Allowed, valueIds: ["second-owner"] } }
      : scenario === "unlabelled" ? { ...selector, lotIds: ["clean"] } : selector;
    const command = {
      operationId: "move", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      requests: [
        { requestId: "first", selector, method: InventoryAllocationMethod.Fifo,
          amount: stockAmount(splitRequests ? "1" : "2", "piece") },
        { requestId: "following", selector: follower, method: InventoryAllocationMethod.Fifo, amount: stockAmount("1", "piece") },
      ],
    };
    const readWorld = vi.spyOn(backing, "readWorld");
    const moved = await inventory.stock.transferManyByPolicy(command);
    const firstPositions = moved.allocations[0]?.lines.map(({ position }) => [position.lotId, position.ownerId]);
    const old = [olderIdentity.lotId, olderIdentity.ownerId];
    const clean = [cleanIdentity.lotId, cleanIdentity.ownerId];
    const coherent = scenario === "coherent-group";
    const earlierContributor = scenario === "earlier-contributor";
    const expectedFirst = earlierContributor ? [clean] : splitRequests || coherent ? [old] : [old, clean];
    expect(firstPositions).toEqual(expectedFirst);
    expect(moved.allocations[1]?.lines.map(({ position }) => [position.lotId, position.ownerId])).toEqual([
      earlierContributor || coherent ? old : clean,
    ]);
    expect(moved.event.positiveLayerProvenanceTransfers).toHaveLength(coherent ? 1 : 2);
    expect(moved.event.unwitnessedStockMovements).toBeUndefined();
    expect(await inventory.stock.transferManyByPolicy(command)).toEqual({ ...moved, replayed: true });
    if (!canonical) expect(readWorld).not.toHaveBeenCalled();
    if (scenario === "held-alternative") {
      const claim = await inventory.read.reservation("claim");
      expect(claim?.allocations[0]?.quantity).toEqual(parseQuantity("4", "piece"));
      expect((await inventory.read.reservationFeasibility()).groups[0]?.shortage).toEqual(parseQuantity("1", "piece"));
    }
    const positions = await inventory.read.positions({ itemId: "measured", placementNodeIds: ["destination"] });
    const remainingDebt = positions.find(({ key }) =>
      key.lotId === olderIdentity.lotId && key.ownerId === olderIdentity.ownerId);
    expect(remainingDebt?.measurements).toEqual({
      primary: { axisId: "pieces", quantity: parseQuantity("-1", "piece") },
      independent: [{ axisId: "weight", quantity: parseQuantity("-3", "kg") }],
    });
  });

  it.each([
    { canonical: false, debtWeight: "8", expectedLot: "clean" },
    { canonical: true, debtWeight: "8", expectedLot: "clean" },
    { canonical: false, debtWeight: "14", expectedLot: "old" },
    { canonical: true, debtWeight: "14", expectedLot: "old" },
  ])("settles a batch destination receiving only a report remainder ($debtWeight kg, canonical=$canonical)", async ({
    canonical, debtWeight, expectedLot,
  }) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const item = measuredItemCatalog("pieces", InventoryMeasurementRequirement.Optional).activeItem("measured");
    const box = defineInventoryPackaging({
      itemId: item.itemId, itemRevisionId: item.revisionId, revisionId: "box-v1", packageUnit: unitCode("box"),
      fixedContents: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("1", "piece") }),
    }, item);
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { measured: item.revisionId }, packagingRevisions: [box],
    });
    const inventory = createTestInventory(storage, catalog, clockAt(time3), InventoryDeficitPolicy.Record);
    /** Keep the exact crate count and its independently reported total weight. */
    const amount = (count: number, weight: string) =>
      packageAmount(count, box.revisionId, [{ axisId: "weight", value: weight, unit: "kg" }]);
    await inventory.stock.issue({
      operationId: "destination-debt", occurredAtEpochMs: time0,
      from: { itemId: item.itemId, placementNodeId: "destination" }, amount: amount(1, debtWeight),
    });
    for (const [lotId, placementNodeId, count, weight, occurredAtEpochMs] of [
      ["old", "source", 2, "4", time0], ["clean", "source", 2, "10", time1], ["follower", "other", 1, "1", time1],
    ] as const) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}`, occurredAtEpochMs,
        to: { itemId: item.itemId, lotId, placementNodeId }, amount: amount(count, weight),
      });
    }
    const command = {
      operationId: "move", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      requests: [
        { requestId: "report", selector: { itemId: item.itemId, placementNodeIds: ["source"] },
          method: InventoryAllocationMethod.Fifo, amount: amount(3, "18") },
        { requestId: "follower", selector: { itemId: item.itemId, placementNodeIds: ["other"] },
          method: InventoryAllocationMethod.Fifo, amount: amount(1, "1") },
      ],
    };
    const readWorld = vi.spyOn(backing, "readWorld");
    const moved = await inventory.stock.transferManyByPolicy(command);
    expect(moved.allocations.map(({ lines }) => lines.map(({ position }) => position.lotId))).toEqual([
      [expectedLot], ["follower"],
    ]);
    expect(moved.event.unwitnessedStockMovements).toEqual([expect.objectContaining({
      to: expect.objectContaining({ placementNodeId: "destination", packagingRevisionId: box.revisionId }),
      measurements: {
        primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity(debtWeight, "kg") }],
      },
    })]);
    expect(await inventory.stock.transferManyByPolicy(command)).toEqual({ ...moved, replayed: true });
    if (!canonical) expect(readWorld).not.toHaveBeenCalled();
    const arrivals = await inventory.read.positions({ itemId: item.itemId, placementNodeIds: ["destination"] });
    expect(arrivals.map(({ key }) => key.lotId).sort()).toEqual([expectedLot, "follower"].sort());
  });

  it.each([false, true].flatMap(
    /** Check direct and ordered transfers through both storage routes. */
    (canonical) => ["later lot", "earlier lot", "explicit bucket in batch", "complete", "unused bucket", "impossible"].map(
      /** Vary which exact arrival can settle the same reported movement. */
      (scenario) => ({ canonical, scenario })
    )
  ))("checks a remainder first introduced by retry ($scenario, canonical=$canonical)", async ({ canonical, scenario }) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const base = measuredItemCatalog("pieces").activeItem("measured");
    const unusedBucket = scenario === "unused bucket";
    const complete = scenario === "complete" || unusedBucket;
    const batch = scenario === "explicit bucket in batch";
    const item = scenario === "complete" ? defineInventoryItem({
      ...base, tracking: { ...base.tracking, lot: InventoryTrackingRequirement.Required },
    }) : base;
    const other = defineScalarInventoryItem({ itemId: "other", revisionId: "other-v1", axisId: "pieces", unit: "piece" });
    const catalog = defineInventoryCatalog({
      itemRevisions: batch ? [item, other] : [item], activeItemRevisionIds: batch
        ? { measured: item.revisionId, other: other.revisionId } : { measured: item.revisionId },
    });
    const inventory = createTestInventory(storage, catalog, clockAt(time3), InventoryDeficitPolicy.Record);
    /** Keep the witness and the reported weight independently visible. */
    const measured = (pieces: string, weight: string) =>
      measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]);
    const selectedOwner = unusedBucket ? { ownerId: "selected-owner" } : {};
    const arrival = { itemId: item.itemId, placementNodeId: "destination", ...selectedOwner };
    const departure = { itemId: item.itemId, placementNodeId: "source", ...selectedOwner };
    const remainderOwner = batch ? { ownerId: "owner" } : {};
    // Neither the whole old lot nor a proportional remainder can land on this arrival.
    // This isolates choosing the retry's new remainder bucket from physical increment blockage.
    await inventory.stock.issue({
      operationId: "labelled-debt", occurredAtEpochMs: time0,
      from: { ...arrival, lotId: "old" }, amount: measured("1", "15"),
    });
    if (!complete) {
      const debt = scenario === "earlier lot" ? "8" : scenario === "impossible" ? "6" : "5";
      await inventory.stock.issue({
        operationId: "unlabelled-debt", occurredAtEpochMs: time0,
        from: { ...arrival, ...remainderOwner }, amount: measured("1", debt),
      });
    }
    const unusedOwner = "unrelated-owner";
    if (unusedBucket) {
      await inventory.stock.issue({
        operationId: "unrelated-debt", occurredAtEpochMs: time0,
        from: { ...arrival, ownerId: unusedOwner }, amount: measured("1", "5"),
      });
    }
    for (const [lotId, at, pieces, weight] of [
      ["old", time0, "2", "10"], ["light", time1, "1", "2"],
      ["later", time1 + 1, complete ? "2" : "1", complete ? "10" : "5"],
    ] as const) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}`, occurredAtEpochMs: at,
        to: { ...departure, lotId }, amount: measured(pieces, weight),
      });
    }
    if (batch) {
      await inventory.stock.receive({
        operationId: "receive-other", occurredAtEpochMs: time1,
        to: { itemId: other.itemId, placementNodeId: "source" }, amount: stockAmount("1", "piece"),
      });
    }
    const header = { operationId: "transfer", occurredAtEpochMs: time2, toPlacementNodeId: "destination" };
    const request = {
      selector: inventoryStockSelector(item.itemId, {
        placementNodeIds: ["source"],
        ...(unusedBucket ? { owner: { kind: InventoryOptionalIdentityConstraintKind.Allowed, valueIds: ["selected-owner"] } } : {}),
      }),
      method: InventoryAllocationMethod.Fifo, amount: measured("2", "10"),
    };
    /** Exercise the same measured choice with or without a separately transferable item. */
    const transfer = () => batch ? inventory.stock.transferManyByPolicy({
      ...header, requests: [
        { ...request, requestId: "measured", deficitPosition: { ...departure, ...remainderOwner } },
        { requestId: "other", selector: inventoryStockSelector(other.itemId, { placementNodeIds: ["source"] }),
          method: InventoryAllocationMethod.Fifo, amount: stockAmount("1", "piece") },
      ],
    }) : inventory.stock.transferByPolicy({
      ...header, ...request,
      ...(unusedBucket ? { deficitPosition: { ...departure, ownerId: unusedOwner } } : {}),
    });
    const before = (await backing.readWorld()).revision;
    const readWorld = vi.spyOn(backing, "readWorld");
    const reader = backing.readPositionSegment();
    const readExactPosition = vi.fn(reader.position);
    if (unusedBucket && !canonical) {
      vi.spyOn(backing, "readPositionSegment").mockReturnValue({ ...reader, position: readExactPosition });
    }
    if (scenario === "impossible") {
      await expect(transfer()).rejects.toThrow("cannot store its measured lines");
      expect((await backing.readWorld()).revision).toBe(before);
      expect(await backing.readOperation(header.operationId)).toBeUndefined();
      return;
    }
    const moved = await transfer();
    expect(moved.event.positiveLayerProvenanceTransfers?.filter(({ from }) => from.itemId === item.itemId))
      .toMatchObject([{ from: { lotId: scenario === "earlier lot" ? "light" : "later" } }]);
    expect(moved.event.positiveLayerProvenanceTransfers).toHaveLength(batch ? 2 : 1);
    if (complete) {
      expect(moved.event.unwitnessedStockMovements).toBeUndefined();
      if (!canonical && unusedBucket) {
        expect(readExactPosition.mock.calls.map(([id]) => id)).not.toContain(inventoryStockPositionIdentity({
          ...arrival, itemRevisionId: item.revisionId, ownerId: unusedOwner,
        }));
      }
    } else {
      expect(moved.event.unwitnessedStockMovements).toMatchObject([{
        from: { ...departure, ...remainderOwner }, to: { ...arrival, ...remainderOwner },
        measurements: {
          primary: { quantity: parseQuantity("1", "piece") },
          independent: [{ axisId: "weight", quantity: parseQuantity(scenario === "earlier lot" ? "8" : "5", "kg") }],
        },
      }]);
      const positions = await inventory.read.positions({ itemId: item.itemId, placementNodeIds: ["destination"] });
      expect(positions.every(({ key }) => key.lotId !== undefined)).toBe(true);
    }
    expect(await transfer()).toEqual({ ...moved, replayed: true });
    if (!canonical) expect(readWorld).not.toHaveBeenCalled();
  });

  it.each([false, true])("requires a lot on recorded transfer effects and moves witnessed stock (canonical: %s)", async (canonical) => {
    const item = defineScalarInventoryItem({ itemId: "lot-required", revisionId: "lot-required-v1", axisId: "pieces", unit: "piece",
      tracking: { lot: InventoryTrackingRequirement.Required, serial: InventoryTrackingRequirement.Optional }, });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } });
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog, clockAt(time3), InventoryDeficitPolicy.Record);
    await inventory.stock.receive({ operationId: "lot-receipt", occurredAtEpochMs: time0,
      to: { itemId: item.itemId, placementNodeId: "source", lotId: "witnessed" }, amount: stockAmount("1", "piece"), });
    const command = { occurredAtEpochMs: time1, itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: ["source"] }, method: InventoryAllocationMethod.Fifo,
      toPlacementNodeId: "destination", };
    const before = await backing.readWorld();
    await expect(inventory.stock.transferByPolicy({ ...command, operationId: "short", amount: stockAmount("2", "piece") }))
      .rejects.toThrow("Item requires lot identity.");
    await expect(inventory.stock.transfer({ operationId: "short-exact", occurredAtEpochMs: time1,
      from: { itemId: item.itemId, placementNodeId: "source", lotId: "witnessed" },
      toPlacementNodeId: "destination", amount: stockAmount("2", "piece"), }))
      .rejects.toThrow("Item requires lot identity.");
    expect(await backing.readOperation("short")).toBeUndefined();
    expect(await backing.readOperation("short-exact")).toBeUndefined();
    expect(await backing.readWorld()).toEqual(before);
    const full = await inventory.stock.transferByPolicy({ ...command, operationId: "full", amount: stockAmount("1", "piece") });
    expect(full.event.stockEffects.map(({ position }) => position.lotId)).toEqual(["witnessed", "witnessed"]);
  });

  it.each([false, true])("chooses storable FIFO source and destination balances (canonical: %s)", async (canonical) => {
    const item = defineInventoryItem({
      ...defineScalarInventoryItem({ itemId: "precise", revisionId: "precise-v1", axisId: "pieces", unit: "piece" }),
      independentAxes: [{
        axisId: "volume", role: InventoryMeasurementAxisRole.Independent,
        requirement: InventoryMeasurementRequirement.Required, unit: unitCode("L"),
      }],
    });
    const box = defineInventoryPackaging({
      itemId: item.itemId, itemRevisionId: item.revisionId, revisionId: "precise-box", packageUnit: unitCode("box"),
      fixedContents: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("1", "piece") }, [
        { axisId: "volume", quantity: parseQuantity("1.500000000000005", "L") },
      ]),
    }, item);
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { precise: item.revisionId }, packagingRevisions: [box],
    });
    const selected = { itemId: item.itemId, placementNodeIds: ["source"], lotIds: ["old", "new"] };
    const old = { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "source", lotId: "old", packagingRevisionId: box.revisionId };
    const young = { ...old, lotId: "new" };
    for (const kind of ["issue", "transfer"] as const) {
      for (const count of [1, 2]) {
        for (const withHold of [false, true]) {
          const backing = createInMemoryInventoryDurableStorage();
          const inventory = createTestInventory(
            canonical ? canonicalForwardingStorage(backing) : backing, catalog, clockAt(time3), InventoryDeficitPolicy.Record
          );
          await inventory.stock.receive({
            operationId: "old", occurredAtEpochMs: time0, to: old, amount: packageAmount(kind === "issue" ? 10 : 2, box.revisionId),
          });
          await inventory.stock.receive({
            operationId: "new", occurredAtEpochMs: time1, to: young, amount: packageAmount(2, box.revisionId),
          });
          if (kind === "transfer") {
            await inventory.stock.receiveMany({
              operationId: "destination", occurredAtEpochMs: time1,
              lines: [
                { to: { ...old, placementNodeId: "destination" }, amount: packageAmount(10, box.revisionId) },
                { to: { ...old, lotId: "excluded" }, amount: packageAmount(1, box.revisionId) },
              ],
            });
          }
          if (withHold) {
            const requested = parseQuantity("1", "piece");
            await inventory.reservations.reserve({
              operationId: "hold", reservationId: "hold", createdAtEpochMs: time1,
              itemRevisionId: item.revisionId, selector: selected, requested,
            });
            await inventory.reservations.allocate({
              operationId: "bind", reservationId: "hold", occurredAtEpochMs: time1,
              allocations: [{ position: young, quantity: requested }],
            });
          }
          const readWorld = canonical ? undefined : vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("whole world"));
          const reader = backing.readPositionSegment();
          const readPosition = vi.fn(reader.position);
          vi.spyOn(backing, "readPositionSegment").mockReturnValue({ ...reader, position: readPosition });
          const request = { selector: selected, amount: packageAmount(count, box.revisionId), method: InventoryAllocationMethod.Fifo };
          const preview = await inventory.read.planAllocation(request);
          const expected = count === 1 ? "new" : "old";
          // A source-only preview does not treat an unrelated destination as a constraint.
          expect(preview.lines.map((line) => line.position.lotId)).toEqual([kind === "issue" ? expected : "old"]);
          const command = { ...request, operationId: "move", occurredAtEpochMs: time2 };
          const result = kind === "issue"
            ? await inventory.stock.issueByPolicy(command)
            : await inventory.stock.transferByPolicy({ ...command, toPlacementNodeId: "destination" });
          const volume = count === 1 ? "1.500000000000005" : "3.000000000000010";
          const selectedPosition = expected === "new" ? young : old;
          const debit = {
            position: selectedPosition,
            evidence: expect.objectContaining({ packageCount: String(count) }),
            measurementsDelta: inventoryMeasurementVector({
              axisId: "pieces", quantity: parseQuantity(`-${count}`, "piece"),
            }, [{ axisId: "volume", quantity: parseQuantity(`-${volume}`, "L") }]),
          };
          const credit = {
            position: { ...selectedPosition, placementNodeId: "destination" },
            evidence: expect.objectContaining({ packageCount: String(count) }),
            measurementsDelta: inventoryMeasurementVector({
              axisId: "pieces", quantity: parseQuantity(String(count), "piece"),
            }, [{ axisId: "volume", quantity: parseQuantity(volume, "L") }]),
          };
          expect(result.event.stockEffects).toHaveLength(kind === "issue" ? 1 : 2);
          expect(result.event.stockEffects).toEqual(expect.arrayContaining(
            (kind === "issue" ? [debit] : [debit, credit]).map((effect) => expect.objectContaining(effect)),
          ));
          expect(result.event.unwitnessedStockMovements).toBeUndefined();
          if (!canonical && kind === "transfer") {
            const destinations = readPosition.mock.calls.map(([id]) => id).filter((id) => id.includes("destination"));
            expect(destinations).toContain(inventoryStockPositionIdentity({ ...old, placementNodeId: "destination" }));
            expect(destinations.some((id) => id.includes("excluded"))).toBe(false);
            if (count === 2) {
              expect(destinations).not.toContain(inventoryStockPositionIdentity({ ...young, placementNodeId: "destination" }));
            }
          }
          if (readWorld !== undefined) expect(readWorld).not.toHaveBeenCalled();
          const replay = kind === "issue"
            ? await inventory.stock.issueByPolicy(command)
            : await inventory.stock.transferByPolicy({ ...command, toPlacementNodeId: "destination" });
          expect(replay).toEqual({ ...result, replayed: true });
        }
      }
    }
  });

  it.each([
    { canonical: false, kind: "issue" }, { canonical: true, kind: "issue" },
    { canonical: false, kind: "transfer" }, { canonical: true, kind: "transfer" },
  ] as const)("checks final source remainders for $kind batch requests (canonical: $canonical)", async ({ canonical, kind }) => {
    const item = measuredItemCatalog("pieces").activeItem("measured");
    const independent = defineScalarInventoryItem({ itemId: "independent", revisionId: "independent-v1", axisId: "pieces", unit: "piece" });
    const box = defineInventoryPackaging({
      itemId: item.itemId, itemRevisionId: item.revisionId, revisionId: "remainder-box", packageUnit: unitCode("box"),
      fixedContents: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("1", "piece") }, [
        { axisId: "weight", quantity: parseQuantity("1.500000000000005", "kg") },
      ]),
    }, item);
    const catalog = defineInventoryCatalog({
      itemRevisions: [item, independent], packagingRevisions: [box],
      activeItemRevisionIds: { [item.itemId]: item.revisionId, [independent.itemId]: independent.revisionId },
    });
    for (const scenario of ["one request", "other item", "disjoint lot", "shared lot", "pinned remainder",
      "unstorable alternate", "pinned followers", "spent alternate", "remaining alternate"] as const) {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog);
      for (const [lotId, count, occurredAtEpochMs] of [["old", 10, time0], ["later", 2, time1]] as const) {
        await inventory.stock.receive({
          operationId: `receive-${lotId}`, occurredAtEpochMs,
          to: { itemId: item.itemId, placementNodeId: "source", lotId }, amount: packageAmount(count, box.revisionId),
        });
      }
      if (scenario === "unstorable alternate") {
        await inventory.stock.receive({
          operationId: "receive-middle", occurredAtEpochMs: time0 + 1,
          to: { itemId: item.itemId, placementNodeId: "source", lotId: "middle" },
          amount: packageAmount(10, box.revisionId),
        });
      }
      const method = InventoryAllocationMethod.Fifo;
      const amount = packageAmount(1, box.revisionId);
      const withPriorDraw = scenario === "spent alternate" || scenario === "remaining alternate";
      const pinned = scenario === "shared lot" || scenario === "pinned remainder";
      const selector = {
        itemId: item.itemId, placementNodeIds: ["source"],
        ...(pinned ? { lotIds: ["old"] } : {}),
      };
      const requests: InventoryOncePolicyBatchRequest[] = [{ requestId: "package", selector, amount, method }];
      if (scenario === "other item") {
        const amount = stockAmount("1", "piece");
        await inventory.stock.receive({
          operationId: "receive-independent", occurredAtEpochMs: time1,
          to: { itemId: independent.itemId, placementNodeId: "source" }, amount,
        });
        requests.push({ requestId: "independent", selector: { ...selector, itemId: independent.itemId }, amount, method });
      } else if (scenario === "disjoint lot" || scenario === "shared lot" || scenario === "pinned remainder" ||
          scenario === "unstorable alternate") {
        requests.push({
          requestId: "peer", selector: { ...selector, lotIds: [scenario === "shared lot" ? "old" : "later"] },
          amount, method,
        });
      } else if (scenario === "pinned followers") {
        for (const requestId of ["old-first", "old-second"]) {
          requests.push({ requestId, selector: { ...selector, lotIds: ["old"] }, amount, method });
        }
      } else if (withPriorDraw) {
        await inventory.stock.receive({
          operationId: "receive-before-retry", occurredAtEpochMs: time0 + 1,
          to: { itemId: item.itemId, placementNodeId: "source", lotId: "prefix" },
          amount: packageAmount(scenario === "spent alternate" ? 1 : 2, box.revisionId),
        });
        requests.unshift({ requestId: "prefix", selector: { ...selector, lotIds: ["prefix"] }, amount, method });
        for (const requestId of ["old-first", "old-second"]) {
          requests.push({ requestId, selector: { ...selector, lotIds: ["old", "prefix"] }, amount, method });
        }
      }
      const readWorld = vi.spyOn(backing, "readWorld");
      const reader = backing.readPositionSegment();
      const readPosition = vi.fn(reader.position);
      vi.spyOn(backing, "readPositionSegment").mockReturnValue({ ...reader, position: readPosition });
      const command = { operationId: "batch", occurredAtEpochMs: time2, requests };
      /** Independently exercise each public batch recorder and the same-intent receipt replay. */
      const move = () => kind === "issue" ? inventory.stock.issueManyByPolicy(command)
        : inventory.stock.transferManyByPolicy({ ...command, toPlacementNodeId: "destination" });
      if (scenario === "pinned remainder") {
        const before = await backing.readWorld();
        await expect(move()).rejects.toThrow();
        expect(await backing.readWorld()).toEqual(before);
        expect(await backing.readOperation(command.operationId)).toBeUndefined();
        expect(await inventory.read.planAllocation({
          selector: { ...selector, lotIds: ["later"] }, amount: packageAmount(2, box.revisionId), method,
        })).toMatchObject({ shortfall: { amountMinor: 0 } });
        continue;
      }
      const result = await move();
      const picked = scenario === "shared lot" ? "old" : withPriorDraw ? "prefix" : "later";
      const pickedLots = result.allocations.map(({ lines }) => lines.map(({ position }) => position.lotId));
      expect(pickedLots[0]).toEqual([picked]);
      const effects = result.event.stockEffects.filter(({ position }) => position.itemId === item.itemId);
      const sourceEffects = effects.filter(({ position }) => position.placementNodeId === "source");
      const sourceDebits = sourceEffects.map(({ position, measurementsDelta }) =>
        [position.lotId, measurementsDelta.primary.quantity.amountMinor]);
      if (scenario === "spent alternate") {
        expect(pickedLots).toEqual([["prefix"], ["later"], ["old"], ["old"]]);
        expect(sourceDebits).toHaveLength(3);
        expect(sourceDebits).toEqual(expect.arrayContaining([["prefix", -1], ["later", -1], ["old", -2]]));
      } else if (scenario === "remaining alternate") {
        expect(pickedLots).toEqual([["prefix"], ["old"], ["old"], ["prefix"]]);
        expect(sourceDebits).toHaveLength(2);
        expect(sourceDebits).toEqual(expect.arrayContaining([["prefix", -2], ["old", -2]]));
      } else if (scenario === "pinned followers") {
        expect(pickedLots.slice(1)).toEqual([["old"], ["old"]]);
        expect(sourceDebits).toEqual(expect.arrayContaining([["later", -1], ["old", -2]]));
        expect(sourceDebits).toHaveLength(2);
      } else {
        const count = scenario === "shared lot" || scenario === "disjoint lot" || scenario === "unstorable alternate" ? 2 : 1;
        expect(sourceDebits).toEqual([[picked, -count]]);
      }
      expect(effects).toHaveLength(sourceEffects.length * (kind === "issue" ? 1 : 2));
      expect(result.event.unwitnessedStockMovements).toBeUndefined();
      expect(await move()).toEqual({ ...result, replayed: true });
      if (!canonical) expect(readWorld).not.toHaveBeenCalled();
      if (!canonical && kind === "issue") expect(readPosition).not.toHaveBeenCalled();
    }
  });

  it("attributes a deficit in exact identity order on both conformant read routes", async () => {
    const catalog = createTabletCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
    for (const lotId of ["B", "A"]) {
      await inventory.stock.receive({
        operationId: "ordered-availability-" + lotId, occurredAtEpochMs: time0,
        to: loosePosition("store", { lotId }), amount: stockAmount("5", "piece"),
      });
    }
    await inventory.stock.issue({
      operationId: "ordered-availability-deficit", occurredAtEpochMs: time1,
      from: loosePosition("store"), amount: stockAmount("2", "piece"),
    });
    const scope = {
      storage, catalog, itemRevisionId: "item-a-v2", atEpochMs: time2,
      selector: { itemId: "item-a", placementNodeIds: ["store"], lotIds: ["A"] },
    };
    const ordered = await readInventoryScopedStockAvailability(scope);
    const canonical = createTestInventory(canonicalForwardingStorage(storage), catalog, undefined, InventoryDeficitPolicy.Record);
    expect((await canonical.read.availability(scope.selector, time2)).revisions[0]).toMatchObject(ordered);
    const three = parseQuantity("3", "piece");
    expect(ordered.onHand.primary.quantity).toEqual(three);
    expect(ordered.usableOnHand.primary.quantity).toEqual(three);
    expect(ordered.unallocatedUsablePhysical).toEqual(three);
  });

  it.each([false, true])("retains FIFO age only for positive conserved arrivals (canonical: %s)", async (canonical) => {
    const item = defineScalarInventoryItem({ itemId: "age", revisionId: "age-v1", axisId: "pieces", unit: "piece" });
    const packaging = defineScalarInventoryPackaging({ revisionId: "age-box", item, packageUnit: "box", contains: "1" });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
      packagingRevisions: [packaging] });
    const loose = { itemId: item.itemId, placementNodeId: "store" };
    const boxed = { ...loose, packagingRevisionId: packaging.revisionId };
    const room = { ...loose, placementNodeId: "room" };
    const routes = {
      transfer: { from: loose, to: room },
      status: { from: { ...loose, statusId: "available" }, to: { ...loose, statusId: "quarantine" } },
      owner: { from: { ...loose, ownerId: "source-owner" }, to: { ...loose, ownerId: "destination-owner" } },
      pack: { from: loose, to: boxed },
      unpack: { from: boxed, to: loose },
      contents: { from: loose, to: room },
    };
    for (const verb of ["transfer", "status", "owner", "pack", "unpack", "contents"] as const) {
      for (const [moved, debt] of [[1, 2], [1, 1], [2, 1]] as const) {
        const storage = policyPickingStorage(canonical);
        const inventory = createTestInventory(storage, catalog, clockAt(time3), InventoryDeficitPolicy.Record);
        const { from, to } = routes[verb];
        const amount = stockAmount(String(moved), "piece");
        await inventory.stock.receive({ operationId: "receive-age", occurredAtEpochMs: time0, to: from,
          amount: verb === "unpack" ? packageAmount(moved, packaging.revisionId) : amount });
        await inventory.stock.issue({ operationId: "record-destination-debt", occurredAtEpochMs: time1, from: to,
          amount: verb === "pack" ? packageAmount(debt, packaging.revisionId) : stockAmount(String(debt), "piece") });
        const operation = { operationId: "settle-destination-debt", occurredAtEpochMs: time2 };
        /** Exercise each public conserved movement against the same signed balance setup. */
        const move = () => {
          switch (verb) {
            case "pack": return inventory.stock.pack({ ...operation, from, packagingRevisionId: packaging.revisionId, packageCount: moved });
            case "unpack": return inventory.stock.unpack({ ...operation, from, packageCount: moved });
            case "status": return inventory.stock.changeStatus({ ...operation, from, amount, toStatusId: "quarantine" });
            case "owner": return inventory.stock.changeOwner({ ...operation, from, amount, toOwnerId: "destination-owner" });
            case "contents": return inventory.placement.moveContents({ ...operation, nodeId: "store", into: "room" });
            case "transfer": return inventory.stock.transfer({ ...operation, from, amount, toPlacementNodeId: "room" });
          }
        };
        if (verb === "status" && moved < debt) {
          const reject = createTestInventory(storage, catalog, clockAt(time3), InventoryDeficitPolicy.Reject);
          await expect(reject.stock.changeStatus({ ...operation, operationId: "reject-negative-settlement",
            from, amount, toStatusId: "quarantine" })).rejects.toThrow(/negative/i);
        }
        const result = await move();
        expect(result.event.positiveLayerProvenanceTransfers, verb).toHaveLength(1);
        const destinationBalance = moved - debt;
        const rows = await inventory.read.positions({ itemId: item.itemId });
        if (destinationBalance === 0) expect(rows, verb).toEqual([]);
        else expect(rows, verb).toMatchObject([{ key: to, measurements: { primary: {
          quantity: parseQuantity(String(destinationBalance), "piece"),
        } } }]);
        const age = (await inventory.read.world()).projection.positiveLayerStartedAtEpochMsByPositionId;
        const destinationId = inventoryStockPositionIdentity({ ...to, itemRevisionId: item.revisionId });
        expect(age, verb).toEqual(destinationBalance > 0 ? { [destinationId]: time0 } : {});
      }
    }
  });

  it.each([false, true])("settles target revision debt while carrying only positive FIFO age (canonical: %s)", async (canonical) => {
    const definition = { itemId: "age", axisId: "pieces", unit: "piece" };
    const before = defineScalarInventoryItem({ ...definition, revisionId: "age-before" });
    const after = defineScalarInventoryItem({ ...definition, revisionId: "age-after" });
    const catalog = defineInventoryCatalog({ itemRevisions: [before, after], activeItemRevisionIds: { [after.itemId]: after.revisionId } });
    const position = { itemId: before.itemId, placementNodeId: "store", lotId: "from-before" };
    for (const moved of [1, 2]) {
      const inventory = createTestInventory(policyPickingStorage(canonical), catalog, clockAt(time3), InventoryDeficitPolicy.Record);
      await inventory.stock.receive({ operationId: "old-revision-stock", occurredAtEpochMs: time0, to: position,
        itemRevisionId: before.revisionId, amount: stockAmount(String(moved), "piece") });
      await inventory.stock.issue({ operationId: "new-revision-debt", occurredAtEpochMs: time1, from: position,
        itemRevisionId: after.revisionId, amount: stockAmount("1", "piece") });
      const plan = await inventory.stock.planRevisionTransition({ itemId: position.itemId, fromRevisionId: before.revisionId,
        toRevisionId: after.revisionId, conversion: { sourceAmount: "1", targetAmount: "1" } });
      expect(plan.applicable).toBe(true);
      await inventory.stock.transitionRevision({ operationId: "convert-revision", occurredAtEpochMs: time2, plan,
        reason: "Same physical unit" });
      const world = await inventory.read.world();
      const destinationId = inventoryStockPositionIdentity({ ...position, itemRevisionId: after.revisionId });
      expect(world.projection.positiveLayerStartedAtEpochMsByPositionId)
        .toEqual(moved === 1 ? {} : { [destinationId]: time0 });
      expect(Object.values(world.projection.positions).map(({ key, measurements }) => [key.itemRevisionId, measurements.primary.quantity]))
        .toEqual(moved === 1 ? [] : [[after.revisionId, parseQuantity("1", "piece")]]);
    }
  });

  it.each(
    (["status", "pack", "unpack", "revision", "contents"] as const).flatMap(
      (kind) => (["count", "correction"] as const).map((replay) => ({ kind, replay }))
    )
  )("retains $kind movement when $replay replay omits its source receipt", async ({ kind, replay }) => {
    const definition = { itemId: "count-item", axisId: "pieces", unit: "piece" };
    const earlier = defineScalarInventoryItem({ ...definition, revisionId: "count-item-earlier" });
    const item = defineScalarInventoryItem({ ...definition, revisionId: "count-item-current" });
    const packaging = defineScalarInventoryPackaging({ revisionId: "count-box", item, packageUnit: "box", contains: "1" });
    const catalog = defineInventoryCatalog({ itemRevisions: [earlier, item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
      packagingRevisions: [packaging] });
    const loose = { itemId: item.itemId, placementNodeId: "store" };
    const itemScope = { itemId: item.itemId };
    const destinationPlacementNodeId = kind === "contents" ? "room" : loose.placementNodeId;
    const scope = { ...itemScope, placementNodeIds: [destinationPlacementNodeId] };
    const boxed = { ...loose, packagingRevisionId: packaging.revisionId };
    const available = { ...loose, statusId: "available" };
    const selector = kind === "status" ? { ...scope, statusIds: ["quarantine"] }
      : kind === "pack" ? { ...scope, packagingRevisionIds: [packaging.revisionId] }
      : kind === "unpack" ? { ...scope, packagingRevision: { kind: InventoryOptionalIdentityConstraintKind.Absent } } : scope;
    const amount = stockAmount("2", "piece");

    for (const canonical of [false, true]) {
      const inventory = createTestInventory(policyPickingStorage(canonical), catalog, clockAt(time3), InventoryDeficitPolicy.Record);
      const source = kind === "status" ? available : kind === "unpack" ? boxed : loose;
      const receiptOccurredAtEpochMs = replay === "correction" ? time0 : time2;
      const { event: receipt } = await inventory.stock.receive({ operationId: "source-receipt", occurredAtEpochMs: receiptOccurredAtEpochMs, to: source,
        itemRevisionId: kind === "revision" ? earlier.revisionId : item.revisionId,
        amount: kind === "unpack" ? packageAmount(2, packaging.revisionId) : amount });
      if (replay === "count") {
        await inventory.counts.start({ operationId: "start-count", countId: "count", selector, itemRevisionId: item.revisionId, startedAtEpochMs: time0 });
      }
      const movement = { operationId: "conserved-movement", occurredAtEpochMs: time1 };
      /** Dispatch the supported one-to-one movements through their public commands. */
      const move = async () => {
        switch (kind) {
          case "status": return inventory.stock.changeStatus({ ...movement, from: available, amount, toStatusId: "quarantine" });
          case "pack": return inventory.stock.pack({ ...movement, from: loose, packagingRevisionId: packaging.revisionId, packageCount: 2 });
          case "unpack": return inventory.stock.unpack({ ...movement, from: boxed, packageCount: 2 });
          case "contents": return inventory.placement.moveContents({ ...movement, nodeId: loose.placementNodeId, into: destinationPlacementNodeId });
          case "revision": {
            const plan = await inventory.stock.planRevisionTransition({ itemId: item.itemId, fromRevisionId: earlier.revisionId,
              toRevisionId: item.revisionId, conversion: { sourceAmount: "1", targetAmount: "1" } });
            return inventory.stock.transitionRevision({ ...movement, plan, reason: "Same physical unit" });
          }
        }
      };
      const { event } = await move();
      expect(event.positiveLayerProvenanceTransfers).toHaveLength(1);
      const [route] = event.positiveLayerProvenanceTransfers ?? [];
      if (route === undefined) throw new Error("Expected a conserved stock route.");
      const [arrival] = await inventory.read.positions(selector);
      if (arrival === undefined) throw new Error("Expected the current destination stock.");
      expect(Object.values((await inventory.read.world()).projection.positiveLayerStartedAtEpochMsByPositionId))
        .toEqual([receiptOccurredAtEpochMs]);
      const signedBalances = [[route.from, parseQuantity("-2", "piece")], [route.to, parseQuantity("2", "piece")]];

      if (replay === "correction") {
        const correction = await inventory.stock.correct({ operationId: "omit-source-receipt", occurredAtEpochMs: time2,
          correctsEventId: receipt.eventId, reason: "The source receipt did not occur.", replaceWith: (plans) => plans.omit() });
        expect(correction.event.historicalImpact?.deficits).toMatchObject([{
          position: route.from, maximumDeficit: { primary: { quantity: parseQuantity("2", "piece") } },
        }]);
        const world = await inventory.read.world();
        expect(world.projection.events[event.eventId]).toEqual(event);
        const balances = (await inventory.read.positions(itemScope)).map(({ key, measurements }) => [key, measurements.primary.quantity]);
        expect(balances).toHaveLength(2);
        expect(balances).toEqual(expect.arrayContaining(signedBalances));
        expect(Object.values(world.projection.positiveLayerStartedAtEpochMsByPositionId)).toEqual([time1]);
        continue;
      }

      const unfiltered = { catalog, events: [{ ...event, recordSequence: 1 }], deficitPolicy: InventoryDeficitPolicy.Record };
      const occurrenceCut = { ...unfiltered, [replayEffectiveStockAge]: "occurrence-cut" };
      expect(() => projectInventoryEvents(unfiltered)).toThrow("is not currently positive");
      const balances = Object.values(projectInventoryEvents(occurrenceCut).positions)
        .map(({ key, measurements }) => [key, measurements.primary.quantity]);
      expect(balances).toHaveLength(2);
      expect(balances).toEqual(expect.arrayContaining(signedBalances));

      await inventory.counts.observe({ countId: "count", operationId: "observe-count", observedAtEpochMs: time1,
        observations: [{ position: arrival.key,
          measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] } }] });
      await inventory.stock.receive({ operationId: "receive-after-observation", occurredAtEpochMs: time2,
        to: { ...arrival.key, placementNodeId: destinationPlacementNodeId },
        amount: kind === "pack" ? packageAmount(3, packaging.revisionId) : stockAmount("3", "piece") });
      const reconciled = await inventory.counts.reconcile({ countId: "count", operationId: "reconcile-count", completedAtEpochMs: time3 });
      expect(reconciled.count.status).toBe(InventoryCountStatus.Completed);
      expect(reconciled.event?.stockEffects).toMatchObject([{ position: arrival.key,
        measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } } }]);
      expect((await inventory.read.positions(itemScope)).map(({ key, measurements }) => [key, measurements.primary.quantity]))
        .toEqual([[arrival.key, parseQuantity("4", "piece")]]);
    }
  });

  it.each([false, true])("reconciles a Reject count cut with a backdated transfer (canonical: %s)", async (canonical) => {
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(policyPickingStorage(canonical), catalog);
    const from = loosePosition("store");
    const to = loosePosition("room");
    const selector = { itemId: from.itemId, placementNodeIds: [to.placementNodeId] };
    const one = stockAmount("1", "piece");
    const two = stockAmount("2", "piece");
    const three = stockAmount("3", "piece");

    await inventory.counts.start({ countId: "reject-cut", operationId: "start-reject-cut", selector, startedAtEpochMs: time0 });
    await inventory.stock.receive({ operationId: "source-after-cut", occurredAtEpochMs: time2, to: from, amount: three });
    const { event } = await inventory.stock.transfer({
      operationId: "backdated-transfer", occurredAtEpochMs: time1, from, toPlacementNodeId: to.placementNodeId, amount: two,
    });
    const [arrival] = await inventory.read.positions(selector);
    if (arrival === undefined) throw new Error("Expected the transfer arrival.");
    const [route] = event.positiveLayerProvenanceTransfers ?? [];
    if (route === undefined) throw new Error("Expected the transfer route.");

    await inventory.counts.observe({
      countId: "reject-cut", operationId: "observe-reject-cut", observedAtEpochMs: time1,
      observations: [{ position: arrival.key, measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] } }],
    });
    await inventory.stock.receive({ operationId: "arrival-after-cut", occurredAtEpochMs: time2, to, amount: three });
    const reconciled = await inventory.counts.reconcile({ countId: "reject-cut", operationId: "reconcile-reject-cut", completedAtEpochMs: time3 });
    expect(reconciled.count.status).toBe(InventoryCountStatus.Completed);
    expect(reconciled.event?.stockEffects).toMatchObject([
      { position: arrival.key, measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } } },
    ]);
    const cut = { catalog, events: [{ ...event, recordSequence: 1 }], deficitPolicy: InventoryDeficitPolicy.Reject,
      [replayEffectiveStockAge]: "occurrence-cut" };
    const cutBalances = Object.values(projectInventoryEvents(cut).positions).map(({ key, measurements }) => [key, measurements.primary.quantity]);
    expect(cutBalances).toHaveLength(2);
    expect(cutBalances).toEqual(expect.arrayContaining([[route.from, parseQuantity("-2", "piece")], [route.to, parseQuantity("2", "piece")]]));
    await expect(inventory.stock.issue({ operationId: "reject-live-deficit", occurredAtEpochMs: time3, from, amount: two })).rejects.toThrow();
    const currentBalances = (await inventory.read.positions({ itemId: from.itemId })).map(({ key, measurements }) => [key, measurements.primary.quantity]);
    expect(currentBalances).toHaveLength(2);
    expect(currentBalances).toEqual(expect.arrayContaining([[route.from, parseQuantity("1", "piece")], [route.to, parseQuantity("4", "piece")]]));
  });

  it.each([false, true])("requires the original layer for a serialized source in filtered replay (canonical: %s)", async (canonical) => {
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(policyPickingStorage(canonical), catalog, clockAt(time3), InventoryDeficitPolicy.Record);
    const source = loosePosition("store", { serialId: "serial-at-cut", statusId: "available" });
    const amount = stockAmount("1", "piece");
    const { event: receipt } = await inventory.stock.receive({ operationId: "serial-source-after-cut", occurredAtEpochMs: time2, to: source, amount });
    const { event } = await inventory.stock.changeStatus({ operationId: "serial-movement-at-cut", occurredAtEpochMs: time1,
      from: source, amount, toStatusId: "quarantine" });
    expect(event.positiveLayerProvenanceTransfers).toHaveLength(1);
    const occurrenceCut = { catalog, events: [{ ...event, recordSequence: 1 }], deficitPolicy: InventoryDeficitPolicy.Record,
      [replayEffectiveStockAge]: "occurrence-cut" };
    expect(() => projectInventoryEvents(occurrenceCut)).toThrow("is not currently positive");
    const before = await inventory.read.world();
    await expect(inventory.stock.correct({ operationId: "omit-serial-source", occurredAtEpochMs: time3, correctsEventId: receipt.eventId,
      reason: "The source receipt did not occur.", replaceWith: (plans) => plans.omit() })).rejects.toThrow("cannot represent a negative serialized resource");
    expect(await inventory.read.world()).toEqual(before);
    expect(Object.values(before.projection.positiveLayerStartedAtEpochMsByPositionId)).toEqual([time2]);
  });

  it.each([false, true])("settles ordinary destination debt on lifecycle receipt or release (canonical: %s)", async (canonical) => {
    const source = loosePosition("store");
    const destination = loosePosition("room");
    for (const action of ["receive", "release"] as const) {
      for (const [moved, debt] of [[1, 2], [1, 1], [2, 1]] as const) {
        const inventory = createTestInventory(policyPickingStorage(canonical), undefined, clockAt(time3), InventoryDeficitPolicy.Record);
        const amount = stockAmount(String(moved), "piece");
        await inventory.stock.receive({ operationId: "seed-age", occurredAtEpochMs: time0, to: source, amount });
        await inventory.transfers.prepare({ operationId: "prepare-move", occurredAtEpochMs: time1, transferId: "movement",
          transitPlacementNodeId: "transit", destinationPlacementNodeId: "room", lines: [{ lineId: "stock", from: source, amount }] });
        const arrival = action === "release" ? source : destination;
        await inventory.stock.issue({ operationId: "record-arrival-debt", occurredAtEpochMs: time1 + 1, from: arrival,
          amount: stockAmount(String(debt), "piece") });
        if (action === "receive") {
          await inventory.transfers.dispatch({ operationId: "dispatch-move", occurredAtEpochMs: time1 + 2, transferId: "movement" });
        }
        const command = { operationId: "complete-move", occurredAtEpochMs: time2, transferId: "movement" };
        const result = action === "release" ? await inventory.transfers.release(command) : await inventory.transfers.receive(command);
        expect(result.transfer.status).toBe(action === "release" ? InventoryTransferStatus.Released : InventoryTransferStatus.Received);
        const world = await inventory.read.world();
        const arrivalId = inventoryStockPositionIdentity({ ...arrival, itemRevisionId: "item-a-v2" });
        expect(world.projection.positiveLayerStartedAtEpochMsByPositionId)
          .toEqual(moved > debt ? { [arrivalId]: time0 } : {});
        expect(Object.values(world.projection.positions).map(({ key, measurements }) => [key.placementNodeId, measurements.primary.quantity]))
          .toEqual(moved === debt ? [] : [[arrival.placementNodeId, parseQuantity(String(moved - debt), "piece")]]);
      }
    }
  });

  it.each([false, true])("validates fixed-package effects and broad claims at exact scale (grouped: %s)", async (grouped) => {
    const item = measuredItemCatalog("pieces").activeItem("measured");
    const packageId = "precise-weight-box";
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { measured: item.revisionId },
      packagingRevisions: [{
        revisionId: packageId, itemId: item.itemId, itemRevisionId: item.revisionId, packageUnit: unitCode("box"),
        fixedContents: {
          primary: { axisId: "pieces", quantity: parseQuantity("1.000000000000000", "piece") },
          independent: [{ axisId: "weight", quantity: parseQuantity("1.000000000000000", "kg") }],
        },
      }],
    });
    const inventory = createTestInventory(undefined, catalog);
    const to = { itemId: item.itemId, placementNodeId: "store" };
    const lines = grouped
      ? [{ to, amount: packageAmount(5, packageId) }, { to, amount: packageAmount(5, packageId) }]
      : [{ to, amount: packageAmount(10, packageId) }];
    const received = await inventory.stock.receiveMany({
      operationId: "receive-grouped-precise-packages", occurredAtEpochMs: time0,
      lines,
    });
    const storedWeight = parseQuantity("10.00000000000000", "kg");
    expect(received.event.stockEffects).toMatchObject([{
      measurementsDelta: { independent: [{ quantity: storedWeight }] },
    }]);
    expect(() => defineInventoryEvent({
      catalog, event: { ...received.event, stockEffects: received.event.stockEffects.map((effect) => ({
        ...effect,
        measurementsDelta: {
          ...effect.measurementsDelta,
          independent: [{ axisId: "weight", quantity: parseQuantity("9.00000000000000", "kg") }],
        },
      })) },
    })).toThrow("does not match the same whole package count");
    const storedPieces = parseQuantity("10.00000000000000", "piece");
    await inventory.reservations.reserve({
      reservationId: "claim-grouped-precise-packages", operationId: "reserve-grouped-precise-packages",
      itemRevisionId: item.revisionId, selector: { itemId: item.itemId }, requested: storedPieces, createdAtEpochMs: time1,
    });
    expect((await inventory.read.reservationFeasibility(time2)).groups).toMatchObject([{
      requested: storedPieces, fulfillable: storedPieces, shortage: parseQuantity("0.000000000000000", "piece"),
    }]);
  });

  it("publishes a witnessed issue and a later exact-position shortage in the same batch", async () => {
    for (const storage of [createInMemoryInventoryDurableStorage(), createInMemoryInventoryDurableStorage({ failpoint: () => undefined })]) {
      const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
      const from = loosePosition("store");
      const amount = stockAmount("1", "piece");
      await inventory.stock.receive({ operationId: "receive-for-shared-issue", occurredAtEpochMs: time0, to: from, amount });
      const request = { selector, method: InventoryAllocationMethod.Fifo, amount };
      const command = {
        operationId: "shared-issue", occurredAtEpochMs: time1,
        requests: [
          { ...request, requestId: "witnessed" },
          { ...request, requestId: "shortage", deficitPosition: from },
        ],
      };
      const result = await inventory.stock.issueManyByPolicy(command);
      expect(result.allocations).toMatchObject([
        { requestId: "witnessed", lines: [{ allocatedPrimary: parseQuantity("1", "piece"), layerStartedAtEpochMs: time0 }] },
        { requestId: "shortage", lines: [], deficit: { primary: parseQuantity("1", "piece") } },
      ]);
      expect(result.event.stockEffects).toMatchObject([{
        measurementsDelta: { primary: { quantity: parseQuantity("-2", "piece") } },
      }]);
      expect(result.event.stockEffects[0]?.metadata).toBeUndefined();
      expect(await inventory.read.positions(selector)).toMatchObject([{
        measurements: { primary: { quantity: parseQuantity("-1", "piece") } },
      }]);
      expect(await inventory.stock.issueManyByPolicy(command)).toEqual({ ...result, replayed: true });
    }
  });

  it("keeps positive stock outside the owner scope out of a recorded movement", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
    const outside = loosePosition("store", { ownerId: "owner-b" });
    const inside = loosePosition("store", { ownerId: "owner-a" });
    await inventory.stock.receive({
      operationId: "receive-outside-owner", occurredAtEpochMs: time0, to: outside, amount: stockAmount("5", "piece"),
    });
    const before = storage.readSegmentedStockHead();
    const request = {
      selector: inventoryStockSelector("item-a", { placementNodeIds: ["store"], ownerIds: ["owner-a"] }),
      method: InventoryAllocationMethod.Fifo, amount: stockAmount("2", "piece"),
    };
    await expect(inventory.stock.transferByPolicy({
      ...request, deficitPosition: outside, operationId: "transfer-outside-owner", occurredAtEpochMs: time1,
      toPlacementNodeId: "destination",
    })).rejects.toThrow("positive stock outside the selected stock scope");
    await expect(inventory.stock.scrapByPolicy({
      ...request, deficitPosition: outside, operationId: "scrap-outside-owner", occurredAtEpochMs: time1, reason: "Discarded",
    })).rejects.toThrow("positive stock outside the selected stock scope");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    const moved = await inventory.stock.transferByPolicy({
      ...request, deficitPosition: inside, operationId: "transfer-owner-shortage", occurredAtEpochMs: time1,
      toPlacementNodeId: "destination",
    });
    expect(moved.event.unwitnessedStockMovements).toMatchObject([{
      from: inside, to: { ownerId: "owner-a", placementNodeId: "destination" },
      measurements: { primary: { quantity: parseQuantity("2", "piece") } },
    }]);
    expect(await inventory.read.positions({ itemId: "item-a", ownerIds: ["owner-b"] })).toMatchObject([
      { key: outside, measurements: { primary: { quantity: parseQuantity("5", "piece") } } },
    ]);
  });

  it("applies the transfer owner scope before posting an empty explicit shortage", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
    const before = storage.readSegmentedStockHead();
    const transfer = {
      selector: inventoryStockSelector("item-a", { placementNodeIds: ["store"], ownerIds: ["owner-a"] }),
      method: InventoryAllocationMethod.Fifo, amount: stockAmount("2", "piece"),
      occurredAtEpochMs: time1, toPlacementNodeId: "destination",
    };
    await expect(inventory.stock.transferByPolicy({
      ...transfer, operationId: "reject-empty-owner-b", deficitPosition: loosePosition("store", { ownerId: "owner-b" }),
    })).rejects.toThrow("outside the selected owner scope");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    const owned = await inventory.stock.transferByPolicy({
      ...transfer, operationId: "record-empty-owner-a", deficitPosition: loosePosition("store", { ownerId: "owner-a" }),
    });
    expect(owned.event.unwitnessedStockMovements).toMatchObject([{
      from: { ownerId: "owner-a" }, to: { ownerId: "owner-a", placementNodeId: "destination" },
    }]);
    const inferred = await inventory.stock.transferByPolicy({ ...transfer, operationId: "record-inferred-owner-a" });
    expect(inferred.event.unwitnessedStockMovements).toMatchObject([{
      from: { ownerId: "owner-a" }, to: { ownerId: "owner-a", placementNodeId: "destination" },
    }]);
  });

  it("applies the transfer status scope to an empty shortage and preserves a matching status", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
    const before = storage.readSegmentedStockHead();
    const transfer = {
      selector: inventoryStockSelector("item-a", { placementNodeIds: ["store"], statusIds: ["available"] }),
      method: InventoryAllocationMethod.Fifo, amount: stockAmount("2", "piece"),
      occurredAtEpochMs: time1, toPlacementNodeId: "destination",
    };
    await expect(inventory.stock.transferByPolicy({
      ...transfer, operationId: "reject-empty-quarantined", deficitPosition: loosePosition("store", { statusId: "quarantined" }),
    })).rejects.toThrow("outside the selected status scope");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    const explicit = await inventory.stock.transferByPolicy({
      ...transfer, operationId: "record-empty-available", deficitPosition: loosePosition("store", { statusId: "available" }),
    });
    expect(explicit.event.unwitnessedStockMovements).toMatchObject([{
      from: { statusId: "available" }, to: { statusId: "available", placementNodeId: "destination" },
    }]);
    const inferred = await inventory.stock.transferByPolicy({ ...transfer, operationId: "record-inferred-available" });
    expect(inferred.event.unwitnessedStockMovements).toMatchObject([{
      from: { statusId: "available" }, to: { statusId: "available", placementNodeId: "destination" },
    }]);
  });

  it("applies the transfer custodian scope to an empty explicit shortage", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
    const before = storage.readSegmentedStockHead();
    const transfer = {
      selector: inventoryStockSelector("item-a", { placementNodeIds: ["store"], custodianIds: ["carrier-a"] }),
      method: InventoryAllocationMethod.Fifo, amount: stockAmount("2", "piece"),
      occurredAtEpochMs: time1, toPlacementNodeId: "destination",
    };
    await expect(inventory.stock.transferByPolicy({
      ...transfer, operationId: "reject-other-carrier", deficitPosition: loosePosition("store", { custodianId: "carrier-b" }),
    })).rejects.toThrow("outside the selected stock scope");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    const moved = await inventory.stock.transferByPolicy({
      ...transfer, operationId: "record-selected-carrier", deficitPosition: loosePosition("store", { custodianId: "carrier-a" }),
    });
    expect(moved.event.unwitnessedStockMovements).toMatchObject([{
      from: { custodianId: "carrier-a" }, to: { custodianId: "carrier-a", placementNodeId: "destination" },
    }]);
    const inferred = await inventory.stock.transferByPolicy({ ...transfer, operationId: "record-inferred-carrier" });
    expect(inferred.event.unwitnessedStockMovements).toMatchObject([{
      from: { custodianId: "carrier-a" }, to: { custodianId: "carrier-a", placementNodeId: "destination" },
    }]);
  });

  it("keeps an empty policy scrap shortage in the selected custodian scope", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
    const before = storage.readSegmentedStockHead();
    const scrap = {
      selector: inventoryStockSelector("item-a", { placementNodeIds: ["store"], custodianIds: ["carrier-a"] }),
      method: InventoryAllocationMethod.Fifo, amount: stockAmount("2", "piece"),
      occurredAtEpochMs: time1, reason: "Discarded",
    };
    const rejectedOperationId = "scrap-empty-other-carrier";
    await expect(inventory.stock.scrapByPolicy({
      ...scrap, operationId: rejectedOperationId, deficitPosition: loosePosition("store", { custodianId: "carrier-b" }),
    })).rejects.toThrow("outside the selected stock scope");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(await storage.readOperation(rejectedOperationId)).toBeUndefined();

    const selected = loosePosition("store", { custodianId: "carrier-a" });
    const explicit = await inventory.stock.scrapByPolicy({
      ...scrap, operationId: "scrap-empty-selected-carrier", deficitPosition: selected,
    });
    const inferred = await inventory.stock.scrapByPolicy({ ...scrap, operationId: "scrap-inferred-carrier" });
    for (const result of [explicit, inferred]) {
      expect(result.event.unwitnessedStockMovements).toMatchObject([{
        from: selected, measurements: { primary: { quantity: parseQuantity("2", "piece") } },
      }]);
      expect(result.event.unwitnessedStockMovements?.[0]?.to).toBeUndefined();
    }
  });

  it.each([false, true])("plans beside an independent-axis hold (held lot expired: %s)", async (expired) => {
    const catalog = measuredItemCatalog("weight");
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog, clockAt(time1));
    const held = { itemId: "measured", placementNodeId: "store", lotId: "held" };
    const free = { ...held, lotId: "free" };
    const heldScope = { itemId: held.itemId, placementNodeIds: ["store"], lotIds: ["held"] };
    const amount = measuredStockAmount("2", "piece", [{ axisId: "weight", value: "4", unit: "kg" }]);
    await inventory.stock.receive({
      operationId: "seed-held", occurredAtEpochMs: time0, to: held, amount,
      ...(expired ? { lot: { expiresAtEpochMs: time2 } } : {}),
    });
    await inventory.stock.receive({ operationId: "seed-free", occurredAtEpochMs: time0, to: free, amount });
    const [position] = await inventory.read.positions(heldScope);
    if (position === undefined) throw new Error("Missing held stock.");
    const quantity = parseQuantity("4", "kg");
    await inventory.reservations.reserve({
      operationId: "reserve-held-weight", reservationId: "held-weight", itemRevisionId: "measured-v1",
      selector: heldScope, requested: quantity, createdAtEpochMs: time1,
    });
    await inventory.reservations.allocate({
      operationId: "allocate-held-weight", reservationId: "held-weight", occurredAtEpochMs: time1,
      allocations: [{ position: position.key, quantity }],
    });
    const request = { amount, method: InventoryAllocationMethod.Fifo, atEpochMs: time3 };
    const world = await inventory.read.world();
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
    const plan = await inventory.read.planAllocation({ ...request, selector: { ...heldScope, lotIds: ["free"] } });
    expect(plan.lines).toMatchObject([{ position: free, allocatedPrimary: parseQuantity("2", "piece") }]);
    expect(planInventoryAllocation({ ...request, selector: { ...heldScope, lotIds: ["free"] }, catalog, world }))
      .toEqual(plan);
    if (expired) {
      const scope = { itemId: held.itemId, placementNodeIds: ["store"] };
      const broad = await inventory.read.planAllocation({ ...request, selector: scope });
      expect(broad.lines).toEqual(plan.lines);
      expect(broad.expiredStockWasExcluded).toBe(true);
      expect(planInventoryAllocation({ ...request, selector: scope, catalog, world })).toEqual(broad);
    }
    await expect(inventory.read.planAllocation({ ...request, selector: heldScope, allowExpiredLots: expired }))
      .rejects.toThrow("cannot subtract an exact reservation on an independent axis");
    expect(readWorld).not.toHaveBeenCalled();
  });

  it.each([
    [false, InventoryDeficitPolicy.Reject], [false, InventoryDeficitPolicy.Record],
    [true, InventoryDeficitPolicy.Reject], [true, InventoryDeficitPolicy.Record],
  ] as const)("plans and transfers broad picks beside an active independent hold (canonical: %s, policy: %s)", async (canonical, policy) => {
    for (const measured of [true, false]) {
      const catalog = measuredItemCatalog("weight", measured ? InventoryMeasurementRequirement.Required : InventoryMeasurementRequirement.Optional);
      const inventory = createTestInventory(policyPickingStorage(canonical), catalog, clockAt(time3), policy);
      const scope = { itemId: "measured", placementNodeIds: ["store"] };
      const heldScope = { ...scope, lotIds: ["held"] };
      const received = measuredStockAmount("2", "piece", [{ axisId: "weight", value: "4", unit: "kg" }]);
      await inventory.stock.receive({ operationId: "receive-held", occurredAtEpochMs: time0,
        to: { itemId: scope.itemId, placementNodeId: "store", lotId: "held" }, amount: received });
      await inventory.stock.receive({ operationId: "receive-free", occurredAtEpochMs: time1,
        to: { itemId: scope.itemId, placementNodeId: "store", lotId: "free" }, amount: received });
      const [held] = await inventory.read.positions(heldScope);
      if (held === undefined) throw new Error("Expected active held stock.");
      const reserved = parseQuantity("4", "kg");
      await inventory.reservations.reserve({ operationId: "reserve-held", reservationId: "held-weight",
        itemRevisionId: "measured-v1", selector: heldScope, requested: reserved, createdAtEpochMs: time2 });
      await inventory.reservations.allocate({ operationId: "allocate-held", reservationId: "held-weight", occurredAtEpochMs: time2,
        allocations: [{ position: held.key, quantity: reserved }] });
      const request = { selector: scope, method: InventoryAllocationMethod.Fifo,
        amount: measured ? received : stockAmount("2", "piece"), atEpochMs: time3 };
      expect((await inventory.read.planAllocation(request)).lines).toMatchObject([{ position: { lotId: "free" } }]);
      await expect(inventory.read.planAllocation({ ...request, selector: heldScope })).rejects.toThrow("use explicit fulfillment lines");
      expect((await inventory.read.planAllocation({ ...request, allowAllocatedStock: true })).lines)
        .toMatchObject([{ position: { lotId: "held" } }]);
      const result = await inventory.stock.transferByPolicy({ ...request, operationId: "move-free",
        occurredAtEpochMs: time3, toPlacementNodeId: "room" });
      expect(result.event.stockEffects.filter(({ position }) => position.placementNodeId === "store"))
        .toMatchObject([{ position: { lotId: "free" } }]);
      expect((await inventory.read.reservationFeasibility(time3)).groups).toMatchObject([
        { reservationIds: ["held-weight"], shortage: parseQuantity("0", "kg") },
      ]);
    }
  });

  it("plans from positive stock when an independent-axis hold remains on a deficit", async () => {
    const inventory = createTestInventory(undefined, measuredItemCatalog("weight"), clockAt(time3), InventoryDeficitPolicy.Record);
    const selector = inventoryStockSelector("measured", { placementNodeIds: ["store", "other"] });
    const held = { itemId: selector.itemId, placementNodeId: "store", lotId: "held" };
    const heldScope = { itemId: selector.itemId, placementNodeIds: ["store"], lotIds: ["held"] };
    const amount = measuredStockAmount("2", "piece", [{ axisId: "weight", value: "4", unit: "kg" }]);
    await inventory.stock.receive({ operationId: "seed-held", occurredAtEpochMs: time0, to: held, amount });
    await inventory.stock.receive({
      operationId: "seed-free", occurredAtEpochMs: time0, to: { ...held, placementNodeId: "other", lotId: "free" },
      amount: measuredStockAmount("3", "piece", [{ axisId: "weight", value: "6", unit: "kg" }]),
    });
    const [position] = await inventory.read.positions(heldScope);
    if (position === undefined) throw new Error("Missing held stock.");
    const quantity = parseQuantity("4", "kg");
    await inventory.reservations.reserve({
      operationId: "reserve-held-weight", reservationId: "held-weight", itemRevisionId: "measured-v1",
      selector: heldScope, requested: quantity, createdAtEpochMs: time1,
    });
    await inventory.reservations.allocate({
      operationId: "allocate-held-weight", reservationId: "held-weight", occurredAtEpochMs: time1,
      allocations: [{ position: position.key, quantity }],
    });
    await inventory.stock.issue({
      operationId: "overdraw-held-weight", occurredAtEpochMs: time2, from: held,
      amount: measuredStockAmount("3", "piece", [{ axisId: "weight", value: "6", unit: "kg" }]),
    });
    const plan = await inventory.read.planAllocation({
      selector, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount("3", "piece", [{ axisId: "weight", value: "6", unit: "kg" }]),
    });
    expect(plan.lines).toMatchObject([{ position: { lotId: "free" }, allocatedPrimary: parseQuantity("3", "piece") }]);
  });

  it.each([
    { verb: "receive", values: ["0.1", "9007199254740990", "0.9"] },
    { verb: "transfer", values: ["9007199254740990", "0.9", "0.1"] },
    { verb: "issue", values: ["0.9", "9007199254740990", "0.1"] },
    { verb: "policy transfer", values: ["9007199254740990", "0.1", "0.9"] },
    { verb: "policy issue", values: ["9007199254740990", "0.9", "0.1"] },
    { verb: "policy transfer", values: ["0.1", "0.9", "9007199254740990"] },
    { verb: "policy issue", values: ["0.9", "0.1", "9007199254740990"], canonical: true },
  ])("stores the exact final total of duplicate $verb lines in order $values", async ({ verb, values, canonical }) => {
    const item = defineScalarInventoryItem({ itemId: "bulk", revisionId: "bulk-v1", axisId: "weight", unit: "kg" });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { bulk: item.revisionId } });
    const storage = canonical ? createInMemoryInventoryDurableStorage({ failpoint: () => undefined }) : undefined;
    const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
    const source = { itemId: item.itemId, placementNodeId: "store" };
    // An independent tenths calculation fixes the expected durable quantity for every ordering.
    const tenths = values.reduce((sum, value) => {
      const [whole, fraction = "0"] = value.split(".");
      return sum + BigInt(whole ?? "0") * 10n + BigInt(fraction);
    }, 0n);
    expect(tenths).toBe(BigInt(Number.MAX_SAFE_INTEGER) * 10n);
    const total = (tenths / 10n).toString();
    if (verb !== "receive") {
      await inventory.stock.receive({ operationId: "receive-batch-total", occurredAtEpochMs: time0,
        to: source, amount: stockAmount(total, "kg") });
    }
    const header = { operationId: "merge-exact-batch-total", occurredAtEpochMs: time1 };
    const amounts = values.map((value) => stockAmount(value, "kg"));
    const requests = amounts.map((amount, index) => ({ requestId: String(index), amount,
      method: index === 1 ? InventoryAllocationMethod.Fefo : InventoryAllocationMethod.Fifo,
      selector: { itemId: item.itemId, placementNodeIds: ["store"] } }));
    /** Submit or replay the same public batch. */
    const execute = async () => {
      switch (verb) {
        case "receive": return inventory.stock.receiveMany({ ...header, lines: amounts.map((amount) => ({ to: source, amount })) });
        case "transfer": return inventory.stock.transferMany({ ...header, lines: amounts.map((amount) => ({ from: source, amount, toPlacementNodeId: "destination" })) });
        case "issue": return inventory.stock.issueMany({ ...header, lines: amounts.map((amount) => ({ from: source, amount })) });
        default: {
          const result = verb === "policy transfer"
            ? await inventory.stock.transferManyByPolicy({ ...header, requests, toPlacementNodeId: "destination" })
            : await inventory.stock.issueManyByPolicy({ ...header, requests });
          expect(result.allocations.map((allocation) => allocation.lines.map((line) => line.allocatedPrimary)))
            .toEqual(values.map((value) => [parseQuantity(value, "kg")]));
          expect(result.allocations.every((allocation) => allocation.deficit === undefined)).toBe(true);
          return result;
        }
      }
    };
    const first = await execute();
    const polarized = first.event.stockEffects.map((effect) => effect.measurementsDelta.primary.quantity);
    const positive = parseQuantity(total, "kg");
    const negative = parseQuantity(`-${total}`, "kg");
    const expected = verb === "receive" ? [positive] : verb.endsWith("transfer") ? [positive, negative] : [negative];
    expect(polarized).toEqual(expected);
    const publishedSource = await inventory.read.positions({ itemId: item.itemId, placementNodeIds: ["store"] });
    expect(publishedSource.map((position) => position.measurements.primary.quantity))
      .toEqual(verb === "receive" ? [positive] : []);
    if (verb.endsWith("transfer")) {
      const publishedDestination = await inventory.read.positions({ itemId: item.itemId, placementNodeIds: ["destination"] });
      expect(publishedDestination.map((position) => position.measurements.primary.quantity)).toEqual([positive]);
    }
    expect(await execute()).toEqual({ ...first, replayed: true });
  });

  it("keeps a temporarily unstorable signed deficit exact and rejects an unstorable final balance", async () => {
    const item = defineScalarInventoryItem({ itemId: "bulk", revisionId: "bulk-v1", axisId: "weight", unit: "kg" });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { bulk: item.revisionId } });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
    const deficitPosition = { itemId: item.itemId, placementNodeId: "store", lotId: "recorded-shortfall" };
    const baseRequest = {
      selector: { itemId: item.itemId, placementNodeIds: ["store"] },
      method: InventoryAllocationMethod.Fefo, deficitPosition,
    };
    await inventory.stock.issueByPolicy({
      ...baseRequest, operationId: "large-existing-deficit", occurredAtEpochMs: time0, amount: stockAmount("9007199254740990", "kg"),
    });
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
    const before = storage.readSegmentedStockHead();
    /** Build one batch that the quote and the issue both receive. */
    const request = (operationId: string, values: readonly string[]) => ({
      /** Name the attempt; a quote does not reserve it. */
      operationId,
      /** Issue after the opening deficit was recorded. */
      occurredAtEpochMs: time1,
      /** One request per amount, in order, against the same signed deficit row. */
      requests: values.map((value) => ({ ...baseRequest, requestId: value, amount: stockAmount(value, "kg") })),
    });
    /** Publish the batch that was quoted. */
    const issue = (operationId: string, values: readonly string[]) => inventory.stock.issueManyByPolicy(request(operationId, values));
    for (const values of [["0.1"], ["0.1", "0.8"]]) {
      await expect(inventory.read.planAllocations(request("unstorable-final-deficit", values))).rejects.toThrow("safe integer storage range");
      await expect(issue("unstorable-final-deficit", values)).rejects.toThrow("safe integer storage range");
    }
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(await storage.readOperation("unstorable-final-deficit")).toBeUndefined();
    const quote = await inventory.read.planAllocations(request("storable-final-deficit", ["0.1", "0.9"]));
    const result = await issue("storable-final-deficit", ["0.1", "0.9"]);
    expect(quote.allocations).toEqual(result.allocations);
    expect(result.allocations.map((allocation) => allocation.deficit?.primary))
      .toEqual(["0.1", "0.9"].map((value) => parseQuantity(value, "kg")));
    expect(await inventory.read.positions(baseRequest.selector)).toMatchObject([{
      key: deficitPosition,
      measurements: { primary: { quantity: parseQuantity("-9007199254740991", "kg") } },
    }]);
    expect(await issue("storable-final-deficit", ["0.1", "0.9"])).toEqual({ ...result, replayed: true });
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("uses exact unheld capacity when the physical balance and its hold have different scales", async () => {
    const item = defineScalarInventoryItem({ itemId: "bulk", revisionId: "bulk-v1", axisId: "weight", unit: "kg" });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { bulk: item.revisionId } });
    const inventory = createTestInventory(undefined, catalog);
    const position = { itemId: item.itemId, placementNodeId: "store" };
    const scope = { itemId: item.itemId, placementNodeIds: ["store"] };
    const held = parseQuantity("0.9", "kg");
    const method = InventoryAllocationMethod.Fifo;
    // The fractional hold leaves the largest storable one-decimal remainder.
    await inventory.stock.receive({ operationId: "large-held-position", occurredAtEpochMs: time0,
      to: position, amount: stockAmount("900719925474100", "kg") });
    await inventory.reservations.reserve({
      operationId: "hold-fractional-quantity", reservationId: "fractional", itemRevisionId: item.revisionId,
      selector: scope, requested: held, createdAtEpochMs: time1,
    });
    await inventory.reservations.allocateByPolicy({
      operationId: "allocate-fractional-quantity", reservationId: "fractional", method, occurredAtEpochMs: time1,
    });
    const preview = await inventory.read.planAllocation({
      selector: scope, amount: stockAmount("0.9", "kg"), method, atEpochMs: time2,
    });
    expect(preview.lines.map((line) => line.allocatedPrimary)).toEqual([parseQuantity("0.9", "kg")]);
    const result = await inventory.stock.issueManyByPolicy({
      operationId: "issue-separate-from-fractional-hold", occurredAtEpochMs: time2,
      requests: ["0.1", "0.9"].map((value) => ({
        requestId: value, selector: scope, amount: stockAmount(value, "kg"), method,
      })),
    });
    expect(result.allocations.map((allocation) => allocation.lines.map((line) => line.allocatedPrimary)))
      .toEqual([[parseQuantity("0.1", "kg")], [held]]);
    expect((await inventory.read.reservation("fractional"))?.allocations.map((allocation) => allocation.quantity))
      .toEqual([held]);
  });

  it("returns the selected lot when an unselected lot absorbs a fractional deficit", async () => {
    const item = defineScalarInventoryItem({ itemId: "bulk", revisionId: "bulk-v1", axisId: "weight", unit: "kg" });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { bulk: item.revisionId } });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
    const position = { itemId: item.itemId, placementNodeId: "store" };
    for (const [lotId, value] of [["a-large", "9007199254740991"], ["b-selected", "1"]] as const) {
      await inventory.stock.receive({ operationId: lotId, occurredAtEpochMs: time0,
        to: { ...position, lotId }, amount: stockAmount(value, "kg") });
    }
    await inventory.stock.issue({ operationId: "fractional-pool-shortfall", occurredAtEpochMs: time1,
      from: { ...position, lotId: "debt" }, amount: stockAmount("0.1", "kg") });
    const selector = inventoryStockSelector(item.itemId, { placementNodeIds: ["store"], lotIds: ["b-selected"] });
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
    const result = await readInventoryScopedStockAvailability({
      storage, catalog, selector, itemRevisionId: item.revisionId, atEpochMs: time2,
    });
    expect(result).toMatchObject({
      unallocatedUsablePhysical: parseQuantity("1", "kg"),
      deficit: { primary: { quantity: parseQuantity("0", "kg") } },
      positions: [{ position: { key: { lotId: "b-selected" } }, unallocatedUsablePhysical: parseQuantity("1", "kg") }],
    });
    expect(readWorld).not.toHaveBeenCalled();
  });

  it.each([
    { report: "physical", values: ["9007199254740990", "0.1", "0.9"] },
    { report: "physical", values: ["0.1", "0.9", "9007199254740990"] },
    { report: "expired", values: ["9007199254740990", "0.1", "0.9"] },
    { report: "deficit", values: ["9007199254740990", "0.1", "0.9"] },
    { report: "held", values: ["9007199254740990", "0.1", "0.9"] },
    { report: "broad", values: ["9007199254740990", "0.1", "0.9"] },
  ])("reports exact $report totals after summing $values", async ({ report, values }) => {
    const item = defineScalarInventoryItem({ itemId: "bulk", revisionId: "bulk-v1", axisId: "weight", unit: "kg" });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { bulk: item.revisionId } });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
    const placementNodeId = "store";
    const selector = inventoryStockSelector(item.itemId, { placementNodeIds: [placementNodeId] });
    const rows = values.map((value, index) => ({ lotId: String(index), value }));
    for (const { lotId, value } of rows) {
      const position = { itemId: item.itemId, placementNodeId, lotId };
      const header = { operationId: lotId, occurredAtEpochMs: time0, amount: stockAmount(value, "kg") };
      if (report === "deficit") {
        await inventory.stock.issue({ ...header, from: position });
      } else {
        await inventory.stock.receive({ ...header, to: position,
          ...(report === "expired" ? { lot: { expiresAtEpochMs: time1 } } : {}) });
      }
    }
    if (report === "held" || report === "broad") {
      // Establish the fractions first so each published claim total fits storage.
      for (const { lotId, value } of [...rows.slice(1), ...rows.slice(0, 1)]) {
        await inventory.reservations.reserve({
          operationId: "hold-" + lotId, reservationId: lotId, itemRevisionId: item.revisionId,
          selector: { ...selector, lotIds: [lotId] }, requested: parseQuantity(value, "kg"), createdAtEpochMs: time1,
        });
        if (report === "held") {
          await inventory.reservations.allocateByPolicy({
            operationId: "allocate-" + lotId, reservationId: lotId, occurredAtEpochMs: time1, method: InventoryAllocationMethod.Fifo,
          });
        }
      }
    }
    const zero = parseQuantity("0", "kg");
    const max = parseQuantity("9007199254740991", "kg");
    const total = report === "deficit" ? parseQuantity("-9007199254740991", "kg") : max;
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
    const scope = { storage, catalog, selector, itemRevisionId: item.revisionId, atEpochMs: time2 };
    const scoped = await readInventoryScopedStockAvailability(scope);
    const stock = (await inventory.read.summary(selector)).revisions[0];
    expect(readWorld).not.toHaveBeenCalled();
    readWorld.mockRestore();
    expect(stock).toMatchObject({
      total: { primary: { quantity: total } },
      deficit: { primary: { quantity: report === "deficit" ? max : zero } },
      byPlacementNode: [{ valueId: placementNodeId, positionCount: 3, measurements: { primary: { quantity: total } } }],
    });
    expect(scoped).toMatchObject({
      onHand: { primary: { quantity: total } },
      expiredOnHand: { primary: { quantity: report === "expired" ? max : zero } },
      exactlyAllocatedUsable: report === "held" ? max : zero,
    });
    const unallocated = report === "physical" || report === "broad" ? max
      : report === "expired" ? zero : parseQuantity("0.0", "kg");
    expect(scoped.unallocatedUsablePhysical).toEqual(unallocated);
    expect((await inventory.read.availability(selector, time2)).revisions[0]).toMatchObject({
      ...scoped, broadRequested: report === "broad" ? max : zero,
    });
    if (report === "physical") {
      await inventory.stock.receive({ operationId: "unstorable-final-report", occurredAtEpochMs: time1,
        to: { itemId: item.itemId, placementNodeId, lotId: "overflow" }, amount: stockAmount("0.1", "kg") });
      await expect(readInventoryScopedStockAvailability(scope)).rejects.toThrow("safe integer storage range");
      await expect(inventory.read.summary(selector)).rejects.toThrow("safe integer storage range");
    }
  });

  it("fulfills a storable claim against a wide post-deficit capacity", async () => {
    const item = defineScalarInventoryItem({ itemId: "bulk", revisionId: "bulk-v1", axisId: "weight", unit: "kg" });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { bulk: item.revisionId } });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    const position = { itemId: item.itemId, placementNodeId: "store" };
    await inventory.stock.receive({ operationId: "receive-large", occurredAtEpochMs: time0,
      to: { ...position, lotId: "large" }, amount: stockAmount("9007199254740991", "kg") });
    await inventory.stock.issue({ operationId: "record-fractional-deficit", occurredAtEpochMs: time0,
      from: { ...position, lotId: "deficit" }, amount: stockAmount("0.1", "kg") });
    const requested = parseQuantity("1.0", "kg");
    await inventory.reservations.reserve({
      operationId: "reserve-small", reservationId: "small", itemRevisionId: item.revisionId,
      selector: { itemId: item.itemId, placementNodeIds: ["store"], lotIds: ["large"] },
      requested, createdAtEpochMs: time1,
    });
    await inventory.reservations.allocateByPolicy({
      operationId: "allocate-small", reservationId: "small", occurredAtEpochMs: time1, method: InventoryAllocationMethod.Fifo,
    });
    expect(await inventory.read.reservationFeasibility(time2)).toMatchObject({
      status: "feasible", groups: [{ requested, fulfillable: requested, shortage: parseQuantity("0.0", "kg") }],
    });
    expect((await inventory.reservations.consume({
      operationId: "consume-small", reservationId: "small", occurredAtEpochMs: time2,
      fulfillment: [{
        from: { ...position, itemRevisionId: item.revisionId, lotId: "large" },
        amount: stockAmount("1.0", "kg"),
      }],
    })).reservation.status).toBe(InventoryReservationStatus.Consumed);
  });

  it("considers a later measured witness when a private row cannot supply a storable whole amount", async () => {
    const inventory = createTestInventory(undefined, measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
    /** Resolve one report in pieces and independently measured kilograms. */
    const amount = (pieces: string, weight: string) =>
      measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]);
    const unlabelled = { itemId: "measured", placementNodeId: "store" };
    const labelled = { ...unlabelled, lotId: "witness" };
    await inventory.stock.receive({ operationId: "large-measured-row", occurredAtEpochMs: time0,
      to: unlabelled, amount: amount("3", "9007199254740991") });
    await inventory.stock.receive({ operationId: "smaller-measured-row", occurredAtEpochMs: time1,
      to: labelled, amount: amount("2", "1") });
    const allLots = { itemId: "measured", placementNodeIds: ["store"] };
    const missingLot = { ...allLots, lotIds: ["unwitnessed"] };
    const method = InventoryAllocationMethod.Fifo;
    const result = await inventory.stock.transferManyByPolicy({
      operationId: "ordered-measured-witness", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      requests: [
        { requestId: "first", amount: amount("1", "0.1"), method, selector: missingLot },
        { requestId: "known", amount: amount("2", "1"), method, selector: allLots },
        { requestId: "last", amount: amount("1", "0.9"), method, selector: missingLot },
      ],
    });
    expect(result.allocations.map((allocation) => allocation.lines.map((line) => line.position.lotId)))
      .toEqual([[], ["witness"], []]);
    expect(result.event.positiveLayerProvenanceTransfers).toMatchObject([{ from: labelled }]);
    expect(await inventory.read.positions(allLots)).toMatchObject([{
      key: unlabelled,
      measurements: {
        primary: { quantity: parseQuantity("1", "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity("9007199254740990", "kg") }],
      },
    }]);
  });

  it("rejects a duplicate receipt whose completed posting cannot be stored", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const before = storage.readSegmentedStockHead();
    const operationId = "unstorable-completed-receipt";
    await expect(inventory.stock.receiveMany({
      operationId, occurredAtEpochMs: time0,
      lines: [String(Number.MAX_SAFE_INTEGER), "0.1"].map((value) => ({
        to: loosePosition("store"), amount: stockAmount(value, "piece"),
      })),
    })).rejects.toThrow("safe integer storage range");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(await storage.readOperation(operationId)).toBeUndefined();
  });

  it("witnesses a positive unlabelled row alongside labelled stock in one policy move", async () => {
    const inventory = createTestInventory(undefined, undefined, undefined, InventoryDeficitPolicy.Record);
    await inventory.stock.receive({ operationId: "receive-labelled-piece", occurredAtEpochMs: time0,
      to: loosePosition("store", { lotId: "labelled" }), amount: stockAmount("1", "piece") });
    await inventory.stock.receive({ operationId: "receive-unlabelled-pieces", occurredAtEpochMs: time1,
      to: loosePosition("store"), amount: stockAmount("2", "piece") });
    const result = await inventory.stock.transferByPolicy({
      operationId: "transfer-labelled-and-unlabelled", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector, method: InventoryAllocationMethod.Fifo, amount: stockAmount("2", "piece"),
    });
    expect(result.event.unwitnessedStockMovements).toBeUndefined();
    expect(result.event.positiveLayerProvenanceTransfers?.map((route) => route.from.lotId)).toEqual(["labelled", undefined]);
    expect(await inventory.read.positions(selector)).toMatchObject([
      { key: { placementNodeId: "store" }, measurements: { primary: { quantity: { amountMinor: 1 } } } },
    ]);
  });

  it("conserves separate unwitnessed routes whose intermediate sum cannot be stored", async () => {
    const item = defineScalarInventoryItem({ itemId: "bulk", revisionId: "bulk-v1", axisId: "weight", unit: "kg" });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { bulk: item.revisionId } });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    const result = await inventory.stock.transferMany({
      operationId: "combine-unwitnessed-scales", occurredAtEpochMs: time1,
      lines: ["9007199254740990", "0.1", "0.9"].map((value, index) => ({
        from: { itemId: item.itemId, placementNodeId: "store", lotId: `reported-lot-${index}` },
        toPlacementNodeId: "destination", amount: stockAmount(value, "kg"),
      })),
    });
    expect(result.event.unwitnessedStockMovements?.map((part) => part.measurements.primary.quantity)).toEqual(
      ["9007199254740990", "0.1", "0.9"].map((value) => parseQuantity(value, "kg")),
    );
    expect(result.event.stockEffects.map((effect) => effect.measurementsDelta.primary.quantity))
      .toEqual([parseQuantity("9007199254740991", "kg"), parseQuantity("-9007199254740991", "kg")]);
  });

  it.each([
    { method: InventoryAllocationMethod.Fifo, requested: "6", lastCount: "4", remaining: "2" },
    { method: InventoryAllocationMethod.Fefo, requested: "6", lastCount: "4", remaining: "2" },
    { method: InventoryAllocationMethod.Fifo, requested: "7", lastCount: "8", remaining: "3" },
    { method: InventoryAllocationMethod.Fefo, requested: "7", lastCount: "8", remaining: "3" },
  ])(
    "records a compatible measured shortage of $remaining pieces with $method", async ({ method, requested, lastCount, remaining }) => {
    const inventory = createTestInventory(undefined, measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
    for (const { lotId, count, weight, expiresAtEpochMs } of [
      { lotId: "a", count: "4", weight: "4", expiresAtEpochMs: time3 + 200 },
      { lotId: "b", count: "2", weight: "4", expiresAtEpochMs: time3 + 100 },
      { lotId: "c", count: lastCount, weight: "10", expiresAtEpochMs: time3 },
    ]) {
      await inventory.stock.receive({
        operationId: `receive-measured-${lotId}`, occurredAtEpochMs: time0,
        to: { itemId: "measured", lotId, placementNodeId: "store" },
        lot: { expiresAtEpochMs },
        amount: measuredStockAmount(count, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]),
      });
    }
    const result = await inventory.stock.transferByPolicy({
      operationId: "transfer-weighed-pieces", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { itemId: "measured", placementNodeIds: ["store"] }, method,
      amount: measuredStockAmount(requested, "piece", [{ axisId: "weight", value: "5", unit: "kg" }]),
    });
    expect(result.event.positiveLayerProvenanceTransfers).toMatchObject([{ from: { lotId: "a" } }]);
    expect(result.event.unwitnessedStockMovements?.map((portion) => portion.measurements)).toEqual([{
      primary: { axisId: "pieces", quantity: parseQuantity(remaining, "piece") },
      independent: [{ axisId: "weight", quantity: parseQuantity("1", "kg") }],
    }]);
  });

  it("picks a larger compatible witness when a whole measured FIFO prefix leaves an increment gap", async () => {
    const inventory = createTestInventory(undefined, measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
    for (const [lotId, count, weight, occurredAtEpochMs] of [
      ["older", "5", "4", time0], ["later-a", "3", "2", time1], ["later-b", "3", "2", time1],
    ] as const) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}`, occurredAtEpochMs,
        to: { itemId: "measured", lotId, placementNodeId: "store" },
        amount: measuredStockAmount(count, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]),
      });
    }
    const result = await inventory.stock.transferByPolicy({
      operationId: "report-seven-measured-pieces", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { itemId: "measured", placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount("7", "piece", [{ axisId: "weight", value: "5", unit: "kg" }]),
    });
    expect(result.event.positiveLayerProvenanceTransfers?.map((line) => line.from.lotId))
      .toEqual(["later-a", "later-b"]);
    expect(result.event.unwitnessedStockMovements?.map((portion) => portion.measurements)).toEqual([{
      primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
      independent: [{ axisId: "weight", quantity: parseQuantity("1", "kg") }],
    }]);
  });

  it.each([false, true])("separates a measured physical shortage from a split-required report (second lot: %s)", async (secondLot) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
    for (const lotId of secondLot ? ["earlier", "later"] : ["earlier"]) {
      await inventory.stock.receive({
        operationId: `receive-split-${lotId}`, occurredAtEpochMs: time0,
        to: { itemId: "measured", lotId, placementNodeId: "store" },
        amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "2.0", unit: "kg" }]),
      });
    }
    const before = storage.readSegmentedStockHead();
    const report = inventory.stock.transferByPolicy({
      operationId: "report-split-or-shortage", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { itemId: "measured", placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount("3", "piece", [{ axisId: "weight", value: "3", unit: "kg" }]),
    });
    if (secondLot) {
      await expect(report).rejects.toThrow("increments cannot be split");
      expect(storage.readSegmentedStockHead()).toEqual(before);
    } else {
      expect((await report).event.unwitnessedStockMovements).toMatchObject([{
        measurements: {
          primary: { quantity: parseQuantity("1", "piece") },
          independent: [{ quantity: parseQuantity("1.0", "kg") }],
        },
      }]);
    }
  });

  it.each([
    { pieces: "10", weight: "5", accepted: false },
    { pieces: "4", weight: "8", accepted: false },
    { pieces: "4", weight: "5", accepted: true },
  ])("preserves exact witnesses from $pieces pieces and $weight kg", async ({ pieces, weight, accepted }) => {
    const catalog = measuredItemCatalog("pieces");
    const item = catalog.activeItem("measured");
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
    const from = { itemId: item.itemId, placementNodeId: "store", lotId: "weighed" };
    await inventory.stock.receive({
      operationId: "receive-measured-source", occurredAtEpochMs: time0, to: from,
      amount: measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]),
    });
    const before = storage.readSegmentedStockHead();
    const report = inventory.stock.transfer({
      operationId: "report-measured-move", occurredAtEpochMs: time1,
      from, toPlacementNodeId: "destination",
      amount: measuredStockAmount("6", "piece", [{ axisId: "weight", value: "7", unit: "kg" }]),
    });
    if (!accepted) {
      await expect(report).rejects.toThrow("cannot partition independent measurements");
      expect(storage.readSegmentedStockHead()).toEqual(before);
      expect(await storage.readOperation("report-measured-move")).toBeUndefined();
      return;
    }
    const result = await report;
    expect(result.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity("2", "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity("2", "kg") }],
      },
    }]);
    const rows = await inventory.read.positions({ itemId: item.itemId, placementNodeIds: ["destination"] });
    expect(rows.map((row) => [
      row.key.lotId, row.measurements.primary.quantity,
      row.measurements.independent[0]?.quantity,
    ])).toEqual([
      ["weighed", parseQuantity("4", "piece"), parseQuantity("5", "kg")],
      [undefined, parseQuantity("2", "piece"), parseQuantity("2", "kg")],
    ]);
  });

  it.each([
    { verb: "transfer", together: false },
    { verb: "scrap", together: false },
    { verb: "transfer", together: true },
    { verb: "scrap", together: true },
  ])(
    "records measured $verb with independent-axis holds (combined request: $together)",
    async ({ verb, together }) => {
      const storage = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(storage, measuredItemCatalog("weight"));
      const selection = { itemId: "measured", placementNodeIds: ["store"] };
      const amount = measuredStockAmount("2", "piece", [{ axisId: "weight", value: "4", unit: "kg" }]);
      for (const { lotId, occurredAtEpochMs } of [{ lotId: "held", occurredAtEpochMs: time0 }, { lotId: "free", occurredAtEpochMs: time1 }]) {
        await inventory.stock.receive({
          operationId: `receive-${lotId}`, occurredAtEpochMs,
          to: { itemId: selection.itemId, placementNodeId: "store", lotId }, amount,
        });
      }
      const holdScope = { ...selection, lotIds: ["held"] };
      const heldRow = (await inventory.read.positions(holdScope))[0];
      if (heldRow === undefined) throw new Error("Missing measured hold source.");
      const quantity = parseQuantity("4", "kg");
      await inventory.reservations.reserve({
        operationId: "reserve-weight", reservationId: "weight", itemRevisionId: "measured-v1",
        selector: holdScope, requested: quantity, createdAtEpochMs: time1,
      });
      await inventory.reservations.allocate({
        operationId: "allocate-weight", reservationId: "weight", occurredAtEpochMs: time1,
        allocations: [{ position: heldRow.key, quantity }],
      });
      const movements = together
        ? [{ lots: ["free", "held"], amount: measuredStockAmount("4", "piece", [{ axisId: "weight", value: "8", unit: "kg" }]) }]
        : [{ lots: ["free"], amount }, { lots: ["held"], amount }];
      for (const [sequence, movement] of movements.entries()) {
        const command = {
          operationId: `record-measured-${sequence}`, occurredAtEpochMs: time2,
          selector: selection, amount: movement.amount, method: InventoryAllocationMethod.Fifo,
        };
        const result = verb === "transfer"
          ? await inventory.stock.transferByPolicy({ ...command, toPlacementNodeId: "destination" })
          : await inventory.stock.scrapByPolicy({ ...command, reason: "Broken goods" });
        const debits = result.event.stockEffects.filter((effect) => effect.measurementsDelta.primary.quantity.amountMinor < 0);
        expect(debits.map((debit) => debit.position.lotId).sort()).toEqual(movement.lots);
        for (const debit of debits) {
          expect(debit.measurementsDelta).toEqual({
            primary: { axisId: "pieces", quantity: parseQuantity("-2", "piece") },
            independent: [{ axisId: "weight", quantity: parseQuantity("-4", "kg") }],
          });
        }
        const credits = result.event.stockEffects.filter((effect) => effect.measurementsDelta.primary.quantity.amountMinor > 0);
        expect(credits.map((credit) => credit.position.lotId).sort()).toEqual(verb === "transfer" ? movement.lots : []);
        for (const credit of credits) {
          expect(credit.position.placementNodeId).toBe("destination");
          expect(credit.measurementsDelta).toEqual({
            primary: { axisId: "pieces", quantity: parseQuantity("2", "piece") },
            independent: [{ axisId: "weight", quantity: parseQuantity("4", "kg") }],
          });
        }
      }
      const claim = (await inventory.read.reservationFeasibility(time2)).groups[0];
      expect(claim).toMatchObject({ reservationIds: ["weight"], shortage: parseQuantity("4", "kg") });
      const reservation = await inventory.read.reservation("weight");
      expect(reservation?.status).toBe(InventoryReservationStatus.Active);
      expect(reservation?.allocations).toEqual([{ position: heldRow.key, quantity }]);
    }
  );

  it.each([false, true].flatMap((canonical) =>
    ["direct", "subtree", "overlapping roots"].map((scope) => ({ canonical, scope }))))(
    "indexes batch deficit candidates by the selected placement scope (canonical=$canonical, scope=$scope)",
    async ({ canonical, scope }) => {
      const count = 96;
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
      const requests: InventoryOncePolicyBatchRequest[] = [];
      for (let index = 0; index < count; index += 1) {
        const child = `deficit-child-${index}`;
        const root = `deficit-root-${index}`;
        await inventory.placement.move({
          operationId: `place-${index}`, occurredAtEpochMs: time0, nodeId: child, into: root,
        });
        requests.push({
          requestId: `report-${index}`, method: InventoryAllocationMethod.Fifo,
          selector: { itemId: "item-a", ...(scope === "direct" ? { placementNodeIds: [child] } :
            { withinPlacementNodeIds: scope === "subtree" ? [root] : [root, child] }) },
          deficitPosition: loosePosition(child), amount: stockAmount("1", "piece"),
        });
      }
      // Revisiting the first bucket must include its earlier deficit exactly once, even under overlapping roots.
      requests.push({ ...requests[0]!, requestId: "repeat-first" });
      const command = { operationId: "report-disjoint-subtrees", occurredAtEpochMs: time1, requests };
      const matches = vi.spyOn(stockScope, "inventoryScopedStockMatches");
      let scopeVisits = 0;
      let result: Awaited<ReturnType<typeof inventory.stock.issueManyByPolicy>>;
      try {
        result = await inventory.stock.issueManyByPolicy(command);
        scopeVisits = matches.mock.calls.length;
      } finally {
        matches.mockRestore();
      }
      console.log(JSON.stringify({ case: "batch-deficit-scope", canonical, scope, requests: requests.length, scopeVisits }));
      expect(scopeVisits).toBeGreaterThan(0);
      expect(scopeVisits).toBeLessThanOrEqual(requests.length * 12);
      expect(result.allocations).toHaveLength(requests.length);
      for (const allocation of result.allocations) {
        expect(allocation.lines).toEqual([]);
        expect(allocation.deficit?.primary).toEqual(parseQuantity("1", "piece"));
      }
      const rows = await inventory.read.positions({ itemId: "item-a" });
      expect(rows).toHaveLength(count);
      const actual = new Map(rows.map(({ key, measurements }) => [key.placementNodeId, measurements]));
      const expected = new Map<string, ReturnType<typeof inventoryMeasurementVector>>();
      for (let index = 0; index < count; index += 1) {
        expected.set(`deficit-child-${index}`, inventoryMeasurementVector({
          axisId: "pieces", quantity: parseQuantity(index === 0 ? "-2" : "-1", "piece"),
        }));
      }
      expect(actual).toEqual(expected);
      const after = await inventory.read.world();
      expect(await inventory.stock.issueManyByPolicy(command)).toEqual({ ...result, replayed: true });
      expect(await inventory.read.world()).toEqual(after);
    }
  );

  it("keeps an explicit deficit report inside its selected placement subtree", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
    await inventory.stock.receive({
      operationId: "older-unlabelled", occurredAtEpochMs: time0, to: loosePosition("store"),
      placementNode: { useByEpochMs: time3 }, amount: stockAmount("5", "piece"),
    });
    await inventory.stock.receive({
      operationId: "younger-labelled", occurredAtEpochMs: time1,
      to: loosePosition("store", { lotId: "young" }), amount: stockAmount("3", "piece"),
    });
    const sourceBefore = await inventory.read.positions(selector);
    await expect(inventory.stock.transferManyByPolicy({
      operationId: "report-then-pick", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      requests: [
        {
          requestId: "report", method: InventoryAllocationMethod.Fifo,
          selector: { ...selector, withinPlacementNodeIds: ["another-root"] },
          deficitPosition: loosePosition("store"), amount: stockAmount("2", "piece"),
        },
        {
          requestId: "pick", method: InventoryAllocationMethod.Fifo,
          selector, amount: stockAmount("1", "piece"),
        },
      ],
    })).rejects.toThrow("outside the selected placement scope");
    expect(await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["destination"] })).toEqual([]);
    expect(await inventory.read.positions(selector)).toEqual(sourceBefore);
  });

  it.each(["transfer", "scrap"] as const)(
    "records the exact measured residual for a policy %s",
    async (verb) => {
      const inventory = createTestInventory(undefined, measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
      const request = {
        selector: { itemId: "measured", placementNodeIds: ["store"] },
        method: InventoryAllocationMethod.Fifo,
        occurredAtEpochMs: time2,
      };
      await inventory.stock.receive({
        operationId: "receive-known-measurements", occurredAtEpochMs: time0,
        to: { itemId: "measured", placementNodeId: "store", lotId: "known" },
        amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: "10", unit: "kg" }]),
      });
      const report = {
        ...request, operationId: "measure-residual",
        amount: measuredStockAmount("3", "piece", [{ axisId: "weight", value: "30", unit: "kg" }]),
      };
      const result = verb === "transfer"
        ? await inventory.stock.transferByPolicy({ ...report, toPlacementNodeId: "destination" })
        : await inventory.stock.scrapByPolicy({ ...report, reason: "Physical destruction" });
      expect(result.event.unwitnessedStockMovements).toMatchObject([{
        measurements: {
          primary: { quantity: parseQuantity("2", "piece") },
          independent: [{ axisId: "weight", quantity: parseQuantity("20", "kg") }],
        },
      }]);
      const knownDebit = result.event.stockEffects.find(
        (effect) => effect.position.lotId === "known" && effect.position.placementNodeId === "store"
      );
      expect(knownDebit?.measurementsDelta.independent[0]?.quantity).toEqual(parseQuantity("-10", "kg"));
    }
  );

  it("rejects an independent difference when the primary count has no residual", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
    await inventory.stock.receive({
      operationId: "receive-light", occurredAtEpochMs: time0,
      to: { itemId: "measured", placementNodeId: "store" },
      amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "3", unit: "kg" }]),
    });
    const before = storage.readSegmentedStockHead();
    await expect(inventory.stock.transferByPolicy({
      operationId: "report-heavier", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { itemId: "measured", placementNodeIds: ["store"] },
      method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "5", unit: "kg" }]),
    })).rejects.toThrow("Reported physical movement remainder");
    expect(storage.readSegmentedStockHead()).toEqual(before);
  });

  it.each([
    { reported: "4", remaining: 2 },
    { reported: "3", remaining: 1 },
  ])("uses the largest compatible partial witness in a $reported-piece measured transfer", async ({ reported, remaining }) => {
    const inventory = createTestInventory(undefined, measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
    for (const [lotId, weight] of [["heavy", "40"], ["light", "10"], ["medium", "15"]] as const) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}`, occurredAtEpochMs: time0,
        to: { itemId: "measured", placementNodeId: "store", lotId },
        amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: weight, unit: "kg" }]),
      });
    }
    const result = await inventory.stock.transferByPolicy({
      operationId: "record-compatible-witnesses", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { itemId: "measured", placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount(reported, "piece", [{ axisId: "weight", value: "30", unit: "kg" }]),
    });
    expect(result.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity(String(remaining), "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity("5", "kg") }],
      },
    }]);
    expect(await inventory.read.positions({ itemId: "measured", lotIds: ["heavy"] })).toMatchObject([
      { key: { placementNodeId: "store" } },
    ]);
    expect(await inventory.read.positions({
      itemId: "measured", placementNodeIds: ["destination"], lotIds: ["light", "medium"],
    })).toHaveLength(2);
  });

  it.each([{ pieces: "2", weight: "2", residual: false }, { pieces: "3", weight: "5", residual: true }])(
    "keeps unreported axes on measured scrap effects with residual $residual", async ({ pieces, weight, residual }) => {
    const base = measuredItemCatalog("pieces").activeItem("measured");
    const item = defineInventoryItem({
      ...base,
      independentAxes: [...base.independentAxes, {
        axisId: "optional", role: InventoryMeasurementAxisRole.Independent,
        unit: unitCode("g"), requirement: InventoryMeasurementRequirement.Optional,
      }],
    });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { measured: item.revisionId } });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    for (const lotId of ["a", "b"]) {
      await inventory.stock.receive({
        operationId: `receive-large-optional-${lotId}`, occurredAtEpochMs: time0,
        to: { itemId: "measured", lotId, placementNodeId: "store" },
        amount: measuredStockAmount("1", "piece", [
          { axisId: "weight", value: "1", unit: "kg" },
          { axisId: "optional", value: String(Number.MAX_SAFE_INTEGER), unit: "g" },
        ]),
      });
    }
    const result = await inventory.stock.scrapByPolicy({
      operationId: "scrap-without-optional-report", occurredAtEpochMs: time2, reason: "Physically discarded",
      selector: { itemId: "measured", placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]),
    });
    if (residual) {
      expect(result.event.unwitnessedStockMovements?.map((movement) => movement.measurements)).toEqual([{
        primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity("3", "kg") }],
      }]);
    } else {
      expect(result.event.unwitnessedStockMovements).toBeUndefined();
    }
    const witnessed = result.event.stockEffects.filter((effect) => effect.position.lotId !== undefined);
    expect(witnessed).toHaveLength(2);
    for (const effect of witnessed) {
      expect(effect.measurementsDelta.independent).toContainEqual({
        axisId: "optional", quantity: parseQuantity(String(Number.MIN_SAFE_INTEGER), "g"),
      });
    }
  });

  it("records a genuine measured shortage when none of the recorded stock can witness it", async () => {
    const inventory = createTestInventory(undefined, measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
    await inventory.stock.receive({
      operationId: "receive-incompatible-witness", occurredAtEpochMs: time0,
      to: { itemId: "measured", placementNodeId: "store", lotId: "heavy" },
      amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: "40", unit: "kg" }]),
    });
    const result = await inventory.stock.transferByPolicy({
      operationId: "report-without-a-witness", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { itemId: "measured", placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount("3", "piece", [{ axisId: "weight", value: "30", unit: "kg" }]),
    });
    expect(result.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity("3", "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity("30", "kg") }],
      },
    }]);
    expect(result.event.stockEffects).toHaveLength(2);
    expect(await inventory.read.positions({ itemId: "measured", lotIds: ["heavy"] })).toMatchObject([
      { key: { placementNodeId: "store" } },
    ]);
  });

  it.each([false, true])("keeps a physical split diagnosis when held stock ties the preferred witness (%s)", async (held) => {
    const inventory = createTestInventory(undefined, measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
    const selector = { itemId: "measured", placementNodeIds: ["store"] };
    const lotAmount = measuredStockAmount("2", "piece", [{ axisId: "weight", value: "2", unit: "kg" }]);
    await inventory.stock.receive({
      operationId: "receive-free", occurredAtEpochMs: time0,
      to: { itemId: selector.itemId, placementNodeId: "store", lotId: "free" }, amount: lotAmount,
    });
    if (held) {
      const scoped = { ...selector, lotIds: ["held"] };
      await inventory.stock.receive({
        operationId: "receive-held", occurredAtEpochMs: time1,
        to: { itemId: selector.itemId, placementNodeId: "store", lotId: "held" }, amount: lotAmount,
      });
      const row = (await inventory.read.positions(scoped))[0];
      if (row === undefined) throw new Error("Missing held witness.");
      const quantity = parseQuantity("2", "piece");
      await inventory.reservations.reserve({
        operationId: "reserve-held", reservationId: "held", itemRevisionId: "measured-v1",
        selector: scoped, requested: quantity, createdAtEpochMs: time1,
      });
      await inventory.reservations.allocate({
        operationId: "allocate-held", reservationId: "held", occurredAtEpochMs: time1,
        allocations: [{ position: row.key, quantity }],
      });
    }
    const transfer = {
      operationId: "transfer-measured-residual", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount("3", "piece", [{ axisId: "weight", value: "3", unit: "kg" }]),
    };
    if (held) {
      const before = await inventory.read.world();
      await expect(inventory.stock.transferByPolicy(transfer)).rejects.toThrow("intact package/serial increments");
      expect(await inventory.read.world()).toEqual(before);
    } else {
      const result = await inventory.stock.transferByPolicy(transfer);
      expect(result.event.unwitnessedStockMovements).toMatchObject([{
        measurements: {
          primary: { quantity: parseQuantity("1", "piece") },
          independent: [{ axisId: "weight", quantity: parseQuantity("1", "kg") }],
        },
      }]);
    }
  });

  it.each([false, true])("rejects a measured split of the package left in a picked row (canonical: %s)", async (canonical) => {
    const item = measuredItemCatalog("pieces").activeItem("measured");
    const packageId = "two-piece-fixed-weight-pack";
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
      packagingRevisions: [{
        revisionId: packageId, itemId: item.itemId, itemRevisionId: item.revisionId, packageUnit: unitCode("pack"),
        fixedContents: {
          primary: { axisId: "pieces", quantity: parseQuantity("2", "piece") },
          independent: [{ axisId: "weight", quantity: parseQuantity("2", "kg") }],
        },
      }],
    });
    const storage = policyPickingStorage(canonical);
    const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
    await inventory.stock.receive({
      operationId: "receive-two-fixed-weight-packs", occurredAtEpochMs: time0,
      to: { itemId: item.itemId, placementNodeId: "store", lotId: "same-row" }, amount: packageAmount(2, packageId),
    });
    const before = await inventory.read.world();
    const transfer = {
      occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
    };
    await expect(inventory.stock.transferByPolicy({
      ...transfer, operationId: "reject-split-of-second-pack",
      amount: measuredStockAmount("3", "piece", [{ axisId: "weight", value: "3", unit: "kg" }]),
    })).rejects.toThrow("intact package/serial increments");
    expect(await inventory.read.world()).toEqual(before);
    expect(await storage.readOperation("reject-split-of-second-pack")).toBeUndefined();
    const shortage = await inventory.stock.transferByPolicy({
      ...transfer, operationId: "record-shortage-after-two-packs",
      amount: measuredStockAmount("5", "piece", [{ axisId: "weight", value: "5", unit: "kg" }]),
    });
    expect(shortage.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity("1", "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity("1", "kg") }],
      },
    }]);
  });

  it("records a measured remainder whose exact primary digits fit at a smaller scale", async () => {
    const inventory = createTestInventory(undefined, measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
    for (const [lotId, primary, weight] of [["heavy", "1.0", "40"], ["light", "1.0", "10"]] as const) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}-mixed-scale`, occurredAtEpochMs: time0,
        to: { itemId: "measured", placementNodeId: "store", lotId },
        amount: measuredStockAmount(primary, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]),
      });
    }
    const result = await inventory.stock.transferByPolicy({
      operationId: "record-mixed-scale-remaining", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { itemId: "measured", placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount(String(Number.MAX_SAFE_INTEGER), "piece", [{ axisId: "weight", value: "30", unit: "kg" }]),
    });
    expect(result.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity(String(Number.MAX_SAFE_INTEGER - 1), "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity("20", "kg") }],
      },
    }]);
  });

  it("uses a later witness when a counted package trial exceeds exact measurement storage", async () => {
    const item = measuredItemCatalog("pieces").activeItem("measured");
    const packageId = "precision-package";
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
      packagingRevisions: [{
        revisionId: packageId, itemId: item.itemId, itemRevisionId: item.revisionId, packageUnit: unitCode("pack"),
        fixedContents: {
          primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
          independent: [{ axisId: "weight", quantity: parseQuantity("0.9007199254740991", "kg") }],
        },
      }],
    });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    const source = { itemId: item.itemId, placementNodeId: "store" };
    await inventory.stock.receive({
      operationId: "receive-precision-packages", occurredAtEpochMs: time0,
      to: { ...source, lotId: "older-packages" }, amount: packageAmount(10, packageId),
    });
    const amount = measuredStockAmount("2", "piece", [{ axisId: "weight", value: "2", unit: "kg" }]);
    await inventory.stock.receive({
      operationId: "receive-exact-witness", occurredAtEpochMs: time1,
      to: { ...source, lotId: "exact-witness" }, amount,
    });
    const moved = await inventory.stock.transferByPolicy({
      operationId: "move-exact-witness", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo, amount,
    });
    expect(moved.event.stockEffects.map((effect) => effect.position.lotId)).toEqual(["exact-witness", "exact-witness"]);
    expect(moved.event.unwitnessedStockMovements).toBeUndefined();
  });

  it("checks for a measured split after the primary-only plan fills the request", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
    for (const [lotId, pieces, weight, occurredAtEpochMs] of [
      ["first", "3", "6", time0], ["witness", "1", "1", time1], ["whole", "4", "4", time2],
    ] as const) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}`, occurredAtEpochMs,
        to: { itemId: "measured", placementNodeId: "store", lotId },
        amount: measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]),
      });
    }
    const transfer = {
      occurredAtEpochMs: time3, toPlacementNodeId: "destination",
      selector: { itemId: "measured", placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
    };
    const before = storage.readSegmentedStockHead();
    await expect(inventory.stock.transferByPolicy({
      ...transfer, operationId: "reject-retry-split",
      amount: measuredStockAmount("3", "piece", [{ axisId: "weight", value: "3", unit: "kg" }]),
    })).rejects.toThrow("intact package/serial increments");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    const shortage = await inventory.stock.transferByPolicy({
      ...transfer, operationId: "record-retry-shortage",
      amount: measuredStockAmount("3", "piece", [{ axisId: "weight", value: "4", unit: "kg" }]),
    });
    expect(shortage.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity("2", "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity("3", "kg") }],
      },
    }]);
  });

  it.each(["1", "2"])("searches only compatible whole witnesses for a %s L report", async (volume) => {
    const item = defineInventoryItem({
      itemId: "material", revisionId: "material-v1",
      primaryAxis: { axisId: "weight", role: InventoryMeasurementAxisRole.Primary, unit: unitCode("kg"), requirement: InventoryMeasurementRequirement.Required },
      independentAxes: [{ axisId: "volume", role: InventoryMeasurementAxisRole.Independent, unit: unitCode("L"), requirement: InventoryMeasurementRequirement.Optional }],
      reservationAxisId: "weight",
      tracking: { lot: InventoryTrackingRequirement.Optional, serial: InventoryTrackingRequirement.Optional },
      qualifiedDimensions: [],
    });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    await inventory.stock.receive({
      operationId: "receive-loose", occurredAtEpochMs: time0, to: { itemId: item.itemId, placementNodeId: "store", lotId: "loose" },
      amount: stockAmount("5.000000", "kg"),
    });
    await inventory.stock.receive({
      operationId: "receive-measured", occurredAtEpochMs: time1, to: { itemId: item.itemId, placementNodeId: "store", lotId: "whole" },
      amount: measuredStockAmount("5", "kg", [{ axisId: "volume", value: "2", unit: "L" }]),
    });
    const moved = await inventory.stock.transferByPolicy({
      operationId: "move-measured-material", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount("10", "kg", [{ axisId: "volume", value: volume, unit: "L" }]),
    });
    expect(moved.event.positiveLayerProvenanceTransfers?.map(({ from }) => from.lotId)).toEqual(volume === "1" ? ["loose"] : ["loose", "whole"]);
    if (volume === "2") {
      expect(moved.event.unwitnessedStockMovements).toBeUndefined();
      return;
    }
    expect(moved.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity("5.000000", "kg") },
        independent: [{ axisId: "volume", quantity: parseQuantity("1", "L") }],
      },
    }]);
  });

  it.each(["210.000", "210.0000"])("rounds a %s kg reported witness to intact package increments", async (primary) => {
    const item = defineInventoryItem({
      itemId: "material", revisionId: "material-v1",
      primaryAxis: { axisId: "weight", role: InventoryMeasurementAxisRole.Primary, unit: unitCode("kg"), requirement: InventoryMeasurementRequirement.Required },
      independentAxes: [{ axisId: "volume", role: InventoryMeasurementAxisRole.Independent, unit: unitCode("L"), requirement: InventoryMeasurementRequirement.Optional }],
      reservationAxisId: "weight",
      tracking: { lot: InventoryTrackingRequirement.Optional, serial: InventoryTrackingRequirement.Optional }, qualifiedDimensions: [],
    });
    const packageId = "measured-pack";
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
      packagingRevisions: [{
        revisionId: packageId, itemId: item.itemId, itemRevisionId: item.revisionId, packageUnit: unitCode("pack"),
        fixedContents: {
          primary: { axisId: "weight", quantity: parseQuantity("0.001", "kg") },
          independent: [{ axisId: "volume", quantity: parseQuantity("0.004", "L") }],
        },
      }],
    });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    for (const [lotId, occurredAtEpochMs] of [["older", time0], ["newer", time1]] as const) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}`, occurredAtEpochMs,
        to: { itemId: item.itemId, placementNodeId: "store", lotId },
        amount: packageAmount(100_001, packageId),
      });
    }
    const moved = await inventory.stock.transferByPolicy({
      operationId: "move-measured-packs", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount(primary, "kg", [{ axisId: "volume", value: "400.006", unit: "L" }]),
    });
    expect(moved.event.positiveLayerProvenanceTransfers?.map(({ from }) => from.lotId)).toEqual(["older"]);
    expect(moved.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity(primary === "210.000" ? "109.999" : "109.9990", "kg") },
        independent: [{ axisId: "volume", quantity: parseQuantity("0.002", "L") }],
      },
    }]);
  });

  it.each(["fixed packages", "separate measured lots"] as const)("caps the measured search for %s within the reported axis", async (stock) => {
    const item = defineInventoryItem({
      itemId: "material", revisionId: "material-v1",
      primaryAxis: { axisId: "weight", role: InventoryMeasurementAxisRole.Primary, unit: unitCode("kg"), requirement: InventoryMeasurementRequirement.Required },
      independentAxes: [{ axisId: "volume", role: InventoryMeasurementAxisRole.Independent, unit: unitCode("L"), requirement: InventoryMeasurementRequirement.Optional }],
      reservationAxisId: "weight",
      tracking: { lot: InventoryTrackingRequirement.Optional, serial: InventoryTrackingRequirement.Optional }, qualifiedDimensions: [],
    });
    const packageId = "measured-pack";
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
      packagingRevisions: [{
        revisionId: packageId, itemId: item.itemId, itemRevisionId: item.revisionId, packageUnit: unitCode("pack"),
        fixedContents: {
          primary: { axisId: "weight", quantity: parseQuantity("1", "kg") },
          independent: [{ axisId: "volume", quantity: parseQuantity("0.4", "L") }],
        },
      }],
    });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    await inventory.stock.receive({
      operationId: "receive-loose", occurredAtEpochMs: time0, to: { itemId: item.itemId, placementNodeId: "store", lotId: "loose" },
      amount: stockAmount("5.000000", "kg"),
    });
    const from = { itemId: item.itemId, placementNodeId: "store", lotId: "measured-first" };
    if (stock === "fixed packages") {
      await inventory.stock.receive({ operationId: "receive-packages", occurredAtEpochMs: time1, to: from, amount: packageAmount(5, packageId) });
    } else {
      const measured = measuredStockAmount("1", "kg", [{ axisId: "volume", value: "0.4", unit: "L" }]);
      await inventory.stock.receive({ operationId: "receive-first", occurredAtEpochMs: time1, to: from, amount: measured });
      await inventory.stock.receive({ operationId: "receive-second", occurredAtEpochMs: time2, to: { ...from, lotId: "measured-second" }, amount: measured });
    }
    const moved = await inventory.stock.transferByPolicy({
      operationId: "move-with-package-cap", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount("10", "kg", [{ axisId: "volume", value: "0.4", unit: "L" }]),
    });
    expect(moved.event.positiveLayerProvenanceTransfers?.map(({ from }) => from.lotId)).toEqual(["loose", "measured-first"]);
    expect(moved.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity("4.000000", "kg") },
        independent: [{ axisId: "volume", quantity: parseQuantity("0.0", "L") }],
      },
    }]);
  });

  it("records an exact measured shortfall after a FIFO prefix exceeds the storage scale", async () => {
    const inventory = createTestInventory(undefined, measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
    for (const [lotId, pieces, occurredAtEpochMs] of [["first", "1.1", time0], ["second", "1.9", time1]] as const) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}-fractional`, occurredAtEpochMs,
        to: { itemId: "measured", placementNodeId: "store", lotId },
        amount: measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: "1", unit: "kg" }]),
      });
    }
    const result = await inventory.stock.transferByPolicy({
      operationId: "record-exact-after-fractional-prefix", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { itemId: "measured", placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount(String(Number.MAX_SAFE_INTEGER), "piece", [{ axisId: "weight", value: "3", unit: "kg" }]),
    });
    const knownArrivals = result.event.stockEffects.filter((effect) =>
      effect.position.placementNodeId === "destination" && effect.position.lotId !== undefined
    );
    expect(knownArrivals.map((effect) => effect.position.lotId).sort()).toEqual(["first", "second"]);
    expect(result.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity(String(Number.MAX_SAFE_INTEGER - 3), "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity("1", "kg") }],
      },
    }]);
  });

  it.each([
    { volumeCase: "none", volume: undefined },
    { volumeCase: "primary", volume: "0.001" },
    { volumeCase: "volume", volume: "1" },
    { volumeCase: "fixed-package-volume", volume: "1" },
    { volumeCase: "insufficient-volume", volume: "0.0006" },
    { volumeCase: "combined-volume", volume: "0.0006" },
    { volumeCase: "unreachable-volume-increments", volume: "0.0006" },
    { volumeCase: "reachable-whole-lot", volume: "0.001" },
    { volumeCase: "reachable-fixed-package", volume: "1" },
    { volumeCase: "reject-whole-lot", volume: "1" },
  ])("records exact witnesses and remainder for $volumeCase", async ({ volumeCase, volume }) => {
    const item = defineInventoryItem({
      itemId: "material", revisionId: "material-v1",
      primaryAxis: {
        axisId: "weight", role: InventoryMeasurementAxisRole.Primary,
        unit: unitCode("kg"), requirement: InventoryMeasurementRequirement.Required,
      },
      independentAxes: [{
        axisId: "volume", role: InventoryMeasurementAxisRole.Independent,
        unit: unitCode("L"), requirement: InventoryMeasurementRequirement.Optional,
      }],
      reservationAxisId: "weight",
      tracking: { lot: InventoryTrackingRequirement.Optional, serial: InventoryTrackingRequirement.Optional },
      qualifiedDimensions: [],
    });
    const packaging = {
      revisionId: "measured-package", itemId: item.itemId, itemRevisionId: item.revisionId, packageUnit: unitCode("pack"),
      fixedContents: {
        primary: { axisId: "weight", quantity: parseQuantity("1", "kg") },
        independent: [{ axisId: "volume", quantity: parseQuantity("1", "L") }],
      },
    };
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { material: item.revisionId }, packagingRevisions: [packaging],
    });
    const reject = volumeCase === "reject-whole-lot";
    const inventory = createTestInventory(undefined, catalog, undefined,
      reject ? InventoryDeficitPolicy.Reject : InventoryDeficitPolicy.Record);
    for (const [lotId, occurredAtEpochMs] of [["older", time0], ["newer", time1]] as const) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}`, occurredAtEpochMs,
        to: { itemId: item.itemId, placementNodeId: "store", lotId }, amount: stockAmount("5", "kg"),
      });
    }
    if (volume !== undefined) {
      const amount = volumeCase === "fixed-package-volume" || volumeCase === "reachable-fixed-package"
        ? packageAmount(2, packaging.revisionId)
        : measuredStockAmount(volumeCase === "primary" ? "6" : "1", "kg", [
            { axisId: "volume", value: volume, unit: "L" },
          ]);
      await inventory.stock.receive({
        operationId: "receive-later-measured-lot", occurredAtEpochMs: time2,
        to: { itemId: item.itemId, placementNodeId: "store", lotId: "measured-later" },
        amount,
      });
    }
    const combinedVolume = volumeCase === "combined-volume";
    if (combinedVolume || volumeCase === "unreachable-volume-increments") {
      await inventory.stock.receive({
        operationId: "receive-other-measured-lot", occurredAtEpochMs: time2,
        to: { itemId: item.itemId, placementNodeId: "store", lotId: "measured-other" },
        amount: measuredStockAmount("1", "kg", [{
          axisId: "volume", value: combinedVolume ? "0.0004" : "0.0006", unit: "L",
        }]),
      });
    }
    const result = await inventory.stock.transferByPolicy({
      operationId: "transfer-with-unwitnessed-volume", occurredAtEpochMs: time3, toPlacementNodeId: "destination",
      selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount(combinedVolume ? "7" : "5.000001", "kg", [
        { axisId: "volume", value: reject || volumeCase === "reachable-fixed-package" ? "1" : "0.001", unit: "L" },
      ]),
    });
    const arrived = await inventory.read.positions({ itemId: item.itemId, placementNodeIds: ["destination"] });
    if (combinedVolume) {
      expect(arrived.map(({ key }) => key.lotId).sort()).toEqual(["measured-later", "measured-other", "older"]);
      expect(result.event.unwitnessedStockMovements).toBeUndefined();
      return;
    }
    if (reject || volumeCase === "reachable-whole-lot" || volumeCase === "reachable-fixed-package") {
      expect(arrived.map(({ key }) => key.lotId).sort()).toEqual(["measured-later", "older"]);
      expect(arrived.find(({ key }) => key.lotId === "older")?.measurements.primary.quantity).toEqual(parseQuantity("4.000001", "kg"));
      const measured = arrived.find(({ key }) => key.lotId === "measured-later");
      if (measured === undefined) throw new Error("Expected the whole measured witness.");
      expect(compareQuantity(measured.measurements.primary.quantity, parseQuantity("1", "kg"))).toBe(0);
      if (reject) expect(measured.measurements.independent).toEqual([{ axisId: "volume", quantity: parseQuantity("1", "L") }]);
      expect(result.event.unwitnessedStockMovements).toBeUndefined();
      return;
    }
    expect(arrived.find(({ key }) => key.lotId === "older")?.measurements.primary.quantity).toEqual(parseQuantity("5.000000", "kg"));
    expect(arrived.filter(({ key }) => key.lotId !== undefined).map(({ key }) => key.lotId)).toEqual(["older"]);
    expect(result.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity("0.000001", "kg") },
        independent: [{ axisId: "volume", quantity: parseQuantity("0.001", "L") }],
      },
    }]);
  });

  it("jumps to a reachable measured pick among three whole lots", async () => {
    const base = measuredItemCatalog("weight").activeItem("measured");
    const item = defineInventoryItem({
      ...base,
      primaryAxis: { ...base.primaryAxis, axisId: "weight", unit: unitCode("kg") },
      independentAxes: [{
        axisId: "volume", role: InventoryMeasurementAxisRole.Independent,
        unit: unitCode("L"), requirement: InventoryMeasurementRequirement.Optional,
      }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
    });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    for (const [lotId, weight, volume, time] of [
      ["dry", "1.000000", undefined, time0], ["half-litre", "1.000001", "0.5", time0 + 1],
      ["whole-one", "1", "1", time1], ["whole-two", "2", "1", time2],
    ] as const) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}`, occurredAtEpochMs: time,
        to: { itemId: item.itemId, placementNodeId: "store", lotId },
        amount: volume === undefined ? stockAmount(weight, "kg") :
          measuredStockAmount(weight, "kg", [{ axisId: "volume", value: volume, unit: "L" }]),
      });
    }
    const moved = await inventory.stock.transferByPolicy({
      operationId: "transfer-exact-three-whole-suffix", occurredAtEpochMs: time3,
      selector: inventoryStockSelector(item.itemId, { placementNodeIds: ["store"] }),
      method: InventoryAllocationMethod.Fifo, toPlacementNodeId: "destination",
      amount: measuredStockAmount("2.000001", "kg", [{ axisId: "volume", value: "1", unit: "L" }]),
    });
    expect(moved.event.unwitnessedStockMovements).toBeUndefined();
    const arrivals = moved.event.stockEffects.filter(({ position }) => position.placementNodeId === "destination");
    expect(arrivals.map(({ position }) => position.lotId)).toEqual(["dry", "whole-two"]);
    expect(arrivals[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("0.000001", "kg"));
    const whole = arrivals[1];
    if (whole === undefined) throw new Error("Expected the whole measured lot.");
    expect(compareQuantity(whole.measurementsDelta.primary.quantity, parseQuantity("2", "kg"))).toBe(0);
    expect(whole.measurementsDelta.independent).toEqual([{ axisId: "volume", quantity: parseQuantity("1", "L") }]);
  });

  it.each([false, true])("keeps intact FIFO picks independent of later lots (canonical: %s)", async (canonical) => {
    const item = defineScalarInventoryItem({ itemId: "intact", revisionId: "intact-v1", axisId: "pieces", unit: "piece" });
    const packaging = [3, 4, 7].map((pieces) => defineScalarInventoryPackaging({
      revisionId: `pack-${pieces}`, item, packageUnit: "pack", contains: String(pieces),
    }));
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { intact: item.revisionId }, packagingRevisions: packaging,
    });
    for (const paddingSize of [0, 7, 3]) {
      const storage = policyPickingStorage(canonical);
      const inventory = createTestInventory(storage, catalog, clockAt(time3));
      const source = { itemId: item.itemId, placementNodeId: "store" };
      await inventory.stock.receive({ operationId: "receive-four", occurredAtEpochMs: time0,
        to: { ...source, lotId: "old-four" }, amount: packageAmount(1, "pack-4") });
      await inventory.stock.receiveMany({ operationId: "receive-threes", occurredAtEpochMs: time1,
        lines: ["three-a", "three-b"].map((lotId) => ({ to: { ...source, lotId }, amount: packageAmount(1, "pack-3") })),
      });
      if (paddingSize > 0) {
        await inventory.stock.receiveMany({ operationId: "receive-padding", occurredAtEpochMs: time2,
          lines: Array.from({ length: 4_998 }, (_, index) => ({
            to: { ...source, lotId: `padding-${index}` }, amount: packageAmount(1, `pack-${paddingSize}`),
          })),
        });
      }
      const request = { selector: inventoryStockSelector(item.itemId, { placementNodeIds: ["store"] }),
        method: InventoryAllocationMethod.Fifo, amount: stockAmount("6", "piece") };
      const preview = await inventory.read.planAllocation(request);
      expect(preview.lines.map(({ position, allocatedPrimary }) => [position.lotId, allocatedPrimary]))
        .toEqual([["three-a", parseQuantity("3", "piece")], ["three-b", parseQuantity("3", "piece")]]);
      const moved = await inventory.stock.transferByPolicy({ ...request, operationId: "move-six", occurredAtEpochMs: time3,
        toPlacementNodeId: "destination" });
      expect(moved.event.stockEffects.map(({ position, measurementsDelta }) => [
        position.placementNodeId, position.lotId, measurementsDelta.primary.quantity.amountMinor,
      ])).toEqual([
        ["destination", "three-a", 3], ["destination", "three-b", 3],
        ["store", "three-a", -3], ["store", "three-b", -3],
      ]);
      expect(moved.event.unwitnessedStockMovements).toBeUndefined();
      await expect(inventory.stock.transferByPolicy({ ...request, operationId: "reject-intact-split", occurredAtEpochMs: time3,
        toPlacementNodeId: "destination", amount: stockAmount("2", "piece") }))
        .rejects.toThrow("intact package/serial increments");
      expect(await storage.readOperation("reject-intact-split")).toBeUndefined();
    }
  }, 15_000);

  it.each([false, true])("publishes independently signed count adjustments after stock setup (canonical adapter configuration: %s)", async (canonical) => {
    const catalog = measuredItemCatalog("pieces");
    const item = catalog.activeItem("measured");
    const position = { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "store" };
    const selector = inventoryStockSelector(item.itemId, { placementNodeIds: ["store"] });
    /** Compare the exact signed axes in the receipt and the new physical stock. */
    const vector = (pieces: string, kg: string) => inventoryMeasurementVector(
      { axisId: "pieces", quantity: parseQuantity(pieces, "piece") },
      [{ axisId: "weight", quantity: parseQuantity(kg, "kg") }],
    );
    for (const [pieces, weight, deltaPieces, deltaWeight] of [
      ["3", "19", "1", "-1"], ["1", "21", "-1", "1"],
    ] as const) {
      for (const replace of [false, true]) {
        const inventory = createTestInventory(policyPickingStorage(canonical), catalog, clockAt(time3));
        await inventory.stock.receive({ operationId: "initial-count-stock", occurredAtEpochMs: time0, to: position,
          amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "20", unit: "kg" }]) });
        const observed = vector(pieces, weight);
        if (!replace) {
          await inventory.counts.start({ countId: "count", operationId: "start-count", selector, startedAtEpochMs: time0 });
          await inventory.counts.observe({ countId: "count", operationId: "observe-count", observedAtEpochMs: time1,
            observations: [{ position, measurements: observed }] });
        }
        const result = replace
          ? await inventory.counts.replaceAbsolute({ countId: "count", operationId: "replace-count", selector,
              itemRevisionId: item.revisionId, observedMeasurements: observed, occurredAtEpochMs: time1 })
          : await inventory.counts.reconcile({ countId: "count", operationId: "reconcile-count", completedAtEpochMs: time2 });
        expect(result.event?.stockEffects).toMatchObject([{ position, measurementsDelta: vector(deltaPieces, deltaWeight) }]);
        expect((await inventory.read.positions(selector)).map(({ measurements }) => measurements)).toEqual([observed]);
      }
    }
    const lateCountStorage = policyPickingStorage(canonical);
    const inventory = createTestInventory(lateCountStorage, catalog, clockAt(time3));
    await inventory.stock.receive({ operationId: "initial-late-count-stock", occurredAtEpochMs: time0, to: position,
      amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "20", unit: "kg" }]) });
    await inventory.counts.start({ countId: "late-count", operationId: "start-late-count", selector, startedAtEpochMs: time0 });
    await inventory.counts.observe({ countId: "late-count", operationId: "observe-late-count", observedAtEpochMs: time1,
      observations: [{ position, measurements: vector("3", "19") }] });
    await inventory.stock.issue({ operationId: "later-issue", occurredAtEpochMs: time2, from: position,
      amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: "20", unit: "kg" }]) });
    const beforeReconciliation = await lateCountStorage.readWorld();
    await expect(inventory.counts.reconcile({ countId: "late-count", operationId: "reconcile-late-count", completedAtEpochMs: time3 }))
      .rejects.toThrow("cannot be negative while primary is positive");
    expect(await lateCountStorage.readWorld()).toEqual(beforeReconciliation);
    expect(await lateCountStorage.readOperation("reconcile-late-count")).toBeUndefined();
    expect((await inventory.read.positions(selector)).map(({ measurements }) => measurements)).toEqual([vector("1", "0")]);
  });

  it.each([false, true])("keeps whole fixed axes and count differences for measured packages (canonical: %s)", async (canonical) => {
    const item = measuredItemCatalog("pieces", InventoryMeasurementRequirement.Optional).activeItem("measured");
    /** Describe the item or package measurement vector without applying a movement sign. */
    const vector = (pieces: string, kg?: string) => inventoryMeasurementVector(
      { axisId: "pieces", quantity: parseQuantity(pieces, "piece") },
      kg === undefined ? [] : [{ axisId: "weight", quantity: parseQuantity(kg, "kg") }],
    );
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { measured: item.revisionId },
      packagingRevisions: [
        { revisionId: "dynamic", itemId: item.itemId, itemRevisionId: item.revisionId, packageUnit: unitCode("box"), fixedContents: vector("24") },
        { revisionId: "fixed", itemId: item.itemId, itemRevisionId: item.revisionId, packageUnit: unitCode("box"), fixedContents: vector("24", "10") },
      ],
    });
    const storage = policyPickingStorage(canonical);
    const inventory = createTestInventory(storage, catalog, clockAt(time3));
    for (const packagingRevisionId of ["dynamic", "fixed"]) {
      await inventory.stock.receive({ operationId: `receive-${packagingRevisionId}`, occurredAtEpochMs: time0,
        to: { itemId: item.itemId, placementNodeId: "store", packagingRevisionId },
        amount: packagingRevisionId === "fixed" ? packageAmount(2, packagingRevisionId)
          : packageAmount(2, packagingRevisionId, [{ axisId: "weight", value: "20", unit: "kg" }]),
      });
    }
    /** Submit one absolute observation for the exact package revision. */
    const count = (operationId: string, packagingRevisionId: string, pieces: string, kg: string) =>
      inventory.counts.replaceAbsolute({ operationId, countId: operationId, itemRevisionId: item.revisionId,
        selector: inventoryStockSelector(item.itemId, { placementNodeIds: ["store"], packagingRevisionIds: [packagingRevisionId] }),
        occurredAtEpochMs: time1, observedMeasurements: vector(pieces, kg),
      });
    await expect(count("partial-package", "dynamic", "70", "19")).rejects.toThrow("whole multiple");
    await expect(count("incorrect-fixed-axis", "fixed", "72", "19")).rejects.toThrow("whole package count");
    expect(await storage.readOperation("partial-package")).toBeUndefined();
    expect(await storage.readOperation("incorrect-fixed-axis")).toBeUndefined();
    const dynamic = await count("count-dynamic", "dynamic", "72", "19");
    expect(dynamic.event?.stockEffects).toMatchObject([{ measurementsDelta: vector("24", "-1") }]);
    const fixed = await count("count-fixed", "fixed", "72", "30");
    expect(fixed.event?.stockEffects).toMatchObject([{ measurementsDelta: vector("24", "10") }]);
    const positions = await inventory.read.positions(inventoryStockSelector(item.itemId, { placementNodeIds: ["store"] }));
    expect(positions.map(({ key, measurements }) => [key.packagingRevisionId, measurements]))
      .toEqual([["dynamic", vector("72", "19")], ["fixed", vector("72", "30")]]);
  });

  it("uses held physical stock and later rejects an impossible whole-package pick", async () => {
    const item = defineScalarInventoryItem({ itemId: "bulk", revisionId: "bulk-v1", axisId: "pieces", unit: "piece" });
    const box = defineScalarInventoryPackaging({ revisionId: "bulk-box", item, packageUnit: "box", contains: "2" });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { bulk: item.revisionId }, packagingRevisions: [box],
    });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog, clockAt(time3), InventoryDeficitPolicy.Record);
    const from = { itemId: item.itemId, placementNodeId: "store", lotId: "held-loose" };
    const quantity = parseQuantity("3", "piece");
    await inventory.stock.receive({ operationId: "seed-held-depth-lot", occurredAtEpochMs: time0, to: from, amount: stockAmount("3", "piece") });
    const heldScope = inventoryStockSelector(item.itemId, { placementNodeIds: ["store"], lotIds: [from.lotId] });
    const [held] = await inventory.read.positions(heldScope);
    if (held === undefined) throw new Error("Expected the held position.");
    await inventory.reservations.reserve({
      operationId: "reserve-depth-lot", reservationId: "depth-claim", itemRevisionId: item.revisionId,
      selector: heldScope, requested: quantity, createdAtEpochMs: time1,
    });
    await inventory.reservations.allocate({
      operationId: "allocate-depth-lot", reservationId: "depth-claim", occurredAtEpochMs: time1,
      allocations: [{ position: held.key, quantity }],
    });
    await inventory.stock.receiveMany({
      operationId: "seed-depth-boxes", occurredAtEpochMs: time1,
      lines: Array.from({ length: 5_001 }, (_, index) => ({
        to: { ...from, lotId: `two-${index}` }, amount: packageAmount(1, box.revisionId),
      })),
    });
    const claim = await inventory.read.reservation("depth-claim");
    const command = {
      operationId: "record-policy-depth", occurredAtEpochMs: time2, toPlacementNodeId: "room",
      selector: inventoryStockSelector(item.itemId, { placementNodeIds: ["store"] }),
      method: InventoryAllocationMethod.Fifo, amount: stockAmount("3", "piece"),
    };
    const result = await inventory.stock.transferByPolicy(command);
    expect(result.event.unwitnessedStockMovements).toBeUndefined();
    expect(result.event.stockEffects.map(({ position, measurementsDelta }) => [
      position.lotId, position.placementNodeId, measurementsDelta.primary.quantity,
    ])).toEqual([
      ["held-loose", "room", quantity], ["held-loose", "store", parseQuantity("-3", "piece")],
    ]);
    expect(await inventory.read.reservation("depth-claim")).toEqual(claim);
    expect((await inventory.read.reservationFeasibility(time3)).groups[0]?.shortage).toEqual(quantity);

    // Two-piece increments cannot exactly fill a three-piece request, regardless of the remaining lot count.
    const head = storage.readSegmentedStockHead();
    const splitOperationId = "record-policy-physical-split";
    await expect(inventory.stock.transferByPolicy({ ...command, operationId: splitOperationId }))
      .rejects.toThrow("intact package/serial increments");
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(await storage.readOperation(splitOperationId)).toBeUndefined();
  }, 15_000);

  it("records a proven measured remainder when the stock pool exceeds the search depth", async () => {
    const base = measuredItemCatalog("pieces").activeItem("measured");
    const item = defineInventoryItem({
      ...base,
      independentAxes: base.independentAxes.map((axis) => ({ ...axis, requirement: InventoryMeasurementRequirement.Optional })),
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
    });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    await inventory.stock.receiveMany({
      operationId: "receive-deep-measured-pool", occurredAtEpochMs: time0,
      lines: Array.from({ length: 5_001 }, (_, index) => ({
        to: { itemId: item.itemId, placementNodeId: "store", lotId: `lot-${String(index).padStart(4, "0")}` },
        amount: stockAmount("1", "piece"),
      })),
    });
    const result = await inventory.stock.transferByPolicy({
      operationId: "record-deep-measured-pool", occurredAtEpochMs: time1, toPlacementNodeId: "destination",
      selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]),
    });
    const selected = result.event.stockEffects.filter((effect) =>
      effect.position.placementNodeId === "destination" && effect.position.lotId !== undefined
    );
    expect(selected).toMatchObject([{
      position: { lotId: "lot-0000" },
      measurementsDelta: { primary: { quantity: parseQuantity("1", "piece") } },
    }]);
    expect(result.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity("1", "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity("1", "kg") }],
      },
    }]);
  }, 15_000);

  it("records a measured two-piece remainder from a whole-package allocation", async () => {
    const base = measuredItemCatalog("pieces").activeItem("measured");
    const item = defineInventoryItem({
      ...base,
      independentAxes: base.independentAxes.map((axis) => ({ ...axis, requirement: InventoryMeasurementRequirement.Optional })),
    });
    const packageId = "two-piece-pack";
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { measured: item.revisionId },
      packagingRevisions: [{
        revisionId: packageId, itemId: item.itemId, itemRevisionId: item.revisionId, packageUnit: unitCode("pack"),
        fixedContents: { primary: { axisId: "pieces", quantity: parseQuantity("2", "piece") }, independent: [] },
      }],
    });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    for (const [lotId, occurredAtEpochMs] of [["older", time0], ["newer", time1]] as const) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}-packs`, occurredAtEpochMs,
        to: { itemId: item.itemId, placementNodeId: "store", lotId }, amount: packageAmount(150_000, packageId),
      });
    }
    const moved = await inventory.stock.transferByPolicy({
      operationId: "transfer-with-unwitnessed-package-weight", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { itemId: item.itemId, placementNodeIds: ["store"], packagingRevisionIds: [packageId] },
      method: InventoryAllocationMethod.Fifo,
      amount: packageAmount(250_000, packageId, [{ axisId: "weight", value: "1", unit: "kg" }]),
    });
    const arrived = await inventory.read.positions({ itemId: item.itemId, placementNodeIds: ["destination"] });
    expect(arrived.find(({ key }) => key.lotId === "older")?.measurements.primary.quantity).toEqual(parseQuantity("300000", "piece"));
    expect(arrived.find(({ key }) => key.lotId === "newer")?.measurements.primary.quantity).toEqual(parseQuantity("199998", "piece"));
    expect(moved.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity("2", "piece") }, independent: [{ axisId: "weight", quantity: parseQuantity("1", "kg") }],
      },
    }]);
  });

  it("uses the measured witness budget before the search depth limit", async () => {
    const base = measuredItemCatalog("pieces").activeItem("measured");
    const item = defineInventoryItem({
      ...base, independentAxes: base.independentAxes.map((axis) => ({ ...axis, requirement: InventoryMeasurementRequirement.Optional })),
    });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    const exact = measuredStockAmount("1", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]);
    await inventory.stock.receiveMany({
      operationId: "receive-deep-exact-pool", occurredAtEpochMs: time0,
      lines: Array.from({ length: 5_001 }, (_, index) => ({
        to: { itemId: item.itemId, placementNodeId: "store", lotId: `lot-${String(index).padStart(4, "0")}` },
        amount: index === 1 ? exact : stockAmount("1", "piece"),
      })),
    });
    const request = { selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo, amount: exact };
    const moved = await inventory.stock.transferByPolicy({
      ...request, operationId: "record-deep-exact-pool", occurredAtEpochMs: time1, toPlacementNodeId: "destination",
    });
    expect(moved.event.unwitnessedStockMovements).toBeUndefined();
    expect(moved.event.stockEffects.map(({ position }) => position.lotId)).toEqual(["lot-0001", "lot-0001"]);
  }, 15_000);

  it("finds the later exact measured package beyond the search depth of dry lots", async () => {
    const item = measuredItemCatalog("pieces", InventoryMeasurementRequirement.Optional).activeItem("measured");
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
      packagingRevisions: ["0.5", "1"].map((weight) => ({
        revisionId: `pack-${weight}`, itemId: item.itemId, itemRevisionId: item.revisionId, packageUnit: unitCode("pack"),
        fixedContents: {
          primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
          independent: [{ axisId: "weight", quantity: parseQuantity(weight, "kg") }],
        },
      })),
    });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    const source = { itemId: item.itemId, placementNodeId: "store" };
    await inventory.stock.receiveMany({
      operationId: "receive-dry-lots", occurredAtEpochMs: time0,
      lines: Array.from({ length: 4_999 }, (_, index) => ({
        to: { ...source, lotId: `dry-${index}` }, amount: stockAmount("1", "piece"),
      })),
    });
    await inventory.stock.receive({
      operationId: "receive-light-packages", occurredAtEpochMs: time1,
      to: { ...source, lotId: "light" }, amount: packageAmount(2, "pack-0.5"),
    });
    await inventory.stock.receive({
      operationId: "receive-exact-packages", occurredAtEpochMs: time2,
      to: { ...source, lotId: "exact" }, amount: packageAmount(2, "pack-1"),
    });
    const request = {
      selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]),
    };
    const command = {
      ...request, operationId: "transfer-later-package", occurredAtEpochMs: time3, toPlacementNodeId: "destination",
    };
    const moved = await inventory.stock.transferByPolicy(command);
    expect(moved.event.unwitnessedStockMovements).toBeUndefined();
    expect(moved.event.stockEffects.map(({ position, measurementsDelta }) => [
      position.lotId, position.placementNodeId, measurementsDelta.primary.quantity,
    ])).toEqual([
      ["exact", "destination", parseQuantity("1", "piece")],
      ["exact", "store", parseQuantity("-1", "piece")],
    ]);
    expect(await inventory.stock.transferByPolicy(command)).toEqual({ ...moved, replayed: true });
    expect((await inventory.read.planAllocation(request)).lines.map(({ position }) => position.lotId)).toEqual(["exact"]);
    const partial = await inventory.stock.transferByPolicy({
      ...command, operationId: "transfer-partial-after-exact-search",
      amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "1.25", unit: "kg" }]),
    });
    expect(partial.event.stockEffects).toEqual(expect.arrayContaining([
      expect.objectContaining({
        position: expect.objectContaining({ lotId: "dry-0", placementNodeId: "destination" }),
        measurementsDelta: expect.objectContaining({ primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") } }),
      }),
    ]));
    expect(partial.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity("1", "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity("1.25", "kg") }],
      },
    }]);
  }, 15_000);

  it.each([
    { requestedKg: "5", pickedKg: 4, pickedLots: ["dry-four"] },
    { requestedKg: "7", pickedKg: 3, pickedLots: ["old-0", "old-1"] },
  ])("finds the best legal partial packages for $requestedKg kg after a large pool proves no exact pick", async ({
    requestedKg, pickedKg, pickedLots,
  }) => {
    const base = measuredItemCatalog("weight").activeItem("measured");
    const item = defineInventoryItem({
      ...base, primaryAxis: { ...base.primaryAxis, axisId: "weight", unit: unitCode("kg") },
      independentAxes: [{ axisId: "volume", role: InventoryMeasurementAxisRole.Independent,
        unit: unitCode("L"), requirement: InventoryMeasurementRequirement.Optional }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
      packagingRevisions: ([["dry-three", "3", "0"], ["dry-four", "4", "0"],
        ["wet-three", "3", "3"], ["wet-four", "4", "4"]] as const).map(([id, kg, liters]) => ({
          revisionId: id, itemId: item.itemId, itemRevisionId: item.revisionId, packageUnit: unitCode("pack"),
          fixedContents: { primary: { axisId: "weight", quantity: parseQuantity(kg, "kg") },
            independent: liters === "0" ? [] : [{ axisId: "volume", quantity: parseQuantity(liters, "L") }] },
        })),
    });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    const source = { itemId: item.itemId, placementNodeId: "store" };
    await inventory.stock.receiveMany({ operationId: "receive-old-three-kg-packages", occurredAtEpochMs: time0,
      lines: Array.from({ length: 4_998 }, (_, index) => ({
        to: { ...source, lotId: `old-${index}` }, amount: packageAmount(1, "dry-three"),
      })),
    });
    for (const [lotId, occurredAtEpochMs] of [["dry-four", time1], ["wet-three", time1], ["wet-four", time2]] as const) {
      await inventory.stock.receive({ operationId: `receive-${lotId}`, occurredAtEpochMs,
        to: { ...source, lotId }, amount: packageAmount(1, lotId) });
    }
    const moved = await inventory.stock.transferByPolicy({
      operationId: "move-best-partial-whole-package", occurredAtEpochMs: time3, toPlacementNodeId: "destination",
      selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount(requestedKg, "kg", [{ axisId: "volume", value: "5", unit: "L" }]),
    });
    expect(moved.event.stockEffects.filter(({ position }) => position.lotId !== undefined)
      .map(({ position, measurementsDelta }) => [position.placementNodeId, position.lotId, measurementsDelta.primary.quantity.amountMinor]))
      .toEqual([
        ...pickedLots.map((lotId) => ["destination", lotId, pickedKg]),
        ...pickedLots.map((lotId) => ["store", lotId, -pickedKg]),
      ]);
    expect(moved.event.unwitnessedStockMovements).toMatchObject([{ measurements: {
      primary: { quantity: parseQuantity("1", "kg") },
      independent: [{ axisId: "volume", quantity: parseQuantity("5", "L") }],
    } }]);
  }, 15_000);

  it.each([false, true])("rejects a measured split even when the primary search reaches its depth bound (deep: %s)", async (deep) => {
    const item = measuredItemCatalog("pieces", InventoryMeasurementRequirement.Optional).activeItem("measured");
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId },
      packagingRevisions: [{ revisionId: "three-piece-dry-pack", itemId: item.itemId, itemRevisionId: item.revisionId,
        packageUnit: unitCode("pack"), fixedContents: {
          primary: { axisId: "pieces", quantity: parseQuantity("3", "piece") }, independent: [],
        } }],
    });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
    const source = { itemId: item.itemId, placementNodeId: "store" };
    await inventory.stock.receiveMany({ operationId: "receive-three-piece-dry-lots", occurredAtEpochMs: time0,
      lines: Array.from({ length: deep ? 4_999 : 1 }, (_, index) => ({
        to: { ...source, lotId: `dry-${index}` }, amount: packageAmount(1, "three-piece-dry-pack"),
      })),
    });
    for (const [lotId, value] of [["witness", "1"], ["whole", "4"]] as const) {
      await inventory.stock.receive({ operationId: `receive-${lotId}`, occurredAtEpochMs: time1,
        to: { ...source, lotId }, amount: measuredStockAmount(value, "piece", [{ axisId: "weight", value, unit: "kg" }]) });
    }
    const before = storage.readSegmentedStockHead();
    await expect(inventory.stock.transferByPolicy({
      operationId: "reject-split-after-primary-search", occurredAtEpochMs: time3, toPlacementNodeId: "destination",
      selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "2", unit: "kg" }]),
    })).rejects.toThrow("intact package/serial increments");
    expect(storage.readSegmentedStockHead()).toEqual(before);
  }, 15_000);

  it.each([false, true])("picks around a measured destination that cannot accept the exact credit (canonical: %s)", async (canonical) => {
    const catalog = measuredItemCatalog("pieces");
    const item = catalog.activeItem("measured");
    const inventory = createTestInventory(policyPickingStorage(canonical), catalog, clockAt(time3), InventoryDeficitPolicy.Record);
    /** Author one physical piece with its independent weight. */
    const amount = (pieces: string, kg: string) => measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: kg, unit: "kg" }]);
    const older = { itemId: item.itemId, placementNodeId: "source", lotId: "old" };
    const newer = { ...older, lotId: "new" };
    const destination = { ...older, placementNodeId: "destination" };
    await inventory.stock.issue({ operationId: "record-debt", occurredAtEpochMs: time0, from: destination, amount: amount("1", "10") });
    await inventory.stock.receive({ operationId: "receive-old", occurredAtEpochMs: time0 + 1, to: older, amount: amount("1", "5") });
    await inventory.stock.receive({ operationId: "receive-new", occurredAtEpochMs: time1, to: newer, amount: amount("1", "5") });
    const request = {
      occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { itemId: item.itemId, placementNodeIds: ["source"] },
      method: InventoryAllocationMethod.Fifo, amount: amount("1", "5"),
    };
    const moved = await inventory.stock.transferByPolicy({ ...request, operationId: "legal-pick" });
    expect(moved.event.stockEffects.map(({ position }) => position.lotId)).toEqual(["new", "new"]);
    await inventory.stock.issue({ operationId: "more-debt", occurredAtEpochMs: time2, from: destination, amount: amount("1", "0") });
    const partial = await inventory.stock.transferByPolicy({ ...request, operationId: "partial-settlement" });
    expect(partial.event.stockEffects.map(({ position }) => position.lotId)).toEqual(["old", "old"]);
  });

  it.each([false, true])("applies the configured deficit policy to transfer picks (canonical: %s)", async (canonical) => {
    for (const scenario of ["reject partial", "record partial", "exact settlement", "batch alternative", "grouped settlement"] as const) {
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const catalog = createTabletCatalog();
      const record = createTestInventory(storage, catalog, clockAt(time3), InventoryDeficitPolicy.Record);
      const amount = stockAmount("1", "piece");
      await record.stock.issue({
        operationId: "destination-debt", occurredAtEpochMs: time0,
        from: loosePosition("destination", { lotId: "old" }),
        amount: stockAmount(scenario === "exact settlement" ? "1" : "2", "piece"),
      });
      for (const lotId of ["old", "later", "peer"]) {
        await record.stock.receive({
          operationId: `receive-${lotId}`, occurredAtEpochMs: lotId === "old" ? time0 : time1,
          to: loosePosition("source", { lotId }),
          amount: lotId === "old" && (scenario === "grouped settlement" || scenario === "batch alternative")
            ? stockAmount("2", "piece") : amount,
        });
      }
      const inventory = scenario === "record partial" ? record : createTestInventory(storage, catalog, clockAt(time3));
      const selector = { itemId: "item-a", placementNodeIds: ["source"], lotIds: ["old", "later"] };
      const method = InventoryAllocationMethod.Fifo;
      const movement = { operationId: "move", occurredAtEpochMs: time2, toPlacementNodeId: "destination" };
      const readWorld = vi.spyOn(backing, "readWorld");
      if (scenario === "batch alternative" || scenario === "grouped settlement") {
        const result = await inventory.stock.transferManyByPolicy({
          ...movement,
          requests: [
            { requestId: "first", selector, amount, method },
            { requestId: "second", selector: { ...selector, lotIds: [scenario === "grouped settlement" ? "old" : "peer"] }, amount, method },
          ],
        });
        const lots = result.allocations.map(({ lines }) => lines.map(({ position }) => position.lotId));
        expect(lots).toEqual(scenario === "grouped settlement" ? [["old"], ["old"]] : [["later"], ["peer"]]);
      } else {
        const result = await inventory.stock.transferByPolicy({ ...movement, selector, amount, method });
        const lotId = scenario === "reject partial" ? "later" : "old";
        expect(result.event.stockEffects.map(({ position }) => position.lotId)).toEqual([lotId, lotId]);
      }
      if (!canonical) expect(readWorld).not.toHaveBeenCalled();
      readWorld.mockRestore();
      const [debt] = await inventory.read.positions({
        itemId: "item-a", placementNodeIds: ["destination"], lotIds: ["old"],
      });
      const expectedDebt = scenario === "record partial" ? -1
        : scenario === "reject partial" || scenario === "batch alternative" ? -2 : 0;
      expect(debt?.measurements.primary.quantity.amountMinor ?? 0).toBe(expectedDebt);
    }
  });

  it.each([false, true])("reconciles a count beside a mixed-sign occurrence cut (canonical: %s)", async (canonical) => {
    const measured = measuredItemCatalog("pieces").activeItem("measured");
    const counted = defineScalarInventoryItem({ itemId: "counted", revisionId: "counted-v1", axisId: "pieces", unit: "piece" });
    const catalog = defineInventoryCatalog({
      itemRevisions: [measured, counted], activeItemRevisionIds: { measured: measured.revisionId, counted: counted.revisionId },
    });
    const inventory = createTestInventory(policyPickingStorage(canonical), catalog, clockAt(time3), InventoryDeficitPolicy.Record);
    const unrelated = { itemId: measured.itemId, placementNodeId: "store" };
    const countedPosition = { itemId: counted.itemId, itemRevisionId: counted.revisionId, placementNodeId: "room" };
    const countSelector = { itemId: counted.itemId, placementNodeIds: ["room"] };
    /** Measure a single piece from the unlabelled stock position. */
    const amount = (kg: string) => measuredStockAmount("1", "piece", [{ axisId: "weight", value: kg, unit: "kg" }]);
    await inventory.stock.receive({ operationId: "early-unlabelled-receipt", occurredAtEpochMs: time0, to: unrelated, amount: amount("1") });
    await inventory.stock.receive({ operationId: "later-unlabelled-receipt", occurredAtEpochMs: time2, to: unrelated, amount: amount("2") });
    await inventory.stock.receive({ operationId: "counted-receipt", occurredAtEpochMs: time0, to: countedPosition, amount: stockAmount("2", "piece") });
    const scrap = await inventory.stock.scrapByPolicy({
      operationId: "backdated-unlabelled-scrap", occurredAtEpochMs: time1, reason: "Damaged stock",
      selector: { itemId: measured.itemId, placementNodeIds: ["store"], lotIds: ["unrecorded-lot"] },
      method: InventoryAllocationMethod.Fifo, amount: amount("2"),
    });
    expect(scrap.event.unwitnessedStockMovements).toHaveLength(1);
    const [unrelatedBefore] = await inventory.read.positions({ itemId: measured.itemId });
    await inventory.counts.start({ operationId: "start-other-count", countId: "other-count", selector: countSelector, startedAtEpochMs: time0 });
    await inventory.counts.observe({ operationId: "observe-other-count", countId: "other-count", observedAtEpochMs: time1,
      observations: [{ position: countedPosition, measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] } }],
    });
    const reconciled = await inventory.counts.reconcile({ operationId: "complete-other-count", countId: "other-count",
      completedAtEpochMs: time3, reason: "Observed one piece.",
    });
    expect(reconciled.event?.stockEffects).toMatchObject([{ position: countedPosition,
      measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } } },
    ]);
    expect(await inventory.read.positions({ itemId: measured.itemId })).toEqual([unrelatedBefore]);
  });

  it.each([false, true])("posts signed receipt corrections on independent axes (canonical: %s)", async (canonical) => {
    const catalog = measuredItemCatalog("pieces");
    const inventory = createTestInventory(policyPickingStorage(canonical), catalog, clockAt(time3));
    const position = { itemId: "measured", itemRevisionId: "measured-v1", placementNodeId: "store" };
    const receipt = await inventory.stock.receive({
      operationId: "measured-receipt", occurredAtEpochMs: time0, to: position,
      amount: measuredStockAmount("3", "piece", [{ axisId: "weight", value: "33", unit: "kg" }]),
    });
    const correction: Parameters<typeof inventory.stock.correct>[0] = {
      operationId: "correct-measured-receipt", occurredAtEpochMs: time2, correctsEventId: receipt.event.eventId,
      reason: "Corrected receipt measurements.",
      /** Replace the original receipt with the observed piece count and weight. */
      replaceWith: (plans) => plans.receive({
        occurredAtEpochMs: time0, to: position,
        amount: measuredStockAmount("4", "piece", [{ axisId: "weight", value: "32", unit: "kg" }]),
      }),
    };
    expect((await inventory.stock.planCorrection(correction)).valid).toBe(true);
    const committed = await inventory.stock.correct(correction);
    expect(committed.event.stockEffects).toMatchObject([{ position,
      measurementsDelta: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("1", "piece") },
        [{ axisId: "weight", quantity: parseQuantity("-1", "kg") }]),
    }]);
    expect(await inventory.read.positions({ itemId: position.itemId })).toMatchObject([{ key: position,
      measurements: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("4", "piece") },
        [{ axisId: "weight", quantity: parseQuantity("32", "kg") }]),
    }]);
  });

  it.each([false, true])("posts signed historical physical differences on independent axes (canonical: %s)", async (canonical) => {
    const catalog = measuredItemCatalog("pieces");
    const inventory = createTestInventory(policyPickingStorage(canonical), catalog, clockAt(time3));
    const position = { itemId: "measured", itemRevisionId: "measured-v1", placementNodeId: "store" };
    await inventory.stock.receive({
      operationId: "measured-receipt", occurredAtEpochMs: time0, to: position,
      amount: measuredStockAmount("3", "piece", [{ axisId: "weight", value: "33", unit: "kg" }]),
    });
    const repair: Parameters<typeof inventory.stock.recordHistorical>[0] = {
      operationId: "record-historical-measured-movements", occurredAtEpochMs: time3,
      reason: "Recorded a past issue and receipt.",
      assertions: [
        { assertionId: "earlier-issue",
          /** Remove two pieces with their observed weight. */
          assert: (plans) => plans.issue({ occurredAtEpochMs: time1, from: position,
            amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "23", unit: "kg" }]),
          }),
        },
        { assertionId: "earlier-receipt",
          /** Receive one piece with a different observed weight. */
          assert: (plans) => plans.receive({ occurredAtEpochMs: time2, to: position,
            amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: "24", unit: "kg" }]),
          }),
        },
      ],
    };
    expect((await inventory.stock.planHistorical(repair)).valid).toBe(true);
    const committed = await inventory.stock.recordHistorical(repair);
    expect(committed.event?.stockEffects).toMatchObject([{ position,
      measurementsDelta: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("-1", "piece") },
        [{ axisId: "weight", quantity: parseQuantity("1", "kg") }]),
    }]);
    expect(await inventory.read.positions({ itemId: position.itemId })).toMatchObject([{ key: position,
      measurements: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("2", "piece") },
        [{ axisId: "weight", quantity: parseQuantity("34", "kg") }]),
    }]);
  });

  it.each([false, true])("previews the exact independently measured witness used in execution (canonical: %s)", async (canonical) => {
    const base = measuredItemCatalog("pieces").activeItem("measured");
    const item = defineInventoryItem({
      ...base, independentAxes: base.independentAxes.map((axis) => ({ ...axis, requirement: InventoryMeasurementRequirement.Optional })),
    });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } });
    const storage = policyPickingStorage(canonical);
    const inventory = createTestInventory(storage, catalog);
    const selector = { itemId: "measured", placementNodeIds: ["store"] };
    const request = { selector, method: InventoryAllocationMethod.Fifo };
    const older = measuredStockAmount("1", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]);
    const exact = measuredStockAmount("1", "piece", [{ axisId: "weight", value: "2", unit: "kg" }]);
    for (const [lotId, amount, occurredAtEpochMs] of [["old", older, time0], ["exact", exact, time1]] as const) {
      await inventory.stock.receive({
        operationId: `receive-preview-${lotId}`, occurredAtEpochMs,
        to: { itemId: "measured", placementNodeId: "store", lotId }, amount,
      });
    }
    expect((await inventory.read.planAllocation({ ...request, amount: stockAmount("1", "piece") })).lines[0]?.position.lotId)
      .toBe("old");
    const world = await inventory.read.world();
    const readWorld = vi.spyOn(storage, "readWorld");
    if (!canonical) readWorld.mockRejectedValue(new Error("whole world"));
    const preview = await inventory.read.planAllocation({ ...request, amount: exact });
    if (canonical) expect(readWorld).toHaveBeenCalled();
    expect(preview.lines).toMatchObject([{ position: { lotId: "exact" }, amount: exact, allocatedPrimary: parseQuantity("1", "piece") }]);
    expect(planInventoryAllocation({ ...request, amount: exact, atEpochMs: time3, catalog, world })).toEqual(preview);
    const tooHeavy = measuredStockAmount("1", "piece", [{ axisId: "weight", value: "3", unit: "kg" }]);
    expect(await inventory.read.planAllocation({ ...request, amount: tooHeavy })).toMatchObject({
      lines: [], shortfall: parseQuantity("1", "piece"), shortfallAmount: tooHeavy,
      allocationConstraintBlockedStock: true, incrementBlockedStock: false,
    });
    const tooLight = measuredStockAmount("1", "piece", [{ axisId: "weight", value: "0.5", unit: "kg" }]);
    // Primary stock can fill the request even when neither whole measured lot fits.
    expect(await inventory.read.planAllocation({ ...request, amount: tooLight })).toMatchObject({
      lines: [], shortfall: parseQuantity("1", "piece"), shortfallAmount: tooLight,
      allocationConstraintBlockedStock: true, incrementBlockedStock: false,
    });
    const moved = await inventory.stock.transferByPolicy({
      ...request, amount: exact, operationId: "move-preview-witness", occurredAtEpochMs: time3, toPlacementNodeId: "destination",
    });
    expect(moved.event.stockEffects.filter(({ position }) => position.placementNodeId === "store").map(({ position }) => position))
      .toEqual(preview.lines.map(({ position }) => position));
    expect(await inventory.stock.transferByPolicy({
      ...request, amount: exact, operationId: "move-preview-witness", occurredAtEpochMs: time3, toPlacementNodeId: "destination",
    })).toEqual({ ...moved, replayed: true });
    if (!canonical) expect(readWorld).not.toHaveBeenCalled();
  });

  it.each([false, true].flatMap((canonical) =>
    ["single-axis", "redundant-axis", "no-distractor", "one-dry", "unreachable"].map(
      (scenario) => ({ canonical, scenario }),
    ),
  ))("uses the existing whole-contributor proof for $scenario reports (canonical=$canonical)", async ({ canonical, scenario }) => {
    const { item, inventory } = threeAxisPickingFixture(canonical, InventoryDeficitPolicy.Reject);
    const dual = scenario === "redundant-axis";
    /** Optional unmeasured stock stays axis-free; every measured contributor remains indivisible. */
    const amount = (weight: string, volume?: string) => volume === undefined ? stockAmount(weight, "kg")
      : measuredStockAmount(weight, "kg", [
        { axisId: "volume", value: volume, unit: "L" },
        ...(dual ? [{ axisId: "length", value: volume, unit: "m" }] : []),
      ]);
    /** These exact source identities distinguish two dry rows and three whole measured rows. */
    const position = (lotId: string) => ({ itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "store", lotId });
    const stock = [
      ["dry-a", "5", undefined],
      ...(scenario === "one-dry" ? [] : [["dry-b", "5", undefined] as const]),
      ...(scenario === "no-distractor" ? [] : [["five-liters", "1", "5"] as const]),
      ["three-a", "1.5", "3"], ["three-b", "1.5", "3"],
    ] as const;
    for (const [index, [lotId, weight, volume]] of stock.entries()) {
      await inventory.stock.receive({
        operationId: "whole-control-" + lotId, occurredAtEpochMs: time0 + index,
        to: position(lotId), amount: amount(weight, volume),
      });
    }
    const request = {
      selector: { itemId: item.itemId, placementNodeIds: ["store"] },
      amount: amount("5.000001", scenario === "unreachable" ? "7" : "6"),
      method: InventoryAllocationMethod.Fifo,
    };
    const command = { ...request, operationId: "whole-control-issue", occurredAtEpochMs: time1 };
    const before = await inventory.read.world();
    if (scenario === "unreachable") {
      await expect(inventory.stock.issueByPolicy(command)).rejects.toThrow();
      expect(await inventory.read.world()).toEqual(before);
      return;
    }
    const preview = await inventory.read.planAllocation(request);
    expect(await inventory.read.world()).toEqual(before);
    expect(preview.shortfall.amountMinor).toBe(0);
    expect(preview.lines.map((line) => line.position)).toEqual(["dry-a", "three-a", "three-b"].map(position));
    for (const line of preview.lines) {
      expect(compareQuantity(line.allocatedPrimary, parseQuantity(line.position.lotId === "dry-a" ? "2.000001" : "1.5", "kg"))).toBe(0);
    }
    const result = await inventory.stock.issueByPolicy(command);
    expect(result.event.unwitnessedStockMovements).toBeUndefined();
    /** Physical results are keyed by full source identity, not incidental event-array order. */
    const effects = new Map(result.event.stockEffects.map((effect) => [inventoryStockPositionIdentity(effect.position), effect.measurementsDelta]));
    expect([...effects.keys()].sort()).toEqual(["dry-a", "three-a", "three-b"].map(
      (lotId) => inventoryStockPositionIdentity(position(lotId)),
    ).sort());
    for (const lotId of ["dry-a", "three-a", "three-b"]) {
      const measurements = effects.get(inventoryStockPositionIdentity(position(lotId)));
      if (measurements === undefined) throw new Error("Missing physical source effect.");
      expect(measurements.primary.axisId).toBe("weight");
      expect(compareQuantity(measurements.primary.quantity, parseQuantity(lotId === "dry-a" ? "-2.000001" : "-1.5", "kg"))).toBe(0);
      expect(measurements.independent.map(({ axisId }) => axisId)).toEqual(lotId === "dry-a" ? [] : dual ? ["length", "volume"] : ["volume"]);
      for (const measured of measurements.independent) {
        expect(compareQuantity(measured.quantity, parseQuantity("-3", measured.axisId === "volume" ? "L" : "m"))).toBe(0);
      }
    }
    const after = await inventory.read.world();
    expect(after.revision).toBe(before.revision + 1);
    expect(await inventory.stock.issueByPolicy(command)).toEqual({ ...result, replayed: true });
    expect(await inventory.read.world()).toEqual(after);
  });

  it.each([false, true].flatMap((canonical) =>
    [InventoryDeficitPolicy.Reject, InventoryDeficitPolicy.Record].flatMap((policy) =>
      ["disjoint", "shared", "thin-first", "thin-shared", "paired-halves", "thin-with-disjoint", "ineligible-first", "ineligible-last"]
        .map((support) => ({ canonical, policy, support })),
    ),
  ))("reserves primary for $support axes (canonical: $canonical, policy: $policy)", async ({ canonical, policy, support }) => {
    const { item, inventory } = threeAxisPickingFixture(canonical, policy);
    const volume = { axisId: "volume", value: "1", unit: "L" };
    const length = { axisId: "length", value: "1", unit: "m" };
    const width = { axisId: "width", value: "1", unit: "m" };
    const separateAxis = support === "thin-with-disjoint";
    const shared = support === "shared";
    const rows = [
      ["dry-a", "5", [], time0], ["dry-b", "5", [], time0 + 1],
      ["volume", "1", shared ? [volume, length] : [volume], time1],
    ] as const;
    const later = ["length", "1", [length], time2] as const;
    const halfAxes = [{ ...volume, value: "0.5" }, { ...length, value: "0.5" }];
    const thin = ["thin", "1", halfAxes, time2 + 1] as const;
    const earlyThin = ["early-thin", "1", halfAxes, time0 - 2] as const;
    const secondHalf = ["second-half", "1", halfAxes, time0 - 1] as const;
    const pairedHalves = support === "paired-halves";
    const dense = ["width", "0.25", [width], time2 + 2] as const;
    const ineligible = [{ ...volume, value: "2" }, { ...length, value: "2" }];
    const first = ["ineligible", "1", ineligible, time0 - 1] as const;
    const last = ["ineligible", "1", ineligible, time2 + 1] as const;
    const stock = shared ? rows : [
      ...(support === "ineligible-first" ? [first] : []),
      ...(support === "thin-first" || pairedHalves ? [earlyThin] : []),
      ...(pairedHalves ? [secondHalf] : []),
      ...rows, later,
      ...(support === "thin-shared" || separateAxis ? [thin] : []),
      ...(separateAxis ? [dense] : []),
      ...(support === "ineligible-last" ? [last] : []),
    ];
    for (const [lotId, weight, measures, occurredAtEpochMs] of stock) {
      await inventory.stock.receive({
        operationId: `receive-disjoint-${lotId}`, occurredAtEpochMs,
        to: { itemId: item.itemId, placementNodeId: "store", lotId },
        amount: measures.length === 0 ? stockAmount(weight, "kg") : measuredStockAmount(weight, "kg", measures),
      });
    }
    const request = {
      selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount("5.000001", "kg", separateAxis ? [volume, length, width] : [volume, length]),
    };
    const preview = await inventory.read.planAllocation(request);
    const dry = shared ? "4.000001" : separateAxis ? "2.750001" : "3.000001";
    const measuredPicks = pairedHalves ? ["early-thin", "second-half"] : shared ? ["volume"] : ["volume", "length"];
    const previewLots = pairedHalves ? [...measuredPicks, "dry-a"] : ["dry-a", ...measuredPicks];
    expect(preview.lines.map(({ position, allocatedPrimary }) => [position.lotId, allocatedPrimary])).toEqual([
      ...previewLots.map((lotId) => [lotId, parseQuantity(lotId === "dry-a" ? dry : "1.000000", "kg")]),
      ...(separateAxis ? [["width", parseQuantity("0.250000", "kg")]] : []),
    ]);
    const movement = {
      ...request, operationId: "move-disjoint-witness", occurredAtEpochMs: time3, toPlacementNodeId: "destination",
    };
    const moved = await inventory.stock.transferByPolicy(movement);
    expect(moved.event.unwitnessedStockMovements).toBeUndefined();
    const source = moved.event.stockEffects.filter(({ position }) => position.placementNodeId === "store");
    expect(source.map(({ position, measurementsDelta }) => [position.lotId, measurementsDelta.primary.quantity]))
      .toEqual([
        ["dry-a", parseQuantity(`-${dry}`, "kg")],
        ...[...measuredPicks].sort().map((lotId) => [lotId, parseQuantity("-1.000000", "kg")]),
        ...(separateAxis ? [["width", parseQuantity("-0.250000", "kg")]] : []),
      ]);
    expect(await inventory.stock.transferByPolicy(movement)).toEqual({ ...moved, replayed: true });
  });

  it.each([
    [false, InventoryDeficitPolicy.Reject], [false, InventoryDeficitPolicy.Record],
    [true, InventoryDeficitPolicy.Reject], [true, InventoryDeficitPolicy.Record],
  ] as const)("matches discrete whole-row measurements before divisible primary stock (canonical: %s, policy: %s)", async (canonical, policy) => {
    const { item, inventory } = threeAxisPickingFixture(canonical, policy);
    /** Report or receipt with independently measured volume, length, and width. */
    const amount = (mass: string, volume: string, length: string, width: string) => measuredStockAmount(mass, "kg", [
      { axisId: "volume", value: volume, unit: "L" }, { axisId: "length", value: length, unit: "m" },
      { axisId: "width", value: width, unit: "m" },
    ]);
    /** Only m1 and m4 together explain all three measurements despite the earlier plausible rows. */
    const stock = [
      ["dry", stockAmount("5.000001", "kg")], ["m0", amount("0.5", "0", "0", "0")],
      ["m1", amount("0.6", "0", "0.5", "0.25")], ["m2", amount("0.6", "0", "1", "0.25")],
      ["m3", amount("0.5", "0.25", "0", "0.25")], ["m4", amount("1", "0.5", "1", "1")],
    ] as const;
    await inventory.stock.receiveMany({ operationId: "receive-discrete-axes", occurredAtEpochMs: time0,
      lines: stock.map(([lotId, received]) => ({ to: { itemId: item.itemId, placementNodeId: "store", lotId }, amount: received })),
    });
    const request = { selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: amount("4.423174", "0.5", "1.5", "1.25"),
    };
    const impossible = { ...request, amount: amount("4.423174", "0.5", "1.375", "1.25") };
    expect(await inventory.read.planAllocation(impossible)).toMatchObject({
      lines: [], shortfall: parseQuantity("4.423174", "kg"), allocationConstraintBlockedStock: true,
    });
    const expected = [["dry", "2.823174"], ["m1", "0.600000"], ["m4", "1.000000"]] as const;
    const preview = await inventory.read.planAllocation(request);
    expect(preview.lines.map(({ position, allocatedPrimary }) => [position.lotId, allocatedPrimary]))
      .toEqual(expected.map(([lot, moved]) => [lot, parseQuantity(moved, "kg")]));
    const movement = { ...request, operationId: "move-discrete-axes", occurredAtEpochMs: time2, toPlacementNodeId: "room" };
    const result = await inventory.stock.transferByPolicy(movement);
    expect(result.event.unwitnessedStockMovements).toBeUndefined();
    expect(result.event.stockEffects.filter(({ position }) => position.placementNodeId === "store")
      .map(({ position, measurementsDelta }) => [position.lotId, measurementsDelta.primary.quantity]))
      .toEqual(expected.map(([lot, moved]) => [lot, parseQuantity(`-${moved}`, "kg")]));
    expect(await inventory.stock.transferByPolicy(movement)).toEqual({ ...result, replayed: true });

    if (policy === InventoryDeficitPolicy.Record) {
      // An impossible exact report can still record the largest compatible physical witness.
      const partial = await inventory.stock.transferByPolicy({
        ...impossible, operationId: "move-partial-axes", occurredAtEpochMs: time3, toPlacementNodeId: "room",
        amount: amount("3.000001", "0.5", "1.375", "1.25"),
      });
      expect(partial.event.stockEffects.filter(({ position }) => position.placementNodeId === "store" && position.lotId !== undefined)
        .map(({ position, measurementsDelta }) => [position.lotId, measurementsDelta.primary.quantity]))
        .toEqual([["dry", parseQuantity("-2.176827", "kg")], ["m0", parseQuantity("-0.323173", "kg")],
          ["m3", parseQuantity("-0.500000", "kg")]]);
      expect(partial.event.unwitnessedStockMovements?.[0]?.measurements.primary.quantity).toEqual(parseQuantity("0.000001", "kg"));
    }
  });

  it.each([
    [false, InventoryDeficitPolicy.Reject], [false, InventoryDeficitPolicy.Record],
    [true, InventoryDeficitPolicy.Reject], [true, InventoryDeficitPolicy.Record],
  ] as const)("bounds the finite best-ratio capacity (canonical: %s, policy: %s)", async (canonical, policy) => {
    const { item, inventory } = threeAxisPickingFixture(canonical, policy);
    const amount = (mass: string, volume: string, length: string, width: string) => measuredStockAmount(mass, "kg", [
      { axisId: "volume", value: volume, unit: "L" }, { axisId: "length", value: length, unit: "m" },
      { axisId: "width", value: width, unit: "m" },
    ]);
    const stock = [
      ["dry", stockAmount("5.000001", "kg")], ["m0", amount("0.5", "0.25", "0.25", "0.75")],
      ["m1", amount("1", "0", "0", "0")], ["m2", amount("0.5", "0.75", "1", "0.25")],
      ["m3", amount("0.4", "0.25", "0.25", "0.75")], ["m4", amount("1", "0.5", "0.25", "0.75")],
    ] as const;
    await inventory.stock.receiveMany({ operationId: "receive-finite-pool", occurredAtEpochMs: time0,
      lines: stock.map(([lotId, received]) => ({ to: { itemId: item.itemId, placementNodeId: "store", lotId }, amount: received })),
    });
    const request = { selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: amount("3.566775", "0.75", "0.5", "1.5"),
    };
    const expected = [["dry", "2.166775"], ["m3", "0.400000"], ["m4", "1.000000"]] as const;
    const preview = await inventory.read.planAllocation(request);
    expect(preview.lines.map(({ position, allocatedPrimary }) => [position.lotId, allocatedPrimary]))
      .toEqual(expected.map(([lot, moved]) => [lot, parseQuantity(moved, "kg")]));
    const movement = { ...request, operationId: "move-finite-pool", occurredAtEpochMs: time2, toPlacementNodeId: "room" };
    const result = await inventory.stock.transferByPolicy(movement);
    expect(result.event.unwitnessedStockMovements).toBeUndefined();
    expect(result.event.stockEffects.filter(({ position }) => position.placementNodeId === "store")
      .map(({ position, measurementsDelta }) => [position.lotId, measurementsDelta.primary.quantity]))
      .toEqual(expected.map(([lot, moved]) => [lot, parseQuantity(`-${moved}`, "kg")]));
    expect(await inventory.stock.transferByPolicy(movement)).toEqual({ ...result, replayed: true });
  });

  it("skips an incompatible measured prefix when recording the largest fine-scale partial pick", async () => {
    const { item, inventory } = threeAxisPickingFixture(false, InventoryDeficitPolicy.Record);
    /** Independently measured amount for a picked lot. */
    const amount = (mass: string, volume: string, length: string, width: string) => measuredStockAmount(mass, "kg", [
      { axisId: "volume", value: volume, unit: "L" }, { axisId: "length", value: length, unit: "m" },
      { axisId: "width", value: width, unit: "m" },
    ]);
    const stock = [
      ["dry-first", stockAmount("1.216194", "kg")], ["m1", amount("0.9", "0.75", "0.75", "0.5")],
      ["m2", amount("0.9", "0.25", "0", "0.25")], ["m3", amount("0.2", "0.25", "0.5", "0.25")],
      ["m4", amount("0.8", "0.75", "0.5", "0.25")], ["m5", stockAmount("2.362503", "kg")],
      ["m6", amount("0.6", "0.75", "0.5", "0.25")],
    ] as const;
    for (const [index, [lotId, received]] of stock.entries()) {
      await inventory.stock.receive({ operationId: `receive-prefix-${index}`, occurredAtEpochMs: time0 + index,
        to: { itemId: item.itemId, placementNodeId: "store", lotId }, amount: received });
    }
    const result = await inventory.stock.transferByPolicy({
      operationId: "move-partial-prefix", occurredAtEpochMs: time2, toPlacementNodeId: "room",
      selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: amount("4.002823", "1", "0.5", "0.625"),
    });
    expect(result.event.stockEffects.filter(({ position }) => position.placementNodeId === "store" && position.lotId !== undefined)
      .map(({ position, measurementsDelta }) => [position.lotId, measurementsDelta.primary.quantity]))
      .toEqual([["dry-first", parseQuantity("-1.216194", "kg")], ["m2", parseQuantity("-0.900000", "kg")],
        ["m3", parseQuantity("-0.200000", "kg")], ["m5", parseQuantity("-1.686628", "kg")]]);
    expect(result.event.unwitnessedStockMovements?.[0]?.measurements.primary.quantity).toEqual(parseQuantity("0.000001", "kg"));
  });

  it.each([false, true])("jumps to a fitting whole-measured suffix in a partial FEFO pick (canonical: %s)", async (canonical) => {
    const { item, inventory } = threeAxisPickingFixture(canonical, InventoryDeficitPolicy.Record);
    /** Independently measured amount for a picked lot. */
    const amount = (mass: string, volume: string, length: string, width: string) => measuredStockAmount(mass, "kg", [
      { axisId: "volume", value: volume, unit: "L" }, { axisId: "length", value: length, unit: "m" },
      { axisId: "width", value: width, unit: "m" },
    ]);
    const stock = [
      ["dry-0", stockAmount("2.107840", "kg"), 1], ["m1", amount("0.1", "1", "0.75", "0.5"), 2],
      ["m2", amount("0.8", "1", "0", "0"), 3], ["m3", amount("0.4", "0", "1", "0.5"), 1],
      ["m4", amount("0.8", "0.25", "0.25", "0.75"), 2], ["m5", amount("0.5", "1", "0.5", "1"), 3],
      ["dry-6", stockAmount("0.866677", "kg"), 1], ["m7", amount("0.1", "1", "0", "0.5"), 2],
    ] as const;
    for (const [index, [lotId, received, expiryOffset]] of stock.entries()) {
      await inventory.stock.receive({ operationId: `receive-fefo-suffix-${index}`, occurredAtEpochMs: time0 + index,
        to: { itemId: item.itemId, placementNodeId: "store", lotId }, amount: received,
        lot: { expiresAtEpochMs: time3 + expiryOffset } });
    }
    const result = await inventory.stock.transferByPolicy({
      operationId: "move-partial-fefo-suffix", occurredAtEpochMs: time2, toPlacementNodeId: "room",
      selector: { itemId: item.itemId, placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fefo,
      amount: amount("3.672867", "2", "0.75", "0.625"),
    });
    expect(result.event.stockEffects.filter(({ position }) => position.placementNodeId === "store" && position.lotId !== undefined)
      .map(({ position, measurementsDelta }) => [position.lotId, measurementsDelta.primary.quantity]))
      .toEqual([["dry-0", parseQuantity("-2.107840", "kg")], ["dry-6", parseQuantity("-0.765026", "kg")],
        ["m2", parseQuantity("-0.800000", "kg")]]);
    expect(result.event.unwitnessedStockMovements?.[0]?.measurements.primary.quantity).toEqual(parseQuantity("0.000001", "kg"));
  });

  it.each([true, false])("records a measured report with an unstorable trial (later witness: %s)", async (hasLaterWitness) => {
    const inventory = createTestInventory(undefined, measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
    const fractional = { lotId: "fractional", pieces: "1.9", weight: "1", occurredAtEpochMs: time1 };
    const lots = hasLaterWitness
      ? [
          { lotId: "heavy", pieces: "1.1", weight: "40", occurredAtEpochMs: time0 },
          fractional,
          { lotId: "whole", pieces: "1.0", weight: "1", occurredAtEpochMs: time2 },
        ]
      : [fractional];
    for (const { lotId, pieces, weight, occurredAtEpochMs } of lots) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}-measured`, occurredAtEpochMs,
        to: { itemId: "measured", placementNodeId: "store", lotId },
        amount: measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]),
      });
    }
    const result = await inventory.stock.transferByPolicy({
      operationId: "record-later-witness-with-safe-remainder", occurredAtEpochMs: time3,
      toPlacementNodeId: "destination",
      selector: { itemId: "measured", placementNodeIds: ["store"] }, method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount(String(Number.MAX_SAFE_INTEGER), "piece", [{ axisId: "weight", value: "3", unit: "kg" }]),
    });
    const knownArrivals = result.event.stockEffects.filter((effect) =>
      effect.position.placementNodeId === "destination" && effect.position.lotId !== undefined
    );
    expect(knownArrivals.map((effect) => effect.position.lotId)).toEqual(hasLaterWitness ? ["whole"] : []);
    expect(result.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity(String(Number.MAX_SAFE_INTEGER - (hasLaterWitness ? 1 : 0)), "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity(hasLaterWitness ? "2" : "3", "kg") }],
      },
    }]);
  });

  it.each([
    { verb: "transfer", held: true },
    { verb: "scrap", held: true },
    { verb: "transfer", held: false },
  ])("chooses a witness that matches every reported axis for $verb (held: $held)", async ({ verb, held }) => {
    const inventory = createTestInventory(undefined, measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record);
    /** Exact source bin for both potential witnesses. */
    const selection = { itemId: "measured", placementNodeIds: ["store"] };
    const reported = measuredStockAmount("4", "piece", [{ axisId: "weight", value: "5", unit: "kg" }]);
    await inventory.stock.receive({
      operationId: "receive-light-witness", occurredAtEpochMs: time0,
      to: { itemId: "measured", placementNodeId: "store", lotId: "light" },
      amount: measuredStockAmount("4", "piece", [{ axisId: "weight", value: "3", unit: "kg" }]),
    });
    await inventory.stock.receive({
      operationId: "receive-exact-witness", occurredAtEpochMs: time1,
      to: { itemId: "measured", placementNodeId: "store", lotId: "exact" }, amount: reported,
    });
    if (held) {
      const exactScope = { ...selection, lotIds: ["exact"] };
      const [exact] = await inventory.read.positions(exactScope);
      if (exact === undefined) throw new Error("Missing exact measured witness.");
      const requested = parseQuantity("4", "piece");
      await inventory.reservations.reserve({
        operationId: "reserve-exact-witness", reservationId: "hold-exact", itemRevisionId: "measured-v1",
        selector: exactScope, requested, createdAtEpochMs: time1,
      });
      await inventory.reservations.allocate({
        operationId: "allocate-exact-witness", reservationId: "hold-exact", occurredAtEpochMs: time1,
        allocations: [{ position: exact.key, quantity: requested }],
      });
    }
    const command = {
      operationId: "record-exact-witness", occurredAtEpochMs: time2, selector: selection,
      method: InventoryAllocationMethod.Fifo, amount: reported,
    };
    const result = verb === "transfer"
      ? await inventory.stock.transferByPolicy({ ...command, toPlacementNodeId: "destination" })
      : await inventory.stock.scrapByPolicy({ ...command, reason: "Measured physical destruction" });
    expect(result.event.unwitnessedStockMovements).toBeUndefined();
    expect(await inventory.read.positions(selection)).toMatchObject([{ key: { lotId: "light" } }]);
    if (held) {
      expect((await inventory.read.reservationFeasibility(time2)).groups).toMatchObject([
        { reservationIds: ["hold-exact"], shortage: parseQuantity("4", "piece") },
      ]);
    }
  });

  it("excludes placed deficits from a preview for explicitly unplaced stock", async () => {
    const inventory = createTestInventory(undefined, undefined, undefined, InventoryDeficitPolicy.Record);
    await inventory.stock.issue({
      operationId: "placed-shortage", occurredAtEpochMs: time1, from: loosePosition("store"),
      amount: stockAmount("2", "piece"),
    });
    const request = {
      method: InventoryAllocationMethod.Fifo, amount: stockAmount("1", "piece"), atEpochMs: time2,
    };
    const unplaced = await inventory.read.planAllocation({
      ...request,
      selector: { itemId: "item-a", placement: { kind: InventoryOptionalIdentityConstraintKind.Absent } },
    });
    expect(unplaced.recordedDeficit.amountMinor).toBe(0);
    const unrestricted = await inventory.read.planAllocation({ ...request, selector: { itemId: "item-a" } });
    expect(unrestricted.recordedDeficit.amountMinor).toBe(2);
  });

  it("reports only the deficit of the selected whereabouts cohort or state", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
    const amount = stockAmount("1", "piece");
    for (const bin of ["detached-source", "missing-source"]) {
      await inventory.stock.receive({ operationId: `receive-${bin}`, occurredAtEpochMs: time0, to: loosePosition(bin), amount });
      await inventory.stock.detach({ operationId: `detach-${bin}`, occurredAtEpochMs: time1, from: loosePosition(bin), amount });
    }
    const detachedRows = await inventory.read.positions({ itemId: "item-a" });
    const detached = detachedRows.find((row) => row.key.lastPlacementNodeId === "detached-source");
    const beforeMissing = detachedRows.find((row) => row.key.lastPlacementNodeId === "missing-source");
    if (detached?.key.whereaboutsId === undefined || beforeMissing?.key.whereaboutsId === undefined) {
      throw new Error("Expected both detached cohorts.");
    }
    await inventory.stock.markMissing({ operationId: "mark-other-cohort-missing", occurredAtEpochMs: time1, from: beforeMissing.key, amount });
    const [missing] = await inventory.read.positions({
      itemId: "item-a", whereaboutsStates: [InventoryStockWhereaboutsState.Missing],
    });
    if (missing === undefined) throw new Error("Expected the missing cohort.");
    await inventory.stock.issue({ operationId: "detached-deficit", occurredAtEpochMs: time2, from: detached.key, amount: stockAmount("3", "piece") });
    await inventory.stock.issue({ operationId: "missing-deficit", occurredAtEpochMs: time2, from: missing.key, amount: stockAmount("6", "piece") });
    const world = await inventory.read.world();
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
    const request = { method: InventoryAllocationMethod.Fifo, amount, atEpochMs: time2 };
    for (const { selector, deficit } of [
      { selector: { itemId: "item-a", whereaboutsIds: [detached.key.whereaboutsId] }, deficit: 2 },
      { selector: { itemId: "item-a", whereaboutsStates: [InventoryStockWhereaboutsState.Missing] }, deficit: 5 },
      { selector: { itemId: "item-a" }, deficit: 7 },
    ]) {
      const native = await inventory.read.planAllocation({ ...request, selector });
      expect(native).toEqual(planInventoryAllocation({ ...request, selector, catalog, world }));
      const expected = parseQuantity(String(deficit), "piece");
      expect(native.recordedDeficit).toEqual(expected);
      expect(native.uncoveredDeficit).toEqual(expected);
    }
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("selects stock using the requested reservation time", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await receiveKnownLots(inventory);
    await inventory.reservations.reserve({
      operationId: "reserve-at-preview-time", reservationId: "preview-hold", itemRevisionId: "item-a-v2",
      selector: { ...selector, lotIds: ["old"] }, requested: parseQuantity("2", "piece"), createdAtEpochMs: time2,
    });
    await inventory.reservations.allocateByPolicy({
      operationId: "allocate-at-preview-time", reservationId: "preview-hold",
      occurredAtEpochMs: time2, method: InventoryAllocationMethod.Fifo,
    });
    const request = {
      selector, method: InventoryAllocationMethod.Fifo, atEpochMs: time2,
      reservationAtEpochMs: time2, amount: stockAmount("1", "piece"),
    };
    const beforeHold = await inventory.read.planAllocation({ ...request, reservationAtEpochMs: time1 });
    const atHold = await inventory.read.planAllocation(request);
    expect(beforeHold.lines).toMatchObject([{ position: { lotId: "old" }, allocatedPrimary: parseQuantity("1", "piece") }]);
    expect(atHold.lines).toMatchObject([{ position: { lotId: "young" }, allocatedPrimary: parseQuantity("1", "piece") }]);
  });

  it.each(["0", "1"])("treats an absent optional axis as zero for a report of %s kg", async (weight) => {
    const base = measuredItemCatalog("pieces").activeItem("measured");
    const item = defineInventoryItem({
      ...base,
      independentAxes: base.independentAxes.map((axis) => ({ ...axis, requirement: InventoryMeasurementRequirement.Optional })),
    });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { measured: item.revisionId } });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    const from = { itemId: item.itemId, placementNodeId: "store" };
    await inventory.stock.receive({
      operationId: "receive-without-optional-weight", occurredAtEpochMs: time0,
      to: from, amount: stockAmount("1", "piece"),
    });
    const command = {
      operationId: "move-with-optional-weight", occurredAtEpochMs: time2, from, toPlacementNodeId: "destination",
      amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: weight, unit: "kg" }]),
    };
    if (weight === "0") {
      const moved = await inventory.stock.transfer(command);
      expect(moved.event.unwitnessedStockMovements).toBeUndefined();
      expect(moved.event.positiveLayerProvenanceTransfers).toHaveLength(1);
      expect(moved.event.stockEffects.map((effect) => effect.measurementsDelta.primary.quantity))
        .toEqual([parseQuantity("1", "piece"), parseQuantity("-1", "piece")]);
      expect(await inventory.stock.transfer(command)).toEqual({ ...moved, replayed: true });
    } else {
      const before = await inventory.read.world();
      await expect(inventory.stock.transfer(command)).rejects.toThrow("cannot partition independent measurements");
      expect(await inventory.read.world()).toEqual(before);
    }
  });

  it.each(["1", "2"])("keeps effect metadata only when it describes all %s transferred pieces", async (reported) => {
    const inventory = createTestInventory(undefined, undefined, undefined, InventoryDeficitPolicy.Record);
    const from = loosePosition("store");
    await inventory.stock.receive({
      operationId: "receive-without-lot", occurredAtEpochMs: time0,
      to: from, amount: stockAmount("1", "piece"),
    });
    const metadata = { receipt: "witnessed-receipt" };
    const command = {
      operationId: "move-with-effect-metadata", occurredAtEpochMs: time2,
      lines: [{ from, toPlacementNodeId: "destination", amount: stockAmount(reported, "piece"), metadata }],
    };
    const result = await inventory.stock.transferMany(command);
    const effectMetadata = reported === "1" ? metadata : undefined;
    expect(result.event.stockEffects.map((effect) => effect.metadata)).toEqual([effectMetadata, effectMetadata]);
    expect(result.event.positiveLayerProvenanceTransfers).toHaveLength(1);
    expect(result.event.unwitnessedStockMovements?.map((portion) => portion.measurements.primary.quantity))
      .toEqual(reported === "1" ? undefined : [parseQuantity("1", "piece")]);
    expect(await inventory.stock.transferMany(command)).toEqual({ ...result, replayed: true });
  });

  it("preserves explicit zero measurements on witnessed routes in a mixed transfer", async () => {
    const base = measuredItemCatalog("pieces").activeItem("measured");
    const item = defineInventoryItem({
      ...base,
      independentAxes: base.independentAxes.map((axis) => ({ ...axis, requirement: InventoryMeasurementRequirement.Optional })),
    });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { measured: item.revisionId } });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    const from = { itemId: item.itemId, placementNodeId: "store" };
    const one = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "mixed-zero-receive", occurredAtEpochMs: time0, to: from, amount: one });
    const command = {
      operationId: "mixed-zero-transfer", occurredAtEpochMs: time2,
      lines: [
        { from, toPlacementNodeId: "destination",
          amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: "0", unit: "kg" }]) },
        { from: { ...from, placementNodeId: "other" }, toPlacementNodeId: "other-destination", amount: one },
      ],
    };
    const moved = await inventory.stock.transferMany(command);
    expect(moved.event.unwitnessedStockMovements).toMatchObject([{
      from: { placementNodeId: "other" }, to: { placementNodeId: "other-destination" },
    }]);
    const witnessed = moved.event.stockEffects.filter((effect) =>
      effect.position.placementNodeId === "store" || effect.position.placementNodeId === "destination"
    );
    const zeroWeight = [{ axisId: "weight", quantity: parseQuantity("0", "kg") }];
    expect(witnessed).toMatchObject([
      { position: { placementNodeId: "destination" }, evidence: { transactedMeasurements: { independent: zeroWeight } } },
      { position: { placementNodeId: "store" }, evidence: { transactedMeasurements: { independent: zeroWeight } } },
    ]);
    expect(await inventory.stock.transferMany(command)).toEqual({ ...moved, replayed: true });
  });

  it.each([
    { packaged: false, reportedZero: true, policy: false },
    { packaged: true, reportedZero: true, policy: false },
    { packaged: false, reportedZero: false, policy: false },
    { packaged: true, reportedZero: false, policy: false },
    { packaged: false, reportedZero: true, policy: true },
    { packaged: true, reportedZero: true, policy: true },
  ].flatMap((fixture) => [false, true].map((canonical) => ({ ...fixture, canonical }))))("keeps witness and remainder axes separate ($packaged packaged, $reportedZero reported zero, $policy policy, $canonical canonical)", async ({
    packaged, reportedZero, policy, canonical,
  }) => {
    const base = measuredItemCatalog("pieces").activeItem("measured");
    const item = defineInventoryItem({
      ...base,
      independentAxes: base.independentAxes.map((axis) => ({ ...axis, requirement: InventoryMeasurementRequirement.Optional })),
    });
    const packageId = "measured-box";
    const catalog = defineInventoryCatalog({
      itemRevisions: [item], activeItemRevisionIds: { measured: item.revisionId },
      packagingRevisions: [{
        revisionId: packageId, itemId: item.itemId, itemRevisionId: item.revisionId, packageUnit: unitCode("box"),
        fixedContents: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
      }],
    });
    const inventory = createTestInventory(policyPickingStorage(canonical), catalog, undefined, InventoryDeficitPolicy.Record);
    const from = { itemId: item.itemId, placementNodeId: "store", lotId: "witnessed" };
    const weight = [{ axisId: "weight", value: "0", unit: "kg" }];
    const received = reportedZero ? [] : weight;
    const reported = reportedZero ? weight : [];
    await inventory.stock.receive({
      operationId: "receive-remainder-axis", occurredAtEpochMs: time0, to: from,
      amount: packaged ? packageAmount(1, packageId, received) : measuredStockAmount("1", "piece", received),
    });
    const command = {
      operationId: "move-remainder-axis", occurredAtEpochMs: time2, from, toPlacementNodeId: "destination",
      amount: packaged ? packageAmount(2, packageId, reported) : measuredStockAmount("2", "piece", reported),
    };
    /** Commit or replay the same transfer using the selected public entry point. */
    const transfer = () => policy
      ? inventory.stock.transferByPolicy({
          operationId: command.operationId, occurredAtEpochMs: command.occurredAtEpochMs,
          amount: command.amount, toPlacementNodeId: command.toPlacementNodeId,
          method: InventoryAllocationMethod.Fifo,
          selector: inventoryStockSelector(item.itemId, { placementNodeIds: ["store"] }),
        })
      : inventory.stock.transfer(command);
    const moved = await transfer();
    expect(moved.event.unwitnessedStockMovements).toMatchObject([{
      measurements: {
        primary: { quantity: parseQuantity("1", "piece") },
        independent: reportedZero ? [{ axisId: "weight", quantity: parseQuantity("0", "kg") }] : [],
      },
    }]);
    const witness = moved.event.stockEffects.filter(({ position }) => position.lotId === "witnessed");
    const witnessAxes = reportedZero ? [] : [{ axisId: "weight", quantity: parseQuantity("0", "kg") }];
    expect(witness).toMatchObject([
      { position: { placementNodeId: "destination" }, evidence: { transactedMeasurements: { independent: witnessAxes } } },
      { position: { placementNodeId: "store" }, evidence: { transactedMeasurements: { independent: witnessAxes } } },
    ]);
    expect(await transfer()).toEqual({ ...moved, replayed: true });
  });

  it.each(["exact transfer", "policy transfer", "policy scrap"])(
    "settles an unlabelled remainder against one signed row for %s",
    async (verb) => {
      for (const storage of [createInMemoryInventoryDurableStorage(), createInMemoryInventoryDurableStorage({ failpoint: () => undefined })]) {
        const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
        await receiveKnownLots(inventory);
        await inventory.stock.receive({
          operationId: "receive-unlabelled", occurredAtEpochMs: time1,
          to: loosePosition("store"), amount: stockAmount("5", "piece"),
        });
        const command = {
          operationId: "reported-with-unlabelled", occurredAtEpochMs: time2, amount: stockAmount("4", "piece"),
        };
        const policy = {
          ...command, method: InventoryAllocationMethod.Fifo,
          selector: inventoryStockSelector("item-a", { placementNodeIds: ["store"], lotIds: ["old"] }),
        };
        const result = verb === "exact transfer" ? await inventory.stock.transfer({
          ...command, from: loosePosition("store", { lotId: "old" }), toPlacementNodeId: "destination",
        }) : verb === "policy transfer" ? await inventory.stock.transferByPolicy({
          ...policy, toPlacementNodeId: "destination",
        }) : await inventory.stock.scrapByPolicy({ ...policy, reason: "Destroyed stock" });
        expect(result.event.unwitnessedStockMovements).toHaveLength(1);
        const portion = result.event.unwitnessedStockMovements?.[0];
        expect(portion?.measurements.primary.quantity).toEqual(parseQuantity("2", "piece"));
        expect(portion?.from.lotId).toBeUndefined();
        const source = await inventory.read.positions(selector);
        expect(source.map((row) => [row.key.lotId, row.measurements.primary.quantity])).toEqual([
          ["young", parseQuantity("2", "piece")], [undefined, parseQuantity("3", "piece")],
        ]);
        if (verb !== "policy scrap") {
          expect(portion?.to).toMatchObject({ placementNodeId: "destination" });
          expect(portion?.to?.lotId).toBeUndefined();
          const arrival = await inventory.read.planAllocation({
            selector: inventoryStockSelector("item-a", { placementNodeIds: ["destination"] }),
            amount: stockAmount("4", "piece"), method: InventoryAllocationMethod.Fifo, atEpochMs: time3,
          });
          expect(arrival.lines.map((line) => [line.position.lotId, line.allocatedPrimary, line.layerStartedAtEpochMs])).toEqual([
            ["old", parseQuantity("2", "piece"), time0], [undefined, parseQuantity("2", "piece"), time2],
          ]);
        } else {
          expect(result.event.reason).toBe("Destroyed stock");
          expect(portion?.to).toBeUndefined();
        }
      }
    }
  );

  it.each([false, true])("uses semantic precision for measured issue and transfer witnesses (canonical: %s)", async (canonical) => {
    const catalog = measuredItemCatalog("pieces", InventoryMeasurementRequirement.Optional);
    const from = { itemId: "measured", placementNodeId: "store", lotId: "witnessed" };
    for (const verb of ["issue", "transfer"] as const) {
      for (const [received, requested, witnessed, remainder] of [
        ["2", "2", "1", "1"],
        ["2.000", "2.000", "1", "1"],
        ["2.125", "2.000", "1.999", "0.001"],
      ] as const) {
        const inventory = createTestInventory(policyPickingStorage(canonical), catalog, undefined, InventoryDeficitPolicy.Record);
        await inventory.stock.receive({
          operationId: "receive-witness", occurredAtEpochMs: time0, to: from, amount: stockAmount(received, "piece"),
        });
        const command = {
          operationId: "reported-movement", occurredAtEpochMs: time1,
          selector: { itemId: from.itemId, placementNodeIds: ["store"] },
          amount: measuredStockAmount(requested, "piece", [{ axisId: "weight", value: "1", unit: "kg" }]),
          method: InventoryAllocationMethod.Fifo,
        };
        const result = verb === "issue" ? await inventory.stock.issueByPolicy(command) :
          await inventory.stock.transferByPolicy({ ...command, toPlacementNodeId: "destination" });
        const debit = result.event.stockEffects.find(
          /** Inspect the known source separately from the unwitnessed posting. */
          ({ position }) => position.lotId === from.lotId && position.placementNodeId === from.placementNodeId
        );
        if (debit === undefined) throw new Error("Expected a witnessed debit.");
        expect(compareQuantity(debit.measurementsDelta.primary.quantity, parseQuantity(`-${witnessed}`, "piece"))).toBe(0);
        const missing = verb === "transfer" ? result.event.unwitnessedStockMovements?.[0]?.measurements :
          result.event.stockEffects.find(
            /** The other issue posting carries the unsupported remainder. */
            (effect) => effect !== debit
          )?.measurementsDelta;
        if (missing === undefined) throw new Error("Expected a measured remainder.");
        const sign = verb === "issue" ? "-" : "";
        expect(missing.independent).toEqual([{ axisId: "weight", quantity: parseQuantity(`${sign}1`, "kg") }]);
        expect(compareQuantity(missing.primary.quantity, parseQuantity(`${sign}${remainder}`, "piece"))).toBe(0);
      }
    }
  });

  it("keeps whole package counts when a witnessed and unwitnessed posting share an exact row", async () => {
    const inventory = createTestInventory(undefined, undefined, undefined, InventoryDeficitPolicy.Record);
    const packageId = "item-a-box-24-v1";
    await inventory.stock.receive({
      operationId: "unlabelled-packages", occurredAtEpochMs: time0,
      to: loosePosition("store"), amount: packageAmount(1, packageId),
    });
    const result = await inventory.stock.transfer({
      operationId: "reported-packages", occurredAtEpochMs: time2,
      from: loosePosition("store"), toPlacementNodeId: "destination",
      amount: packageAmount(2, packageId),
    });
    expect(result.event.unwitnessedStockMovements).toMatchObject([{
      from: { packagingRevisionId: packageId }, to: { packagingRevisionId: packageId },
      measurements: { primary: { quantity: parseQuantity("24", "piece") } },
    }]);
    expect(result.event.stockEffects).toMatchObject([
      { position: { placementNodeId: "destination" }, evidence: { packageCount: "2" } },
      { position: { placementNodeId: "store" }, evidence: { packageCount: "2" } },
    ]);
    expect(await inventory.read.positions(selector)).toMatchObject([{
      key: { packagingRevisionId: packageId },
      measurements: { primary: { quantity: parseQuantity("-24", "piece") } },
    }]);
  });

  it("requires an explicit shortfall package to match the reported amount", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
    const amount = packageAmount(1, "item-a-box-24-v1");
    const command = {
      operationId: "report-packaged-shortage", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector, method: InventoryAllocationMethod.Fifo, amount,
    };
    const before = storage.readSegmentedStockHead();
    await expect(inventory.stock.transferByPolicy({
      ...command, deficitPosition: loosePosition("store", { packagingRevisionId: "item-a-box-20-v1" }),
    })).rejects.toThrow("deficit position packaging revision differs");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    const result = await inventory.stock.transferByPolicy({
      ...command, deficitPosition: loosePosition("store", { packagingRevisionId: "item-a-box-24-v1" }),
    });
    expect(result.event.unwitnessedStockMovements).toMatchObject([
      { from: { packagingRevisionId: "item-a-box-24-v1" }, to: { packagingRevisionId: "item-a-box-24-v1" } },
    ]);
  });

  it("preserves FIFO evidence for the unlabelled balance after a prior batch request", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
    await receiveKnownLots(inventory);
    await inventory.stock.receive({
      operationId: "receive-unlabelled", occurredAtEpochMs: time1,
      to: loosePosition("store"), amount: stockAmount("5", "piece"),
    });
    const command = {
      operationId: "batch-debits-and-picks", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      requests: [
        {
          requestId: "report-old", method: InventoryAllocationMethod.Fifo, amount: stockAmount("4", "piece"),
          selector: inventoryStockSelector("item-a", { placementNodeIds: ["store"], lotIds: ["old"] }),
        },
        {
          requestId: "pick-unlabelled", method: InventoryAllocationMethod.Fifo, amount: stockAmount("4", "piece"),
          selector: inventoryStockSelector("item-a", { placementNodeIds: ["store"], lot: { kind: InventoryOptionalIdentityConstraintKind.Absent } }),
        },
      ],
    };
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
    const result = await inventory.stock.transferManyByPolicy(command);
    expect(result.allocations).toMatchObject([
      { requestId: "report-old", deficit: { primary: parseQuantity("2", "piece") } },
      {
        requestId: "pick-unlabelled",
        lines: [{ allocatedPrimary: parseQuantity("3", "piece"), layerStartedAtEpochMs: time1 }],
        deficit: { primary: parseQuantity("1", "piece") },
      },
    ]);
    const replay = await inventory.stock.transferManyByPolicy(command);
    expect(replay.event).toEqual(result.event);
    expect(replay.allocations).toEqual(result.allocations);
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("rejects a placed policy shortfall when the selector requires missing stock", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
    const before = storage.readSegmentedStockHead();
    await expect(inventory.stock.transferByPolicy({
      operationId: "missing-stock-shortfall", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      selector: { ...selector, whereaboutsStates: [InventoryStockWhereaboutsState.Missing] },
      method: InventoryAllocationMethod.Fifo, amount: stockAmount("1", "piece"),
    })).rejects.toThrow("outside the selected placement scope");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(await inventory.read.positions({ itemId: "item-a" })).toEqual([]);
  });

  it("merges mixed-scale postings and retains the exact witnessed FIFO route", async () => {
    const inventory = createTestInventory(undefined, undefined, undefined, InventoryDeficitPolicy.Record);
    const witnessed = "9007199254740990";
    const total = "9007199254740991";
    await inventory.stock.receive({
      operationId: "mixed-scale-batch-source", occurredAtEpochMs: time0,
      to: loosePosition("store"), amount: stockAmount(witnessed, "piece"),
    });
    const result = await inventory.stock.transferManyByPolicy({
      operationId: "mixed-scale-batch-transfer", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      requests: [
        { requestId: "witnessed", selector, amount: stockAmount(witnessed, "piece"), method: InventoryAllocationMethod.Fifo },
        { requestId: "unwitnessed", selector, amount: stockAmount("1.0", "piece"), method: InventoryAllocationMethod.Fifo },
      ],
    });
    expect(result.event.unwitnessedStockMovements).toMatchObject([
      { measurements: { primary: { quantity: parseQuantity("1.0", "piece") } } },
    ]);
    expect(result.event.positiveLayerProvenanceTransfers).toMatchObject([
      { from: { placementNodeId: "store" }, to: { placementNodeId: "destination" } },
    ]);
    expect(result.event.stockEffects.map((effect) => effect.evidence?.transactedMeasurements?.primary.quantity))
      .toEqual([parseQuantity(total, "piece"), parseQuantity(total, "piece")]);
    expect((await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["destination"] }))[0]
      ?.measurements.primary.quantity).toEqual(parseQuantity(total, "piece"));
  });

  it("combines repeated witnessed picks and an unwitnessed fraction before storing the route", async () => {
    const inventory = createTestInventory(undefined, undefined, undefined, InventoryDeficitPolicy.Record);
    const total = parseQuantity(String(Number.MAX_SAFE_INTEGER), "piece");
    await inventory.stock.receive({
      operationId: "wide-witness-source", occurredAtEpochMs: time0,
      to: loosePosition("store"), amount: stockAmount(String(total.amountMinor), "piece"),
    });
    const result = await inventory.stock.transferManyByPolicy({
      operationId: "wide-witness-batch", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
      requests: [
        { requestId: "whole", selector, amount: stockAmount("9007199254740990", "piece"), method: InventoryAllocationMethod.Fifo },
        { requestId: "fractional", selector, amount: stockAmount("0.9", "piece"), method: InventoryAllocationMethod.Fifo },
        {
          requestId: "missing", amount: stockAmount("0.1", "piece"), method: InventoryAllocationMethod.Fifo,
          selector: { ...selector, lotIds: ["missing"] },
        },
      ],
    });
    expect(result.allocations.map((allocation) => [
      allocation.lines[0]?.allocatedPrimary, allocation.deficit?.primary,
    ])).toEqual([
      [parseQuantity("9007199254740990", "piece"), undefined],
      [parseQuantity("0.9", "piece"), undefined],
      [undefined, parseQuantity("0.1", "piece")],
    ]);
    expect(result.event.unwitnessedStockMovements).toHaveLength(1);
    expect(result.event.positiveLayerProvenanceTransfers).toHaveLength(1);
    expect(result.event.stockEffects.map((effect) => effect.evidence?.transactedMeasurements.primary.quantity))
      .toEqual([total, total]);
  });

  it.each([false, true])("selects measured witnesses against the exact source settlement (canonical=%s)", async (canonical) => {
    for (const form of ["transfer", "scrap", "one-request", "shared-revision"] as const) {
      for (const settlementWeight of ["1", "3"]) {
        const backing = createInMemoryInventoryDurableStorage();
        const inventory = createTestInventory(
          canonical ? canonicalForwardingStorage(backing) : backing,
          measuredItemCatalog("pieces"), undefined, InventoryDeficitPolicy.Record
        );
        /** Report count and weight without inferring a measured split. */
        const amount = (pieces: string, weight: string) => measuredStockAmount(
          pieces, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]
        );
        for (const [index, [lotId, pieces, weight]] of ([
          ["L", "2", "2"], ["M", "2", "4"], [undefined, "4", settlementWeight],
        ] as const).entries()) {
          await inventory.stock.receive({
            operationId: `seed-${index}`, occurredAtEpochMs: time0 + index,
            to: { itemId: "measured", placementNodeId: "source", ...(lotId === undefined ? {} : { lotId }) },
            amount: amount(pieces, weight),
          });
        }
        const request = {
          selector: { itemId: "measured", placementNodeIds: ["source"], lotIds: ["L", "M"] },
          amount: amount("5", "5"), method: InventoryAllocationMethod.Fifo,
        };
        const header = { operationId: "move", occurredAtEpochMs: time2, reason: "Record the measured movement." };
        if (form === "shared-revision") await inventory.stock.receive({
          operationId: "other-source", occurredAtEpochMs: time0,
          to: { itemId: "measured", placementNodeId: "other" }, amount: amount("1", "1"),
        });
        const result = form === "scrap"
          ? await inventory.stock.scrapByPolicy({ ...header, ...request })
          : form === "transfer"
            ? await inventory.stock.transferByPolicy({ ...header, ...request, toPlacementNodeId: "destination" })
            : await inventory.stock.transferManyByPolicy({
                ...header, toPlacementNodeId: "destination",
                requests: [
                  { ...request, requestId: "measured" },
                  ...(form === "shared-revision" ? [{
                    requestId: "other", selector: { itemId: "measured", placementNodeIds: ["other"] },
                    amount: amount("1", "1"), method: InventoryAllocationMethod.Fifo,
                  }] : []),
                ],
              });
        const witness = settlementWeight === "1" ? "M" : "L";
        expect(result.event.stockEffects.filter(({ position, measurementsDelta }) =>
          position.placementNodeId === "source" && position.lotId !== undefined &&
          measurementsDelta.primary.quantity.amountMinor < 0
        ).map(({ position }) => position.lotId)).toEqual([witness]);
        expect(await inventory.read.positions({
          itemId: "measured", placementNodeIds: ["source"], lot: { kind: InventoryOptionalIdentityConstraintKind.Absent },
        })).toMatchObject([{
          measurements: {
            primary: { quantity: parseQuantity("1", "piece") },
            independent: [{ quantity: parseQuantity("0", "kg") }],
          },
        }]);
      }
    }
  });

  it.each([false, true])("reselects a measured witness when the combined credit cannot be stored (canonical=%s)", async (canonical) => {
    const item = defineInventoryItem({
      ...defineScalarInventoryItem({ itemId: "part", revisionId: "part-v1", axisId: "pieces", unit: "piece" }),
      independentAxes: [{
        axisId: "weight", unit: unitCode("kg"), role: InventoryMeasurementAxisRole.Independent,
        requirement: InventoryMeasurementRequirement.Required,
      }],
    });
    const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { part: item.revisionId } });
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog, undefined, InventoryDeficitPolicy.Record);
    /** Give each physical movement an exact count and reported weight. */
    const weighed = (pieces: string, weight: string) => measuredStockAmount(pieces, "piece", [{ axisId: "weight", value: weight, unit: "kg" }]);
    const stock = [
      ["store", undefined, "0.1"], ["store", "later", "1.9"],
      ["store", "alternate", "9007199254740989"], ["destination", undefined, "1"],
    ] as const;
    for (const [index, [placementNodeId, lotId, weight]] of stock.entries()) {
      await inventory.stock.receive({
        operationId: `receive-${index}`, occurredAtEpochMs: time0 + index,
        to: { itemId: item.itemId, placementNodeId, ...(lotId === undefined ? {} : { lotId }) }, amount: weighed("1", weight),
      });
    }
    const command = {
      operationId: "move", occurredAtEpochMs: time2, selector: { itemId: item.itemId, placementNodeIds: ["store"] },
      toPlacementNodeId: "destination", method: InventoryAllocationMethod.Fifo, amount: weighed("4", "9007199254740990"),
    };
    const moved = await inventory.stock.transferByPolicy(command);
    expect(moved.event.positiveLayerProvenanceTransfers?.map(({ from, to }) => [from.lotId, to.lotId]))
      .toEqual([["alternate", "alternate"], [undefined, undefined]]);
    expect(moved.event.unwitnessedStockMovements).toMatchObject([{
      measurements: { primary: { quantity: parseQuantity("2", "piece") }, independent: [{ quantity: parseQuantity("0.9", "kg") }] },
    }]);
    expect((await inventory.stock.transferByPolicy(command)).event).toEqual(moved.event);
  });

  it("retains the witnessed leg when the destination balance absorbs it", async () => {
    for (const storage of [createInMemoryInventoryDurableStorage(), createInMemoryInventoryDurableStorage({ failpoint: () => undefined })]) {
      const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
      await receiveKnownLots(inventory);
      const formerBalance = loosePosition("destination", { lotId: "old" });
      await inventory.stock.issue({
        operationId: "unrecorded-destination-receipt", occurredAtEpochMs: time1, from: formerBalance,
        amount: stockAmount("2", "piece"),
      });
      const result = await inventory.stock.transfer({
        operationId: "settle-and-transfer", occurredAtEpochMs: time2,
        from: loosePosition("store", { lotId: "old" }), toPlacementNodeId: "destination", amount: stockAmount("4", "piece"),
      });
      expect(result.event.positiveLayerProvenanceTransfers).toMatchObject([{ from: { lotId: "old" }, to: formerBalance }]);
      const readDestination = inventoryStockSelector("item-a", { placementNodeIds: ["destination"] });
      const arrival = await inventory.read.planAllocation({
        selector: readDestination, amount: stockAmount("2", "piece"), method: InventoryAllocationMethod.Fifo, atEpochMs: time3,
      });
      expect(arrival.lines).toMatchObject([{ allocatedPrimary: { amountMinor: 2 }, layerStartedAtEpochMs: time2 }]);
      expect((await inventory.read.world()).projection.lastRecordSequence).toBe(4);
    }
  });

  it("validates a wide witnessed posting partition without storing it", () => {
    const catalog = createTabletCatalog();
    const draft = createInventoryTransferManyEvent({
      catalog, operationId: "wide-witness", occurredAtEpochMs: time2,
      lines: [{
        from: loosePosition("store"), toPlacementNodeId: "destination",
        amount: stockAmount(String(Number.MAX_SAFE_INTEGER), "piece"),
      }],
    });
    const route = draft.positiveLayerProvenanceTransfers?.[0];
    const posted = draft.stockEffects[0]?.evidence?.transactedMeasurements;
    if (route === undefined || posted === undefined) throw new Error("Expected exact transfer evidence.");
    const fractionalPortion = {
      ...route,
      measurements: { ...posted, primary: { ...posted.primary, quantity: parseQuantity("0.1", "piece") } },
    };
    const retained = defineInventoryEvent({
      catalog, event: { ...draft, unwitnessedStockMovements: [fractionalPortion] },
    });
    expect(retained.stockEffects).toEqual(draft.stockEffects);
    expect(retained.positiveLayerProvenanceTransfers).toEqual([route]);
    expect(retained.unwitnessedStockMovements).toEqual([fractionalPortion]);
    expect(() => defineInventoryEvent({
      catalog, event: { ...draft, unwitnessedStockMovements: [
        fractionalPortion, { ...route, measurements: posted },
      ] },
    })).toThrow("exceeds its signed stock effect");
  });

  it("keeps the witnessed remainder of a mixed transfer in its original owner bucket", () => {
    const catalog = createTabletCatalog();
    const from = loosePosition("source", { ownerId: "owner-x" });
    /** Build each legal posting with the public kernel's exact transfer builder. */
    const transfer = (amount: string, toPlacementNodeId: string) => createInventoryTransferManyEvent({
      catalog, operationId: "mixed-transfer-owner", occurredAtEpochMs: time2,
      lines: [{ from, toPlacementNodeId, amount: stockAmount(amount, "piece") }],
    });
    const draft = transfer("2", "witnessed");
    const debit = draft.stockEffects.find(({ position }) => position.placementNodeId === "source");
    const reported = transfer("1", "reported").stockEffects.find(({ position }) => position.placementNodeId === "reported");
    const witnessed = transfer("1", "witnessed").stockEffects.find(({ position }) => position.placementNodeId === "witnessed");
    if (debit === undefined || reported === undefined || witnessed === undefined) throw new Error("Expected all transfer effects.");
    const unwitnessedStockMovements = [{ from: debit.position, to: reported.position, measurements: reported.measurementsDelta }];
    const valid = {
      ...draft, stockEffects: [debit, reported, witnessed], unwitnessedStockMovements,
      positiveLayerProvenanceTransfers: [{ from: debit.position, to: witnessed.position }],
    };
    expect(defineInventoryEvent({ catalog, event: valid }).unwitnessedStockMovements).toEqual(unwitnessedStockMovements);
    const stolen = { ...witnessed, position: { ...witnessed.position, ownerId: "owner-y" } };
    const invalid = { ...valid, stockEffects: [debit, reported, stolen] };
    expect(() => defineInventoryEvent({
      catalog, event: { ...invalid, positiveLayerProvenanceTransfers: [{ from: debit.position, to: stolen.position }] },
    })).toThrow(/transfer.*preserve.*placement/i);
    expect(() => defineInventoryEvent({
      catalog, event: { ...invalid, positiveLayerProvenanceTransfers: [] },
    })).toThrow(/transfer.*preserve.*placement/i);
  });

  it("records an exact transfer shortage without copying the known lot, age or line cost", async () => {
    for (const canonical of [false, true]) {
      const storage = createInMemoryInventoryDurableStorage(canonical ? { failpoint: () => undefined } : undefined);
      const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
      await receiveKnownLots(inventory);
      const originalSource = await inventory.read.positions(selector);
      const command = {
        operationId: "record-exact-transfer", occurredAtEpochMs: time2,
        lines: [{
          from: loosePosition("store", { lotId: "old" }), toPlacementNodeId: "destination",
          amount: stockAmount("4", "piece"), metadata: { unitCostMinor: 175 },
        }],
      };
      const begin = vi.spyOn(storage, "begin");
      const result = await inventory.stock.transferMany(command);
      const frozenBegin = begin.mock.calls.find(
        /** Read the valid canonical plan originally frozen for this report. */
        ([input]) => input.operationId === command.operationId
      )?.[0];
      begin.mockRestore();
      expect(frozenBegin !== undefined).toBe(canonical);
      const known = result.event.stockEffects.find((effect) => effect.position.lotId === "old" && effect.position.placementNodeId === "destination");
      const unlabelled = result.event.stockEffects.find((effect) => effect.position.lotId === undefined && effect.position.placementNodeId === "destination");
      expect(known).toMatchObject({ metadata: { unitCostMinor: 175 }, measurementsDelta: { primary: { quantity: { amountMinor: 2 } } } });
      expect(unlabelled?.measurementsDelta.primary.quantity.amountMinor).toBe(2);
      expect(unlabelled?.metadata).toBeUndefined();
      expect(result.event.unwitnessedStockMovements).toMatchObject([{
        from: { placementNodeId: "store" }, to: { placementNodeId: "destination" },
        measurements: { primary: { quantity: { amountMinor: 2 } } },
      }]);
      expect(result.event.unwitnessedStockMovements?.[0]?.from.lotId).toBeUndefined();
      const arrival = await inventory.read.planAllocation({
        selector: inventoryStockSelector("item-a", { placementNodeIds: ["destination"] }),
        amount: stockAmount("4", "piece"), method: InventoryAllocationMethod.Fifo, atEpochMs: time3,
      });
      expect(arrival.lines.map((line) => [line.position.lotId, line.allocatedPrimary.amountMinor, line.layerStartedAtEpochMs])).toEqual([
        ["old", 2, time0], [undefined, 2, time2],
      ]);
      const reopened = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
      expect(await reopened.stock.transferMany(command)).toEqual({ ...result, replayed: true });
      await expect(reopened.stock.transferMany({ ...command, reason: "changed" })).rejects.toThrow("changed intent");
      const world = await inventory.read.world();
      const coldStorage = createInMemoryInventoryDurableStorage({ initialWorld: world });
      const cold = createTestInventory(coldStorage, undefined, clockAt(time3), InventoryDeficitPolicy.Record);
      expect((await coldStorage.readOperation(command.operationId))?.receipt).toEqual(result.receipt);
      expect(await coldStorage.complete(command.operationId)).toEqual(result.receipt);
      await expect(coldStorage.complete("unknown-transfer")).rejects.toThrow("Unknown inventory durable operation");
      if (frozenBegin !== undefined) {
        expect(await coldStorage.begin(frozenBegin)).toMatchObject({
          created: false, operation: { receipt: result.receipt },
        });
        await expect(coldStorage.begin({
          ...frozenBegin, intentFingerprint: "changed transfer",
        })).rejects.toThrow("changed intent");
      }
      expect(await cold.stock.transferMany(command)).toEqual({ ...result, replayed: true });
      await expect(cold.stock.transferMany({ ...command, reason: "changed" })).rejects.toThrow("changed intent");
      expect(coldStorage.readSegmentedStockHead().worldRevision).toBe(world.revision);
      expect(await cold.read.positions({ itemId: "item-a", placementNodeIds: ["destination"] })).toEqual(
        await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["destination"] })
      );
      await reopened.stock.correct({
        operationId: "omit-unwitnessed-transfer", occurredAtEpochMs: time3,
        correctsEventId: result.event.eventId, reason: "Report withdrawn",
        replaceWith: (plans) => plans.omit(),
      });
      expect(await reopened.read.positions({ itemId: "item-a", placementNodeIds: ["destination"] })).toEqual([]);
      expect(await reopened.read.positions(selector)).toEqual(originalSource);
      expect((await storage.readOperation(command.operationId))?.state).toBe("completed");
    }
  });

  it.each([false, true])("retains reservation and count receipt identities on their physical events (canonical=%s)", async (canonical) => {
    for (const family of ["consume", "count"] as const) {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const source = loosePosition("source");
      const selector = { itemId: "item-a", placementNodeIds: ["source"] };
      await inventory.stock.receive({
        operationId: "seed", occurredAtEpochMs: time0, to: source, amount: stockAmount("2", "piece"),
      });
      if (family === "consume") {
        await inventory.reservations.reserve({
          operationId: "reserve", reservationId: "book", itemRevisionId: "item-a-v2", selector,
          requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
        });
        await inventory.reservations.allocateByPolicy({
          operationId: "allocate", reservationId: "book", occurredAtEpochMs: time1, method: InventoryAllocationMethod.Fifo,
        });
      } else {
        await inventory.counts.start({ operationId: "start", countId: "book", startedAtEpochMs: time1, selector });
        await inventory.counts.observe({
          operationId: "observe", countId: "book", observedAtEpochMs: time1,
          observations: [{
            position: { ...source, itemRevisionId: "item-a-v2" },
            measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
          }],
        });
      }
      /** Replay an event-backed lifecycle command after its original book state has been published. */
      const invoke = (target: ReturnType<typeof createTestInventory>) => family === "consume"
        ? target.reservations.consumeAllocated({ operationId: "book-event", reservationId: "book", occurredAtEpochMs: time2 })
        : target.counts.reconcile({ operationId: "book-event", countId: "book", completedAtEpochMs: time2 });
      const result = await invoke(inventory);
      expect(result.event).toBeDefined();
      expect(result.receipt).toMatchObject(family === "consume" ? { reservationId: "book" } : { countId: "book" });
      await inventory.stock.receive({
        operationId: "later", occurredAtEpochMs: time3, to: loosePosition("unrelated"), amount: stockAmount("1", "piece"),
      });
      const world = await inventory.read.world();
      const cold = createInMemoryInventoryDurableStorage({ initialWorld: world });
      const reopened = createTestInventory(canonical ? canonicalForwardingStorage(cold) : cold);
      expect((await cold.readOperation("book-event"))?.receipt).toEqual(result.receipt);
      expect(await invoke(reopened)).toEqual({ ...result, replayed: true });
      expect(await reopened.read.world()).toEqual(world);
    }
  });

  it.each([false, true])("replays scoped movement receipts after a published-world reopen (canonical=%s)", async (canonical) => {
    for (const form of ["issue", "transfer", "batch-issue", "batch-transfer", "scrap", "contents",
      "exact-receive", "exact-issue", "exact-transfer", "exact-batch-issue", "exact-batch-transfer", "exact-scrap", "placement"] as const) {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing);
      const source = loosePosition("source");
      const amount = stockAmount("1", "piece");
      const scope = { itemId: "item-a", placementNodeIds: ["source"] };
      const metadata = { inventoryOnceMovementReplay: { intentFingerprint: "application", worldRevision: 999 } };
      const seed = await inventory.stock.receive({
        operationId: "seed", occurredAtEpochMs: time0, to: source, amount: stockAmount("2", "piece"),
      });
      const correction = await inventory.stock.correct({
        operationId: "application-correction", occurredAtEpochMs: time0, correctsEventId: seed.event.eventId,
        reason: "Correct the measured receipt count.", metadata,
        /** The corrected physical count remains independent of application JSON. */
        replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0, to: source, amount }),
      });
      expect(correction.event.metadata).toMatchObject(metadata);
      if (form === "contents") {
        await inventory.placement.move({ operationId: "child", occurredAtEpochMs: time0, nodeId: "child", into: "source" });
      }
      await inventory.counts.start({ operationId: "start", countId: "closed", startedAtEpochMs: time0, selector: scope });
      await inventory.counts.abandon({
        operationId: "abandon", countId: "closed", occurredAtEpochMs: time0, reason: "Finish count work.",
      });
      /** The shared publication path retains each public command's original intent before selection. */
      const move = (target: ReturnType<typeof createTestInventory>, reason = "Record the physical movement.") => {
        const header = { operationId: "move", occurredAtEpochMs: time1, reason, metadata };
        const request = { selector: scope, amount, method: InventoryAllocationMethod.Fifo };
        if (form === "exact-receive") return target.stock.receive({ ...header, to: source, amount });
        if (form === "exact-issue") return target.stock.issue({ ...header, from: source, amount });
        if (form === "exact-transfer") return target.stock.transfer({ ...header, from: source, amount, toPlacementNodeId: "destination" });
        if (form === "exact-batch-issue") return target.stock.issueMany({ ...header, lines: [{ from: source, amount }] });
        if (form === "exact-batch-transfer") return target.stock.transferMany({
          ...header, lines: [{ from: source, amount, toPlacementNodeId: "destination" }],
        });
        if (form === "exact-scrap") return target.stock.scrap({ ...header, from: source, amount });
        if (form === "placement") return target.placement.move({ ...header, nodeId: "source", into: "destination" });
        if (form === "issue") return target.stock.issueByPolicy({ ...header, ...request });
        if (form === "transfer") return target.stock.transferByPolicy({ ...header, ...request, toPlacementNodeId: "destination" });
        if (form === "scrap") return target.stock.scrapByPolicy({ ...header, ...request });
        if (form === "batch-issue") return target.stock.issueManyByPolicy({ ...header, requests: [{ requestId: "one", ...request }] });
        if (form === "batch-transfer") {
          return target.stock.transferManyByPolicy({ ...header, toPlacementNodeId: "destination", requests: [{ requestId: "one", ...request }] });
        }
        return target.placement.moveContents({ ...header, nodeId: "source", into: "destination" });
      };
      const moved = await move(inventory);
      expect(moved.event.metadata).toMatchObject(metadata);
      expect(moved.receipt.worldRevision).toBeGreaterThan(moved.event.recordSequence);
      await inventory.stock.receive({ operationId: "later", occurredAtEpochMs: time2, to: loosePosition("unrelated"), amount });
      const world = await inventory.read.world();
      expect(world.revision).toBeGreaterThan(moved.receipt.worldRevision);
      for (const deficitPolicy of [InventoryDeficitPolicy.Reject, InventoryDeficitPolicy.Record]) {
        const cold = createInMemoryInventoryDurableStorage({ initialWorld: world });
        const reopened = createTestInventory(canonical ? canonicalForwardingStorage(cold) : cold, undefined, clockAt(time3), deficitPolicy);
        const wholeWorld = canonical ? undefined : vi.spyOn(cold, "readWorld").mockRejectedValue(new Error(`whole world: ${form}`));
        try {
          expect((await cold.readOperation("application-correction"))?.receipt).toEqual(correction.receipt);
          expect((await cold.readOperation("move"))?.receipt).toEqual(moved.receipt);
          expect(await move(reopened)).toEqual({ ...moved, replayed: true });
          await expect(move(reopened, "Changed intent.")).rejects.toThrow("changed intent");
          if (wholeWorld !== undefined) expect(wholeWorld).not.toHaveBeenCalled();
        } finally {
          wholeWorld?.mockRestore();
        }
        expect((await reopened.read.world()).revision).toBe(world.revision);
      }
    }
  });

  it.each([false, true])("checks peer destination credits when a batch retry uses an earlier source (canonical=%s)", async (canonical) => {
    for (const policy of [InventoryDeficitPolicy.Reject, InventoryDeficitPolicy.Record]) {
      for (const middleRoom of [1, 2]) {
        const backing = createInMemoryInventoryDurableStorage();
        const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, undefined, undefined, policy);
        for (const [index, lotId] of ["L", "M", "N"].entries()) {
          await inventory.stock.receive({
            operationId: `source-${lotId}`, occurredAtEpochMs: time0 + index,
            to: loosePosition("source", { lotId }), amount: stockAmount("2", "piece"),
          });
        }
        for (const [lotId, room] of [["L", 1], ["M", middleRoom]] as const) {
          await inventory.stock.receive({
            operationId: `destination-${lotId}`, occurredAtEpochMs: time1,
            to: loosePosition("destination", { lotId }), amount: stockAmount(String(Number.MAX_SAFE_INTEGER - room), "piece"),
          });
        }
        /** Pin the first two requests while allowing the final one to use the next legal FIFO lot. */
        const request = (requestId: string, lotIds?: readonly string[]): InventoryOncePolicyBatchRequest => ({
          requestId, selector: { itemId: "item-a", placementNodeIds: ["source"], ...(lotIds === undefined ? {} : { lotIds }) },
          amount: stockAmount("1", "piece"), method: InventoryAllocationMethod.Fifo,
        });
        const result = await inventory.stock.transferManyByPolicy({
          operationId: "grouped-destination", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
          requests: [request("L", ["L"]), request("M", ["M"]), request("any")],
        });
        expect(result.allocations.flatMap(({ lines }) => lines.map(({ position }) => position.lotId)))
          .toEqual(["L", "M", middleRoom === 1 ? "N" : "M"]);
        for (const lotId of ["L", "M"]) {
          const [row] = await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["destination"], lotIds: [lotId] });
          expect(row?.measurements.primary.quantity).toEqual(parseQuantity(String(Number.MAX_SAFE_INTEGER), "piece"));
        }
      }
    }
  });

  it.each([false, true])("replays a Reject-mode exact transfer from the journal under either deficit policy (canonical=%s)", async (canonical) => {
    const storage = createInMemoryInventoryDurableStorage(canonical ? { failpoint: () => undefined } : undefined);
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage, undefined, undefined, InventoryDeficitPolicy.Reject);
    const from = loosePosition("store", canonical ? { serialId: "reject-replay-serial" } : undefined);
    await inventory.stock.receive({
      operationId: "receive-reject-replay-serial", occurredAtEpochMs: time0,
      to: from, amount: stockAmount("1", "piece"),
    });
    const command = {
      operationId: "reject-replay-transfer", occurredAtEpochMs: time1,
      from, toPlacementNodeId: "destination", amount: stockAmount("1", "piece"),
    };
    const begin = vi.spyOn(storage, "begin");
    const moved = await inventory.stock.transfer(command);
    const usedCanonicalBegin = begin.mock.calls.some(
      /** Observe the initial transfer path before either journal reopen. */
      ([input]) => input.operationId === command.operationId
    );
    begin.mockRestore();
    expect(usedCanonicalBegin).toBe(canonical);
    const world = await inventory.read.world();
    for (const deficitPolicy of [InventoryDeficitPolicy.Record, InventoryDeficitPolicy.Reject]) {
      const coldStorage = createInMemoryInventoryDurableStorage({ initialWorld: world });
      const reopened = createTestInventory(coldStorage, undefined, clockAt(time3), deficitPolicy);
      expect(await reopened.stock.transfer(command)).toEqual({ ...moved, replayed: true });
      await expect(reopened.stock.transfer({ ...command, reason: "changed" })).rejects.toThrow("changed intent");
      expect(coldStorage.readSegmentedStockHead().worldRevision).toBe(world.revision);
    }
  });

  it.each(["single", "many"])("publishes a Reject-mode %s exact transfer through a commit-only adapter", async (form) => {
    /** Expose the native event commit through a typed adapter without optional planning reads. */
    const commitOnly = (
      storage: ReturnType<typeof createInMemoryInventoryDurableStorage>
    ): InventoryDurableStorage & InventorySegmentedStockEventCommitCapability & InventoryKeyedCatalogStorageCapability => ({
      ...canonicalForwardingStorage(storage),
      commitSegmentedStockEvent: (input) => storage.commitSegmentedStockEvent(input),
      readSegmentedStockHead: () => storage.readSegmentedStockHead(),
      readInventoryCatalogRecords: (input) => storage.readInventoryCatalogRecords(input),
      queryInventoryCatalogRecords: (input) => storage.queryInventoryCatalogRecords(input),
    });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(commitOnly(storage));
    const from = loosePosition("store");
    const amount = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "commit-only-receipt", occurredAtEpochMs: time0, to: from, amount });
    await inventory.counts.start({
      countId: "commit-only-count", operationId: "commit-only-count-start", startedAtEpochMs: time0, selector,
    });
    await inventory.counts.abandon({
      countId: "commit-only-count", operationId: "commit-only-count-abandon", occurredAtEpochMs: time0,
      reason: "Close the count before moving stock.",
    });
    const header = { operationId: "commit-only-transfer", occurredAtEpochMs: time1 };
    const line = { from, toPlacementNodeId: "destination", amount };
    /** Publish the same exact movement through the selected public transfer operation. */
    const move = (target: ReturnType<typeof createTestInventory>, reason?: string) => {
      const intent = reason === undefined ? header : { ...header, reason };
      return form === "single"
        ? target.stock.transfer({ ...intent, ...line })
        : target.stock.transferMany({ ...intent, lines: [line] });
    };
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
    const result = await move(inventory);
    expect(readWorld).not.toHaveBeenCalled();
    readWorld.mockRestore();
    expect(result.receipt.worldRevision).toBeGreaterThan(result.event.recordSequence);
    const restoredStorage = createInMemoryInventoryDurableStorage({ initialWorld: await inventory.read.world() });
    const readRestoredWorld = vi.spyOn(restoredStorage, "readWorld").mockRejectedValue(new Error("whole world"));
    const reopened = createTestInventory(commitOnly(restoredStorage));
    expect(await move(reopened)).toEqual({ ...result, replayed: true });
    await expect(move(reopened, "Changed report.")).rejects.toThrow("changed intent");
    expect(readRestoredWorld).not.toHaveBeenCalled();
  });

  it.each(["single", "many"])("publishes a Reject-mode %s exact transfer during unrelated native writes", async (form) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const from = loosePosition("store");
    const amount = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "receive-backed-stock", occurredAtEpochMs: time0, to: from, amount });
    const before = storage.readSegmentedStockHead();
    const line = { from, toPlacementNodeId: "destination", amount };
    const header = { operationId: "transfer-backed-stock", occurredAtEpochMs: time2 };
    /** Advance an unrelated position before each attempted publication of the transfer. */
    let competingWrites = 0;
    const commit = storage.commitSegmentedStockEvent.bind(storage);
    vi.spyOn(storage, "commitSegmentedStockEvent").mockImplementation(async (input) => {
      if (input.operationId === header.operationId) {
        competingWrites += 1;
        await inventory.stock.receive({
          operationId: `competing-receipt-${competingWrites}`, occurredAtEpochMs: time1,
          to: loosePosition("other"), amount,
        });
      }
      return commit(input);
    });
    /** Submit the same transfer through the selected exact public operation. */
    const transfer = (target: ReturnType<typeof createTestInventory>, toPlacementNodeId: string) =>
      form === "single" ? target.stock.transfer({ ...header, ...line, toPlacementNodeId })
        : target.stock.transferMany({ ...header, lines: [{ ...line, toPlacementNodeId }] });
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
    const moved = await transfer(inventory, "destination");
    expect(competingWrites).toBe(1);
    expect(moved.receipt.worldRevision).toBe(before.worldRevision + 2);
    expect(readWorld).not.toHaveBeenCalled();
    readWorld.mockRestore();
    const reopenedStorage = createInMemoryInventoryDurableStorage({ initialWorld: await inventory.read.world() });
    const reopened = createTestInventory(reopenedStorage);
    expect(await transfer(reopened, "destination")).toEqual({ ...moved, replayed: true });
    await expect(transfer(reopened, "changed-destination")).rejects.toThrow("changed intent");
    expect(reopenedStorage.readSegmentedStockHead().worldRevision).toBe(moved.receipt.worldRevision);
  });

  it("replays a serialized reported transfer after reopening the exact journal", async () => {
    const inventory = createTestInventory(undefined, undefined, undefined, InventoryDeficitPolicy.Record);
    const serial = loosePosition("store", { serialId: "one" });
    await inventory.stock.receive({
      operationId: "receive-serial", occurredAtEpochMs: time0,
      to: serial, amount: stockAmount("1", "piece"),
    });
    await inventory.stock.receive({
      operationId: "receive-spare-for-claim", occurredAtEpochMs: time0,
      to: loosePosition("spare"), amount: stockAmount("1", "piece"),
    });
    await inventory.reservations.reserve({
      operationId: "earlier-claim", reservationId: "earlier-claim", itemRevisionId: "item-a-v2",
      selector: inventoryStockSelector("item-a", { placementNodeIds: ["spare"] }),
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time0,
    });
    const command = {
      operationId: "report-serial-transfer", occurredAtEpochMs: time1,
      from: serial, toPlacementNodeId: "destination", amount: stockAmount("1", "piece"),
    };
    const moved = await inventory.stock.transfer(command);
    expect(moved.receipt.worldRevision).not.toBe(moved.event.recordSequence);
    await inventory.reservations.reserve({
      operationId: "later-claim", reservationId: "later-claim", itemRevisionId: "item-a-v2",
      selector: inventoryStockSelector("item-a", { placementNodeIds: ["destination"] }),
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time2,
    });
    const world = await inventory.read.world();
    const storage = createInMemoryInventoryDurableStorage({ initialWorld: world });
    const reopened = createTestInventory(storage, undefined, clockAt(time3), InventoryDeficitPolicy.Record);
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
    const completed = await storage.readOperation(command.operationId);
    expect(completed).toMatchObject({ state: "completed", receipt: moved.receipt });
    for (const stage of ["writeEvent", "writeProjection", "writeReservations", "writeCounts", "writeReceipt"] as const) {
      await expect(storage[stage](command.operationId)).resolves.toEqual(completed);
    }
    await expect(storage.writeReceipt("unknown-transfer")).rejects.toThrow("Unknown inventory durable operation");
    expect(await reopened.stock.transfer(command)).toEqual({ ...moved, replayed: true });
    await expect(reopened.stock.transfer({ ...command, toPlacementNodeId: "changed" })).rejects.toThrow("changed intent");
    await expect(reopened.stock.transfer({ ...command, operationId: "new-empty-serial" })).rejects.toThrow("cannot claim a serial");
    expect(storage.readSegmentedStockHead().worldRevision).toBe(world.revision);
    expect(readWorld).not.toHaveBeenCalled();
  });

  it.each(["transfer", "batch", "scrap"])("retains expiry evidence for a held lot during %s recording", async (kind) => {
    const storage = createInMemoryInventoryDurableStorage();
    const beforeExpiry = createTestInventory(storage, undefined, clockAt(time1), InventoryDeficitPolicy.Record);
    const amount = stockAmount("1", "piece");
    await beforeExpiry.stock.receive({
      operationId: "receive-expiring-held-lot", occurredAtEpochMs: time0,
      to: loosePosition("store", { lotId: "expiring" }), amount,
      lot: { expiresAtEpochMs: time2 },
    });
    await beforeExpiry.reservations.reserve({
      operationId: "reserve-expiring", reservationId: "hold-expiring", itemRevisionId: "item-a-v2",
      selector, requested: parseQuantity("1", "piece"), createdAtEpochMs: time0,
    });
    await beforeExpiry.reservations.allocateByPolicy({
      operationId: "allocate-expiring", reservationId: "hold-expiring",
      occurredAtEpochMs: time1, method: InventoryAllocationMethod.Fifo,
    });
    const inventory = createTestInventory(storage, undefined, clockAt(time3), InventoryDeficitPolicy.Record);
    const operationId = "report-expiring-stock";
    const before = storage.readSegmentedStockHead();
    /** Apply the same report through each physical picking entry point. */
    const report = (allowExpiredLots: boolean) => {
      const request = { selector, amount, method: InventoryAllocationMethod.Fifo, allowExpiredLots };
      const header = { operationId, occurredAtEpochMs: time2 };
      if (kind === "batch") return inventory.stock.transferManyByPolicy({
        ...header, toPlacementNodeId: "destination", requests: [{ ...request, requestId: "report" }],
      });
      if (kind === "scrap") return inventory.stock.scrapByPolicy({ ...header, ...request, reason: "Physical disposal" });
      return inventory.stock.transferByPolicy({ ...header, ...request, toPlacementNodeId: "destination" });
    };
    await expect(report(false)).rejects.toThrow("excluding expired stock");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(await storage.readOperation(operationId)).toBeUndefined();
    const allowed = await report(true);
    expect(allowed.event.stockEffects[0]?.position.lotId).toBe("expiring");
    expect(allowed.event.unwitnessedStockMovements).toBeUndefined();
  });

  it.each([
    { kind: "transfer", canonical: false },
    { kind: "batch", canonical: false },
    { kind: "scrap", canonical: false },
    { kind: "transfer", canonical: true },
  ])("requires an expiry override for unlabelled $kind settlement (canonical: $canonical)", async ({ kind, canonical }) => {
    const storage = policyPickingStorage(canonical);
    const inventory = createTestInventory(storage, undefined, clockAt(time3), InventoryDeficitPolicy.Record);
    const source = loosePosition("store");
    await inventory.stock.receive({
      operationId: "expiring-unlabelled-stock", occurredAtEpochMs: time0,
      to: source, amount: stockAmount("2", "piece"),
      placementNode: { useByEpochMs: time2 },
    });
    const before = await inventory.read.world();
    /** Report a lot that was not present, so the unlabelled position can settle the debit. */
    const report = (allowExpiredLots: boolean) => {
      const request = {
        method: InventoryAllocationMethod.Fifo,
        selector: inventoryStockSelector("item-a", { placementNodeIds: ["store"], lotIds: ["missing"] }),
        amount: stockAmount("1", "piece"), allowExpiredLots,
      };
      const header = { operationId: "settle-expired-unlabelled", occurredAtEpochMs: time2 };
      if (kind === "batch") return inventory.stock.transferManyByPolicy({
        ...header, toPlacementNodeId: "destination", requests: [{ ...request, requestId: "report" }],
      });
      if (kind === "scrap") return inventory.stock.scrapByPolicy({ ...header, ...request, reason: "Physical disposal" });
      return inventory.stock.transferByPolicy({ ...header, ...request, toPlacementNodeId: "destination" });
    };
    await expect(report(false)).rejects.toThrow("excluding expired stock");
    expect(await inventory.read.world()).toEqual(before);
    expect(await report(true)).toMatchObject({
      event: { unwitnessedStockMovements: [{
        from: source, measurements: { primary: { quantity: parseQuantity("1", "piece") } },
      }] },
    });
    expect(await inventory.read.positions(selector)).toMatchObject([{
      key: source, measurements: { primary: { quantity: parseQuantity("1", "piece") } },
    }]);
  });

  it("records a policy transfer and scrap shortfall through the native fence", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
    await receiveKnownLots(inventory);
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
    const command = {
      operationId: "record-policy-transfer", occurredAtEpochMs: time2, selector,
      amount: stockAmount("5", "piece"), method: InventoryAllocationMethod.Fifo,
      toPlacementNodeId: "destination",
    };
    const transferred = await inventory.stock.transferByPolicy(command);
    expect(transferred.event.positiveLayerProvenanceTransfers).toHaveLength(2);
    expect(transferred.deficit?.primary.amountMinor).toBe(1);
    expect(await inventory.stock.transferByPolicy(command)).toEqual({ ...transferred, replayed: true });
    const scrapped = await inventory.stock.scrapByPolicy({
      ...command, operationId: "record-policy-scrap", reason: "damaged beyond recovery",
      amount: stockAmount("2", "piece"),
    });
    expect(scrapped.event.reason).toBe("damaged beyond recovery");
    expect(scrapped.event.unwitnessedStockMovements).toMatchObject([{
      from: { placementNodeId: "store" }, measurements: { primary: { quantity: { amountMinor: 2 } } },
    }]);
    expect(scrapped.event.unwitnessedStockMovements?.[0]?.to).toBeUndefined();
    expect(scrapped.deficit?.position.lotId).toBeUndefined();
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("preserves carried FIFO age and plans a whole batch without a world read", async () => {
    const nativeStorage = createInMemoryInventoryDurableStorage();
    const canonicalStorage = policyPickingStorage(true);
    const native = createTestInventory(nativeStorage);
    const canonical = createTestInventory(canonicalStorage);
    for (const inventory of [native, canonical]) {
      await receiveKnownLots(inventory);
      await inventory.stock.receive({
        operationId: "receive-dedicated-bin", occurredAtEpochMs: time0,
        to: loosePosition("dedicated-bin"), amount: stockAmount("1", "piece"),
      });
      await inventory.stock.transfer({
        operationId: "remove-old", occurredAtEpochMs: time1,
        from: loosePosition("store", { lotId: "old" }),
        toPlacementNodeId: "cart", amount: stockAmount("2", "piece"),
      });
      await inventory.stock.transfer({
        operationId: "return-old", occurredAtEpochMs: time2,
        from: loosePosition("cart", { lotId: "old" }),
        toPlacementNodeId: "store", amount: stockAmount("2", "piece"),
      });
    }
    const readWorld = vi.spyOn(nativeStorage, "readWorld").mockRejectedValue(new Error("whole world"));
    const originalIssue = issueCommand();
    const [first, second] = originalIssue.requests;
    if (first === undefined || second === undefined) throw new Error("Expected both FIFO requests.");
    const middle = {
      ...second, requestId: "dedicated", selector: inventoryStockSelector("item-a", { placementNodeIds: ["dedicated-bin"] }),
    };
    const issue = { ...originalIssue, requests: [first, middle, second] };
    const preview = await native.read.planAllocation({ ...first, atEpochMs: time2 });
    expect(preview.lines[0]).toMatchObject({ position: { lotId: "old" }, layerStartedAtEpochMs: time0 });
    const readPool = vi.spyOn(nativeStorage, "readSegmentedStockPool");
    const nativeResult = await native.stock.issueManyByPolicy(issue);
    expect(nativeResult.allocations).toMatchObject([
      { requestId: "first", lines: [{ position: { lotId: "old" } }] },
      { requestId: "dedicated", lines: [{ position: { placementNodeId: "dedicated-bin" } }] },
      { requestId: "second", lines: [{ position: { lotId: "young" } }] },
    ]);
    expect(readPool).toHaveBeenCalledTimes(2);
    expect(nativeResult).toEqual(await canonical.stock.issueManyByPolicy(issue));
    expect(await native.stock.issueManyByPolicy(issue)).toEqual({ ...nativeResult, replayed: true });
    expect(await native.read.summary(selector)).toEqual(await canonical.read.summary(selector));
    expect(readWorld).not.toHaveBeenCalled();
    readWorld.mockRestore();
    expect(await native.read.world()).toEqual(await canonical.read.world());
  });

  it("replans a stale batch and rejects a changed retry", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await receiveKnownLots(inventory);
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
    const commit = storage.commitSegmentedStockEvent.bind(storage);
    const write = vi.spyOn(storage, "commitSegmentedStockEvent").mockImplementationOnce(async (plan) => {
      await inventory.stock.issue({
        operationId: "race-old", occurredAtEpochMs: time2,
        from: loosePosition("store", { lotId: "old" }), amount: stockAmount("2", "piece"),
      });
      return commit(plan);
    });
    const batch = issueCommand();
    const [firstRequest] = batch.requests;
    if (firstRequest === undefined) throw new Error("Expected the retained request.");
    const input = { ...batch, requests: [firstRequest] };
    const result = await inventory.stock.issueManyByPolicy(input);
    expect(result.allocations).toMatchObject([{
      requestId: "first", lines: [{ position: { lotId: "young" }, allocatedPrimary: parseQuantity("2", "piece") }],
    }]);
    expect(write).toHaveBeenCalledTimes(3);
    expect(await inventory.stock.issueManyByPolicy(input)).toEqual({ ...result, replayed: true });
    await expect(inventory.stock.issueManyByPolicy({
      ...input, requests: [{ ...firstRequest, amount: stockAmount("1", "piece") }],
    })).rejects.toThrow("changed intent");
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("replays a scoped operation completed before a newer catalogue is published", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(storage, catalog);
    await receiveKnownLots(inventory);
    const extra = defineScalarInventoryItem({
      itemId: "later-item", revisionId: "later-item-v1", axisId: "pieces", unit: "piece",
    });
    const updated = createTestInventory(storage, extendInventoryCatalog({
      catalog,
      itemRevisions: [extra],
      activeItemRevisionIds: { [extra.itemId]: extra.revisionId },
    }));
    const command = issueCommand();
    const readOperation = storage.readOperation.bind(storage);
    const before = storage.readSegmentedStockHead();
    let committed: Awaited<ReturnType<typeof inventory.stock.issueManyByPolicy>> | undefined;
    vi.spyOn(storage, "readOperation").mockImplementationOnce(async (operationId) => {
      const prior = await readOperation(operationId);
      committed = await inventory.stock.issueManyByPolicy(command);
      await updated.catalog.publish({ operationId: "publish-after-scoped-command", occurredAtEpochMs: time2 });
      return prior;
    });
    const replay = await inventory.stock.issueManyByPolicy(command);
    expect(committed).toBeDefined();
    expect(replay).toEqual({ ...committed, replayed: true });
    expect(storage.readSegmentedStockHead().worldRevision).toBe(before.worldRevision + 2);
    await expect(inventory.stock.issueManyByPolicy({ ...command, operationId: "new-command-after-earlier-stock-was-issued" }))
      .rejects.toThrow("Inventory policy has insufficient eligible stock");
  });

  it.each(["operation read", "event lookup"])("replays an exact serialized transfer that wins at %s", async (raceAt) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, undefined, undefined, InventoryDeficitPolicy.Record);
    const from = loosePosition("store", { serialId: "race-serial" });
    const amount = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "receive-race-serial", occurredAtEpochMs: time0, to: from, amount });
    const command = { operationId: "serialized-canonical-race", occurredAtEpochMs: time1,
      from, toPlacementNodeId: "destination", amount };
    const head = storage.readSegmentedStockHead();
    const readOperation = storage.readOperation.bind(storage);
    const lookup = vi.spyOn(storage, "readOperation");
    const queryEvents = storage.queryInventoryEventsByResourceKeys.bind(storage);
    /** The event lookup can observe publication after the initial operation read captured absence. */
    const journal = vi.spyOn(storage, "queryInventoryEventsByResourceKeys");
    /** An actual native peer publication distinguishes this race from canonical fallback. */
    const nativeCommit = vi.spyOn(storage, "commitSegmentedStockEvent");
    /** Both the peer and outer invocation must stay on the native owner after seed publication. */
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(
      new Error("Serialized native race requested the whole world."),
    );
    let committed: Awaited<ReturnType<typeof inventory.stock.transfer>> | undefined;
    /** Complete the matching native invocation at either side of the operation/event lookup gap. */
    const publishPeer = async (): Promise<void> => {
      expect(nativeCommit).not.toHaveBeenCalled();
      committed = await inventory.stock.transfer(command);
      expect(nativeCommit.mock.calls.map(
        /** Observe the real peer before the outer invocation can publish or replay. */
        ([input]) => input.operationId,
      )).toEqual([command.operationId]);
    };
    if (raceAt === "operation read") {
      lookup.mockImplementationOnce(async (operationId) => {
        expect(operationId).toBe(command.operationId);
        const prior = await readOperation(operationId);
        await publishPeer();
        return prior;
      });
    } else {
      journal.mockImplementationOnce(async (query) => {
        expect(await readOperation(command.operationId)).toBeUndefined();
        await publishPeer();
        return queryEvents(query);
      });
    }
    try {
      const replay = await inventory.stock.transfer(command);
      expect(committed?.replayed).toBe(false);
      expect(replay).toEqual({ ...committed, replayed: true });
      expect(storage.readSegmentedStockHead().worldRevision).toBe(head.worldRevision + 1);
      await expect(inventory.stock.transfer({ ...command, operationId: "genuinely-empty-serial" }))
        .rejects.toThrow("Unwitnessed transfer cannot claim a serial identity");
      expect(world).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
      journal.mockRestore();
      nativeCommit.mockRestore();
      world.mockRestore();
    }
  });

  it("replays the concurrent winner of the final scoped publication attempt", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await receiveKnownLots(inventory);
    const command = issueCommand();
    const commit = storage.commitSegmentedStockEvent.bind(storage);
    const readHead = storage.readSegmentedStockHead.bind(storage);
    /** Rejected publication attempts from the original command. */
    let declined = 0;
    /** Receipt from the competing invocation with the same intent. */
    let winner: Awaited<ReturnType<typeof inventory.stock.issueManyByPolicy>> | undefined;
    const planning: InventorySegmentedStockPlanningCapability = storage;
    const head = vi.spyOn(planning, "readSegmentedStockHead");
    vi.spyOn(storage, "commitSegmentedStockEvent").mockImplementation(async (plan) => {
      if (plan.operationId !== command.operationId || declined === 8) return commit(plan);
      declined += 1;
      if (declined === 8) {
        // Publish the winner as the original command reads the head after its final decline.
        head.mockImplementationOnce(async () => {
          winner = await inventory.stock.issueManyByPolicy(command);
          return readHead();
        });
      } else {
        await inventory.stock.receive({ operationId: `intervening-${declined}`, occurredAtEpochMs: time1,
          to: loosePosition("other"), amount: stockAmount("1", "piece") });
      }
      return undefined;
    });
    const before = readHead().worldRevision;
    const replay = await inventory.stock.issueManyByPolicy(command);
    expect(winner?.replayed).toBe(false);
    expect(replay).toEqual({ ...winner, replayed: true });
    expect(declined).toBe(8);
    expect(readHead().worldRevision).toBe(before + 8);
  });

  it("reopens an interrupted native transfer before publish and replays the committed pick after a lost reply", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await receiveKnownLots(inventory);
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
    const commit = storage.commitSegmentedStockEvent.bind(storage);
    const write = vi.spyOn(storage, "commitSegmentedStockEvent");
    const command = {
      ...issueCommand(), operationId: "interrupted-transfer", toPlacementNodeId: "destination",
    };
    const before = storage.readSegmentedStockHead();
    write.mockRejectedValueOnce(new Error("interrupted before transaction"));
    await expect(inventory.stock.transferManyByPolicy(command)).rejects.toThrow("interrupted before");
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(await storage.readOperation(command.operationId)).toBeUndefined();
    expect(await inventory.read.positions({ itemId: "item-a", placementNodeIds: ["destination"] })).toEqual([]);
    write.mockImplementationOnce(async (plan) => {
      await commit(plan);
      throw new Error("reply lost after transaction");
    });
    await expect(inventory.stock.transferManyByPolicy(command)).rejects.toThrow("reply lost");
    const reopened = createTestInventory(storage);
    const destinationSelector = inventoryStockSelector("item-a", { placementNodeIds: ["destination"] });
    const source = await reopened.read.positions(selector);
    const destination = await reopened.read.positions(destinationSelector);
    expect(source).toMatchObject([
      { key: { lotId: "young" }, measurements: { primary: { quantity: parseQuantity("1", "piece") } } },
    ]);
    expect(destination).toMatchObject([
      { key: { lotId: "old" }, measurements: { primary: { quantity: parseQuantity("2", "piece") } } },
      { key: { lotId: "young" }, measurements: { primary: { quantity: parseQuantity("1", "piece") } } },
    ]);
    const replay = await reopened.stock.transferManyByPolicy(command);
    expect(replay.replayed).toBe(true);
    expect(replay.event.recordSequence).toBe(before.recordSequence + 1);
    expect(replay.receipt.worldRevision).toBe(before.worldRevision + 1);
    expect(replay.allocations).toMatchObject([
      { requestId: "first", lines: [{ position: { lotId: "old" } }] },
      { requestId: "second", lines: [{ position: { lotId: "young" } }] },
    ]);
    expect(await reopened.read.positions(selector)).toEqual(source);
    expect(await reopened.read.positions(destinationSelector)).toEqual(destination);
    expect(await reopened.stock.transferManyByPolicy(command)).toEqual(replay);
    expect(write).toHaveBeenCalledTimes(2);
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("reads shared placement paths once and keeps the pool's ancestry at its captured revision", async () => {
    const depth = 384;
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(storage, catalog);
    /** Stable identities keep different stock positions on the same deep path. */
    const nodeId = (index: number) => "deep-" + String(index).padStart(3, "0");
    for (const [index, useByEpochMs] of [[0, time3], [128, time2]] as const) {
      await inventory.placement.define({
        operationId: "define-" + nodeId(index), occurredAtEpochMs: time0,
        nodeId: nodeId(index), placementNode: { useByEpochMs },
      });
    }
    await inventory.placement.define({
      operationId: "define-new-root", occurredAtEpochMs: time0,
      nodeId: "new-root", placementNode: { useByEpochMs: time1 },
    });
    for (let index = depth - 1; index > 0; index -= 1) {
      await inventory.placement.move({
        operationId: "place-" + nodeId(index), occurredAtEpochMs: time1,
        nodeId: nodeId(index), into: nodeId(index - 1),
      });
    }
    await inventory.stock.receiveMany({
      operationId: "receive-deep-stock", occurredAtEpochMs: time1,
      lines: Array.from({ length: depth }, (_, index) => ({
        to: loosePosition(nodeId(index)), amount: stockAmount("1", "piece"),
      })),
    });
    const parentReads = vi.spyOn(InMemoryInventorySegmentedPlacementStore.prototype, "parentNodeId");
    const fullPaths = vi.spyOn(InMemoryInventorySegmentedPlacementStore.prototype, "ancestry");
    try {
      const request = {
        itemRevisionId: "item-a-v2", selector: inventoryStockSelector("item-a"), reservationAtEpochMs: time2,
      };
      const pool = storage.readSegmentedStockPool(request);
      expect(pool.positions).toHaveLength(depth);
      expect(parentReads).toHaveBeenCalledTimes(depth);
      expect(fullPaths).not.toHaveBeenCalled();
      const last = pool.positions.find((row) => row.position.key.placementNodeId === nodeId(depth - 1));
      expect(last?.effectiveUseByEpochMs).toBe(time2);
      const within = inventoryStockSelector("item-a", { withinPlacementNodeIds: [nodeId(32)] });
      parentReads.mockClear();
      const availability = await readInventoryScopedStockAvailability({
        storage, catalog, selector: within, itemRevisionId: request.itemRevisionId, atEpochMs: time2,
      });
      expect(availability.physicalOnHand.primary.quantity).toEqual(parseQuantity("352", "piece"));
      expect(availability.expiredOnHand.primary.quantity).toEqual(parseQuantity("256", "piece"));
      expect(parentReads.mock.calls.length).toBeLessThanOrEqual(depth * 2);
      expect(fullPaths).not.toHaveBeenCalled();
      await inventory.placement.move({
        operationId: "move-deep-subtree", occurredAtEpochMs: time2, nodeId: nodeId(128), into: "new-root",
      });
      expect(last?.ancestry).toEqual(Array.from({ length: depth }, (_, index) => nodeId(depth - 1 - index)));
      expect(last?.ancestry).toBe(last?.ancestry);
      expect(last?.effectiveUseByEpochMs).toBe(time2);
      const moved = storage.readSegmentedStockPool(request).positions.find(
        (row) => row.position.key.placementNodeId === nodeId(depth - 1),
      );
      expect(moved?.ancestry).toEqual([
        ...Array.from({ length: depth - 128 }, (_, index) => nodeId(depth - 1 - index)), "new-root",
      ]);
      expect(moved?.effectiveUseByEpochMs).toBe(time1);
    } finally {
      fullPaths.mockRestore();
      parentReads.mockRestore();
    }
  });

  it.each([false, true])("reports only live serial embodiments in scoped stock (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing,
      undefined, undefined, InventoryDeficitPolicy.Record);
    const serialId = "scoped-cabinet";
    const one = stockAmount("1", "piece");
    await inventory.stock.issue({ operationId: "old-deficit", occurredAtEpochMs: time0,
      from: loosePosition("unknown", { serialId }), amount: one });
    await inventory.stock.receive({ operationId: "known-cabinet", occurredAtEpochMs: time1,
      to: loosePosition("store", { serialId }), amount: one });
    await inventory.placement.define({ operationId: "embody", occurredAtEpochMs: time1,
      nodeId: "cabinet-node", placementNode: { embodiedBy: { itemId: "item-a", serialId } } });
    const request = { itemRevisionId: "item-a-v2", selector: inventoryStockSelector("item-a", { serialIds: [serialId] }),
      reservationAtEpochMs: time3 };
    const live = backing.readSegmentedStockPool(request);
    expect(live.positions).toHaveLength(2);
    expect(live.positions.every((row) => row.embodiedPlacementNodeId === "cabinet-node")).toBe(true);
    await inventory.stock.scrap({ operationId: "retire", occurredAtEpochMs: time2,
      from: loosePosition("store", { serialId }), amount: one, reason: "The known cabinet was scrapped." });
    expect((await inventory.read.placementNode("cabinet-node"))?.retiredByEventId).toBeDefined();
    const retired = backing.readSegmentedStockPool(request);
    expect(retired.positions).toHaveLength(1);
    expect(retired.positions[0]?.position.measurements.primary.quantity).toEqual(parseQuantity("-1", "piece"));
    expect(retired.positions[0]?.embodiedPlacementNodeId).toBeUndefined();
  });

  it("matches canonical physical availability for holds, signed deficits and ancestor expiry", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(storage, catalog, clockAt(time3), InventoryDeficitPolicy.Record);
    await receiveKnownLots(inventory);
    await inventory.placement.define({
      operationId: "define-expired-cart", occurredAtEpochMs: time0, nodeId: "cart",
      placementNode: { category: "opened-cart", useByEpochMs: time2 },
    });
    await inventory.stock.receive({
      operationId: "expired-cart-stock", occurredAtEpochMs: time0,
      to: loosePosition("cart-child", { lotId: "cart-lot" }), amount: stockAmount("3", "piece"),
    });
    await inventory.placement.move({
      operationId: "place-cart", occurredAtEpochMs: time1, nodeId: "cart", into: "store",
    });
    await inventory.placement.move({
      operationId: "put-bin-in-cart", occurredAtEpochMs: time1, nodeId: "cart-child", into: "cart",
    });
    expect(await inventory.read.placementAncestry("cart-child")).toEqual(["cart-child", "cart", "store"]);
    await inventory.reservations.reserve({
      operationId: "reserve-scoped", reservationId: "hold", itemRevisionId: "item-a-v2",
      selector, requested: parseQuantity("2", "piece"), createdAtEpochMs: time1,
    });
    await inventory.reservations.allocateByPolicy({
      operationId: "allocate-scoped", reservationId: "hold",
      occurredAtEpochMs: time1, method: InventoryAllocationMethod.Fifo,
    });
    await inventory.stock.issue({
      operationId: "record-negative", occurredAtEpochMs: time2,
      from: loosePosition("store", { lotId: "unwitnessed" }), amount: stockAmount("1", "piece"),
    });
    const tree = inventoryStockSelector("item-a", {
      itemRevisionIds: ["item-a-v2"], withinPlacementNodeIds: ["store"],
    });
    await inventory.reservations.reserve({
      operationId: "reserve-broad-scoped", reservationId: "broad-scoped", itemRevisionId: "item-a-v2",
      selector, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
    });
    const beforeRead = await storage.readWorld();
    const canonical = createTestInventory(canonicalForwardingStorage(storage), catalog, clockAt(time3), InventoryDeficitPolicy.Record);
    const canonicalScoped = await canonical.read.scoped({ selector: tree, atEpochMs: time2 });
    /** A partial adapter can read exact pools without supporting physical revision discovery. */
    const partial: InventoryDurableStorage & InventoryKeyedCatalogStorageCapability &
      Pick<InventorySegmentedStockPlanningCapability, "readSegmentedStockPool"> = {
        /** Keep canonical persistence and fallback reads without adding a position-reader capability. */
        ...canonicalForwardingStorage(storage),
        /** Forward the publication fence used to close exact-pool reads. */
        readSegmentedStockHead: () => storage.readSegmentedStockHead(),
        /** Forward exact definitions from the captured catalogue root. */
        readInventoryCatalogRecords: (input) => storage.readInventoryCatalogRecords(input),
        /** Forward selected retained definition buckets from that same root. */
        queryInventoryCatalogRecords: (input) => storage.queryInventoryCatalogRecords(input),
        /** Preserve the real scoped rows, exact holds and ancestor expiry evidence. */
        readSegmentedStockPool: (input) => storage.readSegmentedStockPool(input),
      };
    const partialInventory = createTestInventory(partial, catalog, clockAt(time3), InventoryDeficitPolicy.Record);
    /** Omitting revision IDs requires physical discovery, unlike the existing exact-revision selector. */
    const unrestricted = inventoryStockSelector("item-a", {
      /** Keep the same physical subtree so both dispatch paths use the established fixture. */
      withinPlacementNodeIds: ["store"],
    });
    const canonicalUnrestricted = await canonical.read.scoped({
      /** Supply the independent canonical result for the unrestricted public read. */
      selector: unrestricted,
      /** Hold expiry and allocation evaluation at the same physical cut. */
      atEpochMs: time2,
    });
    /** Observe the public adapter's actual fallback rather than inferring it from result parity. */
    const partialWorld = vi.spyOn(partial, "readWorld");
    /** Exact revisions must positively acquire the existing indexed pool. */
    const partialPools = vi.spyOn(partial, "readSegmentedStockPool");
    try {
      expect(await partialInventory.read.scoped({
        /** The physical pool itself supplies all populated revisions. */
        selector: unrestricted,
        /** Retain the same expiry cut as the canonical oracle. */
        atEpochMs: time2,
      })).toEqual(canonicalUnrestricted);
      expect(partialWorld).not.toHaveBeenCalled();
      expect(partialPools).toHaveBeenCalledTimes(1);
      partialWorld.mockClear();
      partialWorld.mockRejectedValue(new Error("Exact-revision partial adapter requested the whole world."));
      expect(await partialInventory.read.scoped({
        /** Explicit revisions bypass the unavailable position-reader discovery capability. */
        selector: tree,
        /** The exact pool and canonical oracle share one expiry cut. */
        atEpochMs: time2,
      })).toEqual(canonicalScoped);
      expect(partialWorld).not.toHaveBeenCalled();
      expect(partialPools).toHaveBeenCalledWith(expect.objectContaining({
        /** Positively identify the exact requested retained revision. */
        itemRevisionId: "item-a-v2",
        /** Physical availability needs exact holds rather than broad reservation feasibility. */
        exactHoldsOnly: true,
      }));
    } finally {
      partialPools.mockRestore();
      partialWorld.mockRestore();
    }
    const full = (await inventory.read.availability(tree, time2)).revisions[0];
    if (full === undefined) throw new Error("Expected canonical availability revision.");
    const { broadRequested, broadReservationIds, unbackedExactlyAllocated, unbackedReservationIds, ...physical } = full;
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
    const scoped = await readInventoryScopedStockAvailability({
      storage, catalog, selector: tree, itemRevisionId: "item-a-v2", atEpochMs: time2,
    });
    expect(scoped).toEqual(physical);
    const facade = await inventory.read.scoped({ selector: tree, atEpochMs: time2 });
    expect(facade).toEqual(canonicalScoped);
    expect(facade.worldRevision).toBe(beforeRead.revision);
    expect(facade.atEpochMs).toBe(time2);
    expect(facade.activeItemRevisionId).toBe("item-a-v2");
    expect(facade.itemRevisions.map((item) => item.revisionId)).toEqual(["item-a-v1", "item-a-v2"]);
    expect(facade.packagingRevisions.map((packaging) => packaging.revisionId)).toEqual(["item-a-box-20-v1", "item-a-box-24-v1"]);
    expect(facade.revisions[0]?.positions.find((row) => row.position.key.placementNodeId === "cart-child")?.ancestry)
      .toEqual(["cart-child", "cart", "store"]);
    expect(facade.revisions[0]?.unallocatedUsablePhysical).toEqual(scoped.unallocatedUsablePhysical);
    for (const result of [facade, canonicalScoped]) {
      const directRows = result.revisions[0]?.positions.filter((row) => row.position.key.placementNodeId === "store");
      expect(directRows).toHaveLength(3);
      const capturedPath = directRows?.[0]?.ancestry;
      expect(capturedPath).toEqual(["store"]);
      expect(directRows?.every((row) => row.ancestry === capturedPath)).toBe(true);
    }
    const youngOnly = { ...tree, lotIds: ["young"] };
    const narrowed = await inventory.read.scoped({ selector: youngOnly, atEpochMs: time2 });
    expect(narrowed.revisions[0]?.positions).toHaveLength(1);
    expect(narrowed.revisions[0]?.positions[0]?.ancestry).toEqual(["store"]);
    expect(narrowed.revisions[0]?.unallocatedUsablePhysical).toEqual(parseQuantity("1", "piece"));
    expect(full.broadRequested).toEqual(parseQuantity("1", "piece"));
    expect(facade.revisions[0]).not.toHaveProperty("broadRequested");
    expect(facade).not.toHaveProperty("reservationFeasibility");
    expect(scoped.physicalOnHand.primary.quantity.amountMinor).toBe(7);
    expect(scoped.expiredOnHand.primary.quantity.amountMinor).toBe(3);
    expect(scoped.exactlyAllocatedUsable.amountMinor).toBe(2);
    expect(scoped.unallocatedUsablePhysical.amountMinor).toBe(1);
    expect(scoped.deficit.primary.quantity.amountMinor).toBe(1);
    expect(readWorld).not.toHaveBeenCalled();
  });


  it("restarts the complete scoped read when a peer publishes stock and retained definitions between revisions", async () => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage: InventoryDurableStorage & InventorySegmentedStockPlanningCapability = backing;
    const baseCatalog = createTabletCatalog();
    let authorityTime = time1;
    const inventory = createTestInventory(storage, baseCatalog, {
      /** Sample the clock after the publication head on each attempt. */
      nowEpochMs: () => authorityTime,
    });
    await inventory.stock.receive({
      operationId: "scoped-old-revision", occurredAtEpochMs: time0,
      to: loosePosition("scoped-bin"), itemRevisionId: "item-a-v1", amount: stockAmount("1", "piece"),
    });
    const itemV3 = defineScalarInventoryItem({ itemId: "item-a", revisionId: "item-a-v3", unit: "mL", axisId: "volume" });
    const unusedPackage = defineScalarInventoryPackaging({
      revisionId: "item-a-vial-5-v1", item: itemV3, packageUnit: "vial", contains: "5",
    });
    const extendedCatalog = extendInventoryCatalog({
      catalog: baseCatalog, itemRevisions: [itemV3], activeItemRevisionIds: { "item-a": itemV3.revisionId },
      packagingRevisions: [unusedPackage],
    });
    const peer = createTestInventory(backing, extendedCatalog, clockAt(time3));
    const selection = inventoryStockSelector("item-a", { placementNodeIds: ["scoped-bin"] });
    const before = await inventory.read.scoped({ selector: selection, atEpochMs: time1 });
    expect(before.revisions.map((revision) => revision.itemRevisionId)).toEqual(["item-a-v1", "item-a-v2"]);
    expect(before.revisions[1]?.positions).toEqual([]);
    expect(before.itemRevisions.map((item) => item.revisionId)).toEqual(["item-a-v1", "item-a-v2"]);
    const readHead = backing.readSegmentedStockHead.bind(backing);
    vi.spyOn(storage, "readSegmentedStockHead").mockImplementationOnce(() => {
      const head = readHead();
      authorityTime = time2;
      return head;
    });
    const readPool = backing.readSegmentedStockPool.bind(backing);
    let peerPublished = false;
    vi.spyOn(storage, "readSegmentedStockPool").mockImplementation(async (input) => {
      const pool = readPool(input);
      if (!peerPublished) {
        peerPublished = true;
        await peer.catalog.publish({ operationId: "scoped-publish-v3", occurredAtEpochMs: time2 });
        await peer.stock.receive({
          operationId: "scoped-peer-old", occurredAtEpochMs: time2,
          to: loosePosition("scoped-bin"), itemRevisionId: "item-a-v1", amount: stockAmount("2", "piece"),
        });
        await peer.stock.receive({
          operationId: "scoped-peer-new", occurredAtEpochMs: time2,
          to: loosePosition("scoped-bin"), itemRevisionId: "item-a-v3", amount: stockAmount("4", "mL"),
        });
        await peer.placement.move({ operationId: "scoped-peer-parent", occurredAtEpochMs: time2, nodeId: "scoped-bin", into: "scoped-root" });
        authorityTime = time3;
      }
      return pool;
    });
    const scoped = await inventory.read.scoped({ selector: selection });
    expect(peerPublished).toBe(true);
    expect(scoped.worldRevision).toBe(readHead().worldRevision);
    expect(scoped.atEpochMs).toBe(time3);
    expect(scoped.activeItemRevisionId).toBe("item-a-v3");
    expect(scoped.itemRevisions.map((item) => item.revisionId)).toEqual(["item-a-v1", "item-a-v2", "item-a-v3"]);
    expect(scoped.packagingRevisions).toContainEqual(unusedPackage);
    expect(scoped.revisions.map((revision) => [revision.itemRevisionId, revision.physicalOnHand.primary.quantity.amountMinor]))
      .toEqual([["item-a-v1", 3], ["item-a-v3", 4]]);
    expect(scoped.revisions.every((revision) => revision.positions.every((row) => row.ancestry.join("/") === "scoped-bin/scoped-root"))).toBe(true);
    const world = await backing.readWorld();
    const canonical = createTestInventory(canonicalForwardingStorage(backing), baseCatalog, clockAt(time3));
    expect(await canonical.read.scoped({ selector: selection })).toEqual(scoped);
    expect(await backing.readWorld()).toEqual(world);
    const readWorld = vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("whole world"));
    expect(await inventory.read.scoped({ selector: selection })).toEqual(scoped);
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("excludes deficits at direct placements outside the requested subtree", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
    await inventory.placement.move({
      operationId: "place-inside", occurredAtEpochMs: time0, nodeId: "inside", into: "root",
    });
    for (const [bin, count] of [["inside", "2"], ["outside", "5"]] as const) {
      await inventory.stock.issue({
        operationId: `short-${bin}`, occurredAtEpochMs: time1,
        from: loosePosition(bin), amount: stockAmount(count, "piece"),
      });
    }
    const intersection = inventoryStockSelector("item-a", {
      itemRevisionIds: ["item-a-v2"],
      placementNodeIds: ["inside", "outside"],
      withinPlacementNodeIds: ["root"],
    });
    const full = (await inventory.read.availability(intersection, time2)).revisions[0];
    expect(full?.deficit.primary.quantity.amountMinor).toBe(2);
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
    const scoped = await readInventoryScopedStockAvailability({
      storage, catalog, selector: intersection, itemRevisionId: "item-a-v2", atEpochMs: time2,
    });
    expect(scoped.deficit.primary.quantity.amountMinor).toBe(2);
    expect(readWorld).not.toHaveBeenCalled();
  });

  it("includes full selected deficits and attributed burden only in their own bins", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
    await inventory.stock.receive({
      operationId: "receive-third-bin", occurredAtEpochMs: time0,
      to: loosePosition("c", { lotId: "selected" }), amount: stockAmount("2", "piece"),
    });
    for (const [bin, lotId, pieces] of [
      ["a", "selected", "1"], ["a", "other", "1"], ["b", "other", "4"], ["c", "other", "1"],
    ] as const) {
      await inventory.stock.issue({
        operationId: `record-${bin}-${lotId}`, occurredAtEpochMs: time1,
        from: loosePosition(bin, { lotId }), amount: stockAmount(pieces, "piece"),
      });
    }
    const selection = inventoryStockSelector("item-a", {
      itemRevisionIds: ["item-a-v2"], placementNodeIds: ["a", "b", "c"], lotIds: ["selected"],
    });
    const canonical = (await inventory.read.availability(selection, time2)).revisions[0];
    const scoped = await readInventoryScopedStockAvailability({
      storage, catalog, selector: selection, itemRevisionId: "item-a-v2", atEpochMs: time2,
    });
    for (const result of [canonical, scoped]) {
      expect(result?.physicalOnHand.primary.quantity.amountMinor).toBe(2);
      expect(result?.deficit.primary.quantity.amountMinor).toBe(3);
      expect(result?.onHand.primary.quantity.amountMinor).toBe(-1);
      expect(result?.usableDeficit.primary.quantity.amountMinor).toBe(1);
    }
  });

  it("keeps an exact hold on a signed deficit out of usable allocations", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
    const from = loosePosition("store", { lotId: "held" });
    await inventory.stock.receive({
      operationId: "receive-held-deficit", occurredAtEpochMs: time0, to: from, amount: stockAmount("2", "piece"),
    });
    await inventory.reservations.reserve({
      operationId: "reserve-held-deficit", reservationId: "held-deficit", itemRevisionId: "item-a-v2",
      selector, requested: parseQuantity("2", "piece"), createdAtEpochMs: time1,
    });
    await inventory.reservations.allocateByPolicy({
      operationId: "allocate-held-deficit", reservationId: "held-deficit",
      occurredAtEpochMs: time1, method: InventoryAllocationMethod.Fifo,
    });
    await inventory.stock.issue({
      operationId: "issue-held-deficit", occurredAtEpochMs: time2, from, amount: stockAmount("3", "piece"),
    });
    const canonical = (await inventory.read.availability(selector, time2)).revisions[0];
    const scoped = await readInventoryScopedStockAvailability({
      storage, catalog, selector, itemRevisionId: "item-a-v2", atEpochMs: time2,
    });
    for (const report of [canonical, scoped]) {
      expect(report?.exactlyAllocatedUsable.amountMinor).toBe(0);
      expect(report?.onHand.primary.quantity.amountMinor).toBe(-1);
      expect(report?.deficit.primary.quantity.amountMinor).toBe(1);
      expect(report?.usableOnHand.primary.quantity.amountMinor).toBe(0);
      expect(report?.usableDeficit.primary.quantity.amountMinor).toBe(0);
      expect(report?.positions).toMatchObject([{
        isDeficit: true,
        exactlyAllocated: parseQuantity("2", "piece"),
        exactAllocationReservationIds: ["held-deficit"],
      }]);
    }
  });


  it.each([false, true])("skips expired exact postings without losing earlier authority-time holds (canonical=%s)", async (canonical) => {
    const storage = createInMemoryInventoryDurableStorage();
    let now = time0;
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage, undefined,
      { nowEpochMs: () => now });
    await inventory.stock.receive({ operationId: "expiry-stock", occurredAtEpochMs: now,
      to: loosePosition("store"), amount: stockAmount("3", "piece") });
    /** Bind each real claim at the authority clock, leaving logical expiry distinct from durable closure. */
    async function bind(id: string, expiresAtEpochMs?: number) {
      await inventory.reservations.reserve({ operationId: "reserve-" + id, reservationId: id,
        itemRevisionId: "item-a-v2", selector, requested: parseQuantity("1", "piece"), createdAtEpochMs: now,
        ...(expiresAtEpochMs === undefined ? {} : { expiresAtEpochMs }) });
      await inventory.reservations.allocateByPolicy({ operationId: "bind-" + id, reservationId: id,
        occurredAtEpochMs: now, method: InventoryAllocationMethod.Fifo });
    }
    for (let index = 0; index < 48; index += 1) {
      now += 10;
      await bind("expired-hold-" + index, now + 5);
    }
    now += 10;
    const liveAt = now;
    await bind("active-late", liveAt + 40);
    await bind("active-early", liveAt + 20);
    await bind("active-forever");
    const snapshot = await storage.readWorld();
    const request = { selector, itemRevisionId: "item-a-v2", exactHoldsOnly: true };
    for (const indexed of [storage, createInMemoryInventoryDurableStorage({ initialWorld: snapshot })]) {
      const fullWorld = vi.spyOn(indexed, "readWorld").mockImplementation(async () => {
        throw new Error("Exact hold lookup must stay on the scoped index.");
      });
      try {
        const beforeExpiry = indexed.readSegmentedStockPool({ ...request, reservationAtEpochMs: liveAt + 10 });
        expect(beforeExpiry.reservations.map(({ reservationId }) => reservationId).sort())
          .toEqual(["active-early", "active-forever", "active-late"]);
        expect(indexed.readSegmentedStockPool({ ...request, reservationAtEpochMs: liveAt + 20 })
          .reservations.map(({ reservationId }) => reservationId).sort()).toEqual(["active-forever", "active-late"]);
        expect(indexed.readSegmentedStockPool({ ...request, reservationAtEpochMs: liveAt + 40 })
          .reservations.map(({ reservationId }) => reservationId)).toEqual(["active-forever"]);
        expect(indexed.readSegmentedStockPool({ ...request, reservationAtEpochMs: liveAt + 10 }))
          .toEqual(beforeExpiry);
        expect(indexed.readSegmentedStockPool({ ...request, reservationAtEpochMs: liveAt - 9 })
          .reservations.map(({ reservationId }) => reservationId)).toEqual(["expired-hold-47"]);
        expect(fullWorld).not.toHaveBeenCalled();
      } finally {
        fullWorld.mockRestore();
      }
    }
    now = liveAt + 50;
    await inventory.reservations.release({ operationId: "close-forever", reservationId: "active-forever", occurredAtEpochMs: now });
    expect(storage.readSegmentedStockPool({ ...request, reservationAtEpochMs: now }).reservations).toEqual([]);
    expect(storage.readSegmentedStockPool({ ...request, reservationAtEpochMs: liveAt + 10 })
      .reservations.map(({ reservationId }) => reservationId).sort()).toEqual(["active-early", "active-forever", "active-late"]);
    expect((await inventory.read.reservation("active-early"))?.status).toBe(InventoryReservationStatus.Active);
  });

  it.each([false, true].flatMap((canonical) => [
    "earlier-alternative", "forced-c", "forced-e", "funded", "first-only", "same-witness",
    "destination-debt", "destination-forced-e", "destination-no-e",
  ].map((scenario) => ({ canonical, scenario }))))(
    "continues endpoint-balance retry past an unrepairable contributor (canonical=$canonical, $scenario)",
    async ({ canonical, scenario }) => {
      /** These controls keep the source funded so only the grouped destination forces a retry. */
      const destinationDebt = scenario.startsWith("destination-");
      const baseCatalog = measuredItemCatalog("pieces");
      const item = baseCatalog.itemRevision("measured-v1");
      const box = defineInventoryPackaging({
        itemId: item.itemId, itemRevisionId: item.revisionId, revisionId: "fixed-box",
        packageUnit: unitCode("box"),
        fixedContents: inventoryMeasurementVector(
          { axisId: "pieces", quantity: parseQuantity("1", "piece") },
          [{ axisId: "weight", quantity: parseQuantity("1", "kg") }],
        ),
      }, item);
      const catalog = extendInventoryCatalog({ catalog: baseCatalog, packagingRevisions: [box] });
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
      const settlement = { itemId: "measured", placementNodeId: "source" };
      const amount = (pieces: string, weight: string) => measuredStockAmount(
        pieces, "piece", [{ axisId: "weight", value: weight, unit: "kg" }],
      );
      await inventory.stock.receive({
        operationId: "receive-c", occurredAtEpochMs: time0,
        to: { ...settlement, lotId: "c" }, amount: amount("1", "1"),
      });
      await inventory.stock.receive({
        operationId: "receive-d", occurredAtEpochMs: time0 + 1,
        to: { ...settlement, lotId: "d" },
        amount: scenario === "same-witness" ? packageAmount(3, "fixed-box") : amount("1", "1"),
      });
      await inventory.stock.receive({
        operationId: "receive-settlement", occurredAtEpochMs: time1,
        to: settlement, amount: amount("3", scenario === "funded" || destinationDebt ? "6" : "4.5"),
      });
      if (scenario !== "destination-no-e") {
        await inventory.stock.receive({
          operationId: "receive-e", occurredAtEpochMs: time1 + 1,
          to: { ...settlement, lotId: "e" }, amount: amount("1", "3"),
        });
      }
      if (destinationDebt) {
        await inventory.stock.issue({
          operationId: "destination-debt", occurredAtEpochMs: time1 + 2,
          from: { itemId: "measured", placementNodeId: "out" }, amount: amount("3", "4"),
        });
      }
      const command = {
        operationId: "contributor-retry", occurredAtEpochMs: time2, toPlacementNodeId: "out",
        requests: [{
          requestId: "earlier", method: InventoryAllocationMethod.Fifo,
          selector: {
            itemId: "measured", placementNodeIds: ["source"],
            lotIds: scenario === "forced-c" ? ["c"] :
              scenario === "forced-e" || scenario === "destination-forced-e" ? ["e"] : ["c", "e"],
          },
          deficitPosition: settlement, amount: amount("2", "5"),
        }, ...(scenario === "first-only" ? [] : [{
          requestId: "latest", method: InventoryAllocationMethod.Fifo,
          selector: { itemId: "measured", placementNodeIds: ["source"], lotIds: ["d"] },
          deficitPosition: settlement,
          amount: scenario === "same-witness" ? amount("4", "4") : amount("2", "2"),
        }])],
      };
      const before = await storage.readWorld();
      if (scenario === "forced-c" || scenario === "destination-no-e") {
        await expect(inventory.stock.transferManyByPolicy(command)).rejects.toThrow(/cannot store its measured lines/);
        expect(await storage.readWorld()).toEqual(before);
        expect(await storage.readOperation(command.operationId)).toBeUndefined();
        return;
      }
      const result = await inventory.stock.transferManyByPolicy(command);
      const useEarlierAlternative = scenario === "earlier-alternative" || scenario === "forced-e" || destinationDebt;
      expect(result.allocations[0]?.lines.map((line) => line.position.lotId))
        .toEqual([useEarlierAlternative ? "e" : "c"]);
      if (scenario !== "first-only") {
        expect(result.allocations[1]?.lines).toHaveLength(1);
        expect(result.allocations[1]?.lines[0]?.position.lotId).toBe("d");
        expect(result.allocations[1]?.lines[0]?.allocatedPrimary).toEqual(parseQuantity("1", "piece"));
      }
      const source = (await inventory.read.positions({ itemId: "measured", placementNodeIds: ["source"] }))
        .find((row) => row.key.lotId === undefined);
      const expected = scenario === "same-witness" ? ["-1", "-2.5"] :
        scenario === "first-only" ? ["2", "0.5"] : destinationDebt ? ["1", "3"] :
          scenario === "funded" ? ["1", "1"] : ["1", "1.5"];
      expect(source?.measurements).toEqual(inventoryMeasurementVector(
        { axisId: "pieces", quantity: parseQuantity(expected[0]!, "piece") },
        [{ axisId: "weight", quantity: parseQuantity(expected[1]!, "kg") }],
      ));
      if (destinationDebt) {
        const destinations = await inventory.read.positions({ itemId: "measured", placementNodeIds: ["out"] });
        expect(destinations).toHaveLength(3);
        expect(destinations.find(({ key }) => key.lotId === undefined)?.measurements).toEqual(inventoryMeasurementVector(
          { axisId: "pieces", quantity: parseQuantity("-1", "piece") },
          [{ axisId: "weight", quantity: parseQuantity("-1", "kg") }],
        ));
        expect(destinations.map(({ key }) => key.lotId)).toEqual(expect.arrayContaining(["d", "e"]));
      }
      const after = await storage.readWorld();
      expect(await inventory.stock.transferManyByPolicy(command)).toEqual({ ...result, replayed: true });
      expect(await storage.readWorld()).toEqual(after);
    },
  );

  it.each([8, 32])("bounds scoped reads to matching lines of a %s-position exact claim", async (allocationCount) => {
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    const inventory = createTestInventory(storage, catalog);
    const allocations = [];
    const unrelated = new Set<string>();
    for (let index = 0; index < allocationCount; index += 1) {
      const position = { ...loosePosition(`claim-bin-${index}`), itemRevisionId: "item-a-v2" };
      await inventory.stock.receive({
        operationId: `claim-stock-${index}`, occurredAtEpochMs: time0,
        to: position, amount: stockAmount("2", "piece"),
      });
      allocations.push({ position, quantity: parseQuantity("1", "piece") });
      if (index !== 0) unrelated.add(inventoryStockPositionIdentity(position));
    }
    await inventory.reservations.reserve({
      operationId: "wide-reserve", reservationId: "wide", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" }, requested: parseQuantity(String(allocationCount), "piece"),
      createdAtEpochMs: time1,
    });
    await inventory.reservations.allocate({
      operationId: "wide-allocate", reservationId: "wide", allocations, occurredAtEpochMs: time1 + 1,
    });
    const full = await inventory.read.reservation("wide");
    const selected = { itemId: "item-a", placementNodeIds: ["claim-bin-0"] };
    const request = {
      selector: selected, itemRevisionId: "item-a-v2", reservationAtEpochMs: time2, exactHoldsOnly: true,
    };
    const pool = storage.readSegmentedStockPool(request);
    if (full === undefined) throw new Error("Expected the published exact claim.");
    /** Observe allocation reads on copies of real published records, after index construction. */
    let unrelatedAllocationVisits = 0;
    const observedClaim = {
      ...full,
      allocations: full.allocations.map((allocation) => ({
        ...allocation,
        /** A full scan must inspect unrelated position identities even when its result is scoped. */
        get position() {
          if (unrelated.has(inventoryStockPositionIdentity(allocation.position))) unrelatedAllocationVisits += 1;
          return allocation.position;
        },
      })),
    };
    const book = (await storage.readWorld()).reservations;
    const allocatedOperation = book.operations["wide-allocate"];
    if (allocatedOperation === undefined) throw new Error("Expected the published allocation lifecycle operation.");
    const claimIndex = new InMemoryInventoryReservationIndex({
      ...book, operations: {
        ...book.operations,
        [allocatedOperation.operationId]: { ...allocatedOperation, reservationAfter: observedClaim },
      },
    }, (revisionId) => catalog.itemRevision(revisionId).qualifiedDimensions.map((dimension) => dimension.dimensionId));
    unrelatedAllocationVisits = 0;
    const indexed = claimIndex.forPool({
      revisionId: "item-a-v2", positions: pool.positions.map(({ position }) => position),
      atEpochMs: time2, exactHoldsOnly: true,
    });
    expect(indexed[0]?.allocations).toEqual([allocations[0]]);
    expect(unrelatedAllocationVisits).toBe(0);
    // The same observer must catch a full-array filter even though it returns the correct one-row result.
    const selectedIds = pool.positions.map(({ position }) => inventoryStockPositionIdentity(position.key));
    expect(observedClaim.allocations.filter(({ position }) => selectedIds.includes(inventoryStockPositionIdentity(position))))
      .toEqual([allocations[0]]);
    expect(unrelatedAllocationVisits).toBe(allocationCount - 1);
    let unrelatedVisits = 0;
    const originalGet = Map.prototype.get;
    const originalHas = Map.prototype.has;
    const gets = vi.spyOn(Map.prototype, "get").mockImplementation(function (
      this: Map<unknown, unknown>, key: unknown
    ): unknown {
      if (typeof key === "string" && unrelated.has(key)) unrelatedVisits += 1;
      return originalGet.call(this, key);
    });
    const checks = vi.spyOn(Map.prototype, "has").mockImplementation(function (
      this: Map<unknown, unknown>, key: unknown
    ): boolean {
      if (typeof key === "string" && unrelated.has(key)) unrelatedVisits += 1;
      return originalHas.call(this, key);
    });
    try {
      const physical = await readInventoryScopedStockAvailability({
        storage, catalog, selector: selected, itemRevisionId: "item-a-v2", atEpochMs: time2,
      });
      expect(physical.exactlyAllocatedUsable).toEqual(parseQuantity("1", "piece"));
      expect(physical.unallocatedUsablePhysical).toEqual(parseQuantity("1", "piece"));
      const plan = await inventory.read.planAllocation({
        selector: selected, amount: stockAmount("1", "piece"),
        method: InventoryAllocationMethod.Fifo, atEpochMs: time2,
      });
      expect(plan.lines).toHaveLength(1);
      expect(plan.lines[0]?.position.placementNodeId).toBe("claim-bin-0");
      expect(plan.shortfall).toEqual(parseQuantity("0", "piece"));
    } finally {
      gets.mockRestore();
      checks.mockRestore();
    }
    console.info(JSON.stringify({ allocationCount, unrelatedVisits }));
    expect(unrelatedVisits).toBe(0);
    expect(pool.reservations).toHaveLength(1);
    expect(pool.reservations[0]?.allocations).toEqual([allocations[0]]);
    expect(full?.allocations).toHaveLength(allocationCount);
    expect(await inventory.read.reservation("wide")).toEqual(full);
    const twoPositions = storage.readSegmentedStockPool({
      ...request, selector: { itemId: "item-a", placementNodeIds: ["claim-bin-0", "claim-bin-1"] },
    });
    expect(twoPositions.reservations).toHaveLength(1);
    expect(twoPositions.reservations[0]?.allocations).toEqual(allocations.slice(0, 2));
    expect(storage.readSegmentedStockPool({
      ...request, selector: { itemId: "item-a", placementNodeIds: ["no-stock"] }, exactHoldsOnly: false,
    }).reservations).toEqual([]);
    const own = await inventory.read.planAllocation({
      selector: selected, reservationId: "wide", amount: stockAmount("2", "piece"),
      method: InventoryAllocationMethod.Fifo, atEpochMs: time2,
    });
    expect(own.shortfall).toEqual(parseQuantity("0", "piece"));
    await inventory.reservations.release({
      operationId: "wide-release", reservationId: "wide", occurredAtEpochMs: time3,
    });
    expect(storage.readSegmentedStockPool({ ...request, reservationAtEpochMs: time3 }).reservations).toEqual([]);
    expect(storage.readSegmentedStockPool(request).reservations[0]?.allocations).toEqual([allocations[0]]);
    expect(pool.reservations[0]?.status).toBe(InventoryReservationStatus.Active);
  });

  it("publishes immutable pool claims and returns only local exact holds at historical times", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    for (const bin of ["store", "other"]) {
      await inventory.stock.receive({
        operationId: `stock-${bin}`, occurredAtEpochMs: time0,
        to: loosePosition(bin), amount: stockAmount("3", "piece"),
      });
      await inventory.reservations.reserve({
        operationId: `claim-${bin}`, reservationId: bin, itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a", placementNodeIds: [bin] },
        requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
      });
      await inventory.reservations.allocateByPolicy({
        operationId: `allocate-${bin}`, reservationId: bin,
        occurredAtEpochMs: time1, method: InventoryAllocationMethod.Fifo,
      });
    }
    await inventory.reservations.reserve({
      operationId: "claim-broad", reservationId: "broad", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a" }, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
    });
    const request = { selector, itemRevisionId: "item-a-v2", exactHoldsOnly: true, reservationAtEpochMs: time1 };
    const [current, ...otherClaims] = storage.readSegmentedStockPool(request).reservations;
    expect(otherClaims).toEqual([]);
    const allocation = current?.allocations[0];
    expect(current?.reservationId).toBe("store");
    expect(allocation).toBeDefined();
    expect(allocation).toEqual({
      position: { ...loosePosition("store"), itemRevisionId: "item-a-v2" },
      quantity: parseQuantity("1", "piece"),
    });
    await inventory.reservations.release({
      operationId: "close-local-hold", reservationId: "store", occurredAtEpochMs: time2,
    });
    expect(storage.readSegmentedStockPool({ ...request, reservationAtEpochMs: time2 }).reservations).toEqual([]);
    const earlier = storage.readSegmentedStockPool(request);
    expect(earlier.reservations).toMatchObject([{
      reservationId: "store", status: InventoryReservationStatus.Active,
      allocations: [{ position: loosePosition("store"), quantity: parseQuantity("1", "piece") }],
    }]);
    // Releasing current authority must preserve the captured and historical claim values.
    expect(current).toEqual(earlier.reservations[0]);
    expect(current).toMatchObject({
      reservationId: "store", status: InventoryReservationStatus.Active,
      allocations: [{ position: loosePosition("store"), quantity: parseQuantity("1", "piece") }],
    });
    const emptyRequest = { ...request, selector: inventoryStockSelector("item-a", {
      placementNodeIds: ["empty"], itemRevisionIds: ["item-a-v2"],
    }) };
    expect(storage.readSegmentedStockPool(emptyRequest)).toEqual({ positions: [], reservations: [] });
    expect(storage.readSegmentedStockPool({ ...emptyRequest, exactHoldsOnly: false }).reservations)
      .toMatchObject([{ reservationId: "broad" }]);
  });

  it("returns exact holds for the requested revision in current and historical pool reads", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    for (const revision of ["item-a-v1", "item-a-v2"]) {
      await inventory.stock.receive({
        operationId: `stock-${revision}`, occurredAtEpochMs: time0, itemRevisionId: revision,
        to: loosePosition("store", { lotId: revision }), amount: stockAmount("2", "piece"),
      });
      await inventory.reservations.reserve({
        operationId: `claim-${revision}`, reservationId: revision, itemRevisionId: revision,
        selector: { itemId: "item-a", placementNodeIds: ["store"], itemRevisionIds: [revision] },
        requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
      });
      await inventory.reservations.allocateByPolicy({
        operationId: `allocate-${revision}`, reservationId: revision,
        occurredAtEpochMs: time1, method: InventoryAllocationMethod.Fifo,
      });
    }
    const request = {
      selector: inventoryStockSelector("item-a", { placementNodeIds: ["store"] }),
      itemRevisionId: "item-a-v2", exactHoldsOnly: true, reservationAtEpochMs: time1,
    };
    expect(storage.readSegmentedStockPool(request).reservations).toMatchObject([{ reservationId: "item-a-v2" }]);
    await inventory.reservations.release({
      operationId: "release-v2", reservationId: "item-a-v2", occurredAtEpochMs: time2,
    });
    expect(storage.readSegmentedStockPool(request).reservations).toMatchObject([{ reservationId: "item-a-v2" }]);
    expect(storage.readSegmentedStockPool({ ...request, reservationAtEpochMs: time2 }).reservations).toEqual([]);
  });

  it("returns distinct active broad representatives at pre-epoch current and historical cuts", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, undefined, clockAt(-500));
    await inventory.stock.receive({
      operationId: "receive-archived-stock", occurredAtEpochMs: -4_000,
      to: loosePosition("store"), amount: stockAmount("3", "piece"),
    });
    for (const [id, time, expiry] of [["first", -3_000, 1_000], ["second", -2_000, 2_000], ["third", -1_000, 3_000]] as const) {
      await inventory.reservations.reserve({
        operationId: `reserve-${id}`, reservationId: id, itemRevisionId: "item-a-v2",
        selector, requested: parseQuantity("1", "piece"), createdAtEpochMs: time, expiresAtEpochMs: expiry,
      });
    }
    const request = { selector, itemRevisionId: "item-a-v2", exactHoldsOnly: false };
    /** The current cut permits any deterministic pair of distinct active broad claims. */
    const currentIds = storage.readSegmentedStockPool({ ...request, reservationAtEpochMs: -500 }).reservations.map(
      /** Compare public claim identities without constraining the internal sampling order. */
      ({ reservationId }) => reservationId,
    );
    expect(currentIds).toHaveLength(2);
    expect(new Set(currentIds).size).toBe(2);
    for (const reservationId of currentIds) expect(["first", "second", "third"]).toContain(reservationId);
    expect(storage.readSegmentedStockPool({ ...request, reservationAtEpochMs: -500 }).reservations.map(
      /** Repeated reads at this same cut retain the deterministic pair. */
      ({ reservationId }) => reservationId,
    )).toEqual(currentIds);
    expect(storage.readSegmentedStockPool({ ...request, reservationAtEpochMs: -1_500 }).reservations.map(({ reservationId }) => reservationId))
      .toEqual(["first", "second"]);
  });

  it("samples default preview time after reading the published claim revision", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    let now = time1;
    const inventory = createTestInventory(storage, undefined, { nowEpochMs: () => now });
    await receiveKnownLots(inventory);
    const readHead = storage.readSegmentedStockHead.bind(storage);
    const planning: InventorySegmentedStockPlanningCapability = storage;
    vi.spyOn(planning, "readSegmentedStockHead").mockImplementationOnce(async () => {
      // The async adapter yields while another client publishes a newer hold.
      await Promise.resolve();
      now = time2;
      await inventory.reservations.reserve({
        operationId: "claim-preview", reservationId: "preview", itemRevisionId: "item-a-v2",
        selector: { itemId: "item-a", lotIds: ["old"] },
        requested: parseQuantity("2", "piece"), createdAtEpochMs: time2,
      });
      await inventory.reservations.allocateByPolicy({
        operationId: "allocate-preview", reservationId: "preview", occurredAtEpochMs: time2,
        method: InventoryAllocationMethod.Fifo,
      });
      return readHead();
    });
    const request = { selector, amount: stockAmount("1", "piece"), method: InventoryAllocationMethod.Fifo };
    const current = await inventory.read.planAllocation(request);
    expect(current.lines[0]?.position.lotId).toBe("young");
    const historical = await inventory.read.planAllocation({ ...request, atEpochMs: time1 });
    expect(historical.lines[0]?.position.lotId).toBe("old");
  });

  it("keeps current and earlier exact holds distinct after a claim closes", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await receiveKnownLots(inventory);
    await inventory.reservations.reserve({
      operationId: "reserve-old", reservationId: "old-only", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", lotIds: ["old"] },
      requested: parseQuantity("2", "piece"), createdAtEpochMs: time1,
    });
    await inventory.reservations.allocateByPolicy({
      operationId: "allocate-old", reservationId: "old-only",
      occurredAtEpochMs: time1, method: InventoryAllocationMethod.Fifo,
    });
    await inventory.reservations.release({
      operationId: "close-old", reservationId: "old-only", occurredAtEpochMs: time2,
    });
    const readWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("whole world"));
    const request = { selector, amount: stockAmount("1", "piece"), method: InventoryAllocationMethod.Fifo };
    const before = await inventory.read.planAllocation({ ...request, atEpochMs: time1 });
    const after = await inventory.read.planAllocation({ ...request, atEpochMs: time3 });
    expect(before.lines[0]?.position.lotId).toBe("young");
    expect(after.lines[0]?.position.lotId).toBe("old");
    expect(readWorld).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "excludes mid-batch positive-primary rows with negative independent debt from physical picks while validating final aggregate sign (canonical=%s)",
    async (canonical) => {
      const catalog = measuredItemCatalog("pieces");
      const missingLot = inventoryStockSelector("measured", {
        placementNodeIds: ["store"],
        lotIds: ["missing-lot"],
      });
      /** Run the same physical reports against a freshly seeded pool. */
      const runBatch = async (middleSelector: ReturnType<typeof inventoryStockSelector>, includeSettlement: boolean) => {
        const storage = policyPickingStorage(canonical);
        const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
        await inventory.stock.receive({
          operationId: "mixed-batch-receive-unlabelled",
          occurredAtEpochMs: time0,
          to: { itemId: "measured", placementNodeId: "store" },
          amount: measuredStockAmount("3", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]),
        });
        await inventory.stock.receive({
          operationId: "mixed-batch-receive-witness",
          occurredAtEpochMs: time1,
          to: { itemId: "measured", placementNodeId: "store", lotId: "witness-lot" },
          amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]),
        });
        const requests = [
          {
            requestId: "req-1-debt",
            selector: missingLot,
            amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: "2", unit: "kg" }]),
            method: InventoryAllocationMethod.Fifo,
          },
          {
            requestId: "req-2-middle",
            selector: middleSelector,
            amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]),
            method: InventoryAllocationMethod.Fifo,
          },
          ...(includeSettlement
            ? [{
                requestId: "req-3-settle",
                selector: missingLot,
                amount: measuredStockAmount("3", "piece", [{ axisId: "weight", value: "1", unit: "kg" }]),
                method: InventoryAllocationMethod.Fifo,
              }]
            : []),
        ];
        return inventory.stock.transferManyByPolicy({
          operationId: "mixed-batch-transfer",
          occurredAtEpochMs: time2,
          toPlacementNodeId: "out",
          requests,
        });
      };

      const broadResult = await runBatch(
        inventoryStockSelector("measured", { placementNodeIds: ["store"] }),
        true,
      );
      const narrowResult = await runBatch(
        inventoryStockSelector("measured", { placementNodeIds: ["store"], lotIds: ["witness-lot"] }),
        true,
      );
      expect(broadResult.allocations).toEqual(narrowResult.allocations);
      expect(broadResult.allocations[1]?.lines).toMatchObject([{ position: { lotId: "witness-lot" } }]);
      expect(broadResult.event.stockEffects).toEqual(narrowResult.event.stockEffects);

      await expect(
        runBatch(inventoryStockSelector("measured", { placementNodeIds: ["store"] }), false),
      ).rejects.toThrow("cannot be negative while primary is positive");
    },
  );

  it("throws InventoryExactAllocationLimitError instead of recording an empty-witness pick when search overflows", async () => {
    const item = defineInventoryItem({
      itemId: "limit-measured",
      revisionId: "limit-measured-v1",
      primaryAxis: {
        axisId: "pieces",
        unit: unitCode("piece"),
        role: InventoryMeasurementAxisRole.Primary,
        requirement: InventoryMeasurementRequirement.Required,
      },
      independentAxes: [
        {
          axisId: "weight",
          unit: unitCode("kg"),
          role: InventoryMeasurementAxisRole.Independent,
          requirement: InventoryMeasurementRequirement.Required,
        },
      ],
      reservationAxisId: "pieces",
      tracking: {
        lot: InventoryTrackingRequirement.Optional,
        serial: InventoryTrackingRequirement.Forbidden,
      },
      qualifiedDimensions: [],
    });
    const pk2 = defineInventoryPackaging(
      {
        revisionId: "limit-pk2",
        itemId: item.itemId,
        itemRevisionId: item.revisionId,
        packageUnit: unitCode("pk2"),
        fixedContents: inventoryMeasurementVector(
          { axisId: "pieces", quantity: parseQuantity("2", "piece") },
          [{ axisId: "weight", quantity: parseQuantity("0.4", "kg") }],
        ),
      },
      item,
    );
    const pk3 = defineInventoryPackaging(
      {
        revisionId: "limit-pk3",
        itemId: item.itemId,
        itemRevisionId: item.revisionId,
        packageUnit: unitCode("pk3"),
        fixedContents: inventoryMeasurementVector(
          { axisId: "pieces", quantity: parseQuantity("3", "piece") },
          [{ axisId: "weight", quantity: parseQuantity("0.4", "kg") }],
        ),
      },
      item,
    );
    const catalog = defineInventoryCatalog({
      itemRevisions: [item],
      activeItemRevisionIds: { [item.itemId]: item.revisionId },
      packagingRevisions: [pk2, pk3],
    });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    const lines = Array.from({ length: 5005 }, (_, index) => ({
      to: { itemId: item.itemId, placementNodeId: "store", lotId: `lot-${index}`, packagingRevisionId: pk2.revisionId },
      amount: packageAmount(1, pk2.revisionId),
    }));
    for (let start = 0; start < lines.length; start += 1000) {
      await inventory.stock.receiveMany({
        operationId: `limit-receive-${start}`,
        occurredAtEpochMs: time0,
        lines: lines.slice(start, start + 1000),
      });
    }
    await inventory.stock.receive({
      operationId: "limit-receive-bad",
      occurredAtEpochMs: time1,
      to: { itemId: item.itemId, placementNodeId: "store", lotId: "bad", packagingRevisionId: pk3.revisionId },
      amount: packageAmount(1, pk3.revisionId),
    });
    await expect(
      inventory.stock.issueByPolicy({
        operationId: "limit-issue-incompatible",
        occurredAtEpochMs: time2,
        selector: inventoryStockSelector(item.itemId, { placementNodeIds: ["store"] }),
        amount: measuredStockAmount("10003", "piece", [{ axisId: "weight", value: "0.3", unit: "kg" }]),
        method: InventoryAllocationMethod.Fifo,
      }),
    ).rejects.toBeInstanceOf(InventoryExactAllocationLimitError);
  });

  it("refuses to turn a non-storable measured primary pick into an empty-witness Record transfer", async () => {
    const item = defineInventoryItem({
      itemId: "wide-pkg-item",
      revisionId: "wide-pkg-item-v1",
      primaryAxis: {
        axisId: "pieces",
        unit: unitCode("piece"),
        role: InventoryMeasurementAxisRole.Primary,
        requirement: InventoryMeasurementRequirement.Required,
      },
      independentAxes: [
        {
          axisId: "weight",
          unit: unitCode("kg"),
          role: InventoryMeasurementAxisRole.Independent,
          requirement: InventoryMeasurementRequirement.Required,
        },
      ],
      reservationAxisId: "pieces",
      tracking: {
        lot: InventoryTrackingRequirement.Optional,
        serial: InventoryTrackingRequirement.Forbidden,
      },
      qualifiedDimensions: [],
    });
    const widePkg = defineInventoryPackaging(
      {
        revisionId: "wide-pkg",
        itemId: item.itemId,
        itemRevisionId: item.revisionId,
        packageUnit: unitCode("pkg"),
        fixedContents: inventoryMeasurementVector(
          { axisId: "pieces", quantity: parseQuantity("1", "piece") },
          [{ axisId: "weight", quantity: parseQuantity("0.9007199254740991", "kg") }],
        ),
      },
      item,
    );
    const catalog = defineInventoryCatalog({
      itemRevisions: [item],
      activeItemRevisionIds: { [item.itemId]: item.revisionId },
      packagingRevisions: [widePkg],
    });
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(backing, catalog, undefined, InventoryDeficitPolicy.Record);
    await inventory.stock.receive({
      operationId: "wide-pkg-receive",
      occurredAtEpochMs: time0,
      to: { itemId: item.itemId, placementNodeId: "store", lotId: "wide-lot", packagingRevisionId: widePkg.revisionId },
      amount: packageAmount(10, widePkg.revisionId),
    });

    const beforeTransfer = await backing.readWorld();
    await expect(
      inventory.stock.transferByPolicy({
        operationId: "wide-pkg-transfer",
        occurredAtEpochMs: time1,
        selector: inventoryStockSelector(item.itemId, { placementNodeIds: ["store"] }),
        toPlacementNodeId: "out",
        amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "0.5", unit: "kg" }]),
        method: InventoryAllocationMethod.Fifo,
      }),
    ).rejects.toThrow("Accepted allocation cannot store its measured lines.");
    expect(await backing.readWorld()).toEqual(beforeTransfer);
    expect(await backing.readOperation("wide-pkg-transfer")).toBeUndefined();
    expect(await inventory.read.positions({ itemId: item.itemId, placementNodeIds: ["out"] })).toEqual([]);
  });

  it("caps complete-witness suffix capacity on two unmeasured lots followed by measured witnesses", async () => {
    const base = defineScalarInventoryItem({
      itemId: "measured",
      revisionId: "measured-v1",
      axisId: "weight",
      unit: "kg",
    });
    const item = defineInventoryItem({
      ...base,
      independentAxes: [{
        axisId: "volume",
        role: InventoryMeasurementAxisRole.Independent,
        unit: unitCode("L"),
        requirement: InventoryMeasurementRequirement.Optional,
      }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item],
      activeItemRevisionIds: { [item.itemId]: item.revisionId },
    });
    const inventory = createTestInventory(undefined, catalog, undefined, InventoryDeficitPolicy.Record);
    const lots: readonly [string, ReturnType<typeof stockAmount>][] = [
      ["dry-1", stockAmount("5", "kg")],
      ["dry-2", stockAmount("5", "kg")],
      ["m-3", measuredStockAmount("1", "kg", [{ axisId: "volume", value: "0.2", unit: "L" }])],
      ["m-4", measuredStockAmount("2", "kg", [{ axisId: "volume", value: "0.3", unit: "L" }])],
    ];
    for (const [index, [lotId, received]] of lots.entries()) {
      await inventory.stock.receive({
        operationId: `budget-suffix-rx-${index}`,
        occurredAtEpochMs: time0 + index,
        to: { itemId: item.itemId, placementNodeId: "store", lotId },
        amount: received,
      });
    }
    const moved = await inventory.stock.transferByPolicy({
      operationId: "budget-suffix-transfer",
      occurredAtEpochMs: time2,
      toPlacementNodeId: "room",
      selector: { itemId: item.itemId, placementNodeIds: ["store"] },
      method: InventoryAllocationMethod.Fifo,
      amount: measuredStockAmount("5.000001", "kg", [{ axisId: "volume", value: "0.3", unit: "L" }]),
    });
    expect(moved.event.unwitnessedStockMovements).toBeUndefined();
    expect(
      moved.event.stockEffects
        .filter(({ position }) => position.placementNodeId === "store")
        .map(({ position, measurementsDelta }) => [position.lotId, measurementsDelta.primary.quantity])
    ).toEqual([
      ["dry-1", parseQuantity("-3.000001", "kg")],
      ["m-4", parseQuantity("-2.000000", "kg")],
    ]);
  });

  it("intersects item revision and placement indexes when computing single-bin deficit burden", async () => {
    const inventory = createTestInventory(undefined, undefined, undefined, InventoryDeficitPolicy.Record);
    for (let index = 0; index < 40; index += 1) {
      await inventory.stock.receive({
        operationId: `deficit-idx-rx-${index}`,
        occurredAtEpochMs: time0,
        to: loosePosition(`bin-${index}`),
        amount: stockAmount("5", "piece"),
      });
    }
    for (let index = 0; index < 12; index += 1) {
      await inventory.stock.receive({
        operationId: `older-revision-bin-0-${index}`, occurredAtEpochMs: time0,
        to: loosePosition("bin-0", { lotId: `older-${index}` }),
        amount: packageAmount(1, "item-a-box-20-v1"),
      });
    }
    await inventory.stock.issue({
      operationId: "deficit-idx-issue-0",
      occurredAtEpochMs: time1,
      from: loosePosition("bin-0", { lotId: "DEFICIT-0" }),
      amount: stockAmount("2", "piece"),
    });
    const world = await inventory.read.world();
    let positionReads = 0;
    const countingPositions: Record<string, typeof world.projection.positions[string]> = {};
    for (const [key, value] of Object.entries(world.projection.positions)) {
      Object.defineProperty(countingPositions, key, {
        enumerable: true,
        get() {
          positionReads += 1;
          return value;
        },
      });
    }
    const bin0Key = { ...loosePosition("bin-0"), itemRevisionId: "item-a-v2" };
    const scopedBurden = applyInventoryRecordedDeficitBurden({
      projection: { ...world.projection, positions: countingPositions },
      itemRevisionId: "item-a-v2",
      axisId: "pieces",
      unit: unitCode("piece"),
      placementNodeIds: ["bin-0"],
      lines: [{ position: bin0Key, capacity: { amountMinor: 5n, decimals: 0, unit: unitCode("piece") } }],
    });
    expect(scopedBurden.recordedDeficit).toEqual({ amountMinor: 2n, decimals: 0, unit: unitCode("piece") });
    expect(scopedBurden.capacityByPositionIdentity.get(inventoryStockPositionIdentity(bin0Key)))
      .toEqual({ amountMinor: 3n, decimals: 0, unit: unitCode("piece") });
    expect(positionReads).toBeLessThan(10);
  });

  it("leaves unreserved fixed packages available on the primary axis when another box holds an independent-axis claim", async () => {
    const base = defineScalarInventoryItem({
      itemId: "boxed-held",
      revisionId: "boxed-held-v1",
      axisId: "pieces",
      unit: "piece",
    });
    const item = defineInventoryItem({
      ...base,
      independentAxes: [{
        axisId: "weight",
        role: InventoryMeasurementAxisRole.Independent,
        unit: unitCode("kg"),
        requirement: InventoryMeasurementRequirement.Optional,
      }],
      reservationAxisId: "weight",
    });
    const pack = defineInventoryPackaging(
      {
        revisionId: "boxed-held-pack",
        itemId: item.itemId,
        itemRevisionId: item.revisionId,
        packageUnit: unitCode("box"),
        fixedContents: inventoryMeasurementVector(
          { axisId: "pieces", quantity: parseQuantity("1", "piece") },
          [{ axisId: "weight", quantity: parseQuantity("3", "kg") }],
        ),
      },
      item,
    );
    const catalog = defineInventoryCatalog({
      itemRevisions: [item],
      activeItemRevisionIds: { [item.itemId]: item.revisionId },
      packagingRevisions: [pack],
    });
    const inventory = createTestInventory(undefined, catalog);
    const boxed = { itemId: item.itemId, placementNodeId: "store", packagingRevisionId: pack.revisionId };
    await inventory.stock.receive({
      operationId: "boxed-held-rx",
      occurredAtEpochMs: time0,
      to: boxed,
      amount: packageAmount(2, pack.revisionId),
    });
    const [boxedPos] = await inventory.read.positions({ itemId: item.itemId, placementNodeIds: ["store"] });
    if (boxedPos === undefined) throw new Error("Expected boxed position.");
    await inventory.reservations.reserve({
      reservationId: "boxed-held-claim",
      operationId: "boxed-held-reserve",
      itemRevisionId: item.revisionId,
      createdAtEpochMs: time1,
      selector: { itemId: item.itemId, placementNodeIds: ["store"] },
      requested: parseQuantity("3", "kg"),
    });
    await inventory.reservations.allocate({
      operationId: "boxed-held-allocate",
      reservationId: "boxed-held-claim",
      occurredAtEpochMs: time1,
      allocations: [{ position: boxedPos.key, quantity: parseQuantity("3", "kg") }],
    });
    const preview = await inventory.read.planAllocation({
      selector: { itemId: item.itemId, placementNodeIds: ["store"] },
      method: InventoryAllocationMethod.Fifo,
      amount: stockAmount("1", "piece"),
      atEpochMs: time2,
    });
    expect(preview.shortfall).toEqual(parseQuantity("0", "piece"));
    expect(preview.lines).toMatchObject([{
      position: boxed,
      allocatedPrimary: parseQuantity("1", "piece"),
    }]);
  });
});

it("intersects declared qualified dimensions before visiting reservation intervals", /** Measure a live interval-local traversal boundary against narrow and broad controls. */ async () => {
  const count = 64;
  const item = defineScalarInventoryItem({ itemId: "dimension-item", revisionId: "dimension-item-v1", unit: "piece",
    qualifiedDimensions: [
      { dimensionId: "channel", description: "A common first constraint." },
      { dimensionId: "grade", description: "The distinct value that must narrow discovery." },
      { dimensionId: "optional", description: "An independently absent or present dimension." },
    ] });
  const catalog = defineInventoryCatalog({ itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } });
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createTestInventory(storage, catalog);
  /** Each ordinary row shares placement and channel but has one distinct grade. */
  const positions = Array.from({ length: count }, (_, index) => ({
    itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "dimension-store",
    qualifiedDimensions: [{ dimensionId: "channel", valueId: "same" }, { dimensionId: "grade", valueId: String(index) }],
  }));
  const absent = { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "dimension-store",
    qualifiedDimensions: [{ dimensionId: "channel", valueId: "same" }] };
  const present = { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "dimension-store",
    qualifiedDimensions: [{ dimensionId: "channel", valueId: "other" }, { dimensionId: "optional", valueId: "marked" }] };
  await inventory.stock.receiveMany({ operationId: "dimension-stock", occurredAtEpochMs: time0,
    lines: [...positions, absent, present].map((to) => ({ to, amount: stockAmount("3", "piece") })) });
  for (let index = 0; index < count; index += 1) {
    await inventory.reservations.reserve({ operationId: "dimension-reserve-" + index, reservationId: "dimension-" + index,
      itemRevisionId: item.revisionId, selector: { itemId: item.itemId, placementNodeIds: ["dimension-store"],
        qualifiedDimensions: [{ dimensionId: "channel", valueIds: ["same"] }, { dimensionId: "grade", valueIds: [String(index)] }] },
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
  }
  const query = { positions: positions.map((position) => ({ position, ancestry: ["dimension-store"] })), atEpochMs: time1 };
  /** Publicly produced lifecycle rows feed the same real interval index used by durable storage. */
  const claimIds = new Set(Array.from({ length: count }, (_, index) => "dimension-" + index));
  /** Snapshot only real lifecycle publications; no reservation rows are synthesized or mutated. */
  const measuredBook = (await storage.readWorld()).reservations;
  /** Exercise the shared interval implementation with instance-local method spies. */
  const measuredIndex = new InMemoryInventoryReservationIndex(measuredBook,
    /** Resolve only dimensions declared by this real immutable fixture revision. */
    (revisionId) => catalog.itemRevision(revisionId).qualifiedDimensions.map((dimension) => dimension.dimensionId));
  const firstPosition = positions[0];
  if (firstPosition === undefined) throw new Error("Expected the first qualified stock position.");
  /** One narrow position provides a one-candidate positive control before the complete frontier query. */
  const narrowQuery = { positions: [{ position: firstPosition, ancestry: ["dimension-store"] }], atEpochMs: time1 };
  /** This actual published interval identifies a present placement alternative in the shared index recipe. */
  const namedInterval = measuredIndex["intervals"].get("dimension-reserve-0");
  if (namedInterval === undefined) throw new Error("Expected the publicly reserved first dimension interval.");
  /** Count a real membership check on both unfiltered and active-alternative index implementations. */
  const entryKey = inventoryReservationIndexClauses(narrowQuery,
    (revisionId) => catalog.itemRevision(revisionId).qualifiedDimensions.map((dimension) => dimension.dimensionId))
    .find((clause) => clause.groups.length > 1)?.groups[0]?.keys.find(
      /** An absent wildcard is not an observable candidate check after active filtering. */
      (key) => namedInterval.keys.has(key),
    );
  if (entryKey === undefined) throw new Error("Expected a present broad-claim placement membership boundary.");
  /** Count only this index's interval-local first-group checks, not unrelated Set operations or iterator internals. */
  let placementMembershipChecks = 0;
  const checks = [...measuredIndex["intervals"].values()].map(
    /** Preserve the retained interval's membership semantics while observing its existing traversal check. */
    (interval) => {
      const has = interval.keys.has.bind(interval.keys);
      return vi.spyOn(interval.keys, "has").mockImplementation(
        /** The present placement alternative is tested once for each unvisited yielded candidate in this fixture. */
        (key) => {
          if (key === entryKey) placementMembershipChecks += 1;
          return has(key);
        });
    });
  /** Observe candidates as they leave a posting, before any qualified intersection rejects them. */
  let postingCandidateVisits = 0;
  let observingCandidates = false;
  const nativeHas = Set.prototype.has;
  const candidates = vi.spyOn(Set.prototype, "has").mockImplementation(function <Value>(this: Set<Value>, value: Value) {
    if (observingCandidates && typeof value === "string" && nativeHas.call(claimIds, value)) postingCandidateVisits += 1;
    return nativeHas.call(this, value);
  });
  /** Keep observations local to this measured index, excluding the independent durable result comparison. */
  const measuredQuery = (input: Parameters<typeof measuredIndex.query>[0]) => {
    observingCandidates = true;
    try { return measuredIndex.query(input); }
    finally { observingCandidates = false; }
  };
  let narrowCandidateVisits = 0;
  let broadCandidateVisits = 0;
  /** Separate positive-control counts from the original complete-frontier work budget. */
  let narrowMembershipChecks = 0;
  /** Keep the broad positive-control measurement separate from the bounded frontier. */
  let broadMembershipChecks = 0;
  try {
    expect(measuredQuery(narrowQuery).operations.map((operation) => operation.reservationId)).toEqual(["dimension-0"]);
    narrowCandidateVisits = postingCandidateVisits;
    expect(narrowCandidateVisits).toBe(1);
    postingCandidateVisits = 0;
    narrowMembershipChecks = placementMembershipChecks;
    expect(narrowMembershipChecks).toBe(1);
    placementMembershipChecks = 0;
    /** A real deficit-pool query deliberately removes grade restrictions and must check all retained claims. */
    const broadQuery = { positions: [{ position: firstPosition, ancestry: ["dimension-store"], deficitPool: true }], atEpochMs: time1 };
    const broad = measuredQuery(broadQuery);
    broadCandidateVisits = postingCandidateVisits;
    expect(broadCandidateVisits).toBe(count);
    expect(broadCandidateVisits).toBeGreaterThan(narrowCandidateVisits);
    postingCandidateVisits = 0;
    expect(broad).toEqual(storage.querySegmentedReservations(broadQuery));
    expect(broad.operations.map((operation) => operation.reservationId).sort()).toEqual([...claimIds].sort());
    broadMembershipChecks = placementMembershipChecks;
    expect(broadMembershipChecks).toBe(count);
    expect(broadMembershipChecks).toBeGreaterThan(narrowMembershipChecks);
    placementMembershipChecks = 0;
    const selected = measuredQuery(query);
    expect(selected).toEqual(storage.querySegmentedReservations(query));
    expect(selected.operations.map((operation) => operation.reservationId).sort()).toEqual([...claimIds].sort());
  } finally {
    candidates.mockRestore();
    for (const check of checks) check.mockRestore();
  }
  console.info(JSON.stringify({ qualifiedPositionCount: count, narrowCandidateVisits, broadCandidateVisits, postingCandidateVisits,
    narrowMembershipChecks, broadMembershipChecks, placementMembershipChecks }));
  expect(postingCandidateVisits).toBeGreaterThan(0);
  expect(postingCandidateVisits).toBeLessThanOrEqual(count * 2);
  expect(placementMembershipChecks).toBeGreaterThan(0);
  expect(placementMembershipChecks).toBeLessThanOrEqual(count * 2);
  /** Wildcards and constraints on another dimension must remain complete for the same physical row. */
  const controls = [
    { id: "wildcard", qualifiedDimensions: undefined },
    { id: "other-dimension", qualifiedDimensions: [{ dimensionId: "channel", valueIds: ["same"] }] },
    { id: "present-grade", qualifiedDimensions: [{ dimensionId: "grade", kind: InventoryOptionalIdentityConstraintKind.Present }] },
    { id: "absent-optional", qualifiedDimensions: [{ dimensionId: "optional", kind: InventoryOptionalIdentityConstraintKind.Absent }] },
    { id: "multiple-grades", qualifiedDimensions: [{ dimensionId: "grade", valueIds: ["0", "1"] }] },
    { id: "present-optional", qualifiedDimensions: [{ dimensionId: "optional", kind: InventoryOptionalIdentityConstraintKind.Present }] },
    { id: "absent-grade", qualifiedDimensions: [{ dimensionId: "grade", kind: InventoryOptionalIdentityConstraintKind.Absent }] },
  ];
  for (const control of controls) {
    await inventory.reservations.reserve({ operationId: "control-" + control.id, reservationId: control.id,
      itemRevisionId: item.revisionId, selector: { itemId: item.itemId, placementNodeIds: ["dimension-store"],
        ...(control.qualifiedDimensions === undefined ? {} : { qualifiedDimensions: control.qualifiedDimensions }) },
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
  }
  const first = positions[0];
  if (first === undefined) throw new Error("Expected one qualified position.");
  const before = storage.readSegmentedStockHead();
  const noWorld = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Qualified reservation discovery read the whole world."));
  const atFirst = storage.querySegmentedReservations({ positions: [{ position: first, ancestry: ["dimension-store"] }], atEpochMs: time1 });
  expect(atFirst.operations.map((operation) => operation.reservationId).sort()).toEqual(
    ["dimension-0", "wildcard", "other-dimension", "present-grade", "absent-optional", "multiple-grades"].sort());
  expect(storage.querySegmentedReservations({ positions: [{ position: absent, ancestry: ["dimension-store"] }], atEpochMs: time1 })
    .operations.map((operation) => operation.reservationId).sort()).toEqual(["wildcard", "other-dimension", "absent-optional", "absent-grade"].sort());
  expect(storage.querySegmentedReservations({ positions: [{ position: present, ancestry: ["dimension-store"] }], atEpochMs: time1 })
    .operations.map((operation) => operation.reservationId).sort()).toEqual(["wildcard", "present-optional", "absent-grade"].sort());
  expect(storage.querySegmentedReservations({ positions: [{ position: first, ancestry: ["dimension-store"], deficitPool: true }], atEpochMs: time1 })
    .operations.map((operation) => operation.reservationId).sort()).toEqual([...claimIds, ...controls.map((control) => control.id)].sort());
  expect(storage.readSegmentedStockHead()).toEqual(before);
  expect(noWorld).not.toHaveBeenCalled();
  noWorld.mockRestore();
  await inventory.reservations.release({ operationId: "dimension-release-0", reservationId: "dimension-0", occurredAtEpochMs: time2 });
  expect(storage.querySegmentedReservations({ positions: [{ position: first, ancestry: ["dimension-store"] }], atEpochMs: time1 })
    .operations.some((operation) => operation.reservationId === "dimension-0")).toBe(true);
  expect(storage.querySegmentedReservations({ positions: [{ position: first, ancestry: ["dimension-store"] }], atEpochMs: time2 })
    .operations.some((operation) => operation.reservationId === "dimension-0")).toBe(false);
  const world = await storage.readWorld();
  const rebuilt = new InMemoryInventoryReservationIndex(world.reservations,
    (revisionId) => catalog.itemRevision(revisionId).qualifiedDimensions.map((dimension) => dimension.dimensionId));
  expect(rebuilt.query(query)).toEqual(storage.querySegmentedReservations(query));
});

it("bounds a newly connected claim group before expanding every claim over revision-wide stock", /** Calibrate selector observation before measuring early component rejection. */ async () => {
  const catalog = createTabletCatalog();
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createTestInventory(storage, catalog);
  const positionCount = 1024;
  await inventory.stock.receiveMany({ operationId: "component-stock", occurredAtEpochMs: time0,
    lines: Array.from({ length: positionCount }, (_, index) => ({
      to: loosePosition("component-store", { lotId: "component-lot-" + String(index).padStart(4, "0") }),
      amount: stockAmount("2", "piece"),
    })) });
  /** More than the solver limit is valid while each claim has a disconnected one-lot component. */
  for (let index = 0; index < 129; index += 1) {
    await inventory.reservations.reserve({ operationId: "disconnected-create-" + index, reservationId: "disconnected-" + index,
      itemRevisionId: "item-a-v2", selector: { itemId: "item-a", placementNodeIds: ["component-store"],
        lotIds: ["component-lot-" + String(index).padStart(4, "0")] },
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
  }
  const world = await storage.readWorld();
  expect(Object.keys(world.reservations.reservations)).toHaveLength(129);
  /** This supported new claim joins all one-lot components through its real broad capacity. */
  const reservation = { operationId: "connect-components", reservationId: "connected-new", itemRevisionId: "item-a-v2",
    selector: { itemId: "item-a", placementNodeIds: ["component-store"] },
    requested: parseQuantity("1", "piece"), createdAtEpochMs: time2 };
  const originalMatches = selectorRules.inventoryStockPositionMatchesNormalizedSelector;
  /** Count exact selector checks independently of interval-index membership instrumentation. */
  let selectorVisits = 0;
  /** A valid narrow creation proves that the shared semantic matcher spy actually observes planner work. */
  let positiveSelectorVisits = 0;
  const matches = vi.spyOn(selectorRules, "inventoryStockPositionMatchesNormalizedSelector").mockImplementation((...args) => {
    selectorVisits += 1;
    return originalMatches(...args);
  });
  try {
    const positive = createInventoryReservation({ catalog, projection: world.projection, book: world.reservations,
      reservation: {
        ...reservation,
        /** This pure planner result is separate from the broad command whose early bound is measured. */
        operationId: "component-selector-positive", reservationId: "component-selector-positive",
        /** Two pieces on this real lot can satisfy its existing one-piece claim and this new one-piece claim. */
        selector: { ...reservation.selector, lotIds: ["component-lot-0000"] },
      }, nowEpochMs: time2 });
    expect(positive.replayed).toBe(false);
    expect(positive.reservation.requested).toEqual(parseQuantity("1", "piece"));
    positiveSelectorVisits = selectorVisits;
    expect(positiveSelectorVisits).toBeGreaterThan(0);
    selectorVisits = 0;
    expect(() => createInventoryReservation({ catalog, projection: world.projection, book: world.reservations,
      reservation, nowEpochMs: time2 })).toThrow("too many claims");
  } finally {
    matches.mockRestore();
  }
  console.info(JSON.stringify({ componentStockPositions: positionCount, positiveSelectorVisits, selectorVisits }));
  expect(selectorVisits).toBeLessThanOrEqual(512);
  const head = storage.readSegmentedStockHead();
  await expect(inventory.reservations.reserve(reservation)).rejects.toThrow("too many claims");
  expect(await storage.readOperation(reservation.operationId)).toBeUndefined();
  expect(storage.readSegmentedStockHead()).toEqual(head);
// The setup publishes 129 independent claims before the measured component-discovery call.
}, 20_000);


describe("captured reservation authority after a public clock rollback", /** Compare supported public producers at both exact lifecycle cuts. */ () => {
  it.each([
    { canonical: false, shortage: false }, { canonical: true, shortage: false },
    { canonical: false, shortage: true }, { canonical: true, shortage: true },
  ])("uses authoritative publication-cut claims after a clock rollback (canonical=$canonical, shortage=$shortage)", /** Keep per-claim chronology valid while the reopened durable record clock moves backward. */ async ({ canonical, shortage }) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    /** Every initial operation has a legal occurrence at or before this safe record instant. */
    const time4 = time3 + 1;
    const seed = createTestInventory(storage, undefined, clockAt(time4));
    const a = { ...loosePosition("A"), itemRevisionId: "item-a-v2" };
    const b = { ...loosePosition("B"), itemRevisionId: "item-a-v2" };
    const selected = inventoryStockSelector("item-a", { itemRevisionIds: ["item-a-v2"], placementNodeIds: ["A"] });
    await seed.stock.receiveMany({ operationId: "clock-stock", occurredAtEpochMs: time0, lines: [
      { to: a, amount: stockAmount("10", "piece") },
      { to: b, amount: stockAmount("10", "piece") },
    ] });
    await seed.reservations.reserve({ operationId: "clock-peer", reservationId: "peer", itemRevisionId: "item-a-v2",
      selector: inventoryStockSelector("item-a", { itemRevisionIds: ["item-a-v2"], placementNodeIds: ["A", "B"] }),
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1 });
    await seed.reservations.allocate({ operationId: "clock-peer-a", reservationId: "peer", occurredAtEpochMs: time1,
      allocations: [{ position: a, quantity: parseQuantity("1", "piece") }] });
    await seed.reservations.reserve({ operationId: "clock-target", reservationId: "target", itemRevisionId: "item-a-v2",
      selector: selected, requested: parseQuantity("8", "piece"), createdAtEpochMs: time1 });
    await seed.reservations.allocate({ operationId: "clock-peer-b", reservationId: "peer", occurredAtEpochMs: time2,
      allocations: [{ position: b, quantity: parseQuantity("1", "piece") }] });
    await seed.reservations.release({ operationId: "clock-peer-release", reservationId: "peer", occurredAtEpochMs: time4 });
    await seed.reservations.reserve({ operationId: "clock-replacement", reservationId: "replacement", itemRevisionId: "item-a-v2",
      selector: selected, requested: parseQuantity("2", "piece"), createdAtEpochMs: time3 });
    if (shortage) await seed.stock.issue({ operationId: "clock-loss", occurredAtEpochMs: time3, from: a, amount: stockAmount("1", "piece") });

    /** The complete journal independently places the peer on A at t1 and B at t3. */
    const oracle = createTestInventory(canonicalForwardingStorage(backing), undefined, clockAt(time3));
    const occurrence = await oracle.read.reservationFeasibility(time1);
    const publication = await oracle.read.reservationFeasibility(time3);
    expect(occurrence.groups).toHaveLength(1);
    expect(publication.groups).toHaveLength(1);
    expect(occurrence.groups[0]?.requested).toEqual(parseQuantity("9", "piece"));
    expect(occurrence.groups[0]?.shortage).toEqual(parseQuantity("0", "piece"));
    expect(publication.groups[0]?.requested).toEqual(parseQuantity("11", "piece"));
    expect(publication.groups[0]?.shortage).toEqual(parseQuantity(shortage ? "1" : "0", "piece"));
    const reopened = createTestInventory(storage, undefined, clockAt(time3));
    const before = await backing.readSegmentedStockHead();
    const positions = await reopened.read.positions(inventoryStockSelector("item-a"));
    /** Ordinary indexed allocation must use its captured component without materializing the world. */
    const worldRead = vi.spyOn(backing, "readWorld");
    if (!canonical) worldRead.mockRejectedValue(new Error("Clock rollback allocation requested a whole world."));
    try {
      const command = { operationId: "clock-target-bind", reservationId: "target", occurredAtEpochMs: time1,
        allocations: [{ position: a, quantity: parseQuantity("8", "piece") }] };
      if (shortage) {
        /** A rejected allocation must retain the complete current target row as well as its publication fence. */
        const targetBefore = (await backing.readSegmentedReservationState({ reservationId: "target" })).reservation;
        expect(targetBefore).toBeDefined();
        await expect(reopened.reservations.allocate(command)).rejects.toThrow("cannot all be fulfilled simultaneously");
        expect((await backing.readSegmentedReservationState({ reservationId: "target" })).reservation).toEqual(targetBefore);
        expect(await backing.readSegmentedStockHead()).toEqual(before);
        expect(await backing.readOperation(command.operationId)).toBeUndefined();
      } else {
        const allocated = await reopened.reservations.allocate(command);
        expect(allocated.reservation.allocations).toEqual(command.allocations);
        /** Retain every publication-fence component before the unchanged allocation retry. */
        const acceptedHead = await backing.readSegmentedStockHead();
        expect(acceptedHead.worldRevision).toBe(before.worldRevision + 1);
        expect((await backing.readSegmentedReservationState({ reservationId: "target" })).reservation?.allocations).toEqual(command.allocations);
        /** The retry must return the existing allocation without publishing another claim revision. */
        const replay = await reopened.reservations.allocate(command);
        expect(replay.replayed).toBe(true);
        expect(replay.receipt).toEqual(allocated.receipt);
        expect(await backing.readSegmentedStockHead()).toEqual(acceptedHead);
      }
      expect(await reopened.read.positions(inventoryStockSelector("item-a"))).toEqual(positions);
      if (!canonical) expect(worldRead).not.toHaveBeenCalled();
    } finally { worldRead.mockRestore(); }
  });
});

it("filters expired reservation intervals before residual membership checks", /** Compare real published history with active and historical posting controls. */ async () => {
  const count = 8;
  const catalog = createTabletCatalog();
  const storage = createInMemoryInventoryDurableStorage();
  const inventory = createTestInventory(storage, catalog, clockAt(time1));
  /** Current claims occupy unrelated lots at P; ended claims retain the requested lots at Q. */
  const requestedLots = Array.from({ length: count }, (_, index) => "ended-lot-" + index);
  const currentLots = Array.from({ length: count }, (_, index) => "live-lot-" + index);
  await inventory.stock.receiveMany({
    operationId: "cut-choice-stock", occurredAtEpochMs: time0,
    lines: [
      ...requestedLots.map((lotId) => ({ to: loosePosition("Q", { lotId }), amount: stockAmount(String(count + 1), "piece") })),
      ...currentLots.map((lotId) => ({ to: loosePosition("P", { lotId }), amount: stockAmount("1", "piece") })),
    ],
  });
  const endedIds: string[] = [];
  const currentIds: string[] = [];
  for (const lotId of requestedLots) for (let index = 0; index <= count; index += 1) {
    const reservationId = lotId + "-" + index;
    endedIds.push(reservationId);
    await inventory.reservations.reserve({
      operationId: "reserve-" + reservationId, reservationId, itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["Q"], lotIds: [lotId] },
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1, expiresAtEpochMs: time2,
    });
  }
  for (const lotId of currentLots) {
    currentIds.push(lotId);
    await inventory.reservations.reserve({
      operationId: "reserve-" + lotId, reservationId: lotId, itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["P"], lotIds: [lotId] },
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
    });
  }
  const world = await storage.readWorld();
  /** Rebuild only from real lifecycle facts, using the same shared interval owner as the adapter. */
  const index = new InMemoryInventoryReservationIndex(world.reservations, () => []);
  const positions = requestedLots.map((lotId) => ({
    position: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "P", lotId }, ancestry: ["P"],
  }));
  const query = { positions, atEpochMs: time3 };
  /** Choose actual retained representatives from both physical cohorts used by the temporal controls. */
  const liveInterval = index["intervals"].get("reserve-" + currentLots[0]);
  const endedInterval = index["intervals"].get("reserve-" + endedIds[0]);
  if (liveInterval === undefined || endedInterval === undefined) throw new Error("Expected both publicly produced temporal cohorts.");
  /** A shared present posting remains observable when absent wildcard alternatives are omitted. */
  const entryKey = inventoryReservationIndexClauses(query, () => [])
    .find((clause) => clause.groups.length > 1)?.groups.flatMap(
      /** Preserve the public core recipe's order while selecting a genuine common membership. */
      (group) => group.keys,
    ).find(
      /** Both the eight current and seventy-two historical intervals must reach this same check. */
      (key) => liveInterval.keys.has(key) && endedInterval.keys.has(key),
    );
  if (entryKey === undefined) throw new Error("Expected a present membership shared by both temporal cohorts.");
  /** Count membership checks after expiry filtering, not private posting-tree node visits. */
  let residualMembershipChecks = 0;
  /** Keep each observation local to its real retained interval. */
  const checks = [...index["intervals"].values()].map(
    /** Observe yielded interval membership without replacing or exposing tree nodes. */
    (interval) => {
      /** Preserve the interval's actual membership predicate. */
      const has = interval.keys.has.bind(interval.keys);
      return vi.spyOn(interval.keys, "has").mockImplementation(
        /** Count only the selected residual check while retaining its real answer. */
        (key) => {
          if (key === entryKey) residualMembershipChecks += 1;
          return has(key);
        },
      );
    },
  );
  try {
    const liveQuery = { positions: currentLots.map((lotId) => ({
      position: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "P", lotId }, ancestry: ["P"],
    })), atEpochMs: time3 };
    expect(index.query(liveQuery).operations.map((operation) => operation.reservationId).sort()).toEqual([...currentIds].sort());
    expect(residualMembershipChecks).toBe(count);
    residualMembershipChecks = 0;
    const historyPositions = positions.map(({ position }) => ({ position: { ...position, placementNodeId: "Q" }, ancestry: ["Q"] }));
    const history = index.query({ positions: historyPositions, atEpochMs: time2 - 1 });
    expect(history.operations.map((operation) => operation.reservationId).sort()).toEqual([...endedIds].sort());
    expect(residualMembershipChecks).toBe(endedIds.length);
    residualMembershipChecks = 0;
    expect(index.query({ positions: historyPositions, atEpochMs: time2 }).operations).toEqual([]);
    expect(residualMembershipChecks).toBe(0);
    const selected = index.query(query);
    expect(selected.operations).toEqual([]);
    expect(selected).toEqual(storage.querySegmentedReservations(query));
    console.info(JSON.stringify({
      /** Number of distinct requested physical lots. */
      requestedLots: count,
      /** Actual expired lifecycle rows retained for each requested lot. */
      retainedPerRequestedLot: count + 1,
      /** Post-filter checks observed at the final occurrence cut. */
      residualMembershipChecks,
    }));
    expect(residualMembershipChecks).toBe(0);
  } finally {
    for (const check of checks) check.mockRestore();
  }
});

it.each([
  {
    /** Exercise canonical publication when true and native indexed publication otherwise. */
    canonical: false,
    /** Set the B pool capacity for the publication-cut competition control. */
    bStock: "9"
  }, {
    /** Exercise canonical publication when true and native indexed publication otherwise. */
    canonical: true,
    /** Set the B pool capacity for the publication-cut competition control. */
    bStock: "9"
  },
  {
    /** Exercise canonical publication when true and native indexed publication otherwise. */
    canonical: false,
    /** Set the B pool capacity for the publication-cut competition control. */
    bStock: "10"
  }, {
    /** Exercise canonical publication when true and native indexed publication otherwise. */
    canonical: true,
    /** Set the B pool capacity for the publication-cut competition control. */
    bStock: "10"
  },
])("checks publication-only peer competition after clock rollback (canonical=$canonical, B=$bStock)", /** Keep occurrence and publication feasibility observably different with valid public claim history. */ async ({ canonical, bStock }) => {
  /** Both publication routes share the same durable public-producer history. */
  const backing = createInMemoryInventoryDurableStorage();
  /** Select the supported publication route without changing the retained history. */
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  /** All initial writes are recorded after the peer's valid release. */
  const time4 = time3 + 1;
  /** Publish the complete valid peer history under the later durable clock. */
  const seed = createTestInventory(storage, undefined, clockAt(time4));
  /** The peer initially occupies A, outside the target's selected B pool. */
  const a = { ...loosePosition("A"),
    /** Bind this definition, row or command to its exact immutable item revision. */
    itemRevisionId: "item-a-v2" };
  /** The peer later occupies this exact target pool before its release. */
  const b = { ...loosePosition("B"),
    /** Bind this definition, row or command to its exact immutable item revision. */
    itemRevisionId: "item-a-v2" };
  /** Only B can satisfy the target, so spare A stock cannot hide publication-cut debt. */
  const selected = inventoryStockSelector("item-a", {
    /** Restrict eligibility to the fixture's retained item revision. */
    itemRevisionIds: ["item-a-v2"],
    /** Constrain eligibility to these direct physical stock pools. */
    placementNodeIds: ["B"],
  });
  await seed.stock.receiveMany({
    /** Give this authored operation its stable retry identity. */
    operationId: "publication-only-stock",
    /** Retain the physical occurrence cut independently of publication time. */
    occurredAtEpochMs: time0,
    /** Publish these receipt legs as one physical operation. */
    lines: [
      {
        /** Credit this exact physical row through the public receipt API. */
        to: a,
        /** Supply the exact measured amount or package count. */
        amount: stockAmount("1", "piece")
      },
      {
        /** Credit this exact physical row through the public receipt API. */
        to: b,
        /** Supply the exact measured amount or package count. */
        amount: stockAmount(bStock, "piece")
      },
    ],
  });
  await seed.reservations.reserve({
    /** Give this authored operation its stable retry identity. */
    operationId: "publication-only-peer",
    /** Identify the same retained claim across lifecycle changes. */
    reservationId: "peer",
    /** Bind this definition, row or command to its exact immutable item revision. */
    itemRevisionId: "item-a-v2",
    /** Limit the claim to its stated item, lot and placement scope. */
    selector: inventoryStockSelector("item-a", {
      /** Restrict eligibility to the fixture's retained item revision. */
      itemRevisionIds: ["item-a-v2"],
      /** Constrain eligibility to these direct physical stock pools. */
      placementNodeIds: ["A", "B"],
    }),
    /** Retain the exact reservation-axis quantity authored by the caller. */
    requested: parseQuantity("1", "piece"),
    /** Make this claim active at its authored occurrence cut. */
    createdAtEpochMs: time1,
  });
  await seed.reservations.allocate({
    /** Give this authored operation its stable retry identity. */
    operationId: "publication-only-peer-a",
    /** Identify the same retained claim across lifecycle changes. */
    reservationId: "peer",
    /** Retain the physical occurrence cut independently of publication time. */
    occurredAtEpochMs: time1,
    /** Freeze the exact stock row backing each reserved quantity. */
    allocations: [{
        /** Bind the claim to the exact row supplied by public receipt. */
        position: a,
        /** Retain the complete exact amount, decimal scale and unit. */
        quantity: parseQuantity("1", "piece")
      }],
  });
  await seed.reservations.allocate({
    /** Give this authored operation its stable retry identity. */
    operationId: "publication-only-peer-b",
    /** Identify the same retained claim across lifecycle changes. */
    reservationId: "peer",
    /** Retain the physical occurrence cut independently of publication time. */
    occurredAtEpochMs: time3,
    /** Freeze the exact stock row backing each reserved quantity. */
    allocations: [{
        /** Bind the claim to the exact row supplied by public receipt. */
        position: b,
        /** Retain the complete exact amount, decimal scale and unit. */
        quantity: parseQuantity("1", "piece")
      }],
  });
  await seed.reservations.release({
    /** Give this authored operation its stable retry identity. */
    operationId: "publication-only-peer-release",
    /** Identify the same retained claim across lifecycle changes. */
    reservationId: "peer",
    /** Retain the physical occurrence cut independently of publication time. */
    occurredAtEpochMs: time4,
  });
  // This backdated target is feasible at its occurrence and original publication cuts.
  await seed.reservations.reserve({
    /** Give this authored operation its stable retry identity. */
    operationId: "publication-only-target",
    /** Identify the same retained claim across lifecycle changes. */
    reservationId: "target",
    /** Bind this definition, row or command to its exact immutable item revision. */
    itemRevisionId: "item-a-v2",
    /** Limit the claim to its stated item, lot and placement scope. */
    selector: selected,
    /** Retain the exact reservation-axis quantity authored by the caller. */
    requested: parseQuantity("9", "piece"),
    /** Make this claim active at its authored occurrence cut. */
    createdAtEpochMs: time1,
  });
  /** The complete journal independently proves that only the later cut has B competition. */
  const oracle = createTestInventory(canonicalForwardingStorage(backing), undefined, clockAt(time3));
  /** At the target occurrence cut, the peer occupies only the unrelated A pool. */
  const occurrence = await oracle.read.reservationFeasibility(time1);
  /** At the reopened publication cut, the peer's B allocation competes with the target. */
  const publication = await oracle.read.reservationFeasibility(time3);
  expect(occurrence.groups).toHaveLength(1);
  expect(publication.groups).toHaveLength(1);
  expect(occurrence.groups[0]?.requested).toEqual(parseQuantity("10", "piece"));
  expect(occurrence.groups[0]?.shortage).toEqual(parseQuantity("0", "piece"));
  expect(publication.groups[0]?.requested).toEqual(parseQuantity("10", "piece"));
  expect(publication.groups[0]?.shortage).toEqual(parseQuantity(bStock === "9" ? "1" : "0", "piece"));
  /** Reopening at t3 exposes the peer's retained B allocation at the new publication cut. */
  const reopened = createTestInventory(storage, undefined, clockAt(time3));
  /** Rejected allocation must retain the exact accepted publication authority. */
  const before = await backing.readSegmentedStockHead();
  /** The target operation must leave the peer's durable lifecycle untouched. */
  const peerBefore = await backing.readSegmentedReservationState({
    /** Identify the same retained claim across lifecycle changes. */
    reservationId: "peer"
  });
  /** Preserve the target's full demand, selector and lifecycle at the rejection cut. */
  const targetBefore = await backing.readSegmentedReservationState({ reservationId: "target" });
  /** Reservation binding changes claims without changing physical stock. */
  const positions = await reopened.read.positions(inventoryStockSelector("item-a"));
  /** Native allocation must retain the bounded captured authority on both cuts. */
  const worldRead = vi.spyOn(backing, "readWorld");
  if (!canonical)
    worldRead.mockRejectedValue(new Error("Publication-cut allocation requested a whole world."));
  try {
    /** This exact binding is feasible at t1 and consumes every target unit in B. */
    const command = {
      /** Give this authored operation its stable retry identity. */
      operationId: "publication-only-target-bind",
      /** Identify the same retained claim across lifecycle changes. */
      reservationId: "target",
      /** Retain the physical occurrence cut independently of publication time. */
      occurredAtEpochMs: time1,
      /** Freeze the exact stock row backing each reserved quantity. */
      allocations: [{
          /** Bind the claim to the exact row supplied by public receipt. */
          position: b,
          /** Retain the complete exact amount, decimal scale and unit. */
          quantity: parseQuantity("9", "piece")
        }],
    };
    if (bStock === "9") {
      await expect(reopened.reservations.allocate(command)).rejects.toThrow("cannot all be fulfilled simultaneously");
      expect(await backing.readSegmentedStockHead()).toEqual(before);
      expect(await backing.readOperation(command.operationId)).toBeUndefined();
      expect(await backing.readSegmentedReservationState({ reservationId: "target" })).toEqual(targetBefore);
    }
    else {
      /** The extra B piece permits both exact allocations at publication time. */
      const allocated = await reopened.reservations.allocate(command);
      expect(allocated.reservation.allocations).toEqual(command.allocations);
      /** Keep the complete accepted fence to detect claim-only publication during replay. */
      const acceptedHead = await backing.readSegmentedStockHead();
      expect(acceptedHead.worldRevision).toBe(before.worldRevision + 1);
      expect((await backing.readSegmentedReservationState({
        /** Identify the same retained claim across lifecycle changes. */
        reservationId: "target"
      })).reservation?.allocations).toEqual(command.allocations);
      /** An unchanged retry returns the retained successful binding and receipt. */
      const replay = await reopened.reservations.allocate(command);
      expect(replay.replayed).toBe(true);
      expect(replay.receipt).toEqual(allocated.receipt);
      expect(await backing.readSegmentedStockHead()).toEqual(acceptedHead);
    }
    expect(await backing.readSegmentedReservationState({
      /** Identify the same retained claim across lifecycle changes. */
      reservationId: "peer"
    })).toEqual(peerBefore);
    expect(await reopened.read.positions(inventoryStockSelector("item-a"))).toEqual(positions);
    if (!canonical)
      expect(worldRead).not.toHaveBeenCalled();
  }
  finally {
    worldRead.mockRestore();
  }
});


it("retries a stock-only publication after capturing the old availability pool", async () => {
  /** Real public writes preserve one unchanged retained catalogue throughout the interleave. */
  const storage = createInMemoryInventoryDurableStorage();
  /** The writer and selected reader share the exact physical publication authority. */
  const inventory = createTestInventory(storage);
  await inventory.stock.receive({
    /** Publish the original three-piece pool. */
    operationId: "stock-only-seed",
    /** The original supply predates the selected read cut. */
    occurredAtEpochMs: time0,
    /** Use the direct placement selected by the reader. */
    to: loosePosition("stock-only-store"),
    /** The stale captured value must be observably different from the accepted retry. */
    amount: stockAmount("3", "piece"),
  });
  /** Freeze the catalogue root and exact publication counters before racing stock alone. */
  const before = storage.readSegmentedStockHead();
  /** Delegate every capture to the real indexed pool. */
  const readPool = storage.readSegmentedStockPool.bind(storage);
  /** Clear before nested public writes so the retry cannot publish additional stock. */
  let publish = true;
  /** Record the actual first pool and interleave only after it has been captured. */
  const pool = vi.fn(async (input: Parameters<typeof readPool>[0]) => {
    /** This exact result still describes three pieces even after the publication below. */
    const captured = await readPool(input);
    if (publish) {
      publish = false;
      await inventory.stock.receive({
        /** One real stock event is the sole revision change. */
        operationId: "stock-only-interleave",
        /** The extra supply belongs to the reader's physical cut. */
        occurredAtEpochMs: time1,
        /** Keep both receipts in the selected stock pool. */
        to: loosePosition("stock-only-store"),
        /** The correct accepted result is five pieces. */
        amount: stockAmount("2", "piece"),
      });
    }
    return captured;
  });
  /** Native stock-only contention must remain on the selected acquisition path. */
  const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Stock-only availability requested the whole world."));
  try {
    /** Accept only a recaptured pool whose stock head agrees with the returned rows. */
    const result = await readInventoryScopedStockAvailability({
      /** Forward the genuine capabilities with one transparent stock-pool interleave. */
      storage: {
        /** Read the real publication head on every fence. */
        readSegmentedStockHead: () => storage.readSegmentedStockHead(),
        /** Preserve the actual position index. */
        readPositionSegment: () => storage.readPositionSegment(),
        /** Preserve the actual placement index. */
        readPlacementSegment: () => storage.readPlacementSegment(),
        /** Capture the old pool, then publish stock exactly once. */
        readSegmentedStockPool: pool,
        /** Preserve genuine direct contents. */
        readSegmentedDirectContents: (selected) => storage.readSegmentedDirectContents(selected),
        /** Preserve the original event publication capability. */
        commitSegmentedStockEvent: (event) => storage.commitSegmentedStockEvent(event),
        /** Read the actual retained catalogue indexes. */
        queryInventoryCatalogRecords: (selected) => storage.queryInventoryCatalogRecords(selected),
        /** Read exact retained catalogue records. */
        readInventoryCatalogRecords: (selected) => storage.readInventoryCatalogRecords(selected),
      },
      /** Select the exact originally captured direct pool. */
      selector: inventoryStockSelector("item-a", {
        /** Both old and newly published stock use this direct placement. */
        placementNodeIds: ["stock-only-store"],
      }),
      /** Freeze the same item definition for both attempted reads. */
      itemRevisionId: "item-a-v2",
      /** Include the new receipt without changing the catalogue. */
      atEpochMs: time2,
    });
    /** The interleave publishes exactly once and never changes catalogue authority. */
    const after = storage.readSegmentedStockHead();
    expect(after.catalogRoot).toBe(before.catalogRoot);
    expect(after.worldRevision).toBe(before.worldRevision + 1);
    expect(after.recordSequence).toBe(before.recordSequence + 1);
    expect(result.unallocatedUsablePhysical).toEqual(parseQuantity("5", "piece"));
    expect(pool.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(publish).toBe(false);
    expect(world).not.toHaveBeenCalled();
  } finally {
    world.mockRestore();
  }
});

it.each([false, true])("normalizes each logical summary row identity at most once (reordered=%s)",
  /** Both compliant adapter orders must produce the same exact canonical member rows. */
  async (reordered) => {
    /** Retain many physical lots so comparison work can be distinguished from one normalization per row. */
    const size = 64;
    /** One scalar member supplies all selected physical rows. */
    const item = defineScalarInventoryItem({
      /** Keep the public stock producer independent of the tablet fixture. */
      itemId: "summary-sort",
      /** Retain one exact item definition. */
      revisionId: "summary-sort-v1",
      /** The member total conserves this scalar axis. */
      axisId: "pieces",
      /** Use a supported ordinary scalar unit. */
      unit: "piece",
    });
    /** A real collection read exercises the shared selected-summary acquisition owner. */
    const catalog = defineInventoryCatalog({
      /** The collection has one retained member schema. */
      itemRevisions: [item],
      /** Ordinary stock receipt defaults use the same retained schema. */
      activeItemRevisionIds: {
        /** Keep the single item current. */
        [item.itemId]: item.revisionId,
      },
      /** Public catalogue validity requires a current pointer for every retained collection. */
      activeCollectionRevisionIds: {
        /** Both exact readers retain this single current collection revision. */
        "summary-sort": "summary-sort-collection-v1",
      },
      /** Define the exact public collection whose member order is compared. */
      collectionRevisions: [{
        /** Stable collection identity. */
        collectionId: "summary-sort",
        /** Immutable collection selected by both readers. */
        revisionId: "summary-sort-collection-v1",
        /** One member selects every publicly received lot. */
        members: [{
          /** Interpret the retained member as an item schema. */
          kind: InventoryCollectionMemberKind.ItemRevision,
          /** Point at the exact scalar item above. */
          revisionId: item.revisionId,
        }],
      }],
    });
    /** Actual durable state is shared by native and canonical reads. */
    const storage = createInMemoryInventoryDurableStorage();
    /** Public production writes every position before observation starts. */
    const inventory = createTestInventory(storage, catalog);
    for (let index = 0; index < size; index += 1) {
      await inventory.stock.receive({
        /** Each ordinary receipt contributes one distinct lot row. */
        operationId: "summary-sort-" + index,
        /** All stock precedes the summary cut. */
        occurredAtEpochMs: time0,
        /** Keep one item and shelf while varying only the real lot. */
        to: {
          /** Select the collection's item. */
          itemId: item.itemId,
          /** One direct placement removes hierarchy from the ordering witness. */
          placementNodeId: "summary-sort-store",
          /** Padded identities have an unambiguous canonical order. */
          lotId: "lot-" + String(index).padStart(3, "0"),
        },
        /** Preserve exact positive physical supply in each row. */
        amount: stockAmount("1", "piece"),
      });
    }
    /** Canonical acquisition independently determines the complete public expected result. */
    const canonical = createTestInventory(canonicalForwardingStorage(storage), catalog);
    /** Both readers select the same retained collection. */
    const input = {
      /** Avoid active-pointer decisions during the ordering comparison. */
      collectionRevisionId: "summary-sort-collection-v1",
    };
    /** Capture the oracle before installing any observation. */
    const expected = await canonical.collections.summary(input);
    /** Retain the real indexed segment and its immutable publication revision. */
    const segment = storage.readPositionSegment();
    /** Count each returned logical identity, including equivalent key copies and identities needing no normalization. */
    const normalizationsByReturnedIdentity = new Map<string, number>();
    /** Preserve the canonical identity implementation for every observed call. */
    const identity = stockModel.inventoryStockPositionIdentity;
    /** Number of real selected-row identity normalizations during summary acquisition. */
    let identityCalls = 0;
    /** Reorder only a copy of genuine rows; no selector or record semantics change. */
    const query = (selector: Parameters<typeof segment.queryPositions>[0]) => {
      /** Real indexed selection supplies every row and predicate. */
      const rows = segment.queryPositions(selector);
      if (rows === undefined) return undefined;
      for (const row of rows) {
        /** Seed the logical key through the saved implementation without charging observation work. */
        const positionIdentity = identity(row.key);
        if (!normalizationsByReturnedIdentity.has(positionIdentity)) normalizationsByReturnedIdentity.set(positionIdentity, 0);
      }
      return reordered
        ? [...rows.filter(
          /** The first sorted run contains alternating real rows. */
          (_, index) => index % 2 === 0,
        ), ...rows.filter(
          /** The second sorted run requires an actual merge into canonical order. */
          (_, index) => index % 2 === 1,
        )]
        : rows;
    };
    /** The adapter contract permits arbitrary row order while retaining exact data and revision. */
    const readSegment = vi.spyOn(storage, "readPositionSegment").mockReturnValue({
      /** Preserve every actual segment capability and revision. */
      ...segment,
      /** Return either canonical rows or two interleaved sorted runs. */
      queryPositions: query,
    });
    /** Observe exact identity work without changing the identity function or caller records. */
    const identities = vi.spyOn(stockModel, "inventoryStockPositionIdentity").mockImplementation(
      /** Attribute equivalent key copies to the same selected identity without changing its canonical result. */
      (key) => {
        /** Compute the real result once through the saved implementation. */
        const positionIdentity = identity(key);
        /** Undefined distinguishes unrelated work from a returned identity's valid zero count. */
        const calls = normalizationsByReturnedIdentity.get(positionIdentity);
        if (calls !== undefined) {
          identityCalls += 1;
          normalizationsByReturnedIdentity.set(positionIdentity, calls + 1);
        }
        return positionIdentity;
      },
    );
    /** Native collection acquisition must remain bounded to its member selectors. */
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Summary ordering requested the complete world."));
    try {
      /** Compare the whole public result, including exact quantities and canonical position order. */
      const actual = await inventory.collections.summary(input);
      expect(actual).toEqual(expected);
      expect(actual.members[0]?.physical.positions).toHaveLength(size);
      expect(world).not.toHaveBeenCalled();
      console.info("summary row identity normalizations", JSON.stringify({
        /** The adapter-order variant keeps both semantic and fast-path controls. */
        reordered,
        /** Actual number of distinct physical positions. */
        size,
        /** Actual calls addressing logical positions already returned by the selected query. */
        identityCalls,
      }));
      expect(identityCalls).toBeLessThanOrEqual(size);
      expect(normalizationsByReturnedIdentity.size).toBe(size);
      for (const [positionIdentity, calls] of normalizationsByReturnedIdentity) {
        expect(calls, positionIdentity).toBeLessThanOrEqual(1);
      }
    } finally {
      readSegment.mockRestore();
      identities.mockRestore();
      world.mockRestore();
    }
  },
);

/** A failed diagnostic probe must not replace the stock planner's authoritative failure. */
it.each(["head", "operation"] as const)("preserves the movement planning error when its diagnostic %s probe fails", async (probe) => {
  const backing = createInMemoryInventoryDurableStorage();
  const inventory = createTestInventory(backing);
  await inventory.stock.receive({
    operationId: "planning-error-seed", occurredAtEpochMs: time0,
    to: loosePosition("planning-error"), amount: stockAmount("3", "piece"),
  });
  const command = {
    operationId: "planning-error-issue", occurredAtEpochMs: time1,
    selector: { itemId: "item-a", placementNodeIds: ["planning-error"] },
    amount: stockAmount("1", "piece"), method: InventoryAllocationMethod.Fifo,
  };
  const before = backing.readSegmentedStockHead();
  const beforeRows = await inventory.read.positions(command.selector);
  const planningError = new Error("Selected physical pool could not be read.");
  const diagnosticError = new Error("Later diagnostic " + probe + " read failed.");
  const nativeHead = backing.readSegmentedStockHead.bind(backing);
  /** All opening reads succeed; only the probe after the actual pool failure rejects. */
  let poolFailed = false;
  /** Count attempted diagnostic head probes only after the selected pool has failed. */
  let diagnosticReads = 0;
  const head = vi.spyOn(backing, "readSegmentedStockHead").mockImplementation(() => {
    if (!poolFailed || probe !== "head") return nativeHead();
    diagnosticReads += 1;
    throw diagnosticError;
  });
  const readOperation = backing.readOperation.bind(backing);
  /** A rejected receipt lookup is diagnostic failure, not evidence of changed authored intent. */
  const operation = vi.spyOn(backing, "readOperation").mockImplementation(async (operationId) => {
    if (poolFailed && probe === "operation") {
      diagnosticReads += 1;
      throw diagnosticError;
    }
    return readOperation(operationId);
  });
  const pool = vi.spyOn(backing, "readSegmentedStockPool").mockImplementation(() => {
    poolFailed = true;
    throw planningError;
  });
  const publication = vi.spyOn(backing, "commitSegmentedStockEvent");
  const wholeWorld = vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("Planning failure requested the whole world."));
  try {
    await expect(inventory.stock.issueByPolicy(command)).rejects.toBe(planningError);
    expect(pool).toHaveBeenCalledTimes(1);
    expect(diagnosticReads).toBe(1);
    expect(publication).not.toHaveBeenCalled();
    expect(wholeWorld).not.toHaveBeenCalled();
  } finally {
    wholeWorld.mockRestore(); publication.mockRestore(); pool.mockRestore(); operation.mockRestore(); head.mockRestore();
  }
  expect(backing.readSegmentedStockHead()).toEqual(before);
  expect(await backing.readOperation(command.operationId)).toBeUndefined();
  expect(await inventory.read.positions(command.selector)).toEqual(beforeRows);
  const recovered = await inventory.stock.issueByPolicy(command);
  expect(recovered.replayed).toBe(false);
  expect((await inventory.read.positions(command.selector)).map((row) => row.measurements.primary.quantity))
    .toEqual([parseQuantity("2", "piece")]);
});

/** An adapter's stock capability does not provide the missing placement-metadata planner. */
it("skips unused indexed capture for a canonical-only placement planner", async () => {
  const backing = createInMemoryInventoryDurableStorage();
  const peer = createTestInventory(backing);
  await peer.stock.receive({
    operationId: "partial-placement-seed", occurredAtEpochMs: time0,
    to: loosePosition("elsewhere"), amount: stockAmount("1", "piece"),
  });
  /** Real unrelated publications invalidate any unnecessary stock capture. */
  let publications = 0;
  /** This supported adapter implements the whole stock-planning capability, without optional metadata. */
  const partial: InventoryDurableStorage & InventorySegmentedStockPlanningCapability = {
    /** Preserve canonical persistence for operations that need unavailable optional capabilities. */
    ...canonicalForwardingStorage(backing),
    /** Return an honest captured head while a real peer advances the published world. */
    readSegmentedStockHead: async () => {
      const head = backing.readSegmentedStockHead();
      publications += 1;
      await peer.stock.receive({
        operationId: "partial-placement-peer-" + publications, occurredAtEpochMs: time1,
        to: loosePosition("elsewhere"), amount: stockAmount("1", "piece"),
      });
      return head;
    },
    /** Resolve exact immutable definitions at their requested root. */
    readInventoryCatalogRecords: (input) => backing.readInventoryCatalogRecords(input),
    /** Resolve real relationship buckets at that same catalogue root. */
    queryInventoryCatalogRecords: (input) => backing.queryInventoryCatalogRecords(input),
    /** Publish supported exact stock events through the native owner. */
    commitSegmentedStockEvent: (input) => backing.commitSegmentedStockEvent(input),
    /** Supply the actual complete position-reader capability. */
    readPositionSegment: () => backing.readPositionSegment(),
    /** Supply exact ancestry and parent lookup for stock planning. */
    readPlacementSegment: () => backing.readPlacementSegment(),
    /** Supply the real signed stock pool and its retained claims. */
    readSegmentedStockPool: (input) => backing.readSegmentedStockPool(input),
    /** Supply bounded direct contents to supported stock planners. */
    readSegmentedDirectContents: (input) => backing.readSegmentedDirectContents(input),
  };
  const inventory = createTestInventory(partial);
  const command = {
    operationId: "partial-placement-move", occurredAtEpochMs: time2,
    nodeId: "partial-child", into: "partial-parent", node: { category: "shelf" },
  };
  const world = vi.spyOn(partial, "readWorld");
  const native = vi.spyOn(partial, "commitSegmentedStockEvent");
  const moved = await inventory.placement.move(command);
  expect(moved.replayed).toBe(false);
  expect(publications).toBe(0);
  expect(world).toHaveBeenCalled();
  expect(native).not.toHaveBeenCalled();
  expect(await peer.read.placementParent("partial-child")).toBe("partial-parent");
  expect((await peer.read.placementNode("partial-child"))?.definition.category).toBe("shelf");
  expect(await inventory.placement.move(command)).toEqual({ ...moved, replayed: true });
});
