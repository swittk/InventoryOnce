import { describe, expect, it, vi } from "vitest";
import { emptyInventoryWorldState } from "../src/world.js";
import { InventoryCatalog } from "../src/catalog.js";
import {
  commitInventoryEvent,
  createInventoryReceiptEvent,
  projectInventoryEvents,
  createInventoryTransferDispatchEvent,
  createInventoryTransferPrepareEvent,
  createInventoryTransferReceiveEvent,
  createInventoryTransferReleaseEvent,
  defineInventoryEvent,
} from "../src/kernel.js";
import {
  createInventoryOnce,
  defineInventoryCatalog,
  defineScalarInventoryItem,
  InventoryAllocationMethod,
  InventoryDeficitPolicy,
  InventoryTransferStatus,
  InventoryEventKind,
  inventoryCatalogSnapshot,
  inventoryStockSelector,
  negateInventoryMeasurements,
  packageAmount,
  parseQuantity,
  scalarInventoryMeasurements,
  stockAmount,
} from "../src/index.js";
import { createInMemoryInventoryDurableStorage, InventoryWorldRevisionConflictError, inventoryCatalogRootFromSnapshot } from "../src/storage-api.js";
import {
  abstractInventoryState,
  abstractOperationResult,
  abstractReservationState,
} from "./formal-implementation-abstraction.js";
import {
  clockAt,
  canonicalForwardingStorage,
  createTabletCatalog,
  createTestInventory,
  loosePosition,
  time0,
  time1,
  time2,
  time3,
} from "./test-fixtures.js";

/** Executable refinement witness for the first-class physical transfer lifecycle. */
export const FORMAL_IMPLEMENTATION_TRACE_IDS = [
  "TRACE-TRANSFER-LIFECYCLE",
] as const;

