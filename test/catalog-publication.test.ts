import { describe, expect, it, vi } from "vitest";
import {
  InventoryAllocationMethod,
  InventoryDeficitPolicy,
  InventoryEventKind,
  createInventoryOnce,
  defineInventoryCatalog,
  defineScalarInventoryFungibilityPool,
  defineScalarInventoryItem,
  defineScalarInventoryPackaging,
  extendInventoryCatalog,
  packageAmount,
  parseQuantity,
  publishInventoryCatalogIfChanged,
  stockAmount,
  type InventoryOnceCorrectInput,
  type InventoryOnceHistoricalRepairInput,
  type InventoryOnceReplacementPlan,
} from "../src/index.js";
import { projectInventoryEvents } from "../src/kernel.js";
import type { InventorySegmentedStockPlanningCapability } from "../src/storage.js";
import { createInMemoryInventoryDurableStorage, InventoryDurableOperationState, InventoryStorageWriteStage } from "../src/storage-api.js";
import {
  canonicalForwardingStorage,
  clockAt,
  createTabletCatalog,
  loosePosition,
  time0,
  time1,
  time2,
  time3,
} from "./test-fixtures.js";

/** Machine-audited bounded operation-family trace identities. */
export const FORMAL_IMPLEMENTATION_TRACE_IDS = [
  "TRACE-CATALOG-PUBLICATION-REPLAY",
] as const;

