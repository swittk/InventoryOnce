import { describe, expect, it, vi } from "vitest";
import {
  InventoryCountStatus,
  InventoryDeficitPolicy,
  InventoryEventKind,
  InventoryTransferStatus,
  InventoryStockWhereaboutsState,
  createInventoryOnce,
  defineScalarInventoryItem,
  extendInventoryCatalog,
  parseQuantity,
  scalarInventoryMeasurements,
  stockAmount,
  type InventoryOnceHistoricalRepairInput,
} from "../src/index.js";
import { inventorySerialIdentity, inventoryEventIntentFingerprint, createInventoryPlacementNodeMetadataEvent, createInventoryTransferPrepareEvent, createInventoryTransferDispatchEvent, createInventoryTransferReceiveEvent, createInventoryTransferReleaseEvent } from "../src/kernel.js";
import type { InventoryCommittedEvent, InventoryEventDraft } from "../src/events.js";
import * as scopedEmbodiment from "../src/scoped-embodiment.js";
import type { InventoryStockPosition } from "../src/model.js";
import { InventoryDurableOperationState } from "../src/storage.js";
import { createInMemoryInventoryDurableStorage, type InMemoryInventoryDurableStorage, InMemoryInventorySegmentedPlacementStore, InventoryStorageWriteStage, repairInventoryDurableOperations } from "../src/storage-api.js";
import { canonicalForwardingStorage, clockAt, createTabletCatalog, createTestInventory, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

describe("indexed embodied resource lifecycle", () => {

  it("indexes exact omitted retirement evidence once for a public carrier restoration", async () => {
    /** A separate item may legally own the same serial text without sharing retirement authority. */
    const otherItem = defineScalarInventoryItem({
      /** Independent serial namespace for the untouched retirement control. */
      itemId: "item-b",
      /** Exact revision retained by its real receipt. */
      revisionId: "item-b-v1",
      /** Same physical scalar unit as the ordinary carrier fixture. */
      unit: "piece",
      /** The scalar stock axis remains explicit. */
      axisId: "pieces",
    });
    const catalog = extendInventoryCatalog({
      /** Retain the ordinary public item and packaging definitions. */
      catalog: createTabletCatalog(),
      /** Add only the separate namespace control. */
      itemRevisions: [otherItem],
      /** Activate the new item's exact revision. */
      activeItemRevisionIds: { "item-b": otherItem.revisionId },
    });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog);
    /** Twelve ordinary carriers make repeated evidence scans visible without a timing threshold. */
    const carriers = Array.from({ length: 12 }, (_, index) => ({
      /** Every restored carrier belongs to the original item namespace. */
      itemId: "item-a",
      /** Physical serial retained by receipt, metadata and retirement. */
      serialId: "OMISSION-" + index,
      /** Independent placement master for this resource. */
      nodeId: "OMISSION-NODE-" + index,
      /** The precise historical assertion that must be omitted to restore it. */
      assertionId: "omission-scrap-" + index,
    }));
    /** This retained retirement is not authorized by omissions from the other item's namespace. */
    const other = {
      /** Separate item with the same serial text as the first carrier. */
      itemId: "item-b",
      /** Deliberately equal serial text must not collapse item-qualified identities. */
      serialId: "OMISSION-0",
      /** Distinct metadata master remains retired throughout restoration. */
      nodeId: "OMISSION-OTHER",
      /** This exact retirement assertion is never omitted. */
      assertionId: "omission-other-scrap",
    };
    const allCarriers = [...carriers, other];
    await inventory.stock.receiveMany({
      /** Establish every genuine serialized resource before defining its node. */
      operationId: "omission-carriers-receive", occurredAtEpochMs: time0,
      /** One exact positive piece per physical serial. */
      lines: allCarriers.map(({ itemId, serialId }) => ({
        /** Public receipt position retains the serial's item namespace. */
        to: { itemId, serialId, placementNodeId: "store" },
        /** Serialized resources remain indivisible one-piece stock. */
        amount: stockAmount("1", "piece"),
      })),
    });
    for (const { itemId, serialId, nodeId } of allCarriers) {
      await inventory.placement.define({
        /** Each ordinary metadata event owns one immutable node master. */
        operationId: "define-" + nodeId, occurredAtEpochMs: time1, nodeId,
        /** Bind only the already-live item-qualified resource. */
        placementNode: { category: "cart", acceptsPlacement: true, embodiedBy: { itemId, serialId } },
      });
    }
    const originalRows = await inventory.read.positions({ itemId: "item-a" });
    const originalNodes = await Promise.all(carriers.map(({ nodeId }) => inventory.read.placementNode(nodeId)));
    const retired = await inventory.stock.recordHistorical({
      /** One earlier envelope genuinely retires every selected carrier. */
      operationId: "omission-carriers-scrap", occurredAtEpochMs: time3,
      /** Preserve the real late-recorded historical explanation. */
      reason: "Record the previously reported destruction of these empty carriers.",
      /** Use ordinary scrap planners, rather than hand-authored retirement evidence. */
      assertions: allCarriers.map(({ itemId, serialId, assertionId }): InventoryOnceHistoricalRepairInput["assertions"][number] => ({
        /** Exact identity later selected by the omission-only repair. */
        assertionId,
        /** Author the same supported physical scrap for every resource. */
        assert: (plans) => plans.scrap({
          /** All scraps follow the public definitions at the same valid physical cut. */
          occurredAtEpochMs: time2,
          /** Select the exact item-qualified resource. */
          from: { itemId, serialId, placementNodeId: "store" },
          /** Retire the complete serialized resource. */
          amount: stockAmount("1", "piece"),
          /** Retain an ordinary reason in the historical assertion. */
          reason: "Reported carrier destruction.",
        }),
      })),
    });
    expect(retired.event.historicalRepair?.embodimentRetirements).toHaveLength(allCarriers.length);
    for (const { nodeId } of allCarriers) {
      expect((await inventory.read.placementNode(nodeId))?.retiredByEventId).toBe(retired.event.eventId);
    }
    const otherRetiredNode = await inventory.read.placementNode(other.nodeId);
    /** Observe only the real shared authority while preserving all immutable event values. */
    const restore = scopedEmbodiment.restoreAuthorizedInventoryPlacementEmbodiments;
    /** Per-attempt omission iteration counts avoid conflating separate legitimate planning cuts. */
    const omissionReads: number[] = [];
    /** Per-attempt selected-envelope retirement element reads expose repeated linear searches. */
    const retirementReads: number[] = [];
    /** Selected retirement envelope reads must also be shared by carriers in one attempt. */
    const envelopeReads: number[] = [];
    const observation = vi.spyOn(scopedEmbodiment, "restoreAuthorizedInventoryPlacementEmbodiments").mockImplementation((input) => {
      const historical = input.event.historicalRepair;
      if (historical?.omittedAssertionIds?.length !== carriers.length) return restore(input);
      let omissions = 0;
      let retirements = 0;
      let envelopes = 0;
      /** The proxy observes numeric slots on this immutable input; it changes no value or global behavior. */
      const observedOmissions = new Proxy(historical.omittedAssertionIds, {
        /** Count actual iteration of this repair's omission identities. */
        get: (target, property, receiver) => {
          if (typeof property === "string" && /^(0|[1-9]\d*)$/.test(property)) omissions += 1;
          return Reflect.get(target, property, receiver);
        },
      });
      /** Reuse observer wrappers for the same retained envelope without hiding owner read attempts. */
      const observedEnvelopes = new Map<string, InventoryCommittedEvent | undefined>();
      const result = restore({
        ...input,
        /** Only the read observer differs from the actual admitted event. */
        event: { ...input.event, historicalRepair: { ...historical, omittedAssertionIds: observedOmissions } },
        /** Preserve exact retained values while measuring the selected evidence scans. */
        retainedEvent: (eventId) => {
          envelopes += 1;
          if (observedEnvelopes.has(eventId)) return observedEnvelopes.get(eventId);
          const retained = input.retainedEvent(eventId);
          const history = retained?.historicalRepair;
          const evidence = history?.embodimentRetirements;
          if (retained === undefined || history === undefined || evidence === undefined) {
            observedEnvelopes.set(eventId, retained);
            return retained;
          }
          const observed = {
            ...retained,
            /** Exact immutable retirement facts are observed without changing their order or content. */
            historicalRepair: {
              ...history,
              /** Every selected retirement element read is counted on the original array. */
              embodimentRetirements: new Proxy(evidence, {
                /** Numeric array reads expose repeated searches of the same envelope. */
                get: (target, property, receiver) => {
                  if (typeof property === "string" && /^(0|[1-9]\d*)$/.test(property)) retirements += 1;
                  return Reflect.get(target, property, receiver);
                },
              }),
            },
          };
          observedEnvelopes.set(eventId, observed);
          return observed;
        },
      });
      omissionReads.push(omissions);
      retirementReads.push(retirements);
      envelopeReads.push(envelopes);
      return result;
    });
    try {
      const restored = await inventory.stock.recordHistorical({
        /** An omission-only repair restores only the explicitly selected original item namespace. */
        operationId: "omission-carriers-restore", occurredAtEpochMs: time3,
        /** Inspection corrects the exact earlier assertions, without new stock declarations. */
        reason: "These original-item carriers were not destroyed.",
        /** No replacement assertion is needed for a pure omission. */
        assertions: [],
        /** The other item's same-text serial retirement is intentionally retained. */
        omittedAssertionIds: carriers.map(({ assertionId }) => assertionId),
      });
      expect(await inventory.read.positions({ itemId: "item-a" })).toEqual(originalRows);
      for (const [index, { nodeId }] of carriers.entries()) {
        expect(await inventory.read.placementNode(nodeId)).toEqual({
          ...originalNodes[index], assertedByEventId: restored.event.eventId,
        });
      }
      expect(await inventory.read.placementNode(other.nodeId)).toEqual(otherRetiredNode);
      expect(await inventory.read.positions({ itemId: other.itemId })).toEqual([]);
      const beforeInvalidRevival = storage.readSegmentedStockHead();
      await expect(inventory.stock.receive({
        /** A fresh receipt cannot use another serial's omission authority. */
        operationId: "omission-other-invalid-revival", occurredAtEpochMs: time3,
        /** Select the same-text serial in the separate still-retired namespace. */
        to: { itemId: other.itemId, serialId: other.serialId, placementNodeId: "store" },
        /** Ordinary stock is still unable to bypass retired metadata. */
        amount: stockAmount("1", "piece"),
      })).rejects.toThrow("cannot become current stock again");
      expect(storage.readSegmentedStockHead()).toEqual(beforeInvalidRevival);
      expect(await storage.readOperation("omission-other-invalid-revival")).toBeUndefined();
      expect(omissionReads.length).toBeGreaterThan(0);
      expect(Math.max(...omissionReads)).toBeGreaterThan(0);
      expect(Math.max(...retirementReads)).toBeGreaterThan(0);
      console.log("public omission restoration probes", { omissionReads, retirementReads, envelopeReads });
      expect(Math.max(...omissionReads)).toBeLessThanOrEqual(carriers.length);
      expect(Math.max(...retirementReads)).toBeLessThanOrEqual(allCarriers.length);
      expect(Math.max(...envelopeReads)).toBeLessThanOrEqual(1);
    } finally {
      observation.mockRestore();
    }
  });


  /** Loose stock needs its direct acceptance policy without any placement-path traversal. */
  it("keeps loose lot receipt ancestry work independent of destination depth", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    for (let depth = 1; depth <= 8; depth += 1) {
      await inventory.placement.move({
        /** Give each existing topology edge its own durable operation. */
        operationId: "receipt-path-" + depth,
        /** Seed all ancestors before the tested receipt. */
        occurredAtEpochMs: time0,
        /** The final bin is eight edges below the root. */
        nodeId: "receipt-node-" + depth,
        /** Each bin has one direct ancestor from the prior depth. */
        into: "receipt-node-" + (depth - 1),
      });
    }
    await inventory.placement.define({
      /** Keep a real non-accepting destination as the admission control. */
      operationId: "receipt-blocked-node",
      /** Establish the acceptance policy before receiving stock. */
      occurredAtEpochMs: time0,
      /** Exact prohibited destination. */
      nodeId: "receipt-blocked",
      /** Ordinary stock still obeys direct node metadata. */
      placementNode: {
        /** Reject stock without requiring any topology traversal. */
        acceptsPlacement: false,
      },
    });
    /** Observe the real placement store boundary used by native embodiment planning. */
    const parents = vi.spyOn(InMemoryInventorySegmentedPlacementStore.prototype, "parentNodeId");
    /** A scoped lot receipt must stay on the indexed native path. */
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Loose lot receipt read the world."));
    try {
      const receipt = await inventory.stock.receive({
        /** Retain this physical receipt for exact replay. */
        operationId: "deep-loose-lot-receipt",
        /** The receipt follows the topology setup. */
        occurredAtEpochMs: time1,
        /** Loose stock changes no embodied node or placement edge. */
        to: loosePosition("receipt-node-8", { lotId: "deep-lot" }),
        /** The complete published stock is exactly two pieces. */
        amount: stockAmount("2", "piece"),
        /** A real lot declaration selects native metadata/stock publication. */
        lot: {
          /** Preserve this lot's exact expiry independently of placement depth. */
          expiresAtEpochMs: time3,
        },
      });
      expect(receipt.event.lotDefinitions).toEqual([{
        /** Retain the public item's exact lot namespace. */
        itemId: "item-a",
        /** The newly declared physical lot survives publication. */
        lotId: "deep-lot",
        /** The declared expiry is not changed by stock placement. */
        expiresAtEpochMs: time3,
      }]);
      expect(parents).not.toHaveBeenCalled();
      const publishedHead = storage.readSegmentedStockHead();
      await expect(inventory.stock.receive({
        /** Rejected placement must not leave a durable operation. */
        operationId: "blocked-loose-lot-receipt",
        /** Keep the rejection at the same valid physical cut. */
        occurredAtEpochMs: time1,
        /** This direct node is explicitly non-accepting. */
        to: loosePosition("receipt-blocked", { lotId: "blocked-lot" }),
        /** Positive physical stock requires acceptance. */
        amount: stockAmount("1", "piece"),
        /** Exercise the same native lot-publication route. */
        lot: {
          /** Lot metadata cannot bypass the placement policy. */
          expiresAtEpochMs: time3,
        },
      })).rejects.toThrow("does not accept stock");
      expect(await storage.readOperation("blocked-loose-lot-receipt")).toBeUndefined();
      expect(storage.readSegmentedStockHead()).toEqual(publishedHead);
      expect(storage.readSegmentedLotDefinition({ itemId: "item-a", lotId: "blocked-lot" })).toBeUndefined();
      expect(world).not.toHaveBeenCalled();
    } finally {
      parents.mockRestore();
      world.mockRestore();
    }
    expect(await inventory.read.positions({ itemId: "item-a" })).toEqual([{
      /** The receipt has one complete current stock position at the selected deep bin. */
      key: { ...loosePosition("receipt-node-8", { lotId: "deep-lot" }), itemRevisionId: "item-a-v2" },
      /** Metadata planning preserves the exact received quantity. */
      measurements: scalarInventoryMeasurements("pieces", parseQuantity("2", "piece")),
    }]);
  });

  it.each([false, true].flatMap(
    /** Corrected replay distinguishes a live replacement, a later depletion, and a never-live serial. */
    (canonical) => [
      { canonical, depleted: false, neverLive: false },
      { canonical, depleted: true, neverLive: false },
      { canonical, depleted: false, neverLive: true },
    ],
  ))("preserves replayed resource lifetimes for replacement embodiments (canonical=$canonical, depleted=$depleted, neverLive=$neverLive)", async ({ canonical, depleted, neverLive }) => {
    /** Keep exact native observations available in both public storage modes. */
    const backing = createInMemoryInventoryDurableStorage();
    /** Forwarding selects canonical publication without changing public commands. */
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    /** All assertions use the supported placement correction facade. */
    const inventory = createTestInventory(storage);
    await inventory.stock.receiveMany({
      operationId: "original-carrier-receipt", occurredAtEpochMs: time0,
      lines: [
        { to: loosePosition("store", { serialId: "ORIGINAL" }), amount: stockAmount("1", "piece") },
        ...(neverLive ? [] : [
          { to: loosePosition("replacement-store", { serialId: "REPLACEMENT" }), amount: stockAmount("1", "piece") },
        ]),
      ],
    });
    /** The immutable original definition owns this node across later corrections. */
    const defined = await inventory.placement.define({
      operationId: "original-carrier-definition", occurredAtEpochMs: time0 + 1, nodeId: "CARRIER",
      placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "ORIGINAL" } },
    });
    if (depleted) {
      await inventory.stock.issue({
        operationId: "deplete-unbound-replacement", occurredAtEpochMs: time1,
        from: loosePosition("replacement-store", { serialId: "REPLACEMENT" }), amount: stockAmount("1", "piece"),
      });
    }
    /** Rejection must preserve the captured revision and complete published node/stock. */
    const before = backing.readSegmentedStockHead();
    const beforeNode = await inventory.read.placementNode("CARRIER");
    const beforeRows = await inventory.read.positions({ itemId: "item-a" });
    /** The same replacement is legal only if its resource existed at the original definition cut. */
    const correction = {
      operationId: "replace-carrier-serial", occurredAtEpochMs: time2, nodeId: "CARRIER",
      placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "REPLACEMENT" } },
      reason: "The physical carrier serial was recorded incorrectly.",
    };
    if (neverLive) {
      await expect(inventory.placement.correct(correction)).rejects.toThrow("cannot be embodied without one live serialized resource");
      expect(backing.readSegmentedStockHead()).toEqual(before);
      expect(await backing.readOperation(correction.operationId)).toBeUndefined();
      expect(await inventory.read.placementNode("CARRIER")).toEqual(beforeNode);
      expect(await inventory.read.positions({ itemId: "item-a" })).toEqual(beforeRows);
      expect(await backing.readSegmentedEmbodimentNodeId({ itemId: "item-a", serialId: "ORIGINAL" })).toBe("CARRIER");
      expect(await backing.readSegmentedEmbodimentNodeId({ itemId: "item-a", serialId: "REPLACEMENT" })).toBeUndefined();
      return;
    }

    /** Corrected history attaches the replacement while live, then honors any retained depletion. */
    const replaced = await inventory.placement.correct(correction);
    expect(replaced.replayed).toBe(false);
    expect(replaced.event.stockEffects).toEqual([]);
    expect(await inventory.read.positions({ itemId: "item-a" })).toEqual(beforeRows);
    expect(await inventory.read.placementNode("CARRIER")).toEqual({
      rootEventId: defined.event.eventId, assertedByEventId: replaced.event.eventId,
      definition: { nodeId: "CARRIER", acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId: "REPLACEMENT" } },
      ...(depleted ? { retiredByEventId: replaced.event.eventId } : {}),
    });
    expect(await inventory.read.placementAncestry("CARRIER"))
      .toEqual(depleted ? ["CARRIER"] : ["CARRIER", "replacement-store"]);
    expect(await backing.readSegmentedEmbodimentNodeId({ itemId: "item-a", serialId: "ORIGINAL" })).toBeUndefined();
    expect(await backing.readSegmentedEmbodimentNodeId({ itemId: "item-a", serialId: "REPLACEMENT" })).toBe("CARRIER");
    expect((await backing.readOperation(correction.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
    /** An exact retry returns the frozen receipt without another revision or journal record. */
    const accepted = backing.readSegmentedStockHead();
    expect(await inventory.placement.correct(correction)).toEqual({ ...replaced, replayed: true });
    expect(backing.readSegmentedStockHead()).toEqual(accepted);
    if (depleted) return;

    /** Ordinary depletion of the same established serial still retires its empty node. */
    const retired = await inventory.stock.issue({
      operationId: "retire-replacement-carrier", occurredAtEpochMs: time3,
      from: loosePosition("replacement-store", { serialId: "REPLACEMENT" }), amount: stockAmount("1", "piece"),
    });
    expect((await inventory.read.placementNode("CARRIER"))?.retiredByEventId).toBe(retired.event.eventId);
    expect(await inventory.read.placementAncestry("CARRIER")).toEqual(["CARRIER"]);
    expect(await backing.readSegmentedEmbodimentNodeId({ itemId: "item-a", serialId: "REPLACEMENT" })).toBe("CARRIER");
    expect(await inventory.read.positions({ itemId: "item-a", serialIds: ["REPLACEMENT"] })).toEqual([]);
    expect((await inventory.read.positions({ itemId: "item-a", serialIds: ["ORIGINAL"] }))[0]?.measurements.primary.quantity)
      .toEqual(parseQuantity("1", "piece"));
  });

  it("declares, moves and retires empty carriers without losing their retained metadata or reserved binding", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    /** Both ordinary terminal verbs share the same retained embodiment lifecycle. */
    const carriers = [
      {
        /** Physical serialized resource whose stock carries the first node. */
        serialId: "ISSUE-CARRIER",
        /** Placement node embodied by that resource. */
        nodeId: "ISSUE-NODE",
        /** Ordinary terminal verb used to retire this empty carrier. */
        disposition: "issue",
      },
      {
        /** Distinct physical resource used for the scrap lifecycle. */
        serialId: "SCRAP-CARRIER",
        /** Placement node embodied by the second resource. */
        nodeId: "SCRAP-NODE",
        /** Exercise destruction as the other supported terminal verb. */
        disposition: "scrap",
      },
    ] as const;
    await inventory.stock.receiveMany({
      operationId: "receive-carriers", occurredAtEpochMs: time0,
      lines: carriers.map(
        /** Supply each declared node with one actual live serialized resource. */
        ({ serialId }) => ({ to: loosePosition("store", { serialId }), amount: stockAmount("1", "piece") }),
      ),
    });
    /** Metadata ownership remains with the original ordinary definition after movement and retirement. */
    const definitionEventByNode = new Map<string, string>();
    /** Each terminal stock event retires its corresponding empty node. */
    const retirementEventByNode = new Map<string, string>();
    const worldRead = vi.spyOn(storage, "readWorld").mockImplementation(async () => {
      throw new Error("Embodiment lifecycle requested the whole world.");
    });
    try {
      for (const { serialId, nodeId, disposition } of carriers) {
        const metadata = { assetTag: serialId };
        const declaration = {
          operationId: "define-" + nodeId, occurredAtEpochMs: time1, nodeId,
          placementNode: { category: "cart", acceptsPlacement: true, metadata, embodiedBy: { itemId: "item-a", serialId } },
        };
        const defined = await inventory.placement.define(declaration);
        definitionEventByNode.set(nodeId, defined.event.eventId);
        expect(await inventory.placement.define(declaration)).toEqual({ ...defined, replayed: true });
        expect(await inventory.read.placementNode(nodeId)).toMatchObject({
          definition: { nodeId, category: "cart", acceptsPlacement: true, metadata, embodiedBy: { itemId: "item-a", serialId } },
          rootEventId: defined.event.eventId, assertedByEventId: defined.event.eventId,
        });
        expect(await inventory.read.placementAncestry(nodeId)).toEqual([nodeId, "store"]);
        const movement = {
          operationId: "move-" + nodeId, occurredAtEpochMs: time2, nodeId, into: "room", expectedParent: "store",
        };
        const moved = await inventory.placement.move(movement);
        expect(await inventory.placement.move(movement)).toEqual({ ...moved, replayed: true });
        expect(await inventory.read.placementAncestry(nodeId)).toEqual([nodeId, "room"]);
        expect((await inventory.read.positions({ itemId: "item-a", serialIds: [serialId] }))[0]?.key.placementNodeId).toBe("room");
        const terminal = {
          operationId: "retire-" + nodeId, occurredAtEpochMs: time3,
          from: loosePosition("room", { serialId }), amount: stockAmount("1", "piece"), reason: "Retire an empty carrier.",
        };
        const retired = disposition === "issue"
          ? await inventory.stock.issue(terminal)
          : await inventory.stock.scrap(terminal);
        retirementEventByNode.set(nodeId, retired.event.eventId);
        /** Inspect actual indexed lifetime and binding before replay or canonical materialization. */
        expect(await storage.readSegmentedPlacementNode(nodeId)).toEqual({
          definition: { nodeId, category: "cart", acceptsPlacement: true, metadata, embodiedBy: { itemId: "item-a", serialId } },
          rootEventId: defined.event.eventId, assertedByEventId: defined.event.eventId,
          retiredByEventId: retired.event.eventId,
        });
        expect(await storage.readSegmentedEmbodimentNodeId({ itemId: "item-a", serialId })).toBe(nodeId);
        const retainedHead = await storage.readSegmentedStockHead();
        const replay = disposition === "issue"
          ? await inventory.stock.issue(terminal)
          : await inventory.stock.scrap(terminal);
        expect(replay).toEqual({ ...retired, replayed: true });
        expect(await storage.readSegmentedStockHead()).toEqual(retainedHead);
        expect(await inventory.read.positions({ itemId: "item-a", serialIds: [serialId] })).toEqual([]);
        expect(await inventory.read.placementAncestry(nodeId)).toEqual([nodeId]);
      }
      expect(worldRead).not.toHaveBeenCalled();
    } finally {
      worldRead.mockRestore();
    }
    // Materialize final truth only after the native-operation trap has been restored.
    const world = await storage.readWorld();
    for (const { serialId, nodeId } of carriers) {
      const identity = inventorySerialIdentity("item-a", serialId);
      expect(world.projection.placementNodes[nodeId]).toMatchObject({
        definition: { nodeId, category: "cart", acceptsPlacement: true, metadata: { assetTag: serialId }, embodiedBy: { itemId: "item-a", serialId } },
        rootEventId: definitionEventByNode.get(nodeId), assertedByEventId: definitionEventByNode.get(nodeId),
        retiredByEventId: retirementEventByNode.get(nodeId),
      });
      expect(world.projection.placementNodeIdByEmbodiedSerialIdentity[identity]).toBe(nodeId);
      expect(world.projection.positivePositionIdBySerialIdentity[identity]).toBeUndefined();
      expect(world.projection.placement.relationByNodeId[nodeId]).toBeUndefined();
    }
  });

  it.each([false, true].flatMap(
    /** Both current adapter routes must retain whether metadata was actually authored. */
    (canonical) => ["node", "destination"].flatMap(
      /** The moved node and its destination own independent assertions. */
      (field) => [false, true].map(
        /** Check omitted-to-empty and empty-to-omitted retries. */
        (present) => ({
          /** Current indexed adapter or supported canonical forwarder. */
          canonical,
          /** Select one of the two independent metadata assertions. */
          field,
          /** Whether the first public command authored an empty assertion. */
          present,
        }),
      ),
    ),
  ))("freezes empty placement metadata presence on retry (canonical=$canonical, field=$field, present=$present)", async ({ canonical, field, present }) => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
    /** Keep the physical movement identical while varying only assertion presence. */
    const movement = {
      /** Both commands use this retained operation identity. */
      operationId: "empty-placement-assertion",
      /** A genuine public parent change from the initial unplaced node. */
      occurredAtEpochMs: time1,
      /** Generic topology needs no serialized stock setup. */
      nodeId: "ASSERTED-NODE",
      /** The destination can also carry an empty metadata assertion. */
      into: "ASSERTED-DESTINATION",
    };
    /** An empty object still authors an assertion for exactly one selected node. */
    const assertion = field === "node"
      ? {
        /** Assert the moved node's default metadata. */
        node: {},
      }
      : {
        /** Assert the destination's default metadata. */
        destination: {},
      };
    const command = present ? { ...movement, ...assertion } : movement;
    const moved = await inventory.placement.move(command);
    const selectedNode = field === "node" ? movement.nodeId : movement.into;
    expect(moved.event.placementNodeDefinitions?.map(({ nodeId }) => nodeId) ?? []).toEqual(present ? [selectedNode] : []);
    const beforeHead = storage.readSegmentedStockHead();
    expect(await inventory.placement.move(command)).toEqual({ ...moved, replayed: true });
    await expect(inventory.placement.move(present ? movement : { ...movement, ...assertion })).rejects.toThrow("changed intent");
    expect(storage.readSegmentedStockHead()).toEqual(beforeHead);
    expect(await storage.readPlacementSegment().parentNodeId(movement.nodeId)).toBe(movement.into);
  });

  it.each([false, true])("shares metadata-bearing placement, unplacement and replay semantics (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonical ? canonicalForwardingStorage(backing) : backing;
    const setup = createTestInventory(storage);
    await setup.stock.receive({
      operationId: "selected-carrier-receive", occurredAtEpochMs: time0,
      to: loosePosition("store", { serialId: "SELECTED-CARRIER" }), amount: stockAmount("1", "piece"),
    });
    const defined = await setup.placement.define({
      operationId: "selected-carrier-define", occurredAtEpochMs: time0, nodeId: "SELECTED-NODE",
      placementNode: { category: "cart", acceptsPlacement: true, metadata: { assetTag: "original" },
        embodiedBy: { itemId: "item-a", serialId: "SELECTED-CARRIER" } },
    });
    await setup.stock.receive({
      operationId: "selected-cargo-receive", occurredAtEpochMs: time0,
      to: loosePosition("SELECTED-NODE"), amount: stockAmount("2", "piece"),
    });
    /** Ordinary callers can reopen from published keyed definitions without a configured catalogue. */
    const inventory = createInventoryOnce({ storage, clock: clockAt(time3) });
    const worldRead = canonical ? undefined : vi.spyOn(backing, "readWorld").mockImplementation(async () => {
      throw new Error("Selected placement requested the whole world.");
    });
    const metadataList = canonical ? undefined : vi.spyOn(backing, "listSegmentedPlacementNodes").mockImplementation(() => {
      throw new Error("Selected placement requested unrelated node metadata.");
    });
    /** Keep non-child methods bound to the currently published placement segment. */
    const realPlacementRead = backing.readPlacementSegment.bind(backing);
    const childRead = vi.fn(() => {
      throw new Error("Live carrier movement enumerated its cargo or siblings.");
    });
    /** Resolve the latest published segment on every access while guarding child enumeration. */
    const placementRead = canonical ? undefined : vi.spyOn(backing, "readPlacementSegment").mockImplementation(() => ({
      ...realPlacementRead(),
      /** Native carrier movement must still avoid enumerating cargo and siblings. */
      childNodeIds: childRead,
    }));
    try {
      const command = {
        operationId: "selected-carrier-move", occurredAtEpochMs: time1,
        nodeId: "SELECTED-NODE", into: "room", expectedParent: "store",
        node: { category: "cart", acceptsPlacement: true, metadata: { assetTag: "original" } },
        destination: { category: "room", acceptsPlacement: true, metadata: { label: "Destination" } },
      };
      const moved = await inventory.placement.move(command);
      expect(moved.event.kind).toBe(InventoryEventKind.Transfer);
      expect(await inventory.read.placementAncestry("SELECTED-NODE")).toEqual(["SELECTED-NODE", "room"]);
      expect(await backing.readPlacementSegment().parentNodeId("SELECTED-NODE")).toBe("room");
      expect(await inventory.read.placementNode("SELECTED-NODE")).toMatchObject({
        definition: { metadata: { assetTag: "original" }, embodiedBy: { itemId: "item-a", serialId: "SELECTED-CARRIER" } },
        rootEventId: defined.event.eventId, assertedByEventId: defined.event.eventId,
      });
      expect(await inventory.read.placementNode("room")).toMatchObject({
        definition: { category: "room", metadata: { label: "Destination" } },
        rootEventId: moved.event.eventId,
      });
      const publishedHead = await backing.readSegmentedStockHead();
      expect(await inventory.placement.move(command)).toEqual({ ...moved, replayed: true });
      await expect(inventory.placement.move({
        ...command, node: { ...command.node, metadata: { assetTag: "changed retry" } },
      })).rejects.toThrow("changed intent");
      expect(await backing.readSegmentedStockHead()).toEqual(publishedHead);
      await expect(inventory.placement.move({
        ...command, operationId: "selected-carrier-redefine", expectedParent: "room", into: "other",
        node: { ...command.node, metadata: { assetTag: "different assertion" } },
      })).rejects.toThrow("already has different metadata");
      expect(await backing.readSegmentedStockHead()).toEqual(publishedHead);

      const unplaced = await inventory.placement.unplace({
        operationId: "selected-carrier-unplace", occurredAtEpochMs: time2,
        nodeId: "SELECTED-NODE", expectedParent: "room",
        node: { category: "cart", acceptsPlacement: true, metadata: { assetTag: "original" } },
      });
      expect(unplaced.event.kind).toBe(InventoryEventKind.Reclassification);
      expect(await inventory.read.placementAncestry("SELECTED-NODE")).toEqual(["SELECTED-NODE"]);
      expect(await backing.readPositionSegment().positivePositionBySerial("item-a", "SELECTED-CARRIER")).toMatchObject({
        key: { whereaboutsState: InventoryStockWhereaboutsState.Detached, lastPlacementNodeId: "room", detachedAtEpochMs: time2 },
      });
      await inventory.placement.move({
        operationId: "selected-carrier-replace", occurredAtEpochMs: time3,
        nodeId: "SELECTED-NODE", into: "rack", expectedParent: null,
        node: { category: "cart", acceptsPlacement: true, metadata: { assetTag: "original" } },
      });
      expect(await inventory.read.placementAncestry("SELECTED-NODE")).toEqual(["SELECTED-NODE", "rack"]);
      expect(await backing.readPositionSegment().positivePositionBySerial("item-a", "SELECTED-CARRIER")).toMatchObject({
        key: { placementNodeId: "rack" },
      });
      const standalone = await inventory.placement.move({
        operationId: "selected-generic-move", occurredAtEpochMs: time3,
        nodeId: "SHELF", into: "room", expectedParent: null,
        node: { category: "shelf", acceptsPlacement: true, metadata: { label: "Shelf" } },
        destination: { category: "room", acceptsPlacement: true, metadata: { label: "Destination" } },
      });
      expect(standalone.event.kind).toBe(InventoryEventKind.Placement);
      expect(await inventory.read.placementAncestry("SHELF")).toEqual(["SHELF", "room"]);
      expect(await inventory.read.placementNode("SHELF")).toMatchObject({
        definition: { metadata: { label: "Shelf" } }, rootEventId: standalone.event.eventId,
      });
      expect(await inventory.read.placementNode("room")).toMatchObject({
        definition: { metadata: { label: "Destination" } }, rootEventId: moved.event.eventId,
      });
      if (!canonical) {
        expect(worldRead).not.toHaveBeenCalled();
        expect(metadataList).not.toHaveBeenCalled();
        expect(childRead).not.toHaveBeenCalled();
      }
    } finally {
      worldRead?.mockRestore();
      metadataList?.mockRestore();
      placementRead?.mockRestore();
    }
    const world = await backing.readWorld();
    expect(world.projection.placementNodes["SELECTED-NODE"]).toMatchObject({
      definition: { metadata: { assetTag: "original" }, embodiedBy: { itemId: "item-a", serialId: "SELECTED-CARRIER" } },
      rootEventId: defined.event.eventId,
    });
    /** Compare full cargo quantity independently of the serial carrier's movement. */
    const cargo = Object.values(world.projection.positions).filter(
      /** Positive nonserial payload rows constitute the retained cargo. */
      (position) => position.key.serialId === undefined && position.measurements.primary.quantity.amountMinor > 0,
    );
    expect(cargo).toHaveLength(1);
    expect(cargo[0]?.key.placementNodeId).toBe("SELECTED-NODE");
    expect(cargo[0]?.measurements.primary.quantity).toEqual(parseQuantity("2", "piece"));
  });

  it("rejects occupied count depletion atomically, then retires the empty carriers with one completed count", /** Inspect both serialized native partitions before world materialization can hide a rejected partial depletion. */ async () => {
    /** Reuse the heterogeneous lifetime fixture so signed payload is distinct from carrier stock. */
    const payload = defineScalarInventoryItem({ itemId: "item-b", revisionId: "item-b-v1", unit: "piece", axisId: "pieces" });
    const catalog = extendInventoryCatalog({
      catalog: createTabletCatalog(), itemRevisions: [payload], activeItemRevisionIds: { "item-b": payload.revisionId },
    });
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage, catalog, undefined, InventoryDeficitPolicy.Record);
    /** The empty carrier sorts before the occupied carrier in the same discrepancy event. */
    const serialIds = ["A-EMPTY", "Z-BLOCKED"];
    await inventory.stock.receiveMany({
      operationId: "receive-counted-carriers", occurredAtEpochMs: time0,
      lines: serialIds.map(
        /** Each count target starts as one real serialized resource. */
        (serialId) => ({ to: loosePosition("store", { serialId }), amount: stockAmount("1", "piece") }),
      ),
    });
    for (const serialId of serialIds) {
      await inventory.placement.define({
        operationId: "define-" + serialId, occurredAtEpochMs: time0 + 1, nodeId: serialId + "-NODE",
        placementNode: { category: "cart", acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId } },
      });
    }
    await inventory.placement.move({ operationId: "place-child", occurredAtEpochMs: time0 + 2, nodeId: "CHILD", into: "Z-BLOCKED-NODE" });
    const countId = "empty-carrier-count";
    await inventory.counts.start({
      operationId: "start-count", countId, startedAtEpochMs: time1,
      selector: { itemId: "item-a", itemRevisionIds: ["item-a-v2"], serialIds },
    });
    await inventory.counts.observe({ operationId: "observe-count", countId, observedAtEpochMs: time1 + 1, observations: [] });
    const completion = { operationId: "complete-count", countId, completedAtEpochMs: time3 };
    const beforeChildRejection = await storage.readWorld();
    /** Read both serialized native rows independently of the journal-backed world comparison. */
    const carrierSelector = { itemId: "item-a", itemRevisionIds: ["item-a-v2"], serialIds };
    const beforeChildRows = await inventory.read.positions(carrierSelector);
    expect(beforeChildRows.map(
      /** Neither the earlier empty carrier nor the later occupied carrier may lose its one piece. */
      ({ key, measurements }) => ({ key, measurements }))).toEqual(serialIds.map(
      /** Each public receipt created exactly this complete identity and measurement vector. */
      (serialId) => ({
        key: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "store", serialId },
        measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
      })));
    /** Snapshot both native assertions and edges at the exact rejected child-occupancy cut. */
    const beforeChildNodes = serialIds.map((serialId) => storage.readSegmentedPlacementNode(serialId + "-NODE"));
    const beforeChildParents = await Promise.all(serialIds.map(
      /** Read each selected carrier's direct native edge without world reconstruction. */
      (serialId) => storage.readPlacementSegment().parentNodeId(serialId + "-NODE"),
    ));
    const childTrap = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Occupied count requested the whole world."));
    try {
      await expect(inventory.counts.reconcile(completion)).rejects.toThrow("must be empty");
      expect(await inventory.read.positions(carrierSelector)).toEqual(beforeChildRows);
      expect(serialIds.map((serialId) => storage.readSegmentedPlacementNode(serialId + "-NODE"))).toEqual(beforeChildNodes);
      expect(await Promise.all(serialIds.map(
        /** Observe every final native edge before materialization could repair a discrepancy. */
        (serialId) => storage.readPlacementSegment().parentNodeId(serialId + "-NODE"),
      ))).toEqual(beforeChildParents);
      /** Observe the occupied child's own edge before world materialization or a later command. */
      expect(await storage.readPlacementSegment().parentNodeId("CHILD")).toBe("Z-BLOCKED-NODE");
      expect(childTrap).not.toHaveBeenCalled();
    } finally {
      childTrap.mockRestore();
    }
    expect(await storage.readWorld()).toEqual(beforeChildRejection);
    expect(await storage.readOperation(completion.operationId)).toBeUndefined();
    expect((await inventory.read.count(countId))?.status).toBe(InventoryCountStatus.Observed);
    expect((await inventory.read.placementNode("A-EMPTY-NODE"))?.retiredByEventId).toBeUndefined();

    await inventory.placement.unplace({ operationId: "remove-child", occurredAtEpochMs: time2, nodeId: "CHILD", expectedParent: "Z-BLOCKED-NODE" });
    // The first rejection proved child occupancy alone; now exercise signed direct stock independently.
    await inventory.stock.issue({
      operationId: "record-signed-payload", occurredAtEpochMs: time2,
      from: { itemId: "item-b", placementNodeId: "Z-BLOCKED-NODE" }, amount: stockAmount("3", "piece"),
    });
    const beforeSignedRejection = await storage.readWorld();
    /** Removing a child and issuing a different payload item leave both carrier rows unchanged. */
    const beforeSignedRows = await inventory.read.positions(carrierSelector);
    expect(beforeSignedRows).toEqual(beforeChildRows);
    /** Keep the complete genuine debt row separate from the serialized carrier partition. */
    const cargoSelector = { itemId: "item-b", placementNodeIds: ["Z-BLOCKED-NODE"] };
    const beforeSignedCargo = await inventory.read.positions(cargoSelector);
    expect(beforeSignedCargo).toHaveLength(1);
    expect(beforeSignedCargo[0]?.measurements).toEqual(scalarInventoryMeasurements("pieces", parseQuantity("-3", "piece")));
    /** A failed reconciliation may advance neither stock truth nor its native publication head. */
    const beforeSignedHead = storage.readSegmentedStockHead();
    /** Capture the independent signed-stock rejection at its own current native cut. */
    const beforeSignedNodes = serialIds.map((serialId) => storage.readSegmentedPlacementNode(serialId + "-NODE"));
    const beforeSignedParents = await Promise.all(serialIds.map(
      /** Both carriers remain directly placed at their original storage node. */
      (serialId) => storage.readPlacementSegment().parentNodeId(serialId + "-NODE"),
    ));
    const signedTrap = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Signed-content count requested the whole world."));
    try {
      await expect(inventory.counts.reconcile(completion)).rejects.toThrow("must be empty");
      expect(await inventory.read.positions(carrierSelector)).toEqual(beforeSignedRows);
      expect(await inventory.read.positions(cargoSelector)).toEqual(beforeSignedCargo);
      expect(storage.readSegmentedStockHead()).toEqual(beforeSignedHead);
      expect(serialIds.map((serialId) => storage.readSegmentedPlacementNode(serialId + "-NODE"))).toEqual(beforeSignedNodes);
      expect(await Promise.all(serialIds.map(
        /** A failed count must leave both native carrier edges intact. */
        (serialId) => storage.readPlacementSegment().parentNodeId(serialId + "-NODE"),
      ))).toEqual(beforeSignedParents);
      expect(signedTrap).not.toHaveBeenCalled();
    } finally {
      signedTrap.mockRestore();
    }
    expect(await storage.readWorld()).toEqual(beforeSignedRejection);
    expect(await storage.readOperation(completion.operationId)).toBeUndefined();
    expect((await inventory.read.positions({ itemId: "item-b", placementNodeIds: ["Z-BLOCKED-NODE"] }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("-3", "piece"));

    await inventory.stock.receive({
      operationId: "settle-signed-payload", occurredAtEpochMs: time2 + 1,
      to: { itemId: "item-b", placementNodeId: "Z-BLOCKED-NODE" }, amount: stockAmount("3", "piece"),
    });
    const beforeCompletion = await storage.readSegmentedStockHead();
    const completeTrap = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Empty-carrier count requested the whole world."));
    /** One successful reconciliation owns both stock depletions and both retirement facts. */
    let retirementEventId: string | undefined;
    try {
      const result = await inventory.counts.reconcile(completion);
      expect(result.count.status).toBe(InventoryCountStatus.Completed);
      expect(result.event?.kind).toBe(InventoryEventKind.CountAdjustment);
      expect(result.event?.stockEffects).toHaveLength(2);
      for (const effect of result.event?.stockEffects ?? []) {
        expect(effect.measurementsDelta.primary.quantity).toEqual(parseQuantity("-1", "piece"));
      }
      retirementEventId = result.event?.eventId;
      expect(retirementEventId).toBeDefined();
      for (const serialId of serialIds) {
        /** Read indexed retirement before any full-world materialization can rebuild it from the journal. */
        expect((await inventory.read.placementNode(serialId + "-NODE"))?.retiredByEventId).toBe(retirementEventId);
        // The native parent edge must already be gone before retry or world materialization.
        expect(await storage.readPlacementSegment().parentNodeId(serialId + "-NODE")).toBeUndefined();
      }
      /** Both serialized debits must already be visible through native position indexes. */
      expect(await inventory.read.positions({
        /** Select the carrier item independently of either retired placement node. */
        itemId: "item-a",
        /** Include both carriers so an unretired stock row cannot hide in the other partition. */
        serialIds,
      })).toEqual([]);
      const completedHead = await storage.readSegmentedStockHead();
      expect(completedHead.worldRevision).toBe(beforeCompletion.worldRevision + 1);
      expect(completedHead.recordSequence).toBe(beforeCompletion.recordSequence + 1);
      expect(await inventory.counts.reconcile(completion)).toEqual({ ...result, replayed: true });
      expect(await storage.readSegmentedStockHead()).toEqual(completedHead);
      expect(completeTrap).not.toHaveBeenCalled();
    } finally {
      completeTrap.mockRestore();
    }
    const completed = await storage.readWorld();
    expect(completed.counts.counts[countId]).toMatchObject({ status: InventoryCountStatus.Completed, reconciliationEventId: retirementEventId });
    for (const serialId of serialIds) {
      const nodeId = serialId + "-NODE";
      const identity = inventorySerialIdentity("item-a", serialId);
      expect(completed.projection.placementNodes[nodeId]?.retiredByEventId).toBe(retirementEventId);
      expect(completed.projection.placement.relationByNodeId[nodeId]).toBeUndefined();
      expect(completed.projection.placementNodeIdByEmbodiedSerialIdentity[identity]).toBe(nodeId);
      expect(completed.projection.positivePositionIdBySerialIdentity[identity]).toBeUndefined();
    }
    expect(await inventory.read.positions({ itemId: "item-a", serialIds })).toEqual([]);
    expect(await inventory.read.positions({ itemId: "item-b", placementNodeIds: ["Z-BLOCKED-NODE"] })).toEqual([]);
  });

  it("retires a counted nested child before its lexically earlier parent when nesting predates observation", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    /** Parent identities and its direct placement sort before the child and its position. */
    const serialIds = ["A-PARENT", "Z-CHILD"];
    await inventory.stock.receiveMany({
      operationId: "receive-nested-carriers", occurredAtEpochMs: time0,
      lines: serialIds.map(
        /** Both carriers begin as ordinary live stock before their node definitions. */
        (serialId) => ({ to: loosePosition("0-ROOT", { serialId }), amount: stockAmount("1", "piece") }),
      ),
    });
    /** Count retirement must retain each original node-definition owner. */
    const definitionEventByNode = new Map<string, string>();
    for (const serialId of serialIds) {
      const nodeId = serialId + "-NODE";
      const defined = await inventory.placement.define({
        operationId: "define-" + serialId, occurredAtEpochMs: time0 + 1, nodeId,
        placementNode: { category: "cart", acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId } },
      });
      definitionEventByNode.set(nodeId, defined.event.eventId);
    }
    await inventory.placement.move({
      operationId: "nest-before-observation", occurredAtEpochMs: time0 + 2,
      nodeId: "Z-CHILD-NODE", into: "A-PARENT-NODE", expectedParent: "0-ROOT",
    });
    expect(await inventory.read.placementAncestry("Z-CHILD-NODE")).toEqual(["Z-CHILD-NODE", "A-PARENT-NODE", "0-ROOT"]);
    const countId = "nested-carrier-count";
    await inventory.counts.start({
      operationId: "start-nested-count", countId, startedAtEpochMs: time1,
      selector: { itemId: "item-a", itemRevisionIds: ["item-a-v2"], serialIds },
    });
    await inventory.counts.observe({ operationId: "observe-nested-count", countId, observedAtEpochMs: time2, observations: [] });
    const completion = { operationId: "complete-nested-count", countId, completedAtEpochMs: time3 };
    const beforeCompletion = await storage.readSegmentedStockHead();
    const nestedTrap = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Nested-carrier count requested the whole world."));
    /** Both node lifetimes end in the same count discrepancy event. */
    let retirementEventId: string | undefined;
    try {
      const result = await inventory.counts.reconcile(completion);
      expect(result.count.status).toBe(InventoryCountStatus.Completed);
      expect(result.event?.kind).toBe(InventoryEventKind.CountAdjustment);
      expect(result.event?.stockEffects).toHaveLength(2);
      expect(result.event?.stockEffects.map((effect) => effect.position.serialId)).toEqual(serialIds);
      for (const effect of result.event?.stockEffects ?? []) {
        expect(effect.measurementsDelta.primary.quantity).toEqual(parseQuantity("-1", "piece"));
      }
      retirementEventId = result.event?.eventId;
      expect(retirementEventId).toBeDefined();
      for (const serialId of serialIds) {
        /** Read indexed retirement before any full-world materialization can rebuild it from the journal. */
        expect((await inventory.read.placementNode(serialId + "-NODE"))?.retiredByEventId).toBe(retirementEventId);
        // The native parent edge must already be gone before retry or world materialization.
        expect(await storage.readPlacementSegment().parentNodeId(serialId + "-NODE")).toBeUndefined();
      }
      /** Both serialized debits must already be visible through native position indexes. */
      expect(await inventory.read.positions({
        /** Select the carrier item independently of either retired placement node. */
        itemId: "item-a",
        /** Include both carriers so an unretired stock row cannot hide in the other partition. */
        serialIds,
      })).toEqual([]);
      const completedHead = await storage.readSegmentedStockHead();
      expect(completedHead.worldRevision).toBe(beforeCompletion.worldRevision + 1);
      expect(completedHead.recordSequence).toBe(beforeCompletion.recordSequence + 1);
      expect(await inventory.counts.reconcile(completion)).toEqual({ ...result, replayed: true });
      expect(await storage.readSegmentedStockHead()).toEqual(completedHead);
      expect(nestedTrap).not.toHaveBeenCalled();
    } finally {
      nestedTrap.mockRestore();
    }
    const completed = await storage.readWorld();
    expect(completed.counts.counts[countId]).toMatchObject({ status: InventoryCountStatus.Completed, reconciliationEventId: retirementEventId });
    for (const serialId of serialIds) {
      const nodeId = serialId + "-NODE";
      const identity = inventorySerialIdentity("item-a", serialId);
      expect(completed.projection.placementNodes[nodeId]).toMatchObject({
        rootEventId: definitionEventByNode.get(nodeId), assertedByEventId: definitionEventByNode.get(nodeId), retiredByEventId: retirementEventId,
      });
      expect(completed.projection.placement.relationByNodeId[nodeId]).toBeUndefined();
      expect(completed.projection.placementNodeIdByEmbodiedSerialIdentity[identity]).toBe(nodeId);
      expect(completed.projection.positivePositionIdBySerialIdentity[identity]).toBeUndefined();
    }
    expect(await inventory.read.positions({ itemId: "item-a", serialIds })).toEqual([]);
  });

});