describe("first-class physical transfer lifecycle", () => {

  it.each([false, true])("binds a present receipt to a retained kernel Prepare without posting again (canonical=%s)", async (canonical) => {
    const catalog = createTabletCatalog();
    const command = {
      /** This exact immutable Prepare is first published through the public kernel. */
      operationId: "kernel-prepare", transferId: "kernel-transfer", occurredAtEpochMs: time1,
      transitPlacementNodeId: "kernel-transit", destinationPlacementNodeId: "kernel-destination",
      lines: [{
        /** Leave one unrelated loose piece after the original preparation. */
        lineId: "kernel-line", from: loosePosition("kernel-source"),
        itemRevisionId: "item-a-v2", amount: stockAmount("1", "piece"),
      }],
    };
    const events = [
      createInventoryReceiptEvent({
        catalog, operationId: "kernel-prepare-seed", occurredAtEpochMs: time0,
        to: loosePosition("kernel-source"), amount: stockAmount("2", "piece"),
      }),
      createInventoryTransferPrepareEvent({ catalog, ...command }),
    ].map((event, index) => commitInventoryEvent(event, time2, index + 1));
    const snapshot = inventoryCatalogSnapshot(catalog);
    const initialWorld = {
      /** Ordinary kernel facts have no originating durable receipt to reconstruct. */
      ...emptyInventoryWorldState(), revision: 2, catalog: snapshot,
      catalogCommitment: inventoryCatalogRootFromSnapshot(snapshot),
      projection: projectInventoryEvents({ catalog, events, deficitPolicy: InventoryDeficitPolicy.Reject }),
    };
    const backing = createInMemoryInventoryDurableStorage({ initialWorld });
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, catalog, clockAt(time3));
    expect(await backing.readOperation(command.operationId)).toBeUndefined();
    const before = backing.readSegmentedStockHead();
    const first = await inventory.transfers.prepare(command);
    expect(first.replayed).toBe(false);
    expect(first.event).toEqual(events[1]);
    expect(first.event.operationReplay).toBeUndefined();
    expect(first.transfer).toEqual(initialWorld.projection.transfers[command.transferId]);
    expect(first.receipt).toEqual({
      operationId: command.operationId, eventId: first.event.eventId,
      recordedAtEpochMs: time2, worldRevision: before.worldRevision + 1,
    });
    expect(backing.readSegmentedStockHead()).toEqual({ ...before, worldRevision: before.worldRevision + 1 });
    expect((await backing.readWorld()).projection).toEqual(initialWorld.projection);
    const published = backing.readSegmentedStockHead();
    /** Once the present receipt is bound, exact replay must not materialize the world. */
    const wholeWorld = canonical ? undefined : vi.spyOn(backing, "readWorld").mockRejectedValue(new Error("Retained Prepare replay read the world."));
    try {
      expect(await inventory.transfers.prepare(command)).toEqual({ ...first, replayed: true });
      await expect(inventory.transfers.prepare({
        ...command, destinationPlacementNodeId: "changed-kernel-destination",
      })).rejects.toThrow("changed intent");
      if (wholeWorld !== undefined) expect(wholeWorld).not.toHaveBeenCalled();
      expect(backing.readSegmentedStockHead()).toEqual(published);
    } finally { wholeWorld?.mockRestore(); }
  });


  it.each(["separate", "mixed", "disjoint", "connected", "missing-source"] as const)("replays only lifecycle stock the count depends on (%s)", async (scenario) => {
    const counted = defineScalarInventoryItem({ itemId: "counted", revisionId: "counted-v1", axisId: "pieces", unit: "piece" });
    const other = defineScalarInventoryItem({ itemId: "other", revisionId: "other-v1", axisId: "pieces", unit: "piece" });
    const catalog = defineInventoryCatalog({
      itemRevisions: [counted, other], activeItemRevisionIds: { counted: counted.revisionId, other: other.revisionId },
    });
    const inventory = createTestInventory(undefined, catalog);
    const amount = stockAmount("1", "piece");
    const countedSource = { itemId: counted.itemId, placementNodeId: "source" };
    const sameItem = scenario === "disjoint" || scenario === "connected" || scenario === "missing-source";
    const lateSource = scenario === "disjoint" || scenario === "missing-source";
    const otherSource = { itemId: sameItem ? counted.itemId : other.itemId, placementNodeId: "source" };
    if (scenario !== "connected" && scenario !== "missing-source") {
      await inventory.stock.receive({
        operationId: "receive-counted", occurredAtEpochMs: time0,
        to: scenario === "mixed" ? countedSource : { itemId: counted.itemId, placementNodeId: "destination" }, amount,
      });
    }
    await inventory.stock.receive({
      operationId: "receive-other", occurredAtEpochMs: lateSource ? time3 : time0, to: otherSource, amount,
    });
    const otherLine = { lineId: "other", from: otherSource, amount };
    await inventory.transfers.prepare({
      operationId: "prepare", occurredAtEpochMs: time1, transferId: "transfer",
      transitPlacementNodeId: "transit",
      destinationPlacementNodeId: scenario === "disjoint" || scenario === "connected" ? "elsewhere" : "destination",
      lines: scenario === "mixed" ? [{ lineId: "counted", from: countedSource, amount }, otherLine] : [otherLine],
    });
    await inventory.transfers.dispatch({ operationId: "dispatch", occurredAtEpochMs: time1, transferId: "transfer" });
    await inventory.transfers.receive({ operationId: "receive", occurredAtEpochMs: time2, transferId: "transfer" });
    if (scenario === "connected") {
      await inventory.stock.transfer({
        operationId: "conserved-move", occurredAtEpochMs: time2,
        from: { itemId: counted.itemId, placementNodeId: "elsewhere" }, toPlacementNodeId: "destination", amount,
      });
    }
    const command = {
      countId: "count", operationId: "count", itemRevisionId: counted.revisionId,
      selector: { itemId: counted.itemId, placementNodeIds: ["destination"] },
      observedMeasurements: scalarInventoryMeasurements("pieces", parseQuantity("1", "piece")), occurredAtEpochMs: time2,
    };
    if (scenario === "missing-source") {
      await expect(inventory.counts.replaceAbsolute(command)).rejects.toThrow("not currently physical");
    } else {
      expect((await inventory.counts.replaceAbsolute(command)).event).toBeUndefined();
      expect((await inventory.counts.replaceAbsolute(command)).replayed).toBe(true);
    }
    expect((await inventory.read.world()).projection.transfers.transfer?.status).toBe(InventoryTransferStatus.Received);
  });

  it.each(["upstream", "after-funding", "outgoing"] as const)("follows only necessary history for a count's ordinary route (%s)", async (scenario) => {
    const inventory = createTestInventory();
    const counted = loosePosition("counted");
    const other = loosePosition("other");
    const one = stockAmount("1", "piece");
    const two = stockAmount("2", "piece");
    await inventory.stock.receive({ operationId: "counted", occurredAtEpochMs: time0, to: counted, amount: two });
    const incoming = scenario !== "outgoing";
    if (incoming) await inventory.stock.receive({ operationId: "other-stock", occurredAtEpochMs: time0, to: other, amount: one });
    /** Prepare a movement funded by stock physically outside this count cut. */
    const prepareFromOther = async (occurredAtEpochMs: number) => {
      await inventory.stock.receive({ operationId: "late-stock", occurredAtEpochMs: time3, to: other, amount: two });
      await inventory.transfers.prepare({
        operationId: "backdated-prepare", occurredAtEpochMs, transferId: "transfer",
        transitPlacementNodeId: "transit", destinationPlacementNodeId: "destination",
        lines: [{ lineId: "stock", from: other, amount: two }],
      });
    };
    if (scenario === "upstream") await prepareFromOther(time1 - 1);
    await inventory.stock.transfer({
      operationId: "ordinary-move", occurredAtEpochMs: time1,
      from: incoming ? other : counted, toPlacementNodeId: incoming ? "counted" : "other", amount: one,
    });
    if (scenario !== "upstream") await prepareFromOther(time2);
    const command = {
      countId: "count", operationId: "count", itemRevisionId: "item-a-v2",
      selector: { itemId: "item-a", placementNodeIds: ["counted"] },
      observedMeasurements: scalarInventoryMeasurements("pieces", parseQuantity(incoming ? "3" : "1", "piece")),
      occurredAtEpochMs: time2,
    };
    if (scenario === "upstream") {
      await expect(inventory.counts.replaceAbsolute(command)).rejects.toThrow("transfer lifecycle physical remainder primary quantity must not be negative");
    } else {
      expect((await inventory.counts.replaceAbsolute(command)).event).toBeUndefined();
      expect((await inventory.counts.replaceAbsolute(command)).replayed).toBe(true);
    }
  });

  it("publishes release and transit completion while retaining an unrelated shortage", async () => {
    const inventory = createTestInventory();
    const selector = inventoryStockSelector("item-a", { placementNodeIds: ["A"] });
    for (const node of ["A", "B", "C"]) {
      await inventory.stock.receive({
        operationId: `seed-${node}`, occurredAtEpochMs: time0, to: loosePosition(node), amount: stockAmount("1", "piece"),
      });
    }
    await inventory.reservations.reserve({
      operationId: "reserve-transfer-unrelated-a", reservationId: "hold-A", itemRevisionId: "item-a-v2",
      selector, requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
    });
    for (const node of ["B", "C"]) {
      await inventory.transfers.prepare({
        operationId: `prepare-${node}`, occurredAtEpochMs: time1, transferId: node,
        transitPlacementNodeId: "transit", destinationPlacementNodeId: "destination",
        lines: [{ lineId: "one", from: loosePosition(node), amount: stockAmount("1", "piece") }],
      });
    }
    await inventory.stock.issue({
      operationId: "issue-claimed-a", occurredAtEpochMs: time2, from: loosePosition("A"), amount: stockAmount("1", "piece"),
    });
    const before = await inventory.read.reservationFeasibility();
    expect(before.groups[0]?.shortage).toEqual(parseQuantity("1", "piece"));
    const bRequest = {
      selector: inventoryStockSelector("item-a", { placementNodeIds: ["B"] }),
      amount: stockAmount("1", "piece"), method: InventoryAllocationMethod.Fifo, atEpochMs: time2,
    };
    expect((await inventory.read.planAllocation(bRequest)).shortfall).toEqual(parseQuantity("1", "piece"));
    const released = await inventory.transfers.release({
      operationId: "release-B", occurredAtEpochMs: time2, transferId: "B",
    });
    expect(released.transfer.status).toBe(InventoryTransferStatus.Released);
    expect((await inventory.read.planAllocation(bRequest)).shortfall).toEqual(parseQuantity("0", "piece"));
    await inventory.transfers.dispatch({ operationId: "dispatch-C", occurredAtEpochMs: time2, transferId: "C" });
    await inventory.transfers.receive({ operationId: "receive-C", occurredAtEpochMs: time3, transferId: "C" });
    for (const node of ["B", "destination"]) {
      const rows = await inventory.read.positions(inventoryStockSelector("item-a", { placementNodeIds: [node] }));
      expect(rows.map(({ measurements }) => measurements.primary.quantity)).toEqual([parseQuantity("1", "piece")]);
    }
    expect(await inventory.read.reservationFeasibility()).toEqual(before);
  });

  it.each([false, true])("prepares only when its pre-event claim component remains feasible (canonical=%s)", async (canonical) => {
    const backing = createInMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(backing) : backing, createTabletCatalog(), clockAt(time3));
    for (const node of ["short", "claimed", "free"]) {
      await inventory.stock.receive({ operationId: "seed-" + node, occurredAtEpochMs: time0, to: loosePosition(node), amount: stockAmount("1", "piece") });
    }
    for (const node of ["short", "claimed"]) {
      await inventory.reservations.reserve({
        operationId: "reserve-" + node, reservationId: "hold-" + node, itemRevisionId: "item-a-v2",
        selector: inventoryStockSelector("item-a", { placementNodeIds: [node] }),
        requested: parseQuantity("1", "piece"), createdAtEpochMs: time1,
      });
    }
    await inventory.stock.issue({ operationId: "physical-shortage", occurredAtEpochMs: time2, from: loosePosition("short"), amount: stockAmount("1", "piece") });
    const shortage = await inventory.read.reservationFeasibility();
    expect(shortage.groups.find(
      /** Locate the already-short claim before preparing unrelated free stock. */
      (group) => group.reservationIds.includes("hold-short"),
    )?.shortage).toEqual(parseQuantity("1", "piece"));
    const prepared = await inventory.transfers.prepare({
      operationId: "prepare-free", occurredAtEpochMs: time2, transferId: "free-transfer",
      transitPlacementNodeId: "transit", destinationPlacementNodeId: "destination",
      lines: [{ lineId: "free-line", from: loosePosition("free"), amount: stockAmount("1", "piece") }],
    });
    expect(prepared.transfer.status).toBe(InventoryTransferStatus.Prepared);
    expect(await inventory.read.reservationFeasibility()).toEqual(shortage);
    const beforeRejected = await inventory.read.world();
    await expect(inventory.transfers.prepare({
      operationId: "prepare-claimed", occurredAtEpochMs: time2, transferId: "claimed-transfer",
      transitPlacementNodeId: "transit", destinationPlacementNodeId: "destination",
      lines: [{ lineId: "claimed-line", from: loosePosition("claimed"), amount: stockAmount("1", "piece") }],
    })).rejects.toThrow(/cannot all be fulfilled/);
    expect(await inventory.read.world()).toEqual(beforeRejected);
    expect(await backing.readOperation("prepare-claimed")).toBeUndefined();
  });

  /** An isolated inside claim distinguishes its own eligibility from the shared group's total shortage. */
  it.each([
    [false, true],
    [true, true],
    [false, false],
    [true, false],
  ] as const)(
    "keeps embodied contents in their original claim scope while preparing a carrier (canonical=%s, unrelated claim=%s)",
    /** Keep both current adapters and the original shared-shortage opposition at the same physical cuts. */
    async (canonical, withUnrelatedClaim) => {
      /** The serialized carrier moves physically only when its prepared transfer is dispatched. */
      const carrier = defineScalarInventoryItem({
        /** The physical carrier is distinct from its embodied contents. */
        itemId: "carrier",
        /** Freeze the carrier's scalar item definition for its receipt. */
        revisionId: "carrier-v1",
        /** Each serialized carrier represents one exact piece. */
        unit: "piece",
      });
      /** The nested stock owns the reservation whose ancestry must survive Prepare. */
      const contents = defineScalarInventoryItem({
        /** Claims and both content receipts belong to this one item. */
        itemId: "contents",
        /** Freeze the contents definition for both claim controls. */
        revisionId: "contents-v1",
        /** One piece funds the inside claim independently of unrelated stock. */
        unit: "piece",
      });
      /** Both controls share the same current catalogue and physical item definitions. */
      const catalog = defineInventoryCatalog({
        /** Admit the carrier and its contents as separate physical identities. */
        itemRevisions: [carrier, contents],
        /** Explicitly activate each item's only declared revision. */
        activeItemRevisionIds: {
          /** Keep the serialized carrier's receipt definition active. */
          carrier: carrier.revisionId,
          /** Keep the reservation's measurement definition active. */
          contents: contents.revisionId,
        },
      });
      /** Keep each matrix case's retained operations and physical stock independent. */
      const storage = createInMemoryInventoryDurableStorage();
      /** Exercise the public lifecycle through either supported current storage route. */
      const inventory = createInventoryOnce({
        /** Use the same two-item catalogue in both routes. */
        catalog,
        /** Canonical forwarding hides only the optional native capabilities. */
        storage: canonical ? canonicalForwardingStorage(storage) : storage,
        /** Feasibility reads use the same cut before and after the physical move. */
        clock: clockAt(time3),
        /** Dispatch records physical truth even when it leaves a claim short. */
        deficitPolicy: InventoryDeficitPolicy.Record,
      });
      /** The carrier's serial identity owns the cart node's effective placement ancestry. */
      const carrierPosition = {
        /** This exact physical item embodies the cart. */
        itemId: "carrier",
        /** Both contents and carrier initially belong beneath the origin. */
        placementNodeId: "origin",
        /** A unique serialized carrier identifies the embodiment. */
        serialId: "CART",
      };
      await inventory.stock.receive({
        /** Fund the carrier through a genuine committed public receipt. */
        operationId: "carrier-stock",
        /** Establish physical stock before the nested placement topology. */
        occurredAtEpochMs: time0,
        /** Preserve the exact serialized origin used by Prepare. */
        to: carrierPosition,
        /** Receive the one carrier that will physically move. */
        amount: stockAmount("1", "piece"),
      });
      await inventory.placement.define({
        /** Retain the cart node under its own public operation identity. */
        operationId: "carrier-node",
        /** The carrier exists before its embodied node is declared. */
        occurredAtEpochMs: time0 + 1,
        /** Descendant stock follows this cart's physical carrier. */
        nodeId: "cart",
        /** Define actual embodiment rather than synthesizing indexed ancestry. */
        placementNode: {
          /** The cart can contain the nested placement node. */
          acceptsPlacement: true,
          /** Bind ancestry to the serialized physical stock. */
          embodiedBy: {
            /** Use the same item as the funded carrier receipt. */
            itemId: "carrier",
            /** Select the one serialized carrier at the origin. */
            serialId: "CART",
          },
        },
      });
      await inventory.placement.define({
        /** Give the inner node an independent durable identity. */
        operationId: "inner-node",
        /** Define the descendant after the cart exists. */
        occurredAtEpochMs: time0 + 2,
        /** This node directly holds the reserved contents. */
        nodeId: "inner",
        /** The contents need a real placement-capable destination. */
        placementNode: {
          /** Permit public receipts into this nested node. */
          acceptsPlacement: true,
        },
      });
      await inventory.placement.move({
        /** Retain the real parent-edge publication. */
        operationId: "nest-inner",
        /** Establish ancestry before the content receipts and claims. */
        occurredAtEpochMs: time0 + 3,
        /** Move only the inner node's parent edge. */
        nodeId: "inner",
        /** Place it beneath the physically embodied cart. */
        into: "cart",
      });
      await inventory.stock.receiveMany({
        /** Fund both content scopes with one public batch receipt. */
        operationId: "contents-stock",
        /** Both physical positions predate either reservation. */
        occurredAtEpochMs: time0 + 4,
        /** Keep identical physical stock in the isolated and shared-claim controls. */
        lines: [
          {
            /** This piece backs the inside claim through placement ancestry. */
            to: {
              /** Use the reserved contents item. */
              itemId: "contents",
              /** Stock physically sits in the cart's descendant. */
              placementNodeId: "inner",
            },
            /** Fund the complete inside claim. */
            amount: stockAmount("1", "piece"),
          },
          {
            /** This separate piece initially funds only the optional unrelated claim. */
            to: {
              /** Both claims share the item and measurement group. */
              itemId: "contents",
              /** Keep this stock outside the cart's ancestry. */
              placementNodeId: "unrelated",
            },
            /** The later issue removes this exact one-piece backing. */
            amount: stockAmount("1", "piece"),
          },
        ],
      });
      await inventory.reservations.reserve({
        /** Preserve the same public inside-claim identity in every matrix case. */
        operationId: "contents-claim",
        /** This is the only claim in the independently discriminating control. */
        reservationId: "inside",
        /** Resolve the exact piece axis from the contents definition. */
        itemRevisionId: contents.revisionId,
        /** Eligibility follows the real cart ancestry beneath the origin. */
        selector: {
          /** Restrict the claim to the contents item. */
          itemId: "contents",
          /** The nested inner position qualifies through the carrier's origin. */
          withinPlacementNodeIds: ["origin"],
        },
        /** Require the complete one-piece nested receipt. */
        requested: parseQuantity("1", "piece"),
        /** Admit the funded claim before either physical shortage or Prepare. */
        createdAtEpochMs: time1,
      });
      if (withUnrelatedClaim) {
        await inventory.reservations.reserve({
          /** Retain the original shared-shortage opposition case. */
          operationId: "unrelated-claim",
          /** This second claim must not hide a loss of inside eligibility. */
          reservationId: "unrelated",
          /** Both claims intentionally share one feasibility group. */
          itemRevisionId: contents.revisionId,
          /** Only the separately funded physical position backs this claim. */
          selector: {
            /** Keep the original same-item group overlap. */
            itemId: "contents",
            /** Exclude the nested carrier contents from unrelated eligibility. */
            placementNodeIds: ["unrelated"],
          },
          /** Removing its complete backing leaves one shared unit short. */
          requested: parseQuantity("1", "piece"),
          /** Admit the unrelated claim while its receipt is still present. */
          createdAtEpochMs: time1,
        });
      }
      await inventory.stock.issue({
        /** Both controls remove the same unrelated physical stock. */
        operationId: "unrelated-shortage",
        /** The physical issue precedes the transfer's Prepare cut. */
        occurredAtEpochMs: time2,
        /** This issue cannot consume the cart's nested contents. */
        from: {
          /** Remove only the separately placed contents item. */
          itemId: "contents",
          /** Preserve the inside claim's actual backing. */
          placementNodeId: "unrelated",
        },
        /** Remove the full unrelated receipt, with no invented deficit stock. */
        amount: stockAmount("1", "piece"),
      });
      /** The single-claim control makes the group shortage exactly the inside claim's shortage. */
      const reservationIds = withUnrelatedClaim ? ["inside", "unrelated"] : ["inside"];
      /** Freeze the expected exact total demand across every lifecycle cut. */
      const requested = parseQuantity(withUnrelatedClaim ? "2" : "1", "piece");
      /** The inside-only control is fully backed; the original shared group is one piece short. */
      const before = await inventory.read.reservationFeasibility();
      expect(before.groups.find(
        /** Select the group whose isolated form identifies the inside claim alone. */
        (group) => group.reservationIds.includes("inside"),
      )).toMatchObject({
        /** Retain the original shared group and its independent one-claim counterpart. */
        reservationIds,
        /** Demand differs only by the optional unrelated claim. */
        requested,
        /** The nested physical piece remains available to the inside claim. */
        fulfillable: parseQuantity("1", "piece"),
        /** No shortage can be attributed to another claim in the isolated case. */
        shortage: parseQuantity(withUnrelatedClaim ? "1" : "0", "piece"),
      });
      /** Prepare must preserve all content rows, not merely their aggregate quantity. */
      const contentsBefore = await inventory.read.positions({ itemId: "contents" });
      /** This exact path establishes the inside selector's pre-Prepare eligibility. */
      const ancestryBefore = await inventory.read.placementAncestry("inner");
      expect(ancestryBefore).toEqual(["inner", "cart", "origin"]);
      /** The authored one-piece carrier fixes both exact publication partitions. */
      const carrierKey = { ...carrierPosition, itemRevisionId: carrier.revisionId };
      const carrierMeasurements = scalarInventoryMeasurements(carrier.primaryAxis.axisId, parseQuantity("1", "piece"));
      /** Native Prepare must retain its bounded route in both reservation controls. */
      const world = canonical ? undefined : vi.spyOn(storage, "readWorld")
        .mockRejectedValue(new Error("Native carrier Prepare requested the whole world."));
      try {
        /** Preparing the carrier reserves transfer stock without moving its physical ancestry. */
        const prepared = await inventory.transfers.prepare({
          /** Keep Prepare's retry identity distinct from the real physical move. */
          operationId: "prepare-carrier",
          /** Read the same claim cut used by the original shared-shortage case. */
          occurredAtEpochMs: time2,
          /** Dispatch later names this exact prepared carrier transfer. */
          transferId: "carrier-transfer",
          /** Dispatch, not Prepare, moves the carrier to transit. */
          transitPlacementNodeId: "transit",
          /** Retain the normal public lifecycle's final destination. */
          destinationPlacementNodeId: "destination",
          /** Transfer the carrier itself without hand-built descendant effects. */
          lines: [{
            /** Bind the only transfer line to the physical carrier. */
            lineId: "carrier",
            /** Use the same exact serialized origin that defines embodiment. */
            from: carrierPosition,
            /** Prepare the complete physical carrier. */
            amount: stockAmount("1", "piece"),
          }],
        });
        expect(prepared.transfer.status).toBe(InventoryTransferStatus.Prepared);
        expect(prepared.transfer.lines[0]?.sourcePosition).toMatchObject(carrierPosition);
        const preparedEffects = prepared.event.stockEffects.map(
          /** Compare complete physical identities and signed vectors independently of event metadata. */
          ({ position, measurementsDelta }) => ({ position, measurementsDelta }),
        );
        expect(preparedEffects).toHaveLength(2);
        expect(preparedEffects).toEqual(expect.arrayContaining([
          { position: carrierKey, measurementsDelta: negateInventoryMeasurements(carrierMeasurements) },
          { position: { ...carrierKey, transferId: "carrier-transfer" }, measurementsDelta: carrierMeasurements },
        ]));
        expect((await inventory.read.positions({ itemId: "carrier" })).map(
          /** A full item partition exposes any free stock left beside the prepared carrier. */
          ({ key, measurements }) => ({ key, measurements }),
        )).toEqual([{ key: { ...carrierKey, transferId: "carrier-transfer" }, measurements: carrierMeasurements }]);
        if (world !== undefined) expect(world).not.toHaveBeenCalled();
      } finally { world?.mockRestore(); }
      expect(await inventory.read.placementAncestry("inner")).toEqual(ancestryBefore);
      expect(await inventory.read.positions({ itemId: "contents" })).toEqual(contentsBefore);
      expect(await inventory.read.reservationFeasibility()).toEqual(before);
      /** Dispatch is the actual physical move; ordinary recording retains the newly short claim. */
      await inventory.transfers.dispatch({
        /** Publish the supported physical move under its own retained identity. */
        operationId: "dispatch-carrier",
        /** The fixed read clock includes this dispatch publication. */
        occurredAtEpochMs: time3,
        /** Move the same carrier whose Prepare left ancestry unchanged. */
        transferId: "carrier-transfer",
      });
      expect(await inventory.read.placementAncestry("inner")).toEqual(["inner", "cart", "transit"]);
      expect((await inventory.read.positions({ itemId: "carrier" })).map(
        /** Dispatch leaves exactly the one carrier in transit and no prepared-origin remainder. */
        ({ key, measurements }) => ({ key, measurements }),
      )).toEqual([{
        key: { ...carrierKey, placementNodeId: "transit", transferId: "carrier-transfer" },
        measurements: carrierMeasurements,
      }]);
      /** Dispatch changes ancestry while preserving every nested stock row and quantity. */
      expect(await inventory.read.positions({ itemId: "contents" })).toEqual(contentsBefore);
      /** The isolated claim now proves its own loss of origin eligibility after the real move. */
      const after = await inventory.read.reservationFeasibility();
      expect(after.groups.find(
        /** Keep the same exact group identity at the post-Dispatch cut. */
        (group) => group.reservationIds.includes("inside"),
      )).toMatchObject({
        /** Both original claims survive in the shared opposition case. */
        reservationIds,
        /** Dispatch records physical truth without silently canceling demand. */
        requested,
        /** Transit stock no longer backs either origin-scoped claim. */
        fulfillable: parseQuantity("0", "piece"),
        /** The isolated inside claim is exactly one piece short; the shared group remains two short. */
        shortage: requested,
      });
    },
  );

  it("never manufactures prepared stock through Record-mode deficits", async () => {
    const inventory = createInventoryOnce({
      catalog: createTabletCatalog(),
      storage: createInMemoryInventoryDurableStorage(),
      deficitPolicy: InventoryDeficitPolicy.Record,
      clock: clockAt(time3),
    });

    await expect(
      inventory.transfers.prepare({
        operationId: "record-mode-empty-prepare",
        occurredAtEpochMs: time1,
        transferId: "RECORD-T",
        transitPlacementNodeId: "TRANSIT",
        destinationPlacementNodeId: "B",
        lines: [
          {
            lineId: "missing",
            from: loosePosition("A"),
            amount: stockAmount("1", "piece"),
          },
        ],
      })
    ).rejects.toThrow(
      "Transfer lifecycle cannot subtract stock that is not currently physical."
    );

    const world = await inventory.read.world();
    expect(world.projection.transfers?.["RECORD-T"]).toBeUndefined();
    expect(
      Object.values(world.projection.positions).filter(
        /** No transfer-bound positive bucket or recorded source deficit may be invented. */
        (position) =>
          position.key.transferId === "RECORD-T" ||
          position.measurements.primary.quantity.amountMinor < 0
      )
    ).toEqual([]);
  });

  // Malformed prepare identity or cross-transfer effects must be rejected before lifecycle truth appears.
  it("rejects duplicate transfer line ids and cross-transfer stock effects", async () => {
    const inventory = createTestInventory();
    const beforeDuplicatePrepare = await inventory.read.world();
    await expect(
      inventory.transfers.prepare({
        operationId: "duplicate-line-prepare",
        occurredAtEpochMs: time1,
        transferId: "DUP-LINE",
        transitPlacementNodeId: "TRANSIT",
        destinationPlacementNodeId: "B",
        lines: [
          {
            lineId: "same",
            from: loosePosition("A"),
            amount: stockAmount("1", "piece"),
          },
          {
            lineId: "same",
            from: loosePosition("A"),
            amount: stockAmount("1", "piece"),
          },
        ],
      })
    ).rejects.toThrow(/duplicate transfer prepare lineid/i);
    expect(await inventory.read.world()).toEqual(beforeDuplicatePrepare);

    const catalog = createTabletCatalog();
    expect(() =>
      createInventoryTransferPrepareEvent({
        catalog,
        operationId: "duplicate-source-prepare",
        occurredAtEpochMs: time1,
        transferId: "DUP-SOURCE",
        transitPlacementNodeId: "TRANSIT",
        destinationPlacementNodeId: "B",
        lines: [
          {
            lineId: "first",
            from: loosePosition("A"),
            amount: stockAmount("1", "piece"),
          },
          {
            lineId: "second",
            from: loosePosition("A"),
            amount: stockAmount("1", "piece"),
          },
        ],
      })
    ).toThrow(/distinct source positions/i);

    const transferBoundFrom = {
      ...loosePosition("A"),
      transferId: "FOREIGN-TRANSFER",
    };
    expect(() =>
      createInventoryTransferPrepareEvent({
        catalog,
        operationId: "reject-transfer-bound-source",
        occurredAtEpochMs: time1,
        transferId: "NEW-TRANSFER",
        transitPlacementNodeId: "TRANSIT",
        destinationPlacementNodeId: "B",
        lines: [
          {
            lineId: "bound-source",
            from: transferBoundFrom,
            amount: stockAmount("1", "piece"),
          },
        ],
      })
    ).toThrow(/transfer-bound stock/i);

    const draft = createInventoryTransferPrepareEvent({
      catalog,
      operationId: "cross-transfer-effect-op",
      occurredAtEpochMs: time1,
      transferId: "T1",
      transitPlacementNodeId: "TRANSIT",
      destinationPlacementNodeId: "B",
      lines: [
        {
          lineId: "one",
          from: loosePosition("A"),
          amount: stockAmount("1", "piece"),
        },
      ],
    });
    const stockEffects = draft.stockEffects.map((effect) =>
      effect.position.transferId === "T1"
        ? { ...effect, position: { ...effect.position, transferId: "T2" } }
        : effect
    );
    expect(() =>
      defineInventoryEvent({
        catalog,
        event: { ...draft, stockEffects, positiveLayerProvenanceTransfers: [] },
      })
    ).toThrow(/different transfer than its lifecycle change/i);
  });

  // Duplicate receipt identity must fail atomically and leave dispatched transfer truth unchanged.
  it("rejects duplicate receipt line ids without changing transfer truth", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "seed-duplicate-receipt",
      occurredAtEpochMs: time0,
      to: loosePosition("A"),
      amount: stockAmount("5", "piece"),
    });
    await inventory.transfers.prepare({
      operationId: "prepare-duplicate-receipt",
      occurredAtEpochMs: time1,
      transferId: "DUP-RECEIVE",
      transitPlacementNodeId: "TRANSIT",
      destinationPlacementNodeId: "B",
      lines: [
        {
          lineId: "line",
          from: loosePosition("A"),
          amount: stockAmount("4", "piece"),
        },
      ],
    });
    await inventory.transfers.dispatch({
      operationId: "dispatch-duplicate-receipt",
      occurredAtEpochMs: time2,
      transferId: "DUP-RECEIVE",
    });
    const before = await inventory.transfers.find({
      transferId: "DUP-RECEIVE",
    });
    const worldBefore = await inventory.read.world();
    await expect(
      inventory.transfers.receive({
        operationId: "receive-duplicate-lines",
        occurredAtEpochMs: time3,
        transferId: "DUP-RECEIVE",
        lines: [
          { lineId: "line", amount: stockAmount("1", "piece") },
          { lineId: "line", amount: stockAmount("1", "piece") },
        ],
      })
    ).rejects.toThrow("Duplicate transfer receive line 'line'.");
    expect(
      await inventory.transfers.find({ transferId: "DUP-RECEIVE" })
    ).toEqual(before);
    expect(await inventory.read.world()).toEqual(worldBefore);
  });

  it("rejects raw lifecycle-less events that touch transfer-bound stock", () => {
    const catalog = createTabletCatalog();
    expect(() =>
      defineInventoryEvent({
        catalog,
        event: {
          eventId: "raw-transfer-bypass-event",
          operationId: "raw-transfer-bypass-operation",
          kind: InventoryEventKind.Issue,
          occurredAtEpochMs: time1,
          stockEffects: [
            {
              itemRevisionId: "item-a-v2",
              position: {
                itemId: "item-a",
                itemRevisionId: "item-a-v2",
                placementNodeId: "TRANSIT",
                transferId: "RAW-T",
              },
              measurementsDelta: negateInventoryMeasurements(
                scalarInventoryMeasurements(
                  "pieces",
                  parseQuantity("1", "piece")
                )
              ),
            },
          ],
          traceabilityChanges: [],
        },
      })
    ).toThrow(/structured transfer lifecycle event/i);
  });

  it("isolates identical concurrent shipments through partial receipt", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "seed-transfer-stock",
      occurredAtEpochMs: time0,
      to: loosePosition("A", { ownerId: "clinic", custodianId: "clinic" }),
      amount: stockAmount("100", "piece"),
    });

    await inventory.transfers.prepare({
      operationId: "prepare-t1",
      occurredAtEpochMs: time1,
      transferId: "T1",
      transitPlacementNodeId: "TRANSIT",
      destinationPlacementNodeId: "B",
      destinationCustodianId: "clinic-b",
      lines: [
        {
          lineId: "tablets",
          from: loosePosition("A", {
            ownerId: "clinic",
            custodianId: "clinic",
          }),
          amount: stockAmount("20", "piece"),
        },
      ],
    });
    await inventory.transfers.prepare({
      operationId: "prepare-t2",
      occurredAtEpochMs: time1,
      transferId: "T2",
      transitPlacementNodeId: "TRANSIT",
      destinationPlacementNodeId: "B",
      destinationCustodianId: "clinic-b",
      lines: [
        {
          lineId: "tablets",
          from: loosePosition("A", {
            ownerId: "clinic",
            custodianId: "clinic",
          }),
          amount: stockAmount("30", "piece"),
        },
      ],
    });

    const sourceAvailability = await inventory.read.availability(
      inventoryStockSelector("item-a", { placementNodeIds: ["A"] }),
      time1
    );
    expect(
      sourceAvailability.revisions[0]?.physicalOnHand.primary.quantity
        .amountMinor
    ).toBe(100);
    expect(
      sourceAvailability.revisions[0]?.unallocatedUsablePhysical.amountMinor
    ).toBe(50);
    await expect(
      inventory.stock.issueByPolicy({
        operationId: "cannot-use-prepared",
        occurredAtEpochMs: time1,
        selector: inventoryStockSelector("item-a", { placementNodeIds: ["A"] }),
        amount: stockAmount("51", "piece"),
        method: InventoryAllocationMethod.Fifo,
      })
    ).rejects.toThrow(
      "Inventory policy has insufficient eligible stock (1 piece shortfall)."
    );

    await inventory.transfers.dispatch({
      operationId: "dispatch-t1",
      occurredAtEpochMs: time2,
      transferId: "T1",
      carrierCustodianId: "carrier",
    });
    await inventory.transfers.dispatch({
      operationId: "dispatch-t2",
      occurredAtEpochMs: time2,
      transferId: "T2",
      carrierCustodianId: "carrier",
    });

    const transitPositions = await inventory.read.positions(
      inventoryStockSelector("item-a", { placementNodeIds: ["TRANSIT"] })
    );
    expect(transitPositions).toHaveLength(2);
    expect(
      transitPositions.map((position) => position.key.transferId).sort()
    ).toEqual(["T1", "T2"]);
    expect(
      transitPositions.every((position) => position.key.ownerId === "clinic")
    ).toBe(true);
    expect(
      transitPositions.every(
        (position) => position.key.custodianId === "carrier"
      )
    ).toBe(true);
    const transitWorld = await inventory.read.world();
    const t1TransitIdentity = Object.entries(
      transitWorld.projection.positions
    ).find(
      /** Find only T1's exact conserved transit bucket. */
      ([, position]) => position.key.transferId === "T1"
    )?.[0];
    expect(t1TransitIdentity).toBeDefined();
    if (t1TransitIdentity === undefined) throw new Error("Missing T1 transit identity.");
    expect(
      transitWorld.projection.positiveLayerStartedAtEpochMsByPositionId[t1TransitIdentity]
    ).toBe(time0);
    const smuggledTransitPosition = transitPositions[0];
    if (smuggledTransitPosition === undefined)
      throw new Error("Missing transit position.");
    await expect(
      inventory.stock.issue({
        operationId: "cannot-smuggle-transfer-position",
        occurredAtEpochMs: time2,
        // Deliberately pass a transfer-bound key to verify issue refuses what its honest type excludes.
        from: smuggledTransitPosition.key as never,
        amount: stockAmount("1", "piece"),
      })
    ).rejects.toThrow(/first-class transfer lifecycle API/i);

    const partial = await inventory.transfers.receive({
      operationId: "receive-t1-five",
      occurredAtEpochMs: time3,
      transferId: "T1",
      lines: [{ lineId: "tablets", amount: stockAmount("5", "piece") }],
    });
    expect(partial.transfer.status).toBe(
      InventoryTransferStatus.PartiallyReceived
    );
    expect(
      partial.transfer.lines[0]?.receivedMeasurements.primary.quantity
        .amountMinor
    ).toBe(5);
    expect(
      (await inventory.transfers.find({ transferId: "T2" }))?.lines[0]
        ?.receivedMeasurements.primary.quantity.amountMinor
    ).toBe(0);

    const publishedAfterPartial = await inventory.read.world();
    const abstractWorld = abstractInventoryState(publishedAfterPartial);
    expect(
      abstractWorld.transfers.find((transfer) => transfer.transferId === "T1")
        ?.status
    ).toBe(InventoryTransferStatus.PartiallyReceived);
    expect(
      abstractWorld.buckets.filter((bucket) => bucket.key.transferId === "T1")
    ).toHaveLength(1);
    expect(
      abstractReservationState(publishedAfterPartial.reservations).reservations
    ).toEqual([]);
    expect(abstractOperationResult(partial).transfer?.status).toBe(
      InventoryTransferStatus.PartiallyReceived
    );

    const transitAfterPartial = await inventory.read.positions(
      inventoryStockSelector("item-a", { placementNodeIds: ["TRANSIT"] })
    );
    const t1 = transitAfterPartial.find(
      (position) => position.key.transferId === "T1"
    );
    const t2 = transitAfterPartial.find(
      (position) => position.key.transferId === "T2"
    );
    expect(t1?.measurements.primary.quantity.amountMinor).toBe(15);
    expect(t2?.measurements.primary.quantity.amountMinor).toBe(30);

    const destination = await inventory.read.positions(
      inventoryStockSelector("item-a", { placementNodeIds: ["B"] })
    );
    expect(destination).toHaveLength(1);
    expect(destination[0]?.key.transferId).toBeUndefined();
    expect(destination[0]?.key.ownerId).toBe("clinic");
    expect(destination[0]?.key.custodianId).toBe("clinic-b");
    expect(destination[0]?.measurements.primary.quantity.amountMinor).toBe(5);
    const receivedWorld = await inventory.read.world();
    const destinationIdentity = Object.entries(
      receivedWorld.projection.positions
    ).find(
      /** Find the ordinary destination bucket produced by partial receipt. */
      ([, position]) => position.key.placementNodeId === "B"
    )?.[0];
    expect(destinationIdentity).toBeDefined();
    if (destinationIdentity === undefined) throw new Error("Missing destination identity.");
    expect(
      receivedWorld.projection.positiveLayerStartedAtEpochMsByPositionId[
        destinationIdentity
      ]
    ).toBe(time0);
  });

  it("stutters exact retries, rejects changed intent, and completes receipt", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "seed-retry",
      occurredAtEpochMs: time0,
      to: loosePosition("A"),
      amount: stockAmount("20", "piece"),
    });
    const prepared = await inventory.transfers.prepare({
      operationId: "prepare-retry",
      occurredAtEpochMs: time1,
      transferId: "TR",
      transitPlacementNodeId: "TRANSIT",
      destinationPlacementNodeId: "B",
      lines: [
        {
          lineId: "line",
          from: loosePosition("A"),
          amount: stockAmount("20", "piece"),
        },
      ],
    });
    const directDispatchDraft = createInventoryTransferDispatchEvent({
      catalog: createTabletCatalog(),
      operationId: "direct-dispatch-builder",
      occurredAtEpochMs: time2,
      transfer: prepared.transfer,
    });
    expect(directDispatchDraft.stockEffects.length).toBeGreaterThan(0);
    const dispatched = await inventory.transfers.dispatch({
      operationId: "dispatch-retry",
      occurredAtEpochMs: time2,
      transferId: "TR",
    });
    const directReceiveDraft = createInventoryTransferReceiveEvent({
      catalog: createTabletCatalog(),
      operationId: "direct-receive-builder",
      occurredAtEpochMs: time3,
      transfer: dispatched.transfer,
      lines: [{ lineId: "line", amount: stockAmount("1", "piece") }],
    });
    expect(directReceiveDraft.stockEffects.length).toBeGreaterThan(0);

    const first = await inventory.transfers.receive({
      operationId: "receive-seven",
      occurredAtEpochMs: time2,
      transferId: "TR",
      lines: [{ lineId: "line", amount: stockAmount("7", "piece") }],
    });
    const replayed = await inventory.transfers.receive({
      operationId: "receive-seven",
      occurredAtEpochMs: time2,
      transferId: "TR",
      lines: [{ lineId: "line", amount: stockAmount("7", "piece") }],
    });
    expect(first.replayed).toBe(false);
    expect(replayed.replayed).toBe(true);
    expect(replayed.event.eventId).toBe(first.event.eventId);
    expect(
      replayed.transfer.lines[0]?.receivedMeasurements.primary.quantity
        .amountMinor
    ).toBe(7);

    await expect(
      inventory.transfers.receive({
        operationId: "receive-seven",
        occurredAtEpochMs: time2,
        transferId: "TR",
        lines: [{ lineId: "line", amount: stockAmount("8", "piece") }],
      })
    ).rejects.toThrow(/changed intent/i);

    const completed = await inventory.transfers.receive({
      operationId: "receive-rest",
      occurredAtEpochMs: time3,
      transferId: "TR",
    });
    expect(completed.transfer.status).toBe(InventoryTransferStatus.Received);
    expect(
      await inventory.read.positions(
        inventoryStockSelector("item-a", { placementNodeIds: ["TRANSIT"] })
      )
    ).toHaveLength(0);
    const destination = await inventory.read.positions(
      inventoryStockSelector("item-a", { placementNodeIds: ["B"] })
    );
    expect(destination[0]?.measurements.primary.quantity.amountMinor).toBe(20);
  });

  it("fails closed when generic correction targets transfer lifecycle truth", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "seed-transfer-correction",
      occurredAtEpochMs: time0,
      to: loosePosition("A"),
      amount: stockAmount("8", "piece"),
    });
    const prepared = await inventory.transfers.prepare({
      operationId: "prepare-transfer-correction",
      occurredAtEpochMs: time1,
      transferId: "CORRECT-T",
      transitPlacementNodeId: "TRANSIT",
      destinationPlacementNodeId: "B",
      lines: [
        {
          lineId: "line",
          from: loosePosition("A"),
          amount: stockAmount("3", "piece"),
        },
      ],
    });

    await expect(
      inventory.stock.correct({
        operationId: "generic-correct-transfer",
        occurredAtEpochMs: time2,
        correctsEventId: prepared.event.eventId,
        reason: "Attempt generic correction of transfer lifecycle truth.",
        replaceWith: (plans) => plans.omit(),
      })
    ).rejects.toThrow(/transfer lifecycle events cannot be corrected/i);
    expect(
      (await inventory.transfers.find({ transferId: "CORRECT-T" }))?.status
    ).toBe(InventoryTransferStatus.Prepared);
  });

  it("releases prepared stock without physical movement and forbids later dispatch", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "seed-release",
      occurredAtEpochMs: time0,
      to: loosePosition("A"),
      amount: stockAmount("10", "piece"),
    });
    const prepared = await inventory.transfers.prepare({
      operationId: "prepare-release",
      occurredAtEpochMs: time1,
      transferId: "REL",
      transitPlacementNodeId: "TRANSIT",
      destinationPlacementNodeId: "B",
      lines: [
        {
          lineId: "line",
          from: loosePosition("A"),
          amount: stockAmount("6", "piece"),
        },
      ],
    });
    const directReleaseDraft = createInventoryTransferReleaseEvent({
      catalog: createTabletCatalog(),
      operationId: "direct-release-builder",
      occurredAtEpochMs: time2,
      transfer: prepared.transfer,
    });
    expect(directReleaseDraft.stockEffects.length).toBeGreaterThan(0);
    let availability = await inventory.read.availability(
      inventoryStockSelector("item-a", { placementNodeIds: ["A"] }),
      time1
    );
    expect(
      availability.revisions[0]?.unallocatedUsablePhysical.amountMinor
    ).toBe(4);

    const released = await inventory.transfers.release({
      operationId: "release",
      occurredAtEpochMs: time2,
      transferId: "REL",
    });
    expect(released.transfer.status).toBe(InventoryTransferStatus.Released);
    availability = await inventory.read.availability(
      inventoryStockSelector("item-a", { placementNodeIds: ["A"] }),
      time2
    );
    expect(
      availability.revisions[0]?.physicalOnHand.primary.quantity.amountMinor
    ).toBe(10);
    expect(
      availability.revisions[0]?.unallocatedUsablePhysical.amountMinor
    ).toBe(10);
    await expect(
      inventory.transfers.dispatch({
        operationId: "dispatch-released",
        occurredAtEpochMs: time3,
        transferId: "REL",
      })
    ).rejects.toThrow(/^Only a prepared transfer can be dispatched\.$/u);
  });

  it("preserves exact lot/package/container/form identity across transit", async () => {
    const inventory = createTestInventory();
    await inventory.stock.receive({
      operationId: "seed-exact-package",
      occurredAtEpochMs: time0,
      to: loosePosition("A", { lotId: "LOT-PACK" }),
      amount: packageAmount(2, "item-a-box-24-v1"),
      lot: { expiresAtEpochMs: 1830297600000 },
    });
    await inventory.transfers.prepare({
      operationId: "prepare-exact-package",
      occurredAtEpochMs: time1,
      transferId: "PACK-T",
      transitPlacementNodeId: "TRANSIT",
      destinationPlacementNodeId: "B",
      lines: [
        {
          lineId: "sealed",
          from: loosePosition("A", {
            lotId: "LOT-PACK",
            packagingRevisionId: "item-a-box-24-v1",
          }),
          amount: packageAmount(1, "item-a-box-24-v1"),
        },
      ],
    });
    await inventory.transfers.dispatch({
      operationId: "dispatch-exact-package",
      occurredAtEpochMs: time2,
      transferId: "PACK-T",
    });
    await inventory.transfers.receive({
      operationId: "receive-exact-package",
      occurredAtEpochMs: time3,
      transferId: "PACK-T",
    });
    const receivedPackage = (
      await inventory.read.positions(
        inventoryStockSelector("item-a", {
          placementNodeIds: ["B"],
          lotIds: ["LOT-PACK"],
        })
      )
    )[0];
    expect(receivedPackage?.key.itemRevisionId).toBe("item-a-v2");
    expect(receivedPackage?.key.packagingRevisionId).toBe("item-a-box-24-v1");
    expect(receivedPackage?.key.lotId).toBe("LOT-PACK");
    expect(receivedPackage?.key.transferId).toBeUndefined();

    await inventory.stock.receive({
      operationId: "seed-exact-container",
      occurredAtEpochMs: time0,
      to: loosePosition("A", {
        lotId: "LOT-TRAY",
        qualifiedDimensions: [{ dimensionId: "grade", valueId: "A" }],
      }),
      amount: stockAmount("6", "piece"),
      lot: { expiresAtEpochMs: 1832976000000 },
    });
    await inventory.transfers.prepare({
      operationId: "prepare-exact-container",
      occurredAtEpochMs: time1,
      transferId: "TRAY-T",
      transitPlacementNodeId: "TRANSIT",
      destinationPlacementNodeId: "C",
      lines: [
        {
          lineId: "tray",
          from: loosePosition("A", {
            lotId: "LOT-TRAY",
            qualifiedDimensions: [{ dimensionId: "grade", valueId: "A" }],
          }),
          amount: stockAmount("6", "piece"),
        },
      ],
    });
    await inventory.transfers.dispatch({
      operationId: "dispatch-exact-container",
      occurredAtEpochMs: time2,
      transferId: "TRAY-T",
      carrierCustodianId: "carrier",
    });
    const transitTray = (
      await inventory.read.positions(
        inventoryStockSelector("item-a", {
          placementNodeIds: ["TRANSIT"],
        })
      )
    )[0];
    expect(transitTray?.key.transferId).toBe("TRAY-T");
    expect(transitTray?.key.placementNodeId).toBe("TRANSIT");
    expect(transitTray?.key.lotId).toBe("LOT-TRAY");
    expect(transitTray?.key.itemRevisionId).toBe("item-a-v2");
    expect(transitTray?.key.qualifiedDimensions).toEqual([
      { dimensionId: "grade", valueId: "A" },
    ]);

    await inventory.transfers.receive({
      operationId: "receive-exact-container",
      occurredAtEpochMs: time3,
      transferId: "TRAY-T",
    });
    const receivedTray = (
      await inventory.read.positions(
        inventoryStockSelector("item-a", {
          placementNodeIds: ["C"],
        })
      )
    )[0];
    expect(receivedTray?.key.transferId).toBeUndefined();
    expect(receivedTray?.key.placementNodeId).toBe("C");
    expect(receivedTray?.key.lotId).toBe("LOT-TRAY");
    expect(receivedTray?.key.itemRevisionId).toBe("item-a-v2");
    expect(receivedTray?.key.qualifiedDimensions).toEqual([
      { dimensionId: "grade", valueId: "A" },
    ]);
  });
});


