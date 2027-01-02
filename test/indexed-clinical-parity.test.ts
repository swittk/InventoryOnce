import { describe, expect, it, vi } from "vitest";
import {
  createInventoryOnce, defineInventoryCatalog, defineInventoryItem, defineScalarInventoryItem,
  InventoryCountStatus, InventoryMeasurementAxisRole, InventoryMeasurementRequirement,
  measuredStockAmount, negateInventoryMeasurements, packageAmount, parseQuantity, publishInventoryCatalogExtension, stockAmount, unitCode,
  type InventoryOnceCorrectInput,
} from "../src/index.js";
import { InMemoryInventoryDurableStorage, InventoryDurableOperationState, InventoryWorldRevisionConflictError, type InventoryDurableStorage } from "../src/storage-api.js";
import { canonicalForwardingStorage, clockAt, createTestInventory, loosePosition, time0, time1, time2, time3 } from "./test-fixtures.js";

/** Observe the accepted publisher, not merely an optional native method invocation. */
function observeStockPublicationRoute(storage: InMemoryInventoryDurableStorage, canonical: boolean) {
  /** Native results identify whether the stock event actually committed there. */
  const native = vi.spyOn(storage, "commitSegmentedStockEvent");
  /** Canonical acceptance uses the base Begin rather than the native segmented Begin. */
  const begun = vi.spyOn(storage, "begin");
  /** Both native retained plans and canonical plans finish through this durable stage. */
  const completed = vi.spyOn(storage, "complete");
  /** Check only the command under test; fixture setup may use the same adapter. */
  return async (operationId: string): Promise<void> => {
    if (canonical) {
      expect(begun.mock.calls.some(([input]) => input.operationId === operationId)).toBe(true);
      const index = completed.mock.calls.findIndex(([id]) => id === operationId);
      const result = completed.mock.results[index];
      if (result?.type !== "return") throw new Error("Canonical stock publication did not complete.");
      expect(await result.value).toMatchObject({ operationId });
    } else {
      const index = native.mock.calls.findIndex(([input]) => input.operationId === operationId);
      const result = native.mock.results[index];
      if (result?.type !== "return") throw new Error("Native stock publication did not return.");
      expect(await result.value).toMatchObject({ event: { operationId }, replayed: false });
      expect(begun.mock.calls.some(([input]) => input.operationId === operationId)).toBe(false);
    }
  };
}

/** Exact piece observation used by both publication routes. */
function observed(quantity: string) {
  return {
    /** Count exactly this many pieces on the fixture's primary axis. */
    primary: {
      /** Select the fixture's piece-count axis. */
      axisId: "pieces",
      /** Retain the exact parsed quantity observed on that axis. */
      quantity: parseQuantity(quantity, "piece"),
    },
    /** This scalar item has no independently measured axes to observe. */
    independent: [],
  };
}

