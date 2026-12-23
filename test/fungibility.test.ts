import { describe, expect, it, vi } from "vitest";
import { planInventoryFungibilityAllocationInContext, type InventoryFungibilityContext } from "../src/fungibility.js";
import { inventorySerialIdentity } from "../src/model.js";
import * as inventoryModel from "../src/model.js";
import { inventoryStockPoolRowsFromProjection } from "../src/picking.js";
import { inventoryPlacementAncestry } from "../src/placement.js";
import { createInventoryReservationStockContext } from "../src/reservation-stock.js";
import { inventoryScopedStockMatches } from "../src/stock-scope.js";
import {
  InventoryAllocationMethod,
  InventoryCatalog,
  InventoryDeficitPolicy,
  InventoryFungibilityReservationEffectKind,
  InventoryMeasurementAxisRole,
  InventoryMeasurementRequirement,
  InventoryReservationFeasibilityStatus,
  InventoryReservationStatus,
  InventoryTrackingRequirement,
  createInventoryOnce,
  defineInventoryCatalog,
  defineInventoryItem,
  defineInventoryPackaging,
  defineScalarInventoryFungibilityPool,
  defineScalarInventoryItem,
  defineScalarInventoryPackaging,
  extendInventoryCatalog,
  inventoryCatalogSnapshot,
  inventoryMeasurementVector,
  inventoryStockSelector,
  measuredStockAmount,
  normalizeInventoryCatalogAdmission,
  packageAmount,
  parseQuantity,
  planInventoryFungibilityAllocation,
  stockAmount,
  unitCode,
  type InventoryItemDefinitionRevision,
  type InventoryFungibilityPoolDefinitionRevision,
} from "../src/index.js";
import {
  createInMemoryInventoryDurableStorage,
  type InventoryDurableStorage,
} from "../src/storage-api.js";
import * as allocation from "../src/allocation.js";
import { InventoryExactAllocationLimitError } from "../src/allocation.js";
import { canonicalForwardingStorage, clockAt, time0, time1, time2, time3 } from "./test-fixtures.js";

/** Machine-audited bounded operation-family trace identities. */
export const FORMAL_IMPLEMENTATION_TRACE_IDS = [
  "TRACE-FUNGIBILITY-MOVEMENT-IDENTITY",
] as const;

/** Exact old-brand item revision used by all pool fixtures. */
function oldBrand(): InventoryItemDefinitionRevision {
  return defineScalarInventoryItem({
    itemId: "old-brand",
    revisionId: "old-brand-v1",
    axisId: "pieces",
    unit: "piece",
  });
}

/** Exact new-brand item revision used by all pool fixtures. */
function newBrand(): InventoryItemDefinitionRevision {
  return defineScalarInventoryItem({
    itemId: "new-brand",
    revisionId: "new-brand-v1",
    axisId: "pieces",
    unit: "piece",
  });
}

/** Double-strength member whose one physical piece contributes two pool units. */
function doubleStrength(): InventoryItemDefinitionRevision {
  return defineScalarInventoryItem({
    itemId: "double-strength",
    revisionId: "double-strength-v1",
    axisId: "pieces",
    unit: "piece",
  });
}

/** Build two retained revisions where v2 adds one exact 2:1 member. */
function fungibilityCatalog(
  activeRevisionId = "brand-pool-v2"
): InventoryCatalog {
  const old = oldBrand();
  const newer = newBrand();
  const double = doubleStrength();
  const v1 = defineScalarInventoryFungibilityPool({
    poolId: "brand-pool",
    revisionId: "brand-pool-v1",
    basisAxisId: "dose-equivalent",
    basisUnit: "dose-equivalent",
    members: [{ item: old }, { item: newer }],
  });
  const v2 = defineScalarInventoryFungibilityPool({
    poolId: "brand-pool",
    revisionId: "brand-pool-v2",
    basisAxisId: "dose-equivalent",
    basisUnit: "dose-equivalent",
    members: [
      { item: old },
      { item: newer },
      { item: double, poolQuantity: "2" },
    ],
  });
  return defineInventoryCatalog({
    itemRevisions: [old, newer, double],
    activeItemRevisionIds: {
      "old-brand": old.revisionId,
      "new-brand": newer.revisionId,
      "double-strength": double.revisionId,
    },
    fungibilityRevisions: [v1, v2],
    activeFungibilityRevisionIds: { "brand-pool": activeRevisionId },
  });
}

/** Receive one exact loose member item/lot into a shared test location. */
async function receiveMember(input: {
  /** Inventory façade receiving the member. */
  readonly inventory: ReturnType<typeof createInventoryOnce>;
  /** Stable operation identity. */
  readonly operationId: string;
  /** Stable member item identity. */
  readonly itemId: string;
  /** Exact member item revision. */
  readonly itemRevisionId: string;
  /** Lot identity used by deterministic allocation assertions. */
  readonly lotId: string;
  /** Exact piece count. */
  readonly quantity: string;
  /** Physical occurrence time. */
  readonly occurredAtEpochMs: number;
  /** Optional FEFO expiry. */
  readonly expiresAtEpochMs?: number;
}): Promise<void> {
  await input.inventory.stock.receive({
    operationId: input.operationId,
    occurredAtEpochMs: input.occurredAtEpochMs,
    to: {
      itemId: input.itemId,
      placementNodeId: "store",
      lotId: input.lotId,
    },
    amount: stockAmount(input.quantity, "piece"),
    itemRevisionId: input.itemRevisionId,
    ...(input.expiresAtEpochMs === undefined
      ? {}
      : { lot: { expiresAtEpochMs: input.expiresAtEpochMs } }),
  });
}

describe("revision-frozen mutual-fungibility catalogue", () => {
  it.each([false, true])("excludes the destination from broad fungibility transfer advice (canonical=%s)", async (canonical) => {
    for (const sourcePresent of [false, true]) {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createInventoryOnce({
        catalog: fungibilityCatalog(), storage: canonical ? canonicalForwardingStorage(backing) : backing, clock: clockAt(time3),
      });
      await inventory.stock.receive({
        operationId: "older-destination", occurredAtEpochMs: time0,
        to: { itemId: "old-brand", placementNodeId: "destination", lotId: "older" }, amount: stockAmount("1", "piece"),
      });
      if (sourcePresent) await inventory.stock.receive({
        operationId: "later-source", occurredAtEpochMs: time1,
        to: { itemId: "old-brand", placementNodeId: "source", lotId: "later" }, amount: stockAmount("1", "piece"),
      });
      const request = {
        fungibilityRevisionId: "brand-pool-v1", requested: parseQuantity("1", "dose-equivalent"),
        scope: {}, method: InventoryAllocationMethod.Fifo,
      };
      const plan = await inventory.fungibility.plan({
        ...request, atEpochMs: time2,
        reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "destination" },
      });
      if (!sourcePresent) {
        expect(plan.lines).toEqual([]);
        expect(plan.shortfall).toEqual(request.requested);
        continue;
      }
      expect(plan.lines).toMatchObject([{ position: { placementNodeId: "source", lotId: "later" } }]);
      const [line] = plan.lines;
      if (line === undefined) throw new Error("Expected an executable transfer line from the broad preview.");
      const moved = await inventory.stock.transfer({
        operationId: "move", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
        from: line.position, amount: line.amount,
      });
      expect(moved.event.stockEffects).toHaveLength(2);
      expect(await inventory.read.positions({ itemId: "old-brand", placementNodeIds: ["source"] })).toEqual([]);
    }
  });

  it.each(["unrelated", "member-elsewhere", "selected-member"])("compares existing claim shortage for %s stock", async (claimScope) => {
    const inventory = createInventoryOnce({
      catalog: fungibilityCatalog(), storage: createInMemoryInventoryDurableStorage(), clock: clockAt(time3),
    });
    const claimItem = claimScope === "unrelated" ? doubleStrength() : oldBrand();
    const worsensShortage = claimScope === "selected-member";
    const claimPosition = { itemId: claimItem.itemId, placementNodeId: worsensShortage ? "store" : "elsewhere", lotId: "CLAIM" };
    if (!worsensShortage) {
      await receiveMember({
        inventory, operationId: "receive-free-stock", itemId: "old-brand", itemRevisionId: "old-brand-v1",
        lotId: "FREE", quantity: "2", occurredAtEpochMs: time0,
      });
    }
    await inventory.stock.receive({
      operationId: "receive-claim-stock", occurredAtEpochMs: time0, to: claimPosition, amount: stockAmount("2", "piece"),
    });
    await inventory.reservations.reserve({
      operationId: "reserve-stock", reservationId: "claim", itemRevisionId: claimItem.revisionId,
      selector: { itemId: claimItem.itemId, placementNodeIds: [claimPosition.placementNodeId] },
      requested: parseQuantity("2", "piece"), createdAtEpochMs: time1,
    });
    await inventory.stock.issue({
      operationId: "physical-loss", occurredAtEpochMs: time2, from: claimPosition, amount: stockAmount("1", "piece"),
    });
    const before = await inventory.read.reservationFeasibility(time3);
    expect(before.groups).toMatchObject([{ reservationIds: ["claim"], shortage: parseQuantity("1", "piece") }]);
    const request = {
      fungibilityRevisionId: "brand-pool-v1", method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] }, requested: parseQuantity("1", "dose-equivalent"),
    };
    const protectedPlan = await inventory.fungibility.plan({ ...request, atEpochMs: time3 });
    const physicalPlan = await inventory.fungibility.plan({ ...request, atEpochMs: time3, allowAllocatedStock: true });
    expect(physicalPlan.lines).toMatchObject([{ poolQuantity: request.requested }]);
    if (worsensShortage) {
      expect(protectedPlan).toMatchObject({ lines: [], shortfall: request.requested, allocationConstraintBlockedStock: true });
      return;
    }
    expect(protectedPlan).toEqual(physicalPlan);
    const transferred = await inventory.fungibility.transfer({
      ...request, operationId: "move-free-stock", occurredAtEpochMs: time3, toPlacementNodeId: "room",
    });
    const [selected] = protectedPlan.lines;
    if (selected === undefined) throw new Error("Expected the protected source pick.");
    expect(transferred.event.stockEffects).toMatchObject([
      { position: { ...selected.position, placementNodeId: "room" },
        measurementsDelta: { primary: { quantity: parseQuantity("1", "piece") } } },
      { position: selected.position, measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } } },
    ]);
    expect(await inventory.read.reservationFeasibility(time3)).toEqual(before);
  });

  it("keeps the exact-plan contract when allocated stock is allowed without any claims", async () => {
    const inventory = createInventoryOnce({
      catalog: fungibilityCatalog(), storage: createInMemoryInventoryDurableStorage(), clock: clockAt(time3),
    });
    await receiveMember({
      inventory, operationId: "receive-exact-plan-stock", itemId: "old-brand", itemRevisionId: "old-brand-v1",
      lotId: "EXACT-PLAN", quantity: "2", occurredAtEpochMs: time0,
    });
    for (const quantity of ["1", "2", "3"]) {
      const requested = parseQuantity(quantity, "dose-equivalent");
      const input = {
        fungibilityRevisionId: "brand-pool-v1", requested, atEpochMs: time1,
        method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["store"] },
      };
      const held = await inventory.fungibility.plan(input);
      const physical = await inventory.fungibility.plan({ ...input, allowAllocatedStock: true });
      expect(physical).toEqual(held);
      expect(physical).toMatchObject(quantity === "3" ? { lines: [], shortfall: requested } : {
        lines: [{ position: { lotId: "EXACT-PLAN" }, poolQuantity: requested }],
        shortfall: parseQuantity("0", "dose-equivalent"),
      });
    }
  });

  it("derives and allocates a storable pool total across mixed-scale rows", async () => {
    const catalog = fungibilityCatalog();
    const inventory = createInventoryOnce({ catalog, storage: createInMemoryInventoryDurableStorage(), clock: clockAt(time3) });
    for (const { lotId, quantity } of [
      { lotId: "a", quantity: "9007199254740990" }, { lotId: "b", quantity: "0.1" }, { lotId: "c", quantity: "0.9" },
    ]) {
      await receiveMember({ inventory, operationId: `receive-pool-scale-${lotId}`, itemId: "new-brand",
        itemRevisionId: "new-brand-v1", lotId, quantity, occurredAtEpochMs: time0 });
    }
    const scope = { fungibilityRevisionId: "brand-pool-v1", scope: { placementNodeIds: ["store"] } };
    const summary = await inventory.fungibility.summary(scope);
    const total = parseQuantity(String(Number.MAX_SAFE_INTEGER), "dose-equivalent");
    expect(summary.total).toEqual(total);
    expect(summary.physicalTotal).toEqual(total);
    const issue = await inventory.fungibility.issue({ ...scope, operationId: "issue-from-mixed-scale-pool",
      occurredAtEpochMs: time1, requested: parseQuantity("1", "dose-equivalent"), method: InventoryAllocationMethod.Fifo });
    expect(issue.event.stockEffects).toMatchObject([{ position: { lotId: "a" }, measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } } }]);
  });

  it("normalizes disjoint pool admissions with linear member validation work", () => {
    /** Distinct pool members make repeated validation across pools visible. */
    const itemRevisions: InventoryItemDefinitionRevision[] = [];
    /** Each pool refers to two of the retained items and no other pool's members. */
    const pools: InventoryFungibilityPoolDefinitionRevision[] = [];
    /** Establish the retained catalogue before measuring admission work. */
    const activeItemRevisionIds: Record<string, string> = {};
    /** Explicitly activate each newly appended pool and verify its retained pointer. */
    const expectedPoolPointers: Record<string, string> = {};
    for (let index = 0; index < 8; index += 1) {
      const left = defineScalarInventoryItem({
        itemId: `pool-${index}-left`, revisionId: `pool-${index}-left-v1`, unit: "piece",
      });
      const right = defineScalarInventoryItem({
        itemId: `pool-${index}-right`, revisionId: `pool-${index}-right-v1`, unit: "piece",
      });
      itemRevisions.push(left, right);
      activeItemRevisionIds[left.itemId] = left.revisionId;
      activeItemRevisionIds[right.itemId] = right.revisionId;
      const pool = defineScalarInventoryFungibilityPool({
        poolId: `pool-${index}`, revisionId: `pool-${index}-v1`, basisUnit: "equivalent",
        members: [{ item: left }, { item: right, poolQuantity: "2" }],
      });
      pools.push(pool);
      expectedPoolPointers[pool.poolId] = pool.revisionId;
    }
    const retained = defineInventoryCatalog({ itemRevisions, activeItemRevisionIds });
    const context = { ...inventoryCatalogSnapshot(retained), sourceCompositionRevisionIds: {} };
    // This spy delegates to the real validator and counts supplied item revisions, without changing caller data.
    const identityChecks = vi.spyOn(inventoryModel, "assertInventoryIdentity");
    try {
      const admitted = normalizeInventoryCatalogAdmission({
        context,
        extension: { fungibilityRevisions: pools, activeFungibilityRevisionIds: expectedPoolPointers },
      });
      expect(admitted.fungibilityRevisions).toEqual(pools);
      expect(admitted.activeFungibilityRevisionIds).toEqual(expectedPoolPointers);
      expect(admitted.itemRevisions).toEqual([]);

      /** Count only actual item-definition checks performed during pool admission. */
      const validatedRevisionIds: string[] = [];
      for (const [identity, label] of identityChecks.mock.calls) {
        if (label === "item revisionId") validatedRevisionIds.push(identity);
      }
      /** Every declared member must still pass the shared domain validator. */
      const expectedRevisionIds = new Set<string>();
      for (const item of itemRevisions) expectedRevisionIds.add(item.revisionId);
      expect(new Set(validatedRevisionIds)).toEqual(expectedRevisionIds);
      // Permit another linear pass while rejecting every pool revalidating all sixteen dependencies.
      expect(validatedRevisionIds.length).toBeGreaterThanOrEqual(itemRevisions.length);
      expect(validatedRevisionIds.length).toBeLessThanOrEqual(itemRevisions.length * 2);
    } finally {
      identityChecks.mockRestore();
    }
  });

  it("preserves missing-member, axis, and positive-quantity admission checks for pool subsets", () => {
    const old = oldBrand();
    const newer = newBrand();
    const retained = defineInventoryCatalog({
      itemRevisions: [old, newer],
      activeItemRevisionIds: { [old.itemId]: old.revisionId, [newer.itemId]: newer.revisionId },
    });
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "admission-controls", revisionId: "admission-controls-v1", basisUnit: "equivalent",
      members: [{ item: old }, { item: newer }],
    });
    const [first, second] = pool.members;
    if (first === undefined || second === undefined) throw new Error("Expected two exact pool members.");
    const context = { ...inventoryCatalogSnapshot(retained), sourceCompositionRevisionIds: {} };
    const invalidMembers = [
      {
        member: { ...first, itemRevisionId: "absent-member-v1" },
        diagnostic: "references unknown item revision 'absent-member-v1'",
      },
      {
        member: { ...first, measurementAxisId: "absent-axis" },
        diagnostic: "has no measurement axis 'absent-axis'",
      },
      {
        member: { ...first, memberQuantity: parseQuantity("0", "piece") },
        diagnostic: "Fungibility member reference quantity must be greater than zero.",
      },
    ];
    for (const { member, diagnostic } of invalidMembers) {
      expect(() => normalizeInventoryCatalogAdmission({
        context,
        extension: {
          fungibilityRevisions: [{ ...pool, members: [member, second] }],
          activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
        },
      })).toThrow(diagnostic);
    }
  });

  it("retains old pool revisions while active publication advances independently", () => {
    const old = oldBrand();
    const newer = newBrand();
    const double = doubleStrength();
    const v1 = defineScalarInventoryFungibilityPool({
      poolId: "brand-pool",
      revisionId: "brand-pool-v1",
      basisUnit: "dose-equivalent",
      members: [{ item: old }, { item: newer }],
    });
    const base = defineInventoryCatalog({
      itemRevisions: [old, newer, double],
      activeItemRevisionIds: {
        "old-brand": old.revisionId,
        "new-brand": newer.revisionId,
        "double-strength": double.revisionId,
      },
      fungibilityRevisions: [v1],
      activeFungibilityRevisionIds: { "brand-pool": v1.revisionId },
    });
    const v2 = defineScalarInventoryFungibilityPool({
      poolId: "brand-pool",
      revisionId: "brand-pool-v2",
      basisUnit: "dose-equivalent",
      members: [
        { item: old },
        { item: newer },
        { item: double, poolQuantity: "2" },
      ],
    });
    const extended = extendInventoryCatalog({
      catalog: base,
      fungibilityRevisions: [v2],
      activeFungibilityRevisionIds: { "brand-pool": v2.revisionId },
    });

    expect(extended.activeFungibilityPool("brand-pool").revisionId).toBe(
      "brand-pool-v2"
    );
    expect(extended.fungibilityRevision("brand-pool-v1").members).toHaveLength(
      2
    );
    expect(extended.fungibilityRevision("brand-pool-v2").members).toHaveLength(
      3
    );
    expect(inventoryCatalogSnapshot(extended)).toMatchObject({
      activeFungibilityRevisionIds: { "brand-pool": "brand-pool-v2" },
    });
    expect(extended.digest).not.toBe(base.digest);
  });

  it("rejects vague/single-member/duplicate-member definitions", () => {
    const old = oldBrand();
    expect(() =>
      defineScalarInventoryFungibilityPool({
        poolId: "bad-one-member",
        revisionId: "bad-one-member-v1",
        basisUnit: "equivalent",
        members: [{ item: old }],
      })
    ).toThrow("at least two member item revisions");
    expect(() =>
      defineScalarInventoryFungibilityPool({
        poolId: "bad-duplicate-member",
        revisionId: "bad-duplicate-member-v1",
        basisUnit: "equivalent",
        members: [{ item: old }, { item: old }],
      })
    ).toThrow("repeats item revision");
  });
});