describe("append-only retained catalogue publication", () => {
  /** Public asynchronous validation rejects ordinary invalid data without throwing before returning its Promise. */
  it("rejects invalid publish-if-changed input through its returned Promise", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const before = storage.readSegmentedStockHead();
    /** Capture the return value before attaching rejection handling so a synchronous throw fails this test. */
    const publication = publishInventoryCatalogIfChanged({
      storage, catalog: createTabletCatalog(), operationId: "", occurredAtEpochMs: time0,
    });
    expect(publication).toBeInstanceOf(Promise);
    await expect(publication).rejects.toThrow("operationId must not be empty.");
    expect(await storage.readOperation("")).toBeUndefined();
    expect(storage.readSegmentedStockHead()).toEqual(before);
  });

  it("publishes item/package definitions explicitly and replays the exact publication", async () => {
    const catalog = createTabletCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createInventoryOnce({
      catalog,
      storage,
      clock: clockAt(time3),
    });
    const command = {
      operationId: "publish-base-catalog",
      occurredAtEpochMs: time0,
      reason: "Initial inventory definitions became authoritative.",
    };
    const published = await inventory.catalog.publish(command);
    const replayed = await inventory.catalog.publish(command);

    expect(published.event.kind).toBe(InventoryEventKind.CatalogPublication);
    expect(published.event.catalogDigest).toBe((await inventory.read.world()).catalogCommitment);
    expect(replayed.replayed).toBe(true);
    expect((await inventory.read.world()).catalog).toMatchObject({
      digest: catalog.digest,
      activeItemRevisionIds: { "item-a": "item-a-v2" },
    });
    await expect(
      inventory.catalog.publish({
        operationId: "redundant-base-publication",
        occurredAtEpochMs: time1,
      })
    ).rejects.toThrow("already the current durable catalogue");
  });

  it("replays an earlier exact publication after a later retained extension", async () => {
    const baseCatalog = createTabletCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const baseInventory = createInventoryOnce({
      catalog: baseCatalog,
      storage,
      clock: clockAt(time3),
    });
    const originalCommand = {
      operationId: "publish-before-later-extension",
      occurredAtEpochMs: time0,
    };
    await baseInventory.catalog.publish(originalCommand);

    const itemV3 = defineScalarInventoryItem({
      itemId: "item-a",
      revisionId: "item-a-v3-retry-proof",
      unit: "piece",
      axisId: "pieces",
    });
    const extendedCatalog = extendInventoryCatalog({
      catalog: baseCatalog,
      itemRevisions: [itemV3],
      activeItemRevisionIds: { "item-a": itemV3.revisionId },
    });
    await createInventoryOnce({
      catalog: extendedCatalog,
      storage,
      clock: clockAt(time3),
    }).catalog.publish({
      operationId: "publish-later-extension",
      occurredAtEpochMs: time1,
    });
    const beforeRetry = await storage.readWorld();

    const replayed = await baseInventory.catalog.publish(originalCommand);

    expect(replayed.replayed).toBe(true);
    expect(await storage.readWorld()).toEqual(beforeRetry);
  });

  it("appends immutable revisions, changes active pointers, and then accepts the new package", async () => {
    const baseCatalog = createTabletCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const baseInventory = createInventoryOnce({
      catalog: baseCatalog,
      storage,
      clock: clockAt(time3),
    });
    await baseInventory.catalog.publish({
      operationId: "publish-before-extension",
      occurredAtEpochMs: time0,
    });
    /** Rebuilt base evidence must retain the commitment captured before the extension existed. */
    const baseCommitment = (await storage.readWorld()).catalogCommitment;

    const itemV3 = defineScalarInventoryItem({
      itemId: "item-a",
      revisionId: "item-a-v3",
      unit: "piece",
      axisId: "pieces",
    });
    const box30 = defineScalarInventoryPackaging({
      revisionId: "item-a-box-30-v1",
      item: itemV3,
      packageUnit: "box",
      contains: "30",
    });
    const extendedCatalog = extendInventoryCatalog({
      catalog: baseCatalog,
      itemRevisions: [itemV3],
      activeItemRevisionIds: { "item-a": itemV3.revisionId },
      packagingRevisions: [box30],
    });
    const extendedInventory = createInventoryOnce({
      catalog: extendedCatalog,
      storage,
      clock: clockAt(time3),
    });
    await expect(
      extendedInventory.stock.receive({
        operationId: "receive-before-catalog-publication",
        occurredAtEpochMs: time1,
        to: loosePosition("store", { lotId: "UNPUBLISHED-LOT" }),
        amount: packageAmount(1, "item-a-box-30-v1"),
      })
    ).rejects.toThrow("Unknown inventory packaging revision 'item-a-box-30-v1'");
    expect(
      await storage.readOperation("receive-before-catalog-publication")
    ).toBeUndefined();
    expect(
      (
        await extendedInventory.read.summary({ itemId: "item-a" })
      ).revisions.map(
        /** Read durable active revision ids before the process catalogue is published. */
        (revision) => revision.itemRevisionId
      )
    ).toEqual(["item-a-v2"]);
    expect(
      (
        await extendedInventory.read.packagingRevisions({ itemId: "item-a" })
      ).map(
        /** Read only package revisions already present in durable catalogue truth. */
        (packaging) => packaging.revisionId
      )
    ).toEqual(["item-a-box-20-v1", "item-a-box-24-v1"]);
    const extensionPublication = await extendedInventory.catalog.publish({
      operationId: "publish-extended-catalog",
      occurredAtEpochMs: time1,
      reason: "Supplier changed the exact box definition.",
    });
    const worldAfterPublication = await extendedInventory.read.world();
    expect(extensionPublication.event.catalogDigest).toBe(worldAfterPublication.catalogCommitment);
    expect(worldAfterPublication.catalog.digest).toBe(extendedCatalog.digest);
    expect(
      worldAfterPublication.catalog.itemRevisions.map(
        /** Return retained revision identities to prove old definitions remain available. */
        (revision) => revision.revisionId
      )
    ).toEqual(["item-a-v1", "item-a-v2", "item-a-v3"]);
    expect(
      worldAfterPublication.catalog.packagingRevisions.map(
        /** Return retained package identities across the supplier change. */
        (packaging) => packaging.revisionId
      )
    ).toEqual(["item-a-box-20-v1", "item-a-box-24-v1", "item-a-box-30-v1"]);

    await extendedInventory.stock.receive({
      operationId: "receive-new-box-30",
      occurredAtEpochMs: time2,
      to: loosePosition("store", { lotId: "NEW-BOX-LOT" }),
      amount: packageAmount(1, "item-a-box-30-v1"),
    });
    const current = await extendedInventory.read.summary({
      itemId: "item-a",
      itemRevisionIds: ["item-a-v3"],
      placementNodeIds: ["store"],
    });
    expect(current.revisions[0]?.total.primary.quantity.amountMinor).toBe(30);

    const finalWorld = await extendedInventory.read.world();
    const events = Object.values(finalWorld.projection.events);
    const rebuilt = projectInventoryEvents({
      catalog: extendedCatalog,
      events,
      deficitPolicy: InventoryDeficitPolicy.Reject,
    });
    expect(rebuilt.lastRecordSequence).toBe(
      finalWorld.projection.lastRecordSequence
    );
    expect(rebuilt.positions).toEqual(finalWorld.projection.positions);
    expect(
      rebuilt.events["inventory:event:publish-before-extension"]?.catalogDelta
    ).toEqual(finalWorld.projection.events["inventory:event:publish-before-extension"]?.catalogDelta);
    expect(
      rebuilt.events["inventory:event:publish-before-extension"]?.catalogDelta
    ).toMatchObject({ catalogRoot: baseCommitment });
    expect(
      rebuilt.events["inventory:event:publish-extended-catalog"]?.catalogDelta
    ).toMatchObject({ baseCatalogRoot: baseCommitment, catalogRoot: worldAfterPublication.catalogCommitment });
  });

  it("publishes newer fungibility revisions explicitly without reinterpreting retained pools", async () => {
    const oldItem = defineScalarInventoryItem({
      itemId: "publication-old-brand",
      revisionId: "publication-old-brand-v1",
      unit: "piece",
      axisId: "pieces",
    });
    const newItem = defineScalarInventoryItem({
      itemId: "publication-new-brand",
      revisionId: "publication-new-brand-v1",
      unit: "piece",
      axisId: "pieces",
    });
    const doubleItem = defineScalarInventoryItem({
      itemId: "publication-double",
      revisionId: "publication-double-v1",
      unit: "piece",
      axisId: "pieces",
    });
    const poolV1 = defineScalarInventoryFungibilityPool({
      poolId: "publication-brand-pool",
      revisionId: "publication-brand-pool-v1",
      basisUnit: "dose-equivalent",
      members: [{ item: oldItem }, { item: newItem }],
    });
    const baseCatalog = defineInventoryCatalog({
      itemRevisions: [oldItem, newItem, doubleItem],
      activeItemRevisionIds: {
        [oldItem.itemId]: oldItem.revisionId,
        [newItem.itemId]: newItem.revisionId,
        [doubleItem.itemId]: doubleItem.revisionId,
      },
      fungibilityRevisions: [poolV1],
      activeFungibilityRevisionIds: {
        [poolV1.poolId]: poolV1.revisionId,
      },
    });
    const storage = createInMemoryInventoryDurableStorage();
    const baseInventory = createInventoryOnce({
      catalog: baseCatalog,
      storage,
      clock: clockAt(time3),
    });
    await baseInventory.catalog.publish({
      operationId: "publish-fungibility-v1",
      occurredAtEpochMs: time0,
    });
    await baseInventory.stock.receive({
      operationId: "receive-publication-old",
      occurredAtEpochMs: time0,
      to: {
        itemId: oldItem.itemId,
        placementNodeId: "store",
        lotId: "PUBLICATION-OLD",
      },
      amount: stockAmount("1", "piece"),
      itemRevisionId: oldItem.revisionId,
    });
    await baseInventory.stock.receive({
      operationId: "receive-publication-double",
      occurredAtEpochMs: time0,
      to: {
        itemId: doubleItem.itemId,
        placementNodeId: "store",
        lotId: "PUBLICATION-DOUBLE",
      },
      amount: stockAmount("1", "piece"),
      itemRevisionId: doubleItem.revisionId,
    });

    const poolV2 = defineScalarInventoryFungibilityPool({
      poolId: poolV1.poolId,
      revisionId: "publication-brand-pool-v2",
      basisUnit: "dose-equivalent",
      members: [
        { item: oldItem },
        { item: newItem },
        { item: doubleItem, poolQuantity: "2" },
      ],
    });
    const extendedCatalog = extendInventoryCatalog({
      catalog: baseCatalog,
      fungibilityRevisions: [poolV2],
      activeFungibilityRevisionIds: {
        [poolV2.poolId]: poolV2.revisionId,
      },
    });
    const extendedInventory = createInventoryOnce({
      catalog: extendedCatalog,
      storage,
      clock: clockAt(time3),
    });

    await expect(
      extendedInventory.fungibility.definition(poolV2.revisionId)
    ).rejects.toThrow("Unknown inventory fungibility revision");
    /** A missing retained definition must fail before publishing any physical or catalogue change. */
    const beforeUnpublishedIssue = await storage.readSegmentedStockHead();
    await expect(
      extendedInventory.fungibility.issue({
        operationId: "issue-unpublished-fungibility-v2",
        occurredAtEpochMs: time1,
        fungibilityRevisionId: poolV2.revisionId,
        requested: parseQuantity("2", "dose-equivalent"),
        method: InventoryAllocationMethod.Fifo,
        scope: { placementNodeIds: ["store"] },
      })
    ).rejects.toThrow(`Unknown inventory fungibility revision '${poolV2.revisionId}'.`);
    expect(await storage.readSegmentedStockHead()).toEqual(beforeUnpublishedIssue);
    expect(
      await storage.readOperation("issue-unpublished-fungibility-v2")
    ).toBeUndefined();

    await extendedInventory.catalog.publish({
      operationId: "publish-fungibility-v2",
      occurredAtEpochMs: time1,
    });
    expect(
      (await extendedInventory.fungibility.activeDefinition(poolV2.poolId))
        .revisionId
    ).toBe(poolV2.revisionId);
    expect(
      (await extendedInventory.fungibility.definition(poolV1.revisionId))
        .members
    ).toHaveLength(2);

    const issuedV2 = await extendedInventory.fungibility.issue({
      operationId: "issue-published-fungibility-v2",
      occurredAtEpochMs: time2,
      fungibilityRevisionId: poolV2.revisionId,
      requested: parseQuantity("2", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: {
        placementNodeIds: ["store"],
        lotIds: ["PUBLICATION-DOUBLE"],
      },
    });
    expect(issuedV2.event.stockEffects[0]?.position.itemId).toBe(
      doubleItem.itemId
    );

    const issuedV1 = await extendedInventory.fungibility.issue({
      operationId: "issue-retained-fungibility-v1",
      occurredAtEpochMs: time3,
      fungibilityRevisionId: poolV1.revisionId,
      requested: parseQuantity("1", "dose-equivalent"),
      method: InventoryAllocationMethod.Fifo,
      scope: {
        placementNodeIds: ["store"],
        lotIds: ["PUBLICATION-OLD"],
      },
    });
    expect(issuedV1.event.stockEffects[0]?.position.itemId).toBe(
      oldItem.itemId
    );
  });

  it("fails closed when a later process drops retained definitions or reuses a publication id", async () => {
    const baseCatalog = createTabletCatalog();
    const storage = createInMemoryInventoryDurableStorage();
    const baseInventory = createInventoryOnce({
      catalog: baseCatalog,
      storage,
      clock: clockAt(time3),
    });
    await baseInventory.catalog.publish({
      operationId: "publish-retained-base",
      occurredAtEpochMs: time0,
    });

    const itemV3 = defineScalarInventoryItem({
      itemId: "item-a",
      revisionId: "item-a-v3-only",
      unit: "piece",
      axisId: "pieces",
    });
    const incompleteCatalog = defineInventoryCatalog({
      itemRevisions: [itemV3],
      activeItemRevisionIds: { "item-a": itemV3.revisionId },
      packagingRevisions: [],
    });
    const incompleteInventory = createInventoryOnce({
      catalog: incompleteCatalog,
      storage,
      clock: clockAt(time3),
    });
    await expect(
      incompleteInventory.catalog.publish({
        operationId: "publish-dropped-history",
        occurredAtEpochMs: time1,
      })
    ).rejects.toThrow("Unknown inventory item revision");

    const extendedCatalog = extendInventoryCatalog({
      catalog: baseCatalog,
      itemRevisions: [itemV3],
      activeItemRevisionIds: { "item-a": itemV3.revisionId },
    });
    const extendedInventory = createInventoryOnce({
      catalog: extendedCatalog,
      storage,
      clock: clockAt(time3),
    });
    await expect(
      extendedInventory.catalog.publish({
        operationId: "publish-retained-base",
        occurredAtEpochMs: time0,
      })
    ).rejects.toThrow("changed intent");
  });

  it("does not pretend immutable catalogue history can be corrected away", async () => {
    const inventory = createInventoryOnce({
      catalog: createTabletCatalog(),
      storage: createInMemoryInventoryDurableStorage(),
      clock: clockAt(time3),
    });
    const published = await inventory.catalog.publish({
      operationId: "publish-uncorrectable-catalog",
      occurredAtEpochMs: time0,
    });
    await expect(
      inventory.stock.correct({
        operationId: "try-correcting-catalog",
        occurredAtEpochMs: time1,
        correctsEventId: published.event.eventId,
        reason: "This should become a later publication instead.",
        replaceWith: (plans) => plans.omit(),
      })
    ).rejects.toThrow("append-only definition history");
  });
});