/** Exercise one real receipt/return/count history through the unchanged facade. */
async function clinicalWorkflow(storage: InventoryDurableStorage) {
  const inventory = createTestInventory(storage);
  const firstPosition = loosePosition("store", { lotId: "lot-a" });
  const secondPosition = loosePosition("store", { lotId: "lot-b" });
  const receipt = await inventory.stock.receiveMany({ operationId: "receive", occurredAtEpochMs: time0, lines: [
    { to: firstPosition, amount: stockAmount("10", "piece"), lot: { expiresAtEpochMs: time3 } },
    { to: secondPosition, amount: stockAmount("4", "piece"), lot: { expiresAtEpochMs: time3 + 1 } },
  ] });
  const start = await inventory.counts.start({ operationId: "start", countId: "count", startedAtEpochMs: time1,
    selector: { itemId: "item-a", placementNodeIds: ["store"], lotIds: ["lot-a"] } });
  /** Count the exact lot position published by the receipt before accepting its measurement. */
  const key = (await inventory.read.positions({ itemId: "item-a", lotIds: ["lot-a"] }))[0]?.key;
  if (key === undefined) throw new Error("Clinical receipt did not create the lot-a position.");
  const observe = await inventory.counts.observe({ operationId: "observe", countId: "count", observedAtEpochMs: time1,
    observations: [{ position: key, measurements: observed("8") }] });
  await inventory.stock.issue({ operationId: "later-issue", occurredAtEpochMs: time2, from: firstPosition, amount: stockAmount("1", "piece") });
  await inventory.stock.issue({ operationId: "late-record", occurredAtEpochMs: time1, from: firstPosition, amount: stockAmount("1", "piece") });
  const returned = await inventory.stock.receive({ operationId: "return", occurredAtEpochMs: time2, to: firstPosition,
    amount: stockAmount("2", "piece"), lot: { expiresAtEpochMs: time3 }, metadata: { receiptCostEvidence: "original-return-source" } });
  const reconcile = await inventory.counts.reconcile({ operationId: "reconcile", countId: "count", completedAtEpochMs: time3 });
  expect(reconcile.event?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-1", "piece"));
  expect((await inventory.read.positions({ itemId: "item-a", lotIds: ["lot-a"] }))[0]?.measurements.primary.quantity).toEqual(parseQuantity("9", "piece"));
  const matching = await inventory.counts.replaceAbsolute({ operationId: "matching", countId: "matching", occurredAtEpochMs: time3,
    selector: { itemId: "item-a", placementNodeIds: ["store"], lotIds: ["lot-b"] }, observedMeasurements: observed("4") });
  const surplus = await inventory.counts.replaceAbsolute({ operationId: "surplus", countId: "surplus", occurredAtEpochMs: time3,
    selector: { itemId: "item-a", placementNodeIds: ["store"], lotIds: ["lot-a"] }, observedMeasurements: observed("11"),
    metadata: { declaredAdditionalStockCost: { total: 12, currency: "THB" } } });
  const retry = await createTestInventory(storage).counts.replaceAbsolute({ operationId: "surplus", countId: "surplus", occurredAtEpochMs: time3,
    selector: { itemId: "item-a", placementNodeIds: ["store"], lotIds: ["lot-a"] }, observedMeasurements: observed("11"),
    metadata: { declaredAdditionalStockCost: { total: 12, currency: "THB" } } });
  expect(retry).toEqual({ ...surplus, replayed: true });
  return {
    /** Atomic receipt of both lots and their retained expiry definitions. */
    receipt,
    /** Frozen expected stock for the first lot at the count start. */
    start,
    /** Exact observed measurements retained for the count. */
    observe,
    /** Returned stock with its original receipt-cost evidence. */
    returned,
    /** Count discrepancy committed against the observed occurrence-time stock. */
    reconcile,
    /** Matching stock completes its count lifecycle without a physical event. */
    matching,
    /** Surplus stock publishes the positive discrepancy and its retained metadata. */
    surplus,
    /** A reopened facade must return the same surplus result as an exact replay. */
    retry,
  };
}

describe("indexed clinical publication parity", () => {
  it.each([false, true])("replays equivalent parsed receipt quantities (canonical=%s)", async (canonical) => {
    const storage = new InMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
    const command = { operationId: "normalized-receive", occurredAtEpochMs: time0,
      to: loosePosition("store"), amount: stockAmount("2", "piece") };
    const assertPublication = observeStockPublicationRoute(storage, canonical);
    const first = await inventory.stock.receive(command);
    await assertPublication(command.operationId);
    const head = storage.readSegmentedStockHead();
    expect(await inventory.stock.receive({ ...command, amount: stockAmount("+02", "piece") })).toEqual({ ...first, replayed: true });
    await expect(inventory.stock.receive({ ...command, amount: stockAmount("3", "piece") })).rejects.toThrow("changed intent");
    expect(storage.readSegmentedStockHead()).toEqual(head);
  });

  it.each([false, true])("replays the normalized placement destination (canonical=%s)", async (canonical) => {
    const storage = new InMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
    const amount = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "place-seed", occurredAtEpochMs: time0, to: loosePosition("store"), amount });
    await inventory.stock.detach({ operationId: "place-detach", occurredAtEpochMs: time1, from: loosePosition("store"), amount });
    const from = (await inventory.read.positions({ itemId: "item-a" }))[0]?.key;
    if (from === undefined) throw new Error("Detached stock was not published.");
    const command = { operationId: "normalized-place", occurredAtEpochMs: time2, from, amount, into: " store-b " };
    const assertPublication = observeStockPublicationRoute(storage, canonical);
    const first = await inventory.stock.place(command);
    await assertPublication(command.operationId);
    const head = storage.readSegmentedStockHead();
    expect(await inventory.stock.place({ ...command, into: "store-b" })).toEqual({ ...first, replayed: true });
    await expect(inventory.stock.place({ ...command, into: "store-c" })).rejects.toThrow("changed intent");
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect((await inventory.read.positions({ itemId: "item-a" }))[0]?.key.placementNodeId).toBe("store-b");
  });

  it.each([false, true])("replays the default embodiment identity and retains its presence (canonical=%s)", async (canonical) => {
    const storage = new InMemoryInventoryDurableStorage();
    const inventory = createTestInventory(canonical ? canonicalForwardingStorage(storage) : storage);
    const amount = stockAmount("1", "piece");
    await inventory.stock.receive({ operationId: "individualize-seed", occurredAtEpochMs: time0, to: loosePosition("store"), amount });
    const command = { operationId: "normalized-individualize", occurredAtEpochMs: time1, from: loosePosition("store"), amount,
      serialId: "SERIAL", asPlacementNode: {} };
    const assertPublication = observeStockPublicationRoute(storage, canonical);
    const first = await inventory.stock.individualize(command);
    await assertPublication(command.operationId);
    expect(await inventory.read.placementNode("SERIAL")).toMatchObject({
      definition: { nodeId: "SERIAL", embodiedBy: { itemId: "item-a", serialId: "SERIAL" } },
    });
    const head = storage.readSegmentedStockHead();
    expect(await inventory.stock.individualize({ ...command, asPlacementNode: { nodeId: "SERIAL" } })).toEqual({ ...first, replayed: true });
    await expect(inventory.stock.individualize({ ...command, asPlacementNode: { nodeId: "OTHER" } })).rejects.toThrow("changed intent");
    await expect(inventory.stock.individualize({ operationId: command.operationId, occurredAtEpochMs: command.occurredAtEpochMs,
      from: command.from, amount, serialId: command.serialId })).rejects.toThrow("changed intent");
    expect(storage.readSegmentedStockHead()).toEqual(head);
  });
  it("matches canonical quantities, lot ownership, count rows, journal and receipts exactly", async () => {
    const canonical = new InMemoryInventoryDurableStorage();
    const indexed = new InMemoryInventoryDurableStorage();
    /** Completed base-protocol writes identify the canonical publication owner. */
    const canonicalCompletions = vi.spyOn(canonical, "complete");
    /** Any base-protocol Begin would show an unintended indexed fallback. */
    const indexedBegins = vi.spyOn(indexed, "begin");
    /** Returned stock receipts establish native acceptance, beyond merely calling the optional method. */
    const indexedStock = vi.spyOn(indexed, "commitSegmentedStockEvent");
    /** Returned count receipts establish native acceptance for eventless lifecycle writes. */
    const indexedCounts = vi.spyOn(indexed, "commitSegmentedCountOperation");
    const expected = await clinicalWorkflow(canonicalForwardingStorage(canonical));
    const world = vi.spyOn(indexed, "readWorld").mockRejectedValue(new Error("Indexed clinical workflow requested the world."));
    const actual = await clinicalWorkflow(indexed);
    expect(actual).toEqual(expected);
    expect(indexedBegins).not.toHaveBeenCalled();
    const received = indexedStock.mock.calls.findIndex(([input]) => input.operationId === "receive");
    const receivedResult = indexedStock.mock.results[received];
    if (receivedResult?.type !== "return") throw new Error("Native receipt did not return a publication result.");
    expect(await receivedResult.value).toMatchObject({ event: { operationId: "receive" } });
    const started = indexedCounts.mock.calls.findIndex(([input]) => input.operationId === "start");
    const startedResult = indexedCounts.mock.results[started];
    if (startedResult?.type !== "return") throw new Error("Native count start did not return a publication result.");
    expect(await startedResult.value).toMatchObject({ receipt: { operationId: "start" } });
    for (const operationId of ["receive", "start"]) {
      const completion = canonicalCompletions.mock.calls.findIndex(([id]) => id === operationId);
      const completed = canonicalCompletions.mock.results[completion];
      if (completed?.type !== "return") throw new Error("Canonical operation did not finish through the base protocol.");
      expect(await completed.value).toMatchObject({ operationId });
      expect((await canonical.readOperation(operationId))?.state).toBe(InventoryDurableOperationState.Completed);
    }
    expect(world).not.toHaveBeenCalled();
    world.mockRestore();
    expect(await indexed.readWorld()).toEqual(await canonical.readWorld());
  });
});

/** Named physical axes prevent the two string quantities from being exchanged at call sites. */
interface TransferMeasuredAmountInput {
  /** Exact primary piece quantity supplied to the public amount constructor. */
  readonly primaryValue: string;
  /** Exact independent kilogram quantity supplied to the same constructor. */
  readonly weightValue: string;
}

/** Keep transfer primary-piece and independent-kilogram text separate until the public amount constructor validates it. */
function transferMeasuredAmount({ primaryValue, weightValue }: TransferMeasuredAmountInput) {
  return measuredStockAmount(primaryValue, "piece", [{
    /** Independent measurement declared by the transfer fixture's frozen item. */
    axisId: "weight",
    /** Preserve the caller's exact decimal spelling for the retry comparison. */
    value: weightValue,
    /** Physical unit of the independently measured weight. */
    unit: "kg",
  }]);
}