describe("custody collapse is atomically rejected at the publishing boundary", () => {
  it.each(["destination", "carrier"])("does not publish %s overrides that merge distinct receiving lines", async override => {
    const inventory = createTestInventory();
    const fromA = { ...loosePosition("A"), custodianId: "custodian-a" };
    const fromB = { ...loosePosition("A"), custodianId: "custodian-b" };
    await inventory.stock.receive({ operationId: "seed-a", occurredAtEpochMs: time0, to: fromA, amount: stockAmount("1", "piece") });
    await inventory.stock.receive({ operationId: "seed-b", occurredAtEpochMs: time0, to: fromB, amount: stockAmount("1", "piece") });
    const preparation = { operationId: "prepare-collapsed", occurredAtEpochMs: time1, transferId: "collapse-transfer", transitPlacementNodeId: "T", destinationPlacementNodeId: "B",
      lines: [{ lineId: "a", from: fromA, amount: stockAmount("1", "piece") }, { lineId: "b", from: fromB, amount: stockAmount("1", "piece") }] };
    if (override === "destination") {
      const before = await inventory.read.world();
      await expect(inventory.transfers.prepare({ ...preparation, destinationCustodianId: "destination" })).rejects.toThrow("destination positions would collapse distinct transfer lines");
      expect(await inventory.read.world()).toEqual(before);
    } else {
      await inventory.transfers.prepare(preparation);
      const before = await inventory.read.world();
      await expect(inventory.transfers.dispatch({ operationId: "dispatch-collapsed", occurredAtEpochMs: time1, transferId: "collapse-transfer", carrierCustodianId: "carrier" })).rejects.toThrow("Inventory event repeats stock position");
      expect(await inventory.read.world()).toEqual(before);
    }
  });

  it("uses published catalogue definitions for canonical transfer attempts and every lifecycle action", async () => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonicalForwardingStorage(backing);
    const inventory = createInventoryOnce({ storage, catalog: createTabletCatalog(), clock: clockAt(time3) });
    expect("commitSegmentedStockEvent" in storage).toBe(false);
    await inventory.stock.receive({
      operationId: "transfer-catalog-base", occurredAtEpochMs: time0,
      to: loosePosition("unrelated"), amount: stockAmount("1", "piece"),
    });
    const item = defineScalarInventoryItem({
      itemId: "published-transfer", revisionId: "published-transfer-v1", axisId: "pieces", unit: "piece",
    });
    const peer = defineScalarInventoryItem({
      itemId: item.itemId, revisionId: "published-transfer-v2", axisId: "pieces", unit: "piece",
    });
    await inventory.catalog.extend({
      operationId: "transfer-catalog-append", occurredAtEpochMs: time0,
      extension: { itemRevisions: [item, peer], activeItemRevisionIds: { "published-transfer": item.revisionId } },
    });
    const from = { itemId: item.itemId, placementNodeId: "A" };
    await inventory.stock.receive({
      operationId: "transfer-catalog-stock", occurredAtEpochMs: time0, itemRevisionId: item.revisionId,
      to: from, amount: stockAmount("10", "piece"),
    });
    await inventory.stock.receive({
      operationId: "transfer-catalog-stock-v2", occurredAtEpochMs: time0, itemRevisionId: peer.revisionId,
      to: from, amount: stockAmount("10", "piece"),
    });
    /** Capture the publication fence used by the first prepare attempt. */
    const beforePrepare = backing.readSegmentedStockHead();
    /** Retain the genuine peer publication's new fence before the prepare can retry. */
    let peerHead: ReturnType<typeof backing.readSegmentedStockHead> | undefined;
    /** Count prepare attempts independently of the peer's own canonical begin call. */
    const prepareFences: {
      /** World revision captured by this prepare plan. */
      readonly baseRevision: number;
      /** Definition commitment captured by the same plan. */
      readonly catalogCommitment: string;
    }[] = [];
    /** Retain actual stale-publication errors instead of inferring a conflict from final stock. */
    const prepareConflicts: InventoryWorldRevisionConflictError[] = [];
    /** Exactly one later prepare attempt should create its durable operation. */
    const prepareCreates: boolean[] = [];
    /** Preserve the real adapter's atomic admission and conflict behavior. */
    const begin = storage.begin.bind(storage);
    /** Interleave one public catalogue extension before the first prepare admission. */
    const interleaving = vi.spyOn(storage, "begin").mockImplementation(async input => {
      if (input.operationId !== "transfer-catalog-prepare") return begin(input);
      prepareFences.push({
        /** Record the authored prepare's captured physical publication. */
        baseRevision: input.baseRevision,
        /** Record the exact catalogue used to interpret that attempt. */
        catalogCommitment: input.plan.catalogCommitment,
      });
      if (prepareFences.length === 1) {
        await inventory.catalog.extend({
          /** The peer has a separate operation identity and is excluded from prepare accounting. */
          operationId: "transfer-catalog-peer",
          /** A valid earlier occurrence still creates a later durable publication. */
          occurredAtEpochMs: time0,
          /** Change the default revision selected by the held transfer line. */
          extension: {
            /** Both revisions already have physical backing; the peer now selects the second. */
            activeItemRevisionIds: {
              /** The retried Prepare must resolve this changed pointer. */
              [item.itemId]: peer.revisionId,
            },
          },
        });
        peerHead = backing.readSegmentedStockHead();
      }
      try {
        /** A successful second attempt must retain the original transfer operation exactly once. */
        const result = await begin(input);
        prepareCreates.push(result.created);
        return result;
      } catch (error) {
        if (error instanceof InventoryWorldRevisionConflictError) prepareConflicts.push(error);
        throw error;
      }
    });
    try {
      const prepared = await inventory.transfers.prepare({
        operationId: "transfer-catalog-prepare", occurredAtEpochMs: time1, transferId: "CATALOG-T",
        transitPlacementNodeId: "TRANSIT", destinationPlacementNodeId: "B",
        lines: [{ lineId: "stock", from, amount: stockAmount("6", "piece") }],
      });
      expect(prepared.transfer.status).toBe(InventoryTransferStatus.Prepared);
      expect(prepared.transfer.lines[0]?.sourcePosition.itemRevisionId).toBe(peer.revisionId);
      if (peerHead === undefined) throw new Error("The catalogue peer did not publish.");
      expect(peerHead.worldRevision).toBe(beforePrepare.worldRevision + 1);
      expect(prepareFences).toEqual([{
        /** The first prepare used the actual pre-peer publication. */
        baseRevision: beforePrepare.worldRevision,
        /** Its catalogue commitment was captured before the peer's extension. */
        catalogCommitment: beforePrepare.catalogRoot,
      }, {
        /** The admitted attempt replanned against the peer's published revision. */
        baseRevision: peerHead.worldRevision,
        /** The successful attempt uses the post-extension catalogue commitment. */
        catalogCommitment: peerHead.catalogRoot,
      }]);
      expect(prepareConflicts.map(
        /** The real adapter must reject the stale attempt at its original publication fence. */
        (error) => [error.expectedRevision, error.actualRevision],
      )).toEqual([[beforePrepare.worldRevision, peerHead.worldRevision]]);
      expect(prepareCreates).toEqual([true]);
    } finally {
      interleaving.mockRestore();
    }
    expect((await inventory.catalog.activeItem(peer.itemId)).revisionId).toBe(peer.revisionId);
    const dispatched = await inventory.transfers.dispatch({
      operationId: "transfer-catalog-dispatch", occurredAtEpochMs: time2, transferId: "CATALOG-T",
    });
    expect(dispatched.transfer.status).toBe(InventoryTransferStatus.InTransit);
    const received = await inventory.transfers.receive({
      operationId: "transfer-catalog-receive", occurredAtEpochMs: time3, transferId: "CATALOG-T",
      lines: [{ lineId: "stock", amount: stockAmount("6", "piece") }],
    });
    expect(received.transfer.status).toBe(InventoryTransferStatus.Received);
    /** Receive must leave one destination row with the complete six-piece quantity. */
    const destinationRows = await inventory.read.positions({
      /** Select the newly published item used by every lifecycle action. */
      itemId: item.itemId,
      /** Receiving places the completed movement at this exact destination. */
      placementNodeIds: ["B"],
    });
    expect(destinationRows).toHaveLength(1);
    expect(destinationRows[0]?.key.itemRevisionId).toBe(peer.revisionId);
    expect(destinationRows[0]?.measurements.primary.quantity).toEqual(parseQuantity("6", "piece"));
    /** Published definitions also authorize a facade reopened without a configured catalogue. */
    const reopened = createInventoryOnce({ storage, clock: clockAt(time3) });
    await reopened.transfers.prepare({
      operationId: "transfer-catalog-release-prepare", occurredAtEpochMs: time3, transferId: "CATALOG-REL",
      transitPlacementNodeId: "TRANSIT", destinationPlacementNodeId: "B",
      lines: [{ lineId: "stock", from, amount: stockAmount("4", "piece") }],
    });
    const released = await reopened.transfers.release({
      operationId: "transfer-catalog-release", occurredAtEpochMs: time3, transferId: "CATALOG-REL",
    });
    expect(released.transfer.status).toBe(InventoryTransferStatus.Released);
    const sourceRows = await reopened.read.positions({ itemId: item.itemId, placementNodeIds: ["A"] });
    expect(sourceRows).toHaveLength(2);
    expect(sourceRows.map((row) => [row.key, row.measurements.primary.quantity])).toEqual(expect.arrayContaining([
      [{ ...from, itemRevisionId: item.revisionId }, parseQuantity("10", "piece")],
      [{ ...from, itemRevisionId: peer.revisionId }, parseQuantity("4", "piece")],
    ]));
    expect(sourceRows.every((row) => row.key.transferId === undefined)).toBe(true);
  });

  it("replays authored prepare intent without active-item resolution or clock reads after a revision changes", async () => {
    const backing = createInMemoryInventoryDurableStorage();
    const storage = canonicalForwardingStorage(backing);
    const dimensions = [
      { dimensionId: "grade", description: "Physical grade." },
      { dimensionId: "color", description: "Physical color." },
    ];
    const firstItem = defineScalarInventoryItem({
      itemId: "prepare-intent", revisionId: "prepare-intent-v1",
      axisId: "pieces", unit: "piece", qualifiedDimensions: dimensions,
    });
    const firstCatalog = defineInventoryCatalog({
      itemRevisions: [firstItem], activeItemRevisionIds: { "prepare-intent": firstItem.revisionId },
    });
    const inventory = createInventoryOnce({ storage, catalog: firstCatalog, clock: clockAt(time3) });
    /** Independently owned source rows share a placement and reverse the authored dimension order. */
    const sources = [
      {
        /** Both sources retain the same physical item. */
        itemId: firstItem.itemId,
        /** Shared placement cannot distinguish the retry lines by itself. */
        placementNodeId: "A",
        /** This owner keeps an exact source key distinct from the other row. */
        ownerId: "one",
        /** Opposite authored orders preserve the same semantic dimension set. */
        qualifiedDimensions: [
          {
            /** Physical dimension in this source's deliberately authored order. */
            dimensionId: "grade",
            /** The physical value remains fixed across retries and source rows. */
            valueId: "a",
          },
          {
            /** Physical dimension in this source's deliberately authored order. */
            dimensionId: "color",
            /** The physical value remains fixed across retries and source rows. */
            valueId: "blue",
          },
        ],
      },
      {
        /** Both sources retain the same physical item. */
        itemId: firstItem.itemId,
        /** Shared placement cannot distinguish the retry lines by itself. */
        placementNodeId: "A",
        /** This owner keeps an exact source key distinct from the other row. */
        ownerId: "two",
        /** Opposite authored orders preserve the same semantic dimension set. */
        qualifiedDimensions: [
          {
            /** Physical dimension in this source's deliberately authored order. */
            dimensionId: "color",
            /** The physical value remains fixed across retries and source rows. */
            valueId: "blue",
          },
          {
            /** Physical dimension in this source's deliberately authored order. */
            dimensionId: "grade",
            /** The physical value remains fixed across retries and source rows. */
            valueId: "a",
          },
        ],
      },
    ];
    for (const [index, source] of sources.entries()) {
      await inventory.stock.receive({
        operationId: "prepare-intent-seed-" + index, occurredAtEpochMs: time0,
        to: source, amount: stockAmount("2", "piece"),
      });
    }
    /** These authored fields stay fixed while active definitions, lifecycle state and semantic set order change. */
    const command = {
      /** Retained prepare identity reused by exact and changed-intent retries. */
      operationId: "prepare-authored",
      /** Original physical preparation time remains independent of the later record clock. */
      occurredAtEpochMs: time1,
      /** The same transfer lifecycle owns every retry. */
      transferId: "AUTHORED-T",
      /** Dispatch moves the prepared stock through this exact transit placement. */
      transitPlacementNodeId: "TRANSIT",
      /** The receiving destination remains part of frozen intent. */
      destinationPlacementNodeId: "B",
      /** The rejection control deliberately changes this destination custody identity. */
      destinationCustodianId: "destination",
      /** Actor attribution belongs to the retained command. */
      actorId: "operator",
      /** Preserve authored source-party attribution. */
      sourcePartyId: "source-party",
      /** Preserve authored receiving-party attribution. */
      destinationPartyId: "destination-party",
      /** Preserve the original shipping reference. */
      sourceReference: "shipping-note",
      /** Preserve the stated reason for preparation. */
      reason: "dispatch stock",
      /** Keep the caller's metadata fixed across replay. */
      metadata: {
        /** Distinguish this authored-intent witness from other transfer fixtures. */
        purpose: "authored-prepare",
      },
      /** Reordering these records preserves each authored line identity. */
      lines: sources.map(
        /** Attach stable line identity to independently owned source rows. */
        (from, index) => ({
          /** Line identity survives array and qualified-dimension set reordering. */
          lineId: index === 0 ? "line-b" : "line-a",
          /** Preserve source ownership and exact qualified dimensions. */
          from,
          /** Prepare one exact piece from each selected source. */
          amount: stockAmount("1", "piece"),
        }),
      ),
    };
    const prepared = await inventory.transfers.prepare(command);
    const nextItem = defineScalarInventoryItem({
      itemId: firstItem.itemId, revisionId: "prepare-intent-v2",
      axisId: "pieces", unit: "piece", qualifiedDimensions: dimensions,
    });
    await inventory.catalog.extend({
      operationId: "prepare-intent-advance", occurredAtEpochMs: time2,
      extension: { itemRevisions: [nextItem], activeItemRevisionIds: { "prepare-intent": nextItem.revisionId } },
    });
    const currentCatalog = defineInventoryCatalog({
      itemRevisions: [firstItem, nextItem], activeItemRevisionIds: { "prepare-intent": nextItem.revisionId },
    });
    const clock = clockAt(time3);
    const reopened = createInventoryOnce({ storage, catalog: currentCatalog, clock });
    const dispatched = await reopened.transfers.dispatch({
      operationId: "prepare-intent-dispatch", occurredAtEpochMs: time2, transferId: "AUTHORED-T",
    });
    const before = await storage.readWorld();
    /** Reordering semantic sets must not alter authored intent. */
    const reordered = {
      ...command,
      lines: [...command.lines].reverse().map(line => ({
        ...line, from: { ...line.from, qualifiedDimensions: [...line.from.qualifiedDimensions].reverse() },
      })),
    };
    // Canonical replay reads its current world for transfer state; it does not resolve the active item again.
    const activeReads = vi.spyOn(InventoryCatalog.prototype, "activeItem");
    const clockReads = vi.spyOn(clock, "nowEpochMs").mockImplementation(() => {
      throw new Error("Prepare retry consulted the clock.");
    });
    try {
      const replayed = await reopened.transfers.prepare(reordered);
      expect(replayed.replayed).toBe(true);
      expect(replayed.receipt).toEqual(prepared.receipt);
      expect(replayed.event).toEqual(prepared.event);
      expect(replayed.transfer).toEqual(dispatched.transfer);
      expect(replayed.event.stockEffects.every(effect => effect.itemRevisionId === firstItem.revisionId)).toBe(true);
      await expect(reopened.transfers.prepare({
        ...reordered, destinationCustodianId: "changed-destination",
      })).rejects.toThrow("changed intent");
      expect(activeReads).not.toHaveBeenCalled();
      expect(clockReads).not.toHaveBeenCalled();
    } finally {
      activeReads.mockRestore();
      clockReads.mockRestore();
    }
    expect(await storage.readWorld()).toEqual(before);
  });
});