it.each(["native-stale", "native-unconfigured", "canonical-stale"])("uses published catalogues for historical commands (%s)", async (route) => {
  const initialCatalog = createTabletCatalog();
  const backing = createInMemoryInventoryDurableStorage();
  const storage = route === "canonical-stale" ? canonicalForwardingStorage(backing) : backing;
  const original = createInventoryOnce({ catalog: initialCatalog, storage, clock: clockAt(time3) });
  await original.catalog.publish({ operationId: "history-base", occurredAtEpochMs: time0 });
  const item = defineScalarInventoryItem({ itemId: "late-history", revisionId: "late-history-v1", axisId: "pieces", unit: "piece" });
  await original.catalog.extend({ operationId: "history-definition", occurredAtEpochMs: time0,
    extension: { itemRevisions: [item], activeItemRevisionIds: { [item.itemId]: item.revisionId } } });
  const inventory = route === "native-unconfigured"
    ? createInventoryOnce({ storage, clock: clockAt(time3) }) : original;
  const position = { itemId: item.itemId, placementNodeId: "store" };
  const received = await inventory.stock.receive({ operationId: "history-receipt", occurredAtEpochMs: time1,
    to: position, amount: stockAmount("10", "piece") });
  /** The replacement must use the definition published after facade creation. */
  const correction: Parameters<typeof inventory.stock.correct>[0] = {
    /** Stable identity retained by the exact correction receipt. */
    operationId: "history-correction",
    /** Human reason for the explicit historical correction. */
    reason: "Correct the recorded receipt quantity.",
    /** Approval time, separate from the replacement occurrence. */
    occurredAtEpochMs: time3,
    /** The physical receipt whose meaning is corrected. */
    correctsEventId: received.event.eventId,
    /** Rebuild the receipt with its corrected physical quantity. */
    replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time1, to: position, amount: stockAmount("8", "piece") }),
  };
  const beforeCorrection = await backing.readWorld();
  expect(await inventory.stock.planCorrection(correction)).toMatchObject({ valid: true });
  expect(await backing.readWorld()).toEqual(beforeCorrection);
  const corrected = await inventory.stock.correct(correction);
  expect((await inventory.read.positions({ itemId: item.itemId }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("8", "piece"));
  /** A late receipt exercises the historical assertion builder and commit owner. */
  const historical: Parameters<typeof inventory.stock.recordHistorical>[0] = {
    /** Exact retry identity for the assertion envelope. */
    operationId: "history-repair",
    /** Human reason for the explicit historical correction. */
    reason: "Record the previously omitted late receipt.",
    /** Approval time for the late historical assertion. */
    occurredAtEpochMs: time3,
    /** The late fact is interpreted through its published item definition. */
    assertions: [{
      /** Stable identity of the embedded receipt. */
      assertionId: "late-receipt",
      /** Physical occurrence between the original receipt and approval. */
      assert: (plans) => plans.receive({ occurredAtEpochMs: time2, to: position, amount: stockAmount("2", "piece") }),
    }],
  };
  const beforeRepair = await backing.readWorld();
  expect(await inventory.stock.planHistorical(historical)).toMatchObject({ valid: true });
  expect(await backing.readWorld()).toEqual(beforeRepair);
  const repaired = await inventory.stock.recordHistorical(historical);
  expect((await inventory.read.positions({ itemId: item.itemId }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("10", "piece"));
  const later = defineScalarInventoryItem({ itemId: "later-unrelated", revisionId: "later-unrelated-v1", axisId: "pieces", unit: "piece" });
  await inventory.catalog.extend({ operationId: "history-later-definition", occurredAtEpochMs: time3,
    extension: { itemRevisions: [later], activeItemRevisionIds: { [later.itemId]: later.revisionId } } });
  const after = await backing.readWorld();
  expect(await inventory.stock.correct(correction)).toEqual({ ...corrected, replayed: true });
  expect(await inventory.stock.recordHistorical(historical)).toEqual({ ...repaired, replayed: true });
  expect(await backing.readWorld()).toEqual(after);
});


it.each([false, true])("replays authored historical callbacks after activation and reopen (canonical=%s)", async (canonical) => {
  const first = defineScalarInventoryItem({ itemId: "authored", revisionId: "authored-v1", axisId: "pieces", unit: "piece" });
  const second = defineScalarInventoryItem({ itemId: first.itemId, revisionId: "authored-v2", axisId: "pieces", unit: "piece" });
  const catalog = defineInventoryCatalog({ itemRevisions: [first, second], activeItemRevisionIds: { [first.itemId]: first.revisionId } });
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const original = createInventoryOnce({ storage, catalog, clock: clockAt(time3) });
  const position = { itemId: first.itemId, placementNodeId: "store" };
  const received = await original.stock.receive({ operationId: "authored-seed", occurredAtEpochMs: time0,
    to: position, amount: stockAmount("10", "piece") });
  /** Keep the genuine selected opaque plan for exact reuse after later callback construction. */
  const opaquePlans: InventoryOnceReplacementPlan[] = [];
  const correction: InventoryOnceCorrectInput = {
    operationId: "authored-correction", correctsEventId: received.event.eventId,
    occurredAtEpochMs: time3, reason: "Correct the original receipt.",
    /** Omitted item revision binds to v1 on this first publication. */
    replaceWith: (plans) => {
      const selected = plans.receive({ occurredAtEpochMs: time0, to: position, amount: stockAmount("8", "piece") });
      opaquePlans.push(selected);
      return selected;
    },
  };
  const corrected = await original.stock.correct(correction);
  expect(corrected.event.correctionReplacement?.stockEffects[0]?.position.itemRevisionId).toBe(first.revisionId);
  /** Independently vary one authored dimension of the same historical bundle. */
  interface HistoricalVariant {
    /** Default-revision receipt quantity, including a semantically equal decimal spelling. */
    readonly quantity?: string;
    /** Explicit revision on the independent second receipt. */
    readonly revisionId?: string;
    /** Earlier output reference; both choices resolve to the same item/placement position. */
    readonly referenceId?: string;
    /** Output placement of the transfer sourced through inputOf. */
    readonly destination?: string;
  }
  /** Exercise both reference directions with omitted v1 and explicitly pinned v2 definitions. */
  function historical(variant: HistoricalVariant = {}): InventoryOnceHistoricalRepairInput {
    return {
      operationId: "authored-history", occurredAtEpochMs: time3, reason: "Record the omitted physical facts together.",
      assertions: [
        { assertionId: "authored-default", assert: (plans) => plans.receive({ occurredAtEpochMs: time1,
          to: position, amount: stockAmount(variant.quantity ?? "2", "piece") }) },
        { assertionId: "authored-explicit", assert: (plans) => plans.receive({ occurredAtEpochMs: time1 + 1,
          to: position, itemRevisionId: variant.revisionId ?? second.revisionId, amount: stockAmount("3", "piece") }) },
        { assertionId: "authored-consume-default", assert: (plans) => plans.issue({ occurredAtEpochMs: time2,
          from: plans.outputOf("authored-default"), amount: stockAmount("1", "piece") }) },
        { assertionId: "authored-transfer-input", assert: (plans) => plans.transfer({ occurredAtEpochMs: time2 + 1,
          from: plans.inputOf("authored-consume-default"), toPlacementNodeId: variant.destination ?? "room", amount: stockAmount("1", "piece") }) },
        { assertionId: "authored-consume-explicit", assert: (plans) => plans.issue({ occurredAtEpochMs: time2 + 2,
          from: plans.outputOf(variant.referenceId ?? "authored-explicit"), itemRevisionId: second.revisionId, amount: stockAmount("1", "piece") }) },
      ],
    };
  }
  const command = historical();
  const repaired = await original.stock.recordHistorical(command);
  expect(repaired.event.historicalRepair?.assertions.map((assertion) =>
    [assertion.assertionId, assertion.event.stockEffects.map((effect) => effect.position.itemRevisionId)]))
    .toEqual([
      ["authored-default", [first.revisionId]], ["authored-explicit", [second.revisionId]],
      ["authored-consume-default", [first.revisionId]], ["authored-transfer-input", [first.revisionId, first.revisionId]],
      ["authored-consume-explicit", [second.revisionId]],
    ]);
  await original.catalog.extend({ operationId: "authored-activate-v2", occurredAtEpochMs: time3,
    extension: { activeItemRevisionIds: { [first.itemId]: second.revisionId } } });
  const afterActivation = backing.readSegmentedStockHead();
  const retainedCorrection = await backing.readOperation(correction.operationId);
  const retainedHistory = await backing.readOperation(command.operationId);
  /** Reopen without configured definitions to exercise retained intent independently of local defaults. */
  const reopened = createInventoryOnce({ storage, clock: clockAt(time3) });
  /** Cover the stale original, reopened without configuration, and reopened with the stale active pointer. */
  const replayers = [original, reopened,
    createInventoryOnce({ storage, catalog, clock: clockAt(time3) })];
  const readWorld = vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("Authored callback replay consulted the current world."));
  try {
    for (const inventory of replayers) {
      expect(await inventory.stock.correct(correction)).toEqual({ ...corrected, replayed: true });
      expect(await inventory.stock.recordHistorical(command)).toEqual({ ...repaired, replayed: true });
    }
    expect(await reopened.stock.correct({ ...correction,
      replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0, to: position, amount: stockAmount("+08", "piece") }) }))
      .toEqual({ ...corrected, replayed: true });
    expect(await reopened.stock.recordHistorical(historical({ quantity: "+02" })))
      .toEqual({ ...repaired, replayed: true });
    expect(await reopened.stock.correct({ ...correction,
      replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0,
        to: { ...position, qualifiedDimensions: [] }, amount: stockAmount("8", "piece") }) }))
      .toEqual({ ...corrected, replayed: true });
    const opaque = opaquePlans[0];
    if (opaque === undefined) throw new Error("Missing original opaque replacement fixture.");
    expect(await reopened.stock.correct({ ...correction,
      /** An unused candidate must not replace the intent attached to the returned genuine plan. */
      replaceWith: (plans) => {
        plans.receive({ occurredAtEpochMs: time0, to: position, amount: stockAmount("99", "piece") });
        return opaque;
      } })).toEqual({ ...corrected, replayed: true });
    await expect(reopened.stock.correct({ ...correction,
      replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0, to: position, amount: stockAmount("9", "piece") }) }))
      .rejects.toThrow("changed intent");
    await expect(reopened.stock.correct({ ...correction,
      replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0, to: position, itemRevisionId: second.revisionId, amount: stockAmount("8", "piece") }) }))
      .rejects.toThrow("changed intent");
    for (const variant of [
      { quantity: "3" }, { revisionId: first.revisionId },
      { referenceId: "authored-default" }, { destination: "other-room" },
    ]) {
      await expect(reopened.stock.recordHistorical(historical(variant))).rejects.toThrow("changed intent");
      expect(backing.readSegmentedStockHead()).toEqual(afterActivation);
      expect(await backing.readOperation(command.operationId)).toEqual(retainedHistory);
    }
    expect(backing.readSegmentedStockHead()).toEqual(afterActivation);
    expect(await backing.readOperation(correction.operationId)).toEqual(retainedCorrection);
    expect(readWorld).not.toHaveBeenCalled();
  } finally { readWorld.mockRestore(); }
  /** New identities still resolve omitted revisions through current published definitions. */
  const fresh = createInventoryOnce({ storage, clock: clockAt(time3) });
  const newCorrection = await fresh.stock.correct({ ...correction, operationId: "authored-new-correction" });
  expect(newCorrection.event.correctionReplacement?.stockEffects[0]?.position.itemRevisionId).toBe(second.revisionId);
  const newHistory = await fresh.stock.recordHistorical({ operationId: "authored-new-history", occurredAtEpochMs: time3,
    reason: "Record another late receipt using current definitions.", assertions: [{ assertionId: "authored-new-default",
      assert: (plans) => plans.receive({ occurredAtEpochMs: time2 + 3, to: position, amount: stockAmount("1", "piece") }) }] });
  expect(newHistory.event.historicalRepair?.assertions[0]?.event.stockEffects[0]?.position.itemRevisionId).toBe(second.revisionId);
});