describe("public retry and read capability parity", () => {

  it.each(["matching", "changed", "absent"] as const)("resolves the terminal native placement conflict from retained intent (%s)", async (outcome) => {
    const storage = new InMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.placement.move({
      operationId: "terminal-moving-node", occurredAtEpochMs: time0, nodeId: "moving", into: "origin",
    });
    await inventory.placement.move({
      operationId: "terminal-destination-node", occurredAtEpochMs: time0, nodeId: "other", into: "destination",
    });
    const command = {
      /** Every attempted publication must retain this exact requested move. */
      operationId: "terminal-placement", occurredAtEpochMs: time1, nodeId: "moving", into: "destination",
    };
    /** Preserve the real native publisher for accepted concurrent operations. */
    const commitPlacement = storage.commitSegmentedPlacementChange.bind(storage);
    /** A competing facade publishes through the same accepted adapter contract. */
    const peer = createTestInventory(storage);
    /** Do not inject a second conflict into the peer's own publication. */
    let publishingPeer = false;
    /** Count real competing publications observed by the bounded retry owner. */
    let conflicts = 0;
    /** Retain the final peer fence to detect any extra publication by the losing caller. */
    let peerHead = storage.readSegmentedStockHead();
    const native = vi.spyOn(storage, "commitSegmentedPlacementChange").mockImplementation(async (input) => {
      if (publishingPeer || input.operationId !== command.operationId) return commitPlacement(input);
      const before = storage.readSegmentedStockHead();
      conflicts += 1;
      publishingPeer = true;
      try {
        if (conflicts === 8 && outcome !== "absent") {
          await peer.placement.move({
            ...command,
            ...(outcome === "changed" ? { reason: "Different retained peer intent." } : {}),
          });
        } else {
          await peer.placement.move({
            operationId: "terminal-peer-" + conflicts, occurredAtEpochMs: time1,
            nodeId: "peer", into: "peer-room-" + conflicts,
          });
        }
      } finally {
        publishingPeer = false;
      }
      peerHead = storage.readSegmentedStockHead();
      // The adapter reports the actual competing publication, including the final matching winner.
      throw new InventoryWorldRevisionConflictError(before.worldRevision, peerHead.worldRevision);
    });
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Native placement retry requested the world."));
    try {
      if (outcome === "matching") {
        const replay = await inventory.placement.move(command);
        const retained = await storage.readOperation(command.operationId);
        expect(retained?.state).toBe(InventoryDurableOperationState.Completed);
        expect(replay.replayed).toBe(true);
        expect(replay.receipt).toEqual(retained?.receipt);
        expect(replay.event).toEqual(retained?.event);
      } else {
        await expect(inventory.placement.move(command)).rejects.toThrow(
          outcome === "changed" ? "changed intent" : "could not freeze a current placement revision",
        );
        expect((await storage.readOperation(command.operationId))?.state).toBe(
          outcome === "changed" ? InventoryDurableOperationState.Completed : undefined,
        );
      }
      expect(conflicts).toBe(8);
      expect(storage.readSegmentedStockHead()).toEqual(peerHead);
      expect(storage.readPlacementSegment().parentNodeId("moving")).toBe(outcome === "absent" ? "origin" : "destination");
      expect(world).not.toHaveBeenCalled();
    } finally {
      native.mockRestore();
      world.mockRestore();
    }
  });

  it.each([
    [false, false], [false, true], [true, false], [true, true],
  ] as const)("replays inferred receipt packaging (canonical=%s, explicit first=%s)", async (canonical, explicitFirst) => {
    const storage = new InMemoryInventoryDurableStorage();
    const route = canonical ? canonicalForwardingStorage(storage) : storage;
    const inventory = createTestInventory(route);
    /** Both declarations identify the current revision's exact twenty-four-piece package. */
    const packagingRevisionId = "item-a-box-24-v1";
    const omitted = loosePosition("store");
    const explicit = loosePosition("store", {
      /** Redundant with the exact revision already supplied by packageAmount. */
      packagingRevisionId,
    });
    const command = {
      /** One receipt identity shared by both equivalent package declarations. */
      operationId: "package-receipt",
      /** Same physical receipt time on original submission and retry. */
      occurredAtEpochMs: time0,
      /** Exercise either authored form as the original retained intent. */
      to: explicitFirst ? explicit : omitted,
      /** This exact package revision supplies identity when the position omits it. */
      amount: packageAmount(1, packagingRevisionId),
    };
    const assertPublication = observeStockPublicationRoute(storage, canonical);
    const first = await inventory.stock.receive(command);
    await assertPublication(command.operationId);
    expect(first.event.stockEffects[0]?.position.packagingRevisionId).toBe(packagingRevisionId);
    expect(first.event.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("24", "piece"));
    /** A reopened facade must replay without publishing another physical receipt. */
    const reopened = createTestInventory(route);
    const head = storage.readSegmentedStockHead();
    const rows = storage.readPositionSegment().positionsByPlacement("store");
    expect(await reopened.stock.receive({
      ...command,
      /** Switch only between the omitted and explicit matching package identity. */
      to: explicitFirst ? omitted : explicit,
    })).toEqual({ ...first, replayed: true });
    const conflicting = {
      ...command,
      /** A different real package is a conflict, not a redundant declaration. */
      to: loosePosition("store", {
        /** The other retained package contains twenty pieces instead of twenty-four. */
        packagingRevisionId: "item-a-box-20-v1",
      }),
    };
    await expect(reopened.stock.receive(conflicting)).rejects.toThrow(/changed intent|packaging revision/i);
    await expect(reopened.stock.receive({
      ...conflicting,
      /** A fresh operation must reject the same physical package conflict before retaining anything. */
      operationId: "conflicting-package-receipt",
    })).rejects.toThrow("Stock position packaging revision differs from package amount.");
    expect(await storage.readOperation("conflicting-package-receipt")).toBeUndefined();
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(storage.readPositionSegment().positionsByPlacement("store")).toEqual(rows);
  });

  it.each([
    [false, false], [false, true], [true, false], [true, true],
  ] as const)("replays the effective unpack destination (canonical=%s, explicit first=%s)", async (canonical, explicitFirst) => {
    const storage = new InMemoryInventoryDurableStorage();
    const route = canonical ? canonicalForwardingStorage(storage) : storage;
    const inventory = createTestInventory(route);
    /** One intact package has enough stock for exactly one in-place unpack. */
    const from = loosePosition("store", {
      /** Unpack always names the exact frozen package being opened. */
      packagingRevisionId: "item-a-box-24-v1",
    });
    await inventory.stock.receive({
      /** Establish the package through the ordinary receipt producer. */
      operationId: "unpack-seed",
      /** Package receipt precedes its physical opening. */
      occurredAtEpochMs: time0,
      /** Retain the exact source placement and package identity. */
      to: from,
      /** One package supplies twenty-four loose pieces. */
      amount: packageAmount(1, "item-a-box-24-v1"),
    });
    const command = {
      /** The same operation identity must recognize the effective destination. */
      operationId: "in-place-unpack",
      /** Fixed physical opening time. */
      occurredAtEpochMs: time1,
      /** Exact intact package stock consumed by this opening. */
      from,
      /** Open the one package present at the source. */
      packageCount: 1,
    };
    const assertPublication = observeStockPublicationRoute(storage, canonical);
    const first = await inventory.stock.unpack(explicitFirst ? {
      ...command,
      /** Explicitly naming the source leaves the contents in the same place. */
      toPlacementNodeId: "store",
    } : command);
    await assertPublication(command.operationId);
    const head = storage.readSegmentedStockHead();
    const rows = storage.readPositionSegment().positionsByPlacement("store");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key.packagingRevisionId).toBeUndefined();
    expect(rows[0]?.measurements.primary.quantity).toEqual(parseQuantity("24", "piece"));
    const reopened = createTestInventory(route);
    expect(await reopened.stock.unpack(explicitFirst ? command : {
      ...command,
      /** This declaration is equivalent to the original omitted destination. */
      toPlacementNodeId: "store",
    })).toEqual({ ...first, replayed: true });
    await expect(reopened.stock.unpack({
      ...command,
      /** A genuinely different destination changes the retained physical intent. */
      toPlacementNodeId: "elsewhere",
    })).rejects.toThrow("changed intent");
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(storage.readPositionSegment().positionsByPlacement("store")).toEqual(rows);
    expect(storage.readPositionSegment().positionsByPlacement("elsewhere")).toEqual([]);
  });

  it("returns the same escaped lot-identity order through native, canonical and snapshot reads", async () => {
    const storage = new InMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    for (const lotId of ['"', "A"]) {
      await inventory.stock.receive({
        /** Each retained lot master originates from a real public receipt. */
        operationId: "lot-order-" + lotId,
        /** Both lots exist at the same occurrence cut. */
        occurredAtEpochMs: time0,
        /** Quoted and alphabetic identifiers differ under raw versus encoded identity ordering. */
        to: loosePosition("store", {
          /** Exact item-scoped identity being compared. */
          lotId,
        }),
        /** Positive stock ensures the lot has a supported physical producer. */
        amount: stockAmount("1", "piece"),
        /** Publish a real lot master with the receipt. */
        lot: {
          /** Same metadata on both lots keeps identity as the ordering difference. */
          expiresAtEpochMs: time3,
        },
      });
    }
    const otherItem = defineScalarInventoryItem({
      itemId: "item-b", revisionId: "lot-order-item-b-v1", axisId: "pieces", unit: "piece",
    });
    await inventory.catalog.extend({ operationId: "lot-order-other-item", occurredAtEpochMs: time0,
      extension: { itemRevisions: [otherItem], activeItemRevisionIds: { "item-b": otherItem.revisionId } } });
    await inventory.stock.receive({ operationId: "lot-order-other-lot", occurredAtEpochMs: time0,
      to: { itemId: "item-b", placementNodeId: "store", lotId: "OTHER" }, amount: stockAmount("1", "piece"),
      lot: { expiresAtEpochMs: time3 } });
    const snapshot = await inventory.read.snapshot();
    const head = storage.readSegmentedStockHead();
    expect(storage.readInventoryCatalogSnapshot(head.catalogRoot)).toEqual((await storage.readWorld()).catalog);
    expect(snapshot.lots().map((lot) => lot.definition.itemId).sort()).toEqual(["item-a", "item-a", "item-b"]);
    const expected = snapshot.lots("item-a");
    expect(expected.map((lot) => lot.definition.lotId)).toEqual(["A", '"']);
    const canonical = createTestInventory(canonicalForwardingStorage(storage));
    expect(await canonical.read.lots("item-a")).toEqual(expected);
    expect(await canonical.read.lots()).toEqual(snapshot.lots());
    /** Native listing must use the metadata reader while preserving the canonical order. */
    const listings = vi.spyOn(storage, "listSegmentedLots");
    const world = vi.spyOn(storage, "readWorld").mockRejectedValue(new Error("Native lot listing read the complete world."));
    expect(await inventory.read.stockOverview(["item-a"], time3)).toEqual(snapshot.stockOverview(["item-a"], time3));
    expect(await inventory.read.datedPositions(["item-a"], time3)).toEqual(snapshot.datedPositions(["item-a"], time3));
    expect(await inventory.read.lots("item-a")).toEqual(expected);
    expect(await inventory.read.lots()).toEqual(snapshot.lots());
    expect(await inventory.read.lots("item-a", ["A", "A", "OTHER"])).toEqual([expected[0]]);
    expect(listings).toHaveBeenCalledWith("item-a", ["A", "A", "OTHER"]);
    expect(world).not.toHaveBeenCalled();
  });

  it("falls back for a missing position reader and keeps complete availability indexed", async () => {
    const storage = new InMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    await inventory.stock.receive({
      /** Publish physical supply for the availability comparison. */
      operationId: "availability-seed",
      /** Supply predates the reservation. */
      occurredAtEpochMs: time0,
      /** Exact selected physical pool. */
      to: loosePosition("store", { lotId: "selected" }),
      /** Availability must report all five real pieces. */
      amount: stockAmount("5", "piece"),
    });
    await inventory.stock.receive({
      /** Publish a distinguishable retained-revision pool through the public receipt owner. */
      operationId: "availability-retained-seed",
      /** Both revision pools exist before the later availability cut. */
      occurredAtEpochMs: time0,
      /** Keep placement constant so revision selection alone distinguishes the pools. */
      to: loosePosition("store"),
      /** Explicitly retain the inactive definition while item-a-v2 stays active. */
      itemRevisionId: "item-a-v1",
      /** Seven retained-revision pieces differ from the five active-revision pieces. */
      amount: stockAmount("7", "piece"),
    });
    await inventory.reservations.reserve({
      /** Retain an actual claim so the comparison includes reservation evidence. */
      operationId: "availability-reserve",
      /** Stable claim identity present on both adapter routes. */
      reservationId: "availability-claim",
      /** Freeze the claim to the receipt's current item definition. */
      itemRevisionId: "item-a-v2",
      /** Broad claim within the same selected location. */
      selector: {
        /** Item whose published stock supplies the claim. */
        itemId: "item-a",
        /** Restrict the claim to the selected physical pool. */
        placementNodeIds: ["store"],
      },
      /** Two of the five pieces are requested. */
      requested: parseQuantity("2", "piece"),
      /** The claim is active at the later availability cut. */
      createdAtEpochMs: time1,
    });
    const selector = {
      /** Omit itemRevisionIds so native availability must discover the physical revision. */
      itemId: "item-a",
      /** Keep the query within the seeded physical pool. */
      placementNodeIds: ["store"],
    };
    /** The implicit selector must retain both physical revision pools. */
    const expected = (await inventory.read.snapshot()).availability(selector, time2);
    expect(expected.revisions).toHaveLength(2);
    /** Keep the existing active-revision claim oracle independent of revision ordering. */
    const activeExpected = expected.revisions.find(
      /** Locate the claim's frozen active definition within the complete summary. */
      (revision) => revision.itemRevisionId === "item-a-v2",
    );
    expect(activeExpected?.physicalOnHand.primary.quantity).toEqual(parseQuantity("5", "piece"));
    expect(activeExpected?.broadRequested).toEqual(parseQuantity("2", "piece"));
    expect(activeExpected?.broadReservationIds).toEqual(["availability-claim"]);
    /** Expose the reservation and metadata capabilities, omitting only the optional position reader. */
    const partial = {
      ...canonicalForwardingStorage(storage),
      /** Shared native publication fence. */
      readSegmentedStockHead: storage.readSegmentedStockHead.bind(storage),
      /** Exact catalogue definitions at the captured fence. */
      readInventoryCatalogRecords: storage.readInventoryCatalogRecords.bind(storage),
      /** Existing catalogue relationship queries. */
      queryInventoryCatalogRecords: storage.queryInventoryCatalogRecords.bind(storage),
      /** Native physical-pool planning remains available independently of direct position reads. */
      readSegmentedStockPool: storage.readSegmentedStockPool.bind(storage),
      /** Existing direct-contents planning capability. */
      readSegmentedDirectContents: storage.readSegmentedDirectContents.bind(storage),
      /** Native topology reader does not imply a native position reader. */
      readPlacementSegment: storage.readPlacementSegment.bind(storage),
      /** Preserve the real optional stock publisher. */
      commitSegmentedStockEvent: storage.commitSegmentedStockEvent.bind(storage),
      /** Exact current reservation and retained operation lookup. */
      readSegmentedReservationState: storage.readSegmentedReservationState.bind(storage),
      /** Native active-reservation query capability. */
      querySegmentedReservations: storage.querySegmentedReservations.bind(storage),
      /** Preserve the real optional reservation publisher. */
      commitSegmentedReservationOperation: storage.commitSegmentedReservationOperation.bind(storage),
      /** Retain the complete metadata capability set. */
      readSegmentedLotDefinition: storage.readSegmentedLotDefinition.bind(storage),
      /** Exact placement metadata reader. */
      readSegmentedPlacementNode: storage.readSegmentedPlacementNode.bind(storage),
      /** Exact embodied-resource lookup. */
      readSegmentedEmbodimentNodeId: storage.readSegmentedEmbodimentNodeId.bind(storage),
      /** Existing placement metadata listing. */
      listSegmentedPlacementNodes: storage.listSegmentedPlacementNodes.bind(storage),
      /** Existing lot metadata listing. */
      listSegmentedLots: storage.listSegmentedLots.bind(storage),
      /** Exact first-class transfer lookup. */
      readSegmentedTransfer: storage.readSegmentedTransfer.bind(storage),
      /** Exact lifecycle dependencies for a retained revision. */
      readSegmentedRevisionDependencies: storage.readSegmentedRevisionDependencies.bind(storage),
      /** Exact committed-event lookup. */
      readSegmentedEvent: storage.readSegmentedEvent.bind(storage),
    };
    const expectedScoped = await createTestInventory(canonicalForwardingStorage(storage)).read.scoped({
      selector, atEpochMs: time2,
    });
    /** Select the inactive revision so replacing this request with the active pointer cannot pass. */
    const exactSelector = {
      ...selector,
      /** The explicit retained definition differs from the catalogue's active item-a-v2. */
      itemRevisionIds: ["item-a-v1"],
    };
    /** Canonical materialization supplies the independent exact-revision comparison. */
    const expectedExact = await createTestInventory(canonicalForwardingStorage(storage)).read.scoped({
      /** Only the seven-piece retained-revision pool belongs in this result. */
      selector: exactSelector,
      /** Evaluate after both public receipts and the active-revision claim. */
      atEpochMs: time2,
    });
    expect(expectedExact.activeItemRevisionId).toBe("item-a-v2");
    expect(expectedExact.revisions.map(
      /** No active-revision summary may replace or accompany the selected retained revision. */
      (revision) => revision.itemRevisionId,
    )).toEqual(["item-a-v1"]);
    expect(expectedExact.revisions[0]?.physicalOnHand.primary.quantity).toEqual(parseQuantity("7", "piece"));
    const world = vi.spyOn(storage, "readWorld");
    expect(await createTestInventory(partial).read.availability(selector, time2)).toEqual(expected);
    expect(world).toHaveBeenCalledTimes(1);
    world.mockClear();
    expect(await createTestInventory(partial).read.scoped({ selector, atEpochMs: time2 })).toEqual(expectedScoped);
    expect(world).not.toHaveBeenCalled();
    world.mockRejectedValue(new Error("Explicit-revision scoped availability read the whole world."));
    expect(await createTestInventory(partial).read.scoped({ selector: exactSelector, atEpochMs: time2 })).toEqual(expectedExact);
    expect(world).not.toHaveBeenCalled();
    world.mockRejectedValue(new Error("Complete native availability read the whole world."));
    const positions = vi.spyOn(storage, "readPositionSegment");
    const complete = {
      ...partial,
      /** Adding the one missing reader makes the native capability set complete. */
      readPositionSegment: storage.readPositionSegment.bind(storage),
    };
    const reader = createTestInventory(complete).read;
    expect((await inventory.read.itemWork("item-a")).reservations.map(row => row.reservationId)).toEqual(["availability-claim"]);
    expect(await reader.availability(selector, time2)).toEqual(expected);
    expect(positions).not.toHaveBeenCalled();
    expect(await reader.summaryAndAvailability(selector, time2)).toEqual({
      summary: await reader.summary(selector), availability: expected,
    });
    const lot = { selector: { ...selector, lotIds: ["selected"] }, atEpochMs: time2 };
    const fromPools = await createTestInventory(partial).read.scoped(lot);
    const pools = vi.spyOn(storage, "readSegmentedStockPool");
    expect(await inventory.read.scoped(lot)).toEqual(fromPools);
    expect(pools.mock.calls.map(([input]) => input.itemRevisionId)).toEqual(["item-a-v2"]);
    expect(world).not.toHaveBeenCalled();
  });

  it.each([
    [false, false], [false, true], [true, false], [true, true],
  ] as const)("bootstraps configured definitions after eventless receipts (canonical=%s, count first=%s)", async (canonical, countFirst) => {
    const storage = new InMemoryInventoryDurableStorage();
    const route = canonical ? canonicalForwardingStorage(storage) : storage;
    const tea = defineScalarInventoryItem({
      /** Stable configured item not yet present in durable catalogue truth. */
      itemId: "tea",
      /** First immutable definition eligible for bootstrap. */
      revisionId: "tea-v1",
      /** The configured item is measured as a count. */
      axisId: "pieces",
      /** Physical primary unit used by the first receipt. */
      unit: "piece",
    });
    const catalog = defineInventoryCatalog({
      /** Keep bootstrap configuration separate from the initially empty durable catalogue. */
      itemRevisions: [tea],
      /** Configured active pointer used only until durable definitions exist. */
      activeItemRevisionIds: {
        /** Select the initial configured tea definition. */
        tea: tea.revisionId,
      },
    });
    const inventory = createInventoryOnce({
      /** Configured definitions remain available after eventless catalogue receipts. */
      catalog,
      /** Exercise both complete native and canonical adapter routes. */
      storage: route,
      /** Fixed record time is later than every command occurrence in this fixture. */
      clock: clockAt(time3),
    });
    const initial = storage.readSegmentedStockHead();
    const empty = {
      /** First real eventless catalogue receipt. */
      operationId: "empty-extension",
      /** Empty declarations have a valid physical command timestamp. */
      occurredAtEpochMs: time0,
      /** No definition is introduced by this declaration. */
      extension: {},
    };
    const first = await publishInventoryCatalogExtension({
      ...empty,
      /** Use the standalone public producer without passing the facade's configured catalogue. */
      storage: route,
      /** Preserve the same deterministic durable cut as the facade. */
      clock: clockAt(time3),
    });
    expect(first.published).toBe(false);
    expect(first.event).toBeUndefined();
    const secondCommand = {
      ...empty,
      /** A distinct public call must retain another eventless receipt. */
      operationId: "second-empty-extension",
    };
    const second = await inventory.catalog.extend(secondCommand);
    expect(second.published).toBe(false);
    expect(second.event).toBeUndefined();
    for (const operationId of [empty.operationId, secondCommand.operationId]) {
      expect((await storage.readOperation(operationId))?.state).toBe(InventoryDurableOperationState.Completed);
    }
    const afterEmpty = storage.readSegmentedStockHead();
    expect(afterEmpty.worldRevision).toBe(initial.worldRevision + 2);
    expect(afterEmpty.recordSequence).toBe(initial.recordSequence);
    expect(afterEmpty.catalogRoot).toBe(initial.catalogRoot);
    expect(await inventory.catalog.extend(empty)).toEqual({ ...first, replayed: true });
    expect(await inventory.catalog.extend(secondCommand)).toEqual({ ...second, replayed: true });
    expect(storage.readSegmentedStockHead()).toEqual(afterEmpty);
    expect((await inventory.catalog.activeItem("tea")).revisionId).toBe(tea.revisionId);
    /** Observe each bootstrap producer independently while the canonical route remains a real control. */
    const bootstrapWorld = vi.spyOn(route, "readWorld");
    if (!canonical) bootstrapWorld.mockRejectedValue(new Error("Indexed bootstrap requested the whole world."));
    if (countFirst) {
      // Count start is another supported eventless producer and must also admit configured bootstrap.
      const started = await inventory.counts.start({
        /** Freeze an empty count before any physical receipt exists. */
        operationId: "bootstrap-count-start",
        /** Stable count identity retained by its eventless start. */
        countId: "bootstrap-count",
        /** Discover the configured active revision without requiring an existing stock row. */
        selector: {
          /** Configured item whose empty physical scope is counted. */
          itemId: "tea",
          /** Same placement where the later physical receipt arrives. */
          placementNodeIds: ["store"],
        },
        /** The count starts before the first receipt. */
        startedAtEpochMs: time1,
      });
      expect(started.count.status).toBe(InventoryCountStatus.Started);
      expect(started.event).toBeUndefined();
      expect((await storage.readOperation("bootstrap-count-start"))?.state).toBe(InventoryDurableOperationState.Completed);
      expect(storage.readSegmentedStockHead().recordSequence).toBe(initial.recordSequence);
      if (canonical) expect(bootstrapWorld).toHaveBeenCalled();
      else expect(bootstrapWorld).not.toHaveBeenCalled();
      bootstrapWorld.mockClear();
    }
    /** Both receipts omit a revision so durable active selection remains observable. */
    const teaPosition = {
      /** Stable tea identity shared by the competing catalogue configurations. */
      itemId: "tea",
      /** Ordinary known placement receiving the physical stock. */
      placementNodeId: "store",
    };
    const received = await inventory.stock.receive({
      /** First physical event must use the still-eligible configured definition. */
      operationId: "bootstrap-tea",
      /** Physical receipt follows the optional count start. */
      occurredAtEpochMs: time2,
      /** Exact item and placement without an explicit revision override. */
      to: teaPosition,
      /** Primary unit is taken from tea-v1. */
      amount: stockAmount("1", "piece"),
    });
    if (canonical) expect(bootstrapWorld).toHaveBeenCalled();
    else expect(bootstrapWorld).not.toHaveBeenCalled();
    bootstrapWorld.mockRestore();
    expect(received.event.stockEffects[0]?.position.itemRevisionId).toBe(tea.revisionId);
    const published = storage.readSegmentedStockHead();
    expect(published.catalogRoot).not.toBe(initial.catalogRoot);
    expect(published.recordSequence).toBe(initial.recordSequence + 1);
    /** A conflicting local configuration cannot replace definitions already published by bootstrap. */
    const competingTea = defineScalarInventoryItem({
      /** Same stable identity makes the configured active choice conflict with durable truth. */
      itemId: "tea",
      /** Unpublished revision must never become the implicit receipt owner. */
      revisionId: "tea-v2",
      /** Retain the same measurement axis while making its unit observably different. */
      axisId: "pieces",
      /** This unit would reject the piece receipt if the wrong catalogue were selected. */
      unit: "box",
    });
    const conflictingConfiguration = createInventoryOnce({
      /** New configuration is deliberately not explicitly published. */
      catalog: defineInventoryCatalog({
        /** Only the unpublished alternative is present in this local configuration. */
        itemRevisions: [competingTea],
        /** Local active choice must yield to the durable active pointer. */
        activeItemRevisionIds: {
          /** Select the incompatible configured alternative only in local configuration. */
          tea: competingTea.revisionId,
        },
      }),
      /** Reuse the durable owner containing the accepted tea-v1 catalogue. */
      storage: route,
      /** Keep the opposition receipt at a valid record-time cut. */
      clock: clockAt(time3),
    });
    expect((await conflictingConfiguration.catalog.activeItem("tea")).revisionId).toBe(tea.revisionId);
    const opposed = await conflictingConfiguration.stock.receive({
      /** Distinct physical receipt tests durable catalogue precedence. */
      operationId: "durable-tea-wins",
      /** Latest physical occurrence in this fixture. */
      occurredAtEpochMs: time3,
      /** Omit an explicit revision so the durable active pointer must defeat local configuration. */
      to: teaPosition,
      /** Only the durable tea-v1 definition accepts this primary unit. */
      amount: stockAmount("1", "piece"),
    });
    expect(opposed.event.stockEffects[0]?.position.itemRevisionId).toBe(tea.revisionId);
    expect(storage.readSegmentedStockHead().catalogRoot).toBe(published.catalogRoot);
    expect(storage.readPositionSegment().positionsByPlacement("store").map((row) => row.measurements.primary.quantity))
      .toEqual([parseQuantity("2", "piece")]);
  });

  it.each([false, true])("replays normalized transfer decimals after active-revision changes (canonical=%s)", /** Retained intent precedes current definitions while canonical result acquisition remains valid. */ async (canonical) => {
    const storage = new InMemoryInventoryDurableStorage();
    const route = canonical ? canonicalForwardingStorage(storage) : storage;
    const item = defineInventoryItem({
      ...defineScalarInventoryItem({
        /** Stable identity shared by the two active revisions. */
        itemId: "weighed",
        /** Original definition frozen into the prepared transfer. */
        revisionId: "weighed-v1",
        /** Primary axis counts pieces. */
        axisId: "pieces",
        /** Primary unit used by the original stock and prepare command. */
        unit: "piece",
      }),
      /** The retry must normalize independently measured decimal text as well as the primary value. */
      independentAxes: [{
        /** Stable independent physical measurement. */
        axisId: "weight",
        /** Weight is measured separately from the primary count. */
        role: InventoryMeasurementAxisRole.Independent,
        /** Fixed physical unit for the independent measurements. */
        unit: unitCode("kg"),
        /** Every physical leg supplies the measured weight. */
        requirement: InventoryMeasurementRequirement.Required,
      }],
    });
    const catalog = defineInventoryCatalog({
      /** Retain the original measured item before any stock is written. */
      itemRevisions: [item],
      /** Original active revision selected by commands that omit itemRevisionId. */
      activeItemRevisionIds: {
        /** Select the first measured revision. */
        weighed: item.revisionId,
      },
    });
    const inventory = createTestInventory(route, catalog);
    const from = {
      /** Stable item identity; no explicit item revision masks the active-pointer check. */
      itemId: item.itemId,
      /** Physical source of the prepared transfer. */
      placementNodeId: "store",
    };
    await inventory.stock.receive({
      /** Establish real measured source stock before prepare. */
      operationId: "measured-transfer-seed",
      /** Supply exists before the transfer is prepared. */
      occurredAtEpochMs: time0,
      /** Exact selected physical source. */
      to: from,
      /** Four pieces and ten kilograms leave sufficient exact stock for the requested leg. */
      amount: transferMeasuredAmount({
        /** Primary piece text, kept independent of the weight spelling. */
        primaryValue: "4",
        /** Independent kilogram text for this exact retry intent. */
        weightValue: "10.00",
      }),
    });
    const line = {
      /** Stable lifecycle line identity across every retry. */
      lineId: "stock",
      /** Omit an explicit revision so the original prepare resolves the active definition. */
      from,
      /** Original primary and independent spellings retained by the first call. */
      amount: transferMeasuredAmount({
        /** Primary piece text, kept independent of the weight spelling. */
        primaryValue: "1",
        /** Independent kilogram text for this exact retry intent. */
        weightValue: "2.50",
      }),
    };
    const command = {
      /** One prepare identity shared by all equivalent retry spellings. */
      operationId: "measured-transfer-prepare",
      /** Lifecycle identity retained across the active catalogue change. */
      transferId: "measured-transfer",
      /** Physical preparation time precedes the catalogue activation. */
      occurredAtEpochMs: time1,
      /** Exact transit partition retained in the original transfer intent. */
      transitPlacementNodeId: "transit",
      /** Exact final destination retained in the original transfer intent. */
      destinationPlacementNodeId: "destination",
      /** One exact measured source leg. */
      lines: [line],
    };
    const first = await inventory.transfers.prepare(command);
    /** Authored quantities determine both legs before any replay result becomes an oracle. */
    const preparedMeasurements = {
      primary: { axisId: "pieces", quantity: parseQuantity("1", "piece") },
      independent: [{ axisId: "weight", quantity: parseQuantity("2.50", "kg") }],
    };
    expect(first.event.stockEffects).toHaveLength(2);
    expect(first.event.stockEffects.map(
      /** Compare every key dimension and both signed physical measurements. */
      ({ position, measurementsDelta }) => ({ position, measurementsDelta }),
    )).toEqual(expect.arrayContaining([
      { position: { ...from, itemRevisionId: item.revisionId },
        measurementsDelta: negateInventoryMeasurements(preparedMeasurements) },
      { position: { ...from, itemRevisionId: item.revisionId, transferId: command.transferId },
        measurementsDelta: preparedMeasurements },
    ]));
    const equivalent = {
      ...command,
      /** Whitespace, a plus sign and leading zeros preserve both exact quantities and their scales. */
      lines: [{
        ...line,
        /** Keep one piece and 2.50 kilograms while changing only decimal spelling. */
        amount: transferMeasuredAmount({
          /** Primary piece text, kept independent of the weight spelling. */
          primaryValue: "  +001 ",
          /** Independent kilogram text for this exact retry intent. */
          weightValue: " +02.50 ",
        }),
      }],
    };
    const beforeReplay = storage.readSegmentedStockHead();
    expect(await inventory.transfers.prepare(equivalent)).toEqual({ ...first, replayed: true });
    await expect(inventory.transfers.prepare({
      ...command,
      /** A real primary-quantity change must not be normalized into the retained intent. */
      lines: [{
        ...line,
        /** Change only the named physical axis under comparison. */
        amount: transferMeasuredAmount({
          /** Primary piece text, kept independent of the weight spelling. */
          primaryValue: "2",
          /** Independent kilogram text for this exact retry intent. */
          weightValue: "2.50",
        }),
      }],
    })).rejects.toThrow("changed intent");
    await expect(inventory.transfers.prepare({
      ...command,
      /** A real independent-quantity change also changes the physical transfer intent. */
      lines: [{
        ...line,
        /** Change only the named physical axis under comparison. */
        amount: transferMeasuredAmount({
          /** Primary piece text, kept independent of the weight spelling. */
          primaryValue: "1",
          /** Independent kilogram text for this exact retry intent. */
          weightValue: "3.50",
        }),
      }],
    })).rejects.toThrow("changed intent");
    expect(storage.readSegmentedStockHead()).toEqual(beforeReplay);
    const nextRevision = defineInventoryItem({
      ...item,
      /** New immutable active definition must not reinterpret the old prepare. */
      revisionId: "weighed-v2",
      /** Change the active primary unit so a lookup during replay would be observable. */
      primaryAxis: {
        ...item.primaryAxis,
        /** New stock uses boxes, while the old transfer remains frozen in pieces. */
        unit: unitCode("box"),
      },
    });
    await inventory.catalog.extend({
      /** Publish a real later activation rather than editing catalogue state in the fixture. */
      operationId: "activate-weighed-v2",
      /** Activation follows the physical transfer preparation. */
      occurredAtEpochMs: time2,
      /** Append and activate the new immutable definition through the public catalogue API. */
      extension: {
        /** Preserve the original revision while adding its successor. */
        itemRevisions: [nextRevision],
        /** Future unqualified commands select the new unit. */
        activeItemRevisionIds: {
          /** Activate the successor for this stable item. */
          weighed: nextRevision.revisionId,
        },
      },
    });
    expect((await inventory.catalog.activeItem(item.itemId)).revisionId).toBe(nextRevision.revisionId);
    const afterActivation = storage.readSegmentedStockHead();
    /** Exact retained transfer intent must resolve before any current catalogue lookup. */
    const definitions = vi.spyOn(storage, "readInventoryCatalogRecords").mockImplementation(() => {
      throw new Error("Transfer replay queried current catalogue definitions.");
    });
    /** Native replay needs no world; canonical replay legitimately acquires one completed result world. */
    const resultWorld = vi.spyOn(storage, "readWorld");
    if (!canonical) resultWorld.mockRejectedValue(new Error("Native transfer replay materialized the current catalogue."));
    try {
      const reopened = createInventoryOnce({
        /** A new facade has only the durable owner and no configured old catalogue. */
        storage: route,
        /** Retained replay does not need a new physical occurrence time. */
        clock: clockAt(time3),
      });
      expect(await reopened.transfers.prepare(equivalent)).toEqual({ ...first, replayed: true });
      expect(resultWorld).toHaveBeenCalledTimes(canonical ? 1 : 0);
      resultWorld.mockClear();
      expect(await reopened.transfers.prepare(command)).toEqual({ ...first, replayed: true });
      expect(resultWorld).toHaveBeenCalledTimes(canonical ? 1 : 0);
      resultWorld.mockClear();
      await expect(reopened.transfers.prepare({
        ...command,
        /** A later active revision must not hide a changed primary quantity. */
        lines: [{
          ...line,
          /** Change only the named physical axis under comparison. */
          amount: transferMeasuredAmount({
            /** Primary piece text, kept independent of the weight spelling. */
            primaryValue: "2",
            /** Independent kilogram text for this exact retry intent. */
            weightValue: "2.50",
          }),
        }],
      })).rejects.toThrow("changed intent");
      expect(resultWorld).not.toHaveBeenCalled();
      expect(storage.readSegmentedStockHead()).toEqual(afterActivation);
      expect(definitions).not.toHaveBeenCalled();
    } finally {
      resultWorld.mockRestore();
      definitions.mockRestore();
    }
  });
});