/** Build one native adapter call from an existing semantic event and its captured publication head. */
async function nativeEventInput(storage: InMemoryInventoryDurableStorage, event: InventoryEventDraft) {
  const head = await storage.readSegmentedStockHead();
  return {
    /** Captured definition commitment, retained even when a test later makes this request stale. */
    catalogRoot: head.catalogRoot,
    /** Publication and journal fences identify the same pre-event stock/topology cut. */
    expectedWorldRevision: head.worldRevision,
    expectedRecordSequence: head.recordSequence,
    /** Durable operation identity and semantic fingerprint govern exact retries. */
    operationId: event.operationId,
    intentFingerprint: inventoryEventIntentFingerprint(event),
    /** Durable record time stays frozen separately from the event's occurrence time. */
    recordedAtEpochMs: time3,
    /** Existing signed-stock admission policy for the prepared event. */
    deficitPolicy: InventoryDeficitPolicy.Reject,
    /** Complete semantic stock, placement and lifecycle fact to publish together. */
    event,
  };
}

describe("native metadata and lifecycle publication", () => {
  it("publishes a final nested forest without exposing a transient parent cycle", async () => {
    /** Observe both published forests at the real adapter's one atomic publication boundary. */
    const boundaries: {
      /** Record the two sides of the same durable publication. */
      readonly timing: "before" | "after";
      /** Bind ancestry to the stock and journal publication visible at that boundary. */
      readonly head: ReturnType<InMemoryInventoryDurableStorage["readSegmentedStockHead"]>;
      /** A complete final-forest batch advances placement publication once. */
      readonly placementRevision: number;
      /** Observe A's complete ancestry without flattening placement state. */
      readonly ancestryA: readonly string[];
      /** Observe B independently so a partial reversal cannot satisfy the same snapshot. */
      readonly ancestryB: readonly string[];
      /** Read the physical A serial at the same cut as its visible topology. */
      readonly stockA: InventoryStockPosition | undefined;
      /** Read B separately so a half-applied stock movement cannot hide behind A's row. */
      readonly stockB: InventoryStockPosition | undefined;
    }[] = [];
    /** Keep the real native publisher; the supported failpoint performs only read observations. */
    const storage: InMemoryInventoryDurableStorage = createInMemoryInventoryDurableStorage({
      /** Inspect the committed forest immediately before and after this batch becomes visible. */
      failpoint: async (point) => {
        if (point.operationId !== "reverse-nesting" || point.stage !== InventoryStorageWriteStage.PublishWorld) return;
        /** The existing reader observes the actual native forest at this physical boundary. */
        const placement = storage.readPlacementSegment();
        /** Stock and topology are captured within the same non-mutating publication callback. */
        const positions = storage.readPositionSegment();
        boundaries.push({
          /** Retain the actual adapter boundary rather than inferring it from the final result. */
          timing: point.timing,
          /** Stock and journal visibility must agree with this forest snapshot. */
          head: storage.readSegmentedStockHead(),
          /** Distinguish one batch publication from two separately visible edge publications. */
          placementRevision: await placement.revision(),
          /** Any visible A/B cycle would make this real ancestry read fail. */
          ancestryA: await placement.ancestry("A"),
          /** A partial forest would disagree with this independently read ancestry. */
          ancestryB: await placement.ancestry("B"),
          /** The public serial index must already agree with the captured A ancestry. */
          stockA: await positions.positivePositionBySerial("item-a", "A"),
          /** The public serial index must already agree with B at this same cut. */
          stockB: await positions.positivePositionBySerial("item-a", "B"),
        });
      },
    });
    const inventory = createTestInventory(storage);
    await inventory.stock.receiveMany({
      operationId: "receive-forest", occurredAtEpochMs: time0,
      lines: ["A", "B"].map(
        /** Each node starts as one real independent stock serial. */
        (serialId) => ({ to: loosePosition("store", { serialId }), amount: stockAmount("1", "piece") }),
      ),
    });
    for (const serialId of ["A", "B"]) {
      const definition = createInventoryPlacementNodeMetadataEvent({
        catalog: createTabletCatalog(), operationId: "define-forest-" + serialId, occurredAtEpochMs: time0,
        nodeId: serialId, placementNode: { acceptsPlacement: true, embodiedBy: { itemId: "item-a", serialId } },
      });
      const defined = await storage.commitSegmentedStockEvent(await nativeEventInput(storage, definition));
      expect(defined).toBeDefined();
      expect(await storage.readSegmentedEmbodimentNodeId({ itemId: "item-a", serialId })).toBe(serialId);
      expect((await inventory.read.placementNode(serialId))?.rootEventId).toBe(defined?.event.eventId);
    }
    await inventory.placement.move({ operationId: "nest-B", occurredAtEpochMs: time1, nodeId: "B", into: "A" });
    /** Capture the complete publication fence before either edge is changed. */
    const before = storage.readSegmentedStockHead();
    /** The original nested forest must advance as one placement batch. */
    const placementRevision = await storage.readPlacementSegment().revision();
    /** Preserve the real complete-batch owner while counting its publication plans. */
    const forestBatch = vi.spyOn(InMemoryInventorySegmentedPlacementStore.prototype, "prepareChanges");
    const trap = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Final-forest movement requested a whole world."));
    try {
      const moved = await inventory.stock.transferMany({
        operationId: "reverse-nesting", occurredAtEpochMs: time2,
        lines: [
          { from: loosePosition("store", { serialId: "A" }), toPlacementNodeId: "B", amount: stockAmount("1", "piece") },
          { from: loosePosition("A", { serialId: "B" }), toPlacementNodeId: "store", amount: stockAmount("1", "piece") },
        ],
      });
      expect(moved.replayed).toBe(false);
      expect(forestBatch).toHaveBeenCalledTimes(1);
      expect(forestBatch.mock.calls[0]?.[0]).toBe(moved.event.eventId);
      expect(new Set(forestBatch.mock.calls[0]?.[1])).toEqual(new Set([{
        /** Move the original outer carrier under its former child. */
        nodeId: "A",
        /** A was directly placed in the store before the batch. */
        fromParentNodeId: "store",
        /** Its final parent is B, after B leaves A in the same batch. */
        toParentNodeId: "B",
      }, {
        /** Move the original inner carrier out in that same complete plan. */
        nodeId: "B",
        /** B initially belongs to A. */
        fromParentNodeId: "A",
        /** B's final direct parent is the store. */
        toParentNodeId: "store",
      }]));
      expect(boundaries).toEqual([{
        /** The only prepublication observation sees the original complete forest. */
        timing: "before",
        /** No stock or journal part is visible before the batch publication. */
        head: before,
        /** No edge has advanced the published placement revision yet. */
        placementRevision,
        /** A remains the outer carrier before publication. */
        ancestryA: ["A", "store"],
        /** B remains entirely nested inside A before publication. */
        ancestryB: ["B", "A", "store"],
        /** A remains one physical carrier at the original store before publication. */
        stockA: {
          /** Pin the entire original serial stock key, independently of the live reader. */
          key: {
            /** Both carriers belong to the same stock item. */
            itemId: "item-a",
            /** Preserve its exact seeded immutable revision. */
            itemRevisionId: "item-a-v2",
            /** A starts directly at the store. */
            placementNodeId: "store",
            /** Exact outer physical carrier. */
            serialId: "A",
          },
          /** The original stock row contains exactly one carrier. */
          measurements: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")),
        },
        /** B's stock is still inside A at the prepublication cut. */
        stockB: {
          /** Pin the complete original inner-carrier position. */
          key: {
            /** Retain B's stable stock item. */
            itemId: "item-a",
            /** The original revision remains unchanged by placement. */
            itemRevisionId: "item-a-v2",
            /** The inner carrier initially belongs to A. */
            placementNodeId: "A",
            /** Exact inner physical carrier. */
            serialId: "B",
          },
          /** Retain one whole B serial before the move. */
          measurements: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")),
        },
      }, {
        /** The only postpublication observation sees the final complete forest. */
        timing: "after",
        /** Both physical movements share one stock/journal publication. */
        head: {
          ...before,
          /** Advance the stock head exactly once for the complete transfer. */
          worldRevision: before.worldRevision + 1,
          /** Retain one journal event for the same complete operation. */
          recordSequence: before.recordSequence + 1,
        },
        /** Both edges become visible in one placement revision. */
        placementRevision: placementRevision + 1,
        /** A's final ancestry includes B without a cycle. */
        ancestryA: ["A", "B", "store"],
        /** B's final ancestry has already left A. */
        ancestryB: ["B", "store"],
        /** A's physical row moves under B in the same publication as its edge. */
        stockA: {
          /** Pin every physical dimension of the new inner carrier. */
          key: {
            /** Preserve the stable item through the transfer. */
            itemId: "item-a",
            /** Placement cannot reinterpret the retained item revision. */
            itemRevisionId: "item-a-v2",
            /** A is now directly inside B. */
            placementNodeId: "B",
            /** Physical A identity is unchanged. */
            serialId: "A",
          },
          /** Conserve the one moved carrier exactly. */
          measurements: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")),
        },
        /** B's physical row reaches the store before the after-publication observer runs. */
        stockB: {
          /** Pin every physical dimension of the new outer carrier. */
          key: {
            /** Preserve B's stable item. */
            itemId: "item-a",
            /** Preserve the original immutable revision. */
            itemRevisionId: "item-a-v2",
            /** B is already outside A at the store. */
            placementNodeId: "store",
            /** Physical B identity is unchanged. */
            serialId: "B",
          },
          /** One complete B carrier is published alongside A. */
          measurements: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")),
        },
      }]);
      expect(await inventory.read.placementAncestry("A")).toEqual(["A", "B", "store"]);
      expect(await inventory.read.placementAncestry("B")).toEqual(["B", "store"]);
      expect(await inventory.read.positions({ itemId: "item-a", serialIds: ["A"] })).toEqual([{
        key: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "B", serialId: "A" },
        measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
      }]);
      expect(await inventory.read.positions({ itemId: "item-a", serialIds: ["B"] })).toEqual([{
        key: { itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "store", serialId: "B" },
        measurements: { primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") }, independent: [] },
      }]);
      expect(trap).not.toHaveBeenCalled();
    } finally { trap.mockRestore(); forestBatch.mockRestore(); }
    const world = await storage.readWorld();
    expect(world.projection.placement.relationByNodeId.A?.parentNodeId).toBe("B");
    expect(world.projection.placement.relationByNodeId.B?.parentNodeId).toBe("store");
  });

  it.each([
    [InventoryStorageWriteStage.PublishWorld, "before", false],
    [InventoryStorageWriteStage.PublishWorld, "after", true],
  ] as const)("repairs transfer %s/%s with stock and lifecycle visible at the same cut", async (stage, timing, published) => {
    /** Keep the injected failure consumed so generic repair can finish the original operation. */
    let interrupted = false;
    const storage = createInMemoryInventoryDurableStorage({
      /** Interrupt only this newly staged transfer, leaving seed facts untouched. */
      failpoint: (point) => {
        if (!interrupted && point.operationId === "native-prepare" && point.stage === stage && point.timing === timing) {
          interrupted = true;
          throw new Error("Interrupted native transfer.");
        }
      },
    });
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      operationId: "native-seed", occurredAtEpochMs: time0,
      to: loosePosition("source"), amount: stockAmount("10", "piece"),
    });
    const event = createInventoryTransferPrepareEvent({
      catalog: createTabletCatalog(), operationId: "native-prepare", occurredAtEpochMs: time1,
      transferId: "shipment", transitPlacementNodeId: "transit", destinationPlacementNodeId: "destination",
      lines: [{ lineId: "line", from: loosePosition("source"), amount: stockAmount("6", "piece") }],
    });
    const input = await nativeEventInput(storage, event);
    const trap = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Transfer repair requested a whole world."));
    try {
      await expect(storage.commitSegmentedStockEvent(input)).rejects.toThrow("Interrupted native transfer.");
      const retained = await storage.readOperation(event.operationId);
      expect(retained?.segmentedPlan?.transfer?.status).toBe(InventoryTransferStatus.Prepared);
      /** Inspect published lifecycle state before repair can restore the retained plan. */
      const liveTransfer = await inventory.transfers.find({
        /** Select the interrupted preparation rather than its staged operation record. */
        transferId: "shipment",
      });
      if (published) {
        expect(liveTransfer?.status).toBe(InventoryTransferStatus.Prepared);
        expect(liveTransfer).toEqual(retained?.segmentedPlan?.transfer);
      } else expect(liveTransfer).toBeUndefined();
      /** Prepare partitions one source row without relocating either portion. */
      const sourcePosition = {
        ...loosePosition("source"),
        /** Both partitions retain the receipt's active item definition. */
        itemRevisionId: "item-a-v2",
      };
      /** The complete accepted row set excludes duplicate or misplaced shipment stock. */
      const preparedRows = [{
        /** Six pieces stay at the same source under the shipment's exact partition. */
        key: {
          ...sourcePosition,
          /** The committed transfer owns only this partition. */
          transferId: "shipment",
        },
        /** Transfer ownership changes no measurement axis. */
        measurements: scalarInventoryMeasurements("pieces", parseQuantity("6", "piece")),
      }, {
        /** Four pieces remain ordinary stock at the original source. */
        key: sourcePosition,
        /** Preserve the full exact scalar measurement, including unit and scale. */
        measurements: scalarInventoryMeasurements("pieces", parseQuantity("4", "piece")),
      }];
      const rows = await inventory.read.positions({ itemId: "item-a" });
      expect(rows).toEqual(published ? preparedRows : [{
        /** Before publication, the full unpartitioned source remains visible. */
        key: sourcePosition,
        /** No half-published transfer may consume any of the original ten pieces. */
        measurements: scalarInventoryMeasurements("pieces", parseQuantity("10", "piece")),
      }]);
      expect(await storage.readSegmentedStockHead()).toEqual({
        catalogRoot: input.catalogRoot,
        worldRevision: input.expectedWorldRevision + (published ? 1 : 0),
        recordSequence: input.expectedRecordSequence + (published ? 1 : 0),
      });
      await repairInventoryDurableOperations({ storage });
      expect((await storage.readOperation(event.operationId))?.state).toBe(InventoryDurableOperationState.Completed);
      expect((await inventory.transfers.find({ transferId: "shipment" }))?.status).toBe(InventoryTransferStatus.Prepared);
      const repairedRows = await inventory.read.positions({ itemId: "item-a" });
      expect(repairedRows).toEqual(preparedRows);
      const repairedHead = await storage.readSegmentedStockHead();
      expect(repairedHead).toEqual({ catalogRoot: input.catalogRoot,
        worldRevision: input.expectedWorldRevision + 1, recordSequence: input.expectedRecordSequence + 1 });
      expect((await storage.commitSegmentedStockEvent(input))?.replayed).toBe(true);
      expect(await inventory.read.positions({ itemId: "item-a" })).toEqual(repairedRows);
      expect(await storage.readSegmentedStockHead()).toEqual(repairedHead);
      expect((await storage.readSegmentedStockHead()).recordSequence).toBe(input.expectedRecordSequence + 1);
      expect(trap).not.toHaveBeenCalled();
    } finally { trap.mockRestore(); }
    const world = await storage.readWorld();
    expect(world.projection.transfers.shipment?.status).toBe(InventoryTransferStatus.Prepared);
  });

  it("publishes exact transfer dispatch, partial receive and release rows with their native stock", async () => {
    const storage = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const catalog = createTabletCatalog();
    await inventory.stock.receive({
      operationId: "lifecycle-seed", occurredAtEpochMs: time0,
      to: loosePosition("source"), amount: stockAmount("10", "piece"),
    });
    const trap = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Transfer lifecycle requested a whole world."));
    /** Preserve the indexed receipt line before materialization can rebuild lifecycle state. */
    let partialTransfer: ReturnType<typeof storage.readSegmentedTransfer>;
    try {
      for (const transferId of ["receive", "release"]) {
        const preparedEvent = createInventoryTransferPrepareEvent({
          catalog, operationId: "prepare-" + transferId, occurredAtEpochMs: time1,
          transferId, transitPlacementNodeId: "transit", destinationPlacementNodeId: "destination",
          lines: [{ lineId: "line", from: loosePosition("source"), amount: stockAmount("4", "piece") }],
        });
        const captured = await nativeEventInput(storage, preparedEvent);
        if (transferId === "receive") {
          await inventory.stock.receive({
            operationId: "concurrent-unrelated", occurredAtEpochMs: time1,
            to: loosePosition("elsewhere"), amount: stockAmount("1", "piece"),
          });
          /** Capture the accepted winner before testing the stale head's rejected publication. */
          const beforeStaleHead = await storage.readSegmentedStockHead();
          /** Full selected-item rows expose either a source debit or a new shipment credit. */
          const beforeStaleRows = await inventory.read.positions({ itemId: "item-a" });
          expect(await storage.commitSegmentedStockEvent(captured)).toBeUndefined();
          expect(await storage.readOperation(captured.operationId)).toBeUndefined();
          expect(storage.readSegmentedTransfer(transferId)).toBeUndefined();
          expect(await inventory.read.positions({ itemId: "item-a" })).toEqual(beforeStaleRows);
          expect(await storage.readSegmentedStockHead()).toEqual(beforeStaleHead);
        }
        await storage.commitSegmentedStockEvent(await nativeEventInput(storage, preparedEvent));
      }
      /** Release consumes the actual row published by the preceding native prepare. */
      const released = storage.readSegmentedTransfer("release");
      if (released === undefined) throw new Error("Transfer release is missing after native prepare.");
      const releaseEvent = createInventoryTransferReleaseEvent({
        catalog, operationId: "release-shipment", occurredAtEpochMs: time2, transfer: released,
      });
      await storage.commitSegmentedStockEvent(await nativeEventInput(storage, releaseEvent));
      expect(storage.readSegmentedTransfer("release")?.status).toBe(InventoryTransferStatus.Released);
      /** Observe Release before Dispatch can change either shipment partition. */
      const releasedRows = await inventory.read.positions({ itemId: "item-a" });
      expect(releasedRows).toHaveLength(3);
      expect(releasedRows.map(
        /** Complete keys distinguish free stock from both prepared shipment partitions. */
        (row) => [row.key, row.measurements.primary.quantity],
      )).toEqual(expect.arrayContaining([
        [{
          /** Release returns the selected item to ordinary free stock. */
          itemId: "item-a",
          /** Preserve the original receipt definition. */
          itemRevisionId: "item-a-v2",
          /** The released pieces never leave the source. */
          placementNodeId: "source",
        }, parseQuantity("6", "piece")],
        [{
          /** The independently prepared shipment remains allocated. */
          itemId: "item-a",
          /** Retain the exact prepared item definition. */
          itemRevisionId: "item-a-v2",
          /** Dispatch has not moved these four pieces yet. */
          placementNodeId: "source",
          /** Only the other shipment keeps a prepared partition. */
          transferId: "receive",
        }, parseQuantity("4", "piece")],
        [{
          /** The competing receipt remains outside both shipment lifecycles. */
          itemId: "item-a",
          /** Preserve its immutable item definition. */
          itemRevisionId: "item-a-v2",
          /** Unrelated stock remains at its original location. */
          placementNodeId: "elsewhere",
        }, parseQuantity("1", "piece")],
      ]));
      /** Dispatch requires the independently prepared receive shipment. */
      const prepared = storage.readSegmentedTransfer("receive");
      if (prepared === undefined) throw new Error("Transfer receive is missing after native prepare.");
      const dispatch = createInventoryTransferDispatchEvent({
        catalog, operationId: "dispatch-shipment", occurredAtEpochMs: time2, transfer: prepared,
      });
      await storage.commitSegmentedStockEvent(await nativeEventInput(storage, dispatch));
      /** Receive must observe the row retained by the completed native dispatch. */
      const receiving = storage.readSegmentedTransfer("receive");
      if (receiving === undefined) throw new Error("Transfer receive is missing after native dispatch.");
      expect(receiving.status).toBe(InventoryTransferStatus.InTransit);
      /** Inspect the Dispatch publication before Receive can consume or repair its partitions. */
      const dispatchedRows = await inventory.read.positions({
        /** Include every placement and shipment partition of the selected item. */
        itemId: "item-a",
      });
      expect(dispatchedRows).toHaveLength(3);
      expect(dispatchedRows.map(
        /** Full keys exclude leftover source-tagged stock while retaining the exact transit amount. */
        (row) => [row.key, row.measurements.primary.quantity],
      )).toEqual(expect.arrayContaining([
        [{
          /** Ordinary stock left after preparing and releasing the independent shipment. */
          itemId: "item-a",
          /** The active definition selected by the original public receipt. */
          itemRevisionId: "item-a-v2",
          /** All six free pieces remain at the original source. */
          placementNodeId: "source",
        }, parseQuantity("6", "piece")],
        [{
          /** Dispatch conserves the selected item's four prepared pieces. */
          itemId: "item-a",
          /** Transit preserves the prepared line's immutable item definition. */
          itemRevisionId: "item-a-v2",
          /** Shipment stock must have left source before any Receive occurs. */
          placementNodeId: "transit",
          /** Only the dispatched receive shipment owns this partition. */
          transferId: receiving.transferId,
        }, parseQuantity("4", "piece")],
        [{
          /** The competing receipt remains unchanged by either lifecycle. */
          itemId: "item-a",
          /** Preserve the concurrent receipt's exact definition. */
          itemRevisionId: "item-a-v2",
          /** Unrelated selected-item stock retains its own placement. */
          placementNodeId: "elsewhere",
        }, parseQuantity("1", "piece")],
      ]));
      const receive = createInventoryTransferReceiveEvent({
        catalog, operationId: "partial-shipment", occurredAtEpochMs: time3, transfer: receiving,
        lines: [{ lineId: "line", amount: stockAmount("1", "piece") }],
      });
      await storage.commitSegmentedStockEvent(await nativeEventInput(storage, receive));
      partialTransfer = storage.readSegmentedTransfer("receive");
      expect(partialTransfer?.status).toBe(InventoryTransferStatus.PartiallyReceived);
      expect(partialTransfer?.lines).toEqual([{
        lineId: "line",
        sourcePosition: { ...loosePosition("source"), itemRevisionId: "item-a-v2" },
        preparedMeasurements: scalarInventoryMeasurements("pieces", parseQuantity("4", "piece")),
        receivedMeasurements: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")),
      }]);
      const rows = await inventory.read.positions({ itemId: "item-a" });
      /** The competing receipt remains; release and dispatch consume their source-tagged partitions to zero. */
      expect(rows).toHaveLength(4);
      expect(rows.map(
        /** Compare every complete current key, transfer owner and physical quantity without dropping any row. */
        (row) => [row.key, row.measurements.primary.quantity]))
        .toEqual(expect.arrayContaining([
          [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "source" }, parseQuantity("6", "piece")],
          [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "transit", transferId: receiving.transferId }, parseQuantity("3", "piece")],
          [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "destination" }, parseQuantity("1", "piece")],
          [{ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "elsewhere" }, parseQuantity("1", "piece")],
        ]));
      expect(trap).not.toHaveBeenCalled();
    } finally { trap.mockRestore(); }
    const world = await storage.readWorld();
    expect(world.projection.transfers.receive?.status).toBe(InventoryTransferStatus.PartiallyReceived);
    expect(world.projection.transfers.receive?.lines).toEqual(partialTransfer?.lines);
    expect(world.projection.transfers.release?.status).toBe(InventoryTransferStatus.Released);
  });
});