/** Ordinary application labels are not part of a typed receipt declaration or its declared metadata. */
for (const canonical of [false, true]) {
  for (const kind of ["correction", "history"] as const) {
    it("ignores incidental scalar fields in authored receipt intent (" + kind + ", canonical=" + canonical + ")", async () => {
      const catalog = createTabletCatalog();
      const backing = createInMemoryInventoryDurableStorage();
      const storage = canonical ? canonicalForwardingStorage(backing) : backing;
      const inventory = createInventoryOnce({ catalog, storage, clock: clockAt(time3) });
      const position = loosePosition("store");
      const received = await inventory.stock.receive({ operationId: "scalar-receipt-seed", occurredAtEpochMs: time0,
        to: position, amount: stockAmount("10", "piece") });
      /** Pass an ordinary structurally assignable variable without callbacks, casts or later mutation. */
      const apply = (applicationLabel: string, reason = "retained clinical reason") => {
        const applicationReceipt = {
          occurredAtEpochMs: kind === "correction" ? time0 : time2,
          to: position,
          amount: stockAmount("8", "piece"),
          metadata: { clinicalReason: reason },
          applicationLabel,
        };
        return kind === "correction"
          ? inventory.stock.correct({ operationId: "scalar-receipt-correction", occurredAtEpochMs: time3,
            correctsEventId: received.event.eventId, reason: "Correct the recorded receipt.",
            replaceWith: (plans) => plans.receive(applicationReceipt) })
          : inventory.stock.recordHistorical({ operationId: "scalar-receipt-history", occurredAtEpochMs: time3,
            reason: "Record the omitted receipt.",
            assertions: [{ assertionId: "scalar-receipt-late", assert: (plans) => plans.receive(applicationReceipt) }] });
      };
      const first = await apply("original application label");
      const operationId = kind === "correction" ? "scalar-receipt-correction" : "scalar-receipt-history";
      expect((await backing.readOperation(operationId))?.state).toBe(InventoryDurableOperationState.Completed);
      const head = backing.readSegmentedStockHead();
      expect(await apply("original application label")).toEqual({ ...first, replayed: true });
      expect(await apply("updated application label")).toEqual({ ...first, replayed: true });
      await expect(apply("updated application label", "changed declared metadata")).rejects.toThrow("changed intent");
      expect(backing.readSegmentedStockHead()).toEqual(head);
    });
  }
}