/** Historical replacements retain the same inferred package identity as their ordinary physical producers. */
describe("historical package intent parity", () => {
  it.each([
    [false, false], [false, true], [true, false], [true, true],
  ] as const)("replays equivalent replacement receipt packaging (canonical=%s, explicit first=%s)", async (canonical, explicitFirst) => {
    const storage = new InMemoryInventoryDurableStorage();
    const route = canonical ? canonicalForwardingStorage(storage) : storage;
    const inventory = createTestInventory(route);
    const packagingRevisionId = "item-a-box-24-v1";
    const omitted = loosePosition("corrected-store");
    const explicit = loosePosition("corrected-store", { packagingRevisionId });
    /** Replace a genuine two-package receipt with the one package that physically arrived. */
    const original = await inventory.stock.receive({ operationId: "original-package-receipt", occurredAtEpochMs: time0,
      to: explicit, amount: packageAmount(2, packagingRevisionId) });
    const command: InventoryOnceCorrectInput = {
      /** One correction identity shared by equivalent authored package spellings. */
      operationId: "correct-package-receipt",
      /** Time the receipt discrepancy is recorded. */
      occurredAtEpochMs: time2,
      /** Preserve the real receipt as the historical correction target. */
      correctsEventId: original.event.eventId,
      /** The physical receipt contained one package instead of two. */
      reason: "Correct the receipt to one package.",
      /** Build the replacement through the public ordinary receipt producer. */
      replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0,
        to: explicitFirst ? explicit : omitted, amount: packageAmount(1, packagingRevisionId) }),
    };
    const nativePublication = vi.spyOn(storage, "commitSegmentedStockEvent");
    const canonicalBegin = vi.spyOn(storage, "begin");
    try {
      const first = await inventory.stock.correct(command);
      expect(first.event.correctionReplacement?.stockEffects).toHaveLength(1);
      expect(first.event.correctionReplacement?.stockEffects[0]?.position.packagingRevisionId).toBe(packagingRevisionId);
      expect(first.event.correctionReplacement?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("24", "piece"));
      if (canonical) {
        expect(nativePublication).not.toHaveBeenCalled();
        expect(canonicalBegin.mock.calls.some(([input]) => input.operationId === command.operationId)).toBe(true);
      } else {
        /** A returned native receipt establishes acceptance, beyond merely attempting the optional publisher. */
        const call = nativePublication.mock.calls.findIndex(([input]) => input.operationId === command.operationId);
        const result = nativePublication.mock.results[call];
        if (result?.type !== "return") throw new Error("Native correction did not return a publication result.");
        expect(await result.value).toMatchObject({ event: { operationId: command.operationId } });
        expect(canonicalBegin).not.toHaveBeenCalled();
      }
      const reopened = createTestInventory(route);
      const head = storage.readSegmentedStockHead();
      const rows = await reopened.read.positions({ itemId: "item-a" });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.key).toEqual({ itemId: "item-a", itemRevisionId: "item-a-v2", placementNodeId: "corrected-store", packagingRevisionId });
      expect(rows[0]?.measurements.primary.quantity).toEqual(parseQuantity("24", "piece"));
      const retained = await storage.readOperation(command.operationId);
      expect(retained?.state).toBe(InventoryDurableOperationState.Completed);
      expect(await reopened.stock.correct({
        ...command,
        /** Switch only the redundant package declaration while retaining the same physical replacement. */
        replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0,
          to: explicitFirst ? omitted : explicit, amount: packageAmount(1, packagingRevisionId) }),
      })).toEqual({ ...first, replayed: true });
      /** A different real package identity still conflicts with the amount's exact package. */
      const mismatched = loosePosition("corrected-store", { packagingRevisionId: "item-a-box-20-v1" });
      await expect(reopened.stock.correct({
        ...command,
        /** A retained operation must reject a genuinely different package declaration. */
        replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0, to: mismatched, amount: packageAmount(1, packagingRevisionId) }),
      })).rejects.toThrow(/changed intent|packaging revision/i);
      await expect(reopened.stock.correct({
        ...command,
        /** A fresh correction must reject the same mismatch before retaining any operation. */
        operationId: "mismatched-package-correction",
        /** The ordinary builder rejects the mismatched package even without a retained receipt. */
        replaceWith: (plans) => plans.receive({ occurredAtEpochMs: time0, to: mismatched, amount: packageAmount(1, packagingRevisionId) }),
      })).rejects.toThrow("Stock position packaging revision differs from package amount.");
      expect(await storage.readOperation("mismatched-package-correction")).toBeUndefined();
      expect(await storage.readOperation(command.operationId)).toEqual(retained);
      expect(storage.readSegmentedStockHead()).toEqual(head);
      expect(await reopened.read.positions({ itemId: "item-a" })).toEqual(rows);
    } finally {
      nativePublication.mockRestore(); canonicalBegin.mockRestore();
    }
  });

  /** The same amount normalization applies to a replacement source position, not only receipt destinations. */
  it("replays inferred source packaging in a replacement issue", async () => {
    const storage = new InMemoryInventoryDurableStorage();
    const inventory = createTestInventory(storage);
    const packagingRevisionId = "item-a-box-24-v1";
    const omitted = loosePosition("corrected-issue-store");
    const explicit = loosePosition("corrected-issue-store", { packagingRevisionId });
    await inventory.stock.receive({ operationId: "correction-issue-seed", occurredAtEpochMs: time0,
      to: explicit, amount: packageAmount(2, packagingRevisionId) });
    const original = await inventory.stock.issue({ operationId: "original-package-issue", occurredAtEpochMs: time1,
      from: explicit, amount: packageAmount(1, packagingRevisionId) });
    const command: InventoryOnceCorrectInput = {
      /** One retained correction of the original physical issue. */
      operationId: "correct-package-issue",
      /** Time the larger physical issue is recorded. */
      occurredAtEpochMs: time2,
      /** Keep the original issue as the correction target. */
      correctsEventId: original.event.eventId,
      /** Both stocked packages were physically issued. */
      reason: "Correct the issue to two packages.",
      /** Let the amount supply the source's omitted exact package identity. */
      replaceWith: (plans) => plans.issue({ occurredAtEpochMs: time1, from: omitted, amount: packageAmount(2, packagingRevisionId) }),
    };
    const first = await inventory.stock.correct(command);
    expect(first.event.correctionReplacement?.stockEffects[0]?.position.packagingRevisionId).toBe(packagingRevisionId);
    expect(first.event.correctionReplacement?.stockEffects[0]?.measurementsDelta.primary.quantity).toEqual(parseQuantity("-48", "piece"));
    expect(await inventory.read.positions({ itemId: "item-a" })).toEqual([]);
    const head = storage.readSegmentedStockHead();
    expect(await createTestInventory(storage).stock.correct({
      ...command,
      /** Explicitly repeat the package already fixed by the replacement amount. */
      replaceWith: (plans) => plans.issue({ occurredAtEpochMs: time1, from: explicit, amount: packageAmount(2, packagingRevisionId) }),
    })).toEqual({ ...first, replayed: true });
    expect(storage.readSegmentedStockHead()).toEqual(head);
    expect(await inventory.read.positions({ itemId: "item-a" })).toEqual([]);
  });
});
