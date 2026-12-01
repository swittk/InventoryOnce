import { describe, expect, it, vi } from "vitest";
import {
  createInventoryOnce, defineScalarInventoryItem, InventoryEventKind,
  InventoryTraceabilityNodeKind, InventoryTraceabilityRelationAction,
  InventoryTraceabilityRelationKind, publishInventoryCatalogIfChanged,
} from "../src/index.js";
import {
  createInMemoryInventoryDurableStorage, InventoryStorageWriteStage,
  repairInventoryDurableOperations, type InventoryDurableStorage,
} from "../src/storage-api.js";
import { canonicalForwardingStorage, clockAt, createTabletCatalog, time0, time1, time2, time3 } from "./test-fixtures.js";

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
  return { defined, associated, otherAssociation, removed, other, to };
}

describe("indexed metadata lifecycle", () => {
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
    const repaired = await createInventoryOnce({ storage, clock }).lots.define(command);
    expect(repaired.replayed).toBe(true);
    expect(repaired.event).toEqual(frozen?.event);
    expect(repaired.receipt).toEqual(frozen?.receipt);
    expect(storage.readSegmentedStockHead()).toMatchObject({ worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
    expect(await inventory.read.lot("item-a", "LOT")).toMatchObject({ definition: { itemId: "item-a", lotId: "LOT", ...command.lot }, rootEventId: repaired.event.eventId });
    expect(await inventory.read.positions({ itemId: "item-a" })).toEqual([]);
    expect(world).not.toHaveBeenCalled();
  });

  it("repairs a published association removal without applying the relation twice", async () => {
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
    await inventory.traceability.associate({ ...endpoints, operationId: "relation-original", occurredAtEpochMs: time1 });
    const before = storage.readSegmentedStockHead();
    const command = { ...endpoints, operationId: "relation-interrupted", occurredAtEpochMs: time2 };
    await expect(inventory.traceability.disassociate(command)).rejects.toThrow("Interrupted association removal.");
    const frozen = await storage.readOperation(command.operationId);
    expect(frozen?.event?.stockEffects).toEqual([]);
    const published = storage.readSegmentedStockHead();
    expect(published).toMatchObject({ worldRevision: before.worldRevision + 1, recordSequence: before.recordSequence + 1 });
    await repairInventoryDurableOperations({ storage });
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
});