/** Exercise accepted-head capture and retry with each independent revision authority. */
for (const canonical of [false, true]) {
  for (const kind of ["correction", "history"] as const) {
    for (const window of ["before-head", "captured-head"] as const) {
      for (const authority of ["default", "explicit", "package", "unused-default"] as const) {
        it("fences fresh authored callback revisions (" + kind + ", " + window + ", " + authority + ", canonical=" + canonical + ")", async () => {
          /** Both retained definitions remain valid while only the active pointer changes. */
          const first = defineScalarInventoryItem({ itemId: "callback-race", revisionId: "callback-race-v1", axisId: "pieces", unit: "piece" });
          const second = defineScalarInventoryItem({ itemId: first.itemId, revisionId: "callback-race-v2", axisId: "pieces", unit: "piece" });
          /** Exact package ownership supplies revision authority independently of the active pointer. */
          const packaging = defineScalarInventoryPackaging({ revisionId: "callback-race-pack-v1", item: first, packageUnit: "pack", contains: "1" });
          const catalog = defineInventoryCatalog({
            itemRevisions: [first, second], activeItemRevisionIds: { [first.itemId]: first.revisionId },
            packagingRevisions: [packaging],
          });
          /** Forward real reads on both routes so the peer changes only public durable state. */
          const backing = createInMemoryInventoryDurableStorage();
          const storage = canonical ? canonicalForwardingStorage(backing) : backing;
          const inventory = createInventoryOnce({ storage, catalog, clock: clockAt(time3) });
          const peer = createInventoryOnce({ storage, clock: clockAt(time3) });
          const position = { itemId: first.itemId, placementNodeId: "store" };
          const received = await inventory.stock.receive({ operationId: "callback-race-seed", occurredAtEpochMs: time0,
            to: position, amount: stockAmount("10", "piece") });
          /** Count caller callback invocations independently of internal replanning. */
          let callbackCalls = 0;
          /** Arm the publication interleave after the callback returns its genuine selected plan. */
          let callbackCaptured = false;
          /** Prevent the peer's own reads from entering this race again. */
          let interleaved = false;
          /** Preserve the peer publication head for the final durable-state comparison. */
          let peerHead: ReturnType<typeof backing.readSegmentedStockHead> | undefined;
          /** This nested publication cannot re-enter the interleave after its one-shot flag is set. */
          const activatePeer = async (): Promise<void> => {
            await peer.catalog.extend({ operationId: "callback-race-activate", occurredAtEpochMs: time1,
              extension: { activeItemRevisionIds: { [first.itemId]: second.revisionId } } });
            peerHead = backing.readSegmentedStockHead();
          };
          /** Interleave at the actual publication read for this route, leaving peer reads synchronous. */
          const interleave = async <T>(read: () => T | Promise<T>): Promise<T> => {
            interleaved = true;
            if (window === "captured-head") {
              /** The earlier publication must lose its fence to the newly active definition. */
              const captured = await read();
              await activatePeer();
              return captured;
            }
            await activatePeer();
            return read();
          };
          const readWorld = backing.readWorld.bind(backing);
          const readHead = backing.readSegmentedStockHead.bind(backing);
          const reader: InventorySegmentedStockPlanningCapability = backing;
          const publicationRead = canonical
            ? vi.spyOn(backing, "readWorld").mockImplementation(() =>
                callbackCaptured && !interleaved ? interleave(readWorld) : readWorld())
            : vi.spyOn(reader, "readSegmentedStockHead").mockImplementation(() =>
                callbackCaptured && !interleaved ? interleave(readHead) : readHead());
          /** Keep callback invocation separate from internal replanning of the selected declaration. */
          const selectPlan = (plans: Pick<Parameters<InventoryOnceCorrectInput["replaceWith"]>[0], "receive">): InventoryOnceReplacementPlan => {
            callbackCalls += 1;
            if (authority === "unused-default") {
              plans.receive({ occurredAtEpochMs: time0, to: position, amount: stockAmount("99", "piece") });
            }
            const quantity = kind === "correction" ? 8 : 2;
            const selected = plans.receive({
              occurredAtEpochMs: kind === "correction" ? time0 : time2,
              to: position,
              amount: authority === "package" ? packageAmount(quantity, packaging.revisionId) : stockAmount(String(quantity), "piece"),
              ...(authority === "explicit" || authority === "unused-default" ? { itemRevisionId: first.revisionId } : {}),
            });
            callbackCaptured = true;
            return selected;
          };
          const operationId = "callback-race-" + kind;
          try {
            const pending = kind === "correction"
              ? inventory.stock.correct({ operationId, correctsEventId: received.event.eventId, occurredAtEpochMs: time3,
                reason: "Correct the receipt after a competing activation.", replaceWith: selectPlan })
              : inventory.stock.recordHistorical({ operationId, occurredAtEpochMs: time3,
                reason: "Record a late receipt after a competing activation.",
                assertions: [{ assertionId: "callback-race-late", assert: selectPlan }] });
            /** Observe the result without losing the peer's independently published head on rejection. */
            const outcome = await pending.then(
              (value) => ({ status: "completed" as const, value }),
              (error: unknown) => ({ status: "rejected" as const, error }),
            );
            expect(callbackCalls).toBe(1);
            expect(interleaved).toBe(true);
            if (peerHead === undefined) throw new Error("Peer activation did not publish.");
            if (authority === "default") {
              expect(outcome.status).toBe("rejected");
              if (outcome.status !== "rejected") throw new Error("A superseded default revision was committed.");
              expect(outcome.error).toBeInstanceOf(Error);
              expect(String(outcome.error)).toContain("active item revision");
              expect(await backing.readOperation(operationId)).toBeUndefined();
              expect(backing.readSegmentedStockHead()).toEqual(peerHead);
            } else {
              expect(outcome.status).toBe("completed");
              if (outcome.status !== "completed") throw outcome.error;
              const draft = kind === "correction" ? outcome.value.event.correctionReplacement
                : outcome.value.event.historicalRepair?.assertions[0]?.event;
              expect(draft?.stockEffects[0]?.position.itemRevisionId).toBe(first.revisionId);
              expect((await backing.readOperation(operationId))?.state).toBe(InventoryDurableOperationState.Completed);
              expect(backing.readSegmentedStockHead()).toEqual({
                ...peerHead, worldRevision: peerHead.worldRevision + 1, recordSequence: peerHead.recordSequence + 1,
              });
            }
          } finally {
            publicationRead.mockRestore();
          }
        });
      }
    }
  }
}