describe("derived pool summaries and exact member movements", () => {
  it.each([false, true].flatMap((canonical) =>
    ["same-event", "empty", "cargo-remains", "child-remains", "retired-child"].map((contents) => ({ canonical, contents }))))(
    "checks carrier contents after the complete fungible depletion (canonical=$canonical, contents=$contents)",
    async ({ canonical, contents }) => {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createInventoryOnce({
        catalog: fungibilityCatalog("brand-pool-v1"),
        storage: canonical ? canonicalForwardingStorage(backing) : backing,
        clock: clockAt(time3),
      });
      // The parent sorts before its child, so complete retirement must follow topology.
      const carrier = { itemId: "old-brand", placementNodeId: "store", serialId: "carrier-1" };
      const cargo = { itemId: "new-brand", placementNodeId: "A-carrier",
        ...(contents === "retired-child" ? { serialId: "cargo-1" } : {}) };
      const one = stockAmount("1", "piece");
      await inventory.stock.receive({ operationId: "carrier-receive", occurredAtEpochMs: time0, to: carrier, amount: one });
      await inventory.placement.define({
        operationId: "carrier-define", occurredAtEpochMs: time0, nodeId: "A-carrier",
        placementNode: { acceptsPlacement: true, embodiedBy: { itemId: carrier.itemId, serialId: carrier.serialId } },
      });
      if (contents !== "empty") {
        await inventory.stock.receive({ operationId: "cargo-receive", occurredAtEpochMs: time1, to: cargo, amount: one });
      }
      if (contents === "child-remains") {
        await inventory.placement.move({ operationId: "child-place", occurredAtEpochMs: time1, nodeId: "Z-child", into: "A-carrier" });
      } else if (contents === "retired-child") {
        await inventory.placement.define({
          operationId: "child-define", occurredAtEpochMs: time1, nodeId: "Z-child",
          placementNode: { acceptsPlacement: true, embodiedBy: { itemId: cargo.itemId, serialId: "cargo-1" } },
        });
      }
      const reject = contents === "cargo-remains" || contents === "child-remains";
      const request = {
        fungibilityRevisionId: "brand-pool-v1",
        requested: parseQuantity(contents === "empty" || contents === "cargo-remains" ? "1" : "2", "dose-equivalent"),
        method: InventoryAllocationMethod.Fifo,
        ...(contents === "cargo-remains" ? { scope: { placementNodeIds: ["store"] } } : {}),
      };
      const before = await backing.readWorld();
      const preview = await inventory.fungibility.plan({
        ...request, atEpochMs: time2, reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Deplete },
      });
      expect(await backing.readWorld()).toEqual(before);
      expect(preview.shortfall.amountMinor === 0).toBe(!reject);
      const command = { ...request, operationId: "carrier-scrap", occurredAtEpochMs: time2,
        reason: "Discard the selected physical stock together." };
      if (reject) {
        await expect(inventory.fungibility.scrap(command)).rejects.toThrow("insufficient eligible stock");
        expect(await backing.readOperation(command.operationId)).toBeUndefined();
        expect(await backing.readWorld()).toEqual(before);
        return;
      }
      const result = await inventory.fungibility.scrap(command);
      const after = await backing.readWorld();
      expect(Object.values(after.projection.positions)).toEqual([]);
      expect(result.event.stockEffects).toHaveLength(contents === "empty" ? 1 : 2);
      expect(after.projection.placementNodes["A-carrier"]?.retiredByEventId).toBe(result.event.eventId);
      if (contents === "retired-child") {
        expect(after.projection.placementNodes["Z-child"]?.retiredByEventId).toBe(result.event.eventId);
      }
      expect(await inventory.fungibility.scrap(command)).toEqual({ ...result, replayed: true });
      expect(await backing.readWorld()).toEqual(after);
      if (contents === "retired-child") {
        /** Correct the exact retirement and reuse its unchanged intent for the replay. */
        const restore = () => inventory.stock.correct({
          /** Stable identity for this append-only correction and its exact retry. */
          operationId: "restore-selected-carriers",
          /** Correction observation after the mistaken complete depletion. */
          occurredAtEpochMs: time3,
          /** Only this retained event authorizes revival of both embodiments. */
          correctsEventId: result.event.eventId,
          /** Record why the earlier physical claim is withdrawn. */
          reason: "Both selected carriers still exist.",
          /** Omit the mistaken retirement without inventing replacement stock. */
          replaceWith: (plans) => plans.omit(),
        });
        const restored = await restore();
        const restoredWorld = await backing.readWorld();
        expect(restoredWorld.projection.positions).toEqual(before.projection.positions);
        expect(restoredWorld.projection.placementNodes["A-carrier"]?.retiredByEventId).toBeUndefined();
        expect(restoredWorld.projection.placementNodes["Z-child"]?.retiredByEventId).toBeUndefined();
        expect(await inventory.read.placementAncestry("A-carrier")).toEqual(["A-carrier", "store"]);
        expect(await inventory.read.placementAncestry("Z-child")).toEqual(["Z-child", "A-carrier", "store"]);
        expect(await restore()).toEqual({ ...restored, replayed: true });
        expect(await backing.readWorld()).toEqual(restoredWorld);
      }
    },
  );

  it.each([false, true])("keeps a nonempty carrier eligible for transfer and skips it for scrap (canonical=%s)", async (canonical) => {
    for (const contents of ["stock", "child", "empty"] as const) {
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createInventoryOnce({
        catalog: fungibilityCatalog(), storage: canonical ? canonicalForwardingStorage(backing) : backing, clock: clockAt(time3),
      });
      const one = stockAmount("1", "piece");
      for (const [serialId, occurredAtEpochMs] of [["older", time0], ["newer", time1]] as const) {
        await inventory.stock.receive({
          operationId: `receive-${serialId}`, occurredAtEpochMs,
          to: { itemId: "old-brand", placementNodeId: "store", serialId }, amount: one,
        });
        await inventory.placement.define({
          operationId: `define-${serialId}`, occurredAtEpochMs: occurredAtEpochMs + 1, nodeId: serialId,
          placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "old-brand", serialId } },
        });
      }
      if (contents === "stock") {
        await inventory.stock.receive({
          operationId: "receive-cargo", occurredAtEpochMs: time1 + 2,
          to: { itemId: "new-brand", placementNodeId: "older" }, amount: one,
        });
      }
      if (contents === "child") {
        await inventory.placement.move({ operationId: "move-child", occurredAtEpochMs: time1 + 2, nodeId: "child", into: "older" });
      }
      const request = {
        fungibilityRevisionId: "brand-pool-v1", requested: parseQuantity("1", "dose-equivalent"),
        method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["store"] },
      };
      const transfer = await inventory.fungibility.plan({
        ...request, atEpochMs: time2,
        reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "room" },
      });
      expect(transfer.lines.map(({ position }) => position.serialId)).toEqual(["older"]);
      const scrap = await inventory.fungibility.scrap({
        ...request, operationId: "scrap-carrier", occurredAtEpochMs: time2, reason: "Discard a damaged carrier.",
      });
      expect(scrap.event.stockEffects.map(({ position }) => position.serialId)).toEqual([contents === "empty" ? "older" : "newer"]);
    }
  });

  it.each([
    { canonical: false, deficitPolicy: InventoryDeficitPolicy.Reject, debtPieces: "1" },
    { canonical: true, deficitPolicy: InventoryDeficitPolicy.Reject, debtPieces: "1" },
    { canonical: false, deficitPolicy: InventoryDeficitPolicy.Record, debtPieces: "1" },
    { canonical: true, deficitPolicy: InventoryDeficitPolicy.Record, debtPieces: "1" },
    { canonical: false, deficitPolicy: InventoryDeficitPolicy.Reject, debtPieces: "2" },
    { canonical: true, deficitPolicy: InventoryDeficitPolicy.Reject, debtPieces: "2" },
    { canonical: false, deficitPolicy: InventoryDeficitPolicy.Record, debtPieces: "2" },
    { canonical: true, deficitPolicy: InventoryDeficitPolicy.Record, debtPieces: "2" },
  ])("picks a transfer destination whose measured balance can publish ($canonical, $deficitPolicy, $debtPieces)", async ({ canonical, deficitPolicy, debtPieces }) => {
    const measured = defineInventoryItem({
      ...oldBrand(),
      independentAxes: [{ axisId: "weight", role: InventoryMeasurementAxisRole.Independent,
        unit: unitCode("kg"), requirement: InventoryMeasurementRequirement.Required }],
    });
    const alternate = defineScalarInventoryItem({ itemId: "alternate", revisionId: "alternate-v1", axisId: "pieces", unit: "piece" });
    const pool = defineScalarInventoryFungibilityPool({ poolId: "measured-pool", revisionId: "measured-pool-v1", basisUnit: "equivalent",
      members: [{ item: measured }, { item: alternate }], });
    const catalog = defineInventoryCatalog({ itemRevisions: [measured, alternate],
      activeItemRevisionIds: { [measured.itemId]: measured.revisionId, [alternate.itemId]: alternate.revisionId },
      fungibilityRevisions: [pool], activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId }, });
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const recorder = createInventoryOnce({ catalog, storage, clock: clockAt(time3), deficitPolicy: InventoryDeficitPolicy.Record });
    const inventory = createInventoryOnce({ catalog, storage, clock: clockAt(time3), deficitPolicy });
    /** One weighed piece in a particular observed lot. */
    const piece = (weight: string) => measuredStockAmount("1", "piece", [{ axisId: "weight", value: weight, unit: "kg" }]);
    await recorder.stock.issue({ operationId: "destination-debt", occurredAtEpochMs: time0,
      from: { itemId: measured.itemId, placementNodeId: "destination", lotId: "old" },
      amount: measuredStockAmount(debtPieces, "piece", [{ axisId: "weight", value: "10", unit: "kg" }]), });
    for (const [lotId, time] of [["old", time0], ["new", time1]] as const) {
      await recorder.stock.receive({ operationId: `receive-${lotId}`, occurredAtEpochMs: time,
        to: { itemId: measured.itemId, placementNodeId: "source", lotId }, amount: piece("5"), });
    }
    const request = { fungibilityRevisionId: pool.revisionId, requested: parseQuantity("1", "equivalent"),
      method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["source"] }, };
    const reservationEffect = { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "destination" };
    const purePlan = planInventoryFungibilityAllocation({ ...request, reservationEffect,
      catalog, world: await inventory.read.world(), atEpochMs: time2, });
    expect(purePlan.lines.map(({ position }) => position.lotId)).toEqual([debtPieces === "1" ? "new" : "old"]);
    const plan = await inventory.fungibility.plan({ ...request, atEpochMs: time2, reservationEffect });
    const expectedLot = debtPieces === "2" && deficitPolicy === InventoryDeficitPolicy.Record ? "old" : "new";
    expect(plan.lines.map(({ position }) => position.lotId)).toEqual([expectedLot]);
    const moved = await inventory.fungibility.transfer({ ...request, occurredAtEpochMs: time2,
      operationId: "move", toPlacementNodeId: "destination", });
    expect(moved.event.stockEffects.map(({ position }) => position.lotId)).toEqual([expectedLot, expectedLot]);
  });

  it.each([false, true].flatMap((canonical) =>
    [InventoryDeficitPolicy.Record, InventoryDeficitPolicy.Reject].flatMap((policy) =>
      [false, true].map((destinationDebt) => ({ canonical, policy, destinationDebt })))))(
    "reports whole-row increments alongside destination constraints (canonical=$canonical, policy=$policy, debt=$destinationDebt)",
    async ({ canonical, policy, destinationDebt }) => {
      const item = defineInventoryItem({
        ...oldBrand(),
        independentAxes: [{ axisId: "weight", role: InventoryMeasurementAxisRole.Independent,
          unit: unitCode("kg"), requirement: InventoryMeasurementRequirement.Required }],
      });
      const substitute = newBrand();
      const pool = defineScalarInventoryFungibilityPool({
        poolId: "shortfall-pool", revisionId: "shortfall-pool-v1", basisUnit: "equivalent",
        members: [{ item }, { item: substitute }],
      });
      const catalog = defineInventoryCatalog({
        itemRevisions: [item, substitute], activeItemRevisionIds: { [item.itemId]: item.revisionId, [substitute.itemId]: substitute.revisionId },
        fungibilityRevisions: [pool], activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
      });
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const recorder = createInventoryOnce({ catalog, storage, clock: clockAt(time3), deficitPolicy: InventoryDeficitPolicy.Record });
      const inventory = createInventoryOnce({ catalog, storage, clock: clockAt(time3), deficitPolicy: policy });
      const amount = measuredStockAmount("2", "piece", [{ axisId: "weight", value: "2", unit: "kg" }]);
      if (destinationDebt) {
        await recorder.stock.issue({ operationId: "shortfall-debt", occurredAtEpochMs: time0,
          from: { itemId: item.itemId, placementNodeId: "destination", lotId: "weighed" }, amount });
      }
      await recorder.stock.receive({ operationId: "shortfall-stock", occurredAtEpochMs: time0,
        to: { itemId: item.itemId, placementNodeId: "source", lotId: "weighed" }, amount });
      const request = { fungibilityRevisionId: pool.revisionId, requested: parseQuantity("1", "equivalent"),
        method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["source"] } };
      const before = await backing.readWorld();
      const plan = await inventory.fungibility.plan({ ...request, atEpochMs: time2,
        reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "destination" } });
      expect(plan.lines).toEqual([]);
      expect(plan.shortfall).toEqual(parseQuantity("1", "equivalent"));
      // This flag identifies an increment restriction without promising that it is the only constraint.
      expect(plan.incrementBlockedStock).toBe(true);
      await expect(inventory.fungibility.transfer({ ...request, operationId: "shortfall-transfer",
        occurredAtEpochMs: time2, toPlacementNodeId: "destination" })).rejects.toThrow();
      expect(await backing.readWorld()).toEqual(before);
      // The known intact row can publish at either destination without inventing a partial weight.
      const complete = await inventory.fungibility.transfer({ ...request, requested: parseQuantity("2", "equivalent"),
        operationId: "whole-transfer", occurredAtEpochMs: time2, toPlacementNodeId: "destination" });
      expect(complete.event.stockEffects).toHaveLength(2);
      expect(complete.event.stockEffects.map((effect) => effect.position)).toEqual(expect.arrayContaining([
        { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "source", lotId: "weighed" },
        { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "destination", lotId: "weighed" },
      ]));
      expect(Object.fromEntries(complete.event.stockEffects.map((effect) =>
        [effect.position.placementNodeId, effect.measurementsDelta])))
        .toEqual({
          source: {
            primary: { axisId: "pieces", quantity: parseQuantity("-2", "piece") },
            independent: [{ axisId: "weight", quantity: parseQuantity("-2", "kg") }],
          },
          destination: {
            primary: { axisId: "pieces", quantity: parseQuantity("2", "piece") },
            independent: [{ axisId: "weight", quantity: parseQuantity("2", "kg") }],
          },
        });
    }
  );

  it.each([false, true].flatMap((canonical) => [
    { earlierCount: 2, laterCount: 1, requested: "5", earlierPick: "2", laterPick: "3", blocked: true, heldEarlier: false },
    { earlierCount: 2, laterCount: 1, requested: "7", earlierPick: "4", laterPick: "3", blocked: false, heldEarlier: false },
    { earlierCount: 1, laterCount: 1, requested: "5", earlierPick: "2", laterPick: "3", blocked: false, heldEarlier: false },
    { earlierCount: 1, laterCount: 2, requested: "5", earlierPick: "2", laterPick: "3", blocked: false, heldEarlier: false },
    { earlierCount: 2, laterCount: 1, requested: "5", earlierPick: "2", laterPick: "3", blocked: false, heldEarlier: true },
  ].map((scenario) => ({ canonical, ...scenario }))))(
    "diagnoses a fully used later package only when it displaces earlier stock (canonical=$canonical, earlier=$earlierCount, later=$laterCount, requested=$requested, heldEarlier=$heldEarlier)",
    async ({ canonical, earlierCount, laterCount, requested, earlierPick, laterPick, blocked, heldEarlier }) => {
      const item = oldBrand();
      const substitute = newBrand();
      const earlierPack = defineScalarInventoryPackaging({
        revisionId: "earlier-pair", item, packageUnit: "pack", contains: "2",
      });
      const laterPack = defineScalarInventoryPackaging({
        revisionId: "later-triple", item, packageUnit: "pack", contains: "3",
      });
      const pool = defineScalarInventoryFungibilityPool({
        poolId: "package-order", revisionId: "package-order-v1", basisUnit: "equivalent",
        members: [{ item }, { item: substitute }],
      });
      const catalog = defineInventoryCatalog({
        itemRevisions: [item, substitute],
        activeItemRevisionIds: { [item.itemId]: item.revisionId, [substitute.itemId]: substitute.revisionId },
        packagingRevisions: [earlierPack, laterPack], fungibilityRevisions: [pool],
        activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
      });
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createInventoryOnce({
        catalog, storage: canonical ? canonicalForwardingStorage(backing) : backing, clock: clockAt(time3),
      });
      await inventory.stock.receive({ operationId: "receive-earlier-pack", occurredAtEpochMs: time0,
        to: { itemId: item.itemId, placementNodeId: "store", lotId: "A" },
        amount: packageAmount(earlierCount, earlierPack.revisionId) });
      await inventory.stock.receive({ operationId: "receive-later-pack", occurredAtEpochMs: time1,
        to: { itemId: item.itemId, placementNodeId: "store", lotId: "B" },
        amount: packageAmount(laterCount, laterPack.revisionId) });
      if (heldEarlier) await inventory.reservations.reserve({
        operationId: "reserve-earlier", reservationId: "earlier-claim", itemRevisionId: item.revisionId,
        createdAtEpochMs: time1 + 1, selector: { itemId: item.itemId, placementNodeIds: ["store"], lotIds: ["A"] },
        requested: parseQuantity("2", "piece"),
      });
      const before = await backing.readWorld();
      const plan = await inventory.fungibility.plan({ fungibilityRevisionId: pool.revisionId,
        requested: parseQuantity(requested, "equivalent"), method: InventoryAllocationMethod.Fifo,
        scope: { placementNodeIds: ["store"] }, atEpochMs: time2 });
      expect(plan.shortfall).toEqual(parseQuantity("0", "equivalent"));
      expect(plan.lines).toHaveLength(2);
      expect(Object.fromEntries(plan.lines.map((line) => [line.position.lotId, {
        quantity: line.memberQuantity, amount: line.amount,
      }]))).toEqual({
        A: { quantity: parseQuantity(earlierPick, "piece"),
          amount: packageAmount(earlierPick === "4" ? 2 : 1, earlierPack.revisionId) },
        B: { quantity: parseQuantity(laterPick, "piece"), amount: packageAmount(1, laterPack.revisionId) },
      });
      expect(plan.incrementBlockedStock).toBe(blocked);
      expect(await backing.readWorld()).toEqual(before);
    },
  );

  it.each([false, true])("keeps a measured transfer whole while diagnosing earlier fractional package capacity (canonical=%s)", async (canonical) => {
    const item = defineInventoryItem({
      ...oldBrand(),
      independentAxes: [{
        axisId: "weight", role: InventoryMeasurementAxisRole.Independent, unit: unitCode("kg"),
        requirement: InventoryMeasurementRequirement.Required,
      }],
    });
    const substitute = newBrand();
    const pack = defineInventoryPackaging({
      revisionId: "weighed-three-pack", itemId: item.itemId, itemRevisionId: item.revisionId,
      packageUnit: unitCode("box"),
      fixedContents: inventoryMeasurementVector({ axisId: "pieces", quantity: parseQuantity("3", "piece") }),
    }, item);
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "weighed-three-pack-pool", revisionId: "weighed-three-pack-pool-v1", basisUnit: "equivalent",
      members: [{ item }, { item: substitute }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item, substitute], activeItemRevisionIds: { [item.itemId]: item.revisionId, [substitute.itemId]: substitute.revisionId },
      packagingRevisions: [pack], fungibilityRevisions: [pool], activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const inventory = createInventoryOnce({ catalog, storage, clock: clockAt(time3), deficitPolicy: InventoryDeficitPolicy.Record });
    /** Weight of one intact three-piece package. */
    const weighedPack = (weight: string) => packageAmount(1, pack.revisionId, [{ axisId: "weight", value: weight, unit: "kg" }]);
    await inventory.stock.issue({
      operationId: "destination-debt", occurredAtEpochMs: time0, amount: weighedPack("20"),
      from: { itemId: item.itemId, lotId: "old", placementNodeId: "destination" },
    });
    await inventory.stock.receive({
      operationId: "receive-old", occurredAtEpochMs: time0, amount: weighedPack("15"),
      to: { itemId: item.itemId, lotId: "old", placementNodeId: "source" },
    });
    await inventory.stock.receive({
      operationId: "receive-new", occurredAtEpochMs: time1, amount: weighedPack("20"),
      to: { itemId: item.itemId, lotId: "new", placementNodeId: "source" },
    });
    const request = {
      fungibilityRevisionId: pool.revisionId, requested: parseQuantity("3", "equivalent"),
      method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["source"] },
    };
    const before = await backing.readWorld();
    const planned = await inventory.fungibility.plan({
      ...request, atEpochMs: time2,
      reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "destination" },
    });
    // Splitting each package in half would improve FIFO with exact 1.5-piece / 7.5-kg
    // and 1.5-piece / 10-kg parts. The actual transfer must still use an intact package.
    expect(planned).toMatchObject({
      lines: [{ position: { lotId: "new" } }],
      incrementBlockedStock: true,
      allocationConstraintBlockedStock: false,
    });
    expect(await backing.readWorld()).toEqual(before);
    const moved = await inventory.fungibility.transfer({
      ...request, operationId: "move", occurredAtEpochMs: time2, toPlacementNodeId: "destination",
    });
    expect(moved.event.stockEffects).toHaveLength(2);
    expect(moved.event.stockEffects.map((effect) => effect.position)).toEqual(expect.arrayContaining([
      { itemId: item.itemId, itemRevisionId: item.revisionId, packagingRevisionId: pack.revisionId, placementNodeId: "source", lotId: "new" },
      { itemId: item.itemId, itemRevisionId: item.revisionId, packagingRevisionId: pack.revisionId, placementNodeId: "destination", lotId: "new" },
    ]));
    expect(Object.fromEntries(moved.event.stockEffects.map((effect) => [
      `${effect.position.placementNodeId}:${effect.position.lotId}`, effect.measurementsDelta,
    ]))).toEqual({
      "source:new": {
        primary: { axisId: "pieces", quantity: parseQuantity("-3", "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity("-20", "kg") }],
      },
      "destination:new": {
        primary: { axisId: "pieces", quantity: parseQuantity("3", "piece") },
        independent: [{ axisId: "weight", quantity: parseQuantity("20", "kg") }],
      },
    });
  });

  it("orders summary members by locale-independent exact revision identity", async () => {
    const upper = defineScalarInventoryItem({
      itemId: "identity-upper",
      revisionId: "B",
      axisId: "pieces",
      unit: "piece",
    });
    const lower = defineScalarInventoryItem({
      itemId: "identity-lower",
      revisionId: "a",
      axisId: "pieces",
      unit: "piece",
    });
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "identity-order-pool",
      revisionId: "identity-order-pool-v1",
      basisUnit: "equivalent",
      members: [{ item: lower }, { item: upper }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [lower, upper],
      activeItemRevisionIds: {
        "identity-lower": lower.revisionId,
        "identity-upper": upper.revisionId,
      },
      fungibilityRevisions: [pool],
      activeFungibilityRevisionIds: {
        "identity-order-pool": pool.revisionId,
      },
    });
    const inventory = createInventoryOnce({
      catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time0),
    });

    const summary = await inventory.fungibility.summary({
      fungibilityRevisionId: pool.revisionId,
    });
    expect(summary.members.map((entry) => entry.member.itemRevisionId)).toEqual([
      "B",
      "a",
    ]);
  });
  it("uses a sparse what-if overlay instead of enumerating unrelated positions", async () => {
    const catalog = fungibilityCatalog();
    const baseStorage = createInMemoryInventoryDurableStorage();
    let positionEnumerations = 0;
    const storage = new Proxy(baseStorage, {
      /** Wrap only published-world reads; every write method remains bound to the real adapter. */
      get(target, property, receiver): unknown {
        if (property === "readWorld") {
          return async (): Promise<
            Awaited<ReturnType<InventoryDurableStorage["readWorld"]>>
          > => {
            const world = await target.readWorld();
            const positions = new Proxy(world.projection.positions, {
              /** A full spread/Object.keys/Object.values would enumerate the whole map. */
              ownKeys(positionTarget): ArrayLike<string | symbol> {
                positionEnumerations += 1;
                return Reflect.ownKeys(positionTarget);
              },
            });
            return {
              ...world,
              projection: { ...world.projection, positions },
            };
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as InventoryDurableStorage;
    const inventory = createInventoryOnce({
      catalog,
      storage,
      clock: clockAt(time3),
    });
    await receiveMember({
      inventory,
      operationId: "receive-sparse-overlay-old",
      itemId: "old-brand",
      itemRevisionId: "old-brand-v1",
      lotId: "SPARSE-OLD",
      quantity: "2",
      occurredAtEpochMs: time0,
    });
    await receiveMember({
      inventory,
      operationId: "receive-sparse-overlay-new",
      itemId: "new-brand",
      itemRevisionId: "new-brand-v1",
      lotId: "SPARSE-NEW",
      quantity: "2",
      occurredAtEpochMs: time1,
    });
    positionEnumerations = 0;
    const planned = await inventory.fungibility.plan({
      fungibilityRevisionId: "brand-pool-v1",
      requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      atEpochMs: time3,
    });
    expect(planned.lines).toHaveLength(1);
    expect(positionEnumerations).toBe(0);
  });
  it("reports prepared transfer stock as physical pool truth but never allocates it", async () => {
    const catalog = fungibilityCatalog();
    const inventory = createInventoryOnce({
      catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await receiveMember({
      inventory,
      operationId: "receive-fungibility-transfer-stock",
      itemId: "old-brand",
      itemRevisionId: "old-brand-v1",
      lotId: "TRANSFER-POOL-LOT",
      quantity: "2",
      occurredAtEpochMs: time0,
    });
    await inventory.transfers.prepare({
      operationId: "prepare-fungibility-transfer-stock",
      occurredAtEpochMs: time1,
      transferId: "POOL-TRANSFER",
      transitPlacementNodeId: "transit",
      destinationPlacementNodeId: "destination",
      lines: [
        {
          lineId: "old-brand-line",
          from: {
            itemId: "old-brand",
            placementNodeId: "store",
            lotId: "TRANSFER-POOL-LOT",
          },
          itemRevisionId: "old-brand-v1",
          amount: stockAmount("2", "piece"),
        },
      ],
    });

    const summary = await inventory.fungibility.summary({
      fungibilityRevisionId: "brand-pool-v1",
      scope: { placementNodeIds: ["store"] },
    });
    expect(summary.physicalTotal.amountMinor).toBe(2);
    const plan = await inventory.fungibility.plan({
      fungibilityRevisionId: "brand-pool-v1",
      requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      atEpochMs: time3,
    });
    expect(plan.lines).toEqual([]);
    expect(plan.shortfall.amountMinor).toBe(1);
  });

  it("counts old/new/double members in the exact requested revision without merging stock", async () => {
    const catalog = fungibilityCatalog();
    const inventory = createInventoryOnce({
      catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await receiveMember({
      inventory,
      operationId: "receive-old-three",
      itemId: "old-brand",
      itemRevisionId: "old-brand-v1",
      lotId: "OLD-LOT",
      quantity: "3",
      occurredAtEpochMs: time0,
    });
    await receiveMember({
      inventory,
      operationId: "receive-new-two",
      itemId: "new-brand",
      itemRevisionId: "new-brand-v1",
      lotId: "NEW-LOT",
      quantity: "2",
      occurredAtEpochMs: time1,
    });
    await receiveMember({
      inventory,
      operationId: "receive-double-one",
      itemId: "double-strength",
      itemRevisionId: "double-strength-v1",
      lotId: "DOUBLE-LOT",
      quantity: "1",
      occurredAtEpochMs: time2,
    });

    const v1 = await inventory.fungibility.summary({
      fungibilityRevisionId: "brand-pool-v1",
      scope: { placementNodeIds: ["store"] },
    });
    const v2 = await inventory.fungibility.summary({
      fungibilityRevisionId: "brand-pool-v2",
      scope: { placementNodeIds: ["store"] },
    });
    expect(v1.total).toMatchObject({ amountMinor: 5, unit: "dose-equivalent" });
    expect(v2.total).toMatchObject({ amountMinor: 7, unit: "dose-equivalent" });
    expect(
      v2.members.map(
        /** Preserve exact member identities and their derived pool contributions. */
        (member) => [
          member.member.itemRevisionId,
          member.memberQuantity.amountMinor,
          member.poolQuantity.amountMinor,
        ]
      )
    ).toEqual([
      ["double-strength-v1", 1, 2],
      ["new-brand-v1", 2, 2],
      ["old-brand-v1", 3, 3],
    ]);
    expect(
      (await inventory.read.positions({ itemId: "double-strength" }))[0]?.key
        .itemId
    ).toBe("double-strength");
  });

  it("keeps recorded member deficit out of fungible physical capacity", async () => {
    const catalog = fungibilityCatalog();
    const inventory = createInventoryOnce({
      catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
      deficitPolicy: InventoryDeficitPolicy.Record,
    });
    await inventory.stock.issueByPolicy({
      operationId: "record-old-member-deficit",
      occurredAtEpochMs: time0,
      selector: inventoryStockSelector("old-brand", {
        itemRevisionIds: ["old-brand-v1"],
        placementNodeIds: ["store"],
      }),
      itemRevisionId: "old-brand-v1",
      amount: stockAmount("4", "piece"),
      method: InventoryAllocationMethod.Fifo,
    });
    await receiveMember({
      inventory,
      operationId: "receive-old-after-member-deficit",
      itemId: "old-brand",
      itemRevisionId: "old-brand-v1",
      lotId: "OLD-AFTER-DEFICIT",
      quantity: "10",
      occurredAtEpochMs: time1,
    });
    await receiveMember({
      inventory,
      operationId: "receive-new-beside-member-deficit",
      itemId: "new-brand",
      itemRevisionId: "new-brand-v1",
      lotId: "NEW-BESIDE-DEFICIT",
      quantity: "2",
      occurredAtEpochMs: time1,
    });

    const summary = await inventory.fungibility.summary({
      fungibilityRevisionId: "brand-pool-v1",
      scope: { placementNodeIds: ["store"] },
    });
    expect(summary).toMatchObject({
      total: { amountMinor: 8, unit: "dose-equivalent" },
      physicalTotal: { amountMinor: 12, unit: "dose-equivalent" },
      deficitTotal: { amountMinor: 4, unit: "dose-equivalent" },
    });
    expect(summary.members.map((entry) => entry.member.itemRevisionId)).toEqual([
      "new-brand-v1",
      "old-brand-v1",
    ]);
    const oldMemberSummary = summary.members.find(
      /** Read the member whose late receipt is burdened by its own deficit. */
      (member) => member.member.itemRevisionId === "old-brand-v1"
    );
    expect(oldMemberSummary).toMatchObject({
      memberQuantity: { amountMinor: 6 },
      physicalMemberQuantity: { amountMinor: 10 },
      deficitMemberQuantity: { amountMinor: 4 },
    });

    const preview = await inventory.fungibility.plan({
      fungibilityRevisionId: "brand-pool-v1",
      requested: parseQuantity("8", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      atEpochMs: time2,
    });
    expect(
      preview.lines.reduce(
        /** Sum exact common-basis capacity exposed by every chosen member line. */
        (total, line) => total + line.poolQuantity.amountMinor,
        0
      )
    ).toBe(8);
    expect(preview.shortfall.amountMinor).toBe(0);

    const tooLarge = await inventory.fungibility.plan({
      fungibilityRevisionId: "brand-pool-v1",
      requested: parseQuantity("9", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      atEpochMs: time2,
    });
    expect(tooLarge.lines).toEqual([]);
    expect(tooLarge.shortfall.amountMinor).toBe(9);
  });

  it("uses eligible stock when other member placements have an unstorable combined deficit", async () => {
    const inventory = createInventoryOnce({
      catalog: fungibilityCatalog(),
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
      deficitPolicy: InventoryDeficitPolicy.Record,
    });
    for (const { placement, value } of [
      { placement: "missing-large", value: String(Number.MAX_SAFE_INTEGER) },
      { placement: "missing-small", value: "0.1" },
    ]) {
      await inventory.stock.issueByPolicy({
        operationId: placement, occurredAtEpochMs: time0,
        selector: inventoryStockSelector("old-brand", { placementNodeIds: [placement] }),
        itemRevisionId: "old-brand-v1", amount: stockAmount(value, "piece"),
        method: InventoryAllocationMethod.Fifo,
      });
    }
    await receiveMember({
      inventory, operationId: "receive-outside-member-shortage", itemId: "old-brand",
      itemRevisionId: "old-brand-v1", lotId: "LIVE", quantity: "2", occurredAtEpochMs: time1,
    });
    const request = {
      fungibilityRevisionId: "brand-pool-v1", requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
    };
    const preview = await inventory.fungibility.plan({ ...request, atEpochMs: time2 });
    expect(preview.lines).toMatchObject([{
      position: { lotId: "LIVE", placementNodeId: "store" },
      memberQuantity: parseQuantity("1", "piece"),
    }]);
    expect(await inventory.fungibility.issue({
      ...request, operationId: "issue-outside-member-shortage", occurredAtEpochMs: time2,
    })).toMatchObject({
      event: { stockEffects: [{
        position: { lotId: "LIVE", placementNodeId: "store" },
        measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } },
      }] },
    });
  });

  it("selects a storable stock line when the member's total capacity cannot be stored", async () => {
    const inventory = createInventoryOnce({
      catalog: fungibilityCatalog(), storage: createInMemoryInventoryDurableStorage(), clock: clockAt(time3),
      deficitPolicy: InventoryDeficitPolicy.Record,
    });
    for (const { lotId, quantity, occurredAtEpochMs } of [
      { lotId: "OLDER", quantity: String(Number.MAX_SAFE_INTEGER), occurredAtEpochMs: time0 },
      { lotId: "NEWER", quantity: "0.1", occurredAtEpochMs: time1 },
    ]) {
      await receiveMember({
        inventory, operationId: lotId, itemId: "old-brand", itemRevisionId: "old-brand-v1",
        lotId, quantity, occurredAtEpochMs,
      });
    }
    const request = {
      fungibilityRevisionId: "brand-pool-v1", requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
    };
    expect((await inventory.fungibility.plan({ ...request, atEpochMs: time2 })).lines).toMatchObject([{
      position: { lotId: "OLDER" }, memberQuantity: parseQuantity("1", "piece"),
    }]);
    expect((await inventory.fungibility.issue({
      ...request, operationId: "wide-member-capacity", occurredAtEpochMs: time2,
    })).event.stockEffects).toMatchObject([{
      position: { lotId: "OLDER" }, measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } },
    }]);
  });

  it("pins operations to the supplied revision even when a newer pool is active", async () => {
    const catalog = fungibilityCatalog("brand-pool-v2");
    const inventory = createInventoryOnce({
      catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await receiveMember({
      inventory,
      operationId: "receive-pinned-old",
      itemId: "old-brand",
      itemRevisionId: "old-brand-v1",
      lotId: "PINNED-OLD",
      quantity: "1",
      occurredAtEpochMs: time0,
      expiresAtEpochMs: 1801440000000,
    });
    await receiveMember({
      inventory,
      operationId: "receive-pinned-new",
      itemId: "new-brand",
      itemRevisionId: "new-brand-v1",
      lotId: "PINNED-NEW",
      quantity: "1",
      occurredAtEpochMs: time1,
      expiresAtEpochMs: 1803859200000,
    });
    await receiveMember({
      inventory,
      operationId: "receive-pinned-double",
      itemId: "double-strength",
      itemRevisionId: "double-strength-v1",
      lotId: "PINNED-DOUBLE",
      quantity: "1",
      occurredAtEpochMs: time2,
      expiresAtEpochMs: 1798761600000,
    });

    expect(
      (await inventory.fungibility.activeDefinition("brand-pool")).revisionId
    ).toBe("brand-pool-v2");
    const command = {
      operationId: "issue-against-frozen-v1",
      occurredAtEpochMs: time3,
      fungibilityRevisionId: "brand-pool-v1",
      requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fefo,
      scope: { placementNodeIds: ["store"] },
      reason: "Fulfilled against the older reviewed pool contract.",
    };
    const issued = await inventory.fungibility.issue(command);
    const replayed = await inventory.fungibility.issue(command);
    expect(replayed.replayed).toBe(true);
    expect(issued.event.stockEffects).toHaveLength(1);
    expect(issued.event.stockEffects[0]?.position.itemId).toBe("old-brand");
    expect(issued.event.stockEffects[0]?.position.itemId).not.toBe(
      "double-strength"
    );
    expect(issued.event.metadata?.inventoryOnceFungibility).toMatchObject({
      poolId: "brand-pool",
      revisionId: "brand-pool-v1",
      requested: "1",
    });
    expect(
      (await inventory.read.positions({ itemId: "double-strength" }))[0]
        ?.measurements.primary.quantity.amountMinor
    ).toBe(1);
  });

  it("uses exact common-basis ratios while the emitted event retains the chosen member item", async () => {
    const catalog = fungibilityCatalog();
    const inventory = createInventoryOnce({
      catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await receiveMember({
      inventory,
      operationId: "receive-ratio-old",
      itemId: "old-brand",
      itemRevisionId: "old-brand-v1",
      lotId: "RATIO-OLD",
      quantity: "2",
      occurredAtEpochMs: time0,
      expiresAtEpochMs: 1809129600000,
    });
    await receiveMember({
      inventory,
      operationId: "receive-ratio-double",
      itemId: "double-strength",
      itemRevisionId: "double-strength-v1",
      lotId: "RATIO-DOUBLE",
      quantity: "1",
      occurredAtEpochMs: time1,
      expiresAtEpochMs: 1798761600000,
    });

    const preview = await inventory.fungibility.plan({
      fungibilityRevisionId: "brand-pool-v2",
      requested: parseQuantity("2", "dose-equivalent"),
      method: InventoryAllocationMethod.Fefo,
      scope: { placementNodeIds: ["store"] },
      atEpochMs: time3,
    });
    expect(preview.shortfall.amountMinor).toBe(0);
    expect(preview.lines).toHaveLength(1);
    expect(preview.lines[0]).toMatchObject({
      itemRevisionId: "double-strength-v1",
      memberQuantity: { amountMinor: 1, unit: "piece" },
      poolQuantity: { amountMinor: 2, unit: "dose-equivalent" },
    });

    const issued = await inventory.fungibility.issue({
      operationId: "issue-double-as-two-equivalents",
      occurredAtEpochMs: time3,
      fungibilityRevisionId: "brand-pool-v2",
      requested: parseQuantity("2", "dose-equivalent"),
      method: InventoryAllocationMethod.Fefo,
      scope: { placementNodeIds: ["store"] },
      reason: "One double-strength member satisfies two reviewed equivalents.",
    });
    expect(issued.event.stockEffects[0]?.position).toMatchObject({
      itemId: "double-strength",
      itemRevisionId: "double-strength-v1",
      lotId: "RATIO-DOUBLE",
    });
    expect(
      await inventory.read.positions({ itemId: "double-strength" })
    ).toEqual([]);
    expect(
      (
        await inventory.fungibility.summary({
          fungibilityRevisionId: "brand-pool-v2",
          scope: { placementNodeIds: ["store"] },
        })
      ).total.amountMinor
    ).toBe(2);
  });

  it.each(["1.5", "1"])("uses only exact subsets of loose and intact rows with a %s pool reference",
    async (poolQuantity) => {
    const packaged = defineScalarInventoryItem({
      itemId: "awkward-packaged",
      revisionId: "awkward-packaged-v1",
      axisId: "pieces",
      unit: "piece",
    });
    const alternative = defineScalarInventoryItem({
      itemId: "awkward-alternative",
      revisionId: "awkward-alternative-v1",
      axisId: "pieces",
      unit: "piece",
    });
    const pack2 = defineScalarInventoryPackaging({
      revisionId: "awkward-pack-2-v1",
      item: packaged,
      packageUnit: "pack",
      contains: "2",
    });
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "awkward-pool",
      revisionId: "awkward-pool-v1",
      basisUnit: "equivalent",
      members: [
        {
          item: packaged,
          memberQuantity: "3",
          poolQuantity,
        },
        { item: alternative },
      ],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [packaged, alternative],
      activeItemRevisionIds: {
        [packaged.itemId]: packaged.revisionId,
        [alternative.itemId]: alternative.revisionId,
      },
      packagingRevisions: [pack2],
      fungibilityRevisions: [pool],
      activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const inventory = createInventoryOnce({
      catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await inventory.stock.receive({
      operationId: "receive-two-piece-packs",
      occurredAtEpochMs: time0,
      to: { itemId: packaged.itemId, placementNodeId: "store" },
      amount: packageAmount(4, pack2.revisionId),
    });

    const blocked = await inventory.fungibility.plan({
      fungibilityRevisionId: pool.revisionId,
      requested: parseQuantity(poolQuantity, "equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      atEpochMs: time1,
    });
    expect(blocked.lines).toEqual([]);
    expect(blocked.shortfall).toEqual(parseQuantity(poolQuantity, "equivalent"));
    expect(blocked.incrementBlockedStock).toBe(true);

    const legalAmount = parseQuantity(poolQuantity === "1" ? "2" : "3", "equivalent");
    const legal = await inventory.fungibility.plan({
      fungibilityRevisionId: pool.revisionId,
      requested: legalAmount,
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      atEpochMs: time1,
    });
    expect(legal.lines).toHaveLength(1);
    expect(legal.lines[0]?.amount).toMatchObject({
      count: 3,
      packagingRevisionId: pack2.revisionId,
    });
    expect(legal.lines[0]?.memberQuantity).toEqual(parseQuantity("6", "piece"));
    expect(legal.lines[0]?.poolQuantity).toEqual(legalAmount);
    expect(legal.shortfall).toEqual(parseQuantity("0", "equivalent"));
    await inventory.stock.receive({
      operationId: "receive-loose-remainder", occurredAtEpochMs: time0,
      to: { itemId: packaged.itemId, placementNodeId: "loose-store" },
      amount: stockAmount("10", "piece"),
    });
    const loose = await inventory.fungibility.plan({
      fungibilityRevisionId: pool.revisionId,
      requested: parseQuantity(poolQuantity, "equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["loose-store"] },
      atEpochMs: time1,
    });
    expect(loose.lines).toMatchObject([{
      memberQuantity: parseQuantity("3", "piece"),
      poolQuantity: parseQuantity(poolQuantity, "equivalent"),
    }]);
    expect(loose.shortfall).toEqual(parseQuantity(poolQuantity === "1" ? "0" : "0.0", "equivalent"));
  });


  it.each([false, true].flatMap((canonical) => [false, true].map((transfer) => ({ canonical, transfer }))))(
    "diagnoses a partly used earlier package row (canonical=$canonical, transfer=$transfer)", async ({ canonical, transfer }) => {
      const older = oldBrand();
      const newer = newBrand();
      const pack = defineScalarInventoryPackaging({ revisionId: "two-piece", item: older, packageUnit: "pack", contains: "2" });
      const pool = defineScalarInventoryFungibilityPool({ poolId: "partial-row", revisionId: "partial-row-v1",
        basisUnit: "equivalent", members: [{ item: older }, { item: newer }] });
      const catalog = defineInventoryCatalog({ itemRevisions: [older, newer],
        activeItemRevisionIds: { [older.itemId]: older.revisionId, [newer.itemId]: newer.revisionId },
        packagingRevisions: [pack], fungibilityRevisions: [pool], activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId } });
      const backing = createInMemoryInventoryDurableStorage();
      const inventory = createInventoryOnce({ catalog, storage: canonical ? canonicalForwardingStorage(backing) : backing, clock: clockAt(time3) });
      await inventory.stock.receive({ operationId: "boxes", occurredAtEpochMs: time0,
        to: { itemId: older.itemId, placementNodeId: "store", lotId: "older" }, amount: packageAmount(2, pack.revisionId) });
      await inventory.stock.receive({ operationId: "loose", occurredAtEpochMs: time1,
        to: { itemId: newer.itemId, placementNodeId: "store", lotId: "newer" }, amount: stockAmount("1", "piece") });
      const request = { fungibilityRevisionId: pool.revisionId, method: InventoryAllocationMethod.Fifo,
        scope: { placementNodeIds: ["store"] }, atEpochMs: time2,
        ...(transfer ? { reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "destination" } } : {}) };
      const before = await backing.readWorld();
      expect(await inventory.fungibility.plan({ ...request, requested: parseQuantity("2", "equivalent") })).toMatchObject({
        lines: [{ amount: packageAmount(1, pack.revisionId) }], shortfall: parseQuantity("0", "equivalent"), incrementBlockedStock: false,
      });
      expect(await inventory.fungibility.plan({ ...request, requested: parseQuantity("3", "equivalent") })).toMatchObject({
        lines: [{ amount: packageAmount(1, pack.revisionId) }, { amount: stockAmount("1", "piece") }],
        shortfall: parseQuantity("0", "equivalent"), incrementBlockedStock: true,
      });
      expect(await backing.readWorld()).toEqual(before);
      const command = { ...request, operationId: "move", occurredAtEpochMs: time2, requested: parseQuantity("3", "equivalent") };
      const result = transfer ? await inventory.fungibility.transfer({ ...command, toPlacementNodeId: "destination" })
        : await inventory.fungibility.issue(command);
      expect(result.event.stockEffects).toHaveLength(transfer ? 4 : 2);
      // Committed journal order follows position identity, independently of FIFO selection order.
      for (const placementNodeId of transfer ? ["store", "destination"] : ["store"]) {
        const sign = placementNodeId === "store" ? "-" : "";
        expect(result.event.stockEffects).toEqual(expect.arrayContaining([
          expect.objectContaining({ position: { itemId: older.itemId, itemRevisionId: older.revisionId,
            placementNodeId, lotId: "older", packagingRevisionId: pack.revisionId },
            measurementsDelta: { primary: { axisId: "pieces", quantity: parseQuantity(sign + "2", "piece") }, independent: [] } }),
          expect.objectContaining({ position: { itemId: newer.itemId, itemRevisionId: newer.revisionId,
            placementNodeId, lotId: "newer" },
            measurementsDelta: { primary: { axisId: "pieces", quantity: parseQuantity(sign + "1", "piece") }, independent: [] } }),
        ]));
      }
    }
  );

  it("does not misdescribe a half-unit serial debt as a whole-transfer increment blockage", async () => {
    const inventory = createInventoryOnce({ catalog: fungibilityCatalog(), clock: clockAt(time3),
      storage: createInMemoryInventoryDurableStorage(), deficitPolicy: InventoryDeficitPolicy.Record });
    await inventory.stock.issue({ operationId: "debt", occurredAtEpochMs: time0,
      from: { itemId: "old-brand", placementNodeId: "destination", serialId: "S" },
      amount: stockAmount("0.5", "piece") });
    await inventory.stock.receive({ operationId: "older", occurredAtEpochMs: time0 + 1,
      to: { itemId: "old-brand", placementNodeId: "store", serialId: "S" }, amount: stockAmount("1", "piece") });
    await inventory.stock.receive({ operationId: "loose", occurredAtEpochMs: time0 + 2,
      to: { itemId: "new-brand", placementNodeId: "store" }, amount: stockAmount("1", "piece") });
    const preview = await inventory.fungibility.plan({ requested: parseQuantity("1", "dose-equivalent"),
      fungibilityRevisionId: "brand-pool-v1", method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] }, atEpochMs: time2,
      reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "destination" } });
    expect(preview.lines.map(({ position }) => position.itemId)).toEqual(["new-brand"]);
    expect(preview.incrementBlockedStock).toBe(false);
  });

  it.each([false, true])("keeps serial increments in transfer shortfall advice (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog: fungibilityCatalog(), storage: canonical ? canonicalForwardingStorage(backing) : backing,
      clock: clockAt(time3) });
    await inventory.stock.receive({ operationId: "serial", occurredAtEpochMs: time0,
      to: { itemId: "old-brand", placementNodeId: "store", serialId: "S" }, amount: stockAmount("1", "piece") });
    const request = { fungibilityRevisionId: "brand-pool-v1", method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] }, requested: parseQuantity("0.5", "dose-equivalent") };
    const before = await backing.readWorld();
    expect(await inventory.fungibility.plan({ ...request, atEpochMs: time2,
      reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "destination" } })).toMatchObject({
        lines: [], shortfall: request.requested, incrementBlockedStock: true,
      });
    await expect(inventory.fungibility.transfer({ ...request, operationId: "half", occurredAtEpochMs: time2,
      toPlacementNodeId: "destination" })).rejects.toThrow("exact allocation increments");
    expect(await backing.readWorld()).toEqual(before);
    const complete = await inventory.fungibility.transfer({ ...request, operationId: "whole", occurredAtEpochMs: time2,
      requested: parseQuantity("1", "dose-equivalent"), toPlacementNodeId: "destination" });
    expect(complete.event.stockEffects).toHaveLength(2);
    for (const placementNodeId of ["store", "destination"]) {
      expect(complete.event.stockEffects).toContainEqual(expect.objectContaining({
        position: { itemId: "old-brand", itemRevisionId: "old-brand-v1", serialId: "S", placementNodeId },
        measurementsDelta: { primary: { axisId: "pieces",
          quantity: parseQuantity(placementNodeId === "store" ? "-1" : "1", "piece") }, independent: [] },
      }));
    }
  });

  it("keeps the increment reason when an eligible box cannot supply one member pick", async () => {
    const older = oldBrand();
    const newer = newBrand();
    const pack = defineScalarInventoryPackaging({
      revisionId: "three-piece-pack", item: older, packageUnit: "pack", contains: "3",
    });
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "whole-reference", revisionId: "whole-reference-v1", basisUnit: "equivalent",
      members: [{ item: older, memberQuantity: "2" }, { item: newer, poolQuantity: "0.5" }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [older, newer],
      activeItemRevisionIds: { [older.itemId]: older.revisionId, [newer.itemId]: newer.revisionId },
      packagingRevisions: [pack], fungibilityRevisions: [pool],
      activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const inventory = createInventoryOnce({
      catalog, storage: createInMemoryInventoryDurableStorage(), clock: clockAt(time3),
    });
    const plan = {
      fungibilityRevisionId: pool.revisionId, method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] }, atEpochMs: time2,
    };
    const wantOne = parseQuantity("1", "equivalent");
    expect(await inventory.fungibility.plan({ ...plan, requested: wantOne })).toMatchObject({
      lines: [], shortfall: wantOne, incrementBlockedStock: false,
    });
    await inventory.stock.receive({
      operationId: "receive-first-three-piece-box", occurredAtEpochMs: time0,
      to: { itemId: older.itemId, placementNodeId: "store" }, amount: packageAmount(1, pack.revisionId),
    });
    expect(await inventory.fungibility.plan({ ...plan, requested: wantOne })).toMatchObject({
      lines: [], shortfall: wantOne, incrementBlockedStock: true,
    });
    const wantHundred = parseQuantity("100", "equivalent");
    for (const allowAllocatedStock of [false, true]) {
      expect(await inventory.fungibility.plan({ ...plan, requested: wantHundred, allowAllocatedStock })).toMatchObject({
        lines: [], shortfall: wantHundred, incrementBlockedStock: false,
      });
    }
    await inventory.stock.receive({
      operationId: "receive-loose-alternative", occurredAtEpochMs: time1,
      to: { itemId: newer.itemId, placementNodeId: "store" }, amount: stockAmount("3", "piece"),
    });
    expect(await inventory.fungibility.plan({ ...plan, requested: wantOne })).toMatchObject({
      lines: [{ itemRevisionId: newer.revisionId, memberQuantity: parseQuantity("2", "piece") }],
      shortfall: parseQuantity("0", "equivalent"), incrementBlockedStock: false,
    });
    await inventory.stock.receive({
      operationId: "receive-second-three-piece-box", occurredAtEpochMs: time1,
      to: { itemId: older.itemId, placementNodeId: "store" }, amount: packageAmount(1, pack.revisionId),
    });
    expect(await inventory.fungibility.plan({ ...plan, requested: wantOne })).toMatchObject({
      lines: [{ itemRevisionId: newer.revisionId, memberQuantity: parseQuantity("2", "piece") }],
      shortfall: parseQuantity("0", "equivalent"), incrementBlockedStock: true,
    });
    expect(await inventory.fungibility.plan({ ...plan, requested: parseQuantity("3", "equivalent") })).toMatchObject({
      lines: [{ amount: packageAmount(2, pack.revisionId), memberQuantity: parseQuantity("6", "piece") }],
      shortfall: parseQuantity("0", "equivalent"), incrementBlockedStock: false,
    });
    // One older box now fits physically at 1.5 equivalents but is smaller than its legal pool increment.
    expect(await inventory.fungibility.plan({ ...plan, requested: parseQuantity("1.5", "equivalent") })).toMatchObject({
      lines: [{ itemRevisionId: newer.revisionId, memberQuantity: parseQuantity("3", "piece") }],
      shortfall: parseQuantity("0.0", "equivalent"), incrementBlockedStock: true,
    });
    await inventory.stock.receive({
      operationId: "receive-three-boxes", occurredAtEpochMs: time1,
      to: { itemId: older.itemId, placementNodeId: "three-box-store" }, amount: packageAmount(3, pack.revisionId),
    });
    const threeBoxes = { ...plan, scope: { placementNodeIds: ["three-box-store"] } };
    const allThree = parseQuantity("4.5", "equivalent");
    expect(await inventory.fungibility.plan({ ...threeBoxes, requested: allThree })).toMatchObject({
      lines: [], shortfall: allThree, incrementBlockedStock: true,
    });
    expect(await inventory.fungibility.plan({ ...threeBoxes, requested: parseQuantity("3", "equivalent") })).toMatchObject({
      lines: [{ amount: packageAmount(2, pack.revisionId) }],
      shortfall: parseQuantity("0", "equivalent"), incrementBlockedStock: false,
    });
  });

  it.each([[false, "2"], [true, "2"], [true, "3"]] as const)("diagnoses discarded reference capacity (earlier: %s, member reference: %s)", async (earlier, reference) => {
    const item = defineScalarInventoryItem({ itemId: "bulk", revisionId: "bulk-v1", axisId: "weight", unit: "kg" });
    const other = defineScalarInventoryItem({ itemId: "other", revisionId: "other-v1", axisId: "weight", unit: "kg" });
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "loose-reference", revisionId: "loose-reference-v1", basisUnit: "equivalent",
      members: [{ item, memberQuantity: reference }, { item: other }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item, other], activeItemRevisionIds: { [item.itemId]: item.revisionId, [other.itemId]: other.revisionId },
      fungibilityRevisions: [pool], activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const inventory = createInventoryOnce({ catalog, storage: createInMemoryInventoryDurableStorage(), clock: clockAt(time3) });
    await inventory.stock.receive({
      operationId: "remainder", occurredAtEpochMs: earlier ? time0 : time1,
      to: { itemId: item.itemId, lotId: "remainder", placementNodeId: "store" }, amount: stockAmount("1", "kg"),
    });
    await inventory.stock.receive({
      operationId: "whole-reference", occurredAtEpochMs: earlier ? time1 : time0,
      to: { itemId: item.itemId, lotId: "complete", placementNodeId: "store" }, amount: stockAmount(reference, "kg"),
    });
    const plan = await inventory.fungibility.plan({
      fungibilityRevisionId: pool.revisionId, requested: parseQuantity("1.0", "equivalent"),
      method: InventoryAllocationMethod.Fifo, atEpochMs: time2,
    });
    expect(plan.lines.map(({ position }) => position.lotId)).toEqual(["complete"]);
    expect(plan.shortfall.amountMinor).toBe(0);
    expect(plan.incrementBlockedStock).toBe(earlier);
  });

  it.each(["none", "elsewhere", "source"])("separates package increments from claim and stock shortfalls (%s claim)", async (claim) => {
    const item = oldBrand();
    const alternative = newBrand();
    const pack = defineScalarInventoryPackaging({ revisionId: "two-pack", item, packageUnit: "box", contains: "2" });
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "package-pool", revisionId: "package-pool-v1", basisUnit: "equivalent", members: [{ item }, { item: alternative }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item, alternative], activeItemRevisionIds: { [item.itemId]: item.revisionId, [alternative.itemId]: alternative.revisionId },
      packagingRevisions: [pack], fungibilityRevisions: [pool], activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const inventory = createInventoryOnce({ catalog, storage: createInMemoryInventoryDurableStorage(), clock: clockAt(time3) });
    const source = { itemId: item.itemId, placementNodeId: "store" };
    await inventory.stock.receive({ operationId: "receive-box", occurredAtEpochMs: time0, to: source, amount: packageAmount(1, pack.revisionId) });
    if (claim !== "none") {
      const placementNodeId = claim === "source" ? "store" : "separate";
      if (claim === "elsewhere") await inventory.stock.receive({
        operationId: "receive-separate", occurredAtEpochMs: time0,
        to: { ...source, placementNodeId }, amount: stockAmount("2", "piece"),
      });
      await inventory.reservations.reserve({
        operationId: "reserve-stock", reservationId: "hold", itemRevisionId: item.revisionId, createdAtEpochMs: time1,
        selector: inventoryStockSelector(item.itemId, { placementNodeIds: [placementNodeId] }), requested: parseQuantity("2", "piece"),
      });
    }
    const plan = { fungibilityRevisionId: pool.revisionId, method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["store"] } };
    const one = parseQuantity("1", "equivalent");
    const two = parseQuantity("2", "equivalent");
    const three = parseQuantity("3", "equivalent");
    expect(await inventory.fungibility.plan({ ...plan, atEpochMs: time2, requested: one })).toMatchObject({
      lines: [], shortfall: one, incrementBlockedStock: true, allocationConstraintBlockedStock: false,
    });
    expect(await inventory.fungibility.plan({ ...plan, atEpochMs: time2, requested: two })).toMatchObject(claim === "source"
      ? { lines: [], shortfall: two, incrementBlockedStock: false, allocationConstraintBlockedStock: true }
      : { lines: [{ amount: packageAmount(1, pack.revisionId) }], shortfall: parseQuantity("0", "equivalent"), incrementBlockedStock: false });
    expect(await inventory.fungibility.plan({ ...plan, atEpochMs: time2, requested: three })).toMatchObject({
      lines: [], shortfall: three, incrementBlockedStock: false, allocationConstraintBlockedStock: false,
    });
    const movement = { ...plan, occurredAtEpochMs: time2, toPlacementNodeId: "destination" };
    await expect(inventory.fungibility.transfer({ ...movement, operationId: "transfer-one", requested: one })).rejects.toThrow("exact allocation increments");
    await expect(inventory.fungibility.transfer({ ...movement, operationId: "transfer-three", requested: three })).rejects.toThrow("insufficient eligible stock");
    const moved = await inventory.fungibility.transfer({ ...movement, operationId: "transfer-two", requested: two });
    expect(moved.event.stockEffects).toMatchObject([
      { position: { placementNodeId: "destination", packagingRevisionId: pack.revisionId }, measurementsDelta: { primary: { quantity: parseQuantity("2", "piece") } } },
      { position: { placementNodeId: "store", packagingRevisionId: pack.revisionId }, measurementsDelta: { primary: { quantity: parseQuantity("-2", "piece") } } },
    ]);
  });

  it("diagnoses an earlier package increment once its claim has been released", async () => {
    const item = oldBrand();
    const alternative = newBrand();
    const larger = defineScalarInventoryPackaging({ revisionId: "larger", item, packageUnit: "box", contains: "2" });
    const smaller = defineScalarInventoryPackaging({ revisionId: "smaller", item: alternative, packageUnit: "box", contains: "1" });
    const catalog = extendInventoryCatalog({ catalog: fungibilityCatalog(), packagingRevisions: [larger, smaller] });
    const inventory = createInventoryOnce({ catalog, storage: createInMemoryInventoryDurableStorage(), clock: clockAt(time3) });
    await inventory.stock.receive({
      operationId: "receive-large", occurredAtEpochMs: time0, to: { itemId: item.itemId, placementNodeId: "store" },
      amount: packageAmount(1, larger.revisionId),
    });
    await inventory.stock.receive({
      operationId: "receive-small", occurredAtEpochMs: time0 + 1,
      to: { itemId: alternative.itemId, placementNodeId: "store" }, amount: packageAmount(1, smaller.revisionId),
    });
    await inventory.reservations.reserve({
      operationId: "reserve", reservationId: "hold", itemRevisionId: item.revisionId, createdAtEpochMs: time1,
      selector: { itemId: item.itemId, placementNodeIds: ["store"] }, requested: parseQuantity("2", "piece"),
    });
    await inventory.reservations.release({ operationId: "release", reservationId: "hold", occurredAtEpochMs: time2 });
    const request = {
      fungibilityRevisionId: "brand-pool-v1", requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo, atEpochMs: time3, scope: { placementNodeIds: ["store"] },
    };
    for (const [reservationAtEpochMs, blocked] of [[time1, false], [time3, true]] as const) {
      expect(await inventory.fungibility.plan({ ...request, reservationAtEpochMs })).toMatchObject({
        lines: [{ position: { itemId: alternative.itemId } }], shortfall: parseQuantity("0", "dose-equivalent"),
        incrementBlockedStock: blocked,
      });
    }
  });

  it.each([false, true])("diagnoses a free package behind a claim-bound package (canonical: %s)", async (canonical) => {
    const item = oldBrand();
    const pack = defineScalarInventoryPackaging({ revisionId: "diagnostic-pack", item, packageUnit: "box", contains: "2" });
    const catalog = extendInventoryCatalog({ catalog: fungibilityCatalog(), packagingRevisions: [pack] });
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({
      catalog, storage: canonical ? canonicalForwardingStorage(backing) : backing, clock: clockAt(time3),
    });
    for (const [lotId, occurredAtEpochMs] of [["first", time0], ["second", time1], ["loose", time2]] as const) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}`, occurredAtEpochMs,
        to: { itemId: item.itemId, placementNodeId: "store", lotId },
        amount: lotId === "loose" ? stockAmount("1", "piece") : packageAmount(1, pack.revisionId),
      });
    }
    const request = {
      fungibilityRevisionId: "brand-pool-v1", requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo, atEpochMs: time3, scope: { placementNodeIds: ["store"] },
    };
    for (const [lotId, blocked] of [[undefined, true], ["first", true], ["second", false]] as const) {
      if (lotId !== undefined) {
        await inventory.reservations.reserve({
          operationId: `reserve-${lotId}`, reservationId: `hold-${lotId}`, itemRevisionId: item.revisionId,
          createdAtEpochMs: time2, selector: { itemId: item.itemId, placementNodeIds: ["store"], lotIds: [lotId] },
          requested: parseQuantity("2", "piece"),
        });
      }
      await checkDiagnostic(blocked);
    }
    for (const lotId of ["first", "second"]) {
      await inventory.reservations.allocate({
        operationId: `allocate-${lotId}`, reservationId: `hold-${lotId}`, occurredAtEpochMs: time2,
        allocations: [{
          position: { itemId: item.itemId, itemRevisionId: item.revisionId, placementNodeId: "store", lotId, packagingRevisionId: pack.revisionId },
          quantity: parseQuantity("2", "piece"),
        }],
      });
    }
    await checkDiagnostic(false);

    /** The same override controls both the actual pick and its hypothetical increment diagnosis. */
    async function checkDiagnostic(blocked: boolean): Promise<void> {
      for (const allowAllocatedStock of [false, true]) {
        const plan = await inventory.fungibility.plan({ ...request, allowAllocatedStock });
        expect(plan.lines.map(({ position }) => position.lotId)).toEqual(["loose"]);
        expect(plan.shortfall).toEqual(parseQuantity("0", "dose-equivalent"));
        expect(plan.incrementBlockedStock).toBe(allowAllocatedStock || blocked);
      }
    }
  });

  it("reports a pool increment obstruction for loose stock with enough raw capacity", async () => {
    const material = defineScalarInventoryItem({
      itemId: "loose-material", revisionId: "loose-material-v1", axisId: "weight", unit: "kg",
    });
    const alternative = defineScalarInventoryItem({
      itemId: "other-material", revisionId: "other-material-v1", axisId: "weight", unit: "kg",
    });
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "whole-reference", revisionId: "whole-reference-v1", basisUnit: "equivalent",
      members: [{ item: material, memberQuantity: "2" }, { item: alternative }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [material, alternative],
      activeItemRevisionIds: { [material.itemId]: material.revisionId, [alternative.itemId]: alternative.revisionId },
      fungibilityRevisions: [pool], activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const inventory = createInventoryOnce({ catalog, storage: createInMemoryInventoryDurableStorage(), clock: clockAt(time3) });
    await inventory.stock.receive({
      operationId: "receive-seven-loose-kilograms", occurredAtEpochMs: time0,
      to: { itemId: material.itemId, placementNodeId: "store" }, amount: stockAmount("7", "kg"),
    });
    const plan = {
      fungibilityRevisionId: pool.revisionId, method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] }, atEpochMs: time2,
    };
    const exactCapacity = parseQuantity("3.5", "equivalent");
    const aboveCapacity = parseQuantity("4", "equivalent");
    expect(await inventory.fungibility.plan({ ...plan, requested: exactCapacity })).toMatchObject({
      lines: [], shortfall: exactCapacity, incrementBlockedStock: true,
    });
    expect(await inventory.fungibility.plan({ ...plan, requested: aboveCapacity })).toMatchObject({
      lines: [], shortfall: aboveCapacity, incrementBlockedStock: false,
    });
  });

  it.each([false, true])("reports exact allocation increments for a loose reference with a repeating conversion (canonical=%s)", async (canonical) => {
    const material = defineScalarInventoryItem({
      itemId: "loose-material", revisionId: "loose-material-v1", axisId: "weight", unit: "kg",
    });
    const alternative = defineScalarInventoryItem({
      itemId: "other-material", revisionId: "other-material-v1", axisId: "weight", unit: "kg",
    });
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "reference-ratio", revisionId: "reference-ratio-v1", basisUnit: "equivalent",
      members: [{ item: material, memberQuantity: "3", poolQuantity: "7" }, { item: alternative }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [material, alternative], fungibilityRevisions: [pool],
      activeItemRevisionIds: { [material.itemId]: material.revisionId, [alternative.itemId]: alternative.revisionId },
      activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage: canonical ? canonicalForwardingStorage(backing) : backing, clock: clockAt(time3) });
    const to = { itemId: material.itemId, placementNodeId: "store" };
    await inventory.stock.receive({ operationId: "receive-two-kg", occurredAtEpochMs: time0, to, amount: stockAmount("2", "kg") });
    const plan = { fungibilityRevisionId: pool.revisionId, method: InventoryAllocationMethod.Fifo };
    const one = parseQuantity("1", "equivalent");
    expect(await inventory.fungibility.plan({ ...plan, requested: one, atEpochMs: time2 })).toMatchObject({
      lines: [], shortfall: one, incrementBlockedStock: true,
    });
    await expect(inventory.fungibility.issue({
      ...plan, operationId: "issue-one-equivalent", occurredAtEpochMs: time2, requested: one,
    })).rejects.toThrow("eligible members' exact allocation increments");
    const beforeTransfer = await backing.readWorld();
    expect(await inventory.fungibility.plan({ ...plan, requested: one, atEpochMs: time2,
      scope: { placementNodeIds: ["store"] },
      reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "destination" } })).toMatchObject({
        lines: [], shortfall: one, incrementBlockedStock: true,
      });
    await expect(inventory.fungibility.transfer({ ...plan, operationId: "transfer-one", occurredAtEpochMs: time2,
      requested: one, scope: { placementNodeIds: ["store"] }, toPlacementNodeId: "destination" })).rejects.toThrow("exact allocation increments");
    expect(await backing.readWorld()).toEqual(beforeTransfer);
    await inventory.stock.receive({ operationId: "complete-reference", occurredAtEpochMs: time1, to, amount: stockAmount("1", "kg") });
    const issued = await inventory.fungibility.issue({
      ...plan, operationId: "issue-seven-equivalents", occurredAtEpochMs: time2, requested: parseQuantity("7", "equivalent"),
    });
    expect(issued.event.stockEffects).toMatchObject([{
      position: { itemId: material.itemId }, measurementsDelta: { primary: { quantity: parseQuantity("-3", "kg") } },
    }]);
  });

  it("compares repeating raw member equivalents exactly at the increment boundary", async () => {
    const older = oldBrand();
    const newer = newBrand();
    const single = defineScalarInventoryPackaging({ revisionId: "single", item: older, packageUnit: "pack", contains: "1" });
    const double = defineScalarInventoryPackaging({ revisionId: "double", item: newer, packageUnit: "pack", contains: "2" });
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "thirds", revisionId: "thirds-v1", basisUnit: "equivalent",
      members: [{ item: older, memberQuantity: "3" }, { item: newer, memberQuantity: "3" }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [older, newer],
      activeItemRevisionIds: { [older.itemId]: older.revisionId, [newer.itemId]: newer.revisionId },
      packagingRevisions: [single, double], fungibilityRevisions: [pool], activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const inventory = createInventoryOnce({ catalog, storage: createInMemoryInventoryDurableStorage(), clock: clockAt(time3) });
    await inventory.stock.receiveMany({
      operationId: "receive-one-third-and-two-thirds", occurredAtEpochMs: time0,
      lines: [
        { to: { itemId: older.itemId, placementNodeId: "store" }, amount: packageAmount(1, single.revisionId) },
        { to: { itemId: newer.itemId, placementNodeId: "store" }, amount: packageAmount(1, double.revisionId) },
      ],
    });
    const plan = { fungibilityRevisionId: pool.revisionId, method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] }, atEpochMs: time2 };
    const exactCapacity = parseQuantity("1", "equivalent");
    const aboveCapacity = parseQuantity("1.01", "equivalent");
    expect(await inventory.fungibility.plan({ ...plan, requested: exactCapacity })).toMatchObject({
      lines: [], shortfall: exactCapacity, incrementBlockedStock: true,
    });
    expect(await inventory.fungibility.plan({ ...plan, requested: aboveCapacity })).toMatchObject({
      lines: [], shortfall: aboveCapacity, incrementBlockedStock: false,
    });
  });

  it("skips a 180 kg drum that cannot supply an exact whole-pound pool pick", async () => {
    const drumMaterial = defineScalarInventoryItem({
      itemId: "drum-material", revisionId: "drum-material-v1", axisId: "weight", unit: "kg",
    });
    const looseMaterial = defineScalarInventoryItem({
      itemId: "loose-material", revisionId: "loose-material-v1", axisId: "weight", unit: "[lb_av]",
    });
    const drum = defineScalarInventoryPackaging({
      revisionId: "drum-180kg", item: drumMaterial, packageUnit: "drum", contains: "180",
    });
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "material-by-pound", revisionId: "material-by-pound-v1", basisUnit: "equivalent",
      members: [{ item: drumMaterial, memberQuantity: "0.45359237" }, { item: looseMaterial }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [drumMaterial, looseMaterial],
      activeItemRevisionIds: { [drumMaterial.itemId]: drumMaterial.revisionId, [looseMaterial.itemId]: looseMaterial.revisionId },
      packagingRevisions: [drum], fungibilityRevisions: [pool], activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const inventory = createInventoryOnce({ catalog, storage: createInMemoryInventoryDurableStorage(), clock: clockAt(time3) });
    await inventory.stock.receive({
      operationId: "receive-180kg-drum", occurredAtEpochMs: time0,
      to: { itemId: drumMaterial.itemId, placementNodeId: "store" }, amount: packageAmount(1, drum.revisionId),
    });
    await inventory.stock.receive({
      operationId: "receive-loose-pound", occurredAtEpochMs: time1,
      to: { itemId: looseMaterial.itemId, placementNodeId: "store" }, amount: stockAmount("1", "[lb_av]"),
    });
    const plan = await inventory.fungibility.plan({
      fungibilityRevisionId: pool.revisionId, requested: parseQuantity("1", "equivalent"),
      method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["store"] }, atEpochMs: time2,
    });
    expect(plan.lines).toMatchObject([{ itemRevisionId: looseMaterial.revisionId, amount: stockAmount("1", "[lb_av]") }]);
    expect(plan.shortfall).toEqual(parseQuantity("0", "equivalent"));
  });

  it("diagnoses unused older package capacity while keeping complete whole-package picks", async () => {
    const older = oldBrand();
    const newer = newBrand();
    const pack2 = defineScalarInventoryPackaging({
      revisionId: "two-piece-pack", item: older, packageUnit: "pack", contains: "2",
    });
    const pack1 = defineScalarInventoryPackaging({
      revisionId: "one-piece-pack", item: newer, packageUnit: "pack", contains: "1",
    });
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "intact-mixed-size", revisionId: "intact-mixed-size-v1", basisUnit: "equivalent",
      members: [{ item: older }, { item: newer }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [older, newer],
      activeItemRevisionIds: { [older.itemId]: older.revisionId, [newer.itemId]: newer.revisionId },
      packagingRevisions: [pack2, pack1], fungibilityRevisions: [pool],
      activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const inventory = createInventoryOnce({
      catalog, storage: createInMemoryInventoryDurableStorage(), clock: clockAt(time3),
    });
    await inventory.stock.receive({
      operationId: "receive-two-piece-boxes", occurredAtEpochMs: time0,
      to: { itemId: older.itemId, placementNodeId: "store" }, amount: packageAmount(2, pack2.revisionId),
    });
    await inventory.stock.receive({
      operationId: "receive-one-piece-box", occurredAtEpochMs: time1,
      to: { itemId: newer.itemId, placementNodeId: "store" }, amount: packageAmount(1, pack1.revisionId),
    });
    const packagingLookups = vi.spyOn(InventoryCatalog.prototype, "packagingRevision");
    try {
      const plan = await inventory.fungibility.plan({
        fungibilityRevisionId: pool.revisionId, requested: parseQuantity("3.000000", "equivalent"),
        method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["store"] }, atEpochMs: time2,
      });
      expect(plan.lines).toMatchObject([
        { amount: packageAmount(1, pack2.revisionId), memberQuantity: parseQuantity("2", "piece") },
        { amount: packageAmount(1, pack1.revisionId), memberQuantity: parseQuantity("1", "piece") },
      ]);
      expect(plan.shortfall).toEqual(parseQuantity("0.000000", "equivalent"));
      // The older row still holds a whole box, just as in the loose-alternative displacement case.
      expect(plan.incrementBlockedStock).toBe(true);
      expect(packagingLookups.mock.calls.length).toBeLessThan(100);
    } finally {
      packagingLookups.mockRestore();
    }
  });

  it("splits package-fixed independent measurements consistently with ordinary allocation", async () => {
    const packaged = defineInventoryItem({
      itemId: "fixed-measure-packaged",
      revisionId: "fixed-measure-packaged-v1",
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
        lot: InventoryTrackingRequirement.Optional,
        serial: InventoryTrackingRequirement.Optional,
      },
      qualifiedDimensions: [],
    });
    const alternative = defineScalarInventoryItem({
      itemId: "fixed-measure-alternative",
      revisionId: "fixed-measure-alternative-v1",
      axisId: "pieces",
      unit: "piece",
    });
    const packagingRevisionId = "fixed-measure-pack-v1";
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "fixed-measure-pool",
      revisionId: "fixed-measure-pool-v1",
      basisUnit: "equivalent",
      members: [{ item: packaged }, { item: alternative }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [packaged, alternative],
      activeItemRevisionIds: {
        [packaged.itemId]: packaged.revisionId,
        [alternative.itemId]: alternative.revisionId,
      },
      packagingRevisions: [{
        revisionId: packagingRevisionId,
        itemId: packaged.itemId,
        itemRevisionId: packaged.revisionId,
        packageUnit: unitCode("pack"),
        fixedContents: {
          primary: {
            axisId: packaged.primaryAxis.axisId,
            quantity: parseQuantity("2", "piece"),
          },
          independent: [{
            axisId: "weight",
            quantity: parseQuantity("3", "kg"),
          }],
        },
      }],
      fungibilityRevisions: [pool],
      activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const inventory = createInventoryOnce({
      catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await inventory.stock.receive({
      operationId: "receive-fixed-measure-packs",
      occurredAtEpochMs: time0,
      to: { itemId: packaged.itemId, placementNodeId: "store" },
      amount: packageAmount(2, packagingRevisionId),
    });

    const ordinary = await inventory.read.planAllocation({
      selector: inventoryStockSelector(packaged.itemId, { placementNodeIds: ["store"] }),
      amount: packageAmount(1, packagingRevisionId),
      method: InventoryAllocationMethod.Fifo,
      atEpochMs: time1,
    });
    expect(ordinary.lines).toHaveLength(1);

    const fungible = await inventory.fungibility.plan({
      fungibilityRevisionId: pool.revisionId,
      requested: parseQuantity("2", "equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      atEpochMs: time1,
    });
    expect(fungible.lines).toHaveLength(1);
    expect(fungible.lines[0]?.amount).toMatchObject({
      count: 1,
      packagingRevisionId,
    });
    expect(fungible.shortfall.amountMinor).toBe(0);
    expect(fungible.incrementBlockedStock).toBe(false);

    const transferred = await inventory.fungibility.transfer({
      operationId: "transfer-fixed-measure-pack",
      occurredAtEpochMs: time2,
      fungibilityRevisionId: pool.revisionId,
      requested: parseQuantity("2", "equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      toPlacementNodeId: "room",
    });
    expect(transferred.event.stockEffects).toHaveLength(2);
    expect(
      transferred.event.stockEffects.map((effect) => effect.position.packagingRevisionId)
    ).toEqual([packagingRevisionId, packagingRevisionId]);
    expect(
      transferred.event.stockEffects.map((effect) =>
        effect.measurementsDelta.independent.map((entry) => ({
          axisId: entry.axisId,
          amountMinor: entry.quantity.amountMinor,
          unit: entry.quantity.unit,
        }))
      )
    ).toEqual([
      [{ axisId: "weight", amountMinor: 3, unit: "kg" }],
      [{ axisId: "weight", amountMinor: -3, unit: "kg" }],
    ]);
  });

  it("transfers selected member stock without rewriting its item/package/lot identity", async () => {
    const catalog = fungibilityCatalog();
    const inventory = createInventoryOnce({
      catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await receiveMember({
      inventory,
      operationId: "receive-transfer-new",
      itemId: "new-brand",
      itemRevisionId: "new-brand-v1",
      lotId: "TRANSFER-NEW",
      quantity: "2",
      occurredAtEpochMs: time0,
    });
    const transferred = await inventory.fungibility.transfer({
      operationId: "transfer-fungible-two",
      occurredAtEpochMs: time1,
      fungibilityRevisionId: "brand-pool-v1",
      requested: parseQuantity("2", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      toPlacementNodeId: "room",
    });
    expect(transferred.event.stockEffects).toHaveLength(2);
    expect(
      transferred.event.stockEffects.map(
        /** Verify source and destination retain the same exact member identity. */
        (effect) => [
          effect.position.itemId,
          effect.position.itemRevisionId,
          effect.position.lotId,
          effect.position.placementNodeId,
        ]
      )
    ).toEqual([
      ["new-brand", "new-brand-v1", "TRANSFER-NEW", "room"],
      ["new-brand", "new-brand-v1", "TRANSFER-NEW", "store"],
    ]);
    expect(
      await inventory.read.positions({
        itemId: "new-brand",
        placementNodeIds: ["store"],
      })
    ).toEqual([]);
    expect(
      (
        await inventory.read.positions({
          itemId: "new-brand",
          placementNodeIds: ["room"],
        })
      )[0]?.measurements.primary.quantity.amountMinor
    ).toBe(2);
  });

  it("prefers an unheld member despite an unrelated shortage, then records a held move", async () => {
    const held = defineInventoryItem({
      itemId: "weighed-member", revisionId: "weighed-member-v1",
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
    const unheld = newBrand();
    const unrelated = doubleStrength();
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "weighed-pool", revisionId: "weighed-pool-v1", basisUnit: "equivalent",
      members: [{ item: held }, { item: unheld }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [held, unheld, unrelated],
      activeItemRevisionIds: { [held.itemId]: held.revisionId, [unheld.itemId]: unheld.revisionId, [unrelated.itemId]: unrelated.revisionId },
      fungibilityRevisions: [pool], activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({ catalog, storage, clock: clockAt(time3) });
    const source = inventoryStockSelector(held.itemId, { placementNodeIds: ["store"] });
    const requested = parseQuantity("8", "kg");
    await inventory.stock.receive({
      operationId: "receive-weighed-member", occurredAtEpochMs: time0,
      to: { itemId: held.itemId, placementNodeId: "store" },
      amount: measuredStockAmount("4", "piece", [{ axisId: "weight", value: "8", unit: "kg" }]),
    });
    const [position] = await inventory.read.positions(source);
    if (position === undefined) throw new Error("Expected the weighed member position.");
    await inventory.reservations.reserve({
      operationId: "reserve-weighed-member", reservationId: "weighed-hold",
      itemRevisionId: held.revisionId, selector: source, requested, createdAtEpochMs: time1,
    });
    await inventory.reservations.allocate({
      operationId: "allocate-weighed-member", reservationId: "weighed-hold", occurredAtEpochMs: time1,
      allocations: [{ position: position.key, quantity: requested }],
    });
    await receiveMember({ inventory, itemId: unheld.itemId, itemRevisionId: unheld.revisionId,
      lotId: "unheld-member", quantity: "4", operationId: "receive-unheld-member", occurredAtEpochMs: time1 });
    const command = {
      occurredAtEpochMs: time2, fungibilityRevisionId: pool.revisionId, requested: parseQuantity("4", "equivalent"),
      method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["store"] }, toPlacementNodeId: "room",
    };
    const preview = await inventory.fungibility.plan({
      fungibilityRevisionId: command.fungibilityRevisionId, requested: command.requested, method: command.method,
      scope: { ...command.scope, lotIds: ["unheld-member"] }, atEpochMs: time2,
    });
    expect(preview.lines).toMatchObject([{
      position: { itemId: unheld.itemId, lotId: "unheld-member" },
      memberQuantity: parseQuantity("4", "piece"),
    }]);
    expect(preview.shortfall).toEqual(parseQuantity("0", "equivalent"));
    const broadPreview = await inventory.fungibility.plan({
      fungibilityRevisionId: command.fungibilityRevisionId, requested: command.requested, method: command.method,
      scope: command.scope, atEpochMs: time2,
    });
    expect(broadPreview.lines).toEqual(preview.lines);
    expect(broadPreview.shortfall).toEqual(preview.shortfall);

    const outside = { itemId: unrelated.itemId, placementNodeId: "elsewhere" };
    const one = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "receive-outside-pool", occurredAtEpochMs: time0, to: outside, amount: one });
    await inventory.reservations.reserve({
      operationId: "reserve-outside-pool", reservationId: "outside-pool", itemRevisionId: unrelated.revisionId,
      selector: { itemId: outside.itemId, placementNodeIds: [outside.placementNodeId] },
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
    });
    await inventory.stock.issue({ operationId: "deplete-outside-pool", occurredAtEpochMs: time1, from: outside, amount: one });
    const preferred = await inventory.fungibility.transfer({ ...command, operationId: "move-unheld-member" });
    expect(preferred.event.stockEffects.map((effect) => [
      effect.position.itemId, effect.position.placementNodeId, effect.measurementsDelta.primary.quantity,
    ])).toEqual([
      [unheld.itemId, "room", parseQuantity("4", "piece")],
      [unheld.itemId, "store", parseQuantity("-4", "piece")],
    ]);
    expect((await inventory.read.reservationFeasibility(time2)).groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ reservationIds: ["weighed-hold"], shortage: parseQuantity("0", "kg") }),
    ]));
    await expect(inventory.fungibility.plan({
      fungibilityRevisionId: command.fungibilityRevisionId, requested: command.requested, method: command.method,
      scope: command.scope, atEpochMs: time2,
    })).rejects.toThrow("use explicit fulfillment lines");
    const physical = await inventory.fungibility.transfer({ ...command, operationId: "move-held-member" });
    expect(physical.event.stockEffects.map((effect) => [
      effect.position.placementNodeId, effect.measurementsDelta.primary.quantity, effect.measurementsDelta.independent[0]?.quantity,
    ])).toEqual([
      ["room", parseQuantity("4", "piece"), parseQuantity("8", "kg")],
      ["store", parseQuantity("-4", "piece"), parseQuantity("-8", "kg")],
    ]);
    expect((await inventory.read.reservationFeasibility(time2)).groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ reservationIds: ["outside-pool"], shortage: parseQuantity("1", "piece") }),
      expect.objectContaining({ reservationIds: ["weighed-hold"], shortage: parseQuantity("8", "kg") }),
    ]));
    const reservation = await inventory.read.reservation("weighed-hold");
    expect((await inventory.read.reservation("outside-pool"))?.status).toBe(InventoryReservationStatus.Active);
    expect(reservation?.status).toBe(InventoryReservationStatus.Active);
    expect(reservation?.allocations).toEqual([{ position: position.key, quantity: requested }]);
  });

  it.each(["unrelated", "transferred"] as const)("reports a large packaged claim shortage after a fungible transfer on the %s item", async (claimTarget) => {
    const member = oldBrand();
    const alternative = newBrand();
    const unrelated = doubleStrength();
    const heldItem = claimTarget === "transferred" ? member : unrelated;
    const packaging = defineScalarInventoryPackaging({
      revisionId: "held-claim-pack", item: heldItem, packageUnit: "pack", contains: "2",
    });
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "brand-claim-pool", revisionId: "brand-claim-pool-v1", basisUnit: "equivalent",
      members: [{ item: member }, { item: alternative }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [member, alternative, unrelated],
      activeItemRevisionIds: {
        [member.itemId]: member.revisionId, [alternative.itemId]: alternative.revisionId, [unrelated.itemId]: unrelated.revisionId,
      },
      packagingRevisions: [packaging], fungibilityRevisions: [pool],
      activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const inventory = createInventoryOnce({
      catalog, storage: createInMemoryInventoryDurableStorage(), clock: clockAt(time3),
    });
    const heldPosition = {
      itemId: heldItem.itemId,
      placementNodeId: claimTarget === "transferred" ? "store" : "elsewhere",
      packagingRevisionId: packaging.revisionId,
    };
    const heldSelector = inventoryStockSelector(heldItem.itemId, { placementNodeIds: [heldPosition.placementNodeId] });
    await inventory.stock.receive({
      operationId: "receive-package-claim-stock", occurredAtEpochMs: time0,
      to: heldPosition, amount: packageAmount(100_002, packaging.revisionId),
    });
    await inventory.reservations.reserve({
      operationId: "reserve-package-claim", reservationId: "package-claim", itemRevisionId: heldItem.revisionId,
      selector: heldSelector,
      requested: parseQuantity("200004", "piece"), createdAtEpochMs: time1,
    });
    await inventory.stock.issue({
      operationId: "shorten-package-claim", occurredAtEpochMs: time1,
      from: heldPosition, amount: packageAmount(1, packaging.revisionId),
    });
    if (claimTarget === "unrelated") {
      await receiveMember({ inventory, itemId: member.itemId, itemRevisionId: member.revisionId,
        lotId: "pool-member", quantity: "4", operationId: "receive-pool-member", occurredAtEpochMs: time1 });
    }
    const before = await inventory.read.positions(heldSelector);
    const claim = await inventory.read.reservation("package-claim");
    const moved = await inventory.fungibility.transfer({
      operationId: "transfer-pool-member", occurredAtEpochMs: time2, fungibilityRevisionId: pool.revisionId,
      requested: parseQuantity("4", "equivalent"), method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] }, toPlacementNodeId: "room",
    });
    expect(moved.event.stockEffects).toMatchObject([
      { position: { itemId: member.itemId, placementNodeId: "room" }, measurementsDelta: { primary: { quantity: parseQuantity("4", "piece") } } },
      { position: { itemId: member.itemId, placementNodeId: "store" }, measurementsDelta: { primary: { quantity: parseQuantity("-4", "piece") } } },
    ]);
    const remaining = await inventory.read.positions(heldSelector);
    if (claimTarget === "unrelated") {
      expect(remaining).toEqual(before);
    } else {
      expect(moved.event.stockEffects.map((effect) => effect.position.packagingRevisionId)).toEqual([
        packaging.revisionId, packaging.revisionId,
      ]);
      expect(remaining).toMatchObject([{ measurements: { primary: { quantity: parseQuantity("199998", "piece") } } }]);
    }
    expect((await inventory.read.reservationFeasibility(time3)).groups).toEqual([
      expect.objectContaining({
        reservationIds: ["package-claim"],
        requested: parseQuantity("200004", "piece"),
        fulfillable: parseQuantity(claimTarget === "transferred" ? "199998" : "200002", "piece"),
        shortage: parseQuantity(claimTarget === "transferred" ? "6" : "2", "piece"),
      }),
    ]);
    expect(await inventory.read.reservation("package-claim")).toEqual(claim);
  });

  it("reports a one-piece shortage when an odd claim is left with only two-piece packs", async () => {
    const item = oldBrand();
    const alternative = newBrand();
    const pack = defineScalarInventoryPackaging({ revisionId: "two-piece", item, packageUnit: "pack", contains: "2" });
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "pack-pool", revisionId: "pack-pool-v1", basisUnit: "equivalent",
      members: [{ item }, { item: alternative }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [item, alternative],
      activeItemRevisionIds: { [item.itemId]: item.revisionId, [alternative.itemId]: alternative.revisionId },
      packagingRevisions: [pack], fungibilityRevisions: [pool], activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const inventory = createInventoryOnce({ catalog, storage: createInMemoryInventoryDurableStorage(), clock: clockAt(time3) });
    const loose = { itemId: item.itemId, placementNodeId: "store" };
    await inventory.stock.receive({
      operationId: "receive-odd-claim-packs", occurredAtEpochMs: time0,
      to: { ...loose, packagingRevisionId: pack.revisionId }, amount: packageAmount(100_002, pack.revisionId),
    });
    await inventory.stock.receive({
      operationId: "receive-odd-claim-loose", occurredAtEpochMs: time0,
      to: loose, amount: stockAmount("1", "piece"),
    });
    const selector = inventoryStockSelector(item.itemId, { placementNodeIds: ["store"] });
    const requested = parseQuantity("200003", "piece");
    await inventory.reservations.reserve({
      operationId: "reserve-odd-claim", reservationId: "odd-claim", itemRevisionId: item.revisionId,
      selector, requested, createdAtEpochMs: time1,
    });
    const claim = await inventory.read.reservation("odd-claim");
    const result = await inventory.fungibility.transfer({
      operationId: "move-odd-claim-loose", occurredAtEpochMs: time2, fungibilityRevisionId: pool.revisionId,
      requested: parseQuantity("1", "equivalent"), method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] }, toPlacementNodeId: "room",
    });
    expect(result.event.stockEffects).toMatchObject([
      { position: { placementNodeId: "room" }, measurementsDelta: { primary: { quantity: parseQuantity("1", "piece") } } },
      { position: { placementNodeId: "store" }, measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } } },
    ]);
    expect((await inventory.read.reservationFeasibility(time3)).groups).toEqual([
      expect.objectContaining({
        reservationIds: ["odd-claim"], requested,
        fulfillable: parseQuantity("200002", "piece"), shortage: parseQuantity("1", "piece"),
      }),
    ]);
    expect(await inventory.read.reservation("odd-claim")).toEqual(claim);
  });

  it("records a fungible transfer when its claim-preserving preview reaches the exact search limit", async () => {
    const inventory = createInventoryOnce({
      catalog: fungibilityCatalog(), storage: createInMemoryInventoryDurableStorage(), clock: clockAt(time3),
    });
    const from = { itemId: "old-brand", placementNodeId: "store" };
    for (const [lotId, occurredAtEpochMs] of [["claimed-old", time0], ["claimed-new", time1]] as const) {
      await inventory.stock.receive({
        operationId: `receive-${lotId}`, occurredAtEpochMs,
        to: { ...from, lotId }, amount: stockAmount("60000", "piece"),
      });
    }
    await inventory.reservations.reserve({
      operationId: "reserve-exact-search-pool", reservationId: "claim-exact-search", itemRevisionId: "old-brand-v1",
      selector: inventoryStockSelector("old-brand", { placementNodeIds: ["store"] }),
      requested: parseQuantity("120000", "piece"), createdAtEpochMs: time1,
    });
    const claim = await inventory.read.reservation("claim-exact-search");
    const plan = {
      fungibilityRevisionId: "brand-pool-v2", method: InventoryAllocationMethod.Fifo,
      requested: parseQuantity("60001", "dose-equivalent"), scope: { placementNodeIds: ["store"] },
    };
    const reservationEffect = { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "room" };
    await expect(inventory.fungibility.plan({ ...plan, atEpochMs: time2, reservationEffect })).rejects.toBeInstanceOf(InventoryExactAllocationLimitError);
    const result = await inventory.fungibility.transfer({
      ...plan, operationId: "transfer-after-exact-search-limit", occurredAtEpochMs: time2, toPlacementNodeId: "room",
    });
    expect(result.event.stockEffects).toMatchObject([
      { position: { lotId: "claimed-new", placementNodeId: "room" }, measurementsDelta: { primary: { quantity: parseQuantity("1", "piece") } } },
      { position: { lotId: "claimed-old", placementNodeId: "room" }, measurementsDelta: { primary: { quantity: parseQuantity("60000", "piece") } } },
      { position: { lotId: "claimed-new", placementNodeId: "store" }, measurementsDelta: { primary: { quantity: parseQuantity("-1", "piece") } } },
      { position: { lotId: "claimed-old", placementNodeId: "store" }, measurementsDelta: { primary: { quantity: parseQuantity("-60000", "piece") } } },
    ]);
    expect(await inventory.read.reservation("claim-exact-search")).toEqual(claim);
    expect((await inventory.read.reservationFeasibility(time3)).groups[0]?.shortage).toEqual(parseQuantity("60001", "piece"));
  }, 15_000);

  it.each([
    { canonical: false, scope: "leaving", selected: "new-brand" },
    { canonical: true, scope: "leaving", selected: "new-brand" },
    { canonical: false, scope: "retained", selected: "old-brand" },
    { canonical: true, scope: "physical-fallback", selected: "old-brand" },
    { canonical: false, scope: "self", selected: "new-brand" },
    { canonical: true, scope: "self", selected: "new-brand" },
    { canonical: false, scope: "bare-descendant", selected: "new-brand" },
    { canonical: true, scope: "bare-descendant", selected: "new-brand" },
    { canonical: false, scope: "only-carrier", selected: undefined },
    { canonical: true, scope: "only-carrier", selected: undefined },
  ])("plans physically possible carrier transfers and accounts for cargo claims ($canonical, $scope)", async ({ canonical, scope, selected }) => {
    const originalCatalog = fungibilityCatalog();
    const cargo = defineScalarInventoryItem({ itemId: "cargo", revisionId: "cargo-v1", axisId: "pieces", unit: "piece" });
    const catalog = extendInventoryCatalog({
      catalog: originalCatalog, itemRevisions: [cargo], activeItemRevisionIds: { cargo: cargo.revisionId },
    });
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({
      catalog, storage: canonical ? canonicalForwardingStorage(backing) : backing, clock: clockAt(time3),
    });
    const from = { itemId: "old-brand", placementNodeId: "store" };
    const one = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "carrier", occurredAtEpochMs: time0, to: from, amount: one });
    await inventory.stock.individualize({
      operationId: "embody", occurredAtEpochMs: time0 + 1, from, amount: one,
      serialId: "CART", asPlacementNode: { acceptsPlacement: true },
    });
    await inventory.stock.receive({
      operationId: "cargo", occurredAtEpochMs: time0 + 2, to: { itemId: cargo.itemId, placementNodeId: "CART" }, amount: one,
    });
    const toPlacementNodeId = scope === "self" || scope === "only-carrier"
      ? "CART" : scope === "bare-descendant" ? "DRAWER" : "room";
    if (scope === "bare-descendant") {
      await inventory.placement.move({
        operationId: "place-drawer", occurredAtEpochMs: time0 + 2, nodeId: "DRAWER", into: "CART",
      });
    }
    if (scope !== "physical-fallback" && scope !== "only-carrier") {
      await inventory.stock.receive({
        operationId: "substitute", occurredAtEpochMs: time0 + 3, to: { itemId: "new-brand", placementNodeId: "store" }, amount: one,
      });
    }
    if (scope !== "bare-descendant" && scope !== "only-carrier") {
      await inventory.reservations.reserve({
        operationId: "hold-cargo", reservationId: "cargo", itemRevisionId: cargo.revisionId,
        selector: { itemId: cargo.itemId, withinPlacementNodeIds: scope === "retained" ? ["store", "room"] : ["store"] },
        requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
      });
    }
    const request = {
      fungibilityRevisionId: "brand-pool-v1", requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["store"] },
    };
    const plan = await inventory.fungibility.plan({
      ...request, atEpochMs: time2,
      reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId },
    });
    expect(plan.lines.map(({ position }) => position.itemId)).toEqual(scope === "physical-fallback" || selected === undefined ? [] : [selected]);
    const command = { ...request, operationId: "move", occurredAtEpochMs: time2, toPlacementNodeId };
    if (selected === undefined) {
      expect(plan.shortfall).toEqual(request.requested);
      await expect(inventory.fungibility.transfer(command)).rejects.toThrow("insufficient eligible stock");
      expect(await backing.readOperation("move")).toBeUndefined();
      return;
    }
    const moved = await inventory.fungibility.transfer(command);
    expect(moved.event.stockEffects.map(({ position }) => position.itemId)).toEqual([selected, selected]);
    expect(await inventory.fungibility.transfer(command)).toEqual({ ...moved, replayed: true });
    expect(await inventory.read.placementAncestry("CART")).toEqual(["CART", selected === "old-brand" ? toPlacementNodeId : "store"]);
    expect((await inventory.read.reservationFeasibility()).status).toBe(
      scope === "physical-fallback" ? InventoryReservationFeasibilityStatus.Shortage : InventoryReservationFeasibilityStatus.Feasible,
    );
  });

  it.each([
    { canonical: false, withCarrier: false },
    { canonical: true, withCarrier: false },
    { canonical: false, withCarrier: true },
    { canonical: true, withCarrier: true },
  ])("uses destination stock admission in transfer preview and commit ($canonical, $withCarrier)", async ({ canonical, withCarrier }) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({
      catalog: fungibilityCatalog(),
      storage: canonical ? canonicalForwardingStorage(backing) : backing,
      clock: clockAt(time3),
    });
    const one = stockAmount("1", "piece");
    if (withCarrier) {
      const from = { itemId: "old-brand", placementNodeId: "store" };
      await inventory.stock.receive({ operationId: "receive-old", occurredAtEpochMs: time0, to: from, amount: one });
      await inventory.stock.individualize({
        operationId: "embody-old", occurredAtEpochMs: time0 + 1, from, amount: one,
        serialId: "CART", asPlacementNode: { acceptsPlacement: true },
      });
    }
    await inventory.stock.receive({
      operationId: "receive-loose", occurredAtEpochMs: time0 + 2,
      to: { itemId: "new-brand", placementNodeId: "store" }, amount: one,
    });
    await inventory.placement.define({
      operationId: "close-destination", occurredAtEpochMs: time1,
      nodeId: "closed", placementNode: { acceptsPlacement: false },
    });
    const request = {
      fungibilityRevisionId: "brand-pool-v1", requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["store"] },
    };
    const revision = (await backing.readWorld()).revision;
    const error = "Placement node 'closed' does not accept stock.";
    await expect(inventory.fungibility.plan({
      ...request, atEpochMs: time2,
      reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "closed" },
    })).rejects.toThrow(error);
    await expect(inventory.fungibility.transfer({
      ...request, operationId: "closed-move", occurredAtEpochMs: time2, toPlacementNodeId: "closed",
    })).rejects.toThrow(error);
    expect(await backing.readOperation("closed-move")).toBeUndefined();
    expect((await backing.readWorld()).revision).toBe(revision);

    const open = await inventory.fungibility.plan({
      ...request, atEpochMs: time2,
      reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "open" },
    });
    const itemId = withCarrier ? "old-brand" : "new-brand";
    expect(open.lines.map(({ position }) => position.itemId)).toEqual([itemId]);
    const command = { ...request, operationId: "open-move", occurredAtEpochMs: time2, toPlacementNodeId: "open" };
    const moved = await inventory.fungibility.transfer(command);
    expect(moved.event.stockEffects.map(({ position }) => position.itemId)).toEqual([itemId, itemId]);
    expect(await inventory.fungibility.transfer(command)).toEqual({ ...moved, replayed: true });
  });

  it.each([
    { canonical: false, allowExpiredStock: false, hasSubstitute: true },
    { canonical: true, allowExpiredStock: false, hasSubstitute: true },
    { canonical: false, allowExpiredStock: true, hasSubstitute: true },
    { canonical: true, allowExpiredStock: true, hasSubstitute: true },
    { canonical: false, allowExpiredStock: false, hasSubstitute: false },
    { canonical: true, allowExpiredStock: false, hasSubstitute: false },
  ])("plans cargo expiry at the transfer destination ($canonical, $allowExpiredStock, $hasSubstitute)", async ({
    canonical, allowExpiredStock, hasSubstitute,
  }) => {
    const cargo = defineScalarInventoryItem({ itemId: "cargo", revisionId: "cargo-v1", axisId: "pieces", unit: "piece" });
    const catalog = extendInventoryCatalog({
      catalog: fungibilityCatalog(), itemRevisions: [cargo], activeItemRevisionIds: { cargo: cargo.revisionId },
    });
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({
      catalog, storage: canonical ? canonicalForwardingStorage(backing) : backing, clock: clockAt(time3),
    });
    const from = { itemId: "old-brand", placementNodeId: "store" };
    const one = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "old-cart", occurredAtEpochMs: time0, to: from, amount: one });
    await inventory.stock.individualize({
      operationId: "embody-cart", occurredAtEpochMs: time0 + 1, from, amount: one,
      serialId: "CART", asPlacementNode: { acceptsPlacement: true },
    });
    await inventory.stock.receive({
      operationId: "cargo", occurredAtEpochMs: time0 + 2,
      to: { itemId: cargo.itemId, placementNodeId: "CART" }, amount: one,
    });
    if (hasSubstitute) {
      await inventory.stock.receive({
        operationId: "substitute", occurredAtEpochMs: time0 + 3,
        to: { itemId: "new-brand", placementNodeId: "store" }, amount: one,
      });
    }
    await inventory.placement.define({
      operationId: "expired-room", occurredAtEpochMs: time0, nodeId: "room",
      placementNode: { openedAtEpochMs: time0, useByEpochMs: time2 },
    });
    await inventory.reservations.reserve({
      operationId: "hold-cargo", reservationId: "cargo", itemRevisionId: cargo.revisionId,
      selector: { itemId: cargo.itemId, placementNodeIds: ["CART"] },
      requested: parseQuantity("1", "piece"), createdAtEpochMs: time1, allowExpiredStock,
    });
    const request = {
      fungibilityRevisionId: "brand-pool-v1", requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["store"] },
    };
    const preview = await inventory.fungibility.plan({
      ...request, atEpochMs: time2,
      reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "room" },
    });
    const selected = hasSubstitute && !allowExpiredStock ? "new-brand" : "old-brand";
    expect(preview.lines.map(({ position }) => position.itemId)).toEqual(hasSubstitute ? [selected] : []);
    expect(preview.shortfall).toEqual(hasSubstitute ? parseQuantity("0", "dose-equivalent") : request.requested);
    const moved = await inventory.fungibility.transfer({
      ...request, operationId: "move", occurredAtEpochMs: time2, toPlacementNodeId: "room",
    });
    expect(moved.event.stockEffects.map(({ position }) => position.itemId)).toEqual([selected, selected]);
    expect(await inventory.read.placementAncestry("CART")).toEqual(["CART", selected === "new-brand" ? "store" : "room"]);
    expect((await inventory.read.reservationFeasibility()).status).toBe(hasSubstitute
      ? InventoryReservationFeasibilityStatus.Feasible : InventoryReservationFeasibilityStatus.Shortage);
  });

  it.each([false, true])("matches physical serial transfer admissibility before selecting a substitute (canonical=%s)", async (canonical) => {
    for (const embodied of [false, true]) {
      for (const debt of ["0", "0.5", "1", "1.5"]) {
        /** Construct every deficit and serialized resource through ordinary public operations. */
        const fixture = async () => {
          const backing = createInMemoryInventoryDurableStorage();
          const inventory = createInventoryOnce({
            catalog: fungibilityCatalog(), storage: canonical ? canonicalForwardingStorage(backing) : backing,
            clock: clockAt(time3), deficitPolicy: InventoryDeficitPolicy.Record,
          });
          const one = stockAmount("1", "piece");
          if (debt !== "0") await inventory.stock.issue({
            operationId: "destination-debt", occurredAtEpochMs: time0,
            from: { itemId: "old-brand", placementNodeId: "destination", serialId: "old-brand-serial" },
            amount: stockAmount(debt, "piece"),
          });
          for (const [index, itemId] of ["old-brand", "new-brand"].entries()) {
            const from = { itemId, placementNodeId: "source" };
            const serialId = `${itemId}-serial`;
            await inventory.stock.receive({
              operationId: `receive-${itemId}`, occurredAtEpochMs: time0 + 1 + index * 2,
              to: { ...from, ...(embodied ? {} : { serialId }) }, amount: one,
            });
            if (embodied) await inventory.stock.individualize({
              operationId: `individualize-${itemId}`, occurredAtEpochMs: time0 + 2 + index * 2,
              from, amount: one, serialId, asPlacementNode: { acceptsPlacement: true },
            });
          }
          return { inventory, backing };
        };
        const firstIsLegal = debt === "0" || (!embodied && debt !== "0.5");
        const physical = await fixture();
        const before = await physical.inventory.read.world();
        const direct = physical.inventory.stock.transfer({
          operationId: "direct", occurredAtEpochMs: time2,
          from: { itemId: "old-brand", placementNodeId: "source", serialId: "old-brand-serial" },
          toPlacementNodeId: "destination", amount: stockAmount("1", "piece"),
        });
        if (firstIsLegal) await direct;
        else {
          await expect(direct).rejects.toThrow();
          expect(await physical.inventory.read.world()).toEqual(before);
          expect(await physical.backing.readOperation("direct")).toBeUndefined();
        }
        const { inventory } = await fixture();
        const request = {
          fungibilityRevisionId: "brand-pool-v1", requested: parseQuantity("1", "dose-equivalent"),
          method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["source"] },
        };
        /** Count allocation previews that reach the claim-acceptance check. */
        let tested = 0;
        const allocate = allocation.allocateWorkingInventory;
        const probe = vi.spyOn(allocation, "allocateWorkingInventory").mockImplementation(input => {
          const accept = input.acceptAllocations;
          if (accept === undefined) return allocate(input);
          return allocate({ ...input, acceptAllocations(picks) { tested++; return accept(picks); } });
        });
        const preview = await inventory.fungibility.plan({
          ...request, atEpochMs: time2, reservationAtEpochMs: time3,
          reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "destination" },
        }).finally(() => probe.mockRestore());
        expect(tested).toBeGreaterThan(0);
        // Two real serial rows do not admit a search over the decimal grid.
        expect(tested).toBeLessThanOrEqual(8);
        const expected = firstIsLegal ? "old-brand" : "new-brand";
        expect(preview.lines.map(({ position }) => position.itemId)).toEqual([expected]);
        expect(preview.shortfall).toEqual(parseQuantity("0", "dose-equivalent"));
        const command = { ...request, operationId: "move", occurredAtEpochMs: time2, toPlacementNodeId: "destination" };
        const result = await inventory.fungibility.transfer(command);
        expect(result.event.stockEffects.map(({ position }) => position.itemId)).toEqual([expected, expected]);
        expect((await inventory.fungibility.transfer(command)).receipt).toEqual(result.receipt);
      }
    }
  });

  it.each([
    { canonical: false, fresh: false }, { canonical: true, fresh: false },
    { canonical: false, fresh: true }, { canonical: true, fresh: true },
  ])("credits usable cargo when its carrier leaves an expired location ($canonical, $fresh)", async ({ canonical, fresh }) => {
    const cargo = newBrand();
    const carrier = oldBrand();
    const backing = createInMemoryInventoryDurableStorage();
    let now = time1;
    const inventory = createInventoryOnce({
      catalog: fungibilityCatalog(), storage: canonical ? canonicalForwardingStorage(backing) : backing,
      clock: { /** Advance the publication clock after the reservations are admitted. */ nowEpochMs: () => now },
    });
    const from = { itemId: carrier.itemId, placementNodeId: "store" };
    const one = stockAmount("1", "piece");
    for (const nodeId of ["store", "expired"]) {
      await inventory.placement.define({
        operationId: `define-${nodeId}`, occurredAtEpochMs: time0, nodeId,
        placementNode: { openedAtEpochMs: time0, useByEpochMs: time2 },
      });
    }
    await inventory.stock.receive({ operationId: "receive-carrier", occurredAtEpochMs: time0, to: from, amount: one });
    await inventory.stock.individualize({
      operationId: "embody", occurredAtEpochMs: time0 + 1, from, amount: one,
      serialId: "CART", asPlacementNode: { acceptsPlacement: true },
    });
    for (const [index, placementNodeId] of ["CART", "store"].entries()) {
      await inventory.stock.receive({
        operationId: `receive-${placementNodeId}`, occurredAtEpochMs: time0 + 2 + index,
        to: { itemId: cargo.itemId, placementNodeId }, amount: one,
      });
      await inventory.reservations.reserve({
        operationId: `reserve-${placementNodeId}`, reservationId: placementNodeId, itemRevisionId: cargo.revisionId,
        selector: { itemId: cargo.itemId, placementNodeIds: [placementNodeId] },
        requested: parseQuantity("1", "piece"), createdAtEpochMs: time1, allowExpiredStock: placementNodeId === "store",
      });
    }
    const toPlacementNodeId = fresh ? "fresh" : "expired";
    const request = {
      fungibilityRevisionId: "brand-pool-v1", requested: parseQuantity("2", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["store"] }, allowExpiredLots: true,
    };
    now = time3;
    expect((await inventory.read.reservationFeasibility(time3)).groups[0]?.shortage).toEqual(parseQuantity("1", "piece"));
    const preview = await inventory.fungibility.plan({
      ...request, atEpochMs: time3, reservationAtEpochMs: time3,
      reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId },
    });
    expect(preview.lines.map(({ position }) => position.itemId)).toEqual(fresh ? [carrier.itemId, cargo.itemId] : []);
    expect(preview.shortfall).toEqual(fresh ? parseQuantity("0", "dose-equivalent") : request.requested);
    const result = await inventory.fungibility.transfer({ ...request, operationId: "move", occurredAtEpochMs: time3, toPlacementNodeId });
    expect(result.event.stockEffects).toHaveLength(4);
    expect(await inventory.read.placementAncestry("CART")).toEqual(["CART", toPlacementNodeId]);
    expect((await inventory.read.reservationFeasibility(time3)).groups[0]?.shortage).toEqual(parseQuantity(fresh ? "1" : "2", "piece"));
    await inventory.reservations.release({
      operationId: "release-store-claim", reservationId: "store", occurredAtEpochMs: time3,
    });
    expect((await inventory.read.reservationFeasibility(time3)).groups[0]?.shortage).toEqual(parseQuantity(fresh ? "0" : "1", "piece"));
  });

  it.each([
    { canonical: false, limitation: "hold" },
    { canonical: true, limitation: "hold" },
    { canonical: false, limitation: "expiry" },
    { canonical: true, limitation: "expiry" },
  ])("reports the legal transfer shortfall when a carrier cannot move ($canonical, $limitation)", async ({
    canonical, limitation,
  }) => {
    const carrier = defineInventoryItem({
      ...oldBrand(), reservationAxisId: "weight",
      independentAxes: [{
        axisId: "weight", unit: unitCode("kg"),
        role: InventoryMeasurementAxisRole.Independent,
        requirement: InventoryMeasurementRequirement.Required,
      }],
    });
    const substitute = newBrand();
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "pool", revisionId: "pool-v1", basisUnit: "equivalent",
      members: [{ item: carrier }, { item: substitute }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [carrier, substitute],
      activeItemRevisionIds: { [carrier.itemId]: carrier.revisionId, [substitute.itemId]: substitute.revisionId },
      fungibilityRevisions: [pool], activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({
      catalog, storage: canonical ? canonicalForwardingStorage(backing) : backing, clock: clockAt(time3),
    });
    const source = {
      itemId: carrier.itemId, itemRevisionId: carrier.revisionId, placementNodeId: "store", serialId: "cart", lotId: "carrier-lot",
    };
    await inventory.stock.receive({
      operationId: "receive-carrier", occurredAtEpochMs: time0, to: source,
      amount: measuredStockAmount("1", "piece", [{ axisId: "weight", value: "5", unit: "kg" }]),
      ...(limitation === "expiry" ? { lot: { expiresAtEpochMs: time1 } } : {}),
    });
    await inventory.placement.define({
      operationId: "define-cart", occurredAtEpochMs: time0 + 1, nodeId: "CART",
      placementNode: { acceptsPlacement: true, embodiedBy: { itemId: carrier.itemId, serialId: "cart" } },
    });
    await inventory.stock.receive({
      operationId: "receive-substitute", occurredAtEpochMs: time0 + 2,
      to: { itemId: substitute.itemId, placementNodeId: "store" }, amount: stockAmount("1", "piece"),
    });
    if (limitation === "hold") {
      const quantity = parseQuantity("5", "kg");
      await inventory.reservations.reserve({
        operationId: "hold", reservationId: "carrier-hold", createdAtEpochMs: time1, itemRevisionId: carrier.revisionId,
        selector: { itemId: carrier.itemId, placementNodeIds: ["store"] }, requested: quantity,
      });
      await inventory.reservations.allocate({
        operationId: "allocate", occurredAtEpochMs: time1, reservationId: "carrier-hold", allocations: [{ position: source, quantity }],
      });
    }
    const request = {
      fungibilityRevisionId: pool.revisionId, requested: parseQuantity("2", "equivalent"),
      atEpochMs: time2, method: InventoryAllocationMethod.Fifo, scope: { placementNodeIds: ["store"] },
    };
    const intoCarrier = await inventory.fungibility.plan({
      ...request, reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "CART" },
    });
    expect(intoCarrier.lines).toEqual([]);
    expect(intoCarrier.shortfall).toEqual(request.requested);
    expect(intoCarrier.expiredStockWasExcluded).toBe(false);
    const one = await inventory.fungibility.plan({
      ...request, requested: parseQuantity("1", "equivalent"),
      reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "CART" },
    });
    expect(one.lines.map(({ position }) => position.itemId)).toEqual([substitute.itemId]);
    expect(one.shortfall.amountMinor).toBe(0);
    const outside = inventory.fungibility.plan({
      ...request, reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Transfer, toPlacementNodeId: "room" },
    });
    if (limitation === "hold") await expect(outside).rejects.toThrow("independent axis");
    else await expect(outside).resolves.toMatchObject({ expiredStockWasExcluded: true });
  });

  it("preserves a broad claim when fungible stock moves into another eligible location", async () => {
    const catalog = fungibilityCatalog();
    const inventory = createInventoryOnce({
      catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await receiveMember({
      inventory,
      operationId: "receive-transfer-protected-old",
      itemId: "old-brand",
      itemRevisionId: "old-brand-v1",
      lotId: "TRANSFER-PROTECTED-OLD",
      quantity: "1",
      occurredAtEpochMs: time0,
    });
    await inventory.reservations.reserve({
      reservationId: "cross-location-old-claim",
      operationId: "reserve-cross-location-old",
      itemRevisionId: "old-brand-v1",
      selector: inventoryStockSelector("old-brand", {
        itemRevisionIds: ["old-brand-v1"],
        placementNodeIds: ["store", "room"],
      }),
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });

    const depletedPreview = await inventory.fungibility.plan({
      fungibilityRevisionId: "brand-pool-v1",
      requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      atEpochMs: time2,
    });
    expect(depletedPreview.lines).toEqual([]);

    const transferPreview = await inventory.fungibility.plan({
      fungibilityRevisionId: "brand-pool-v1",
      requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      atEpochMs: time2,
      reservationEffect: {
        kind: InventoryFungibilityReservationEffectKind.Transfer,
        toPlacementNodeId: "room",
      },
    });
    expect(transferPreview.lines[0]?.position.itemId).toBe("old-brand");

    await inventory.fungibility.transfer({
      operationId: "transfer-protected-old",
      occurredAtEpochMs: time2,
      fungibilityRevisionId: "brand-pool-v1",
      requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      toPlacementNodeId: "room",
    });
    expect(
      await inventory.read.positions({
        itemId: "old-brand",
        placementNodeIds: ["store"],
      })
    ).toEqual([]);
    expect(
      (
        await inventory.read.positions({
          itemId: "old-brand",
          placementNodeIds: ["room"],
        })
      )[0]?.measurements.primary.quantity.amountMinor
    ).toBe(1);
    expect((await inventory.read.reservationFeasibility(time3)).status).toBe(
      InventoryReservationFeasibilityStatus.Feasible
    );
  });

  it("publishes a backdated pool issue and retains the later claim as short", async () => {
    const catalog = fungibilityCatalog();
    const inventory = createInventoryOnce({
      catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await receiveMember({
      inventory,
      operationId: "receive-backdated-old",
      itemId: "old-brand",
      itemRevisionId: "old-brand-v1",
      lotId: "BACKDATED-OLD",
      quantity: "1",
      occurredAtEpochMs: time0,
    });
    await inventory.reservations.reserve({
      reservationId: "later-old-claim",
      operationId: "reserve-later-old",
      itemRevisionId: "old-brand-v1",
      selector: inventoryStockSelector("old-brand", {
        itemRevisionIds: ["old-brand-v1"],
        placementNodeIds: ["store"],
      }),
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time2,
    });

    await inventory.fungibility.issue({
      operationId: "backdated-pool-issue",
      occurredAtEpochMs: time1,
      fungibilityRevisionId: "brand-pool-v1",
      requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
    });
    expect(await inventory.read.positions({ itemId: "old-brand" })).toEqual([]);
    expect((await inventory.read.reservationFeasibility(time3)).groups[0]).toMatchObject({
      reservationIds: ["later-old-claim"], shortage: parseQuantity("1", "piece"),
    });
  });

  it("skips a FIFO-preferred member needed by a broad item claim and selects a safe substitute", async () => {
    const catalog = fungibilityCatalog();
    const inventory = createInventoryOnce({
      catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await receiveMember({
      inventory,
      operationId: "receive-broad-protected-old",
      itemId: "old-brand",
      itemRevisionId: "old-brand-v1",
      lotId: "BROAD-PROTECTED-OLD",
      quantity: "1",
      occurredAtEpochMs: time0,
    });
    await receiveMember({
      inventory,
      operationId: "receive-broad-free-new",
      itemId: "new-brand",
      itemRevisionId: "new-brand-v1",
      lotId: "BROAD-FREE-NEW",
      quantity: "1",
      occurredAtEpochMs: time1,
    });
    await inventory.reservations.reserve({
      reservationId: "broad-old-brand-claim",
      operationId: "reserve-broad-old-brand",
      itemRevisionId: "old-brand-v1",
      selector: inventoryStockSelector("old-brand", {
        itemRevisionIds: ["old-brand-v1"],
        placementNodeIds: ["store"],
      }),
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time2,
    });

    const preview = await inventory.fungibility.plan({
      fungibilityRevisionId: "brand-pool-v1",
      requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      atEpochMs: time3,
    });
    expect(preview.lines).toHaveLength(1);
    expect(preview.lines[0]?.position.itemId).toBe("new-brand");

    const issued = await inventory.fungibility.issue({
      operationId: "issue-around-broad-claim",
      occurredAtEpochMs: time3,
      fungibilityRevisionId: "brand-pool-v1",
      requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
    });
    expect(issued.event.stockEffects[0]?.position.itemId).toBe("new-brand");
    expect(
      (await inventory.read.positions({ itemId: "old-brand" }))[0]?.measurements
        .primary.quantity.amountMinor
    ).toBe(1);
    expect((await inventory.read.reservationFeasibility(time3)).status).toBe(
      InventoryReservationFeasibilityStatus.Feasible
    );
  });

  it("avoids exactly allocated member stock and chooses another fungible member", async () => {
    const catalog = fungibilityCatalog();
    const inventory = createInventoryOnce({
      catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await receiveMember({
      inventory,
      operationId: "receive-reserved-old",
      itemId: "old-brand",
      itemRevisionId: "old-brand-v1",
      lotId: "RESERVED-OLD",
      quantity: "1",
      occurredAtEpochMs: time0,
    });
    await receiveMember({
      inventory,
      operationId: "receive-free-new",
      itemId: "new-brand",
      itemRevisionId: "new-brand-v1",
      lotId: "FREE-NEW",
      quantity: "1",
      occurredAtEpochMs: time1,
    });
    await inventory.reservations.reserve({
      reservationId: "old-brand-claim",
      operationId: "reserve-old-brand",
      itemRevisionId: "old-brand-v1",
      selector: inventoryStockSelector("old-brand", {
        itemRevisionIds: ["old-brand-v1"],
        lotIds: ["RESERVED-OLD"],
      }),
      requested: parseQuantity("1", "piece"),
      createdAtEpochMs: time1,
    });
    const reserved = (
      await inventory.read.positions({
        itemId: "old-brand",
        lotIds: ["RESERVED-OLD"],
      })
    )[0];
    if (reserved === undefined)
      throw new Error("Reserved old-brand position disappeared.");
    await inventory.reservations.allocate({
      operationId: "allocate-old-brand",
      reservationId: "old-brand-claim",
      allocations: [
        {
          position: reserved.key,
          quantity: parseQuantity("1", "piece"),
        },
      ],
      occurredAtEpochMs: time2,
    });

    const request = {
      fungibilityRevisionId: "brand-pool-v1", method: InventoryAllocationMethod.Fifo, atEpochMs: time3,
      scope: { placementNodeIds: ["store"] }, requested: parseQuantity("1", "dose-equivalent"),
    };
    expect(await inventory.fungibility.plan(request)).toMatchObject({
      lines: [{ position: { lotId: "FREE-NEW" } }],
    });
    expect(await inventory.fungibility.plan({ ...request, allowAllocatedStock: true })).toMatchObject({
      lines: [{ position: { lotId: "RESERVED-OLD" } }],
    });
    const freeScope = { ...request, scope: { ...request.scope, lotIds: ["FREE-NEW"] } };
    expect(await inventory.fungibility.plan({ ...freeScope, allowAllocatedStock: true }))
      .toEqual(await inventory.fungibility.plan(freeScope));
    for (const allowAllocatedStock of [false, true]) {
      const requested = parseQuantity("3", "dose-equivalent");
      expect(await inventory.fungibility.plan({ ...request, requested, allowAllocatedStock }))
        .toMatchObject({ lines: [], shortfall: requested });
    }

    const issued = await inventory.fungibility.issue({
      operationId: "issue-free-fungible-member",
      occurredAtEpochMs: time3,
      fungibilityRevisionId: "brand-pool-v1",
      requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
    });
    expect(issued.event.stockEffects[0]?.position.itemId).toBe("new-brand");
    expect(
      (await inventory.read.positions({ itemId: "old-brand" }))[0]?.measurements
        .primary.quantity.amountMinor
    ).toBe(1);
    expect(await inventory.read.positions({ itemId: "new-brand" })).toEqual([]);
  });

  it("does not report incrementBlockedStock when an earlier free lot fills a complete FIFO pick", async () => {
    const base = defineScalarInventoryItem({
      itemId: "weighed-item",
      revisionId: "weighed-item-v1",
      axisId: "pieces",
      unit: "piece",
    });
    const weighedItem = defineInventoryItem({
      ...base,
      independentAxes: [
        {
          axisId: "weight",
          role: InventoryMeasurementAxisRole.Independent,
          unit: unitCode("kg"),
          requirement: InventoryMeasurementRequirement.Optional,
        },
      ],
    });
    const otherItem = defineScalarInventoryItem({
      itemId: "weighed-other",
      revisionId: "weighed-other-v1",
      axisId: "pieces",
      unit: "piece",
    });
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "weighed-pool",
      revisionId: "weighed-pool-v1",
      basisUnit: "equivalent",
      members: [{ item: weighedItem }, { item: otherItem }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [weighedItem, otherItem],
      activeItemRevisionIds: {
        [weighedItem.itemId]: weighedItem.revisionId,
        [otherItem.itemId]: otherItem.revisionId,
      },
      fungibilityRevisions: [pool],
      activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const inventory = createInventoryOnce({
      catalog,
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    await inventory.stock.receive({
      operationId: "receive-old-free",
      occurredAtEpochMs: time0,
      to: { itemId: weighedItem.itemId, lotId: "OLD-FREE", placementNodeId: "store" },
      amount: stockAmount("1", "piece"),
    });
    const laterWeighed = {
      itemId: weighedItem.itemId,
      lotId: "LATER-WEIGHED",
      placementNodeId: "store",
    };
    await inventory.stock.receive({
      operationId: "receive-later-weighed",
      occurredAtEpochMs: time1,
      to: laterWeighed,
      amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "2", unit: "kg" }]),
    });
    const [laterPos] = await inventory.read.positions({
      itemId: weighedItem.itemId,
      lotIds: ["LATER-WEIGHED"],
    });
    if (laterPos === undefined) throw new Error("Expected later weighed position.");
    await inventory.reservations.reserve({
      reservationId: "later-weighed-hold",
      operationId: "reserve-later-weighed",
      itemRevisionId: weighedItem.revisionId,
      createdAtEpochMs: time1,
      selector: { itemId: weighedItem.itemId, lotIds: ["LATER-WEIGHED"] },
      requested: parseQuantity("1", "piece"),
    });
    await inventory.reservations.allocate({
      operationId: "allocate-later-weighed",
      reservationId: "later-weighed-hold",
      occurredAtEpochMs: time1,
      allocations: [{ position: laterPos.key, quantity: parseQuantity("1", "piece") }],
    });
    const planned = await inventory.fungibility.plan({
      fungibilityRevisionId: pool.revisionId,
      requested: parseQuantity("1", "equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      atEpochMs: time2,
    });
    expect(planned.shortfall.amountMinor).toBe(0);
    expect(planned.lines.map(({ position }) => position.lotId)).toEqual(["OLD-FREE"]);
    expect(planned.incrementBlockedStock).toBe(false);

    // Contrasting positive control: when an earlier partly-held measured lot displaces FIFO to a later free lot, report incrementBlockedStock.
    const earlierHeld = {
      itemId: weighedItem.itemId,
      lotId: "EARLIEST-WEIGHED",
      placementNodeId: "store",
    };
    await inventory.stock.receive({
      operationId: "receive-earliest-weighed",
      occurredAtEpochMs: time0 - 10,
      to: earlierHeld,
      amount: measuredStockAmount("2", "piece", [{ axisId: "weight", value: "2", unit: "kg" }]),
    });
    const [earliestPos] = await inventory.read.positions({
      itemId: weighedItem.itemId,
      lotIds: ["EARLIEST-WEIGHED"],
    });
    if (earliestPos === undefined) throw new Error("Expected earliest weighed position.");
    await inventory.reservations.reserve({
      reservationId: "earliest-weighed-hold",
      operationId: "reserve-earliest-weighed",
      itemRevisionId: weighedItem.revisionId,
      createdAtEpochMs: time1,
      selector: { itemId: weighedItem.itemId, lotIds: ["EARLIEST-WEIGHED"] },
      requested: parseQuantity("1", "piece"),
    });
    await inventory.reservations.allocate({
      operationId: "allocate-earliest-weighed",
      reservationId: "earliest-weighed-hold",
      occurredAtEpochMs: time1,
      allocations: [{ position: earliestPos.key, quantity: parseQuantity("1", "piece") }],
    });
    const displaced = await inventory.fungibility.plan({
      fungibilityRevisionId: pool.revisionId,
      requested: parseQuantity("1", "equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      atEpochMs: time2,
    });
    expect(displaced.shortfall.amountMinor).toBe(0);
    expect(displaced.lines.map(({ position }) => position.lotId)).toEqual(["OLD-FREE"]);
    expect(displaced.incrementBlockedStock).toBe(true);

    // An unrelated broad primary claim on another placement node must not silence the incrementBlockedStock flag.
    await inventory.stock.receive({
      operationId: "receive-disjoint-bin-b",
      occurredAtEpochMs: time0,
      to: { itemId: weighedItem.itemId, lotId: "BIN-B-FREE", placementNodeId: "bin-b" },
      amount: stockAmount("1", "piece"),
    });
    await inventory.reservations.reserve({
      reservationId: "disjoint-broad-claim",
      operationId: "reserve-disjoint-broad-claim",
      itemRevisionId: weighedItem.revisionId,
      createdAtEpochMs: time1,
      selector: { itemId: weighedItem.itemId, placementNodeIds: ["bin-b"] },
      requested: parseQuantity("1", "piece"),
    });
    const displacedWithDisjointClaim = await inventory.fungibility.plan({
      fungibilityRevisionId: pool.revisionId,
      requested: parseQuantity("1", "equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      atEpochMs: time2,
    });
    expect(displacedWithDisjointClaim.shortfall.amountMinor).toBe(0);
    expect(displacedWithDisjointClaim.lines.map(({ position }) => position.lotId)).toEqual(["OLD-FREE"]);
    expect(displacedWithDisjointClaim.incrementBlockedStock).toBe(true);

    // By contrast, when an overlapping broad claim needs the remaining unheld piece on the measured lot,
    // picking the alternative free lot preserves that claim and does not mark incrementBlockedStock.
    await inventory.reservations.reserve({
      reservationId: "store-weighed-broad-claim",
      operationId: "reserve-store-weighed-broad-claim",
      itemRevisionId: weighedItem.revisionId,
      createdAtEpochMs: time1,
      selector: { itemId: weighedItem.itemId, lotIds: ["EARLIEST-WEIGHED"], placementNodeIds: ["store"] },
      requested: parseQuantity("1", "piece"),
    });
    const claimConstrained = await inventory.fungibility.plan({
      fungibilityRevisionId: pool.revisionId,
      requested: parseQuantity("1", "equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
      atEpochMs: time2,
    });
    expect(claimConstrained.shortfall.amountMinor).toBe(0);
    expect(claimConstrained.lines.map(({ position }) => position.lotId)).toEqual(["OLD-FREE"]);
    expect(claimConstrained.incrementBlockedStock).toBe(false);
  });

  it.each([
    { canonical: false, withClaim: false, requestedPieces: 1 },
    { canonical: false, withClaim: false, requestedPieces: 2 },
    { canonical: false, withClaim: false, requestedPieces: 9 },
    { canonical: false, withClaim: true, requestedPieces: 1 },
    { canonical: false, withClaim: true, requestedPieces: 2 },
    { canonical: true, withClaim: false, requestedPieces: 1 },
    { canonical: true, withClaim: false, requestedPieces: 2 },
    { canonical: true, withClaim: false, requestedPieces: 9 },
    { canonical: true, withClaim: true, requestedPieces: 1 },
    { canonical: true, withClaim: true, requestedPieces: 2 },
  ])("skips picks with an unstorable movement or remainder (canonical setup=$canonical, claim=$withClaim, pieces=$requestedPieces)", async ({
    canonical, withClaim, requestedPieces,
  }) => {
    const heavyItem = defineInventoryItem({
      itemId: "heavy-measured",
      revisionId: "heavy-measured-v1",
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
      reservationAxisId: "pieces",
      tracking: {
        lot: InventoryTrackingRequirement.Optional,
        serial: InventoryTrackingRequirement.Optional,
      },
      qualifiedDimensions: [],
    });
    const heavyPack = defineInventoryPackaging(
      {
        revisionId: "heavy-pack-v1",
        itemId: heavyItem.itemId,
        itemRevisionId: heavyItem.revisionId,
        packageUnit: unitCode("box"),
        fixedContents: inventoryMeasurementVector(
          { axisId: "pieces", quantity: parseQuantity("1", "piece") },
          [{ axisId: "weight", quantity: parseQuantity("0.9007199254740991", "kg") }]
        ),
      },
      heavyItem
    );
    const newerLoose = defineScalarInventoryItem({
      itemId: "newer-loose",
      revisionId: "newer-loose-v1",
      axisId: "pieces",
      unit: "piece",
      tracking: {
        lot: InventoryTrackingRequirement.Optional,
        serial: InventoryTrackingRequirement.Optional,
      },
    });
    const pool = defineScalarInventoryFungibilityPool({
      poolId: "heavy-measured-pool",
      revisionId: "heavy-measured-pool-v1",
      basisUnit: "equivalent",
      members: [{ item: heavyItem }, { item: newerLoose }],
    });
    const catalog = defineInventoryCatalog({
      itemRevisions: [heavyItem, newerLoose],
      activeItemRevisionIds: {
        [heavyItem.itemId]: heavyItem.revisionId,
        [newerLoose.itemId]: newerLoose.revisionId,
      },
      packagingRevisions: [heavyPack],
      fungibilityRevisions: [pool],
      activeFungibilityRevisionIds: { [pool.poolId]: pool.revisionId },
    });
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const inventory = createInventoryOnce({ catalog, storage, clock: clockAt(time3) });
    const segmentedSetup = vi.spyOn(backing, "commitSegmentedStockEvent");

    await inventory.stock.receive({
      operationId: "heavy-older-packs",
      occurredAtEpochMs: time0,
      to: {
        itemId: heavyItem.itemId,
        lotId: "OLDER-PACKS",
        placementNodeId: "store",
        packagingRevisionId: heavyPack.revisionId,
      },
      amount: packageAmount(10, heavyPack.revisionId),
    });
    expect(segmentedSetup).toHaveBeenCalledTimes(canonical ? 0 : 1);
    await inventory.stock.receive({
      operationId: "heavy-newer-loose",
      occurredAtEpochMs: time1,
      to: {
        itemId: newerLoose.itemId,
        lotId: "NEWER-LOOSE",
        placementNodeId: "store",
      },
      amount: stockAmount(String(Math.max(2, requestedPieces)), "piece"),
    });

    if (withClaim) {
      // The intended hold needs its own legal fulfillment while this pick tests the old row.
      await inventory.stock.receive({
        operationId: "heavy-pack-backing-claim",
        occurredAtEpochMs: time0,
        to: {
          itemId: heavyItem.itemId,
          lotId: "CLAIM-PACK",
          placementNodeId: "hold-store",
          packagingRevisionId: heavyPack.revisionId,
        },
        amount: packageAmount(1, heavyPack.revisionId),
      });
      await inventory.reservations.reserve({
        reservationId: "heavy-claim-1",
        operationId: "heavy-claim-reserve",
        itemRevisionId: heavyItem.revisionId,
        createdAtEpochMs: time2,
        selector: { itemId: heavyItem.itemId, placementNodeIds: ["store", "hold-store"] },
        requested: parseQuantity("1", "piece"),
      });
    }

    const request = {
      fungibilityRevisionId: pool.revisionId,
      requested: parseQuantity(String(requestedPieces), "equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: { placementNodeIds: ["store"] },
    };
    const preview = await inventory.fungibility.plan({ ...request, atEpochMs: time2 });
    expect(preview.shortfall.amountMinor).toBe(0);
    expect(preview.lines.map(({ position }) => position.lotId)).toEqual(["NEWER-LOOSE"]);

    const issued = await inventory.fungibility.issue({
      ...request,
      occurredAtEpochMs: time2,
      operationId: "heavy-pool-issue",
    });
    expect(issued.event.stockEffects.map(({ position }) => position.lotId)).toEqual(["NEWER-LOOSE"]);
    expect((await inventory.read.positions({
      itemId: heavyItem.itemId, placementNodeIds: ["store"],
    }))[0]?.measurements.primary.quantity)
      .toEqual(parseQuantity("10", "piece"));
    const remainingLoose = await inventory.read.positions({ itemId: newerLoose.itemId });
    expect(remainingLoose.map(({ measurements }) => measurements.primary.quantity))
      .toEqual(requestedPieces === 1 ? [parseQuantity("1", "piece")] : []);
    if (withClaim) {
      expect((await inventory.read.reservationFeasibility()).groups[0]?.shortage)
        .toEqual(parseQuantity("0", "piece"));
    }
  });
});

it("keeps negative direct contents in selected fungibility carrier-depletion trials", async () => {
  const catalog = fungibilityCatalog("brand-pool-v1");
  const backing = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({
    catalog, storage: backing, clock: clockAt(time3), deficitPolicy: InventoryDeficitPolicy.Record,
  });
  const carrier = { itemId: "old-brand", placementNodeId: "store" };
  const cargo = { itemId: "double-strength", placementNodeId: "CART" };
  const one = stockAmount("1", "piece");
  await inventory.stock.receive({
    operationId: "selected-carrier-receive", occurredAtEpochMs: time0, to: carrier, amount: one,
  });
  await inventory.stock.individualize({
    operationId: "selected-carrier-embody", occurredAtEpochMs: time0 + 1, from: carrier, amount: one,
    serialId: "CART", asPlacementNode: { acceptsPlacement: true },
  });
  await inventory.stock.issue({
    operationId: "selected-cargo-overissue", occurredAtEpochMs: time1, from: cargo, amount: one,
  });

  /** Capture the complete small physical component as typed facts, without passing a world to the planner. */
  async function captureContext(): Promise<InventoryFungibilityContext> {
    const world = await backing.readWorld();
    const rows = [
      ...inventoryStockPoolRowsFromProjection(world.projection, inventoryStockSelector("old-brand")),
      ...inventoryStockPoolRowsFromProjection(world.projection, inventoryStockSelector("new-brand")),
      ...inventoryStockPoolRowsFromProjection(world.projection, inventoryStockSelector("double-strength")),
    ];
    const node = world.projection.placementNodes.CART;
    if (node === undefined) throw new Error("Expected the ordinary carrier definition.");
    const serialIdentity = inventorySerialIdentity("old-brand", "CART");
    const boundNodeId = world.projection.placementNodeIdByEmbodiedSerialIdentity[serialIdentity];
    /** Complete ancestry paths from this world for source/cargo scope and claim matching. */
    const paths = new Map<string, readonly string[]>();
    /** Direct parent facts from the same world for prospective carrier moves. */
    const parents = new Map<string, string | undefined>();
    /** Immediate children from that world for loaded-carrier and retirement checks. */
    const children = new Map<string, readonly string[]>();
    for (const nodeId of ["store", "CART"]) {
      paths.set(nodeId, inventoryPlacementAncestry(world.projection.placement, nodeId));
      parents.set(nodeId, world.projection.placement.relationByNodeId[nodeId]?.parentNodeId);
      children.set(nodeId, world.projection.placement.childNodeIdsByParentNodeId[nodeId] ?? []);
    }
    const stock = createInventoryReservationStockContext({
      rows,
      /** Read the exact captured path for both source and cargo positions. */
      ancestry: (nodeId) => paths.get(nodeId) ?? [],
      /** This ordinary fixture has no lot or placement use-by metadata. */
      effectiveUseByEpochMs: () => undefined,
    });
    return {
      /** Preserve every signed member row and its captured physical context, including cargo debt. */
      stock,
      /** Keep all signed rows in each normalized member pool, including the recorded cargo deficit. */
      memberRows: (selector) => rows.filter(
        /** Match the captured row using the existing physical selector owner. */
        (row) => inventoryScopedStockMatches(row.position.key, selector, row.ancestry),
      ),
      /** This fixture has no retained reservation operations or claim rows. */
      reservationsAt: () => [],
      /** Retain the actual carrier definition captured with its stock and topology. */
      placementNodes: { CART: node },
      /** Retain only the component's actual captured parent facts. */
      parentNodeId: (nodeId) => parents.get(nodeId),
      /** Retain complete immediate children for this component. */
      childNodeIds: (nodeId) => children.get(nodeId) ?? [],
      /** Preserve the actual serial binding from the embodied receipt. */
      boundNodeId: (identity) => identity === serialIdentity ? boundNodeId : undefined,
      /** No captured position has a lot in this fixture. */
      lotExpiresAtEpochMs: () => undefined,
    };
  }

  const request = {
    fungibilityRevisionId: "brand-pool-v1", requested: parseQuantity("1", "dose-equivalent"),
    method: InventoryAllocationMethod.Fifo, atEpochMs: time3, scope: { placementNodeIds: ["store"] },
    reservationEffect: { kind: InventoryFungibilityReservationEffectKind.Deplete },
  };
  /** Exercise the native context collector while forbidding canonical materialization. */
  async function indexedPlan() {
    const world = vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("Indexed cargo planning materialized the world."));
    try {
      const planned = await inventory.fungibility.plan(request);
      expect(world).not.toHaveBeenCalled();
      return planned;
    } finally {
      world.mockRestore();
    }
  }
  const blockedContext = await captureContext();
  const cargoRows = Object.values(blockedContext.stock.positions).filter(
    /** Confirm the supported overissue produced actual negative direct contents. */
    (position) => position.key.placementNodeId === "CART",
  );
  expect(cargoRows).toHaveLength(1);
  expect(cargoRows[0]?.measurements.primary.quantity).toEqual(parseQuantity("-1", "piece"));
  const before = await backing.readWorld();
  const blocked = planInventoryFungibilityAllocationInContext({ catalog, ...request, context: blockedContext });
  expect(blocked.lines).toEqual([]);
  expect(blocked.shortfall).toEqual(request.requested);
  expect(await backing.readWorld()).toEqual(before);
  expect(await indexedPlan()).toMatchObject({ lines: [], shortfall: request.requested });

  await inventory.stock.receive({
    operationId: "selected-cargo-settle", occurredAtEpochMs: time2, to: cargo, amount: one,
  });
  const clearedContext = await captureContext();
  expect(clearedContext.stock.positionIdsByPlacementNodeId.CART).toBeUndefined();
  const allowed = planInventoryFungibilityAllocationInContext({ catalog, ...request, context: clearedContext });
  expect(allowed.shortfall).toEqual(parseQuantity("0", "dose-equivalent"));
  expect(allowed.lines).toHaveLength(1);
  const indexedAllowed = await indexedPlan();
  expect(indexedAllowed.shortfall).toEqual(allowed.shortfall);
  expect(indexedAllowed.lines).toEqual(allowed.lines);
  expect(allowed.lines[0]?.position).toMatchObject({
    itemId: "old-brand", itemRevisionId: "old-brand-v1", placementNodeId: "store", serialId: "CART",
  });
});
