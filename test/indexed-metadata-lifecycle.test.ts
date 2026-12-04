import { inventoryOutgoingGenealogyEventKey } from "../src/event-query.js";
import { inventoryTraceabilityRelationIdentity } from "../src/traceability.js";
import { describe, expect, it, vi } from "vitest";
import {
  createInventoryOnce, defineScalarInventoryItem, InventoryDeficitPolicy, InventoryEventKind,
  InventoryTraceabilityNodeKind, InventoryTraceabilityRelationAction,
  InventoryTraceabilityRelationKind, publishInventoryCatalogIfChanged, stockAmount,
} from "../src/index.js";
import {
  createInMemoryInventoryDurableStorage, InventoryDurableOperationState, InventoryStorageWriteStage,
  repairInventoryDurableOperations, type InventoryDurableStorage,
} from "../src/storage-api.js";
import { createInventoryCorrectionEvent } from "../src/corrections.js";
import { commitInventoryOperation } from "../src/coordinator.js";
import { inventoryEventIntentFingerprint } from "../src/events.js";
import { canonicalForwardingStorage, clockAt, createTabletCatalog, createTestInventory, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

/** Publish the same metadata lifecycle through a real native or canonical adapter. */
async function publishMetadataLifecycle(storage: InventoryDurableStorage) {
  const catalog = createTabletCatalog();
  const clock = clockAt();
  const configured = createInventoryOnce({ storage, catalog, clock });
  const addedItem = defineScalarInventoryItem({ itemId: "item-b", revisionId: "item-b-v1", axisId: "pieces", unit: "piece" });
  await configured.catalog.extend({
    operationId: "metadata-item", occurredAtEpochMs: time0,
    extension: { itemRevisions: [addedItem], activeItemRevisionIds: { "item-b": addedItem.revisionId } },
  });
  const lot = { manufacturedAtEpochMs: time0, expiresAtEpochMs: time3, metadata: { supplier: "source", certificate: "cert-1" } };
  const command = { operationId: "metadata-lot", occurredAtEpochMs: time1, itemId: "item-b", lotId: "SHARED-LOT", lot, sourceReference: "delivery-1" };
  // The configured catalogue predates item-b; admission must use the accepted publication.
  const defined = await configured.lots.define(command);
  expect(defined.event).toMatchObject({ kind: InventoryEventKind.LotMetadata, stockEffects: [], sourceReference: "delivery-1" });
  expect(defined.event.lotDefinitions).toEqual([{ itemId: "item-b", lotId: "SHARED-LOT", ...lot }]);
  const fresh = createInventoryOnce({ storage, clock });
  await fresh.lots.define({ ...command, operationId: "metadata-lot-repeat", occurredAtEpochMs: time2 });
  expect(await fresh.read.lot("item-b", "SHARED-LOT")).toMatchObject({
    definition: { itemId: "item-b", lotId: "SHARED-LOT", ...lot }, rootEventId: defined.event.eventId,
  });
  await expect(fresh.lots.define({
    ...command, operationId: "metadata-lot-invalid", lot: { manufacturedAtEpochMs: time1, expiresAtEpochMs: time1 },
  })).rejects.toThrow("expiry must be after");
  expect(await storage.readOperation("metadata-lot-invalid")).toBeUndefined();

  const from = { kind: InventoryTraceabilityNodeKind.Lot, itemId: "item-a", id: "SHARED-LOT" };
  const other = { kind: InventoryTraceabilityNodeKind.Lot, itemId: "item-b", id: "SHARED-LOT" };
  const to = { kind: InventoryTraceabilityNodeKind.External, id: "certificate-1" };
  const associated = await fresh.traceability.associate({ operationId: "metadata-associate", occurredAtEpochMs: time1, from, to });
  expect(associated.event.stockEffects).toEqual([]);
  expect(associated.event.traceabilityChanges).toEqual([{ action: InventoryTraceabilityRelationAction.Add, kind: InventoryTraceabilityRelationKind.Association, from, to }]);
  const otherAssociation = await fresh.traceability.associate({ operationId: "metadata-associate-other", occurredAtEpochMs: time1, from: other, to });
  await expect(fresh.traceability.associate({ operationId: "metadata-duplicate", occurredAtEpochMs: time2, from, to })).rejects.toThrow("already exists");
  expect(await storage.readOperation("metadata-duplicate")).toBeUndefined();
  const removed = await fresh.traceability.disassociate({ operationId: "metadata-disassociate", occurredAtEpochMs: time2, from, to });
  expect(removed.event.stockEffects).toEqual([]);
  expect(removed.event.traceabilityChanges).toEqual([{ action: InventoryTraceabilityRelationAction.Remove, kind: InventoryTraceabilityRelationKind.Association, from, to }]);
  await expect(fresh.traceability.disassociate({ operationId: "metadata-missing", occurredAtEpochMs: time3, from, to })).rejects.toThrow("does not exist");
  expect(await storage.readOperation("metadata-missing")).toBeUndefined();
  expect(await fresh.read.positions({ itemId: "item-b" })).toEqual([]);
  return {
    /** Retained lot-definition event and receipt. */
    defined,
    /** Original association for the first item-qualified lot. */
    associated,
    /** Independent association whose endpoint spelling belongs to the second item. */
    otherAssociation,
    /** Removal of the first association only. */
    removed,
    /** Removed item-qualified endpoint, retained for direct indexed publication observations. */
    from,
    /** Surviving item-qualified lot endpoint. */
    other,
    /** Shared external certificate endpoint. */
    to,
  };
}

describe("indexed metadata lifecycle", () => {

  it("routes journal-owned lot omission through canonical metadata publication before native reads", async () => {
    /** The native journal may be ahead of its materialized world after standalone metadata. */
    const native = createInMemoryInventoryDurableStorage();
    /** Build the same real prefix through the canonical adapter for correction planning. */
    const canonical = createInMemoryInventoryDurableStorage();
    /** Both adapters use identical immutable item definitions and durable record time. */
    const catalog = createTabletCatalog();
    const clock = clockAt();
    const nativeInventory = createTestInventory(native, catalog, clock);
    const canonicalInventory = createTestInventory(canonicalForwardingStorage(canonical), catalog, clock);
    /** This zero-stock definition remains in the native metadata overlay before omission. */
    const definition = {
      operationId: "journal-owned-lot", occurredAtEpochMs: time1,
      itemId: "item-a", lotId: "OMITTED", lot: { expiresAtEpochMs: time3 },
    };
    const original = await nativeInventory.lots.define(definition);
    expect(await canonicalInventory.lots.define(definition)).toEqual(original);
    /** The canonical planner derives a valid omission from the same retained event prefix. */
    const before = await canonical.readWorld();
    const omission = createInventoryCorrectionEvent({
      catalog, projection: before.projection, operationId: "omit-journal-owned-lot",
      occurredAtEpochMs: time2, correctsEventId: original.event.eventId,
      reason: "This standalone lot declaration did not occur.",
    });
    /** Use the complete immutable event as the low-level operation's exact intent. */
    const intentFingerprint = inventoryEventIntentFingerprint(omission);
    const head = native.readSegmentedStockHead();
    const retainedLot = native.readSegmentedLotDefinition({ itemId: "item-a", lotId: "OMITTED" });
    expect(retainedLot?.rootEventId).toBe(original.event.eventId);
    /** Eligibility must consult the retained journal without materializing native state first. */
    const world = vi.spyOn(native, "readWorld").mockRejectedValue(new Error("Native correction eligibility read the world."));
    try {
      expect(await native.commitSegmentedStockEvent({
        catalogRoot: head.catalogRoot, operationId: omission.operationId, intentFingerprint,
        recordedAtEpochMs: time3, expectedWorldRevision: head.worldRevision,
        expectedRecordSequence: head.recordSequence, deficitPolicy: InventoryDeficitPolicy.Record,
        event: omission,
      })).toBeUndefined();
      expect(native.readSegmentedStockHead()).toEqual(head);
      expect(native.readSegmentedLotDefinition({ itemId: "item-a", lotId: "OMITTED" })).toEqual(retainedLot);
      expect(await native.readOperation(omission.operationId)).toBeUndefined();
      expect(world).not.toHaveBeenCalled();
    } finally {
      world.mockRestore();
    }
    /** The existing canonical owner removes the master before returning successful publication. */
    const result = await commitInventoryOperation({
      catalog, storage: native, operationId: omission.operationId, intentFingerprint, clock,
      deficitPolicy: InventoryDeficitPolicy.Record,
      /** Reuse the valid frozen correction without revising its assertion. */
      plan: () => ({ event: omission }),
    });
    expect(result.event).toMatchObject(omission);
    expect(result.receipt.worldRevision).toBe(head.worldRevision + 1);
    expect(native.readSegmentedLotDefinition({ itemId: "item-a", lotId: "OMITTED" })).toBeUndefined();
    expect(native.listSegmentedLots("item-a")).toEqual([]);
    expect((await native.readOperation(omission.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
  });

  it.each([
    ["lot", false], ["lot", true], ["placement", false], ["placement", true],
  ] as const)("corrects published %s metadata through a storage-only facade (incidental identities=%s)", async (kind, incidental) => {
    const storage = createInMemoryInventoryDurableStorage();
    const clock = clockAt();
    await publishInventoryCatalogIfChanged({ storage, catalog: createTabletCatalog(), clock, operationId: "correction-catalog", occurredAtEpochMs: time0 });
    const inventory = createInventoryOnce({ storage, clock });
    if (kind === "lot") {
      /** Both item identities exist so a misplaced assertion is observable without a catalogue rejection. */
      const otherItem = defineScalarInventoryItem({ itemId: "item-b", revisionId: "item-b-v1", axisId: "pieces", unit: "piece" });
      await inventory.catalog.extend({
        /** Retain the unrelated item's normal public catalogue declaration. */
        operationId: "correction-other-item",
        /** Both items exist before the original lot assertion. */
        occurredAtEpochMs: time0,
        /** The incidental application identity names a valid separate item. */
        extension: { itemRevisions: [otherItem], activeItemRevisionIds: { "item-b": otherItem.revisionId } },
      });
      const root = await inventory.lots.define({
        operationId: "original-lot", occurredAtEpochMs: time1, itemId: "item-a", lotId: "LOT",
        lot: { expiresAtEpochMs: time3, metadata: { supplier: "original" } },
      });
      /** The ordinary metadata control changes only the authored expiry and supplier facts. */
      const correctedLot = {
        /** Correct the original expiry without changing the selected lot. */
        expiresAtEpochMs: time3 + 1,
        /** Corrected supplier evidence. */
        metadata: { supplier: "corrected" },
      };
      /** This unchanged structural variable carries incidental identities outside the metadata contract. */
      const applicationLot = { ...correctedLot, itemId: "item-b", lotId: "APPLICATION-LOT" };
      /** Correct the retained lot assertion without supplying a separate catalogue snapshot. */
      const command = {
        /** Stable identity for this correction and all exact retries. */
        operationId: "correct-lot",
        /** Correction follows the original assertion in real time. */
        occurredAtEpochMs: time2,
        /** Stable item owning the retained lot. */
        itemId: "item-a",
        /** Exact lot whose original assertion is replaced. */
        lotId: "LOT",
        /** Required operator explanation for the metadata correction. */
        reason: "Correct the supplier and expiry.",
        /** Both ordinary and structural metadata variables describe the same supported correction. */
        lot: incidental ? applicationLot : correctedLot,
      };
      const result = await inventory.lots.correct(command);
      expect(result.event.kind).toBe(InventoryEventKind.Correction);
      expect(result.event.correction?.correctsEventId).toBe(root.event.eventId);
      const expectedDefinition = { ...correctedLot, itemId: "item-a", lotId: "LOT" };
      expect(result.event.correctionReplacement?.lotDefinitions).toEqual([expectedDefinition]);
      expect(await inventory.read.lot("item-a", "LOT")).toEqual({
        rootEventId: root.event.eventId, assertedByEventId: result.event.eventId, definition: expectedDefinition,
      });
      expect(await inventory.read.lot("item-b", "APPLICATION-LOT")).toBeUndefined();
      expect((await storage.readOperation(command.operationId))?.receipt).toEqual(result.receipt);
      const head = storage.readSegmentedStockHead();
      const fresh = createInventoryOnce({ storage, clock });
      expect(await fresh.lots.correct(command)).toEqual({ ...result, replayed: true });
      expect(await fresh.lots.correct({ ...command, lot: correctedLot })).toEqual({ ...result, replayed: true });
      await expect(fresh.lots.correct({ ...command, reason: "A different correction." })).rejects.toThrow("changed intent");
      expect(storage.readSegmentedStockHead()).toEqual(head);
    } else {
      const root = await inventory.placement.define({
        operationId: "original-node", occurredAtEpochMs: time1, nodeId: "ROOM",
        placementNode: { category: "room", acceptsPlacement: true, metadata: { label: "original" } },
      });
      /** The ordinary control preserves placement policy and corrects its application label. */
      const correctedNode = {
        /** The node remains a room. */
        category: "room",
        /** The room continues accepting physical placement. */
        acceptsPlacement: true,
        /** Corrected application label. */
        metadata: { label: "corrected" },
      };
      /** An ordinary immutable application variable may carry its own unrelated identifier. */
      const applicationNode = { ...correctedNode, nodeId: "APPLICATION-NODE" };
      /** Correct the original placement definition using the same accepted-world owner. */
      const command = {
        /** Stable identity for this correction and all exact retries. */
        operationId: "correct-node",
        /** Correction follows the original assertion in real time. */
        occurredAtEpochMs: time2,
        /** Exact placement node whose retained assertion changes. */
        nodeId: "ROOM",
        /** Required operator explanation for the metadata correction. */
        reason: "Correct the room label.",
        /** Incidental application identity cannot select a different correction target. */
        placementNode: incidental ? applicationNode : correctedNode,
      };
      const result = await inventory.placement.correct(command);
      expect(result.event.kind).toBe(InventoryEventKind.Correction);
      expect(result.event.correction?.correctsEventId).toBe(root.event.eventId);
      const expectedDefinition = { ...correctedNode, nodeId: "ROOM" };
      expect(result.event.correctionReplacement?.placementNodeDefinitions).toEqual([expectedDefinition]);
      expect(await inventory.read.placementNode("ROOM")).toEqual({
        rootEventId: root.event.eventId, assertedByEventId: result.event.eventId, definition: expectedDefinition,
      });
      expect(await inventory.read.placementNode("APPLICATION-NODE")).toBeUndefined();
      expect((await storage.readOperation(command.operationId))?.receipt).toEqual(result.receipt);
      const head = storage.readSegmentedStockHead();
      const fresh = createInventoryOnce({ storage, clock });
      expect(await fresh.placement.correct(command)).toEqual({ ...result, replayed: true });
      expect(await fresh.placement.correct({ ...command, placementNode: correctedNode })).toEqual({ ...result, replayed: true });
      await expect(fresh.placement.correct({ ...command, reason: "A different correction." })).rejects.toThrow("changed intent");
      expect(storage.readSegmentedStockHead()).toEqual(head);
    }
  });

  it("publishes zero-stock lot and exact relation changes with canonical equivalence and no world reads", async () => {
    const native = createInMemoryInventoryDurableStorage();
    const canonical = createInMemoryInventoryDurableStorage();
    const canonicalStorage = canonicalForwardingStorage(canonical);
    // Complete catalogue administration is setup; ordinary metadata work remains trapped below.
    for (const storage of [native, canonicalStorage]) {
      await publishInventoryCatalogIfChanged({ storage, catalog: createTabletCatalog(), clock: clockAt(), operationId: "metadata-catalog", occurredAtEpochMs: time0 });
    }
    const world = vi.spyOn(native, "readWorld").mockRejectedValue(new Error("Metadata command read the complete world."));
    const result = await publishMetadataLifecycle(native);
    const canonicalResult = await publishMetadataLifecycle(canonicalStorage);
    expect(result).toEqual(canonicalResult);
    expect(native.readSegmentedStockHead()).toMatchObject({ worldRevision: 7, recordSequence: 7 });
    expect(world).not.toHaveBeenCalled();
    // Observe the published index before complete journal materialization can reconstruct these rows.
    expect(native["segmentedTraceabilityRelation"](inventoryTraceabilityRelationIdentity(
      InventoryTraceabilityRelationKind.Association, result.from, result.to,
    ))).toBeUndefined();
    expect(native["segmentedTraceabilityRelation"](inventoryTraceabilityRelationIdentity(
      InventoryTraceabilityRelationKind.Association, result.other, result.to,
    ))).toEqual({
      kind: InventoryTraceabilityRelationKind.Association, from: result.other, to: result.to,
      createdByEventId: result.otherAssociation.event.eventId,
    });
    world.mockRestore();
    const finalWorld = await native.readWorld();
    expect(finalWorld).toEqual(await canonical.readWorld());
    expect(finalWorld.projection.positions).toEqual({});
    expect(Object.values(finalWorld.projection.traceability.relations)).toEqual([{
      kind: InventoryTraceabilityRelationKind.Association, from: result.other, to: result.to,
      createdByEventId: result.otherAssociation.event.eventId,
    }]);
  });

  it("replays authored lot and relation intent before later catalogue heads or time", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const clock = { /** Count reads of record time after the retained commands are complete. */ nowEpochMs: vi.fn(() => time3) };
    await publishInventoryCatalogIfChanged({ storage, catalog: createTabletCatalog(), clock, operationId: "retry-catalog", occurredAtEpochMs: time0 });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Metadata retry read the complete world."));
    const inventory = createInventoryOnce({ storage, clock });
    const lotCommand = {
      operationId: "retry-lot", occurredAtEpochMs: time1, itemId: "item-a", lotId: "LOT",
      lot: { expiresAtEpochMs: time3, metadata: { supplier: "source", certificate: "cert-1" } },
      metadata: { author: "operator", source: "delivery" },
    };
    const lot = await inventory.lots.define(lotCommand);
    const relationCommand = {
      operationId: "retry-associate", occurredAtEpochMs: time1,
      from: { kind: InventoryTraceabilityNodeKind.Lot, itemId: "item-a", id: "LOT" },
      to: { kind: InventoryTraceabilityNodeKind.External, id: "certificate-1" },
    };
    const association = await inventory.traceability.associate(relationCommand);
    const removalCommand = { ...relationCommand, operationId: "retry-disassociate", occurredAtEpochMs: time2 };
    const removal = await inventory.traceability.disassociate(removalCommand);
    const newer = defineScalarInventoryItem({ itemId: "item-a", revisionId: "item-a-v3", axisId: "pieces", unit: "box" });
    await inventory.catalog.extend({ operationId: "retry-newer-catalog", occurredAtEpochMs: time2,
      extension: { itemRevisions: [newer], activeItemRevisionIds: { "item-a": newer.revisionId } } });
    const fresh = createInventoryOnce({ storage, clock });
    const head = vi.spyOn(storage, "readSegmentedStockHead").mockImplementation(() => { throw new Error("Metadata retry read a mutable head."); });
    clock.nowEpochMs.mockClear();
    expect(await fresh.lots.define({ ...lotCommand,
      lot: { metadata: { certificate: "cert-1", supplier: "source" }, expiresAtEpochMs: time3 },
      metadata: { source: "delivery", author: "operator" },
    })).toEqual({ ...lot, replayed: true });
    expect(await fresh.traceability.associate(relationCommand)).toEqual({ ...association, replayed: true });
    expect(await fresh.traceability.disassociate(removalCommand)).toEqual({ ...removal, replayed: true });
    await expect(fresh.lots.define({ ...lotCommand, lot: { ...lotCommand.lot, expiresAtEpochMs: time3 + 1 } })).rejects.toThrow("changed intent");
    await expect(fresh.traceability.associate({ ...relationCommand, to: { ...relationCommand.to, id: "other-certificate" } })).rejects.toThrow("changed intent");
    await expect(fresh.traceability.disassociate(relationCommand)).rejects.toThrow("changed intent");
    expect(head).not.toHaveBeenCalled();
    expect(clock.nowEpochMs).not.toHaveBeenCalled();
    expect(world).not.toHaveBeenCalled();
  });

  it("repairs an unpublished standalone lot without exposing its metadata early", async () => {
    /** Inject one loss before publication, then allow generic recovery to complete. */
    let interrupted = false;
    const storage = createInMemoryInventoryDurableStorage({
      /** Stop once immediately before publishing the lot and its receipt. */
      failpoint: (point) => {
        if (!interrupted && point.operationId === "lot-interrupted" && point.stage === InventoryStorageWriteStage.PublishWorld && point.timing === "before") {
          interrupted = true;
          throw new Error("Interrupted standalone lot.");
        }
      },
    });
    const clock = clockAt();
    await publishInventoryCatalogIfChanged({ storage, catalog: createTabletCatalog(), clock, operationId: "lot-repair-catalog", occurredAtEpochMs: time0 });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Lot repair read the complete world."));
    const before = storage.readSegmentedStockHead();
    const inventory = createInventoryOnce({ storage, clock });
    const command = { operationId: "lot-interrupted", occurredAtEpochMs: time1, itemId: "item-a", lotId: "LOT", lot: { manufacturedAtEpochMs: time0, expiresAtEpochMs: time3 } };
    await expect(inventory.lots.define(command)).rejects.toThrow("Interrupted standalone lot.");
    const frozen = await storage.readOperation(command.operationId);
    expect(frozen?.event?.stockEffects).toEqual([]);
    expect(storage.readSegmentedStockHead()).toEqual(before);
    expect(storage.readSegmentedLotDefinition({ itemId: "item-a", lotId: "LOT" })).toBeUndefined();
    await repairInventoryDurableOperations({ storage });
    expect((await storage.readOperation(command.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
    expect(storage.readSegmentedLotDefinition({ itemId: "item-a", lotId: "LOT" })).toMatchObject({
      definition: { itemId: "item-a", lotId: "LOT", ...command.lot },
      rootEventId: frozen?.event?.eventId,
    });
    const repairedHead = storage.readSegmentedStockHead();
    expect(repairedHead).toMatchObject({ worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
    const repaired = await createInventoryOnce({ storage, clock }).lots.define(command);
    expect(storage.readSegmentedStockHead()).toEqual(repairedHead);
    expect(repaired.replayed).toBe(true);
    expect(repaired.event).toEqual(frozen?.event);
    expect(repaired.receipt).toEqual(frozen?.receipt);
    expect(storage.readSegmentedStockHead()).toMatchObject({ worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
    expect(await inventory.read.lot("item-a", "LOT")).toMatchObject({ definition: { itemId: "item-a", lotId: "LOT", ...command.lot }, rootEventId: repaired.event.eventId });
    expect(await inventory.read.positions({ itemId: "item-a" })).toEqual([]);
    expect(world).not.toHaveBeenCalled();
  });

  it("repairs a published association removal without applying the relation twice", async () => {
    /** Lose one post-publication response while leaving recovery free to compact the durable row. */
    let interrupted = false;
    const storage = createInMemoryInventoryDurableStorage({
      /** Stop after the relation removal and its receipt become visible together. */
      failpoint: (point) => {
        if (!interrupted && point.operationId === "relation-interrupted" && point.stage === InventoryStorageWriteStage.PublishWorld && point.timing === "after") {
          interrupted = true;
          throw new Error("Interrupted association removal.");
        }
      },
    });
    const clock = clockAt();
    await publishInventoryCatalogIfChanged({ storage, catalog: createTabletCatalog(), clock, operationId: "relation-repair-catalog", occurredAtEpochMs: time0 });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Relation repair read the complete world."));
    const inventory = createInventoryOnce({ storage, clock });
    const endpoints = { from: { kind: InventoryTraceabilityNodeKind.Serial, id: "DEVICE" }, to: { kind: InventoryTraceabilityNodeKind.PlacementNode, id: "HOLDER" } };
    const associated = await inventory.traceability.associate({ ...endpoints, operationId: "relation-original", occurredAtEpochMs: time1 });
    const relationIdentity = inventoryTraceabilityRelationIdentity(
      InventoryTraceabilityRelationKind.Association, endpoints.from, endpoints.to,
    );
    expect(storage["segmentedTraceabilityRelation"](relationIdentity)).toEqual({
      ...endpoints, kind: InventoryTraceabilityRelationKind.Association, createdByEventId: associated.event.eventId,
    });
    const before = storage.readSegmentedStockHead();
    const command = { ...endpoints, operationId: "relation-interrupted", occurredAtEpochMs: time2 };
    await expect(inventory.traceability.disassociate(command)).rejects.toThrow("Interrupted association removal.");
    const frozen = await storage.readOperation(command.operationId);
    expect(frozen?.state).toBe(InventoryDurableOperationState.Applying);
    expect(frozen?.event?.stockEffects).toEqual([]);
    const published = storage.readSegmentedStockHead();
    expect(published).toMatchObject({ worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
    // Read the current indexed relation before recovery can conceal an incomplete publication.
    expect(storage["segmentedTraceabilityRelation"](relationIdentity)).toBeUndefined();
    await repairInventoryDurableOperations({ storage });
    expect((await storage.readOperation(command.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
    const fresh = createInventoryOnce({ storage, clock });
    const repaired = await fresh.traceability.disassociate(command);
    expect(repaired.replayed).toBe(true);
    expect(repaired.event).toEqual(frozen?.event);
    expect(repaired.receipt).toEqual(frozen?.receipt);
    expect(storage.readSegmentedStockHead()).toEqual(published);
    const returned = await fresh.traceability.associate({ ...endpoints, operationId: "relation-return", occurredAtEpochMs: time3 });
    expect(world).not.toHaveBeenCalled();
    world.mockRestore();
    const finalWorld = await storage.readWorld();
    expect(finalWorld.projection.positions).toEqual({});
    expect(Object.values(finalWorld.projection.traceability.relations)).toEqual([{
      ...endpoints, kind: InventoryTraceabilityRelationKind.Association, createdByEventId: returned.event.eventId,
    }]);
    expect(Object.values(finalWorld.projection.events)).toHaveLength(4);
  });

  it.each([false, true])("retains eventless catalogue publication, exact retries and changed-intent rejection (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const catalog = createTabletCatalog();
    await publishInventoryCatalogIfChanged({ storage, catalog, clock: clockAt(), operationId: "identity-catalog", occurredAtEpochMs: time0 });
    const inventory = createTestInventory(storage, catalog);
    const before = backing.readSegmentedStockHead();
    const declaration = { occurredAtEpochMs: time1, extension: { activeItemRevisionIds: { "item-a": "item-a-v2" } } };
    const command = { ...declaration, operationId: "identity-no-op" };
    const first = await inventory.catalog.extend(command);
    expect(first).toMatchObject({ published: false, replayed: false });
    expect(first.event).toBeUndefined();
    expect(backing.readSegmentedStockHead()).toEqual({ ...before, worldRevision: before.worldRevision + 1 });
    const published = backing.readSegmentedStockHead();
    expect(await inventory.catalog.extend(command)).toEqual({ ...first, replayed: true });
    await expect(inventory.catalog.extend({ ...command, metadata: { changed: true } })).rejects.toThrow("changed intent");
    expect(backing.readSegmentedStockHead()).toEqual(published);
  });

  it("reads only item-qualified outgoing genealogy while unrelated endpoint history grows", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const catalog = createTabletCatalog();
    await publishInventoryCatalogIfChanged({ storage, catalog, clock: clockAt(), operationId: "outgoing-catalog", occurredAtEpochMs: time0 });
    const inventory = createTestInventory(storage, catalog);
    const otherItem = defineScalarInventoryItem({ itemId: "item-b", revisionId: "item-b-v1", axisId: "pieces", unit: "piece" });
    await inventory.catalog.extend({ operationId: "outgoing-other-item", occurredAtEpochMs: time0,
      extension: { itemRevisions: [otherItem], activeItemRevisionIds: { "item-b": otherItem.revisionId } } });
    /** Actual transformations retain the same lot spelling in two distinct item namespaces. */
    const line = (lotId: string, itemId = "item-a") => ({
      position: { itemId, lotId, placementNodeId: "store" },
      itemRevisionId: itemId === "item-a" ? "item-a-v2" : "item-b-v1",
      amount: stockAmount("1", "piece"),
      traceabilityNode: { kind: InventoryTraceabilityNodeKind.Lot, itemId, id: lotId },
    });
    await inventory.stock.receiveMany({ operationId: "outgoing-stock", occurredAtEpochMs: time0,
      lines: [line("A"), line("B"), line("X"), line("B", "item-b")].map(({ position, amount }) => ({ to: position, amount })) });
    const relevant = await inventory.stock.transform({ operationId: "outgoing-b-to-c", occurredAtEpochMs: time1,
      consume: [line("B")], produce: [line("C")] });
    await inventory.stock.transform({ operationId: "outgoing-x-to-b", occurredAtEpochMs: time1,
      consume: [line("X")], produce: [line("B")] });
    await inventory.stock.transform({ operationId: "outgoing-other-b-to-c", occurredAtEpochMs: time1,
      consume: [line("B", "item-b")], produce: [line("C", "item-b")] });
    for (let index = 0; index < 4; index += 1) {
      await inventory.traceability.associate({ operationId: "outgoing-association-" + index, occurredAtEpochMs: time1,
        from: line("B").traceabilityNode, to: { kind: InventoryTraceabilityNodeKind.External, id: "certificate-" + index } });
    }
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Outgoing genealogy read the complete world."));
    /** Count retained records actually returned, independently of the resource key spelling. */
    const loadedEventIds: string[] = [];
    const query = storage.queryInventoryEventsByResourceKeys.bind(storage);
    vi.spyOn(storage, "queryInventoryEventsByResourceKeys").mockImplementation(async (input) => {
      const page = await query(input);
      for (const event of page.events) loadedEventIds.push(event.eventId);
      return page;
    });
    const added = await inventory.stock.transform({ operationId: "outgoing-a-to-b", occurredAtEpochMs: time2,
      consume: [line("A")], produce: [line("B")] });
    expect(loadedEventIds).toEqual([relevant.event.eventId]);
    loadedEventIds.length = 0;
    const head = storage.readSegmentedStockHead();
    await expect(inventory.stock.transform({ operationId: "outgoing-cycle", occurredAtEpochMs: time3,
      consume: [line("C")], produce: [line("A")] })).rejects.toThrow(/cycl/i);
    expect(loadedEventIds).toEqual([added.event.eventId, relevant.event.eventId]);
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(await storage.readOperation("outgoing-cycle")).toBeUndefined();
    expect(world).not.toHaveBeenCalled();
  });

  it.each(["correction", "omission"])("retains outgoing genealogy historical fallback after %s", async (kind) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    /** One actual transformation supplies the retained genealogy and stock history. */
    const line = (lotId: string) => ({
      position: loosePosition("store", { lotId }), itemRevisionId: "item-a-v2", amount: stockAmount("1", "piece"),
      traceabilityNode: { kind: InventoryTraceabilityNodeKind.Lot, itemId: "item-a", id: lotId },
    });
    await inventory.stock.receive({ operationId: "genealogy-history-source", occurredAtEpochMs: time0,
      to: line("A").position, amount: line("A").amount });
    const original = kind === "correction"
      ? await inventory.stock.transform({ operationId: "genealogy-history-root", occurredAtEpochMs: time1,
        consume: [line("A")], produce: [line("B")] })
      : await inventory.stock.recordHistorical({ operationId: "genealogy-history-root", occurredAtEpochMs: time2,
        reason: "Retain the earlier transformation.", assertions: [{ assertionId: "genealogy-history-assertion",
          assert: (plans) => plans.transform({ occurredAtEpochMs: time1, consume: [line("A")], produce: [line("B")] }) }] });
    expect(Object.values((await storage.readWorld()).projection.traceability.relations)[0]?.createdByEventId).toBe(original.event.eventId);
    const removed = kind === "correction"
      ? await inventory.stock.correct({ operationId: "genealogy-history-remove", occurredAtEpochMs: time2,
        correctsEventId: original.event.eventId, reason: "The transformation did not occur.", replaceWith: (plans) => plans.omit() })
      : await inventory.stock.recordHistorical({ operationId: "genealogy-history-remove", occurredAtEpochMs: time2,
        reason: "The transformation did not occur.", assertions: [], omittedAssertionIds: ["genealogy-history-assertion"] });
    expect(removed.event.traceabilityChanges).toEqual([{
      action: InventoryTraceabilityRelationAction.Invalidate, kind: InventoryTraceabilityRelationKind.Genealogy,
      from: line("A").traceabilityNode, to: line("B").traceabilityNode,
      invalidatesCreatedByEventId: original.event.eventId,
    }]);
    const history = await storage.queryInventoryEventsByResourceKeys({
      resourceKeys: [inventoryOutgoingGenealogyEventKey(line("A").traceabilityNode)], limit: 10,
    });
    expect(history.events.map((event) => event.eventId)).toEqual([original.event.eventId, removed.event.eventId]);
    expect(history.events[0]).toEqual(original.event);
    await inventory.stock.receive({ operationId: "genealogy-history-new-source", occurredAtEpochMs: time2 + 1,
      to: line("B").position, amount: line("B").amount });
    /** The exact reverse operation distinguishes historical publication from setup and later reads. */
    const operationId = "genealogy-history-reverse";
    const world = vi.spyOn(storage, "readWorld");
    /** A stable historical-scope decline must reach a successful canonical Begin. */
    const canonicalBegin = vi.spyOn(storage, "begin");
    /** Observe the native response without replacing its real historical admission checks. */
    const nativePublication = vi.spyOn(storage, "commitSegmentedStockEvent");
    try {
      const result = await inventory.stock.transform({
        /** Retain the identity used to match both publisher observations. */
        operationId,
        /** The reverse relation follows the retained historical removal. */
        occurredAtEpochMs: time3,
        /** Spend the fresh B stock rather than the removed historical output. */
        consume: [line("B")],
        /** Publish the only effective genealogy relation from B to A. */
        produce: [line("A")],
      });
      const acceptedIndex = canonicalBegin.mock.calls.findIndex(
        /** Select this reverse operation's actual Begin result. */
        ([input]) => input.operationId === operationId,
      );
      const accepted = canonicalBegin.mock.results[acceptedIndex];
      expect(accepted?.type).toBe("return");
      if (accepted?.type !== "return") throw new Error("Expected canonical historical genealogy admission.");
      expect(await accepted.value).toMatchObject({
        /** The historical fallback creates the original reverse-operation plan. */
        created: true,
        /** The accepted operation must be this exact public transformation. */
        operation: {
          /** Match the command's durable identity. */
          operationId,
        },
      });
      for (const [index, [input]] of nativePublication.mock.calls.entries()) {
        if (input.operationId !== operationId) continue;
        const attempted = nativePublication.mock.results[index];
        expect(attempted?.type).toBe("return");
        if (attempted?.type === "return") expect(await attempted.value).toBeUndefined();
      }
      expect(world).toHaveBeenCalled();
      expect(result.event.traceabilityChanges).toEqual([{
        /** The new effective edge replaces no other surviving relation. */
        action: InventoryTraceabilityRelationAction.Add,
        /** Preserve the public transformation's genealogy semantics. */
        kind: InventoryTraceabilityRelationKind.Genealogy,
        /** Start at the independently received source lot. */
        from: line("B").traceabilityNode,
        /** Finish at the public transformation's output lot. */
        to: line("A").traceabilityNode,
      }]);
      expect(Object.values((await storage.readWorld()).projection.traceability.relations)).toEqual([{
        /** Only the newly accepted genealogy relation survives historical replay. */
        kind: InventoryTraceabilityRelationKind.Genealogy,
        /** The fresh source lot owns the beginning of this effective edge. */
        from: line("B").traceabilityNode,
        /** The reverse transformation created this output lot. */
        to: line("A").traceabilityNode,
        /** Retain the exact accepted transformation event as the relation's author. */
        createdByEventId: result.event.eventId,
      }]);
    } finally {
      nativePublication.mockRestore();
      canonicalBegin.mockRestore();
      world.mockRestore();
    }
  });
});