it.each([false, true])("resumes authored historical callbacks from frozen Applying plans (canonical=%s)", async (canonical) => {
  const first = defineScalarInventoryItem({ itemId: "authored-applying", revisionId: "authored-applying-v1", axisId: "pieces", unit: "piece" });
  const second = defineScalarInventoryItem({ itemId: first.itemId, revisionId: "authored-applying-v2", axisId: "pieces", unit: "piece" });
  const catalog = defineInventoryCatalog({ itemRevisions: [first, second], activeItemRevisionIds: { [first.itemId]: first.revisionId } });
  /** Arm only the next repair operation, leaving catalogue and physical setup uninterrupted. */
  let armedOperation: string | undefined;
  /** Each operation stops once after its complete plan is durably frozen. */
  const interrupted = new Set<string>();
  const backing = createInMemoryInventoryDurableStorage({ failpoint: (point) => {
    if (point.operationId === armedOperation && !interrupted.has(point.operationId) &&
        point.stage === InventoryStorageWriteStage.Begin && point.timing === "after") {
      interrupted.add(point.operationId);
      throw new Error("Interrupted authored callback publication.");
    }
  } });
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const original = createInventoryOnce({ storage, catalog, clock: clockAt(time3) });
  const position = { itemId: first.itemId, placementNodeId: "store" };
  const received = await original.stock.receive({ operationId: "authored-applying-seed", occurredAtEpochMs: time0,
    to: position, amount: stockAmount("10", "piece") });
  await original.catalog.extend({ operationId: "authored-applying-activate", occurredAtEpochMs: time1,
    extension: { activeItemRevisionIds: { [first.itemId]: second.revisionId } } });
  const correction: InventoryOnceCorrectInput = {
    operationId: "authored-applying-correction", correctsEventId: received.event.eventId,
    occurredAtEpochMs: time3, reason: "Correct the retained receipt with the published revision.",
    replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0, to: position, amount: stockAmount("8", "piece") }),
  };
  const historical: InventoryOnceHistoricalRepairInput = {
    operationId: "authored-applying-history", occurredAtEpochMs: time3, reason: "Record a late receipt after activation.",
    assertions: [{ assertionId: "authored-applying-late",
      assert: (plans) => plans.receive({ occurredAtEpochMs: time2, to: position, amount: stockAmount("2", "piece") }) }],
  };
  for (const kind of ["correction", "history"] as const) {
    const operationId = kind === "correction" ? correction.operationId : historical.operationId;
    const before = backing.readSegmentedStockHead();
    armedOperation = operationId;
    await expect(kind === "correction" ? original.stock.correct(correction) : original.stock.recordHistorical(historical))
      .rejects.toThrow("Interrupted authored callback publication.");
    const applying = await backing.readOperation(operationId);
    expect(applying?.state).toBe(InventoryDurableOperationState.Applying);
    // With an injected failpoint, these receipt-shaped historical envelopes select the canonical frozen plan.
    expect(applying?.plan).toBeDefined();
    expect(applying?.segmentedPlan).toBeUndefined();
    const frozenEvent = applying?.plan?.event;
    if (applying === undefined || frozenEvent === undefined) throw new Error("Missing frozen authored callback fixture.");
    expect(backing.readSegmentedStockHead()).toEqual(before);
    const reopened = createInventoryOnce({ storage, clock: clockAt(time3) });
    const readWorld = vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("Applying callback replay consulted the current world."));
    try {
      await expect(kind === "correction" ? reopened.stock.correct({ ...correction,
        replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0, to: position, amount: stockAmount("9", "piece") }) })
        : reopened.stock.recordHistorical({ ...historical, assertions: [{ assertionId: "authored-applying-late",
          assert: (plans) => plans.receive({ occurredAtEpochMs: time2, to: position, amount: stockAmount("3", "piece") }) }] }))
        .rejects.toThrow("changed intent");
      expect(await backing.readOperation(operationId)).toEqual(applying);
      expect(backing.readSegmentedStockHead()).toEqual(before);
      const replay = kind === "correction" ? await reopened.stock.correct(correction) : await reopened.stock.recordHistorical(historical);
      expect(replay).toEqual({ receipt: applying.receipt, event: frozenEvent, replayed: true });
      expect((await backing.readOperation(operationId))?.state).toBe(InventoryDurableOperationState.Completed);
      const completed = backing.readSegmentedStockHead();
      expect(completed).toEqual({ ...before, worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
      expect(kind === "correction" ? await original.stock.correct(correction) : await original.stock.recordHistorical(historical))
        .toEqual(replay);
      expect(backing.readSegmentedStockHead()).toEqual(completed);
      expect(readWorld).not.toHaveBeenCalled();
    } finally { readWorld.mockRestore(); }
    /** Completed recovery must replace the old revision's stock, then add the late receipt to that same new revision. */
    const positions = await reopened.read.positions({ itemId: first.itemId });
    expect(positions).toHaveLength(1);
    expect(positions[0]?.key).toEqual({ ...position, itemRevisionId: second.revisionId });
    expect(positions[0]?.measurements).toEqual({
      primary: { axisId: "pieces", quantity: parseQuantity(kind === "correction" ? "8" : "10", "piece") },
      independent: [],
    });
  }
});

it.each(["catalogue", "stock"] as const)("rebases a canonical catalogue append after a competing %s publication", async (competitor) => {
  const backing = createInMemoryInventoryDurableStorage();
  const storage = canonicalForwardingStorage(backing);
  const inventory = createInventoryOnce({ storage, catalog: createTabletCatalog(), clock: clockAt(time3) });
  await inventory.catalog.publish({ operationId: "canonical-append-base", occurredAtEpochMs: time0 });
  const baseCommitment = (await storage.readWorld()).catalogCommitment;
  const firstItem = defineScalarInventoryItem({
    itemId: "append-first", revisionId: "append-first-v1", axisId: "pieces", unit: "piece",
  });
  /** Keep the authored declaration fixed while a competing publication changes its planning world. */
  const command = {
    operationId: "canonical-append-first",
    occurredAtEpochMs: time1,
    extension: {
      itemRevisions: [firstItem],
      activeItemRevisionIds: { [firstItem.itemId]: firstItem.revisionId },
    },
  };
  /** Hold the first attempt after planning and before the real durable Begin revision check. */
  let releaseBegin = (): void => {};
  const beginGate = new Promise<void>((resolve) => { releaseBegin = resolve; });
  let announceBegin = (): void => {};
  const beginEntered = new Promise<void>((resolve) => { announceBegin = resolve; });
  const begin = storage.begin.bind(storage);
  /** Actual Begin inputs distinguish the losing captured world from the accepted retry. */
  const baseRevisions: number[] = [];
  vi.spyOn(storage, "begin").mockImplementation(async (input) => {
    if (input.operationId === command.operationId) {
      baseRevisions.push(input.baseRevision);
      if (baseRevisions.length === 1) {
        announceBegin();
        await beginGate;
      }
    }
    return begin(input);
  });
  const pending = inventory.catalog.extend(command);
  let competingCommitment = baseCommitment;
  try {
    await Promise.race([
      beginEntered,
      pending.then(
        /** Early completion never exercised the intended publication interleaving; rejection propagates unchanged. */
        () => { throw new Error("Catalogue append completed before entering Begin."); },
      ),
    ]);
    if (competitor === "catalogue") {
      const secondItem = defineScalarInventoryItem({
        itemId: "append-second", revisionId: "append-second-v1", axisId: "pieces", unit: "piece",
      });
      await inventory.catalog.extend({
        operationId: "canonical-append-peer", occurredAtEpochMs: time1,
        extension: {
          itemRevisions: [secondItem],
          activeItemRevisionIds: { [secondItem.itemId]: secondItem.revisionId },
        },
      });
    } else {
      await inventory.stock.receive({
        operationId: "canonical-stock-peer", occurredAtEpochMs: time1,
        to: loosePosition("store"), amount: stockAmount("3", "piece"),
      });
    }
    const competingWorld = await storage.readWorld();
    expect(competingWorld.revision).toBe(2);
    competingCommitment = competingWorld.catalogCommitment;
    expect(competingCommitment === baseCommitment).toBe(competitor === "stock");
  } finally {
    releaseBegin();
    // Finish the released append even if peer work failed, without replacing that original failure.
    await Promise.allSettled([pending]);
  }
  const published = await pending;
  expect(baseRevisions).toEqual([1, 2]);
  expect(published).toMatchObject({ published: true, replayed: false, receipt: { worldRevision: 3 } });
  expect(published.event?.catalogDelta?.baseCatalogRoot).toBe(competingCommitment);
  expect((await inventory.catalog.activeItem(firstItem.itemId)).revisionId).toBe(firstItem.revisionId);
  if (competitor === "catalogue") {
    expect((await inventory.catalog.activeItem("append-second")).revisionId).toBe("append-second-v1");
  } else {
    expect((await inventory.read.positions({ itemId: "item-a" }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("3", "piece"));
  }
  const beforeReplay = await storage.readWorld();
  expect((await storage.readOperation(command.operationId))?.receipt).toEqual(published.receipt);
  expect(await inventory.catalog.extend(command)).toEqual({ ...published, replayed: true });
  await expect(inventory.catalog.extend({ ...command, reason: "changed authored intent" })).rejects.toThrow("changed intent");
  expect(await storage.readWorld()).toEqual(beforeReplay);
});


/** Stable command identities remain authoritative for ordinary immutable application metadata. */
it.each([false, true])("keeps explicit placement metadata identity with incidental application fields (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({
    /** Both current publication routes receive the same supported command. */
    storage: canonical ? canonicalForwardingStorage(backing) : backing,
    /** Metadata-only nodes use the ordinary configured catalogue. */
    catalog: createTabletCatalog(),
    /** Keep occurrence and publication chronology deterministic. */
    clock: clockAt(time3),
  });
  /** An unchanged structural variable may carry application fields outside the metadata contract. */
  const applicationNode = { category: "bin", acceptsPlacement: true, nodeId: "application-node" };
  const command = {
    /** Replays retain the same explicit identity and declared metadata. */
    operationId: "declared-node-metadata",
    /** The original node definition predates its correction. */
    occurredAtEpochMs: time0,
    /** This command field owns the resulting node identity. */
    nodeId: "declared-node",
    /** Incidental application fields never grant identity authority. */
    placementNode: applicationNode,
  };
  const first = await inventory.placement.define(command);
  expect(first.event.placementNodeDefinitions).toEqual([{ nodeId: "declared-node", category: "bin", acceptsPlacement: true }]);
  expect((await inventory.read.placementNode("declared-node"))?.definition.nodeId).toBe("declared-node");
  expect(await inventory.read.placementNode("application-node")).toBeUndefined();
  const head = backing.readSegmentedStockHead();
  expect(await inventory.placement.define({ ...command, placementNode: { category: "bin", acceptsPlacement: true } }))
    .toEqual({ ...first, replayed: true });
  await expect(inventory.placement.define({ ...command, nodeId: "changed-node" })).rejects.toThrow("changed intent");
  expect(backing.readSegmentedStockHead()).toEqual(head);

  /** The same event builder owns a valid historical replacement of this metadata assertion. */
  const replacementNode = { category: "cupboard", acceptsPlacement: true, nodeId: "application-replacement" };
  const corrected = await inventory.stock.correct({
    /** This correction retains an independent durable receipt. */
    operationId: "declared-node-correction",
    /** Correction approval follows the original occurrence. */
    occurredAtEpochMs: time2,
    /** Replace only this original metadata assertion. */
    correctsEventId: first.event.eventId,
    /** Record the actual metadata correction. */
    reason: "Correct the node category.",
    /** The explicitly selected node must remain authoritative inside replacement planning. */
    replaceWith: (plans) => plans.placementNodeMetadata({
      occurredAtEpochMs: time0, nodeId: "declared-node", placementNode: replacementNode,
    }),
  });
  expect(corrected.event.correctionReplacement?.placementNodeDefinitions)
    .toEqual([{ nodeId: "declared-node", category: "cupboard", acceptsPlacement: true }]);
  expect((await inventory.read.placementNode("declared-node"))?.definition.category).toBe("cupboard");
  expect(await inventory.read.placementNode("application-replacement")).toBeUndefined();
});

/** Lot metadata uses separately commanded item and lot identities on both current routes. */
it.each([false, true])("keeps explicit lot metadata identities with incidental application fields (canonical=%s)", async (canonical) => {
  const item = defineScalarInventoryItem({ itemId: "declared-item", revisionId: "declared-item-v1", axisId: "pieces", unit: "piece" });
  const other = defineScalarInventoryItem({ itemId: "application-item", revisionId: "application-item-v1", axisId: "pieces", unit: "piece" });
  const backing = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({
    /** Use either supported publication route without changing the metadata request. */
    storage: canonical ? canonicalForwardingStorage(backing) : backing,
    /** Both identities exist, so an unintended override is observable rather than a missing-catalogue failure. */
    catalog: defineInventoryCatalog({ itemRevisions: [item, other],
      activeItemRevisionIds: { "declared-item": item.revisionId, "application-item": other.revisionId } }),
    /** Keep authority time fixed beyond both assertions. */
    clock: clockAt(time3),
  });
  /** Ordinary immutable application metadata can include its own identifiers. */
  const applicationLot = { expiresAtEpochMs: time3 + 1, itemId: other.itemId, lotId: "application-lot" };
  const command = {
    /** One stable identity freezes the declared lot meaning. */
    operationId: "declared-lot-metadata",
    /** The lot assertion precedes its correction. */
    occurredAtEpochMs: time0,
    /** Explicit product identity owns this lot definition. */
    itemId: item.itemId,
    /** Explicit batch identity owns this lot definition. */
    lotId: "declared-lot",
    /** Extra application identifiers do not replace the separately supplied identities. */
    lot: applicationLot,
  };
  const first = await inventory.lots.define(command);
  expect(first.event.lotDefinitions).toEqual([{ itemId: item.itemId, lotId: "declared-lot", expiresAtEpochMs: time3 + 1 }]);
  const head = backing.readSegmentedStockHead();
  expect(await inventory.lots.define({ ...command, lot: { expiresAtEpochMs: time3 + 1 } }))
    .toEqual({ ...first, replayed: true });
  await expect(inventory.lots.define({ ...command, lotId: "changed-lot" })).rejects.toThrow("changed intent");
  expect(backing.readSegmentedStockHead()).toEqual(head);

  /** Replacement planning shares the lot builder and must retain its explicit identities too. */
  const replacementLot = { expiresAtEpochMs: time3 + 2, itemId: other.itemId, lotId: "application-replacement" };
  const corrected = await inventory.stock.correct({
    /** Keep correction retry identity separate from the original definition. */
    operationId: "declared-lot-correction",
    /** Approval follows the original lot assertion. */
    occurredAtEpochMs: time2,
    /** Correct only the declared original lot. */
    correctsEventId: first.event.eventId,
    /** Record the actual authored change. */
    reason: "Correct the lot expiry.",
    /** The replacement's explicit item and lot own its durable definition. */
    replaceWith: (plans) => plans.lotMetadata({
      occurredAtEpochMs: time0, itemId: item.itemId, lotId: "declared-lot", lot: replacementLot,
    }),
  });
  expect(corrected.event.correctionReplacement?.lotDefinitions)
    .toEqual([{ itemId: item.itemId, lotId: "declared-lot", expiresAtEpochMs: time3 + 2 }]);
});

/** A topology command's node and destination metadata cannot redirect its exact edge endpoints. */
it.each([false, true])("keeps explicit topology identities with incidental application fields (canonical=%s)", async (canonical) => {
  const backing = createInMemoryInventoryDurableStorage();
  const inventory = createInventoryOnce({
    /** Preserve the same public topology command across supported storage routes. */
    storage: canonical ? canonicalForwardingStorage(backing) : backing,
    /** Use the ordinary catalogue while authoring new generic nodes. */
    catalog: createTabletCatalog(),
    /** Keep the exact retained receipt deterministic. */
    clock: clockAt(time3),
  });
  /** These immutable metadata variables are structurally assignable without a cast. */
  const node = { category: "tray", acceptsPlacement: true, nodeId: "application-tray" };
  const destination = { category: "shelf", acceptsPlacement: true, nodeId: "application-shelf" };
  const command = {
    /** Retry identity freezes both explicit topology endpoints. */
    operationId: "declared-topology",
    /** The move and its definitions are one current physical fact. */
    occurredAtEpochMs: time0,
    /** This explicit node must receive the authored tray metadata. */
    nodeId: "declared-tray",
    /** This explicit parent must receive the authored shelf metadata. */
    into: "declared-shelf",
    /** Include new source metadata as part of this supported move. */
    node,
    /** Include new destination metadata as part of the same fact. */
    destination,
  };
  const first = await inventory.placement.move(command);
  expect(first.event.placementNodeDefinitions).toEqual([
    { nodeId: "declared-shelf", category: "shelf", acceptsPlacement: true },
    { nodeId: "declared-tray", category: "tray", acceptsPlacement: true },
  ]);
  expect(first.event.placementChanges).toEqual([{ nodeId: "declared-tray", toParentNodeId: "declared-shelf" }]);
  expect(await inventory.read.placementParent("declared-tray")).toBe("declared-shelf");
  expect(await inventory.read.placementNode("application-tray")).toBeUndefined();
  expect(await inventory.read.placementNode("application-shelf")).toBeUndefined();
  const head = backing.readSegmentedStockHead();
  expect(await inventory.placement.move({ ...command,
    node: { category: "tray", acceptsPlacement: true }, destination: { category: "shelf", acceptsPlacement: true },
  })).toEqual({ ...first, replayed: true });
  await expect(inventory.placement.move({ ...command, into: "changed-shelf" })).rejects.toThrow("changed intent");
  expect(backing.readSegmentedStockHead()).toEqual(head);
});

it.each([false, true])("resumes an extension after an identical revision repeat is removed (canonical=%s)", async (canonical) => {
  const item = defineScalarInventoryItem({
    itemId: "repeated-intent", revisionId: "repeated-intent-v1", axisId: "pieces", unit: "piece",
  });
  /** Stop once after the real adapter freezes the plan, before it publishes any world change. */
  let interrupted = false;
  const operationId = "repeated-intent-extension";
  const backing = createInMemoryInventoryDurableStorage({ failpoint: (point) => {
    if (!interrupted && point.operationId === operationId &&
        point.stage === InventoryStorageWriteStage.Begin && point.timing === "after") {
      interrupted = true;
      throw new Error("Interrupted repeated catalogue declaration.");
    }
  } });
  const storage = canonical ? canonicalForwardingStorage(backing) : backing;
  const inventory = createInventoryOnce({ storage, clock: clockAt(time3) });
  const command = { operationId, occurredAtEpochMs: time0,
    extension: { itemRevisions: [item, item], activeItemRevisionIds: { [item.itemId]: item.revisionId } } };
  const before = backing.readSegmentedStockHead();
  await expect(inventory.catalog.extend(command)).rejects.toThrow("Interrupted repeated catalogue declaration.");
  const applying = await backing.readOperation(operationId);
  expect(applying?.state).toBe(InventoryDurableOperationState.Applying);
  expect(backing.readSegmentedStockHead()).toEqual(before);
  /** Equal definitions are admission no-ops; changing their multiplicity must preserve the frozen operation. */
  const replayed = await inventory.catalog.extend({ ...command,
    extension: { ...command.extension, itemRevisions: [item] } });
  expect(replayed.replayed).toBe(true);
  expect((await inventory.catalog.activeItem(item.itemId)).revisionId).toBe(item.revisionId);
  const completed = await backing.readOperation(operationId);
  expect(completed?.state).toBe(InventoryDurableOperationState.Completed);
  const completedHead = backing.readSegmentedStockHead();
  /** A conflicting definition with the same revision identity remains a different authored intent. */
  await expect(inventory.catalog.extend({ ...command,
    extension: { ...command.extension, itemRevisions: [item, { ...item, metadata: { meaning: "changed" } }] } }))
    .rejects.toThrow("changed intent");
  expect(await backing.readOperation(operationId)).toEqual(completed);
  expect(backing.readSegmentedStockHead()).toEqual(completedHead);
});
